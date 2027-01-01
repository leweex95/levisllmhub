// Detached so the inactivity deadline survives the originating CLI.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireAttemptLock } from './attempt-lock.js';
import { resolveSession } from './session-lifecycle.js';
import { readConversationDom } from './conversation-dom.js';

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

async function run(sessionsPath, port) {
  if (process.env.TEXTGENHUB_IDLE_CLOSE_ENABLED !== '1' || !/^\d+$/.test(port)) return;
  const lockPath = sessionsPath + '.' + port + '.lock';
  const timeout = idleTimeoutMs();
  while (true) {
    const remaining = remainingIdleMs(readPlain(lockPath + '.activity.json'), Date.now(), timeout);
    if (remaining === null) return;
    if (remaining > 0) {
      await new Promise(resolve => setTimeout(resolve, remaining));
      continue;
    }
    let lock, browser;
    try {
      lock = acquireAttemptLock(lockPath, { idleMaintenance: true });
      const again = remainingIdleMs(readPlain(lockPath + '.activity.json'), Date.now(), timeout);
      if (again === null) return;
      if (again > 0) continue;
      const registry = readPlain(sessionsPath);
      const all = [...registry.sessions, ...(registry.metadata?.retiredSessions || []).map(r => r.session)];
      const matches = all.filter(s => s.debugPort === Number(port));
      if (matches.length !== 1) return;
      const session = resolveSession(registry, null, matches[0].id);
      if (session.provider && session.provider !== 'chatgpt') return;
      if (!noUncertainRecovery(sessionsPath, session)) return;
      const { connectToExistingChrome } = await import('./index.js');
      ({ browser } = await connectToExistingChrome({ browserURL: 'http://127.0.0.1:' + port, deferPage: true }));
      const diagnostic = await browser.newPage();
      try {
        await diagnostic.goto('chrome://version/', { waitUntil: 'domcontentloaded', timeout: 10000 });
        const profile = await diagnostic.$eval('#profile_path', e => e.textContent.trim());
        const normalize = p => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
        if (normalize(path.dirname(profile)) !== normalize(session.userDataDir)) return;
      } finally { await diagnostic.close().catch(() => {}); }
      for (const page of await browser.pages()) {
        const url = new URL(page.url());
        if (url.protocol !== 'https:' || url.hostname !== 'chatgpt.com') return;
        // Preserve a focused window or unsent draft, including manual activity.
        if (await page.evaluate(() => document.hasFocus() ||
            !!document.querySelector('[contenteditable="true"]:not(:empty),textarea:not(:placeholder-shown)'))) return;
        const snapshot = await page.evaluate(readConversationDom);
        if (snapshot.generating || (url.pathname.startsWith('/c/') &&
            !snapshot.turns?.at(-1)?.finished)) return;
      }
      // Registry writers and inference use the same session lock.
      if (remainingIdleMs(readPlain(lockPath + '.activity.json'), Date.now(), timeout) !== 0 ||
          resolveSession(readPlain(sessionsPath), null, session.id).debugPort !== Number(port) ||
          !noUncertainRecovery(sessionsPath, session)) return;
      await browser.close();
      browser = null;
      return;
    } catch { return; }
    finally {
      if (browser) await browser.disconnect().catch(() => {});
      lock?.releaseIfSafe();
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv[2], process.argv[3]).catch(() => {});
}
