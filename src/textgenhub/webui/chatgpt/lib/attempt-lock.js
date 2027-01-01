import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';

export const SESSION_LOCK_IDLE_MS = 60 * 60 * 1000;
const PROCESS_START_TOLERANCE_MS = 250;
let cachedLocalProcessIdentity;
const processIdentityCache = new Map();

export function readProcessIdentity(pid) {
  if (process.platform === 'win32') {
    // process.kill(pid, 0) reports EPERM for some valid Windows PIDs and does
    // not distinguish a reused PID. Query the kernel creation timestamp instead.
    const script = `$ErrorActionPreference='Stop'; try { $p=Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = ${pid}'; if ($null -eq $p) { 'absent' } elseif ($p.CreationDate) { $d=$p.CreationDate; if ($d -is [string]) { $d=[System.Management.ManagementDateTimeConverter]::ToDateTime($d) }; [long]([DateTimeOffset]$d.ToUniversalTime()).ToUnixTimeMilliseconds() } else { 'unknown' } } catch { 'unknown' }`;
    const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 1024
    });
    if (result.error || result.status !== 0) return {state: 'unknown'};
    const value = result.stdout.trim();
    if (value === 'absent') return {state: 'absent'};
    if (/^\d{10,14}$/.test(value) && Number.isSafeInteger(Number(value)))
      return {state: 'present', started_ms: Number(value)};
    return {state: 'unknown'};
  }

  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      const ticks = Number(fields[19]); // starttime is field 22; fields starts at field 3.
      const boot = fs.readFileSync('/proc/stat', 'utf8').match(/^btime\s+(\d+)$/m);
      if (!Number.isFinite(ticks) || !boot) return {state: 'unknown'};
      return {state: 'present', started_ms: Number(boot[1]) * 1000 + ticks * 10};
    } catch (error) {
      return error.code === 'ENOENT' ? {state: 'absent'} : {state: 'unknown'};
    }
  }

  if (process.platform === 'darwin') {
    const result = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8', timeout: 5000, maxBuffer: 1024
    });
    if (result.error || result.status !== 0) return {state: 'unknown'};
    const started = Date.parse(result.stdout.trim());
    return Number.isFinite(started) ? {state: 'present', started_ms: started} : {state: 'absent'};
  }

  try { process.kill(pid, 0); return {state: 'unknown'}; }
  catch (error) { return error.code === 'ESRCH' ? {state: 'absent'} : {state: 'unknown'}; }
}

function inspectProcessIdentity(pid) {
  const cached = processIdentityCache.get(pid);
  if (cached && cached.until > Date.now()) return cached.identity;
  const identity = readProcessIdentity(pid);
  if (identity.state === 'present') {
    processIdentityCache.set(pid, {identity, until: Date.now() + 1000});
    if (processIdentityCache.size > 128) processIdentityCache.delete(processIdentityCache.keys().next().value);
  } else processIdentityCache.delete(pid);
  return identity;
}

function localProcessIdentity() {
  if (!cachedLocalProcessIdentity) {
    // Node's monotonic uptime gives a high-resolution self start timestamp
    // without launching a process inspector on every normal request.
    cachedLocalProcessIdentity = {
      started_ms: Math.trunc(Date.now() - process.uptime() * 1000), source: 'runtime'
    };
  }
  return cachedLocalProcessIdentity;
}

export function storageMaintenanceLockPath(lockPath) {
  return path.join(path.dirname(lockPath), '.textgenhub-storage-maintenance.lock');
}

export function storageOperationLockPath(sessionsPath) {
  return `${sessionsPath}.storage-operation.${process.pid}.${randomUUID()}.lock`;
}

function assertStorageNotMaintaining(lockPath) {
  if (path.basename(lockPath) === '.textgenhub-storage-maintenance.lock') return;
  try {
    fs.lstatSync(storageMaintenanceLockPath(lockPath));
    const error = new Error('TextGenHub storage maintenance is in progress');
    error.code = 'TEXTGENHUB_STORAGE_MAINTENANCE';
    throw error;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function acquireAttemptLockWhenAvailable(lockPath, {
  timeout = 120000, pollMs = 100
} = {}) {
  const deadline = Date.now() + timeout;
  while (true) {
    try {
      return acquireAttemptLock(lockPath);
    } catch (error) {
      if (error.code !== 'TEXTGENHUB_STORAGE_MAINTENANCE' || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
  }
}

function ownerState(evidence, processInspector = inspectProcessIdentity) {
  let identity;
  try { identity = processInspector(evidence.last.pid); } catch { return 'unknown'; }
  if (identity?.state === 'absent') return 'dead';
  if (identity?.state !== 'present' || !Number.isSafeInteger(identity.started_ms)) return 'unknown';

  const expected = evidence.process_started_ms ?? evidence.first.observed_ms;
  if (evidence.version === 1)
    return identity.started_ms > expected ? 'reused' : 'active';
  if (evidence.process_identity_source === 'os') {
    if (identity.started_ms === expected) return 'active';
    return identity.started_ms > expected ? 'reused' : 'unknown';
  }
  if (Math.abs(identity.started_ms - expected) <= PROCESS_START_TOLERANCE_MS) return 'active';
  return identity.started_ms > expected + PROCESS_START_TOLERANCE_MS ? 'reused' : 'unknown';
}

function quickOwnerState(pid) {
  try { process.kill(pid, 0); return 'active'; }
  catch (error) { return error.code === 'ESRCH' ? 'dead' : 'unknown'; }
}

// Content-free, append-only evidence. A missing, partial or legacy record is
// never proof that an interrupted remote operation completed. No automatic
// lock takeover or browser navigation is allowed.
export function acquireAttemptLock(lockPath, { idleMaintenance = false } = {}) {
  assertStorageNotMaintaining(lockPath);
  let fd;
  try { fd = fs.openSync(lockPath, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('Browser session is busy or has a stale lock');
    throw error;
  }
  const owner = randomUUID();
  const processIdentity = localProcessIdentity();
  let phase = 'unknown';
  let closed = false;
  function mark(next) {
    const transitions = {
      unknown: ['acquired'],
      acquired: ['submission_uncertain', 'deletion_uncertain'],
      // A persistent submission operation can finish after the UI accepts the
      // prompt while generation remains pending in the conversation registry.
      submission_uncertain: ['response_observed', 'finished'],
      response_observed: ['deletion_uncertain', 'finished'],
      deletion_uncertain: ['finished'],
      finished: [],
    };
    if (closed || !transitions[phase]?.includes(next)) throw new Error('Invalid browser attempt phase');
    // Set unknown before write: any failed durability operation retains the lock.
    phase = 'unknown';
    const record = JSON.stringify({schema_version:2,owner,pid:process.pid,
      process_started_ms:processIdentity.started_ms,process_identity_source:processIdentity.source,
      phase:next,observed_ms:Date.now()})+'\n';
    fs.writeFileSync(fd, record, {encoding:'utf8'});
    fs.fsyncSync(fd);
    phase = next;
  }
  function release(allowUncertain) {
    if (closed) return false;
    closed = true;
    try {
      const original = fs.fstatSync(fd);
      fs.closeSync(fd);
      if (!['acquired','finished'].includes(phase) &&
          !(allowUncertain && phase === 'submission_uncertain')) return false;
      const current = fs.lstatSync(lockPath);
      if (!current.isFile() || original.ino !== current.ino || original.dev !== current.dev) return false;
      const contents = fs.readFileSync(lockPath,'utf8');
      if (!contents.endsWith('\n') || !contents.trim().split('\n').every(line=>JSON.parse(line).owner===owner)) return false;
      if (phase === 'submission_uncertain') {
        // The persistent caller has already journaled the request. Preserve
        // uncertainty before releasing local ownership; this never permits replay.
        const evidence = readEvidence(lockPath);
        const archive = lockPath + '.cleanup.' + owner + '.json';
        const archiveFd = fs.openSync(archive, 'wx', 0o600);
        try {
          fs.writeFileSync(archiveFd, JSON.stringify({
            schema_version: 1, disposition: 'local_cleanup_remote_uncertain',
            replay_permitted: false, journal: evidence.bytes.trim().split('\n').map(JSON.parse)
          }) + '\n');
          fs.fsyncSync(archiveFd);
        } finally { fs.closeSync(archiveFd); }
      }
      // Publish activity while still holding the same session lock.
      const sessionLock = /^(.*\.json)\.(\d+)\.lock$/.exec(lockPath);
      let schedule = false;
      if (!idleMaintenance && sessionLock && process.env.TEXTGENHUB_IDLE_CLOSE_ENABLED === '1') {
        try {
          const activity = lockPath + '.activity.json';
          const temporary = activity + '.' + randomUUID() + '.tmp';
          const out = fs.openSync(temporary, 'wx', 0o600);
          try {
            fs.writeFileSync(out, JSON.stringify({ schema_version: 1, observed_ms: Date.now(), activity_id: randomUUID() }));
            fs.fsyncSync(out);
          } finally { fs.closeSync(out); }
          fs.renameSync(temporary, activity);
          schedule = true;
        } catch { /* Missing activity evidence prevents idle shutdown. */ }
      }
      fs.unlinkSync(lockPath);
      if (schedule) {
        try {
          const worker = fileURLToPath(new URL('./idle-browser-worker.js', import.meta.url));
          spawn(process.execPath, [worker, sessionLock[1], sessionLock[2]], {
            detached: true, stdio: 'ignore', windowsHide: true
          }).on('error', () => {}).unref();
        } catch { /* A later operation can schedule another worker. */ }
      }
      return true;
    } catch { return false; }
  }
  const releaseIfSafe = () => release(false);
  const releaseAfterCleanup = () => release(true);
  try { mark('acquired'); } catch (error) { try {fs.closeSync(fd);} catch {} throw error; }
  try {
    assertStorageNotMaintaining(lockPath);
  } catch (error) {
    release(false);
    throw error;
  }
  return {owner,mark,releaseIfSafe,releaseAfterCleanup};
}

const NEXT_PHASES = {
  acquired: ['submission_uncertain', 'deletion_uncertain'],
  submission_uncertain: ['response_observed', 'finished'],
  response_observed: ['deletion_uncertain', 'finished'],
  deletion_uncertain: ['finished'],
  finished: [],
};

function readEvidence(lockPath) {
  const stat = fs.lstatSync(lockPath);
  if (!stat.isFile() || stat.size < 1 || stat.size > 16384) throw new Error('Unverifiable lock');
  const bytes = fs.readFileSync(lockPath, 'utf8');
  if (!bytes.endsWith('\n')) throw new Error('Incomplete journal');
  const rows = bytes.slice(0,-1).split('\n').map(line => JSON.parse(line));
  const first = rows[0];
  if (!first || first.phase !== 'acquired' || rows.length > 5) throw new Error('Invalid journal');
  const version = first.schema_version;
  const legacyKeys = 'observed_ms,owner,phase,pid,schema_version';
  const currentKeys = 'observed_ms,owner,phase,pid,process_identity_source,process_started_ms,schema_version';
  if (![1, 2].includes(version)) throw new Error('Invalid journal');
  for (let i=0;i<rows.length;i++) {
    const row=rows[i];
    if (!row || Object.keys(row).sort().join(',') !== (version === 1 ? legacyKeys : currentKeys) ||
        row.schema_version !== version || typeof row.owner !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(row.owner) ||
        row.owner !== first.owner || row.pid !== first.pid || !Number.isSafeInteger(row.pid) || row.pid<=0 ||
        !Number.isSafeInteger(row.observed_ms) || row.observed_ms<=0 ||
        (version === 2 && (!Number.isSafeInteger(row.process_started_ms) || row.process_started_ms<=0 ||
          row.process_started_ms !== first.process_started_ms ||
          !['os','runtime'].includes(row.process_identity_source) ||
          row.process_identity_source !== first.process_identity_source)) ||
        (i>0 && (!NEXT_PHASES[rows[i-1].phase]?.includes(row.phase) ||
         row.observed_ms<rows[i-1].observed_ms))) throw new Error('Invalid journal');
  }
  return {stat,bytes,first,last:rows.at(-1),version,
    process_started_ms:version === 2 ? first.process_started_ms : undefined,
    process_identity_source:version === 2 ? first.process_identity_source : undefined};
}

// Only well-formed journals with a provably terminated local owner can be
// reconciled. Never infer remote completion or replay permission from PID state.
export function inspectAttemptLock(lockPath, {processInspector = inspectProcessIdentity, now = Date.now} = {}) {
  let evidence;
  try { evidence=readEvidence(lockPath); }
  catch (error) {
    return {state:error.code==='ENOENT'?'absent':'legacy_or_unverifiable',recovery_permitted:false};
  }
  const {last}=evidence;
  const journal_sha256 = createHash('sha256').update(evidence.bytes,'utf8').digest('hex');
  const idle = now() - Math.max(evidence.stat.mtimeMs, last.observed_ms) >= SESSION_LOCK_IDLE_MS;
  const owner = !idle && processInspector === inspectProcessIdentity
    ? quickOwnerState(last.pid) : ownerState(evidence, processInspector);
  if (owner === 'active' || owner === 'unknown')
    return {state:'owner_active_or_unknown',phase:last.phase,journal_sha256,recovery_permitted:false,owner_status:owner};
  const safe=['acquired','finished'].includes(last.phase);
  return {state:safe?'locally_reconcilable':'remote_outcome_uncertain',phase:last.phase,
    journal_sha256,recovery_permitted:safe,owner_status:owner};
}

// Only the persistent request journal can authorize recovery of its own
// interrupted submission. Archiving never authorizes replay.
export function reconcilePersistentLock(lockPath, owner, {processInspector = inspectProcessIdentity} = {}) {
  if (!owner) throw new Error('Persistent lock ownership is unknown');
  const guard = lockPath + '.recovery';
  const fd = fs.openSync(guard, 'wx', 0o600);
  try {
    const evidence = readEvidence(lockPath);
    if (evidence.last.owner !== owner || evidence.last.phase !== 'submission_uncertain' ||
        !['dead','reused'].includes(ownerState(evidence, processInspector)))
      throw new Error('Persistent lock recovery denied');
    const archive = lockPath + '.persistent.' + owner + '.json';
    const payload = JSON.stringify({ owner, replayPermitted: false, journal: evidence.bytes.trim().split('\n').map(JSON.parse) }) + '\n';
    let archiveFd;
    try {
      archiveFd = fs.openSync(archive, 'wx', 0o600);
      fs.writeFileSync(archiveFd, payload);
      fs.fsyncSync(archiveFd);
    } catch (error) {
      if (error.code !== 'EEXIST' || fs.readFileSync(archive, 'utf8') !== payload) throw error;
    } finally { if (archiveFd !== undefined) fs.closeSync(archiveFd); }
    const current = readEvidence(lockPath);
    if (current.stat.ino !== evidence.stat.ino || current.stat.dev !== evidence.stat.dev ||
        current.bytes !== evidence.bytes || !['dead','reused'].includes(ownerState(current, processInspector)))
      throw new Error('Persistent lock changed');
    fs.unlinkSync(lockPath);
  } finally { fs.closeSync(fd); fs.unlinkSync(guard); }
}

// Read the journal once before attempting recovery of its exact registered owner.
export function reconcileRegisteredPersistentLock(lockPath, owners, {processInspector = inspectProcessIdentity} = {}) {
  let evidence;
  try { evidence = readEvidence(lockPath); } catch { return false; }
  if (evidence.last.phase !== 'submission_uncertain' || !owners.includes(evidence.last.owner) ||
      !['dead','reused'].includes(ownerState(evidence, processInspector))) return false;
  try { reconcilePersistentLock(lockPath, evidence.last.owner, {processInspector}); return true; } catch { return false; }
}

// Serialize recoverers independently of the original exclusive session lock.
// Archive the exact content-free evidence before unlinking, and never retry
// the original invocation. A crash or competing owner fails closed.
export function reconcileAttemptLock(lockPath, {processInspector = inspectProcessIdentity} = {}) {
  const guard=lockPath+'.recovery';
  const guardFd=fs.openSync(guard,'wx',0o600);
  try {
    const evidence=readEvidence(lockPath);
    const {last}=evidence;
    if (!['dead','reused'].includes(ownerState(evidence, processInspector)) ||
        !['acquired','finished'].includes(last.phase)) throw new Error('Recovery denied');
    const archive=lockPath+'.reconciled.'+last.owner+'.json';
    const record=JSON.stringify({schema_version:1,owner:last.owner,pid:last.pid,
      phase:last.phase,disposition:last.phase==='acquired'?'no_submission_started':'remote_operation_finished',
      response_delivery_verified:false,replay_permitted:false,journal:JSON.parse('['+evidence.bytes.trim().split('\n').join(',')+']')})+'\n';
    let fd;
    try {
      fd=fs.openSync(archive,'wx',0o600);
      fs.writeFileSync(fd,record,{encoding:'utf8'}); fs.fsyncSync(fd);
    } catch (error) {
      if (error.code!=='EEXIST' || fs.lstatSync(archive).isFile()===false ||
          fs.readFileSync(archive,'utf8')!==record) throw error;
      // An existing identical archive may follow a prior interrupted recovery.
      const prior=fs.openSync(archive,'r+');try{fs.fsyncSync(prior);}finally{fs.closeSync(prior);}
    } finally { if(fd!==undefined)fs.closeSync(fd); }
    const current=readEvidence(lockPath);
    if (current.stat.ino!==evidence.stat.ino || current.stat.dev!==evidence.stat.dev ||
        current.bytes!==evidence.bytes || !['dead','reused'].includes(ownerState(current, processInspector)))
      throw new Error('Lock changed');
    fs.unlinkSync(lockPath);
    return {state:'reconciled',phase:last.phase,replay_permitted:false,response_delivery_verified:false};
  } finally {
    fs.closeSync(guardFd);
    // No other recoverer can acquire this path until we release it.
    fs.unlinkSync(guard);
  }
}

/** Operator-only abandonment of a historical empty lock. This does not
 * establish remote completion. It must not be used by unattended schedulers.
 * The operator must stop all local callers and close the dedicated browser
 * first; holding the configured loopback port prevents a concurrent listener
 * during the evidence-preserving disposition.
 */
export async function abandonLegacyEmptyLock(lockPath, port, {confirmedQuiescent=false, priorRunId}={}) {
  if (confirmedQuiescent !== true || !(priorRunId == null || /^[0-9]{1,20}$/.test(priorRunId)) ||
      !Number.isInteger(port) || port<1 || port>65535 ||
      !lockPath.endsWith('sessions.json.'+port+'.lock')) throw new Error('Explicit local abandonment required');
  if (!fs.lstatSync(path.dirname(lockPath)).isDirectory()) throw new Error('Invalid session directory');
  const server=net.createServer(socket=>socket.destroy());
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen({host:'127.0.0.1',port,exclusive:true},resolve);
  });
  let guardFd;
  const guard=lockPath+'.recovery';
  try {
    guardFd=fs.openSync(guard,'wx',0o600);
    const original=fs.lstatSync(lockPath);
    if (!original.isFile() || original.size!==0) throw new Error('Not a legacy empty lock');
    const archive=lockPath+'.abandoned.'+randomUUID()+'.json';
    const record={schema_version:1,prior_run_id:priorRunId ?? null,legacy_lock_bytes:0,
      original_mtime_ms:Math.trunc(original.mtimeMs),recorded_ms:Date.now(),
      operator_confirmed_local_quiescence:true,loopback_port_reserved:true,
      disposition:'abandoned_inconclusive',remote_completion_verified:false,
      response_delivery_verified:false,replay_permitted:false};
    const fd=fs.openSync(archive,'wx',0o600);
    try {fs.writeFileSync(fd,JSON.stringify(record)+'\n',{encoding:'utf8'});fs.fsyncSync(fd);}
    finally {fs.closeSync(fd);}
    const current=fs.lstatSync(lockPath);
    if (!current.isFile() || current.size!==0 || current.ino!==original.ino ||
        current.dev!==original.dev || current.mtimeMs!==original.mtimeMs) throw new Error('Lock changed');
    fs.unlinkSync(lockPath);
    return {state:'legacy_abandoned',...record};
  } finally {
    try {if (guardFd!==undefined) {fs.closeSync(guardFd);fs.unlinkSync(guard);}}
    finally {await new Promise(resolve=>server.close(resolve));}
  }
}

/** Explicit local disposition of a well-formed abandoned uncertain journal.
 * No browser operation or replay. An operator must independently establish
 * quiescence and select the exact previously inspected journal digest.
 */
export class RecoveryDeniedError extends Error {
  constructor(reason) {
    super('Browser recovery denied');
    this.name='RecoveryDeniedError';
    this.reason=reason;
  }
}

// Only fixed codes emitted; no raw messages, local paths or journal content.
export function recoveryDenialReason(error) {
  const allowed=new Set(['invalid_confirmation_or_identity','invalid_session_directory',
    'debug_port_in_use','debug_port_unavailable','recovery_guard_present','recovery_guard_unavailable',
    'journal_absent','journal_unverifiable','owner_active_or_unknown','phase_not_uncertain',
    'journal_digest_mismatch','archive_already_exists','archive_unavailable','journal_changed']);
  return error instanceof RecoveryDeniedError && allowed.has(error.reason) ? error.reason : 'unavailable';
}

export async function abandonUncertainJournal(lockPath, port, {
  confirmedQuiescent=false, priorRunId, journalSha256, automaticIdleRecovery=false,
  processInspector = inspectProcessIdentity, now = Date.now
}={}) {
  if (confirmedQuiescent !== true || !(priorRunId == null || /^[0-9]{1,20}$/.test(priorRunId)) ||
      !/^[a-f0-9]{64}$/.test(journalSha256 ?? '') ||
      !Number.isInteger(port) || port<1 || port>65535 ||
      !lockPath.endsWith('sessions.json.'+port+'.lock')) throw new RecoveryDeniedError('invalid_confirmation_or_identity');
  if (!fs.lstatSync(path.dirname(lockPath)).isDirectory()) throw new RecoveryDeniedError('invalid_session_directory');
  const server=net.createServer(socket=>socket.destroy());
  await new Promise((resolve,reject)=>{
    server.once('error',error=>reject(new RecoveryDeniedError(error.code==='EADDRINUSE'?'debug_port_in_use':'debug_port_unavailable')));
    server.listen({host:'127.0.0.1',port,exclusive:true},resolve);
  });
  let guardFd;
  const guard=lockPath+'.recovery';
  try {
    try {guardFd=fs.openSync(guard,'wx',0o600);}
    catch(error){throw new RecoveryDeniedError(error.code==='EEXIST'?'recovery_guard_present':'recovery_guard_unavailable');}
    let original;
    try {original=readEvidence(lockPath);}
    catch(error){throw new RecoveryDeniedError(error.code==='ENOENT'?'journal_absent':'journal_unverifiable');}
    const {last}=original;
    if (automaticIdleRecovery && (now() - Math.max(original.stat.mtimeMs, last.observed_ms) < SESSION_LOCK_IDLE_MS))
      throw new RecoveryDeniedError('journal_changed');
    if (!['dead','reused'].includes(ownerState(original, processInspector)))
      throw new RecoveryDeniedError('owner_active_or_unknown');
    const phaseAllowed = automaticIdleRecovery
      ? ['acquired','finished','submission_uncertain','response_observed','deletion_uncertain'].includes(last.phase)
      : ['submission_uncertain','response_observed','deletion_uncertain'].includes(last.phase);
    if (!phaseAllowed) throw new RecoveryDeniedError('phase_not_uncertain');
    if (createHash('sha256').update(original.bytes,'utf8').digest('hex')!==journalSha256) throw new RecoveryDeniedError('journal_digest_mismatch');
    const archive=lockPath+'.abandoned-journal.'+last.owner+'.json';
    const record={schema_version:1,prior_run_id:priorRunId ?? null,journal_sha256:journalSha256,
      phase:last.phase,recorded_ms:now(),operator_confirmed_local_quiescence:!automaticIdleRecovery,
      recovery_mode:automaticIdleRecovery?'idle_dead_owner':'operator',
      loopback_port_reserved:true,
      disposition:last.phase==='acquired'?'no_submission_started':
        last.phase==='finished'?'remote_operation_finished':'abandoned_inconclusive',
      remote_completion_verified:false,response_delivery_verified:false,replay_permitted:false};
    const payload={...record,journal:original.bytes.trim().split('\n').map(JSON.parse)};
    let fd;
    try {fd=fs.openSync(archive,'wx',0o600);}
    catch(error){throw new RecoveryDeniedError(error.code==='EEXIST'?'archive_already_exists':'archive_unavailable');}
    try {fs.writeFileSync(fd,JSON.stringify(payload)+'\n',{encoding:'utf8'});fs.fsyncSync(fd);}
    finally {fs.closeSync(fd);}
    const current=readEvidence(lockPath);
    if (current.stat.ino!==original.stat.ino || current.stat.dev!==original.stat.dev ||
        current.bytes!==original.bytes || !['dead','reused'].includes(ownerState(current, processInspector)))
      throw new RecoveryDeniedError('journal_changed');
    fs.unlinkSync(lockPath);
    return {state:'journal_abandoned',...record};
  } finally {
    try {if (guardFd!==undefined) {fs.closeSync(guardFd);fs.unlinkSync(guard);}}
    finally {await new Promise(resolve=>server.close(resolve));}
  }
}

// Legacy/malformed journals lack an owner and remain operator-recoverable.
// Uncertain requests are archived, never replayed.
export async function reapIdleSessionLock(lockPath, port, {processInspector = inspectProcessIdentity, now = Date.now} = {}) {
  try {
    const evidence = readEvidence(lockPath);
    if (now() - Math.max(evidence.stat.mtimeMs, evidence.last.observed_ms) < SESSION_LOCK_IDLE_MS)
      return false;
    await abandonUncertainJournal(lockPath, port, {
      confirmedQuiescent: true, automaticIdleRecovery: true,
      journalSha256: createHash('sha256').update(evidence.bytes, 'utf8').digest('hex'),
      processInspector, now
    });
    return true;
  } catch { return false; }
}
