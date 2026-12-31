import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type {
  CloudSyncPushEvent,
  MediaUseTarget,
  VisualAssetRecord,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import { startAssetCardsWatcher, stopAssetCardsWatcherForPath } from '../db/assetCardsWatcher';
import {
  startChapterChunkWatcher,
  stopChapterChunkWatcherForPath,
} from '../db/chapterChunkWatcher';
import { cancelAndDrainProject } from '../db/derivedIndexBus';
import { getDb, isDbOpen } from '@closure/storage-engine/db';
import {
  startProjectMaterialWatcher,
  stopProjectMaterialWatcherForPath,
} from '../db/materialWatcher';
import {
  closeProjectSqliteDatabase,
  invalidateProjectSqliteDerivedTables,
} from '@closure/storage-engine/db/projectDatabase';
import { startSettingMdWatcher, stopSettingMdWatcherForPath } from '../db/settingMdWatcher';
import {
  bindVisualAssetUse,
  recordVisualDerivation,
  upsertVisualAsset,
} from '@closure/storage-engine/db/visualRegistryRepository';
import { unwatchProjectForPath, watchProject } from '../fs/projectWatcher';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { sealBackupSchedulerForRestore } from '../ipc/backupScheduler';
import { createNodeUnlocked, isGitRepo } from '../ipc/gitIpc';
import {
  captureChapterFileHashSnapshot,
  reconcileAtlasAfterGitTransition,
  reconcileDerivedIndexesAfterGitTransition,
  sealAtlasForGitTransition,
} from '../ipc/gitRestoreCoordinator';
import { assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { stopAndDrainAllInquiryRunsForProject } from '../runtime/deepInquiry/inquiryGraphV20';
import { stopAndDrainAllReadingSessionsForProject } from '../runtime/deepInquiry/readingEngine';
import { closeDeepInquiryStoreForProject } from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';
import { openProjectHindsightDb } from '@closure/storage-engine/runtime/hindsight/store';
import type {
  NativeRestoreResourceHold,
  NativeRestoreResourceKind,
  NativeRestoreWriteOwner,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import { invalidateCanonShardSerializationCache } from '@closure/storage-engine/sync/projectCanonShards';
import { invalidateParsedProjectDocumentCache } from '@closure/storage-engine/sync/projectDocumentCache';
import { assertNotShowcaseSync, resolveProjectHindsightAllowAdult } from '@closure/creative-domains/cloudSync/cloudSyncPolicyGuard';
import { importHindsightFromJsonl } from '@closure/creative-domains/cloudSync/hindsightJsonlCodec';
import { assertNoSymlinkPath, assertPortablePathSafe } from '@closure/creative-domains/cloudSync/portablePathRules';
import * as Tree from '@closure/creative-domains/cloudSync/portableSyncTree';
import { mergeAndWriteChapterSwipesJson } from '@closure/creative-domains/cloudSync/swipesSyncCodec';
import * as T from '@closure/creative-domains/cloudSync/types';

export interface SyncGateOwner {
  readonly owner: NativeRestoreWriteOwner;
  getHold(kind: NativeRestoreResourceKind): NativeRestoreResourceHold | undefined;
}

export function createSyncGateOwner(projectPath: string, actionId: string): SyncGateOwner {
  const resolved = path.resolve(projectPath);
  const holds = new Map<NativeRestoreResourceKind, NativeRestoreResourceHold>();
  const shim = {
    projectPath: resolved,
    request: { actionId, projectPath: resolved },
    attach(kind: NativeRestoreResourceKind, hold: NativeRestoreResourceHold) {
      hold.assertSealed();
      holds.set(kind, hold);
    },
    assertSealed() {
      for (const h of holds.values()) h.assertSealed();
    },
  };
  return { owner: shim as unknown as NativeRestoreWriteOwner, getHold: (k) => holds.get(k) };
}

export function splitPullPayloads(source: ReadonlyMap<string, Uint8Array>) {
  const filesToWrite = new Map<string, Uint8Array>();
  const swipesByChapter = new Map<string, string>();
  let hindsightJsonl: string | undefined;
  let visualManifest: T.VisualManifestV1 | undefined;
  for (const [rel, bytes] of source.entries()) {
    const l = rel.toLowerCase();
    if (l === T.CLOUD_SYNC_HINDSIGHT_JSONL_REL_PATH.toLowerCase()) {
      hindsightJsonl = decodeFileToUtf8(Buffer.from(bytes));
    } else if (l === T.CLOUD_SYNC_VISUAL_MANIFEST_REL_PATH.toLowerCase()) {
      visualManifest = Tree.decodeVisualManifestV1(decodeFileToUtf8(Buffer.from(bytes)));
    } else if (l.startsWith('.closure/chapter-swipes/') && l.endsWith('.json')) {
      swipesByChapter.set(path.posix.basename(rel, '.json'), decodeFileToUtf8(Buffer.from(bytes)));
    } else {
      filesToWrite.set(rel, bytes);
    }
  }
  return { filesToWrite, hindsightJsonl, swipesByChapter, visualManifest };
}

function toMediaUseTarget(u: T.VisualManifestUseItem): MediaUseTarget {
  const base = { subjectId: u.subjectId, slot: u.slot };
  if (u.targetKind === 'character-stage-portrait')
    return { kind: 'character-stage-portrait', ...base, stageId: u.stageId ?? '' };
  if (u.targetKind === 'character-disguise-portrait')
    return { kind: 'character-disguise-portrait', ...base, personaId: u.personaId ?? '' };
  if (u.targetKind === 'chapter-passage-illustration')
    return {
      kind: 'chapter-passage-illustration',
      ...base,
      ...(u.passageAnchorHash ? { passageAnchorHash: u.passageAnchorHash } : {}),
    };
  return { kind: u.targetKind as MediaUseTarget['kind'], ...base } as MediaUseTarget;
}

const optStr = (v: unknown): string | null => (v ? String(v) : null);

export function exportVisualManifestFromRegistry(projectId: string): T.VisualManifestV1 | null {
  if (!projectId || !isDbOpen()) return null;
  const db = getDb();
  const has = (t: string) =>
    Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=? LIMIT 1").get(t));
  if (!has('closure_visual_assets')) return null;
  const rows = (t: string, c: string) =>
    has(t)
      ? (db
          .prepare(`SELECT * FROM ${t} WHERE project_id=? ORDER BY ${c} ASC`)
          .all(projectId) as Record<string, unknown>[])
      : [];
  const aRows = rows('closure_visual_assets', 'asset_id');
  const dRows = rows('closure_visual_derivations', 'derivation_id');
  const uRows = rows('closure_visual_asset_uses', 'use_id');
  if (aRows.length + dRows.length + uRows.length === 0) return null;

  const a = (r: Record<string, unknown>): T.VisualManifestAssetItem => ({
    assetId: String(r.asset_id),
    sha256: String(r.sha256),
    relativePath: String(r.relative_path),
    mimeType: String(r.mime_type) as VisualAssetRecord['mimeType'],
    byteLength: Number(r.byte_length ?? 0),
    width: Number(r.width ?? 1),
    height: Number(r.height ?? 1),
    originKind: String(r.origin_kind ?? 'imported') as VisualAssetRecord['originKind'],
    parentAssetId: optStr(r.parent_asset_id),
    derivationKind: String(r.derivation_kind ?? 'root') as VisualAssetRecord['derivationKind'],
    recipeId: optStr(r.recipe_id),
    stylePackId: optStr(r.style_pack_id),
    sourceHash: optStr(r.source_hash),
    promptFingerprint: optStr(r.prompt_fingerprint),
    ratingScope: r.rating_scope === 'adult_only' ? 'adult_only' : 'general',
    blurOverride: String(r.blur_override ?? 'auto') as VisualAssetRecord['blurOverride'],
    metadataSource: String(r.metadata_source ?? 'none') as VisualAssetRecord['metadataSource'],
    seed: typeof r.seed === 'number' ? r.seed : null,
    metadataJson: optStr(r.metadata_json),
    deletedAt: optStr(r.deleted_at),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  });
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    assets: aRows.map(a),
    derivations: dRows.map((r) => ({
      derivationId: String(r.derivation_id),
      parentAssetId: String(r.parent_asset_id),
      childAssetId: String(r.child_asset_id),
      derivationKind: String(r.derivation_kind ?? 'variant') as VisualAssetRecord['derivationKind'],
      operationId: optStr(r.operation_id),
      paramsJson: optStr(r.params_json),
      createdAt: String(r.created_at),
    })),
    uses: uRows.map((r) => ({
      useId: String(r.use_id),
      assetId: String(r.asset_id),
      targetKind: String(r.target_kind),
      subjectId: String(r.subject_id),
      slot: String(r.slot),
      stageId: optStr(r.stage_id),
      personaId: optStr(r.persona_id),
      passageAnchorHash: optStr(r.passage_anchor_hash),
      revision: Number(r.revision ?? 1),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    })),
  };
}

export function backfillVisualManifestToRegistry(projectId: string, manifest: T.VisualManifestV1) {
  const db = getDb();
  let assets = 0;
  let derivations = 0;
  let uses = 0;
  db.transaction(() => {
    const prevById = db.prepare(
      'SELECT rating_scope, deleted_at, blur_override FROM closure_visual_assets WHERE project_id=? AND asset_id=? LIMIT 1',
    );
    const adultBySha = db.prepare(
      "SELECT 1 FROM closure_visual_assets WHERE project_id=? AND lower(sha256)=lower(?) AND rating_scope='adult_only' LIMIT 1",
    );
    for (const item of manifest.assets) {
      const prev = prevById.get(projectId, item.assetId) as
        | { rating_scope?: string; deleted_at?: string | null; blur_override?: string }
        | undefined;
      const isAdult =
        item.ratingScope === 'adult_only' ||
        prev?.rating_scope === 'adult_only' ||
        Boolean(adultBySha.get(projectId, item.sha256));
      const blur =
        item.blurOverride !== 'auto'
          ? item.blurOverride
          : ((prev?.blur_override as VisualAssetRecord['blurOverride'] | undefined) ?? 'auto');
      upsertVisualAsset({
        ...item,
        projectId,
        ratingScope: isAdult ? 'adult_only' : 'general',
        blurOverride: blur,
        deletedAt: prev?.deleted_at ?? item.deletedAt ?? null,
        deduplicateBySha256: false,
      });
      assets += 1;
    }
    for (const drv of manifest.derivations) {
      if (drv.parentAssetId === drv.childAssetId) continue;
      recordVisualDerivation({ ...drv, projectId });
      derivations += 1;
    }
    for (const use of manifest.uses) {
      bindVisualAssetUse({
        useId: use.useId,
        projectId,
        assetId: use.assetId,
        target: toMediaUseTarget(use),
        revision: use.revision,
      });
      uses += 1;
    }
  }).immediate();
  return { assets, derivations, uses };
}

export interface PullApplierDeps {
  readonly sealBackupScheduler?: typeof sealBackupSchedulerForRestore;
  readonly sealAtlas?: typeof sealAtlasForGitTransition;
  readonly withLock?: typeof withProjectLock;
  readonly captureChapterHashes?: typeof captureChapterFileHashSnapshot;
  readonly unwatchProject?: typeof unwatchProjectForPath;
  readonly watchProject?: typeof watchProject;
  readonly stopDerivedWatchers?: (projectPath: string) => Promise<void>;
  readonly startDerivedWatchers?: (projectPath: string) => void;
  readonly cancelDerivedBus?: typeof cancelAndDrainProject;
  readonly drainAndCloseDeepInquiry?: (projectPath: string) => Promise<void>;
  readonly closeProjectSqlite?: typeof closeProjectSqliteDatabase;
  readonly isGitRepo?: typeof isGitRepo;
  readonly createPrePullGitNode?: typeof createNodeUnlocked;
  readonly assertWritablePath?: typeof assertWritableSafePath;
  readonly importHindsight?: (projectPath: string, jsonl: string) => void;
  readonly mergeSwipes?: (projectPath: string, chapterId: string, json: string) => void;
  readonly backfillVisuals?: (projectId: string, manifest: T.VisualManifestV1) => void;
  readonly invalidateCaches?: (projectPath: string) => void;
  readonly reconcileAtlas?: typeof reconcileAtlasAfterGitTransition;
  readonly reconcileDerived?: typeof reconcileDerivedIndexesAfterGitTransition;
  readonly notifyUi?: typeof notifyUI;
}

export interface ApplyCloudSyncPullInput {
  readonly projectPath: string;
  readonly localProjectId?: string;
  readonly actionId: string;
  readonly syncId?: string;
  readonly filesToWrite: ReadonlyMap<string, Uint8Array>;
  readonly filesToDelete?: readonly string[];
  readonly hindsightJsonl?: string;
  readonly swipesByChapter?: ReadonlyMap<string, string>;
  readonly visualManifest?: T.VisualManifestV1;
  readonly nextSyncState?: T.LocalSyncState;
  readonly onEvent?: (event: CloudSyncPushEvent) => void;
  readonly deps?: PullApplierDeps;
}

export interface ApplyCloudSyncPullResult {
  readonly prePullCommitId?: string;
  readonly writtenPaths: string[];
  readonly deletedPaths: string[];
}

function readLocalId(root: string): string | null {
  const p = path.join(root, 'project.yaml');
  return existsSync(p)
    ? Tree.extractLocalProjectIdFromYaml(decodeFileToUtf8(readFileSync(p)))
    : null;
}

/** Executes the strict 12-step safe cloud-sync Pull landing sequence. */
export async function applyCloudSyncPull(
  input: ApplyCloudSyncPullInput,
): Promise<ApplyCloudSyncPullResult> {
  assertNotShowcaseSync(input.projectPath);
  const root = path.resolve(input.projectPath);
  const d = input.deps ?? {};
  const emit = (phase: CloudSyncPushEvent['phase']) =>
    input.onEvent?.({
      scope: 'project',
      projectPath: root,
      syncId: input.syncId,
      state: 'syncing',
      phase,
      updatedAt: new Date().toISOString(),
    });

  // Step 1: seal backup scheduler + drain + seal Atlas gate
  const gateOwner = createSyncGateOwner(root, input.actionId);
  (d.sealBackupScheduler ?? sealBackupSchedulerForRestore)(gateOwner.owner);
  const backupHold = gateOwner.getHold('backup');
  let atlasGate: { invalidateSessionRevision(): number; release(): void } | null = null;
  let wasWatched = false;
  let prePullCommitId: string | undefined;
  const writtenPaths: string[] = [];
  const deletedPaths: string[] = [];

  const isSidecar = (l: string) =>
    l === T.CLOUD_SYNC_HINDSIGHT_JSONL_REL_PATH.toLowerCase() ||
    l === T.CLOUD_SYNC_VISUAL_MANIFEST_REL_PATH.toLowerCase();
  const stopWatchers = async () =>
    d.stopDerivedWatchers
      ? d.stopDerivedWatchers(root)
      : Promise.all([
          stopAssetCardsWatcherForPath(root),
          stopSettingMdWatcherForPath(root),
          stopChapterChunkWatcherForPath(root),
          stopProjectMaterialWatcherForPath(root),
        ]);
  const restartWatchers = () => {
    (d.watchProject ?? watchProject)(root);
    if (d.startDerivedWatchers) d.startDerivedWatchers(root);
    else {
      startAssetCardsWatcher(root);
      startSettingMdWatcher(root);
      startChapterChunkWatcher(root);
      startProjectMaterialWatcher(root);
    }
  };
  const drainDeepInquiry = async () => {
    if (d.drainAndCloseDeepInquiry) return d.drainAndCloseDeepInquiry(root);
    await stopAndDrainAllInquiryRunsForProject(root);
    await stopAndDrainAllReadingSessionsForProject(root);
    closeDeepInquiryStoreForProject(root);
  };
  const clearCaches = () => {
    if (d.invalidateCaches) return d.invalidateCaches(root);
    invalidateParsedProjectDocumentCache(root);
    invalidateCanonShardSerializationCache(root);
    invalidateProjectSqliteDerivedTables(root);
  };

  try {
    if (backupHold) await backupHold.drain();
    atlasGate = (d.sealAtlas ?? sealAtlasForGitTransition)(gateOwner.owner, 'git-restore');
    // Step 2: per-project write lock
    await (d.withLock ?? withProjectLock)(root, async () => {
      const previousChapterHashes = (d.captureChapterHashes ?? captureChapterFileHashSnapshot)(
        root,
      ); // Step 3
      wasWatched = (d.unwatchProject ?? unwatchProjectForPath)(root); // Step 4
      await stopWatchers();
      await (d.cancelDerivedBus ?? cancelAndDrainProject)(root); // Step 5
      await drainDeepInquiry();
      (d.closeProjectSqlite ?? closeProjectSqliteDatabase)(root); // Step 6: single unified workspace.sqlite handle close
      if (await (d.isGitRepo ?? isGitRepo)(root)) {
        // Step 7
        emit('pre-pull-snapshot');
        prePullCommitId = (
          await (d.createPrePullGitNode ?? createNodeUnlocked)(
            root,
            `云同步拉取前保护 · ${input.actionId}`,
          )
        ).oid;
      }
      // Step 8: validate paths, write merged files, stamp local 5-digit project_id, import Hindsight & Swipes
      emit('apply');
      const localId = input.localProjectId ?? readLocalId(root) ?? '';
      const assertWritable = d.assertWritablePath ?? assertWritableSafePath;
      for (const [rawRel, rawBytes] of input.filesToWrite.entries()) {
        const safeRel = assertPortablePathSafe(rawRel);
        const l = safeRel.toLowerCase();
        if (isSidecar(l)) continue;
        const abs = path.join(root, safeRel);
        assertWritable(abs);
        assertNoSymlinkPath(abs);
        if (!existsSync(path.dirname(abs))) mkdirSync(path.dirname(abs), { recursive: true });
        if (l === 'project.yaml' && /^\d{5}$/.test(localId)) {
          atomicWriteFileSync(
            abs,
            Tree.applyLocalProjectIdToYaml(decodeFileToUtf8(Buffer.from(rawBytes)), localId),
            'utf8',
          );
        } else atomicWriteFileSync(abs, Buffer.from(rawBytes));
        writtenPaths.push(safeRel);
      }
      for (const rawRel of input.filesToDelete ?? []) {
        const safeRel = assertPortablePathSafe(rawRel);
        const abs = path.join(root, safeRel);
        assertWritable(abs);
        assertNoSymlinkPath(abs);
        if (existsSync(abs)) {
          unlinkSync(abs);
          deletedPaths.push(safeRel);
        }
      }
      if (input.hindsightJsonl?.trim()) {
        const allowAdult = resolveProjectHindsightAllowAdult(root);
        if (d.importHindsight) d.importHindsight(root, input.hindsightJsonl);
        else {
          importHindsightFromJsonl(openProjectHindsightDb(root), input.hindsightJsonl, {
            allowAdult,
          });
        }
      }
      if (input.swipesByChapter?.size) {
        const mergeSwipe = d.mergeSwipes ?? mergeAndWriteChapterSwipesJson;
        for (const [chId, json] of input.swipesByChapter.entries()) mergeSwipe(root, chId, json);
      }
      if (input.visualManifest && localId) {
        // Step 9: visual backfill
        emit('backfill');
        (d.backfillVisuals ?? backfillVisualManifestToRegistry)(localId, input.visualManifest);
      }
      emit('reindex'); // Step 10: invalidate caches + reconcile Atlas & derived indexes
      clearCaches();
      await (d.reconcileAtlas ?? reconcileAtlasAfterGitTransition)(root, localId, {
        bumpSessionEpoch: true,
      });
      await (d.reconcileDerived ?? reconcileDerivedIndexesAfterGitTransition)(root, localId, {
        runStage2BReindex: true,
        previousChapterHashes,
      });
      if (input.nextSyncState) Tree.writeLocalSyncState(root, input.nextSyncState); // Step 11
    });
    return { prePullCommitId, writtenPaths, deletedPaths };
  } catch (err) {
    if (err instanceof T.CloudSyncError) throw err;
    throw new T.CloudSyncError(
      'pull-failed',
      `Safe pull apply failed: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  } finally {
    // Step 12: release lock, release gates, restore watchers, notify UI
    try {
      atlasGate?.release();
    } catch {
      /* ignore */
    }
    try {
      await backupHold?.release();
    } catch {
      /* ignore */
    }
    if (wasWatched)
      try {
        restartWatchers();
      } catch {
        /* ignore */
      }
    const changed = [...writtenPaths, ...deletedPaths];
    if (changed.length > 0)
      try {
        (d.notifyUi ?? notifyUI)({
          type: 'file:changed',
          projectPath: root,
          path: changed[0] ?? '',
          paths: changed,
        });
      } catch {
        /* ignore */
      }
  }
}
