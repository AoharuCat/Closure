import type { AtlasWorkspace, Diagnostic } from './types';
import { readAtlasDocument, serializeAtlasDocument } from './document';
import { cloneJson, isRecord, isSafeArchivePath, ownValue, stableStringify } from './validation';
export interface ArchiveEntry {
  path: string;
  kind: 'file';
  bytes: Uint8Array;
}
export interface PortableAtlasArchive {
  format: 'closure-map';
  version: 1;
  entries: ArchiveEntry[];
}
export interface ArchiveIntegrityPort {
  digest(bytes: Uint8Array): Promise<string>;
}
/** A ZIP host must reject links, encrypted entries and duplicates and enforce these
 * limits DURING decompression. This pure envelope never reads paths or executes assets. */
export const ARCHIVE_LIMITS = {
  entries: 258,
  entryBytes: 16 * 1024 * 1024,
  totalBytes: 32 * 1024 * 1024,
} as const;
interface Manifest {
  format: 'closure-map';
  version: 1;
  projectId: string;
  atlasRevision: number;
  files: { path: string; bytes: number; digest: string; mediaType: string }[];
}
export type ArchiveImport =
  | {
      status: 'ok';
      workspace: AtlasWorkspace;
      assets: Record<string, Uint8Array>;
      original: PortableAtlasArchive;
      diagnostics: Diagnostic[];
    }
  | {
      status: 'rejected' | 'future-version' | 'mapping-required';
      original: PortableAtlasArchive;
      diagnostics: Diagnostic[];
    };
const text = new TextEncoder();
const typedArrayTag = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  Symbol.toStringTag,
)?.get;
/** Intrinsic typed-array tag works across realms and cannot be forged by a public toStringTag property. */
export function isUint8ArrayBytes(value: unknown): value is Uint8Array {
  return ArrayBuffer.isView(value) && typedArrayTag?.call(value) === 'Uint8Array';
}
const error = (code: string, message: string): Diagnostic => ({ code, message });
function assetMagic(bytes: Uint8Array, mediaType: string): boolean {
  if (mediaType === 'image/png')
    return bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((n, i) => bytes[i] === n);
  return (
    mediaType === 'image/jpeg' &&
    bytes.length >= 3 &&
    bytes[0] === 255 &&
    bytes[1] === 216 &&
    bytes[2] === 255
  );
}
function envelopeErrors(archive: PortableAtlasArchive): Diagnostic[] {
  if (
    !archive ||
    archive.format !== 'closure-map' ||
    archive.version !== 1 ||
    !Array.isArray(archive.entries) ||
    archive.entries.length > ARCHIVE_LIMITS.entries
  )
    return [error('invalid-archive', 'Unsupported or oversized portable envelope.')];
  let bytes = 0;
  const paths = new Set<string>();
  for (const entry of archive.entries) {
    if (
      !entry ||
      typeof entry.path !== 'string' ||
      !isSafeArchivePath(entry.path) ||
      entry.kind !== 'file' ||
      !isUint8ArrayBytes(entry.bytes) ||
      entry.bytes.length > ARCHIVE_LIMITS.entryBytes ||
      paths.has(entry.path.toLowerCase())
    )
      return [
        error(
          'unsafe-archive-entry',
          'Archive entries must be bounded ordinary files with unique safe paths.',
        ),
      ];
    if (
      entry.path !== 'atlas.json' &&
      entry.path !== 'manifest.json' &&
      !/^assets\/[A-Za-z0-9_.-]+\.(png|jpe?g)$/i.test(entry.path)
    )
      return [
        error(
          'unsupported-archive-entry',
          'Only atlas data, manifest and inert PNG/JPEG assets are admitted.',
        ),
      ];
    paths.add(entry.path.toLowerCase());
    bytes += entry.bytes.length;
  }
  return bytes > ARCHIVE_LIMITS.totalBytes
    ? [error('archive-too-large', 'Archive exceeds the total uncompressed byte limit.')]
    : [];
}
export async function exportAtlasArchive(
  workspace: AtlasWorkspace,
  assetBytes: Record<string, Uint8Array>,
  integrity: ArchiveIntegrityPort,
): Promise<PortableAtlasArchive> {
  const entries: ArchiveEntry[] = [
    { path: 'atlas.json', kind: 'file', bytes: text.encode(serializeAtlasDocument(workspace)) },
  ];
  const files: Manifest['files'] = [];
  for (const asset of Object.values(workspace.assets).sort((a, b) =>
    a.assetId < b.assetId ? -1 : 1,
  )) {
    const bytes = ownValue(assetBytes, asset.assetId);
    if (
      !bytes ||
      bytes.length !== asset.byteSize ||
      !assetMagic(bytes, asset.mediaType) ||
      (await integrity.digest(bytes)) !== asset.contentDigest ||
      !/^assets\/[A-Za-z0-9_.-]+\.(png|jpe?g)$/i.test(asset.relativePath)
    )
      throw new Error('Asset missing, unsafe or different from its declared content digest.');
    entries.push({ path: asset.relativePath, kind: 'file', bytes: bytes.slice() });
  }
  for (const entry of entries)
    files.push({
      path: entry.path,
      bytes: entry.bytes.length,
      digest: await integrity.digest(entry.bytes),
      mediaType:
        entry.path === 'atlas.json'
          ? 'application/json'
          : Object.values(workspace.assets).find((a) => a.relativePath === entry.path)!.mediaType,
    });
  const manifest: Manifest = {
    format: 'closure-map',
    version: 1,
    projectId: workspace.projectId,
    atlasRevision: workspace.revision,
    files,
  };
  entries.push({
    path: 'manifest.json',
    kind: 'file',
    bytes: text.encode(stableStringify(manifest)),
  });
  const archive: PortableAtlasArchive = { format: 'closure-map', version: 1, entries };
  const errors = envelopeErrors(archive);
  if (errors.length) throw new Error(errors[0].message);
  return archive;
}
export async function importAtlasArchive(
  archive: PortableAtlasArchive,
  targetProjectId: string,
  integrity: ArchiveIntegrityPort,
): Promise<ArchiveImport> {
  const rejected = (
    diagnostics: Diagnostic[],
    status: 'rejected' | 'future-version' | 'mapping-required' = 'rejected',
  ): ArchiveImport => ({ status, original: archive, diagnostics });
  const errors = envelopeErrors(archive);
  if (errors.length) return rejected(errors);
  const entry = (path: string) => archive.entries.find((e) => e.path === path);
  const manifestEntry = entry('manifest.json'),
    atlasEntry = entry('atlas.json');
  if (!manifestEntry || !atlasEntry)
    return rejected([error('missing-required-entry', 'Manifest and atlas data are required.')]);
  let manifest: unknown;
  try {
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestEntry.bytes));
  } catch {
    return rejected([error('invalid-manifest', 'Manifest JSON must be valid UTF-8.')]);
  }
  if (
    !isRecord(manifest) ||
    manifest.format !== 'closure-map' ||
    manifest.version !== 1 ||
    !Array.isArray(manifest.files) ||
    manifest.files.length !== archive.entries.length - 1
  )
    return rejected([
      error('invalid-manifest', 'Manifest version and declared entries must match the envelope.'),
    ]);
  const declared = new Set<string>();
  for (const file of manifest.files) {
    if (
      !isRecord(file) ||
      typeof file.path !== 'string' ||
      file.path === 'manifest.json' ||
      declared.has(file.path) ||
      typeof file.digest !== 'string' ||
      typeof file.mediaType !== 'string'
    )
      return rejected([
        error(
          'invalid-manifest-file',
          'Manifest entries require unique paths, digests and media types.',
        ),
      ]);
    declared.add(file.path);
    const actual = entry(file.path);
    if (
      !actual ||
      actual.bytes.length !== file.bytes ||
      (await integrity.digest(actual.bytes)) !== file.digest
    )
      return rejected([
        error(
          'archive-integrity',
          'Declared content length or digest does not match the actual bytes.',
        ),
      ]);
  }
  let raw: string;
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(atlasEntry.bytes);
  } catch {
    return rejected([error('invalid-atlas-encoding', 'Atlas must be valid UTF-8.')]);
  }
  const document = readAtlasDocument(raw);
  if (document.status !== 'ok')
    return rejected(
      document.diagnostics,
      document.status === 'future-version' ? 'future-version' : 'rejected',
    );
  const workspace = document.workspace;
  if (manifest.projectId !== workspace.projectId || manifest.atlasRevision !== workspace.revision)
    return rejected([
      error('manifest-scope-mismatch', 'Manifest project and revision must match the atlas.'),
    ]);
  const assets: Record<string, Uint8Array> = {};
  const used = new Set(['atlas.json', 'manifest.json']);
  for (const asset of Object.values(workspace.assets)) {
    const actual = entry(asset.relativePath);
    const declaredAsset = manifest.files.find(
      (f) => isRecord(f) && f.path === asset.relativePath,
    ) as Record<string, unknown> | undefined;
    if (
      !actual ||
      !declaredAsset ||
      used.has(asset.relativePath) ||
      actual.bytes.length !== asset.byteSize ||
      declaredAsset.mediaType !== asset.mediaType ||
      !assetMagic(actual.bytes, asset.mediaType) ||
      (await integrity.digest(actual.bytes)) !== asset.contentDigest
    )
      return rejected([
        error(
          'missing-or-invalid-asset',
          'Every declared asset needs matching inert image bytes and identity.',
        ),
      ]);
    used.add(asset.relativePath);
    assets[asset.assetId] = actual.bytes.slice();
  }
  if (used.size !== archive.entries.length)
    return rejected([
      error('undeclared-entry', 'Portable envelope contains an unreferenced entry.'),
    ]);
  if (workspace.projectId !== targetProjectId)
    return rejected(
      [
        error(
          'cross-project-mapping-required',
          'Cross-project imports must explicitly remap spatial ids and existing novel authorities before adoption.',
        ),
      ],
      'mapping-required',
    );
  return {
    status: 'ok',
    workspace: cloneJson(workspace),
    assets,
    original: archive,
    diagnostics: [],
  };
}
