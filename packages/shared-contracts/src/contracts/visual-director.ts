import { z } from 'zod';

const id = z.string().min(1).max(200);

// ── 1. Director Policy & Cadence Presets ──

export const VISUAL_DIRECTOR_POLICIES = ['auto_propose', 'milestone_only', 'manual_only'] as const;
export const visualDirectorPolicySchema = z.enum(VISUAL_DIRECTOR_POLICIES);
export type VisualDirectorPolicy = z.infer<typeof visualDirectorPolicySchema>;

export const VISUAL_CADENCE_PRESETS = [
  'illustrated_light_novel',
  'balanced_webnovel',
  'milestone_cg_only',
  'minimal_cover_avatars',
] as const;
export const visualCadencePresetSchema = z.enum(VISUAL_CADENCE_PRESETS);
export type VisualCadencePreset = z.infer<typeof visualCadencePresetSchema>;

export interface VisualCadenceQuotaSpec {
  readonly preset: VisualCadencePreset;
  readonly minChaptersBetweenEventCgs: number;
  readonly maxColorCgsPerVolume: number;
  readonly maxMonoSketchPlatesPerVolume: number;
  readonly allowEventCgProposals: boolean;
  readonly enableLightingVariantReuse: boolean;
}

export const VISUAL_CADENCE_QUOTA_DEFAULTS: Readonly<
  Record<VisualCadencePreset, VisualCadenceQuotaSpec>
> = Object.freeze({
  illustrated_light_novel: {
    preset: 'illustrated_light_novel',
    minChaptersBetweenEventCgs: 3,
    maxColorCgsPerVolume: 6,
    maxMonoSketchPlatesPerVolume: 10,
    allowEventCgProposals: true,
    enableLightingVariantReuse: true,
  },
  balanced_webnovel: {
    preset: 'balanced_webnovel',
    minChaptersBetweenEventCgs: 10,
    maxColorCgsPerVolume: 5,
    maxMonoSketchPlatesPerVolume: 2,
    allowEventCgProposals: true,
    enableLightingVariantReuse: true,
  },
  milestone_cg_only: {
    preset: 'milestone_cg_only',
    minChaptersBetweenEventCgs: 15,
    maxColorCgsPerVolume: 3,
    maxMonoSketchPlatesPerVolume: 0,
    allowEventCgProposals: true,
    enableLightingVariantReuse: true,
  },
  minimal_cover_avatars: {
    preset: 'minimal_cover_avatars',
    minChaptersBetweenEventCgs: 999,
    maxColorCgsPerVolume: 0,
    maxMonoSketchPlatesPerVolume: 0,
    allowEventCgProposals: false,
    enableLightingVariantReuse: false,
  },
});

// ── 2. Visual Asset Classes (6 Asset Classes covering Character / Background / Lighting / Event CG / Cover) ──

export const VISUAL_ASSET_CLASSES = [
  'character_portrait',
  'character_sheet_multi_view',
  'master_background',
  'lighting_variant',
  'event_cg',
  'book_cover',
  'volume_cover',
] as const;
export const visualAssetClassSchema = z.enum(VISUAL_ASSET_CLASSES);
export type VisualAssetClass = z.infer<typeof visualAssetClassSchema>;

export const EVENT_CG_VARIANTS = ['color_cg', 'mono_sketch_plate'] as const;
export const eventCgVariantSchema = z.enum(EVENT_CG_VARIANTS);
export type EventCgVariant = z.infer<typeof eventCgVariantSchema>;

// ── 3. Cover 3-Platform 100px Thumbnail Safe-Area & 832x1216 Opus 0-Anlas Specification ──

import { COVER_OPUS_FREE_SPEC, BUILTIN_COVER_PLATFORM_SAFE_AREAS } from './visual-studio-constants';
export { COVER_OPUS_FREE_SPEC, BUILTIN_COVER_PLATFORM_SAFE_AREAS };

export const COVER_TITLE_POSITIONS = ['top', 'bottom'] as const;
export const coverTitlePositionSchema = z.enum(COVER_TITLE_POSITIONS);
export type CoverTitlePosition = z.infer<typeof coverTitlePositionSchema>;

export const COVER_ASPECT_RATIOS = ['3:4', '2:3', '9:16', '1:1', '16:9'] as const;
export const coverAspectRatioSchema = z.enum(COVER_ASPECT_RATIOS);
export type CoverAspectRatio = z.infer<typeof coverAspectRatioSchema>;

export interface CoverAspectRatioDimensionPreset {
  readonly aspectRatio: CoverAspectRatio;
  readonly width: number;
  readonly height: number;
  readonly hiResWidth: number;
  readonly hiResHeight: number;
  readonly opusZeroAnlas: boolean;
  readonly openaiSize: '1024x1536' | '1536x1024' | '1024x1024';
  readonly geminiAspectRatio: CoverAspectRatio;
}

export const COVER_ASPECT_RATIO_DIMENSIONS: Readonly<
  Record<CoverAspectRatio, CoverAspectRatioDimensionPreset>
> = Object.freeze({
  '3:4': {
    aspectRatio: '3:4',
    width: 832,
    height: 1216,
    hiResWidth: 1152,
    hiResHeight: 1536,
    opusZeroAnlas: true,
    openaiSize: '1024x1536',
    geminiAspectRatio: '3:4',
  },
  '2:3': {
    aspectRatio: '2:3',
    width: 832,
    height: 1216,
    hiResWidth: 1024,
    hiResHeight: 1536,
    opusZeroAnlas: true,
    openaiSize: '1024x1536',
    geminiAspectRatio: '2:3',
  },
  '9:16': {
    aspectRatio: '9:16',
    width: 768,
    height: 1344,
    hiResWidth: 832,
    hiResHeight: 1472,
    opusZeroAnlas: true,
    openaiSize: '1024x1536',
    geminiAspectRatio: '9:16',
  },
  '1:1': {
    aspectRatio: '1:1',
    width: 1024,
    height: 1024,
    hiResWidth: 1024,
    hiResHeight: 1024,
    opusZeroAnlas: true,
    openaiSize: '1024x1024',
    geminiAspectRatio: '1:1',
  },
  '16:9': {
    aspectRatio: '16:9',
    width: 1344,
    height: 768,
    hiResWidth: 1472,
    hiResHeight: 832,
    opusZeroAnlas: true,
    openaiSize: '1536x1024',
    geminiAspectRatio: '16:9',
  },
});

export const COVER_PLATFORM_PRESETS = [
  'qidian_tomato_3_4',
  'light_novel_b6',
  'jjwxc_romance',
  'vertical_webnovel_9_16',
] as const;
export const coverPlatformPresetSchema = z.enum(COVER_PLATFORM_PRESETS);
export type CoverPlatformPreset = z.infer<typeof coverPlatformPresetSchema>;

export const coverSafeAreaRectSchema = z
  .object({
    topRatio: z.number().min(0).max(1),
    bottomRatio: z.number().min(0).max(1),
    leftRatio: z.number().min(0).max(1),
    rightRatio: z.number().min(0).max(1),
  })
  .strict()
  .refine(
    (rect) => rect.topRatio + rect.bottomRatio < 1 && rect.leftRatio + rect.rightRatio < 1,
    'safe area margins must leave a positive interior region',
  );
export type CoverSafeAreaRect = z.infer<typeof coverSafeAreaRectSchema>;

export const coverPlatformSafeAreaSpecSchema = z
  .object({
    platform: coverPlatformPresetSchema,
    labelZh: z.string().min(1).max(120),
    aspectRatio: z.string().min(1).max(32),
    topOcclusionRatio: z.number().min(0).max(0.5),
    bottomOcclusionRatio: z.number().min(0).max(0.5),
    titleSafeZone: coverSafeAreaRectSchema,
    /** Mandatory 100px mobile list thumbnail legibility preview dimension. */
    thumbnailCheckPx: z.literal(100),
    spineCenterXRatio: z.number().min(0).max(1).optional(),
    obiBottomRatio: z.number().min(0).max(0.5).optional(),
  })
  .strict();
export type CoverPlatformSafeAreaSpec = z.infer<typeof coverPlatformSafeAreaSpecSchema>;

// BUILTIN_COVER_PLATFORM_SAFE_AREAS re-exported from ./visual-studio-constants above.

export const coverCompositionSchemeSchema = z.enum([
  'single_focal_thumbnail_punch',
  'world_mood_silhouette',
  'dual_fate_tension',
]);
export type CoverCompositionScheme = z.infer<typeof coverCompositionSchemeSchema>;

export const coverLayoutSpecSchema = z
  .object({
    width: z.number().int().min(64).max(4096).multipleOf(64).default(COVER_OPUS_FREE_SPEC.width),
    height: z.number().int().min(64).max(4096).multipleOf(64).default(COVER_OPUS_FREE_SPEC.height),
    aspectRatio: coverAspectRatioSchema.optional(),
    opusZeroAnlas: z.boolean().default(true),
    compositionScheme: coverCompositionSchemeSchema,
    titleRenderMode: z
      .enum(['konva_vector_overlay_no_text', 'nai_v5_native_text'])
      .default('konva_vector_overlay_no_text'),
    titlePosition: coverTitlePositionSchema.default('top'),
    platforms: z.array(coverPlatformSafeAreaSpecSchema).min(1).max(4),
    milestone: z.enum(['milestone_a_concept', 'milestone_b_launch_final', 'volume_relay']),
  })
  .strict()
  .superRefine((spec, ctx) => {
    if (spec.opusZeroAnlas && spec.width * spec.height > COVER_OPUS_FREE_SPEC.maxOpusFreePixels) {
      ctx.addIssue({
        code: 'custom',
        path: ['opusZeroAnlas'],
        message: 'opusZeroAnlas cannot be true when width * height exceeds 1,048,576 px (1MP)',
      });
    }
  });
export type CoverLayoutSpec = z.infer<typeof coverLayoutSpecSchema>;

// ── 4. VisualOpportunityCandidate (0–100 Deterministic Score + Evidence + Dependency Nodes) ──

export const visualOpportunityEvidenceSchema = z
  .object({
    signalKey: z.string().min(1).max(120),
    deltaScore: z.number().min(-100).max(100),
    summaryZh: z.string().min(1).max(500),
    sourceIds: z.array(id).max(32).default([]),
  })
  .strict();
export type VisualOpportunityEvidence = z.infer<typeof visualOpportunityEvidenceSchema>;

export const visualOpportunityCandidateSchema = z
  .object({
    candidateId: id,
    assetClass: visualAssetClassSchema,
    eventCgVariant: eventCgVariantSchema.optional(),
    subjectKind: z.enum([
      'project',
      'volume',
      'character',
      'location',
      'item',
      'organization',
      'scene',
      'chapter',
      'atlas_map',
    ]),
    subjectId: id,
    subjectLabel: z.string().min(1).max(200),
    characterTier: z.enum(['S', 'A', 'B', 'C']).optional(),
    score: z.number().min(0).max(100),
    decision: z.enum(['propose', 'batch_queue', 'defer', 'skip']),
    rationaleZh: z.string().min(1).max(1000),
    evidence: z.array(visualOpportunityEvidenceSchema).min(1).max(32),
    dependsOnCandidateIds: z.array(id).max(32).default([]),
    requiresBookStyleKit: z.boolean().default(true),
    recommendedWidth: z.number().int().min(64).max(4096).multipleOf(64),
    recommendedHeight: z.number().int().min(64).max(4096).multipleOf(64),
    opusZeroAnlasEligible: z.boolean(),
    estimatedAnlas: z.number().int().nonnegative(),
    coverSpec: coverLayoutSpecSchema.optional(),
    parentMasterBackgroundAssetId: id.optional(),
    asOfStoryTime: id.nullable().optional(),
    spoilerGuardChecked: z.boolean().default(true),
  })
  .strict()
  .superRefine((candidate, ctx) => {
    if (candidate.assetClass === 'event_cg' && !candidate.eventCgVariant) {
      ctx.addIssue({
        code: 'custom',
        path: ['eventCgVariant'],
        message: 'event_cg candidates must declare eventCgVariant (color_cg or mono_sketch_plate)',
      });
    }
    if (
      (candidate.assetClass === 'book_cover' || candidate.assetClass === 'volume_cover') &&
      !candidate.coverSpec
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['coverSpec'],
        message:
          'book_cover and volume_cover candidates must include coverSpec with platform safe areas',
      });
    }
    if (candidate.dependsOnCandidateIds.includes(candidate.candidateId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['dependsOnCandidateIds'],
        message: 'candidate cannot depend on itself',
      });
    }
  });
export type VisualOpportunityCandidate = z.infer<typeof visualOpportunityCandidateSchema>;

// ── 5. VisualProductionPlan (Acyclic Dependency DAG + Topological Order + Total Estimated Anlas) ──

export interface VisualProductionDagCheckResult {
  readonly ok: boolean;
  readonly error?: string;
}

/**
 * Pure deterministic DAG validator for VisualProductionPlan:
 * verifies unique IDs, all dependencies exist, zero cycles, and topological ordering of executionOrder.
 */
export function validateVisualProductionDag(
  candidates: readonly Pick<VisualOpportunityCandidate, 'candidateId' | 'dependsOnCandidateIds'>[],
  executionOrder: readonly string[],
): VisualProductionDagCheckResult {
  const byId = new Map<
    string,
    Pick<VisualOpportunityCandidate, 'candidateId' | 'dependsOnCandidateIds'>
  >();
  for (const c of candidates) {
    if (byId.has(c.candidateId)) {
      return { ok: false, error: `Duplicate candidateId: ${c.candidateId}` };
    }
    byId.set(c.candidateId, c);
  }
  for (const c of candidates) {
    for (const depId of c.dependsOnCandidateIds) {
      if (!byId.has(depId)) {
        return {
          ok: false,
          error: `Missing dependency "${depId}" referenced by "${c.candidateId}"`,
        };
      }
    }
  }
  // 3-color DFS cycle detection (0 = unvisited, 1 = visiting, 2 = visited)
  const state = new Map<string, 0 | 1 | 2>();
  const dfs = (nodeId: string): boolean => {
    state.set(nodeId, 1);
    const node = byId.get(nodeId)!;
    for (const depId of node.dependsOnCandidateIds) {
      const s = state.get(depId) ?? 0;
      if (s === 1) return false;
      if (s === 0 && !dfs(depId)) return false;
    }
    state.set(nodeId, 2);
    return true;
  };
  for (const c of candidates) {
    if ((state.get(c.candidateId) ?? 0) === 0 && !dfs(c.candidateId)) {
      return {
        ok: false,
        error: `Cycle detected in visual production DAG involving "${c.candidateId}"`,
      };
    }
  }
  // Validate executionOrder uniqueness, membership, and topological precedence
  const position = new Map<string, number>();
  for (let i = 0; i < executionOrder.length; i++) {
    const cid = executionOrder[i];
    if (!byId.has(cid)) {
      return { ok: false, error: `executionOrder contains unknown candidateId "${cid}"` };
    }
    if (position.has(cid)) {
      return { ok: false, error: `executionOrder contains duplicate candidateId "${cid}"` };
    }
    position.set(cid, i);
  }
  for (const cid of executionOrder) {
    const node = byId.get(cid)!;
    const nodePos = position.get(cid)!;
    for (const depId of node.dependsOnCandidateIds) {
      const depPos = position.get(depId);
      if (depPos === undefined) {
        return {
          ok: false,
          error: `Scheduled candidate "${cid}" depends on unscheduled "${depId}"`,
        };
      }
      if (depPos >= nodePos) {
        return {
          ok: false,
          error: `Dependency "${depId}" must appear before "${cid}" in executionOrder`,
        };
      }
    }
  }
  return { ok: true };
}

export const visualProductionPlanSchema = z
  .object({
    planId: id,
    projectId: id,
    policy: visualDirectorPolicySchema,
    cadencePreset: visualCadencePresetSchema,
    bookStyleKitLocked: z.boolean(),
    candidates: z.array(visualOpportunityCandidateSchema),
    executionOrder: z.array(id),
    totalEstimatedAnlas: z.number().int().nonnegative(),
    opusFreeCandidateCount: z.number().int().nonnegative(),
    paidCandidateCount: z.number().int().nonnegative(),
    /** ADR-3 invariant: VisualDirectorEngine is 100% deterministic code with zero LLM token consumption. */
    llmTokensConsumed: z.literal(0),
    generatedAt: z.string().min(1),
  })
  .strict()
  .superRefine((plan, ctx) => {
    const dagCheck = validateVisualProductionDag(plan.candidates, plan.executionOrder);
    if (!dagCheck.ok) {
      ctx.addIssue({
        code: 'custom',
        path: ['executionOrder'],
        message: dagCheck.error ?? 'Invalid visual production DAG',
      });
      return;
    }
    const byId = new Map(plan.candidates.map((c) => [c.candidateId, c]));
    let expectedAnlas = 0;
    let opusFreeCount = 0;
    let paidCount = 0;
    for (const cid of plan.executionOrder) {
      const candidate = byId.get(cid);
      if (!candidate) continue;
      expectedAnlas += candidate.estimatedAnlas;
      if (candidate.opusZeroAnlasEligible && candidate.estimatedAnlas === 0) {
        opusFreeCount += 1;
      } else {
        paidCount += 1;
      }
    }
    if (plan.totalEstimatedAnlas !== expectedAnlas) {
      ctx.addIssue({
        code: 'custom',
        path: ['totalEstimatedAnlas'],
        message: `totalEstimatedAnlas (${plan.totalEstimatedAnlas}) must equal sum of scheduled candidates (${expectedAnlas})`,
      });
    }
    if (plan.opusFreeCandidateCount !== opusFreeCount) {
      ctx.addIssue({
        code: 'custom',
        path: ['opusFreeCandidateCount'],
        message: `opusFreeCandidateCount (${plan.opusFreeCandidateCount}) does not match scheduled free candidates (${opusFreeCount})`,
      });
    }
    if (plan.paidCandidateCount !== paidCount) {
      ctx.addIssue({
        code: 'custom',
        path: ['paidCandidateCount'],
        message: `paidCandidateCount (${plan.paidCandidateCount}) does not match scheduled paid candidates (${paidCount})`,
      });
    }
  });
export type VisualProductionPlan = z.infer<typeof visualProductionPlanSchema>;

// ── 6. Cover Composite Render DTO (P0-12: real composite export + explicit ok/error) ──

export const coverRenderCompositeInputSchema = z.object({
  projectId: id.optional(),
  projectPath: z.string().min(1).max(4096).optional(),
  milestone: z.enum(['milestone_a_concept', 'milestone_b_launch_final', 'volume_relay']).optional(),
  preferredPlatform: coverPlatformPresetSchema.optional(),
  compositionScheme: coverCompositionSchemeSchema.optional(),
  titleRenderMode: z.enum(['konva_vector_overlay_no_text', 'nai_v5_native_text']).optional(),
  titlePosition: coverTitlePositionSchema.default('top'),
  aspectRatio: coverAspectRatioSchema.optional(),
  width: z.number().int().min(64).max(4096).multipleOf(64).optional(),
  height: z.number().int().min(64).max(4096).multipleOf(64).optional(),
  titleText: z.string().max(300).optional(),
  authorText: z.string().max(200).optional(),
  subtitleText: z.string().max(300).optional(),
  backgroundAssetId: id.nullable().optional(),
  outputPath: z.string().min(1).max(4096).optional(),
  setAsProjectCover: z.boolean().optional(),
  compiledPrompt: z.string().max(16000).optional(),
  negativePrompt: z.string().max(8000).optional(),
  estimatedAnlas: z.number().int().nonnegative().optional(),
});
export type CoverRenderCompositeInput = z.infer<typeof coverRenderCompositeInputSchema>;

const coverDualOutputArtifactSchema = z.object({
  outputPath: z.string(),
  relativePath: z.string().optional(),
  assetId: id.optional(),
  byteLength: z.number().int().nonnegative(),
});

export const coverRenderCompositeResultSchema = z.object({
  ok: z.boolean(),
  coverSpec: coverLayoutSpecSchema.optional(),
  titleText: z.string(),
  authorText: z.string(),
  subtitleText: z.string(),
  backgroundAssetId: id.nullable(),
  outputPath: z.string().optional(),
  assetId: id.optional(),
  relativePath: z.string().optional(),
  projectCoverUpdated: z.boolean().optional(),
  coverImageRelPath: z.string().optional(),
  cleanBaseOutputPath: z.string().optional(),
  cleanBaseRelativePath: z.string().optional(),
  cleanBaseAssetId: id.optional(),
  titledOutputPath: z.string().optional(),
  titledRelativePath: z.string().optional(),
  titledAssetId: id.optional(),
  dualOutputs: z
    .object({
      cleanBase: coverDualOutputArtifactSchema,
      titled: coverDualOutputArtifactSchema,
    })
    .optional(),
  byteLength: z.number().int().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  compiledPrompt: z.string().optional(),
  negativePrompt: z.string().optional(),
  estimatedAnlas: z.number().int().nonnegative().optional(),
  renderedAt: z.string().min(1),
  error: z.string().optional(),
});
export type CoverRenderCompositeResult = z.infer<typeof coverRenderCompositeResultSchema>;
