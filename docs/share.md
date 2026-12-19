# Sharing a song: the embed player and share pages

Post a link to a song and have it play where the link is shown. Two parts do this:

- **The embed player**, `embed/` on the site (<https://tracker.coze.org/embed/>): a small page
  that plays one song, made to live in an iframe on another site. It also works opened directly.
- **Share pages**, written by `cozy-share` (`tools/share.js`): one static HTML page per song, with
  the tags that X, Mastodon, chat apps and blogs read without running JavaScript, the player in an
  iframe, a preview image and an oEmbed file.

## The embed player

```text
https://tracker.coze.org/embed/?song=<URL of the song>
```

| Parameter | What it does |
| --- | --- |
| `song` | The song: a module (`.it`, `.mod`, `.xm`, `.s3m`, `.sid`) or a song `.json`, which is compiled in the browser as the tracker does. An `http:` or `https:` URL, or a path relative to `embed/`. Other schemes, and URLs with a user name or password, are refused. A name without one of those extensions is tried as a module. |
| `title` | The title to show. Without it: the song's own title (the module header or the song JSON), then the file name. |
| `theme` | `auto` (the default: the system's light or dark), `light` or `dark`. |
| `muted` | `1` plays at volume 0 (for tests and agents). |

What it shows: Play and Stop on one button, the elapsed and total time, a position slider (seek
works for modules played by libopenmpt; SID tunes do not seek), volume, a level meter, the title,
and the Cozy Tracker mark, which opens the song in the full tracker in a new tab. From about
300 px of height the playing pattern scrolls in the middle of the frame; below that the player is
one or two rows, down to about 245 × 120 px.

Nothing plays until someone clicks Play inside the frame, and the audio engine (libopenmpt's
AudioWorklet, about 1.5 MB, or cRSID for SID) is fetched on the first Play. A frame tall enough
for the pattern fetches the song when it opens and shows its first pattern while idle, for song
JSON and Impulse Tracker modules (`player/it-grid.js` reads the patterns from the file); other
modules show their pattern once they play. A compact frame, and a browser that asks to save data,
fetch the song on the first Play. Loading, a refused fetch and a file that is too large (64 MiB
for a module, 16 MiB for a song JSON, as in the tracker) show as text in the frame.

It runs inside a sandboxed iframe (`sandbox="allow-scripts allow-same-origin allow-popups"`): it
opens no dialogs, uses no forms or storage and never navigates the page around it. Its content
security policy lets it load only its own files and the song.

On a phone the song keeps playing when the page goes to the background or the screen locks, and
the lock screen shows the title with play and pause, where the browser allows it
(`player/background-audio.js`: a silent `<audio>` element the player makes in memory plays beside
the song, because phones treat Web Audio alone as page sound, and the Media Session API names the
song). A pause from the lock screen holds the song where it is; the button in the frame then says
Resume. The jukebox does the same, with previous and next.

## Share pages

```sh
cozy-share <song.json | module> --url <https://your.site/path/> [--out <dir>]
           [--title <text>] [--description <text>] [--module-url <https://…>]
           [--player <embed URL>] [--image <card.png>] [--site @handle] [--check]
node tools/share.js songs/theme.json --url https://example.org/music/theme/ --out public/music/theme
```

`--url` is the absolute address the page will have, ending in `/`. It must be `https:`
(`http://localhost` is allowed for testing), because every address in the page is absolute.

The tool writes into `--out` (default `build/share/<name>/`):

| File | What |
| --- | --- |
| `index.html` | The page: title, description, the player, a link to open the song in the tracker, a link home. Open Graph tags (`og:title`, `og:description`, `og:url`, `og:image` with its size, `og:type`, `og:site_name`), X tags (`twitter:card` = `player`, `twitter:player` with its width and height, `twitter:image`, `twitter:site` with `--site`), a canonical link and an oEmbed discovery link. |
| `oembed.json` | The oEmbed answer, type `rich`, with the player iframe as `html`. Static, beside the page. |
| `card.png` | 1200 × 630: the song's waveform, rendered from the module with the same libopenmpt build the player uses (cRSID for SID), the title in a pixel font and the Cozy Tracker mark. A title with characters outside printable ASCII is left off the image, and the tool says so. `--image` uses your own PNG instead. |
| the module | A song JSON is compiled (Impulse Tracker, or SID for a song with a `sid` object); a module is copied. With `--module-url` nothing is copied and the pages point at that URL. |

The title is `--title`, else the song's own, else the file name. The description is
`--description`, else a line naming the format and length.

The player is shown at 480 × 480 (`twitter:player:width` and `height`, and the oEmbed size). A
square is the size at which the embed shows its tall layout, the scrolling pattern, with room for
four channels; a wide, short player would show only the compact row.

The output is the same for the same input (no dates or random names), so `--check` compares what
is in `--out` with what would be written and exits 1 when anything is missing or different. A
`card.png` with the same pixels counts as the same, whatever the compression. The tool writes only
its own files: it refuses to replace an `index.html` it did not write (one without
`<meta name="generator" content="cozy-share">`), or any of the other files while no such
`index.html` is there, and it never deletes anything.

## Hosting

- Put the files at the address you gave as `--url`. Any static host works.
- The player fetches the module from the page it is embedded in, which is another origin, so the
  module's host must allow cross-origin reads (`Access-Control-Allow-Origin`). GitHub Pages does
  by default. If the module stays beside the page on such a host, nothing else is needed.
- The default player is the one on tracker.coze.org. To use your own copy of the site, pass its
  embed address as `--player`, ending in `/`; the tracker and home links follow it (`../player/`, `../`).

## Where the player appears

- **X.** The page asks for a player card (`twitter:card` = `player`). Whether X shows the player
  in the post for a domain it has not seen before is not confirmed. Without the player, the post
  is expected to show the large card image linking to the page.
- Other sites and apps that read `twitter:player` or oEmbed may show the player; those that read
  only Open Graph show the image, title and description with a link.

## Privacy

The embed runs in the visitor's browser. It fetches the song the link names, from that song's
host (when a tall frame opens, otherwise when Play is pressed), and the site's own files; it sets
no cookies, stores nothing and sends nothing anywhere else. A share page loads only the player.

## The site's own pages

`s/<name>/` on tracker.coze.org has a share page for each track of the jukebox
(`listen/jukebox.js`), pointing at the module already in `demos/`. `node tools/share-site.js`
writes them and `node tools/share-site.js --check` checks them; the tests run the check.

The site's host tells browsers to keep a script for hours and a page for minutes. So the embed
page names its scripts with a version tag (`embed.js?v=…`), and `embed/embed.js` names the files
it imports with the same tag. The tag is a hash of those files: after changing the embed player or
a file it imports, run `node tools/embed-version.js` (`--check` checks it; the tests run the
check), and returning visitors get the change with the next copy of the page.

To get a track's link, use "copy link" in the jukebox (on the landing page and `/listen/`): each
playlist row has one, and so does the track that is playing. It copies the share page's address;
"share page" opens it. "copy embed" beside it copies the iframe code for another site (on a narrow
screen only the playing track shows it). A share page has the same two buttons, "Copy link" and
"Copy embed code", and the code in a box under "Embed this player". A jukebox with its own tracks
(`opts.tracks`) shows "copy link" for every track that names a `share` URL and "copy embed" for
every track that names an `embed` URL (the player page for the iframe).
