const assert = require('node:assert/strict');
describe('Gemini managed tabs', () => {
  it('closes only recorded terminal tabs and preserves active and unrelated tabs', async () => {
    const { closeObsolete, closeLegacy } = await import('../src/textgenhub/webui/gemini/managed-tabs.js');
    const page = (id, url) => ({
      closed: false, url: () => url, $eval: async () => false,
      createCDPSession: async () => ({ send: async () => ({ targetInfo: { targetId: id } }), detach: async () => {} }),
      close: async function () { this.closed = true; }
    });
    const pages = [page('done', 'https://gemini.google.com/app/abcdef1234567890'),
      page('active', 'https://gemini.google.com/app/abcdef1234567891'),
      page('user', 'https://gemini.google.com/app/abcdef1234567892'),
      page('moved', 'https://example.com/')];
    const tabs = { done: { handle: 'a', session: 0 }, active: { handle: 'b', session: 0 }, moved: { handle: 'a', session: 0 } };
    const conversations = { a: { conversationId: 'abcdef1234567890', requests: { r: { state: 'completed' } } },
      b: { requests: { r: { state: 'generating' } } } };
    assert.deepEqual(await closeObsolete({ pages: async () => pages }, tabs, conversations, 0), ['done']);
    assert.deepEqual(pages.map(p => p.closed), [true, false, false, false]);
    const legacy = pages[2];
    legacy.evaluate = async () => ({ url: legacy.url(), generating: false,
      turns: [{ role: 'assistant', finished: true, text: 'answer' }] });
    const records = { c: { session: 0, conversationId: 'abcdef1234567892', requests: { r: { state: 'completed' } } } };
    legacy.$eval = async () => true;
    assert.deepEqual(await closeLegacy({ pages: async () => [legacy] }, {}, records, 0, () => {}), []);
    legacy.$eval = async () => false;
    assert.deepEqual(await closeLegacy({ pages: async () => [legacy] }, {}, records, 0, () => {}), ['user']);
  });

  it('does not close a tab pinned to a retired session with a reused index', async () => {
    const { closeObsolete } = await import('../src/textgenhub/webui/gemini/managed-tabs.js');
    const page = {
      closed: false,
      url: () => 'https://gemini.google.com/app/abcdef1234567890',
      $eval: async () => false,
      createCDPSession: async () => ({
        send: async () => ({ targetInfo: { targetId: 'old-tab' } }),
        detach: async () => {},
      }),
      close: async function () { this.closed = true; },
    };
    const tabs = { 'old-tab': { handle: 'h', session: 0, sessionId: 'old-session' } };
    const conversations = { h: { handle: 'h', session: 0, sessionId: 'old-session',
      conversationId: 'abcdef1234567890', requests: {} } };
    assert.deepEqual(await closeObsolete(
      { pages: async () => [page] }, tabs, conversations,
      { index: 0, id: 'new-session' },
    ), []);
    assert.equal(page.closed, false);
  });
});
