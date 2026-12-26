import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';
import { buildRelationOpennessLookup } from '../worldSim/actorAgendaRelationGate';
import { buildUndercurrentGeoSoftHints } from '../worldSim/geopoliticsSoftHints';
import {
  ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD,
  PRELOAD_BLOCK_CHAR_QUOTAS,
  resolveSceneChapterIndices,
  resolveSceneLocationIds,
  WORLD_SIM_SCENE_AGENDA_SUBTEXTS_MAX_CHARS,
  WORLD_SIM_UNDERCURRENT_COLLISIONS_MAX_CHARS,
  buildCustomTableEvalSnapshot,
  collectAllStoryUnits,
  composePrioritySections,
  creativeBriefSchema,
  evaluateCardActivationGates,
  isAdultOnlyAssetCard,
  normalizeStoryUnitSixSteps,
  normalizeUnitPhase,
  projectGrowthCurvesForReadContext,
  projectPacingCurveForReadContext,
  resolveCardAtChapter,
  resolveEffectiveCharacterTier,
  resolveEpisodeUnitRef,
  truncateCompactText,
  type PriorityTextSection,
  type ActorAgendaClock,
  type AssetCard,
  type CardSchemaSpec,
  type CausalRipple,
  type ChapterBrief,
  type CreativePreferences,
  type CustomTableEvalSnapshotMap,
  type CustomTableRow,
  type CustomWorldTableDef,
  type DramaticMisalignment,
  type EmotionCurve,
  type EpisodeOutline,
  type FactionWorldClock,
  type GrowthCurve,
  type MicroSpatialActiveLocation,
  type MicroSpatialArrivalTransition,
  type MicroSpatialNearbyCharacter,
  type MicroSpatialNeighbor,
  type MicroSpatialTacticalPacket,
  type NativeReadContext,
  type PacingCurve,
  type PreflightStaleWarning,
  type PromiseEntry,
  type RelationshipGraph,
  type RequiredToolCheckSpec,
  type SceneAgendaSubtextItem,
  type SceneGraph,
  type SceneNode,
  type UndercurrentCollisionItem,
  type WorldPatch,
  type WorldSimAtlasOverlay,
  type WorldSimAutonomyMode,
  type WorldSimulationSheet,
} from '@closure/shared-contracts';
import {
  MICRO_SPATIAL_TACTICAL_PACKET_DEFAULT_MAX_CHARS,
  stripInternalEpistemicStateKeys,
  type TemporalFactLagRecord,
} from '@closure/shared-contracts/agent-tools';
import { extractAtlasBindingTargetId } from '@closure/shared-contracts/server';
import {
  applyStoryPatch,
  cloneJson,
  compareAdjacentSceneTravel,
  estimateConnectionTravel,
  evaluateCondition,
  ownValue,
  readAtlasDocument,
  readNarrativeSpatialExtension,
  readSpatialFogExtension,
  resolveTravelSpeedProfile,
  type AtlasBeliefField,
  type AtlasWorkspace,
  type AuthorityRef,
  type Connection,
  type Entity,
  type HistoryEntry,
  type JsonValue,
  type SpatialFogExtensionV1,
  type SpatialObject,
  type TravelSpeedProfile,
} from '@closure/shared-contracts/atlas';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import {
  compileEpistemicPartitionForGate,
  ensureClosedPrivateCognitionTags,
  extractConflictRumorSubtextCues,
  summarizeCognitionIsolationForGate,
} from './epistemicPreloadBridge';

type CreativeBrief = z.infer<typeof creativeBriefSchema>;

export interface StoryUnitAnchorInfo {
  id?: string;
  title?: string;
  phase_ref?: string;
  estimated_episodes?: number;
  plot_mode?: string;
  line_role?: string;
  six_steps?: {
    incident?: string;
    desire?: string;
    obstacle?: string;
    solution?: string;
    climax_twist?: string;
    harvest_hook?: string;
  } | null;
  functional_cast?: ReadonlyArray<
    | string
    | {
        characterId?: string;
        name?: string;
        functionalRole?: string;
        purpose?: string;
      }
  >;
  // 兼容旧/自由别名
  start_episode_index?: number;
  end_episode_index?: number;
  goal?: string;
  climax?: string;
  six_step_arc?: {
    opening_situation?: string;
    goal_anchor?: string;
    obstacle_escalation?: string;
    turning_point?: string;
    climax_payoff?: string;
    hook_to_next_unit?: string;
  };
}

function collectMergedStoryUnits(
  phases?: ReadonlyArray<{ id?: string; story_units?: ReadonlyArray<StoryUnitAnchorInfo> }>,
  rootUnits?: ReadonlyArray<StoryUnitAnchorInfo>,
): StoryUnitAnchorInfo[] {
  return collectAllStoryUnits({
    phases: phases as
      | ReadonlyArray<{ id?: string; story_units?: ReadonlyArray<Record<string, unknown>> }>
      | undefined,
    story_units: rootUnits as ReadonlyArray<Record<string, unknown>> | undefined,
  }) as unknown as StoryUnitAnchorInfo[];
}

/** 从 creative_brief + outline_v2 + scene_graph.lines + meta + creative_preferences 提取静态全书层锚点与禁忌（入 settings_context，跨章与 Phase1->2 缓存稳定）。 */
export interface StaticOverviewAnchorsInput {
  meta?: { logline?: string; synopsis?: string } | null;
  creativeBrief?: Partial<CreativeBrief> | null;
  creativePreferences?: Partial<CreativePreferences> | null;
  outlineMirror?: {
    central_conflict?: string;
    opening_anchor?: {
      premise_snapshot?: string;
      inciting_conflict?: string;
      protagonist_start_state?: string;
      opening_hook?: string;
    } | null;
    ending_anchor?: {
      finale_snapshot?: string;
      resolution_method?: string;
      protagonist_end_state?: string;
      emotional_aftertaste?: string;
    } | null;
    ending_direction?: string;
  } | null;
  outlineV2?: {
    main_goal?: string;
    central_conflict?: string;
    ending_direction?: string;
    major_turning_points?: ReadonlyArray<{
      type?: string;
      label?: string;
      description?: string;
    }>;
    phases?: ReadonlyArray<{
      id?: string;
      title?: string;
      goal?: string;
      antagonist?: string;
      climax?: string;
      hook?: string;
      estimated_chapters?: number;
      story_units?: ReadonlyArray<StoryUnitAnchorInfo>;
    }>;
    story_units?: ReadonlyArray<StoryUnitAnchorInfo>;
  } | null;
  sceneGraphLines?: ReadonlyArray<{
    id?: string;
    name?: string;
    topology_role?: string;
    mice_type?: string;
    is_main_thread?: boolean;
    convergence_target?: string;
  }> | null;
  arcLedger?: ArcLedgerLike | null;
  arcRegistry?: ArcLedgerLike | null;
}

export interface ArcLedgerBeatLike {
  arcRef?: string;
  arcKind?: string;
  action?: string;
  episodeId?: string;
  episodeIndex?: number;
  summary?: string;
}

export interface ArcLedgerLike {
  beats?: ReadonlyArray<ArcLedgerBeatLike>;
}

const ARC_KIND_LABEL: Record<string, string> = {
  volume: '卷弧',
  unit: '单元弧',
  line: '线弧',
  growth: '成长弧',
};

const ARC_KIND_RANK: Record<string, number> = {
  volume: 0,
  unit: 1,
  line: 2,
  growth: 3,
};

function summarizeArcLedgerProgress(
  ledger: ArcLedgerLike | null | undefined,
  options?: {
    phaseRefs?: readonly string[];
    phaseEpisodeIds?: ReadonlySet<string>;
    mountedEpisodeIds?: ReadonlySet<string>;
    phaseTitles?: ReadonlyMap<string, string>;
    maxEpisodeIndex?: number;
    maxItems?: number;
  },
): { totalArcs: number; totalBeats: number; bullets: string[] } {
  const rawBeats = Array.isArray(ledger?.beats) ? ledger.beats : [];
  const visibleBeats = rawBeats.filter((b) => {
    if (!b || typeof b.arcRef !== 'string' || !b.arcRef.trim()) return false;
    if (
      options?.maxEpisodeIndex !== undefined &&
      typeof b.episodeIndex === 'number' &&
      b.episodeIndex > options.maxEpisodeIndex
    ) {
      return false;
    }
    return true;
  });
  if (visibleBeats.length === 0) return { totalArcs: 0, totalBeats: 0, bullets: [] };

  const phaseRefSet = new Set((options?.phaseRefs ?? []).map((r) => r.trim()).filter(Boolean));
  const filterToScope =
    phaseRefSet.size > 0 ||
    (options?.phaseEpisodeIds !== undefined && options.phaseEpisodeIds.size > 0) ||
    (options?.mountedEpisodeIds !== undefined && options.mountedEpisodeIds.size > 0);

  let relevantKeys: Set<string> | undefined;
  if (filterToScope) {
    relevantKeys = new Set<string>();
    for (const b of visibleBeats) {
      const ref = b.arcRef!.trim();
      const kind = typeof b.arcKind === 'string' && b.arcKind.trim() ? b.arcKind.trim() : 'line';
      const key = `${kind}::${ref}`;
      const epId = typeof b.episodeId === 'string' ? b.episodeId.trim() : '';
      if (
        (kind === 'volume' && phaseRefSet.has(ref)) ||
        (epId && options?.phaseEpisodeIds?.has(epId)) ||
        (epId && options?.mountedEpisodeIds?.has(epId))
      ) {
        relevantKeys.add(key);
      }
    }
  }

  interface ArcGroupAcc {
    arcKind: string;
    arcRef: string;
    advanceCount: number;
    closed: boolean;
    latestIndex?: number;
    latestSummary?: string;
    beatCount: number;
  }
  const groups = new Map<string, ArcGroupAcc>();
  let scopedBeatCount = 0;
  for (const b of visibleBeats) {
    const ref = b.arcRef!.trim();
    const kind = typeof b.arcKind === 'string' && b.arcKind.trim() ? b.arcKind.trim() : 'line';
    const key = `${kind}::${ref}`;
    if (relevantKeys && !relevantKeys.has(key)) continue;
    scopedBeatCount += 1;
    let acc = groups.get(key);
    if (!acc) {
      acc = { arcKind: kind, arcRef: ref, advanceCount: 0, closed: false, beatCount: 0 };
      groups.set(key, acc);
    }
    acc.beatCount += 1;
    if (b.action === 'close') {
      acc.closed = true;
    } else {
      acc.advanceCount += 1;
    }
    const idx =
      typeof b.episodeIndex === 'number' && Number.isFinite(b.episodeIndex)
        ? b.episodeIndex
        : undefined;
    if (idx !== undefined && (acc.latestIndex === undefined || idx >= acc.latestIndex)) {
      acc.latestIndex = idx;
      if (typeof b.summary === 'string' && b.summary.trim()) {
        acc.latestSummary = b.summary.trim();
      }
    } else if (!acc.latestSummary && typeof b.summary === 'string' && b.summary.trim()) {
      acc.latestSummary = b.summary.trim();
    }
  }

  const ordered = [...groups.values()].sort((a, b) => {
    const rankDiff = (ARC_KIND_RANK[a.arcKind] ?? 9) - (ARC_KIND_RANK[b.arcKind] ?? 9);
    if (rankDiff !== 0) return rankDiff;
    return (b.latestIndex ?? -1) - (a.latestIndex ?? -1);
  });
  const maxItems = options?.maxItems ?? 8;
  const bullets = ordered.slice(0, maxItems).map((g) => {
    const kindLabel = ARC_KIND_LABEL[g.arcKind] ?? g.arcKind;
    const mappedTitle = options?.phaseTitles?.get(g.arcRef);
    const label = mappedTitle ? `${mappedTitle}(${g.arcRef})` : g.arcRef;
    const statusLabel = g.closed ? '已闭合' : '推进中';
    const latestLabel = typeof g.latestIndex === 'number' ? `，最新第 ${g.latestIndex + 1} 集` : '';
    const sumLabel = g.latestSummary ? `：${truncateCompactText(g.latestSummary, 50)}` : '';
    return `  * [${kindLabel}] ${label}：${statusLabel}（推进 ${g.advanceCount} 拍${latestLabel}${sumLabel}）`;
  });
  return { totalArcs: ordered.length, totalBeats: scopedBeatCount, bullets };
}

const STATIC_PYRAMID_CHAR_CAP = 3600;

export function buildStaticOverviewAnchorsSection(input: StaticOverviewAnchorsInput): string {
  const lines: string[] = [];

  const logline = input.meta?.logline?.trim();
  const synopsis = input.meta?.synopsis?.trim();
  if (logline) lines.push(`- 全书一句话梗概（logline）：${logline}`);
  if (synopsis) lines.push(`- 全书简介（synopsis）：${truncateCompactText(synopsis, 360)}`);

  const cb = input.creativeBrief;
  if (cb) {
    if (Array.isArray(cb.commitments) && cb.commitments.length > 0) {
      const formatted = cb.commitments
        .filter((c) => c && c.type && c.content)
        .slice(0, 8)
        .map((c) => `[${c.type}] ${c.content}`)
        .join('；');
      if (formatted) lines.push(`- 核心创作承诺（commitments）：${formatted}`);
    }
    if (Array.isArray(cb.taboos) && cb.taboos.length > 0) {
      const clean = cb.taboos.map((t) => String(t).trim()).filter(Boolean);
      if (clean.length > 0) lines.push(`- 全书硬禁忌（taboos）：${clean.join('；')}`);
    }
    if (Array.isArray(cb.userConstraints) && cb.userConstraints.length > 0) {
      const clean = cb.userConstraints.map((u) => String(u).trim()).filter(Boolean);
      if (clean.length > 0) lines.push(`- 作者硬约束（userConstraints）：${clean.join('；')}`);
    }
  }

  const note = input.creativePreferences?.note?.trim();
  if (note) {
    lines.push(`- 创作深度与风格备注：${truncateCompactText(note, 300)}`);
  }

  const mirror = input.outlineMirror;
  if (mirror) {
    const mirrorParts: string[] = [];
    if (mirror.central_conflict?.trim())
      mirrorParts.push(`主线核心冲突：${mirror.central_conflict.trim()}`);
    const oa = mirror.opening_anchor;
    if (oa) {
      const bits = [
        oa.premise_snapshot ? `开篇处境=${oa.premise_snapshot}` : '',
        oa.inciting_conflict ? `起始困局=${oa.inciting_conflict}` : '',
        oa.protagonist_start_state ? `主角初态=${oa.protagonist_start_state}` : '',
        oa.opening_hook ? `黄金钩子=${oa.opening_hook}` : '',
      ].filter(Boolean);
      if (bits.length > 0) mirrorParts.push(`开篇四格(${bits.join(' / ')})`);
    }
    const ea = mirror.ending_anchor;
    if (ea) {
      const bits = [
        ea.finale_snapshot ? `终局图景=${ea.finale_snapshot}` : '',
        ea.resolution_method ? `破局方式=${ea.resolution_method}` : '',
        ea.protagonist_end_state ? `主角终蜕=${ea.protagonist_end_state}` : '',
        ea.emotional_aftertaste ? `收尾余味=${ea.emotional_aftertaste}` : '',
      ].filter(Boolean);
      if (bits.length > 0) mirrorParts.push(`结局四格(${bits.join(' / ')})`);
    }
    if (mirror.ending_direction?.trim()) {
      mirrorParts.push(`结局走向：${mirror.ending_direction.trim()}`);
    }
    if (mirrorParts.length > 0) {
      lines.push(`- 首尾镜像总锚点：${mirrorParts.join('；')}`);
    }
  }

  const outlineV2 = input.outlineV2;
  let hasPyramidOverview = false;
  if (outlineV2) {
    if (outlineV2.main_goal?.trim()) {
      hasPyramidOverview = true;
      lines.push(
        `- 全书总目标（main_goal）：${truncateCompactText(outlineV2.main_goal.trim(), 240)}`,
      );
    }
    if (
      Array.isArray(outlineV2.major_turning_points) &&
      outlineV2.major_turning_points.length > 0
    ) {
      const tpFormatted = outlineV2.major_turning_points
        .filter((tp) => tp && (tp.label?.trim() || tp.description?.trim()))
        .slice(0, 12)
        .map((tp) => {
          const typeTag = tp.type?.trim() ? `[${tp.type.trim()}] ` : '';
          const label = tp.label?.trim() ?? '';
          const desc = tp.description?.trim()
            ? `：${truncateCompactText(tp.description.trim(), 60)}`
            : '';
          return `${typeTag}${label}${desc}`;
        });
      if (tpFormatted.length > 0) {
        hasPyramidOverview = true;
        lines.push(`- 全书主要转折点（major_turning_points）：${tpFormatted.join('；')}`);
      }
    }
    if (Array.isArray(outlineV2.phases) && outlineV2.phases.length > 0) {
      const validPhases = outlineV2.phases.filter(
        (p) => p && (p.title?.trim() || p.id?.trim() || p.goal?.trim()),
      );
      if (validPhases.length > 0) {
        hasPyramidOverview = true;
        const shown = validPhases.slice(0, 24);
        lines.push(
          `- 全书分卷鸟瞰目录（卷名 | 目标 | 阻力 | 高潮，共 ${validPhases.length} 卷）：`,
        );
        for (let i = 0; i < shown.length; i += 1) {
          const p = shown[i]!;
          const title = p.title?.trim() || p.id?.trim() || `第${i + 1}卷`;
          const goal = p.goal?.trim() ? truncateCompactText(p.goal.trim(), 80) : '—';
          const ant = p.antagonist?.trim() ? truncateCompactText(p.antagonist.trim(), 60) : '—';
          const climax = p.climax?.trim() ? truncateCompactText(p.climax.trim(), 70) : '—';
          lines.push(`  * ${title} | ${goal} | ${ant} | ${climax}`);
        }
        if (validPhases.length > shown.length) {
          lines.push(`  * …（其余 ${validPhases.length - shown.length} 卷已省略）`);
        }
      }
    }
    const allOutlineUnits = collectMergedStoryUnits(outlineV2.phases, outlineV2.story_units);
    if (allOutlineUnits.length > 0) {
      const validUnits = allOutlineUnits.filter((u) => {
        const steps = u.six_steps ?? normalizeStoryUnitSixSteps(u);
        return Boolean(
          u && (u.title?.trim() || u.id?.trim() || steps?.desire?.trim() || u.goal?.trim()),
        );
      });
      if (validUnits.length > 0) {
        hasPyramidOverview = true;
        const shownUnits = validUnits.slice(0, 20);
        lines.push(
          `- 全书中观剧情单元目录（story_units，3–10 集六步微弧，共 ${validUnits.length} 个单元）：`,
        );
        for (let i = 0; i < shownUnits.length; i += 1) {
          const u = shownUnits[i]!;
          const steps = u.six_steps ?? normalizeStoryUnitSixSteps(u);
          const title = u.title?.trim() || u.id?.trim() || `单元${i + 1}`;
          const span =
            typeof u.start_episode_index === 'number' && typeof u.end_episode_index === 'number'
              ? `[第${u.start_episode_index + 1}~${u.end_episode_index + 1}集] `
              : typeof u.estimated_episodes === 'number'
                ? `[约${u.estimated_episodes}集] `
                : '';
          const modeTag = u.plot_mode?.trim() ? `(${u.plot_mode.trim()}) ` : '';
          const goal = steps?.desire?.trim() || u.goal?.trim() || '—';
          const climax = steps?.climax_twist?.trim() || u.climax?.trim() || '—';
          lines.push(
            `  * ${span}${modeTag}${title} | 目标=${truncateCompactText(goal, 70)} | 兑现=${truncateCompactText(climax, 70)}`,
          );
        }
        if (validUnits.length > shownUnits.length) {
          lines.push(`  * …（其余 ${validUnits.length - shownUnits.length} 个剧情单元已省略）`);
        }
      }
    }
  }

  const sgLines = Array.isArray(input.sceneGraphLines)
    ? input.sceneGraphLines.filter((l) => l && (l.name?.trim() || l.id?.trim()))
    : [];
  if (sgLines.length > 0) {
    hasPyramidOverview = true;
    const shownLines = sgLines.slice(0, 16);
    lines.push(`- 全书故事线总览（scene_graph.lines，共 ${sgLines.length} 条）：`);
    for (const l of shownLines) {
      const name = l.name?.trim() || l.id?.trim() || '未命名故事线';
      const tags = [
        l.topology_role?.trim() || 'converging',
        l.mice_type?.trim(),
        l.is_main_thread ? '主线' : undefined,
      ].filter(Boolean);
      lines.push(`  * ${name} [${tags.join(' · ')}]`);
    }
    if (sgLines.length > shownLines.length) {
      lines.push(`  * …（其余 ${sgLines.length - shownLines.length} 条故事线已省略）`);
    }
  }

  const arcLedger = input.arcLedger ?? input.arcRegistry;
  if (arcLedger && Array.isArray(arcLedger.beats) && arcLedger.beats.length > 0) {
    const phaseTitles = new Map<string, string>();
    for (const p of outlineV2?.phases ?? []) {
      if (p?.id?.trim() && p.title?.trim()) phaseTitles.set(p.id.trim(), p.title.trim());
    }
    const arcSummary = summarizeArcLedgerProgress(arcLedger, { phaseTitles, maxItems: 10 });
    if (arcSummary.bullets.length > 0) {
      hasPyramidOverview = true;
      lines.push(
        `- 全书故事弧账本进度摘要（arc_ledger，共 ${arcSummary.totalArcs} 条弧 / ${arcSummary.totalBeats} 个节拍）：`,
      );
      lines.push(...arcSummary.bullets);
    }
  }

  if (lines.length === 0) return '';
  return truncateCompactText(
    `【全书总览锚点与全局禁忌】\n${lines.join('\n')}`,
    hasPyramidOverview ? STATIC_PYRAMID_CHAR_CAP : PRELOAD_BLOCK_CHAR_QUOTAS.staticOverviewAnchors,
  );
}

export interface EpisodeAnchorPhaseInfo {
  id?: string;
  title?: string;
  goal?: string;
  antagonist?: string;
  climax?: string;
  hook?: string;
  estimated_chapters?: number;
  story_units?: ReadonlyArray<StoryUnitAnchorInfo>;
}

export interface PriorSpanSynopsisAnchor {
  sceneId: string;
  sceneTitle?: string;
  chapterId?: string;
  chapterTitle?: string;
  episodeId?: string;
  synopsis: string;
}

export const EPISODE_DIRECTORY_FULL_THRESHOLD = 25;
export const EPISODE_DIRECTORY_WINDOW_RADIUS = 5;
export const STRUCTURAL_NO_SPOILER_AND_COGNITION_DIRECTIVE =
  '【结构禁抢令 & 角色认知隔离令】后续集纲仅用于埋线与章末留钩控制，严禁提前透支核心转折，且正文内角色严守当前章认知边界！';

function resolveVolumePacingStageLabel(pos1Based: number, total: number): string {
  if (total <= 1) return '卷首立局';
  if (total === 2) return pos1Based === 1 ? '卷首立局' : '卷尾留钩';
  if (total === 3) {
    if (pos1Based === 1) return '卷首立局';
    if (pos1Based === 2) return '卷中升温';
    return '卷末高潮';
  }
  if (pos1Based >= total) return '卷尾留钩';
  if (pos1Based >= Math.ceil(total * 0.8)) return '卷末高潮';
  if (pos1Based <= Math.max(1, Math.floor(total * 0.25))) return '卷首立局';
  return '卷中升温';
}

function formatEpisodeOutlineBullets(ep: EpisodeOutline, prefix = ''): string[] {
  const out: string[] = [];
  const resolvedUnitId =
    resolveEpisodeUnitRef(ep as EpisodeOutline & { story_unit_id?: unknown }) ?? '';
  const resolvedUnitPhase = normalizeUnitPhase(ep.unit_phase) ?? ep.unit_phase?.trim() ?? '';
  if (resolvedUnitId || resolvedUnitPhase) {
    const unitParts = [
      resolvedUnitId ? `所属单元=${resolvedUnitId}` : '',
      resolvedUnitPhase ? `单元节拍=${resolvedUnitPhase}` : '',
    ].filter(Boolean);
    out.push(`${prefix}单元坐标：${unitParts.join(' · ')}`);
  }
  const chain = ep.conflict_chain;
  if (chain) {
    const chainParts = [
      chain.inciting_cause?.trim() ? `动因=${chain.inciting_cause.trim()}` : '',
      chain.obstacle_escalation?.trim() ? `阻碍=${chain.obstacle_escalation.trim()}` : '',
      chain.solution_means?.trim() ? `破局=${chain.solution_means.trim()}` : '',
      chain.twist_type?.trim() ? `转折=${chain.twist_type.trim()}` : '',
      chain.payoff_settlement?.trim() ? `结算=${chain.payoff_settlement.trim()}` : '',
    ].filter(Boolean);
    if (chainParts.length > 0) {
      out.push(`${prefix}四因冲突链：${chainParts.join(' | ')}`);
    }
  }
  if (ep.purpose?.trim()) out.push(`${prefix}本集意图：${ep.purpose.trim()}`);
  if (ep.summary?.trim())
    out.push(`${prefix}本集梗概：${truncateCompactText(ep.summary.trim(), 280)}`);
  if (ep.core_event?.trim()) out.push(`${prefix}本集核心事件：${ep.core_event.trim()}`);
  if (ep.hook?.trim()) out.push(`${prefix}本集章末钩子：${ep.hook.trim()}`);
  if (Array.isArray(ep.foreshadowing) && ep.foreshadowing.length > 0) {
    out.push(`${prefix}集纲埋线提示：${ep.foreshadowing.slice(0, 6).join('；')}`);
  }
  if (Array.isArray(ep.payoffs) && ep.payoffs.length > 0) {
    out.push(`${prefix}集纲兑现提示：${ep.payoffs.slice(0, 6).join('；')}`);
  }
  return out;
}

function buildSlidingVolumeDirectoryLines(
  phaseEpisodes: readonly EpisodeOutline[],
  activeEpisodeIds: ReadonlySet<string>,
): string[] {
  const total = phaseEpisodes.length;
  if (total === 0) return [];
  const activeIndices: number[] = [];
  for (let i = 0; i < total; i += 1) {
    if (activeEpisodeIds.has(phaseEpisodes[i]!.id)) activeIndices.push(i);
  }
  const minActive = activeIndices.length > 0 ? activeIndices[0]! : 0;
  const maxActive = activeIndices.length > 0 ? activeIndices[activeIndices.length - 1]! : 0;

  const keep = new Set<number>();
  if (total <= EPISODE_DIRECTORY_FULL_THRESHOLD) {
    for (let i = 0; i < total; i += 1) keep.add(i);
  } else {
    keep.add(0);
    keep.add(total - 1);
    const winStart = Math.max(0, minActive - EPISODE_DIRECTORY_WINDOW_RADIUS);
    const winEnd = Math.min(total - 1, maxActive + EPISODE_DIRECTORY_WINDOW_RADIUS);
    for (let i = winStart; i <= winEnd; i += 1) keep.add(i);
  }

  const lines: string[] = [];
  let gapStart: number | null = null;
  const flushGap = (endInclusive: number) => {
    if (gapStart === null) return;
    const count = endInclusive - gapStart + 1;
    lines.push(
      `  * …（已折叠第 ${gapStart + 1}~${endInclusive + 1} 集，共 ${count} 集远端集纲，可按需用 inspect_plot / read_chapters 查阅）`,
    );
    gapStart = null;
  };

  for (let i = 0; i < total; i += 1) {
    if (!keep.has(i)) {
      if (gapStart === null) gapStart = i;
      continue;
    }
    flushGap(i - 1);
    const ep = phaseEpisodes[i]!;
    const mark = activeEpisodeIds.has(ep.id) ? '★当前' : `第${i + 1}集`;
    const core = ep.core_event?.trim()
      ? `：${truncateCompactText(ep.core_event.trim(), 56)}`
      : ep.summary?.trim()
        ? `：${truncateCompactText(ep.summary.trim(), 56)}`
        : '';
    lines.push(`  * [${mark}] ${ep.title}${core}`);
  }
  flushGap(total - 1);
  return lines;
}

/** 构造本集级动态总览/镜像/M:N 情节金字塔（入 chapterTask preloadedSections.episodeAnchors，绝不进 settings_context）。 */
export function buildEpisodeAnchorsSection(input: {
  episode?: EpisodeOutline;
  episodes?: readonly EpisodeOutline[];
  allEpisodes?: readonly EpisodeOutline[];
  outlinePhases?: readonly EpisodeAnchorPhaseInfo[];
  storyUnits?: readonly StoryUnitAnchorInfo[];
  sceneGraph?: SceneGraph;
  chapterScenes?: readonly SceneNode[];
  priorSpanSynopses?: readonly PriorSpanSynopsisAnchor[];
  creativePreferences?: Partial<CreativePreferences> | null;
  creativeBrief?: Partial<CreativeBrief> | null;
  outlineMirror?: StaticOverviewAnchorsInput['outlineMirror'];
  targetOrdinal?: number;
  totalEpisodes?: number;
  pinnedCardIds?: readonly string[];
  assetCards?: readonly AssetCard[];
  authorActiveSettingsText?: string;
  arcLedger?: ArcLedgerLike | null;
  arcRegistry?: ArcLedgerLike | null;
}): string | undefined {
  const lines: string[] = [];
  const mountedEpisodes: EpisodeOutline[] = [];
  const seenMountedIds = new Set<string>();
  for (const ep of [...(input.episodes ?? []), ...(input.episode ? [input.episode] : [])]) {
    if (!ep || seenMountedIds.has(ep.id)) continue;
    seenMountedIds.add(ep.id);
    mountedEpisodes.push(ep);
  }
  const activeEpisodeIds = new Set(mountedEpisodes.map((e) => e.id));

  const sortedAllEpisodes = Array.isArray(input.allEpisodes)
    ? [...input.allEpisodes].sort((a, b) => a.index - b.index)
    : [];
  const orderedPhaseRefs: string[] = [];
  for (const ep of mountedEpisodes) {
    const ref = typeof ep.phase_ref === 'string' ? ep.phase_ref.trim() : '';
    if (ref && !orderedPhaseRefs.includes(ref)) {
      orderedPhaseRefs.push(ref);
    }
  }
  const primaryPhaseRef = orderedPhaseRefs[0];
  const phases = Array.isArray(input.outlinePhases) ? input.outlinePhases : [];
  const matchedPhaseIndex = primaryPhaseRef
    ? phases.findIndex((p) => p.id === primaryPhaseRef)
    : -1;
  const currentPhase = matchedPhaseIndex >= 0 ? phases[matchedPhaseIndex] : undefined;
  const phaseEpisodes =
    primaryPhaseRef && sortedAllEpisodes.length > 0
      ? sortedAllEpisodes.filter((ep) => ep.phase_ref === primaryPhaseRef)
      : sortedAllEpisodes.length > 1
        ? sortedAllEpisodes
        : [];

  // Pass 1: tighten verbose text strings
  // 1. 多维位置与节奏坐标
  const bookTotal =
    input.totalEpisodes ?? (sortedAllEpisodes.length > 0 ? sortedAllEpisodes.length : undefined);
  const coordParts: string[] = [];
  if (typeof input.targetOrdinal === 'number' && typeof bookTotal === 'number' && bookTotal > 0) {
    const startNo = input.targetOrdinal + 1;
    const pct = Math.min(100, Math.round((startNo / bookTotal) * 100));
    coordParts.push(
      mountedEpisodes.length > 1
        ? `全书第 ${startNo}~${Math.min(bookTotal, startNo + mountedEpisodes.length - 1)}/${bookTotal} 集（${pct}%）`
        : `全书第 ${startNo}/${bookTotal} 章（${pct}%）`,
    );
  }
  if (currentPhase && phaseEpisodes.length > 0 && mountedEpisodes.length > 0) {
    const posIdx = phaseEpisodes.findIndex((ep) => activeEpisodeIds.has(ep.id));
    if (posIdx >= 0) {
      const stage = resolveVolumePacingStageLabel(posIdx + 1, phaseEpisodes.length);
      const volNum =
        matchedPhaseIndex >= 0
          ? `第 ${matchedPhaseIndex + 1} 卷`
          : currentPhase.title || currentPhase.id || '当前卷';
      coordParts.push(`所属 ${volNum} 第 ${posIdx + 1}/${phaseEpisodes.length} 章 [${stage}]`);
    }
  }
  for (const auxPhaseRef of orderedPhaseRefs.slice(1)) {
    const auxMatchedIndex = phases.findIndex((p) => p.id === auxPhaseRef);
    const auxPhase = auxMatchedIndex >= 0 ? phases[auxMatchedIndex] : undefined;
    const auxPhaseEpisodes =
      sortedAllEpisodes.length > 0
        ? sortedAllEpisodes.filter((ep) => ep.phase_ref === auxPhaseRef)
        : [];
    const auxPosIdx = auxPhaseEpisodes.findIndex((ep) => activeEpisodeIds.has(ep.id));
    const auxVolNum =
      auxMatchedIndex >= 0
        ? `第 ${auxMatchedIndex + 1} 卷`
        : auxPhase?.title || auxPhase?.id || auxPhaseRef;
    if (auxPosIdx >= 0 && auxPhaseEpisodes.length > 0) {
      const auxStage = resolveVolumePacingStageLabel(auxPosIdx + 1, auxPhaseEpisodes.length);
      coordParts.push(
        `跨卷辅坐标：${auxVolNum} 第 ${auxPosIdx + 1}/${auxPhaseEpisodes.length} 章 [${auxStage}]`,
      );
    } else {
      coordParts.push(`跨卷辅坐标：${auxVolNum}（${auxPhaseRef}）`);
    }
  }
  const chapterLineTags = new Set<string>();
  for (const sc of input.chapterScenes ?? []) {
    for (const tag of sc.lineTags ?? []) chapterLineTags.add(tag);
  }
  if (chapterLineTags.size > 0) {
    const lineNameById = new Map((input.sceneGraph?.lines ?? []).map((l) => [l.id, l.name]));
    const intersectingNames = [...chapterLineTags].map((id) => lineNameById.get(id) ?? id);
    coordParts.push(`交汇故事线：${intersectingNames.join('、')}`);
  }
  const coordLine =
    coordParts.length > 0 ? `- 多维位置与节奏坐标：${coordParts.join(' · ')}` : undefined;

  // 2. 当前卷完整档案（goal / antagonist / climax / hook）+ 跨卷辅助卷档案 + 本卷 arc_ledger 进度摘要
  if (currentPhase) {
    const volTitle = currentPhase.title?.trim() || currentPhase.id?.trim() || '当前卷';
    const fields = [
      `目标=${currentPhase.goal?.trim() || '未填'}`,
      `阻力=${currentPhase.antagonist?.trim() || '未填'}`,
      `高潮=${currentPhase.climax?.trim() || '未填'}`,
      `卷末钩子=${currentPhase.hook?.trim() || '未填'}`,
    ];
    lines.push(`- 当前卷完整档案（${volTitle}）：${fields.join(' | ')}`);
  }
  for (const auxPhaseRef of orderedPhaseRefs.slice(1)) {
    const auxPhase = phases.find((p) => p.id === auxPhaseRef);
    if (!auxPhase) continue;
    const auxTitle = auxPhase.title?.trim() || auxPhase.id?.trim() || auxPhaseRef;
    const fields = [
      `目标=${auxPhase.goal?.trim() || '未填'}`,
      `阻力=${auxPhase.antagonist?.trim() || '未填'}`,
      `高潮=${auxPhase.climax?.trim() || '未填'}`,
      `卷末钩子=${auxPhase.hook?.trim() || '未填'}`,
    ];
    lines.push(`- 跨卷辅卷档案（${auxTitle}）：${fields.join(' | ')}`);
  }
  const arcLedger = input.arcLedger ?? input.arcRegistry;
  if (arcLedger && Array.isArray(arcLedger.beats) && arcLedger.beats.length > 0) {
    const orderedPhaseSet = new Set(orderedPhaseRefs);
    const phaseEpisodeIds = new Set<string>(activeEpisodeIds);
    for (const ep of sortedAllEpisodes) {
      if (typeof ep.phase_ref === 'string' && orderedPhaseSet.has(ep.phase_ref.trim())) {
        phaseEpisodeIds.add(ep.id);
      }
    }
    const phaseTitles = new Map<string, string>();
    for (const p of phases) {
      if (p?.id?.trim() && p.title?.trim()) phaseTitles.set(p.id.trim(), p.title.trim());
    }
    const arcSummary = summarizeArcLedgerProgress(arcLedger, {
      phaseRefs: orderedPhaseRefs,
      phaseEpisodeIds,
      mountedEpisodeIds: activeEpisodeIds,
      phaseTitles,
      maxItems: 8,
    });
    if (arcSummary.bullets.length > 0) {
      lines.push(`- 本卷故事弧进度摘要（arc_ledger，${arcSummary.totalArcs} 条相关弧）：`);
      lines.push(...arcSummary.bullets);
    }
  }

  // 2b. 当前活跃中观剧情单元（story_unit 六步微弧坐标）
  const phaseEmbeddedUnits = collectMergedStoryUnits(phases, input.storyUnits);
  if (phaseEmbeddedUnits.length > 0 && mountedEpisodes.length > 0) {
    const matchedUnits = phaseEmbeddedUnits.filter((u) => {
      if (!u) return false;
      for (const ep of mountedEpisodes) {
        const epUnitId =
          resolveEpisodeUnitRef(ep as EpisodeOutline & { story_unit_id?: unknown }) ?? '';
        if (epUnitId && u.id?.trim() === epUnitId) return true;
        if (
          typeof u.start_episode_index === 'number' &&
          typeof u.end_episode_index === 'number' &&
          ep.index >= u.start_episode_index &&
          ep.index <= u.end_episode_index
        ) {
          return true;
        }
      }
      return false;
    });
    for (const unit of matchedUnits.slice(0, 2)) {
      const unitTitle = unit.title?.trim() || unit.id?.trim() || '当前剧情单元';
      const steps = unit.six_steps ?? normalizeStoryUnitSixSteps(unit);
      const stepParts = [
        unit.plot_mode?.trim() ? `模式=${unit.plot_mode.trim()}` : '',
        steps?.incident?.trim() ? `起因=${steps.incident.trim()}` : '',
        steps?.desire?.trim() || unit.goal?.trim()
          ? `目标=${steps?.desire?.trim() || unit.goal?.trim()}`
          : '',
        steps?.obstacle?.trim() ? `递进阻力=${steps.obstacle.trim()}` : '',
        steps?.solution?.trim() ? `破局方法=${steps.solution.trim()}` : '',
        steps?.climax_twist?.trim() || unit.climax?.trim()
          ? `高潮转折=${steps?.climax_twist?.trim() || unit.climax?.trim()}`
          : '',
        steps?.harvest_hook?.trim() ? `收获尾钩=${steps.harvest_hook.trim()}` : '',
      ].filter(Boolean);
      if (stepParts.length > 0) {
        lines.push(`- 当前中观剧情单元（${unitTitle}）：${stepParts.join(' | ')}`);
      }
    }
  }

  if (mountedEpisodes.length === 1) {
    for (const bullet of formatEpisodeOutlineBullets(mountedEpisodes[0]!, '- ')) {
      lines.push(bullet);
    }
  } else if (mountedEpisodes.length > 1) {
    lines.push(`- 本章挂载细纲（M:N 合章，共 ${mountedEpisodes.length} 条）：`);
    for (let i = 0; i < mountedEpisodes.length; i += 1) {
      const ep = mountedEpisodes[i]!;
      lines.push(`  * [${i + 1}] ${ep.title}（${ep.id}）`);
      for (const bullet of formatEpisodeOutlineBullets(ep, '    - ')) {
        lines.push(bullet);
      }
    }
  }

  if (Array.isArray(input.priorSpanSynopses) && input.priorSpanSynopses.length > 0) {
    lines.push('- 跨章长场前序衔接锚（延续前序已写段脉络）：');
    for (const span of input.priorSpanSynopses.slice(0, 6)) {
      const sceneLabel = span.sceneTitle?.trim()
        ? `${span.sceneTitle.trim()}(${span.sceneId})`
        : span.sceneId;
      const sourceLabel =
        span.chapterTitle?.trim() || span.chapterId?.trim() || span.episodeId?.trim() || '前序章节';
      lines.push(
        `  * 场「${sceneLabel}」承接自「${sourceLabel}」：${truncateCompactText(span.synopsis.trim(), 160)}`,
      );
    }
  }

  const mirror = input.outlineMirror;
  if (typeof input.targetOrdinal === 'number') {
    const isOpeningZone = input.targetOrdinal >= 0 && input.targetOrdinal <= 2;
    const isEndingZone =
      typeof input.totalEpisodes === 'number' &&
      input.totalEpisodes > 0 &&
      input.targetOrdinal >= input.totalEpisodes - 2;
    if (isOpeningZone) {
      const oa = mirror?.opening_anchor;
      const oaBits = oa
        ? [
            oa.premise_snapshot?.trim() ? `处境=${oa.premise_snapshot.trim()}` : '',
            oa.inciting_conflict?.trim() ? `起始困局=${oa.inciting_conflict.trim()}` : '',
            oa.protagonist_start_state?.trim()
              ? `主角初态=${oa.protagonist_start_state.trim()}`
              : '',
            oa.opening_hook?.trim() ? `核心钩子=${oa.opening_hook.trim()}` : '',
          ].filter(Boolean)
        : [];
      if (lines.length > 0 || oaBits.length > 0) {
        const goldenStepLabel =
          input.targetOrdinal === 0
            ? '黄金第 1 章（前 500 字切入异常困局 + 行动立住主角底色 + 严禁设定说明书）'
            : input.targetOrdinal === 1
              ? '黄金第 2 章（首次小反击亮独特筹码 + 冲突加码引强敌锁定）'
              : '黄金第 3 章（开局小高潮结算 + 兑现核心钩子并抛出首卷长线悬念）';
        lines.push(`- 黄金三章执行节拍：${goldenStepLabel}`);
      }
      if (oaBits.length > 0) {
        lines.push(`- 开篇呼应焦点（opening_anchor 四格）：${oaBits.join(' | ')}`);
      }
    }
    if (isEndingZone && mirror?.ending_anchor) {
      const ea = mirror.ending_anchor;
      const eaBits = [
        ea.finale_snapshot?.trim() ? `终局图景=${ea.finale_snapshot.trim()}` : '',
        ea.resolution_method?.trim() ? `破局方式=${ea.resolution_method.trim()}` : '',
        ea.protagonist_end_state?.trim() ? `主角终蜕=${ea.protagonist_end_state.trim()}` : '',
        ea.emotional_aftertaste?.trim() ? `收尾余味=${ea.emotional_aftertaste.trim()}` : '',
      ].filter(Boolean);
      if (eaBits.length > 0) {
        lines.push(`- 终局收束焦点（ending_anchor）：${eaBits.join(' | ')}`);
      }
    }
  }

  if (Array.isArray(input.pinnedCardIds) && input.pinnedCardIds.length > 0) {
    const byId = new Map((input.assetCards ?? []).map((c) => [c.id, c]));
    const labels = input.pinnedCardIds.map((id) => {
      const card = byId.get(id);
      return card ? `${card.name}(${id})` : id;
    });
    lines.push(`- 本章钉选设定卡：${labels.join('、')}`);
  }

  if (input.authorActiveSettingsText?.trim()) {
    lines.push(
      `- 有界作者活跃设定锚点（已过滤未来揭示）：\n${input.authorActiveSettingsText.trim()}`,
    );
  }

  // 5. 当前卷滑动集纲目录（<=25 全量，>25 卷首 + 前5 + 当前 + 后5 + 卷末并折叠远端）
  const dirLines =
    phaseEpisodes.length > 0
      ? buildSlidingVolumeDirectoryLines(phaseEpisodes, activeEpisodeIds)
      : [];
  if (dirLines.length > 0) {
    const scopeLabel = currentPhase
      ? `${currentPhase.title?.trim() || currentPhase.id}（共 ${phaseEpisodes.length} 集）`
      : `共 ${phaseEpisodes.length} 集`;
    lines.push(`- 当前卷滑动集纲目录（${scopeLabel}）：`, ...dirLines);
  }

  if (lines.length === 0 && sortedAllEpisodes.length <= 1) return undefined;
  if (coordLine) {
    lines.unshift(coordLine);
  }
  if (lines.length === 0) return undefined;

  const needsExtendedPyramidQuota =
    mountedEpisodes.length > 1 ||
    dirLines.length > 0 ||
    Boolean(currentPhase) ||
    (input.priorSpanSynopses?.length ?? 0) > 0 ||
    Boolean(input.authorActiveSettingsText?.trim());
  const maxQuota = needsExtendedPyramidQuota
    ? PRELOAD_BLOCK_CHAR_QUOTAS.episodeAnchors
    : Math.min(1400, PRELOAD_BLOCK_CHAR_QUOTAS.episodeAnchors);

  const includeDirective = mountedEpisodes.length > 0 || dirLines.length > 0;
  if (!includeDirective) {
    return truncateCompactText(`【本集写作锚点】\n${lines.join('\n')}`, maxQuota);
  }

  const bodyBudget = Math.max(
    400,
    maxQuota - STRUCTURAL_NO_SPOILER_AND_COGNITION_DIRECTIVE.length - 2,
  );
  const body = truncateCompactText(`【本集写作锚点】\n${lines.join('\n')}`, bodyBudget);
  return `${body}\n${STRUCTURAL_NO_SPOILER_AND_COGNITION_DIRECTIVE}`;
}

/** 安全投影项目本地 Atlas（整合 TravelCalibration、地点卡环境、as-of-T storyPatches 战损折叠与 POV 空间迷雾过滤）。 */
export interface AtlasPreloadResult {
  hasActiveAtlas: boolean;
  summaryText?: string;
  routeAlerts: string[];
  spatialTacticalPacket?: MicroSpatialTacticalPacket;
  fogBoundaries?: string[];
}

export interface AtlasCustomTableInput {
  tableId?: string;
  name?: string;
  hud?: string;
  def?: CustomWorldTableDef;
  rows?: readonly CustomTableRow[];
}

export interface AtlasTimeCut {
  targetStoryTime?: number;
  targetEpisodeId?: string;
  targetEpisodeIndex?: number;
  episodeIndexById?: ReadonlyMap<string, number>;
  tUnknown?: boolean;
  povMode?: 'author' | 'reader' | 'character';
  povCharacterId?: string;
}

export interface ProjectedAtlasHistoryResult {
  workspace: AtlasWorkspace;
  appliedObjectNotes: Map<string, string[]>;
  appliedConnectionNotes: Map<string, string[]>;
  recentStoryChanges: string[];
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function extractNumericTimeFromRef(ref: AuthorityRef | undefined): {
  storyTime?: number;
  episodeId?: string;
} {
  if (!ref) return {};
  const payload = isPlainObj(ref.payload) ? ref.payload : undefined;
  let storyTime: number | undefined;
  let episodeId: string | undefined;
  if (payload) {
    for (const key of ['storyTime', 'point', 'ordinal', 'story_time'] as const) {
      const raw = payload[key];
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        storyTime = raw;
        break;
      }
      if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
        const parsed = Number(raw.trim());
        if (Number.isSafeInteger(parsed)) {
          storyTime = parsed;
          break;
        }
      }
    }
    const rawEp = payload.episodeId ?? payload.episode_id;
    if (typeof rawEp === 'string' && rawEp.trim()) {
      episodeId = rawEp.trim();
    }
  }
  return {
    ...(storyTime !== undefined ? { storyTime } : {}),
    ...(episodeId ? { episodeId } : {}),
  };
}

function isFutureRefForCut(ref: AuthorityRef | undefined, cut: AtlasTimeCut): boolean {
  if (!ref) return false;
  const info = extractNumericTimeFromRef(ref);
  if (
    info.storyTime !== undefined &&
    cut.targetStoryTime !== undefined &&
    info.storyTime > cut.targetStoryTime
  ) {
    return true;
  }
  if (info.episodeId && cut.targetEpisodeIndex !== undefined && cut.episodeIndexById) {
    const refEpIdx = cut.episodeIndexById.get(info.episodeId);
    if (refEpIdx !== undefined && refEpIdx > cut.targetEpisodeIndex) {
      return true;
    }
  }
  return false;
}

const CONTROL_STATUS_ZH_LABELS: Readonly<Record<string, string>> = {
  controlled: '稳固掌控',
  contested: '争夺中',
  besieged: '围困中',
  fallen: '已沦陷',
  ruins: '已成废墟',
  occupied: '已易主',
  allied: '结盟共治',
  neutral: '中立',
  hostile: '敌对控制',
  abandoned: '荒废无主',
  intact: '完好',
  damaged: '已受损',
  destroyed: '已毁损',
  sealed: '已封锁',
  unknown: '不明',
};

function formatControlStatusLabel(rawStatus: string): string {
  const trimmed = rawStatus.trim();
  if (!trimmed) return '';
  return CONTROL_STATUS_ZH_LABELS[trimmed.toLowerCase()] ?? trimmed;
}

function describePatchPropertyUpdate(
  title: string,
  props: Record<string, { before?: JsonValue; after?: JsonValue }> | undefined,
): string | undefined {
  if (!props) return undefined;
  const bits: string[] = [];
  if (props.storyState?.after !== undefined) {
    bits.push(`状态=${formatControlStatusLabel(String(props.storyState.after))}`);
  }
  if (props.damageSummary?.after !== undefined) {
    bits.push(String(props.damageSummary.after));
  }
  if (props.sealReason?.after !== undefined) {
    bits.push(`原因=${String(props.sealReason.after)}`);
  }
  if (props.controlStatus?.after !== undefined || props.controllingFactionId?.after !== undefined) {
    const faction =
      props.controllingFactionId?.after === null
        ? '无主/沦陷'
        : props.controllingFactionId?.after !== undefined
          ? String(props.controllingFactionId.after)
          : undefined;
    const status =
      props.controlStatus?.after !== undefined
        ? formatControlStatusLabel(String(props.controlStatus.after))
        : undefined;
    bits.push(
      [faction ? `控制势力=${faction}` : '', status ? `版图态=${status}` : '']
        .filter(Boolean)
        .join('/'),
    );
  }
  if (props.territoryChangeReason?.after !== undefined) {
    bits.push(String(props.territoryChangeReason.after));
  }
  if (bits.length === 0) return undefined;
  return `${title}[${bits.join('，')}]`;
}

/** 纯代码 `as-of-T` 折叠激活态 `story_change` 历史补丁（不修改原工作区）。 */
export function projectAtlasHistoryAsOfT(
  workspace: AtlasWorkspace,
  cut: AtlasTimeCut = {},
): ProjectedAtlasHistoryResult {
  const projected = cloneJson(workspace);
  const appliedObjectNotes = new Map<string, string[]>();
  const appliedConnectionNotes = new Map<string, string[]>();
  const recentStoryChanges: string[] = [];

  if (cut.tUnknown || !Array.isArray(workspace.history) || workspace.history.length === 0) {
    return { workspace: projected, appliedObjectNotes, appliedConnectionNotes, recentStoryChanges };
  }

  // 解析 undo / redo 链，仅保留仍处于激活态的 story_change 历史条目
  const entries = new Map<string, HistoryEntry>();
  const roots = new Map<string, string>();
  const active = new Map<string, HistoryEntry>();
  for (const entry of workspace.history) {
    entries.set(entry.operationId, entry);
    const refId = entry.undoOf ?? entry.redoOf;
    const root = refId ? (roots.get(refId) ?? refId) : entry.operationId;
    roots.set(entry.operationId, root);
    if (entry.undoOf) {
      active.delete(root);
    } else if (entry.redoOf) {
      const original = entries.get(root);
      if (original?.storyPatches?.length) active.set(original.operationId, original);
    } else if (entry.storyPatches?.length) {
      active.set(entry.operationId, entry);
    }
  }

  const orderedEntries: Array<{ entry: HistoryEntry; sortKey: number }> = [];
  for (const entry of active.values()) {
    if (isFutureRefForCut(entry.eventRef, cut) || isFutureRefForCut(entry.qualificationRef, cut)) {
      continue;
    }
    const evTime = extractNumericTimeFromRef(entry.eventRef);
    const qualTime = extractNumericTimeFromRef(entry.qualificationRef);
    const epId = evTime.episodeId ?? qualTime.episodeId;
    const epIdx = epId && cut.episodeIndexById ? cut.episodeIndexById.get(epId) : undefined;
    const sortKey = evTime.storyTime ?? qualTime.storyTime ?? epIdx ?? entry.revision;
    orderedEntries.push({ entry, sortKey });
  }

  orderedEntries.sort((a, b) => a.sortKey - b.sortKey || a.entry.revision - b.entry.revision);

  for (const { entry } of orderedEntries) {
    for (const patch of entry.storyPatches ?? []) {
      const baseTarget = ownValue<Entity>(
        workspace[patch.collection] as Record<string, Entity>,
        patch.id,
      );
      const currentTarget = ownValue<Entity>(
        projected[patch.collection] as Record<string, Entity>,
        patch.id,
      );
      if (!currentTarget || !baseTarget) continue;

      let after = applyStoryPatch(currentTarget, patch);
      // 同一原始对象先后叠加多次 story_change 时，后继补丁常基于原始 version 构建；按时序顺序折叠 after 值
      if (!after && patch.version === baseTarget.version) {
        const nextObj = cloneJson(currentTarget) as unknown as Record<string, JsonValue>;
        for (const [fieldKey, change] of Object.entries(patch.fields)) {
          if (Object.hasOwn(change, 'after')) nextObj[fieldKey] = cloneJson(change.after!);
          else delete nextObj[fieldKey];
        }
        if (patch.properties) {
          const nextProps = isPlainObj(nextObj.properties)
            ? { ...(nextObj.properties as Record<string, JsonValue>) }
            : {};
          for (const [propKey, change] of Object.entries(patch.properties)) {
            if (Object.hasOwn(change, 'after')) nextProps[propKey] = cloneJson(change.after!);
            else delete nextProps[propKey];
          }
          nextObj.properties = nextProps;
        }
        after = nextObj as unknown as Entity;
      }
      if (!after) continue;
      (projected[patch.collection] as Record<string, Entity>)[patch.id] = after;

      if (patch.collection === 'objects') {
        const obj = after as SpatialObject;
        const noteFog =
          cut.povMode && cut.povMode !== 'author'
            ? resolveEntityFogForPov(
                obj,
                obj.objectId,
                obj.title,
                cut.povMode,
                cut.povCharacterId,
                cut.episodeIndexById ?? new Map<string, number>(),
                cut.targetEpisodeIndex,
              )
            : undefined;
        if (noteFog && (!noteFog.visible || noteFog.masked)) {
          continue;
        }
        const safeTitle = noteFog?.displayTitle ?? obj.title;
        const note = describePatchPropertyUpdate(safeTitle, patch.properties);
        if (note) {
          const list = appliedObjectNotes.get(obj.objectId) ?? [];
          list.push(note);
          appliedObjectNotes.set(obj.objectId, list);
          recentStoryChanges.push(note);
        } else if (patch.fields.title?.after !== undefined) {
          const renamed = `${String(patch.fields.title.before ?? obj.objectId)}→${String(patch.fields.title.after)}`;
          const list = appliedObjectNotes.get(obj.objectId) ?? [];
          list.push(`更名(${renamed})`);
          appliedObjectNotes.set(obj.objectId, list);
          recentStoryChanges.push(renamed);
        }
      } else {
        const conn = after as Connection;
        const connFog =
          cut.povMode && cut.povMode !== 'author'
            ? resolveEntityFogForPov(
                conn,
                conn.connectionId,
                conn.connectionId,
                cut.povMode,
                cut.povCharacterId,
                cut.episodeIndexById ?? new Map<string, number>(),
                cut.targetEpisodeIndex,
              )
            : undefined;
        if (connFog && (!connFog.visible || connFog.masked)) {
          continue;
        }
        if (patch.fields.condition?.after !== undefined) {
          const cond = patch.fields.condition.after;
          const sealed = isPlainObj(cond) && cond.kind === 'constant' && cond.value === 'false';
          const note = sealed ? '通道已封锁/毁损' : '通道条件已演变';
          const list = appliedConnectionNotes.get(conn.connectionId) ?? [];
          list.push(note);
          appliedConnectionNotes.set(conn.connectionId, list);
          recentStoryChanges.push(`${conn.connectionId}[${note}]`);
        }
      }
    }
  }

  return { workspace: projected, appliedObjectNotes, appliedConnectionNotes, recentStoryChanges };
}

function buildSensoryAnchorFromLocationCard(card: AssetCard | undefined): string | undefined {
  if (!card || card.type !== 'location') return undefined;
  const rawCard = card as unknown as Record<string, unknown>;
  const nestedFields = isPlainObj(rawCard.fields) ? rawCard.fields : undefined;
  const env = isPlainObj(card.environment)
    ? (card.environment as Record<string, unknown>)
    : nestedFields && isPlainObj(nestedFields.environment)
      ? nestedFields.environment
      : undefined;
  const bits: string[] = [];
  if (env) {
    const pushField = (label: string, key: string) => {
      const val = env[key];
      if (typeof val === 'string' && val.trim()) bits.push(`${label}:${val.trim()}`);
    };
    pushField('地形', 'terrain');
    pushField('气候', 'climate');
    pushField('色调', 'palette');
    pushField('光影', 'lighting');
    pushField('声响', 'sound');
    pushField('气味', 'smell');
    if (Array.isArray(env.moodKeywords)) {
      const moods = env.moodKeywords
        .filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
        .map((m) => m.trim())
        .slice(0, 4);
      if (moods.length > 0) bits.push(`氛围:${moods.join('/')}`);
    }
  }
  if (bits.length === 0 && typeof card.summary === 'string' && card.summary.trim()) {
    bits.push(card.summary.trim());
  }
  return bits.length > 0 ? truncateCompactText(bits.join('；'), 140) : undefined;
}

function formatScalarCompact(value: unknown): string {
  if (value === null) return '无';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return truncateCompactText(formatCompactPromptKv(value), 48);
}

interface EntityFogResolution {
  visible: boolean;
  masked: boolean;
  displayTitle: string;
  facadeNote?: string;
  fog?: SpatialFogExtensionV1['payload'];
  boundaryNote?: string;
}

function resolveEntityFogForPov(
  entity: { extensions?: SpatialObject['extensions'] },
  entityId: string,
  realTitle: string,
  povMode: 'author' | 'reader' | 'character',
  povCharId: string | undefined,
  episodeIndexById: ReadonlyMap<string, number>,
  targetEpisodeIndex: number | undefined,
  contextLabel?: string,
): EntityFogResolution {
  const fog = readSpatialFogExtension(entity.extensions);
  if (!fog || fog.defaultVisibility === 'public' || povMode === 'author') {
    return { visible: true, masked: false, displayTitle: realTitle, ...(fog ? { fog } : {}) };
  }

  const unlockedForCharacter =
    povMode === 'character' &&
    Boolean(povCharId && fog.discoveredByCharacterIds?.includes(povCharId));
  const unlockedForReader =
    povMode === 'reader' &&
    Boolean(
      fog.readerUnlockedAtEpisodeId &&
        targetEpisodeIndex !== undefined &&
        (episodeIndexById.get(fog.readerUnlockedAtEpisodeId) ?? Number.POSITIVE_INFINITY) <=
          targetEpisodeIndex,
    );

  if (unlockedForCharacter || unlockedForReader) {
    return { visible: true, masked: false, displayTitle: realTitle, fog };
  }

  const promiseSuffix = fog.linkedPromiseId ? `, 伏笔=${fog.linkedPromiseId}` : '';
  if (fog.surfaceFacadeTitle) {
    return {
      visible: true,
      masked: true,
      displayTitle: fog.surfaceFacadeTitle,
      ...(fog.surfaceFacadeNote ? { facadeNote: fog.surfaceFacadeNote } : {}),
      fog,
      boundaryNote: `【表象隔离】角色/读者当前仅知「${fog.surfaceFacadeTitle}」表象（id=${entityId}${promiseSuffix}），严禁泄露其隐藏真相`,
    };
  }

  if (fog.defaultVisibility === 'secret_author_only') {
    const locHint = contextLabel
      ? `（毗邻：${contextLabel}，id=${entityId}${promiseSuffix}）`
      : `（id=${entityId}${promiseSuffix}）`;
    return {
      visible: false,
      masked: true,
      displayTitle: '',
      fog,
      boundaryNote: `【未知密道/暗区隔离】当前视角尚未发现隐藏空间或密道${locHint}，严禁角色无依据发现、提及或通行`,
    };
  }

  // rumored without facade
  return {
    visible: true,
    masked: true,
    displayTitle: `${realTitle}（传闻）`,
    ...(fog.surfaceFacadeNote ? { facadeNote: fog.surfaceFacadeNote } : {}),
    fog,
    boundaryNote: `【传闻边界】「${realTitle}」仅停留在传闻阶段（id=${entityId}${promiseSuffix}），严禁直接写成实地确知信息`,
  };
}

function buildConditionNote(conn: Connection): string | undefined {
  const cond = conn.condition;
  if (!cond) return undefined;
  switch (cond.kind) {
    case 'constant':
      return cond.value === 'false' ? '通道已封锁/断绝' : undefined;
    case 'predicate':
      return `需满足 ${cond.key}=${formatScalarCompact(cond.expected)}`;
    case 'authority':
      return `需权威条件(${cond.ref.id})`;
    case 'not':
      return '含反向通行限制';
    case 'all':
      return '需同时满足多项通行条件';
    case 'any':
      return '需满足任一通行条件';
    case 'unsupported':
      return `特殊规则(${cond.rule})`;
  }
}

function extractLocationPointerFromState(state: Record<string, unknown>): string | undefined {
  for (const key of [
    'location',
    '/location',
    'locationId',
    'location_id',
    'at',
    'position',
    'currentLocation',
  ]) {
    const raw = state[key];
    if (typeof raw === 'string' && raw.trim()) {
      const trimmed = raw.trim();
      if (trimmed.startsWith('subject://')) {
        return trimmed.slice('subject://'.length).trim();
      }
      return extractAtlasBindingTargetId(trimmed, 'location') ?? trimmed;
    }
  }
  return undefined;
}

/** 压缩 `MicroSpatialTacticalPacket` 至 `maxChars`（默认 1400 chars）且保持 schema 合法。 */
export function compactSpatialTacticalPacket(
  packet: MicroSpatialTacticalPacket,
  maxChars = MICRO_SPATIAL_TACTICAL_PACKET_DEFAULT_MAX_CHARS,
): MicroSpatialTacticalPacket {
  const current: MicroSpatialTacticalPacket = {
    mapRevision: packet.mapRevision,
    povMode: packet.povMode,
    activeLocations: packet.activeLocations.slice(0, 4).map((loc) => ({
      ...loc,
      hierarchyPath: [...loc.hierarchyPath],
      ...(loc.tacticalTraits ? { tacticalTraits: [...loc.tacticalTraits] } : {}),
      ...(loc.customTableMetrics ? { customTableMetrics: [...loc.customTableMetrics] } : {}),
      oneHopNeighbors: loc.oneHopNeighbors.slice(0, 8).map((n) => ({ ...n })),
      nearbyCharacters: loc.nearbyCharacters.slice(0, 8).map((c) => ({ ...c })),
    })),
    arrivalTransitions: packet.arrivalTransitions.slice(0, 4).map((t) => ({ ...t })),
    ...(packet.fogBoundaries && packet.fogBoundaries.length > 0
      ? { fogBoundaries: packet.fogBoundaries.slice(0, 6) }
      : {}),
  };

  if (JSON.stringify(current).length <= maxChars) return current;

  // Pass 1: tighten verbose text strings while retaining all structured fields
  for (const loc of current.activeLocations) {
    if (loc.sensoryAnchor) loc.sensoryAnchor = truncateCompactText(loc.sensoryAnchor, 64);
    if (loc.damageOrStoryState)
      loc.damageOrStoryState = truncateCompactText(loc.damageOrStoryState, 56);
    if (loc.tacticalTraits && loc.tacticalTraits.length > 3)
      loc.tacticalTraits = loc.tacticalTraits.slice(0, 3);
    if (loc.customTableMetrics && loc.customTableMetrics.length > 3)
      loc.customTableMetrics = loc.customTableMetrics.slice(0, 3);
    loc.oneHopNeighbors = loc.oneHopNeighbors.slice(0, 4).map((n) => ({
      ...n,
      ...(n.conditionNote ? { conditionNote: truncateCompactText(n.conditionNote, 24) } : {}),
      ...(n.travelEstimate ? { travelEstimate: truncateCompactText(n.travelEstimate, 30) } : {}),
    }));
    loc.nearbyCharacters = loc.nearbyCharacters.slice(0, 4).map((c) => ({
      ...c,
      ...(c.relationHint ? { relationHint: truncateCompactText(c.relationHint, 20) } : {}),
    }));
  }
  for (const tr of current.arrivalTransitions) {
    tr.routeSummary = truncateCompactText(tr.routeSummary, 40);
    if (tr.note) tr.note = truncateCompactText(tr.note, 56);
  }
  if (current.fogBoundaries) {
    current.fogBoundaries = current.fogBoundaries
      .slice(0, 4)
      .map((f) => truncateCompactText(f, 64));
  }
  if (JSON.stringify(current).length <= maxChars) return current;

  // Pass 2: trim secondary neighbors / transitions / traits while keeping all <=3 activeLocations
  current.activeLocations = current.activeLocations.slice(0, 3);
  current.arrivalTransitions = current.arrivalTransitions.slice(0, 2);
  for (let idx = 0; idx < current.activeLocations.length; idx += 1) {
    const loc = current.activeLocations[idx]!;
    if (loc.sensoryAnchor) loc.sensoryAnchor = truncateCompactText(loc.sensoryAnchor, 48);
    if (loc.damageOrStoryState)
      loc.damageOrStoryState = truncateCompactText(loc.damageOrStoryState, 40);
    const maxNeighbors = idx === 0 ? 2 : 1;
    loc.oneHopNeighbors = loc.oneHopNeighbors.slice(0, maxNeighbors).map((n) => ({
      objectId: n.objectId,
      title: n.title,
      passageKind: n.passageKind,
      direction: n.direction,
      passableStatus: n.passableStatus,
      ...(n.travelEstimate ? { travelEstimate: truncateCompactText(n.travelEstimate, 22) } : {}),
    }));
    loc.nearbyCharacters = loc.nearbyCharacters.slice(0, idx === 0 ? 2 : 1);
    delete loc.tacticalTraits;
  }
  for (const tr of current.arrivalTransitions) {
    tr.routeSummary = truncateCompactText(tr.routeSummary, 32);
    if (tr.note) tr.note = truncateCompactText(tr.note, 44);
  }
  if (current.fogBoundaries) {
    current.fogBoundaries = current.fogBoundaries
      .slice(0, 3)
      .map((f) => truncateCompactText(f, 48));
  }
  if (JSON.stringify(current).length <= maxChars) return current;

  // Pass 2.2: keep up to 3 activeLocations by trimming non-primary neighbors/characters & verbose notes before dropping any location
  for (let idx = 0; idx < current.activeLocations.length; idx += 1) {
    const loc = current.activeLocations[idx]!;
    if (loc.sensoryAnchor)
      loc.sensoryAnchor = truncateCompactText(loc.sensoryAnchor, idx === 0 ? 32 : 24);
    if (loc.damageOrStoryState)
      loc.damageOrStoryState = truncateCompactText(loc.damageOrStoryState, 28);
    if (idx === 0) {
      loc.oneHopNeighbors = loc.oneHopNeighbors.slice(0, 2).map((n, nIdx) => ({
        objectId: n.objectId,
        title: n.title,
        passageKind: n.passageKind,
        direction: n.direction,
        passableStatus: n.passableStatus,
        ...(nIdx === 0 && n.travelEstimate
          ? { travelEstimate: truncateCompactText(n.travelEstimate, 18) }
          : {}),
      }));
    } else {
      loc.oneHopNeighbors = [];
      loc.nearbyCharacters = [];
    }
  }
  current.arrivalTransitions = current.arrivalTransitions.slice(0, 1).map((t) => ({
    fromTitle: t.fromTitle,
    toTitle: t.toTitle,
    routeSummary: truncateCompactText(t.routeSummary, 28),
    alertLevel: t.alertLevel,
  }));
  if (current.fogBoundaries) {
    current.fogBoundaries = current.fogBoundaries
      .slice(0, 3)
      .map((f) => truncateCompactText(f, 34));
  }
  if (JSON.stringify(current).length <= maxChars) return current;

  // Pass 2.5: cap to top 2 activeLocations while keeping hierarchyPath, sensoryAnchor, damage, faction & metrics intact
  current.activeLocations = current.activeLocations.slice(0, 2);
  for (const loc of current.activeLocations) {
    if (loc.sensoryAnchor) loc.sensoryAnchor = truncateCompactText(loc.sensoryAnchor, 36);
    if (loc.damageOrStoryState)
      loc.damageOrStoryState = truncateCompactText(loc.damageOrStoryState, 32);
    loc.oneHopNeighbors = loc.oneHopNeighbors.slice(0, 2);
    loc.nearbyCharacters = loc.nearbyCharacters.slice(0, 2);
  }
  for (const tr of current.arrivalTransitions) {
    tr.routeSummary = truncateCompactText(tr.routeSummary, 28);
    if (tr.note) tr.note = truncateCompactText(tr.note, 36);
  }
  if (current.fogBoundaries) {
    current.fogBoundaries = current.fogBoundaries
      .slice(0, 3)
      .map((f) => truncateCompactText(f, 44));
  }
  if (JSON.stringify(current).length <= maxChars) return current;

  // Pass 3: tighter 2-location budget, keeping core Writer cues before dropping anything
  current.activeLocations = current.activeLocations.slice(0, 2).map((loc) => ({
    objectId: loc.objectId,
    ...(loc.locationId ? { locationId: loc.locationId } : {}),
    title: truncateCompactText(loc.title, 24),
    kind: loc.kind,
    hierarchyPath: loc.hierarchyPath.slice(-3),
    ...(loc.sensoryAnchor ? { sensoryAnchor: truncateCompactText(loc.sensoryAnchor, 28) } : {}),
    ...(loc.controllingFaction
      ? { controllingFaction: truncateCompactText(loc.controllingFaction, 24) }
      : {}),
    ...(loc.damageOrStoryState
      ? { damageOrStoryState: truncateCompactText(loc.damageOrStoryState, 28) }
      : {}),
    ...(loc.customTableMetrics ? { customTableMetrics: loc.customTableMetrics.slice(0, 2) } : {}),
    oneHopNeighbors: loc.oneHopNeighbors.slice(0, 1),
    nearbyCharacters: loc.nearbyCharacters.slice(0, 1),
  }));
  current.arrivalTransitions = current.arrivalTransitions.slice(0, 1).map((t) => ({
    fromTitle: truncateCompactText(t.fromTitle, 20),
    toTitle: truncateCompactText(t.toTitle, 20),
    routeSummary: truncateCompactText(t.routeSummary, 28),
    alertLevel: t.alertLevel,
  }));
  if (current.fogBoundaries) {
    current.fogBoundaries = current.fogBoundaries
      .slice(0, 2)
      .map((f) => truncateCompactText(f, 38));
  }
  if (JSON.stringify(current).length <= maxChars) return current;

  // Pass 4: absolute minimal safeguard guaranteeing <= maxChars
  current.activeLocations = current.activeLocations.slice(0, 1).map((loc) => ({
    objectId: loc.objectId,
    title: truncateCompactText(loc.title, 20),
    kind: loc.kind,
    hierarchyPath: loc.hierarchyPath.slice(-2),
    oneHopNeighbors: [],
    nearbyCharacters: [],
  }));
  current.arrivalTransitions = [];
  if (current.fogBoundaries) {
    current.fogBoundaries = current.fogBoundaries
      .slice(0, 1)
      .map((f) => truncateCompactText(f, 32));
  }
  return current;
}

export interface SummarizeAtlasWorkspaceOptions {
  readContext?: NativeReadContext;
  sceneGraph?: SceneGraph;
  episodeId?: string;
  episodeOutlines?: readonly EpisodeOutline[];
  targetOrdinal?: number;
  worldStateSnapshot?: unknown;
  relationshipGraph?: RelationshipGraph;
  customSystemTables?: readonly AtlasCustomTableInput[];
  beliefFields?: readonly AtlasBeliefField[];
  speedProfile?: TravelSpeedProfile | string;
  episodeFreeformOverride?: boolean;
  episodeOverrideReason?: string;
  maxPacketChars?: number;
}

export function summarizeAtlasWorkspace(
  workspace: AtlasWorkspace,
  chapterScenes: readonly SceneNode[],
  assetCards: readonly AssetCard[],
  cardIds: readonly string[],
  options: SummarizeAtlasWorkspaceOptions = {},
): AtlasPreloadResult {
  const rawObjects = Object.values(workspace.objects ?? {});
  const rawMaps = Object.values(workspace.maps ?? {});
  const hasActiveAtlas = rawMaps.length > 0 || rawObjects.length > 0;
  if (!hasActiveAtlas) {
    return { hasActiveAtlas: false, routeAlerts: [] };
  }

  const readContext = options.readContext;
  const povMode: 'author' | 'reader' | 'character' =
    readContext?.pov.kind === 'character'
      ? 'character'
      : readContext?.pov.kind === 'reader'
        ? 'reader'
        : 'author';
  const povCharId =
    readContext?.pov.kind === 'character'
      ? readContext.pov.cardId || readContext.pov.subjectId
      : undefined;

  const episodeIndexById = new Map<string, number>();
  for (const ep of options.episodeOutlines ?? []) {
    episodeIndexById.set(ep.id, ep.index);
  }
  const targetEpisodeIndex =
    options.episodeId !== undefined && episodeIndexById.has(options.episodeId)
      ? episodeIndexById.get(options.episodeId)
      : options.targetOrdinal;

  let targetStoryTime: number | undefined;
  const tUnknown = readContext?.t.kind === 'unknown';
  if (readContext?.t.kind === 'ordinal-bound') {
    targetStoryTime = readContext.t.ceiling;
  } else if (readContext?.t.kind === 'actual-ordinal-bound') {
    const parsedPt = Number(readContext.t.point);
    if (Number.isSafeInteger(parsedPt)) targetStoryTime = parsedPt;
  } else if (!tUnknown && chapterScenes.length > 0) {
    targetStoryTime = Math.max(...chapterScenes.map((s) => s.storyTime));
  }

  const timeCut: AtlasTimeCut = {
    ...(targetStoryTime !== undefined ? { targetStoryTime } : {}),
    ...(options.episodeId ? { targetEpisodeId: options.episodeId } : {}),
    ...(targetEpisodeIndex !== undefined ? { targetEpisodeIndex } : {}),
    episodeIndexById,
    tUnknown,
    povMode,
    ...(povCharId ? { povCharacterId: povCharId } : {}),
  };

  // 1. Fold as-of-T storyPatches onto adopted workspace (never skips objects solely because of eventRef)
  const projectedResult = projectAtlasHistoryAsOfT(workspace, timeCut);
  const projectedWs = projectedResult.workspace;

  const allAdoptedObjects = Object.values(projectedWs.objects ?? {}).filter(
    (obj): obj is SpatialObject =>
      obj.adoption === 'adopted' && !obj.validityRef && !isFutureRefForCut(obj.eventRef, timeCut),
  );
  const allAdoptedConnections = Object.values(projectedWs.connections ?? {}).filter(
    (conn): conn is Connection => conn.adoption === 'adopted' && !conn.validityRef,
  );

  // 2. Index AtlasBeliefField by objectId/locationId for character POV cognitive overrides
  const beliefsByObjectId = new Map<string, AtlasBeliefField[]>();
  const beliefsByLocationId = new Map<string, AtlasBeliefField[]>();
  if (povMode === 'character' && Array.isArray(options.beliefFields)) {
    for (const belief of options.beliefFields) {
      if (!belief?.target) continue;
      if (belief.target.id) {
        const list = beliefsByObjectId.get(belief.target.id) ?? [];
        list.push(belief);
        beliefsByObjectId.set(belief.target.id, list);
      }
      if (belief.target.locationId) {
        const list = beliefsByLocationId.get(belief.target.locationId) ?? [];
        list.push(belief);
        beliefsByLocationId.set(belief.target.locationId, list);
      }
    }
  }

  // 3. Evaluate SpatialFog visibility for all adopted objects
  const fogByObjectId = new Map<string, EntityFogResolution>();
  const visibleObjectById = new Map<string, SpatialObject>();
  for (const obj of allAdoptedObjects) {
    const fogRes = resolveEntityFogForPov(
      obj,
      obj.objectId,
      obj.title,
      povMode,
      povCharId,
      episodeIndexById,
      targetEpisodeIndex,
    );
    fogByObjectId.set(obj.objectId, fogRes);
    if (fogRes.visible) {
      visibleObjectById.set(obj.objectId, obj);
    }
  }

  // Build lookup indexes for assetCards (locations, factions, characters) & bindings
  const allCardById = new Map(assetCards.map((c) => [c.id, c]));
  const locationCardByObjectId = new Map<string, AssetCard>();
  for (const obj of allAdoptedObjects) {
    const bareLocId = obj.locationId
      ? (extractAtlasBindingTargetId(obj.locationId, 'location') ?? obj.locationId)
      : undefined;
    if (bareLocId && allCardById.has(bareLocId)) {
      locationCardByObjectId.set(obj.objectId, allCardById.get(bareLocId)!);
    } else if (allCardById.has(obj.objectId)) {
      locationCardByObjectId.set(obj.objectId, allCardById.get(obj.objectId)!);
    }
  }
  for (const binding of Object.values(projectedWs.bindings ?? {})) {
    if (binding.targetKind !== 'location') continue;
    const bareId = extractAtlasBindingTargetId(binding, 'location');
    if (bareId && allCardById.has(bareId) && !locationCardByObjectId.has(binding.objectId)) {
      locationCardByObjectId.set(binding.objectId, allCardById.get(bareId)!);
    }
  }

  // 4. Match active chapter locations (strictly scoped to chapter scenes / cardIds / bindings)
  const fogBoundarySet = new Set<string>();
  const pushFogBoundary = (msg: string | undefined) => {
    if (!msg || !msg.trim()) return;
    if (fogBoundarySet.size < 6) fogBoundarySet.add(msg.trim());
  };

  const matchedObjectIds = new Set<string>();
  const refSet = new Set<string>([
    ...cardIds,
    ...chapterScenes.flatMap((s) => [
      ...(s.assetRefs ?? []),
      ...resolveSceneLocationIds(s, { locationCardIds: new Set() }),
    ]),
  ]);

  const activeCards = assetCards.filter((c) => refSet.has(c.id));
  const activeCardById = new Map(activeCards.map((c) => [c.id, c]));
  const activeLocationRefs = new Set<string>(refSet);
  for (const card of activeCards) {
    const loc = (card as { locationId?: unknown }).locationId;
    if (typeof loc === 'string' && loc.trim()) {
      activeLocationRefs.add(extractAtlasBindingTargetId(loc, 'location') ?? loc.trim());
    }
  }

  const adoptedObjById = new Map(allAdoptedObjects.map((o) => [o.objectId, o]));
  const recordMatch = (objectId: string) => {
    const fogRes = fogByObjectId.get(objectId);
    if (!fogRes) return;
    if (!fogRes.visible) {
      pushFogBoundary(fogRes.boundaryNote);
      return;
    }
    matchedObjectIds.add(objectId);
    if (fogRes.boundaryNote) pushFogBoundary(fogRes.boundaryNote);
  };

  for (const obj of allAdoptedObjects) {
    const objLocId = obj.locationId
      ? (extractAtlasBindingTargetId(obj.locationId, 'location') ?? obj.locationId)
      : undefined;
    if (
      (objLocId && (activeLocationRefs.has(objLocId) || activeCardById.has(objLocId))) ||
      activeLocationRefs.has(obj.objectId)
    ) {
      recordMatch(obj.objectId);
    }
  }

  const chapterSceneIdSet = new Set(chapterScenes.map((s) => s.id));
  const objectIdBySceneId = new Map<string, string>();
  for (const binding of Object.values(projectedWs.bindings ?? {})) {
    if (!adoptedObjById.has(binding.objectId)) continue;
    const targetId = extractAtlasBindingTargetId(binding);
    if (!targetId) continue;
    const matched =
      binding.targetKind === 'scene'
        ? chapterSceneIdSet.has(targetId) || refSet.has(targetId)
        : binding.targetKind === 'location'
          ? activeLocationRefs.has(targetId) || refSet.has(targetId)
          : refSet.has(targetId) || chapterSceneIdSet.has(targetId);
    if (matched) {
      recordMatch(binding.objectId);
      if (
        binding.targetKind === 'scene' &&
        chapterSceneIdSet.has(targetId) &&
        visibleObjectById.has(binding.objectId)
      ) {
        objectIdBySceneId.set(targetId, binding.objectId);
      }
    }
  }

  const relevantObjs: SpatialObject[] =
    matchedObjectIds.size > 0
      ? [...matchedObjectIds]
          .map((id) => visibleObjectById.get(id)!)
          .filter(Boolean)
          .slice(0, 4)
      : [...visibleObjectById.values()].slice(0, 4);

  // Build visible connections & POV-filtered workspace for Dijkstra travel checks
  const visibleConnections: Connection[] = [];
  const relevantIdSet = new Set(relevantObjs.map((o) => o.objectId));

  for (const conn of allAdoptedConnections) {
    const fromVisible = visibleObjectById.has(conn.from.objectId);
    const toObjId = conn.destination.kind === 'object' ? conn.destination.objectId : undefined;
    const toVisible = toObjId ? visibleObjectById.has(toObjId) : true;
    const touchesRelevant =
      relevantIdSet.has(conn.from.objectId) ||
      (toObjId !== undefined && relevantIdSet.has(toObjId));

    const visibleContextTitle = fromVisible
      ? fogByObjectId.get(conn.from.objectId)?.displayTitle || conn.from.objectId
      : toObjId && toVisible
        ? fogByObjectId.get(toObjId)?.displayTitle || toObjId
        : undefined;
    const connFog = resolveEntityFogForPov(
      conn,
      conn.connectionId,
      `${visibleContextTitle ?? conn.connectionId} 通道`,
      povMode,
      povCharId,
      episodeIndexById,
      targetEpisodeIndex,
      visibleContextTitle,
    );

    if (!connFog.visible || !fromVisible || !toVisible) {
      if (touchesRelevant) {
        const hiddenObjFog = !fromVisible
          ? fogByObjectId.get(conn.from.objectId)
          : toObjId && !toVisible
            ? fogByObjectId.get(toObjId)
            : undefined;
        pushFogBoundary(connFog.boundaryNote ?? hiddenObjFog?.boundaryNote);
      }
      continue;
    }
    if (touchesRelevant && connFog.boundaryNote) {
      pushFogBoundary(connFog.boundaryNote);
    }
    visibleConnections.push(conn);
  }

  // Build hierarchy path helper (cycle-safe, POV-safe)
  const buildHierarchyPath = (obj: SpatialObject): string[] => {
    const chain: string[] = [];
    const seen = new Set<string>();
    let cur: SpatialObject | undefined = obj;
    while (cur && !seen.has(cur.objectId) && chain.length < 8) {
      seen.add(cur.objectId);
      const fog = fogByObjectId.get(cur.objectId);
      if (fog?.visible && fog.displayTitle) {
        chain.push(fog.displayTitle);
      }
      cur = cur.parentObjectId ? visibleObjectById.get(cur.parentObjectId) : undefined;
    }
    return chain.reverse();
  };

  // Resolve character placements at as-of-T for nearbyCharacters (0-hop & 1-hop)
  const objectLookupByPointer = new Map<string, string>();
  for (const obj of visibleObjectById.values()) {
    objectLookupByPointer.set(obj.objectId, obj.objectId);
    if (obj.locationId) {
      const bare = extractAtlasBindingTargetId(obj.locationId, 'location') ?? obj.locationId;
      objectLookupByPointer.set(bare, obj.objectId);
    }
    const disp = fogByObjectId.get(obj.objectId)?.displayTitle;
    if (disp) objectLookupByPointer.set(disp, obj.objectId);
  }
  for (const binding of Object.values(projectedWs.bindings ?? {})) {
    if (binding.targetKind === 'location' && visibleObjectById.has(binding.objectId)) {
      const bare = extractAtlasBindingTargetId(binding, 'location');
      if (bare) objectLookupByPointer.set(bare, binding.objectId);
    }
  }

  const charObjectPlacement = new Map<string, string>();
  if (!tUnknown && isPlainObj(options.worldStateSnapshot)) {
    const wsSubjects = Array.isArray(options.worldStateSnapshot.subjects)
      ? options.worldStateSnapshot.subjects
      : [];
    for (const rawSubj of wsSubjects) {
      if (!isPlainObj(rawSubj)) continue;
      const sid =
        typeof rawSubj.subjectId === 'string'
          ? rawSubj.subjectId
          : typeof rawSubj.id === 'string'
            ? rawSubj.id
            : '';
      if (!sid || !isPlainObj(rawSubj.state)) continue;
      const card = allCardById.get(sid);
      if (card && card.type !== 'character') continue;
      const ptr = extractLocationPointerFromState(rawSubj.state);
      const mappedObjId = ptr ? objectLookupByPointer.get(ptr) : undefined;
      if (mappedObjId) charObjectPlacement.set(sid, mappedObjId);
    }
  }

  // Also infer present characters from chapterScenes referencing both a character card and a visible location
  const resolveScenePrimaryObjectId = (scene: SceneNode): string | undefined => {
    if (objectIdBySceneId.has(scene.id)) return objectIdBySceneId.get(scene.id);
    for (const locRef of resolveSceneLocationIds(scene, { locationCardIds: new Set() })) {
      const bare = extractAtlasBindingTargetId(locRef, 'location') ?? locRef;
      const mapped = objectLookupByPointer.get(bare);
      if (mapped) return mapped;
    }
    for (const ref of scene.assetRefs ?? []) {
      const card = allCardById.get(ref);
      if (card?.type === 'location') {
        const mapped = objectLookupByPointer.get(ref);
        if (mapped) return mapped;
      }
      if (visibleObjectById.has(ref)) return ref;
    }
    return undefined;
  };

  for (const scene of chapterScenes) {
    const sceneObjId = resolveScenePrimaryObjectId(scene);
    if (!sceneObjId) continue;
    for (const ref of scene.assetRefs ?? []) {
      const card = allCardById.get(ref);
      if (card?.type === 'character' && !charObjectPlacement.has(ref)) {
        charObjectPlacement.set(ref, sceneObjId);
      }
    }
  }

  const relationMap = buildRelationOpennessLookup(options.relationshipGraph);

  const focalCharIds = new Set<string>(
    [
      ...(povCharId ? [povCharId] : []),
      ...activeCards.filter((c) => c.type === 'character').map((c) => c.id),
    ].filter(Boolean),
  );

  // Build 1-hop open/passable adjacency for nearbyCharacters
  const effectiveProfile = resolveTravelSpeedProfile(options.speedProfile);
  const oneHopAdj = new Map<string, Set<string>>();
  for (const conn of visibleConnections) {
    if (conn.destination.kind !== 'object') continue;
    const est = estimateConnectionTravel(conn, effectiveProfile);
    if (est.passable === 'false') continue;
    const fromSet = oneHopAdj.get(conn.from.objectId) ?? new Set<string>();
    fromSet.add(conn.destination.objectId);
    oneHopAdj.set(conn.from.objectId, fromSet);
    if (conn.direction === 'bidirectional') {
      const toSet = oneHopAdj.get(conn.destination.objectId) ?? new Set<string>();
      toSet.add(conn.from.objectId);
      oneHopAdj.set(conn.destination.objectId, toSet);
    }
  }

  // Helper to collect custom world table metrics bound to an object/location
  const collectCustomTableMetrics = (obj: SpatialObject): string[] | undefined => {
    if (!options.customSystemTables || options.customSystemTables.length === 0) return undefined;
    const matchKeys = new Set<string>([obj.objectId]);
    if (obj.locationId) {
      matchKeys.add(obj.locationId);
      const bare = extractAtlasBindingTargetId(obj.locationId, 'location');
      if (bare) matchKeys.add(bare);
    }
    const out: string[] = [];
    for (const tbl of options.customSystemTables) {
      const def = tbl.def;
      const binding = def?.spatialBinding;
      if (!def || !binding || binding.enabled === false || !Array.isArray(tbl.rows)) continue;
      const colLabels = new Map(def.columns.map((c) => [c.key, c.label || c.key]));
      const colUnits = new Map(def.columns.map((c) => [c.key, c.unit ?? '']));
      for (const row of tbl.rows) {
        const locVal = binding.locationColumnKey
          ? row.values[binding.locationColumnKey]
          : row.rowKey;
        const locStr = typeof locVal === 'string' ? locVal.trim() : '';
        if (!locStr || !matchKeys.has(locStr)) continue;
        const keysToShow =
          binding.overlayColumnKeys && binding.overlayColumnKeys.length > 0
            ? binding.overlayColumnKeys
            : binding.primaryMetricKey
              ? [binding.primaryMetricKey]
              : def.columns.map((c) => c.key).slice(0, 3);
        for (const k of keysToShow) {
          if (!Object.hasOwn(row.values, k)) continue;
          const v = row.values[k];
          if (v === undefined || v === null || v === '') continue;
          const label = colLabels.get(k) ?? k;
          const unit = colUnits.get(k) ?? '';
          out.push(`${label}=${formatScalarCompact(v)}${unit}`);
          if (out.length >= 4) return out;
        }
      }
    }
    return out.length > 0 ? out : undefined;
  };

  // 5. Compile activeLocations[] + routeAlerts[]
  const activeLocations: MicroSpatialActiveLocation[] = [];
  const routeAlerts: string[] = [];
  const seenRouteAlertKeys = new Set<string>();

  for (const obj of relevantObjs) {
    const fogRes = fogByObjectId.get(obj.objectId)!;
    const narrativeExt = fogRes.masked ? undefined : readNarrativeSpatialExtension(obj.extensions);
    const effectiveProps: Record<string, JsonValue> = fogRes.masked
      ? {}
      : { ...(obj.properties ?? {}) };

    // Overlay AtlasBeliefField in character POV
    if (povMode === 'character') {
      const objBeliefs = [
        ...(beliefsByObjectId.get(obj.objectId) ?? []),
        ...(obj.locationId ? (beliefsByLocationId.get(obj.locationId) ?? []) : []),
      ];
      for (const belief of objBeliefs) {
        if (belief.field.kind !== 'property') continue;
        const prevVal = effectiveProps[belief.field.key];
        effectiveProps[belief.field.key] = belief.value;
        if (JSON.stringify(prevVal) !== JSON.stringify(belief.value)) {
          const beliefDisplayVal =
            (belief.field.key === 'controlStatus' || belief.field.key === 'storyState') &&
            typeof belief.value === 'string'
              ? formatControlStatusLabel(belief.value)
              : formatScalarCompact(belief.value);
          pushFogBoundary(
            `【主观认知】角色对「${fogRes.displayTitle}」的 ${belief.field.key} 仅持认知=${beliefDisplayVal}，严禁上帝视角纠偏`,
          );
        }
      }
    }

    const locCard = locationCardByObjectId.get(obj.objectId);
    const sensoryAnchor = fogRes.masked
      ? fogRes.facadeNote
      : buildSensoryAnchorFromLocationCard(locCard);

    const rawTraits: string[] = [];
    if (!fogRes.masked) {
      if (narrativeExt?.tacticalTraits) rawTraits.push(...narrativeExt.tacticalTraits);
      if (Array.isArray(effectiveProps.tacticalTraits)) {
        for (const t of effectiveProps.tacticalTraits) {
          if (typeof t === 'string' && t.trim() && !rawTraits.includes(t.trim())) {
            rawTraits.push(t.trim());
          }
        }
      }
    }

    // Controlling faction & territory control status (masked objects only accept explicit AtlasBeliefField overrides)
    const rawFactionId =
      effectiveProps.controllingFactionId !== undefined
        ? effectiveProps.controllingFactionId
        : narrativeExt?.controllingFactionId;
    const rawControlStatus =
      typeof effectiveProps.controlStatus === 'string'
        ? effectiveProps.controlStatus
        : narrativeExt?.controlStatus;
    const controlStatusLabel = rawControlStatus
      ? formatControlStatusLabel(rawControlStatus)
      : undefined;
    let controllingFaction: string | undefined;
    if (rawFactionId !== undefined || controlStatusLabel) {
      const factionLabel =
        rawFactionId === null
          ? '无主/沦陷'
          : typeof rawFactionId === 'string' && rawFactionId.trim()
            ? (allCardById.get(rawFactionId.trim())?.name ?? rawFactionId.trim())
            : '';
      if (factionLabel && controlStatusLabel)
        controllingFaction = `${factionLabel}(${controlStatusLabel})`;
      else if (factionLabel) controllingFaction = factionLabel;
      else if (controlStatusLabel) controllingFaction = controlStatusLabel;
    }

    // Folded battle damage / story state (masked objects never read real properties or appliedObjectNotes)
    const damageBits: string[] = [];
    const storyState =
      typeof effectiveProps.storyState === 'string' ? effectiveProps.storyState.trim() : '';
    if (storyState && storyState !== 'intact') {
      damageBits.push(formatControlStatusLabel(storyState));
    }
    const damageText =
      (typeof effectiveProps.damageSummary === 'string' && effectiveProps.damageSummary.trim()) ||
      narrativeExt?.damageSummary ||
      (typeof effectiveProps.sealReason === 'string' && effectiveProps.sealReason.trim()) ||
      (typeof effectiveProps.territoryChangeReason === 'string' &&
        effectiveProps.territoryChangeReason.trim()) ||
      '';
    if (damageText) damageBits.push(damageText);
    const patchNotes = fogRes.masked
      ? undefined
      : projectedResult.appliedObjectNotes.get(obj.objectId);
    if (damageBits.length === 0 && patchNotes && patchNotes.length > 0) {
      damageBits.push(patchNotes[patchNotes.length - 1]!);
    }
    const damageOrStoryState =
      damageBits.length > 0 ? truncateCompactText(damageBits.join('：'), 96) : undefined;

    // 1-hop neighbors with passability & calibrated travelEstimate
    const oneHopNeighbors: MicroSpatialNeighbor[] = [];
    for (const conn of visibleConnections) {
      const isOutgoing = conn.from.objectId === obj.objectId;
      const isIncomingBidi =
        conn.direction === 'bidirectional' &&
        conn.destination.kind === 'object' &&
        conn.destination.objectId === obj.objectId;
      if (!isOutgoing && !isIncomingBidi) continue;

      const targetObjId = isOutgoing
        ? conn.destination.kind === 'object'
          ? conn.destination.objectId
          : undefined
        : conn.from.objectId;
      if (!targetObjId) continue;
      const targetObj = visibleObjectById.get(targetObjId);
      const targetFog = fogByObjectId.get(targetObjId);
      const targetTitle = targetFog?.displayTitle ?? targetObjId;

      const condEval = evaluateCondition(conn.condition, {
        facts: effectiveProfile.conditionFacts,
      });
      const targetState =
        !targetFog?.masked && typeof targetObj?.properties?.storyState === 'string'
          ? targetObj.properties.storyState
          : '';
      let passableStatus: MicroSpatialNeighbor['passableStatus'];
      if (condEval.value === 'false' || targetState === 'destroyed' || targetState === 'sealed') {
        passableStatus = 'sealed_or_destroyed';
      } else if (condEval.value === 'true') {
        passableStatus = 'open';
      } else if (
        conn.condition &&
        (conn.condition.kind === 'predicate' || conn.condition.kind === 'authority')
      ) {
        passableStatus = 'conditional';
      } else {
        passableStatus = 'unknown';
      }

      const travelEst = estimateConnectionTravel(conn, effectiveProfile);
      const condNote =
        passableStatus === 'sealed_or_destroyed'
          ? (projectedResult.appliedConnectionNotes.get(conn.connectionId)?.[0] ?? '已封锁/毁损')
          : buildConditionNote(conn);

      oneHopNeighbors.push({
        objectId: targetObjId,
        title: targetTitle,
        passageKind: conn.passageKind,
        direction: conn.direction,
        passableStatus,
        ...(condNote ? { conditionNote: condNote } : {}),
        travelEstimate: travelEst.humanLabel,
      });

      const alertKey = `${obj.objectId}->${targetObjId}:${conn.connectionId}`;
      if (!seenRouteAlertKeys.has(alertKey)) {
        seenRouteAlertKeys.add(alertKey);
        const detailParts = [
          travelEst.humanLabel,
          passableStatus === 'sealed_or_destroyed'
            ? '已封锁/毁损'
            : passableStatus === 'conditional'
              ? (condNote ?? '含通行条件')
              : '',
        ].filter(Boolean);
        routeAlerts.push(
          `${fogRes.displayTitle} → ${targetTitle} [${conn.passageKind}]（${detailParts.join('，')}）`,
        );
      }
      if (oneHopNeighbors.length >= 8) break;
    }

    // Nearby characters (0-hop same location & 1-hop adjacent)
    const neighborsSet = oneHopAdj.get(obj.objectId) ?? new Set<string>();
    const nearbyCharacters: MicroSpatialNearbyCharacter[] = [];
    for (const [charId, placedObjId] of charObjectPlacement.entries()) {
      const hops = placedObjId === obj.objectId ? 0 : neighborsSet.has(placedObjId) ? 1 : -1;
      if (hops < 0) continue;
      if (povCharId && charId === povCharId) continue;
      const charCard = allCardById.get(charId);
      const charName = charCard?.name || charId;
      let relationHint: string | undefined;
      for (const focalId of focalCharIds) {
        if (focalId === charId) continue;
        const rel = relationMap.get(`${focalId}::${charId}`);
        if (rel) {
          relationHint = rel;
          break;
        }
      }
      nearbyCharacters.push({
        characterId: charId,
        name: charName,
        distanceHops: hops,
        ...(relationHint ? { relationHint } : {}),
      });
    }
    nearbyCharacters.sort(
      (a, b) =>
        a.distanceHops - b.distanceHops || (b.relationHint ? 1 : 0) - (a.relationHint ? 1 : 0),
    );

    const customTableMetrics = fogRes.masked ? undefined : collectCustomTableMetrics(obj);

    activeLocations.push({
      objectId: obj.objectId,
      ...(obj.locationId ? { locationId: obj.locationId } : {}),
      title: fogRes.displayTitle,
      kind: obj.kind,
      hierarchyPath: buildHierarchyPath(obj),
      ...(sensoryAnchor ? { sensoryAnchor } : {}),
      ...(rawTraits.length > 0 ? { tacticalTraits: rawTraits.slice(0, 6) } : {}),
      ...(controllingFaction ? { controllingFaction } : {}),
      ...(damageOrStoryState ? { damageOrStoryState } : {}),
      ...(customTableMetrics ? { customTableMetrics } : {}),
      oneHopNeighbors,
      nearbyCharacters: nearbyCharacters.slice(0, 8),
    });
  }

  // 6. Adjacent Scene Arrival Transitions (strictly POV-filtered workspace so hidden passages are never routed)
  const povFilteredWorkspace: AtlasWorkspace = {
    ...projectedWs,
    objects: Object.fromEntries(
      [...visibleObjectById.entries()].map(([id, o]) => {
        const fog = fogByObjectId.get(id);
        const disp = fog?.displayTitle ?? o.title;
        if (fog?.masked) {
          const { properties: _props, extensions: _exts, ...safeRest } = o;
          return [id, { ...safeRest, title: disp }];
        }
        return [id, disp !== o.title ? { ...o, title: disp } : o];
      }),
    ),
    connections: Object.fromEntries(visibleConnections.map((c) => [c.connectionId, c])),
  };

  const sortedScenes = [...chapterScenes].sort(
    (a, b) =>
      a.storyTime - b.storyTime ||
      (resolveSceneChapterIndices(a)[0] ?? Number.MAX_SAFE_INTEGER) -
        (resolveSceneChapterIndices(b)[0] ?? Number.MAX_SAFE_INTEGER) ||
      (a.presentationOrder?.pos ?? 0) - (b.presentationOrder?.pos ?? 0),
  );
  const arrivalTransitions: MicroSpatialArrivalTransition[] = [];
  for (let i = 1; i < sortedScenes.length && arrivalTransitions.length < 4; i += 1) {
    const prevScene = sortedScenes[i - 1]!;
    const nextScene = sortedScenes[i]!;
    const fromObjId = resolveScenePrimaryObjectId(prevScene);
    const toObjId = resolveScenePrimaryObjectId(nextScene);
    if (!fromObjId || !toObjId || fromObjId === toObjId) continue;

    const check = compareAdjacentSceneTravel({
      workspace: povFilteredWorkspace,
      fromScene: prevScene,
      toScene: nextScene,
      fromObjectId: fromObjId,
      toObjectId: toObjId,
      speedProfile: nextScene.spatialTransition?.travelModeHint ?? options.speedProfile,
      artOverrides: options.sceneGraph?.art_overrides,
      episodeFreeformOverride: options.episodeFreeformOverride,
      episodeOverrideReason: options.episodeOverrideReason,
      ensureLegacyFiniteRoute: true,
    });
    arrivalTransitions.push({
      fromTitle: check.fromTitle,
      toTitle: check.toTitle,
      routeSummary: check.routeSummary,
      alertLevel: check.alertLevel,
      ...(check.note ? { note: check.note } : {}),
    });
    if (check.alertLevel === 'warning_teleport' && check.note) {
      routeAlerts.push(`[防瞬移预警] ${check.fromTitle} → ${check.toTitle}：${check.note}`);
    }
  }

  const fogBoundaries = [...fogBoundarySet];
  const rawPacket: MicroSpatialTacticalPacket = {
    mapRevision: projectedWs.revision,
    povMode,
    activeLocations,
    arrivalTransitions,
    ...(fogBoundaries.length > 0 ? { fogBoundaries } : {}),
  };
  const spatialTacticalPacket = compactSpatialTacticalPacket(
    rawPacket,
    options.maxPacketChars ?? MICRO_SPATIAL_TACTICAL_PACKET_DEFAULT_MAX_CHARS,
  );

  // 7. Render compact human-readable preloadedSections.atlas text summary (<= PRELOAD_BLOCK_CHAR_QUOTAS.atlas)
  // 先为高危尾部【空间迷雾红线】与【跨场移动推演】预留分级配额，杜绝多地点/路线/敌友雷达将其挤出裁空。
  const atlasSections: PriorityTextSection[] = [];
  if (activeLocations.length > 0) {
    const locLines = activeLocations.map((loc) => {
      const pathStr = loc.hierarchyPath.length > 1 ? ` [${loc.hierarchyPath.join('>')}]` : '';
      const extras = [
        loc.sensoryAnchor ? `环境=${loc.sensoryAnchor}` : '',
        loc.controllingFaction ? `势力=${loc.controllingFaction}` : '',
        loc.damageOrStoryState ? `战损/演变=${loc.damageOrStoryState}` : '',
        loc.tacticalTraits?.length ? `地形特征=${loc.tacticalTraits.join('/')}` : '',
        loc.customTableMetrics?.length ? `区域指标=${loc.customTableMetrics.join('、')}` : '',
      ].filter(Boolean);
      return `${loc.title}(${loc.kind}, id=${loc.objectId})${pathStr}${extras.length > 0 ? ` — ${extras.join('；')}` : ''}`;
    });
    atlasSections.push({ text: `【地图与活跃地点】${locLines.join('；')}`, priority: 'normal' });
  }

  if (routeAlerts.length > 0) {
    atlasSections.push({
      text: `【邻接路线与耗时预警】\n${routeAlerts
        .slice(0, 6)
        .map((r) => `- ${r}`)
        .join('\n')}`,
      priority: 'normal',
    });
  }

  const nearbySummaryBits: string[] = [];
  for (const loc of activeLocations) {
    for (const nc of loc.nearbyCharacters.slice(0, 4)) {
      nearbySummaryBits.push(
        `${nc.name}(${nc.distanceHops === 0 ? `同在${loc.title}` : `距${loc.title} 1跳`}${nc.relationHint ? `, ${nc.relationHint}` : ''})`,
      );
    }
  }
  if (nearbySummaryBits.length > 0) {
    atlasSections.push({
      text: `【在场与1跳敌友雷达】${nearbySummaryBits.slice(0, 6).join('；')}`,
      priority: 'normal',
    });
  }

  if (arrivalTransitions.length > 0) {
    const trLines = arrivalTransitions.map(
      (t) =>
        `- ${t.fromTitle} → ${t.toTitle}（${t.routeSummary}）[${t.alertLevel}]${t.note ? `：${t.note}` : ''}`,
    );
    atlasSections.push({
      text: `【跨场移动推演】\n${trLines.join('\n')}`,
      priority: 'critical',
      minBudget: 240,
    });
  }

  if (fogBoundaries.length > 0) {
    atlasSections.push({
      text: `【空间迷雾红线】\n${fogBoundaries.map((b) => `- ${b}`).join('\n')}`,
      priority: 'critical',
      minBudget: 360,
    });
  }

  return {
    hasActiveAtlas: true,
    ...(atlasSections.length > 0
      ? { summaryText: composePrioritySections(atlasSections, PRELOAD_BLOCK_CHAR_QUOTAS.atlas) }
      : {}),
    routeAlerts,
    spatialTacticalPacket,
    ...(fogBoundaries.length > 0 ? { fogBoundaries } : {}),
  };
}

export function loadSafeAtlasPreloadSync(input: {
  projectPath: string;
  readContext?: NativeReadContext;
  chapterScenes: readonly SceneNode[];
  assetCards: readonly AssetCard[];
  cardIds: readonly string[];
  atlasToolPayload?: unknown;
  sceneGraph?: SceneGraph;
  episodeId?: string;
  episodeOutlines?: readonly EpisodeOutline[];
  targetOrdinal?: number;
  worldStateSnapshot?: unknown;
  relationshipGraph?: RelationshipGraph;
  customSystemTables?: readonly AtlasCustomTableInput[];
  beliefFields?: readonly AtlasBeliefField[];
  speedProfile?: TravelSpeedProfile | string;
  episodeFreeformOverride?: boolean;
  episodeOverrideReason?: string;
  maxPacketChars?: number;
}): AtlasPreloadResult {
  if (
    input.readContext?.h.kind === 'unavailable' ||
    input.readContext?.pov.kind === 'unavailable'
  ) {
    return { hasActiveAtlas: false, routeAlerts: [] };
  }

  const summarizeOpts: SummarizeAtlasWorkspaceOptions = {
    readContext: input.readContext,
    sceneGraph: input.sceneGraph,
    episodeId: input.episodeId,
    episodeOutlines: input.episodeOutlines,
    targetOrdinal: input.targetOrdinal,
    worldStateSnapshot: input.worldStateSnapshot,
    relationshipGraph: input.relationshipGraph,
    customSystemTables: input.customSystemTables,
    beliefFields: input.beliefFields,
    speedProfile: input.speedProfile,
    episodeFreeformOverride: input.episodeFreeformOverride,
    episodeOverrideReason: input.episodeOverrideReason,
    maxPacketChars: input.maxPacketChars,
  };

  // 优先消费外部/工具注入的有效 Atlas payload
  if (input.atlasToolPayload && typeof input.atlasToolPayload === 'object') {
    const parsed = input.atlasToolPayload as Partial<AtlasWorkspace> & {
      summaryText?: string;
      routeAlerts?: string[];
      spatialTacticalPacket?: MicroSpatialTacticalPacket;
      fogBoundaries?: string[];
    };
    if (typeof parsed.summaryText === 'string' && parsed.summaryText.trim()) {
      return {
        hasActiveAtlas: true,
        summaryText: truncateCompactText(parsed.summaryText, PRELOAD_BLOCK_CHAR_QUOTAS.atlas),
        routeAlerts: Array.isArray(parsed.routeAlerts) ? parsed.routeAlerts : [],
        ...(parsed.spatialTacticalPacket
          ? { spatialTacticalPacket: parsed.spatialTacticalPacket }
          : {}),
        ...(Array.isArray(parsed.fogBoundaries) ? { fogBoundaries: parsed.fogBoundaries } : {}),
      };
    }
    if (parsed.objects || parsed.maps) {
      return summarizeAtlasWorkspace(
        parsed as AtlasWorkspace,
        input.chapterScenes,
        input.assetCards,
        input.cardIds,
        summarizeOpts,
      );
    }
  }

  if (!input.projectPath || !input.projectPath.trim()) {
    return { hasActiveAtlas: false, routeAlerts: [] };
  }
  const atlasPath = path.join(input.projectPath, 'maps', 'atlas.json');
  if (!existsSync(atlasPath)) {
    return { hasActiveAtlas: false, routeAlerts: [] };
  }
  try {
    const raw = readFileSync(atlasPath, 'utf-8');
    const doc = readAtlasDocument(raw);
    if (doc.status !== 'ok') {
      return { hasActiveAtlas: false, routeAlerts: [] };
    }
    return summarizeAtlasWorkspace(
      doc.workspace,
      input.chapterScenes,
      input.assetCards,
      input.cardIds,
      summarizeOpts,
    );
  } catch {
    return { hasActiveAtlas: false, routeAlerts: [] };
  }
}

/** 渲染章内安全时间视野与日历窗（严格遵守 h !== 'unavailable' && pov !== 'character' 门禁；Omission over Stub）。 */
export function buildTimeHorizonPreloadSection(input: {
  toolOutput?: string;
  sceneGraph?: SceneGraph;
  chapterScenes: readonly SceneNode[];
  episodeId?: string;
  readContext?: NativeReadContext;
  horizonPermitted?: boolean;
  allowRawFallback?: boolean;
}): string | undefined {
  if (
    input.horizonPermitted === false ||
    input.readContext?.h.kind === 'unavailable' ||
    input.readContext?.pov.kind === 'character'
  ) {
    return undefined;
  }

  if (typeof input.toolOutput === 'string' && input.toolOutput.trim().length > 0) {
    try {
      const parsed = JSON.parse(input.toolOutput) as {
        calendars?: unknown[];
        narrativeTime?: { calendars?: unknown[] };
        scenes?: Array<{
          sceneId?: string;
          storyTime?: number;
          storyTimeLabel?: string;
          timePlanRef?: unknown;
        }>;
      };
      const calendars = parsed.calendars ?? parsed.narrativeTime?.calendars ?? [];
      const scenes = Array.isArray(parsed.scenes) ? parsed.scenes : [];
      const chapterSceneIds = new Set(input.chapterScenes.map((s) => s.id));
      const matched = scenes.filter(
        (s) => (s.sceneId && chapterSceneIds.has(s.sceneId)) || s.timePlanRef !== undefined,
      );
      if (calendars.length === 0 && matched.every((s) => !s.timePlanRef && !s.storyTimeLabel)) {
        return undefined;
      }
      const lines: string[] = [];
      if (calendars.length > 0) {
        lines.push(`- 历法与时间轴：${truncateCompactText(formatCompactPromptKv(calendars), 380)}`);
      }
      for (const s of matched.slice(0, 8)) {
        const plan = s.timePlanRef
          ? ` plan=${truncateCompactText(formatCompactPromptKv(s.timePlanRef), 120)}`
          : '';
        const label = s.storyTimeLabel ? ` (${s.storyTimeLabel})` : '';
        lines.push(`- 场 ${s.sceneId ?? '?'} @storyTime=${s.storyTime ?? '?'}${label}${plan}`);
      }
      if (lines.length === 0) return undefined;
      return truncateCompactText(
        `【章内安全时间与历法窗】\n${lines.join('\n')}`,
        PRELOAD_BLOCK_CHAR_QUOTAS.timeHorizon,
      );
    } catch {
      return truncateCompactText(
        `【章内安全时间与历法窗】\n${input.toolOutput}`,
        PRELOAD_BLOCK_CHAR_QUOTAS.timeHorizon,
      );
    }
  }

  if (input.allowRawFallback === false) {
    return undefined;
  }

  const nt = input.sceneGraph?.narrativeTime as { calendars?: unknown[] } | undefined;
  const calendars = Array.isArray(nt?.calendars) ? nt.calendars : [];
  const plannedScenes = input.chapterScenes.filter(
    (s) => s.timePlanRef !== undefined || Boolean(s.storyTimeLabel?.trim()),
  );
  if (calendars.length === 0 && plannedScenes.length === 0) return undefined;

  const lines: string[] = [];
  if (calendars.length > 0) {
    lines.push(`- 历法体系：${truncateCompactText(formatCompactPromptKv(calendars), 360)}`);
  }
  for (const s of plannedScenes.slice(0, 8)) {
    const label = s.storyTimeLabel ? `（${s.storyTimeLabel}）` : '';
    const plan = s.timePlanRef
      ? ` plan=${truncateCompactText(formatCompactPromptKv(s.timePlanRef), 120)}`
      : '';
    lines.push(`- 场 ${s.id} @storyTime=${s.storyTime}${label}${plan}`);
  }
  return truncateCompactText(
    `【章内安全时间与历法窗】\n${lines.join('\n')}`,
    PRELOAD_BLOCK_CHAR_QUOTAS.timeHorizon,
  );
}

/** 编译三曲线本章切片（emotion_curve.points[] + pacing_curve + growth_curve）；全空省略。 */
export function buildCurvesPreloadSection(input: {
  episodeId?: string;
  episodeIds?: readonly string[];
  chapterScenes: readonly SceneNode[];
  emotionCurve?: EmotionCurve | null;
  pacingCurve?: PacingCurve | null;
  growthCurves?: readonly GrowthCurve[] | null;
  readContext?: NativeReadContext;
  episodes?: readonly EpisodeOutline[];
  sceneGraph?: SceneGraph;
  assetCards?: readonly AssetCard[];
}): string | undefined {
  const lines: string[] = [];
  const mountedEpisodeIds = Array.from(
    new Set(
      [...(input.episodeIds ?? []), ...(input.episodeId ? [input.episodeId] : [])]
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  );
  const mountedEpisodeIdSet = new Set(mountedEpisodeIds);
  const sceneIds = new Set(input.chapterScenes.map((s) => s.id));
  const targetRefIds = new Set<string>([...mountedEpisodeIds, ...sceneIds]);
  for (const s of input.chapterScenes) {
    if (s.actRef) targetRefIds.add(s.actRef);
  }

  if (
    input.emotionCurve &&
    Array.isArray(input.emotionCurve.points) &&
    input.emotionCurve.points.length > 0
  ) {
    const matched = input.emotionCurve.points.filter((pt) => targetRefIds.has(pt.refId));
    if (matched.length > 0) {
      const formatted = matched.slice(0, 6).map((pt) => {
        const chars = pt.characters
          .slice(0, 4)
          .map((c) => `${c.characterId}:${c.emotion}${c.emotionEnd ? `->${c.emotionEnd}` : ''}`)
          .join('，');
        return `${pt.refId}[${pt.sceneMood ?? '情绪点'}${chars ? ` | ${chars}` : ''}]`;
      });
      lines.push(`- 情绪曲线逐场切片：${formatted.join('；')}`);
    }
  }

  if (
    input.pacingCurve &&
    Array.isArray(input.pacingCurve.points) &&
    input.pacingCurve.points.length > 0
  ) {
    const proj = projectPacingCurveForReadContext(input.pacingCurve, {
      readContext: input.readContext,
      episodes: input.episodes,
      sceneGraph: input.sceneGraph,
    });
    const points = proj.ok && proj.data ? proj.data.points : [];
    const matched = points.filter((pt) => targetRefIds.has(pt.refId));
    if (matched.length > 0) {
      const formatted = matched
        .slice(0, 6)
        .map((pt) => `${pt.refId}(张力=${pt.intensity}${pt.note ? `:${pt.note}` : ''})`);
      lines.push(`- 节奏曲线目标切片：${formatted.join('；')}`);
    }
  }

  if (input.growthCurves && input.growthCurves.length > 0 && mountedEpisodeIdSet.size > 0) {
    const proj = projectGrowthCurvesForReadContext(input.growthCurves, {
      readContext: input.readContext,
      episodes: input.episodes,
    });
    const curves = proj.ok && proj.data ? proj.data : [];
    const byId = new Map((input.assetCards ?? []).map((c) => [c.id, c.name]));
    const matched = curves.filter(
      (c) =>
        c.linked_episode_ids.some((id) => mountedEpisodeIdSet.has(id)) ||
        c.turning_points.some((tp) =>
          tp.linked_episode_ids.some((id) => mountedEpisodeIdSet.has(id)),
        ),
    );
    if (matched.length > 0) {
      const formatted = matched.slice(0, 5).map((c) => {
        const name = byId.get(c.character_id) ?? c.character_id;
        const tp = c.turning_points.find((t) =>
          t.linked_episode_ids.some((id) => mountedEpisodeIdSet.has(id)),
        );
        return `${name}(初态=${c.start_state}${tp ? ` | 本章转折=${tp.turning_point}` : ''})`;
      });
      lines.push(`- 成长弧目标切片：${formatted.join('；')}`);
    }
  }

  if (lines.length === 0) return undefined;
  return truncateCompactText(
    `【三曲线本章目标切片】\n${lines.join('\n')}`,
    PRELOAD_BLOCK_CHAR_QUOTAS.curves,
  );
}

/** 构造历史反馈扣分 + 到期伏笔 + 续草周期提醒 + 长期未出场 + story-memory 紧凑块（Omission over Stub，分级保尾防裁空）。 */
export function buildFeedbackAndMemoryPreloadSection(input: {
  duePromises?: readonly PromiseEntry[];
  cadenceRenewalReminders?: readonly string[];
  longAbsentReminders?: readonly string[];
  feedbackDeductions?: readonly string[];
  storyMemoryNotes?: readonly string[];
}): string | undefined {
  const sections: PriorityTextSection[] = [];
  if (input.duePromises && input.duePromises.length > 0) {
    const list = input.duePromises
      .slice(0, 6)
      .map(
        (p) =>
          `${p.title}(id=${p.id}${p.deadlineEpisodeId ? `, 到期=${p.deadlineEpisodeId}` : ''})：${truncateCompactText(p.summary, 60)}`,
      );
    sections.push({
      text: `- 到期/高优待收束伏笔：${list.join('；')}`,
      priority: 'critical',
      minBudget: 360,
    });
  }
  if (input.cadenceRenewalReminders && input.cadenceRenewalReminders.length > 0) {
    sections.push({
      text: `- 长线期待感续草提醒（cadenceChapters 周期防断档）：${input.cadenceRenewalReminders.slice(0, 5).join('；')}`,
      priority: 'normal',
    });
  }
  if (input.longAbsentReminders && input.longAbsentReminders.length > 0) {
    sections.push({
      text: `- 戏份与剥壳雷达提醒：${input.longAbsentReminders.slice(0, 6).join('；')}`,
      priority: 'normal',
    });
  }
  if (input.feedbackDeductions && input.feedbackDeductions.length > 0) {
    sections.push({
      text: `- 近章审核高频扣分提醒：${input.feedbackDeductions.slice(0, 6).join('；')}`,
      priority: 'critical',
      minBudget: 420,
    });
  }
  if (input.storyMemoryNotes && input.storyMemoryNotes.length > 0) {
    sections.push({
      text: `- 故事记忆锚点（story-memory）：${input.storyMemoryNotes.slice(0, 5).join('；')}`,
      priority: 'critical',
      minBudget: 320,
    });
  }
  if (sections.length === 0) return undefined;
  const header = '【伏笔 · 出场 · 历史扣分 · 记忆提醒】';
  const bodyBudget = Math.max(120, PRELOAD_BLOCK_CHAR_QUOTAS.feedbackAndMemory - header.length - 1);
  return `${header}\n${composePrioritySections(sections, bodyBudget)}`;
}

const DRAMATIC_MISALIGNMENT_KIND_LABEL: Readonly<Record<DramaticMisalignment['kind'], string>> = {
  skill_scene_mismatch: '技能-场景错位',
  identity_value_mismatch: '身份-三观错位',
  forced_persona_contrast: '伪装-本性反差',
};

export interface DramaticMisalignmentMatchResult {
  matchedCues: string[];
  cueText: string;
  summaryLine: string;
}

/**
 * 纯代码确定性匹配角色 `dramaticMisalignment.triggerSceneCues` 与本章场景语境：
 * - 零 LLM、零猜测；大小写不敏感子串命中任一 `triggerSceneCues` 即产 `dramaticMisalignmentCue`；
 * - 未配置或零命中返 `undefined`（Omission over Stub）。
 */
export function matchDramaticMisalignmentCue(params: {
  actorName: string;
  misalignment: DramaticMisalignment | null | undefined;
  chapterScenes?: readonly SceneNode[];
  assetCards?: readonly AssetCard[];
  brief?: Partial<ChapterBrief>;
  episodeTitle?: string;
  episodeSummary?: string;
  sceneSummary?: string;
}): DramaticMisalignmentMatchResult | undefined {
  const dm = params.misalignment;
  if (!dm || !Array.isArray(dm.triggerSceneCues) || dm.triggerSceneCues.length === 0) {
    return undefined;
  }

  const cardNameById = new Map<string, string>();
  for (const c of params.assetCards ?? []) {
    if (c?.id && c?.name) cardNameById.set(c.id, c.name);
  }

  const haystackParts: string[] = [];
  if (params.sceneSummary?.trim()) haystackParts.push(params.sceneSummary.trim());
  if (params.episodeTitle?.trim()) haystackParts.push(params.episodeTitle.trim());
  if (params.episodeSummary?.trim()) haystackParts.push(params.episodeSummary.trim());
  if (params.brief?.goal?.trim()) haystackParts.push(params.brief.goal.trim());
  if (params.brief?.opening?.trim()) haystackParts.push(params.brief.opening.trim());
  if (params.brief?.ending?.trim()) haystackParts.push(params.brief.ending.trim());
  for (const sc of params.chapterScenes ?? []) {
    const rec = sc as unknown as Record<string, unknown>;
    for (const key of [
      'title',
      'summary',
      'purpose',
      'location',
      'locationRef',
      'narrative_function',
      'storyTimeLabel',
    ]) {
      const val = rec[key];
      if (typeof val === 'string' && val.trim()) haystackParts.push(val.trim());
    }
    for (const tag of sc.lineTags ?? []) {
      if (tag.trim()) haystackParts.push(tag.trim());
    }
    for (const ref of sc.assetRefs ?? []) {
      const cardName = cardNameById.get(ref);
      if (cardName) haystackParts.push(cardName);
    }
  }

  const haystackLower = haystackParts.join('\n').toLowerCase();
  if (!haystackLower) return undefined;

  const matchedCues: string[] = [];
  for (const rawCue of dm.triggerSceneCues) {
    const cue = rawCue.trim();
    if (!cue) continue;
    if (haystackLower.includes(cue.toLowerCase()) && !matchedCues.includes(cue)) {
      matchedCues.push(cue);
    }
  }
  if (matchedCues.length === 0) return undefined;

  const kindLabel = DRAMATIC_MISALIGNMENT_KIND_LABEL[dm.kind] ?? dm.kind;
  const cueText = truncateCompactText(
    `[${kindLabel}|命中:${matchedCues.slice(0, 2).join('/')}] 内里「${dm.innerTraitOrSkill}」撞上表层「${dm.outerRoleOrContext}」→ ${dm.expectedIronyPayoff}`,
    160,
  );
  const summaryLine = `${params.actorName}：${cueText}`;
  return { matchedCues, cueText, summaryLine };
}

/**
 * 确定性压缩 `UndercurrentCollisionItem[]` 至 `<= maxChars`（默认 900 字）且最多 Top 4 条，
 * 严守 `.min(1).optional()` 二态契约（空数组返回 `undefined`）。
 */
export function compactUndercurrentCollisions(
  items: readonly UndercurrentCollisionItem[],
  maxChars = WORLD_SIM_UNDERCURRENT_COLLISIONS_MAX_CHARS,
  maxItems = 4,
): UndercurrentCollisionItem[] | undefined {
  if (!Array.isArray(items) || items.length === 0 || maxChars <= 0 || maxItems <= 0) {
    return undefined;
  }

  const current: UndercurrentCollisionItem[] = items.slice(0, maxItems).map((item) => ({
    itemId: item.itemId,
    kind: item.kind,
    sourceLabel: item.sourceLabel.trim() || item.itemId,
    whatIsHappeningOffstage: item.whatIsHappeningOffstage.trim() || item.sourceLabel,
    howItMayCollideWithScene: item.howItMayCollideWithScene.trim() || '可能与本章产生暗流交汇',
    isOptionalHook: item.isOptionalHook !== false,
    ...(item.targetEpisodeId?.trim() ? { targetEpisodeId: item.targetEpisodeId.trim() } : {}),
  }));

  const fits = (arr: readonly UndercurrentCollisionItem[]): boolean =>
    JSON.stringify(arr).length <= maxChars;
  if (fits(current)) return current;

  // Pass 1: tighten verbose fields
  for (const item of current) {
    item.sourceLabel = truncateCompactText(item.sourceLabel, 36);
    item.whatIsHappeningOffstage = truncateCompactText(item.whatIsHappeningOffstage, 84);
    item.howItMayCollideWithScene = truncateCompactText(item.howItMayCollideWithScene, 64);
  }
  if (fits(current)) return current;

  // Pass 2: tighter per-item budget
  for (const item of current) {
    item.sourceLabel = truncateCompactText(item.sourceLabel, 24);
    item.whatIsHappeningOffstage = truncateCompactText(item.whatIsHappeningOffstage, 48);
    item.howItMayCollideWithScene = truncateCompactText(item.howItMayCollideWithScene, 36);
    delete item.targetEpisodeId;
  }
  if (fits(current)) return current;

  // Pass 3: drop lower-priority trailing items
  while (current.length > 1 && !fits(current)) {
    current.pop();
  }
  if (fits(current)) return current;

  // Pass 4: shrink last remaining item while preserving non-empty schema invariants
  const last = current[0];
  if (!last) return undefined;
  for (const cap of [28, 18, 10, 4]) {
    last.sourceLabel = truncateCompactText(last.sourceLabel, cap) || '暗';
    last.whatIsHappeningOffstage = truncateCompactText(last.whatIsHappeningOffstage, cap) || '暗';
    last.howItMayCollideWithScene = truncateCompactText(last.howItMayCollideWithScene, cap) || '撞';
    if (fits(current)) return current;
  }

  return fits(current) ? current : undefined;
}

export interface CompileUndercurrentCollisionsInput {
  autonomyMode?: WorldSimAutonomyMode;
  episodeId?: string;
  episodeIds?: readonly string[];
  storyUnitEpisodeIds?: readonly string[];
  currentStoryTimeDays?: number;
  onStageCharacterIds?: ReadonlySet<string> | readonly string[];
  sceneLocationIds?: ReadonlySet<string> | readonly string[];
  actorClocks?: readonly ActorAgendaClock[];
  factionClocks?: readonly FactionWorldClock[];
  ripples?: readonly CausalRipple[];
  maxChars?: number;
  maxItems?: number;
  atlasWorkspace?: AtlasWorkspace | null;
  atlasOverlays?: readonly WorldSimAtlasOverlay[];
}

const ACTIVE_AGENDA_STEP_STATUSES = new Set<string>([
  'pending',
  'in_progress',
  'completed_offstage',
]);

/** 筛选预计在本章/本单元撞车的 Top 4 活跃暗流（排除 deferred/ignored），严守 <= 900 字配额。 */
export function compileUndercurrentCollisions(
  input: CompileUndercurrentCollisionsInput,
): UndercurrentCollisionItem[] | undefined {
  if (input.autonomyMode === 'passive_ledger') return undefined;
  const targetEpSet = new Set<string>(
    [input.episodeId ?? '', ...(input.episodeIds ?? [])].map((e) => e.trim()).filter(Boolean),
  );
  const unitEpSet = new Set<string>(
    (input.storyUnitEpisodeIds ?? []).map((e) => e?.trim() ?? '').filter(Boolean),
  );
  const onStageSet = new Set<string>(
    input.onStageCharacterIds instanceof Set
      ? [...input.onStageCharacterIds]
      : (input.onStageCharacterIds ?? []),
  );
  const locationSet = new Set<string>(
    input.sceneLocationIds instanceof Set
      ? [...input.sceneLocationIds]
      : (input.sceneLocationIds ?? []),
  );

  interface ScoredCollision {
    score: number;
    kindRank: number;
    item: UndercurrentCollisionItem;
  }
  const scored: ScoredCollision[] = [];

  // 1. ActorAgendaClock（仅活跃 S/A，排除 deferred / ignored）
  for (const clock of input.actorClocks ?? []) {
    if (!clock || !clock.clockId) continue;
    if (clock.authorOverride === 'deferred' || clock.authorOverride === 'ignored') continue;
    const activeStep = [...(clock.steps ?? [])]
      .sort((a, b) => a.order - b.order)
      .find((s) => ACTIVE_AGENDA_STEP_STATUSES.has(s.status));
    if (!activeStep) continue;

    let score = 0;
    const reasons: string[] = [];
    if (clock.authorOverride === 'pinned') {
      score += 100;
      reasons.push('作者置顶暗流');
    }
    const nextEp = clock.nextCollisionEpisodeId?.trim();
    const stepTargetEp = activeStep.triggerCondition?.targetEpisodeId?.trim();
    if ((nextEp && targetEpSet.has(nextEp)) || (stepTargetEp && targetEpSet.has(stepTargetEp))) {
      score += 80;
      reasons.push('预计在本章与主线交汇');
    } else if ((nextEp && unitEpSet.has(nextEp)) || (stepTargetEp && unitEpSet.has(stepTargetEp))) {
      score += 45;
      reasons.push('预计在本单元内交汇');
    }
    if (onStageSet.has(clock.actorId)) {
      score += 50;
      reasons.push('棋手本章在场');
    }
    const reqLoc = activeStep.triggerCondition?.requiredLocationId?.trim();
    if (reqLoc && locationSet.has(reqLoc)) {
      score += 45;
      reasons.push('目标地点重合');
    }
    if (
      clock.flipThreshold?.triggered ||
      (typeof clock.flipThreshold?.currentPressure === 'number' &&
        clock.flipThreshold.currentPressure >= ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD)
    ) {
      score += 35;
      reasons.push(`倒戈压力 ${clock.flipThreshold.currentPressure}/100`);
    }
    if (
      typeof activeStep.triggerCondition?.targetStoryTimeDays === 'number' &&
      typeof input.currentStoryTimeDays === 'number' &&
      activeStep.triggerCondition.targetStoryTimeDays <= input.currentStoryTimeDays + 3
    ) {
      score += 30;
      reasons.push('故事时间窗口将至');
    }

    if (score <= 0) continue;

    const slipPart = activeStep.detectableSlipCue?.trim()
      ? `；可侦测马脚：${activeStep.detectableSlipCue.trim()}`
      : '';
    const collisionHint =
      clock.nextCollisionHint?.trim() ||
      (reasons.length > 0
        ? `${reasons.join('、')}，可作暗线交锋/埋钩切口`
        : '可能与本章剧情产生暗流交汇');

    scored.push({
      score,
      kindRank: 0,
      item: {
        itemId: clock.clockId,
        kind: 'actor_agenda',
        sourceLabel: `${clock.actorName}·${clock.agendaTitle}`,
        whatIsHappeningOffstage: `${activeStep.title}：${activeStep.defaultUnmannedAction}${slipPart}`,
        howItMayCollideWithScene: collisionHint,
        isOptionalHook: clock.authorOverride !== 'pinned',
        ...(nextEp || stepTargetEp ? { targetEpisodeId: nextEp || stepTargetEp } : {}),
      },
    });
  }

  // 2. CausalRipple（仅 in_transit / arrived，排除 deferred / ignored / manifested / rolled_back）
  for (const ripple of input.ripples ?? []) {
    if (!ripple || !ripple.rippleId) continue;
    if (ripple.status !== 'in_transit' && ripple.status !== 'arrived') continue;

    let score = 0;
    const reasons: string[] = [];
    if (ripple.status === 'arrived') {
      score += 85;
      reasons.push('延迟因果涟漪已抵达');
    }
    const arrEp = ripple.estimatedArrivalEpisodeId?.trim();
    if (arrEp && targetEpSet.has(arrEp)) {
      score += 80;
      reasons.push('预计本章送达');
    } else if (arrEp && unitEpSet.has(arrEp)) {
      score += 45;
      reasons.push('预计本单元送达');
    }
    if (typeof input.currentStoryTimeDays === 'number') {
      if (ripple.etaStoryTimeDays <= input.currentStoryTimeDays) {
        score += 75;
        if (!reasons.includes('延迟因果涟漪已抵达')) reasons.push('抵达时刻已至');
      } else if (ripple.etaStoryTimeDays <= input.currentStoryTimeDays + 3) {
        score += 40;
        reasons.push('即将送达');
      }
    }
    if (ripple.targetActorIds?.some((id) => onStageSet.has(id))) {
      score += 45;
      reasons.push('直指在场角色');
    }
    if (ripple.targetNodeId && locationSet.has(ripple.targetNodeId)) {
      score += 40;
      reasons.push('波及本场地点');
    }

    if (score <= 0) continue;

    scored.push({
      score,
      kindRank: 1,
      item: {
        itemId: ripple.rippleId,
        kind: 'causal_ripple',
        sourceLabel: `因果涟漪·${ripple.expectedConsequenceKind}`,
        whatIsHappeningOffstage: ripple.originEventSummary,
        howItMayCollideWithScene:
          ripple.consequenceSummary?.trim() ||
          `${reasons.join('、')}（通道=${ripple.channelKind}）`,
        isOptionalHook: true,
        ...(arrEp ? { targetEpisodeId: arrEp } : {}),
      },
    });
  }

  // 3. FactionWorldClock（仅 active / triggered，排除 deferred / ignored / paused / manifested / archived）
  for (const fc of input.factionClocks ?? []) {
    if (!fc || !fc.clockId) continue;
    if (
      fc.authorOverride === 'deferred' ||
      fc.authorOverride === 'ignored' ||
      fc.authorOverride === 'paused'
    ) {
      continue;
    }
    if (fc.status !== 'active' && fc.status !== 'triggered') continue;
    let score = 0;
    const reasons: string[] = [];
    const impactEp = fc.estimatedImpactEpisodeId?.trim();
    if (impactEp && targetEpSet.has(impactEp)) {
      score += 80;
      reasons.push('预计本章爆发影响');
    } else if (impactEp && unitEpSet.has(impactEp)) {
      score += 45;
      reasons.push('预计本单元影响');
    }
    if (fc.status === 'triggered') {
      score += 70;
      reasons.push('宏观时钟已满格触发');
    } else if (fc.segmentsTotal - fc.segmentsFilled <= 1) {
      score += 55;
      reasons.push(`临近触发(${fc.segmentsFilled}/${fc.segmentsTotal})`);
    }
    if (fc.affectedAtlasNodeIds?.some((nid) => locationSet.has(nid))) {
      score += 50;
      reasons.push('笼罩本场地点');
    }
    if (score <= 0) continue;
    scored.push({
      score,
      kindRank: 2,
      item: {
        itemId: fc.clockId,
        kind: 'faction_clock',
        sourceLabel: `${fc.title}（${fc.segmentsFilled}/${fc.segmentsTotal}）`,
        whatIsHappeningOffstage: `${fc.stageLabel}：${fc.nextStageEffectSummary}`,
        howItMayCollideWithScene: `${reasons.join('、')}，可体现为局势压迫或风声变化`,
        isOptionalHook: true,
        ...(impactEp ? { targetEpisodeId: impactEp } : {}),
      },
    });
  }

  if (input.atlasWorkspace) {
    try {
      for (const item of buildUndercurrentGeoSoftHints(input)) {
        scored.push({ score: 15, kindRank: 3, item });
      }
    } catch {}
  }
  if (scored.length === 0) return undefined;
  scored.sort(
    (a, b) =>
      b.score - a.score || a.kindRank - b.kindRank || a.item.itemId.localeCompare(b.item.itemId),
  );

  return compactUndercurrentCollisions(
    scored.map((s) => s.item),
    input.maxChars ?? WORLD_SIM_UNDERCURRENT_COLLISIONS_MAX_CHARS,
    input.maxItems ?? 4,
  );
}

/**
 * 确定性压缩 `SceneAgendaSubtextItem[]` 至 `<= maxChars`（默认 1200 字），
 * 保持 schema 合法（空可选数组自动删键，整体空返回 `undefined`）。
 */
export function compactSceneAgendaSubtexts(
  items: readonly SceneAgendaSubtextItem[],
  maxChars = WORLD_SIM_SCENE_AGENDA_SUBTEXTS_MAX_CHARS,
): SceneAgendaSubtextItem[] | undefined {
  if (!Array.isArray(items) || items.length === 0 || maxChars <= 0) return undefined;

  const current: SceneAgendaSubtextItem[] = items.map((item) => ({
    actorId: item.actorId,
    actorName: item.actorName.trim() || item.actorId,
    tier: item.tier,
    publicStance: item.publicStance.trim() || '维持明面立场',
    privateScheme: item.privateScheme.trim() || '暗中谋划自身利益',
    ...(item.localSuperiorityCards && item.localSuperiorityCards.length > 0
      ? {
          localSuperiorityCards: item.localSuperiorityCards
            .slice(0, 5)
            .map((s: string) => s.trim())
            .filter(Boolean),
        }
      : {}),
    ...(item.cognitiveBlindSpots && item.cognitiveBlindSpots.length > 0
      ? {
          cognitiveBlindSpots: item.cognitiveBlindSpots
            .slice(0, 6)
            .map((s: string) => s.trim())
            .filter(Boolean),
        }
      : {}),
    ...(item.dramaticMisalignmentCue?.trim()
      ? { dramaticMisalignmentCue: item.dramaticMisalignmentCue.trim() }
      : {}),
    ...(typeof item.flipPressure === 'number' && Number.isFinite(item.flipPressure)
      ? { flipPressure: Math.max(0, Math.min(100, item.flipPressure)) }
      : {}),
  }));

  for (const item of current) {
    if (item.localSuperiorityCards && item.localSuperiorityCards.length === 0)
      delete item.localSuperiorityCards;
    if (item.cognitiveBlindSpots && item.cognitiveBlindSpots.length === 0)
      delete item.cognitiveBlindSpots;
  }

  const fits = (arr: readonly SceneAgendaSubtextItem[]): boolean =>
    JSON.stringify(arr).length <= maxChars;
  if (fits(current)) return current;

  // Pass 1: tighten verbose fields while keeping all items & dramaticMisalignmentCue
  for (const item of current) {
    item.publicStance = truncateCompactText(item.publicStance, 64);
    item.privateScheme = truncateCompactText(item.privateScheme, 72);
    if (item.dramaticMisalignmentCue) {
      item.dramaticMisalignmentCue = truncateCompactText(item.dramaticMisalignmentCue, 110);
    }
    if (item.localSuperiorityCards) {
      item.localSuperiorityCards = item.localSuperiorityCards
        .slice(0, 3)
        .map((s) => truncateCompactText(s, 32));
    }
    if (item.cognitiveBlindSpots) {
      item.cognitiveBlindSpots = item.cognitiveBlindSpots
        .slice(0, 3)
        .map((s) => truncateCompactText(s, 40));
    }
  }
  if (fits(current)) return current;

  // Pass 2: tighter per-actor text & smaller lists
  for (const item of current) {
    item.publicStance = truncateCompactText(item.publicStance, 40);
    item.privateScheme = truncateCompactText(item.privateScheme, 48);
    if (item.dramaticMisalignmentCue) {
      item.dramaticMisalignmentCue = truncateCompactText(item.dramaticMisalignmentCue, 72);
    }
    if (item.localSuperiorityCards) {
      item.localSuperiorityCards = item.localSuperiorityCards
        .slice(0, 2)
        .map((s) => truncateCompactText(s, 22));
    }
    if (item.cognitiveBlindSpots) {
      item.cognitiveBlindSpots = item.cognitiveBlindSpots
        .slice(0, 2)
        .map((s) => truncateCompactText(s, 28));
    }
  }
  if (fits(current)) return current;

  // Pass 3: shed secondary arrays before dropping actors
  for (const item of current) {
    item.publicStance = truncateCompactText(item.publicStance, 28);
    item.privateScheme = truncateCompactText(item.privateScheme, 32);
    if (item.dramaticMisalignmentCue) {
      item.dramaticMisalignmentCue = truncateCompactText(item.dramaticMisalignmentCue, 56);
    }
    delete item.localSuperiorityCards;
    if (fits(current)) return current;
    delete item.cognitiveBlindSpots;
    if (fits(current)) return current;
  }

  // Pass 4: drop trailing actors
  while (current.length > 1 && !fits(current)) {
    current.pop();
  }
  if (fits(current)) return current;

  // Pass 5: shrink final remaining actor
  const last = current[0];
  if (!last) return undefined;
  delete last.dramaticMisalignmentCue;
  delete last.flipPressure;
  for (const cap of [24, 16, 8, 4]) {
    last.actorName = truncateCompactText(last.actorName, cap) || '角';
    last.publicStance = truncateCompactText(last.publicStance, cap) || '明';
    last.privateScheme = truncateCompactText(last.privateScheme, cap) || '暗';
    if (fits(current)) return current;
  }

  return fits(current) ? current : undefined;
}

export interface CompileSceneAgendaSubtextsInput {
  assetCards?: readonly AssetCard[];
  chapterScenes?: readonly SceneNode[];
  onStageCharacterIds?: ReadonlySet<string> | readonly string[];
  actorClocks?: readonly ActorAgendaClock[];
  ripples?: readonly CausalRipple[];
  cognitionSnapshot?: unknown;
  growthCurves?: readonly GrowthCurve[];
  brief?: Partial<ChapterBrief>;
  episodeTitle?: string;
  episodeSummary?: string;
  sceneSummary?: string;
  maxChars?: number;
  allowAdult?: boolean;
}

export interface CompileSceneAgendaSubtextsResult {
  sceneAgendaSubtexts?: SceneAgendaSubtextItem[];
  dramaticMisalignmentHits?: string[];
}

function extractActorCognitiveBlindSpots(
  actorId: string,
  cognitionSnapshot: unknown,
  inTransitRipples: readonly CausalRipple[] | undefined,
  allowAdult?: boolean,
): string[] {
  const blindSpots: string[] = [];
  const pushUnique = (text: string) => {
    const clean = text.trim();
    if (clean && !blindSpots.includes(clean) && blindSpots.length < 6) {
      blindSpots.push(clean);
    }
  };

  const cog = cognitionSnapshot as
    | {
        characters?: Array<{
          characterSubjectId?: string;
          characterId?: string;
          facts?: Array<{
            path?: string;
            claim?: string;
            summary?: string;
            status?: string;
            belief?: unknown;
          }>;
        }>;
        narrativeState?: {
          knowledge?: Array<{
            characterCardId?: string;
            characterId?: string;
            status?: string;
            claim?: unknown;
            summary?: string;
          }>;
        };
      }
    | undefined;

  if (cog && typeof cog === 'object') {
    for (const ch of cog.characters ?? []) {
      const chId = ch.characterSubjectId ?? ch.characterId;
      if (chId !== actorId) continue;
      for (const f of ch.facts ?? []) {
        const status = typeof f.status === 'string' ? f.status.trim().toLowerCase() : '';
        if (
          status === 'unaware' ||
          status === 'false_belief' ||
          status === 'deceived' ||
          status === 'misled' ||
          status === 'unknown'
        ) {
          const desc = f.summary?.trim() || f.claim?.trim() || f.path?.trim() || '';
          if (desc) {
            const label =
              status === 'false_belief' || status === 'deceived' || status === 'misled'
                ? '误判'
                : '未知';
            pushUnique(`${label}:${desc}`);
          }
        }
      }
    }
    for (const item of cog.narrativeState?.knowledge ?? []) {
      const chId = item.characterCardId ?? item.characterId;
      if (chId !== actorId) continue;
      const status = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
      if (
        status === 'unaware' ||
        status === 'false_belief' ||
        status === 'deceived' ||
        status === 'misled'
      ) {
        const desc =
          item.summary?.trim() ||
          (typeof item.claim === 'string'
            ? item.claim.trim()
            : item.claim
              ? formatCompactPromptKv(item.claim)
              : '');
        if (desc) {
          pushUnique(`${status === 'unaware' ? '未知' : '误判'}:${truncateCompactText(desc, 48)}`);
        }
      }
    }
  }

  for (const ripple of inTransitRipples ?? []) {
    if (ripple.status !== 'in_transit') continue;
    if (ripple.targetActorIds?.includes(actorId)) {
      pushUnique(`尚未获知:${truncateCompactText(ripple.originEventSummary, 40)}`);
    }
  }
  for (const cue of extractConflictRumorSubtextCues(
    actorId,
    cognitionSnapshot,
    allowAdult === true,
  )) {
    pushUnique(cue);
  }

  return blindSpots;
}

/** 编译在场 S/A 级活棋手明暗潜台词卡（B/C 级零计算，配额 `<= 1200` 字）。 */
export function compileSceneAgendaSubtexts(
  input: CompileSceneAgendaSubtextsInput,
): CompileSceneAgendaSubtextsResult {
  const cards = input.assetCards ?? [];
  if (cards.length === 0) return {};

  const onStageIds = new Set<string>();
  if (input.onStageCharacterIds instanceof Set) {
    for (const id of input.onStageCharacterIds) {
      if (id.trim()) onStageIds.add(id.trim());
    }
  } else if (Array.isArray(input.onStageCharacterIds)) {
    for (const id of input.onStageCharacterIds) {
      if (typeof id === 'string' && id.trim()) onStageIds.add(id.trim());
    }
  }
  for (const sc of input.chapterScenes ?? []) {
    for (const ref of sc.assetRefs ?? []) {
      if (typeof ref === 'string' && ref.trim()) onStageIds.add(ref.trim());
    }
  }
  if (onStageIds.size === 0) return {};

  const clockByActorId = new Map<string, ActorAgendaClock>();
  for (const clock of input.actorClocks ?? []) {
    if (!clock?.actorId || clock.authorOverride === 'ignored') continue;
    if (!clockByActorId.has(clock.actorId)) {
      clockByActorId.set(clock.actorId, clock);
    }
  }

  const lockedSceneSubtextsByActor = new Map<string, string[]>();
  const globalLockedSceneSubtexts: string[] = [];
  for (const sc of input.chapterScenes ?? []) {
    const bp = sc.craftBlueprint;
    const subtext = bp?.staging?.subtext?.trim();
    if (!subtext) continue;
    const isAuthorLocked =
      bp?.authoredBy === 'author_discussion' ||
      bp?.authoredBy === 'manual_ui' ||
      bp?.authoredBy !== 'director_auto';
    if (!isAuthorLocked) continue;
    if (!globalLockedSceneSubtexts.includes(subtext)) globalLockedSceneSubtexts.push(subtext);
    for (const ref of sc.assetRefs ?? []) {
      const list = lockedSceneSubtextsByActor.get(ref) ?? [];
      if (!list.includes(subtext)) list.push(subtext);
      lockedSceneSubtextsByActor.set(ref, list);
    }
  }

  const rawItems: Array<{ rank: number; item: SceneAgendaSubtextItem }> = [];
  const dramaticMisalignmentHits: string[] = [];

  for (const card of cards) {
    if (!card || card.type !== 'character' || !onStageIds.has(card.id)) continue;
    const tier = resolveEffectiveCharacterTier(card, input.growthCurves);
    if (tier !== 'S' && tier !== 'A') continue;

    const clock = clockByActorId.get(card.id);
    const autonomy = card.npcAutonomy;
    const dramaticBone = card.dramaticBone;
    const hasAutonomy = Boolean(
      autonomy &&
        (autonomy.independentAgenda?.trim() ||
          autonomy.localSuperiority?.trim() ||
          autonomy.resourceCeiling?.trim() ||
          autonomy.flipPrerequisites?.trim()),
    );
    const hasDramaticBone = Boolean(
      dramaticBone &&
        (dramaticBone.coreNeed?.trim() ||
          dramaticBone.dramaticFlaw?.trim() ||
          dramaticBone.psychology?.trim() ||
          dramaticBone.sociology?.trim()),
    );
    const actorLockedSubtexts =
      lockedSceneSubtextsByActor.get(card.id) ??
      (globalLockedSceneSubtexts.length > 0 ? globalLockedSceneSubtexts : []);
    const authoritativeLockedSubtext = actorLockedSubtexts[0];
    const misalignmentMatch = matchDramaticMisalignmentCue({
      actorName: card.name,
      misalignment: card.dramaticMisalignment,
      chapterScenes: input.chapterScenes,
      assetCards: cards,
      brief: input.brief,
      episodeTitle: input.episodeTitle,
      episodeSummary: input.episodeSummary,
      sceneSummary: input.sceneSummary,
    });
    if (misalignmentMatch) {
      dramaticMisalignmentHits.push(misalignmentMatch.summaryLine);
    }

    // Omission over Stub: skip S/A actors without clock, npcAutonomy, dramaticBone, locked subtext, or matched dramaticMisalignment
    if (
      !clock &&
      !hasAutonomy &&
      !hasDramaticBone &&
      !authoritativeLockedSubtext &&
      !misalignmentMatch
    )
      continue;

    const publicStance =
      clock?.publicStance?.trim() ||
      card.personality?.surface?.trim() ||
      dramaticBone?.sociology?.trim() ||
      card.dramaticMisalignment?.outerRoleOrContext?.trim() ||
      card.basics?.occupation?.trim() ||
      card.basics?.faction?.trim() ||
      '维持既有公开立场';

    const basePrivateScheme =
      clock?.privateScheme?.trim() ||
      autonomy?.independentAgenda?.trim() ||
      dramaticBone?.coreNeed?.trim() ||
      dramaticBone?.psychology?.trim() ||
      card.personality?.innerTruth?.trim() ||
      card.desireAndBottomline?.coreDesire?.trim() ||
      card.dramaticMisalignment?.innerTraitOrSkill?.trim() ||
      '暗中守住自身核心诉求';
    // Author-locked scene subtext is authoritative: WorldSim augments, never contradicts it.
    const privateScheme = authoritativeLockedSubtext
      ? basePrivateScheme.includes(authoritativeLockedSubtext)
        ? basePrivateScheme
        : `【作者锁定场潜台词（权威约束）】${authoritativeLockedSubtext}｜背景动机补充：${basePrivateScheme}`
      : basePrivateScheme;

    const superiorityCards: string[] = [];
    if (clock?.activeSuperiorityChips?.length) {
      for (const chip of clock.activeSuperiorityChips) {
        if (chip.trim() && !superiorityCards.includes(chip.trim())) {
          superiorityCards.push(chip.trim());
        }
      }
    } else if (autonomy?.localSuperiority?.trim()) {
      for (const part of autonomy.localSuperiority.split(/[；;、,\n]+/)) {
        const clean = part.trim();
        if (clean && !superiorityCards.includes(clean) && superiorityCards.length < 5) {
          superiorityCards.push(clean);
        }
      }
    }

    const blindSpots = extractActorCognitiveBlindSpots(
      card.id,
      input.cognitionSnapshot,
      input.ripples,
      input.allowAdult,
    );

    const item: SceneAgendaSubtextItem = {
      actorId: card.id,
      actorName: card.name,
      tier,
      publicStance,
      privateScheme,
      ...(superiorityCards.length > 0
        ? { localSuperiorityCards: superiorityCards.slice(0, 5) }
        : {}),
      ...(blindSpots.length > 0 ? { cognitiveBlindSpots: blindSpots.slice(0, 6) } : {}),
      ...(misalignmentMatch ? { dramaticMisalignmentCue: misalignmentMatch.cueText } : {}),
      ...(typeof clock?.flipThreshold?.currentPressure === 'number'
        ? { flipPressure: Math.max(0, Math.min(100, clock.flipThreshold.currentPressure)) }
        : {}),
    };

    const rank =
      (tier === 'S' ? 40 : 20) +
      (clock ? 30 : 0) +
      (misalignmentMatch ? 25 : 0) +
      (blindSpots.length > 0 ? 10 : 0);
    rawItems.push({ rank, item });
  }

  if (rawItems.length === 0) {
    return dramaticMisalignmentHits.length > 0 ? { dramaticMisalignmentHits } : {};
  }

  rawItems.sort((a, b) => b.rank - a.rank || a.item.actorId.localeCompare(b.item.actorId));
  const compacted = compactSceneAgendaSubtexts(
    rawItems.map((r) => r.item),
    input.maxChars ?? WORLD_SIM_SCENE_AGENDA_SUBTEXTS_MAX_CHARS,
  );

  return {
    ...(compacted && compacted.length > 0 ? { sceneAgendaSubtexts: compacted } : {}),
    ...(dramaticMisalignmentHits.length > 0 ? { dramaticMisalignmentHits } : {}),
  };
}

/** L2 写前世界与局势推演门：纯代码确定性汇算 WorldSimulationSheet 与动态必查清单 requiredToolCheckSpecs。 */
export interface WorldSimulationGateInput {
  episodeId?: string;
  episodeIds?: readonly string[];
  storyUnitEpisodeIds?: readonly string[];
  isColdStartFirstChapter: boolean;
  readContext?: NativeReadContext;
  sceneGraph?: SceneGraph;
  chapterScenes: readonly SceneNode[];
  brief: ChapterBrief;
  assetCards?: readonly AssetCard[];
  growthCurves?: readonly GrowthCurve[];
  episodeTitle?: string;
  episodeSummary?: string;
  worldStateSnapshot?: unknown;
  cognitionSnapshot?: unknown;
  presenceSignals?: readonly unknown[];
  hasActiveAtlas: boolean;
  atlasRouteAlerts?: readonly string[];
  taboos?: readonly string[];
  userConstraints?: readonly string[];
  preflightWarnings?: readonly PreflightStaleWarning[];
  staleFields?: readonly string[];
  duePromises?: readonly PromiseEntry[];
  hasWorldStoreData?: boolean;
  amendmentOverlay?: ReadonlyArray<{
    subjectId?: string;
    path?: string;
    op?: string;
    value?: unknown;
    storyTime?: number;
  }>;
  effectiveStateWithAmendments?: unknown;
  customSystemTables?: ReadonlyArray<{
    tableId?: string;
    name?: string;
    hud?: string;
    def?: CustomWorldTableDef;
    rows?: readonly CustomTableRow[];
  }>;
  customTableSnapshots?: CustomTableEvalSnapshotMap;
  worldSimAutonomyMode?: WorldSimAutonomyMode;
  actorAgendaClocks?: readonly ActorAgendaClock[];
  factionWorldClocks?: readonly FactionWorldClock[];
  causalRipples?: readonly CausalRipple[];
  currentStoryTimeDays?: number;
  precomputedUndercurrentCollisions?: readonly UndercurrentCollisionItem[];
  precomputedSceneAgendaSubtexts?: readonly SceneAgendaSubtextItem[];
  allowAdult?: boolean;
  cardSchema?: CardSchemaSpec | null;
  targetOrdinal?: number;
  temporalFacts?: readonly TemporalFactLagRecord[];
  worldPatches?: readonly WorldPatch[];
}

export interface WorldSimulationGateResult {
  worldSimulationSheet?: WorldSimulationSheet;
  requiredToolCheckSpecs: RequiredToolCheckSpec[];
  undercurrentCollisions?: UndercurrentCollisionItem[];
  sceneAgendaSubtexts?: SceneAgendaSubtextItem[];
  dramaticMisalignmentHits?: string[];
}

export const ON_STAGE_STATE_SUMMARY_CHAR_LIMIT = 420;

function formatSubjectStateReadable(stateObj: Record<string, unknown>, maxChars: number): string {
  const entries = Object.entries(stateObj).filter(
    ([, v]) => v !== undefined && v !== null && v !== '',
  );
  if (entries.length === 0) return '';
  const formatted = entries
    .map(([k, v]) => {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        return `${k}=${String(v)}`;
      }
      return `${k}=${formatCompactPromptKv(v)}`;
    })
    .join('，');
  return truncateCompactText(formatted, maxChars);
}

function summarizeOnStageBaseline(
  input: WorldSimulationGateInput,
  suppressedCardIds?: ReadonlySet<string>,
): string[] {
  if (input.readContext?.t.kind === 'unknown') return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const cardById = new Map((input.assetCards ?? []).map((c) => [c.id, c.name]));
  const addLine = (subjectId: string, stateObj: unknown) => {
    if (seen.has(subjectId) || suppressedCardIds?.has(subjectId) || out.length >= 12) return;
    if (
      !stateObj ||
      typeof stateObj !== 'object' ||
      Array.isArray(stateObj) ||
      Object.keys(stateObj).length === 0
    )
      return;
    const rendered = formatSubjectStateReadable(
      stripInternalEpistemicStateKeys(stateObj as Record<string, unknown>),
      ON_STAGE_STATE_SUMMARY_CHAR_LIMIT,
    );
    if (!rendered) return;
    seen.add(subjectId);
    const label = cardById.get(subjectId) ? `${cardById.get(subjectId)}(${subjectId})` : subjectId;
    out.push(`${label}: ${rendered}`);
  };
  const ingestStateSnap = (raw: unknown) => {
    if (!raw || typeof raw !== 'object') return;
    const snap = raw as {
      subjects?: Array<{ subjectId?: string; id?: string; state?: unknown }>;
      narrativeState?: { fields?: Record<string, unknown> };
    };
    for (const s of snap.subjects ?? []) {
      const sid =
        typeof s?.subjectId === 'string' ? s.subjectId : typeof s?.id === 'string' ? s.id : '';
      if (sid) addLine(sid, s?.state);
    }
    if (snap.narrativeState?.fields && typeof snap.narrativeState.fields === 'object') {
      for (const [k, v] of Object.entries(snap.narrativeState.fields)) addLine(k, v);
    }
  };
  if (input.effectiveStateWithAmendments !== undefined)
    ingestStateSnap(input.effectiveStateWithAmendments);
  for (const pp of input.brief?.plotPoints ?? []) ingestStateSnap(pp.stateAtT);
  ingestStateSnap(input.worldStateSnapshot);

  if (Array.isArray(input.amendmentOverlay) && input.amendmentOverlay.length > 0) {
    for (const amend of input.amendmentOverlay.slice(0, 6)) {
      if (!amend || typeof amend !== 'object') continue;
      const subj = amend.subjectId ? (cardById.get(amend.subjectId) ?? amend.subjectId) : 'world';
      const valText = truncateCompactText(formatCompactPromptKv(amend.value), 160);
      out.push(`[作者世界修正] ${subj}${amend.path ?? ''} (${amend.op ?? 'replace'}) = ${valText}`);
    }
  }

  if (Array.isArray(input.customSystemTables) && input.customSystemTables.length > 0) {
    for (const tbl of input.customSystemTables.slice(0, 6)) {
      const hud = typeof tbl?.hud === 'string' ? tbl.hud.trim() : '';
      if (!hud) continue;
      const singleLineHud = truncateCompactText(
        hud.replace(/\n+/g, ' | '),
        ON_STAGE_STATE_SUMMARY_CHAR_LIMIT,
      );
      out.push(
        `[系统表:${tbl.name ?? tbl.tableId ?? 'custom'}] ${singleLineHud}（非首秀/大突破严禁刷全量面板，仅写增量）`,
      );
    }
  }

  return out;
}

function summarizeSpatialBoundaries(input: WorldSimulationGateInput): string[] {
  const out: string[] = [];
  const locCards = new Set(
    (input.assetCards ?? []).filter((c) => c.type === 'location').map((c) => c.id),
  );
  const sceneLocations = new Set<string>();
  for (const s of input.chapterScenes) {
    for (const ref of s.assetRefs ?? []) {
      if (locCards.has(ref)) sceneLocations.add(ref);
    }
  }
  if (sceneLocations.size >= 2) {
    const names = [...sceneLocations].map(
      (id) => input.assetCards?.find((c) => c.id === id)?.name ?? id,
    );
    out.push(`本章涉及多地点切换（${names.join(' → ')}），注意转场时间与移动合理性`);
  }
  for (const alert of (input.atlasRouteAlerts ?? []).slice(0, 5)) out.push(alert);
  return out;
}

function summarizePromiseAndTaboos(input: WorldSimulationGateInput): string[] {
  const out: string[] = [];
  for (const task of (input.brief.promiseTasks ?? []).slice(0, 6)) {
    out.push(
      `[伏笔:${task.beatKind}] ${task.title}(场=${task.sceneRef})：${truncateCompactText(task.note ?? task.summary, 100)}`,
    );
  }
  for (const p of (input.duePromises ?? []).slice(0, 4)) {
    if (!(input.brief.promiseTasks ?? []).some((t) => t.promiseId === p.id))
      out.push(`[到期伏笔] ${p.title}：${truncateCompactText(p.summary, 90)}`);
  }
  if (input.brief.doNotWrite?.trim())
    out.push(`禁写红线（doNotWrite）：${truncateCompactText(input.brief.doNotWrite.trim(), 220)}`);
  for (const t of (input.taboos ?? []).slice(0, 6)) if (t.trim()) out.push(`全书禁忌：${t.trim()}`);
  for (const u of (input.userConstraints ?? []).slice(0, 6))
    if (u.trim()) out.push(`作者硬约束：${u.trim()}`);
  return out;
}

function summarizeStaleAndDegraded(input: WorldSimulationGateInput) {
  const staleAlerts: string[] = [];
  const degraded: string[] = [];
  if (input.staleFields?.length)
    staleAlerts.push(`存在待同步 stale 设定字段：${input.staleFields.join('、')}`);
  for (const od of (input.brief.openDecisions ?? []).slice(0, 4))
    staleAlerts.push(`未决决策[${od.id}]：${od.summary}（风险：${od.risk}）`);
  for (const w of input.preflightWarnings ?? []) {
    const line = `${w.episodeId ? `[${w.episodeId}] ` : ''}${w.message} (${w.code})`;
    (w.source === 'degraded-query' ? degraded : staleAlerts).push(line);
  }
  return { staleAlerts, degraded };
}

export function compileWorldSimulationGate(
  rawInput: WorldSimulationGateInput,
): WorldSimulationGateResult {
  const allowAdult = rawInput.allowAdult === true;
  const adultIds =
    !allowAdult && rawInput.assetCards?.length
      ? new Set(
          rawInput.assetCards
            .filter((c) => isAdultOnlyAssetCard(c, rawInput.cardSchema))
            .map((c) => c.id),
        )
      : undefined;
  const isAdultTbl = (t: { def?: CustomWorldTableDef; ownerSubjectId?: string }) => {
    if (
      isAdultOnlyAssetCard(t, rawInput.cardSchema) ||
      isAdultOnlyAssetCard(t.def, rawInput.cardSchema)
    )
      return true;
    const oid = t.def?.ownerSubjectId ?? t.ownerSubjectId;
    if (!oid || !adultIds?.size) return false;
    const c = oid.indexOf(':');
    return adultIds.has(oid) || (c > 0 && adultIds.has(oid.slice(c + 1)));
  };
  const gateSnapshots =
    rawInput.customTableSnapshots ??
    (rawInput.customSystemTables?.some((t) => Array.isArray(t.rows))
      ? buildCustomTableEvalSnapshot(
          rawInput.customSystemTables.filter((t) => allowAdult || !isAdultTbl(t)),
        )
      : undefined);
  let input = rawInput;
  const suppressedCardIds = new Set<string>();
  if (gateSnapshots && rawInput.assetCards?.length) {
    const k = rawInput.readContext?.pov.kind;
    const pov = k === 'character' ? 'character' : k && k !== 'author' ? 'reader' : 'author';
    const gatedCards: AssetCard[] = [];
    const stageTaboos: string[] = [];
    for (const card of rawInput.assetCards) {
      if (
        (!allowAdult && isAdultOnlyAssetCard(card, rawInput.cardSchema)) ||
        !evaluateCardActivationGates(card, gateSnapshots).active
      ) {
        suppressedCardIds.add(card.id);
        continue;
      }
      if (card.evolutionStages?.length) {
        const res = resolveCardAtChapter(card, {
          targetOrdinal: rawInput.targetOrdinal,
          targetEpisodeId: rawInput.episodeId,
          orderedEpisodeIds: rawInput.readContext?.presentationOrder.orderedEpisodeIds,
          pov,
          cardSchema: rawInput.cardSchema,
          customTableSnapshots: gateSnapshots,
        });
        gatedCards.push(res.card);
        stageTaboos.push(...res.activeStageTaboos);
      } else gatedCards.push(card);
    }
    input = {
      ...rawInput,
      assetCards: gatedCards,
      ...(stageTaboos.length ? { taboos: [...(rawInput.taboos ?? []), ...stageTaboos] } : {}),
    };
  }
  const onStageCharacters = summarizeOnStageBaseline(input, suppressedCardIds);
  const spatialBoundaries = summarizeSpatialBoundaries(input);
  const cognitionIsolation = summarizeCognitionIsolationForGate(input);
  const promiseAndTabooLines = summarizePromiseAndTaboos(input);
  const { staleAlerts, degraded } = summarizeStaleAndDegraded(input);

  const onStageCharacterIds = new Set<string>();
  const sceneLocationIds = new Set<string>();
  const charCardIds = new Set(
    (input.assetCards ?? []).filter((c) => c.type === 'character').map((c) => c.id),
  );
  const locCardIds = new Set(
    (input.assetCards ?? []).filter((c) => c.type === 'location').map((c) => c.id),
  );
  for (const sc of input.chapterScenes) {
    const rec = sc as unknown as Record<string, unknown>;
    for (const locKey of ['locationRef', 'location']) {
      const val = rec[locKey];
      if (typeof val === 'string' && val.trim()) sceneLocationIds.add(val.trim());
    }
    for (const locId of resolveSceneLocationIds(sc, { locationCardIds: locCardIds }))
      sceneLocationIds.add(locId);
    for (const ref of sc.assetRefs ?? []) {
      const trimmed = ref.trim();
      if (trimmed && charCardIds.has(trimmed)) onStageCharacterIds.add(trimmed);
    }
  }

  const undercurrentCollisions =
    input.worldSimAutonomyMode === 'passive_ledger'
      ? undefined
      : input.precomputedUndercurrentCollisions &&
          input.precomputedUndercurrentCollisions.length > 0
        ? compactUndercurrentCollisions(input.precomputedUndercurrentCollisions)
        : compileUndercurrentCollisions({
            autonomyMode: input.worldSimAutonomyMode,
            episodeId: input.episodeId,
            episodeIds: input.episodeIds,
            storyUnitEpisodeIds: input.storyUnitEpisodeIds,
            currentStoryTimeDays: input.currentStoryTimeDays,
            onStageCharacterIds,
            sceneLocationIds,
            actorClocks: input.actorAgendaClocks,
            factionClocks: input.factionWorldClocks,
            ripples: input.causalRipples,
          });

  const subtextCompiled = compileSceneAgendaSubtexts({
    assetCards: input.assetCards,
    chapterScenes: input.chapterScenes,
    onStageCharacterIds,
    actorClocks: input.actorAgendaClocks,
    ripples: input.causalRipples,
    cognitionSnapshot: input.cognitionSnapshot,
    growthCurves: input.growthCurves,
    brief: input.brief,
    episodeTitle: input.episodeTitle,
    episodeSummary: input.episodeSummary,
    allowAdult: input.allowAdult,
  });
  const epistemic = compileEpistemicPartitionForGate({
    readContext: input.readContext,
    assetCards: input.assetCards,
    onStageCharacterIds,
    chapterScenes: input.chapterScenes,
    cognitionSnapshot: input.cognitionSnapshot,
    temporalFacts: input.temporalFacts,
    worldPatches: input.worldPatches,
    allowAdult: input.allowAdult,
    targetOrdinal: input.targetOrdinal,
  });
  const sceneAgendaSubtexts =
    input.precomputedSceneAgendaSubtexts && input.precomputedSceneAgendaSubtexts.length > 0
      ? compactSceneAgendaSubtexts(input.precomputedSceneAgendaSubtexts)
      : subtextCompiled.sceneAgendaSubtexts;
  const dramaticMisalignmentHits =
    subtextCompiled.dramaticMisalignmentHits && subtextCompiled.dramaticMisalignmentHits.length > 0
      ? subtextCompiled.dramaticMisalignmentHits
      : sceneAgendaSubtexts
          ?.filter((s) => Boolean(s.dramaticMisalignmentCue))
          .map((s) => `${s.actorName}：${s.dramaticMisalignmentCue}`);

  const prioritySections: PriorityTextSection[] = [];
  const pushSec = (text: string, priority: 'normal' | 'critical' = 'normal', minBudget?: number) =>
    prioritySections.push({ text, priority, ...(minBudget ? { minBudget } : {}) });
  if (onStageCharacters.length > 0)
    pushSec(`【在场角色物理/持物/状态基线】\n${onStageCharacters.map((l) => `- ${l}`).join('\n')}`);
  if (spatialBoundaries.length > 0)
    pushSec(`【空间位置与跨地耗时边界】\n${spatialBoundaries.map((l) => `- ${l}`).join('\n')}`);
  if (cognitionIsolation.length > 0)
    pushSec(
      `【认知孤岛 mustHide 与假面/压抑封禁】\n${cognitionIsolation.map((l) => `- ${l}`).join('\n')}`,
      'critical',
      420,
    );
  if (epistemic.epistemicPartition?.renderedMarkdown)
    pushSec(epistemic.epistemicPartition.renderedMarkdown, 'critical', 480);
  else if (epistemic.outdatedNpcAwareness?.length)
    pushSec(
      `【角色认知滞后预警】\n${epistemic.outdatedNpcAwareness.map((l) => `- ${l}`).join('\n')}`,
      'critical',
      320,
    );
  if (promiseAndTabooLines.length > 0)
    pushSec(
      `【到期伏笔与禁忌红线】\n${promiseAndTabooLines.map((l) => `- ${l}`).join('\n')}`,
      'critical',
      560,
    );
  if (undercurrentCollisions?.length) {
    pushSec(
      `【幕后暗流与将抵涟漪（可选碰撞钩子）】\n${undercurrentCollisions.map((c) => `- [${c.sourceLabel}] ${c.whatIsHappeningOffstage}（交汇：${c.howItMayCollideWithScene}）`).join('\n')}`,
      'critical',
      460,
    );
  }
  if (sceneAgendaSubtexts?.length) {
    pushSec(
      `【在场活棋手明暗潜台词】\n${sceneAgendaSubtexts.map((s) => `- ${s.actorName}(${s.tier}) 明面=${s.publicStance} | 暗算=${s.privateScheme}${s.dramaticMisalignmentCue ? ` | 戏剧错位=${s.dramaticMisalignmentCue}` : ''}`).join('\n')}`,
      'critical',
      460,
    );
  }
  if (staleAlerts.length)
    pushSec(
      `【高危 stale / 涟漪冲突警报】\n${staleAlerts.map((l) => `- ${l}`).join('\n')}`,
      'critical',
      260,
    );
  if (degraded.length)
    pushSec(`【只读/部分核验降级说明】\n${degraded.map((l) => `- ${l}`).join('\n')}`);

  const worldSimulationSheet: WorldSimulationSheet | undefined =
    prioritySections.length > 0
      ? {
          ...(onStageCharacters.length > 0 ? { onStageCharacters } : {}),
          ...(spatialBoundaries.length > 0 ? { spatialBoundaries } : {}),
          ...(cognitionIsolation.length > 0 ? { cognitionIsolation } : {}),
          ...(promiseAndTabooLines.length > 0 ? { promiseAndTabooLines } : {}),
          ...(staleAlerts.length > 0 ? { staleOrRippleAlerts: staleAlerts } : {}),
          ...(degraded.length > 0 ? { degradedWarnings: degraded } : {}),
          ...(undercurrentCollisions && undercurrentCollisions.length > 0
            ? { undercurrentCollisions }
            : {}),
          ...(sceneAgendaSubtexts && sceneAgendaSubtexts.length > 0 ? { sceneAgendaSubtexts } : {}),
          ...(dramaticMisalignmentHits && dramaticMisalignmentHits.length > 0
            ? { dramaticMisalignmentHits }
            : {}),
          ...(epistemic.outdatedNpcAwareness
            ? { outdatedNpcAwareness: epistemic.outdatedNpcAwareness }
            : {}),
          ...(epistemic.epistemicPartition
            ? { epistemicPartition: epistemic.epistemicPartition }
            : {}),
          summaryText: ensureClosedPrivateCognitionTags(
            composePrioritySections(
              prioritySections,
              PRELOAD_BLOCK_CHAR_QUOTAS.worldSimulationSheet,
            ),
            PRELOAD_BLOCK_CHAR_QUOTAS.worldSimulationSheet,
          ),
        }
      : undefined;

  // 计算写手 Phase 1 动态必查清单：「本章场景信号 ∩ 本项目非空且读视野允许的模块」
  const required: RequiredToolCheckSpec[] = [];
  const tUnknown = input.readContext?.t.kind === 'unknown';
  const hUnavailable = input.readContext?.h.kind === 'unavailable';
  const isCharacterPov = input.readContext?.pov.kind === 'character';

  const cogRec = input.cognitionSnapshot as
    | { characters?: unknown[]; narrativeState?: { knowledge?: unknown[] } }
    | undefined;
  const hasCognitionData = Boolean(
    cogRec &&
      ((Array.isArray(cogRec.characters) && cogRec.characters.length > 0) ||
        (Array.isArray(cogRec.narrativeState?.knowledge) &&
          cogRec.narrativeState.knowledge.length > 0)),
  );

  if (
    input.hasActiveAtlas &&
    !isCharacterPov &&
    (spatialBoundaries.length > 0 || input.chapterScenes.length >= 2)
  ) {
    required.push('atlas');
  }
  const hasDegradedWorldPreload = Boolean(
    !input.worldStateSnapshot &&
      (input.preflightWarnings ?? []).some(
        (w) => w.source === 'degraded-query' || w.code.includes('world'),
      ),
  );
  if (
    !input.isColdStartFirstChapter &&
    !tUnknown &&
    (onStageCharacters.length > 0 || Boolean(input.hasWorldStoreData) || hasDegradedWorldPreload)
  ) {
    required.push('world');
  }
  if (
    !tUnknown &&
    (cognitionIsolation.length > 0 || hasCognitionData || Boolean(input.brief.mustHide?.trim()))
  ) {
    required.push('cognition');
  }
  if (
    !hUnavailable &&
    ((input.brief.promiseTasks?.length ?? 0) > 0 || (input.duePromises?.length ?? 0) > 0)
  ) {
    required.push('promise');
  }

  return {
    worldSimulationSheet,
    requiredToolCheckSpecs: required,
    ...(undercurrentCollisions && undercurrentCollisions.length > 0
      ? { undercurrentCollisions }
      : {}),
    ...(sceneAgendaSubtexts && sceneAgendaSubtexts.length > 0 ? { sceneAgendaSubtexts } : {}),
    ...(dramaticMisalignmentHits && dramaticMisalignmentHits.length > 0
      ? { dramaticMisalignmentHits }
      : {}),
  };
}
