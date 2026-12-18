/**
 * PNG without dependencies, for the share tool's card (tools/share.js): an 8-bit RGB encoder with
 * deterministic output (the same pixels give the same bytes with the same zlib), a decoder for the
 * 8-bit, non-interlaced files the repository's art uses (greyscale, RGB, palette with tRNS, grey
 * with alpha, RGBA), and the header's size. Node only (zlib).
 */
import zlib from 'node:zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** A tEXt chunk's data: a Latin-1 keyword, a NUL, the text. */
const textData = (key, value) => Buffer.concat([Buffer.from(key, 'latin1'), Buffer.from([0]), Buffer.from(value, 'latin1')]);

const paeth = (a, b, c) => {
  const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/**
 * An RGB image (`rgb`: width × height × 3 bytes, rows top to bottom) as PNG bytes. Each row's
 * filter is the one with the smallest sum of absolute values (a fixed rule, so the output is
 * deterministic); `text` adds tEXt chunks ({ Software: 'cozy-share' }) after the header.
 */
export function encodePng({ width, height, rgb, text = {} }) {
  if (!(Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0)) throw new Error('png: bad size');
  if (rgb.length !== width * height * 3) throw new Error(`png: ${rgb.length} bytes of pixels for ${width}x${height}`);
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  const line = new Uint8Array(stride), best = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const cur = rgb.subarray(y * stride, (y + 1) * stride);
    const up = y > 0 ? rgb.subarray((y - 1) * stride, y * stride) : null;
    let bestFilter = 0, bestScore = Infinity;
    for (let f = 0; f < 5; f++) {
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= 3 ? cur[i - 3] : 0, b = up ? up[i] : 0, c = up && i >= 3 ? up[i - 3] : 0;
        const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : paeth(a, b, c);
        const v = (cur[i] - pred) & 0xff;
        line[i] = v;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) { bestScore = score; bestFilter = f; best.set(line); }
    }
    raw[y * (stride + 1)] = bestFilter;
    raw.set(best, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB; compression, filter and interlace 0
  return Buffer.concat([
    SIGNATURE, chunk('IHDR', ihdr),
    ...Object.entries(text).map(([k, v]) => chunk('tEXt', textData(k, v))),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9, memLevel: 9, strategy: zlib.constants.Z_DEFAULT_STRATEGY })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** The chunks of a PNG file: [{ type, data }]; throws on a file that is not one. */
export function readChunks(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG file');
  const out = [];
  for (let at = 8; at + 12 <= buf.length;) {
    const len = buf.readUInt32BE(at), type = buf.toString('latin1', at + 4, at + 8);
    if (at + 12 + len > buf.length) throw new Error('PNG chunk runs past the end of the file');
    out.push({ type, data: buf.subarray(at + 8, at + 8 + len) });
    at += 12 + len;
    if (type === 'IEND') break;
  }
  if (out[0]?.type !== 'IHDR') throw new Error('PNG file without a header');
  return out;
}

/** { width, height } from a PNG's header. */
export function pngSize(buf) {
  const ihdr = readChunks(buf)[0].data;
  return { width: ihdr.readUInt32BE(0), height: ihdr.readUInt32BE(4) };
}

/** The tEXt chunks of a PNG as { keyword: text }. */
export function pngText(buf) {
  const out = {};
  for (const { type, data } of readChunks(buf)) {
    if (type !== 'tEXt') continue;
    const nul = data.indexOf(0);
    if (nul > 0) out[data.toString('latin1', 0, nul)] = data.toString('latin1', nul + 1);
  }
  return out;
}

/**
 * Decodes an 8-bit, non-interlaced PNG to { width, height, rgba } (4 bytes a pixel). Colour types
 * 0 (grey), 2 (RGB), 3 (palette, with tRNS), 4 (grey + alpha) and 6 (RGBA); others throw.
 */
export function decodePng(buf) {
  const chunks = readChunks(buf);
  const ihdr = chunks[0].data;
  const width = ihdr.readUInt32BE(0), height = ihdr.readUInt32BE(4), depth = ihdr[8], type = ihdr[9];
  if (depth !== 8 || ihdr[12] !== 0) throw new Error(`png: only 8-bit, non-interlaced images (bit depth ${depth}, interlace ${ihdr[12]})`);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  if (!channels) throw new Error(`png: colour type ${type} is not read`);
  const plte = chunks.find((c) => c.type === 'PLTE')?.data;
  const trns = chunks.find((c) => c.type === 'tRNS')?.data;
  const raw = zlib.inflateSync(Buffer.concat(chunks.filter((c) => c.type === 'IDAT').map((c) => c.data)));
  const stride = width * channels, bpp = channels;
  if (raw.length < (stride + 1) * height) throw new Error('png: image data is short');
  const px = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)], src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = px.subarray(y * stride, (y + 1) * stride), up = y ? px.subarray((y - 1) * stride, y * stride) : null;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = up ? up[i] : 0, c = up && i >= bpp ? up[i - bpp] : 0;
      const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? paeth(a, b, c) : NaN;
      if (Number.isNaN(pred)) throw new Error(`png: unknown filter ${f}`);
      cur[i] = (src[i] + pred) & 0xff;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    const o = p * 4, s = p * channels;
    if (type === 0) { rgba.fill(px[s], o, o + 3); rgba[o + 3] = 255; }
    else if (type === 2) { rgba.set(px.subarray(s, s + 3), o); rgba[o + 3] = 255; }
    else if (type === 3) {
      const i = px[s];
      if (!plte || 3 * i + 2 >= plte.length) throw new Error('png: palette index out of range');
      rgba.set(plte.subarray(3 * i, 3 * i + 3), o);
      rgba[o + 3] = trns && i < trns.length ? trns[i] : 255;
    } else if (type === 4) { rgba.fill(px[s], o, o + 3); rgba[o + 3] = px[s + 1]; }
    else rgba.set(px.subarray(s, s + 4), o);
  }
  return { width, height, rgba };
}

/** Whether two PNG files hold the same pixels (and size), whatever their compression. */
export function samePixels(a, b) {
  try {
    const x = decodePng(a), y = decodePng(b);
    return x.width === y.width && x.height === y.height && Buffer.from(x.rgba).equals(Buffer.from(y.rgba));
  } catch { return false; }
}
