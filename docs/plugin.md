# The Cozy Tracker plugin for AI assistants

This repository is also a plugin for AI coding assistants. Installed, it gives the assistant the
cozy-tracker MCP server ([mcp.md](mcp.md)) and a skill that teaches it the compose, build and
check loop. Everything runs on your computer, inside the project you work in. Nothing is
published to a package registry and nothing is hosted: the plugin is this repository, and the
server runs from the plugin's own copy with `node`. Where no server can run, as in OpenAI's
plugin directory, the skill travels alone and writes songs without the checks
([what the skill does in each mode](#what-the-skill-does-in-each-mode)).

## What it contains

| File | What it is |
|---|---|
| [`.claude-plugin/plugin.json`](../.claude-plugin/plugin.json) | The plugin manifest. It declares the MCP server `cozy-tracker`, started as `node ${CLAUDE_PLUGIN_ROOT}/tools/mcp-server.js --root-from-env CLAUDE_PROJECT_DIR`: the arguments carry no variable but the plugin root, and the server reads the project directory from the environment variable `CLAUDE_PROJECT_DIR` (see [The project directory](#the-project-directory)). |
| [`.claude-plugin/marketplace.json`](../.claude-plugin/marketplace.json) | A marketplace named `cozy-audio` with one plugin, `cozy-tracker`, whose source is the repository root (`./`). |
| [`skills/cozy-tracker/SKILL.md`](../skills/cozy-tracker/SKILL.md) | The skill, one file for every client: the loop (read the guides, write, `validate_song`, `lint_song`, `build_song`, `render_song`, `check_adaptive`, `diff_songs`, `compare_loudness`, `listening_status`) with the MCP tools, the same loop with the command-line tools, and what it does with neither; the rule that nobody listened; and what to report. |
| [`.codex-plugin/plugin.json`](../.codex-plugin/plugin.json) | The manifest Codex reads instead of the Claude one: the skill only (see [Codex](#codex)). It is also the one source of the OpenAI directory listing (name, descriptions, category, prompts, icons, URLs). |
| [`tools/pack-plugin.js`](../tools/pack-plugin.js) | Packs the skills-only ZIP for OpenAI's plugin directory from that manifest, the skill and the guides (see [OpenAI's plugin directory](#openais-plugin-directory-and-chatgpt)). |
| `tools/`, `player/`, `vendor/`, `docs/`, `schema/`, `songs/`, `examples/`, ... | The rest of the repository. The server needs `tools/`, the vendored players and the docs and examples it serves. |

The server offers fifteen tools, and the skill says when to use each: besides the loop above,
`read_song` and `save_song` (for an assistant without file tools of its own), `render_wav` (the
render as a WAV file), `analyze_module` (a module's structure or one pattern grid),
`list_presets` and `describe_preset` (the sound library) and `import_module` (a tracker edit back
to JSON). An app that shows MCP App panels gets a sixteenth, `open_player`: the player and editor
panel ([mcp-app.md](mcp-app.md)). [mcp.md](mcp.md) describes every tool, the resources (`cozy://guide/format`,
`cozy://docs/composing`, the schemas, the examples) and the two prompts.

**Requirement:** Node 24 or later as `node` on the `PATH` of the program that starts the
server. There are no npm dependencies and nothing to install or build.

## What works where

| Client | Install | Tools (MCP server) | Skill |
|---|---|---|---|
| Claude Code (terminal, IDE extensions, the desktop app's Code tab) | from this repository's marketplace | yes | yes |
| Claude Cowork, in a session on your computer | from this repository's marketplace, on your claude.ai plugins page | yes, documented for local servers; not tested here | yes |
| Claude Desktop, chat | `claude_desktop_config.json` with a cloned checkout | yes | no |
| OpenAI Codex (CLI, ChatGPT desktop app) | from this repository's marketplace, plus one entry in Codex's `config.toml` | yes, through that entry; the ChatGPT desktop app also shows the player panel | yes |
| ChatGPT and Codex through OpenAI's plugin directory | the skills-only package, once it is listed ([below](#openais-plugin-directory-and-chatgpt)) | no | yes: the command-line tools where a shell has them, otherwise songs without checks |
| claude.ai chat (web, mobile) | from this repository's marketplace, on your claude.ai plugins page | no | yes, without checks |

## Claude Code

In a Claude Code session:

```text
/plugin marketplace add gandtr/cozy-tracker
/plugin install cozy-tracker@cozy-audio
```

On Claude Code 2.1.275 or later one command does both:
`/plugin install cozy-tracker --marketplace gandtr/cozy-tracker`. From a shell:

```sh
claude plugin marketplace add gandtr/cozy-tracker
claude plugin install cozy-tracker@cozy-audio            # user scope; --scope project to enable it for a repository
```

Run `/reload-plugins` or start a new session. `/mcp` then lists `plugin:cozy-tracker:cozy-tracker`
as connected, and the tools are named `mcp__plugin_cozy-tracker_cozy-tracker__<tool>`. The skill
loads by itself when you ask for music; you can also run it as `/cozy-tracker:cozy-tracker`.

To try a checkout without installing anything: `claude --plugin-dir /path/to/cozy-tracker` loads
it for one session.

**Updates.** The manifest sets `version`, so an installed copy stays at that version until a
release changes it. Auto-update is off by default for a marketplace like this one; turn it on in
`/plugin`, on the Marketplaces tab, or update by hand:

```sh
claude plugin marketplace update cozy-audio
claude plugin update cozy-tracker@cozy-audio
```

**Uninstall.**

```sh
claude plugin uninstall cozy-tracker@cozy-audio
claude plugin marketplace remove cozy-audio
```

## Claude Cowork

Cowork reads plugins from your claude.ai account. On the plugins page (claude.ai/customize/plugins,
or the same page in the Claude desktop app), choose **Add > Add marketplace**, enter
`gandtr/cozy-tracker`, and install **Cozy Tracker**. Anthropic's documentation says Cowork loads a
plugin's local MCP server only when the Cowork session runs on your computer, and a plugin you
install on your account also reaches Claude Code as a synced plugin. Remove it from the same page.

Not documented: whether Cowork sets `CLAUDE_PROJECT_DIR` in the environment of a plugin's server
as Claude Code does. The server refuses to start without it, rather than guess a directory. This
route has not been tested; if the server does not start in Cowork, use Claude Code.

## Claude Desktop (chat)

In chat, the Claude apps ignore a plugin's local MCP server, so installing the plugin there does
not give chat the tools. Claude Desktop's own configuration file can start the server instead:

```sh
git clone https://github.com/gandtr/cozy-tracker.git ~/cozy-tracker
```

Then, in Claude Desktop, **Settings > Developer > Edit Config** opens `claude_desktop_config.json`
(`~/Library/Application Support/Claude/` on macOS, `%APPDATA%\Claude\` on Windows, `~/.config/Claude/` on Linux). Add the
server under `mcpServers`, with absolute paths:

```json
{
  "mcpServers": {
    "cozy-tracker": {
      "command": "/absolute/path/to/node",
      "args": ["/Users/you/cozy-tracker/tools/mcp-server.js", "--root", "/Users/you/projects/my-game"]
    }
  }
}
```

`which node` prints the path for `command` (a desktop app may not see your shell's `PATH`).
This entry is global: every chat in Claude Desktop gets the same server, and `--root` fixes the
one project it works in. The tools work only in that directory, whatever the conversation is
about: to work on another project, change `--root` to that project's absolute path. Quit and
restart Claude Desktop after any change. The skill does not come with this route: point the assistant at the resources
`cozy://guide/format` and `cozy://docs/composing`, or use the `compose_song` and `revise_song`
prompts. To update, `git pull` in the checkout; to remove, delete the entry and restart.

Claude Desktop shows MCP App panels, so this route also gives chat the player panel: ask the
assistant to open a song, and `open_player` puts a player in the conversation that plays the song,
mutes and solos channels, follows the patterns, and edits and saves a song JSON (one without a
generator beside it). A save from the panel writes the file in `--root` and tells the assistant
that it changed. See [mcp-app.md](mcp-app.md).

## Codex

Codex reads this repository's `.claude-plugin/marketplace.json`:

```sh
codex plugin marketplace add gandtr/cozy-tracker
codex plugin add cozy-tracker@cozy-audio                 # or /plugins in the Codex CLI
```

This installs the skill. Start a new session to load it. `codex plugin marketplace upgrade
cozy-audio` refreshes the marketplace, which Codex's documentation says can also refresh the
installed plugin's files; uninstall with
`codex plugin remove cozy-tracker@cozy-audio` and `codex plugin marketplace remove cozy-audio`.

The plugin does not start the server in Codex. Codex's plugin manifests offer no variable for
the project you are working in, so a server the plugin declared could not be pointed at your
project. That is why the repository has a [`.codex-plugin/plugin.json`](../.codex-plugin/plugin.json):
Codex reads it before the Claude manifest, and it declares the skill only.

Add the server once, to Codex's own configuration, from a cloned checkout:

```sh
git clone https://github.com/gandtr/cozy-tracker.git ~/cozy-tracker
codex mcp add cozy-tracker -- node /Users/you/cozy-tracker/tools/mcp-server.js
```

`codex mcp add` writes the entry to `config.toml` in Codex's home folder (`~/.codex/` unless
`CODEX_HOME` names another). Open that file and add the timeout to the entry:

```toml
[mcp_servers.cozy-tracker]
command = "node"
args = ["/Users/you/cozy-tracker/tools/mcp-server.js"]
tool_timeout_sec = 180   # Codex's default is 60 s; a render or an adaptive check can take up to the server's own 120 s limit
```

The entry names no project, and that is what makes it work in every project. Codex starts a
stdio server in the folder the session works in, and a server started without `--root` serves its
working directory. So each session's server works in that session's folder: the folder you
started the Codex CLI in, or the one you chose in the ChatGPT desktop app (a subfolder of a
repository, if that is where you started). This was checked on 2026-12-19 with the Codex CLI
0.178.0 and with the Codex in the ChatGPT desktop app 26.1212 on Linux; Codex's documentation does
not say it. The server's first line on stderr, `cozy-mcp: serving <dir>`, names the folder it
serves. Start Codex in the project you want the tools in, not in your home folder: the tools read
and write anywhere inside the folder they serve.

If the ChatGPT desktop app does not find `node`, it may not see your shell's `PATH`: give the
absolute path that `which node` prints as `command`.

To pin a project instead, put an entry with `--root` in that project's own `.codex/config.toml`.
Codex loads a project's `.codex/config.toml` only for a trusted project, and only when you work
in that project. `/Users/you/projects/my-game/.codex/config.toml`:

```toml
[mcp_servers.cozy-tracker]
command = "node"
args = ["/Users/you/cozy-tracker/tools/mcp-server.js", "--root", "/Users/you/projects/my-game"]
tool_timeout_sec = 180
```

The tools work only in that directory. Both paths are specific to one machine and one checkout:
keep `.codex/config.toml` out of version control, or write the entry again on each machine. Never
give `--root` to the entry in Codex's home folder: every project would then read and write the
files of that one directory.

`/mcp` in a Codex session shows the server. Remove it with `codex mcp remove cozy-tracker`, or by deleting the entry. This
plain route works without the plugin too, and in any MCP client that starts a stdio server from
a command.

## OpenAI's plugin directory and ChatGPT

OpenAI's plugin directory is shared by ChatGPT (web, desktop, mobile) and Codex. As OpenAI's
submission pages stand (read 2026-12-18), a plugin reaches it by one of three routes:

- **Skills only**: a ZIP with skills and no MCP server, from a verified individual or business.
  This is the standard route and the one this repository packs: `node tools/pack-plugin.js
  openai` (see [plugin-submission.md](plugin-submission.md)). The listing carries the skill and
  the guides it reads, and no server. OpenAI does not support adding an MCP server to a
  skills-only plugin later.
- **A local (stdio) MCP server**: limited to approved partners, whose organization OpenAI has
  allowlisted; such plugins are marked desktop-only. This project is not on that route.
- **A hosted MCP server**: a public HTTPS server with domain verification, test cases and a demo
  video. This project offers no hosted server: its tools work on your files, on your computer.

So in ChatGPT and in Codex installed from the directory, the skill works without the server. In
Codex, or the ChatGPT desktop app working on your computer, with a shell and the command-line
tools, it runs the same loop with them. In a chat on the web or on a phone it writes the song and
you check it in the browser tracker. The package does not set OpenAI's desktop-only flag, since
that mode needs nothing on your computer. To get the tools and checks in Codex, install this
repository's marketplace and add the server to the project ([Codex](#codex)).

On claude.ai, chat (web, mobile) ignores a plugin's local MCP server: adding the plugin there
gives chat the skill, which then works without the tools. The Codex IDE extension does not
support plugins.

## What the skill does in each mode

The skill decides at the start which of three modes it is in, and says so.

| Mode | When | What it can do | What it cannot do |
|---|---|---|---|
| A: tools connected | The MCP server is connected (Claude Code, Codex with a project entry, Claude Desktop, any MCP client) | The whole loop: validate, lint, build (`it`, `mod`, `sid`, `midi`), render and measure, the adaptive check, the diff, loudness, listening status; the preview page with a shell | Render a SID song (the renderer refuses it); listen |
| B: command line | No server, but a shell where `node` 24 runs the cozy-tracker tools: this checkout or plugin folder (two levels above the skill file), an installed package (`node_modules/.bin/cozy-*`), or `cozy-*` commands on the `PATH` | The same loop with the commands, and for a SID song `cozy-json2sid --measure` and `--wav` with `cozy-loudness`; `cozy-listen review` for excerpts; the preview page | Listen. It never installs, downloads or clones the tools: when none is there, it tells you how to get them (this page) and works in mode C |
| C: neither | No tools and no shell, such as a chat on the web or on a phone | Write the song JSON from the guides beside the skill (`references/` in the OpenAI package; the plugin folder's files elsewhere), check it by hand against the format rules, give it to you as a file or as one code block to save as `<name>.json`, and send you to [tracker.coze.org/player/](https://tracker.coze.org/player/) | Validate, lint, build, render or measure anything with a tool; it says so every time; use `file` samples (the page cannot fetch WAVs from your computer) |

In mode C the browser tracker is where the song first meets the validator. Opened there (the file
chooser, or dropped on the page), a song is compiled in your browser: one the format validator
rejects is refused with its errors, as the command-line build would refuse it, and a SID song goes
through the SID compiler. The page then plays it, steps through patterns and orders, mutes tracks,
edits cells, patterns, the order list, tracks and tempo, and downloads the song as JSON, as an
Impulse Tracker module, and a SID song as `.sid` or `.prg`. It does not lint, export MOD or MIDI,
measure levels or loudness, or exercise adaptive layers and sections: it plays the order list
straight through. Nothing leaves the browser.

In every mode the skill keeps the rule that nobody listened: measurements are not listening, and
only a person who heard a build records a verdict.

## The project directory

The server works in one directory, the workspace, and never outside it:

- **Claude Code** gives the server the project root in its environment: the manifest starts it
  with `--root-from-env CLAUDE_PROJECT_DIR`, and Claude Code sets `CLAUDE_PROJECT_DIR` to the
  project's path when it starts a plugin's server. The arguments name the variable and carry no
  path, so no variable but `${CLAUDE_PLUGIN_ROOT}` appears in them. The server refuses to start
  when the variable is unset or empty or is not an existing directory; it never falls back to its
  working directory or to the plugin's folder.
  Claude Code reads the variable once, when it starts the server. If the session then moves to
  another folder (the desktop app can move a session), the server keeps serving the old one, and
  `/mcp` does not restart a server that is still connected: start a new session in the new
  folder.
- **Codex** starts the server in the session's folder, which the server serves when its entry
  gives no `--root` ([Codex](#codex)); an entry in a project's `.codex/config.toml` may pin that
  project with `--root` instead.
- **Claude Desktop** gets the directory you write after `--root`: one project for every chat
  until you change it.

Every path a tool takes is relative to the workspace. Absolute paths, `..` out of it, and symbolic
links that lead out are refused, for every file a tool or its child processes read; writes go
through a staging directory and land only inside the workspace. The plugin's own folder is read
for the guides, examples and players and is never written. The server opens no network
connection and listens on no port. [mcp.md](mcp.md), "The workspace and its limits", has the
full rules and the limits on time, input and rendered audio.

## Listening: the preview page

The assistant cannot hear a song; you can. When you want to, and when it has a shell, the skill
starts `cozy-preview` from the plugin's own copy (`node <plugin folder>/tools/preview.js <song>`,
the plugin folder being two levels above the skill file, in the project directory, in the
background) or as `cozy-preview` from an installed package, and gives you the URL it prints. The page is the browser
tracker on your project: play, step through patterns, mute tracks, edit, and save the song back
to its file. It listens on 127.0.0.1 only, needs the token in that URL, and is not part of the MCP
server, which still listens on no port and starts nothing. The plugin has no `bin/` directory,
since claude.ai and Cowork do not install a plugin that has one; an npm install gets the command
as `cozy-preview`. See [preview.md](preview.md).

## Privacy

The plugin collects nothing and sends nothing anywhere. The privacy page is
[tracker.coze.org/privacy/](https://tracker.coze.org/privacy/) ([source](../privacy/index.html)).
Questions and bugs: [github.com/gandtr/cozy-tracker/issues](https://github.com/gandtr/cozy-tracker/issues).

For listing the plugin in Anthropic's and OpenAI's directories, see
[plugin-submission.md](plugin-submission.md).
