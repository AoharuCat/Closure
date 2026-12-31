import {
  createDefaultTavernTrackConfig,
  isAnyTavernTrackEnabled,
  patchTavernBindingForTrack,
  resolveTavernTrackConfig,
  type TavernProjectBinding,
  type TavernSaveBindingRequest,
  type TavernSaveBindingResult,
} from '@closure/shared-contracts';
import {
  MATRIX_COMPILER_RUBRIC_VERSION,
  compilePresetHeuristicBaselineMatrix,
  computeMatrixCacheKey,
} from '../compiler';
import type { TavernDomainAllowlistGuard } from '../sandbox';
import type { TavernAssetStore } from './assetStore';
import type { TavernSmartCompileScheduler } from './smartCompileScheduler';
import { readGlobalTavernBinding, writeGlobalTavernBinding } from './globalBindingStore';
import {
  deleteProjectTavernBinding,
  writeProjectTavernBinding,
  type WriteProjectTavernBindingOptions,
} from './projectBindingStore';
import {
  type TavernSandboxController,
  errMsg,
  readWritingRulesDigest,
  safeCall,
} from './runtimeSupport';
import { deriveSafeTavernProjectId } from './storageGuards';

export interface ExecuteTavernSaveBindingDeps {
  readonly store: TavernAssetStore;
  readonly allowlistGuard: TavernDomainAllowlistGuard;
  readonly getSandboxController: () => TavernSandboxController | null;
  readonly withLock?: WriteProjectTavernBindingOptions['withLock'];
  readonly closurePromptVersion?: string;
  readonly smartScheduler?: TavernSmartCompileScheduler;
  readonly allowAdult: boolean;
  readonly ratingTrack?: string;
}

export async function executeTavernSaveBinding(
  deps: ExecuteTavernSaveBindingDeps,
  req: TavernSaveBindingRequest,
): Promise<TavernSaveBindingResult> {
  const { store, allowlistGuard, getSandboxController } = deps;
  const scope: 'global' | 'project' = req.scope === 'global' ? 'global' : 'project';
  const trimmedProjectPath = req.projectPath?.trim() ?? '';
  if (scope !== 'global' && !trimmedProjectPath) {
    return {
      ok: false,
      code: 'INVALID_BINDING',
      error: 'projectPath is required when saving project tavern binding.',
    };
  }
  if (scope === 'project' && req.resetToGlobal === true) {
    try {
      await deleteProjectTavernBinding(
        trimmedProjectPath,
        deps.withLock ? { withLock: deps.withLock } : undefined,
      );
      const globalBinding = readGlobalTavernBinding();
      const activeTrackEnabled = resolveTavernTrackConfig(
        globalBinding,
        deps.allowAdult ? 'r18' : 'all_ages',
      ).enabled;
      if (!activeTrackEnabled) {
        const projectId = deriveSafeTavernProjectId(trimmedProjectPath);
        await Promise.resolve(getSandboxController()?.destroyProject(projectId)).catch(
          () => undefined,
        );
        allowlistGuard.cancelPendingForProject(projectId);
      }
      const projectPermitsR18 = deps.allowAdult || deps.ratingTrack === 'dual_track_public';
      const sanitizedBinding = projectPermitsR18
        ? globalBinding
        : patchTavernBindingForTrack(globalBinding, 'r18', createDefaultTavernTrackConfig());
      return {
        ok: true,
        binding: sanitizedBinding,
        scope: 'project',
        hasProjectOverride: false,
      };
    } catch (err) {
      return { ok: false, code: 'IO_ERROR', error: errMsg(err) };
    }
  }
  if (!req.binding) {
    return {
      ok: false,
      code: 'INVALID_BINDING',
      error: 'binding payload is required.',
    };
  }
  const allAgesCfg = resolveTavernTrackConfig(req.binding, 'all_ages');
  const r18Cfg = resolveTavernTrackConfig(req.binding, 'r18');
  if ((allAgesCfg.enabled || r18Cfg.enabled) && !store.isModuleUnlocked()) {
    return {
      ok: false,
      code: 'DISCLAIMER_REQUIRED',
      error: 'Module unlock disclaimer must be accepted before enabling tavern-compat.',
    };
  }
  const projectPermitsR18 = deps.allowAdult || deps.ratingTrack === 'dual_track_public';
  if (scope === 'project' && r18Cfg.enabled && !projectPermitsR18) {
    return {
      ok: false,
      code: 'INVALID_BINDING',
      error: 'R18 tavern-compat track cannot be enabled on an all-ages project.',
    };
  }
  const allEnabledScriptIds = [
    ...new Set([...allAgesCfg.enabledScriptIds, ...r18Cfg.enabledScriptIds]),
  ];
  for (const scriptId of allEnabledScriptIds) {
    const script = safeCall(() => store.getScript(scriptId));
    if (!script) {
      return {
        ok: false,
        code: 'INVALID_BINDING',
        error: `Enabled script "${scriptId}" does not exist.`,
      };
    }
    if (!store.hasScriptDisclaimer({ scriptId: script.id, sha256: script.sha256 })) {
      return {
        ok: false,
        code: 'DISCLAIMER_REQUIRED',
        error: `Script "${script.name}" requires sha256 disclaimer confirmation.`,
      };
    }
  }
  try {
    const bindingToSave: TavernProjectBinding =
      req.binding.tracks !== undefined
        ? {
            ...req.binding,
            enabledTracks: { allAges: allAgesCfg.enabled, r18: r18Cfg.enabled },
          }
        : req.binding;
    const saved =
      scope === 'global'
        ? await writeGlobalTavernBinding(bindingToSave)
        : await writeProjectTavernBinding(
            trimmedProjectPath,
            bindingToSave,
            deps.withLock ? { withLock: deps.withLock } : undefined,
          );
    if (scope === 'project' && !isAnyTavernTrackEnabled(saved)) {
      const projectId = deriveSafeTavernProjectId(trimmedProjectPath);
      await Promise.resolve(getSandboxController()?.destroyProject(projectId)).catch(
        () => undefined,
      );
      allowlistGuard.cancelPendingForProject(projectId);
    }
    const boundPresetIds = [
      ...new Set(
        [
          allAgesCfg.activePresetId,
          r18Cfg.activePresetId,
          ...allAgesCfg.modelOverrides.map((rule) => rule.presetId),
          ...r18Cfg.modelOverrides.map((rule) => rule.presetId),
        ].filter((id): id is string => Boolean(id)),
      ),
    ];
    for (const presetId of boundPresetIds) {
      safeCall(() => {
        const preset = store.getPreset(presetId);
        if (!preset) return;
        const closurePromptVersion = deps.closurePromptVersion ?? 'closure-prompts-v1';
        const rules = readWritingRulesDigest(scope === 'global' ? undefined : trimmedProjectPath);
        const cacheKey = computeMatrixCacheKey({
          presetSha256: preset.sha256,
          writingRulesSha256: rules.sha256,
          closurePromptVersion,
          rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
        });
        const existing =
          store.getRoutingMatrix(cacheKey) ?? store.findLatestRoutingMatrixForPreset(preset.id);
        if (existing && existing.presetSha256 === preset.sha256) return;
        const baseline = compilePresetHeuristicBaselineMatrix({
          preset,
          writingRulesSha256: rules.sha256,
          closurePromptVersion,
          rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
        });
        store.saveRoutingMatrix(baseline);
      });
      deps.smartScheduler?.schedule({
        presetId,
        projectPath: scope === 'global' ? undefined : trimmedProjectPath,
      });
    }
    return {
      ok: true,
      binding: saved,
      scope,
      hasProjectOverride: scope === 'project',
    };
  } catch (err) {
    return { ok: false, code: 'IO_ERROR', error: errMsg(err) };
  }
}
