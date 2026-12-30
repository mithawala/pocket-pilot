'use strict';
// A file saved with the device's own browser, through a link made for that one file and device. A web app on
// an iPhone can't hand a large file to the share sheet (iOS reads all of it into the app's memory first), but
// Safari downloads a file of any size by itself. The device asks for the link over its end-to-end encrypted
// connection, after the same checks as for reading the file (RelayServer._files), and the link is looked at
// again each time it's used. The file then travels like any https download through the tunnel, so unlike the
// chat it isn't end-to-end encrypted.
//
// A link opens that one file only. It ends when nobody used it for a while, when its device is removed, and
// when Pocket Pilot stops.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PREFIX = '/save/';
// How long a link opens before its first use, after its last one (a browser goes on with a download that was
// cut off, by the same link), and at most.
const UNUSED_MS = 20 * 60 * 1000;
const USED_MS = 60 * 60 * 1000;
const MAX_MS = 24 * 3600 * 1000;
// Links and running downloads of one device.
const MAX_LINKS = 40;
const MAX_RUNNING = 8;
const CHUNK = 256 * 1024;
// A download that takes nothing for this long ends (a phone asleep): the browser goes on with it later.
const STALL_MS = 10 * 60 * 1000;

// Types a browser may know the file by. Anything else is just a file: nothing here ever opens as a page.
const TYPES = {
  mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif', heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff',
  pdf: 'application/pdf', zip: 'application/zip',
};
const typeOf = (name) => TYPES[path.extname(name).slice(1).toLowerCase()] || 'application/octet-stream';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const keyOf = (token) => crypto.createHash('sha256').update(token).digest('base64url');
const changed = () => Object.assign(new Error('The file changed on this computer while it was sent'), { code: 'changed' });

function sizeText(bytes) {
  if (bytes < 1e6) return `${Math.max(1, Math.round(bytes / 1000))} KB`;
  const [v, unit] = bytes < 1e9 ? [bytes / 1e6, 'MB'] : [bytes / 1e9, 'GB'];
  return `${v < 10 ? +v.toFixed(1) : Math.round(v)} ${unit}`;
}

/** The file's name for the browser: in ASCII ("Forlangd - 4K.mp4"), and in full for browsers that read it (all current ones). */
function disposition(name) {
  const plain = name.normalize('NFD').replace(/\p{M}/gu, '').replace(/[\u2010-\u2015]/g, '-').replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const full = encodeURIComponent(name.toWellFormed?.() ?? name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${plain}"; filename*=UTF-8''${full}`;
}

/** The part of the file a request asks for: { start, end } (both included), null for all of it, or 'none' if it's outside the file. */
function rangeOf(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start;
  let end = size - 1;
  if (m[1]) {
    start = Number(m[1]);
    if (m[2]) {
      if (Number(m[2]) < start) return null;
      end = Math.min(end, Number(m[2]));
    }
  } else {
    if (!Number(m[2])) return 'none';
    start = Math.max(0, size - Number(m[2]));
  }
  return start < size ? { start, end } : 'none';
}

class SaveLinks {
  constructor({ log = () => {}, now = Date.now } = {}) {
    this.log = log;
    this.now = now;
    this.links = new Map();
  }

  /**
   * A link to the file at `path` for a device: `{ path: '/save/…', expiresIn }`, to put after the address the
   * device reaches this computer at. `allowed()` is asked again at each use whether the device may (still)
   * read the file. `ios`: it opens in Safari on an iPhone or iPad (its page says what to tap there).
   */
  create({ path: file, name, deviceId, deviceName, ios = false, allowed = async () => true }) {
    const now = this.now();
    this._sweep(now);
    const mine = [...this.links].filter(([, l]) => l.deviceId === deviceId);
    for (const [key, l] of mine.slice(0, Math.max(0, mine.length - MAX_LINKS + 1))) if (!l.running.size) this.links.delete(key);
    const token = crypto.randomBytes(32).toString('base64url');
    this.links.set(keyOf(token), { path: file, name, deviceId, deviceName, ios, allowed, createdAt: now, expiresAt: now + UNUSED_MS, running: new Set(), logged: false });
    return { path: `${PREFIX}${token}/`, expiresIn: UNUSED_MS / 1000 };
  }

  /** A device was removed: its links end, and so do its downloads. */
  forgetDevice(deviceId) {
    for (const [key, l] of [...this.links]) if (l.deviceId === deviceId) this._end(key, l);
  }

  closeAll() {
    for (const [key, l] of [...this.links]) this._end(key, l);
  }

  _end(key, l) {
    this.links.delete(key);
    for (const res of l.running) res.destroy();
  }

  _sweep(now) {
    for (const [key, l] of this.links) if (l.expiresAt <= now && !l.running.size) this.links.delete(key);
  }

  _used(l) {
    l.expiresAt = Math.min(l.createdAt + MAX_MS, this.now() + USED_MS);
  }

  /** Whether a request is for a link here. */
  static handles(pathname) {
    return pathname.startsWith(PREFIX);
  }

  /**
   * Answers a GET or HEAD of a link: its page (`/save/<key>/`) or the file (`/save/<key>/file`: no name or
   * extension, by which Cloudflare would treat a download on someone's own domain as something to cache, and
   * not pass on which part a browser asks for).
   */
  async handle(req, res, pathname) {
    const m = /^\/save\/([\w-]{43})\/(file)?$/.exec(pathname);
    const now = this.now();
    this._sweep(now);
    const key = m && keyOf(m[1]);
    const l = m ? this.links.get(key) : null;
    // One with a download under way isn't swept, but opens nothing new after a day either.
    if (!l || now >= l.createdAt + MAX_MS) return page(req, res, 404, 'This link has ended', ['Open the file in Pocket Pilot again, and tap Save there.']);
    this._used(l);
    if (!(await l.allowed().catch(() => false))) return page(req, res, 403, "This file can't be opened anymore", ['Open it in Pocket Pilot again to see why.']);
    let fh;
    try {
      // Only files are opened: opening something else (a named pipe) can wait forever.
      if (!(await fs.promises.stat(l.path)).isFile()) throw Object.assign(new Error('Not a file'), { code: 'ENOENT' });
      if (m[2]) fh = await fs.promises.open(l.path, 'r');
      const st = await (fh ? fh.stat() : fs.promises.stat(l.path));
      // The link ended, or the browser left, meanwhile: a response that is closed already never says so again.
      if (this.links.get(key) !== l || res.destroyed) return res.destroy();
      if (!m[2]) return savePage(req, res, l, st);
      return await this._send(req, res, l, fh, st);
    } catch (err) {
      if (res.headersSent) {
        // Cut off, so the browser doesn't keep a half or mixed file as if it were whole.
        res.destroy();
        this.log('warn', `Sending ${l.path} to "${l.deviceName}" stopped: ${err.message}`);
        return undefined;
      }
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return page(req, res, 404, 'This file is no longer on your computer', ['It was moved, renamed or deleted.']);
      this.log('warn', `Could not send ${l.path} to "${l.deviceName}": ${err.message}`);
      return page(req, res, 500, "Your computer couldn't read this file", ['It may be in use there. Try again in a moment.']);
    } finally {
      await fh?.close().catch(() => {});
    }
  }

  async _send(req, res, l, fh, st) {
    const etag = `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`;
    const head = {
      'Content-Type': typeOf(l.name),
      'Content-Disposition': disposition(l.name),
      'Accept-Ranges': 'bytes',
      ETag: etag,
      'Last-Modified': new Date(st.mtimeMs).toUTCString(),
      // Never kept or changed on the way: Cloudflare would cache a video by default, and compress text.
      'Cache-Control': 'private, no-store, no-transform',
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
      'Referrer-Policy': 'no-referrer',
    };
    // A download that goes on asks for the rest only of the same file (If-Range).
    const since = req.headers['if-range'];
    const range = since && since !== etag && since !== head['Last-Modified'] ? null : rangeOf(req.headers.range, st.size);
    if (range === 'none') {
      res.writeHead(416, { ...head, 'Content-Range': `bytes */${st.size}`, 'Content-Length': 0 });
      return res.end();
    }
    const { start, end } = range || { start: 0, end: st.size - 1 };
    if (req.method === 'HEAD') {
      res.writeHead(200, { ...head, 'Content-Length': st.size });
      return res.end();
    }
    let running = 0;
    for (const x of this.links.values()) if (x.deviceId === l.deviceId) running += x.running.size;
    if (running >= MAX_RUNNING) return page(req, res, 429, 'Too many downloads at once', ['Try again when one of them has finished.'], { 'Retry-After': '10' });
    res.writeHead(range ? 206 : 200, { ...head, 'Content-Length': end - start + 1, ...(range ? { 'Content-Range': `bytes ${start}-${end}/${st.size}` } : {}) });
    l.running.add(res);
    res.setTimeout(STALL_MS, () => res.destroy());
    res.once('close', () => {
      l.running.delete(res);
      this._used(l);
    });
    if (!l.logged) this.log('info', `Device "${l.deviceName}" is saving ${l.path} (${st.size} bytes) with its browser`);
    l.logged = true;
    let at = start;
    while (at <= end && !res.destroyed) {
      const buf = Buffer.allocUnsafe(Math.min(CHUNK, end + 1 - at));
      const { bytesRead } = await fh.read(buf, 0, buf.length, at);
      if (!bytesRead) throw changed();
      at += bytesRead;
      if (at > end) {
        const now = await fh.stat();
        if (now.size !== st.size || now.mtimeMs !== st.mtimeMs) throw changed();
      }
      if (!res.write(buf.subarray(0, bytesRead)) && !res.destroyed) await drained(res);
    }
    if (res.destroyed) return undefined;
    res.end();
    if (end === st.size - 1) this.log('info', `Device "${l.deviceName}" has all of ${l.path}`);
    return undefined;
  }
}

const STYLE = 'body{margin:0;min-height:100vh;box-sizing:border-box;padding:max(28px,env(safe-area-inset-top)) 22px 28px;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#282c34;color:#d7dae0}main{max-width:27rem;margin:0 auto}h1{font-size:20px;line-height:1.3;margin:0 0 4px;color:#fff;overflow-wrap:anywhere}p{margin:0 0 12px;color:#abb2bf}.get{display:block;margin:20px 0;padding:14px;border-radius:8px;background:#4d78cc;color:#fff;font-size:17px;font-weight:600;text-align:center;text-decoration:none}.get:active{opacity:.8}ol{margin:0 0 20px;padding:0;list-style:none;counter-reset:n}li{position:relative;padding:0 0 14px 40px}li:before{counter-increment:n;content:counter(n);position:absolute;left:0;top:0;width:25px;height:25px;border-radius:50%;background:#3a3f4b;color:#fff;font-size:14px;line-height:25px;text-align:center}b{color:#fff;font-weight:600}.small{font-size:13.5px;color:#9da5b4}';

function html(req, res, status, title, body, { script = '', headers = {} } = {}) {
  const nonce = script ? crypto.randomBytes(16).toString('base64') : '';
  const text = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex"><meta name="color-scheme" content="dark"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main>${body}</main>${script ? `<script nonce="${nonce}">${script}</script>` : ''}</body></html>`;
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'${script ? `; script-src 'nonce-${nonce}'` : ''}`,
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  });
  res.end(req.method === 'HEAD' ? undefined : text);
}

/** A page that says why there is no file. */
function page(req, res, status, title, lines, headers) {
  html(req, res, status, title, `<h1>${esc(title)}</h1>${lines.map((t) => `<p>${esc(t)}</p>`).join('')}`, { headers });
}

/** The page a link opens: it starts the download, and says how to keep the file where it belongs on this device. */
function savePage(req, res, l, st) {
  const type = typeOf(l.name);
  const photos = /^video\//.test(type) ? 'Save Video' : /^image\//.test(type) ? 'Save Image' : null;
  const steps = l.ios
    ? [
        'Tap <b>Download</b> when Safari asks, and keep Safari open until it’s done.',
        'Tap <b>↓</b> by the address, <b>Downloads</b>, then the file.',
        photos ? `Tap <b>Share</b>, then <b>${photos}</b>, and it’s in Photos. (No Share? Tap the ${photos === 'Save Video' ? 'video' : 'picture'} once.)` : 'It’s in the <b>Files</b> app too, under <b>Downloads</b>.',
      ]
    : ['Your browser downloads the file. If it asks, allow it.', 'You find it with your other downloads.'];
  html(req, res, 200, l.name, `<h1>${esc(l.name)}</h1><p>${sizeText(st.size)}, from your computer</p><a class="get" id="get" href="./file">Download</a><ol>${steps.map((t) => `<li>${t}</li>`).join('')}</ol><p class="small">A private link for this device: it opens this file only, and ends when it isn’t used for an hour. Unlike your chats, the file isn’t end-to-end encrypted: Cloudflare carries it like any https download.</p>`, {
    // Once: not again when the browser loads this tab again later.
    script: "addEventListener('load',function(){if(location.hash==='#started')return;history.replaceState(null,'','#started');setTimeout(function(){location.href=document.getElementById('get').href},400)})",
  });
}

/** Until the browser took what was written, or left. */
function drained(res) {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.on('drain', done);
    res.on('close', done);
  });
}

module.exports = { SaveLinks, rangeOf, disposition, UNUSED_MS, USED_MS, MAX_MS, MAX_LINKS, MAX_RUNNING };
