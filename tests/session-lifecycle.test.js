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
