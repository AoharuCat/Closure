import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import { describe, expect, it, vi } from 'vitest';
import { ARCHIVE_LIMITS, createEmptyAtlas } from '@closure/shared-contracts/atlas';
import { decodeAtlasZip, encodeAtlasZip } from '@closure/creative-domains/atlas/archiveCodec';

// The codec never opens the registry DB. Keep the stock cleanup hook on an explicit
// no-database unit boundary rather than importing the Main application at teardown.
vi.mock('@closure/storage-engine/db', () => ({ closeDb: () => {} }));

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
  'base64',
);
function workspace() {
  const value = createEmptyAtlas('atlas-zip-project');
  value.assets.pixel = {
    assetId: 'pixel',
    version: 1,
    relativePath: 'assets/pixel.png',
    mediaType: 'image/png',
    contentDigest: sha(png),
    byteSize: png.length,
    origin: 'manual-import',
  };
  return value;
}
async function plainZip(name = 'atlas.json', options: JSZip.JSZipFileOptions = {}) {
  return Buffer.from(
    await new JSZip()
      .file(name, '{}', { createFolders: false, ...options })
      .file('manifest.json', '{}')
      .generateAsync({ type: 'uint8array', platform: 'UNIX' }),
  );
}
describe('atlas ZIP adapter', () => {
  it('round-trips the real portable schema and every declared image byte', async () => {
    const value = workspace();
    const bytes = await encodeAtlasZip(value, { pixel: png });
    const imported = await decodeAtlasZip(bytes, value.projectId);
    expect(imported.status).toBe('ok');
    if (imported.status !== 'ok') throw new Error('Expected a validated portable atlas');
    expect(imported.workspace).toEqual(value);
    expect(Buffer.from(imported.assets.pixel!)).toEqual(png);
    expect(imported.original.entries.map((entry) => entry.path).sort()).toEqual([
      'assets/pixel.png',
      'atlas.json',
      'manifest.json',
    ]);
  });
  it('preserves a foreign project archive for explicit mapping instead of adopting it', async () => {
    const bytes = await encodeAtlasZip(workspace(), { pixel: png });
    const imported = await decodeAtlasZip(bytes, 'different-project');
    expect(imported.status).toBe('mapping-required');
    expect(imported.original.entries).toHaveLength(3);
  });
  it('rejects unsafe original paths before the ZIP library can sanitize them', async () => {
    await expect(
      decodeAtlasZip(await plainZip('../atlas.json'), 'atlas-zip-project'),
    ).rejects.toThrow('atlas-archive-entry-path');
  });
  it('rejects duplicate physical directory entries before the ZIP library can collapse them', async () => {
    const zip = await plainZip();
    const oldEnd = zip.length - 22;
    const start = zip.readUInt32LE(oldEnd + 16);
    const length =
      46 +
      zip.readUInt16LE(start + 28) +
      zip.readUInt16LE(start + 30) +
      zip.readUInt16LE(start + 32);
    const duplicate = zip.subarray(start, start + length);
    const changed = Buffer.concat([zip.subarray(0, oldEnd), duplicate, zip.subarray(oldEnd)]);
    const end = changed.length - 22;
    changed.writeUInt16LE(3, end + 8);
    changed.writeUInt16LE(3, end + 10);
    changed.writeUInt32LE(zip.readUInt32LE(oldEnd + 12) + length, end + 12);
    await expect(decodeAtlasZip(changed, 'atlas-zip-project')).rejects.toThrow(
      'atlas-archive-duplicate',
    );
  });
  it('refuses UNIX links as nonordinary archive members', async () => {
    const zip = await plainZip('atlas.json', { unixPermissions: 0o120777 });
    await expect(decodeAtlasZip(zip, 'atlas-zip-project')).rejects.toThrow(
      'atlas-archive-entry-kind',
    );
  });
  it('refuses encrypted members before decompression', async () => {
    const zip = await plainZip();
    const central = zip.readUInt32LE(zip.length - 22 + 16);
    zip.writeUInt16LE(zip.readUInt16LE(central + 8) | 1, central + 8);
    await expect(decodeAtlasZip(zip, 'atlas-zip-project')).rejects.toThrow(
      'atlas-archive-entry-kind',
    );
  });
  it('refuses a declared entry expansion above the actual envelope limit', async () => {
    const zip = await plainZip();
    const central = zip.readUInt32LE(zip.length - 22 + 16);
    zip.writeUInt32LE(ARCHIVE_LIMITS.entryBytes + 1, central + 24);
    await expect(decodeAtlasZip(zip, 'atlas-zip-project')).rejects.toThrow(
      'atlas-archive-entry-bytes',
    );
  });
  it('bounds actual decompression even when the directory lies about its expanded length', async () => {
    const zip = Buffer.from(
      await new JSZip()
        .file('atlas.json', new Uint8Array(ARCHIVE_LIMITS.entryBytes + 1))
        .file('manifest.json', '{}')
        .generateAsync({ type: 'uint8array', compression: 'DEFLATE' }),
    );
    const central = zip.readUInt32LE(zip.length - 22 + 16);
    zip.writeUInt32LE(1, central + 24);
    await expect(decodeAtlasZip(zip, 'atlas-zip-project')).rejects.toThrow(
      'atlas-archive-entry-bytes',
    );
  });
  it('honors cancellation before processing any archive or constructing a result', async () => {
    const controller = new AbortController();
    controller.abort(new Error('author cancelled import'));
    await expect(
      decodeAtlasZip(new Uint8Array(), 'atlas-zip-project', controller.signal),
    ).rejects.toThrow('author cancelled import');
  });
});
