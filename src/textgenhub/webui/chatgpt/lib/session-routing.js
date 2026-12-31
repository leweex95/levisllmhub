import { acquireAttemptLock, reapIdleSessionLock } from './attempt-lock.js';

// Acquire before choosing a session. Only a new prompt may move to another
// profile. Bound conversations and destructive operations must keep affinity.
export async function acquireSessionLock(sessions, preferred, sessionsPath, {
  allowFallback=false, processInspector
}={}) {
  const first = sessions.find(s => s.index === preferred);
  if (!first) throw new Error('Configured session not found');
  const candidates = [first, ...(allowFallback ? sessions.filter(s => s !== first)
    .sort((a,b) => a.index-b.index) : [])];
  const tried = new Set();
  for (const session of candidates) {
    const port = session.debugPort || 9222;
    if (!Number.isInteger(port) || port < 1 || port > 65535 || tried.has(port)) continue;
    tried.add(port);
    const lockPath = sessionsPath + '.' + port + '.lock';
    try {
      let lock;
      try { lock = acquireAttemptLock(lockPath); }
      catch (error) {
        if (error.message !== 'Browser session is busy or has a stale lock' ||
            !await reapIdleSessionLock(lockPath, port, {processInspector})) throw error;
        lock = acquireAttemptLock(lockPath);
      }
      return {session, lock, rerouted: session.index !== preferred};
    } catch (error) {
      if (error.message !== 'Browser session is busy or has a stale lock') throw error;
    }
  }
  throw new Error('All eligible ChatGPT sessions are busy or have unrecoverable locks');
}
