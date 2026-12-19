/**
 * Background playback and the lock screen, for a page that plays through Web Audio.
 *
 * A phone treats Web Audio alone as page sound: iOS mutes it with the ringer switch and stops it
 * when the page is hidden or the screen locks, and neither iOS nor Android shows it on the lock
 * screen. Both treat a playing <audio> element as music. So while the page's own player plays,
 * this keeps a silent <audio> element playing beside it (the "keeper") and describes the music to
 * the system through the Media Session API: title and artwork, play/pause/next/previous buttons
 * and the position. The keeper carries no sound; the music stays on the page's AudioContext.
 *
 *   const bg = createBackgroundAudio();
 *   bg.actions({ play, pause, nexttrack, previoustrack });   // what the system's buttons do
 *   bg.playing();            // inside the click that starts or resumes the music
 *   bg.watch(audioContext);  // resume the context after a phone call or a return to the page
 *   bg.describe({ title, artist, album, artwork: [{ src, sizes, type }] });
 *   bg.position(durationSeconds, positionSeconds);
 *   bg.paused();  bg.stopped();
 *
 * When the system pauses the keeper itself (another app starts playing, a phone call), the
 * `pause` action runs, so the music does not play on over the other app. Every browser API used
 * here is optional: where one is missing, or refuses, the call does nothing and the page plays as
 * before. Nothing is fetched and nothing is stored.
 */

const SILENCE_SECONDS = 6; // Chrome on Android shows media controls only for media of 5 s or more
const SILENCE_RATE = 48000; // iOS mixes Web Audio down to the element's quality: keep it high

/** A WAV file of silence (16-bit stereo), as bytes. */
export function silenceWav(seconds = SILENCE_SECONDS, rate = SILENCE_RATE) {
  const channels = 2, bytesPerFrame = channels * 2, dataBytes = Math.round(seconds * rate) * bytesPerFrame;
  const bytes = new Uint8Array(44 + dataBytes), view = new DataView(bytes.buffer);
  const tag = (at, text) => { for (let i = 0; i < 4; i++) bytes[at + i] = text.charCodeAt(i); };
  tag(0, 'RIFF'); view.setUint32(4, 36 + dataBytes, true); tag(8, 'WAVE');
  tag(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, channels, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * bytesPerFrame, true); view.setUint16(32, bytesPerFrame, true); view.setUint16(34, 16, true);
  tag(36, 'data'); view.setUint32(40, dataBytes, true);
  return bytes;
}

const ACTIONS = ['play', 'pause', 'stop', 'previoustrack', 'nexttrack', 'seekto'];

/**
 * The keeper and the media session of one player on the page. `env` is the window (a test passes
 * its own). See the top of the file for the calls.
 */
export function createBackgroundAudio(env = globalThis) {
  const session = () => env.navigator?.mediaSession ?? null;
  let keeper = null, keeperUrl = null, wanted = false, disposed = false;
  let context = null, handlers = {};

  const run = (name, detail) => { try { handlers[name]?.(detail); } catch { /* the page's handler failed: not ours to report */ } };

  function ensureKeeper() {
    if (keeper || disposed) return keeper;
    try {
      keeperUrl = env.URL.createObjectURL(new env.Blob([silenceWav()], { type: 'audio/wav' }));
      const el = new env.Audio();
      el.loop = true;
      el.preload = 'auto';
      el.playsInline = true;
      el.disableRemotePlayback = true; // silence is nothing to send to a speaker in another room
      el.setAttribute?.('x-webkit-airplay', 'deny');
      el.src = keeperUrl;
      // The system paused it (another app took the sound, a call came in): the music pauses too.
      // The event arrives a task after the pause, so one from the page's own paused() or stopped()
      // can land after the next playing(): the element plays again by then, and it is ignored.
      el.addEventListener('pause', () => { if (wanted && !disposed && el.paused) { wanted = false; setState('paused'); run('pause'); } });
      keeper = el;
    } catch { keeper = null; }
    return keeper;
  }

  function setState(state) {
    try { const s = session(); if (s) s.playbackState = state; } catch { /* not settable here */ }
  }

  // The context stops when a call or another app interrupts it, and iOS does not always start it
  // again: resume it when its state changes while music is wanted, and when the page comes back.
  function resume() {
    if (!wanted || disposed || !context || context.state === 'running' || context.state === 'closed') return;
    try { context.resume()?.catch?.(() => {}); } catch { /* refused: the next click resumes it */ }
  }
  const onVisible = () => { if (env.document?.visibilityState !== 'hidden') resume(); };
  env.document?.addEventListener?.('visibilitychange', onVisible);

  function setActions(next) {
    const s = session();
    for (const name of ACTIONS) {
      if (typeof next[name] === 'function') handlers[name] = next[name]; else delete handlers[name];
      if (!s?.setActionHandler) continue;
      // An action a browser does not know throws: each is set on its own.
      try { s.setActionHandler(name, handlers[name] ? (detail) => run(name, name === 'seekto' ? detail?.seekTime : detail) : null); } catch { /* unknown here */ }
    }
  }

  return {
    /** What the system's media buttons do: { play, pause, stop, previoustrack, nexttrack, seekto(seconds) }. Leave one out to hide it. */
    actions(next = {}) { if (!disposed) setActions(next); },

    /** The music plays: call inside the click that starts or resumes it, so the keeper may start. */
    playing() {
      if (disposed) return;
      wanted = true;
      // iOS 17+: the page's sound is music (plays with the ringer off, keeps playing when hidden).
      try { if (env.navigator?.audioSession) env.navigator.audioSession.type = 'playback'; } catch { /* read-only here */ }
      const el = ensureKeeper();
      try { if (el?.paused) el.play()?.catch?.(() => {}); } catch { /* refused: the music still plays */ }
      setState('playing');
      resume();
    },

    /** The music is paused and can go on: the lock screen keeps its buttons. */
    paused() {
      if (disposed) return;
      wanted = false;
      try { keeper?.pause(); } catch { /* nothing to pause */ }
      setState('paused');
    },

    /** The music stopped: the keeper stops too, so another app's sound is not held back. */
    stopped() {
      if (disposed) return;
      wanted = false;
      try { keeper?.pause(); } catch { /* nothing to pause */ }
      setState('none');
    },

    /** The AudioContext the music plays on, to resume after an interruption. */
    watch(next) {
      if (disposed || next === context) return;
      context?.removeEventListener?.('statechange', resume);
      context = next ?? null;
      context?.addEventListener?.('statechange', resume);
      resume();
    },

    /** What plays: { title, artist, album, artwork: [{ src, sizes, type }] }. */
    describe(meta = {}) {
      const s = session();
      if (disposed || !s || typeof env.MediaMetadata !== 'function') return;
      try {
        s.metadata = new env.MediaMetadata({
          title: String(meta.title ?? ''), artist: String(meta.artist ?? ''), album: String(meta.album ?? ''),
          artwork: Array.isArray(meta.artwork) ? meta.artwork : [],
        });
      } catch { /* an artwork address the browser refuses: no metadata */ }
    },

    /** Where the music is, in seconds; an unknown length clears it. */
    position(duration, position = 0) {
      const s = session();
      if (disposed || !s?.setPositionState) return;
      try {
        if (Number.isFinite(duration) && duration > 0) {
          s.setPositionState({ duration, playbackRate: 1, position: Math.max(0, Math.min(duration, Number(position) || 0)) });
        } else s.setPositionState();
      } catch { /* not accepted here */ }
    },

    /** Stops the keeper and gives the lock screen back. */
    dispose() {
      if (disposed) return;
      wanted = false;
      setActions({});
      setState('none');
      try { const s = session(); if (s) s.metadata = null; } catch { /* not settable here */ }
      disposed = true;
      env.document?.removeEventListener?.('visibilitychange', onVisible);
      context?.removeEventListener?.('statechange', resume);
      try { keeper?.pause(); keeper?.removeAttribute?.('src'); } catch { /* already gone */ }
      try { if (keeperUrl) env.URL.revokeObjectURL(keeperUrl); } catch { /* already gone */ }
      keeper = null; keeperUrl = null; context = null;
    },
  };
}
