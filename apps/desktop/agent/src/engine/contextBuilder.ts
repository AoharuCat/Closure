import {
  formatPatternGuide,
  structurePatternSchema,
  type StructurePattern,
} from '@closure/shared-contracts';

/**
 * Story 1.4: 从 projectDocument.creative_brief.structure_pattern 派生 story-planner
 * pattern 指引文本（design §4 fallback：mustache 模板不支持 `{{creative_brief.structure_pattern}}`
 * 嵌套 -> contextBuilder 拼 pattern seed 描述进 context）。非 blank -> formatPatternGuide
 * 返回 PATTERN_SEEDS[id] 的 name/description/growthRule/skeleton 摘要；blank/缺省/非法 -> undefined。
 * 纯确定性派生（零 LLM、零主观阈值），守 creative-vs-mechanical 范式判据。
 *
 * Story 8.6（R7 / design D10）：export 供 tool/dispatch-planners.ts 复用（dispatch_story_planner
 * 组 patternGuide var 的单源）。
 */
export function derivePatternGuide(
  projectDocument: Record<string, unknown> | null | undefined,
): string | undefined {
  if (!projectDocument) return undefined;
  const brief = (projectDocument as Record<string, unknown>).creative_brief;
  if (!brief || typeof brief !== 'object') return undefined;
  const rawPattern = (brief as Record<string, unknown>).structure_pattern;
  // safeParse 兜底：旧项目 / 手改 yaml 可能写出非法值 -> 视同 blank（无注入），不抛错。
  const parsed = structurePatternSchema.safeParse(rawPattern);
  if (!parsed.success) return undefined;
  const guide = formatPatternGuide(parsed.data as StructurePattern);
  return guide ?? undefined;
}

export {
  SHARED_STORY_DOMAINS_17,
  buildEnrichedSettingPrefixOptions,
  compileSharedStoryContext,
  deriveChapterOrderMetadata,
  formatRadarWatermark,
  getLiveStoryRadarHostProvider,
  getLiveStoryWatermark,
  loadProjectCardSchemaSync,
  loadProjectYamlDocSync,
  readTimelineGitStatusSync,
  resolveProjectAllowAdult,
  setLiveStoryRadarHostProvider,
  type ChapterOrderMetadata,
  type CompileSharedStoryContextInput,
  type CompiledSharedStoryContext,
  type LiveStoryRadar,
  type LiveStoryRadarHostProvider,
  type RadarWatermark,
  type SharedStoryDomainId,
  type SharedStoryReadScope,
  type StaticBookBone,
  type TacticalSlice,
  type TimelineRadarSnapshot,
} from '../context/sharedStoryContext';
