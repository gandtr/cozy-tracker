# The Cozy Tracker plugin for AI assistants

This repository is also a plugin for AI coding assistants. Installed, it gives the assistant the
cozy-tracker MCP server ([mcp.md](mcp.md)) and a skill that teaches it the compose, build and
check loop. Everything runs on your computer, inside the project you work in. Nothing is
published to a package registry and nothing is hosted: the plugin is this repository, and the
server runs from the plugin's own copy with `node`.

## What it contains

| File | What it is |
|---|---|
| [`.claude-plugin/plugin.json`](../.claude-plugin/plugin.json) | The plugin manifest. It declares the MCP server `cozy-tracker`, started as `node ${CLAUDE_PLUGIN_ROOT}/tools/mcp-server.js --root ${CLAUDE_PROJECT_DIR}`. |
| [`.claude-plugin/marketplace.json`](../.claude-plugin/marketplace.json) | A marketplace named `cozy-audio` with one plugin, `cozy-tracker`, whose source is the repository root (`./`). |
| [`skills/cozy-tracker/SKILL.md`](../skills/cozy-tracker/SKILL.md) | The skill: when to use the tools, the loop (read the guides, write, `validate_song`, `lint_song`, `build_song`, `render_song`, `check_adaptive`, `diff_songs`, `compare_loudness`, `listening_status`), the rule that nobody listened, and what to report. |
| [`.codex-plugin/plugin.json`](../.codex-plugin/plugin.json) | The manifest Codex reads instead of the Claude one: the skill only (see [Codex](#codex)). |
| `tools/`, `player/`, `vendor/`, `docs/`, `schema/`, `songs/`, `examples/`, ... | The rest of the repository. The server needs `tools/`, the vendored players and the docs and examples it serves. |

The server offers fifteen tools, and the skill says when to use each: besides the loop above,
`read_song` and `save_song` (for an assistant without file tools of its own), `render_wav` (the
render as a WAV file), `analyze_module` (a module's structure or one pattern grid),
`list_presets` and `describe_preset` (the sound library) and `import_module` (a tracker edit back
to JSON). [mcp.md](mcp.md) describes every tool, the resources (`cozy://guide/format`,
`cozy://docs/composing`, the schemas, the examples) and the two prompts.

**Requirement:** Node 24 or later as `node` on the `PATH` of the program that starts the
server. There are no npm dependencies and nothing to install or build.

## What works where

| Client | Install | Tools (MCP server) | Skill |
|---|---|---|---|
| Claude Code (terminal, IDE extensions, the desktop app's Code tab) | from this repository's marketplace | yes | yes |
| Claude Cowork, in a session on your computer | from this repository's marketplace, on your claude.ai plugins page | yes, documented for local servers; not tested here | yes |
| Claude Desktop, chat | `claude_desktop_config.json` with a cloned checkout | yes | no |
| OpenAI Codex (CLI, ChatGPT desktop app) | from this repository's marketplace, plus an entry in each project's `.codex/config.toml` | yes, through that entry | yes |
| claude.ai chat (web, mobile), ChatGPT chat and the ChatGPT plugin directory | not supported | no | no |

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

Not documented: whether Cowork substitutes `${CLAUDE_PROJECT_DIR}` in the server's arguments as
Claude Code does. This route has not been tested; if the server does not start in Cowork, use
Claude Code.

## Claude Desktop (chat)

In chat, the Claude apps ignore a plugin's local MCP server, so installing the plugin there does
not give chat the tools. Claude Desktop's own configuration file can start the server instead:

```sh
git clone https://github.com/gandtr/cozy-tracker.git ~/cozy-tracker
```

Then, in Claude Desktop, **Settings > Developer > Edit Config** opens `claude_desktop_config.json`
(`~/Library/Application Support/Claude/` on macOS, `%APPDATA%\Claude\` on Windows). Add the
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

Add the server to each project you use it in, in that project's own `.codex/config.toml`, from a
cloned checkout:

```sh
git clone https://github.com/gandtr/cozy-tracker.git ~/cozy-tracker
```

`/Users/you/projects/my-game/.codex/config.toml`:

```toml
[mcp_servers.cozy-tracker]
command = "node"
args = ["/Users/you/cozy-tracker/tools/mcp-server.js", "--root", "/Users/you/projects/my-game"]
tool_timeout_sec = 180   # Codex's default is 60 s; a render or an adaptive check can take up to the server's own 120 s limit
```

`--root` is the absolute path of the project whose `.codex/config.toml` this is. The tools work
only in that directory. Codex loads a project's `.codex/config.toml` only for a trusted project,
and only when you work in that project, so each project gets a server that works in it; repeat
the entry, with its own `--root`, in every project. Do not put this entry in `~/.codex/config.toml`,
and do not add it with `codex mcp add`, which writes to that global file: a global entry with a
fixed `--root` keeps reading and writing the first project's files while you work in another.

Not documented: the working directory Codex starts an MCP server in when the entry gives no
`cwd`. Codex's source code suggests it is the session's directory, which would let the entry
leave out `--root`, but neither the documentation nor a run here confirmed it, so the entry
names the project.

`/mcp` in a Codex session in that project shows the server. Remove it by deleting the entry. This
plain route works without the plugin too, and in any MCP client that starts a stdio server from
a command.

## Not supported: claude.ai chat and ChatGPT

ChatGPT's public plugin directory, ChatGPT chat and chat on claude.ai accept only an MCP server
hosted at a public HTTPS address. This plugin's server runs on your computer, on your files, and
there is no hosted version, so those surfaces are out of scope. Adding the plugin on claude.ai
gives chat the skill but not the tools, and the skill cannot build or render anything without
them. The Codex IDE extension does not support plugins.

## The project directory

The server works in one directory, the workspace, and never outside it:

- **Claude Code** passes the project root: the manifest gives the server
  `--root ${CLAUDE_PROJECT_DIR}`, which Claude Code replaces with the project's path when it
  starts a plugin's server. `claude mcp list`, run in a project, shows the command with the path
  filled in.
- **Claude Desktop and Codex** get the directory you write after `--root`: for Codex, the
  project whose `.codex/config.toml` holds the entry; for Claude Desktop, one project for every
  chat until you change it.

Every path a tool takes is relative to the workspace. Absolute paths, `..` out of it, and symbolic
links that lead out are refused, for every file a tool or its child processes read; writes go
through a staging directory and land only inside the workspace. The plugin's own folder is read
for the guides, examples and players and is never written. The server opens no network
connection and listens on no port. [mcp.md](mcp.md), "The workspace and its limits", has the
full rules and the limits on time, input and rendered audio.

## Listening: the preview page

The assistant cannot hear a song; you can. When you want to, the skill starts `cozy-preview`
from the plugin's own copy (`node "${CLAUDE_PLUGIN_ROOT}/tools/preview.js" <song>`, in the
project directory, in the background) and gives you the URL it prints. The page is the browser
tracker on your project: play, step through patterns, mute tracks, edit, and save the song back
to its file. It listens on 127.0.0.1 only, needs the token in that URL, and is not part of the MCP
server, which still listens on no port and starts nothing. The plugin has no `bin/` directory,
since claude.ai and Cowork do not install a plugin that has one; an npm install gets the command
as `cozy-preview`. See [preview.md](preview.md).

## Privacy

The plugin collects nothing and sends nothing anywhere. The privacy page is
[tracker.coze.org/privacy/](https://tracker.coze.org/privacy/) ([source](../privacy/index.html)).
Questions and bugs: [github.com/gandtr/cozy-tracker/issues](https://github.com/gandtr/cozy-tracker/issues).

For listing the plugin in Anthropic's directory, see [plugin-submission.md](plugin-submission.md).
