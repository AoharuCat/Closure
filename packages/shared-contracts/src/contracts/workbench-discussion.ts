import { z } from 'zod';
import { UNIFIED_RETRIEVAL_TOOL_IDS } from './unified-retrieval';
import { workbenchDraftRefSchema } from './workbench';
export const workbenchDiscussionMaterialSchema = z
  .object({
    ref: workbenchDraftRefSchema,
    title: z.string().max(500),
    body: z.string().max(1_000_000),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type WorkbenchDiscussionMaterial = z.infer<typeof workbenchDiscussionMaterialSchema>;
/** Exact one-round plan, separate from formal-write authority. */
export const WORKBENCH_DISCUSSION_QUESTION_PREFIX = 'workbench-discussion:';
const BASE_WORKBENCH_DISCUSSION_READ_TOOLS = [
  'query_app_help',
  'query_story',
  'query_relations',
  'catalog_entries',
  'get_entry',
  'query_mentions',
  'chapter_list',
  'chapter_read',
  'query_chapter_summary',
  'query_arc_summary',
  'scene_graph_read',
  'outline_read',
  'query_promise',
  'query_cognition_graph',
  'query_world_state',
  'query_craft',
  'project_meta',
  'query_world_slice',
  'find_world_refs',
  'build_world_snapshot',
  'query_cognition',
  'info_release_map_read',
  'query_arc',
  'feedback_ledger_read',
  'memory_query',
  'emotion_curve_read',
  'growth_curve_read',
  'pacing_curve_read',
  'craft_terms_read',
  'decon_canon_read',
  'diagnose_impacts',
  'atlas_capabilities',
  'atlas_read',
  'atlas_scene_readback',
  'atlas_route',
  'atlas_check',
] as const;
export const WORKBENCH_DISCUSSION_READ_TOOLS = Object.freeze([
  ...new Set([...BASE_WORKBENCH_DISCUSSION_READ_TOOLS, ...UNIFIED_RETRIEVAL_TOOL_IDS]),
]) as ReadonlyArray<
  | (typeof BASE_WORKBENCH_DISCUSSION_READ_TOOLS)[number]
  | (typeof UNIFIED_RETRIEVAL_TOOL_IDS)[number]
>;
const id = z.string().min(1).max(256),
  text = (n: number) =>
    z
      .string()
      .min(1)
      .max(n)
      .refine((value) => value.trim().length > 0);
export const workbenchChildRoundTargetSchema = z
  .object({
    projectPath: text(32768),
    leaderSessionId: id,
    sessionId: id,
    conversationId: z.string().regex(/^[1-9][0-9]*$/),
    requestId: text(4096),
    answerEntryId: z.string().regex(/^[1-9][0-9]*$/),
    answerSha256: z.string().regex(/^[a-f0-9]{64}$/),
    bindingSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type WorkbenchChildRoundTarget = z.infer<typeof workbenchChildRoundTargetSchema>;
export const workbenchChildRoundTargetInputSchema = z
  .object({
    projectPath: text(32768),
    parentSessionId: id,
    sessionId: id,
    operation: z
      .object({ projectPath: text(32768), sessionId: id, originalRequestId: text(4096) })
      .strict()
      .optional(),
  })
  .strict();
export const workbenchChildRoundActionInputSchema = z
  .object({ projectPath: text(32768), sessionId: id, actionId: id })
  .strict();
export const workbenchChildRoundActionReceiptSchema = z
  .object({
    actionId: id,
    requestId: text(4096),
    state: z.enum(['unknown', 'recorded', 'completed', 'recovery']),
    target: workbenchChildRoundTargetSchema.optional(),
    conversationId: z
      .string()
      .regex(/^[1-9][0-9]*$/)
      .optional(),
    inputEntryId: z
      .string()
      .regex(/^[1-9][0-9]*$/)
      .optional(),
    inputSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    answerEntryId: z
      .string()
      .regex(/^[1-9][0-9]*$/)
      .optional(),
    children: z
      .array(
        z
          .object({
            sessionId: id,
            requestId: id,
            memberId: id,
            state: z.enum(['claimed', 'bound']),
          })
          .strict(),
      )
      .max(3),
  })
  .strict();
export type WorkbenchChildRoundActionReceipt = z.infer<
  typeof workbenchChildRoundActionReceiptSchema
>;

export const workbenchDiscussionRequestSchema = z
  .object({
    id,
    topic: text(4000),
    objective: text(2000),
    method: text(2000),
    draftRefs: z.array(workbenchDraftRefSchema).max(20).optional(),
    round: z.literal(1),
    maxRounds: z.number().int().min(1).max(30),
    members: z
      .array(
        z
          .object({
            id,
            perspective: text(200),
            instruction: text(2000),
            continueFrom: workbenchChildRoundTargetSchema.optional(),
            modelOverride: text(500).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(3),
    basis: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('proposal') }).strict(),
      z.object({ kind: z.literal('current-author-child-round-action') }).strict(),
      z
        .object({
          kind: z.literal('interpreted-current-author-request'),
          excerpt: text(4000),
          explanation: text(2000),
        })
        .strict(),
    ]),
  })
  .strict()
  .refine(
    (value) => new Set(value.members.map((member) => member.id)).size === value.members.length,
    'Duplicate member',
  );
export type WorkbenchDiscussionRequest = z.infer<typeof workbenchDiscussionRequestSchema>;
export const workbenchDiscussionPlanRefSchema = z
  .object({
    projectPath: text(32768),
    sessionId: id,
    conversationId: z.string().regex(/^[1-9][0-9]*$/),
    id,
    entryId: z.string().regex(/^[1-9][0-9]*$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type WorkbenchDiscussionPlanRef = z.infer<typeof workbenchDiscussionPlanRefSchema>;
export const workbenchDiscussionPlanSchema = z
  .object({
    ref: workbenchDiscussionPlanRefSchema,
    topic: text(4000),
    objective: text(2000),
    method: text(2000),
    materials: z.array(workbenchDiscussionMaterialSchema).max(20).optional(),
    readTools: z.array(id).max(WORKBENCH_DISCUSSION_READ_TOOLS.length).optional(),
    round: z.literal(1),
    maxRounds: z.number().int().min(1).max(30),
    members: z
      .array(
        z
          .object({
            id,
            perspective: text(200),
            instruction: text(2000),
            continueFrom: workbenchChildRoundTargetSchema.optional(),
            modelRef: z.object({ keyId: id, modelId: text(1000) }).strict(),
          })
          .strict(),
      )
      .min(1)
      .max(3),
    admission: z.enum([
      'proposed',
      'interpreted-current-author-request',
      'author-candidate',
      'author-child-round-action',
      'declined',
    ]),
    claimedMemberIds: z.array(id).max(3),
  })
  .strict();
export type WorkbenchDiscussionPlan = z.infer<typeof workbenchDiscussionPlanSchema>;
export const workbenchDiscussionAnswerSchema = z
  .object({
    projectPath: text(32768),
    sessionId: id,
    plan: workbenchDiscussionPlanRefSchema,
    questionId: text(512),
    answerId: id,
    answer: z
      .object({
        kind: z.literal('candidate'),
        index: z.union([z.literal(0), z.literal(1)]),
        text: z.string().max(4000),
      })
      .strict(),
  })
  .strict();
export type WorkbenchDiscussionAnswer = z.infer<typeof workbenchDiscussionAnswerSchema>;
/** Process-owned single-use member capability; serialized lookalikes do not qualify. */
export interface PiNativeDiscussionClaim {
  readonly kind: 'native-discussion-claim';
}
const normalizeExcerptText = (s: string) => s.replace(/\s+/g, ' ').trim();
const compactExcerptText = (s: string) => s.replace(/[\s「」『』"']/g, '');
export const matchesCurrentAuthorCorpus = (
  excerpt: string,
  root: { input: { text: string }; turnAuthorTexts?: readonly string[] },
): boolean => {
  const corpus = [root.input.text, ...(root.turnAuthorTexts ?? [])];
  if (corpus.some((text) => text.includes(excerpt))) return true;
  const normExcerpt = normalizeExcerptText(excerpt);
  const compactExcerpt = compactExcerptText(excerpt);
  if (!normExcerpt) return false;
  if (
    corpus.some(
      (text) =>
        normalizeExcerptText(text).includes(normExcerpt) ||
        (compactExcerpt.length >= 2 && compactExcerptText(text).includes(compactExcerpt)),
    )
  )
    return true;
  const segments = excerpt
    .split(/\s*(?:\/|\||\n|；|;)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (
    segments.length > 1 &&
    segments.every((seg) => {
      const c = compactExcerptText(seg);
      return (
        c.length > 0 &&
        corpus.some((text) => text.includes(seg) || compactExcerptText(text).includes(c))
      );
    })
  )
    return true;
  if (
    (root.turnAuthorTexts?.length ?? 0) > 0 &&
    segments.some((seg) => {
      const c = compactExcerptText(seg);
      return c.length >= 2 && corpus.some((text) => compactExcerptText(text).includes(c));
    })
  )
    return true;
  return false;
};
