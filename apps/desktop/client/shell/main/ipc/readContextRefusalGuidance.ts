export const READ_CONTEXT_SOURCE_CHANGED_REASON = 'read-context-unavailable:source-changed';
export const READ_CONTEXT_SOURCE_CHANGED_GUIDANCE =
  '项目元数据已更新，当前旧会话的阅读范围已作废；请勿继续并行重试其他读工具，立即调用 ask_author（传 readContextChoices）重新确认阅读范围。';
export const READ_CONTEXT_UNBOUND_GUIDANCE =
  '本次阅读范围尚未确定（当前会话尚未绑定 readContext），重复调用只读工具必将继续失败。请立刻停止其他只读调用，在本步直接调用 ask_author（传 readContextChoices）向作者发起阅读范围选择卡片，待作者确认后再继续查证。';
export const READ_CONTEXT_COLD_START_NO_CHAPTERS_GUIDANCE =
  '当前项目尚无已写章节（0 章节冷启动筹备态），暂无可检索的章节正文范围，无需为此追问作者选定章节范围；如需查看项目设定、考据参考材料、大纲或写作规则，请直接读取对应静态域。';

export function buildRepeatedReadContextUnboundGuidance(attempt: number): string {
  return `[强制单步指令 · 本轮已连续第 ${attempt} 次因未绑定阅读范围被拒] 当前会话尚未绑定阅读范围（readContext 未确认），严禁继续调用任何只读工具（继续重试将触发防死循环熔断）。本步唯一允许的下一步动作：立即调用 ask_author（附 readContextChoices）向作者弹出阅读范围选择卡片，禁止再发起任何其他只读查询。`;
}

const UNBOUND_REFUSAL_TRACKER_LIMIT = 256;
const unboundReadContextRefusalCounts = new Map<string, number>();

function unboundRefusalKey(sessionId: string, originalRequestId?: string): string {
  return `${sessionId}\0${originalRequestId ?? ''}`;
}

export function recordUnboundReadContextRefusal(
  sessionId: string,
  originalRequestId?: string,
): number {
  const key = unboundRefusalKey(sessionId, originalRequestId);
  const next = (unboundReadContextRefusalCounts.get(key) ?? 0) + 1;
  unboundReadContextRefusalCounts.delete(key);
  if (unboundReadContextRefusalCounts.size >= UNBOUND_REFUSAL_TRACKER_LIMIT) {
    const oldest = unboundReadContextRefusalCounts.keys().next().value;
    if (oldest !== undefined) unboundReadContextRefusalCounts.delete(oldest);
  }
  unboundReadContextRefusalCounts.set(key, next);
  return next;
}

export function clearUnboundReadContextRefusal(
  sessionId: string,
  originalRequestId?: string,
): void {
  unboundReadContextRefusalCounts.delete(unboundRefusalKey(sessionId, originalRequestId));
  if (originalRequestId !== undefined) {
    unboundReadContextRefusalCounts.delete(unboundRefusalKey(sessionId, undefined));
  }
}

export function resetUnboundReadContextRefusalTrackerForTests(): void {
  unboundReadContextRefusalCounts.clear();
}

export interface UnboundReadContextResolution {
  readonly output: string;
  readonly metadataExtra: Record<string, unknown>;
}

/**
 * Escalates unbound readContext refusals from a strong first-refusal directive
 * to a strict single-action constraint on consecutive retries within the same turn,
 * while remaining 100% Fail-Closed.
 */
export function resolveReadContextRefusalPresentation(input: {
  readonly sessionId: string;
  readonly originalRequestId?: string;
  readonly sourceChanged: boolean;
  readonly coldStartNoChapters: boolean;
}): UnboundReadContextResolution {
  if (input.sourceChanged) {
    return {
      output: READ_CONTEXT_SOURCE_CHANGED_GUIDANCE,
      metadataExtra: { actionRequired: 'ask_author_read_context', sourceChanged: true },
    };
  }
  if (input.coldStartNoChapters) {
    return {
      output: READ_CONTEXT_COLD_START_NO_CHAPTERS_GUIDANCE,
      metadataExtra: {},
    };
  }
  const attempts = recordUnboundReadContextRefusal(input.sessionId, input.originalRequestId);
  return {
    output:
      attempts >= 2
        ? buildRepeatedReadContextUnboundGuidance(attempts)
        : READ_CONTEXT_UNBOUND_GUIDANCE,
    metadataExtra: {
      actionRequired: 'ask_author_read_context',
      unboundReadContextAttempts: attempts,
      ...(attempts >= 2 ? { repeatedUnboundRefusal: true } : {}),
    },
  };
}
