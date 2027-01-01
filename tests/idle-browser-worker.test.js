import assert from 'node:assert/strict';
import { idleTimeoutMs, remainingIdleMs } from '../src/textgenhub/webui/chatgpt/lib/idle-browser-worker.js';

describe('idle browser activity evidence', () => {
  it('uses the configurable deadline and rejects invalid evidence', () => {
    assert.equal(idleTimeoutMs({}), 600000);
    assert.equal(idleTimeoutMs({ TEXTGENHUB_IDLE_TIMEOUT_SECONDS: '10' }), 10000);
    assert.equal(idleTimeoutMs({ TEXTGENHUB_IDLE_TIMEOUT_SECONDS: '-1' }), 600000);
    const activity = { schema_version: 1, observed_ms: 1000 };
    assert.equal(remainingIdleMs(activity, 2000, 10000), 9000);
    assert.equal(remainingIdleMs(activity, 11000, 10000), 0);
    assert.equal(remainingIdleMs(activity, 999, 10000), null);
    assert.equal(remainingIdleMs({}, 11000, 10000), null);
  });
});
