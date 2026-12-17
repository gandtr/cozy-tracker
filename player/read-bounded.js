// Reads a fetch Response body up to a byte limit, so a huge or endless file at a ?song= link
// fails early instead of being buffered and parsed whole. A Content-Length over the limit
// refuses before reading; otherwise the stream is cancelled as soon as it passes the limit.

/** Largest song JSON the public page opens (the biggest bundled song is about 2 MB). */
export const MAX_SONG_JSON_BYTES = 16 * 1024 * 1024;
/** Largest module (.it/.mod/.xm/.s3m/.sid) the public page opens. */
export const MAX_MODULE_BYTES = 64 * 1024 * 1024;

/** The error for a body or file over its limit. */
export const tooLarge = (what, limit) => new Error(`${what} is larger than ${+(limit / (1024 * 1024)).toFixed(2)} MiB`);
const poolTooLarge = (pool) => new Error(`${pool.what} are larger than ${pool.limit} bytes in total`);

/**
 * The body of res as a Uint8Array of at most limit bytes; throws past the limit. pool, when
 * given ({ left, limit, what }), is a byte budget several bodies share: each chunk read comes off
 * pool.left, and the read stops once it runs out. A response with no stream but an arrayBuffer()
 * (a test double) is read whole and then checked.
 */
export async function readBounded(res, limit, what = 'file', pool) {
  const declared = Number(res.headers?.get?.('content-length'));
  const overPool = (n) => pool && (pool.left -= n) < 0;
  if (declared > limit) { await res.body?.cancel(); throw tooLarge(what, limit); }
  if (pool && declared > pool.left) { await res.body?.cancel(); throw poolTooLarge(pool); }
  if (!res.body) {
    if (typeof res.arrayBuffer !== 'function') return new Uint8Array(0);
    const out = new Uint8Array(await res.arrayBuffer());
    if (out.length > limit) throw tooLarge(what, limit);
    if (overPool(out.length)) throw poolTooLarge(pool);
    return out;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) { await reader.cancel(); throw tooLarge(what, limit); }
    if (overPool(value.length)) { await reader.cancel(); throw poolTooLarge(pool); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

/** A song JSON body parsed after readBounded. */
export async function readSongJson(res, limit = MAX_SONG_JSON_BYTES) {
  return JSON.parse(new TextDecoder().decode(await readBounded(res, limit, 'song JSON')));
}
