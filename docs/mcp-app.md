# The player panel (an MCP App)

The MCP server ([mcp.md](mcp.md)) can show a player and editor inside the chat of a client that
displays
[MCP Apps](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx),
the MCP extension for interactive UI (`io.modelcontextprotocol/ui`). When the assistant calls
`open_player` on a song or a module, the client shows a panel in the conversation.

Nobody listens through the server: the panel plays for the person in the chat. Its diagnostics
record that code ran (frames rendered, clocks advancing, channel levels), not that anyone heard it.

## What the panel does

**Playing.**

- Play, Stop, volume, and the position (order, pattern, row, time).
- The order list (click to jump), **◀ order** and **order ▶**, and the pattern grid with the
  channel names.
- Click a row number to play from that row.
- **Follow** (on by default): the grid follows playback. Moving the cursor turns it off; the
  button turns it on again.
- **Loop pattern** repeats the pattern at the current order. How exactly depends on the
  playback path (below), and the panel says which applies.
- **M** and **S** in each channel's heading mute and solo it, as in the browser tracker: a solo
  silences every other channel. While libopenmpt plays in the panel, a level meter under each
  channel's name shows its level. Mute and solo stay through Stop, Play, a jump and a reload.
- **Larger** asks the client for its larger display mode (`fullscreen`), when the client offers
  one; **Back to the chat** returns.

**Themes.** The panel looks like the browser tracker: its navy surfaces, each channel in the
tracker's colour, and the note, instrument, volume and effect columns in theirs. The light theme
uses the same hues, darkened until every text colour meets WCAG 2.2 AA (4.5:1). The panel follows
the client's theme (`hostContext.theme`), or the system's (`prefers-color-scheme`) when the client
sends none. **Theme** at the foot of the panel sets Auto, Light or Dark. The choice is kept in the
panel's `localStorage` when the client's sandbox allows it, so later panels use it too; otherwise
it lasts as long as the panel. The page around the tracker takes the client's own colours, corner
radius, focus ring and font (its style variables) while the panel shows the client's theme, and
its own colours when you pick the other one. The grid is set in IBM Plex Mono and the title in
Archivo, embedded in the page (SIL Open Font License 1.1); a client whose sandbox refuses embedded
fonts shows its own fonts instead. The diagnostics say which theme is in use, why, whether the
choice could be stored, and whether the fonts loaded.

**The link.** The panel contains one link, to the project site (tracker.coze.org). A click asks
the client to open it (`ui/open-link`,
[specification, "MCP Apps Specific Messages"](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx#mcp-apps-specific-messages));
if the client refuses, the panel tries a new window, and if the sandbox blocks that too it shows
the address to copy. The panel never opens any other address, and never one taken from a song or
a tool result. Nothing is fetched: the click only asks the client.

**Keys** (the grid has focus; everything is also reachable with Tab, and focus is visible):

| Key | What it does |
|---|---|
| Space | play or stop |
| Arrows, Page Up/Down, Home, End | move the cursor |
| Enter | play from the cursor's row |
| `-` and `=` | previous and next order |

**Editing a song JSON.** The panel edits a song file (`.json`) that has no generator beside it.
Click a cell, or press **Edit**, for edit mode (the button shows whether it is on); the keys are
the browser tracker's:

- `z s x d c v g b h n j m` and `q 2 w 3 e …` enter notes; `[` and `]` change the octave.
- `a` is note off, `1` is note cut, Delete or Backspace clears the cell.
- `;` and `'` go to the volume and effect boxes, which the tracker's own checks validate.
- The instrument box follows the channel the cursor is in.
- Ctrl/Cmd+Z undoes and Shift+Ctrl/Cmd+Z redoes; Ctrl/Cmd+S saves.
- The pattern at the current order, inserting and removing an order, and BPM and speed have
  their own controls.

Edits compile on the server (`player_compile`, which writes nothing) and play in the panel
straight away, from where playback was. They are not saved until you press **Save**. The panel
says when it has unsaved edits. A panel cannot ask before it closes: closing it, or the
conversation, loses edits that were not saved.

**What stays read-only, and why.** The panel says why in each case:

- A module (`.it`, `.mod`, …) is binary. Edit the song it was built from, or import it as a song
  with `import_module`.
- A song with a generator beside it (`<name>.gen.js`): the generator is the song's source, so
  edit the generator and run it. The browser tracker's preview and `save_song` refuse it the same
  way.
- A song whose JSON is larger than an inline song may be (`save_song`'s limit, 2,000,000 bytes)
  cannot be sent back to the server.

**Saving.** Save calls `player_save` with the song's path, the song, and the content hash the
panel loaded:

- The song is validated with the same validator as `save_song`.
- A song with a generator is refused, and so is any path outside the workspace, through a
  symlink, or not a song's (`.json`, not `.cozy.json`). These are the workspace rules of
  [mcp.md](mcp.md).
- The file must still have that content hash (SHA-256 of its bytes). If it changed on disk since
  the panel loaded it, nothing is written. The panel then offers **Reload from disk** (your edits
  are discarded) or **Keep editing**. It never overwrites silently.
- The write goes through a temporary file beside the song, renamed over it after one more check
  that the file is the version just checked (`tools/preview-write.js`, the preview server's rule).
  Saves run one at a time. The file is written as `save_song` writes it
  (`JSON.stringify(song, null, 1)`), and the new hash comes back for the next save.

**Telling the model.** After a save, and only after one that wrote the file, the panel sends
`ui/update-model-context`
([specification, "MCP Apps Specific Messages"](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx#mcp-apps-specific-messages)).
The text names the files saved and says the model must read the song again before revising it.
Each update replaces the last, so it lists every save made in the panel. If the client refuses
the method, the panel shows **Tell the assistant**. Only a click on that button sends the same
news into the chat, as a message from you (`ui/message`). The panel never sends a message on its
own.

## Where it works

The server offers the panel only to a client that negotiates the extension. Any other client
sees the server unchanged, without `open_player`.

The maintainer ran the panel in the Claude desktop app on 2026-12-18, with the server started
from `claude_desktop_config.json`, in a chat and in a Code session. It rendered inline, played
through the libopenmpt AudioWorklet and WebAssembly, and all of its diagnostics passed. That run
was of the earlier player, before mute, solo and editing; the editing, the save and the
model-context update have been checked in the local test host only.

On 2026-12-19 the maintainer ran the current player on Linux in two apps:

- **The Claude desktop app** (19.28495, Anthropic's Linux build), in a Code session with the
  server started by the Claude Code plugin. The panel rendered inline and played two songs.
- **The ChatGPT desktop app** (26.1212, a repackaged build of OpenAI's binary), in Codex with the
  server started from a `.codex/config.toml` entry ([plugin.md](plugin.md#codex)). The panel
  rendered inline and played through libopenmpt. The grid followed playback, and mute and solo
  worked.

In both apps the panel showed a generator song as read-only, as it should. Editing and saving
were not tried in either app on Linux.

The same day the maintainer recorded the current player in a conversation in the Claude desktop
app on macOS (the recording on the site's front page, `assets/panel-demo.mp4`). The panel played
a song, muted channels, looped a pattern, changed two notes with Edit on and saved the song to
its file. The recording does not show whether the assistant received the model-context update
after the save.

Claude's documentation ([Get started with MCP Apps](https://claude.com/docs/connectors/building/mcp-apps/getting-started))
says MCP Apps render in Claude Desktop for local servers. Interactive connectors also work in
claude.ai on the web and in the mobile apps
([Use interactive connectors](https://claude.com/docs/connectors/interactive)), but those reach
remote servers, and this server runs only locally (stdio).

## Try it

### The local test host

`tools/mcp-app-host.js` is a dev tool with no dependencies. It plays the host's side:

1. Starts the real server with `--root`, negotiates the extension and calls `open_player`.
2. Loads the `ui://` resource in a sandboxed iframe on its own origin, with a CSP header.
3. Proxies the panel's tool calls and resource reads: read-only tools, and the panel's own
   app-only tools (so Save works there and writes inside `--root`).
4. Offers the inline and fullscreen display modes.
5. Takes `ui/update-model-context` and shows what the model would get, and shows the `ui/message`
   messages, the protocol traffic and the panel's diagnostics.

It listens on 127.0.0.1 and prints one line with its URL:

```sh
node tools/mcp-app-host.js songs/demo.json --root .            # the SDK example host's CSP
node tools/mcp-app-host.js songs/demo.json --root . --strict   # the specification's default CSP
```

Save writes the song in `--root`: to try it without touching your copy, point `--root` at a copy
of the project.

The two modes use these CSPs:

- **Normal** uses the CSP of the ext-apps SDK's example host (`examples/basic-host`), which
  allows `'unsafe-eval'`, `blob:` and `data:`.
- **`--strict`** uses the specification's default for a resource that declares no domains. It
  refuses WebAssembly and `blob:`/`data:` worklets, so the panel falls back to the server render.

Other options:

- `--port <n>` chooses the port.
- `--modern` talks to the server per request (protocol 2026-07-28) instead of through
  `initialize`.
- `--no-open-links` neither advertises nor takes `ui/open-link`, so the site link's fallbacks
  show. Without it, the host lists the links the panel asks it to open, and opens none.
- `--no-model-context` answers `ui/update-model-context` as an unknown method, as a client
  without it would, so the **Tell the assistant** button appears after a save.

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
ask: "Open the player on songs/demo.json". If Claude asks whether to display the app,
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
- the five tools below;
- the resource `ui://cozy-tracker/player`.

In 2026-07-28, results that differ by capability have `cacheScope: "private"`.

**The tools.** Each links to the resource through `_meta.ui.resourceUri`, and also through the
deprecated `_meta["ui/resourceUri"]`:

- `open_player { path }` is visible to the model and to the panel. Its description asks the model
  to call it when the user wants to hear, see or edit a song, and after a build when the user
  asked to listen. `build_song` does not open the panel by itself. The text gives the model a
  short summary: whether the panel can edit the file, and that nobody has heard the song. The
  structured result gives the panel the song's structure, `edit { editable, reason, hash, bytes }`
  and an etag.
- These are visible to the panel only (`visibility: ["app"]`):
  - `player_chunk { path, kind, offset, etag?, mute? }` fetches what does not fit in one result
    (the server's limit is 48 KiB a result) in base64 chunks of 32 KiB: the compiled module;
    the fallback render (22,050 Hz mono 16-bit little-endian PCM, at most 300 s) and its row
    timeline, with the channels in `mute` silent; and the song file's bytes (kind `song`), which
    the editor starts from.
  - `player_pattern { path, pattern, from?, etag? }` returns pattern grids, a pattern or part of
    one at a time.
  - `player_compile { path, song }` compiles an edited song in memory. Its etag (`draft-…`) names
    it in the two tools above.
  - `player_save { path, song, hash }` writes, as described above.

The panel uses tool calls rather than `resources/read` because tools can be hidden from the
model, and chunks keep every message small, well under the roughly 150,000 characters at which
Claude stops passing a tool result inline. A resource is read whole. An edited song goes to the
server whole, in one call (at most 2,000,000 bytes of JSON).

**The resource.** One HTML document of about 1.0 MB, built by the server from
`player/mcp-app/`. It fetches nothing. The libopenmpt AudioWorklet (`player/vendor/chiptune3/`
and `player/adaptive-sections.js`, unedited) is bundled into one module and embedded as gzip and
base64; the page carries both licence texts. Also inline, as `data:` URLs: the two fonts
(`player/mcp-app/fonts/`, copies of the site's `assets/fonts/` files, with their licence texts)
and the Cozy Tracker mark (`player/mcp-app/mark-64.png`; the specification's default CSP allows
`data:` images). The theme logic is `player/mcp-app/theme.js` and the site link
`player/mcp-app/site.js`, both tested headlessly.

The editor is `player/mcp-app/editor.js` over the browser tracker's own files:
`player/tracker-doc.js` (the document, undo and redo), `player/pattern-grid.js` (the cell text)
and `player/cell-edit.js` (the keys, note names and the volume and effect checks, which the
tracker's `player/tracker.js` imports too). The server inlines each file as it is, in a scope of
its own, so there is one copy of the rules.

**Playback.** The panel tries these in order and says which one it uses:

1. libopenmpt in the panel: the worklet loaded from a `blob:` URL, or a `data:` URL if that is
   refused, plays the compiled module. Mute and solo go to the worklet, as in the browser
   tracker. The worklet has no pattern loop of its own, so **Loop pattern** sends playback back to
   the pattern's start when a position report shows it left. A few milliseconds of the next
   pattern can sound before it does.
2. The server render, played as a Web Audio buffer, or as a WAV in an `<audio>` element.
   - A mute or solo asks the server for a new render with those channels silent. While playing,
     playback goes on from where it was once the render arrives; until then it is silent.
   - Loop pattern loops that pattern's stretch of the render exactly. Through an `<audio>`
     element there is no exact loop, so the panel turns the button off and says why.
   - Every new render request is a run of the play gate (`bridge.js` `createGate`). Stop,
     another change or another Play cancels it, and nothing stale starts.
3. No sound: the panel says so and stays a viewer.

**Size.**

- The grid has a compact height and scrolls inside the panel.
- In the fullscreen display mode it fills the height the client gives.
- The panel reports its size (`ui/notifications/size-changed`) whenever it changes.
- It works at 320 px wide; the grid then scrolls sideways.

## Diagnostics

**Diagnostics** (collapsed) measures, among other things:

- WebAssembly, `eval`, workers, worklets, `AudioContext`, `<audio>`;
- tool calls and resource reads through the client;
- the module, render and song fetches;
- `player_compile` and `player_save`;
- `ui/update-model-context` after a save, and whether the client advertised it
  (`hostCapabilities.updateModelContext`, which the extension's current schema defines and the
  2026-01-26 specification text does not);
- `ui/request-display-mode` from the Larger button, and the client's `availableDisplayModes`;
- the size reported;
- the theme in use and why, whether the theme choice could be stored, and whether the embedded
  fonts loaded;
- what happened to a click on the site link (the client opened it, a window opened, or neither);
- the channels muted, and the worklet's channel levels over the last second.

## What the client does not document

None of the following is documented for Claude, as far as the documentation read on 2026-12-18
goes. The diagnostics measure each of them where they can:

- the CSP and sandbox Claude Desktop applies to an app from a local server;
- how large a message it relays from the panel to the server (an edited song goes in one call);
- whether it takes `ui/update-model-context`, when the model sees the context, and whether it
  shows it to the person. The specification allows a client to defer it to the next message or
  to drop repeats.

Claude's documentation does describe `ui/message` (the person agrees to each message, or sends it
from their message box) and the display modes. A `fullscreen` request is granted only from a
recent click in the panel, and may open the side panel.

## What the panel does not do

- No sample or instrument editing, no new patterns, and no channel renaming or adding. These
  are in the browser tracker (the preview, `cozy-preview`).
- No "save as" to another file. The panel saves only the file it opened.
- It never sets `ui.domain`: Claude does not support it for local servers. It requests no
  permissions.
- `build_song` is not linked to the panel. A panel after every build, of every format (SID and
  MIDI cannot play here), would be noise.
- The test host uses one sandboxed iframe on its own origin, as the draft specification allows.
  It does not use the stable specification's double-iframe proxy.
