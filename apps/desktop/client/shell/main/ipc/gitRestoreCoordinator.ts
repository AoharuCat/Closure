import git from 'isomorphic-git';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import * as yaml from 'yaml';
import {
  collectWorkSourceManifestRefs,
  customWorldTableDefSchema,
} from '@closure/shared-contracts';
import { extractAtlasHistoryEpisodeIds } from '@closure/shared-contracts/server';
import {
  readAtlasDocument,
  validateAtlasWorkspace,
  type HistoryEntry,
} from '@closure/shared-contracts/atlas';
import { invalidateParsedProjectDocumentCache, loadProject } from '../sync';
import type {
  GitRestoreInput,
  GitRestoreResult,
  GitRestoreErrorCode,
  GitRestorePhase,
} from '@closure/shared-contracts';
import { gitRestoreResultSchema } from '@closure/shared-contracts';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import type { CapturedNativeProjectAuthorization } from '../core/nativeProjectAuthority';
import {
  createNativeRestoreWriteOwner,
  type NativeRestoreWriteOwner,
} from '../runtime/piDurable/nativeRestoreAuthorWrite';
import {
  readNativeRestoreCheckpoint,
  persistNativeRestorePhase,
} from '../runtime/piDurable/nativeRestoreReceipt';
import { writeNativeRestoreOriginal } from '../runtime/piDurable/nativeRestoreMaintenance';
import {
  invalidateNativeRestoreState,
  releaseNativeRestoreLatch,
} from '../runtime/piDurable/workbenchRestore';
import {
  isProjectLockHeld,
  projectWriteKey,
  sealProjectWritesForRestore,
  withProjectLock,
  withRestoreProjectLock,
} from '../fs/projectWriteLock';
import {
  qualifyRestoreFootprint,
  reserveRestoreProtection,
  createRestoreProtection,
  assertRestoreProtectionCurrent,
} from '../fs/restoreProtection';
import {
  captureWorkSourceManifest,
  resolveProjectWorkIdentity,
  validateExpectedSources,
  observeSourceLive,
  latestSourceObservation,
} from '../fs/sourceObserver';
import { nativeSourceHash } from '../runtime/piDurable/nativeOperationTool';
import { sealLegacyDurableForRestore } from '../runtime/durableGatewayFacade';
import { closeDeepInquiryStoreForProject } from '../runtime/deepInquiry/sqliteStore';
async function drainAndCloseDeepInquiryForProject(projectPath: string): Promise<void> {
  try {
    const [ig, re] = await Promise.all([
      import('../runtime/deepInquiry/inquiryGraphV20'),
      import('../runtime/deepInquiry/readingEngine'),
    ]);
    await Promise.allSettled([
      ig.stopAndDrainAllInquiryRunsForProject?.(projectPath, 3_000),
      re.stopAndDrainAllReadingSessionsForProject?.(projectPath, 3_000),
    ]);
  } catch {
    /* best-effort inquiry drain */
  }
  try {
    closeDeepInquiryStoreForProject(projectPath);
  } catch {
    /* best-effort WAL checkpoint/close */
  }
}
import {
  closeProjectSqliteDatabase,
  invalidateProjectSqliteDerivedTables,
} from '../db/projectDatabase';
import { clearAtlasSyncConflicts } from '../atlas/syncConflictInbox';
import { getDb } from '../db';
import { MENTION_SYNOPSIS_STALE_NOTE } from '../db/mentionLedgerRepository';
import { invalidateSdkNwmProject } from '../graphRag/generationRepository';
import { getLogger } from '../logger';
import { isShowcaseSandboxTarget } from '../core/showcaseExecutionPolicy';
import { notifyUI } from '../core/toolNotify';

export interface AtlasGitTransitionGateState {
  writesSuspended: boolean;
  activeActionId: string | null;
  sessionRevisionEpoch: number;
  lastInvalidatedAt: string | null;
  lastTransitionReason: 'git-restore' | 'git-branch-switch' | 'reconcile' | null;
}

export interface AtlasRestoreGateListener {
  onSeal?(owner: NativeRestoreWriteOwner, reason: 'git-restore' | 'git-branch-switch'): void;
  onInvalidate?(
    projectPath: string,
    epoch: number,
    reason: 'git-restore' | 'git-branch-switch' | 'reconcile',
  ): void;
  onRelease?(projectPath: string): void;
}

export interface AtlasDanglingStoryChangeDiagnostic {
  operationId: string;
  historyId: string;
  revision: number;
  episodeId: string;
  code: 'atlas-story-change-dangling-episode';
  message: string;
  suggestedAction: 'undo_story_change';
}

export interface AtlasGitTransitionReconcileSummary {
  present: boolean;
  valid: boolean;
  revision: number | null;
  sessionEpoch: number;
  validationDiagnostics: string[];
  danglingStoryChanges: AtlasDanglingStoryChangeDiagnostic[];
  clearedStaleSyncConflicts: number;
  notifiedUi: boolean;
}

const atlasTransitionGates = new Map<string, AtlasGitTransitionGateState>();
const atlasGateListeners = new Set<AtlasRestoreGateListener>();
const lastAtlasTransitionSummaries = new Map<string, AtlasGitTransitionReconcileSummary>();

function getOrCreateAtlasGate(projectPath: string): AtlasGitTransitionGateState {
  const key = projectWriteKey(projectPath);
  let state = atlasTransitionGates.get(key);
  if (!state) {
    state = {
      writesSuspended: false,
      activeActionId: null,
      sessionRevisionEpoch: 0,
      lastInvalidatedAt: null,
      lastTransitionReason: null,
    };
    atlasTransitionGates.set(key, state);
  }
  return state;
}

/** Registers a Main-process Atlas session host listener for Git restore/branch-switch quiesce & invalidation. */
export function registerAtlasRestoreGateListener(listener: AtlasRestoreGateListener): () => void {
  atlasGateListeners.add(listener);
  return () => {
    atlasGateListeners.delete(listener);
  };
}

export function isAtlasWritesSuspendedForGitTransition(projectPath: string): boolean {
  return atlasTransitionGates.get(projectWriteKey(projectPath))?.writesSuspended === true;
}

export function assertAtlasWriteGateOpen(projectPath: string): void {
  if (isAtlasWritesSuspendedForGitTransition(projectPath)) {
    throw new Error('atlas-writes-suspended-for-git-transition');
  }
}

export function getAtlasSessionRevisionEpoch(projectPath: string): number {
  return atlasTransitionGates.get(projectWriteKey(projectPath))?.sessionRevisionEpoch ?? 0;
}

export function assertAtlasSessionRevisionCurrent(
  projectPath: string,
  capturedEpoch: number,
): void {
  const current = getAtlasSessionRevisionEpoch(projectPath);
  if (current !== capturedEpoch) {
    throw new Error('atlas-session-revision-invalidated');
  }
}

export function getAtlasGitTransitionGateState(
  projectPath: string,
): Readonly<AtlasGitTransitionGateState> {
  return { ...getOrCreateAtlasGate(projectPath) };
}

export function getLastAtlasGitTransitionSummary(
  projectPath: string,
): AtlasGitTransitionReconcileSummary | null {
  return lastAtlasTransitionSummaries.get(projectWriteKey(projectPath)) ?? null;
}

function bumpAtlasSessionRevisionEpoch(
  projectPath: string,
  reason: 'git-restore' | 'git-branch-switch' | 'reconcile',
): number {
  const gate = getOrCreateAtlasGate(projectPath);
  gate.sessionRevisionEpoch += 1;
  gate.lastInvalidatedAt = new Date().toISOString();
  gate.lastTransitionReason = reason;
  for (const listener of atlasGateListeners) {
    try {
      listener.onInvalidate?.(projectPath, gate.sessionRevisionEpoch, reason);
    } catch {
      // Best-effort session invalidation hook.
    }
  }
  return gate.sessionRevisionEpoch;
}

/**
 * Suspends Atlas writes for a Git restore or parallel branch switch and provides
 * deterministic session-revision invalidation and release handles.
 */
export function sealAtlasForGitTransition(
  owner: NativeRestoreWriteOwner,
  reason: 'git-restore' | 'git-branch-switch',
): { invalidateSessionRevision(): number; release(): void } {
  const gate = getOrCreateAtlasGate(owner.projectPath);
  gate.writesSuspended = true;
  gate.activeActionId = owner.request.actionId;
  for (const listener of atlasGateListeners) {
    try {
      listener.onSeal?.(owner, reason);
    } catch {
      // Best-effort seal hook; project lock fence remains authoritative.
    }
  }
  let released = false;
  let invalidated = false;
  return {
    invalidateSessionRevision(): number {
      if (invalidated) return gate.sessionRevisionEpoch;
      invalidated = true;
      return bumpAtlasSessionRevisionEpoch(owner.projectPath, reason);
    },
    release(): void {
      if (released) return;
      released = true;
      if (gate.activeActionId === owner.request.actionId) {
        gate.writesSuspended = false;
        gate.activeActionId = null;
      }
      for (const listener of atlasGateListeners) {
        try {
          listener.onRelease?.(owner.projectPath);
        } catch {
          // Best-effort release hook.
        }
      }
    },
  };
}

export interface GitRestoreActions {
  getRoot(projectPath: string): Promise<string>;
  createNode(projectPath: string, message: string): Promise<{ oid: string }>;
  createNodeUnlocked?(projectPath: string, message: string): Promise<{ oid: string }>;
  restore(
    projectPath: string,
    oid: string,
    message: string,
    beforeCheckout: () => Promise<void>,
    afterCheckout: () => void,
    beforeCommit: () => void,
  ): Promise<{ oid: string }>;
  assertNoActiveRun(projectPath: string): void;
  reconcile(projectPath: string): Promise<GitRestoreResult['reconcile']>;
}
export type ExecuteGitRestore = (
  request: GitRestoreInput,
  capture: CapturedNativeProjectAuthorization,
  actions: GitRestoreActions,
) => Promise<GitRestoreResult>;
const detail = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).slice(0, 512);
/** Sole destructive restore orchestration. Holds are acquired synchronously outside the project lock. */
export function createGitRestoreCoordinator(services: {
  sealResources(owner: NativeRestoreWriteOwner): void;
  sealAtlasForRestore?(owner: NativeRestoreWriteOwner): void;
}): ExecuteGitRestore {
  return async (request, capture, actions) => {
    const trusted = { ...request, projectPath: capture.projectPath };
    let result: GitRestoreResult = {
      version: 1,
      state: 'refused-before-checkout',
      phase: 'admission',
      effect: 'none',
      projectPath: capture.projectPath,
      actionId: request.actionId,
      selectedOid: request.targetOid,
      work: null,
      invalidation: { state: 'not-started' },
      reconcile: { state: 'not-started' },
    };
    let owner: NativeRestoreWriteOwner | undefined,
      checkoutStarted = false,
      checkpointFailed = false;
    let atlasGate: ReturnType<typeof sealAtlasForGitTransition> | undefined;
    let failure: unknown,
      errorCode: GitRestoreErrorCode = 'unexpected',
      phase: GitRestorePhase = 'admission';
    const releaseProved = async () => {
      if (!owner || checkpointFailed || (checkoutStarted && result.state !== 'restored')) return;
      try {
        await owner.beginRelease();
        if (result.native) await record(true);
        await releaseNativeRestoreLatch(owner);
        owner.completeRelease();
      } finally {
        atlasGate?.release();
      }
    };
    const current = () => {
      capture.assertCurrent();
      owner?.assertDrained();
      const identity = resolveProjectWorkIdentity(capture.projectPath);
      if (!identity.ok || nativeSourceHash(identity.identity) !== nativeSourceHash(result.work))
        throw new Error('restore-work-identity-changed');
    };
    const record = async (terminal = false) => {
      result = { ...result, phase };
      if (owner && result.native)
        await persistNativeRestorePhase(owner, result.native, result, terminal);
    };
    try {
      capture.assertCurrent();
      const previous = readNativeRestoreCheckpoint(capture.projectPath, request.actionId);
      if (previous) {
        if (nativeSourceHash(previous.request) !== nativeSourceHash(trusted))
          return {
            ...result,
            error: {
              code: 'action-conflict',
              detail: 'actionId already names a different immutable restore request',
            },
          };
        return previous.terminal
          ? previous.result
          : {
              ...previous.result,
              state:
                previous.result.effect === 'none'
                  ? 'refused-before-checkout'
                  : 'partial-or-unknown',
              error: {
                code: 'pending-restore',
                detail: 'Existing native restore facts are retained; checkout is never replayed',
              },
            };
      }
      const identity = resolveProjectWorkIdentity(capture.projectPath);
      if (!identity.ok) throw new Error(`restore-work-${identity.errorKind}`);
      result = { ...result, work: identity.identity };
      owner = createNativeRestoreWriteOwner(trusted, capture, identity.identity);
      sealProjectWritesForRestore(owner);
      atlasGate = sealAtlasForGitTransition(owner, 'git-restore');
      services.sealAtlasForRestore?.(owner);
      services.sealResources(owner);
      sealLegacyDurableForRestore(owner);
      phase = 'drain';
      errorCode = 'unquiesced';
      await owner.drain();
      try {
        await (await import('../db/derivedIndexBus')).cancelAndDrainProject(owner.projectPath);
      } catch {
        /* best-effort bus drain */
      }
      try {
        closeProjectSqliteDatabase(owner.projectPath);
      } catch {
        /* best-effort WAL checkpoint/close */
      }
      await drainAndCloseDeepInquiryForProject(owner.projectPath);
      current();
      return await withRestoreProjectLock(owner, async () => {
        let sourceManifest: Awaited<ReturnType<typeof captureWorkSourceManifest>> | undefined;
        let preCheckoutChapterHashes: Map<string, string> | undefined;
        try {
          phase = 'admission';
          current();
          const root = await actions.getRoot(owner!.projectPath);
          current();
          errorCode = 'unsupported-footprint';
          await qualifyRestoreFootprint(root, request.targetOid, owner);
          current();
          const selected = await git.readBlob({
            fs,
            dir: root,
            oid: request.targetOid,
            filepath: 'project.yaml',
          });
          const document = yaml.parse(new TextDecoder().decode(selected.blob)) as
            | { meta?: { id?: unknown } }
            | undefined;
          if (document?.meta?.id !== owner!.work.workId)
            throw new Error('restore-target-work-mismatch');
          sourceManifest = await captureWorkSourceManifest(root);
          current();
          if ('error' in sourceManifest) throw new Error(`restore-source-${sourceManifest.error}`);
          phase = 'native-original';
          errorCode = 'native-original-failed';
          result = { ...result, state: 'protection-failed', phase };
          result.native = await writeNativeRestoreOriginal(owner!, result);
          current();
          phase = 'protective-git';
          errorCode = 'protective-git-failed';
          await record();
          const reservation = await reserveRestoreProtection(owner!, root);
          current();
          const createProtectiveNode = actions.createNodeUnlocked ?? actions.createNode;
          result.preOid = (
            await createProtectiveNode(root, `恢复前保护 · ${request.actionId}`)
          ).oid;
          current();
          phase = 'sqlite-backup';
          errorCode = 'sqlite-backup-failed';
          await record();
          const protection = await createRestoreProtection(
            owner!,
            root,
            result.preOid,
            reservation,
          );
          current();
          result.protection = protection.ref;
          phase = 'prepared';
          errorCode = 'protection-unverified';
          await record();
          await assertRestoreProtectionCurrent(protection);
          current();
          const expected = collectWorkSourceManifestRefs(sourceManifest);
          errorCode = 'source-changed';
          const validations = await validateExpectedSources({ projectPath: root, expected });
          current();
          if (validations.some((validation) => !validation.ok))
            throw new Error('restore-source-qualification-changed');
          preCheckoutChapterHashes = captureChapterFileHashSnapshot(root);
          phase = 'checkout';
          errorCode = 'checkout-failed';
          const restored = await actions.restore(
            root,
            request.targetOid,
            request.message ?? `恢复版本 ${request.targetOid.slice(0, 8)}`,
            async () => {
              await assertRestoreProtectionCurrent(protection);
              current();
              if ((await git.resolveRef({ fs, dir: root, ref: 'HEAD' })) !== result.preOid)
                throw new Error('restore-Git-HEAD-changed');
              current();
              actions.assertNoActiveRun(root);
              result = { ...result, state: 'partial-or-unknown', effect: 'possible', phase };
              await record();
              // No await may separate these final live guards from checkout dispatch.
              current();
              actions.assertNoActiveRun(root);
              checkoutStarted = true;
            },
            () => {
              result.effect = 'confirmed';
            },
            () => {
              phase = 'commit';
              errorCode = 'commit-failed';
            },
          );
          result.resultOid = restored.oid;
        } catch (error) {
          failure = error;
          if (!result.native) {
            try {
              const committed = readNativeRestoreCheckpoint(owner!.projectPath, request.actionId);
              if (committed) {
                result.native = committed.locator;
                checkpointFailed = true;
              }
            } catch (readError) {
              checkpointFailed = true;
              failure ??= readError;
              errorCode = 'checkpoint-failed';
            }
          }
        }
        if (checkoutStarted) {
          phase = 'invalidation';
          atlasGate?.invalidateSessionRevision();
          try {
            const counts = await invalidateNativeRestoreState(owner!);
            result.invalidation = { state: 'completed', ...counts };
          } catch (error) {
            result.invalidation = { state: 'failed', errorCode: 'invalidation-failed' };
            if (failure === undefined) {
              failure = error;
              errorCode = 'invalidation-failed';
            }
          }
          phase = 'reconcile';
          try {
            result.reconcile = await actions.reconcile(owner!.projectPath);
            const unproved: string[] = [];
            // This is a completion check of actual live observations, never a manifest-driven
            // deletion producer. Only the existing observer may report absent-source facts.
            if (sourceManifest && !('error' in sourceManifest))
              for (const ref of sourceManifest.chapters) {
                const identity = { work: ref.work, domain: ref.domain, sourceId: ref.sourceId };
                const live = observeSourceLive(owner!.projectPath, identity),
                  last = latestSourceObservation(identity);
                if (live.ok) {
                  if (
                    !last ||
                    last.channel !== 'git-restore' ||
                    !last.present ||
                    nativeSourceHash(last.ref) !== nativeSourceHash(live.observation.ref)
                  )
                    unproved.push(`chapter:${ref.sourceId}: git-restore observation not proved`);
                } else if (live.errorKind === 'source-not-found') {
                  if (!last || last.channel !== 'git-restore' || last.present)
                    unproved.push(`chapter:${ref.sourceId}: anchored absence not proved`);
                } else unproved.push(`chapter:${ref.sourceId}: ${live.errorKind}`);
              }
            if (unproved.length)
              result.reconcile = {
                state: 'failed',
                errorCode: 'reconcile-failed',
                totalFailures:
                  (result.reconcile.totalFailures ?? result.reconcile.failures?.length ?? 0) +
                  unproved.length,
                failures: [...(result.reconcile.failures ?? []), ...unproved]
                  .slice(0, 64)
                  .map((value) => value.slice(0, 256)),
              };
            if (result.reconcile.state !== 'completed' && failure === undefined) {
              failure = new Error('restore-reconcile-incomplete');
              errorCode = 'reconcile-failed';
            }
          } catch (error) {
            result.reconcile = { state: 'failed', errorCode: 'reconcile-failed' };
            if (failure === undefined) {
              failure = error;
              errorCode = 'reconcile-failed';
            }
          }
        }
        if (failure) {
          result = {
            ...result,
            state: checkoutStarted
              ? 'partial-or-unknown'
              : result.native
                ? 'protection-failed'
                : 'refused-before-checkout',
            phase,
            effect: checkoutStarted ? result.effect : 'none',
            error: { code: errorCode, detail: detail(failure) },
          };
        } else {
          phase = 'complete';
          result = { ...result, state: 'restored', phase, effect: 'confirmed' };
        }
        try {
          await record(false);
        } catch (error) {
          checkpointFailed = true;
          result = {
            ...result,
            state: checkoutStarted ? 'partial-or-unknown' : 'protection-failed',
            error: { code: 'checkpoint-failed', detail: detail(error) },
          };
        }
        try {
          await releaseProved();
        } catch (error) {
          result = {
            ...result,
            state: checkoutStarted ? 'partial-or-unknown' : 'protection-failed',
            error: {
              code: 'unquiesced',
              detail:
                `${failure ? detail(failure) + '; ' : ''}Project admission remains held: ${detail(error)}`.slice(
                  0,
                  512,
                ),
            },
          };
          try {
            await record(false);
          } catch {
            checkpointFailed = true;
          }
        }
        if (result.state === 'restored' && !checkpointFailed && owner) {
          try {
            const derivedSummary = await reconcileDerivedIndexesAfterGitTransition(
              owner.projectPath,
              owner.work.registryId,
              {
                previousChapterHashes: preCheckoutChapterHashes,
              },
            );
            if (derivedSummary.warnings.length > 0) {
              const warningText = derivedSummary.warnings.join('; ').slice(0, 512);
              getLogger().warn(
                { projectPath: owner.projectPath, warning: warningText },
                'post-restore derived index reconciliation warning',
              );
              (
                result as GitRestoreResult & { derivedReconcileWarning?: string }
              ).derivedReconcileWarning = warningText;
            }
          } catch (reindexErr) {
            const warningText = detail(reindexErr);
            getLogger().warn(
              { projectPath: owner.projectPath, err: warningText },
              'post-restore derived index reconciliation warning',
            );
            (
              result as GitRestoreResult & { derivedReconcileWarning?: string }
            ).derivedReconcileWarning = warningText;
          }
        }
        return gitRestoreResultSchema.parse(result);
      });
    } catch (error) {
      failure = error;
      result = {
        ...result,
        state: checkoutStarted
          ? 'partial-or-unknown'
          : result.native
            ? 'protection-failed'
            : 'refused-before-checkout',
        phase,
        effect: checkoutStarted ? result.effect : 'none',
        error: { code: errorCode, detail: detail(error) },
      };
      if (owner && !result.native) {
        try {
          const committed = readNativeRestoreCheckpoint(owner.projectPath, request.actionId);
          if (committed) {
            result.native = committed.locator;
            checkpointFailed = true;
          }
        } catch (readError) {
          checkpointFailed = true;
          result.error = { code: 'checkpoint-failed', detail: detail(readError) };
        }
      }
      if (owner) {
        try {
          await releaseProved();
        } catch (releaseError) {
          result.error = {
            code: 'unquiesced',
            detail: `${detail(error)}; maintenance remains held: ${detail(releaseError)}`.slice(
              0,
              512,
            ),
          };
        }
      } else {
        atlasGate?.release();
      }
      return gitRestoreResultSchema.parse(result);
    }
  };
}

export interface DerivedReconcileAfterGitSummary {
  removedWorldSlices: number;
  removedWorldPatches: number;
  removedWorldGenerations: number;
  removedChapterSummaries: number;
  removedMentions: number;
  removedChunkEntries: number;
  rolledBackCustomDeltas: number;
  clearedWorldCheckpoints: number;
  staledChapterIds: string[];
  staledChapterSummaries: number;
  staledMentions: number;
  warnings: string[];
  atlas?: AtlasGitTransitionReconcileSummary;
}

/**
 * Captures SHA-256 hashes of all existing `chapters/*.md` files prior to a Git checkout /
 * branch switch so post-transition reconciliation can detect surviving chapters whose prose
 * changed (and cascade staleness to all subsequent chapters).
 */
export function captureChapterFileHashSnapshot(projectPath: string): Map<string, string> {
  const hashes = new Map<string, string>();
  const chaptersDir = path.join(path.resolve(projectPath), 'chapters');
  if (!fs.existsSync(chaptersDir)) return hashes;
  try {
    for (const entry of fs.readdirSync(chaptersDir, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
      const chapterId = entry.name.replace(/\.md$/i, '');
      const bytes = fs.readFileSync(path.join(chaptersDir, entry.name));
      hashes.set(chapterId, createHash('sha256').update(bytes).digest('hex'));
    }
  } catch {
    // Best-effort snapshot; unreadable dir yields empty map.
  }
  return hashes;
}

function hasSqliteTable(db: ReturnType<typeof getDb>, tableName: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=? LIMIT 1").get(tableName),
  );
}

export interface CustomWorldTableDeltaRollbackRow {
  id: string;
  table_id: string;
  row_id: string;
  op_json?: string | null;
  before_json: string | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Roll back one `closure_world_custom_delta` entry inside an active SQLite transaction.
 *
 * `worldCustomTablesRepository.mutateCustomWorldTable` persists `before_json` as
 * `JSON.stringify(result.previousRows)` — an array of `{ rowKey, values }` objects representing
 * the entire table snapshot prior to the mutation (while `closure_world_custom_row.data_json`
 * stores a single row's `values` JSON record). This helper restores row-by-row from `previousRows`,
 * removes rows inserted by the rolled-back delta, restores `beforeDef` if recorded in `op_json`,
 * and keeps backward compatibility with legacy single-row object or `null` `before_json` fixtures.
 */
export function rollbackCustomWorldTableDeltaInTx(
  db: ReturnType<typeof getDb>,
  projectId: string,
  delta: CustomWorldTableDeltaRollbackRow,
  nowIso: string,
): number {
  const tableId = String(delta.table_id);
  const rowId = String(delta.row_id);
  const hasTableCatalog = hasSqliteTable(db, 'closure_world_custom_table');
  const tableStillExists =
    !hasTableCatalog ||
    Boolean(
      db
        .prepare('SELECT 1 FROM closure_world_custom_table WHERE project_id = ? AND table_id = ?')
        .get(projectId, tableId),
    );

  if (tableStillExists) {
    if (hasTableCatalog && typeof delta.op_json === 'string' && delta.op_json.trim().length > 0) {
      try {
        const parsedOp = JSON.parse(delta.op_json) as unknown;
        if (isPlainRecord(parsedOp) && isPlainRecord(parsedOp.beforeDef)) {
          const validDef = customWorldTableDefSchema.safeParse(parsedOp.beforeDef);
          if (validDef.success) {
            db.prepare(
              `UPDATE closure_world_custom_table
               SET schema_json = ?, updated_at = ?
               WHERE project_id = ? AND table_id = ?`,
            ).run(JSON.stringify(validDef.data), nowIso, projectId, tableId);
          }
        }
      } catch {
        // Ignore unparseable op_json metadata; row rollback proceeds independently.
      }
    }

    const delRowStmt = db.prepare(
      'DELETE FROM closure_world_custom_row WHERE project_id = ? AND table_id = ? AND row_id = ?',
    );
    const delAllTableRowsStmt = db.prepare(
      'DELETE FROM closure_world_custom_row WHERE project_id = ? AND table_id = ?',
    );
    const upsertRowStmt = db.prepare(
      `INSERT INTO closure_world_custom_row (project_id, table_id, row_id, data_json, sort_order, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id, table_id, row_id) DO UPDATE SET
         data_json = excluded.data_json,
         sort_order = excluded.sort_order,
         updated_at = excluded.updated_at`,
    );

    const rawBefore = typeof delta.before_json === 'string' ? delta.before_json.trim() : '';
    if (!rawBefore || rawBefore === 'null') {
      if (rowId === '*') {
        delAllTableRowsStmt.run(projectId, tableId);
      } else {
        delRowStmt.run(projectId, tableId, rowId);
      }
    } else {
      let parsedBefore: unknown;
      let parseOk = true;
      try {
        parsedBefore = JSON.parse(rawBefore);
      } catch (err) {
        parseOk = false;
        getLogger().warn(
          { projectId, tableId, deltaId: delta.id, err: detail(err) },
          'rollbackCustomWorldTableDeltaInTx: invalid before_json skipped to protect row data_json',
        );
      }

      if (parseOk) {
        if (Array.isArray(parsedBefore)) {
          const validRows: Array<{ rowKey: string; values: Record<string, unknown> }> = [];
          for (const entry of parsedBefore) {
            if (
              isPlainRecord(entry) &&
              typeof entry.rowKey === 'string' &&
              entry.rowKey.trim().length > 0 &&
              isPlainRecord(entry.values)
            ) {
              validRows.push({ rowKey: entry.rowKey, values: entry.values });
            }
          }
          // Only overwrite table rows if snapshot was legitimately empty or contained valid rows.
          if (parsedBefore.length === 0 || validRows.length > 0) {
            const existingOrderRows = db
              .prepare(
                `SELECT row_id, sort_order
                 FROM closure_world_custom_row
                 WHERE project_id = ? AND table_id = ?`,
              )
              .all(projectId, tableId) as Array<{ row_id: string; sort_order: number }>;
            const orderMap = new Map<string, number>();
            let nextSortOrder = 0;
            for (const existing of existingOrderRows) {
              orderMap.set(existing.row_id, existing.sort_order);
              if (existing.sort_order >= nextSortOrder) {
                nextSortOrder = existing.sort_order + 1;
              }
            }
            const keepKeys = new Set<string>();
            for (const row of validRows) {
              keepKeys.add(row.rowKey);
              const sortOrder = orderMap.get(row.rowKey) ?? nextSortOrder++;
              upsertRowStmt.run(
                projectId,
                tableId,
                row.rowKey,
                JSON.stringify(row.values),
                sortOrder,
                nowIso,
              );
            }
            for (const existing of existingOrderRows) {
              if (!keepKeys.has(existing.row_id)) {
                delRowStmt.run(projectId, tableId, existing.row_id);
              }
            }
          } else {
            getLogger().warn(
              { projectId, tableId, deltaId: delta.id },
              'rollbackCustomWorldTableDeltaInTx: array before_json contained no valid {rowKey, values} entries',
            );
          }
        } else if (isPlainRecord(parsedBefore)) {
          const keys = Object.keys(parsedBefore);
          const isSingleRowEnvelope =
            typeof parsedBefore.rowKey === 'string' &&
            parsedBefore.rowKey.trim().length > 0 &&
            isPlainRecord(parsedBefore.values) &&
            keys.every((k) => k === 'rowKey' || k === 'values');
          const targetRowId = isSingleRowEnvelope ? (parsedBefore.rowKey as string) : rowId;
          const targetValues = isSingleRowEnvelope
            ? (parsedBefore.values as Record<string, unknown>)
            : parsedBefore;
          if (targetRowId && targetRowId !== '*') {
            const existing = db
              .prepare(
                `SELECT sort_order FROM closure_world_custom_row
                 WHERE project_id = ? AND table_id = ? AND row_id = ?`,
              )
              .get(projectId, tableId, targetRowId) as { sort_order: number } | undefined;
            upsertRowStmt.run(
              projectId,
              tableId,
              targetRowId,
              JSON.stringify(targetValues),
              existing?.sort_order ?? 0,
              nowIso,
            );
          }
        } else {
          getLogger().warn(
            { projectId, tableId, deltaId: delta.id },
            'rollbackCustomWorldTableDeltaInTx: unsupported primitive before_json skipped',
          );
        }
      }
    }
  }

  return db
    .prepare('DELETE FROM closure_world_custom_delta WHERE project_id = ? AND id = ?')
    .run(projectId, delta.id).changes;
}

function collectLiveEpisodeIdsFromDiskAndSqlite(
  root: string,
  projectId: string,
  seedSurvivingEpisodeIds?: ReadonlySet<string>,
): Set<string> {
  const live = new Set<string>(seedSurvivingEpisodeIds ?? []);
  if (!seedSurvivingEpisodeIds) {
    const doc = loadProject(root);
    if (doc) {
      const outlines = doc.episode_outlines ?? [];
      for (const ch of doc.novel?.chapters ?? []) {
        const hasSections = Array.isArray(ch.sections) && ch.sections.length > 0;
        const hasWords = typeof ch.word_count === 'number' && ch.word_count > 0;
        if (!hasSections && !hasWords) continue;
        live.add(ch.id);
        if (Array.isArray(ch.episodeRefs) && ch.episodeRefs.length > 0) {
          for (const epRef of ch.episodeRefs) live.add(epRef);
        } else {
          const matchedEp = outlines.find((ep) => ep.index === ch.sort_order);
          if (matchedEp) live.add(matchedEp.id);
        }
      }
    }
    try {
      const chaptersDir = path.join(root, 'chapters');
      if (fs.existsSync(chaptersDir)) {
        for (const entry of fs.readdirSync(chaptersDir, { withFileTypes: true })) {
          if (entry.isFile() && /\.md$/i.test(entry.name)) {
            live.add(entry.name.replace(/\.md$/i, ''));
          }
        }
      }
    } catch {
      // Ignore unreadable chapters dir.
    }
  }

  if (projectId) {
    try {
      const db = getDb();
      const queries: Array<{ table: string; sql: string }> = [
        {
          table: 'closure_chapter_summary',
          sql: 'SELECT DISTINCT episode_id AS ep FROM closure_chapter_summary WHERE project_id = ? AND episode_id IS NOT NULL',
        },
        {
          table: 'closure_world_slice',
          sql: 'SELECT DISTINCT episode_id AS ep FROM closure_world_slice WHERE project_id = ? AND episode_id IS NOT NULL',
        },
        {
          table: 'closure_world_generation',
          sql: 'SELECT DISTINCT episode_id AS ep FROM closure_world_generation WHERE project_id = ? AND episode_id IS NOT NULL',
        },
        {
          table: 'closure_mention',
          sql: 'SELECT DISTINCT episode_id AS ep FROM closure_mention WHERE project_id = ? AND episode_id IS NOT NULL',
        },
      ];
      for (const q of queries) {
        if (!hasSqliteTable(db, q.table)) continue;
        const rows = db.prepare(q.sql).all(projectId) as Array<{ ep: string | null }>;
        for (const row of rows) {
          if (typeof row.ep === 'string' && row.ep.length > 0) {
            live.add(row.ep);
          }
        }
      }
    } catch {
      // Best-effort SQLite inspection; never fail post-git reconcile.
    }
  }

  return live;
}

/**
 * Wave 8B: Post-Git-restore / post-branch-switch Atlas reconciliation.
 *
 * - Validates `maps/atlas.json` integrity without mutating or overwriting the author's file.
 * - Cross-checks active `story_change` history entries against live episode IDs in SQLite / current branch;
 *   records dangling cross-branch references as non-destructive diagnostic warnings (NEVER silently alters hand-drawn map).
 * - Clears stale cross-branch sync conflict inbox items.
 * - Broadcasts `notifyUI({ type: 'file:changed', projectPath: root, path: 'maps/atlas.json', paths: ['maps/atlas.json'] })`.
 */
export async function reconcileAtlasAfterGitTransition(
  projectPath: string,
  projectId: string,
  options?: { survivingEpisodeIds?: ReadonlySet<string>; bumpSessionEpoch?: boolean },
): Promise<AtlasGitTransitionReconcileSummary> {
  const root = path.resolve(projectPath);
  const sessionEpoch = options?.bumpSessionEpoch
    ? bumpAtlasSessionRevisionEpoch(root, 'reconcile')
    : getAtlasSessionRevisionEpoch(root);

  const validationDiagnostics: string[] = [];
  const danglingStoryChanges: AtlasDanglingStoryChangeDiagnostic[] = [];
  let present = false;
  let valid = true;
  let revision: number | null = null;
  let clearedStaleSyncConflicts = 0;
  let notifiedUi = false;

  const atlasPath = path.join(root, 'maps', 'atlas.json');
  if (fs.existsSync(atlasPath)) {
    present = true;
    try {
      const raw = fs.readFileSync(atlasPath, 'utf8');
      const parsed = readAtlasDocument(raw, projectId || undefined);
      if (parsed.status !== 'ok') {
        valid = false;
        validationDiagnostics.push(`atlas-document:${parsed.status}`);
        for (const diag of parsed.diagnostics) {
          validationDiagnostics.push(`${diag.code}: ${diag.message}`);
        }
        getLogger().warn(
          {
            projectPath: root,
            projectId,
            status: parsed.status,
            diagnostics: validationDiagnostics,
          },
          'reconcileAtlasAfterGitTransition: maps/atlas.json failed integrity check (preserved untouched)',
        );
      } else {
        const ws = parsed.workspace;
        revision = ws.revision;
        const schemaDiags = validateAtlasWorkspace(ws);
        if (schemaDiags.length > 0) {
          valid = false;
          for (const d of schemaDiags) {
            validationDiagnostics.push(`${d.code}: ${d.message}`);
          }
          getLogger().warn(
            { projectPath: root, projectId, diagnostics: validationDiagnostics },
            'reconcileAtlasAfterGitTransition: atlas workspace validation warning (preserved untouched)',
          );
        } else {
          const liveEpisodeIds = collectLiveEpisodeIdsFromDiskAndSqlite(
            root,
            projectId,
            options?.survivingEpisodeIds,
          );
          const latestByRoot = new Map<string, HistoryEntry>();
          for (const h of ws.history) {
            const rootOp = h.undoOf ?? h.redoOf ?? h.operationId;
            latestByRoot.set(rootOp, h);
          }
          for (const entry of ws.history) {
            if (entry.intent !== 'story_change' || entry.undoOf !== undefined) continue;
            const rootOp = entry.redoOf ?? entry.operationId;
            if (latestByRoot.get(rootOp)?.operationId !== entry.operationId) continue;
            const referencedIds = extractAtlasHistoryEpisodeIds(entry);
            if (referencedIds.length === 0) continue;
            const isAlive = referencedIds.some((id) => liveEpisodeIds.has(id));
            if (!isAlive) {
              danglingStoryChanges.push({
                operationId: entry.operationId,
                historyId: entry.historyId,
                revision: entry.revision,
                episodeId: referencedIds[0]!,
                code: 'atlas-story-change-dangling-episode',
                message: `地图剧情演变 "${entry.operationId}" 引用了当前分支不存在的集纲/章节 "${referencedIds[0]}"，已保留原底图未篡改，可按需选择性撤销。`,
                suggestedAction: 'undo_story_change',
              });
            }
          }
          if (danglingStoryChanges.length > 0) {
            getLogger().warn(
              {
                projectPath: root,
                projectId,
                danglingCount: danglingStoryChanges.length,
                operationIds: danglingStoryChanges.map((d) => d.operationId),
              },
              'reconcileAtlasAfterGitTransition: detected cross-branch dangling story_change references (non-destructive warning)',
            );
          }
        }
      }
    } catch (err) {
      valid = false;
      validationDiagnostics.push(`atlas-read-error: ${detail(err)}`);
      getLogger().warn(
        { projectPath: root, projectId, err: detail(err) },
        'reconcileAtlasAfterGitTransition: unable to read maps/atlas.json',
      );
    }
  }

  try {
    const cleared = await clearAtlasSyncConflicts(root, { onlyClosed: false });
    clearedStaleSyncConflicts = cleared.clearedCount;
  } catch (err) {
    getLogger().warn(
      { projectPath: root, projectId, err: detail(err) },
      'reconcileAtlasAfterGitTransition: stale sync conflict inbox cleanup skipped',
    );
  }

  try {
    notifyUI({
      type: 'file:changed',
      projectPath: root,
      path: 'maps/atlas.json',
      paths: ['maps/atlas.json'],
    });
    notifiedUi = true;
  } catch {
    // Best-effort UI broadcast.
  }

  const summary: AtlasGitTransitionReconcileSummary = {
    present,
    valid,
    revision,
    sessionEpoch,
    validationDiagnostics,
    danglingStoryChanges,
    clearedStaleSyncConflicts,
    notifiedUi,
  };
  lastAtlasTransitionSummaries.set(projectWriteKey(root), summary);
  return summary;
}

/**
 * Wave 7 M9: Deterministic post-restore / post-branch-switch SQLite derived alignment
 * + Stage 2B incremental reindex (`reindexAssetCards`, `reindexAllSettingMd`,
 * `rebuildChapterChunks`, `backfillProjectMaterials`).
 */
export async function reconcileDerivedIndexesAfterGitTransition(
  projectPath: string,
  projectId: string,
  options?: {
    runStage2BReindex?: boolean;
    previousChapterHashes?: ReadonlyMap<string, string>;
  },
): Promise<DerivedReconcileAfterGitSummary> {
  const root = path.resolve(projectPath);
  invalidateParsedProjectDocumentCache(root);
  const summary: DerivedReconcileAfterGitSummary = {
    removedWorldSlices: 0,
    removedWorldPatches: 0,
    removedWorldGenerations: 0,
    removedChapterSummaries: 0,
    removedMentions: 0,
    removedChunkEntries: 0,
    rolledBackCustomDeltas: 0,
    clearedWorldCheckpoints: 0,
    staledChapterIds: [],
    staledChapterSummaries: 0,
    staledMentions: 0,
    warnings: [],
  };
  try {
    invalidateProjectSqliteDerivedTables(root);
  } catch (err) {
    summary.warnings.push(`project-sqlite-reset: ${detail(err)}`);
    getLogger().warn(
      { projectPath: root, projectId, err: detail(err) },
      'reconcileDerivedIndexesAfterGitTransition project.sqlite reset warning',
    );
  }

  if (!projectId) return summary;

  const doc = loadProject(root);
  const survivingChapterIds = new Set<string>();
  const survivingEpisodeIds = new Set<string>();
  const chapterToEpisodeIds = new Map<string, string[]>();
  const episodeToChapterIds = new Map<string, string[]>();
  const registerChapterEpisodes = (chapterId: string, epIds: string[]) => {
    chapterToEpisodeIds.set(chapterId, epIds);
    for (const epId of epIds) {
      const list = episodeToChapterIds.get(epId) ?? [];
      if (!list.includes(chapterId)) list.push(chapterId);
      episodeToChapterIds.set(epId, list);
    }
  };

  if (doc) {
    const outlines = doc.episode_outlines ?? [];
    for (const ch of doc.novel?.chapters ?? []) {
      const hasSections = Array.isArray(ch.sections) && ch.sections.length > 0;
      const hasWords = typeof ch.word_count === 'number' && ch.word_count > 0;
      if (!hasSections && !hasWords) continue;
      survivingChapterIds.add(ch.id);
      const epIds: string[] = [ch.id];
      if (Array.isArray(ch.episodeRefs) && ch.episodeRefs.length > 0) {
        for (const epRef of ch.episodeRefs) {
          survivingEpisodeIds.add(epRef);
          if (!epIds.includes(epRef)) epIds.push(epRef);
        }
      } else {
        const matchedEp = outlines.find((ep) => ep.index === ch.sort_order);
        if (matchedEp) {
          survivingEpisodeIds.add(matchedEp.id);
          if (!epIds.includes(matchedEp.id)) epIds.push(matchedEp.id);
        }
      }
      registerChapterEpisodes(ch.id, epIds);
    }
  }

  const currentChapterHashes = captureChapterFileHashSnapshot(root);
  for (const chId of currentChapterHashes.keys()) {
    survivingChapterIds.add(chId);
    if (!chapterToEpisodeIds.has(chId)) {
      registerChapterEpisodes(chId, [chId]);
    }
  }

  for (const chId of survivingChapterIds) {
    survivingEpisodeIds.add(chId);
  }

  const orderedChapters = [...(doc?.novel?.chapters ?? [])]
    .filter((ch) => survivingChapterIds.has(ch.id))
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));

  // P0-01 / P1-1: Detect surviving chapters whose content hash changed across the Git
  // transition, as well as chapters deleted prior to surviving chapters, and cascade
  // staleness to those chapters AND all subsequent surviving chapters so prior derived
  // world slices/patches/summaries/mentions/checkpoints from "future timeline" edits
  // cannot resurface via `inspect_world` or `recall_story`.
  const staleChapterIdSet = new Set<string>();
  const staleEpisodeIdSet = new Set<string>();
  const deletedChapterIds = new Set<string>();
  if (options?.previousChapterHashes) {
    for (const [chId, newHash] of currentChapterHashes.entries()) {
      const prevHash = options.previousChapterHashes.get(chId);
      if (prevHash !== newHash) {
        staleChapterIdSet.add(chId);
      }
    }
    for (const prevChId of options.previousChapterHashes.keys()) {
      if (!currentChapterHashes.has(prevChId) && !survivingChapterIds.has(prevChId)) {
        deletedChapterIds.add(prevChId);
      }
    }
  }

  const parsePrefixedOrdinal = (raw: string): { prefix: string; num: number } | null => {
    const match = /^([a-z_-]+?)(\d+)$/i.exec(raw.trim());
    if (!match) return null;
    const num = Number.parseInt(match[2]!, 10);
    return Number.isSafeInteger(num) ? { prefix: match[1]!.toLowerCase(), num } : null;
  };

  let minDeletedSortOrder: number | undefined;
  let minDeletedEpIndex: number | undefined;
  const recordMin = (current: number | undefined, candidate: number): number =>
    current === undefined || candidate < current ? candidate : current;

  if (deletedChapterIds.size > 0) {
    for (const ch of doc?.novel?.chapters ?? []) {
      if (deletedChapterIds.has(ch.id) && typeof ch.sort_order === 'number') {
        minDeletedSortOrder = recordMin(minDeletedSortOrder, ch.sort_order);
      }
    }
    for (const ep of doc?.episode_outlines ?? []) {
      const epChapterId = (ep as { chapterId?: string }).chapterId;
      if (
        (deletedChapterIds.has(ep.id) || (epChapterId && deletedChapterIds.has(epChapterId))) &&
        typeof ep.index === 'number'
      ) {
        minDeletedEpIndex = recordMin(minDeletedEpIndex, ep.index);
      }
    }
    for (const delId of deletedChapterIds) {
      const parsedDel = parsePrefixedOrdinal(delId);
      if (!parsedDel) continue;
      for (const ch of orderedChapters) {
        const parsedSurv = parsePrefixedOrdinal(ch.id);
        if (
          parsedSurv &&
          parsedSurv.prefix === parsedDel.prefix &&
          parsedSurv.num > parsedDel.num
        ) {
          staleChapterIdSet.add(ch.id);
        }
      }
    }
  }

  const syncStaleSetsFromOrderedChapters = () => {
    const outlines = doc?.episode_outlines ?? [];
    for (const ch of orderedChapters) {
      if (minDeletedSortOrder !== undefined && (ch.sort_order ?? 0) > minDeletedSortOrder) {
        staleChapterIdSet.add(ch.id);
      }
      if (minDeletedEpIndex !== undefined) {
        const matchedEp = outlines.find(
          (ep) =>
            (Array.isArray(ch.episodeRefs) && ch.episodeRefs.includes(ep.id)) ||
            ep.index === ch.sort_order,
        );
        const effectiveIdx = typeof matchedEp?.index === 'number' ? matchedEp.index : ch.sort_order;
        if (typeof effectiveIdx === 'number' && effectiveIdx > minDeletedEpIndex) {
          staleChapterIdSet.add(ch.id);
        }
      }
    }
    for (const epId of [...staleEpisodeIdSet]) {
      for (const chId of episodeToChapterIds.get(epId) ?? []) {
        if (survivingChapterIds.has(chId)) {
          staleChapterIdSet.add(chId);
        }
      }
    }
    let earliestStaleIdx = -1;
    for (let idx = 0; idx < orderedChapters.length; idx += 1) {
      const ch = orderedChapters[idx]!;
      const epIds = chapterToEpisodeIds.get(ch.id) ?? [ch.id];
      if (staleChapterIdSet.has(ch.id) || epIds.some((epId) => staleEpisodeIdSet.has(epId))) {
        earliestStaleIdx = idx;
        break;
      }
    }
    if (earliestStaleIdx >= 0) {
      for (let idx = earliestStaleIdx; idx < orderedChapters.length; idx += 1) {
        staleChapterIdSet.add(orderedChapters[idx]!.id);
      }
    }
    for (const chId of staleChapterIdSet) {
      for (const epId of chapterToEpisodeIds.get(chId) ?? [chId]) {
        staleEpisodeIdSet.add(epId);
      }
    }
  };

  try {
    const db = getDb();
    const chJson = JSON.stringify([...survivingChapterIds]);
    const epJson = JSON.stringify([...survivingEpisodeIds]);

    db.transaction(() => {
      // Detect vanished earlier episodes/chapters from SQLite timeline tables BEFORE
      // deleting vanished rows so surviving chapters after a deleted chapter cascade stale.
      if (hasSqliteTable(db, 'closure_chapter_summary')) {
        const sumRows = db
          .prepare(
            `SELECT episode_id, episode_index, story_time_end
             FROM closure_chapter_summary
             WHERE project_id = ?`,
          )
          .all(projectId) as Array<{
          episode_id: string;
          episode_index: number | null;
          story_time_end: number | null;
        }>;
        let minVanishedEpIdx: number | undefined;
        let minVanishedStoryTime: number | undefined;
        for (const r of sumRows) {
          if (!survivingEpisodeIds.has(r.episode_id)) {
            if (typeof r.episode_index === 'number') {
              minVanishedEpIdx = recordMin(minVanishedEpIdx, r.episode_index);
              minDeletedEpIndex = recordMin(minDeletedEpIndex, r.episode_index);
            }
            if (typeof r.story_time_end === 'number') {
              minVanishedStoryTime = recordMin(minVanishedStoryTime, r.story_time_end);
            }
          }
        }
        if (minVanishedEpIdx !== undefined || minVanishedStoryTime !== undefined) {
          for (const r of sumRows) {
            if (!survivingEpisodeIds.has(r.episode_id)) continue;
            const afterByIdx =
              minVanishedEpIdx !== undefined &&
              typeof r.episode_index === 'number' &&
              r.episode_index > minVanishedEpIdx;
            const afterByTime =
              minVanishedStoryTime !== undefined &&
              typeof r.story_time_end === 'number' &&
              r.story_time_end > minVanishedStoryTime;
            if (afterByIdx || afterByTime) {
              staleEpisodeIdSet.add(r.episode_id);
            }
          }
        }
      }

      if (hasSqliteTable(db, 'closure_world_slice')) {
        const sliceRows = db
          .prepare(
            `SELECT episode_id, story_time
             FROM closure_world_slice
             WHERE project_id = ? AND episode_id IS NOT NULL`,
          )
          .all(projectId) as Array<{ episode_id: string; story_time: number }>;
        let minVanishedSliceTime: number | undefined;
        for (const r of sliceRows) {
          if (!survivingEpisodeIds.has(r.episode_id)) {
            minVanishedSliceTime = recordMin(minVanishedSliceTime, r.story_time);
          }
        }
        if (minVanishedSliceTime !== undefined) {
          for (const r of sliceRows) {
            if (survivingEpisodeIds.has(r.episode_id) && r.story_time > minVanishedSliceTime) {
              staleEpisodeIdSet.add(r.episode_id);
            }
          }
        }
      }

      if (hasSqliteTable(db, 'closure_world_custom_delta')) {
        const deltaRows = db
          .prepare(
            `SELECT chapter_id, episode_id, story_time
             FROM closure_world_custom_delta
             WHERE project_id = ?`,
          )
          .all(projectId) as Array<{
          chapter_id: string | null;
          episode_id: string | null;
          story_time: number;
        }>;
        let minVanishedDeltaTime: number | undefined;
        for (const r of deltaRows) {
          const vanishedCh = Boolean(r.chapter_id && !survivingChapterIds.has(r.chapter_id));
          const vanishedEp = Boolean(r.episode_id && !survivingEpisodeIds.has(r.episode_id));
          if (vanishedCh || vanishedEp) {
            minVanishedDeltaTime = recordMin(minVanishedDeltaTime, r.story_time);
          }
        }
        if (minVanishedDeltaTime !== undefined) {
          for (const r of deltaRows) {
            if (r.story_time <= minVanishedDeltaTime) continue;
            if (r.chapter_id && survivingChapterIds.has(r.chapter_id)) {
              staleChapterIdSet.add(r.chapter_id);
            }
            if (r.episode_id && survivingEpisodeIds.has(r.episode_id)) {
              staleEpisodeIdSet.add(r.episode_id);
            }
          }
        }
      }

      syncStaleSetsFromOrderedChapters();

      const staleEpJson = JSON.stringify([...staleEpisodeIdSet]);
      const freshChJson = JSON.stringify(
        [...survivingChapterIds].filter((chId) => !staleChapterIdSet.has(chId)),
      );
      const freshEpJson = JSON.stringify(
        [...survivingEpisodeIds].filter((epId) => !staleEpisodeIdSet.has(epId)),
      );

      if (hasSqliteTable(db, 'closure_sdk_nwm_generation')) {
        invalidateSdkNwmProject(db, projectId, Date.now());
      }

      // P0-01: Always clear world checkpoints unconditionally on Git transition so
      // checkpoints folded from rolled-back/branch-divergent future chapters cannot survive.
      if (hasSqliteTable(db, 'closure_world_checkpoint')) {
        summary.clearedWorldCheckpoints += db
          .prepare('DELETE FROM closure_world_checkpoint WHERE project_id = ?')
          .run(projectId).changes;
      }

      if (hasSqliteTable(db, 'closure_entry')) {
        const delChunks = db
          .prepare(
            `DELETE FROM closure_entry
             WHERE project_id = ?
               AND source_kind = 'chapter'
               AND chapter_id IS NOT NULL
               AND chapter_id NOT IN (SELECT value FROM json_each(?))`,
          )
          .run(projectId, chJson);
        summary.removedChunkEntries += delChunks.changes;

        const summaryRows = db
          .prepare(
            `SELECT entry_id FROM closure_entry
             WHERE project_id = ? AND source_kind = 'chapter_summary'`,
          )
          .all(projectId) as Array<{ entry_id: string }>;
        const prefix = `${projectId}:`;
        const suffix = '#summary';
        const delSummaryEntry = db.prepare('DELETE FROM closure_entry WHERE entry_id = ?');
        for (const row of summaryRows) {
          if (row.entry_id.startsWith(prefix) && row.entry_id.endsWith(suffix)) {
            const epId = row.entry_id.slice(prefix.length, -suffix.length);
            if (!survivingEpisodeIds.has(epId) || staleEpisodeIdSet.has(epId)) {
              summary.removedChunkEntries += delSummaryEntry.run(row.entry_id).changes;
            }
          }
        }
      }

      if (hasSqliteTable(db, 'closure_chapter_summary')) {
        summary.removedChapterSummaries += db
          .prepare(
            `DELETE FROM closure_chapter_summary
             WHERE project_id = ?
               AND episode_id NOT IN (SELECT value FROM json_each(?))`,
          )
          .run(projectId, epJson).changes;

        if (staleEpisodeIdSet.size > 0) {
          const staleRows = db
            .prepare(
              `SELECT episode_id, summary FROM closure_chapter_summary
               WHERE project_id = ?
                 AND episode_id IN (SELECT value FROM json_each(?))`,
            )
            .all(projectId, staleEpJson) as Array<{ episode_id: string; summary: string }>;
          const updateSummary = db.prepare(
            `UPDATE closure_chapter_summary
             SET summary = ?, updated_at = datetime('now')
             WHERE project_id = ? AND episode_id = ?`,
          );
          for (const row of staleRows) {
            try {
              const parsed = JSON.parse(row.summary) as Record<string, unknown>;
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const note = typeof parsed.degradedNote === 'string' ? parsed.degradedNote : '';
                if (!note.includes(MENTION_SYNOPSIS_STALE_NOTE)) {
                  parsed.degradedNote = note
                    ? `${note}；${MENTION_SYNOPSIS_STALE_NOTE}`
                    : MENTION_SYNOPSIS_STALE_NOTE;
                  summary.staledChapterSummaries += updateSummary.run(
                    JSON.stringify(parsed),
                    projectId,
                    row.episode_id,
                  ).changes;
                }
              }
            } catch {
              // Malformed legacy summary JSON — leave row readable for re-extraction.
            }
          }
        }
      }

      if (hasSqliteTable(db, 'closure_mention')) {
        summary.removedMentions += db
          .prepare(
            `DELETE FROM closure_mention
             WHERE project_id = ?
               AND episode_id NOT IN (SELECT value FROM json_each(?))`,
          )
          .run(projectId, epJson).changes;

        if (staleEpisodeIdSet.size > 0) {
          summary.staledMentions += db
            .prepare(
              `UPDATE closure_mention
               SET declared = 0, source = 'conservative', updated_at = datetime('now')
               WHERE project_id = ?
                 AND episode_id IN (SELECT value FROM json_each(?))`,
            )
            .run(projectId, staleEpJson).changes;
        }
      }

      if (hasSqliteTable(db, 'closure_mention_signals')) {
        db.prepare(
          `DELETE FROM closure_mention_signals
           WHERE project_id = ?
             AND episode_id NOT IN (SELECT value FROM json_each(?))`,
        ).run(projectId, freshEpJson);
      }

      if (hasSqliteTable(db, 'closure_feedback_ledger')) {
        db.prepare(
          `DELETE FROM closure_feedback_ledger
           WHERE project_id = ?
             AND episode_id NOT IN (SELECT value FROM json_each(?))`,
        ).run(projectId, freshEpJson);
      }

      if (hasSqliteTable(db, 'closure_world_generation')) {
        summary.removedWorldGenerations += db
          .prepare(
            `DELETE FROM closure_world_generation
             WHERE project_id = ?
               AND episode_id NOT IN (SELECT value FROM json_each(?))`,
          )
          .run(projectId, freshEpJson).changes;
      }

      if (hasSqliteTable(db, 'closure_world_slice') && hasSqliteTable(db, 'closure_world_patch')) {
        // Delete derived patches for slices belonging to vanished OR stale episodes while retaining manual amendments.
        const delPatches = db
          .prepare(
            `DELETE FROM closure_world_patch
             WHERE project_id = ?
               AND source = 'derived'
               AND slice_id IN (
                 SELECT id FROM closure_world_slice
                 WHERE project_id = ?
                   AND episode_id IS NOT NULL
                   AND episode_id NOT IN (SELECT value FROM json_each(?))
               )`,
          )
          .run(projectId, projectId, freshEpJson);
        summary.removedWorldPatches += delPatches.changes;

        const delSlices = db
          .prepare(
            `DELETE FROM closure_world_slice
             WHERE project_id = ?
               AND episode_id IS NOT NULL
               AND episode_id NOT IN (SELECT value FROM json_each(?))
               AND NOT EXISTS (
                 SELECT 1 FROM closure_world_patch p
                 WHERE p.project_id = closure_world_slice.project_id
                   AND p.slice_id = closure_world_slice.id
                   AND p.source = 'amendment'
               )`,
          )
          .run(projectId, freshEpJson);
        summary.removedWorldSlices += delSlices.changes;
      }

      if (
        hasSqliteTable(db, 'closure_world_custom_delta') &&
        hasSqliteTable(db, 'closure_world_custom_row')
      ) {
        const orphanOrStaleDeltas = db
          .prepare(
            `SELECT id, table_id, row_id, op_json, before_json
             FROM closure_world_custom_delta
             WHERE project_id = ?
               AND (
                 (chapter_id IS NOT NULL AND chapter_id NOT IN (SELECT value FROM json_each(?)))
                 OR (episode_id IS NOT NULL AND episode_id NOT IN (SELECT value FROM json_each(?)))
               )
             ORDER BY story_time DESC, rowid DESC`,
          )
          .all(projectId, freshChJson, freshEpJson) as CustomWorldTableDeltaRollbackRow[];
        if (orphanOrStaleDeltas.length > 0) {
          const nowIso = new Date().toISOString();
          for (const delta of orphanOrStaleDeltas) {
            summary.rolledBackCustomDeltas += rollbackCustomWorldTableDeltaInTx(
              db,
              projectId,
              delta,
              nowIso,
            );
          }
        }
      }
    })();
  } catch (err) {
    const errText = detail(err);
    summary.warnings.push(`sqlite-reconcile: ${errText}`);
    getLogger().warn(
      { projectPath: root, projectId, err: errText },
      'reconcileDerivedIndexesAfterGitTransition SQLite cleanup warning',
    );
  }
  syncStaleSetsFromOrderedChapters();
  summary.staledChapterIds = [...staleChapterIdSet];

  // 3A-3: Persist `derivationStale = true` in `project.sqlite:chapter_derivation_state`
  // (never dirtying Git-tracked `project.yaml`) for changed surviving chapters & forward cascade.
  if (staleChapterIdSet.size > 0 && !isShowcaseSandboxTarget(root)) {
    try {
      const { markChaptersDerivationStaleBatch } = await import('../db/chapterDerivationState');
      markChaptersDerivationStaleBatch(root, staleChapterIdSet, { reason: 'git-transition' });
      try {
        for (const chapterId of staleChapterIdSet) {
          notifyUI({ type: 'chapter:changed', projectPath: root, chapterId });
        }
      } catch {
        // Best-effort UI refresh in headless tests.
      }
    } catch (err) {
      const errText = detail(err);
      summary.warnings.push(`derivation-stale-persist: ${errText}`);
      getLogger().warn(
        { projectPath: root, err: errText },
        'reconcileDerivedIndexesAfterGitTransition derivationStale persist warning',
      );
    }
  }

  if (options?.runStage2BReindex !== false) {
    try {
      const { reindexAssetCards } = await import('../db/assetCardsIndexer');
      await reindexAssetCards(root);
    } catch (err) {
      const errText = detail(err);
      summary.warnings.push(`reindex-asset-cards: ${errText}`);
      getLogger().warn({ projectPath: root, err: errText }, 'post-git assetCards reindex skipped');
    }
    try {
      const { reindexAllSettingMd } = await import('../db/settingMdIndexer');
      await reindexAllSettingMd(root);
    } catch (err) {
      const errText = detail(err);
      summary.warnings.push(`reindex-setting-md: ${errText}`);
      getLogger().warn({ projectPath: root, err: errText }, 'post-git settingMd reindex skipped');
    }
    try {
      const { rebuildChapterChunks } = await import('../db/chapterChunkIndexer');
      await rebuildChapterChunks(projectId, root);
    } catch (err) {
      const errText = detail(err);
      summary.warnings.push(`reindex-chapter-chunks: ${errText}`);
      getLogger().warn(
        { projectPath: root, err: errText },
        'post-git chapterChunk reindex skipped',
      );
    }
    try {
      const { backfillProjectMaterials } = await import('../db/materialIndexer');
      await backfillProjectMaterials(root);
    } catch (err) {
      const errText = detail(err);
      summary.warnings.push(`reindex-materials: ${errText}`);
      getLogger().warn({ projectPath: root, err: errText }, 'post-git materials backfill skipped');
    }
  }

  summary.atlas = await reconcileAtlasAfterGitTransition(root, projectId, {
    survivingEpisodeIds,
  });

  return summary;
}

export interface GitBranchSwitchInput {
  projectPath: string;
  branchName: string;
  actionId?: string;
  createIfMissing?: boolean;
  ensureIfPrefix?: boolean;
  fromOid?: string;
}

export interface GitBranchSwitchResult {
  ok: boolean;
  projectPath: string;
  previousBranch: string;
  currentBranch: string;
  createdBranch: boolean;
  autoSavedPreOid?: string;
  headOid?: string;
  reconciled: boolean;
  derivedReconcileWarning?: string;
  error?: { code: string; detail: string };
}

export interface GitBranchSwitchActions {
  getRoot(projectPath: string): Promise<string>;
  normalizeBranchName(rawName: string, ensureIfPrefix?: boolean): string;
  currentBranch(projectPath: string): Promise<string>;
  listBranches(projectPath: string): Promise<string[]>;
  autoSaveDirtyWorktree(
    projectPath: string,
    currentBranchName: string,
  ): Promise<{ oid?: string; saved: boolean }>;
  switchOrCreateBranch(
    projectPath: string,
    targetBranch: string,
    options: { create: boolean; fromOid?: string },
  ): Promise<{ headOid: string; created: boolean }>;
  assertNoActiveRun(projectPath: string): void;
  reconcile(projectPath: string): Promise<GitRestoreResult['reconcile']>;
}

export type ExecuteGitBranchSwitch = (
  request: GitBranchSwitchInput,
  capture: CapturedNativeProjectAuthorization,
  actions: GitBranchSwitchActions,
) => Promise<GitBranchSwitchResult>;

function hasPiDurableStoreOnDisk(projectPath: string): boolean {
  for (const wsDir of [WORKSPACE_DIRECTORY_NAME, LEGACY_WORKSPACE_DIRECTORY_NAME]) {
    if (fs.existsSync(path.join(projectPath, wsDir, 'runtime', 'pi-durable.sqlite'))) {
      return true;
    }
  }
  return false;
}

/**
 * Wave 7 M9: Quiesced parallel narrative branch (`main` <-> `if/<slug>`) switch coordinator.
 * Drains all 8 project write lanes, auto-saves dirty worktree on the old branch so zero edits
 * are lost, switches/creates the target branch, and reconciles SQLite derived indexes.
 */
export function createGitBranchSwitchCoordinator(services: {
  sealResources(owner: NativeRestoreWriteOwner): void;
  sealAtlasForRestore?(owner: NativeRestoreWriteOwner): void;
}): ExecuteGitBranchSwitch {
  return async (request, capture, actions) => {
    const projectPath = path.resolve(capture.projectPath);
    let resolvedRoot = projectPath;
    let previousBranch = 'HEAD';
    let targetBranch = '';
    let owner: NativeRestoreWriteOwner | undefined;
    let atlasGate: ReturnType<typeof sealAtlasForGitTransition> | undefined;
    let autoSavedPreOid: string | undefined;
    let branchSwitched = false;
    let createdBranch = false;
    let headOid: string | undefined;
    let reconcileOk = false;
    let reconcileErrorDetail = '';
    const releaseOwnerWithLatch = async (): Promise<void> => {
      if (!owner) {
        atlasGate?.release();
        return;
      }
      const currentOwner = owner;
      owner = undefined;
      try {
        if (!currentOwner.finalizing) {
          await currentOwner.beginRelease();
        }
        await releaseNativeRestoreLatch(currentOwner);
        currentOwner.completeRelease();
      } finally {
        atlasGate?.release();
      }
    };
    try {
      capture.assertCurrent();
      actions.assertNoActiveRun(projectPath);
      const root = await actions.getRoot(projectPath);
      resolvedRoot = root;
      previousBranch = await actions.currentBranch(root);
      targetBranch = actions.normalizeBranchName(request.branchName, request.ensureIfPrefix);
      const branches = await actions.listBranches(root);
      const branchExists = branches.includes(targetBranch);
      if (!branchExists && !request.createIfMissing) {
        return {
          ok: false,
          projectPath: root,
          previousBranch,
          currentBranch: previousBranch,
          createdBranch: false,
          reconciled: false,
          error: { code: 'branch-not-found', detail: `未找到剧情分支「${targetBranch}」` },
        };
      }

      if (branchExists && targetBranch === previousBranch && !request.fromOid) {
        const currentHeadOid = await git.resolveRef({ fs, dir: root, ref: 'HEAD' });
        return {
          ok: true,
          projectPath: root,
          previousBranch,
          currentBranch: targetBranch,
          createdBranch: false,
          headOid: currentHeadOid,
          reconciled: true,
        };
      }

      const resolvedTargetOid = branchExists
        ? await git.resolveRef({ fs, dir: root, ref: targetBranch })
        : request.fromOid
          ? await git.expandOid({ fs, dir: root, oid: request.fromOid })
          : await git.resolveRef({ fs, dir: root, ref: 'HEAD' });

      const identity = resolveProjectWorkIdentity(root);
      if (!identity.ok) {
        return {
          ok: false,
          projectPath: root,
          previousBranch,
          currentBranch: previousBranch,
          createdBranch: false,
          reconciled: false,
          error: { code: 'identity-unavailable', detail: `restore-work-${identity.errorKind}` },
        };
      }

      const actionId = request.actionId?.trim() || `branch-switch-${randomUUID()}`;
      owner = createNativeRestoreWriteOwner(
        { projectPath: root, targetOid: resolvedTargetOid, actionId },
        capture,
        identity.identity,
      );
      sealProjectWritesForRestore(owner);
      atlasGate = sealAtlasForGitTransition(owner, 'git-branch-switch');
      services.sealAtlasForRestore?.(owner);
      services.sealResources(owner);
      sealLegacyDurableForRestore(owner);
      await owner.drain();
      try {
        await (await import('../db/derivedIndexBus')).cancelAndDrainProject(root);
      } catch {
        /* best-effort bus drain */
      }
      try {
        closeProjectSqliteDatabase(root);
      } catch {
        /* best-effort WAL checkpoint & close */
      }
      await drainAndCloseDeepInquiryForProject(root);
      capture.assertCurrent();
      owner.assertDrained();

      let switchFailure: unknown;
      let preSwitchChapterHashes: Map<string, string> | undefined;
      try {
        await withRestoreProjectLock(owner, async () => {
          actions.assertNoActiveRun(root);
          await qualifyRestoreFootprint(root, resolvedTargetOid, owner);
          const selected = await git.readBlob({
            fs,
            dir: root,
            oid: resolvedTargetOid,
            filepath: 'project.yaml',
          });
          const document = yaml.parse(new TextDecoder().decode(selected.blob)) as
            | { meta?: { id?: unknown } }
            | undefined;
          if (document?.meta?.id !== owner!.work.workId) {
            throw new Error('branch-switch-target-work-mismatch');
          }

          const savedDirty = await actions.autoSaveDirtyWorktree(root, previousBranch);
          if (savedDirty.saved && savedDirty.oid) {
            autoSavedPreOid = savedDirty.oid;
          }

          const effectiveFromOid = !branchExists
            ? request.fromOid
              ? resolvedTargetOid
              : (autoSavedPreOid ?? resolvedTargetOid)
            : undefined;

          preSwitchChapterHashes = captureChapterFileHashSnapshot(root);
          const switched = await actions.switchOrCreateBranch(root, targetBranch, {
            create: !branchExists,
            fromOid: effectiveFromOid,
          });
          branchSwitched = true;
          createdBranch = switched.created;
          headOid = switched.headOid;
          atlasGate?.invalidateSessionRevision();

          if (hasPiDurableStoreOnDisk(root)) {
            try {
              await invalidateNativeRestoreState(owner!);
            } catch (invErr) {
              getLogger().warn(
                { projectPath: root, err: detail(invErr) },
                'branch-switch pi-durable draft/grant invalidation skipped',
              );
            }
          }

          try {
            const rec = await actions.reconcile(root);
            reconcileOk = rec.state === 'completed';
            if (!reconcileOk) {
              const failHint = rec.failures?.length
                ? `：${rec.failures.slice(0, 3).join('; ')}`
                : '';
              reconcileErrorDetail = `支线已切换，部分来源对账未完成${failHint}`;
            }
          } catch (recErr) {
            reconcileOk = false;
            reconcileErrorDetail = `支线已切换，来源对账异常：${detail(recErr)}`;
            getLogger().warn(
              { projectPath: root, targetBranch, err: detail(recErr) },
              'branch-switch source reconcile threw after checkout',
            );
          }
        });
      } catch (err) {
        switchFailure = err;
      }

      try {
        await releaseOwnerWithLatch();
      } catch (releaseErr) {
        getLogger().warn(
          { projectPath: root, targetBranch, err: detail(releaseErr) },
          'branch-switch owner/latch release incomplete; project admission remains held',
        );
        const prefix =
          switchFailure !== undefined
            ? `${detail(switchFailure)}; `
            : reconcileErrorDetail
              ? `${reconcileErrorDetail}; `
              : '';
        return {
          ok: false,
          projectPath: root,
          previousBranch,
          currentBranch: branchSwitched ? targetBranch : previousBranch,
          createdBranch: branchSwitched ? createdBranch : false,
          ...(autoSavedPreOid ? { autoSavedPreOid } : {}),
          ...(branchSwitched && headOid ? { headOid } : {}),
          reconciled: branchSwitched && reconcileOk,
          error: {
            code: 'unquiesced',
            detail: `${prefix}Project admission remains held: ${detail(releaseErr)}`.slice(0, 512),
          },
        };
      }

      let derivedReconcileWarning: string | undefined;
      if (switchFailure !== undefined) {
        if (branchSwitched) {
          try {
            const derivedSummary = await reconcileDerivedIndexesAfterGitTransition(
              root,
              identity.identity.registryId,
              {
                previousChapterHashes: preSwitchChapterHashes,
              },
            );
            if (derivedSummary.warnings.length > 0) {
              derivedReconcileWarning = derivedSummary.warnings.join('; ').slice(0, 512);
            }
          } catch (derivedErr) {
            derivedReconcileWarning = detail(derivedErr);
            getLogger().warn(
              { projectPath: root, targetBranch, err: derivedReconcileWarning },
              'post-branch-switch derived index reconciliation warning',
            );
          }
        }
        return {
          ok: false,
          projectPath: root,
          previousBranch,
          currentBranch: branchSwitched ? targetBranch : previousBranch,
          createdBranch: branchSwitched ? createdBranch : false,
          ...(autoSavedPreOid ? { autoSavedPreOid } : {}),
          ...(branchSwitched && headOid ? { headOid } : {}),
          reconciled: false,
          ...(derivedReconcileWarning ? { derivedReconcileWarning } : {}),
          error: {
            code: branchSwitched ? 'partial-or-unknown' : 'branch-switch-failed',
            detail: detail(switchFailure),
          },
        };
      }

      try {
        const derivedSummary = await reconcileDerivedIndexesAfterGitTransition(
          root,
          identity.identity.registryId,
          {
            previousChapterHashes: preSwitchChapterHashes,
          },
        );
        if (derivedSummary.warnings.length > 0) {
          derivedReconcileWarning = derivedSummary.warnings.join('; ').slice(0, 512);
          getLogger().warn(
            { projectPath: root, targetBranch, warning: derivedReconcileWarning },
            'post-branch-switch derived index reconciliation warning',
          );
        }
      } catch (derivedErr) {
        derivedReconcileWarning = detail(derivedErr);
        getLogger().warn(
          { projectPath: root, targetBranch, err: derivedReconcileWarning },
          'post-branch-switch derived index reconciliation warning',
        );
      }

      return {
        ok: reconcileOk,
        projectPath: root,
        previousBranch,
        currentBranch: targetBranch,
        createdBranch,
        ...(autoSavedPreOid ? { autoSavedPreOid } : {}),
        ...(headOid ? { headOid } : {}),
        reconciled: reconcileOk,
        ...(derivedReconcileWarning ? { derivedReconcileWarning } : {}),
        ...(reconcileOk
          ? {}
          : {
              error: {
                code: 'reconcile-failed',
                detail: (reconcileErrorDetail || '支线已切换，部分来源对账未完成').slice(0, 512),
              },
            }),
      };
    } catch (error) {
      let releaseErr: unknown;
      if (owner) {
        try {
          await releaseOwnerWithLatch();
        } catch (err) {
          releaseErr = err;
          getLogger().warn(
            { projectPath: resolvedRoot, err: detail(err) },
            'branch-switch error path owner/latch release incomplete; project admission remains held',
          );
        }
      }
      const isUnquiesced = releaseErr !== undefined;
      return {
        ok: false,
        projectPath: resolvedRoot,
        previousBranch,
        currentBranch: branchSwitched ? targetBranch : previousBranch,
        createdBranch: branchSwitched ? createdBranch : false,
        ...(autoSavedPreOid ? { autoSavedPreOid } : {}),
        ...(branchSwitched && headOid ? { headOid } : {}),
        reconciled: false,
        error: {
          code: isUnquiesced
            ? 'unquiesced'
            : branchSwitched
              ? 'partial-or-unknown'
              : 'branch-switch-failed',
          detail: (isUnquiesced
            ? `${detail(error)}; Project admission remains held: ${detail(releaseErr)}`
            : detail(error)
          ).slice(0, 512),
        },
      };
    }
  };
}
