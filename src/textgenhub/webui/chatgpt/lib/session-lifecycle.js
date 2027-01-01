import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  acquireAttemptLock,
  acquireAttemptLockWhenAvailable,
  inspectAttemptLock,
  reconcileAttemptLock,
  storageOperationLockPath,
} from './attempt-lock.js';

const RETENTION_DAYS = 7;

function assertNoLinks(target) {
  const absolute = path.resolve(target);
  const parsed = path.parse(absolute);
  let current = parsed.root;
  for (const component of absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try {
      const info = fs.lstatSync(current);
      if (info.isSymbolicLink() || (info.attributes & 0x400))
        throw new Error('Unsafe path contains a symlink or junction');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
  }
}

function defaultConversationFiles(sessionsPath) {
  const directory = path.dirname(sessionsPath);
  return [
    { provider: 'chatgpt', path: process.env.TEXTGENHUB_CONVERSATIONS || path.join(directory, 'conversations.json') },
    { provider: 'gemini', path: process.env.TEXTGENHUB_GEMINI_CONVERSATIONS || path.join(directory, 'gemini-conversations.json') },
  ];
}

function readJson(file, fallback) {
  assertNoLinks(file);
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('Unsafe registry file');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error('Session registry or conversation registry is invalid');
  }
}

function atomicJson(file, value, afterTempSync = () => {}) {
  const directory = path.dirname(file);
  assertNoLinks(directory);
  assertNoLinks(file);
  const parent = fs.lstatSync(directory);
  if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error('Unsafe registry directory');
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
      fs.fsyncSync(fd);
      afterTempSync();
    } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
    // Windows does not support opening directories for fsync through Node.
    if (process.platform !== 'win32') {
      const dirFd = fs.openSync(directory, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    }
  } finally {
    if (fd !== undefined) {
      try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
}

function writeJournal(file, record, afterTempSync = () => {}) {
  record.updatedAt = new Date().toISOString();
  atomicJson(file, record, afterTempSync);
}

async function acquireRecoverableLock(file, timeout = 120000) {
  const directory = path.dirname(file);
  assertNoLinks(directory);
  fs.mkdirSync(directory, { recursive: true });
  const directoryInfo = fs.lstatSync(directory);
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink())
    throw new Error('Unsafe session state directory');
  const deadline = Date.now() + timeout;
  while (true) {
    try {
      return await acquireAttemptLockWhenAvailable(file, {
        timeout: Math.max(100, deadline - Date.now()),
      });
    } catch (error) {
      if (error.code === 'TEXTGENHUB_STORAGE_MAINTENANCE') throw error;
      if (error.message !== 'Browser session is busy or has a stale lock' ||
          !fs.existsSync(file)) throw error;
      const evidence = inspectAttemptLock(file);
      if (!evidence.recovery_permitted) throw new Error('Session lifecycle is blocked by an active or unresolved lock');
      try { reconcileAttemptLock(file); } catch {
        throw new Error('Session lifecycle is blocked by an unrecoverable lock');
      }
      if (Date.now() >= deadline) throw new Error('Session lifecycle lock timed out');
    }
  }
}

function validateRegistry(data) {
  if (!data || !Array.isArray(data.sessions)) throw new Error('Session registry is invalid');
  if (data.metadata !== undefined &&
      (!data.metadata || typeof data.metadata !== 'object' || Array.isArray(data.metadata))) {
    throw new Error('Session registry metadata is ambiguous');
  }
  const metadata = data.metadata || {};
  for (const key of ['retiredSessions']) {
    if (metadata[key] !== undefined && !Array.isArray(metadata[key])) {
      throw new Error('Session retirement metadata is ambiguous');
    }
  }
  for (const key of ['retiredSessionAliases', 'legacyScopeSessionAliases']) {
    if (metadata[key] !== undefined &&
        (!metadata[key] || typeof metadata[key] !== 'object' || Array.isArray(metadata[key]))) {
      throw new Error('Session alias metadata is ambiguous');
    }
  }
  const indexes = new Set();
  const ports = new Set();
  const profiles = new Set();
  const ids = new Set();
  for (const session of data.sessions) {
    if (!session || !(session.index === null || session.index === undefined) &&
        (!Number.isSafeInteger(session.index) || session.index < 0) ||
        !Number.isInteger(session.debugPort) || session.debugPort < 1 ||
        session.debugPort > 65535 || typeof session.userDataDir !== 'string' ||
        !session.userDataDir || typeof session.id !== 'string' || !session.id) {
      throw new Error('Session registry is ambiguous');
    }
    const resolved = path.resolve(session.userDataDir);
    const profile = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if ((session.index != null && indexes.has(session.index)) || ports.has(session.debugPort) || profiles.has(profile) ||
        ids.has(session.id)) {
      throw new Error('Session registry is ambiguous');
    }
    if (session.index != null) indexes.add(session.index);
    ports.add(session.debugPort);
    profiles.add(profile);
    ids.add(session.id);
  }
  for (const record of metadata.retiredSessions || []) {
    const session = record?.session;
    if (!record || typeof record !== 'object' || !session ||
        !(session.index === null || session.index === undefined) &&
        (!Number.isSafeInteger(session.index) || session.index < 0) ||
        !Number.isInteger(session.debugPort) || session.debugPort < 1 ||
        session.debugPort > 65535 || typeof session.userDataDir !== 'string' ||
        !session.userDataDir || typeof session.id !== 'string' || !session.id) {
      throw new Error('Session retirement metadata is ambiguous');
    }
    const resolved = path.resolve(session.userDataDir);
    const profile = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (ports.has(session.debugPort) || profiles.has(profile) || ids.has(session.id)) {
      throw new Error('Session retirement metadata is ambiguous');
    }
    ports.add(session.debugPort);
    profiles.add(profile);
    ids.add(session.id);
  }
}

function conversationAliases(files, oldIndex, oldId, afterWrite = () => {}) {
  const aliases = [];
  for (const file of files) {
    const registry = readJson(file.path, { conversations: {} });
    if (!registry || !registry.conversations || typeof registry.conversations !== 'object' ||
        Array.isArray(registry.conversations)) {
      throw new Error('Conversation registry is invalid');
    }
    let changed = false;
    for (const [handle, conversation] of Object.entries(registry.conversations)) {
      if (conversation && conversation.session === oldIndex &&
          (!conversation.sessionId || conversation.sessionId === oldId)) {
        aliases.push(`${file.provider}:${handle}`);
        if (!conversation.sessionId) {
          conversation.sessionId = oldId;
          changed = true;
        }
      }
    }
    for (const tab of Object.values(registry.managedTabs || {})) {
      if (tab && tab.session === oldIndex && !tab.sessionId) {
        tab.sessionId = oldId;
        changed = true;
      }
    }
    if (changed) {
      atomicJson(file.path, registry, () => afterWrite('conversation:' + file.provider + ':temp'));
      afterWrite('conversation:' + file.provider);
    }
  }
  return aliases;
}

export function resolveSession(data, index, sessionId = null) {
  const active = Array.isArray(data?.sessions) ? data.sessions : [];
  const retired = Array.isArray(data?.metadata?.retiredSessions)
    ? data.metadata.retiredSessions.map(record => record?.session).filter(Boolean) : [];
  let matches;
  if (sessionId !== null && sessionId !== undefined) {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('Session identity is invalid');
    matches = [...active, ...retired].filter(session => session.id === sessionId);
  } else {
    matches = active.filter(session => session.index === index);
  }
  if (matches.length !== 1) throw new Error('Session identity is missing or ambiguous');
  const session = matches[0];
  if (!Number.isInteger(session.debugPort) || session.debugPort < 1 || session.debugPort > 65535 ||
      typeof session.userDataDir !== 'string' || !session.userDataDir) {
    throw new Error('Session not found or missing browser configuration; run textgenhub sessions list');
  }
  // A debug endpoint is shared by every record with that port. Never attach
  // when its ownership is ambiguous, including retired records.
  if ([...active, ...retired].filter(item => item.debugPort === session.debugPort).length !== 1)
    throw new Error('Session debug port ownership is ambiguous');
  return session;
}

function assertCandidate(candidate, index, reservedSessions) {
  if (!candidate || candidate.index !== index || !Number.isInteger(candidate.debugPort) ||
      candidate.debugPort < 1 || candidate.debugPort > 65535 ||
      typeof candidate.id !== 'string' || !candidate.id ||
      typeof candidate.userDataDir !== 'string' || !candidate.userDataDir) {
    throw new Error('Candidate session is invalid');
  }
  const profile = path.resolve(candidate.userDataDir);
  for (const session of reservedSessions) {
    if (!session) continue;
    const sameProfile = session.userDataDir &&
      (process.platform === 'win32'
        ? path.resolve(session.userDataDir).toLowerCase() === profile.toLowerCase()
        : path.resolve(session.userDataDir) === profile);
    if (session.id === candidate.id || session.debugPort === candidate.debugPort ||
        sameProfile) {
      throw new Error('Candidate session conflicts with a registered or retired session');
    }
  }
}

function retentionEligibleAt() {
  const configured = Number(process.env.TEXTGENHUB_STORAGE_RETENTION_DAYS);
  const days = Number.isSafeInteger(configured) && configured >= 1 ? configured : RETENTION_DAYS;
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

// Recovery uses the session registry replacement as the commit point. Conversation
// pins written before it remain valid against the previous active session.
async function recoverLockedLifecycle(sessionsPath, afterWrite = () => {}) {
  const directory = path.dirname(sessionsPath);
  const prefix = path.basename(sessionsPath) + '.lifecycle.';
  const names = fs.readdirSync(directory)
    .filter(name => name.startsWith(prefix) && name.endsWith('.json')).sort();
  const registryLock = await acquireRecoverableLock(`${sessionsPath}.registry-write.lock`);
  try {
    for (const name of names) {
      const file = path.join(directory, name);
      const journal = readJson(file, null);
      // Historical v1 journals are evidence only. Never infer their state.
      if (journal?.schema_version === 1) continue;
      if (journal?.schema_version !== 2) throw new Error('Session lifecycle journal is ambiguous');
      if (['committed', 'abandoned', 'candidate_failed'].includes(journal.state)) continue;
      if (!['candidate_created', 'candidate_authenticated', 'commit_prepared',
        'registration_committed'].includes(journal.state) ||
        journal.operation !== 'session_reinitialization' ||
        typeof journal.transaction_id !== 'string' ||
        name !== prefix + journal.transaction_id + '.json' ||
        !Number.isSafeInteger(journal.target_index) || journal.target_index < 0 ||
        typeof journal.candidate_session_id !== 'string' || !journal.candidate_session_id ||
        !(journal.previous_session_id === null || typeof journal.previous_session_id === 'string')) {
        throw new Error('Session lifecycle journal is ambiguous');
      }
      const current = readJson(sessionsPath, { sessions: [], metadata: {} });
      validateRegistry(current);
      const activeId = current.sessions.find(session => session.index === journal.target_index)?.id ?? null;
      if (activeId === journal.candidate_session_id) {
        const retired = (current.metadata?.retiredSessions || [])
          .filter(item => item.retirementJournalId === journal.transaction_id);
        if (journal.previous_session_id !== null) {
          if (retired.length !== 1 || retired[0].session.id !== journal.previous_session_id ||
              !['pending', 'committed'].includes(retired[0].retirementJournalState))
            throw new Error('Session lifecycle retirement is ambiguous');
          if (retired[0].retirementJournalState === 'pending') {
            retired[0].retirementJournalState = 'committed';
            current.metadata.last_updated = new Date().toISOString();
            atomicJson(sessionsPath, current, () => afterWrite('recovery:sessions:temp'));
            afterWrite('recovery:sessions');
          }
        } else if (retired.length) {
          throw new Error('Unexpected session lifecycle retirement');
        }
        journal.state = 'committed';
      } else if (activeId === journal.previous_session_id) {
        journal.state = 'abandoned';
      } else {
        throw new Error('Session lifecycle recovery requires operator review');
      }
      writeJournal(file, journal, () => afterWrite('recovery:journal:temp'));
      afterWrite('recovery:journal');
    }
  } finally { registryLock.releaseIfSafe(); }
}

export async function recoverSessionLifecycle(sessionsPath, { afterDurableWrite = () => {} } = {}) {
  const lock = await acquireRecoverableLock(`${sessionsPath}.lifecycle.lock`);
  try { await recoverLockedLifecycle(sessionsPath, afterDurableWrite); }
  finally { lock.releaseIfSafe(); }
}

/** Candidate authentication and registry replacement form one fail-closed transaction. */
export async function initializeSession({
  sessionsPath,
  requestedIndex = null,
  ensureRegistry,
  createCandidate,
  authenticate,
  afterDurableWrite = () => {},
}) {
  const lifecycleLock = await acquireRecoverableLock(`${sessionsPath}.lifecycle.lock`);
  let oldLock;
  let candidateLock;
  let browser;
  let owned = false;
  let journalPath;
  let journal;
  let retirementTrackingIncomplete = false;
  try {
    await recoverLockedLifecycle(sessionsPath, afterDurableWrite);
    const initialRegistryLock = await acquireRecoverableLock(`${sessionsPath}.registry-write.lock`);
    let initial;
    try {
      if (ensureRegistry) await ensureRegistry();
      initial = readJson(sessionsPath, { sessions: [], metadata: {} });
    } finally { initialRegistryLock.releaseIfSafe(); }
    initial.sessions ??= [];
    initial.metadata ??= {};
    validateRegistry(initial);
    let index = requestedIndex;
    if (index !== null && (!Number.isSafeInteger(index) || index < 0))
      throw new Error('Session index must be a nonnegative integer');
    if (index === null) {
      const used = new Set(initial.sessions.map(session => session.index));
      index = 0;
      while (used.has(index)) index++;
    }
    const previous = initial.sessions.find(session => session.index === index) || null;
    if (previous) {
      oldLock = await acquireRecoverableLock(`${sessionsPath}.${previous.debugPort}.lock`, 1000);
    }

    const reservedSessions = [
      ...initial.sessions,
      ...(Array.isArray(initial.metadata.retiredSessions)
        ? initial.metadata.retiredSessions.map(item => item?.session).filter(Boolean) : []),
    ];
    const created = await createCandidate(index, reservedSessions);
    const candidate = created?.session || created;
    const launchCandidate = created?.launch || candidate?.launch;
    assertCandidate(candidate, index, reservedSessions);
    if (typeof launchCandidate !== 'function') throw new Error('Candidate session is invalid');

    const transactionId = randomUUID();
    journalPath = `${sessionsPath}.lifecycle.${transactionId}.json`;
    journal = {
      schema_version: 2,
      transaction_id: transactionId,
      operation: 'session_reinitialization',
      state: 'candidate_created',
      target_index: index,
      previous_session_id: previous?.id || null,
      previous_profile: previous?.userDataDir || null,
      previous_debug_port: previous?.debugPort || null,
      candidate_session_id: candidate.id,
      candidate_profile: candidate.userDataDir,
      candidate_debug_port: candidate.debugPort,
      created_at: new Date().toISOString(),
    };
    writeJournal(journalPath, journal, () => afterDurableWrite('journal:created:temp'));
    afterDurableWrite('journal:created');

    candidateLock = await acquireRecoverableLock(`${sessionsPath}.${candidate.debugPort}.lock`, 1000);
    const launched = await launchCandidate();
    browser = launched.browser;
    owned = launched.owned || false;
    await authenticate(launched.page);
    candidate.loginStatus = 'logged_in';
    candidate.lastUsed = new Date().toISOString();
    journal.state = 'candidate_authenticated';
    writeJournal(journalPath, journal, () => afterDurableWrite('journal:authenticated:temp'));
    afterDurableWrite('journal:authenticated');

    const registryLock = await acquireRecoverableLock(`${sessionsPath}.registry-write.lock`);
    const conversationLocks = [];
    try {
      const conversationFiles = defaultConversationFiles(sessionsPath)
        .sort((a, b) => a.path.localeCompare(b.path));
      for (const file of conversationFiles) {
        conversationLocks.push(await acquireRecoverableLock(`${file.path}.lock`));
      }

      const current = readJson(sessionsPath, { sessions: [], metadata: {} });
      current.sessions ??= [];
      current.metadata ??= {};
      validateRegistry(current);
      const currentPrevious = current.sessions.find(session => session.index === index) || null;
      if ((previous?.id || null) !== (currentPrevious?.id || null)) {
        throw new Error('Session registry changed during initialization');
      }
      if (!previous && current.sessions.some(session => session.index === index)) {
        throw new Error('Candidate session index was claimed concurrently');
      }

      const retired = Array.isArray(current.metadata.retiredSessions)
        ? current.metadata.retiredSessions : [];
      const aliases = current.metadata.retiredSessionAliases &&
        typeof current.metadata.retiredSessionAliases === 'object'
        ? current.metadata.retiredSessionAliases : {};
      // No registry mutation may precede the durable transaction intent.
      journal.state = 'commit_prepared';
      writeJournal(journalPath, journal, () => afterDurableWrite('journal:prepared:temp'));
      afterDurableWrite('journal:prepared');
      if (previous) {
        for (const key of conversationAliases(conversationFiles, index, previous.id, afterDurableWrite)) {
          aliases[key] = previous.id;
        }
        const legacyScopeAliases = current.metadata.legacyScopeSessionAliases &&
          typeof current.metadata.legacyScopeSessionAliases === 'object'
          ? current.metadata.legacyScopeSessionAliases : {};
        if (!Object.hasOwn(legacyScopeAliases, String(index))) {
          legacyScopeAliases[String(index)] = previous.id;
        }
        current.metadata.legacyScopeSessionAliases = legacyScopeAliases;
        retired.push({
          session: previous,
          retiredAt: new Date().toISOString(),
          retentionEligibleAt: retentionEligibleAt(),
          retirementJournalId: transactionId,
          retirementJournalState: 'pending',
        });
      }
      current.sessions = current.sessions.filter(session => session.index !== index);
      current.sessions.push(candidate);
      current.default_session = current.default_session ?? index;
      current.metadata.retiredSessions = retired;
      current.metadata.retiredSessionAliases = aliases;
      current.metadata.last_active_session_index = index;
      current.metadata.session_cursor = (current.metadata.session_cursor || 0) + 1;
      current.metadata.last_updated = new Date().toISOString();
      atomicJson(sessionsPath, current, () => afterDurableWrite('sessions:installed:temp'));
      afterDurableWrite('sessions:installed');
      journal.state = 'registration_committed';
      writeJournal(journalPath, journal, () => afterDurableWrite('journal:registered:temp'));
      afterDurableWrite('journal:registered');

      if (previous) {
        const retiredEntry = retired.find(item => item.retirementJournalId === transactionId);
        retiredEntry.retirementJournalState = 'committed';
        current.metadata.last_updated = new Date().toISOString();
        atomicJson(sessionsPath, current, () => afterDurableWrite('sessions:retired:temp'));
        afterDurableWrite('sessions:retired');
      }
      journal.state = 'committed';
      writeJournal(journalPath, journal, () => afterDurableWrite('journal:committed:temp'));
      afterDurableWrite('journal:committed');
    } finally {
      for (const lock of conversationLocks.reverse()) lock.releaseIfSafe();
      registryLock.releaseIfSafe();
    }

    if (browser) await browser.disconnect().catch(() => {});
    if (candidateLock) {
      candidateLock.releaseIfSafe();
      candidateLock = null;
    }
    if (oldLock) {
      oldLock.releaseIfSafe();
      oldLock = null;
    }
    return {
      session: candidate,
      replaced: Boolean(previous),
      retirementJournal: journalPath,
      retirementTrackingIncomplete,
    };
  } catch (error) {
    let installed = false;
    try {
      installed = !!journal && readJson(sessionsPath, { sessions: [] }).sessions
        .some(session => session.id === journal.candidate_session_id);
    } catch { /* ambiguous registry requires recovery */ }
    if (journal && journalPath && !installed && journal.state === 'candidate_created') {
      journal.state = 'candidate_failed';
      journal.failure = 'authentication_or_registry_error';
      try { writeJournal(journalPath, journal); } catch { /* preserve original failure */ }
    }
    if (browser && owned && !installed) {
      try { await browser.close(); } catch { /* never close the previous registered browser */ }
    } else if (browser) {
      try { await browser.disconnect(); } catch { /* preserve candidate state for inspection */ }
    }
    if (candidateLock) candidateLock.releaseIfSafe();
    if (oldLock) oldLock.releaseIfSafe();
    throw error;
  } finally {
    lifecycleLock.releaseIfSafe();
  }
}

export { atomicJson };
