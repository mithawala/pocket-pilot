// Forking a session's conversation from the phone (VS Code 1.151's Fork Conversation): the request VS Code
// gets, waiting for the new chat, showing it, and sending to the chat that is shown.
import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTransport } from '../pwa/vendor/ahp/client/index.js';
import { HostStore } from '../pwa/js/model/host-store.js';
import { S } from '../pwa/js/lib/format.js';

const SESSION = 'copilotcli:/s1';
const MAIN = 'ahp-chat://default/Y29waWxvdGNsaTovczE';
const turn = (id, text) => ({ id, startedAt: '2026-12-16T20:00:00Z', state: 'complete', message: { text, origin: { kind: 'user' } }, responseParts: [{ kind: 'markdown', id: `${id}m`, content: `Answer to ${text}` }] });

/**
 * A scripted agent host with one session, whose chat has two finished turns. `fork`: how it answers
 * createChat ('ok' adds the chat to the session like VS Code, then answers; 'late' adds it and doesn't
 * answer, like a VS Code still busy with it; 'hold' waits for the test's finishFork(); 'refuse' errors;
 * 'silent' never adds it).
 */
function fakeHost(transport, { fork = 'ok', capabilities = { multipleChats: { fork: true } }, active = false, turns = [turn('t1', 'one'), turn('t2', 'two')] } = {}) {
  let seq = 100;
  const received = [];
  const subscriptions = new Set();
  const chats = new Map([[MAIN, { resource: MAIN, title: '', status: S.Idle | S.IsRead, turns, ...(active ? { activeTurn: { ...turn('t3', 'three'), state: undefined, responseParts: [] } } : {}) }]]);
  const sessionState = { provider: 'copilotcli', title: 'Work', status: S.Idle | S.IsRead, lifecycle: 'ready', defaultChat: MAIN, chats: [{ resource: MAIN, title: '', status: S.Idle | S.IsRead, origin: { kind: 'user' } }] };
  const send = (m) => transport.send(m);
  const push = (channel, action) => send({ jsonrpc: '2.0', method: 'action', params: { channel, action, serverSeq: ++seq } });
  let held = null;
  // Like VS Code: the conversation copied into the new chat, the chat added to the session (on its channel
  // and in the session list), then the answer.
  const addFork = ({ chat, source }) => {
    const from = chats.get(source.chat);
    const at = from.turns.findIndex((t) => t.id === source.turnId);
    const summary = { resource: chat, title: 'Forked: Work', status: S.Idle | S.IsRead, origin: { kind: 'fork', chat: source.chat, turnId: source.turnId } };
    chats.set(chat, { resource: chat, title: summary.title, status: summary.status, turns: from.turns.slice(0, at + 1).map((t) => ({ ...t, id: `${t.id}-copy` })) });
    sessionState.chats = [...sessionState.chats, summary];
    push(SESSION, { type: 'session/chatAdded', summary });
    send({ jsonrpc: '2.0', method: 'root/sessionSummaryChanged', params: { channel: 'ahp-root://', session: SESSION, changes: { chats: sessionState.chats } } });
    return chat;
  };
  (async () => {
    for (;;) {
      const f = await transport.recv();
      if (!f) return;
      const m = JSON.parse(f.text);
      received.push(m);
      const reply = (result) => send({ jsonrpc: '2.0', id: m.id, result });
      if (m.method === 'initialize') {
        reply({ protocolVersion: '1.1.0', serverSeq: seq, snapshots: [{ resource: 'ahp-root://', fromSeq: seq, state: { agents: [{ provider: 'copilotcli', displayName: 'Copilot', description: '', models: [], ...(capabilities ? { capabilities } : {}) }] } }] });
      } else if (m.method === 'listSessions') {
        reply({ items: [{ resource: SESSION, provider: 'copilotcli', title: 'Work', status: S.Idle | S.IsRead, modifiedAt: '2026-12-16T20:00:00Z', defaultChat: MAIN, chats: sessionState.chats }] });
      } else if (m.method === 'subscribe') {
        subscriptions.add(m.params.channel);
        const state = m.params.channel === SESSION ? sessionState : chats.get(m.params.channel);
        reply({ snapshot: { resource: m.params.channel, state: structuredClone(state), fromSeq: seq } });
      } else if (m.method === 'unsubscribe') {
        subscriptions.delete(m.params.channel);
      } else if (m.method === 'createChat') {
        if (fork === 'refuse') {
          send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Cannot fork: no turns to fork from' } });
          continue;
        }
        if (fork === 'hold') {
          held = m;
          continue;
        }
        if (fork === 'ok' || fork === 'late') {
          addFork(m.params);
          if (fork === 'late') continue;
        }
        reply(null);
      } else if (m.method === 'dispatchAction') {
        send({ jsonrpc: '2.0', method: 'action', params: { channel: m.params.channel, action: m.params.action, serverSeq: ++seq, origin: { clientId: 'phone', clientSeq: m.params.clientSeq } } });
      } else if (m.id !== undefined) {
        reply({});
      }
    }
  })();
  return {
    received,
    subscriptions,
    push,
    sessionState,
    chats,
    /** Ends the fork held back ('hold'): the chat is added and the request answered. */
    finishFork() {
      const m = held;
      held = null;
      const chat = addFork(m.params);
      send({ jsonrpc: '2.0', id: m.id, result: null });
      return chat;
    },
  };
}

function setup(hostOpts, storeOpts = { unsubscribeDelayMs: 40 }) {
  const [clientSide, serverSide] = InMemoryTransport.pair();
  const conn = new EventTarget();
  conn.state = 'online';
  const store = new HostStore(conn, storeOpts);
  const host = fakeHost(serverSide, hostOpts);
  conn.dispatchEvent(new CustomEvent('ready', { detail: { transport: clientSide } }));
  return { store, host };
}

const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('condition not met');
};

async function opened(hostOpts, storeOpts) {
  const env = setup(hostOpts, storeOpts);
  await until(() => env.store.sessionsLoaded);
  env.stop = env.store.watchSession(SESSION);
  await until(() => env.store.chatState.get(MAIN) && env.store.sessionState.get(SESSION));
  return env;
}

test('a fork asks VS Code for a new chat of the session from the last finished answer, and is there once the session lists it', async () => {
  const { store, host, stop } = await opened({ active: true });
  assert.equal(store.canFork(SESSION), true);
  assert.equal(store.forkPoint(MAIN), 't2', 'the answer being written is not part of it');
  const chat = await store.forkChat(SESSION);
  const req = host.received.find((m) => m.method === 'createChat');
  assert.match(req.params.chat, /^ahp-chat:\/\/[0-9a-f-]{36}\/Y29waWxvdGNsaTovczE$/, 'shaped like the main chat');
  assert.equal(chat, req.params.chat);
  assert.deepEqual(req.params, { channel: SESSION, chat, source: { kind: 'fork', chat: MAIN, turnId: 't2' } });
  assert.deepEqual(store.threads(SESSION).map((t) => [t.resource, t.main, t.title]), [[MAIN, true, 'Work'], [chat, false, 'Forked: Work']]);
  stop();
});

test('fork and send: the first message goes with the request, with the chat\'s model', async () => {
  const { store, host, stop } = await opened();
  const model = { id: 'claude-opus-5.5', config: { thinkingLevel: 'high' } };
  const atts = [{ type: 'simple', label: 'note', modelRepresentation: 'n' }];
  await store.forkChat(SESSION, { text: 'Now write the docs', attachments: atts, model });
  const req = host.received.find((m) => m.method === 'createChat');
  assert.deepEqual(req.params.initialMessage, { text: 'Now write the docs', origin: { kind: 'user' }, attachments: atts, model });
  stop();
});

test('a fork the computer refuses says why; one that never comes says so, and what was written for it is kept', async () => {
  const refused = await opened({ fork: 'refuse' });
  await assert.rejects(refused.store.forkChat(SESSION, { draft: { text: 'write the docs' } }), /^Error: The fork could not be created: Cannot fork: no turns to fork from\.$/);
  assert.deepEqual(refused.store.forkDrafts.get(SESSION), { text: 'write the docs' }, 'the fork sheet opens with it again');
  assert.equal(refused.store.forking(SESSION), null);
  refused.stop();
  const silent = await opened({ fork: 'silent' });
  await assert.rejects(silent.store.forkChat(SESSION, { timeoutMs: 100 }), /The forked chat didn't appear\. If your computer is still making it, it shows up in the session when it's ready\./);
  assert.equal(silent.store.threads(SESSION).length, 1);
  silent.stop();
});

test('a fork is there as soon as the session has it, however long VS Code takes to answer (it copies the whole conversation first)', async () => {
  const { store, host, stop } = await opened({ fork: 'late' }, { unsubscribeDelayMs: 40, requestTimeoutMs: 60000 });
  const events = [];
  store.addEventListener('fork', (e) => events.push(e.detail));
  const t0 = Date.now();
  const made = store.forkChat(SESSION, { text: 'Now write the docs', draft: { text: 'Now write the docs' } });
  // Being made: it shows (as a tab and under its session), and the session isn't forked twice at once.
  assert.equal(store.forking(SESSION)?.from, MAIN);
  assert.match(store.forkProblem(SESSION), /being made/);
  assert.equal(store.forkDrafts.has(SESSION), false, 'what goes with the fork leaves the sheet');
  const chat = await made;
  assert.ok(Date.now() - t0 < 1000, `there at once, without VS Code's answer (${Date.now() - t0} ms)`);
  assert.ok(host.received.some((m) => m.method === 'createChat'), 'asked');
  assert.equal(store.forking(SESSION), null);
  assert.equal(store.forkProblem(SESSION), null);
  assert.deepEqual(events, [{ sessionUri: SESSION, chat, message: true }], 'the screen that is open hears of it');
  assert.equal(store.forkDrafts.has(SESSION), false);
  stop();
  store.dispose();
});

test('nothing to fork before the first answer, and no fork where the agent can\'t', async () => {
  const none = await opened({ capabilities: null });
  assert.equal(none.store.canFork(SESSION), false);
  assert.match(none.store.forkProblem(SESSION), /can't fork/);
  await assert.rejects(none.store.forkChat(SESSION), /can't fork/);
  none.stop();
  const fresh = await opened({ turns: [] });
  assert.match(fresh.store.forkProblem(SESSION), /nothing to fork yet/);
  await assert.rejects(fresh.store.forkChat(SESSION), /nothing to fork yet/);
  fresh.stop();
});

test('a fork made without a message starts with the model picked for it, once it opens', async () => {
  const { store, host, stop } = await opened();
  const model = { id: 'gpt-5-mini', config: { thinkingLevel: 'low' } };
  const fork = await store.forkChat(SESSION, { model });
  assert.ok(!host.received.find((m) => m.method === 'createChat').params.initialMessage, 'no message, so no first turn');
  store.selectChat(SESSION, fork);
  await until(() => host.received.some((m) => m.method === 'dispatchAction' && m.params.channel === fork && m.params.action.type === 'chat/draftChanged'));
  const draft = host.received.find((m) => m.method === 'dispatchAction' && m.params.channel === fork).params.action.draft;
  assert.deepEqual(draft.model, model, 'VS Code\'s picker shows it too');
  stop();
});

test('the model picked for a fork isn\'t forced on one already used in VS Code by the time it opens here', async () => {
  const { store, host, stop } = await opened();
  const fork = await store.forkChat(SESSION, { model: { id: 'gpt-5-mini' } });
  // Before the phone opens it, the fork was used in VS Code, with another model.
  host.chats.get(fork).turns.push({ ...turn('t9', 'go on'), startedAt: '2026-12-16T21:00:00Z', message: { text: 'go on', origin: { kind: 'user' }, model: { id: 'claude-opus-5.5' } } });
  store.selectChat(SESSION, fork);
  await until(() => store.chatState.get(fork));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!host.received.some((m) => m.method === 'dispatchAction' && m.params.channel === fork), 'its model stays');
  assert.equal(store.modelFor(fork).id, 'claude-opus-5.5');
  stop();
});

test('nor when you left the session while the fork was made (its chat isn\'t open anymore by then)', async () => {
  const { store, host, stop } = await opened({ fork: 'hold' }, { unsubscribeDelayMs: 20 });
  const made = store.forkChat(SESSION, { model: { id: 'gpt-5-mini' } });
  await until(() => host.received.some((m) => m.method === 'createChat'));
  stop();
  await until(() => !store.chatState.get(MAIN) && !host.subscriptions.has(SESSION));
  const fork = host.finishFork();
  assert.equal(await made, fork, 'the session list says the fork is there');
  // Used in VS Code before the phone opens it.
  host.chats.get(fork).turns.push({ ...turn('t9', 'go on'), startedAt: '2026-12-16T21:00:00Z', message: { text: 'go on', origin: { kind: 'user' }, model: { id: 'claude-opus-5.5' } } });
  const again = store.watchSession(SESSION);
  await until(() => store.sessionState.get(SESSION)?.chats?.some((c) => c.resource === fork));
  store.selectChat(SESSION, fork);
  await until(() => store.chatState.get(fork));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!host.received.some((m) => m.method === 'dispatchAction' && m.params.channel === fork), 'its model stays');
  again();
});

test('a fork nobody used gets the model picked for it, also when you left the session while it was made', async () => {
  const { store, host, stop } = await opened({ fork: 'hold' }, { unsubscribeDelayMs: 20 });
  const model = { id: 'gpt-5-mini' };
  const made = store.forkChat(SESSION, { model });
  await until(() => host.received.some((m) => m.method === 'createChat'));
  stop();
  await until(() => !store.chatState.get(MAIN) && !host.subscriptions.has(SESSION));
  const fork = host.finishFork();
  await made;
  const again = store.watchSession(SESSION);
  await until(() => store.sessionState.get(SESSION)?.chats?.some((c) => c.resource === fork));
  store.selectChat(SESSION, fork);
  await until(() => host.received.some((m) => m.method === 'dispatchAction' && m.params.channel === fork && m.params.action.type === 'chat/draftChanged'));
  assert.deepEqual(host.received.find((m) => m.method === 'dispatchAction' && m.params.channel === fork).params.action.draft.model, model);
  again();
});

test('the chat shown gets what you send; the main chat stays open while you look at the fork, and both close with the session', async () => {
  const { store, host, stop } = await opened();
  const fork = await store.forkChat(SESSION);
  store.selectChat(SESSION, fork);
  assert.equal(store.chatFor(SESSION), fork);
  await until(() => store.chatState.get(fork));
  assert.deepEqual(store.chatState.get(fork).turns.map((t) => t.id), ['t1-copy', 't2-copy']);
  store.sendMessage(SESSION, { text: 'in the fork' });
  store.sendMessage(SESSION, { text: 'in the main chat', chat: MAIN });
  await until(() => host.received.filter((m) => m.method === 'dispatchAction').length === 2);
  assert.deepEqual(host.received.filter((m) => m.method === 'dispatchAction').map((m) => [m.params.channel, m.params.action.message.text]), [[fork, 'in the fork'], [MAIN, 'in the main chat']]);
  // Back to the main chat: the fork stays open (opening a long chat again costs), until the session closes.
  store.selectChat(SESSION, null);
  assert.equal(store.chatFor(SESSION), MAIN);
  assert.ok(host.subscriptions.has(fork) && host.subscriptions.has(MAIN));
  stop();
  await until(() => !host.subscriptions.has(fork) && !host.subscriptions.has(MAIN) && !host.subscriptions.has(SESSION));
  assert.equal(store.subscribed.size, 0);
});

test('a fork removed on the computer closes on the phone, which shows the main chat again', async () => {
  const { store, host, stop } = await opened();
  const fork = await store.forkChat(SESSION);
  store.selectChat(SESSION, fork);
  await until(() => host.subscriptions.has(fork));
  host.push(SESSION, { type: 'session/chatRemoved', chat: fork });
  await until(() => !host.subscriptions.has(fork));
  assert.equal(store.chatFor(SESSION), MAIN);
  assert.equal(store.threads(SESSION).length, 1);
  stop();
});

test('a session needs you while its fork asks, though the chat you look at doesn\'t', async () => {
  const { store, host, stop } = await opened();
  const fork = await store.forkChat(SESSION);
  const summary = () => ({ ...store.sessions.get(SESSION), status: S.Input | S.IsRead });
  // The computer says the session needs input, but nothing waits: shown as idle (a request already dealt with).
  assert.equal(store.statusFor(summary()) & 31, S.Idle);
  host.push(SESSION, { type: 'session/inputNeededSet', request: { id: 'r1', kind: 'toolConfirmation', chat: fork, turnId: 'x', toolCall: { toolCallId: 'r1', status: 'pending-confirmation', toolName: 'run' } } });
  await until(() => store.sessionState.get(SESSION).inputNeeded?.length === 1);
  assert.equal(store.statusFor(summary()) & 31, S.Input);
  assert.deepEqual(store.othersWaiting(SESSION).map((o) => o.chat), [fork]);
  stop();
});
