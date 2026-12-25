import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BLOB_CHUNK_SIZE_BYTES,
  reassembleChunks,
  shouldChunkBlob,
  splitBlobIntoChunks,
} from '@closure/creative-domains/cloudSync/chunkedBlobCodec';

describe('chunkedBlobCodec', () => {
  it('uses 40 MiB default chunk size threshold', () => {
    expect(DEFAULT_BLOB_CHUNK_SIZE_BYTES).toBe(41_943_040);
    expect(shouldChunkBlob(DEFAULT_BLOB_CHUNK_SIZE_BYTES)).toBe(false);
    expect(shouldChunkBlob(DEFAULT_BLOB_CHUNK_SIZE_BYTES + 1)).toBe(true);
  });

  it('splits and losslessly reassembles multi-chunk blobs with SHA-256 verification', async () => {
    const payload = new Uint8Array(10_500);
    for (let i = 0; i < payload.byteLength; i += 1) {
      payload[i] = (i * 31 + 17) & 0xff;
    }
    const { manifest, chunks } = splitBlobIntoChunks(payload, 4096);
    expect(manifest.chunks).toHaveLength(3);
    expect(manifest.totalSize).toBe(10_500);

    const store = new Map<string, Uint8Array>();
    manifest.chunks.forEach((desc, idx) => store.set(desc.sha256, chunks[idx]!));

    const rebuilt = await reassembleChunks(
      manifest,
      async (desc) => store.get(desc.sha256) ?? null,
    );
    expect(Buffer.from(rebuilt).equals(Buffer.from(payload))).toBe(true);
  });

  it('handles empty blob round-trip safely', async () => {
    const { manifest, chunks } = splitBlobIntoChunks(new Uint8Array(0), 4096);
    const rebuilt = await reassembleChunks(manifest, async (d) =>
      d.index === 0 ? chunks[0]! : null,
    );
    expect(rebuilt.byteLength).toBe(0);
  });

  it('rejects tampered chunks and chunk-bomb manifests', async () => {
    const payload = new TextEncoder().encode('abcdefghij');
    const { manifest, chunks } = splitBlobIntoChunks(payload, 4);
    const bad = new Uint8Array(chunks[1]!);
    bad[0] ^= 0xff;

    await expect(
      reassembleChunks(manifest, async (d) => (d.index === 1 ? bad : chunks[d.index]!)),
    ).rejects.toMatchObject({ code: 'integrity-mismatch' });

    await expect(
      reassembleChunks(manifest, async (d) => chunks[d.index]!, { maxChunkCount: 2 }),
    ).rejects.toMatchObject({ code: 'integrity-mismatch' });
  });
});
