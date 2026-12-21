import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import type { SessionPermissionMode } from '../runtime/toolPolicy';
import { readFile } from 'node:fs/promises';
import {
  nativeChapterModelMetadata,
  NATIVE_CHAPTER_SOURCE_BASIS,
} from '../nodes/native-chapter-operation';
import path from 'node:path';
import * as yaml from 'yaml';
import { z } from 'zod';
import {
  buildChildAgentRunnerFromToolContext,
  CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY,
  createChainConsultationBudget,
  currentChainConsultationContext,
  PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY,
  readChapterConsultationMode,
  runPreWriteImportanceConsultation,
  snapshotChainConsultationBudget,
  withChainConsultationContext,
} from './chain-consultation-tools';
import { assessChapterImportance } from './batch-signals';
import { resolveAiReadinessSkipGate } from './readinessSkipChallenge';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { withProjectPersistenceAdmission } from '../agent/persistence';
import { readLeaderPersonaConfig, sanitizePersonaQuirksFromPayload } from '../prompt/leaderPersona';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import {
  CHAPTER_CHAIN_POST_WRITE_MODES,
  type ChapterChainPostWriteMode,
} from '../nodes/compactChapterChain';
import {
  UNIFIED_RETRIEVAL_TOOL_IDS,
  assembleChapterChainArtifacts,
  estimateSettingsSegments,
  foldPathForDenyOrKey,
  assertScenePlanStateUnchanged,
  hasScenePlanState,
  retainScenePlanState,
  structureOnlyProjection,
  arcAuditResultSchema,
  arcBeatSchema,
  arcRegistrySchema,
  ARC_STAGNATION_CHAPTERS,
  autoCreatedChapterFileContent,
  buildAcceptStoryDecisions,
  collectAllStoryUnits,
  buildChapterAccept,
  describeAcceptSkip,
  detectArcStagnation,
  detectUnitClosure,
  detectVolumeClosure,
  deriveArcSpan,
  estimateTextTokens,
  normalizeCreativePhilosophyArchetypes,
  normalizeStoryUnitSixSteps,
  resolveEffectivePhilosophyLens,
  parseAdjudication,
  parseDirectorInfoRelease,
  parseDirectorEmotion,
  parseDirectorAtomicEdits,
  parseDirectorStoryDecisions,
  expandAtomicEditOp,
  mergeSceneCraftBlueprint,
  sceneCraftBlueprintSchema,
  validateAtomicEditOps,
  planAutoCreateChapter,
  collectCreatedSceneIds,
  collectRelevantDecisions,
  isSceneInEpisode,
  resolveChapterIdForEpisode,
  resolveEffectiveRatingTrack,
  resolveEpisodeUnitRef,
  sceneSpanBindingSchema,
  selectWriterScenePlanForChapter,
  storyTimeCeiling,
  storyDecisionSchema,
  isWritingStyleEstablished,
  outlineDepthAxisSchema,
  resolveEpisodeIdForChapter,
  type AssetCard,
  type PreWriteCustomTableStatus,
  type PreWriteFailedCheck,
  type PreWriteValveInput,
  type PreWriteValveResult,
  type PreWriteWorkbenchDraftRef,
  type PriorDraftedChapterStatus,
  type OutlineDepthAxis,
  type AdjudicationSuggestion,
  type PreflightStaleWarning,
  type ArcAuditResult,
  type ArcBeat,
  type ArcRegistry,
  type AtomicEditProposal,
  type BriefClimaxAndTwistPlan,
  type ChapterAcceptArtifact,
  type ChapterAcceptResult,
  type ChapterAcceptSkipReason,
  type ChapterBrief,
  type ChapterChainProjectInput,
  type CharacterCardForTwistAudit,
  type DirectorInfoReleaseEntry,
  type DirectorEmotionOutput,
  type EmotionCurve,
  type EmotionPoint,
  type EpisodeOutline,
  type ForeshadowMigrationInput,
  type InfoReleaseMap,
  type NarrativePov,
  type NativeReadContext,
  type PromiseRegistry,
  type ResolvableChapter,
  type ResearchSuspension,
  type RevisionIntent,
  type SceneCraftBlueprint,
  type SceneGraph,
  type SceneGraphAction,
  type SceneNode,
  type SceneSpanBinding,
} from '@closure/shared-contracts';
import {
  compileSettingContext,
  assertBriefReady,
  briefClimaxAndTwistPlanSchema,
  chapterBriefSchema,
  computeReadiness,
  BriefNotReadyError,
  findSettingCoverageGaps,
  countCharacterCards,
  findUnanchoredCharacterProgressions,
  evaluatePreWriteReadinessValve,
} from '@closure/shared-contracts/agent-tools';
import { transformForeshadowToPromise } from '@closure/shared-contracts/server';
import { defineTool } from './define';
import {
  isStyleExemplarLibraryActive,
  readChapterPromiseProgress,
  type ChapterActualInputs,
} from '@closure/shared-contracts';
import { logger } from '../logger';
import { CHAIN_RUN_SENTINEL_NODE_ID, type ToolContext, type ToolResult } from '../types';
import { getSession } from '../agent/session';
import {
  CHAIN_RUN_ACTIVE_ERROR_PREFIX,
  deriveCheckpointPolicy,
  type RunSnapshotSummary,
} from '../contracts/run';
import {
  buildPreChapterAntiSpoilerHorizon,
  fetchWorldStateSnapshotViaTool,
  fetchCognitionSnapshotViaTool,
  fetchPresenceSignalViaTool,
} from '../nodes/world-state-query';
import {
  buildStaticOverviewAnchorsSection,
  type StaticOverviewAnchorsInput,
} from '../nodes/world-sim-precheck';
import { readAtlasDocument } from '@closure/shared-contracts/atlas';
import { compileFiveStageStyleSlot } from '../writing-rules/styleSuites';
import { writeLintChapterLedger } from '../lint/lintLedger';
import { extractJson } from '../nodes/extract-json';
import { stableStringify, WRITER_OUTPUT_KEY, isWriterOutputIncomplete } from '../nodes/writer-node';
import { resolveChapterAllowAdult } from '../nodes/multi-review-node';
import { recordStoryDeliveryReceiptBestEffort } from '../runtime/finalContextInspector';
import type { TavernSovereigntyRuntimeOptions } from '../runtime/tavernSovereignty';
import {
  LEGACY_PAUSE_STAGES_BY_NODE,
  WRITE_CHAPTER_POST_WRITE_MODE_DESCRIPTION,
  applySessionPostWriteModeArtifact,
  applySessionTavernSovereigntyArtifacts,
  briefFromChapterBriefInput,
  buildChapterChainPostWriteOptions,
  isDiscardedLegacyPause,
  parseChainRunActiveHolder,
} from './writeChapterPostWriteSupport';
import {
  attachPreWriteAdvisoryWarnings,
  buildDirectorClimaxDirectiveContext,
  buildProjectTheme,
  compileChapterStoryContext,
  loadOptionalStyleContext,
  resolveDirectorEffectiveEpisodeIds,
  resolveDirectorEpisodeOutlineContext,
  selectDirectorChapterNodes,
  trimNonEmptyScalar,
  trimNonEmptyStringList,
  type PreWriteAdvisoryWarning,
} from '../runtime/storyContextCompiler';
export { buildDirectorClimaxDirectiveContext, type PreWriteAdvisoryWarning };
import { registry } from './registry';
import { executeChainToolCall } from '../gateway';
import {
  clearPendingStorySyncDraftNotice,
  findActiveBatchRun,
  recordPendingStorySyncDraftNotice,
  upsertBatchRun,
} from './batch-state';
import { loadProjectCardSchemaSync, resolveProjectAllowAdult } from '../context/sharedStoryContext';
import {
  boundAdjudicatorVarsForAcp,
  isAdjudicatorAcpByteBudgetEnabled,
  isChapterChainAcpByteBudgetEnabled,
} from '../nodes/acpChainBudget';
import {
  extractChapterRuleOverrides,
  filterWorldMemoryForTargetChapter,
  loadDualTrackChapterRecordsSync,
  loadProjectWritingRulesSync,
  readProjectStyleMarkdownSync,
  resolveCrossChapterCanonContext,
  type CrossChapterContextResolution,
  type DualTrackMemoryEntry,
} from '../writing-rules';
import {
  applyStyleExemplarArtifactsToSession,
  filterStyleExemplarLibraryForRatingTrack,
  loadProjectStyleExemplarLibrarySync,
} from '../writing-rules/styleExemplarCompiler';

const BOM_CHAR_CODE = 0xfeff;

const writeChapterParams = z.object({
  episodeId: z.string().describe('本章目标 episode id（承载树原子，refs episode_outlines[].id）'),
  episodeRefs: z
    .array(z.string().min(1))
    .optional()
    .describe(
      '可选（M:N 合章）：本章显式挂载的多集 episodeId 列表；缺省向后兼容退回 [episodeId] 或 chapter.episodeRefs',
    ),
  chapterBrief: chapterBriefSchema
    .optional()
    .describe(
      '本章 brief 的 LLM 段（目标/参数/信息控制/节奏/禁写/情绪目标）；' +
        '关键剧情点/伏笔任务/未决决策等纯代码段由系统自动汇编，无需你填',
    ),
  sceneIds: z
    .array(z.string())
    .optional()
    .describe('可选：本章聚焦的场 id 过滤（传给 chapter_brief_input / writer_scene_plan）'),
  sceneSpanBindings: z
    .array(sceneSpanBindingSchema)
    .optional()
    .describe(
      '可选（M:N 跨章场景）：显式声明各 sceneId 在本章承担的起承合角色与序位（start|continue|close, spanPos）',
    ),
  spanFilter: z
    .union([
      z.array(z.string().min(1)),
      z.object({
        sceneIds: z.array(z.string().min(1)).optional(),
        spanRoles: z.array(z.enum(['start', 'continue', 'close'])).optional(),
      }),
    ])
    .optional()
    .describe('可选：显式筛选传给 writer_scene_plan 的场 id 列表或 { sceneIds?, spanRoles? }'),
  // 4.1 Step 4：用户工作台选章直传 chapterId（优先，绕过 episode.index→sort_order 映射推断）。
  chapterId: z
    .string()
    .optional()
    .describe(
      '可选：目标 chapter id（用户工作台选章直传，优先于 episode.index→sort_order 映射推断）',
    ),
  outlineDepth: outlineDepthAxisSchema
    .optional()
    .describe(
      '可选：大纲细度模式（skeleton 骨架模式豁免多分卷 phases，且在尚无持久化 scene_graph 场节点时以无分场降级模式放行并附带降级告警；核心冲突/目标、当前集实质节拍与主角卡仍强制必齐）',
    ),
  usesSystemPanel: z
    .boolean()
    .optional()
    .describe(
      '可选：显式指定本书是否采用系统面板/数据流金手指（为 true 时强制核验自定义系统表已定义）',
    ),
  protagonistCardId: z.string().min(1).optional().describe('可选：显式指定主角设定卡 ID'),
  povCharacterIds: z
    .array(z.string().min(1))
    .optional()
    .describe('可选：本章 POV 视点角色卡 ID 列表'),
  explicitSkippedChapters: z
    .array(z.number().int().positive())
    .optional()
    .describe('可选：作者显式确认留空跳过的章号列表'),
  enforceReadinessValve: z
    .boolean()
    .optional()
    .describe('可选：显式强制启用完整五维写前总阀门（PreWriteReadinessValve）'),
  skipReadinessValve: z
    .boolean()
    .optional()
    .describe('可选：显式豁免扩展写前总阀门（AI 首次传 true 须经二次确认挑战）'),
  skipReadinessConfirmToken: z
    .string()
    .min(1)
    .optional()
    .describe('可选：写前跳过二次确认一次性令牌'),
  skipReadinessConfirmReason: z
    .string()
    .min(1)
    .optional()
    .describe('可选：确认跳过写前就绪门禁的具体理由'),
  postWriteMode: z
    .enum(CHAPTER_CHAIN_POST_WRITE_MODES)
    .optional()
    .describe(WRITE_CHAPTER_POST_WRITE_MODE_DESCRIPTION),
});

interface PlanEscalateRawPayload {
  verdict?: unknown;
  summary?: unknown;
  findings?: unknown;
  loopLabel?: unknown;
}

/** planEscalate.findings 守性投影形态（PlanReviewFinding 对齐）。 */
interface PlanEscalateFinding {
  dimension: string;
  severity: string;
  grounding: string;
  note: string;
}

function readPlanEscalate(
  summary: RunSnapshotSummary,
): { summary: string; findings: PlanEscalateFinding[] } | null {
  const raw = (summary as { planEscalate?: PlanEscalateRawPayload }).planEscalate;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.verdict !== 'escalate') return null;
  const findings = (Array.isArray(raw.findings) ? raw.findings : []).flatMap(
    (f): PlanEscalateFinding[] => {
      if (!f || typeof f !== 'object' || Array.isArray(f)) return [];
      const o = f as Record<string, unknown>;
      if (typeof o.dimension !== 'string' || typeof o.note !== 'string') return [];
      return [
        {
          dimension: o.dimension,
          severity: typeof o.severity === 'string' ? o.severity : 'soft',
          grounding: typeof o.grounding === 'string' ? o.grounding : '',
          note: o.note,
        },
      ];
    },
  );
  return { summary: typeof raw.summary === 'string' ? raw.summary : '', findings };
}

/**
 * 读 project.yaml 并解析为链段组装所需字段（agent 直读，无 local-bff 迁移）。
 *
 * 4.1 Step 4：额外抽 `novel.chapters`（chapterId 映射目标，onAccept 闭包用 resolveChapterIdForEpisode）。
 * 返回 ChapterChainProjectInput & { novelChapters? }——assemble 用前者，onAccept 用 novelChapters + episode_outlines。
 * Story 8.2：额外抽 `outline.phases`（卷弧候选——arc-emergence-node 写时声明 volume 弧对号 phase id；
 * 本地 intersection 扩展 outlinePhases，非 ChapterChainProjectInput 字段，post-assemble 直注 artifact
 * mirror growth_curve caller-fetch 模式）。
 *
 * 防御（mirror agentPrompt.ts「degrade, don't drop」）：BOM-strip + malformed yaml → warn + 返回 null
 * （tool 报错给 leader 而非崩）。
 */
export type LoadedChainProjectInput = ChapterChainProjectInput & {
  novelChapters?: ResolvableChapter[];
  outlinePhases?: unknown[];
  outlineV2?: StaticOverviewAnchorsInput['outlineV2'];
  metaOverview?: { logline?: string; synopsis?: string };
  creativePreferences?: unknown;
  outlineMirror?: StaticOverviewAnchorsInput['outlineMirror'];
  pacingCurve?: unknown;
  storyMemoryRaw?: string;
  arcRegistry?: ArcRegistry;
  fieldMetadata?: Record<string, { version?: number }>;
};

export interface ProjectedCharacterGraphEdge {
  edgeId?: string;
  from: string;
  to: string;
  fromActorId: string;
  toActorId: string;
  relationType?: string;
  type?: string;
  source: 'relationship_graph';
  track: 'authored';
  status?: string;
}

/**
 * 将 project.yaml 的 relationship_graph 投影为 mention-ledger-node / brief-compiler-node 可直接消费的
 * 有效关系边清单（解析 node.id -> assetCardId，剔除缺端点的脏边）。
 */
export function projectCharacterGraphEdges(
  relationshipGraph: unknown,
): ProjectedCharacterGraphEdge[] {
  if (
    !relationshipGraph ||
    typeof relationshipGraph !== 'object' ||
    Array.isArray(relationshipGraph)
  ) {
    return [];
  }
  const graphObj = relationshipGraph as { nodes?: unknown; edges?: unknown };
  const nodeIdToCardId = new Map<string, string>();
  if (Array.isArray(graphObj.nodes)) {
    for (const rawNode of graphObj.nodes) {
      if (!rawNode || typeof rawNode !== 'object') continue;
      const n = rawNode as { id?: unknown; assetCardId?: unknown };
      const nodeId = typeof n.id === 'string' ? n.id.trim() : '';
      const cardId = typeof n.assetCardId === 'string' ? n.assetCardId.trim() : '';
      if (nodeId && cardId) {
        nodeIdToCardId.set(nodeId, cardId);
      }
    }
  }
  if (!Array.isArray(graphObj.edges)) return [];
  const edges: ProjectedCharacterGraphEdge[] = [];
  for (const rawEdge of graphObj.edges) {
    if (!rawEdge || typeof rawEdge !== 'object') continue;
    const e = rawEdge as {
      id?: unknown;
      from?: unknown;
      to?: unknown;
      fromCardId?: unknown;
      toCardId?: unknown;
      relationType?: unknown;
      type?: unknown;
      status?: unknown;
    };
    const rawFrom =
      typeof e.fromCardId === 'string' && e.fromCardId.trim()
        ? e.fromCardId.trim()
        : typeof e.from === 'string'
          ? e.from.trim()
          : '';
    const rawTo =
      typeof e.toCardId === 'string' && e.toCardId.trim()
        ? e.toCardId.trim()
        : typeof e.to === 'string'
          ? e.to.trim()
          : '';
    if (!rawFrom || !rawTo) continue;
    const fromActorId = nodeIdToCardId.get(rawFrom) ?? rawFrom;
    const toActorId = nodeIdToCardId.get(rawTo) ?? rawTo;
    const relType =
      typeof e.relationType === 'string' && e.relationType.trim()
        ? e.relationType.trim()
        : typeof e.type === 'string' && e.type.trim()
          ? e.type.trim()
          : undefined;
    edges.push({
      ...(typeof e.id === 'string' && e.id.trim() ? { edgeId: e.id.trim() } : {}),
      from: fromActorId,
      to: toActorId,
      fromActorId,
      toActorId,
      ...(relType ? { relationType: relType, type: relType } : {}),
      source: 'relationship_graph',
      track: 'authored',
      ...(typeof e.status === 'string' && e.status.trim() ? { status: e.status.trim() } : {}),
    });
  }
  return edges;
}

/**
 * 五态权限落盘对等单源判定（WS-2）：
 * 对 Director 规划落盘与 E9 applyStorySyncFeedback，execution（已获本轮工作台授权）与 auto 具备完全一致的直落许可。
 */
export function isAuthorizedDirectWriteMode(permissionMode: SessionPermissionMode): boolean {
  return permissionMode === 'execution' || permissionMode === 'auto';
}

export async function loadChainProjectInput(
  projectPath: string,
  frozenProject?: Readonly<Record<string, unknown>>,
): Promise<LoadedChainProjectInput | null> {
  let parsed: unknown = frozenProject;
  if (frozenProject === undefined) {
    const filePath = path.join(projectPath, 'project.yaml');
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), projectPath },
        'write_chapter: project.yaml unreadable',
      );
      return null;
    }

    const bomStripped = raw.charCodeAt(0) === BOM_CHAR_CODE ? raw.slice(1) : raw;
    try {
      parsed = yaml.parse(bomStripped);
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), projectPath },
        'write_chapter: project.yaml malformed yaml',
      );
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const obj = parsed as Record<string, unknown>;
  // 只抽链段组装所需字段；透传给 assembleChapterChainArtifacts（其内部 safeParse scene_graph / promise_registry）。
  const input: ChapterChainProjectInput & {
    novelChapters?: ResolvableChapter[];
    outlinePhases?: unknown[];
    outlineV2?: StaticOverviewAnchorsInput['outlineV2'];
    metaOverview?: { logline?: string; synopsis?: string };
    creativePreferences?: unknown;
    outlineMirror?: StaticOverviewAnchorsInput['outlineMirror'];
    pacingCurve?: unknown;
    storyMemoryRaw?: string;
    arcRegistry?: ArcRegistry;
  } = {};
  if (obj.creative_brief && typeof obj.creative_brief === 'object')
    input.creative_brief = obj.creative_brief as ChapterChainProjectInput['creative_brief'];
  if (obj.world_setting && typeof obj.world_setting === 'object')
    input.world_setting = obj.world_setting as ChapterChainProjectInput['world_setting'];
  if (Array.isArray(obj.asset_cards))
    input.asset_cards = obj.asset_cards as ChapterChainProjectInput['asset_cards'];
  if (
    obj.relationship_graph &&
    typeof obj.relationship_graph === 'object' &&
    !Array.isArray(obj.relationship_graph)
  ) {
    input.relationship_graph =
      obj.relationship_graph as ChapterChainProjectInput['relationship_graph'];
  }
  if (obj.scene_graph && typeof obj.scene_graph === 'object')
    input.scene_graph = obj.scene_graph as ChapterChainProjectInput['scene_graph'];
  if (obj.promise_registry && typeof obj.promise_registry === 'object') {
    input.promise_registry = obj.promise_registry as ChapterChainProjectInput['promise_registry'];
  } else if (obj.foreshadow_registry && typeof obj.foreshadow_registry === 'object') {
    input.promise_registry = transformForeshadowToPromise(
      obj.foreshadow_registry as ForeshadowMigrationInput,
    );
  }
  if (obj.info_release_map && typeof obj.info_release_map === 'object') {
    input.info_release_map = obj.info_release_map as ChapterChainProjectInput['info_release_map'];
  }
  if (obj.emotion_curve && typeof obj.emotion_curve === 'object') {
    input.emotion_curve = obj.emotion_curve as ChapterChainProjectInput['emotion_curve'];
  }
  if (obj.growth_curve !== undefined) {
    input.growth_curve = obj.growth_curve;
  }
  if (obj.meta && typeof obj.meta === 'object') {
    const meta = obj.meta as { theme?: unknown; logline?: unknown; synopsis?: unknown };
    if (typeof meta.theme === 'string' && meta.theme.length > 0) {
      input.project_theme = meta.theme;
    }
    const logline =
      typeof meta.logline === 'string' && meta.logline.trim() ? meta.logline.trim() : undefined;
    const synopsis =
      typeof meta.synopsis === 'string' && meta.synopsis.trim() ? meta.synopsis.trim() : undefined;
    if (logline || synopsis) {
      input.metaOverview = { ...(logline ? { logline } : {}), ...(synopsis ? { synopsis } : {}) };
    }
  }
  if (obj.creative_preferences && typeof obj.creative_preferences === 'object') {
    input.creativePreferences = obj.creative_preferences;
  }
  if (obj.pacing_curve && typeof obj.pacing_curve === 'object') {
    input.pacingCurve = obj.pacing_curve;
  }
  if (Array.isArray(obj.episode_outlines))
    input.episode_outlines = obj.episode_outlines as ChapterChainProjectInput['episode_outlines'];
  const rawOutline = obj.outline_v2 ?? obj.outline;
  if (rawOutline && typeof rawOutline === 'object') {
    const outline = rawOutline as {
      main_goal?: unknown;
      major_turning_points?: unknown;
      phases?: unknown;
      story_units?: unknown;
      central_conflict?: unknown;
      opening_anchor?: unknown;
      ending_anchor?: unknown;
      ending_direction?: unknown;
    };
    if (Array.isArray(outline.phases)) {
      input.outlinePhases = outline.phases;
    }
    const outlineV2: NonNullable<StaticOverviewAnchorsInput['outlineV2']> = {};
    if (typeof outline.main_goal === 'string' && outline.main_goal.trim()) {
      outlineV2.main_goal = outline.main_goal.trim();
    }
    if (Array.isArray(outline.major_turning_points) && outline.major_turning_points.length > 0) {
      outlineV2.major_turning_points = outline.major_turning_points as NonNullable<
        StaticOverviewAnchorsInput['outlineV2']
      >['major_turning_points'];
    }
    if (Array.isArray(outline.phases) && outline.phases.length > 0) {
      outlineV2.phases = outline.phases as NonNullable<
        StaticOverviewAnchorsInput['outlineV2']
      >['phases'];
    }
    if (Array.isArray(outline.story_units) && outline.story_units.length > 0) {
      outlineV2.story_units = outline.story_units as NonNullable<
        StaticOverviewAnchorsInput['outlineV2']
      >['story_units'];
    }
    const mirror: NonNullable<StaticOverviewAnchorsInput['outlineMirror']> = {};
    if (typeof outline.central_conflict === 'string' && outline.central_conflict.trim()) {
      mirror.central_conflict = outline.central_conflict.trim();
      outlineV2.central_conflict = mirror.central_conflict;
    }
    if (outline.opening_anchor && typeof outline.opening_anchor === 'object') {
      mirror.opening_anchor = outline.opening_anchor as NonNullable<
        StaticOverviewAnchorsInput['outlineMirror']
      >['opening_anchor'];
    }
    if (outline.ending_anchor && typeof outline.ending_anchor === 'object') {
      mirror.ending_anchor = outline.ending_anchor as NonNullable<
        StaticOverviewAnchorsInput['outlineMirror']
      >['ending_anchor'];
    }
    if (typeof outline.ending_direction === 'string' && outline.ending_direction.trim()) {
      mirror.ending_direction = outline.ending_direction.trim();
      outlineV2.ending_direction = mirror.ending_direction;
    }
    if (Object.keys(outlineV2).length > 0) {
      input.outlineV2 = outlineV2;
    }
    if (Object.keys(mirror).length > 0) {
      input.outlineMirror = mirror;
    }
  }
  if (frozenProject === undefined) {
    const memoryPath = path.join(projectPath, 'story-memory.yaml');
    if (existsSync(memoryPath)) {
      try {
        const memRaw = readFileSync(memoryPath, 'utf-8').trim();
        if (memRaw.length > 0) {
          input.storyMemoryRaw = memRaw;
        }
      } catch {
        // ignore unreadable story-memory.yaml
      }
    }
  }
  if (obj.novel && typeof obj.novel === 'object') {
    const novel = obj.novel as Record<string, unknown>;
    if (Array.isArray(novel.story_decisions)) {
      input.story_decisions = novel.story_decisions as ChapterChainProjectInput['story_decisions'];
    }
    if (Array.isArray(novel.chapters)) {
      input.novelChapters = novel.chapters as ResolvableChapter[];
    }
  }
  if (obj.arc_registry && typeof obj.arc_registry === 'object') {
    const parsedArcRegistry = arcRegistrySchema.safeParse(obj.arc_registry);
    if (parsedArcRegistry.success) {
      input.arcRegistry = parsedArcRegistry.data;
    }
  }
  if (
    obj.field_metadata &&
    typeof obj.field_metadata === 'object' &&
    !Array.isArray(obj.field_metadata)
  )
    (input as LoadedChainProjectInput).fieldMetadata = obj.field_metadata as Record<
      string,
      { version?: number }
    >;
  (input as unknown as Record<string, unknown>)['native_chapter_project_snapshot'] =
    structuredClone(obj);
  return input;
}

/**
 * 派发零工具单轮裁决器子 agent（adjudicator-agent），任何失败优雅返回 null 不破链。
 * 可选 `arcContext` 仅在弧审灰区升级时注入；ACP 模式下自动裁剪超长参数防撞单发上限。
 */
async function dispatchAdjudicator(
  summary: RunSnapshotSummary,
  chapterBrief: ChapterBrief | undefined,
  ctx: ToolContext,
  initialArtifacts: Record<string, unknown>,
  arcContext?: string,
  sceneExecutionContractMarkdown?: string,
  adjudicatorRun?: Parameters<typeof isAdjudicatorAcpByteBudgetEnabled>[0],
): Promise<AdjudicationSuggestion | null> {
  if (!ctx.skillExecutor?.runAgentWithExplicitSystem) return null;

  const allDecisions = (
    (initialArtifacts['story_decisions'] as unknown[] | undefined) ?? []
  ).flatMap((d) => {
    const r = storyDecisionSchema.safeParse(d);
    return r.success ? [r.data] : [];
  });
  const relevantDecisions = [
    ...collectRelevantDecisions(allDecisions, {
      status: 'decided',
      newestFirst: true,
      includeEpisodeScoped: true,
    }).slice(0, 8),
    ...collectRelevantDecisions(allDecisions, {
      status: 'open',
      newestFirst: true,
      includeEpisodeScoped: true,
    }).slice(0, 4),
  ];
  const existingDecisions = formatCompactPromptKv(
    relevantDecisions.map((d) => ({
      id: d.id,
      summary: d.summary,
      status: d.status,
      reason: d.reason,
    })),
  );

  const effectiveContractMarkdown =
    typeof sceneExecutionContractMarkdown === 'string' &&
    sceneExecutionContractMarkdown.trim().length > 0
      ? sceneExecutionContractMarkdown.trim()
      : typeof initialArtifacts['scene_execution_contract_markdown'] === 'string' &&
          initialArtifacts['scene_execution_contract_markdown'].trim().length > 0
        ? initialArtifacts['scene_execution_contract_markdown'].trim()
        : '';
  const adjudicatorBriefPayload = effectiveContractMarkdown
    ? {
        ...(chapterBrief ?? {}),
        sceneExecutionContract: effectiveContractMarkdown,
      }
    : (chapterBrief ?? {});

  const vars = boundAdjudicatorVarsForAcp(
    {
      chapterBrief: formatCompactPromptKv(adjudicatorBriefPayload),
      draftText: summary.draftText ?? '',
      escalateFindings: formatCompactPromptKv(summary.escalateFindings ?? []),
      existingDecisions,
      arcContext: arcContext ?? '',
    },
    isAdjudicatorAcpByteBudgetEnabled(adjudicatorRun, initialArtifacts),
  );

  try {
    const result = await ctx.skillExecutor.runAgentWithExplicitSystem(
      ctx.sessionId,
      'adjudicator-agent',
      vars,
      {
        abort: ctx.abort,
        ...(ctx.spawnDepth !== undefined ? { spawnDepth: ctx.spawnDepth } : {}),
        ...(ctx.emitChildEvent ? { emitChildEvent: ctx.emitChildEvent } : {}), // R2 #3 二段：child 事件透传
        allowedTools: [],
        maxRounds: 1,
      },
    );
    return parseAdjudication(result.content);
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'write_chapter: adjudicator dispatch failed → graceful skip adjudication block',
    );
    return null;
  }
}

/** 上一章三段 feedback payload（deserialize 后的链段 artifact；undefined 字段 = 上章无该 artifact 记录）。 */
interface PrevEpisodeFeedback {
  /** review.latest payload（Director 重规划段读作 auditFindings）。 */
  auditFindings?: Record<string, unknown>;
  /** emotion_verify_result payload（Director 情绪反馈段读作 emotionVerifyFeedback）。 */
  emotionVerifyFeedback?: Record<string, unknown>;
  /** completeness_verify_result payload（Director 完整性反馈段读作 completenessFeedback）。 */
  completenessFeedback?: Record<string, unknown>;
  /** arc_audit / arc_audit_result payload（Director 弧审反馈段读作 arcFeedback）。 */
  arcAuditFeedback?: Record<string, unknown>;
}

/**
 * 经 feedback_ledger_read builtin 读单 episode 全 key 的 feedback 记录（mirror fetchWorldPatchesViaTool）。
 *
 * @param projectPath    项目路径（handler 从此解析 projectId 5 位，mirror query_world_slice）。
 * @param prevEpisodeId  上一章 episode id（caller 从 episode_outlines index-1 推导）。
 * @returns              三字段 feedback payload；undefined = 工具未注册/调用失败（caller 降级空串）。
 */
async function fetchPrevEpisodeFeedback(
  projectPath: string,
  prevEpisodeId: string,
): Promise<PrevEpisodeFeedback | undefined> {
  const tool = registry.get('feedback_ledger_read');
  if (!tool) {
    // 测试环境 registry 空 / 未 registerBuiltinTools → graceful undefined（caller 降级空串，Director 照常规划）。
    return undefined;
  }
  try {
    const result = await executeChainToolCall({
      tool,
      toolId: 'feedback_ledger_read',
      params: { episodeId: prevEpisodeId },
      ctx: {
        // feedback_ledger_read handler 仅用 projectDir（resolveProjectId），sessionId 走 toolExecution 通道不读；
        // 此处同 fetchWorldPatchesViaTool 传空串 placeholder（handler 忽略）。
        sessionId: '',
        projectPath,
        abort: new AbortController().signal,
      },
    });
    const entries = (result.metadata as { entries?: unknown } | undefined)?.entries;
    if (!Array.isArray(entries)) return undefined;
    // 按 artifactKey 抽 payload（逐条守性校验，mirror fetchWorldPatchesViaTool patches 抽取）。
    // artifactKey → feedback var 名映射（FEEDBACK_LEDGER_ARTIFACT_KEYS 源）：
    //   'review.latest' → auditFindings / 'emotion_verify_result' → emotionVerifyFeedback /
    //   'completeness_verify_result' → completenessFeedback。
    const payloadByKey = new Map<string, Record<string, unknown>>();
    for (const e of entries) {
      if (!e || typeof e !== 'object') continue;
      const entry = e as { artifactKey?: unknown; payload?: unknown; corruptPayload?: unknown };
      if (entry.corruptPayload === true) {
        logger.warn(
          { artifactKey: entry.artifactKey },
          'fetchPrevEpisodeFeedback: ledger payload corrupt (bad JSON) → skip (treat as empty)',
        );
        continue;
      }
      if (typeof entry.artifactKey !== 'string') continue;
      if (!entry.payload || typeof entry.payload !== 'object' || Array.isArray(entry.payload))
        continue;
      payloadByKey.set(entry.artifactKey, entry.payload as Record<string, unknown>);
    }
    const feedback: PrevEpisodeFeedback = {};
    const reviewPayload = payloadByKey.get('review.latest');
    if (reviewPayload) feedback.auditFindings = reviewPayload;
    const emotionPayload = payloadByKey.get('emotion_verify_result');
    if (emotionPayload) feedback.emotionVerifyFeedback = emotionPayload;
    const completenessPayload = payloadByKey.get('completeness_verify_result');
    if (completenessPayload) feedback.completenessFeedback = completenessPayload;
    const arcPayload = payloadByKey.get('arc_audit') ?? payloadByKey.get('arc_audit_result');
    if (arcPayload) feedback.arcAuditFeedback = arcPayload;
    return feedback;
  } catch (err) {
    // IPC 失败 / project 未注册 / handler 抛 → graceful undefined（caller 降级空串，不崩 chain）。
    logger.warn(
      { projectPath, prevEpisodeId, err: err instanceof Error ? err.message : String(err) },
      'fetchPrevEpisodeFeedback: feedback_ledger_read failed → graceful undefined',
    );
    return undefined;
  }
}

/**
 * 解析上一章 episodeId + 读 feedback ledger（design §2.2 / interface-contracts 外键 index convention）。
 *
 * 上章 = episode_outlines 中 index = 本章 index - 1 的 episode。**真实存在查找**（find by index），非数组位置
 * 假设（`episodeOutlines[currentIndex - 1]`）——interface-contracts「外键 index 不保证连续」convention：
 * 删章留 gap / 1-based / 重编号都可能，数组位置假设会误读错章。gap 时 find 返 undefined → 无上章 → 空串
 * （诚实，非误读错章）。
 *
 * @returns 三字段 feedback payload；undefined = 无上章 / 工具未注册 / 读失败（caller 降级空串，零回归）。
 */
async function resolvePrevEpisodeFeedback(
  episodeId: string,
  episodeOutlines: ChapterChainProjectInput['episode_outlines'],
  projectPath: string,
): Promise<PrevEpisodeFeedback | undefined> {
  if (!Array.isArray(episodeOutlines) || episodeOutlines.length === 0) return undefined;
  const currentOutline = episodeOutlines.find((e) => e?.id === episodeId);
  const currentIndex = currentOutline?.index;
  // 第一章（index=0）/ index 缺 / index 非数 → 无上章（不调 ledger read，免无谓 IPC）。
  if (typeof currentIndex !== 'number' || currentIndex <= 0) return undefined;
  // 上章 = index === currentIndex - 1（真实存在查找，非数组位置——gap 时 find 返 undefined → 无上章 → 空串零回归）。
  const prevEpisodeId = episodeOutlines.find(
    (e) => typeof e?.index === 'number' && e.index === currentIndex - 1,
  )?.id;
  if (!prevEpisodeId) return undefined;
  return fetchPrevEpisodeFeedback(projectPath, prevEpisodeId);
}

/**
 * Story 7.4：从 review.latest payload 抽 block+warn findings 格式化给 Director（auditFindings var）。
 *
 * mirror chainRunner extractEscalateFindings 哲学（drop info 噪声 + grounding 硬要求 quote/location/explanation），
 * 附 dimension name 供 Director 知 finding 归属维（判「哪个 finding 值得结构编辑」参考）。Director 重规划段需全量
 * 结构问题（非仅灰区）——block+warn 给 Director 判哪个值得原子操作修复，info 噪声丢。
 *
 * 范式判据：纯机械投影（过滤 + 字段抽取），不判「值不值得」（归 Director LLM）。
 */
function formatAuditFindingsFromReview(payload: Record<string, unknown> | undefined): string {
  if (!payload) return '';
  const dimensions = payload.dimensions;
  if (!Array.isArray(dimensions)) return '';
  const findings: Array<Record<string, unknown>> = [];
  for (const dim of dimensions) {
    if (!dim || typeof dim !== 'object') continue;
    const d = dim as { name?: unknown; findings?: unknown };
    if (!Array.isArray(d.findings)) continue;
    for (const f of d.findings) {
      if (!f || typeof f !== 'object') continue;
      const finding = f as {
        severity?: unknown;
        quote?: unknown;
        location?: unknown;
        explanation?: unknown;
        subClass?: unknown;
      };
      if (finding.severity !== 'block' && finding.severity !== 'warn') continue; // drop info 噪声
      const quote = typeof finding.quote === 'string' ? finding.quote : '';
      const location = typeof finding.location === 'string' ? finding.location : '';
      const explanation = typeof finding.explanation === 'string' ? finding.explanation : '';
      if (!quote || !location || !explanation) continue; // grounding 硬要求（mirror extractEscalateFindings CR-Edge-6）
      const entry: Record<string, unknown> = {
        dimension: typeof d.name === 'string' ? d.name : '',
        severity: finding.severity,
        quote,
        location,
        explanation,
      };
      if (typeof finding.subClass === 'string') entry.subClass = finding.subClass;
      findings.push(entry);
    }
  }
  return findings.length > 0 ? formatCompactPromptKv(findings) : '';
}

/**
 * Story 7.4：从 emotion_verify_result payload 格式化给 Director（emotionVerifyFeedback var）。
 *
 * Director 情绪反馈段期望「flag 列表」（director-agent.yaml）+ adjustedSetpoints（emotion-verify schema 注「反哺下一轮
 * Director」）。抽 {flags, adjustedSetpoints?, degraded?}——drop characterArcs/readerTopology.directions 噪声
 * （Director 只需 flag 知方向 + setpoints 反哺，逐角色弧 metric 是统计细节非规划所需）。
 *
 * 范式判据：纯机械字段抽取，不判语义。无 flag 且无 setpoint → 空串（Director 照常规划，无信号需调整）。
 */
function formatEmotionVerifyFeedback(payload: Record<string, unknown> | undefined): string {
  if (!payload) return '';
  const flagsRaw = payload.flags;
  const flags = Array.isArray(flagsRaw)
    ? flagsRaw.filter((f): f is string => typeof f === 'string')
    : [];
  const setpointsRaw = payload.adjustedSetpoints;
  const adjustedSetpoints = Array.isArray(setpointsRaw)
    ? setpointsRaw.filter(
        (s): s is Record<string, unknown> =>
          typeof s === 'object' && s !== null && !Array.isArray(s),
      )
    : [];
  if (flags.length === 0 && adjustedSetpoints.length === 0) return '';
  const out: Record<string, unknown> = { flags };
  if (adjustedSetpoints.length > 0) out.adjustedSetpoints = adjustedSetpoints;
  if (typeof payload.degraded === 'boolean') out.degraded = payload.degraded;
  const topo = payload.readerTopology;
  if (topo && typeof topo === 'object' && !Array.isArray(topo)) {
    const t = topo as Record<string, unknown>;
    const dualAxisMetrics: Record<string, unknown> = {};
    for (const k of [
      'maxConsecutiveClimaxRise',
      'maxConsecutiveDualFlat',
      'maxConsecutiveSuppression',
      'unearnedPayoffDetected',
      'underReleasedPayoffDetected',
      'overSuppressionDetected',
      'compressionReboundDetected',
    ] as const) {
      if (t[k] !== undefined) dualAxisMetrics[k] = t[k];
    }
    if (Object.keys(dualAxisMetrics).length > 0) {
      out.readerTopologySummary = dualAxisMetrics;
    }
    if (
      t.reservoirState &&
      typeof t.reservoirState === 'object' &&
      !Array.isArray(t.reservoirState)
    ) {
      const rs = t.reservoirState as Record<string, unknown>;
      const reservoirSummary: Record<string, unknown> = {};
      for (const rk of [
        'reservoirDepth',
        'compressionSpan',
        'hopeSparkPresent',
        'consecutiveSuppressionChapters',
        'consecutiveClimaxChapters',
        'lastUnitId',
      ] as const) {
        if (rs[rk] !== undefined) reservoirSummary[rk] = rs[rk];
      }
      if (Object.keys(reservoirSummary).length > 0) {
        out.reservoirState = reservoirSummary;
      }
    }
  }
  return formatCompactPromptKv(out);
}

/**
 * Story 7.4：从 completeness_verify_result payload 格式化给 Director（completenessFeedback var）。
 *
 * Director 完整性反馈段期望「finding 列表 + suggestedFix」（director-agent.yaml）。抽 findings 全量——每条带
 * category/verdict/entityId/entityLabel/quote/location/explanation/suggestedFix（completeness-candidates.ts schema）。
 *
 * 范式判据：纯机械字段抽取（per-element 守性 filter），不判语义。无 finding → 空串。
 */
function formatCompletenessFeedback(payload: Record<string, unknown> | undefined): string {
  if (!payload) return '';
  const findingsRaw = payload.findings;
  const findings = Array.isArray(findingsRaw)
    ? findingsRaw.filter(
        (f): f is Record<string, unknown> =>
          typeof f === 'object' && f !== null && !Array.isArray(f),
      )
    : [];
  if (findings.length === 0) return '';
  return formatCompactPromptKv(findings);
}

// ── Arc lifecycle post-settle: trigger, parse, retain unverified history and author diagnostics ──
//
// 范式判据（ADR-3 / creative-vs-mechanical）：
// - 纯代码（本块）：关口判定（detectVolumeClosure 集合查询）/ 停滞检测（detectArcStagnation 计数）/
//   span 派生（deriveArcSpan min/max）/ findings 诊断投影。
// - LLM（arc-audit-agent）：通读审判（卷摘要 + 六维 findings）+ route 三档分类（defect/deviation/gray
//   是语义判断非规则，design §5）。
// - Native completed-input proof is missing. All three route labels remain
//   author diagnostics; they do not authorize decisions, adjudication, feedback
//   projection or treating a stagnation window as already audited.
//
// graceful（mirror adjudicator D5）：dispatch/parse 失败 → warn + 文案告知（不假 pass 不破链）。
// 串行纪律（feedback-api-concurrency-no-parallel）：停滞弧逐个 for-await 派发，不并行。
//
// 经 registry builtin（query_arc / record_arc_audit → toolExecution IPC → shell
// arcLedgerHandlers），非直连 db（agent 包无 db 访问，守 module-boundaries，mirror feedback_ledger_read）。

// The current backend can retain audit history but cannot reopen the native
// completed input that produced it. Stored rows/qualified flags therefore do
// not supply machine feedback, prior summaries or stagnation completion here.
// Re-enable those consumers only with the original native completed-input seam.

/**
 * 经 query_arc builtin 取全量弧节拍（关口 span 派生 + 停滞检测输入）。graceful：工具未注册/失败 →
 * undefined（caller 跳过弧审 post-settle——无 beats 无法判关口/停滞，不假跑）。
 */
async function fetchArcBeatsViaTool(
  ctx: ToolContext,
  narrow?: { arcRef?: string },
): Promise<ArcBeat[] | undefined> {
  ctx.abort.throwIfAborted();
  const tool = registry.get('query_arc');
  if (!tool) return undefined;
  try {
    const result = await executeChainToolCall({
      tool,
      toolId: 'query_arc',
      params: narrow?.arcRef !== undefined ? { arcRef: narrow.arcRef } : {},
      ctx: {
        sessionId: ctx.sessionId,
        projectPath: ctx.projectPath,
        abort: ctx.abort,
        ...(ctx.nativeTurnReference ? { nativeTurnReference: ctx.nativeTurnReference } : {}),
        ...(ctx.readContext ? { readContext: ctx.readContext } : {}),
      },
    });
    ctx.abort.throwIfAborted();
    const meta = result.metadata as { beats?: unknown } | undefined;
    if (!meta || !Array.isArray(meta.beats)) return undefined;
    return meta.beats.flatMap((b) => {
      const parsed = arcBeatSchema.safeParse(b);
      return parsed.success ? [parsed.data] : [];
    });
  } catch (err) {
    ctx.abort.throwIfAborted();
    logger.warn(
      { projectPath: ctx.projectPath, err: err instanceof Error ? err.message : String(err) },
      'fetchArcBeatsViaTool: query_arc failed → graceful undefined',
    );
    return undefined;
  }
}

/** arc_audit 输出 content schema（arcRef/arcKind/span 机械字段 caller 派生后覆写，不信 LLM 回显——mirror 7.1 F2）。 */
const ARC_AUDIT_CONTENT_SCHEMA = arcAuditResultSchema.omit({
  arcRef: true,
  arcKind: true,
  span: true,
});

/**
 * 解析 arc-audit-agent 输出（extractJson 三路径鲁棒 mirror 4.5 P2 + safeParse + 机械字段覆写）。
 * parse 失败 / schema 违 → null（caller graceful 告知，不假 pass）。
 */
export function parseArcAuditOutput(
  content: string,
  derived: {
    arcRef: string;
    arcKind: 'volume' | 'line' | 'growth' | 'unit';
    span: { fromEpisodeIndex: number; toEpisodeIndex: number };
  },
): ArcAuditResult | null {
  let root: unknown;
  try {
    root = JSON.parse(extractJson(content));
  } catch {
    return null;
  }
  const parsed = ARC_AUDIT_CONTENT_SCHEMA.safeParse(root);
  if (!parsed.success) return null;
  return { ...parsed.data, arcRef: derived.arcRef, arcKind: derived.arcKind, span: derived.span };
}

/** 本章 episodeIndex 解析（真实存在查找 by id，mirror resolvePrevEpisodeFeedback 外键 convention）。 */
function resolveCurrentEpisodeIndex(
  episodeOutlines: ChapterChainProjectInput['episode_outlines'],
  episodeId: string,
): number | undefined {
  if (!Array.isArray(episodeOutlines)) return undefined;
  const current = episodeOutlines.find((e) => e?.id === episodeId);
  return typeof current?.index === 'number' ? current.index : undefined;
}

/**
 * 构造 arc-audit-agent 的 arcContext var（弧结构 + 章清单 JSON，design §2 输入上下文）。纯机械投影——
 * volume 弧附 phase 结构（goal/climax/hook 对照判挣得）/ unit 弧附 StoryUnit 六步结构（Wave 8 P0-08）/
 * line 弧附 line 结构（mice_type/convergence_target）/ growth 弧附 characterId（`growth:<id>` 前缀剥离——
 * 角色卡详情 agent 可经既有读工具自查）；章清单 = span 区间 episodes（id/index/title，导航 + 通读范围）。
 */
function buildArcAuditContext(args: {
  arcRef: string;
  arcKind: 'volume' | 'line' | 'growth' | 'unit';
  span: { fromEpisodeIndex: number; toEpisodeIndex: number };
  episodeOutlines: ChapterChainProjectInput['episode_outlines'];
  sceneGraph: SceneGraph | undefined;
  outlinePhases: unknown;
  storyUnits?: unknown;
  chaptersSinceLastBeat?: number;
}): string {
  const chapterList = (Array.isArray(args.episodeOutlines) ? args.episodeOutlines : [])
    .filter(
      (e) =>
        typeof e?.index === 'number' &&
        e.index >= args.span.fromEpisodeIndex &&
        e.index <= args.span.toEpisodeIndex,
    )
    .map((e) => ({ id: e.id, index: e.index, title: e.title }));
  const structure =
    args.arcKind === 'volume'
      ? {
          phase:
            (Array.isArray(args.outlinePhases) ? args.outlinePhases : []).find(
              (p) => p && typeof p === 'object' && (p as { id?: unknown }).id === args.arcRef,
            ) ?? null,
        }
      : args.arcKind === 'unit'
        ? {
            unit:
              collectAllStoryUnits({
                phases: Array.isArray(args.outlinePhases)
                  ? (args.outlinePhases as ReadonlyArray<{
                      id?: string;
                      story_units?: ReadonlyArray<Record<string, unknown>>;
                    }>)
                  : undefined,
                story_units: Array.isArray(args.storyUnits)
                  ? (args.storyUnits as ReadonlyArray<Record<string, unknown>>)
                  : undefined,
              }).find((u) => u.id === args.arcRef) ?? null,
          }
        : args.arcKind === 'growth'
          ? {
              characterId: args.arcRef.startsWith('growth:')
                ? args.arcRef.slice('growth:'.length)
                : args.arcRef,
            }
          : {
              line:
                args.sceneGraph?.lines.find(
                  (l) => l && typeof l === 'object' && l.id === args.arcRef,
                ) ?? null,
            };
  return formatCompactPromptKv({
    auditTarget: {
      arcRef: args.arcRef,
      arcKind: args.arcKind,
      span: args.span,
      ...(args.chaptersSinceLastBeat !== undefined
        ? { chaptersSinceLastBeat: args.chaptersSinceLastBeat }
        : {}),
    },
    structure,
    chapterList,
  });
}

/**
 * 派发 arc-audit-agent（AGENT-009 长程连贯 owner，runAgentWithExplicitSystem，await mirror adjudicator）。
 * Read tools only, including author-reference history. Until the original
 * native completed input can be qualified, no session mode grants this audit
 * child story_decisions_update, and history is not folded into its input.
 * graceful：skillExecutor 缺 / dispatch 抛 / parse 失败 → null（caller 文案告知不假 pass）。
 */
async function dispatchArcAudit(args: {
  ctx: ToolContext;
  auditKind: 'closure' | 'stagnation';
  arcRef: string;
  arcKind: 'volume' | 'line' | 'growth' | 'unit';
  span: { fromEpisodeIndex: number; toEpisodeIndex: number };
  arcContext: string;
  requirement: string;
}): Promise<{
  result: ArcAuditResult;
  locator?: import('@closure/shared-contracts').PiNativeCompletedArcAuditLocator;
} | null> {
  args.ctx.abort.throwIfAborted();
  const skillExecutor = args.ctx.skillExecutor;
  if (!skillExecutor?.runAgentWithExplicitSystem) return null;

  const vars: Record<string, string> = {
    arcContext: args.arcContext,
    priorSummaries: '（历史弧审缺少原生完成输入证明，不作为本次判定依据。）',
    requirement: `${args.requirement}（本次只返回待作者核实的诊断草稿；不得登记创作决策或声称来源资格已核实。）`,
  };

  try {
    const result = await skillExecutor.runAgentWithExplicitSystem(
      args.ctx.sessionId,
      'arc-audit-agent',
      vars,
      {
        abort: args.ctx.abort,
        ...(args.ctx.spawnDepth !== undefined ? { spawnDepth: args.ctx.spawnDepth } : {}),
        ...(args.ctx.emitChildEvent ? { emitChildEvent: args.ctx.emitChildEvent } : {}), // R2 #3 二段：child 事件透传
        allowedTools: [...UNIFIED_RETRIEVAL_TOOL_IDS, 'query_world_tables', 'card_schema_read'],
        arcAudit: {
          auditKind: args.auditKind,
          arcRef: args.arcRef,
          arcKind: args.arcKind,
          span: args.span,
        },
      },
    );
    args.ctx.abort.throwIfAborted();
    const parsed = parseArcAuditOutput(result.content, args);
    return parsed
      ? { result: parsed, ...(result.nativeArcLocator ? { locator: result.nativeArcLocator } : {}) }
      : null;
  } catch (err) {
    args.ctx.abort.throwIfAborted();
    logger.warn(
      {
        arcRef: args.arcRef,
        auditKind: args.auditKind,
        err: err instanceof Error ? err.message : String(err),
      },
      'write_chapter: arc-audit dispatch failed → graceful skip (surface text only)',
    );
    return null;
  }
}

/** Historical persistence and main-owned source qualification are separate facts. */
interface ArcAuditRecording {
  recorded: boolean;
  qualified: boolean;
}

async function recordArcAuditViaTool(
  ctx: ToolContext,
  auditKind: 'closure' | 'stagnation',
  result: ArcAuditResult,
  locator?: import('@closure/shared-contracts').PiNativeCompletedArcAuditLocator,
): Promise<ArcAuditRecording> {
  ctx.abort.throwIfAborted();
  const tool = registry.get('record_arc_audit');
  if (!tool) {
    logger.warn(
      { arcRef: result.arcRef },
      'write_chapter: record_arc_audit tool not registered → history not persisted',
    );
    return { recorded: false, qualified: false };
  }
  try {
    const params = { auditKind, result, ...(locator ? { nativeCompletedInput: locator } : {}) };
    const execute = (
      nativeOccurrence?: import('@closure/shared-contracts').PiNativeOccurrenceContext,
    ) =>
      executeChainToolCall({
        tool,
        toolId: 'record_arc_audit',
        params,
        ctx: {
          sessionId: ctx.sessionId,
          projectPath: ctx.projectPath,
          abort: ctx.abort,
          ...(ctx.nativeTurnReference ? { nativeTurnReference: ctx.nativeTurnReference } : {}),
          ...(ctx.readContext ? { readContext: ctx.readContext } : {}),
          ...(nativeOccurrence ? { nativeOccurrence } : {}),
        },
        grant: { workflowId: 'chapter-chain', stage: 'arc-audit' },
      });
    const res =
      locator && ctx.skillExecutor?.runChapterArcAuditAction
        ? await ctx.skillExecutor.runChapterArcAuditAction(ctx.sessionId, params, execute)
        : await execute();
    ctx.abort.throwIfAborted();
    const meta = res.metadata;
    // A successful acknowledgement proves at most this historical write. A
    // supplied qualified/current/basis flag cannot replace native input proof.
    return {
      recorded:
        meta?.ok === true &&
        meta.recorded === true &&
        meta.arcRef === result.arcRef &&
        meta.auditKind === auditKind,
      // Presentation of the main-owned native publication receipt, never model authority.
      qualified:
        locator !== undefined &&
        meta?.qualified === true &&
        typeof meta.nativeArcPublication === 'object' &&
        meta.nativeArcPublication !== null &&
        'kind' in meta.nativeArcPublication &&
        meta.nativeArcPublication.kind === 'native-arc-audit',
    };
  } catch (err) {
    ctx.abort.throwIfAborted();
    logger.warn(
      { arcRef: result.arcRef, err: err instanceof Error ? err.message : String(err) },
      'write_chapter: record_arc_audit failed → history not persisted',
    );
    return { recorded: false, qualified: false };
  }
}

/** Author diagnostics only. No adjudicator, decision registration, canon
 * projection or subsequent machine-feedback routing is available without the
 * original native completed-input proof. */
function formatUnverifiedArcAuditFindings(result: ArcAuditResult): string[] {
  if (result.findings.length === 0)
    return ['  · 未核实输出未列出 findings；不能据此判定通读完成或没有问题。'];
  const lines = ['  · 以下为待作者核实的诊断草稿：'];
  for (const finding of result.findings) {
    lines.push(
      `    [未核实/${finding.route}/${finding.category}/${finding.verdict}] ${finding.entityLabel} — ${finding.explanation}`,
    );
    lines.push(
      `      "${finding.quote}"（${finding.location}）；建议参考：${finding.suggestedFix}`,
    );
  }
  return lines;
}

/** Optional audit cancellation does not revise an existing chapter outcome. */
function formatArcAuditCancelled(stage: 'query' | 'dispatch' | 'record' | 'post-settle'): string[] {
  const label = {
    query: '节拍读取',
    dispatch: '模型派发',
    record: '历史留存',
    'post-settle': '可选弧处理',
  }[stage];
  return [
    '',
    `弧审核已取消（${label}）；本次既有章节结果与落盘回执保持不变。未完成的弧审不视为已审，也不用于当前反哺。` +
      (stage === 'record'
        ? '历史留存未获确认；取消前可能发生写入，请核对原始回执，结果未知时不要重放。'
        : ''),
  ];
}

/**
 * Arc post-settle retains the original triggers and parser as diagnostics.
 *
 * 1. **关口判定**：detectVolumeClosure（本章 beats 卷弧 close）命中 → 派 arc-audit-agent 大审（closure，
 *    双产出：卷摘要 + findings 六维）；span = deriveArcSpan（全量 beats 该弧首末 beat episode 区间——随
 *    实际节拍走，规划 estimated_chapters 漂移自然被吸收）。
 * 2. **停滞触发**（独立于关口）：detectArcStagnation（全量 beats，线/成长弧未闭合 + 距末拍 > N 章）→
 *    首次超过阈值及其后每个阈值章间隔派发一次专注审；其余章明确告知未到期。
 *    调度只用末拍章距与原阈值，未核实历史不证明已审。
 * 3. record_arc_audit 只确认历史留存；未核实的 findings 仅呈作者参考，不进入自动路由。
 *
 * graceful 全程：query_arc 不可用 / span 不可派 / dispatch 失败 → warn + 文案告知（不假 pass 不破链，
 * mirror adjudicator）。paused 不跑（resume 路径非本 tool 职域，mirror storySync gate）。
 *
 * Main alone reopens the original completed input, source closure and recipe before publication.
 */
export async function runArcAuditPostSettle(args: {
  summary: RunSnapshotSummary;
  ctx: ToolContext;
  episodeId: string;
  episodeOutlines: ChapterChainProjectInput['episode_outlines'];
  sceneGraph: SceneGraph | undefined;
  outlinePhases: unknown;
  storyUnits?: unknown;
}): Promise<string[]> {
  const { summary, ctx, episodeId, episodeOutlines, sceneGraph, outlinePhases, storyUnits } = args;
  const lines: string[] = [];
  let stage: 'query' | 'dispatch' | 'record' = 'query';
  try {
    ctx.abort.throwIfAborted();

    // 全量 beats（关口 span + 停滞检测输入）。query_arc 不可用（测试 registry 空 / 旧 shell）→ 跳过整个
    // 弧审 post-settle（无 beats 无法判关口/停滞；arc_emergence beats 只覆盖本章非全量）。
    const allBeats = await fetchArcBeatsViaTool(ctx);
    ctx.abort.throwIfAborted();
    if (allBeats === undefined) return lines;

    // ── 1. 关口大审（本章卷弧 close beat → 通读全卷判所有弧 + 产卷摘要）──
    const closeBeat = detectVolumeClosure(summary.arcEmergenceBeats ?? [], episodeId);
    if (closeBeat) {
      // span 派生用 **per-arc 收窄查询**（终审 F1 修）：无收窄的全量读窗（200 beats）在长卷下会截掉该弧
      // 早期 beats → deriveArcSpan 静默算出偏晚的 span（大审只读卷尾却以为读完整卷——比 skip 更糟）。
      // per-arc 窗（单弧 200 beats ≈ 数百章余量）覆盖整卷；收窄查询失败 → 退回全量窗仍不可解析才 honest skip。
      stage = 'query';
      const arcBeats = await fetchArcBeatsViaTool(ctx, { arcRef: closeBeat.arcRef });
      ctx.abort.throwIfAborted();
      const span = deriveArcSpan(arcBeats ?? allBeats, closeBeat.arcRef);
      if (span === undefined) {
        // close beat 的弧在全量 beats 无区间（query_arc 最近窗截断丢早期 beat / registry 不一致）——
        // 不假跑（span 是大审通读范围），warn + 告知（永不静默 fail）。
        logger.warn(
          { arcRef: closeBeat.arcRef, episodeId },
          'write_chapter: volume close beat detected but span unresolvable (query_arc window truncation?) → skip closure audit',
        );
        lines.push('');
        lines.push(
          `弧审核：本章声明卷弧「${closeBeat.arcRef}」闭合，但全量节拍区间不可解析（读窗截断？）——关口大审未执行，请检查 arc_registry。`,
        );
      } else {
        const arcContext = buildArcAuditContext({
          arcRef: closeBeat.arcRef,
          arcKind: 'volume',
          span,
          episodeOutlines,
          sceneGraph,
          outlinePhases,
        });
        const requirement =
          `卷弧闭合关口大审（audit_kind=closure）：通读该卷 span 全部正文（chapter_read 逐章，跨 turn 累积），` +
          '先立卷摘要 arcSummary（通读撰写非折叠章摘要，含支线段/成长弧状态/情绪与主题观察/遗留钩子），' +
          '后批判 findings 六维（volume-arc/arc-drift/foreshadow-payoff/theme-earning/character-arc/emotion-arc），' +
          '每条 route 三档分类（defect/deviation/gray）+ quote/location grounding 硬要求。';
        stage = 'dispatch';
        const dispatched = await dispatchArcAudit({
          ctx,
          auditKind: 'closure',
          arcRef: closeBeat.arcRef,
          arcKind: 'volume',
          span,
          arcContext,
          requirement,
        });
        ctx.abort.throwIfAborted();
        const result = dispatched?.result;
        if (result) {
          stage = 'record';
          const recording = await recordArcAuditViaTool(
            ctx,
            'closure',
            result,
            dispatched?.locator,
          );
          ctx.abort.throwIfAborted();
          lines.push('');
          const defectCount = result.findings.filter((f) => f.route === 'defect').length;
          const deviationCount = result.findings.filter((f) => f.route === 'deviation').length;
          const grayCount = result.findings.filter((f) => f.route === 'gray').length;
          lines.push(
            recording.qualified
              ? `弧审核：卷弧「${result.arcRef}」的原生完成输入与完整物理来源已由主进程核验并发布（span #${span.fromEpisodeIndex}-#${span.toEpisodeIndex}）。findings 仍为作者诊断，不代表语义事实或写入授权。`
              : `弧审核：卷弧「${result.arcRef}」闭合关口审计输出已返回（来源资格未核实）——span #${span.fromEpisodeIndex}-#${span.toEpisodeIndex}，` +
                  `findings ${result.findings.length}（defect ${defectCount}/deviation ${deviationCount}/gray ${grayCount}）` +
                  `${result.arcSummary ? '，卷摘要草稿已返回（未经来源资格核实）' : ''}` +
                  `${recording.recorded ? '；已留存未核实历史' : '；历史留存未获确认'}` +
                  `；缺少原生完成输入证明，不能据此宣称通读完成或用于当前反哺${result.degraded ? `；⚠ degraded：${result.degradationNote ?? ''}` : ''}。`,
          );
          lines.push(...formatUnverifiedArcAuditFindings(result));
        } else {
          // 永不假 pass：dispatch/parse 失败 → 告知（不静默、不编造「审过没问题」）。
          lines.push('');
          lines.push(
            `弧审核：卷弧「${closeBeat.arcRef}」闭合触发关口大审，但派发/解析失败——本次未审，下一卷闭合或手动重试（详见日志）。`,
          );
        }
      }
    }

    const unitCloseBeat = detectUnitClosure(summary.arcEmergenceBeats ?? [], episodeId);
    if (unitCloseBeat && unitCloseBeat.arcRef !== closeBeat?.arcRef) {
      stage = 'query';
      const unitArcBeats = await fetchArcBeatsViaTool(ctx, { arcRef: unitCloseBeat.arcRef });
      ctx.abort.throwIfAborted();
      const unitSpan = deriveArcSpan(unitArcBeats ?? allBeats, unitCloseBeat.arcRef);
      if (unitSpan === undefined) {
        logger.warn(
          { arcRef: unitCloseBeat.arcRef, episodeId },
          'write_chapter: unit close beat detected but span unresolvable → skip unit closure audit',
        );
        lines.push('');
        lines.push(
          `弧审核：本章声明单元弧「${unitCloseBeat.arcRef}」闭合，但全量节拍区间不可解析——单元轻量闭合审未执行，请检查 arc_registry。`,
        );
      } else {
        const arcContext = buildArcAuditContext({
          arcRef: unitCloseBeat.arcRef,
          arcKind: 'unit',
          span: unitSpan,
          episodeOutlines,
          sceneGraph,
          outlinePhases,
          storyUnits,
        });
        const requirement =
          `单元弧轻量闭合专注审（audit_kind=closure，arcKind=unit）：仅通读该单元 span #${unitSpan.fromEpisodeIndex}-#${unitSpan.toEpisodeIndex} 内少数章正文` +
          '（严禁越界通读整卷或全书），聚焦核查六步脉络闭环（obstacle↔solution 伏笔铺垫）、情绪蓄压与高潮结算匹配' +
          '（尊重克制/惨胜基调，不强套廉价爽点模板）、收官钩子衔接与单元内支线/承诺状态；可省略全卷级大摘要，产出带 quote/location grounding 与 route 三档分类的 findings。';
        stage = 'dispatch';
        const dispatched = await dispatchArcAudit({
          ctx,
          auditKind: 'closure',
          arcRef: unitCloseBeat.arcRef,
          arcKind: 'unit',
          span: unitSpan,
          arcContext,
          requirement,
        });
        ctx.abort.throwIfAborted();
        const result = dispatched?.result;
        if (result) {
          stage = 'record';
          const recording = await recordArcAuditViaTool(
            ctx,
            'closure',
            result,
            dispatched?.locator,
          );
          ctx.abort.throwIfAborted();
          lines.push('');
          const defectCount = result.findings.filter((f) => f.route === 'defect').length;
          const deviationCount = result.findings.filter((f) => f.route === 'deviation').length;
          const grayCount = result.findings.filter((f) => f.route === 'gray').length;
          lines.push(
            recording.qualified
              ? `弧审核：单元弧「${result.arcRef}」的原生完成输入与完整物理来源已由主进程核验并发布（span #${unitSpan.fromEpisodeIndex}-#${unitSpan.toEpisodeIndex}）。findings 仍为作者诊断，不代表语义事实或写入授权。`
              : `弧审核：单元弧「${result.arcRef}」轻量闭合专注审输出已返回（来源资格未核实）——span #${unitSpan.fromEpisodeIndex}-#${unitSpan.toEpisodeIndex}，` +
                  `findings ${result.findings.length}（defect ${defectCount}/deviation ${deviationCount}/gray ${grayCount}）` +
                  `${recording.recorded ? '；已留存未核实历史' : '；历史留存未获确认'}` +
                  `；缺少原生完成输入证明，不能据此宣称通读完成或用于当前反哺${result.degraded ? `；⚠ degraded：${result.degradationNote ?? ''}` : ''}。`,
          );
          lines.push(...formatUnverifiedArcAuditFindings(result));
        } else {
          lines.push('');
          lines.push(
            `弧审核：单元弧「${unitCloseBeat.arcRef}」闭合触发轻量专注审，但派发/解析失败——本次未审（详见日志）。`,
          );
        }
      }
    }

    // ── 2. 停滞触发（线弧/成长弧连续 N 章无节拍 → 专注审；独立于关口）──
    const currentEpisodeIndex = resolveCurrentEpisodeIndex(episodeOutlines, episodeId);
    if (currentEpisodeIndex !== undefined) {
      const stagnant = detectArcStagnation(allBeats, currentEpisodeIndex);
      if (stagnant.length > 0) {
        // Unverified history cannot establish that this window was audited.
        // The chapter cadence below schedules work; it supplies no such proof.
        for (const s of stagnant) {
          ctx.abort.throwIfAborted();
          // Scheduling is independent of audit history: first eligible gap, then
          // one point per existing threshold interval. It is not completion proof.
          const cadenceOffset =
            (s.chaptersSinceLastBeat - (ARC_STAGNATION_CHAPTERS + 1)) % ARC_STAGNATION_CHAPTERS;
          if (cadenceOffset !== 0) {
            const nextGap = s.chaptersSinceLastBeat + ARC_STAGNATION_CHAPTERS - cadenceOffset;
            lines.push(
              '',
              `弧审核：停滞弧「${s.arcRef}」已连续 ${s.chaptersSinceLastBeat} 章无新节拍；按 ${ARC_STAGNATION_CHAPTERS} 章间隔安排诊断，本章尚未到期（下次为距末拍 ${nextGap} 章）。未据历史认定已审。`,
            );
            continue;
          }
          // span 精取（终审 F1 修，同关口分支）：detectArcStagnation 的 s.span 派生自全量读窗（200 beats），
          // 多弧并行时长弧早期 beats 可能被截——per-arc 收窄查询重派（失败退回窗内 span，停滞审语义容忍——
          // 它主判「近期为何不动」非「弧全貌」）。
          stage = 'query';
          const arcBeats = await fetchArcBeatsViaTool(ctx, { arcRef: s.arcRef });
          ctx.abort.throwIfAborted();
          const span =
            (arcBeats !== undefined ? deriveArcSpan(arcBeats, s.arcRef) : undefined) ?? s.span;
          const arcContext = buildArcAuditContext({
            arcRef: s.arcRef,
            arcKind: s.arcKind, // 'line' | 'growth'——诚实标注（终审 F2 修：ArcAuditResult.arcKind 扩 growth，不再错标 line）
            span,
            episodeOutlines,
            sceneGraph,
            outlinePhases,
            chaptersSinceLastBeat: s.chaptersSinceLastBeat,
          });
          const requirement =
            `停滞专注审（audit_kind=stagnation）：弧「${s.arcRef}」已连续 ${s.chaptersSinceLastBeat} 章无新节拍` +
            `（末拍 episode #${s.lastBeatEpisodeIndex}，当前 #${currentEpisodeIndex}）——通读其节拍区间正文，` +
            '判停滞是「故意的长线铺垫」还是「漂移/遗忘」（arc-drift 维为主，verdict=stalled）。只产 findings 不产 arcSummary。';
          stage = 'dispatch';
          const dispatched = await dispatchArcAudit({
            ctx,
            auditKind: 'stagnation',
            arcRef: s.arcRef,
            arcKind: s.arcKind,
            span,
            arcContext,
            requirement,
          });
          ctx.abort.throwIfAborted();
          const result = dispatched?.result;
          if (result) {
            stage = 'record';
            const recording = await recordArcAuditViaTool(
              ctx,
              'stagnation',
              result,
              dispatched?.locator,
            );
            ctx.abort.throwIfAborted();
            lines.push('');
            lines.push(
              recording.qualified
                ? `弧审核：停滞弧「${s.arcRef}」的原生完成输入与完整物理来源已由主进程核验并发布；findings 仍为作者诊断，不代表语义事实或写入授权。`
                : `弧审核：停滞弧「${s.arcRef}」专注审输出已返回（来源资格未核实；${s.chaptersSinceLastBeat} 章无节拍，span #${span.fromEpisodeIndex}-#${span.toEpisodeIndex}，findings ${result.findings.length}${result.degraded ? '，degraded' : ''}）；${recording.recorded ? '已留存未核实历史' : '历史留存未获确认'}。缺少原生完成输入证明，不能据此宣称通读完成或用于当前反哺：`,
            );
            lines.push(...formatUnverifiedArcAuditFindings(result));
          } else {
            lines.push('');
            lines.push(`弧审核：停滞弧「${s.arcRef}」专注审派发/解析失败——本次未审（详见日志）。`);
          }
        }
      }
    }

    return lines;
  } catch (error) {
    if (!ctx.abort.aborted) throw error;
    // Preserve earlier returned diagnostics while stopping every later arc.
    return [...lines, ...formatArcAuditCancelled(stage)];
  }
}

/**
 * Story 6.3：派发 Director 子 agent（per-scene 信息差操控）+ 合入 initialArtifacts.info_release_map（design §3 段① / D1）。
 *
 * 流程：dispatch Director（读 query_cognition/graph + LLM 产 ManipulationDirective + **持久化 via
 * info_release_map_update autoApply**）→ parseDirectorInfoRelease 解析 → mergeDirectorEntries 合入
 * initialArtifacts['info_release_map']（in-memory，brief-compiler compileInfoRelease R1 已接通消费 → brief #3 +
 * manipulationDirectives[]）。任何失败 → return（InfoReleaseMap 保持 assembled 原样，链段照跑——Director 是增强
 * 非硬约束，mirror retrieval D4 graceful）。
 *
 * **双输出（DW-4 + R2 in-memory，R3 Step 7b 落地）**：Director runLoop 自然做工具调用 + 最终 JSON 输出（同 retrieval
 * 做 query_story + JSON）。Director 持久化 directives via `info_release_map_update(autoApply=true)` → onFieldEdited
 * 直接落盘 InfoReleaseMap creative field（权威源：工作台 review + 后章 idempotency）；同时输出 entries JSON（本函数
 * parseDirectorInfoRelease + mergeDirectorEntries 注入本场链段 in-memory brief #3）。两路径携带同一份 directive
 * （持久化 = 磁盘/未来/工作台权威；in-memory = 当前链段权威）。Director 持久化失败（locked/save fail）不阻断——
 * 仍输出 JSON（in-memory 链段照跑，仅落盘失败），由本函数 graceful 处理（mirror retrieval D4）。
 *
 * 工具限制（硬规矩）：allowedTools=['query_cognition','query_cognition_graph','info_release_map_update']——Director
 * 读 perspective 状态 + 持久化自身 directives（autoApply=true，DW-4 自动 authoring）。无其他写工具 / spawn_agent /
 * skill（mirror retrieval/adjudicator 收窄；info_release_map_update 是 Director 唯一写工具，bounded action 限 creative field）。
 *
 * 不进 CONTRACTS[]（leader 侧子 agent，mirror retrieval/adjudicator/world-amender/promise-emergence）。
 * spawn depth：leader→Director（depth+1）兄弟于 leader→chain（depth+1），非嵌套（同 retrieval/adjudicator）。
 *
 * merge precedence（design §6）：Director 产 directive 合入 InfoReleaseMap——既有 entry（同 sceneRef）补 directive
 * （保留 id + reveal/withhold/dramaticIrony），新场追加 entry（id=`director:<sceneRef>`）。brief #3 merge precedence
 * （leader 已填优先）在 brief-compiler compileInfoRelease 处理（R1）——本函数只产 InfoReleaseMap 数据源。
 */
/** Wave 8 V3：Director 高潮执导产物（完全兼容 `BriefClimaxAndTwistPlan`，可选附带反套路自由度标记供下游透传）。 */
export interface DirectorClimaxAndTwistPlan extends BriefClimaxAndTwistPlan {
  endingStyle?: string;
  tacticalFoilGlimpse?: string;
  freeformOverride?: boolean;
  intentionalVarianceReason?: string;
}

/**
 * Wave 8 P0-05 + V3：解析 Director JSON 输出中的第 6 段 `climaxAndTwistPlan`，与 `briefClimaxAndTwistPlanSchema`
 *（`chapterBrief.climaxAndTwistPlan` / `director_climax_twist_plan`）单源对齐，并保留可选反套路自由度标记
 *（`endingStyle` / `tacticalFoilGlimpse` / `freeformOverride` / `intentionalVarianceReason`）。
 * 静默章缺省/null/全空或 schema 校验不通过时返回 undefined（不误灌空架子）。
 */
export function parseDirectorClimaxTwistPlan(
  content: string,
): DirectorClimaxAndTwistPlan | undefined {
  const trimmed = content.trim();
  if (!trimmed) return undefined;
  let root: unknown;
  try {
    root = JSON.parse(trimmed);
  } catch {
    try {
      root = JSON.parse(extractJson(content));
    } catch {
      return undefined;
    }
  }
  if (!root || typeof root !== 'object' || Array.isArray(root)) return undefined;
  const obj = root as Record<string, unknown>;
  const rawPlan = obj.climaxAndTwistPlan ?? obj.climax_and_twist_plan;
  if (!rawPlan || typeof rawPlan !== 'object' || Array.isArray(rawPlan)) return undefined;
  const p = rawPlan as Record<string, unknown>;

  const buildMode = trimNonEmptyScalar(p.buildMode ?? p.climaxBuildMode);
  const accumulatedChips = trimNonEmptyStringList(p.accumulatedChips);
  const twistMechanism = trimNonEmptyScalar(p.twistMechanism);
  const rawForeshadow = p.solutionForeshadowRef ?? p.foreshadowBackrefs;
  const solutionForeshadowRef =
    trimNonEmptyScalar(rawForeshadow) ??
    (Array.isArray(rawForeshadow) ? trimNonEmptyStringList(rawForeshadow)?.join('；') : undefined);

  let payoffSettlement: BriefClimaxAndTwistPlan['payoffSettlement'];
  const rawSettlement = p.payoffSettlement ?? p.payoffSettlementPlan;
  if (rawSettlement && typeof rawSettlement === 'object' && !Array.isArray(rawSettlement)) {
    const s = rawSettlement as Record<string, unknown>;
    const directGain = trimNonEmptyScalar(s.directGain ?? s.direct_gain);
    const spiritualFeedback = trimNonEmptyScalar(s.spiritualFeedback ?? s.psychological_release);
    const reactionTiers =
      trimNonEmptyStringList(s.reactionTiers) ??
      (trimNonEmptyScalar(s.layered_reactions)
        ? [trimNonEmptyScalar(s.layered_reactions)!]
        : undefined);
    const residualThread = trimNonEmptyScalar(s.residualThread ?? s.next_hook);
    if (directGain || spiritualFeedback || reactionTiers || residualThread) {
      payoffSettlement = {
        ...(directGain ? { directGain } : {}),
        ...(spiritualFeedback ? { spiritualFeedback } : {}),
        ...(reactionTiers ? { reactionTiers } : {}),
        ...(residualThread ? { residualThread } : {}),
      };
    }
  }

  const endingStyle = trimNonEmptyScalar(p.endingStyle ?? p.ending_style ?? p.endingToneMode);
  const tacticalFoilGlimpse = trimNonEmptyScalar(p.tacticalFoilGlimpse ?? p.tactical_foil_glimpse);
  const rawFreeform = p.freeformOverride ?? p.freeform_override;
  const freeformOverride = rawFreeform === true ? true : undefined;
  const intentionalVarianceReason = trimNonEmptyScalar(
    p.intentionalVarianceReason ?? p.intentional_variance_reason,
  );

  const hasCorePlan = Boolean(
    buildMode || accumulatedChips || twistMechanism || solutionForeshadowRef || payoffSettlement,
  );
  const hasFreedomMeta = Boolean(
    endingStyle || tacticalFoilGlimpse || freeformOverride || intentionalVarianceReason,
  );
  if (!hasCorePlan && !hasFreedomMeta) {
    return undefined;
  }

  let coreData: BriefClimaxAndTwistPlan = {};
  if (hasCorePlan) {
    const normalized: Record<string, unknown> = {
      ...(buildMode ? { buildMode } : {}),
      ...(accumulatedChips ? { accumulatedChips } : {}),
      ...(twistMechanism ? { twistMechanism } : {}),
      ...(solutionForeshadowRef ? { solutionForeshadowRef } : {}),
      ...(payoffSettlement ? { payoffSettlement } : {}),
    };
    const parsed = briefClimaxAndTwistPlanSchema.safeParse(normalized);
    if (!parsed.success) return undefined;
    coreData = parsed.data;
  }

  return {
    ...coreData,
    ...(endingStyle ? { endingStyle } : {}),
    ...(tacticalFoilGlimpse ? { tacticalFoilGlimpse } : {}),
    ...(freeformOverride ? { freeformOverride } : {}),
    ...(intentionalVarianceReason ? { intentionalVarianceReason } : {}),
  };
}

export type DirectorSceneBlueprintTier =
  | 'tier0_author_locked'
  | 'tier1_legacy_enrich'
  | 'tier2_autonomous_breakdown';

export interface DirectorSceneBlueprintClassification {
  tier: DirectorSceneBlueprintTier;
  chapterNodes: SceneNode[];
  authorLockedSceneIds: string[];
  bareSceneIds: string[];
}

export interface DirectorSceneBlueprintProposal {
  tier: DirectorSceneBlueprintTier;
  episodeId: string;
  actions: SceneGraphAction[];
  notice: string;
}

const FORBIDDEN_SCENE_BYPASS_PREFIX = ['auto', 'ep', 'scene', ''].join('-');
const SKELETON_DEGRADED_SCENE_PREFIX = 'skeleton-degraded-scene-';

function isForbiddenSyntheticSceneId(id: string): boolean {
  const lower = id.trim().toLowerCase();
  return (
    !lower ||
    lower.startsWith(FORBIDDEN_SCENE_BYPASS_PREFIX) ||
    lower.startsWith(SKELETON_DEGRADED_SCENE_PREFIX)
  );
}

function hasSubstantiveCraftBlueprint(bp: SceneCraftBlueprint | undefined): boolean {
  if (!bp || typeof bp !== 'object') return false;
  return Boolean(
    bp.weight ||
      bp.goal?.trim() ||
      bp.obstacle?.trim() ||
      bp.tacticShift?.trim() ||
      bp.polarity ||
      bp.scenario3x3 ||
      bp.staging ||
      bp.cadenceAndAnchors ||
      bp.infoGapHook ||
      (bp.novelTranslationCues && bp.novelTranslationCues.length > 0),
  );
}

/** True when a SceneNode carries an author-owned/locked `craftBlueprint` (Tier 0 sovereignty). */
export function isAuthorLockedSceneBlueprint(node: SceneNode): boolean {
  const bp = node.craftBlueprint;
  if (!bp) return false;
  if (bp.authoredBy === 'author_discussion' || bp.authoredBy === 'manual_ui') return true;
  if (bp.authoredBy === 'director_auto') return false;
  return hasSubstantiveCraftBlueprint(bp);
}

/**
 * Wave 19B-2 Autonomous Scene Blueprint Gate classifier:
 * - Tier 0: All real chapter scenes already carry author-authored/locked `craftBlueprint` (100% read-only).
 * - Tier 1: Real chapter scenes exist, some bare without `craftBlueprint` (Director enriches bare scenes only).
 * - Tier 2: Chapter has ZERO real `SceneNode`s (Director autonomously breaks chapter into 2-4 real scenes).
 */
export function classifyChapterSceneBlueprintTier(
  sceneGraph: SceneGraph | undefined,
  episodeIdOrIds: string | readonly string[],
  episodeOutlines?: ChapterChainProjectInput['episode_outlines'],
): DirectorSceneBlueprintClassification {
  const epIds = Array.isArray(episodeIdOrIds) ? [...episodeIdOrIds] : [episodeIdOrIds];
  const epCtx =
    episodeOutlines && episodeOutlines.length > 0 ? { episodes: episodeOutlines } : undefined;
  const allNodes = sceneGraph?.nodes ?? [];
  const chapterNodes = allNodes.filter(
    (n) =>
      !isForbiddenSyntheticSceneId(n.id) && epIds.some((epId) => isSceneInEpisode(n, epId, epCtx)),
  );
  if (chapterNodes.length === 0) {
    return {
      tier: 'tier2_autonomous_breakdown',
      chapterNodes: [],
      authorLockedSceneIds: [],
      bareSceneIds: [],
    };
  }
  const authorLockedSceneIds: string[] = [];
  const bareSceneIds: string[] = [];
  for (const node of chapterNodes) {
    if (isAuthorLockedSceneBlueprint(node)) {
      authorLockedSceneIds.push(node.id);
    } else if (!hasSubstantiveCraftBlueprint(node.craftBlueprint)) {
      bareSceneIds.push(node.id);
    }
  }
  const tier: DirectorSceneBlueprintTier =
    bareSceneIds.length > 0 ? 'tier1_legacy_enrich' : 'tier0_author_locked';
  return { tier, chapterNodes, authorLockedSceneIds, bareSceneIds };
}

function buildDirectorBlueprintAuthorityContext(input: {
  classification: DirectorSceneBlueprintClassification;
  episodeId: string;
  episodeOutlines?: ChapterChainProjectInput['episode_outlines'];
  initialArtifacts: Record<string, unknown>;
  autoApplyFlag: boolean;
}): string {
  const { classification, episodeId, episodeOutlines, initialArtifacts, autoApplyFlag } = input;
  const ep = episodeOutlines?.find((e) => e.id === episodeId);
  const creativeBrief = initialArtifacts['creative_brief'] as Record<string, unknown> | undefined;
  const creativePhilosophy = creativeBrief?.creative_philosophy as
    | import('@closure/shared-contracts').CreativePhilosophy
    | undefined;
  const outlineV2 = initialArtifacts['outline_v2'] as
    | {
        phases?: Array<{
          id?: string;
          boxScriptBudget?: import('@closure/shared-contracts').BoxScriptBudget;
          story_units?: Array<Record<string, unknown>>;
        }>;
        story_units?: Array<Record<string, unknown>>;
      }
    | undefined;
  const unitRef = ep ? resolveEpisodeUnitRef(ep) : undefined;
  const matchedUnit =
    unitRef && outlineV2
      ? collectAllStoryUnits(outlineV2).find((u) => u.id === unitRef)
      : undefined;
  const matchedPhase = outlineV2?.phases?.find(
    (p) =>
      (ep?.phase_ref && p.id === ep.phase_ref) ||
      (matchedUnit?.phase_ref && p.id === matchedUnit.phase_ref),
  );
  const activePhaseBudget = (
    matchedUnit as
      | { boxScriptBudget?: import('@closure/shared-contracts').BoxScriptBudget }
      | undefined
  )?.boxScriptBudget?.activePhilosophyLens?.length
    ? (matchedUnit as { boxScriptBudget?: import('@closure/shared-contracts').BoxScriptBudget })
        .boxScriptBudget
    : matchedPhase?.boxScriptBudget;
  const aggregatedSceneLenses = normalizeCreativePhilosophyArchetypes(
    classification.chapterNodes.flatMap((n) => n.craftBlueprint?.activePhilosophyLens ?? []),
  );
  const effectivePhilosophyLens = resolveEffectivePhilosophyLens({
    book: creativePhilosophy,
    phaseBudget: activePhaseBudget,
    episodeBudget: ep,
    scene:
      aggregatedSceneLenses.length > 0
        ? { activePhilosophyLens: aggregatedSceneLenses }
        : undefined,
  });
  const sixSteps = matchedUnit ? normalizeStoryUnitSixSteps(matchedUnit) : undefined;
  const antiBlockLock = (matchedUnit as { anti_block_lock?: unknown } | undefined)?.anti_block_lock;
  const cards = Array.isArray(initialArtifacts['asset_cards'])
    ? (initialArtifacts['asset_cards'] as AssetCard[])
    : [];
  const dramaticBones = cards
    .filter(
      (c): c is Extract<AssetCard, { type: 'character' }> =>
        c.type === 'character' && Boolean((c as { dramaticBone?: unknown }).dramaticBone),
    )
    .slice(0, 6)
    .map((c) => ({
      characterId: c.id,
      name: c.name,
      dramaticBone: (c as { dramaticBone?: unknown }).dramaticBone,
    }));

  const ruleText =
    classification.tier === 'tier0_author_locked'
      ? 'Tier 0（作者已锁定蓝图）：本章场次已有作者编剧蓝图，100% 尊重作者主权，严禁输出覆写或推翻 scenePlanActions（请返空数组）。'
      : classification.tier === 'tier1_legacy_enrich'
        ? `Tier 1（旧分场蓝图富化）：仅可对 bareSceneIds=[${classification.bareSceneIds.join(', ')}] 输出 update_scene 补齐 craftBlueprint（authoredBy="director_auto"）；严禁触碰 authorLockedSceneIds=[${classification.authorLockedSceneIds.join(', ')}] 或任何 timePlanRef。`
        : `Tier 2（无分场自主拆场）：当前集无持久化分场，请将本章拆分为 2-4 个真实结构化 SceneNode（add_scene，authoredBy="director_auto"，严禁使用伪场前缀），对齐全书哲学、单元六步与角色根骨。${autoApplyFlag ? '（execution/auto 态将原子落盘）' : '（当前非直写态仅作瞬态蓝图提案，不落盘）'}`;

  return formatCompactPromptKv({
    tier: classification.tier,
    authorityRule: ruleText,
    authorLockedSceneIds: classification.authorLockedSceneIds,
    bareSceneIds: classification.bareSceneIds,
    ...(ep
      ? {
          episodeSpec: {
            id: ep.id,
            index: ep.index,
            title: ep.title,
            ...(ep.purpose ? { purpose: ep.purpose } : {}),
            ...(ep.core_event ? { core_event: ep.core_event } : {}),
            ...(ep.emotional_beats?.length ? { emotional_beats: ep.emotional_beats } : {}),
            ...(ep.pacing_beats?.length ? { pacing_beats: ep.pacing_beats } : {}),
          },
        }
      : {}),
    ...(creativePhilosophy ? { creativePhilosophy } : {}),
    ...(effectivePhilosophyLens.effectiveArchetypes.length > 0 ? { effectivePhilosophyLens } : {}),
    ...(sixSteps ? { storyUnitSixSteps: sixSteps } : {}),
    ...(antiBlockLock ? { antiBlockLock } : {}),
    ...(dramaticBones.length > 0 ? { characterDramaticBones: dramaticBones } : {}),
  });
}

/**
 * Parse and strictly sanitize Director `scenePlanActions`, `antiClicheBlacklist`, and
 * `sceneVoiceAndSensoryLens` against Tier 0/1/2 sovereignty & `timePlanRef` boundaries.
 */
export function parseDirectorScenePlanDirectives(
  directorContent: string,
  options: {
    classification: DirectorSceneBlueprintClassification;
    episodeId: string;
    episodeIndex?: number;
    defaultLineId?: string;
    existingSceneGraph?: SceneGraph;
  },
): {
  scenePlanActions: SceneGraphAction[];
  antiClicheBlacklist: string[];
  sceneVoiceAndSensoryLens: Record<string, unknown> | null;
} {
  let rawObj: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(extractJson(directorContent));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      rawObj = parsed as Record<string, unknown>;
    }
  } catch {
    return { scenePlanActions: [], antiClicheBlacklist: [], sceneVoiceAndSensoryLens: null };
  }
  if (!rawObj) {
    return { scenePlanActions: [], antiClicheBlacklist: [], sceneVoiceAndSensoryLens: null };
  }

  const antiClicheBlacklist = Array.isArray(rawObj.antiClicheBlacklist)
    ? rawObj.antiClicheBlacklist
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .map((s) => s.trim())
        .slice(0, 12)
    : [];
  const sceneVoiceAndSensoryLens =
    rawObj.sceneVoiceAndSensoryLens &&
    typeof rawObj.sceneVoiceAndSensoryLens === 'object' &&
    !Array.isArray(rawObj.sceneVoiceAndSensoryLens) &&
    Object.keys(rawObj.sceneVoiceAndSensoryLens as Record<string, unknown>).length > 0
      ? (rawObj.sceneVoiceAndSensoryLens as Record<string, unknown>)
      : null;

  const { classification, episodeId } = options;
  if (classification.tier === 'tier0_author_locked') {
    return { scenePlanActions: [], antiClicheBlacklist, sceneVoiceAndSensoryLens };
  }

  const rawActions = Array.isArray(rawObj.scenePlanActions) ? rawObj.scenePlanActions : [];
  if (rawActions.length === 0) {
    return { scenePlanActions: [], antiClicheBlacklist, sceneVoiceAndSensoryLens };
  }

  const lockedSet = new Set(classification.authorLockedSceneIds);
  const bareSet = new Set(classification.bareSceneIds);
  const existingNodesById = new Map(
    (options.existingSceneGraph?.nodes ?? []).map((n) => [n.id, n] as const),
  );
  const fallbackLineId =
    options.defaultLineId || options.existingSceneGraph?.lines?.[0]?.id || 'line-main';
  const epIndex =
    typeof options.episodeIndex === 'number' && Number.isFinite(options.episodeIndex)
      ? Math.max(0, Math.floor(options.episodeIndex))
      : 0;
  const epSlug = episodeId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || `ep${epIndex + 1}`;
  const out: SceneGraphAction[] = [];
  const seenIds = new Set<string>();

  for (let idx = 0; idx < rawActions.length; idx += 1) {
    const item = rawActions[idx];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const op = typeof rec.op === 'string' ? rec.op.trim() : '';
    const sceneRaw =
      rec.scene && typeof rec.scene === 'object' && !Array.isArray(rec.scene)
        ? (rec.scene as Record<string, unknown>)
        : undefined;
    if (!sceneRaw) continue;
    // Strip protected plan-domain keys defensively (NEVER touch timePlanRef / narrativeTime!)
    const { timePlanRef: _omitPlanRef, narrativeTime: _omitNt, ...cleanScene } = sceneRaw;
    void _omitPlanRef;
    void _omitNt;

    const rawBp =
      cleanScene.craftBlueprint ??
      (rec.patch && typeof rec.patch === 'object'
        ? (rec.patch as Record<string, unknown>).craftBlueprint
        : undefined);
    const parsedBp = rawBp ? sceneCraftBlueprintSchema.safeParse(rawBp) : null;
    const normalizedBp: SceneCraftBlueprint | undefined = parsedBp?.success
      ? { ...parsedBp.data, authoredBy: 'director_auto' }
      : undefined;

    if (classification.tier === 'tier1_legacy_enrich' && op === 'update_scene') {
      const targetId = typeof cleanScene.id === 'string' ? cleanScene.id.trim() : '';
      if (!targetId || lockedSet.has(targetId) || !bareSet.has(targetId) || seenIds.has(targetId)) {
        continue;
      }
      if (!normalizedBp) continue;
      const existingNode = existingNodesById.get(targetId);
      const mergedBp = mergeSceneCraftBlueprint(existingNode?.craftBlueprint, normalizedBp);
      if (!mergedBp) continue;
      seenIds.add(targetId);
      out.push({
        op: 'update_scene',
        scene: {
          id: targetId,
          craftBlueprint: { ...mergedBp, authoredBy: 'director_auto' },
        },
      });
    } else if (classification.tier === 'tier2_autonomous_breakdown' && op === 'add_scene') {
      if (out.length >= 4) break;
      let candidateId = typeof cleanScene.id === 'string' ? cleanScene.id.trim() : '';
      if (
        !candidateId ||
        isForbiddenSyntheticSceneId(candidateId) ||
        existingNodesById.has(candidateId) ||
        seenIds.has(candidateId)
      ) {
        candidateId = `sc-${epSlug}-${out.length + 1}`;
      }
      if (isForbiddenSyntheticSceneId(candidateId) || seenIds.has(candidateId)) continue;
      seenIds.add(candidateId);
      const title =
        typeof cleanScene.title === 'string' && cleanScene.title.trim().length > 0
          ? cleanScene.title.trim()
          : `场 ${out.length + 1}`;
      const summary =
        typeof cleanScene.summary === 'string' && cleanScene.summary.trim().length > 0
          ? cleanScene.summary.trim()
          : undefined;
      const lineTags = Array.isArray(cleanScene.lineTags)
        ? cleanScene.lineTags.filter(
            (l): l is string => typeof l === 'string' && l.trim().length > 0,
          )
        : [fallbackLineId];
      const role =
        cleanScene.role === 'core-anchor' ||
        cleanScene.role === 'secondary-anchor' ||
        cleanScene.role === 'fork-point'
          ? cleanScene.role
          : out.length === 0
            ? 'core-anchor'
            : 'normal';
      const assetRefs = Array.isArray(cleanScene.assetRefs)
        ? cleanScene.assetRefs.filter(
            (r): r is string => typeof r === 'string' && r.trim().length > 0,
          )
        : undefined;
      const locationRefs = Array.isArray(cleanScene.location_refs)
        ? cleanScene.location_refs.filter(
            (r): r is string => typeof r === 'string' && r.trim().length > 0,
          )
        : undefined;
      out.push({
        op: 'add_scene',
        scene: {
          id: candidateId,
          episodeId,
          title,
          ...(summary ? { summary } : {}),
          storyTime:
            typeof cleanScene.storyTime === 'number' &&
            Number.isInteger(cleanScene.storyTime) &&
            cleanScene.storyTime >= 0
              ? cleanScene.storyTime
              : epIndex * 10 + out.length,
          ...(typeof cleanScene.storyTimeLabel === 'string' && cleanScene.storyTimeLabel.trim()
            ? { storyTimeLabel: cleanScene.storyTimeLabel.trim() }
            : {}),
          presentationOrder: { chapter: epIndex, pos: out.length },
          role,
          lineTags: lineTags.length > 0 ? lineTags : [fallbackLineId],
          ...(typeof cleanScene.outcomeType === 'string' && cleanScene.outcomeType.trim()
            ? { outcomeType: cleanScene.outcomeType.trim() }
            : {}),
          ...(typeof cleanScene.pacingRole === 'string' && cleanScene.pacingRole.trim()
            ? { pacingRole: cleanScene.pacingRole.trim() }
            : {}),
          ...(assetRefs && assetRefs.length > 0 ? { assetRefs } : {}),
          ...(locationRefs && locationRefs.length > 0 ? { location_refs: locationRefs } : {}),
          craftBlueprint: normalizedBp ?? { authoredBy: 'director_auto', weight: 'standard' },
        },
      });
    }
  }

  return { scenePlanActions: out, antiClicheBlacklist, sceneVoiceAndSensoryLens };
}

/**
 * Safely apply Tier 1 / Tier 2 Director `scenePlanActions` via bounded `scene_graph_update`
 * in `execution`/`auto` mode (strictly preserving `assertScenePlanStateUnchanged`), or emit a
 * zero-disk-write transient proposal in `readonly`/`discussion`/`suggest` mode.
 */
export async function applyDirectorSceneBlueprintGate(input: {
  baseSceneGraph: SceneGraph | undefined;
  actions: readonly SceneGraphAction[];
  tier: DirectorSceneBlueprintTier;
  episodeId: string;
  autoApply: boolean;
  ctx: ToolContext;
}): Promise<{
  persisted: boolean;
  sceneGraphRefreshed: SceneGraph | null;
  proposal: DirectorSceneBlueprintProposal | null;
}> {
  const { baseSceneGraph, actions, tier, episodeId, autoApply, ctx } = input;
  if (tier === 'tier0_author_locked' || actions.length === 0) {
    return { persisted: false, sceneGraphRefreshed: null, proposal: null };
  }
  if (!autoApply) {
    return {
      persisted: false,
      sceneGraphRefreshed: null,
      proposal: {
        tier,
        episodeId,
        actions: [...actions],
        notice:
          '当前处于只读/讨论/建议模式，导演场次蓝图仅作为瞬态提案保留，不修改磁盘 project.yaml。',
      },
    };
  }
  const tool = registry.get('scene_graph_update');
  if (!tool) {
    return {
      persisted: false,
      sceneGraphRefreshed: null,
      proposal: {
        tier,
        episodeId,
        actions: [...actions],
        notice: 'scene_graph_update 未注册，降级保留瞬态场次蓝图提案。',
      },
    };
  }
  const boundSceneIds = new Set(
    (baseSceneGraph?.nodes ?? []).filter((n) => n.timePlanRef !== undefined).map((n) => n.id),
  );
  const unsafeAction = actions.find((a) => {
    const rec = a as Record<string, unknown>;
    if (Object.hasOwn(rec, 'timePlanRef') || Object.hasOwn(rec, 'narrativeTime')) return true;
    const nestedKeys = ['scene', 'node', 'patch'] as const;
    for (const k of nestedKeys) {
      const sub = rec[k] && typeof rec[k] === 'object' ? (rec[k] as Record<string, unknown>) : null;
      if (sub && (Object.hasOwn(sub, 'timePlanRef') || Object.hasOwn(sub, 'narrativeTime')))
        return true;
    }
    const opName =
      typeof rec.op === 'string' ? rec.op : typeof rec.type === 'string' ? rec.type : '';
    if (opName === 'remove_scene') {
      const targetId =
        typeof rec.sceneId === 'string'
          ? rec.sceneId
          : typeof rec.id === 'string'
            ? rec.id
            : rec.scene &&
                typeof rec.scene === 'object' &&
                typeof (rec.scene as Record<string, unknown>).id === 'string'
              ? String((rec.scene as Record<string, unknown>).id)
              : '';
      if (targetId && boundSceneIds.has(targetId)) return true;
    }
    return false;
  });
  if (unsafeAction) {
    logger.warn(
      { episodeId, tier },
      'write_chapter: applyDirectorSceneBlueprintGate rejected action touching timePlanRef/narrativeTime/bound scene',
    );
    return {
      persisted: false,
      sceneGraphRefreshed: null,
      proposal: {
        tier,
        episodeId,
        actions: [...actions],
        notice: '导演场次蓝图触及受保护的作者时间规划状态，已拒绝落盘并降级保留瞬态提案。',
      },
    };
  }
  try {
    const res = await executeChainToolCall({
      tool,
      toolId: 'scene_graph_update',
      params: { actions: [...actions], autoApply: true },
      ctx: { sessionId: ctx.sessionId, projectPath: ctx.projectPath, abort: ctx.abort },
      grant: { workflowId: 'chapter-chain', stage: 'director-scene-blueprint' },
    });
    const meta = res.metadata as { applied?: boolean; data?: SceneGraph } | undefined;
    if (meta?.applied === true && meta.data) {
      let refreshed: SceneGraph = meta.data;
      if (baseSceneGraph) {
        if (hasScenePlanState(meta.data)) {
          assertScenePlanStateUnchanged(baseSceneGraph, meta.data);
          refreshed = meta.data;
        } else {
          // Real `sceneGraphUpdateHandler` returns `structureOnlyProjection(graph)` with `narrativeTime`/`timePlanRef`
          // stripped; re-attach author plan state via `retainScenePlanState` (internally asserts zero bound-scene
          // removal and `assertScenePlanStateUnchanged`).
          refreshed = retainScenePlanState(baseSceneGraph, structureOnlyProjection(meta.data));
        }
      }
      return { persisted: true, sceneGraphRefreshed: refreshed, proposal: null };
    }
  } catch (err) {
    logger.warn(
      { episodeId, tier, err: err instanceof Error ? err.message : String(err) },
      'write_chapter: applyDirectorSceneBlueprintGate failed → graceful fallback to transient proposal',
    );
  }
  return {
    persisted: false,
    sceneGraphRefreshed: null,
    proposal: {
      tier,
      episodeId,
      actions: [...actions],
      notice: '导演场次蓝图未能直落盘，保留为瞬态提案。',
    },
  };
}

export async function dispatchDirectorAndAuthorInfoRelease(
  episodeId: string,
  leaderBrief: ChapterBrief | undefined,
  initialArtifacts: Record<string, unknown>,
  ctx: ToolContext,
  autoApplyFlag: boolean,
  episodeOutlines: ChapterChainProjectInput['episode_outlines'],
  mountedEpisodeIds?: readonly string[],
): Promise<{
  infoReleaseMap: InfoReleaseMap | null;
  emotionCurve: EmotionCurve | null;
  atomicEdits: DirectorAtomicEditResult | null;
  storyDecisionPatch: unknown;
  decisionNote: string | null;
  climaxAndTwistPlan: DirectorClimaxAndTwistPlan | null;
  blueprintTier?: DirectorSceneBlueprintTier;
  scenePlanActions?: SceneGraphAction[];
  antiClicheBlacklist?: string[];
  sceneVoiceAndSensoryLens?: Record<string, unknown> | null;
} | null> {
  // Director 不可用（skillExecutor 缺 / 旧 mock 无此方法）→ graceful：InfoReleaseMap + emotion_curve 保持 assembled 原样。
  const skillExecutor = ctx.skillExecutor;
  if (!skillExecutor?.runAgentWithExplicitSystem) {
    return null;
  }

  // vars 构建：chapterScenes（本章全量 M:N 合章场景 id+summary，Director 逐场用）+ existingInfoRelease / existingEmotionCurve
  // （既有 entries / points JSON，idempotent 参考）+ brief 意图 + 空间战术/迷雾/世界暗流 + 写作硬规契约。
  const sceneGraph = initialArtifacts['scene_graph'] as SceneGraph | undefined;
  const effectiveEpisodeIds = resolveDirectorEffectiveEpisodeIds(
    episodeId,
    mountedEpisodeIds,
    initialArtifacts,
  );
  const blueprintClassification = classifyChapterSceneBlueprintTier(
    sceneGraph,
    effectiveEpisodeIds,
    episodeOutlines,
  );
  const chapterNodes =
    blueprintClassification.chapterNodes.length > 0
      ? blueprintClassification.chapterNodes
      : selectDirectorChapterNodes(sceneGraph, effectiveEpisodeIds, episodeOutlines).filter(
          (n) => !isForbiddenSyntheticSceneId(n.id),
        );
  const chapterScenes = chapterNodes.map((n) => ({
    id: n.id,
    summary: summarizeSceneForDirector(n),
  }));
  const chapterSceneIds = new Set(chapterScenes.map((s) => s.id));
  const existingMap = initialArtifacts['info_release_map'] as InfoReleaseMap | undefined;
  const existingCurve = initialArtifacts['emotion_curve'] as EmotionCurve | undefined;
  const briefParamsObj: Record<string, string> = {};
  if (leaderBrief?.pov) briefParamsObj.pov = leaderBrief.pov;
  if (leaderBrief?.tone) briefParamsObj.tone = leaderBrief.tone;

  const prevFeedback = await resolvePrevEpisodeFeedback(
    episodeId,
    episodeOutlines,
    ctx.projectPath,
  );

  function formatArcFeedbackPayload(payload: unknown): string {
    if (typeof payload === 'string') return payload.trim();
    if (!payload || typeof payload !== 'object') return '';
    if (Array.isArray(payload)) {
      const valid = payload.filter((item) => item && typeof item === 'object');
      return valid.length > 0 ? formatCompactPromptKv(valid.slice(0, 6)) : '';
    }
    const rec = payload as Record<string, unknown>;
    if (Array.isArray(rec.summaries)) {
      const projected = rec.summaries
        .filter((s): s is Record<string, unknown> =>
          Boolean(
            s && typeof s === 'object' && !(s as { corruptPayload?: unknown }).corruptPayload,
          ),
        )
        .slice(0, 6)
        .map((s) => {
          const res = (s.result && typeof s.result === 'object' ? s.result : undefined) as
            | Record<string, unknown>
            | undefined;
          const findings = Array.isArray(res?.findings)
            ? res.findings
                .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
                .slice(0, 8)
            : [];
          return {
            ...(typeof s.arcRef === 'string' ? { arcRef: s.arcRef } : {}),
            ...(typeof s.arcKind === 'string' ? { arcKind: s.arcKind } : {}),
            ...(typeof s.auditKind === 'string' ? { auditKind: s.auditKind } : {}),
            ...(typeof res?.arcSummary === 'string' && res.arcSummary.trim()
              ? { arcSummary: res.arcSummary.trim() }
              : {}),
            ...(findings.length > 0 ? { findings } : {}),
          };
        })
        .filter((item) => Object.keys(item).length > 0);
      return projected.length > 0 ? formatCompactPromptKv(projected) : '';
    }
    const hasContent =
      (typeof rec.arcSummary === 'string' && rec.arcSummary.trim().length > 0) ||
      (Array.isArray(rec.findings) && rec.findings.length > 0) ||
      Object.keys(rec).length > 0;
    return hasContent ? formatCompactPromptKv(rec) : '';
  }
  function resolveDirectorArcFeedback(
    prevFeedback: PrevEpisodeFeedback | undefined,
    initialArtifacts: Record<string, unknown>,
  ): string {
    // 仅消费当次已核实的 arc_audit / feedback_ledger 弧审反馈，严禁回退调用未核实历史 query_arc_summary（遵守 C10 防污染契约）。
    const fromArtifact = formatArcFeedbackPayload(
      initialArtifacts['arc_audit'] ??
        initialArtifacts['arc_audit_result'] ??
        initialArtifacts['arc_feedback'],
    );
    if (fromArtifact) return fromArtifact;
    return formatArcFeedbackPayload(prevFeedback?.arcAuditFeedback);
  }
  const arcFeedback = resolveDirectorArcFeedback(prevFeedback, initialArtifacts);
  const compiledStoryCtx = compileChapterStoryContext({
    projectPath: ctx.projectPath,
    episodeId,
    mountedEpisodeIds: effectiveEpisodeIds,
    episodeOutlines,
    sceneGraph,
    initialArtifacts,
    leaderBrief,
  });
  recordStoryDeliveryReceiptBestEffort({
    sessionId: ctx.sessionId,
    projectPath: ctx.projectPath,
    turnId: `director:${episodeId}`,
    deliveryReceipt: compiledStoryCtx.deliveryReceipt,
  });
  const vars: Record<string, string> = {
    episodeId,
    chapterScenes: formatCompactPromptKv(chapterScenes),
    existingInfoRelease: formatCompactPromptKv(existingMap?.entries ?? []),
    existingEmotionCurve: formatCompactPromptKv(existingCurve?.points ?? []),
    briefGoal: leaderBrief?.goal ?? '',
    briefParams:
      Object.keys(briefParamsObj).length > 0 ? formatCompactPromptKv(briefParamsObj) : '',
    briefDoNotWrite: leaderBrief?.doNotWrite ?? '',
    briefEmotionTarget: leaderBrief?.emotionTarget
      ? formatCompactPromptKv(leaderBrief.emotionTarget)
      : '',
    autoApplyFlag: String(autoApplyFlag),
    emotionVerifyFeedback: formatEmotionVerifyFeedback(prevFeedback?.emotionVerifyFeedback),
    completenessFeedback: formatCompletenessFeedback(prevFeedback?.completenessFeedback),
    auditFindings: formatAuditFindingsFromReview(prevFeedback?.auditFindings),
    arcFeedback,
    existingDecisions: formatCompactPromptKv(compiledStoryCtx.activeDecisions),
    spatialAndWorldSimContext: compiledStoryCtx.spatialAndWorldSimContext,
    writingRulesAndContract: compiledStoryCtx.writingRulesAndContractContext,
    climaxDirectiveContext: compiledStoryCtx.climaxDirectiveContext,
    blueprintAuthorityContext: buildDirectorBlueprintAuthorityContext({
      classification: blueprintClassification,
      episodeId,
      episodeOutlines,
      initialArtifacts,
      autoApplyFlag,
    }),
  };
  let directorContent: string;
  try {
    const result = await skillExecutor.runAgentWithExplicitSystem(
      ctx.sessionId,
      'director-agent',
      vars,
      {
        abort: ctx.abort,
        ...(ctx.spawnDepth !== undefined ? { spawnDepth: ctx.spawnDepth } : {}),
        ...(ctx.emitChildEvent ? { emitChildEvent: ctx.emitChildEvent } : {}), // R2 #3 二段：child 事件透传
        allowedTools: autoApplyFlag
          ? [
              ...UNIFIED_RETRIEVAL_TOOL_IDS,
              'query_world_tables',
              'card_schema_read',
              'assess_visual_opportunities',
              'info_release_map_update',
              'emotion_curve_update',
            ]
          : [
              ...UNIFIED_RETRIEVAL_TOOL_IDS,
              'query_world_tables',
              'card_schema_read',
              'assess_visual_opportunities',
            ],
      },
    );
    directorContent = result.content;
  } catch (err) {
    // Director 抛错（agent 失败 / 超时 / abort）→ graceful（不抛、不上发，InfoReleaseMap + emotion_curve 保持原样）。
    logger.warn(
      { episodeId, err: err instanceof Error ? err.message : String(err) },
      'write_chapter: director dispatch failed → graceful skip info-release/emotion authoring',
    );
    return null;
  }

  const parsed = parseDirectorInfoRelease(directorContent);

  const validParsed = parsed.filter((entry) => chapterSceneIds.has(entry.sceneRef));
  const droppedCount = parsed.length - validParsed.length;
  if (droppedCount > 0) {
    logger.warn(
      {
        episodeId,
        droppedCount,
        total: parsed.length,
        droppedSceneRefs: parsed
          .filter((e) => !chapterSceneIds.has(e.sceneRef))
          .map((e) => e.sceneRef),
      },
      'write_chapter: dropped Director entries with hallucinated sceneRef (not in chapter scenes)',
    );
  }

  // assemble 总会注入 initialArtifacts['info_release_map']（至少空 default，含 updatedBy）；fallback 仅防御
  // 直测 / 坏 artifact 路径。updatedBy='agent'（mirror infoReleaseMapSchema default；R2 in-memory 未落盘）。
  let mergedMap: InfoReleaseMap | null = null;
  if (validParsed.length > 0) {
    const baseMap: InfoReleaseMap = existingMap ?? { entries: [], version: 0, updatedBy: 'agent' };
    mergedMap = mergeDirectorEntries(baseMap, validParsed, episodeId);
    initialArtifacts['info_release_map'] = mergedMap;
  }

  const emotionOutput: DirectorEmotionOutput = parseDirectorEmotion(directorContent);
  // 幻觉 refId filter（mirror CR-inforelease-steer-4）：Director 产 emotionPoint.refId 不在本章场景集 → 丢，
  // 免 mergeDirectorEmotionPoints 编进 emotion_curve 后被 compileEmotionTarget 误纳入本章 brief #10。
  const validEmotionPoints = emotionOutput.emotionPoints.filter((p) =>
    chapterSceneIds.has(p.refId),
  );
  const droppedEmotionCount = emotionOutput.emotionPoints.length - validEmotionPoints.length;
  if (droppedEmotionCount > 0) {
    logger.warn(
      {
        episodeId,
        droppedEmotionCount,
        total: emotionOutput.emotionPoints.length,
        droppedRefIds: emotionOutput.emotionPoints
          .filter((p) => !chapterSceneIds.has(p.refId))
          .map((p) => p.refId),
      },
      'write_chapter: dropped Director emotionPoints with hallucinated refId (not in chapter scenes)',
    );
  }

  let mergedCurve: EmotionCurve | null = null;
  if (validEmotionPoints.length > 0) {
    // assemble 总会注入 initialArtifacts['emotion_curve']（至少空 default unit:scene）；fallback 仅防御直测路径。
    const baseCurve: EmotionCurve = existingCurve ?? {
      unit: 'scene',
      points: [],
      emotional_promises: [],
      catharsis_points: [],
    };
    mergedCurve = mergeDirectorEmotionPoints(baseCurve, validEmotionPoints);
    initialArtifacts['emotion_curve'] = mergedCurve;
  }

  // 章级 emotionTarget 注入 initialArtifacts（供 brief-compiler compileEmotionTarget leader-priority merge）。
  // emotionTarget 不持久化（章级目标 ephemeral，编译进 brief #10 in-memory，mirror InfoRelease #3 不持久化）。
  if (emotionOutput.emotionTarget !== undefined) {
    initialArtifacts['director_emotion_target'] = emotionOutput.emotionTarget;
  }

  // ═─ Story 7.3 atomic-edit 段（audit 驱动结构编辑提议，design §4/§5）──
  // Director 单次 runLoop 输出四段同对象（含 atomicEditProposals），此处 parse + 过滤幻觉 + expand + validate。
  // 🔑 时序：auditFindings 来自上一章 review（cross-chapter ledger 未接 → 现 auditFindings 空串 → Director 不产
  // proposals → parseDirectorAtomicEdits 返 []）。本段建管道（parse/expand/validate），ledger 接通即激活（mirror
  // emotionVerifyFeedback / completenessFeedback「管道先建数据后接」哲学）。proposals 非空时 expand+validate，
  // clean 的 sceneGraphActions/promiseActions 落地 defer 7.4（prose 重生成闭环）——7.3 只产 validated expansion 供
  // 工作台/dashboard 可见 + 后续 7.4 落地消费。
  const atomicProposals = parseDirectorAtomicEdits(directorContent);
  let atomicEdits: DirectorAtomicEditResult | null = null;
  if (atomicProposals.length > 0) {
    // 过滤幻觉 sceneRef（mirror CR-inforelease-steer-4）：proposal 引用的 sceneId 不在本章场景集也不在既有 graph → 丢。
    const sceneGraph = initialArtifacts['scene_graph'] as SceneGraph | undefined;
    const allSceneIds = new Set<string>(chapterSceneIds);
    if (sceneGraph?.nodes) {
      for (const n of sceneGraph.nodes) allSceneIds.add(n.id);
    }
    const createdSceneIds = collectCreatedSceneIds(atomicProposals.map((p) => p.op));
    for (const id of createdSceneIds) allSceneIds.add(id);
    const validProposals = atomicProposals.filter((p) =>
      proposalAnchorsExistingScene(p, allSceneIds),
    );
    const droppedAtomicCount = atomicProposals.length - validProposals.length;
    if (droppedAtomicCount > 0) {
      logger.warn(
        { episodeId, droppedAtomicCount, total: atomicProposals.length },
        'write_chapter: dropped Director atomicEditProposals anchoring non-existent scene (hallucinated sceneId)',
      );
    }
    if (validProposals.length > 0) {
      const ops = validProposals.map((p) => p.op);
      const twistFreedomCtx = resolveDirectorEpisodeOutlineContext({
        episodeId,
        episodeOutlines,
        initialArtifacts,
      });
      const promiseRegistryForAtomic = initialArtifacts['promise_registry'] as
        | PromiseRegistry
        | undefined;
      const assetCardsForAtomic = Array.isArray(initialArtifacts['asset_cards'])
        ? (initialArtifacts['asset_cards'] as CharacterCardForTwistAudit[])
        : undefined;
      const effectiveTwistFreeform =
        twistFreedomCtx.freeformOverride ||
        twistFreedomCtx.structureStrictness === 'literary_freeform';
      const ctx2 = {
        sceneGraph: sceneGraph ?? {
          nodes: [],
          edges: [],
          lines: [],
          art_overrides: [],
          version: 0,
          updatedBy: 'agent' as const,
        },
        ...(promiseRegistryForAtomic ? { promiseRegistry: promiseRegistryForAtomic } : {}),
        ...(assetCardsForAtomic ? { assetCards: assetCardsForAtomic } : {}),
        enforceTwistFairness: true,
        channel: 'director' as const,
        ...(effectiveTwistFreeform ? { freeformOverride: true } : {}),
        ...(twistFreedomCtx.intentionalVarianceReason
          ? { intentionalVarianceReason: twistFreedomCtx.intentionalVarianceReason }
          : {}),
      };
      const validation = validateAtomicEditOps(ops, ctx2);
      const expansions = ops.map((op) => expandAtomicEditOp(op, ctx2));
      const sceneGraphActions = expansions.flatMap((e) => e.sceneGraphActions);
      const promiseActions = expansions.flatMap((e) => e.promiseActions);
      atomicEdits = {
        proposals: validProposals,
        sceneGraphActions,
        promiseActions,
        validation,
      };
      // 校验 blocking 不静默落地（落地公理延伸，mirror 7.2 hard-violation）：blocking 时 atomicEdits 仍返（供工作台
      // 可见 + 人审/Director 重提议），但不进 initialArtifacts 落盘路径（7.4 闭环接落地时据 validation.valid 决定）。
      if (validation.blockingIssues.length > 0) {
        logger.warn(
          {
            episodeId,
            blockingCount: validation.blockingIssues.length,
            codes: validation.blockingIssues.map((i) => i.code),
            ...(validation.twistDiagnostics?.length
              ? { twistDiagnostics: validation.twistDiagnostics }
              : {}),
          },
          'write_chapter: Director atomicEditProposals 展开后引入图约束或反转公平性违规（blocking）——不落盘，待 Director 重提议/补伏笔/art_override/人审',
        );
      }
    }
  }

  const existingDecisionIds = new Set(
    ((initialArtifacts['story_decisions'] as { id?: unknown }[] | undefined) ?? [])
      .filter((d) => d && typeof d === 'object' && typeof d.id === 'string')
      .map((d) => d.id as string),
  );
  const directorDecisions = parseDirectorStoryDecisions(directorContent, existingDecisionIds);
  let storyDecisionPatch: unknown = null;
  let decisionNote: string | null = null;
  if (directorDecisions.length > 0) {
    // readonly 档（R6，mirror story-sync readonly 降级）：只文字呈现，不调工具不 stage envelope——
    // 此处是程序化 execute（绕过 toolPolicy readonly 门），若照走 suggest 会产永不兑现的「工作台
    // 审阅」承诺（UI readonly 档 drop field_patch envelope，CR-E04）。
    const permissionMode = getSession(ctx.sessionId)?.permissionMode ?? 'suggest';
    if (permissionMode === 'readonly' || permissionMode === 'discussion') {
      const summaries = directorDecisions
        .map((d) => `${d.id}（${d.status}）：${d.summary}`)
        .join('；');
      decisionNote = `导演建议登记 ${directorDecisions.length} 条创作决策（${permissionMode} 档只呈现不落盘）：${summaries}`;
      logger.info(
        { episodeId, permissionMode, decisionCount: directorDecisions.length },
        'write_chapter: Director storyDecisions readonly/discussion 档 → 文字建议（不调工具不 stage）',
      );
    } else {
      const tool = registry.get('story_decisions_update');
      if (tool) {
        try {
          const res = await executeChainToolCall({
            tool,
            toolId: 'story_decisions_update',
            params: {
              actions: directorDecisions.map((decision) => ({ op: 'register' as const, decision })),
              autoApply: autoApplyFlag,
            },
            ctx: { sessionId: ctx.sessionId, projectPath: ctx.projectPath, abort: ctx.abort },
            grant: { workflowId: 'chapter-chain', stage: 'director-decisions' },
          });
          const meta = res.metadata as
            | { applied?: boolean; type?: string; field?: string }
            | undefined;
          if (autoApplyFlag && meta?.applied === true) {
            logger.info(
              { episodeId, decisionCount: directorDecisions.length },
              'write_chapter: Director storyDecisions auto 落盘（novel.story_decisions）',
            );
          } else if (!autoApplyFlag && meta?.type === 'field_patch') {
            storyDecisionPatch = meta; // non-auto：envelope 供 caller surface PatchReview 人审
          } else {
            logger.warn(
              { episodeId, output: res.output },
              'write_chapter: Director storyDecisions 登记被拒（guard / 落盘失败）',
            );
            decisionNote = `导演创作决策登记未落盘：${res.output}`;
          }
        } catch (err) {
          // handler 失败（守卫拒 / IPC 失败）→ warn 不破 chain（决策是留痕增强非硬约束，mirror graceful）。
          logger.warn(
            { autoApply: autoApplyFlag, err: err instanceof Error ? err.message : String(err) },
            'write_chapter: story_decisions_update handler 调用失败 → graceful skip Director decision 登记',
          );
          decisionNote = '导演创作决策登记未落盘（handler 调用失败，详见日志）';
        }
      } else {
        logger.warn(
          { episodeId },
          'write_chapter: story_decisions_update 未注册 → graceful skip Director decision 登记',
        );
      }
    }
  }

  const climaxAndTwistPlan = parseDirectorClimaxTwistPlan(directorContent);
  if (climaxAndTwistPlan !== undefined) {
    initialArtifacts['director_climax_twist_plan'] = climaxAndTwistPlan;
  }

  const currentEpisodeForPlan = episodeOutlines?.find((e) => e.id === episodeId);
  const blueprintDirectives = parseDirectorScenePlanDirectives(directorContent, {
    classification: blueprintClassification,
    episodeId,
    episodeIndex: currentEpisodeForPlan?.index,
    defaultLineId: sceneGraph?.lines?.[0]?.id,
    existingSceneGraph: sceneGraph,
  });
  if (blueprintDirectives.antiClicheBlacklist.length > 0) {
    initialArtifacts['director_anti_cliche_blacklist'] = blueprintDirectives.antiClicheBlacklist;
  }
  if (blueprintDirectives.sceneVoiceAndSensoryLens) {
    initialArtifacts['director_scene_voice_sensory_lens'] =
      blueprintDirectives.sceneVoiceAndSensoryLens;
  }

  // 全段皆空（Director 全文无操控无情绪无结构编辑无决策无高潮执导无场次蓝图动作 / parse 失败）→ 返 null（caller 据 null 不 surface field_patch）。
  if (
    mergedMap === null &&
    mergedCurve === null &&
    emotionOutput.emotionTarget === undefined &&
    atomicEdits === null &&
    storyDecisionPatch === null &&
    decisionNote === null &&
    climaxAndTwistPlan === undefined &&
    blueprintDirectives.scenePlanActions.length === 0 &&
    blueprintDirectives.antiClicheBlacklist.length === 0 &&
    blueprintDirectives.sceneVoiceAndSensoryLens === null
  ) {
    return null;
  }
  return {
    infoReleaseMap: mergedMap,
    emotionCurve: mergedCurve,
    atomicEdits,
    storyDecisionPatch,
    decisionNote,
    climaxAndTwistPlan: climaxAndTwistPlan ?? null,
    blueprintTier: blueprintClassification.tier,
    scenePlanActions: blueprintDirectives.scenePlanActions,
    antiClicheBlacklist: blueprintDirectives.antiClicheBlacklist,
    sceneVoiceAndSensoryLens: blueprintDirectives.sceneVoiceAndSensoryLens,
  };
}

/**
 * Story 7.3：Director atomic-edit dispatch 结果（validated expansion，供工作台可见 + 7.4 落地消费）。
 * - proposals：过滤幻觉 sceneRef 后的有效提议（AtomicEditProposal[]）。
 * - sceneGraphActions / promiseActions：展开成既有 bounded actions（喂既有 handler 落地的输入）。
 * - validation：validateAtomicEditOps 结果（valid=false 时 blockingIssues 非空，不落盘）。
 *
 * 落地（apply 到 project.yaml）defer 7.4（prose 重生成闭环）；7.3 只产 validated expansion。
 */
interface DirectorAtomicEditResult {
  proposals: AtomicEditProposal[];
  sceneGraphActions: import('@closure/shared-contracts').SceneGraphAction[];
  promiseActions: import('@closure/shared-contracts').PromiseAction[];
  validation: import('@closure/shared-contracts').AtomicEditValidation;
}

/**
 * Story 7.4 Step 3+4：Director atomic-edit apply 落盘 + scene_graph 刷新（design §3.1 落盘 + §3.2 时序耦合）。
 *
 * directorAtomicEdits（7.3 validated expansion）→ leader 调度 scene_graph_update + promise_ledger_update
 * handler 落盘。**D8 mode-conditional**（mirror 6.5 emergence / 6.3 DW-4）：auto mode（permissionMode='auto'）
 * → handler autoApply=true 直接 onFieldEdited(source:'agent') 落盘（version bump）；non-auto mode → handler
 * autoApply=false 产 field_patch envelope 供 write_chapter output metadata 携带（PatchReview 人审）。
 *
 * **落盘后刷新 initialArtifacts['scene_graph']**（design §3.2 关键耦合）：assemble 时取的旧 graph 须刷新，
 * 否则 draft-writer（selectScenesForEpisode）/ brief-compiler（compileSceneStateAtT）消费旧 graph → 单轮闭环
 * 失败（落盘了 graph 但 prose 反映旧结构）。🔑 **只 auto mode 刷新**（non-auto patch 未 accept，draft-writer
 * 用旧 graph，patch 经人审 accept 后下轮 redo 才消费新 graph——mirror "non-auto 未 accept → 不刷新"）。
 *
 * 范式判据（ADR-3）：handler 落盘 / onFieldEdited / applySceneGraphActions = 纯代码机械；"哪个 issue 用哪个
 * op" 归 Director LLM（7.3）。blocking 校验归 caller gate（validation.valid）；本 helper 落盘失败 graceful
 * warn 不破 chain（atomic-edit 是增强非硬约束，mirror 6.6 world-state 增强哲学）。
 *
 * @returns sceneGraphRefreshed（新 graph 供 caller 刷新 initialArtifacts；null=未落盘/non-auto/失败）+
 *          sceneGraphPatch / promisePatch（non-auto field_patch envelope 供 metadata；null=auto mode/未产）。
 */
async function applyDirectorAtomicEdits(
  directorAtomicEdits: DirectorAtomicEditResult,
  autoApply: boolean,
  ctx: ToolContext,
): Promise<{
  sceneGraphRefreshed: SceneGraph | null;
  sceneGraphPatch: unknown;
  promisePatch: unknown;
}> {
  const outcome: {
    sceneGraphRefreshed: SceneGraph | null;
    sceneGraphPatch: unknown;
    promisePatch: unknown;
  } = {
    sceneGraphRefreshed: null,
    sceneGraphPatch: null,
    promisePatch: null,
  };
  const toolCtx = { sessionId: ctx.sessionId, projectPath: ctx.projectPath, abort: ctx.abort };

  // scene_graph actions 非空 → 调 scene_graph_update handler（7.4 加 autoApply 双模式，mirror DW-4）。
  if (directorAtomicEdits.sceneGraphActions.length > 0) {
    const tool = registry.get('scene_graph_update');
    if (tool) {
      try {
        const res = await executeChainToolCall({
          tool,
          toolId: 'scene_graph_update',
          params: { actions: directorAtomicEdits.sceneGraphActions, autoApply },
          ctx: toolCtx,
          grant: { workflowId: 'chapter-chain', stage: 'director-edits' },
        });
        const meta = res.metadata as
          | { applied?: boolean; data?: SceneGraph; type?: string; field?: string; action?: string }
          | undefined;
        if (autoApply && meta?.applied === true && meta.data) {
          // auto mode：handler 直接落盘 → data 是 projected graph，供 caller 刷新 initialArtifacts 单轮闭环。
          outcome.sceneGraphRefreshed = meta.data;
        } else if (!autoApply && meta?.type === 'field_patch') {
          // non-auto mode：handler 产 field_patch envelope → 供 write_chapter output metadata 携带（PatchReview 人审）。
          outcome.sceneGraphPatch = meta;
        }
      } catch (err) {
        // handler 调用失败（IPC / project 未注册 / onFieldEdited throw 已被 handler 内部 catch）→ warn 不破 chain。
        logger.warn(
          { autoApply, err: err instanceof Error ? err.message : String(err) },
          'write_chapter: scene_graph_update handler 调用失败 → graceful skip atomic-edit scene_graph apply',
        );
      }
    }
  }

  // promise actions 非空 → 调 promise_ledger_update handler（6.5 已建 autoApply 双模式，emergence 用）。
  if (directorAtomicEdits.promiseActions.length > 0) {
    const tool = registry.get('promise_ledger_update');
    if (tool) {
      try {
        const res = await executeChainToolCall({
          tool,
          toolId: 'promise_ledger_update',
          params: { actions: directorAtomicEdits.promiseActions, autoApply },
          ctx: toolCtx,
          grant: { workflowId: 'chapter-chain', stage: 'director-edits' },
        });
        const meta = res.metadata as
          | { applied?: boolean; type?: string; field?: string; action?: string; data?: unknown }
          | undefined;
        if (!autoApply && meta?.type === 'field_patch') {
          // non-auto mode：field_patch envelope 供 metadata（PatchReview 人审）。
          outcome.promisePatch = meta;
        }
        // auto mode：handler 直接落盘 promise_registry（meta.applied===true）。promise_registry 不需刷新
        // initialArtifacts（draft-writer 不直读 promise_registry artifact；brief-compiler #7 已 assemble 进
        // chapter_brief，本次 run 不重跑 brief-compiler 的 #7 消费——promise 落盘为下章 ledger 读服务）。
      } catch (err) {
        logger.warn(
          { autoApply, err: err instanceof Error ? err.message : String(err) },
          'write_chapter: promise_ledger_update handler 调用失败 → graceful skip atomic-edit promise apply',
        );
      }
    }
  }

  return outcome;
}

/**
 * Story 7.4 §1.6：环 B 结构编辑触发的 prose 重生成注入的 minimal revision_intent（structuralEdit=true）。
 *
 * atomic-edit 落盘 + scene_graph 刷新后，draft-writer 消费新 graph 单轮重写正文。注入 revision_intent 带
 * structuralEdit=true 作 revision-guard §1.6 放行码数据通道（段落级结构改稿时 L2 放行故意结构改动）。
 *
 * 🔑 **零回归**：此 intent 无 scope.anchor（整章重写非段落精修）→ draft-writer formatRevisionIntent skip
 * （不灌改稿指令段，走正常整章路径）+ revision-guard 整章路径 skip（无 before/after 可比）。flag 仅作数据
 * 通道标记 + 为 Step 5 段落级结构 auto_revise 预留（届时带 scope.anchor，L2 真跑放行码）。
 */
function buildStructuralEditIntent(): RevisionIntent {
  return {
    change: { summary: '结构编辑（Director atomic-edit）后按新场景图重新生成正文' },
    lockedItems: [],
    rationale: {
      source: 'audit-finding',
      note: 'Director 据上章 cross-chapter 审核提议原子编辑，落盘后刷新 scene_graph 触发正文重生成',
    },
    provenance: {
      rawUserInstruction: '(Director 自动提议的结构编辑，非用户直选)',
      compilerNote: 'structuralEdit: scene_graph 已更新（atomic-edit 落盘），正文按新结构生成',
    },
    structuralEdit: true,
  };
}

// ── Story 7.4 Step 6：isomorphic-git 版本节点（ADR-8 回退 + FR-293 traceability，design §4.1 + §4.2）──
//
// 修订落地后复用 git_commit tool（builtin.ts:521 既有 + gitCommitHandler）建版本节点。落地点两处：
//   环 A：leader redo 循环内 revision-guard clean splice 落定后（段落级保义改稿）。
//   环 B：atomic-edit apply 落盘 + scene_graph 刷新后（结构编辑）。
//
// **不每节点 commit**（chat-fatigue + git 历史噪音）——只在「修订落定」的 2 个点 commit。**首写（无修订）
// 不 commit**（既有行为，零回归——write_chapter / chain 现不 commit）。
//
// **revision_guard findings 不入 feedback_ledger**（design §4.2）：feedback_ledger 是 cross-chapter Director
// 反馈专用；revision_guard findings 是本章护栏结果（Director 不读它做下章规划）。FR-293 精神由 git message
// （drift/findings 摘要可查回溯）+ 链段 artifact revision_guard（完整 findings 可检视）满足。完整 RevisionPass/Fix
// 记录表归不存在的 13.5——7.4 不建表。
//
// 经 registry.get('git_commit')（mirror feedback_ledger_read / scene_graph_update 调用模式，agent 不直连 git/fs，
// 守 module-boundaries）。graceful：git_commit 未注册/调用失败/无 working tree 变更 → warn/skip 不破 chain
// （git 版本节点是 traceability 增强非硬约束，mirror 6.6 world-state 增强哲学）。
//
// 范式判据（ADR-3）：git commit 调度/message 拼接 = 纯代码机械；不判语义。

/**
 * 修订落地后建 git 版本节点（design §4.1）。
 *
 * 先经 git_status 查 working tree 有无变更——无变更 skip（防空 commit 噪音，design「不每节点 commit」+
 * 「chat-fatigue」哲学；环 A redo splice 纯 in-memory 时自然 skip）。有变更 → git_commit 建 version node。
 *
 * graceful：git_commit/git_status 未注册（测试环境 registry 空）或调用失败 → warn/skip 不破 chain。
 */
async function commitRevisionNode(message: string, ctx: ToolContext): Promise<void> {
  const gitCommit = registry.get('git_commit');
  if (!gitCommit) {
    // 测试环境 registry 空 / 未 registerBuiltinTools → graceful skip（mirror fetchPrevEpisodeFeedback）。
    return;
  }
  // 防空 commit 噪音：先查 working tree 有无变更，无则 skip。
  // 环 A redo splice 纯 in-memory（chain artifact 无 disk 写）→ 环 A 落地点 count=0 自然 skip；
  // 环 B atomic-edit 落盘（scene_graph persisted）→ count>0 commit。Director autoApply 持久化的 info/emotion
  // 变更也在 working tree → 环 A 落地点若 Director 落了盘也会 commit（cumulative write_chapter 变更）。
  const gitStatus = registry.get('git_status');
  if (gitStatus) {
    try {
      const statusRes = await gitStatus.execute(
        {},
        { sessionId: ctx.sessionId, projectPath: ctx.projectPath, abort: ctx.abort },
      );
      const count = (statusRes.metadata as { count?: unknown } | undefined)?.count;
      if (typeof count !== 'number' || count === 0) {
        // 无 working tree 变更 → skip 空 commit。
        return;
      }
    } catch {
      // git_status 失败 → 不阻断 commit（可能 status 工具问题但 commit 可用），fall through 试 commit。
    }
  }
  try {
    await gitCommit.execute(
      { message },
      { sessionId: ctx.sessionId, projectPath: ctx.projectPath, abort: ctx.abort },
    );
    logger.info(
      { message },
      'write_chapter: revision version node committed (ADR-8 回退 + FR-293 traceability)',
    );
  } catch (err) {
    // git_commit 失败（无 git repo / IPC 失败 / 空仓库）→ warn 不破 chain（traceability 增强非硬约束）。
    logger.warn(
      { message, err: err instanceof Error ? err.message : String(err) },
      'write_chapter: git_commit 失败 → graceful skip revision version node',
    );
  }
}

/**
 * 构建修订版本节点 message（design §4.1 + §4.2 FR-293 精神）。
 *
 * 格式：`revision: <类型> (<触发源>)` + 可选 findings 摘要（drift/findings 可查回溯）。
 * - 现存触发源 = 结构编辑（Director-atomic-edit，环 B 落盘点）；「段落级保义改稿 (auto_revise)」变体
 *   随 leader redo 编排段退役（09-13 W1a）——修订落定的版本节点收口随新链落盘拆两步（F1a/F1b）归
 *   后续波次，届时按需复用。
 * - revision_guard 6 类 drift findings 留链段 artifact 可检视，**不入 message 也不入 feedback_ledger**。
 *
 * 纯代码机械拼接（范式判据 ✓）。findings 数量 cap（5 条）防 message 过长。
 */
function buildRevisionCommitMessage(
  type: '段落级保义改稿' | '结构编辑',
  trigger: 'auto_revise' | 'Director-atomic-edit',
  findings?: ReadonlyArray<{ severity?: string; quote?: string; explanation?: string }>,
): string {
  const lines = [`revision: ${type} (${trigger})`];
  if (findings && findings.length > 0) {
    lines.push('');
    lines.push('Reader-Audit findings（触发本次修订）:');
    for (const f of findings.slice(0, 5)) {
      const sev = f.severity ?? '?';
      const quote = f.quote ?? '';
      const expl = f.explanation ?? '';
      lines.push(`  · [${sev}] "${quote}" — ${expl}`);
    }
    if (findings.length > 5) {
      lines.push(`  · ... 及另外 ${findings.length - 5} 条`);
    }
  }
  return lines.join('\n');
}

/**
 * Story 7.3：检查 proposal 引用的 sceneId 是否锚既有场景（本章场景集 ∪ 既有 graph nodes）。
 * 纯代码机械（mirror CR-inforelease-steer-4 hallucinated-sceneRef filter），非语义判断。
 * 锚不定的 proposal（LLM 幻觉不存在的 sceneId）→ 丢（免 expand 出 dangling edge 落盘污染图）。
 */
function proposalAnchorsExistingScene(
  proposal: AtomicEditProposal,
  sceneIds: Set<string>,
): boolean {
  const op = proposal.op;
  switch (op.op) {
    case 'add_plot_bridge':
      return sceneIds.has(op.between.fromSceneId) && sceneIds.has(op.between.toSceneId);
    case 'add_suspense':
      // atSceneId + resolveTowardsSceneId 须锚既有；suspenseScene 是新钩子场（允许不在既有集，expand 后加进图）。
      return sceneIds.has(op.atSceneId) && sceneIds.has(op.resolveTowardsSceneId);
    case 'add_foreshadow':
      return sceneIds.has(op.plantBeatSceneId) && sceneIds.has(op.payoffBeatSceneId);
    case 'insert_twist':
      return sceneIds.has(op.afterSceneId) && op.rewireEdgesTo.every((id) => sceneIds.has(id));
    case 'revise_event':
      return sceneIds.has(op.sceneId);
  }
}

/**
 * 构建场景结构摘要串供 Director chapterScenes var（Story 6.3）。
 *
 * 纯代码机械投影（范式判据 ✓）——把 SceneNode 的结构描述字段（storyTimeLabel/storyTime/role/outcomeType/
 * pacingRole）拼成可读摘要。Director 拿场景 id 查 query_cognition_graph 取 perspective 状态，摘要只供
 * 识别场与理解其结构功能（无正文——SceneNode 无 prose 字段）。
 *
 * mirror selectScenesForEpisode 的结构面投影哲学（不 dump 全量，只取写作结构子集）。
 */
export function summarizeSceneForDirector(n: SceneNode): string {
  const parts: string[] = [];
  if (typeof n.title === 'string' && n.title.trim().length > 0) {
    parts.push(n.title.trim());
  }
  if (typeof n.summary === 'string' && n.summary.trim().length > 0) {
    parts.push(`summary=${n.summary.trim()}`);
  }
  if (n.storyTimeLabel) {
    parts.push(n.storyTimeLabel);
  } else {
    parts.push(`storyTime=${n.storyTime}`);
  }
  if (n.role && n.role !== 'normal') parts.push(n.role);
  if (n.outcomeType) parts.push(`outcome=${n.outcomeType}`);
  if (n.pacingRole) parts.push(`pacing=${n.pacingRole}`);
  if (Array.isArray(n.assetRefs) && n.assetRefs.length > 0) {
    parts.push(`assetRefs=[${n.assetRefs.join(',')}]`);
  }
  if (Array.isArray(n.location_refs) && n.location_refs.length > 0) {
    parts.push(`location_refs=[${n.location_refs.join(',')}]`);
  }
  if (Array.isArray(n.lineTags) && n.lineTags.length > 0) {
    parts.push(`lineTags=[${n.lineTags.join(',')}]`);
  }
  const spatialTransition = (n as { spatialTransition?: unknown }).spatialTransition;
  if (typeof spatialTransition === 'string' && spatialTransition.trim().length > 0) {
    parts.push(`spatialTransition=${spatialTransition.trim()}`);
  } else if (
    spatialTransition &&
    typeof spatialTransition === 'object' &&
    typeof (spatialTransition as { mode?: unknown }).mode === 'string'
  ) {
    parts.push(`spatialTransition=${(spatialTransition as { mode: string }).mode}`);
  }
  const bp = n.craftBlueprint;
  if (bp) {
    const bpParts: string[] = [];
    if (bp.authoredBy) bpParts.push(`by=${bp.authoredBy}`);
    if (bp.weight) bpParts.push(`weight=${bp.weight}`);
    if (bp.activePhilosophyLens?.length) {
      const normalizedLens = normalizeCreativePhilosophyArchetypes(bp.activePhilosophyLens);
      if (normalizedLens.length > 0) bpParts.push(`lens=[${normalizedLens.join(',')}]`);
    }
    if (bp.goal?.trim()) bpParts.push(`goal=${bp.goal.trim()}`);
    if (bp.obstacle?.trim()) bpParts.push(`obstacle=${bp.obstacle.trim()}`);
    if (bp.tacticShift?.trim()) bpParts.push(`tacticShift=${bp.tacticShift.trim()}`);
    if (bp.polarity) {
      bpParts.push(`polarity=${bp.polarity.entry}->${bp.polarity.turnPoint}->${bp.polarity.exit}`);
    }
    if (bp.staging) {
      const pm = bp.staging.performanceMotivation;
      const st = [
        bp.staging.stageTonePermit?.trim() ? `tone=${bp.staging.stageTonePermit.trim()}` : '',
        bp.staging.physicalBlockingProps?.trim()
          ? `props=${bp.staging.physicalBlockingProps.trim()}`
          : '',
        bp.staging.subtext?.trim() ? `subtext=${bp.staging.subtext.trim()}` : '',
        pm?.beatHook?.trim() ? `perfMotive=${pm.source}:${pm.beatHook.trim()}` : '',
      ].filter(Boolean);
      if (st.length > 0) bpParts.push(`staging(${st.join('|')})`);
    }
    if (bpParts.length > 0) {
      parts.push(`craftBlueprint={${bpParts.join('; ')}}`);
    }
  }
  return parts.join('；');
}

/**
 * Wave 8 Stage 0 m-4：从编译上下文 / creative_brief / scene_graph / asset_cards 汇编
 * `runPreWriteImportanceConsultation` 所需的可选富化字段：
 * `episodeIndex`、`coreSellingPoint`、`namedCharacterAuditSummary`（全 optional 兼容）。
 */
export function buildPreWriteConsultationEnrichment(input: {
  episodeId: string;
  episodeOutlines?: readonly EpisodeOutline[];
  creativeBrief?: Record<string, unknown> | null;
  sceneGraph?: SceneGraph | null;
  assetCards?: readonly unknown[];
  chapterBrief?: ChapterBrief;
  isGoldenOpening?: boolean;
}): {
  episodeIndex?: number;
  coreSellingPoint?: string;
  namedCharacterAuditSummary?: string;
} {
  const episodeOutline = input.episodeOutlines?.find((e) => e.id === input.episodeId);
  const episodeIndex =
    typeof episodeOutline?.index === 'number' && Number.isInteger(episodeOutline.index)
      ? episodeOutline.index
      : undefined;

  const briefRec =
    input.creativeBrief && typeof input.creativeBrief === 'object'
      ? input.creativeBrief
      : undefined;
  const sellingParts: string[] = [];
  if (typeof briefRec?.core_selling_point === 'string' && briefRec.core_selling_point.trim()) {
    sellingParts.push(briefRec.core_selling_point.trim());
  }
  if (
    typeof briefRec?.reader_desire_substitute === 'string' &&
    briefRec.reader_desire_substitute.trim()
  ) {
    sellingParts.push(`代入渴望=${briefRec.reader_desire_substitute.trim()}`);
  }
  if (Array.isArray(briefRec?.primary_plot_modes)) {
    const modes = briefRec.primary_plot_modes
      .filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
      .map((m) => m.trim());
    if (modes.length > 0) {
      sellingParts.push(`主打模式=${modes.join('/')}`);
    }
  }
  const coreSellingPoint = sellingParts.length > 0 ? sellingParts.join('；') : undefined;

  const characterCardById = new Map<string, { id: string; name: string }>();
  const characterCardByName = new Map<string, string>();
  const allCharacterCards: Array<{ id: string; name: string }> = [];
  if (Array.isArray(input.assetCards)) {
    for (const rawCard of input.assetCards) {
      if (!rawCard || typeof rawCard !== 'object') continue;
      const card = rawCard as { id?: unknown; type?: unknown; name?: unknown };
      if (card.type !== 'character' || typeof card.id !== 'string' || !card.id.trim()) continue;
      const id = card.id.trim();
      const name = typeof card.name === 'string' && card.name.trim() ? card.name.trim() : id;
      const entry = { id, name };
      characterCardById.set(id, entry);
      characterCardByName.set(name, id);
      allCharacterCards.push(entry);
    }
  }

  const isOpeningWindow = Boolean(
    input.isGoldenOpening || (episodeIndex !== undefined && episodeIndex >= 0 && episodeIndex <= 2),
  );
  const targetEpisodeIds = new Set<string>([input.episodeId]);
  if (isOpeningWindow && Array.isArray(input.episodeOutlines)) {
    for (const ep of input.episodeOutlines) {
      if (typeof ep.index === 'number' && ep.index >= 0 && ep.index <= 2 && ep.id) {
        targetEpisodeIds.add(ep.id);
      }
    }
  }

  const appearedIds = new Set<string>();
  const recordCharacterRef = (ref: unknown) => {
    if (typeof ref !== 'string') return;
    const clean = ref.trim();
    if (!clean) return;
    if (characterCardById.has(clean)) {
      appearedIds.add(clean);
      return;
    }
    const matchedByName = characterCardByName.get(clean);
    if (matchedByName) {
      appearedIds.add(matchedByName);
    }
  };

  if (Array.isArray(input.sceneGraph?.nodes)) {
    for (const node of input.sceneGraph.nodes) {
      let inWindow = false;
      for (const epId of targetEpisodeIds) {
        if (isSceneInEpisode(node, epId)) {
          inWindow = true;
          break;
        }
      }
      if (!inWindow) continue;
      if (Array.isArray(node.assetRefs)) {
        for (const ref of node.assetRefs) recordCharacterRef(ref);
      }
      if (typeof (node as { pov?: unknown }).pov === 'string') {
        recordCharacterRef((node as { pov?: unknown }).pov);
      }
    }
  }

  if (Array.isArray(input.episodeOutlines)) {
    for (const ep of input.episodeOutlines) {
      if (!targetEpisodeIds.has(ep.id)) continue;
      if (Array.isArray(ep.character_progressions)) {
        for (const prog of ep.character_progressions) {
          if (typeof prog?.characterId === 'string' && prog.characterId.trim()) {
            appearedIds.add(prog.characterId.trim());
          }
        }
      }
    }
  }

  if (input.chapterBrief) {
    recordCharacterRef(input.chapterBrief.pov);
    if (Array.isArray(input.chapterBrief.characterProgressions)) {
      for (const prog of input.chapterBrief.characterProgressions) {
        if (typeof prog?.characterId === 'string' && prog.characterId.trim()) {
          appearedIds.add(prog.characterId.trim());
        }
      }
    }
  }

  const appearedNames = [...appearedIds].map((id) => characterCardById.get(id)?.name ?? id);
  let namedCharacterAuditSummary: string | undefined;
  if (isOpeningWindow) {
    if (appearedNames.length > 0) {
      const sample = appearedNames.slice(0, 10).join('、');
      namedCharacterAuditSummary =
        appearedNames.length > 5
          ? `前 3 章计划出场具名人物 ${appearedNames.length}/5 人（${sample}），已超 5 人预算，建议将非核心角色降格为无名群演或职称代称`
          : `前 3 章计划出场具名人物 ${appearedNames.length}/5 人（${sample}），在 5 人预算内`;
    } else if (allCharacterCards.length > 0) {
      const sample = allCharacterCards
        .slice(0, 8)
        .map((c) => c.name)
        .join('、');
      namedCharacterAuditSummary = `全书已建人物卡 ${allCharacterCards.length} 人（${sample}），前 3 章场次尚未绑定出场人物（须控制前 3 章实际出场具名人物 ≤ 5 人）`;
    }
  } else if (appearedNames.length > 0) {
    namedCharacterAuditSummary = `本章计划出场具名人物 ${appearedNames.length} 人（${appearedNames.slice(0, 10).join('、')}）`;
  }

  return {
    ...(episodeIndex !== undefined ? { episodeIndex } : {}),
    ...(coreSellingPoint ? { coreSellingPoint } : {}),
    ...(namedCharacterAuditSummary ? { namedCharacterAuditSummary } : {}),
  };
}

/**
 * Story 4.4：构建 project_theme artifact（ProjectThemeInput）供 completeness-verify-node L1 候选汇编消费。
 *
 * 纯代码机械汇编（非语义判断）：合并 declaredThemes（project.meta.theme + creative_brief.theme 去重）+
 * themeMappings（asset_cards type='visual_motif' 的 themeMapping 表/中/深收集）。completeness-verify-node
 * collectThemeCandidates 消费此 + scene_graph.lines[].themeRef 做 L1 主题候选汇编。
 *
 * graceful：缺 creative_brief / 缺 asset_cards / 无 visual_motif 卡 / themeMapping 字段全空 → declaredThemes
 * + themeMappings 均空。两源均空时返 null（不注入 artifact，L1 降级空候选，theme 类跳过，零回归）。
 *
 * 范式判据（ADR-3）：字符串去重 + 字段提取 = 纯代码；主题挣得裁判归 L2 LLM。
 *
 * @param project  loaded ChapterChainProjectInput（含 creative_brief / asset_cards / project_theme 字段）。
 * @returns        ProjectThemeInput 或 null（两源全空时）。
 */
/**
 * 把 Director 产的 per-scene directives 合入 InfoReleaseMap（pure function）。
 */
function mergeDirectorEntries(
  map: InfoReleaseMap,
  parsed: DirectorInfoReleaseEntry[],
  episodeId: string,
): InfoReleaseMap {
  if (parsed.length === 0) return map;
  const entries = [...map.entries];
  for (const { sceneRef, directive } of parsed) {
    const existingIdx = entries.findIndex((e) => e.sceneRef === sceneRef);
    if (existingIdx >= 0) {
      // 既有 entry：保留 id + reveal/withhold/dramaticIrony/notes，仅覆写 directive。
      entries[existingIdx] = { ...entries[existingIdx], directive };
    } else {
      // 新场：追加 entry（id 前缀 `director:` 标识 Director 产，避免与手写/既有 id 碰撞）。
      entries.push({
        id: `director:${sceneRef}`,
        sceneRef,
        episodeId,
        directive,
      });
    }
  }
  return { ...map, entries };
}

/**
 * 把 Director 产的 per-scene emotion points 合入 EmotionCurve（pure function，Story 5.2，mirror mergeDirectorEntries）。
 *
 * merge 策略（design §3.5 merge precedence 的数据源侧）：
 * - 既有 point（同 refId）→ 覆写（Director 刷新该场情绪目标，spread 保留 refId）。
 * - 新场（无既有 point）→ 追加。
 *
 * 范式判据（ADR-3）：by-refId 结构合并 = 纯代码机械（非语义裁判）。brief #10 的 leader-vs-Director emotionTarget
 * merge precedence 在 brief-compiler compileEmotionTarget 处理——本函数只产 emotion_curve.points[] 数据源。
 * unit/emotional_promises/catharsis_points 透传不动（mirror mergeDirectorEntries version/updatedBy 不变）。
 *
 * @param curve   既有 EmotionCurve（assembled default 或 project.yaml 既有）。
 * @param parsed  Director 产的合法 emotion points（parseDirectorEmotion 后 + 幻觉 refId filter 后）。
 * @returns       合入后的 EmotionCurve（points by-refId 覆写/追加）。
 */
function mergeDirectorEmotionPoints(curve: EmotionCurve, parsed: EmotionPoint[]): EmotionCurve {
  if (parsed.length === 0) return curve;
  const points = [...curve.points];
  for (const point of parsed) {
    const existingIdx = points.findIndex((p) => p.refId === point.refId);
    if (existingIdx >= 0) {
      // 既有 point：Director 刷新该场情绪目标，覆写。
      points[existingIdx] = point;
    } else {
      // 新场：追加。
      points.push(point);
    }
  }
  return { ...curve, points };
}

/**
 * Story 2.2 WP-D（design §4 gate 消费）：needs_world_anchor 拦截消息的设定覆盖缺口附注。
 *
 * 同一 `findSettingCoverageGaps` 单源（与 workflow.ts loadSettingCoverageForLeader leader 注入段共用，
 * design §4「单源」约束）——用 initialArtifacts 已 safeParse 的 sceneGraph（assemble 产，失败降级空图
 * → 本函数自然空附注）+ loadChainProjectInput 读的 project.asset_cards。过滤到本章 episode 涉及场：
 * 本章场集 = `isSceneInEpisode`（episodeId 直挂 + presentationSpans M:N，selectScenesForEpisode 同一
 * 判定器，单源 DRY）命中的 nodes；gap.sceneIds 命中任一本章场即算涉及。
 *
 * 只拼 dangling_ref（warning）——「本章场景引用的设定卡 X 不存在」是「缺什么」的具体化；scene_no_refs
 * 是 info 级弱结构信号（改 scene_graph_update 非设定债），不进 gate 消息。
 *
 * 范式判据（ADR-3）：纯代码 id 存在性检测 + episode 过滤（机械汇编进拦截文案）；不新增 gate 档位、
 * 不越权 block（prd R4：warning 附注，needs_world_anchor 本身已是阻断档）。
 *
 * @returns warning 附注串（无缺口/无本章涉及场 → ''，caller 拼接时零痕迹）。
 */
function formatChapterCoverageGaps(
  sceneGraph: SceneGraph | undefined,
  assetCards: ChapterChainProjectInput['asset_cards'],
  episodeId: string,
  episode: EpisodeOutline | undefined,
): string {
  // 本章场集（episode 直挂 + presentationSpans M:N）。可为空——dangling 部分随之空，
  // 集纲人物悬空不受场集空挡（21B：两个引用源独立）。
  const chapterSceneIds = new Set(
    (sceneGraph?.nodes ?? []).filter((n) => isSceneInEpisode(n, episodeId)).map((n) => n.id),
  );
  const gaps =
    chapterSceneIds.size > 0
      ? findSettingCoverageGaps(sceneGraph, assetCards).filter(
          (g) => g.kind === 'dangling_ref' && g.sceneIds.some((id) => chapterSceneIds.has(id)),
        )
      : [];
  // dogfood R2 #21B：集纲人物段悬空（character_progressions 声明的人物无卡——id 存在性，与
  // dangling_ref 同型的第二引用源）随同附注。无 progressions / 全有卡 → 零行。
  const unanchored = findUnanchoredCharacterProgressions(episode, assetCards).map(
    (id) =>
      `· 本章集纲为人物「${id}」排了进展，但没有对应角色卡——建基础卡或修引用（asset_cards_update）。`,
  );
  if (gaps.length === 0 && unanchored.length === 0) return '';
  const GAP_LINE_CAP = 5;
  const shown = gaps.slice(0, GAP_LINE_CAP).map((g) => `· ${g.message}`);
  if (gaps.length > GAP_LINE_CAP)
    shown.push(`· ……等共 ${gaps.length} 条缺口（此处列前 ${GAP_LINE_CAP} 条）`);
  return `\n本章设定缺口（warning 附注）：\n${[...shown, ...unanchored].join('\n')}`;
}

/** story-sync 单次原生落盘上限；保留旧导出名，超限保留完整非执行草稿。 */
export const STORY_SYNC_REVIEW_CAP = 8;

/**
 * 章节出处 label（CR-08-16-010）：chapterId 形如 'ch_1'/'ep1'（非纯数字）——「第 N 章」模板会产
 * 「第 ch_1 章」畸形文案并经 onFieldEdited reason 持久化进 sync event。纯数字 → 「第 N 章」；
 * 非数字 id 原样保留（「章节 ch_1」）；空 → 「本章」。resume IPC 消费侧（closureChainIpc）同源引用。
 */
export function formatStorySyncChapterLabel(label: string): string {
  if (/^\d+$/.test(label)) return `第 ${label} 章`;
  if (label.length > 0) return `章节 ${label}`;
  return '本章';
}

/** Complete extracted descriptions remain a native draft even when a stage cannot dispatch. */
interface StorySyncOutcome {
  patches: NonNullable<RunSnapshotSummary['storySync']>['patches'];
  stage: {
    state: 'draft' | 'confirmed' | 'failed-no-effect' | 'unknown';
    runId: string;
    stage: 'story-sync';
    reason?: string;
    result?: import('../types').ToolResult;
  };
  lines: string[];
}

async function applyStorySyncFeedback(args: {
  summary: RunSnapshotSummary;
  ctx: ToolContext;
  permissionMode: SessionPermissionMode;
  chapterId: string | undefined;
  isPaused: boolean;
}): Promise<StorySyncOutcome | null> {
  const { summary, ctx, permissionMode, isPaused } = args;
  const payload = summary.storySync;
  const mdCount = payload?.settingMdPatches?.length ?? 0;
  if (!payload || (!payload.patches.length && !mdCount && !payload.failedSettingMdPatches?.length))
    return null;
  const patches = structuredClone(payload.patches);
  const draft = (reason: string): StorySyncOutcome => ({
    patches,
    stage: { state: 'draft', runId: payload.runId, stage: 'story-sync', reason },
    lines: [
      '',
      `正文反哺的 ${patches.length + mdCount} 条完整提取已保留在原生草稿（run=${payload.runId}）；本次未派发该阶段：${reason}。不会自动重跑整章。`,
    ],
  });
  const origin = ctx.manualChapter?.author ?? ctx.nativeTurnReference;
  if (isPaused || summary.routeDecision?.decision !== 'accept_as_truth')
    return draft('内容决断尚未完成');
  if (!isAuthorizedDirectWriteMode(permissionMode))
    return draft('需要覆盖实际字段与 story_sync_apply 的当前作者任务范围');
  if (patches.length > STORY_SYNC_REVIEW_CAP)
    return draft(`超过单次 ${STORY_SYNC_REVIEW_CAP} 条的既有落盘上限，全部提取继续保留`);
  if (!origin || !ctx.skillExecutor?.applyChapterStorySync)
    return draft('准确原生章节来源或阶段端口不可用');
  try {
    const result = await ctx.skillExecutor.applyChapterStorySync(
      ctx.sessionId,
      payload,
      origin,
      ctx.abort,
    );
    if (result.metadata?.effectStatus === 'not-dispatched')
      return {
        ...draft(result.output),
        stage: {
          state: 'draft',
          runId: payload.runId,
          stage: 'story-sync',
          reason: result.output,
          result,
        },
      };
    const disposition = result.metadata?.nativeLeafDisposition as { status?: string } | undefined;
    const state =
      disposition?.status === 'confirmed' &&
      result.metadata?.ok !== false &&
      result.metadata?.applied === true
        ? 'confirmed'
        : disposition?.status === 'failed-no-effect'
          ? 'failed-no-effect'
          : 'unknown';
    return {
      patches,
      stage: { state, runId: payload.runId, stage: 'story-sync', result },
      lines: [
        '',
        state === 'confirmed'
          ? `正文反哺阶段已由本次原生效果回执确认（run=${payload.runId}）：${result.output}`
          : `正文反哺阶段结果${state === 'unknown' ? '尚未确认，可能已有部分效果' : '已记录为未执行效果'}（run=${payload.runId}）。完整输出与原生事实已保留：${result.output}。先核对原任务，不自动重复派发或重跑整章。`,
      ],
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      patches,
      stage: { state: 'unknown', runId: payload.runId, stage: 'story-sync', reason },
      lines: [
        '',
        `正文反哺阶段未取得完整完成回执（run=${payload.runId}，stage=story-sync）：${reason}。可能已有部分效果；完整提取与原生检查点仍保留。先核对原任务，不自动重复派发或重跑整章。`,
      ],
    };
  }
}

const NEEDS_VERIFICATION_DISPLAY_CAP = 5;
const NEEDS_VERIFICATION_QUOTE_MAX_CHARS = 60;

/** quote 显示截断（机械；超长尾部加省略号，quote 原文完整活在 review.latest）。 */
function truncateQuoteForDisplay(quote: string): string {
  if (quote.length <= NEEDS_VERIFICATION_QUOTE_MAX_CHARS) return quote;
  return `${quote.slice(0, NEEDS_VERIFICATION_QUOTE_MAX_CHARS)}……`;
}

/** 挂起明细文案（矛盾/偏离或缺漏清单——机械投影，mirror suspension 明细格式）。 */
function formatResearchSuspensionDetail(suspension: ResearchSuspension): string[] {
  const lines: string[] = [];
  if (suspension.kind === 'verify_exhausted') {
    lines.push(
      `本章出发核查 ${suspension.rounds} 轮仍未通过（verify_exhausted）——写手在动笔前的调查简报始终有缺漏未清空，本章挂起：`,
    );
    for (const g of suspension.gaps ?? []) {
      lines.push(`  · 缺漏：${g.desc}（补查线索：${g.source_hint}）`);
    }
    if ((suspension.gaps ?? []).length === 0) {
      lines.push('  ·（挂起载荷未附缺漏清单——防御性兜底形态，正常路径不应出现）');
    }
  } else {
    lines.push(
      '本章动笔前自查发现任务卡与资料矛盾 / 写前偏离（research_contradiction）——结构性问题不带病开写，本章挂起，须作者决断：',
    );
    for (const i of suspension.evidence?.contradictions ?? []) {
      lines.push(`  · 矛盾：${i.desc}`);
    }
    for (const d of suspension.evidence?.deviations ?? []) {
      lines.push(
        `  · 偏离：${d.scene_ref}——计划 ${d.plan_says} / 写手拟 ${d.brief_says}（${d.reason}）`,
      );
    }
    if (
      (suspension.evidence?.contradictions ?? []).length === 0 &&
      (suspension.evidence?.deviations ?? []).length === 0
    ) {
      lines.push('  ·（证据清单为空——核查器升级判定，见日志）');
    }
  }
  return lines;
}

/**
 * 批量模式挂起章标记（deliverable 4，prd A5「挂起该章继续他章」）：活跃批量存在且本章在批量
 * chapterMap 内 → 该章全部场并入 suspendedSceneIds（机械记账，不靠 LLM 自觉；batch_status 据此把
 * 挂起场剔出待推进 + 呈报）。幂等（已标不重复写）；CR-008 upsert 拒写（batches.json 不可读）→ graceful
 * warn 不破 tool result（挂起呈现照常，批量标记缺失可 batch_status 对账补）。
 */
async function markSuspendedChapterInBatch(
  ctx: ToolContext,
  chapterId: string | undefined,
  suspension: ResearchSuspension,
): Promise<string[]> {
  if (!chapterId) return []; // 无 chapterId（非批量直调形态）→ 无从对章，零标记（挂起呈现照常）。
  const active = findActiveBatchRun(ctx.projectPath, ctx.sessionId);
  if (!active) return [];
  const scenes = Object.entries(active.chapterMap)
    .filter(([, ch]) => ch === chapterId)
    .map(([sceneId]) => sceneId);
  if (scenes.length === 0) return []; // 本章不在批量内（单章直写）→ 零标记。
  const existing = new Set(active.suspendedSceneIds ?? []);
  if (scenes.every((s) => existing.has(s))) return []; // 幂等：已标不重复写。
  try {
    upsertBatchRun(ctx.projectPath, {
      ...active,
      suspendedSceneIds: [...existing, ...scenes.filter((s) => !existing.has(s))],
      updatedAt: Date.now(),
    });
  } catch (err) {
    logger.warn(
      { chapterId, err: err instanceof Error ? err.message : String(err) },
      'write_chapter: batch suspension mark failed → graceful skip（batch_status 对账仍可见挂起章未推进）',
    );
    return [];
  }
  return [
    `批量标记：本章 ${scenes.length} 场已标挂起（${suspension.kind === 'research_contradiction' ? '矛盾/偏离' : '核查未过'}）——批量继续其他章，作者决断后重写本章。`,
  ];
}

// ── 链流程重排 W2（R4 / hardEscalate 处置矩阵）：auto 档挂起跳章 + 同章连续挂起计数 ──
//
// auto 档安全自决（prd R4 拍板，翻 8.4 全档位暂停）：单次 researchSuspension → **跳章+标记**（终止链
// 释放租约 + markSuspendedChapterInBatch 复用 + 上报——批量 suspendedSceneIds 机械记账，单章场景 =
// 终止即终态）；suggest/readonly 维持暂停叫人（8.4 原语义，现状零变化）。
//
// **同章连续挂起 ≥2**（design §3「强难 = 收敛失败机械信号」）：跨 write_chapter 调用计数（内存
// module-level Map，key=`${sessionId}:${episodeId}`——挂起跳章 +1 / 该章成功落地清零）。≥2 时按
// hardEscalatePolicy 分流：'ask'（缺省）→ 不再跳章，暂停叫人（快照保留，人决断）；'auto'（真全自动）
// → 终弃+标记上报（mirror cap 超限终弃形态）。计数是 best-effort 内存态（进程重启归零——重跑计数
// 保守偏低，安全向）。测试隔离：__resetSuspensionStreaks 清表。
//
// CR-15（09-13）：计数条目带 lastAt 时间戳 + 24h 衰减窗——「连续」按时间邻接判：上次挂起距今超
// 24h 的条目视为过期清零后再计（防跨月旧计数把新一次挂起直接顶到 hard-stop/终弃）。终弃
// （abandonChapterForHardStop）时 clearSuspensionStreak——终弃已把问题上报作者，重跑须从满额
// 计数重启（否则重跑首次挂起即再 hard-stop/终弃，章永久不可写）。
interface SuspensionStreakEntry {
  count: number;
  /** 最近一次挂起时间戳（Date.now()）——24h 衰减窗判据。 */
  lastAt: number;
}

/** 挂起「连续」语义的时间邻接窗：上次挂起距今超此时长 → 计数过期清零（CR-15）。 */
const SUSPENSION_STREAK_DECAY_MS = 24 * 60 * 60 * 1000;

const suspensionStreaks = new Map<string, SuspensionStreakEntry>();

/** 测试 helper：清挂起连续计数（module 状态隔离）。 */
export function __resetSuspensionStreaks(): void {
  suspensionStreaks.clear();
}

/**
 * 测试 helper：注入挂起连续计数（CR-15 测试面——衰减窗 / 终弃清零 / 文案分派用例的 seeding；
 * lastAtAgeMs 缺省 0 = 刚发生）。生产代码不调。
 */
export function __seedSuspensionStreak(
  sessionId: string,
  episodeId: string,
  count: number,
  lastAtAgeMs = 0,
): void {
  suspensionStreaks.set(`${sessionId}:${episodeId}`, { count, lastAt: Date.now() - lastAtAgeMs });
}

/** 挂起连续计数查询（含测试观察面）；衰减感知——过期条目惰性清零后返 0（CR-15）。 */
export function peekSuspensionStreak(sessionId: string, episodeId: string): number {
  return readSuspensionStreak(sessionId, episodeId);
}

/** 衰减感知读：过期（上次挂起 > 24h）→ 清条目返 0（「连续」按时间邻接判，跨天旧挂起不算）。 */
function readSuspensionStreak(sessionId: string, episodeId: string, now = Date.now()): number {
  const key = `${sessionId}:${episodeId}`;
  const entry = suspensionStreaks.get(key);
  if (!entry) return 0;
  if (now - entry.lastAt > SUSPENSION_STREAK_DECAY_MS) {
    suspensionStreaks.delete(key);
    return 0;
  }
  return entry.count;
}

function clearSuspensionStreak(sessionId: string, episodeId: string): void {
  suspensionStreaks.delete(`${sessionId}:${episodeId}`);
}

export function applyDualTrackCanonIsolationToArtifacts(params: {
  projectPath: string;
  episodeId: string;
  chapterId?: string;
  initialArtifacts: Record<string, unknown>;
}): CrossChapterContextResolution | null {
  const { projectPath, episodeId, chapterId, initialArtifacts } = params;
  const rulesConfig = loadProjectWritingRulesSync(projectPath, initialArtifacts);
  const chapters = loadDualTrackChapterRecordsSync(projectPath, initialArtifacts, {
    includeBodies: true,
  });
  const targetChapterId = chapterId ?? episodeId;
  const targetOverrides = extractChapterRuleOverrides(initialArtifacts, {
    projectPath,
    chapterId: targetChapterId,
    episodeId,
  });

  const hasDualTrackMetadata = chapters.some(
    (ch) =>
      (ch.chapterKind !== undefined && ch.chapterKind !== 'mainline') ||
      ch.distributionMode === 'internal_unlocked' ||
      (ch.canonMemoryPolicy !== undefined && ch.canonMemoryPolicy !== 'full_canon_merge') ||
      Boolean(ch.sanitizedFactSummary),
  );
  const hasExplicitMemoryOrTail =
    typeof initialArtifacts['previous_chapter_tail'] === 'string' ||
    Array.isArray(initialArtifacts['dual_track_memory_entries']) ||
    (initialArtifacts['writing_memory'] !== undefined &&
      typeof initialArtifacts['writing_memory'] === 'object') ||
    (initialArtifacts['world_memory'] !== undefined &&
      typeof initialArtifacts['world_memory'] === 'object');

  if (
    chapters.length === 0 &&
    !rulesConfig &&
    !hasDualTrackMetadata &&
    !targetOverrides?.distributionPolicy &&
    !hasExplicitMemoryOrTail &&
    typeof initialArtifacts['book_distribution_profile'] !== 'string'
  ) {
    return null;
  }

  const bookDistributionProfile =
    typeof initialArtifacts['book_distribution_profile'] === 'string'
      ? (initialArtifacts[
          'book_distribution_profile'
        ] as import('@closure/shared-contracts').BookDistributionProfile)
      : (rulesConfig?.bookDistributionProfile ?? 'public_serialized');

  const effectiveChapters = (() => {
    if (!targetOverrides?.distributionPolicy) return chapters;
    const idx = chapters.findIndex((c) => c.id === targetChapterId);
    if (idx >= 0) {
      const next = [...chapters];
      next[idx] = { ...next[idx]!, ...targetOverrides.distributionPolicy };
      return next;
    }
    return [
      ...chapters,
      {
        id: targetChapterId,
        title: targetChapterId,
        ...targetOverrides.distributionPolicy,
      },
    ];
  })();

  const rawMemoryEntries = Array.isArray(initialArtifacts['dual_track_memory_entries'])
    ? (initialArtifacts['dual_track_memory_entries'] as DualTrackMemoryEntry[])
    : undefined;

  const canonResolution = resolveCrossChapterCanonContext({
    chapters: effectiveChapters,
    targetChapterId,
    bookDistributionProfile,
    ...(rawMemoryEntries ? { memoryEntries: rawMemoryEntries } : {}),
  });

  if (
    canonResolution.previousChapterTail ||
    typeof initialArtifacts['previous_chapter_tail'] === 'string'
  ) {
    initialArtifacts['previous_chapter_tail'] = canonResolution.previousChapterTail;
  }
  if (canonResolution.sanitizedBridgeFacts.length > 0) {
    initialArtifacts['sanitized_bridge_facts'] = canonResolution.sanitizedBridgeFacts;
  }
  if (rawMemoryEntries) {
    initialArtifacts['dual_track_memory_entries'] = canonResolution.allowedMemoryEntries;
  }

  if (
    initialArtifacts['world_memory'] &&
    typeof initialArtifacts['world_memory'] === 'object' &&
    !Array.isArray(initialArtifacts['world_memory'])
  ) {
    initialArtifacts['world_memory'] = filterWorldMemoryForTargetChapter({
      worldMemory: initialArtifacts['world_memory'] as Record<string, unknown>,
      chapters: effectiveChapters,
      targetChapterId,
      bookDistributionProfile,
    });
  }

  if (
    initialArtifacts['writing_memory'] &&
    typeof initialArtifacts['writing_memory'] === 'object' &&
    !Array.isArray(initialArtifacts['writing_memory'])
  ) {
    const wm = initialArtifacts['writing_memory'] as Record<string, unknown>;
    if (wm.actual && typeof wm.actual === 'object' && !Array.isArray(wm.actual)) {
      initialArtifacts['writing_memory'] = {
        ...wm,
        actual: filterWorldMemoryForTargetChapter({
          worldMemory: wm.actual as Record<string, unknown>,
          chapters: effectiveChapters,
          targetChapterId,
          bookDistributionProfile,
        }),
      };
    } else {
      initialArtifacts['writing_memory'] = filterWorldMemoryForTargetChapter({
        worldMemory: wm,
        chapters: effectiveChapters,
        targetChapterId,
        bookDistributionProfile,
      });
    }
  }

  initialArtifacts['dual_track_canon_context'] = {
    bookDistributionProfile,
    targetChapterId,
    tailSourceChapterId: canonResolution.tailSourceChapterId,
    isolatedRawChapterIds: canonResolution.isolatedRawChapterIds,
    sanitizedBridgeFacts: canonResolution.sanitizedBridgeFacts,
    exemptFromPublicAuditRedline: canonResolution.exemptFromPublicAuditRedline,
  };

  return canonResolution;
}

const projectLockChains = new Map<string, Promise<unknown>>();

function canonicalProjectLockKey(projectPath: string): string {
  let resolved = path.resolve(projectPath);
  try {
    resolved = realpathSync.native(resolved);
  } catch {
    // non-existent path retains lexical key
  }
  return foldPathForDenyOrKey(resolved);
}

/**
 * 进程内 per-project FIFO 写锁（与 shell `withProjectLock` 同 canonical key 语义）。
 * 串行化 `write-chapter` 对 `project.yaml` 的 read-modify-write，防止并发写丢更新。
 */
export async function withProjectLock<T>(projectDir: string, op: () => Promise<T> | T): Promise<T> {
  const key = canonicalProjectLockKey(projectDir);
  const prev = projectLockChains.get(key) ?? Promise.resolve();
  const result = prev.then(
    () => op(),
    () => op(),
  );
  const tail = result.then(
    () => {
      if (projectLockChains.get(key) === tail) projectLockChains.delete(key);
    },
    () => {
      if (projectLockChains.get(key) === tail) projectLockChains.delete(key);
    },
  );
  projectLockChains.set(key, tail);
  return result;
}

export async function persistCandidateTitlesToProjectYaml(
  projectPath: string,
  chapterId: string | undefined,
  candidateTitles: readonly string[] | undefined,
  skillExecutor?: unknown,
): Promise<void> {
  const cleanId = typeof chapterId === 'string' ? chapterId.trim() : '';
  const cleanCandidates = Array.isArray(candidateTitles)
    ? candidateTitles
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    : [];
  if (!projectPath || !cleanId || cleanCandidates.length === 0) return;

  const yamlPath = path.resolve(projectPath, 'project.yaml');
  if (!existsSync(yamlPath)) return;

  const runWrite = async (): Promise<void> => {
    const rawText = readFileSync(yamlPath, 'utf-8');
    const parsed = yaml.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const doc = parsed as Record<string, unknown>;
    const novel = doc.novel as Record<string, unknown> | undefined;
    if (!novel || !Array.isArray(novel.chapters)) return;
    const matched = novel.chapters.find(
      (ch) => ch && typeof ch === 'object' && (ch as Record<string, unknown>).id === cleanId,
    ) as Record<string, unknown> | undefined;
    if (!matched) return;
    if (
      Array.isArray(matched.candidate_titles) &&
      JSON.stringify(matched.candidate_titles) === JSON.stringify(cleanCandidates)
    ) {
      return;
    }
    matched.candidate_titles = cleanCandidates;
    const serialized = yaml.stringify(doc, { lineWidth: 120, aliasDuplicateObjects: false });
    atomicWriteFileSync(yamlPath, serialized, 'utf-8');
  };

  try {
    const externalLock = (
      skillExecutor as
        | { withProjectLock?: <R>(dir: string, fn: () => Promise<R> | R) => Promise<R> }
        | undefined
    )?.withProjectLock;
    await withProjectPersistenceAdmission(projectPath, () =>
      withProjectLock(projectPath, () =>
        typeof externalLock === 'function' ? externalLock(projectPath, runWrite) : runWrite(),
      ),
    );
  } catch (err) {
    logger.warn(
      {
        err: err instanceof Error ? err.message : String(err),
        projectPath,
        chapterId: cleanId,
      },
      'write_chapter: best-effort candidate_titles sync skipped',
    );
  }
}

export interface WorldPreflightInput {
  projectPath: string;
  sessionId: string;
  abort: AbortSignal;
  readContext: import('@closure/shared-contracts').NativeReadContext;
  worldQuerySession: {
    sessionId: string;
    abort: AbortSignal;
    readContext: import('@closure/shared-contracts').NativeReadContext;
    nativeTurnReference?: import('../types').NativeTurnReference;
  };
  novelChapters?: ReadonlyArray<{ id: string; status?: unknown; sort_order?: unknown }>;
  episodeOutlines?: ReadonlyArray<{ id: string; index: number; status?: unknown }>;
  writablePreflight: boolean;
  onWorldStateKnown?: (enabled: boolean) => void;
  runBackfill?: (
    parentSessionId: string,
    options?: { abort?: AbortSignal; force?: boolean },
  ) => Promise<{ ok: boolean; degraded?: boolean; reason?: string; episodesWritten?: number }>;
}

/**
 * L0 写前源状态预检（必须在 observeNativeChapterWorldSource 冻结 worldSource 之前执行）：
 * - unknown 时间域或第 1 章冷启动零消耗跳过；
 * - 检测前序已完稿章节（ordinal < targetOrdinal）是否存在 generation-stale 或缺失切片；
 * - 可写预飞阶段且项目已启用世界状态库时，触发有界增量补提取（保留 source='amendment'）；
 * - 只读/不可写回放状态下仅记录结构化 preflightStaleWarnings，绝不在冻结后改写世界库。
 */
export async function runPreFreezeWorldPreflight(input: WorldPreflightInput): Promise<{
  warnings: PreflightStaleWarning[];
  staleFields: string[];
  backfilled: boolean;
}> {
  const warnings: PreflightStaleWarning[] = [];
  const staleFields: string[] = [];
  if (input.readContext.t.kind === 'unknown') {
    input.onWorldStateKnown?.(false);
    return { warnings, staleFields, backfilled: false };
  }

  const targetOrdinal =
    input.readContext.h.kind === 'chapter-bounded'
      ? input.readContext.h.targetOrdinal
      : (input.readContext.target.targetOrdinal ?? 0);
  if (targetOrdinal <= 0) {
    input.onWorldStateKnown?.(false);
    return { warnings, staleFields, backfilled: false };
  }

  const priorEpisodeIds = input.readContext.presentationOrder.orderedEpisodeIds.slice(
    0,
    targetOrdinal,
  );
  if (priorEpisodeIds.length === 0) {
    input.onWorldStateKnown?.(false);
    return { warnings, staleFields, backfilled: false };
  }

  // 检查 stale 字段标记（若工具注册）
  const staleTool = registry.get('list_stale_fields');
  if (staleTool) {
    try {
      const staleRes = await executeChainToolCall({
        tool: staleTool,
        toolId: 'list_stale_fields',
        params: {},
        ctx: { ...input.worldQuerySession, projectPath: input.projectPath },
      });
      const meta = staleRes.metadata as { ok?: unknown; staleFields?: unknown } | undefined;
      if (meta?.ok === true && Array.isArray(meta.staleFields)) {
        for (const f of meta.staleFields) {
          if (typeof f === 'string' && f.trim()) staleFields.push(f.trim());
        }
      }
    } catch {
      // ignore non-fatal list_stale_fields probe failure
    }
  }

  // 扫描前序已完稿章节的章摘要 / 世界切片状态
  const summaryTool = registry.get('query_chapter_summary');
  let worldStateEnabled = false;
  const staleOrMissingEpisodes: Array<{
    episodeId: string;
    reason: 'generation-stale' | 'missing-slice';
  }> = [];

  if (summaryTool) {
    try {
      const byEp = new Map<string, Record<string, unknown>>();
      const staleSeen = new Set<string>();
      let hasStaleExclusions = false;
      const hasChapterProseFileOnDisk = (epId: string): boolean => {
        const chId = resolveChapterIdForEpisode(
          input.episodeOutlines as never,
          input.novelChapters as never,
          epId,
        );
        if (!chId) return false;
        const ch = (input.novelChapters ?? []).find((c) => c.id === chId) as
          | { sections?: Array<{ content_file?: unknown }> }
          | undefined;
        if (!Array.isArray(ch?.sections)) return false;
        for (const sec of ch.sections) {
          if (typeof sec?.content_file !== 'string' || !sec.content_file.trim()) continue;
          const abs = path.resolve(input.projectPath, sec.content_file);
          if (!existsSync(abs)) continue;
          try {
            if (readFileSync(abs, 'utf-8').trim().length > 0) return true;
          } catch {
            // ignore unreadable section file
          }
        }
        return false;
      };
      const isEpisodeDrafted = (epId: string): boolean => {
        const epOutline = input.episodeOutlines?.find((e) => e.id === epId);
        return (
          epOutline?.status === 'drafted' ||
          epOutline?.status === 'revised' ||
          epOutline?.status === 'locked' ||
          hasChapterProseFileOnDisk(epId) ||
          Boolean(
            resolveChapterIdForEpisode(
              input.episodeOutlines as never,
              input.novelChapters as never,
              epId,
            ),
          )
        );
      };
      const hasAnyPriorDraftedWithProseOrStatus = priorEpisodeIds.some((epId) => {
        const epOutline = input.episodeOutlines?.find((e) => e.id === epId);
        return (
          epOutline?.status === 'drafted' ||
          epOutline?.status === 'revised' ||
          epOutline?.status === 'locked' ||
          hasChapterProseFileOnDisk(epId)
        );
      });

      for (let offset = 0; offset < priorEpisodeIds.length; offset += 50) {
        const chunkIds = priorEpisodeIds.slice(offset, offset + 50);
        const res = await executeChainToolCall({
          tool: summaryTool,
          toolId: 'query_chapter_summary',
          params: { episodeIds: chunkIds },
          ctx: { ...input.worldQuerySession, projectPath: input.projectPath },
        });
        const meta = res.metadata as
          | {
              ok?: unknown;
              summaries?: Array<Record<string, unknown>>;
              qualification?: { exclusions?: Record<string, unknown> };
            }
          | undefined;
        if (meta?.ok === true && Array.isArray(meta.summaries)) {
          const summaries = meta.summaries;
          if (summaries.length > 0 || hasAnyPriorDraftedWithProseOrStatus) {
            worldStateEnabled = true;
          }
          for (const s of summaries) {
            if (s && typeof s.episodeId === 'string') byEp.set(s.episodeId, s);
            const isStale =
              s?.generationStale === true ||
              s?.status === 'generation-stale' ||
              (typeof s?.summary === 'object' &&
                s.summary !== null &&
                typeof (s.summary as { degradedNote?: unknown }).degradedNote === 'string' &&
                (s.summary as { degradedNote: string }).degradedNote.includes('stale'));
            if (isStale && typeof s?.episodeId === 'string' && !staleSeen.has(s.episodeId)) {
              staleSeen.add(s.episodeId);
              staleOrMissingEpisodes.push({ episodeId: s.episodeId, reason: 'generation-stale' });
            }
          }
          const exclusions = meta.qualification?.exclusions;
          if (
            exclusions &&
            Object.keys(exclusions).some((k) => k.includes('stale') || k.includes('changed'))
          ) {
            worldStateEnabled = true;
            hasStaleExclusions = true;
          }
        }
      }

      if (hasStaleExclusions) {
        for (const epId of priorEpisodeIds) {
          if (byEp.has(epId) || staleSeen.has(epId)) continue;
          if (!isEpisodeDrafted(epId)) continue;
          staleSeen.add(epId);
          staleOrMissingEpisodes.push({ episodeId: epId, reason: 'generation-stale' });
        }
      } else if (worldStateEnabled) {
        // 项目已启用世界库：检查此前已完稿章节是否有缺失切片
        for (const epId of priorEpisodeIds) {
          if (byEp.has(epId) || staleSeen.has(epId)) continue;
          if (isEpisodeDrafted(epId)) {
            staleSeen.add(epId);
            staleOrMissingEpisodes.push({ episodeId: epId, reason: 'missing-slice' });
          }
        }
      }
    } catch (err) {
      input.abort.throwIfAborted();
      warnings.push({
        code: 'world-preflight-summary-probe-failed',
        message: `前序章节世界摘要探针降级跳过：${err instanceof Error ? err.message : String(err)}`,
        source: 'degraded-query',
      });
    }
  }

  let backfilled = false;
  if (worldStateEnabled && staleOrMissingEpisodes.length > 0) {
    if (input.writablePreflight && input.runBackfill) {
      try {
        const bf = await input.runBackfill(input.sessionId, { abort: input.abort });
        if (bf.ok && !bf.degraded) {
          backfilled = true;
        } else {
          warnings.push({
            code: 'world-preflight-backfill-incomplete',
            message: `写前世界切片增量同步未完全完成（${bf.reason ?? 'degraded'}），保留现有 amendment 并带警告继续`,
            source: 'generation-stale',
          });
        }
      } catch (err) {
        input.abort.throwIfAborted();
        warnings.push({
          code: 'world-preflight-backfill-failed',
          message: `写前增量同步异常（${err instanceof Error ? err.message : String(err)}），已降级继续`,
          source: 'generation-stale',
        });
      }
    } else {
      for (const item of staleOrMissingEpisodes.slice(0, 6)) {
        warnings.push({
          episodeId: item.episodeId,
          code:
            item.reason === 'generation-stale'
              ? 'world-slice-generation-stale'
              : 'world-slice-missing',
          message:
            item.reason === 'generation-stale'
              ? `前序分集 ${item.episodeId} 的世界状态切片已陈旧（只读/回放模式未改写世界库）`
              : `前序分集 ${item.episodeId} 缺少世界状态切片（只读/回放模式未触发补提取）`,
          source: input.writablePreflight
            ? item.reason === 'generation-stale'
              ? 'generation-stale'
              : 'world-slice'
            : 'readonly-replay',
        });
      }
    }
  }

  input.onWorldStateKnown?.(worldStateEnabled);
  return { warnings, staleFields, backfilled };
}

// ── Wave 7 M7 & M9：写前总阀门（PreWriteReadinessValve）双轨补救路由与非阻塞里程碑存档点钩子 ──

export interface PreWriteAutoRemediationStep {
  checkId: string;
  domain: string;
  summaryZh: string;
  suggestedTools: string[];
  actionInstruction: string;
}

export interface PreWriteAskAuthorOption {
  id: string;
  label: string;
  description: string;
}

export interface PreWriteAskAuthorQuestion {
  checkId: string;
  question: string;
  context: string;
  options: PreWriteAskAuthorOption[];
}

export interface PreWriteValveRemediationPlan {
  autoRemediationSteps: PreWriteAutoRemediationStep[];
  askAuthorQuestions: PreWriteAskAuthorQuestion[];
}

function buildActionInstructionForAutoCheck(check: PreWriteFailedCheck): string {
  switch (check.checkId) {
    case 'foundation.writing_rules_initialized':
      return '调用 configure_writing_style_and_rules 按本书题材与发行尺度初始化默认写作规则，完成后自动重调开写。';
    case 'plot.episode_scenes':
      return '根据当前集实质节拍调用 scene_graph_update 拆排本章场节点（add_scene 须传 id 与 episodeId 绑定本集 ID，并附 title、summary、storyTime、role 与出场 assetRefs；若同时 add_line 须同时传 id 与 name），完成后自动重调 write_chapter。';
    case 'plot.chapter_brief_goal':
      return '根据当前集 core_event / summary / purpose 拟定清晰的 chapterBrief.goal（本章核心目标与落点），直接随 write_chapter({ episodeId, chapterBrief: { goal } }) 参数传入并重调开写（无需寻找独立 write_chapter_brief 工具）。';
    case 'plot.outline_mirror_fresh':
      return '调用 outline_update / episode_outlines_update 同步刷新大纲镜鉴状态，消除 stale 标记后重调开写。';
    case 'entity.scene_dangling_refs':
      return '核对本章场节点 assetRefs 中的悬空引用：调用 asset_cards_update 补建缺失设定卡，或用 scene_graph_update 修正错误引用 ID 后重试。';
    case 'entity.atlas_spatial_anchor':
    case 'entity.atlas_spatial_anchors':
      return '调用 atlas_operation / atlas_edit（bootstrap_workspace 或绑定当前场地点）补齐本章空间锚点后重试。';
    case 'world.system_table_schema':
      return '本书包含系统面板/数值金手指：先调用 world_table_define 定义本书专属系统表结构与初始行，再重调开写。';
    case 'world.prior_chapter_derivations':
    case 'world.prior_chapters_derived_fresh':
      return '调用 materialize_chapter_summary / write_world_events（或触发前序章节重提取）补齐前序已完稿章节的摘要与世界状态提取后重试。';
    default:
      return check.suggestedTools.length > 0
        ? `依次调用 ${check.suggestedTools.join(' / ')} 自动补齐「${check.summaryZh}」，随后重试。`
        : `由 Leader 自动补齐「${check.summaryZh}」后重试。`;
  }
}

function buildStructuredAskAuthorQuestion(check: PreWriteFailedCheck): PreWriteAskAuthorQuestion {
  const baseContext = check.authorQuestionHint ?? check.summaryZh;
  const opt = (id: string, label: string, description: string) => ({ id, label, description });
  const ask = (question: string, options: PreWriteAskAuthorOption[]) => ({
    checkId: check.checkId,
    question,
    context: baseContext,
    options,
  });
  switch (check.checkId) {
    case 'foundation.writing_style_established':
      return ask('首章开写前尚未确立本书文风，您希望如何敲定文风基调？', [
        opt(
          'recommend_style_suites',
          '结合题材与大纲推荐 2–3 套标杆流派供我拍板（推荐）',
          '从内置标杆流派中挑选最贴合本书的 2–3 套方案，确认后调用 configure_writing_style_and_rules(applyBuiltInSuiteId=...) 落盘再开写。',
        ),
        opt(
          'decon_style_exemplars',
          '上传喜欢的小说去「拆书」提取原文范段学习文风（推荐模仿特定作者）',
          '引导作者导入喜欢的参考小说，走拆书「仅提取文风范段」轻量模式提取 12–20 段标志性原文范段绑定本书深度模仿（仅学文风，与本书剧情无关）。',
        ),
        opt(
          'author_custom_style',
          '我直接口述文风偏好或提供参考样段',
          '根据作者的文风描述或风格卡提炼结果，调用 configure_writing_style_and_rules 确认落盘（将 styleConfirmed 置为 true）后开写。',
        ),
      ]);
    case 'foundation.creative_brief_core':
      return ask('正式动笔前，我们需要先敲定本书的核心立书设定，您希望采用哪种方式补齐？', [
        {
          id: 'co_create_brief',
          label: '由你引导我快速敲定核心卖点、题材与基调（推荐）',
          description:
            '通过 1–2 轮简短问答补齐核心前提、题材标签与故事基调，落盘 creative_brief 后开写。',
        },
        {
          id: 'author_dictate_brief',
          label: '我直接口述一句话梗概与核心卖点',
          description: '由作者直接给出故事前提与风格偏好，整理写入 creative_brief。',
        },
      ]);
    case 'foundation.protagonist_card':
    case 'entity.sa_character_completeness':
      return {
        checkId: check.checkId,
        question: '本章关键人物（主角或 S/A 级核心角色）立体设定尚未齐全，希望如何补建？',
        context: baseContext,
        options: [
          {
            id: 'launch_character_architect',
            label: '启用角色建筑师（character-architect）共创核心立体锚点（推荐）',
            description: '按核心欲望/恐惧、表里反差、声纹口癖与底线锚点快速立住 S/A 级角色卡。',
          },
          {
            id: 'author_custom_character',
            label: '我直接提供人物核心设定与性格要点',
            description: '根据作者口述整理并调用 asset_cards_update 落盘人物卡。',
          },
        ],
      };
    case 'plot.outline_core':
      return {
        checkId: check.checkId,
        question:
          '总纲尚未明确全书核心冲突（central_conflict）与主线目标（main_goal），请拍板方向：',
        context: baseContext,
        options: [
          {
            id: 'propose_three_conflicts',
            label: '结合现有设定给我 3 套主线冲突与终极目标方案挑选（推荐）',
            description: '生成差异化的主线矛盾与总目标供拍板，确认后更新 outline_v2。',
          },
          {
            id: 'skeleton_quick_anchor',
            label: '采用骨架大纲模式，只定核心冲突与首章破局目标快速开写',
            description: '锁定核心矛盾与主线大目标，豁免多分卷细化，直接推进当前集。',
          },
        ],
      };
    case 'plot.volume_phase_goal':
      return {
        checkId: check.checkId,
        question: '当前总纲缺少分卷阶段目标（phase.goal），您希望先细化分卷还是切换骨架模式？',
        context: baseContext,
        options: [
          {
            id: 'plan_volume_phases',
            label: '先规划当前分卷的目标、阻力与卷末高潮（推荐）',
            description: '补齐 phases[].goal 与阶段冲突，稳固长篇分卷节奏后再动笔。',
          },
          {
            id: 'switch_to_skeleton_outline',
            label: '切换为骨架大纲模式（skeleton），豁免分卷直接推进单集',
            description: '保留总纲核心冲突与单集实质节拍要求，跳过多分卷细化门禁。',
          },
        ],
      };
    case 'plot.current_episode_substantive':
      return {
        checkId: check.checkId,
        question: '当前集仅有标题或空壳占位，尚未确定实质剧情节拍，您希望本章怎么走？',
        context: baseContext,
        options: [
          {
            id: 'propose_episode_beats',
            label: '结合上下文拟定 2–3 个本章核心冲突与章末钩子方案供我选（推荐）',
            description: '围绕主线推进生成可落地的 core_event、爽点/转折与 hook，选定后更新集纲。',
          },
          {
            id: 'author_specify_beat',
            label: '我直接指定本章要发生的核心事件',
            description: '按作者给定事件补齐当前集纲 core_event 与场景节点后开写。',
          },
        ],
      };
    case 'decisions.open_story_decisions':
      return {
        checkId: check.checkId,
        question: '存在影响本章走向的未决创作分歧（open story_decisions），请先拍板定案：',
        context: baseContext,
        options: [
          {
            id: 'review_and_decide_now',
            label: '逐条展示未决分歧选项，我现在拍板定案（推荐）',
            description: '调用 story_decisions_update 将已确认方向转为 decided 后进入写作。',
          },
          {
            id: 'drop_obsolete_decisions',
            label: '这些旧分歧已过时，标记放弃（dropped）后按现行大纲开写',
            description: '清理不再适用的阻塞分歧并记录原因。',
          },
        ],
      };
    case 'decisions.pending_workbench_drafts':
      return {
        checkId: check.checkId,
        question: '工作台尚有针对本集的待确认方案草稿，动笔前请确认如何处置：',
        context: baseContext,
        options: [
          {
            id: 'apply_pending_draft',
            label: '采纳并应用该工作台方案草稿后再写本章（推荐）',
            description: '将待确认草案正式合入项目设定/大纲，确保正文与最新方案一致。',
          },
          {
            id: 'discard_pending_draft',
            label: '忽略/废弃该草稿，直接按当前已生效设定与大纲开写',
            description: '将挂起草稿标记为 abandoned，解除写前阻塞。',
          },
        ],
      };
    default:
      return {
        checkId: check.checkId,
        question: `动笔前需请您确认：${check.summaryZh}`,
        context: baseContext,
        options: [
          {
            id: 'guided_resolution',
            label: '给我 2–3 个具体候选方案，我选定后补齐开写（推荐）',
            description: '由 Leader 整理针对性选项并通过 ask_author 确认落地。',
          },
          {
            id: 'manual_input',
            label: '我直接口述决定',
            description: '按作者直接指示更新对应设定或大纲字段。',
          },
        ],
      };
  }
}

function normalizeValveSuggestedTools(tools: readonly string[]): string[] {
  const out: string[] = [];
  for (const tool of tools) {
    // Rewrite non-existent/legacy tool names to real registered MCP tools so the valve never deadlocks.
    const mapped =
      tool === 'write_chapter_brief'
        ? 'write_chapter'
        : tool === 'backfill_world_state'
          ? 'write_world_events'
          : tool;
    if (!out.includes(mapped)) out.push(mapped);
  }
  return out;
}

export function buildPreWriteValveRemediationPlan(
  valve: PreWriteValveResult,
): PreWriteValveRemediationPlan {
  const autoRemediationSteps: PreWriteAutoRemediationStep[] = valve.autoRemediableChecks.map(
    (check) => ({
      checkId: check.checkId,
      domain: check.domain,
      summaryZh: check.summaryZh,
      suggestedTools: normalizeValveSuggestedTools(check.suggestedTools),
      actionInstruction: buildActionInstructionForAutoCheck(check),
    }),
  );
  const askAuthorQuestions: PreWriteAskAuthorQuestion[] = valve.authorInputChecks.map((check) =>
    buildStructuredAskAuthorQuestion(check),
  );
  return { autoRemediationSteps, askAuthorQuestions };
}

export function formatPreWriteValveFailureOutput(
  headerPrefix: string,
  valve: PreWriteValveResult,
  plan: PreWriteValveRemediationPlan,
): string {
  const lines: string[] = [`${headerPrefix}——${valve.summaryZh}（路由动作：${valve.nextAction}）`];

  if (plan.autoRemediationSteps.length > 0) {
    lines.push('');
    lines.push(
      `【A 轨：Leader 可自动补齐项（auto_remediable_by_leader，共 ${plan.autoRemediationSteps.length} 项——请直接调用工具补齐，无需打扰作者）】`,
    );
    plan.autoRemediationSteps.forEach((step, idx) => {
      const toolsNote =
        step.suggestedTools.length > 0 ? ` [建议工具: ${step.suggestedTools.join(', ')}]` : '';
      lines.push(`  ${idx + 1}. (${step.checkId}) ${step.summaryZh}${toolsNote}`);
      lines.push(`     → 执行动作：${step.actionInstruction}`);
    });
  }

  if (plan.askAuthorQuestions.length > 0) {
    lines.push('');
    lines.push(
      `【B 轨：需作者拍板决策项（requires_author_input，共 ${plan.askAuthorQuestions.length} 项——请调用 ask_author 提供以下结构化选项，严禁擅自脑补代填）】`,
    );
    plan.askAuthorQuestions.forEach((q, idx) => {
      lines.push(`  ${idx + 1}. (${q.checkId}) 问题：${q.question}`);
      lines.push(`     背景：${q.context}`);
      for (const opt of q.options) {
        lines.push(`     - [${opt.id}] ${opt.label}：${opt.description}`);
      }
    });
  }

  return lines.join('\n');
}

export type TextModelReadinessProbe = (
  projectPath: string,
) => { configured: boolean; reason?: string } | null | undefined;
let _textModelReadinessProbe: TextModelReadinessProbe | undefined;
export function setTextModelReadinessProbe(fn: TextModelReadinessProbe | undefined): void {
  _textModelReadinessProbe = fn;
}
function resolveSessionChapterAllowAdult(
  arts: Record<string, unknown>,
  projectPath: string,
  episodeId?: string,
  chapterId?: string,
  extra?: { creativeBrief?: unknown; novelChapters?: unknown },
): boolean {
  const b = arts['chapter_brief_input'];
  const merged = chapterId
    ? {
        ...(b && typeof b === 'object' ? (b as Record<string, unknown>) : { episodeId }),
        chapterId,
      }
    : b;
  return resolveChapterAllowAdult(
    {
      ...arts,
      ...(merged ? { chapter_brief_input: merged } : {}),
      ...(extra?.creativeBrief ? { creative_brief: extra.creativeBrief } : {}),
      ...(extra?.novelChapters ? { novel_chapters: extra.novelChapters } : {}),
    },
    episodeId,
    projectPath,
  );
}
const SYNTHETIC_USER_MSG_KINDS = new Set(
  'chain_completed_event,session_state_note,bg_completed_event,methodology_nudge'.split(','),
);
function countRealAuthorUserTurns(sessionId: string): number {
  const msgs = getSession(sessionId)?.messages;
  return Array.isArray(msgs)
    ? msgs.filter((m) => m.role === 'user' && (!m.kind || !SYNTHETIC_USER_MSG_KINDS.has(m.kind)))
        .length
    : 0;
}
/** 判断当前调用是否启用完整五域写前总阀门拦截（`enforceReadinessValve === false` 或 `skipReadinessValve === true` 除外）。 */
export function shouldEnforceExtendedPreWriteValve(
  rawProjectDoc: Record<string, unknown> | null | undefined,
  params?: {
    enforceReadinessValve?: boolean;
    skipReadinessValve?: boolean;
    outlineDepth?: OutlineDepthAxis;
    usesSystemPanel?: boolean;
  },
  projectPath?: string,
): boolean {
  if (params?.enforceReadinessValve === false) return false;
  if (params?.skipReadinessValve === true) return false;
  if (params?.enforceReadinessValve === true) return true;
  if (params?.outlineDepth !== undefined || params?.usesSystemPanel !== undefined) return true;
  if (!rawProjectDoc) return false;
  const prefs = rawProjectDoc.creative_preferences as Record<string, unknown> | undefined;
  const brief = rawProjectDoc.creative_brief as Record<string, unknown> | undefined;
  if (
    rawProjectDoc.storyboard !== undefined ||
    rawProjectDoc.outline_depth !== undefined ||
    prefs?.outline_depth !== undefined ||
    brief?.outline_depth !== undefined
  )
    return true;
  const outlineV2 = rawProjectDoc.outline_v2 as Record<string, unknown> | undefined;
  if (
    outlineV2 &&
    ('main_goal' in outlineV2 ||
      (Array.isArray(outlineV2.phases) && outlineV2.phases.length > 0) ||
      (typeof outlineV2.central_conflict === 'string' && outlineV2.central_conflict.trim() === ''))
  )
    return true;
  if (
    Array.isArray(rawProjectDoc.asset_cards) &&
    rawProjectDoc.asset_cards.some(
      (c) =>
        Boolean(c && typeof c === 'object') &&
        (Boolean((c as Record<string, unknown>).characterTier) ||
          (c as Record<string, unknown>).type === 'golden_finger'),
    )
  )
    return true;
  const novel = rawProjectDoc.novel as Record<string, unknown> | undefined;
  if (
    (Array.isArray(novel?.story_decisions) &&
      novel.story_decisions.some(
        (d) =>
          Boolean(d && typeof d === 'object') && (d as Record<string, unknown>).status === 'open',
      )) ||
    (Array.isArray(rawProjectDoc.workbench_drafts) && rawProjectDoc.workbench_drafts.length > 0)
  )
    return true;
  return Boolean(
    projectPath?.trim() &&
      (existsSync(path.join(projectPath, 'settings', 'writing-rules.json')) ||
        existsSync(path.join(projectPath, 'settings', 'style-exemplars.json')) ||
        existsSync(path.join(projectPath, 'maps', 'atlas.json'))),
  );
}
const PREWRITE_PLACEHOLDER_TEXT_RE =
  /^(?:待定|待补|待填|暂无|略|无|tbd|todo|placeholder|\?+|_+|\.+|-+)$/i;
function pickSubstantiveEpisodeText(...candidates: unknown[]): string | undefined {
  for (const value of candidates) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed.length > 0 && !PREWRITE_PLACEHOLDER_TEXT_RE.test(trimmed)) return trimmed;
  }
  return undefined;
}

/**
 * 1A 缺分场诚实门禁下的显式骨架降级构造（仅当调用方显式传 outlineDepth='skeleton' 或 skipReadinessValve=true 时启用，
 * 默认路径严禁静默合成伪场绕过 PreWriteReadinessValve）。
 */
function buildSkeletonDegradedSceneGraph(
  baseSceneGraph: SceneGraph | undefined,
  episode: EpisodeOutline,
  derivedGoal: string,
  assetCards: readonly { id: string; type?: string }[] | undefined,
): SceneGraph {
  const existingLines = baseSceneGraph?.lines ?? [];
  const fallbackLineId = existingLines[0]?.id ?? 'line-main';
  const lines =
    existingLines.length > 0
      ? existingLines
      : [
          {
            id: fallbackLineId,
            name: '主线',
            topology_role: 'converging' as const,
            displacement: 'none' as const,
            visibility: { status: 'open' as const },
          },
        ];
  const epIndex = Number.isFinite(episode.index) ? Math.max(0, Math.floor(episode.index)) : 0;
  const assetRefs: string[] = [];
  const pushRef = (id: unknown) => {
    if (typeof id !== 'string') return;
    const trimmed = id.trim();
    if (trimmed && !assetRefs.includes(trimmed)) assetRefs.push(trimmed);
  };
  for (const prog of episode.character_progressions ?? []) {
    pushRef(prog.characterId);
  }
  for (const card of assetCards ?? []) {
    if (card.type === 'character' && assetRefs.length < 4) {
      pushRef(card.id);
    }
  }
  const degradedNode = {
    id: `skeleton-degraded-scene-${episode.id}`,
    episodeId: episode.id,
    title: pickSubstantiveEpisodeText(episode.title) ?? `第 ${epIndex + 1} 集（无分场降级）`,
    summary: derivedGoal,
    storyTime: epIndex,
    presentationOrder: { chapter: epIndex, pos: 0 },
    role: 'core-anchor' as const,
    lineTags: [fallbackLineId],
    ...(assetRefs.length > 0 ? { assetRefs } : {}),
  };
  return {
    nodes: [...(baseSceneGraph?.nodes ?? []), degradedNode],
    edges: [...(baseSceneGraph?.edges ?? [])],
    lines,
    art_overrides: [...(baseSceneGraph?.art_overrides ?? [])],
    version: baseSceneGraph?.version ?? 1,
    updatedBy: baseSceneGraph?.updatedBy ?? 'agent',
    ...(baseSceneGraph?.narrativeTime ? { narrativeTime: baseSceneGraph.narrativeTime } : {}),
  };
}

export async function collectAgentPreWriteValveInput(params: {
  projectPath: string;
  targetEpisodeId: string;
  rawProjectDoc?: Record<string, unknown> | null;
  chapterBrief?: ChapterBrief;
  sceneGraphOverride?: SceneGraph;
  allowEpisodeOutlineGracefulDerivation?: boolean;
  outlineDepth?: OutlineDepthAxis;
  skipReadinessValve?: boolean;
  usesSystemPanel?: boolean;
  protagonistCardId?: string;
  povCharacterIds?: readonly string[];
  explicitSkippedChapters?: readonly number[];
  settingsPresent?: boolean;
  hasConfiguredTextModel?: boolean;
  configuredTextModelReason?: string;
  ctx: Pick<
    ToolContext,
    'sessionId' | 'projectPath' | 'abort' | 'readContext' | 'nativeTurnReference'
  >;
}): Promise<PreWriteValveInput> {
  const { projectPath, targetEpisodeId, rawProjectDoc, ctx } = params;
  const doc = rawProjectDoc ?? {};
  const writingRulesInitialized = existsSync(
    path.join(projectPath, 'settings', 'writing-rules.json'),
  );
  const writingRules = loadProjectWritingRulesSync(projectPath) ?? undefined;
  const styleMdText = readProjectStyleMarkdownSync(projectPath);
  const filteredExemplarLib = filterStyleExemplarLibraryForRatingTrack(
    loadProjectStyleExemplarLibrarySync(projectPath),
    resolveProjectAllowAdult(doc, { projectPath }),
  ).library;
  const hasActiveStyleExemplars = isStyleExemplarLibraryActive(filteredExemplarLib);
  const writingStyleEstablished = isWritingStyleEstablished(
    writingRules,
    styleMdText,
    hasActiveStyleExemplars,
  );
  const probedTextModel =
    params.hasConfiguredTextModel === undefined && _textModelReadinessProbe
      ? _textModelReadinessProbe(projectPath)
      : undefined;
  const hasConfiguredTextModel = params.hasConfiguredTextModel ?? probedTextModel?.configured;
  const configuredTextModelReason = params.configuredTextModelReason ?? probedTextModel?.reason;
  const rawCreativeBrief = doc.creative_brief as PreWriteValveInput['creativeBrief'] | undefined;
  const metaObj = (doc.meta && typeof doc.meta === 'object' ? doc.meta : undefined) as
    | { genre?: unknown; logline?: unknown; synopsis?: unknown; type?: unknown }
    | undefined;
  const creativePrefs = doc.creative_preferences as
    | { outline_depth?: OutlineDepthAxis }
    | undefined;
  const resolvedOutlineDepth = (params.outlineDepth ??
    doc.outline_depth ??
    creativePrefs?.outline_depth ??
    (rawCreativeBrief as Record<string, unknown> | undefined)?.outline_depth) as
    | OutlineDepthAxis
    | undefined;

  const worldSetting = doc.world_setting as PreWriteValveInput['worldSetting'] | undefined;
  const rawEpisodesForBrief = Array.isArray(doc.episode_outlines)
    ? (doc.episode_outlines as EpisodeOutline[])
    : [];
  const targetEpisodeForBrief = rawEpisodesForBrief.find((e) => e.id === targetEpisodeId);
  const derivedEpisodeGoal = targetEpisodeForBrief
    ? pickSubstantiveEpisodeText(
        targetEpisodeForBrief.core_event,
        targetEpisodeForBrief.purpose,
        targetEpisodeForBrief.summary,
      )
    : undefined;
  let creativeBrief = rawCreativeBrief;
  if (rawCreativeBrief || metaObj?.logline || metaObj?.synopsis || metaObj?.genre) {
    const nonEmpty = (arr: unknown): string[] =>
      Array.isArray(arr)
        ? arr.filter((t): t is string => typeof t === 'string' && Boolean(t.trim()))
        : [];
    const existingGenre = pickSubstantiveEpisodeText(rawCreativeBrief?.genre);
    const existingTags = nonEmpty(rawCreativeBrief?.genre_tags);
    const fallbackPlotModes = nonEmpty(
      (rawCreativeBrief as Record<string, unknown> | undefined)?.primary_plot_modes,
    );
    const fallbackPremise = pickSubstantiveEpisodeText(
      rawCreativeBrief?.rawRequirement,
      worldSetting?.premise,
      metaObj?.logline,
      metaObj?.synopsis,
    );
    const canGracefullyDeriveGenre =
      params.allowEpisodeOutlineGracefulDerivation === true &&
      Boolean(derivedEpisodeGoal && fallbackPremise);
    const derivedGenre =
      existingGenre ??
      pickSubstantiveEpisodeText(metaObj?.genre) ??
      (existingTags.length === 0 && fallbackPlotModes.length === 0 && canGracefullyDeriveGenre
        ? (pickSubstantiveEpisodeText(rawCreativeBrief?.tone, rawCreativeBrief?.theme) ??
          (metaObj?.type === 'script' ? '剧本' : '小说'))
        : undefined);
    const derivedTags = existingTags.length
      ? existingTags
      : fallbackPlotModes.length
        ? fallbackPlotModes
        : undefined;
    if (
      rawCreativeBrief ||
      derivedGenre ||
      derivedTags ||
      (canGracefullyDeriveGenre && fallbackPremise)
    ) {
      creativeBrief = {
        ...(rawCreativeBrief ?? {}),
        ...(!pickSubstantiveEpisodeText(rawCreativeBrief?.rawRequirement) && fallbackPremise
          ? { rawRequirement: fallbackPremise }
          : {}),
        ...(!existingGenre && derivedGenre ? { genre: derivedGenre } : {}),
        ...(existingTags.length === 0 && derivedTags ? { genre_tags: derivedTags } : {}),
      };
    }
  }
  const effectiveChapterBrief: ChapterBrief | undefined =
    params.chapterBrief && pickSubstantiveEpisodeText(params.chapterBrief.goal)
      ? params.chapterBrief
      : params.allowEpisodeOutlineGracefulDerivation === true && derivedEpisodeGoal
        ? { ...(params.chapterBrief ?? {}), goal: derivedEpisodeGoal }
        : params.chapterBrief;
  const atlasPath = path.join(projectPath, 'maps', 'atlas.json');
  const atlasFilePresent = existsSync(atlasPath);
  let atlasWorkspace: PreWriteValveInput['atlasWorkspace'];
  if (atlasFilePresent) {
    try {
      const metaId = (doc.meta as { id?: string } | undefined)?.id ?? 'project';
      const parsedAtlas = readAtlasDocument(readFileSync(atlasPath, 'utf-8'), metaId);
      if (parsedAtlas.status === 'ok') {
        atlasWorkspace = parsedAtlas.workspace;
      }
    } catch {
      // leave undefined so valve detects corrupt/unreadable atlas
    }
  }
  const atlasEnabled =
    atlasFilePresent ||
    (worldSetting as Record<string, unknown> | undefined)?.atlas_enabled === true;

  let customSystemTables: PreWriteCustomTableStatus[] | undefined;
  const worldTablesTool = registry.get('query_world_tables');
  if (worldTablesTool) {
    try {
      const tblRes = await executeChainToolCall({
        tool: worldTablesTool,
        toolId: 'query_world_tables',
        params: { renderMode: 'compact', includeRadar: false },
        ctx: {
          sessionId: ctx.sessionId,
          projectPath,
          abort: ctx.abort,
          ...(ctx.readContext ? { readContext: ctx.readContext } : {}),
          ...(ctx.nativeTurnReference ? { nativeTurnReference: ctx.nativeTurnReference } : {}),
        },
      });
      if (tblRes.metadata?.ok === true && Array.isArray(tblRes.metadata.tables)) {
        customSystemTables = (tblRes.metadata.tables as Array<Record<string, unknown>>)
          .filter((t) => Boolean(t && typeof t === 'object' && t.def && typeof t.def === 'object'))
          .map((t) => ({
            def: t.def as PreWriteCustomTableStatus['def'],
            rowCount: Array.isArray(t.rows) ? t.rows.length : 0,
          }));
      }
    } catch {
      // graceful skip when tool unavailable in unit test context
    }
  }

  const novelObj = (doc.novel && typeof doc.novel === 'object' ? doc.novel : undefined) as
    | { chapters?: Array<Record<string, unknown>>; story_decisions?: unknown[] }
    | undefined;
  const rawChapters = Array.isArray(novelObj?.chapters) ? novelObj!.chapters : [];
  const rawEpisodes = Array.isArray(doc.episode_outlines)
    ? (doc.episode_outlines as EpisodeOutline[])
    : [];

  const summaryByEpisode = new Map<string, Record<string, unknown>>();
  const staleSummaryEpisodeIds: string[] = [];
  let summaryCheckState: 'skipped' | 'succeeded' | 'failed' = 'skipped';
  const summaryTool = registry.get('query_chapter_summary');
  const queryEpisodeIds = rawEpisodes
    .slice(0, 50)
    .map((e) => e.id)
    .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
  if (
    summaryTool &&
    rawChapters.length > 0 &&
    queryEpisodeIds.length > 0 &&
    ctx.readContext?.t.kind !== 'unknown'
  ) {
    try {
      const sumRes = await executeChainToolCall({
        tool: summaryTool,
        toolId: 'query_chapter_summary',
        params: { episodeIds: queryEpisodeIds },
        ctx: {
          sessionId: ctx.sessionId,
          projectPath,
          abort: ctx.abort,
          ...(ctx.readContext ? { readContext: ctx.readContext } : {}),
          ...(ctx.nativeTurnReference ? { nativeTurnReference: ctx.nativeTurnReference } : {}),
        },
      });
      if (sumRes.metadata?.ok === true && Array.isArray(sumRes.metadata.summaries)) {
        summaryCheckState = 'succeeded';
        for (const row of sumRes.metadata.summaries as Array<Record<string, unknown>>) {
          if (!row || typeof row.episodeId !== 'string') continue;
          summaryByEpisode.set(row.episodeId, row);
          const isStale =
            row.generationStale === true ||
            (typeof (row.summary as { degradedNote?: unknown } | undefined)?.degradedNote ===
              'string' &&
              (row.summary as { degradedNote: string }).degradedNote.includes('stale'));
          if (isStale) staleSummaryEpisodeIds.push(row.episodeId);
        }
      } else {
        const meta = sumRes.metadata as
          | { reason?: unknown; readContextStatus?: unknown; error?: unknown }
          | undefined;
        const isUninitBridge =
          typeof sumRes.output === 'string' &&
          sumRes.output.startsWith('Error:') &&
          sumRes.output.includes('executeTool not initialized');
        if (
          meta?.readContextStatus === 'unavailable' ||
          meta?.reason === 'project_not_registered' ||
          isUninitBridge
        ) {
          summaryCheckState = 'skipped';
        } else {
          summaryCheckState = 'failed';
          logger.warn(
            {
              projectPath,
              targetEpisodeId,
              reason: typeof meta?.reason === 'string' ? meta.reason : 'unknown',
              error: typeof meta?.error === 'string' ? meta.error : undefined,
            },
            'write_chapter: pre-write valve query_chapter_summary failed; failing closed on prior derived freshness',
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('executeTool not initialized')) {
        summaryCheckState = 'skipped';
      } else {
        summaryCheckState = 'failed';
        logger.warn(
          { projectPath, targetEpisodeId, err: msg },
          'write_chapter: pre-write valve query_chapter_summary threw; failing closed on prior derived freshness',
        );
      }
    }
  }

  const priorDraftedChapters: PriorDraftedChapterStatus[] = [];
  for (let i = 0; i < rawChapters.length; i += 1) {
    const ch = rawChapters[i]!;
    const chId = typeof ch.id === 'string' ? ch.id : '';
    const chapterNumber = typeof ch.sort_order === 'number' ? ch.sort_order + 1 : i + 1;
    const epId = chId
      ? resolveEpisodeIdForChapter(rawEpisodes as never, rawChapters as never, chId)
      : undefined;
    const sections = Array.isArray(ch.sections)
      ? (ch.sections as Array<{ content_file?: unknown }>)
      : [];
    const hasProse = sections.some((sec) => {
      if (typeof sec?.content_file !== 'string' || !sec.content_file.trim()) return false;
      const abs = path.resolve(projectPath, sec.content_file);
      if (!existsSync(abs)) return false;
      try {
        return readFileSync(abs, 'utf-8').trim().length > 0;
      } catch {
        return false;
      }
    });
    const summaryRow = epId ? summaryByEpisode.get(epId) : undefined;
    const isStale = epId ? staleSummaryEpisodeIds.includes(epId) : false;
    const allowUnextractedPrior =
      params.allowEpisodeOutlineGracefulDerivation === true &&
      !isStale &&
      summaryCheckState !== 'failed';
    const derivedFresh =
      summaryCheckState === 'failed'
        ? false
        : summaryCheckState === 'skipped'
          ? true
          : allowUnextractedPrior
            ? true
            : Boolean(summaryRow) && !isStale;
    priorDraftedChapters.push({
      chapterNumber,
      ...(epId ? { episodeId: epId } : {}),
      hasProse,
      hasFreshSummary: derivedFresh,
      hasFreshWorldExtraction: derivedFresh,
    });
  }

  const fieldMeta = (
    doc.field_metadata && typeof doc.field_metadata === 'object' ? doc.field_metadata : undefined
  ) as Record<string, { stale?: boolean } | undefined> | undefined;
  const outlineMirrorStale = Boolean(fieldMeta?.outline_v2?.stale || fieldMeta?.outline?.stale);
  const workbenchDrafts = Array.isArray(doc.workbench_drafts)
    ? (doc.workbench_drafts as PreWriteWorkbenchDraftRef[])
    : undefined;

  const sceneGraph = (params.sceneGraphOverride ?? doc.scene_graph) as SceneGraph | undefined;
  const out: PreWriteValveInput = {
    targetEpisodeId,
    writingRulesInitialized,
    writingStyleEstablished,
    hasActiveStyleExemplars,
    hasExistingChapters: priorDraftedChapters.some((c) => c.hasProse),
    outlineMirrorStale,
  };
  if (resolvedOutlineDepth) out.outlineDepth = resolvedOutlineDepth;
  if (params.skipReadinessValve !== undefined) out.skipReadinessValve = params.skipReadinessValve;
  if (creativeBrief) out.creativeBrief = creativeBrief;
  if (worldSetting) out.worldSetting = worldSetting;
  if (doc.outline_v2) out.outlineV2 = doc.outline_v2 as PreWriteValveInput['outlineV2'];
  if (rawEpisodes.length > 0) out.episodeOutlines = rawEpisodes;
  if (sceneGraph) out.sceneGraph = sceneGraph;
  if (Array.isArray(doc.asset_cards))
    out.assetCards = doc.asset_cards as PreWriteValveInput['assetCards'];
  if (effectiveChapterBrief) out.chapterBrief = effectiveChapterBrief;
  if (params.protagonistCardId) out.protagonistCardId = params.protagonistCardId;
  if (params.povCharacterIds) out.povCharacterIds = params.povCharacterIds;
  if (writingRules) out.writingRules = writingRules;
  if (hasConfiguredTextModel !== undefined) out.hasConfiguredTextModel = hasConfiguredTextModel;
  if (configuredTextModelReason) out.configuredTextModelReason = configuredTextModelReason;
  if (atlasEnabled) out.atlasEnabled = true;
  if (atlasWorkspace) out.atlasWorkspace = atlasWorkspace;
  if (params.usesSystemPanel !== undefined) out.usesSystemPanel = params.usesSystemPanel;
  if (customSystemTables) out.customSystemTables = customSystemTables;
  if (params.explicitSkippedChapters) out.explicitSkippedChapters = params.explicitSkippedChapters;
  if (priorDraftedChapters.length > 0) out.priorDraftedChapters = priorDraftedChapters;
  if (staleSummaryEpisodeIds.length > 0) out.staleSummaryEpisodeIds = staleSummaryEpisodeIds;
  if (Array.isArray(novelObj?.story_decisions))
    out.storyDecisions = novelObj!.story_decisions as PreWriteValveInput['storyDecisions'];
  if (workbenchDrafts) out.workbenchDrafts = workbenchDrafts;
  if (params.settingsPresent !== undefined) out.settingsPresent = params.settingsPresent;
  return out;
}

/**
 * Wave 7 M9：章节定稿或批量节点收尾时的非阻塞最佳努力里程碑存档点钩子。
 * 优先调用宿主注入的 `skillExecutor.createMilestoneCheckpoint` 回调，否则回退已注册的 `git_create_checkpoint` 工具；
 * 任何缺失、非 Git 仓库或异常均静默吸收并记 debug/warn，绝不阻塞正文落盘主流程，也绝不触碰 `git_commit`。
 */
export async function triggerMilestoneCheckpointBestEffort(
  ctx: Pick<ToolContext, 'sessionId' | 'projectPath' | 'abort' | 'skillExecutor'>,
  input: {
    category: 'chapter-settle' | 'batch' | 'milestone';
    label: string;
    message?: string;
    tag?: string;
    episodeId?: string;
    chapterId?: string;
  },
): Promise<void> {
  try {
    const callback = (
      ctx.skillExecutor as
        | {
            createMilestoneCheckpoint?: (payload: {
              projectPath: string;
              category: string;
              label: string;
              message?: string;
              tag?: string;
              episodeId?: string;
              chapterId?: string;
            }) => Promise<unknown>;
          }
        | undefined
    )?.createMilestoneCheckpoint;
    if (typeof callback === 'function') {
      await callback({ projectPath: ctx.projectPath, ...input });
      return;
    }
    const checkpointTool = registry.get('git_create_checkpoint');
    if (!checkpointTool) return;
    await checkpointTool.execute(
      {
        category: input.category,
        label: input.label,
        ...(input.message ? { message: input.message } : {}),
        ...(input.tag ? { tag: input.tag } : {}),
        ...(input.episodeId ? { episodeId: input.episodeId } : {}),
        ...(input.chapterId ? { chapterId: input.chapterId } : {}),
        allowEmpty: false,
      },
      { sessionId: ctx.sessionId, projectPath: ctx.projectPath, abort: ctx.abort },
    );
  } catch (err) {
    logger.warn(
      {
        category: input.category,
        chapterId: input.chapterId,
        episodeId: input.episodeId,
        err: err instanceof Error ? err.message : String(err),
      },
      'triggerMilestoneCheckpointBestEffort: skipped non-blocking milestone checkpoint',
    );
  }
}

export interface PreparedChapterChainBase {
  project: LoadedChainProjectInput;
  initialArtifacts: Record<string, unknown>;
  mountedEpisodeIds: string[];
  baseSceneGraph: SceneGraph | undefined;
  sceneGraph: SceneGraph | undefined;
  effectiveLeaderBrief: ChapterBrief;
  gateEpisode: EpisodeOutline | undefined;
  derivedEpisodeGoal: string | undefined;
  allowGoalGracefulDerivation: boolean;
  degradedWithoutSceneGraph: boolean;
  degradationNotice?: string;
  settingsPresent: boolean;
  scopedArcRegistry: ArcRegistry | undefined;
  preLandingChapterId: string | undefined;
}

export interface PrepareChapterChainSessionInput {
  projectPath: string;
  sessionId: string;
  episodeId: string;
  chapterId?: string;
  episodeRefs?: readonly string[];
  chapterBrief?: ChapterBrief;
  sceneIds?: readonly string[];
  sceneSpanBindings?: readonly SceneSpanBinding[];
  spanFilter?:
    | readonly string[]
    | {
        sceneIds?: readonly string[];
        spanRoles?: readonly ('start' | 'continue' | 'close')[];
      };
  outlineDepth?: OutlineDepthAxis;
  skipReadinessValve?: boolean;
  enforceReadinessValve?: boolean;
  /** 可选：调用方已读取/冻结的 project.yaml 文档快照（如 Shell loadProject 或 manualChapter.basis.project）。 */
  frozenProject?: Readonly<Record<string, unknown>>;
  /** 可选：本轮经宿主认证的阅读上下文；缺省时按 author 全书视角装配（兼容直调 IPC 入口）。 */
  readContext?: NativeReadContext;
  /** 可选：显式会话权限模式（缺省从 session lookup 推导，回退 'suggest'）。 */
  permissionMode?: SessionPermissionMode;
  /** 是否为既有检查点续跑（为 true 时跳过 Director 与写前重要章会诊）。 */
  continuation?: boolean;
  /** 可选：已解析的目标落盘章 ID（用于双轨隔离与写前会诊模式读取）。 */
  landingTarget?: string;
  /** 可选：运行时 ToolContext 钩子（用于 Director 派发、原子编辑与重要章写前会诊）。 */
  ctx?: ToolContext;
  /** 可选：是否执行 Director 派发（默认 !continuation 且具备 ctx.skillExecutor.runAgentWithExplicitSystem 时为 true）。 */
  runDirector?: boolean;
  /** 可选：是否加载并注入 settings/style.md 的 style_context（默认 !continuation 时为 true）。 */
  includeStyleContext?: boolean;
  /** 可选：写后提取预算档（缺省由链运行时按默认 'full_5axis' 决定）。 */
  postWriteMode?: ChapterChainPostWriteMode;
  /** 可选：酒馆兼容层文风主权运行时选项（由 Shell 按项目绑定与双轨裁决注入）。 */
  tavernSovereignty?: TavernSovereigntyRuntimeOptions | null;
  /**
   * 可选：阀门与源冻结回调——在基础资产装配完成之后、Director 与写前会诊派发之前运行。
   * 返回 `{ stop: true }` 时立即停止，不派发 Director 也不构建会诊钩子，避免在阀门拦下时白烧算力。
   */
  beforeDirector?: (
    base: PreparedChapterChainBase,
  ) => Promise<{ stop?: boolean; continuation?: boolean; landingTarget?: string } | void>;
}

export interface PrepareChapterChainSessionResult extends PreparedChapterChainBase {
  stoppedByBeforeDirector?: true;
  directorPermissionMode: SessionPermissionMode;
  directorAutoApplyFlag: boolean;
  directorResult: Awaited<ReturnType<typeof dispatchDirectorAndAuthorInfoRelease>>;
  pendingSceneGraphPatch: unknown;
  pendingPromisePatch: unknown;
  chapterImportance?: ReturnType<typeof assessChapterImportance>;
  beforeDagStart?: (args: { artifacts: Record<string, unknown> }) => Promise<void>;
  styleSource?: import('@closure/shared-contracts').PiNativeChapterSourceBasis['style'];
}

/**
 * 写章链单源写前装配函数（WS-2）：供 Leader `write_chapter` 与 Shell `closureChainIpc.ts` 共享，
 * 统一装配 `relationship_graph`（含 `character_graph_edges`）、`growth_curve`、`asset_cards`、
 * `outline_phases`/`outline_v2`、静态全书锚点、`style_context`、Director 前向指令与重要章写前会诊，
 * 并严格落实 1A 缺分场诚实门禁（默认禁造伪场，仅显式 `outlineDepth==='skeleton'` 或 `skipReadinessValve===true` 降级并明标告警）。
 */
export async function prepareChapterChainSession(
  input: PrepareChapterChainSessionInput,
): Promise<PrepareChapterChainSessionResult | null> {
  const project = await loadChainProjectInput(input.projectPath, input.frozenProject);
  if (!project) return null;

  const readContextQualified = input.readContext;
  const chapterSettingPov: NarrativePov =
    readContextQualified?.pov.kind === 'character'
      ? 'character'
      : readContextQualified?.pov.kind === 'reader'
        ? 'reader'
        : 'author';
  const povActiveCardIds: string[] = [];
  if (readContextQualified?.pov.kind === 'character') {
    if (readContextQualified.pov.cardId) povActiveCardIds.push(readContextQualified.pov.cardId);
    if (readContextQualified.pov.subjectId)
      povActiveCardIds.push(readContextQualified.pov.subjectId);
  }

  const preLandingChapterId = resolveChapterIdForEpisode(
    project.episode_outlines,
    project.novelChapters,
    input.episodeId,
    input.chapterId,
  );
  const matchedNovelChapter = preLandingChapterId
    ? project.novelChapters?.find((ch) => ch.id === preLandingChapterId)
    : undefined;
  const explicitEpRefs = Array.isArray(input.episodeRefs)
    ? input.episodeRefs.map((id) => id.trim()).filter((id) => id.length > 0)
    : [];
  const chapterEpRefs = Array.isArray(matchedNovelChapter?.episodeRefs)
    ? matchedNovelChapter.episodeRefs.filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      )
    : [];
  const mountedEpisodeIds = Array.from(
    new Set([input.episodeId, ...explicitEpRefs, ...chapterEpRefs]),
  );
  const resolvedSceneSpanBindings =
    Array.isArray(input.sceneSpanBindings) && input.sceneSpanBindings.length > 0
      ? [...input.sceneSpanBindings]
      : Array.isArray(matchedNovelChapter?.sceneSpanBindings) &&
          matchedNovelChapter.sceneSpanBindings.length > 0
        ? matchedNovelChapter.sceneSpanBindings
        : undefined;
  const explicitSceneIds = Array.isArray(input.sceneIds)
    ? input.sceneIds.map((id) => id.trim()).filter((id) => id.length > 0)
    : [];
  const spanFilterObj =
    input.spanFilter && !Array.isArray(input.spanFilter)
      ? (input.spanFilter as {
          sceneIds?: readonly string[];
          spanRoles?: readonly ('start' | 'continue' | 'close')[];
        })
      : undefined;
  const spanFilterSceneIds = Array.isArray(input.spanFilter)
    ? input.spanFilter.map((id) => id.trim()).filter((id) => id.length > 0)
    : Array.isArray(spanFilterObj?.sceneIds)
      ? spanFilterObj.sceneIds.map((id) => id.trim()).filter((id) => id.length > 0)
      : [];
  const spanFilterRoles = Array.isArray(spanFilterObj?.spanRoles)
    ? [...spanFilterObj.spanRoles]
    : [];
  const mergedFilterSceneIds = Array.from(new Set([...explicitSceneIds, ...spanFilterSceneIds]));
  const mountedEpisodeSet = new Set(mountedEpisodeIds);

  const projectRulesConfig = loadProjectWritingRulesSync(input.projectPath);
  const targetChapterOverrides = extractChapterRuleOverrides(
    {},
    {
      projectPath: input.projectPath,
      chapterId: preLandingChapterId ?? input.chapterId,
      episodeId: input.episodeId,
    },
  );
  const matchedChapterRec = matchedNovelChapter as Record<string, unknown> | undefined;
  const matchedChapterDistMode =
    typeof matchedChapterRec?.distributionMode === 'string'
      ? matchedChapterRec.distributionMode
      : typeof matchedChapterRec?.distribution_mode === 'string'
        ? matchedChapterRec.distribution_mode
        : undefined;
  const chapterAllowAdult = resolveEffectiveRatingTrack({
    bookDistributionProfile: projectRulesConfig?.bookDistributionProfile,
    chapterDistributionMode:
      targetChapterOverrides?.distributionPolicy?.distributionMode ?? matchedChapterDistMode,
    legacyBookAllowAdult: projectRulesConfig
      ? false
      : resolveProjectAllowAdult(input.frozenProject as Record<string, unknown> | undefined, {
          projectPath: input.projectPath,
          targetChapterId: preLandingChapterId ?? input.chapterId,
          targetEpisodeId: input.episodeId,
        }),
    inProjectContext: true,
  }).allowAdult;
  const projectCardSchema = loadProjectCardSchemaSync(input.projectPath);

  const initialArtifacts = assembleChapterChainArtifacts(
    project,
    input.episodeId,
    input.chapterBrief,
    {
      pov: chapterSettingPov,
      ...(povActiveCardIds.length > 0 ? { activeCardIds: povActiveCardIds } : {}),
      allowAdult: chapterAllowAdult,
      ...(projectCardSchema ? { cardSchema: projectCardSchema } : {}),
    },
  );

  applySessionPostWriteModeArtifact(
    initialArtifacts,
    input.postWriteMode,
    project.creativePreferences,
  );
  if (project.relationship_graph !== undefined) {
    initialArtifacts['relationship_graph'] = project.relationship_graph;
    const projectedEdges = projectCharacterGraphEdges(project.relationship_graph);
    if (projectedEdges.length > 0) {
      initialArtifacts['character_graph_edges'] = projectedEdges;
    }
  }

  const briefInputTarget =
    initialArtifacts['chapter_brief_input'] &&
    typeof initialArtifacts['chapter_brief_input'] === 'object' &&
    !Array.isArray(initialArtifacts['chapter_brief_input'])
      ? (initialArtifacts['chapter_brief_input'] as Record<string, unknown>)
      : undefined;
  if (briefInputTarget) {
    if (mountedEpisodeIds.length > 1 || explicitEpRefs.length > 0) {
      briefInputTarget.episodeIds = mountedEpisodeIds;
    }
    if (input.chapterId) {
      briefInputTarget.chapterId = input.chapterId;
    }
    if (resolvedSceneSpanBindings) {
      briefInputTarget.sceneSpanBindings = resolvedSceneSpanBindings;
    }
    if (mergedFilterSceneIds.length > 0) {
      briefInputTarget.sceneIds = mergedFilterSceneIds;
    }
    if (input.spanFilter !== undefined) {
      briefInputTarget.spanFilter = input.spanFilter;
    }
  }
  if (
    explicitEpRefs.length > 0 ||
    resolvedSceneSpanBindings !== undefined ||
    mergedFilterSceneIds.length > 0 ||
    input.spanFilter !== undefined
  ) {
    const baseWriterScenePlan = selectWriterScenePlanForChapter(
      initialArtifacts['scene_graph'] as SceneGraph | undefined,
      {
        episodeIds: mountedEpisodeIds,
        ...(project.episode_outlines && project.episode_outlines.length > 0
          ? { episodeContext: { episodes: project.episode_outlines } }
          : {}),
        ...(resolvedSceneSpanBindings ? { sceneSpanBindings: resolvedSceneSpanBindings } : {}),
      },
    );
    const filterSceneSet = new Set(mergedFilterSceneIds);
    const filterRoleSet = new Set(spanFilterRoles);
    initialArtifacts['writer_scene_plan'] = baseWriterScenePlan.filter((digest) => {
      if (filterSceneSet.size > 0 && !filterSceneSet.has(digest.id)) return false;
      if (filterRoleSet.size > 0 && (!digest.spanRole || !filterRoleSet.has(digest.spanRole)))
        return false;
      return true;
    });
  }

  const boundedTargetOrdinal =
    readContextQualified?.h.kind === 'chapter-bounded'
      ? readContextQualified.h.targetOrdinal
      : undefined;
  const scopedArcRegistry: ArcRegistry | undefined = project.arcRegistry
    ? boundedTargetOrdinal !== undefined
      ? {
          ...project.arcRegistry,
          beats: project.arcRegistry.beats.filter(
            (b) => typeof b.episodeIndex !== 'number' || b.episodeIndex <= boundedTargetOrdinal,
          ),
        }
      : project.arcRegistry
    : undefined;
  if (scopedArcRegistry) {
    initialArtifacts['arc_registry'] = scopedArcRegistry;
  }

  if (chapterSettingPov === 'author' && readContextQualified?.h.kind === 'chapter-bounded') {
    const boundedSceneGraph = initialArtifacts['scene_graph'] as SceneGraph | undefined;
    const boundedActiveIds = new Set<string>(povActiveCardIds);
    const epContext =
      project.episode_outlines && project.episode_outlines.length > 0
        ? { episodes: project.episode_outlines }
        : undefined;
    if (boundedSceneGraph) {
      for (const node of boundedSceneGraph.nodes) {
        if (!mountedEpisodeIds.some((epId) => isSceneInEpisode(node, epId, epContext))) continue;
        for (const ref of node.assetRefs ?? []) {
          if (typeof ref === 'string' && ref.trim().length > 0) {
            boundedActiveIds.add(ref.trim());
          }
        }
      }
    }
    for (const ep of project.episode_outlines ?? []) {
      if (!mountedEpisodeSet.has(ep.id)) continue;
      for (const prog of ep.character_progressions ?? []) {
        if (typeof prog.characterId === 'string' && prog.characterId.trim().length > 0) {
          boundedActiveIds.add(prog.characterId.trim());
        }
      }
    }
    const orderedEpisodeIds = readContextQualified.presentationOrder.orderedEpisodeIds;
    const chapterOrdinalById = new Map<string, number>();
    for (const ep of project.episode_outlines ?? []) {
      const chId = resolveChapterIdForEpisode(
        project.episode_outlines as never,
        project.novelChapters as never,
        ep.id,
      );
      if (!chId) continue;
      const ord = orderedEpisodeIds.indexOf(ep.id);
      if (ord >= 0) chapterOrdinalById.set(chId, ord);
    }
    const { stablePrefix: boundedPrefixItems } = compileSettingContext(
      project,
      undefined,
      undefined,
      {
        pov: 'author',
        targetOrdinal: readContextQualified.h.targetOrdinal,
        orderedEpisodeIds,
        ...(chapterOrdinalById.size > 0 ? { chapterOrdinalById } : {}),
        ...(boundedActiveIds.size > 0 ? { activeCardIds: [...boundedActiveIds] } : {}),
        allowAdult: chapterAllowAdult,
        ...(projectCardSchema ? { cardSchema: projectCardSchema } : {}),
      },
    );
    initialArtifacts['settings_context'] =
      boundedPrefixItems.length === 0
        ? ''
        : boundedPrefixItems.map((item) => `${item.label}：\n${item.content}`).join('\n\n');
    initialArtifacts['settings_context_report'] = estimateSettingsSegments(boundedPrefixItems);
  }
  if (isChapterChainAcpByteBudgetEnabled()) initialArtifacts['acp_byte_budget'] = true;

  const baseSceneGraph = initialArtifacts['scene_graph'] as SceneGraph | undefined;
  const settingsContext = initialArtifacts['settings_context'];
  const settingsPresent = typeof settingsContext === 'string' && settingsContext.trim().length > 0;
  const rawLeaderBrief = input.chapterBrief ?? {};
  const gateEpisode = project.episode_outlines?.find((e) => e.id === input.episodeId);
  const derivedEpisodeGoal = gateEpisode
    ? pickSubstantiveEpisodeText(gateEpisode.core_event, gateEpisode.purpose, gateEpisode.summary)
    : undefined;
  const allowGoalGracefulDerivation =
    input.enforceReadinessValve !== true && Boolean(gateEpisode && derivedEpisodeGoal);

  const effectiveLeaderBrief: ChapterBrief =
    !pickSubstantiveEpisodeText(rawLeaderBrief.goal) &&
    allowGoalGracefulDerivation &&
    derivedEpisodeGoal
      ? { ...rawLeaderBrief, goal: derivedEpisodeGoal }
      : rawLeaderBrief;
  if (briefInputTarget && effectiveLeaderBrief !== rawLeaderBrief) {
    briefInputTarget.brief = effectiveLeaderBrief;
  }

  // 缺分场诚实门禁：默认严禁静默合成瞬态伪场绕过 PreWriteReadinessValve，仅显式 skeleton/skip 时降级。
  const epMatchContext =
    project.episode_outlines && project.episode_outlines.length > 0
      ? { episodes: project.episode_outlines }
      : undefined;
  const hasExistingEpisodeScene = Boolean(
    baseSceneGraph?.nodes?.some((node) => isSceneInEpisode(node, input.episodeId, epMatchContext)),
  );
  const explicitNoSceneDegradationAllowed =
    input.enforceReadinessValve !== true &&
    (input.outlineDepth === 'skeleton' || input.skipReadinessValve === true);
  let degradedWithoutSceneGraph = false;
  let degradationNotice: string | undefined;
  let sceneGraph: SceneGraph | undefined = baseSceneGraph;
  if (
    !hasExistingEpisodeScene &&
    explicitNoSceneDegradationAllowed &&
    gateEpisode &&
    derivedEpisodeGoal
  ) {
    sceneGraph = buildSkeletonDegradedSceneGraph(
      baseSceneGraph,
      gateEpisode,
      derivedEpisodeGoal,
      project.asset_cards,
    );
    degradedWithoutSceneGraph = true;
    degradationNotice =
      `【无分场降级告警】当前集（${input.episodeId}）尚未持久化真实分场（scene_graph），因显式启用 ` +
      `${input.outlineDepth === 'skeleton' ? "outlineDepth='skeleton'" : 'skipReadinessValve=true'} ` +
      '已按无分场降级模式开写；信息释放、伏笔场景锚点与 Atlas 空间绑定精度将受限，建议后续通过 scene_graph_update 补齐真实分场。';
    initialArtifacts['scene_graph'] = sceneGraph;
    initialArtifacts['scene_graph_degraded_notice'] = degradationNotice;
    if (briefInputTarget) {
      briefInputTarget.degradedWithoutSceneGraph = true;
      briefInputTarget.degradationNotice = degradationNotice;
    }
    logger.warn(
      {
        episodeId: input.episodeId,
        reason:
          input.outlineDepth === 'skeleton' ? 'skeleton-outline-depth' : 'skip-readiness-valve',
      },
      'prepareChapterChainSession: explicit no-scene degradation enabled (no persisted scene_graph)',
    );
  }

  const base: PreparedChapterChainBase = {
    project,
    initialArtifacts,
    mountedEpisodeIds,
    baseSceneGraph,
    sceneGraph,
    effectiveLeaderBrief,
    gateEpisode,
    derivedEpisodeGoal,
    allowGoalGracefulDerivation,
    degradedWithoutSceneGraph,
    ...(degradationNotice ? { degradationNotice } : {}),
    settingsPresent,
    scopedArcRegistry,
    preLandingChapterId,
  };

  let effectiveContinuation = input.continuation === true;
  let resolvedLandingTarget = input.landingTarget ?? preLandingChapterId ?? input.chapterId;

  if (input.beforeDirector) {
    const gateOutcome = await input.beforeDirector(base);
    if (gateOutcome?.continuation !== undefined) {
      effectiveContinuation = gateOutcome.continuation;
    }
    if (gateOutcome?.landingTarget !== undefined) {
      resolvedLandingTarget = gateOutcome.landingTarget;
    }
    if (gateOutcome?.stop) {
      const directorPermissionMode =
        input.permissionMode ?? getSession(input.sessionId)?.permissionMode ?? 'suggest';
      return {
        ...base,
        stoppedByBeforeDirector: true,
        directorPermissionMode,
        directorAutoApplyFlag: isAuthorizedDirectWriteMode(directorPermissionMode),
        directorResult: null,
        pendingSceneGraphPatch: null,
        pendingPromisePatch: null,
      };
    }
  }

  let styleSource:
    | import('@closure/shared-contracts').PiNativeChapterSourceBasis['style']
    | undefined;
  if (
    !effectiveContinuation &&
    input.includeStyleContext !== false &&
    initialArtifacts['style_context'] === undefined
  ) {
    const loadedStyle = await loadOptionalStyleContext(input.projectPath);
    styleSource = loadedStyle.styleSource;
    if (loadedStyle.styleContext) initialArtifacts['style_context'] = loadedStyle.styleContext;
    if (loadedStyle.warning)
      attachPreWriteAdvisoryWarnings(initialArtifacts, [loadedStyle.warning]);
  }
  const rawOutlinePhases = Array.isArray(project.outlinePhases) ? project.outlinePhases : undefined;
  if (rawOutlinePhases) initialArtifacts['outline_phases'] = rawOutlinePhases;
  if (project.outlineV2) {
    initialArtifacts['outline_v2'] = project.outlineV2;
    if (Array.isArray(project.outlineV2.story_units))
      initialArtifacts['story_units'] = project.outlineV2.story_units;
  }
  if (Array.isArray(project.asset_cards)) initialArtifacts['asset_cards'] = project.asset_cards;
  if (project.fieldMetadata !== undefined)
    initialArtifacts['field_metadata'] = project.fieldMetadata;
  if (project.creative_brief !== undefined)
    initialArtifacts['creative_brief'] = project.creative_brief;
  if (project.growth_curve !== undefined) initialArtifacts['growth_curve'] = project.growth_curve;
  if (project.pacingCurve !== undefined) initialArtifacts['pacing_curve'] = project.pacingCurve;
  if (project.metaOverview !== undefined) initialArtifacts['meta_overview'] = project.metaOverview;
  if (project.creativePreferences !== undefined)
    initialArtifacts['creative_preferences'] = project.creativePreferences;
  if (project.outlineMirror !== undefined)
    initialArtifacts['outline_mirror'] = project.outlineMirror;
  if (project.storyMemoryRaw !== undefined)
    initialArtifacts['story_memory_raw'] = project.storyMemoryRaw;

  // 先解析前章尾段与双轨记忆隔离，使 Director 也能在写前看到 previous_chapter_tail 与有效双轨上下文。
  applyDualTrackCanonIsolationToArtifacts({
    projectPath: input.projectPath,
    episodeId: input.episodeId,
    chapterId: resolvedLandingTarget,
    initialArtifacts,
  });
  if (!effectiveContinuation) {
    applyStyleExemplarArtifactsToSession({
      projectPath: input.projectPath,
      allowAdult: resolveSessionChapterAllowAdult(
        initialArtifacts,
        input.projectPath,
        gateEpisode?.id ?? input.episodeId,
        resolvedLandingTarget,
        { novelChapters: project.novelChapters },
      ),
      initialArtifacts,
      episodeOutline: gateEpisode,
      sceneGraph,
      chapterBrief: effectiveLeaderBrief,
    });
  }

  const directorPermissionMode =
    input.permissionMode ?? getSession(input.sessionId)?.permissionMode ?? 'suggest';
  const directorAutoApplyFlag = isAuthorizedDirectWriteMode(directorPermissionMode);
  const shouldRunDirector =
    !effectiveContinuation &&
    input.runDirector !== false &&
    Boolean(input.ctx?.skillExecutor?.runAgentWithExplicitSystem);

  const directorResult =
    shouldRunDirector && input.ctx
      ? await dispatchDirectorAndAuthorInfoRelease(
          input.episodeId,
          input.chapterBrief,
          initialArtifacts,
          input.ctx,
          directorAutoApplyFlag,
          project.episode_outlines,
          mountedEpisodeIds,
        )
      : null;

  if (
    directorResult?.scenePlanActions &&
    directorResult.scenePlanActions.length > 0 &&
    directorResult.blueprintTier &&
    input.ctx
  ) {
    const bpGate = await applyDirectorSceneBlueprintGate({
      baseSceneGraph,
      actions: directorResult.scenePlanActions,
      tier: directorResult.blueprintTier,
      episodeId: input.episodeId,
      autoApply: directorAutoApplyFlag,
      ctx: input.ctx,
    });
    if (bpGate.persisted && bpGate.sceneGraphRefreshed) {
      initialArtifacts['scene_graph'] = bpGate.sceneGraphRefreshed;
      sceneGraph = bpGate.sceneGraphRefreshed;
      if (
        degradedWithoutSceneGraph &&
        directorResult.blueprintTier === 'tier2_autonomous_breakdown'
      ) {
        degradedWithoutSceneGraph = false;
        degradationNotice = undefined;
        delete initialArtifacts['scene_graph_degraded_notice'];
        if (briefInputTarget) {
          delete briefInputTarget.degradedWithoutSceneGraph;
          delete briefInputTarget.degradationNotice;
        }
      }
      logger.info(
        {
          episodeId: input.episodeId,
          tier: directorResult.blueprintTier,
          actionCount: directorResult.scenePlanActions.length,
        },
        'prepareChapterChainSession: Director Tier 1/2 scenePlanActions 原子落盘并刷新 scene_graph',
      );
    } else if (bpGate.proposal) {
      initialArtifacts['director_scene_blueprint_proposal'] = bpGate.proposal;
    }
  }

  let pendingSceneGraphPatch: unknown = null;
  let pendingPromisePatch: unknown = null;
  const directorAtomicEdits = directorResult?.atomicEdits ?? null;
  if (directorAtomicEdits && input.ctx) {
    if (directorAtomicEdits.validation.valid) {
      const applyResult = await applyDirectorAtomicEdits(
        directorAtomicEdits,
        directorAutoApplyFlag,
        input.ctx,
      );
      if (applyResult.sceneGraphRefreshed) {
        initialArtifacts['scene_graph'] = applyResult.sceneGraphRefreshed;
        sceneGraph = applyResult.sceneGraphRefreshed;
        initialArtifacts['revision_intent'] = buildStructuralEditIntent();
        logger.info(
          {
            episodeId: input.episodeId,
            sceneCount: applyResult.sceneGraphRefreshed.nodes.length,
            proposalCount: directorAtomicEdits.proposals.length,
          },
          'prepareChapterChainSession: Director atomicEdit 落盘 + scene_graph 刷新 + structuralEdit revision_intent 注入',
        );
        await commitRevisionNode(
          buildRevisionCommitMessage('结构编辑', 'Director-atomic-edit'),
          input.ctx,
        );
      } else {
        logger.info(
          {
            episodeId: input.episodeId,
            proposalCount: directorAtomicEdits.proposals.length,
            autoMode: directorAutoApplyFlag,
          },
          directorAutoApplyFlag
            ? 'prepareChapterChainSession: Director atomicEditProposals 落盘调用未返 applied → graceful skip'
            : 'prepareChapterChainSession: Director atomicEditProposals non-auto mode → field_patch 待 PatchReview 人审',
        );
      }
      pendingSceneGraphPatch = applyResult.sceneGraphPatch;
      pendingPromisePatch = applyResult.promisePatch;
    } else {
      logger.warn(
        {
          episodeId: input.episodeId,
          blockingCount: directorAtomicEdits.validation.blockingIssues.length,
          codes: directorAtomicEdits.validation.blockingIssues.map((i) => i.code),
        },
        'prepareChapterChainSession: Director atomicEditProposals 含 blocking 违规 → 不落盘',
      );
    }
  }

  const sceneGraphLines =
    project.scene_graph &&
    typeof project.scene_graph === 'object' &&
    Array.isArray((project.scene_graph as { lines?: unknown }).lines)
      ? (project.scene_graph as { lines: StaticOverviewAnchorsInput['sceneGraphLines'] }).lines
      : null;
  const staticAnchorsSection = buildStaticOverviewAnchorsSection({
    meta: project.metaOverview ?? null,
    creativeBrief: project.creative_brief ?? null,
    creativePreferences:
      (project.creativePreferences as StaticOverviewAnchorsInput['creativePreferences']) ?? null,
    outlineMirror: project.outlineMirror ?? null,
    outlineV2: project.outlineV2 ?? null,
    sceneGraphLines,
    arcLedger: scopedArcRegistry ?? null,
  });
  if (staticAnchorsSection.length > 0) {
    const prevSettings =
      typeof initialArtifacts['settings_context'] === 'string'
        ? initialArtifacts['settings_context']
        : '';
    initialArtifacts['settings_context'] = prevSettings
      ? `${prevSettings}\n\n${staticAnchorsSection}`
      : staticAnchorsSection;
    const existingReport = Array.isArray(initialArtifacts['settings_context_report'])
      ? [
          ...(initialArtifacts['settings_context_report'] as Array<{
            name: string;
            token_estimate: number;
          }>),
        ]
      : [];
    existingReport.push({
      name: 'settings:全书总览锚点与禁忌',
      token_estimate: estimateTextTokens(staticAnchorsSection),
    });
    initialArtifacts['settings_context_report'] = existingReport;
  }

  const projectTheme = buildProjectTheme(project);
  if (projectTheme) {
    initialArtifacts['project_theme'] = projectTheme;
  }

  applySessionTavernSovereigntyArtifacts(initialArtifacts, input.tavernSovereignty);

  const consultationMode = await readChapterConsultationMode(
    input.projectPath,
    resolvedLandingTarget ?? input.chapterId,
    input.episodeId,
  );
  const chapterImportance = assessChapterImportance({
    episodeId: input.episodeId,
    chapterId: resolvedLandingTarget ?? input.chapterId,
    episodeOutlines: project.episode_outlines,
    outlineV2: project.outlineV2 ?? undefined,
    sceneGraph: initialArtifacts['scene_graph'] as SceneGraph | undefined,
    promiseRegistry: initialArtifacts['promise_registry'] as PromiseRegistry | undefined,
    infoReleaseMap: initialArtifacts['info_release_map'] as InfoReleaseMap | undefined,
    consultationMode,
  });
  initialArtifacts['chapter_importance'] = chapterImportance;

  const chapterSceneSummary = (
    (initialArtifacts['scene_graph'] as SceneGraph | undefined)?.nodes ?? []
  )
    .filter((n) => mountedEpisodeIds.some((epId) => isSceneInEpisode(n, epId)))
    .map((n) => `- ${n.id}: ${summarizeSceneForDirector(n)}`)
    .join('\n');

  const toolCtx = input.ctx;
  const beforeDagStart =
    !effectiveContinuation && chapterImportance.autoTriggered && toolCtx
      ? async ({ artifacts }: { artifacts: Record<string, unknown> }) => {
          if (artifacts[PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY] !== undefined) {
            return;
          }
          const activeConsult = currentChainConsultationContext();
          if (
            !activeConsult &&
            typeof toolCtx.skillExecutor?.runAgentWithExplicitSystem !== 'function'
          ) {
            return;
          }
          const consultCtxToUse =
            activeConsult ??
            (() => {
              const preWriteBudget = createChainConsultationBudget(
                artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] ??
                  initialArtifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY],
              );
              const syncPreWriteBudget = () => {
                const snapBudget = snapshotChainConsultationBudget(preWriteBudget);
                artifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] = snapBudget;
                initialArtifacts[CHAIN_CONSULTATION_BUDGET_ARTIFACT_KEY] = snapBudget;
              };
              syncPreWriteBudget();
              return {
                projectPath: input.projectPath,
                leaderSessionId: input.sessionId,
                episodeId: input.episodeId,
                chapterId: resolvedLandingTarget ?? input.chapterId,
                abort: toolCtx.abort,
                consultDepth: 0,
                budget: preWriteBudget,
                syncBudgetArtifact: syncPreWriteBudget,
                runChildAgent: buildChildAgentRunnerFromToolContext(toolCtx, input.sessionId),
              };
            })();
          const episodeOutline = project.episode_outlines?.find((e) => e.id === input.episodeId);
          const isGoldenOpening = chapterImportance.reasons.some((r) =>
            r.startsWith('golden-opening-first-3'),
          );
          const goldenOpeningSummaryCue = (() => {
            if (!isGoldenOpening) return '';
            const epIdx = episodeOutline?.index ?? 0;
            const rulesCfg = loadProjectWritingRulesSync(input.projectPath, initialArtifacts);
            const slot1 = rulesCfg
              ? compileFiveStageStyleSlot(rulesCfg.fiveStageStyle, 'opening', {
                  allowAdult: rulesCfg.bookDistributionProfile === 'adult_native_r18',
                  chapterOrdinal: epIdx,
                })
              : '';
            const oa = (
              project.outlineV2 as
                | { opening_anchor?: Record<string, string | undefined> }
                | undefined
            )?.opening_anchor;
            const anchorLine = oa
              ? [
                  oa.premise_snapshot ? `处境=${oa.premise_snapshot}` : '',
                  oa.inciting_conflict ? `起始困局=${oa.inciting_conflict}` : '',
                  oa.protagonist_start_state ? `主角初态=${oa.protagonist_start_state}` : '',
                  oa.opening_hook ? `核心钩子=${oa.opening_hook}` : '',
                ]
                  .filter(Boolean)
                  .join(' | ')
              : '';
            const stepFocus =
              epIdx === 0
                ? '黄金第1章重点：前500字直入异常困局、行动立住主角核心特质、严禁世界观说明书、章末留钩'
                : epIdx === 1
                  ? '黄金第2章重点：首次小反击亮出独特筹码/金手指、冲突加码引出更强阻力'
                  : '黄金第3章重点：完成开局小高潮结算、兑现核心卖点钩子并抛出首卷长程期待锚点';
            return [
              `[黄金三章开局共商锚点] ${stepFocus}`,
              anchorLine ? `[opening_anchor 四格] ${anchorLine}` : '',
              slot1 ? `[开局风格槽] ${slot1.replace(/\s+/g, ' ').trim()}` : '',
            ]
              .filter(Boolean)
              .join('\n');
          })();
          const effectiveSceneSummary = [chapterSceneSummary, goldenOpeningSummaryCue]
            .filter(Boolean)
            .join('\n');
          const consultationEnrichment = buildPreWriteConsultationEnrichment({
            episodeId: input.episodeId,
            episodeOutlines: project.episode_outlines,
            creativeBrief: (artifacts['creative_brief'] ?? project.creative_brief) as
              | Record<string, unknown>
              | undefined,
            sceneGraph: (artifacts['scene_graph'] ?? initialArtifacts['scene_graph']) as
              | SceneGraph
              | undefined,
            assetCards: (artifacts['asset_cards'] ?? project.asset_cards) as
              | readonly unknown[]
              | undefined,
            chapterBrief: input.chapterBrief,
            isGoldenOpening,
          });
          const runConsult = () =>
            runPreWriteImportanceConsultation({
              assessment: chapterImportance,
              episodeId: input.episodeId,
              chapterTitle: episodeOutline?.title,
              episodeIndex: consultationEnrichment.episodeIndex,
              coreSellingPoint: consultationEnrichment.coreSellingPoint,
              namedCharacterAuditSummary: consultationEnrichment.namedCharacterAuditSummary,
              goal: input.chapterBrief?.goal ?? episodeOutline?.core_event,
              sceneSummary: effectiveSceneSummary || undefined,
              ctx: consultCtxToUse,
            });
          const preWriteResolution = activeConsult
            ? await runConsult()
            : await withChainConsultationContext(consultCtxToUse, runConsult);
          if (preWriteResolution) {
            artifacts[PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY] = preWriteResolution;
            initialArtifacts[PREWRITE_DIRECTOR_RESOLUTION_ARTIFACT_KEY] = preWriteResolution;
            for (const container of [artifacts, initialArtifacts]) {
              const briefInputRec = container['chapter_brief_input'];
              if (
                briefInputRec &&
                typeof briefInputRec === 'object' &&
                !Array.isArray(briefInputRec)
              ) {
                (briefInputRec as Record<string, unknown>).directorPrewriteResolution =
                  preWriteResolution;
              }
              const briefRec = container['chapter_brief'];
              if (briefRec && typeof briefRec === 'object' && !Array.isArray(briefRec)) {
                (briefRec as Record<string, unknown>).directorPrewriteResolution =
                  preWriteResolution;
              }
            }
          }
        }
      : undefined;

  return {
    ...base,
    sceneGraph,
    directorPermissionMode,
    directorAutoApplyFlag,
    directorResult,
    pendingSceneGraphPatch,
    pendingPromisePatch,
    chapterImportance,
    ...(beforeDagStart ? { beforeDagStart } : {}),
    ...(styleSource ? { styleSource } : {}),
  };
}

export const writeChapterTool = defineTool({
  id: 'write_chapter',
  description:
    'Run the guided chapter writing workflow for a target episode: compile the writing brief, draft the chapter, run internal review and revision convergence (auto_revise, accept_as_truth, or escalate_user), and return a compact run summary (title, word count, verdict, and route decision). ' +
    'Project scene graph, settings, and promises are loaded automatically; pass chapterBrief for episode-specific goals, pacing, information control, prohibitions, and emotional targets.',
  parameters: writeChapterParams,
  execute: executeChapterWorkflow,
});

/** Same chapter orchestration, with an independently qualified main manual origin when supplied. */
export async function executeChapterWorkflow(
  params: z.infer<typeof writeChapterParams>,
  ctx: ToolContext,
): Promise<ToolResult> {
  if (!ctx.skillExecutor?.runChapterChain) {
    return {
      title: `write_chapter: ${params.episodeId}`,
      output: 'Chapter chain dispatch is unavailable in this context (no runtime bound).',
    };
  }

  await ctx.manualChapter?.validateSource();
  const author = ctx.manualChapter?.author ?? ctx.nativeTurnReference;
  ctx.abort.throwIfAborted();
  const readResolution = author
    ? await ctx.skillExecutor.resolveNativeReadContext?.(ctx.sessionId, author, params.episodeId)
    : undefined;
  ctx.abort.throwIfAborted();
  if (readResolution?.status !== 'qualified') {
    const reason = readResolution?.reason ?? 'legacy-missing-evidence';
    return {
      title: `write_chapter: ${params.episodeId}`,
      output:
        '请先通过作者问题确定本次阅读的目标章、视角与故事时间；当前依据尚不足以开始准备。' +
        '可调用 ask_author 传入 readContextChoices（0 章新书首写尚无已写章节时，请只传 1 个选项 [{ episodeId: "<project_meta 中真实存在的集纲 ID>", selection: { version: 1, hBoundary: "whole-book-author-plan", pov: "author" } }]，不要硬凑第二个 target-chapter 选项；已有章节后按需提供 "whole-book-author-plan" 或 "target-chapter"）。',
      metadata: { type: 'read-context-unavailable', reason },
    };
  }
  const readContextQualified = readResolution.context;
  ctx.readContext = readContextQualified;
  const readContextCeiling = storyTimeCeiling(readContextQualified.t);
  const readContextNote =
    readContextQualified.t.kind === 'unknown' ? 'read_context_t_unknown' : undefined;
  const control = (basis?: import('@closure/shared-contracts').PiNativeChapterSourceBasis) =>
    ctx.manualChapter
      ? {
          manual: ctx.manualChapter.author,
          basis: basis ?? ctx.manualChapter.basis,
          validateSource: ctx.manualChapter.validateSource,
          readContext: readContextQualified,
          abort: ctx.abort,
        }
      : {
          original: ctx.nativeTurnReference,
          readContext: readContextQualified,
          abort: ctx.abort,
          ...(basis ? { basis } : {}),
        };

  const gateState: {
    earlyBlockedResult?: ToolResult;
    continuation?: { runId: string; replan: boolean };
    landingPlan?: ReturnType<typeof planAutoCreateChapter>;
    landingTarget?: string;
    executionLanding: boolean;
    advisoryWarnings: PreWriteAdvisoryWarning[];
  } = { executionLanding: false, advisoryWarnings: [] };

  const preparedSession = await prepareChapterChainSession({
    projectPath: ctx.projectPath,
    sessionId: ctx.sessionId,
    episodeId: params.episodeId,
    ...(params.chapterId ? { chapterId: params.chapterId } : {}),
    ...(params.episodeRefs ? { episodeRefs: params.episodeRefs } : {}),
    ...(params.chapterBrief ? { chapterBrief: params.chapterBrief as ChapterBrief } : {}),
    ...(params.sceneIds ? { sceneIds: params.sceneIds } : {}),
    ...(params.sceneSpanBindings ? { sceneSpanBindings: params.sceneSpanBindings } : {}),
    ...(params.spanFilter !== undefined ? { spanFilter: params.spanFilter } : {}),
    ...(params.outlineDepth ? { outlineDepth: params.outlineDepth } : {}),
    ...(params.skipReadinessValve !== undefined
      ? { skipReadinessValve: params.skipReadinessValve }
      : {}),
    ...(params.enforceReadinessValve !== undefined
      ? { enforceReadinessValve: params.enforceReadinessValve }
      : {}),
    ...(params.postWriteMode ? { postWriteMode: params.postWriteMode } : {}),
    ...(ctx.manualChapter?.basis.project ? { frozenProject: ctx.manualChapter.basis.project } : {}),
    readContext: readContextQualified,
    ctx,
    includeStyleContext: false,
    beforeDirector: async (base) => {
      const {
        project,
        initialArtifacts,
        sceneGraph,
        effectiveLeaderBrief,
        gateEpisode,
        allowGoalGracefulDerivation,
        settingsPresent,
      } = base;
      const readiness = computeReadiness(
        effectiveLeaderBrief,
        sceneGraph,
        params.episodeId,
        settingsPresent,
      );
      const rawProjectSnapshot = (project as unknown as Record<string, unknown>)[
        'native_chapter_project_snapshot'
      ] as Record<string, unknown> | undefined;
      const evalValve = async (skipOverride?: boolean, sceneGraphArg = sceneGraph) =>
        evaluatePreWriteReadinessValve(
          await collectAgentPreWriteValveInput({
            projectPath: ctx.projectPath,
            targetEpisodeId: params.episodeId,
            rawProjectDoc: rawProjectSnapshot,
            chapterBrief: effectiveLeaderBrief,
            ...(sceneGraphArg ? { sceneGraphOverride: sceneGraphArg } : {}),
            allowEpisodeOutlineGracefulDerivation: allowGoalGracefulDerivation,
            outlineDepth: params.outlineDepth,
            ...(skipOverride !== undefined ? { skipReadinessValve: skipOverride } : {}),
            usesSystemPanel: params.usesSystemPanel,
            protagonistCardId: params.protagonistCardId,
            povCharacterIds: params.povCharacterIds,
            explicitSkippedChapters: params.explicitSkippedChapters,
            settingsPresent,
            ctx,
          }),
        );
      try {
        const manualPause = ctx.manualChapter
          ? ctx.skillExecutor?.getChainSnapshot?.(ctx.sessionId)
          : undefined;
        gateState.continuation = ctx.manualChapter
          ? manualPause?.status === 'paused' &&
            isWriterOutputIncomplete(manualPause.artifacts[WRITER_OUTPUT_KEY])
            ? { runId: manualPause.runId, replan: false }
            : undefined
          : await ctx.skillExecutor?.prepareChapterContinuation?.(
              ctx.sessionId,
              params,
              ctx.nativeTurnReference,
              (value) => {
                const brief = value as ChapterBrief;
                assertBriefReady({
                  ...brief,
                  readiness: computeReadiness(brief, sceneGraph, params.episodeId, settingsPresent),
                });
              },
            );
        if (!gateState.continuation && params.skipReadinessValve === true) {
          const enforceIfNotSkipped = shouldEnforceExtendedPreWriteValve(
            rawProjectSnapshot,
            { ...params, skipReadinessValve: false },
            ctx.projectPath,
          );
          const missingSceneGate =
            base.degradedWithoutSceneGraph && params.outlineDepth !== 'skeleton';
          const valveWithoutSkip =
            enforceIfNotSkipped || missingSceneGate
              ? await evalValve(false, base.baseSceneGraph)
              : undefined;
          const skipDecision = resolveAiReadinessSkipGate({
            toolTitle: `write_chapter: ${params.episodeId}`,
            sessionId: ctx.sessionId,
            projectPath: ctx.projectPath,
            episodeId: params.episodeId,
            chapterNumber: typeof gateEpisode?.index === 'number' ? gateEpisode.index + 1 : 1,
            isManualAuthorOrigin: Boolean(ctx.manualChapter),
            currentUserTurnCount: countRealAuthorUserTurns(ctx.sessionId),
            skipReadinessValve: params.skipReadinessValve,
            skipReadinessConfirmToken: params.skipReadinessConfirmToken,
            skipReadinessConfirmReason: params.skipReadinessConfirmReason,
            valveResult: enforceIfNotSkipped ? valveWithoutSkip : undefined,
            missingSceneGate,
          });
          if (
            skipDecision.action === 'hard-block' ||
            (skipDecision.action === 'challenge' && params.enforceReadinessValve !== false)
          ) {
            gateState.earlyBlockedResult = skipDecision.toolResult;
            return { stop: true };
          }
          if (skipDecision.action === 'allow') {
            initialArtifacts['readiness_skip_confirmation'] = skipDecision.audit;
          }
        }
        if (!gateState.continuation) assertBriefReady({ ...effectiveLeaderBrief, readiness });
      } catch (err) {
        if (err instanceof BriefNotReadyError) {
          const coverageNote =
            err.readiness === 'needs_world_anchor'
              ? formatChapterCoverageGaps(
                  sceneGraph,
                  project.asset_cards,
                  params.episodeId,
                  gateEpisode,
                )
              : '';
          const missingSceneGuidance =
            err.readiness === 'needs_plot'
              ? '\n建议先调用 scene_graph_update 为本集落盘真实分场后再写章；若作者明确要求跳过分场按骨架直接开写，请显式传入 outlineDepth="skeleton" 或 skipReadinessValve=true。'
              : '';
          const valveResult = await evalValve(params.skipReadinessValve);
          const remediationPlan = buildPreWriteValveRemediationPlan(valveResult);
          const enforceExtended = shouldEnforceExtendedPreWriteValve(
            rawProjectSnapshot,
            params,
            ctx.projectPath,
          );
          const legacyOutput = `Brief 未就绪，无法开始写章（${err.readiness}）：${err.missing}${coverageNote}${missingSceneGuidance}`;
          gateState.earlyBlockedResult = {
            title: `write_chapter: ${params.episodeId}`,
            output: enforceExtended
              ? `${legacyOutput}\n\n${formatPreWriteValveFailureOutput('写前总阀门未通过', valveResult, remediationPlan)}`
              : legacyOutput,
            metadata: {
              type: 'prewrite-readiness-blocked',
              readiness: err.readiness,
              nextAction: valveResult.nextAction,
              readinessValve: { ...valveResult, ...remediationPlan },
            },
          };
          return { stop: true };
        }
        throw err;
      }

      if (
        !gateState.continuation &&
        params.enforceReadinessValve !== false &&
        shouldEnforceExtendedPreWriteValve(rawProjectSnapshot, params, ctx.projectPath)
      ) {
        const valveResult = await evalValve(params.skipReadinessValve);
        if (!valveResult.passed) {
          const remediationPlan = buildPreWriteValveRemediationPlan(valveResult);
          gateState.earlyBlockedResult = {
            title: `write_chapter: ${params.episodeId}`,
            output: formatPreWriteValveFailureOutput(
              `write_chapter(${params.episodeId}) 被写前总阀门拦截`,
              valveResult,
              remediationPlan,
            ),
            metadata: {
              type: 'prewrite-readiness-blocked',
              nextAction: valveResult.nextAction,
              readinessValve: { ...valveResult, ...remediationPlan },
            },
          };
          return { stop: true };
        }
        initialArtifacts['prewrite_readiness_valve'] = valveResult;
      }

      gateState.landingPlan = planAutoCreateChapter({
        episodeId: params.episodeId,
        episodeOutlines: project.episode_outlines,
        novelChapters: project.novelChapters,
        ...(params.chapterId ? { directChapterId: params.chapterId } : {}),
      });
      gateState.landingTarget =
        resolveChapterIdForEpisode(
          project.episode_outlines,
          project.novelChapters,
          params.episodeId,
          params.chapterId,
        ) ?? gateState.landingPlan?.stem;
      try {
        if (gateState.landingTarget) {
          gateState.executionLanding =
            (await ctx.skillExecutor?.qualifyChapterLanding?.(
              ctx.sessionId,
              author,
              gateState.landingTarget,
              !!gateState.landingPlan,
            )) ?? false;
        }
      } catch (error) {
        gateState.earlyBlockedResult = {
          title: `write_chapter: ${params.episodeId}`,
          output: `章节执行范围不覆盖完整落盘效果：${error instanceof Error ? error.message : String(error)}`,
          metadata: { type: 'workbench-chapter-refused', reason: 'exact-landing-scope-required' },
        };
        return { stop: true };
      }

      if (!gateState.continuation) {
        if (initialArtifacts['chapter_brief_input']) {
          try {
            const activePersona = await readLeaderPersonaConfig({
              projectPath: ctx.projectPath,
              sessionId: ctx.sessionId,
            });
            initialArtifacts['chapter_brief_input'] = sanitizePersonaQuirksFromPayload(
              initialArtifacts['chapter_brief_input'],
              activePersona,
            ).value;
          } catch {
            initialArtifacts['chapter_brief_input'] = sanitizePersonaQuirksFromPayload(
              initialArtifacts['chapter_brief_input'],
            ).value;
          }
        }
        const loadedStyle = await loadOptionalStyleContext(ctx.projectPath);
        const styleSource = loadedStyle.styleSource;
        if (loadedStyle.styleContext) initialArtifacts['style_context'] = loadedStyle.styleContext;
        if (loadedStyle.warning) {
          gateState.advisoryWarnings.push(loadedStyle.warning);
          attachPreWriteAdvisoryWarnings(initialArtifacts, [loadedStyle.warning]);
        }
        applyStyleExemplarArtifactsToSession({
          projectPath: ctx.projectPath,
          allowAdult: resolveSessionChapterAllowAdult(
            initialArtifacts,
            ctx.projectPath,
            gateEpisode?.id ?? params.episodeId,
            gateState.landingTarget,
            {
              creativeBrief: rawProjectSnapshot?.creative_brief,
              novelChapters: project.novelChapters,
            },
          ),
          initialArtifacts,
          episodeOutline: gateEpisode,
          sceneGraph,
          chapterBrief: effectiveLeaderBrief,
        });

        const worldQueryHorizon = buildPreChapterAntiSpoilerHorizon({
          episodeId: params.episodeId,
          episodeOutlines: project.episode_outlines,
          sceneGraph,
          readContext: readContextQualified,
        });
        const worldQuerySession = {
          sessionId: ctx.sessionId,
          abort: ctx.abort,
          readContext: readContextQualified,
          nativeTurnReference: ctx.nativeTurnReference ?? ctx.manualChapter?.author.operation,
          ...worldQueryHorizon,
        };
        const preflightPermission = getSession(ctx.sessionId)?.permissionMode ?? 'suggest';
        let preflightWorldStateEnabled = false;
        const preflightResult = await runPreFreezeWorldPreflight({
          projectPath: ctx.projectPath,
          sessionId: ctx.sessionId,
          abort: ctx.abort,
          readContext: readContextQualified,
          worldQuerySession,
          novelChapters: project.novelChapters,
          episodeOutlines: project.episode_outlines,
          writablePreflight: Boolean(
            gateState.executionLanding &&
              !gateState.continuation &&
              preflightPermission !== 'readonly' &&
              (Boolean(ctx.manualChapter) || preflightPermission !== 'discussion'),
          ),
          onWorldStateKnown: (enabled) => {
            preflightWorldStateEnabled = enabled;
          },
          runBackfill: ctx.skillExecutor?.runBackfill,
        });
        const preflightStaleWarnings: PreflightStaleWarning[] = [...preflightResult.warnings];
        if (preflightWorldStateEnabled) {
          initialArtifacts['world_state_enabled'] = true;
        }
        if (preflightResult.staleFields.length > 0) {
          initialArtifacts['preflight_stale_fields'] = preflightResult.staleFields;
        }

        if (!author || !ctx.skillExecutor?.observeNativeChapterWorldSource) {
          throw new Error('native-chapter-operation:world-observation-unavailable');
        }
        let worldSource = await ctx.skillExecutor.observeNativeChapterWorldSource(
          ctx.sessionId,
          author,
          ctx.abort,
        );
        initialArtifacts['read_context'] = {
          status: 'qualified',
          context: readContextQualified,
          delivery: 'prepared',
          ...(readContextNote
            ? { note: readContextNote, worldProjections: 'omitted-time-unknown' }
            : {}),
        };
        const actualInputs: ChapterActualInputs = {
          version: 1,
          contextSha256: readContextQualified.contextSha256,
          promise: { status: 'unavailable', reason: 'query-promise-producer-unavailable' },
        };
        const promiseTool = registry.get('query_promise');
        if (promiseTool) {
          try {
            const response = await executeChainToolCall({
              tool: promiseTool,
              toolId: 'query_promise',
              params: {
                projection: 'actual-progress',
                ...(readContextQualified.t.kind === 'actual-ordinal-bound'
                  ? {}
                  : { episodeId: params.episodeId }),
              },
              ctx: { ...worldQuerySession, projectPath: ctx.projectPath },
            });
            ctx.abort.throwIfAborted();
            if (response.metadata?.ok !== true) {
              actualInputs.promise = {
                status: 'unavailable',
                reason: String(response.metadata?.reason ?? 'query-promise-unavailable'),
              };
            } else {
              actualInputs.promise = readChapterPromiseProgress(
                JSON.parse(response.output),
                readContextQualified,
              );
            }
          } catch (error) {
            ctx.abort.throwIfAborted();
            actualInputs.promise = {
              status: 'unavailable',
              reason: error instanceof Error ? error.message : String(error),
            };
          }
        }
        initialArtifacts.chapter_actual_inputs = actualInputs;
        if (
          readContextCeiling !== undefined ||
          readContextQualified.t.kind === 'actual-ordinal-bound'
        ) {
          const snapshotAt =
            readContextQualified.t.kind === 'actual-ordinal-bound' ? undefined : readContextCeiling;
          const loadWorldProjectionsOnce = async (expectedSource: typeof worldSource) => {
            const observeWorldSource = (
              source: import('@closure/shared-contracts').PiNativeChapterSourceBasis['world'],
            ) => {
              if (JSON.stringify(source) !== JSON.stringify(expectedSource)) {
                throw new Error('native-chapter-operation:world-source-changed');
              }
            };
            const opts = {
              observeNativeSource: observeWorldSource,
              session: worldQuerySession,
              allowPartial: true,
              onDegraded: (w: PreflightStaleWarning) => {
                preflightStaleWarnings.push(w);
              },
            };
            const snapshot = await fetchWorldStateSnapshotViaTool(
              ctx.projectPath,
              snapshotAt,
              opts,
            );
            const cognition = await fetchCognitionSnapshotViaTool(
              ctx.projectPath,
              snapshotAt,
              opts,
            );
            const presence =
              readContextQualified.t.kind !== 'actual-ordinal-bound'
                ? await fetchPresenceSignalViaTool(ctx.projectPath, snapshotAt, opts)
                : undefined;
            return { snapshot, cognition, presence };
          };
          let worldProjections:
            | { snapshot?: unknown; cognition?: unknown; presence?: unknown }
            | undefined;
          try {
            worldProjections = await loadWorldProjectionsOnce(worldSource);
          } catch (err) {
            if (ctx.abort.aborted) throw err;
            const isDrift =
              err instanceof Error &&
              err.message === 'native-chapter-operation:world-source-changed';
            if (!isDrift) throw err;
            // Single auto-refresh on world-source drift, then optional degradation instead of hard-aborting.
            worldSource = await ctx.skillExecutor.observeNativeChapterWorldSource(
              ctx.sessionId,
              author,
              ctx.abort,
            );
            try {
              worldProjections = await loadWorldProjectionsOnce(worldSource);
              const refreshedWarning: PreWriteAdvisoryWarning = {
                code: 'world-source-refreshed',
                severity: 'advisory',
                message: '写前世界状态源在装配期发生更新，已自动单次刷新最新快照后继续写作。',
              };
              gateState.advisoryWarnings.push(refreshedWarning);
              attachPreWriteAdvisoryWarnings(initialArtifacts, [refreshedWarning]);
            } catch (retryErr) {
              if (ctx.abort.aborted) throw retryErr;
              const degradedWarning: PreWriteAdvisoryWarning = {
                code: 'world-source-degraded',
                severity: 'advisory',
                message: '世界状态快照连续变更，已跳过非关键写前世界投影并按最新基线继续写作。',
                details: {
                  reason: retryErr instanceof Error ? retryErr.message : String(retryErr),
                },
              };
              gateState.advisoryWarnings.push(degradedWarning);
              attachPreWriteAdvisoryWarnings(initialArtifacts, [degradedWarning]);
              preflightStaleWarnings.push({
                code: 'world-source-changed-degraded',
                message: degradedWarning.message,
                source: 'degraded-query',
              });
            }
          }
          if (worldProjections?.snapshot)
            initialArtifacts['world_state_snapshot'] = worldProjections.snapshot;
          if (worldProjections?.cognition)
            initialArtifacts['cognition_snapshot'] = worldProjections.cognition;
          if (worldProjections?.presence)
            initialArtifacts['presence_signal'] = worldProjections.presence;
        }
        if (preflightStaleWarnings.length > 0) {
          initialArtifacts['world_preflight_warnings'] = preflightStaleWarnings;
        }
        ctx.abort.throwIfAborted();
        const originalProject = (project as unknown as Record<string, unknown>)[
          'native_chapter_project_snapshot'
        ];
        if (
          !originalProject ||
          typeof originalProject !== 'object' ||
          Array.isArray(originalProject)
        ) {
          throw new Error('native-chapter-operation:source-project-unavailable');
        }
        const priorChapters: Array<
          import('@closure/shared-contracts').PiNativeChapterSourceBasis['priorChapters'][number]
        > = [];
        const registered = (
          (
            originalProject as {
              novel?: {
                chapters?: Array<{ id: string; sections?: Array<{ content_file?: string }> }>;
              };
            }
          ).novel?.chapters ?? []
        ).find((chapter) => chapter.id === gateState.landingTarget);
        const relativePath = registered?.sections?.[0]?.content_file;
        if (registered && Array.isArray(registered.sections) && registered.sections.length > 0) {
          if (!relativePath) throw new Error('native-chapter-operation:target-file-unavailable');
          const target = path.resolve(ctx.projectPath, relativePath);
          const relative = path.relative(path.resolve(ctx.projectPath), target);
          if (
            path.isAbsolute(relative) ||
            relative === '..' ||
            relative.startsWith(`..${path.sep}`)
          ) {
            throw new Error('native-chapter-operation:target-file-outside-project');
          }
          const bytes = await readFile(target);
          priorChapters.push({
            chapterId: registered.id,
            relativePath: relative.replace(/\\/g, '/'),
            sha256: createHash('sha256').update(bytes).digest('hex'),
          });
        }
        const sourceBasis: import('@closure/shared-contracts').PiNativeChapterSourceBasis = ctx
          .manualChapter?.basis ?? {
          version: 1,
          project: originalProject as Record<string, unknown>,
          style: styleSource,
          world: worldSource,
          priorChapters,
        };
        initialArtifacts[NATIVE_CHAPTER_SOURCE_BASIS] = sourceBasis;
        if (!ctx.skillExecutor?.prepareChapterOperation) {
          throw new Error('native-chapter-operation:prepare-unavailable');
        }
        await ctx.skillExecutor.prepareChapterOperation(
          ctx.sessionId,
          initialArtifacts,
          control(sourceBasis),
        );
      }
      return {
        continuation: Boolean(gateState.continuation),
        landingTarget: gateState.landingTarget,
      };
    },
  });

  if (!preparedSession) {
    return {
      title: `write_chapter: ${params.episodeId}`,
      output: `Cannot start chapter chain: project.yaml at ${ctx.projectPath} is missing or unreadable.`,
    };
  }
  if (preparedSession.stoppedByBeforeDirector && gateState.earlyBlockedResult) {
    return gateState.earlyBlockedResult;
  }

  const { continuation, landingPlan, landingTarget, executionLanding } = gateState;

  const {
    project,
    initialArtifacts,
    directorPermissionMode,
    directorAutoApplyFlag,
    directorResult,
    pendingSceneGraphPatch,
    pendingPromisePatch,
    beforeDagStart,
    degradedWithoutSceneGraph,
    degradationNotice,
  } = preparedSession;

  const directorMergedMap = directorResult?.infoReleaseMap ?? null;
  const directorEmotionCurve = directorResult?.emotionCurve ?? null;
  const directorStoryDecisionPatch = directorResult?.storyDecisionPatch ?? null;
  const directorDecisionNote = directorResult?.decisionNote ?? null;

  try {
    const episodeOutlines = project.episode_outlines;
    const novelChapters = project.novelChapters;
    const directChapterId = params.chapterId;
    if (landingTarget) {
      initialArtifacts.target_chapter_id = landingTarget;
      initialArtifacts.native_enhanced_chapter_target = {
        chapterId: landingTarget,
        title: landingPlan?.title ?? '',
      };
    }
    if (landingPlan) initialArtifacts.chapter_creation_plan = { ...landingPlan };
    let acceptSkipReason: ChapterAcceptSkipReason | undefined;
    // no-chapter skip 发生时保留链段 runId，便于入口层补产 chapter_accept。
    let acceptSkipRunId: string | undefined;
    const onAccept = (
      snapshot: { runId: string; artifacts: Record<string, unknown> },
      ctx: { nowISO: string },
    ): ChapterAcceptResult => {
      const result = buildChapterAccept(snapshot, {
        nowISO: ctx.nowISO,
        episodeId: params.episodeId,
        ...(episodeOutlines ? { episodeOutlines } : {}),
        ...(novelChapters ? { novelChapters } : {}),
        ...(directChapterId ? { directChapterId } : {}),
      });
      if ('skipReason' in result && result.skipReason === 'no-chapter' && landingPlan) {
        const draft = snapshot.artifacts['draft.initial'] as
          | { text?: unknown; wordCount?: number }
          | undefined;
        if (typeof draft?.text === 'string' && draft.text.trim()) {
          const storyDecisions = buildAcceptStoryDecisions({
            routeDecision: snapshot.artifacts.route_decision as Parameters<
              typeof buildAcceptStoryDecisions
            >[0]['routeDecision'],
            episodeId: params.episodeId,
            runId: snapshot.runId,
            nowISO: ctx.nowISO,
          });
          snapshot.artifacts.chapter_creation_plan = { ...landingPlan };
          return {
            chapterId: landingPlan.stem,
            runId: snapshot.runId,
            candidate: {
              title: landingPlan.title,
              content: autoCreatedChapterFileContent(landingPlan, draft.text),
              ...(draft.wordCount !== undefined ? { wordCount: draft.wordCount } : {}),
            },
            ...(storyDecisions?.length ? { storyDecisions } : {}),
          };
        }
      }
      if ('skipReason' in result) {
        acceptSkipReason = result.skipReason;
        if (result.skipReason === 'no-chapter') acceptSkipRunId = snapshot.runId;
      }
      return result;
    };

    const sessionPermissionMode = getSession(ctx.sessionId)?.permissionMode ?? 'suggest';
    const policy = deriveCheckpointPolicy(sessionPermissionMode);
    const emitChainEvent = ctx.emitChainEvent;
    const postWriteRunOptions = buildChapterChainPostWriteOptions(
      params.postWriteMode,
      preparedSession.project.creativePreferences,
    );
    let summary = await ctx.skillExecutor.runChapterChain(ctx.sessionId, initialArtifacts, {
      requirement: params.episodeId,
      nativeOperation: control(),
      ...(continuation ? { resume: { fromSnapshot: true } } : {}),
      abort: ctx.abort,
      onAccept,
      mode: policy,
      ...postWriteRunOptions,
      ...(emitChainEvent ? { emitChainEvent } : {}),
      ...(beforeDagStart ? { beforeDagStart } : {}),
    });

    // 同项目活动链守卫：他会话持有直接返回 busy；自家 paused 租约按旧停点/改卡/原案自动转 fresh 或 resume。
    const buildActiveChainBusyResult = (s: RunSnapshotSummary): ToolResult => ({
      title: `write_chapter: ${params.episodeId}`,
      output: [
        `status: ${s.status}`,
        `errors: ${s.errors.join('; ')}`,
        '',
        '本章未能开始：项目已有活动章节任务。请查看原任务、保留草稿及当前作者内容问题；运行中等待实际终态，停止需通过实际任务控制。历史检查点不授予续跑或落盘权限。',
      ].join('\n'),
    });
    let discardedLegacyPauseStage: string | null = null;
    if (
      summary.status === 'error' &&
      (summary.errors ?? []).some((e) => e.startsWith(CHAIN_RUN_ACTIVE_ERROR_PREFIX))
    ) {
      const heldBy = parseChainRunActiveHolder(summary.errors);
      if (heldBy !== ctx.sessionId) {
        return buildActiveChainBusyResult(summary);
      }

      const pausedSnapshot = ctx.skillExecutor.getChainSnapshot?.(ctx.sessionId);
      if (isDiscardedLegacyPause(pausedSnapshot)) {
        discardedLegacyPauseStage =
          LEGACY_PAUSE_STAGES_BY_NODE[
            typeof pausedSnapshot?.currentNodeId === 'string' ? pausedSnapshot.currentNodeId : ''
          ] ?? null;
        ctx.skillExecutor.clearChainSnapshot?.(ctx.sessionId);
        logger.info(
          {
            sessionId: ctx.sessionId,
            episodeId: params.episodeId,
            stage: discardedLegacyPauseStage,
            currentNodeId: pausedSnapshot?.currentNodeId,
          },
          'write_chapter: paused chain at retired legacy stage → snapshot discarded + fresh rerun',
        );
      }
      const snapBrief = briefFromChapterBriefInput(pausedSnapshot);
      const nextBrief = params.chapterBrief as ChapterBrief | undefined;
      const briefChanged =
        nextBrief !== undefined &&
        snapBrief !== undefined &&
        stableStringify(nextBrief) !== stableStringify(snapBrief);
      if (discardedLegacyPauseStage === null && briefChanged) {
        ctx.skillExecutor.clearChainSnapshot?.(ctx.sessionId);
        logger.info(
          { sessionId: ctx.sessionId, episodeId: params.episodeId },
          'write_chapter: self-held paused chain + changed chapterBrief → abort snapshot + fresh rerun',
        );
      }
      summary = await ctx.skillExecutor.runChapterChain(ctx.sessionId, initialArtifacts, {
        requirement: params.episodeId,
        nativeOperation: control(),
        abort: ctx.abort,
        onAccept,
        mode: policy,
        ...postWriteRunOptions,
        ...(briefChanged || discardedLegacyPauseStage !== null
          ? {}
          : { resume: { fromSnapshot: true } }),
        ...(emitChainEvent ? { emitChainEvent } : {}),
        ...(beforeDagStart ? { beforeDagStart } : {}),
      });
      if (
        summary.status === 'error' &&
        (summary.errors ?? []).some((e) => e.startsWith(CHAIN_RUN_ACTIVE_ERROR_PREFIX))
      ) {
        return buildActiveChainBusyResult(summary);
      }
    }

    // An escalated content decision is always the current author's decision.
    // Stored participation/trust preferences and mode labels cannot resume,
    // redo, abandon or select an adjudicator recommendation on their behalf.
    const planEscalateAtDispatch = readPlanEscalate(summary);
    const hasBlockFinding = (summary.escalateFindings ?? []).some((f) => f.severity === 'block');
    const adjudicatorSnap =
      summary.routeDecision?.decision === 'escalate_user'
        ? ctx.skillExecutor.getChainSnapshot?.(ctx.sessionId)
        : undefined;
    const compiledBriefForAdjudicator = (adjudicatorSnap?.artifacts?.['chapter_brief'] ??
      initialArtifacts['chapter_brief'] ??
      params.chapterBrief) as ChapterBrief | undefined;
    const compiledContractForAdjudicator =
      typeof adjudicatorSnap?.artifacts?.['scene_execution_contract_markdown'] === 'string'
        ? adjudicatorSnap.artifacts['scene_execution_contract_markdown']
        : typeof initialArtifacts['scene_execution_contract_markdown'] === 'string'
          ? initialArtifacts['scene_execution_contract_markdown']
          : undefined;
    const adjudication =
      summary.routeDecision?.decision === 'escalate_user'
        ? await dispatchAdjudicator(
            summary,
            compiledBriefForAdjudicator,
            ctx,
            initialArtifacts,
            undefined,
            compiledContractForAdjudicator,
            adjudicatorSnap,
          )
        : null;
    // WS-2 / P2-1：planEscalate 阶段尚无正文草稿，绝不再派发正文裁决器（彻底消除 57 步空转），
    // 直接基于 brief-reviewer findings 构造结构化升级卡与方法论提问交回 Leader/作者。
    const planEscalationCard = planEscalateAtDispatch
      ? {
          source: 'brief-reviewer' as const,
          episodeId: params.episodeId,
          summary:
            planEscalateAtDispatch.summary ||
            '写前规划审核发现结构性冲突或硬缺口，需先修正规划再开写。',
          hardFindings: planEscalateAtDispatch.findings.filter((f) => f.severity === 'hard'),
          softFindings: planEscalateAtDispatch.findings.filter((f) => f.severity !== 'hard'),
          methodologyQuestions: planEscalateAtDispatch.findings
            .filter((f) => f.severity === 'hard')
            .slice(0, 4)
            .map(
              (f, idx) =>
                `${idx + 1}. 针对「${f.dimension}」的冲突（${f.note}），作者倾向如何调整本集分场/大纲或设定？`,
            ),
        }
      : null;
    const complianceRedlineDetected = (() => {
      const reason = summary.routeDecision?.reason ?? '';
      const textPool = [
        reason,
        ...(summary.escalateFindings ?? []).map((f) => `${f.location} ${f.explanation} ${f.quote}`),
      ].join(' ');
      return /(?:合规红线|平台合规|敏感词|过审|尺度违规|compliance[_\s-]*redline|audit[_\s-]*rescue|platform[_\s-]*compliance|explicit[_\s-]*content)/i.test(
        textPool,
      );
    })();
    const auditRescueSuggestion =
      complianceRedlineDetected &&
      (summary.routeDecision?.decision === 'escalate_user' || hasBlockFinding)
        ? {
            tool: 'run_audit_rescue' as const,
            chapterId: summary.chapter_accept?.chapterId ?? landingTarget ?? params.chapterId,
            reason:
              '自审环检出平台合规红线或敏感表达风险，建议调用 run_audit_rescue 执行保福利微创转译（先预览后应用）。',
          }
        : null;
    const contentDecisionRequired = Boolean(
      summary.escalatePause ||
        summary.researchSuspension ||
        planEscalateAtDispatch ||
        summary.routeDecision?.decision === 'escalate_user',
    );
    const isEscalatePause = summary.status === 'paused' && summary.escalatePause === true;
    let authorContentDecision: import('../types').AuthorAnswer | undefined;
    if (contentDecisionRequired && executionLanding && ctx.questionChannel) {
      if (ctx.manualChapter) {
        if (
          typeof summary.runId !== 'string' ||
          !summary.runId ||
          !ctx.skillExecutor.publishManualChapterQuestion
        )
          throw new Error('native-manual-chapter-content-checkpoint-unavailable');
        await ctx.skillExecutor.publishManualChapterQuestion({
          author: ctx.manualChapter.author,
          questionId: `chapter-content:${summary.runId}`,
          runId: summary.runId,
          text: '章节核查或审读发现仍需讨论的内容问题。原生检查点与已有候选已经保留；请说明先解决什么，或保留草稿结束本轮。',
          candidates: [{ headline: '保留草稿，先讨论问题' }, { headline: '保留草稿，结束本轮' }],
        });
      }
      authorContentDecision = await ctx.questionChannel.register(
        ctx.sessionId,
        {
          questionId: `chapter-content:${summary.runId}`,
          projectPath: ctx.projectPath,
          createdAt: Date.now(),
          question:
            '章节核查或审读发现仍需讨论的内容问题。原生检查点与已有候选已经保留；请说明先解决什么，或保留草稿结束本轮。',
          candidates: [{ headline: '保留草稿，先讨论问题' }, { headline: '保留草稿，结束本轮' }],
        },
        ctx.abort,
      );
      ctx.abort.throwIfAborted();
    }
    const lines: string[] = [`status: ${summary.status}`];
    if (summary.draftTitle)
      lines.push(`draft: ${summary.draftTitle} (${summary.draftWordCount ?? 0} 字)`);
    if (summary.reviewVerdict) lines.push(`review verdict: ${summary.reviewVerdict}`);
    if (summary.routeDecision) {
      lines.push(`route: ${summary.routeDecision.decision} — ${summary.routeDecision.reason}`);
    }
    if ((summary.errors?.length ?? 0) > 0) lines.push(`errors: ${summary.errors.join('; ')}`);
    if (degradedWithoutSceneGraph && degradationNotice) {
      lines.push('', degradationNotice);
    }
    if (gateState.advisoryWarnings.length > 0) {
      lines.push(
        '',
        `【写前软提示（共 ${gateState.advisoryWarnings.length} 条，未阻断本章生成）】：`,
        ...gateState.advisoryWarnings.map((w) => `  · [${w.code}] ${w.message}`),
      );
    }

    const needsVerificationItems = summary.needsVerification ?? [];
    const needsVerificationTotal = summary.needsVerificationTotal ?? needsVerificationItems.length;
    const needsVerificationRenderable =
      summary.status !== 'failed' &&
      (summary.errors?.length ?? 0) === 0 &&
      needsVerificationItems.length > 0;
    if (needsVerificationRenderable) {
      lines.push('');
      lines.push(
        `【本章 ${needsVerificationTotal} 处建议查证】（真实性维判定超出把握——建议与作者商议后派研究员深查，查证结论经作者审落档，此处仅呈报不自动处理）：`,
      );
      for (const item of needsVerificationItems.slice(0, NEEDS_VERIFICATION_DISPLAY_CAP)) {
        const domain =
          typeof item.subClass === 'string' && item.subClass.trim().length > 0
            ? `（${item.subClass.trim()}）`
            : '';
        const reason = item.explanation ? `——${item.explanation}` : '';
        lines.push(`  · ${truncateQuoteForDisplay(item.quote)}${domain}${reason}`);
      }
      if (needsVerificationTotal > NEEDS_VERIFICATION_DISPLAY_CAP) {
        lines.push(`  · ……其余共 ${needsVerificationTotal} 处。`);
      }
    }

    if (discardedLegacyPauseStage !== null) {
      lines.push('');
      lines.push(
        `【快照迁移】上一条暂停链停在旧 ${discardedLegacyPauseStage} 停点（链流程重排后已退役）——已废弃该快照并按本次任务卡重新开跑本章。`,
      );
    }

    // dogfood R2 #21B：零角色卡回顾行（机械计数 countCharacterCards 单源）。leader 侧雷达行是开写
    // 前主信号；此行是链结算时的兜底可见性——写手本章对人物的把握全凭大纲/集纲转述，作者看到
    // 结算才知道下一章前该建卡。不 block 不重试（轻装档语义保留，A 案已把档位文案收窄）。
    if (countCharacterCards(project.asset_cards) === 0) {
      lines.push(
        `【设定提示】本章写作时项目还没有任何角色卡——写手对人物的把握只能来自大纲与集纲的转述。建议下一章前为出场人物各建一张一句话基础卡（asset_cards_update），提升人物刻画的一致性。`,
      );
    }

    if (summary.compileReport?.overloaded) {
      lines.push(
        `【复杂场景信号】本章任务卡与设定在自动瘦身（收窄状态快照、移出可自查段落）后规模估算仍约 ${summary.compileReport.total} tokens，超过机械警戒线——通常意味着本章场景过多或数据异常膨胀，不是质量问题。建议与作者商议拆章或清理膨胀数据；由人裁决，系统不会自动拦截。`,
      );
    }

    const isPaused = summary.status === 'paused';
    const savedBodyCheckpoint = ctx.skillExecutor.getChainSnapshot?.(ctx.sessionId);
    const preExtractionLanding =
      savedBodyCheckpoint?.runId === summary.runId &&
      savedBodyCheckpoint?.artifacts.native_manual_pre_extraction_landing;
    // A failed derived stage is not a new body review. The branch below still
    // replays the real native landing receipt before reporting a saved body.
    const isStagePause = isPaused && !isEscalatePause && !preExtractionLanding;
    if (isPaused && summary.researchSuspension) {
      const suspension = summary.researchSuspension;
      lines.push('');
      lines.push(
        `【本章挂起——出发核查${suspension.kind === 'research_contradiction' ? '发现任务卡与资料矛盾 / 写前偏离' : '多轮仍未通过'}，本章尚未动笔】`,
      );
      lines.push(...formatResearchSuspensionDetail(suspension));
      lines.push(
        '请核实以上证据后呈给作者决断：① 改任务卡 ② 改设定 ③ 维持原案。原生检查点与完整候选继续保留；本轮不自动跳章、终弃或重跑。' +
          '后续普通作者请求须明确内容意图；历史检查点、参与档位和旧信任设置本身不代表作者批准，也不授予新写入权限。',
      );
      lines.push(...(await markSuspendedChapterInBatch(ctx, params.chapterId, suspension)));
    } else if (isStagePause) {
      const stageLabel =
        summary.pausedStage === 'final'
          ? '终稿'
          : summary.pausedStage === 'draft'
            ? '草稿'
            : summary.pausedStage === 'brief'
              ? 'brief'
              : summary.pausedStage === 'verdict'
                ? '裁决'
                : 'checkpoint';
      if (summary.pausedStage === 'final') {
        const loopCount = summary.reviewSummary?.loopCount ?? 0;
        lines.push(
          `完整候选已保留在终稿检查点（自审环 ${loopCount} 轮${summary.reviewSummary ? `，审读结论 ${summary.reviewSummary.verdict || '（无）'}` : ''}），尚未落盘。后续由普通作者请求讨论、修改或提出准确执行范围。`,
        );
      } else {
        lines.push(
          `链段在 ${stageLabel} 检查点保留草稿，尚未落盘；请通过普通作者请求说明后续内容意图。`,
        );
      }
    }

    const isEscalate = summary.routeDecision?.decision === 'escalate_user';
    if (isEscalate) {
      lines.push('', '审读问题（仅供当前作者决断）：');
      for (const finding of summary.escalateFindings ?? []) {
        lines.push(
          `  · [${finding.severity}] "${finding.quote}"（${finding.location}）—— ${finding.explanation}`,
        );
      }
      if (hasBlockFinding)
        lines.push('BLOCK 硬违规仍需作者处理，任何参与档位或信任设置均不能替代。');
      if (adjudication) {
        lines.push(
          `裁决器参考分析：${adjudication.analysis}`,
          `参考倾向：${adjudication.recommendation} — ${adjudication.recommendationReason || '（无理由）'}`,
        );
        for (const option of adjudication.options)
          lines.push(`  · ${option.label}：${option.reason}`);
      } else lines.push('裁决器参考分析暂不可用；原始问题与候选仍保留，不自动采信或重跑。');
      if (auditRescueSuggestion) {
        lines.push(
          `【一键过审抢救建议】${auditRescueSuggestion.reason}` +
            `${auditRescueSuggestion.chapterId ? `（目标章节：${auditRescueSuggestion.chapterId}）` : ''}`,
        );
      }
    }
    const planEscalateCurrent = readPlanEscalate(summary);
    if (planEscalateCurrent) {
      lines.push(
        '',
        '【规划审核问题（仅供当前作者决断｜基于 brief-reviewer 实证 findings，未运行正文裁决器）】：',
      );
      if (planEscalateCurrent.summary) {
        lines.push(`  摘要：${planEscalateCurrent.summary}`);
      }
      for (const finding of planEscalateCurrent.findings) {
        lines.push(
          `  · [${finding.severity}] ${finding.dimension} — ${finding.note}${finding.grounding ? `（对照：${finding.grounding}）` : ''}`,
        );
      }
      if (planEscalationCard && planEscalationCard.methodologyQuestions.length > 0) {
        lines.push(
          '建议优先向作者确认的规划问题（可先调 scene_graph_update / outline_update 修正后再写章）：',
        );
        for (const q of planEscalationCard.methodologyQuestions) {
          lines.push(`  ${q}`);
        }
      }
    }
    if (contentDecisionRequired)
      lines.push(
        '内容问题与原生检查点已保留；本轮不自动落盘、续跑或选择裁决建议。后续通过普通作者请求讨论或修改。',
      );

    if (summary.derivationStale === true) {
      lines.push(
        '【提取中断】完整正文已保留在原生检查点与草稿档案；未自动补写正文。既有衍生效果可能已发生，请核对原生回执，不会自动重跑。',
      );
      if (summary.errors.length) lines.push(`提取错误：${summary.errors.join('; ')}`);
    }

    const storySyncOutcome = await applyStorySyncFeedback({
      summary,
      ctx,
      permissionMode: directorPermissionMode,
      chapterId: summary.chapter_accept?.chapterId ?? params.chapterId,
      isPaused,
    });

    // Candidate construction is pure. Discussion/readonly never creates even a skeleton.
    let autoCreatedAccept: ChapterAcceptArtifact | undefined;
    let candidateCreatePlan: NonNullable<ReturnType<typeof planAutoCreateChapter>> | undefined =
      landingPlan && summary.chapter_accept?.chapterId === landingPlan.stem
        ? landingPlan
        : undefined;
    if (
      !isPaused &&
      !summary.chapter_accept &&
      acceptSkipReason === 'no-chapter' &&
      summary.draftText !== undefined
    ) {
      const plan = landingPlan;
      const runId = acceptSkipRunId ?? summary.storySync?.runId;
      if (plan && runId) {
        candidateCreatePlan = plan;
        const storyDecisions = buildAcceptStoryDecisions({
          routeDecision: summary.routeDecision,
          episodeId: params.episodeId,
          runId,
          nowISO: new Date().toISOString(),
        });
        autoCreatedAccept = {
          chapterId: plan.stem,
          runId,
          candidate: {
            title: plan.title,
            content: autoCreatedChapterFileContent(plan, summary.draftText),
            ...(summary.draftWordCount !== undefined ? { wordCount: summary.draftWordCount } : {}),
          },
          ...(storyDecisions?.length ? { storyDecisions } : {}),
        };
      }
    }

    const metadata: Record<string, unknown> = {
      summary,
      ...nativeChapterModelMetadata(summary),
      ...(authorContentDecision ? { authorContentDecision } : {}),
      ...(degradedWithoutSceneGraph ? { degradedWithoutSceneGraph: true, degradationNotice } : {}),
      ...(gateState.advisoryWarnings.length > 0
        ? { prewriteAdvisoryWarnings: gateState.advisoryWarnings }
        : {}),
      ...(planEscalationCard ? { planEscalationCard } : {}),
      ...(auditRescueSuggestion ? { auditRescueSuggestion } : {}),
    };
    if (contentDecisionRequired || summary.status === 'error' || summary.status === 'aborted') {
      metadata.type = 'workbench-chapter-draft';
      metadata.candidate = summary.chapter_accept;
      metadata.draftContent = summary.draftText ?? summary.draftContent;
    }
    if (!isStagePause && isEscalate) {
      // route 取（可能 redo 后的）当前 decision——redo 仍 escalate 时 UI 应挂 redo 的 findings。
      metadata.findings = {
        source: 'reader-audit',
        route: summary.routeDecision?.decision ?? 'escalate_user',
        ...(params.chapterId ? { chapterId: params.chapterId } : {}),
        items: summary.escalateFindings ?? [],
      };
    } else if (!isStagePause && planEscalateCurrent) {
      metadata.findings = {
        source: 'plan-review',
        route: 'escalate',
        ...(params.chapterId ? { chapterId: params.chapterId } : {}),
        items: planEscalateCurrent.findings,
      };
    }
    let settleCheckpointTriggered = false;
    if (isStagePause) {
      metadata.type = 'workbench-chapter-draft';
      metadata.chainRunId = summary.runId;
      metadata.stage = summary.pausedStage;
      metadata.draftContent = summary.draftContent;
      metadata.incompleteOutput = summary.incompleteOutput;
      metadata.briefContent = summary.briefContent;
      metadata.readonly = true;
      lines.push('候选已保留在原生章节档案；尚未落盘。历史检查点不授予新的执行权限。');
    } else if (!contentDecisionRequired && (summary.chapter_accept || autoCreatedAccept)) {
      const ca = summary.chapter_accept ?? autoCreatedAccept!;
      metadata.type = 'workbench-chapter-draft';
      metadata.candidate = ca;
      metadata.chainRunId = ca.runId;
      if (executionLanding && author && ctx.skillExecutor.landChapterCandidate) {
        try {
          const landed = await ctx.skillExecutor.landChapterCandidate(
            ctx.sessionId,
            ca,
            author,
            ctx.abort,
            candidateCreatePlan,
            params.episodeId,
          );
          if (
            landed.metadata?.type !== 'workbench-chapter-landed' ||
            landed.metadata.applied !== true
          )
            throw new Error('native-chapter-operation:landing-outcome-unproved');
          Object.assign(metadata, landed.metadata);
          if (summary.candidateTitles && summary.candidateTitles.length > 0) {
            metadata.candidateTitles = summary.candidateTitles;
            await persistCandidateTitlesToProjectYaml(
              ctx.projectPath,
              ca.chapterId,
              summary.candidateTitles,
              ctx.skillExecutor,
            );
          }
          metadata.derivedStatus = summary.status;
          clearSuspensionStreak(ctx.sessionId, params.episodeId);
          lines.push(landed.output);
          settleCheckpointTriggered = true;
          await triggerMilestoneCheckpointBestEffort(ctx, {
            category: 'chapter-settle',
            label: `定稿章节 ${ca.chapterId}${ca.candidate?.title ? `「${ca.candidate.title}」` : ''}`,
            episodeId: params.episodeId,
            chapterId: ca.chapterId,
          });
        } catch (error) {
          metadata.type = 'workbench-chapter-recovery';
          metadata.reason = error instanceof Error ? error.message : String(error);
          metadata.effectStatus = 'unverified';
          lines.push(
            `落盘未能得到完整确认；完整候选与原生检查点已保留，请核对实际文件/回执。不会自动重跑：${metadata.reason}`,
          );
        }
      } else
        lines.push(
          `章节 ${ca.chapterId} 的完整候选已保留，尚未落盘。需要覆盖该目标与实际落盘工具的作者任务授权。`,
        );
    } else if (isEscalate) {
      lines.push(
        `灰区内容问题尚需作者决断；完整候选保留，尚未落盘（${describeAcceptSkip(acceptSkipReason ?? 'no-chapter')}）。`,
      );
    } else if (summary.routeDecision?.decision === 'accept_as_truth') {
      lines.push(
        `warning: accept 未持久化——${describeAcceptSkip(acceptSkipReason ?? 'no-chapter')}。`,
      );
    }

    const contextDrafts: Array<{ field: string; value: unknown }> = [];
    if (directorMergedMap && !directorAutoApplyFlag)
      contextDrafts.push({ field: 'info_release_map', value: directorMergedMap });
    if (directorEmotionCurve && !directorAutoApplyFlag)
      contextDrafts.push({ field: 'emotion_curve', value: directorEmotionCurve });
    if (pendingSceneGraphPatch)
      contextDrafts.push({ field: 'scene_graph', value: pendingSceneGraphPatch });
    if (pendingPromisePatch)
      contextDrafts.push({ field: 'promise_registry', value: pendingPromisePatch });
    if (directorStoryDecisionPatch)
      contextDrafts.push({ field: 'story_decisions', value: directorStoryDecisionPatch });
    if (contextDrafts.length) {
      metadata.contextDrafts = contextDrafts;
      lines.push('附带的规划/设定建议已保留为草稿材料；它们没有通过章节授权自动落盘。');
    }

    if (directorDecisionNote) {
      lines.push('');
      lines.push(directorDecisionNote);
    }

    if (storySyncOutcome) {
      metadata.storySyncDraftDescriptions = storySyncOutcome.patches;
      metadata.storySyncStage = storySyncOutcome.stage;
      lines.push(...storySyncOutcome.lines);
      const settledChapterId =
        summary.chapter_accept?.chapterId ?? autoCreatedAccept?.chapterId ?? params.chapterId;
      try {
        if (storySyncOutcome.stage.state === 'draft') {
          recordPendingStorySyncDraftNotice(ctx.projectPath, {
            episodeId: params.episodeId,
            ...(settledChapterId ? { chapterId: settledChapterId } : {}),
            runId: storySyncOutcome.stage.runId,
            patchCount: storySyncOutcome.patches.length,
            reason: storySyncOutcome.stage.reason ?? 'pending-review',
            recordedAt: Date.now(),
          });
        } else if (storySyncOutcome.stage.state === 'confirmed') {
          clearPendingStorySyncDraftNotice(ctx.projectPath, params.episodeId, settledChapterId);
        }
      } catch {
        // Best-effort pending draft notice (e.g., showcase sandbox or read-only dir).
      }
      if (!settleCheckpointTriggered && storySyncOutcome.stage.state === 'confirmed') {
        settleCheckpointTriggered = true;
        await triggerMilestoneCheckpointBestEffort(ctx, {
          category: 'chapter-settle',
          label: `故事反哺同步 ${settledChapterId ?? params.episodeId}`,
          episodeId: params.episodeId,
          ...(settledChapterId ? { chapterId: settledChapterId } : {}),
        });
      }
    }

    if (summary.archiveIssues && summary.archiveIssues.length > 0) {
      lines.push('');
      lines.push(
        `出发核查发现 ${summary.archiveIssues.length} 条档案议题（设定卡疑似过时或与正文矛盾——核查员只报告不改档案）：`,
      );
      for (const iss of summary.archiveIssues) {
        lines.push(`  · ${iss.card_ref}：${iss.problem}`);
      }
      lines.push('可与我讨论如何处理（改设定卡 / 暂记不理）。');
    }

    // Story 8.4 C2（design §3.3）：storyTime 漂移 warning → leader chat 呈现（3.3 校验议题进 chat
    // 同通道，mirror 上方档案议题形态——tool result → leader 主动提 + 对话解决，不造新通道）。
    // 漂移 = 本章提取的世界状态事件时间落在本章场景时间窗之外（提取误差 / 场景图 storyTime 过时 /
    // 跨章事件误归属，机械层不区分）——守卫只报不判，处理归 leader/用户（核对场景图 / 重提取该章）。
    // 零阻断（warning 不停链已到此处）+ 零噪音（对齐/无数据章 summary 不带空载荷）。
    if (summary.driftWarnings && summary.driftWarnings.length > 0) {
      lines.push('');
      lines.push(
        `发现 ${summary.driftWarnings.length} 处故事时间漂移（本章提取的事件时间落在本章场景时间窗 [${summary.driftWarnings[0].windowMin}, ${summary.driftWarnings[0].windowMax}] 之外）：`,
      );
      for (const w of summary.driftWarnings) {
        lines.push(
          `  · ${w.sliceId}（storyTime ${w.storyTime}，在场景时间窗${w.direction === 'before' ? '之前' : '之后'}）`,
        );
      }
      lines.push('可与我讨论如何处理（核对场景图的故事时间 / 重提取该章世界状态）。');
    }

    // Arc lifecycle post-settle retains unverified history and author diagnostics.
    // 读 summary.arcEmergenceBeats（本章写时声明，arc-emergence-node 透传）→ detectVolumeClosure 关口
    // 判定 → arc-audit-agent 通读大审；独立停滞触发（detectArcStagnation 全量 beats）。产物经
    // record_arc_audit acknowledges historical persistence only. No current
    // machine feedback or decision/adjudicator routing is qualified here.
    // paused 不跑（resume 路径非本 tool 职域，mirror storySync gate）；无 close beat 且无停滞弧 →
    // 零派发零成本（AC2）。graceful 全程（warn + 文案告知，不假 pass 不破链）。
    if (!isPaused) {
      try {
        const arcAuditLines = await runArcAuditPostSettle({
          summary,
          ctx,
          episodeId: params.episodeId,
          episodeOutlines: project.episode_outlines,
          sceneGraph: initialArtifacts['scene_graph'] as SceneGraph | undefined,
          outlinePhases: project.outlinePhases,
          storyUnits: project.outlineV2?.story_units,
        });
        lines.push(...arcAuditLines);
      } catch (error) {
        if (!ctx.abort.aborted) throw error;
        lines.push(...formatArcAuditCancelled('post-settle'));
      }
      // Optional arc cancellation cannot turn a retained chapter/landing
      // receipt into the outer whole-writer error result, or start more work.
      if (ctx.abort.aborted) {
        return { title: `write_chapter: ${params.episodeId}`, output: lines.join('\n'), metadata };
      }

      await writeLintChapterLedger({
        projectPath: ctx.projectPath,
        // #107 R1.1：自动建章的 lint 账也记到补产 stem（draftText 在即有账可记）。
        chapterId:
          summary.chapter_accept?.chapterId ?? autoCreatedAccept?.chapterId ?? params.chapterId,
        text: summary.draftText,
      });
    }

    return {
      title: `write_chapter: ${params.episodeId}`,
      output: lines.join('\n'),
      metadata,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.emitChainEvent?.({
      type: 'chain-node-done',
      data: { nodeId: CHAIN_RUN_SENTINEL_NODE_ID, status: 'error' },
    });
    return {
      title: `write_chapter: ${params.episodeId}`,
      output: `Chapter chain failed: ${message}`,
      metadata: {
        type: 'workbench-chapter-recovery',
        reason: message,
        effectStatus: 'unverified',
        candidate: ctx.skillExecutor.getChainSnapshot?.(ctx.sessionId)?.artifacts.chapter_accept,
        draftContent: (
          ctx.skillExecutor.getChainSnapshot?.(ctx.sessionId)?.artifacts['draft.initial'] as
            | { text?: unknown }
            | undefined
        )?.text,
      },
    };
  }
}
