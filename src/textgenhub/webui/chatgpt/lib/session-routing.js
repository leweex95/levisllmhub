import { acquireAttemptLockWhenAvailable, reapIdleSessionLock } from './attempt-lock.js';

// Acquire before choosing a session. Only a new prompt may move to another
// profile. Bound conversations and destructive operations must keep affinity.
export async function acquireSessionLock(sessions, preferred, sessionsPath, {
  allowFallback=false, processInspector
}={}) {
  const first = typeof preferred === 'object'
    ? sessions.find(session => session.id && session.id === preferred.id)
    : sessions.find(s => s.index === preferred);
  if (!first) throw new Error('Configured session not found');
  const candidates = [first, ...(allowFallback ? sessions.filter(s => s !== first &&
    (s.id ? s.id !== first.id : s.index !== first.index))
    .sort((a,b) => a.index-b.index) : [])];
  const tried = new Set();
  for (const session of candidates) {
    const port = session.debugPort || 9222;
    if (sessions.filter(s => (s.debugPort || 9222) === port).length !== 1) {
      if (session === first && !allowFallback) throw new Error('Session debug port ownership is ambiguous');
      continue;
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535 || tried.has(port)) continue;
    tried.add(port);
    const lockPath = sessionsPath + '.' + port + '.lock';
    try {
      let lock;
        try { lock = await acquireAttemptLockWhenAvailable(lockPath); }
      catch (error) {
        if (error.message !== 'Browser session is busy or has a stale lock' ||
            !await reapIdleSessionLock(lockPath, port, {processInspector})) throw error;
        lock = await acquireAttemptLockWhenAvailable(lockPath);
      }
      return {session, lock, rerouted: session.id && first.id
        ? session.id !== first.id : session.index !== first.index};
    } catch (error) {
      if (error.message !== 'Browser session is busy or has a stale lock') throw error;
    }
  }
  throw new Error('All eligible ChatGPT sessions are busy or have unrecoverable locks');
}
