import type { AgentMessage } from '../../shared/store/agentSlice';
import {
  isAuthorUserMessage,
  isHiddenSystemUserMessage,
  isSyntheticUserContent,
  lastRetryableUserMessage,
} from '../../shared/api/agent';
export {
  isAuthorUserMessage,
  isHiddenSystemUserMessage,
  isSyntheticUserContent,
  lastRetryableUserMessage,
} from '../../shared/api/agent';
import { parseChildTag } from './toolMeta';
export { parseChildTag } from './toolMeta';
import { childTagPrefix } from '../../shared/store/agentStreamBuffer';
import { isChildGroupDispatchActive } from '../../shared/store/agentEvents';

/**
 * Story 3.5 Step 8: pure message-stream grouping for the agent panel.
 *
 * Two layers, strictly ordered:
 * 1. Batch grouping — **contract field** (`AgentMessage.batchId`, stamped by
 *    the runtime's pure code, never by the LLM). Consecutive messages sharing
 *    a batchId collapse into one `<BatchGroup>`. Messages WITHOUT a batchId
 *    (old sessions, user replies, child events) render flat in between — V1
 *    accepts the group/gap split. NOT a text regex — that's the ChildExecution
 *    Group content-prefix debt we deliberately do not replicate.
 * 2. Child-tag grouping — the pre-existing `[skill:role:dN]` / `[subagent:role]`
 *    content-prefix parse (3.3 debt, unchanged). Runs on the non-batch runs at
 *    the top level AND inside a batch group's body (nested execution).
 *
 * Report messages (`batchKind === 'report'`, the anchor-closing L0 panorama)
 * never join a batch group: the group is collapsed by default and the L0 text
 * must stay visible below the group (design §5.2 — L0 is the leader's closing
 * message itself).
 */

export type SingleGroup = { type: 'single'; message: AgentMessage };
export type ChildGroupModel = {
  type: 'child-group';
  source: 'skill' | 'subagent';
  role: string;
  depth: number;
  messages: AgentMessage[];
};
export type BatchGroupModel = { type: 'batch'; batchId: string; messages: AgentMessage[] };
/**
 * R5-D D1（task 09-27-r5-d-dialogue-presentation / U-504，2026-09-27）：leader 工具轮组——
 * 连续的「空内容 assistant(toolCalls) 帧 + tool 结果消息」聚合（角色标签只标一次的折叠
 * 过程区数据源）。成员判据见 isToolRunMember（复审必改①全排除条件）。
 */
export type ToolRunGroupModel = { type: 'tool-run'; messages: AgentMessage[] };
export type MessageGroup = SingleGroup | ChildGroupModel | BatchGroupModel | ToolRunGroupModel;
/** What `groupChildTags` can produce (no batch layer — used inside batch bodies). */
export type ChildTagOrSingleGroup = SingleGroup | ChildGroupModel;

/**
 * Pre-existing child-tag grouping (content-prefix regex, 3.3 debt — unchanged
 * behavior, extracted so BatchGroup bodies can reuse the nested render path).
 */
export function groupChildTags(messages: AgentMessage[]): ChildTagOrSingleGroup[] {
  const groups: ChildTagOrSingleGroup[] = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    const tag = parseChildTag(msg.content ?? '');
    if (!tag) {
      groups.push({ type: 'single', message: msg });
      i++;
      continue;
    }
    const batch: AgentMessage[] = [msg];
    let j = i + 1;
    while (j < messages.length) {
      const nextTag = parseChildTag(messages[j].content ?? '');
      if (
        !nextTag ||
        nextTag.source !== tag.source ||
        nextTag.role !== tag.role ||
        nextTag.depth !== tag.depth
      )
        break;
      if (
        messages[j].childSource?.childSessionId !== msg.childSource?.childSessionId ||
        messages[j].childSource?.parentSessionId !== msg.childSource?.parentSessionId
      )
        break;
      batch.push(messages[j]);
      j++;
    }
    const isCouncilMember =
      tag.role === 'council-member-agent' || tag.role.startsWith('council-member-agent·');
    if (batch.length >= 2 || msg.childSource || isCouncilMember || tag.source === 'skill') {
      groups.push({
        type: 'child-group',
        source: tag.source,
        role: tag.role,
        depth: tag.depth,
        messages: batch,
      });
    } else {
      groups.push({ type: 'single', message: msg });
    }
    i = j;
  }
  return groups;
}

function isToolRunMember(msg: AgentMessage): boolean {
  if (msg.role === 'tool') return !parseChildTag(msg.content ?? '');
  if (msg.role !== 'assistant') return false;
  if (msg.streaming) return false;
  if ((msg.content ?? '').trim().length > 0) return false;
  if (!(msg.toolCalls && msg.toolCalls.length > 0)) return false;
  if (msg.reasoning && msg.reasoning.trim().length > 0) return false;
  if (msg.generatedBy !== undefined) return false;
  return true;
}

const TOOL_RUN_MIN_TOOL_MESSAGES = 2;

/**
 * Top-level grouping: consecutive same-batchId progress messages → batch
 * groups; everything else (report messages, untagged messages, child runs)
 * flows through the existing child-tag/single logic unchanged. Old messages
 * without batchId render exactly as before (backward compatible).
 */
export function groupMessages(messages: AgentMessage[]): MessageGroup[] {
  const out: MessageGroup[] = [];
  let run: AgentMessage[] = [];
  let toolRun: AgentMessage[] = [];
  const flushPending = () => {
    if (run.length > 0) {
      out.push(...groupChildTags(run));
      run = [];
    }
    if (toolRun.length > 0) {
      const toolCount = toolRun.filter((m) => m.role === 'tool').length;
      if (toolCount >= TOOL_RUN_MIN_TOOL_MESSAGES) {
        out.push({ type: 'tool-run', messages: toolRun });
      } else {
        out.push(...groupChildTags(toolRun));
      }
      toolRun = [];
    }
  };
  for (const msg of messages) {
    const batchId = msg.batchId;
    if (batchId && msg.batchKind !== 'report') {
      flushPending();
      // Only EXTEND the previous group when nothing intervened (consecutive
      // semantics — a user reply or a no-batchId message in between starts a
      // new group even for the same batchId; V1 accepts the split).
      const last = out[out.length - 1];
      if (!(last && last.type === 'batch' && last.batchId === batchId)) {
        out.push({ type: 'batch', batchId, messages: [] });
      }
      (out[out.length - 1] as BatchGroupModel).messages.push(msg);
      continue;
    }
    if (isToolRunMember(msg)) {
      toolRun.push(msg);
      continue;
    }
    if (toolRun.length > 0) flushPending();
    run.push(msg);
  }
  flushPending();
  return out;
}

// ── 工作台 v2（01 卷轴）：一轮对话 = 两条真人 user 消息之间的全部内容 ──

type ToolCall = NonNullable<AgentMessage['toolCalls']>[number];
type ToolResult = NonNullable<AgentMessage['toolResults']>[number];

/**
 * 一轮内的过程步骤（按发生顺序）。调用行渲染层把每步映射成一行浅色调用行；
 * 正文（prose）不进步骤，排在调用行下方。
 */
export type TurnStep =
  | { type: 'reasoning'; key: string; message: AgentMessage }
  /** 尚未落地结果的调用（结果到达后由 tool-result 步骤承载，不双显）。 */
  | { type: 'tool-call'; key: string; message: AgentMessage; call: ToolCall }
  | { type: 'tool-result'; key: string; message: AgentMessage; result: ToolResult }
  /** 工具参数流式准备中指示（streamingToolName）。 */
  | { type: 'tool-calling'; key: string; message: AgentMessage; toolName: string }
  /** 流式响应停滞警示（stalled）。 */
  | { type: 'stalled'; key: string; message: AgentMessage }
  /** 尚未收到首帧文本/工具的流式空占位。 */
  | { type: 'thinking'; key: string; message: AgentMessage }
  /** 相邻子代理/技能执行段合并为一行（行内展开为每个子代理一项）。 */
  | { type: 'children'; key: string; groups: ChildGroupModel[] }
  | { type: 'batch'; key: string; group: BatchGroupModel }
  /** 批量收尾 L0 报告的逐项报告入口（每个批量唯一，挂在最后一条 report 消息处）。 */
  | { type: 'batch-report'; key: string; batchId: string };

export type UserTurnBlock = { type: 'user'; message: AgentMessage };
export type AssistantTurnBlock = {
  type: 'turn';
  key: string;
  steps: TurnStep[];
  prose: AgentMessage[];
  messageIds: string[];
};
export type TurnBlock = UserTurnBlock | AssistantTurnBlock;

/**
 * 轮次分组：真人 user 消息自成一块并开启新一轮；其后的全部消息（工具、子代理、批量、
 * 思考与正文）收进同一个 assistant 轮——不再因思考帧、模型标注帧或工具数阈值把一轮
 * 拆碎。runtime 合成的 user 指令（length 续写 / present_result 打回）不是作者发言：
 * 不渲染、也不切轮。批量与 child 前缀分组沿用 groupMessages 的既有语义。
 */
export function groupTurns(messages: AgentMessage[]): TurnBlock[] {
  const reportAnchors = new Set(lastReportMessageByBatch(messages).values());
  const blocks: TurnBlock[] = [];
  let turn: AssistantTurnBlock | null = null;
  const recordMsgId = (target: AssistantTurnBlock, id: string) => {
    if (!target.messageIds.includes(id)) target.messageIds.push(id);
  };
  const closeTurnIfProse = () => {
    if (turn && turn.prose.length > 0) {
      turn = null;
    }
  };
  const currentTurn = (anchorId: string): AssistantTurnBlock => {
    if (!turn) {
      turn = { type: 'turn', key: `turn-${anchorId}`, steps: [], prose: [], messageIds: [] };
      blocks.push(turn);
    }
    return turn;
  };
  const pushChildren = (target: AssistantTurnBlock, group: ChildGroupModel) => {
    for (const m of group.messages) recordMsgId(target, m.id);
    const last = target.steps[target.steps.length - 1];
    if (last?.type === 'children') last.groups.push(group);
    else
      target.steps.push({
        type: 'children',
        key: `children-${group.messages[0]?.id}`,
        groups: [group],
      });
  };
  const pushSingleMessage = (msg: AgentMessage, sliceResolvedCallIds: ReadonlySet<string>) => {
    closeTurnIfProse();
    if (msg.role === 'tool') {
      const results = msg.toolResults ?? [];
      if (results.length === 0) {
        recordMsgId(currentTurn(msg.id), msg.id);
        return;
      }
      let recorded = false;
      results.forEach((result, index) => {
        const toolName = result.toolName ?? result.toolId ?? '';
        if (
          toolName === 'present_result' &&
          (result.metadata as { ok?: unknown } | undefined)?.ok !== false
        ) {
          return;
        }
        if (toolName === 'ask_author') {
          if (turn && (turn.steps.length > 0 || turn.prose.length > 0)) {
            turn = null;
          }
          const askTurn = currentTurn(`${msg.id}-ask-${index}`);
          recordMsgId(askTurn, msg.id);
          recorded = true;
          askTurn.steps.push({
            type: 'tool-result',
            key: `result-${msg.id}-${index}`,
            message: msg,
            result,
          });
          turn = null;
          return;
        }
        const target = currentTurn(`${msg.id}-${index}`);
        recordMsgId(target, msg.id);
        recorded = true;
        target.steps.push({
          type: 'tool-result',
          key: `result-${msg.id}-${index}`,
          message: msg,
          result,
        });
      });
      if (!recorded) recordMsgId(currentTurn(msg.id), msg.id);
      return;
    }
    const target = currentTurn(msg.id);
    recordMsgId(target, msg.id);
    if (msg.reasoning?.trim())
      target.steps.push({ type: 'reasoning', key: `reasoning-${msg.id}`, message: msg });
    for (const call of msg.toolCalls ?? []) {
      if (!sliceResolvedCallIds.has(call.id))
        target.steps.push({ type: 'tool-call', key: `call-${call.id}`, message: msg, call });
    }
    if (msg.streaming && msg.streamingToolName) {
      target.steps.push({
        type: 'tool-calling',
        key: `calling-${msg.id}`,
        message: msg,
        toolName: msg.streamingToolName,
      });
    }
    if (msg.streaming && msg.stalled) {
      target.steps.push({ type: 'stalled', key: `stalled-${msg.id}`, message: msg });
    }
    const parsedTag = parseChildTag(msg.content ?? '');
    const bodyContent = parsedTag ? parsedTag.rest : (msg.content ?? '');
    const hasContent = bodyContent.trim().length > 0;
    if (
      hasContent ||
      msg.nativeOutcome ||
      (msg.streaming &&
        !msg.reasoning?.trim() &&
        !msg.streamingToolName &&
        !msg.toolCalls?.length &&
        !msg.stalled)
    ) {
      target.prose.push(msg);
    }
    if (msg.batchId && reportAnchors.has(msg.id)) {
      target.steps.push({ type: 'batch-report', key: `report-${msg.id}`, batchId: msg.batchId });
    }
  };

  // Compute resolvedCallIds per real-user-turn slice so a reused toolCallId in a later turn
  // is never suppressed by an earlier turn toolResult.
  const slices: Array<{ user?: AgentMessage; items: AgentMessage[] }> = [];
  let currentSlice: { user?: AgentMessage; items: AgentMessage[] } = { items: [] };
  for (const m of messages) {
    if (m.role === 'user') {
      if (isHiddenSystemUserMessage(m)) continue;
      if (currentSlice.user || currentSlice.items.length > 0) slices.push(currentSlice);
      currentSlice = { user: m, items: [] };
      continue;
    }
    currentSlice.items.push(m);
  }
  if (currentSlice.user || currentSlice.items.length > 0) slices.push(currentSlice);

  for (const slice of slices) {
    if (slice.user) {
      blocks.push({ type: 'user', message: slice.user });
      turn = null;
    }
    const sliceResolvedCallIds = new Set<string>();
    for (const m of slice.items) {
      for (const r of m.toolResults ?? []) if (r.toolCallId) sliceResolvedCallIds.add(r.toolCallId);
    }
    for (const group of groupMessages(slice.items)) {
      closeTurnIfProse();
      const anchorId =
        group.type === 'single'
          ? group.message.id
          : (group.messages[0]?.id ?? String(blocks.length));
      if (group.type === 'batch') {
        const target = currentTurn(anchorId);
        for (const m of group.messages) recordMsgId(target, m.id);
        target.steps.push({ type: 'batch', key: `batch-${group.batchId}-${anchorId}`, group });
        continue;
      }
      if (group.type === 'child-group') {
        const target = currentTurn(anchorId);
        pushChildren(target, group);
        continue;
      }
      if (group.type === 'tool-run') {
        for (const m of group.messages) pushSingleMessage(m, sliceResolvedCallIds);
        continue;
      }
      pushSingleMessage(group.message, sliceResolvedCallIds);
    }
  }
  return blocks;
}

/**
 * Per batch, the id of the LAST report-kind assistant message — the anchor-
 * closing L0 panorama `<BatchReportCard>` attaches to (exactly one card per
 * batch).
 *
 * end_batch flips the stamp to 'report' mid-turn, so every message emitted
 * after it in the same turn also carries batchKind='report' (the end_batch
 * tool result, intermediate assistant texts with further tool calls). Naively
 * attaching a card to every report message renders duplicates — this selects
 * the single attach point: the final assistant report message (the L0 text
 * itself, which is the turn's last message).
 */
export function lastReportMessageByBatch(messages: AgentMessage[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of messages) {
    if (m.role === 'assistant' && m.batchKind === 'report' && m.batchId) {
      map.set(m.batchId, m.id);
    }
  }
  return map;
}

// ── dogfood T1 Stage 5（design §6.4/§7.3/§7.4，D5）：子 agent 组活跃派生 ──

// ── dogfood T1 CR-T1-041：runtime 合成 user 消息过滤（重试钮载荷） ──

/**
 * 重试钮载荷（CR-T1-041）：末条**真人** user 消息内容。length 续写注入的
 * 'Continue from where you left off...' 经对账入 store 后，末条 user 可能是内部
 * 指令——重试钮重发它 = 用户答非所问；扫尾时跳过合成消息取更早的真人消息。
 * CR-P2（09-13 稳定化 CR 批）：kind='session_state_note' 同跳——状态注记是 user-role
 * 系统广播且恒垫在 turn 尾（错误轮末条就是它），不跳 = 重试钮把整段快照当作者输入重发。
 */
export function lastRetryableUserContent(messages: AgentMessage[]): string | null {
  return lastRetryableUserMessage(messages)?.content ?? null;
}

/** 组「当前动作」：N = 组内 tool 消息计数，工具名 = 最新 tool 消息的最新 toolResult 名。 */
export type ChildGroupAction = {
  step: number;
  toolName?: string;
};

/**
 * 组头部「第 N 步 · 工具名」的纯派生（design §6.4）。工具名取 toolResult 的
 * toolName/toolId 原文（渲染侧经 toolMeta 的 toolLabel 映射翻译——dogfood #38）。
 */
export function childGroupAction(messages: AgentMessage[]): ChildGroupAction {
  let step = 0;
  let toolName: string | undefined;
  for (const m of messages) {
    if (m.role !== 'tool') continue;
    step += 1;
    const results = m.toolResults ?? [];
    const last = results[results.length - 1];
    if (last) toolName = last.toolName ?? last.toolId ?? toolName;
  }
  return { step, toolName };
}

/** 活跃 child 角色组（面板头部聚合徽标的 chip 数据源）。 */
export type ChildActivityRole = { source: 'skill' | 'subagent'; role: string };

/** 面板头部聚合徽标数据（design §7.4：图标 + 角色 chip 组 + 「第 N 步」摘要）。 */
export type ChildActivitySummary = {
  roles: ChildActivityRole[];
  /** 「第 N 步」取最活跃（最近一个）活跃组的 tool 步数。 */
  step: number;
  toolName?: string;
};

/** 组内是否有 streaming 占位（live 信号——组级活跃判定的「正在生成」位）。 */
export function hasLivePlaceholder(messages: AgentMessage[]): boolean {
  return messages.some((m) => m.streaming === true);
}

/**
 * 从消息流派生活跃 child 组（design §6.4 面板头部徽标 + ChildExecutionGroup 活跃判定共用
 * 语义）。dogfood T1 CR-T1-036：活跃判定升级为**整次派发级**——live 占位在，或 leader run
 * 在途且该组在迟滞窗内有 child 事件（agentEvents 按 tag 维度记录；child 多 turn 间隙占位
 * 翻转不再把徽标打 null / 误发完成）。复用 groupChildTags 的连续段分组（分组键 = 前缀
 * source/role/depth——childSessionId 不参与，既有 3.3 分组债的既成语义）。无活跃组
 * 返回 null（徽标空即无，不占位）。
 */
export function deriveChildActivity(
  messages: AgentMessage[],
  leaderRunning: boolean = false,
): ChildActivitySummary | null {
  const active: ChildGroupModel[] = [];
  for (const g of groupChildTags(messages)) {
    if (g.type !== 'child-group') continue;
    const tag = childTagPrefix({ source: g.source, role: g.role, depth: g.depth });
    if (isChildGroupDispatchActive(tag, hasLivePlaceholder(g.messages), leaderRunning)) {
      active.push(g);
    }
  }
  if (active.length === 0) return null;
  const roles: ChildActivityRole[] = [];
  for (const g of active) {
    if (!roles.some((r) => r.source === g.source && r.role === g.role)) {
      roles.push({ source: g.source, role: g.role });
    }
  }
  // 「最活跃组」= 最近一个（消息流尾部）——正在推进的那个。
  const action = childGroupAction(active[active.length - 1].messages);
  return { roles, ...action };
}
