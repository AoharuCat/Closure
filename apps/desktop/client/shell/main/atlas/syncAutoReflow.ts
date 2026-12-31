/** Post-write 3-step Atlas Auto-Reflow backend (review -> backup -> formal landing/conflict inbox). */
import { existsSync, promises as fsPromises, readFileSync, readdirSync, statSync } from 'node:fs';
import {
  atomicWriteFileAsync,
  existsAsync,
  readTextOrNullAsync,
  statOrNullAsync,
} from '@closure/storage-engine/fs/asyncAtomicFs';
import path from 'node:path';
import {
  WORKSPACE_DIRECTORY_NAME,
  type AtlasStoryChangeDescriptor,
  type AtlasSyncReviewResult,
} from '@closure/shared-contracts';
import {
  applyAtlasCommand,
  cloneJson,
  isRecord,
  makeAtlasCommand,
  ownValue,
  readAtlasDocument,
  serializeAtlasDocument,
  type AtlasCommand,
  type AtlasWorkspace,
  type AuthorityRef,
  type CommandReceipt,
  type Diagnostic,
  type SpatialObject,
  type StoryPatch,
} from '@closure/shared-contracts/atlas';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  MAX_ATLAS_JSON_SNAPSHOT_BYTES,
  snapshotToLocalHistory,
} from '@closure/storage-engine/fs/localHistory';
import { registerSelfWrite } from '../fs/projectWatcher';
import {
  assertProjectRestoreAdmissionOpen,
  isProjectLockHeld,
  withProjectLock,
} from '@closure/storage-engine/fs/projectWriteLock';
import { resolveProjectWorkIdentity } from '../fs/sourceObserver';
import {
  assertAtlasSessionRevisionCurrent,
  assertAtlasWriteGateOpen,
  getAtlasSessionRevisionEpoch,
} from '@closure/creative-domains/atlas/writeGate';
import { createAtlasSafetyAnchorCheckpointViaPort } from '@closure/shell-core/core/checkpointPort';
import type { MilestoneCheckpointResult } from '../ipc/milestoneCheckpointService';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  resolveCanonMemoryPolicyForTarget,
  sanitizeValueForFactsOnlyCanon,
} from '../ipc/dualTrackShellHelpers';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { getLogger } from '@closure/shell-core/logger';
import { bootstrapAtlasWorkspace } from './agentActions';
import type { AtlasNativeDelivery } from './nativeActions';
import { atlasSyncAdditionDiagnostics, buildAtlasSyncStoryChangeCommand } from './syncReview';
import {
  recordAtlasSyncConflict,
  type AtlasSyncConflictItem,
  type AtlasSyncConflictReason,
  type RecordAtlasSyncConflictInput,
} from '@closure/creative-domains/atlas/syncConflictInbox';

export interface AtlasLocalHistorySnapshotResult {
  captured: boolean;
  snapshotPath?: string;
  skippedReason?: 'absent' | 'too-large' | 'error';
  error?: string;
}

export interface AtlasPreWriteSafetyBackupResult {
  localSnapshot: AtlasLocalHistorySnapshotResult;
  gitCheckpoint: MilestoneCheckpointResult;
}

/** Unthrottled pre-write snapshot of `maps/atlas.json` via `snapshotToLocalHistory` (best-effort). */
export function snapshotAtlasJsonToLocalHistory(
  projectPath: string,
): AtlasLocalHistorySnapshotResult {
  try {
    const root = path.resolve(projectPath);
    const atlasPath = path.join(root, 'maps', 'atlas.json');
    assertWithinProject(root, atlasPath);
    if (!existsSync(atlasPath)) return { captured: false, skippedReason: 'absent' };
    const stat = statSync(atlasPath);
    if (!stat.isFile() || stat.size > MAX_ATLAS_JSON_SNAPSHOT_BYTES)
      return { captured: false, skippedReason: 'too-large' };
    const destDir = path.join(root, WORKSPACE_DIRECTORY_NAME, 'history', 'maps', 'atlas.json');
    assertWithinProject(root, destDir);
    const beforeNames = new Set(existsSync(destDir) ? readdirSync(destDir) : []);
    snapshotToLocalHistory(root, atlasPath, undefined, {
      force: true,
      maxBytes: MAX_ATLAS_JSON_SNAPSHOT_BYTES,
    });
    const afterNames = existsSync(destDir) ? readdirSync(destDir).sort() : [];
    const addedName =
      afterNames.find((name) => !beforeNames.has(name)) ?? afterNames[afterNames.length - 1];
    if (!addedName)
      return {
        captured: false,
        skippedReason: 'error',
        error: 'localHistory snapshot file not created',
      };
    return { captured: true, snapshotPath: path.join(destDir, addedName) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    getLogger().warn(
      { projectPath, err: message },
      '[atlas-auto-reflow] localHistory snapshot failed (non-fatal)',
    );
    return { captured: false, skippedReason: 'error', error: message };
  }
}

/** Captures both a localHistory snapshot and a reentrant Git Atlas safety-anchor commit before mutation. */
export async function createAtlasPreWriteSafetyBackup(input: {
  projectPath: string;
  label?: string;
  anchorKey?: string;
  atlasRevision?: number;
  episodeId?: string;
  chapterId?: string;
  runId?: string;
}): Promise<AtlasPreWriteSafetyBackupResult> {
  const root = path.resolve(input.projectPath);
  const atlasPath = path.join(root, 'maps', 'atlas.json');
  const destDir = path.join(root, WORKSPACE_DIRECTORY_NAME, 'history', 'maps', 'atlas.json');
  let preSnapshotState: 'ready' | 'absent' | 'too-large' | 'error' = 'ready';
  let beforeNames = new Set<string>();
  try {
    assertWithinProject(root, atlasPath);
    assertWithinProject(root, destDir);
    const stat = await statOrNullAsync(atlasPath);
    if (!stat) preSnapshotState = 'absent';
    else if (!stat.isFile() || stat.size > MAX_ATLAS_JSON_SNAPSHOT_BYTES)
      preSnapshotState = 'too-large';
    else beforeNames = new Set(await fsPromises.readdir(destDir).catch(() => []));
  } catch {
    preSnapshotState = 'error';
  }

  const labelSuffix = input.chapterId ?? input.episodeId;
  const label =
    input.label?.trim() ||
    (labelSuffix ? `地图自动更新前安全存档（${labelSuffix}）` : '地图自动更新前安全存档');
  const gitCheckpoint = (await createAtlasSafetyAnchorCheckpointViaPort({
    projectPath: root,
    label,
    anchorKey: input.anchorKey,
    atlasRevision: input.atlasRevision,
    episodeId: input.episodeId,
    chapterId: input.chapterId,
    runId: input.runId,
  })) as MilestoneCheckpointResult;

  let localSnapshot: AtlasLocalHistorySnapshotResult;
  if (preSnapshotState === 'absent') localSnapshot = { captured: false, skippedReason: 'absent' };
  else if (preSnapshotState === 'too-large')
    localSnapshot = { captured: false, skippedReason: 'too-large' };
  else if (preSnapshotState === 'ready') {
    const afterNames = (await fsPromises.readdir(destDir).catch(() => [])).sort();
    const addedName = afterNames.find((name) => !beforeNames.has(name));
    localSnapshot = addedName
      ? { captured: true, snapshotPath: path.join(destDir, addedName) }
      : snapshotAtlasJsonToLocalHistory(root);
  } else localSnapshot = snapshotAtlasJsonToLocalHistory(root);
  return { localSnapshot, gitCheckpoint };
}

function collectLockedAncestors(workspace: AtlasWorkspace, startObjectId: string): string[] {
  const locked: string[] = [];
  const visited = new Set<string>();
  let currentId: string | undefined = startObjectId;
  while (currentId && !visited.has(currentId) && visited.size < 64) {
    visited.add(currentId);
    const obj: SpatialObject | undefined = ownValue(workspace.objects, currentId);
    if (!obj) break;
    if (obj.locks?.length) locked.push(obj.objectId);
    currentId = obj.parentObjectId;
  }
  return locked;
}

/**
 * Deterministically inspects whether an `AtlasCommand` collides with any `AuthorLock`
 * (on target objects/connections/ancestors) or a locked layer (`layer.locked === true`).
 */
export function inspectAtlasCommandAuthorLocks(
  workspace: AtlasWorkspace,
  command: AtlasCommand,
  locationObjectId?: string,
): string[] {
  const locked = new Set<string>();

  if (locationObjectId) {
    for (const id of collectLockedAncestors(workspace, locationObjectId)) {
      locked.add(id);
    }
  }

  for (const delta of command.deltas) {
    if (delta.collection === 'objects') {
      const existing = ownValue(workspace.objects, delta.id);
      if (existing?.locks?.length) locked.add(existing.objectId);
      const parentId =
        delta.op === 'put' &&
        'parentObjectId' in delta.value &&
        typeof delta.value.parentObjectId === 'string'
          ? delta.value.parentObjectId
          : existing?.parentObjectId;
      if (parentId) {
        for (const id of collectLockedAncestors(workspace, parentId)) locked.add(id);
      }
    } else if (delta.collection === 'connections') {
      const existing = ownValue(workspace.connections, delta.id);
      if (existing?.locks?.length) locked.add(existing.connectionId);
    } else if (delta.collection === 'layers') {
      const existing = ownValue(workspace.layers, delta.id);
      if (existing?.locked) locked.add(existing.layerId);
    } else if (delta.collection === 'features') {
      const existing = ownValue(workspace.features, delta.id);
      const existingLocks = (existing as { locks?: unknown } | undefined)?.locks;
      if (Array.isArray(existingLocks) && existingLocks.length > 0) {
        locked.add(existing!.featureId);
      }
      if (existing?.layerId) {
        const existingLayer = ownValue(workspace.layers, existing.layerId);
        if (existingLayer?.locked) locked.add(existingLayer.layerId);
      }
      if (existing?.objectId) {
        for (const id of collectLockedAncestors(workspace, existing.objectId)) locked.add(id);
      }
      if (delta.op === 'put') {
        const nextLayer = ownValue(workspace.layers, delta.value.layerId);
        if (nextLayer?.locked) locked.add(nextLayer.layerId);
        if (delta.value.objectId) {
          for (const id of collectLockedAncestors(workspace, delta.value.objectId)) locked.add(id);
        }
      }
    }
  }

  for (const patch of command.storyPatches ?? []) {
    if (patch.collection === 'objects') {
      const existing = ownValue(workspace.objects, patch.id);
      if (existing?.locks?.length) locked.add(existing.objectId);
      if (existing?.parentObjectId) {
        for (const id of collectLockedAncestors(workspace, existing.parentObjectId)) locked.add(id);
      }
    } else {
      const existing = ownValue(workspace.connections, patch.id);
      if (existing?.locks?.length) locked.add(existing.connectionId);
    }
  }

  return [...locked].sort();
}

function collectCommandTargetIds(command: AtlasCommand): string[] {
  const ids = new Set<string>();
  for (const delta of command.deltas) ids.add(delta.id);
  for (const patch of command.storyPatches ?? []) ids.add(patch.id);
  return [...ids].sort();
}

function sanitizeCommandForInbox(command: AtlasCommand): Record<string, unknown> {
  return {
    operationId: command.operationId,
    intent: command.intent,
    baseRevision: command.baseRevision,
    deltaCount: command.deltas.length,
    storyPatchCount: command.storyPatches?.length ?? 0,
    targetIds: collectCommandTargetIds(command),
  };
}

function runWithProjectLock<T>(projectPath: string, fn: () => T | Promise<T>): Promise<T> {
  const root = path.resolve(projectPath);
  return isProjectLockHeld(root) ? Promise.resolve(fn()) : withProjectLock(root, fn);
}

export interface AtlasPostWriteAutoReflowStoryChangeInput {
  operationId: string;
  baseRevision?: number;
  descriptors: AtlasStoryChangeDescriptor[];
  eventRef: AuthorityRef;
  qualificationRef: AuthorityRef;
  sourceScope?: AuthorityRef[];
}

export interface AtlasSyncLightweightReviewFinding {
  code: 'old-plot-conflict' | 'spatial-conflict' | 'source-ambiguity' | 'review-uncertain' | string;
  target?: { collection: 'objects' | 'connections' | 'features'; id: string };
  message: string;
  anchors?: Array<{
    chapterId: string;
    sourceSha256?: string;
    startByte: number;
    endByte: number;
    quoteSha256: string;
  }>;
}

export type AtlasSyncLightweightReviewResult =
  | { status: 'qualified-no-impact'; summary?: string }
  | { status: 'no-impact'; summary?: string }
  | {
      status: 'impact';
      summary?: string;
      findings: AtlasSyncLightweightReviewFinding[];
    }
  | {
      status: 'unknown';
      reason?: string;
      diagnostic: string;
    };

export type AtlasSyncAcceptedReviewResult =
  AtlasSyncReviewResult | AtlasSyncLightweightReviewResult;

export type AtlasPostWriteReviewInput =
  | AtlasSyncAcceptedReviewResult
  | ((context: {
      workspace: AtlasWorkspace;
      command: AtlasCommand;
    }) => Promise<AtlasSyncAcceptedReviewResult> | AtlasSyncAcceptedReviewResult)
  | ((context: { workspace: AtlasWorkspace; command: AtlasCommand }) => Promise<unknown> | unknown);

type NormalizedAtlasSyncReview =
  | { kind: 'no-impact' }
  | {
      kind: 'impact';
      reason: 'hard-plot-conflict' | 'spatial-conflict';
      summary: string;
      findings: NonNullable<RecordAtlasSyncConflictInput['findings']>;
    }
  | {
      kind: 'unknown';
      reason: string;
      diagnostic: string;
    };

function normalizeAtlasSyncReviewResult(raw: unknown): NormalizedAtlasSyncReview | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw) || typeof raw.status !== 'string') {
    return {
      kind: 'unknown',
      reason: 'raw-result-invalid',
      diagnostic: 'Semantic review returned a non-object or missing status.',
    };
  }
  if (raw.status === 'qualified-no-impact' || raw.status === 'no-impact') {
    if ('evidence' in raw && raw.evidence !== undefined) {
      const evidence = isRecord(raw.evidence) ? raw.evidence : undefined;
      const evidenceRaw = evidence && isRecord(evidence.raw) ? evidence.raw : undefined;
      if (
        !evidenceRaw ||
        evidenceRaw.verdict !== 'no-impact' ||
        (Array.isArray(evidenceRaw.findings) && evidenceRaw.findings.length > 0)
      ) {
        return {
          kind: 'unknown',
          reason: 'raw-result-invalid',
          diagnostic: 'Semantic review evidence contradicts no-impact status.',
        };
      }
    }
    return { kind: 'no-impact' };
  }
  if (raw.status === 'impact') {
    const evidenceRaw =
      isRecord(raw.evidence) && isRecord(raw.evidence.raw) ? raw.evidence.raw : undefined;
    const rawFindings = Array.isArray(evidenceRaw?.findings)
      ? evidenceRaw.findings
      : Array.isArray(raw.findings)
        ? raw.findings
        : [];
    const summaryText =
      typeof evidenceRaw?.summary === 'string' && evidenceRaw.summary.trim()
        ? evidenceRaw.summary.trim()
        : typeof raw.summary === 'string' && raw.summary.trim()
          ? raw.summary.trim()
          : '';
    const findings: NonNullable<RecordAtlasSyncConflictInput['findings']> = [];
    for (const item of rawFindings) {
      if (!isRecord(item)) continue;
      const code =
        typeof item.code === 'string' && item.code.trim().length > 0
          ? item.code.trim()
          : 'spatial-conflict';
      const message =
        typeof item.message === 'string' && item.message.trim().length > 0
          ? item.message.trim()
          : summaryText || '地图自动审核检出前后文冲突';
      const target =
        isRecord(item.target) &&
        (item.target.collection === 'objects' ||
          item.target.collection === 'connections' ||
          item.target.collection === 'features') &&
        typeof item.target.id === 'string' &&
        item.target.id.length > 0
          ? {
              collection: item.target.collection as 'objects' | 'connections' | 'features',
              id: item.target.id,
            }
          : undefined;
      let anchors: NonNullable<RecordAtlasSyncConflictInput['findings']>[number]['anchors'];
      if (Array.isArray(item.anchors)) {
        const parsedAnchors: NonNullable<typeof anchors> = [];
        for (const a of item.anchors.slice(0, 32)) {
          if (
            isRecord(a) &&
            typeof a.chapterId === 'string' &&
            a.chapterId.length > 0 &&
            typeof a.startByte === 'number' &&
            Number.isSafeInteger(a.startByte) &&
            a.startByte >= 0 &&
            typeof a.endByte === 'number' &&
            Number.isSafeInteger(a.endByte) &&
            a.endByte >= 0 &&
            typeof a.quoteSha256 === 'string' &&
            a.quoteSha256.length > 0
          ) {
            parsedAnchors.push({
              chapterId: a.chapterId,
              ...(typeof a.sourceSha256 === 'string' && a.sourceSha256.length > 0
                ? { sourceSha256: a.sourceSha256 }
                : {}),
              startByte: a.startByte,
              endByte: a.endByte,
              quoteSha256: a.quoteSha256,
            });
          }
        }
        if (parsedAnchors.length > 0 || evidenceRaw !== undefined) {
          anchors = parsedAnchors;
        }
      }
      findings.push({
        code,
        ...(target ? { target } : {}),
        message,
        ...(anchors !== undefined ? { anchors } : {}),
      });
    }
    const hasHardPlotConflict = findings.some((f) => f.code === 'old-plot-conflict');
    const reason: 'hard-plot-conflict' | 'spatial-conflict' = hasHardPlotConflict
      ? 'hard-plot-conflict'
      : 'spatial-conflict';
    return {
      kind: 'impact',
      reason,
      summary: summaryText || findings[0]?.message || '检出前后文硬矛盾',
      findings,
    };
  }
  if (raw.status === 'unknown') {
    const reason =
      typeof raw.reason === 'string' && raw.reason.trim().length > 0
        ? raw.reason.trim()
        : 'model-uncertain';
    const diagnostic =
      typeof raw.diagnostic === 'string' && raw.diagnostic.trim().length > 0
        ? raw.diagnostic.trim()
        : 'Semantic review returned unknown.';
    return { kind: 'unknown', reason, diagnostic };
  }
  return {
    kind: 'unknown',
    reason: 'raw-result-invalid',
    diagnostic: `Unrecognized semantic review status: ${raw.status}`,
  };
}

export interface AtlasPostWriteAutoReflowInput {
  projectPath: string;
  projectId: string;
  actorId: string;
  episodeId?: string;
  chapterId?: string;
  runId?: string;
  locationObjectId?: string;
  locationId?: string;
  summaryHint?: string;
  /** Either a pre-built `AtlasCommand` (`design_revision` or `story_change`) or `storyChange` descriptors. */
  command?: AtlasCommand;
  storyChange?: AtlasPostWriteAutoReflowStoryChangeInput;
  /**
   * Step 1 semantic & coherence audit result (full `AtlasSyncReviewResult` or compatible lightweight
   * `{ status: 'no-impact' | 'qualified-no-impact' | 'impact' | 'unknown' }`) or async runner.
   * Clean auto-landing requires no-impact review unless `allowStructuralOnlyWithoutSemanticReview: true`
   * is explicitly passed for controlled local tests/ops.
   */
  review?: AtlasPostWriteReviewInput;
  allowStructuralOnlyWithoutSemanticReview?: boolean;
  /** Optional native host landing callback (e.g. `nativeActions.ts` `executeSyncChange` / `execute`). */
  applyNative?: (command: AtlasCommand, workspace: AtlasWorkspace) => Promise<AtlasNativeDelivery>;
  /** Optional 0->1 cold-start bootstrap when `maps/atlas.json` does not yet exist. */
  bootstrapIfMissing?: boolean;
}

export type AtlasPostWriteAutoReflowResult =
  | {
      status: 'applied';
      applied: true;
      revision: number;
      receipt?: CommandReceipt;
      nativeDelivery?: AtlasNativeDelivery;
      backup: AtlasPreWriteSafetyBackupResult;
      reviewStatus: 'qualified-no-impact' | 'structural-only';
    }
  | {
      status: 'deferred-to-conflict-inbox';
      applied: false;
      reason: AtlasSyncConflictReason;
      reviewStatus?: AtlasSyncReviewResult['status'];
      conflictItem: AtlasSyncConflictItem;
    }
  | {
      status: 'skipped-no-atlas' | 'skipped-unsupported-candidate';
      applied: false;
      reason?: string;
    };

/** Runs post-write 3-step Atlas auto-reflow (review -> backup -> formal landing / conflict inbox). */
export async function runAtlasPostWriteAutoReflow(
  input: AtlasPostWriteAutoReflowInput,
): Promise<AtlasPostWriteAutoReflowResult> {
  const root = path.resolve(input.projectPath);
  const canonPolicy = resolveCanonMemoryPolicyForTarget(root, input.chapterId, input.episodeId);
  if (canonPolicy === 'isolated_if_branch')
    return {
      status: 'skipped-unsupported-candidate',
      applied: false,
      reason: 'canon-memory-policy: isolated_if_branch',
    };
  const atlasPath = path.join(root, 'maps', 'atlas.json');
  assertWithinProject(root, atlasPath);
  assertProjectRestoreAdmissionOpen(root);
  assertAtlasWriteGateOpen(root);
  const capturedEpoch = getAtlasSessionRevisionEpoch(root);

  if (!(await existsAsync(atlasPath))) {
    if (!input.bootstrapIfMissing) {
      return { status: 'skipped-no-atlas', applied: false, reason: 'maps/atlas.json absent' };
    }
    await bootstrapAtlasWorkspace({
      projectPath: root,
      projectId: input.projectId,
      actorId: input.actorId,
      actorKind: 'ai',
    });
  }

  const readWorkspaceAsync = async (): Promise<
    { ok: true; workspace: AtlasWorkspace } | { ok: false; status: string }
  > => {
    const raw = await readTextOrNullAsync(atlasPath);
    if (raw === null) return { ok: false, status: 'missing' };
    const parsed = readAtlasDocument(raw, input.projectId);
    return parsed.status !== 'ok'
      ? { ok: false, status: parsed.status }
      : { ok: true, workspace: parsed.workspace };
  };

  const initialRead = await readWorkspaceAsync();
  if (!initialRead.ok) {
    const conflictItem = await recordAtlasSyncConflict(root, {
      projectId: input.projectId,
      reason: 'preimage-or-validation-conflict',
      summary: `地图文件状态异常（${initialRead.status}），写后自动落图已转入异常冲突池。`,
      source: {
        episodeId: input.episodeId,
        chapterId: input.chapterId,
        runId: input.runId,
        locationObjectId: input.locationObjectId,
        locationId: input.locationId,
      },
      diagnostics: [
        {
          code: `atlas-document:${initialRead.status}`,
          message: 'Atlas document failed validation.',
        },
      ],
    });
    return {
      status: 'deferred-to-conflict-inbox',
      applied: false,
      reason: 'preimage-or-validation-conflict',
      conflictItem,
    };
  }
  const workspace = initialRead.workspace;

  // Build / validate command
  let command: AtlasCommand;
  if (input.command) {
    command = cloneJson(
      canonPolicy === 'facts_only_sanitized'
        ? sanitizeValueForFactsOnlyCanon(input.command)
        : input.command,
    );
  } else if (input.storyChange) {
    const safeStoryChange =
      canonPolicy === 'facts_only_sanitized'
        ? sanitizeValueForFactsOnlyCanon(input.storyChange)
        : input.storyChange;
    try {
      command = buildAtlasSyncStoryChangeCommand(workspace, {
        projectId: input.projectId,
        actorId: input.actorId,
        operationId: safeStoryChange.operationId,
        baseRevision: safeStoryChange.baseRevision ?? workspace.revision,
        descriptors: safeStoryChange.descriptors,
        eventRef: safeStoryChange.eventRef,
        qualificationRef: safeStoryChange.qualificationRef,
        sourceScope: input.storyChange.sourceScope,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const conflictItem = await recordAtlasSyncConflict(root, {
        projectId: input.projectId,
        reason: 'preimage-or-validation-conflict',
        summary: input.summaryHint
          ? `${input.summaryHint}（目标版本或前置条件不匹配，已转入异常冲突池）`
          : `写后地图剧情演变前置校验未通过：${msg}`,
        source: {
          episodeId: input.episodeId,
          chapterId: input.chapterId,
          runId: input.runId,
          operationId: input.storyChange.operationId,
          locationObjectId: input.locationObjectId,
          locationId: input.locationId,
          intent: 'story_change',
        },
        diagnostics: [{ code: 'atlas-sync:story-descriptor-invalid', message: msg }],
      });
      return {
        status: 'deferred-to-conflict-inbox',
        applied: false,
        reason: 'preimage-or-validation-conflict',
        conflictItem,
      };
    }
  } else {
    return {
      status: 'skipped-unsupported-candidate',
      applied: false,
      reason: 'missing command and storyChange',
    };
  }

  const intentForSource =
    command.intent === 'design_revision' || command.intent === 'story_change'
      ? command.intent
      : undefined;
  const targetIds = collectCommandTargetIds(command);
  const sourceMeta = {
    episodeId: input.episodeId,
    chapterId: input.chapterId,
    runId: input.runId,
    operationId: command.operationId,
    locationObjectId: input.locationObjectId,
    locationId: input.locationId,
    ...(intentForSource ? { intent: intentForSource } : {}),
  };

  // ── Step 1A: AuthorLock & structural coherence check ──
  const lockedTargetIds = inspectAtlasCommandAuthorLocks(
    workspace,
    command,
    input.locationObjectId,
  );
  const syncDiagnostics: Diagnostic[] = input.locationObjectId
    ? atlasSyncAdditionDiagnostics(workspace, command, input.locationObjectId)
    : [];
  const hasAuthorLockDiag = syncDiagnostics.some((d) => d.code.includes('author-lock'));

  if (lockedTargetIds.length > 0 || hasAuthorLockDiag) {
    const lockTargets = lockedTargetIds.length > 0 ? lockedTargetIds : targetIds;
    const conflictItem = await recordAtlasSyncConflict(root, {
      projectId: input.projectId,
      reason: 'author-lock',
      summary: input.summaryHint
        ? `${input.summaryHint}——命中作者手绘锁定（${lockTargets.join('、')}），已跳过自动落图并转入冲突池。`
        : `地图目标（${lockTargets.join('、')}）已由作者锁定，写后自动更新已跳过。`,
      source: sourceMeta,
      targetIds,
      lockedTargetIds: lockTargets,
      diagnostics:
        syncDiagnostics.length > 0
          ? syncDiagnostics.map((d) => ({ code: d.code, message: d.message }))
          : [
              {
                code: 'atlas-sync:author-lock',
                message: `Target locked by author: ${lockTargets.join(', ')}`,
              },
            ],
      proposedCommand: sanitizeCommandForInbox(command),
    });
    return {
      status: 'deferred-to-conflict-inbox',
      applied: false,
      reason: 'author-lock',
      conflictItem,
    };
  }

  const dryRun = applyAtlasCommand(workspace, command, {
    check: (w, c) =>
      input.locationObjectId ? atlasSyncAdditionDiagnostics(w, c, input.locationObjectId) : [],
  });
  if (dryRun.receipt.status !== 'applied') {
    const diagnostics =
      dryRun.receipt.diagnostics.length > 0
        ? dryRun.receipt.diagnostics
        : syncDiagnostics.length > 0
          ? syncDiagnostics
          : [
              {
                code: `atlas-core:${dryRun.receipt.status}`,
                message: `Atlas command dry-run returned ${dryRun.receipt.status}.`,
              },
            ];
    const conflictItem = await recordAtlasSyncConflict(root, {
      projectId: input.projectId,
      reason: 'preimage-or-validation-conflict',
      summary: input.summaryHint
        ? `${input.summaryHint}——地图结构预检未通过（${dryRun.receipt.status}），已转入冲突池。`
        : `地图写后同步结构预检未通过（${dryRun.receipt.status}）：${diagnostics[0]?.message ?? ''}`,
      source: sourceMeta,
      targetIds,
      diagnostics: diagnostics.map((d) => ({ code: d.code, message: d.message })),
      proposedCommand: sanitizeCommandForInbox(command),
    });
    return {
      status: 'deferred-to-conflict-inbox',
      applied: false,
      reason: 'preimage-or-validation-conflict',
      conflictItem,
    };
  }

  // ── Step 1B: `atlas_sync_review` semantic & full-book coherence audit (strictly fail-closed) ──
  let rawReviewResult: unknown;
  if (typeof input.review === 'function') {
    try {
      rawReviewResult = await input.review({ workspace, command });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      rawReviewResult = { status: 'unknown', reason: 'model-uncertain', diagnostic: msg };
    }
  } else {
    rawReviewResult = input.review;
  }

  const normalizedReview = normalizeAtlasSyncReviewResult(rawReviewResult);

  if (!normalizedReview && !input.allowStructuralOnlyWithoutSemanticReview) {
    const conflictItem = await recordAtlasSyncConflict(root, {
      projectId: input.projectId,
      reason: 'review-uncertain',
      summary: input.summaryHint
        ? `${input.summaryHint}——缺少 atlas_sync_review 语义连贯性审核结论，已保守挂入冲突池。`
        : '写后自动同步缺少语义连贯性审核结论，已保守挂入异常冲突池。',
      source: sourceMeta,
      targetIds,
      diagnostics: [
        {
          code: 'atlas-sync:review-required',
          message: 'atlas_sync_review result is required before auto-landing.',
        },
      ],
      proposedCommand: sanitizeCommandForInbox(command),
    });
    return {
      status: 'deferred-to-conflict-inbox',
      applied: false,
      reason: 'review-uncertain',
      conflictItem,
    };
  }

  if (normalizedReview && normalizedReview.kind === 'impact') {
    const { reason, findings, summary: reviewSummary } = normalizedReview;
    const firstMsg = findings[0]?.message ?? reviewSummary;
    const conflictItem = await recordAtlasSyncConflict(root, {
      projectId: input.projectId,
      reason,
      summary: input.summaryHint
        ? `${input.summaryHint}——与前文存在硬矛盾：${firstMsg}`
        : `地图自动审核检出前后文硬矛盾：${firstMsg}`,
      source: sourceMeta,
      targetIds,
      findings,
      diagnostics: [{ code: `atlas-sync-review:${reason}`, message: reviewSummary || firstMsg }],
      proposedCommand: sanitizeCommandForInbox(command),
    });
    return {
      status: 'deferred-to-conflict-inbox',
      applied: false,
      reason,
      reviewStatus: 'impact',
      conflictItem,
    };
  }

  if (normalizedReview && normalizedReview.kind === 'unknown') {
    const conflictItem = await recordAtlasSyncConflict(root, {
      projectId: input.projectId,
      reason: 'review-uncertain',
      summary: input.summaryHint
        ? `${input.summaryHint}——语义审核未决（${normalizedReview.reason}），已挂入异常冲突池。`
        : `地图语义审核未决（${normalizedReview.reason}）：${normalizedReview.diagnostic}`,
      source: sourceMeta,
      targetIds,
      diagnostics: [
        {
          code: `atlas-sync-review:${normalizedReview.reason}`,
          message: normalizedReview.diagnostic,
        },
      ],
      proposedCommand: sanitizeCommandForInbox(command),
    });
    return {
      status: 'deferred-to-conflict-inbox',
      applied: false,
      reason: 'review-uncertain',
      reviewStatus: 'unknown',
      conflictItem,
    };
  }

  const reviewStatus: 'qualified-no-impact' | 'structural-only' = normalizedReview
    ? 'qualified-no-impact'
    : 'structural-only';

  // ── Step 2: Pre-write automatic safety backup (localHistory snapshot + Git safety-anchor) ──
  assertProjectRestoreAdmissionOpen(root);
  assertAtlasWriteGateOpen(root);
  assertAtlasSessionRevisionCurrent(root, capturedEpoch);
  const backup = await createAtlasPreWriteSafetyBackup({
    projectPath: root,
    anchorKey: `atlas-reflow:${command.operationId}`,
    atlasRevision: workspace.revision,
    episodeId: input.episodeId,
    chapterId: input.chapterId,
    runId: input.runId,
    label: input.summaryHint
      ? `地图自动更新前安全存档（${input.summaryHint.slice(0, 48)}）`
      : undefined,
  });

  // ── Step 3: Automatic formal landing (`adopted` / `story_change`) ──
  assertProjectRestoreAdmissionOpen(root);
  assertAtlasWriteGateOpen(root);
  assertAtlasSessionRevisionCurrent(root, capturedEpoch);
  if (input.applyNative) {
    const nativeDelivery = await input.applyNative(command, workspace);
    if (
      nativeDelivery.status === 'settled' &&
      nativeDelivery.delivery.receipt.status === 'applied'
    ) {
      return {
        status: 'applied',
        applied: true,
        revision: nativeDelivery.delivery.receipt.revision,
        receipt: nativeDelivery.delivery.receipt,
        nativeDelivery,
        backup,
        reviewStatus,
      };
    }
    const diagMsg =
      nativeDelivery.status === 'unknown'
        ? nativeDelivery.reason
        : (nativeDelivery.delivery.receipt.diagnostics[0]?.message ??
          nativeDelivery.delivery.receipt.status);
    const conflictItem = await recordAtlasSyncConflict(root, {
      projectId: input.projectId,
      reason: 'preimage-or-validation-conflict',
      summary: `地图自动落稿未完成（${nativeDelivery.status}）：${diagMsg}`,
      source: sourceMeta,
      targetIds,
      diagnostics: [{ code: `atlas-native:${nativeDelivery.status}`, message: diagMsg }],
      proposedCommand: sanitizeCommandForInbox(command),
    });
    return {
      status: 'deferred-to-conflict-inbox',
      applied: false,
      reason: 'preimage-or-validation-conflict',
      conflictItem,
    };
  }

  return runWithProjectLock(root, async () => {
    const freshRead = await readWorkspaceAsync();
    if (!freshRead.ok) {
      const conflictItem = await recordAtlasSyncConflict(root, {
        projectId: input.projectId,
        reason: 'preimage-or-validation-conflict',
        summary: `落稿前复读地图失败（${freshRead.status}），已保留原图并转入冲突池。`,
        source: sourceMeta,
        targetIds,
        diagnostics: [
          {
            code: `atlas-document:${freshRead.status}`,
            message: 'Atlas document unreadable during final write.',
          },
        ],
      });
      return {
        status: 'deferred-to-conflict-inbox' as const,
        applied: false as const,
        reason: 'preimage-or-validation-conflict' as const,
        conflictItem,
      };
    }
    const freshWorkspace = freshRead.workspace;
    const freshLocks = inspectAtlasCommandAuthorLocks(
      freshWorkspace,
      command,
      input.locationObjectId,
    );
    if (freshLocks.length > 0) {
      const conflictItem = await recordAtlasSyncConflict(root, {
        projectId: input.projectId,
        reason: 'author-lock',
        summary: `地图目标（${freshLocks.join('、')}）在落稿前已被作者锁定，已跳过自动更新。`,
        source: sourceMeta,
        targetIds,
        lockedTargetIds: freshLocks,
        diagnostics: [
          {
            code: 'atlas-sync:author-lock',
            message: `Locked before commit: ${freshLocks.join(', ')}`,
          },
        ],
        proposedCommand: sanitizeCommandForInbox(command),
      });
      return {
        status: 'deferred-to-conflict-inbox' as const,
        applied: false as const,
        reason: 'author-lock' as const,
        conflictItem,
      };
    }

    const applied = applyAtlasCommand(freshWorkspace, command, {
      check: (w, c) =>
        input.locationObjectId ? atlasSyncAdditionDiagnostics(w, c, input.locationObjectId) : [],
    });
    if (applied.receipt.status !== 'applied') {
      const firstDiag = applied.receipt.diagnostics[0];
      const conflictItem = await recordAtlasSyncConflict(root, {
        projectId: input.projectId,
        reason: 'preimage-or-validation-conflict',
        summary: `落稿阶段地图版本已变化或校验未通过（${applied.receipt.status}）：${firstDiag?.message ?? ''}`,
        source: sourceMeta,
        targetIds,
        diagnostics: applied.receipt.diagnostics.map((d) => ({ code: d.code, message: d.message })),
        proposedCommand: sanitizeCommandForInbox(command),
      });
      return {
        status: 'deferred-to-conflict-inbox' as const,
        applied: false as const,
        reason: 'preimage-or-validation-conflict' as const,
        conflictItem,
      };
    }

    assertProjectRestoreAdmissionOpen(root);
    assertAtlasWriteGateOpen(root);
    assertAtlasSessionRevisionCurrent(root, capturedEpoch);
    registerSelfWrite(atlasPath);
    await atomicWriteFileAsync(atlasPath, serializeAtlasDocument(applied.workspace), 'utf-8');
    try {
      notifyUI({
        type: 'file:changed',
        projectPath: root,
        path: 'maps/atlas.json',
        paths: ['maps/atlas.json'],
      });
    } catch {
      // Best-effort UI notification.
    }

    return {
      status: 'applied' as const,
      applied: true as const,
      revision: applied.workspace.revision,
      receipt: applied.receipt,
      backup,
      reviewStatus,
    };
  });
}

/** Shape compatible with `AtlasSyncCandidate` from `@closure/desktop-agent` without creating a circular dependency. */
export interface AtlasPostWriteCandidateInput {
  locationObjectId: string;
  locationTitle?: string;
  subjectId: string;
  path: string;
  patchSummary: string;
  suggestedIntent: 'design_revision' | 'story_change';
  storyChangeDescriptor?: AtlasStoryChangeDescriptor;
  storyPatches?: StoryPatch[];
  command?: AtlasCommand;
}

export interface AtlasPostWriteCandidateBatchInput {
  projectPath: string;
  projectId?: string;
  actorId?: string;
  episodeId?: string;
  chapterId?: string;
  runId?: string;
  sessionId?: string;
  workspaceRevision?: number;
  candidates: readonly AtlasPostWriteCandidateInput[];
  signal?: AbortSignal;
  review?: AtlasPostWriteAutoReflowInput['review'];
  allowStructuralOnlyWithoutSemanticReview?: boolean;
}

export interface AtlasPostWriteCandidateBatchResult {
  appliedCount: number;
  conflictCount: number;
  skippedCount: number;
  conflicts: AtlasSyncConflictItem[];
  results: Array<{
    status: AtlasPostWriteAutoReflowResult['status'];
    applied: boolean;
    revision?: number;
    reason?: AtlasSyncConflictReason;
    conflictId?: string;
  }>;
}

function refreshDescriptorExpectedVersion(
  workspace: AtlasWorkspace,
  descriptor: AtlasStoryChangeDescriptor,
): AtlasStoryChangeDescriptor {
  switch (descriptor.kind) {
    case 'update_object_state': {
      const obj = ownValue(workspace.objects, descriptor.objectId);
      return obj ? { ...descriptor, expectedVersion: obj.version } : descriptor;
    }
    case 'update_connection_condition': {
      const conn = ownValue(workspace.connections, descriptor.connectionId);
      return conn ? { ...descriptor, expectedVersion: conn.version } : descriptor;
    }
    case 'destroy_or_seal': {
      const entity =
        descriptor.targetCollection === 'objects'
          ? ownValue(workspace.objects, descriptor.targetId)
          : ownValue(workspace.connections, descriptor.targetId);
      return entity ? { ...descriptor, expectedVersion: entity.version } : descriptor;
    }
    case 'update_territory_control': {
      const obj = ownValue(workspace.objects, descriptor.objectId);
      return obj ? { ...descriptor, expectedVersion: obj.version } : descriptor;
    }
  }
}

export type AtlasSyncSemanticReviewer = (context: {
  workspace: AtlasWorkspace;
  command: AtlasCommand;
}) => Promise<AtlasSyncAcceptedReviewResult> | AtlasSyncAcceptedReviewResult;

let _registeredSemanticReviewer: AtlasSyncSemanticReviewer | undefined;

/** Registers an optional runtime `atlas_sync_review` semantic reviewer for automatic post-write reflow. */
export function setAtlasSyncSemanticReviewer(
  reviewer: AtlasSyncSemanticReviewer | undefined,
): void {
  _registeredSemanticReviewer = reviewer;
}

export function getAtlasSyncSemanticReviewer(): AtlasSyncSemanticReviewer | undefined {
  return _registeredSemanticReviewer;
}

/**
 * Consumes a batch of post-accept `AtlasSyncCandidate[]` produced by `chapter-chain` /
 * `proposePostAcceptAtlasSync` and runs each executable candidate sequentially through the
 * 3-step auto-reflow pipeline (`review -> backup -> auto-land / conflict-inbox`).
 */
export async function runAtlasPostWriteCandidateBatchAutoReflow(
  input: AtlasPostWriteCandidateBatchInput,
): Promise<AtlasPostWriteCandidateBatchResult> {
  const root = path.resolve(input.projectPath);
  if (
    resolveCanonMemoryPolicyForTarget(root, input.chapterId, input.episodeId) ===
    'isolated_if_branch'
  ) {
    return {
      appliedCount: 0,
      conflictCount: 0,
      skippedCount: input.candidates.length,
      conflicts: [],
      results: input.candidates.map(() => ({
        status: 'skipped-unsupported-candidate',
        applied: false,
      })),
    };
  }
  const atlasPath = path.join(root, 'maps', 'atlas.json');
  assertWithinProject(root, atlasPath);
  assertProjectRestoreAdmissionOpen(root);
  assertAtlasWriteGateOpen(root);
  const capturedEpoch = getAtlasSessionRevisionEpoch(root);

  const initialAtlasRaw = await readTextOrNullAsync(atlasPath);
  if (initialAtlasRaw === null) {
    return {
      appliedCount: 0,
      conflictCount: 0,
      skippedCount: input.candidates.length,
      conflicts: [],
      results: input.candidates.map(() => ({ status: 'skipped-no-atlas', applied: false })),
    };
  }

  let projectId = input.projectId;
  if (!projectId) {
    const parsed = readAtlasDocument(initialAtlasRaw);
    if (parsed.status === 'ok') {
      projectId = parsed.workspace.projectId;
    } else {
      const identity = resolveProjectWorkIdentity(root);
      if (identity.ok) projectId = identity.identity.registryId;
    }
  }
  if (!projectId) {
    return {
      appliedCount: 0,
      conflictCount: 0,
      skippedCount: input.candidates.length,
      conflicts: [],
      results: input.candidates.map(() => ({ status: 'skipped-no-atlas', applied: false })),
    };
  }

  const actorId = input.actorId ?? input.sessionId ?? 'atlas-auto-reflow';
  const effectiveReview = input.review ?? getAtlasSyncSemanticReviewer();
  const conflicts: AtlasSyncConflictItem[] = [];
  const results: AtlasPostWriteCandidateBatchResult['results'] = [];
  let appliedCount = 0;
  let conflictCount = 0;
  let skippedCount = 0;

  for (let idx = 0; idx < input.candidates.length; idx++) {
    if (input.signal?.aborted) break;
    assertProjectRestoreAdmissionOpen(root);
    assertAtlasWriteGateOpen(root);
    assertAtlasSessionRevisionCurrent(root, capturedEpoch);
    const candidate = input.candidates[idx];
    const opId = `atlas-auto:${input.episodeId ?? input.chapterId ?? 'ep'}:${idx + 1}:${Date.now()}`;

    const curAtlasRaw = await readTextOrNullAsync(atlasPath);
    const parsedDoc =
      curAtlasRaw !== null
        ? readAtlasDocument(curAtlasRaw, projectId)
        : { status: 'missing' as const };
    if (parsedDoc.status !== 'ok') {
      skippedCount += 1;
      results.push({ status: 'skipped-no-atlas', applied: false });
      continue;
    }
    const liveWorkspace = parsedDoc.workspace;

    let outcome: AtlasPostWriteAutoReflowResult;
    if (candidate.command) {
      outcome = await runAtlasPostWriteAutoReflow({
        projectPath: root,
        projectId,
        actorId,
        episodeId: input.episodeId,
        chapterId: input.chapterId,
        runId: input.runId,
        locationObjectId: candidate.locationObjectId,
        summaryHint: candidate.patchSummary,
        command: candidate.command,
        review: effectiveReview,
        allowStructuralOnlyWithoutSemanticReview: input.allowStructuralOnlyWithoutSemanticReview,
      });
    } else if (candidate.storyChangeDescriptor) {
      const refreshedDescriptor = refreshDescriptorExpectedVersion(
        liveWorkspace,
        candidate.storyChangeDescriptor,
      );
      const eventRef: AuthorityRef = {
        authority: 'closure:world-patch',
        id: `${candidate.subjectId}:${candidate.path}`,
        payload: {
          episodeId: input.episodeId ?? input.chapterId ?? 'unknown',
          subjectId: candidate.subjectId,
          path: candidate.path,
        },
      };
      const qualificationRef: AuthorityRef = {
        authority: 'closure:auto-reflow-review',
        id: opId,
        payload: {
          episodeId: input.episodeId ?? input.chapterId ?? 'unknown',
          revision: liveWorkspace.revision,
        },
      };
      outcome = await runAtlasPostWriteAutoReflow({
        projectPath: root,
        projectId,
        actorId,
        episodeId: input.episodeId,
        chapterId: input.chapterId,
        runId: input.runId,
        locationObjectId: candidate.locationObjectId,
        summaryHint: candidate.patchSummary,
        storyChange: {
          operationId: opId,
          baseRevision: liveWorkspace.revision,
          descriptors: [refreshedDescriptor],
          eventRef,
          qualificationRef,
        },
        review: effectiveReview,
        allowStructuralOnlyWithoutSemanticReview: input.allowStructuralOnlyWithoutSemanticReview,
      });
    } else if (candidate.storyPatches?.length) {
      const eventRef: AuthorityRef = {
        authority: 'closure:world-patch',
        id: `${candidate.subjectId}:${candidate.path}`,
        payload: { episodeId: input.episodeId ?? input.chapterId ?? 'unknown' },
      };
      const qualificationRef: AuthorityRef = {
        authority: 'closure:auto-reflow-review',
        id: opId,
        payload: { revision: liveWorkspace.revision },
      };
      const cmd: AtlasCommand = {
        ...makeAtlasCommand(
          liveWorkspace,
          { operationId: opId, projectId, actor: { id: actorId, kind: 'ai' } },
          [],
          'story_change',
        ),
        storyPatches: cloneJson(candidate.storyPatches),
        eventRef,
        qualificationRef,
      };
      outcome = await runAtlasPostWriteAutoReflow({
        projectPath: root,
        projectId,
        actorId,
        episodeId: input.episodeId,
        chapterId: input.chapterId,
        runId: input.runId,
        locationObjectId: candidate.locationObjectId,
        summaryHint: candidate.patchSummary,
        command: cmd,
        review: effectiveReview,
        allowStructuralOnlyWithoutSemanticReview: input.allowStructuralOnlyWithoutSemanticReview,
      });
    } else {
      // Uncompiled free-text design suggestion without explicit geometry/deltas — never fabricate coordinates.
      skippedCount += 1;
      results.push({ status: 'skipped-unsupported-candidate', applied: false });
      continue;
    }

    if (outcome.status === 'applied') {
      appliedCount += 1;
      results.push({ status: 'applied', applied: true, revision: outcome.revision });
    } else if (outcome.status === 'deferred-to-conflict-inbox') {
      conflictCount += 1;
      conflicts.push(outcome.conflictItem);
      results.push({
        status: 'deferred-to-conflict-inbox',
        applied: false,
        reason: outcome.reason,
        conflictId: outcome.conflictItem.id,
      });
    } else {
      skippedCount += 1;
      results.push({ status: outcome.status, applied: false });
    }
  }

  return { appliedCount, conflictCount, skippedCount, conflicts, results };
}
