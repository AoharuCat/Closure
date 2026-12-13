import { randomUUID } from 'node:crypto';
import {
  isAnyTavernTrackEnabled,
  resolveTavernBindingForTrack,
  resolveTavernTrackConfig,
  type EnhancedPolicyTrack,
  type TavernCompatPushEvent,
  type TavernCompileMatrixRequest,
  type TavernCompileMatrixResult,
  type TavernProjectBinding,
  type TavernQueryRequest,
  type TavernQueryResult,
  type TavernResolveAllowlistRequest,
  type TavernResolveAllowlistResult,
  type TavernSaveBindingRequest,
  type TavernSaveBindingResult,
} from '@closure/shared-contracts';
import { resolveProjectEffectiveRatingTrack } from '../../../ipc/showcaseExecutionPolicy';
import {
  MATRIX_COMPILER_RUBRIC_VERSION,
  compilePresetHeuristicBaselineMatrix,
  compileRoleRoutingMatrix,
  computeMatrixCacheKey,
  type TavernDecisionRunner,
} from '../compiler';
import {
  TavernAllowlistError,
  type TavernDomainAllowlistGuard,
  assertPublicHostnameLexical,
  normalizeAllowlistHostname,
} from '../sandbox';
import type { TavernAssetStore } from './assetStore';
import type { TavernDiagnosticRingBuffer } from './diagnosticRingBuffer';
import {
  cloneDefaultTavernBinding,
  readProjectTavernBinding,
  writeProjectTavernBinding,
  type WriteProjectTavernBindingOptions,
} from './projectBindingStore';
import {
  type TavernSandboxController,
  collectDeclaredScriptButtons,
  errMsg,
  overlayMatrixUserOverrides,
  readWritingRulesDigest,
  safeCall,
} from './runtimeSupport';
import { deriveSafeTavernProjectId } from './storageGuards';

export { executeTavernSandboxPanel, executeTavernTriggerButton } from './ipcSandboxActions';

const SAFE_HOSTNAME_CHARS_RE = /^[A-Za-z0-9.\-:\[\]]+$/;

function resolveBindingForQueryTrack(
  projectPath: string,
  rawBinding: TavernProjectBinding,
  preferredPresetId?: string,
): TavernProjectBinding {
  if (preferredPresetId && rawBinding.tracks) {
    const r18Cfg = resolveTavernTrackConfig(rawBinding, 'r18');
    const allAgesCfg = resolveTavernTrackConfig(rawBinding, 'all_ages');
    if (
      r18Cfg.activePresetId === preferredPresetId &&
      allAgesCfg.activePresetId !== preferredPresetId
    ) {
      return resolveTavernBindingForTrack(rawBinding, 'r18');
    }
    if (
      allAgesCfg.activePresetId === preferredPresetId &&
      r18Cfg.activePresetId !== preferredPresetId
    ) {
      return resolveTavernBindingForTrack(rawBinding, 'all_ages');
    }
  }
  const allowAdult =
    safeCall(() => resolveProjectEffectiveRatingTrack(projectPath).allowAdult) ?? false;
  const policyTrack: EnhancedPolicyTrack = allowAdult ? 'r18' : 'all_ages';
  return resolveTavernBindingForTrack(rawBinding, policyTrack);
}

export function executeTavernQuery(
  deps: {
    readonly store: TavernAssetStore;
    readonly diagnostics: TavernDiagnosticRingBuffer;
    readonly closurePromptVersion: string;
    readonly getSandboxController: () => TavernSandboxController | null;
    readonly getDecisionRunner?: () => TavernDecisionRunner | undefined;
    readonly isShowcaseSandbox: boolean;
  },
  req: TavernQueryRequest,
): TavernQueryResult {
  const { store, diagnostics, closurePromptVersion, getSandboxController, isShowcaseSandbox } =
    deps;
  const resolvePid = (projectPath: string): string => deriveSafeTavernProjectId(projectPath);

  switch (req.kind) {
    case 'overview':
      return {
        kind: 'overview',
        moduleUnlocked: store.isModuleUnlocked(),
        presets: store.listPresets(),
        scripts: store.listScripts(),
        regexSets: store.listRegexSets(),
        binding: req.projectPath
          ? isShowcaseSandbox
            ? cloneDefaultTavernBinding()
            : readProjectTavernBinding(req.projectPath)
          : null,
        decisionModelAvailable: Boolean(safeCall(() => deps.getDecisionRunner?.())),
      };
    case 'preset_detail':
      return { kind: 'preset_detail', preset: safeCall(() => store.getPreset(req.presetId)) };
    case 'script_detail':
      return { kind: 'script_detail', script: safeCall(() => store.getScript(req.scriptId)) };
    case 'regex_detail':
      return { kind: 'regex_detail', regexSet: safeCall(() => store.getRegexSet(req.regexSetId)) };
    case 'project_binding':
      return {
        kind: 'project_binding',
        binding: isShowcaseSandbox
          ? cloneDefaultTavernBinding()
          : readProjectTavernBinding(req.projectPath),
      };
    case 'routing_matrix': {
      if (isShowcaseSandbox) return { kind: 'routing_matrix', matrix: null };
      const preset = safeCall(() => store.getPreset(req.presetId));
      if (!preset) return { kind: 'routing_matrix', matrix: null };
      const rules = readWritingRulesDigest(req.projectPath);
      const cacheKey = computeMatrixCacheKey({
        presetSha256: preset.sha256,
        writingRulesSha256: rules.sha256,
        closurePromptVersion,
        rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
      });
      const exact = store.getRoutingMatrix(cacheKey);
      const latest = exact ?? store.findLatestRoutingMatrixForPreset(preset.id);
      const baseline = latest && latest.presetSha256 === preset.sha256 ? latest : null;
      if (!baseline) return { kind: 'routing_matrix', matrix: null };
      const projected = resolveBindingForQueryTrack(
        req.projectPath,
        readProjectTavernBinding(req.projectPath),
        preset.id,
      );
      return {
        kind: 'routing_matrix',
        matrix: overlayMatrixUserOverrides(baseline, projected.matrixUserOverrides),
      };
    }
    case 'diagnostics':
      return {
        kind: 'diagnostics',
        entries: isShowcaseSandbox
          ? []
          : diagnostics.list(req.projectPath ? resolvePid(req.projectPath) : undefined, req.limit),
      };
    case 'allowlist':
      return {
        kind: 'allowlist',
        entries: isShowcaseSandbox
          ? []
          : store.listDomainAllowlist(req.projectPath ? resolvePid(req.projectPath) : undefined),
      };
    case 'disclaimers':
      return { kind: 'disclaimers', receipts: store.listDisclaimers() };
    case 'script_buttons': {
      if (isShowcaseSandbox) return { kind: 'script_buttons', groups: [] };
      const runtimeGroups = getSandboxController()?.listActiveButtons?.(
        resolvePid(req.projectPath),
      );
      return {
        kind: 'script_buttons',
        groups:
          runtimeGroups && runtimeGroups.length > 0
            ? runtimeGroups
            : collectDeclaredScriptButtons(
                store,
                resolveBindingForQueryTrack(
                  req.projectPath,
                  readProjectTavernBinding(req.projectPath),
                ),
              ),
      };
    }
  }
}

export function executeTavernResolveAllowlist(
  deps: {
    readonly store: TavernAssetStore;
    readonly allowlistGuard: TavernDomainAllowlistGuard;
  },
  req: TavernResolveAllowlistRequest,
): TavernResolveAllowlistResult {
  const { store, allowlistGuard } = deps;
  const resolvePid = (projectPath: string): string => deriveSafeTavernProjectId(projectPath);

  if (req.action === 'resolve_pending') {
    const rawHost = req.hostname.trim();
    if (!rawHost || !SAFE_HOSTNAME_CHARS_RE.test(rawHost) || rawHost.includes('://')) {
      return { ok: false, code: 'INVALID_HOSTNAME', error: `Invalid hostname "${req.hostname}".` };
    }
    let normalizedHost: string;
    try {
      normalizedHost = assertPublicHostnameLexical(`https://${rawHost}`).hostname;
    } catch (err) {
      return {
        ok: false,
        code:
          err instanceof TavernAllowlistError && err.code === 'ssrf-private-blocked'
            ? 'SSRF_BLOCKED'
            : 'INVALID_HOSTNAME',
        error: errMsg(err),
      };
    }

    const projectId = resolvePid(req.projectPath);
    const scope: 'project' | 'global' = req.scope === 'global' ? 'global' : 'project';
    const ruleProjectId = scope === 'global' ? '*' : projectId;
    const pending = allowlistGuard
      .listPendingRequests()
      .find((item) => item.requestId === req.requestId);
    if (pending) {
      if (
        pending.projectId !== projectId ||
        pending.scriptId !== req.scriptId ||
        normalizeAllowlistHostname(pending.hostname) !== normalizedHost
      ) {
        return {
          ok: false,
          code: 'NOT_FOUND',
          error: 'Pending allowlist request does not match (projectId, scriptId, hostname).',
        };
      }
      allowlistGuard.resolvePendingApproval(req.requestId, req.decision, scope);
    } else if (req.decision === 'allow_once') {
      return {
        ok: false,
        code: 'NOT_FOUND',
        error: `Pending allowlist request "${req.requestId}" not found.`,
      };
    }

    if (req.decision === 'allow_permanent' || req.decision === 'deny_permanent') {
      const rule = pending
        ? allowlistGuard.lookupRule(ruleProjectId, req.scriptId, normalizedHost)
        : allowlistGuard.setRule(ruleProjectId, req.scriptId, normalizedHost, req.decision);
      const nowIso = new Date().toISOString();
      store.upsertDomainAllowlistEntry(
        rule ?? {
          id: `al_${randomUUID()}`,
          projectId: ruleProjectId,
          scriptId: req.scriptId,
          hostname: normalizeAllowlistHostname(normalizedHost),
          decision: req.decision,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      );
    }
    return { ok: true, entries: store.listDomainAllowlist(projectId) };
  }

  const guardRemoved = allowlistGuard.revokeRuleById(req.entryId);
  const storeResult = store.revokeDomainAllowlistEntry(req.entryId);
  if (!guardRemoved && !storeResult.removed) {
    return { ok: false, code: 'NOT_FOUND', error: `Allowlist entry "${req.entryId}" not found.` };
  }
  return {
    ok: true,
    entries: store.listDomainAllowlist(req.projectPath ? resolvePid(req.projectPath) : undefined),
  };
}

export async function executeTavernSaveBinding(
  deps: {
    readonly store: TavernAssetStore;
    readonly allowlistGuard: TavernDomainAllowlistGuard;
    readonly getSandboxController: () => TavernSandboxController | null;
    readonly withLock?: WriteProjectTavernBindingOptions['withLock'];
    readonly closurePromptVersion?: string;
    readonly allowAdult: boolean;
    readonly ratingTrack?: string;
  },
  req: TavernSaveBindingRequest,
): Promise<TavernSaveBindingResult> {
  const { store, allowlistGuard, getSandboxController } = deps;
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
  if (r18Cfg.enabled && !projectPermitsR18) {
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
    const saved = await writeProjectTavernBinding(
      req.projectPath,
      bindingToSave,
      deps.withLock ? { withLock: deps.withLock } : undefined,
    );
    if (!isAnyTavernTrackEnabled(saved)) {
      const projectId = deriveSafeTavernProjectId(req.projectPath);
      await Promise.resolve(getSandboxController()?.destroyProject(projectId)).catch(
        () => undefined,
      );
      allowlistGuard.cancelPendingForProject(projectId);
    }
    // Auto-cache a millisecond 0-LLM heuristic baseline matrix for each bound track preset.
    const boundPresetIds = [
      ...new Set(
        [allAgesCfg.activePresetId, r18Cfg.activePresetId].filter((id): id is string =>
          Boolean(id),
        ),
      ),
    ];
    for (const presetId of boundPresetIds) {
      safeCall(() => {
        const preset = store.getPreset(presetId);
        if (!preset) return;
        const closurePromptVersion = deps.closurePromptVersion ?? 'closure-prompts-v1';
        const rules = readWritingRulesDigest(req.projectPath);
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
    }
    return { ok: true, binding: saved };
  } catch (err) {
    return { ok: false, code: 'IO_ERROR', error: errMsg(err) };
  }
}

export async function executeTavernCompileMatrix(
  deps: {
    readonly store: TavernAssetStore;
    readonly diagnostics: TavernDiagnosticRingBuffer;
    readonly closurePromptVersion: string;
    readonly getDecisionRunner?: () => TavernDecisionRunner | undefined;
    readonly pushEvent: (event: TavernCompatPushEvent) => void;
  },
  req: TavernCompileMatrixRequest,
): Promise<TavernCompileMatrixResult> {
  const { store, diagnostics, closurePromptVersion, pushEvent } = deps;
  const preset = safeCall(() => store.getPreset(req.presetId));
  if (!preset) {
    return { ok: false, code: 'PRESET_NOT_FOUND', error: `Preset "${req.presetId}" not found.` };
  }
  try {
    const rules = readWritingRulesDigest(req.projectPath);
    const binding = resolveBindingForQueryTrack(
      req.projectPath,
      readProjectTavernBinding(req.projectPath),
      preset.id,
    );
    const cacheKey = computeMatrixCacheKey({
      presetSha256: preset.sha256,
      writingRulesSha256: rules.sha256,
      closurePromptVersion,
      rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
    });
    const previousMatrix =
      store.getRoutingMatrix(cacheKey) ?? store.findLatestRoutingMatrixForPreset(preset.id);
    const output = await compileRoleRoutingMatrix({
      preset,
      writingRulesSha256: rules.sha256,
      writingRulesSummary: rules.summary,
      closurePromptVersion,
      rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
      decisionRunner: req.preferHeuristicOnly ? undefined : deps.getDecisionRunner?.(),
      preferHeuristicOnly: req.preferHeuristicOnly,
      previousMatrix,
      forceRecompile: req.forceRecompile,
      matrixUserOverrides: [],
      onProgress: (p) => pushEvent(p),
    });
    const baseline = store.saveRoutingMatrix(output.matrix);
    const matrix = overlayMatrixUserOverrides(baseline, binding.matrixUserOverrides);
    const entry = diagnostics.push({
      id: `diag_${randomUUID()}`,
      timestamp: new Date().toISOString(),
      projectId: deriveSafeTavernProjectId(req.projectPath),
      level: 'info',
      stage: 'matrix_compile',
      message: `Compiled routing matrix (${matrix.compilerBackend}, cached=${String(output.cached)}, recompiled=${output.recompiledCount})`,
      l1ActivePromptCount: output.prescreenSummary.classified,
      relaxedAuditDimensions: matrix.relaxedAuditDimensions,
    });
    pushEvent({ type: 'diagnostic', entry });
    return { ok: true, matrix, cached: output.cached, recompiledCount: output.recompiledCount };
  } catch (err) {
    return { ok: false, code: 'COMPILE_FAILED', error: errMsg(err) };
  }
}
