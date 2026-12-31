import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import {
  TAVERN_SMART_ADAPT_SCHEMA_VERSION,
  patchTavernBindingForTrack,
  resolveEffectiveTavernTrackConfig,
  resolveTavernTrackConfig,
  type EnhancedPolicyTrack,
  type TavernDryRunCompiledMessage,
  type TavernDryRunEntry,
  type TavernDryRunPresetResult,
  type TavernMutateAssetResult,
  type TavernQueryRequest,
} from '@closure/shared-contracts';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { buildDryRunContextForProject } from '../carrier/closureContextAdapter';
import {
  MATRIX_COMPILER_RUBRIC_VERSION,
  annotatePresetSmartHeuristically,
  computeMatrixCacheKey,
} from '../compiler';
import { dryRunCompileTavernPreset, inspectPresetPromptDependencies } from '../l1';
import type { TavernAssetStore } from './assetStore';
import { readGlobalTavernBinding } from './globalBindingStore';
import {
  readProjectTavernBinding,
  readProjectTavernBindingIfExists,
  writeProjectTavernBinding,
  type WriteProjectTavernBindingOptions,
} from './projectBindingStore';
import { errMsg, readWritingRulesDigest, safeCall } from './runtimeSupport';
import { overlayStNativeLayer1OnMatrix } from './smartCompileHelpers';

export type DryRunPresetQueryRequest = Extract<TavernQueryRequest, { kind: 'dry_run_preset' }>;

function isShowcaseProjectMeta(projectPath: string): boolean {
  try {
    const p = path.join(path.resolve(projectPath), 'project.yaml');
    if (!existsSync(p)) return false;
    const doc = yaml.parse(readFileSync(p, 'utf-8')) as { meta?: { id?: unknown } } | null;
    return doc?.meta?.id === '00000';
  } catch {
    return false;
  }
}

export function executeDryRunPreset(
  deps: {
    readonly store: TavernAssetStore;
    readonly closurePromptVersion: string;
    readonly isShowcaseSandbox: boolean;
  },
  req: DryRunPresetQueryRequest,
): TavernDryRunPresetResult {
  const { store, closurePromptVersion, isShowcaseSandbox } = deps;
  const preset = safeCall(() => store.getPreset(req.presetId));
  const rawProjectPath =
    typeof req.projectPath === 'string' && req.projectPath.trim()
      ? req.projectPath.trim()
      : undefined;
  const targetIsShowcase =
    isShowcaseSandbox ||
    Boolean(
      rawProjectPath &&
        (isShowcaseProjectMeta(rawProjectPath) ||
          isShowcaseSandboxTarget({ projectPath: rawProjectPath, projectDir: rawProjectPath })),
    );
  const trimmedPath =
    rawProjectPath && !targetIsShowcase && existsSync(path.resolve(rawProjectPath))
      ? rawProjectPath
      : undefined;
  const hasProjectContext = Boolean(trimmedPath);
  const projectPermitsR18 = trimmedPath
    ? Boolean(
        safeCall(() => {
          const td = resolveProjectEffectiveRatingTrack(trimmedPath);
          return td.allowAdult || td.track === 'dual_track_public';
        }),
      )
    : false;
  const track: EnhancedPolicyTrack =
    req.track === 'r18' && (projectPermitsR18 || !trimmedPath) && !targetIsShowcase
      ? 'r18'
      : 'all_ages';

  if (!preset) {
    return {
      presetId: req.presetId,
      presetSha256: '0'.repeat(64),
      track,
      selectedOrderCharacterId: null,
      totalTokens: 0,
      staticPrefixTokens: 0,
      dynamicTokens: 0,
      chatHistoryTokens: 0,
      hasProjectContext,
      entries: [],
      markerSources: [],
      compiledMessages: [],
      prunedXmlShellIds: [],
      unresolvedMacroVars: [],
    };
  }

  const globalBinding = targetIsShowcase ? null : readGlobalTavernBinding();
  const projectBinding = trimmedPath ? readProjectTavernBindingIfExists(trimmedPath) : null;
  const binding = globalBinding
    ? resolveEffectiveTavernTrackConfig({
        globalBinding,
        projectBinding,
        policyTrack: track,
        scene: 'chapter_draft',
      }).effectiveBinding
    : undefined;

  const ctx = buildDryRunContextForProject(trimmedPath, track, {
    macroVarOverrides: binding?.macroVarOverrides,
  });
  const markerSourceById = new Map(ctx.markerSources.map((s) => [s.marker, s]));
  const markerSourceLabels: Record<string, string> = {};
  for (const ms of ctx.markerSources) {
    markerSourceLabels[ms.marker] = ms.label;
  }

  const dry = dryRunCompileTavernPreset({
    preset,
    characterId: req.characterId,
    markers: ctx.markers,
    markerSourceLabels,
    macroContext: ctx.macroContext,
    promptEnabledOverrides: binding?.promptEnabledOverrides,
    promptContentOverrides: binding?.promptContentOverrides,
    autoStripRpInNovel: binding?.autoStripRpInNovel,
    macroVarOverrides: binding?.macroVarOverrides,
    inlineCustomPrompt: binding?.inlineCustomPrompt,
    regexScripts: preset.embeddedRegexScripts,
    applyPromptRegex: true,
  });

  const dependencies = inspectPresetPromptDependencies(
    preset,
    dry.selectedOrderCharacterId ?? undefined,
  );
  const depById = new Map(dependencies.map((d) => [d.identifier, d]));
  const promptById = new Map(preset.prompts.map((p) => [p.identifier, p]));
  const orderGroup =
    dry.selectedOrderCharacterId !== null
      ? preset.prompt_order.find((g) => g.character_id === dry.selectedOrderCharacterId)
      : undefined;
  const enabledOrderById = new Map((orderGroup?.order ?? []).map((o) => [o.identifier, o.enabled]));

  const rules = readWritingRulesDigest(trimmedPath);
  const cacheKey = computeMatrixCacheKey({
    presetSha256: preset.sha256,
    writingRulesSha256: rules.sha256,
    closurePromptVersion,
    rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
  });
  const cachedMatrix =
    store.getRoutingMatrix(cacheKey) ?? store.findLatestRoutingMatrixForPreset(preset.id);
  const annotations =
    cachedMatrix &&
    cachedMatrix.presetSha256 === preset.sha256 &&
    (cachedMatrix.smartAdaptSchemaVersion ?? 0) >= TAVERN_SMART_ADAPT_SCHEMA_VERSION &&
    cachedMatrix.smartAnnotations
      ? (overlayStNativeLayer1OnMatrix(preset, cachedMatrix).smartAnnotations ??
        cachedMatrix.smartAnnotations)
      : annotatePresetSmartHeuristically(preset);

  const entries: TavernDryRunEntry[] = dry.entries.map((item) => {
    const id = item.identifier;
    const rawPrompt = promptById.get(id);
    const dep = depById.get(id);
    const ms = item.isMarker ? markerSourceById.get(id) : undefined;
    const hasOverride =
      binding?.promptEnabledOverrides !== undefined &&
      Object.prototype.hasOwnProperty.call(binding.promptEnabledOverrides, id);
    const inPromptOrder = item.status !== 'detached';
    const effectiveEnabled = hasOverride
      ? Boolean(binding!.promptEnabledOverrides![id])
      : inPromptOrder
        ? Boolean(enabledOrderById.get(id))
        : rawPrompt?.enabled !== false;
    const rawContent = rawPrompt?.content ?? '';
    const charCount = item.isMarker ? (ms?.charCount ?? 0) : rawContent.length;
    const previewText = item.isMarker
      ? (ms?.preview ?? '')
      : (item.previewText || rawContent).slice(0, 180);
    const baseAnnotation = annotations[id];
    const annotation =
      baseAnnotation ??
      (dep?.dependsOnSkippedExtension
        ? {
            identifier: id,
            functionalCategory: 'broken_extension' as const,
            effectiveness: 'inert_extension' as const,
            ...(effectiveEnabled ? { recommendedEnabled: false } : {}),
            reason: `依赖已跳过扩展（${dep.extensionReasons.join(', ')}）`,
            source: 'heuristic' as const,
          }
        : undefined);
    return {
      identifier: id,
      name: item.name,
      role: item.role === 'tool' ? 'system' : item.role,
      enabled: effectiveEnabled,
      isMarker: item.isMarker,
      inPromptOrder,
      status: item.status,
      realTokens: item.realTokens,
      estimatedTokens:
        item.isMarker && item.status === 'disabled' ? (ms?.tokenCount ?? 0) : item.estimatedTokens,
      charCount,
      ...(ms
        ? { mappedSourceLabel: ms.label }
        : item.mappedSourceLabel
          ? { mappedSourceLabel: item.mappedSourceLabel }
          : {}),
      previewText,
      ...(annotation ? { annotation } : {}),
    };
  });

  let staticPrefixTokens = 0;
  let dynamicTokens = 0;
  let chatHistoryTokens = 0;
  const compiledMessages: TavernDryRunCompiledMessage[] = dry.compiledMessages.map((m, idx) => {
    const rawZone = dry.compileResult.messages[idx]?.cacheZone;
    const zone: TavernDryRunCompiledMessage['zone'] =
      rawZone === 'static_prefix'
        ? 'static_prefix'
        : rawZone === 'chat_history'
          ? 'chat_history'
          : rawZone === 'post_history'
            ? 'post_history'
            : 'dynamic_in_chat';
    if (zone === 'static_prefix') staticPrefixTokens += m.tokens;
    else if (zone === 'chat_history') chatHistoryTokens += m.tokens;
    else dynamicTokens += m.tokens;
    return {
      role: m.role,
      tokens: m.tokens,
      zone,
      sourceIdentifiers: [...m.sourceIdentifiers],
      previewText: m.content.slice(0, 200),
    };
  });

  const unresolvedMacroVars = [
    ...new Set([
      ...dry.unresolvedMacroVars,
      ...dry.compileResult.macroDiagnostics
        .map((d) => `${d.kind}:${d.sample ?? d.detail}`)
        .filter(Boolean),
    ]),
  ];

  return {
    presetId: preset.id,
    presetSha256: preset.sha256,
    track,
    selectedOrderCharacterId: dry.selectedOrderCharacterId,
    totalTokens: staticPrefixTokens + dynamicTokens + chatHistoryTokens,
    staticPrefixTokens,
    dynamicTokens,
    chatHistoryTokens,
    focusCharName: ctx.focusCharName,
    userPersonaName: ctx.userPersonaName,
    hasProjectContext,
    entries,
    markerSources: ctx.markerSources,
    compiledMessages,
    prunedXmlShellIds: dry.prunedXmlShellIds,
    unresolvedMacroVars,
  };
}

export async function executeApplySmartRecommendations(
  store: TavernAssetStore,
  req: {
    readonly projectPath: string;
    readonly track?: 'all_ages' | 'r18';
    readonly presetId?: string;
    readonly recommendations: ReadonlyArray<{
      readonly identifier: string;
      readonly enabled: boolean;
    }>;
  },
  opts: {
    readonly isShowcaseSandbox?: boolean;
    readonly allowAdult?: boolean;
    readonly ratingTrack?: string;
    readonly withLock?: WriteProjectTavernBindingOptions['withLock'];
  },
): Promise<TavernMutateAssetResult> {
  if (
    opts.isShowcaseSandbox ||
    isShowcaseProjectMeta(req.projectPath) ||
    isShowcaseSandboxTarget({ projectPath: req.projectPath, projectDir: req.projectPath })
  ) {
    return {
      ok: false,
      code: 'SHOWCASE_SANDBOX_FORBIDDEN',
      error: 'Showcase sandbox 00000 cannot modify tavern recommendations.',
    };
  }
  const resolvedRoot = path.resolve(req.projectPath);
  const projectPermitsR18 =
    opts.allowAdult === true ||
    opts.ratingTrack === 'dual_track_public' ||
    Boolean(
      safeCall(() => {
        const td = resolveProjectEffectiveRatingTrack(resolvedRoot);
        return td.allowAdult || td.track === 'dual_track_public';
      }),
    );
  const policyTrack: EnhancedPolicyTrack =
    req.track === 'r18'
      ? 'r18'
      : req.track === 'all_ages'
        ? 'all_ages'
        : projectPermitsR18
          ? 'r18'
          : 'all_ages';
  if (policyTrack === 'r18' && !projectPermitsR18) {
    return {
      ok: false,
      code: 'SCHEMA_VALIDATION_FAILED',
      error: 'R18 tavern track cannot be modified on an all-ages project.',
    };
  }
  const validIds = req.presetId
    ? new Set(
        safeCall(() => store.getPreset(req.presetId!))?.prompts.map((p) => p.identifier) ?? [],
      )
    : null;
  if (req.presetId && (!validIds || validIds.size === 0)) {
    return { ok: false, code: 'NOT_FOUND', error: `Preset "${req.presetId}" not found.` };
  }

  try {
    const cur = readProjectTavernBinding(resolvedRoot);
    const trackCfg = resolveTavernTrackConfig(cur, policyTrack);
    const nextOverrides: Record<string, boolean> = { ...(trackCfg.promptEnabledOverrides ?? {}) };
    let appliedCount = 0;
    for (const item of req.recommendations) {
      if (
        item.identifier === '__proto__' ||
        item.identifier === 'constructor' ||
        item.identifier === 'prototype'
      ) {
        continue;
      }
      if (validIds && !validIds.has(item.identifier)) continue;
      nextOverrides[item.identifier] = item.enabled;
      appliedCount += 1;
    }
    const nextBinding = patchTavernBindingForTrack(cur, policyTrack, {
      promptEnabledOverrides: nextOverrides,
    });
    const saved = await writeProjectTavernBinding(
      resolvedRoot,
      nextBinding,
      opts.withLock ? { withLock: opts.withLock } : undefined,
    );
    return { ok: true, appliedCount, binding: saved };
  } catch (err) {
    return { ok: false, code: 'IO_ERROR', error: errMsg(err) };
  }
}
