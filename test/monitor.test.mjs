// SessionMonitor against a scripted agent host connection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SessionMonitor } = require('../extension/core/monitor.js');

/** A fake agent host connection: `reply` answers requests; `emit` pushes frames whenever the test wants. */
function scriptedConnection(reply) {
  const conn = new EventEmitter();
  conn.requests = [];
  conn.send = (text) => {
    const m = JSON.parse(text);
    conn.requests.push(m);
    const frames = reply(m) || [];
    queueMicrotask(() => conn.emitFrames(frames));
  };
  // Like one TCP read in wslite: every frame back to back in the same tick.
  conn.emitFrames = (frames) => {
    for (const f of frames) conn.emit('message', JSON.stringify(f), false);
  };
  conn.close = () => conn.emit('close');
  return conn;
}

async function waitUntil(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('a session tracked for an error status keeps the actions it gets before its snapshot is in', async () => {
  const S = 'copilotcli:/s1';
  const conn = scriptedConnection((m) => {
    const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
    if (m.method === 'initialize') return [ok({ protocolVersion: '0.9.0', serverSeq: 5, snapshots: [{ resource: 'ahp-root://', fromSeq: 5, state: { agents: [] } }] })];
    // A sub-agent failed while the main chat is still working: the host reports the whole session as failed.
    if (m.method === 'listSessions') return [ok({ items: [{ resource: S, provider: 'copilotcli', title: 'Work', status: 2 }] })];
    if (m.method === 'subscribe') return []; // answered by the test
    return m.id !== undefined ? [ok({})] : [];
  });
  const monitor = new SessionMonitor({ getEndpoint: () => ({ type: 'test' }), openConnection: async () => conn });
  const pushed = [];
  monitor.on('effective', (e) => pushed.push(e));
  monitor.start();
  try {
    await waitUntil(() => conn.requests.some((m) => m.method === 'subscribe'));
    const sub = conn.requests.find((m) => m.method === 'subscribe');
    const action = (serverSeq, status) => ({ jsonrpc: '2.0', method: 'action', params: { channel: S, serverSeq, action: { type: 'session/chatUpdated', chat: 'c1', changes: { status } } } });
    // The client can process actions before the subscribe reply resolves (both arrive in one read).
    conn.emitFrames([action(5, 16), action(6, 1)]);
    await new Promise((r) => setTimeout(r, 50));
    conn.emitFrames([{ jsonrpc: '2.0', id: sub.id, result: { snapshot: { resource: S, fromSeq: 5, state: { defaultChat: 'c1', chats: [{ resource: 'c1', status: 8 }, { resource: 'c2', status: 2, interactivity: 'read-only' }] } } } }]);
    await waitUntil(() => monitor.tracked.get(S)?.state);
    assert.equal(monitor.adjustSummary({ resource: S, status: 2 }).status, 1, 'the finished main chat is not lost (and seq 5 is not re-applied)');
    assert.deepEqual(pushed.at(-1), { uri: S, status: 1 });
    assert.equal(monitor.tracked.get(S).pending.length, 0);

    // Later actions still apply; stale ones are ignored.
    conn.emitFrames([action(4, 16), action(7, 8)]);
    await waitUntil(() => monitor.adjustSummary({ resource: S, status: 2 }).status === 8);
  } finally {
    monitor.stop();
  }
});

test('a session with a fork notifies for the chat that asks or finishes, once; a session with one chat as before', async () => {
  const S = 'copilotcli:/s1';
  const MAIN = 'ahp-chat://default/s1';
  const FORK = 'ahp-chat://f1/s1';
  const SOLO = 'ahp-chat://default/s2';
  const chatsWith = (main, fork) => [{ resource: MAIN, title: '', status: main, origin: { kind: 'user' } }, { resource: FORK, title: 'Fix the tests', status: fork, origin: { kind: 'fork', chat: MAIN, turnId: 't1' } }];
  const conn = scriptedConnection((m) => {
    const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
    if (m.method === 'initialize') return [ok({ protocolVersion: '1.1.0', serverSeq: 5, snapshots: [{ resource: 'ahp-root://', fromSeq: 5, state: { agents: [] } }] })];
    if (m.method === 'listSessions') {
      return [ok({ items: [
        { resource: S, provider: 'copilotcli', title: 'Work', status: 8 | 32, defaultChat: MAIN, chats: chatsWith(8 | 32, 8 | 32) },
        { resource: 'copilotcli:/s2', provider: 'copilotcli', title: 'Solo', status: 8 | 32, defaultChat: SOLO, chats: [{ resource: SOLO, status: 8 | 32, origin: { kind: 'user' } }] },
      ] })];
    }
    if (m.method === 'subscribe' && m.params.channel === S) {
      const inputNeeded = [
        { id: 'r0', kind: 'toolConfirmation', chat: 'ahp-chat://subagent/s1/x', toolCall: { toolCallId: 'r0', toolName: 'run', displayName: 'Run', invocationMessage: 'Run the build' } },
        { id: 'r1', kind: 'chatInput', chat: FORK, request: { message: 'Which browser should the tests use?' } },
      ];
      return [ok({ snapshot: { resource: S, fromSeq: 5, state: { defaultChat: MAIN, chats: chatsWith(8 | 32, 16 | 8 | 32), inputNeeded } } })];
    }
    if (m.method === 'subscribe' && m.params.channel === FORK) return [ok({ snapshot: { resource: FORK, fromSeq: 5, state: { turns: [{ id: 'f1', responseParts: [{ kind: 'markdown', id: 'p', content: 'The tests are **faster**.' }] }] } } })];
    return m.id !== undefined ? [ok({})] : [];
  });
  const monitor = new SessionMonitor({ getEndpoint: () => ({ type: 'test' }), openConnection: async () => conn });
  const seen = [];
  monitor.on('transition', (t) => seen.push([t.kind, t.session.resource, t.chat || null]));
  monitor.start();
  const change = (session, changes) => conn.emitFrames([{ jsonrpc: '2.0', method: 'root/sessionSummaryChanged', params: { channel: 'ahp-root://', session, changes } }]);
  const settle = () => new Promise((r) => setTimeout(r, 40));
  try {
    await waitUntil(() => monitor.connected);
    // The fork asks while the main chat works: the session needs you, because of the fork.
    change(S, { status: 16 | 8 | 32, chats: chatsWith(8 | 32, 16 | 8 | 32) });
    await settle();
    assert.deepEqual(seen, [['input', S, FORK]]);
    assert.deepEqual(await monitor.describeInput(S, FORK), { text: 'Which browser should the tests use?', chat: FORK, kind: 'question', thread: FORK });
    assert.equal((await monitor.describeInput(S)).thread, MAIN, 'a sub-agent\'s request belongs to the main chat');
    // The fork finishes while the main chat works on: the session still works, the fork notifies.
    change(S, { status: 8 | 32, chats: chatsWith(8 | 32, 1) });
    await settle();
    assert.deepEqual(seen.slice(1), [['done', S, FORK]]);
    assert.deepEqual(monitor.forkOf(S, FORK), { chat: FORK, title: 'Fix the tests' });
    assert.equal(monitor.forkOf(S, MAIN), null);
    assert.deepEqual(await monitor.describeDone(S, FORK), { text: 'The tests are faster.', chat: FORK });
    // Then the main chat finishes: the session is done, for its main chat.
    change(S, { status: 1, chats: chatsWith(1, 1) });
    await settle();
    assert.deepEqual(seen.slice(2), [['done', S, MAIN]]);
    // A session with one chat: as before.
    change('copilotcli:/s2', { status: 1, chats: [{ resource: SOLO, status: 1, origin: { kind: 'user' } }] });
    await settle();
    assert.deepEqual(seen.slice(3), [['done', 'copilotcli:/s2', SOLO]]);
    assert.equal(monitor.forkOf('copilotcli:/s2', SOLO), null);
  } finally {
    monitor.stop();
  }
});

test('a session the host reports as failed (an old sub-agent) tells once, for the fork, when its fork finishes or fails', async () => {
  const S = 'copilotcli:/s3';
  const MAIN = 'ahp-chat://default/s3';
  const FORK = 'ahp-chat://f1/s3';
  const chats = (fork) => [{ resource: MAIN, status: 1 | 32, origin: { kind: 'user' } }, { resource: FORK, title: 'Docs', status: fork, origin: { kind: 'fork', chat: MAIN, turnId: 't1' } }];
  const conn = scriptedConnection((m) => {
    const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
    if (m.method === 'initialize') return [ok({ protocolVersion: '1.1.0', serverSeq: 5, snapshots: [{ resource: 'ahp-root://', fromSeq: 5, state: { agents: [] } }] })];
    if (m.method === 'listSessions') return [ok({ items: [{ resource: S, provider: 'copilotcli', title: 'Work', status: 2 | 32, defaultChat: MAIN, chats: chats(8 | 32) }] })];
    // Its state: the main chat is idle, the fork works, and a sub-agent failed long ago.
    if (m.method === 'subscribe') return [ok({ snapshot: { resource: S, fromSeq: 5, state: { defaultChat: MAIN, chats: [...chats(8 | 32), { resource: 'ahp-chat://subagent/s3/x', status: 2, origin: { kind: 'tool', chat: MAIN, turnId: 't1' } }] } } })];
    return m.id !== undefined ? [ok({})] : [];
  });
  const monitor = new SessionMonitor({ getEndpoint: () => ({ type: 'test' }), openConnection: async () => conn });
  const seen = [];
  monitor.on('transition', (t) => seen.push([t.kind, t.session.resource, t.chat || null]));
  monitor.start();
  const state = (serverSeq, status) => ({ jsonrpc: '2.0', method: 'action', params: { channel: S, serverSeq, action: { type: 'session/chatUpdated', chat: FORK, changes: { status } } } });
  const list = (status) => ({ jsonrpc: '2.0', method: 'root/sessionSummaryChanged', params: { channel: 'ahp-root://', session: S, changes: { chats: chats(status) } } });
  const settle = () => new Promise((r) => setTimeout(r, 40));
  try {
    await waitUntil(() => monitor.tracked.get(S)?.state);
    assert.equal(monitor.adjustSummary({ resource: S, status: 2 | 32 }).status & 31, 8, 'working, while its fork works');
    // The fork finishes: its session's state says so first, then the session list.
    conn.emitFrames([state(6, 1)]);
    await settle();
    conn.emitFrames([list(1)]);
    await settle();
    assert.deepEqual(seen, [['done', S, FORK]]);
    // It works again, then fails: the session list says so first this time.
    conn.emitFrames([state(7, 8 | 32), list(8 | 32)]);
    await settle();
    conn.emitFrames([list(2)]);
    await settle();
    conn.emitFrames([state(8, 2)]);
    await settle();
    assert.deepEqual(seen.slice(1), [['error', S, FORK]], 'no "done" for the main chat, which did nothing');
  } finally {
    monitor.stop();
  }
});

test('a fork failing in a working session, and a first fork that comes as the main chat finishes, tell once, for the right chat', async () => {
  const S = 'copilotcli:/s4';
  const MAIN = 'ahp-chat://default/s4';
  const FORK = 'ahp-chat://f1/s4';
  const S2 = 'copilotcli:/s5';
  const M2 = 'ahp-chat://default/s5';
  const fork = (status) => ({ resource: FORK, title: 'Docs', status, origin: { kind: 'fork', chat: MAIN, turnId: 't1' } });
  const main = (resource, status) => ({ resource, status, origin: { kind: 'user' } });
  const conn = scriptedConnection((m) => {
    const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
    if (m.method === 'initialize') return [ok({ protocolVersion: '1.1.0', serverSeq: 5, snapshots: [{ resource: 'ahp-root://', fromSeq: 5, state: { agents: [] } }] })];
    if (m.method === 'listSessions') {
      return [ok({ items: [
        { resource: S, provider: 'copilotcli', title: 'Work', status: 8 | 32, defaultChat: MAIN, chats: [main(MAIN, 1 | 32), fork(8 | 32)] },
        { resource: S2, provider: 'copilotcli', title: 'Solo', status: 1 | 32, defaultChat: M2, chats: [main(M2, 1 | 32)] },
      ] })];
    }
    if (m.method === 'subscribe' && m.params.channel === S) return [ok({ snapshot: { resource: S, fromSeq: 5, state: { defaultChat: MAIN, chats: [main(MAIN, 1 | 32), fork(2 | 32)] } } })];
    return m.id !== undefined ? [ok({})] : [];
  });
  const monitor = new SessionMonitor({ getEndpoint: () => ({ type: 'test' }), openConnection: async () => conn });
  const seen = [];
  monitor.on('transition', (t) => seen.push([t.kind, t.session.resource, t.chat || null]));
  monitor.start();
  const change = (session, changes) => conn.emitFrames([{ jsonrpc: '2.0', method: 'root/sessionSummaryChanged', params: { channel: 'ahp-root://', session, changes } }]);
  const settle = () => new Promise((r) => setTimeout(r, 40));
  try {
    await waitUntil(() => monitor.connected);
    // Only the fork works, and fails: the host shows the whole session as failed, so it's followed from now.
    change(S, { status: 2 | 32, chats: [main(MAIN, 1 | 32), fork(2 | 32)] });
    await waitUntil(() => monitor.tracked.get(S)?.state);
    await settle();
    assert.deepEqual(seen, [['error', S, FORK]], 'the fork failed; the main chat didn\'t finish anything');
    // A session with one chat starts working, then finishes as its first fork comes.
    change(S2, { status: 8 | 32, chats: [main(M2, 8 | 32)] });
    await settle();
    change(S2, { status: 1 | 32, chats: [main(M2, 1 | 32), { ...fork(1 | 32), resource: 'ahp-chat://f2/s5', origin: { kind: 'fork', chat: M2, turnId: 't1' } }] });
    await settle();
    assert.deepEqual(seen.slice(1), [['done', S2, M2]]);
  } finally {
    monitor.stop();
  }
});

test('a notification never loads the whole chat of a session that keeps a lot on disk', async () => {
  const S = 'copilotcli:/big';
  const CHAT = 'ahp-chat:/big';
  const conn = scriptedConnection((m) => {
    const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
    if (m.method === 'initialize') return [ok({ protocolVersion: '1.1.0', serverSeq: 5, snapshots: [{ resource: 'ahp-root://', fromSeq: 5, state: { agents: [] } }] })];
    if (m.method === 'listSessions') return [ok({ items: [{ resource: S, provider: 'copilotcli', title: 'Big', status: 1 }] })];
    if (m.method === 'subscribe' && m.params.channel === S) return [ok({ snapshot: { resource: S, fromSeq: 5, state: { defaultChat: CHAT, chats: [{ resource: CHAT, status: 1 }] } } })];
    if (m.method === 'subscribe' && m.params.channel === CHAT) return [ok({ snapshot: { resource: CHAT, fromSeq: 5, state: { turns: [{ id: 't1', responseParts: [{ kind: 'markdown', id: 'p', content: 'All **done**: the app is live.' }] }] } } })];
    return m.id !== undefined ? [ok({})] : [];
  });
  // Like the CAIP chat: 462 MB on disk, most of it the copies its edits keep.
  let size = 462 * 1024 * 1024;
  const monitor = new SessionMonitor({ getEndpoint: () => ({ type: 'test' }), openConnection: async () => conn, storeSize: (uri) => (uri === S ? size : null) });
  monitor.start();
  try {
    await waitUntil(() => monitor.connected);
    const chatLoads = () => conn.requests.filter((m) => m.method === 'subscribe' && m.params.channel === CHAT).length;
    assert.deepEqual(await monitor.describeDone(S), { text: 'Finished.', chat: CHAT });
    assert.equal((await monitor.describeInput(S)).text, 'The agent is waiting for you.');
    assert.equal(chatLoads(), 0, 'its chat was not loaded');
    // An ordinary session: its last sentence, as before.
    size = 5 * 1024 * 1024;
    assert.deepEqual(await monitor.describeDone(S), { text: 'All done: the app is live.', chat: CHAT });
    assert.equal(chatLoads(), 1);
    size = null;
    assert.equal((await monitor.describeDone(S)).text, 'All done: the app is live.', 'unknown size: as before');
  } finally {
    monitor.stop();
  }
});