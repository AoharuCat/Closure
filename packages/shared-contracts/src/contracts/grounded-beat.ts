import { z } from 'zod';
import { sourceRefSchema } from './source-lifecycle';
import { readEvidenceBudgetSchema } from './read-evidence';
import { nativeReadContextSchema } from './read-context';
import { chapterFinalSourceText } from './chapter-final-landing';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().min(1).max(1024);
export const groundedBeatSourceHintSchema = z.strictObject({
  runId: id,
  chapterId: id,
  candidateSha256: sha,
});
export type GroundedBeatSourceHint = z.infer<typeof groundedBeatSourceHintSchema>;
const chapterSourceRefSchema = sourceRefSchema.refine(
  (ref) =>
    ref.domain === 'chapter-file' && ref.work.namespace === 'project' && ref.revision !== undefined,
);
const operation = z.strictObject({ projectPath: id, sessionId: id, originalRequestId: id });
export const groundedBeatReferenceSchema = z
  .strictObject({
    version: z.literal(1),
    sourceRef: chapterSourceRefSchema,
    episodeId: id,
    candidate: groundedBeatSourceHintSchema,
    author: z.strictObject({
      kind: z.literal('manual-chapter'),
      operation,
      inputEntryId: id,
      packetSha256: sha,
    }),
    landing: z.strictObject({ occurrenceKey: id, paramsHash: sha }),
    // Source revision hashes raw bytes. Body offsets follow stripChapterFrontmatter;
    // full UTF-16 string offsets address readChapterSourceChecked's BOM-stripped CRLF-to-LF text, never raw byte offsets.
    span: z.strictObject({
      coordinateSpace: z.literal('chapter-body-bom-stripped-crlf-lf'),
      bodyStart: z.number().int().nonnegative(),
      bodyEnd: z.number().int().positive(),
      fullStart: z.number().int().nonnegative(),
      fullEnd: z.number().int().positive(),
      spanSha256: sha,
    }),
  })
  .refine(
    (ref) =>
      ref.sourceRef.sourceId === ref.candidate.chapterId &&
      ref.span.bodyEnd > ref.span.bodyStart &&
      ref.span.fullEnd > ref.span.fullStart,
  );
export type GroundedBeatReference = z.infer<typeof groundedBeatReferenceSchema>;
/** Source-bound automatic publication claim; never a manual chapter original. */
export const publishedSourceSpanSchema = z
  .strictObject({
    kind: z.literal('published-source-span'),
    version: z.literal(1),
    sourceRef: chapterSourceRefSchema,
    episodeId: id,
    span: groundedBeatReferenceSchema.shape.span,
  })
  .refine((ref) => ref.span.bodyEnd > ref.span.bodyStart && ref.span.fullEnd > ref.span.fullStart);
export type PublishedSourceSpan = z.infer<typeof publishedSourceSpanSchema>;
export const beatOccurrenceQueryFields = {
  projection: z.literal('source-occurrences').optional(),
  budget: readEvidenceBudgetSchema.optional(),
};
export const queryPromiseRequestSchema = z.object({
  sceneId: z.string().optional(),
  episodeId: z.string().optional(),
  ...beatOccurrenceQueryFields,
  projection: z.enum(['source-occurrences', 'actual-progress']).optional(),
});

/** Hint only. The host must locate and requalify actual acceptance and bytes. */
export function groundedBeatSourceHint(
  artifacts: Readonly<Record<string, unknown>>,
  hash: (value: unknown) => string,
): GroundedBeatSourceHint | undefined {
  if (chapterFinalSourceText(artifacts) === undefined) return undefined;
  const accepted = artifacts.chapter_accept as { runId?: unknown; chapterId?: unknown } | undefined;
  const parsed = groundedBeatSourceHintSchema.safeParse({
    runId: accepted?.runId,
    chapterId: accepted?.chapterId,
    candidateSha256: hash(accepted),
  });
  return parsed.success ? parsed.data : undefined;
}

export const groundedBeatOccurrenceSchema = z.strictObject({
  occurrenceId: sha,
  sourceRef: chapterSourceRefSchema,
  episodeId: id,
  quote: z.string().min(1),
  span: groundedBeatReferenceSchema.shape.span,
});
export type GroundedBeatOccurrence = z.infer<typeof groundedBeatOccurrenceSchema>;
export const groundedBeatOccurrenceProjectionSchema = z.strictObject({
  ok: z.literal(true),
  projection: z.literal('source-occurrences'),
  domain: z.literal('textual-grounding'),
  coverage: z.enum(['supported', 'no-qualified-occurrences', 'incomplete']),
  semanticVerification: z.literal('unverified'),
  temporalEventQualification: z.literal('unverified'),
  // Display projection only. Full context refinements require fields omitted here;
  // Zod refuses .pick() on a refined object. Reuse the existing field schemas.
  scope: z
    .object({
      version: nativeReadContextSchema.shape.version,
      workId: nativeReadContextSchema.shape.workId,
      contextSha256: nativeReadContextSchema.shape.contextSha256,
      h: nativeReadContextSchema.shape.h,
      t: nativeReadContextSchema.shape.t,
      pov: nativeReadContextSchema.shape.pov,
      target: nativeReadContextSchema.shape.target,
    })
    .strict(),
  occurrences: z.array(groundedBeatOccurrenceSchema).max(512),
  gaps: z
    .array(
      z.enum([
        'actual-event-time-unverified',
        'source-work-limit',
        'grounding-proof-missing',
        'source-outside-scope-or-unverified',
        'wire-budget-exhausted',
        'grounding-source-or-anchor-changed',
        'ledger-envelope-unverified',
      ]),
    )
    .max(7),
  budget: readEvidenceBudgetSchema,
});
