'use strict';
// The extension's own AHP client: watches the session list and turns status transitions
// ("needs input", "finished", "error") into notifications for paired phones.
const { EventEmitter } = require('events');
const path = require('path');
const { pathToFileURL } = require('url');
const agentHost = require('./agentHost');

const BIT = { Idle: 1, Error: 2, InProgress: 8, Input: 16, IsRead: 32, IsArchived: 64 };
const VENDOR = path.join(__dirname, '..', '..', 'pwa', 'vendor', 'ahp');
const PROTOCOL = path.join(__dirname, '..', '..', 'pwa', 'js', 'core', 'protocol.js');

let ahpPromise;
function loadAhp() {
  if (!ahpPromise) {
    ahpPromise = Promise.all([
      import(pathToFileURL(path.join(VENDOR, 'client', 'index.js')).href),
      import(pathToFileURL(path.join(VENDOR, 'types', 'index.js')).href),
      import(pathToFileURL(PROTOCOL).href),
    ]).then(([c, t, p]) => ({ AhpClient: c.AhpClient, SUPPORTED: p.PROTOCOL_VERSIONS, sessionReducer: t.sessionReducer }));
  }
  return ahpPromise;
}

const ACTIVITY = 31;
const THREAD_KINDS = new Set(['user', 'fork']);
const PART_OF = new Set(['tool', 'sideChat']);

/** The main chat of a session (its summary or state). */
function mainChatOf(s) {
  return s?.defaultChat || (Array.isArray(s?.chats) ? s.chats[0]?.resource : null) || null;
}

/**
 * The conversations of a session people work in (VS Code lists them under the session): the main chat,
 * and chats forked from it or started next to it. Not sub-agents or side questions, which belong to the
 * chat they came from. Same rule as the app (pwa/js/lib/chats.js).
 */
function threadsOf(s) {
  const main = mainChatOf(s);
  const chats = Array.isArray(s?.chats) ? s.chats.filter((c) => c && typeof c.resource === 'string') : [];
  return chats.filter((c) => c.resource === main || (THREAD_KINDS.has(c.origin?.kind) && c.interactivity !== 'hidden'));
}

/** The conversation a chat belongs to: itself, or for a sub-agent or side question the one it came from. */
function threadOf(s, chat) {
  const main = mainChatOf(s);
  const byUri = new Map((Array.isArray(s?.chats) ? s.chats : []).filter((c) => c && typeof c.resource === 'string').map((c) => [c.resource, c]));
  const seen = new Set();
  let cur = chat;
  while (cur && !seen.has(cur)) {
    if (cur === main) return main;
    seen.add(cur);
    const c = byUri.get(cur);
    if (!c) return main;
    if (THREAD_KINDS.has(c.origin?.kind) && c.interactivity !== 'hidden') return cur;
    if (!PART_OF.has(c.origin?.kind) || typeof c.origin.chat !== 'string') return main;
    cur = c.origin.chat;
  }
  return main;
}

/**
 * A session's real state for people: its main chat's activity, "working" while another of its
 * conversations works (a fork), and "needs input" from any chat. The protocol also promotes an error
 * from *any* chat (for example a sub-agent that failed long ago) to the whole session, which would show
 * a working session as failed.
 */
function effectiveStatus(raw, state) {
  const chats = state?.chats || [];
  if (typeof raw !== 'number' || !chats.length) return raw;
  const main = chats.find((c) => c.resource === state.defaultChat) || [...chats].sort((a, b) => String(b.modifiedAt).localeCompare(String(a.modifiedAt)))[0];
  if (!main || typeof main.status !== 'number') return raw;
  let activity = main.status & ACTIVITY;
  const working = (c) => c !== main && typeof c.status === 'number' && (c.status & BIT.InProgress) === BIT.InProgress && THREAD_KINDS.has(c.origin?.kind) && c.interactivity !== 'hidden';
  if (chats.some(working)) activity = BIT.InProgress;
  if (chats.some((c) => typeof c.status === 'number' && (c.status & BIT.Input) === BIT.Input)) activity = BIT.Input;
  return (raw & ~ACTIVITY) | (activity || BIT.Idle);
}

/**
 * What a status change means for a person: input, error or done (a turn that ended well), or null. Archived
 * sessions and chats don't notify.
 */
function transitionKind(a, b) {
  if (a === b || typeof b !== 'number' || has(b, BIT.IsArchived)) return null;
  if (!has(a || 0, BIT.Input) && has(b, BIT.Input)) return 'input';
  if (!has(a || 0, BIT.Error) && has(b, BIT.Error)) return 'error';
  if (has(a || 0, BIT.InProgress) && !has(b, BIT.InProgress) && has(b, BIT.Idle)) return 'done';
  return null;
}

/**
 * The conversations of a session whose own status moved between two summaries of it (VS Code sends
 * each chat's status with the session): [{chat, kind, main}]. Archived ones don't count.
 */
function threadMoves(before, after) {
  if (!Array.isArray(before?.chats) || !Array.isArray(after?.chats) || before.chats === after.chats) return [];
  const main = mainChatOf(after);
  const was = new Map(before.chats.filter((c) => c && typeof c.resource === 'string').map((c) => [c.resource, c.status]));
  const out = [];
  for (const c of threadsOf(after)) {
    if (c.archived === true || typeof c.status !== 'number') continue;
    const kind = transitionKind(was.get(c.resource), c.status);
    if (kind) out.push({ chat: c.resource, kind, main: c.resource === main, status: c.status });
  }
  return out;
}

/** Plain text from AHP StringOrMarkdown. */
function plain(v, max = 200) {
  let s = typeof v === 'string' ? v : v && typeof v.markdown === 'string' ? v.markdown : '';
  s = s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_>#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

const has = (s, bit) => (s & bit) === bit;

// A notification's text never loads a whole chat whose session keeps more than this on disk: the host
// sends a chat all at once, and for a very long session that is enough to make it run out of memory.
const MAX_PEEK_STORE_BYTES = 100 * 1024 * 1024;

class SessionMonitor extends EventEmitter {
  /**
   * @param {object} o
   * @param {() => object|null} o.getEndpoint
   * @param {(sessionUri: string) => number|null} [o.storeSize]  bytes a session keeps on disk, if known
   * @param {(l: string, m: string) => void} [o.log]
   */
  constructor(o) {
    super();
    this.o = o;
    this.log = o.log || (() => {});
    this.sessions = new Map();
    this.connected = false;
    this.stopped = true;
    this.client = null;
    this.conn = null;
    // Sessions whose summary says "error": their session state tells whether that is really the case.
    this.tracked = new Map();
    this.effective = new Map();
    this.pushed = new Map();
    // The status each conversation of a session was last seen at (session -> chat -> status), see _fresh.
    this.chatSeen = new Map();
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this._loop();
  }

  stop() {
    this.stopped = true;
    if (this.conn) this.conn.close();
    if (this._wake) this._wake();
  }

  _sleep(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      this._wake = () => {
        clearTimeout(t);
        resolve();
      };
    });
  }

  _setConnected(v, reason) {
    if (this.connected === v) return;
    this.connected = v;
    this.emit('status', { connected: v, reason });
  }

  async _loop() {
    let backoff = 2000;
    while (!this.stopped) {
      const ep = this.o.getEndpoint();
      if (ep) {
        try {
          await this._run(ep);
          backoff = 2000;
        } catch (err) {
          this.log('warn', `Agent host monitor: ${err.message}`);
        }
      }
      this._setConnected(false, ep ? 'disconnected' : 'VS Code agent host not found');
      if (this.stopped) break;
      await this._sleep(backoff);
      backoff = Math.min(30000, backoff * 1.6);
    }
  }

  async _run(ep) {
    const { AhpClient, SUPPORTED, sessionReducer } = await loadAhp();
    this.sessionReducer = sessionReducer;
    const conn = await (this.o.openConnection ? this.o.openConnection(ep) : agentHost.openConnection(ep));
    this.conn = conn;
    const client = new AhpClient(agentHost.transportFor(conn), { requestTimeoutMs: 30000 });
    this.client = client;
    this.tracked.clear();
    client.connect();
    try {
      const init = await client.initialize({
        clientId: `pocket-pilot-monitor-${process.pid}-${Date.now().toString(36)}`,
        protocolVersions: [...SUPPORTED],
        initialSubscriptions: ['ahp-root://'],
      });
      const root = init.snapshots.find((s) => s.resource === 'ahp-root://')?.state;
      this._setAgents(root?.agents || []);
      this.defaultDirectory = init.defaultDirectory;
      const { items } = await client.request('listSessions', { channel: 'ahp-root://' });
      this.sessions = new Map(items.map((s) => [s.resource, s]));
      this.chatSeen.clear();
      for (const s of items) {
        this.effective.set(s.resource, s.status);
        this._see(s.resource, s);
        this._maybeTrack(s);
      }
      this._setConnected(true);
      this.emit('sessions');
      const closed = new Promise((resolve) => conn.on('close', resolve));
      const pump = (async () => {
        for await (const ev of client.events()) this._onEvent(ev);
      })();
      await Promise.race([closed, pump]);
    } finally {
      this.client = null;
      this.conn = null;
      await client.shutdown().catch(() => {});
    }
  }

  _setAgents(agents) {
    this.agents = agents;
  }

  _onEvent({ channel, event }) {
    const p = event.params;
    if (event.type === 'sessionAdded') {
      this.sessions.set(p.summary.resource, p.summary);
      this.effective.set(p.summary.resource, this.statusFor(p.summary.resource, p.summary.status));
      this._see(p.summary.resource, p.summary);
      this._maybeTrack(p.summary);
      this.emit('sessions');
    } else if (event.type === 'sessionRemoved') {
      this.sessions.delete(p.session);
      this._untrack(p.session);
      this.effective.delete(p.session);
      this.pushed.delete(p.session);
      this.chatSeen.delete(p.session);
      this.emit('sessions');
    } else if (event.type === 'sessionSummaryChanged') {
      const prev = this.sessions.get(p.session);
      const next = { ...(prev || { resource: p.session }), ...p.changes };
      this.sessions.set(p.session, next);
      this._maybeTrack(next);
      this._settle(p.session, next, prev ? { before: prev, after: next } : undefined);
      this.emit('sessions');
    } else if (event.type === 'action' && channel === 'ahp-root://' && p.action?.type === 'root/agentsChanged') {
      this._setAgents(p.action.agents || []);
    } else if (event.type === 'action' && this.tracked.has(channel)) {
      const t = this.tracked.get(channel);
      if (!this.sessionReducer) return;
      if (!t.state) {
        // The snapshot is on its way: keep the action and apply it once the snapshot is in (see _track).
        if (t.pending.length < 1000) t.pending.push(p);
        return;
      }
      if (typeof p.serverSeq === 'number' && p.serverSeq <= t.fromSeq) return;
      const was = t.state;
      try {
        t.state = this.sessionReducer(t.state, p.action);
      } catch {
        return;
      }
      const s = this.sessions.get(channel);
      if (s) this._settle(channel, s, { before: was, after: t.state });
    }
  }

  /** The status a person should see for a session (see `effectiveStatus`). */
  statusFor(uri, raw) {
    if (typeof raw !== 'number' || (raw & ACTIVITY) !== BIT.Error) return raw;
    const t = this.tracked.get(uri);
    if (t?.state) return effectiveStatus(raw, t.state);
    // Not known yet: keep what the session was doing (an error from a sub-agent must not look like a failure).
    const prev = this.effective.get(uri);
    return typeof prev === 'number' && (prev & ACTIVITY) !== BIT.Error ? (raw & ~ACTIVITY) | (prev & ACTIVITY) : raw;
  }

  /** A session summary with its status corrected, for clients (returns the same object if unchanged). */
  adjustSummary(summary) {
    if (!summary || typeof summary.status !== 'number') return summary;
    const status = this.statusFor(summary.resource, summary.status);
    return status === summary.status ? summary : { ...summary, status };
  }

  /**
   * `change`: two views of the session just before and after this change (its summaries, or its states
   * when tracked), whose chats' statuses show which conversation moved.
   */
  _settle(uri, summary, change) {
    const next = this.statusFor(uri, summary.status);
    const prev = this.effective.get(uri);
    this.effective.set(uri, next);
    if (prev !== undefined && prev !== next) this._detect({ ...summary, status: prev }, { ...summary, status: next }, change);
    else if (change) this._detect(null, { ...summary, status: next }, change);
    // Clients only see summary changes: tell them when the corrected status moves on its own.
    if (this.tracked.get(uri)?.state && this.pushed.get(uri) !== next) {
      this.pushed.set(uri, next);
      this.emit('effective', { uri, status: next });
    }
  }

  _maybeTrack(summary) {
    const uri = summary?.resource;
    if (!uri) return;
    const erroring = typeof summary.status === 'number' && (summary.status & ACTIVITY) === BIT.Error;
    if (erroring && !this.tracked.has(uri)) this._track(uri);
    else if (!erroring && this.tracked.has(uri)) this._untrack(uri);
  }

  _track(uri) {
    const client = this.client;
    if (!client) return;
    const t = { state: null, fromSeq: -1, pending: [] };
    this.tracked.set(uri, t);
    client.subscribe(uri).then(({ result, subscription }) => {
      subscription.close();
      if (client !== this.client || this.tracked.get(uri) !== t) return;
      const snap = result?.snapshot;
      let state = snap?.state || null;
      t.fromSeq = typeof snap?.fromSeq === 'number' ? snap.fromSeq : -1;
      // Actions that arrived with (or right after) the snapshot, before this callback ran.
      if (state && this.sessionReducer) {
        for (const p of t.pending) {
          if (typeof p.serverSeq === 'number' && p.serverSeq <= t.fromSeq) continue;
          try {
            state = this.sessionReducer(state, p.action);
          } catch {
            /* skip an action the reducer rejects */
          }
        }
      }
      t.pending = [];
      t.state = state;
      const s = this.sessions.get(uri);
      // The list's view of its chats, then its state's: what moved between them is what the state adds.
      if (s) this._settle(uri, s, state ? { before: s, after: state } : undefined);
    }).catch(() => {
      if (this.tracked.get(uri) === t) this.tracked.delete(uri);
    });
  }

  _untrack(uri) {
    if (!this.tracked.delete(uri)) return;
    this.pushed.delete(uri);
    this.client?.unsubscribe(uri).catch(() => {});
  }

  /**
   * Notifies of a session's status change (`prev` null: it didn't change). In a session with more than one
   * conversation (a fork), each conversation's own change notifies: the main chat finishing while a fork
   * works, a fork finishing or failing while the main chat works. "Done" and "error" there are each chat's
   * own: one the session shows but no chat made (the session stops working because a fork failed) isn't
   * told. Each chat's change is told once, whichever view of the session (`change`) shows it first.
   */
  _detect(prev, next, change) {
    const kind = prev ? transitionKind(prev.status, next.status) : null;
    const multi = !!change && (threadsOf(change.before).length > 1 || threadsOf(change.after).length > 1);
    const moves = change ? threadMoves(change.before, change.after) : [];
    // In a session with forks, only what wasn't told yet (the other view may have shown it already). What
    // each chat is at is remembered for every session, so it's right when a session gets its first fork.
    const fresh = change ? this._fresh(next.resource, moves, change.after, multi) : moves;
    const named = kind ? (fresh.find((m) => m.kind === kind && m.main) || fresh.find((m) => m.kind === kind))?.chat : undefined;
    // Whether this view shows every conversation's status (hosts before forks may not).
    const shown = multi && threadsOf(change.after).every((c) => typeof c.status === 'number');
    if (kind && !(shown && kind !== 'input' && !named)) this.emit('transition', { kind, session: next, ...(named ? { chat: named } : {}) });
    if (multi) for (const m of fresh) if (!(m.kind === kind && m.chat === named)) this.emit('transition', { kind: m.kind, session: next, chat: m.chat });
  }

  /**
   * The moves of a session's conversations not told yet (`filter`: in a session with forks): the root list
   * and a tracked session's state both show a chat's status, so the same change can come twice. Remembers
   * what each chat was last seen at.
   */
  _fresh(session, moves, after, filter = true) {
    const seen = this.chatSeen.get(session);
    const out = filter && seen ? moves.filter((m) => seen.get(m.chat) !== m.status) : moves;
    this._see(session, after);
    return out;
  }

  /** Remembers the status each conversation of a session has in this view of it (see _fresh). */
  _see(session, view) {
    let seen = this.chatSeen.get(session);
    for (const c of threadsOf(view)) {
      if (typeof c.status !== 'number') continue;
      if (!seen) this.chatSeen.set(session, (seen = new Map()));
      seen.set(c.resource, c.status);
    }
  }

  /** A conversation of a session other than its main chat (a fork), with its title; null for the main chat. */
  forkOf(sessionUri, chat) {
    const s = this.sessions.get(sessionUri);
    if (!chat || !s || chat === mainChatOf(s)) return null;
    const c = threadsOf(s).find((t) => t.resource === chat);
    return c ? { chat, title: c.title || '' } : null;
  }

  /** Temporarily subscribes to a channel to read its snapshot (tracked sessions are read in place). */
  async _peek(uri) {
    const client = this.client;
    if (!client) return null;
    const t = this.tracked.get(uri);
    if (t) {
      for (let i = 0; i < 30 && !t.state && this.tracked.get(uri) === t; i++) await new Promise((r) => setTimeout(r, 100));
      if (t.state) return t.state;
    }
    try {
      const { result } = await client.subscribe(uri);
      return result?.snapshot?.state || null;
    } catch {
      return null;
    } finally {
      if (!this.tracked.has(uri)) client.unsubscribe(uri).catch(() => {});
    }
  }

  /** Whether a session's chat is small enough to load just for a notification's text. */
  _canPeekChat(sessionUri) {
    let size = null;
    try {
      size = this.o.storeSize?.(sessionUri);
    } catch {
      /* unknown */
    }
    return !(size > MAX_PEEK_STORE_BYTES);
  }

  /**
   * Human text describing why a session is blocked. `chat`: the conversation that asks (a fork), whose
   * requests come first. `thread` in the answer: the conversation the request is in (see threadOf).
   */
  async describeInput(sessionUri, chat) {
    const st = await this._peek(sessionUri);
    const asks = st?.inputNeeded || [];
    const mine = chat ? threadOf(st, chat) : null;
    let req = (mine && asks.find((r) => threadOf(st, r.chat) === mine)) || asks[0];
    if (!req && this._canPeekChat(sessionUri)) {
      // Some hosts do not maintain the session-level roll-up: look at the chat's active turn.
      const c = chat || mainChatOf(st);
      const cs = c ? await this._peek(c) : null;
      for (const p of cs?.activeTurn?.responseParts || []) {
        if (p.kind === 'toolCall' && ['pending-confirmation', 'pending-result-confirmation'].includes(p.toolCall.status)) req = { kind: 'toolConfirmation', toolCall: p.toolCall, chat: c };
        else if (p.kind === 'inputRequest' && !p.response) req = { kind: 'chatInput', request: p.request, chat: c };
      }
    }
    const thread = req ? threadOf(st, req.chat) || undefined : chat;
    if (!req) return { text: 'The agent is waiting for you.', thread };
    if (req.kind === 'toolConfirmation') {
      const tc = req.toolCall || {};
      const title = plain(tc.confirmationTitle, 60) || tc.displayName || 'Approve tool';
      return { text: `${title}: ${plain(tc.invocationMessage, 160) || tc.toolName}`, chat: req.chat, kind: 'tool', thread };
    }
    if (req.kind === 'chatInput') {
      const q = req.request?.questions?.[0];
      return { text: plain(req.request?.message || q?.title || q?.message, 180) || 'The agent has a question for you.', chat: req.chat, kind: 'question', thread };
    }
    if (req.kind === 'toolAuthentication') return { text: `Sign-in required for ${req.toolCall?.displayName || 'a tool'}.`, chat: req.chat, kind: 'auth', thread };
    return { text: 'The agent is waiting for you.', chat: req.chat, thread };
  }

  /** Last assistant sentence of the most recent turn of a conversation (`chat`; the main chat by default). */
  async describeDone(sessionUri, chat) {
    const target = chat || mainChatOf(await this._peek(sessionUri));
    if (!target || !this._canPeekChat(sessionUri)) return { text: 'Finished.', chat: target };
    const cs = await this._peek(target);
    const turn = cs?.turns?.[cs.turns.length - 1];
    const md = turn ? [...turn.responseParts].reverse().find((p) => p.kind === 'markdown' && p.content?.trim()) : null;
    return { text: md ? plain(md.content, 220) : 'Finished.', chat: target };
  }

  counts() {
    let inputNeeded = 0;
    let running = 0;
    for (const s of this.sessions.values()) {
      const st = this.statusFor(s.resource, s.status);
      if (has(st, BIT.IsArchived)) continue;
      if (has(st, BIT.Input)) inputNeeded++;
      else if (has(st, BIT.InProgress)) running++;
    }
    return { total: this.sessions.size, inputNeeded, running };
  }

  /** Working directories of known sessions (used to restrict phone file reads). */
  workingDirectories() {
    const dirs = new Set();
    for (const s of this.sessions.values()) for (const d of s.workingDirectories || []) dirs.add(d);
    return [...dirs];
  }
}

module.exports = { SessionMonitor, plain, BIT, effectiveStatus, threadOf, threadsOf, MAX_PEEK_STORE_BYTES };
