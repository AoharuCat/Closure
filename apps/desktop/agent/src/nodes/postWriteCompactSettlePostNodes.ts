import {
  FEEDBACK_LEDGER_ARTIFACT_KEYS,
  collectAssetCardAliases,
  type FeedbackArtifactKey,
} from '@closure/shared-contracts';
import { getSession } from '../agent/session';
import type { NodeRunInput } from '../contracts/run';
import { executeChainToolCall } from '../gateway';
import { logger } from '../logger';
import { currentChainNodeScope } from '../runtime/chainNodeScope';
import type { SessionPermissionMode } from '../runtime/toolPolicy';
import { registry } from '../tool/registry';
import type { ToolContext } from '../types';
import { settleConditionalFeedbackTtlAfterChapterSync } from '../writing-rules/conditionalFeedbackCompiler';
import { createChapterSummaryNode } from './chapter-summary-node';
import {
  buildCompactStorySyncTopLevelArtifact,
  resolveCompactStorySyncContext,
} from './compactChapterChain';
import { createEmotionVerifyNode } from './emotion-verify-node';
import { createFeedbackLedgerNode } from './feedback-ledger-node';
import { isAbortError } from './llm-node';
import { createMentionLedgerNode } from './mention-ledger-node';
import { currentNativeChapterOperation } from './native-chapter-operation';
import { createPostAcceptAtlasSemanticReviewCallback } from './postWriteAtlasSemanticReview';
import { runPostAcceptAtlasSyncReflow } from './postWriteAtlasSyncHelper';
import type { CompactPostWriteNodeDeps, CompactPostWriteResult } from './postWriteCompactPipeline';
import { settleChapterProseAndEvolution } from './postWriteEvolutionSettle';
import { SELF_REVISION_LESSONS_ARTIFACT_KEY } from './screenwritingProseAuditor';
import { loadStorySyncContext } from './story-sync-agent';
import { createStoryTimeDriftNode } from './storytime-drift-node';

export async function settleCompactEmotionSummaryDrift(params: {
  input: NodeRunInput;
  raw?: CompactPostWriteResult;
  deps: CompactPostWriteNodeDeps;
  episodeId?: string;
  settleToolCtx: ToolContext | null;
  settlementSummary: Record<string, unknown>;
  phase: 'emotion' | 'summary_and_drift';
}): Promise<void> {
  const { input, raw, deps, episodeId, settleToolCtx, settlementSummary, phase } = params;
  const { run } = input;
  const blockStatuses = raw?.primary?.blockStatuses;
  if (phase === 'emotion') {
    if (blockStatuses?.emotionDelta === 'missing_stale') {
      settlementSummary.emotionVerify = { skipped: 'emotionDelta missing_stale' };
      return;
    }
    try {
      const emotionRes = await createEmotionVerifyNode().run(input);
      run.artifacts[emotionRes.stateKey] = emotionRes.artifact;
      settlementSummary.emotionVerify = {
        degraded: (emotionRes.artifact as { degraded?: boolean } | undefined)?.degraded === true,
      };
    } catch (err) {
      if (isAbortError(err)) throw err;
      logger.warn(
        { episodeId, err: err instanceof Error ? err.message : String(err) },
        'post-write-settle: emotion-verify failed (continuing)',
      );
    }
    return;
  }

  if (blockStatuses?.synopsis === 'missing_stale') {
    settlementSummary.chapterSummary = {
      materialized: false,
      skipped: 'synopsis missing_stale',
    };
  } else {
    try {
      const summaryRes = await createChapterSummaryNode({
        sessionId: deps.sessionId || settleToolCtx?.sessionId || 'compact-settle',
        signal: deps.llmDeps?.signal,
      }).run(input);
      run.artifacts[summaryRes.stateKey] = summaryRes.artifact;
      const sm = summaryRes.artifact as { ok?: boolean; reason?: string } | undefined;
      settlementSummary.chapterSummary = {
        materialized: sm?.ok === true,
        ...(sm?.reason ? { reason: sm.reason } : {}),
      };
    } catch (err) {
      if (isAbortError(err)) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn({ episodeId, err: msg }, 'post-write-settle: chapter-summary failed');
      settlementSummary.chapterSummary = { materialized: false, error: msg };
    }
  }

  if (blockStatuses?.timelineEvents === 'missing_stale') {
    settlementSummary.storytimeDrift = {
      checked: false,
      skipped: 'timelineEvents missing_stale',
    };
  } else {
    try {
      const driftRes = await createStoryTimeDriftNode().run(input);
      run.artifacts[driftRes.stateKey] = driftRes.artifact;
      const dm = driftRes.artifact as { checked?: boolean; warnings?: unknown[] } | undefined;
      settlementSummary.storytimeDrift = {
        checked: dm?.checked === true,
        warningCount: Array.isArray(dm?.warnings) ? dm.warnings.length : 0,
      };
    } catch (err) {
      if (isAbortError(err)) throw err;
      logger.warn(
        { episodeId, err: err instanceof Error ? err.message : String(err) },
        'post-write-settle: storytime-drift failed (continuing)',
      );
    }
  }
}

export async function settleCompactMentionsAndStorySync(params: {
  input: NodeRunInput;
  raw: CompactPostWriteResult;
  deps: CompactPostWriteNodeDeps;
  episodeId?: string;
  chapterId: string;
  effectiveTitle: string;
  draftText?: string;
  resolvedProjectPath?: string;
  allowAdult: boolean;
  settlementSummary: Record<string, unknown>;
}): Promise<void> {
  const {
    input,
    raw,
    deps,
    episodeId,
    chapterId,
    effectiveTitle,
    draftText,
    resolvedProjectPath,
    allowAdult,
    settlementSummary,
  } = params;
  const { run } = input;
  const rawStorySync = raw.artifacts['story.sync'];
  const diskContext =
    rawStorySync &&
    typeof rawStorySync === 'object' &&
    !Array.isArray(rawStorySync) &&
    resolvedProjectPath
      ? await loadStorySyncContext(resolvedProjectPath, episodeId, {
          allowAdult,
          artifacts: run.artifacts,
        }).catch(() => null)
      : null;
  const syncContext = resolveCompactStorySyncContext({
    run,
    diskContext,
    explicitFieldVersions: deps.fieldVersions,
    allowAdult,
  });

  if (typeof draftText === 'string' && draftText.trim().length > 0) {
    const mentionRows: Array<{
      episodeId: string;
      chapterId: string;
      entityId: string;
      entityName: string;
      presence: 'present';
      matchCount: number;
    }> = [];
    for (const card of syncContext.existingAssetCards) {
      if (card.type !== 'character') continue;
      const terms = Array.from(
        new Set([card.name, ...collectAssetCardAliases(card)].filter((t) => t.trim().length > 0)),
      );
      let count = 0;
      for (const term of terms) {
        let pos = 0;
        while ((pos = draftText.indexOf(term, pos)) !== -1) {
          count++;
          pos += term.length;
        }
      }
      if (count > 0) {
        mentionRows.push({
          episodeId: episodeId ?? chapterId,
          chapterId,
          entityId: card.id,
          entityName: card.name,
          presence: 'present',
          matchCount: count,
        });
      }
    }
    if (mentionRows.length > 0) run.artifacts['mention_ledger_rows'] = mentionRows;
  }

  try {
    const mentionRes = await createMentionLedgerNode().run(input);
    run.artifacts[mentionRes.stateKey] = mentionRes.artifact;
    const mm = mentionRes.artifact as
      | { ok?: boolean; rowCount?: number; reason?: string }
      | undefined;
    if (mm?.ok === true) {
      settlementSummary.mentionLedger = { ok: true, rowCount: mm.rowCount ?? 0 };
    } else if (Array.isArray(run.artifacts['mention_ledger_rows'])) {
      settlementSummary.mentionLedger = {
        ok: false,
        rowCount: (run.artifacts['mention_ledger_rows'] as unknown[]).length,
        ...(mm?.reason ? { reason: mm.reason } : {}),
      };
    }
  } catch (err) {
    if (isAbortError(err)) throw err;
    logger.warn(
      { episodeId, err: err instanceof Error ? err.message : String(err) },
      'post-write-settle: mention-ledger failed (continuing)',
    );
  }

  if (rawStorySync && typeof rawStorySync === 'object' && !Array.isArray(rawStorySync)) {
    const topStorySync = buildCompactStorySyncTopLevelArtifact({
      runId: run.runId,
      rawStorySync: rawStorySync as Record<string, unknown>,
      fallbackTitle: effectiveTitle,
      fieldVersions: syncContext.fieldVersions,
      existingAssetCards: syncContext.existingAssetCards,
      existingRelationshipGraph: syncContext.existingRelationshipGraph,
    });
    const hasGenerate = typeof deps.llmDeps?.generate === 'function';
    run.artifacts['story.sync'] = resolvedProjectPath
      ? await runPostAcceptAtlasSyncReflow({
          projectPath: resolvedProjectPath,
          sessionId: deps.sessionId,
          episodeId,
          chapterId,
          artifacts: run.artifacts,
          storySyncArtifact: topStorySync,
          nativeTurnReference: deps.nativeTurnReference,
          proposeAtlasSync: deps.proposeAtlasSync,
          autoReflowAtlasSync: deps.autoReflowAtlasSync,
          reviewAtlasSync: deps.reviewAtlasSync,
          buildDefaultSemanticReview: hasGenerate
            ? (ctx) =>
                createPostAcceptAtlasSemanticReviewCallback({
                  llmDeps: deps.llmDeps!,
                  projectPath: ctx.projectPath,
                  sessionId: ctx.sessionId,
                  episodeId: ctx.episodeId,
                  chapterId: ctx.chapterId,
                  artifacts: ctx.artifacts,
                  candidates: ctx.candidates,
                })
            : undefined,
          signal: deps.llmDeps?.signal,
        })
      : topStorySync;
  }
}

export async function settleCompactFeedbackAndEvolution(params: {
  input: NodeRunInput;
  episodeId?: string;
  chapterId: string;
  draftText?: string;
  allowAdult: boolean;
  settleToolCtx: ToolContext | null;
  settlementSummary: Record<string, unknown>;
}): Promise<void> {
  const { input, episodeId, chapterId, draftText, allowAdult, settleToolCtx, settlementSummary } =
    params;
  const { run } = input;
  const activeNativeOp = currentNativeChapterOperation();
  const activeChainScope = currentChainNodeScope();
  if (
    activeNativeOp &&
    activeNativeOp.projectPath === run.projectPath &&
    activeChainScope?.effectSessionId
  ) {
    const fbRes = await createFeedbackLedgerNode().run(input);
    run.artifacts[fbRes.stateKey] = fbRes.artifact;
    const fbm = fbRes.artifact as {
      written?: FeedbackArtifactKey[];
      failed?: Array<{ artifactKey: FeedbackArtifactKey; reason: string }>;
      proseEvolution?: unknown;
    };
    if (fbm.written?.length || fbm.failed?.length) {
      settlementSummary.feedbackLedger = {
        writtenKeys: fbm.written ?? [],
        ...(fbm.failed?.length ? { failedKeys: fbm.failed } : {}),
      };
    }
    if (fbm.proseEvolution) settlementSummary.proseEvolution = fbm.proseEvolution;
    if (run.artifacts['conditional_feedback_ttl_settle']) {
      settlementSummary.conditionalFeedbackTtl = run.artifacts['conditional_feedback_ttl_settle'];
    }
    return;
  }

  const writtenKeys: FeedbackArtifactKey[] = [];
  const failedKeys: Array<{ artifactKey: FeedbackArtifactKey; error: string }> = [];
  if (episodeId && settleToolCtx) {
    const feedbackTool = registry.get('feedback_ledger_write');
    if (feedbackTool) {
      for (const artifactKey of FEEDBACK_LEDGER_ARTIFACT_KEYS) {
        const artifact = run.artifacts[artifactKey];
        if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) continue;
        try {
          const res = await executeChainToolCall({
            tool: feedbackTool,
            toolId: 'feedback_ledger_write',
            params: { episodeId, artifactKey, payload: artifact },
            ctx: settleToolCtx,
            grant: { workflowId: 'chapter-chain', stage: 'feedback-ledger' },
          });
          if (res.metadata?.ok === true) writtenKeys.push(artifactKey);
          else {
            failedKeys.push({
              artifactKey,
              error: typeof res.metadata?.reason === 'string' ? res.metadata.reason : res.output,
            });
          }
        } catch (err) {
          if (isAbortError(err) || settleToolCtx.abort?.aborted) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn(
            { episodeId, artifactKey, err: msg },
            'post-write-settle: feedback_ledger_write failed',
          );
          failedKeys.push({ artifactKey, error: msg });
        }
      }
      if (writtenKeys.length > 0 || failedKeys.length > 0) {
        settlementSummary.feedbackLedger = {
          writtenKeys,
          ...(failedKeys.length > 0 ? { failedKeys } : {}),
        };
      }
    }
  }
  let proseEvolution: unknown;
  if (run.projectPath && typeof draftText === 'string' && draftText.trim().length > 0) {
    const sid = activeChainScope?.effectSessionId;
    const em = run.artifacts['session_permission_mode'];
    const permModes = ['discussion', 'execution', 'readonly', 'suggest', 'auto'] as const;
    const resolvedPermissionMode: SessionPermissionMode =
      (sid ? getSession(sid)?.permissionMode : undefined) ??
      (permModes.includes(em as SessionPermissionMode)
        ? (em as SessionPermissionMode)
        : 'execution');
    proseEvolution = await settleChapterProseAndEvolution({
      projectPath: run.projectPath,
      chapterId,
      ...(episodeId ? { episodeId } : {}),
      text: draftText,
      permissionMode: resolvedPermissionMode,
      allowAdult,
      lessonCandidates: Array.isArray(run.artifacts[SELF_REVISION_LESSONS_ARTIFACT_KEY])
        ? (run.artifacts[SELF_REVISION_LESSONS_ARTIFACT_KEY] as unknown[])
        : undefined,
    });
    run.artifacts['post_write_evolution_settle'] = proseEvolution;
    settlementSummary.proseEvolution = proseEvolution;

    if (resolvedPermissionMode === 'execution' || resolvedPermissionMode === 'auto') {
      const ttlSettle = settleConditionalFeedbackTtlAfterChapterSync({
        projectPath: run.projectPath,
        artifacts: run.artifacts,
        episodeId,
        chapterId,
        reviewArtifact: run.artifacts['review.multi'] ?? run.artifacts['multi_review'],
      });
      if (ttlSettle.updatedRuleIds.length > 0) {
        run.artifacts['conditional_feedback_ttl_settle'] = ttlSettle;
        settlementSummary.conditionalFeedbackTtl = ttlSettle;
      }
    }
  }
  run.artifacts['feedback_ledger'] = {
    runId: run.runId,
    episodeId: episodeId ?? null,
    written: writtenKeys,
    failed: failedKeys,
    ...(proseEvolution ? { proseEvolution } : {}),
    summary: `${writtenKeys.length}/${FEEDBACK_LEDGER_ARTIFACT_KEYS.length} artifacts persisted to feedback ledger`,
  };
}
