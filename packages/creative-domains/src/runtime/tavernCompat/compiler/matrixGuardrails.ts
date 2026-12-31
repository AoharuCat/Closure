import { createHash } from 'node:crypto';
import {
  TAVERN_ROLE_ARCHETYPES,
  TAVERN_SMART_ADAPT_SCHEMA_VERSION,
  type TavernBlockAction,
  type TavernMatrixCell,
  type TavernMatrixUserOverride,
  type TavernPresetAsset,
  type TavernPresetPromptEntry,
  type TavernPromptSmartAnnotation,
  type TavernRoleRoutingMatrix,
} from '@closure/shared-contracts';
import type { Stage0PrescreenResult } from './heuristicClassifier';
import {
  ROLE_ARCHETYPE_SPECS,
  deriveRelaxedAuditDimensions,
  filterNegotiableSlots,
  getRoleArchetypeSpec,
} from './roleArchetypes';

export const MATRIX_COMPILER_RUBRIC_VERSION = 'closure-tavern-matrix-v1';
export const MATRIX_COMPILER_ADAPTER_VERSION = 'closure-tavern-compiler-v1';
export const SCENE_CONDITION_TAGS = [
  'intimacy',
  'dark_conflict',
  'refusal_escalation',
  'rp_only',
] as const;
export type SceneConditionTag = (typeof SCENE_CONDITION_TAGS)[number];

/** Union of negotiable slots across all roles with `allowReplace === true` (writer + leader + planner + researcher). */
export const ALL_REPLACEABLE_NEGOTIABLE_SLOTS: readonly string[] = Object.freeze(
  Array.from(
    new Set(
      TAVERN_ROLE_ARCHETYPES.flatMap((r) =>
        ROLE_ARCHETYPE_SPECS[r].allowReplace ? ROLE_ARCHETYPE_SPECS[r].negotiableSlots : [],
      ),
    ),
  ),
);

export interface MatrixCacheKeyInput {
  readonly presetSha256: string;
  readonly writingRulesSha256: string;
  readonly closurePromptVersion: string;
  readonly rubricVersion?: string;
}

export function computeMatrixCacheKey(input: MatrixCacheKeyInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        input.presetSha256,
        input.writingRulesSha256,
        input.closurePromptVersion,
        input.rubricVersion ?? MATRIX_COMPILER_RUBRIC_VERSION,
      ]),
    )
    .digest('hex');
}

/** Resolve effective prompt enabled flags from SillyTavern `prompt_order` (100001 -> 100000 -> first non-empty). */
export function resolveEffectivePromptEnabledMap(preset: TavernPresetAsset): Map<string, boolean> {
  const map = new Map<string, boolean>();
  const groups = preset.prompt_order ?? [];
  const chosen =
    groups.find((g) => g.character_id === 100001 && g.order.length > 0) ??
    groups.find((g) => g.character_id === 100000 && g.order.length > 0) ??
    groups.find((g) => g.order.length > 0);
  if (chosen) {
    for (const item of chosen.order) map.set(item.identifier, item.enabled);
  }
  return map;
}

/**
 * Stage 2 deterministic guardrail arbitration (RFC v1.4 §5.1 & §5.2):
 * 1. `breaks_core` blocks can never `replace` (forced to `skip`).
 * 2. `writer_research` & `structured_extractor` have `allowReplace === false` (replace always rejected).
 * 3. `replacesSlots` is strictly clamped to the role's `negotiableSlots` whitelist.
 * 4. Non-writer high-conflict blocks default to `skip` unless explicitly overridden by the user.
 */
export function arbitrateMatrixCell(
  cell: TavernMatrixCell,
  userOverride?: TavernMatrixUserOverride,
): TavernMatrixCell {
  const spec = getRoleArchetypeSpec(cell.role);
  const reasons: string[] = cell.reason ? [cell.reason] : [];
  let action: TavernBlockAction = userOverride ? userOverride.action : cell.action;
  let replacesSlots: string[] = [...(userOverride?.replacesSlots ?? cell.replacesSlots)];
  let conditionTags: string[] = [...(userOverride?.conditionTags ?? cell.conditionTags)];
  const source: TavernMatrixCell['source'] = userOverride ? 'user_override' : cell.source;
  const conflictLevel = cell.conflictLevel;

  if (userOverride) {
    reasons.push(userOverride.note ? `user_override:${userOverride.note}` : 'user_override');
  }
  if (conflictLevel === 'breaks_core' && (action === 'replace' || !userOverride)) {
    action = 'skip';
    replacesSlots = [];
    conditionTags = [];
    reasons.push('guardrail:breaks_core_forced_skip');
  }
  if (!spec.allowReplace && action === 'replace') {
    action = 'skip';
    replacesSlots = [];
    reasons.push('guardrail:replace_forbidden_for_role');
  }
  if (
    cell.role !== 'prose_writer' &&
    conflictLevel === 'high' &&
    !userOverride &&
    action !== 'skip'
  ) {
    action = 'skip';
    replacesSlots = [];
    conditionTags = [];
    reasons.push('guardrail:non_writer_high_conflict_skip');
  }

  if (action === 'replace') {
    const clamped = filterNegotiableSlots(cell.role, replacesSlots);
    if (clamped.length !== replacesSlots.length) {
      reasons.push('guardrail:clamped_unwhitelisted_slots');
    }
    replacesSlots = clamped;
    if (replacesSlots.length === 0) {
      action =
        cell.role === 'prose_writer' && (conflictLevel === 'none' || conflictLevel === 'low')
          ? 'overlay'
          : 'skip';
      reasons.push(`guardrail:empty_replace_slots_downgraded_to_${action}`);
    }
  } else {
    replacesSlots = [];
  }

  if (action === 'add_conditional') {
    conditionTags = Array.from(new Set(conditionTags.map((t) => t.trim()).filter(Boolean)));
    if (conditionTags.length === 0) {
      action = conflictLevel === 'none' || conflictLevel === 'low' ? 'overlay' : 'skip';
      reasons.push('guardrail:empty_condition_tags_downgraded');
    }
  } else {
    conditionTags = [];
  }

  return {
    role: cell.role,
    promptId: cell.promptId,
    category: cell.category,
    action,
    conflictLevel,
    replacesSlots,
    conditionTags,
    source,
    reason: reasons.join('; '),
    ...(cell.promptContentHash ? { promptContentHash: cell.promptContentHash } : {}),
  };
}

/** Pure in-memory overlay applying project-specific `matrixUserOverrides` onto a clean baseline matrix. */
export function applyMatrixUserOverrides(
  baseMatrix: TavernRoleRoutingMatrix,
  matrixUserOverrides?: readonly TavernMatrixUserOverride[],
): TavernRoleRoutingMatrix {
  if (!matrixUserOverrides || matrixUserOverrides.length === 0) return baseMatrix;
  const overrideLookup = new Map<string, TavernMatrixUserOverride>();
  for (const ov of matrixUserOverrides) overrideLookup.set(`${ov.role}::${ov.promptId}`, ov);
  const cells = baseMatrix.cells.map((cell) =>
    arbitrateMatrixCell(cell, overrideLookup.get(`${cell.role}::${cell.promptId}`)),
  );
  const proseReplacedSlots = cells
    .filter((c) => c.role === 'prose_writer' && c.action === 'replace')
    .flatMap((c) => c.replacesSlots);
  return {
    ...baseMatrix,
    cells,
    relaxedAuditDimensions: deriveRelaxedAuditDimensions(proseReplacedSlots),
  };
}

export function buildSkippedCells(
  entry: TavernPresetPromptEntry,
  prescreen: Stage0PrescreenResult,
): TavernMatrixCell[] {
  return TAVERN_ROLE_ARCHETYPES.map((role) => ({
    role,
    promptId: entry.identifier,
    category: 'doc_or_slot_meta',
    action: 'skip',
    conflictLevel: 'none',
    replacesSlots: [],
    conditionTags: [],
    source: 'heuristic',
    reason: `stage0:${prescreen.reason}`,
    promptContentHash: prescreen.contentHash,
  }));
}

export function buildStNativeSlotCells(
  entry: TavernPresetPromptEntry,
  prescreen: Stage0PrescreenResult,
  orderEnabled: boolean,
): TavernMatrixCell[] {
  if (!orderEnabled) return buildSkippedCells(entry, prescreen);
  return TAVERN_ROLE_ARCHETYPES.map((role) =>
    arbitrateMatrixCell({
      role,
      promptId: entry.identifier,
      category: 'collab_framing',
      action: role === 'prose_writer' ? 'overlay' : 'skip',
      conflictLevel: 'none',
      replacesSlots: [],
      conditionTags: [],
      source: 'heuristic',
      reason: 'st_native:system_slot_overlay',
      promptContentHash: prescreen.contentHash,
    }),
  );
}

export function isMatrixNeedsSmartUpgrade(
  matrix: TavernRoleRoutingMatrix | null | undefined,
  presetSha256: string,
): boolean {
  if (!matrix) return true;
  if (matrix.presetSha256 !== presetSha256) return true;
  if (matrix.compilerBackend === 'heuristic_fallback') return true;
  if ((matrix.smartAdaptSchemaVersion ?? 0) < TAVERN_SMART_ADAPT_SCHEMA_VERSION) return true;
  if (matrix.compileStatus === 'decision_partial' && (matrix.fallbackEntryCount ?? 0) === 0) {
    return true;
  }
  return !matrix.smartAnnotations;
}

export function buildBaseMatrix(params: {
  cacheKey: string;
  preset: TavernPresetAsset;
  writingRulesSha256: string;
  closurePromptVersion: string;
  rubricVersion: string;
  compilerBackend: 'decision_model' | 'heuristic_fallback';
  decisionBackendName?: string;
  rawCells: readonly TavernMatrixCell[];
  monolithPromptIds: readonly string[];
  smartAnnotations?: Record<string, TavernPromptSmartAnnotation>;
  smartAdaptSchemaVersion?: number;
  decisionEntryCount?: number;
  fallbackEntryCount?: number;
  compileStatus?: 'decision_full' | 'decision_partial' | 'heuristic_only';
  lastCompileErrorCode?: string;
}): TavernRoleRoutingMatrix {
  const arbitratedCells = params.rawCells.map((cell) => arbitrateMatrixCell(cell));
  const enabledMap = resolveEffectivePromptEnabledMap(params.preset);
  const proseReplacedSlots = arbitratedCells
    .filter((c) => {
      if (c.role !== 'prose_writer' || c.action !== 'replace') return false;
      return enabledMap.has(c.promptId) ? Boolean(enabledMap.get(c.promptId)) : true;
    })
    .flatMap((c) => c.replacesSlots);
  return {
    cacheKey: params.cacheKey,
    presetId: params.preset.id,
    presetSha256: params.preset.sha256,
    writingRulesSha256: params.writingRulesSha256,
    closurePromptVersion: params.closurePromptVersion,
    rubricVersion: params.rubricVersion,
    compilerBackend: params.compilerBackend,
    ...(params.decisionBackendName ? { decisionBackendName: params.decisionBackendName } : {}),
    compiledAt: new Date().toISOString(),
    cells: arbitratedCells,
    relaxedAuditDimensions: deriveRelaxedAuditDimensions(proseReplacedSlots),
    monolithPromptIds: Array.from(new Set(params.monolithPromptIds)),
    ...(params.smartAnnotations ? { smartAnnotations: params.smartAnnotations } : {}),
    ...(params.smartAdaptSchemaVersion !== undefined
      ? { smartAdaptSchemaVersion: params.smartAdaptSchemaVersion }
      : {}),
    ...(params.decisionEntryCount !== undefined
      ? { decisionEntryCount: params.decisionEntryCount }
      : {}),
    ...(params.fallbackEntryCount !== undefined
      ? { fallbackEntryCount: params.fallbackEntryCount }
      : {}),
    ...(params.compileStatus ? { compileStatus: params.compileStatus } : {}),
    ...(params.lastCompileErrorCode ? { lastCompileErrorCode: params.lastCompileErrorCode } : {}),
  };
}
