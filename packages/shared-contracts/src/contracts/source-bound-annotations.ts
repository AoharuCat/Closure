import { z } from 'zod';
import {
  promiseBeatKindSchema,
  promiseSemanticClaimSchema,
} from './creativeFields/promiseRegistry';
import { epistemicPatchMetaSchema } from './epistemic-gating';
import { publishedSourceSpanSchema } from './grounded-beat';
import { sourceRefSchema } from './source-lifecycle';
import { narrativeWorkDomainSchema } from './narrative-time/scene-plan';
import { anchorValueSchema, expressionSchema, calendarRefSchema } from './narrative-time/value';
import type { WorldPatchInput } from './world-state';
export { publishedSourceSpanSchema, type PublishedSourceSpan } from './grounded-beat';

const id = z.string().min(1).max(256);
export const sourceAnnotationLocatorSchema = z
  .strictObject({
    quote: z.string().min(1).max(32000),
    bodyStart: z.number().int().nonnegative().safe(),
    bodyEnd: z.number().int().positive().safe(),
  })
  .refine(
    (value) =>
      value.bodyEnd > value.bodyStart && value.bodyEnd - value.bodyStart === value.quote.length,
  );
// Deliberately acyclic: these are the existing patch claim's three primitive
// fields. A runtime world-state import here would create a Zod initializer cycle.
const claimSchema = z.strictObject({
  subjectId: id,
  path: z.string().min(1).max(2048),
  value: z.json(),
}) satisfies z.ZodType<Pick<WorldPatchInput, 'subjectId' | 'path' | 'value'>>;
const timeFields = {
  domain: narrativeWorkDomainSchema,
  original: expressionSchema,
  calendar: calendarRefSchema.optional(),
  value: anchorValueSchema,
  basisRefs: z.array(sourceRefSchema).max(64),
};
const candidateTime = z.strictObject({ ...timeFields, source: sourceAnnotationLocatorSchema });
const boundTime = z.strictObject({ ...timeFields, source: publishedSourceSpanSchema });
const assertionFields = {
  domain: z.enum(['world-fact', 'character-belief', 'reader-perceived', 'author-plan', 'unknown']),
  // Semantic labels are model/author supplied, never inferred from field names.
  predicate: z.string().min(1).optional(),
  participants: z.array(id).optional(),
  direction: z.enum(['directed', 'symmetric', 'unknown']).optional(),
  perspectiveSubjectId: id.optional(),
  changeEventId: id.optional(),
  contradicts: z.array(id).optional(),
};
const patchTarget = z.strictObject({
  sliceId: id,
  patchIndex: z.number().int().nonnegative().safe(),
  inputSha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const promiseFields = {
  occurrenceId: id,
  promiseId: id,
  arrangementId: id.optional(),
  sceneRef: id.optional(),
  kind: promiseBeatKindSchema,
  semanticClaim: promiseSemanticClaimSchema,
};
// Historical field name, explicit namespace: characterSubjectId is an author
// character CARD ID. Native capture joins the exact stored card/world pair;
// claim.subjectId is independently an actual WORLD SUBJECT ID.
const candidateCognition = z
  .strictObject({
    characterSubjectId: id,
    claim: claimSchema,
    acquisition: z
      .strictObject({ source: sourceAnnotationLocatorSchema, time: candidateTime.optional() })
      .optional(),
    disclosure: z
      .strictObject({ source: sourceAnnotationLocatorSchema, time: candidateTime.optional() })
      .optional(),
    epistemicMeta: epistemicPatchMetaSchema.optional(),
  })
  .refine((value) => value.acquisition !== undefined || value.disclosure !== undefined);
const boundCognition = z
  .strictObject({
    characterSubjectId: id,
    claim: claimSchema,
    acquisition: z
      .strictObject({ source: publishedSourceSpanSchema, time: boundTime.optional() })
      .optional(),
    disclosure: z
      .strictObject({ source: publishedSourceSpanSchema, time: boundTime.optional() })
      .optional(),
    epistemicMeta: epistemicPatchMetaSchema.optional(),
  })
  .refine((value) => value.acquisition !== undefined || value.disclosure !== undefined);

/** Explicit model assertions. Missing dimensions stay unknown, including time. */
export const sourceAnnotationCandidateSchema = z
  .strictObject({
    id,
    source: sourceAnnotationLocatorSchema,
    promise: z.strictObject({ ...promiseFields, eventTime: candidateTime.optional() }).optional(),
    cognition: candidateCognition.optional(),
    worldPatch: z
      .strictObject({
        patchIndex: z.number().int().nonnegative().safe(),
        ...assertionFields,
        time: candidateTime.optional(),
      })
      .optional(),
    worldPatchTime: z
      .strictObject({ patchIndex: z.number().int().nonnegative().safe(), time: candidateTime })
      .optional(),
  })
  .refine(
    (value) =>
      value.promise !== undefined ||
      value.cognition !== undefined ||
      value.worldPatchTime !== undefined ||
      value.worldPatch !== undefined,
  );
export type SourceAnnotationCandidate = z.infer<typeof sourceAnnotationCandidateSchema>;
/** Accepted only by reopening the exact original native publication, not parsing. */
export const sourceBoundAnnotationSchema = z
  .strictObject({
    id,
    source: publishedSourceSpanSchema,
    promise: z.strictObject({ ...promiseFields, eventTime: boundTime.optional() }).optional(),
    cognition: boundCognition.optional(),
    worldPatch: z
      .strictObject({ target: patchTarget, ...assertionFields, time: boundTime.optional() })
      .optional(),
    worldPatchTime: z
      .strictObject({
        target: z.strictObject({
          sliceId: id,
          patchIndex: z.number().int().nonnegative().safe(),
          inputSha256: z.string().regex(/^[0-9a-f]{64}$/),
        }),
        time: boundTime,
      })
      .optional(),
  })
  .refine(
    (value) =>
      value.promise !== undefined ||
      value.cognition !== undefined ||
      value.worldPatchTime !== undefined ||
      value.worldPatch !== undefined,
  );
export type SourceBoundAnnotation = z.infer<typeof sourceBoundAnnotationSchema>;
export const sourceBoundAnnotationsSchema = z
  .array(sourceBoundAnnotationSchema)
  .max(512)
  .refine(
    (rows) => new Set(rows.map((row) => row.id)).size === rows.length,
    'Duplicate annotation identity',
  )
  .refine((rows) => {
    const ids = rows.flatMap((row) => (row.promise ? [row.promise.occurrenceId] : []));
    return new Set(ids).size === ids.length;
  }, 'Duplicate occurrence identity');

export const worldPublicationEvidenceSchema = z.strictObject({
  annotations: sourceBoundAnnotationsSchema,
  patchBindings: z
    .array(
      z.strictObject({
        sliceId: id,
        patchIndex: z.number().int().nonnegative().safe(),
        patchId: id,
        inputSha256: z.string().regex(/^[0-9a-f]{64}$/),
        publishedSha256: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    )
    .max(1024),
});
export type WorldPublicationEvidence = z.infer<typeof worldPublicationEvidenceSchema>;
