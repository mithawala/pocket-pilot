import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const temp = [];
const tempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temp.push(dir);
  return dir;
};
after(() => {
  for (const dir of temp) fs.rmSync(dir, { recursive: true, force: true });
});

process.env.POCKET_PILOT_HOME = tempDir('pp-new-attach-');
const lib = '../copilot-plugin/com.github.copilot/extensions/pocket-pilot/lib';
const { CopilotAgentHost } = await import(`${lib}/agent-host.mjs`);
const { rootReducer, sessionReducer, chatReducer, SUPPORTED_PROTOCOL_VERSIONS } = await import('../pwa/vendor/ahp/types/index.js');
const { HostStore } = await import('../pwa/js/model/host-store.js');
const { MAX_UPLOAD, MAX_WHOLE, prepareFile, attachmentItems, uploadFile, sendInPieces, tooLarge, maxUploadFor, previewItems, pastedFiles, filesOnlyText } = await import('../pwa/js/lib/uploads.js');
const { answerFor } = await import('../pwa/js/ui/parts.js');
const agentHost = createRequire(import.meta.url)('../extension/core/agentHost.js');
const { IncomingFiles } = createRequire(import.meta.url)('../extension/core/incoming.js');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const css = read('pwa', 'css', 'app.css');
const rule = (selector) => {
  const line = css.split('\n').find((l) => l.startsWith(`${selector} {`));
  assert.ok(line, `app.css has a rule for ${selector}`);
  return line;
};

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const toJpeg = async () => JPEG;
const unreadable = async () => null;
const file = (name, type, bytes = [1, 2, 3]) => new File([new Uint8Array(bytes)], name, { type });
const base64 = (bytes) => Buffer.from(bytes).toString('base64');

async function until(fn, ms = 4000) {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('uploads: pictures become JPEGs; other files, and pictures the browser cannot read, stay as they are', async () => {
  // `blob`: the bytes to send, read piece by piece as they go.
  const plain = ({ blob, ...f }) => f;
  let f = await prepareFile(file('IMG_0001.HEIC', 'image/heic'), { convert: toJpeg });
  assert.deepEqual(plain(f), { name: 'IMG_0001.jpg', mime: 'image/jpeg', data: base64(JPEG), size: 4, picture: true });
  assert.deepEqual(new Uint8Array(await f.blob.arrayBuffer()), JPEG);
  f = await prepareFile(file('photo.jpeg', 'image/jpeg'), { convert: toJpeg });
  assert.equal(f.name, 'photo.jpeg', 'already a JPEG name');
  f = await prepareFile(file('.png', 'image/png'), { convert: toJpeg });
  assert.equal(f.name, 'photo.jpg');
  // Not converted: the name and type stay true to the bytes, and only formats models take go inline.
  f = await prepareFile(file('diagram.svg', 'image/svg+xml'), { convert: unreadable });
  assert.deepEqual(plain(f), { name: 'diagram.svg', mime: 'image/svg+xml', size: 3, picture: false });
  f = await prepareFile(file('IMG_0002.HEIC', 'image/heic'), { convert: unreadable });
  assert.deepEqual([f.name, f.mime, f.picture], ['IMG_0002.HEIC', 'image/heic', false]);
  f = await prepareFile(file('chart.png', 'image/png'), { convert: unreadable });
  assert.deepEqual([f.name, f.mime, f.picture, f.data], ['chart.png', 'image/png', true, base64([1, 2, 3])]);
  // Audio, video, documents, anything: as they are, and not read until they're sent.
  for (const [name, type] of [['Låt.mp3', 'audio/mpeg'], ['clip.mp4', 'video/mp4'], ['memo.m4a', 'audio/x-m4a'], ['notes.txt', 'text/plain'], ['site.zip', 'application/zip']]) {
    const original = file(name, type);
    f = await prepareFile(original, { convert: () => assert.fail('only pictures are converted') });
    assert.deepEqual(plain(f), { name, mime: type, size: 3, picture: false });
    assert.equal(f.blob, original);
  }
  f = await prepareFile(file('', ''));
  assert.deepEqual([f.name, f.mime], ['upload', 'application/octet-stream']);
  await assert.rejects(prepareFile({ name: 'clip.mov', type: 'video/quicktime', size: MAX_UPLOAD + 1 }), /clip\.mov is larger than 2 GB/);
  await assert.rejects(prepareFile({ name: 'clip.mov', type: 'video/quicktime', size: MAX_WHOLE + 1 }, { max: MAX_WHOLE }), /clip\.mov is larger than 20 MB/);
});

test('uploads: up to 2 GB to a computer that takes files in pieces, 20 MB to an older one, which says to update', () => {
  const pieces = { uploadsInPieces: true, maxUpload: MAX_UPLOAD };
  assert.equal(maxUploadFor(pieces), 2e9);
  assert.equal(maxUploadFor({ uploadsInPieces: true, maxUpload: 5e9 }), 5e9, 'what the computer says');
  assert.equal(maxUploadFor({}), MAX_WHOLE);
  assert.equal(maxUploadFor(null), MAX_WHOLE);
  const video = { name: 'clip.mp4', size: 300e6 };
  assert.equal(tooLarge(video, pieces), null);
  assert.equal(tooLarge(video, {}), 'clip.mp4 is larger than 20 MB. Update Pocket Pilot on your computer to send files up to 2 GB.');
  assert.equal(tooLarge({ name: 'film.mov', size: 3e9 }, pieces), 'film.mov is larger than 2 GB, the most you can send to your computer.');
  assert.equal(tooLarge({ name: 'song.mp3', size: 8e6 }, {}), null);
});

/**
 * A connection to a computer receiving files with IncomingFiles, as the relay does. `faults(kind, offset)`
 * may drop the connection at a piece (it comes back a moment later), or forget the file on the computer.
 */
function piecesTo(incoming, { faults = () => null, deviceId = 'phone' } = {}) {
  const conn = new EventTarget();
  Object.assign(conn, { state: 'online', uploadsInPieces: true, maxUpload: MAX_UPLOAD, begins: 0, pieces: 0, cancelled: [] });
  const offline = () => Object.assign(new Error('Not connected to your computer'), { code: 'offline' });
  const drop = () => {
    conn.state = 'offline';
    setTimeout(() => {
      conn.state = 'online';
      conn.dispatchEvent(new Event('ready'));
    }, 30);
  };
  conn.uploadBegin = async (m) => {
    if (conn.state !== 'online') throw offline();
    conn.begins++;
    return incoming.begin({ deviceId, ...m });
  };
  conn.uploadPiece = async (id, offset, data) => {
    if (conn.state !== 'online') throw offline();
    const fault = faults('piece', offset);
    if (fault === 'drop') {
      drop();
      throw offline();
    }
    if (fault === 'forget') incoming.cancel(deviceId, id);
    conn.pieces++;
    return incoming.piece({ deviceId, id, offset, data: Buffer.from(data, 'base64') });
  };
  conn.uploadCancel = (id) => {
    conn.cancelled.push(id);
    incoming.cancel(deviceId, id);
  };
  return conn;
}

const blobFile = async (name, mime, bytes) => prepareFile(new File([bytes], name, { type: mime }));

test('uploads: a big file goes in pieces, a few at a time, and arrives byte for byte with its progress', async () => {
  const dir = tempDir('pp-pieces-');
  const incoming = new IncomingFiles({ folder: () => dir });
  try {
    const bytes = new Uint8Array(randomBytes(Math.floor(2.3 * 1024 * 1024)));
    const song = await blobFile('Låt.mp3', 'audio/mpeg', bytes);
    const conn = piecesTo(incoming);
    const seen = [];
    const items = await uploadFile(conn, 'copilotcli:/abc', song, { onProgress: (p) => seen.push(p) });
    const saved = /saved on this machine at: (.+)$/m.exec(items[0].modelRepresentation)[1];
    assert.equal(path.dirname(saved), dir);
    assert.match(path.basename(saved), /-Låt\.mp3$/);
    assert.ok(Buffer.from(fs.readFileSync(saved)).equals(Buffer.from(bytes)));
    assert.deepEqual(items.map((i) => [i.type, i.label]), [['simple', 'Låt.mp3']], 'a note for the agent, nothing inline');
    assert.equal(conn.pieces, 5, 'pieces of 512 KB');
    assert.deepEqual(seen.map((p) => p.sent), [0, 524288, 1048576, 1572864, 2097152, bytes.length]);
    assert.ok(seen.every((p) => p.size === bytes.length && !p.waiting));
    assert.deepEqual(fs.readdirSync(dir), [path.basename(saved)], 'nothing else left in the folder');
  } finally {
    await incoming.closeAll();
  }
});

test('uploads: after a dropped connection a file goes on where it stopped; a computer that forgot it gets it again', async () => {
  const dir = tempDir('pp-pieces-drop-');
  const incoming = new IncomingFiles({ folder: () => dir });
  try {
    const bytes = new Uint8Array(randomBytes(3 * 1024 * 1024 + 7));
    // Dropped at the third piece.
    let dropped = false;
    const conn = piecesTo(incoming, { faults: (kind, offset) => (offset === 1048576 && !dropped ? ((dropped = true), 'drop') : null) });
    const seen = [];
    const r = await sendInPieces(conn, 'copilotcli:/abc', await blobFile('clip.mp4', 'video/mp4', bytes), { onProgress: (p) => seen.push(p) });
    assert.ok(Buffer.from(fs.readFileSync(r.path)).equals(Buffer.from(bytes)));
    assert.equal(conn.begins, 2, 'asked once more where it got to');
    assert.ok(seen.some((p) => p.waiting), 'waiting for the connection meanwhile');
    assert.ok(seen.filter((p) => !p.waiting).every((p, i, a) => i === 0 || p.sent >= a[i - 1].sent), 'never backwards');
    assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.part')).length, 0);

    // The computer restarted (it forgot the file): it comes again from the start.
    let forgot = false;
    const again = piecesTo(incoming, { faults: (kind, offset) => (offset === 524288 && !forgot ? ((forgot = true), 'forget') : null) });
    const r2 = await sendInPieces(again, 'copilotcli:/abc', await blobFile('clip.mp4', 'video/mp4', bytes));
    assert.ok(Buffer.from(fs.readFileSync(r2.path)).equals(Buffer.from(bytes)));
    assert.equal(again.begins, 2);
    assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.part')).length, 0);
  } finally {
    await incoming.closeAll();
  }
});

test('uploads: stopping a file removes what arrived of it; a computer that can\'t save it says why, and nothing is tried again', async () => {
  const dir = tempDir('pp-pieces-stop-');
  const incoming = new IncomingFiles({ folder: () => dir });
  try {
    const bytes = new Uint8Array(randomBytes(4 * 1024 * 1024));
    const conn = piecesTo(incoming);
    const ctrl = new AbortController();
    const going = sendInPieces(conn, 'copilotcli:/abc', await blobFile('film.mov', 'video/quicktime', bytes), { signal: ctrl.signal, onProgress: (p) => p.sent >= 1048576 && ctrl.abort() });
    await assert.rejects(going, { code: 'cancelled' });
    assert.equal(conn.cancelled.length, 1, 'the computer is told');
    await until(() => fs.readdirSync(dir).length === 0);

    // Stopped while waiting for the connection.
    const waiting = piecesTo(incoming, { faults: () => 'drop' });
    const ctrl2 = new AbortController();
    const going2 = sendInPieces(waiting, 'copilotcli:/abc', await blobFile('film.mov', 'video/quicktime', bytes), { signal: ctrl2.signal, onProgress: (p) => p.waiting && ctrl2.abort() });
    await assert.rejects(going2, { code: 'cancelled' });

    // Out of disk space: said once, not tried again.
    const full = piecesTo(incoming);
    full.uploadPiece = async () => {
      throw Object.assign(new Error('Your computer is out of disk space'), { code: 'disk-full' });
    };
    await assert.rejects(uploadFile(full, 'copilotcli:/abc', await blobFile('film.mov', 'video/quicktime', bytes)), /out of disk space/);
    assert.equal(full.begins, 1);

    // A connection that keeps dropping: it gives up after a few tries without a piece through.
    const flaky = piecesTo(incoming, { faults: () => 'drop' });
    await assert.rejects(sendInPieces(flaky, 'copilotcli:/abc', await blobFile('film.mov', 'video/quicktime', bytes)), { code: 'offline' });
    assert.equal(flaky.begins, 7);
  } finally {
    await incoming.closeAll();
  }
});

test('uploads: an older computer gets a file whole, up to 20 MB', async () => {
  const sent = [];
  const old = { upload: async (m) => (sent.push(m), { path: 'C:\\x\\.pocket-pilot\\uploads\\a.mp3' }) };
  const song = await blobFile('a.mp3', 'audio/mpeg', new Uint8Array([7, 8, 9]));
  const items = await uploadFile(old, 'copilotcli:/abc', song);
  assert.deepEqual(sent, [{ session: 'copilotcli:/abc', name: 'a.mp3', mime: 'audio/mpeg', data: base64([7, 8, 9]) }]);
  assert.match(items[0].modelRepresentation, /a\.mp3$/);
  await assert.rejects(uploadFile(old, 'copilotcli:/abc', { name: 'big.mp4', mime: 'video/mp4', size: MAX_WHOLE + 1 }), (e) => e.code === 'too-large' && /Update Pocket Pilot on your computer/.test(e.message));
});

test('uploads: the agent gets the path on the PC, and the model sees small pictures', async () => {
  const pic = { name: 'shot.jpg', mime: 'image/jpeg', data: 'AAAA', size: 3, picture: true };
  const at = 'C:\\work\\app\\.pocket-pilot\\uploads\\2026-01-01T10-00-00-shot.jpg';
  const items = attachmentItems(pic, at, 'phone');
  assert.deepEqual(items, [
    { type: 'simple', label: 'shot.jpg', modelRepresentation: `The user sent a file from their phone (Pocket Pilot). It is saved on this machine at: ${at}` },
    { type: 'embeddedResource', label: 'shot.jpg', data: 'AAAA', contentType: 'image/jpeg' },
  ]);
  // The Copilot app plugin turns the note into a file attachment, only for a file it saved for the phone:
  // the note is the phone's own text, and a file attached that way opens on the phone.
  assert.equal(/saved on this machine at: (.+)$/m.exec(items[0].modelRepresentation)[1], at);
  const { phonePrompt } = await import('../copilot-plugin/com.github.copilot/extensions/pocket-pilot/lib/phone-prompt.mjs');
  const dir = tempDir('pp-prompt-');
  const saved = path.join(dir, '.pocket-pilot', 'uploads', '2026-01-01T10-00-00-shot.jpg');
  fs.mkdirSync(path.dirname(saved), { recursive: true });
  fs.writeFileSync(saved, 'jpg');
  fs.writeFileSync(path.join(dir, 'id_ed25519'), 'KEY');
  const note = (p) => attachmentItems({ ...pic, size: 3 * 1024 * 1024 }, p, 'phone')[0];
  const prompt = phonePrompt('Look at this', [note(saved), note(path.join(dir, 'id_ed25519')), note(path.join(dir, '.pocket-pilot', 'uploads'))]);
  assert.deepEqual(prompt.attachments, [{ type: 'file', path: saved, displayName: 'shot.jpg' }]);
  assert.match(prompt.prompt, /^Look at this\n\n.*id_ed25519\n\n.*uploads$/s, 'any other path stays a note');
  assert.equal(attachmentItems({ ...pic, size: 3 * 1024 * 1024 }, at, 'phone').length, 1, 'a big picture is only saved');
  assert.equal(attachmentItems({ ...pic, name: 'a.pdf', mime: 'application/pdf', picture: false }, at, 'phone').length, 1);
  assert.match(attachmentItems(pic, at, 'other computer')[0].modelRepresentation, /from their other computer/);
  assert.deepEqual(previewItems(pic), [items[1]]);
  assert.deepEqual(previewItems({ ...pic, picture: false }), []);

  const sent = [];
  const conn = { upload: async (m) => (sent.push(m), { path: at, uri: pathToFileURL(at).href }) };
  const up = await uploadFile(conn, 'copilotcli:/abc', pic);
  assert.deepEqual(sent, [{ session: 'copilotcli:/abc', name: 'shot.jpg', mime: 'image/jpeg', data: 'AAAA' }]);
  assert.deepEqual(up, items, 'from a phone (no fine pointer here)');
});

test('uploads: a pasted screenshot gets a name, copied files keep theirs, pasted text stays text', () => {
  const clip = (files, text = '') => ({
    items: [...files.map((f) => ({ kind: 'file', getAsFile: () => f })), ...(text ? [{ kind: 'string', getAsFile: () => null }] : [])],
    getData: (t) => (t === 'text/plain' ? text : ''),
  });
  const shot = file('image.png', 'image/png');
  const doc = file('report.pdf', 'application/pdf');
  const photo = file('beach.jpg', 'image/jpeg');
  assert.equal(pastedFiles(clip([shot], 'some text')), null, 'text with a picture of it (Word, Excel) pastes the text');
  assert.equal(pastedFiles(clip([])), null);
  assert.equal(pastedFiles(undefined), null);
  assert.deepEqual(pastedFiles(clip([shot])).map((f) => [f.name, f.type]), [['Pasted image.png', 'image/png']]);
  assert.deepEqual(pastedFiles(clip([shot, shot, doc, photo]), 1).map((f) => f.name), ['Pasted image 2.png', 'Pasted image 3.png', 'report.pdf', 'beach.jpg']);
});

function fakeBridge() {
  const calls = [];
  return { calls, request: async (op, params) => (calls.push({ op, params }), true) };
}

function fakeConnection(transport) {
  const conn = new EventTarget();
  conn.state = 'online';
  queueMicrotask(() => conn.dispatchEvent(new CustomEvent('ready', { detail: { transport } })));
  return conn;
}

/** The Copilot app plugin's host, starting sessions the way the hub does, and a phone connected to it. */
async function phoneAndHost() {
  const bridge = fakeBridge();
  const host = new CopilotAgentHost({
    reducers: { rootReducer, sessionReducer, chatReducer }, supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
    createSession: async (req) => {
      setTimeout(() => host.attach({ sessionId: req.sessionId, cwd: req.cwd, title: 'New session', history: [], bridge }), 30);
    },
  });
  host.setModels([{ id: 'gpt-5.4', name: 'GPT-5.4', policy: { state: 'enabled' }, capabilities: { supports: { vision: true } } }]);
  const store = new HostStore(fakeConnection(agentHost.transportFor(host.openConnection())), { unsubscribeDelayMs: 10 });
  await until(() => store.sessionsLoaded);
  return { bridge, host, store, close: () => (store.dispose(), host.closeAll()) };
}

test('new session with a photo: it goes to the new session\'s folder first, then the first message carries it', async () => {
  const { bridge, host, store, close } = await phoneAndHost();
  const dir = tempDir('pp-new-attach-cwd-');
  try {
    const saved = [];
    // The hub saves an upload in the folder of the session it names (hub.mjs saveUpload).
    const conn = {
      upload: async ({ session, name }) => {
        const cwd = host.sessions.get(session)?.cwd;
        assert.equal(cwd, dir, 'the PC knows the new session and its folder when the file arrives');
        assert.equal(bridge.calls.some((c) => c.op === 'send'), false, 'before the first message');
        const at = path.join(cwd, '.pocket-pilot', 'uploads', name);
        saved.push(at);
        return { path: at, uri: pathToFileURL(at).href };
      },
    };
    const photo = await prepareFile(file('IMG_7.HEIC', 'image/heic'), { convert: toJpeg });
    const notes = await prepareFile(file('notes.txt', 'text/plain'));
    const uri = await store.createSession({
      provider: 'copilotcli', folder: pathToFileURL(dir).href, text: 'What is in this picture?', modelAtStart: true,
      prepare: async (sessionUri) => [...(await uploadFile(conn, sessionUri, photo)), ...(await uploadFile(conn, sessionUri, notes))],
    });
    assert.deepEqual(saved, [path.join(dir, '.pocket-pilot', 'uploads', 'IMG_7.jpg'), path.join(dir, '.pocket-pilot', 'uploads', 'notes.txt')]);
    const send = await until(() => bridge.calls.find((c) => c.op === 'send'));
    assert.equal(send.params.prompt, 'What is in this picture?');
    assert.deepEqual(send.params.attachments.map((a) => [a.type, a.label]), [['simple', 'IMG_7.jpg'], ['embeddedResource', 'IMG_7.jpg'], ['simple', 'notes.txt']]);
    assert.match(send.params.attachments[2].modelRepresentation, /saved on this machine at: .*notes\.txt$/);
    assert.equal(store.sessions.has(uri), true);

    // Just files: the phone writes the words, which the plugin requires.
    bridge.calls.length = 0;
    await store.createSession({ provider: 'copilotcli', folder: pathToFileURL(dir).href, text: filesOnlyText([notes.picture]), prepare: (sessionUri) => uploadFile(conn, sessionUri, notes) });
    const only = await until(() => bridge.calls.find((c) => c.op === 'send'));
    assert.equal(only.params.prompt, 'Take a look at this file.');
    assert.deepEqual(only.params.attachments.map((a) => a.label), ['notes.txt']);
  } finally {
    close();
  }
});

test('a message of just files gets words, in the chat box and in New session', () => {
  assert.equal(filesOnlyText([true]), 'Take a look at this picture.');
  assert.equal(filesOnlyText([false]), 'Take a look at this file.');
  assert.equal(filesOnlyText([true, true]), 'Take a look at these pictures.');
  assert.equal(filesOnlyText([true, false]), 'Take a look at these files.');
  assert.match(read('pwa', 'js', 'ui', 'composer.js'), /const t = text\.trim\(\) \|\| filesOnlyText\(attachments\.map\(\(a\) => !!a\.picture\)\);/);
  assert.match(read('pwa', 'js', 'ui', 'sessions.js'), /text: message \|\| \(chosen\.length \? filesOnlyText\(chosen\.map\(\(f\) => f\.file\.picture\)\) : ''\),/);
});

test('new session with a photo that does not arrive: no message goes out, and the error names the session to open', async () => {
  const { bridge, store, close } = await phoneAndHost();
  const dir = tempDir('pp-new-attach-fail-');
  try {
    const conn = { upload: async () => { throw new Error('The PC could not save the file'); } };
    const photo = await prepareFile(file('a.png', 'image/png'), { convert: toJpeg });
    let failed;
    await assert.rejects(store.createSession({ provider: 'copilotcli', folder: pathToFileURL(dir).href, text: 'Look at this', prepare: (u) => uploadFile(conn, u, photo) }), (err) => {
      failed = err;
      return /could not save the file/.test(err.message);
    });
    assert.match(failed.sessionUri, /^copilotcli:\/[0-9a-f-]{36}$/);
    assert.equal(store.sessions.has(failed.sessionUri), true, 'the session is there to open');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(bridge.calls.some((c) => c.op === 'send'), false);
  } finally {
    close();
  }
});

test('question cards: an answer in your own words, sent the way VS Code sends it', () => {
  const single = { id: 'lib', kind: 'single-select', allowFreeformInput: true, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] };
  assert.deepEqual(answerFor(single, 'a', ''), { state: 'submitted', value: { kind: 'selected', value: 'a' } });
  assert.deepEqual(answerFor(single, 'a', '  luxon \n'), { state: 'submitted', value: { kind: 'text', value: 'luxon' } }, 'instead of the choice');
  assert.equal(answerFor(single, undefined, '   '), null, 'blank is no answer');
  assert.equal(answerFor({ ...single, allowFreeformInput: false }, undefined, 'luxon'), null, 'only when the agent takes one');
  const multi = { ...single, kind: 'multi-select' };
  assert.deepEqual(answerFor(multi, ['a'], 'and C'), { state: 'submitted', value: { kind: 'selected-many', value: ['a'], freeformValues: ['and C'] } });
  assert.deepEqual(answerFor(multi, [], 'just C'), { state: 'submitted', value: { kind: 'text', value: 'just C' } });
  assert.equal(answerFor(multi, [], ''), null);
  assert.deepEqual(answerFor({ id: 'n', kind: 'number' }, 3), { state: 'submitted', value: { kind: 'number', value: 3 } });
  assert.deepEqual(answerFor({ id: 'ok', kind: 'boolean' }, false), { state: 'submitted', value: { kind: 'boolean', value: false } });
  assert.deepEqual(answerFor({ id: 't', kind: 'text' }, 'hi'), { state: 'submitted', value: { kind: 'text', value: 'hi' } });
});

test('question cards: the Copilot app plugin takes a typed answer as the user\'s own words', async () => {
  const { SessionTranslator } = await import(`${lib}/translate.mjs`);
  const typed = { answer: { state: 'submitted', value: { kind: 'text', value: 'luxon' } } };
  assert.deepEqual(SessionTranslator.inputResolution({ kind: 'question', choices: ['date-fns', 'dayjs'] }, 'accept', typed), { op: 'input', response: { answer: 'luxon', wasFreeform: true } });
});

test('writing full screen: in the chat box and in New session', () => {
  // The button shows once a message runs over a line, and always in full screen.
  assert.match(rule('.grow-btn'), /display: none/);
  assert.match(rule('.composer.tall .grow-btn, .composer-wrap.expanded .grow-btn'), /display: grid/);
  assert.match(rule('.composer-wrap.expanded'), /position: absolute; inset: 0;/);
  assert.match(rule('.composer-wrap.expanded .composer > textarea'), /flex: 1; min-height: 0; max-height: none;/);
  // New session: the sheet itself fills the screen, with just the text and its files.
  assert.match(rule('.sheet.full'), /top: 0; max-height: none;/);
  assert.match(rule('.sheet.full .stack > :not(.prompt-field)'), /display: none/);
  assert.match(css, /@media \(min-width: 900px\)[\s\S]*\n {2}\.sheet\.full \{ top: 0; bottom: 0; width: min\(900px, 100vw\); max-height: none;/);
  const js = read('pwa', 'js', 'ui', 'sessions.js');
  assert.match(js, /<\$\{Sheet\} open=\$\{open\} onClose=\$\{writing \? \(\) => setWriting\(false\) : close\}/, 'closing full screen goes back to the form');
  assert.match(js, /full=\$\{writing\}/);
});
