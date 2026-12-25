import { overwriteMessagesFile } from '../../agent/persistence';
import { flushSessionTranscript, getSession, isNativeEphemeralSession } from '../../agent/session';
import {
  buildPostCompactionRehydrationBlock,
  compactConversationHardCut,
  createDefaultContextState,
  pruneContextDeterministically,
  type ContextState,
} from '../../context/contextManager';
import {
  compactWithSummarization,
  type CompactionResult,
  type SummarizationGenerateFn,
} from '../../context/summarizer';
import {
  COMPACTION_TARGET_RATIO,
  COMPACTION_TARGET_TOKENS,
  DEFAULT_REDLINE_PERCENT,
  estimateMessagesTokens,
  estimateTokens,
  isProjectionOverflow,
  resolveContextWindowTokens,
} from '../../context/tokenEstimator';
import { logger } from '../../logger';
import { renderSkillPayload } from '../../skill/payload';
import { bumpCompactionEpoch } from '../../tool/readCacheAndRange';
import type { SessionState } from '../../types';
import { resolveActiveSkillLayers } from '../activeSkillState';
import {
  assignmentContextWindowTokens,
  assignmentFallbackChain,
  assignmentModelRef,
  assignmentThinkingControl,
  resolveTaskModel,
} from '../taskModelRouting';
import { persistSession } from './eventsAndGuards';
import { skillScopeForProject } from './messagesAndAttachments';
import {
  preserveActiveMethodologyAcrossCompaction,
  recordManualCompactionOutcome,
  toPublicManualCompactionReason,
  type ManualCompactionFailureReason,
  type ManualCompactionStructuredResult,
} from './skillCompactionHelpers';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';
import type { ManualCompactionOptions } from './types/sessionInputTypes';

export function createManualCompactMethod(args: {
  ctx: WorkflowRuntimeContext;
  syncSkillsForSession: (session: SessionState) => Promise<void>;
}) {
  const { ctx, syncSkillsForSession } = args;
  const { options, generateImpl, skillRegistry } = ctx;

  return async function manualCompactSessionWithOutcome(
    sessionId: string,
    opts?: ManualCompactionOptions,
  ): Promise<ManualCompactionStructuredResult> {
    const positiveInt = (n: unknown): number | undefined =>
      typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : undefined;
    const fail = (
      reason: ManualCompactionFailureReason,
      detail?: string,
    ): ManualCompactionStructuredResult => {
      recordManualCompactionOutcome(sessionId, {
        ok: false,
        reason,
        ...(detail ? { detail } : {}),
      });
      logger.warn(
        { sessionId, reason, ...(detail ? { err: detail } : {}) },
        `manualCompactSession: ${reason}`,
      );
      return {
        ok: false,
        reason: toPublicManualCompactionReason(reason),
        ...(detail ? { detail } : {}),
      };
    };
    const emitPostCompactionContextUsage = (
      sess: SessionState,
      compactedCount: number,
      explicitWindow?: number,
      rawUsedOverride?: number,
    ): void => {
      const effectiveWin =
        positiveInt(explicitWindow) ??
        positiveInt(assignmentContextWindowTokens(resolveTaskModel('dialogue'))) ??
        null;
      const ratio = sess.contextState?.tokenCalibrationRatio ?? 1;
      const tailMsgs =
        rawUsedOverride === undefined && compactedCount > 0 && sess.messages.length > compactedCount
          ? sess.messages.slice(compactedCount)
          : sess.messages;
      const rawUsed =
        rawUsedOverride ??
        (estimateTokens(sess.contextState?.compactedSummary ?? '') +
          estimateMessagesTokens(tailMsgs)) *
          (Number.isFinite(ratio) && ratio > 0 ? ratio : 1);
      options.onRuntimeEvent?.(sess.id, {
        type: 'context-usage',
        data: {
          usedTokens: Math.max(0, Math.round(rawUsed)),
          windowTokens: effectiveWin,
          redlinePercent: DEFAULT_REDLINE_PERCENT,
          provenance: 'native-prepared-estimate',
          compactionEnabled: true,
        },
      });
    };

    const session = getSession(sessionId);
    if (!session) return fail('session-not-found', 'session not in memory LRU');
    if (session.status === 'running') return fail('session-running', 'idle-only semantics');
    if (session.messages.length === 0) return fail('empty-session', 'no messages to compact');

    if (opts?.nativeCompact) {
      try {
        opts.abort?.throwIfAborted();
        opts.validateSource?.();
        const result = await opts.nativeCompact();
        opts.abort?.throwIfAborted();
        opts.validateSource?.();
        if (!result.changed)
          return fail('no-compactable-messages', 'native compaction reported unchanged');
        const bumped = bumpCompactionEpoch(sessionId);
        const baseState: ContextState = session.contextState ?? createDefaultContextState();
        session.contextState = {
          ...baseState,
          compactionCount: baseState.compactionCount + 1,
          compactionEpoch: bumped.compactionEpoch,
          lastCompactionAt: Date.now(),
          totalCompactedMessages: baseState.totalCompactedMessages + result.compactedCount,
          lastInjectedColdStartSkillHash: undefined,
        };
        session.updatedAt = Date.now();
        persistSession(session);
        recordManualCompactionOutcome(sessionId, {
          ok: true,
          compactedCount: result.compactedCount,
        });
        options.onRuntimeEvent?.(sessionId, {
          type: 'compaction',
          data: { compactedCount: result.compactedCount },
        });
        const metrics = result as { usedTokens?: number; windowTokens?: number | null };
        const nativeUsed =
          typeof metrics.usedTokens === 'number' && Number.isFinite(metrics.usedTokens)
            ? metrics.usedTokens
            : undefined;
        emitPostCompactionContextUsage(
          session,
          result.compactedCount,
          positiveInt(metrics.windowTokens) ?? opts.windowTokens,
          nativeUsed,
        );
        return { ok: true, compactedCount: result.compactedCount };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const isAbort =
          (typeof error === 'object' &&
            error !== null &&
            (error as { name?: unknown }).name === 'AbortError') ||
          detail === 'manual-compaction-stopped' ||
          opts.abort?.aborted === true;
        return fail(isAbort ? 'source-changed-or-aborted' : 'native-compaction-refused', detail);
      }
    }

    const extractionAssignment =
      opts?.generate === undefined ? resolveTaskModel('extraction') : undefined;
    const dialogueAssignment =
      opts?.generate === undefined
        ? (extractionAssignment ?? resolveTaskModel('dialogue'))
        : undefined;
    const compactionTaskType = extractionAssignment !== undefined ? 'extraction' : 'dialogue';
    const dialogueFallbacks = assignmentFallbackChain(dialogueAssignment);
    const summarizationGenerate: SummarizationGenerateFn =
      opts?.generate ??
      (async (msgs, system, abortSignal) => {
        const res = await generateImpl(msgs, system, [], abortSignal, {
          modelRef: assignmentModelRef(dialogueAssignment),
          thinking: assignmentThinkingControl(dialogueAssignment),
          sessionId,
          taskType: compactionTaskType,
          ...(dialogueFallbacks?.length ? { fallbacks: dialogueFallbacks } : {}),
        });
        return { content: res.content };
      });

    const windowTokens =
      opts?.windowTokens === undefined ? undefined : resolveContextWindowTokens(opts.windowTokens);
    const contextState = session.contextState ?? createDefaultContextState();
    const abort = opts?.abort ?? new AbortController().signal;
    const preCompactMessages = session.messages;
    const preCompactMethodology = resolveActiveSkillLayers(preCompactMessages).methodology?.skill;
    const stage1Pruned = pruneContextDeterministically({
      messages: preCompactMessages,
      preserveRecent: 6,
    });
    const messagesForSummary =
      stage1Pruned.prunedCount > 0 ? stage1Pruned.messages : preCompactMessages;
    let result: CompactionResult;
    try {
      abort.throwIfAborted();
      opts?.validateSource?.();
      result = await compactWithSummarization(messagesForSummary, {
        targetTokens:
          windowTokens !== undefined
            ? Math.max(0, Math.floor(windowTokens * COMPACTION_TARGET_RATIO))
            : COMPACTION_TARGET_TOKENS,
        preserveRecent: 6,
        existingSummary: contextState.compactedSummary,
        generate: summarizationGenerate,
        abort,
      });
    } catch (err) {
      return fail('summarization-failed', err instanceof Error ? err.message : String(err));
    }
    if (result.compactedCount === 0) return fail('no-compactable-messages', 'compactedCount was 0');

    let retained = result.retainedMessages;
    let summary = result.summary;
    if (windowTokens !== undefined) {
      const afterTokens = estimateTokens(summary) + estimateMessagesTokens(retained);
      if (isProjectionOverflow(afterTokens, contextState.tokenCalibrationRatio, windowTokens)) {
        const hardCut = compactConversationHardCut({
          messages: retained,
          existingSummary: summary,
          contextWindowTokens: windowTokens,
        });
        retained = hardCut.messages;
        summary = hardCut.summary;
        logger.warn(
          { sessionId, windowTokens, retained: retained.length },
          'manualCompactSession: post-compaction still over window, hard-cut applied',
        );
        if (
          isProjectionOverflow(
            estimateTokens(summary) + estimateMessagesTokens(retained),
            contextState.tokenCalibrationRatio,
            windowTokens,
          )
        ) {
          logger.warn(
            { sessionId, windowTokens },
            'manualCompactSession: still over window after hard-cut — next request may overflow; consider a larger-context model',
          );
        }
      }
    }

    const activeSkillName = session.skillRunState?.skill ?? preCompactMethodology?.name;
    if (activeSkillName) {
      const skillScope = skillScopeForProject(session.projectPath);
      let activeSkillObj = skillRegistry.get(activeSkillName, skillScope);
      if (!activeSkillObj) {
        try {
          await syncSkillsForSession(session);
          activeSkillObj = skillRegistry.get(activeSkillName, skillScope);
        } catch (syncErr) {
          logger.warn(
            {
              sessionId,
              activeSkillName,
              err: syncErr instanceof Error ? syncErr.message : String(syncErr),
            },
            'manualCompactSession: failed to sync skill registry for active methodology rehydration',
          );
        }
      }
      if (activeSkillObj) {
        const rehydrated = buildPostCompactionRehydrationBlock({
          activeSkillName: activeSkillObj.name,
          activeSkillContent: renderSkillPayload(activeSkillObj),
        });
        if (rehydrated.block.length > 0) {
          const withRehydration = summary ? `${summary}\n\n${rehydrated.block}` : rehydrated.block;
          if (
            windowTokens === undefined ||
            !isProjectionOverflow(
              estimateTokens(withRehydration) + estimateMessagesTokens(retained),
              contextState.tokenCalibrationRatio,
              windowTokens,
            )
          ) {
            summary = withRehydration;
          }
        }
      }
    }

    if ((session.status as string) === 'running') {
      return fail('session-running', 'session started running during compaction');
    }
    try {
      abort.throwIfAborted();
      opts?.validateSource?.();
    } catch (err) {
      return fail('source-changed-or-aborted', err instanceof Error ? err.message : String(err));
    }

    const prevMessages = session.messages;
    const prevContextState = session.contextState;
    const prevUpdatedAt = session.updatedAt;
    const compactedTotal = Math.max(0, prevMessages.length - retained.length);
    retained = preserveActiveMethodologyAcrossCompaction({
      preCompactMessages,
      retained,
      preCompactMethodology,
    });
    const bumped = bumpCompactionEpoch(sessionId);
    session.messages = retained;
    session.contextState = {
      ...contextState,
      compactedSummary: summary,
      compactionCount: contextState.compactionCount + 1,
      compactionEpoch: bumped.compactionEpoch,
      lastCompactionAt: Date.now(),
      totalCompactedMessages: contextState.totalCompactedMessages + compactedTotal,
      lastInjectedColdStartSkillHash: undefined,
    };
    session.updatedAt = Date.now();
    try {
      if (!isNativeEphemeralSession(session))
        overwriteMessagesFile(session.projectPath, sessionId, session.messages);
      persistSession(session);
    } catch (err) {
      session.messages = prevMessages;
      session.contextState = prevContextState;
      session.updatedAt = prevUpdatedAt;
      return fail('persistence-failed', err instanceof Error ? err.message : String(err));
    }
    try {
      await flushSessionTranscript(sessionId);
    } catch (flushErr) {
      logger.warn(
        { sessionId, err: flushErr instanceof Error ? flushErr.message : String(flushErr) },
        'manualCompactSession: transcript flush after overwrite failed',
      );
    }
    logger.info(
      { sessionId, compactedCount: compactedTotal, retained: session.messages.length },
      'manualCompactSession: compaction complete',
    );
    recordManualCompactionOutcome(sessionId, { ok: true, compactedCount: compactedTotal });
    options.onRuntimeEvent?.(sessionId, {
      type: 'compaction',
      data: { compactedCount: compactedTotal },
    });
    emitPostCompactionContextUsage(
      session,
      compactedTotal,
      windowTokens,
      estimateTokens(summary) + estimateMessagesTokens(retained),
    );
    return { ok: true, compactedCount: compactedTotal };
  };
}
