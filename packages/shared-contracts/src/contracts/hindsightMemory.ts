import { z } from 'zod';

/**
 * Native Closure Hindsight Memory Engine Contracts (Wave 19A).
 *
 * Clean-room TypeScript/Zod contracts inspired by Hindsight v1.3.1 (MIT)
 * with native support for permanent author opinion retention, conflict
 * supersession timelines, bounded O(1) mental models, self-revision
 * autonomous craft evolution, and dual-track (general / adult_only) isolation.
 */

export const HINDSIGHT_FACT_TYPES = ['world', 'experience', 'observation'] as const;
export const hindsightFactTypeSchema = z.enum(HINDSIGHT_FACT_TYPES);
export type HindsightFactType = z.infer<typeof hindsightFactTypeSchema>;

export const HINDSIGHT_SOURCES = [
  'author_explicit',
  'author_edit_diff',
  'self_revision_lesson',
  'opening_arena_feedback',
  'system_reflect',
] as const;
export const hindsightSourceSchema = z.enum(HINDSIGHT_SOURCES);
export type HindsightSource = z.infer<typeof hindsightSourceSchema>;

export const HINDSIGHT_DOMAINS = [
  'prose_style',
  'narrative_craft',
  'character_voice',
  'world_canon',
  'opening_hook',
  'global_habit',
  'author_taste',
] as const;
export const hindsightDomainSchema = z.enum(HINDSIGHT_DOMAINS);
export type HindsightDomain = z.infer<typeof hindsightDomainSchema>;

export const HINDSIGHT_SCOPES = ['chapter', 'project', 'global'] as const;
export const hindsightScopeSchema = z.enum(HINDSIGHT_SCOPES);
export type HindsightScope = z.infer<typeof hindsightScopeSchema>;

export const HINDSIGHT_RATING_SCOPES = ['general', 'adult_only'] as const;
export const hindsightRatingScopeSchema = z.enum(HINDSIGHT_RATING_SCOPES);
export type HindsightRatingScope = z.infer<typeof hindsightRatingScopeSchema>;

export const HINDSIGHT_MEMORY_STATUSES = ['active', 'superseded', 'retracted'] as const;
export const hindsightMemoryStatusSchema = z.enum(HINDSIGHT_MEMORY_STATUSES);
export type HindsightMemoryStatus = z.infer<typeof hindsightMemoryStatusSchema>;

export const HINDSIGHT_LINK_TYPES = [
  'entity',
  'temporal',
  'semantic',
  'causal',
  'supersedes',
] as const;
export const hindsightLinkTypeSchema = z.enum(HINDSIGHT_LINK_TYPES);
export type HindsightLinkType = z.infer<typeof hindsightLinkTypeSchema>;

export const HINDSIGHT_MENTAL_MODEL_KEYS = [
  'prose_charter',
  'narrative_craft_charter',
  'character_voice_charter',
  'craft_evolution_ledger',
] as const;
export const hindsightMentalModelKeySchema = z.enum(HINDSIGHT_MENTAL_MODEL_KEYS);
export type HindsightMentalModelKey = z.infer<typeof hindsightMentalModelKeySchema>;

/** Author sovereignty priority hierarchy: author_explicit > opening_arena_feedback > author_edit_diff > self_revision_lesson > system_reflect. */
export const HINDSIGHT_SOURCE_PRIORITY: Readonly<Record<HindsightSource, number>> = Object.freeze({
  author_explicit: 100,
  opening_arena_feedback: 85,
  author_edit_diff: 70,
  self_revision_lesson: 40,
  system_reflect: 30,
});

export const hindsightMemoryUnitSchema = z.object({
  unitId: z.string().min(1),
  factType: hindsightFactTypeSchema,
  source: hindsightSourceSchema,
  domain: hindsightDomainSchema,
  scope: hindsightScopeSchema,
  ratingScope: hindsightRatingScopeSchema,
  chapterId: z.string().min(1).nullable(),
  entityRefs: z.array(z.string().min(1)),
  canonicalKey: z.string().min(1),
  content: z.string().min(1),
  positiveReplacement: z.string().min(1).nullable(),
  status: hindsightMemoryStatusSchema,
  proofCount: z.number().int().min(1),
  confidence: z.number().min(0).max(1),
  evidenceIds: z.array(z.string().min(1)),
  supersededBy: z.string().min(1).nullable(),
  locked: z.boolean(),
  patternSignature: z.string().min(1).nullable().optional(),
  avgCounterfactualDelta: z.number().nullable().optional(),
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
});
export type HindsightMemoryUnit = z.infer<typeof hindsightMemoryUnitSchema>;

export const hindsightMemoryLinkSchema = z.object({
  linkId: z.string().min(1),
  fromUnitId: z.string().min(1),
  toUnitId: z.string().min(1),
  linkType: hindsightLinkTypeSchema,
  weight: z.number().min(0).max(10),
  entityRef: z.string().min(1).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  createdAtMs: z.number().int().nonnegative(),
});
export type HindsightMemoryLink = z.infer<typeof hindsightMemoryLinkSchema>;

export const hindsightDirectiveSchema = z.object({
  directiveId: z.string().min(1),
  unitId: z.string().min(1).nullable(),
  domain: hindsightDomainSchema,
  scope: hindsightScopeSchema,
  ratingScope: hindsightRatingScopeSchema,
  chapterId: z.string().min(1).nullable(),
  entityRefs: z.array(z.string().min(1)),
  canonicalKey: z.string().min(1),
  content: z.string().min(1),
  positiveReplacement: z.string().min(1).nullable(),
  source: hindsightSourceSchema,
  priority: z.number().int().min(0).max(1000),
  status: hindsightMemoryStatusSchema,
  supersededBy: z.string().min(1).nullable(),
  locked: z.boolean(),
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
});
export type HindsightDirective = z.infer<typeof hindsightDirectiveSchema>;

export const hindsightMentalModelSchema = z.object({
  modelKey: hindsightMentalModelKeySchema,
  ratingScope: hindsightRatingScopeSchema,
  markdown: z.string(),
  basedOnUnitIds: z.array(z.string().min(1)),
  tokenEstimate: z.number().int().nonnegative(),
  dirty: z.boolean(),
  version: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
});
export type HindsightMentalModel = z.infer<typeof hindsightMentalModelSchema>;

export const authorOpinionReceiptPillSchema = z.object({
  receiptId: z.string().min(1),
  unitId: z.string().min(1),
  directiveId: z.string().min(1).nullable(),
  domain: hindsightDomainSchema,
  scope: hindsightScopeSchema,
  ratingScope: hindsightRatingScopeSchema,
  source: hindsightSourceSchema,
  summary: z.string().min(1),
  supersededCount: z.number().int().nonnegative(),
  retractable: z.boolean(),
  createdAtMs: z.number().int().nonnegative(),
});
export type AuthorOpinionReceiptPill = z.infer<typeof authorOpinionReceiptPillSchema>;

export const hindsightRetainInputSchema = z.object({
  content: z.string().min(1),
  positiveReplacement: z.string().min(1).nullable().optional(),
  factType: hindsightFactTypeSchema.optional(),
  source: hindsightSourceSchema,
  domain: hindsightDomainSchema,
  scope: hindsightScopeSchema.optional(),
  ratingScope: hindsightRatingScopeSchema.optional(),
  chapterId: z.string().min(1).nullable().optional(),
  entityRefs: z.array(z.string().min(1)).optional(),
  canonicalKey: z.string().min(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
  evidenceIds: z.array(z.string().min(1)).optional(),
  locked: z.boolean().optional(),
  asDirective: z.boolean().optional(),
  priority: z.number().int().min(0).max(1000).optional(),
  patternSignature: z.string().min(1).nullable().optional(),
  avgCounterfactualDelta: z.number().nullable().optional(),
  causalFromUnitIds: z.array(z.string().min(1)).optional(),
  embedding: z.array(z.number().finite()).optional(),
  allowOverwriteLocked: z.boolean().optional(),
});
export type HindsightRetainInput = z.infer<typeof hindsightRetainInputSchema>;

export const hindsightRetainResultSchema = z.object({
  unit: hindsightMemoryUnitSchema,
  directive: hindsightDirectiveSchema.nullable(),
  supersededUnitIds: z.array(z.string().min(1)),
  supersededDirectiveIds: z.array(z.string().min(1)),
  createdLinks: z.array(hindsightMemoryLinkSchema),
  redactedSecretsCount: z.number().int().nonnegative(),
  markedDirtyModels: z.array(hindsightMentalModelKeySchema),
  receipt: authorOpinionReceiptPillSchema,
});
export type HindsightRetainResult = z.infer<typeof hindsightRetainResultSchema>;

export const hindsightRecalledUnitSchema = z.object({
  unit: hindsightMemoryUnitSchema,
  origin: z.enum(['project', 'global']),
  score: z.number(),
  channels: z.array(z.enum(['vector', 'fts', 'graph', 'scope_recency', 'rerank'])),
  vectorScore: z.number().optional(),
  ftsScore: z.number().optional(),
  graphScore: z.number().optional(),
  rerankScore: z.number().optional(),
});
export type HindsightRecalledUnit = z.infer<typeof hindsightRecalledUnitSchema>;

export const hindsightRecallInputSchema = z.object({
  query: z.string().optional(),
  chapterId: z.string().min(1).nullable().optional(),
  presentEntityIds: z.array(z.string().min(1)).optional(),
  domains: z.array(hindsightDomainSchema).optional(),
  scopes: z.array(hindsightScopeSchema).optional(),
  effectiveAllowAdult: z.boolean(),
  topK: z.number().int().min(1).max(100).optional(),
  includeGlobal: z.boolean().optional(),
  includeMentalModels: z.boolean().optional(),
  includeDirectives: z.boolean().optional(),
  queryEmbedding: z.array(z.number().finite()).optional(),
  maxChars: z.number().int().min(100).max(50_000).optional(),
});
export type HindsightRecallInput = z.infer<typeof hindsightRecallInputSchema>;

export const hindsightRecallDiagnosticsSchema = z.object({
  sandboxShortCircuited: z.boolean(),
  vectorBackend: z.enum(['sqlite-vec', 'js-cosine-fallback', 'disabled']),
  vectorHits: z.number().int().nonnegative(),
  ftsHits: z.number().int().nonnegative(),
  graphHits: z.number().int().nonnegative(),
  rerankApplied: z.boolean(),
  projectUnitsScanned: z.number().int().nonnegative(),
  globalUnitsScanned: z.number().int().nonnegative(),
});
export type HindsightRecallDiagnostics = z.infer<typeof hindsightRecallDiagnosticsSchema>;

export const hindsightRecallResultSchema = z.object({
  directives: z.array(hindsightDirectiveSchema),
  mentalModels: z.array(hindsightMentalModelSchema),
  recalledUnits: z.array(hindsightRecalledUnitSchema),
  diagnostics: hindsightRecallDiagnosticsSchema,
});
export type HindsightRecallResult = z.infer<typeof hindsightRecallResultSchema>;

export const hindsightReflectInputSchema = z.object({
  modelKeys: z.array(hindsightMentalModelKeySchema).optional(),
  ratingScopes: z.array(hindsightRatingScopeSchema).optional(),
  forceRebuild: z.boolean().optional(),
  maxTokensPerModel: z.number().int().min(100).max(1000).optional(),
  includeGlobal: z.boolean().optional(),
});
export type HindsightReflectInput = z.infer<typeof hindsightReflectInputSchema>;

export const hindsightReflectResultSchema = z.object({
  rebuiltModels: z.array(hindsightMentalModelSchema),
  skippedModels: z.array(hindsightMentalModelKeySchema),
  consolidatedCount: z.number().int().nonnegative(),
});
export type HindsightReflectResult = z.infer<typeof hindsightReflectResultSchema>;

export const hindsightRetractInputSchema = z.object({
  unitId: z.string().min(1).optional(),
  directiveId: z.string().min(1).optional(),
  reason: z.string().max(500).optional(),
  recordAntiRelearnTombstone: z.boolean().optional(),
  restoreSupersededId: z.string().min(1).optional(),
});
export type HindsightRetractInput = z.infer<typeof hindsightRetractInputSchema>;

export const hindsightRetractResultSchema = z.object({
  retractedUnitIds: z.array(z.string().min(1)),
  retractedDirectiveIds: z.array(z.string().min(1)),
  recordedFingerprints: z.array(z.string().min(1)),
  rebuiltMentalModels: z.array(hindsightMentalModelKeySchema),
  restoredUnitIds: z.array(z.string().min(1)),
  restoredDirectiveIds: z.array(z.string().min(1)),
});
export type HindsightRetractResult = z.infer<typeof hindsightRetractResultSchema>;

export const selfRevisionLessonInputSchema = z.object({
  defectKind: z.string().min(1),
  patternSignature: z.string().min(1),
  domain: hindsightDomainSchema.optional(),
  summary: z.string().min(1).optional(),
  beforeExcerpt: z.string().min(1),
  afterExcerpt: z.string().min(1),
  positiveReplacement: z.string().min(1).nullable().optional(),
  counterfactualDelta: z.number().finite(),
  verifiedImproved: z.boolean(),
  chapterId: z.string().min(1).nullable().optional(),
  entityRefs: z.array(z.string().min(1)).optional(),
  ratingScope: hindsightRatingScopeSchema.optional(),
  evidenceId: z.string().min(1).optional(),
  embedding: z.array(z.number().finite()).optional(),
});
export type SelfRevisionLessonInput = z.infer<typeof selfRevisionLessonInputSchema>;

export const selfRevisionLessonOutcomeSchema = z.enum([
  'skipped_retracted_fingerprint',
  'skipped_unverified',
  'skipped_locked_conflict',
  'recorded_experience',
  'promoted_observation',
  'promoted_charter',
]);
export type SelfRevisionLessonOutcome = z.infer<typeof selfRevisionLessonOutcomeSchema>;

export const selfRevisionLessonResultSchema = z.object({
  outcome: selfRevisionLessonOutcomeSchema,
  unit: hindsightMemoryUnitSchema.nullable(),
  proofCount: z.number().int().nonnegative(),
  avgCounterfactualDelta: z.number(),
  rebuiltModels: z.array(hindsightMentalModelKeySchema),
  receipt: authorOpinionReceiptPillSchema.nullable(),
});
export type SelfRevisionLessonResult = z.infer<typeof selfRevisionLessonResultSchema>;

export const hindsightPromoteScopeInputSchema = z.object({
  unitId: z.string().min(1),
  targetScope: hindsightScopeSchema,
  chapterId: z.string().min(1).nullable().optional(),
});
export type HindsightPromoteScopeInput = z.infer<typeof hindsightPromoteScopeInputSchema>;

export const hindsightPromoteScopeResultSchema = z.object({
  unit: hindsightMemoryUnitSchema,
  directive: hindsightDirectiveSchema.nullable(),
  promotedToGlobal: z.boolean(),
  rebuiltModels: z.array(hindsightMentalModelKeySchema),
});
export type HindsightPromoteScopeResult = z.infer<typeof hindsightPromoteScopeResultSchema>;

export const compiledAuthorOpinionsBlockSchema = z.object({
  markdown: z.string(),
  charCount: z.number().int().nonnegative(),
  tokenEstimate: z.number().int().nonnegative(),
  truncated: z.boolean(),
  effectiveAllowAdult: z.boolean(),
  activeDirectiveIds: z.array(z.string().min(1)),
  includedMentalModelKeys: z.array(hindsightMentalModelKeySchema),
  recalledUnitIds: z.array(z.string().min(1)),
  fromGlobalCount: z.number().int().nonnegative(),
  fromProjectCount: z.number().int().nonnegative(),
  sandboxShortCircuited: z.boolean(),
});
export type CompiledAuthorOpinionsBlock = z.infer<typeof compiledAuthorOpinionsBlockSchema>;
