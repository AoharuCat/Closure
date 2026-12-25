import { z } from 'zod';
import {
  cardBoardTaskInputSchema,
  type CardBoardDispatchInput,
  type CardBoardRunView,
  type DeepInquiryConsultInput,
  type DeepInquiryConsultResult,
} from '@closure/shared-contracts';
import { isAbortError } from '../nodes/llm-node';
import {
  readLeaderPersonaConfig,
  sanitizePersonaQuirksFromText,
  type LeaderPersonaConfigInput,
} from '../prompt/leaderPersona';
import type { ToolContext, ToolDefinition } from '../types';

export const CARD_BOARD_DISPATCH_TOOL_ID = 'card_board_dispatch' as const;
export const CARD_BOARD_CONSULT_TOOL_ID = 'card_board_consult' as const;

export const cardBoardDispatchParametersSchema = z.object({
  boardTitle: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('Short title for this parallel investigation board'),
  tasks: z
    .array(cardBoardTaskInputSchema)
    .min(2)
    .max(8)
    .describe(
      'At least 2 independent read-only verification or research subtasks to run in parallel (each with title, question, and optional persona)',
    ),
});

export type CardBoardDispatchParams = z.infer<typeof cardBoardDispatchParametersSchema>;

export const cardBoardConsultParametersSchema = z.object({
  runId: z.string().trim().min(1).describe('Target board or deep inquiry run ID'),
  cardId: z.string().trim().min(1).describe('Target completed card ID'),
  question: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe(
      'Read-only follow-up question for the completed card, preserving its context without altering original conclusions',
    ),
});

export type CardBoardConsultParams = z.infer<typeof cardBoardConsultParametersSchema>;

function resolveDispatchPort(
  ctx: ToolContext,
): ((input: CardBoardDispatchInput) => Promise<CardBoardRunView | undefined>) | undefined {
  if (ctx.nativeDialogue?.dispatchDeepCardBoard) {
    return ctx.nativeDialogue.dispatchDeepCardBoard;
  }
  if (ctx.skillExecutor?.dispatchDeepCardBoard) {
    return ctx.skillExecutor.dispatchDeepCardBoard;
  }
  return undefined;
}

function resolveConsultPort(
  ctx: ToolContext,
): ((input: DeepInquiryConsultInput) => Promise<DeepInquiryConsultResult | undefined>) | undefined {
  if (ctx.nativeDialogue?.consultCompletedCard) {
    return ctx.nativeDialogue.consultCompletedCard;
  }
  if (ctx.skillExecutor?.consultCompletedCard) {
    return ctx.skillExecutor.consultCompletedCard;
  }
  return undefined;
}

function formatDegradedDispatchOutput(params: CardBoardDispatchParams): string {
  const lines = [
    `[看板工具降级提示] 当前宿主环境尚未挂载 CardOwner 并行看板端口（dispatchDeepCardBoard），本次未派发 ${params.tasks.length} 张并行子卡。`,
    '请直接使用当前对话内可用的只读检索/研究工具（如 recall_story / read_chapters / inspect_world / inspect_plot / search_craft / dispatch_researcher）逐项核查以下子任务：',
  ];
  params.tasks.forEach((task, idx) => {
    lines.push(`${idx + 1}. 【${task.title}】${task.question}`);
  });
  return lines.join('\n');
}

function formatCardBoardViewOutput(view: CardBoardRunView): string {
  if (!view.ok) {
    return `[并行看板执行失败] 看板「${view.boardTitle}」（runId=${view.runId}）未能完成：${view.error ?? 'unknown-error'}`;
  }
  const lines: string[] = [
    `【CardOwner 并行看板结果】${view.boardTitle}`,
    `runId: ${view.runId} | 状态: ${view.status} | 子卡数: ${view.cards.length}`,
    '',
  ];
  for (const card of view.cards) {
    const persona = card.sisterPersona ? `（${card.sisterPersona}）` : '';
    lines.push(`### [${card.cardId}] ${card.sisterId}${persona} · 状态=${card.status}`);
    lines.push(`- 问题：${card.question}`);
    if (card.summaryExcerpt) {
      lines.push(`- 结论摘要：${card.summaryExcerpt}`);
    }
    if (card.deliveryRelPath) {
      lines.push(`- 交付报告：${card.deliveryRelPath}`);
    }
    if (card.errorReason) {
      lines.push(`- 异常原因：${card.errorReason}`);
    }
    lines.push('');
  }
  lines.push(
    '如需对某张已完成（completed）子卡进一步核实细节，可调用 card_board_consult({ runId, cardId, question }) 发起只读侧挂追问。',
  );
  return lines.join('\n').trimEnd();
}

export const cardBoardDispatchTool: ToolDefinition<CardBoardDispatchParams> = {
  id: CARD_BOARD_DISPATCH_TOOL_ID,
  description:
    'Dispatch 2 or more independent read-only verification, research, or cross-chapter comparison subtasks to run in parallel and return a consolidated summary in the current conversation. Purely read-only; modifies no project files and is available in all modes.',
  parameters: cardBoardDispatchParametersSchema,
  execute: async (params, ctx) => {
    if (ctx.abort?.aborted) {
      throw ctx.abort.reason instanceof Error
        ? ctx.abort.reason
        : new DOMException('Aborted', 'AbortError');
    }
    const dispatchPort = resolveDispatchPort(ctx);
    if (!dispatchPort) {
      return {
        title: `card_board_dispatch: ${params.boardTitle}（降级）`,
        output: formatDegradedDispatchOutput(params),
        metadata: {
          ok: false,
          degraded: true,
          reason: 'port-unavailable',
          boardTitle: params.boardTitle,
          taskCount: params.tasks.length,
        },
      };
    }

    let persona: LeaderPersonaConfigInput | null = null;
    try {
      persona = await readLeaderPersonaConfig({
        projectPath: ctx.projectPath,
        sessionId: ctx.sessionId,
      });
    } catch {
      persona = null;
    }
    const cleanBoardTitle = sanitizePersonaQuirksFromText(params.boardTitle, persona).text;
    const cleanTasks = params.tasks.map((task) => ({
      ...task,
      title: sanitizePersonaQuirksFromText(task.title, persona).text,
      question: sanitizePersonaQuirksFromText(task.question, persona).text,
    }));

    try {
      const view = await dispatchPort({
        projectPath: ctx.projectPath,
        ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
        boardTitle: cleanBoardTitle,
        tasks: cleanTasks,
      });
      if (!view) {
        return {
          title: `card_board_dispatch: ${params.boardTitle}（降级）`,
          output: formatDegradedDispatchOutput(params),
          metadata: {
            ok: false,
            degraded: true,
            reason: 'port-unavailable',
            boardTitle: params.boardTitle,
            taskCount: params.tasks.length,
          },
        };
      }
      return {
        title: `card_board_dispatch: ${view.boardTitle} (${view.cards.length} cards · ${view.status})`,
        output: formatCardBoardViewOutput(view),
        metadata: {
          ok: view.ok,
          degraded: false,
          runId: view.runId,
          boardTitle: view.boardTitle,
          status: view.status,
          cardCount: view.cards.length,
          board: view,
          ...(view.error !== undefined ? { error: view.error } : {}),
        },
      };
    } catch (err) {
      if (isAbortError(err) || ctx.abort?.aborted) throw err;
      const message = err instanceof Error ? err.message : String(err);
      return {
        title: `card_board_dispatch: ${params.boardTitle}（失败）`,
        output: `[并行看板调用异常] ${message}`,
        metadata: {
          ok: false,
          degraded: false,
          reason: 'dispatch-failed',
          errorReason: message,
        },
      };
    }
  },
};

export const cardBoardConsultTool: ToolDefinition<CardBoardConsultParams> = {
  id: CARD_BOARD_CONSULT_TOOL_ID,
  description:
    'Ask a read-only follow-up question on a completed parallel board card or deep inquiry card, retaining the materials and context that card already inspected while keeping original conclusions immutable. Purely read-only and available in all modes.',
  parameters: cardBoardConsultParametersSchema,
  execute: async (params, ctx) => {
    if (ctx.abort?.aborted) {
      throw ctx.abort.reason instanceof Error
        ? ctx.abort.reason
        : new DOMException('Aborted', 'AbortError');
    }
    const consultPort = resolveConsultPort(ctx);
    if (!consultPort) {
      return {
        title: `card_board_consult: ${params.cardId}（降级）`,
        output: [
          `[卡片追问降级提示] 当前宿主环境尚未挂载已完成卡只读追问端口（consultCompletedCard），无法对 runId=${params.runId} 的子卡 ${params.cardId} 发起侧挂会话追问。`,
          '请直接基于已有子卡结论摘要或调用当前会话内的只读检索工具补充核查。',
        ].join('\n'),
        metadata: {
          ok: false,
          degraded: true,
          reason: 'port-unavailable',
          runId: params.runId,
          cardId: params.cardId,
        },
      };
    }

    let persona: LeaderPersonaConfigInput | null = null;
    try {
      persona = await readLeaderPersonaConfig({
        projectPath: ctx.projectPath,
        sessionId: ctx.sessionId,
      });
    } catch {
      persona = null;
    }
    const cleanQuestion = sanitizePersonaQuirksFromText(params.question, persona).text;

    try {
      const result = await consultPort({
        projectPath: ctx.projectPath,
        runId: params.runId,
        cardId: params.cardId,
        question: cleanQuestion,
      });
      if (!result) {
        return {
          title: `card_board_consult: ${params.cardId}（降级）`,
          output: [
            `[卡片追问降级提示] 当前宿主环境尚未挂载已完成卡只读追问端口（consultCompletedCard），无法对 runId=${params.runId} 的子卡 ${params.cardId} 发起侧挂会话追问。`,
            '请直接基于已有子卡结论摘要或调用当前会话内的只读检索工具补充核查。',
          ].join('\n'),
          metadata: {
            ok: false,
            degraded: true,
            reason: 'port-unavailable',
            runId: params.runId,
            cardId: params.cardId,
          },
        };
      }
      if (!result.ok || !result.consultation) {
        return {
          title: `card_board_consult: ${params.cardId}（未完成）`,
          output: `[卡片追问未完成] 针对 runId=${params.runId} 子卡 ${params.cardId} 的追问失败：${result.error ?? 'consultation-failed'}`,
          metadata: {
            ok: false,
            degraded: false,
            runId: params.runId,
            cardId: params.cardId,
            ...(result.error !== undefined ? { error: result.error } : {}),
          },
        };
      }
      const c = result.consultation;
      return {
        title: `card_board_consult: ${c.cardId} (${c.consultationId})`,
        output: [
          `【已完成卡只读追问回执 · ${c.cardId}】`,
          `- 追问 ID：${c.consultationId}（原卡定稿保持只读未改）`,
          `- 问题：${c.question}`,
          '',
          c.answerMarkdown,
        ].join('\n'),
        metadata: {
          ok: true,
          degraded: false,
          runId: c.runId,
          cardId: c.cardId,
          consultationId: c.consultationId,
          ...(c.promotedNodeId !== undefined ? { promotedNodeId: c.promotedNodeId } : {}),
          consultation: c,
        },
      };
    } catch (err) {
      if (isAbortError(err) || ctx.abort?.aborted) throw err;
      const message = err instanceof Error ? err.message : String(err);
      return {
        title: `card_board_consult: ${params.cardId}（失败）`,
        output: `[卡片追问调用异常] ${message}`,
        metadata: {
          ok: false,
          degraded: false,
          runId: params.runId,
          cardId: params.cardId,
          reason: 'consult-failed',
          errorReason: message,
        },
      };
    }
  },
};
