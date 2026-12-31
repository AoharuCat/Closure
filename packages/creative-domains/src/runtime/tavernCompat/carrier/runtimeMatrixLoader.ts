import type { TavernPresetAsset, TavernRoleRoutingMatrix } from '@closure/shared-contracts';
import {
  MATRIX_COMPILER_RUBRIC_VERSION,
  compilePresetHeuristicBaselineMatrix,
  computeMatrixCacheKey,
  isMatrixNeedsSmartUpgrade,
} from '../compiler';
import type { TavernAssetStore } from '../store';
import { DEFAULT_CLOSURE_PROMPT_VERSION, readWritingRulesDigest, safeTry } from './carrierHelpers';
import { triggerBackgroundSmartCompile } from './closureContextAdapter';

/**
 * Loads the cached routing matrix for `preset`. If missing or still on legacy v1 /
 * `heuristic_fallback`, triggers a non-blocking background smart-compile upgrade and
 * synchronously returns the upgraded 0-LLM heuristic matrix to preserve low latency.
 */
export function resolveRuntimeMatrixOrScheduleUpgrade(params: {
  readonly preset: TavernPresetAsset;
  readonly assetStore: TavernAssetStore;
  readonly projectPath: string;
}): TavernRoleRoutingMatrix {
  const { preset, assetStore, projectPath } = params;
  const rules = readWritingRulesDigest(projectPath);
  const cacheKey = computeMatrixCacheKey({
    presetSha256: preset.sha256,
    writingRulesSha256: rules.sha256,
    closurePromptVersion: DEFAULT_CLOSURE_PROMPT_VERSION,
    rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
  });
  const cached =
    safeTry(
      () =>
        assetStore.getRoutingMatrix(cacheKey) ??
        assetStore.findLatestRoutingMatrixForPreset(preset.id),
    ) ?? null;
  if (isMatrixNeedsSmartUpgrade(cached, preset.sha256)) {
    triggerBackgroundSmartCompile({ presetId: preset.id, projectPath });
  }
  if (cached && cached.presetSha256 === preset.sha256) return cached;
  return compilePresetHeuristicBaselineMatrix({
    preset,
    writingRulesSha256: rules.sha256,
    closurePromptVersion: DEFAULT_CLOSURE_PROMPT_VERSION,
  });
}
