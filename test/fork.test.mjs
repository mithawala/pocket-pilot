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
 * createChat ('ok' adds the chat to the session like VS Code, 'refuse' errors, 'silent' never adds it).
 */
function fakeHost(transport, { fork = 'ok', capabilities = { multipleChats: { fork: true } }, active = false } = {}) {
  let seq = 100;
  const received = [];
  const subscriptions = new Set();
  const chats = new Map([[MAIN, { resource: MAIN, title: '', status: S.Idle | S.IsRead, turns: [turn('t1', 'one'), turn('t2', 'two')], ...(active ? { activeTurn: { ...turn('t3', 'three'), state: undefined, responseParts: [] } } : {}) }]]);
  const sessionState = { provider: 'copilotcli', title: 'Work', status: S.Idle | S.IsRead, lifecycle: 'ready', defaultChat: MAIN, chats: [{ resource: MAIN, title: '', status: S.Idle | S.IsRead, origin: { kind: 'user' } }] };
  const send = (m) => transport.send(m);
  const push = (channel, action) => send({ jsonrpc: '2.0', method: 'action', params: { channel, action, serverSeq: ++seq } });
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
        if (fork === 'ok') {
          const { chat, source } = m.params;
          const from = chats.get(source.chat);
          const at = from.turns.findIndex((t) => t.id === source.turnId);
          const summary = { resource: chat, title: 'Forked: Work', status: S.Idle | S.IsRead, origin: { kind: 'fork', chat: source.chat, turnId: source.turnId } };
          chats.set(chat, { resource: chat, title: summary.title, status: summary.status, turns: from.turns.slice(0, at + 1).map((t) => ({ ...t, id: `${t.id}-copy` })) });
          sessionState.chats = [...sessionState.chats, summary];
          // VS Code adds the chat to the session first, then answers.
          push(SESSION, { type: 'session/chatAdded', summary });
        }
        reply(null);
      } else if (m.method === 'dispatchAction') {
        send({ jsonrpc: '2.0', method: 'action', params: { channel: m.params.channel, action: m.params.action, serverSeq: ++seq, origin: { clientId: 'phone', clientSeq: m.params.clientSeq } } });
      } else if (m.id !== undefined) {
        reply({});
      }
    }
  })();
  return { received, subscriptions, push, sessionState };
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

test('a fork the computer refuses says why; one that never comes says it most likely was never made', async () => {
  const refused = await opened({ fork: 'refuse' });
  await assert.rejects(refused.store.forkChat(SESSION), /^Error: The fork could not be created: Cannot fork: no turns to fork from\.$/);
  refused.stop();
  const silent = await opened({ fork: 'silent' });
  await assert.rejects(silent.store.forkChat(SESSION, { timeoutMs: 100 }), /The forked chat did not appear, so it was most likely never created\./);
  assert.equal(silent.store.threads(SESSION).length, 1);
  silent.stop();
});

test('nothing to fork before the first answer, and no fork where the agent can\'t', async () => {
  const { store, stop } = await opened({ capabilities: null });
  assert.equal(store.canFork(SESSION), false);
  store.chatState.set(MAIN, { ...store.chatState.get(MAIN), turns: [] });
  await assert.rejects(store.forkChat(SESSION), /nothing to fork yet/);
  stop();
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
