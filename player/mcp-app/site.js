/**
 * The panel's one link: the project site. The panel is a sandboxed frame, so it asks the host
 * first, then tries a window of its own, then shows the address to copy:
 *
 * 1. `ui/open-link` (MCP Apps 2026-01-26, "MCP Apps Specific Messages", Requests (View → Host):
 *    params `{ url }`, result `{}`, error -32000 when the host or the person refuses; the host
 *    advertises it as `hostCapabilities.openLinks` and "SHOULD open the URL in the user's default
 *    browser or a new tab").
 * 2. `window.open(url, '_blank')`, which a sandbox without `allow-popups`, or a click whose user
 *    activation has expired, answers with null. It never throws out of here.
 * 3. Neither: the caller shows the address as selectable text.
 *
 * The URL is this constant and nothing else: openSite takes no URL, so nothing from a song, a
 * module or a tool result can ever be opened. tools/mcp-app.js inlines this file into the ui://
 * resource; tests run it headlessly.
 */

export const SITE_URL = 'https://tracker.coze.org/';
export const SITE_LABEL = 'tracker.coze.org';

/**
 * Open the project site. `request(method, params, opts)` is the bridge's; `openWindow` is
 * window.open (or null when there is none). Resolves (never rejects) to
 * { via: 'host' | 'window' | null, host, window }: what each step answered, for the diagnostics.
 * via null: show the address to copy.
 */
export async function openSite({ request, openWindow = null, advertised = false, timeoutMs = 8000 } = {}) {
  const out = { via: null, advertised, host: null, window: null };
  if (typeof request === 'function') {
    try {
      const r = await request('ui/open-link', { url: SITE_URL }, { timeoutMs });
      if (r && r.isError) out.host = 'the host answered isError';
      else { out.host = 'accepted'; out.via = 'host'; return out; }
    } catch (e) { out.host = `refused: ${e && e.message ? String(e.message).slice(0, 160) : String(e)}`; }
  } else out.host = 'no host';
  if (typeof openWindow === 'function') {
    try {
      const w = openWindow(SITE_URL, '_blank');
      if (w) {
        try { w.opener = null; } catch { /* a cross-origin window may refuse it */ }
        out.window = 'opened';
        out.via = 'window';
        return out;
      }
      out.window = 'blocked (window.open returned null: the sandbox has no allow-popups, or the click is too old)';
    } catch (e) { out.window = `blocked (${e && e.name ? e.name : 'error'}${e && e.message ? `: ${String(e.message).slice(0, 120)}` : ''})`; }
  } else out.window = 'not available';
  return out;
}
