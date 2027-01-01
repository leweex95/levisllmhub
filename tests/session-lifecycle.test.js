const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

describe('transactional session replacement', function () {
  let dir, sessionsPath, chatPath, geminiPath, lifecycle;
  const savedEnv = {};
  const envKeys = [
    'TEXTGENHUB_SESSIONS_FILE',
    'TEXTGENHUB_CONVERSATIONS',
    'TEXTGENHUB_GEMINI_CONVERSATIONS',
    'TEXTGENHUB_STORAGE_RETENTION_DAYS',
  ];

  before(async () => {
    lifecycle = await import('../src/textgenhub/webui/chatgpt/lib/session-lifecycle.js');
  });
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgh-lifecycle-'));
    sessionsPath = path.join(dir, 'sessions.json');
    chatPath = path.join(dir, 'conversations.json');
    geminiPath = path.join(dir, 'gemini-conversations.json');
    for (const key of envKeys) savedEnv[key] = process.env[key];
    process.env.TEXTGENHUB_SESSIONS_FILE = sessionsPath;
    process.env.TEXTGENHUB_CONVERSATIONS = chatPath;
    process.env.TEXTGENHUB_GEMINI_CONVERSATIONS = geminiPath;
    const old = {
      index: 0, id: 'old-session', debugPort: 19101,
      userDataDir: path.join(dir, 'profile-old'), loginStatus: 'logged_in',
    };
    fs.writeFileSync(sessionsPath, JSON.stringify({
      sessions: [old], default_session: 0, metadata: { last_active_session_index: 0 },
    }));
    fs.writeFileSync(chatPath, JSON.stringify({
      conversations: { chat: { handle: 'chat', session: 0, conversationId: 'chat-id' } },
    }));
    fs.writeFileSync(geminiPath, JSON.stringify({
      conversations: { gemini: { handle: 'gemini', session: 0, conversationId: 'gemini-id' } },
      managedTabs: { tab: { handle: 'gemini', session: 0 } },
    }));
  });
  afterEach(() => {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('pins existing provider conversations and scopes to the retired profile identity', async () => {
    const oldProfile = path.join(dir, 'profile-old');
    const authFile = path.join(oldProfile, 'Default', 'Cookies');
    fs.mkdirSync(path.dirname(authFile), { recursive: true });
    fs.writeFileSync(authFile, 'synthetic authentication sentinel');
    const result = await lifecycle.initializeSession({
      sessionsPath,
      requestedIndex: 0,
      ensureRegistry: () => {},
      createCandidate: async index => ({
        session: {
          index, id: 'new-session', debugPort: 19102,
          userDataDir: path.join(dir, 'profile-new'), loginStatus: 'unknown',
        },
        launch: async () => ({ browser: { disconnect: async () => {} }, page: {} }),
      }),
      authenticate: async () => {},
    });

    assert.equal(result.replaced, true);
    assert.equal(fs.readFileSync(authFile, 'utf8'), 'synthetic authentication sentinel');
    const data = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
    assert.equal(data.sessions[0].id, 'new-session');
    assert.equal(data.metadata.retiredSessions[0].session.id, 'old-session');
    for (const registryPath of [chatPath, geminiPath]) {
      const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      const conversation = Object.values(registry.conversations)[0];
      assert.equal(conversation.sessionId, 'old-session');
      if (registry.managedTabs) assert.equal(registry.managedTabs.tab.sessionId, 'old-session');
    }
    assert.equal(lifecycle.resolveSession(data, 0, 'old-session').debugPort, 19101);
    assert.equal(lifecycle.resolveSession(data, 0, 'new-session').debugPort, 19102);
  });

  it('leaves the registered session and conversations intact when authentication fails', async () => {
    await assert.rejects(lifecycle.initializeSession({
      sessionsPath,
      requestedIndex: 0,
      ensureRegistry: () => {},
      createCandidate: async index => ({
        session: {
          index, id: 'new-session', debugPort: 19102,
          userDataDir: path.join(dir, 'profile-new'),
        },
        launch: async () => ({
          browser: { close: async () => {}, disconnect: async () => {} },
          page: {},
          owned: true,
        }),
      }),
      authenticate: async () => { throw new Error('test authentication failure'); },
    }), /test authentication failure/);

    assert.equal(JSON.parse(fs.readFileSync(sessionsPath, 'utf8')).sessions[0].id, 'old-session');
    assert.equal(JSON.parse(fs.readFileSync(chatPath, 'utf8')).conversations.chat.sessionId, undefined);
  });

  for (const boundary of [
    'journal:created', 'journal:authenticated', 'journal:prepared',
    'conversation:chatgpt', 'conversation:gemini', 'sessions:installed',
    'journal:registered', 'sessions:retired', 'journal:committed',
  ].flatMap(step => [step + ':temp', step])) {
    it('recovers after process death at ' + boundary, async () => {
      const { spawnSync } = require('node:child_process');
      const moduleUrl = require('node:url').pathToFileURL(
        path.resolve(__dirname, '../src/textgenhub/webui/chatgpt/lib/session-lifecycle.js')
      ).href;
      const script = `
        import { initializeSession } from ${JSON.stringify(moduleUrl)};
        const sessionsPath = process.env.TEXTGENHUB_SESSIONS_FILE;
        await initializeSession({
          sessionsPath, requestedIndex: 0,
          createCandidate: async index => ({
            session: { index, id: 'new-session', debugPort: 19102,
              userDataDir: sessionsPath + '.new-profile' },
            launch: async () => ({ browser: { disconnect: async () => {} }, page: {} }),
          }),
          authenticate: async () => {},
          afterDurableWrite: step => { if (step === process.env.CRASH_STEP) process.exit(91); },
        });
      `;
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, CRASH_STEP: boundary }, encoding: 'utf8', timeout: 15000,
      });
      assert.equal(child.status, 91, child.stderr || String(child.error));
      await lifecycle.recoverSessionLifecycle(sessionsPath);
      // Recovery is idempotent and all persisted conversation identities still route.
      await lifecycle.recoverSessionLifecycle(sessionsPath);
      const data = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
      const installed = ['sessions:installed', 'journal:registered',
        'sessions:retired', 'journal:committed'].includes(boundary.replace(/:temp$/, '')) &&
        boundary !== 'sessions:installed:temp';
      assert.equal(data.sessions[0].id, installed ? 'new-session' : 'old-session');
      if (installed) {
        assert.equal(data.metadata.retiredSessions[0].retirementJournalState, 'committed');
        assert.equal(lifecycle.resolveSession(data, 0, 'old-session').debugPort, 19101);
      }
      for (const file of [chatPath, geminiPath]) {
        const item = Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).conversations)[0];
        assert.equal(lifecycle.resolveSession(data, item.session, item.sessionId || null).id, 'old-session');
      }
    });
  }

  for (const boundary of ['recovery:sessions:temp', 'recovery:sessions',
    'recovery:journal:temp', 'recovery:journal']) {
    it('restarts recovery after process death at ' + boundary, async () => {
      const { spawnSync } = require('node:child_process');
      const moduleUrl = require('node:url').pathToFileURL(
        path.resolve(__dirname, '../src/textgenhub/webui/chatgpt/lib/session-lifecycle.js')
      ).href;
      const run = script => spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        env: { ...process.env, CRASH_STEP: boundary }, encoding: 'utf8', timeout: 15000,
      });
      const crash = run(`
        import { initializeSession } from ${JSON.stringify(moduleUrl)};
        const sessionsPath = process.env.TEXTGENHUB_SESSIONS_FILE;
        await initializeSession({
          sessionsPath, requestedIndex: 0,
          createCandidate: async index => ({
            session: { index, id: 'new-session', debugPort: 19102,
              userDataDir: sessionsPath + '.new-profile' },
            launch: async () => ({ browser: { disconnect: async () => {} }, page: {} }),
          }),
          authenticate: async () => {},
          afterDurableWrite: step => { if (step === 'sessions:installed') process.exit(91); },
        });
      `);
      assert.equal(crash.status, 91, crash.stderr);
      const recovery = run(`
        import { recoverSessionLifecycle } from ${JSON.stringify(moduleUrl)};
        await recoverSessionLifecycle(process.env.TEXTGENHUB_SESSIONS_FILE, {
          afterDurableWrite: step => { if (step === process.env.CRASH_STEP) process.exit(91); },
        });
      `);
      assert.equal(recovery.status, 91, recovery.stderr);
      await lifecycle.recoverSessionLifecycle(sessionsPath);
      const data = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
      assert.equal(data.sessions[0].id, 'new-session');
      assert.equal(data.metadata.retiredSessions[0].retirementJournalState, 'committed');
    });
  }

  it('rejects a candidate that reuses a retired session port', async () => {
    const data = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
    data.metadata.retiredSessions = [{ session: {
      index: 1, id: 'retired-session', debugPort: 19103, userDataDir: path.join(dir, 'retired'),
    } }];
    fs.writeFileSync(sessionsPath, JSON.stringify(data));
    await assert.rejects(lifecycle.initializeSession({
      sessionsPath,
      requestedIndex: 0,
      ensureRegistry: () => {},
      createCandidate: async index => ({
        session: {
          index, id: 'new-session', debugPort: 19103,
          userDataDir: path.join(dir, 'profile-new'),
        },
        launch: async () => ({ browser: { disconnect: async () => {} }, page: {} }),
      }),
      authenticate: async () => {},
    }), /conflicts with a registered or retired session/);
    assert.equal(JSON.parse(fs.readFileSync(sessionsPath, 'utf8')).sessions[0].id, 'old-session');
  });

  it('fails closed on ambiguous retirement metadata without rewriting it', async () => {
    const data = JSON.parse(fs.readFileSync(sessionsPath, 'utf8'));
    data.metadata.retiredSessions = { session: { id: 'unknown' } };
    fs.writeFileSync(sessionsPath, JSON.stringify(data));
    let candidateCreated = false;
    await assert.rejects(lifecycle.initializeSession({
      sessionsPath,
      requestedIndex: 0,
      ensureRegistry: () => {},
      createCandidate: async () => {
        candidateCreated = true;
        throw new Error('candidate should not be created');
      },
      authenticate: async () => {},
    }), /retirement metadata is ambiguous/);
    assert.equal(candidateCreated, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(sessionsPath, 'utf8')).metadata.retiredSessions,
      { session: { id: 'unknown' } });
  });
});

describe('legacy registry endpoint ownership', () => {
  it('rejects duplicate ports even for explicitly pinned identities', async () => {
    const { resolveSession } = await import('../src/textgenhub/webui/chatgpt/lib/session-lifecycle.js');
    const data = { sessions: [
      { index: 0, id: 'a', debugPort: 9222, userDataDir: '/a' },
      { index: 10, id: 'b', debugPort: 9222, userDataDir: '/b' },
      { index: null, id: 'translation-session-delivery', debugPort: 9223, userDataDir: '/translation' }
    ] };
    assert.throws(() => resolveSession(data, 0), /port ownership/);
    assert.throws(() => resolveSession(data, 10, 'b'), /port ownership/);
    assert.equal(resolveSession(data, null, 'translation-session-delivery').id, 'translation-session-delivery');
    assert.throws(() => resolveSession(data, 9), /missing or ambiguous/);
  });
});
