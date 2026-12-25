import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  type AuthorTasteProfile,
  type CommitmentRevisionEntry,
  type MacroReviewReport,
  type MacroReviewScopeLevel,
  type MacroReviewStatus,
  type RatingScopeTag,
} from '@closure/shared-contracts';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseSandboxPolicy';
import {
  getMacroReviewByTarget,
  isMacroReviewFingerprintFresh,
  upsertMacroReview,
  type MacroReviewChunkRecord,
} from '@closure/storage-engine';
import {
  packMacroReviewEvidence,
  type MacroChapterInput,
  type MacroEvidencePack,
  type MacroLedgerSignals,
} from './evidencePacker';
import { runLayer2BlindJudge, type MacroJudgeModelInvoker } from './proseReaderJudge';
import {
  arbitrateMacroLayers,
  buildSovereignHandoffPacket,
  emitMacroUpstreamTelemetry,
  groundMacroFindings,
  type MacroUpstreamTelemetryRecord,
} from './macroReviewArbitration';
import {
  MacroReviewPolicyError,
  attachVolumeRetrospectiveHandoff,
  detectMacroReviewBoundary,
  estimateLayer2Cost,
  hydrateReportFromRecord,
  type DetectMacroBoundaryInput,
  type MacroBoundaryDecision,
  type MacroLayer2CostEstimate,
} from './macroReviewEngineHelpers';

export {
  MacroReviewPolicyError,
  detectMacroReviewBoundary,
  estimateLayer2Cost,
  type DetectMacroBoundaryInput,
  type MacroBoundaryDecision,
  type MacroLayer2CostEstimate,
};

export type MacroReviewPermissionMode =
  'readonly' | 'discussion' | 'suggest' | 'execution' | 'auto';

export interface RunLayer1PulseInput {
  readonly projectId: string;
  readonly projectPath?: string;
  readonly scopeLevel: MacroReviewScopeLevel;
  readonly targetId: string;
  readonly targetTitle?: string;
  readonly volumeIndex?: number;
  readonly milestoneIncluded?: boolean;
  readonly chapters: readonly MacroChapterInput[];
  readonly allBookChapters?: readonly MacroChapterInput[];
  readonly allowAdult: boolean;
  readonly ratingScope?: RatingScopeTag;
  readonly adultChapterIds?: readonly string[];
  readonly povKind?: 'author' | 'reader' | 'character';
  readonly horizonMaxOrdinal?: number;
  readonly latestBookChapterOrder?: number;
  readonly permissionMode?: MacroReviewPermissionMode;
  readonly signals?: MacroLedgerSignals;
  readonly db?: Database.Database;
  readonly acpEnabled?: boolean;
  readonly modelId?: string;
  readonly contextWindowTokens?: number;
  readonly forceRefresh?: boolean;
  readonly runId?: string;
  readonly nowMs?: number;
}
export interface RunLayer1PulseResult {
  readonly report: MacroReviewReport;
  readonly evidencePack: MacroEvidencePack;
  readonly costEstimate: MacroLayer2CostEstimate;
  readonly volumeRetrospectiveHandoffMarkdown: string;
  readonly fromCache: boolean;
  readonly persisted: boolean;
  readonly sandboxReadonly: boolean;
  readonly telemetry: MacroUpstreamTelemetryRecord;
  readonly telemetryWritten: boolean;
  readonly telemetryWritePromise?: Promise<void>;
  readonly requiresPatchApproval: boolean;
}
export interface RunLayer2DeepJudgeInput extends RunLayer1PulseInput {
  readonly explicitTrigger?: boolean;
  readonly managedAutoRun?: boolean;
  readonly maxTokenBudget?: number;
  readonly maxConcurrency?: number;
  readonly localOnlyPolicy?: boolean;
  readonly originDrive?: string;
  readonly authorTasteProfile?: AuthorTasteProfile | null;
  readonly commitmentRevisions?: readonly CommitmentRevisionEntry[];
  readonly invokeJudgeModel: MacroJudgeModelInvoker;
  readonly rescueRefusedChunk?: MacroJudgeModelInvoker;
  readonly signal?: AbortSignal;
}
export interface RunLayer2DeepJudgeResult extends RunLayer1PulseResult {
  readonly chunks: MacroReviewChunkRecord[];
  readonly reusedChunkCount: number;
  readonly refusedChunkCount: number;
  readonly rescuedChunkCount: number;
  readonly failedChunkCount: number;
  readonly cancelled: boolean;
  readonly actualUsage: { readonly inputTokens: number; readonly outputTokens: number };
}

/** Phase 1: Free 0-LLM macro pulse with idempotent SHA-256 dedup, cost pre-estimation, and sovereign handoff. */
export function runLayer1Pulse(input: RunLayer1PulseInput): RunLayer1PulseResult {
  const nowMs = input.nowMs ?? Date.now();
  const runId = input.runId ?? `macro_run_${randomUUID().slice(0, 12)}`;
  const permissionMode: MacroReviewPermissionMode = input.permissionMode ?? 'execution';
  const sandboxReadonly = isShowcaseSandboxTarget({
    projectId: input.projectId,
    projectPath: input.projectPath,
  });
  const ratingScope: RatingScopeTag =
    input.allowAdult && input.ratingScope === 'adult_only' ? 'adult_only' : 'general';
  const milestoneIncluded = input.milestoneIncluded === true;
  const requiresPatchApproval = permissionMode === 'suggest' || permissionMode === 'discussion';

  const evidencePack = packMacroReviewEvidence({
    projectId: input.projectId,
    scopeLevel: input.scopeLevel,
    targetId: input.targetId,
    chapters: input.chapters,
    allowAdult: input.allowAdult,
    adultChapterIds: input.adultChapterIds,
    povKind: input.povKind,
    horizonMaxOrdinal: input.horizonMaxOrdinal,
    latestBookChapterOrder: input.latestBookChapterOrder,
    signals: input.signals,
  });
  const grounded = groundMacroFindings({
    findings: evidencePack.layer1.findings,
    chapters: evidencePack.visibleChapters,
    knownEntityIds: [
      ...(input.signals?.characters?.map((c) => c.entityId) ?? []),
      ...(input.signals?.worldEvents?.map((e) => e.eventId) ?? []),
      ...(input.signals?.settingAssets?.map((a) => a.assetId) ?? []),
      ...(input.signals?.promises?.map((p) => p.itemId) ?? []),
    ],
    latestBookChapterOrder: input.latestBookChapterOrder,
  });
  const layer1 = { ...evidencePack.layer1, findings: grounded.groundedFindings };
  const costEstimate = estimateLayer2Cost({
    scopeLevel: input.scopeLevel,
    milestoneIncluded,
    visibleChapters: evidencePack.visibleChapters,
    allVisibleBookChapters: input.allBookChapters,
    acpEnabled: input.acpEnabled,
    modelId: input.modelId,
    contextWindowTokens: input.contextWindowTokens,
  });
  const { handoff: rawHandoff, volumeRetrospectiveHandoffMarkdown } = buildSovereignHandoffPacket({
    scopeLevel: input.scopeLevel,
    targetId: input.targetId,
    targetTitle: input.targetTitle,
    volumeIndex: input.volumeIndex,
    startChapterOrder: evidencePack.startChapterOrder,
    endChapterOrder: evidencePack.endChapterOrder,
    layer1,
    volumeLedger: evidencePack.volumeLedger,
  });
  const handoff = attachVolumeRetrospectiveHandoff(
    input.scopeLevel,
    input.targetId,
    input.volumeIndex,
    rawHandoff,
    volumeRetrospectiveHandoffMarkdown,
  );

  if (input.db && !sandboxReadonly && !input.forceRefresh) {
    const fresh = isMacroReviewFingerprintFresh(input.db, {
      projectId: input.projectId,
      scopeLevel: input.scopeLevel,
      targetId: input.targetId,
      ratingScope,
      chapterSetSha256: evidencePack.chapterSetSha256,
    });
    if (fresh.fresh && fresh.existing) {
      const cachedReport = { ...hydrateReportFromRecord(fresh.existing), runId };
      const tele = emitMacroUpstreamTelemetry({
        projectPath: undefined,
        projectId: input.projectId,
        permissionMode,
        runId,
        reviewId: cachedReport.reviewId,
        scopeLevel: input.scopeLevel,
        targetId: input.targetId,
        ratingScope,
        findings: cachedReport.layer1.findings,
      });
      return {
        report: cachedReport,
        evidencePack: { ...evidencePack, layer1 },
        costEstimate,
        volumeRetrospectiveHandoffMarkdown,
        fromCache: true,
        persisted: false,
        sandboxReadonly,
        telemetry: tele.record,
        telemetryWritten: false,
        requiresPatchApproval,
      };
    }
  }

  const canPersist = !sandboxReadonly && permissionMode !== 'readonly' && Boolean(input.db);
  let reviewId = `mr_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  let createdAtMs = nowMs;
  if (canPersist && input.db) {
    const saved = upsertMacroReview(input.db, {
      projectId: input.projectId,
      scopeLevel: input.scopeLevel,
      targetId: input.targetId,
      milestoneIncluded,
      startChapterOrder: evidencePack.startChapterOrder,
      endChapterOrder: evidencePack.endChapterOrder,
      chapterSetSha256: evidencePack.chapterSetSha256,
      ratingScope,
      status: 'layer1_ready',
      stale: false,
      layer1Json: JSON.stringify(layer1),
      handoffReadonlyFactsJson: JSON.stringify(handoff.autoFacts),
      handoffPendingMandatesJson: JSON.stringify(handoff.proposedMandates),
      costEstimateJson: JSON.stringify(costEstimate),
      modelId: input.modelId ?? null,
      nowMs,
    });
    reviewId = saved.reviewId;
    createdAtMs = saved.createdAtMs;
  }

  const report: MacroReviewReport = {
    reviewId,
    projectId: input.projectId,
    scopeLevel: input.scopeLevel,
    targetId: input.targetId,
    milestoneIncluded,
    startChapterOrder: evidencePack.startChapterOrder,
    endChapterOrder: evidencePack.endChapterOrder,
    chapterSetSha256: evidencePack.chapterSetSha256,
    ratingScope,
    status: 'layer1_ready',
    stale: false,
    layer1,
    conflicts: [],
    handoff,
    runId,
    createdAtMs,
    updatedAtMs: nowMs,
  };
  const tele = emitMacroUpstreamTelemetry({
    projectPath: input.projectPath,
    projectId: input.projectId,
    permissionMode,
    runId,
    reviewId,
    scopeLevel: input.scopeLevel,
    targetId: input.targetId,
    ratingScope,
    findings: layer1.findings,
  });
  return {
    report,
    evidencePack: { ...evidencePack, layer1 },
    costEstimate,
    volumeRetrospectiveHandoffMarkdown,
    fromCache: false,
    persisted: canPersist,
    sandboxReadonly,
    telemetry: tele.record,
    telemetryWritten: tele.written,
    ...(tele.writePromise ? { telemetryWritePromise: tele.writePromise } : {}),
    requiresPatchApproval,
  };
}

/** Phase 2: Async blind prose judge + arbitration + checkpointing (strictly guarded against sandbox billing & readonly). */
export async function runLayer2DeepJudge(
  input: RunLayer2DeepJudgeInput,
): Promise<RunLayer2DeepJudgeResult> {
  const permissionMode: MacroReviewPermissionMode = input.permissionMode ?? 'execution';
  if (isShowcaseSandboxTarget({ projectId: input.projectId, projectPath: input.projectPath })) {
    throw new MacroReviewPolicyError(
      'sandbox_zero_billing',
      '00000 showcase sandbox forbids Layer 2 LLM calls and disk persistence.',
    );
  }
  if (permissionMode === 'readonly') {
    throw new MacroReviewPolicyError(
      'readonly_l2_denied',
      'readonly permission mode only permits free 0-LLM Layer 1 pulse.',
    );
  }
  const managedAllowed =
    input.managedAutoRun === true &&
    typeof input.maxTokenBudget === 'number' &&
    Number.isFinite(input.maxTokenBudget) &&
    input.maxTokenBudget > 0;
  if (input.explicitTrigger !== true && !managedAllowed) {
    throw new MacroReviewPolicyError(
      'explicit_trigger_or_budget_required',
      'Layer 2 deep judge requires explicitTrigger === true or managedAutoRun with a positive maxTokenBudget.',
    );
  }

  const pulse = runLayer1Pulse({ ...input, forceRefresh: input.forceRefresh ?? true });
  if (
    typeof input.maxTokenBudget === 'number' &&
    Number.isFinite(input.maxTokenBudget) &&
    pulse.costEstimate.estimatedTotalTokens > input.maxTokenBudget
  ) {
    throw new MacroReviewPolicyError(
      'token_budget_exceeded',
      `Estimated Layer 2 tokens (${pulse.costEstimate.estimatedTotalTokens}) exceed maxTokenBudget (${input.maxTokenBudget}).`,
    );
  }

  const ratingScope = pulse.report.ratingScope;
  const canPersist = !pulse.sandboxReadonly && Boolean(input.db);
  if (canPersist && input.db) {
    upsertMacroReview(input.db, {
      reviewId: pulse.report.reviewId,
      projectId: input.projectId,
      scopeLevel: input.scopeLevel,
      targetId: input.targetId,
      milestoneIncluded: pulse.report.milestoneIncluded,
      startChapterOrder: pulse.report.startChapterOrder,
      endChapterOrder: pulse.report.endChapterOrder,
      chapterSetSha256: pulse.report.chapterSetSha256,
      ratingScope,
      status: 'running_l2',
      layer1Json: JSON.stringify(pulse.report.layer1),
      handoffReadonlyFactsJson: JSON.stringify(pulse.report.handoff.autoFacts),
      handoffPendingMandatesJson: JSON.stringify(pulse.report.handoff.proposedMandates),
      costEstimateJson: JSON.stringify(pulse.costEstimate),
      modelId: input.modelId ?? null,
      nowMs: input.nowMs ?? Date.now(),
    });
  }

  const l2 = await runLayer2BlindJudge({
    reviewId: pulse.report.reviewId,
    scopeLevel: input.scopeLevel,
    milestoneIncluded: pulse.report.milestoneIncluded,
    ratingScope,
    allowAdult: input.allowAdult,
    adultChapterIds: input.adultChapterIds,
    povKind: input.povKind,
    horizonMaxOrdinal: input.horizonMaxOrdinal,
    chapters: input.chapters,
    allBookChapters: input.allBookChapters,
    originDrive: input.originDrive,
    authorTasteProfile: input.authorTasteProfile,
    commitmentRevisions: input.commitmentRevisions,
    acpEnabled: input.acpEnabled,
    modelId: input.modelId,
    contextWindowTokens: input.contextWindowTokens,
    maxConcurrency: input.maxConcurrency,
    localOnlyPolicy: input.localOnlyPolicy,
    db: input.db,
    persistChunks: canPersist,
    invokeJudgeModel: input.invokeJudgeModel,
    rescueRefusedChunk: input.rescueRefusedChunk,
    signal: input.signal,
  });

  const status: MacroReviewStatus = l2.cancelled
    ? 'cancelled'
    : l2.refusedChunkCount > 0
      ? 'refused_degraded'
      : !l2.output && l2.failedChunkCount > 0
        ? 'failed'
        : 'completed';
  const conflicts = arbitrateMacroLayers({ layer1: pulse.report.layer1, layer2: l2.output });
  const existingRow =
    canPersist && input.db
      ? getMacroReviewByTarget(input.db, {
          projectId: input.projectId,
          scopeLevel: input.scopeLevel,
          targetId: input.targetId,
          ratingScope,
        })
      : null;
  const approvedMandates = existingRow
    ? (JSON.parse(existingRow.approvedMandatesJson) as string[])
    : [];
  const { handoff: rawHandoff, volumeRetrospectiveHandoffMarkdown } = buildSovereignHandoffPacket({
    scopeLevel: input.scopeLevel,
    targetId: input.targetId,
    targetTitle: input.targetTitle,
    volumeIndex: input.volumeIndex,
    startChapterOrder: pulse.report.startChapterOrder,
    endChapterOrder: pulse.report.endChapterOrder,
    layer1: pulse.report.layer1,
    layer2: l2.output,
    volumeLedger: pulse.evidencePack.volumeLedger,
    authorHighlights: l2.output?.highlights.map((h) => h.excerpt.slice(0, 120)),
    approvedMandates,
  });
  const handoff = attachVolumeRetrospectiveHandoff(
    input.scopeLevel,
    input.targetId,
    input.volumeIndex,
    rawHandoff,
    volumeRetrospectiveHandoffMarkdown,
  );

  const actualUsage = { inputTokens: l2.totalInputTokens, outputTokens: l2.totalOutputTokens };
  const finishedAtMs = Date.now();
  if (canPersist && input.db) {
    upsertMacroReview(input.db, {
      reviewId: pulse.report.reviewId,
      projectId: input.projectId,
      scopeLevel: input.scopeLevel,
      targetId: input.targetId,
      milestoneIncluded: pulse.report.milestoneIncluded,
      startChapterOrder: pulse.report.startChapterOrder,
      endChapterOrder: pulse.report.endChapterOrder,
      chapterSetSha256: pulse.report.chapterSetSha256,
      ratingScope,
      status,
      stale: false,
      layer1Json: JSON.stringify(pulse.report.layer1),
      layer2Json: l2.output ? JSON.stringify(l2.output) : null,
      conflictItemsJson: JSON.stringify(conflicts),
      handoffReadonlyFactsJson: JSON.stringify(handoff.autoFacts),
      handoffPendingMandatesJson: JSON.stringify(handoff.proposedMandates),
      costEstimateJson: JSON.stringify(pulse.costEstimate),
      actualUsageJson: JSON.stringify(actualUsage),
      modelId: input.modelId ?? null,
      nowMs: finishedAtMs,
    });
  }

  const finalReport: MacroReviewReport = {
    ...pulse.report,
    status,
    ...(l2.output ? { layer2: l2.output } : {}),
    conflicts,
    handoff,
    updatedAtMs: finishedAtMs,
  };
  const tele = emitMacroUpstreamTelemetry({
    projectPath: input.projectPath,
    projectId: input.projectId,
    permissionMode,
    runId: pulse.report.runId ?? `macro_run_${randomUUID().slice(0, 12)}`,
    reviewId: pulse.report.reviewId,
    scopeLevel: input.scopeLevel,
    targetId: input.targetId,
    ratingScope,
    findings: pulse.report.layer1.findings,
    refusalDegraded: status === 'refused_degraded',
  });
  await Promise.all([pulse.telemetryWritePromise, tele.writePromise]);
  return {
    ...pulse,
    report: finalReport,
    volumeRetrospectiveHandoffMarkdown,
    telemetry: tele.record,
    telemetryWritten: tele.written,
    chunks: l2.chunks,
    reusedChunkCount: l2.reusedChunkCount,
    refusedChunkCount: l2.refusedChunkCount,
    rescuedChunkCount: l2.rescuedChunkCount,
    failedChunkCount: l2.failedChunkCount,
    cancelled: l2.cancelled,
    actualUsage,
  };
}
