import { createHash } from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib';

// These are encoded document-field bounds, not average compression ratios.
// `value` already has a single-field index exemption. No new indexed payload,
// collection, service, or retained version is needed.
export const inlineSnapshotLimits: Readonly<Record<string, number>> = {
  bazaar: 896 * 1024, catalog: 128 * 1024, election: 16 * 1024,
};
// Continuous collectors reserve these additional documents separately.
const encodedLimits: Readonly<Record<string, number>> = {
  ...inlineSnapshotLimits,
  "trend-sample": 120 * 1024, trending: 96 * 1024,
};
export const INLINE_RAW_LIMIT = 12 * 1024 ** 2;
export const INLINE_DOCUMENT_OVERHEAD = 8192;
export const INLINE_STORAGE_RESERVATION = 1152 * 1024;
export const INLINE_SNAPSHOT_PREFIX = 'market-br-v1:';
const prefix = INLINE_SNAPSHOT_PREFIX;
const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex');

export function encodeInlineSnapshot(key: string, value: string): string {
  const limit = encodedLimits[key];
  if (!limit || Buffer.byteLength(value) > INLINE_RAW_LIMIT)
    throw new Error('Snapshot exceeds the reviewed inline bound');
  // The Bazaar snapshot carries both the raw and normalized order books.
  // Compress them more densely so busy markets still fit the same document.
  const compress = (quality: number) => brotliCompressSync(value, { params: {
    [constants.BROTLI_PARAM_QUALITY]: quality,
    [constants.BROTLI_PARAM_LGWIN]: 24,
  } });
  let compressed = compress(key === 'bazaar' ? 9 : 5);
  // Keep the same wire format. Spend extra CPU only on large publications
  // where the base64 field alone would exceed 720 KiB.
  if (key === 'bazaar' && compressed.length > 540 * 1024) {
    const dense = compress(10);
    if (dense.length < compressed.length) compressed = dense;
  }
  const encoded = `${prefix}${digest(compressed)}:${compressed.toString('base64')}`;
  if (Buffer.byteLength(encoded) > limit)
    throw new Error('Snapshot exceeds the reviewed inline bound');
  return encoded;
}

/** Legacy plain JSON and blob pointers remain readable across a rolling update. */
export function decodeInlineSnapshot(key: string, value: string): string {
  if (!value.startsWith(prefix)) {
    if (value.startsWith('market-br-')) throw new Error('Unknown inline snapshot format');
    return value;
  }
  const limit = encodedLimits[key];
  if (!limit || Buffer.byteLength(value) > limit) throw new Error('Invalid inline snapshot size');
  const match = /^([a-f0-9]{64}):([A-Za-z0-9+/]+={0,2})$/.exec(value.slice(prefix.length));
  if (!match) throw new Error('Invalid inline snapshot encoding');
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.toString('base64') !== match[2] || digest(bytes) !== match[1])
    throw new Error('Invalid inline snapshot checksum');
  return brotliDecompressSync(bytes, { maxOutputLength: INLINE_RAW_LIMIT }).toString('utf8');
}
