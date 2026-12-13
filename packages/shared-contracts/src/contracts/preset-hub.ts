import { z } from 'zod';

// ── Wave 10.1A：Craft-KB 浏览/覆写 + 跨书个人预设中心（Preset Hub）IPC 契约 ──
//
// 通道名字符串单源位于零依赖叶子模块 `contracts/channels.ts`（`CRAFT_KB_IPC_CHANNELS` /
// `PRESET_HUB_IPC_CHANNELS`），确保 Electron Preload 沙箱零 Zod 导入。

// ── 1. Craft-KB 文档与内置 Skills 契约 ──

export const craftKbRatingScopeSchema = z.enum(['general', 'adult_only']);
export type CraftKbRatingScope = z.infer<typeof craftKbRatingScopeSchema>;

/** 共享成人访问入参片段（Fail-Closed 默认 `false`；供 Craft-KB 与 Preset-Hub 统一复用）。 */
export const adultAccessInputFragment = {
  /** 是否允许返回 `adult_only` 文档；全年龄模式须传 `false`（Fail-Closed 默认 `false`） */
  allowAdult: z.boolean().default(false),
} as const;

export const craftKbDocSourceSchema = z.enum(['bundled', 'user_overlay', 'user_research', 'decon']);
export type CraftKbDocSource = z.infer<typeof craftKbDocSourceSchema>;

export const craftKbDocSummarySchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  craftType: z.string().min(1),
  ratingScope: craftKbRatingScopeSchema.default('general'),
  source: craftKbDocSourceSchema,
  hasUserOverlay: z.boolean().default(false),
  summary: z.string().optional(),
  tags: z.array(z.string().min(1)).default([]),
  genreTags: z.array(z.string().min(1)).default([]),
  sourceUrl: z.string().optional(),
  relativePath: z.string().min(1),
  updatedAt: z.string().optional(),
});
export type CraftKbDocSummary = z.infer<typeof craftKbDocSummarySchema>;

export const craftKbListDocsInputSchema = z.object({
  query: z.string().optional(),
  craftType: z.string().optional(),
  source: craftKbDocSourceSchema.optional(),
  locale: z.string().min(1).optional(),
  ...adultAccessInputFragment,
  genreTags: z.array(z.string().min(1)).optional(),
});
export type CraftKbListDocsInput = z.input<typeof craftKbListDocsInputSchema>;

export const craftKbListDocsResultSchema = z.object({
  docs: z.array(craftKbDocSummarySchema),
  totalCount: z.number().int().nonnegative(),
  overlayCount: z.number().int().nonnegative(),
});
export type CraftKbListDocsResult = z.infer<typeof craftKbListDocsResultSchema>;

export const craftKbReadDocInputSchema = z.object({
  id: z.string().min(1),
  /** 是否读取原始内置版本（忽略用户 overlay，用于对比 diff） */
  preferBundled: z.boolean().default(false),
  locale: z.string().min(1).optional(),
  ...adultAccessInputFragment,
});
export type CraftKbReadDocInput = z.input<typeof craftKbReadDocInputSchema>;

export const craftKbReadDocResultSchema = z.object({
  found: z.boolean(),
  doc: craftKbDocSummarySchema.optional(),
  markdown: z.string().optional(),
  bundledMarkdown: z.string().optional(),
  error: z.string().optional(),
});
export type CraftKbReadDocResult = z.infer<typeof craftKbReadDocResultSchema>;

export const craftKbSaveOverlayInputSchema = z.object({
  id: z.string().min(1),
  markdown: z.string().min(1),
  title: z.string().min(1).optional(),
  craftType: z.string().min(1).optional(),
  ratingScope: craftKbRatingScopeSchema.optional(),
  summary: z.string().optional(),
  tags: z.array(z.string().min(1)).optional(),
});
export type CraftKbSaveOverlayInput = z.input<typeof craftKbSaveOverlayInputSchema>;

export const craftKbSaveOverlayResultSchema = z.object({
  ok: z.boolean(),
  doc: craftKbDocSummarySchema.optional(),
  error: z.string().optional(),
});
export type CraftKbSaveOverlayResult = z.infer<typeof craftKbSaveOverlayResultSchema>;

export const craftKbResetOverlayInputSchema = z.object({
  id: z.string().min(1),
  ...adultAccessInputFragment,
});
export type CraftKbResetOverlayInput = z.input<typeof craftKbResetOverlayInputSchema>;

export const craftKbResetOverlayResultSchema = z.object({
  ok: z.boolean(),
  removedOverlay: z.boolean(),
  doc: craftKbDocSummarySchema.optional(),
  error: z.string().optional(),
});
export type CraftKbResetOverlayResult = z.infer<typeof craftKbResetOverlayResultSchema>;

export const craftKbSkillSummarySchema = z.object({
  skillId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  kind: z.string().optional(),
  produces: z.string().optional(),
  appliesTo: z.array(z.string().min(1)).default([]),
  referenceFiles: z.array(z.string().min(1)).default([]),
  relativePath: z.string().min(1),
});
export type CraftKbSkillSummary = z.infer<typeof craftKbSkillSummarySchema>;

export const craftKbListSkillsInputSchema = z.object({
  query: z.string().optional(),
  kind: z.string().optional(),
});
export type CraftKbListSkillsInput = z.input<typeof craftKbListSkillsInputSchema>;

export const craftKbListSkillsResultSchema = z.object({
  skills: z.array(craftKbSkillSummarySchema),
});
export type CraftKbListSkillsResult = z.infer<typeof craftKbListSkillsResultSchema>;

export const craftKbReadSkillInputSchema = z.object({
  skillId: z.string().min(1),
  /** 可选读取该技能下的指定参考文件名（如 `custom-system-tables-presets.md`） */
  referenceFile: z.string().min(1).optional(),
});
export type CraftKbReadSkillInput = z.input<typeof craftKbReadSkillInputSchema>;

export const craftKbReadSkillResultSchema = z.object({
  found: z.boolean(),
  skill: craftKbSkillSummarySchema.optional(),
  markdown: z.string().optional(),
  referenceMarkdown: z.string().optional(),
  error: z.string().optional(),
});
export type CraftKbReadSkillResult = z.infer<typeof craftKbReadSkillResultSchema>;

// ── 2. 跨书个人预设包中心（Preset Hub）与全局参考材料预览契约 ──

export const presetHubPackKindSchema = z.enum([
  'writing_rules',
  'guardrails',
  'plot_ruler',
  'card_schema',
  'custom_table',
  'world_sim',
  'atlas',
  'genre_bundle',
  'anti_cliche_wordbank',
]);
export type PresetHubPackKind = z.infer<typeof presetHubPackKindSchema>;

export const presetHubPackRecordSchema = z.object({
  packId: z.string().min(1),
  kind: presetHubPackKindSchema,
  name: z.string().min(1).max(120),
  description: z.string().max(600).optional(),
  genreTags: z.array(z.string().min(1)).default([]),
  ratingScope: craftKbRatingScopeSchema.default('general'),
  sourceProjectName: z.string().optional(),
  schemaVersion: z.number().int().positive().default(1),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type PresetHubPackRecord = z.infer<typeof presetHubPackRecordSchema>;

export const presetHubListPacksInputSchema = z.object({
  kind: presetHubPackKindSchema.optional(),
  query: z.string().optional(),
  ...adultAccessInputFragment,
});
export type PresetHubListPacksInput = z.input<typeof presetHubListPacksInputSchema>;

export const presetHubListPacksResultSchema = z.object({
  packs: z.array(presetHubPackRecordSchema),
});
export type PresetHubListPacksResult = z.infer<typeof presetHubListPacksResultSchema>;

export const presetHubSavePackInputSchema = z.object({
  packId: z.string().min(1).optional(),
  kind: presetHubPackKindSchema,
  name: z.string().min(1).max(120),
  description: z.string().max(600).optional(),
  genreTags: z.array(z.string().min(1)).default([]),
  ratingScope: craftKbRatingScopeSchema.default('general'),
  sourceProjectName: z.string().optional(),
  payload: z.record(z.string(), z.unknown()),
});
export type PresetHubSavePackInput = z.input<typeof presetHubSavePackInputSchema>;

export const presetHubSavePackResultSchema = z.object({
  ok: z.boolean(),
  pack: presetHubPackRecordSchema.optional(),
  error: z.string().optional(),
});
export type PresetHubSavePackResult = z.infer<typeof presetHubSavePackResultSchema>;

export const presetHubDeletePackInputSchema = z.object({
  packId: z.string().min(1),
});
export type PresetHubDeletePackInput = z.input<typeof presetHubDeletePackInputSchema>;

export const presetHubDeletePackResultSchema = z.object({
  ok: z.boolean(),
  deleted: z.boolean(),
  packId: z.string().min(1),
  error: z.string().optional(),
});
export type PresetHubDeletePackResult = z.infer<typeof presetHubDeletePackResultSchema>;

export const presetHubReadGlobalMaterialPreviewInputSchema = z.object({
  materialId: z.string().min(1),
  /** 最大预览字符数（默认 24,000 字符，保护渲染进程与 IPC 载荷） */
  maxChars: z.number().int().positive().max(200_000).default(24_000),
  offsetChars: z.number().int().nonnegative().default(0),
});
export type PresetHubReadGlobalMaterialPreviewInput = z.input<
  typeof presetHubReadGlobalMaterialPreviewInputSchema
>;

export const presetHubReadGlobalMaterialPreviewResultSchema = z.object({
  found: z.boolean(),
  materialId: z.string().min(1),
  name: z.string().optional(),
  format: z.string().optional(),
  content: z.string().optional(),
  totalChars: z.number().int().nonnegative().optional(),
  truncated: z.boolean().default(false),
  error: z.string().optional(),
});
export type PresetHubReadGlobalMaterialPreviewResult = z.infer<
  typeof presetHubReadGlobalMaterialPreviewResultSchema
>;

// ── 3. Preload / Desktop API 接口类型（供 `ClosureDesktopApi` 可选挂载）──

export interface CraftKbDesktopApi {
  listDocs(input?: CraftKbListDocsInput): Promise<CraftKbListDocsResult>;
  readDoc(input: CraftKbReadDocInput): Promise<CraftKbReadDocResult>;
  saveOverlay(input: CraftKbSaveOverlayInput): Promise<CraftKbSaveOverlayResult>;
  resetOverlay(input: CraftKbResetOverlayInput): Promise<CraftKbResetOverlayResult>;
  listSkills(input?: CraftKbListSkillsInput): Promise<CraftKbListSkillsResult>;
  readSkill(input: CraftKbReadSkillInput): Promise<CraftKbReadSkillResult>;
}

export interface PresetHubDesktopApi {
  listPacks(input?: PresetHubListPacksInput): Promise<PresetHubListPacksResult>;
  savePack(input: PresetHubSavePackInput): Promise<PresetHubSavePackResult>;
  deletePack(input: PresetHubDeletePackInput): Promise<PresetHubDeletePackResult>;
  readGlobalMaterialPreview(
    input: PresetHubReadGlobalMaterialPreviewInput,
  ): Promise<PresetHubReadGlobalMaterialPreviewResult>;
}
