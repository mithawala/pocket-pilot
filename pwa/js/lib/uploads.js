// Files sent from a device to the PC: photos, screenshots, documents, audio, video, any file. The device
// prepares them (a picture becomes a JPEG at most 1600 px wide), the PC saves them in the session's
// folder (.pocket-pilot/uploads), and the message carries a note with the saved path for the agent, plus
// small pictures inline so the model sees them and the chat shows them. A computer with this version of
// Pocket Pilot takes a file in pieces, up to 2 GB, and goes on after a dropped connection (sendInPieces);
// an older one takes it whole, up to 20 MB.
import { b64, uuid } from '../core/bytes.js';
import { formatSize } from './files.js';

/** Largest file sent in pieces, unless the computer says otherwise (2 GB). */
export const MAX_UPLOAD = 2 * 1000 ** 3;
/** Largest file an older computer takes, whole. */
export const MAX_WHOLE = 20 * 1000 ** 2;
const MAX_INLINE_PICTURE = 3 * 1024 * 1024;
// The picture formats models take inline; others (HEIC, SVG…) the browser couldn't convert go as files only.
const MODEL_PICTURE = /^image\/(png|jpeg|gif|webp)$/i;
// A piece, and how many may be on their way before the computer has the first.
const PIECE = 512 * 1024;
const AHEAD = 4;
// Tries in a row that get no piece through before sending gives up.
const MAX_TRIES = 6;
// What is worth trying again: a dropped connection, a slow answer, pieces out of step, or a computer
// that forgot the file (it restarted): the computer says how much of the file it has.
const AGAIN = new Set(['offline', 'timeout', 'offset', 'unknown']);

const coded = (code, message) => Object.assign(new Error(message), { code });

/** "2 GB", "20 MB" */
export function limitText(bytes) {
  return formatSize(bytes).replace(/\.0 /, ' ');
}

/** The largest file `conn`'s computer takes. */
export function maxUploadFor(conn) {
  return conn?.uploadsInPieces ? conn.maxUpload || MAX_UPLOAD : MAX_WHOLE;
}

/** Why `file` can't go to `conn`'s computer (too large), or null. */
export function tooLarge(file, conn) {
  const max = maxUploadFor(conn);
  if (!(file?.size > max)) return null;
  const name = file.name || 'This file';
  if (conn?.uploadsInPieces) return `${name} is larger than ${limitText(max)}, the most you can send to your computer.`;
  return `${name} is larger than ${limitText(max)}. Update Pocket Pilot on your computer to send files up to ${limitText(MAX_UPLOAD)}.`;
}

async function toJpeg(file, maxDim = 1600, quality = 0.85) {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return null;
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) return null;
  const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * scale);
  const h = Math.round(bmp.height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', quality));
  return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
}

/**
 * A file ready to upload: `{ name, mime, size, picture, blob, data? }`. Pictures the browser can read
 * become JPEGs; anything else keeps its name, type and bytes (`blob`, read piece by piece as it's sent).
 * `picture` is set when the model can see it inline, and `data` (base64) is there for a picture small
 * enough to show inline. Throws when the file is larger than `max`.
 */
export async function prepareFile(file, { convert = toJpeg, max = MAX_UPLOAD } = {}) {
  if (file.size > max) throw new Error(`${file.name || 'This file'} is larger than ${limitText(max)}`);
  const jpeg = /^image\//.test(file.type) ? await convert(file) : null;
  if (jpeg) {
    const name = /\.jpe?g$/i.test(file.name || '') ? file.name : `${(file.name || '').replace(/\.[^.]+$/, '') || 'photo'}.jpg`;
    return { name, mime: 'image/jpeg', size: jpeg.length, picture: true, blob: new Blob([jpeg], { type: 'image/jpeg' }), data: b64(jpeg) };
  }
  const picture = MODEL_PICTURE.test(file.type);
  const out = { name: file.name || 'upload', mime: file.type || 'application/octet-stream', size: file.size, picture, blob: file };
  if (picture && file.size < MAX_INLINE_PICTURE) out.data = b64(new Uint8Array(await file.arrayBuffer()));
  return out;
}

/** Where the user is, as the agent reads it: a phone, or another computer with a mouse. */
export function senderDevice() {
  return typeof matchMedia === 'function' && matchMedia('(pointer: fine)').matches ? 'other computer' : 'phone';
}

/**
 * The message attachments for a file the PC saved at `path`: a note for the agent with the path (the
 * Copilot app plugin turns it into a file attachment), and a small picture inline.
 */
export function attachmentItems(file, path, from = senderDevice()) {
  const items = [{ type: 'simple', label: file.name, modelRepresentation: `The user sent a file from their ${from} (Pocket Pilot). It is saved on this machine at: ${path}` }];
  if (file.picture && file.size < MAX_INLINE_PICTURE) items.push({ type: 'embeddedResource', label: file.name, data: file.data, contentType: file.mime });
  return items;
}

/**
 * Sends a prepared file into the session's folder on the PC and returns its message attachments.
 * `onProgress({ sent, size, waiting })` follows it (`waiting`: for the connection to come back), and
 * `signal` stops it (with an error whose code is `cancelled`).
 */
export async function uploadFile(conn, sessionUri, file, { onProgress, signal } = {}) {
  let saved;
  if (conn.uploadsInPieces) {
    saved = await sendInPieces(conn, sessionUri, file, { onProgress, signal });
  } else {
    // An older computer: the file whole, in one message.
    if (file.size > MAX_WHOLE) throw coded('too-large', tooLarge(file, conn));
    const data = file.data ?? b64(new Uint8Array(await file.blob.arrayBuffer()));
    if (signal?.aborted) throw coded('cancelled', 'Stopped');
    saved = await conn.upload({ session: sessionUri, name: file.name, mime: file.mime, data });
  }
  return attachmentItems(file, saved.path);
}

/**
 * Sends a file in pieces, a few on their way at once: `{ path, uri }` once the computer has all of it.
 * After a dropped connection (iOS drops it when the app goes to the background) it waits for the
 * connection, asks the computer how much of the file it has, and goes on from there.
 */
export async function sendInPieces(conn, session, file, { onProgress = () => {}, signal } = {}) {
  const id = uuid().replace(/-/g, '');
  const { size } = file;
  const stopped = () => coded('cancelled', 'Stopped');
  const stop = () => conn.uploadCancel(id);
  signal?.addEventListener('abort', stop, { once: true });
  let sent = 0;
  let tries = 0;
  try {
    for (;;) {
      if (signal?.aborted) throw stopped();
      const inflight = [];
      try {
        let r = await conn.uploadBegin({ id, session, name: file.name, mime: file.mime, size });
        sent = r.offset;
        onProgress({ sent, size, waiting: false });
        let next = sent;
        while (!r.path) {
          while (inflight.length < AHEAD && next < size) {
            const end = Math.min(size, next + PIECE);
            const data = b64(new Uint8Array(await file.blob.slice(next, end).arrayBuffer()));
            if (signal?.aborted) throw stopped();
            const p = conn.uploadPiece(id, next, data);
            p.catch(() => {});
            inflight.push(p);
            next = end;
          }
          if (!inflight.length) throw coded('error', 'Your computer did not save the file');
          r = await inflight.shift();
          if (signal?.aborted) throw stopped();
          tries = 0;
          sent = r.offset;
          onProgress({ sent, size, waiting: false });
        }
        return r;
      } catch (err) {
        inflight.length = 0;
        if (signal?.aborted || err.code === 'cancelled') throw stopped();
        if (!AGAIN.has(err.code) || ++tries > MAX_TRIES) throw err;
        onProgress({ sent, size, waiting: true });
        await whenConnected(conn, signal);
      }
    }
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

/** Waits until the connection is back (a moment, if it is), unless `signal` stops it. */
function whenConnected(conn, signal, settleMs = 400) {
  if (signal?.aborted) return Promise.reject(coded('cancelled', 'Stopped'));
  return new Promise((resolve, reject) => {
    let timer = null;
    const cleanup = () => {
      clearTimeout(timer);
      conn.removeEventListener?.('ready', ready);
      signal?.removeEventListener('abort', abort);
    };
    const done = () => {
      cleanup();
      resolve();
    };
    const abort = () => {
      cleanup();
      reject(coded('cancelled', 'Stopped'));
    };
    const ready = () => {
      clearTimeout(timer);
      timer = setTimeout(done, settleMs);
    };
    conn.addEventListener?.('ready', ready);
    signal?.addEventListener('abort', abort, { once: true });
    if (conn.state === 'online' || !conn.addEventListener) timer = setTimeout(done, settleMs * 3);
  });
}

/** How a file waiting to be sent shows in the input: its picture, if it is one. */
export function previewItems(file) {
  return file.picture && file.size < MAX_INLINE_PICTURE ? [{ type: 'embeddedResource', label: file.name, data: file.data, contentType: file.mime }] : [];
}

/**
 * The words for a message of just files (`pictures`: for each file, whether it's a picture). Agents take
 * a message with words, and the Copilot app plugin turns one without them away.
 */
export function filesOnlyText(pictures) {
  const all = pictures.every(Boolean);
  if (pictures.length === 1) return all ? 'Take a look at this picture.' : 'Take a look at this file.';
  return all ? 'Take a look at these pictures.' : 'Take a look at these files.';
}

/**
 * The files pasted into an input (a screenshot, copied files), named "Pasted image", "Pasted image 2"…
 * after `taken` earlier ones; null when the paste is text, which stays text.
 */
export function pastedFiles(clipboardData, taken = 0) {
  const files = [...(clipboardData?.items || [])].filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
  if (!files.length || (clipboardData.getData('text/plain') || '').trim()) return null;
  let n = taken;
  return files.map((f) => {
    if (!/^image\//.test(f.type) || (f.name && !/^image\.\w+$/i.test(f.name))) return f;
    n++;
    return new File([f], `Pasted image${n > 1 ? ` ${n}` : ''}.${f.type.split('/')[1] || 'png'}`, { type: f.type });
  });
}
