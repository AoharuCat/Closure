import { z } from 'zod';
import { researchSuspensionSchema } from './research-brief';
import { revisionGuardArtifactSchema } from './revision-guard';
import {
  AUTHENTICITY_FLAG_VALUES,
  FINDING_BASIS_VALUES,
  REVIEW_ATTRIBUTION_VALUES,
} from './chapter-integration';

/** Retained output bytes only; no candidate or execution authority. */
export const incompleteChapterOutputSchema = z
  .object({
    reason: z.enum(['output-limit', 'stream-interrupted']),
    rawContent: z.string(),
    previousCompleteDraft: z
      .object({ text: z.string(), title: z.string().optional(), wordCount: z.number().optional() })
      .strict()
      .optional(),
  })
  .strict();
export type IncompleteChapterOutput = z.infer<typeof incompleteChapterOutputSchema>;

const stageReviewSchema = z
  .object({
    runId: z.string().min(1),
    pausedStage: z.enum(['brief', 'draft', 'final', 'revision-guard']),
    incompleteOutput: incompleteChapterOutputSchema.optional(),
    draftContent: z.string().optional(),
    briefContent: z.unknown().optional(),
    revisionGuard: revisionGuardArtifactSchema.optional(),
    researchSuspension: researchSuspensionSchema.optional(),
    reviewSummary: z
      .object({
        verdict: z.string(),
        reasons: z.array(z.string()),
        loopCount: z.number().int().nonnegative(),
        capExhausted: z.boolean(),
      })
      .strict()
      .optional(),
    lintReport: z.string().optional(),
  })
  .strict();
const planReviewSchema = z
  .object({
    runId: z.string().min(1),
    escalatePause: z.literal(true),
    planEscalate: z
      .object({
        verdict: z.literal('escalate'),
        loopLabel: z.literal('plan'),
        summary: z.string(),
        findings: z
          .array(
            z
              .object({
                dimension: z.string().refine((value) => value.trim().length > 0),
                severity: z.enum(['hard', 'soft']),
                grounding: z.string().refine((value) => value.trim().length > 0),
                note: z.string().refine((value) => value.trim().length > 0),
              })
              .strict(),
          )
          .min(1),
      })
      .strict(),
  })
  .strict();
const readerReviewSchema = z
  .object({
    runId: z.string().min(1),
    escalatePause: z.literal(true),
    routeDecision: z
      .object({
        decision: z.literal('escalate_user'),
        reason: z.string(),
        deviation: z.literal(true).optional(),
      })
      .strict(),
    escalateFindings: z
      .array(
        z
          .object({
            severity: z.enum(['block', 'warn']),
            quote: z.string().min(1),
            location: z.string().min(1),
            explanation: z.string().min(1),
            subClass: z.string().optional(),
            attribution: z.enum(REVIEW_ATTRIBUTION_VALUES).optional(),
            flag: z.enum(AUTHENTICITY_FLAG_VALUES).optional(),
            basis: z.enum(FINDING_BASIS_VALUES).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(8),
  })
  .strict();

/** Display facts only. Neither this snapshot nor its revision authorizes a resume. */
export const currentChapterReviewSchema = z
  .object({
    projectPath: z.string().min(1),
    sessionId: z.string().min(1),
    runId: z.string().min(1),
    revision: z.number().int().positive().safe(),
    snapshotHash: z.string().regex(/^[a-f0-9]{64}$/),
    at: z.number().int().nonnegative().safe(),
    /** Pre-chapter pauses (`brief` / `planEscalate`) may omit or leave `chapterId` empty and identify the target by `episodeId`. */
    chapterId: z.string().default(''),
    episodeId: z.string().min(1).optional(),
    summary: z.union([stageReviewSchema, planReviewSchema, readerReviewSchema]),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.summary.runId !== value.runId) {
      ctx.addIssue({
        code: 'custom',
        path: ['summary', 'runId'],
        message: 'summary.runId must match runId',
      });
    }
    const isPreChapterStage =
      ('pausedStage' in value.summary && value.summary.pausedStage === 'brief') ||
      'planEscalate' in value.summary;
    const hasChapterId = value.chapterId.trim().length > 0;
    const hasEpisodeId = typeof value.episodeId === 'string' && value.episodeId.trim().length > 0;
    if (!hasChapterId && (!isPreChapterStage || !hasEpisodeId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['chapterId'],
        message: isPreChapterStage
          ? 'brief/planEscalate review requires chapterId or episodeId'
          : 'chapterId is required for chapter-stage review',
      });
    }
  });

export type CurrentChapterReview = z.infer<typeof currentChapterReviewSchema>;
export type CurrentChapterReviewInput = z.input<typeof currentChapterReviewSchema>;

export const currentChapterReviewUnavailableReasonSchema = z.enum([
  'session-aborted',
  'checkpoint-unavailable',
]);
export type CurrentChapterReviewUnavailableReason = z.infer<
  typeof currentChapterReviewUnavailableReasonSchema
>;

/** Proven paused native pointer whose current display could not be projected; not an execution grant. */
export const currentChapterReviewUnavailableSchema = z
  .object({
    projectPath: z.string().min(1),
    sessionId: z.string().min(1),
    runId: z.string().min(1),
    /** Actual retained version time only; a missing/corrupt version supplies no time. */
    at: z.number().int().nonnegative().safe().optional(),
    unavailableReason: currentChapterReviewUnavailableReasonSchema.optional(),
  })
  .strict();
export type CurrentChapterReviewUnavailable = z.infer<typeof currentChapterReviewUnavailableSchema>;
export type CurrentChapterReviewRead = {
  review: CurrentChapterReview | null;
  unavailable: CurrentChapterReviewUnavailable | null;
};
