// Close only a browser launched by this invocation. Existing sessions belong to
// the caller and must remain available for subsequent requests.
export async function cleanupBrowser(browser, closeOwned = false) {
  if (!browser) return false;
  if (closeOwned) {
    try { await closeOwned(); return true; } catch { /* Still detach the client. */ }
    await browser.disconnect().catch(() => {});
    return false;
  }
  try { await browser.disconnect(); return true; } catch { return false; }
}
