import { z } from 'zod';
import { modelRefSchema } from './model-ref';
import type { DecisionPurpose } from './decision';

export type DecisionModelRef = z.infer<typeof modelRefSchema>;

/** Hard-required decision stages (no silent fallback when armed/active). */
export const HARD_REQUIRED_DECISION_STAGES = ['classifier', 'evaluator'] as const;
export type HardRequiredDecisionStage = (typeof HARD_REQUIRED_DECISION_STAGES)[number];

/** Optional acceleration stages: 100% silent fallback when unconfigured, unloaded, or unavailable. */
export const OPTIONAL_FALLBACK_DECISION_STAGES = [
  'lintClassify',
  'retrievalTriage',
  'worldGrounding',
  'visionTriage',
] as const;
export type OptionalFallbackDecisionStage = (typeof OPTIONAL_FALLBACK_DECISION_STAGES)[number];

/** Literary-quality redline stages: strictly locked to flagship models and NEVER routed to small decision models. */
export const FLAGSHIP_LOCKED_STAGES = [
  'reader-audit',
  'director',
  'tvd-solver',
  'writer-draft',
  'activity-r4',
] as const;
export type FlagshipLockedStage = (typeof FLAGSHIP_LOCKED_STAGES)[number];

export const OPTIONAL_STAGE_DECISION_PURPOSE: Record<
  OptionalFallbackDecisionStage,
  DecisionPurpose
> = {
  lintClassify: 'lint-classify',
  retrievalTriage: 'retrieval-triage',
  worldGrounding: 'world-grounding',
  visionTriage: 'vision-triage',
};

const FLAGSHIP_LOCKED_STAGE_SET = new Set<string>(FLAGSHIP_LOCKED_STAGES);
const OPTIONAL_FALLBACK_STAGE_SET = new Set<string>(OPTIONAL_FALLBACK_DECISION_STAGES);

export function isFlagshipLockedStage(stage: string): stage is FlagshipLockedStage {
  return FLAGSHIP_LOCKED_STAGE_SET.has(stage);
}

export const decisionStageRuleSchema = z.strictObject({
  enabled: z.boolean().default(true),
  model: modelRefSchema.optional(),
});
export type DecisionStageRule = z.infer<typeof decisionStageRuleSchema>;

export const decisionRoutingConfigSchema = z.strictObject({
  defaultModel: modelRefSchema.optional(),
  lintClassify: decisionStageRuleSchema.default({ enabled: true }),
  retrievalTriage: decisionStageRuleSchema.default({ enabled: true }),
  worldGrounding: decisionStageRuleSchema.default({ enabled: true }),
  visionTriage: decisionStageRuleSchema.default({ enabled: true }),
});
export type DecisionRoutingConfig = z.infer<typeof decisionRoutingConfigSchema>;

export const DEFAULT_DECISION_ROUTING_CONFIG: DecisionRoutingConfig =
  decisionRoutingConfigSchema.parse({});

export type DecisionRoutingKeyView = {
  id: string;
  decision?: unknown;
  models: readonly { id: string; enabled: boolean; capability: string }[];
};

function isQualifiedDecisionModelRef(
  ref: DecisionModelRef,
  keys: readonly DecisionRoutingKeyView[],
): boolean {
  const key = keys.find((item) => item.id === ref.keyId);
  if (!key?.decision) return false;
  const model = key.models.find((item) => item.id === ref.modelId && item.enabled);
  return Boolean(model && model.capability === 'decision');
}

/**
 * Resolve the effective small decision model for an optional acceleration stage.
 * Returns `undefined` (triggering 100% silent fallback in the caller) whenever:
 * - the stage is flagship-locked or unknown,
 * - routing or the stage toggle is disabled/unconfigured,
 * - neither stage-specific `model` nor `defaultModel` is configured, or
 * - `keys` is provided and the referenced decision model/connection is missing or disabled.
 */
export function resolveOptionalDecisionStageModel(
  routing: DecisionRoutingConfig | undefined,
  stage: OptionalFallbackDecisionStage | FlagshipLockedStage | (string & {}),
  keys?: readonly DecisionRoutingKeyView[],
): DecisionModelRef | undefined {
  if (!routing || isFlagshipLockedStage(stage) || !OPTIONAL_FALLBACK_STAGE_SET.has(stage)) {
    return undefined;
  }
  const rule = routing[stage as OptionalFallbackDecisionStage];
  if (!rule?.enabled) return undefined;
  const candidate = rule.model ?? routing.defaultModel;
  if (!candidate) return undefined;
  if (keys && !isQualifiedDecisionModelRef(candidate, keys)) {
    return undefined;
  }
  return { keyId: candidate.keyId, modelId: candidate.modelId };
}

/**
 * Validate explicit `ModelRef` bindings in `decisionRouting`.
 * Unconfigured `defaultModel` / `stage.model` NEVER produce issues so saving is never blocked
 * and optional stages silently fall back at runtime.
 */
export function decisionRoutingConfigIssues(
  routing: DecisionRoutingConfig | undefined,
  keys: readonly DecisionRoutingKeyView[],
): string[] {
  if (!routing) return [];
  const issues: string[] = [];
  const check = (ref: DecisionModelRef, role: string) => {
    const key = keys.find((item) => item.id === ref.keyId);
    const model = key?.models.find((item) => item.id === ref.modelId && item.enabled);
    if (!model || model.capability !== 'decision') {
      issues.push(`${role}: exact enabled decision model required`);
    }
    if (!key?.decision) {
      issues.push(`${role}: explicit decision backend required`);
    }
  };
  if (routing.defaultModel) {
    check(routing.defaultModel, 'defaultModel');
  }
  for (const stage of OPTIONAL_FALLBACK_DECISION_STAGES) {
    const ref = routing[stage]?.model;
    if (ref) check(ref, stage);
  }
  return issues;
}
