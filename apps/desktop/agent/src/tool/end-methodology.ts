import { z } from 'zod';
import { getSession } from '../agent/session';
import { resolveActiveSkillLayers } from '../runtime/activeSkillState';
import type { ToolResult } from '../types';
import { defineTool } from './define';

export interface EndMethodologyResultInput {
  readonly summary?: string;
  readonly artifacts?: readonly string[];
  readonly overlayName?: string;
  readonly hasOverlay: boolean;
  readonly methodologyName?: string;
  readonly hasMethodology: boolean;
}

/**
 * Single source of truth for `end_methodology` output text & `metadata.exitedKind` (P1-5).
 * - Popping a temporary overlay while an underlying methodology is suspended returns
 *   `exitedKind: 'overlay'` and explicitly states that the underlying methodology (and its Q&A
 *   progress) is restored instead of returning to free conversation mode.
 * - Exiting a standalone overlay with no underlying methodology returns `exitedKind: 'overlay'`
 *   and notes normal mode restoration.
 * - Exiting the methodology itself (or no active skill) returns `exitedKind: 'methodology'`
 *   and notes normal conversation mode restoration.
 */
export function buildEndMethodologyToolResult(input: EndMethodologyResultInput): ToolResult {
  const summary =
    typeof input.summary === 'string' && input.summary.trim() ? input.summary.trim() : undefined;
  const artifacts = Array.isArray(input.artifacts)
    ? input.artifacts.map((item) => item.trim()).filter(Boolean)
    : undefined;

  if (input.hasOverlay && input.hasMethodology) {
    const overlayLabel = input.overlayName ? `「${input.overlayName}」` : '';
    const methodLabel = input.methodologyName ? `「${input.methodologyName}」` : '';
    return {
      title: 'end_methodology',
      output:
        `已退出临时叠加层技能${overlayLabel}，并自动恢复底层方法论${methodLabel}及其原问答进度与落盘约束` +
        '（注意：会话尚未回到普通自由对话模式；如需退出底层方法论本身，请再次调用 end_methodology）。',
      metadata: {
        activeSkillEnd: true,
        exitedKind: 'overlay',
        ...(input.overlayName ? { exitedSkillName: input.overlayName } : {}),
        ...(input.methodologyName ? { restoredMethodology: input.methodologyName } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
      },
    };
  }

  if (input.hasOverlay) {
    const overlayLabel = input.overlayName ? `「${input.overlayName}」` : '';
    return {
      title: 'end_methodology',
      output: `已退出临时叠加层技能${overlayLabel}：当前无挂起底层方法论，本会话回到普通对话模式，技能限制已解除。`,
      metadata: {
        activeSkillEnd: true,
        exitedKind: 'overlay',
        ...(input.overlayName ? { exitedSkillName: input.overlayName } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
      },
    };
  }

  const methodLabel = input.methodologyName ? `（${input.methodologyName}）` : '';
  return {
    title: 'end_methodology',
    output: `当前技能/方法论提问回路${methodLabel}已结束：本会话回到普通对话模式，技能限制与提问义务已解除。`,
    metadata: {
      activeSkillEnd: true,
      exitedKind: 'methodology',
      ...(input.methodologyName ? { exitedSkillName: input.methodologyName } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
    },
  };
}

/**
 * 9.3 强制选择互动（task 09-22-e9-3 W2 / D12）+ P0-3b 泛化出口 + P1-5 双层精准退场：
 * 退出当前任意生效中的 active skill（含方法论提问回路与非方法论受限 skill）。
 *
 * 执行产带 activeSkillEnd + exitedKind 标记的工具结果（历史反扫与 mid-run 消费据此解除
 * 临时叠加层或解除方法论白名单/权限收窄与提问纪律段）。**刻意不做 activeSkill 形态标记**——
 * 那会被 loadSkill 用 skill 文件现值重建复活（w1-probe T2④-α 陷阱）。
 */
export const endMethodologyTool = defineTool({
  id: 'end_methodology',
  description:
    'End the currently active skill or methodology interview loop. If a temporary non-methodology overlay is active on top of a methodology, exits the overlay and restores the underlying methodology; otherwise restores normal conversation mode and full tool access.',
  parameters: z.object({
    summary: z
      .string()
      .optional()
      .describe('Optional brief summary of what was completed before exiting the active skill'),
    artifacts: z
      .array(z.string())
      .optional()
      .describe('Optional list of produced artifacts or references'),
  }),
  async execute(params, ctx) {
    const session = ctx?.sessionId ? getSession(ctx.sessionId) : undefined;
    const layers = session ? resolveActiveSkillLayers(session.messages) : undefined;
    return buildEndMethodologyToolResult({
      summary: params?.summary,
      artifacts: params?.artifacts,
      hasOverlay: layers?.overlay !== undefined,
      overlayName: layers?.overlay?.skill.name,
      hasMethodology: layers?.methodology !== undefined,
      methodologyName: layers?.methodology?.skill.name,
    });
  },
});
