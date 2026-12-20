import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { ChapterSwipesSnapshot } from '@closure/shared-contracts';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import git, { type TreeEntry } from 'isomorphic-git';
import * as Chunk from './chunkedBlobCodec';
import { assertSafeGitChunkPath } from './cloudSyncKeyGuard';
import { assertPortablePathSafe, normalizePortablePath } from './portablePathRules';
import { parseChapterSwipesSnapshotJson, serializeChapterSwipesSnapshot } from './swipesSyncCodec';
import * as T from './types';

const SWIPES_PREFIX = '.closure/chapter-swipes/';
const DEFAULT_AUTHOR = { name: 'Closure Cloud Sync', email: 'cloud-sync@closure.local' } as const;
export const INTERNAL_GIT_SYNC_METADATA_PATHS: ReadonlySet<string> = new Set([
  T.CLOUD_SYNC_GIT_MANIFEST_REL_PATH.toLowerCase(),
  T.CLOUD_SYNC_GIT_CHUNKS_INDEX_REL_PATH.toLowerCase(),
  T.CLOUD_SYNC_GIT_SWIPES_REL_PATH.toLowerCase(),
  T.CLOUD_SYNC_GIT_GLOBAL_MANIFEST_REL_PATH.toLowerCase(),
]);

export interface GitSyncManifestHeadMeta {
  readonly syncId: string;
  readonly title: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly updatedAt: string;
  readonly localModelOnly?: boolean;
  readonly fileCount: number;
  readonly totalBytes: number;
}
export interface GitChunksIndexV1 {
  readonly schemaVersion: 1;
  readonly thresholdBytes: number;
  readonly chunkSizeBytes: number;
  readonly files: Record<string, T.ChunkedBlobManifest>;
}
export interface GitAggregatedSwipesV1 {
  readonly schemaVersion: 1;
  readonly chapters: Record<string, ChapterSwipesSnapshot>;
}
export interface WriteGitTreeFromEntriesParams {
  readonly gitdir: string;
  readonly manifest: T.SyncTreeManifest;
  readonly loadBytes: (relPath: string) => Promise<Uint8Array | null> | Uint8Array | null;
  readonly chunkThresholdBytes?: number;
  readonly chunkSizeBytes?: number;
  readonly headMeta?: GitSyncManifestHeadMeta;
  readonly extraRawFiles?: Readonly<Record<string, Uint8Array>>;
}
export interface ReadGitTreeEntriesResult {
  readonly manifest: T.SyncTreeManifest | null;
  readonly headMeta?: GitSyncManifestHeadMeta;
  readonly entries: Record<string, T.SyncTreeEntry>;
  readonly chunksIndex: GitChunksIndexV1 | null;
}
export interface CommitGitTreeParams {
  readonly gitdir: string;
  readonly treeOid: string;
  readonly parents: readonly string[];
  readonly message: string;
  readonly ref?: string;
  readonly authorName?: string;
  readonly authorEmail?: string;
  readonly timestampSec?: number;
  readonly timezoneOffset?: number;
}
interface TreeNode {
  readonly blobs: Map<string, string>;
  readonly dirs: Map<string, TreeNode>;
}

const sha256Hex = (d: Uint8Array) => createHash('sha256').update(d).digest('hex');
const jsonBytes = (v: unknown) => Buffer.from(`${JSON.stringify(v, null, 2)}\n`, 'utf8');
const parseJson = <R>(bytes: Uint8Array, label: string): R => {
  try {
    return JSON.parse(decodeFileToUtf8(Buffer.from(bytes))) as R;
  } catch (cause) {
    throw new T.CloudSyncError('integrity-mismatch', `Malformed ${label} JSON.`, { cause });
  }
};

export function isInternalGitSyncMetadataPath(rawRelPath: string): boolean {
  const norm = normalizePortablePath(rawRelPath).toLowerCase();
  return (
    INTERNAL_GIT_SYNC_METADATA_PATHS.has(norm) ||
    norm.startsWith(T.CLOUD_SYNC_GIT_CHUNKS_DIR_PREFIX.toLowerCase())
  );
}

export function buildGitChunkPartPath(totalSha256: string, index: number): string {
  const suf = String(index).padStart(3, '0');
  return assertSafeGitChunkPath(
    `${T.CLOUD_SYNC_GIT_CHUNKS_DIR_PREFIX}${totalSha256.toLowerCase()}.part${suf}`,
  );
}

function extractSwipeId(relPath: string): string | null {
  const norm = normalizePortablePath(relPath);
  const low = norm.toLowerCase();
  if (!low.startsWith(SWIPES_PREFIX) || !low.endsWith('.json')) return null;
  const rest = norm.slice(SWIPES_PREFIX.length);
  return !rest.includes('/') && rest.length > 5 ? rest.slice(0, -5) : null;
}

async function resolveTreeOid(gitdir: string, oid: string): Promise<string> {
  let cur = oid;
  for (let i = 0; i < 8; i += 1) {
    const obj = await git.readObject({ fs, gitdir, oid: cur });
    if (obj.type === 'tree') return cur;
    if (obj.type === 'commit') return (await git.readCommit({ fs, gitdir, oid: cur })).commit.tree;
    if (obj.type === 'tag') cur = (await git.readTag({ fs, gitdir, oid: cur })).tag.object;
    else throw new T.CloudSyncError('integrity-mismatch', `Invalid Git object type: ${cur}`);
  }
  throw new T.CloudSyncError('integrity-mismatch', `Too many tag peels: ${oid}`);
}

async function writeNestedTree(gitdir: string, node: TreeNode): Promise<string> {
  const tree: TreeEntry[] = [];
  for (const [p, oid] of node.blobs) tree.push({ mode: '100644', path: p, oid, type: 'blob' });
  for (const [p, ch] of node.dirs) {
    tree.push({ mode: '040000', path: p, oid: await writeNestedTree(gitdir, ch), type: 'tree' });
  }
  return git.writeTree({ fs, gitdir, tree });
}

export async function writeRawFilesToGitTree(
  gitdir: string,
  files: ReadonlyMap<string, Uint8Array>,
): Promise<string> {
  const root: TreeNode = { blobs: new Map(), dirs: new Map() };
  for (const rel of [...files.keys()].sort()) {
    const segs = normalizePortablePath(rel).split('/').filter(Boolean);
    if (!segs.length || segs.some((s) => s === '.' || s === '..')) {
      throw new T.CloudSyncError('path-unsafe', `Unsafe Git tree path: "${rel}"`);
    }
    const oid = await git.writeBlob({ fs, gitdir, blob: files.get(rel)! });
    let cur = root;
    for (let i = 0; i < segs.length - 1; i += 1) {
      let next = cur.dirs.get(segs[i]!);
      if (!next) cur.dirs.set(segs[i]!, (next = { blobs: new Map(), dirs: new Map() }));
      cur = next;
    }
    cur.blobs.set(segs[segs.length - 1]!, oid);
  }
  return writeNestedTree(gitdir, root);
}

export async function readRawTreeBlobOids(
  gitdir: string,
  commitOrTreeOid: string,
): Promise<Map<string, { oid: string; mode: string }>> {
  const out = new Map<string, { oid: string; mode: string }>();
  const walk = async (oid: string, prefix: string): Promise<void> => {
    for (const e of (await git.readTree({ fs, gitdir, oid })).tree) {
      if (!e.path || e.path === '.' || e.path === '..' || e.path.includes('/')) continue;
      const rel = prefix ? `${prefix}/${e.path}` : e.path;
      if (e.type === 'tree') await walk(e.oid, rel);
      else if (e.type === 'blob') out.set(rel, { oid: e.oid, mode: e.mode || '100644' });
    }
  };
  await walk(await resolveTreeOid(gitdir, commitOrTreeOid), '');
  return out;
}

export async function readRawBlobAtPath(
  gitdir: string,
  commitOrTreeOid: string,
  relPath: string,
): Promise<Uint8Array | null> {
  const oid = await resolveTreeOid(gitdir, commitOrTreeOid);
  return git.readBlob({ fs, gitdir, oid, filepath: relPath }).then(
    (r) => r.blob,
    () => null,
  );
}

export async function writeTreeFromEntries(
  p: WriteGitTreeFromEntriesParams,
): Promise<{ treeOid: string; manifest: T.SyncTreeManifest; chunkedPaths: string[] }> {
  const threshold = p.chunkThresholdBytes ?? T.GIT_CHUNK_THRESHOLD_BYTES;
  const chunkSize = p.chunkSizeBytes ?? Math.min(Chunk.DEFAULT_BLOB_CHUNK_SIZE_BYTES, threshold);
  const rawFiles = new Map<string, Uint8Array>();
  const updated: Record<string, T.SyncTreeEntry> = {};
  const chunksFiles: Record<string, T.ChunkedBlobManifest> = {};
  const swipesById: Record<string, ChapterSwipesSnapshot> = {};
  const chunkedPaths: string[] = [];

  for (const rel of Object.keys(p.manifest.entries).sort()) {
    if (isInternalGitSyncMetadataPath(rel)) continue;
    const safeRel = assertPortablePathSafe(rel);
    const bytes = await p.loadBytes(safeRel);
    if (!bytes) continue;
    if (extractSwipeId(safeRel)) {
      const snap = parseChapterSwipesSnapshotJson(decodeFileToUtf8(Buffer.from(bytes)));
      const buf = Buffer.from(serializeChapterSwipesSnapshot(snap), 'utf8');
      swipesById[snap.chapterId] = snap;
      updated[safeRel] = { path: safeRel, sha256: sha256Hex(buf), size: buf.byteLength };
      continue;
    }
    const mtime = p.manifest.entries[rel]?.mtimeMs;
    const mtimeObj = mtime !== undefined ? { mtimeMs: mtime } : {};
    if (bytes.byteLength > threshold) {
      const { manifest: cm, chunks } = Chunk.splitBlobIntoChunks(bytes, chunkSize);
      Chunk.assertValidChunkedManifest(cm);
      chunks.forEach((c, i) => rawFiles.set(buildGitChunkPartPath(cm.totalSha256, i), c));
      chunksFiles[safeRel] = cm;
      chunkedPaths.push(safeRel);
      updated[safeRel] = {
        path: safeRel,
        sha256: cm.totalSha256,
        size: cm.totalSize,
        ...mtimeObj,
        chunked: cm,
      };
    } else {
      rawFiles.set(safeRel, bytes);
      updated[safeRel] = {
        path: safeRel,
        sha256: sha256Hex(bytes),
        size: bytes.byteLength,
        ...mtimeObj,
      };
    }
  }
  const swipeIds = Object.keys(swipesById).sort();
  if (swipeIds.length) {
    const chapters = Object.fromEntries(swipeIds.map((id) => [id, swipesById[id]!]));
    rawFiles.set(T.CLOUD_SYNC_GIT_SWIPES_REL_PATH, jsonBytes({ schemaVersion: 1, chapters }));
  }
  if (chunkedPaths.length) {
    const doc: GitChunksIndexV1 = {
      schemaVersion: 1,
      thresholdBytes: threshold,
      chunkSizeBytes: chunkSize,
      files: chunksFiles,
    };
    rawFiles.set(T.CLOUD_SYNC_GIT_CHUNKS_INDEX_REL_PATH, jsonBytes(doc));
  }
  const manifest: T.SyncTreeManifest = { ...p.manifest, entries: updated };
  const vals = Object.values(updated);
  const headMeta: GitSyncManifestHeadMeta = p.headMeta ?? {
    syncId: manifest.syncId,
    title: manifest.title,
    deviceId: manifest.deviceId,
    deviceName: manifest.deviceName,
    updatedAt: manifest.createdAt,
    ...(manifest.localModelOnly !== undefined ? { localModelOnly: manifest.localModelOnly } : {}),
    fileCount: vals.length,
    totalBytes: vals.reduce((s, e) => s + e.size, 0),
  };
  rawFiles.set(T.CLOUD_SYNC_GIT_MANIFEST_REL_PATH, jsonBytes({ ...manifest, headMeta }));
  for (const [k, v] of Object.entries(p.extraRawFiles ?? {})) rawFiles.set(k, v);
  return { treeOid: await writeRawFilesToGitTree(p.gitdir, rawFiles), manifest, chunkedPaths };
}

export async function readTreeEntries(
  gitdir: string,
  commitOrTreeOid: string,
): Promise<ReadGitTreeEntriesResult> {
  const treeOid = await resolveTreeOid(gitdir, commitOrTreeOid);
  const rawBlobs = await readRawTreeBlobOids(gitdir, treeOid);
  const readMeta = async <R>(p: string): Promise<R | null> => {
    const raw = rawBlobs.has(p) ? await readRawBlobAtPath(gitdir, treeOid, p) : null;
    return raw ? parseJson<R>(raw, p) : null;
  };
  const stored = await readMeta<T.SyncTreeManifest & { headMeta?: GitSyncManifestHeadMeta }>(
    T.CLOUD_SYNC_GIT_MANIFEST_REL_PATH,
  );
  const chunksIndex = await readMeta<GitChunksIndexV1>(T.CLOUD_SYNC_GIT_CHUNKS_INDEX_REL_PATH);
  if (
    chunksIndex &&
    (chunksIndex.schemaVersion !== 1 || !chunksIndex.files || typeof chunksIndex.files !== 'object')
  ) {
    throw new T.CloudSyncError('integrity-mismatch', 'Invalid cloud-sync-chunks.json.');
  }
  const entries: Record<string, T.SyncTreeEntry> = {};
  for (const [rel, cm] of Object.entries(chunksIndex?.files ?? {})) {
    const safeRel = assertPortablePathSafe(rel);
    if (isInternalGitSyncMetadataPath(safeRel)) continue;
    Chunk.assertValidChunkedManifest(cm);
    for (const d of cm.chunks) {
      const part = buildGitChunkPartPath(cm.totalSha256, d.index);
      if (!rawBlobs.has(part))
        throw new T.CloudSyncError('integrity-mismatch', `Missing chunk: ${part}`);
    }
    entries[safeRel] = { path: safeRel, sha256: cm.totalSha256, size: cm.totalSize, chunked: cm };
  }
  const swipes = await readMeta<GitAggregatedSwipesV1>(T.CLOUD_SYNC_GIT_SWIPES_REL_PATH);
  if (swipes?.schemaVersion === 1 && swipes.chapters && typeof swipes.chapters === 'object') {
    for (const id of Object.keys(swipes.chapters).sort()) {
      const snap = parseChapterSwipesSnapshotJson(JSON.stringify(swipes.chapters[id]));
      const buf = Buffer.from(serializeChapterSwipesSnapshot(snap), 'utf8');
      const vPath = assertPortablePathSafe(`${SWIPES_PREFIX}${snap.chapterId}.json`);
      entries[vPath] = { path: vPath, sha256: sha256Hex(buf), size: buf.byteLength };
    }
  }
  for (const [rel, meta] of rawBlobs.entries()) {
    if (isInternalGitSyncMetadataPath(rel)) continue;
    let safeRel: string;
    try {
      safeRel = assertPortablePathSafe(rel);
    } catch {
      continue;
    }
    if (Object.hasOwn(entries, safeRel)) continue;
    const { blob } = await git.readBlob({ fs, gitdir, oid: meta.oid });
    entries[safeRel] = { path: safeRel, sha256: sha256Hex(blob), size: blob.byteLength };
  }
  let manifest: T.SyncTreeManifest | null = null;
  if (stored) {
    const { headMeta: _h, ...rest } = stored;
    manifest = { ...rest, schemaVersion: T.CLOUD_SYNC_SCHEMA_VERSION, entries };
  }
  return {
    manifest,
    ...(stored?.headMeta ? { headMeta: stored.headMeta } : {}),
    entries,
    chunksIndex,
  };
}

export async function readBlobAtPath(
  gitdir: string,
  commitOrTreeOid: string,
  relPath: string,
  opts?: { readonly entry?: T.SyncTreeEntry; readonly chunksIndex?: GitChunksIndexV1 | null },
): Promise<Uint8Array | null> {
  if (isInternalGitSyncMetadataPath(relPath)) {
    throw new T.CloudSyncError('path-unsafe', `Blocked read of internal Git path: ${relPath}`);
  }
  const safeRel = assertPortablePathSafe(relPath);
  const treeOid = await resolveTreeOid(gitdir, commitOrTreeOid);
  const swipeId = extractSwipeId(safeRel);
  if (swipeId) {
    const raw = await readRawBlobAtPath(gitdir, treeOid, T.CLOUD_SYNC_GIT_SWIPES_REL_PATH);
    if (raw) {
      const doc = parseJson<GitAggregatedSwipesV1>(raw, T.CLOUD_SYNC_GIT_SWIPES_REL_PATH);
      if (doc.chapters?.[swipeId]) {
        const snap = parseChapterSwipesSnapshotJson(JSON.stringify(doc.chapters[swipeId]));
        return Buffer.from(serializeChapterSwipesSnapshot(snap), 'utf8');
      }
    }
    return readRawBlobAtPath(gitdir, treeOid, safeRel);
  }
  let chunked = opts?.entry?.chunked ?? opts?.chunksIndex?.files[safeRel];
  if (!chunked && opts?.chunksIndex === undefined) {
    const raw = await readRawBlobAtPath(gitdir, treeOid, T.CLOUD_SYNC_GIT_CHUNKS_INDEX_REL_PATH);
    if (raw)
      chunked = parseJson<GitChunksIndexV1>(raw, T.CLOUD_SYNC_GIT_CHUNKS_INDEX_REL_PATH).files?.[
        safeRel
      ];
  }
  if (chunked) {
    Chunk.assertValidChunkedManifest(chunked);
    return Chunk.reassembleChunks(chunked, async (d) =>
      readRawBlobAtPath(gitdir, treeOid, buildGitChunkPartPath(chunked.totalSha256, d.index)),
    );
  }
  return readRawBlobAtPath(gitdir, treeOid, safeRel);
}

export async function commitGitTree(p: CommitGitTreeParams): Promise<string> {
  const now = new Date();
  const actor = {
    name: p.authorName?.trim() || DEFAULT_AUTHOR.name,
    email: p.authorEmail?.trim() || DEFAULT_AUTHOR.email,
    timestamp: p.timestampSec ?? Math.floor(now.getTime() / 1000),
    timezoneOffset: p.timezoneOffset ?? now.getTimezoneOffset(),
  };
  const oid = await git.writeCommit({
    fs,
    gitdir: p.gitdir,
    commit: {
      message: p.message,
      tree: p.treeOid,
      parent: [...p.parents],
      author: actor,
      committer: actor,
    },
  });
  if (p.ref) await git.writeRef({ fs, gitdir: p.gitdir, ref: p.ref, value: oid, force: true });
  return oid;
}
