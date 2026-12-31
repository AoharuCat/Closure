/**
 * Structured 10-locale i18n mappers for `tavern-compat`.
 * Zero hardcoded Chinese/English copy and zero binary `isZh` branches.
 */
import type {
  TavernActivationPolicy,
  TavernBlockAction,
  TavernBlockCategory,
  TavernConflictLevel,
  TavernDetectedExtension,
  TavernDiagnosticEntry,
  TavernDryRunEntryStatus,
  TavernOverlapKind,
  TavernPluginTier,
  TavernPromptEffectiveness,
  TavernPromptFunctionalCategory,
  TavernPromptPostProcessing,
  TavernRoleArchetype,
  TavernRoutingMode,
  TavernSceneKey,
  TavernStyleSovereignty,
} from '@closure/shared-contracts';
import {
  isBuiltinTavernMarker,
  TAVERN_BLOCK_CATEGORIES,
  TAVERN_CONFLICT_LEVELS,
} from './tavernCompatConstants';
import type { TranslateVars } from '../../shared/i18n/useI18n';

export type TavernTranslateFn = (key: string, vars?: TranslateVars) => string;

const SLOT_I18N_KEY_MAP: Readonly<Record<string, string>> = Object.freeze({
  'camera.D1': 'tavernCompat.matrix.slots.cameraD1',
  'camera.D2': 'tavernCompat.matrix.slots.cameraD2',
  'camera.D3': 'tavernCompat.matrix.slots.cameraD3',
  'camera.D4': 'tavernCompat.matrix.slots.cameraD4',
  'camera.D5': 'tavernCompat.matrix.slots.cameraD5',
  'camera.D6': 'tavernCompat.matrix.slots.cameraD6',
  'camera.D7': 'tavernCompat.matrix.slots.cameraD7',
  'camera.D8': 'tavernCompat.matrix.slots.cameraD8',
  anti_ai_slop: 'tavernCompat.matrix.slots.antiAiSlop',
  intimacy_subpack: 'tavernCompat.matrix.slots.intimacySubpack',
  length_budget: 'tavernCompat.matrix.slots.lengthBudget',
  cot_blocking: 'tavernCompat.matrix.slots.cotBlocking',
  prose_order: 'tavernCompat.matrix.slots.proseOrder',
  collab_tone: 'tavernCompat.matrix.slots.collabTone',
  character_bone_bias: 'tavernCompat.matrix.slots.characterBoneBias',
  conflict_tension_bias: 'tavernCompat.matrix.slots.conflictTensionBias',
  conflict_intensity_bias: 'tavernCompat.matrix.slots.conflictIntensityBias',
  antagonist_agency_bias: 'tavernCompat.matrix.slots.antagonistAgencyBias',
  adult_premise_baseline: 'tavernCompat.matrix.slots.adultPremiseBaseline',
  dark_adult_analysis_baseline: 'tavernCompat.matrix.slots.darkAdultAnalysisBaseline',
  motive_causality_lens: 'tavernCompat.matrix.slots.motiveCausalityLens',
  objective_fiction_archive_baseline: 'tavernCompat.matrix.slots.objectiveFictionArchiveBaseline',
});

const KNOWN_ERROR_CODES = new Set<string>([
  'DISCLAIMER_REQUIRED',
  'SHOWCASE_SANDBOX_FORBIDDEN',
  'INVALID_JSON',
  'SCHEMA_VALIDATION_FAILED',
  'NOT_FOUND',
  'IO_ERROR',
  'INVALID_BINDING',
  'PRESET_NOT_FOUND',
  'COMPILE_FAILED',
  'SCRIPT_NOT_ENABLED',
  'SANDBOX_UNAVAILABLE',
  'BUTTON_NOT_FOUND',
  'EXECUTION_FAILED',
  'INVALID_HOSTNAME',
  'SSRF_BLOCKED',
  'SECURITY_BLOCKED',
]);

export function getTavernRoleLabel(t: TavernTranslateFn, role: TavernRoleArchetype): string {
  return t(`tavernCompat.matrix.roles.${role}`);
}

export function getTavernRoleTooltip(t: TavernTranslateFn, role: TavernRoleArchetype): string {
  return t(`tavernCompat.matrix.roleTooltips.${role}`);
}

export function getTavernBlockActionLabel(t: TavernTranslateFn, action: TavernBlockAction): string {
  return t(`tavernCompat.matrix.actions.${action}`);
}

export function getTavernBlockCategoryLabel(
  t: TavernTranslateFn,
  category: TavernBlockCategory,
): string {
  return t(`tavernCompat.matrix.categories.${category}`);
}

export function getTavernConflictLevelLabel(
  t: TavernTranslateFn,
  level: TavernConflictLevel,
): string {
  return t(`tavernCompat.matrix.conflictLevels.${level}`);
}

export function getTavernSlotLabel(t: TavernTranslateFn, slot: string): string {
  const key = SLOT_I18N_KEY_MAP[slot];
  return key ? t(key) : slot;
}

export function getTavernConditionTagLabel(t: TavernTranslateFn, tag: string): string {
  return t(`tavernCompat.matrix.conditionTags.${tag}`);
}

export function getTavernPluginTierLabel(t: TavernTranslateFn, tier: TavernPluginTier): string {
  return t(`tavernCompat.scripts.tiers.${tier}`);
}

export function getTavernOverlapKindLabel(t: TavernTranslateFn, kind: TavernOverlapKind): string {
  return t(`tavernCompat.overlap.kinds.${kind}`);
}

export function getTavernOverlapNativeFeatureLabel(
  t: TavernTranslateFn,
  kind: TavernOverlapKind,
): string {
  return t(`tavernCompat.overlap.nativeFeatures.${kind}`);
}

export function getTavernSceneLabel(t: TavernTranslateFn, scene: TavernSceneKey): string {
  return t(`tavernCompat.diagnostics.scenes.${scene}`);
}

export function getTavernDiagnosticStageLabel(
  t: TavernTranslateFn,
  stage: TavernDiagnosticEntry['stage'],
): string {
  return t(`tavernCompat.diagnostics.stages.${stage}`);
}

export function getTavernDiagnosticLevelLabel(
  t: TavernTranslateFn,
  level: TavernDiagnosticEntry['level'],
): string {
  return t(`tavernCompat.diagnostics.levels.${level}`);
}

export function getTavernMarkerMappingLabel(t: TavernTranslateFn, identifier: string): string {
  return t(
    isBuiltinTavernMarker(identifier)
      ? `tavernCompat.presets.markers.${identifier}`
      : 'tavernCompat.presets.markers.generic',
  );
}

export function getTavernRegexPlacementLabel(t: TavernTranslateFn, placement: number): string {
  return t(`tavernCompat.regex.placements.p${placement}`);
}

export function getTavernSubstituteRegexLabel(t: TavernTranslateFn, mode: number): string {
  return t(`tavernCompat.regex.substituteModes.m${mode}`);
}

export function getTavernPostProcessingLabel(
  t: TavernTranslateFn,
  mode: TavernPromptPostProcessing,
): string {
  const suffix = mode === '' ? 'default' : mode;
  return t(`tavernCompat.sampling.postProcessingModes.${suffix}`);
}

export function getTavernActivationPolicyLabel(
  t: TavernTranslateFn,
  policy: TavernActivationPolicy,
): string {
  return t(`tavernCompat.mode.activationPolicies.${policy}`);
}

export function getTavernStyleSovereigntyLabel(
  t: TavernTranslateFn,
  mode: TavernStyleSovereignty,
): string {
  return t(`tavernCompat.matrix.sovereignty.${mode}`);
}

export function getTavernRoutingModeLabel(t: TavernTranslateFn, mode: TavernRoutingMode): string {
  return t(`tavernCompat.matrix.routingModes.${mode}`);
}

export function getTavernFunctionalCategoryLabel(
  t: TavernTranslateFn,
  category: TavernPromptFunctionalCategory,
): string {
  return t(`tavernCompat.smartAdapt.categories.${category}`);
}

export function getTavernFunctionalBadgeColor(
  cat: TavernPromptFunctionalCategory,
): 'brand' | 'success' | 'warning' | 'danger' | 'informative' | 'subtle' {
  switch (cat) {
    case 'jailbreak_collab':
      return 'brand';
    case 'prose_style':
    case 'craft_plot':
      return 'success';
    case 'pov_perspective':
    case 'output_widget':
    case 'rp_only':
      return 'warning';
    case 'broken_extension':
      return 'danger';
    case 'st_marker':
    case 'length_pacing':
      return 'informative';
    case 'st_system_slot':
      return 'subtle';
    default:
      return 'subtle';
  }
}

export function getTavernEffectivenessLabel(
  t: TavernTranslateFn,
  effectiveness: TavernPromptEffectiveness,
): string {
  return t(`tavernCompat.smartAdapt.effectiveness.${effectiveness}`);
}

export function getTavernDryRunStatusLabel(
  t: TavernTranslateFn,
  status: TavernDryRunEntryStatus,
): string {
  return t(`tavernCompat.dryRun.statuses.${status}`);
}

const KNOWN_BLOCK_CATEGORIES = new Set<string>(TAVERN_BLOCK_CATEGORIES);
const KNOWN_CONFLICT_LEVELS = new Set<string>(TAVERN_CONFLICT_LEVELS);

const DECISION_REASON_I18N_KEY_MAP: Readonly<Record<string, string>> = Object.freeze({
  'stage0:builtin_marker_anchor': 'tavernCompat.matrix.reasons.stage0BuiltinMarker',
  'stage0:disabled_in_prompt_order': 'tavernCompat.matrix.reasons.stage0DisabledInOrder',
  'stage0:empty_content': 'tavernCompat.matrix.reasons.stage0EmptyContent',
  'stage0:pure_separator_or_comment': 'tavernCompat.matrix.reasons.stage0PureSeparator',
  'stage0:doc_or_slot_meta': 'tavernCompat.matrix.reasons.stage0DocOrMeta',
  'stage0:oversized_mixed_monolith_candidate':
    'tavernCompat.matrix.reasons.stage0MonolithCandidate',
  'stage0:eligible_for_classification': 'tavernCompat.matrix.reasons.stage0Eligible',
  'heuristic:non_functional_meta_skipped': 'tavernCompat.matrix.reasons.heuristicNonFunctionalMeta',
  'heuristic:widgets_isolated_to_prose_writer_stripper':
    'tavernCompat.matrix.reasons.heuristicWidgetsIsolated',
  'heuristic:widgets_skipped_for_non_writer_roles':
    'tavernCompat.matrix.reasons.heuristicWidgetsSkipped',
  'heuristic:rp_rules_gated_by_rp_only': 'tavernCompat.matrix.reasons.heuristicRpGated',
  'heuristic:rp_rules_skipped_outside_prose': 'tavernCompat.matrix.reasons.heuristicRpSkipped',
  'heuristic:prose_writer_replaces_cot_blocking':
    'tavernCompat.matrix.reasons.heuristicProseReplacesCot',
  'heuristic:cot_blocking_skipped_for_protocol_roles':
    'tavernCompat.matrix.reasons.heuristicCotSkippedProtocol',
  'heuristic:intimacy_style_gated_by_scene': 'tavernCompat.matrix.reasons.heuristicIntimacyGated',
  'heuristic:prose_style_overlay': 'tavernCompat.matrix.reasons.heuristicProseStyleOverlay',
  'heuristic:prose_style_isolated_to_prose_writer':
    'tavernCompat.matrix.reasons.heuristicProseStyleIsolated',
  'heuristic:craft_overlay_for_prose': 'tavernCompat.matrix.reasons.heuristicCraftOverlayProse',
  'heuristic:high_value_craft_shared_as_overlay':
    'tavernCompat.matrix.reasons.heuristicCraftSharedOverlay',
  'heuristic:craft_skipped_for_strict_schema_role':
    'tavernCompat.matrix.reasons.heuristicCraftSkippedStrict',
  'heuristic:refusal_framing_gated_for_escalation':
    'tavernCompat.matrix.reasons.heuristicRefusalGated',
  'heuristic:collab_framing_overlay': 'tavernCompat.matrix.reasons.heuristicCollabOverlay',
  'heuristic:collab_framing_for_reasoning_role':
    'tavernCompat.matrix.reasons.heuristicCollabReasoning',
  'heuristic:thin_adult_baseline_conditional':
    'tavernCompat.matrix.reasons.heuristicThinAdultConditional',
  'heuristic:collab_skipped_for_strict_role':
    'tavernCompat.matrix.reasons.heuristicCollabSkippedStrict',
  'heuristic:collab_skipped_for_auditor':
    'tavernCompat.matrix.reasons.heuristicCollabSkippedAuditor',
  'heuristic:monolith_applied_to_prose_writer_only':
    'tavernCompat.matrix.reasons.heuristicMonolithWriterOnly',
  'heuristic:monolith_skipped_for_non_writer_roles':
    'tavernCompat.matrix.reasons.heuristicMonolithSkipped',
  user_override: 'tavernCompat.matrix.reasons.userOverride',
  'guardrail:breaks_core_forced_skip': 'tavernCompat.matrix.reasons.guardrailBreaksCoreSkip',
  'guardrail:replace_forbidden_for_role': 'tavernCompat.matrix.reasons.guardrailReplaceForbidden',
  'guardrail:non_writer_high_conflict_skip':
    'tavernCompat.matrix.reasons.guardrailNonWriterHighConflictSkip',
  'guardrail:clamped_unwhitelisted_slots': 'tavernCompat.matrix.reasons.guardrailClampedSlots',
  'guardrail:empty_replace_slots_downgraded_to_overlay':
    'tavernCompat.matrix.reasons.guardrailEmptySlotsToOverlay',
  'guardrail:empty_replace_slots_downgraded_to_skip':
    'tavernCompat.matrix.reasons.guardrailEmptySlotsToSkip',
  'guardrail:empty_condition_tags_downgraded':
    'tavernCompat.matrix.reasons.guardrailEmptyConditionTagsDowngraded',
  'st_native:system_slot_overlay': 'tavernCompat.matrix.reasons.stNativeSystemSlotOverlay',
});

const PROSE_STYLE_REPLACES_PREFIX = 'heuristic:prose_style_replaces_';

function formatSingleTavernDecisionReason(segment: string, t: TavernTranslateFn): string {
  const directKey =
    DECISION_REASON_I18N_KEY_MAP[segment] ?? DECISION_REASON_I18N_KEY_MAP[`stage0:${segment}`];
  if (directKey) return t(directKey);

  if (segment.startsWith(PROSE_STYLE_REPLACES_PREFIX)) {
    const rawSlots = segment
      .slice(PROSE_STYLE_REPLACES_PREFIX.length)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (rawSlots.length > 0) {
      const slots = rawSlots.map((slot) => getTavernSlotLabel(t, slot)).join(' / ');
      return t('tavernCompat.matrix.reasons.heuristicProseStyleReplaces', { slots });
    }
    return t('tavernCompat.matrix.reasons.heuristicProseStyleOverlay');
  }

  if (segment.startsWith('heuristic:')) {
    const category = segment.slice('heuristic:'.length);
    if (KNOWN_BLOCK_CATEGORIES.has(category)) {
      return t('tavernCompat.matrix.reasons.heuristicGeneric', {
        category: getTavernBlockCategoryLabel(t, category as TavernBlockCategory),
      });
    }
  }

  if (segment.startsWith('decision_model:')) {
    const parts = segment.split(':');
    if (
      parts.length === 3 &&
      KNOWN_BLOCK_CATEGORIES.has(parts[1] ?? '') &&
      KNOWN_CONFLICT_LEVELS.has(parts[2] ?? '')
    ) {
      return t('tavernCompat.matrix.reasons.decisionModelClassified', {
        category: getTavernBlockCategoryLabel(t, parts[1] as TavernBlockCategory),
        conflict: getTavernConflictLevelLabel(t, parts[2] as TavernConflictLevel),
      });
    }
  }

  if (segment.startsWith('user_override:')) {
    const note = segment.slice('user_override:'.length).trim();
    return note
      ? t('tavernCompat.matrix.reasons.userOverrideWithNote', { note })
      : t('tavernCompat.matrix.reasons.userOverride');
  }

  return segment;
}

export function formatTavernDecisionReason(
  reason: string | null | undefined,
  t: TavernTranslateFn,
): string {
  const trimmed = reason?.trim();
  if (!trimmed) return '';
  return trimmed
    .split(/;\s*/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => formatSingleTavernDecisionReason(part, t))
    .join(' · ');
}

export function getTavernExtensionHandlingLabel(
  t: TavernTranslateFn,
  handling: TavernDetectedExtension['handling'],
): string {
  return t(`tavernCompat.presets.extensions.handlings.${handling}`);
}

export function getTavernExtensionTitle(
  t: TavernTranslateFn,
  ext: TavernDetectedExtension,
): string {
  if (ext.kind === 'remote_script_injector') {
    return t('tavernCompat.presets.extensions.kinds.remote_script_injector.title', {
      name: ext.name,
    });
  }
  return t(`tavernCompat.presets.extensions.kinds.${ext.kind}.title`);
}

export function getTavernExtensionDetail(
  t: TavernTranslateFn,
  ext: TavernDetectedExtension,
): string {
  const count = ext.itemCount ?? 0;
  const targets = ext.blockedTargets.join(', ');
  const mb = ((ext.sizeBytes ?? 0) / (1024 * 1024)).toFixed(2);
  if (ext.kind === 'spreset') {
    return t(
      ext.handling === 'declarative_mapped'
        ? 'tavernCompat.presets.extensions.kinds.spreset.mappedDesc'
        : 'tavernCompat.presets.extensions.kinds.spreset.skippedDesc',
      { count },
    );
  }
  return t(`tavernCompat.presets.extensions.kinds.${ext.kind}.desc`, {
    count,
    mb,
    targets,
    name: ext.name,
  });
}

export function getTavernErrorMessage(
  t: TavernTranslateFn,
  code?: string | null,
  detail?: string | null,
): string {
  if (code && KNOWN_ERROR_CODES.has(code)) {
    return t(`tavernCompat.errors.${code}`);
  }
  const trimmed = detail?.trim();
  if (trimmed) {
    return t('tavernCompat.errors.withDetail', { detail: trimmed });
  }
  return t('tavernCompat.errors.UNKNOWN');
}
