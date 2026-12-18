/**
 * The player panel's look, without the DOM: which theme applies, where the person's choice is
 * kept, and the channel colours for the grid. tools/mcp-app.js inlines this file into the ui://
 * resource (its `export`s bound in a scope of its own); tests run it headlessly.
 *
 * Theme: the person's choice (auto, light, dark) wins; on auto the host's `hostContext.theme`
 * (MCP Apps "Host Context": "light" | "dark") decides, then `prefers-color-scheme`, then dark (the
 * tracker's own look). The choice is kept in localStorage when the sandbox allows it, else for
 * the panel's lifetime only; a blocked storage never throws, and says why.
 *
 * Channel colours: the browser tracker's (player/tracker.js `chColor`: hue (i * 47 + 190) mod
 * 360, saturation 75 %, lightness 65 %), moved in lightness only as far as WCAG 2.2 AA asks
 * (4.5:1) against every grid background the text sits on in that theme. Same hues, both themes.
 */

export const THEME_CHOICES = ['auto', 'light', 'dark'];
export const THEME_KEY = 'cozy-tracker.panel.theme';

/** The theme to show: 'light' or 'dark'. */
export function resolveTheme({ choice = 'auto', host = null, system = null } = {}) {
  if (choice === 'light' || choice === 'dark') return choice;
  if (host === 'light' || host === 'dark') return host;
  if (system === 'light' || system === 'dark') return system;
  return 'dark';
}

/**
 * Where the choice is kept. `storage()` returns the Storage to use (window.localStorage); it may
 * throw (an opaque or storage-blocked sandbox), return null, or throw on getItem or setItem.
 * `status` says what happened, for the diagnostics; the choice always lives in memory too.
 */
export function createThemeStore(storage) {
  let memory = 'auto';
  let status = 'not tried';
  const get = () => {
    try {
      const s = storage();
      if (!s) { status = 'unavailable (no localStorage)'; return null; }
      return s;
    } catch (e) { status = `blocked (${errName(e)})`; return null; }
  };
  return {
    load() {
      const s = get();
      if (!s) return memory;
      try {
        const v = s.getItem(THEME_KEY);
        status = 'available';
        if (THEME_CHOICES.includes(v)) memory = v;
      } catch (e) { status = `blocked on read (${errName(e)})`; }
      return memory;
    },
    save(choice) {
      if (!THEME_CHOICES.includes(choice)) return false;
      memory = choice;
      const s = get();
      if (!s) return false;
      try {
        if (choice === 'auto') s.removeItem(THEME_KEY); else s.setItem(THEME_KEY, choice);
        status = 'available';
        return true;
      } catch (e) { status = `blocked on write (${errName(e)})`; return false; }
    },
    get choice() { return memory; },
    get status() { return status; },
  };
}
const errName = (e) => (e && e.name ? `${e.name}${e.message ? `: ${String(e.message).slice(0, 120)}` : ''}` : String(e));

// ---- colour ---------------------------------------------------------------------------------------

const hex2rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lin = (v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
/** WCAG 2.2 relative luminance of '#rrggbb'. */
export const luminance = (hex) => { const [r, g, b] = hex2rgb(hex).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
/** WCAG 2.2 contrast ratio of two '#rrggbb' colours. */
export function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}
/** '#rrggbb' of an HSL colour (h degrees, s and l 0..100). */
export function hsl(h, s, l) {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))));
  return `#${[f(0), f(8), f(4)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}
/** A translucent colour over an opaque one, as '#rrggbb'. */
export function over(top, alpha, base) {
  const t = hex2rgb(top), b = hex2rgb(base);
  return `#${t.map((v, i) => Math.round(v * alpha + b[i] * (1 - alpha)).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The grid's backgrounds in each theme (view.css uses the same values): the cell background, the
 * beat and bar rows, the playing row, and the edit cursor. Channel colours meet 4.5:1 on all.
 */
export const GRID_BACKGROUNDS = {
  // cell, beat row (white 3 % over the cell), bar row (6 %), playing row (#4fc1ff 16 %), edit cursor (#e0a458 18 %)
  dark: ['#11141c', '#181b23', '#1f222a', '#1b3040', '#362e27'],
  // cell, beat row (#1b2440 3.5 %), bar row (7 %), playing row (#0a6ea8 12 %), edit cursor (#a8620f 14 %)
  light: ['#ffffff', '#f7f7f8', '#eff0f2', '#e2eef5', '#f3e9dd'],
};

export const hue = (i) => (i * 47 + 190) % 360;

/** Channel text is small mono type on tinted rows: hold it to 7:1 (WCAG AAA), not the 4.5:1 minimum. */
export const CHANNEL_CONTRAST = 7;

/** A channel's colour in a theme: the tracker's hue and saturation, its lightness moved only as far as that needs. */
export function channelColor(i, theme) {
  const bgs = GRID_BACKGROUNDS[theme === 'light' ? 'light' : 'dark'];
  const ok = (c) => bgs.every((b) => contrast(c, b) >= CHANNEL_CONTRAST);
  if (theme === 'light') {
    for (let l = 65; l >= 10; l -= 1) { const c = hsl(hue(i), 75, l); if (ok(c)) return c; }
    return '#000000';
  }
  for (let l = 65; l <= 95; l += 1) { const c = hsl(hue(i), 75, l); if (ok(c)) return c; }
  return '#ffffff';
}

/** CSS that gives each of `n` channels its colour (--chc) in the grid. */
export function channelCss(n, theme) {
  const out = [];
  for (let c = 0; c < n; c++) out.push(`#grid [data-ch="${c}"]{--chc:${channelColor(c, theme)}}`);
  return out.join('\n');
}
