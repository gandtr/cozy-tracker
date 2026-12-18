# Submitting the plugin to Anthropic's directory

Notes for the maintainer on listing the Cozy Tracker plugin ([plugin.md](plugin.md)) in
Anthropic's plugin directory. Nothing here has been submitted. The sources are Anthropic's
[plugin pre-submission checklist](https://claude.com/docs/plugins/pre-submission-checklist),
[Submit your plugin](https://claude.com/docs/plugins/submit) and
[Publish to the directory](https://claude.com/docs/directory/publish), as read on 2026-12-18.
They change: read them again before submitting.

## The local check

`claude plugin validate .` passes, and so does `claude plugin validate . --profile directory`
(a subset of the directory's checks; Claude Code 2.1.348). The directory runs more checks, a
security scan and a policy review that the command does not.

## The checklist, item by item

Result words are the checklist's: **Blocks** stops a submission, **Will be refused** is refused
by the scan after submitting, **Policy hold** sends a version to a reviewer, **Warning** and
**Note** need nothing. Status: *pass*, *flagged* (the directory will report it; the result it
gives is in brackets), or *owner* (only the maintainer can check or do it).

### Repository and folder layout

| Rule | Status |
|---|---|
| The submitted folder holds `.claude-plugin/plugin.json` | pass: the repository root |
| One plugin per submission | pass: the marketplace lists one plugin, the root |
| Everything a server or script uses is inside the plugin folder; no `..` | pass: the server is `tools/mcp-server.js` under `${CLAUDE_PLUGIN_ROOT}` |
| Regular files, not symbolic links, submodules or LFS pointers | flagged [Warning]: `CLAUDE.md` is a symbolic link to `AGENTS.md`. The plugin does not load it, which the checklist treats as a warning rather than a block. |
| No `.DS_Store`, `Thumbs.db`, `desktop.ini`, `__MACOSX` | pass: none tracked (`.DS_Store` is in `.gitignore`) |
| File names valid on Windows and macOS, none differing only by case | pass |
| Folder names on the path use letters, digits, dots, hyphens, underscores | pass: the plugin is the root |
| No `export-ignore`, `export-subst` or content filters in `.gitattributes` | pass: there is no `.gitattributes` |
| Under 50 MiB as GitHub archives it, 256 MiB unpacked, fewer than 10,000 files, every file under 5 MiB | pass: about 13.5 MB archived, under 300 files, the largest file 1.5 MB |

### Manifest and name

| Rule | Status |
|---|---|
| `name` of lowercase letters, digits and hyphens | pass: `cozy-tracker` |
| A distinctive name, no reserved word, nothing that looks official | pass, as far as can be checked offline |
| No other organization's plugin uses the name | owner: the portal checks it |
| `name`, `displayName` and `author.name` not mistakable for another brand | owner: a reviewer may look at it |
| `displayName` and `author.name` in one writing system | pass: "Cozy Tracker", "Gand" |
| Component keys spelled as the reference spells them | pass: `mcpServers` only, outside `experimental` |
| `description`, `author` and `version` set | pass |

### README and license

| Rule | Status |
|---|---|
| A README of at least 40 words outside code blocks | pass: `README.md` |
| A `LICENSE` file or `license` in `plugin.json` | pass: both (`MIT AND MIT-0`) |

### Files in the plugin folder

| Rule | Status |
|---|---|
| Every file that is not an image or font under 256 KiB | flagged [Policy hold]: thirteen demo modules in `demos/` (280 KB to 1.2 MB) and `player/vendor/chiptune3/libopenmpt.worklet.js` (1.5 MB) |
| At most 512 files | pass |
| Only text, complete PNG/JPEG/GIF/WebP images and fonts | flagged [Policy hold]: the `.it` modules in `demos/` and `examples/`, `player/vendor/crsid/crsid.wasm`, `tests/fixtures/lint-baseline/captured.jsonl.br` |
| Bundled images shown only through Markdown image syntax | pass: the README shows `assets/banner.png` that way; `plugin.json`'s `icon` names `./assets/icon-tracker.png` as the manifest reference says |
| MCP servers declared with `command` and `args`, not a bundle | pass |

### What the plugin runs and connects to

| Rule | Status |
|---|---|
| Launchers (`npx`, `uvx`, ...) pinned to exact versions | pass: none used |
| No package-manager configuration that sets a registry | pass: no `.npmrc` |
| No credentials in any file; no credentials read from the environment | pass: the plugin needs none |
| Remote servers use `https://` | not applicable: the server is local |
| A local server starts by running a file in the plugin with plain arguments | pass: `node ${CLAUDE_PLUGIN_ROOT}/tools/mcp-server.js --root ${CLAUDE_PROJECT_DIR}` |
| Paths in a server command written in full from `${CLAUDE_PLUGIN_ROOT}`, with no other variable | risk: the arguments also carry `${CLAUDE_PROJECT_DIR}`. The local directory profile does not report it, and the server needs the project directory. If the portal blocks it, the documented alternative is for the server to read the `CLAUDE_PROJECT_DIR` environment variable, which Claude Code sets for a plugin's server; that is a small change to `tools/mcp-server.js` |
| Scripts a server runs contain no launchers, installs, other variables or calls to other files | flagged [Policy hold]: the server runs other files of the plugin as child processes (`tools/json2it.js`, `tools/lint.js`, `tools/mcp-worker.js` and the other commands) |

### Choices a reviewer always checks

| Choice | Status |
|---|---|
| A package from a registry | not used |
| `package.json` beside `package-lock.json` at the plugin root (**Dependencies install from a lockfile**) | flagged [Policy hold]. Claude Code installs a plugin's lockfile dependencies when it copies the plugin; this package has none, so nothing is installed, but the pair is held all the same. |
| A server command that runs a non-shell file (**Scripts the validator couldn't follow**) | flagged [Policy hold]: the server is JavaScript run by `node`. The checklist offers no way around this for a Node server other than shell scripts. |

### Skills

| Rule | Status |
|---|---|
| Valid YAML front matter with `description` as text | pass: `skills/cozy-tracker/SKILL.md` |
| Component folders spelled exactly (`skills/`, `SKILL.md`) | pass |

### The security scan

The scan looks for behaviour the plugin does not disclose, and holds code it cannot read.

- **Disclosure.** The README's "Use it from an AI assistant" paragraph and [plugin.md](plugin.md)
  say what the plugin runs (a local Node process, inside the project directory) and that it sends
  and fetches nothing. pass.
- **Minified code.** The checklist asks for readable source instead of compiled, packed or
  minified code. `player/vendor/chiptune3/libopenmpt.worklet.js` is the Emscripten build of
  libopenmpt (machine-generated JavaScript and WebAssembly, 1.5 MB) and `player/vendor/crsid/`
  holds a compiled WebAssembly module; the server renders audio through libopenmpt. flagged
  [Policy hold]. Their licences and sources are in
  [THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md).

### Summary of the bundled layout's risks

Submitting the repository root as the plugin is what the maintainer chose. Its costs, in the
checklist's terms:

1. **Dependencies install from a lockfile** (a hold): `package.json` and `package-lock.json` sit
   at the root.
2. **Files or downloads the validator couldn't inspect** (a hold): binary modules, WebAssembly, a
   Brotli fixture, and fourteen non-image files over 256 KiB.
3. **Minified or compiled code** (a hold): the vendored libopenmpt build.
4. **Scripts the validator couldn't follow** (a hold): a Node server that starts other files.
5. **A symbolic link** (a warning): `CLAUDE.md`.
6. **Size**: within every limit, but every user who installs the plugin gets the whole
   checkout, about 19 MB with the demos and tests, copied into Claude Code's plugin cache.

Holds are not rejections: a reviewer reads the held version before it can go live, and the same
holds come back on later versions.

## What only the maintainer can do

1. **A plan that can submit**: Pro, Max, Ultra, Team or Enterprise (on Team and Enterprise, an
   Owner, or an Enterprise member with the Directory permission). Free accounts cannot submit.
2. **Connect GitHub on claude.ai** with an account that can push to `gandtr/cozy-tracker`.
3. **The developer portal**, [claude.ai/directory/manage](https://claude.ai/directory/manage):
   Submit new, Plugin bundle, repository `gandtr/cozy-tracker`, plugin path empty (the root),
   tracked branch `main`. Select **Validate**, read every finding, then continue. Note that the
   first organization to submit a repository folder holds its listing.
4. **Listing details**: they come from `plugin.json` and the README; check them in the form.
5. **Data handling**: answer the questions; drafts below.
6. **Compliance**: a contact email for Anthropic, and the four acknowledgements (the Software
   Directory Terms and Policy).
7. **Review and submit**: choose the GitHub push webhook or scheduled checks, and whether passing
   versions publish themselves.
8. **Releases**: raise `version` in `.claude-plugin/plugin.json` (and `package.json`,
   `.codex-plugin/plugin.json`) with every release, or installed copies do not update.
9. **Publish the privacy page** at tracker.coze.org/privacy/ after reading it: it speaks for the
   maintainer.

### Draft answers to the data handling questions

These describe the plugin as it is in this repository. Check them before using them.

- **Does the plugin read or store personal data?** No personal data is collected. The tools read
  and write the music files in the project the user works in. `listening_status` reads the
  project's `listening.jsonl`, which holds the names that listeners chose to record with
  `cozy-listen record`, and returns them to the assistant as part of its answer. The plugin
  stores nothing outside the project directory.
- **Does it send data to services other than its declared connectors?** No. The plugin has no
  connectors and makes no network connections; the server talks only to the assistant that
  started it, over standard input and output.
- **How long does it keep data?** It keeps nothing. Files it writes (built modules, WAV renders,
  imported songs, `build/mcp/` reports) stay in the user's project until the user deletes them.
  During a call it stages output in a temporary directory, which it removes when the call ends.
- **Is it intended for people under 18?** It is a developer tool for making game music, not aimed
  at children. Whether to answer "not intended for under 18" is the maintainer's decision.

## OpenAI

Codex installs the plugin from this repository's marketplace (see [plugin.md](plugin.md)), but
OpenAI's public plugin directory accepts a local MCP server only through its desktop-only
submission path, and needs organization identity verification and Apps Management access in the
OpenAI organization. None of that has been started.
