import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readProcessIdentity } from './attempt-lock.js';

const normalize = p => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
export const browserReceiptPath = (sessionsPath, port) => sessionsPath + '.' + port + '.managed-browser.json';

export async function browserProcessIdentity(browser) {
  const cdp = await browser.target().createCDPSession();
  let pid;
  try {
    const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
    const browsers = processInfo.filter(p => p.type === 'browser');
    if (browsers.length !== 1 || !Number.isSafeInteger(browsers[0].id) || browsers[0].id <= 0)
      throw new Error('Browser process identity unavailable');
    pid = browsers[0].id;
  } finally { await cdp.detach().catch(() => {}); }
  const identity = readProcessIdentity(pid);
  if (identity.state !== 'present' || !Number.isSafeInteger(identity.started_ms))
    throw new Error('Browser process start unavailable');
  const endpoint = browser.wsEndpoint();
  if (!/^ws:\/\/(?:127\.0\.0\.1|localhost):\d+\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(endpoint))
    throw new Error('Browser endpoint unverifiable');
  return { schema_version: 1, pid, started_ms: identity.started_ms, endpoint };
}

function verifyProcessProfile(pid, profile) {
  let profiles;
  if (process.platform === 'linux') {
    profiles = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0')
      .filter(arg => arg.startsWith('--user-data-dir=')).map(arg => arg.slice('--user-data-dir='.length));
  } else if (process.platform === 'win32') {
    const command = execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='Stop'; (Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine | ConvertTo-Json -Compress`],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
    const line = JSON.parse(command);
    if (typeof line !== 'string') throw new Error('Browser command line unavailable');
    profiles = [...line.matchAll(/(?:^|\s)"?--user-data-dir=(?:"([^"]+)"|([^"]+?))"?(?=\s+--|\s*$)/g)]
      .map(match => match[1] || match[2]);
  } else throw new Error('Browser process profile inspection unavailable');
  if (profiles.length !== 1 || normalize(profiles[0]) !== normalize(profile))
    throw new Error('Browser process profile mismatch');
}

export async function browserIdentity(browser, profile, { diagnostic = true } = {}) {
  const identity = await browserProcessIdentity(browser);
  verifyProcessProfile(identity.pid, profile);
  if (diagnostic) {
    const page = await browser.newPage();
    try {
      await page.goto('chrome://version/', { waitUntil: 'domcontentloaded', timeout: 10000 });
      const actual = await page.$eval('#profile_path', e => e.textContent.trim());
      if (!actual || normalize(path.dirname(actual)) !== normalize(profile)) throw new Error('Browser profile mismatch');
    } finally { await page.close().catch(() => {}); }
  }
  const finalIdentity = await browserProcessIdentity(browser);
  if (!sameBrowser(identity, finalIdentity, false)) throw new Error('Browser process changed');
  return { ...identity, profile: normalize(profile) };
}

export function sameBrowser(a, b, withProfile = true) {
  return !!a && !!b && a.schema_version === 1 && b.schema_version === 1 &&
    (withProfile ? ['pid', 'started_ms', 'endpoint', 'profile'] : ['pid', 'started_ms', 'endpoint'])
      .every(key => a[key] === b[key]);
}

export async function recordManagedBrowser(browser, profile, port, spawnedPid, sessionsPath) {
  // A Chrome process that handed off to an existing instance is never registered.
  const identity = await browserIdentity(browser, profile);
  if (!spawnedPid || identity.pid !== spawnedPid) return false;
  const file = browserReceiptPath(sessionsPath, port);
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(identity)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
  } finally { try { fs.unlinkSync(temporary); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  return true;
}
