import { z } from 'zod';

/**
 * Schema version for decision-model smart prompt adaptation annotations.
 * Version 3 introduces ST-native Layer 1 structural classification (`st_system_slot`,
 * `st_native_slot`, paired XML boundaries), minimal Layer 2 engineering guardrails
 * (`pending_analysis`), and unified single-pass Layer 3 incremental persistence.
 */
export const TAVERN_SMART_ADAPT_SCHEMA_VERSION = 3 as const;

const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/, 'Expected lowercase 64-char hex sha256');
const nonEmptyIdSchema = z.string().trim().min(1);

export const TAVERN_PROMPT_FUNCTIONAL_CATEGORIES = [
  'jailbreak_collab',
  'prose_style',
  'pov_perspective',
  'length_pacing',
  'craft_plot',
  'cot_structure',
  'output_widget',
  'rp_only',
  'xml_shell',
  'st_marker',
  'st_system_slot',
  'broken_extension',
  'note_comment',
  'general_instruction',
] as const;
export const tavernPromptFunctionalCategorySchema = z.enum(TAVERN_PROMPT_FUNCTIONAL_CATEGORIES);
export type TavernPromptFunctionalCategory = z.infer<typeof tavernPromptFunctionalCategorySchema>;

export const TAVERN_PROMPT_EFFECTIVENESS_VALUES = [
  'effective',
  'needs_novelize',
  'recommend_disable',
  'inert_marker',
  'st_native_slot',
  'pending_analysis',
  'inert_extension',
  'inert_shell',
  'detached',
] as const;
export const tavernPromptEffectivenessSchema = z.enum(TAVERN_PROMPT_EFFECTIVENESS_VALUES);
export type TavernPromptEffectiveness = z.infer<typeof tavernPromptEffectivenessSchema>;

/** Per-entry semantic classification & non-destructive recommendation (never mutates preset). */
export const tavernPromptSmartAnnotationSchema = z.strictObject({
  identifier: nonEmptyIdSchema,
  functionalCategory: tavernPromptFunctionalCategorySchema,
  effectiveness: tavernPromptEffectivenessSchema,
  recommendedEnabled: z.boolean().optional(),
  exclusiveGroupId: nonEmptyIdSchema.optional(),
  reason: z.string().min(1),
  source: z.enum(['decision_model', 'heuristic', 'st_native']),
});
export type TavernPromptSmartAnnotation = z.infer<typeof tavernPromptSmartAnnotationSchema>;

/** User-confirmed prompt toggle recommendation applied to current track's `promptEnabledOverrides`. */
export const tavernSmartRecommendationItemSchema = z.strictObject({
  identifier: nonEmptyIdSchema,
  enabled: z.boolean(),
});
export type TavernSmartRecommendationItem = z.infer<typeof tavernSmartRecommendationItemSchema>;

export const tavernDryRunEntryStatusSchema = z.enum([
  'active',
  'disabled',
  'empty_marker',
  'pruned_xml_shell',
  'detached',
  'skipped_trigger',
]);
export type TavernDryRunEntryStatus = z.infer<typeof tavernDryRunEntryStatusSchema>;

export const tavernDryRunMarkerSourceSchema = z.strictObject({
  marker: nonEmptyIdSchema,
  label: z.string().min(1),
  hasData: z.boolean(),
  charCount: z.number().int().nonnegative(),
  tokenCount: z.number().int().nonnegative(),
  preview: z.string().default(''),
});
export type TavernDryRunMarkerSource = z.infer<typeof tavernDryRunMarkerSourceSchema>;

export const tavernDryRunEntrySchema = z.strictObject({
  identifier: nonEmptyIdSchema,
  name: z.string().default(''),
  role: z.enum(['system', 'user', 'assistant']).optional(),
  enabled: z.boolean(),
  isMarker: z.boolean(),
  inPromptOrder: z.boolean(),
  status: tavernDryRunEntryStatusSchema,
  realTokens: z.number().int().nonnegative(),
  estimatedTokens: z.number().int().nonnegative().optional(),
  charCount: z.number().int().nonnegative(),
  mappedSourceLabel: z.string().optional(),
  previewText: z.string().default(''),
  annotation: tavernPromptSmartAnnotationSchema.optional(),
});
export type TavernDryRunEntry = z.infer<typeof tavernDryRunEntrySchema>;

export const tavernDryRunCompiledMessageSchema = z.strictObject({
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  tokens: z.number().int().nonnegative(),
  zone: z.enum(['static_prefix', 'dynamic_in_chat', 'chat_history', 'post_history']),
  sourceIdentifiers: z.array(z.string()),
  previewText: z.string().default(''),
});
export type TavernDryRunCompiledMessage = z.infer<typeof tavernDryRunCompiledMessageSchema>;

export const tavernDryRunPresetResultSchema = z.strictObject({
  presetId: nonEmptyIdSchema,
  presetSha256: sha256Schema,
  track: z.enum(['all_ages', 'r18']),
  selectedOrderCharacterId: z.number().int().nullable(),
  totalTokens: z.number().int().nonnegative(),
  staticPrefixTokens: z.number().int().nonnegative(),
  dynamicTokens: z.number().int().nonnegative(),
  chatHistoryTokens: z.number().int().nonnegative(),
  focusCharName: z.string().optional(),
  userPersonaName: z.string().optional(),
  hasProjectContext: z.boolean().optional(),
  entries: z.array(tavernDryRunEntrySchema),
  markerSources: z.array(tavernDryRunMarkerSourceSchema),
  compiledMessages: z.array(tavernDryRunCompiledMessageSchema),
  prunedXmlShellIds: z.array(z.string()).default([]),
  unresolvedMacroVars: z.array(z.string()).default([]),
});
export type TavernDryRunPresetResult = z.infer<typeof tavernDryRunPresetResultSchema>;

export const tavernMatrixProgressStatusSchema = z.enum([
  'running',
  'completed',
  'failed',
  'cancelled',
]);
export type TavernMatrixProgressStatus = z.infer<typeof tavernMatrixProgressStatusSchema>;

export const tavernMatrixCompileStatusSchema = z.enum([
  'decision_full',
  'decision_partial',
  'heuristic_only',
]);
export type TavernMatrixCompileStatus = z.infer<typeof tavernMatrixCompileStatusSchema>;

/** Optional smart-adapt & observability metadata attached to `TavernRoleRoutingMatrix` snapshots. */
export const tavernRoleRoutingMatrixSmartFields = {
  smartAnnotations: z.record(z.string(), tavernPromptSmartAnnotationSchema).optional(),
  smartAdaptSchemaVersion: z.number().int().nonnegative().optional(),
  decisionEntryCount: z.number().int().nonnegative().optional(),
  fallbackEntryCount: z.number().int().nonnegative().optional(),
  compileStatus: tavernMatrixCompileStatusSchema.optional(),
  lastCompileErrorCode: z.string().optional(),
};

/** Background streaming smart-compile progress pushed over existing `tavern-compat:event`. */
export const tavernMatrixProgressEventSchema = z.strictObject({
  type: z.literal('matrix_progress'),
  kind: z.literal('matrix_progress').default('matrix_progress'),
  runId: nonEmptyIdSchema.optional(),
  phase: z.enum(['matrix', 'annotations', 'unified']).optional(),
  presetId: nonEmptyIdSchema,
  presetSha256: sha256Schema,
  status: tavernMatrixProgressStatusSchema,
  completedEntries: z.number().int().nonnegative(),
  totalEntries: z.number().int().nonnegative(),
  backend: z.enum(['decision_model', 'heuristic_fallback']),
  updatedEntryId: nonEmptyIdSchema.optional(),
  updatedAnnotation: tavernPromptSmartAnnotationSchema.optional(),
  error: z.string().optional(),
});
export type TavernMatrixProgressEvent = z.infer<typeof tavernMatrixProgressEventSchema>;
