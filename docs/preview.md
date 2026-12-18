# cozy-preview: the tracker on your own project

`cozy-preview` (`tools/preview.js`) is a small local web server that opens the browser tracker
(`player/`) on the songs and modules in your project. You can play and stop a song, change the
volume, tempo and pitch, step through its patterns and orders, mute and solo tracks, edit cells
and the order list, and save the song back to its file. An assistant that wrote the song cannot
hear it; this is how you do.

It runs on your computer and listens on `127.0.0.1` only. It opens no outgoing connection, and
the page loads nothing from the network.

## Start and stop

```sh
cozy-preview                         # the working directory is the project
cozy-preview songs/theme.json        # open this song directly
cozy-preview build/theme.it --port 8130 --root ~/games/my-game
node tools/preview.js songs/theme.json   # from a checkout of this repository
```

It prints one line and keeps running:

```text
cozy-preview: open http://127.0.0.1:53817/?token=…  (serving /home/you/my-game; Ctrl+C stops it)
```

Open that URL in your browser. Ctrl+C in the terminal, or stopping the process, stops it. The
port is a free one unless `--port` names it; the server never listens on any other address, and
there is no option to make it.

The workspace is `--root` or the working directory, as for the MCP server ([mcp.md](mcp.md)); a
song or module named on the command line is relative to it and must be inside it. With the plugin
installed ([plugin.md](plugin.md)) the assistant can start the preview for you when it has a
shell: the skill runs `node <plugin folder>/tools/preview.js <song>` (the plugin folder is two
levels above the skill file) in the background from the project directory and gives you the URL.
Installed from npm, the command is `cozy-preview`.

## What it serves

| URL | What | Token |
|---|---|---|
| `/` | An index of the project's songs and modules, each a link that opens it in the tracker, with its title and whether it is adaptive | yes |
| `/?token=…` | The first visit: sets the token cookie, then leaves for `/` (or the song named on the command line) | in the URL |
| `/player/…` | The tracker page and exactly the package files it loads (below) | no |
| `/project/<path>` | The project's song JSON, `.cozy.json` manifests, modules (`.it`, `.mod`, `.xm`, `.s3m`, `.sid` and the other formats libopenmpt plays) and WAV files | yes |
| `/project/sid/driver.s`, `voice.s` | The package's SID driver sources, which the page compiles a SID song with | yes |
| `/__cozy/hello` | What the page probes to turn on its save controls | yes |

The index scans at most six directory levels and 5,000 entries and lists at most 500 files. It
skips `node_modules`, `.git` and every dot file and dot directory, and it does not follow
symlinks. A `.json` file is listed when it reads as a song (it has `patterns` and `order`); a
module is adaptive when a `.cozy.json` manifest sits beside it.

The package files are not a directory: the server walks the static imports of
`player/index.html` when it starts (`import … from`, `export … from`, `import()` and
`new URL('./…', import.meta.url)`, which is how the page names its workers, its worklets and the
SID player's WASM) and serves those files and nothing else. Today that is `player/index.html`,
13 more modules under `player/` (the tracker, its document model, compile, preview and
module-conversion workers, the SID player and worklet, the adaptive scheduler the worklet uses),
the vendored `player/vendor/chiptune3/` player, worklet and libopenmpt build (WASM inside the
JavaScript), `player/vendor/crsid/crsid.wasm`, `vendor/itwriter/index.js`, 18 modules under
`tools/` that compile songs in the page (`synth.js`, `wav.js`, `validate-song.js`,
`sid-compile.js`, `it2json-core.js`, `tools/hosted/admit.js` and what they import), and the two
SID driver sources. No dot file, nothing from `tests/`, `docs/`, the site pages or the rest of
`tools/` is served. `tests/preview.test.js` walks the same imports with its own scanner and checks
that the list is exactly that.

Every response carries `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`,
`Cross-Origin-Opener-Policy: same-origin`, `X-Frame-Options: DENY` and this
Content-Security-Policy:

| Directive | Why |
|---|---|
| `default-src 'none'` | Nothing the policy does not name. |
| `script-src 'self' 'sha256-…' 'wasm-unsafe-eval'` | The page's modules from this server; its one inline module script by its hash (computed from the file when it is served); WebAssembly compilation for libopenmpt and the SID emulator. No `unsafe-inline`, no `unsafe-eval`. Worklets fall under this directive. |
| `worker-src 'self'` | The preview-compile and module-conversion workers. |
| `connect-src 'self'` | The page's and the workers' `fetch`: songs, modules, samples, the driver, saves. |
| `style-src 'self' 'unsafe-inline'` | The tracker's own `<style>` and `style` attributes. |
| `img-src 'self' data:` | Nothing today but an empty `data:` icon on the server's own pages. |
| `base-uri 'none'`, `form-action 'none'`, `frame-ancestors 'none'` | No `<base>` rewriting, no form posts, no framing by another page. |

Files answer `HEAD`, carry an `ETag` and honour a single byte range (`206`, `416` past the
end). There are no directory listings. A malformed URL, a stray `%`, an encoded slash or
backslash, a NUL, a dot segment or any path outside these gets a 4xx answer.

## The threat model: every web page you have open

A server on `127.0.0.1` is reachable from every web page in your browser: any site can send it
requests, though without CORS it cannot read the answers. The preview defends against that:

- **Host.** Every request must name `127.0.0.1:<port>` or `localhost:<port>` in its `Host`
  header, or it gets 403. This defeats DNS rebinding, where a site makes its own name resolve to
  `127.0.0.1` and then reads the answers as same-origin.
- **Origin and Sec-Fetch-Site.** No CORS headers are ever sent. A request whose `Origin` is
  present and is not the server's own origin (as its `Host` names it) gets 403, and so does a
  request to the workspace or the API that the browser marks as started by another site
  (`Sec-Fetch-Site: cross-site` or `same-site`; `same-site` covers other servers on
  `127.0.0.1`). Navigations to the pages are allowed from anywhere: they read nothing without the
  token.
- **The token.** Each run makes a random 256-bit token. Everything under `/project/`, the probe,
  the index and every save need it, compared in constant time; without it the answer is 403. The
  printed URL carries it once. That first visit sets it as a cookie (`HttpOnly`,
  `SameSite=Strict`, `Path=/`, named after the port so two previews do not overwrite each other)
  and moves on to a page without the token in the address, by a refresh this page starts itself,
  so the cookie goes along even when you opened the URL from a link on another site. The cookie
  is the carrier because the tracker's own fetches need it too: the page's song and module loads,
  the preview worker's sample and driver fetches, and its audio worklets. A cookie reaches all of
  them without changing how the tracker fetches, and `HttpOnly` keeps it away from scripts.
  `SameSite=Strict` keeps the browser from attaching it to any request another site starts. A
  token in a header, handed over from the URL's fragment, would have needed every fetch in the
  tracker and its workers rewritten. No answer carries the token, and `Referrer-Policy:
  no-referrer` keeps the first URL out of `Referer` headers.
- **Writes.** There is one way to write: `PUT` of a song JSON to a path under `/project/`. It
  needs the token, the header `X-Cozy-Preview: save` (a plain HTML form cannot send a custom
  header, and a cross-origin script would need a CORS preflight, which is refused) and
  `Content-Type: application/json`. The body is at most 16 MiB (the page's own limit for a song
  file), is parsed and checked with `validateSong` before anything is written, and is written as
  `JSON.stringify(song, null, 1)`, the format of ⬇ json. The destination must end in `.json` (not
  `.cozy.json`), lie inside the workspace with no symlink anywhere on its path and no dot file or
  dot directory in it, and be either a song this run served (the song you opened, or one you saved
  earlier) or a file that does not exist yet. Any other existing file is never replaced. A song
  with a generator beside it (`<name>.gen.js`) is refused, as the MCP server's `save_song`
  refuses it: the generator is the song's source; edit it and run it. There is no delete and no
  other method (`405`).
- **A save lands only on the version it checked** (`tools/preview-write.js`). Saves run one at a
  time. The page sends `If-Match` with the ETag of the response its song was loaded from, and a
  file that changed since is refused (`412`); without `If-Match` the server compares with the
  version it found when the save began. The new text goes to a temporary file in the same
  directory; then the file's ETag is read once more and must still match, and the temporary file
  is renamed over it. A new file is created by hard-linking the temporary file to its name, which
  fails if anything is there by then (`412`; on a file system without hard links, an exclusive
  copy). **What remains:** another program that writes the file in the instant between that last
  ETag read and the rename is replaced, and the preview reports the save as done. The ETag is the
  file's size, modification time in nanoseconds and inode, so on a file system with coarse
  timestamps an in-place edit of the same size within one timestamp tick is not seen either.
- **Limits.** Headers at most 16 KiB and within 10 s; a whole request within 60 s; 32
  connections at once; idle sockets close after 2 minutes; saves one at a time.

What this does not cover:

- **Other programs on your computer.** Anything running as you can read your files without the
  preview, and can read the token from your terminal or the browser's cookie store. Cookies are not separated by port: another server of your own on
  `127.0.0.1` or `localhost` that your browser visits receives the cookie. It changes every run.
- **Other people on your computer** who can connect to `127.0.0.1`: they can reach the port, but
  not the workspace without the token.
- **A browser that sends neither `Origin` nor `Sec-Fetch-Site`.** The token still protects the
  workspace and the writes; the header checks are the second line.
- **Plain HTTP.** Traffic on the loopback interface is not encrypted; it never leaves the
  computer.
- **The package files** (`/player/…`) are served without the token: they are the open-source
  page, the same files tracker.coze.org serves.

## Saving and the change notice

Served by `cozy-preview`, the tracker page (and only then: the server adds
`<meta name="cozy-preview">` to it, and the page probes `/__cozy/hello` only when that element is
there) shows **save** and **save as…** in its toolbar, and Ctrl/Cmd+S saves. On tracker.coze.org
nothing changes and nothing extra is requested.

- **save** writes the open song back to the file it came from, if it is a `.json` in the
  project. Otherwise it asks for a name, as **save as…** does.
- **save as…** asks for a path in the project ending in `.json` and creates that file; it never
  replaces one that exists. The song then counts as opened from it.
- A module (`.it`) opens and plays as usual; ✎ edit converts it to a song with the existing
  flow. Saving the converted song asks for a name (the module's, with `.json`, beside it) and
  writes a new file; the module itself is never written.
- A save belongs to the song it was started for: the file it goes to and the ETag it checks
  against are kept with that song, taken from the load that opened it (never from an older load
  that finished later). While a save is in flight, no other song opens (the status says to wait),
  and no save starts while a song is opening. If a song opened some other way meanwhile, the
  save's answer changes nothing about it.
- The status next to the buttons says what was saved, or the server's reason when it refused
  (an invalid song, a generator, a file that exists, a file that changed on disk). The song
  stays unsaved until a save succeeds; the "discard unsaved edits?" question works as before.

Every 2 seconds, while the tab is visible, the page asks for the open file's `ETag` (`HEAD`).
When it changes, because the assistant revised the song or you rebuilt the module, the page says
so ("… changed on disk", and whether you have unsaved edits) and offers **reload from disk**.
Reloading goes through the page's usual load, which asks "Discard unsaved edits?" first. Nothing
reloads without that click. A save of your own does not trigger the notice. When a save finds
that the file changed since you opened it, the page asks whether to replace it.

Nothing here plays audio for the assistant: it still has not heard the song. Only you have.
