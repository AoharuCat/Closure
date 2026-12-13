import { z } from 'zod';
import { defineTool } from './define';

/**
 * Story 3.3 线 D：leader 收尾工具——plan/discuss 模式下 leader 停下来向用户呈现结果前**必须**调，
 * 声明「这次停是否在等用户确认意图」。loop.ts（runLoop）在 break 分支（leader 无 toolCalls 停下）校验：
 * plan/discuss 模式下若没调过本工具 → 打回重跑（inject 提醒 + continue，限 1 次防无限）。
 *
 * 设计原理（用户 2026-08-13 定）：
 * - **判断只在 leader 停下来时做**（runLoop break 分支），中途思考/调工具不判断 → 不误伤多步对话。
 * - **用工具标记，不污染文本**：awaiting_intent_confirmation 经 toolResult.metadata 透出，loop 检测。
 * - **停下来却没声明 = 格式错 → 打回**：LLM 漏标/没按格式 → retry，不放过去。
 *
 * 范式判据：本工具无副作用纯标记（execute 只返 ack + metadata），不碰 fs/db/语义——把 leader 的
 * 「这次停是不是 restate」语义判断显式编码进工具调用（LLM 决定），loop 机械校验「调没调」。
 *
 * normal/auto 模式**不强制**（非 restate 软门场景，避免每轮都烦）——loop 仅 plan/discuss 校验。
 *
 * dogfood R2 #16（2026-08-26）：intent_restate 盖章与 UI 确认按钮删除——本工具的收尾契约职能
 * （loop 校验 + 终局语义）保留，awaiting 参数继续声明「这次停的性质」（作者以自然语言回应，
 * 不再有快捷按钮）。
 */
export const presentResultTool = defineTool({
  id: 'present_result',
  description:
    'Declare turn completion before pausing to wait for the user (required in plan and discuss modes). ' +
    'Write all user-facing presentation text (discussion, explanations, reviews — never chapter prose or draft edits) in the same message as this tool call, because this call immediately ends the current turn. ' +
    'Set awaiting_intent_confirmation=true when restating understanding or proposing a plan for user confirmation; set false when the turn is complete and no confirmation is needed.',
  parameters: z.object({
    awaiting_intent_confirmation: z
      .boolean()
      .describe(
        'true when awaiting user confirmation of understanding or a proposal; false when the turn is complete.',
      ),
    summary: z.string().optional().describe('Optional one-sentence summary of what was presented.'),
  }),
  async execute(params) {
    return {
      title: 'present_result',
      output: params.summary
        ? `已呈现（${params.awaiting_intent_confirmation ? '等用户确认意图' : '本轮完成'}）：${params.summary}`
        : `已呈现（${params.awaiting_intent_confirmation ? '等用户确认意图' : '本轮完成'}）。`,
      terminal: true,
      // metadata 经 loop.ts 循环检测——awaitingIntentConfirmation 透出供打回门（calledPresentResult）
      // 与工具结果文案区分停的性质。
      metadata: {
        presentResult: {
          awaitingIntentConfirmation: params.awaiting_intent_confirmation,
          ...(typeof params.summary === 'string' && params.summary.trim().length > 0
            ? { summary: params.summary.trim() }
            : {}),
        },
      },
    };
  },
});
