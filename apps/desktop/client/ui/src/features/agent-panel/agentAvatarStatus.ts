/**
 * 09-29 UI 美化 W3（design §7.2 / PRD R4.1）：工作台助手头像状态——纯派生，零新状态源。
 *
 * 输入全部来自既有 store 槽（调用方读取后传入）：
 * - `running`      = activeSessionRunning（视图会话 run 在途）；
 * - `awaitingCount`= 视图会话「等你处理才能继续」的挂起槽计数——待回答提问
 *   （pendingQuestionsBySession）+ 工具确认卡（pendingToolConfirmBySession）。两者都会
 *   把 runLoop 阻塞在作者身上，所以都算「等待你」；待审阅 diff/补丁不阻塞 run，不计入；
 * - `error`        = agentError（i18n key 或后端原文，非空即出错）。
 *
 * 优先级：等待你 > 思考中 > 出错 > 空闲。run 阻塞在提问上时 running 仍为 true，
 * 但作者此刻要回答的是问题，所以「等待你」压过「思考中」；运行中残留的旧 error
 * 不代表当前状态（发送时会清），「思考中」压过「出错」。
 */
export type AgentAvatarStatus = 'idle' | 'thinking' | 'awaiting' | 'error';

export type AgentAvatarStatusInput = {
  running: boolean;
  awaitingCount: number;
  error: string | null | undefined;
};

export function deriveAgentAvatarStatus({
  running,
  awaitingCount,
  error,
}: AgentAvatarStatusInput): AgentAvatarStatus {
  if (Number.isFinite(awaitingCount) && awaitingCount > 0) return 'awaiting';
  if (running) return 'thinking';
  if (typeof error === 'string' && error.length > 0) return 'error';
  return 'idle';
}

/** 状态 → 头部状态文字 i18n 键（agent.yaml，zh-CN / en-US 同步）。 */
export const AGENT_AVATAR_STATUS_LABEL_KEY: Record<AgentAvatarStatus, string> = {
  idle: 'agent.statusIdle',
  thinking: 'agent.statusThinking',
  awaiting: 'agent.statusAwaiting',
  error: 'agent.statusError',
};
