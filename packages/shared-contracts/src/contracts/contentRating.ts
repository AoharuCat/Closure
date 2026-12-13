import { z } from 'zod';
import { modelRefSchema } from './model-ref';
import { decisionBackendSchema } from './decision';
import { sourceRefSchema, sameSourceIdentity, sameSourceRevision } from './source-lifecycle';

/** Closure's versioned intensity axes, not national age-rating equivalents. */
export const CONTENT_RATING_RUBRIC_VERSION = 'closure-content-v1';
export const sexContentLevelSchema = z.enum(['S0', 'S1', 'S2', 'S3', 'S4']);
export const violenceContentLevelSchema = z.enum(['V0', 'V1', 'V2', 'V3']);
export type SexContentLevel = z.infer<typeof sexContentLevelSchema>;
export type ViolenceContentLevel = z.infer<typeof violenceContentLevelSchema>;
export const contentRatingLevelsSchema = z.strictObject({
  sex: sexContentLevelSchema,
  violence: violenceContentLevelSchema,
});
export type ContentRatingLevels = z.infer<typeof contentRatingLevelsSchema>;

export const persistedContentRatingTagSchema = z.strictObject({
  sex: sexContentLevelSchema,
  violence: violenceContentLevelSchema,
  r18: z.boolean().default(false),
  rubricVersion: z.string().min(1).default(CONTENT_RATING_RUBRIC_VERSION),
  contentHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .optional(),
  origin: z.enum(['manual', 'automatic']).default('automatic'),
  updatedAt: z.string().datetime({ offset: true }).optional(),
});
export type PersistedContentRatingTag = z.infer<typeof persistedContentRatingTagSchema>;

export const EXPLICIT_R18_TAG_TOKENS = [
  'r18',
  'r-18',
  'r18+',
  'r-18+',
  'r18g',
  'r-18g',
  '18+',
  'nsfw',
  'nc-17',
  'nc17',
  '成人',
  '成人向',
] as const;

const EXPLICIT_R18_TAG_SET = new Set<string>(EXPLICIT_R18_TAG_TOKENS);

function matchesR18Token(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return false;
  if (EXPLICIT_R18_TAG_SET.has(normalized)) return true;
  return normalized
    .split(/[\s,|/;、]+/)
    .some((token) => token.length > 0 && EXPLICIT_R18_TAG_SET.has(token));
}

/** Case-insensitive explicit adult/R18 label detector for zero-model pre-generation routing. */
export function hasExplicitR18Tag(
  tags?: readonly string[] | null,
  contentRating?: string | null,
): boolean {
  if (matchesR18Token(contentRating)) return true;
  if (!Array.isArray(tags)) return false;
  return tags.some((tag) => matchesR18Token(tag));
}

/** Manual tags stay valid across edits; automatic tags bind to exact SHA-256 contentHash. */
export function isPersistedContentRatingCurrent(
  tag: PersistedContentRatingTag | undefined,
  currentContentHash: string,
): boolean {
  if (!tag) return false;
  if (tag.origin === 'manual') return true;
  if (!tag.contentHash || !currentContentHash) return false;
  return tag.contentHash.toLowerCase() === currentContentHash.toLowerCase();
}

export const contentRatingSourceSchema = sourceRefSchema.superRefine((source, ctx) => {
  if (
    !source.revision ||
    !source.clock ||
    !source.contentHash ||
    !/^[a-f0-9]{64}$/i.test(source.contentHash)
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'Rating sources require exact revision, clock and SHA-256 contentHash',
    });
  }
});
/** Coverage refers to mechanically prepared units, including any sampling/unsupported modality gaps. */
export const contentRatingCoverageSchema = z
  .strictObject({
    scopeId: z.string().min(1),
    unit: z.enum(['characters', 'pages', 'frames', 'milliseconds', 'records']),
    totalUnits: z.number().int().nonnegative(),
    ranges: z.array(
      z.strictObject({
        start: z.number().int().nonnegative(),
        end: z.number().int().nonnegative(),
      }),
    ),
    modalities: z.array(z.enum(['text', 'image', 'audio', 'video'])).min(1),
    method: z.string().min(1),
    complete: z.boolean(),
    gaps: z.array(z.string().min(1)),
  })
  .superRefine((coverage, ctx) => {
    let end = 0;
    let covered = 0;
    for (const range of coverage.ranges) {
      if (range.start < end || range.end <= range.start || range.end > coverage.totalUnits) {
        ctx.addIssue({
          code: 'custom',
          path: ['ranges'],
          message: 'Coverage ranges must be ordered, nonoverlapping and within source units',
        });
      }
      end = range.end;
      covered += range.end - range.start;
    }
    if (coverage.complete && (coverage.gaps.length > 0 || covered !== coverage.totalUnits)) {
      ctx.addIssue({
        code: 'custom',
        path: ['complete'],
        message: 'Complete coverage requires every unit and no modality/context gaps',
      });
    }
  });
export type ContentRatingCoverage = z.infer<typeof contentRatingCoverageSchema>;

const observationIdentity = {
  id: z.string().min(1),
  source: contentRatingSourceSchema,
  coverage: contentRatingCoverageSchema,
  rubricVersion: z.string().min(1),
  model: modelRefSchema,
  backend: decisionBackendSchema,
  modelRevision: z.string().min(1).optional(),
  adapterVersion: z.string().min(1),
  observedAt: z.string().datetime({ offset: true }),
  origin: z.enum(['automatic', 'manual']),
};
export const contentRatingObservationSchema = z
  .discriminatedUnion('status', [
    z.strictObject({
      ...observationIdentity,
      status: z.literal('current'),
      levels: contentRatingLevelsSchema,
      /** Descriptors describe evidence/context; e.g. sexual violence is not an intensity shortcut. */
      descriptors: z.array(z.string().min(1)),
      evidence: z.array(
        z.strictObject({
          start: z.number().int().nonnegative(),
          end: z.number().int().positive(),
          descriptor: z.string().min(1),
        }),
      ),
    }),
    z.strictObject({
      ...observationIdentity,
      status: z.literal('unknown'),
      reason: z.string().min(1),
    }),
    z.strictObject({
      ...observationIdentity,
      status: z.literal('stale'),
      reason: z.string().min(1),
    }),
    z.strictObject({
      ...observationIdentity,
      status: z.literal('error'),
      reason: z.string().min(1),
    }),
  ])
  .superRefine((observation, ctx) => {
    if (observation.status !== 'current') return;
    for (const anchor of observation.evidence) {
      if (
        anchor.end <= anchor.start ||
        !observation.coverage.ranges.some(
          (range) => anchor.start >= range.start && anchor.end <= range.end,
        )
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['evidence'],
          message: 'Evidence must be inside actually covered source units',
        });
      }
    }
  });
export type ContentRatingObservation = z.infer<typeof contentRatingObservationSchema>;

/** User-requested output limits are distinct from observed input content. */
export const requestedContentRatingSchema = z.strictObject({
  maxSex: sexContentLevelSchema.optional(),
  maxViolence: violenceContentLevelSchema.optional(),
  rubricVersion: z.string().min(1),
  /** Preserve broader original wording; two axes cannot prove an overall age rating. */
  originalConstraint: z.string().min(1).optional(),
});
export type RequestedContentRating = z.infer<typeof requestedContentRatingSchema>;

export function isCurrentContentRating(
  observation: ContentRatingObservation,
  expected: {
    source: z.infer<typeof contentRatingSourceSchema>;
    coverage: ContentRatingCoverage;
    rubricVersion: string;
    model: z.infer<typeof modelRefSchema>;
    modelRevision?: string;
    backend: z.infer<typeof decisionBackendSchema>;
    adapterVersion: string;
  },
): boolean {
  return (
    observation.status === 'current' &&
    sameSourceIdentity(observation.source, expected.source) &&
    sameSourceRevision(observation.source, expected.source) &&
    observation.source.contentHash === expected.source.contentHash &&
    JSON.stringify(observation.coverage) === JSON.stringify(expected.coverage) &&
    observation.rubricVersion === expected.rubricVersion &&
    observation.backend === expected.backend &&
    observation.model.keyId === expected.model.keyId &&
    observation.model.modelId === expected.model.modelId &&
    observation.modelRevision === expected.modelRevision &&
    observation.adapterVersion === expected.adapterVersion
  );
}

/** Content-addressed cross-turn / cross-model reuse check for unchanged qualified source ratings. */
export function isReusableSourceContentRating(
  observation: ContentRatingObservation,
  expected: {
    source: z.infer<typeof contentRatingSourceSchema>;
    contentHash: string;
    rubricVersion: string;
  },
): boolean {
  return (
    observation.status === 'current' &&
    observation.coverage.complete &&
    Boolean(expected.contentHash) &&
    sameSourceIdentity(observation.source, expected.source) &&
    observation.source.contentHash?.toLowerCase() === expected.contentHash.toLowerCase() &&
    observation.rubricVersion === expected.rubricVersion
  );
}
