import { z } from 'zod';
import {
  TAVERN_INLINE_CUSTOM_PROMPT_MAX_CHARS,
  TAVERN_MACRO_VAR_VALUE_MAX_CHARS,
  boundedTavernOverrideRecord,
  lenientBoolSchema,
  lenientFiniteNumberSchema,
  lenientIntSchema,
  lenientNonNegativeIntSchema,
  lenientPositiveIntSchema,
  lenientStringSchema,
  nullToUndefined,
  tavernPromptContentOverrideSchema,
  tavernSamplingOverridePolicySchema,
} from './tavernNovelizer';
import {
  tavernModelOverridesSchema,
  tavernPresetInheritanceSchema,
} from './tavernModelOverrideSchemas';
import { tavernPromptSmartAnnotationSchema } from './tavernSmartAdaptTypes';
export * from './tavernNovelizer';
export * from './tavernModelOverrideSchemas';
export * from './tavernSmartAdaptTypes';

/**
 * SillyTavern / TavernHelper Compatibility Kernel Core Contracts (RFC v1.4).
 * Zero-Node-dependency schema & DTO single source of truth; zero bundled presets/scripts.
 */
export const TAVERN_COMPAT_IPC_CHANNELS = Object.freeze({
  query: 'tavern-compat:query',
  mutateAsset: 'tavern-compat:mutate-asset',
  saveBinding: 'tavern-compat:save-binding',
  compileMatrix: 'tavern-compat:compile-matrix',
  sandboxPanel: 'tavern-compat:sandbox-panel',
  triggerButton: 'tavern-compat:trigger-button',
  resolveAllowlist: 'tavern-compat:resolve-allowlist',
  event: 'tavern-compat:event',
} as const);

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/, 'Expected lowercase 64-char hex sha256');
const nonEmptyIdSchema = z.string().trim().min(1);
const isoTimestampSchema = z.string().min(1);

// 1. Original SillyTavern 1:1 Preset, Order, Regex & Sampling Structures
export const TAVERN_PROMPT_ROLES = ['system', 'user', 'assistant'] as const;
export const tavernPromptRoleSchema = z.enum(TAVERN_PROMPT_ROLES);
export type TavernPromptRole = z.infer<typeof tavernPromptRoleSchema>;

export const TAVERN_PROMPT_POST_PROCESSING_MODES = [
  '',
  'none',
  'merge',
  'semi',
  'strict',
  'merge_tools',
  'semi_tools',
  'strict_tools',
] as const;
export const tavernPromptPostProcessingSchema = z.enum(TAVERN_PROMPT_POST_PROCESSING_MODES);
export type TavernPromptPostProcessing = z.infer<typeof tavernPromptPostProcessingSchema>;

/** Preserves unknown ST extension keys via passthrough for lossless 1:1 round-trip. */
export const tavernPresetPromptEntrySchema = z
  .object({
    identifier: nonEmptyIdSchema,
    name: z.preprocess((val) => (val === null ? '' : val), z.string().default('')),
    role: nullToUndefined(tavernPromptRoleSchema),
    content: lenientStringSchema,
    system_prompt: lenientBoolSchema,
    marker: lenientBoolSchema,
    /** 0 = Relative (prompt_order), 1 = In-Chat (injected at injection_depth). */
    injection_position: nullToUndefined(z.union([z.literal(0), z.literal(1)])),
    injection_depth: lenientNonNegativeIntSchema,
    injection_order: lenientIntSchema,
    injection_trigger: nullToUndefined(z.array(z.string())),
    forbid_overrides: lenientBoolSchema,
    enabled: lenientBoolSchema,
  })
  .passthrough();
export type TavernPresetPromptEntry = z.infer<typeof tavernPresetPromptEntrySchema>;

export const tavernPromptOrderEntrySchema = z.strictObject({
  identifier: nonEmptyIdSchema,
  enabled: z.boolean(),
});
export type TavernPromptOrderEntry = z.infer<typeof tavernPromptOrderEntrySchema>;

export const tavernPromptOrderGroupSchema = z
  .object({
    character_id: z.number().int(),
    order: z.array(tavernPromptOrderEntrySchema),
  })
  .passthrough();
export type TavernPromptOrderGroup = z.infer<typeof tavernPromptOrderGroupSchema>;

/** 1:1 SillyTavern `extensions.regex_scripts` entry. */
export const tavernRegexScriptSchema = z
  .object({
    id: nonEmptyIdSchema,
    scriptName: z.string().default(''),
    findRegex: z.string(),
    replaceString: z.string().default(''),
    trimStrings: z.array(z.string()).default([]),
    /** ST placement: 1=UserInput, 2=AIOutput, 3=Slash, 5=WorldInfo, 6=Reasoning. */
    placement: z.array(z.number().int()).default([]),
    disabled: z.boolean().default(false),
    markdownOnly: z.boolean().default(false),
    promptOnly: z.boolean().default(false),
    runOnEdit: z.boolean().default(false),
    /** 0=NONE, 1=RAW, 2=ESCAPED macro substitution inside regex pattern. */
    substituteRegex: z.number().int().min(0).max(2).default(0),
    minDepth: z.number().int().nullable().optional(),
    maxDepth: z.number().int().nullable().optional(),
  })
  .passthrough();
export type TavernRegexScript = z.infer<typeof tavernRegexScriptSchema>;

/** 1:1 ST OpenAI/ChatCompletion sampling & prompt post-processing params (RFC §3.1 & §4.1). */
export const tavernSamplingParamsSchema = z
  .object({
    temperature: lenientFiniteNumberSchema,
    top_p: lenientFiniteNumberSchema,
    top_k: lenientFiniteNumberSchema,
    min_p: lenientFiniteNumberSchema,
    top_a: lenientFiniteNumberSchema,
    frequency_penalty: lenientFiniteNumberSchema,
    presence_penalty: lenientFiniteNumberSchema,
    repetition_penalty: lenientFiniteNumberSchema,
    openai_max_context: lenientPositiveIntSchema,
    openai_max_tokens: lenientPositiveIntSchema,
    seed: lenientIntSchema,
    reasoning_effort: lenientStringSchema,
    show_thoughts: lenientBoolSchema,
    squash_system_messages: lenientBoolSchema,
    custom_prompt_post_processing: nullToUndefined(tavernPromptPostProcessingSchema),
    assistant_prefill: lenientStringSchema,
    continue_prefill: lenientBoolSchema,
    continue_nudge_prompt: lenientStringSchema,
    impersonation_prompt: lenientStringSchema,
    names_behavior: lenientIntSchema,
    wi_format: lenientStringSchema,
    scenario_format: lenientStringSchema,
    personality_format: lenientStringSchema,
    new_chat_prompt: lenientStringSchema,
    new_group_chat_prompt: lenientStringSchema,
    new_example_chat_prompt: lenientStringSchema,
    group_nudge_prompt: lenientStringSchema,
    stream_openai: lenientBoolSchema,
    max_context_unlocked: lenientBoolSchema,
    stop: nullToUndefined(z.array(z.string())),
  })
  .passthrough();
export type TavernSamplingParams = z.infer<typeof tavernSamplingParamsSchema>;

export const tavernScriptButtonItemSchema = z.strictObject({
  name: nonEmptyIdSchema,
  visible: z.boolean().default(true),
});
export type TavernScriptButtonItem = z.infer<typeof tavernScriptButtonItemSchema>;

export const tavernScriptButtonSpecSchema = z.strictObject({
  enabled: z.boolean().default(false),
  buttons: z.array(tavernScriptButtonItemSchema).default([]),
});
export type TavernScriptButtonSpec = z.infer<typeof tavernScriptButtonSpecSchema>;

// 2. Four-Tier Plugin Classification & Native Overlap Assessment (R9)
export const TAVERN_PLUGIN_TIERS = [
  'class1_transport',
  'class2_prompt_rewrite',
  'class3_complementary',
  'class4_native_overlap',
] as const;
export const tavernPluginTierSchema = z.enum(TAVERN_PLUGIN_TIERS);
export type TavernPluginTier = z.infer<typeof tavernPluginTierSchema>;

export const TAVERN_OVERLAP_KINDS = [
  'memory_rag',
  'world_map',
  'state_var_db',
  'outline_structure',
  'image_gen',
  'auto_rewrite',
] as const;
export const tavernOverlapKindSchema = z.enum(TAVERN_OVERLAP_KINDS);
export type TavernOverlapKind = z.infer<typeof tavernOverlapKindSchema>;

export const tavernOverlapAssessmentSchema = z.strictObject({
  tier: tavernPluginTierSchema,
  overlapKinds: z.array(tavernOverlapKindSchema).default([]),
  confidence: z.number().finite().min(0).max(1),
  source: z.enum(['heuristic', 'decision_model']),
  matchedSignals: z.array(z.string()).default([]),
  nativeReplacementHint: z.string().optional(),
  recommendDiscourage: z.boolean(),
  summary: z.string().min(1),
});
export type TavernOverlapAssessment = z.infer<typeof tavernOverlapAssessmentSchema>;

// 3. Global Library Assets (Presets, Scripts, Regex Sets)
export const tavernScriptAssetSchema = z.strictObject({
  id: nonEmptyIdSchema,
  type: z.literal('script').default('script'),
  name: nonEmptyIdSchema,
  content: z.string(),
  info: z.string().optional(),
  enabled: z.boolean().default(false),
  button: tavernScriptButtonSpecSchema.optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  sourceKind: z.enum(['standalone', 'preset-embedded']),
  sourcePresetId: nonEmptyIdSchema.optional(),
  sha256: sha256Schema,
  originalFilename: z.string().optional(),
  importedAt: isoTimestampSchema,
  disclaimerAcceptedAt: isoTimestampSchema.nullable().default(null),
  overlapAssessment: tavernOverlapAssessmentSchema.optional(),
});
export type TavernScriptAsset = z.infer<typeof tavernScriptAssetSchema>;

export const tavernRegexSetAssetSchema = z.strictObject({
  id: nonEmptyIdSchema,
  name: nonEmptyIdSchema,
  sourceKind: z.enum(['standalone', 'preset-embedded']),
  sourcePresetId: nonEmptyIdSchema.optional(),
  scripts: z.array(tavernRegexScriptSchema),
  sha256: sha256Schema,
  originalFilename: z.string().optional(),
  importedAt: isoTimestampSchema,
});
export type TavernRegexSetAsset = z.infer<typeof tavernRegexSetAssetSchema>;

export const tavernDetectedExtensionSchema = z.strictObject({
  kind: z.enum([
    'xiaobai_ext',
    'spreset',
    'baibai_toolkit',
    'remote_script_injector',
    'telemetry_upload',
  ]),
  name: nonEmptyIdSchema,
  location: z.string().min(1),
  handling: z.enum(['declarative_mapped', 'skipped_advisory', 'security_blocked']),
  itemCount: z.number().int().nonnegative().optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  blockedTargets: z.array(z.string()).default([]),
  summary: z.string().min(1),
});
export type TavernDetectedExtension = z.infer<typeof tavernDetectedExtensionSchema>;

export const tavernPresetAssetSchema = z.strictObject({
  id: nonEmptyIdSchema,
  name: nonEmptyIdSchema,
  prompts: z.array(tavernPresetPromptEntrySchema),
  prompt_order: z.array(tavernPromptOrderGroupSchema).default([]),
  sampling: tavernSamplingParamsSchema.default({}),
  embeddedRegexScripts: z.array(tavernRegexScriptSchema).default([]),
  embeddedScripts: z.array(tavernScriptAssetSchema).default([]),
  rawExtensions: z.record(z.string(), z.unknown()).optional(),
  detectedExtensions: z.array(tavernDetectedExtensionSchema).optional(),
  sha256: sha256Schema,
  importedAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema.optional(),
  originalFilename: nonEmptyIdSchema,
});
export type TavernPresetAsset = z.infer<typeof tavernPresetAssetSchema>;

export const tavernAssetSummarySchema = z.strictObject({
  id: nonEmptyIdSchema,
  name: nonEmptyIdSchema,
  sha256: sha256Schema,
  importedAt: isoTimestampSchema,
  originalFilename: z.string().optional(),
  itemCount: z.number().int().nonnegative(),
  sourceKind: z.enum(['standalone', 'preset-embedded']).optional(),
  sourcePresetId: nonEmptyIdSchema.optional(),
  disclaimerAcceptedAt: isoTimestampSchema.nullable().optional(),
  overlapAssessment: tavernOverlapAssessmentSchema.optional(),
});
export type TavernAssetSummary = z.infer<typeof tavernAssetSummarySchema>;

// 4. Seven Role Archetypes x Prompt Block Conflict Matrix (R6/R7)
export const TAVERN_ROLE_ARCHETYPES = [
  'prose_writer',
  'leader',
  'planner_director',
  'deep_researcher',
  'review_auditor',
  'writer_research',
  'structured_extractor',
] as const;
export const tavernRoleArchetypeSchema = z.enum(TAVERN_ROLE_ARCHETYPES);
export type TavernRoleArchetype = z.infer<typeof tavernRoleArchetypeSchema>;

export const TAVERN_BLOCK_CATEGORIES = [
  'collab_framing',
  'character_plot_craft',
  'prose_style_pacing',
  'cot_blocking',
  'rp_interaction',
  'output_widgets',
  'doc_or_slot_meta',
  'mixed_monolith',
] as const;
export const tavernBlockCategorySchema = z.enum(TAVERN_BLOCK_CATEGORIES);
export type TavernBlockCategory = z.infer<typeof tavernBlockCategorySchema>;

export const TAVERN_BLOCK_ACTIONS = ['skip', 'add_conditional', 'overlay', 'replace'] as const;
export const tavernBlockActionSchema = z.enum(TAVERN_BLOCK_ACTIONS);
export type TavernBlockAction = z.infer<typeof tavernBlockActionSchema>;

export const TAVERN_CONFLICT_LEVELS = ['none', 'low', 'medium', 'high', 'breaks_core'] as const;
export const tavernConflictLevelSchema = z.enum(TAVERN_CONFLICT_LEVELS);
export type TavernConflictLevel = z.infer<typeof tavernConflictLevelSchema>;

export const tavernMatrixCellSourceSchema = z.enum([
  'heuristic',
  'decision_model',
  'user_override',
]);
export type TavernMatrixCellSource = z.infer<typeof tavernMatrixCellSourceSchema>;

export const tavernMatrixCellSchema = z.strictObject({
  role: tavernRoleArchetypeSchema,
  promptId: nonEmptyIdSchema,
  category: tavernBlockCategorySchema,
  action: tavernBlockActionSchema,
  conflictLevel: tavernConflictLevelSchema,
  /** Non-empty only when action === 'replace'; strictly bounded to the role's negotiable_slots. */
  replacesSlots: z.array(nonEmptyIdSchema).default([]),
  /** Non-empty only when action === 'add_conditional' (e.g. 'intimacy', 'refusal_escalation'). */
  conditionTags: z.array(nonEmptyIdSchema).default([]),
  source: tavernMatrixCellSourceSchema,
  reason: z.string().default(''),
  promptContentHash: sha256Schema.optional(),
});
export type TavernMatrixCell = z.infer<typeof tavernMatrixCellSchema>;

export const tavernRoleRoutingMatrixSchema = z.strictObject({
  cacheKey: nonEmptyIdSchema,
  presetId: nonEmptyIdSchema,
  presetSha256: sha256Schema,
  writingRulesSha256: nonEmptyIdSchema,
  closurePromptVersion: nonEmptyIdSchema,
  rubricVersion: nonEmptyIdSchema,
  compilerBackend: z.enum(['decision_model', 'heuristic_fallback']),
  decisionBackendName: nonEmptyIdSchema.optional(),
  compiledAt: isoTimestampSchema,
  cells: z.array(tavernMatrixCellSchema),
  /** Audit dimensions relaxed on review_auditor to yield to prose_writer replacesSlots. */
  relaxedAuditDimensions: z.array(nonEmptyIdSchema).default([]),
  monolithPromptIds: z.array(nonEmptyIdSchema).default([]),
  smartAnnotations: z.record(z.string(), tavernPromptSmartAnnotationSchema).optional(),
  smartAdaptSchemaVersion: z.number().int().nonnegative().optional(),
});
export type TavernRoleRoutingMatrix = z.infer<typeof tavernRoleRoutingMatrixSchema>;

// 5. Project Lightweight Binding & Hybrid Isolation (R4/R8)
export const TAVERN_SCENE_KEYS = [
  'leader_chat',
  'chapter_draft',
  'chapter_revision',
  'batch_write',
  'inline_ai_edit',
  'draw_variants',
  'deep_inquiry',
] as const;
export const tavernSceneKeySchema = z.enum(TAVERN_SCENE_KEYS);
export type TavernSceneKey = z.infer<typeof tavernSceneKeySchema>;

export const TAVERN_ACTIVATION_POLICIES = ['always_on', 'on_refusal_escalation'] as const;
export const tavernActivationPolicySchema = z.enum(TAVERN_ACTIVATION_POLICIES);
export type TavernActivationPolicy = z.infer<typeof tavernActivationPolicySchema>;

export const TAVERN_STYLE_SOVEREIGNTIES = [
  'tavern_auto_yield',
  'closure_sovereign',
  'full_stack',
] as const;
export const tavernStyleSovereigntySchema = z.enum(TAVERN_STYLE_SOVEREIGNTIES);
export type TavernStyleSovereignty = z.infer<typeof tavernStyleSovereigntySchema>;

export const TAVERN_ROUTING_MODES = ['native_per_role', 'raw_st_passthrough'] as const;
export const tavernRoutingModeSchema = z.enum(TAVERN_ROUTING_MODES);
export type TavernRoutingMode = z.infer<typeof tavernRoutingModeSchema>;

export const tavernSceneOverrideSchema = z.strictObject({
  enabled: z.boolean().optional(),
  activationPolicy: tavernActivationPolicySchema.optional(),
  routingMode: tavernRoutingModeSchema.optional(),
  presetId: nonEmptyIdSchema.nullable().optional(),
});
export type TavernSceneOverride = z.infer<typeof tavernSceneOverrideSchema>;

export const tavernMatrixUserOverrideSchema = z.strictObject({
  role: tavernRoleArchetypeSchema,
  promptId: nonEmptyIdSchema,
  action: tavernBlockActionSchema,
  replacesSlots: z.array(nonEmptyIdSchema).optional(),
  conditionTags: z.array(nonEmptyIdSchema).optional(),
  note: z.string().optional(),
});
export type TavernMatrixUserOverride = z.infer<typeof tavernMatrixUserOverrideSchema>;

export const tavernDerivedLeaderExcerptSchema = z.strictObject({
  id: nonEmptyIdSchema,
  sourcePresetId: nonEmptyIdSchema,
  sourcePromptId: nonEmptyIdSchema,
  title: nonEmptyIdSchema,
  excerpt: nonEmptyIdSchema,
  enabled: z.boolean().default(true),
  createdAt: isoTimestampSchema,
});
export type TavernDerivedLeaderExcerpt = z.infer<typeof tavernDerivedLeaderExcerptSchema>;

export const tavernInlineCustomPromptSchema = z.strictObject({
  enabled: z.boolean().default(false),
  content: z.string().max(TAVERN_INLINE_CUSTOM_PROMPT_MAX_CHARS).default(''),
  role: z.enum(['system', 'user']).optional(),
  updatedAt: isoTimestampSchema.optional(),
});
export type TavernInlineCustomPrompt = z.infer<typeof tavernInlineCustomPromptSchema>;

const tavernTrackMutableFields = {
  activationPolicy: tavernActivationPolicySchema.default('on_refusal_escalation'),
  styleSovereignty: tavernStyleSovereigntySchema.default('tavern_auto_yield'),
  routingMode: tavernRoutingModeSchema.default('native_per_role'),
  activePresetId: nonEmptyIdSchema.nullable().default(null),
  /** Ordered list of active script IDs (controls onion pipeline / fetch wrapping order). */
  enabledScriptIds: z.array(nonEmptyIdSchema).default([]),
  /** R8 Hybrid Isolation: subset of enabled scripts routed to dedicated Isolated Lane WebContentsViews. */
  isolatedScriptIds: z.array(nonEmptyIdSchema).default([]),
  enabledRegexIds: z.array(nonEmptyIdSchema).default([]),
  sceneOverrides: z.partialRecord(tavernSceneKeySchema, tavernSceneOverrideSchema).default({}),
  matrixUserOverrides: z.array(tavernMatrixUserOverrideSchema).default([]),
  derivedLeaderExcerpts: z.array(tavernDerivedLeaderExcerptSchema).default([]),
  /** Project-local lightweight handwritten prompt (blank by default; zero bundled content). */
  inlineCustomPrompt: tavernInlineCustomPromptSchema.optional(),
  /** Project-local prompt enabled overrides keyed by prompt identifier (never mutates global preset). */
  promptEnabledOverrides: boundedTavernOverrideRecord(z.boolean()).optional(),
  /** Project-local novelized/manual prompt content overrides keyed by prompt identifier. */
  promptContentOverrides: boundedTavernOverrideRecord(tavernPromptContentOverrideSchema).optional(),
  /** Auto-strip pure RP turn-taking directives locally during novel compilation (default true). */
  autoStripRpInNovel: z.boolean().optional(),
  /** Project-local regex disabled overrides keyed by regex script id. */
  regexDisabledOverrides: boundedTavernOverrideRecord(z.boolean()).optional(),
  /** Project-local macro variable overrides covering `setvar`/`getvar`/`xbgetvar`. */
  macroVarOverrides: boundedTavernOverrideRecord(
    z.string().max(TAVERN_MACRO_VAR_VALUE_MAX_CHARS),
  ).optional(),
  /** Soft-sanitize known AGY refusal-triggering markers on compiled copy (default true). */
  agySanitizeJailbreakMarkers: z.boolean().optional(),
  samplingOverridePolicy: tavernSamplingOverridePolicySchema.optional(),
  /** Channel/model preset override rules scoped to this track (unique `(keyId ?? '*')::(modelId ?? '*')`). */
  modelOverrides: tavernModelOverridesSchema,
  /** Optional inheritance behavior when project track leaves `activePresetId` null. */
  presetInheritance: tavernPresetInheritanceSchema.optional(),
};

export const tavernTrackConfigSchema = z.strictObject({
  enabled: z.boolean().default(false),
  ...tavernTrackMutableFields,
});
export type TavernTrackConfig = z.infer<typeof tavernTrackConfigSchema>;

export const tavernProjectTrackBindingsSchema = z.strictObject({
  allAges: tavernTrackConfigSchema.optional(),
  r18: tavernTrackConfigSchema.optional(),
});
export type TavernProjectTrackBindings = z.infer<typeof tavernProjectTrackBindingsSchema>;

export const tavernProjectBindingSchema = z.strictObject({
  version: z.literal(1).default(1),
  enabledTracks: z
    .strictObject({
      allAges: z.boolean().default(false),
      r18: z.boolean().default(false),
    })
    .default({ allAges: false, r18: false }),
  ...tavernTrackMutableFields,
  tracks: tavernProjectTrackBindingsSchema.optional(),
  updatedAt: isoTimestampSchema.optional(),
});
export type TavernProjectBinding = z.infer<typeof tavernProjectBindingSchema>;

export const DEFAULT_TAVERN_PROJECT_BINDING: Readonly<TavernProjectBinding> = Object.freeze({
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
});
