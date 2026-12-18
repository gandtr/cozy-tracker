# The player panel (an MCP App), a prototype

The MCP server ([mcp.md](mcp.md)) can show a player inside the chat of a client that displays
[MCP Apps](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx),
the MCP extension for interactive UI (`io.modelcontextprotocol/ui`). When the assistant calls
`open_player` on a song or a module, the client shows a panel in the conversation: play, stop,
volume, the position (order, pattern, row, time), the order list (click to jump) and the current
pattern's grid with channel names, following playback. It does not edit.

**This is a prototype.** Its first job is to find out what a host's sandbox allows, above all
whether a panel can make sound there. Its diagnostics section measures that and can be copied as
text. Nobody listens through the server: the panel plays for the person in the chat, and its
diagnostics record that code ran (frames rendered, clocks advancing), not that anyone heard it.

## Where it can appear

The server offers the panel only to a client that negotiates the extension. Any other client sees
the server unchanged, without `open_player`.

Claude's documentation ([Get started with MCP Apps](https://claude.com/docs/connectors/building/mcp-apps/getting-started))
says MCP Apps render in Claude Desktop for local servers started from `claude_desktop_config.json`.
Its example servers run that way, one of them with audio playback. Interactive connectors also
work in claude.ai on the web and in the mobile apps
([Use interactive connectors](https://claude.com/docs/connectors/interactive)), but those reach
remote servers, and this server runs only locally (stdio). Claude Code shows a tool's result as
text and draws no panel.

## Try it

### The local test host

`tools/mcp-app-host.js` is a dev tool with no dependencies. It plays the host's side:

1. Starts the real server with `--root`, negotiates the extension and calls `open_player`.
2. Loads the `ui://` resource in a sandboxed iframe on its own origin, with a CSP header.
3. Proxies the panel's tool calls and resource reads (read-only tools only).
4. Shows the protocol traffic and the panel's diagnostics.

It listens on 127.0.0.1 and prints one line with its URL:

```sh
node tools/mcp-app-host.js songs/lantern_walk.json --root .            # the SDK example host's CSP
node tools/mcp-app-host.js songs/lantern_walk.json --root . --strict   # the specification's default CSP
```

The two modes use these CSPs:

- **Normal** uses the CSP of the ext-apps SDK's example host (`examples/basic-host`), which
  allows `'unsafe-eval'`, `blob:` and `data:`.
- **`--strict`** uses the specification's default for a resource that declares no domains. It
  refuses WebAssembly and `blob:`/`data:` worklets, so the panel falls back to the server render.

Other options:

- `--port <n>` chooses the port.
- `--modern` talks to the server per request (protocol 2026-07-28) instead of through
  `initialize`.

### Claude Desktop

Add the server to `claude_desktop_config.json` (**Settings > Developer > Edit Config**). Use
absolute paths, and Node 24 or later. The app may not see your shell's `PATH`, so give the full
path to `node` (the output of `which node`):

```json
{
  "mcpServers": {
    "cozy-tracker": {
      "command": "/ABSOLUTE/PATH/TO/node",
      "args": ["/ABSOLUTE/PATH/TO/cozy-tracker/tools/mcp-server.js", "--root", "/ABSOLUTE/PATH/TO/YOUR/PROJECT"]
    }
  }
}
```

The tools work only in that directory. To work on another project, change `--root`.

Restart the app, or use **Developer > Reload MCP Configuration** with developer mode on. Then
ask: "Open the player on songs/lantern_walk.json". If Claude asks whether to display the app,
allow it.

Open **Diagnostics** in the panel and press **Run audio checks**, which plays two short, quiet
tones. Then press **Copy as text**, or **Send to chat**, which posts the readout as your message.
Developer tools for the panel: **Help > Troubleshooting > Enable Developer Mode**, then
Cmd+Option+I.

## How it works

**Negotiation.** A client advertises the extension in `capabilities.extensions`:

- In `initialize`, for 2025-11-25 and 2025-06-18.
- In each request's `_meta["io.modelcontextprotocol/clientCapabilities"]`, for 2026-07-28.

In both cases it lists `mimeTypes: ["text/html;profile=mcp-app"]`. Such a client gets:

- the extension in the server's capabilities;
- the three tools below;
- the resource `ui://cozy-tracker/player`.

In 2026-07-28, results that differ by capability have `cacheScope: "private"`.

**The tools.** Each links to the resource through `_meta.ui.resourceUri`, and also through the
deprecated `_meta["ui/resourceUri"]`:

- `open_player { path }` is visible to the model and to the panel. Its text gives the model a
  short summary and says that nobody has heard the song. Its structured result gives the panel
  the song's structure.
- `player_chunk { path, kind, offset, etag? }` and `player_pattern { path, pattern, from?, etag? }`
  are visible to the panel only (`visibility: ["app"]`). Through them the panel fetches what does
  not fit in one result (the server's limit is 48 KiB a result):
  - the compiled module, in base64 chunks of 32 KiB;
  - the fallback render, 22,050 Hz mono 16-bit little-endian PCM, at most 300 s;
  - the render's row timeline;
  - pattern grids, a pattern or part of one at a time.

The panel uses tool calls rather than `resources/read` because tools can be hidden from the
model, and chunks keep every message small, well under the roughly 150,000 characters at which
Claude stops passing a tool result inline. A resource is read whole.

All three read only, and every path follows the workspace rules of [mcp.md](mcp.md).

**The resource.** One HTML document of about 0.8 MB, built by the server from
`player/mcp-app/`. It fetches nothing. The libopenmpt AudioWorklet (`player/vendor/chiptune3/`
and `player/adaptive-sections.js`, unedited) is bundled into one module and embedded as gzip and
base64; the page carries both licence texts.

**Playback.** The panel tries these in order and says which one it uses:

1. libopenmpt in the panel: the worklet loaded from a `blob:` URL, or a `data:` URL if that is
   refused, plays the compiled module.
2. The server render, played as a Web Audio buffer, or as a WAV in an `<audio>` element.
3. No sound: the panel says so and stays a viewer.

## What is unknown until measured

None of the following is documented, for the MCP Apps specification or for Claude:

- the CSP and sandbox Claude Desktop applies to an app from a local server;
- whether WebAssembly (`'wasm-unsafe-eval'`) is allowed;
- whether `blob:` and `data:` URLs, workers and AudioWorklets are allowed;
- whether `AudioContext` and `<audio>` may play after a click inside the panel;
- how large a message the host relays to the panel.

The diagnostics measure each of these.

## What the prototype does not do

- No editing.
- It never sets `ui.domain`: Claude does not support it for local servers.
- It requests no permissions.
- It shows only the inline display mode.
- `build_song` is not linked to the panel. A panel after every build, of every format (SID and
  MIDI cannot play here), would be noise. The assistant calls `open_player` when someone wants to
  hear or see a song.
- The test host uses one sandboxed iframe on its own origin, as the draft specification allows.
  It does not use the stable specification's double-iframe proxy.
