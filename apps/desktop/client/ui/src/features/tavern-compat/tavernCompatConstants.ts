/**
 * Pure zero-dependency UI runtime constants for `tavern-compat`.
 * Mirrors `@closure/shared-contracts` & shell `roleArchetypes.ts` without importing server Zod runtime.
 */
import {
  DEFAULT_TAVERN_SAMPLING_OVERRIDE_POLICY,
  resolveTavernSamplingOverridePolicy,
  TAVERN_NOVELIZATION_MODES,
  TAVERN_NOVELIZER_JUDGE_VERDICTS,
  TAVERN_SAMPLING_OVERRIDE_POLICIES,
  TAVERN_SEGMENT_BUCKETS,
  type TavernActivationPolicy,
  type TavernBlockAction,
  type TavernBlockCategory,
  type TavernConflictLevel,
  type TavernDiagnosticEntry,
  type TavernOverlapKind,
  type TavernPluginTier,
  type TavernProjectBinding,
  type TavernPromptPostProcessing,
  type TavernPromptRole,
  type TavernRoleArchetype,
  type TavernRoutingMode,
  type TavernSamplingParams,
  type TavernSceneKey,
  type TavernStyleSovereignty,
} from '@closure/shared-contracts';

export {
  DEFAULT_TAVERN_SAMPLING_OVERRIDE_POLICY,
  resolveTavernSamplingOverridePolicy,
  TAVERN_NOVELIZATION_MODES,
  TAVERN_NOVELIZER_JUDGE_VERDICTS,
  TAVERN_SAMPLING_OVERRIDE_POLICIES,
  TAVERN_SEGMENT_BUCKETS,
};

export const TAVERN_DISCLAIMER_VERSION = '2026-12-v1';
export const TAVERN_MODULE_UNLOCK_TARGET_ID = 'tavern-compat-module';
export const TAVERN_DIAGNOSTIC_RING_LIMIT = 100;
export const TAVERN_REGEX_TESTER_MAX_INPUT_CHARS = 20_000;

export const TAVERN_MODAL_IDS = Object.freeze({
  workbench: 'tavern-compat-workbench-dialog',
  disclaimer: 'tavern-compat-disclaimer-dialog',
  overlap: 'tavern-overlap-discourage-dialog',
  allowlist: 'tavern-allowlist-approval-dialog',
  promptEditDrawer: 'tavern-prompt-edit-drawer',
  novelizePromptDrawer: 'tavern-novelize-prompt-drawer',
  regexEditDrawer: 'tavern-regex-edit-drawer',
  sandboxPanelDrawer: 'tavern-sandbox-panel-drawer',
} as const);

export const TAVERN_WORKBENCH_TABS = ['presets', 'matrix', 'scripts', 'diagnostics'] as const;
export type TavernWorkbenchTab = (typeof TAVERN_WORKBENCH_TABS)[number];

export const TAVERN_ROLE_ORDER: readonly TavernRoleArchetype[] = Object.freeze([
  'prose_writer',
  'leader',
  'planner_director',
  'deep_researcher',
  'review_auditor',
  'writer_research',
  'structured_extractor',
]);

export const TAVERN_BLOCK_ACTIONS: readonly TavernBlockAction[] = Object.freeze([
  'skip',
  'add_conditional',
  'overlay',
  'replace',
]);

export const TAVERN_BLOCK_CATEGORIES: readonly TavernBlockCategory[] = Object.freeze([
  'collab_framing',
  'character_plot_craft',
  'prose_style_pacing',
  'cot_blocking',
  'rp_interaction',
  'output_widgets',
  'doc_or_slot_meta',
  'mixed_monolith',
]);

export const TAVERN_CONFLICT_LEVELS: readonly TavernConflictLevel[] = Object.freeze([
  'none',
  'low',
  'medium',
  'high',
  'breaks_core',
]);

export const TAVERN_ACTIVATION_POLICIES: readonly TavernActivationPolicy[] = Object.freeze([
  'on_refusal_escalation',
  'always_on',
]);

export const TAVERN_STYLE_SOVEREIGNTIES: readonly TavernStyleSovereignty[] = Object.freeze([
  'tavern_auto_yield',
  'closure_sovereign',
  'full_stack',
]);

export const TAVERN_ROUTING_MODES: readonly TavernRoutingMode[] = Object.freeze([
  'native_per_role',
  'raw_st_passthrough',
]);

export const TAVERN_PLUGIN_TIERS: readonly TavernPluginTier[] = Object.freeze([
  'class1_transport',
  'class2_prompt_rewrite',
  'class3_complementary',
  'class4_native_overlap',
]);

export const TAVERN_OVERLAP_KINDS: readonly TavernOverlapKind[] = Object.freeze([
  'memory_rag',
  'world_map',
  'state_var_db',
  'outline_structure',
  'image_gen',
  'auto_rewrite',
]);

export const TAVERN_CONDITION_TAGS = [
  'intimacy',
  'dark_conflict',
  'refusal_escalation',
  'rp_only',
] as const;
export type TavernConditionTag = (typeof TAVERN_CONDITION_TAGS)[number];

export const TAVERN_PROMPT_ROLES: readonly TavernPromptRole[] = Object.freeze([
  'system',
  'user',
  'assistant',
]);

export const TAVERN_POST_PROCESSING_MODES: readonly TavernPromptPostProcessing[] = Object.freeze([
  '',
  'none',
  'merge',
  'semi',
  'strict',
  'merge_tools',
  'semi_tools',
  'strict_tools',
]);

export const TAVERN_REASONING_EFFORT_OPTIONS = ['auto', 'low', 'medium', 'high'] as const;
export const TAVERN_NAMES_BEHAVIOR_OPTIONS = [0, 1, 2] as const;
export const TAVERN_REGEX_PLACEMENTS = [1, 2, 3, 5, 6] as const;
export type TavernRegexPlacement = (typeof TAVERN_REGEX_PLACEMENTS)[number];
export const TAVERN_SUBSTITUTE_REGEX_MODES = [0, 1, 2] as const;
export type TavernSubstituteRegexMode = (typeof TAVERN_SUBSTITUTE_REGEX_MODES)[number];

export const TAVERN_SCENE_KEYS: readonly TavernSceneKey[] = Object.freeze([
  'leader_chat',
  'chapter_draft',
  'chapter_revision',
  'batch_write',
  'inline_ai_edit',
  'draw_variants',
  'deep_inquiry',
]);

export const TAVERN_DIAGNOSTIC_STAGES: readonly TavernDiagnosticEntry['stage'][] = Object.freeze([
  'l1_compile',
  'l2_shim',
  'l3_sandbox',
  'matrix_compile',
  'refusal_escalation',
  'allowlist',
  'protocol_adapter',
]);

export const TAVERN_BUILTIN_MARKER_IDS = [
  'worldInfoBefore',
  'worldInfoAfter',
  'personaDescription',
  'charDescription',
  'charPersonality',
  'scenario',
  'dialogueExamples',
  'chatHistory',
] as const;
export type TavernBuiltinMarkerId = (typeof TAVERN_BUILTIN_MARKER_IDS)[number];

const BUILTIN_MARKER_SET: ReadonlySet<string> = new Set<string>(TAVERN_BUILTIN_MARKER_IDS);

export function isBuiltinTavernMarker(identifier: string): identifier is TavernBuiltinMarkerId {
  return BUILTIN_MARKER_SET.has(identifier);
}

/** Exact negotiable slot whitelist per role archetype (hard protected_core is never selectable). */
export const TAVERN_ROLE_NEGOTIABLE_SLOTS: Readonly<
  Record<TavernRoleArchetype, readonly string[]>
> = Object.freeze({
  prose_writer: Object.freeze([
    'camera.D1',
    'camera.D2',
    'camera.D3',
    'camera.D4',
    'camera.D5',
    'camera.D6',
    'camera.D7',
    'camera.D8',
    'anti_ai_slop',
    'intimacy_subpack',
    'length_budget',
    'cot_blocking',
    'prose_order',
  ]),
  leader: Object.freeze(['collab_tone', 'character_bone_bias', 'conflict_tension_bias']),
  planner_director: Object.freeze([
    'conflict_intensity_bias',
    'antagonist_agency_bias',
    'adult_premise_baseline',
  ]),
  deep_researcher: Object.freeze(['dark_adult_analysis_baseline', 'motive_causality_lens']),
  review_auditor: Object.freeze([
    'camera.D1',
    'camera.D2',
    'camera.D3',
    'camera.D4',
    'camera.D5',
    'camera.D6',
    'camera.D7',
    'camera.D8',
    'anti_ai_slop',
    'intimacy_subpack',
    'length_budget',
    'prose_order',
  ]),
  writer_research: Object.freeze(['adult_premise_baseline']),
  structured_extractor: Object.freeze(['objective_fiction_archive_baseline']),
});

/** Hard invariant: writer_research and structured_extractor forbid `replace`. */
export const TAVERN_ROLE_ALLOWS_REPLACE: Readonly<Record<TavernRoleArchetype, boolean>> =
  Object.freeze({
    prose_writer: true,
    leader: true,
    planner_director: true,
    deep_researcher: true,
    review_auditor: true,
    writer_research: false,
    structured_extractor: false,
  });

/** Compact slot badges for dense matrix cells (full localized descriptions live in tooltips/popovers). */
export const TAVERN_SLOT_SHORT_CODE: Readonly<Record<string, string>> = Object.freeze({
  'camera.D1': 'D1',
  'camera.D2': 'D2',
  'camera.D3': 'D3',
  'camera.D4': 'D4',
  'camera.D5': 'D5',
  'camera.D6': 'D6',
  'camera.D7': 'D7',
  'camera.D8': 'D8',
  anti_ai_slop: 'AI',
  intimacy_subpack: 'INT',
  length_budget: 'LEN',
  cot_blocking: 'CoT',
  prose_order: 'ORD',
  collab_tone: 'TONE',
  character_bone_bias: 'BONE',
  conflict_tension_bias: 'CONF',
  conflict_intensity_bias: 'INTN',
  antagonist_agency_bias: 'ANTG',
  adult_premise_baseline: 'ADLT',
  dark_adult_analysis_baseline: 'DARK',
  motive_causality_lens: 'MOTV',
  objective_fiction_archive_baseline: 'ARCH',
});

export interface TavernSamplingSliderSpec {
  readonly key: keyof Pick<
    TavernSamplingParams,
    | 'temperature'
    | 'top_p'
    | 'top_k'
    | 'min_p'
    | 'top_a'
    | 'frequency_penalty'
    | 'presence_penalty'
    | 'repetition_penalty'
  >;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly defaultValue: number;
}

export const TAVERN_SAMPLING_SLIDER_SPECS: readonly TavernSamplingSliderSpec[] = Object.freeze([
  { key: 'temperature', min: 0, max: 2, step: 0.05, defaultValue: 1 },
  { key: 'top_p', min: 0, max: 1, step: 0.01, defaultValue: 1 },
  { key: 'top_k', min: 0, max: 500, step: 1, defaultValue: 0 },
  { key: 'min_p', min: 0, max: 1, step: 0.01, defaultValue: 0 },
  { key: 'top_a', min: 0, max: 1, step: 0.01, defaultValue: 0 },
  { key: 'frequency_penalty', min: -2, max: 2, step: 0.05, defaultValue: 0 },
  { key: 'presence_penalty', min: -2, max: 2, step: 0.05, defaultValue: 0 },
  { key: 'repetition_penalty', min: 1, max: 2, step: 0.05, defaultValue: 1 },
]);

export const TAVERN_DEFAULT_PROJECT_BINDING: Readonly<TavernProjectBinding> = Object.freeze({
  version: 1,
  enabledTracks: Object.freeze({ allAges: false, r18: false }),
  activationPolicy: 'on_refusal_escalation',
  styleSovereignty: 'tavern_auto_yield',
  routingMode: 'native_per_role',
  activePresetId: null,
  enabledScriptIds: [],
  isolatedScriptIds: [],
  enabledRegexIds: [],
  sceneOverrides: {},
  matrixUserOverrides: [],
  derivedLeaderExcerpts: [],
  modelOverrides: [],
  autoStripRpInNovel: true,
  samplingOverridePolicy: DEFAULT_TAVERN_SAMPLING_OVERRIDE_POLICY,
});

export function createDefaultTavernBinding(): TavernProjectBinding {
  return {
    version: 1,
    enabledTracks: { allAges: false, r18: false },
    activationPolicy: 'on_refusal_escalation',
    styleSovereignty: 'tavern_auto_yield',
    routingMode: 'native_per_role',
    activePresetId: null,
    enabledScriptIds: [],
    isolatedScriptIds: [],
    enabledRegexIds: [],
    sceneOverrides: {},
    matrixUserOverrides: [],
    derivedLeaderExcerpts: [],
    modelOverrides: [],
    autoStripRpInNovel: true,
    samplingOverridePolicy: DEFAULT_TAVERN_SAMPLING_OVERRIDE_POLICY,
  };
}

export function formatTavernSlotShortCode(slot: string): string {
  return TAVERN_SLOT_SHORT_CODE[slot] ?? slot;
}
