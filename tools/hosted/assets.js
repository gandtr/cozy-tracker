// Hosted sample assets. A song names an asset by id (`{ "asset": "<id>" }`); the host keeps one
// map from id to AssetEntry for both admission (metadata only) and resolution (bytes, checked
// against the same sha256):
//   AssetEntry = { sha256: string, frames: number, channels: 1|2, samplerate: number, bytes?: Uint8Array }
import { readWavHeader } from '../wav.js';
import { POLICY } from './policy.js';

// What a host reads before admission (tools/hosted-build-cli.js --assets): the manifest, and the
// files of the assets a song uses, together. Admission holds those assets to maxSampleBytes16 as
// 16-bit PCM; a WAV stores at most 4 bytes a sample, so twice that, plus 1 MiB of headers and
// metadata chunks.
export const MAX_MANIFEST_BYTES = 1_048_576;
export const MAX_MANIFEST_ENTRIES = 4096;
export const MAX_ASSET_FILE_BYTES = 2 * POLICY.maxSampleBytes16 + 1_048_576;

/** Lower-case hex SHA-256 of bytes (Web Crypto: Node 20 and browsers). */
export async function sha256Hex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Metadata for an uploaded WAV, from its header (nothing is decoded: admission sizes the asset from
 * this, and resolve.js decodes it only after); throws when the bytes are not a WAV tools/wav.js reads.
 */
export async function describeAsset(bytes) {
  const { frames, channels, samplerate } = readWavHeader(bytes);
  return { sha256: await sha256Hex(bytes), byteSize: bytes.byteLength, frames, channels, samplerate };
}
