import type { IpcMainInvokeEvent } from 'electron';
import { emitChapterChainFailureIncident as emitChainFail } from '../observability/incidentSink';
import type { CapturedNativeProjectAuthorization } from './nativeProjectAuthority';
import {
  assertNotShowcaseSandboxBilling,
  assertSenderBoundToProject,
  buildProjectChapterTrackMap,
  isShowcaseSandboxReadonlyError,
  isShowcaseSandboxTarget,
  readProjectChapterTrackMetadata,
  resolveProjectEffectiveRatingTrack,
} from './showcaseExecutionPolicy';
import { manualChapterOperation } from '../runtime/piDurable/nativeManualChapterAction';
import {
  readNativeManualChapterDetached,
  readNativeManualChapterLandingDetached,
} from '../runtime/piDurable/nativeManualChapterRead';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '../runtime/piDurable/nativeSessionPresentationWitness';
import { nativeSourceJson } from '../runtime/piDurable/nativeOperationTool';
import {
  autoCreatedChapterFileContent,
  buildAcceptStoryDecisions,
  buildChapterAccept,
  buildSelectionAnchor,
  chapterDerivationStatusInputSchema,
  compileRevisionIntentInputSchema,
  creativeFieldKeys,
  describeAcceptSkip,
  doesEffectiveRatingTrackAllowAdult,
  extractProjectPostWriteDepth,
  isWritingStyleEstablished,
  normalizeChapterIdParam,
  outlineDepthAxisSchema,
  parseAdjudication,
  planAutoCreateChapter,
  reExtractChapterInputSchema,
  resolveChapterIdForEpisode,
  resolveEpisodeIdForChapter,
  resumeChapterChainInputSchema,
  runChapterChainInputSchema,
  shouldExcludeChapterFromTrack,
  staleChapterNoticeItemSchema,
  stripChapterFrontmatter,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  WORKBENCH_EXECUTION_QUESTION_PREFIX,
  workbenchAuthoritySchema,
  type AdjudicationSuggestion,
  type ChapterAcceptArtifact,
  type ChapterAcceptResult,
  type ChapterAcceptSkipReason,
  type ChapterBrief,
  type ChapterDerivationStatusResult,
  type CompileRevisionIntentInput,
  type CompileRevisionIntentResult,
  type EffectiveRatingTrack,
  type NovelStorySyncPayload,
  type PostWriteDepthAxis,
  type PreWriteCheckResult,
  type PreWriteFailedCheck,
  type PreWriteValveInput,
  type PreWriteValveResult,
  type ReExtractChapterResult,
  type ResolvableChapter,
  type ResolvableEpisode,
  type ResumeChapterChainInput,
  type RevisionIntent,
  type RevisionScope,
  type RunChapterChainInput,
  type RunChapterChainSummary,
  type StaleChapterNoticeItem,
} from '@closure/shared-contracts';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import {
  hasRestrictedFrontmatterDocument,
  hasRestrictedFrontmatterFileSync,
  isRestrictedAdultRelativePath,
  isRestrictedJsonRecord,
  stripRestrictedTextBlocks,
} from './toolHandlers/restrictedBlockSanitizer';
import { collectAdultProjectEpisodeIds } from '../db/worldStateRepository';
import { acceptNativeChapterCandidateHandler } from './nativeChapterCandidateApply';
import { registerGuardedIpc } from '../security/guardedIpc';
import { runWithModelRetryObserver } from '../model/modelRetryContext';
import type { SessionPermissionMode } from '@closure/desktop-agent';
import type { BrowserWindow } from 'electron';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { readNativeConsumedFile } from '../runtime/nativeConsumedFiles';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  chapterBriefSchema,
  evaluatePreWriteReadinessValve,
  parseRevisionIntent,
} from '@closure/shared-contracts/agent-tools';
import { readAtlasDocument } from '@closure/shared-contracts/atlas';
import { readWritingRulesSync } from './toolHandlers/cardSchemaAndGraphHandlers';
import {
  captureAbortedPartialSwipeBestEffort,
  consumeEphemeralRevisionNoteForChapter,
} from '../fs/chapterSwipeCaptureHelper';
import {
  captureStorySyncBaselinesFromDisk,
  recordStorySyncProjectDocBaseline,
} from './toolHandlers/storySyncAuthorPreserve';
import { installTemporalFactsChainArtifactInjector } from './toolHandlers/storySyncSurgicalBridge';
import { settleStorySyncSettingMdPatches } from './toolHandlers/settingMdSurgicalGuardBridge';
import {
  SHELL_EFFECT_EVIDENCE_ADAPTER,
  deriveCheckpointPolicy,
  CHAIN_RUN_SENTINEL_NODE_ID,
  applyEditedDraft,
  withProjectPersistenceAdmission,
  summarizeRunSnapshot,
  prepareChapterChainSession,
  isAuthorizedDirectWriteMode,
  getLintEngine,
  projectLintReportForL2,
  writeLintChapterLedger,
  scanPlatformAuditRedlines,
  runStandaloneChapterReview,
  settleChapterProseAndEvolution,
  registerPostWriteSelfEvolutionCallback,
  type WorkflowRuntime,
  type StandaloneChapterReviewInput,
  type StandaloneChapterReviewMode,
  type StandaloneChapterReviewResult,
  type PostWriteSelfEvolutionCallbackResult,
  type PostWriteSelfEvolutionRecordInput,
  type ChainCompletedEventPayload,
  type ChainStreamEvent,
  type CheckpointPolicy,
  type PrepareChapterChainSessionInput,
  type PrepareChapterChainSessionResult,
} from '@closure/desktop-agent';
import {
  getAgentRuntime,
  acquireProjectRun,
  CHAIN_RUN_LEASE_ID,
  registerStreamAbortController,
  unregisterStreamAbortController,
  setChainRunStubSession,
} from './agentIpc';
import { installWorldSimV2ChainArtifactInjector } from './worldSimV2Ipc';
import { installStyleRevisionPairsChainArtifactInjector } from '../runtime/cocreationRuntimeHooks';
import {
  installTavernSovereigntyChainArtifactInjector,
  resolveTavernSovereigntyForChapterChain,
} from '../runtime/tavernCompat/carrier/chapterChainSovereigntyBridge';
export { installTavernSovereigntyChainArtifactInjector, resolveTavernSovereigntyForChapterChain };
import {
  assertNotInternalProjectMetadataPath,
  assertSafePath,
  assertStrictlyInside,
  assertWithinProject,
  assertWritableSafePath,
  normalizeProjectKey,
} from './pathGuard';
import { getLogger } from '../logger';
import { isProjectLockHeld, withProjectLock } from '../fs/projectWriteLock';
import { saveProjectWithLockGuard } from './toolHandlers/projectHandlers';
import { recordVerifiedChapterSelfEvolution as recordHindsightVerifiedChapterSelfEvolution } from '../runtime/hindsight/authorFeedbackAutoRetain';

/** Shell Hindsight self-evolution callback registered on `@closure/desktop-agent`. */
export function recordVerifiedChapterSelfEvolution(
  input: PostWriteSelfEvolutionRecordInput,
): PostWriteSelfEvolutionCallbackResult {
  if (isShowcaseSandboxTarget(input.projectPath)) {
    return { forwardedCount: 0, skippedCount: input.lessons.length, outcomes: [] };
  }
  const ratingTrack = resolveProjectEffectiveRatingTrack(input.projectPath, {
    targetChapterId: input.chapterId,
    ...(input.episodeId ? { targetEpisodeId: input.episodeId } : {}),
  });
  const summary = recordHindsightVerifiedChapterSelfEvolution(
    input.projectPath,
    input.lessons.map((lesson) => ({
      lessonId: lesson.lessonId,
      defectKind: lesson.defectKind,
      patternSignature: lesson.patternSignature,
      beforeExcerpt: lesson.beforeExcerpt,
      afterExcerpt: lesson.afterExcerpt,
      summary: lesson.rationale,
      rationale: lesson.rationale,
      verifiedImproved: lesson.verifiedImproved,
      counterfactualDelta: lesson.counterfactualDelta,
      chapterId: lesson.chapterId ?? input.chapterId,
    })),
    {
      chapterId: input.chapterId,
      ...(ratingTrack.allowAdult && ratingTrack.ratingScope === 'adult_only'
        ? { ratingScopeOverride: 'adult_only' as const }
        : {}),
    },
  );
  return {
    forwardedCount: summary.recordedCount,
    skippedCount: summary.skippedCount,
    outcomes: summary.outcomes.map((o, idx) => ({
      lessonId: input.lessons[idx]?.lessonId ?? o.patternSignature,
      patternSignature: o.patternSignature,
      outcome: o.outcome,
      proofCount: o.proofCount,
    })),
  };
}

const normalizeCandidateTitles = (raw: unknown): string[] =>
  Array.isArray(raw)
    ? [
        ...new Set(
          raw
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.trim())
            .filter(Boolean),
        ),
      ]
    : [];
export async function persistCandidateTitlesForChapter(
  projectPath: string,
  chapterId: string | undefined,
  candidateTitles: readonly string[] | undefined,
): Promise<void> {
  const cleanId = typeof chapterId === 'string' ? chapterId.trim() : '';
  const cleanCandidates = normalizeCandidateTitles(candidateTitles);
  if (!cleanId || cleanCandidates.length === 0) return;
  try {
    await withProjectLock(projectPath, async () => {
      const { loadProject, saveProject } = await import('../sync');
      const doc = loadProject(projectPath) as Record<string, unknown> | null;
      const novel = doc?.novel as Record<string, unknown> | undefined;
      if (!doc || !novel || !Array.isArray(novel.chapters)) return;
      const matched = novel.chapters.find(
        (ch) => ch && typeof ch === 'object' && (ch as Record<string, unknown>).id === cleanId,
      ) as Record<string, unknown> | undefined;
      if (!matched) return;
      matched.candidate_titles = cleanCandidates;
      const meta = (
        doc.meta && typeof doc.meta === 'object' && !Array.isArray(doc.meta)
          ? doc.meta
          : (doc.meta = {})
      ) as Record<string, unknown>;
      meta.version =
        (typeof meta.version === 'number' && Number.isFinite(meta.version) ? meta.version : 0) + 1;
      meta.updated_at = new Date().toISOString();
      saveProject(projectPath, doc as never);
    });
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), projectPath, chapterId: cleanId },
      '[closureChainIpc] best-effort candidate_titles sync skipped',
    );
  }
}
import { nativeDialoguePorts } from '../runtime/piDurable/dialogueHostRegistry';
import { chapterWriteHandler } from './toolHandlers/chapterHandlers';
import { getProject } from '../db/projectRepository';
import { listChapterSummaries } from '../db/worldStateRepository';
import {
  nativeChapterCandidateMutation,
  nativeChapterSourceMutationSchema,
  readNativeChapterProjectDocumentWithSha,
} from '../runtime/nativeChapterSourceReceipt';
import { MENTION_SYNOPSIS_STALE_NOTE } from '../db/mentionLedgerRepository';
import { captureRoutedNativeOperation } from '../runtime/piDurable/nativeOneShotRouting';
import {
  currentNativeToolOccurrence,
  nativeSourceHash,
} from '../runtime/piDurable/nativeOperationTool';

export async function clearChapterStaleAfterReExtractBestEffort(
  projectPath: string,
  chapterId: string,
): Promise<void> {
  try {
    const { observeSourceLive, resolveProjectWorkIdentity, sourceObserverPort } = await import(
      '../fs/sourceObserver'
    );
    const resolved = resolveProjectWorkIdentity(projectPath);
    if (resolved.ok) {
      const observed = observeSourceLive(projectPath, {
        work: resolved.identity,
        domain: 'chapter-file',
        sourceId: chapterId,
      });
      if (observed.ok) {
        await sourceObserverPort.reportSourceObservation({
          ...observed.observation,
          channel: 'tool-write',
        });
      }
    }
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), projectPath, chapterId },
      'closure:re-extract-chapter sourceObserver refresh skipped',
    );
  }

  try {
    const projectId = getProject(path.resolve(projectPath))?.projectId;
    if (projectId) {
      const { loadProject } = await import('../sync');
      const doc = loadProject(projectPath) as Record<string, unknown> | null;
      const rawEpisodes = doc?.episode_outlines;
      const rawChapters = (doc?.novel as { chapters?: unknown } | undefined)?.chapters;
      const episodes = Array.isArray(rawEpisodes)
        ? rawEpisodes
            .map((ep) => ep as { id?: unknown; index?: unknown })
            .filter(
              (ep): ep is ResolvableEpisode =>
                typeof ep.id === 'string' && typeof ep.index === 'number',
            )
        : [];
      const chapters = Array.isArray(rawChapters)
        ? rawChapters
            .map((ch) => ch as { id?: unknown; sort_order?: unknown })
            .filter((ch): ch is ResolvableChapter => typeof ch.id === 'string')
        : [];
      const episodeId = resolveEpisodeIdForChapter(episodes, chapters, chapterId);
      if (episodeId) {
        const { getDb } = await import('../db/index');
        const db = getDb();
        const row = db
          .prepare(
            'SELECT summary FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
          )
          .get(projectId, episodeId) as { summary?: string | null } | undefined;
        if (row?.summary) {
          const summaryObj = JSON.parse(row.summary) as Record<string, unknown>;
          if (
            typeof summaryObj.degradedNote === 'string' &&
            summaryObj.degradedNote.includes(MENTION_SYNOPSIS_STALE_NOTE)
          ) {
            const cleaned = summaryObj.degradedNote
              .split('；')
              .filter(
                (part) => part.trim().length > 0 && !part.includes(MENTION_SYNOPSIS_STALE_NOTE),
              )
              .join('；');
            if (cleaned.length > 0) summaryObj.degradedNote = cleaned;
            else delete summaryObj.degradedNote;
            db.prepare(
              'UPDATE closure_chapter_summary SET summary = ? WHERE project_id = ? AND episode_id = ?',
            ).run(JSON.stringify(summaryObj), projectId, episodeId);
          }
        }
      }
    }
  } catch {
    // Isolated tests without SQLite instance ignore DB cleanup.
  }

  // 3A-3: Clear `derivationStale` in `project.sqlite:chapter_derivation_state` (`stale = 0`)
  // without dirtying Git-tracked `project.yaml` (supersedes legacy YAML flags cleanly).
  try {
    if (!isShowcaseSandboxTarget(projectPath)) {
      let hasLegacyYamlStale = false;
      try {
        const { loadProject } = await import('../sync');
        const doc = loadProject(projectPath) as Record<string, any> | null;
        const chapters = Array.isArray(doc?.novel?.chapters)
          ? (doc!.novel.chapters as Array<Record<string, unknown>>)
          : [];
        hasLegacyYamlStale = chapters.some(
          (ch) => ch && ch.id === chapterId && ch.derivationStale === true,
        );
      } catch {
        // Ignore read error when checking legacy YAML flag.
      }
      const { clearChapterDerivationStale } = await import('../db/chapterDerivationState');
      clearChapterDerivationStale(projectPath, chapterId, { forceRecordClear: hasLegacyYamlStale });
    }
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), projectPath, chapterId },
      'closure:re-extract-chapter sqlite derivationStale clear skipped',
    );
  }

  try {
    const { notifyUI } = await import('./toolNotify');
    notifyUI({ type: 'chapter:changed', projectPath, chapterId });
  } catch {
    // Headless unit test without BrowserWindow ignores notification.
  }
}

export const isAuditLoopCapErrorIpc = (error: string): boolean =>
  error.includes('loop cap') &&
  (error.includes('"route-agent"') || error.includes('"route-decide"'));
export const isDraftPauseNodeId = (nodeId: string | null | undefined): boolean =>
  nodeId === 'draft-writer-agent' || nodeId === 'draft-write';
export function resolveEscalateReviseDraftNodeId(snapshot?: {
  currentNodeId?: string | null;
  completedNodes?: readonly string[];
}): 'draft-write' | 'draft-writer-agent' {
  const cur = snapshot?.currentNodeId;
  if (
    cur === 'route-decide' ||
    cur === 'draft-write' ||
    snapshot?.completedNodes?.includes('brief-plan')
  )
    return 'draft-write';
  return !snapshot && /^(?:1|true)$/i.test(process.env.CLOSURE_CHAPTER_CHAIN_COMPACT?.trim() ?? '')
    ? 'draft-write'
    : 'draft-writer-agent';
}

/** Dispatch zero-tool adjudicator-agent and parse suggestion (degrades to null on error). */
async function dispatchAdjudicatorForIpc(
  runtime: ReturnType<typeof getAgentRuntime>,
  parentSessionId: string,
  summary: RunChapterChainSummary,
  chapterBrief: ChapterBrief | undefined,
): Promise<AdjudicationSuggestion | null> {
  // 裁决器不可用（旧 runtime 无此方法 / 未接线）→ graceful：返 null（D5）。
  if (typeof runtime.runAgentWithExplicitSystem !== 'function') return null;

  const vars: Record<string, string> = {
    chapterBrief: JSON.stringify(chapterBrief ?? {}),
    draftText: summary.draftText ?? '',
    escalateFindings: JSON.stringify(summary.escalateFindings ?? []),
  };
  try {
    const result = await runtime.runAgentWithExplicitSystem(
      parentSessionId,
      'adjudicator-agent',
      vars,
      { allowedTools: [] },
    );
    return parseAdjudication(result.content);
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'closure-chain-ipc: adjudicator dispatch failed → graceful skip adjudication',
    );
    return null;
  }
}

/** Compile selection revision intent via revision-optimizer-agent with code-built anchor. */
type RevisionOptimizerOutcome =
  | { status: 'ok'; intent: RevisionIntent }
  | { status: 'optimizer-unavailable' }
  | { status: 'dispatch-failed'; message: string }
  | { status: 'parse-failed'; contentLength: number };

const OPTIMIZER_RAW_LOG_CAP = 2000;

async function dispatchRevisionOptimizerForIpc(
  runtime: ReturnType<typeof getAgentRuntime>,
  input: CompileRevisionIntentInput,
): Promise<RevisionOptimizerOutcome> {
  if (typeof runtime.runAgentWithExplicitSystem !== 'function') {
    return { status: 'optimizer-unavailable' };
  }

  const vars: Record<string, string> = {
    selectedPassage: input.selectedPassage,
    userInstruction: input.userInstruction,
    chapterContext: input.chapterContext ?? '',
    auditFindings: input.auditFindings ?? '',
  };
  try {
    const result = await runtime.runAgentWithExplicitSystem(
      input.sessionId,
      'revision-optimizer-agent',
      vars,
      { allowedTools: [...UNIFIED_RETRIEVAL_TOOL_IDS, 'query_story'] },
    );
    const intent = parseRevisionIntent(result.content);
    if (!intent) {
      getLogger().warn(
        {
          sessionId: input.sessionId,
          contentLength: result.content.length,
          raw: result.content.slice(0, OPTIMIZER_RAW_LOG_CAP),
        },
        'closure:compile-revision-intent: revision-optimizer output failed RevisionIntent parse (raw truncated in log)',
      );
      return { status: 'parse-failed', contentLength: result.content.length };
    }
    const anchor = buildSelectionAnchor(
      input.draftText,
      input.selectedPassage,
      input.selectionFrom,
      input.selectionTo,
      input.anchorContextChars,
    );
    return { status: 'ok', intent: { ...intent, scope: { anchor } } };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    getLogger().warn(
      { sessionId: input.sessionId, err: message },
      'closure:compile-revision-intent: revision-optimizer dispatch failed → graceful null',
    );
    return { status: 'dispatch-failed', message };
  }
}

/** Handle escalate route according to policy.escalateMode (ask vs auto-trust). */
async function handleEscalateAutoTrust(
  runtime: ReturnType<typeof getAgentRuntime>,
  parentSessionId: string,
  summary: RunChapterChainSummary,
  policy: CheckpointPolicy,
  episodeId: string,
  chapterBrief: ChapterBrief | undefined,
  onAccept: (
    snapshot: { runId: string; artifacts: Record<string, unknown> },
    ctx: { nowISO: string },
  ) => ChapterAcceptResult,
  logTag: string,
  /** dogfood T1 Stage 6：auto-trust revise 的 redo 重跑同样流链事件（入口透传）。 */
  emitChainEvent?: (event: ChainStreamEvent) => void,
  projectPostWriteDepth?: PostWriteDepthAxis,
): Promise<{ summary: RunChapterChainSummary; autoTrustAction: 'accept' | 'revise' | null }> {
  if (policy.escalateMode !== 'auto-trust') {
    return { summary, autoTrustAction: null };
  }

  const adjudication = await dispatchAdjudicatorForIpc(
    runtime,
    parentSessionId,
    summary,
    chapterBrief,
  );
  if (!adjudication) {
    getLogger().warn(
      { parentSessionId },
      `${logTag}: auto-trust but adjudicator returned no suggestion → degrade (no silent accept)`,
    );
    return { summary, autoTrustAction: null };
  }

  if (adjudication.recommendation === 'accept') {
    if (summary.status === 'paused') {
      try {
        const acceptSummary = await runtime.runChapterChain(
          parentSessionId,
          {},
          {
            requirement: episodeId,
            onAccept,
            mode: policy,
            resume: { fromSnapshot: true },
            ...(projectPostWriteDepth ? { projectPostWriteDepth } : {}),
            ...(emitChainEvent ? { emitChainEvent } : {}),
          },
        );
        getLogger().info(
          {
            parentSessionId,
            recommendation: adjudication.recommendation,
            reason: adjudication.recommendationReason,
            resumedStatus: acceptSummary.status,
          },
          `${logTag}: auto-trust accept → resumed chain in-place (E segment runs, candidate produced on completion)`,
        );
        return { summary: acceptSummary, autoTrustAction: 'accept' };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        getLogger().warn(
          { err: msg, parentSessionId },
          `${logTag}: auto-trust accept resume failed → degrade (chain stays paused, no silent accept)`,
        );
        return { summary, autoTrustAction: null };
      }
    }
    getLogger().info(
      {
        parentSessionId,
        recommendation: adjudication.recommendation,
        reason: adjudication.recommendationReason,
      },
      `${logTag}: auto-trust accept → persisting chapter_accept per adjudicator recommendation`,
    );
    return { summary, autoTrustAction: 'accept' };
  }

  try {
    const snap =
      typeof runtime.getChainSnapshot === 'function'
        ? runtime.getChainSnapshot(parentSessionId)
        : undefined;
    const draftNodeId = resolveEscalateReviseDraftNodeId(snap);
    const redoSummary = await runtime.runChapterChain(
      parentSessionId,
      {},
      {
        requirement: episodeId,
        onAccept,
        mode: policy,
        resume: { fromSnapshot: true, redoFrom: draftNodeId },
        redo: { nodeId: draftNodeId, feedback: adjudication.analysis },
        ...(projectPostWriteDepth ? { projectPostWriteDepth } : {}),
        ...(emitChainEvent ? { emitChainEvent } : {}),
      },
    );
    getLogger().info(
      { parentSessionId, redoRoute: redoSummary.routeDecision?.decision },
      `${logTag}: auto-trust revise → redo chain rerun completed`,
    );
    return { summary: redoSummary, autoTrustAction: 'revise' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn(
      { err: msg, parentSessionId },
      `${logTag}: auto-trust revise redo failed → degrade to 4.6 escalate path (no silent accept)`,
    );
    return { summary, autoTrustAction: null };
  }
}

/** Archive legacy story-sync output verbatim as excluded/unverified native draft history. */
async function stageStorySyncFeedback(args: {
  patches: NovelStorySyncPayload['patches'];
  producerOutput?: NovelStorySyncPayload;
  runId: string;
  chapterId: string;
  projectPath: string;
  sessionId: string;
  permissionMode: SessionPermissionMode;
}): Promise<{ kind: 'draft'; draft: import('@closure/shared-contracts').WorkbenchDraftRef }> {
  // Legacy output becomes immutable native history, with no projection/application.
  // This main-only ingress establishes a real archive conversation before stub cleanup.
  if (!nativeDialoguePorts.archiveNativeWorkbenchLegacyReview)
    throw new Error('workbench-legacy-archive-unavailable');
  const draft = await nativeDialoguePorts.archiveNativeWorkbenchLegacyReview({
    projectPath: args.projectPath,
    originSessionId: args.sessionId,
    runId: args.runId,
    chapterId: args.chapterId,
    content: JSON.parse(
      JSON.stringify({
        patches: args.patches,
        permissionMode: args.permissionMode,
        ...(args.producerOutput ? { producerOutput: args.producerOutput } : {}),
      }),
    ),
  });
  return { kind: 'draft', draft };
}

/** Consume story-sync feedback when a resumed chapter chain reaches terminal completion. */
export async function applyStorySyncOnResume(args: {
  summary: RunChapterChainSummary;
  projectPath: string;
  sessionId: string;
  permissionMode: SessionPermissionMode;
  chapterId: string | undefined;
  autoTrustAccepted: boolean;
}): Promise<void> {
  const { summary, projectPath, sessionId, permissionMode, chapterId, autoTrustAccepted } = args;
  const syncPayload = summary.storySync;
  const patches = syncPayload?.patches ?? [];
  const hasSettingMd = Boolean(
    syncPayload?.settingMdPatches?.length || syncPayload?.failedSettingMdPatches?.length,
  );
  if (patches.length === 0 && !hasSettingMd) return;
  if (summary.status !== 'completed') return;
  const decision = summary.routeDecision?.decision;
  if (decision !== 'accept_as_truth' && !(decision === 'escalate_user' && autoTrustAccepted)) {
    return;
  }
  const resolvedCh = summary.chapter_accept?.chapterId ?? chapterId ?? syncPayload?.chapterId ?? '';
  if (hasSettingMd && syncPayload && isAuthorizedDirectWriteMode(permissionMode)) {
    await settleStorySyncSettingMdPatches(projectPath, resolvedCh, {
      ok: true,
      storySync: syncPayload,
    });
  }
  if (patches.length === 0) return;

  const staged = await stageStorySyncFeedback({
    patches,
    producerOutput: summary.storySync,
    runId: syncPayload?.runId ?? 'story-sync-resume',
    chapterId: resolvedCh,
    projectPath,
    sessionId,
    permissionMode,
  });
  summary.storySyncDraft = staged.draft;
}

interface ChapterAutoCreateContext {
  sessionId: string;
  episodeId: string;
  episodeOutlines?: ReadonlyArray<ResolvableEpisode>;
  novelChapters?: ReadonlyArray<ResolvableChapter>;
  directChapterId?: string;
  runId?: string;
}

async function acceptNativeChapterCandidate(
  projectPath: string,
  sessionId: string,
  candidate: ChapterAcceptArtifact,
  createPlan?: NonNullable<ReturnType<typeof planAutoCreateChapter>>,
): Promise<void> {
  // Historical IPC/checkpoint data is not an ordinary live author occurrence.
  // The internal sink requires the exact active original and therefore refuses it.
  await getAgentRuntime().runChapterAuthorAction(
    sessionId,
    {
      chapterId: candidate.chapterId,
      runId: candidate.runId,
      candidate: candidate.candidate,
      ...(candidate.storyDecisions ? { storyDecisions: candidate.storyDecisions } : {}),
      ...(createPlan ? { createPlan } : {}),
    },
    async () =>
      acceptNativeChapterCandidateHandler({
        projectDir: projectPath,
        sessionId,
        abort: new AbortController().signal,
        params: {
          chapterId: candidate.chapterId,
          runId: candidate.runId,
          candidate: candidate.candidate,
          ...(candidate.storyDecisions ? { storyDecisions: candidate.storyDecisions } : {}),
          ...(createPlan ? { createPlan } : {}),
        },
      }),
  );
  void import('../graphRag/applicationProduction')
    .then((m) =>
      m.scheduleBestEffortSdkNwmPostWriteRefresh({
        projectPath,
        reason: `accept_candidate:${candidate.chapterId}`,
      }),
    )
    .catch(() => undefined);
}

/** Persist chapter_accept (direct write or review envelope) and auto-create missing chapter file if configured. */
async function persistChapterAcceptIfNeeded(
  projectPath: string,
  summary: RunChapterChainSummary,
  acceptSkipReason: ChapterAcceptSkipReason | undefined,
  logTag: string,
  autoTrustAccept = false,
  mode: 'direct' | 'review' = 'direct',
  autoCreate?: ChapterAutoCreateContext,
): Promise<void> {
  // ── #107 R1.1 前置：no-chapter 自动建章（判定 + 建文件 + envelope 补产）──
  // skipReason 兜底 'no-chapter'（mirror describeAcceptSkip 调用点兜底：mock / paused-resume continue
  // 路径闭包未跑但 chapter_accept 缺 + accept/escalate 终态，现实就是章未注册）。no-draft 明确排除。
  let autoCreated = false;
  if (
    !summary.chapter_accept &&
    (acceptSkipReason ?? 'no-chapter') === 'no-chapter' &&
    autoCreate
  ) {
    const plan = planAutoCreateChapter({
      episodeId: autoCreate.episodeId,
      ...(autoCreate.episodeOutlines ? { episodeOutlines: autoCreate.episodeOutlines } : {}),
      ...(autoCreate.novelChapters ? { novelChapters: autoCreate.novelChapters } : {}),
      ...(autoCreate.directChapterId ? { directChapterId: autoCreate.directChapterId } : {}),
      ...(summary.draftTitle !== undefined ? { title: summary.draftTitle } : {}),
    });
    if (plan && summary.draftText !== undefined) {
      try {
        const createContent =
          mode === 'direct'
            ? autoCreatedChapterFileContent(plan, summary.draftText)
            : autoCreatedChapterFileContent(plan);
        const createRunId = autoCreate.runId ?? summary.storySync?.runId;
        if (!createRunId) throw new Error('native-chapter-operation:author-run-unavailable');
        await getAgentRuntime().runChapterAuthorAction(
          autoCreate.sessionId,
          {
            chapterId: plan.stem,
            runId: createRunId,
            candidate: { title: plan.title, content: createContent },
          },
          async (occurrence) =>
            withProjectLock(projectPath, async () => {
              await occurrence.assertCurrent();
              const source = currentNativeToolOccurrence();
              if (
                !source ||
                source.occurrenceKey !== occurrence.occurrenceKey ||
                nativeSourceHash(source.operation) !== nativeSourceHash(occurrence.operation)
              ) {
                throw new Error('native-chapter-operation:author-occurrence-unavailable');
              }
              const relativePath = `chapters/${plan.stem}.md`;
              const target = path.resolve(projectPath, relativePath);
              assertWithinProject(projectPath, target);
              const beforeDocument = readNativeChapterProjectDocumentWithSha(projectPath);
              const beforeProject = beforeDocument.doc;
              const beforeFile = readNativeConsumedFile(target, projectPath);
              const beforeBytes = beforeFile.bytes;
              const written = await chapterWriteHandler({
                params: { chapterId: plan.stem, content: createContent },
                projectDir: projectPath,
                sessionId: autoCreate.sessionId,
                abort: new AbortController().signal,
              });
              await occurrence.assertCurrent();
              const afterDocument = readNativeChapterProjectDocumentWithSha(projectPath);
              const afterProject = afterDocument.doc;
              const afterFile = readNativeConsumedFile(target, projectPath);
              if (afterFile.bytes === null)
                throw new Error('native-chapter-operation:created-file-unavailable');
              const afterBytes = afterFile.bytes;
              const unchanged =
                beforeBytes !== null &&
                beforeBytes.equals(afterBytes) &&
                nativeSourceHash(beforeProject) === nativeSourceHash(afterProject);
              if (
                unchanged &&
                written.effectEvidence === undefined &&
                written.metadata?.existedBefore === true &&
                written.metadata.previousContent === beforeBytes?.toString('utf8')
              ) {
                return {
                  ...written,
                  metadata: {
                    ...written.metadata,
                    nativeLeafDisposition: { status: 'failed-no-effect' },
                  },
                };
              }
              const mutation = nativeChapterCandidateMutation({
                chapterId: plan.stem,
                relativePath,
                before: {
                  project: beforeProject,
                  fileBytes: beforeBytes,
                  fileSource: beforeFile.source,
                },
                after: {
                  project: afterProject,
                  fileBytes: afterBytes,
                  fileSource: afterFile.source,
                },
                document: { before: beforeDocument, after: afterDocument },
              });
              const reported = nativeChapterSourceMutationSchema.safeParse(
                written.metadata?.nativeChapterSourceMutation,
              );
              if (
                written.effectEvidence?.adapter !== SHELL_EFFECT_EVIDENCE_ADAPTER ||
                written.effectEvidence.applied !== true ||
                written.effectEvidence.verifiedBy !== 'chapter_write' ||
                !reported.success ||
                nativeSourceHash(reported.data) !== nativeSourceHash(mutation)
              ) {
                throw new Error('native-chapter-operation:author-create-transition-unavailable');
              }
              return {
                ...written,
                metadata: {
                  ...written.metadata,
                  nativeChapterSourceMutation: mutation,
                  nativeLeafDisposition: {
                    status: 'confirmed',
                    evidence: {
                      kind: 'native-chapter-source-mutation',
                      version: 1,
                      operation: occurrence.operation,
                      occurrenceKey: occurrence.occurrenceKey,
                      toolId: occurrence.toolId,
                      paramsHash: occurrence.paramsHash,
                      manifestRevision: occurrence.manifestRevision,
                      mutation,
                    },
                  },
                },
              };
            }),
          'create',
        );
        autoCreated = true;
        // envelope 补产（onAccept 已在链内同步调用过不可重入，入口层组装——directChapterId=stem 语义）。
        // storyDecisions 补产（R1.1c 不降级）：summary.routeDecision.deviation 投影 + 单源构造器。
        const autoStoryDecisions = buildAcceptStoryDecisions({
          routeDecision: summary.routeDecision,
          episodeId: autoCreate.episodeId,
          runId: createRunId,
          nowISO: new Date().toISOString(),
        });
        const envelope: ChapterAcceptArtifact = {
          chapterId: plan.stem,
          candidate: {
            title: plan.title,
            // 完整文件形态（frontmatter+标题+正文）：review 档人审 accept 落盘整体覆盖写——body-only
            // 候选会把 frontmatter 连 order 抹掉 → 派生重排错位（#107 最高风险事故）。
            content: autoCreatedChapterFileContent(plan, summary.draftText),
            ...(summary.draftWordCount !== undefined ? { wordCount: summary.draftWordCount } : {}),
          },
          runId: createRunId,
          ...(autoStoryDecisions && autoStoryDecisions.length > 0
            ? { storyDecisions: autoStoryDecisions }
            : {}),
        };
        summary.chapter_accept = envelope;
        getLogger().info(
          {
            projectPath,
            episodeId: autoCreate.episodeId,
            stem: plan.stem,
            episodeIndex: plan.episodeIndex,
            mode,
          },
          `${logTag}: #107 auto-created chapter file（no-chapter 救场；frontmatter order = 登记载体，磁盘派生注册自动闭环）`,
        );
      } catch (autoErr) {
        // graceful：建文件失败不 fail resume/run——维持现状告警（describeAcceptSkip 文案指路手建）。
        getLogger().warn(
          {
            err: autoErr instanceof Error ? autoErr.message : String(autoErr),
            projectPath,
            episodeId: autoCreate.episodeId,
          },
          `${logTag}: #107 auto-create chapter file failed → graceful（维持现状告警，不建）`,
        );
      }
    } else if (plan) {
      getLogger().info(
        { projectPath, episodeId: autoCreate.episodeId, stem: plan.stem },
        `${logTag}: #107 auto-create skipped — summary 无 draftText（候选无法组装）`,
      );
    }
  }

  const isEscalate = summary.routeDecision?.decision === 'escalate_user';
  const normalizedSummaryCandidates = normalizeCandidateTitles(
    (summary as { candidateTitles?: unknown }).candidateTitles,
  );
  if (normalizedSummaryCandidates.length > 0) {
    (summary as { candidateTitles?: string[] }).candidateTitles = normalizedSummaryCandidates;
  }
  if (summary.chapter_accept && (!isEscalate || autoTrustAccept)) {
    const ca = summary.chapter_accept;
    if (mode === 'review') {
      // #93 P0-2：review 档不落盘——envelope 随 summary 返 UI 进 pendingPatch（PatchReview accept 后经
      // applyAgentFieldPatch → acceptChapterCandidateCore 落 chapters/，与 leader 路径同一收口）。
      // P1-9：suggest/review 返回包完整保留 candidateTitles，并在章已登记时同步元数据供胶囊栏消费。
      if (normalizedSummaryCandidates.length > 0) {
        await persistCandidateTitlesForChapter(
          projectPath,
          ca.chapterId,
          normalizedSummaryCandidates,
        );
      }
      getLogger().info(
        {
          projectPath,
          chapterId: ca.chapterId,
          runId: ca.runId,
          autoCreated,
          candidateTitlesCount: normalizedSummaryCandidates.length,
        },
        `${logTag}: chapter_accept envelope 返 UI 人审（review 档不直落——mirror write_chapter metadata 路径）`,
      );
      return;
    }
    try {
      // CR-4.1-03：acceptChapterCandidate 经 withProjectLock 串行化（mirror fieldSyncIpc field:apply-agent-patch）。
      // **return promise**：async 落盘异常经 withProjectLock 的 await 传到本 try/catch——块体语句形态
      // 会弃 promise 致 rejection 漂浮 unhandled（下方 catch 的 autoCreated 容忍分支永不触发）。
      if (!autoCreate) throw new Error('native-chapter-operation:author-session-unavailable');
      const createPlan = autoCreated
        ? planAutoCreateChapter({
            episodeId: autoCreate.episodeId,
            ...(autoCreate.episodeOutlines ? { episodeOutlines: autoCreate.episodeOutlines } : {}),
            ...(autoCreate.novelChapters ? { novelChapters: autoCreate.novelChapters } : {}),
            ...(ca.candidate.title ? { title: ca.candidate.title } : {}),
          })
        : undefined;
      await acceptNativeChapterCandidate(
        projectPath,
        autoCreate.sessionId,
        ca,
        createPlan ?? undefined,
      );
      await persistCandidateTitlesForChapter(
        projectPath,
        ca.chapterId,
        (summary as { candidateTitles?: string[] }).candidateTitles,
      );
      // #93 P0-2：落盘去向标记（UI 据此免二次 stage——envelope 在但已落，stage 会双写）。
      summary.chapterPersisted = true;
      getLogger().info(
        { projectPath, chapterId: ca.chapterId, runId: ca.runId, autoTrustAccept },
        `${logTag}: chapter candidate persisted${autoTrustAccept ? ' (auto-trust accept)' : ''}`,
      );
    } catch (persistErr) {
      const pmsg = persistErr instanceof Error ? persistErr.message : String(persistErr);
      if (autoCreated) {
        // #107 R1.1 容忍：direct 车道刚建的文件注册滞后（renderer 派生 300ms debounce 未至）→
        // acceptChapterCandidate 找不到章必 throw——**文件即落点**（含全文 + frontmatter order），
        // 注册等 app 打开项目后由派生补上（与 #107 救场实录一致）；storyDecisions 随下次注册补登。
        // chapterPersisted=true 告知 UI 正文已落（免二次 stage）。
        summary.chapterPersisted = true;
        summary.errors = [...summary.errors, `chapter acceptance incomplete: ${pmsg}`];
        getLogger().info(
          { projectPath, chapterId: ca.chapterId, err: pmsg },
          `${logTag}: chapter meta persist tolerated — #107 auto-created file is the landing point（注册滞后，派生后补）`,
        );
      } else {
        getLogger().error(
          { err: pmsg, projectPath, chapterId: ca.chapterId },
          `${logTag}: chapter candidate persistence failed`,
        );
        summary.errors = [...summary.errors, `chapter persist failed: ${pmsg}`];
      }
    }
  } else if (isEscalate && !autoTrustAccept) {
    if (mode === 'review') {
      // #93 P0-2：review 档 escalate——有候选则随 summary 返 UI（PatchReview accept=接受为真相 / reject=改稿，
      // mirror write_chapter 4.6 呈现语义）；无候选才 errors 告知（UI 终态 toast 消费，不静默）。
      if (summary.chapter_accept && normalizedSummaryCandidates.length > 0) {
        await persistCandidateTitlesForChapter(
          projectPath,
          summary.chapter_accept.chapterId,
          normalizedSummaryCandidates,
        );
      }
      if (!summary.chapter_accept) {
        summary.errors = [
          ...summary.errors,
          `灰区上发：无章节候选（${describeAcceptSkip(acceptSkipReason ?? 'no-chapter')}）——无法落盘，请在对话中裁决处理`,
        ];
      }
      return;
    }
    getLogger().info(
      {
        projectPath,
        hasChapterAccept: !!summary.chapter_accept,
        autoCreated,
        findingsCount: summary.escalateFindings?.length ?? 0,
      },
      `${logTag}: escalate → not persisting chapter_accept (dogfood no adjudication UI); summary returned`,
    );
    summary.errors = [
      ...(summary.errors ?? []),
      autoCreated
        ? '灰区裁决：自动建章文件已落盘（#107），章节元数据待注册后补——裁决信息在 escalateFindings'
        : '灰区裁决：chapter_accept 候选未落盘（dogfood IPC 无裁决 UI）；正文在 summary.draftText，裁决信息在 escalateFindings',
    ];
  } else if (summary.routeDecision?.decision === 'accept_as_truth') {
    summary.errors = [
      ...summary.errors,
      `accept 未持久化——${describeAcceptSkip(acceptSkipReason ?? 'no-chapter')}`,
    ];
  }
}

function makeChainEventSender(
  getWin: (() => BrowserWindow | null) | undefined,
  sessionId: string,
  projectPath: string,
): ((event: ChainStreamEvent) => void) | undefined {
  if (!getWin) return undefined;
  return (event) => {
    try {
      getWin()?.webContents.send('agent:stream-event', { ...event, sessionId, projectPath });
    } catch {
      // Window may have been closed（mirror agentIpc sendEvent 守卫）
    }
  };
}

/** A later derived/checkpoint failure cannot erase a confirmed body write. The
 * durable candidate selects the existing receipt; neither projection grants a write. */
async function manualChapterSavedFact(
  author: import('@closure/shared-contracts').PiNativeManualChapterAuthorRef,
): Promise<Pick<RunChapterChainSummary, 'chapterPersisted' | 'errors'>> {
  try {
    const view = readNativeManualChapterDetached(
      author.operation,
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
      author,
    );
    const snapshot = view?.checkpoint?.snapshot as
      | { artifacts?: Record<string, unknown> }
      | undefined;
    const artifacts = snapshot?.artifacts;
    const candidate = artifacts?.chapter_accept as ChapterAcceptArtifact | undefined;
    const landing = artifacts?.native_manual_pre_extraction_landing as
      | { candidate?: unknown }
      | undefined;
    if (!view || !candidate || !landing) return { errors: [] };
    if (nativeSourceHash(landing.candidate) !== nativeSourceHash(candidate))
      throw new Error('native-manual-chapter-earlier-candidate-mismatch');
    const receipt = await readNativeManualChapterLandingDetached(
      {
        author,
        params: {
          chapterId: candidate.chapterId,
          runId: candidate.runId,
          candidate: candidate.candidate,
          ...(candidate.storyDecisions?.length ? { storyDecisions: candidate.storyDecisions } : {}),
          ...(view.createPlan
            ? { createPlan: view.createPlan, episodeId: view.request.episodeId }
            : {}),
        },
      },
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
    );
    if (!receipt) throw new Error('native-manual-chapter-earlier-receipt-unavailable');
    return { chapterPersisted: true, errors: [] };
  } catch (error) {
    return { errors: [error instanceof Error ? error.message : String(error)] };
  }
}

let registeredResumeChapterChainHandler:
  | ((event: IpcMainInvokeEvent, input: ResumeChapterChainInput) => Promise<RunChapterChainSummary>)
  | null = null;

export async function invokeResumeChapterChain(
  event: IpcMainInvokeEvent,
  input: ResumeChapterChainInput,
): Promise<RunChapterChainSummary> {
  if (!registeredResumeChapterChainHandler) {
    return { status: 'error', errors: ['closure-chain-ipc-not-registered'] };
  }
  return registeredResumeChapterChainHandler(event, input);
}

export async function checkResumeChapterChainAuthority(
  projectPath: string,
  sessionId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    if (
      !nativeDialoguePorts.readNativeWorkbench ||
      !nativeDialoguePorts.readNativeWorkbenchPolicy
    ) {
      return { ok: false, error: 'authority-revoked:native-authority-unavailable' };
    }
    const raw = await nativeDialoguePorts.readNativeWorkbench({ projectPath, sessionId });
    if (raw === undefined) {
      return { ok: false, error: 'authority-revoked:discussion-mode' };
    }
    const actual = workbenchAuthoritySchema.parse(raw);
    const policy = await nativeDialoguePorts.readNativeWorkbenchPolicy({ projectPath, sessionId });
    if (actual.sessionId !== sessionId) {
      return { ok: false, error: 'authority-revoked:session-mismatch' };
    }
    if (actual.state === 'discussion' || policy === 'discussion') {
      return { ok: false, error: 'authority-revoked:discussion-mode' };
    }
    if (actual.grant?.revokedAtMs !== undefined) {
      return { ok: false, error: 'authority-revoked:grant-revoked' };
    }
    if (actual.state !== 'execution' || !actual.grant || policy !== 'execution') {
      return {
        ok: false,
        error: `authority-revoked:${actual.state || policy || 'execution-required'}`,
      };
    }
    return { ok: true };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('workbench-session-not-found') || msg.includes('discussion')) {
      return { ok: false, error: 'authority-revoked:discussion-mode' };
    }
    return { ok: false, error: `authority-revoked:${msg}` };
  }
}

export const checkPreWriteReadinessInputSchema = z
  .object({
    projectPath: z.string().min(1),
    episodeId: z.string().min(1),
    chapterId: z.string().optional(),
    chapterBrief: chapterBriefSchema.optional(),
    targetChapterNumber: z.number().int().positive().optional(),
    outlineDepth: outlineDepthAxisSchema.optional(),
    skipReadinessValve: z.boolean().optional(),
    protagonistCardId: z.string().min(1).optional(),
    povCharacterIds: z.array(z.string().min(1)).optional(),
    explicitSkippedChapters: z.array(z.number().int().positive()).optional(),
    previousChapterProseLanded: z.boolean().optional(),
    previousChapterSkipped: z.boolean().optional(),
    usesSystemPanel: z.boolean().optional(),
  })
  .strict();

export type CheckPreWriteReadinessInput = z.infer<typeof checkPreWriteReadinessInputSchema>;

export interface PreWriteReadinessIpcResult extends PreWriteValveResult {
  items: PreWriteCheckResult[];
  remediation: {
    autoRemediable: PreWriteFailedCheck[];
    requiresAuthorInput: PreWriteFailedCheck[];
  };
}

const runChapterChainExtendedInputSchema = runChapterChainInputSchema.extend({
  /**
   * Distinguishes AI draft automation (`ai_draft`, strictly gated by `PreWriteReadinessValve`
   * before any chapter `.md` auto-creation or model work) from manual author intake (`manual_author`
   * or omitted native manual intake where the author directly drives chapter authoring).
   */
  launchMode: z.enum(['manual_author', 'ai_draft']).optional(),
  outlineDepth: outlineDepthAxisSchema.optional(),
  skipReadinessValve: z.boolean().optional(),
  enforceReadinessValve: z.boolean().optional(),
});

function sanitizeValveCheckTools<T extends { suggestedTools: string[] }>(check: T): T {
  const mapTool = (t: string) =>
    t === 'write_chapter_brief'
      ? 'write_chapter'
      : t === 'backfill_world_state'
        ? 'write_world_events'
        : t;
  const normalized = [...new Set(check.suggestedTools.map(mapTool))];
  return normalized.length === check.suggestedTools.length &&
    normalized.every((t, i) => t === check.suggestedTools[i])
    ? check
    : { ...check, suggestedTools: normalized };
}
function toPreWriteReadinessResult(valve: PreWriteValveResult): PreWriteReadinessIpcResult {
  const checks = valve.checks.map(sanitizeValveCheckTools);
  const failedChecks = valve.failedChecks.map(sanitizeValveCheckTools);
  const autoRemediableChecks = valve.autoRemediableChecks.map(sanitizeValveCheckTools);
  const authorInputChecks = valve.authorInputChecks.map(sanitizeValveCheckTools);
  return {
    ...valve,
    checks,
    failedChecks,
    autoRemediableChecks,
    authorInputChecks,
    items: checks,
    remediation: { autoRemediable: autoRemediableChecks, requiresAuthorInput: authorInputChecks },
  };
}
export async function evaluateProjectPreWriteReadiness(
  projectPath: string,
  options: Omit<CheckPreWriteReadinessInput, 'projectPath'>,
): Promise<PreWriteReadinessIpcResult> {
  const { loadProject } = await import('../sync');
  const rawDoc = loadProject(projectPath) as Record<string, unknown> | null;
  if (rawDoc && !isShowcaseSandboxTarget({ projectDir: projectPath })) {
    recordStorySyncProjectDocBaseline(projectPath, rawDoc);
  }
  if (!rawDoc || typeof rawDoc !== 'object') {
    const failedItem: PreWriteFailedCheck = {
      domain: 'book_foundation',
      checkId: 'project.document_readable',
      passed: false,
      remediationTrack: 'requires_author_input',
      summaryZh: '项目设定文件缺失或无法解析（project.yaml），无法执行写前总阀门检查。',
      suggestedTools: [],
      authorQuestionHint: '请确认项目目录有效且 project.yaml 可读。',
    };
    return {
      passed: false,
      nextAction: 'ASK_AUTHOR_ONLY',
      checks: [failedItem],
      items: [failedItem],
      failedChecks: [failedItem],
      autoRemediableChecks: [],
      authorInputChecks: [failedItem],
      summaryZh: failedItem.summaryZh,
      remediation: { autoRemediable: [], requiresAuthorInput: [failedItem] },
    };
  }

  const writingRulesPath = path.join(projectPath, 'settings', 'writing-rules.json');
  const writingRulesInitialized = existsSync(writingRulesPath);
  const writingRules = readWritingRulesSync(projectPath) ?? undefined;
  const styleMdPath = path.join(projectPath, 'settings', 'style.md');
  const styleMdText = (() => {
    try {
      return existsSync(styleMdPath)
        ? readFileSync(styleMdPath, 'utf-8')
            .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
            .trim()
        : '';
    } catch {
      return '';
    }
  })();
  const writingStyleEstablished = isWritingStyleEstablished(writingRules, styleMdText);

  const novelObj = (rawDoc.novel && typeof rawDoc.novel === 'object' ? rawDoc.novel : undefined) as
    | { chapters?: unknown[]; story_decisions?: unknown[] }
    | undefined;
  const rawChapters = Array.isArray(novelObj?.chapters)
    ? (novelObj!.chapters as Array<Record<string, unknown>>)
    : [];
  const rawEpisodes = Array.isArray(rawDoc.episode_outlines)
    ? (rawDoc.episode_outlines as Array<Record<string, unknown>>)
    : [];
  const resolvedEpId =
    options.chapterId && !options.episodeId
      ? (resolveEpisodeIdForChapter(
          rawEpisodes as never,
          rawChapters as never,
          options.chapterId,
        ) ?? options.episodeId)
      : options.episodeId;

  const worldSetting = rawDoc.world_setting as Record<string, unknown> | undefined;
  const atlasPath = path.join(projectPath, 'maps', 'atlas.json');
  let atlasWorkspace: PreWriteValveInput['atlasWorkspace'];
  const atlasFilePresent = existsSync(atlasPath);
  if (atlasFilePresent) {
    try {
      const metaId = (rawDoc.meta as { id?: string } | undefined)?.id ?? 'project';
      const parsedAtlas = readAtlasDocument(readFileSync(atlasPath, 'utf-8'), metaId);
      if (parsedAtlas.status === 'ok') {
        atlasWorkspace = parsedAtlas.workspace;
      }
    } catch {
      // Unreadable atlas leaves atlasWorkspace undefined so validator catches uninitialized state.
    }
  }
  const atlasEnabled = atlasFilePresent || worldSetting?.atlas_enabled === true;

  let projectId: string | undefined;
  try {
    projectId = getProject(path.resolve(projectPath))?.projectId;
  } catch {
    projectId = undefined;
  }
  const summaries = projectId ? listChapterSummaries(projectId) : [];
  const summaryByEpisode = new Map(summaries.map((row) => [row.episodeId, row]));
  const staleSummaryEpisodeIds: string[] = [];
  for (const row of summaries) {
    if (
      typeof row.summary.degradedNote === 'string' &&
      row.summary.degradedNote.includes(MENTION_SYNOPSIS_STALE_NOTE)
    ) {
      staleSummaryEpisodeIds.push(row.episodeId);
    }
  }

  const priorDraftedChapters: Array<{
    chapterNumber: number;
    episodeId?: string;
    hasProse: boolean;
    hasFreshSummary: boolean;
    hasFreshWorldExtraction: boolean;
  }> = [];
  for (let i = 0; i < rawChapters.length; i++) {
    const ch = rawChapters[i];
    const chId = typeof ch.id === 'string' ? ch.id : '';
    const chapterNumber = typeof ch.sort_order === 'number' ? ch.sort_order + 1 : i + 1;
    const epId = chId
      ? resolveEpisodeIdForChapter(rawEpisodes as never, rawChapters as never, chId)
      : undefined;
    const sections = Array.isArray(ch.sections)
      ? (ch.sections as Array<{ content_file?: unknown }>)
      : [];
    const hasProse = sections.some((sec) => {
      if (typeof sec?.content_file !== 'string' || !sec.content_file.trim()) return false;
      const abs = path.resolve(projectPath, sec.content_file);
      if (!existsSync(abs)) return false;
      try {
        return readFileSync(abs, 'utf-8').trim().length > 0;
      } catch {
        return false;
      }
    });
    const summaryRow = epId ? summaryByEpisode.get(epId) : undefined;
    const isStale = Boolean(
      typeof summaryRow?.summary.degradedNote === 'string' &&
        summaryRow.summary.degradedNote.includes(MENTION_SYNOPSIS_STALE_NOTE),
    );
    priorDraftedChapters.push({
      chapterNumber,
      ...(epId ? { episodeId: epId } : {}),
      hasProse,
      hasFreshSummary: Boolean(summaryRow) && !isStale,
      hasFreshWorldExtraction: Boolean(summaryRow) && !isStale,
    });
  }

  const fieldMeta = (
    rawDoc.field_metadata && typeof rawDoc.field_metadata === 'object'
      ? rawDoc.field_metadata
      : undefined
  ) as Record<string, { stale?: boolean } | undefined> | undefined;
  const outlineMirrorStale = Boolean(fieldMeta?.outline_v2?.stale || fieldMeta?.outline?.stale);
  const creativeBrief = rawDoc.creative_brief as PreWriteValveInput['creativeBrief'] | undefined;
  const outlineDepth =
    options.outlineDepth ??
    (rawDoc.outline_depth as PreWriteValveInput['outlineDepth']) ??
    ((creativeBrief as Record<string, unknown> | undefined)
      ?.outline_depth as PreWriteValveInput['outlineDepth']);

  const valve = evaluatePreWriteReadinessValve({
    targetEpisodeId: resolvedEpId,
    ...(options.targetChapterNumber !== undefined
      ? { targetChapterNumber: options.targetChapterNumber }
      : {}),
    ...(outlineDepth ? { outlineDepth } : {}),
    ...(options.skipReadinessValve !== undefined
      ? { skipReadinessValve: options.skipReadinessValve }
      : {}),
    ...(creativeBrief ? { creativeBrief } : {}),
    ...(worldSetting ? { worldSetting: worldSetting as PreWriteValveInput['worldSetting'] } : {}),
    ...(rawDoc.outline_v2
      ? { outlineV2: rawDoc.outline_v2 as PreWriteValveInput['outlineV2'] }
      : {}),
    ...(rawEpisodes.length
      ? { episodeOutlines: rawEpisodes as unknown as PreWriteValveInput['episodeOutlines'] }
      : {}),
    ...(rawDoc.scene_graph
      ? { sceneGraph: rawDoc.scene_graph as PreWriteValveInput['sceneGraph'] }
      : {}),
    ...(Array.isArray(rawDoc.asset_cards)
      ? { assetCards: rawDoc.asset_cards as PreWriteValveInput['assetCards'] }
      : {}),
    ...(options.chapterBrief ? { chapterBrief: options.chapterBrief } : {}),
    ...(options.protagonistCardId ? { protagonistCardId: options.protagonistCardId } : {}),
    ...(options.povCharacterIds ? { povCharacterIds: options.povCharacterIds } : {}),
    writingRulesInitialized,
    ...(writingRules ? { writingRules } : {}),
    writingStyleEstablished,
    hasExistingChapters: priorDraftedChapters.some((c) => c.hasProse),
    outlineMirrorStale,
    ...(atlasEnabled ? { atlasEnabled: true } : {}),
    ...(atlasWorkspace ? { atlasWorkspace } : {}),
    ...(options.usesSystemPanel !== undefined ? { usesSystemPanel: options.usesSystemPanel } : {}),
    ...(options.previousChapterProseLanded !== undefined
      ? { previousChapterProseLanded: options.previousChapterProseLanded }
      : {}),
    ...(options.previousChapterSkipped !== undefined
      ? { previousChapterSkipped: options.previousChapterSkipped }
      : {}),
    ...(options.explicitSkippedChapters
      ? { explicitSkippedChapters: options.explicitSkippedChapters }
      : {}),
    ...(priorDraftedChapters.length ? { priorDraftedChapters } : {}),
    ...(staleSummaryEpisodeIds.length ? { staleSummaryEpisodeIds } : {}),
    ...(Array.isArray(novelObj?.story_decisions)
      ? { storyDecisions: novelObj!.story_decisions as PreWriteValveInput['storyDecisions'] }
      : {}),
  });

  return toPreWriteReadinessResult(valve);
}

export function registerClosureChainIpc(
  getWin?: () => BrowserWindow | null,
  captureProject?: (
    event: IpcMainInvokeEvent | undefined,
    project: unknown,
  ) => CapturedNativeProjectAuthorization,
) {
  registerGuardedIpc<[unknown], PreWriteReadinessIpcResult>('closure:check-prewrite-readiness', {
    frame: 'main',
    handler: async (event, rawInput: unknown): Promise<PreWriteReadinessIpcResult> => {
      const parsed = checkPreWriteReadinessInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        const invalidItem: PreWriteFailedCheck = {
          domain: 'book_foundation',
          checkId: 'input.valid',
          passed: false,
          remediationTrack: 'requires_author_input',
          summaryZh: `写前总阀门参数校验失败：${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
          suggestedTools: [],
        };
        return {
          passed: false,
          nextAction: 'ASK_AUTHOR_ONLY',
          checks: [invalidItem],
          items: [invalidItem],
          failedChecks: [invalidItem],
          autoRemediableChecks: [],
          authorInputChecks: [invalidItem],
          summaryZh: invalidItem.summaryZh,
          remediation: { autoRemediable: [], requiresAuthorInput: [invalidItem] },
        };
      }
      assertSenderBoundToProject(event, {
        projectDir: parsed.data.projectPath,
        channel: 'closure:check-prewrite-readiness',
      });
      try {
        assertSafePath(parsed.data.projectPath);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const pathItem: PreWriteFailedCheck = {
          domain: 'book_foundation',
          checkId: 'project.safe_path',
          passed: false,
          remediationTrack: 'requires_author_input',
          summaryZh: `项目路径安全校验失败：${reason}`,
          suggestedTools: [],
        };
        return {
          passed: false,
          nextAction: 'ASK_AUTHOR_ONLY',
          checks: [pathItem],
          items: [pathItem],
          failedChecks: [pathItem],
          autoRemediableChecks: [],
          authorInputChecks: [pathItem],
          summaryZh: pathItem.summaryZh,
          remediation: { autoRemediable: [], requiresAuthorInput: [pathItem] },
        };
      }
      return evaluateProjectPreWriteReadiness(parsed.data.projectPath, parsed.data);
    },
  });

  registerGuardedIpc<[RunChapterChainInput], RunChapterChainSummary>('closure:run-chapter-chain', {
    frame: 'main',
    extractSandboxTarget: (input) => ({
      projectPath: (input as { projectPath?: unknown } | null | undefined)?.projectPath,
    }),
    handler: async (event, input: RunChapterChainInput): Promise<RunChapterChainSummary> => {
      assertNotShowcaseSandboxBilling({
        projectPath: (input as { projectPath?: unknown } | null | undefined)?.projectPath,
        event,
      });
      const parsed = runChapterChainExtendedInputSchema.safeParse(input);
      if (!parsed.success)
        return {
          status: 'error',
          errors: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
        };
      let association: CapturedNativeProjectAuthorization;
      try {
        if (!captureProject) throw new Error('native-manual-chapter-project-capture-unavailable');
        association = captureProject(event, parsed.data.projectPath);
      } catch (error) {
        if (isShowcaseSandboxReadonlyError(error)) throw error;
        return {
          status: 'error',
          errors: [error instanceof Error ? error.message : String(error)],
        };
      }
      assertNotShowcaseSandboxBilling({ projectPath: association.projectPath, event });
      try {
        assertWritableSafePath(association.projectPath);
      } catch (error) {
        if (isShowcaseSandboxReadonlyError(error)) throw error;
        return {
          status: 'error',
          errors: [error instanceof Error ? error.message : String(error)],
        };
      }
      // Enforce pre-write readiness valve for AI draft launches before creating files or running models.
      const shouldEnforceReadinessValve =
        !parsed.data.skipReadinessValve &&
        (parsed.data.launchMode === 'ai_draft' || parsed.data.enforceReadinessValve === true);
      if (shouldEnforceReadinessValve) {
        const readiness = await evaluateProjectPreWriteReadiness(association.projectPath, {
          episodeId: parsed.data.episodeId,
          ...(parsed.data.chapterId ? { chapterId: parsed.data.chapterId } : {}),
          ...(parsed.data.chapterBrief ? { chapterBrief: parsed.data.chapterBrief } : {}),
          ...(parsed.data.outlineDepth ? { outlineDepth: parsed.data.outlineDepth } : {}),
        });
        if (!readiness.passed) {
          return {
            status: 'blocked',
            errors: [
              readiness.summaryZh,
              ...readiness.authorInputChecks.map(
                (c) => `[requires_author_input] ${c.checkId}: ${c.summaryZh}`,
              ),
              ...readiness.autoRemediableChecks.map(
                (c) => `[auto_remediable_by_leader] ${c.checkId}: ${c.summaryZh}`,
              ),
            ],
            readinessValve: readiness,
          } as RunChapterChainSummary & { readinessValve: PreWriteReadinessIpcResult };
        }
      }
      const request = {
        projectPath: association.projectPath,
        actionId: parsed.data.actionId,
        episodeId: parsed.data.episodeId,
        ...(parsed.data.chapterBrief ? { chapterBrief: parsed.data.chapterBrief } : {}),
        ...(parsed.data.chapterId ? { chapterId: parsed.data.chapterId } : {}),
        ...(parsed.data.sceneIds ? { sceneIds: parsed.data.sceneIds } : {}),
        ...(parsed.data.readContext ? { readContext: parsed.data.readContext } : {}),
      };
      const operation = manualChapterOperation(request.projectPath, request.actionId);
      const prior = readNativeManualChapterDetached(operation, DEFAULT_NATIVE_DIALOGUE_ACTOR);
      if (prior) {
        if (nativeSourceHash(prior.request) !== nativeSourceHash(request))
          return { status: 'error', errors: ['native-manual-chapter-action-conflict'] };
        const savedFact = await manualChapterSavedFact(prior.author);
        const snapshot = prior.checkpoint?.snapshot as
          | import('@closure/desktop-agent').RunSnapshot
          | undefined;
        return {
          ...(snapshot
            ? summarizeRunSnapshot(snapshot, {
                pausedStage: isDraftPauseNodeId(snapshot.currentNodeId) ? 'draft' : undefined,
              })
            : {}),
          ...savedFact,
          status: prior.cancelled ? 'aborted' : prior.result ? 'retained' : 'recovery',
          manualAuthor: prior.author,
          runId: prior.checkpoint?.ref.runId,
          errors: [
            '原任务与完整候选保留在原生记录中。本次读取不会自动重跑、恢复旧授权或重复未知效果。',
            ...savedFact.errors,
          ],
        };
      }
      const runtime = getAgentRuntime();
      installWorldSimV2ChainArtifactInjector(runtime);
      installStyleRevisionPairsChainArtifactInjector(runtime);
      installTemporalFactsChainArtifactInjector(runtime);
      installTavernSovereigntyChainArtifactInjector(runtime);
      registerPostWriteSelfEvolutionCallback(recordVerifiedChapterSelfEvolution);
      // Freeze actual finite role assignments before the first await; UI labels grant nothing.
      const candidates = runtime.captureChapterRoleToolCandidates('discussion', 'manual-chapter');
      const roles: Record<string, import('@closure/shared-contracts').PiNativeOperationRoleConfig> =
        {};
      for (const slot of [
        'writer-draft',
        'writer-selfcheck',
        'review-judge',
        'plan-review',
        'multi-review',
        'route-judge',
        'revision-guard',
        'extraction',
        'dispatch',
      ] as const)
        roles[slot] = {
          slot,
          toolCandidates: candidates[slot] ?? [],
          permissionMode: 'discussion',
          maxRounds: slot === 'writer-draft' || slot === 'writer-selfcheck' ? 50 : 30,
        };
      roles.director = {
        slot: 'dispatch',
        toolCandidates: candidates.director ?? [],
        permissionMode: 'discussion',
        maxRounds: 30,
      };
      roles['chain-mutation'] = {
        slot: 'writer-draft',
        toolCandidates: candidates['chain-mutation'] ?? [],
        permissionMode: 'discussion',
        maxRounds: 1,
      };
      let capture: import('@closure/shared-contracts').PiNativeOperationCapture;
      try {
        capture = captureRoutedNativeOperation({
          projectPath: request.projectPath,
          authorIntake: true,
          roles,
        });
      } catch (error) {
        return {
          status: 'error',
          errors: [error instanceof Error ? error.message : String(error)],
        };
      }
      return withProjectPersistenceAdmission(
        request.projectPath,
        async (): Promise<RunChapterChainSummary> => {
          const leaseId = `${CHAIN_RUN_LEASE_ID}:${randomUUID()}`;
          const gate = acquireProjectRun(request.projectPath, leaseId);
          if (!gate.ok)
            return {
              status: 'error',
              errors: [
                `project_run_active|heldBy=${gate.held.sessionId}|project=${gate.held.projectPath}`,
              ],
            };
          const abort = new AbortController();
          let author:
            | import('@closure/shared-contracts').PiNativeManualChapterAuthorRef
            | undefined;
          let preparedChapterId: string | undefined;
          let result: import('@closure/desktop-agent').ToolResult | undefined;
          let emit: ReturnType<typeof makeChainEventSender>;
          try {
            const parent =
              runtime.getSession(operation.sessionId, request.projectPath) ??
              runtime.createSession({
                id: operation.sessionId,
                agentName: 'manual-chapter-author',
                projectPath: request.projectPath,
                mode: 'discussion',
              });
            setChainRunStubSession(request.projectPath, leaseId, parent.id);
            registerStreamAbortController(parent.id, abort);
            emit = makeChainEventSender(getWin, parent.id, request.projectPath);
            association.assertCurrent();
            if (!nativeDialoguePorts.prepareNativeManualChapter)
              throw new Error('native-manual-chapter-port-unavailable');
            const prepared = await nativeDialoguePorts.prepareNativeManualChapter({
              request,
              capture,
            });
            author = prepared.author;
            preparedChapterId = prepared.chapterId;
            association.assertCurrent();
            abort.signal.addEventListener(
              'abort',
              () => {
                void nativeDialoguePorts
                  .cancelNativeOperation?.({
                    operation: prepared.author.operation,
                    reason: 'Actual manual author cancelled.',
                  })
                  .catch((error) =>
                    getLogger().error({ error, operation }, 'manual chapter cancel failed'),
                  );
              },
              { once: true },
            );
            if (prepared.checkpoint || prepared.result || prepared.cancelled)
              return {
                status: 'recovery',
                manualAuthor: author,
                errors: ['原任务已有检查点或终态，不自动重复。'],
              };
            const questionId = `manual-start:${request.actionId}`;
            const waiter = runtime.questionChannel.register(
              parent.id,
              {
                questionId: `${WORKBENCH_EXECUTION_QUESTION_PREFIX}${questionId}`,
                projectPath: request.projectPath,
                createdAt: Date.now(),
                question: `为 ${request.episodeId} 写作并保存到章节 ${prepared.chapterId}？请核对本次章节、创作决策及反哺字段范围；开始点击本身没有授予写入权限。`,
              },
              abort.signal,
            );
            try {
              if (!nativeDialoguePorts.requestNativeWorkbenchExecution)
                throw new Error('native-manual-chapter-grant-port-unavailable');
              const state = await nativeDialoguePorts.readNativeWorkbench?.({
                projectPath: request.projectPath,
                sessionId: parent.id,
              });
              await nativeDialoguePorts.requestNativeWorkbenchExecution({
                projectPath: request.projectPath,
                sessionId: parent.id,
                id: questionId,
                text: `为 ${request.episodeId} 生成完整章节并执行列明的保存与反哺步骤。`,
                expectedRevision: state?.revision ?? 0,
                scope: {
                  taskId: operation.originalRequestId,
                  goal: `为 ${request.episodeId} 生成并保存章节 ${prepared.chapterId}；仅本次任务。`,
                  targets: [
                    { domain: 'chapter', id: prepared.chapterId },
                    { domain: 'field', id: 'story_decisions' },
                    { domain: 'derived', id: request.episodeId },
                    ...creativeFieldKeys.map((id) => ({ domain: 'field' as const, id })),
                  ],
                  toolIds: [
                    'accept_chapter_candidate',
                    ...(prepared.createPlan ? ['chapter_write'] : []),
                    'story_sync_apply',
                    'write_world_events',
                    'promise_ledger_update',
                    'arc_ledger_update',
                    'record_episode_mentions',
                    'feedback_ledger_write',
                    'materialize_chapter_summary',
                    'relationship_graph_apply',
                  ],
                  termination: { kind: 'task', taskId: operation.originalRequestId },
                },
              });
              runtime.questionChannel.refresh?.(
                parent.id,
                `${WORKBENCH_EXECUTION_QUESTION_PREFIX}${questionId}`,
              );
              const answer = await waiter;
              abort.signal.throwIfAborted();
              association.assertCurrent();
              if (answer.kind === 'aborted')
                throw new DOMException('Manual author question aborted', 'AbortError');
            } catch (error) {
              abort.abort(error);
              throw error;
            }
            const state = await nativeDialoguePorts.readNativeWorkbench?.({
              projectPath: request.projectPath,
              sessionId: parent.id,
            });
            const manualProj = (() => {
              try {
                return getProject(path.resolve(request.projectPath));
              } catch {
                return undefined;
              }
            })();
            const manualRerankIdentity = manualProj?.projectId
              ? {
                  projectId: manualProj.projectId,
                  requestId: operation.originalRequestId,
                  logicalQueryId: `reader-audit:${prepared.chapterId}`,
                  priority: 'background' as const,
                  signal: abort.signal,
                }
              : undefined;
            if (state?.state !== 'execution') {
              result = {
                title: 'manual chapter',
                output: '作者没有授予本次正式写入范围，未运行模型或写入章节。',
                metadata: { type: 'workbench-chapter-draft', effectStatus: 'not-dispatched' },
              };
            } else
              result = await runWithModelRetryObserver(
                {
                  scope: 'chapter-chain',
                  targetId: parent.id,
                  onRetry: (retry) => emit?.({ type: 'model_retry', data: retry }),
                },
                () =>
                  withRetrievalQuerySession(
                    () =>
                      runtime.runManualChapter(
                        prepared,
                        abort.signal,
                        association.assertCurrent,
                        emit,
                      ),
                    manualRerankIdentity,
                  ),
              );
            association.assertCurrent();
            const saved = runtime.getChainSnapshot(parent.id);
            const draft = saved?.artifacts['draft.initial'] as { text?: unknown } | undefined;
            const savedFact = await manualChapterSavedFact(author);
            const savedSummary = saved
              ? summarizeRunSnapshot(saved, {
                  pausedStage: isDraftPauseNodeId(saved.currentNodeId) ? 'draft' : undefined,
                })
              : undefined;
            if (savedFact.chapterPersisted && savedSummary?.candidateTitles?.length)
              await persistCandidateTitlesForChapter(
                request.projectPath,
                savedSummary.chapter_accept?.chapterId ?? prepared.chapterId,
                savedSummary.candidateTitles,
              );
            const terminalAuthorContentPause =
              saved?.status === 'paused' && result.metadata?.authorContentDecision !== undefined;
            if (saved?.status !== 'paused' || terminalAuthorContentPause)
              await nativeDialoguePorts.finishNativeManualChapter?.({
                author,
                result: nativeSourceJson(result),
              });
            const runErrors = [
              ...(result.metadata?.reason ? [String(result.metadata.reason)] : []),
              ...savedFact.errors,
            ];
            if (!abort.signal.aborted && saved?.status === 'error') {
              const msg =
                [...(savedSummary?.errors ?? []), ...runErrors].filter(Boolean).join('；') ||
                '写章链执行失败';
              emitChainFail(request.projectPath, operation.sessionId, msg, saved.runId, {
                persisted: savedFact.chapterPersisted,
              });
            }
            return {
              ...(savedSummary ?? {}),
              status:
                result.metadata?.type === 'workbench-chapter-recovery'
                  ? 'recovery'
                  : (saved?.status ?? 'blocked'),
              manualAuthor: author,
              runId: saved?.runId,
              ...(savedFact.chapterPersisted ? { chapterPersisted: true as const } : {}),
              ...(typeof draft?.text === 'string' ? { draftText: draft.text } : {}),
              errors: runErrors,
            };
          } catch (error) {
            getLogger().error(
              { err: error, operation },
              'manual chapter intake or execution failed',
            );
            const reason = error instanceof Error ? error.message : String(error);
            const rid = runtime.getChainSnapshot(operation.sessionId)?.runId;
            if (!abort.signal.aborted)
              emitChainFail(request.projectPath, operation.sessionId, reason, rid);
            emit?.({
              type: 'chain-node-done',
              data: {
                nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
                status: abort.signal.aborted ? 'aborted' : 'error',
              },
            });
            if (author) {
              const recovery = {
                title: 'manual chapter recovery',
                output: reason,
                metadata: {
                  type: 'workbench-chapter-recovery',
                  effectStatus: 'unverified',
                  reason,
                },
              };
              try {
                await nativeDialoguePorts.finishNativeManualChapter?.({
                  author,
                  result: nativeSourceJson(recovery),
                });
              } catch (saveError) {
                getLogger().error(
                  { saveError, reason, operation },
                  'manual result remains uncertain; no automatic replay',
                );
              }
            }
            const savedFact = author ? await manualChapterSavedFact(author) : { errors: [] };
            if (!('chapterPersisted' in savedFact && savedFact.chapterPersisted)) {
              captureAbortedPartialSwipeBestEffort({
                projectPath: request.projectPath,
                chapterId: preparedChapterId,
                artifacts: runtime.getChainSnapshot(operation.sessionId)?.artifacts,
              });
            }
            return {
              ...savedFact,
              status: abort.signal.aborted ? 'aborted' : 'recovery',
              ...(author ? { manualAuthor: author } : {}),
              errors: [reason, ...savedFact.errors],
            };
          } finally {
            unregisterStreamAbortController(operation.sessionId, abort);
            gate.release();
          }
        },
      );
    },
  });

  // Structured resume/redo/abort IPC for paused chapter chains.
  const inFlightChainResumes = new Set<string>();
  const handleResumeChapterChain = async (
    event: IpcMainInvokeEvent,
    input: ResumeChapterChainInput,
  ): Promise<RunChapterChainSummary> => {
    assertNotShowcaseSandboxBilling({
      projectPath: (input as { projectPath?: unknown } | null | undefined)?.projectPath,
      event,
    });
    // CR-7 mirror：Zod 校验。失败按 spec 模式 A 返 {status:'error', errors:[...]}。
    const parsed = resumeChapterChainInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        status: 'error',
        errors: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      };
    }
    const {
      projectPath,
      sessionId,
      chapterId,
      expectedRunId,
      action,
      feedback,
      revisionIntent,
      guardOverride,
      editedDraft,
    } = parsed.data;
    if (sessionId.startsWith('manual-chapter-')) {
      let retainedAuthor:
        | import('@closure/shared-contracts').PiNativeManualChapterAuthorRef
        | undefined;
      try {
        if (!captureProject) throw new Error('native-manual-chapter-project-capture-unavailable');
        const current = captureProject(event, projectPath);
        current.assertCurrent();
        assertNotShowcaseSandboxBilling({ projectPath: current.projectPath, event });
        assertWritableSafePath(current.projectPath);
        const saved = await nativeDialoguePorts.readNativeChapterCheckpoint?.({
          projectPath: current.projectPath,
          parentSessionId: sessionId,
          expectedRunId,
          forCancellation: true,
        });
        current.assertCurrent();
        if (!saved) throw new Error('native-manual-chapter-checkpoint-unavailable');
        const manual = await nativeDialoguePorts.readNativeManualChapter?.({
          operation: saved.operation,
        });
        current.assertCurrent();
        if (!manual) throw new Error('native-manual-chapter-original-unavailable');
        retainedAuthor = manual.author;
        if (
          action === 'continue' &&
          expectedRunId &&
          !feedback &&
          !revisionIntent &&
          !guardOverride &&
          editedDraft === undefined
        ) {
          return await withProjectPersistenceAdmission(current.projectPath, async () => {
            const leaseId = `${CHAIN_RUN_LEASE_ID}:${randomUUID()}`;
            const gate = acquireProjectRun(current.projectPath, leaseId);
            if (!gate.ok) return { status: 'error', errors: ['project_run_active'] };
            const abort = new AbortController();
            try {
              const runtime = getAgentRuntime();
              const parent = runtime.getSession(sessionId, current.projectPath);
              if (!parent) throw new Error('native-manual-chapter-session-unavailable');
              if (
                chapterId !== manual.chapterId ||
                !(await runtime.qualifyChapterLanding(
                  sessionId,
                  manual.author,
                  manual.chapterId,
                  !!manual.createPlan,
                ))
              )
                throw new Error('native-manual-chapter-resume-execution-required');
              setChainRunStubSession(current.projectPath, leaseId, parent.id);
              registerStreamAbortController(parent.id, abort);
              current.assertCurrent();
              await runtime.claimChapterSnapshotForResume(
                sessionId,
                current.projectPath,
                expectedRunId,
              );
              current.assertCurrent();
              const resumeProj = (() => {
                try {
                  return getProject(path.resolve(current.projectPath));
                } catch {
                  return undefined;
                }
              })();
              const resumeRerankIdentity = resumeProj?.projectId
                ? {
                    projectId: resumeProj.projectId,
                    requestId: manual.author.operation.originalRequestId,
                    logicalQueryId: `reader-audit:${manual.chapterId}`,
                    priority: 'background' as const,
                    signal: abort.signal,
                  }
                : undefined;
              const result = await withRetrievalQuerySession(
                () =>
                  runtime.runManualChapter(
                    manual,
                    abort.signal,
                    current.assertCurrent,
                    makeChainEventSender(getWin, parent.id, current.projectPath),
                    true,
                  ),
                resumeRerankIdentity,
              );
              current.assertCurrent();
              const snapshot = runtime.getChainSnapshot(parent.id);
              const fact = await manualChapterSavedFact(manual.author);
              const snapshotSummary = snapshot
                ? summarizeRunSnapshot(snapshot, {
                    pausedStage: isDraftPauseNodeId(snapshot.currentNodeId) ? 'draft' : undefined,
                  })
                : undefined;
              if (fact.chapterPersisted && snapshotSummary?.candidateTitles?.length)
                await persistCandidateTitlesForChapter(
                  current.projectPath,
                  snapshotSummary.chapter_accept?.chapterId ?? manual.chapterId,
                  snapshotSummary.candidateTitles,
                );
              if (snapshot?.status === 'completed')
                await nativeDialoguePorts.finishNativeManualChapter?.({
                  author: manual.author,
                  result: nativeSourceJson(result),
                });
              return {
                ...(snapshotSummary ?? {}),
                ...fact,
                status:
                  result.metadata?.type === 'workbench-chapter-recovery'
                    ? 'recovery'
                    : (snapshot?.status ?? 'recovery'),
                manualAuthor: manual.author,
                runId: snapshot?.runId,
                errors: [...(snapshot?.errors ?? []), ...fact.errors],
              };
            } finally {
              getAgentRuntime().releaseChapterSnapshotResume(sessionId);
              unregisterStreamAbortController(sessionId, abort);
              gate.release();
            }
          });
        }
        if (action !== 'abort')
          return {
            status: 'recovery',
            errors: ['native-manual-chapter-fresh-checkpoint-claim-required'],
          };
        captureAbortedPartialSwipeBestEffort({
          projectPath: current.projectPath,
          chapterId: manual.chapterId,
          artifacts: getAgentRuntime().getChainSnapshot(sessionId)?.artifacts,
        });
        await nativeDialoguePorts.cancelNativeOperation?.({
          operation: manual.author.operation,
          reason: 'Actual manual author stopped retained chain.',
        });
        return {
          status: 'aborted',
          manualAuthor: manual.author,
          runId: saved.ref.runId,
          errors: [],
        };
      } catch (error) {
        if (isShowcaseSandboxReadonlyError(error)) throw error;
        const fact = retainedAuthor ? await manualChapterSavedFact(retainedAuthor) : { errors: [] };
        return {
          ...fact,
          status: 'recovery',
          errors: [error instanceof Error ? error.message : String(error), ...fact.errors],
        };
      }
    }

    assertSenderBoundToProject(event, {
      projectDir: projectPath,
      channel: 'closure:resume-chapter-chain',
    });
    // CR-13：whitespace-only editedDraft 拒收（防覆写为空白正文或静默丢编辑）。
    if (editedDraft !== undefined && editedDraft.trim().length === 0) {
      return {
        status: 'error',
        errors: [
          'editedDraft 不能为空白——不改正文直接 accept（不带该字段）；想放弃本次修改请 abort 后重跑。',
        ],
      };
    }

    // CR-10 mirror：路径守卫（升级为写级守卫 + 00000 示范书拒绝）。
    try {
      assertWritableSafePath(projectPath);
    } catch (err) {
      if (isShowcaseSandboxReadonlyError(err)) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      return { status: 'error', errors: [`projectPath rejected: ${msg}`] };
    }

    const runtime = getAgentRuntime();

    if (action === 'abort') {
      captureAbortedPartialSwipeBestEffort({
        projectPath,
        chapterId,
        artifacts: runtime.getChainSnapshot(sessionId)?.artifacts,
      });
      await runtime.cancelChapterOperation(sessionId, projectPath, expectedRunId);
      const cleared = runtime.clearChainSnapshot(sessionId);
      getLogger().info(
        { projectPath, sessionId, hadSnapshot: cleared },
        'closure:resume-chapter-chain: abort → chainSnapshot cleared',
      );
      if (cleared) {
        makeChainEventSender(
          getWin,
          sessionId,
          projectPath,
        )?.({
          type: 'chain-node-done',
          data: { nodeId: CHAIN_RUN_SENTINEL_NODE_ID, status: 'aborted' },
        });
      }
      return {
        status: 'aborted',
        errors: cleared ? [] : ['no paused chain to abort (chainSnapshot absent)'],
      };
    }

    // Dormant compatibility resume is not an author grant. Historical checkpoints
    // remain readable; only current native authority can admit a fresh AI continuation.
    try {
      if (
        !nativeDialoguePorts.readNativeWorkbench ||
        !nativeDialoguePorts.readNativeWorkbenchPolicy
      )
        throw new Error('native-authority-unavailable');
      const actual = workbenchAuthoritySchema.parse(
        await nativeDialoguePorts.readNativeWorkbench({ projectPath, sessionId }),
      );
      if (
        actual.sessionId !== sessionId ||
        actual.state !== 'execution' ||
        !actual.grant ||
        actual.grant.revokedAtMs !== undefined ||
        (await nativeDialoguePorts.readNativeWorkbenchPolicy({ projectPath, sessionId })) !==
          'execution'
      )
        throw new Error('current-execution-required');
    } catch (error) {
      return {
        status: 'error',
        errors: [
          `workbench-legacy-resume-execution-authority-required: ${error instanceof Error ? error.message : String(error)}`,
        ],
      };
    }

    // Acquire per-project run lease for continue/redo using parent sessionId.
    return withProjectPersistenceAdmission(
      projectPath,
      async (): Promise<RunChapterChainSummary> => {
        const resumeFlightKey = `${normalizeProjectKey(path.resolve(projectPath))}\0${sessionId}`;
        if (inFlightChainResumes.has(resumeFlightKey)) {
          getLogger().info(
            { projectPath, sessionId },
            'closure:resume-chapter-chain rejected: resume already in-flight for this session',
          );
          return {
            status: 'error',
            errors: [`chain_run_active|heldBy=${sessionId}`],
          };
        }
        const resumeGate = acquireProjectRun(projectPath, sessionId);
        if (!resumeGate.ok) {
          getLogger().info(
            { projectPath, sessionId, heldBy: resumeGate.held.sessionId },
            'closure:resume-chapter-chain rejected: another run active in this project',
          );
          return {
            status: 'error',
            errors: [
              `project_run_active|heldBy=${resumeGate.held.sessionId}|project=${resumeGate.held.projectPath}`,
            ],
          };
        }
        inFlightChainResumes.add(resumeFlightKey);
        const resumeAbortController = new AbortController();
        registerStreamAbortController(sessionId, resumeAbortController);
        resumeAbortController.signal.addEventListener(
          'abort',
          () => {
            void runtime
              .cancelChapterOperation(sessionId, projectPath)
              .catch((err) =>
                getLogger().error({ err, sessionId }, 'native chapter cancellation failed'),
              );
          },
          { once: true },
        );
        try {
          // Load snapshot for continue/redo; missing or malformed snapshot returns structured error.
          const snap = await runtime.loadChainSnapshotForResume(
            sessionId,
            projectPath,
            expectedRunId,
          );
          if (
            !snap ||
            !Array.isArray(snap.completedNodes) ||
            !snap.artifacts ||
            typeof snap.artifacts !== 'object' ||
            Array.isArray(snap.artifacts)
          ) {
            getLogger().warn(
              { projectPath, sessionId, action },
              'closure:resume-chapter-chain: no paused chain to resume (chainSnapshot absent) → error',
            );
            return {
              status: 'error',
              errors: ['no paused chain to resume (chainSnapshot absent)'],
            };
          }
          const briefInput = snap?.artifacts?.['chapter_brief_input'] as
            | { episodeId?: string; brief?: ChapterBrief }
            | undefined;
          const episodeId = briefInput?.episodeId ?? '';
          const chapterBrief = briefInput?.brief;
          const isLegacyVerdictPause =
            snap.status === 'paused' &&
            snap.escalatePause !== true &&
            snap.currentNodeId === 'route-agent' &&
            Object.prototype.hasOwnProperty.call(snap.artifacts ?? {}, 'chapter_accept');
          if (isLegacyVerdictPause) {
            runtime.clearChainSnapshot(sessionId);
            getLogger().info(
              { projectPath, sessionId, action, currentNodeId: snap.currentNodeId },
              'closure:resume-chapter-chain: legacy verdict pause → snapshot discarded + rerun prompt（旧停点废弃拦截）',
            );
            // 链卡僵尸态防线（mirror abort 分支哨兵）：paused 链被清 → 补 aborted 终态帧。
            makeChainEventSender(
              getWin,
              sessionId,
              projectPath,
            )?.({
              type: 'chain-node-done',
              data: { nodeId: CHAIN_RUN_SENTINEL_NODE_ID, status: 'aborted' },
            });
            return {
              status: 'error',
              errors: [
                '该暂停链停在旧 verdict 停点（链流程重排后已退役）——快照已废弃，请重新发起写章（write_chapter / run-chapter-chain）生成新链。',
              ],
            };
          }

          // loadProject（onAccept 闭包需 episode_outlines + novel.chapters 做 chapterId 映射；directChapterId 优先）。
          let doc: Record<string, unknown> | null = null;
          try {
            const { loadProject } = await import('../sync');
            doc = loadProject(projectPath) as Record<string, unknown> | null;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            getLogger().error(
              { err: msg, projectPath },
              'closure:resume-chapter-chain: loadProject threw',
            );
            return { status: 'error', errors: [`loadProject failed: ${msg}`] };
          }
          if (!doc) {
            return {
              status: 'error',
              errors: [`project.yaml at ${projectPath} could not be loaded (corrupt or missing)`],
            };
          }

          const episodeOutlines = (doc as { episode_outlines?: ResolvableEpisode[] })
            .episode_outlines;
          const novelChapters = (doc as { novel?: { chapters?: ResolvableChapter[] } }).novel
            ?.chapters;
          const projectPostWriteDepth = extractProjectPostWriteDepth(doc.creative_preferences);
          // CR-4.1-08 + #107 R1.1c mirror run 入口：skipReason / no-chapter runId 闭包捕获。
          let acceptSkipReason: ChapterAcceptSkipReason | undefined;
          let acceptSkipRunId: string | undefined;
          const onAccept = (
            snapshot: { runId: string; artifacts: Record<string, unknown> },
            ctx: { nowISO: string },
          ): ChapterAcceptResult => {
            const result = buildChapterAccept(snapshot, {
              nowISO: ctx.nowISO,
              episodeId,
              ...(episodeOutlines ? { episodeOutlines } : {}),
              ...(novelChapters ? { novelChapters } : {}),
              ...(chapterId ? { directChapterId: chapterId } : {}),
            });
            if ('skipReason' in result) {
              acceptSkipReason = result.skipReason;
              if (result.skipReason === 'no-chapter') acceptSkipRunId = snapshot.runId;
            }
            return result;
          };

          // mode 从 sessionId 会话 permissionMode 推（中途切模式反映到续跑 checkpoint 密度）。session 不在内存
          // （异常 / stub 已逐出）→ 兜底 'suggest'。redo：nodeId 固定 draft-writer-agent（最常见用例，design §3.4
          // 最小实现；feedback optional）。
          const session = runtime.getSession(sessionId, projectPath);
          const mode = deriveCheckpointPolicy(session?.permissionMode ?? 'suggest');
          // Consume the exact native pause before either F1a effects or model continuation.
          // Display metadata and a cached RunSnapshot are not a resume grant.
          await runtime.claimChapterSnapshotForResume(sessionId, projectPath, expectedRunId);

          // W2 终稿 accept 的 F1a 立即落正文（人审成果先于 E 段持久；失败 graceful 降级 post-persist）。
          const isFinalStagePause =
            snap.escalatePause !== true &&
            (snap.currentNodeId === 'route-agent' || snap.currentNodeId === 'route-decide');
          const isFinalAccept = action === 'accept' || (action === 'continue' && isFinalStagePause);
          let finalAcceptLanded = false;
          let finalAcceptArtifact: ChapterAcceptArtifact | undefined;
          let finalAcceptLandedChapterId: string | undefined;
          const retryDerived =
            action === 'continue' &&
            !isFinalStagePause &&
            (snap.completedNodes.includes('route-agent') ||
              snap.completedNodes.includes('route-decide')) &&
            !!snap.artifacts.native_manual_pre_extraction_landing;
          if (retryDerived) {
            const candidate = snap.artifacts.chapter_accept as ChapterAcceptArtifact | undefined;
            const earlier = snap.artifacts.native_manual_pre_extraction_landing as {
              candidate?: unknown;
            };
            if (
              !candidate ||
              nativeSourceHash(earlier.candidate) !== nativeSourceHash(candidate) ||
              editedDraft !== undefined
            )
              throw new Error('native-chapter-derived-candidate-mismatch');
            const createPlan = snap.artifacts.chapter_creation_plan;
            const landed = await runtime.runChapterAuthorAction<
              import('@closure/desktop-agent').ToolResult
            >(
              sessionId,
              {
                chapterId: candidate.chapterId,
                runId: candidate.runId,
                candidate: candidate.candidate,
                ...(candidate.storyDecisions?.length
                  ? { storyDecisions: candidate.storyDecisions }
                  : {}),
                ...(createPlan ? { createPlan, episodeId } : {}),
              },
              async () => {
                throw new Error('native-chapter-derived-body-replay-unavailable');
              },
              'ordinary-land',
            );
            if (
              landed.metadata?.type !== 'workbench-chapter-landed' ||
              landed.metadata.applied !== true
            )
              throw new Error('native-chapter-derived-body-receipt-required');
            finalAcceptLanded = true;
            finalAcceptArtifact = candidate;
            finalAcceptLandedChapterId = candidate.chapterId;
          }
          if (isFinalAccept) {
            const acceptSnap = editedDraft
              ? { runId: snap.runId, artifacts: applyEditedDraft(snap.artifacts, editedDraft) }
              : { runId: snap.runId, artifacts: snap.artifacts };
            const nowISO = new Date().toISOString();
            let acceptResult = onAccept(acceptSnap, { nowISO });
            const createPlan = planAutoCreateChapter({
              episodeId,
              ...(episodeOutlines ? { episodeOutlines } : {}),
              ...(novelChapters ? { novelChapters } : {}),
              ...(chapterId ? { directChapterId: chapterId } : {}),
            });
            if (
              'skipReason' in acceptResult &&
              acceptResult.skipReason === 'no-chapter' &&
              createPlan
            ) {
              acceptResult = buildChapterAccept(acceptSnap, {
                nowISO,
                episodeId,
                directChapterId: createPlan.stem,
                ...(episodeOutlines ? { episodeOutlines } : {}),
                ...(novelChapters ? { novelChapters } : {}),
              });
              if ('chapterId' in acceptResult)
                acceptResult = {
                  ...acceptResult,
                  candidate: {
                    ...acceptResult.candidate,
                    content: autoCreatedChapterFileContent(
                      createPlan,
                      acceptResult.candidate.content,
                    ),
                  },
                };
            }
            if ('chapterId' in acceptResult) {
              try {
                await acceptNativeChapterCandidate(
                  projectPath,
                  sessionId,
                  acceptResult,
                  createPlan ?? undefined,
                );
                finalAcceptLanded = true;
                finalAcceptArtifact = acceptResult;
                finalAcceptLandedChapterId = acceptResult.chapterId;
                getLogger().info(
                  {
                    projectPath,
                    sessionId,
                    chapterId: acceptResult.chapterId,
                    hasEditedDraft: editedDraft !== undefined,
                  },
                  'closure:resume-chapter-chain: final accept F1a 立即落正文（人审成果先于 E 段持久）',
                );
              } catch (f1aErr) {
                // graceful：F1a 失败（章注册竞态 / 落盘异常）→ 跳过，post-persist 兜底（review 语义降级可接受）。
                const msg = f1aErr instanceof Error ? f1aErr.message : String(f1aErr);
                getLogger().warn(
                  { err: msg, projectPath, sessionId },
                  'closure:resume-chapter-chain: final accept F1a landing failed → fall through to post-persist',
                );
              }
            }
          }

          // Redo target dispatch by pauseKind (compact 8-step & legacy 23-step compatible).
          const isCompactSnap =
            snap.currentNodeId === 'brief-plan' ||
            snap.currentNodeId === 'draft-write' ||
            snap.currentNodeId === 'revision-guard' ||
            snap.currentNodeId === 'route-decide' ||
            snap.completedNodes.includes('brief-plan');
          const isPlanLoopPause =
            snap.currentNodeId === 'brief-reviewer-node' || snap.currentNodeId === 'brief-plan';
          const redoNodeId = guardOverride
            ? isCompactSnap
              ? 'revision-guard'
              : 'revision-guard-agent'
            : isPlanLoopPause
              ? isCompactSnap
                ? 'brief-plan'
                : 'brief-compiler-node'
              : isCompactSnap
                ? 'draft-write'
                : 'draft-writer-agent';
          const resumeRedoFrom = action === 'redo' && !guardOverride ? redoNodeId : undefined;
          const redoOpts =
            action === 'redo'
              ? {
                  redo: {
                    nodeId: redoNodeId,
                    ...(feedback ? { feedback } : {}),
                    ...(revisionIntent ? { revisionIntent } : {}),
                    ...(guardOverride ? { guardOverride } : {}),
                  },
                }
              : {};

          // dogfood T1 Stage 6：resume/redo 重跑同样流链事件（sessionId = 原 parent 会话——seq 计数
          // 跨 run 递增，redo 重跑的 delta 不与旧流混淆）。声明在 try 外——catch 也要发 error 哨兵
          //（硬 throw 路径链卡/run 态不得永久挂 running）。
          const emitChainEvent = makeChainEventSender(getWin, sessionId, projectPath);
          try {
            // Story 2.2 WP-E（CR-08-16-201）：显式 ipc 类型——runtime 返 agent RunSnapshotSummary（结构
            // 兼容），下方 applyStorySyncOnResume 要挂 storySyncReview/storySyncLanded（ipc type 字段）。
            const chainProj = (() => {
              try {
                return getProject(path.resolve(projectPath));
              } catch {
                return undefined;
              }
            })();
            const chainRerankIdentity = chainProj?.projectId
              ? {
                  projectId: chainProj.projectId,
                  requestId: `chain-resume:${sessionId}:${expectedRunId ?? chapterId}`,
                  logicalQueryId: `reader-audit:${chapterId}`,
                  priority: 'background' as const,
                  signal: resumeAbortController.signal,
                }
              : undefined;
            let summary: RunChapterChainSummary = await runWithModelRetryObserver(
              {
                scope: 'chapter-chain',
                targetId: sessionId,
                onRetry: (retry) => emitChainEvent?.({ type: 'model_retry', data: retry }),
              },
              () =>
                withRetrievalQuerySession(
                  () =>
                    runtime.runChapterChain(
                      sessionId,
                      {},
                      {
                        abort: resumeAbortController.signal,
                        nativeOperation: {
                          basis: snap.artifacts[
                            'native_chapter_source_basis'
                          ] as import('@closure/shared-contracts').PiNativeChapterSourceBasis,
                        },
                        ...(retryDerived ? { retryDerived: true as const } : {}),
                        requirement: episodeId,
                        // W2：final accept 携 editedDraft（resume 读回 applyEditedDraft 覆写 → E 段对改后正文提取）。
                        // CR-2c：resumeRedoFrom（redo 按 pauseKind 分派的目标——plan pause 回 A1 / audit pause 回
                        // draft-writer；簇 1 workflow 消费 redo 边界移除）。
                        resume: {
                          fromSnapshot: true,
                          ...(editedDraft !== undefined ? { editedDraft } : {}),
                          ...(resumeRedoFrom !== undefined ? { redoFrom: resumeRedoFrom } : {}),
                        },
                        ...(retryDerived ? {} : { onAccept }),
                        mode,
                        ...(projectPostWriteDepth ? { projectPostWriteDepth } : {}),
                        ...redoOpts,
                        ...(emitChainEvent ? { emitChainEvent } : {}),
                      },
                    ),
                  chainRerankIdentity,
                ),
            );

            // Story 4.3 Step 6（design §3.8）：escalate mode-gating（两入口一致，mirror write_chapter agent +
            // run-chapter-chain）。resume 续跑后若 route=escalate_user，按 mode.escalateMode 分派。
            // auto-trust accept → 复用 4.6 accept 路径真落盘；revise → redo 重跑；parse 失败 → degrade（不假 pass）。
            let autoTrustAccept = false;
            if (summary.routeDecision?.decision === 'escalate_user') {
              const result = await handleEscalateAutoTrust(
                runtime,
                sessionId,
                summary,
                mode,
                episodeId,
                chapterBrief,
                onAccept,
                'closure:resume-chapter-chain',
                emitChainEvent,
                projectPostWriteDepth,
              );
              summary = result.summary;
              autoTrustAccept = result.autoTrustAction === 'accept';
            }

            // Resume 终态落盘语义：execution/auto 对等直落（WS-2 五态权限契约），suggest/readonly 进审核面。
            const isStubChainSession = session?.agentName === 'chapter-chain-dogfood';
            const persistMode: 'direct' | 'review' =
              (session?.permissionMode !== undefined &&
                isAuthorizedDirectWriteMode(session.permissionMode)) ||
              autoTrustAccept ||
              isStubChainSession ||
              isFinalAccept
                ? 'direct'
                : 'review';
            if (finalAcceptLanded) {
              summary.chapterPersisted = true;
              await persistCandidateTitlesForChapter(
                projectPath,
                summary.chapter_accept?.chapterId ?? chapterId,
                (summary as { candidateTitles?: string[] }).candidateTitles,
              );
            } else {
              await persistChapterAcceptIfNeeded(
                projectPath,
                summary,
                acceptSkipReason,
                'closure:resume-chapter-chain',
                autoTrustAccept,
                persistMode,
                {
                  sessionId,
                  episodeId,
                  ...(episodeOutlines ? { episodeOutlines } : {}),
                  ...(novelChapters ? { novelChapters } : {}),
                  ...(chapterId ? { directChapterId: chapterId } : {}),
                  ...(acceptSkipRunId !== undefined ? { runId: acceptSkipRunId } : {}),
                },
              );
            }

            // Story 2.2 WP-E（CR-08-16-201）：resume 终态 story-sync 反哺消费（详 applyStorySyncOnResume
            // 块注释——缺省档链段必 pause，终态提取只经此回到落盘点）。mutates summary（storySyncReview /
            // storySyncLanded 供 UI 路由），失败 graceful 不 fail resume。
            await applyStorySyncOnResume({
              summary,
              projectPath,
              sessionId,
              permissionMode: session?.permissionMode ?? 'suggest',
              chapterId,
              autoTrustAccepted: autoTrustAccept,
            });

            getLogger().info(
              {
                projectPath,
                sessionId,
                action,
                status: summary.status,
                routeDecision: summary.routeDecision?.decision,
                // #93 P0-2：落盘诊断三元组——envelope 在不在（chapter_accept）、落没落（chapterPersisted）、
                // 为何没落（acceptSkipReason——no-draft/no-chapter/no-nowiso，此前日志不暴露致 persisted:false 无从归因）。
                envelope: !!summary.chapter_accept,
                persisted: summary.chapterPersisted === true,
                acceptSkipReason: acceptSkipReason ?? null,
                sessionMode: session?.permissionMode ?? 'suggest(fallback)',
                autoTrustAccept,
              },
              'closure:resume-chapter-chain: action completed',
            );

            // Notify leader session after resume completes (best-effort; skips stub sessions).
            if (
              summary.status === 'completed' &&
              session &&
              session.agentName !== 'chapter-chain-dogfood'
            ) {
              const notifyLeader = (
                runtime as {
                  notifyLeaderChainCompleted?: (
                    sessionId: string,
                    payload: ChainCompletedEventPayload,
                  ) => Promise<boolean>;
                }
              ).notifyLeaderChainCompleted;
              if (typeof notifyLeader === 'function') {
                const resolvedChapterId = chapterId ?? summary.chapter_accept?.chapterId;
                const notifyPayload: ChainCompletedEventPayload = {
                  runId: summary.chapter_accept?.runId ?? summary.storySync?.runId ?? randomUUID(),
                  ...(projectPath ? { projectPath } : {}),
                  ...(summary.draftTitle !== undefined ? { chapterTitle: summary.draftTitle } : {}),
                  ...(resolvedChapterId !== undefined ? { chapterId: resolvedChapterId } : {}),
                  ...(summary.draftWordCount !== undefined
                    ? { wordCount: summary.draftWordCount }
                    : {}),
                  ...(summary.routeDecision
                    ? {
                        routeDecision: summary.routeDecision.decision,
                        routeReason: summary.routeDecision.reason,
                      }
                    : {}),
                  ...(summary.reviewVerdict !== undefined
                    ? { reviewVerdict: summary.reviewVerdict }
                    : {}),
                  ...(summary.chapterPersisted === true ? { chapterPersisted: true } : {}),
                  ...(summary.chapter_accept && summary.chapterPersisted !== true
                    ? { acceptPendingReview: true }
                    : {}),
                  ...(acceptSkipReason !== undefined ? { acceptSkipReason } : {}),
                  ...(summary.storySync?.patches
                    ? { storySyncPatchCount: summary.storySync.patches.length }
                    : {}),
                  ...(summary.storySyncLanded
                    ? { storySyncLandedFields: summary.storySyncLanded.fields }
                    : {}),
                  ...((summary.arcEmergenceBeats ?? []).length > 0
                    ? { arcBeatCount: summary.arcEmergenceBeats!.length }
                    : {}),
                  ...(summary.derivationStale === true ? { derivationStale: true } : {}),
                  ...(summary.status === 'completed' &&
                  (summary.errors ?? []).some(isAuditLoopCapErrorIpc)
                    ? { loopUnconverged: true as const }
                    : {}),
                  ...(summary.errors.length > 0 ? { errors: summary.errors } : {}),
                };
                await Promise.resolve(notifyLeader.call(runtime, sessionId, notifyPayload)).catch(
                  (notifyErr) => {
                    getLogger().warn(
                      {
                        err: notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
                        sessionId,
                        runId: notifyPayload.runId,
                      },
                      'closure:resume-chapter-chain: leader chain-completed notify failed (resume already completed — toast/review channel unaffected)',
                    );
                  },
                );
              } else {
                getLogger().info(
                  { sessionId },
                  'closure:resume-chapter-chain: notifyLeaderChainCompleted unavailable (old runtime) → skip leader report',
                );
              }
            }
            const rid = expectedRunId ?? runtime.getChainSnapshot(sessionId)?.runId;
            const ro = { resume: true, persisted: finalAcceptLanded };
            if (!resumeAbortController.signal.aborted && summary.status === 'error') {
              const errMsg = summary.errors.filter(Boolean).join('；') || '写章链续跑失败';
              emitChainFail(projectPath, sessionId, errMsg, rid, ro);
            }
            return summary;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            getLogger().error(
              { err: msg, projectPath, sessionId, action },
              'closure:resume-chapter-chain: failed',
            );
            const rid = expectedRunId ?? runtime.getChainSnapshot(sessionId)?.runId;
            if (!resumeAbortController.signal.aborted)
              emitChainFail(projectPath, sessionId, msg, rid, {
                resume: true,
                persisted: finalAcceptLanded,
              });
            emitChainEvent?.({
              type: 'chain-node-done',
              data: { nodeId: CHAIN_RUN_SENTINEL_NODE_ID, status: 'error' },
            });
            if (finalAcceptLanded) {
              const persistedErr: RunChapterChainSummary & { chapterId?: string } = {
                status: 'error',
                errors: [`chapter chain resume failed: ${msg}`],
                chapterPersisted: true,
                derivationStale: true,
                ...(finalAcceptArtifact ? { chapter_accept: finalAcceptArtifact } : {}),
                ...(finalAcceptLandedChapterId ? { chapterId: finalAcceptLandedChapterId } : {}),
              };
              return persistedErr;
            }
            captureAbortedPartialSwipeBestEffort({
              projectPath,
              chapterId,
              artifacts: runtime.getChainSnapshot(sessionId)?.artifacts,
            });
            return { status: 'error', errors: [`chapter chain resume failed: ${msg}`] };
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          getLogger().error(
            { err: message, projectPath, sessionId, action },
            'closure:resume-chapter-chain: admission refused',
          );
          return { status: 'error', errors: [`chapter chain resume refused: ${message}`] };
        } finally {
          inFlightChainResumes.delete(resumeFlightKey);
          runtime.releaseChapterSnapshotResume(sessionId);
          resumeGate.release();
          unregisterStreamAbortController(sessionId, resumeAbortController);
        }
      },
    );
  };
  registeredResumeChapterChainHandler = handleResumeChapterChain;
  registerGuardedIpc<[ResumeChapterChainInput], RunChapterChainSummary>(
    'closure:resume-chapter-chain',
    {
      frame: 'main',
      extractSandboxTarget: (input) => ({
        projectPath: (input as { projectPath?: unknown } | null | undefined)?.projectPath,
      }),
      handler: handleResumeChapterChain,
    },
  );

  // Story 7.1 Route 1：B trigger 选区指挥精修——编译改稿意图（design §1[2] / §4.2）。
  // UI 在 draft checkpoint pause 后用户选段 + 粗指令 → 本 IPC 派 revision-optimizer → 返 RevisionIntent
  // （用户确认关用）OR null（编译失败 graceful）。确认后 UI 调 resumeChapterChain(action=redo, revisionIntent)。
  registerGuardedIpc<[CompileRevisionIntentInput], CompileRevisionIntentResult>(
    'closure:compile-revision-intent',
    {
      frame: 'main',
      extractSandboxTarget: (input) => ({
        projectPath: (input as { projectPath?: unknown } | null | undefined)?.projectPath,
      }),
      handler: async (
        event,
        input: CompileRevisionIntentInput,
      ): Promise<CompileRevisionIntentResult> => {
        assertNotShowcaseSandboxBilling({
          projectPath: (input as { projectPath?: unknown } | null | undefined)?.projectPath,
          event,
        });
        const parsed = compileRevisionIntentInputSchema.safeParse(input);
        if (!parsed.success) {
          return {
            intent: null,
            error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          };
        }
        const { projectPath } = parsed.data;
        assertSenderBoundToProject(event, {
          projectDir: projectPath,
          channel: 'closure:compile-revision-intent',
        });
        try {
          assertWritableSafePath(projectPath);
        } catch (err) {
          if (isShowcaseSandboxReadonlyError(err)) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          return { intent: null, error: `projectPath rejected: ${msg}` };
        }
        const runtime = getAgentRuntime();
        const outcome = await dispatchRevisionOptimizerForIpc(runtime, parsed.data);
        // dogfood R2 #90：error 文本按实际失败因分三类（此前「optimizer 不可用 / dispatch 失败 / parse 失败」
        // 三因混一句，用户实碰后无法自诊）。UI 侧 intentCompileError 直显本字符串（i18n 模板透传，零 UI 改动）。
        if (outcome.status === 'optimizer-unavailable') {
          return {
            intent: null,
            error:
              '意图编译失败：revision-optimizer 不可用（运行时未接线或版本过旧），请重启应用或手改',
          };
        }
        if (outcome.status === 'dispatch-failed') {
          // err.message 摘要（截 300 字防超长堆栈文本糊死提示行；全文已在 dispatch warn 日志）。
          const brief =
            outcome.message.length > 300 ? `${outcome.message.slice(0, 300)}…` : outcome.message;
          return { intent: null, error: `意图编译失败：优化器派发失败（${brief}），请重试或手改` };
        }
        if (outcome.status === 'parse-failed') {
          return {
            intent: null,
            error: `意图编译失败：优化器输出不符合 RevisionIntent 结构（原文 ${outcome.contentLength} 字已截断记入主进程日志，可查日志归因），请重述或手改`,
          };
        }
        return { intent: outcome.intent };
      },
    },
  );

  // ── 链流程重排 W4（R6）：closure:re-extract-chapter（链外重提取，D4 同项目单 run 闸）──
  registerGuardedIpc<[unknown], ReExtractChapterResult>('closure:re-extract-chapter', {
    frame: 'main',
    extractSandboxTarget: (input) => ({
      projectPath: (input as { projectPath?: unknown } | null | undefined)?.projectPath,
    }),
    handler: async (event, input): Promise<ReExtractChapterResult> => {
      assertNotShowcaseSandboxBilling({
        projectPath: (input as { projectPath?: unknown } | null | undefined)?.projectPath,
        event,
      });
      const parsed = reExtractChapterInputSchema.safeParse(input);
      if (!parsed.success) {
        return {
          ok: false,
          reason: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        };
      }
      const { projectPath, chapterId, autonomy } = parsed.data;
      assertSenderBoundToProject(event, {
        projectDir: projectPath,
        channel: 'closure:re-extract-chapter',
      });

      // CR-10 mirror：路径守卫（写级 + 00000 示范书拒绝）。
      try {
        assertWritableSafePath(projectPath);
      } catch (err) {
        if (isShowcaseSandboxReadonlyError(err)) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, reason: `projectPath rejected: ${msg}`, chapterId };
      }

      // D4 同项目单 run 闸（唯一租约 id——与 run 入口同款，防并发衍生状态写交错）。
      return withProjectPersistenceAdmission(
        projectPath,
        async (): Promise<ReExtractChapterResult> => {
          const reExtractLeaseId = `${CHAIN_RUN_LEASE_ID}:${randomUUID()}`;
          const runGate = acquireProjectRun(projectPath, reExtractLeaseId);
          if (!runGate.ok) {
            getLogger().info(
              { projectPath, chapterId, heldBy: runGate.held.sessionId },
              'closure:re-extract-chapter rejected: another run active in this project',
            );
            return {
              ok: false,
              reason: `project_run_active|heldBy=${runGate.held.sessionId}|project=${runGate.held.projectPath}`,
              chapterId,
            };
          }
          try {
            const runtime = getAgentRuntime();
            const abortController = new AbortController();
            const parent = runtime.createSession({
              agentName: 'chapter-reextract',
              projectPath,
              mode: autonomy,
            });
            setChainRunStubSession(projectPath, reExtractLeaseId, parent.id);
            registerStreamAbortController(parent.id, abortController);
            let archivePending = false;
            try {
              captureStorySyncBaselinesFromDisk(projectPath);
              const result = await runtime.reExtractChapter(parent.id, {
                chapterId,
                abort: abortController.signal,
              });

              // Retain the actual legacy producer output before deleting its transient runtime stub.
              if (result.ok && result.storySync && result.storySync.patches.length > 0) {
                archivePending = true;
                try {
                  const staged = await stageStorySyncFeedback({
                    patches: result.storySync.patches,
                    producerOutput: result.storySync,
                    runId: result.storySync.runId,
                    chapterId: result.chapterId ?? chapterId,
                    projectPath,
                    sessionId: parent.id,
                    permissionMode: autonomy,
                  });
                  result.storySyncDraft = staged.draft;
                  archivePending = false;
                } catch (error) {
                  const reason = error instanceof Error ? error.message : String(error);
                  return {
                    ...result,
                    ok: false,
                    reason: `workbench-legacy-archive-failed: ${reason}`,
                    archiveRecovery: { sessionId: parent.id, reason },
                  };
                }
              }

              if (result.ok) {
                await finalizeReExtractedChapterPostWrite({
                  projectPath,
                  chapterId,
                  autonomy,
                  result,
                  refreshPrefix: 're_extract',
                  logLabel: 'closure:re-extract-chapter',
                });
              }

              getLogger().info(
                {
                  projectPath,
                  chapterId,
                  autonomy,
                  ok: result.ok,
                  reason: result.reason ?? null,
                  stats: result.stats ?? null,
                },
                'closure:re-extract-chapter: completed',
              );
              return result;
            } finally {
              unregisterStreamAbortController(parent.id, abortController);
              try {
                if (!archivePending && typeof runtime.deleteSession === 'function')
                  runtime.deleteSession(parent.id);
              } catch (delErr) {
                getLogger().warn(
                  {
                    err: delErr instanceof Error ? delErr.message : String(delErr),
                    sessionId: parent.id,
                  },
                  'closure:re-extract-chapter: stub session cleanup failed（best-effort，不影响结果返回）',
                );
              }
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            getLogger().error(
              { err: msg, projectPath, chapterId },
              'closure:re-extract-chapter failed',
            );
            return { ok: false, reason: `chapter re-extract failed: ${msg}`, chapterId };
          } finally {
            runGate.release();
          }
        },
      );
    },
  });

  // Chapter derivation freshness status query (`synopsisStale` + `summaryPresent`).
  registerGuardedIpc<[unknown], ChapterDerivationStatusResult>(
    'closure:chapter-derivation-status',
    {
      frame: 'main',
      handler: async (event, input): Promise<ChapterDerivationStatusResult> => {
        const parsed = chapterDerivationStatusInputSchema.safeParse(input);
        if (!parsed.success) {
          return { chapters: [] };
        }
        const { projectPath, chapterId } = parsed.data;
        assertSenderBoundToProject(event, {
          projectDir: projectPath,
          channel: 'closure:chapter-derivation-status',
        });
        try {
          assertSafePath(projectPath);
        } catch {
          return { chapters: [] };
        }
        try {
          const { loadProject } = await import('../sync');
          const doc = loadProject(projectPath) as Record<string, unknown> | null;
          if (doc === null) return { chapters: [] };

          // episodes/chapters defensive 抽取（mirror mentionLedgerDegrade 抽取形态）。
          const rawEpisodes = doc.episode_outlines;
          const rawChapters = (doc.novel as { chapters?: unknown } | undefined)?.chapters;
          if (!Array.isArray(rawChapters)) return { chapters: [] };
          const episodes = Array.isArray(rawEpisodes)
            ? rawEpisodes
                .map((ep) => ep as { id?: unknown; index?: unknown })
                .filter(
                  (ep): ep is { id: string; index: number } =>
                    typeof ep.id === 'string' && typeof ep.index === 'number',
                )
            : [];
          const chapters = rawChapters
            .map((ch) => ch as { id?: unknown; derivationStale?: unknown })
            .filter(
              (ch): ch is { id: string; derivationStale?: unknown } => typeof ch.id === 'string',
            );

          // db 章摘要行（projectId 未注册 → 空 = 全章未提取，如实）。
          const projectId = getProject(path.resolve(projectPath))?.projectId;
          const summaries = projectId ? listChapterSummaries(projectId) : [];
          const summaryByEpisode = new Map(summaries.map((row) => [row.episodeId, row]));
          const { readChapterDerivationStateMapReadOnly } = await import(
            '../db/chapterDerivationState'
          );
          const derivationStateMap = readChapterDerivationStateMapReadOnly(projectPath);

          const entries = chapters
            .filter((ch) => chapterId === undefined || ch.id === chapterId)
            .map((ch) => {
              const episodeId = resolveEpisodeIdForChapter(episodes, chapters, ch.id);
              const row = episodeId !== undefined ? summaryByEpisode.get(episodeId) : undefined;
              const synopsisStale =
                typeof row?.summary.degradedNote === 'string' &&
                row.summary.degradedNote.includes(MENTION_SYNOPSIS_STALE_NOTE);
              const summaryPresent = row !== undefined;
              const sqliteState = derivationStateMap.get(ch.id);
              const derivationStaleFlag =
                sqliteState !== undefined ? sqliteState.stale : ch.derivationStale === true;
              return {
                chapterId: ch.id,
                ...(episodeId !== undefined ? { episodeId } : {}),
                summaryPresent,
                synopsisStale,
                stale: synopsisStale || !summaryPresent || derivationStaleFlag,
              };
            });
          return { chapters: entries };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          getLogger().warn(
            { err: msg, projectPath },
            'closure:chapter-derivation-status failed → empty (best-effort query)',
          );
          return { chapters: [] };
        }
      },
    },
  );

  // 2A 写后改稿三层防遗忘闭环：持久化 stale 章节清单只读 IPC（冷重启不丢失，供 UI Toast 与写作页提示）。
  registerGuardedIpc<[string], StaleChapterNoticeItem[]>('closure:list-stale-chapters', {
    frame: 'main',
    handler: async (event, projectPath: string): Promise<StaleChapterNoticeItem[]> => {
      if (typeof projectPath !== 'string' || projectPath.trim().length === 0) return [];
      assertSenderBoundToProject(event, {
        projectDir: projectPath,
        channel: 'closure:list-stale-chapters',
      });
      assertSafePath(projectPath);
      return listStaleChaptersForProject(projectPath);
    },
  });
}

export async function prepareChapterChainSessionForIpc(
  input: PrepareChapterChainSessionInput & {
    readonly tavernScene?: 'chapter_draft' | 'chapter_revision';
    readonly revisionIntent?: unknown;
  },
): Promise<PrepareChapterChainSessionResult | null> {
  assertSafePath(input.projectPath);
  const scene: 'chapter_draft' | 'chapter_revision' =
    input.tavernScene ??
    (input.revisionIntent !== undefined ||
    input.continuation === true ||
    Boolean(
      input.chapterBrief &&
        typeof input.chapterBrief === 'object' &&
        'revisionIntent' in input.chapterBrief &&
        (input.chapterBrief as { revisionIntent?: unknown }).revisionIntent,
    )
      ? 'chapter_revision'
      : 'chapter_draft');
  const targetChapterId = input.chapterId ?? input.landingTarget;
  const resolvedTavern =
    input.tavernSovereignty === undefined
      ? resolveTavernSovereigntyForChapterChain(input.projectPath, {
          ...(targetChapterId ? { targetChapterId } : {}),
          scene,
        })
      : null;
  return prepareChapterChainSession(
    resolvedTavern ? { ...input, tavernSovereignty: resolvedTavern.sovereignty } : input,
  );
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  }
  return 0;
}

const STALE_ADULT_ONLY_OPTS = { stripAdultOnly: true, stripAuthorOnly: false } as const;

function resolveStaleSyncAllowAdult(
  projectPath: string,
  options?: { allowAdult?: boolean; targetTrack?: EffectiveRatingTrack; readContext?: unknown },
): { allowAdult: boolean; track: EffectiveRatingTrack } {
  if (isShowcaseSandboxTarget(projectPath)) {
    return { allowAdult: false, track: 'all_ages' };
  }
  if (options?.targetTrack !== undefined) {
    return {
      allowAdult: doesEffectiveRatingTrackAllowAdult(options.targetTrack),
      track: options.targetTrack,
    };
  }
  const decision = resolveProjectEffectiveRatingTrack(
    projectPath,
    options?.readContext ? { readContext: options.readContext } : undefined,
  );
  if (options?.allowAdult !== undefined) {
    return {
      allowAdult: options.allowAdult === true && decision.allowAdult,
      track: options.allowAdult === true && decision.allowAdult ? decision.track : 'all_ages',
    };
  }
  return { allowAdult: decision.allowAdult, track: decision.track };
}

function isChapterExcludedForStaleTrack(
  projectPath: string,
  chapterId: string,
  episodeId: string | undefined,
  relFile: string,
  chapterRecord: Record<string, unknown> | undefined,
  track: EffectiveRatingTrack,
  adultIds: ReadonlySet<string>,
  chapterTrackMap: ReadonlyMap<string, ReturnType<typeof readProjectChapterTrackMetadata>>,
): boolean {
  if (doesEffectiveRatingTrackAllowAdult(track)) return false;
  const normalizedChId = normalizeChapterIdParam(chapterId);
  if (adultIds.has(chapterId) || adultIds.has(normalizedChId)) return true;
  if (episodeId && adultIds.has(episodeId)) return true;
  if (chapterRecord && isRestrictedJsonRecord(chapterRecord, STALE_ADULT_ONLY_OPTS)) return true;
  const trackMeta =
    chapterTrackMap.get(chapterId) ??
    chapterTrackMap.get(normalizedChId) ??
    readProjectChapterTrackMetadata(projectPath, normalizedChId);
  if (shouldExcludeChapterFromTrack(trackMeta, track)) return true;
  if (isRestrictedAdultRelativePath(relFile)) return true;
  try {
    const absFile = path.resolve(projectPath, relFile);
    assertWithinProject(projectPath, absFile);
    if (existsSync(absFile) && hasRestrictedFrontmatterFileSync(absFile, STALE_ADULT_ONLY_OPTS)) {
      return true;
    }
  } catch {
    // Ignore invalid path; handled by caller path guard.
  }
  return false;
}

export async function listStaleChaptersForProject(
  projectPath: string,
  options?: { allowAdult?: boolean; targetTrack?: EffectiveRatingTrack; readContext?: unknown },
): Promise<StaleChapterNoticeItem[]> {
  try {
    assertSafePath(projectPath);
  } catch {
    return [];
  }
  try {
    const { loadProject } = await import('../sync');
    const doc = loadProject(projectPath) as Record<string, unknown> | null;
    if (doc === null) return [];

    const rawEpisodes = doc.episode_outlines;
    const rawChapters = (doc.novel as { chapters?: unknown } | undefined)?.chapters;
    if (!Array.isArray(rawChapters)) return [];

    const { allowAdult, track } = resolveStaleSyncAllowAdult(projectPath, options);
    const adultIds = allowAdult ? new Set<string>() : collectAdultProjectEpisodeIds(projectPath);
    const chapterTrackMap = allowAdult
      ? new Map()
      : buildProjectChapterTrackMap(path.resolve(projectPath));

    const episodes = Array.isArray(rawEpisodes)
      ? rawEpisodes
          .map((ep) => ep as { id?: unknown; index?: unknown; title?: unknown })
          .filter(
            (ep): ep is { id: string; index: number; title?: string } =>
              typeof ep.id === 'string' && typeof ep.index === 'number',
          )
      : [];
    const chapters = rawChapters
      .map(
        (ch) =>
          ch as {
            id?: unknown;
            title?: unknown;
            sort_order?: unknown;
            derivationStale?: unknown;
            sections?: unknown;
          },
      )
      .filter(
        (
          ch,
        ): ch is {
          id: string;
          title?: string;
          sort_order?: number;
          derivationStale?: unknown;
          sections?: unknown;
        } => typeof ch.id === 'string',
      );

    const projectId = getProject(path.resolve(projectPath))?.projectId;
    const summaries = projectId ? listChapterSummaries(projectId) : [];
    const summaryByEpisode = new Map(summaries.map((row) => [row.episodeId, row]));
    const { readChapterDerivationStateMapReadOnly } = await import('../db/chapterDerivationState');
    const derivationStateMap = readChapterDerivationStateMapReadOnly(projectPath);

    const conservativeMentionByEpisode = new Map<string, number>();
    if (projectId) {
      try {
        const { queryMentionLedger } = await import('../db/mentionLedgerRepository');
        const mentions = queryMentionLedger(projectId);
        for (const row of mentions) {
          if (row.source === 'conservative') {
            const ts = parseTimestampMs(row.updatedAt);
            const prev = conservativeMentionByEpisode.get(row.episodeId) ?? 0;
            if (ts >= prev) conservativeMentionByEpisode.set(row.episodeId, ts);
          }
        }
      } catch {
        // Best-effort mention table read.
      }
    }

    const items: StaleChapterNoticeItem[] = [];
    for (const ch of chapters) {
      const episodeId = resolveEpisodeIdForChapter(episodes, chapters, ch.id);
      const sections = Array.isArray(ch.sections)
        ? (ch.sections as Array<{ content_file?: unknown }>)
        : [];
      const relFile =
        typeof sections[0]?.content_file === 'string' && sections[0].content_file.trim().length > 0
          ? sections[0].content_file.trim()
          : `chapters/${ch.id}.md`;
      if (
        !allowAdult &&
        isChapterExcludedForStaleTrack(
          projectPath,
          ch.id,
          episodeId,
          relFile,
          ch as unknown as Record<string, unknown>,
          track,
          adultIds,
          chapterTrackMap,
        )
      ) {
        continue;
      }

      const summaryRow = episodeId !== undefined ? summaryByEpisode.get(episodeId) : undefined;
      const staleReasons: string[] = [];
      let updatedAt = 0;

      const degradedNote =
        typeof summaryRow?.summary.degradedNote === 'string'
          ? summaryRow.summary.degradedNote.trim()
          : '';
      if (degradedNote.includes(MENTION_SYNOPSIS_STALE_NOTE)) {
        staleReasons.push('summary-stale');
        updatedAt = Math.max(updatedAt, parseTimestampMs(summaryRow?.updatedAt));
      } else if (degradedNote.length > 0 && /stale|修改|过期|降档|失败/i.test(degradedNote)) {
        staleReasons.push('derivation-degraded');
        updatedAt = Math.max(updatedAt, parseTimestampMs(summaryRow?.updatedAt));
      }

      if (episodeId !== undefined && conservativeMentionByEpisode.has(episodeId)) {
        staleReasons.push('mention-degraded');
        updatedAt = Math.max(updatedAt, conservativeMentionByEpisode.get(episodeId) ?? 0);
      }

      const sqliteDerivationState = derivationStateMap.get(ch.id);
      const isDerivationStale =
        sqliteDerivationState !== undefined
          ? sqliteDerivationState.stale
          : ch.derivationStale === true;
      if (isDerivationStale) {
        staleReasons.push('derivation-stale');
        if (sqliteDerivationState && sqliteDerivationState.updatedAtMs > updatedAt) {
          updatedAt = sqliteDerivationState.updatedAtMs;
        }
      }

      if (staleReasons.length === 0) continue;

      try {
        const absFile = path.resolve(projectPath, relFile);
        assertWithinProject(projectPath, absFile);
        if (existsSync(absFile)) {
          const mtime = Math.floor(statSync(absFile).mtimeMs);
          if (Number.isSafeInteger(mtime) && mtime > updatedAt) updatedAt = mtime;
        }
      } catch {
        // Ignore stat failures.
      }

      const title =
        typeof ch.title === 'string' && ch.title.trim().length > 0
          ? ch.title.trim()
          : episodeId
            ? episodes.find((e) => e.id === episodeId)?.title?.trim()
            : undefined;

      const parsedItem = staleChapterNoticeItemSchema.safeParse({
        chapterId: ch.id,
        ...(episodeId ? { episodeId } : {}),
        ...(title ? { title: title.slice(0, 512) } : {}),
        staleReasons: [...new Set(staleReasons)],
        updatedAt,
      });
      if (parsedItem.success) {
        items.push(parsedItem.data);
      }
    }

    return items.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), projectPath },
      'listStaleChaptersForProject failed → empty (best-effort)',
    );
    return [];
  }
}

async function finalizeReExtractedChapterPostWrite(input: {
  projectPath: string;
  chapterId: string;
  episodeId?: string;
  autonomy: 'readonly' | 'suggest' | 'auto';
  result: ReExtractChapterResult;
  refreshPrefix: 're_extract' | 'sync_chapter_state';
  logLabel?: string;
}): Promise<void> {
  const { projectPath, chapterId, episodeId, autonomy, result, refreshPrefix, logLabel } = input;
  const resolvedChapterId = result.chapterId ?? chapterId;
  const resolvedEpisodeId = result.episodeId ?? episodeId;
  try {
    const chapterPath = path.join(projectPath, 'chapters', `${resolvedChapterId}.md`);
    assertWithinProject(projectPath, chapterPath);
    if (existsSync(chapterPath)) {
      const bodyText = stripChapterFrontmatter(readFileSync(chapterPath, 'utf-8'));
      if (bodyText.trim().length > 0) {
        await writeLintChapterLedger({ projectPath, chapterId: resolvedChapterId, text: bodyText });
        await settleChapterProseAndEvolution({
          projectPath,
          chapterId: resolvedChapterId,
          ...(resolvedEpisodeId ? { episodeId: resolvedEpisodeId } : {}),
          text: bodyText,
          permissionMode: autonomy,
          onRecordSelfEvolution: recordVerifiedChapterSelfEvolution,
        });
      }
    }
  } catch (lintErr) {
    if (logLabel) {
      getLogger().warn(
        {
          err: lintErr instanceof Error ? lintErr.message : String(lintErr),
          projectPath,
          chapterId: resolvedChapterId,
        },
        `${logLabel}: lint/evolution settlement skipped (best-effort)`,
      );
    }
  }
  const settled = await settleStorySyncSettingMdPatches(projectPath, resolvedChapterId, result);
  if (!settled.blocked) {
    await clearChapterStaleAfterReExtractBestEffort(projectPath, resolvedChapterId);
  }
  void import('../graphRag/applicationProduction')
    .then((m) =>
      m.scheduleBestEffortSdkNwmPostWriteRefresh({
        projectPath,
        reason: `${refreshPrefix}:${resolvedChapterId}`,
      }),
    )
    .catch(() => undefined);
}

/**
 * 供 `sync_chapter_state` 工具复用的单源章节状态同步引擎（与 `closure:re-extract-chapter` 等价）。
 * 在 Leader 活跃会话内调用时以 `callerSessionId` 重入项目租约，避免自锁 `project_run_active`。
 */
export async function executeSyncChapterStateForTool(input: {
  projectPath: string;
  sessionId?: string;
  chapterId?: string;
  episodeId?: string;
  autoApply?: boolean;
  permissionMode?: SessionPermissionMode;
  signal?: AbortSignal;
  readContext?: unknown;
  allowAdult?: boolean;
  targetTrack?: EffectiveRatingTrack;
}): Promise<{
  ok: boolean;
  chapterId?: string;
  episodeId?: string;
  reason?: string;
  result?: ReExtractChapterResult;
  staleChapters?: StaleChapterNoticeItem[];
}> {
  const { projectPath, sessionId, autoApply, permissionMode, signal } = input;
  assertWritableSafePath(projectPath);

  const { allowAdult, track } = resolveStaleSyncAllowAdult(projectPath, {
    allowAdult: input.allowAdult,
    targetTrack: input.targetTrack,
    readContext: input.readContext,
  });
  let chapterId = input.chapterId?.trim() ? normalizeChapterIdParam(input.chapterId) : undefined;
  let episodeId = input.episodeId?.trim() || undefined;

  const { loadProject } = await import('../sync');
  const doc = loadProject(projectPath) as Record<string, unknown> | null;
  const rawEpisodes = Array.isArray(doc?.episode_outlines)
    ? (doc!.episode_outlines as Array<{ id?: unknown; index?: unknown }>).filter(
        (ep): ep is { id: string; index: number } =>
          typeof ep.id === 'string' && typeof ep.index === 'number',
      )
    : [];
  const rawChapters = Array.isArray((doc?.novel as { chapters?: unknown } | undefined)?.chapters)
    ? (
        doc!.novel as {
          chapters: Array<{ id?: unknown; sort_order?: unknown; sections?: unknown }>;
        }
      ).chapters.filter(
        (ch): ch is { id: string; sort_order?: number; sections?: unknown } =>
          typeof ch.id === 'string',
      )
    : [];

  if (!chapterId && episodeId) {
    chapterId = resolveChapterIdForEpisode(rawEpisodes, rawChapters, episodeId) ?? undefined;
  }

  if (!chapterId) {
    const staleList = await listStaleChaptersForProject(projectPath, {
      allowAdult,
      targetTrack: track,
      readContext: input.readContext,
    });
    if (staleList.length === 1) {
      chapterId = staleList[0]!.chapterId;
      episodeId = episodeId ?? staleList[0]!.episodeId;
    } else if (staleList.length > 1) {
      return {
        ok: false,
        reason: `当前有 ${staleList.length} 个待同步章节（${staleList.map((s) => s.chapterId).join('、')}），请指定 chapterId 或 episodeId 后同步。`,
        staleChapters: staleList,
      };
    } else {
      return {
        ok: false,
        reason: '未指定 chapterId/episodeId，且当前项目没有待同步的修改章节。',
        staleChapters: [],
      };
    }
  }

  if (!allowAdult && chapterId) {
    const adultIds = collectAdultProjectEpisodeIds(projectPath);
    const chapterTrackMap = buildProjectChapterTrackMap(path.resolve(projectPath));
    const matchedChapter = rawChapters.find(
      (c) => normalizeChapterIdParam(c.id) === chapterId || c.id === chapterId,
    );
    const resolvedEpId =
      episodeId ?? resolveEpisodeIdForChapter(rawEpisodes, rawChapters, chapterId);
    const sections = Array.isArray(matchedChapter?.sections)
      ? (matchedChapter!.sections as Array<{ content_file?: unknown }>)
      : [];
    const relFile =
      typeof sections[0]?.content_file === 'string' && sections[0].content_file.trim().length > 0
        ? sections[0].content_file.trim()
        : `chapters/${chapterId}.md`;
    if (
      isChapterExcludedForStaleTrack(
        projectPath,
        chapterId,
        resolvedEpId,
        relFile,
        matchedChapter as unknown as Record<string, unknown> | undefined,
        track,
        adultIds,
        chapterTrackMap,
      )
    ) {
      return {
        ok: false,
        chapterId,
        episodeId: resolvedEpId,
        reason: `rating-track-blocked: 当前非成人轨道（${track}）禁止同步或重提取成人受限章节。`,
      };
    }
  }

  const autonomy: 'readonly' | 'suggest' | 'auto' =
    autoApply === true &&
    permissionMode !== undefined &&
    isAuthorizedDirectWriteMode(permissionMode)
      ? 'auto'
      : 'suggest';

  return withProjectPersistenceAdmission(projectPath, async () => {
    const leaseId = sessionId?.trim() || `${CHAIN_RUN_LEASE_ID}:${randomUUID()}`;
    const runGate = acquireProjectRun(projectPath, leaseId);
    if (!runGate.ok) {
      return {
        ok: false,
        chapterId,
        episodeId,
        reason: `project_run_active|heldBy=${runGate.held.sessionId}|project=${runGate.held.projectPath}`,
      };
    }
    const runtime = getAgentRuntime();
    const abortController = new AbortController();
    const onAbort = () => abortController.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const parent = runtime.createSession({
      agentName: 'chapter-reextract',
      projectPath,
      mode: autonomy,
    });
    if (!sessionId?.trim()) {
      setChainRunStubSession(projectPath, leaseId, parent.id);
    }
    registerStreamAbortController(parent.id, abortController);
    let archivePending = false;
    try {
      captureStorySyncBaselinesFromDisk(projectPath);
      const result = await runtime.reExtractChapter(parent.id, {
        chapterId,
        abort: abortController.signal,
      });
      if (result.ok && result.storySync && result.storySync.patches.length > 0) {
        archivePending = true;
        try {
          const staged = await stageStorySyncFeedback({
            patches: result.storySync.patches,
            producerOutput: result.storySync,
            runId: result.storySync.runId,
            chapterId: result.chapterId ?? chapterId,
            projectPath,
            sessionId: parent.id,
            permissionMode: autonomy,
          });
          result.storySyncDraft = staged.draft;
          archivePending = false;
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          return {
            ok: false,
            chapterId: result.chapterId ?? chapterId,
            episodeId: result.episodeId ?? episodeId,
            reason: `workbench-legacy-archive-failed: ${reason}`,
            result,
          };
        }
      }
      if (result.ok) {
        await finalizeReExtractedChapterPostWrite({
          projectPath,
          chapterId,
          episodeId,
          autonomy,
          result,
          refreshPrefix: 'sync_chapter_state',
        });
      }
      return {
        ok: result.ok,
        chapterId: result.chapterId ?? chapterId,
        episodeId: result.episodeId ?? episodeId,
        ...(result.reason ? { reason: result.reason } : {}),
        result,
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      unregisterStreamAbortController(parent.id, abortController);
      try {
        if (!archivePending && typeof runtime.deleteSession === 'function')
          runtime.deleteSession(parent.id);
      } catch {
        // Ignore transient stub cleanup error.
      }
      runGate.release();
    }
  });
}

export {
  reviewExistingChapterForProject,
  type ReviewExistingChapterResult,
} from '../runtime/closureChain/standaloneChapterReviewRunner';
import { withRetrievalQuerySession } from '../db/retrievalQuerySession';
