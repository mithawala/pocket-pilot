// A message a device sends for the GitHub Copilot runtime: the files it sent from the phone become file
// attachments, the other notes stay text.
import fs from 'node:fs';
import path from 'node:path';

const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/**
 * Whether `file` is one the hub saved from a device (see uploadFolder in hub.mjs): a file right in a
 * `.pocket-pilot/uploads` folder, where it really is (not a link to elsewhere).
 */
export function isUpload(file) {
  try {
    const real = fs.realpathSync.native(path.resolve(String(file)));
    if (!fs.statSync(real).isFile()) return false;
    const dir = path.dirname(real);
    return same(path.basename(dir), 'uploads') && same(path.basename(path.dirname(dir)), '.pocket-pilot');
  } catch {
    return false;
  }
}

/**
 * The prompt and file attachments for a device's message. A note naming where a file was saved ("saved on
 * this machine at: …") becomes a file attachment only for a file the hub saved: the note is the device's
 * own text and could name any file, which would then open on the device as an attachment.
 */
export function phonePrompt(prompt, attachments) {
  const files = [];
  const notes = [];
  for (const a of attachments || []) {
    const m = /saved on this machine at: (.+)$/m.exec(a?.modelRepresentation || '');
    const file = m ? m[1].trim() : '';
    if (file && isUpload(file)) files.push({ type: 'file', path: file, displayName: a.label || path.basename(file) });
    else if (a?.modelRepresentation) notes.push(a.modelRepresentation);
  }
  return { prompt: [prompt, ...notes].filter(Boolean).join('\n\n'), attachments: files };
}
