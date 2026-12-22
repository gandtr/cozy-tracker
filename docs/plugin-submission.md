# Submitting the plugin to the plugin directories

Notes for the maintainer on listing the Cozy Tracker plugin ([plugin.md](plugin.md)) in two
directories: Anthropic's, as the repository itself (the MCP server and the skill), and OpenAI's,
as a skills-only package (the skill and its guides, no server). Nothing here has been submitted.
The rules change: read the sources again before submitting.

- [Checklist: Anthropic's directory](#checklist-anthropics-directory)
- [Checklist: OpenAI's directory, skills only](#checklist-openais-directory-skills-only)
- [Draft answers to the data handling questions](#draft-answers-to-the-data-handling-questions)

## Checklist: Anthropic's directory

The sources are Anthropic's
[plugin pre-submission checklist](https://claude.com/docs/plugins/pre-submission-checklist),
[Submit your plugin](https://claude.com/docs/plugins/submit) and
[Publish to the directory](https://claude.com/docs/directory/publish), as read on 2026-12-18.

1. `claude plugin validate .` and `claude plugin validate . --profile directory` pass on the
   commit you submit (below).
2. The submission is a **plugin bundle** read from the public repository `gandtr/cozy-tracker`,
   plugin path empty (the root), tracked branch `main`. Nothing is uploaded by hand.
3. The organization that submits a repository folder first holds its listing: submit from the
   organization that should own it.
4. Expect holds, not a rejection: the bundled layout brings the policy holds listed below
   (lockfile beside `package.json`, binary and large files, compiled code, a Node server that
   starts other files). A reviewer reads each held version before it goes live.
5. The rest is in [What only the maintainer can do](#what-only-the-maintainer-can-do).

### The local check

`claude plugin validate .` passes, and so does `claude plugin validate . --profile directory`
(a subset of the directory's checks; Claude Code 2.1.348). The directory runs more checks, a
security scan and a policy review that the command does not.

### The checklist, item by item

Result words are the checklist's: **Blocks** stops a submission, **Will be refused** is refused
by the scan after submitting, **Policy hold** sends a version to a reviewer, **Warning** and
**Note** need nothing. Status: *pass*, *flagged* (the directory will report it; the result it
gives is in brackets), or *owner* (only the maintainer can check or do it).

#### Repository and folder layout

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
| Under 50 MiB as GitHub archives it, 256 MiB unpacked, fewer than 10,000 files, every file under 5 MiB | pass: about 39 MB archived, 657 files, the largest file 2.4 MB |

#### Manifest and name

| Rule | Status |
|---|---|
| `name` of lowercase letters, digits and hyphens | pass: `cozy-tracker` |
| A distinctive name, no reserved word, nothing that looks official | pass, as far as can be checked offline |
| No other organization's plugin uses the name | owner: the portal checks it |
| `name`, `displayName` and `author.name` not mistakable for another brand | owner: a reviewer may look at it |
| `displayName` and `author.name` in one writing system | pass: "Cozy Tracker", "Gand" |
| Component keys spelled as the reference spells them | pass: `mcpServers` only, outside `experimental` |
| `description`, `author` and `version` set | pass |

#### README and license

| Rule | Status |
|---|---|
| A README of at least 40 words outside code blocks | pass: `README.md` |
| A `LICENSE` file or `license` in `plugin.json` | pass: both (`MIT AND MIT-0`) |

#### Files in the plugin folder

| Rule | Status |
|---|---|
| Every file that is not an image or font under 256 KiB | flagged [Policy hold]: 43 modules in `demos/` and its folders (up to 1.2 MB) and `player/vendor/chiptune3/libopenmpt.worklet.js` (1.5 MB) |
| At most 512 files | **over**: 657 since the game soundtracks (83 modules under `demos/`) and thirty more showcase tracks with their share pages were added; read what the rule does, then move files out of the plugin folder or accept the result before submitting |
| Only text, complete PNG/JPEG/GIF/WebP images and fonts | flagged [Policy hold]: the `.it` and `.mod` modules in `demos/` and `examples/`, `player/vendor/crsid/crsid.wasm`, `tests/fixtures/lint-baseline/captured.jsonl.br` |
| Bundled images shown only through Markdown image syntax | pass: the README shows `assets/banner.png` that way; `plugin.json`'s `icon` names `./assets/icon-tracker.png` as the manifest reference says |
| MCP servers declared with `command` and `args`, not a bundle | pass |

#### What the plugin runs and connects to

| Rule | Status |
|---|---|
| Launchers (`npx`, `uvx`, ...) pinned to exact versions | pass: none used |
| No package-manager configuration that sets a registry | pass: no `.npmrc` |
| No credentials in any file; no credentials read from the environment | pass: the plugin needs none |
| Remote servers use `https://` | not applicable: the server is local |
| A local server starts by running a file in the plugin with plain arguments | pass: `node ${CLAUDE_PLUGIN_ROOT}/tools/mcp-server.js --root-from-env CLAUDE_PROJECT_DIR` |
| Paths in a server command written in full from `${CLAUDE_PLUGIN_ROOT}`, with no other variable | pass: the server reads the project directory from the `CLAUDE_PROJECT_DIR` environment variable, which Claude Code sets for a plugin's server; the arguments name the variable and carry no other variable. Without it the server refuses to start |
| Scripts a server runs contain no launchers, installs, other variables or calls to other files | flagged [Policy hold]: the server runs other files of the plugin as child processes (`tools/json2it.js`, `tools/lint.js`, `tools/mcp-worker.js` and the other commands) |

#### Choices a reviewer always checks

| Choice | Status |
|---|---|
| A package from a registry | not used |
| `package.json` beside `package-lock.json` at the plugin root (**Dependencies install from a lockfile**) | flagged [Policy hold]. Claude Code installs a plugin's lockfile dependencies when it copies the plugin; this package has none, so nothing is installed, but the pair is held all the same. |
| A server command that runs a non-shell file (**Scripts the validator couldn't follow**) | flagged [Policy hold]: the server is JavaScript run by `node`. The checklist offers no way around this for a Node server other than shell scripts. |

#### Skills

| Rule | Status |
|---|---|
| Valid YAML front matter with `description` as text | pass: `skills/cozy-tracker/SKILL.md` |
| Provider-neutral skill text | pass: the skill names no client and no client variable; `tests/plugin.test.js` checks it |
| Component folders spelled exactly (`skills/`, `SKILL.md`) | pass |

#### The security scan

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

#### Summary of the bundled layout's risks

Submitting the repository root as the plugin is what the maintainer chose. Its costs, in the
checklist's terms:

1. **Dependencies install from a lockfile** (a hold): `package.json` and `package-lock.json` sit
   at the root.
2. **Files or downloads the validator couldn't inspect** (a hold): binary modules, WebAssembly, a
   Brotli fixture, and 44 modules and scripts over 256 KiB.
3. **Minified or compiled code** (a hold): the vendored libopenmpt build.
4. **Scripts the validator couldn't follow** (a hold): a Node server that starts other files.
5. **A symbolic link** (a warning): `CLAUDE.md`.
6. **Size**: within every limit, but every user who installs the plugin gets the whole
   checkout, about 42 MB with the demos, the game soundtracks and tests, copied into Claude Code's plugin cache.

Holds are not rejections: a reviewer reads the held version before it can go live, and the same
holds come back on later versions.

### What only the maintainer can do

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
   `.codex-plugin/plugin.json`) with every release, or installed copies do not update. The tests
   fail when the three differ.
9. **Publish the privacy page** at tracker.coze.org/privacy/ after reading it: it speaks for the
   maintainer.

## Checklist: OpenAI's directory, skills only

The sources are OpenAI's [Upload and submit your plugin](https://developers.openai.com/plugins/deploy/submission),
[Plugin submission errors](https://developers.openai.com/plugins/deploy/submission-errors),
[Package your plugin](https://developers.openai.com/plugins/build/plugins),
[Build skills](https://developers.openai.com/plugins/build/skills),
[Submit your Claude Code plugin to OpenAI](https://developers.openai.com/plugins/guides/submit-claude-plugin),
[Submit desktop-only plugins](https://developers.openai.com/plugins/deploy/desktop-only) and the
[plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines), as read on
2026-12-18.

Why skills only: OpenAI limits local (stdio) MCP submissions to approved partners, this project
has no hosted server, and an MCP server cannot be added to a skills-only plugin later. The
listing carries the skill; [plugin.md](plugin.md) says what it does without the server.

1. **Identity.** Verify as an individual (or a business) in the OpenAI Platform organization
   settings, in the organization that will own the plugin. Its owner can submit; other members
   need the Apps Management Write role. The directory shows the verified identity's name: the
   `developerName` and `author.name` "Gand" in the package are replaced by it on upload.
2. **Pack.** `node tools/pack-plugin.js openai` writes
   `build/plugin/cozy-tracker-<version>-openai.zip`; `--check` checks without writing. It holds
   one top-level folder, `cozy-tracker/`, with `plugin.json` (the Agent Plugins manifest, made
   from [`.codex-plugin/plugin.json`](../.codex-plugin/plugin.json), the one place to edit the
   listing), `skills/cozy-tracker/` (the skill, and under `references/` the guides the MCP server
   serves, copied at pack time) and the two icons under `assets/`. Nothing else: no tools, tests,
   hooks, MCP or app configuration, symbolic links or dotfiles.
3. **What the packer checks first** (and refuses with every problem listed): the manifest fields
   and their lengths (`displayName` and `shortDescription` 30, `longDescription` 4,000,
   `developerName` 80, package `description` 1,024, up to 20 `capabilities` of 120, up to 3
   `defaultPrompt` of 128, unique, no @mentions), a known `category`, https URLs, square PNG
   icons of 48 to 4,096 pixels and at most 5 MiB read from their headers, at most 5,000 entries
   and 512 MiB unpacked, 100 MB as a ZIP, clean paths of at most 20 segments, the skill's front
   matter (name = folder, description at most 1,024), provider-neutral skill text (no "Claude",
   no `CLAUDE_` variables), no pricing or comparison words in the listing text, every
   `references/` file the skill names present in the package.
4. **Listing fields** as packed: display name "Cozy Tracker"; short description "Game music
   written as JSON"; category Creativity; four capabilities; three starter prompts; website
   https://tracker.coze.org/ ; support https://github.com/gandtr/cozy-tracker/issues ; privacy
   https://tracker.coze.org/privacy/ ; `publication.countries` `[]` (no country restriction).
   There is no terms of service: the skills-only metadata check does not require one, and the
   package leaves the field out. A hosted MCP submission would need it.
5. **Upload.** On the Plugins page of the OpenAI Platform: upload the ZIP, choose the verified
   developer identity, and accept the normalized `.codex-plugin/plugin.json` the portal saves.
6. **Wait for the scans.** The metadata checks and the skill safety scan run on upload; skill
   scans can take up to two hours and must pass before you can submit. Copy any findings, fix
   the source (the skill, the guides or `.codex-plugin/plugin.json`), pack again and upload.
7. **Not needed for skills only:** test cases, a demo video, domain verification, reviewer
   credentials. Release notes are optional.
8. **Submit for review**, complete the policy attestations, and publish once approved. A new
   version is a new ZIP with a new `version`; the package name must stay `cozy-tracker`.
9. **Check before submitting:** the guidelines require that a plugin works in ChatGPT on desktop
   and mobile. Try the skill in a ChatGPT chat on a phone: it should write a song, say that
   nothing was checked by a tool, and point to the browser tracker. The package does not set the
   desktop-only flag (`requires_local_executor`).

Open points a reviewer may raise: the composing guide, packed as a reference, ends with a link to
Cozy Studio, a separate hosted product; the scan may read it as promotion. And the listing
describes checks that need tools from outside the package (the command-line tools or the MCP
server on a computer), which the long description says plainly.

## Draft answers to the data handling questions

These describe the plugin as it is in this repository, for either directory. Check them before
using them.

- **Does the plugin read or store personal data?** No personal data is collected. The server and
  the command-line tools run locally, read and write the music files in the project the user works
  in, and keep nothing outside it. `listening_status` (and `cozy-listen status`) reads the
  project's own `listening.jsonl`, which holds the names and notes that listeners chose to record
  with `cozy-listen record`, and returns those names and notes to the model as part of its answer.
- **Does it send data to services other than its declared connectors?** No. The plugin has no
  connectors, and the server and tools make no network connections; the server talks only to the
  assistant that started it, over standard input and output. The skills-only package runs no
  code: its JavaScript files are example generators the skill reads. The browser tracker at tracker.coze.org/player/ and the local preview page
  (`cozy-preview`, on 127.0.0.1 only) run in the user's browser: a song opened there is compiled
  and played in the browser and is not uploaded. Where the assistant app shows MCP App panels,
  the server's player panel runs inside that app: it plays the song there, fetches nothing, and
  writes a song file only when the user presses Save, through the local server. It contains one
  link, to tracker.coze.org, which the app opens only when the user clicks it.
- **How long does it keep data?** It keeps nothing. Files it writes (built modules, WAV renders,
  imported songs, `build/mcp/` reports) stay in the user's project until the user deletes them.
  During a call the server stages output in a temporary directory, which it removes when the call
  ends. The player panel may keep one setting, the light or dark theme the user chose, in the
  assistant app's own storage on the user's computer.
- **Is it intended for people under 18?** It is a developer tool for making game music, suitable
  for general audiences and not aimed at children. Whether to answer "not intended for under 18"
  is the maintainer's decision.
