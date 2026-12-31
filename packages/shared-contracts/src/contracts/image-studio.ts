import { z } from 'zod';
import { modelRefSchema } from './model-ref';
import type { ModelRef } from '../ipc';
import {
  imageOperationStartSchema,
  imageOperationHandleSchema,
  imageOperationSelectSchema,
  imageOperationRefineSchema,
  type ImageOperationHandle,
  type ImageOperationStart,
} from './image-operation';
import { imageAuthorPlanSchema, imagePacingPreferencesSchema } from './image-operation';
import { visualProviderEngineSchema } from './visual-operation';

export const studioImageOperationSchema = z.discriminatedUnion('method', [
  z.object({ method: z.literal('start'), input: imageOperationStartSchema }).strict(),
  z
    .object({ method: z.enum(['read', 'reconcile', 'stop']), input: imageOperationHandleSchema })
    .strict(),
  z.object({ method: z.literal('select'), input: imageOperationSelectSchema }).strict(),
  z.object({ method: z.literal('refine'), input: imageOperationRefineSchema }).strict(),
]);
export type StudioImageOperation = z.infer<typeof studioImageOperationSchema>;
export const studioImageModelSchema = modelRefSchema.strict();
export const studioImageReviewSchema = z
  .object({
    handle: imageOperationHandleSchema,
    candidateId: z.string().min(1).max(200),
    reviewId: z.string().uuid(),
    instruction: z.string().trim().min(1).max(8000),
  })
  .strict();
export type StudioImageReview = z.infer<typeof studioImageReviewSchema>;
export const studioImagePlanSchema = imageAuthorPlanSchema
  .extend({
    planningId: z.string().uuid(),
    baseWorkVersionId: z.string().min(1).max(200),
    model: modelRefSchema.strict(),
    purpose: imageOperationStartSchema.shape.purpose,
    variantsPerDirection: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    maxImages: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    expectedRevision: z.number().int().nonnegative(),
    pacing: imagePacingPreferencesSchema.optional(),
  })
  .strict();
export type StudioImagePlan = z.infer<typeof studioImagePlanSchema>;

// Media and usage identities are separate from semantic asset-card IDs and the
// upstream work/version/image IDs. This adds no ninth asset-card variant.
const id = z.string().min(1).max(200);
export const studioBindingSchema = z
  .object({
    closureProjectId: id,
    hostSessionId: id,
    documentId: id,
  })
  .strict();
export type ImageStudioBinding = z.infer<typeof studioBindingSchema>;
export const studioContextInputSchema = z
  .object({
    novelId: id,
    sourceId: id,
    expectedSourceRevision: id,
    horizon: id.nullable(),
    storyTime: id.nullable(),
    viewpoint: id.nullable(),
    referenceRoles: z
      .array(
        z
          .object({
            assetId: id,
            version: z.number().int().nonnegative(),
            role: z.enum(['identity', 'outfit', 'style', 'composition', 'base', 'mask']),
            use: z.enum(['generation', 'review']),
          })
          .strict(),
      )
      .max(32),
    returnTarget: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('image_gen') }).strict(),
      z.object({ kind: z.literal('asset-card'), cardId: id }).strict(),
      z.object({ kind: z.literal('scene'), sceneId: id }).strict(),
      z.object({ kind: z.literal('atlas-map'), mapId: id }).strict(),
      z.object({ kind: z.literal('atlas-object'), objectId: id, mapId: id.optional() }).strict(),
    ]),
  })
  .strict();
export type StudioContextInput = z.infer<typeof studioContextInputSchema>;
export interface StudioPreparedContext extends Omit<StudioContextInput, 'expectedSourceRevision'> {
  sourceRevision: string;
  sourceHash: string;
  snapshot: string;
  prepared: true;
  inputsSent: false;
  sourceQualification: 'not-qualified-for-execution';
}
export const mediaUseSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('project-cover'), subjectId: id, slot: z.literal('cover') }).strict(),
  z
    .object({ kind: z.literal('character-avatar'), subjectId: id, slot: z.literal('avatar') })
    .strict(),
  z.object({ kind: z.literal('scene-illustration'), subjectId: id, slot: id }).strict(),
  z
    .object({ kind: z.literal('atlas-base-image'), subjectId: id, slot: z.literal('base') })
    .strict(),
  z.object({ kind: z.literal('atlas-landmark-visual'), subjectId: id, slot: id }).strict(),
  // Wave 9B additive media adoption targets (all preserve kind + subjectId + slot for backward compatibility)
  z
    .object({ kind: z.literal('volume-cover'), subjectId: id, slot: z.literal('volume_cover') })
    .strict(),
  z
    .object({
      kind: z.literal('character-identity-sheet'),
      subjectId: id,
      slot: z.literal('identity_sheet'),
    })
    .strict(),
  z
    .object({ kind: z.literal('character-portrait'), subjectId: id, slot: z.literal('portrait') })
    .strict(),
  z
    .object({ kind: z.literal('character-stage-portrait'), subjectId: id, slot: id, stageId: id })
    .strict(),
  z
    .object({
      kind: z.literal('character-disguise-portrait'),
      subjectId: id,
      slot: id,
      personaId: id,
    })
    .strict(),
  z
    .object({
      kind: z.literal('card-visual'),
      subjectId: id,
      slot: z.enum([
        'location_concept',
        'master_background',
        'lighting_variant',
        'emblem',
        'prop_ref',
        'motif_moodboard',
        'artifact_icon',
      ]),
    })
    .strict(),
  z
    .object({
      kind: z.literal('chapter-passage-illustration'),
      subjectId: id,
      slot: id,
      passageAnchorHash: z.string().min(1).max(128).optional(),
    })
    .strict(),
  z
    .object({ kind: z.literal('world-sim-event'), subjectId: id, slot: z.literal('cg_snapshot') })
    .strict(),
]);
export type MediaUseTarget = z.infer<typeof mediaUseSchema>;

/** Wave 9B extended return target union (kept separate from StudioContextInput['returnTarget'] to preserve exhaustive switches in existing callers). */
export const extendedStudioReturnTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('image_gen') }).strict(),
  z.object({ kind: z.literal('asset-card'), cardId: id }).strict(),
  z.object({ kind: z.literal('scene'), sceneId: id }).strict(),
  z.object({ kind: z.literal('atlas-map'), mapId: id }).strict(),
  z.object({ kind: z.literal('atlas-object'), objectId: id, mapId: id.optional() }).strict(),
  z
    .object({
      kind: z.literal('chapter-passage'),
      chapterId: id,
      passageAnchorHash: z.string().min(1).max(128),
    })
    .strict(),
  z.object({ kind: z.literal('volume'), volumeId: id }).strict(),
  z.object({ kind: z.literal('world-sim-event'), eventId: id }).strict(),
]);
export type ExtendedStudioReturnTarget = z.infer<typeof extendedStudioReturnTargetSchema>;
export interface StudioMediaAsset {
  assetId: string;
  version: number;
  novelId: string;
  registryId: string;
  relativePath: string;
  sha256: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  width: number;
  height: number;
  provenance: {
    kind: 'import';
    sourceName: string;
    receivedAt: string;
    upstreamVersionId: string | null;
    context?: StudioPreparedContext;
  };
  stage: 'received' | 'imported' | 'indexed' | 'bound' | 'notified';
  error: string | null;
}
export interface StudioMediaUse {
  target: MediaUseTarget;
  assetId: string;
  revision: number;
}
/** Main-read canonical entries. Context is an input locator, requalified by open/prepare. */
export interface StudioSourceEntry {
  kind: 'project' | 'asset-card' | 'scene';
  label: string;
  cardType?: import('./creativeFields/assetCardUnionSchema').AssetCard['type'];
  context: StudioContextInput;
}
/** Main-qualified current canonical adoption targets; bind rechecks both CAS revisions. */
export interface StudioUsageTarget {
  label: string;
  sourceId: string;
  sourceRevision: string;
  target: MediaUseTarget;
}
/** A bounded readonly window of genuine native originals, never a second operation ledger. */
export interface StudioImageOperationHistory {
  entries: readonly {
    handle: ImageOperationHandle;
    start: ImageOperationStart;
    contextSourceId: string | null;
  }[];
  hasMore: boolean;
}
export interface ImageStudioView {
  binding: ImageStudioBinding;
  revision: number;
  projectRevision?: number;
  projectCover?: string | null;
  context?: StudioPreparedContext;
  contextStale?: boolean;
  sourceEntries?: readonly StudioSourceEntry[];
  usageTargets?: readonly StudioUsageTarget[];
  operations?: StudioImageOperationHistory;
  workbench: unknown;
  media: StudioMediaAsset[];
  uses: StudioMediaUse[];
}
export type StudioWireResult =
  | { ok: true; data: unknown; view: ImageStudioView }
  | {
      ok: false;
      error: {
        code: 'unavailable' | 'invalid_input' | 'conflict' | 'not_found' | 'response_failed';
        message: string;
        partial?: 'cover-restored' | 'cover-changed' | 'cover-unresolved';
      };
      recovery?: ImageStudioView;
    };
export type ImageStudioRequest =
  | { projectDir: string; action: 'open'; documentId: string; context?: StudioContextInput }
  | { projectDir: string; action: 'close' | 'read'; binding: ImageStudioBinding }
  | {
      projectDir: string;
      action: 'command';
      binding: ImageStudioBinding;
      name: string;
      input: unknown;
    }
  | { projectDir?: string; action: 'global-command'; name: string; input?: unknown }
  | {
      projectDir: string;
      action: 'draft-handoff';
      binding: ImageStudioBinding;
      base: unknown;
      next: unknown;
    }
  | {
      projectDir: string;
      action: 'import';
      binding: ImageStudioBinding;
      bytes: Uint8Array;
      sourceName: string;
    }
  | {
      projectDir: string;
      action: 'bind';
      binding: ImageStudioBinding;
      assetId: string;
      target: MediaUseTarget;
      expectedRevision: number;
      expectedProjectRevision: number;
    }
  | {
      projectDir: string;
      action: 'operation-prepare';
      binding: ImageStudioBinding;
      model: ModelRef;
    }
  | {
      projectDir: string;
      action: 'operation-plan';
      binding: ImageStudioBinding;
      plan: StudioImagePlan;
    }
  | {
      projectDir: string;
      action: 'operation-review';
      binding: ImageStudioBinding;
      review: StudioImageReview;
    }
  | {
      projectDir: string;
      action: 'operation';
      binding: ImageStudioBinding;
      operation: StudioImageOperation;
    };
/** Safe configuration capabilities from the same target owner used by Studio. No account probe. */
export interface ImageStudioGuideTarget {
  connectionId: string;
  modelId: string;
  label: string;
  capabilities:
    | Omit<import('./image-operation').ImageOperationPreparation, 'source'>['capabilities']
    | null;
}
export const IMAGE_STUDIO_TARGETS_CHANNEL = 'image-studio:read-targets';
export interface ImageStudioApi {
  readTargets?(): Promise<readonly ImageStudioGuideTarget[]>;
  request(input: ImageStudioRequest): Promise<StudioWireResult>;
}
export const IMAGE_STUDIO_CHANNEL = 'image-studio:request';
export const STUDIO_EDIT_COMMANDS = [
  'workbench.session',
  'workbench.commit',
  'workbench.editing',
  'workbench.new',
  'workbench.get',
  'workbench.close',
  'workbench.open',
  'work.save',
  'version.list',
  'version.open',
  'branch.rename',
  'library.cards',
  'collection.list',
  'trash.detached',
  'material.list',
  'material.vibes',
  'vibe.library',
  'dictionary.list',
  'dictionary.lookup',
  'workbench.temp-sync',
  'settings.appearance.get',
  'settings.appearance.save',
  'generate.status',
  'params.set',
  'reference.add-precise',
  'reference.add-vibe',
  'reference.set',
  'reference.remove',
  // Account & Settings
  'account.get',
  'account.save',
  'account.test',
  'account.refresh',
  'account.relay.save',
  'account.relay.test',
  'account.connection.save',
  'account.relay.switch',
  'account.relay.usage',
  'settings.generation.get',
  'settings.generation.set',
  'settings.generation.save',
  'settings.blur.get',
  'settings.blur.set',
  'settings.blur.save',
  'settings.appearance.set',
  'settings.network.get',
  'settings.network.save',
  'settings.network.test',
  'settings.library.get',
  'settings.library.save',
  'usage.get',
  'usage.reset',
  'usage.summary',
  'usage.daily',
  'storage.get-summary',
  'storage.set-trash-cleanup',
  'storage.empty-trash',
  'trash.size',
  'trash.summary',
  'trash.delete-permanently',
  // Built-in AI Assistance
  'settings.ai.get',
  'settings.ai.save',
  'settings.ai.test',
  'ai.test',
  'ai.models',
  'prompt.tidy',
  'paragraph.transform',
  'paragraph.cancel',
  'ai.cancel',
  'library.suggest-names',
  'library.rename-groups',
  'library.rename-many',
  'library.rename',
  // Dictionary & Tags
  'dictionary.suggest',
  'dictionary.set',
  'dictionary.set-many',
  'dictionary.remove',
  'dictionary.translate',
  'dictionary.retranslate',
  'dictionary.retranslate-cancel',
  // Fine-grained Workbench & Multi-character / Inpaint Controls
  'prompt.set',
  'prompt.set-size',
  'prompt.copy',
  'block.add',
  'block.set-text',
  'block.set-type',
  'tag.add',
  'tag.set',
  'tag.remove',
  'tag.move',
  'paragraph.set',
  'character.add',
  'character.set',
  'character.remove',
  'character.clear',
  'inpaint.get',
  'inpaint.save-mask',
  'inpaint.sync',
  'generate.queue',
  // Wave 9B +9 restored generation/refinement commands (Inpaint / Outpaint / DirectorOps / ImageOps)
  'generate.inpaint',
  'generate.estimate-inpaint',
  'generate.outpaint',
  'generate.estimate-outpaint',
  'generate.director',
  'generate.estimate-director',
  'generate.upscale',
  'generate.enhance',
  'generate.estimate-op',
] as const as readonly any[];

export const STUDIO_WAVE9B_EXTENDED_EDIT_COMMANDS = [
  'generate.inpaint',
  'generate.estimate-inpaint',
  'generate.outpaint',
  'generate.estimate-outpaint',
  'generate.director',
  'generate.estimate-director',
  'generate.upscale',
  'generate.enhance',
  'generate.estimate-op',
] as const;
export type StudioWave9bExtendedEditCommand = (typeof STUDIO_WAVE9B_EXTENDED_EDIT_COMMANDS)[number];

// ── Wave 1B C-Tier Studio Evolution, V5 Precise Ref, Director/ImageOp, Queue Pause & Prompt Presets ──

export const EVOLUTION_ADOPTION_BADGES = ['cover', 'portrait', 'scene'] as const;
export const evolutionAdoptionBadgeSchema = z.enum(EVOLUTION_ADOPTION_BADGES);
export type EvolutionAdoptionBadge = z.infer<typeof evolutionAdoptionBadgeSchema>;

export const visualPreciseReferenceInputSchema = z
  .object({
    id: id.optional(),
    name: z.string().max(200).optional(),
    kind: z.enum(['character', 'style', 'character&style', 'outfit', 'costume']).optional(),
    type: z
      .enum([
        'character',
        'character_mainoutfit',
        'style',
        'character&style',
        'character&style_anyoutfit',
        'costume',
        'outfit',
      ])
      .optional(),
    keepOriginalOutfit: z.boolean().optional(),
    strength: z.number().min(0).max(5).default(1),
    fidelity: z.number().min(0).max(1).default(1),
    assetId: id.nullable().optional(),
    thumbnail: z.string().max(4096).nullable().optional(),
    imageBase64: z.string().min(1).optional(),
  })
  .strict();
export type VisualPreciseReferenceInput = z.infer<typeof visualPreciseReferenceInputSchema>;

export const evolutionGraphQuerySchema = z
  .object({
    projectId: id,
    projectDir: z.string().min(1).max(4096).optional(),
    projectPath: z.string().min(1).max(4096).optional(),
    activeNodeId: id.nullable().optional(),
    collapsedIds: z.array(id).max(500).optional(),
    searchQuery: z.string().max(500).optional(),
    keepAncestorsOnSearch: z.boolean().optional(),
  })
  .strict();
export type EvolutionGraphQuery = z.infer<typeof evolutionGraphQuerySchema>;

export const evolutionForkInputSchema = z
  .object({
    projectId: id,
    projectDir: z.string().min(1).max(4096).optional(),
    projectPath: z.string().min(1).max(4096).optional(),
    parentNodeId: id,
    branchName: z.string().trim().min(1).max(120).optional(),
    prompt: z.string().max(16000).optional(),
    negativePrompt: z.string().max(8000).optional(),
    derivationKind: z
      .enum([
        'variant',
        'img2img',
        'inpaint',
        'outpaint',
        'director_op',
        'upscale',
        'enhance',
        'lighting_variant',
      ])
      .default('variant'),
    width: z.number().int().min(64).max(4096).multipleOf(64).optional(),
    height: z.number().int().min(64).max(4096).multipleOf(64).optional(),
    steps: z.number().int().min(1).max(50).optional(),
    cfgScale: z.number().min(1).max(20).optional(),
    sampler: z.string().min(1).max(100).optional(),
    seed: z.number().int().nonnegative().optional(),
    preciseReferences: z.array(visualPreciseReferenceInputSchema).max(16).optional(),
    createProposal: z.boolean().default(false),
    engine: z.string().min(1).max(80).optional(),
    sampleCount: z.number().int().min(1).max(16).optional(),
    stopAnlas: z.number().int().nonnegative().optional(),
  })
  .strict();
export type EvolutionForkInput = z.infer<typeof evolutionForkInputSchema>;

export const evolutionBranchMutateInputSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('rename'),
      projectId: id,
      projectDir: z.string().min(1).max(4096).optional(),
      projectPath: z.string().min(1).max(4096).optional(),
      branchId: id,
      name: z.string().trim().min(1).max(120),
    })
    .strict(),
  z
    .object({
      action: z.literal('delete'),
      projectId: id,
      projectDir: z.string().min(1).max(4096).optional(),
      projectPath: z.string().min(1).max(4096).optional(),
      branchId: id,
    })
    .strict(),
  z
    .object({
      action: z.literal('adopt'),
      projectId: id,
      projectDir: z.string().min(1).max(4096).optional(),
      projectPath: z.string().min(1).max(4096).optional(),
      assetId: id,
      badge: evolutionAdoptionBadgeSchema,
      subjectId: id.optional(),
      slot: id.optional(),
    })
    .strict(),
]);
export type EvolutionBranchMutateInput = z.infer<typeof evolutionBranchMutateInputSchema>;

export const evolutionDiffInputSchema = z
  .object({
    projectId: id,
    projectDir: z.string().min(1).max(4096).optional(),
    projectPath: z.string().min(1).max(4096).optional(),
    beforeNodeId: id,
    afterNodeId: id,
  })
  .strict();
export type EvolutionDiffInput = z.infer<typeof evolutionDiffInputSchema>;

export const DIRECTOR_TOOL_IDS = [
  'bg-removal',
  'lineart',
  'sketch',
  'colorize',
  'emotion',
  'declutter',
] as const;
import { DIRECTOR_EMOTIONS } from './visual-studio-constants';
export { DIRECTOR_EMOTIONS };

export const directorToolRunInputSchema = z
  .object({
    projectId: id,
    projectDir: z.string().min(1).max(4096).optional(),
    projectPath: z.string().min(1).max(4096).optional(),
    sourceAssetId: id,
    tool: z.enum(DIRECTOR_TOOL_IDS),
    emotion: z.enum(DIRECTOR_EMOTIONS).optional(),
    prompt: z.string().max(4000).optional(),
    defry: z.number().int().min(0).max(5).optional(),
    authorActionId: id,
    engine: z.string().min(1).max(80).optional(),
  })
  .strict();
export type DirectorToolRunInput = z.infer<typeof directorToolRunInputSchema>;

export const imageOpRunInputSchema = z
  .object({
    projectId: id,
    projectDir: z.string().min(1).max(4096).optional(),
    projectPath: z.string().min(1).max(4096).optional(),
    sourceAssetId: id,
    operation: z.enum(['outpaint', 'upscale', 'enhance']),
    authorActionId: id,
    engine: z.string().min(1).max(80).optional(),
    prompt: z.string().max(16000).optional(),
    negativePrompt: z.string().max(8000).optional(),
    edges: z
      .object({
        top: z.number().int().min(0).max(1024).default(0),
        right: z.number().int().min(0).max(1024).default(0),
        bottom: z.number().int().min(0).max(1024).default(0),
        left: z.number().int().min(0).max(1024).default(0),
      })
      .strict()
      .optional(),
    scale: z
      .union([z.literal(1), z.literal(1.5), z.literal(2), z.literal(4), z.literal('max')])
      .optional(),
    magnitude: z.number().int().min(1).max(5).optional(),
    strength: z.number().min(0.01).max(0.99).optional(),
    noise: z.number().min(0).max(0.99).optional(),
    steps: z.number().int().min(1).max(50).optional(),
    cfgScale: z.number().min(1).max(20).optional(),
    seed: z.number().int().nonnegative().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.operation === 'outpaint') {
      const e = val.edges;
      if (!e || (e.top === 0 && e.right === 0 && e.bottom === 0 && e.left === 0)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['edges'],
          message: 'outpaint 必须至少向一个方向扩展大于 0 像素的边距',
        });
      } else {
        for (const side of ['top', 'right', 'bottom', 'left'] as const) {
          if (e[side] % 64 !== 0) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['edges', side],
              message: `outpaint 扩展边距 ${side} 必须为 64 的倍数`,
            });
          }
        }
      }
    }
  });
export type ImageOpRunInput = z.infer<typeof imageOpRunInputSchema>;

export const queueBatchControlInputSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('status'),
      projectId: id,
      projectDir: z.string().min(1).max(4096).optional(),
      projectPath: z.string().min(1).max(4096).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('pauseQueue'),
      projectId: id,
      projectDir: z.string().min(1).max(4096).optional(),
      projectPath: z.string().min(1).max(4096).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('resumeQueue'),
      projectId: id,
      projectDir: z.string().min(1).max(4096).optional(),
      projectPath: z.string().min(1).max(4096).optional(),
      authorActionId: id.optional(),
      stopAnlas: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('reorderQueue'),
      projectId: id,
      projectDir: z.string().min(1).max(4096).optional(),
      projectPath: z.string().min(1).max(4096).optional(),
      jobIds: z.array(id).max(200),
    })
    .strict(),
]);
export type QueueBatchControlInput = z.infer<typeof queueBatchControlInputSchema>;

export const promptBlockRecordSchema = z
  .object({
    blockId: id,
    name: z.string().trim().min(1).max(160),
    polarity: z.enum(['positive', 'negative']),
    category: z.string().max(80).default('general'),
    content: z.string().min(1).max(8000),
    tags: z.array(z.string().min(1).max(120)).max(64).default([]),
    scope: z.enum(['project', 'global']).default('global'),
    ratingScope: z.enum(['general', 'adult_only']).default('general'),
    projectId: id.nullable().optional(),
    updatedAt: z.string().min(1),
  })
  .strict();
export type PromptBlockRecord = z.infer<typeof promptBlockRecordSchema>;

export const fullPromptPresetRecordSchema = z
  .object({
    presetId: id,
    name: z.string().trim().min(1).max(160),
    description: z.string().max(1000).optional(),
    positivePrompt: z.string().max(16000).default(''),
    negativePrompt: z.string().max(8000).default(''),
    characters: z
      .array(
        z
          .object({
            id: id,
            name: z.string().max(120).optional(),
            prompt: z.string().max(4000),
            negativePrompt: z.string().max(2000).default(''),
            position: z.string().max(16).optional(),
          })
          .strict(),
      )
      .max(22)
      .default([]),
    width: z.number().int().min(64).max(4096).multipleOf(64).optional(),
    height: z.number().int().min(64).max(4096).multipleOf(64).optional(),
    model: z.string().max(80).optional(),
    steps: z.number().int().min(1).max(50).optional(),
    cfgScale: z.number().min(0).max(20).optional(),
    sampler: z.string().max(80).optional(),
    preciseReferences: z.array(visualPreciseReferenceInputSchema).max(16).optional(),
    scope: z.enum(['project', 'global']).default('global'),
    ratingScope: z.enum(['general', 'adult_only']).default('general'),
    projectId: id.nullable().optional(),
    updatedAt: z.string().min(1),
  })
  .strict();
export type FullPromptPresetRecord = z.infer<typeof fullPromptPresetRecordSchema>;

export const promptPresetsMutateInputSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('saveBlock'),
      projectId: id.optional(),
      projectDir: z.string().min(1).max(4096).optional(),
      projectPath: z.string().min(1).max(4096).optional(),
      block: promptBlockRecordSchema.omit({ updatedAt: true }).extend({
        blockId: id.optional(),
        updatedAt: z.string().optional(),
      }),
    })
    .strict(),
  z
    .object({
      action: z.literal('deleteBlock'),
      projectId: id.optional(),
      projectDir: z.string().min(1).max(4096).optional(),
      projectPath: z.string().min(1).max(4096).optional(),
      blockId: id,
      scope: z.enum(['project', 'global']).default('global'),
    })
    .strict(),
  z
    .object({
      action: z.literal('savePreset'),
      projectId: id.optional(),
      projectDir: z.string().min(1).max(4096).optional(),
      projectPath: z.string().min(1).max(4096).optional(),
      preset: fullPromptPresetRecordSchema.omit({ updatedAt: true }).extend({
        presetId: id.optional(),
        updatedAt: z.string().optional(),
      }),
    })
    .strict(),
  z
    .object({
      action: z.literal('deletePreset'),
      projectId: id.optional(),
      projectDir: z.string().min(1).max(4096).optional(),
      projectPath: z.string().min(1).max(4096).optional(),
      presetId: id,
      scope: z.enum(['project', 'global']).default('global'),
    })
    .strict(),
]);
export type PromptPresetsMutateInput = z.infer<typeof promptPresetsMutateInputSchema>;

// ── Live Visual Studio Multi-Tab Draft Mirror & AI Co-Edit Bridge ──

export const VISUAL_STUDIO_LIVE_MAX_TABS = 16 as const;

export const visualStudioLiveCharPointSchema = z
  .object({
    id: z.string().min(1).max(120),
    label: z.string().max(120).default(''),
    cardId: z.string().min(1).max(200).optional(),
    genderTag: z.enum(['1girl', '1boy', '1person']).default('1girl'),
    dna: z.string().max(4000).default(''),
    outfit: z.string().max(4000).default(''),
    x: z.number().min(0).max(1).default(0.5),
    y: z.number().min(0).max(1).default(0.5),
  })
  .strict();
export type VisualStudioLiveCharPoint = z.infer<typeof visualStudioLiveCharPointSchema>;

export const visualStudioLiveCharPointPatchSchema = z
  .object({
    id: z.string().min(1).max(120).optional(),
    label: z.string().max(120).optional(),
    cardId: z.string().min(1).max(200).optional(),
    genderTag: z.enum(['1girl', '1boy', '1person']).optional(),
    dna: z.string().max(4000).optional(),
    outfit: z.string().max(4000).optional(),
    x: z.number().min(0).max(1).optional(),
    y: z.number().min(0).max(1).optional(),
  })
  .strict();
export type VisualStudioLiveCharPointPatch = z.infer<typeof visualStudioLiveCharPointPatchSchema>;

export const visualStudioLiveTabSummarySchema = z
  .object({
    tabId: z.string().min(1).max(120),
    title: z.string().max(160),
    activeNodeId: z.string().min(1).max(200).nullable().optional(),
    positive: z.string().max(24000).default(''),
    negative: z.string().max(12000).default(''),
    engine: visualProviderEngineSchema.default('novelai_v5_full'),
    sizeKey: z.string().min(1).max(64).default('832x1216'),
    steps: z.number().int().min(1).max(50).default(28),
    seed: z
      .union([z.number().int().nonnegative(), z.string().max(64)])
      .nullable()
      .optional(),
    charPoints: z.array(visualStudioLiveCharPointSchema).max(12).optional(),
    sceneAtmosphere: z.string().max(4000).optional(),
    parentAssetId: z.string().min(1).max(200).nullable().optional(),
    branchId: z.string().min(1).max(200).nullable().optional(),
    sourceProposalId: z.string().min(1).max(200).nullable().optional(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type VisualStudioLiveTabSummary = z.infer<typeof visualStudioLiveTabSummarySchema>;

export const visualStudioLiveDraftSnapshotSchema = z
  .object({
    projectPath: z.string().min(1).max(4096),
    activeTabId: z.string().min(1).max(120),
    tabs: z.array(visualStudioLiveTabSummarySchema).max(VISUAL_STUDIO_LIVE_MAX_TABS),
  })
  .strict();
export type VisualStudioLiveDraftSnapshot = z.infer<typeof visualStudioLiveDraftSnapshotSchema>;

export const visualStudioDraftPatchFieldsSchema = z
  .object({
    positive: z.string().max(24000).optional(),
    addTags: z.array(z.string().trim().min(1).max(300)).max(64).optional(),
    removeTags: z.array(z.string().trim().min(1).max(300)).max(64).optional(),
    negative: z.string().max(12000).optional(),
    sceneAtmosphere: z.string().max(4000).optional(),
    sizeKey: z.string().min(1).max(64).optional(),
    steps: z.number().int().min(1).max(50).optional(),
    engine: visualProviderEngineSchema.optional(),
    charPointsPatch: z.array(visualStudioLiveCharPointPatchSchema).max(12).optional(),
    parentAssetId: z.string().min(1).max(200).optional(),
    branchId: z.string().min(1).max(200).optional(),
    sourceProposalId: z.string().min(1).max(200).optional(),
  })
  .strict();
export type VisualStudioDraftPatchFields = z.infer<typeof visualStudioDraftPatchFieldsSchema>;

export const visualStudioDraftPatchActionSchema = z.enum(['patch', 'create_tab', 'switch_tab']);
export type VisualStudioDraftPatchAction = z.infer<typeof visualStudioDraftPatchActionSchema>;

export const visualStudioDraftPatchPayloadSchema = z
  .object({
    projectPath: z.string().min(1).max(4096),
    targetTabId: z.string().min(1).max(120).optional(),
    action: visualStudioDraftPatchActionSchema,
    title: z.string().trim().min(1).max(160).optional(),
    summary: z.string().trim().min(1).max(400),
    patch: visualStudioDraftPatchFieldsSchema.optional(),
  })
  .strict();
export type VisualStudioDraftPatchPayload = z.infer<typeof visualStudioDraftPatchPayloadSchema>;

export const visualStudioDraftPatchedEventSchema = z
  .object({
    patchId: z.string().min(1).max(120),
    appliedAt: z.number().int().nonnegative(),
    projectPath: z.string().min(1).max(4096),
    targetTabId: z.string().min(1).max(120),
    action: visualStudioDraftPatchActionSchema,
    title: z.string().max(160).optional(),
    summary: z.string().min(1).max(400),
    patch: visualStudioDraftPatchFieldsSchema.optional(),
    tab: visualStudioLiveTabSummarySchema.optional(),
  })
  .strict();
export type VisualStudioDraftPatchedEvent = z.infer<typeof visualStudioDraftPatchedEventSchema>;

export interface VisualStudioSyncLiveDraftResult {
  readonly ok: true;
  readonly projectPath: string;
  readonly activeTabId: string;
  readonly tabCount: number;
  readonly syncedAt: number;
}

export interface VisualStudioLockedStylePackSummary {
  readonly id: string;
  readonly name: string;
  readonly artistString: string;
  readonly qualityPrefix: string;
  readonly eraAndMediumTags: string[];
  readonly negativeGuardUc: string;
  readonly naturalLanguageStyleGuide: {
    readonly medium: string;
    readonly lighting: string;
    readonly palette: string;
    readonly brushworkAndTexture: string;
    readonly cameraLanguage: string;
    readonly avoidances: string[];
  };
}

export interface VisualStudioRecentAssetSummary {
  readonly assetId: string;
  readonly relativePath: string;
  readonly label?: string;
  readonly prompt?: string;
  readonly negativePrompt?: string;
  readonly seed?: number | null;
  readonly model?: string;
  readonly branchId?: string;
  readonly createdAt: string;
}
