// Live mirror of one PC's agent host: session list, subscribed sessions and chats, and the
// user actions the phone can take. State is reduced with the official AHP reducers, so the
// phone renders exactly what VS Code renders.
import { AhpClient, RpcError, RpcTimeoutError, TransportError, ClientClosedError } from '../../vendor/ahp/client/index.js';
import { rootReducer, sessionReducer, chatReducer, compareProtocolVersions } from '../../vendor/ahp/types/index.js';
import { PROTOCOL_VERSIONS } from '../core/protocol.js';
import { TOO_LARGE } from '../net/host-connection.js';
import { S, has, uuid, effectiveStatus } from '../lib/format.js';
import { waitingOn, otherThreadsWaiting, signInKey, serverName } from '../lib/asks.js';
import { threadsOf, newChatUri } from '../lib/chats.js';

const ROOT = 'ahp-root://';
const DEFAULT_UNSUB_DELAY = 45000;
// A conversation that was loading when the computer's agent host stopped isn't opened again by itself
// for this long (see _hostStopped).
const STALL_MS = 15 * 60 * 1000;
// How long a fork may take to show up in its session. VS Code first copies the whole conversation (about
// half a minute for one that keeps 400 MB on disk), and its answer to the request can come later still.
const FORK_TIMEOUT_MS = 5 * 60 * 1000;
// A model picked for a fork without a message applies only if the fork opens within this long (see
// _applyForkModel): later, someone may have picked another one for it in VS Code.
const FORK_MODEL_MS = 10 * 60 * 1000;

const errorText = (err) => (err instanceof RpcError ? String(err.message).replace(/^RPC error -?\d+: /, '') : err?.message || String(err));
// The connection went away (it is made again by itself): not something to show as an error.
const dropped = (err) => err instanceof TransportError || err instanceof ClientClosedError;

// A chat's own settings (AHP 1.1.0): mode and approvals set for one chat, over the session's.
const CHAT_CONFIG_SINCE = '1.1.0';
// From AHP 1.1.0 (VS Code 1.144) every waiting message, steering included, is in `queuedMessages` with
// its kind; `steeringMessage` still holds the steering one for older clients.
const PENDING_LIST_SINCE = '1.1.0';

const atLeast = (version, since) => !!version && compareProtocolVersions(version, since) >= 0;

/**
 * The chat reducer, plus what AHP 1.1.0 adds to the bundled 1.0.0 library: a chat's own settings, and
 * waiting messages kept in one list (as VS Code 1.144's reducer does).
 */
function reduceChat(state, action, version) {
  if (action.type === 'chat/configChanged') {
    const values = action.replace || !state.config ? { ...action.config } : { ...state.config.values, ...action.config };
    return { ...state, config: { ...state.config, values } };
  }
  if (atLeast(version, PENDING_LIST_SINCE)) {
    if (action.type === 'chat/pendingMessageSet') {
      const entry = { id: action.id, kind: action.kind, message: action.message };
      const list = [...(state.queuedMessages || [])];
      const at = list.findIndex((m) => m.id === action.id);
      if (at < 0) list.push(entry);
      else list[at] = entry;
      const next = { ...state, queuedMessages: list };
      if (action.kind === 'steering') next.steeringMessage = entry;
      else if (state.steeringMessage?.id === action.id) next.steeringMessage = undefined;
      return next;
    }
    if (action.type === 'chat/pendingMessageRemoved') {
      let next = state;
      if (action.kind === 'steering' && state.steeringMessage?.id === action.id) next = { ...next, steeringMessage: undefined };
      const list = state.queuedMessages || [];
      const at = list.findIndex((m) => m.id === action.id && (m.kind || 'queued') === action.kind);
      if (at < 0) return next;
      const rest = list.filter((_, i) => i !== at);
      return { ...next, queuedMessages: rest.length ? rest : undefined };
    }
  }
  return chatReducer(state, action);
}

/** The messages waiting in a chat, each once with its kind: steering first, then the queue (like VS Code). */
export function pendingOf(cs) {
  if (!cs) return [];
  const list = (cs.queuedMessages || []).map((m) => ({ ...m, kind: m.kind || 'queued' }));
  const steering = list.filter((m) => m.kind === 'steering');
  if (cs.steeringMessage && !list.some((m) => m.id === cs.steeringMessage.id)) steering.unshift({ ...cs.steeringMessage, kind: 'steering' });
  return [...steering, ...list.filter((m) => m.kind !== 'steering')];
}

export class HostStore extends EventTarget {
  /** @param {import('../net/host-connection.js').HostConnection} conn */
  constructor(conn, { unsubscribeDelayMs = DEFAULT_UNSUB_DELAY, requestTimeoutMs = 45000 } = {}) {
    super();
    this.unsubDelay = unsubscribeDelayMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.conn = conn;
    this.clientId = `pocket-pilot-${uuid().slice(0, 13)}`;
    this.client = null;
    this.initialized = false;
    // The protocol version the computer chose (from the last `initialize`).
    this.protocolVersion = null;
    this.lastSeq = 0;
    this.root = null;
    this.defaultDirectory = null;
    this.sessions = new Map();
    this.sessionsLoaded = false;
    this.sessionState = new Map();
    this.chatState = new Map();
    this.snapshotSeq = new Map();
    this.pending = new Map();
    this.watchers = new Map();
    this.subscribed = new Set();
    // The chat the app shows for a session, when it isn't the main one (a fork), and the chats opened for
    // each watched session (kept until the session isn't watched anymore: opening a long one again costs).
    this._selected = new Map();
    this._opened = new Map();
    // Forks being made (session -> {chat, from, at}), what was written for a session's next fork (session ->
    // what the fork sheet had: kept while it's closed, and after a fork that wasn't made), and the model a
    // fork made without a message starts with (chat -> model), set once the fork opens.
    this.forks = new Map();
    this.forkDrafts = new Map();
    this._forkModels = new Map();
    this.kinds = new Map();
    this.unsubTimers = new Map();
    this.localTurns = new Map();
    this.draftModels = new Map();
    // When this phone first saw each waiting message (id -> time).
    this._seenPending = new Map();
    // Chats the computer could not open for the phone (e.g. too large): shown with a Try again button.
    this.failedChats = new Map();
    // Sessions that were loading when the computer's agent host stopped (uri -> when): not opened again
    // until Try again, since opening a very large one again can stop it again.
    this.stalled = new Map();
    this._loadStalled();
    // Channels being opened right now (uri -> kind).
    this.loads = new Map();
    // Bytes received so far of a large message on its way (a long chat), 0 when none.
    this.incoming = 0;
    // VS Code is taking long to list the sessions (the phone keeps asking).
    this.slowSessions = false;
    this.errors = [];
    this.ahpConnected = false;
    this.ahpReason = '';
    // The agent host isn't running and the computer can start it again (see HostConnection.restartAgent).
    this.ahpRestartable = false;
    this.ahpRestarting = false;
    this.onReady = (e) => this._onReady(e.detail).catch((err) => {
      if (!dropped(err)) this._error(`Could not load sessions: ${errorText(err)}`);
    });
    this.onControl = (e) => {
      const m = e.detail.message;
      if (m.t === 'ahp.status') {
        // The agent host went away under an open connection (old computers say "connection closed").
        const stopped = !m.connected && this.ahpConnected && (m.stopped || /connection closed/i.test(m.reason || ''));
        this.ahpConnected = !!m.connected;
        this.ahpReason = m.reason || '';
        this.ahpRestartable = !m.connected && !!m.restartable;
        this.ahpRestarting = !m.connected && !!m.restarting;
        if (stopped) this._hostStopped(m.loading);
        this._emit('status');
      }
    };
    this.onState = () => this._emit('status');
    this.onProgress = (e) => {
      this.incoming = e.detail.bytes;
      // Replies queue up behind a large message: while its bytes keep coming, nothing has timed out.
      if (this.incoming) this._extendTimeouts();
      this._emit('progress');
    };
    conn.addEventListener('ready', this.onReady);
    conn.addEventListener('control', this.onControl);
    conn.addEventListener('state', this.onState);
    conn.addEventListener('progress', this.onProgress);
  }

  dispose() {
    this.conn.removeEventListener('ready', this.onReady);
    this.conn.removeEventListener('control', this.onControl);
    this.conn.removeEventListener('state', this.onState);
    this.conn.removeEventListener('progress', this.onProgress);
    for (const t of this.unsubTimers.values()) clearTimeout(t);
    this.unsubTimers.clear();
    this.client?.shutdown().catch(() => {});
  }

  _emit(kind, uri) {
    this._v = (this._v || 0) + 1;
    this.dispatchEvent(new CustomEvent('change', { detail: { kind, uri } }));
  }

  _error(message) {
    this.errors.push({ id: uuid(), message, at: Date.now() });
    if (this.errors.length > 5) this.errors.shift();
    this._emit('error');
  }

  get online() {
    return this.conn.state === 'online' && !!this.client;
  }

  // ------------------------------------------------------------------ connection

  async _onReady({ transport }) {
    this.client?.shutdown().catch(() => {});
    const client = new AhpClient(transport, { requestTimeoutMs: this.requestTimeoutMs });
    this.client = client;
    client.connect();
    const events = client.events();
    this._pump(client, events);
    const subs = [ROOT, ...[...this.subscribed].filter((uri) => !this.failedChats.has(uri) && !this._stalledChannel(uri))];
    // What this connection opens again, in case the agent host stops while it does.
    for (const uri of subs) if (uri !== ROOT) this.loads.set(uri, this._kind(uri));
    let ok;
    try {
      ok = await this._connectAhp(client, subs);
    } finally {
      for (const uri of subs) this.loads.delete(uri);
    }
    if (!ok || client !== this.client) return;
    this.ahpConnected = true;
    await this._loadSessions(client);
    this._emit('status');
  }

  /**
   * `reconnect` (replaying what was missed), or else `initialize`, with the channels to open. False when
   * an open chat made the reply too large (it connects again without it, see _tooLarge).
   */
  async _connectAhp(client, subs) {
    let done = false;
    if (this.initialized) {
      try {
        const r = await client.reconnect({ clientId: this.clientId, lastSeenServerSeq: this.lastSeq, subscriptions: subs });
        if (r.type === 'replay') {
          for (const env of r.actions || []) this._apply(env);
          for (const uri of r.missing || []) {
            this.subscribed.delete(uri);
            this._drop(uri);
          }
        } else {
          // A snapshot restarts the sequence (the PC may be a new process with its own numbering).
          const seqs = (r.snapshots || []).map((s) => s.fromSeq).filter((n) => typeof n === 'number');
          if (seqs.length) this.lastSeq = Math.max(...seqs);
          for (const snap of r.snapshots || []) this._applySnapshot(snap);
        }
        done = true;
      } catch (err) {
        if (dropped(err)) throw err;
        if (this._tooLarge(err, client, subs)) return false;
        this.clientId = `pocket-pilot-${uuid().slice(0, 13)}`;
      }
    }
    if (!done) {
      let init;
      try {
        init = await client.initialize({
          clientId: this.clientId,
          protocolVersions: [...PROTOCOL_VERSIONS],
          initialSubscriptions: subs,
          locale: navigator.language,
        });
      } catch (err) {
        if (this._tooLarge(err, client, subs)) return false;
        throw err;
      }
      this.lastSeq = init.serverSeq || 0;
      this.protocolVersion = init.protocolVersion || null;
      this.defaultDirectory = init.defaultDirectory || this.defaultDirectory;
      for (const snap of init.snapshots || []) this._applySnapshot(snap);
      this.initialized = true;
    }
    return true;
  }

  /** Lists the sessions, asking again while VS Code is slow to answer (it can take minutes when busy). */
  async _loadSessions(client) {
    for (;;) {
      try {
        await this.refreshSessions();
        break;
      } catch (err) {
        if (client !== this.client || !(err instanceof RpcTimeoutError)) throw err;
        this.slowSessions = true;
        this._emit('status');
      }
    }
    if (this.slowSessions) {
      this.slowSessions = false;
      this._emit('status');
    }
  }

  /**
   * An open chat made the (re)connect reply too large for the phone: mark the open chats as failed and
   * connect again without them. Returns false for any other error.
   */
  _tooLarge(err, client, subs) {
    if (!(err instanceof RpcError && err.code === TOO_LARGE) || client !== this.client) return false;
    for (const uri of subs) {
      if (this._kind(uri) !== 'chat') continue;
      this.subscribed.delete(uri);
      this.failedChats.set(uri, errorText(err));
    }
    this.conn.sock?.close(1000, 'retry without large chats');
    return true;
  }

  /** Restarts the timeout of every request still waiting for its reply. */
  _extendTimeouts() {
    const c = this.client;
    const ms = c?.requestTimeoutMs;
    if (!(c?.pending instanceof Map) || !(ms > 0)) return;
    for (const [id, p] of c.pending) {
      if (!p?.timer) continue;
      clearTimeout(p.timer);
      p.timer = setTimeout(() => {
        if (c.pending.delete(id)) p.reject(new RpcTimeoutError(p.method, ms));
      }, ms);
    }
  }

  async _pump(client, events) {
    try {
      for await (const { channel, event } of events) {
        if (client !== this.client) break;
        const p = event.params;
        if (event.type === 'action') this._apply(p);
        else if (event.type === 'sessionAdded') {
          this.sessions.set(p.summary.resource, p.summary);
          this._emit('sessions');
        } else if (event.type === 'sessionRemoved') {
          this.sessions.delete(p.session);
          this._emit('sessions');
        } else if (event.type === 'sessionSummaryChanged') {
          const prev = this.sessions.get(p.session);
          if (prev) this.sessions.set(p.session, { ...prev, ...p.changes });
          this._emit('sessions', p.session);
        }
        void channel;
      }
    } catch {
      /* transport closed */
    }
  }

  async refreshSessions() {
    if (!this.client) return;
    const r = await this.client.request('listSessions', { channel: ROOT });
    this.sessions = new Map((r.items || []).map((s) => [s.resource, s]));
    this.sessionsLoaded = true;
    this._emit('sessions');
  }

  // ------------------------------------------------------------------ state

  _kind(uri) {
    return this.kinds.get(uri) || (uri.startsWith('ahp-chat:') ? 'chat' : 'session');
  }

  _applySnapshot(snap) {
    const uri = snap.resource;
    if (uri === ROOT) {
      this.root = snap.state;
      this._emit('root');
      return;
    }
    const kind = this._kind(uri);
    (kind === 'chat' ? this.chatState : this.sessionState).set(uri, snap.state);
    if (kind === 'chat') this.failedChats.delete(uri);
    this.snapshotSeq.set(uri, snap.fromSeq ?? 0);
    const queued = this.pending.get(uri) || [];
    this.pending.delete(uri);
    for (const env of queued) this._apply(env);
    if (kind === 'session') this._ensureChat(uri);
    else if (this._forkModels.has(uri)) this._applyForkModel(uri);
    this._emit(kind, uri);
  }

  _apply(env) {
    if (env.serverSeq > this.lastSeq) this.lastSeq = env.serverSeq;
    if (env.action?.type === 'chat/draftChanged' && this.draftModels.delete(env.channel)) this._emit('chat', env.channel);
    if (env.rejectionReason) {
      if (env.origin?.clientId === this.clientId) this._error(`Your computer rejected that action: ${env.rejectionReason}`);
      return;
    }
    const uri = env.channel;
    if (uri === ROOT) {
      if (this.root) {
        this.root = rootReducer(this.root, env.action);
        this._emit('root');
      }
      return;
    }
    const kind = this._kind(uri);
    const map = kind === 'chat' ? this.chatState : this.sessionState;
    const cur = map.get(uri);
    if (!cur) {
      if (this.subscribed.has(uri)) {
        const q = this.pending.get(uri) || [];
        q.push(env);
        this.pending.set(uri, q);
      }
      return;
    }
    if (env.serverSeq <= (this.snapshotSeq.get(uri) ?? -1)) return;
    try {
      map.set(uri, kind === 'chat' ? reduceChat(cur, env.action, this.protocolVersion) : sessionReducer(cur, env.action));
    } catch (err) {
      console.warn('reducer failed', env.action?.type, err);
      return;
    }
    if (kind === 'chat' && env.action.type === 'chat/turnStarted') this.localTurns.delete(env.action.turnId);
    if (kind === 'session' && /^session\/(chatAdded|chatRemoved|defaultChatChanged|ready)$/.test(env.action.type)) this._ensureChat(uri);
    this._emit(kind, uri);
  }

  _drop(uri) {
    this.sessionState.delete(uri);
    this.chatState.delete(uri);
    this.snapshotSeq.delete(uri);
  }

  // ------------------------------------------------------------------ subscriptions
  // Sessions are ref-counted by the screens watching them. A watched session owns the chats opened for
  // it (its main chat, a fork the user opened); `subscribed` holds every URI subscribed on the wire.

  _subscribe(uri, kind) {
    this.kinds.set(uri, kind);
    if (this.subscribed.has(uri)) return;
    this.subscribed.add(uri);
    if (this.client) {
      const client = this.client;
      this.loads.set(uri, kind);
      client.subscribe(uri).then(({ result, subscription }) => {
        this.loads.delete(uri);
        subscription.close();
        if (client === this.client && result?.snapshot) this._applySnapshot(result.snapshot);
      }).catch((err) => {
        this.loads.delete(uri);
        // The connection went away: it subscribes again when it's back (see _onReady).
        if (client !== this.client || dropped(err)) return;
        this.subscribed.delete(uri);
        if (kind === 'chat' && err instanceof RpcError) {
          // The computer answered (e.g. too large): show it on the chat instead of asking again by itself.
          this.failedChats.set(uri, errorText(err));
          this._emit('chat', uri);
          return;
        }
        this._error(`Could not open ${kind}: ${errorText(err)}`);
      });
    }
  }

  // ------------------------------------------------------------------ an agent host that stopped

  /**
   * The computer's agent host stopped (VS Code's crashes when it runs out of memory, which opening a very
   * large conversation can do). The sessions that were opening then aren't opened again by themselves:
   * their chat says why, with Try again (retryChat). `relayLoading`: what the computer saw opening.
   */
  _hostStopped(relayLoading) {
    const channels = new Set([...this.loads.keys(), ...(Array.isArray(relayLoading) ? relayLoading.filter((c) => typeof c === 'string') : [])]);
    const sessions = new Set();
    for (const uri of channels) {
      if (uri === ROOT || !this.kinds.has(uri)) continue;
      const session = this._kind(uri) === 'chat' ? this._sessionOfChat(uri) : uri;
      if (session) sessions.add(session);
    }
    if (!sessions.size) return;
    for (const s of sessions) {
      this.stalled.set(s, Date.now());
      this.subscribed.delete(s);
      const chats = this._opened.get(s) || new Set();
      // Not live anymore: its chat shows why (with Try again) rather than a copy that no longer changes.
      this._drop(s);
      for (const chat of chats) {
        this.subscribed.delete(chat);
        this._drop(chat);
        this._emit('chat', chat);
      }
      this._emit('session', s);
    }
    this._saveStalled();
  }

  _sessionOfChat(chat) {
    for (const [s, chats] of this._opened) if (chats.has(chat)) return s;
    for (const [s, st] of this.sessionState) if (st?.defaultChat === chat || st?.chats?.some((c) => c.resource === chat)) return s;
    return null;
  }

  /** Whether a session was opening when the agent host stopped, not long ago (see _hostStopped). */
  isStalled(sessionUri) {
    const at = this.stalled.get(sessionUri);
    if (at === undefined) return false;
    if (Date.now() - at < STALL_MS) return true;
    this.stalled.delete(sessionUri);
    this._saveStalled();
    return false;
  }

  _stalledChannel(uri) {
    if (this._kind(uri) !== 'chat') return this.isStalled(uri);
    const s = this._sessionOfChat(uri);
    return !!s && this.isStalled(s);
  }

  /** Why a stalled session isn't open, for its chat. */
  stalledText(sessionUri) {
    if (!this.isStalled(sessionUri)) return null;
    const who = this.conn.record?.hostKind === 'copilot' ? 'The GitHub Copilot app' : 'VS Code’s agent';
    return `${who} stopped on your computer while this conversation was opening. Very long conversations can make it run out of memory, so it isn’t opened again by itself.`;
  }

  _stalledKey() {
    const id = this.conn?.record?.hostId;
    return id ? `pp:stalled:${id}` : null;
  }

  _loadStalled() {
    const key = this._stalledKey();
    if (!key) return;
    try {
      const saved = JSON.parse(localStorage.getItem(key) || '{}');
      for (const [uri, at] of Object.entries(saved)) if (typeof at === 'number' && Date.now() - at < STALL_MS) this.stalled.set(uri, at);
    } catch {
      /* none */
    }
  }

  _saveStalled() {
    const key = this._stalledKey();
    if (!key) return;
    try {
      if (this.stalled.size) localStorage.setItem(key, JSON.stringify(Object.fromEntries(this.stalled)));
      else localStorage.removeItem(key);
    } catch {
      /* private mode */
    }
  }

  _release(uri) {
    if (!this.subscribed.delete(uri)) return;
    this.client?.unsubscribe(uri).catch(() => {});
    this._drop(uri);
  }

  /** Keeps the session and the chats opened for it subscribed until the returned function is called. */
  watchSession(sessionUri) {
    const t = this.unsubTimers.get(sessionUri);
    if (t) {
      clearTimeout(t);
      this.unsubTimers.delete(sessionUri);
    }
    // Opening the chat again tries again.
    if (!this.watchers.get(sessionUri)) this.failedChats.delete(this.chatFor(sessionUri));
    this.watchers.set(sessionUri, (this.watchers.get(sessionUri) || 0) + 1);
    if (!this.isStalled(sessionUri)) {
      this._subscribe(sessionUri, 'session');
      this._ensureChat(sessionUri);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const n = (this.watchers.get(sessionUri) || 1) - 1;
      this.watchers.set(sessionUri, n);
      if (n > 0) return;
      this.unsubTimers.set(sessionUri, setTimeout(() => {
        this.unsubTimers.delete(sessionUri);
        if ((this.watchers.get(sessionUri) || 0) > 0) return;
        this.watchers.delete(sessionUri);
        const chats = this._opened.get(sessionUri) || new Set();
        this._opened.delete(sessionUri);
        this._selected.delete(sessionUri);
        this._release(sessionUri);
        for (const chat of chats) this._release(chat);
      }, this.unsubDelay));
    };
  }

  _ensureChat(sessionUri) {
    if (!this.watchers.has(sessionUri) || this.isStalled(sessionUri)) return;
    const chat = this.chatFor(sessionUri);
    if (!chat) return;
    let open = this._opened.get(sessionUri);
    if (!open) this._opened.set(sessionUri, (open = new Set()));
    // A chat that left the session (a fork deleted on the computer, a main chat that changed) isn't kept.
    const st = this.sessionState.get(sessionUri);
    if (st?.chats) {
      for (const c of open) {
        if (c !== chat && c !== st.defaultChat && !st.chats.some((x) => x.resource === c)) {
          open.delete(c);
          this._release(c);
        }
      }
    }
    open.add(chat);
    if (this.failedChats.has(chat)) return;
    this._subscribe(chat, 'chat');
  }

  /** Tries again to open a session's chat the computer could not open before (or was opening when it stopped). */
  retryChat(sessionUri) {
    if (this.stalled.delete(sessionUri)) {
      this._saveStalled();
      if (this.watchers.get(sessionUri) > 0) {
        this._subscribe(sessionUri, 'session');
        this._ensureChat(sessionUri);
      }
      this._emit('session', sessionUri);
      return;
    }
    const chat = this.chatFor(sessionUri);
    if (!chat || !this.failedChats.delete(chat)) return;
    this._ensureChat(sessionUri);
    this._emit('chat', chat);
  }

  /**
   * The chat the app shows for a session: the one picked with selectChat (a fork) while the session has
   * it (or isn't loaded yet), else its main chat.
   */
  chatFor(sessionUri) {
    const st = this.sessionState.get(sessionUri);
    const picked = this._selected.get(sessionUri);
    if (picked && (!st || picked === st.defaultChat || st.chats?.some((c) => c.resource === picked))) return picked;
    return st?.defaultChat || st?.chats?.[0]?.resource || null;
  }

  /**
   * Shows a chat of a session (a fork; null or its main chat for the main one) and opens it if the session
   * is watched. Changes nothing when it's the one already shown, so a screen can call it as it draws.
   */
  selectChat(sessionUri, chat) {
    const main = this.sessionState.get(sessionUri)?.defaultChat || this.sessions.get(sessionUri)?.defaultChat;
    const want = chat && chat !== main ? chat : null;
    if ((this._selected.get(sessionUri) || null) === want) return;
    if (want) this._selected.set(sessionUri, want);
    else this._selected.delete(sessionUri);
    this._ensureChat(sessionUri);
  }

  /**
   * A session's conversations (its main chat first, then forks…), from its state when it's open, else from
   * the session list. Each has its `title` (the main chat's is the session's), `status`, `origin` and `main`.
   */
  threads(sessionUri) {
    const summary = this.sessions.get(sessionUri);
    const st = this.sessionState.get(sessionUri);
    const list = threadsOf(st?.chats ? st : summary);
    return list.map((c) => (c.main ? { ...c, title: summary?.title || st?.title || c.title || '' } : c));
  }

  /** Whether forking a session's conversation is possible: its agent says so (VS Code 1.151 and later). */
  canFork(sessionUri) {
    const provider = this.sessions.get(sessionUri)?.provider || this.sessionState.get(sessionUri)?.provider;
    return !!this.agents().find((a) => a.provider === provider)?.capabilities?.multipleChats?.fork;
  }

  /**
   * Where a fork of a chat starts: its last finished turn, as in VS Code (an answer still being written
   * isn't copied). Null before the first answer.
   */
  forkPoint(chat) {
    const turns = this.chatState.get(chat)?.turns || [];
    return turns.length ? turns[turns.length - 1].id : null;
  }

  /** Sends `createChat` (the demo makes the chat itself). */
  _createChat(params) {
    return this.client.request('createChat', params);
  }

  /** Why the shown chat of a session (or `from`) can't be forked right now: a sentence, or null when it can. */
  forkProblem(sessionUri, from = this.chatFor(sessionUri)) {
    if (!this.client) return 'Not connected to your computer';
    if (!this.canFork(sessionUri)) return "This session's agent can't fork its conversation";
    if (this.forks.has(sessionUri)) return 'A fork of this session is being made: wait until it’s there';
    if (!this.sessionState.get(sessionUri) || !from || !this.chatState.get(from)) return 'This session is still loading';
    if (!this.forkPoint(from)) return 'There is nothing to fork yet: wait for the first answer';
    return null;
  }

  /** The fork of a session being made right now ({chat, from, at}), or null. */
  forking(sessionUri) {
    return this.forks.get(sessionUri) || null;
  }

  /**
   * Forks a chat of a session (`from`, the one shown by default) into a new chat of the same session, with
   * its conversation up to its last finished turn (or `turnId`), like VS Code's Fork Conversation. With a
   * text (or files), the fork starts on it at once, with `model`. Resolves to the new chat as soon as the
   * session has it: VS Code adds it before it answers, and that answer can come much later (or get lost
   * with a dropped connection). Every fork ends with a `fork` event too, {sessionUri, chat} or {sessionUri,
   * error}, for the screen that is open by then; `draft` (what the fork sheet had) is kept when it fails.
   */
  async forkChat(sessionUri, { from = this.chatFor(sessionUri), turnId, text = '', attachments, model, draft, timeoutMs = FORK_TIMEOUT_MS } = {}) {
    const why = this.forkProblem(sessionUri, from);
    if (why) throw new Error(why);
    const st = this.sessionState.get(sessionUri);
    const chat = newChatUri(st.defaultChat || from);
    const params = { channel: sessionUri, chat, source: { kind: 'fork', chat: from, turnId: turnId || this.forkPoint(from) } };
    if (text || attachments?.length) {
      const message = { text: text || '', origin: { kind: 'user' } };
      if (attachments?.length) message.attachments = attachments;
      if (model) message.model = model;
      params.initialMessage = message;
    }
    this.forks.set(sessionUri, { chat, from, at: Date.now() });
    this.forkDrafts.delete(sessionUri);
    // What a model picked for the fork is checked against when the fork opens (see _applyForkModel): read
    // now, while the chat is open (it may not be by the time the fork is there).
    const point = this.chatState.get(from)?.turns?.find((t) => t.id === params.source.turnId)?.startedAt;
    const was = this.modelFor(from);
    this._emit('sessions', sessionUri);
    // In the session's state (while it's open) or in the session list (always).
    const there = () => [this.sessionState.get(sessionUri)?.chats, this.sessions.get(sessionUri)?.chats].some((list) => list?.some((c) => c.resource === chat));
    let timer = null;
    let onChange = null;
    let outcome;
    try {
      await new Promise((resolve, reject) => {
        onChange = () => {
          if (there()) resolve();
        };
        this.addEventListener('change', onChange);
        const minutes = Math.round(timeoutMs / 60000);
        timer = setTimeout(() => reject(new Error(`The forked chat didn't appear${minutes >= 1 ? ` within ${minutes} minute${minutes === 1 ? '' : 's'}` : ''}. If your computer is still making it, it shows up in the session when it's ready.`)), timeoutMs);
        let sent;
        try {
          sent = Promise.resolve(this._createChat(params));
        } catch (err) {
          sent = Promise.reject(err);
        }
        sent.then(() => {
          if (there()) resolve();
        }, (err) => {
          // A long conversation can take VS Code longer to copy than a request waits, and a request sent just
          // before the connection dropped may have arrived: the fork may still come.
          if (err instanceof RpcTimeoutError || dropped(err)) return;
          if (there()) resolve();
          else reject(new Error(`The fork could not be created: ${errorText(err).replace(/\.$/, '')}.`));
        });
        if (there()) resolve();
      });
      outcome = { sessionUri, chat, message: !!params.initialMessage };
    } catch (err) {
      outcome = { sessionUri, error: err };
    } finally {
      clearTimeout(timer);
      this.removeEventListener('change', onChange);
      this.forks.delete(sessionUri);
    }
    if (outcome.error) {
      if (draft) this.forkDrafts.set(sessionUri, draft);
    } else if (model && !params.initialMessage) {
      this._forkModels.set(chat, { model, at: Date.now(), point, was });
      this._applyForkModel(chat);
    }
    this._emit('sessions', sessionUri);
    this.dispatchEvent(new CustomEvent('fork', { detail: outcome }));
    if (outcome.error) throw outcome.error;
    return chat;
  }

  /**
   * A fork made without a message starts with the model picked for it: once its chat is open, the model
   * becomes its draft's, as VS Code's picker would set it. Only for a fork nobody has used yet: opened soon
   * after it was made, with no turn after the copied ones and no other model picked for it (in VS Code,
   * say). Nothing changes when it already has that model.
   */
  _applyForkModel(chat) {
    const want = this._forkModels.get(chat);
    const cs = this.chatState.get(chat);
    if (!want || !cs || !this.client) return;
    this._forkModels.delete(chat);
    const same = (a, b) => !!a && !!b && a.id === b.id && JSON.stringify(a.config || {}) === JSON.stringify(b.config || {});
    if (Date.now() - want.at > FORK_MODEL_MS) return;
    // Copied turns keep the times they started at: a later one is the fork's own (unknown: not applied).
    const last = cs.turns?.[cs.turns.length - 1];
    if (cs.activeTurn || !want.point || last?.startedAt !== want.point) return;
    const draft = cs.draft?.model;
    if (draft && !same(draft, want.was) && !same(draft, want.model)) return;
    if (same(this.modelFor(chat), want.model)) return;
    try {
      this.setModel(chat, want.model);
    } catch {
      /* offline: the fork keeps the model it has */
    }
  }

  /** Marks a chat read on every client (VS Code shows unread chats under their session). */
  markChatRead(chat) {
    const status = this.chatState.get(chat)?.status;
    if (typeof status === 'number' && !has(status, S.IsRead)) this._dispatch(chat, { type: 'chat/isReadChanged', isRead: true });
  }

  /** Archives a chat of a session (a fork): VS Code then no longer lists it under the session. */
  archiveChat(chat, archived = true) {
    this._dispatch(chat, { type: 'chat/isArchivedChanged', isArchived: archived });
  }

  /** The session's other conversations that wait for you (a fork asking while the main chat is shown). */
  othersWaiting(sessionUri, chat = this.chatFor(sessionUri)) {
    const st = this.sessionState.get(sessionUri);
    return st ? otherThreadsWaiting(st, chat) : [];
  }

  // ------------------------------------------------------------------ queries

  agents() {
    return this.root?.agents || [];
  }

  models(provider) {
    return this.agents().find((a) => a.provider === provider)?.models || [];
  }

  /**
   * A session's status, corrected with its state when this app has it: a working session must not
   * show "Error" because an older sub-agent failed (see effectiveStatus; current extensions already
   * send corrected statuses, this covers older ones), and it only "needs you" while a request is
   * really open in the chat this app follows (see waitingOn) or another of its conversations asks.
   */
  statusFor(summary) {
    const raw = summary?.status;
    if (typeof raw !== 'number') return raw;
    const st = this.sessionState.get(summary.resource);
    let status = (raw & 31) === S.Error ? effectiveStatus(raw, st) : raw;
    if (has(status, S.Input) && st) {
      const chat = this.chatFor(summary.resource);
      const cs = chat ? this.chatState.get(chat) : null;
      if (cs && waitingOn(st, chat, cs) === 0 && !otherThreadsWaiting(st, chat).length) {
        const busy = !!cs.activeTurn || threadsOf(st).some((c) => c.resource !== chat && typeof c.status === 'number' && has(c.status, S.InProgress));
        status = (status & ~31) | (busy ? S.InProgress : S.Idle);
      }
    }
    return status;
  }

  sortedSessions() {
    const arr = [...this.sessions.values()].filter((s) => !has(s.status, S.IsArchived)).map((s) => {
      const status = this.statusFor(s);
      return status === s.status ? s : { ...s, status };
    });
    const rank = (s) => (has(s.status, S.Input) ? 0 : has(s.status, S.InProgress) ? 1 : 2);
    return arr.sort((a, b) => rank(a) - rank(b) || String(b.modifiedAt).localeCompare(String(a.modifiedAt)));
  }

  recentFolders() {
    const seen = new Map();
    for (const s of [...this.sessions.values()].sort((a, b) => String(b.modifiedAt).localeCompare(String(a.modifiedAt)))) {
      for (const d of s.workingDirectories || []) if (!seen.has(d)) seen.set(d, s.modifiedAt);
    }
    return [...seen.keys()];
  }

  // ------------------------------------------------------------------ actions

  _dispatch(channel, action) {
    if (!this.client) throw new Error('Not connected to your computer');
    this.client.dispatch(channel, action);
  }

  /**
   * The model (with its options) the chat's next message uses. It is the chat's shared draft — the
   * same selection VS Code's model picker shows — so both sides always agree.
   */
  modelFor(chat) {
    const pending = this.draftModels.get(chat);
    if (pending && Date.now() - pending.at < 15000) return pending.model;
    const cs = this.chatState.get(chat);
    if (cs?.draft?.model) return cs.draft.model;
    const last = [...(cs?.turns || [])].reverse().find((t) => t.message?.model)?.message.model;
    return cs?.activeTurn?.message?.model || last || null;
  }

  /** Picks the model and its options for the chat on every client (VS Code's picker follows). */
  setModel(chat, model) {
    const cs = this.chatState.get(chat);
    if (!cs) throw new Error('This session is still loading');
    const draft = { ...(cs.draft || { text: '', origin: { kind: 'user' } }), model };
    this.draftModels.set(chat, { model, at: Date.now() });
    this._dispatch(chat, { type: 'chat/draftChanged', draft });
    this._emit('chat', chat);
  }

  sendMessage(sessionUri, { text, attachments, model, chat = this.chatFor(sessionUri) }) {
    if (!chat) throw new Error('This session is still loading');
    const cs = this.chatState.get(chat);
    const message = { text, origin: { kind: 'user' } };
    if (attachments?.length) message.attachments = attachments;
    if (model) message.model = model;
    if (cs?.activeTurn) {
      this._dispatch(chat, { type: 'chat/pendingMessageSet', kind: 'queued', id: uuid(), message });
      return 'queued';
    }
    const turnId = uuid();
    this.localTurns.set(turnId, { chat, message, at: Date.now() });
    this._dispatch(chat, { type: 'chat/turnStarted', turnId, startedAt: new Date().toISOString(), message });
    this._emit('chat', chat);
    return 'sent';
  }

  /** Adds guidance to the running turn (VS Code's "Steer with Message"). */
  steer(sessionUri, { text, attachments, chat = this.chatFor(sessionUri) }) {
    if (!chat) throw new Error('This session is still loading');
    const message = { text, origin: { kind: 'user' } };
    if (attachments?.length) message.attachments = attachments;
    this._dispatch(chat, { type: 'chat/pendingMessageSet', kind: 'steering', id: uuid(), message });
  }

  /**
   * Stops the running turn, then sends the message as a new turn — what VS Code's "Stop and Send" does.
   * (Not through the queue: VS Code's agent host only drains it after a turn that finished normally.)
   */
  stopAndSend(sessionUri, { text, attachments, model, chat = this.chatFor(sessionUri) }, { timeoutMs = 15000 } = {}) {
    if (!chat) throw new Error('This session is still loading');
    const turn = this.chatState.get(chat)?.activeTurn;
    const send = () => this.sendMessage(sessionUri, { text, attachments, model, chat });
    if (!turn) return Promise.resolve(send());
    return new Promise((resolve, reject) => {
      let timer = null;
      let done = false;
      const stopped = () => this.chatState.get(chat)?.activeTurn?.id !== turn.id;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.removeEventListener('change', onChange);
        try {
          resolve(send());
        } catch (err) {
          reject(err);
        }
      };
      // Deferred: the host may confirm the stop while it is still handling it.
      const onChange = (e) => {
        if (e.detail.uri === chat && stopped()) queueMicrotask(finish);
      };
      this.addEventListener('change', onChange);
      // The PC never confirmed the stop (e.g. the connection dropped): the message goes to the queue.
      timer = setTimeout(finish, timeoutMs);
      try {
        this.cancelTurn(chat);
      } catch (err) {
        done = true;
        clearTimeout(timer);
        this.removeEventListener('change', onChange);
        reject(err);
        return;
      }
      if (stopped()) queueMicrotask(finish);
    });
  }

  removePending(chat, kind, id) {
    this._dispatch(chat, { type: 'chat/pendingMessageRemoved', kind, id });
  }

  /** The messages waiting in a chat: steering first, then the queue. */
  pendingMessages(chat) {
    return pendingOf(this.chatState.get(chat));
  }

  _pending(chat, kind, id) {
    return this.pendingMessages(chat).find((m) => m.id === id && m.kind === kind) || null;
  }

  /** Changes the text of a message that is still waiting (VS Code's "Edit" on a queued message). */
  editPending(chat, kind, id, text) {
    const cur = this._pending(chat, kind, id);
    if (!cur) throw new Error('That message was already sent to the agent');
    if (!text.trim()) return this.removePending(chat, kind, id);
    // The same id replaces the message where it is in the queue.
    this._dispatch(chat, { type: 'chat/pendingMessageSet', kind, id, message: { ...cur.message, text } });
  }

  /** Sends a queued message to the running agent now (VS Code's "Send Immediately"). */
  sendPendingNow(sessionUri, chat, id) {
    const cur = this._pending(chat, 'queued', id);
    if (!cur) throw new Error('That message was already sent to the agent');
    this.removePending(chat, 'queued', id);
    if (this.chatState.get(chat)?.activeTurn) this.steer(sessionUri, { text: cur.message.text, attachments: cur.message.attachments, chat });
    else this.sendMessage(sessionUri, { text: cur.message.text, attachments: cur.message.attachments, model: cur.message.model, chat });
  }

  /**
   * Delivers a steering message the agent hasn't taken yet: stops the running turn and sends it as a new
   * one. VS Code 1.144 holds steering sent during a turn that steering started until that turn ends.
   */
  deliverSteeringNow(sessionUri, chat, id) {
    const cur = this._pending(chat, 'steering', id);
    if (!cur) throw new Error('That message was already sent to the agent');
    this.removePending(chat, 'steering', id);
    return this.stopAndSend(sessionUri, { text: cur.message.text, attachments: cur.message.attachments, model: cur.message.model || this.modelFor(chat) || undefined, chat });
  }

  /** When this phone first saw a message waiting (a steering message waiting long seems stuck). */
  waitingSince(id) {
    if (!this._seenPending.has(id)) {
      if (this._seenPending.size > 200) this._seenPending.delete(this._seenPending.keys().next().value);
      this._seenPending.set(id, Date.now());
    }
    return this._seenPending.get(id);
  }

  confirmTool(chat, turnId, toolCallId, approved, option) {
    if (approved) this._dispatch(chat, { type: 'chat/toolCallConfirmed', turnId, toolCallId, approved: true, confirmed: 'user-action', ...(option ? { selectedOptionId: option } : {}) });
    else this._dispatch(chat, { type: 'chat/toolCallConfirmed', turnId, toolCallId, approved: false, reason: 'denied', ...(option ? { selectedOptionId: option } : {}) });
  }

  confirmResult(chat, turnId, toolCallId, approved) {
    this._dispatch(chat, { type: 'chat/toolCallResultConfirmed', turnId, toolCallId, approved });
  }

  answerInput(chat, requestId, response, answers) {
    this._dispatch(chat, { type: 'chat/inputCompleted', requestId, response, ...(answers ? { answers } : {}) });
  }

  /**
   * Lets the agent go on without an MCP server that waits for a sign-in only the computer can do. Every
   * call waiting on it, in any of the session's chats (sub-agents too), ends as skipped, like VS Code's
   * Cancel: that releases the sign-in the agent waits on. Returns how many calls it ended.
   */
  skipSignIn(sessionUri, key) {
    const calls = new Map();
    const add = (chat, turnId, tc) => {
      if (tc?.status === 'auth-required' && signInKey(tc) === key) calls.set(`${chat}\0${tc.toolCallId}`, { chat, turnId, tc });
    };
    for (const r of this.sessionState.get(sessionUri)?.inputNeeded || []) if (r.kind === 'toolAuthentication') add(r.chat, r.turnId, r.toolCall);
    const chat = this.chatFor(sessionUri);
    const turn = chat ? this.chatState.get(chat)?.activeTurn : null;
    for (const p of turn?.responseParts || []) if (p.kind === 'toolCall') add(chat, turn.id, p.toolCall);
    if (!calls.size) throw new Error('Nothing is waiting for that sign-in anymore');
    for (const { chat: c, turnId, tc } of calls.values()) {
      const name = tc.displayName || tc.toolName;
      this._dispatch(c, {
        type: 'chat/toolCallComplete',
        turnId,
        toolCallId: tc.toolCallId,
        result: { success: false, pastTenseMessage: `Skipped ${name}`, error: { message: `The user chose to continue without signing in to ${serverName(tc)}, so ${name} didn't run.`, code: 'cancelled' } },
      });
    }
    return calls.size;
  }

  cancelTurn(chat) {
    const t = this.chatState.get(chat)?.activeTurn;
    if (!t) return;
    this._dispatch(chat, { type: 'chat/turnCancelled', turnId: t.id, duration: Math.max(0, Date.now() - Date.parse(t.startedAt || new Date().toISOString())) });
  }

  resumeTurn(chat, turnId) {
    this._dispatch(chat, { type: 'chat/turnResume', turnId });
  }

  /**
   * The settings a chat runs with (agent mode, tool approvals): the session's, with the chat's own on top
   * (VS Code's pickers set mode and approvals per chat). VS Code takes only settings the session's schema
   * lets a chat have.
   */
  configFor(sessionUri, chat = this.chatFor(sessionUri)) {
    const cfg = this.sessionState.get(sessionUri)?.config;
    if (!cfg) return null;
    const own = chat ? this.chatState.get(chat)?.config?.values : null;
    const props = cfg.schema?.properties || {};
    const mine = Object.entries(own || {}).filter(([k]) => props[k]?.chatMutable);
    return mine.length ? { ...cfg, values: { ...cfg.values, ...Object.fromEntries(mine) } } : cfg;
  }

  /**
   * Changes settings like VS Code does: those a chat can have go to the chat (so they apply even where the
   * chat had its own), the rest to the session. Computers that don't know chat settings get them all on
   * the session.
   */
  setConfig(sessionUri, config, chat = this.chatFor(sessionUri)) {
    const props = this.sessionState.get(sessionUri)?.config?.schema?.properties || {};
    const perChat = !!chat && this.chatState.has(chat) && !!this.protocolVersion && compareProtocolVersions(this.protocolVersion, CHAT_CONFIG_SINCE) >= 0;
    const forChat = {};
    const forSession = {};
    for (const [k, v] of Object.entries(config)) (perChat && props[k]?.chatMutable ? forChat : forSession)[k] = v;
    if (Object.keys(forChat).length) this._dispatch(chat, { type: 'chat/configChanged', config: forChat });
    if (Object.keys(forSession).length) this._dispatch(sessionUri, { type: 'session/configChanged', config: forSession });
  }

  markRead(sessionUri) {
    const s = this.sessions.get(sessionUri);
    if (s && !has(s.status, S.IsRead)) this._dispatch(sessionUri, { type: 'session/isReadChanged', isRead: true });
  }

  rename(sessionUri, title) {
    this._dispatch(sessionUri, { type: 'session/titleChanged', title });
  }

  archive(sessionUri, archived = true) {
    this._dispatch(sessionUri, { type: 'session/isArchivedChanged', isArchived: archived });
  }

  async loadOlder(chat) {
    const cursor = this.chatState.get(chat)?.turnsNextCursor;
    if (!cursor || !this.client) return;
    await this.client.request('fetchTurns', { channel: chat, cursor });
  }

  async listDirectory(uri) {
    const r = await this.client.request('resourceList', { channel: ROOT, uri });
    return (r.entries || []).filter((e) => e.type === 'directory' && !e.name.startsWith('.')).map((e) => e.name).sort((a, b) => a.localeCompare(b));
  }

  async readFile(uri) {
    return this.client.request('resourceRead', { channel: ROOT, uri });
  }

  /** A picture from the PC, always as base64 (a text read would mangle the bytes). */
  async readImage(uri) {
    if (!this.client) throw new Error('Not connected to your computer');
    return this.client.request('resourceRead', { channel: ROOT, uri, encoding: 'base64' });
  }

  /**
   * Creates a session, waits until it is ready and sends the first message. `modelAtStart` also sends
   * the model with the request, for hosts that start the session with it (the Copilot app plugin).
   * `prepare(uri)` runs once the session exists and before the first message, and returns more
   * attachments for it: files sent from the device go into the new session's folder on the PC. If it
   * fails, no message is sent and the error carries the new session's address (`sessionUri`).
   */
  async createSession({ provider, folder, config, text, model, attachments, prepare, modelAtStart = false }) {
    if (!this.client) throw new Error('Not connected to your computer');
    const uri = `${provider}:/${uuid()}`;
    await this.client.request('createSession', { channel: uri, provider, workingDirectories: [folder], ...(config ? { config } : {}), ...(modelAtStart && model ? { model } : {}) });
    const stop = this.watchSession(uri);
    try {
      const chat = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.removeEventListener('change', check);
          reject(new Error('The new session did not open in time'));
        }, 60000);
        const check = () => {
          const st = this.sessionState.get(uri);
          if (st?.lifecycle === 'creationFailed') {
            clearTimeout(timer);
            this.removeEventListener('change', check);
            reject(new Error(st.creationError?.message || 'Your computer could not create the session'));
            return;
          }
          const c = this.chatFor(uri);
          // VS Code's host materialises the backend lazily on the first turn, so a session can
          // stay in 'creating' until we send the first message; the default chat exists already.
          if (st && c && this.chatState.get(c)) {
            clearTimeout(timer);
            this.removeEventListener('change', check);
            resolve(c);
          }
        };
        this.addEventListener('change', check);
        check();
      });
      void chat;
      let all = attachments || [];
      if (prepare) {
        try {
          all = [...all, ...((await prepare(uri)) || [])];
        } catch (err) {
          err.sessionUri = uri;
          throw err;
        }
      }
      if (text || all.length) this.sendMessage(uri, { text: text || '', model, attachments: all });
      return uri;
    } finally {
      setTimeout(stop, 1000);
    }
  }

  async disposeSession(uri) {
    await this.client.request('disposeSession', { channel: uri });
    this.sessions.delete(uri);
    this._emit('sessions');
  }
}
