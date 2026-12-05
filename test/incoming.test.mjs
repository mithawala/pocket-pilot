import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { IncomingFiles, safeName, MAX_UPLOAD, MAX_PIECE, MAX_PER_DEVICE } = require('../extension/core/incoming.js');

const temp = [];
test.after(() => {
  for (const dir of temp) fs.rmSync(dir, { recursive: true, force: true });
});

function setup(o = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-incoming-'));
  temp.push(dir);
  const asked = [];
  const incoming = new IncomingFiles({ folder: (req) => (asked.push(req), dir), ...o });
  return { dir, asked, incoming, list: () => fs.readdirSync(dir).sort() };
}

/** Sends `bytes` in pieces of `size`, as a device does: the answer to the last one. */
async function send(incoming, id, bytes, size = 4096, deviceId = 'phone') {
  let r = await incoming.begin({ deviceId, id, session: 'copilotcli:/s1', name: 'clip.mp4', mime: 'video/mp4', size: bytes.length });
  for (let at = r.offset; at < bytes.length; at += size) r = await incoming.piece({ deviceId, id, offset: at, data: bytes.subarray(at, at + size) });
  return r;
}

test('a file arrives in pieces: hidden while it comes, then saved under its own name, byte for byte', async () => {
  const { dir, asked, incoming, list } = setup();
  try {
    const bytes = crypto.randomBytes(10000);
    const begun = await incoming.begin({ deviceId: 'phone', id: 'a1', session: 'copilotcli:/s1', name: 'clip.mp4', mime: 'video/mp4', size: bytes.length });
    assert.deepEqual(begun, { offset: 0 });
    assert.deepEqual(asked, [{ deviceId: 'phone', session: 'copilotcli:/s1', name: 'clip.mp4', mime: 'video/mp4' }]);
    let r = await incoming.piece({ deviceId: 'phone', id: 'a1', offset: 0, data: bytes.subarray(0, 4000) });
    assert.deepEqual(r, { offset: 4000 });
    assert.equal(list().length, 1);
    assert.match(list()[0], /^\.\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-clip\.mp4\.[0-9a-f]{8}\.part$/, 'hidden while it comes');
    r = await incoming.piece({ deviceId: 'phone', id: 'a1', offset: 4000, data: bytes.subarray(4000) });
    assert.equal(r.offset, bytes.length);
    assert.match(path.basename(r.path), /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-clip\.mp4$/);
    assert.equal(path.dirname(r.path), dir);
    assert.equal(r.uri, pathToFileURL(r.path).href);
    assert.deepEqual(list(), [path.basename(r.path)], 'no part file left');
    assert.ok(fs.readFileSync(r.path).equals(bytes));
    // The answer to the last piece went missing: asking again says where it is, and nothing is written twice.
    assert.deepEqual(await incoming.begin({ deviceId: 'phone', id: 'a1', session: 'copilotcli:/s1', name: 'clip.mp4', mime: 'video/mp4', size: bytes.length }), r);
    assert.deepEqual(await incoming.piece({ deviceId: 'phone', id: 'a1', offset: 4000, data: bytes.subarray(4000) }), r);
    assert.ok(fs.readFileSync(r.path).equals(bytes));
    // A file of nothing is there at once.
    const empty = await incoming.begin({ deviceId: 'phone', id: 'a2', session: '', name: 'empty.txt', mime: 'text/plain', size: 0 });
    assert.equal(empty.offset, 0);
    assert.equal(fs.statSync(empty.path).size, 0);
  } finally {
    await incoming.closeAll();
  }
});

test('a file goes on where it stopped (a dropped connection), and pieces out of step or that don\'t fit are refused', async () => {
  const { incoming } = setup();
  try {
    const bytes = crypto.randomBytes(9000);
    const id = 'b1';
    const begin = () => incoming.begin({ deviceId: 'phone', id, session: '', name: 'song.mp3', mime: 'audio/mpeg', size: bytes.length });
    await begin();
    await incoming.piece({ deviceId: 'phone', id, offset: 0, data: bytes.subarray(0, 3000) });
    // Pieces already on their way when the connection dropped: the first of them never arrived.
    await assert.rejects(incoming.piece({ deviceId: 'phone', id, offset: 6000, data: bytes.subarray(6000) }), (e) => e.code === 'offset' && e.offset === 3000);
    assert.deepEqual(await begin(), { offset: 3000 }, 'asked again: how much it has');
    await assert.rejects(incoming.piece({ deviceId: 'phone', id, offset: 3000, data: Buffer.alloc(0) }), { code: 'invalid' });
    await assert.rejects(incoming.piece({ deviceId: 'phone', id, offset: 3000, data: Buffer.alloc(7000) }), { code: 'invalid' }, 'past the end');
    await assert.rejects(incoming.begin({ deviceId: 'phone', id, session: '', name: 'song.mp3', mime: 'audio/mpeg', size: 5 }), { code: 'invalid' }, 'another file with the same id');
    await assert.rejects(incoming.piece({ deviceId: 'tablet', id, offset: 3000, data: bytes.subarray(3000) }), { code: 'unknown' }, 'only the device that sends it');
    const r = await incoming.piece({ deviceId: 'phone', id, offset: 3000, data: bytes.subarray(3000) });
    assert.ok(fs.readFileSync(r.path).equals(bytes));
    await assert.rejects(incoming.piece({ deviceId: 'phone', id: 'nope', offset: 0, data: Buffer.alloc(1) }), { code: 'unknown' });
  } finally {
    await incoming.closeAll();
  }
});

test('pieces sent one after the other without waiting are written in the order they came', async () => {
  const { incoming } = setup();
  try {
    const bytes = crypto.randomBytes(64 * 1024);
    await incoming.begin({ deviceId: 'phone', id: 'c1', session: '', name: 'a.bin', mime: '', size: bytes.length });
    const answers = [];
    for (let at = 0; at < bytes.length; at += 8192) answers.push(incoming.piece({ deviceId: 'phone', id: 'c1', offset: at, data: bytes.subarray(at, at + 8192) }));
    const all = await Promise.all(answers);
    assert.deepEqual(all.map((a) => a.offset), [1, 2, 3, 4, 5, 6, 7, 8].map((n) => n * 8192));
    assert.ok(fs.readFileSync(all.at(-1).path).equals(bytes));
  } finally {
    await incoming.closeAll();
  }
});

test('limits: up to 2 GB, pieces up to 4 MB, 8 files on their way per device', async () => {
  const { incoming } = setup();
  try {
    assert.equal(MAX_UPLOAD, 2e9);
    await assert.rejects(incoming.begin({ deviceId: 'phone', id: 'd0', session: '', name: 'big.mov', mime: '', size: MAX_UPLOAD + 1 }), (e) => e.code === 'too-large' && /up to 2 GB/.test(e.message));
    for (const size of [-1, 1.5, '10', undefined, Number.MAX_SAFE_INTEGER + 2]) await assert.rejects(incoming.begin({ deviceId: 'phone', id: 'd0', session: '', name: 'x', mime: '', size }), { code: size > MAX_UPLOAD && Number.isSafeInteger(size) ? 'too-large' : 'invalid' });
    await incoming.begin({ deviceId: 'phone', id: 'p', session: '', name: 'x', mime: '', size: MAX_PIECE + 10 });
    await assert.rejects(incoming.piece({ deviceId: 'phone', id: 'p', offset: 0, data: Buffer.alloc(MAX_PIECE + 1) }), { code: 'invalid' });
    for (let i = 1; i < MAX_PER_DEVICE; i++) await incoming.begin({ deviceId: 'phone', id: `d${i}`, session: '', name: 'x', mime: '', size: 10 });
    await assert.rejects(incoming.begin({ deviceId: 'phone', id: 'one-more', session: '', name: 'x', mime: '', size: 10 }), { code: 'busy' });
    await incoming.begin({ deviceId: 'tablet', id: 'd1', session: '', name: 'x', mime: '', size: 10 });
    // A finished one no longer counts.
    await incoming.piece({ deviceId: 'phone', id: 'd1', offset: 0, data: Buffer.alloc(10) });
    await incoming.begin({ deviceId: 'phone', id: 'one-more', session: '', name: 'x', mime: '', size: 10 });
  } finally {
    await incoming.closeAll();
  }
});

test('what arrived of a file is removed when it is stopped, stops coming, its device is removed, or Pocket Pilot stops; finished files stay', async () => {
  const { incoming, list } = setup({ idleMs: 1000 });
  const parts = () => list().filter((n) => n.endsWith('.part'));
  const start = async (deviceId, id, size = 100) => {
    await incoming.begin({ deviceId, id, session: '', name: `${id}.wav`, mime: 'audio/wav', size });
    await incoming.piece({ deviceId, id, offset: 0, data: Buffer.alloc(10) });
  };
  try {
    await start('phone', 'stopped');
    incoming.cancel('phone', 'stopped');
    await assert.rejects(incoming.piece({ deviceId: 'phone', id: 'stopped', offset: 10, data: Buffer.alloc(10) }), { code: 'unknown' });
    await waitFor(() => parts().length === 0);

    await start('phone', 'mine');
    await start('tablet', 'other');
    const done = await send(incoming, 'kept', crypto.randomBytes(50), 50, 'phone');
    incoming.forgetDevice('phone');
    await waitFor(() => parts().length === 1);
    assert.ok(fs.existsSync(done.path), 'a finished file stays');

    // No piece for longer than idleMs.
    incoming.sweep(Date.now() + 2000);
    await waitFor(() => parts().length === 0);
    assert.equal(incoming.transfers.size, 0);

    await start('phone', 'last');
    await incoming.closeAll();
    assert.deepEqual(parts(), []);
    await assert.rejects(incoming.begin({ deviceId: 'phone', id: 'after', session: '', name: 'x', mime: '', size: 1 }), { code: 'closed' });
  } finally {
    await incoming.closeAll();
  }
});

test('disk errors are told in words, and what arrived is removed', async () => {
  const { incoming, list } = setup();
  try {
    await incoming.begin({ deviceId: 'phone', id: 'full', session: '', name: 'movie.mov', mime: '', size: 100 });
    const t = incoming.transfers.get('phone\nfull');
    t.fh.write = async () => {
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    };
    await assert.rejects(incoming.piece({ deviceId: 'phone', id: 'full', offset: 0, data: Buffer.alloc(10) }), (e) => e.code === 'disk-full' && e.message === 'Your computer is out of disk space');
    await waitFor(() => list().length === 0);
    await assert.rejects(incoming.piece({ deviceId: 'phone', id: 'full', offset: 0, data: Buffer.alloc(10) }), { code: 'unknown' });
  } finally {
    await incoming.closeAll();
  }
});

test('file names: letters of any language stay, the extension stays, nothing escapes the folder, and two of the same name both arrive', async () => {
  assert.equal(safeName('Låt för kören (live).mp3'), 'Låt för kören (live).mp3');
  // Never another folder: no separators, and never `.` or `..` (nor hidden).
  for (const evil of ['../../etc/passwd', '..\\..\\x.txt', '/abs/path.mp4', 'C:\\Windows\\win.ini', '..', '.', '. .']) {
    const n = safeName(evil);
    assert.ok(!/[\\/:]/.test(n) && !n.startsWith('.') && n.length > 0, `${evil} -> ${n}`);
  }
  assert.equal(safeName('../../etc/passwd'), '_.._etc_passwd');
  assert.equal(safeName('C:\\Users\\me\\a:b*c?.mp4'), 'C_Users_me_a_b_c_.mp4');
  assert.equal(safeName('.bashrc'), 'bashrc');
  assert.equal(safeName('...'), 'upload');
  assert.equal(safeName(''), 'upload');
  assert.equal(safeName('<script>.html'), '_script_.html');
  assert.equal(safeName('voice memo 🎙️.m4a'), 'voice memo _.m4a');
  assert.equal(safeName('trailing dots. . .'), 'trailing dots');
  const long = safeName(`${'å'.repeat(300)}.mov`);
  assert.equal(long, `${'å'.repeat(76)}.mov`, '80 characters at most');
  // Within the 255 bytes macOS and Linux allow, the part file's name included (CJK letters are 3 bytes).
  const cjk = safeName(`${'漢'.repeat(100)}.mp4`);
  assert.equal(cjk, `${'漢'.repeat(58)}.mp4`);
  assert.ok(Buffer.byteLength(`.2026-12-05T00-09-40-${cjk}.0123abcd.part`) <= 255);
  assert.ok(Buffer.byteLength(safeName('한'.repeat(99))) <= 180);
  assert.equal(safeName('名前.pdf'), '名前.pdf');
  assert.equal(safeName('archive.tar.gz'), 'archive.tar.gz');

  const { incoming, list } = setup();
  try {
    const a = await send(incoming, 'same1', Buffer.from('one'), 10);
    const b = await send(incoming, 'same2', Buffer.from('two'), 10);
    if (path.basename(a.path).slice(0, 19) === path.basename(b.path).slice(0, 19)) assert.match(path.basename(b.path), / \(2\)\.mp4$/);
    assert.notEqual(a.path, b.path);
    assert.equal(fs.readFileSync(a.path, 'utf8'), 'one');
    assert.equal(fs.readFileSync(b.path, 'utf8'), 'two');
    // Sent whole (older apps): the same names, never over another file.
    const w1 = await incoming.saveWhole({ deviceId: 'phone', session: '', name: 'Låt.mp3', mime: 'audio/mpeg', data: Buffer.from('abc') });
    const w2 = await incoming.saveWhole({ deviceId: 'phone', session: '', name: 'Låt.mp3', mime: 'audio/mpeg', data: Buffer.from('def') });
    assert.match(path.basename(w1.path), /-Låt\.mp3$/);
    assert.notEqual(w1.path, w2.path);
    assert.equal(fs.readFileSync(w2.path, 'utf8'), 'def');
    await assert.rejects(incoming.saveWhole({ deviceId: 'phone', session: '', name: 'big.mov', mime: '', data: Buffer.alloc(25 * 1024 * 1024 + 1) }), /larger than 25 MB/);
    assert.equal(list().length, 4);
  } finally {
    await incoming.closeAll();
  }
});

test('two files of the same name that finish at the same moment both stay, each with its own name', async () => {
  const { incoming, list } = setup();
  try {
    const a = Buffer.from('first file');
    const b = Buffer.from('second file');
    for (const [id, bytes] of [['x1', a], ['x2', b]]) await incoming.begin({ deviceId: 'phone', id, session: '', name: 'Pasted image.png', mime: 'image/png', size: bytes.length });
    // The same name to the second (pasted one after the other).
    const [t1, t2] = [incoming.transfers.get('phone\nx1'), incoming.transfers.get('phone\nx2')];
    t2.base = t1.base;
    const [r1, r2] = await Promise.all([
      incoming.piece({ deviceId: 'phone', id: 'x1', offset: 0, data: a }),
      incoming.piece({ deviceId: 'phone', id: 'x2', offset: 0, data: b }),
    ]);
    assert.notEqual(r1.path, r2.path);
    assert.deepEqual([r1.path, r2.path].map((p) => path.basename(p)).sort(), [`${t1.base}`, `${t1.base.replace(/\.png$/, '')} (2).png`].sort());
    assert.equal(fs.readFileSync(r1.path, 'utf8'), 'first file');
    assert.equal(fs.readFileSync(r2.path, 'utf8'), 'second file');
    assert.equal(list().length, 2);
  } finally {
    await incoming.closeAll();
  }
});

test('part files an earlier Pocket Pilot left are removed once they are old; one still arriving stays, and this one removes its own at once when it must end', async () => {
  const { dir, incoming, list } = setup();
  const old = path.join(dir, '.2026-01-01T00-00-00-clip.mp4.0123abcd.part');
  const recent = path.join(dir, '.2026-01-01T00-00-00-other.mp4.89abcdef.part');
  const keep = path.join(dir, '2026-01-01T00-00-00-photo.jpg');
  for (const p of [old, recent, keep]) fs.writeFileSync(p, 'x');
  const hours = (n) => new Date(Date.now() - n * 3600 * 1000);
  fs.utimesSync(old, hours(2), hours(2));
  fs.utimesSync(keep, hours(2), hours(2));
  try {
    await incoming.begin({ deviceId: 'phone', id: 'n1', session: '', name: 'new.mp3', mime: 'audio/mpeg', size: 100 });
    await incoming.piece({ deviceId: 'phone', id: 'n1', offset: 0, data: Buffer.alloc(10) });
    const now = list();
    assert.ok(!now.includes(path.basename(old)), 'an old one is removed');
    assert.ok(now.includes(path.basename(recent)), 'one that may still be arriving (another Pocket Pilot) stays');
    assert.ok(now.includes(path.basename(keep)), 'files stay');
    assert.equal(now.filter((n) => n.endsWith('.part')).length, 2);
    // The process ends (the Copilot app closed the chat that ran it): no waiting for anything.
    incoming.removePartsNow();
    assert.deepEqual(list().filter((n) => n.endsWith('.part')), [path.basename(recent)]);
  } finally {
    await incoming.closeAll();
  }
});
async function waitFor(ok, ms = 3000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}
