import { z } from 'zod';
import { craftTeachingAnchorSchema } from './closure-craft-card';
import { deconUnitErrorKindSchema } from './deconScope';

const JOB_ID_PATTERN = /^decon-[0-9a-f]{12}$/;
const MATERIAL_ID_PATTERN = /^mat-[0-9a-f]{12}$/;
const MATERIAL_REF_PATTERN = /^(global|project:[0-9]{5}):mat-[0-9a-f]{12}$/;
const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

const entityTypeSchema = z.enum(['person', 'place', 'item', 'organization', 'concept']);
const canonDomainSchema = z.enum([
  'world',
  'rule',
  'character',
  'tone',
  'timeline',
  'relationship',
]);
const passStatusSchema = z.enum([
  'pending',
  'running',
  'done',
  'failed',
  'capped',
  'skipped_error',
]);
const str = z.string().min(1);
const nonNegInt = z.number().int().nonnegative();
const okFalseBranch = z.object({ ok: z.literal(false), error: str, message: str });

export const DECON_QUERY_SLICE_MAX_LIMIT = 100 as const;

export const DECON_ENTITY_OVERRIDE_OPS = ['rename', 'alias_patch', 'merge_into', 'ignore'] as const;
export type DeconEntityOverrideOp = (typeof DECON_ENTITY_OVERRIDE_OPS)[number];
export const deconEntityOverrideOpSchema = z.enum(DECON_ENTITY_OVERRIDE_OPS);

export const deconEntityOverrideSchema = z.object({
  overrideId: str,
  materialRef: z.string().regex(MATERIAL_REF_PATTERN),
  sourceCanonical: str,
  op: deconEntityOverrideOpSchema,
  targetName: str.nullable().optional(),
  targetType: entityTypeSchema.nullable().optional(),
  addAliases: z.array(str).default([]),
  removeAliases: z.array(str).default([]),
  note: z.string().max(400).nullable().optional(),
  updatedAt: str,
});
export type DeconEntityOverride = z.infer<typeof deconEntityOverrideSchema>;

export const deconEntityOverrideStateSchema = z.object({
  overridden: z.boolean(),
  op: deconEntityOverrideOpSchema.optional(),
  sourceCanonical: str.optional(),
  ignored: z.boolean().optional(),
  mergedFrom: z.array(str).optional(),
  note: z.string().optional(),
});
export type DeconEntityOverrideState = z.infer<typeof deconEntityOverrideStateSchema>;

export const deconEffectiveEntitySchema = z.object({
  materialRef: z.string().regex(MATERIAL_REF_PATTERN),
  derivedHash: z.string().regex(HASH_PATTERN),
  canonicalName: str,
  type: entityTypeSchema,
  aliases: z.array(str),
  mentions: z.array(z.object({ chapterIndex: nonNegInt, count: nonNegInt })),
  audit: z
    .object({
      hallucinationFiltered: z.boolean().optional(),
      mergedFrom: z.array(str).optional(),
      typeVotes: z.record(z.string(), nonNegInt).optional(),
    })
    .passthrough(),
  mentionsTotal: nonNegInt.optional(),
  mentionsTruncated: z.boolean().optional(),
  overrideState: deconEntityOverrideStateSchema.optional(),
});
export type DeconEffectiveEntity = z.infer<typeof deconEffectiveEntitySchema>;

const scopeMetaFields = {
  jobId: z.string().regex(JOB_ID_PATTERN),
  projectPath: str.optional(),
  projectId: str.optional(),
};

export const deconMutateEntityOverrideInputSchema = z.discriminatedUnion('action', [
  z.object({
    ...scopeMetaFields,
    action: z.literal('upsert_rename'),
    sourceCanonical: str,
    targetName: str,
    targetType: entityTypeSchema.optional(),
    note: z.string().max(400).optional(),
  }),
  z.object({
    ...scopeMetaFields,
    action: z.literal('upsert_alias_patch'),
    sourceCanonical: str,
    targetType: entityTypeSchema.optional(),
    addAliases: z.array(str).default([]),
    removeAliases: z.array(str).default([]),
    note: z.string().max(400).optional(),
  }),
  z.object({
    ...scopeMetaFields,
    action: z.literal('upsert_merge'),
    sourceCanonical: str,
    targetName: str,
    note: z.string().max(400).optional(),
  }),
  z.object({
    ...scopeMetaFields,
    action: z.literal('upsert_ignore'),
    sourceCanonical: str,
    ignored: z.boolean().default(true),
    note: z.string().max(400).optional(),
  }),
  z.object({ ...scopeMetaFields, action: z.literal('reset_one'), sourceCanonical: str }),
  z.object({ ...scopeMetaFields, action: z.literal('reset_all') }),
]);
export type DeconMutateEntityOverrideInput = z.input<typeof deconMutateEntityOverrideInputSchema>;

export const deconMutateEntityOverrideResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    overrideCount: nonNegInt,
    ignoredCount: nonNegInt,
    downstreamStalePasses: z.array(z.string()),
  }),
  okFalseBranch,
]);
export type DeconMutateEntityOverrideResult = z.infer<typeof deconMutateEntityOverrideResultSchema>;

export const deconPassSummaryItemSchema = z.object({
  pass: str,
  total: nonNegInt,
  done: nonNegInt,
  running: nonNegInt,
  failed: nonNegInt,
  capped: nonNegInt,
  skippedError: nonNegInt,
  pending: nonNegInt,
});
export type DeconPassSummaryItem = z.infer<typeof deconPassSummaryItemSchema>;

export const deconJobSummaryPayloadSchema = z.object({
  passSummaries: z.array(deconPassSummaryItemSchema),
  skippedUnitsCount: nonNegInt,
  canonCountsByDomain: z.record(z.string(), nonNegInt),
  dictionaryCount: nonNegInt,
  entitiesCount: nonNegInt,
  resumeNextChapter: nonNegInt.nullable(),
});
export type DeconJobSummaryPayload = z.infer<typeof deconJobSummaryPayloadSchema>;

const pageFields = {
  offset: nonNegInt.optional(),
  limit: z.number().int().min(1).max(DECON_QUERY_SLICE_MAX_LIMIT).optional(),
};

export const deconQuerySliceInputSchema = z.discriminatedUnion('slice', [
  z.object({
    ...scopeMetaFields,
    ...pageFields,
    slice: z.literal('canon'),
    domain: canonDomainSchema.optional(),
    search: z.string().max(120).optional(),
  }),
  z.object({
    ...scopeMetaFields,
    ...pageFields,
    slice: z.literal('entities'),
    type: entityTypeSchema.optional(),
    search: z.string().max(120).optional(),
    includeIgnored: z.boolean().optional(),
    onlyOverridden: z.boolean().optional(),
  }),
  z.object({
    ...scopeMetaFields,
    ...pageFields,
    slice: z.literal('dictionary'),
    search: z.string().max(120).optional(),
  }),
  z.object({
    ...scopeMetaFields,
    ...pageFields,
    slice: z.literal('skipped_units'),
    pass: str.optional(),
    errorKind: deconUnitErrorKindSchema.optional(),
  }),
  z.object({
    ...scopeMetaFields,
    slice: z.literal('chapter_labels'),
    indexes: z.array(nonNegInt).optional(),
    offset: nonNegInt.optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }),
  z.object({
    ...scopeMetaFields,
    slice: z.literal('opening_reference'),
    targetProjectPath: str.optional(),
  }),
]);
export type DeconQuerySliceInput = z.infer<typeof deconQuerySliceInputSchema>;

export const deconCanonSliceItemSchema = z.object({
  jobId: z.string().regex(JOB_ID_PATTERN),
  domain: canonDomainSchema,
  name: str,
  payload: z.object({ evidence: z.enum(['exact', 'inferred']) }).passthrough(),
  anchors: z.array(craftTeachingAnchorSchema).min(1),
  provenance: z
    .object({
      source: z.literal('decon'),
      materialId: z.string().regex(MATERIAL_ID_PATTERN),
      bookTitle: z.string().nullable(),
    })
    .passthrough(),
});

export const deconDictionarySliceItemSchema = z.object({
  name: str,
  type: entityTypeSchema,
  confidence: z.number().min(0).max(1),
});

export const deconSkippedUnitItemSchema = z.object({
  pass: str,
  unit: str,
  status: passStatusSchema,
  errorKind: deconUnitErrorKindSchema.nullable().optional(),
  errorNote: z.string().nullable().optional(),
  updatedAt: str,
});
export type DeconSkippedUnitItem = z.infer<typeof deconSkippedUnitItemSchema>;

export const deconChapterLabelItemSchema = z.object({ index: nonNegInt, label: z.string() });
export type DeconChapterLabelItem = z.infer<typeof deconChapterLabelItemSchema>;

const listPageMeta = { totalCount: nonNegInt, hasMore: z.boolean() };
const freshMeta = {
  fresh: z.boolean().optional(),
  freshReason: z.enum(['stale', 'cancelled']).optional(),
};

export const deconQuerySliceResultSchema = z.union([
  z.object({
    ok: z.literal(true),
    slice: z.literal('canon'),
    items: z.array(deconCanonSliceItemSchema),
    ...listPageMeta,
    ...freshMeta,
  }),
  z.object({
    ok: z.literal(true),
    slice: z.literal('entities'),
    items: z.array(deconEffectiveEntitySchema),
    overrideCount: nonNegInt,
    ignoredCount: nonNegInt,
    ...listPageMeta,
    ...freshMeta,
  }),
  z.object({
    ok: z.literal(true),
    slice: z.literal('dictionary'),
    items: z.array(deconDictionarySliceItemSchema),
    ...listPageMeta,
    ...freshMeta,
  }),
  z.object({
    ok: z.literal(true),
    slice: z.literal('skipped_units'),
    items: z.array(deconSkippedUnitItemSchema),
    ...listPageMeta,
  }),
  z.object({
    ok: z.literal(true),
    slice: z.literal('chapter_labels'),
    items: z.array(deconChapterLabelItemSchema),
    ...listPageMeta,
  }),
  z.object({
    ok: z.literal(true),
    slice: z.literal('opening_reference'),
    sourceLabel: str,
    sanitizedSummary: z.string(),
    replacedProperNounCount: nonNegInt,
    antiClicheHints: z.array(z.string()),
  }),
  okFalseBranch,
]);
export type DeconQuerySliceResult = z.infer<typeof deconQuerySliceResultSchema>;

export const DECON_EXPORT_LOCAL_FORMATS = [
  'markdown_bundle',
  'canon_json',
  'full_archive_json',
] as const;
export const deconExportLocalFormatSchema = z.enum(DECON_EXPORT_LOCAL_FORMATS);
export type DeconExportLocalFormat = z.infer<typeof deconExportLocalFormatSchema>;

export const deconExportLocalInputSchema = z.object({
  ...scopeMetaFields,
  format: deconExportLocalFormatSchema,
});
export type DeconExportLocalInput = z.infer<typeof deconExportLocalInputSchema>;

export const deconExportLocalResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    outcome: z.enum(['saved', 'cancelled']),
    bytesWritten: nonNegInt.optional(),
  }),
  okFalseBranch,
]);
export type DeconExportLocalResult = z.infer<typeof deconExportLocalResultSchema>;

export const materialPromoteToGlobalInputSchema = z.object({
  materialId: z.string().regex(MATERIAL_ID_PATTERN),
  projectPath: str.optional(),
  projectId: str.optional(),
});
export type MaterialPromoteToGlobalInput = z.infer<typeof materialPromoteToGlobalInputSchema>;

export const materialPromoteToGlobalResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    oldMaterialId: z.string().regex(MATERIAL_ID_PATTERN),
    newMaterialId: z.string().regex(MATERIAL_ID_PATTERN),
    newMaterialRef: z.string().regex(MATERIAL_REF_PATTERN),
    migratedDeconJobs: nonNegInt,
    migratedCraftRefs: nonNegInt,
  }),
  okFalseBranch,
]);
export type MaterialPromoteToGlobalResult = z.infer<typeof materialPromoteToGlobalResultSchema>;
