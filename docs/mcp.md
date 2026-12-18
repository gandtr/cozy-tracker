# The MCP server (`cozy-mcp`)

`cozy-mcp` (`tools/mcp-server.js`) gives an AI assistant the cozy-tracker tools through the
[Model Context Protocol](https://modelcontextprotocol.io/). The assistant can validate, lint,
build, render and measure songs, check adaptive songs, compare versions and loudness, browse
the sound library, and read the format guide and examples. Everything happens inside one
directory, the workspace. The server has no npm dependencies, opens no network connection and
listens on no port: it speaks JSON-RPC on its stdin and stdout.

Nothing here plays audio aloud. Every result that describes audio is a measurement from a render
and says so, at the end of its text and as `note` in its structured result (some clients show the
model only the structured result). Lint results and levels do not establish musical quality, and the server cannot
record that a person listened: only a person who heard a build records a verdict, with
[`cozy-listen record`](listening.md).

## Running it

By hand, from a checkout or an installed package:

```sh
node tools/mcp-server.js --root path/to/your/project      # from a checkout
npx cozy-mcp --root .                                     # from a project that installed the package
```

Once the package is on the npm registry, `npx -p cozy-tracker cozy-mcp --root .` will start it
without installing it first. **That is not available yet**: install the package from GitHub
(README, "Install without cloning") and use one of the lines above.

A client starts the server as a child process. Most clients take a command, its arguments and a
working directory, often in an `mcpServers` object like this (where the file lives and what
else it may hold depends on the client: check its documentation):

```json
{
  "mcpServers": {
    "cozy-tracker": {
      "command": "node",
      "args": ["/absolute/path/to/cozy-tracker/tools/mcp-server.js", "--root", "/absolute/path/to/your/project"]
    }
  }
}
```

`--root` fixes the one project the server works in. The tools work only in that directory: if
the client's configuration is global (used for every project or conversation), the server keeps
reading and writing that project's files while you work on another one. Put the entry in the
project's own configuration when the client has one, or change `--root` when you switch
projects. A client that starts the server in the project directory can leave `--root` out, as
Codex does ([plugin.md](plugin.md#codex)). A
client that puts the project's path in an environment variable can name the variable instead:
`--root-from-env CLAUDE_PROJECT_DIR` is how the Claude Code plugin starts it.
[plugin.md](plugin.md) gives the setup for Claude Code, Claude Desktop and Codex.

Options:

| Option | Default | |
|---|---|---|
| `--root <dir>` | the working directory | The workspace. |
| `--root-from-env <NAME>` | | The workspace is the directory the environment variable `NAME` holds. The server refuses to start, with a message on stderr, when the variable is unset or empty or is not an existing directory: it never falls back to the working directory. Not with `--root`. |
| `--timeout <seconds>` | 120 | The wall clock of one tool call. |
| `--max-render-seconds <s>` | 600 | Audio rendered by `render_song`, `render_wav` and `check_adaptive`. |

The server logs to stderr. It exits when its stdin closes, stopping the calls in progress.

## Protocol

The server implements the MCP revision **2026-07-28** and, for clients that still open a session
with `initialize`, the legacy revisions **2025-11-25** and **2025-06-18**. The 2026-07-28
specification allows such a dual-era server:

- A request that carries `_meta["io.modelcontextprotocol/protocolVersion"]` is served by
  2026-07-28: no handshake, `server/discover`, `resultType` on every result, `ttlMs` and
  `cacheScope` on the cacheable ones, and the server's identity in
  `_meta["io.modelcontextprotocol/serverInfo"]`. Any other version there is answered with
  -32022 (unsupported protocol version) and the list of supported versions. A missing
  `_meta["io.modelcontextprotocol/clientCapabilities"]` is -32602.
- An `initialize` request starts a legacy session for the process. The server answers with the
  client's version when it is 2025-11-25 or 2025-06-18, and with 2025-11-25 otherwise (an older
  or a newer request alike); the client decides whether to go on. `ping` and
  `notifications/initialized` work as those revisions define them.
- A request that is neither (no `initialize` yet, no per-request version) is refused with -32602,
  except `ping`. Unknown methods get -32601, malformed JSON -32700, and a JSON-RPC batch, a
  null or fractional `id` or a wrong `jsonrpc` -32600: neither revision has batches.

Implemented: `server/discover`, `initialize`, `ping` (legacy), `tools/list`, `tools/call`
(input and output schemas, structured results also serialized as text, annotations),
`resources/list`, `resources/read`, `resources/templates/list` (empty), `prompts/list`,
`prompts/get`, progress notifications for a call that sends a `progressToken`, and
`notifications/cancelled`, which stops the call's child process and suppresses its response.

Left out: `subscriptions/listen` and the list-changed and resource-updated notifications (the
lists never change while the server runs), logging (deprecated in 2026-07-28; the server logs to
stderr), completions, the tasks extension, multi round-trip requests (`input_required`) and the
client features they replace (sampling, elicitation, roots), icons, and pagination (every list
comes whole; a `cursor` is refused as invalid). There is no HTTP transport yet;
`tools/mcp-core.js` is the transport-independent handler one would call.

Errors in a tool's own work (a refused path, an invalid song, a failed build, arguments that do
not fit the tool's schema, a timeout) come back as a tool result with `isError: true` and the
message, so the model can read it and try again. A MOD that fails mod-check is such an error too,
as the command line's `json2mod && mod-check` fails: the text starts `MOD CHECK FAILED` and names
the module written, and the result still carries `files` and `check`. An unknown tool name or a `tools/call` without
a name or with non-object arguments is a protocol error (-32602), as the specification asks.

A client that negotiates the MCP Apps extension (`io.modelcontextprotocol/ui`) also gets a
player and editor panel in the chat: the `open_player` tool (in the table below), four tools only
the panel calls (`player_chunk`, `player_pattern`, `player_compile`, which read, and
`player_save`, which writes the song the panel opened), and the resource
`ui://cozy-tracker/player`. Other clients see none of it. See [mcp-app.md](mcp-app.md).

## Tools

| Tool | What it does | Writes |
|---|---|---|
| `validate_song` | Format errors by path, for a song file or a song passed inline. | no |
| `read_song` | A song file's JSON, for an assistant without file tools. | no |
| `lint_song` | The linter's warnings, notes and the simulation's limitations, as data. | no |
| `save_song` | Validate a song and write it; refuses an invalid song, a path that is not a song's (`.json`, not `.cozy.json`), an existing file without `overwrite: true`, and a song that has a generator beside it. | yes |
| `build_song` | Compile to `it` (with the adaptive manifest), `mod` (then mod-check), `sid` or `midi`; the files written and the converter's report. A MOD that fails mod-check is still written, and the call is an error whose structured result has `check: { passed: false, failures }`. | yes |
| `render_song` | Duration, peak, RMS, clipped samples, integrated loudness, true peak of a song (compiled in memory) or a module; `solo` and `mute` for stems. | no |
| `render_wav` | The same render, written as a 16-bit stereo WAV (default `build/<name>.wav`), with the same measurements. | yes |
| `analyze_module` | A module's structure and statistics, or one decoded pattern grid. | no |
| `check_adaptive` | The adaptive check: sections, layers, waits, seams, transitions; `runtime: "godot"`, `fps`, `max_wait`, `via`. | no |
| `diff_songs` | What changed musically between two songs, summary and structure. | no |
| `compare_loudness` | The loudness table of a set of cues, against their median or a target. | no |
| `list_presets` | The sound library by family, with mode, range and description. | no |
| `describe_preset` | One preset: range, articulation, parameters, a sample definition. | no |
| `listening_status` | Whether a person has heard each song's current build; for one heard at an earlier build, when and which build (no diff: the server reads no history). Recording a verdict or preparing a review is not offered. | no |
| `import_module` | An `.it` module back to song JSON (and WAV samples), with what did not carry over. Every destination is checked first: an existing song or sample file is replaced only with `overwrite: true`, and a song with a generator beside it never. | yes |
| `open_player` | Only for a client that shows MCP App panels: a player and editor for a song or module in the chat, and a short summary for the model (whether the panel can edit the file, and that nobody has heard it). | no (the panel's Save writes, through `player_save`) |

Every tool has a title, a JSON Schema (draft 2020-12, the default dialect) for its arguments and
for its structured result, and explicit annotations. A tool either only reads or always writes:
no flag turns a reading tool into a writing one. The eleven reading tools have `readOnlyHint:
true`. The four that write (`save_song`, `build_song`, `render_wav`, `import_module`) have
`readOnlyHint: false` and `destructiveHint: true`, since each can replace an existing file (a
build output, or a song or samples when `overwrite` is given). All are idempotent (the same call
writes the same files again, a full report included) and have `openWorldHint: false`. Each
structured result is also returned as JSON text.

One rule bounds every result, applied in one place (`tools/mcp-core.js`) to the serialized
result: the structured result at most 48 KiB, and the readable text block at most 48 KiB (the
JSON text block beside it is the structured result itself). A larger structured result comes
back with its long lists cut to their first items, `truncated: true`, and `omitted`, which gives
for each list cut (by JSON pointer) how many items were left out; when that is not enough, only
the properties the tool's output schema requires are kept, so every result, cut or not, fits
its schema. A longer text is cut at a line and says how much was cut. A reading tool writes
nothing even then. A writing tool also writes the whole result to
`build/mcp/<tool>-<hash>.json` in the workspace, where the hash is of the call's arguments (a
repeated call rewrites the same file), and names it in `fullReport`. `read_song` returns a song
whole or not at all: a song over the limit is refused with its size.

## Resources and prompts

| URI | |
|---|---|
| `cozy://guide/format` | The song format: the part of [AGENTS.md](../AGENTS.md) from "Song format" to "Other targets", with the command-to-tool names. |
| `cozy://docs/composing` | [composing.md](composing.md) |
| `cozy://docs/sound-library` | [sound-library.md](sound-library.md) |
| `cozy://docs/adaptive-check` | [adaptive-check.md](adaptive-check.md) |
| `cozy://schema/song`, `cozy://schema/manifest` | The JSON Schemas ([schema.md](schema.md)). |
| `cozy://examples/lantern-walk/song`, `.../generator` | The worked example song and its generator. |
| `cozy://examples/lib` | `songs/lib.js`, the generator helpers. |
| `cozy://examples/adaptive-starter/song`, `.../generator` | The adaptive starter's song and generator. |

Resources are read from the package and never written.

`compose_song` (arguments `brief`, `style`, `length`, `adaptive`, `format`, `path`) and
`revise_song` (`path`, `change`) return the format guide (and for composing, the composing guide)
as embedded resources, followed by the loop from AGENTS.md and the composing guide: plan, write,
`validate_song`, `lint_song`, `build_song`, `render_song`, `check_adaptive` for an adaptive song,
`diff_songs` after a revision, and `listening_status`, reporting that nobody has listened.

## The workspace and its limits

Every path a tool takes is relative to the workspace. One rule covers every file a tool or its
child process opens:

- **Reading.** The named file and every file it implies (a song's `file` samples, a module's
  `.cozy.json` manifest, the listening ledger, the songs a directory holds) is resolved with
  `realpath` and must be inside the workspace's own real path. An absolute path, `..` out of the
  workspace, a symlink that leads out and a dangling symlink are refused. What a file is (song,
  module, WAV) is decided from its real path, so a module name that links to a song is treated as
  that song, samples included. `listening_status` finds the songs itself, by the command's own
  rule (a JSON file in a directory is a song when it parses as one, or does not parse at all),
  and passes the command only files it has vetted, with `--no-history`: the command runs no git
  and compiles no earlier version, whose samples nobody vetted. What leads out is listed as
  `refused`.
- **Writing.** No existing component of a destination, from the workspace down, may be a symlink.
  Child commands write only into a fresh staging directory in the operating system's temporary
  directory, and the server puts each result in place: with an exclusive create where a file may
  not be replaced (`save_song` and `import_module` without `overwrite`, so two calls racing for
  the same new file cannot both write it; an import that loses any of its files removes the ones
  it created), otherwise by renaming a temporary file beside the destination over it. A tool never writes over one of its own inputs (the same check the
  commands use), and lists every file it wrote. The reading tools write nothing at all.
- **Arguments.** Children get absolute paths and options joined to their values
  (`--flag=value`), so no file name or string can be read as an option.

| Limit | Value |
|---|---|
| One JSON-RPC message | 8 MiB |
| A song passed inline | 2,000,000 bytes of JSON (the hosted policy's `maxJsonBytes`) |
| A file a tool reads | 32 MiB |
| Wall clock of one call | 120 s (`--timeout`): one deadline set when the call is accepted; each child process and step gets what is left, and nothing is written after it |
| Audio rendered by one call | 600 s (`--max-render-seconds`): all of it, including every pass and transition of `check_adaptive` and every cue of `compare_loudness`; what does not fit is reported as not checked or not measured, and results give `renderedSeconds` |
| A structured result, serialized | 48 KiB (49,152 bytes); larger ones are cut, keeping their schema (and, for a tool that writes, kept whole in a file); `read_song` refuses a song over it |
| The readable text of a result | 48 KiB (49,152 bytes); longer text is cut at a line |
| Output of a child process | 32 MiB |
| Tool calls running at once | 4; more are refused, not queued |
| Paths in one call | 32 |

Cheap pure work (validating, the preset catalog) runs in the server. Everything that compiles,
renders or reads a module runs as a child process of the package's own commands (`json2it.js`
and the other converters, `lint.js --json`, `analyze.js`, `adaptive-check.js --json=-
--max-total-seconds=...`, `song-diff.js --json`, `listen.js status --json --no-history`, `mod-check.js`) or of
`tools/mcp-worker.js` (rendering, loudness within one audio budget, module import), in the
workspace, with the call's wall clock: a timeout or a cancellation kills it, the server keeps
answering, and the child's output never reaches the server's stdout. `build_song`'s MOD check
analyses samples and renders no song audio.

## Tests

`tests/mcp-server.test.js` starts the server in a temporary workspace and speaks to it over
stdio: the lifecycle and version negotiation in both eras, every tool on a song composed in the
test, the workspace rules, the bounds, resources and prompts, and that stdout carries only
protocol messages. It also calls the core handler without a process.
`tests/package-install.test.js` starts `cozy-mcp` from an installed package.
