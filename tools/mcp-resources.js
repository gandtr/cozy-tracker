/**
 * The MCP server's resources (read-only files of the package: the format guide, the docs, the
 * schemas, the examples) and prompts (compose_song, revise_song). Node only; no protocol here.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT } from './mcp-workspace.js';

const MD = 'text/markdown', JSON_TYPE = 'application/json', JS = 'text/javascript';

/** The part of AGENTS.md a model needs to write songs: from "## Song format" to "## Verifying a change". */
function formatGuide() {
  const text = fs.readFileSync(path.join(PACKAGE_ROOT, 'AGENTS.md'), 'utf8');
  const start = text.indexOf('\n## Song format'), end = text.indexOf('\n## Verifying a change');
  const part = start >= 0 && end > start ? text.slice(start + 1, end) : text;
  return '# cozy-tracker song format\n\n'
    + 'From the package\'s AGENTS.md. Through the MCP server, the commands it names are tools: json2it, json2mod, json2sid '
    + 'and json2midi are build_song; lint.js is lint_song; render.js is render_song (render_wav when it writes the WAV); analyze.js is analyze_module; '
    + 'adaptive-check.js is check_adaptive; song-diff.js is diff_songs; loudness.js is compare_loudness; it2json.js is '
    + 'import_module; `listen.js status` is listening_status. Paths are relative to the workspace.\n\n' + part;
}

const file = (rel) => () => fs.readFileSync(path.join(PACKAGE_ROOT, rel), 'utf8');

/** uri, name, title, description, mimeType, and read() → text. */
export const RESOURCES = [
  { uri: 'cozy://guide/format', name: 'format-guide', title: 'Song format guide', mimeType: MD, read: formatGuide,
    description: 'The song JSON format (events, samples, presets, generators, adaptive blocks, other targets). Read it before writing or changing a song.' },
  { uri: 'cozy://docs/composing', name: 'composing', title: 'Composing guide', mimeType: MD, read: file('docs/composing.md'),
    description: 'Planning a piece, harmony, register, melody, mix balance, 4-channel MOD discipline and the build-check loop.' },
  { uri: 'cozy://docs/sound-library', name: 'sound-library', title: 'Sound library catalog', mimeType: MD, read: file('docs/sound-library.md'),
    description: 'Every synthesized preset with its mode, range, sound and how to play it.' },
  { uri: 'cozy://docs/adaptive-check', name: 'adaptive-check', title: 'Adaptive check guide', mimeType: MD, read: file('docs/adaptive-check.md'),
    description: 'What check_adaptive renders and measures for an adaptive song, and how to read its findings.' },
  { uri: 'cozy://schema/song', name: 'song-schema', title: 'Song JSON Schema', mimeType: JSON_TYPE, read: file('schema/song.schema.json'),
    description: 'The JSON Schema (draft 2020-12) of a song file.' },
  { uri: 'cozy://schema/manifest', name: 'manifest-schema', title: 'Adaptive manifest JSON Schema', mimeType: JSON_TYPE, read: file('schema/manifest.schema.json'),
    description: 'The JSON Schema of the .cozy.json adaptive manifest a build writes beside the module.' },
  { uri: 'cozy://examples/lantern-walk/song', name: 'lantern-walk-song', title: 'Example song: Lantern Walk', mimeType: JSON_TYPE, read: file('songs/lantern_walk.json'),
    description: 'A complete, portable four-channel song (G major, 118 BPM) that uses only synth samples.' },
  { uri: 'cozy://examples/lantern-walk/generator', name: 'lantern-walk-generator', title: 'Example generator: Lantern Walk', mimeType: JS, read: file('songs/lantern_walk.gen.js'),
    description: 'The generator script that writes the Lantern Walk song, with its plan as a comment: the worked example of composing.' },
  { uri: 'cozy://examples/lib', name: 'generator-helpers', title: 'Generator helpers (songs/lib.js)', mimeType: JS, read: file('songs/lib.js'),
    description: 'The helpers generators import: nn, ns, up, mel, echo, echoChannel, merge, writeSong.' },
  { uri: 'cozy://examples/adaptive-starter/song', name: 'adaptive-starter-song', title: 'Example adaptive song', mimeType: JSON_TYPE, read: file('examples/adaptive-starter/song.json'),
    description: 'A complete adaptive song: layers that follow intensity and sections a game jumps between.' },
  { uri: 'cozy://examples/adaptive-starter/generator', name: 'adaptive-starter-generator', title: 'Example adaptive generator', mimeType: JS, read: file('examples/adaptive-starter/song.gen.js'),
    description: 'The generator of the adaptive starter song.' },
];

export function readResource(uri) {
  const r = RESOURCES.find((x) => x.uri === uri);
  return r ? { uri: r.uri, mimeType: r.mimeType, text: r.read() } : null;
}

// ---- prompts ----------------------------------------------------------------------------------

const embedded = (uri) => ({ role: 'user', content: { type: 'resource', resource: readResource(uri) } });
const say = (text) => ({ role: 'user', content: { type: 'text', text } });

const TARGET = {
  it: 'The target is an Impulse Tracker module (build_song format "it").',
  mod: 'The target is an Amiga ProTracker MOD (build_song format "mod"): arrange for exactly 4 channels and keep arpeggios within 8 semitones; '
    + 'section 6 of the composing guide is the discipline. Read the exporter\'s report and the mod-check output that build_song returns: they list everything dropped or approximated.',
  sid: 'The target is a Commodore 64 SID (build_song format "sid"): the song has a `sid` object, at most 3 channels, and SID instruments instead of samples (see "Other targets" in the format guide).',
  midi: 'The target is MIDI for a DAW (build_song format "midi"): the song is still an ordinary song; the build reports what MIDI could not carry.',
};

const yes = (v) => /^(y|yes|true|1|adaptive)$/i.test(String(v ?? '').trim());

/** name, title, description, arguments, and get(args) → { description, messages }; throws Error on a bad argument. */
export const PROMPTS = [
  {
    name: 'compose_song',
    title: 'Compose a song',
    description: 'Compose an original cozy-tracker song from a brief, then build and check it with this server\'s tools.',
    arguments: [
      { name: 'brief', title: 'Brief', description: 'What the music is for and how it should feel.', required: true },
      { name: 'style', title: 'Style', description: 'Genre, instrumentation or references (optional).' },
      { name: 'length', title: 'Length', description: 'Target length, for example "60 seconds" (optional; the guide suggests 45–90 s).' },
      { name: 'adaptive', title: 'Adaptive', description: '"yes" for an adaptive song with layers and sections for a game (default no).' },
      { name: 'format', title: 'Target format', description: 'it (default), mod, sid or midi.' },
      { name: 'path', title: 'Song path', description: 'Where to save the song in the workspace (default songs/<name>.json).' },
    ],
    get(a) {
      const format = (a.format ?? 'it').trim().toLowerCase() || 'it';
      if (!TARGET[format]) throw new Error(`format: expected it, mod, sid or midi, not ${JSON.stringify(a.format)}`);
      const adaptive = yes(a.adaptive);
      const steps = [
        `Compose an original song for cozy-tracker.\n\nBrief: ${a.brief}`,
        a.style ? `Style: ${a.style}` : null,
        `Length: ${a.length || 'aim for 45–90 s, typically 4–8 distinct patterns reused through `order`'}`,
        TARGET[format],
        adaptive ? 'Make it adaptive: add an `adaptive` block with layers and sections (see "Adaptive songs" in the format guide, and the resource '
          + 'cozy://examples/adaptive-starter/song for a complete example). Give each instrument that should drop in and out its own channel; end each '
          + 'section\'s last pattern cleanly, and start each section\'s first row with a note or a cut on the channels that matter.' : null,
        'The format guide and the composing guide are above. Choose instruments from the sound library with list_presets and describe_preset '
          + '(each preset\'s range and articulation). Plan before writing notes, as the composing guide\'s first section says: key and scale, tempo and '
          + 'grid (a row lasts ticks × 2.5 / bpm seconds), length, form, and what each channel does; prevent clashes by construction with a chord '
          + 'progression per bar, and give each voice its own register.',
        `Then work in this loop until it is clean:
1. Write the song. If you have file and shell tools, write a generator in the project (songs/<name>.gen.js, starting from a copy of the Lantern Walk generator, with the helpers copied to songs/lib.js if the project lacks them) and run it there, never from a temporary folder; otherwise save the JSON with save_song${a.path ? ` at ${a.path}` : ''}.
2. validate_song: fix every error.
3. lint_song: read every warning, and the limitations (what the simulation could not model).
4. build_song${format === 'it' ? '' : ` with format "${format}"`}: read the converter's report.
5. ${format === 'sid' ? 'render_song does not render SID songs: say that the SID build was not rendered, and rely on build_song\'s report.' : `render_song${format === 'midi' ? ' (on the song, which it compiles in memory)' : ''}: the length is what you planned, the peak is below 1.0 with no clipped samples, and the RMS is not near silence. Use solo or mute to check one part.`}
6. analyze_module with a pattern number when you need to see what was written.${adaptive ? '\n7. check_adaptive: every section, layer level and transition; read the waits and seams it reports.' : ''}
Finally, call listening_status and report what you ran and what it printed. Nobody has listened to a new song: lint results and levels do not establish musical quality, so say that no one has listened yet rather than claiming it sounds good.`,
      ].filter(Boolean);
      return {
        description: `Compose ${adaptive ? 'an adaptive' : 'a'} song (${format}) from a brief`,
        messages: [embedded('cozy://guide/format'), embedded('cozy://docs/composing'), say(steps.join('\n\n'))],
      };
    },
  },
  {
    name: 'revise_song',
    title: 'Revise a song',
    description: 'Revise an existing cozy-tracker song, then check that only the intended change was made.',
    arguments: [
      { name: 'path', title: 'Song path', description: 'The song JSON file, relative to the workspace.', required: true },
      { name: 'change', title: 'Change', description: 'What to change, musically.', required: true },
    ],
    get(a) {
      const p = a.path.trim();
      const base = p.replace(/\.json$/i, '');
      const text = `Revise the cozy-tracker song ${p}: ${a.change}

The format guide is above; the composing guide is the resource cozy://docs/composing.

1. Read the song (your file tools, or read_song). If a generator ${base}.gen.js is beside it, the song is authored there: edit the generator and run it, and never hand-patch the generated JSON alone (save_song refuses to write over it).
2. Keep the current version to compare against: save_song it unchanged to build/${path.posix.basename(base)}.before.json (overwrite: true), or copy it with your own tools.
3. Make only the change asked for, then validate_song and lint_song (read every warning).
4. diff_songs with old build/${path.posix.basename(base)}.before.json and new ${p}: confirm that only what you meant to change is reported.
5. build_song (format "sid" for a song with a \`sid\` object), then render_song: the length is what you intended, the peak is below 1.0 with no clipped samples, and the RMS is not near silence. render_song does not render SID songs: for a SID song, rely on validate_song, lint_song and build_song's report, and say that the revision was not rendered. If the song is adaptive, check_adaptive.
6. listening_status on ${p}: the revised build has not been heard by anyone. Report what you ran and what it printed, and say plainly that no one has listened to the revision.`;
      return { description: `Revise ${p}`, messages: [embedded('cozy://guide/format'), say(text)] };
    },
  },
];
