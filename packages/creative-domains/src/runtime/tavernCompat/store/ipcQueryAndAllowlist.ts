import { randomUUID } from 'node:crypto';
import {
  createDefaultTavernTrackConfig,
  patchTavernBindingForTrack,
  resolveEffectiveTavernTrackConfig,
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
} from '@closure/shared-contracts';
import { resolveProjectEffectiveRatingTrack } from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  MATRIX_COMPILER_RUBRIC_VERSION,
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
import { readEffectiveTavernBindingForTrack, readGlobalTavernBinding } from './globalBindingStore';
import { cloneDefaultTavernBinding, readProjectTavernBindingIfExists } from './projectBindingStore';
import {
  type TavernSandboxController,
  collectDeclaredScriptButtons,
  errMsg,
  overlayMatrixUserOverrides,
  readWritingRulesDigest,
  safeCall,
} from './runtimeSupport';
import { deriveSafeTavernProjectId } from './storageGuards';
import { executeDryRunPreset } from './smartAdaptHandlers';
import type { TavernSmartCompileScheduler } from './smartCompileScheduler';

export { executeTavernSaveBinding, type ExecuteTavernSaveBindingDeps } from './ipcSaveBinding';
export { executeTavernSandboxPanel, executeTavernTriggerButton } from './ipcSandboxActions';

const SAFE_HOSTNAME_CHARS_RE = /^[A-Za-z0-9.\-:\[\]]+$/;

function resolveBindingForQueryTrack(
  projectPath: string | undefined,
  preferredPresetId?: string,
): TavernProjectBinding {
  const trimmedPath =
    typeof projectPath === 'string' && projectPath.trim() ? projectPath.trim() : undefined;
  const globalBinding = readGlobalTavernBinding();
  const projectBinding = trimmedPath ? readProjectTavernBindingIfExists(trimmedPath) : null;
  const candidate = projectBinding ?? globalBinding;

  if (preferredPresetId && candidate.tracks) {
    const r18Cfg = resolveTavernTrackConfig(candidate, 'r18');
    const allAgesCfg = resolveTavernTrackConfig(candidate, 'all_ages');
    const r18Matches =
      r18Cfg.activePresetId === preferredPresetId ||
      r18Cfg.modelOverrides.some((r) => r.presetId === preferredPresetId);
    const allAgesMatches =
      allAgesCfg.activePresetId === preferredPresetId ||
      allAgesCfg.modelOverrides.some((r) => r.presetId === preferredPresetId);
    if (r18Matches && !allAgesMatches) {
      return resolveEffectiveTavernTrackConfig({
        globalBinding,
        projectBinding,
        policyTrack: 'r18',
        scene: 'leader_chat',
      }).effectiveBinding;
    }
    if (allAgesMatches && !r18Matches) {
      return resolveEffectiveTavernTrackConfig({
        globalBinding,
        projectBinding,
        policyTrack: 'all_ages',
        scene: 'leader_chat',
      }).effectiveBinding;
    }
  }
  const allowAdult = trimmedPath
    ? (safeCall(() => resolveProjectEffectiveRatingTrack(trimmedPath).allowAdult) ?? false)
    : false;
  const policyTrack: EnhancedPolicyTrack = allowAdult ? 'r18' : 'all_ages';
  return resolveEffectiveTavernTrackConfig({
    globalBinding,
    projectBinding,
    policyTrack,
    scene: 'leader_chat',
  }).effectiveBinding;
}

function sanitizeFallbackBindingForProject(
  projectPath: string,
  binding: TavernProjectBinding,
): TavernProjectBinding {
  const trackDecision = safeCall(() => resolveProjectEffectiveRatingTrack(projectPath));
  const permitsR18 = Boolean(
    trackDecision && (trackDecision.allowAdult || trackDecision.track === 'dual_track_public'),
  );
  if (permitsR18) return binding;
  return patchTavernBindingForTrack(binding, 'r18', createDefaultTavernTrackConfig());
}

export function executeTavernQuery(
  deps: {
    readonly store: TavernAssetStore;
    readonly diagnostics: TavernDiagnosticRingBuffer;
    readonly closurePromptVersion: string;
    readonly getSandboxController: () => TavernSandboxController | null;
    readonly getDecisionRunner?: () => TavernDecisionRunner | undefined;
    readonly smartScheduler?: TavernSmartCompileScheduler;
    readonly isShowcaseSandbox: boolean;
  },
  req: TavernQueryRequest,
): TavernQueryResult {
  const { store, diagnostics, closurePromptVersion, getSandboxController, isShowcaseSandbox } =
    deps;
  const resolvePid = (projectPath: string): string => deriveSafeTavernProjectId(projectPath);

  switch (req.kind) {
    case 'overview': {
      const globalBinding = isShowcaseSandbox
        ? cloneDefaultTavernBinding()
        : readGlobalTavernBinding();
      const projectOverride =
        req.projectPath && !isShowcaseSandbox
          ? readProjectTavernBindingIfExists(req.projectPath)
          : null;
      const hasProjectOverride = projectOverride !== null;
      const binding =
        req.scope === 'global'
          ? globalBinding
          : req.projectPath
            ? isShowcaseSandbox
              ? cloneDefaultTavernBinding()
              : (projectOverride ??
                sanitizeFallbackBindingForProject(req.projectPath, globalBinding))
            : null;
      const decisionModelAvailable = Boolean(safeCall(() => deps.getDecisionRunner?.()));
      if (decisionModelAvailable && deps.smartScheduler && !isShowcaseSandbox && binding) {
        const activePresetIds = [
          ...new Set(
            [
              resolveTavernTrackConfig(binding, 'all_ages').activePresetId,
              resolveTavernTrackConfig(binding, 'r18').activePresetId,
            ].filter((id): id is string => Boolean(id)),
          ),
        ];
        for (const presetId of activePresetIds) {
          deps.smartScheduler.schedule({
            presetId,
            projectPath: req.scope === 'global' ? undefined : req.projectPath,
          });
        }
      }
      return {
        kind: 'overview',
        moduleUnlocked: store.isModuleUnlocked(),
        presets: store.listPresets(),
        scripts: store.listScripts(),
        regexSets: store.listRegexSets(),
        binding,
        globalBinding,
        hasProjectOverride,
        decisionModelAvailable,
      };
    }
    case 'preset_detail':
      return { kind: 'preset_detail', preset: safeCall(() => store.getPreset(req.presetId)) };
    case 'script_detail':
      return { kind: 'script_detail', script: safeCall(() => store.getScript(req.scriptId)) };
    case 'regex_detail':
      return { kind: 'regex_detail', regexSet: safeCall(() => store.getRegexSet(req.regexSetId)) };
    case 'global_binding':
      return {
        kind: 'global_binding',
        binding: isShowcaseSandbox ? cloneDefaultTavernBinding() : readGlobalTavernBinding(),
      };
    case 'project_binding': {
      if (isShowcaseSandbox) {
        return { kind: 'project_binding', binding: cloneDefaultTavernBinding() };
      }
      const projectOverride = readProjectTavernBindingIfExists(req.projectPath);
      return {
        kind: 'project_binding',
        binding:
          projectOverride ??
          sanitizeFallbackBindingForProject(req.projectPath, readGlobalTavernBinding()),
      };
    }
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
      const projected = resolveBindingForQueryTrack(req.projectPath, preset.id);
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
      const allowAdult =
        safeCall(() => resolveProjectEffectiveRatingTrack(req.projectPath).allowAdult) ?? false;
      const effectiveBinding = readEffectiveTavernBindingForTrack({
        projectPath: req.projectPath,
        policyTrack: allowAdult ? 'r18' : 'all_ages',
        scene: 'leader_chat',
      }).effectiveBinding;
      return {
        kind: 'script_buttons',
        groups:
          runtimeGroups && runtimeGroups.length > 0
            ? runtimeGroups
            : collectDeclaredScriptButtons(store, effectiveBinding),
      };
    }
    case 'dry_run_preset':
      return {
        kind: 'dry_run_preset',
        dryRun: executeDryRunPreset({ store, closurePromptVersion, isShowcaseSandbox }, req),
      };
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
    const binding = resolveBindingForQueryTrack(req.projectPath, preset.id);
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
      ...(req.projectPath ? { projectId: deriveSafeTavernProjectId(req.projectPath) } : {}),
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
