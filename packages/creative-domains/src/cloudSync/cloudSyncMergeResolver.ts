import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  CloudSyncConflictItemDto,
  CloudSyncConflictKind,
  CloudSyncConflictResolution,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import {
  mergeAtlasJsonThreeWay,
  mergeShardedProjectThreeWay,
  mergeTextThreeWay,
} from '../runtime/deepInquiry/branchStructuredMerge';
import { mergeHindsightJsonl } from './hindsightJsonlCodec';
import {
  assertNoSymlinkPath,
  assertPortablePathSafe,
  normalizePortablePath,
} from './portablePathRules';
import {
  computeThreeWayTreeDiff,
  decodeVisualManifestV1,
  encodeVisualManifestV1,
  stripLocalProjectIdFromYaml,
} from './portableSyncTree';
import {
  mergeChapterSwipesSnapshots,
  parseChapterSwipesSnapshotJson,
  serializeChapterSwipesSnapshot,
} from './swipesSyncCodec';
import {
  CLOUD_SYNC_CONFLICTS_REL_PATH,
  CLOUD_SYNC_HINDSIGHT_JSONL_REL_PATH,
  CLOUD_SYNC_SCHEMA_VERSION,
  CLOUD_SYNC_VISUAL_MANIFEST_REL_PATH,
  CloudSyncError,
  type SyncTreeEntry,
  type SyncTreeManifest,
  type VisualManifestAssetItem,
  type VisualManifestDerivationItem,
  type VisualManifestUseItem,
  type VisualManifestV1,
} from './types';

const TEXT_EXTS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.text',
  '.yaml',
  '.yml',
  '.json',
  '.jsonl',
  '.csv',
  '.tsv',
  '.css',
  '.html',
  '.xml',
  '.toml',
]);
const PREVIEW_LIMIT = 1500;
const INLINE_REMOTE_LIMIT_BYTES = 512 * 1024;

export interface StoredConflictRecord extends CloudSyncConflictItemDto {
  readonly remoteDeleted?: boolean;
  readonly localDeleted?: boolean;
  readonly remoteEntry?: SyncTreeEntry;
  readonly remoteInlineBase64?: string;
}

export interface StoredConflictsFile {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly remoteHeadId?: string;
  readonly resolvedPaths?: readonly string[];
  readonly conflicts: readonly StoredConflictRecord[];
}

export interface ThreeWayMergeInput {
  readonly baseTree?: SyncTreeManifest;
  readonly localTree: SyncTreeManifest;
  readonly remoteTree: SyncTreeManifest;
  readonly remoteHeadId?: string;
  readonly loadBaseBytes: (relPath: string) => Promise<Uint8Array | null>;
  readonly loadLocalBytes: (relPath: string) => Promise<Uint8Array | null>;
  readonly loadRemoteBytes: (relPath: string) => Promise<Uint8Array | null>;
}

export interface ThreeWayMergeResult {
  readonly filesToWriteLocal: Map<string, Uint8Array>;
  readonly filesToDeleteLocal: string[];
  readonly mergedTreeEntriesToUpload: Map<string, Uint8Array>;
  readonly filesToDeleteRemote: string[];
  readonly conflicts: StoredConflictRecord[];
  readonly autoMergedPaths: string[];
}

const sha256Hex = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const isTextFile = (rel: string) => TEXT_EXTS.has(path.extname(rel).toLowerCase());
const isCanonShard = (rel: string) => {
  const l = rel.toLowerCase();
  return l === 'project.yaml' || (l.startsWith('canon/') && l.endsWith('.yaml'));
};
const isSwipesFile = (rel: string) =>
  rel.toLowerCase().startsWith('.closure/chapter-swipes/') && rel.toLowerCase().endsWith('.json');

function toPreview(bytes: Uint8Array | null, isText: boolean): string | undefined {
  if (!bytes || !isText) return undefined;
  const text = decodeFileToUtf8(Buffer.from(bytes));
  return text.length > PREVIEW_LIMIT ? `${text.slice(0, PREVIEW_LIMIT)}…` : text;
}

export function mergeVisualManifestsV1(
  local: VisualManifestV1,
  remote: VisualManifestV1,
): VisualManifestV1 {
  const assets = new Map<string, VisualManifestAssetItem>(local.assets.map((a) => [a.assetId, a]));
  for (const inc of remote.assets) {
    const prev = assets.get(inc.assetId);
    if (!prev) {
      assets.set(inc.assetId, inc);
      continue;
    }
    const ratingScope =
      prev.ratingScope === 'adult_only' || inc.ratingScope === 'adult_only'
        ? 'adult_only'
        : 'general';
    const winner = inc.updatedAt > prev.updatedAt ? inc : prev;
    const blurOverride =
      winner.blurOverride !== 'auto'
        ? winner.blurOverride
        : prev.blurOverride !== 'auto'
          ? prev.blurOverride
          : inc.blurOverride;
    assets.set(inc.assetId, {
      ...winner,
      ratingScope,
      deletedAt: prev.deletedAt ?? inc.deletedAt,
      blurOverride,
      createdAt: prev.createdAt < inc.createdAt ? prev.createdAt : inc.createdAt,
      updatedAt: prev.updatedAt > inc.updatedAt ? prev.updatedAt : inc.updatedAt,
    });
  }
  const derivations = new Map<string, VisualManifestDerivationItem>(
    local.derivations.map((d) => [d.derivationId, d]),
  );
  for (const d of remote.derivations) {
    if (!derivations.has(d.derivationId)) derivations.set(d.derivationId, d);
  }
  const uses = new Map<string, VisualManifestUseItem>(local.uses.map((u) => [u.useId, u]));
  for (const inc of remote.uses) {
    const prev = uses.get(inc.useId);
    if (!prev || inc.revision > prev.revision || inc.updatedAt > prev.updatedAt) {
      uses.set(inc.useId, inc);
    }
  }
  return {
    schemaVersion: 1,
    generatedAt: local.generatedAt > remote.generatedAt ? local.generatedAt : remote.generatedAt,
    assets: [...assets.values()],
    derivations: [...derivations.values()],
    uses: [...uses.values()],
  };
}

function makeConflict(
  relPath: string,
  kind: CloudSyncConflictKind,
  input: ThreeWayMergeInput,
  localBytes: Uint8Array | null,
  remoteBytes: Uint8Array | null,
): StoredConflictRecord {
  const [bE, lE, rE] = [
    input.baseTree?.entries[relPath],
    input.localTree.entries[relPath],
    input.remoteTree.entries[relPath],
  ];
  const idHash = createHash('sha256')
    .update(`${relPath}\0${lE?.sha256 ?? ''}\0${rE?.sha256 ?? ''}`)
    .digest('hex')
    .slice(0, 12);
  const isText = isTextFile(relPath);
  const lp = toPreview(localBytes, isText);
  const rp = toPreview(remoteBytes, isText);
  const inline =
    remoteBytes && remoteBytes.byteLength <= INLINE_REMOTE_LIMIT_BYTES
      ? Buffer.from(remoteBytes).toString('base64')
      : undefined;
  return {
    conflictId: `cf-${idHash}`,
    path: relPath,
    kind,
    ...(lE?.mtimeMs ? { localUpdatedAt: new Date(lE.mtimeMs).toISOString() } : {}),
    ...(rE?.mtimeMs ? { remoteUpdatedAt: new Date(rE.mtimeMs).toISOString() } : {}),
    ...(localBytes ? { localBytes: localBytes.byteLength } : {}),
    ...(remoteBytes ? { remoteBytes: remoteBytes.byteLength } : {}),
    ...(lp ? { localPreview: lp } : {}),
    ...(rp ? { remotePreview: rp } : {}),
    ...(bE?.sha256 ? { baseSha256: bE.sha256 } : {}),
    ...(lE?.sha256 ? { localSha256: lE.sha256 } : {}),
    ...(rE?.sha256 ? { remoteSha256: rE.sha256 } : {}),
    ...(remoteBytes === null ? { remoteDeleted: true } : {}),
    ...(localBytes === null ? { localDeleted: true } : {}),
    ...(rE ? { remoteEntry: rE } : {}),
    ...(inline ? { remoteInlineBase64: inline } : {}),
  };
}

export async function resolveThreeWayTreeMerge(
  input: ThreeWayMergeInput,
): Promise<ThreeWayMergeResult> {
  const diff = computeThreeWayTreeDiff(input.baseTree, input.localTree, input.remoteTree);
  const filesToWriteLocal = new Map<string, Uint8Array>();
  const mergedTreeEntriesToUpload = new Map<string, Uint8Array>();
  const conflicts: StoredConflictRecord[] = [];
  const autoMergedPaths: string[] = [];

  for (const rel of diff.download) {
    const bytes = await input.loadRemoteBytes(rel);
    if (bytes) filesToWriteLocal.set(rel, bytes);
  }
  for (const rel of diff.upload) {
    const bytes = await input.loadLocalBytes(rel);
    if (bytes) mergedTreeEntriesToUpload.set(rel, bytes);
  }

  const canonConflicts = diff.conflicts.filter(isCanonShard);
  const handled = new Set<string>(canonConflicts);
  if (canonConflicts.length > 0) {
    const allCanon = new Set<string>([
      ...Object.keys(input.baseTree?.entries ?? {}).filter(isCanonShard),
      ...Object.keys(input.localTree.entries).filter(isCanonShard),
      ...Object.keys(input.remoteTree.entries).filter(isCanonShard),
    ]);
    const baseFiles: Record<string, string> = {};
    const mainFiles: Record<string, string> = {};
    const branchFiles: Record<string, string> = {};
    const loadYaml = async (fn: (p: string) => Promise<Uint8Array | null>, rel: string) => {
      const b = await fn(rel);
      if (!b) return null;
      const t = decodeFileToUtf8(Buffer.from(b));
      return rel.toLowerCase() === 'project.yaml' ? stripLocalProjectIdFromYaml(t) : t;
    };
    for (const rel of allCanon) {
      const [b, l, r] = await Promise.all([
        loadYaml(input.loadBaseBytes, rel),
        loadYaml(input.loadLocalBytes, rel),
        loadYaml(input.loadRemoteBytes, rel),
      ]);
      if (b !== null) baseFiles[rel] = b;
      if (l !== null) mainFiles[rel] = l;
      if (r !== null) branchFiles[rel] = r;
    }
    const res = mergeShardedProjectThreeWay({ baseFiles, mainFiles, branchFiles });
    const canonConflictSet = new Set(canonConflicts);
    const conflictTargets =
      res.conflicts.length > 0
        ? new Set(res.conflicts.map((c) => c.filePath).filter(Boolean))
        : new Set<string>();
    const hardTargets =
      res.conflicts.length > 0
        ? conflictTargets.size > 0
          ? conflictTargets
          : canonConflictSet
        : new Set<string>();
    for (const [rel, yamlText] of Object.entries(res.files)) {
      if (hardTargets.has(rel)) continue;
      const inConflictSet = canonConflictSet.has(rel);
      const changedVsLocal = mainFiles[rel] !== yamlText;
      const changedVsRemote = branchFiles[rel] !== yamlText;
      if (!inConflictSet && !changedVsLocal && !changedVsRemote) continue;
      const buf = Buffer.from(yamlText, 'utf8');
      if (inConflictSet || changedVsLocal) filesToWriteLocal.set(rel, buf);
      if (inConflictSet || changedVsRemote) mergedTreeEntriesToUpload.set(rel, buf);
      if (inConflictSet) autoMergedPaths.push(rel);
    }
    for (const rel of canonConflicts) {
      if (!hardTargets.has(rel) && !(rel in res.files)) hardTargets.add(rel);
    }
    for (const rel of hardTargets) {
      const [lb, rb] = await Promise.all([input.loadLocalBytes(rel), input.loadRemoteBytes(rel)]);
      conflicts.push(makeConflict(rel, 'canon', input, lb, rb));
    }
  }

  for (const rel of diff.conflicts) {
    if (handled.has(rel)) continue;
    const [baseB, localB, remoteB] = await Promise.all([
      input.loadBaseBytes(rel),
      input.loadLocalBytes(rel),
      input.loadRemoteBytes(rel),
    ]);
    const lower = rel.toLowerCase();
    const recordMerged = (text: string) => {
      const out = Buffer.from(text, 'utf8');
      filesToWriteLocal.set(rel, out);
      mergedTreeEntriesToUpload.set(rel, out);
      autoMergedPaths.push(rel);
    };

    if (lower === CLOUD_SYNC_HINDSIGHT_JSONL_REL_PATH.toLowerCase()) {
      const lTxt = localB ? decodeFileToUtf8(Buffer.from(localB)) : '';
      const rTxt = remoteB ? decodeFileToUtf8(Buffer.from(remoteB)) : '';
      recordMerged(mergeHindsightJsonl(lTxt, rTxt));
      continue;
    }
    if (lower === CLOUD_SYNC_VISUAL_MANIFEST_REL_PATH.toLowerCase()) {
      const emptyVis: VisualManifestV1 = {
        schemaVersion: 1,
        generatedAt: new Date(0).toISOString(),
        assets: [],
        derivations: [],
        uses: [],
      };
      const lVis = localB
        ? decodeVisualManifestV1(decodeFileToUtf8(Buffer.from(localB)))
        : emptyVis;
      const rVis = remoteB
        ? decodeVisualManifestV1(decodeFileToUtf8(Buffer.from(remoteB)))
        : emptyVis;
      recordMerged(encodeVisualManifestV1(mergeVisualManifestsV1(lVis, rVis)));
      continue;
    }
    if (isSwipesFile(rel) && localB && remoteB) {
      const lSw = parseChapterSwipesSnapshotJson(decodeFileToUtf8(Buffer.from(localB)));
      const rSw = parseChapterSwipesSnapshotJson(decodeFileToUtf8(Buffer.from(remoteB)));
      recordMerged(serializeChapterSwipesSnapshot(mergeChapterSwipesSnapshots(lSw, rSw)));
      continue;
    }
    if (!localB || !remoteB) {
      conflicts.push(makeConflict(rel, 'delete-modify', input, localB, remoteB));
      continue;
    }
    if (lower === 'maps/atlas.json') {
      const res = mergeAtlasJsonThreeWay({
        baseJson: baseB ? decodeFileToUtf8(Buffer.from(baseB)) : '{}',
        mainJson: decodeFileToUtf8(Buffer.from(localB)),
        branchJson: decodeFileToUtf8(Buffer.from(remoteB)),
      });
      if (res.conflicts.length === 0) recordMerged(res.mergedJson);
      else conflicts.push(makeConflict(rel, 'atlas', input, localB, remoteB));
      continue;
    }
    if (isTextFile(rel)) {
      const res = mergeTextThreeWay({
        baseText: baseB ? decodeFileToUtf8(Buffer.from(baseB)) : '',
        mainText: decodeFileToUtf8(Buffer.from(localB)),
        branchText: decodeFileToUtf8(Buffer.from(remoteB)),
        filePath: rel,
      });
      if (res.conflicts.length === 0) recordMerged(res.mergedText);
      else conflicts.push(makeConflict(rel, 'text', input, localB, remoteB));
      continue;
    }
    conflicts.push(makeConflict(rel, 'binary', input, localB, remoteB));
  }

  return {
    filesToWriteLocal,
    filesToDeleteLocal: [...diff.deleteLocal],
    mergedTreeEntriesToUpload,
    filesToDeleteRemote: [...diff.deleteRemote],
    conflicts,
    autoMergedPaths,
  };
}

export function readStoredConflicts(projectPath: string): StoredConflictsFile | null {
  const filePath = path.join(path.resolve(projectPath), CLOUD_SYNC_CONFLICTS_REL_PATH);
  if (!existsSync(filePath)) return null;
  try {
    const p = JSON.parse(decodeFileToUtf8(readFileSync(filePath))) as Partial<StoredConflictsFile>;
    if (!p || p.schemaVersion !== CLOUD_SYNC_SCHEMA_VERSION || !Array.isArray(p.conflicts))
      return null;
    return {
      schemaVersion: CLOUD_SYNC_SCHEMA_VERSION,
      updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : new Date().toISOString(),
      ...(typeof p.remoteHeadId === 'string' ? { remoteHeadId: p.remoteHeadId } : {}),
      ...(Array.isArray(p.resolvedPaths)
        ? { resolvedPaths: p.resolvedPaths.filter((x): x is string => typeof x === 'string') }
        : {}),
      conflicts: p.conflicts,
    };
  } catch {
    return null;
  }
}

export function writeStoredConflicts(
  projectPath: string,
  conflicts: readonly StoredConflictRecord[],
  remoteHeadId?: string,
  resolvedPaths?: readonly string[],
): void {
  const filePath = path.join(path.resolve(projectPath), CLOUD_SYNC_CONFLICTS_REL_PATH);
  assertNoSymlinkPath(filePath);
  if (!existsSync(path.dirname(filePath))) mkdirSync(path.dirname(filePath), { recursive: true });
  const payload: StoredConflictsFile = {
    schemaVersion: CLOUD_SYNC_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    ...(remoteHeadId ? { remoteHeadId } : {}),
    ...(resolvedPaths && resolvedPaths.length > 0 ? { resolvedPaths } : {}),
    conflicts,
  };
  atomicWriteFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

export function toPublicConflictItemDto(rec: StoredConflictRecord): CloudSyncConflictItemDto {
  const {
    remoteDeleted: _rd,
    localDeleted: _ld,
    remoteEntry: _re,
    remoteInlineBase64: _rib,
    ...dto
  } = rec;
  return dto;
}

export function buildConflictCopyRelPath(originalRelPath: string, stamp?: string): string {
  const safe = assertPortablePathSafe(originalRelPath);
  const ext = path.posix.extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;
  const tag = (stamp ?? new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)).replace(
    /[^a-zA-Z0-9_-]/g,
    '',
  );
  return normalizePortablePath(`${stem}.sync-conflict-${tag}${ext}`);
}

export interface ConflictResolutionPlan {
  readonly resolvedPath: string;
  readonly filesToWriteLocal: Map<string, Uint8Array>;
  readonly filesToDeleteLocal: string[];
  readonly savedCopyPaths: string[];
  readonly remainingConflicts: StoredConflictRecord[];
}

export async function buildConflictResolutionPlan(opts: {
  readonly stored: StoredConflictsFile;
  readonly conflictId: string;
  readonly resolution: CloudSyncConflictResolution;
  readonly fileResolutions?: Readonly<Record<string, CloudSyncConflictResolution>>;
  readonly loadRemoteEntryBytes: (entry: SyncTreeEntry) => Promise<Uint8Array | null>;
}): Promise<ConflictResolutionPlan> {
  const target = opts.stored.conflicts.find((c) => c.conflictId === opts.conflictId);
  if (!target) throw new CloudSyncError('hard-conflict', `Conflict not found: ${opts.conflictId}`);
  const choice = opts.fileResolutions?.[target.path] ?? opts.resolution;
  const filesToWriteLocal = new Map<string, Uint8Array>();
  const filesToDeleteLocal: string[] = [];
  const savedCopyPaths: string[] = [];

  const loadRemote = async (): Promise<Uint8Array | null> => {
    if (target.remoteDeleted) return null;
    if (target.remoteInlineBase64) {
      const buf = Buffer.from(target.remoteInlineBase64, 'base64');
      if (target.remoteSha256 && sha256Hex(buf) !== target.remoteSha256.toLowerCase()) {
        throw new CloudSyncError('integrity-mismatch', `Checksum mismatch for ${target.path}`);
      }
      return buf;
    }
    return target.remoteEntry ? opts.loadRemoteEntryBytes(target.remoteEntry) : null;
  };

  if (choice === 'take-remote') {
    const bytes = await loadRemote();
    if (bytes === null) filesToDeleteLocal.push(target.path);
    else filesToWriteLocal.set(target.path, bytes);
  } else if (choice === 'save-copy') {
    const bytes = await loadRemote();
    if (bytes !== null) {
      const copyRel = buildConflictCopyRelPath(target.path);
      filesToWriteLocal.set(copyRel, bytes);
      savedCopyPaths.push(copyRel);
    }
  }

  return {
    resolvedPath: target.path,
    filesToWriteLocal,
    filesToDeleteLocal,
    savedCopyPaths,
    remainingConflicts: opts.stored.conflicts.filter((c) => c.conflictId !== opts.conflictId),
  };
}
