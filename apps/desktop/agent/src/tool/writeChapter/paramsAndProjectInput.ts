import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  arcRegistrySchema,
  chapterCheckpointProfileSchema,
  outlineDepthAxisSchema,
  sceneSpanBindingSchema,
  type ArcRegistry,
  type ChapterChainProjectInput,
  type ForeshadowMigrationInput,
  type ResolvableChapter,
} from '@closure/shared-contracts';
import { chapterBriefSchema } from '@closure/shared-contracts/agent-tools';
import { transformForeshadowToPromise } from '@closure/shared-contracts/server';
import type { RunSnapshotSummary } from '../../contracts/run';
import { ProjectYamlReadError, readProjectDocumentAssembled } from '../readShardedProjectYaml';
import { logger } from '../../logger';
import { CHAPTER_CHAIN_POST_WRITE_MODES } from '../../nodes/compactChapterChain';
import type { StaticOverviewAnchorsInput } from '../../nodes/world-sim-precheck';
import type { SessionPermissionMode } from '../../runtime/toolPolicy';
import { WRITE_CHAPTER_POST_WRITE_MODE_DESCRIPTION } from '../writeChapterPostWriteSupport';

export const writeChapterParams = z.object({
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
    .describe('可选：显式强制启用完整五维开写前检查（PreWriteReadinessValve）'),
  skipReadinessValve: z
    .boolean()
    .optional()
    .describe('可选：显式豁免扩展开写前检查（AI 首次传 true 须经二次确认挑战）'),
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
  checkpointProfile: chapterCheckpointProfileSchema
    .optional()
    .describe(
      '可选：单章自主度检查点档位（autonomous 默认不暂停；final_review 终稿停靠；brief_and_final 规划与终稿双停靠）',
    ),
});

export interface PlanEscalateRawPayload {
  verdict?: unknown;
  summary?: unknown;
  findings?: unknown;
  loopLabel?: unknown;
}

export interface PlanEscalateFinding {
  dimension: string;
  severity: string;
  grounding: string;
  note: string;
}

export function readPlanEscalate(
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
    try {
      parsed = await readProjectDocumentAssembled(projectPath);
    } catch (err) {
      if (err instanceof ProjectYamlReadError && err.kind === 'non_object' && !err.isShardError) {
        return null;
      }
      const msg =
        err instanceof ProjectYamlReadError && err.kind === 'malformed_yaml'
          ? 'write_chapter: project.yaml malformed yaml'
          : 'write_chapter: project.yaml unreadable';
      logger.warn({ err: err instanceof Error ? err.message : String(err), projectPath }, msg);
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const obj = parsed as Record<string, unknown>;
  const input: LoadedChainProjectInput = {};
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
  ) {
    input.fieldMetadata = obj.field_metadata as Record<string, { version?: number }>;
  }
  (input as unknown as Record<string, unknown>)['native_chapter_project_snapshot'] =
    structuredClone(obj);
  return input;
}
