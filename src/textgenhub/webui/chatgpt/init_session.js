#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';

import { ensureLoggedIn, launchControlledChromium } from './lib/index.js';
import { pickAvailablePort } from './lib/available-port.js';
import { atomicJson, initializeSession } from './lib/session-lifecycle.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getSessionsFilePath() {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join('C:\\Users', process.env.USERNAME || 'Default', 'AppData', 'Local');
    return path.join(localAppData, 'textgenhub', 'sessions.json');
  }
  const home = process.env.HOME || '/tmp';
  return path.join(home, '.local', 'share', 'textgenhub', 'sessions.json');
}

function getDefaultUserDataDir() {
  if (process.env.CHATGPT_PROFILE) {
    return process.env.CHATGPT_PROFILE;
  }

  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA ||
      path.join('C:\\Users', process.env.USERNAME || 'Default', 'AppData', 'Local'),
    'chromium-chatgpt-sessions');
  }

  return path.join(process.env.HOME || '/tmp', '.config', 'chromium-chatgpt-sessions');
}

function getCentralSessionsDir() {
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA ||
      path.join('C:\\Users', process.env.USERNAME || 'Default', 'AppData', 'Local'),
    'chromium-chatgpt-sessions');
  }

  return path.join(process.env.HOME || '/tmp', '.config', 'chromium-chatgpt-sessions');
}

function loadSessions() {
  const sessionsPath = getSessionsFilePath();
  if (!fs.existsSync(sessionsPath)) {
    // Migration logic: check for local sessions.json in current dir or package root
    const localPaths = [
      path.join(process.cwd(), 'sessions.json'),
      path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'sessions.json')
    ];

    for (const localPath of localPaths) {
      if (fs.existsSync(localPath)) {
        try {
          const sessionsDir = path.dirname(sessionsPath);
          if (!fs.existsSync(sessionsDir)) {
            fs.mkdirSync(sessionsDir, { recursive: true });
          }
          const legacy = JSON.parse(fs.readFileSync(localPath, 'utf8'));
          saveSessions(legacy);
          fs.renameSync(localPath, localPath + '.migrated');
          console.error(`[INFO] Migrated local sessions.json from ${localPath} to ${sessionsPath}`);
          return legacy;
        } catch (e) {
          console.error(`[WARNING] Failed to migrate local sessions.json: ${e.message}`);
        }
      }
    }

    const sessionsDir = path.dirname(sessionsPath);
    if (!fs.existsSync(sessionsDir)) {
      fs.mkdirSync(sessionsDir, { recursive: true });
    }
    const now = new Date().toISOString();
    const bootstrap = {
      sessions: [
        {
          index: 0,
          id: 'chatgpt-session-bootstrap',
          debugPort: 9222,
          userDataDir: getDefaultUserDataDir(),
          createdAt: now,
          lastUsed: now,
          loginStatus: 'unknown',
          provider: 'chatgpt'
        }
      ],
      default_session: 0,
      metadata: {
        created: now,
        last_updated: now,
        last_active_session_index: 0,
        session_cursor: 0
      }
    };
    saveSessions(bootstrap);
    return bootstrap;
  }

  return JSON.parse(fs.readFileSync(sessionsPath, 'utf-8'));
}

function saveSessions(data) {
  data.metadata = data.metadata || {};
  data.metadata.last_updated = new Date().toISOString();
  atomicJson(getSessionsFilePath(), data);
}

function promptEnter(message) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(message, () => {
      rl.close();
      resolve();
    });
  });
}

async function waitForLogin(page, seconds) {
  const deadline = Date.now() + seconds * 1000;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await ensureLoggedIn(page);
      return;
    } catch {
      // keep waiting
    }

    if (Date.now() > deadline) {
      throw new Error(`Login not detected within ${seconds} seconds`);
    }

    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

function parseArgs() {
  const args = process.argv.slice(2);
  const out = { index: null };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--index') {
      out.index = parseInt(args[i + 1]);
      i++;
      continue;
    }
  }
  return out;
}

(async function main() {
  const { index: requestedIndex } = parseArgs();
  const sessionsPath = getSessionsFilePath();
  const result = await initializeSession({
    sessionsPath,
    requestedIndex,
    ensureRegistry: loadSessions,
    createCandidate: async (index, registeredSessions) => {
      const debugPort = await pickAvailablePort(registeredSessions, sessionsPath);
      const id = `chatgpt-session-${Date.now()}-${randomUUID()}`;
      const userDataDir = path.join(getCentralSessionsDir(), id);
      const now = new Date().toISOString();
      const session = {
        index,
        id,
        debugPort,
        userDataDir,
        createdAt: now,
        lastUsed: now,
        loginStatus: 'unknown',
        provider: 'chatgpt',
      };
      return {
        session,
        launch: () => launchControlledChromium({ userDataDir, debugPort, headless: false, sessionsPath }),
      };
    },
    authenticate: async (page) => {
      console.log('[INFO] A Chrome window should be open for this candidate session.');
      console.log('[INFO] Sign in to the intended ChatGPT account in that window.');
      console.log('[INFO] The existing registered session remains available until authentication succeeds.');
      await promptEnter('Press Enter once you completed login (or just wait)... ');
      await waitForLogin(page, 15 * 60);
    },
  });

  console.log(`[INFO] Session ${result.session.index} authenticated and registered.`);
  if (result.replaced) {
    console.log('[INFO] The previous profile is retained for existing conversations and recovery.');
  }
  if (result.retirementTrackingIncomplete) {
    console.warn('[WARNING] Session replacement committed, but retirement bookkeeping is incomplete; the prior profile remains protected.');
  }
  console.log('[INFO] You can now run: poetry run textgenhub chatgpt --prompt "..." --session ' +
    result.session.index);
})();
