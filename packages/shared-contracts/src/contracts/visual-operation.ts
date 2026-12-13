import { z } from 'zod';

const id = z.string().min(1).max(200);
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);

export const VISUAL_PROVIDER_ENGINES = [
  'novelai_v5_full',
  'novelai_v5_curated',
  'novelai_v4_5_full',
  'novelai_v4_5_curated',
  'novelai_v4_full',
  'novelai_v4_curated',
  'openai_gpt_image_1_5',
  /** @deprecated Readonly legacy deserialization compatibility only; not selectable/implemented in 0.5.0. */
  'google_gemini_imagen_4',
  'custom_compatible',
] as const;
export const visualProviderEngineSchema = z.enum(VISUAL_PROVIDER_ENGINES);
export type VisualProviderEngine = z.infer<typeof visualProviderEngineSchema>;

/** Stable error code returned when a caller forces execution of a visual engine not implemented in 0.5.0. */
export const VISUAL_MODEL_NOT_IMPLEMENTED_IN_050_CODE =
  'VISUAL_MODEL_NOT_IMPLEMENTED_IN_050' as const;

export const UNIMPLEMENTED_050_VISUAL_PROVIDER_ENGINES = ['google_gemini_imagen_4'] as const;
export type Unimplemented050VisualProviderEngine =
  (typeof UNIMPLEMENTED_050_VISUAL_PROVIDER_ENGINES)[number];

/** 0.5.0 selectable release models (excludes unimplemented transports such as `google_gemini_imagen_4`). */
export const SELECTABLE_VISUAL_GENERATION_MODELS = [
  'novelai_v5_full',
  'novelai_v5_curated',
  'novelai_v4_5_full',
  'novelai_v4_5_curated',
  'novelai_v4_full',
  'novelai_v4_curated',
  'openai_gpt_image_1_5',
  'custom_compatible',
] as const;
export const selectableVisualGenerationModelSchema = z.enum(SELECTABLE_VISUAL_GENERATION_MODELS);
export type SelectableVisualGenerationModel = z.infer<typeof selectableVisualGenerationModelSchema>;

export interface VisualProviderEngineDescriptor {
  readonly id: VisualProviderEngine;
  readonly selectable: boolean;
  readonly unimplementedErrorCode?: typeof VISUAL_MODEL_NOT_IMPLEMENTED_IN_050_CODE;
}

export const VISUAL_PROVIDER_ENGINE_CATALOG: readonly VisualProviderEngineDescriptor[] =
  Object.freeze(
    VISUAL_PROVIDER_ENGINES.map((engine) =>
      engine === 'google_gemini_imagen_4'
        ? Object.freeze({
            id: engine,
            selectable: false,
            unimplementedErrorCode: VISUAL_MODEL_NOT_IMPLEMENTED_IN_050_CODE,
          })
        : Object.freeze({ id: engine, selectable: true }),
    ),
  );

export function isSelectableVisualProviderEngine(
  engine: string,
): engine is SelectableVisualGenerationModel {
  return (SELECTABLE_VISUAL_GENERATION_MODELS as readonly string[]).includes(engine);
}

export const VISUAL_OPERATION_STATUSES = [
  'draft',
  'awaiting_author_approval',
  'approved',
  'queued',
  'running',
  'paused',
  'stopped_by_anlas_limit',
  'stopped_by_author',
  'reconciling',
  'completed',
  'failed',
  'unknown',
  'cancelled',
] as const;
export const visualOperationStatusSchema = z.enum(VISUAL_OPERATION_STATUSES);
export type VisualOperationStatus = z.infer<typeof visualOperationStatusSchema>;

export const VISUAL_OPERATION_KINDS = [
  'generate',
  'img2img',
  'inpaint',
  'outpaint',
  'director_op',
  'upscale',
  'enhance',
  'style_explore_round',
  'batch_matrix',
  'batch_covers',
  'cover_render',
] as const;
export const visualOperationKindSchema = z.enum(VISUAL_OPERATION_KINDS);
export type VisualOperationKind = z.infer<typeof visualOperationKindSchema>;

const AUTHORIZED_EXECUTION_STATUSES = new Set<VisualOperationStatus>([
  'approved',
  'queued',
  'running',
  'completed',
]);

// ── 1. VisualOperationProposal (explicit authorActionId + estimatedAnlas + stopAnlas hard cap) ──

export const visualOperationProposalSchema = z
  .object({
    proposalId: id,
    projectId: id,
    operationKind: visualOperationKindSchema,
    engine: visualProviderEngineSchema,
    opStatus: visualOperationStatusSchema,
    /** Required non-null explicit author authorization proof before approval/execution. */
    authorActionId: id.nullable(),
    sourceOrigin: z.enum([
      'author_ui',
      'visual_director',
      'agent_tool',
      'style_explore',
      'batch_planner',
      'world_sim_v2',
    ]),
    title: z.string().min(1).max(300),
    rationaleZh: z.string().max(4000).optional(),
    targetSubjectKind: z.enum([
      'project',
      'volume',
      'character',
      'location',
      'item',
      'organization',
      'visual_motif',
      'scene',
      'chapter',
      'atlas_map',
      'atlas_object',
      'world_sim_event',
    ]),
    targetSubjectId: id,
    targetSlot: id,
    recipeId: id.optional(),
    stylePackId: id.optional(),
    sampleCount: z.number().int().min(1).max(64),
    maxImages: z.number().int().positive().max(500),
    estimatedAnlas: z.number().int().nonnegative(),
    /** Hard floor on remaining Anlas balance: pipeline halts before next image if balance < stopAnlas. */
    stopAnlas: z.number().int().nonnegative(),
    opusFreeEligible: z.boolean().default(false),
    width: z.number().int().min(64).max(4096).multipleOf(64),
    height: z.number().int().min(64).max(4096).multipleOf(64),
    /** Real compiled positive prompt (English / Danbooru tags); never raw Chinese UI titles. */
    compiledPrompt: z.string().min(1).max(16000).optional(),
    /** Real compiled negative prompt / UC. */
    negativePrompt: z.string().max(8000).optional(),
    /** Optional per-item compiled prompts for batch matrix / missing-asset batch runs. */
    itemPrompts: z
      .array(
        z
          .object({
            subjectId: id.optional(),
            subjectLabel: z.string().max(200).optional(),
            compiledPrompt: z.string().min(1).max(16000),
            negativePrompt: z.string().max(8000).optional(),
            width: z.number().int().min(64).max(4096).multipleOf(64).optional(),
            height: z.number().int().min(64).max(4096).multipleOf(64).optional(),
            steps: z.number().int().min(1).max(50).optional(),
          })
          .strict(),
      )
      .max(500)
      .optional(),
    steps: z.number().int().min(1).max(50).optional(),
    cfgScale: z.number().min(1).max(20).optional(),
    sampler: z.string().min(1).max(100).optional(),
    seed: z.number().int().nonnegative().optional(),
    sourceAssetId: id.optional(),
    maskBase64: z.string().min(1).optional(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .strict()
  .superRefine((proposal, ctx) => {
    if (proposal.sampleCount > proposal.maxImages) {
      ctx.addIssue({
        code: 'custom',
        path: ['sampleCount'],
        message: 'sampleCount cannot exceed maxImages budget',
      });
    }
    if (AUTHORIZED_EXECUTION_STATUSES.has(proposal.opStatus) && !proposal.authorActionId) {
      ctx.addIssue({
        code: 'custom',
        path: ['authorActionId'],
        message: `opStatus "${proposal.opStatus}" requires a non-null authorActionId`,
      });
    }
  });
export type VisualOperationProposal = z.infer<typeof visualOperationProposalSchema>;

// ── 2. VisualPipelineJob (pi-durable backed serial queue job with stopAnlas fuse & unknown non-retry) ──

export const visualPipelineJobSchema = z
  .object({
    jobId: id,
    proposalId: id,
    projectId: id,
    durableRunId: id.optional(),
    authorActionId: id,
    operationKind: visualOperationKindSchema,
    engine: visualProviderEngineSchema,
    opStatus: visualOperationStatusSchema,
    totalItems: z.number().int().positive().max(500),
    completedItems: z.number().int().nonnegative(),
    failedItems: z.number().int().nonnegative(),
    /** Items with ambiguous remote execution outcome; never auto-retried, must reconcile explicitly. */
    unknownItems: z.number().int().nonnegative(),
    maxImages: z.number().int().positive().max(500),
    estimatedAnlas: z.number().int().nonnegative(),
    spentAnlas: z.number().int().nonnegative(),
    stopAnlas: z.number().int().nonnegative(),
    lastObservedAnlas: z.number().int().nonnegative().nullable(),
    cooldownRangeMs: z
      .object({
        minMs: z.number().int().nonnegative(),
        maxMs: z.number().int().nonnegative(),
      })
      .strict()
      .refine((r) => r.maxMs >= r.minMs, 'cooldownRangeMs.maxMs must be >= minMs')
      .optional(),
    createdAssetIds: z.array(id),
    checkpointCursor: z.number().int().nonnegative().default(0),
    errorCode: z.string().max(120).nullable().optional(),
    errorMessage: z.string().max(2000).nullable().optional(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .strict()
  .superRefine((job, ctx) => {
    if (job.totalItems > job.maxImages) {
      ctx.addIssue({
        code: 'custom',
        path: ['totalItems'],
        message: 'totalItems cannot exceed maxImages hard cap',
      });
    }
    if (job.completedItems + job.failedItems + job.unknownItems > job.totalItems) {
      ctx.addIssue({
        code: 'custom',
        path: ['completedItems'],
        message: 'sum of completedItems, failedItems, and unknownItems cannot exceed totalItems',
      });
    }
  });
export type VisualPipelineJob = z.infer<typeof visualPipelineJobSchema>;

// ── 3. VisualStylePack (BookStyleKit / portable .vpack contract) ──

export const visualVibeEncodingRefSchema = z
  .object({
    vibeId: id,
    name: z.string().min(1).max(200),
    modelKey: z.enum(['v4-5full', 'v4-5curated', 'v4full', 'v4curated', 'v5full', 'v5curated']),
    informationExtracted: z.number().min(0).max(1),
    referenceStrength: z.number().min(0).max(1),
    encodingB64: z.string().min(1).optional(),
    sourceSha256: sha256Hex.optional(),
    filePath: z.string().max(1024).optional(),
  })
  .strict();
export type VisualVibeEncodingRef = z.infer<typeof visualVibeEncodingRefSchema>;

export const visualStylePackSchema = z
  .object({
    packId: id,
    formatVersion: z.literal(1),
    name: z.string().min(1).max(200),
    description: z.string().max(2000).optional(),
    scope: z.enum(['project', 'global']),
    ratingScope: z.enum(['general', 'adult_only']).optional(),
    projectId: id.nullable().optional(),
    targetPrimaryEngine: z.enum(['novelai', 'natural_language', 'hybrid']),
    genreTags: z.array(z.string().min(1).max(80)).max(32),
    novelAiConfig: z
      .object({
        defaultModel: z.enum([
          'nai-diffusion-5-full',
          'nai-diffusion-5-curated',
          'nai-diffusion-4-5-full',
          'nai-diffusion-4-5-curated',
          'nai-diffusion-4-full',
          'nai-diffusion-4-curated',
        ]),
        artistString: z.string().max(4000),
        artistWeights: z
          .array(
            z
              .object({
                artistId: z.string().min(1).max(200),
                weight: z.number().min(-3).max(3),
                role: z.enum(['primary', 'companion', 'negative_guard']).default('primary'),
              })
              .strict(),
          )
          .max(30),
        eraAndMediumTags: z.array(z.string().min(1).max(200)).max(64),
        qualityPrefix: z.string().max(2000),
        negativeGuardUc: z.string().max(4000),
        antiSplitMode: z.enum(['anti_split', 'blend']).default('anti_split'),
        sampler: z.string().min(1).max(100),
        steps: z.number().int().min(1).max(50),
        cfgScale: z.number().min(1).max(20),
        cfgRescale: z.number().min(0).max(1),
        decrisper: z.boolean().default(false),
        vibeEncodings: z.array(visualVibeEncodingRefSchema).max(16),
      })
      .strict(),
    naturalLanguageStyleGuide: z
      .object({
        medium: z.string().max(500),
        lighting: z.string().max(500),
        palette: z.string().max(500),
        brushworkAndTexture: z.string().max(500),
        cameraLanguage: z.string().max(500),
        avoidances: z.array(z.string().min(1).max(200)).max(32),
      })
      .strict(),
    evolutionLineage: z
      .object({
        familyId: id,
        rootParentSetId: id,
        seed: z.number().int().nonnegative(),
        generationIndex: z.number().int().nonnegative(),
        previewAssetIds: z.array(id).max(16),
      })
      .strict()
      .optional(),
    motifCardIds: z.array(id).max(32).default([]),
    previewAssetIds: z.array(id).max(16).default([]),
    lockedForBook: z.boolean().default(false),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .strict();
export type VisualStylePack = z.infer<typeof visualStylePackSchema>;
/** Semantic alias used by book-level style lock workflows. */
export type BookStyleKit = VisualStylePack;

// ── 4. Wave 5 Visual Studio Queue Resume & Asset Lifecycle / Spoiler Annotation DTOs ──

export const visualOperationResumeInputSchema = z
  .object({
    jobId: id,
    authorActionId: id.optional(),
    stopAnlas: z.number().int().nonnegative().optional(),
  })
  .strict();
export type VisualOperationResumeInput = z.infer<typeof visualOperationResumeInputSchema>;

export const visualAssetDeleteInputSchema = z
  .object({
    projectId: id,
    assetId: id,
    projectPath: z.string().min(1).max(4096).optional(),
    hardDelete: z.boolean().optional(),
  })
  .strict();
export type VisualAssetDeleteInput = z.infer<typeof visualAssetDeleteInputSchema>;

export const visualAssetDeleteResultSchema = z.object({
  ok: z.boolean(),
  assetId: id,
  deletedAt: z.string().nullable().optional(),
  error: z.string().optional(),
});
export type VisualAssetDeleteResult = z.infer<typeof visualAssetDeleteResultSchema>;

export const visualAssetFavoriteInputSchema = z
  .object({
    projectId: id,
    assetId: id,
    favorite: z.boolean(),
  })
  .strict();
export type VisualAssetFavoriteInput = z.infer<typeof visualAssetFavoriteInputSchema>;

export const visualAssetFavoriteResultSchema = z.object({
  ok: z.boolean(),
  assetId: id,
  favorite: z.boolean(),
  updatedAt: z.string().optional(),
  error: z.string().optional(),
});
export type VisualAssetFavoriteResult = z.infer<typeof visualAssetFavoriteResultSchema>;

export const visualAssetSaveSpoilerInputSchema = z
  .object({
    projectId: id,
    assetId: id,
    stageLabel: z.string().max(200).optional(),
    publicDisguiseOnly: z.boolean().optional(),
    blurOverride: z.enum(['auto', 'force_blur', 'force_clear']).optional(),
  })
  .strict();
export type VisualAssetSaveSpoilerInput = z.infer<typeof visualAssetSaveSpoilerInputSchema>;

export const visualAssetSaveSpoilerResultSchema = z.object({
  ok: z.boolean(),
  assetId: id,
  stageLabel: z.string().max(200),
  publicDisguiseOnly: z.boolean(),
  blurOverride: z.enum(['auto', 'force_blur', 'force_clear']),
  updatedAt: z.string().optional(),
  error: z.string().optional(),
});
export type VisualAssetSaveSpoilerResult = z.infer<typeof visualAssetSaveSpoilerResultSchema>;
