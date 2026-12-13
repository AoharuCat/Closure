import type { SessionMessage, ToolCall, ToolContext, ToolDefinition } from '../types';
import type { SessionPermissionMode } from '../runtime/toolPolicy';

/** 派发产物：runLoop / 调用方直接 push 的 tool 消息形态（_terminal 随批聚合后剥除）。 */
export type DispatchedToolMessage = SessionMessage & { _terminal?: boolean };

/** 派发来源分类（gateway 权限面按来源区分：模型起源全门、程序化起源窄门）。 */
export type ToolCallOrigin = 'model' | 'skill-step' | 'workflow-node' | 'author-action';

/** executeModelToolCall 的 activeSkill 快照（loop 每轮收集，缺省 = 无活跃 skill；叠加层下同步透传挂起的底层方法论）。 */
export interface GatewayActiveSkillSnapshot {
  allowedTools?: string[];
  permission?: SessionPermissionMode;
  kind?: 'methodology';
  produces?: string;
  /** P0-2: Persistent methodology suspended beneath an active non-methodology overlay, if any. */
  underlyingMethodologyKind?: 'methodology';
  underlyingMethodologyProduces?: string;
}

/** 方法论写门批前快照（loop 派发段语义原样收拢，两车道共享谓词不另抄）。 */
export interface MethodologyGateSnapshot {
  pendingQuestionAtDispatch: boolean;
  batchHasAskAuthor: boolean;
  historyHasUnansweredAskAuthor: boolean;
  answeredAskAuthorCount: number;
}

export interface ExecuteModelToolCallInput {
  /** 可变引用——畸形 JSON 兜底回写 call.arguments 的毒历史修复语义保留。 */
  call: ToolCall;
  ctx: ToolContext;
  visibleTools: readonly ToolDefinition[];
  sessionMode: SessionPermissionMode | undefined;
  activeSkill: GatewayActiveSkillSnapshot;
  methodology: MethodologyGateSnapshot;
  sessionId: string;
  /** #671 P0-1: Optional role/workflow provenance so child overlay skills never narrow pre-authorized child tools. */
  sessionRole?: 'primary' | 'child';
  workflowId?: string;
  /**
   * A1（MR-1 残余修复）：宿主持久化源消息身份——loop 预分配并随 assistant 消息
   * 落盘的 id（派发前已持久化）。模型车道 occurrence 身份取它而非 provider callId
   *（后者仅会话内唯一且可合法重复）。必填：模型车道调用必须携带宿主源消息身份。
   */
  sourceMessageId: string;
  /** A1：批内 call 序（0 起）——同一源消息内多次调用按序区分。 */
  callIndex: number;
}
