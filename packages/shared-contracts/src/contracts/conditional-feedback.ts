import { z } from 'zod';
import {
  CONDITIONAL_FEEDBACK_CHAPTER_KINDS,
  CONDITIONAL_FEEDBACK_MAX_INSTRUCTION_CHARS,
  CONDITIONAL_FEEDBACK_MAX_RULES,
  CONDITIONAL_FEEDBACK_MAX_TITLE_CHARS,
  CONDITIONAL_FEEDBACK_RATING_SCOPES,
  CONDITIONAL_FEEDBACK_RULE_LAYERS,
  CONDITIONAL_FEEDBACK_SCOPES,
  CONDITIONAL_FEEDBACK_TTL_SOURCE_KINDS,
  EPHEMERAL_REVISION_NOTE_MAX_CHARS,
} from './conditional-feedback-matcher';

export * from './conditional-feedback-matcher';

export const conditionalFeedbackScopeSchema = z.enum(CONDITIONAL_FEEDBACK_SCOPES);
export const conditionalFeedbackChapterKindSchema = z.enum(CONDITIONAL_FEEDBACK_CHAPTER_KINDS);
export const conditionalFeedbackRatingScopeSchema = z.enum(CONDITIONAL_FEEDBACK_RATING_SCOPES);
export const conditionalFeedbackRuleLayerSchema = z.enum(CONDITIONAL_FEEDBACK_RULE_LAYERS);
export const conditionalFeedbackTtlSourceKindSchema = z.enum(CONDITIONAL_FEEDBACK_TTL_SOURCE_KINDS);

export const conditionalFeedbackTtlSchema = z
  .object({
    remainingChapters: z.number().int().min(0).max(999).optional(),
    expiresAfterEpisodeId: z.string().trim().min(1).max(128).optional(),
    autoDisableOnCleanPasses: z.number().int().min(1).max(99).optional(),
    cleanPassStreak: z.number().int().min(0).max(999).optional(),
    sourceKind: conditionalFeedbackTtlSourceKindSchema.optional(),
  })
  .strict();

export const conditionalFeedbackConditionSchema = z
  .object({
    always: z.boolean().optional(),
    characterIds: z.array(z.string().trim().min(1)).max(32).optional(),
    philosophyLenses: z.array(z.string().trim().min(1)).max(16).optional(),
    sceneTags: z.array(z.string().trim().min(1)).max(32).optional(),
    chapterKinds: z.array(conditionalFeedbackChapterKindSchema).max(4).optional(),
  })
  .strict();

export const conditionalFeedbackRuleSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(CONDITIONAL_FEEDBACK_MAX_TITLE_CHARS),
    instruction: z.string().trim().min(1).max(CONDITIONAL_FEEDBACK_MAX_INSTRUCTION_CHARS),
    enabled: z.boolean().default(true),
    applyTo: z.array(conditionalFeedbackScopeSchema).min(1).max(4),
    condition: conditionalFeedbackConditionSchema.default({}),
    ratingScope: conditionalFeedbackRatingScopeSchema.optional(),
    priority: z.number().int().min(-100).max(100).optional(),
    ttl: conditionalFeedbackTtlSchema.optional(),
    autoRewrite: z.boolean().optional(),
    ruleLayer: conditionalFeedbackRuleLayerSchema.optional(),
  })
  .strict();

export const conditionalFeedbackRulesListSchema = z
  .array(conditionalFeedbackRuleSchema)
  .max(CONDITIONAL_FEEDBACK_MAX_RULES);

export const ephemeralRevisionNoteSchema = z
  .object({
    text: z.string().trim().min(1).max(EPHEMERAL_REVISION_NOTE_MAX_CHARS),
    createdAtIso: z.string().min(1),
    targetChapterId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
