import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import https from 'node:https';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';
import { acquireAttemptLock } from '../src/textgenhub/webui/chatgpt/lib/attempt-lock.js';
import { browserReceiptPath, browserIdentity, recordManagedBrowser } from '../src/textgenhub/webui/chatgpt/lib/managed-browser-identity.js';
import { runIdleWorker } from '../src/textgenhub/webui/chatgpt/lib/idle-browser-worker.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const fixture = fileURLToPath(new URL('./fixtures/idle-worker-child.mjs', import.meta.url));

describe('idle browser lifecycle with Chromium', function () {
  this.timeout(90000);
  let directory, sessions, browser, page, port, endpoint, lockPath, server;
  async function unfocus() {
    await page.evaluate(() => Object.defineProperty(document, 'hasFocus', { value: () => false, configurable: true }));
  }
  async function connect() { return puppeteer.connect({ browserWSEndpoint: endpoint }); }
  function options(extra = {}) {
    return { connect, allowed: url => url.protocol === 'data:', timeout: 200,
      sleep: delay, ...extra };
  }
  beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tgh-idle-'));
    const profile = path.join(directory, 'profile');
    server = https.createServer({
      key: fs.readFileSync(new URL('./fixtures/idle-test-key.pem', import.meta.url)),
      cert: fs.readFileSync(new URL('./fixtures/idle-test-cert.pem', import.meta.url))
    }, (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end('<main><button id="click">Test</button></main>');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    browser = await puppeteer.launch({ headless: true, userDataDir: profile,
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--no-proxy-server', '--ignore-certificate-errors',
        '--host-resolver-rules=MAP chatgpt.com 127.0.0.1:' + server.address().port] });
    endpoint = browser.wsEndpoint();
    port = new URL(endpoint).port;
    sessions = path.join(directory, 'sessions.json');
    fs.writeFileSync(sessions, JSON.stringify({ sessions: [
      { id: 'test', index: 0, debugPort: Number(port), userDataDir: profile, provider: 'chatgpt' }
    ] }));
    page = (await browser.pages())[0] || await browser.newPage();
    await page.goto('data:text/html,<button id="click">Test</button><main></main>');
    await unfocus();
    assert.equal(await recordManagedBrowser(browser, profile, port, browser.process().pid, sessions), true);
    lockPath = sessions + '.' + port + '.lock';
    fs.writeFileSync(lockPath + '.activity.json', JSON.stringify({ schema_version: 1, observed_ms: Date.now() - 1000 }));
  });
  afterEach(async () => {
    if (browser) await browser.close().catch(() => {});
    if (server) await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  it('closes the verified browser after an observed idle interval', async () => {
    assert.equal(await runIdleWorker(sessions, port, options()), true);
    const deadline = Date.now() + 5000;
    while (browser.connected && Date.now() < deadline) await delay(25);
    assert.equal(browser.connected, false);
  });
  it('waits through generation, focus, drafts and trusted input', async () => {
    await page.evaluate(() => {
      document.querySelector('main').innerHTML = '<div data-is-streaming="true"></div>';
    });
    let polls = 0;
    const result = await runIdleWorker(sessions, port, options({ sleep: async () => {
      polls++;
      assert.equal(browser.connected, true);
      if (polls === 2) await page.evaluate(() => {
        document.querySelector('main').innerHTML = '<textarea>draft</textarea>';
        Object.defineProperty(document, 'hasFocus', { value: () => true, configurable: true });
      });
      if (polls === 4) {
        await page.evaluate(() => { document.querySelector('textarea').remove(); });
        await unfocus();
        await page.click('#click');
      }
      await delay(80);
    } }));
    assert.equal(result, true);
    assert.ok(polls >= 6);
  });
  it('refuses closure if browser identity changes during final verification', async () => {
    let calls = 0;
    const result = await runIdleWorker(sessions, port, options({ identify: async (...args) => {
      const identity = await browserIdentity(...args);
      return ++calls === 2 ? { ...identity, started_ms: identity.started_ms + 1 } : identity;
    } }));
    assert.equal(result, false);
    assert.equal(browser.connected, true);
    assert.equal(calls, 2);
  });
  it('refuses closure while another operation owns the session', async () => {
    let other;
    const result = await runIdleWorker(sessions, port, options({ sleep: async () => {
      other ||= acquireAttemptLock(lockPath, { idleMaintenance: true });
      await delay(220);
    } }));
    assert.equal(result, false);
    assert.equal(browser.connected, true);
    other.releaseIfSafe();
  });
  it('preserves uncertain recovery evidence', async () => {
    fs.writeFileSync(path.join(directory, 'pending.recovery'), '{}');
    assert.equal(await runIdleWorker(sessions, port, options()), false);
    assert.equal(browser.connected, true);
  });
  it('survives the originating process exiting', async () => {
    await page.goto('https://chatgpt.com/');
    await unfocus();
    const child = spawn(process.execPath, [fixture, sessions, port], {
      stdio: 'ignore', env: { ...process.env, TEXTGENHUB_IDLE_CLOSE_ENABLED: '1',
        TEXTGENHUB_IDLE_TIMEOUT_SECONDS: '1' }
    });
    await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', code => code === 0 ? resolve() : reject(new Error('parent failed')));
    });
    const deadline = Date.now() + 60000;
    while (browser.connected && Date.now() < deadline) await delay(100);
    assert.equal(browser.connected, false);
  });
});
