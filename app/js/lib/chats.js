// The conversations of a session. VS Code 1.151 lets a session hold more than one chat, for example a
// fork of its conversation, and lists the ones people work in under the session. Each chat says where it
// came from (`origin`): a person started it (`user`, the session's main chat too) or forked it (`fork`);
// or it belongs to another chat, as a side question (`sideChat`) or a sub-agent a tool started (`tool`).
// Chats without an origin come from computers from before forks, where every other chat was a sub-agent
// of the main one.

const THREADS = new Set(['user', 'fork']);
const PART_OF = new Set(['tool', 'sideChat']);
const ARCHIVED = 64;

/** The chats a session (its state, or its summary in the session list) names. */
export function chatsOf(s) {
  return Array.isArray(s?.chats) ? s.chats.filter((c) => c && typeof c.resource === 'string') : [];
}

/** A session's main chat: the one it opens with. */
export function mainChat(s) {
  return s?.defaultChat || chatsOf(s)[0]?.resource || null;
}

/** Whether a chat is a conversation of its own (the main chat, a fork…) rather than part of another chat. */
export function isThread(c, main) {
  if (!c) return false;
  if (c.resource === main) return true;
  return THREADS.has(c.origin?.kind) && c.interactivity !== 'hidden';
}

export const isArchivedChat = (c) => c?.archived === true || (typeof c?.status === 'number' && (c.status & ARCHIVED) === ARCHIVED);

/**
 * A session's conversations, its main chat first (`main: true`), then the others in the session's order,
 * without archived ones (VS Code doesn't list those under the session either).
 */
export function threadsOf(s) {
  const main = mainChat(s);
  if (!main) return [];
  const list = chatsOf(s);
  const out = [{ ...(list.find((c) => c.resource === main) || { resource: main }), main: true }];
  for (const c of list) if (c.resource !== main && isThread(c, main) && !isArchivedChat(c)) out.push({ ...c, main: false });
  return out;
}

/**
 * The conversation a chat belongs to: the chat itself for a conversation; for a sub-agent or a side
 * question, the conversation it came from (through its parents, as VS Code finds it). A chat the session
 * doesn't name, or one without an origin, belongs to the main chat (as on computers from before forks).
 */
export function threadOf(s, chat) {
  const main = mainChat(s);
  const byUri = new Map(chatsOf(s).map((c) => [c.resource, c]));
  const seen = new Set();
  let cur = chat;
  while (cur && !seen.has(cur)) {
    if (cur === main) return main;
    seen.add(cur);
    const c = byUri.get(cur);
    if (!c) return main;
    if (isThread(c, main)) return cur;
    if (!PART_OF.has(c.origin?.kind) || typeof c.origin.chat !== 'string') return main;
    cur = c.origin.chat;
  }
  return main;
}

/**
 * The address for a new chat in a session, shaped like its main chat: VS Code refuses a chat whose
 * address isn't (`ahp-chat://<id>/<session>` next to `ahp-chat://default/<session>`, or `ahp-chat:/<id>`).
 */
export function newChatUri(main, id = crypto.randomUUID()) {
  const m = /^ahp-chat:\/\/[^/?#]+(\/[^?#]+)/.exec(String(main || ''));
  return m ? `ahp-chat://${id}${m[1]}` : `ahp-chat:/${id}`;
}
