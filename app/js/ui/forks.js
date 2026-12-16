// Forks of a session's conversation (VS Code 1.151): the chats of a session as tabs above the chat, with the
// fork being made among them, and the sheet a fork is started from.
import { html, useState, useEffect, useRef } from '../lib/ui.js';
import { Icon, Sheet, toast } from './common.js';
import { AttachmentChips, GrowButton, useDictation, useUploads, useAutoGrow } from './composer.js';
import { ModelSheet, ModelOptionsSheet, modelChip, modelSummary, optionsChip, hasOptions } from './model-picker.js';
import { statusOf, haptic, S, has } from '../lib/format.js';

const fine = () => window.matchMedia('(pointer: fine)').matches;
const clock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const COPYING = 'Your computer is copying the conversation into the new chat. A long conversation takes a minute or so; the fork opens here when it’s ready, and you can keep working meanwhile.';

/** A conversation's status as its tab shows it (S bits): the open chat's from what it shows. */
export function threadStatus(t, { current, others, chatState, waiting }) {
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
 * chat and its forks, each with what it's doing, then the fork being made (with how long it's been at
 * it), or + to fork.
 */
export function ChatTabs({ threads, current, statusOf: stat, onOpen, onFork, forking }) {
  const ref = useRef(null);
  const [, tick] = useState(0);
  useEffect(() => {
    ref.current?.querySelector('.ctab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [current]);
  useEffect(() => {
    if (!forking) return undefined;
    ref.current?.querySelector('.ctab.pending')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [forking?.chat]);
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
    ${forking
      ? html`<button class="ctab pending" onClick=${() => toast(COPYING)} aria-label=${`Making the fork, ${clock(Date.now() - forking.at)}`}><span class="spinner"></span><span>Forking… ${clock(Date.now() - forking.at)}</span></button>`
      : onFork && html`<button class="ctab add" onClick=${onFork} aria-label="Fork conversation" title="Fork conversation"><${Icon} name="plus" /></button>`}
  </div>`;
}

/**
 * Forks the conversation into a new chat of the session (VS Code's Fork Conversation): it knows everything
 * said so far, up to the last finished answer, and both chats can work at the same time. The new chat's
 * first message (optional) is written like any message. The sheet closes as the fork starts: the fork
 * shows as a tab above the chat until it's there. `onFork(request)` starts it, and says whether it did.
 */
export function ForkSheet({ open, onClose, store, conn, sessionUri, chat, onFork }) {
  const [full, setFull] = useState(false);
  useEffect(() => {
    if (!open) setFull(false);
  }, [open]);
  return html`<${Sheet} open=${open} onClose=${full ? () => setFull(false) : onClose} title=${full ? 'First message for the new chat' : 'Fork conversation'} doneLabel=${full ? 'Done' : 'Cancel'} full=${full}>
    <${ForkForm} store=${store} conn=${conn} sessionUri=${sessionUri} chat=${chat} onFork=${onFork} full=${full} setFull=${setFull} />
  </${Sheet}>`;
}

function ForkForm({ store, conn, sessionUri, chat, onFork, full, setFull }) {
  // What was written for this session's fork before: the sheet was closed, or the fork wasn't made.
  const saved = store.forkDrafts.get(sessionUri);
  const [text, setText] = useState(saved?.text || '');
  const { attachments, setAttachments, sending, sendingRef, addFiles, stopSending, onPaste, dragging, drop } = useUploads(conn, sessionUri, saved?.files || []);
  const provider = store.sessions.get(sessionUri)?.provider || store.sessionState.get(sessionUri)?.provider;
  const models = store.models(provider);
  // The model the new chat starts with: the chat's own unless another one is picked here.
  const [picked, setPicked] = useState(saved?.model || null);
  const model = picked || store.modelFor(chat) || null;
  const [picker, setPicker] = useState(null);
  const ta = useRef(null);
  const fileInput = useRef(null);
  const textRef = useRef(text);
  textRef.current = text;
  const dictation = useDictation(() => textRef.current, setText);
  const tall = useAutoGrow(ta, text, full);
  useEffect(() => {
    store.forkDrafts.set(sessionUri, { text, files: attachments, model: picked || undefined });
  }, [text, attachments, picked]);
  useEffect(() => {
    if (fine()) ta.current?.focus({ preventScroll: true });
  }, []);

  const running = !!store.chatState.get(chat)?.activeTurn;
  const pending = store.forking(sessionUri);
  const hasMessage = !!text.trim() || attachments.length > 0;
  const toggleFull = () => {
    setFull(!full);
    // Still in the tap, so the keyboard opens (or stays) on a phone.
    ta.current?.focus({ preventScroll: true });
  };
  const go = () => {
    if (sendingRef.current.length) {
      toast(sendingRef.current.length === 1 ? 'Wait until your file is there: it is still on its way' : 'Wait until your files are there: they are still on their way');
      return;
    }
    dictation.cancel();
    if (onFork({ text: text.trim(), files: attachments, model: model || undefined })) haptic(10);
  };
  const onKey = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && fine()) {
      e.preventDefault();
      go();
    }
  };
  const chip = modelChip(models, model);
  const opts = hasOptions(models, model) ? optionsChip(models, model) : '';
  return html`<div class="stack fork-sheet">
      <p class="sheet-note">Starts a new chat in this session that knows everything said so far${running ? ', up to the last finished answer (not what the agent is doing right now)' : ''}. Both chats can then work at the same time, in the same folder on your computer.</p>
      <p class="sheet-note muted small new-note"><${Icon} name="info" size="15" /><span>Give the two chats different tasks: if both change the same files, they can get in each other's way.</span></p>
      <div class="field fork-box"><label for="fork-prompt">First message for the new chat (optional)</label>
        <div class=${`composer ${dictation.listening ? 'listening' : ''} ${tall || full ? 'tall' : ''} ${dragging ? 'dropping' : ''}`} onDragOver=${drop.onDragOver} onDragLeave=${drop.onDragLeave} onDrop=${drop.onDrop}>
          <${GrowButton} expanded=${full} onToggle=${toggleFull} />
          <${AttachmentChips} list=${attachments} read=${(u) => store.readImage(u)} onRemove=${(i) => setAttachments(attachments.filter((_, j) => j !== i))} sending=${sending} onStop=${stopSending} />
          <textarea id="fork-prompt" ref=${ta} rows="1" placeholder=${dictation.listening ? 'Listening…' : 'What should the new chat do?'} value=${text} onInput=${(e) => setText(e.target.value)} onKeyDown=${onKey} onPaste=${onPaste}></textarea>
          <input ref=${fileInput} type="file" multiple class="hidden" onChange=${(e) => { addFiles([...e.target.files]); e.target.value = ''; }} />
          <div class="cbar">
            <div class="left">
              <button class="pick icon" onClick=${() => fileInput.current?.click()} aria-label="Attach photo or file"><${Icon} name="clip" /></button>
              ${models.length > 0 && html`<button class="pick" onClick=${() => setPicker('model')} aria-label=${`Model: ${modelSummary(models, model)}`}><span class="model-name">${chip.name}</span><${Icon} name="down" cls="chev" /></button>`}
              ${opts && html`<button class="pick opts" onClick=${() => setPicker('options')} aria-label=${`Model options: ${opts}`}><span>${opts}</span><${Icon} name="down" cls="chev" /></button>`}
            </div>
            ${dictation.supported && html`<button class=${`pick icon mic ${dictation.listening ? 'on' : ''}`} onClick=${dictation.toggle} aria-pressed=${dictation.listening ? 'true' : 'false'} aria-label=${dictation.listening ? 'Stop dictation' : 'Dictate'}><${Icon} name="mic" /></button>`}
          </div>
        </div>
      </div>
      ${pending && html`<p class="muted small">A fork of this session is being made. You can fork again once it’s there.</p>`}
      <div class="fork-go"><button class="btn primary block" disabled=${!!pending || sending.length > 0} onClick=${go}><${Icon} name="branch" /> ${hasMessage ? 'Fork and send' : 'Fork'}</button></div>
    </div>
    <${ModelSheet} open=${picker === 'model'} onClose=${() => setPicker(null)} models=${models} value=${model} onChange=${setPicked} />
    <${ModelOptionsSheet} open=${picker === 'options'} onClose=${() => setPicker(null)} models=${models} value=${model} onChange=${setPicked} midSession=${true} />`;
}
