/**
 * Single-source canonical message role table & unified execution profile for desktop-agent provider.
 *
 * Eliminates scattered role strings and abolishes `oneshot` / `child` dual transport routing:
 * a oneshot call is simply `ONE_SHOT_EXECUTION_PROFILE` (`{ maxRounds: 1, tools: [] }`)
 * traversing the exact same `UnifiedModelTransport` path as multi-round turns.
 */

export const CANONICAL_MESSAGE_ROLES = [
  'system',
  'developer',
  'user',
  'assistant',
  'tool',
] as const;

export type CanonicalMessageRole = (typeof CANONICAL_MESSAGE_ROLES)[number];

export const CANONICAL_ROLE_TABLE: Readonly<Record<CanonicalMessageRole, CanonicalMessageRole>> =
  Object.freeze({
    system: 'system',
    developer: 'developer',
    user: 'user',
    assistant: 'assistant',
    tool: 'tool',
  });

const ROLE_ALIASES: Readonly<Record<string, CanonicalMessageRole>> = Object.freeze({
  system: 'system',
  developer: 'developer',
  user: 'user',
  human: 'user',
  assistant: 'assistant',
  model: 'assistant',
  tool: 'tool',
  toolresult: 'tool',
  function: 'tool',
});

/** Normalizes any message role literal onto the single-source canonical role vocabulary. */
export function normalizeCanonicalRole(raw: string): CanonicalMessageRole {
  const key = raw.trim().toLowerCase();
  const mapped = ROLE_ALIASES[key];
  if (mapped) return mapped;
  throw new Error(
    `Unsupported message role "${raw}" (expected one of ${CANONICAL_MESSAGE_ROLES.join(', ')})`,
  );
}

/** Rewrites `developer` role entries to `system` without mutating the input array. */
export function downgradeDeveloperRoleMessages<T extends { role: string }>(
  messages: readonly T[],
): T[] {
  return messages.map((m) => (m.role === 'developer' ? { ...m, role: 'system' } : m));
}

export interface UnifiedExecutionProfile {
  readonly maxRounds: number;
  readonly allowTools: boolean;
}

/**
 * Single-route invariant: `oneshot` is NOT a separate transport route —
 * it is simply `{ maxRounds: 1, allowTools: false }` (`tools: []`).
 */
export const ONE_SHOT_EXECUTION_PROFILE: UnifiedExecutionProfile = Object.freeze({
  maxRounds: 1,
  allowTools: false,
});

export function resolveExecutionProfile(input?: {
  readonly maxRounds?: number;
  readonly toolsCount?: number;
}): UnifiedExecutionProfile {
  const rawRounds = input?.maxRounds;
  const maxRounds =
    typeof rawRounds === 'number' && Number.isInteger(rawRounds) && rawRounds >= 1 ? rawRounds : 1;
  const allowTools = (input?.toolsCount ?? 0) > 0;
  return { maxRounds, allowTools };
}
