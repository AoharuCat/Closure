import { z } from 'zod';
import { sourceRefSchema, type SourceRef } from './source-lifecycle';
import type { PiNativeOneShotResult, PiNativeOperationRef } from './piDialoguePorts';

const id = z.string().min(1).max(200);
export const IMAGE_OPERATION_KIND = 'closure.image-operation-action';
export const IMAGE_OPERATION_TASK = 'closure.image-operation-http';

export const imageOperationTargetSchema = z
  .object({
    carrier: z.enum(['http', 'codex-cli']),
    connectionId: id,
    configurationRevision: id,
    modelId: id,
    executionIdentity: id,
  })
  .strict();
export type ImageOperationTarget = z.infer<typeof imageOperationTargetSchema>;
export const imageOperationSourceSchema = z
  .object({
    ref: sourceRefSchema,
    horizon: id.nullable(),
    storyTime: id.nullable(),
    viewpoint: id.nullable(),
  })
  .strict();
export type ImageOperationSource = z.infer<typeof imageOperationSourceSchema>;
/** Actual Main preparation, with source/configuration requalified before effects. */
export interface ImageOperationPreparation {
  source: ImageOperationSource;
  target: ImageOperationTarget;
  capabilities: {
    generation: 'configured';
    referenceEdit: 'configured' | 'unverified';
    batch: 'configured' | 'unverified';
    admittedSamples: 1 | 3;
    remoteVerification: 'unverified';
    managedReferences?: { base: boolean; vibe: boolean; precise: boolean; inpaint: boolean };
  };
}
/** Actual observation and native locators; this is not a fabricated delivery receipt. */
export interface ImageOperationPixelObservation {
  readonly assetId: string;
  readonly assetVersion: number;
  readonly contentHash: string;
  readonly operation: PiNativeOperationRef;
  readonly nativeAnswerEntryId: string;
  readonly nativeOriginalRequestId: string;
  readonly modelRef: PiNativeOneShotResult['modelRef'];
  readonly replayed: boolean;
  readonly observed: string;
}
/** @deprecated Artificial image cooldown/interval wait has been removed; accepted only for legacy payload compatibility and ignored at runtime. */
export const imagePacingPreferencesSchema = z
  .object({
    enabled: z.boolean().optional(),
    minorSeconds: z.number().int().min(0).max(86400).optional(),
    majorSeconds: z.number().int().min(0).max(86400).optional(),
    newCompositionSeconds: z.number().int().min(0).max(86400).optional(),
  })
  .passthrough();
export type ImagePacingPreferences = z.infer<typeof imagePacingPreferencesSchema>;
export const imageAuthorPlanSchema = z
  .object({
    intent: z.string().trim().min(1).max(8000),
    directionCount: z.number().int().min(1).max(32),
  })
  .strict();
export const imageOperationStartSchema = z
  .object({
    operationId: z.string().uuid(),
    workVersionId: id,
    directionId: id,
    target: imageOperationTargetSchema,
    source: imageOperationSourceSchema,
    samples: z.number().int().min(1).max(3),
    /** Explicit accepted author control, not a token/provider-account allowance. */
    maxImages: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    planning: imageAuthorPlanSchema.optional(),
    /** @deprecated Ignored at runtime; retained as optional legacy compatibility field so persisted records never fail validation. */
    pacing: imagePacingPreferencesSchema.optional(),
    purpose: z.enum([
      'portrait',
      'avatar',
      'costume',
      'era',
      'reference-edit',
      'location',
      'prop',
      'emblem',
      'scene',
      'cover',
      'passage',
    ]),
    size: z.string().max(100).optional(),
    quality: z.string().max(100).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.samples * (value.planning?.directionCount ?? 1) > value.maxImages) {
      ctx.addIssue({
        code: 'custom',
        path: ['maxImages'],
        message: 'requested exploration exceeds the declared image limit',
      });
    }
  });
export type ImageOperationStart = z.infer<typeof imageOperationStartSchema>;
export const imageOperationHandleSchema = z
  .object({
    operationId: z.string().uuid(),
    conversationId: z.string().regex(/^[1-9][0-9]*$/),
  })
  .strict();
export type ImageOperationHandle = z.infer<typeof imageOperationHandleSchema>;
export const imageOperationSelectSchema = z
  .object({
    handle: imageOperationHandleSchema,
    actionId: z.string().uuid(),
    expectedRevision: z.number().int().nonnegative(),
    candidateId: id,
  })
  .strict();
export type ImageOperationSelect = z.infer<typeof imageOperationSelectSchema>;
/** The original custom request dimensions: 64-pixel grid and bounded inpaint area. */
export const imageOperationInpaintSizeSchema = z
  .object({
    width: z.number().int().min(64).max(2048).multipleOf(64),
    height: z.number().int().min(64).max(2048).multipleOf(64),
  })
  .strict()
  .refine((size) => size.width * size.height <= 1536 * 2048, {
    message: 'inpaint size exceeds the area limit',
  });
const imageInpaintSchema = z
  .object({
    mask: z
      .object({
        assetId: id,
        assetVersion: z.number().int().positive(),
        contentHash: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict(),
    rect: z
      .object({
        x: z.number().int().nonnegative(),
        y: z.number().int().nonnegative(),
        width: z.number().int().min(64),
        height: z.number().int().min(64),
      })
      .strict(),
    strength: z.number().min(0.01).max(1).optional(),
    fullSize: z.boolean().optional(),
    size: imageOperationInpaintSizeSchema.optional(),
  })
  .strict();
export const imageOperationRefineSchema = z
  .object({
    handle: imageOperationHandleSchema,
    actionId: z.string().uuid(),
    expectedRevision: z.number().int().nonnegative(),
    candidateId: id,
    workVersionId: id,
    instruction: z.string().trim().min(1).max(8000),
    keep: z.array(z.string().max(1000)).max(32),
    samples: z.number().int().min(1).max(3),
    inpaint: imageInpaintSchema.optional(),
  })
  .strict();
export type ImageOperationRefine = z.infer<typeof imageOperationRefineSchema>;

export interface ImageOperationCandidate {
  candidateId: string;
  directionId: string;
  sampleId: string;
  operationId: string;
  projectId: string;
  sourceRevision: string;
  assetId: string;
  assetVersion: number;
  contentHash: string;
  studioVersionId: string;
  status: 'received' | 'imported' | 'missing' | 'invalid';
  parentCandidateId: string | null;
  references: readonly {
    assetId: string;
    version: number;
    contentHash: string;
    role: 'base' | 'identity' | 'style' | 'mask';
    use: 'generation';
  }[];
  /** Actual raw crop underlying a local full-source inpaint derivative; one provider sample. */
  rawProviderImage?: { contentHash: string; assetId: string; assetVersion: number };
  seed: null;
}
export interface ImageOperationSavedPlan {
  planningId: string;
  brief: {
    summary: string;
    claims: readonly {
      kind: 'fact' | 'inference' | 'proposal' | 'temporary';
      text: string;
      sourceIds: readonly string[];
    }[];
    identity: string;
    outfit: string;
    style: string;
    era: string;
    sceneState: string;
    keep: readonly string[];
    avoid: readonly string[];
    checks: readonly string[];
  };
  directions: readonly {
    id: string;
    title: string;
    description: string;
    workVersionId: string;
    keep: readonly string[];
    change: readonly string[];
    requestedCount: 1 | 2 | 3;
  }[];
  native: {
    operation: PiNativeOperationRef;
    nativeEntryId: string;
    modelRef: PiNativeOneShotResult['modelRef'];
    replayed: boolean;
  };
}
/** A projection of native action/task/attempt facts and the existing Studio media. */
export interface ImageOperationView {
  handle: ImageOperationHandle;
  runId: string;
  revision: number;
  /** Output-only IDs from this operation's qualified persisted native author actions. */
  acceptedActionIds?: string[];
  source: {
    projectId: string;
    sourceId: string;
    sourceRevision: string;
    qualificationId: string;
    horizon: string | null;
    storyTime: string | null;
    viewpoint: string | null;
  };
  target: ImageOperationTarget;
  purpose: ImageOperationStart['purpose'];
  phase:
    | 'planning'
    | 'queued'
    | 'interval'
    | 'exploring'
    | 'awaiting-selection'
    | 'selected'
    | 'refining'
    | 'stopped';
  plan?: ImageOperationSavedPlan;
  planningStatus?: { state: 'planning' | 'ready' | 'unknown' | 'failed'; error?: string };
  maxImages: number;
  remainingImages: number;
  pacing?: {
    phase: 'queued' | 'interval' | 'blocked';
    remainingMs: number;
    until: number | null;
    reason: string | null;
  };
  candidates: readonly ImageOperationCandidate[];
  selectedCandidateId: string | null;
  manualDraftRevision: string;
  requestedCount: number;
  receivedCount: number;
  importedCount: number;
  attempts: readonly {
    taskId: string;
    attemptId: string | null;
    state: 'pending' | 'running' | 'received' | 'unknown' | 'failed' | 'stopped';
    error?: string;
  }[];
  /** Image APIs do not establish token usage or per-image cost. */
  usage: 'unknown';
}

export interface ImageOperationApi {
  start(input: ImageOperationStart): Promise<ImageOperationView>;
  read(handle: ImageOperationHandle): Promise<ImageOperationView>;
  reconcile(handle: ImageOperationHandle): Promise<ImageOperationView>;
  select(input: ImageOperationSelect): Promise<ImageOperationView>;
  refine(input: ImageOperationRefine): Promise<ImageOperationView>;
  stop(handle: ImageOperationHandle): Promise<ImageOperationView>;
}

/** Native records reference existing source authority; they do not define a second source clock. */
export type ImageOperationSourceRef = SourceRef;
