import {
  TAVERN_SMART_ADAPT_SCHEMA_VERSION,
  type TavernMatrixCell,
  type TavernPresetAsset,
  type TavernProjectBinding,
  type TavernRoleRoutingMatrix,
  type TavernRoutingMode,
} from '@closure/shared-contracts';
import { classifyBlockHeuristically, prescreenPromptBlock } from './heuristicClassifier';
import {
  MATRIX_COMPILER_RUBRIC_VERSION,
  applyMatrixUserOverrides,
  buildBaseMatrix,
  buildSkippedCells,
  computeMatrixCacheKey,
  resolveEffectivePromptEnabledMap,
} from './matrixGuardrails';
import { deriveRelaxedAuditDimensions } from './roleArchetypes';
import { annotatePresetSmartHeuristically } from './smartPromptHeuristics';

export interface CompileHeuristicBaselineOptions {
  readonly preset: TavernPresetAsset;
  readonly writingRulesSha256: string;
  readonly closurePromptVersion: string;
  readonly rubricVersion?: string;
}

/**
 * Synchronous 0-LLM millisecond baseline routing matrix compiler (zero `user_override` cells).
 */
export function compilePresetHeuristicBaselineMatrix(
  options: CompileHeuristicBaselineOptions,
): TavernRoleRoutingMatrix {
  const {
    preset,
    writingRulesSha256,
    closurePromptVersion,
    rubricVersion = MATRIX_COMPILER_RUBRIC_VERSION,
  } = options;
  const cacheKey = computeMatrixCacheKey({
    presetSha256: preset.sha256,
    writingRulesSha256,
    closurePromptVersion,
    rubricVersion,
  });
  const enabledMap = resolveEffectivePromptEnabledMap(preset);
  const rawCells: TavernMatrixCell[] = [];
  const monolithPromptIds: string[] = [];

  for (const entry of preset.prompts) {
    const enabled = enabledMap.has(entry.identifier)
      ? Boolean(enabledMap.get(entry.identifier))
      : entry.enabled !== false;
    const prescreen = prescreenPromptBlock(entry, enabled);
    if (prescreen.status === 'marker_anchor') continue;
    if (prescreen.status === 'skip_inactive' || prescreen.status === 'skip_meta') {
      rawCells.push(...buildSkippedCells(entry, prescreen));
      continue;
    }
    if (prescreen.isMonolithCandidate) monolithPromptIds.push(entry.identifier);
    const blockCells = classifyBlockHeuristically(entry, prescreen);
    if (blockCells.some((c) => c.category === 'mixed_monolith')) {
      monolithPromptIds.push(entry.identifier);
    }
    rawCells.push(...blockCells);
  }

  return buildBaseMatrix({
    cacheKey,
    preset,
    writingRulesSha256,
    closurePromptVersion,
    rubricVersion,
    compilerBackend: 'heuristic_fallback',
    rawCells,
    monolithPromptIds,
    smartAnnotations: annotatePresetSmartHeuristically(preset),
    smartAdaptSchemaVersion: TAVERN_SMART_ADAPT_SCHEMA_VERSION,
  });
}

/**
 * Resolves effective enabled state for every prompt entry in `preset`,
 * layering project-local `promptEnabledOverrides` over ST `prompt_order` defaults.
 */
export function resolveEffectivePromptEnabledSet(
  preset: Pick<TavernPresetAsset, 'prompts' | 'prompt_order'>,
  promptEnabledOverrides?: Readonly<Record<string, boolean>>,
): Map<string, boolean> {
  const base = resolveEffectivePromptEnabledMap(preset as TavernPresetAsset);
  const effective = new Map<string, boolean>();
  for (const entry of preset.prompts) {
    const defaultEnabled = base.has(entry.identifier)
      ? Boolean(base.get(entry.identifier))
      : entry.enabled !== false;
    const hasOverride =
      promptEnabledOverrides !== undefined &&
      Object.prototype.hasOwnProperty.call(promptEnabledOverrides, entry.identifier);
    effective.set(
      entry.identifier,
      hasOverride ? Boolean(promptEnabledOverrides[entry.identifier]) : defaultEnabled,
    );
  }
  return effective;
}

export interface ProjectMatrixForSovereigntyInput {
  readonly preset: TavernPresetAsset;
  readonly matrix: TavernRoleRoutingMatrix;
  readonly binding: Pick<
    TavernProjectBinding,
    'styleSovereignty' | 'matrixUserOverrides' | 'promptEnabledOverrides' | 'promptContentOverrides'
  >;
  readonly routingMode: TavernRoutingMode;
}

export interface ProjectedSovereigntyMatrixResult {
  readonly matrix: TavernRoleRoutingMatrix;
  readonly effectiveReplacedSlots: string[];
  readonly effectiveRelaxedAuditDimensions: string[];
}

/**
 * Single source of truth projecting a routing matrix for a project's live binding:
 * - Applies project `matrixUserOverrides`.
 * - Gap ② (`closure_sovereign` + `native_per_role`): skips non-user-overridden `prose_style_pacing`
 *   `replace` cells so tavern prose blocks don't fight Closure D1-D8, while preserving `collab_framing`
 *   and non-conflicting `character_plot_craft`.
 * - Gap ③ (`promptEnabledOverrides` + `closure_first` `promptContentOverrides`): excludes disabled
 *   prompts and `closure_first`-novelized prompts from `replacedSlots` and `relaxedAuditDimensions`.
 */
export function projectMatrixForSovereigntyAndOverrides(
  input: ProjectMatrixForSovereigntyInput,
): ProjectedSovereigntyMatrixResult {
  const { preset, matrix, binding, routingMode } = input;
  const withOverrides = applyMatrixUserOverrides(matrix, binding.matrixUserOverrides);
  const userOverrideKeys = new Set(
    (binding.matrixUserOverrides ?? []).map((ov) => `${ov.role}::${ov.promptId}`),
  );
  const enabledMap = resolveEffectivePromptEnabledSet(preset, binding.promptEnabledOverrides);
  const contentOverrides = binding.promptContentOverrides;
  const promptOverrides = binding.promptEnabledOverrides;
  const isClosureSovereignNative =
    binding.styleSovereignty === 'closure_sovereign' && routingMode === 'native_per_role';

  // Honor project-level `promptEnabledOverrides[id] === true` over cached `skip_inactive` cells.
  const reactivatedCellsByRolePrompt = new Map<string, TavernMatrixCell>();
  if (promptOverrides) {
    const promptById = new Map(preset.prompts.map((entry) => [entry.identifier, entry]));
    const reactivatedIds = new Set<string>();
    for (const cell of withOverrides.cells) {
      if (
        cell.action === 'skip' &&
        cell.source !== 'user_override' &&
        !userOverrideKeys.has(`${cell.role}::${cell.promptId}`) &&
        cell.reason.includes('disabled_in_prompt_order') &&
        Object.prototype.hasOwnProperty.call(promptOverrides, cell.promptId) &&
        promptOverrides[cell.promptId] === true
      ) {
        reactivatedIds.add(cell.promptId);
      }
    }
    for (const promptId of reactivatedIds) {
      const entry = promptById.get(promptId);
      if (!entry) continue;
      const prescreen = prescreenPromptBlock(entry, true);
      if (prescreen.status !== 'classify') continue;
      for (const liveCell of classifyBlockHeuristically(entry, prescreen)) {
        reactivatedCellsByRolePrompt.set(`${liveCell.role}::${liveCell.promptId}`, liveCell);
      }
    }
  }

  const projectedCells = withOverrides.cells.map((rawCell): TavernMatrixCell => {
    const cellKey = `${rawCell.role}::${rawCell.promptId}`;
    const isUserOverridden = rawCell.source === 'user_override' || userOverrideKeys.has(cellKey);
    const cell =
      !isUserOverridden && reactivatedCellsByRolePrompt.has(cellKey)
        ? reactivatedCellsByRolePrompt.get(cellKey)!
        : rawCell;
    const contentOverride =
      contentOverrides && Object.prototype.hasOwnProperty.call(contentOverrides, cell.promptId)
        ? contentOverrides[cell.promptId]
        : undefined;
    const isClosureFirstOverride = contentOverride?.mode === 'closure_first';

    if (
      isClosureSovereignNative &&
      cell.category === 'prose_style_pacing' &&
      cell.action === 'replace' &&
      !isUserOverridden
    ) {
      return {
        ...cell,
        action: 'skip',
        replacesSlots: [],
        reason: `${cell.reason}; sovereignty:closure_sovereign_prose_skip`,
      };
    }

    if (isClosureFirstOverride && cell.action === 'replace' && !isUserOverridden) {
      return {
        ...cell,
        action: 'overlay',
        replacesSlots: [],
        reason: `${cell.reason}; override:closure_first_yields_prose_slots`,
      };
    }

    return cell;
  });

  const effectiveReplacedSlotsSet = new Set<string>();
  if (binding.styleSovereignty === 'tavern_auto_yield') {
    for (const cell of projectedCells) {
      if (cell.role !== 'prose_writer' || cell.action !== 'replace') continue;
      if (enabledMap.get(cell.promptId) === false) continue;
      const cellContentOverride =
        contentOverrides && Object.prototype.hasOwnProperty.call(contentOverrides, cell.promptId)
          ? contentOverrides[cell.promptId]
          : undefined;
      if (cellContentOverride?.mode === 'closure_first') continue;
      for (const slot of cell.replacesSlots) effectiveReplacedSlotsSet.add(slot);
    }
  }

  const effectiveReplacedSlots = Array.from(effectiveReplacedSlotsSet);
  const effectiveRelaxedAuditDimensions =
    binding.styleSovereignty === 'tavern_auto_yield'
      ? deriveRelaxedAuditDimensions(effectiveReplacedSlots)
      : [];

  return {
    matrix: {
      ...withOverrides,
      cells: projectedCells,
      relaxedAuditDimensions: effectiveRelaxedAuditDimensions,
    },
    effectiveReplacedSlots,
    effectiveRelaxedAuditDimensions,
  };
}

export interface ResolveChapterChainSovereigntySlotsInput {
  readonly preset: TavernPresetAsset | null;
  readonly cachedMatrix: TavernRoleRoutingMatrix | null;
  readonly binding: Pick<
    TavernProjectBinding,
    | 'styleSovereignty'
    | 'routingMode'
    | 'matrixUserOverrides'
    | 'promptEnabledOverrides'
    | 'promptContentOverrides'
  >;
  readonly writingRulesSha256: string;
  readonly closurePromptVersion: string;
}

/**
 * Single source of truth for chapter-chain sovereignty resolution (Gaps ① + ③):
 * - No preset (e.g. `inlineCustomPrompt`-only): never mutes Closure's 13 slots.
 * - Pure jailbreak/collab preset with 0 prose replace cells: strictly trusts `replacedSlots = []`.
 * - Uncached preset: compiles a synchronous 0-LLM heuristic baseline matrix on the spot.
 * - Disabled prompts (`promptEnabledOverrides[id] === false`) and `closure_first` overrides are excluded.
 */
export function resolveChapterChainSovereigntySlots(
  input: ResolveChapterChainSovereigntySlotsInput,
): { readonly replacedSlots: string[]; readonly relaxedAuditDimensions: string[] } {
  const { preset, cachedMatrix, binding, writingRulesSha256, closurePromptVersion } = input;
  if (binding.styleSovereignty !== 'tavern_auto_yield' || !preset) {
    return { replacedSlots: [], relaxedAuditDimensions: [] };
  }

  const baseline =
    cachedMatrix && cachedMatrix.presetSha256 === preset.sha256
      ? cachedMatrix
      : compilePresetHeuristicBaselineMatrix({
          preset,
          writingRulesSha256,
          closurePromptVersion,
        });

  const projected = projectMatrixForSovereigntyAndOverrides({
    preset,
    matrix: baseline,
    binding,
    routingMode: binding.routingMode,
  });

  return {
    replacedSlots: projected.effectiveReplacedSlots,
    relaxedAuditDimensions: projected.effectiveRelaxedAuditDimensions,
  };
}
