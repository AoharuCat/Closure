import type { z } from 'zod';
import { storyTimeCeiling, type ChapterBrief } from '@closure/shared-contracts';
import { isAbortError } from '../nodes/llm-node';
import { formatConciseSentinelError } from '../runtime/workflow/chapterChainEventEmitters';
import { CHAIN_RUN_SENTINEL_NODE_ID, type ToolContext, type ToolResult } from '../types';
import { defineTool } from './define';
import { writeChapterParams } from './writeChapter/paramsAndProjectInput';
import { prepareChapterChainSession } from './writeChapter/prepareChainSession';
import { executeChapterChainAndDecide } from './writeChapter/workflowChainExecution';
import { settleChapterPostWrite } from './writeChapter/workflowPostWriteSettle';
import {
  createWorkflowControlBuilder,
  runPreFlightBeforeDirector,
  type WorkflowGateState,
} from './writeChapter/workflowPreFlightAndGuard';

export const writeChapterTool = defineTool({
  id: 'write_chapter',
  description:
    'Run the guided chapter writing workflow for a target episode: compile the writing brief, draft the chapter, run internal review and revision convergence (auto_revise, accept_as_truth, or escalate_user), and return a compact run summary (title, word count, verdict, and route decision). ' +
    'Project scene graph, settings, and promises are loaded automatically; pass chapterBrief for episode-specific goals, pacing, information control, prohibitions, and emotional targets.',
  parameters: writeChapterParams,
  execute: executeChapterWorkflow,
});

/** Same chapter orchestration, with an independently qualified main manual origin when supplied. */
export async function executeChapterWorkflow(
  params: z.infer<typeof writeChapterParams>,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!ctx.skillExecutor?.runChapterChain) {
    return {
      title: `write_chapter: ${params.episodeId}`,
      output: 'Chapter chain dispatch is unavailable in this context (no runtime bound).',
    };
  }

  await ctx.manualChapter?.validateSource();
  const author = ctx.manualChapter?.author ?? ctx.nativeTurnReference;
  ctx.abort.throwIfAborted();
  const readResolution = author
    ? await ctx.skillExecutor.resolveNativeReadContext?.(ctx.sessionId, author, params.episodeId)
    : undefined;
  ctx.abort.throwIfAborted();
  if (readResolution?.status !== 'qualified') {
    const reason = readResolution?.reason ?? 'legacy-missing-evidence';
    return {
      title: `write_chapter: ${params.episodeId}`,
      output:
        '请先通过作者问题确定本次阅读的目标章、视角与故事时间；当前依据尚不足以开始准备。' +
        '可调用 ask_author 传入 readContextChoices（0 章新书首写尚无已写章节时，请只传 1 个选项 [{ episodeId: "<project_meta 中真实存在的集纲 ID>", selection: { version: 1, hBoundary: "whole-book-author-plan", pov: "author" } }]，不要硬凑第二个 target-chapter 选项；已有章节后按需提供 "whole-book-author-plan" 或 "target-chapter"）。',
      metadata: { type: 'read-context-unavailable', reason },
    };
  }

  const readContextQualified = readResolution.context;
  ctx.readContext = readContextQualified;
  const readContextCeiling = storyTimeCeiling(readContextQualified.t);
  const readContextNote =
    readContextQualified.t.kind === 'unknown' ? 'read_context_t_unknown' : undefined;
  const control = createWorkflowControlBuilder({ ctx, readContextQualified });
  const gateState: WorkflowGateState = { executionLanding: false, advisoryWarnings: [] };

  const effectivePostWriteMode = params.postWriteMode ?? ctx.postWriteModeOverride;
  const preparedSession = await prepareChapterChainSession({
    projectPath: ctx.projectPath,
    sessionId: ctx.sessionId,
    episodeId: params.episodeId,
    ...(params.chapterId ? { chapterId: params.chapterId } : {}),
    ...(params.episodeRefs ? { episodeRefs: params.episodeRefs } : {}),
    ...(params.chapterBrief ? { chapterBrief: params.chapterBrief as ChapterBrief } : {}),
    ...(params.sceneIds ? { sceneIds: params.sceneIds } : {}),
    ...(params.sceneSpanBindings ? { sceneSpanBindings: params.sceneSpanBindings } : {}),
    ...(params.spanFilter !== undefined ? { spanFilter: params.spanFilter } : {}),
    ...(params.outlineDepth ? { outlineDepth: params.outlineDepth } : {}),
    ...(params.skipReadinessValve !== undefined
      ? { skipReadinessValve: params.skipReadinessValve }
      : {}),
    ...(params.enforceReadinessValve !== undefined
      ? { enforceReadinessValve: params.enforceReadinessValve }
      : {}),
    ...(effectivePostWriteMode ? { postWriteMode: effectivePostWriteMode } : {}),
    ...(ctx.manualChapter?.basis.project ? { frozenProject: ctx.manualChapter.basis.project } : {}),
    readContext: readContextQualified,
    ctx,
    includeStyleContext: false,
    beforeDirector: (base) =>
      runPreFlightBeforeDirector({
        base,
        params,
        ctx,
        author,
        readContextQualified,
        readContextCeiling,
        readContextNote,
        gateState,
        control,
      }),
  });

  if (!preparedSession) {
    return {
      title: `write_chapter: ${params.episodeId}`,
      output: `Cannot start chapter chain: project.yaml at ${ctx.projectPath} is missing or unreadable.`,
    };
  }
  if (preparedSession.stoppedByBeforeDirector && gateState.earlyBlockedResult) {
    return gateState.earlyBlockedResult;
  }

  try {
    const execution = await executeChapterChainAndDecide({
      params,
      ctx,
      project: preparedSession.project,
      initialArtifacts: preparedSession.initialArtifacts,
      gateState,
      beforeDagStart: preparedSession.beforeDagStart,
      control,
    });
    if (execution.busyResult) return execution.busyResult;
    return await settleChapterPostWrite({
      params,
      ctx,
      author,
      preparedSession,
      gateState,
      execution,
    });
  } catch (err) {
    const aborted = isAbortError(err) || ctx.abort.aborted;
    const message = err instanceof Error ? err.message : String(err);
    const sentinelError = aborted ? undefined : formatConciseSentinelError(err);
    ctx.emitChainEvent?.({
      type: 'chain-node-done',
      data: {
        nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
        status: aborted ? 'aborted' : 'error',
        ...(sentinelError ? { error: sentinelError } : {}),
      },
    });
    if (aborted) {
      return {
        title: `write_chapter: ${params.episodeId}`,
        output: 'Chapter chain aborted.',
        metadata: {
          type: 'workbench-chapter-aborted',
          reason: message || 'aborted',
          effectStatus: 'none',
        },
      };
    }
    return {
      title: `write_chapter: ${params.episodeId}`,
      output: `Chapter chain failed: ${message}`,
      metadata: {
        type: 'workbench-chapter-recovery',
        reason: message,
        effectStatus: 'unverified',
        candidate: ctx.skillExecutor.getChainSnapshot?.(ctx.sessionId)?.artifacts.chapter_accept,
        draftContent: (
          ctx.skillExecutor.getChainSnapshot?.(ctx.sessionId)?.artifacts['draft.initial'] as
            | { text?: unknown }
            | undefined
        )?.text,
      },
    };
  }
}
