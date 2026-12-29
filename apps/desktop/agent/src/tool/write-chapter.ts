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

function formatAbortedChapterGuidance(summary: {
  resumable?: boolean;
  failedNodeId?: string;
  completedNodeCount?: number;
  partialDraftSaved?: boolean;
}): string {
  if (summary.resumable === true) {
    const progress: string[] = [];
    if (typeof summary.completedNodeCount === 'number' && summary.completedNodeCount > 0) {
      progress.push(`已完成 ${summary.completedNodeCount} 个前置节点`);
    }
    if (typeof summary.failedNodeId === 'string' && summary.failedNodeId.trim().length > 0) {
      progress.push(`中断节点：${summary.failedNodeId.trim()}`);
    }
    const progressText = progress.length > 0 ? `（${progress.join('，')}）` : '';
    const partialNote =
      summary.partialDraftSaved === true ? ' 已生成的半稿已保留在章节草稿槽中。' : '';
    return `【写章中断——已保存可续跑断点】本次写章流程在中断前已保留原生检查点${progressText}。${partialNote}请等待作者发送「继续」或确认续跑指令以从断点恢复，避免盲目从头重跑已完成阶段。`;
  }
  return '【写章已中止——无挂起断点】本次写章已干净中止，未保留挂起检查点或未落盘写入；如需重新生成本章，可在确认原因后直接重新调用 write_chapter。';
}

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

  const emitTerminalSentinel = (err: unknown): boolean => {
    const aborted = isAbortError(err) || ctx.abort.aborted;
    const sentinelError = aborted ? undefined : formatConciseSentinelError(err);
    ctx.emitChainEvent?.({
      type: 'chain-node-done',
      data: {
        nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
        status: aborted ? 'aborted' : 'error',
        ...(sentinelError ? { error: sentinelError } : {}),
      },
    });
    return aborted;
  };

  const effectivePostWriteMode = params.postWriteMode ?? ctx.postWriteModeOverride;
  let preparedSession: Awaited<ReturnType<typeof prepareChapterChainSession>>;
  try {
    preparedSession = await prepareChapterChainSession({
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
      ...(ctx.manualChapter?.basis.project
        ? { frozenProject: ctx.manualChapter.basis.project }
        : {}),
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
  } catch (err) {
    emitTerminalSentinel(err);
    throw err;
  }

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
    const settled = await settleChapterPostWrite({
      params,
      ctx,
      author,
      preparedSession,
      gateState,
      execution,
    });
    if (execution.summary.status === 'aborted') {
      const guidance = formatAbortedChapterGuidance(execution.summary);
      return {
        ...settled,
        output: settled.output ? `${settled.output}\n${guidance}` : guidance,
      };
    }
    return settled;
  } catch (err) {
    const aborted = emitTerminalSentinel(err);
    const message = err instanceof Error ? err.message : String(err);
    if (aborted) {
      const abortReason =
        ctx.abort.reason !== undefined ? String(ctx.abort.reason) : message || 'aborted';
      const savedSnap = ctx.skillExecutor.getChainSnapshot?.(ctx.sessionId);
      const guidance = formatAbortedChapterGuidance({
        resumable: savedSnap?.resumable === true,
        failedNodeId: savedSnap?.failedNodeId ?? savedSnap?.currentNodeId ?? undefined,
        completedNodeCount: savedSnap?.completedNodes?.length,
        partialDraftSaved: savedSnap?.partialDraftSaved === true,
      });
      return {
        title: `write_chapter: ${params.episodeId}`,
        output: `status: aborted (${abortReason})\n${guidance}`,
        metadata: {
          type: 'workbench-chapter-aborted',
          reason: abortReason,
          resumable: savedSnap?.resumable === true,
          effectStatus: 'none',
        },
      };
    }
    const savedSnap = ctx.skillExecutor.getChainSnapshot?.(ctx.sessionId);
    const savedArtifacts =
      savedSnap &&
      typeof savedSnap.artifacts === 'object' &&
      savedSnap.artifacts !== null &&
      !Array.isArray(savedSnap.artifacts)
        ? savedSnap.artifacts
        : undefined;
    return {
      title: `write_chapter: ${params.episodeId}`,
      output: `Chapter chain failed: ${message}`,
      metadata: {
        type: 'workbench-chapter-recovery',
        reason: message,
        effectStatus: 'unverified',
        candidate: savedArtifacts?.chapter_accept,
        draftContent: (savedArtifacts?.['draft.initial'] as { text?: unknown } | undefined)?.text,
      },
    };
  }
}
