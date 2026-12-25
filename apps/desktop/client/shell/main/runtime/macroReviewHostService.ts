import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  MacroReviewPolicyError,
  runLayer1Pulse,
  runLayer2DeepJudge,
  type MacroJudgeModelInvoker,
  type MacroLayer2CostEstimate,
  type MacroReviewPermissionMode,
  type MacroUpstreamTelemetryRecord,
} from '@closure/creative-domains';
import { registerAtlasRestoreGateListener } from '@closure/creative-domains/atlas/writeGate';
import { runUnifiedSlotOneShot } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import type {
  AuthorTasteProfile,
  CommitmentRevisionEntry,
  EffectiveRatingTrack,
  MacroHighlightCandidate,
  MacroReviewReport,
  MacroReviewScopeLevel,
  RatingScopeTag,
} from '@closure/shared-contracts';
import {
  assertSafePath,
  assertStrictlyInside,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseSandboxPolicy';
import { assertNoSecretLeakInDto } from '@closure/shell-core/security/strictSecretVault';
import { isProjectLocalOnly } from '@closure/storage-engine/sync/projectLocalOnlyPolicy';
import {
  getMacroReviewByTarget,
  type MacroReviewChunkRecord,
  type MacroReviewRecord,
} from '@closure/storage-engine';
import {
  migrateLegacyProjectIdInProjectDb,
  openProjectSqliteDatabase,
  resolveAuthoritativeProjectId,
} from '@closure/storage-engine/db/projectDatabase';
import { loadMacroLedgerSignals } from './macroReviewSignalsLoader';
import {
  computeBackfillProgress,
  loadChaptersForMacroReview,
  safeJson,
} from './macroReviewHostActions';
export {
  listMacroReviewsHost,
  updateMacroReviewDecisionsHost,
} from './macroReviewHostActions';

interface ActiveMacroJob {
  readonly projectKey: string;
  readonly reviewId: string;
  readonly targetKey: string;
  readonly controller: AbortController;
  readonly promise: Promise<unknown>;
}

const activeJobs = new Map<string, ActiveMacroJob>();
let detachRestoreListener: (() => void) | undefined;
const normKey = (p: string): string => path.resolve(p).toLowerCase();
const jobKey = (p: string, reviewId: string): string => `${normKey(p)}\0${reviewId}`;

export interface MacroReviewHostContext {
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly allowAdult: boolean;
  readonly permissionMode: MacroReviewPermissionMode;
  readonly modelInvokerOverride?: MacroJudgeModelInvoker;
  readonly rescueInvokerOverride?: MacroJudgeModelInvoker;
}
export interface MacroBackfillProgress {
  readonly done: number;
  readonly total: number;
}
export interface MacroReviewListItemDto {
  readonly reviewId: string;
  readonly projectId: string;
  readonly scopeLevel: MacroReviewScopeLevel;
  readonly targetId: string;
  readonly milestoneIncluded: boolean;
  readonly startChapterOrder: number;
  readonly endChapterOrder: number;
  readonly ratingScope: RatingScopeTag;
  readonly status: MacroReviewRecord['status'];
  readonly stale: boolean;
  readonly staleReason: string | null;
  readonly report: MacroReviewReport;
  readonly authorHighlights: string[];
  readonly approvedMandates: string[];
  readonly costEstimate: MacroLayer2CostEstimate | null;
  readonly actualUsage: { inputTokens: number; outputTokens: number } | null;
  readonly chunks: MacroReviewChunkRecord[];
  readonly unread: boolean;
}
export interface ListMacroReviewsHostInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly scopeLevel?: MacroReviewScopeLevel;
}
export interface RunMacroReviewPulseHostInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly scopeLevel: MacroReviewScopeLevel;
  readonly targetId: string;
  readonly targetTitle?: string;
  readonly volumeIndex?: number;
  readonly milestoneIncluded?: boolean;
  readonly chapterIds?: readonly string[];
  readonly ratingScope?: RatingScopeTag;
  readonly povKind?: 'author' | 'reader' | 'character';
  readonly horizonMaxOrdinal?: number;
  readonly modelId?: string;
  readonly contextWindowTokens?: number;
  readonly acpEnabled?: boolean;
  readonly forceRefresh?: boolean;
}
export interface RunMacroReviewLayer2HostInput extends RunMacroReviewPulseHostInput {
  readonly explicitTrigger?: boolean;
  readonly managedAutoRun?: boolean;
  readonly maxTokenBudget?: number;
  readonly maxConcurrency?: number;
  readonly localOnlyPolicy?: boolean;
}
export interface UpdateMacroReviewDecisionsHostInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly reviewId: string;
  readonly authorHighlights?: readonly string[];
  readonly approvedMandates?: readonly string[];
  readonly mandateStates?: Readonly<
    Record<string, 'pending_author_approval' | 'approved' | 'rejected'>
  >;
  readonly conflictResolutions?: Readonly<
    Record<string, 'follow_layer1' | 'follow_layer2' | 'deferred'>
  >;
  readonly promoteHighlightsToExemplars?: readonly MacroHighlightCandidate[];
  readonly retainHighlightsToHindsight?: readonly MacroHighlightCandidate[];
}
export interface ReadMacroReviewTelemetryHostInput {
  readonly projectPath: string;
  readonly runId?: string;
  readonly reviewId?: string;
  readonly limit?: number;
}

export function ensureMacroReviewLifecycleHooks(): () => void {
  if (!detachRestoreListener) {
    detachRestoreListener = registerAtlasRestoreGateListener({
      onSeal: (owner) => {
        abortMacroReviewJobsForProject(owner.projectPath);
      },
      onInvalidate: (projectPath) => {
        abortMacroReviewJobsForProject(projectPath);
      },
    });
  }
  return () => {
    detachRestoreListener?.();
    detachRestoreListener = undefined;
  };
}
export const hasActiveMacroReviewJobs = (): boolean => activeJobs.size > 0;
export function abortMacroReviewJobsForProject(projectPath: string): number {
  const key = normKey(projectPath);
  let count = 0;
  for (const job of activeJobs.values())
    if (job.projectKey === key) {
      job.controller.abort();
      count += 1;
    }
  return count;
}
export async function cancelAndDrainMacroReviewJobs(
  projectPath?: string,
  budgetMs = 2_000,
): Promise<void> {
  const targetKey = projectPath ? normKey(projectPath) : undefined;
  const targets = [...activeJobs.values()].filter((j) => !targetKey || j.projectKey === targetKey);
  if (targets.length === 0) return;
  for (const job of targets) job.controller.abort();
  await Promise.race([
    Promise.allSettled(targets.map((j) => j.promise)),
    new Promise<void>((r) => setTimeout(r, Math.max(50, budgetMs))),
  ]);
}
export function cancelMacroReviewById(projectPath: string, reviewId: string): boolean {
  const direct = activeJobs.get(jobKey(projectPath, reviewId));
  if (direct) {
    direct.controller.abort();
    return true;
  }
  const key = normKey(projectPath);
  let cancelled = false;
  for (const job of activeJobs.values())
    if (job.projectKey === key && (job.reviewId === reviewId || job.targetKey === reviewId)) {
      job.controller.abort();
      cancelled = true;
    }
  return cancelled;
}

const createL3JudgeInvoker =
  (projectPath: string, ctx: MacroReviewHostContext, rescue: boolean): MacroJudgeModelInvoker =>
  async (req) => {
    const res = await runUnifiedSlotOneShot({
      projectPath,
      source: rescue ? 'macro-review-layer2-rescue' : 'macro-review-layer2',
      slotPriority: ['review-judge', 'multi-review', 'writer-draft'],
      system: req.systemPrompt,
      user: req.userPrompt,
      lane: 'background',
      tavern: { bypass: true },
      effectiveRatingTrack: ctx.effectiveRatingTrack,
      safetyRefusalFallback: rescue,
      abortSignal: req.signal,
    });
    return {
      outputText: res.text ?? '',
      finishReason: res.finishReason,
      usage: res.usage
        ? { inputTokens: res.usage.promptTokens, outputTokens: res.usage.completionTokens }
        : undefined,
    };
  };

export async function runMacroReviewPulseHost(
  input: RunMacroReviewPulseHostInput,
  ctx: MacroReviewHostContext,
) {
  assertSafePath(input.projectPath);
  const sandbox = isShowcaseSandboxTarget({
    projectId: input.projectId,
    projectPath: input.projectPath,
  });
  const projectId = resolveAuthoritativeProjectId(input.projectPath, input.projectId);
  const { doc, allChapters, selectedChapters, adultChapterIds } = await loadChaptersForMacroReview(
    input.projectPath,
    ctx.allowAdult,
    input.chapterIds,
  );
  const db =
    !sandbox && ctx.permissionMode !== 'readonly'
      ? openProjectSqliteDatabase(input.projectPath)
      : undefined;
  if (db) migrateLegacyProjectIdInProjectDb(db, input.projectPath, projectId);
  const ratingScope: RatingScopeTag =
    ctx.allowAdult && input.ratingScope === 'adult_only' ? 'adult_only' : 'general';
  const signals = loadMacroLedgerSignals({
    db,
    projectId,
    doc,
    chapters: selectedChapters,
    allowAdult: ctx.allowAdult,
  });
  const res = runLayer1Pulse({
    projectId,
    projectPath: input.projectPath,
    scopeLevel: input.scopeLevel,
    targetId: input.targetId,
    targetTitle: input.targetTitle,
    volumeIndex: input.volumeIndex,
    milestoneIncluded: input.milestoneIncluded,
    chapters: selectedChapters,
    allBookChapters: allChapters,
    allowAdult: ctx.allowAdult,
    ratingScope,
    adultChapterIds,
    povKind: input.povKind,
    horizonMaxOrdinal: input.horizonMaxOrdinal,
    permissionMode: ctx.permissionMode,
    signals,
    db,
    acpEnabled: input.acpEnabled,
    modelId: input.modelId,
    contextWindowTokens: input.contextWindowTokens,
    forceRefresh: input.forceRefresh,
  });
  await res.telemetryWritePromise;
  const dto = {
    ...res,
    evidencePack: undefined,
    telemetryWritePromise: undefined,
    backfillProgress: computeBackfillProgress(
      db ?? null,
      projectId,
      allChapters.map((c) => c.chapterId),
      ctx.allowAdult,
    ),
  };
  assertNoSecretLeakInDto(dto);
  return dto;
}

export async function runMacroReviewLayer2Host(
  input: RunMacroReviewLayer2HostInput,
  ctx: MacroReviewHostContext,
) {
  if (isShowcaseSandboxTarget({ projectId: input.projectId, projectPath: input.projectPath })) {
    throw new MacroReviewPolicyError(
      'sandbox_zero_billing',
      '00000 showcase sandbox forbids Layer 2 LLM calls.',
    );
  }
  if (ctx.permissionMode === 'readonly') {
    throw new MacroReviewPolicyError(
      'readonly_l2_denied',
      'readonly permission mode forbids Layer 2 deep judge.',
    );
  }
  if (ctx.permissionMode === 'discussion') {
    throw new MacroReviewPolicyError(
      'discussion_l2_denied',
      'discussion permission mode forbids paid Layer 2 deep judge.',
    );
  }
  assertWritableSafePath(input.projectPath);
  const projectId = resolveAuthoritativeProjectId(input.projectPath, input.projectId);
  const { doc, allChapters, selectedChapters, adultChapterIds } = await loadChaptersForMacroReview(
    input.projectPath,
    ctx.allowAdult,
    input.chapterIds,
  );
  const db = openProjectSqliteDatabase(input.projectPath);
  migrateLegacyProjectIdInProjectDb(db, input.projectPath, projectId);
  const ratingScope: RatingScopeTag =
    ctx.allowAdult && input.ratingScope === 'adult_only' ? 'adult_only' : 'general';
  const brief = doc?.creative_brief as
    | {
        author_taste_profile?: AuthorTasteProfile;
        commitment_revisions?: CommitmentRevisionEntry[];
      }
    | undefined;
  const controller = new AbortController();
  const targetKey = `${input.scopeLevel}:${input.targetId}:${ratingScope}`;
  const trackedId =
    getMacroReviewByTarget(db, {
      projectId,
      scopeLevel: input.scopeLevel,
      targetId: input.targetId,
      ratingScope,
    })?.reviewId ?? targetKey;
  const key = jobKey(input.projectPath, targetKey);
  if (activeJobs.has(key)) {
    throw new MacroReviewPolicyError(
      'concurrent_job_active',
      `Macro review Layer 2 job already active for ${trackedId}.`,
    );
  }
  const signals = loadMacroLedgerSignals({
    db,
    projectId,
    doc,
    chapters: selectedChapters,
    allowAdult: ctx.allowAdult,
  });
  const serverLocalOnly = isProjectLocalOnly(input.projectPath);
  const promise = runLayer2DeepJudge({
    projectId,
    projectPath: input.projectPath,
    scopeLevel: input.scopeLevel,
    targetId: input.targetId,
    targetTitle: input.targetTitle,
    volumeIndex: input.volumeIndex,
    milestoneIncluded: input.milestoneIncluded,
    chapters: selectedChapters,
    allBookChapters: allChapters,
    allowAdult: ctx.allowAdult,
    ratingScope,
    adultChapterIds,
    povKind: input.povKind,
    horizonMaxOrdinal: input.horizonMaxOrdinal,
    permissionMode: ctx.permissionMode,
    signals,
    db,
    explicitTrigger: input.explicitTrigger,
    managedAutoRun: input.managedAutoRun,
    maxTokenBudget: input.maxTokenBudget,
    maxConcurrency: input.maxConcurrency,
    localOnlyPolicy: input.localOnlyPolicy === true || serverLocalOnly,
    authorTasteProfile: brief?.author_taste_profile ?? null,
    commitmentRevisions: brief?.commitment_revisions ?? [],
    acpEnabled: input.acpEnabled,
    modelId: input.modelId,
    contextWindowTokens: input.contextWindowTokens,
    forceRefresh: input.forceRefresh,
    invokeJudgeModel:
      ctx.modelInvokerOverride ?? createL3JudgeInvoker(input.projectPath, ctx, false),
    rescueRefusedChunk:
      ctx.rescueInvokerOverride ?? createL3JudgeInvoker(input.projectPath, ctx, true),
    signal: controller.signal,
  });
  activeJobs.set(key, {
    projectKey: normKey(input.projectPath),
    reviewId: trackedId,
    targetKey,
    controller,
    promise,
  });
  try {
    const dto = { ...(await promise), evidencePack: undefined, telemetryWritePromise: undefined };
    assertNoSecretLeakInDto(dto);
    return dto;
  } finally {
    if (activeJobs.get(key)?.controller === controller) activeJobs.delete(key);
  }
}

export async function readMacroReviewTelemetryHost(
  input: ReadMacroReviewTelemetryHostInput,
  ctx?: { readonly allowAdult?: boolean },
) {
  assertSafePath(input.projectPath);
  const allowAdult = ctx?.allowAdult === true;
  const filePath = path.resolve(
    input.projectPath,
    '.closure',
    'diagnostics',
    'macro-upstream-telemetry.jsonl',
  );
  assertStrictlyInside(input.projectPath, filePath);
  let raw = '';
  try {
    raw = await readFile(filePath, 'utf8');
  } catch {
    return { filePath, entries: [] as MacroUpstreamTelemetryRecord[], totalLines: 0 };
  }
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const parsed = lines
    .map((l) => safeJson<MacroUpstreamTelemetryRecord | null>(l, null))
    .filter((r): r is MacroUpstreamTelemetryRecord =>
      Boolean(
        r &&
          (allowAdult || r.ratingScope !== 'adult_only') &&
          (!input.runId || r.runId === input.runId) &&
          (!input.reviewId || r.reviewId === input.reviewId),
      ),
    );
  const dto = {
    filePath,
    entries: parsed.slice(-Math.max(1, Math.min(200, input.limit ?? 50))),
    totalLines: lines.length,
  };
  assertNoSecretLeakInDto(dto);
  return dto;
}
