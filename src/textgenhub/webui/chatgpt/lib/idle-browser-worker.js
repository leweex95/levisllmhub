// Detached so the inactivity deadline survives the originating CLI.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireAttemptLock } from './attempt-lock.js';
import { resolveSession } from './session-lifecycle.js';
import { readConversationDom } from './conversation-dom.js';
import { browserReceiptPath, browserIdentity, browserProcessIdentity, sameBrowser } from './managed-browser-identity.js';

export function idleTimeoutMs(env = process.env) {
  const seconds = Number(env.TEXTGENHUB_IDLE_TIMEOUT_SECONDS ?? 600);
  return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 86400
    ? seconds * 1000 : 600000;
}

export function remainingIdleMs(activity, now, timeout) {
  if (activity?.schema_version !== 1 || !Number.isSafeInteger(activity.observed_ms) ||
      activity.observed_ms > now || activity.observed_ms <= 0) return null;
  return Math.max(0, timeout - (now - activity.observed_ms));
}

function readPlain(file) {
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 16 * 1024 * 1024)
    throw new Error('Unverifiable state');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function noUncertainRecovery(sessionsPath, session) {
  const dir = path.dirname(sessionsPath);
  const names = fs.readdirSync(dir);
  if (names.some(n => n.endsWith('.recovery') || n.includes('.cleanup.') || n.includes('.abandoned-journal.') ||
      (n.startsWith(path.basename(sessionsPath) + '.lifecycle.') && n.endsWith('.json') &&
       !['committed', 'abandoned', 'candidate_failed'].includes(readPlain(path.join(dir, n)).state))))
    return false;
  for (const file of [
    process.env.TEXTGENHUB_CONVERSATIONS || path.join(dir, 'conversations.json'),
    process.env.TEXTGENHUB_GEMINI_CONVERSATIONS || path.join(dir, 'gemini-conversations.json')
  ]) {
    if (!fs.existsSync(file)) continue;
    const registry = readPlain(file);
    if (!registry.conversations || typeof registry.conversations !== 'object') return false;
    for (const tab of Object.values(registry.managedTabs || {})) {
      if (!tab || ((!tab.sessionId && tab.session === session.index) ||
          (tab.sessionId === session.id && !['completed', 'complete', 'failed'].includes(tab.state || tab.status))))
        return false;
    }
    for (const conversation of Object.values(registry.conversations)) {
      if (!conversation || (!conversation.sessionId && conversation.session === session.index)) return false;
      if (conversation.sessionId !== session.id) continue;
      if (!conversation.requests || typeof conversation.requests !== 'object') return false;
      if (Object.values(conversation.requests).some(r =>
        !['completed', 'complete', 'failed'].includes(r?.state || r?.status))) return false;
    }
  }
  return true;
}

// A worker must observe a complete idle interval itself. Navigation, new tabs,
 // focus, drafts and trusted input all reset that interval.
export function observePageActivity(readDom) {
  let state = window.__textgenhubIdleObservation;
  if (!state) {
    state = window.__textgenhubIdleObservation = { token: Math.random(), count: 0 };
    for (const name of ['keydown', 'pointerdown', 'input', 'scroll', 'touchstart', 'focus'])
      window.addEventListener(name, event => { if (event.isTrusted) state.count++; }, true);
  }
  const draft = [...document.querySelectorAll('[contenteditable="true"],textarea,input')]
    .some(e => (e.value || e.innerText || '').trim().length > 0);
  return { token: state.token, count: state.count, busy: document.hasFocus() || draft || readDom.generating };
}

// Evaluate the DOM and observer together in the page, without navigating it.
async function observeBrowser(browser, allowed) {
  const pages = await browser.pages();
  if (!pages.length) throw new Error('Browser pages unavailable');
  const observations = [];
  for (const page of pages) {
    const url = new URL(page.url());
    if (!allowed(url)) throw new Error('Unmanaged browser tab');
    const snapshot = await page.evaluate(readConversationDom);
    const activity = await page.evaluate(observePageActivity, snapshot);
    if (snapshot.problem || snapshot.generating ||
        (url.pathname.startsWith('/c/') && !snapshot.turns?.at(-1)?.finished)) activity.busy = true;
    observations.push({ url: page.url(), ...activity });
  }
  return observations;
}

export async function runIdleWorker(sessionsPath, port, {
  connect = async () => {
    const { connectToExistingChrome } = await import('./index.js');
    return (await connectToExistingChrome({ browserURL: 'http://127.0.0.1:' + port, deferPage: true })).browser;
  },
  identify = browserIdentity, processIdentity = browserProcessIdentity,
  observe = observeBrowser, acquire = acquireAttemptLock,
  now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  allowed = url => url.origin === 'https://chatgpt.com',
  timeout = idleTimeoutMs(),
} = {}) {
  if (!/^\d+$/.test(port) || !path.isAbsolute(sessionsPath)) return false;
  const lockPath = sessionsPath + '.' + port + '.lock';
  const activityPath = lockPath + '.activity.json';
  let browser, lock;
  try {
    const activity = readPlain(activityPath);
    if (remainingIdleMs(activity, now(), timeout) === null) return false;
    const receipt = readPlain(browserReceiptPath(sessionsPath, port));
    const registry = readPlain(sessionsPath);
    const all = [...registry.sessions, ...(registry.metadata?.retiredSessions || []).map(r => r.session)];
    const matches = all.filter(s => s.debugPort === Number(port));
    if (matches.length !== 1) return false;
    const session = resolveSession(registry, null, matches[0].id);
    if (session.provider && session.provider !== 'chatgpt') return false;
    if (!noUncertainRecovery(sessionsPath, session)) return false;
    // Do not open a diagnostic tab while another operation owns the session.
    lock = acquire(lockPath, { idleMaintenance: true });
    browser = await connect();
    if (!sameBrowser(receipt, await identify(browser, session.userDataDir))) return false;
    lock.releaseIfSafe(); lock = null;
    let last = now(), previous = null;
    while (true) {
      const currentActivity = readPlain(activityPath);
      if (JSON.stringify(currentActivity) !== JSON.stringify(activity) ||
          remainingIdleMs(currentActivity, now(), timeout) === null) return false;
      const observations = await observe(browser, allowed);
      const signature = JSON.stringify(observations);
      if (observations.some(o => o.busy) || signature !== previous) last = now();
      previous = signature;
      if (now() - last >= timeout && remainingIdleMs(currentActivity, now(), timeout) === 0) break;
      await sleep(Math.min(1000, timeout));
    }
    lock = acquire(lockPath, { idleMaintenance: true });
    const finalActivity = readPlain(activityPath);
    const finalSession = resolveSession(readPlain(sessionsPath), null, session.id);
    if (JSON.stringify(finalActivity) !== JSON.stringify(activity) ||
        remainingIdleMs(finalActivity, now(), timeout) !== 0 ||
        finalSession.debugPort !== Number(port) || finalSession.userDataDir !== session.userDataDir ||
        !noUncertainRecovery(sessionsPath, finalSession) ||
        !sameBrowser(receipt, readPlain(browserReceiptPath(sessionsPath, port))) ||
        !sameBrowser(receipt, await identify(browser, finalSession.userDataDir, { diagnostic: false }))) return false;
    const finalObservation = await observe(browser, allowed);
    if (JSON.stringify(finalObservation) !== previous || finalObservation.some(o => o.busy) ||
        !sameBrowser(receipt, await processIdentity(browser), false)) return false;
    await browser.close();
    browser = null;
    return true;
  } catch { return false; }
  finally {
    if (browser) await browser.disconnect().catch(() => {});
    lock?.releaseIfSafe();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.TEXTGENHUB_IDLE_CLOSE_ENABLED === '1')
    runIdleWorker(process.argv[2], process.argv[3]).catch(() => {});
}
