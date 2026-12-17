/**
 * listen-page — the static page of a listening review (index.html in the review folder): the
 * excerpts as <audio> elements, an OK / Issue choice and a note for each, and a button that
 * saves the choices as verdicts.json for `node tools/listen.js record`. No server, network,
 * external font or script: the page's script is inline, built from the two functions below.
 */

/**
 * The verdict file the page saves, from its form state. Pure: the page and the tests call it.
 * `meta` is { song, build, review? (the review folder) }; `items` is [{ what, choice: 'ok' | 'issue'
 * | null, note, files? (the excerpt's files) }] in page order; `at` (optional) is stamped on every verdict. An excerpt with no choice is left out, and
 * listed in `unanswered`, even when it has a note.
 * @returns {{ file: { format, version, song, build, review?, verdicts: { what, verdict, note, at?, files? }[] }, unanswered: string[] }}
 */
export function verdictsFrom(meta, items, at = null) {
  const verdicts = [], unanswered = [];
  for (const item of items) {
    if (item.choice === 'ok' || item.choice === 'issue') {
      const v = { what: item.what, verdict: item.choice, note: String(item.note ?? '').trim() };
      if (at) v.at = at;
      if (item.files?.length) v.files = item.files;
      verdicts.push(v);
    } else unanswered.push(item.what);
  }
  const file = { format: 'cozy-listen-verdicts', version: 1, song: meta.song, build: meta.build };
  if (meta.review) file.review = meta.review;
  return { file: { ...file, verdicts }, unanswered };
}

// The page's behaviour, run in the browser as `wire(document, META)`. Kept free of anything from
// this module but verdictsFrom, since its source text is copied into the page.
function wire(doc, meta) {
  const audios = [...doc.querySelectorAll('audio')];
  // One excerpt sounds at a time.
  for (const a of audios) a.addEventListener('play', () => { for (const b of audios) if (b !== a && !b.paused) b.pause(); });
  for (const pair of doc.querySelectorAll('[data-pair]')) {
    const side = { before: pair.querySelector('audio[data-role="before"]'), after: pair.querySelector('audio[data-role="after"]') };
    const button = pair.querySelector('button[data-toggle]'), now = pair.querySelector('[data-now]');
    let current = 'before';
    const show = () => {
      const other = current === 'before' ? 'after' : 'before';
      button.textContent = `Switch to ${other}`;
      now.textContent = `Selected: ${current}`;
    };
    for (const role of ['before', 'after']) side[role].addEventListener('play', () => { current = role; show(); });
    button.addEventListener('click', () => {
      const from = side[current], next = current === 'before' ? 'after' : 'before', to = side[next];
      const playing = !from.paused;
      const t = from.currentTime;
      from.pause();
      to.currentTime = Number.isFinite(to.duration) ? Math.min(t, to.duration) : t;
      current = next;
      show();
      if (playing) to.play();
    });
    show();
  }
  const status = doc.getElementById('save-status');
  doc.getElementById('save').addEventListener('click', () => {
    const items = [...doc.querySelectorAll('fieldset[data-what]')].map((f) => ({
      what: f.dataset.what,
      choice: f.querySelector('input[type="radio"]:checked')?.value ?? null,
      note: f.querySelector('textarea').value,
      files: (f.dataset.files || '').split(' ').filter(Boolean),
    }));
    const { file, unanswered } = verdictsFrom(meta, items, new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'));
    if (!file.verdicts.length) { status.textContent = 'Nothing to save: choose OK or Issue for at least one excerpt.'; return; }
    const link = doc.createElement('a');
    link.href = URL.createObjectURL(new Blob([`${JSON.stringify(file, null, 2)}\n`], { type: 'application/json' }));
    link.download = 'verdicts.json';
    doc.body.append(link);
    link.click();
    link.remove();
    const left = unanswered.length ? ` ${unanswered.length} without a choice ${unanswered.length === 1 ? 'was' : 'were'} left out.` : '';
    status.textContent = `Saved ${file.verdicts.length} verdict${file.verdicts.length === 1 ? '' : 's'} as verdicts.json.${left}`;
  });
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** m:ss.s */
export const clock = (seconds) => `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(1).padStart(4, '0')}`;
const dbText = (x) => `${x.toFixed(1)} LUFS`;

function levelText(level) {
  if (!level) return '';
  if (level.reason) return `Not level-matched: ${level.reason}.`;
  if (!level.side) return `Level-matched: the two sides already measure the same (${dbText(level.before)}); no gain applied.`;
  const other = level.side === 'before' ? 'after' : 'before';
  return `Level-matched: ${level.side} lowered by ${(-level.gainDb).toFixed(1)} dB to the ${other}'s integrated loudness ` +
    `(${dbText(level[level.side])} before the gain, ${dbText(level[other])} the ${other}).`;
}

function excerptHtml(x, i) {
  const id = `x${i + 1}`;
  const audio = (f, label) => `<audio controls preload="none" src="${esc(f.file)}" aria-label="${esc(label)}"${f.role === 'single' ? '' : ` data-role="${f.role}"`}></audio>`;
  let body;
  if (x.files.length === 1) {
    body = `<p>${audio(x.files[0], x.title)} <span class="len">${clock(x.files[0].seconds)}</span></p>`;
  } else {
    const [b, a] = x.files;
    body = `<div class="pair" data-pair>
${x.diffLine ? `<p class="diff"><code>${esc(x.diffLine)}</code></p>\n` : ''}<p>Before: ${audio(b, `${x.title}, before`)} <span class="len">${clock(b.seconds)}</span></p>
<p>After: ${audio(a, `${x.title}, after`)} <span class="len">${clock(a.seconds)}</span></p>
<p><button type="button" data-toggle>Switch to after</button> <span data-now aria-live="polite">Selected: before</span></p>
<p class="small">${esc(levelText(x.level))}</p>
</div>`;
  }
  return `<li><article aria-labelledby="${id}-h">
<h2 id="${id}-h">${esc(x.title)}</h2>
<p class="detail">${esc(x.detail)}</p>
${body}
<fieldset data-what="${esc(x.what)}" data-files="${esc(x.files.map((f) => f.file).join(' '))}"><legend>Your verdict on: ${esc(x.title)}</legend>
<label><input type="radio" name="${id}-v" value="ok"> OK</label>
<label><input type="radio" name="${id}-v" value="issue"> Issue</label>
<label class="note" for="${id}-n">Note (optional)</label>
<textarea id="${id}-n" rows="2"></textarea>
</fieldset>
</article></li>`;
}

const CSS = `:root { --fg: #1b1b1b; --bg: #fbfaf6; --muted: #4a4a4a; --accent: #1d4f91; --line: #8c8c8c; color-scheme: light dark; }
@media (prefers-color-scheme: dark) { :root { --fg: #ececec; --bg: #151515; --muted: #b9b9b9; --accent: #9cc3ff; --line: #6f6f6f; } }
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; } }
body { margin: 0; background: var(--bg); color: var(--fg); font: 1rem/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 52rem; margin: 0 auto; padding: 1.5rem 1rem 4rem; }
h1 { font-size: 1.6rem; margin: 0 0 .5rem; }
h2 { font-size: 1.15rem; margin: 0 0 .25rem; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .9em; overflow-wrap: anywhere; }
.detail, .small, .len, dt { color: var(--muted); }
.small { font-size: .9rem; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: .25rem 1rem; }
dd { margin: 0; }
ol { list-style: none; padding: 0; }
article { border-top: 1px solid var(--line); padding: 1rem 0; }
audio { vertical-align: middle; max-width: 100%; }
fieldset { border: 1px solid var(--line); border-radius: 4px; margin: .5rem 0 0; }
legend { padding: 0 .25rem; }
fieldset label { margin-right: 1rem; }
label.note { display: block; margin-top: .5rem; }
textarea { width: 100%; box-sizing: border-box; font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--line); }
button { font: inherit; color: var(--bg); background: var(--accent); border: 0; border-radius: 4px; padding: .4rem .9rem; cursor: pointer; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
.save { border-top: 1px solid var(--line); padding-top: 1rem; }`;

/**
 * The page. `meta`: { title, song, build, kind, against (text or null), summary (the diff's
 * summary or null), notes: string[], maxSeconds, seconds (audio in the folder) }; `excerpts`:
 * [{ what, title, detail, files: [{ role, file, seconds }], level?, diffLine? }]; `leftOut`:
 * [{ what, title, reason, seconds }]. Deterministic: no dates or times.
 */
export function pageHtml(meta, excerpts, leftOut) {
  const META = JSON.stringify({ song: meta.song, build: meta.build, ...(meta.review ? { review: meta.review } : {}) }).replace(/</g, '\\u003c');
  const facts = [
    ['Song', `<code>${esc(meta.song)}</code>`],
    ['Build', `<code>${esc(meta.build)}</code> (SHA-256 of the compiled ${esc(meta.kind)} module: the build you hear)`],
    ...(meta.against ? [['Compared with', esc(meta.against)]] : []),
    ['Audio', `${excerpts.length} excerpt${excerpts.length === 1 ? '' : 's'}, ${clock(meta.seconds)} in all (limit ${clock(meta.maxSeconds)})`],
  ];
  const summary = meta.summary ? `<section aria-labelledby="diff-h"><h2 id="diff-h">What changed</h2><p><code>${esc(meta.summary)}</code></p></section>\n` : '';
  const notes = meta.notes.length ? `<ul class="notes">${meta.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>\n` : '';
  const left = leftOut.length ? `<section aria-labelledby="left-h"><h2 id="left-h">Left out</h2>
<ul>${leftOut.map((l) => `<li>${esc(l.title)} (<code>${esc(l.what)}</code>${l.seconds ? `, ${clock(l.seconds)}` : ''}): ${esc(l.reason)}</li>`).join('\n')}</ul></section>\n` : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Listening review: ${esc(meta.title)}</title>
<style>
${CSS}
</style>
</head>
<body>
<main>
<h1>Listening review: ${esc(meta.title)}</h1>
<p>Listen to each excerpt and choose OK or Issue; a note is optional. Excerpts you leave without a choice are not saved.
When you are done, save the verdicts and record them with <code>node tools/listen.js record verdicts.json</code>.
The excerpts are rendered offline through libopenmpt, the engine the player uses; a computer made them and nobody has listened to them yet.</p>
<dl>
${facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('\n')}
</dl>
${summary}${notes}<ol>
${excerpts.map(excerptHtml).join('\n')}
</ol>
${left}<section class="save" aria-labelledby="save-h">
<h2 id="save-h">Save</h2>
<p><button type="button" id="save">Save verdicts</button></p>
<p id="save-status" role="status"></p>
<p class="small">The file holds this page's build hash; <code>record</code> refuses it once the song builds differently.</p>
</section>
</main>
<script>
${verdictsFrom.toString()}
${wire.toString()}
wire(document, ${META});
</script>
</body>
</html>
`;
}
