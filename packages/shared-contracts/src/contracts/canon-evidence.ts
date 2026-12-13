import { z } from 'zod';

const id = z.string().min(1).max(200);
const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);

/** Hard physical ceiling on multimodal canonical visual evidence images per writer/reviewer turn. */
export const CANONICAL_VISUAL_EVIDENCE_MAX_IMAGES = 3 as const;

/** Hard ceiling on total visual evidence token budget per turn (aligned with tokenEstimator.ts). */
export const CANONICAL_VISUAL_EVIDENCE_MAX_TOKENS = 7_500 as const;

export const CANONICAL_VISUAL_EVIDENCE_SCOPES = [
  'character',
  'location',
  'item',
  'scene',
  'cover',
] as const;
export const canonicalVisualEvidenceScopeSchema = z.enum(CANONICAL_VISUAL_EVIDENCE_SCOPES);
export type CanonicalVisualEvidenceScope = z.infer<typeof canonicalVisualEvidenceScopeSchema>;

export const canonicalVisualEvidencePreparedImageSchema = z
  .object({
    b64Json: z.string().min(1),
    mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
    width: z.number().int().min(1).max(1568),
    height: z.number().int().min(1).max(1568),
    estimatedTokens: z.number().int().positive().max(CANONICAL_VISUAL_EVIDENCE_MAX_TOKENS),
  })
  .strict();
export type CanonicalVisualEvidencePreparedImage = z.infer<
  typeof canonicalVisualEvidencePreparedImageSchema
>;

export const canonicalVisualEvidenceImageSchema = z
  .object({
    assetId: id,
    sha256: sha256Hex,
    scope: canonicalVisualEvidenceScopeSchema,
    subjectId: id,
    subjectName: z.string().min(1).max(200),
    slot: z.string().min(1).max(120),
    resolvedStageId: id.nullable().optional(),
    resolvedPersonaId: id.nullable().optional(),
    /** True when POV spoiler firewall substituted a public disguise portrait instead of true form. */
    disguiseRedacted: z.boolean().default(false),
    asOfStoryTime: id.nullable().optional(),
    /** Deterministic text anchor always preserved for non-vision fallback and drift checks. */
    visualSummaryAnchor: z.string().min(1).max(2000),
    preparedImage: canonicalVisualEvidencePreparedImageSchema.optional(),
  })
  .strict();
export type CanonicalVisualEvidenceImage = z.infer<typeof canonicalVisualEvidenceImageSchema>;

export const canonicalVisualEvidenceSchema = z
  .object({
    version: z.literal(1),
    projectId: id,
    mode: z.enum(['multimodal', 'text_anchor_fallback', 'disabled']),
    scope: canonicalVisualEvidenceScopeSchema.optional(),
    scopesIncluded: z
      .array(canonicalVisualEvidenceScopeSchema)
      .max(CANONICAL_VISUAL_EVIDENCE_SCOPES.length),
    asOfHorizon: id.nullable(),
    asOfStoryTime: id.nullable(),
    viewpointCharacterId: id.nullable(),
    /** Strictly capped at <= 3 images physically. */
    images: z.array(canonicalVisualEvidenceImageSchema).max(CANONICAL_VISUAL_EVIDENCE_MAX_IMAGES),
    /** Non-empty deterministic fallback summary whenever text fallback is active or images are omitted. */
    fallbackTextSummary: z.string().max(8000),
    totalEstimatedTokens: z.number().int().nonnegative().max(CANONICAL_VISUAL_EVIDENCE_MAX_TOKENS),
    omittedCount: z.number().int().nonnegative().default(0),
    /** Spoiler firewall (as-of-T + active masquerade redaction) must always be applied before injection. */
    spoilerFirewallApplied: z.literal(true),
  })
  .strict()
  .superRefine((evidence, ctx) => {
    if (evidence.images.length > CANONICAL_VISUAL_EVIDENCE_MAX_IMAGES) {
      ctx.addIssue({
        code: 'custom',
        path: ['images'],
        message: `CanonicalVisualEvidence cannot exceed ${CANONICAL_VISUAL_EVIDENCE_MAX_IMAGES} images`,
      });
    }
    let imageTokenSum = 0;
    for (let i = 0; i < evidence.images.length; i++) {
      const item = evidence.images[i];
      if (item.preparedImage) {
        if (evidence.mode === 'text_anchor_fallback') {
          ctx.addIssue({
            code: 'custom',
            path: ['images', i, 'preparedImage'],
            message: 'text_anchor_fallback mode must not carry binary preparedImage payloads',
          });
        }
        imageTokenSum += item.preparedImage.estimatedTokens;
      }
    }
    if (imageTokenSum > CANONICAL_VISUAL_EVIDENCE_MAX_TOKENS) {
      ctx.addIssue({
        code: 'custom',
        path: ['totalEstimatedTokens'],
        message: `Sum of image tokens (${imageTokenSum}) exceeds hard ceiling ${CANONICAL_VISUAL_EVIDENCE_MAX_TOKENS}`,
      });
    }
    if (evidence.totalEstimatedTokens < imageTokenSum) {
      ctx.addIssue({
        code: 'custom',
        path: ['totalEstimatedTokens'],
        message:
          'totalEstimatedTokens cannot be less than the sum of preparedImage.estimatedTokens',
      });
    }
    if (
      evidence.mode === 'text_anchor_fallback' &&
      evidence.fallbackTextSummary.trim().length === 0
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['fallbackTextSummary'],
        message: 'fallbackTextSummary must be non-empty in text_anchor_fallback mode',
      });
    }
    if (evidence.mode === 'disabled' && evidence.images.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['images'],
        message: 'disabled mode cannot carry visual evidence images',
      });
    }
  });
export type CanonicalVisualEvidence = z.infer<typeof canonicalVisualEvidenceSchema>;
