import { z } from 'zod';
import { fieldPatchEntrySchema, storySyncSettingMdPatchSchema } from './project-patch';
import { storyDecisionSchema } from './story-decision';

export const novelModelRefSchema = z.object({
  keyId: z.string().min(1),
  modelId: z.string().min(1),
});

export const novelModelRuntimeSchema = novelModelRefSchema.extend({
  baseUrl: z.string().url(),
  apiKey: z.string().min(1),
});

export type NovelModelRef = z.infer<typeof novelModelRefSchema>;
export type NovelModelRuntime = z.infer<typeof novelModelRuntimeSchema>;

// ── 章节候选补丁 ──

export const chapterCandidatePatchSchema = z.object({
  chapterId: z.string().min(1),
  runId: z.string().min(1),
  candidate: z.object({
    title: z.string().min(1).optional(),
    content: z.string().min(1),
    summary: z.string().min(1).optional(),
    wordCount: z.number().int().nonnegative().optional(),
  }),
  /**
   * accept 登记 StoryDecision（4.1 Step 4）：route=accept_as_truth 且正文偏离计划时，chapter_accept 携带
   * decided decision；leader 入口转 field_patch 时随 chapter_candidate patch 一并下发，applyFieldPatches
   * 经 acceptChapterCandidateCore 追加到 novel.story_decisions[]。additive optional——既有 patch 不带不受影响。
   */
  storyDecisions: z.array(storyDecisionSchema).optional(),
});

export type ChapterCandidatePatch = z.infer<typeof chapterCandidatePatchSchema>;

// ── 章节生成请求 ──

export const novelChapterRunRequestSchema = z.object({
  projectPath: z.string().min(1),
  chapterId: z.string().min(1),
  mode: z.enum(['generate', 'continue', 'polish', 'review']),
  instruction: z.string().optional(),
  modelRuntime: novelModelRuntimeSchema.optional(),
});

export type NovelChapterRunRequest = z.infer<typeof novelChapterRunRequestSchema>;

// ── 章节生成结果 ──

export const novelChapterRunResultSchema = z.object({
  runId: z.string().min(1),
  chapterId: z.string().min(1),
  candidate: z.object({
    title: z.string().min(1).optional(),
    content: z.string().min(1),
    summary: z.string().min(1).optional(),
    wordCount: z.number().int().nonnegative().optional(),
  }),
  artifacts: z
    .object({
      reviewNotes: z.string().optional(),
      bridgeOutput: z.string().optional(),
    })
    .optional(),
});

export type NovelChapterRunResult = z.infer<typeof novelChapterRunResultSchema>;

// ── 故事同步输出 ──

export const storySyncSettingMdPatchFailureSchema = z.object({
  settingId: z.string().min(1),
  code: z.string().min(1),
  reason: z.string().min(1),
  failedIndex: z.number().int().nonnegative().optional(),
});

export const novelStorySyncPayloadSchema = z.object({
  runId: z.string().min(1),
  chapterId: z.string().min(1),
  patches: z.array(fieldPatchEntrySchema),
  summary: z.string().min(1),
  settingMdPatches: z.array(storySyncSettingMdPatchSchema).optional(),
  failedSettingMdPatches: z.array(storySyncSettingMdPatchFailureSchema).optional(),
});

export type NovelStorySyncPayload = z.infer<typeof novelStorySyncPayloadSchema>;
