'use strict';
// Files sent from a device to this computer (attached in a chat), saved in the session's folder
// (`.pocket-pilot/uploads` by default). Older apps send a file whole, in one message (`saveWhole`). Now
// they come in pieces (`begin`, `piece`, `cancel`), written as they arrive to a hidden `.part` file next
// to where the file goes, which becomes the file once all of it is there. A file on its way survives a
// dropped connection: the device asks again where it got to (`begin` with the same id) and goes on.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

/** Largest file a device may send in pieces (2 GB). */
const MAX_UPLOAD = 2 * 1000 ** 3;
/** Largest file sent whole, in one message (by older apps). */
const MAX_WHOLE = 25 * 1024 * 1024;
/** Largest piece of a file. */
const MAX_PIECE = 4 * 1024 * 1024;
/** Files one device may have on their way at once. */
const MAX_PER_DEVICE = 8;
/** A file that got no piece for this long is given up, and what arrived of it removed. */
const IDLE_MS = 30 * 60 * 1000;
/** How long a finished file is remembered, for a device that missed the answer to its last piece. */
const DONE_MS = 10 * 60 * 1000;

const ERRORS = {
  ENOSPC: ['disk-full', 'Your computer is out of disk space'],
  EDQUOT: ['disk-full', 'Your computer is out of disk space'],
  EACCES: ['os-denied', "Your computer doesn't allow saving files in this session's folder"],
  EPERM: ['os-denied', "Your computer doesn't allow saving files in this session's folder"],
  EROFS: ['os-denied', "This session's folder can't be written to"],
  ENAMETOOLONG: ['name-too-long', "The file's name is too long for its folder on your computer. Rename it and send it again"],
};
// A file name in characters, and in bytes: macOS and Linux allow 255 bytes, and the part file adds a few.
const MAX_NAME_CHARS = 80;
const MAX_NAME_BYTES = 180;
// What arrived of a file on its way: `.<stamp>-<name>.<8 hex>.part`.
const PART = /^\..+\.[0-9a-f]{8}\.part$/;

const problem = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sizeText = (bytes) => (bytes >= 1e9 ? `${+(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);

/** A disk error as the device should hear it: a code and words, not a Node error. */
function told(err) {
  if (!err || err.code === undefined || !ERRORS[err.code]) return err;
  const [code, message] = ERRORS[err.code];
  return problem(code, message);
}

/**
 * A file name that is safe on any system: letters of any language stay, other characters become `_`,
 * and a long name is shortened before its extension (`.mp4`), which stays.
 */
function safeName(name) {
  const s = String(name || '').normalize('NFC').replace(/[\uFE00-\uFE0F\u200B-\u200D\u2060]/g, '').replace(/[^\p{L}\p{N}\p{M}_.\-() ]+/gu, '_').replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '');
  const ext = /\.[\p{L}\p{N}]{1,10}$/u.exec(s)?.[0] || '';
  let base = '';
  let chars = [...ext].length;
  let bytes = Buffer.byteLength(ext);
  for (const ch of s.slice(0, s.length - ext.length)) {
    const b = Buffer.byteLength(ch);
    if (chars + 1 > MAX_NAME_CHARS || bytes + b > MAX_NAME_BYTES) break;
    base += ch;
    chars++;
    bytes += b;
  }
  base = base.replace(/[.\s]+$/, '');
  return base ? `${base}${ext}` : `upload${ext}`;
}

/** `name`, or `name (2).ext`, `name (3).ext`… */
function numbered(name, n) {
  if (n <= 1) return name;
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

class IncomingFiles {
  /**
   * @param {object} o
   * @param {(req: {deviceId: string, session: string, name: string, mime: string}) => Promise<string>|string} o.folder
   *   the folder a device's file for `session` goes in (made if needed)
   * @param {(level: string, msg: string) => void} [o.log]
   * @param {number} [o.maxUpload]
   * @param {number} [o.idleMs]
   */
  constructor(o) {
    this.o = o;
    this.log = o.log || (() => {});
    this.maxUpload = o.maxUpload ?? MAX_UPLOAD;
    this.idleMs = o.idleMs ?? IDLE_MS;
    this.transfers = new Map();
    // Folders already checked for part files an earlier Pocket Pilot left (it ended without removing them).
    this.cleaned = new Set();
    this.closed = false;
    this._timer = setInterval(() => this.sweep(), Math.min(60000, this.idleMs));
    this._timer.unref?.();
  }

  /** A file in one go (`data`, a Buffer): `{ path, uri }`. */
  async saveWhole({ deviceId, session, name, mime, data }) {
    if (this.closed) throw problem('closed', 'Pocket Pilot is stopping');
    if (data.length > MAX_WHOLE) throw problem('too-large', 'File is larger than 25 MB');
    try {
      const folder = await this.o.folder({ deviceId, session, name, mime });
      const base = `${stamp()}-${safeName(name)}`;
      for (let n = 1; ; n++) {
        const file = path.join(folder, numbered(base, n));
        try {
          await fs.promises.writeFile(file, data, { flag: 'wx' });
          this.log('info', `Saved a file from a device: ${file} (${data.length} bytes)`);
          return { path: file, uri: pathToFileURL(file).href };
        } catch (err) {
          if (err.code !== 'EEXIST' || n >= 50) throw err;
        }
      }
    } catch (err) {
      throw told(err);
    }
  }

  /**
   * Starts a file on its way, or finds the one with this id (after a dropped connection):
   * `{ offset }`, how much of it the computer has, and `{ path, uri }` once it's all there.
   */
  async begin({ deviceId, id, session, name, mime, size }) {
    if (this.closed) throw problem('closed', 'Pocket Pilot is stopping');
    if (!Number.isSafeInteger(size) || size < 0) throw problem('invalid', 'This file has no size');
    if (size > this.maxUpload) throw problem('too-large', `Files up to ${sizeText(this.maxUpload)} can be sent to your computer`);
    const key = `${deviceId}\n${id}`;
    const known = this.transfers.get(key);
    if (known) {
      if (known.size !== size) throw problem('invalid', 'Another file was sent with this id');
      known.touched = Date.now();
      // Pieces still being written: the answer counts them.
      await known.chain;
      return this._state(known);
    }
    if ([...this.transfers.values()].filter((t) => t.deviceId === deviceId && !t.done).length >= MAX_PER_DEVICE) {
      throw problem('busy', 'Too many files on their way at once. Wait for one to arrive');
    }
    const t = { key, deviceId, id, size, name: safeName(name), received: 0, touched: Date.now(), fh: null, part: null, done: null, ended: false, chain: null };
    this.transfers.set(key, t);
    t.chain = (async () => {
      t.folder = await this.o.folder({ deviceId, session, name, mime });
      await this._cleanFolder(t.folder);
      t.base = `${stamp()}-${t.name}`;
      // Hidden, next to where the file goes, until all of it is there.
      t.part = path.join(t.folder, `.${t.base}.${crypto.randomBytes(4).toString('hex')}.part`);
      t.fh = await fs.promises.open(t.part, 'wx');
      if (size === 0) await this._finish(t);
    })();
    try {
      await t.chain;
    } catch (err) {
      this._drop(t);
      throw told(err);
    }
    return this._state(t);
  }

  /** One piece (`data`, a Buffer) at `offset`. A file's pieces are written in the order they come. */
  piece({ deviceId, id, offset, data }) {
    const t = this.transfers.get(`${deviceId}\n${id}`);
    if (!t) return Promise.reject(problem('unknown', 'This file is no longer on its way. Send it again'));
    const run = async () => {
      if (t.ended) throw problem('unknown', 'This file is no longer on its way. Send it again');
      // The answer to the last piece went missing: it's all there.
      if (t.done) return this._state(t);
      if (offset !== t.received) throw problem('offset', 'A piece of the file came out of order', { offset: t.received });
      if (!data.length || data.length > MAX_PIECE || t.received + data.length > t.size) throw problem('invalid', 'This piece does not fit the file', { offset: t.received });
      try {
        await t.fh.write(data, 0, data.length, t.received);
        t.received += data.length;
        t.touched = Date.now();
        if (t.received === t.size) await this._finish(t);
      } catch (err) {
        // Out of disk space, say: what arrived is removed, and the device hears why.
        this._drop(t);
        throw told(err);
      }
      return this._state(t);
    };
    const p = t.chain.then(run);
    t.chain = p.catch(() => {});
    return p;
  }

  /** The device stopped sending a file: what arrived of it is removed (a finished file stays). */
  cancel(deviceId, id) {
    const t = this.transfers.get(`${deviceId}\n${id}`);
    if (t) this._drop(t);
  }

  /** A device was removed: its files on their way end. */
  forgetDevice(deviceId) {
    for (const t of [...this.transfers.values()]) if (t.deviceId === deviceId) this._drop(t);
  }

  /** Files that stopped coming are given up, and finished ones forgotten after a while. */
  sweep(now = Date.now()) {
    for (const t of [...this.transfers.values()]) {
      if (t.done ? now - t.touched > DONE_MS : now - t.touched > this.idleMs) {
        if (!t.done) this.log('info', `A file from a device stopped arriving: ${t.name} (${t.received} of ${t.size} bytes)`);
        this._drop(t);
      }
    }
  }

  /** Pocket Pilot stops: files on their way end, and what arrived of them is removed. */
  async closeAll() {
    this.closed = true;
    clearInterval(this._timer);
    const all = [...this.transfers.values()];
    for (const t of all) this._drop(t);
    await Promise.allSettled(all.map((t) => t.chain));
  }

  /** This process is ending and can't wait: what arrived of files on their way is removed now. */
  removePartsNow() {
    for (const t of this.transfers.values()) {
      if (t.done || !t.part) continue;
      try {
        fs.rmSync(t.part, { force: true });
      } catch {
        /* still open: the next Pocket Pilot removes it (_cleanFolder) */
      }
    }
  }

  /**
   * Part files that an earlier Pocket Pilot left in `folder` (it ended at once, or crashed), and that got
   * nothing for longer than a transfer is kept: removed, the first time a file goes to that folder.
   */
  async _cleanFolder(folder) {
    if (this.cleaned.has(folder)) return;
    this.cleaned.add(folder);
    const mine = new Set([...this.transfers.values()].map((t) => t.part));
    let names;
    try {
      names = await fs.promises.readdir(folder);
    } catch {
      return;
    }
    const before = Date.now() - this.idleMs;
    for (const n of names.filter((x) => PART.test(x))) {
      const p = path.join(folder, n);
      if (mine.has(p)) continue;
      try {
        if ((await fs.promises.stat(p)).mtimeMs >= before) continue;
        await fs.promises.rm(p, { force: true });
        this.log('info', `Removed what arrived of a file that stopped coming earlier: ${p}`);
      } catch {
        /* gone, or in use */
      }
    }
  }

  _state(t) {
    return { offset: t.received, ...(t.done || {}) };
  }

  async _finish(t) {
    await t.fh.close();
    t.fh = null;
    for (let n = 1; ; n++) {
      const file = path.join(t.folder, numbered(t.base, n));
      // The name is claimed first (an empty file in its place), so two files of the same name that
      // finish at the same moment can't end up as one.
      try {
        await (await fs.promises.open(file, 'wx')).close();
      } catch (err) {
        if (err.code === 'EEXIST' && n < 1000) continue;
        throw err;
      }
      try {
        // Just written: Windows may still have it open for a moment (a virus scanner).
        for (let tries = 1; ; tries++) {
          try {
            await fs.promises.rename(t.part, file);
            break;
          } catch (err) {
            if (!['EBUSY', 'EPERM', 'EACCES'].includes(err.code) || tries >= 5) throw err;
            await sleep(200 * tries);
          }
        }
      } catch (err) {
        await fs.promises.rm(file, { force: true }).catch(() => {});
        throw err;
      }
      t.done = { path: file, uri: pathToFileURL(file).href };
      t.touched = Date.now();
      this.log('info', `Saved a file from a device: ${file} (${t.size} bytes)`);
      return;
    }
  }

  /** Forgets a transfer; once its pieces in progress are done, what arrived of an unfinished file is removed. */
  _drop(t) {
    if (this.transfers.get(t.key) === t) this.transfers.delete(t.key);
    if (t.ended) return;
    t.ended = true;
    const clean = async () => {
      await t.fh?.close().catch(() => {});
      t.fh = null;
      if (!t.done && t.part) await fs.promises.rm(t.part, { force: true }).catch(() => {});
    };
    t.chain = (t.chain || Promise.resolve()).then(clean, clean);
  }
}

module.exports = { IncomingFiles, safeName, MAX_UPLOAD, MAX_WHOLE, MAX_PIECE, MAX_PER_DEVICE };
