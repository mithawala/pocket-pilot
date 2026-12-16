import { html, useState, useEffect, useRef, useLayoutEffect, useChange } from '../lib/ui.js';
import { Icon, Sheet, StatusPill, Spinner, toast } from './common.js';
import { Turn, PendingTurn, SubagentRequests } from './parts.js';
import { Composer } from './composer.js';
import { ConnectionBanner } from './sessions.js';
import { statusOf, folderName, providerLabel, filePath, hostApp, S, has } from '../lib/format.js';
import { waitingOn, subagentAsks } from '../lib/asks.js';
import { canonicalLanguage, highlightElement } from '../lib/highlight.js';
import { loadPicture, mimeFromName, pictureError } from '../lib/attachments.js';
import { openPictures } from './viewer.js';
import { FilesSheet, LinkSheet } from './files.js';
import { PageSheet } from './preview.js';
import { resolveUri } from '../lib/files.js';

const PAGE = 25;

function FileViewer({ store, uri, onClose }) {
  const [state, setState] = useState({ loading: true });
  const codeRef = useRef(null);
  const name = uri ? filePath(uri).split(/[\\/]/).pop() : '';
  // A picture the agent links to opens as a picture (an SVG file stays code).
  const picture = uri && /^image\/(?!svg)/.test(mimeFromName(uri)) ? { type: 'resource', uri, label: name } : null;
  const read = (u) => store.readImage(u);
  useEffect(() => {
    if (!uri) return;
    setState({ loading: true });
    if (picture) {
      loadPicture(picture, read).then((r) => setState({ url: r.url }), (err) => setState({ error: pictureError(err) }));
      return;
    }
    store.readFile(uri).then((r) => {
      let text = r.data;
      if (r.encoding === 'base64') {
        try {
          text = new TextDecoder().decode(Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0)));
        } catch {
          text = '(binary file)';
        }
      }
      setState({ text: text.length > 200000 ? text.slice(0, 200000) + '\n… (truncated)' : text });
    }).catch((err) => setState({ error: err.message }));
  }, [uri]);
  const ext = uri ? (filePath(uri).split(/[\\/]/).pop().match(/\.([\w-]+)$/)?.[1] || '').toLowerCase() : '';
  const lang = canonicalLanguage(ext) ? ext : '';
  useEffect(() => {
    if (state.text && lang && state.text.length < 120000 && codeRef.current) highlightElement(codeRef.current).catch(() => {});
  }, [state.text, lang]);
  return html`<${Sheet} open=${!!uri} onClose=${onClose} wide=${true} doneLabel="Close" title=${name}>
    <div class="kv" style="margin-bottom:8px">${uri ? filePath(uri) : ''}</div>
    ${state.loading ? html`<${Spinner} />` : state.error ? html`<div class="errpart">${state.error}</div>`
      : state.url ? html`<button type="button" class="file-img" onClick=${() => openPictures([{ att: picture, read }], 0)} aria-label=${`View ${name} full screen`}><img src=${state.url} alt=${name} /></button>`
      : html`<div class="md"><pre><code key=${uri} ref=${codeRef} class=${lang ? `language-${lang}` : ''}>${state.text}</code></pre></div>`}
  </${Sheet}>`;
}

function SessionMenu({ open, onClose, store, uri, session, onDeleted, onFiles, onFork, fork, onArchiveChat }) {
  const [name, setName] = useState('');
  useEffect(() => setName(session?.title || ''), [open]);
  return html`<${Sheet} open=${open} onClose=${onClose} title="Session">
    <div class="stack">
      <div class="field"><label>Title</label>
        <div class="row"><input class="input" value=${name} onInput=${(e) => setName(e.target.value)} />
        <button class="btn sm" onClick=${() => { store.rename(uri, name.trim()); onClose(); }} disabled=${!name.trim()}>Rename</button></div>
      </div>
      <div class="kv">${(session?.workingDirectories || []).map(filePath).join('\n')}</div>
      ${onFork && html`<button class="btn block" onClick=${() => { onClose(); onFork(); }}><${Icon} name="branch" /> Fork conversation</button>`}
      <button class="btn block" onClick=${() => { onClose(); onFiles(); }}><${Icon} name="folder" /> Files</button>
      ${fork && html`<button class="btn block" onClick=${() => { onClose(); onArchiveChat(); }}><${Icon} name="archive" /> Archive this fork</button>`}
      <button class="btn block" onClick=${() => { store.archive(uri, true); onClose(); onDeleted(); }}><${Icon} name="archive" /> ${fork ? 'Archive the whole session' : 'Archive'}</button>
      <button class="btn block danger" onClick=${async () => {
        if (!confirm(fork ? 'Delete this whole session, with all its chats, on your computer? This cannot be undone.' : 'Delete this session on your computer? This cannot be undone.')) return;
        try {
          await store.disposeSession(uri);
          onClose();
          onDeleted();
        } catch (err) {
          toast(err.message, 'err');
        }
      }}><${Icon} name="trash" /> Delete session</button>
    </div>
  </${Sheet}>`;
}

/**
 * Forks the conversation into a new chat of the session (VS Code's Fork Conversation): it starts with the
 * conversation up to the last finished answer, and both chats can work at the same time.
 */
function ForkSheet({ open, onClose, store, chat, busy, onFork }) {
  const [text, setText] = useState('');
  useEffect(() => {
    if (open) setText('');
  }, [open]);
  const point = store.forkPoint(chat);
  const running = !!store.chatState.get(chat)?.activeTurn;
  const prompt = text.trim();
  return html`<${Sheet} open=${open} onClose=${onClose} title="Fork conversation">
    <div class="stack fork-sheet">
      <p class="sheet-note">Starts a new chat in this session that knows everything said so far${running ? html`, up to the last finished answer (not what the agent is doing right now)` : ''}. Both chats can then work at the same time, in the same folder on your computer. Switch between them at the top of the chat.</p>
      <p class="sheet-note muted small new-note"><${Icon} name="info" size="15" /><span>Give the two chats different tasks: if both change the same files, they can get in each other's way.</span></p>
      <div class="field"><label for="fork-prompt">First message for the new chat (optional)</label>
        <textarea id="fork-prompt" class="input" rows="3" placeholder="What should the new chat do?" value=${text} onInput=${(e) => setText(e.target.value)}></textarea>
      </div>
      <button class="btn primary block" disabled=${busy || !point} onClick=${() => onFork({ text: prompt })}>${busy ? html`<${Spinner} /> Forking…` : prompt ? html`<${Icon} name="branch" /> Fork and send` : html`<${Icon} name="branch" /> Fork`}</button>
      ${!point && html`<p class="muted small">There is nothing to fork yet: wait for the first answer.</p>`}
    </div>
  </${Sheet}>`;
}

/** A conversation's status as its tab shows it (S bits): the open chat's from what it shows. */
function threadStatus(t, { current, others, chatState, waiting }) {
  if (t.resource === current && chatState) {
    if (waiting > 0) return S.Input;
    if (chatState.activeTurn) return S.InProgress;
    return chatState.turns?.[chatState.turns.length - 1]?.state === 'error' ? S.Error : S.Idle;
  }
  if (others.some((o) => o.chat === t.resource)) return S.Input;
  const s = typeof t.status === 'number' ? t.status : S.Idle;
  return has(s, S.InProgress) ? S.InProgress : has(s, S.Error) ? S.Error : S.Idle;
}

/**
 * The conversations of a session as tabs above the chat (VS Code lists them under the session): its main
 * chat and its forks, each with what it's doing, and + to fork again.
 */
function ChatTabs({ threads, current, statusOf: stat, onOpen, onFork }) {
  const ref = useRef(null);
  useEffect(() => {
    ref.current?.querySelector('.ctab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [current]);
  return html`<div class="chat-tabs" ref=${ref} role="tablist" aria-label="Chats in this session">
    ${threads.map((t) => {
      const st = statusOf(stat(t));
      const on = t.resource === current;
      const unread = !on && !t.main && typeof t.status === 'number' && !has(t.status, S.IsRead);
      const icon = st.key === 'running' ? html`<span class="spinner" aria-label="Working"></span>`
        : st.key === 'input' ? html`<${Icon} name="alert-circle" />`
        : st.key === 'error' ? html`<${Icon} name="circle-x" />`
        : unread ? html`<span class="udot" aria-label="Unread"></span>`
        : html`<${Icon} name=${t.main ? 'chat' : 'branch'} />`;
      const label = t.main ? 'Main chat' : t.title || 'Fork';
      return html`<button key=${t.resource} role="tab" aria-selected=${on ? 'true' : 'false'} class=${`ctab is-${st.key} ${on ? 'on' : ''} ${unread ? 'unread' : ''}`} onClick=${() => !on && onOpen(t.main ? null : t.resource)} title=${t.main ? t.title || label : label}>
        ${icon}<span>${label}</span>
      </button>`;
    })}
    ${onFork && html`<button class="ctab add" onClick=${onFork} aria-label="Fork conversation" title="Fork conversation"><${Icon} name="plus" /></button>`}
  </div>`;
}

export function ChatScreen({ store, conn, uri, chat: routeChat = null, onOpenChat = () => {}, onBack, onRepair, onScan, embedded = false }) {
  // The chat to show: a fork from the address, or the session's main chat (actions go to the chat shown).
  store.selectChat(uri, routeChat);
  useChange(store, (d) => !d.uri || d.uri === uri || d.kind === 'sessions' || d.kind === 'status' || d.kind === 'root' || store.chatFor(uri) === d.uri);
  const [shown, setShown] = useState(PAGE);
  const [fileUri, setFileUri] = useState(null);
  // A page on the computer a link in the chat points to (http://localhost:5173).
  const [pageUrl, setPageUrl] = useState(null);
  const rootRef = useRef(null);
  const [menu, setMenu] = useState(false);
  const [files, setFiles] = useState(false);
  const [forkOpen, setForkOpen] = useState(false);
  const [forking, setForking] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const scrollRef = useRef(null);
  const contentRef = useRef(null);
  // Follow new output while the user is at the bottom, like VS Code's chat.
  const stick = useRef(true);
  const first = useRef(true);
  // Whether this screen is still shown (a fork that finishes after you left doesn't take you back).
  const alive = useRef(true);
  useEffect(() => () => {
    alive.current = false;
  }, []);

  useEffect(() => store.watchSession(uri), [uri, store]);
  const session = store.sessions.get(uri);
  const sessionState = store.sessionState.get(uri);
  const chat = store.chatFor(uri);
  const chatState = chat ? store.chatState.get(chat) : null;
  const failed = !chatState ? store.stalledText(uri) || (chat ? store.failedChats.get(chat) : null) : null;
  const provider = session?.provider || sessionState?.provider;
  const models = store.models(provider);
  const lastTurnId = chatState?.turns?.[chatState.turns.length - 1]?.id;
  const ctx = {
    store,
    chat,
    sessionUri: uri,
    provider,
    host: hostApp(conn?.record),
    readImage: (u) => store.readImage(u),
    modelName: (id) => models.find((m) => m.id === id)?.name || id,
    // A failed last turn can be sent again as it was, with the model now selected.
    retry: (turn) => () => {
      try {
        store.sendMessage(uri, { text: turn.message.text, attachments: turn.message.attachments, model: store.modelFor(chat) || undefined, chat });
      } catch (err) {
        toast(err.message, 'err');
      }
    },
  };

  useEffect(() => {
    if (session && !has(session.status, S.IsRead) && document.visibilityState === 'visible') {
      try {
        store.markRead(uri);
      } catch {
        /* offline */
      }
    }
  }, [session?.status]);

  // The session's conversations: its main chat and its forks (VS Code 1.151), shown as tabs when there are more.
  const mainUri = sessionState?.defaultChat || session?.defaultChat || null;
  // A fork is the chat the address names, while the session has it (else the main chat shows).
  const isMain = !chat || chat === mainUri || chat !== routeChat;
  const threads = store.threads(uri);
  const canFork = store.canFork(uri) && !!chatState;

  // A fork shows as read once it's open (VS Code marks it under its session).
  useEffect(() => {
    if (!isMain && chatState && document.visibilityState === 'visible') {
      try {
        store.markChatRead(chat);
      } catch {
        /* offline */
      }
    }
  }, [chat, chatState?.status]);

  /**
   * Forks the shown chat into a new chat of the session and opens it, if you're still here (a long
   * conversation can take a while to copy). Resolves to whether it forked.
   */
  const fork = async ({ text = '', attachments } = {}) => {
    if (forking) return false;
    setForking(true);
    try {
      const made = await store.forkChat(uri, { from: chat, text, attachments, model: store.modelFor(chat) || undefined });
      if (!alive.current) {
        toast('The fork is ready: it’s with its session, in the list and in the chat’s tabs.');
        return true;
      }
      setForkOpen(false);
      toast(text || attachments?.length ? 'Forked: the new chat is working on your message. The other chat goes on as before.' : 'Forked: this is the new chat. The other chat goes on as before.');
      onOpenChat(made);
      return true;
    } catch (err) {
      toast(err.message, 'err');
      return false;
    } finally {
      if (alive.current) setForking(false);
    }
  };

  const pin = (smooth) => {
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  };
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
    stick.current = bottom;
    setAtBottom(bottom);
  };

  const turns = chatState?.turns || [];
  const active = chatState?.activeTurn;
  const localPending = [...store.localTurns.values()].filter((t) => t.chat === chat && !(active && active.message.text === t.message.text));
  const subAsks = chatState ? subagentAsks(sessionState, chat, chatState) : [];
  const signature = `${turns.length}:${active ? active.responseParts.length : 0}:${JSON.stringify(active?.responseParts?.[active.responseParts.length - 1] || '').length}:${localPending.length}:${subAsks.length}`;

  useLayoutEffect(() => {
    if (!chatState) return;
    if (first.current) {
      first.current = false;
      pin(false);
      return;
    }
    if (stick.current) pin(false);
  }, [signature, !!chatState]);

  // Stay pinned when the view shrinks (keyboard) or content reflows (highlighting, images).
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(el);
    if (contentRef.current) ro.observe(contentRef.current);
    return () => ro.disconnect();
  }, [!!chatState]);

  useEffect(() => {
    const onClick = async (e) => {
      const copy = e.target.closest('.copy-btn');
      if (copy) {
        const text = copy.closest('.code-block')?.querySelector('pre')?.textContent || '';
        try {
          await navigator.clipboard.writeText(text);
          copy.textContent = 'Copied';
          setTimeout(() => { copy.textContent = 'Copy'; }, 1200);
        } catch {
          toast('Copy failed', 'err');
        }
        return;
      }
      const page = e.target.closest('[data-local-url]');
      if (page) {
        e.preventDefault();
        setPageUrl(page.getAttribute('data-local-url'));
        return;
      }
      const f = e.target.closest('[data-file]');
      if (f) {
        setFileUri(f.getAttribute('data-file'));
        return;
      }
      // A path relative to the session's folder, as VS Code reads one.
      const rel = e.target.closest('[data-file-rel]');
      if (rel) {
        if (rootRef.current) setFileUri(resolveUri(rootRef.current, rel.getAttribute('data-file-rel')));
        else toast("This session has no folder on your computer, so this link can't be opened.");
      }
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, []);

  const waiting = waitingOn(sessionState, chat, chatState);
  // Another conversation of the session waiting for you (a fork asking while the main chat is open).
  const others = chatState ? store.othersWaiting(uri, chat) : [];
  const tabs = threads.length > 1 || !isMain;
  const status = statusOf(tabs && chatState ? threadStatus({ resource: chat }, { current: chat, others, chatState, waiting }) : store.statusFor(session));
  // To the first request in the chat (the sub-agents' come at the end).
  const review = () => {
    const card = scrollRef.current?.querySelector('.confirm');
    if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    else toast(chatState ? `It isn't shown here: open this session in ${hostApp(conn?.record)} on your computer.` : 'The conversation is still loading.');
  };
  const titles = new Map((sessionState?.chats || []).map((c) => [c.resource, c.title]));
  const visible = turns.slice(Math.max(0, turns.length - shown));
  const hidden = turns.length - visible.length;
  const title = session?.title || chatState?.title || 'Session';
  const folder = folderName(session?.workingDirectories?.[0] || sessionState?.workingDirectories?.[0]);
  // The session's folder on the PC, where Files starts.
  const root = session?.workingDirectories?.[0] || sessionState?.workingDirectories?.[0] || null;
  rootRef.current = root;
  const empty = chatState && !turns.length && !active && !localPending.length;

  return html`<div class="screen">
    <div class="topbar">
      ${!embedded && html`<button class="icon-btn" onClick=${onBack} aria-label="Back"><${Icon} name="back" /></button>`}
      <div class="titles">
        <h1>${title}</h1>
        <div class="sub"><span>${providerLabel(provider)}</span>${folder && html`<span class="sep">·</span><span>${folder}</span>`}${status.key !== 'idle' && html`<span class="sep">·</span><${StatusPill} status=${status} />`}</div>
      </div>
      <button class="icon-btn" onClick=${() => setMenu(true)} aria-label="Session options"><${Icon} name="more" /></button>
      ${embedded && html`<button class="icon-btn" onClick=${onBack} aria-label="Close"><${Icon} name="x" /></button>`}
    </div>
    ${tabs && html`<${ChatTabs} threads=${threads} current=${chat} statusOf=${(t) => threadStatus(t, { current: chat, others, chatState, waiting })} onOpen=${onOpenChat} onFork=${canFork ? () => setForkOpen(true) : null} />`}
    ${waiting > 0 && html`<button class="banner warn" onClick=${review}>
      <${Icon} name="alert-circle" /><span>${waiting === 1 ? 'The agent is waiting for you' : `${waiting} requests are waiting for you`}</span><span class="go">Review</span>
    </button>`}
    ${others.length > 0 && html`<button class="banner warn" onClick=${() => onOpenChat(others[0].main ? null : others[0].chat)}>
      <${Icon} name="branch" /><span>${others.length > 1 ? `${others.length} other chats in this session need you` : others[0].main ? 'The main chat needs you' : `“${others[0].title || 'Fork'}” needs you`}</span><span class="go">Open</span>
    </button>`}
    <${ConnectionBanner} conn=${conn} store=${store} onRepair=${onRepair} onScan=${onScan} />
    <div class="scroll-wrap">
      <div class="scroll" ref=${scrollRef} onScroll=${onScroll}>
        <div class="chat" ref=${contentRef}>
          ${!chatState && (failed
            ? html`<div class="chat-empty">
                <div class="big"><${Icon} name="alert-circle" /></div>
                <h2>Couldn’t open this conversation</h2>
                <p>${failed}</p>
                <button class="btn primary" onClick=${() => store.retryChat(uri)}>Try again</button>
              </div>`
            : html`<div class="chat-empty"><${Spinner} lg /><p>Loading conversation…${store.incoming >= 1048576 ? html`<br /><span class="small muted">${Math.round(store.incoming / 1048576)} MB received</span>` : ''}</p></div>`)}
          ${chatState?.turnsNextCursor && hidden === 0 && html`<button class="btn sm load-older" onClick=${() => store.loadOlder(chat).catch((e) => toast(e.message, 'err'))}>Load older messages</button>`}
          ${hidden > 0 && html`<button class="btn sm load-older" onClick=${() => setShown(shown + PAGE)}>Show ${Math.min(PAGE, hidden)} earlier turns</button>`}
          ${visible.map((t) => html`<${Turn} key=${t.id} turn=${t} active=${false} isLast=${!active && t.id === lastTurnId} ctx=${ctx} />`)}
          ${active && html`<${Turn} key=${active.id} turn=${active} active=${true} activity=${chatState.activity || session?.activity} ctx=${ctx} />`}
          ${localPending.map((t, i) => html`<${PendingTurn} key=${`p${i}`} message=${t.message} read=${ctx.readImage} />`)}
          <${SubagentRequests} cards=${subAsks} titles=${titles} ctx=${ctx} />
          ${empty && html`<div class="chat-empty">
            <div class="big"><${Icon} name="sparkle" /></div>
            <h2>${providerLabel(provider)} is ready</h2>
            <p>${folder ? html`Ask anything about <b>${folder}</b>. ` : ''}The agent works on your computer, and you can follow along here or in ${hostApp(conn?.record)}.</p>
          </div>`}
        </div>
      </div>
      ${!atBottom && chatState && html`<button class="jump" onClick=${() => { stick.current = true; pin(true); }} aria-label="Scroll to the latest message"><${Icon} name="arrow-down" /></button>`}
    </div>
    ${chatState && html`<${Composer} store=${store} conn=${conn} sessionUri=${uri} session=${session} chat=${chat} chatState=${chatState} autoFocus=${embedded}
      draftKey=${isMain ? `draft:${uri}` : `draft:${uri}#${chat}`} onFork=${canFork ? fork : null} forking=${forking} />`}
    ${conn?.canBrowseFiles
      ? html`<${LinkSheet} conn=${conn} uri=${fileUri} root=${root} onClose=${() => setFileUri(null)} />`
      : html`<${FileViewer} store=${store} uri=${fileUri} onClose=${() => setFileUri(null)} />`}
    <${FilesSheet} open=${files} onClose=${() => setFiles(false)} conn=${conn} root=${root} host=${hostApp(conn?.record)} />
    <${PageSheet} conn=${conn} url=${pageUrl} host=${hostApp(conn?.record)} onClose=${() => setPageUrl(null)} />
    ${canFork && html`<${ForkSheet} open=${forkOpen} onClose=${() => setForkOpen(false)} store=${store} chat=${chat} busy=${forking} onFork=${fork} />`}
    <${SessionMenu} open=${menu} onClose=${() => setMenu(false)} store=${store} uri=${uri} session=${session} onDeleted=${onBack} onFiles=${() => setFiles(true)}
      onFork=${canFork ? () => setForkOpen(true) : null} fork=${!isMain}
      onArchiveChat=${() => {
        try {
          store.archiveChat(chat);
          toast('Archived this fork. The main chat is open again.');
          onOpenChat(null);
        } catch (err) {
          toast(err.message, 'err');
        }
      }} />
  </div>`;
}
