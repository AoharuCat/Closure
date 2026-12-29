import {
  REQUEST_TIMEOUT_POLICY_DEFAULTS,
  normalizeRequestTimeoutPolicy,
  type RequestTimeoutPolicy,
} from '@closure/shared-contracts';

export const DEFAULT_ACP_PRE_TEXT_IDLE_TIMEOUT_MS = 180_000;
export const DEFAULT_ACP_POST_REASONING_IDLE_TIMEOUT_MS = 360_000;
export const MAX_ACP_POST_REASONING_IDLE_TIMEOUT_MS = 900_000;
export const DEFAULT_ACP_POST_TEXT_IDLE_TIMEOUT_MS = 120_000;
export const DEFAULT_ACP_TERMINAL_PARK_TIMEOUT_MS = 4_500;

export function resolveAcpStreamIdleDefaults(policy?: RequestTimeoutPolicy): {
  readonly preText: number;
  readonly postReasoning: number;
  readonly postText: number;
} {
  const d = REQUEST_TIMEOUT_POLICY_DEFAULTS[normalizeRequestTimeoutPolicy(policy)];
  return {
    preText: d.acpPreTextIdleMs,
    postReasoning: d.acpPostReasoningIdleMs,
    postText: d.acpPostTextIdleMs,
  };
}

export function resolveIdleTimeoutMs(
  explicit: number | undefined,
  envKey: string,
  fallback: number,
): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit)) {
    if (explicit === 0) return 0;
    if (explicit > 0) return Math.floor(explicit);
  }
  const parsed = Number(process.env[envKey]?.trim());
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export function resolvePostReasoningIdleTimeoutMs(
  explicit: number | undefined,
  preTextMs: number,
  explicitPre = false,
  fallbackOverride?: number,
): number {
  if (explicit === 0) return 0;
  if (fallbackOverride === 0 && explicit === undefined) return 0;
  const fb = explicitPre
    ? preTextMs
    : (fallbackOverride ?? DEFAULT_ACP_POST_REASONING_IDLE_TIMEOUT_MS);
  const raw = resolveIdleTimeoutMs(explicit, 'CLOSURE_ACP_POST_REASONING_IDLE_TIMEOUT_MS', fb);
  if (raw <= 0) return 0;
  return Math.min(
    Math.max(raw, preTextMs),
    Math.max(preTextMs, MAX_ACP_POST_REASONING_IDLE_TIMEOUT_MS),
  );
}

export function resolveAcpTurnTimeouts(
  options: {
    readonly requestTimeoutPolicy?: RequestTimeoutPolicy;
    readonly preTextIdleTimeoutMs?: number;
    readonly postReasoningIdleTimeoutMs?: number;
    readonly postTextIdleTimeoutMs?: number;
    readonly terminalParkTimeoutMs?: number;
    readonly prePromptRpcTimeoutMs?: number;
  },
  defaultPrePromptRpcTimeoutMs: number,
) {
  const defaults = resolveAcpStreamIdleDefaults(options.requestTimeoutPolicy);
  const unlimited = options.requestTimeoutPolicy === 'unlimited';
  const preTextIdleTimeoutMs = unlimited
    ? 0
    : resolveIdleTimeoutMs(
        options.preTextIdleTimeoutMs,
        'CLOSURE_ACP_PRE_TEXT_IDLE_TIMEOUT_MS',
        defaults.preText,
      );
  const hasExplicitPre =
    typeof options.preTextIdleTimeoutMs === 'number' &&
    Number.isFinite(options.preTextIdleTimeoutMs) &&
    options.preTextIdleTimeoutMs > 0;
  const postReasoningIdleTimeoutMs = unlimited
    ? 0
    : resolvePostReasoningIdleTimeoutMs(
        options.postReasoningIdleTimeoutMs,
        preTextIdleTimeoutMs,
        hasExplicitPre,
        defaults.postReasoning,
      );
  const postTextIdleTimeoutMs = unlimited
    ? 0
    : resolveIdleTimeoutMs(
        options.postTextIdleTimeoutMs,
        'CLOSURE_ACP_POST_TEXT_IDLE_TIMEOUT_MS',
        defaults.postText,
      );
  return {
    preTextIdleTimeoutMs,
    postReasoningIdleTimeoutMs,
    postTextIdleTimeoutMs,
    terminalParkTimeoutMs: resolveIdleTimeoutMs(
      options.terminalParkTimeoutMs,
      'CLOSURE_ACP_TERMINAL_PARK_TIMEOUT_MS',
      DEFAULT_ACP_TERMINAL_PARK_TIMEOUT_MS,
    ),
    prePromptRpcTimeoutMs: resolveIdleTimeoutMs(
      options.prePromptRpcTimeoutMs,
      'CLOSURE_ACP_PRE_PROMPT_RPC_TIMEOUT_MS',
      defaultPrePromptRpcTimeoutMs,
    ),
  };
}

const BOUNDED_ACP_EPOCH_MAX_ROUNDS_CAP = 2;

export function resolveAcpEpochToolCallBudget(
  explicitCap: number | undefined,
  input: { readonly mode: 'text-only' | 'closure-tools'; readonly maxRounds: number },
): number | undefined {
  if (explicitCap !== undefined) {
    if (explicitCap === 0) return undefined;
    return Number.isSafeInteger(explicitCap) && explicitCap >= 1 ? explicitCap : undefined;
  }
  if (
    input.mode === 'closure-tools' &&
    Number.isSafeInteger(input.maxRounds) &&
    input.maxRounds >= 1 &&
    input.maxRounds <= BOUNDED_ACP_EPOCH_MAX_ROUNDS_CAP
  ) {
    return input.maxRounds;
  }
  return undefined;
}

export function createAcpToolBudgetReachedReply(maxToolCalls: number): {
  readonly ok: true;
  readonly output: string;
} {
  return {
    ok: true as const,
    output: JSON.stringify({
      status: 'tool_budget_reached',
      maxToolCalls,
      message:
        'Tool call budget reached for this step; do NOT call any more tools — output your final answer directly based on the evidence already gathered.',
    }),
  };
}
