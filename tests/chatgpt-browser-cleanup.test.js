const assert = require('node:assert/strict');

describe('Browser ownership cleanup', function () {
  let cleanup;
  before(async () => {
    ({ cleanupBrowser: cleanup } = await import('../src/textgenhub/webui/chatgpt/lib/browser-cleanup.js'));
  });

  it('detaches from an existing session without closing it', async () => {
    const calls = [];
    await cleanup({ close: async () => calls.push('close'), disconnect: async () => calls.push('disconnect') });
    assert.deepEqual(calls, ['disconnect']);
  });

  it('closes the owned browser and detaches if closing fails', async () => {
    const calls = [];
    const browser = { disconnect: async () => calls.push('disconnect') };
    await cleanup(browser, async () => calls.push('close-owned'));
    await cleanup(browser, async () => { throw Error('close failed'); });
    assert.deepEqual(calls, ['close-owned', 'disconnect']);
  });
});
