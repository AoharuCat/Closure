import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { CloudSyncError, type ChunkDescriptor, type ChunkedBlobManifest } from './types';

export const DEFAULT_BLOB_CHUNK_SIZE_BYTES = 40 * 1024 * 1024; // 41_943_040
export const MAX_BLOB_CHUNK_COUNT = 256;
export const MAX_BLOB_TOTAL_SIZE_BYTES = 2 * 1024 * 1024 * 1024;

export interface ChunkCodecLimits {
  readonly maxChunkCount?: number;
  readonly maxTotalBytes?: number;
}

function sha256HexBytes(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function shouldChunkBlob(
  byteLength: number,
  chunkSizeBytes = DEFAULT_BLOB_CHUNK_SIZE_BYTES,
): boolean {
  return byteLength > chunkSizeBytes;
}

export async function sha256HexFile(filePath: string): Promise<{ sha256: string; size: number }> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    let size = 0;
    const stream = createReadStream(filePath);
    stream.on('data', (chunk: string | Buffer) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += buf.byteLength;
      hash.update(buf);
    });
    stream.on('error', reject);
    stream.on('end', () => resolve({ sha256: hash.digest('hex'), size }));
  });
}

export function assertValidChunkedManifest(
  manifest: ChunkedBlobManifest,
  limits: ChunkCodecLimits = {},
): void {
  const maxChunks = limits.maxChunkCount ?? MAX_BLOB_CHUNK_COUNT;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_BLOB_TOTAL_SIZE_BYTES;
  if (manifest.schemaVersion !== 1) {
    throw new CloudSyncError(
      'integrity-mismatch',
      `Unsupported chunk manifest version: ${manifest.schemaVersion}`,
    );
  }
  if (!Number.isInteger(manifest.chunkSize) || manifest.chunkSize <= 0) {
    throw new CloudSyncError('integrity-mismatch', `Invalid chunkSize: ${manifest.chunkSize}`);
  }
  if (
    !Number.isInteger(manifest.totalSize) ||
    manifest.totalSize < 0 ||
    manifest.totalSize > maxTotalBytes
  ) {
    throw new CloudSyncError(
      'integrity-mismatch',
      `Chunked blob totalSize ${manifest.totalSize} exceeds safety limit ${maxTotalBytes}`,
    );
  }
  if (
    !Array.isArray(manifest.chunks) ||
    manifest.chunks.length === 0 ||
    manifest.chunks.length > maxChunks
  ) {
    throw new CloudSyncError(
      'integrity-mismatch',
      `Chunk count ${manifest.chunks?.length ?? 0} outside safe bounds [1, ${maxChunks}]`,
    );
  }
  if (!/^[a-f0-9]{64}$/i.test(manifest.totalSha256)) {
    throw new CloudSyncError('integrity-mismatch', 'Invalid totalSha256 in chunk manifest');
  }
  let sum = 0;
  for (let i = 0; i < manifest.chunks.length; i++) {
    const c = manifest.chunks[i]!;
    if (c.index !== i) {
      throw new CloudSyncError(
        'integrity-mismatch',
        `Chunk index mismatch at ${i}: got ${c.index}`,
      );
    }
    const allowEmptySingle =
      manifest.totalSize === 0 && manifest.chunks.length === 1 && c.size === 0;
    if (
      !Number.isInteger(c.size) ||
      (!allowEmptySingle && c.size <= 0) ||
      c.size > manifest.chunkSize
    ) {
      throw new CloudSyncError('integrity-mismatch', `Invalid chunk size at index ${i}: ${c.size}`);
    }
    if (!/^[a-f0-9]{64}$/i.test(c.sha256)) {
      throw new CloudSyncError('integrity-mismatch', `Invalid chunk sha256 at index ${i}`);
    }
    sum += c.size;
  }
  if (sum !== manifest.totalSize) {
    throw new CloudSyncError(
      'integrity-mismatch',
      `Chunk sizes sum (${sum}) does not match totalSize (${manifest.totalSize})`,
    );
  }
}

export function splitBlobIntoChunks(
  bytes: Uint8Array,
  chunkSizeBytes = DEFAULT_BLOB_CHUNK_SIZE_BYTES,
  limits: ChunkCodecLimits = {},
): { manifest: ChunkedBlobManifest; chunks: Uint8Array[] } {
  const maxChunks = limits.maxChunkCount ?? MAX_BLOB_CHUNK_COUNT;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_BLOB_TOTAL_SIZE_BYTES;
  if (!Number.isInteger(chunkSizeBytes) || chunkSizeBytes <= 0) {
    throw new CloudSyncError('integrity-mismatch', `Invalid chunkSizeBytes: ${chunkSizeBytes}`);
  }
  if (bytes.byteLength > maxTotalBytes) {
    throw new CloudSyncError(
      'integrity-mismatch',
      `Blob byteLength ${bytes.byteLength} exceeds maxTotalBytes ${maxTotalBytes}`,
    );
  }
  const expectedChunks = bytes.byteLength === 0 ? 1 : Math.ceil(bytes.byteLength / chunkSizeBytes);
  if (expectedChunks > maxChunks) {
    throw new CloudSyncError(
      'integrity-mismatch',
      `Blob requires ${expectedChunks} chunks, exceeding limit ${maxChunks}`,
    );
  }
  const totalSha256 = sha256HexBytes(bytes);
  const chunks: Uint8Array[] = [];
  const descriptors: ChunkDescriptor[] = [];

  if (bytes.byteLength === 0) {
    const empty = new Uint8Array(0);
    chunks.push(empty);
    descriptors.push({ index: 0, sha256: totalSha256, size: 0 });
  } else {
    let offset = 0;
    let index = 0;
    while (offset < bytes.byteLength) {
      const end = Math.min(offset + chunkSizeBytes, bytes.byteLength);
      const slice = bytes.subarray(offset, end);
      chunks.push(slice);
      descriptors.push({ index, sha256: sha256HexBytes(slice), size: slice.byteLength });
      offset = end;
      index += 1;
    }
  }

  return {
    manifest: {
      schemaVersion: 1,
      totalSize: bytes.byteLength,
      totalSha256,
      chunkSize: chunkSizeBytes,
      chunks: descriptors,
    },
    chunks,
  };
}

export function verifyChunkBytes(chunk: Uint8Array, descriptor: ChunkDescriptor): void {
  if (chunk.byteLength !== descriptor.size) {
    throw new CloudSyncError(
      'integrity-mismatch',
      `Chunk ${descriptor.index} size mismatch: expected ${descriptor.size}, got ${chunk.byteLength}`,
    );
  }
  const actual = sha256HexBytes(chunk);
  if (actual.toLowerCase() !== descriptor.sha256.toLowerCase()) {
    throw new CloudSyncError(
      'integrity-mismatch',
      `Chunk ${descriptor.index} sha256 mismatch: expected ${descriptor.sha256}, got ${actual}`,
    );
  }
}

export async function reassembleChunks(
  manifest: ChunkedBlobManifest,
  loadChunk: (descriptor: ChunkDescriptor) => Promise<Uint8Array | null>,
  limits: ChunkCodecLimits = {},
): Promise<Uint8Array> {
  assertValidChunkedManifest(manifest, limits);
  const assembled = new Uint8Array(manifest.totalSize);
  const totalHash = createHash('sha256');
  let offset = 0;

  for (const descriptor of manifest.chunks) {
    const chunk = await loadChunk(descriptor);
    if (!chunk) {
      throw new CloudSyncError(
        'integrity-mismatch',
        `Missing chunk ${descriptor.index} (${descriptor.sha256})`,
      );
    }
    verifyChunkBytes(chunk, descriptor);
    assembled.set(chunk, offset);
    totalHash.update(chunk);
    offset += chunk.byteLength;
  }

  const finalSha256 = totalHash.digest('hex');
  if (finalSha256.toLowerCase() !== manifest.totalSha256.toLowerCase()) {
    throw new CloudSyncError(
      'integrity-mismatch',
      `Reassembled blob sha256 mismatch: expected ${manifest.totalSha256}, got ${finalSha256}`,
    );
  }
  return assembled;
}
