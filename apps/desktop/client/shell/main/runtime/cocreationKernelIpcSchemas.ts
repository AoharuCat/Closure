import { z } from 'zod';
import { RENAMABLE_ENTITY_KIND_VALUES } from '@closure/shared-contracts';

const permissionModeSchema = z.enum(['discussion', 'execution', 'readonly', 'suggest', 'auto']);
const ratingScopeSchema = z.enum(['general', 'adult_only']);
const retrievalChannelSchema = z.enum(['fts5', 'vec_primary', 'vec_residual', 'story_graph']);
const foreshadowKindSchema = z.enum(['foreshadow', 'promise', 'info_gap', 'mystery']);
const foreshadowStatusSchema = z.enum(['planted', 'echoed', 'overdue', 'resolved', 'abandoned']);
const renamableKindSchema = z.enum(RENAMABLE_ENTITY_KIND_VALUES);
const nonEmptyString = z.string().trim().min(1);

const settingCardPreviewSchema = z.object({
  cardId: nonEmptyString,
  name: z.string(),
  category: z.string(),
  compactSummary: z.string(),
  fullContent: z.string(),
  pinned: z.boolean().optional(),
  priority: z.number().finite().optional(),
  ratingScope: ratingScopeSchema.optional(),
});

const recentChapterPreviewSchema = z.object({
  chapterId: nonEmptyString,
  chapterOrder: z.number().int().min(0),
  title: z.string().optional(),
  content: z.string(),
  ratingScope: ratingScopeSchema.optional(),
});

const extraCandidatePreviewSchema = z.object({
  id: nonEmptyString,
  entityId: z.string().nullable().optional(),
  chunkKey: z.string().nullable().optional(),
  chapterId: z.string().nullable().optional(),
  chapterOrder: z.number().int().min(0).nullable().optional(),
  text: z.string(),
  score: z.number().finite(),
  channels: z.array(retrievalChannelSchema).optional(),
  ratingScope: ratingScopeSchema.optional(),
});

export const styleSamplesListSchema = z.object({
  projectPath: nonEmptyString,
  status: z.enum(['pending', 'approved', 'rejected']).optional(),
  targetChapterId: z.string().nullable().optional(),
});

export const styleDiffRecordSchema = z.object({
  projectPath: nonEmptyString,
  sessionId: z.string().trim().min(1).optional(),
  sourceChapterId: z.string().nullable().optional(),
  targetChapterId: z.string().nullable().optional(),
  ratingScope: ratingScopeSchema.optional(),
  chapterTitle: z.string(),
  beforeText: z.string(),
  afterText: z.string(),
  authorNote: z.string().optional(),
  status: z.enum(['pending', 'approved', 'rejected']).optional(),
  permissionMode: permissionModeSchema.optional(),
});

export const styleSampleReviewSchema = z.object({
  projectPath: nonEmptyString,
  sessionId: z.string().trim().min(1).optional(),
  targetChapterId: z.string().nullable().optional(),
  id: nonEmptyString,
  action: z.enum(['approve', 'reject', 'delete', 'note']),
  authorNote: z.string().optional(),
  permissionMode: permissionModeSchema.optional(),
});

export const styleProfileGetSchema = z.object({
  projectPath: nonEmptyString,
  targetChapterId: z.string().nullable().optional(),
  limit: z.number().int().min(0).max(20).optional(),
  includePending: z.boolean().optional(),
});

export const zeroLlmRecallPreviewSchema = z.object({
  projectPath: nonEmptyString,
  projectId: z.string().optional(),
  query: z.string(),
  chapterOrder: z.array(z.string()).optional(),
  chapterTimeHorizon: z.number().int().min(0).optional(),
  tokenBudget: z.number().int().min(256).max(128_000).optional(),
  recentWindowChapters: z.number().int().min(0).max(20).optional(),
  topK: z.number().int().min(1).max(64).optional(),
  targetChapterId: z.string().nullable().optional(),
  targetEpisodeId: z.string().nullable().optional(),
  coreSkeleton: z
    .object({
      premise: z.string(),
      genreDoctrine: z.string().optional(),
      inviolableRules: z.string().optional(),
      volumeRetrospectiveHandoff: z.string().nullable().optional(),
    })
    .optional(),
  settingCards: z.array(settingCardPreviewSchema).optional(),
  recentChapters: z.array(recentChapterPreviewSchema).optional(),
  extraCandidates: z.array(extraCandidatePreviewSchema).optional(),
  povBoundaryText: z.string().optional(),
  foreshadowReminderLine: z.string().optional(),
  preCoveredChapterIds: z.array(z.string()).optional(),
  preCoveredChunkKeys: z.array(z.string()).optional(),
});

export const finalContextListSchema = z.object({
  sessionId: nonEmptyString,
  projectPath: nonEmptyString,
});

export const finalContextClearSchema = z.object({
  sessionId: z.string().optional(),
  clearAll: z.boolean().optional(),
  projectPath: nonEmptyString,
  permissionMode: permissionModeSchema.optional(),
});

export const foreshadowFooterSchema = z.object({
  projectPath: nonEmptyString,
  projectId: z.string().optional(),
  currentChapterOrder: z.number().int().min(0),
  lookaheadChapters: z.number().int().min(0).max(100).optional(),
  targetChapterId: z.string().nullable().optional(),
});

export const foreshadowGanttSchema = z.object({
  projectPath: nonEmptyString,
  projectId: z.string().optional(),
  currentChapterOrder: z.number().int().min(0),
  totalChapters: z.number().int().min(1).optional(),
  chapterTimeHorizon: z.number().int().min(0).optional(),
  targetChapterId: z.string().nullable().optional(),
});

export const upsertForeshadowSchema = z.object({
  projectPath: nonEmptyString,
  projectId: z.string().optional(),
  sessionId: z.string().trim().min(1).optional(),
  itemId: z.string().optional(),
  kind: foreshadowKindSchema,
  title: nonEmptyString,
  summary: z.string().optional(),
  plantedChapter: z.string().nullable().optional(),
  plantedChapterOrder: z.number().int().min(0),
  resolvedChapter: z.string().nullable().optional(),
  resolvedChapterOrder: z.number().int().min(0).nullable().optional(),
  deadlineChapterOrder: z.number().int().min(0).nullable().optional(),
  holderCharacter: z.string().nullable().optional(),
  secretFromCharacters: z.array(z.string()).optional(),
  status: foreshadowStatusSchema.optional(),
  importance: z.number().min(0).max(100).optional(),
  volumeId: z.string().nullable().optional(),
  lockedFields: z.array(z.string()).optional(),
  ratingScope: ratingScopeSchema.optional(),
  actor: z.enum(['author', 'ai', 'system']).optional(),
  targetChapterId: z.string().nullable().optional(),
  permissionMode: permissionModeSchema.optional(),
});

export const buildVolumeRetroSchema = z.object({
  projectPath: nonEmptyString,
  projectId: z.string().optional(),
  sessionId: z.string().trim().min(1).optional(),
  volumeId: nonEmptyString,
  volumeIndex: z.number().int().min(1),
  volumeTitle: z.string().optional(),
  startChapterOrder: z.number().int().min(0),
  endChapterOrder: z.number().int().min(0),
  chapterOrder: z.array(z.string()),
  authorHighlights: z.array(z.string()).optional(),
  nextVolumeMandates: z.array(z.string()).optional(),
  ratingScope: ratingScopeSchema.optional(),
  targetChapterId: z.string().nullable().optional(),
  permissionMode: permissionModeSchema.optional(),
});

export const nextVolumeOpeningSchema = z.object({
  projectPath: nonEmptyString,
  projectId: z.string().optional(),
  nextVolumeIndex: z.number().int().min(1),
  targetChapterId: z.string().nullable().optional(),
});

export const getVolumeRetroSchema = z.object({
  projectPath: nonEmptyString,
  projectId: z.string().optional(),
  volumeId: nonEmptyString,
  targetChapterId: z.string().nullable().optional(),
});

export const updateVolumeRetroNotesSchema = z.object({
  projectPath: nonEmptyString,
  projectId: z.string().optional(),
  sessionId: z.string().trim().min(1).optional(),
  volumeId: nonEmptyString,
  authorHighlights: z.array(z.string()).optional(),
  nextVolumeMandates: z.array(z.string()).optional(),
  ratingScope: ratingScopeSchema.optional(),
  targetChapterId: z.string().nullable().optional(),
  permissionMode: permissionModeSchema.optional(),
});

export const auditChapterPovSchema = z.object({
  projectPath: nonEmptyString,
  projectId: z.string().optional(),
  chapterOrder: z.array(z.string()),
  atChapterId: z.string().optional(),
  chapterTimeHorizon: z.number().int().min(0).optional(),
  includeHorizonChapter: z.boolean().optional(),
  characterId: z.string().optional(),
  chapterText: z.string(),
  claims: z.array(
    z.object({
      characterId: nonEmptyString,
      characterName: nonEmptyString,
      knowledgeKey: nonEmptyString,
      quote: z.string(),
    }),
  ),
  targetChapterId: z.string().nullable().optional(),
});

const drawModeSchema = z.enum(['standard', 'opening', 'scenario_pivot', 'next_beat_cards']);
const directorConstraintSchema = z.enum([
  'lower_volume_undercurrent',
  'zero_psych_pure_action',
  'foil_noise_buffer',
  'moving_stage',
]);

export const runDrawVariantsSchema = z
  .object({
    projectPath: nonEmptyString,
    sessionId: z.string().trim().min(1).optional(),
    targetChapterId: z.string().optional(),
    basePrompt: nonEmptyString,
    baselineText: z.string().optional(),
    mode: drawModeSchema.optional(),
    includeSceneAnchors: z.boolean().optional(),
    variantCount: z.number().int().min(2).max(10).optional(),
    directorConstraints: z.array(directorConstraintSchema).max(4).optional(),
    antiClicheBlacklist: z.array(z.string().min(1).max(80)).max(24).optional(),
    maxConcurrency: z.number().int().min(1).max(5).optional(),
    directions: z
      .array(
        z.object({
          id: z.string().optional(),
          label: nonEmptyString,
          stylePrompt: nonEmptyString,
          focusTags: z.array(z.string()).optional(),
        }),
      )
      .min(2)
      .max(10)
      .optional(),
    requireAdultTrack: z.boolean().optional(),
    permissionMode: permissionModeSchema.optional(),
  })
  .refine(
    (v) =>
      v.mode === 'opening' ||
      v.mode === 'scenario_pivot' ||
      v.mode === 'next_beat_cards' ||
      (Array.isArray(v.directions) && v.directions.length >= 2),
    {
      message: 'directions (2..10) required for standard draw mode',
    },
  );

export const selectDrawVariantSchema = z
  .object({
    projectPath: nonEmptyString,
    sessionId: z.string().trim().min(1).optional(),
    drawSessionId: nonEmptyString,
    action: z.enum(['adopt', 'hybrid_synthesize', 'critique_and_regenerate']).optional(),
    winnerVariantId: nonEmptyString.optional(),
    selectedVariantIds: z.array(nonEmptyString).min(2).max(10).optional(),
    beatInstructions: z.string().max(4000).optional(),
    critique: nonEmptyString.optional(),
    positiveReplacement: z.string().max(600).optional(),
    autoCreateChapterIfMissing: z.boolean().optional(),
    targetChapterId: z.string().trim().min(1).optional(),
    targetRelativePath: z.string().optional(),
    expectedBaselineHash: z.string().optional(),
    requireAdultTrack: z.boolean().optional(),
    permissionMode: permissionModeSchema.optional(),
  })
  .refine(
    (v) => {
      const act = v.action ?? 'adopt';
      if (act === 'adopt') return Boolean(v.winnerVariantId);
      if (act === 'hybrid_synthesize')
        return Array.isArray(v.selectedVariantIds) && v.selectedVariantIds.length >= 2;
      return Boolean(v.critique);
    },
    { message: 'selectDrawVariant payload missing required field for action' },
  );

export const previewEntityRenameSchema = z.object({
  projectPath: nonEmptyString,
  entityId: nonEmptyString,
  kind: renamableKindSchema.optional(),
  requestedName: z.string(),
  actor: z.enum(['agent_tool', 'author_ui']).optional(),
});

export const executeEntityRenameSchema = z.object({
  projectPath: nonEmptyString,
  sessionId: z.string().trim().min(1).optional(),
  entityId: nonEmptyString,
  kind: renamableKindSchema.optional(),
  newName: nonEmptyString,
  expectedBaselineHash: nonEmptyString,
  actor: z.enum(['agent_tool', 'author_ui']).optional(),
  permissionMode: permissionModeSchema.optional(),
});

// Strict object: rejects any renderer-forged `patch` payload (only main-process issued `patchId` is allowed).
export const undoEntityRenameSchema = z
  .object({
    projectPath: nonEmptyString,
    sessionId: z.string().trim().min(1).optional(),
    patchId: nonEmptyString,
    permissionMode: permissionModeSchema.optional(),
  })
  .strict();

export const listTurnJournalsSchema = z.object({
  sessionId: nonEmptyString,
  turnId: nonEmptyString,
  projectPath: nonEmptyString,
});

export const executeTurnReverseUndoSchema = z.object({
  projectPath: nonEmptyString,
  sessionId: nonEmptyString,
  turnId: nonEmptyString,
  permissionMode: permissionModeSchema.optional(),
});
