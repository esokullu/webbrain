import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createOfflinePreview } from '../src/chrome/src/ui/dictation-preview.js';

test('both browsers use the same offline dictation code', async () => {
  for (const name of ['dictation', 'dictation-audio', 'dictation-preview']) {
    const source = browser => readFile(`src/${browser}/src/ui/${name}.js`, 'utf8');
    assert.equal(await source('chrome'), await source('firefox'));
  }
});

// Drive audio, worker latency and Stop independently, without wall-clock waits.
const target = { local: true, rate: 16000, url: 'http://127.0.0.1:8327/v1/audio/transcriptions' };
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(t) {
  const session = new AbortController();
  const requests = [], shown = [], recording = [];
  let now = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'fetch', (url, { signal, body }) => new Promise((resolve, reject) => {
    const file = body.get('file');
    requests.push({ url, signal, frames: (file.size - 44) / 3200, resolve });
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const preview = createOfflinePreview(target, session.signal, text => shown.push(text));
  t.after(() => session.abort());
  return {
    requests, shown, session,
    frames(n, level = 2000) {
      const frame = new Int16Array(1600).fill(level);
      for (let i = 0; i < n; ++i) {
        recording.push(frame);
        preview.send(frame);
      }
    },
    async advance(ms) {
      now += ms;
      t.mock.timers.tick(ms);
      await tick();
    },
    async reply(text, status = 200) {
      requests.at(-1).resolve(Response.json({ text }, { status }));
      await tick();
    },
    finish: () => preview.finish(recording),
  };
}

test('quiet input and short noises never generate a transcript request', t => {
  const f = fixture(t);
  f.frames(100, 20);
  f.frames(1);
  f.frames(80, 0);
  assert.equal(f.requests.length, 0);
});

test('pauses retain earlier phrases without repeating them on each revision', async t => {
  const f = fixture(t);
  f.frames(9);
  f.frames(4, 0);
  assert.equal(f.requests.length, 0);
  f.frames(1, 0);
  await f.reply('Merhaba.');
  f.frames(200, 0);
  assert.equal(f.requests.length, 1);
  f.frames(25);
  await f.reply('Bugün');
  f.frames(8);
  f.frames(5, 0);
  await f.reply('Bugün nasılsın?');
  assert.deepEqual(f.shown, ['Merhaba.', 'Merhaba. Bugün', 'Merhaba. Bugün nasılsın?']);
});

test('silence right after a periodic update keeps the phrase without another upload', async t => {
  const f = fixture(t);
  f.frames(25);
  await f.reply('İlk cümle.');
  f.frames(40, 0);
  f.frames(1);
  assert.equal(f.requests.length, 1);
  f.frames(10);
  f.frames(5, 0);
  assert.ok(f.requests.at(-1).frames < 25);
  await f.reply('İkinci cümle.');
  assert.equal(f.shown.at(-1), 'İlk cümle. İkinci cümle.');
});

test('a slow decode backs off, coalesces intermediate frames and never overlaps', async t => {
  const f = fixture(t);
  f.frames(25);
  f.frames(30);
  assert.equal(f.requests.length, 1);
  await f.advance(3000);
  await f.reply('first guess');
  f.frames(29);
  assert.equal(f.requests.length, 1, 'a three-second decode spaces requests by six seconds');
  f.frames(1);
  assert.deepEqual(f.requests.map(r => r.frames), [25, 85]);
  await f.reply('revised');
  assert.deepEqual(f.shown, ['first guess', 'revised']);
  f.frames(25);
  assert.equal(f.requests.at(-1).frames, 25);
  await f.reply('more');
  assert.equal(f.shown.at(-1), 'revised more');
});

test('continuous preview clips stay bounded while Stop transcribes the full two minutes', async t => {
  const f = fixture(t);
  for (let i = 0; i < 48; ++i) {
    f.frames(25);
    assert.equal(f.requests.at(-1).frames, (i % 4 + 1) * 25);
    await f.reply('phrase ' + i);
  }
  assert.equal(f.requests.length, 48);
  assert.equal(f.shown[4], 'phrase 3 phrase 4');
  const result = f.finish();
  assert.equal(f.requests.at(-1).frames, 1200);
  await f.reply('Complete');
  assert.equal(await result, 'Complete');
});

test('a stuck preview times out independently and leaves the final recording intact', async t => {
  const f = fixture(t);
  f.frames(25);
  await f.advance(8000);
  f.frames(100);
  assert.equal(f.requests.length, 1);
  assert.ok(f.requests[0].signal.aborted);
  const result = f.finish();
  assert.equal(f.requests[1].frames, 125);
  assert.equal(f.requests[1].signal.aborted, false);
  await f.reply('Complete');
  assert.equal(await result, 'Complete');
});

test('Stop bounds the wait for an unfinished preview and the number of busy retries', async t => {
  const f = fixture(t);
  f.frames(30);
  const result = assert.rejects(f.finish(), /HTTP 409/);
  await f.advance(1500);
  assert.ok(f.requests[0].signal.aborted);
  for (const delay of [150, 350, 700]) {
    await f.reply('busy', 409);
    await f.advance(delay);
  }
  await f.reply('busy', 409);
  await result;
  assert.deepEqual(f.requests.map(r => r.frames), [25, 30, 30, 30, 30]);
  assert.ok(f.requests.every(r => r.url === target.url));
  assert.deepEqual(f.shown, []);
});

test('cancellation during a busy retry prevents all further requests', async t => {
  const f = fixture(t);
  f.frames(3);
  const result = assert.rejects(f.finish(), { name: 'AbortError' });
  await f.reply('busy', 409);
  f.session.abort();
  await f.advance(1000);
  await result;
  assert.equal(f.requests.length, 1);
});
