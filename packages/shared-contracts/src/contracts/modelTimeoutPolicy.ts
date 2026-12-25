/**
 * Global model-request timeout policy contract (zero runtime dependencies so
 * `@closure/shared-contracts/browser` can value-export it without pulling Zod).
 */

export const REQUEST_TIMEOUT_POLICIES = ['standard', 'extended', 'unlimited'] as const;

export type RequestTimeoutPolicy = (typeof REQUEST_TIMEOUT_POLICIES)[number];

export const DEFAULT_REQUEST_TIMEOUT_POLICY: RequestTimeoutPolicy = 'standard';

/**
 * Finite 24h ceiling sent to SDKs (OpenAI / Anthropic / pi-ai) when the policy
 * is `unlimited`. Never pass `0` or `undefined` to those SDKs because they
 * silently fall back to internal defaults (e.g. 60s / 600s).
 */
export const UNLIMITED_SDK_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export const REQUEST_TIMEOUT_POLICY_DEFAULTS = {
  standard: {
    interactiveFirstEventMs: 180_000,
    backgroundFirstEventMs: 360_000,
    chunkIdleMs: 180_000,
    backgroundTotalCeilingMs: 1_200_000,
    chatgptIdleMs: 180_000,
    acpPreTextIdleMs: 180_000,
    acpPostReasoningIdleMs: 360_000,
    acpPostTextIdleMs: 120_000,
  },
  extended: {
    interactiveFirstEventMs: 300_000,
    backgroundFirstEventMs: 600_000,
    chunkIdleMs: 300_000,
    backgroundTotalCeilingMs: 1_800_000,
    chatgptIdleMs: 300_000,
    acpPreTextIdleMs: 300_000,
    acpPostReasoningIdleMs: 600_000,
    acpPostTextIdleMs: 300_000,
  },
  unlimited: {
    interactiveFirstEventMs: 0,
    backgroundFirstEventMs: 0,
    chunkIdleMs: 0,
    backgroundTotalCeilingMs: 0,
    chatgptIdleMs: 0,
    acpPreTextIdleMs: 0,
    acpPostReasoningIdleMs: 0,
    acpPostTextIdleMs: 0,
  },
} as const;

export type RequestTimeoutBudget = {
  policy: RequestTimeoutPolicy;
  unlimited: boolean;
  firstEventMs: number;
  chunkIdleMs: number;
  backgroundTotalCeilingMs: number;
  chatgptIdleMs: number;
  sdkStreamTimeoutMs: number;
  sdkJsonTimeoutMs: number;
};

export function normalizeRequestTimeoutPolicy(value: unknown): RequestTimeoutPolicy {
  if (value === 'standard' || value === 'extended' || value === 'unlimited') {
    return value;
  }
  return DEFAULT_REQUEST_TIMEOUT_POLICY;
}

export function resolveRequestTimeoutBudget(input?: {
  policy?: RequestTimeoutPolicy;
  timeoutSeconds?: number;
  lane?: 'interactive' | 'background';
}): RequestTimeoutBudget {
  const policy = normalizeRequestTimeoutPolicy(input?.policy);
  if (policy === 'unlimited') {
    return {
      policy,
      unlimited: true,
      firstEventMs: 0,
      chunkIdleMs: 0,
      backgroundTotalCeilingMs: 0,
      chatgptIdleMs: 0,
      sdkStreamTimeoutMs: UNLIMITED_SDK_TIMEOUT_MS,
      sdkJsonTimeoutMs: UNLIMITED_SDK_TIMEOUT_MS,
    };
  }

  const d = REQUEST_TIMEOUT_POLICY_DEFAULTS[policy];
  const rawTimeoutSeconds = input?.timeoutSeconds;
  const overrideMs =
    typeof rawTimeoutSeconds === 'number' &&
    Number.isFinite(rawTimeoutSeconds) &&
    rawTimeoutSeconds > 0
      ? Math.round(rawTimeoutSeconds * 1000)
      : undefined;

  const firstEventMs =
    overrideMs !== undefined
      ? overrideMs
      : input?.lane === 'background'
        ? d.backgroundFirstEventMs
        : d.interactiveFirstEventMs;
  const chunkIdleMs = Math.max(d.chunkIdleMs, overrideMs ?? 0);
  const backgroundTotalCeilingMs = Math.max(d.backgroundTotalCeilingMs, firstEventMs);
  const chatgptIdleMs = overrideMs !== undefined ? overrideMs : d.chatgptIdleMs;
  const sdkStreamTimeoutMs = Math.max(firstEventMs, chunkIdleMs);
  const sdkJsonTimeoutMs = Math.max(backgroundTotalCeilingMs, firstEventMs);

  return {
    policy,
    unlimited: false,
    firstEventMs,
    chunkIdleMs,
    backgroundTotalCeilingMs,
    chatgptIdleMs,
    sdkStreamTimeoutMs,
    sdkJsonTimeoutMs,
  };
}
