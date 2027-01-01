const assert = require('node:assert/strict');
const { applyBrowserStoragePolicy } = require('../src/textgenhub/core/browser-storage-policy.cjs');

describe('controlled Chromium storage policy', () => {
  it('sets the configured cache budget and consolidates model-prevention features', () => {
    const args = applyBrowserStoragePolicy([
      '--disk-cache-size=123',
      '--disable-features=TranslateUI',
      '--disable-features=VizDisplayCompositor',
    ], { TEXTGENHUB_BROWSER_CACHE_BUDGET_BYTES: '2048' });
    assert.ok(args.includes('--disk-cache-size=2048'));
    assert.ok(args.includes('--media-cache-size=2048'));
    const disabled = args.filter(arg => arg.startsWith('--disable-features='));
    assert.equal(disabled.length, 1);
    for (const feature of ['TranslateUI', 'VizDisplayCompositor',
      'OptimizationHints', 'OptimizationGuideOnDeviceModel']) {
      assert.ok(disabled[0].includes(feature));
    }
  });

  it('allows an explicit opt-out without removing other Chromium flags', () => {
    const args = applyBrowserStoragePolicy(['--disable-features=TranslateUI'], {
      TEXTGENHUB_BROWSER_CACHE_BUDGET_BYTES: '0',
      TEXTGENHUB_DISABLE_ON_DEVICE_AI_MODELS: '0',
    });
    assert.ok(args.includes('--disk-cache-size=0'));
    assert.ok(args.includes('--media-cache-size=0'));
    assert.deepEqual(args.filter(arg => arg.startsWith('--disable-features=')),
      ['--disable-features=TranslateUI']);
  });
});
