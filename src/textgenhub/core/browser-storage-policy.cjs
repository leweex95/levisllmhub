'use strict';

const DEFAULT_CACHE_BYTES = 512 * 1024 * 1024;
const MODEL_DOWNLOAD_FEATURES = ['OptimizationHints', 'OptimizationGuideOnDeviceModel'];

function cacheBudgetBytes(env = process.env) {
  const parsed = Number(env.TEXTGENHUB_BROWSER_CACHE_BUDGET_BYTES);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_CACHE_BYTES;
}

function applyBrowserStoragePolicy(args, env = process.env) {
  const output = [...args];
  const budget = cacheBudgetBytes(env);
  for (const [name, value] of [
    ['--disk-cache-size=', `--disk-cache-size=${budget}`],
    ['--media-cache-size=', `--media-cache-size=${budget}`],
  ]) {
    const index = output.findIndex((arg) => arg.startsWith(name));
    if (index >= 0) output[index] = value;
    else output.push(value);
  }

  // This is process-scoped and leaves user/system Chrome policy untouched.
  // Chrome's supported GenAILocalFoundationalModelSettings policy is global,
  // not per-profile, and disabling it can remove models from unrelated profiles.
  if (env.TEXTGENHUB_DISABLE_ON_DEVICE_AI_MODELS !== '0') {
    const indexes = [];
    const existing = [];
    output.forEach((arg, index) => {
      if (!arg.startsWith('--disable-features=')) return;
      indexes.push(index);
      existing.push(...arg.slice('--disable-features='.length).split(','));
    });
    const features = [...new Set([...existing.filter(Boolean), ...MODEL_DOWNLOAD_FEATURES])];
    const flag = `--disable-features=${features.join(',')}`;
    if (indexes.length) {
      output[indexes[0]] = flag;
      for (const index of indexes.slice(1).reverse()) output.splice(index, 1);
    } else output.push(flag);
  }
  return output;
}

module.exports = { DEFAULT_CACHE_BYTES, cacheBudgetBytes, applyBrowserStoragePolicy };
