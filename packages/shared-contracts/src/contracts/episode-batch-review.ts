import { z } from 'zod';

// ── 连排细纲批量体检契约（Step 2 六维 + Step 3 五项防写崩联合单轮体检）──

export const EPISODE_BATCH_CORE_DIMENSIONS = [
  'pacing_and_payoff_cadence', // 1. 节奏与爽点节拍（防连续水章/压抑过长无反馈）
  'causal_hook_continuity', // 2. 跨章因果与动机承接（防断档与动机突兀）
  'foreshadow_plant_payoff_balance', // 3. 伏笔挖填平衡（防只挖不填或遗忘悬置）
  'power_and_world_law_consistency', // 4. 战力与世界铁律一致性（含越级战损硬账、封禁期防吃书）
  'cliffhanger_hook_diversity', // 5. 章末钩子多样性（防连章钩子同质化顺拐）
  'chapter_title_policy_precheck', // 6. 本卷 ChapterTitlePolicy 标题尺规快检
] as const;

export const EPISODE_BATCH_ANTI_COLLAPSE_DIMENSIONS = [
  'anti_deus_ex_machina', // 7. 防死局机械降神（桑德森定律合法三入口核查）
  'reversal_three_conditions', // 8. 配角立场反转（背叛/洗白/倒戈）刚性三条件核查
  'masquerade_premature_unmask', // 9. 多马甲防无危机硬掉与知情人认知隔离核查
  'map_transition_continuity', // 10. 换地图/换副本不断层（保留旧因果锚点）核查
  'artificial_misunderstanding_guard', // 11. 防“长嘴不解释”强行闭嘴误会与恋爱脑 OOC 核查
] as const;

export const EPISODE_BATCH_REVIEW_DIMENSIONS = [
  ...EPISODE_BATCH_CORE_DIMENSIONS,
  ...EPISODE_BATCH_ANTI_COLLAPSE_DIMENSIONS,
] as const;

export const episodeBatchReviewDimensionSchema = z.enum(EPISODE_BATCH_REVIEW_DIMENSIONS);
export const EpisodeBatchReviewDimensionSchema = episodeBatchReviewDimensionSchema;
export type EpisodeBatchReviewDimension = z.infer<typeof episodeBatchReviewDimensionSchema>;

export const EPISODE_BATCH_DIMENSION_LABELS_ZH: Readonly<
  Record<EpisodeBatchReviewDimension, string>
> = {
  pacing_and_payoff_cadence: '节奏与爽点节拍',
  causal_hook_continuity: '跨章因果与动机承接',
  foreshadow_plant_payoff_balance: '伏笔挖填平衡',
  power_and_world_law_consistency: '战力与世界铁律一致性',
  cliffhanger_hook_diversity: '章末钩子多样性',
  chapter_title_policy_precheck: '章节标题尺规预检',
  anti_deus_ex_machina: '防死局机械降神（三入口）',
  reversal_three_conditions: '配角反转刚性三条件',
  masquerade_premature_unmask: '马甲防无危机硬掉与泄密',
  map_transition_continuity: '换地图不断层锚点',
  artificial_misunderstanding_guard: '防强行闭嘴误会与人设 OOC',
};

export const EPISODE_BATCH_RANGE_PRESETS = [
  'first_5',
  'first_10',
  'first_15',
  'current_phase_all',
  'custom_range',
] as const;

export const episodeBatchRangePresetSchema = z.enum(EPISODE_BATCH_RANGE_PRESETS);
export type EpisodeBatchRangePreset = z.infer<typeof episodeBatchRangePresetSchema>;

export const EPISODE_BATCH_FINDING_SEVERITIES = ['info', 'warn', 'block'] as const;

export const episodeBatchFindingSeveritySchema = z.enum(EPISODE_BATCH_FINDING_SEVERITIES);
export type EpisodeBatchFindingSeverity = z.infer<typeof episodeBatchFindingSeveritySchema>;

export const episodeBatchReviewRequestSchema = z.object({
  projectPath: z.string().min(1).optional(),
  phaseId: z.string().min(1).optional(),
  rangePreset: episodeBatchRangePresetSchema.default('first_10'),
  episodeIds: z.array(z.string().min(1)).min(1),
  triggerSource: z
    .enum(['workbench_auto', 'outline_panel_manual', 'agent_tool'])
    .default('agent_tool'),
});
export const EpisodeBatchReviewRequestSchema = episodeBatchReviewRequestSchema;
export type EpisodeBatchReviewRequest = z.infer<typeof episodeBatchReviewRequestSchema>;

/** 严守 ADR-3 局部无损修改：仅允许针对目标 episodeId 发局部字段补丁建议，禁止推平整卷。 */
export const episodeBatchSuggestedPatchSchema = z.object({
  episodeId: z.string().min(1),
  field: z.string().min(1),
  rationale: z.string().min(1),
  suggestedValue: z.string().optional(),
});
export type EpisodeBatchSuggestedPatch = z.infer<typeof episodeBatchSuggestedPatchSchema>;

export const episodeBatchReviewFindingSchema = z.object({
  findingId: z.string().min(1),
  dimension: episodeBatchReviewDimensionSchema,
  severity: episodeBatchFindingSeveritySchema,
  episodeIds: z.array(z.string().min(1)).min(1),
  title: z.string().min(1),
  detail: z.string().min(1),
  groundingQuote: z.string().optional(),
  suggestedPatches: z.array(episodeBatchSuggestedPatchSchema).default([]),
});
export const EpisodeBatchReviewFindingSchema = episodeBatchReviewFindingSchema;
export type EpisodeBatchReviewFinding = z.infer<typeof episodeBatchReviewFindingSchema>;

export const episodeBatchDimensionStatusSchema = z.object({
  dimension: episodeBatchReviewDimensionSchema,
  status: z.enum(['pass', 'warn', 'block']),
  note: z.string().optional(),
});
export type EpisodeBatchDimensionStatus = z.infer<typeof episodeBatchDimensionStatusSchema>;

export const episodeBatchVerdictSchema = z.enum(['pass', 'needs_attention', 'high_risk']);
export type EpisodeBatchVerdict = z.infer<typeof episodeBatchVerdictSchema>;

export const episodeBatchReviewReportSchema = z.object({
  verdict: episodeBatchVerdictSchema,
  phaseId: z.string().min(1).optional(),
  reviewedEpisodeIds: z.array(z.string().min(1)).min(1),
  summary: z.string().min(1),
  dimensionStatuses: z.array(episodeBatchDimensionStatusSchema).default([]),
  findings: z.array(episodeBatchReviewFindingSchema).default([]),
  singlePassGuaranteed: z.literal(true).default(true),
  reviewedAt: z.string().optional(),
});
export const EpisodeBatchReviewReportSchema = episodeBatchReviewReportSchema;
export type EpisodeBatchReviewReport = z.infer<typeof episodeBatchReviewReportSchema>;

const SEVERITY_RANK: Readonly<Record<EpisodeBatchFindingSeverity, number>> = {
  info: 1,
  warn: 2,
  block: 3,
};

/** 聚合每个集纲条目的最高告警等级（供大纲页 `PhaseEpisodes` 行旁红/黄角标直接消费）。 */
export function summarizeEpisodeBatchBadges(
  report: Pick<EpisodeBatchReviewReport, 'findings'>,
): Record<string, EpisodeBatchFindingSeverity> {
  const badges: Record<string, EpisodeBatchFindingSeverity> = {};
  for (const finding of report.findings) {
    for (const episodeId of finding.episodeIds) {
      const prev = badges[episodeId];
      if (!prev || SEVERITY_RANK[finding.severity] > SEVERITY_RANK[prev]) {
        badges[episodeId] = finding.severity;
      }
    }
  }
  return badges;
}

/** 鲁棒解析单轮细纲体检 LLM JSON 输出（支持 ```json 围栏或裸对象提取）。 */
export function parseEpisodeBatchReviewReport(rawContent: string): EpisodeBatchReviewReport | null {
  const trimmed = (rawContent ?? '').trim();
  if (!trimmed) return null;

  const candidates: string[] = [];
  for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) {
    if (match[1]) candidates.push(match[1]);
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  candidates.push(trimmed);

  for (const candidate of candidates) {
    try {
      const parsedJson = JSON.parse(candidate);
      const validated = episodeBatchReviewReportSchema.safeParse(parsedJson);
      if (validated.success) return validated.data;
    } catch {
      // try next candidate
    }
  }
  return null;
}
