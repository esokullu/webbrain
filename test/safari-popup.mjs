import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { captureVisibleText } from '../src/safari/ask.js';

test('Ask popover only includes approved page context and can stop a slow reply', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'webbrain-safari-popup-'));
  const sourceDir = fileURLToPath(new URL('../src/safari/', import.meta.url));
  const sample = '<!doctype html><main>The answer is blue.<p style="display:none">Hidden string</p><textarea>Private input</textarea><div contenteditable="true">Private draft</div></main>';
  const server = createServer(async (req, res) => {
    if (req.url === '/sample') {
      return res.writeHead(200, { 'Content-Type': 'text/html' }).end(sample);
    }
    const file = new URL(req.url, 'http://localhost').pathname.slice(1);
    if (!/^(?:popup\.(?:html|css|js)|ask\.js)$/.test(file)) return res.writeHead(404).end();
    const types = { html: 'text/html', js: 'text/javascript', css: 'text/css' };
    res.writeHead(200, { 'Content-Type': types[file.split('.').at(-1)] }).end(await readFile(path.join(sourceDir, file)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let context;
  try {
    context = await chromium.launchPersistentContext(dir, {
      executablePath: process.env.WEBBRAIN_CHROMIUM_PATH || undefined,
      headless: true,
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const fixture = await context.newPage();
    await fixture.goto(`${base}/sample`);
    const text = await fixture.evaluate(
      ([fn, url]) => (0, eval)(`(${fn})`)(url, 12000), [String(captureVisibleText), fixture.url()],
    );
    assert.equal(text, 'The answer is blue.');
    assert.equal(await fixture.evaluate(
      ([fn, url]) => (0, eval)(`(${fn})`)(url, 12000), [String(captureVisibleText), `${base}/old-page`],
    ), null);

    const popup = await context.newPage();
    const requests = [];
    await popup.exposeFunction('recordProviderRequest', request => requests.push(request));
    await popup.addInitScript(({ text, url }) => {
      let calls = 0;
      globalThis.browser = {
        storage: { local: { get: async () => ({}), set: async () => {} } },
        permissions: { request: async () => true },
        tabs: { query: async () => [{ id: 1, url }] },
        scripting: { executeScript: async () => [{ result: text }] },
      };
      globalThis.fetch = async (url, options) => {
        await globalThis.recordProviderRequest({ url, data: JSON.parse(options.body) });
        if (++calls === 3) return new Promise((_, reject) => {
          if (options.signal.aborted) return reject(options.signal.reason);
          options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        });
        return Response.json({ choices: [{ message: { content: '<b>Verified answer</b>' } }] });
      };
    }, { text, url: fixture.url() });
    await popup.goto(`${base}/popup.html`);
    await popup.getByLabel('Model ID').fill('fixture-model');
    await popup.getByLabel('Question').fill('What color is it?');
    await popup.getByRole('button', { name: 'Ask' }).click();
    const result = popup.getByRole('region', { name: 'Answer' });
    await result.waitFor();
    assert.equal(await result.textContent(), '<b>Verified answer</b>');
    assert.equal(await result.locator('b').count(), 0);
    assert.equal(requests[0].data.messages.length, 2);

    await popup.getByLabel('Include text from the current page').check();
    await popup.getByRole('button', { name: 'Ask' }).click();
    await result.waitFor();
    assert.match(requests[1].data.messages[1].content, /The answer is blue\./);
    assert.doesNotMatch(requests[1].data.messages[1].content, /Private input|Private draft|Hidden string/);

    await popup.getByRole('button', { name: 'Ask' }).click();
    await popup.getByRole('status').getByText('Waiting for the model…').waitFor();
    await popup.getByRole('button', { name: 'Stop' }).click();
    await popup.getByRole('status').getByText('Stopped.').waitFor();
    assert.equal(await result.isVisible(), false);
  } finally {
    await context?.close();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
