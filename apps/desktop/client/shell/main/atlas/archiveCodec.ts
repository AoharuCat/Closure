import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import {
  ARCHIVE_LIMITS,
  exportAtlasArchive,
  importAtlasArchive,
  isSafeArchivePath,
  type ArchiveImport,
  type AtlasWorkspace,
} from '@closure/shared-contracts/atlas';

const MAX_ZIP_BYTES = 64 * 1024 * 1024;
const integrity = {
  digest: async (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex'),
};
interface Member {
  name: string;
  bytes: number;
}

/** Atlas v1 admits ordinary, single-volume ZIP files, not ZIP64 or executable entries.
 * Inspect the actual directory before JSZip can sanitize names or collapse duplicates. */
function membersOf(bytes: Buffer): Member[] {
  let end = -1;
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65_557); offset--) {
    if (
      bytes.readUInt32LE(offset) === 0x06054b50 &&
      offset + 22 + bytes.readUInt16LE(offset + 20) === bytes.length
    ) {
      end = offset;
      break;
    }
  }
  if (end < 0 || bytes.readUInt16LE(end + 4) !== 0 || bytes.readUInt16LE(end + 6) !== 0)
    throw new Error('atlas-archive-directory');
  const count = bytes.readUInt16LE(end + 10);
  const size = bytes.readUInt32LE(end + 12);
  const start = bytes.readUInt32LE(end + 16);
  if (
    count !== bytes.readUInt16LE(end + 8) ||
    count > ARCHIVE_LIMITS.entries ||
    start + size !== end
  )
    throw new Error('atlas-archive-directory');
  const members: Member[] = [];
  const names = new Set<string>();
  let offset = start;
  let total = 0;
  while (offset < end) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50)
      throw new Error('atlas-archive-directory');
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const compressed = bytes.readUInt32LE(offset + 20);
    const expanded = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const next =
      offset + 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    const attributes = bytes.readUInt32LE(offset + 38);
    const unixKind = (attributes >>> 16) & 0o170000;
    if (
      next > end ||
      bytes.readUInt16LE(offset + 34) !== 0 ||
      flags & 0x41 ||
      ![0, 8].includes(method) ||
      attributes & 0x10 ||
      (unixKind !== 0 && unixKind !== 0o100000)
    )
      throw new Error('atlas-archive-entry-kind');
    if (expanded > ARCHIVE_LIMITS.entryBytes) throw new Error('atlas-archive-entry-bytes');
    total += expanded;
    if (total > ARCHIVE_LIMITS.totalBytes) throw new Error('atlas-archive-total-bytes');
    const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLength);
    const name = new TextDecoder('utf-8', { fatal: true }).decode(nameBytes);
    if (
      !isSafeArchivePath(name) ||
      (name !== 'atlas.json' &&
        name !== 'manifest.json' &&
        !/^assets\/[A-Za-z0-9_.-]+\.(png|jpe?g)$/i.test(name))
    )
      throw new Error('atlas-archive-entry-path');
    if (names.has(name.toLowerCase())) throw new Error('atlas-archive-duplicate');
    names.add(name.toLowerCase());
    const local = bytes.readUInt32LE(offset + 42);
    if (
      local + 30 > start ||
      bytes.readUInt32LE(local) !== 0x04034b50 ||
      bytes.readUInt16LE(local + 6) !== flags ||
      bytes.readUInt16LE(local + 8) !== method
    )
      throw new Error('atlas-archive-local-header');
    const localNameLength = bytes.readUInt16LE(local + 26);
    const content = local + 30 + localNameLength + bytes.readUInt16LE(local + 28);
    if (
      content + compressed > start ||
      !bytes.subarray(local + 30, local + 30 + localNameLength).equals(nameBytes)
    )
      throw new Error('atlas-archive-local-header');
    members.push({ name, bytes: expanded });
    if (members.length > ARCHIVE_LIMITS.entries) throw new Error('atlas-archive-directory');
    offset = next;
  }
  if (members.length !== count) throw new Error('atlas-archive-directory');
  return members;
}

/** Serialization only. The caller retains native read scope and confirmed save authority. */
export async function encodeAtlasZip(
  workspace: AtlasWorkspace,
  assetBytes: Record<string, Uint8Array>,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  signal?.throwIfAborted();
  const archive = await exportAtlasArchive(workspace, assetBytes, integrity);
  signal?.throwIfAborted();
  const zip = new JSZip();
  for (const entry of archive.entries)
    zip.file(entry.path, entry.bytes, { createFolders: false, unixPermissions: 0o100644 });
  const bytes = await zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    platform: 'UNIX',
  });
  signal?.throwIfAborted();
  if (bytes.length > MAX_ZIP_BYTES) throw new Error('atlas-archive-compressed-bytes');
  return bytes;
}

/** Decompress into a bounded in-memory envelope; validate it before any host writes. */
export async function decodeAtlasZip(
  input: Uint8Array,
  targetProjectId: string,
  signal?: AbortSignal,
): Promise<ArchiveImport> {
  signal?.throwIfAborted();
  if (!input.length || input.length > MAX_ZIP_BYTES)
    throw new Error('atlas-archive-compressed-bytes');
  const bytes = Buffer.from(input);
  const members = membersOf(bytes);
  const zip = await JSZip.loadAsync(bytes, { createFolders: false });
  signal?.throwIfAborted();
  if (Object.keys(zip.files).length !== members.length) throw new Error('atlas-archive-directory');
  const entries = [];
  let total = 0;
  for (const member of members) {
    signal?.throwIfAborted();
    const file = zip.file(member.name);
    if (!file || file.dir || (file.unsafeOriginalName ?? file.name) !== member.name)
      throw new Error('atlas-archive-entry-path');
    const content = await new Promise<Buffer>((resolve, reject) => {
      const stream = file.nodeStream('nodebuffer');
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const cleanup = () => signal?.removeEventListener('abort', abort);
      const stop = (error: Error) => {
        stream.pause();
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const abort = () => stop(new Error('atlas-archive-cancelled'));
      stream.on('data', (chunk: Uint8Array) => {
        if (settled) {
          stream.pause();
          return;
        }
        size += chunk.length;
        total += chunk.length;
        if (size > ARCHIVE_LIMITS.entryBytes || total > ARCHIVE_LIMITS.totalBytes) {
          stop(
            new Error(
              size > ARCHIVE_LIMITS.entryBytes
                ? 'atlas-archive-entry-bytes'
                : 'atlas-archive-total-bytes',
            ),
          );
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      stream.on('error', stop);
      stream.on('end', () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(Buffer.concat(chunks));
      });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      else stream.resume();
    });
    signal?.throwIfAborted();
    if (content.length !== member.bytes) throw new Error('atlas-archive-entry-length');
    entries.push({ path: member.name, kind: 'file' as const, bytes: content });
  }
  const result = await importAtlasArchive(
    { format: 'closure-map', version: 1, entries },
    targetProjectId,
    integrity,
  );
  signal?.throwIfAborted();
  return result;
}
