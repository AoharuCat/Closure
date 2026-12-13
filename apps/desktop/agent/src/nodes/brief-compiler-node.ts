import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import type { z } from 'zod';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import { resolveBriefDualTrackContext } from './briefDualTrackHelper';
import {
  PRELOAD_BLOCK_CHAR_QUOTAS,
  type CustomTableEvalSnapshotMap,
  type ReusableAgentNodeContract,
  actorAgendaClockSchema,
  buildCompileReport,
  buildCustomTableEvalSnapshot,
  causalRippleSchema,
  chapterSubtextPacketSchema,
  compileBookScreenwritingConstitution,
  compileChapterScreenwritingContext,
  compileReportSchema,
  compileSettingPrefix,
  creativeBriefSchema,
  emotionCurveSchema,
  estimateTextTokens,
  factionWorldClockSchema,
  formatSceneExecutionContractMarkdown,
  buildStoryPlanSegment,
  cardSchemaSpecSchema,
  characterMasqueradeItemSchema,
  collectAllStoryUnits,
  collectAssetCardAliases,
  composeWithProtectedTail,
  episodeOutlineSchema,
  goldenFingerSuppressionArcSchema,
  isAdultOnlyAssetCard,
  isSceneInEpisode,
  manipulationDirectiveSchema,
  normalizeStoryUnitSixSteps,
  pacingCurveSchema,
  projectWriterScenePlanDigest,
  readGrowthCurves,
  readSettingsCompileSegments,
  resolveChapterIdsForEpisode,
  resolveAllowAdultFromContentMode,
  resolveEffectiveRatingTrack,
  resolveEffectiveWorldSimAutonomyMode,
  resolveEpisodeUnitRef,
  resolveEpisodesForChapter,
  sanitizeAssetCardForPov,
  truncateCompactText,
  worldSimAutonomyModeSchema,
  type ActorAgendaClock,
  type AssetCard,
  type BriefCharacterProgression,
  type BriefClimaxAndTwistPlan,
  type BriefPlotPoint,
  type BriefPromiseTask,
  type BriefReadiness,
  type BriefEmotionTarget,
  type CardSchemaSpec,
  type CausalRipple,
  type ChapterBrief,
  type ChapterBriefPreloadedSections,
  type ChapterSceneSpanBinding,
  type CharacterMasqueradeItem,
  type CreativePreferences,
  type CustomTableRow,
  type CustomWorldTableDef,
  type EmotionCurve,
  type FactionWorldClock,
  type GoldenFingerSuppressionArc,
  type GrowthCurve,
  type InfoReleaseMap,
  type ManipulationDirective,
  type MicroSpatialTacticalPacket,
  type NativeReadContext,
  type PacingCurve,
  type PlotRulerBand,
  type PreflightStaleWarning,
  type PromiseBeat,
  type PromiseEntry,
  type PromiseRegistry,
  type RelationshipGraph,
  type ResolvableChapter,
  type SceneAgendaSubtextItem,
  type SceneGraph,
  type SceneNode,
  type StoryDecision,
  type StructureStrictness,
  type UndercurrentCollisionItem,
  type WorldSimAutonomyMode,
  type WorldStateSnapshot,
  collectRelevantDecisions,
} from '@closure/shared-contracts';
import {
  MICRO_SPATIAL_TACTICAL_PACKET_DEFAULT_MAX_CHARS,
  briefClimaxAndTwistPlanSchema,
  chapterBriefSchema,
  computeReadiness,
  storyMemoryIndexSchema,
} from '@closure/shared-contracts/agent-tools';
import type { AtlasBeliefField } from '@closure/shared-contracts/atlas';
import {
  buildPreChapterAntiSpoilerHorizon,
  fetchWorldPatchesViaTool,
  fetchWorldStateSnapshotsViaTool,
  isGracefullyDegradableWorldError,
} from './world-state-query';
import {
  compileWritingMemory,
  extractPinnedCardIdsSync,
  extractPinnedPromiseIdsSync,
  resolveTargetChapterIdFromRun,
  WRITING_MEMORY_INSTRUCTIONS,
  type WritingMemoryPacket,
} from './writing-memory';
import { currentNativeChapterOperation } from './native-chapter-operation';
import { registry } from '../tool/registry';
import { executeRemoteTool } from '../tool/remote';
import { buildProjectAutoNamingContext } from '../tool/dispatch-planners';
import { executeChainToolCall } from '../gateway';
import {
  extractChapterRuleOverrides,
  loadDualTrackChapterRecordsSync,
  loadProjectWritingRulesSync,
} from '../writing-rules';
import {
  STRUCTURAL_NO_SPOILER_AND_COGNITION_DIRECTIVE,
  buildCurvesPreloadSection,
  buildEpisodeAnchorsSection,
  buildFeedbackAndMemoryPreloadSection,
  buildTimeHorizonPreloadSection,
  compileWorldSimulationGate,
  loadSafeAtlasPreloadSync,
  type AtlasCustomTableInput,
  type EpisodeAnchorPhaseInfo,
  type PriorSpanSynopsisAnchor,
  type StaticOverviewAnchorsInput,
  type StoryUnitAnchorInfo,
} from './world-sim-precheck';
import { loadTemporalFactsForPreload } from './epistemicPreloadBridge';
import { loadWorldPatchesForEpistemicFallbackAsync } from './epistemicWorldPatchFallback';
import {
  compileCameraDiscipline,
  compileChapterTitleDirective,
  createDefaultChapterDistributionPolicyForBrief,
} from './briefRuleHelpers';
import {
  formatCanonicalVisualEvidenceTextBlock,
  normalizeCanonicalVisualEvidence,
  resolveModelSupportsVision,
} from './visual-canon-evidence';
import {
  compileChapterTypedWave7Guidance,
  compileCompactGenrePlaybookDoctrine,
} from '../context/preWriteCraftInjection';
import {
  readTavernSovereigntyFromArtifacts,
  resolveMutedClosureSlots,
} from '../runtime/tavernSovereignty';
import { loadProjectCardSchemaSync } from '../context/sharedStoryContext';
import { applyAcpByteBudgetToCompiledReport } from './acpChainBudget';
import type { AgentNode, NodeResult, NodeRunInput } from '../contracts/run';
import { logger } from '../logger';

export { compileChapterTypedWave7Guidance, compileCompactGenrePlaybookDoctrine };

export const BRIEF_COMPILER_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'brief-compiler-node',
  displayName: 'Brief Compiler Node',
  inputSchemaName: 'chapterBriefInput',
  outputSchemaName: 'chapterBriefSchema',
  requiredArtifactKeys: ['chapter_brief_input', 'scene_graph'],
  producedArtifactKeys: ['chapter_brief', 'compile_report', 'writing_memory'],
  sideEffects: [],
};

/** chapter_brief_input 的结构化形态（leader / write_chapter 工具产）。 */
export interface ChapterBriefInput {
  episodeId: string;
  brief: ChapterBrief;
}

/** episode_outlines 条目（EpisodeOutline type 未显式导出，故本地 z.infer 推导）。 */
type EpisodeOutline = z.infer<typeof episodeOutlineSchema>;
type CreativeBrief = z.infer<typeof creativeBriefSchema>;

interface ResolvedBriefInput {
  episodeId?: string;
  episodeIds?: string[];
  chapterId?: string;
  sceneSpanBindings?: ChapterSceneSpanBinding[];
  brief: ChapterBrief;
}

function normalizeStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cleaned = raw
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());
  return cleaned.length > 0 ? Array.from(new Set(cleaned)) : undefined;
}

function normalizeSpanBindings(raw: unknown): ChapterSceneSpanBinding[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ChapterSceneSpanBinding[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.sceneId !== 'string' || !rec.sceneId.trim()) continue;
    const spanRole =
      rec.spanRole === 'start' || rec.spanRole === 'continue' || rec.spanRole === 'close'
        ? rec.spanRole
        : undefined;
    out.push({
      sceneId: rec.sceneId.trim(),
      ...(typeof rec.spanPos === 'number' && Number.isInteger(rec.spanPos)
        ? { spanPos: rec.spanPos }
        : {}),
      ...(spanRole ? { spanRole } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

/** 从 chapter_brief_input 解析 {episodeId, episodeIds?, chapterId?, sceneSpanBindings?, brief}。 */
function resolveBriefInput(raw: unknown, requirement: string): ResolvedBriefInput {
  const fallbackId = requirement.trim().length > 0 ? requirement.trim() : undefined;
  if (!raw || typeof raw !== 'object') {
    return { episodeId: fallbackId, brief: {} };
  }
  const obj = raw as Record<string, unknown>;
  if ('brief' in obj && obj.brief && typeof obj.brief === 'object') {
    const episodeIds = normalizeStringArray(obj.episodeIds);
    const primaryEp =
      typeof obj.episodeId === 'string' && obj.episodeId.length > 0
        ? obj.episodeId
        : (episodeIds?.[0] ?? fallbackId);
    return {
      episodeId: primaryEp,
      ...(episodeIds ? { episodeIds } : {}),
      ...(typeof obj.chapterId === 'string' && obj.chapterId.length > 0
        ? { chapterId: obj.chapterId }
        : {}),
      ...(normalizeSpanBindings(obj.sceneSpanBindings)
        ? { sceneSpanBindings: normalizeSpanBindings(obj.sceneSpanBindings) }
        : {}),
      brief: obj.brief as ChapterBrief,
    };
  }
  // raw ChapterBrief 形态
  return { episodeId: fallbackId, brief: obj as ChapterBrief };
}

/** 从 presentationSpans 推连续性标注（本章内 / 从前章续入 / 续到后章 / 跨章场）。 */
function deriveContinuity(
  scene: SceneNode,
  targetEpisodeId: string,
  targetIdx: number | undefined,
  episodeIndexById: Map<string, number>,
): string | undefined {
  const spans = scene.presentationSpans ?? [];
  // 无 M:N spans = 单章场（1.1 行为，episodeId 直挂）→ 本章内
  if (spans.length === 0) {
    return '本章内';
  }
  // 所有 spans 都指向本章（M:N 形态但实际单章发布）→ 本章内（无需 index 解析）
  const crossEpisodeIds = spans
    .filter((s) => s.episodeId !== targetEpisodeId)
    .map((s) => s.episodeId);
  if (crossEpisodeIds.length === 0) {
    return '本章内';
  }
  // 有跨章 span → 需 episode 序判前后；无 index 解析 → 派不出，不造假
  if (targetIdx === undefined) return undefined;

  const spanIndices: number[] = [];
  for (const epId of crossEpisodeIds) {
    const idx = episodeIndexById.get(epId);
    if (idx !== undefined) spanIndices.push(idx);
  }
  const hasBefore = spanIndices.some((i) => i < targetIdx);
  const hasAfter = spanIndices.some((i) => i > targetIdx);

  if (hasBefore && hasAfter) return '跨章场';
  if (hasBefore) return '从前章续入';
  if (hasAfter) return '续到后章';
  return '本章内';
}

/** 汇编 #6 plotPoints（纯代码段，从 scene_graph 过滤本章涉及场 + 连续性标注 + stateAtT）。 */
function toEpisodeIdArray(episodeIdOrIds: string | readonly string[] | undefined): string[] {
  if (!episodeIdOrIds) return [];
  if (typeof episodeIdOrIds === 'string') return episodeIdOrIds.length > 0 ? [episodeIdOrIds] : [];
  return Array.from(
    new Set(episodeIdOrIds.filter((id) => typeof id === 'string' && id.length > 0)),
  );
}

function sceneMatchesAnyEpisodeOrBinding(
  scene: SceneNode,
  episodeIds: readonly string[],
  episodeContext: { episodes: ReadonlyArray<{ id: string; index: number }> } | undefined,
  boundSceneIds: ReadonlySet<string>,
): boolean {
  if (boundSceneIds.has(scene.id)) return true;
  return episodeIds.some((epId) => isSceneInEpisode(scene, epId, episodeContext));
}

export function compilePlotPoints(
  sceneGraph: SceneGraph | undefined,
  episodeIdOrIds: string | readonly string[] | undefined,
  episodeOutlines: EpisodeOutline[],
  snapshotByStoryTime: Map<number, WorldStateSnapshot> | undefined,
  sceneSpanBindings?: readonly ChapterSceneSpanBinding[],
): BriefPlotPoint[] {
  const targetIds = toEpisodeIdArray(episodeIdOrIds);
  const boundSceneIds = new Set((sceneSpanBindings ?? []).map((b) => b.sceneId));
  if (!sceneGraph || (targetIds.length === 0 && boundSceneIds.size === 0)) return [];

  const episodeIndexById = new Map<string, number>();
  for (const ep of episodeOutlines) episodeIndexById.set(ep.id, ep.index);
  const primaryEpId = targetIds[0];
  const targetIdx = primaryEpId ? episodeIndexById.get(primaryEpId) : undefined;
  const episodeContext = episodeOutlines.length > 0 ? { episodes: episodeOutlines } : undefined;

  return sceneGraph.nodes
    .filter((n) => sceneMatchesAnyEpisodeOrBinding(n, targetIds, episodeContext, boundSceneIds))
    .map((n) => {
      const digest = projectWriterScenePlanDigest(sceneGraph, n, {
        episodeIds: targetIds,
        ...(episodeContext ? { episodeContext } : {}),
        ...(sceneSpanBindings ? { sceneSpanBindings } : {}),
      });
      const matchedEpForContinuity =
        primaryEpId && isSceneInEpisode(n, primaryEpId, episodeContext)
          ? primaryEpId
          : (targetIds.find((epId) => isSceneInEpisode(n, epId, episodeContext)) ?? primaryEpId);
      const continuityEpIdx = matchedEpForContinuity
        ? episodeIndexById.get(matchedEpForContinuity)
        : targetIdx;
      const authoredBy = digest.authoredBy ?? n.craftBlueprint?.authoredBy;
      return {
        sceneId: n.id,
        ...(digest.title !== undefined ? { title: digest.title } : {}),
        ...(digest.summary !== undefined ? { summary: digest.summary } : {}),
        continuity: matchedEpForContinuity
          ? deriveContinuity(n, matchedEpForContinuity, continuityEpIdx, episodeIndexById)
          : undefined,
        ...(digest.spanRole !== undefined ? { spanRole: digest.spanRole } : {}),
        ...(n.outcomeType !== undefined ? { outcomeType: n.outcomeType } : {}),
        ...(n.pacingRole !== undefined ? { pacingRole: n.pacingRole } : {}),
        ...(n.role !== undefined ? { role: n.role } : {}),
        ...(n.assetRefs && n.assetRefs.length > 0 ? { assetRefs: [...n.assetRefs] } : {}),
        ...(n.location_refs && n.location_refs.length > 0
          ? { location_refs: [...n.location_refs] }
          : {}),
        ...(n.spatialTransition !== undefined ? { spatialTransition: n.spatialTransition } : {}),
        ...(n.craftBlueprint !== undefined ? { craftBlueprint: n.craftBlueprint } : {}),
        ...(authoredBy !== undefined ? { authoredBy } : {}),
        // stateAtT：reduce 该场 storyTime 前已建立状态（WorldStateSnapshot，z.unknown() 容纳）。
        // snapshot Map 缺 / 该项 undefined（subjects 空）→ undefined（graceful，不造假）。
        stateAtT: compileSceneStateAtT(n, snapshotByStoryTime),
      };
    });
}

/** 贴回单场 storyTime 前已建立状态为 stateAtT（subjects 空或快照缺失时返回 undefined）。 */
function compileSceneStateAtT(
  scene: SceneNode,
  snapshotByStoryTime: Map<number, WorldStateSnapshot> | undefined,
): BriefPlotPoint['stateAtT'] {
  if (snapshotByStoryTime === undefined) return undefined;
  const snapshot = snapshotByStoryTime.get(scene.storyTime);
  if (!snapshot || snapshot.subjects.length === 0) return undefined;
  return snapshot;
}

/** 收集本章各场 storyTime（去重，首见序）供批量快照查询。 */
function collectChapterStoryTimes(
  sceneGraph: SceneGraph | undefined,
  episodeIdOrIds: string | readonly string[] | undefined,
  episodeOutlines?: readonly EpisodeOutline[],
  sceneSpanBindings?: readonly ChapterSceneSpanBinding[],
): number[] {
  const targetIds = toEpisodeIdArray(episodeIdOrIds);
  const boundSceneIds = new Set((sceneSpanBindings ?? []).map((b) => b.sceneId));
  if (!sceneGraph || (targetIds.length === 0 && boundSceneIds.size === 0)) return [];
  const episodeContext =
    episodeOutlines && episodeOutlines.length > 0 ? { episodes: episodeOutlines } : undefined;
  const seen = new Set<number>();
  const ats: number[] = [];
  for (const n of sceneGraph.nodes) {
    if (!sceneMatchesAnyEpisodeOrBinding(n, targetIds, episodeContext, boundSceneIds)) continue;
    if (!seen.has(n.storyTime)) {
      seen.add(n.storyTime);
      ats.push(n.storyTime);
    }
  }
  return ats;
}

/** 过滤 status='open' 且命中本章或全局的 story_decisions，投影为 {id, summary, risk}。 */
function compileOpenDecisions(
  storyDecisions: StoryDecision[] | undefined,
  episodeIdOrIds: string | readonly string[] | undefined,
): Array<{ id: string; summary: string; risk: string }> {
  const targetIds = toEpisodeIdArray(episodeIdOrIds);
  if (targetIds.length <= 1) {
    const episodeId = targetIds[0];
    return collectRelevantDecisions(storyDecisions, {
      status: 'open',
      ...(episodeId !== undefined ? { episodeId } : {}),
    }).map((d) => ({ id: d.id, summary: d.summary, risk: d.risk }));
  }
  const seen = new Set<string>();
  const out: Array<{ id: string; summary: string; risk: string }> = [];
  for (const epId of targetIds) {
    for (const d of collectRelevantDecisions(storyDecisions, { status: 'open', episodeId: epId })) {
      if (seen.has(d.id)) continue;
      seen.add(d.id);
      out.push({ id: d.id, summary: d.summary, risk: d.risk });
    }
  }
  return out;
}

/** promise_registry 轻量形态守卫（防御坏 artifact 降级空数组）。 */
function isValidPromiseRegistry(v: unknown): v is PromiseRegistry {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as { promises?: unknown; beats?: unknown };
  return Array.isArray(r.promises) && Array.isArray(r.beats);
}

/** info_release_map 轻量形态守卫（防御坏 artifact 降级空对象）。 */
function isValidInfoReleaseMap(v: unknown): v is InfoReleaseMap {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const m = v as { entries?: unknown };
  return Array.isArray(m.entries);
}

/** 字符串非空判据（空串视为未填，允许下游回退填充）。 */
function nonEmpty(s: string | undefined): string | undefined {
  return typeof s === 'string' && s.trim().length > 0 ? s : undefined;
}

/** 收集本章涉及场的 id 集合（供 compilePromiseTasks 与 Reader-Audit 共用）。 */
export function collectChapterSceneIds(
  sceneGraph: SceneGraph | undefined,
  episodeIdOrIds: string | readonly string[] | undefined,
  episodeOutlines?: readonly EpisodeOutline[],
  sceneSpanBindings?: readonly ChapterSceneSpanBinding[],
): Set<string> {
  const ids = new Set<string>();
  const targetIds = toEpisodeIdArray(episodeIdOrIds);
  const boundSceneIds = new Set((sceneSpanBindings ?? []).map((b) => b.sceneId));
  if (!sceneGraph || (targetIds.length === 0 && boundSceneIds.size === 0)) return ids;
  const episodeContext =
    episodeOutlines && episodeOutlines.length > 0 ? { episodes: episodeOutlines } : undefined;
  for (const n of sceneGraph.nodes) {
    if (sceneMatchesAnyEpisodeOrBinding(n, targetIds, episodeContext, boundSceneIds)) ids.add(n.id);
  }
  return ids;
}

/** 过滤 promise_registry 至本章自洽子集（非 abandoned 且命中本章 episode/scene 的 promises + beats）。 */
export function filterPromiseRegistryForChapter(
  promiseRegistry: unknown,
  episodeIdOrIds: string | readonly string[] | undefined,
  sceneIds: ReadonlySet<string>,
): { promises: PromiseEntry[]; beats: PromiseBeat[] } {
  if (!isValidPromiseRegistry(promiseRegistry)) return { promises: [], beats: [] };
  if (promiseRegistry.promises.length === 0 || promiseRegistry.beats.length === 0) {
    return { promises: [], beats: [] };
  }

  const episodeSet = new Set(toEpisodeIdArray(episodeIdOrIds));

  // promise 主体 lookup（id → entry）；abandoned 线不下发（system.md:209）。
  const promiseById = new Map<string, PromiseEntry>();
  for (const p of promiseRegistry.promises) {
    if (
      p.status === 'abandoned' ||
      p.paused ||
      (p.status === 'fulfilled' && p.statusOrigin === 'author')
    )
      continue;
    promiseById.set(p.id, p);
  }
  if (promiseById.size === 0) return { promises: [], beats: [] };

  const filteredBeats: PromiseBeat[] = [];
  const ownerIds = new Set<string>();
  for (const beat of promiseRegistry.beats) {
    const relevant =
      (beat.episodeId !== undefined && episodeSet.has(beat.episodeId)) ||
      sceneIds.has(beat.sceneRef);
    if (!relevant) continue;
    const promise = promiseById.get(beat.promiseId);
    if (!promise) continue; // beat 的 Promise abandoned 或缺失 → 跳过（不下发）
    filteredBeats.push(beat);
    ownerIds.add(promise.id);
  }
  if (filteredBeats.length === 0) return { promises: [], beats: [] };

  // 自洽子集：只返回拥有命中 beats 的 promise（无本章 beat 的 promise 不返回）。
  const filteredPromises = [...promiseById.values()].filter((p) => ownerIds.has(p.id));
  return { promises: filteredPromises, beats: filteredBeats };
}

/** 汇编 #7 promiseTasks（过滤本章相关非 abandoned beats/arrangements/pinned 伏笔）。 */
export function compilePromiseTasks(
  promiseRegistry: PromiseRegistry | undefined,
  episodeIdOrIds: string | readonly string[] | undefined,
  sceneIds: ReadonlySet<string>,
  pinnedPromiseIds: readonly string[] = [],
): BriefPromiseTask[] {
  const episodeList = toEpisodeIdArray(episodeIdOrIds);
  const episodeSet = new Set(episodeList);
  const { promises, beats } = filterPromiseRegistryForChapter(
    promiseRegistry,
    episodeIdOrIds,
    sceneIds,
  );
  const promiseById = new Map<string, PromiseEntry>();
  for (const p of promises) promiseById.set(p.id, p);

  const tasks: BriefPromiseTask[] = [];
  const coveredPromiseIds = new Set<string>();
  const dedupeKeys = new Set<string>();
  const makeDedupeKey = (promiseId: string, scopeRef: string) => `${promiseId}::${scopeRef}`;

  if (promises.length > 0 && beats.length > 0) {
    for (const beat of beats) {
      const promise = promiseById.get(beat.promiseId);
      if (!promise) continue;
      const scopeRef = beat.sceneRef || beat.episodeId || '';
      const key = makeDedupeKey(promise.id, scopeRef);
      if (dedupeKeys.has(key)) continue;
      dedupeKeys.add(key);
      if (beat.episodeId) dedupeKeys.add(makeDedupeKey(promise.id, `ep:${beat.episodeId}`));

      const task: BriefPromiseTask = {
        promiseId: promise.id,
        title: promise.title,
        summary: promise.summary,
        beatKind: beat.kind,
        sceneRef: beat.sceneRef,
      };
      // optional 字段仅在源 promise/beat 有值时带上（免空串/undefined 落入 brief 干扰 writer）。
      if (promise.category !== undefined) task.category = promise.category;
      if (beat.note !== undefined) task.note = beat.note;
      if (promise.payoffExpectation !== undefined)
        task.payoffExpectation = promise.payoffExpectation;
      tasks.push(task);
      coveredPromiseIds.add(promise.id);
    }
  }

  // WS-2 P0：伏笔/承诺单源合流——合并消费 UI 伏笔台的 arrangements（按 (promiseId, episodeId/sceneRef) 去重，
  // 严格保留计划态语义，绝不把计划安排冒充为已发生事实/已兑现）。
  const allPromisesList = Array.isArray(promiseRegistry?.promises) ? promiseRegistry.promises : [];
  const allActivePromisesById = new Map<string, PromiseEntry>();
  for (const entry of allPromisesList) {
    if (entry.status !== 'abandoned') allActivePromisesById.set(entry.id, entry);
  }
  const arrangements = Array.isArray(promiseRegistry?.arrangements)
    ? promiseRegistry.arrangements
    : [];
  const fallbackSceneRef =
    [...sceneIds][0] ?? (episodeList[0] ? `chapter-plan:${episodeList[0]}` : 'chapter-plan');
  for (const arr of arrangements) {
    const matchesEpisode = typeof arr.episodeId === 'string' && episodeSet.has(arr.episodeId);
    const matchesScene =
      typeof arr.sceneRef === 'string' && arr.sceneRef.length > 0 && sceneIds.has(arr.sceneRef);
    if (!matchesEpisode && !matchesScene) continue;
    const promise = allActivePromisesById.get(arr.promiseId);
    if (!promise || promise.paused) continue;
    if (promise.status === 'fulfilled' && promise.statusOrigin === 'author') continue;

    const effectiveSceneRef =
      arr.sceneRef && arr.sceneRef.trim().length > 0 ? arr.sceneRef.trim() : fallbackSceneRef;
    const sceneKey = makeDedupeKey(promise.id, effectiveSceneRef);
    const epKey = makeDedupeKey(promise.id, `ep:${arr.episodeId}`);
    if (dedupeKeys.has(sceneKey) || (!arr.sceneRef && dedupeKeys.has(epKey))) continue;
    dedupeKeys.add(sceneKey);
    dedupeKeys.add(epKey);

    const plannedNote =
      arr.note && arr.note.trim().length > 0
        ? `[计划态安排] ${arr.note.trim()}`
        : '[计划态安排] 来自伏笔台本章安排，尚未兑现';
    const task: BriefPromiseTask = {
      promiseId: promise.id,
      title: promise.title,
      summary: promise.summary,
      beatKind: arr.kind,
      sceneRef: effectiveSceneRef,
      note: plannedNote,
    };
    if (promise.category !== undefined) task.category = promise.category;
    if (promise.payoffExpectation !== undefined) task.payoffExpectation = promise.payoffExpectation;
    tasks.push(task);
    coveredPromiseIds.add(promise.id);
  }

  if (pinnedPromiseIds.length > 0 && allActivePromisesById.size > 0) {
    const allBeats = Array.isArray(promiseRegistry?.beats) ? promiseRegistry.beats : [];
    const fallbackPinnedRef = [...sceneIds][0] ?? 'chapter-pinned';
    for (const pinnedId of pinnedPromiseIds) {
      if (coveredPromiseIds.has(pinnedId)) continue;
      const promise = allActivePromisesById.get(pinnedId);
      if (!promise) continue;
      const matchingBeat =
        allBeats.find(
          (b) =>
            b.promiseId === pinnedId &&
            ((b.episodeId !== undefined && episodeSet.has(b.episodeId)) ||
              sceneIds.has(b.sceneRef)),
        ) ?? allBeats.find((b) => b.promiseId === pinnedId);
      const task: BriefPromiseTask = {
        promiseId: promise.id,
        title: promise.title,
        summary: promise.summary,
        beatKind: matchingBeat?.kind ?? 'advance',
        sceneRef: matchingBeat?.sceneRef || fallbackPinnedRef,
      };
      if (promise.category !== undefined) task.category = promise.category;
      if (matchingBeat?.note !== undefined) task.note = matchingBeat.note;
      if (promise.payoffExpectation !== undefined)
        task.payoffExpectation = promise.payoffExpectation;
      tasks.push(task);
      coveredPromiseIds.add(pinnedId);
    }
  }
  return tasks;
}

/** 从 info_release_map 过滤本章相关条目并投影为信息控制字段与 manipulationDirectives。 */
function compileInfoRelease(
  infoReleaseMap: InfoReleaseMap | undefined,
  episodeIdOrIds: string | readonly string[] | undefined,
  sceneIds: ReadonlySet<string>,
): {
  infoControl: {
    readerKnows?: string;
    protagonistKnows?: string;
    mustHide?: string;
    hintOnly?: string;
  };
  directives: ManipulationDirective[];
} {
  if (!infoReleaseMap || infoReleaseMap.entries.length === 0) {
    return { infoControl: {}, directives: [] };
  }
  const episodeSet = new Set(toEpisodeIdArray(episodeIdOrIds));

  const readerKnowsParts: string[] = [];
  const protagonistKnowsParts: string[] = [];
  const mustHideParts: string[] = [];
  const hintOnlyParts: string[] = [];
  const directives: ManipulationDirective[] = [];

  for (const entry of infoReleaseMap.entries) {
    // 本章相关：episodeId 匹配 OR sceneRef ∈ 本章 scenes（mirror filterPromiseRegistryForChapter relevance）。
    const relevant =
      (entry.episodeId !== undefined && episodeSet.has(entry.episodeId)) ||
      sceneIds.has(entry.sceneRef);
    if (!relevant) continue;
    let directive = entry.directive;
    if (!directive) continue; // 无 directive 的 entry 跳过（无操控指令不下发）

    const directiveResult = manipulationDirectiveSchema.safeParse(directive);
    if (!directiveResult.success) continue;
    directive = directiveResult.data;

    const targetDesc = directive.target ?? '（未指定目标）';

    switch (directive.mode) {
      case 'protagonist_advantage':
        readerKnowsParts.push(`爽感预期（读者知晓底牌）：${targetDesc}`);
        protagonistKnowsParts.push(`主角手握优势/底牌：${targetDesc}`);
        mustHideParts.push(`对在场旁人与对手隐瞒真实底牌：${targetDesc}`);
        break;
      case 'reveal_first':
        readerKnowsParts.push(`${targetDesc} 已向读者前置透露`);
        mustHideParts.push(`主角尚不知晓该前置情报：${targetDesc}`);
        break;
      case 'sustain_unknown':
        mustHideParts.push(`维持未知：${targetDesc}`);
        break;
      case 'method_foreseen':
        protagonistKnowsParts.push(`方法预期（主角心中已定破局筹谋）：${targetDesc}`);
        mustHideParts.push(`严禁向读者与对手提前剧透具体破局手段：${targetDesc}`);
        hintOnlyParts.push(`方法预期，仅暗示表面筹备动作：${targetDesc}`);
        break;
      case 'omniscient_coincidence':
        readerKnowsParts.push(`全知巧合（读者俯瞰多线盲盒碰撞）：${targetDesc}`);
        mustHideParts.push(`各方角色均不知晓彼此动向：${targetDesc}`);
        break;
      case 'subjective_mislead':
        mustHideParts.push(`主观误导，隐瞒真相：${targetDesc}`);
        hintOnlyParts.push(`引导误判：${targetDesc}`);
        break;
    }

    for (const action of directive.actions) {
      switch (action) {
        case 'plant':
          hintOnlyParts.push(`埋伏：${targetDesc}`);
          break;
        case 'withhold':
          mustHideParts.push(`保留：${targetDesc}`);
          break;
        case 'release':
          readerKnowsParts.push(`释放：${targetDesc}`);
          break;
        case 'dramatic_irony':
          readerKnowsParts.push(`戏剧反讽（读者先知）：${targetDesc}`);
          hintOnlyParts.push(`对角色隐瞒：${targetDesc}`);
          break;
      }
    }

    // forbiddenMoves → mustHide「禁止透露：...」（精确可验，供 Reader-Audit L2 裁判，ADR-3 L133）
    if (directive.forbiddenMoves && directive.forbiddenMoves.length > 0) {
      mustHideParts.push(`禁止透露：${directive.forbiddenMoves.join('、')}`);
    }

    directives.push(directive);
  }

  const infoControl: {
    readerKnows?: string;
    protagonistKnows?: string;
    mustHide?: string;
    hintOnly?: string;
  } = {};
  if (readerKnowsParts.length > 0) infoControl.readerKnows = readerKnowsParts.join('；');
  if (protagonistKnowsParts.length > 0)
    infoControl.protagonistKnows = protagonistKnowsParts.join('；');
  if (mustHideParts.length > 0) infoControl.mustHide = mustHideParts.join('；');
  if (hintOnlyParts.length > 0) infoControl.hintOnly = hintOnlyParts.join('；');
  return { infoControl, directives };
}

/**
 * Story 5.2：汇编 brief #10 emotionTarget（章级情绪目标，mirror compileInfoRelease 的 leader-vs-Director merge）。
 *
 * **章级 emotionTarget 由 Director 独立产**（design §5 D2：steer 无 per-scene 源无法 rollup + 情绪整体性归 LLM），
 * 本函数**不做 per-scene points → 章级 rollup**（那会机械选「代表情绪」= 暗藏语义判断，违范式）。per-scene
 * emotion_curve.points[] 经 emotion_curve artifact 透传供 5.3 verify-loop arc 比对 + 5.4 Reader-Audit（本节点不编 per-scene 进 brief，
 * brief #10 是章级，per-scene 在 #6 plotPoints 体系外另走 emotion_curve 持久化）。
 *
 * merge precedence（mirror compileInfoRelease #3 nonEmpty merge，leader 已填字段优先 = 人意图硬约束）：
 * 字段级 merge（leader 非空串/非空对象优先，Director 补未填）—— emotion/emotionEnd/steer 用 nonEmpty（trim 非空串），
 * vad/vadEnd 用 truthy（非 null 对象；nullish 容 LLM 产 null 但不进 brief 干扰 Writer）。
 *
 * 范式判据（ADR-3 / creative-vs-mechanical）：nonEmpty merge = 纯代码机械字符串/对象判空（非语义）。不判
 * 「这个情绪目标好不好」（归 Director LLM 产 + Reader-Audit 5.4 裁）。emotion 语义词 + steer + VAD 投影皆 Director 已产。
 *
 * graceful：leader + Director emotionTarget 全缺 / 全空 → undefined（brief #10 optional，Writer 照写无情绪 steer）。
 * director_emotion_target artifact 缺（Director 未产 / parse 失败 / 跳过）→ 仅用 leader 的。
 *
 * @param leaderEmotionTarget   leader 填的章级 emotionTarget（leaderBrief.emotionTarget，人意图硬约束优先）。
 * @param directorEmotionTarget Director 产的章级 emotionTarget（initialArtifacts['director_emotion_target']，5.2）。
 * @returns                     merge 后的 BriefEmotionTarget（字段级 leader 优先），全空 → undefined。
 */
function compileEmotionTarget(
  leaderEmotionTarget: BriefEmotionTarget | undefined,
  directorEmotionTarget: BriefEmotionTarget | undefined,
): BriefEmotionTarget | undefined {
  const leader = leaderEmotionTarget ?? {};
  const director = directorEmotionTarget ?? {};
  const emotion = nonEmpty(leader.emotion) ?? nonEmpty(director.emotion);
  const emotionEnd = nonEmpty(leader.emotionEnd) ?? nonEmpty(director.emotionEnd);
  const steer = nonEmpty(leader.steer) ?? nonEmpty(director.steer);
  // vad/vadEnd 成对（BLIND-2/EDGE-3 fix）：取自同一 producer（leader 优先有 vad 的），免跨 producer 混搭
  // （leader.vad + director.vadEnd = 两情绪模型的起止拼接，语义不连贯）+ orphan vadEnd（有终点无起点）。
  // Director prompt 契约「vad 与 vadEnd 成对（有 vadEnd 必有 vad）」；5.1 schema 故意不耦合（vad?/vadEnd? 独立
  // optional，pairing 是创作 prompt 约束非 schema 门禁），此处 merge 层守成对。
  const leaderHasVad = leader.vad != null;
  const directorHasVad = director.vad != null;
  const vadSource = leaderHasVad ? leader : directorHasVad ? director : undefined;
  const vad = vadSource?.vad;
  const vadEnd = vadSource?.vadEnd;

  if (emotion === undefined && emotionEnd === undefined && steer === undefined && !vad && !vadEnd) {
    return undefined;
  }
  const result: BriefEmotionTarget = {};
  if (emotion !== undefined) result.emotion = emotion;
  if (emotionEnd !== undefined) result.emotionEnd = emotionEnd;
  if (steer !== undefined) result.steer = steer;
  if (vad) result.vad = vad;
  if (vadEnd) result.vadEnd = vadEnd;
  return result;
}

/**
 * Story 8.5 R3：汇编 characterProgressions（非段·structured 字段，mirror manipulationDirectives 先例；
 * design §4.2 编译通道）。三源：
 *
 * 1. **主源**：episode_outlines 中本章 episodeId 对应 episode 的 character_progressions（`{characterId, from, to}`，
 *    episode-planner 设计的「本章角色从 X 走向 Y」）。episode 缺 / episodeId 缺 / progressions 空或缺 →
 *    undefined（**缺源不设字段** graceful，mirror #7 缺 promise_registry 的不造假哲学；区别于 #7 恒返 []
 *    ——本字段二态 = 缺失「无弧走向（默认，主笔照写）」/ ≥1「有走向」，episode 无 progressions 与字段缺失
 *    同态，故统一 undefined 非空数组）。
 * 2. **join 增强（可选源）**：growth_curve artifact（write_chapter post-assemble 注入，4.4 既有注入点）经
 *    readGrowthCurves 单源归一（arc-coverage.ts，三形态宽容读）→ 该角色 turning_points 中 linked_episode_ids
 *    命中**本章**的第一条 → 附 turningPoint（转折点原文一句，设计语境）。命中他章不串章；同角色多转折点
 *    命中本章取首现（机械「至多一句」，不判哪条更重要——那归弧设计 LLM）。artifact 缺（IPC 路径）/
 *    坏形态 / 无命中 → 不附（**仅 episode 源降级**，零回归）。
 * 3. **名字解析（可选源）**：asset_cards artifact（write_chapter post-assemble 注入，5.3 既有注入点）character
 *    卡（type='character'）id→name → 附 characterName（写手可读显示名）。卡片缺失 / 非 character 卡 / name
 *    非法 → characterName 不设字段（graceful，characterId 仍 traceable）。artifact 缺（IPC 路径）→ 全部不解析。
 *
 * 范式判据（ADR-3 / creative-vs-mechanical）：filter episode + join 转折点 + id→name 查表 = 纯代码结构查询
 * （mirror compilePromiseTasks/compilePlotPoints 同构，design §1 表）。不判「这条走向好不好 / 转折点该不该
 * 本章兑现」（设计归 episode-planner/弧设计 LLM，正文兑现裁判归 4.4/8.2 弧维）。
 *
 * 防御（episode_outlines artifact 是 assemble raw 透传、无 safeParse；growth_curve readGrowthCurves 归一时
 * 坏条目结构直传）：per-entry 形态守卫——坏 progression 条目（缺 characterId/from/to）单独丢，好条目保留
 * （mirror CR-4.1-07）；全坏 → undefined（同缺源语义）。
 *
 * @param episodeOutlines  episode_outlines artifact（assemble optional 注入，raw 透传）。
 * @param episodeId        本章目标 episode id；undefined → undefined（无源）。
 * @param growthCurveRaw   growth_curve artifact（write_chapter post-assemble 注入；IPC 路径无 → join 降级）。
 * @param assetCardsRaw    asset_cards artifact（write_chapter post-assemble 注入；IPC 路径无 → 名字不解析）。
 * @returns                BriefCharacterProgression[]（本章角色弧走向）；undefined = 缺源（brief 不设字段）。
 */
function compileCharacterProgressions(
  episodeOutlines: EpisodeOutline[],
  episodeIdOrIds: string | readonly string[] | undefined,
  growthCurveRaw: unknown,
  assetCardsRaw: unknown,
): BriefCharacterProgression[] | undefined {
  const targetIds = toEpisodeIdArray(episodeIdOrIds);
  if (targetIds.length === 0) return undefined;
  const targetSet = new Set(targetIds);
  const progressions: unknown[] = [];
  for (const epId of targetIds) {
    const ep = episodeOutlines.find((item) => item?.id === epId);
    if (ep && Array.isArray(ep.character_progressions)) {
      progressions.push(...ep.character_progressions);
    }
  }
  if (progressions.length === 0) return undefined;

  // join 增强：growth_curve 归一 → per-character 本章命中转折点（首现）。readGrowthCurves 坏形态 → undefined
  // → 空曲线集（join 降级，不抛）；归一的结构直传条目 turning_points 可能非数组 → Array.isArray 守卫兜底
  // （mirror collectArcCandidates CR-001）。
  const turningPointByCharacter = new Map<string, string>();
  for (const curve of readGrowthCurves(growthCurveRaw) ?? []) {
    if (turningPointByCharacter.has(curve.character_id)) continue; // 首现已定（首现序）
    const tps = Array.isArray(curve.turning_points) ? curve.turning_points : [];
    const hit = tps.find(
      (tp) =>
        Array.isArray(tp?.linked_episode_ids) &&
        tp.linked_episode_ids.some((linkedId) => targetSet.has(linkedId)) && // 命中他章不串章
        typeof tp.turning_point === 'string' &&
        tp.turning_point.length > 0,
    );
    if (hit) turningPointByCharacter.set(curve.character_id, hit.turning_point);
  }

  // 名字解析：asset_cards character 卡 id→name（mirror emotion-verify extractCharacterCards 守卫：type='character'
  // + id/name 字符串；坏条目跳过不抛）。非 character 卡不参与（防 location/prop 卡同名误解析）。
  const nameByCharacterId = new Map<string, string>();
  if (Array.isArray(assetCardsRaw)) {
    for (const card of assetCardsRaw) {
      if (!card || typeof card !== 'object') continue;
      const c = card as { type?: unknown; id?: unknown; name?: unknown };
      if (c.type !== 'character') continue;
      if (typeof c.id !== 'string' || c.id.length === 0) continue;
      if (typeof c.name === 'string' && c.name.length > 0) {
        if (!nameByCharacterId.has(c.id)) nameByCharacterId.set(c.id, c.name);
      }
    }
  }

  const out: BriefCharacterProgression[] = [];
  for (const progression of progressions) {
    if (!progression || typeof progression !== 'object') continue;
    const { characterId, from, to } = progression as {
      characterId?: unknown;
      from?: unknown;
      to?: unknown;
    };
    if (typeof characterId !== 'string' || characterId.length === 0) continue;
    if (typeof from !== 'string' || typeof to !== 'string') continue;
    const entry: BriefCharacterProgression = { characterId, from, to };
    const name = nameByCharacterId.get(characterId);
    if (name !== undefined) entry.characterName = name;
    const turningPoint = turningPointByCharacter.get(characterId);
    if (turningPoint !== undefined) entry.turningPoint = turningPoint;
    out.push(entry);
  }
  return out.length > 0 ? out : undefined;
}

const RECOMPILE_HINTS_CAP = 8;

/** 从 plan_review (verdict='revise') 的 hard findings 抽取有界重编提示。 */
function collectRecompileHints(
  planReview: unknown,
): Array<{ dimension: string; grounding: string; note: string }> {
  if (!planReview || typeof planReview !== 'object' || Array.isArray(planReview)) return [];
  const review = planReview as { verdict?: unknown; findings?: unknown };
  if (review.verdict !== 'revise' || !Array.isArray(review.findings)) return [];
  const hints: Array<{ dimension: string; grounding: string; note: string }> = [];
  for (const f of review.findings) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) continue;
    const { severity, dimension, grounding, note } = f as Record<string, unknown>;
    if (severity !== 'hard') continue;
    if (
      typeof dimension !== 'string' ||
      !dimension ||
      typeof grounding !== 'string' ||
      !grounding ||
      typeof note !== 'string' ||
      !note
    ) {
      continue;
    }
    hints.push({ dimension, grounding, note });
    if (hints.length >= RECOMPILE_HINTS_CAP) break;
  }
  return hints;
}

export interface MasqueradeIsolationCompileInput {
  sceneGraph?: SceneGraph;
  episodeId?: string;
  episodeIds?: readonly string[];
  sceneSpanBindings?: readonly ChapterSceneSpanBinding[];
  episodeOutlines?:
    | readonly EpisodeOutline[]
    | { readonly episodes?: readonly unknown[] }
    | unknown;
  assetCards?: unknown;
  /** 可选显式本章出场角色引用（测试直调或上游显式注入时并入在场池）。 */
  participatingCharacterIds?: readonly string[];
}

export interface MasqueradeIsolationCompileResult {
  mustHideItems: string[];
  doNotWriteItems: string[];
  directives: ManipulationDirective[];
}

interface ResolvedCharacterCard {
  id: string;
  name: string;
  tokens: Set<string>;
  masqueradeIdentities: CharacterMasqueradeItem[];
}

function normalizeEpisodeOutlinesSource(raw: unknown): readonly EpisodeOutline[] {
  if (Array.isArray(raw)) return raw as readonly EpisodeOutline[];
  if (raw && typeof raw === 'object' && Array.isArray((raw as { episodes?: unknown }).episodes)) {
    return (raw as { episodes: readonly EpisodeOutline[] }).episodes;
  }
  return [];
}

function resolveEpisodeOutlinesSource(runArtifacts: Record<string, unknown>): EpisodeOutline[] {
  const direct = normalizeEpisodeOutlinesSource(runArtifacts['episode_outlines']);
  if (direct.length > 0 || Array.isArray(runArtifacts['episode_outlines'])) {
    return [...direct];
  }
  const basis = runArtifacts['native_chapter_source_basis'] as
    | { project?: { episode_outlines?: unknown } }
    | undefined;
  return [...normalizeEpisodeOutlinesSource(basis?.project?.episode_outlines)];
}

function resolveAssetCardsSource(runArtifacts: Record<string, unknown>): unknown {
  if (Array.isArray(runArtifacts['asset_cards'])) return runArtifacts['asset_cards'];
  const basis = runArtifacts['native_chapter_source_basis'] as
    | { project?: { asset_cards?: unknown } }
    | undefined;
  if (Array.isArray(basis?.project?.asset_cards)) return basis.project.asset_cards;
  return undefined;
}

function resolveOutlinePhasesSource(runArtifacts: Record<string, unknown>): unknown {
  if (Array.isArray(runArtifacts['outline_phases'])) return runArtifacts['outline_phases'];
  const basis = runArtifacts['native_chapter_source_basis'] as
    | { project?: { outline_v2?: { phases?: unknown }; outlinePhases?: unknown } }
    | undefined;
  if (Array.isArray(basis?.project?.outlinePhases)) return basis.project.outlinePhases;
  if (Array.isArray(basis?.project?.outline_v2?.phases)) return basis.project.outline_v2.phases;
  return undefined;
}

function resolveStoryUnitsSource(
  runArtifacts: Record<string, unknown>,
): StoryUnitAnchorInfo[] | undefined {
  const outlineV2 = runArtifacts['outline_v2'] as
    | { phases?: unknown; story_units?: unknown }
    | undefined;
  const basis = runArtifacts['native_chapter_source_basis'] as
    | {
        project?: {
          outlinePhases?: unknown;
          outline_v2?: { phases?: unknown; story_units?: unknown };
        };
      }
    | undefined;

  const phases = [
    ...(Array.isArray(runArtifacts['outline_phases']) ? runArtifacts['outline_phases'] : []),
    ...(Array.isArray(outlineV2?.phases) ? outlineV2.phases : []),
    ...(Array.isArray(basis?.project?.outlinePhases) ? basis.project.outlinePhases : []),
    ...(Array.isArray(basis?.project?.outline_v2?.phases) ? basis.project.outline_v2.phases : []),
  ];
  const rootUnits = [
    ...(Array.isArray(runArtifacts['story_units']) ? runArtifacts['story_units'] : []),
    ...(Array.isArray(outlineV2?.story_units) ? outlineV2.story_units : []),
    ...(Array.isArray(basis?.project?.outline_v2?.story_units)
      ? basis.project.outline_v2.story_units
      : []),
  ];

  const collected = collectAllStoryUnits({
    phases: phases as ReadonlyArray<{
      id?: string;
      story_units?: ReadonlyArray<Record<string, unknown>>;
    }>,
    story_units: rootUnits as ReadonlyArray<Record<string, unknown>>,
  });

  if (collected.length === 0) return undefined;
  return collected.map((unit) => {
    const sixSteps = unit.six_steps ?? normalizeStoryUnitSixSteps(unit);
    return (sixSteps ? { ...unit, six_steps: sixSteps } : unit) as unknown as StoryUnitAnchorInfo;
  });
}

function resolveCreativeBriefSource(
  runArtifacts: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const direct = runArtifacts['creative_brief'];
  if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
    return direct as Record<string, unknown>;
  }
  const basis = runArtifacts['native_chapter_source_basis'] as
    | { project?: { creative_brief?: unknown } }
    | undefined;
  const fallback = basis?.project?.creative_brief;
  if (fallback && typeof fallback === 'object' && !Array.isArray(fallback)) {
    return fallback as Record<string, unknown>;
  }
  return undefined;
}

function trimOptionalText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function formatPlotRulerBandCompact(label: string, rawBand: unknown): string | undefined {
  if (!rawBand || typeof rawBand !== 'object' || Array.isArray(rawBand)) return undefined;
  const b = rawBand as Partial<PlotRulerBand>;
  if (
    typeof b.min !== 'number' ||
    !Number.isFinite(b.min) ||
    typeof b.p25 !== 'number' ||
    !Number.isFinite(b.p25) ||
    typeof b.p75 !== 'number' ||
    !Number.isFinite(b.p75) ||
    typeof b.max !== 'number' ||
    !Number.isFinite(b.max)
  ) {
    return undefined;
  }
  const note = trimOptionalText(b.variance_note);
  return `${label}[min=${b.min}/p25=${b.p25}/p75=${b.p75}/max=${b.max}${note ? `；变奏=${note}` : ''}]`;
}

function readStructureStrictness(
  creativeBriefRaw: Record<string, unknown> | undefined,
): StructureStrictness | undefined {
  const raw = creativeBriefRaw?.structure_strictness;
  return raw === 'commercial_tight' || raw === 'balanced_organic' || raw === 'literary_freeform'
    ? raw
    : undefined;
}

/**
 * Wave 8 V3：把 `creative_brief.plot_ruler_profile` 与 `structure_strictness` 紧凑投影到
 * `preloadedSections.curves`，保留 `min/p25/p75/max + variance_note` 弹性波动区间。
 */
function compilePlotRulerPreloadBlock(
  creativeBriefRaw: Record<string, unknown> | undefined,
): string | undefined {
  if (!creativeBriefRaw) return undefined;
  const strictness = readStructureStrictness(creativeBriefRaw);
  const rawRuler = creativeBriefRaw.plot_ruler_profile;
  const parts: string[] = [];
  if (strictness) {
    parts.push(`松紧度=${strictness}`);
  }
  if (rawRuler && typeof rawRuler === 'object' && !Array.isArray(rawRuler)) {
    const r = rawRuler as Record<string, unknown>;
    const label = trimOptionalText(r.label);
    if (label) parts.push(`标尺=${label}`);
    const bands = [
      formatPlotRulerBandCompact('压弹比', r.compressionToReboundRatioBand),
      formatPlotRulerBandCompact('单元章跨', r.unitChapterSpanBand),
      formatPlotRulerBandCompact('10集钩子', r.hookDensityPer10EpisodesBand),
      formatPlotRulerBandCompact('万字伏笔', r.foreshadowDensityPer10kBand),
    ].filter((s): s is string => Boolean(s));
    parts.push(...bands);
    if (
      typeof r.sellingPointMaxStarvationChapters === 'number' &&
      Number.isFinite(r.sellingPointMaxStarvationChapters)
    ) {
      parts.push(`卖点最大断粮=${r.sellingPointMaxStarvationChapters}章`);
    }
    const formula = trimOptionalText(r.coreRhythmFormula);
    if (formula) parts.push(`呼吸节奏=${formula}`);
  }
  if (parts.length === 0) return undefined;
  return `【节奏分布标尺（弹性区间，严禁机械打卡均值死线）】${parts.join('；')}`;
}

function sanitizeClimaxAndTwistPlan(raw: unknown): BriefClimaxAndTwistPlan | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const parsed = briefClimaxAndTwistPlanSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const d = parsed.data;
  const hasAny = Boolean(
    d.buildMode ||
      (d.accumulatedChips && d.accumulatedChips.length > 0) ||
      d.twistMechanism ||
      d.solutionForeshadowRef ||
      (d.payoffSettlement && Object.keys(d.payoffSettlement).length > 0),
  );
  return hasAny ? d : undefined;
}

function mapClimaxStakesCardToBriefPlan(cardRaw: unknown): BriefClimaxAndTwistPlan | undefined {
  if (!cardRaw || typeof cardRaw !== 'object' || Array.isArray(cardRaw)) return undefined;
  const card = cardRaw as Record<string, unknown>;
  const buildMode = trimOptionalText(card.build_mode);
  const rawSettlement =
    card.payoff_settlement &&
    typeof card.payoff_settlement === 'object' &&
    !Array.isArray(card.payoff_settlement)
      ? (card.payoff_settlement as Record<string, unknown>)
      : undefined;
  let payoffSettlement: BriefClimaxAndTwistPlan['payoffSettlement'];
  if (rawSettlement) {
    const directGain = trimOptionalText(rawSettlement.direct_gain);
    const spiritualFeedback = trimOptionalText(rawSettlement.psychological_release);
    const layeredReactions = trimOptionalText(rawSettlement.layered_reactions);
    const residualThread = trimOptionalText(rawSettlement.next_hook);
    if (directGain || spiritualFeedback || layeredReactions || residualThread) {
      payoffSettlement = {
        ...(directGain ? { directGain } : {}),
        ...(spiritualFeedback ? { spiritualFeedback } : {}),
        ...(layeredReactions ? { reactionTiers: [layeredReactions] } : {}),
        ...(residualThread ? { residualThread } : {}),
      };
    }
  }
  if (!buildMode && !payoffSettlement) return undefined;
  return sanitizeClimaxAndTwistPlan({
    ...(buildMode ? { buildMode } : {}),
    ...(payoffSettlement ? { payoffSettlement } : {}),
  });
}

function mergeClimaxPlans(
  primary: BriefClimaxAndTwistPlan | undefined,
  secondary: BriefClimaxAndTwistPlan | undefined,
): BriefClimaxAndTwistPlan | undefined {
  if (!primary) return secondary;
  if (!secondary) return primary;
  const mergedSettlement =
    primary.payoffSettlement || secondary.payoffSettlement
      ? {
          ...(secondary.payoffSettlement ?? {}),
          ...(primary.payoffSettlement ?? {}),
        }
      : undefined;
  return sanitizeClimaxAndTwistPlan({
    ...secondary,
    ...primary,
    ...(mergedSettlement ? { payoffSettlement: mergedSettlement } : {}),
  });
}

function compileV3EpisodeAndDirectorContext(args: {
  episodeId: string | undefined;
  mountedEpisodeIds: readonly string[];
  episodeOutlines: ReadonlyArray<z.infer<typeof episodeOutlineSchema>>;
  storyUnitsSource: StoryUnitAnchorInfo[] | undefined;
  outlinePhasesSource: unknown;
  creativeBriefRaw: Record<string, unknown> | undefined;
  leaderClimaxPlan: BriefClimaxAndTwistPlan | undefined;
  directorClimaxRaw: unknown;
}): {
  resolvedClimaxAndTwistPlan: BriefClimaxAndTwistPlan | undefined;
  episodeAnchorsSupplement: string | undefined;
  freeformDoNotWriteRule: string | undefined;
} {
  const {
    episodeId,
    mountedEpisodeIds,
    episodeOutlines,
    storyUnitsSource,
    outlinePhasesSource,
    creativeBriefRaw,
    leaderClimaxPlan,
    directorClimaxRaw,
  } = args;

  const targetEpIds =
    mountedEpisodeIds.length > 0 ? mountedEpisodeIds : episodeId ? [episodeId] : [];
  const mountedEps = targetEpIds
    .map((id) => episodeOutlines.find((e) => e.id === id) as Record<string, unknown> | undefined)
    .filter((e): e is Record<string, unknown> => Boolean(e));

  const unitById = new Map<string, Record<string, unknown>>();
  for (const u of storyUnitsSource ?? []) {
    if (u && typeof u === 'object' && typeof u.id === 'string') {
      unitById.set(u.id, u as unknown as Record<string, unknown>);
    }
  }
  const phaseById = new Map<string, Record<string, unknown>>();
  if (Array.isArray(outlinePhasesSource)) {
    for (const p of outlinePhasesSource) {
      if (p && typeof p === 'object' && typeof (p as Record<string, unknown>).id === 'string') {
        phaseById.set((p as Record<string, unknown>).id as string, p as Record<string, unknown>);
      }
    }
  }

  const lines: string[] = [];
  const varianceReasons: string[] = [];
  let explicitFreeformOverride = false;
  let stakesFallbackPlan: BriefClimaxAndTwistPlan | undefined;
  const seenUnits = new Set<string>();
  const seenPhases = new Set<string>();

  for (const ep of mountedEps) {
    if (ep.freeform_override === true) explicitFreeformOverride = true;
    const epReason = trimOptionalText(ep.intentional_variance_reason);
    if (epReason && !varianceReasons.includes(epReason)) varianceReasons.push(epReason);

    const stakes =
      ep.climax_stakes_card &&
      typeof ep.climax_stakes_card === 'object' &&
      !Array.isArray(ep.climax_stakes_card)
        ? (ep.climax_stakes_card as Record<string, unknown>)
        : undefined;
    if (stakes) {
      const spParts: string[] = [];
      const buildMode = trimOptionalText(stakes.build_mode);
      const atStake = trimOptionalText(stakes.protagonist_at_stake);
      const reward = trimOptionalText(stakes.target_reward);
      const compEps = Array.isArray(stakes.compression_episodes)
        ? stakes.compression_episodes.filter(
            (s): s is string => typeof s === 'string' && s.trim().length > 0,
          )
        : [];
      if (buildMode) spParts.push(`蓄力模式=${buildMode}`);
      if (atStake) spParts.push(`筹码/险境=${atStake}`);
      if (reward) spParts.push(`目标回报=${reward}`);
      if (compEps.length > 0) spParts.push(`前置蓄压章=${compEps.join('/')}`);
      const ps =
        stakes.payoff_settlement &&
        typeof stakes.payoff_settlement === 'object' &&
        !Array.isArray(stakes.payoff_settlement)
          ? (stakes.payoff_settlement as Record<string, unknown>)
          : undefined;
      if (ps) {
        const psItems: string[] = [];
        const dg = trimOptionalText(ps.direct_gain);
        const pr = trimOptionalText(ps.psychological_release);
        const lr = trimOptionalText(ps.layered_reactions);
        const nh = trimOptionalText(ps.next_hook);
        if (dg) psItems.push(`直接收获=${dg}`);
        if (pr) psItems.push(`精神回响=${pr}`);
        if (lr) psItems.push(`分层反应=${lr}`);
        if (nh) psItems.push(`余波牵引=${nh}`);
        if (psItems.length > 0)
          spParts.push(`精选结算(${psItems.length}项)=${psItems.join(' | ')}`);
      }
      if (spParts.length > 0) {
        lines.push(`- 【高潮筹码与精选结算卡（${String(ep.id)}）】${spParts.join('；')}`);
      }
      if (!stakesFallbackPlan) {
        stakesFallbackPlan = mapClimaxStakesCardToBriefPlan(stakes);
      }
    }

    const unitRef = resolveEpisodeUnitRef(ep);
    const unit = unitRef ? unitById.get(unitRef) : undefined;
    if (unit && unitRef && !seenUnits.has(unitRef)) {
      seenUnits.add(unitRef);
      if (unit.freeform_override === true) explicitFreeformOverride = true;
      const unitReason = trimOptionalText(unit.intentional_variance_reason);
      if (unitReason && !varianceReasons.includes(unitReason)) varianceReasons.push(unitReason);

      const renewal =
        unit.anti_deflation_renewal &&
        typeof unit.anti_deflation_renewal === 'object' &&
        !Array.isArray(unit.anti_deflation_renewal)
          ? (unit.anti_deflation_renewal as Record<string, unknown>)
          : undefined;
      if (renewal) {
        const rParts: string[] = [];
        const contRef = trimOptionalText(renewal.continuous_line_ref);
        const nextSeed = trimOptionalText(renewal.next_desire_seed);
        const renewalType = trimOptionalText(renewal.renewal_type);
        if (renewalType) rParts.push(`续命方式=${renewalType}`);
        if (contRef) rParts.push(`承接长线=${contRef}`);
        if (nextSeed) rParts.push(`新欲求种子=${nextSeed}`);
        if (rParts.length > 0) {
          lines.push(`- 【防贤者时间续命（单元 ${unitRef}）】${rParts.join('；')}`);
        }
      }
    }

    const phaseRef = trimOptionalText(ep.phase_ref) ?? trimOptionalText(unit?.phase_ref);
    const phase = phaseRef ? phaseById.get(phaseRef) : undefined;
    if (phase && phaseRef && !seenPhases.has(phaseRef)) {
      seenPhases.add(phaseRef);
      if (phase.freeform_override === true) explicitFreeformOverride = true;
      const phaseReason = trimOptionalText(phase.intentional_variance_reason);
      if (phaseReason && !varianceReasons.includes(phaseReason)) varianceReasons.push(phaseReason);
    }
  }

  // 解析 Director 高潮执导产物中的规范字段 + 反套路自由度标记
  const directorRec =
    directorClimaxRaw && typeof directorClimaxRaw === 'object' && !Array.isArray(directorClimaxRaw)
      ? (directorClimaxRaw as Record<string, unknown>)
      : undefined;
  if (directorRec) {
    if (directorRec.freeformOverride === true || directorRec.freeform_override === true) {
      explicitFreeformOverride = true;
    }
    const dirReason = trimOptionalText(
      directorRec.intentionalVarianceReason ?? directorRec.intentional_variance_reason,
    );
    if (dirReason && !varianceReasons.includes(dirReason)) varianceReasons.push(dirReason);

    const endingStyle = trimOptionalText(directorRec.endingStyle ?? directorRec.ending_style);
    const foilGlimpse = trimOptionalText(
      directorRec.tacticalFoilGlimpse ?? directorRec.tactical_foil_glimpse,
    );
    const dirNotes: string[] = [];
    if (endingStyle) dirNotes.push(`收尾味型=${endingStyle}`);
    if (foilGlimpse) dirNotes.push(`克制旁观侧写=${foilGlimpse}`);
    if (dirNotes.length > 0) {
      lines.push(`- 【导演反套路执导标记】${dirNotes.join('；')}`);
    }
  }

  const strictness = readStructureStrictness(creativeBriefRaw);
  const isLiteraryFreeform = strictness === 'literary_freeform';
  const hasExplicitFreeform = explicitFreeformOverride || varianceReasons.length > 0;
  if (hasExplicitFreeform || isLiteraryFreeform) {
    const reasonText =
      varianceReasons.length > 0 ? `作者破格说明=${varianceReasons.join(' / ')}；` : '';
    const modeText = isLiteraryFreeform ? '全书模式=literary_freeform；' : '';
    lines.push(
      `- 【自由破格反向护栏】${modeText}${reasonText}严禁拉回标准爽文钩子、严禁强行拔高或填满高潮四重结算，同等尊重惨胜/无功而返/静水深流留白/黑色幽默。`,
    );
  }

  const freeformDoNotWriteRule = hasExplicitFreeform
    ? `自由破格护栏${varianceReasons.length > 0 ? `（${varianceReasons.join(' / ')}）` : ''}：严禁拉回标准爽文钩子、严禁强行拔高或填满高潮四重结算，忠实保留惨胜/无功而返/静水深流留白/黑色幽默`
    : undefined;

  const directorCanonicalPlan = sanitizeClimaxAndTwistPlan(directorRec);
  const leaderCanonicalPlan = sanitizeClimaxAndTwistPlan(leaderClimaxPlan);
  const resolvedClimaxAndTwistPlan = mergeClimaxPlans(
    mergeClimaxPlans(leaderCanonicalPlan, directorCanonicalPlan),
    stakesFallbackPlan,
  );

  return {
    resolvedClimaxAndTwistPlan,
    episodeAnchorsSupplement: lines.length > 0 ? lines.join('\n') : undefined,
    freeformDoNotWriteRule,
  };
}

function addLookupToken(tokens: Set<string>, raw: unknown): void {
  if (typeof raw !== 'string') return;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return;
  tokens.add(trimmed);
  tokens.add(trimmed.toLowerCase());
}

/**
 * 确定性编译马甲认知隔离指令：
 * 收集本章出场/在场角色（命中本章的 scene_graph.nodes[].assetRefs 角色卡 ∪ 本章集纲 character_progressions
 * ∪ 可选 participatingCharacterIds），逐一核对在场角色 `masqueradeIdentities`（`tightly_hidden` / `suspected_tension`）。
 * 只要同章在场存在不在 `knownByCharacterIds` 集合内的其他角色：
 * 1. 向 `ChapterBrief.mustHide` 注入防上帝视角越界泄密与表里特征隔离指令；
 * 2. 向 `ChapterBrief.manipulationDirectives[].forbiddenMoves` 注入精确禁招（mode='sustain_unknown'，供 L2 逐条核对）；
 * 3. 若 `status === 'tightly_hidden'` 且本章非 `plannedRevealEpisodeRef`，向 `ChapterBrief.doNotWrite` 注入防无危机硬掉马指令。
 */
export function compileMasqueradeIsolationDirectives(
  input: MasqueradeIsolationCompileInput,
): MasqueradeIsolationCompileResult {
  const {
    sceneGraph,
    episodeId,
    episodeIds,
    sceneSpanBindings,
    assetCards,
    participatingCharacterIds = [],
  } = input;
  const targetIds = toEpisodeIdArray(episodeIds && episodeIds.length > 0 ? episodeIds : episodeId);
  const targetSet = new Set(targetIds);
  const boundSceneIds = new Set((sceneSpanBindings ?? []).map((b) => b.sceneId));
  const episodeOutlines = normalizeEpisodeOutlinesSource(input.episodeOutlines);
  const empty: MasqueradeIsolationCompileResult = {
    mustHideItems: [],
    doNotWriteItems: [],
    directives: [],
  };
  if (!Array.isArray(assetCards) || assetCards.length === 0) return empty;

  const charCardById = new Map<string, ResolvedCharacterCard>();
  const primaryIdByToken = new Map<string, string>();
  const secondaryIdByToken = new Map<string, string>();
  const nonCharacterCardIds = new Set<string>();

  for (const rawCard of assetCards) {
    if (!rawCard || typeof rawCard !== 'object') continue;
    const card = rawCard as Record<string, unknown>;
    const id = typeof card.id === 'string' ? card.id.trim() : '';
    if (!id) continue;
    if (card.type !== 'character') {
      nonCharacterCardIds.add(id);
      nonCharacterCardIds.add(id.toLowerCase());
      continue;
    }

    const name =
      typeof card.name === 'string' && card.name.trim().length > 0 ? card.name.trim() : id;
    const tokens = new Set<string>();
    addLookupToken(tokens, id);
    addLookupToken(tokens, name);

    const identity = card.identity as { subjectId?: unknown } | undefined;
    if (typeof identity?.subjectId === 'string' && identity.subjectId.trim().length > 0) {
      const subjectId = identity.subjectId.trim();
      addLookupToken(tokens, subjectId);
      primaryIdByToken.set(subjectId, id);
      primaryIdByToken.set(subjectId.toLowerCase(), id);
    }

    for (const alias of collectAssetCardAliases(card)) {
      addLookupToken(tokens, alias);
      if (!secondaryIdByToken.has(alias)) secondaryIdByToken.set(alias, id);
      if (!secondaryIdByToken.has(alias.toLowerCase()))
        secondaryIdByToken.set(alias.toLowerCase(), id);
    }

    const rawMasquerades = Array.isArray(card.masqueradeIdentities)
      ? card.masqueradeIdentities
      : [];
    const masqueradeIdentities = rawMasquerades.flatMap((item) => {
      const parsed = characterMasqueradeItemSchema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    });

    charCardById.set(id, { id, name, tokens, masqueradeIdentities });
    primaryIdByToken.set(id, id);
    primaryIdByToken.set(id.toLowerCase(), id);
    if (!secondaryIdByToken.has(name)) secondaryIdByToken.set(name, id);
    if (!secondaryIdByToken.has(name.toLowerCase())) secondaryIdByToken.set(name.toLowerCase(), id);
  }

  if (charCardById.size === 0) return empty;

  const resolveTokenToCharId = (raw: string): string | undefined => {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    return (
      primaryIdByToken.get(trimmed) ??
      primaryIdByToken.get(trimmed.toLowerCase()) ??
      secondaryIdByToken.get(trimmed) ??
      secondaryIdByToken.get(trimmed.toLowerCase())
    );
  };

  // 收集本章出场角色池（保持首见序，排除非角色设定卡如地点/道具卡）。
  const presentMap = new Map<string, ResolvedCharacterCard>();
  const registerPresent = (rawRef: unknown, allowUncardedCharacter: boolean): void => {
    if (typeof rawRef !== 'string') return;
    const trimmed = rawRef.trim();
    if (!trimmed) return;
    const matchedCharId = resolveTokenToCharId(trimmed);
    if (matchedCharId) {
      const card = charCardById.get(matchedCharId);
      if (card && !presentMap.has(card.id)) presentMap.set(card.id, card);
      return;
    }
    if (
      allowUncardedCharacter &&
      !nonCharacterCardIds.has(trimmed) &&
      !nonCharacterCardIds.has(trimmed.toLowerCase()) &&
      !presentMap.has(trimmed)
    ) {
      const tokens = new Set<string>();
      addLookupToken(tokens, trimmed);
      presentMap.set(trimmed, {
        id: trimmed,
        name: trimmed,
        tokens,
        masqueradeIdentities: [],
      });
    }
  };

  for (const explicitId of participatingCharacterIds) {
    registerPresent(explicitId, true);
  }

  if (sceneGraph && (targetIds.length > 0 || boundSceneIds.size > 0)) {
    const episodeContext = episodeOutlines.length > 0 ? { episodes: episodeOutlines } : undefined;
    for (const node of sceneGraph.nodes) {
      if (!sceneMatchesAnyEpisodeOrBinding(node, targetIds, episodeContext, boundSceneIds))
        continue;
      for (const assetRef of node.assetRefs ?? []) {
        // scene.assetRefs 可能混有 location/prop 卡 id，仅接纳已识别角色卡。
        registerPresent(assetRef, false);
      }
    }
  }

  for (const epId of targetIds) {
    const currentEpisode = episodeOutlines.find((ep) => ep?.id === epId);
    if (Array.isArray(currentEpisode?.character_progressions)) {
      for (const prog of currentEpisode.character_progressions) {
        registerPresent((prog as { characterId?: unknown } | undefined)?.characterId, true);
      }
    }
  }

  const presentCharacters = [...presentMap.values()];
  if (presentCharacters.length < 2) return empty;

  const mustHideItems: string[] = [];
  const doNotWriteItems: string[] = [];
  const directives: ManipulationDirective[] = [];

  for (const holder of presentCharacters) {
    if (holder.masqueradeIdentities.length === 0) continue;

    for (const persona of holder.masqueradeIdentities) {
      if (persona.status !== 'tightly_hidden' && persona.status !== 'suspected_tension') {
        continue;
      }

      const knownTokens = new Set<string>();
      for (const knownRef of persona.knownByCharacterIds) {
        addLookupToken(knownTokens, knownRef);
        const resolvedKnownId = resolveTokenToCharId(knownRef);
        if (resolvedKnownId) {
          const knownCard = charCardById.get(resolvedKnownId);
          if (knownCard) {
            for (const tok of knownCard.tokens) knownTokens.add(tok);
          }
        }
      }

      const unawarePeers = presentCharacters.filter((peer) => {
        if (peer.id === holder.id) return false;
        for (const tok of peer.tokens) {
          if (knownTokens.has(tok)) return false;
        }
        return true;
      });

      if (unawarePeers.length === 0) continue;

      const unawareNames = unawarePeers.map((p) => p.name).join('、');
      const isPlannedRevealChapter = Boolean(
        persona.plannedRevealEpisodeRef && targetSet.has(persona.plannedRevealEpisodeRef.trim()),
      );
      const maskNote = persona.publicMask?.trim()
        ? `（表层伪装：${persona.publicMask.trim()}）`
        : '';
      const anchorsNote =
        persona.isolationAnchors.length > 0
          ? `（专属隔离特征：${persona.isolationAnchors.join('、')}）`
          : '';

      if (isPlannedRevealChapter) {
        const preRevealMove = `在揭面事件正式触发前，让不知情角色（${unawareNames}）无信息来源地提前先知【${holder.name}】即「${persona.codename}」`;
        mustHideItems.push(
          `[马甲认知隔离] 【${holder.name}⇄${persona.codename} · 揭面前序】在揭面剧情点发生前，【${unawareNames}】仍不知悉【${holder.name}】即「${persona.codename}」${maskNote}${anchorsNote}，禁止未揭先知`,
        );
        directives.push(
          manipulationDirectiveSchema.parse({
            mode: 'sustain_unknown',
            actions: ['withhold', 'release'],
            target: `${holder.name}的马甲身份「${persona.codename}」（揭面前对 ${unawareNames} 隐瞒）`,
            forbiddenMoves: [preRevealMove],
          }),
        );
        continue;
      }

      const forbiddenMoves: string[] = [
        `让不知情在场角色（${unawareNames}）通过全知视角、无依据直觉或越界对话直接知悉【${holder.name}】即「${persona.codename}」`,
      ];
      if (persona.isolationAnchors.length > 0) {
        forbiddenMoves.push(
          `在【${unawareNames}】面前无掩护地混用「${persona.codename}」专属隔离特征（${persona.isolationAnchors.join('、')}）`,
        );
      }
      const antiHardUnmaskMove = `在本章无绝境危机与前置铺垫的情况下让【${holder.name}】无故掉马或主动向（${unawareNames}）自曝「${persona.codename}」身份`;
      forbiddenMoves.push(antiHardUnmaskMove);

      const statusHint =
        persona.status === 'suspected_tension'
          ? '当前处于怀疑拉扯期，允许试探周旋与借口圆场，但严禁越界坐实或硬掉马'
          : '当前处于严密隐藏期，严禁任何上帝视角泄密或无危机主动掉马';

      mustHideItems.push(
        `[马甲认知隔离] 【${holder.name}⇄${persona.codename}】在场角色【${unawareNames}】不知悉【${holder.name}】的「${persona.codename}」马甲身份${maskNote}${anchorsNote}——${statusHint}`,
      );

      directives.push(
        manipulationDirectiveSchema.parse({
          mode: 'sustain_unknown',
          actions: ['withhold', 'dramatic_irony'],
          target: `${holder.name}的马甲身份「${persona.codename}」（不知情在场者：${unawareNames}）`,
          forbiddenMoves,
        }),
      );

      if (persona.status === 'tightly_hidden') {
        const revealNote = persona.plannedRevealEpisodeRef?.trim()
          ? `（预计掉马锚点：${persona.plannedRevealEpisodeRef.trim()}）`
          : '';
        const unmaskNote = persona.unmaskCondition?.trim()
          ? `（触发门槛：${persona.unmaskCondition.trim()}）`
          : '';
        doNotWriteItems.push(
          `禁止在本章无预兆、无绝境危机驱动地让【${holder.name}】主动自曝或无故掉落「${persona.codename}」马甲身份（不知情在场者：${unawareNames}）${revealNote}${unmaskNote}`,
        );
      }
    }
  }

  return { mustHideItems, doNotWriteItems, directives };
}

export interface GoldenFingerSuppressionCompileInput {
  episodeId?: string;
  episodeOutlines?:
    | readonly EpisodeOutline[]
    | { readonly episodes?: readonly unknown[] }
    | unknown;
  outlinePhases?: unknown;
  assetCards?: unknown;
}

const SUPPRESSION_MODE_LABELS: Record<GoldenFingerSuppressionArc['suppressionMode'], string> = {
  full_seal: '完全封禁',
  downgraded_subaccount: '降级小号运行',
  backlash_inverted: '反噬倒转',
  stolen_contested: '被夺受限',
};

function parseEpisodeIdOrdinal(
  rawId: string | undefined,
): { prefix: string; num: number } | undefined {
  if (!rawId) return undefined;
  const m = /^(.*?)(\d+)$/.exec(rawId.trim());
  if (!m) return undefined;
  const num = Number.parseInt(m[2]!, 10);
  return Number.isSafeInteger(num) ? { prefix: m[1]!.toLowerCase(), num } : undefined;
}

function isSuppressionArcActiveForEpisode(
  arc: GoldenFingerSuppressionArc,
  episodeId: string | undefined,
  episodeOutlines: readonly EpisodeOutline[],
  outlinePhases: unknown,
): boolean {
  if (arc.currentlyActive === true || arc.active === true) return true;
  if (!episodeId) return false;

  const episodeIndexById = new Map<string, number>();
  let currentEpisode: EpisodeOutline | undefined;
  for (const ep of episodeOutlines) {
    if (!ep || typeof ep.id !== 'string') continue;
    if (typeof ep.index === 'number') episodeIndexById.set(ep.id, ep.index);
    if (ep.id === episodeId) currentEpisode = ep;
  }

  const fromId = arc.fromEpisodeId?.trim();
  const toId = arc.toEpisodeId?.trim();
  if (fromId || toId) {
    if (fromId === episodeId || toId === episodeId) return true;
    const curIdx = episodeIndexById.get(episodeId);
    const fromIdx = fromId ? episodeIndexById.get(fromId) : undefined;
    const toIdx = toId ? episodeIndexById.get(toId) : undefined;
    // 集纲未提供对应条目时，支持同前缀序号区间匹配（如 ep-03..ep-08 命中 ep-05）。
    const curOrd = parseEpisodeIdOrdinal(episodeId);
    const fromOrd = parseEpisodeIdOrdinal(fromId);
    const toOrd = parseEpisodeIdOrdinal(toId);
    const canCompareClosedOrdinalRange = Boolean(
      curOrd &&
        fromOrd &&
        toOrd &&
        curOrd.prefix === fromOrd.prefix &&
        curOrd.prefix === toOrd.prefix,
    );
    if (curIdx !== undefined && (fromIdx !== undefined || toIdx !== undefined)) {
      if (fromIdx !== undefined && toIdx !== undefined) {
        const lo = Math.min(fromIdx, toIdx);
        const hi = Math.max(fromIdx, toIdx);
        return curIdx >= lo && curIdx <= hi;
      }
      if (!canCompareClosedOrdinalRange) {
        if (fromIdx !== undefined) {
          return curIdx >= fromIdx;
        }
        if (toIdx !== undefined) {
          return curIdx <= toIdx;
        }
      }
    }
    if (canCompareClosedOrdinalRange && curOrd && fromOrd && toOrd) {
      const lo = Math.min(fromOrd.num, toOrd.num);
      const hi = Math.max(fromOrd.num, toOrd.num);
      return curOrd.num >= lo && curOrd.num <= hi;
    }
    if (
      curOrd &&
      ((fromOrd && !toId && curOrd.prefix === fromOrd.prefix && curOrd.num >= fromOrd.num) ||
        (!fromId && toOrd && curOrd.prefix === toOrd.prefix && curOrd.num <= toOrd.num))
    ) {
      return true;
    }
    return false;
  }

  const phaseRef = arc.phaseRef?.trim();
  if (phaseRef && currentEpisode?.phase_ref && currentEpisode.phase_ref.trim() === phaseRef) {
    return true;
  }

  if (typeof arc.volumeIndex === 'number' && currentEpisode?.phase_ref) {
    const epPhase = currentEpisode.phase_ref.trim();
    if (Array.isArray(outlinePhases)) {
      const targetPhase = outlinePhases[arc.volumeIndex - 1] as { id?: unknown } | undefined;
      if (typeof targetPhase?.id === 'string' && targetPhase.id.trim() === epPhase) {
        return true;
      }
    }
    const lowerPhase = epPhase.toLowerCase();
    const volCandidates = new Set([
      `vol-${arc.volumeIndex}`,
      `vol_${arc.volumeIndex}`,
      `vol${arc.volumeIndex}`,
      `volume-${arc.volumeIndex}`,
      `volume_${arc.volumeIndex}`,
      `phase-${arc.volumeIndex}`,
      `phase_${arc.volumeIndex}`,
      `v${arc.volumeIndex}`,
      `第${arc.volumeIndex}卷`,
    ]);
    if (volCandidates.has(lowerPhase)) return true;
  }

  return false;
}

/**
 * 确定性编译金手指封禁期硬令：
 * 扫描 `asset_cards` 中 `type === 'golden_finger'` 的 `suppressionArcs`，当命中 `currentlyActive === true`
 * （或 `active === true`）、生效集区间 `[fromEpisodeId, toEpisodeId]` 或生效卷 `phaseRef`/`volumeIndex` 时，
 * 生成 `[金手指封禁期硬令]` 字符串列表，由 brief-compiler 注入 `ChapterBrief.doNotWrite`。
 */
export function compileGoldenFingerSuppressionConstraints(
  input: GoldenFingerSuppressionCompileInput,
): string[] {
  const { episodeId, outlinePhases, assetCards } = input;
  const episodeOutlines = normalizeEpisodeOutlinesSource(input.episodeOutlines);
  if (!Array.isArray(assetCards) || assetCards.length === 0) return [];

  const constraints: string[] = [];
  for (const rawCard of assetCards) {
    if (!rawCard || typeof rawCard !== 'object') continue;
    const card = rawCard as Record<string, unknown>;
    if (card.type !== 'golden_finger') continue;
    const rawArcs = card.suppressionArcs;
    if (!Array.isArray(rawArcs) || rawArcs.length === 0) continue;

    const cardName =
      typeof card.name === 'string' && card.name.trim().length > 0
        ? card.name.trim()
        : typeof card.id === 'string' && card.id.trim().length > 0
          ? card.id.trim()
          : '核心金手指';

    for (const rawArc of rawArcs) {
      const parsed = goldenFingerSuppressionArcSchema.safeParse(rawArc);
      if (!parsed.success) continue;
      const arc = parsed.data;
      if (!isSuppressionArcActiveForEpisode(arc, episodeId, episodeOutlines, outlinePhases)) {
        continue;
      }

      const modeLabel = SUPPRESSION_MODE_LABELS[arc.suppressionMode] ?? arc.suppressionMode;
      const forbiddenText =
        arc.forbiddenCapabilities.length > 0
          ? arc.forbiddenCapabilities.join('、')
          : `「${cardName}」核心超模能力`;
      const fallbackText = arc.protagonistFallbackMeans?.trim()
        ? arc.protagonistFallbackMeans.trim()
        : '自身基础能力、信息差与常规资源';

      constraints.push(
        `[金手指封禁期硬令] 【${arc.title} · ${cardName}】本章处于受限期（模式：${modeLabel}），严禁角色调用或变相启用以下受限能力：${forbiddenText}。本章破局仅限使用：${fallbackText}`,
      );
    }
  }

  return constraints;
}

interface PlanReviewRulePatches {
  mustHideAdditions: string[];
  doNotWriteAdditions: string[];
  constraintPatches: string[];
}

function appendDedup(target: string[], seen: Set<string>, values: unknown): void {
  if (!Array.isArray(values)) return;
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    target.push(trimmed);
  }
}

/**
 * P1-7：从 `plan_review` (`verdict === 'revise'`) 的 `hard` findings 提取结构化规则修补，
 * 使二轮重编切实更新 `mustHide`、`doNotWrite` 与 `compiled_brief_rules`，不再原地空转。
 */
function collectPlanReviewRulePatches(planReview: unknown): PlanReviewRulePatches {
  const mustHideAdditions: string[] = [];
  const doNotWriteAdditions: string[] = [];
  const constraintPatches: string[] = [];
  if (!planReview || typeof planReview !== 'object' || Array.isArray(planReview)) {
    return { mustHideAdditions, doNotWriteAdditions, constraintPatches };
  }
  const review = planReview as { verdict?: unknown; findings?: unknown };
  if (review.verdict !== 'revise' || !Array.isArray(review.findings)) {
    return { mustHideAdditions, doNotWriteAdditions, constraintPatches };
  }
  const seenHide = new Set<string>();
  const seenDoNot = new Set<string>();
  const seenPatch = new Set<string>();
  for (const raw of review.findings) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const f = raw as {
      severity?: unknown;
      dimension?: unknown;
      grounding?: unknown;
      note?: unknown;
      mustHideAdditions?: unknown;
      doNotWriteAdditions?: unknown;
      constraintPatches?: unknown;
    };
    if (f.severity !== 'hard') continue;
    const beforeCount = seenHide.size + seenDoNot.size + seenPatch.size;
    appendDedup(mustHideAdditions, seenHide, f.mustHideAdditions);
    appendDedup(doNotWriteAdditions, seenDoNot, f.doNotWriteAdditions);
    appendDedup(constraintPatches, seenPatch, f.constraintPatches);
    const afterCount = seenHide.size + seenDoNot.size + seenPatch.size;
    if (afterCount === beforeCount && typeof f.note === 'string' && f.note.trim()) {
      const dim =
        typeof f.dimension === 'string' && f.dimension.trim() ? f.dimension.trim() : 'review';
      const fallback = `[审核修订约束:${dim}] ${truncateCompactText(f.note.trim(), 160)}`;
      if (!seenPatch.has(fallback)) {
        seenPatch.add(fallback);
        constraintPatches.push(fallback);
      }
    }
  }
  return { mustHideAdditions, doNotWriteAdditions, constraintPatches };
}

function isMissingNativeChainReadContextError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg === 'read-context-chain-cancellation-unavailable' ||
    msg === 'read-context-chain-unavailable' ||
    msg === 'read-context-chain-original-unavailable'
  );
}

function resolveBriefReadContext(
  artifacts: Readonly<Record<string, unknown>>,
): NativeReadContext | undefined {
  const raw = artifacts['read_context'];
  if (raw && typeof raw === 'object') {
    if ('context' in raw && (raw as { context?: unknown }).context) {
      return (raw as { context: NativeReadContext }).context;
    }
    if ('t' in raw && 'h' in raw && 'pov' in raw) {
      return raw as NativeReadContext;
    }
  }
  try {
    return currentNativeChapterOperation()?.readToolContext()?.readContext;
  } catch (err) {
    if (isMissingNativeChainReadContextError(err)) {
      return undefined;
    }
    throw err;
  }
}

function resolveEpisodeOrdinal(
  episodeId: string | undefined,
  episodeOutlines: readonly EpisodeOutline[],
  readContext: NativeReadContext | undefined,
): number {
  if (typeof readContext?.target?.targetOrdinal === 'number') {
    return readContext.target.targetOrdinal;
  }
  if (!episodeId || episodeOutlines.length === 0) return 0;
  const sorted = [...episodeOutlines].sort((a, b) => a.index - b.index);
  const idx = sorted.findIndex((e) => e.id === episodeId);
  return idx >= 0 ? idx : 0;
}

async function invokeReadonlyToolSafe(
  toolId: string,
  params: Record<string, unknown>,
  projectPath: string,
  readContext: NativeReadContext | undefined,
  sessionId: string,
): Promise<{ output: string; metadata?: Record<string, unknown> } | undefined> {
  const tool = registry.get(toolId);
  if (!tool) return undefined;
  let opCtx:
    | ReturnType<NonNullable<ReturnType<typeof currentNativeChapterOperation>>['readToolContext']>
    | undefined;
  try {
    opCtx = currentNativeChapterOperation()?.readToolContext();
  } catch (err) {
    if (isMissingNativeChainReadContextError(err)) {
      // Fixture 或未注入 control.abort / readContext 的链跑中跳过可选预装工具查询，真实 AbortError 照常抛出。
      return undefined;
    }
    throw err;
  }
  const abort = opCtx?.abort ?? new AbortController().signal;
  abort.throwIfAborted();
  const ctx = {
    ...(opCtx ?? {
      sessionId,
      abort,
      readContext,
      nativeTurnReference: sessionId
        ? { sessionId, originalRequestId: readContext?.originalRequestId ?? sessionId }
        : undefined,
    }),
    projectPath,
  };
  try {
    const exec = () => executeChainToolCall({ tool, toolId, params, ctx });
    const op = currentNativeChapterOperation();
    const res = op?.runResearchArchivePreparedRead
      ? await op.runResearchArchivePreparedRead(toolId, params, exec)
      : await exec();
    abort.throwIfAborted();
    return res as { output: string; metadata?: Record<string, unknown> };
  } catch (err) {
    abort.throwIfAborted();
    logger.warn(
      { toolId, err: err instanceof Error ? err.message : String(err) },
      'brief-compiler: optional preload tool call skipped',
    );
    return undefined;
  }
}

function normalizeAssetCards(raw: unknown): AssetCard[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (c): c is AssetCard =>
      Boolean(c) &&
      typeof c === 'object' &&
      typeof (c as { id?: unknown }).id === 'string' &&
      typeof (c as { name?: unknown }).name === 'string',
  );
}

function containsRestrictedRatingMarker(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const rec = raw as Record<string, unknown>;
  const scope =
    typeof rec.ratingScope === 'string'
      ? rec.ratingScope
      : typeof rec.rating_scope === 'string'
        ? rec.rating_scope
        : '';
  if (scope === 'adult_only' || scope === 'r18') return true;
  if (rec.allowAdultOnly === true || rec.adultOnly === true) return true;
  return false;
}

function collectDuePromises(
  promiseRegistry: PromiseRegistry | undefined,
  episodeId: string | undefined,
  episodeOutlines: readonly EpisodeOutline[],
  targetOrdinal: number,
  readContext: NativeReadContext | undefined,
): PromiseEntry[] {
  if (!promiseRegistry || !Array.isArray(promiseRegistry.promises)) return [];
  const ordById = new Map<string, number>(
    [...episodeOutlines].sort((a, b) => a.index - b.index).map((ep, idx) => [ep.id, idx]),
  );
  const out: PromiseEntry[] = [];
  for (const p of promiseRegistry.promises) {
    if (p.status === 'abandoned' || p.status === 'fulfilled' || p.paused) continue;
    if (p.deadlineEpisodeId === episodeId) {
      out.push(p);
      continue;
    }
    if (p.deadlineEpisodeId && readContext?.h.kind !== 'unavailable') {
      const deadOrd = ordById.get(p.deadlineEpisodeId);
      if (deadOrd !== undefined && deadOrd <= targetOrdinal) {
        out.push(p);
      }
    }
  }
  return out;
}

export function collectCadenceRenewalReminders(
  promiseRegistry: PromiseRegistry | undefined,
  sceneGraph: SceneGraph | undefined,
  episodeOutlines: readonly EpisodeOutline[],
  targetOrdinal: number,
  readContext: NativeReadContext | undefined,
): string[] {
  if (targetOrdinal <= 0 || readContext?.h.kind === 'unavailable') return [];
  if (!promiseRegistry || !Array.isArray(promiseRegistry.promises)) return [];
  const sortedEpisodes = [...episodeOutlines].sort((a, b) => a.index - b.index);
  const ordByEpisodeId = new Map<string, number>(sortedEpisodes.map((ep, idx) => [ep.id, idx]));
  const ordBySceneId = new Map<string, number>();
  for (const node of sceneGraph?.nodes ?? []) {
    if (node.episodeId && ordByEpisodeId.has(node.episodeId)) {
      ordBySceneId.set(node.id, ordByEpisodeId.get(node.episodeId)!);
    }
  }
  const beats = Array.isArray(promiseRegistry.beats) ? promiseRegistry.beats : [];
  const arrangements = Array.isArray(promiseRegistry.arrangements)
    ? promiseRegistry.arrangements
    : [];
  const occurrences = Array.isArray(promiseRegistry.occurrences) ? promiseRegistry.occurrences : [];
  const reminders: string[] = [];

  for (const p of promiseRegistry.promises) {
    if (p.status === 'abandoned' || p.status === 'fulfilled' || p.paused) continue;
    const cadence = p.cadenceChapters;
    if (typeof cadence !== 'number' || !Number.isFinite(cadence) || cadence <= 0) continue;

    let latestPriorOrd: number | undefined;
    let hasBeatInCurrentChapter = false;
    let hasFutureBeat = false;
    const recordTouchOrd = (ord: number | undefined) => {
      if (ord === undefined) return;
      if (ord === targetOrdinal) {
        hasBeatInCurrentChapter = true;
      } else if (ord < targetOrdinal) {
        if (latestPriorOrd === undefined || ord > latestPriorOrd) latestPriorOrd = ord;
      } else if (ord > targetOrdinal) {
        hasFutureBeat = true;
      }
    };

    for (const b of beats) {
      if (b.promiseId !== p.id || (b as { archived?: boolean }).archived === true) continue;
      const bOrd =
        (b.episodeId ? ordByEpisodeId.get(b.episodeId) : undefined) ??
        (b.sceneRef ? ordBySceneId.get(b.sceneRef) : undefined);
      recordTouchOrd(bOrd);
    }
    for (const arr of arrangements) {
      if (arr.promiseId !== p.id) continue;
      const aOrd =
        ordByEpisodeId.get(arr.episodeId) ??
        (arr.sceneRef ? ordBySceneId.get(arr.sceneRef) : undefined);
      recordTouchOrd(aOrd);
    }
    for (const occ of occurrences) {
      if (occ.promiseId !== p.id) continue;
      recordTouchOrd(ordByEpisodeId.get(occ.episodeId));
    }

    if (hasBeatInCurrentChapter) continue;
    // 若仅有后章计划节拍而前章尚未埋设，不把第 0 章误算为锚点误报逾期。
    if (latestPriorOrd === undefined && hasFutureBeat) continue;

    const anchorTag =
      typeof p.category === 'string' && p.category.trim().length > 0
        ? p.category.trim()
        : undefined;
    const typePrefix = anchorTag ? `[${anchorTag}] ` : '';

    const rawCreatedOrd = (
      p as PromiseEntry & { createdEpisodeOrd?: unknown; createdEpisodeId?: unknown }
    ).createdEpisodeOrd;
    const rawCreatedEpId = (p as PromiseEntry & { createdEpisodeId?: unknown }).createdEpisodeId;
    const createdEpisodeOrd =
      typeof rawCreatedOrd === 'number' && Number.isFinite(rawCreatedOrd) && rawCreatedOrd >= 0
        ? rawCreatedOrd
        : typeof rawCreatedEpId === 'string'
          ? ordByEpisodeId.get(rawCreatedEpId)
          : undefined;
    const anchorOrd = latestPriorOrd ?? createdEpisodeOrd ?? targetOrdinal;
    const gap = targetOrdinal - anchorOrd;
    if (gap >= cadence) {
      reminders.push(
        `${typePrefix}${p.title}(id=${p.id}) 已连续 ${gap} 章未续草（周期=${cadence}章）`,
      );
    }
    if (reminders.length >= 5) break;
  }
  return reminders;
}

function readStoryMemoryNotesSync(
  projectPath: string,
  rawArtifact: unknown,
  targetOrdinal: number,
): string[] {
  let rawYaml = typeof rawArtifact === 'string' ? rawArtifact : '';
  if (!rawYaml && projectPath && projectPath.trim()) {
    const filePath = path.join(projectPath, 'story-memory.yaml');
    if (existsSync(filePath)) {
      try {
        rawYaml = readFileSync(filePath, 'utf-8');
      } catch {
        rawYaml = '';
      }
    }
  }
  if (!rawYaml.trim()) return [];
  try {
    const parsed = storyMemoryIndexSchema.safeParse(yaml.parse(rawYaml));
    if (!parsed.success) return [];
    const safeEntries = parsed.data.entries.filter((e) => e.chapterNumber <= targetOrdinal);
    return safeEntries
      .slice(-5)
      .map(
        (e) =>
          `第${e.chapterNumber}章：${e.title ? `${e.title}：` : ''}${truncateCompactText(e.content, 85)}`,
      );
  } catch {
    return [];
  }
}

async function collectLongAbsentReminders(
  projectPath: string,
  episodeOutlines: readonly EpisodeOutline[],
  targetOrdinal: number,
  assetCards: readonly AssetCard[],
  readContext: NativeReadContext | undefined,
  sessionId: string,
): Promise<string[]> {
  if (targetOrdinal < 3 || readContext?.t.kind === 'unknown') return [];
  const res = await invokeReadonlyToolSafe(
    'query_mentions',
    { view: 'ledger' },
    projectPath,
    readContext,
    sessionId,
  );
  const rows =
    res?.metadata?.ok === true && Array.isArray(res.metadata.rows)
      ? (res.metadata.rows as Array<Record<string, unknown>>)
      : [];
  if (rows.length === 0) return [];
  const ordByEp = new Map<string, number>(
    [...episodeOutlines].sort((a, b) => a.index - b.index).map((ep, idx) => [ep.id, idx]),
  );
  const lastSeenByCard = new Map<string, number>();
  for (const r of rows) {
    const cardId =
      typeof r.cardId === 'string'
        ? r.cardId
        : typeof r.characterId === 'string'
          ? r.characterId
          : '';
    const epId = typeof r.episodeId === 'string' ? r.episodeId : '';
    const ord = ordByEp.get(epId);
    if (!cardId || ord === undefined || ord >= targetOrdinal) continue;
    const prev = lastSeenByCard.get(cardId);
    if (prev === undefined || ord > prev) lastSeenByCard.set(cardId, ord);
  }
  const reminders: string[] = [];
  for (const [cardId, lastOrd] of lastSeenByCard) {
    const gap = targetOrdinal - lastOrd;
    if (gap < 3) continue;
    const name = assetCards.find((c) => c.id === cardId)?.name ?? cardId;
    reminders.push(`${name}(${cardId}) 已连续 ${gap} 章未显式出场`);
    if (reminders.length >= 5) break;
  }
  return reminders;
}

async function collectRecentFeedbackDeductions(
  projectPath: string,
  episodeOutlines: readonly EpisodeOutline[],
  targetOrdinal: number,
  readContext: NativeReadContext | undefined,
  sessionId: string,
): Promise<string[]> {
  if (targetOrdinal <= 0 || !registry.get('feedback_ledger_read')) return [];
  const sorted = [...episodeOutlines].sort((a, b) => a.index - b.index);
  const priorEpisodes = sorted.slice(Math.max(0, targetOrdinal - 3), targetOrdinal);
  const deductions: string[] = [];
  const seen = new Set<string>();
  for (const ep of priorEpisodes) {
    const res = await invokeReadonlyToolSafe(
      'feedback_ledger_read',
      { episodeId: ep.id },
      projectPath,
      readContext,
      sessionId,
    );
    const entries =
      res?.metadata?.ok === true && Array.isArray(res.metadata.entries)
        ? (res.metadata.entries as Array<{ artifactKey?: unknown; payload?: unknown }>)
        : [];
    for (const entry of entries) {
      const payload = entry?.payload as
        | { findings?: unknown; issues?: unknown; summary?: unknown }
        | undefined;
      if (!payload || typeof payload !== 'object') continue;
      const items = Array.isArray(payload.findings)
        ? payload.findings
        : Array.isArray(payload.issues)
          ? payload.issues
          : [];
      for (const raw of items) {
        if (!raw || typeof raw !== 'object') continue;
        const f = raw as {
          severity?: unknown;
          dimension?: unknown;
          note?: unknown;
          message?: unknown;
        };
        const sev = typeof f.severity === 'string' ? f.severity.toLowerCase() : '';
        if (sev !== 'block' && sev !== 'hard' && sev !== 'warn' && sev !== 'warning') continue;
        const msg =
          typeof f.note === 'string' ? f.note : typeof f.message === 'string' ? f.message : '';
        if (!msg.trim()) continue;
        const dim =
          typeof f.dimension === 'string' && f.dimension.trim() ? `${f.dimension.trim()}: ` : '';
        const text = `[${ep.id}] ${dim}${truncateCompactText(msg.trim(), 70)}`;
        if (!seen.has(text)) {
          seen.add(text);
          deductions.push(text);
          if (deductions.length >= 6) return deductions;
        }
      }
    }
  }
  return deductions;
}

async function collectCanonAndTermsPreload(
  projectPath: string,
  allowAdult: boolean,
  readContext: NativeReadContext | undefined,
  sessionId: string,
  chapterQueryHints?: readonly string[],
): Promise<string | undefined> {
  if (readContext?.h.kind === 'unavailable') return undefined;
  const lines: string[] = [];

  if (registry.get('craft_terms_read')) {
    const res = await invokeReadonlyToolSafe(
      'craft_terms_read',
      { limit: 10 },
      projectPath,
      readContext,
      sessionId,
    );
    const meta = res?.metadata;
    if (
      meta?.ok === true &&
      !(meta.allowAdult === true && !allowAdult) &&
      Array.isArray(meta.terms)
    ) {
      const safeTerms = (meta.terms as Array<Record<string, unknown>>)
        .filter((t) => allowAdult || !containsRestrictedRatingMarker(t))
        .slice(0, 8)
        .map((t) => {
          const name =
            typeof t.name === 'string' ? t.name : typeof t.term === 'string' ? t.term : '';
          const def =
            typeof t.definition === 'string'
              ? t.definition
              : typeof t.summary === 'string'
                ? t.summary
                : '';
          return name ? `${name}${def ? `(${truncateCompactText(def, 120)})` : ''}` : '';
        })
        .filter(Boolean);
      if (safeTerms.length > 0) {
        lines.push(`- 核准技法术语：${safeTerms.join('；')}`);
      }
    }
  }

  if (registry.get('decon_canon_read')) {
    const res = await invokeReadonlyToolSafe(
      'decon_canon_read',
      { limit: 10, includeContent: true },
      projectPath,
      readContext,
      sessionId,
    );
    const meta = res?.metadata;
    if (meta?.ok === true && !(meta.allowAdult === true && !allowAdult)) {
      const canonEntries = Array.isArray(meta.canonEntries)
        ? (meta.canonEntries as Array<Record<string, unknown>>).filter(
            (e) => allowAdult || !containsRestrictedRatingMarker(e),
          )
        : [];
      const reports = Array.isArray(meta.reports)
        ? (meta.reports as Array<Record<string, unknown>>).filter(
            (r) => allowAdult || !containsRestrictedRatingMarker(r),
          )
        : [];
      if (canonEntries.length > 0) {
        const formatted = canonEntries
          .slice(0, 8)
          .map((e) => {
            const name = typeof e.name === 'string' ? e.name : '';
            const payload = e.payload as { description?: unknown } | undefined;
            const desc = typeof payload?.description === 'string' ? payload.description : '';
            return name
              ? `[${String(e.domain ?? 'canon')}] ${name}${desc ? `：${truncateCompactText(desc, 260)}` : ''}`
              : '';
          })
          .filter(Boolean);
        if (formatted.length > 0) lines.push(`- 拆解正史条目：${formatted.join('；')}`);
      }
      if (reports.length > 0) {
        const formatted = reports
          .slice(0, 5)
          .map((r) => {
            const kind = typeof r.kind === 'string' ? r.kind : 'report';
            const summary =
              typeof r.summary === 'string'
                ? r.summary
                : typeof r.contentMd === 'string'
                  ? r.contentMd
                  : '';
            return summary ? `[${kind}] ${truncateCompactText(summary, 320)}` : '';
          })
          .filter(Boolean);
        if (formatted.length > 0) lines.push(`- 拆解报告摘要：${formatted.join('；')}`);
      }
    }
  }

  const keywordQuery = (chapterQueryHints ?? [])
    .map((h) => h.trim())
    .filter((h) => h.length >= 2)
    .slice(0, 6)
    .join(' ');
  if (keywordQuery) {
    try {
      const op = currentNativeChapterOperation();
      const opScope = op?.projectPath === projectPath ? op.readToolContext() : undefined;
      const matRes = await executeRemoteTool(
        'material_library_read',
        { action: 'search_supplement', query: keywordQuery, limit: 8 },
        {
          sessionId,
          projectPath,
          abort: opScope?.abort ?? new AbortController().signal,
          ...(readContext ? { readContext } : {}),
          ...(opScope?.nativeTurnReference
            ? { nativeTurnReference: opScope.nativeTurnReference }
            : {}),
        },
      );
      if (matRes?.metadata?.ok === true && matRes.output?.trim()) {
        lines.push(
          `- 本章相关项目材料 / research / 考据缓存池证据：\n${truncateCompactText(matRes.output.trim(), 2400)}`,
        );
      }
    } catch {
      // Best-effort preload: isolated tests or unavailable shell executor degrade gracefully.
    }
  }

  if (lines.length === 0) return undefined;
  return truncateCompactText(
    `【正史拆解、考据材料与核准技法术语】\n${lines.join('\n')}`,
    Math.max(PRELOAD_BLOCK_CHAR_QUOTAS.canonAndTerms, 4800),
  );
}

interface L1PreloadAggregate {
  preloadedSections?: ChapterBriefPreloadedSections;
  hasActiveAtlas: boolean;
  atlasRouteAlerts: string[];
  spatialTacticalPacket?: MicroSpatialTacticalPacket;
  atlasFogBoundaries?: string[];
  duePromises: PromiseEntry[];
  chapterScenes: SceneNode[];
  taboos: string[];
  userConstraints: string[];
  staleFields: string[];
  customSystemTables?: AtlasCustomTableInput[];
  customTableSnapshots?: CustomTableEvalSnapshotMap;
}

function resolveNovelChaptersSource(
  runArtifacts: Record<string, unknown>,
  projectPath: string,
): ResolvableChapter[] {
  const direct = runArtifacts['novel_chapters'];
  if (Array.isArray(direct)) {
    return direct.filter(
      (c): c is ResolvableChapter =>
        Boolean(c) && typeof c === 'object' && typeof (c as { id?: unknown }).id === 'string',
    );
  }
  const basis = runArtifacts['native_chapter_source_basis'] as
    | { project?: { novel?: { chapters?: unknown } } }
    | undefined;
  const basisChapters = basis?.project?.novel?.chapters;
  if (Array.isArray(basisChapters)) {
    return basisChapters.filter(
      (c): c is ResolvableChapter =>
        Boolean(c) && typeof c === 'object' && typeof (c as { id?: unknown }).id === 'string',
    );
  }
  return loadDualTrackChapterRecordsSync(
    projectPath,
    runArtifacts,
  ) as unknown as ResolvableChapter[];
}

function resolveMountedEpisodeIds(params: {
  episodeId?: string;
  explicitEpisodeIds?: readonly string[];
  chapterId?: string;
  episodeOutlines: readonly EpisodeOutline[];
  novelChapters: readonly ResolvableChapter[];
  sceneSpanBindings?: readonly ChapterSceneSpanBinding[];
}): { mountedEpisodeIds: string[]; resolvedBindings?: readonly ChapterSceneSpanBinding[] } {
  const {
    episodeId,
    explicitEpisodeIds,
    chapterId,
    episodeOutlines,
    novelChapters,
    sceneSpanBindings,
  } = params;
  const collected = new Set<string>();
  for (const id of explicitEpisodeIds ?? []) {
    if (id.trim()) collected.add(id.trim());
  }

  let matchedChapter: ResolvableChapter | undefined;
  if (chapterId) {
    matchedChapter = novelChapters.find((c) => c.id === chapterId);
  }
  if (!matchedChapter && episodeId) {
    const resolvedChIds = resolveChapterIdsForEpisode(episodeOutlines, novelChapters, episodeId);
    if (resolvedChIds.length === 1) {
      matchedChapter = novelChapters.find((c) => c.id === resolvedChIds[0]);
    }
  }

  if (
    matchedChapter &&
    Array.isArray(matchedChapter.episodeRefs) &&
    matchedChapter.episodeRefs.length > 0
  ) {
    const resolved = resolveEpisodesForChapter(episodeOutlines, matchedChapter);
    if (resolved.length > 0) {
      for (const ep of resolved) collected.add(ep.id);
    } else {
      for (const ref of matchedChapter.episodeRefs) {
        if (typeof ref === 'string' && ref.trim()) collected.add(ref.trim());
      }
    }
  }

  if (episodeId && episodeId.trim()) {
    collected.add(episodeId.trim());
  }

  const orderById = new Map(
    [...episodeOutlines].sort((a, b) => a.index - b.index).map((ep, i) => [ep.id, i]),
  );
  const mountedEpisodeIds = [...collected].sort(
    (a, b) =>
      (orderById.get(a) ?? Number.MAX_SAFE_INTEGER) - (orderById.get(b) ?? Number.MAX_SAFE_INTEGER),
  );
  const resolvedBindings = sceneSpanBindings ?? matchedChapter?.sceneSpanBindings;
  return { mountedEpisodeIds, resolvedBindings };
}

function buildBoundedAuthorActiveSettingsText(params: {
  assetCards: readonly AssetCard[];
  cardIds: readonly string[];
  targetOrdinal: number;
  orderedEpisodeIds: readonly string[];
  allowAdult: boolean;
  cardSchema?: CardSchemaSpec;
  customTableSnapshots?: CustomTableEvalSnapshotMap;
}): string | undefined {
  if (params.assetCards.length === 0) return undefined;
  const items = compileSettingPrefix(
    { asset_cards: [...params.assetCards] },
    {
      pov: 'author',
      targetOrdinal: params.targetOrdinal,
      orderedEpisodeIds: params.orderedEpisodeIds,
      activeCardIds: params.cardIds,
      allowAdult: params.allowAdult,
      cardSchema: params.cardSchema,
      customTableSnapshots: params.customTableSnapshots,
    },
  );
  const cardBlocks = items
    .filter((item) => !item.label.includes('目录'))
    .slice(0, 6)
    .map(
      (item) =>
        `  * ${item.label}：${truncateCompactText(item.content.replace(/\n+/g, '；'), 360)}`,
    );
  return cardBlocks.length > 0 ? truncateCompactText(cardBlocks.join('\n'), 1200) : undefined;
}

/** 从已通过 POV 与双轨过滤的角色卡提炼魂骨/白描字段（三项全空零输出，封顶 340 字/4 角色）。 */
export function compileCharacterCraftAnchorsBlock(params: {
  assetCards: readonly AssetCard[];
  presentCardIds?: ReadonlySet<string>;
  onStageNames?: readonly string[];
  maxChars?: number;
}): string | undefined {
  const { assetCards, presentCardIds, onStageNames, maxChars = 340 } = params;
  if (assetCards.length === 0 || maxChars <= 24) return undefined;

  const hasPresentIds = Boolean(presentCardIds && presentCardIds.size > 0);
  const onStageNameSet = new Set(
    (onStageNames ?? []).map((n) => n.trim()).filter((n) => n.length > 0),
  );
  const hasStageFilter = hasPresentIds || onStageNameSet.size > 0;

  const tierScore = (card: AssetCard): number => {
    if (card.type !== 'character') return 9;
    if (card.characterTier === 'S') return 0;
    if (card.characterTier === 'A') return 1;
    if (card.tier === 'core') return 2;
    if (card.characterTier === 'B') return 3;
    return 4;
  };

  const candidates: Array<{ card: Extract<AssetCard, { type: 'character' }>; parts: string[] }> =
    [];
  for (const card of assetCards) {
    if (card.type !== 'character') continue;
    if (hasStageFilter) {
      const matchedById = hasPresentIds && presentCardIds!.has(card.id);
      const matchedByName = onStageNameSet.size > 0 && onStageNameSet.has(card.name.trim());
      if (!matchedById && !matchedByName) continue;
    }

    const parts: string[] = [];
    const socialMask = card.personality?.socialMask?.trim();
    if (socialMask) {
      parts.push(`假面:${truncateCompactText(socialMask, 48)}`);
    }
    const ironicProp = card.appearance?.ironicProp?.trim();
    if (ironicProp) {
      parts.push(`私物:${truncateCompactText(ironicProp, 42)}`);
    }
    const idle = card.appearance?.idleActions;
    if (idle) {
      const idleParts: string[] = [];
      const relaxed = idle.relaxed?.trim();
      const tenseOrLying = idle.tenseOrLying?.trim();
      const combatResolve = idle.combatResolve?.trim();
      if (relaxed) idleParts.push(`松弛:${truncateCompactText(relaxed, 34)}`);
      if (tenseOrLying) idleParts.push(`防御:${truncateCompactText(tenseOrLying, 34)}`);
      if (combatResolve) idleParts.push(`决断:${truncateCompactText(combatResolve, 34)}`);
      if (idleParts.length > 0) {
        parts.push(`待机[${idleParts.join('/')}]`);
      }
    }
    if (parts.length > 0) {
      candidates.push({ card, parts });
    }
  }

  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => tierScore(a.card) - tierScore(b.card));

  const lines: string[] = ['【人物假面/私物/待机微动作】'];
  for (const item of candidates.slice(0, 4)) {
    lines.push(`- ${item.card.name}：${item.parts.join('｜')}`);
  }
  return truncateCompactText(lines.join('\n'), maxChars);
}

async function collectPriorSpanSynopses(params: {
  chapterScenes: readonly SceneNode[];
  sortedEpisodes: readonly EpisodeOutline[];
  activeEpisodeIds: ReadonlySet<string>;
  targetOrdinal: number;
  novelChapters: readonly ResolvableChapter[];
  runArtifacts: Record<string, unknown>;
  readContext: NativeReadContext | undefined;
  projectPath: string;
  sessionId: string;
}): Promise<PriorSpanSynopsisAnchor[]> {
  const {
    chapterScenes,
    sortedEpisodes,
    activeEpisodeIds,
    targetOrdinal,
    novelChapters,
    runArtifacts,
    readContext,
    projectPath,
    sessionId,
  } = params;
  const epIndexById = new Map(sortedEpisodes.map((ep, idx) => [ep.id, idx]));
  const priorEpisodeToScene = new Map<string, { sceneId: string; sceneTitle?: string }>();

  for (const sc of chapterScenes) {
    const spans = sc.presentationSpans;
    if (!Array.isArray(spans) || spans.length <= 1) continue;
    for (const sp of spans) {
      if (activeEpisodeIds.has(sp.episodeId)) continue;
      const ord = epIndexById.get(sp.episodeId);
      if (ord === undefined || ord >= targetOrdinal) continue;
      if (!priorEpisodeToScene.has(sp.episodeId)) {
        priorEpisodeToScene.set(sp.episodeId, { sceneId: sc.id, sceneTitle: sc.title });
      }
    }
  }
  if (priorEpisodeToScene.size === 0) return [];

  const summaryByEpisode = new Map<
    string,
    { synopsis: string; chapterId?: string; chapterTitle?: string }
  >();
  const rawSummaries = runArtifacts['chapter_summaries'];
  if (Array.isArray(rawSummaries)) {
    for (const row of rawSummaries) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      const epId = typeof r.episodeId === 'string' ? r.episodeId : undefined;
      const syn =
        typeof r.synopsis === 'string' && r.synopsis.trim()
          ? r.synopsis.trim()
          : typeof r.summary === 'string' && r.summary.trim()
            ? r.summary.trim()
            : '';
      if (epId && syn) {
        summaryByEpisode.set(epId, {
          synopsis: syn,
          ...(typeof r.chapterId === 'string' ? { chapterId: r.chapterId } : {}),
          ...(typeof r.title === 'string' ? { chapterTitle: r.title } : {}),
        });
      }
    }
  } else if (rawSummaries && typeof rawSummaries === 'object') {
    for (const [epId, val] of Object.entries(rawSummaries as Record<string, unknown>)) {
      if (typeof val === 'string' && val.trim()) {
        summaryByEpisode.set(epId, { synopsis: val.trim() });
      }
    }
  }

  for (const priorEpId of priorEpisodeToScene.keys()) {
    if (summaryByEpisode.has(priorEpId)) continue;
    const chIds = resolveChapterIdsForEpisode(sortedEpisodes, novelChapters, priorEpId);
    for (const chId of chIds) {
      const ch = novelChapters.find((c) => c.id === chId) as
        | (ResolvableChapter & {
            title?: string;
            summary?: string;
            sanitized_fact_summary?: string;
          })
        | undefined;
      const syn = ch?.sanitized_fact_summary?.trim() || ch?.summary?.trim();
      if (syn) {
        summaryByEpisode.set(priorEpId, {
          synopsis: syn,
          chapterId: ch?.id,
          ...(typeof ch?.title === 'string' ? { chapterTitle: ch.title } : {}),
        });
        break;
      }
    }
  }

  const missingPriorIds = [...priorEpisodeToScene.keys()].filter((id) => !summaryByEpisode.has(id));
  if (
    missingPriorIds.length > 0 &&
    readContext?.h.kind !== 'unavailable' &&
    readContext?.pov.kind !== 'character' &&
    registry.get('query_chapter_summary')
  ) {
    const toolRes = await invokeReadonlyToolSafe(
      'query_chapter_summary',
      { episodeIds: missingPriorIds.slice(0, 12) },
      projectPath,
      readContext,
      sessionId,
    );
    const metaSummaries = toolRes?.metadata?.summaries;
    if (Array.isArray(metaSummaries)) {
      for (const row of metaSummaries) {
        if (!row || typeof row !== 'object') continue;
        const r = row as Record<string, unknown>;
        const epId = typeof r.episodeId === 'string' ? r.episodeId : undefined;
        const syn =
          typeof r.synopsis === 'string' && r.synopsis.trim()
            ? r.synopsis.trim()
            : typeof r.summary === 'string' && r.summary.trim()
              ? r.summary.trim()
              : '';
        if (epId && syn && priorEpisodeToScene.has(epId)) {
          summaryByEpisode.set(epId, {
            synopsis: syn,
            ...(typeof r.chapterId === 'string' ? { chapterId: r.chapterId } : {}),
            ...(typeof r.title === 'string' ? { chapterTitle: r.title } : {}),
          });
        }
      }
    }
  }

  const anchors: PriorSpanSynopsisAnchor[] = [];
  for (const [priorEpId, sceneRef] of priorEpisodeToScene.entries()) {
    const resolved = summaryByEpisode.get(priorEpId);
    const epFallback = sortedEpisodes.find((e) => e.id === priorEpId);
    const synopsis = resolved?.synopsis || epFallback?.summary?.trim();
    if (!synopsis) continue;
    anchors.push({
      sceneId: sceneRef.sceneId,
      ...(sceneRef.sceneTitle ? { sceneTitle: sceneRef.sceneTitle } : {}),
      episodeId: priorEpId,
      ...(resolved?.chapterId ? { chapterId: resolved.chapterId } : {}),
      ...(resolved?.chapterTitle
        ? { chapterTitle: resolved.chapterTitle }
        : epFallback?.title
          ? { chapterTitle: epFallback.title }
          : {}),
      synopsis,
    });
  }
  return anchors;
}

async function collectL1PreloadedSections(params: {
  run: NodeRunInput['run'];
  episodeId: string | undefined;
  mountedEpisodeIds?: readonly string[];
  sceneSpanBindings?: readonly ChapterSceneSpanBinding[];
  outlinePhases?: readonly EpisodeAnchorPhaseInfo[];
  storyUnits?: readonly StoryUnitAnchorInfo[];
  novelChapters?: readonly ResolvableChapter[];
  sceneGraph: SceneGraph | undefined;
  episodeOutlines: readonly EpisodeOutline[];
  assetCards: readonly AssetCard[];
  promiseRegistry: PromiseRegistry | undefined;
  readContext: NativeReadContext | undefined;
  targetOrdinal: number;
  isColdStartFirstChapter: boolean;
  allowAdult: boolean;
  cardSchema?: CardSchemaSpec;
}): Promise<L1PreloadAggregate> {
  const {
    run,
    episodeId,
    mountedEpisodeIds: inputMountedIds,
    sceneSpanBindings,
    outlinePhases,
    storyUnits,
    novelChapters = [],
    sceneGraph,
    episodeOutlines,
    assetCards,
    promiseRegistry,
    readContext,
    targetOrdinal,
    isColdStartFirstChapter,
    allowAdult,
    cardSchema,
  } = params;
  const sortedEpisodes = [...episodeOutlines].sort((a, b) => a.index - b.index);
  const mountedEpisodeIds =
    inputMountedIds && inputMountedIds.length > 0
      ? [...inputMountedIds]
      : episodeId
        ? [episodeId]
        : [];
  const mountedEpisodeSet = new Set(mountedEpisodeIds);
  const mountedEpisodes = sortedEpisodes.filter((ep) => mountedEpisodeSet.has(ep.id));
  if (mountedEpisodes.length === 0 && episodeId) {
    const fallback = episodeOutlines.find((ep) => ep.id === episodeId);
    if (fallback) mountedEpisodes.push(fallback);
  }
  const boundSceneIds = new Set((sceneSpanBindings ?? []).map((b) => b.sceneId));
  const chapterScenes =
    sceneGraph && (mountedEpisodeIds.length > 0 || boundSceneIds.size > 0)
      ? sceneGraph.nodes.filter((s) =>
          sceneMatchesAnyEpisodeOrBinding(
            s,
            mountedEpisodeIds,
            { episodes: sortedEpisodes },
            boundSceneIds,
          ),
        )
      : [];
  const sessionId = readContext?.sessionId ?? '';

  const creativeBriefRaw = run.artifacts['creative_brief'] as Partial<CreativeBrief> | undefined;
  const creativePreferencesRaw = run.artifacts['creative_preferences'] as
    | Partial<CreativePreferences>
    | undefined;
  const outlineMirrorRaw = run.artifacts['outline_mirror'] as
    | StaticOverviewAnchorsInput['outlineMirror']
    | undefined;
  const taboos = Array.isArray(creativeBriefRaw?.taboos)
    ? creativeBriefRaw.taboos.map((t) => String(t).trim()).filter(Boolean)
    : [];
  const userConstraints = Array.isArray(creativeBriefRaw?.userConstraints)
    ? creativeBriefRaw.userConstraints.map((u) => String(u).trim()).filter(Boolean)
    : [];
  const staleFields = Array.isArray(run.artifacts['preflight_stale_fields'])
    ? (run.artifacts['preflight_stale_fields'] as string[])
    : [];

  const dualTrackChapters = loadDualTrackChapterRecordsSync(run.projectPath, run.artifacts);
  const targetChapterId = resolveTargetChapterIdFromRun(run, episodeId, dualTrackChapters);
  const pinnedCardIds = extractPinnedCardIdsSync(
    run.projectPath,
    run.artifacts,
    targetChapterId,
    episodeId,
  );
  const pinnedPromiseIds = extractPinnedPromiseIdsSync(
    run.projectPath,
    run.artifacts,
    targetChapterId,
    episodeId,
  );
  const cardIds = Array.from(
    new Set([
      ...chapterScenes.flatMap((s) => [...(s.assetRefs ?? []), ...(s.location_refs ?? [])]),
      ...pinnedCardIds,
      ...(readContext?.pov.kind === 'character' ? [readContext.pov.subjectId] : []),
    ]),
  );

  // Extract custom world tables upfront so Atlas, SettingPrefix, and WorldSim share one dual-track filtered source
  let customSystemTables: AtlasCustomTableInput[] | undefined;
  let atlasCustomTables: AtlasCustomTableInput[] | undefined;
  let customTableSnapshots: CustomTableEvalSnapshotMap | undefined;
  const ingestRawTables = (rawList: unknown[]) => {
    const adultIds = allowAdult
      ? undefined
      : new Set(assetCards.filter((c) => isAdultOnlyAssetCard(c, cardSchema)).map((c) => c.id));
    const isAdultTbl = (t: Record<string, unknown>) => {
      if (isAdultOnlyAssetCard(t, cardSchema) || isAdultOnlyAssetCard(t?.def, cardSchema))
        return true;
      const oid =
        typeof (t?.def as { ownerSubjectId?: unknown } | undefined)?.ownerSubjectId === 'string'
          ? (t.def as { ownerSubjectId: string }).ownerSubjectId
          : typeof t?.ownerSubjectId === 'string'
            ? t.ownerSubjectId
            : '';
      if (!oid || !adultIds?.size) return false;
      const c = oid.indexOf(':');
      return adultIds.has(oid) || (c > 0 && adultIds.has(oid.slice(c + 1)));
    };
    const mapped = (rawList as Array<Record<string, unknown>>)
      .filter((t) => allowAdult || !isAdultTbl(t))
      .map((t): AtlasCustomTableInput => {
        const defName = (t.def as { name?: unknown } | undefined)?.name;
        const rawHud =
          typeof t.hud === 'string' && t.hud.trim()
            ? t.hud.trim()
            : typeof t.renderedCompact === 'string'
              ? t.renderedCompact
              : undefined;
        return {
          tableId: typeof t.tableId === 'string' ? t.tableId : undefined,
          name:
            typeof t.name === 'string' ? t.name : typeof defName === 'string' ? defName : undefined,
          hud: rawHud,
          ...(t.def && typeof t.def === 'object' ? { def: t.def as CustomWorldTableDef } : {}),
          ...(Array.isArray(t.rows) ? { rows: t.rows as CustomTableRow[] } : {}),
        };
      });
    atlasCustomTables = mapped.filter((t) => Boolean(t.def && Array.isArray(t.rows)));
    const withHud = mapped.filter((t) => Boolean(t.hud));
    if (withHud.length > 0) customSystemTables = withHud;
    customTableSnapshots = buildCustomTableEvalSnapshot(mapped);
  };
  if (Array.isArray(run.artifacts['custom_world_tables'])) {
    ingestRawTables(run.artifacts['custom_world_tables']);
  } else if (readContext?.t.kind !== 'unknown' && registry.get('query_world_tables')) {
    const tableRes = await invokeReadonlyToolSafe(
      'query_world_tables',
      { renderMode: 'compact', includeRadar: false },
      run.projectPath,
      readContext,
      sessionId,
    );
    if (tableRes?.metadata?.ok === true && Array.isArray(tableRes.metadata.tables)) {
      ingestRawTables(tableRes.metadata.tables);
    }
  }

  const episodeFreeformOverride = mountedEpisodes.some(
    (ep) =>
      ep.freeform_override === true ||
      ep.spatialTransition?.mode === 'freeform_override' ||
      Boolean(ep.spatialTransition?.freeformOverride),
  );
  const episodeOverrideReason = mountedEpisodes
    .map((ep) => ep.spatialTransition?.freeformOverride?.reason ?? ep.intentional_variance_reason)
    .find((r): r is string => typeof r === 'string' && r.trim().length > 0);

  const atlasResult = loadSafeAtlasPreloadSync({
    projectPath: run.projectPath,
    readContext,
    chapterScenes,
    assetCards,
    cardIds,
    atlasToolPayload: run.artifacts['atlas_context'],
    sceneGraph,
    episodeId,
    episodeOutlines: sortedEpisodes,
    targetOrdinal,
    worldStateSnapshot: run.artifacts['world_state_snapshot'],
    relationshipGraph: run.artifacts['relationship_graph'] as RelationshipGraph | undefined,
    customSystemTables: atlasCustomTables?.length ? atlasCustomTables : undefined,
    beliefFields: Array.isArray(run.artifacts['atlas_belief_fields'])
      ? (run.artifacts['atlas_belief_fields'] as AtlasBeliefField[])
      : undefined,
    episodeFreeformOverride: episodeFreeformOverride || undefined,
    episodeOverrideReason,
    maxPacketChars: MICRO_SPATIAL_TACTICAL_PACKET_DEFAULT_MAX_CHARS,
  });

  // 2. P1-2 TimeHorizon
  const timeHorizonPermitted =
    readContext?.h.kind !== 'unavailable' && readContext?.pov.kind !== 'character';
  const hasSceneGraphReadTool = Boolean(registry.get('scene_graph_read'));
  let timeHorizonOutput: string | undefined;
  if (timeHorizonPermitted && hasSceneGraphReadTool) {
    const sgRes = await invokeReadonlyToolSafe(
      'scene_graph_read',
      { chapterTimeHorizon: true },
      run.projectPath,
      readContext,
      sessionId,
    );
    if (sgRes?.metadata?.ok !== false) timeHorizonOutput = sgRes?.output;
  }
  const timeHorizonSection = buildTimeHorizonPreloadSection({
    toolOutput: timeHorizonOutput,
    sceneGraph,
    chapterScenes,
    episodeId,
    readContext,
    horizonPermitted: timeHorizonPermitted,
    allowRawFallback: !hasSceneGraphReadTool,
  });

  const priorSpanSynopses = await collectPriorSpanSynopses({
    chapterScenes,
    sortedEpisodes,
    activeEpisodeIds: mountedEpisodeSet,
    targetOrdinal,
    novelChapters,
    runArtifacts: run.artifacts,
    readContext,
    projectPath: run.projectPath,
    sessionId,
  });
  const orderedEpisodeIds = sortedEpisodes.map((e) => e.id);
  const authorActiveSettingsText =
    readContext?.pov.kind === 'author'
      ? buildBoundedAuthorActiveSettingsText({
          assetCards,
          cardIds,
          targetOrdinal,
          orderedEpisodeIds,
          allowAdult,
          ...(cardSchema ? { cardSchema } : {}),
          ...(customTableSnapshots ? { customTableSnapshots } : {}),
        })
      : undefined;
  const rawArcLedger = (run.artifacts['arc_registry'] ?? run.artifacts['arc_ledger']) as
    | { beats?: ReadonlyArray<{ episodeIndex?: number; [k: string]: unknown }> }
    | undefined;
  const scopedArcLedger =
    rawArcLedger && Array.isArray(rawArcLedger.beats)
      ? readContext?.pov.kind === 'author'
        ? {
            ...rawArcLedger,
            beats: rawArcLedger.beats.filter(
              (b) => typeof b?.episodeIndex !== 'number' || b.episodeIndex <= targetOrdinal,
            ),
          }
        : rawArcLedger
      : undefined;
  const episodeAnchorsSection = buildEpisodeAnchorsSection({
    episode: mountedEpisodes.length === 1 ? mountedEpisodes[0] : undefined,
    episodes: mountedEpisodes.length ? mountedEpisodes : undefined,
    allEpisodes: sortedEpisodes.length ? sortedEpisodes : undefined,
    outlinePhases: outlinePhases?.length ? outlinePhases : undefined,
    storyUnits: storyUnits?.length ? storyUnits : undefined,
    sceneGraph,
    chapterScenes: chapterScenes.length ? chapterScenes : undefined,
    priorSpanSynopses: priorSpanSynopses.length ? priorSpanSynopses : undefined,
    creativePreferences: creativePreferencesRaw,
    creativeBrief: creativeBriefRaw,
    outlineMirror: outlineMirrorRaw,
    targetOrdinal,
    totalEpisodes: episodeOutlines.length,
    pinnedCardIds,
    assetCards,
    authorActiveSettingsText,
    arcLedger: scopedArcLedger,
  });

  const parsedEmotion = emotionCurveSchema.safeParse(run.artifacts['emotion_curve']);
  let pacingCurve: PacingCurve | undefined;
  const parsedPacing = pacingCurveSchema.safeParse(run.artifacts['pacing_curve']);
  if (parsedPacing.success) {
    pacingCurve = parsedPacing.data;
  } else if (registry.get('pacing_curve_read')) {
    const pRes = await invokeReadonlyToolSafe(
      'pacing_curve_read',
      {},
      run.projectPath,
      readContext,
      sessionId,
    );
    const pCheck = pacingCurveSchema.safeParse(pRes?.metadata?.curve);
    if (pCheck.success) pacingCurve = pCheck.data;
  }
  let growthCurves: GrowthCurve[] | undefined = readGrowthCurves(run.artifacts['growth_curve']);
  if ((!growthCurves || growthCurves.length === 0) && registry.get('growth_curve_read')) {
    const gRes = await invokeReadonlyToolSafe(
      'growth_curve_read',
      {},
      run.projectPath,
      readContext,
      sessionId,
    );
    const fromTool = readGrowthCurves(gRes?.metadata?.curves);
    if (fromTool && fromTool.length > 0) growthCurves = fromTool;
  }
  const curvesSection = buildCurvesPreloadSection({
    episodeId,
    ...(mountedEpisodeIds.length > 0 ? { episodeIds: mountedEpisodeIds } : {}),
    chapterScenes,
    emotionCurve: parsedEmotion.success ? parsedEmotion.data : undefined,
    pacingCurve,
    growthCurves,
    readContext,
    episodes: episodeOutlines,
    sceneGraph,
    assetCards,
  });

  const currentEpisodeForHints = episodeOutlines.find((ep) => ep.id === episodeId);
  const chapterQueryHints: string[] = [
    ...(currentEpisodeForHints?.title ? [currentEpisodeForHints.title] : []),
    ...chapterScenes.flatMap((sc) =>
      [sc.title, ...(Array.isArray(sc.location_refs) ? sc.location_refs : [])].filter(
        (v): v is string => typeof v === 'string' && v.trim().length >= 2,
      ),
    ),
  ];
  const canonAndTermsSection = await collectCanonAndTermsPreload(
    run.projectPath,
    allowAdult,
    readContext,
    sessionId,
    chapterQueryHints,
  );

  const rawDuePromises = collectDuePromises(
    promiseRegistry,
    episodeId,
    episodeOutlines,
    targetOrdinal,
    readContext,
  );
  const duePromises: PromiseEntry[] = [...rawDuePromises];
  if (pinnedPromiseIds.length > 0 && promiseRegistry && Array.isArray(promiseRegistry.promises)) {
    const seenPromiseIds = new Set(duePromises.map((p) => p.id));
    for (const pinnedId of pinnedPromiseIds) {
      if (seenPromiseIds.has(pinnedId)) continue;
      const entry = promiseRegistry.promises.find(
        (p) => p.id === pinnedId && p.status !== 'abandoned',
      );
      if (entry) {
        duePromises.push(entry);
        seenPromiseIds.add(pinnedId);
      }
    }
  }
  const cadenceRenewalReminders = isColdStartFirstChapter
    ? []
    : collectCadenceRenewalReminders(
        promiseRegistry,
        sceneGraph,
        episodeOutlines,
        targetOrdinal,
        readContext,
      );
  const longAbsentReminders = isColdStartFirstChapter
    ? []
    : await collectLongAbsentReminders(
        run.projectPath,
        episodeOutlines,
        targetOrdinal,
        assetCards,
        readContext,
        sessionId,
      );
  const feedbackDeductions = isColdStartFirstChapter
    ? []
    : await collectRecentFeedbackDeductions(
        run.projectPath,
        episodeOutlines,
        targetOrdinal,
        readContext,
        sessionId,
      );
  const storyMemoryNotes =
    isColdStartFirstChapter || readContext?.t.kind === 'unknown'
      ? []
      : readStoryMemoryNotesSync(run.projectPath, run.artifacts['story_memory_raw'], targetOrdinal);

  const feedbackAndMemorySection = buildFeedbackAndMemoryPreloadSection({
    duePromises,
    cadenceRenewalReminders,
    longAbsentReminders,
    feedbackDeductions,
    storyMemoryNotes,
  });

  const sections: ChapterBriefPreloadedSections = {
    ...(atlasResult.summaryText ? { atlas: atlasResult.summaryText } : {}),
    ...(timeHorizonSection ? { timeHorizon: timeHorizonSection } : {}),
    ...(episodeAnchorsSection ? { episodeAnchors: episodeAnchorsSection } : {}),
    ...(curvesSection ? { curves: curvesSection } : {}),
    ...(canonAndTermsSection ? { canonAndTerms: canonAndTermsSection } : {}),
    ...(feedbackAndMemorySection ? { feedbackAndMemory: feedbackAndMemorySection } : {}),
  };
  return {
    preloadedSections: Object.keys(sections).length ? sections : undefined,
    hasActiveAtlas: atlasResult.hasActiveAtlas,
    atlasRouteAlerts: atlasResult.routeAlerts,
    spatialTacticalPacket: atlasResult.spatialTacticalPacket,
    atlasFogBoundaries: atlasResult.fogBoundaries?.length ? atlasResult.fogBoundaries : undefined,
    duePromises,
    chapterScenes,
    taboos,
    userConstraints,
    staleFields,
    customSystemTables: customSystemTables?.length ? customSystemTables : undefined,
    customTableSnapshots,
  };
}

interface ExtractedWorldSimV2BriefInputs {
  autonomyMode: WorldSimAutonomyMode;
  actorAgendaClocks: ActorAgendaClock[];
  factionWorldClocks: FactionWorldClock[];
  causalRipples: CausalRipple[];
  storyUnitEpisodeIds: string[];
  currentStoryTimeDays?: number;
  precomputedUndercurrentCollisions?: UndercurrentCollisionItem[];
  precomputedSceneAgendaSubtexts?: SceneAgendaSubtextItem[];
}

function parseArrayItemsSafe<T>(raw: unknown, schema: z.ZodType<T>): T[] {
  return Array.isArray(raw)
    ? raw.flatMap((item) => {
        const p = schema.safeParse(item);
        return p.success ? [p.data] : [];
      })
    : [];
}

const asPlainObject = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

function extractWorldSimV2BriefInputs(params: {
  artifacts: Record<string, unknown>;
  assetCards: readonly AssetCard[];
  episodeOutlines: readonly EpisodeOutline[];
  storyUnits?: readonly StoryUnitAnchorInfo[];
  outlinePhases?: readonly EpisodeAnchorPhaseInfo[];
  episodeId?: string;
  mountedEpisodeIds: readonly string[];
}): ExtractedWorldSimV2BriefInputs {
  const {
    artifacts,
    assetCards,
    episodeOutlines,
    storyUnits,
    outlinePhases,
    episodeId,
    mountedEpisodeIds,
  } = params;
  const basisProject = asPlainObject(
    asPlainObject(artifacts['native_chapter_source_basis'])?.project,
  );
  const v2State = asPlainObject(artifacts['world_sim_v2_state']);
  const v2Config =
    asPlainObject(artifacts['world_sim_v2']) ?? asPlainObject(basisProject?.world_sim_v2);
  const creativePrefs =
    asPlainObject(artifacts['creative_preferences']) ??
    asPlainObject(basisProject?.creative_preferences);
  const rawConfiguredMode =
    artifacts['world_sim_autonomy_mode'] ??
    v2Config?.autonomyMode ??
    v2State?.configuredAutonomyMode ??
    v2State?.effectiveAutonomyMode ??
    creativePrefs?.worldSimAutonomyMode;
  const parsedConfiguredMode = worldSimAutonomyModeSchema.safeParse(rawConfiguredMode);
  const configuredMode = parsedConfiguredMode.success ? parsedConfiguredMode.data : undefined;

  const hasAnyNpcAutonomy = assetCards.some(
    (c) =>
      c.type === 'character' &&
      Boolean(
        c.npcAutonomy?.independentAgenda?.trim() ||
          c.npcAutonomy?.localSuperiority?.trim() ||
          c.npcAutonomy?.resourceCeiling?.trim() ||
          c.npcAutonomy?.flipPrerequisites?.trim(),
      ),
  );

  const actorAgendaClocks = parseArrayItemsSafe(
    artifacts['world_sim_actor_clocks'] ?? v2State?.activeActorClocks,
    actorAgendaClockSchema,
  );
  const factionWorldClocks = parseArrayItemsSafe(
    artifacts['world_sim_faction_clocks'] ?? v2State?.factionClocks,
    factionWorldClockSchema,
  );
  const causalRipples = parseArrayItemsSafe(
    artifacts['world_sim_ripples'] ?? v2State?.ripples,
    causalRippleSchema,
  );

  const packetParsed = chapterSubtextPacketSchema.safeParse(artifacts['chapter_subtext_packet']);
  const precomputedPacket = packetParsed.success ? packetParsed.data : undefined;

  const isNewOrEnabledProject = Boolean(
    v2Config?.enabled === true ||
      v2State !== undefined ||
      precomputedPacket !== undefined ||
      actorAgendaClocks.length > 0 ||
      factionWorldClocks.length > 0 ||
      causalRipples.length > 0,
  );

  const autonomyMode =
    precomputedPacket?.autonomyMode ??
    resolveEffectiveWorldSimAutonomyMode(configuredMode, hasAnyNpcAutonomy, isNewOrEnabledProject);

  // Collect all episode IDs belonging to the same StoryUnit as the current chapter
  const storyUnitEpisodeIds = new Set<string>();
  const targetEpIds =
    mountedEpisodeIds.length > 0 ? mountedEpisodeIds : episodeId ? [episodeId] : [];
  const mergedUnits = collectAllStoryUnits({
    phases: outlinePhases as
      | ReadonlyArray<{ id?: string; story_units?: ReadonlyArray<Record<string, unknown>> }>
      | undefined,
    story_units: storyUnits as ReadonlyArray<Record<string, unknown>> | undefined,
  }) as unknown as StoryUnitAnchorInfo[];

  for (const epId of targetEpIds) {
    const ep = episodeOutlines.find((e) => e.id === epId);
    if (!ep) continue;
    const epUnitRef = resolveEpisodeUnitRef(ep as EpisodeOutline & { story_unit_id?: unknown });
    if (epUnitRef) {
      for (const other of episodeOutlines) {
        if (
          resolveEpisodeUnitRef(other as EpisodeOutline & { story_unit_id?: unknown }) === epUnitRef
        ) {
          storyUnitEpisodeIds.add(other.id);
        }
      }
    }
    for (const unit of mergedUnits) {
      if (!unit) continue;
      const matchesById = Boolean(epUnitRef && unit.id && unit.id.trim() === epUnitRef);
      const matchesByRange =
        typeof unit.start_episode_index === 'number' &&
        typeof unit.end_episode_index === 'number' &&
        ep.index >= unit.start_episode_index &&
        ep.index <= unit.end_episode_index;
      if (matchesById || matchesByRange) {
        for (const other of episodeOutlines) {
          const otherRef = resolveEpisodeUnitRef(
            other as EpisodeOutline & { story_unit_id?: unknown },
          );
          if (
            (unit.id && otherRef === unit.id.trim()) ||
            (typeof unit.start_episode_index === 'number' &&
              typeof unit.end_episode_index === 'number' &&
              other.index >= unit.start_episode_index &&
              other.index <= unit.end_episode_index)
          ) {
            storyUnitEpisodeIds.add(other.id);
          }
        }
      }
    }
  }

  const rawStoryTimeDays = artifacts['world_sim_story_time_days'];
  const currentStoryTimeDays =
    typeof rawStoryTimeDays === 'number' && Number.isFinite(rawStoryTimeDays)
      ? rawStoryTimeDays
      : undefined;

  return {
    autonomyMode,
    actorAgendaClocks,
    factionWorldClocks,
    causalRipples,
    storyUnitEpisodeIds: [...storyUnitEpisodeIds],
    ...(currentStoryTimeDays !== undefined ? { currentStoryTimeDays } : {}),
    ...(precomputedPacket?.undercurrentCollisions
      ? { precomputedUndercurrentCollisions: precomputedPacket.undercurrentCollisions }
      : {}),
    ...(precomputedPacket?.sceneAgendaSubtexts
      ? { precomputedSceneAgendaSubtexts: precomputedPacket.sceneAgendaSubtexts }
      : {}),
  };
}

/**
 * Wave 9B: normalizes & clamps `CanonicalVisualEvidence` for the brief compiler stage:
 * - Enforces `spoilerFirewallApplied === true` (fail-closed -> null).
 * - Filters out future `as-of-T` images and unredacted active-masquerade character portraits.
 * - Enforces physical `<= 3` images and `<= 7500` tokens ceiling, degrading smoothly to
 *   `text_anchor_fallback` when the target model lacks vision support.
 */
export function compileBoundedVisualEvidenceForBrief(input: {
  rawEvidence: unknown;
  assetCards?: readonly AssetCard[];
  chapterStoryTimes?: readonly number[];
  readContext?: NativeReadContext;
  modelSupportsVision?: boolean;
}): import('@closure/shared-contracts').CanonicalVisualEvidence | null {
  const viewpointCharacterId =
    input.readContext?.pov.kind === 'character' ? input.readContext.pov.subjectId : null;
  const activeMasqueradeCharacterIds = new Set<string>();
  for (const card of input.assetCards ?? []) {
    if (card.type !== 'character' || !Array.isArray(card.masqueradeIdentities)) continue;
    const hasHiddenMask = card.masqueradeIdentities.some((m) => {
      if (m.status !== 'tightly_hidden' && m.status !== 'suspected_tension') return false;
      if (
        viewpointCharacterId &&
        (viewpointCharacterId === card.id || m.knownByCharacterIds?.includes(viewpointCharacterId))
      ) {
        return false;
      }
      return true;
    });
    if (hasHiddenMask) activeMasqueradeCharacterIds.add(card.id);
  }
  const maxChapterTime =
    input.chapterStoryTimes && input.chapterStoryTimes.length > 0
      ? Math.max(...input.chapterStoryTimes)
      : undefined;
  const expectedAsOfStoryTime =
    input.readContext?.t.kind === 'ordinal-bound' ? input.readContext.t.ceiling : maxChapterTime;
  return normalizeCanonicalVisualEvidence(input.rawEvidence, {
    modelSupportsVision: input.modelSupportsVision,
    expectedAsOfStoryTime:
      expectedAsOfStoryTime !== undefined ? String(expectedAsOfStoryTime) : null,
    expectedViewpointCharacterId: viewpointCharacterId,
    activeMasqueradeCharacterIds:
      activeMasqueradeCharacterIds.size > 0 ? activeMasqueradeCharacterIds : undefined,
  });
}

/**
 * brief 编译节点工厂。读 chapter_brief_input + scene_graph（+ 可选 episode_outlines）→ 输出 chapter_brief。
 * 纯函数（无 LLM/fs/db）—— chapterBriefSchema.parse 确保 shape（leader brief 可能带额外字段，parse 剥离）。
 */
export function createBriefCompilerNode(): AgentNode {
  return {
    contract: BRIEF_COMPILER_CONTRACT,
    async run(input: NodeRunInput): Promise<NodeResult> {
      const { run, requirement } = input;
      const sceneGraph = run.artifacts['scene_graph'] as SceneGraph | undefined;
      const episodeOutlines = resolveEpisodeOutlinesSource(run.artifacts);
      const {
        episodeId,
        episodeIds: explicitEpisodeIds,
        chapterId: inputChapterId,
        sceneSpanBindings: explicitBindings,
        brief: leaderBrief,
      } = resolveBriefInput(run.artifacts['chapter_brief_input'], requirement);
      const readContext = resolveBriefReadContext(run.artifacts);
      const targetOrdinal = resolveEpisodeOrdinal(episodeId, episodeOutlines, readContext);
      const isColdStartFirstChapter = targetOrdinal <= 0;
      const novelChapters = resolveNovelChaptersSource(run.artifacts, run.projectPath);
      const { mountedEpisodeIds, resolvedBindings: sceneSpanBindings } = resolveMountedEpisodeIds({
        episodeId,
        explicitEpisodeIds,
        chapterId: inputChapterId,
        episodeOutlines,
        novelChapters,
        sceneSpanBindings: explicitBindings,
      });
      const episodeQueryScope = mountedEpisodeIds.length > 0 ? mountedEpisodeIds : episodeId;

      const preflightWarnings: PreflightStaleWarning[] = Array.isArray(
        run.artifacts['world_preflight_warnings'],
      )
        ? [...(run.artifacts['world_preflight_warnings'] as PreflightStaleWarning[])]
        : [];

      const chapterStoryTimes = collectChapterStoryTimes(
        sceneGraph,
        episodeQueryScope,
        episodeOutlines,
        sceneSpanBindings,
      );
      let snapshots: (WorldStateSnapshot | undefined)[] | undefined;
      try {
        snapshots = await fetchWorldStateSnapshotsViaTool(run.projectPath, chapterStoryTimes, {
          allowPartial: true,
          onDegraded: (warning) => {
            preflightWarnings.push(warning);
          },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const degradable = isGracefullyDegradableWorldError(err);
        if (
          msg === 'read-context-world-session-unavailable' ||
          isMissingNativeChainReadContextError(err)
        ) {
          snapshots = undefined;
        } else if (degradable) {
          preflightWarnings.push({
            code: degradable.code,
            message: degradable.message,
            source: 'degraded-query',
          });
          snapshots = undefined;
        } else {
          throw err;
        }
      }
      // 项 undefined（该截断点 subjects 空）不进 Map——.get 返 undefined，贴回层同判 stateAtT undefined。
      const snapshotByStoryTime =
        snapshots === undefined
          ? undefined
          : new Map(
              chapterStoryTimes.flatMap((at, i) =>
                snapshots[i] ? ([[at, snapshots[i]]] as const) : [],
              ),
            );

      const plotPoints = compilePlotPoints(
        sceneGraph,
        episodeQueryScope,
        episodeOutlines,
        snapshotByStoryTime,
        sceneSpanBindings,
      );

      const storyDecisionsArtifact = run.artifacts['story_decisions'];
      const rawStoryDecisions: StoryDecision[] | undefined = Array.isArray(storyDecisionsArtifact)
        ? (storyDecisionsArtifact as StoryDecision[])
        : undefined;
      const rawPromiseRegistry = isValidPromiseRegistry(run.artifacts['promise_registry'])
        ? run.artifacts['promise_registry']
        : undefined;
      const dualTrackChaptersForBrief = loadDualTrackChapterRecordsSync(
        run.projectPath,
        run.artifacts,
      );
      const targetChapterIdForBrief =
        inputChapterId ?? resolveTargetChapterIdFromRun(run, episodeId, dualTrackChaptersForBrief);
      const {
        rulesConfig,
        chapterOverrides,
        profile,
        distMode,
        allowAdult,
        safeEpisodeOutlines,
        safeSceneGraph,
        promiseRegistry,
        filteredStoryDecisions,
      } = resolveBriefDualTrackContext({
        projectPath: run.projectPath,
        artifacts: run.artifacts,
        episodeId,
        targetChapterId: targetChapterIdForBrief,
        dualTrackChapters: dualTrackChaptersForBrief as unknown as Record<string, unknown>[],
        episodeOutlines,
        promiseRegistry: rawPromiseRegistry,
        storyDecisions: rawStoryDecisions,
        sceneGraph,
      });
      const openDecisions = compileOpenDecisions(filteredStoryDecisions, episodeQueryScope);
      const chapterSceneIds = collectChapterSceneIds(
        safeSceneGraph,
        episodeQueryScope,
        safeEpisodeOutlines,
        sceneSpanBindings,
      );
      const pinnedPromiseIdsForBrief = extractPinnedPromiseIdsSync(
        run.projectPath,
        run.artifacts,
        targetChapterIdForBrief,
        episodeId,
      );
      const promiseTasks = compilePromiseTasks(
        promiseRegistry,
        episodeQueryScope,
        chapterSceneIds,
        pinnedPromiseIdsForBrief,
      );
      const mountedEpisodeSetForPlan = new Set(mountedEpisodeIds);
      run.artifacts.chapter_plan_inputs = {
        origin: 'author-plan-reference',
        episodeId,
        ...(mountedEpisodeIds.length > 0 ? { episodeIds: mountedEpisodeIds } : {}),
        ...(sceneSpanBindings && sceneSpanBindings.length > 0 ? { sceneSpanBindings } : {}),
        sceneIds: [...chapterSceneIds],
        sceneTimes: (safeSceneGraph?.nodes ?? [])
          .filter((scene) => chapterSceneIds.has(scene.id))
          .map((scene) => ({
            sceneId: scene.id,
            authoredOrdinal: scene.storyTime,
            timePlanRef: scene.timePlanRef,
            actualTimeQualification: 'unverified',
          })),
        promiseArrangements: (promiseRegistry?.arrangements ?? [])
          .filter(
            (row) =>
              (mountedEpisodeSetForPlan.size > 0
                ? mountedEpisodeSetForPlan.has(row.episodeId)
                : row.episodeId === episodeId) &&
              promiseRegistry?.promises.some(
                (p) =>
                  p.id === row.promiseId &&
                  p.status !== 'abandoned' &&
                  !p.paused &&
                  !(p.status === 'fulfilled' && p.statusOrigin === 'author'),
              ),
          )
          .map((arrangement) => ({
            arrangement,
            binding: !arrangement.sceneRef
              ? 'chapter-only'
              : chapterSceneIds.has(arrangement.sceneRef)
                ? 'bound'
                : 'unresolved',
          })),
        legacyPromiseBeats: filterPromiseRegistryForChapter(
          promiseRegistry,
          episodeQueryScope,
          chapterSceneIds,
        ),
        openDecisions,
      };
      const infoReleaseMap = isValidInfoReleaseMap(run.artifacts['info_release_map'])
        ? run.artifacts['info_release_map']
        : undefined;
      const { infoControl, directives } = compileInfoRelease(
        infoReleaseMap,
        episodeQueryScope,
        chapterSceneIds,
      );
      const directorEmotionTarget = run.artifacts['director_emotion_target'] as
        | BriefEmotionTarget
        | undefined;
      const emotionTarget = compileEmotionTarget(leaderBrief.emotionTarget, directorEmotionTarget);
      const rawCardSchema = run.artifacts['card_schema'];
      const parsedCardSchema = rawCardSchema
        ? cardSchemaSpecSchema.safeParse(rawCardSchema)
        : undefined;
      const cardSchema = parsedCardSchema?.success
        ? parsedCardSchema.data
        : loadProjectCardSchemaSync(run.projectPath);
      const rawAssetCardsSource = resolveAssetCardsSource(run.artifacts);
      const sortedOrderedEpisodeIds = [...safeEpisodeOutlines]
        .sort((a, b) => a.index - b.index)
        .map((e) => e.id);
      const normalizedRawCards = normalizeAssetCards(rawAssetCardsSource);
      const normalizedAssetCards: AssetCard[] = normalizedRawCards.flatMap((card) => {
        const safeCard =
          readContext?.pov.kind === 'author'
            ? sanitizeAssetCardForPov(card, 'author', {
                targetOrdinal,
                orderedEpisodeIds: sortedOrderedEpisodeIds,
                allowAdult,
                cardSchema,
              })
            : allowAdult
              ? card
              : sanitizeAssetCardForPov(card, undefined, { allowAdult: false, cardSchema });
        return safeCard ? [safeCard] : [];
      });
      const assetCardsSource =
        readContext?.pov.kind === 'author' || !allowAdult
          ? normalizedAssetCards
          : normalizedAssetCards.length > 0
            ? normalizedAssetCards
            : rawAssetCardsSource;
      const outlinePhasesSource = resolveOutlinePhasesSource(run.artifacts);
      const characterProgressions = compileCharacterProgressions(
        safeEpisodeOutlines,
        episodeQueryScope,
        run.artifacts['growth_curve'],
        assetCardsSource,
      );
      const masqueradeIsolation = compileMasqueradeIsolationDirectives({
        sceneGraph: safeSceneGraph,
        episodeId,
        episodeIds: mountedEpisodeIds,
        sceneSpanBindings,
        episodeOutlines: safeEpisodeOutlines,
        assetCards: assetCardsSource,
      });
      const suppressionTargetEpisodeIds =
        mountedEpisodeIds.length > 0 ? mountedEpisodeIds : episodeId ? [episodeId] : [];
      const suppressionConstraints = Array.from(
        new Set(
          suppressionTargetEpisodeIds.flatMap((epId) =>
            compileGoldenFingerSuppressionConstraints({
              episodeId: epId,
              episodeOutlines,
              outlinePhases: outlinePhasesSource,
              assetCards: assetCardsSource,
            }),
          ),
        ),
      );

      const currentEpisodeEntry = episodeId
        ? episodeOutlines.find((ep) => ep.id === episodeId)
        : undefined;
      const currentPhaseId =
        currentEpisodeEntry &&
        typeof (currentEpisodeEntry as Record<string, unknown>).phase_ref === 'string'
          ? ((currentEpisodeEntry as Record<string, unknown>).phase_ref as string)
          : undefined;
      const currentPhaseTitle =
        currentPhaseId && Array.isArray(outlinePhasesSource)
          ? ((
              outlinePhasesSource.find(
                (p) =>
                  p &&
                  typeof p === 'object' &&
                  (p as Record<string, unknown>).id === currentPhaseId,
              ) as Record<string, unknown> | undefined
            )?.title as string | undefined)
          : undefined;
      const rawCompiledBriefRules = createDefaultChapterDistributionPolicyForBrief({
        projectPath: run.projectPath,
        artifacts: run.artifacts,
        episodeId,
        phaseId: currentPhaseId,
        phaseTitle: currentPhaseTitle,
      });
      const mutedSlots = resolveMutedClosureSlots(
        readTavernSovereigntyFromArtifacts(run.artifacts),
      );
      const muteD1 = mutedSlots.has('camera.D1');
      const muteD3 = mutedSlots.has('camera.D3');
      const muteD4 = mutedSlots.has('camera.D4');
      const muteD6 = mutedSlots.has('camera.D6') || mutedSlots.has('anti_ai_slop');
      const mergedDirectives = [...directives, ...masqueradeIsolation.directives];
      const manipulationModes = mergedDirectives.map((d) => d.mode);

      let effectivePovRule = muteD1 ? undefined : rawCompiledBriefRules?.povRule;
      if (!muteD1 && rulesConfig && manipulationModes.length > 0) {
        const effPov = compileCameraDiscipline(rulesConfig.cameraDiscipline, {
          bookDistributionProfile: profile,
          distributionMode: distMode === 'public_safe' ? 'public_platform' : distMode,
          chapterOverrides,
          manipulationModes,
          ...(mutedSlots.size > 0 ? { mutedSlots } : {}),
        }).effectiveConfig.pov;
        if (effPov.mode === 'third_person_flexible_foil') {
          effectivePovRule = `第三人称机动侧写（主锚点＋高光切旁观，视距=${effPov.cameraDistance}）`;
        }
      }
      const rawPacingRule = rawCompiledBriefRules?.pacingRule;
      const filteredPacingRule =
        !rawPacingRule || (muteD3 && muteD4)
          ? undefined
          : !muteD3 && !muteD4
            ? rawPacingRule
            : rawPacingRule
                .split('，')
                .filter(
                  (p) =>
                    !(muteD3 && (p.startsWith('推进=') || p.startsWith('展开='))) &&
                    !(muteD4 && p.startsWith('对白比重=')),
                )
                .join('，') || undefined;
      const compiledBriefRules = rawCompiledBriefRules
        ? {
            ...(effectivePovRule ? { povRule: effectivePovRule } : {}),
            ...(!muteD3 && rawCompiledBriefRules.endingRule
              ? { endingRule: rawCompiledBriefRules.endingRule }
              : {}),
            ...(filteredPacingRule ? { pacingRule: filteredPacingRule } : {}),
            ...(rawCompiledBriefRules.toneRule ? { toneRule: rawCompiledBriefRules.toneRule } : {}),
            doNotWriteItems: muteD6
              ? rawCompiledBriefRules.doNotWriteItems.filter(
                  (i) => !i.startsWith('禁用套话与自定义禁用词：'),
                )
              : rawCompiledBriefRules.doNotWriteItems,
          }
        : null;

      // settings_context artifact 非空 = 设定锚点存在。
      const settingsContext = run.artifacts['settings_context'];
      const settingsPresent =
        typeof settingsContext === 'string' && settingsContext.trim().length > 0;

      const recompileHints = collectRecompileHints(run.artifacts['plan_review']);
      const revisePatches = collectPlanReviewRulePatches(run.artifacts['plan_review']);
      const hasRevisePatches =
        revisePatches.mustHideAdditions.length > 0 ||
        revisePatches.doNotWriteAdditions.length > 0 ||
        revisePatches.constraintPatches.length > 0;

      if (compiledBriefRules !== null || hasRevisePatches) {
        run.artifacts['compiled_brief_rules'] = {
          ...(compiledBriefRules ?? { doNotWriteItems: [] }),
          doNotWriteItems: Array.from(
            new Set([
              ...(compiledBriefRules?.doNotWriteItems ?? []),
              ...revisePatches.doNotWriteAdditions,
            ]),
          ),
          ...(revisePatches.mustHideAdditions.length > 0
            ? { mustHideAdditions: revisePatches.mustHideAdditions }
            : {}),
          ...(revisePatches.constraintPatches.length > 0
            ? { constraintPatches: revisePatches.constraintPatches }
            : {}),
        };
      }

      const baseMustHide = nonEmpty(leaderBrief.mustHide) ?? infoControl.mustHide;
      const extraMustHide = Array.from(
        new Set([...masqueradeIsolation.mustHideItems, ...revisePatches.mustHideAdditions]),
      );
      const mergedMustHide =
        extraMustHide.length > 0
          ? [baseMustHide, ...extraMustHide].filter((s): s is string => Boolean(s)).join('；')
          : baseMustHide;

      const creativeBriefSource = resolveCreativeBriefSource(run.artifacts);
      const storyUnitsSource = resolveStoryUnitsSource(run.artifacts);
      const v3Context = compileV3EpisodeAndDirectorContext({
        episodeId,
        mountedEpisodeIds,
        episodeOutlines,
        storyUnitsSource,
        outlinePhasesSource,
        creativeBriefRaw: creativeBriefSource,
        leaderClimaxPlan: leaderBrief.climaxAndTwistPlan,
        directorClimaxRaw: run.artifacts['director_climax_twist_plan'],
      });

      const extraDoNotWrite = Array.from(
        new Set([
          ...masqueradeIsolation.doNotWriteItems,
          ...suppressionConstraints,
          ...(compiledBriefRules?.doNotWriteItems ?? []),
          ...revisePatches.doNotWriteAdditions,
          ...revisePatches.constraintPatches,
          ...(v3Context.freeformDoNotWriteRule ? [v3Context.freeformDoNotWriteRule] : []),
        ]),
      );
      const mergedDoNotWrite =
        extraDoNotWrite.length > 0
          ? [nonEmpty(leaderBrief.doNotWrite), ...extraDoNotWrite]
              .filter((s): s is string => Boolean(s))
              .join('；')
          : leaderBrief.doNotWrite;

      // WS-2 / 1A 确定性编译器机械补齐 pov：leader 未显式填 pov 时，依次从 readContext.pov /
      // chapter_brief_input.povCharacterIds / 主角设定卡回填，避免无谓触发 brief-reviewer 缺 POV 返工。
      const backfilledPov = (() => {
        const explicitPov = nonEmpty(leaderBrief.pov);
        if (explicitPov) return explicitPov;
        const cardNameById = new Map<string, string>();
        for (const card of normalizedAssetCards) {
          if (card.type === 'character' && card.id && card.name) {
            cardNameById.set(card.id, card.name);
          }
        }
        if (readContext?.pov.kind === 'character') {
          const refId = readContext.pov.cardId ?? readContext.pov.subjectId;
          if (refId) {
            return cardNameById.get(refId) ?? refId;
          }
        }
        const rawBriefInputObj =
          run.artifacts['chapter_brief_input'] &&
          typeof run.artifacts['chapter_brief_input'] === 'object'
            ? (run.artifacts['chapter_brief_input'] as { povCharacterIds?: unknown })
            : undefined;
        const povIds = Array.isArray(rawBriefInputObj?.povCharacterIds)
          ? rawBriefInputObj.povCharacterIds.filter(
              (id): id is string => typeof id === 'string' && id.trim().length > 0,
            )
          : [];
        if (povIds.length > 0) {
          return povIds.map((id) => cardNameById.get(id.trim()) ?? id.trim()).join(' / ');
        }
        const characterCards = normalizedAssetCards.filter((card) => card.type === 'character');
        const protagonistCard =
          characterCards.find((card) => {
            const raw = card as unknown as Record<string, unknown>;
            const tier =
              typeof raw.characterTier === 'string' ? raw.characterTier.toUpperCase() : '';
            const role = typeof raw.role === 'string' ? raw.role : '';
            const tags = Array.isArray(card.tags) ? card.tags.join(' ') : '';
            return (
              tier === 'S' || /主角|protagonist|mc/i.test(`${role} ${tags} ${card.summary ?? ''}`)
            );
          }) ??
          characterCards.find((card) => card.tier === 'core') ??
          characterCards[0];
        if (protagonistCard?.name?.trim()) {
          return protagonistCard.name.trim();
        }
        return undefined;
      })();

      const mergedPov = effectivePovRule
        ? backfilledPov
          ? `${backfilledPov}（规则约束：${effectivePovRule}）`
          : effectivePovRule
        : backfilledPov;
      const mergedEnding = compiledBriefRules?.endingRule
        ? nonEmpty(leaderBrief.ending)
          ? `${nonEmpty(leaderBrief.ending)}（收束纪律：${compiledBriefRules.endingRule}）`
          : compiledBriefRules.endingRule
        : leaderBrief.ending;
      const mergedPacing = compiledBriefRules?.pacingRule
        ? nonEmpty(leaderBrief.pacing)
          ? `${nonEmpty(leaderBrief.pacing)}（${compiledBriefRules.pacingRule}）`
          : compiledBriefRules.pacingRule
        : leaderBrief.pacing;
      const mergedTone = compiledBriefRules?.toneRule
        ? [nonEmpty(leaderBrief.tone), compiledBriefRules.toneRule]
            .filter((s): s is string => Boolean(s))
            .join('；')
        : leaderBrief.tone;

      const resolvedClimaxAndTwistPlan = v3Context.resolvedClimaxAndTwistPlan;

      const readiness: BriefReadiness = computeReadiness(
        leaderBrief,
        sceneGraph,
        episodeId,
        settingsPresent,
      );
      const baseChapterBrief: ChapterBrief = {
        ...leaderBrief,
        ...(mergedPov !== leaderBrief.pov ? { pov: mergedPov } : {}),
        ...(mergedEnding !== leaderBrief.ending ? { ending: mergedEnding } : {}),
        ...(mergedPacing !== leaderBrief.pacing ? { pacing: mergedPacing } : {}),
        ...(mergedTone !== leaderBrief.tone ? { tone: mergedTone } : {}),
        plotPoints,
        promiseTasks,
        openDecisions,
        readiness,
        readerKnows: nonEmpty(leaderBrief.readerKnows) ?? infoControl.readerKnows,
        protagonistKnows: nonEmpty(leaderBrief.protagonistKnows) ?? infoControl.protagonistKnows,
        mustHide: mergedMustHide,
        hintOnly: nonEmpty(leaderBrief.hintOnly) ?? infoControl.hintOnly,
        ...(mergedDoNotWrite !== leaderBrief.doNotWrite ? { doNotWrite: mergedDoNotWrite } : {}),
        manipulationDirectives: mergedDirectives.length > 0 ? mergedDirectives : undefined,
        emotionTarget,
        characterProgressions,
        ...(resolvedClimaxAndTwistPlan ? { climaxAndTwistPlan: resolvedClimaxAndTwistPlan } : {}),
        ...(recompileHints.length > 0 ? { recompileHints } : {}),
      };

      // L1 Phase 0 确定性全维预装（Atlas / 时间与历法 / 本集锚点 / 三曲线 / 正史术语 / 伏笔出场反馈记忆）
      const preloadResult = await collectL1PreloadedSections({
        run,
        episodeId,
        mountedEpisodeIds,
        sceneSpanBindings,
        outlinePhases: Array.isArray(outlinePhasesSource)
          ? (outlinePhasesSource as EpisodeAnchorPhaseInfo[])
          : undefined,
        storyUnits: storyUnitsSource,
        novelChapters,
        sceneGraph,
        episodeOutlines,
        assetCards: normalizedAssetCards,
        promiseRegistry,
        readContext,
        targetOrdinal,
        isColdStartFirstChapter,
        allowAdult,
        ...(cardSchema ? { cardSchema } : {}),
      });

      // L2 写前世界与局势推演门 + 动态 requiredToolCheckSpecs
      const rawWs = run.artifacts['world_state_snapshot'] as { subjects?: unknown[] } | undefined;
      const snapshotHasSubjects = Boolean(
        (Array.isArray(rawWs?.subjects) && rawWs.subjects.length > 0) ||
          snapshots?.some((s) => Boolean(s && Array.isArray(s.subjects) && s.subjects.length > 0)),
      );
      const amendmentOverlayArtifact = Array.isArray(run.artifacts['world_amendment_overlay'])
        ? (run.artifacts['world_amendment_overlay'] as Array<Record<string, unknown>>)
        : undefined;
      const effectiveStateWithAmendmentsArtifact = run.artifacts['effective_state_with_amendments'];

      if (preloadResult.customSystemTables && preloadResult.customSystemTables.length > 0) {
        const hudRule =
          '系统面板非水字数纪律：仅首次觉醒、大境界质变突破或完整剧情单元收官允许展示完整系统面板（Full HUD）；日常加点、经验微涨与冷却递减一律只写 1–2 行紧凑增量结算（Compact HUD），严禁反复粘贴全量属性表';
        baseChapterBrief.doNotWrite = baseChapterBrief.doNotWrite
          ? `${baseChapterBrief.doNotWrite}；${hudRule}`
          : hudRule;
      }

      if (preloadResult.atlasFogBoundaries && preloadResult.atlasFogBoundaries.length > 0) {
        const existingHide = baseChapterBrief.mustHide ?? '';
        const newFogRules = preloadResult.atlasFogBoundaries.filter(
          (b) => !existingHide.includes(b),
        );
        if (newFogRules.length > 0) {
          const fogText = newFogRules.join('；');
          baseChapterBrief.mustHide = existingHide ? `${existingHide}；${fogText}` : fogText;
        }
      }

      const worldSimV2Inputs = extractWorldSimV2BriefInputs({
        artifacts: run.artifacts,
        assetCards: normalizedAssetCards,
        episodeOutlines,
        storyUnits: storyUnitsSource,
        outlinePhases: Array.isArray(outlinePhasesSource)
          ? (outlinePhasesSource as EpisodeAnchorPhaseInfo[])
          : undefined,
        episodeId,
        mountedEpisodeIds,
      });
      const growthCurvesForBrief = readGrowthCurves(run.artifacts['growth_curve']);
      const orderedChapterIdsForGate = novelChapters.map((c) => c.id);
      const temporalFactsForGate = loadTemporalFactsForPreload({
        artifacts: run.artifacts,
        projectPath: run.projectPath,
        allowAdult,
        targetOrdinal,
        orderedChapterIds: orderedChapterIdsForGate,
      });
      const worldPatchesForGate = temporalFactsForGate.length
        ? undefined
        : await loadWorldPatchesForEpistemicFallbackAsync({
            artifacts: run.artifacts,
            projectPath: run.projectPath,
            allowAdult,
            targetOrdinal,
            orderedChapterIds: orderedChapterIdsForGate,
            orderedEpisodeIds: episodeOutlines.map((e) => e.id),
            storyTimeCeiling:
              readContext?.t.kind === 'ordinal-bound' ? readContext.t.ceiling : undefined,
            readContext,
            fetchViaTool: () =>
              fetchWorldPatchesViaTool(
                run.projectPath,
                undefined,
                buildPreChapterAntiSpoilerHorizon({
                  episodeId,
                  episodeOutlines,
                  sceneGraph,
                  readContext,
                }),
              ),
          });

      const simGateDoNotWrite = baseChapterBrief.doNotWrite
        ?.split('；')
        .map((p) => p.trim())
        .filter((p) => p.length > 0 && !p.startsWith('禁用套话与自定义禁用词：'))
        .join('；');
      const simGateBrief: ChapterBrief =
        simGateDoNotWrite !== baseChapterBrief.doNotWrite
          ? {
              ...baseChapterBrief,
              ...(simGateDoNotWrite
                ? { doNotWrite: simGateDoNotWrite }
                : { doNotWrite: undefined }),
            }
          : baseChapterBrief;
      const simGate = compileWorldSimulationGate({
        episodeId,
        ...(mountedEpisodeIds.length > 0 ? { episodeIds: mountedEpisodeIds } : {}),
        ...(worldSimV2Inputs.storyUnitEpisodeIds.length > 0
          ? { storyUnitEpisodeIds: worldSimV2Inputs.storyUnitEpisodeIds }
          : {}),
        isColdStartFirstChapter,
        readContext,
        sceneGraph,
        chapterScenes: preloadResult.chapterScenes,
        brief: simGateBrief,
        assetCards: normalizedAssetCards,
        ...(growthCurvesForBrief && growthCurvesForBrief.length > 0
          ? { growthCurves: growthCurvesForBrief }
          : {}),
        ...(currentEpisodeEntry?.title ? { episodeTitle: currentEpisodeEntry.title } : {}),
        ...(currentEpisodeEntry?.summary ? { episodeSummary: currentEpisodeEntry.summary } : {}),
        worldStateSnapshot: run.artifacts['world_state_snapshot'],
        cognitionSnapshot: run.artifacts['cognition_snapshot'],
        presenceSignals: Array.isArray(run.artifacts['presence_signal'])
          ? (run.artifacts['presence_signal'] as unknown[])
          : undefined,
        hasActiveAtlas: preloadResult.hasActiveAtlas,
        atlasRouteAlerts: preloadResult.atlasRouteAlerts,
        taboos: preloadResult.taboos,
        userConstraints: preloadResult.userConstraints,
        preflightWarnings,
        staleFields: preloadResult.staleFields,
        duePromises: preloadResult.duePromises,
        hasWorldStoreData: Boolean(
          run.artifacts['world_state_enabled'] ||
            snapshotHasSubjects ||
            (preloadResult.customSystemTables && preloadResult.customSystemTables.length > 0),
        ),
        ...(amendmentOverlayArtifact ? { amendmentOverlay: amendmentOverlayArtifact } : {}),
        ...(effectiveStateWithAmendmentsArtifact !== undefined
          ? { effectiveStateWithAmendments: effectiveStateWithAmendmentsArtifact }
          : {}),
        ...(preloadResult.customSystemTables
          ? { customSystemTables: preloadResult.customSystemTables }
          : {}),
        ...(preloadResult.customTableSnapshots
          ? { customTableSnapshots: preloadResult.customTableSnapshots }
          : {}),
        worldSimAutonomyMode: worldSimV2Inputs.autonomyMode,
        ...(worldSimV2Inputs.actorAgendaClocks.length > 0
          ? { actorAgendaClocks: worldSimV2Inputs.actorAgendaClocks }
          : {}),
        ...(worldSimV2Inputs.factionWorldClocks.length > 0
          ? { factionWorldClocks: worldSimV2Inputs.factionWorldClocks }
          : {}),
        ...(worldSimV2Inputs.causalRipples.length > 0
          ? { causalRipples: worldSimV2Inputs.causalRipples }
          : {}),
        ...(worldSimV2Inputs.currentStoryTimeDays !== undefined
          ? { currentStoryTimeDays: worldSimV2Inputs.currentStoryTimeDays }
          : {}),
        ...(worldSimV2Inputs.precomputedUndercurrentCollisions
          ? {
              precomputedUndercurrentCollisions: worldSimV2Inputs.precomputedUndercurrentCollisions,
            }
          : {}),
        ...(worldSimV2Inputs.precomputedSceneAgendaSubtexts
          ? { precomputedSceneAgendaSubtexts: worldSimV2Inputs.precomputedSceneAgendaSubtexts }
          : {}),
        allowAdult,
        ...(cardSchema ? { cardSchema } : {}),
        ...(targetOrdinal !== undefined ? { targetOrdinal } : {}),
        ...(temporalFactsForGate.length > 0 ? { temporalFacts: temporalFactsForGate } : {}),
        ...(worldPatchesForGate?.length ? { worldPatches: worldPatchesForGate } : {}),
      });

      // Wave 8 V3 + Wave 10 防尾截吞块：先保底尾部硬约束块（V3 / Wave7 / 人物假面 / 防剧透铁律；
      // PlotRuler 标尺；视觉正典 + Playbook 法则），仅对弹性前文做有界裁剪，严禁把 4600/4800 字有效配额二次硬裁回 1400/1200。
      const plotRulerCurvesBlock = compilePlotRulerPreloadBlock(creativeBriefSource);
      let finalPreloadedSections: ChapterBriefPreloadedSections | undefined =
        preloadResult.preloadedSections ? { ...preloadResult.preloadedSections } : undefined;
      if (plotRulerCurvesBlock) {
        finalPreloadedSections = finalPreloadedSections ?? {};
        finalPreloadedSections.curves = composeWithProtectedTail(
          finalPreloadedSections.curves ?? '',
          [plotRulerCurvesBlock],
          PRELOAD_BLOCK_CHAR_QUOTAS.curves,
        );
      }

      let compiledVisualEvidence:
        | import('@closure/shared-contracts').CanonicalVisualEvidence
        | null = null;
      let visualBriefBlock: string | undefined;
      if (run.artifacts['canonical_visual_evidence'] !== undefined) {
        compiledVisualEvidence = compileBoundedVisualEvidenceForBrief({
          rawEvidence: run.artifacts['canonical_visual_evidence'],
          assetCards: normalizedAssetCards,
          chapterStoryTimes,
          readContext,
          modelSupportsVision: resolveModelSupportsVision(run.artifacts),
        });
        if (compiledVisualEvidence) {
          run.artifacts['canonical_visual_evidence'] = compiledVisualEvidence;
          const formattedVisual = formatCanonicalVisualEvidenceTextBlock(
            compiledVisualEvidence,
            'brief',
          );
          if (formattedVisual) {
            visualBriefBlock = formattedVisual;
          }
        } else {
          delete run.artifacts['canonical_visual_evidence'];
        }
      }

      // Wave 10.1B：写前主动注入（1）题材 Playbook 紧凑法则块（<= 400 字，全龄物理剥离 adult_only）
      // 与（2）分章型 wave7-*.md 核心理论指针及精炼执行提醒（黄金开篇/高潮结算/多角博弈/视角信息差/场景HUD）。
      const briefGenreTags = creativeBriefSource
        ? Array.from(
            new Set([
              ...(normalizeStringArray(creativeBriefSource.genre_tags) ?? []),
              ...(normalizeStringArray(creativeBriefSource.genres) ?? []),
              ...(typeof creativeBriefSource.genre === 'string' &&
              creativeBriefSource.genre.trim().length > 0
                ? [creativeBriefSource.genre.trim()]
                : []),
            ]),
          )
        : [];
      const rawBriefMode =
        creativeBriefSource?.content_rating ??
        creativeBriefSource?.contentMode ??
        creativeBriefSource?.content_mode ??
        creativeBriefSource?.track;
      const creativeBriefAllowAdult =
        creativeBriefSource !== undefined &&
        (creativeBriefSource.allowAdult === true ||
          creativeBriefSource.adult_mode === true ||
          resolveAllowAdultFromContentMode({
            contentMode: typeof rawBriefMode === 'string' ? rawBriefMode : undefined,
          }));
      const effectiveAllowAdultForCraft = rulesConfig
        ? allowAdult
        : distMode === 'internal_unlocked' || creativeBriefAllowAdult;

      const playbookDoctrine = compileCompactGenrePlaybookDoctrine({
        genreTags: briefGenreTags,
        allowAdult: effectiveAllowAdultForCraft,
      });
      if (visualBriefBlock || playbookDoctrine) {
        finalPreloadedSections = finalPreloadedSections ?? {};
        finalPreloadedSections.canonAndTerms = composeWithProtectedTail(
          finalPreloadedSections.canonAndTerms ?? '',
          [visualBriefBlock, playbookDoctrine?.text],
          PRELOAD_BLOCK_CHAR_QUOTAS.canonAndTerms,
        );
      }

      const worldSettingArtifact =
        run.artifacts['world_setting'] &&
        typeof run.artifacts['world_setting'] === 'object' &&
        !Array.isArray(run.artifacts['world_setting'])
          ? (run.artifacts['world_setting'] as Record<string, unknown>)
          : undefined;
      const namingOverviewText = [
        creativeBriefSource?.rawRequirement,
        creativeBriefSource?.premise,
        creativeBriefSource?.summary,
        creativeBriefSource?.logline,
        creativeBriefSource?.title,
        worldSettingArtifact?.premise,
        worldSettingArtifact?.summary,
        worldSettingArtifact?.world_constitution,
      ]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => v.trim())
        .join('\n');
      const namingWritingRulesText = [
        compiledBriefRules?.toneRule,
        ...(compiledBriefRules?.doNotWriteItems ?? []).slice(0, 4),
      ]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .join(' ');
      const autoNamingCtx = buildProjectAutoNamingContext({
        assetCards: normalizedAssetCards,
        genreTags: briefGenreTags,
        overviewText: namingOverviewText,
        writingRulesText: namingWritingRulesText,
        projectPath: run.projectPath,
        maxGuideChars: 380,
        allowAdult,
        cardSchema,
      });
      if (autoNamingCtx.existingCastNamesDigest || autoNamingCtx.namingStyleGuide) {
        const namingBlock = [autoNamingCtx.existingCastNamesDigest, autoNamingCtx.namingStyleGuide]
          .filter((part) => part.length > 0)
          .join('\n');
        finalPreloadedSections = finalPreloadedSections ?? {};
        const boundedNamingBlock = truncateCompactText(
          namingBlock,
          PRELOAD_BLOCK_CHAR_QUOTAS.namingContext,
        );
        if (boundedNamingBlock) {
          finalPreloadedSections.namingContext = boundedNamingBlock;
        }
      }

      const characterCardIds = new Set(
        normalizedAssetCards.filter((c) => c.type === 'character').map((c) => c.id),
      );
      const presentCharIds = new Set<string>();
      for (const sc of preloadResult.chapterScenes) {
        for (const ref of sc.assetRefs ?? []) {
          if (characterCardIds.has(ref)) presentCharIds.add(ref);
        }
      }
      const presentCharacterCount = Math.max(
        presentCharIds.size,
        simGate.worldSimulationSheet?.onStageCharacters?.length ?? 0,
      );
      const currentEpRec = currentEpisodeEntry as Record<string, unknown> | undefined;
      const chapterSignalText = [
        leaderBrief.goal,
        currentEpisodeEntry?.title,
        typeof currentEpRec?.purpose === 'string' ? currentEpRec.purpose : undefined,
        typeof currentEpRec?.summary === 'string' ? currentEpRec.summary : undefined,
        ...plotPoints.map((p) => `${p.title ?? ''} ${p.summary ?? ''}`),
      ]
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .join(' ');

      const hasRichProjectContextForOpening = Boolean(
        creativeBriefSource ||
          rulesConfig ||
          finalPreloadedSections ||
          v3Context.episodeAnchorsSupplement ||
          (typeof currentEpRec?.purpose === 'string' && currentEpRec.purpose.trim().length > 0) ||
          (typeof currentEpRec?.hook === 'string' && currentEpRec.hook.trim().length > 0) ||
          normalizedAssetCards.length > 0 ||
          (storyUnitsSource && storyUnitsSource.length > 0),
      );

      const creativePreferencesSource =
        run.artifacts['creative_preferences'] &&
        typeof run.artifacts['creative_preferences'] === 'object'
          ? (run.artifacts['creative_preferences'] as { pinnedCraftGuideIds?: unknown })
          : undefined;
      const rawPinnedGuideIds = Array.isArray(creativePreferencesSource?.pinnedCraftGuideIds)
        ? creativePreferencesSource.pinnedCraftGuideIds
        : (creativeBriefSource as { pinnedCraftGuideIds?: unknown } | undefined)
            ?.pinnedCraftGuideIds;
      const pinnedGuideIds = Array.isArray(rawPinnedGuideIds)
        ? rawPinnedGuideIds
            .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
            .map((id) => ({
              id: id.trim(),
              summary: `常驻技法指南 ${id.trim()}（按需经 search_craft 查阅）`,
            }))
        : undefined;
      const explicitPinnedSummaries = Array.isArray(run.artifacts['pinned_craft_guide_summaries'])
        ? (run.artifacts['pinned_craft_guide_summaries'] as Array<
            { id?: string; title?: string; summary: string } | string
          >)
        : pinnedGuideIds;
      const effectiveAuthorOpinionsBlock =
        typeof run.artifacts['effective_author_opinions_block'] === 'string'
          ? run.artifacts['effective_author_opinions_block']
          : typeof run.artifacts['hindsight_author_opinions_block'] === 'string'
            ? run.artifacts['hindsight_author_opinions_block']
            : undefined;
      // Omit cameraDiscipline from book constitution: writer stablePrefixRulesBlock is the single sovereign source.
      const constitutionWritingRules = rulesConfig?.proseScaleCalibration
        ? { proseScaleCalibration: rulesConfig.proseScaleCalibration }
        : undefined;
      const bookConstitution = compileBookScreenwritingConstitution({
        creativeBrief: creativeBriefSource,
        writingRules: constitutionWritingRules,
        pinnedCraftGuideSummaries: explicitPinnedSummaries,
        effectiveAuthorOpinionsBlock,
      });
      if (bookConstitution.markdown) {
        run.artifacts['book_screenwriting_constitution'] = bookConstitution;
      }

      const rawOutlineV2 = run.artifacts['outline_v2'];
      const outlineForContract =
        rawOutlineV2 && typeof rawOutlineV2 === 'object' && !Array.isArray(rawOutlineV2)
          ? (rawOutlineV2 as import('@closure/shared-contracts').OutlineV2)
          : Array.isArray(outlinePhasesSource) && outlinePhasesSource.length > 0
            ? ({
                phases: outlinePhasesSource,
              } as unknown as import('@closure/shared-contracts').OutlineV2)
            : undefined;
      const parsedEmotionForContract = emotionCurveSchema.safeParse(run.artifacts['emotion_curve']);
      const growthCurvesForContract = readGrowthCurves(run.artifacts['growth_curve']);
      const chapterScreenwritingContract = compileChapterScreenwritingContext({
        episodeId,
        chapterId: targetChapterIdForBrief,
        episode: currentEpisodeEntry,
        episodes: episodeOutlines,
        outline: outlineForContract,
        sceneGraph,
        emotionCurve: parsedEmotionForContract.success ? parsedEmotionForContract.data : undefined,
        infoReleaseMap,
        assetCards: normalizedAssetCards,
        growthCurves: growthCurvesForContract,
        relationshipGraph: run.artifacts['relationship_graph'] as RelationshipGraph | undefined,
        sceneIds: [...chapterSceneIds],
        creativeBrief: creativeBriefSource,
      });
      const hasBookPhilosophyRules = bookConstitution.sectionsIncluded.includes(
        'philosophy_operational_rules',
      );
      const contractForMarkdown =
        hasBookPhilosophyRules && chapterScreenwritingContract.effectivePhilosophyLens?.inherited
          ? {
              ...chapterScreenwritingContract,
              effectivePhilosophyLens: {
                ...chapterScreenwritingContract.effectivePhilosophyLens,
                effectiveArchetypes: [],
              },
            }
          : chapterScreenwritingContract;
      let sceneExecutionContractMarkdown =
        formatSceneExecutionContractMarkdown(contractForMarkdown);
      if (hasBookPhilosophyRules && sceneExecutionContractMarkdown) {
        const bookRuleLines = new Set(
          bookConstitution.markdown
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l.startsWith('- 【')),
        );
        if (bookRuleLines.size > 0) {
          sceneExecutionContractMarkdown = sceneExecutionContractMarkdown
            .split('\n')
            .filter((l) => !bookRuleLines.has(l.trim()))
            .join('\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        }
      }
      run.artifacts['chapter_screenwriting_contract'] = chapterScreenwritingContract;
      if (sceneExecutionContractMarkdown) {
        run.artifacts['scene_execution_contract_markdown'] = sceneExecutionContractMarkdown;
      }

      const activePhaseBudgetForWave7 = chapterScreenwritingContract.storyUnit?.boxScriptBudget
        ?.activePhilosophyLens?.length
        ? chapterScreenwritingContract.storyUnit.boxScriptBudget
        : chapterScreenwritingContract.phase?.boxScriptBudget;
      const activeSceneBlueprintForWave7 = chapterScreenwritingContract.scenes.find(
        (s) =>
          (s.craftBlueprint?.activePhilosophyLens?.length ?? 0) > 0 ||
          Boolean(s.craftBlueprint?.staging?.performanceMotivation?.beatHook?.trim()),
      )?.craftBlueprint;
      const hasAuthoritativePhilosophyInjection =
        hasBookPhilosophyRules || Boolean(sceneExecutionContractMarkdown);
      const wave7Guidance = compileChapterTypedWave7Guidance({
        targetOrdinal,
        unitPhase:
          typeof currentEpRec?.unit_phase === 'string' ? currentEpRec.unit_phase : undefined,
        hasClimaxPlan: Boolean(resolvedClimaxAndTwistPlan || currentEpRec?.climax_stakes_card),
        hasPayoffPromise: promiseTasks.some((t) => t.beatKind === 'payoff'),
        presentCharacterCount,
        agendaSubtextCount: simGate.sceneAgendaSubtexts?.length ?? 0,
        dialogueRatioTier: rulesConfig?.cameraDiscipline.dialogue.dialogueRatioTier,
        manipulationDirectiveCount: mergedDirectives.length,
        hasInfoControlOrMasquerade: Boolean(
          nonEmpty(baseChapterBrief.mustHide) ||
            nonEmpty(baseChapterBrief.hintOnly) ||
            masqueradeIsolation.mustHideItems.length > 0,
        ),
        hasCustomSystemTables: Boolean(
          preloadResult.customSystemTables && preloadResult.customSystemTables.length > 0,
        ),
        sceneCount: plotPoints.length,
        chapterSignalText,
        allowBareColdStartOpening: hasRichProjectContextForOpening,
        ...(!hasAuthoritativePhilosophyInjection
          ? {
              creativePhilosophy: (
                creativeBriefSource as
                  | { creative_philosophy?: import('@closure/shared-contracts').CreativePhilosophy }
                  | undefined
              )?.creative_philosophy,
              phaseBudget: activePhaseBudgetForWave7,
              episodeBudget: chapterScreenwritingContract.episode,
              sceneBlueprint: activeSceneBlueprintForWave7,
            }
          : {}),
      });

      // Keep sceneExecutionContractMarkdown exclusively at top-level chapterTask to avoid truncated double injection.
      const characterCraftBlock = compileCharacterCraftAnchorsBlock({
        assetCards: normalizedAssetCards,
        presentCardIds: presentCharIds,
        onStageNames: simGate.worldSimulationSheet?.onStageCharacters,
        maxChars: 340,
      });
      const anchorTailSupplements = [
        v3Context.episodeAnchorsSupplement,
        wave7Guidance?.text,
        characterCraftBlock,
      ].filter((part): part is string => typeof part === 'string' && part.trim().length > 0);
      if (anchorTailSupplements.length > 0) {
        finalPreloadedSections = finalPreloadedSections ?? {};
        const existingAnchors = finalPreloadedSections.episodeAnchors?.trim() ?? '';
        const hasNoSpoilerDirective = existingAnchors.includes(
          STRUCTURAL_NO_SPOILER_AND_COGNITION_DIRECTIVE,
        );
        const elasticBody = hasNoSpoilerDirective
          ? existingAnchors
              .replace(STRUCTURAL_NO_SPOILER_AND_COGNITION_DIRECTIVE, '')
              .replace(/\n{3,}/g, '\n\n')
              .trim()
          : existingAnchors;
        const protectedTails = hasNoSpoilerDirective
          ? [...anchorTailSupplements, STRUCTURAL_NO_SPOILER_AND_COGNITION_DIRECTIVE]
          : anchorTailSupplements;
        const mergedAnchors = composeWithProtectedTail(
          elasticBody,
          protectedTails,
          PRELOAD_BLOCK_CHAR_QUOTAS.episodeAnchors,
        );
        if (mergedAnchors) {
          finalPreloadedSections.episodeAnchors = mergedAnchors;
        }
      }

      const chapterBrief: ChapterBrief = {
        ...baseChapterBrief,
        ...(finalPreloadedSections ? { preloadedSections: finalPreloadedSections } : {}),
        ...(simGate.worldSimulationSheet
          ? { worldSimulationSheet: simGate.worldSimulationSheet }
          : {}),
        ...(preloadResult.spatialTacticalPacket
          ? { spatialTacticalPacket: preloadResult.spatialTacticalPacket }
          : {}),
        ...(simGate.undercurrentCollisions && simGate.undercurrentCollisions.length > 0
          ? { undercurrentCollisions: simGate.undercurrentCollisions }
          : {}),
        ...(simGate.sceneAgendaSubtexts && simGate.sceneAgendaSubtexts.length > 0
          ? { sceneAgendaSubtexts: simGate.sceneAgendaSubtexts }
          : {}),
        requiredToolCheckSpecs: simGate.requiredToolCheckSpecs,
        ...(preflightWarnings.length > 0 ? { preflightStaleWarnings: preflightWarnings } : {}),
      };

      const result = chapterBriefSchema.safeParse(chapterBrief);
      if (!result.success) {
        const msg = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
        return {
          stateKey: 'chapter_brief',
          artifact: {
            error: true,
            nodeId: 'brief-compiler-node',
            message: `brief schema reject: ${msg}`,
          },
        };
      }

      const existingWritingMemory =
        run.artifacts['writing_memory'] &&
        typeof run.artifacts['writing_memory'] === 'object' &&
        !Array.isArray(run.artifacts['writing_memory'])
          ? (run.artifacts['writing_memory'] as Record<string, unknown>)
          : undefined;
      const compiledMemory = await compileWritingMemory({
        run,
        episodeId,
        brief: result.data,
        graph: sceneGraph,
      });
      const compiledHasActual = Boolean(
        compiledMemory.actual.state !== undefined ||
          compiledMemory.actual.evidence !== undefined ||
          compiledMemory.actual.domain !== undefined ||
          compiledMemory.actual.cognition !== undefined ||
          compiledMemory.actual.support !== undefined,
      );
      const existingPrefetchedWorld =
        existingWritingMemory?.prefetchedWorld &&
        typeof existingWritingMemory.prefetchedWorld === 'object' &&
        !Array.isArray(existingWritingMemory.prefetchedWorld)
          ? (existingWritingMemory.prefetchedWorld as WritingMemoryPacket['prefetchedWorld'])
          : undefined;
      const resolvedPrefetchedWorld = compiledMemory.prefetchedWorld ?? existingPrefetchedWorld;
      const writingMemory: WritingMemoryPacket = existingWritingMemory
        ? {
            ...compiledMemory,
            actual:
              !compiledHasActual &&
              existingWritingMemory.actual &&
              typeof existingWritingMemory.actual === 'object' &&
              !Array.isArray(existingWritingMemory.actual)
                ? (existingWritingMemory.actual as WritingMemoryPacket['actual'])
                : compiledMemory.actual,
            ...(!compiledHasActual && Array.isArray(existingWritingMemory.gaps)
              ? {
                  gaps: [
                    ...new Set([
                      ...(existingWritingMemory.gaps as unknown[]).filter(
                        (g): g is string => typeof g === 'string',
                      ),
                      ...compiledMemory.gaps,
                    ]),
                  ],
                }
              : {}),
            ...(resolvedPrefetchedWorld ? { prefetchedWorld: resolvedPrefetchedWorld } : {}),
          }
        : compiledMemory;
      run.artifacts['writing_memory'] = writingMemory;
      const settingsSegments = readSettingsCompileSegments(
        run.artifacts['settings_context_report'],
      );
      const compiled = applyAcpByteBudgetToCompiledReport({
        run,
        compiled: buildCompileReport(result.data, [
          ...settingsSegments,
          buildStoryPlanSegment(sceneGraph, episodeId),
          {
            name: 'writing_memory',
            token_estimate:
              estimateTextTokens(formatCompactPromptKv({ writingMemory })) +
              estimateTextTokens(`\n\n${WRITING_MEMORY_INSTRUCTIONS}`),
          },
          ...(compiledVisualEvidence && compiledVisualEvidence.mode !== 'disabled'
            ? [
                {
                  name: 'canonical_visual_evidence',
                  token_estimate: compiledVisualEvidence.totalEstimatedTokens,
                },
              ]
            : []),
        ]),
        sceneGraph,
        episodeId,
        writingMemory,
        writingMemoryInstructions: WRITING_MEMORY_INSTRUCTIONS,
      });
      const previousReport = compileReportSchema.safeParse(run.artifacts['compile_report']);
      const readContextReport = previousReport.success
        ? previousReport.data.read_context
        : undefined;
      run.artifacts['compile_report'] = {
        ...compiled.report,
        ...(readContextReport ? { read_context: readContextReport } : {}),
      };
      if (compiled.report.degraded !== undefined) {
        logger.warn(
          {
            tier: compiled.tier,
            total: compiled.report.total,
            overloaded: compiled.report.overloaded,
            actions: compiled.report.degraded.map((d) => `${d.segment}:${d.action}`).join(' | '),
          },
          'brief-compiler: 热层降级梯触发（机械异常量级或 ACP 字节预算梯）',
        );
      }
      return { stateKey: 'chapter_brief', artifact: compiled.brief };
    },
  };
}
