import { z } from 'zod';
import { visualContentRailSchema } from './prompt-codex';
import { visualProviderEngineSchema } from './visual-operation';

const id = z.string().min(1).max(200);
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);

// ── 1. VisualArtistMixEntry ──

export const visualArtistMixEntrySchema = z
  .object({
    artistId: z.string().min(1).max(200),
    weight: z.number().min(-3).max(3),
    role: z.enum(['primary', 'companion', 'accent', 'negative_guard']).default('primary'),
    sourcePool: z.string().max(120).optional(),
    note: z.string().max(500).optional(),
  })
  .strict();
export type VisualArtistMixEntry = z.infer<typeof visualArtistMixEntrySchema>;

// ── 2. VisualTagSuggestion (10-dim NAPS DSO + 4-tier Grounder + multi-alias zh) ──

import { VISUAL_TAG_CATEGORIES } from './visual-studio-constants';
export { VISUAL_TAG_CATEGORIES };
export const visualTagCategorySchema = z.enum(VISUAL_TAG_CATEGORIES);
export type VisualTagCategory = z.infer<typeof visualTagCategorySchema>;

export const VISUAL_TAG_TIERS = [
  'nai_control',
  'danbooru_meta',
  'danbooru_dso',
  'artist_whitelist',
  'nlu_prose_phrase',
  'dropped_slop',
] as const;
export const visualTagTierSchema = z.enum(VISUAL_TAG_TIERS);
export type VisualTagTier = z.infer<typeof visualTagTierSchema>;

export const visualTagSuggestionSchema = z
  .object({
    tag: z.string().min(1).max(300),
    zhPrimary: z.string().max(200),
    zhAliases: z.array(z.string().min(1).max(200)).max(32).default([]),
    category: visualTagCategorySchema,
    tier: visualTagTierSchema,
    postCount: z.number().int().nonnegative().default(0),
    rail: visualContentRailSchema,
    isV5Control: z.boolean().default(false),
    canonicalAlias: z.string().max(300).optional(),
    score: z.number().min(0).max(1).optional(),
  })
  .strict();
export type VisualTagSuggestion = z.infer<typeof visualTagSuggestionSchema>;

// ── 3. CanonicalVisualIR & VisualRecipe ──

export const visualCharacterSlotSchema = z
  .object({
    slotIndex: z.number().int().min(0).max(21),
    cardId: id.optional(),
    stageId: id.optional(),
    personaId: id.optional(),
    genderAndSpeciesTags: z.array(z.string().min(1).max(120)).max(16),
    permanentDnaTags: z.array(z.string().min(1).max(200)).max(64),
    attireAndPropsNlu: z.string().max(1000),
    poseAndActionNlu: z.string().max(1000),
    interactionTags: z.array(z.string().min(1).max(200)).max(16).default([]),
    negativeCaption: z.string().max(2000).default(''),
    center: z
      .object({
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
      })
      .strict()
      .optional(),
  })
  .strict();
export type VisualCharacterSlot = z.infer<typeof visualCharacterSlotSchema>;

export const visualTextOverlaySchema = z
  .object({
    text: z.string().min(1).max(300),
    kind: z.enum(['title', 'speech_bubble', 'signage', 'caption']).default('caption'),
    speakerSlotIndex: z.number().int().min(0).max(21).optional(),
  })
  .strict();
export type VisualTextOverlay = z.infer<typeof visualTextOverlaySchema>;

export const canonicalVisualIrSchema = z
  .object({
    irVersion: z.literal(1),
    subjectCountTags: z.array(z.string().min(1).max(120)).max(16),
    cameraAndCompositionTags: z.array(z.string().min(1).max(120)).max(32),
    artistMix: z.array(visualArtistMixEntrySchema).max(30),
    environmentTags: z.array(z.string().min(1).max(200)).max(64),
    spatialAndLightingNlu: z.array(z.string().min(1).max(600)).max(8),
    atmosphereTags: z.array(z.string().min(1).max(200)).max(32),
    characters: z.array(visualCharacterSlotSchema).max(22),
    textOverlays: z.array(visualTextOverlaySchema).max(16).default([]),
    globalNegativeTags: z.array(z.string().min(1).max(200)).max(128).default([]),
    antiHanfuDriftUc: z.boolean().default(false),
    genreTemplateId: z.string().max(120).optional(),
    asOfHorizon: id.nullable().optional(),
    asOfStoryTime: id.nullable().optional(),
    viewpointCharacterId: id.nullable().optional(),
  })
  .strict();
export type CanonicalVisualIR = z.infer<typeof canonicalVisualIrSchema>;

export const compiledNovelAiPayloadSchema = z
  .object({
    baseCaption: z.string().max(16000),
    negativeCaption: z.string().max(8000),
    charCaptions: z
      .array(
        z
          .object({
            caption: z.string().max(4000),
            negativeCaption: z.string().max(2000),
            centers: z
              .array(
                z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict(),
              )
              .max(4),
          })
          .strict(),
      )
      .max(22),
    useCoords: z.boolean(),
    /** Must be 0 whenever textOverlays exist to prevent V5 auto-injection of "no text". */
    tagHintQt: z.number().int().min(0).max(2),
    width: z.number().int().min(64).max(4096).multipleOf(64),
    height: z.number().int().min(64).max(4096).multipleOf(64),
    steps: z.number().int().min(1).max(50),
    scale: z.number().min(1).max(20),
    cfgRescale: z.number().min(0).max(1),
    sampler: z.string().min(1).max(100),
    seed: z.number().int().nonnegative().optional(),
    noiseSchedule: z.string().min(1).max(64).optional(),
    decrisper: z.boolean().default(false),
    antiSplitMode: z.enum(['anti_split', 'blend']).default('anti_split'),
    textOverlayGuardActive: z.boolean().default(false),
  })
  .strict();
export type CompiledNovelAiPayload = z.infer<typeof compiledNovelAiPayloadSchema>;

/** 0.5.0 selectable natural-language generation targets (excludes unimplemented `google_gemini_imagen_4`). */
export const SELECTABLE_NATURAL_LANGUAGE_TARGETS = ['openai_gpt_image_1_5'] as const;
export const selectableNaturalLanguageTargetSchema = z.enum(SELECTABLE_NATURAL_LANGUAGE_TARGETS);
export type SelectableNaturalLanguageTarget = z.infer<typeof selectableNaturalLanguageTargetSchema>;

export const compiledNaturalLanguagePayloadSchema = z
  .object({
    /** `google_gemini_imagen_4` is retained strictly for readonly legacy recipe deserialization compatibility (selectable: false in 0.5.0). */
    target: z.enum(['openai_gpt_image_1_5', 'google_gemini_imagen_4']),
    prompt: z.string().min(1).max(16000),
    characterAnchor: z.string().max(4000).optional(),
    driftShield: z.string().max(2000).optional(),
    referenceAssetIds: z.array(id).max(16).default([]),
  })
  .strict();
export type CompiledNaturalLanguagePayload = z.infer<typeof compiledNaturalLanguagePayloadSchema>;

export const visualRecipeSchema = z
  .object({
    recipeId: id,
    projectId: id,
    title: z.string().min(1).max(300),
    engine: visualProviderEngineSchema,
    stylePackId: id.optional(),
    sourceHash: sha256Hex,
    ir: canonicalVisualIrSchema,
    compiledNovelAi: compiledNovelAiPayloadSchema.optional(),
    compiledNaturalLanguage: compiledNaturalLanguagePayloadSchema.optional(),
    cardRefs: z.array(z.string().min(1).max(200)).max(64).default([]),
    rail: visualContentRailSchema.default('general'),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .strict()
  .superRefine((recipe, ctx) => {
    if (
      recipe.ir.textOverlays.length > 0 &&
      recipe.compiledNovelAi &&
      recipe.compiledNovelAi.tagHintQt !== 0
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['compiledNovelAi', 'tagHintQt'],
        message: 'tagHintQt must be 0 when textOverlays are present to prevent no-text injection',
      });
    }
  });
export type VisualRecipe = z.infer<typeof visualRecipeSchema>;

// ── 4. VisualAssetRecord (SQLite unified single-source visual registry row) ──

export const visualAssetRecordSchema = z
  .object({
    assetId: id,
    projectId: id,
    sha256: sha256Hex,
    relativePath: z.string().min(1).max(1024),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    byteLength: z.number().int().nonnegative(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    originKind: z.enum([
      'generated',
      'imported',
      'inpaint',
      'outpaint',
      'director_op',
      'upscaled',
      'sketch_to_map',
      'poster_export',
    ]),
    parentAssetId: id.nullable().default(null),
    derivationKind: z
      .enum([
        'root',
        'variant',
        'inpaint',
        'outpaint',
        'director_op',
        'upscale',
        'enhance',
        'sketch_to_map',
        'lighting_variant',
        'metadata_wipe',
      ])
      .default('root'),
    recipeId: id.nullable().default(null),
    stylePackId: id.nullable().default(null),
    sourceHash: sha256Hex.nullable().default(null),
    promptFingerprint: z.string().max(128).nullable().optional(),
    rail: visualContentRailSchema.default('general'),
    blurOverride: z.enum(['auto', 'force_blur', 'force_clear']).default('auto'),
    favorite: z.boolean().optional(),
    spoilerStageLabel: z.string().max(200).nullable().optional(),
    spoilerPublicDisguiseOnly: z.boolean().optional(),
    metadataSource: z
      .enum([
        'none',
        'png_text',
        'png_itxt',
        'stealth_pnginfo',
        'stealth_pngcomp',
        'exif',
        'recipe',
      ])
      .default('none'),
    seed: z.number().int().nonnegative().nullable().optional(),
    deletedAt: z.string().nullable().default(null),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .strict();
export type VisualAssetRecord = z.infer<typeof visualAssetRecordSchema>;

// ── 5. VisualCriticReview (Stage 5 bounded critic + Rule of One Change) ──

export const visualCriticReviewSchema = z
  .object({
    reviewId: id,
    assetId: id,
    overallScore: z.number().min(0).max(100),
    failureModes: z
      .array(
        z.enum([
          'overbaked_saturation',
          'plastic_skin',
          'composition_repetition',
          'multi_char_color_bleed',
          'local_anatomy_defect',
          'missing_or_garbled_text',
          'canon_drift',
          'style_mismatch',
        ]),
      )
      .max(8),
    summaryZh: z.string().min(1).max(2000),
    recommendedAction: z.enum([
      'accept',
      'local_inpaint',
      'rule_of_one_change_patch',
      'regenerate_new_seed',
    ]),
    ruleOfOneChangePatches: z
      .array(
        z
          .object({
            patchId: id,
            labelZh: z.string().min(1).max(300),
            targetField: z.string().min(1).max(120),
            before: z.string().max(1000),
            after: z.string().max(1000),
            selectedByDefault: z.boolean(),
          })
          .strict(),
      )
      .max(16),
    createdAt: z.string().min(1),
  })
  .strict();
export type VisualCriticReview = z.infer<typeof visualCriticReviewSchema>;

// ── 6. PromptCardCrossoverRequest (Split-Beta evolution, Gen-1 backcross, & PromptCard matrix crossover) ──

export const visualWeightSamplingConfigSchema = z
  .object({
    lower: z.number().min(-3).max(3).default(0.1),
    upper: z.number().min(-3).max(3).default(2.0),
    mode: z.number().min(-3).max(3).default(0.4),
    leftDispersion: z.number().min(0).max(1).default(0.4),
    rightDispersion: z.number().min(0).max(1).default(0.4),
    softBalanceStrength: z.number().min(0).max(1).default(0.0),
    minArtistCount: z.number().int().min(1).max(30).default(2),
    maxArtistCount: z.number().int().min(1).max(30).default(10),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    if (cfg.lower > cfg.mode || cfg.mode > cfg.upper) {
      ctx.addIssue({
        code: 'custom',
        path: ['mode'],
        message: 'samplingConfig must satisfy lower <= mode <= upper',
      });
    }
    if (cfg.minArtistCount > cfg.maxArtistCount) {
      ctx.addIssue({
        code: 'custom',
        path: ['minArtistCount'],
        message: 'minArtistCount cannot exceed maxArtistCount',
      });
    }
  });
export type VisualWeightSamplingConfig = z.infer<typeof visualWeightSamplingConfigSchema>;

export const promptCardCrossoverRequestSchema = z
  .object({
    requestId: id,
    projectId: id,
    mode: z.enum([
      'basic_explore',
      'deep_evolution',
      'aesthetic_branch_backcross',
      'card_matrix_crossover',
    ]),
    familyId: id.optional(),
    rootParentSetId: id.optional(),
    parents: z
      .array(
        z
          .object({
            parentId: id,
            artistWeights: z.array(visualArtistMixEntrySchema).min(1).max(30),
            preference: z.number().min(0.25).max(100).default(1.0),
            isRootAncestor: z.boolean().default(false),
          })
          .strict(),
      )
      .min(1)
      .max(32),
    samplingConfig: visualWeightSamplingConfigSchema,
    candidateCount: z.number().int().min(1).max(100),
    seed: z.number().int().nonnegative().optional(),
    artistPoolIds: z.array(z.string().min(1).max(200)).max(2000).optional(),
    cardSlots: z
      .array(
        z
          .object({
            category: z.string().min(1).max(80),
            selector: z.string().min(1).max(200),
            coefficient: z.number().int().min(1).max(16).default(1),
          })
          .strict(),
      )
      .max(16)
      .optional(),
  })
  .strict()
  .superRefine((req, ctx) => {
    if (req.mode === 'aesthetic_branch_backcross' && !req.rootParentSetId) {
      ctx.addIssue({
        code: 'custom',
        path: ['rootParentSetId'],
        message:
          'aesthetic_branch_backcross requires rootParentSetId to anchor Gen-1 ancestor genetics',
      });
    }
  });
export type PromptCardCrossoverRequest = z.infer<typeof promptCardCrossoverRequestSchema>;
