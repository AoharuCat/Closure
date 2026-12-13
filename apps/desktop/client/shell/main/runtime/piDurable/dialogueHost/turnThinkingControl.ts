import type {
  PiNativeGenerationControls,
  PiNativeThinkingLevel,
  PiNativeThinkingOverride,
  ThinkingControl,
} from '@closure/shared-contracts';

export type AgentThinkingLevel = 'off' | 'low' | 'medium' | 'high' | 'max';

export interface ResolvedTurnThinking {
  /** Level passed to `conversation.configure({ thinkingLevel })`; `'off'` explicitly clears stale persisted levels. */
  readonly thinkingLevelForAgent: AgentThinkingLevel | undefined;
  /** Assignment-isolated generation controls carrying `thinking` when `thinkingOverride` is supplied. */
  readonly effectiveGeneration: PiNativeGenerationControls | undefined;
}

export function mapThinkingLevel(
  level: PiNativeThinkingLevel | undefined,
): AgentThinkingLevel | undefined {
  if (level === undefined || level === 'auto') return undefined;
  return level;
}

function normalizeThinkingOverride(
  override: PiNativeThinkingOverride,
): ThinkingControl | undefined {
  if (override.level === 'auto') return undefined;
  if (override.level === 'custom') {
    const raw = override.custom === undefined ? '' : String(override.custom).trim();
    return raw ? { level: 'custom', custom: raw } : { level: 'custom' };
  }
  if (override.level === 'minimal') return { level: 'low' };
  return { level: override.level };
}

/**
 * Resolves per-turn thinking behavior without allowing stale `pi.agent.thinkingLevel`
 * stickiness when `'auto'` is requested, while isolating `thinkingOverride` (including
 * `'custom'` budgets/values) on the turn's `providerGeneration.thinking` slot.
 */
export function resolveEffectiveTurnThinking(input: {
  readonly thinkingLevel?: PiNativeThinkingLevel;
  readonly thinkingOverride?: PiNativeThinkingOverride;
  readonly generation?: PiNativeGenerationControls;
}): ResolvedTurnThinking {
  if (input.thinkingOverride !== undefined) {
    const control = normalizeThinkingOverride(input.thinkingOverride);
    if (control === undefined) {
      // Explicit `'auto'` override: clear persisted `pi.agent.thinkingLevel` and strip inherited thinking control.
      if (input.generation === undefined) {
        return { thinkingLevelForAgent: 'off', effectiveGeneration: undefined };
      }
      const { thinking: _dropped, ...rest } = input.generation;
      return {
        thinkingLevelForAgent: 'off',
        effectiveGeneration: Object.keys(rest).length > 0 ? rest : undefined,
      };
    }
    return {
      thinkingLevelForAgent: 'off',
      effectiveGeneration: { ...(input.generation ?? {}), thinking: control },
    };
  }
  if (input.thinkingLevel === 'auto') {
    // Explicit `'auto'`: reset persisted `pi.agent.thinkingLevel` to `'off'` so prior `'high'/'max'` never sticks.
    return {
      thinkingLevelForAgent: 'off',
      effectiveGeneration: input.generation,
    };
  }
  return {
    thinkingLevelForAgent: mapThinkingLevel(input.thinkingLevel),
    effectiveGeneration: input.generation,
  };
}
