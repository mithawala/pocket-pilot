// A session's conversations (VS Code 1.151: a session can hold forks of its chat): which chat belongs to
// which conversation, what waits for you where, and the address of a new chat.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { threadsOf, threadOf, newChatUri } from '../pwa/js/lib/chats.js';
import { waitingOn, subagentAsks, otherThreadsWaiting } from '../pwa/js/lib/asks.js';
import { effectiveStatus, S } from '../pwa/js/lib/format.js';

const require = createRequire(import.meta.url);
const monitor = require('../extension/core/monitor.js');

const MAIN = 'ahp-chat://default/s1';
const FORK = 'ahp-chat://f1/s1';
// A session with a fork; each has a sub-agent, and the main chat a side question.
const session = (extra = {}) => ({
  defaultChat: MAIN,
  chats: [
    { resource: MAIN, title: '', status: S.Idle | S.IsRead, origin: { kind: 'user' } },
    { resource: 'ahp-chat://subagent/s1/a', title: 'Explore', status: S.Idle, origin: { kind: 'tool', chat: MAIN, turnId: 't1' } },
    { resource: FORK, title: 'Fix the tests', status: S.Idle, origin: { kind: 'fork', chat: MAIN, turnId: 't2' } },
    { resource: 'ahp-chat://subagent/s1/b', title: 'Run tests', status: S.Idle, origin: { kind: 'tool', chat: FORK, turnId: 't9' } },
    { resource: 'ahp-chat://side1/s1', title: 'Quick question', status: S.Idle, origin: { kind: 'sideChat', chat: MAIN, turnId: 't2' } },
    { resource: 'ahp-chat://old/s1', title: 'Old sub-agent', status: S.Idle },
    { resource: 'ahp-chat://gone/s1', title: 'Archived fork', status: S.Idle | S.IsArchived, origin: { kind: 'fork', chat: MAIN, turnId: 't1' } },
  ],
  ...extra,
});

test('a session lists its main chat and forks, not its sub-agents, side questions or archived forks', () => {
  const list = threadsOf(session());
  assert.deepEqual(list.map((c) => [c.resource, c.main]), [[MAIN, true], [FORK, false]]);
  assert.deepEqual(monitor.threadsOf(session()).filter((c) => !(c.status & S.IsArchived)).map((c) => c.resource), [MAIN, FORK], 'the extension finds the same ones');
  // A session from before forks: just its main chat.
  assert.deepEqual(threadsOf({ defaultChat: MAIN, chats: [{ resource: MAIN }, { resource: 'ahp-chat://x/s1' }] }).map((c) => c.resource), [MAIN]);
  assert.deepEqual(threadsOf({ defaultChat: MAIN }).map((c) => c.resource), [MAIN], 'a main chat the list leaves out is still there');
  assert.deepEqual(threadsOf(undefined), []);
});

test('a sub-agent or side question belongs to the conversation it came from; unknown chats to the main one', () => {
  const st = session();
  for (const [chat, thread] of [
    [MAIN, MAIN],
    [FORK, FORK],
    ['ahp-chat://subagent/s1/a', MAIN],
    ['ahp-chat://subagent/s1/b', FORK],
    ['ahp-chat://side1/s1', MAIN],
    ['ahp-chat://old/s1', MAIN],
    ['ahp-chat://not-listed/s1', MAIN],
    [undefined, MAIN],
  ]) {
    assert.equal(threadOf(st, chat), thread, chat);
    assert.equal(monitor.threadOf(st, chat), thread, `extension: ${chat}`);
  }
  // Parents that point at each other end at the main chat instead of going round.
  const loop = { defaultChat: MAIN, chats: [{ resource: 'a', origin: { kind: 'tool', chat: 'b' } }, { resource: 'b', origin: { kind: 'tool', chat: 'a' } }] };
  assert.equal(threadOf(loop, 'a'), MAIN);
  assert.equal(monitor.threadOf(loop, 'a'), MAIN);
});

test('a new chat has an address shaped like its session\'s main chat, as VS Code requires', () => {
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
  assert.equal(newChatUri('ahp-chat://default/Y29waWxvdGNsaTovczE', id), `ahp-chat://${id}/Y29waWxvdGNsaTovczE`);
  assert.equal(newChatUri('ahp-chat://default/Y29waWxvdGNsaTovczE?generation=2', id), `ahp-chat://${id}/Y29waWxvdGNsaTovczE`, 'without the main chat\'s generation');
  assert.equal(newChatUri('ahp-chat:/3b241101-e2bb-4255-8caf-4136c566a962', id), `ahp-chat:/${id}`);
  assert.match(newChatUri('ahp-chat:/x'), /^ahp-chat:\/[0-9a-f-]{36}$/);
});

const ask = (chat, id, kind = 'toolConfirmation') => ({ id, kind, chat, turnId: 't', toolCall: { toolCallId: id, status: 'pending-confirmation', toolName: 'run', displayName: 'Run' } });

test('each conversation waits on its own requests and its sub-agents\'; another one waiting is told apart', () => {
  const st = session({ inputNeeded: [ask('ahp-chat://subagent/s1/a', 'r1'), ask('ahp-chat://subagent/s1/b', 'r2'), ask(FORK, 'r3')] });
  const idle = { turns: [] };
  // Following the main chat: its sub-agent's request, not the fork's two.
  assert.equal(waitingOn(st, MAIN, idle), 1);
  assert.deepEqual(subagentAsks(st, MAIN, idle).map((c) => c.key), ['r1']);
  assert.deepEqual(otherThreadsWaiting(st, MAIN), [{ chat: FORK, title: 'Fix the tests', main: false, count: 2 }]);
  // Following the fork: its own (not loaded yet, so as the computer reports it) and its sub-agent's.
  assert.equal(waitingOn(st, FORK, null), 2);
  assert.equal(waitingOn(st, FORK, idle), 1, 'its own request shows in its chat once loaded');
  assert.deepEqual(subagentAsks(st, FORK, idle).map((c) => c.key), ['r2']);
  assert.deepEqual(otherThreadsWaiting(st, FORK).map((o) => [o.chat, o.main, o.count]), [[MAIN, true, 1]]);
  // A session from before forks: every other chat is a sub-agent of the main one, as before.
  const old = { defaultChat: MAIN, chats: [{ resource: MAIN }, { resource: 'ahp-chat://x/s1' }], inputNeeded: [ask('ahp-chat://x/s1', 'r9')] };
  assert.equal(waitingOn(old, MAIN, idle), 1);
  assert.deepEqual(otherThreadsWaiting(old, MAIN), []);
});

test('a session works while one of its forks does; a sub-agent\'s old error still doesn\'t count', () => {
  const working = (status) => session({ chats: session().chats.map((c) => (c.resource === FORK ? { ...c, status } : c)) });
  for (const rule of [effectiveStatus, monitor.effectiveStatus]) {
    // The fork works, the main chat is idle, and an old sub-agent failed: the host says "error".
    assert.equal(rule(S.Error | S.IsRead, working(S.InProgress)) & 31, S.InProgress);
    assert.equal(rule(S.Error | S.IsRead, working(S.Idle)) & 31, S.Idle);
    assert.equal(rule(S.Error, working(S.Input | S.InProgress)) & 31, S.Input);
  }
  // A working sub-agent alone doesn't make the main chat look busy (its parent shows that).
  const sub = session({ chats: session().chats.map((c) => (c.resource === 'ahp-chat://subagent/s1/a' ? { ...c, status: S.InProgress } : c)) });
  assert.equal(effectiveStatus(S.Error, sub) & 31, S.Idle);
});
