import type { UsageOverview } from '@closure/shared-contracts';

export type UsageTranslateFn = (key: string, vars?: Record<string, string | number>) => string;

export const formatCost = (n: number): string =>
  n
    .toFixed(4)
    .replace(/(\.\d*?)0+$/, '$1')
    .replace(/\.$/, '');

export const formatLatency = (ms: number): string =>
  ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;

export function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const PROTOCOL_LABEL_KEYS: Record<string, string> = {
  'openai-chatgpt': 'settings.protocolChatgptPlan',
  'openai-compatible': 'settings.protocolOpenAICompatible',
  'anthropic-compatible': 'settings.protocolAnthropicCompatible',
  'antigravity-cli': 'settings.protocolAntigravityCli',
  'codex-cli': 'settings.protocolCodexCli',
  'claude-code-cli': 'settings.protocolClaudeCodeCli',
};

export const protocolLabel = (protocol: string, t: UsageTranslateFn): string =>
  PROTOCOL_LABEL_KEYS[protocol] ? t(PROTOCOL_LABEL_KEYS[protocol]!) : protocol;

export const isEnhancedUsageTaskType = (taskType: string | null): boolean =>
  Boolean(
    taskType &&
      (taskType.startsWith('enhanced-decision:') ||
        taskType.startsWith('enhanced-') ||
        taskType.startsWith('enhanced:') ||
        taskType.startsWith('tvd-') ||
        taskType === 'tvd'),
  );

/** Compute reported cache hit rate only when reportedCalls > 0 and both token counts are known. */
export function computeVerifiedCacheHitRate(summary: {
  reportedCalls: number;
  cacheReadTokens: number | null;
  inputTokens: number | null;
}): string | null {
  if (
    summary.reportedCalls <= 0 ||
    summary.cacheReadTokens === null ||
    summary.inputTokens === null ||
    summary.inputTokens <= 0
  ) {
    return null;
  }
  const pct = Math.min(
    100,
    Math.round((summary.cacheReadTokens / summary.inputTokens) * 1000) / 10,
  );
  return `${pct.toFixed(1)}%`;
}

export type TaskBucketStats = {
  calls: number;
  failedCalls: number;
  decisionCalls: number;
  totalTokens: number | null;
};

/** Sum token/call metrics for a task slice, keeping NULL != 0 semantics. */
export function sumUsageTaskBucket(rows: UsageOverview['byTask']): TaskBucketStats {
  let calls = 0;
  let failedCalls = 0;
  let decisionCalls = 0;
  let reportedTokens = 0;
  let hasReported = false;
  for (const row of rows) {
    calls += row.calls;
    failedCalls += row.failedCalls;
    if (row.taskType?.startsWith('enhanced-decision:')) decisionCalls += row.calls;
    if (row.totalTokens !== null) {
      reportedTokens += row.totalTokens;
      hasReported = true;
    }
  }
  return {
    calls,
    failedCalls,
    decisionCalls,
    totalTokens: calls === 0 ? 0 : hasReported ? reportedTokens : null,
  };
}
