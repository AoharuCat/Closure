import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import {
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
import {
  buildDryRunContextForProject,
  estimateCjkAwareTokens,
} from '../carrier/closureContextAdapter';
import {
  MATRIX_COMPILER_RUBRIC_VERSION,
  annotatePresetSmartHeuristically,
  computeMatrixCacheKey,
} from '../compiler';
import { BUILTIN_ST_MARKERS, compileTavernPrompt, resolvePromptOrder } from '../l1';
import type { TavernAssetStore } from './assetStore';
import { readGlobalTavernBinding } from './globalBindingStore';
import {
  readProjectTavernBinding,
  readProjectTavernBindingIfExists,
  writeProjectTavernBinding,
  type WriteProjectTavernBindingOptions,
} from './projectBindingStore';
import { errMsg, readWritingRulesDigest, safeCall } from './runtimeSupport';

export type DryRunPresetQueryRequest = Extract<TavernQueryRequest, { kind: 'dry_run_preset' }>;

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
  const trimmedPath =
    typeof req.projectPath === 'string' && req.projectPath.trim() && !isShowcaseSandbox
      ? req.projectPath.trim()
      : undefined;
  const projectPermitsR18 = trimmedPath
    ? Boolean(
        safeCall(() => {
          const td = resolveProjectEffectiveRatingTrack(trimmedPath);
          return td.allowAdult || td.track === 'dual_track_public';
        }),
      )
    : false;
  const track: EnhancedPolicyTrack =
    req.track === 'r18' && (projectPermitsR18 || !trimmedPath) && !isShowcaseSandbox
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
      entries: [],
      markerSources: [],
      compiledMessages: [],
      prunedXmlShellIds: [],
      unresolvedMacroVars: [],
    };
  }

  const globalBinding = isShowcaseSandbox ? null : readGlobalTavernBinding();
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
  const preferredCharacterIds =
    req.characterId !== undefined ? [req.characterId, 100001, 100000] : [100001, 100000];
  const order = resolvePromptOrder(preset, preferredCharacterIds);
  const inOrderSet = new Set(order.items.map((item) => item.entry.identifier));
  const enabledMap = new Map(order.items.map((item) => [item.entry.identifier, item.enabled]));

  const compiled = compileTavernPrompt(preset, {
    preferredCharacterIds,
    markers: ctx.markers,
    macroContext: ctx.macroContext,
    promptEnabledOverrides: binding?.promptEnabledOverrides,
    promptContentOverrides: binding?.promptContentOverrides,
    autoStripRpInNovel: binding?.autoStripRpInNovel,
    macroVarOverrides: binding?.macroVarOverrides,
    inlineCustomPrompt: binding?.inlineCustomPrompt,
    regexScripts: preset.embeddedRegexScripts,
    applyPromptRegex: true,
  });
  const enabledSet = new Set(compiled.enabledPromptIds);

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
    cachedMatrix && cachedMatrix.presetSha256 === preset.sha256 && cachedMatrix.smartAnnotations
      ? cachedMatrix.smartAnnotations
      : annotatePresetSmartHeuristically(preset);

  const entries: TavernDryRunEntry[] = preset.prompts.map((entry) => {
    const id = entry.identifier;
    const isMarker = entry.marker === true || BUILTIN_ST_MARKERS.has(id);
    const inPromptOrder = inOrderSet.has(id);
    const hasOverride =
      binding?.promptEnabledOverrides !== undefined &&
      Object.prototype.hasOwnProperty.call(binding.promptEnabledOverrides, id);
    const effectiveEnabled = hasOverride
      ? Boolean(binding!.promptEnabledOverrides![id])
      : inPromptOrder
        ? Boolean(enabledMap.get(id))
        : entry.enabled !== false;
    const ms = isMarker ? markerSourceById.get(id) : undefined;
    const rawContent = entry.content ?? '';
    const previewText = isMarker ? (ms?.preview ?? '') : rawContent.slice(0, 180);
    const charCount = isMarker ? (ms?.charCount ?? 0) : rawContent.length;
    const realTokens = isMarker ? (ms?.tokenCount ?? 0) : estimateCjkAwareTokens(rawContent);
    const status: TavernDryRunEntry['status'] = !inPromptOrder
      ? 'detached'
      : !effectiveEnabled
        ? 'disabled'
        : isMarker && !ms?.hasData
          ? 'empty_marker'
          : enabledSet.has(id) || (isMarker && Boolean(ms?.hasData))
            ? 'active'
            : 'disabled';
    return {
      identifier: id,
      name: entry.name ?? '',
      ...(entry.role ? { role: entry.role } : {}),
      enabled: effectiveEnabled,
      isMarker,
      inPromptOrder,
      status,
      realTokens,
      charCount,
      ...(ms ? { mappedSourceLabel: ms.label } : {}),
      previewText,
      ...(annotations[id] ? { annotation: annotations[id] } : {}),
    };
  });

  let staticPrefixTokens = 0;
  let dynamicTokens = 0;
  let chatHistoryTokens = 0;
  const compiledMessages: TavernDryRunCompiledMessage[] = compiled.messages.map((m) => {
    const tokens = estimateCjkAwareTokens(m.content);
    const zone: TavernDryRunCompiledMessage['zone'] =
      m.cacheZone === 'static_prefix'
        ? 'static_prefix'
        : m.cacheZone === 'chat_history'
          ? 'chat_history'
          : m.cacheZone === 'post_history'
            ? 'post_history'
            : 'dynamic_in_chat';
    if (zone === 'static_prefix') staticPrefixTokens += tokens;
    else if (zone === 'chat_history') chatHistoryTokens += tokens;
    else dynamicTokens += tokens;
    return {
      role: m.role,
      tokens,
      zone,
      sourceIdentifiers: [...m.sourceIds],
      previewText: m.content.slice(0, 200),
    };
  });

  const unresolvedMacroVars = [
    ...new Set(
      compiled.macroDiagnostics.map((d) => `${d.kind}:${d.sample ?? d.detail}`).filter(Boolean),
    ),
  ];

  return {
    presetId: preset.id,
    presetSha256: preset.sha256,
    track,
    selectedOrderCharacterId: order.characterId,
    totalTokens: staticPrefixTokens + dynamicTokens + chatHistoryTokens,
    staticPrefixTokens,
    dynamicTokens,
    chatHistoryTokens,
    focusCharName: ctx.focusCharName,
    userPersonaName: ctx.userPersonaName,
    entries,
    markerSources: ctx.markerSources,
    compiledMessages,
    prunedXmlShellIds: [],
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
  const isShowcaseMeta = (() => {
    try {
      const p = path.join(path.resolve(req.projectPath), 'project.yaml');
      if (!existsSync(p)) return false;
      const doc = yaml.parse(readFileSync(p, 'utf-8')) as { meta?: { id?: unknown } } | null;
      return doc?.meta?.id === '00000';
    } catch {
      return false;
    }
  })();
  if (
    opts.isShowcaseSandbox ||
    isShowcaseMeta ||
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
