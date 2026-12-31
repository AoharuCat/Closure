import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type * as C from '@closure/shared-contracts';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import git, { type ServerRef } from 'isomorphic-git';
import * as KG from '@closure/creative-domains/cloudSync/cloudSyncKeyGuard';
import { assertNotShowcaseSync } from '@closure/creative-domains/cloudSync/cloudSyncPolicyGuard';
import type {
  RemoteCreateSnapshotParams,
  RemoteGlobalBundleData,
  RemoteProjectTarget,
  RemotePushGlobalBundleParams,
} from './cloudSyncRemoteAdapter';
import * as Snap from './cloudSyncSnapshotService';
import * as Mirror from '@closure/creative-domains/cloudSync/gitMirrorManager';
import * as TreeCodec from '@closure/creative-domains/cloudSync/gitTreeCodec';
import * as T from '@closure/creative-domains/cloudSync/types';

export const GIT_OID_RE = /^[a-f0-9]{40}$/i;
const SNAP_MARKER = '---closure-snapshot-meta---';
const ACTOR = { name: 'Closure Cloud Sync', email: 'cloud-sync@closure.local' } as const;

export interface GitRepoHandle {
  readonly url: string;
  readonly hash: string;
  readonly custom: boolean;
  readonly branch?: string;
}

export interface GitOpsContext {
  readonly chunkThresholdBytes?: number;
  readonly chunkSizeBytes?: number;
  repoOf(target?: RemoteProjectTarget): GitRepoHandle;
  withLock<R>(repo: GitRepoHandle, fn: (gitdir: string) => Promise<R>): Promise<R>;
  listRefs(
    url: string,
    prefix?: string,
    signal?: AbortSignal,
    peelTags?: boolean,
  ): Promise<ServerRef[]>;
  exactRef(url: string, ref: string, signal?: AbortSignal): Promise<string | null>;
  fetchObj(
    gitdir: string,
    url: string,
    ref: string,
    oid: string,
    signal?: AbortSignal,
    tags?: boolean,
  ): Promise<void>;
  pushCas(
    gitdir: string,
    url: string,
    ref: string,
    expectedRemoteOid: string | null,
    signal?: AbortSignal,
    deleteOid?: string,
  ): Promise<unknown>;
  assertPrivate(repoUrl: string, signal?: AbortSignal): Promise<void>;
}

type SnapMeta = Omit<T.RemoteSnapshotManifest, 'tree'>;

export const sha256Hex = (d: Uint8Array | string) => createHash('sha256').update(d).digest('hex');
export const jsonBytes = (v: unknown) => Buffer.from(`${JSON.stringify(v, null, 2)}\n`, 'utf8');
export const parseJsonBytes = <R>(b: Uint8Array) =>
  JSON.parse(decodeFileToUtf8(Buffer.from(b))) as R;
export const isValidGitOid = (v?: string | null): v is string =>
  Boolean(v && v !== Mirror.GIT_ZERO_OID && GIT_OID_RE.test(v));
export const sortByDescTime = <X>(arr: X[], key: (x: X) => string) =>
  arr.sort((a, b) => (key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0));

export const hasLocalGitObj = (gitdir: string, oid: string): Promise<boolean> =>
  GIT_OID_RE.test(oid)
    ? git.readObject({ fs, gitdir, oid }).then(
        () => true,
        () => false,
      )
    : Promise.resolve(false);

export function sumTreeStats(entries: Record<string, T.SyncTreeEntry>) {
  const vals = Object.values(entries);
  return { fileCount: vals.length, totalBytes: vals.reduce((s, e) => s + e.size, 0) };
}

export function synthFallbackTree(
  syncId: string,
  title: string,
  createdAt: string,
  deviceName: string,
  entries: Record<string, T.SyncTreeEntry>,
): T.SyncTreeManifest {
  return {
    schemaVersion: T.CLOUD_SYNC_SCHEMA_VERSION,
    syncId,
    title,
    createdAt,
    deviceId: deviceName,
    deviceName,
    includeHindsight: true,
    includeSwipes: true,
    entries,
  };
}

export function shortSyncId(syncId: string): string {
  const clean = KG.assertSafeCloudSyncId(syncId, 'syncId')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase()
    .slice(0, 8);
  return clean || 'book';
}

export function deriveBookBranchName(syncId: string, title?: string): string {
  const slug =
    (title ?? '')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'book';
  return KG.assertSafeBookBranchName(`book/${slug}-${shortSyncId(syncId)}`);
}

export function generateGitSnapshotId(now: Date = new Date()): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  return `${stamp}-${randomBytes(4).toString('hex')}`;
}

export function buildSnapshotTagRef(syncId: string, snapshotId: string): string {
  return `refs/tags/backup/${shortSyncId(syncId)}/${KG.assertSafeCloudSyncId(snapshotId, 'snapshotId')}`;
}

export function parseSnapshotTagMessage(msg: string): SnapMeta | null {
  const idx = msg.indexOf(SNAP_MARKER);
  if (idx < 0) return null;
  try {
    const p = JSON.parse(msg.slice(idx + SNAP_MARKER.length).trim()) as Partial<SnapMeta>;
    return p?.schemaVersion === 1 && p.snapshotId && p.syncId && p.createdAt
      ? (p as SnapMeta)
      : null;
  } catch {
    return null;
  }
}

async function listSnapshotEntries(
  ctx: GitOpsContext,
  syncId: string,
  target?: RemoteProjectTarget,
) {
  const sid = KG.assertSafeCloudSyncId(syncId, 'syncId');
  const repo = ctx.repoOf(target);
  const prefix = `refs/tags/backup/${shortSyncId(sid)}/`;
  const refs = await ctx.listRefs(repo.url, prefix, target?.signal, true);
  if (!refs.length) return [];
  return ctx.withLock(repo, async (gitdir) => {
    const out: Array<{ dto: C.CloudSyncSnapshotSummaryDto; ref: string; oid: string }> = [];
    for (const r of refs) {
      if (!r.ref.startsWith(prefix) || !isValidGitOid(r.oid)) continue;
      await ctx.fetchObj(gitdir, repo.url, r.ref, r.oid, target?.signal, true);
      const tag = await git.readTag({ fs, gitdir, oid: r.oid }).catch(() => null);
      const meta = tag ? parseSnapshotTagMessage(tag.tag.message) : null;
      if (!meta || meta.syncId !== sid) continue;
      out.push({
        ref: r.ref,
        oid: r.oid,
        dto: Snap.toSnapshotSummaryDto({
          ...meta,
          tree: synthFallbackTree(sid, '', meta.createdAt, meta.deviceName, {}),
        }),
      });
    }
    return sortByDescTime(out, (x) => x.dto.createdAt);
  });
}

export const listGitSnapshots = async (
  ctx: GitOpsContext,
  syncId: string,
  target?: RemoteProjectTarget,
): Promise<C.CloudSyncSnapshotSummaryDto[]> =>
  (await listSnapshotEntries(ctx, syncId, target)).map((x) => x.dto);

export async function pruneGitSnapshots(
  ctx: GitOpsContext,
  syncId: string,
  keepCount = Snap.DEFAULT_SNAPSHOT_RETENTION,
  target?: RemoteProjectTarget,
) {
  const limit = Math.max(1, Math.min(365, Math.floor(keepCount)));
  const all = await listSnapshotEntries(ctx, syncId, target);
  if (all.length <= limit) return { removedCount: 0, snapshots: all.map((x) => x.dto) };
  const toDelete = all.slice(limit);
  const repo = ctx.repoOf(target);
  await ctx.withLock(repo, async (gitdir) => {
    for (const item of toDelete) {
      await ctx.pushCas(gitdir, repo.url, item.ref, null, target?.signal, item.oid);
    }
  });
  return { removedCount: toDelete.length, snapshots: all.slice(0, limit).map((x) => x.dto) };
}

export async function deleteGitSnapshot(
  ctx: GitOpsContext,
  syncId: string,
  snapshotId: string,
  target?: RemoteProjectTarget,
) {
  const sid = KG.assertSafeCloudSyncId(syncId, 'syncId');
  const ref = buildSnapshotTagRef(sid, snapshotId);
  const repo = ctx.repoOf(target);
  const oid = await ctx.exactRef(repo.url, ref, target?.signal);
  if (!oid) throw new T.CloudSyncError('snapshot-not-found', `Snapshot not found: ${snapshotId}`);
  await ctx.withLock(repo, (gitdir) =>
    ctx.pushCas(gitdir, repo.url, ref, null, target?.signal, oid),
  );
  return { removedCount: 1, snapshots: await listGitSnapshots(ctx, sid, target) };
}

export async function createGitSnapshot(ctx: GitOpsContext, p: RemoteCreateSnapshotParams) {
  assertNotShowcaseSync(p.projectPath);
  const sid = KG.assertSafeCloudSyncId(p.syncId, 'syncId');
  const sig = p.signal ?? p.target?.signal;
  const repo = ctx.repoOf(p.target);
  await ctx.assertPrivate(repo.url, sig);
  const created = await ctx.withLock(repo, async (gitdir) => {
    const now = p.now ?? new Date();
    const iso = now.toISOString();
    const snapshotId = generateGitSnapshotId(now);
    const ref = buildSnapshotTagRef(sid, snapshotId);
    const written = await TreeCodec.writeTreeFromEntries({
      gitdir,
      manifest: { ...p.tree, createdAt: iso },
      loadBytes: (rel) => Snap.readLocalPortableBytes(p.projectPath, rel, p.virtualEntries),
      chunkThresholdBytes: ctx.chunkThresholdBytes,
      chunkSizeBytes: p.chunkSizeBytes ?? ctx.chunkSizeBytes,
    });
    const par = p.headId && (await hasLocalGitObj(gitdir, p.headId)) ? p.headId : null;
    const reuse =
      par && (await git.readCommit({ fs, gitdir, oid: par })).commit.tree === written.treeOid;
    const oid = reuse
      ? par
      : await TreeCodec.commitGitTree({
          gitdir,
          treeOid: written.treeOid,
          parents: par ? [par] : [],
          message: `snapshot(${p.trigger}): ${p.label || snapshotId}`,
          timestampSec: Math.floor(now.getTime() / 1000),
        });
    const meta: SnapMeta = {
      schemaVersion: T.CLOUD_SYNC_SCHEMA_VERSION,
      snapshotId,
      syncId: sid,
      createdAt: iso,
      trigger: p.trigger,
      ...(p.label ? { label: p.label } : {}),
      deviceId: p.deviceId,
      deviceName: p.deviceName,
      headId: oid,
      ...sumTreeStats(written.manifest.entries),
    };
    const msg = `Closure snapshot (${meta.trigger})${meta.label ? `: ${meta.label}` : ''}\n\n${SNAP_MARKER}\n${JSON.stringify(meta)}\n`;
    const tagger = {
      ...ACTOR,
      timestamp: Math.floor(now.getTime() / 1000),
      timezoneOffset: now.getTimezoneOffset(),
    };
    const tagOid = await git.writeTag({
      fs,
      gitdir,
      tag: {
        object: oid,
        type: 'commit',
        tag: `backup/${shortSyncId(sid)}/${snapshotId}`,
        tagger,
        message: msg,
      },
    });
    await git.writeRef({ fs, gitdir, ref, value: tagOid, force: true });
    await ctx.pushCas(gitdir, repo.url, ref, null, sig);
    const manifest: T.RemoteSnapshotManifest = { ...meta, tree: written.manifest };
    return { snapshot: Snap.toSnapshotSummaryDto(manifest), manifest };
  });
  await pruneGitSnapshots(ctx, sid, p.retentionCount ?? Snap.DEFAULT_SNAPSHOT_RETENTION, p.target);
  return created;
}

export async function readGitSnapshotManifest(
  ctx: GitOpsContext,
  syncId: string,
  snapshotId: string,
  target?: RemoteProjectTarget,
): Promise<T.RemoteSnapshotManifest | null> {
  const sid = KG.assertSafeCloudSyncId(syncId, 'syncId');
  const ref = buildSnapshotTagRef(sid, snapshotId);
  const repo = ctx.repoOf(target);
  const oid = await ctx.exactRef(repo.url, ref, target?.signal);
  if (!oid) return null;
  return ctx.withLock(repo, async (gitdir) => {
    await ctx.fetchObj(gitdir, repo.url, ref, oid, target?.signal, true);
    const { tag } = await git.readTag({ fs, gitdir, oid });
    const meta = parseSnapshotTagMessage(tag.message);
    if (!meta || meta.syncId !== sid) {
      throw new T.CloudSyncError('integrity-mismatch', `Malformed snapshot tag: ${snapshotId}`);
    }
    const rd = await TreeCodec.readTreeEntries(gitdir, tag.object);
    return {
      ...meta,
      headId: tag.object,
      tree: rd.manifest ?? synthFallbackTree(sid, sid, meta.createdAt, meta.deviceName, rd.entries),
    };
  });
}

export async function readGitGlobalBundle(
  ctx: GitOpsContext,
  signal?: AbortSignal,
): Promise<RemoteGlobalBundleData | null> {
  const repo = ctx.repoOf();
  const ref = `refs/heads/${T.CLOUD_SYNC_GIT_GLOBAL_BRANCH}`;
  const oid = await ctx.exactRef(repo.url, ref, signal);
  if (!oid) return null;
  const manifest = await ctx.withLock(repo, async (gitdir) => {
    await ctx.fetchObj(gitdir, repo.url, ref, oid, signal);
    const raw = await TreeCodec.readRawBlobAtPath(
      gitdir,
      oid,
      T.CLOUD_SYNC_GIT_GLOBAL_MANIFEST_REL_PATH,
    );
    return raw ? parseJsonBytes<T.GlobalSyncBundleManifest>(raw) : null;
  });
  if (!manifest || manifest.schemaVersion !== T.CLOUD_SYNC_SCHEMA_VERSION) return null;
  return {
    bundleId: manifest.bundleId,
    updatedAt: manifest.createdAt,
    etag: oid,
    manifest,
    readEntryBytes: (entry) =>
      ctx.withLock(repo, async (gitdir) => {
        const bytes = await TreeCodec.readRawBlobAtPath(gitdir, oid, entry.path);
        if (!bytes) return null;
        if (sha256Hex(bytes) !== entry.sha256.toLowerCase()) {
          throw new T.CloudSyncError(
            'integrity-mismatch',
            `Global checksum mismatch: ${entry.path}`,
          );
        }
        return bytes;
      }),
  };
}

export async function pushGitGlobalBundle(
  ctx: GitOpsContext,
  p: RemotePushGlobalBundleParams,
): Promise<{ bundleId: string; updatedAt: string }> {
  const repo = ctx.repoOf();
  await ctx.assertPrivate(repo.url, p.signal);
  const ref = `refs/heads/${T.CLOUD_SYNC_GIT_GLOBAL_BRANCH}`;
  return ctx.withLock(repo, async (gitdir) => {
    const now = p.now ?? new Date();
    const updatedAt = now.toISOString();
    const bundleId = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
    const rawFiles = new Map<string, Uint8Array>();
    const scopes = new Set<string>();
    const entries: T.GlobalSyncBundleEntry[] = p.items.map((item) => {
      rawFiles.set(item.path, item.bytes);
      scopes.add(item.scope);
      return {
        path: item.path,
        scope: item.scope,
        sha256: sha256Hex(item.bytes),
        size: item.bytes.byteLength,
        objectKey: item.path,
      };
    });
    const manifest: T.GlobalSyncBundleManifest = {
      schemaVersion: T.CLOUD_SYNC_SCHEMA_VERSION,
      bundleId,
      createdAt: updatedAt,
      deviceId: p.deviceId,
      deviceName: p.deviceName,
      scopes: [...scopes].sort(),
      entries,
      ...(p.parentBundleId ? { parentBundleId: p.parentBundleId } : {}),
    };
    rawFiles.set(T.CLOUD_SYNC_GIT_GLOBAL_MANIFEST_REL_PATH, jsonBytes(manifest));
    const exp = p.hadRemoteHead && isValidGitOid(p.expectedEtag) ? p.expectedEtag : null;
    const treeOid = await TreeCodec.writeRawFilesToGitTree(gitdir, rawFiles);
    await TreeCodec.commitGitTree({
      gitdir,
      treeOid,
      parents: exp ? [exp] : [],
      message: `global-sync(${p.deviceName})`,
      ref,
      timestampSec: Math.floor(now.getTime() / 1000),
    });
    await ctx.pushCas(gitdir, repo.url, ref, exp, p.signal);
    return { bundleId, updatedAt };
  });
}
