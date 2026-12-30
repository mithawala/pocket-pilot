import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SaveLinks, UNUSED_MS, USED_MS, MAX_MS, MAX_LINKS, MAX_RUNNING } = require('../extension/core/saves.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitUntil = async (fn, ms = 5000) => {
  for (const end = Date.now() + ms; !fn(); await sleep(10)) if (Date.now() > end) throw new Error('condition not met in time');
};

/** A file on this computer behind a SaveLinks, whose clock a test moves. */
async function setup({ name = 'Duett – Fördröjd "4K" 100%.mp4', bytes = crypto.randomBytes(700000) } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-saves-'));
  // The name on disk is plain: Windows takes no quotes in one.
  const file = path.join(dir, 'film.mp4');
  fs.writeFileSync(file, bytes);
  const clock = { at: Date.now() };
  const logs = [];
  const saves = new SaveLinks({ log: (l, m) => logs.push(`${l} ${m}`), now: () => clock.at });
  const server = http.createServer((req, res) => saves.handle(req, res, new URL(req.url, 'http://x').pathname));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const link = (o = {}) => saves.create({ path: file, name, deviceId: 'phone', deviceName: 'iPhone', ...o });
  const cleanup = async () => {
    saves.closeAll();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { dir, file, bytes, name, clock, logs, saves, base, link, cleanup };
}

function get(url, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, agent: false }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

/** Starts a download and reads only its first part, so it stays under way. */
function start(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent: false }, (res) => {
      const d = { got: 0, state: 'running', res, all: () => res.resume() };
      res.once('data', (x) => {
        d.got += x.length;
        res.pause();
        res.on('data', (y) => (d.got += y.length));
        resolve(d);
      });
      res.on('end', () => (d.state = 'done'));
      res.on('error', () => (d.state = 'cut'));
      res.on('close', () => d.state === 'running' && (d.state = 'cut'));
    });
    req.on('error', reject);
  });
}

test('save link: the browser gets the whole file as a download, under its own name, and parts of it to go on with', async () => {
  const s = await setup();
  try {
    const { path: at, expiresIn } = s.link();
    assert.match(at, /^\/save\/[\w-]{43}\/$/);
    assert.equal(expiresIn, UNUSED_MS / 1000);
    const url = `${s.base}${at}file`;
    const all = await get(url);
    assert.equal(all.status, 200);
    assert.ok(all.body.equals(s.bytes), 'byte for byte');
    assert.equal(all.headers['content-type'], 'video/mp4');
    assert.equal(all.headers['content-length'], String(s.bytes.length));
    assert.equal(all.headers['content-disposition'], `attachment; filename="Duett - Fordrojd _4K_ 100_.mp4"; filename*=UTF-8''${encodeURIComponent(s.name)}`);
    assert.match(all.headers['cache-control'], /private, no-store, no-transform/, 'never kept by Cloudflare');
    assert.equal(all.headers['x-content-type-options'], 'nosniff');
    assert.match(all.headers['content-security-policy'], /sandbox/);
    assert.ok(s.logs.some((l) => /"iPhone" is saving .*film\.mp4 \(700000 bytes\)/.test(l)) && s.logs.some((l) => /has all of/.test(l)));

    const head = await get(url, { method: 'HEAD' });
    assert.deepEqual([head.status, head.body.length, head.headers['content-length']], [200, 0, '700000']);

    const { etag } = all.headers;
    const part = async (range, more = {}) => {
      const r = await get(url, { headers: { range, ...more } });
      return [r.status, r.headers['content-range'], r.body];
    };
    for (const [range, start, end] of [['bytes=0-1', 0, 1], ['bytes=500000-', 500000, 699999], ['bytes=-100', 699900, 699999], ['bytes=100-9999999', 100, 699999]]) {
      const [status, said, body] = await part(range, { 'if-range': etag });
      assert.deepEqual([status, said], [206, `bytes ${start}-${end}/700000`], range);
      assert.ok(body.equals(s.bytes.subarray(start, end + 1)), range);
    }
    assert.deepEqual((await part('bytes=700000-')).slice(0, 2), [416, 'bytes */700000']);
    for (const bad of ['bytes=5-2', 'bytes=0-1,5-6', 'lines=1-2', 'bytes=-']) assert.equal((await part(bad))[0], 200, `${bad}: the whole file`);

    // The file was made again meanwhile: what's left of the old one isn't added to a part of the new one.
    const newer = crypto.randomBytes(650000);
    fs.writeFileSync(s.file, newer);
    const [status, , body] = await part('bytes=500000-', { 'if-range': etag });
    assert.equal(status, 200);
    assert.ok(body.equals(newer));
  } finally {
    await s.cleanup();
  }
});

test('save link: anything but media and documents is only ever a file, never a page', async () => {
  const s = await setup({ name: 'report.html', bytes: Buffer.from('<script>alert(1)</script>') });
  try {
    const r = await get(`${s.base}${s.link().path}file`);
    assert.equal(r.headers['content-type'], 'application/octet-stream');
    assert.match(r.headers['content-disposition'], /^attachment;/);
  } finally {
    await s.cleanup();
  }
});

test('save link: its page starts the download and says what to tap next on this device', async () => {
  const s = await setup({ name: '<b>film</b> & co.mp4' });
  try {
    const url = `${s.base}${s.link({ ios: true }).path}`;
    const r = await get(url);
    const text = r.body.toString();
    assert.equal(r.status, 200);
    assert.equal(r.headers['cache-control'], 'no-store');
    const nonce = /script-src 'nonce-([^']+)'/.exec(r.headers['content-security-policy'])[1];
    assert.ok(text.includes(`<script nonce="${nonce}">`));
    assert.ok(!text.includes('<b>film</b>') && text.includes('&lt;b&gt;film&lt;/b&gt; &amp; co.mp4'), 'the name is text');
    assert.match(text, /Save Video/);
    // Without an extension: Cloudflare would cache a .mp4 on someone's own domain, and not pass on ranges.
    const href = /id="get" href="([^"]+)"/.exec(text)[1];
    assert.equal(href, './file');
    assert.ok((await get(new URL(href, url).href)).body.equals(s.bytes));
    assert.doesNotMatch((await get(s.base + s.link().path)).body.toString(), /Save Video/, 'another browser: nothing about Photos');
  } finally {
    await s.cleanup();
  }
});

test('save link: ends when nobody uses it, sooner before its first use, and a day after it was made at the latest', async () => {
  const s = await setup();
  try {
    const open = async (at) => (await get(`${s.base}${at}file`, { method: 'HEAD' })).status;
    const unused = s.link().path;
    const used = s.link().path;
    s.clock.at += UNUSED_MS - 1000;
    assert.equal(await open(used), 200);
    s.clock.at += 2000;
    assert.equal(await open(unused), 404, 'not used in time');
    assert.equal(await open(used), 200, 'in use: it goes on');
    s.clock.at += USED_MS + 1;
    assert.equal(await open(used), 404, 'not used for an hour');

    const busy = s.link().path;
    const end = s.clock.at + MAX_MS;
    while (s.clock.at < end - USED_MS / 2) {
      assert.equal(await open(busy), 200);
      s.clock.at += USED_MS / 2;
    }
    s.clock.at = end + 1;
    assert.equal(await open(busy), 404, 'however much it is used');
    const big = path.join(s.dir, 'big.mp4');
    fs.writeFileSync(big, Buffer.alloc(40e6));
    const slow = s.link({ path: big }).path;
    const d = await start(`${s.base}${slow}file`);
    s.clock.at += MAX_MS + 1;
    assert.equal(await open(slow), 404, 'nor by a download that never ends');
    d.res.destroy();
    const nothing = await get(`${s.base}/save/${'A'.repeat(43)}/file`);
    assert.deepEqual([nothing.status, /This link has ended/.test(nothing.body)], [404, true]);
    const live = s.link().path;
    for (const odd of ['/save/', '/save/short/file', `${live}a`, `${live}file/`, `${live}../x`, '/save/../x']) assert.equal((await get(s.base + odd)).status, 404, odd);
  } finally {
    await s.cleanup();
  }
});

test('save link: asks again at each use whether the device may read the file; a file that is gone says so', async () => {
  const s = await setup();
  try {
    let may = true;
    const at = s.link({ allowed: async () => may }).path;
    assert.equal((await get(`${s.base}${at}file`)).status, 200);
    may = false;
    for (const p of [at, `${at}file`]) {
      const r = await get(s.base + p);
      assert.equal(r.status, 403);
      assert.ok(!r.body.includes('Duett'), 'not even its name');
    }
    may = true;
    fs.rmSync(s.file);
    assert.equal((await get(`${s.base}${at}file`)).status, 404);
    assert.match((await get(s.base + at)).body.toString(), /no longer on your computer/);
  } finally {
    await s.cleanup();
  }
});

test('save link: a removed device loses its links and its downloads at once; other devices keep theirs', async () => {
  const s = await setup({ bytes: Buffer.alloc(40e6, 7) });
  try {
    const mine = s.link().path;
    const other = s.link({ deviceId: 'tablet', deviceName: 'iPad' }).path;
    const d = await start(`${s.base}${mine}file`);
    const e = await start(`${s.base}${other}file`);
    s.saves.forgetDevice('phone');
    d.all();
    e.all();
    await waitUntil(() => d.state !== 'running' && e.state !== 'running');
    assert.equal(d.state, 'cut');
    assert.ok(d.got < 40e6);
    assert.deepEqual([e.state, e.got], ['done', 40e6]);
    assert.equal((await get(`${s.base}${mine}file`)).status, 404);
    assert.equal((await get(`${s.base}${other}file`, { method: 'HEAD' })).status, 200);
  } finally {
    await s.cleanup();
  }
});

test('save link: a file that changes while it is sent is cut off, so no mixed file is kept as if it were whole', async () => {
  const s = await setup({ bytes: Buffer.alloc(40e6, 7) });
  try {
    const d = await start(`${s.base}${s.link().path}file`);
    const later = new Date(Date.now() + 5000);
    const fd = fs.openSync(s.file, 'r+');
    fs.writeSync(fd, Buffer.alloc(1000, 9), 0, 1000, 30e6);
    fs.closeSync(fd);
    fs.utimesSync(s.file, later, later);
    d.all();
    await waitUntil(() => d.state !== 'running');
    assert.equal(d.state, 'cut');
    assert.ok(d.got < 40e6);
    await waitUntil(() => s.logs.some((l) => /changed on this computer/.test(l)));
  } finally {
    await s.cleanup();
  }
});

test('save link: a browser that leaves before its download starts leaves nothing behind', async () => {
  const s = await setup();
  try {
    // A slow drive: the person taps again, and the browser drops its first request.
    const slow = s.link({ allowed: () => sleep(80).then(() => true) }).path;
    for (let i = 0; i < MAX_RUNNING + 2; i++) {
      const req = http.get(`${s.base}${slow}file`, { agent: false });
      req.on('error', () => {});
      setTimeout(() => req.destroy(), 20);
    }
    await sleep(250);
    assert.equal((await get(`${s.base}${s.link().path}file`)).status, 200, 'not "too many downloads at once"');
    s.clock.at += USED_MS + 1;
    assert.equal((await get(`${s.base}${slow}file`)).status, 404, 'and the link ends as any other');
  } finally {
    await s.cleanup();
  }
});

test('save link: one that ends while it is being looked at sends nothing', async () => {
  const s = await setup();
  try {
    for (const end of [() => s.saves.forgetDevice('phone'), () => { for (let i = 0; i < MAX_LINKS; i++) s.link(); }]) {
      let answer;
      const asked = new Promise((r) => (answer = r));
      const at = s.link({ allowed: () => asked }).path;
      const got = get(`${s.base}${at}file`).then((r) => r.status, () => 'cut');
      await sleep(50);
      end();
      answer(true);
      assert.equal(await got, 'cut');
    }
  } finally {
    await s.cleanup();
  }
});

test('save link: one device has a few downloads at once, not any number', async () => {
  const s = await setup({ bytes: Buffer.alloc(40e6, 7) });
  try {
    const running = [];
    for (let i = 0; i < MAX_RUNNING; i++) running.push(await start(`${s.base}${s.link().path}file`));
    const more = await get(`${s.base}${s.link().path}file`);
    assert.deepEqual([more.status, more.headers['retry-after']], [429, '10']);
    running[0].res.destroy();
    await sleep(100);
    assert.equal((await get(`${s.base}${s.link().path}file`, { headers: { range: 'bytes=0-9' } })).status, 206);
    for (const d of running) d.res.destroy();
  } finally {
    await s.cleanup();
  }
});
