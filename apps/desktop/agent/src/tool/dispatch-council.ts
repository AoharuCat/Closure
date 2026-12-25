import {
  WORKBENCH_DISCUSSION_READ_TOOLS,
  WORKBENCH_DISCUSSION_QUESTION_PREFIX,
  workbenchDiscussionRequestSchema,
  workbenchDiscussionPlanRefSchema,
  type WorkbenchDiscussionPlan,
} from '@closure/shared-contracts';
import { z } from 'zod';
import { readLeaderPersonaConfig, sanitizePersonaQuirksFromText } from '../prompt/leaderPersona';
import { defineTool } from './define';
import { registry } from './registry';
import { logger } from '../logger';
import type { ExplicitChildExecution, ExplicitChildTerminal } from '../types';

const DISCUSSION_METHOD_DISPLAY_MAP: Readonly<Record<string, string>> = {
  roundtable: '多视角圆桌讨论',
  council: '多席位议会讨论',
  structured_council: '结构化议会讨论',
  debate: '正反辩论式讨论',
  adversarial: '对抗性深度挑刺',
  adversarial_debate: '对抗性辩论',
  red_team: '红队对抗审查',
  critique: '多维批评审读',
  parallel: '并行独立评议',
  parallel_review: '并行独立审读',
  multi_perspective: '多视角并行评议',
  brainstorm: '发散式头脑风暴',
  panel: '专家圆桌评议',
  deliberation: '深度合议讨论',
  socratic: '苏格拉底式追问',
};

const OPAQUE_INTERNAL_SLUG_RE = /^[a-z][a-z0-9]*(?:[_:/-][a-z0-9]+)*$/i;

/**
 * 将 `plan.method` 转为可读的中文展示标签，避免将原始英文 slug / 内部标识直接暴露给作者。
 */
export function formatDiscussionMethodLabel(rawMethod: string): string {
  const trimmed = rawMethod.trim();
  if (!trimmed) return '多视角并行讨论';
  const normalizedKey = trimmed.toLowerCase().replace(/[\s-]+/g, '_');
  const mapped = DISCUSSION_METHOD_DISPLAY_MAP[normalizedKey];
  if (mapped) return mapped;
  if (OPAQUE_INTERNAL_SLUG_RE.test(trimmed)) {
    return '多视角并行讨论';
  }
  return trimmed;
}

export function formatDiscussionPlanPrompt(plan: WorkbenchDiscussionPlan): string {
  const memberLines = plan.members.map((m, idx) => {
    const rawPerspective = m.perspective.trim();
    const perspectiveLabel =
      rawPerspective && !OPAQUE_INTERNAL_SLUG_RE.test(rawPerspective)
        ? rawPerspective
        : `评议席位 ${idx + 1}`;
    return `${idx + 1}. **${perspectiveLabel}** —— ${m.instruction}`;
  });
  const methodLabel = formatDiscussionMethodLabel(plan.method);
  return [
    '是否启动这份多视角讨论计划？',
    '',
    `- **讨论议题**：${plan.topic}`,
    `- **讨论目标**：${plan.objective}`,
    `- **讨论方式**：${methodLabel}`,
    `- **参会席位（共 ${plan.members.length} 位）**：`,
    ...memberLines.map((line) => `  ${line}`),
  ].join('\n');
}

// Council admission is an immutable native plan, tied to the current genuine author
// input and exact planning/dispatch occurrences. Creation mode only exposes tools.
// Models/pools/defaults freeze before consent; dispatch cannot substitute parameters.
// Each member has a single-use native claim; unknown effects are retained for recovery.
// A new round creates a distinct readonly child through the existing child runner.

/** council-member 契约文件（prompts/ 下，ADR-4 单契约源；runAgentWithExplicitSystem 按此名加载）。 */
export const COUNCIL_MEMBER_ROLE = 'council-member-agent';

/** 只读议会成员防无限死循环安全阀（Wave 6B 取消 12 轮保守硬卡，提至 60 轮）。 */
export const DEFAULT_COUNCIL_MAX_ROUNDS = 60;

/**
 * 9.8 W3（design §3）：议会场景计量标签——派发经 'model-selected' 事件携带（事件轻量标签，
 * byModel 台账之外可按「这场议会」聚合；面板聚合 defer C3.5）。导出供测试断言。
 */
export const COUNCIL_SCENE_TAG = 'council';

/**
 * council-member 可见工具白名单 = 只读查询面（设定/正文/世界状态/craft 全谱，mirror 写手自查
 * 只读十件族 + 资料员白名单纪律）：无任何写工具（意见呈 leader 汇总，落盘不是成员的事）、无
 * 派发工具（叶子执行者）。导出供测试断言（白名单 id 全部已注册 + 全部只读）。
 */
export const COUNCIL_MEMBER_ALLOWED_TOOLS: readonly string[] = WORKBENCH_DISCUSSION_READ_TOOLS;

/**
 * Wave 7 M2: Returns COUNCIL_MEMBER_ALLOWED_TOOLS plus any dynamically registered Wave 7
 * read-only tools (`query_world_tables`, `card_schema_read`) so council members can inspect
 * custom world tables and custom card schemas under NativeReadContext.
 */
export function resolveCouncilMemberAllowedTools(): string[] {
  const base = [...COUNCIL_MEMBER_ALLOWED_TOOLS];
  for (const extraId of [
    'query_world_tables',
    'card_schema_read',
    'parse_document',
    'analyze_image',
  ]) {
    if (!base.includes(extraId) && registry.get(extraId)) {
      base.push(extraId);
    }
  }
  return base;
}

/** V1 固定单轮（design §2.2：round var 在位是 V2 多轮互评的协议预留位，othersOutput 同）。 */
const COUNCIL_ROUND_V1 = '1';

/** V1 空互评摘要占位（D12：othersOutput 滚动摘要形态——V2 多轮时每 2-3 轮更新）。 */
const COUNCIL_OTHERS_OUTPUT_V1 = '（第一轮，暂无其他成员发言可参考）';

/**
 * council-member yaml user 模板 5 var 组装（{{topic}}/{{perspective}}/{{instruction}}/
 * {{round}}/{{othersOutput}}）。var 名与 yaml user 模板逐字对齐（renderTemplate missing-var
 * 静默空串——漂移即成员收残缺 prompt）。instruction 缺省给明示占位（「无则按常规议事」语义）。
 */
export function buildCouncilMemberVars(
  topic: string,
  perspective: string,
  instruction?: string,
): Record<string, string> {
  const cleanTopic = sanitizePersonaQuirksFromText(topic).text;
  const cleanPerspective = sanitizePersonaQuirksFromText(perspective).text;
  const cleanInstruction = instruction?.trim()
    ? sanitizePersonaQuirksFromText(instruction).text
    : '（无特别指令，按常规议事）';
  return {
    topic: cleanTopic,
    perspective: cleanPerspective,
    instruction: cleanInstruction,
    round: COUNCIL_ROUND_V1,
    othersOutput: COUNCIL_OTHERS_OUTPUT_V1,
  };
}

export const planCouncilDiscussionTool = defineTool({
  id: 'workbench_plan_discussion',
  description:
    'Create an immutable council discussion plan specifying goal, method, 1-3 members, per-member perspective/instruction, and target models. When discussing workbench drafts, include the exact version refs returned by workbench_read_draft in draftRefs so each member reviews the frozen text verbatim. Use interpreted-current-author-request (quoting an exact verbatim excerpt from the current author turn or ask_author reply in basis.excerpt) only when the author explicitly requested this council format in the current turn; otherwise use proposal and wait for author selection. Execution mode alone does not imply council consent, and any revision or new round requires a new plan.',
  parameters: workbenchDiscussionRequestSchema,
  async execute(raw, ctx) {
    const parsed = workbenchDiscussionRequestSchema.parse(raw);
    let persona = null;
    try {
      persona = await readLeaderPersonaConfig({
        projectPath: ctx.projectPath,
        sessionId: ctx.sessionId,
      });
    } catch {
      persona = null;
    }
    // 保留 basis.excerpt 原文引证不做任何改写，仅清洗发往议会子代理的议题/目标/席位指令。
    const params = {
      ...parsed,
      topic: sanitizePersonaQuirksFromText(parsed.topic, persona).text,
      objective: sanitizePersonaQuirksFromText(parsed.objective, persona).text,
      members: parsed.members.map((member) => ({
        ...member,
        perspective: sanitizePersonaQuirksFromText(member.perspective, persona).text,
        instruction: sanitizePersonaQuirksFromText(member.instruction, persona).text,
      })),
    };
    if (
      !ctx.skillExecutor?.planWorkbenchDiscussion ||
      !ctx.skillExecutor.readWorkbenchDiscussion ||
      !ctx.nativeTurnReference?.toolOccurrence
    )
      throw new Error('workbench-discussion-native-planner-unavailable');
    let plan = await ctx.skillExecutor.planWorkbenchDiscussion(
      ctx.sessionId,
      params,
      ctx.nativeTurnReference,
    );
    if (plan.admission === 'proposed') {
      if (!ctx.questionChannel)
        throw new Error('workbench-discussion-question-channel-unavailable');
      const answer = await ctx.questionChannel.register(
        ctx.sessionId,
        {
          questionId: `${WORKBENCH_DISCUSSION_QUESTION_PREFIX}${plan.ref.id}`,
          question: formatDiscussionPlanPrompt(plan),
          candidates: [{ headline: '启动这份讨论计划' }, { headline: '继续讨论，不派发成员' }],
          discussionPlan: plan.ref,
          projectPath: ctx.projectPath,
          createdAt: Date.now(),
        },
        ctx.abort,
      );
      if (answer.kind === 'aborted')
        return {
          title: 'workbench_plan_discussion',
          output: '讨论计划已中止；没有派发成员。',
          metadata: { plan },
        };
      // Generic waiter resolution alone is never consent. The genuine handler commits the native answer first.
      plan = await ctx.skillExecutor.readWorkbenchDiscussion(ctx.sessionId, plan.ref.id);
    }
    return { title: 'workbench_plan_discussion', output: JSON.stringify(plan), metadata: { plan } };
  },
});
export const dispatchCouncilMemberTool = defineTool({
  id: 'dispatch_council_member',
  description:
    'Dispatch one specific memberId from an approved immutable council plan using the complete host-returned plan ref. Member definitions, models, and instructions cannot be altered, and duplicate, stale, unapproved, or recovering claims will not re-invoke the model.',
  parameters: z
    .object({ plan: workbenchDiscussionPlanRefSchema, memberId: z.string().min(1).max(256) })
    .strict(),
  async execute(params, ctx) {
    if (!ctx.skillExecutor?.runAgentWithExplicitSystem || !ctx.nativeTurnReference?.toolOccurrence)
      throw new Error('workbench-discussion-native-dispatch-unavailable');
    let terminal: ExplicitChildTerminal | undefined;
    let execution: ExplicitChildExecution = {};
    const report = (content: string, error?: string) => {
      const opinion = terminal?.content ?? content;
      const ok = terminal?.status === 'completed' && opinion.trim().length > 0;
      const member = `成员「${execution.perspective ?? params.memberId}」${execution.resolvedModelRef ? `（模型：${execution.resolvedModelRef.modelId}）` : ''}`;
      let cause: string;
      if (ok) cause = '已完成';
      else if (terminal?.status === 'aborted' || ctx.abort.aborted) cause = '已取消';
      else if (terminal?.reason === 'max-rounds') cause = '因历史内部轮数限制停止';
      else if (terminal?.reason === 'tool-error-limit') cause = '因连续工具错误停止';
      else if (terminal?.reason === 'output-limit') cause = '因服务商实际输出长度限制停止';
      else if (terminal?.reason === 'provider-stop')
        cause = `由服务商停止（${terminal.providerStopReason ?? '未提供停止原因'}）`;
      else if (terminal?.status === 'completed') cause = '执行已结束，但未形成可用意见';
      else if (!execution.childSessionId) cause = '尚未派发';
      else cause = '未完成';
      const detail = terminal?.error ?? error;
      const summary = `${member}${cause}${detail ? `：${detail}` : ''}。`;
      return {
        title: 'dispatch_council_member',
        output: [
          summary,
          ...(opinion.trim()
            ? [...(ok ? [] : ['以下为已返回的部分内容，不能视为完整意见：']), opinion]
            : []),
          ...(ok ? [] : ['现有调用与未知状态已保留，不能重放领取；新轮次需要新的作者意图和计划。']),
        ].join('\n\n'),
        metadata: {
          ok,
          plan: params.plan,
          memberId: params.memberId,
          ...execution,
          ...(terminal ? { terminal } : {}),
          ...(ok
            ? {}
            : {
                reason:
                  terminal?.reason ??
                  terminal?.status ??
                  (ctx.abort.aborted ? 'aborted' : 'refused'),
                ...(detail ? { error: detail } : {}),
              }),
        },
      };
    };
    try {
      const result = await ctx.skillExecutor.runAgentWithExplicitSystem(
        ctx.sessionId,
        COUNCIL_MEMBER_ROLE,
        {},
        {
          abort: ctx.abort,
          spawnDepth: ctx.spawnDepth,
          emitChildEvent: ctx.emitChildEvent,
          allowedTools: resolveCouncilMemberAllowedTools(),
          sceneTag: COUNCIL_SCENE_TAG,
          discussionMember: { ...params, original: ctx.nativeTurnReference },
          onTerminal: (value, identity) => {
            terminal = value;
            execution = { ...identity };
          },
        },
      );
      terminal = result.terminal ?? terminal;
      const {
        content,
        terminal: _terminal,
        nativeArcLocator: _arc,
        nativeAtlasSyncReviewLocator: _atlas,
        ...identity
      } = result;
      execution = { ...execution, ...identity };
      return report(content);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn({ sessionId: ctx.sessionId, error: message }, 'discussion member refused');
      return report('', message);
    }
  },
});
