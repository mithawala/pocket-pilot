// Files in a session's folder on the PC: the newest first (Recent) or folder by folder, and a page per
// file that previews it (pictures, videos, sound, text) and downloads it to this device. An iPhone saves
// through the share sheet: "Save Video" keeps a video in Photos, "Save to Files" keeps anything. A large
// file goes through iOS's own page for it, and one this app can't hold through Safari (see saveWay).
import { html, useState, useEffect, useRef } from '../lib/ui.js';
import { Icon, Sheet, Spinner, toast } from './common.js';
import { fileKind, kindIcon, formatSize, fileTime, childUri, underUri, baseName, partsUnder, crumbsOf, parentUri, downloadFor, pictureAtt, saveFile, saveWay, saveLabel, savesByShare, linkBrowser, inSafari, MAX_DOWNLOAD } from '../lib/files.js';
import { filePath, folderName, hostApp } from '../lib/format.js';
import { canonicalLanguage, highlightElement } from '../lib/highlight.js';
import { openPictures } from './viewer.js';
import { isIos } from '../lib/push.js';

// Pictures and text up to these sizes open by themselves; anything else waits for Download.
const AUTO_PICTURE = 25 * 1024 * 1024;
const AUTO_TEXT = 1024 * 1024;
// How long a tap on Save has to show something before the next one counts.
const SAVE_WAIT_MS = 8000;
// Text shown on the page (a longer file is still downloaded whole).
const TEXT_PREVIEW = 200000;
// Windows' own files, which nobody wants to download: in any folder, in a home folder (ntuser.dat…), and
// at the top of a drive (the page file, and the closed $Recycle.Bin and the like).
const JUNK = new Set(['desktop.ini', 'thumbs.db', 'pagefile.sys', 'hiberfil.sys', 'swapfile.sys', 'dumpstack.log', 'dumpstack.log.tmp']);
const visible = (e) => !e.name.startsWith('.') && !JUNK.has(e.name.toLowerCase()) && !/^ntuser\./i.test(e.name) && !(e.closed && e.name.startsWith('$'));
// What a tap on a closed folder (or file) says.
const closedNote = (name) => `${name} stays closed on your phone: it holds apps' data, sign-ins or the system's own files. If you need a file from it, ask the agent to link that file.`;
// The newest files of a folder, for a minute: switching between Recent and Folders doesn't search again.
const RECENT_FOR_MS = 60000;
const recentCache = new Map();

/** Re-renders when `target` fires 'change'. */
function useChanges(target) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!target) return undefined;
    const on = () => tick((n) => n + 1);
    target.addEventListener('change', on);
    return () => target.removeEventListener('change', on);
  }, [target]);
}

/** What to tell the person when a file can't be listed, read or downloaded (`conn`: from this computer). */
export function fileError(err, conn) {
  switch (err?.code) {
    case 'denied':
      if (conn && !conn.canOpenLinks) return "Only the files in this session's folder can be opened. Update Pocket Pilot on your computer to open the files and folders the agent links to, wherever they are.";
      return err.message ? err.message.replace(/([^.])$/, '$1.') : "This can't be opened from your phone.";
    case 'not-found':
      return 'This is no longer on your computer.';
    case 'offline':
      return 'Not connected to your computer. It goes on when the connection is back.';
    case 'timeout':
      return 'Your computer took too long to answer.';
    case 'changed':
      return 'The file changed on your computer while it was downloading. Download it again.';
    case 'unsupported':
      return 'Update Pocket Pilot on your computer to download files.';
    default:
      return err?.message || 'Something went wrong.';
  }
}

/** Where a file is, from the session's folder: "acme-web / renders", or its full path elsewhere. */
function placeOf(root, uri) {
  const parts = root ? partsUnder(root, uri) : null;
  if (!parts) return filePath(uri).replace(/[\\/][^\\/]*$/, '');
  return [folderName(root), ...parts.slice(0, -1)].join(' / ');
}

function TextPreview({ blob, name }) {
  const [text, setText] = useState(null);
  const ref = useRef(null);
  const ext = (name.match(/\.([\w-]+)$/)?.[1] || '').toLowerCase();
  const lang = canonicalLanguage(ext) ? ext : '';
  useEffect(() => {
    let stop = false;
    blob.slice(0, TEXT_PREVIEW).text().then((t) => !stop && setText(blob.size > TEXT_PREVIEW ? `${t}\n… (the rest is in the downloaded file)` : t), () => !stop && setText('(This file could not be shown as text.)'));
    return () => { stop = true; };
  }, [blob]);
  useEffect(() => {
    if (text && lang && text.length < 120000 && ref.current) highlightElement(ref.current).catch(() => {});
  }, [text, lang]);
  if (text === null) return html`<${Spinner} />`;
  return html`<div class="md file-text"><pre><code key=${name} ref=${ref} class=${lang ? `language-${lang}` : ''}>${text}</code></pre></div>`;
}


/** The hint under Save: what to tap next, for this kind of file and way of saving (see saveWay). */
function saveHint(kind, way) {
  if (!savesByShare()) return '';
  if (!isIos()) return 'Choose where to keep it, or send it to an app.';
  const photos = { video: 'Save Video', image: 'Save Image' }[kind];
  if (way === 'page') return `Opens on a page of its own. Tap Open in…, then ${photos ? `${photos} to keep it in Photos` : 'Save to Files or an app'}. ✕ or Done brings you back here.`;
  if (way === 'download' && linkBrowser() !== 'Safari') return `Your browser downloads it. Open it there to keep it in ${photos ? 'Photos or ' : ''}Files.`;
  if (way === 'download') return `Safari asks to download it. Then tap ↓ by the address, Downloads and the file${photos ? `, and Share → ${photos} to keep it in Photos` : ''}.`;
  return photos ? `Choose ${photos} to keep it in Photos, or Save to Files.` : 'Choose Save to Files, or send it to an app.';
}

/**
 * Saving a file with this device's browser, which downloads it from the computer by a private link: for a file
 * this app can't hold or hand over. The link is ready before the tap, which must open it directly, and is asked
 * for again before it runs out.
 */
function BrowserSave({ conn, uri, size, onBack }) {
  const browser = linkBrowser();
  const [got, setGot] = useState(null);
  const [round, setRound] = useState(0);
  const again = () => setRound((n) => n + 1);
  useEffect(() => {
    let stop = false;
    let renew = null;
    conn.saveLink(uri, { ios: isIos() && browser === 'Safari' }).then((r) => {
      if (stop) return;
      setGot({ url: r.url });
      renew = setTimeout(again, r.expiresIn * 800);
    }, (err) => !stop && setGot({ error: err }));
    return () => {
      stop = true;
      clearTimeout(renew);
    };
  }, [uri, round]);
  // Connected again: the computer may have a new address, or have restarted, and links don't outlive that. (Nor
  // do timers run while this app is in the background.) A download that uses the old link goes on.
  useEffect(() => {
    const renewed = () => {
      setGot(null);
      again();
    };
    conn.addEventListener('ready', renewed);
    return () => conn.removeEventListener('ready', renewed);
  }, [conn]);
  const back = onBack && html`<button class="btn ghost sm" onClick=${onBack}>Use the app instead</button>`;
  if (got?.error) {
    return html`<div class="file-actions">
      <div class="errpart">${fileError(got.error, conn)}</div>
      <button class="btn block" onClick=${() => { setGot(null); again(); }}><${Icon} name="refresh" /> Try again</button>
      ${back}
    </div>`;
  }
  return html`<div class="file-actions">
    <a class=${`btn primary block save-link${got ? '' : ' busy'}`} href=${got ? inSafari(got.url) : undefined} target="_blank" rel="noopener" aria-disabled=${got ? undefined : 'true'}>
      ${got ? html`<${Icon} name="download" />` : html`<${Spinner} />`} Save with ${browser} · ${formatSize(size)}
    </a>
    <div class="muted small file-hint">It opens a page that downloads the file from your computer and says what to tap next. Unlike your chats, the file isn’t end-to-end encrypted on the way.</div>
    ${back}
  </div>`;
}

/**
 * One file: its details, a preview once it's downloaded, and Download, then Save. `file` holds the
 * `uri`, and the `size` and `mtime` when a listing gave them (otherwise they're asked for). A picture
 * opens full screen with the other `pictures` of its list, to swipe through.
 */
export function FileDetail({ conn, file, root, onBack, backLabel = 'Files', pictures = [] }) {
  const { uri } = file;
  const name = file.name || baseName(uri);
  const kind = fileKind(name);
  const [info, setInfo] = useState(file.size !== undefined ? { size: file.size, mtime: file.mtime } : null);
  const [infoError, setInfoError] = useState(null);
  const d = downloadFor(conn, uri, { name, ...(info || {}) });
  useChanges(d);
  useEffect(() => d.hold(), [d]);
  useEffect(() => {
    if (info) return undefined;
    let stop = false;
    conn.files('stat', { uri }).then((r) => {
      if (stop) return;
      if (r.type !== 'file') setInfoError({ message: 'This is not a file.' });
      else setInfo({ size: r.size, mtime: r.mtime });
    }, (err) => !stop && setInfoError(err));
    return () => { stop = true; };
  }, [uri]);
  // Small pictures and text open by themselves.
  useEffect(() => {
    if (!info || d.state !== 'idle') return;
    if ((kind === 'image' && info.size <= AUTO_PICTURE) || (kind === 'text' && info.size <= AUTO_TEXT)) d.start();
  }, [info, d]);
  const size = d.size || info?.size || 0;
  const mtime = d.mtime || info?.mtime || 0;
  const tooLarge = size > MAX_DOWNLOAD;
  // How it's saved, and whether the share sheet couldn't take it (it's saved another way then).
  const [refused, setRefused] = useState(false);
  const [byLink, setByLink] = useState(false);
  const way = saveWay(size, { afterShareFailed: refused });
  // A large file on an iPhone may also go straight to the browser, without this app holding it.
  const other = conn.canSaveByLink && savesByShare() && way !== 'share' && html`<button class="btn ghost sm" onClick=${() => setByLink(true)}>Save with ${linkBrowser()} instead</button>`;
  // iOS takes a moment to get a large file ready: the button shows it, and another tap meanwhile does nothing.
  const [busy, setBusy] = useState(false);
  const tappedAt = useRef(0);
  const ready = () => {
    tappedAt.current = 0;
    setBusy(false);
  };
  useEffect(() => {
    // Back from iOS's page for the file.
    window.addEventListener('pageshow', ready);
    return () => window.removeEventListener('pageshow', ready);
  }, []);
  const save = () => {
    if (Date.now() - tappedAt.current < SAVE_WAIT_MS) return;
    tappedAt.current = Date.now();
    setBusy(true);
    // Straight from the tap: iOS opens the share sheet only right after one.
    saveFile(d, way).then((how) => {
      if (how === 'page') return void setTimeout(ready, SAVE_WAIT_MS);
      ready();
      if (how === 'failed') setRefused(true);
      else if (how === 'downloaded' && savesByShare() && !isIos()) toast(`Downloaded ${name}`);
      return undefined;
    }, (err) => {
      ready();
      toast(err.message, 'err');
    });
  };
  const openFull = () => {
    const here = { att: { type: 'url', url: d.url, label: name }, read: null };
    const at = pictures.findIndex((p) => p.uri === uri);
    if (at < 0) return openPictures([here], 0);
    openPictures(pictures.map((p, i) => (i === at ? here : { att: pictureAtt(conn, p), read: null })), at);
  };
  let preview;
  if (d.state === 'done' && kind === 'image') preview = html`<button type="button" class="file-img" onClick=${openFull} aria-label=${`View ${name} full screen`}><img src=${d.url} alt=${name} /></button>`;
  else if (d.state === 'done' && kind === 'video') preview = html`<video class="file-video" src=${d.url} controls playsinline preload="metadata"></video>`;
  else if (d.state === 'done' && kind === 'audio') preview = html`<audio class="file-audio" src=${d.url} controls preload="metadata"></audio>`;
  else if (d.state === 'done' && kind === 'text') preview = html`<${TextPreview} blob=${d.blob} name=${name} />`;
  else preview = html`<div class=${`file-hero ${kind}`}><${Icon} name=${kindIcon(kind)} /></div>`;
  const pct = size ? Math.min(100, Math.round((d.received / size) * 100)) : 0;
  let actions;
  if (infoError) actions = html`<div class="errpart">${fileError(infoError, conn)}</div>`;
  else if (!info && d.state === 'idle') actions = html`<div class="file-wait"><${Spinner} /></div>`;
  else if (tooLarge && conn.canSaveByLink) actions = html`<${BrowserSave} conn=${conn} uri=${uri} size=${size} />`;
  else if (tooLarge) actions = html`<div class="errpart">At ${formatSize(size)}, this file is too large for this app (up to ${formatSize(MAX_DOWNLOAD)}). Update Pocket Pilot on your computer to save it with ${linkBrowser()}.</div>`;
  else if (d.state === 'running') {
    actions = html`<div class="dl">
      <div class="dl-bar" role="progressbar" aria-label=${`Downloading ${name}`} aria-valuemin="0" aria-valuemax="100" aria-valuenow=${pct}><span style=${`width:${pct}%`}></span></div>
      <div class="dl-row"><span class="muted small grow">${size ? `${formatSize(d.received)} of ${formatSize(size)}` : 'Starting…'}</span><button class="btn sm" onClick=${() => d.cancel()}>Cancel</button></div>
    </div>`;
  } else if (byLink) {
    actions = html`<${BrowserSave} conn=${conn} uri=${uri} size=${size} onBack=${() => setByLink(false)} />`;
  } else if (d.state === 'done') {
    const hint = saveHint(kind, way);
    actions = html`<div class="file-actions">
      ${refused && html`<div class="errpart">iOS didn’t take the file that way. Tap ${saveLabel()} again: now it goes another way.</div>`}
      <button class="btn primary block" onClick=${save} aria-busy=${busy ? 'true' : undefined}>${busy ? html`<${Spinner} />` : html`<${Icon} name=${way === 'share' ? 'share' : 'download'} />`} ${saveLabel()}</button>
      ${hint && html`<div class="muted small file-hint">${hint}</div>`}
      ${other}
    </div>`;
  } else {
    const failed = d.state === 'failed';
    actions = html`<div class="file-actions">
      ${failed && html`<div class="errpart">${fileError(d.error, conn)}</div>`}
      <button class="btn primary block" onClick=${() => d.start()}><${Icon} name=${d.resumable ? 'refresh' : 'download'} /> ${d.resumable ? `Resume · ${formatSize(d.received)} of ${formatSize(size)}` : `${failed ? 'Try again' : 'Download'} · ${formatSize(size)}`}</button>
      ${other}
    </div>`;
  }
  return html`<div class="file-detail">
    ${onBack && html`<button class="btn sm file-back" onClick=${onBack}><${Icon} name="back" size="16" /> ${backLabel}</button>`}
    <div class="file-head">
      <div class="file-name">${name}</div>
      <div class="muted small">${[size || info ? formatSize(size) : '', fileTime(mtime)].filter(Boolean).join(' · ')}</div>
      <div class="kv">${placeOf(root, uri)}</div>
    </div>
    <div class="file-preview">${preview}</div>
    ${actions}
  </div>`;
}

function FileRow({ entry, meta, onOpen }) {
  const folder = entry.type === 'directory';
  const kind = folder ? 'directory' : fileKind(entry.name);
  // A closed place still answers a tap, with why.
  const closed = !!entry.closed;
  return html`<button class=${`list-item file-row ${closed ? 'closed' : ''}`} onClick=${closed ? () => toast(closedNote(entry.name)) : onOpen} disabled=${entry.type === 'other'} aria-label=${closed ? `${entry.name}, closed` : undefined}>
    <${Icon} name=${kindIcon(kind)} />
    <span class="grow fr"><span class="fn">${entry.name}</span>${meta && html`<span class="fm">${meta}</span>`}</span>
    ${closed ? html`<span class="fr-lock"><${Icon} name="lock" /></span>` : folder && html`<${Icon} name="right" />`}
  </button>`;
}

/** The newest files anywhere under the session's folder. */
function RecentList({ conn, root, onFile, refresh }) {
  const [state, setState] = useState(() => recentCache.get(root) || { loading: true });
  useEffect(() => {
    const cached = recentCache.get(root);
    if (cached && cached.refresh === refresh && Date.now() - cached.at < RECENT_FOR_MS) {
      setState(cached);
      return undefined;
    }
    let stop = false;
    setState({ loading: true });
    conn.files('recent', { uri: root, limit: 100 }, 45000).then((r) => {
      const next = { files: r.files.filter(visible), truncated: r.truncated, at: Date.now(), refresh };
      recentCache.set(root, next);
      if (!stop) setState(next);
    }, (err) => !stop && setState({ error: err }));
    return () => { stop = true; };
  }, [root, refresh]);
  if (state.loading) return html`<div class="empty"><${Spinner} /><p>Looking for the newest files…</p></div>`;
  if (state.error) return html`<div class="errpart">${fileError(state.error, conn)}</div>`;
  if (!state.files.length) return html`<div class="empty">No files in this folder yet.</div>`;
  const listed = state.files.map((f) => ({ uri: underUri(root, f.path), name: f.name, size: f.size, mtime: f.mtime }));
  const pictures = listed.filter((f) => fileKind(f.name) === 'image');
  return html`<div class="file-list">
    ${state.files.map((f, i) => {
      const where = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')).replace(/\//g, ' / ') : '';
      return html`<${FileRow} key=${f.path} entry=${{ name: f.name, type: 'file' }} meta=${[where, formatSize(f.size), fileTime(f.mtime)].filter(Boolean).join(' · ')} onOpen=${() => onFile(listed[i], pictures)} />`;
    })}
    ${state.truncated && html`<div class="muted small file-note">This folder is large, so not all of it was searched. Look in Folders for the rest.</div>`}
  </div>`;
}

// Names as people sort them: "shot 2" before "shot 10".
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });

/**
 * One folder: its folders, then its files, by name. Up goes to the folder above it, and past the session's
 * folder (`root`) to the rest of the computer when the computer allows it: the path then starts at the top
 * of the drive.
 */
function FolderList({ conn, root, dir, onDir, onFile, refresh }) {
  const [state, setState] = useState({ loading: true });
  useEffect(() => {
    let stop = false;
    setState({ loading: true });
    conn.files('list', { uri: dir }).then((r) => {
      if (stop) return;
      const entries = r.entries.filter(visible);
      const folders = entries.filter((e) => e.type === 'directory').sort(byName);
      const rest = entries.filter((e) => e.type !== 'directory').sort(byName);
      setState({ dir, entries: [...folders, ...rest], truncated: r.truncated });
    }, (err) => !stop && setState({ dir, error: err }));
    return () => { stop = true; };
  }, [dir, refresh]);
  // Only what was listed for this folder: not the previous folder's list while this one loads.
  const current = state.dir === dir ? state : { loading: true };
  // null: outside the session's folder (above it, or next to it).
  const parts = partsUnder(root, dir);
  const crumbs = conn.canBrowseComputer || !parts
    ? crumbsOf(dir)
    : [folderName(root), ...parts].map((label, i) => ({ label, uri: underUri(root, parts.slice(0, i).join('/')) }));
  const above = parentUri(dir);
  const aboveName = above ? crumbsOf(dir).at(-2).label : '';
  const up = () => {
    if (parts?.length === 0 && !conn.canBrowseComputer) {
      const app = hostApp(conn.record);
      toast(conn.browseSupport
        ? `Going up from this folder is turned off on your computer${app === 'VS Code' ? ': in VS Code, Settings › Pocket Pilot › Files: Browse' : ''}.`
        : `Update Pocket Pilot on your computer to go up from this folder: in ${app}, click Update in the Pocket Pilot panel.`);
      return;
    }
    onDir(above);
  };
  const pictures = (current.entries || []).filter((e) => e.type === 'file' && !e.closed && fileKind(e.name) === 'image').map((e) => ({ uri: childUri(dir, e.name), name: e.name, size: e.size, mtime: e.mtime }));
  return html`<div>
    <div class="crumbs-row">
      ${above && html`<button class="icon-btn up-btn" onClick=${up} aria-label=${`Up to ${aboveName}`} title=${`Up to ${aboveName}`}><${Icon} name="folder-up" /></button>`}
      <div class="crumbs" aria-label="Folder">
        ${crumbs.map((c, i) => html`<span key=${c.uri} class="crumb">
          ${i > 0 && html`<span class="sep">›</span>`}
          ${i === crumbs.length - 1 ? html`<b>${c.label}</b>` : html`<button onClick=${() => onDir(c.uri)}>${c.label}</button>`}
        </span>`)}
      </div>
    </div>
    ${!parts && html`<button class="btn sm files-home" onClick=${() => onDir(root)}><${Icon} name="back" size="16" /> Back to ${folderName(root)}</button>`}
    ${current.loading && html`<div class="empty"><${Spinner} /></div>`}
    ${current.error && html`<div class="errpart">${fileError(current.error, conn)}</div>`}
    ${current.entries && !current.entries.length && html`<div class="empty">This folder is empty.</div>`}
    ${current.entries && html`<div class="file-list">
      ${current.entries.map((e) => html`<${FileRow} key=${e.name} entry=${e} meta=${e.type === 'file' ? `${formatSize(e.size)} · ${fileTime(e.mtime)}` : ''}
        onOpen=${() => (e.type === 'directory' ? onDir(childUri(dir, e.name)) : onFile({ uri: childUri(dir, e.name), name: e.name, size: e.size, mtime: e.mtime }, pictures))} />`)}
      ${current.truncated && html`<div class="muted small file-note">Only the first ${current.entries.length} entries are shown.</div>`}
    </div>`}
  </div>`;
}

/**
 * Recent and Folders under `root`, and a file's page in place of the list (its back button goes back to
 * where you were). `remember` keeps the chosen tab for next time (the session's Files).
 */
function FilesBrowser({ conn, root, initialTab = null, remember = true }) {
  const [tab, setTab] = useState(() => initialTab || (localStorage.getItem('pp:filesTab') === 'folders' ? 'folders' : 'recent'));
  const [dir, setDir] = useState(root);
  const [file, setFile] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const box = useRef(null);
  const scrollTop = useRef(0);
  const sheet = () => box.current?.closest('.sheet');
  const pick = (t) => {
    setTab(t);
    if (!remember) return;
    try {
      localStorage.setItem('pp:filesTab', t);
    } catch {
      /* private mode */
    }
  };
  const open = (f, pictures = []) => {
    scrollTop.current = sheet()?.scrollTop || 0;
    setFile({ ...f, pictures });
    if (sheet()) sheet().scrollTop = 0;
  };
  const back = () => {
    setFile(null);
    requestAnimationFrame(() => {
      if (sheet()) sheet().scrollTop = scrollTop.current;
    });
  };
  if (file) return html`<div ref=${box}><${FileDetail} key=${file.uri} conn=${conn} file=${file} root=${root} onBack=${back} backLabel=${remember ? 'Files' : 'Back'} pictures=${file.pictures} /></div>`;
  return html`<div ref=${box} class="files">
    <div class="row files-bar">
      <div class="seg grow" role="tablist">
        <button role="tab" aria-selected=${tab === 'recent' ? 'true' : 'false'} class=${tab === 'recent' ? 'on' : ''} onClick=${() => pick('recent')}>Recent</button>
        <button role="tab" aria-selected=${tab === 'folders' ? 'true' : 'false'} class=${tab === 'folders' ? 'on' : ''} onClick=${() => pick('folders')}>Folders</button>
      </div>
      <button class="icon-btn" onClick=${() => setRefresh((n) => n + 1)} aria-label="Refresh" title="Refresh"><${Icon} name="refresh" /></button>
    </div>
    ${tab === 'recent'
      ? html`<${RecentList} conn=${conn} root=${root} onFile=${open} refresh=${refresh} />`
      : html`<${FolderList} conn=${conn} root=${root} dir=${dir} onDir=${setDir} onFile=${open} refresh=${refresh} />`}
  </div>`;
}

/** The session's files (from the session menu). `root` is the session's folder. */
export function FilesSheet({ open, onClose, conn, root, host }) {
  let body;
  if (!conn?.canBrowseFiles) body = html`<div class="empty">Update Pocket Pilot on your computer to browse and download the files in your sessions: in ${host || 'VS Code'}, click Update in the Pocket Pilot panel.</div>`;
  else if (!root) body = html`<div class="empty">This session has no folder on your computer.</div>`;
  else body = html`<${FilesBrowser} key=${root} conn=${conn} root=${root} />`;
  return html`<${Sheet} open=${open} onClose=${onClose} title="Files" wide=${true}>${body}</${Sheet}>`;
}

/**
 * What a link in the chat points to: a file opens on its page, a folder with what's in it (its folders,
 * then its files; pictures to swipe through full screen). `root` is the session's folder.
 */
export function LinkSheet({ conn, uri, root, onClose }) {
  // What `stat` said, and about which link: the answer for the link tapped before isn't shown for this one.
  const [what, setWhat] = useState({ uri: null });
  useEffect(() => {
    if (!uri) return undefined;
    let stop = false;
    conn.files('stat', { uri }).then((r) => !stop && setWhat({ ...r, uri }), (err) => !stop && setWhat({ uri, error: err }));
    return () => { stop = true; };
  }, [uri]);
  const ready = what.uri === uri;
  const folder = ready && what.type === 'directory';
  let body = null;
  if (!uri) body = null;
  else if (!ready) body = html`<div class="empty"><${Spinner} /></div>`;
  else if (what.error) body = html`<div class="file-detail"><div class="file-head"><div class="file-name">${baseName(uri)}</div><div class="kv">${filePath(uri).replace(/[\\/][^\\/]*$/, '')}</div></div><div class="errpart">${fileError(what.error, conn)}</div></div>`;
  else if (folder) body = html`<${FilesBrowser} key=${uri} conn=${conn} root=${uri} initialTab="folders" remember=${false} />`;
  else if (what.type === 'file') body = html`<${FileDetail} key=${uri} conn=${conn} file=${{ uri, size: what.size, mtime: what.mtime }} root=${root} />`;
  else body = html`<div class="errpart">This can't be opened here.</div>`;
  return html`<${Sheet} open=${!!uri} onClose=${onClose} wide=${true} doneLabel="Close" title=${folder ? baseName(uri) || 'Folder' : 'File'}>${body}</${Sheet}>`;
}
