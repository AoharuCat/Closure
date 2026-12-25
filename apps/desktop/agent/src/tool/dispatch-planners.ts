import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  collectAllStoryUnits,
  formatNarrativeEnumGuide,
  hasExplicitR18Tag,
  isAdultOnlyAssetCard,
  resolveEffectiveRatingTrack,
  resolveGenrePlotRulerPreset,
  type BookDistributionProfile,
  type CardSchemaSpec,
  type CharacterNamingTier,
  type DanglingSceneRef,
  type DistributionMode,
  type NameAuditCardSummary,
  type OutlineStoryUnitContainer,
  type PlotRulerBand,
  type PlotRulerProfile,
  type SessionTrackScope,
  type StructureStrictness,
} from '@closure/shared-contracts';
import { ProjectYamlReadError, readProjectDocumentAssembled } from './readShardedProjectYaml';
import {
  buildExistingCastNamesDigest,
  selectNamingReferencesForProject,
} from '@closure/shared-contracts/agent-tools';
import { extractAtlasBindingTargetId } from '@closure/shared-contracts/server';
import {
  computeCalibratedTravelRoute,
  readAtlasDocument,
  readNarrativeSpatialExtension,
  type AtlasWorkspace,
  type SpatialObject,
} from '@closure/shared-contracts/atlas';
import { defineTool } from './define';
import { logger } from '../logger';
import { formatDanglingRefsList, readDanglingSceneRefItemsBestEffort } from './dangling-scene-refs';
// eslint-disable-next-line no-restricted-imports -- 已读：engine=OrisonSpace 历史目录；contextBuilder 的 derivePatternGuide 是 pattern 派生单源，planner 上下文装配既有复用（8.6 起在用），无链段接线面。
import { compileSharedStoryContext, derivePatternGuide } from '../engine/contextBuilder';
// eslint-disable-next-line no-restricted-imports -- 已读：同上；craftGuide 是分层规划方法论常量单源（纯常量模块，无节点耦合）。
import { EPISODE_PLANNER_CRAFT_GUIDE, STORY_PLANNER_CRAFT_GUIDE } from '../engine/craftGuide';
import { buildStyleBrief, readStyleCardBody } from './style-card';
import type { ToolContext } from '../types';
import { formatCompactPromptKv } from '../utils/compactPromptKv';
import { compilePlannerWritingRules, loadProjectWritingRules } from '../writing-rules';
import { loadProjectCardSchemaSync } from '../context/sharedStoryContext';
import { isShowcaseSandboxPath } from '../runtime/drawVariants';
import { resolveClosureConfigDir } from '../runtime/closureUserDirs';
import { getSession, getSessionTrackScope } from '../agent/session';
import { sanitizeProjectDocForPublicTrack } from '../runtime/dualTrackCreativeSanitizer';
import { resolvePlannerAllowAdult } from './plannerTrackResolver';
export { resolvePlannerAllowAdult };
import { getBundledSkillRoots } from '../skill/catalog';
import { sanitizePersonaQuirksFromText } from '../prompt/personaOutputSanitizer';

// 无头规划派发核（story-planner / episode-planner / asset-architect）：经 runAgentWithExplicitSystem 派发 YAML 契约子 agent。
// 🔑 工具面白名单（硬约束，spec orchestration-pattern「caller 必传 allowedTools」）：
// story-planner = owns 契约两件（outline_update + scene_graph_update）；episode-planner =
// episode_outlines_update（**不扩 scene_graph_update**——场→集挂锚归 leader 直改 scene_graph_update，
// design GAP-1 修法，扩权越 owns 契约）；asset-architect = 设定/关系/成长弧/世界表写工具。白名单外一律不可见。
//
// 🔑 classifyTool 不进 WRITE/DIFF（默认 read 编排类，design D11）：工具本体只读 project.yaml +
// 派发，不写任何持久化状态；真正的写动作在子 agent 的 gated 写工具里过闸——mirror write_chapter
// （编排本体不拦）/ dispatch_researcher（编排类默认读）。
//
// 🔑 不进 CONTRACTS[]（leader 侧工具子 agent 派发件，mirror dispatch_researcher / retrieval）。
// spawn depth：leader→planner（depth+1）兄弟于 leader→chain。
//
// graceful（mirror dispatch_researcher / diagnose_impacts）：skillExecutor 缺（旧 runtime / mock）/
// project.yaml 不可读 / dispatch 抛错 / 空返回 → 友善降级消息（leader 转文字共创路径），绝不假成功。
// 所有 3 个规划派发工具统一经 executePlannerDispatch 对 intent 调用 sanitizePersonaQuirksFromText 清洗，
// 并透传 Fail-Closed EffectiveRatingTrack。

/** story-planner 契约文件（prompts/ 下，ADR-4 单契约源；runAgentWithExplicitSystem 按此名加载）。 */
export const STORY_PLANNER_ROLE = 'story-planner-agent';

/** episode-planner 契约文件（同上）。 */
export const EPISODE_PLANNER_ROLE = 'episode-planner-agent';

export const PLANNER_SHARED_READONLY_TOOLS: readonly string[] = [
  'recall_story',
  'read_chapters',
  'inspect_world',
  'inspect_plot',
  'inspect_atlas',
  'search_craft',
  'query_world_tables',
  'card_schema_read',
  'parse_document',
  'analyze_image',
  'assess_visual_opportunities',
  'skill',
  'skill_resource_list',
  'skill_resource_read',
];

/**
 * story-planner 子 agent 可见工具白名单 = owns 契约两件（outline + scene_graph）+ 六大统一只读门面。
 */
export const STORY_PLANNER_ALLOWED_TOOLS: readonly string[] = [
  'outline_update',
  'scene_graph_update',
  ...PLANNER_SHARED_READONLY_TOOLS,
];

/**
 * episode-planner 子 agent 可见工具白名单 = episode_outlines_update（owns 契约）+ 六大统一只读门面。
 * **严格不含** scene_graph_update——场→集挂锚（scene.episodeId/presentationSpans 挂在场上）归 leader 直改
 * scene_graph_update（design GAP-1 修法）。
 */
export const EPISODE_PLANNER_ALLOWED_TOOLS: readonly string[] = [
  'episode_outlines_update',
  ...PLANNER_SHARED_READONLY_TOOLS,
];

// ── project.yaml 读取（mirror write-chapter.ts loadChainProjectInput 防御段）──
//
// BOM-strip + readFile/yaml.load 失败 → warn + null（tool 报错给 leader 而非崩，mirror
// loadChainProjectInput「degrade, don't drop」）。非 object 形态 → null（同源静默）。
// 两派发工具共用本 reader（单源，不复制防御逻辑）。

async function readProjectYamlDocument(
  projectPath: string,
  toolId: string,
): Promise<Record<string, unknown> | null> {
  try {
    return await readProjectDocumentAssembled(projectPath);
  } catch (err) {
    if (err instanceof ProjectYamlReadError && err.kind === 'non_object' && !err.isShardError) {
      return null;
    }
    const label =
      err instanceof ProjectYamlReadError && err.kind === 'malformed_yaml'
        ? `${toolId}: project.yaml malformed yaml`
        : `${toolId}: project.yaml unreadable`;
    logger.warn({ err: err instanceof Error ? err.message : String(err), projectPath }, label);
    return null;
  }
}

// Wave 6B: 取消 20k/6k 过度保守截断，仅保留超高防爆窗安全阀（120k / 40k），保证大书完整上下文不失真。
const DOC_FIELD_VAR_MAX_CHARS = 120_000;
const DOC_FIELD_TRUNCATION_NOTE = '\n…（已达单字段安全上限，仅保留前 120000 字符）';
const COMPACT_OVERVIEW_MAX_CHARS = 40_000;

/** 结构化字段 → var 串（Wave 11 扁平 KV 序列化，供规划员阅读）；缺失 → 空串。
 * CR-010：超 maxChars 字符截断 + 尾标注。 */
export function serializeDocField(value: unknown, maxChars = DOC_FIELD_VAR_MAX_CHARS): string {
  if (value === undefined || value === null) return '';
  const s = formatCompactPromptKv(value);
  if (!s) return '';
  if (s.length <= maxChars) return s;
  const note =
    maxChars === DOC_FIELD_VAR_MAX_CHARS
      ? DOC_FIELD_TRUNCATION_NOTE
      : `\n…（已截断，仅保留前 ${maxChars} 字符）`;
  return `${s.slice(0, maxChars)}${note}`;
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function extractTaboos(projectDoc: Record<string, unknown>): string {
  const creativeBrief = asPlainRecord(projectDoc.creative_brief);
  const writingRules = asPlainRecord(projectDoc.writing_rules);
  const worldSetting = asPlainRecord(projectDoc.world_setting);
  const items: unknown[] = [];
  for (const cand of [
    projectDoc.taboos,
    creativeBrief?.taboos,
    writingRules?.taboos,
    worldSetting?.taboos,
  ]) {
    if (Array.isArray(cand)) {
      items.push(...cand);
    } else if (typeof cand === 'string' && cand.trim()) {
      items.push(cand.trim());
    }
  }
  return items.length > 0 ? serializeDocField(items, COMPACT_OVERVIEW_MAX_CHARS) : '';
}

export function extractUserConstraints(projectDoc: Record<string, unknown>): string {
  const outline = asPlainRecord(projectDoc.outline_v2);
  const creativeBrief = asPlainRecord(projectDoc.creative_brief);
  const items: unknown[] = [];
  for (const cand of [
    projectDoc.userConstraints,
    creativeBrief?.userConstraints,
    creativeBrief?.constraints,
    outline?.constraints,
  ]) {
    if (Array.isArray(cand)) {
      items.push(...cand);
    } else if (typeof cand === 'string' && cand.trim()) {
      items.push(cand.trim());
    }
  }
  return items.length > 0 ? serializeDocField(items, COMPACT_OVERVIEW_MAX_CHARS) : '';
}

export function buildCompactWorldStateOverview(projectDoc: Record<string, unknown>): string {
  // Wave 7 M1: Never read dead legacy YAML `projectDoc.world_state`.
  // Live dynamic world state (5-axis + author amendments + custom world tables) is hydrated
  // into `world_state_snapshot` / `world_state_overview` from SQLite / tool / radar sources.
  const raw = projectDoc.world_state_snapshot ?? projectDoc.world_state_overview;
  if (raw === undefined || raw === null) return '';
  return serializeDocField(raw, COMPACT_OVERVIEW_MAX_CHARS);
}

function summarizeAtlasWorkspace(workspace: {
  objects?: Record<string, Record<string, unknown>>;
  connections?: Record<string, Record<string, unknown>>;
}) {
  const objs = Object.values(workspace.objects ?? {})
    .slice(0, 250)
    .map((o) => {
      const narrativeExt = readNarrativeSpatialExtension(
        o.extensions as SpatialObject['extensions'],
      );
      const progressionTier =
        (typeof o.progressionTier === 'string' && o.progressionTier.trim()
          ? o.progressionTier.trim()
          : undefined) ??
        (narrativeExt?.powerCeilingLabel?.trim() || undefined);
      return {
        objectId: o.objectId,
        title: o.title,
        kind: o.kind,
        ...(o.locationId ? { locationId: o.locationId } : {}),
        ...(o.parentObjectId ? { parentObjectId: o.parentObjectId } : {}),
        ...(progressionTier ? { progressionTier } : {}),
        ...(typeof o.powerCeiling === 'string' && o.powerCeiling.trim()
          ? { powerCeiling: o.powerCeiling.trim() }
          : {}),
        ...(typeof o.map_power_ceiling === 'string' && o.map_power_ceiling.trim()
          ? { map_power_ceiling: o.map_power_ceiling.trim() }
          : {}),
        ...(narrativeExt?.mapTierRank !== undefined
          ? { mapTierRank: narrativeExt.mapTierRank }
          : {}),
        ...(narrativeExt?.controllingFactionId
          ? { controllingFactionId: narrativeExt.controllingFactionId }
          : {}),
        ...(narrativeExt?.controlStatus ? { controlStatus: narrativeExt.controlStatus } : {}),
      };
    });
  const conns = Object.values(workspace.connections ?? {})
    .slice(0, 250)
    .map((c) => ({
      from: (c.from as { objectId?: unknown } | undefined)?.objectId,
      to:
        (c.destination as { objectId?: unknown; kind?: unknown } | undefined)?.objectId ??
        (c.destination as { kind?: unknown } | undefined)?.kind,
      passageKind: c.passageKind,
      ...(c.duration ? { duration: c.duration } : {}),
      ...(c.distance ? { distance: c.distance } : {}),
    }));
  if (objs.length === 0 && conns.length === 0) return undefined;
  return { objects: objs, connections: conns };
}

export function buildCompactAtlasOverview(projectDoc: Record<string, unknown>): string {
  const raw = projectDoc.atlas ?? projectDoc.atlas_overview;
  if (raw === undefined || raw === null) return '';
  const rec = asPlainRecord(raw);
  if (rec && (rec.objects || rec.connections)) {
    const compact = summarizeAtlasWorkspace(
      rec as {
        objects?: Record<string, Record<string, unknown>>;
        connections?: Record<string, Record<string, unknown>>;
      },
    );
    return compact ? serializeDocField(compact, COMPACT_OVERVIEW_MAX_CHARS) : '';
  }
  return serializeDocField(raw, COMPACT_OVERVIEW_MAX_CHARS);
}

const STRUCTURE_STRICTNESS_NOTES: Readonly<Record<StructureStrictness, string>> = {
  commercial_tight:
    '商业紧绷强钩型：重视压爽蓄势、核心卖点不断粮与高潮续命钩，仍允许按区间错落变奏。',
  balanced_organic:
    '有机张弛型（默认）：兼顾商业追读与文学呼吸，鼓励单元长短错落与 1–2 章慢炖留白，允许惨胜/留白/非完美收束。',
  literary_freeform:
    '文学探索/群像慢热型：不套商业断粮或强钩硬指标，尊重留白、静水深流与非线性试验。',
};

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function resolveStructureStrictness(
  creativeBrief: Record<string, unknown> | undefined,
): StructureStrictness {
  const raw = readNonEmptyString(creativeBrief?.structure_strictness);
  if (raw === 'commercial_tight' || raw === 'balanced_organic' || raw === 'literary_freeform') {
    return raw;
  }
  return 'balanced_organic';
}

function sanitizePlotRulerBand(raw: unknown): PlotRulerBand | undefined {
  const rec = asPlainRecord(raw);
  if (!rec) return undefined;
  const min = rec.min;
  const p25 = rec.p25;
  const p75 = rec.p75;
  const max = rec.max;
  if (
    typeof min !== 'number' ||
    !Number.isFinite(min) ||
    typeof p25 !== 'number' ||
    !Number.isFinite(p25) ||
    typeof p75 !== 'number' ||
    !Number.isFinite(p75) ||
    typeof max !== 'number' ||
    !Number.isFinite(max)
  ) {
    return undefined;
  }
  const varianceNote = readNonEmptyString(rec.variance_note);
  return {
    min,
    p25,
    p75,
    max,
    ...(varianceNote ? { variance_note: varianceNote } : {}),
  };
}

/**
 * 商业定盘与结构松紧度上下文（Wave 8 V3）：
 * 透传 `core_selling_point`、`reader_desire_substitute`、`primary_plot_modes`、`selling_point_keywords`
 * 与 `structure_strictness`。空项目零噪音（返回空串）。
 */
function buildCommercialBriefVar(projectDoc: Record<string, unknown>): string {
  const cb = asPlainRecord(projectDoc.creative_brief);
  if (!cb) return '';

  const coreSellingPoint = readNonEmptyString(cb.core_selling_point);
  const readerDesireSubstitute = readNonEmptyString(cb.reader_desire_substitute);
  const primaryPlotModes = readStringArray(cb.primary_plot_modes);
  const sellingPointKeywords = readStringArray(cb.selling_point_keywords);
  const explicitStrictness = readNonEmptyString(cb.structure_strictness);

  if (
    !coreSellingPoint &&
    !readerDesireSubstitute &&
    primaryPlotModes.length === 0 &&
    sellingPointKeywords.length === 0 &&
    !explicitStrictness
  ) {
    return '';
  }

  const strictness = resolveStructureStrictness(cb);
  return serializeDocField(
    {
      ...(coreSellingPoint ? { core_selling_point: coreSellingPoint } : {}),
      ...(readerDesireSubstitute ? { reader_desire_substitute: readerDesireSubstitute } : {}),
      ...(primaryPlotModes.length > 0 ? { primary_plot_modes: primaryPlotModes } : {}),
      ...(sellingPointKeywords.length > 0 ? { selling_point_keywords: sellingPointKeywords } : {}),
      structure_strictness: strictness,
      strictness_note: STRUCTURE_STRICTNESS_NOTES[strictness],
    },
    COMPACT_OVERVIEW_MAX_CHARS,
  );
}

/**
 * 节奏标尺波动分布区间（Wave 8 V3）：
 * 严格仅传 `min / p25 / p75 / max + variance_note` 弹性分布区间与安全边界，**绝不计算或传入单一均值死线**；
 * 优先消费 `creative_brief.plot_ruler_profile`，缺省时若配置了 `genre_tags` / `genre` 则回退匹配内置流派预设作参考。
 */
function buildPlotRulerVar(projectDoc: Record<string, unknown>): string {
  const cb = asPlainRecord(projectDoc.creative_brief);
  if (!cb) return '';

  const explicitProfile = asPlainRecord(cb.plot_ruler_profile) as PlotRulerProfile | undefined;
  let profile: PlotRulerProfile | undefined = explicitProfile;
  let sourceKind: string = readNonEmptyString(explicitProfile?.source) ?? 'author_custom';

  if (!profile) {
    const genreTags = readStringArray(cb.genre_tags);
    const genre = readNonEmptyString(cb.genre);
    const lookupKeys = [...genreTags, ...(genre ? [genre] : [])];
    const preset = lookupKeys.length > 0 ? resolveGenrePlotRulerPreset(lookupKeys) : undefined;
    if (preset) {
      profile = preset;
      sourceKind = 'genre_preset_inferred';
    }
  }

  if (!profile) return '';

  const compressionBand = sanitizePlotRulerBand(profile.compressionToReboundRatioBand);
  const unitSpanBand = sanitizePlotRulerBand(profile.unitChapterSpanBand);
  const hookDensityBand = sanitizePlotRulerBand(profile.hookDensityPer10EpisodesBand);
  const foreshadowBand = sanitizePlotRulerBand(profile.foreshadowDensityPer10kBand);

  const strictness = resolveStructureStrictness(cb);
  const payload: Record<string, unknown> = {
    source: sourceKind,
    structure_strictness: strictness,
    ...(readNonEmptyString(profile.label) ? { label: readNonEmptyString(profile.label) } : {}),
    ...(readNonEmptyString(profile.presetKey)
      ? { presetKey: readNonEmptyString(profile.presetKey) }
      : {}),
    ...(readNonEmptyString(profile.sourceDeconTitle)
      ? { sourceDeconTitle: readNonEmptyString(profile.sourceDeconTitle) }
      : {}),
    ...(compressionBand ? { compressionToReboundRatioBand: compressionBand } : {}),
    ...(unitSpanBand ? { unitChapterSpanBand: unitSpanBand } : {}),
    ...(hookDensityBand ? { hookDensityPer10EpisodesBand: hookDensityBand } : {}),
    ...(foreshadowBand ? { foreshadowDensityPer10kBand: foreshadowBand } : {}),
    ...(typeof profile.sellingPointMaxStarvationChapters === 'number'
      ? { sellingPointMaxStarvationChapters: profile.sellingPointMaxStarvationChapters }
      : {}),
    ...(typeof profile.goldenOpeningMaxNamedChars === 'number'
      ? { goldenOpeningMaxNamedChars: profile.goldenOpeningMaxNamedChars }
      : {}),
    ...(typeof profile.maxConsecutiveSuppressionChapters === 'number'
      ? { maxConsecutiveSuppressionChapters: profile.maxConsecutiveSuppressionChapters }
      : {}),
    ...(typeof profile.maxConsecutiveClimaxChapters === 'number'
      ? { maxConsecutiveClimaxChapters: profile.maxConsecutiveClimaxChapters }
      : {}),
    ...(readNonEmptyString(profile.coreRhythmFormula)
      ? { coreRhythmFormula: readNonEmptyString(profile.coreRhythmFormula) }
      : {}),
    antiFormulaicGuidance:
      '以上节奏标尺均为波动分布区间（min/p25/p75/max + variance_note），严禁折算成单一均值死线军训；请鼓励单元长短错落变奏，并同等允许「惨胜 / 留白 / 非完美收束」。',
  };

  return serializeDocField(payload, COMPACT_OVERVIEW_MAX_CHARS);
}

/**
 * 中观 StoryUnit 六步 + 阶段战力上限/工具势力/副业调剂 + Atlas 地点战力层级汇总（Wave 8 V3）。
 * 统一经 `@closure/shared-contracts` `collectAllStoryUnits` 归一化，兼收 `phases[].story_units` 与根级 `story_units`。
 */
function extractCardProgressionTier(card: Record<string, unknown>): string | undefined {
  const direct = readNonEmptyString(card.progressionTier);
  if (direct) return direct;
  const directObj = asPlainRecord(card.progressionTier);
  if (directObj) {
    const label =
      readNonEmptyString(directObj.label) ??
      readNonEmptyString(directObj.name) ??
      readNonEmptyString(directObj.tier);
    if (label) return label;
  }
  const fields = asPlainRecord(card.fields);
  if (fields) {
    const fTier = readNonEmptyString(fields.progressionTier);
    if (fTier) return fTier;
  }
  return undefined;
}

function summarizeTrajectoryTravelSpan(
  workspace: AtlasWorkspace | undefined,
  trajectory:
    | {
        originObjectId?: string;
        waypointObjectIds?: string[];
        destinationObjectId?: string;
      }
    | undefined,
): Record<string, unknown> | undefined {
  if (!workspace || !trajectory) return undefined;
  const chain = [
    ...(trajectory.originObjectId ? [trajectory.originObjectId] : []),
    ...(Array.isArray(trajectory.waypointObjectIds) ? trajectory.waypointObjectIds : []),
    ...(trajectory.destinationObjectId ? [trajectory.destinationObjectId] : []),
  ].filter((id) => Boolean(workspace.objects?.[id]));
  if (chain.length < 2) return undefined;

  let totalHops = 0;
  let totalHours = 0;
  let allHoursResolved = true;
  let allReachable = true;
  const legSummaries: string[] = [];

  for (let i = 1; i < chain.length; i += 1) {
    const fromId = chain[i - 1]!;
    const toId = chain[i]!;
    if (fromId === toId) continue;
    const route = computeCalibratedTravelRoute(workspace, {
      fromObjectId: fromId,
      toObjectId: toId,
      ensureLegacyFiniteRoute: true,
    });
    const fromTitle = workspace.objects?.[fromId]?.title ?? fromId;
    const toTitle = workspace.objects?.[toId]?.title ?? toId;
    legSummaries.push(`${fromTitle}→${toTitle}:${route.summaryText}`);
    if (route.reachable === 'true') {
      totalHops += route.hops ?? 0;
      if (route.durationQualification === 'resolved' && typeof route.estimatedHours === 'number') {
        totalHours += route.estimatedHours;
      } else {
        allHoursResolved = false;
      }
    } else {
      allReachable = false;
      allHoursResolved = false;
    }
  }

  if (legSummaries.length === 0) return undefined;
  return {
    reachable: allReachable,
    totalHops,
    ...(allHoursResolved ? { estimatedHours: Number(totalHours.toFixed(2)) } : {}),
    durationQualification: allHoursResolved ? 'resolved' : 'unresolved',
    legSummaries,
  };
}

function buildStoryUnitsAndEcologyVar(projectDoc: Record<string, unknown>, intent = ''): string {
  const outline = asPlainRecord(projectDoc.outline_v2);
  const fullAtlasWs = asPlainRecord(projectDoc.__atlas_workspace) as AtlasWorkspace | undefined;
  const rawAtlasDoc = asPlainRecord(projectDoc.atlas);
  const atlasForRoute: AtlasWorkspace | undefined =
    fullAtlasWs ??
    (rawAtlasDoc && asPlainRecord(rawAtlasDoc.objects) && asPlainRecord(rawAtlasDoc.connections)
      ? (rawAtlasDoc as unknown as AtlasWorkspace)
      : undefined);

  const assetCards = Array.isArray(projectDoc.asset_cards) ? projectDoc.asset_cards : [];
  const locationCardTierById = new Map<
    string,
    { id: string; name?: string; progressionTier: string }
  >();
  for (const rawCard of assetCards) {
    const card = asPlainRecord(rawCard);
    if (!card) continue;
    const cid = readNonEmptyString(card.id);
    if (!cid) continue;
    const tier = extractCardProgressionTier(card);
    if (card.type === 'location' && tier) {
      locationCardTierById.set(cid, {
        id: cid,
        ...(readNonEmptyString(card.name) ? { name: readNonEmptyString(card.name) } : {}),
        progressionTier: tier,
      });
    }
  }

  // Atlas 地点战力/资源上限提取（兼容 atlas.objects 为 Record 或 atlas_overview.objects 为 Array）
  const atlasPowerCeilings: Array<Record<string, unknown>> = [];
  const ceilingByRef = new Map<string, { ref: string; title?: string; progressionTier: string }>();
  const atlasRaw = asPlainRecord(projectDoc.atlas ?? projectDoc.atlas_overview);
  const rawObjects = atlasRaw?.objects;
  const atlasObjectList: unknown[] = Array.isArray(rawObjects)
    ? rawObjects
    : asPlainRecord(rawObjects)
      ? Object.values(rawObjects as Record<string, unknown>)
      : [];
  for (const item of atlasObjectList) {
    const obj = asPlainRecord(item);
    if (!obj) continue;
    const narrativeExt = readNarrativeSpatialExtension(
      obj.extensions as SpatialObject['extensions'],
    );
    const locIdStr = readNonEmptyString(obj.locationId);
    const bareLocId = locIdStr
      ? (extractAtlasBindingTargetId(locIdStr, 'location') ?? locIdStr)
      : undefined;
    const cardCeiling = bareLocId
      ? locationCardTierById.get(bareLocId)?.progressionTier
      : undefined;
    const tier =
      readNonEmptyString(obj.progressionTier) ??
      readNonEmptyString(obj.powerCeiling) ??
      readNonEmptyString(obj.map_power_ceiling) ??
      (narrativeExt?.powerCeilingLabel?.trim() || undefined) ??
      cardCeiling;
    if (tier) {
      const oid = readNonEmptyString(obj.objectId);
      const title = readNonEmptyString(obj.title);
      atlasPowerCeilings.push({
        objectId: obj.objectId,
        title: obj.title,
        progressionTier: tier,
        ...(obj.locationId ? { locationId: obj.locationId } : {}),
        ...(narrativeExt?.mapTierRank !== undefined
          ? { mapTierRank: narrativeExt.mapTierRank }
          : {}),
      });
      if (oid)
        ceilingByRef.set(oid, { ref: oid, ...(title ? { title } : {}), progressionTier: tier });
      if (locIdStr)
        ceilingByRef.set(locIdStr, {
          ref: locIdStr,
          ...(title ? { title } : {}),
          progressionTier: tier,
        });
      if (bareLocId)
        ceilingByRef.set(bareLocId, {
          ref: bareLocId,
          ...(title ? { title } : {}),
          progressionTier: tier,
        });
    }
  }
  for (const [locId, info] of locationCardTierById.entries()) {
    if (!ceilingByRef.has(locId)) {
      ceilingByRef.set(locId, {
        ref: locId,
        ...(info.name ? { title: info.name } : {}),
        progressionTier: info.progressionTier,
      });
      atlasPowerCeilings.push({
        locationId: locId,
        ...(info.name ? { title: info.name } : {}),
        progressionTier: info.progressionTier,
      });
    }
  }

  const storyUnits = outline
    ? collectAllStoryUnits(outline as OutlineStoryUnitContainer).map((u) => {
        const trajectorySpan = summarizeTrajectoryTravelSpan(atlasForRoute, u.spatial_trajectory);
        return {
          id: u.id,
          title: u.title,
          ...(u.phase_ref ? { phase_ref: u.phase_ref } : {}),
          ...(u.estimated_episodes !== undefined
            ? { estimated_episodes: u.estimated_episodes }
            : {}),
          ...(u.plot_mode ? { plot_mode: u.plot_mode } : {}),
          ...(u.line_role ? { line_role: u.line_role } : {}),
          ...(u.six_steps ? { six_steps: u.six_steps } : {}),
          ...(u.supplies_prerequisite_for?.length
            ? { supplies_prerequisite_for: u.supplies_prerequisite_for }
            : {}),
          ...(u.anti_block_lock ? { anti_block_lock: u.anti_block_lock } : {}),
          ...(u.anti_deflation_renewal ? { anti_deflation_renewal: u.anti_deflation_renewal } : {}),
          ...(u.spatial_trajectory ? { spatial_trajectory: u.spatial_trajectory } : {}),
          ...(trajectorySpan ? { spatial_trajectory_span: trajectorySpan } : {}),
          ...(u.freeform_override === true ? { freeform_override: true } : {}),
          ...(u.intentional_variance_reason
            ? { intentional_variance_reason: u.intentional_variance_reason }
            : {}),
        };
      })
    : [];

  // Infer active phase IDs from outline hints, latest episode outlines, or intent text
  const activePhaseIds = new Set<string>();
  const unitPhaseById = new Map(
    storyUnits.filter((u) => u.phase_ref).map((u) => [u.id, u.phase_ref!]),
  );
  const explicitActivePhaseId =
    readNonEmptyString(outline?.active_phase_id) ?? readNonEmptyString(outline?.current_phase_id);
  if (explicitActivePhaseId) activePhaseIds.add(explicitActivePhaseId);
  if (Array.isArray(projectDoc.episode_outlines) && projectDoc.episode_outlines.length > 0) {
    const latestEp = asPlainRecord(
      projectDoc.episode_outlines[projectDoc.episode_outlines.length - 1],
    );
    const latestUnitRef =
      readNonEmptyString(latestEp?.unit_ref) ?? readNonEmptyString(latestEp?.story_unit_id);
    if (latestUnitRef && unitPhaseById.has(latestUnitRef)) {
      activePhaseIds.add(unitPhaseById.get(latestUnitRef)!);
    }
  }
  const normalizedIntent = intent.trim();

  const referencedToolFactionIds = new Set<string>();
  const phaseEcology: Array<Record<string, unknown>> = [];
  if (outline && Array.isArray(outline.phases)) {
    for (let idx = 0; idx < outline.phases.length; idx += 1) {
      const rawPhase = outline.phases[idx];
      const p = asPlainRecord(rawPhase);
      if (!p) continue;
      const phaseId = readNonEmptyString(p.id);
      const phaseTitle = readNonEmptyString(p.title);
      if (
        normalizedIntent &&
        ((phaseId && normalizedIntent.includes(phaseId)) ||
          (phaseTitle && normalizedIntent.includes(phaseTitle)))
      ) {
        if (phaseId) activePhaseIds.add(phaseId);
      }

      const toolFactionRefs = readStringArray(p.tool_faction_refs);
      for (const ref of toolFactionRefs) referencedToolFactionIds.add(ref);
      const mapPowerCeiling = readNonEmptyString(p.map_power_ceiling);
      const mapChangePrecursors = asPlainRecord(p.map_change_precursors);
      const spatialAnchor = asPlainRecord(p.spatial_anchor);
      const sideProfessionRelief = readNonEmptyString(p.side_profession_relief);
      const protagonistTierIdentity = readNonEmptyString(p.protagonist_tier_identity);
      const mapLocationRefs = readStringArray(p.map_location_refs);
      const mapTransitionTrigger = readNonEmptyString(p.map_transition_trigger);
      const anchorFreeform = asPlainRecord(spatialAnchor?.freeformOverride);
      const freeformOverride = p.freeform_override === true || anchorFreeform?.enabled === true;
      const intentionalVarianceReason =
        readNonEmptyString(p.intentional_variance_reason) ??
        readNonEmptyString(anchorFreeform?.reason);

      const locationPowerCeilings: Array<{ ref: string; title?: string; progressionTier: string }> =
        [];
      const seenCeilingRefs = new Set<string>();
      const anchorRegionId = readNonEmptyString(spatialAnchor?.primaryRegionObjectId);
      for (const locRef of [...mapLocationRefs, ...(anchorRegionId ? [anchorRegionId] : [])]) {
        const bare = extractAtlasBindingTargetId(locRef, 'location') ?? locRef;
        const found = ceilingByRef.get(locRef) ?? ceilingByRef.get(bare);
        if (found && !seenCeilingRefs.has(found.ref)) {
          seenCeilingRefs.add(found.ref);
          locationPowerCeilings.push(found);
        }
      }

      if (
        mapPowerCeiling ||
        mapChangePrecursors ||
        spatialAnchor ||
        toolFactionRefs.length > 0 ||
        sideProfessionRelief ||
        protagonistTierIdentity ||
        mapLocationRefs.length > 0 ||
        locationPowerCeilings.length > 0 ||
        mapTransitionTrigger ||
        freeformOverride ||
        intentionalVarianceReason
      ) {
        const isActive = phaseId
          ? activePhaseIds.has(phaseId) || (activePhaseIds.size === 0 && idx === 0)
          : false;
        phaseEcology.push({
          phaseId: p.id,
          title: p.title,
          ...(isActive ? { active: true } : {}),
          ...(mapPowerCeiling ? { map_power_ceiling: mapPowerCeiling } : {}),
          ...(protagonistTierIdentity
            ? { protagonist_tier_identity: protagonistTierIdentity }
            : {}),
          ...(mapLocationRefs.length > 0 ? { map_location_refs: mapLocationRefs } : {}),
          ...(locationPowerCeilings.length > 0
            ? { location_power_ceilings: locationPowerCeilings }
            : {}),
          ...(mapTransitionTrigger ? { map_transition_trigger: mapTransitionTrigger } : {}),
          ...(mapChangePrecursors ? { map_change_precursors: mapChangePrecursors } : {}),
          ...(spatialAnchor ? { spatial_anchor: spatialAnchor } : {}),
          ...(toolFactionRefs.length > 0 ? { tool_faction_refs: toolFactionRefs } : {}),
          ...(sideProfessionRelief ? { side_profession_relief: sideProfessionRelief } : {}),
          ...(freeformOverride ? { freeform_override: true } : {}),
          ...(intentionalVarianceReason
            ? { intentional_variance_reason: intentionalVarianceReason }
            : {}),
        });
      }
    }
  }

  // 资产卡中的工具势力（narrativeRole === '工具势力' 或被阶段 tool_faction_refs 引用）
  const toolFactions: Array<Record<string, unknown>> = [];
  for (const rawCard of assetCards) {
    const card = asPlainRecord(rawCard);
    if (!card) continue;
    const cardId = readNonEmptyString(card.id);
    const isOrgToolRole =
      card.type === 'organization' &&
      (readNonEmptyString(card.narrativeRole) === '工具势力' ||
        readNonEmptyString(asPlainRecord(card.basics)?.narrativeRole) === '工具势力');
    if (isOrgToolRole || (cardId && referencedToolFactionIds.has(cardId))) {
      toolFactions.push({
        id: cardId,
        name: card.name,
        ...(readNonEmptyString(card.narrativeRole) ? { narrativeRole: card.narrativeRole } : {}),
        ...(readNonEmptyString(card.summary) ? { summary: card.summary } : {}),
      });
    }
  }

  if (
    storyUnits.length === 0 &&
    phaseEcology.length === 0 &&
    atlasPowerCeilings.length === 0 &&
    toolFactions.length === 0
  ) {
    return '';
  }

  return serializeDocField(
    {
      ...(phaseEcology.length > 0 ? { phaseEcology } : {}),
      ...(atlasPowerCeilings.length > 0 ? { atlasPowerCeilings } : {}),
      ...(toolFactions.length > 0 ? { toolFactions } : {}),
      ...(storyUnits.length > 0 ? { storyUnits } : {}),
    },
    DOC_FIELD_VAR_MAX_CHARS,
  );
}

/**
 * P1-3：序列化既有集纲（Wave 11 扁平 KV 格式）。`<= 20,000` 字符时保持完整列表；超限时改用最新集智能滑窗
 * + 早期集纲紧凑摘要，确保完整确定性 KV 且绝不抛错崩溃。
 */
function serializeEpisodeOutlinesWithSlidingWindow(existingEpisodes: unknown): string {
  if (existingEpisodes !== undefined && !Array.isArray(existingEpisodes)) {
    throw new Error('既有集纲不是有效数组，无法完整提供；本次未派发规划员');
  }
  const list = (existingEpisodes ?? []) as unknown[];
  const fullKv = formatCompactPromptKv(list);
  if (fullKv.length <= DOC_FIELD_VAR_MAX_CHARS) {
    return fullKv;
  }

  const recentEpisodes: unknown[] = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const candidateRecent = [list[i]!, ...recentEpisodes];
    const remaining = list.slice(0, i);
    const priorDigest = remaining.map((ep, idx) => {
      const rec = asPlainRecord(ep);
      return {
        id: rec?.id ?? `ep-${idx}`,
        ...(rec?.index !== undefined ? { index: rec.index } : {}),
        ...(rec?.phase_ref !== undefined ? { phase_ref: rec.phase_ref } : {}),
        ...(typeof rec?.title === 'string' ? { title: rec.title } : {}),
        ...(typeof rec?.status === 'string' ? { status: rec.status } : {}),
      };
    });
    const payload = formatCompactPromptKv({
      mode: 'smart-sliding-window',
      totalEpisodes: list.length,
      omittedCount: remaining.length,
      priorDigest,
      recentEpisodes: candidateRecent,
    });
    if (payload.length <= DOC_FIELD_VAR_MAX_CHARS) {
      recentEpisodes.unshift(list[i]!);
    } else {
      break;
    }
  }

  const keptCount = recentEpisodes.length;
  const omitted = list.slice(0, list.length - keptCount);
  let priorDigest = omitted.map((ep, idx) => {
    const rec = asPlainRecord(ep);
    return {
      id: rec?.id ?? `ep-${idx}`,
      ...(rec?.index !== undefined ? { index: rec.index } : {}),
      ...(rec?.phase_ref !== undefined ? { phase_ref: rec.phase_ref } : {}),
      ...(typeof rec?.title === 'string' ? { title: rec.title.slice(0, 40) } : {}),
      ...(typeof rec?.status === 'string' ? { status: rec.status } : {}),
    };
  });

  let windowKv = formatCompactPromptKv({
    mode: 'smart-sliding-window',
    totalEpisodes: list.length,
    omittedCount: omitted.length,
    priorDigest,
    recentEpisodes,
  });
  if (windowKv.length > DOC_FIELD_VAR_MAX_CHARS && priorDigest.length > 0) {
    // 若摘要条数过多仍超 budget，保留尾部最新摘要条目并标注总省略数。
    const stepShrink = Math.max(1, Math.floor(priorDigest.length / 2));
    while (windowKv.length > DOC_FIELD_VAR_MAX_CHARS && priorDigest.length > 0) {
      priorDigest = priorDigest.slice(Math.min(priorDigest.length, stepShrink));
      windowKv = formatCompactPromptKv({
        mode: 'smart-sliding-window',
        totalEpisodes: list.length,
        omittedCount: omitted.length,
        priorDigestTruncated: true,
        priorDigest,
        recentEpisodes,
      });
    }
  }
  if (windowKv.length > DOC_FIELD_VAR_MAX_CHARS) {
    // 极端超长边界：取消仅留 3 章的保守硬砍，保留最近 20 集完整核心信息与摘要。
    const compactTail = list.slice(-20).map((ep, idx) => {
      const rec = asPlainRecord(ep);
      return {
        id: rec?.id ?? `tail-${idx}`,
        ...(rec?.index !== undefined ? { index: rec.index } : {}),
        ...(rec?.phase_ref !== undefined ? { phase_ref: rec.phase_ref } : {}),
        ...(typeof rec?.title === 'string' ? { title: rec.title.slice(0, 120) } : {}),
        ...(typeof rec?.status === 'string' ? { status: rec.status } : {}),
        ...(typeof rec?.core_event === 'string'
          ? { core_event_preview: rec.core_event.slice(0, 3000) }
          : {}),
      };
    });
    windowKv = formatCompactPromptKv({
      mode: 'smart-sliding-window',
      totalEpisodes: list.length,
      omittedCount: Math.max(0, list.length - compactTail.length),
      priorDigest: [],
      recentEpisodes: compactTail,
    });
  }
  return windowKv;
}

// ── Wave 7：零 LLM 既有角色名录避重摘要 + 按题材确定性注入命名规范（只读 + 静默兜底）──

const SAFE_NAMING_REF_FILENAME_RE = /^[a-z0-9-]+\.md$/i;
const NAMING_TIERS_SET = new Set<string>(['S', 'A', 'B', 'C']);

export const FALLBACK_NAMING_RULES_SUMMARY =
  '【新角色命名规范（内置精简兜底）】S/A 级核心角色须锁定世界观语源与一句话命运锚点，高频呼唤名 2–3 字、同阵营声调与首尾字错开；3 人以上平级组织优先匹配封闭序列集并留白 20%–30% 席位；常驻 B 级重行当质感，C 级路人保持质朴烟火气（禁起仙帝名）；严禁 AI 废名（林辰/苏婉/叶玄/沈砚/顾倾城/凌霄/墨渊等）及无典故“轩/辰/凌/汐/墨/梓/昊”。';

const NAMING_ANTI_CLICHE_FOOTER =
  '- 避坑红线：严禁 AI 废名（林辰/苏婉/叶玄/沈砚等）及无典故“轩/辰/凌/汐/墨/梓/昊”；C 级路人保持质朴烟火气禁起仙帝名。';

const namingRefSummaryCache = new Map<string, string>();

function clampNamingChars(text: string, maxChars: number): string {
  const normalized = text.trim();
  if (!normalized || maxChars <= 0) return '';
  if (normalized.length <= maxChars) return normalized;
  if (maxChars <= 1) return normalized.slice(0, maxChars);
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

export interface PlannerRatingFilterOptions {
  allowAdult?: boolean;
  cardSchema?: CardSchemaSpec | null;
  bookDistributionProfile?: BookDistributionProfile;
  sessionTrackScope?: SessionTrackScope;
  targetChapterId?: string;
  chapterDistributionMode?: DistributionMode | string | null;
}

/**
 * Filter raw `asset_cards` by authoritative `allowAdult` & `cardSchema` (Fail-Closed default: `allowAdult = false`).
 */
export function filterAssetCardsForRatingTrack(
  rawAssetCards: unknown,
  opts?: { allowAdult?: boolean; cardSchema?: CardSchemaSpec | null },
): unknown {
  if (!Array.isArray(rawAssetCards)) return rawAssetCards;
  if (opts?.allowAdult === true) return rawAssetCards;
  return rawAssetCards.filter((card) => !isAdultOnlyAssetCard(card, opts?.cardSchema));
}

/**
 * Extract lightweight character summaries for zero-LLM cast name digest & collision avoidance.
 * Fail-Closed by default (`allowAdult !== true` strips adult-only character cards via `isAdultOnlyAssetCard`).
 */
export function extractCharacterAuditSummaries(
  rawAssetCards: unknown,
  opts?: { allowAdult?: boolean; cardSchema?: CardSchemaSpec | null },
): NameAuditCardSummary[] {
  if (!Array.isArray(rawAssetCards)) return [];
  const allowAdult = opts?.allowAdult === true;
  const summaries: NameAuditCardSummary[] = [];
  for (const item of rawAssetCards) {
    const rec = asPlainRecord(item);
    if (!rec || rec.type !== 'character') continue;
    if (!allowAdult && isAdultOnlyAssetCard(rec, opts?.cardSchema)) continue;
    const name = readNonEmptyString(rec.name);
    if (!name) continue;
    const id = readNonEmptyString(rec.id);
    const basics = asPlainRecord(rec.basics);
    const fields = asPlainRecord(rec.fields);
    const namingProfile = asPlainRecord(rec.namingProfile) ?? asPlainRecord(fields?.namingProfile);
    const aliases = [
      ...readStringArray(rec.aliases),
      ...readStringArray(basics?.aliases),
      ...readStringArray(fields?.aliases),
    ];
    const deprecatedNames = readStringArray(namingProfile?.deprecatedNames);
    const rawTier = readNonEmptyString(namingProfile?.tier);
    const tier =
      rawTier && NAMING_TIERS_SET.has(rawTier) ? (rawTier as CharacterNamingTier) : undefined;
    const etymology = readNonEmptyString(namingProfile?.etymology);
    summaries.push({
      ...(id ? { id } : {}),
      name,
      ...(aliases.length > 0 ? { aliases: Array.from(new Set(aliases)) } : {}),
      ...(deprecatedNames.length > 0
        ? { deprecatedNames: Array.from(new Set(deprecatedNames)) }
        : {}),
      ...(tier ? { tier } : {}),
      ...(etymology ? { etymology } : {}),
    });
  }
  return summaries;
}

function discoverExternalUserSkillRootsSync(): string[] {
  const roots: string[] = [];
  try {
    const userSkillsDir = path.join(resolveClosureConfigDir(), 'skills');
    if (!existsSync(userSkillsDir)) return roots;
    roots.push(userSkillsDir);
    const entries = readdirSync(userSkillsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const pkgDir = path.join(userSkillsDir, entry.name);
      const nestedSkillsDir = path.join(pkgDir, 'skills');
      if (existsSync(nestedSkillsDir)) {
        roots.push(nestedSkillsDir);
      } else {
        roots.push(pkgDir);
      }
    }
  } catch {
    // Best-effort read-only probe of user external skills directory
  }
  return roots;
}

export function resolveCandidateNamingRefPaths(
  refFile: string,
  options?: {
    projectPath?: string;
    skillsRootOverride?: string;
    externalSkillRoots?: readonly string[];
  },
): string[] {
  if (!SAFE_NAMING_REF_FILENAME_RE.test(refFile)) return [];
  if (options?.skillsRootOverride !== undefined) {
    return [path.join(options.skillsRootOverride, 'character-naming', 'references', refFile)];
  }
  const candidates: string[] = [];
  const pushSkillRoot = (root: string) => {
    const trimmed = root.trim();
    if (!trimmed) return;
    candidates.push(path.join(trimmed, 'character-naming', 'references', refFile));
  };

  // 1. Project-local skill overrides (`.closure/skills/` + legacy `.orison/skills/`)
  if (options?.projectPath) {
    pushSkillRoot(path.join(options.projectPath, '.closure', 'skills'));
    pushSkillRoot(path.join(options.projectPath, '.orison', 'skills'));
  }

  // 2. Explicit + user external skill roots
  if (Array.isArray(options?.externalSkillRoots)) {
    for (const root of options.externalSkillRoots) {
      if (typeof root === 'string') pushSkillRoot(root);
    }
  }
  for (const userRoot of discoverExternalUserSkillRootsSync()) {
    pushSkillRoot(userRoot);
  }

  // 3. Authoritative bundled skill roots injected at startup (`setBundledSkillsRoots`, fixes Electron dev CJS)
  for (const bundledRoot of getBundledSkillRoots()) {
    pushSkillRoot(bundledRoot);
  }

  // 4. Legacy fallbacks (packaged resourcesPath, import.meta.url, cwd)
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath === 'string' && resourcesPath.trim().length > 0) {
    candidates.push(
      path.join(resourcesPath, 'skills', 'character-naming', 'references', refFile),
      path.join(resourcesPath, 'resources', 'skills', 'character-naming', 'references', refFile),
    );
  }
  try {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(
      path.resolve(
        thisDir,
        '../../../client/shell/resources/skills/character-naming/references',
        refFile,
      ),
      path.resolve(
        thisDir,
        '../../../../client/shell/resources/skills/character-naming/references',
        refFile,
      ),
    );
  } catch {
    // ignore import.meta.url resolution issues in bundled environments
  }
  candidates.push(
    path.resolve(
      process.cwd(),
      'apps/desktop/client/shell/resources/skills/character-naming/references',
      refFile,
    ),
    path.resolve(
      process.cwd(),
      '../client/shell/resources/skills/character-naming/references',
      refFile,
    ),
  );
  return Array.from(new Set(candidates));
}

function isMarkdownTableSeparatorLine(trimmed: string): boolean {
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '').trim();
  if (!inner) return false;
  return inner.split('|').every((cell) => /^:?-{2,}:?$/.test(cell.trim()));
}

function parseMarkdownTableRowCompact(trimmed: string): string | null {
  if (!trimmed.startsWith('|') || isMarkdownTableSeparatorLine(trimmed)) return null;
  const cells = trimmed
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim().replace(/\*\*/g, ''))
    .filter((cell) => cell.length > 0);
  if (cells.length === 0) return null;
  if (cells.length === 1) return `- ${cells[0]}`;
  return `- ${cells[0]}：${cells.slice(1).join(' / ')}`;
}

export function extractCompactNamingReferenceMarkdown(
  rawMarkdown: string,
  refFile: string,
  maxChars: number,
  opts?: { omitAntiClicheFooter?: boolean },
): string {
  const normalized = rawMarkdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  let title = refFile.replace(/\.md$/i, '');
  for (const line of lines) {
    const match = line.match(/^#\s+(.+)$/);
    if (match?.[1]?.trim()) {
      title = match[1].trim();
      break;
    }
  }

  // Prefer the dedicated `## 速查摘要` section if authored in the reference file.
  const summaryLines: string[] = [];
  const quickTableDataLines: string[] = [];
  const quickIdx = lines.findIndex((line) => /^##\s+.*(?:速查摘要|核心算子|避坑|总览)/.test(line));
  if (quickIdx >= 0) {
    let seenTableHeader = false;
    let seenTableSeparator = false;
    for (let i = quickIdx + 1; i < lines.length; i += 1) {
      const trimmed = lines[i]!.trim();
      if (!trimmed) continue;
      if (trimmed === '---' || /^##\s+/.test(trimmed)) break;
      if (trimmed.startsWith('|')) {
        if (isMarkdownTableSeparatorLine(trimmed)) {
          seenTableSeparator = true;
          continue;
        }
        if (!seenTableHeader) {
          seenTableHeader = true;
          continue;
        }
        if (seenTableSeparator) {
          const compactRow = parseMarkdownTableRowCompact(trimmed);
          if (compactRow && quickTableDataLines.length < 6) {
            quickTableDataLines.push(compactRow);
          }
        }
        continue;
      }
      summaryLines.push(trimmed.replace(/\*\*/g, ''));
    }
    if (summaryLines.length === 0 && quickTableDataLines.length > 0) {
      summaryLines.push(...quickTableDataLines);
    }
  }

  // Fallback extraction: pick concise top-level bullet/blockquote highlights outside tables/code fences.
  if (summaryLines.length === 0) {
    let inFence = false;
    const fallbackTableRows: string[] = [];
    let seenTableHeader = false;
    let seenTableSeparator = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('```')) {
        inFence = !inFence;
        continue;
      }
      if (inFence || !trimmed || trimmed === '---' || /^#\s+/.test(trimmed)) {
        continue;
      }
      if (trimmed.startsWith('|')) {
        if (isMarkdownTableSeparatorLine(trimmed)) {
          seenTableSeparator = true;
        } else if (!seenTableHeader) {
          seenTableHeader = true;
        } else if (seenTableSeparator && fallbackTableRows.length < 6) {
          const compactRow = parseMarkdownTableRowCompact(trimmed);
          if (compactRow) fallbackTableRows.push(compactRow);
        }
        continue;
      }
      if (/^(?:[-*]|\d+\.|>)\s+/.test(trimmed)) {
        summaryLines.push(trimmed.replace(/\*\*/g, ''));
        if (summaryLines.length >= 6) break;
      }
    }
    if (summaryLines.length === 0 && fallbackTableRows.length > 0) {
      summaryLines.push(...fallbackTableRows);
    }
  }

  const header = `【题材命名规范｜${title}（${refFile}）】`;
  const body = summaryLines.length > 0 ? summaryLines.join('\n') : FALLBACK_NAMING_RULES_SUMMARY;
  const needFooter = !opts?.omitAntiClicheFooter && !body.includes('林辰');
  const withFooter = needFooter
    ? `${header}\n${body}\n${NAMING_ANTI_CLICHE_FOOTER}`
    : `${header}\n${body}`;
  return clampNamingChars(withFooter, maxChars);
}

function loadNamingReferenceSummary(
  refFile: string,
  maxChars: number,
  options?: {
    projectPath?: string;
    skillsRootOverride?: string;
    externalSkillRoots?: readonly string[];
    omitAntiClicheFooter?: boolean;
  },
): string | null {
  const candidatePaths = resolveCandidateNamingRefPaths(refFile, {
    projectPath: options?.projectPath,
    skillsRootOverride: options?.skillsRootOverride,
    externalSkillRoots: options?.externalSkillRoots,
  });

  for (const filePath of candidatePaths) {
    try {
      if (!existsSync(filePath)) continue;
      const cacheKey = `${filePath}::${maxChars}::${options?.omitAntiClicheFooter ? 'nofoot' : 'foot'}`;
      const cached = namingRefSummaryCache.get(cacheKey);
      if (cached) {
        return cached;
      }
      const raw = readFileSync(filePath, 'utf8');
      if (!raw.trim()) continue;
      const extracted = extractCompactNamingReferenceMarkdown(raw, refFile, maxChars, {
        omitAntiClicheFooter: options?.omitAntiClicheFooter,
      });
      if (namingRefSummaryCache.size < 128) {
        namingRefSummaryCache.set(cacheKey, extracted);
      }
      return extracted;
    } catch {
      // Best-effort read-only lookup; silently fall through to next candidate or fallback
    }
  }

  return null;
}

/**
 * Deterministically select & extract a compact (~400–600 chars) genre-matched naming reference summary
 * from the bundled `character-naming/references/<file>.md`, merging primary + secondary references
 * (65%/35% budget) for hybrid genres, with silent built-in fallback on missing path.
 */
export function buildNamingStyleGuideForProject(input: {
  genreTags?: readonly string[];
  overviewText?: string;
  writingRulesText?: string;
  projectPath?: string;
  skillsRootOverride?: string;
  externalSkillRoots?: readonly string[];
  maxChars?: number;
}): { referenceFile: string; referenceFiles: string[]; guideText: string; usedFallback: boolean } {
  const maxChars = Math.max(180, Math.floor(input.maxChars ?? 560));
  const selected = selectNamingReferencesForProject({
    genreTags: input.genreTags,
    overviewText: input.overviewText,
    writingRulesText: input.writingRulesText,
  });
  const primaryFile = selected[0] ?? 'anti-cliche-and-audit-checklist.md';
  const secondaryFile = selected.length >= 2 ? selected[1] : undefined;

  if (secondaryFile && secondaryFile !== primaryFile) {
    const primaryBudget = Math.max(110, Math.floor(maxChars * 0.65));
    const secondaryBudget = Math.max(90, maxChars - primaryBudget - 1);
    const primaryText = loadNamingReferenceSummary(primaryFile, primaryBudget, {
      projectPath: input.projectPath,
      skillsRootOverride: input.skillsRootOverride,
      externalSkillRoots: input.externalSkillRoots,
      omitAntiClicheFooter: true,
    });
    const secondaryText = loadNamingReferenceSummary(secondaryFile, secondaryBudget, {
      projectPath: input.projectPath,
      skillsRootOverride: input.skillsRootOverride,
      externalSkillRoots: input.externalSkillRoots,
      omitAntiClicheFooter: false,
    });

    if (primaryText && secondaryText) {
      return {
        referenceFile: primaryFile,
        referenceFiles: [primaryFile, secondaryFile],
        guideText: clampNamingChars(`${primaryText}\n${secondaryText}`, maxChars),
        usedFallback: false,
      };
    }
    if (primaryText) {
      const fullPrimary =
        loadNamingReferenceSummary(primaryFile, maxChars, {
          projectPath: input.projectPath,
          skillsRootOverride: input.skillsRootOverride,
          externalSkillRoots: input.externalSkillRoots,
        }) ?? primaryText;
      return {
        referenceFile: primaryFile,
        referenceFiles: [primaryFile],
        guideText: fullPrimary,
        usedFallback: false,
      };
    }
    if (secondaryText) {
      const fullSecondary =
        loadNamingReferenceSummary(secondaryFile, maxChars, {
          projectPath: input.projectPath,
          skillsRootOverride: input.skillsRootOverride,
          externalSkillRoots: input.externalSkillRoots,
        }) ?? secondaryText;
      return {
        referenceFile: secondaryFile,
        referenceFiles: [secondaryFile],
        guideText: fullSecondary,
        usedFallback: false,
      };
    }
  } else {
    const singleText = loadNamingReferenceSummary(primaryFile, maxChars, {
      projectPath: input.projectPath,
      skillsRootOverride: input.skillsRootOverride,
      externalSkillRoots: input.externalSkillRoots,
    });
    if (singleText) {
      return {
        referenceFile: primaryFile,
        referenceFiles: [primaryFile],
        guideText: singleText,
        usedFallback: false,
      };
    }
  }

  return {
    referenceFile: primaryFile,
    referenceFiles:
      secondaryFile && secondaryFile !== primaryFile ? [primaryFile, secondaryFile] : [primaryFile],
    guideText: clampNamingChars(FALLBACK_NAMING_RULES_SUMMARY, maxChars),
    usedFallback: true,
  };
}

/**
 * Build combined zero-LLM `existingCastNamesDigest` + genre-matched `namingStyleGuide` for background
 * planners & brief-compiler. Returns empty strings when the project has no character/world/genre context
 * (Omission over Stub).
 */
export function buildProjectAutoNamingContext(input: {
  assetCards?: unknown;
  genreTags?: readonly string[];
  overviewText?: string;
  writingRulesText?: string;
  projectPath?: string;
  skillsRootOverride?: string;
  externalSkillRoots?: readonly string[];
  maxGuideChars?: number;
  allowAdult?: boolean;
  cardSchema?: CardSchemaSpec | null;
}): {
  existingCastNamesDigest: string;
  namingStyleGuide: string;
  referenceFile?: string;
  referenceFiles?: string[];
  usedFallback?: boolean;
} {
  const effectiveAllowAdult =
    input.allowAdult === true && !(input.projectPath && isShowcaseSandboxPath(input.projectPath));
  const characterCards = extractCharacterAuditSummaries(input.assetCards, {
    allowAdult: effectiveAllowAdult,
    cardSchema: input.cardSchema,
  });
  const existingCastNamesDigest = buildExistingCastNamesDigest(characterCards);
  const cleanTags = (input.genreTags ?? []).filter(
    (t) => typeof t === 'string' && t.trim().length > 0,
  );
  const hasContext =
    characterCards.length > 0 ||
    cleanTags.length > 0 ||
    Boolean(input.overviewText && input.overviewText.trim().length > 0) ||
    Boolean(input.writingRulesText && input.writingRulesText.trim().length > 0);

  if (!hasContext) {
    return { existingCastNamesDigest: '', namingStyleGuide: '' };
  }

  const styleGuide = buildNamingStyleGuideForProject({
    genreTags: cleanTags,
    overviewText: input.overviewText,
    writingRulesText: input.writingRulesText,
    projectPath: input.projectPath,
    skillsRootOverride: input.skillsRootOverride,
    externalSkillRoots: input.externalSkillRoots,
    maxChars: input.maxGuideChars ?? 560,
  });

  return {
    existingCastNamesDigest,
    namingStyleGuide: styleGuide.guideText,
    referenceFile: styleGuide.referenceFile,
    referenceFiles: styleGuide.referenceFiles,
    usedFallback: styleGuide.usedFallback,
  };
}

export function extractPlannerNamingInputs(
  projectDoc: Record<string, unknown>,
  styleBrief: string,
): { genreTags: string[]; overviewText: string; writingRulesText: string } {
  const cb = asPlainRecord(projectDoc.creative_brief);
  const ws = asPlainRecord(projectDoc.world_setting);
  const outline = asPlainRecord(projectDoc.outline_v2);
  const genreTags = Array.from(
    new Set([
      ...readStringArray(cb?.genre_tags),
      ...readStringArray(cb?.genres),
      ...(readNonEmptyString(cb?.genre) ? [readNonEmptyString(cb?.genre)!] : []),
      ...readStringArray(outline?.genre_tags),
    ]),
  );
  const overviewText = [
    readNonEmptyString(cb?.rawRequirement),
    readNonEmptyString(cb?.premise),
    readNonEmptyString(cb?.summary),
    readNonEmptyString(cb?.logline),
    readNonEmptyString(ws?.premise),
    readNonEmptyString(ws?.summary),
    readNonEmptyString(ws?.world_constitution),
  ]
    .filter((s): s is string => Boolean(s))
    .join('\n');
  const writingRulesText = [
    styleBrief.trim(),
    projectDoc.writing_rules ? serializeDocField(projectDoc.writing_rules, 2000) : '',
  ]
    .filter((s) => s.length > 0)
    .join('\n');
  return { genreTags, overviewText, writingRulesText };
}

export function buildStoryPlannerVars(
  intent: string,
  projectDoc: Record<string, unknown>,
  styleBrief = '',
  danglingRefs: DanglingSceneRef[] = [],
  projectPath?: string,
  ratingOptions?: PlannerRatingFilterOptions,
): Record<string, string> {
  const allowAdult = resolvePlannerAllowAdult({
    projectDoc,
    projectPath,
    bookDistributionProfile: ratingOptions?.bookDistributionProfile,
    allowAdultOverride: ratingOptions?.allowAdult,
    sessionTrackScope: ratingOptions?.sessionTrackScope,
    targetChapterId: ratingOptions?.targetChapterId,
    chapterDistributionMode: ratingOptions?.chapterDistributionMode,
  });
  const cardSchema =
    ratingOptions?.cardSchema !== undefined
      ? ratingOptions.cardSchema
      : projectPath
        ? loadProjectCardSchemaSync(projectPath)
        : undefined;
  const safeAssetCards = filterAssetCardsForRatingTrack(projectDoc.asset_cards, {
    allowAdult,
    cardSchema,
  });
  const safeProjectDoc = sanitizeProjectDocForPublicTrack(projectDoc, {
    allowAdult,
    safeAssetCards,
  });
  const namingInputs = extractPlannerNamingInputs(safeProjectDoc, styleBrief);
  const namingCtx = buildProjectAutoNamingContext({
    assetCards: safeAssetCards,
    genreTags: namingInputs.genreTags,
    overviewText: namingInputs.overviewText,
    writingRulesText: namingInputs.writingRulesText,
    projectPath,
    allowAdult,
    cardSchema,
  });
  const cleanIntent = sanitizePersonaQuirksFromText(intent).text;
  return {
    requirement: cleanIntent,
    world_setting: serializeDocField(safeProjectDoc.world_setting),
    asset_cards: serializeDocField(safeAssetCards),
    existingCastNamesDigest: namingCtx.existingCastNamesDigest,
    namingStyleGuide: namingCtx.namingStyleGuide,
    relationship_graph: serializeDocField(safeProjectDoc.relationship_graph),
    outline_v2: serializeDocField(safeProjectDoc.outline_v2),
    taboos: extractTaboos(safeProjectDoc),
    userConstraints: extractUserConstraints(safeProjectDoc),
    world_state_snapshot: buildCompactWorldStateOverview(safeProjectDoc),
    atlas: buildCompactAtlasOverview(safeProjectDoc),
    commercialBrief: buildCommercialBriefVar(safeProjectDoc),
    plotRuler: buildPlotRulerVar(safeProjectDoc),
    storyUnitsContext: buildStoryUnitsAndEcologyVar(safeProjectDoc, cleanIntent),
    patternGuide: derivePatternGuide(safeProjectDoc) ?? '',
    narrativeEnumGuide: formatNarrativeEnumGuide(),
    craftGuide: STORY_PLANNER_CRAFT_GUIDE,
    styleBrief,
    danglingRefs: formatDanglingRefsList(danglingRefs),
  };
}

export function buildEpisodePlannerVars(
  intent: string,
  projectDoc: Record<string, unknown>,
  styleBrief = '',
  projectPath?: string,
  ratingOptions?: PlannerRatingFilterOptions,
): Record<string, string> {
  const allowAdult = resolvePlannerAllowAdult({
    projectDoc,
    projectPath,
    bookDistributionProfile: ratingOptions?.bookDistributionProfile,
    allowAdultOverride: ratingOptions?.allowAdult,
    sessionTrackScope: ratingOptions?.sessionTrackScope,
    targetChapterId: ratingOptions?.targetChapterId,
    chapterDistributionMode: ratingOptions?.chapterDistributionMode,
  });
  const cardSchema =
    ratingOptions?.cardSchema !== undefined
      ? ratingOptions.cardSchema
      : projectPath
        ? loadProjectCardSchemaSync(projectPath)
        : undefined;
  const safeAssetCards = filterAssetCardsForRatingTrack(projectDoc.asset_cards, {
    allowAdult,
    cardSchema,
  });
  const safeProjectDoc = sanitizeProjectDocForPublicTrack(projectDoc, {
    allowAdult,
    safeAssetCards,
  });
  const episodeOutlines = serializeEpisodeOutlinesWithSlidingWindow(
    safeProjectDoc.episode_outlines,
  );
  const namingInputs = extractPlannerNamingInputs(safeProjectDoc, styleBrief);
  const namingCtx = buildProjectAutoNamingContext({
    assetCards: safeAssetCards,
    genreTags: namingInputs.genreTags,
    overviewText: namingInputs.overviewText,
    writingRulesText: namingInputs.writingRulesText,
    projectPath,
    allowAdult,
    cardSchema,
  });
  const cleanIntent = sanitizePersonaQuirksFromText(intent).text;
  return {
    requirement: cleanIntent,
    outline: serializeDocField(safeProjectDoc.outline_v2),
    world_setting: serializeDocField(safeProjectDoc.world_setting),
    episode_outlines: episodeOutlines,
    scene_graph: serializeDocField(safeProjectDoc.scene_graph),
    growth_curve: serializeDocField(safeProjectDoc.growth_curve),
    pacing_curve: serializeDocField(safeProjectDoc.pacing_curve),
    emotion_curve: serializeDocField(safeProjectDoc.emotion_curve),
    asset_cards: serializeDocField(safeAssetCards),
    existingCastNamesDigest: namingCtx.existingCastNamesDigest,
    namingStyleGuide: namingCtx.namingStyleGuide,
    relationship_graph: serializeDocField(safeProjectDoc.relationship_graph),
    promise_registry: serializeDocField(safeProjectDoc.promise_registry),
    world_state_snapshot: buildCompactWorldStateOverview(safeProjectDoc),
    atlas: buildCompactAtlasOverview(safeProjectDoc),
    commercialBrief: buildCommercialBriefVar(safeProjectDoc),
    plotRuler: buildPlotRulerVar(safeProjectDoc),
    storyUnitsContext: buildStoryUnitsAndEcologyVar(safeProjectDoc, cleanIntent),
    craftGuide: EPISODE_PLANNER_CRAFT_GUIDE,
    styleBrief,
  };
}

// ── 共用派发核（两工具共享 graceful 骨架，mirror dispatch-researcher execute 结构）──

export interface PlannerDispatchPlan {
  toolId: string;
  role: string;
  allowedTools: readonly string[];
  buildVars: (
    intent: string,
    projectDoc: Record<string, unknown>,
    styleBrief: string,
    danglingRefs: DanglingSceneRef[],
    projectPath?: string,
    ratingOptions?: PlannerRatingFilterOptions,
  ) => Record<string, string>;
  /**
   * W2 战线 C：派发前经 executeRemoteTool 读悬空引用清单（story-planner 专属——其 yaml 契约有
   * 对账纪律段 + danglingRefs var；episode-planner 无此 var 不读不花三跳读通道）。
   * best-effort：读失败 → 空清单 → var「无待对齐引用」，绝不阻断派发主路径。
   */
  withDanglingRefs?: boolean;
  /** 转文字路径提示（graceful 消息尾部——派发不可行/失败时 leader 可走的替代共创路径）。 */
  fallbackHint: string;
}

export async function executePlannerDispatch(
  params: { intent: string },
  ctx: ToolContext,
  plan: PlannerDispatchPlan,
) {
  const cleanIntent = sanitizePersonaQuirksFromText(params.intent).text;
  if (!ctx.skillExecutor?.runAgentWithExplicitSystem) {
    logger.warn(
      { sessionId: ctx.sessionId },
      `${plan.toolId}: runAgentWithExplicitSystem unavailable → graceful degrade`,
    );
    return {
      title: plan.toolId,
      output: `规划员派发通道不可用（当前会话未注入子 agent 执行器）。可${plan.fallbackHint}。`,
      metadata: { ok: false, reason: 'dispatch-unavailable' },
    };
  }

  const projectDoc = await readProjectYamlDocument(ctx.projectPath, plan.toolId);
  if (!projectDoc) {
    return {
      title: plan.toolId,
      output: `项目文件（project.yaml）读取失败，无法为规划员准备项目现状资料。可${plan.fallbackHint}。`,
      metadata: { ok: false, reason: 'project-unreadable' },
    };
  }

  // 风格卡片 MVP（B 路 D7）：settings/style.md → 精简版风格要点（声音画像+禁则+情绪手法+期待管理）
  // 注入规划派发 vars——规划期就要对齐的四件（大纲节拍与场景选择据此同构）。无卡/读失败 → ''
  // （readStyleCardBody graceful 降级，mirror dispatch 降级谱——风格卡纯增益，绝不阻断派发）。
  const styleCardBody = await readStyleCardBody(ctx.projectPath);
  const legacyStyleBrief = styleCardBody ? buildStyleBrief(styleCardBody) : '';
  const writingRules = await loadProjectWritingRules(ctx.projectPath);
  let rulesStyleBrief = '';
  if (writingRules) {
    const rawOutline = projectDoc.outline_v2 as
      | { phases?: Array<{ id: string; title?: string }> }
      | undefined;
    const outlinePhases = Array.isArray(rawOutline?.phases)
      ? rawOutline.phases.filter((p): p is { id: string; title?: string } =>
          Boolean(p && typeof p.id === 'string'),
        )
      : [];
    const matchedPhase = outlinePhases.find(
      (p) => cleanIntent.includes(p.id) || (p.title && cleanIntent.includes(p.title)),
    );
    const rawEpisodes = Array.isArray(projectDoc.episode_outlines)
      ? projectDoc.episode_outlines
      : [];
    const recentTitles = rawEpisodes
      .map((ep) =>
        ep && typeof ep === 'object' && typeof (ep as Record<string, unknown>).title === 'string'
          ? ((ep as Record<string, unknown>).title as string)
          : '',
      )
      .filter((t) => t.length > 0);
    rulesStyleBrief = compilePlannerWritingRules(writingRules, {
      target: plan.role === EPISODE_PLANNER_ROLE ? 'episode-planner' : 'story-planner',
      phaseId: matchedPhase?.id ?? (outlinePhases.length === 1 ? outlinePhases[0]!.id : undefined),
      phaseTitle:
        matchedPhase?.title ?? (outlinePhases.length === 1 ? outlinePhases[0]!.title : undefined),
      outlinePhases,
      recentTitles,
    });
  }
  const styleBrief = [legacyStyleBrief, rulesStyleBrief]
    .filter((part) => part.length > 0)
    .join('\n\n');

  const danglingRefs =
    plan.withDanglingRefs === true ? await readDanglingSceneRefItemsBestEffort(ctx) : [];

  let enrichedProjectDoc = projectDoc;
  if (projectDoc.atlas === undefined && projectDoc.atlas_overview === undefined) {
    try {
      const atlasRaw = await readFile(path.join(ctx.projectPath, 'maps', 'atlas.json'), 'utf8');
      const atlasDoc = readAtlasDocument(atlasRaw);
      if (atlasDoc.status === 'ok') {
        const compact = summarizeAtlasWorkspace(
          atlasDoc.workspace as unknown as {
            objects?: Record<string, Record<string, unknown>>;
            connections?: Record<string, Record<string, unknown>>;
          },
        );
        if (compact) {
          enrichedProjectDoc = {
            ...enrichedProjectDoc,
            atlas_overview: compact,
            __atlas_workspace: atlasDoc.workspace,
          };
        }
      }
    } catch {
      // 未启用 Atlas 或读取失败：优雅降级，不阻断规划员派发。
    }
  }

  if (
    enrichedProjectDoc.world_state_snapshot === undefined &&
    enrichedProjectDoc.world_state_overview === undefined
  ) {
    try {
      const sharedCtx = await compileSharedStoryContext({
        projectPath: ctx.projectPath,
        projectDoc: enrichedProjectDoc,
        sessionId: ctx.sessionId,
        scope: ctx.readContext ? { readContext: ctx.readContext } : undefined,
        toolContext: ctx,
      });
      const liveWorldSections = [
        sharedCtx.l1LiveStoryRadar.worldStateAndDirtyWarning,
        sharedCtx.l1LiveStoryRadar.customWorldTablesSummary,
        sharedCtx.l0StaticBookBone.cardSchemaSummary,
        sharedCtx.l1LiveStoryRadar.promiseUrgencySummary,
        sharedCtx.l1LiveStoryRadar.cognitionAndSecretsWatchlist,
      ].filter((part) => Boolean(part && part.trim().length > 0));
      if (liveWorldSections.length > 0) {
        enrichedProjectDoc = {
          ...enrichedProjectDoc,
          world_state_snapshot: {
            watermark: sharedCtx.watermark,
            liveSummary: liveWorldSections.join('\n'),
          },
        };
      }
    } catch {
      // Best-effort live hydration; never block planner dispatch
    }
  }

  const activeSession = ctx.sessionId ? getSession(ctx.sessionId) : undefined;
  const sessionTrackScope = activeSession ? getSessionTrackScope(activeSession.id) : undefined;
  const targetChapterId = activeSession?.boundChapterId;
  const plannerAllowAdult = resolvePlannerAllowAdult({
    projectDoc: enrichedProjectDoc,
    projectPath: ctx.projectPath,
    bookDistributionProfile: writingRules?.bookDistributionProfile,
    sessionTrackScope,
    targetChapterId,
    readContext: ctx.readContext,
  });
  const plannerCardSchema = loadProjectCardSchemaSync(ctx.projectPath);
  if (!plannerAllowAdult) {
    const safeCards = Array.isArray(enrichedProjectDoc.asset_cards)
      ? filterAssetCardsForRatingTrack(enrichedProjectDoc.asset_cards, {
          allowAdult: false,
          cardSchema: plannerCardSchema,
        })
      : enrichedProjectDoc.asset_cards;
    enrichedProjectDoc = sanitizeProjectDocForPublicTrack(enrichedProjectDoc, {
      allowAdult: false,
      safeAssetCards: safeCards,
    });
  }

  try {
    const vars = plan.buildVars(
      cleanIntent,
      enrichedProjectDoc,
      styleBrief,
      danglingRefs,
      ctx.projectPath,
      {
        allowAdult: plannerAllowAdult,
        cardSchema: plannerCardSchema,
        bookDistributionProfile: writingRules?.bookDistributionProfile,
        sessionTrackScope,
        targetChapterId,
      },
    );
    const result = await ctx.skillExecutor.runAgentWithExplicitSystem(
      ctx.sessionId,
      plan.role,
      vars,
      {
        ...(ctx.abort ? { abort: ctx.abort } : {}),
        ...(ctx.spawnDepth !== undefined ? { spawnDepth: ctx.spawnDepth } : {}),
        // dogfood R2 #3 二段：leader 工具派发族透传 child 事件通道——缺了则 started/delta/
        // 终帧全不上浮（子 agent 组在 UI 全不可见，本 finding 真根因之一）。
        ...(ctx.emitChildEvent ? { emitChildEvent: ctx.emitChildEvent } : {}),
        allowedTools: [...plan.allowedTools],
      },
    );
    const rawContent = result.content ?? '';
    const dsmlIdx = rawContent.search(/<[｜|]DSML[｜|]/);
    const cleanedContent = (dsmlIdx >= 0 ? rawContent.slice(0, dsmlIdx) : rawContent).trim();
    if (!cleanedContent) {
      const hadDsml = dsmlIdx >= 0;
      return {
        title: plan.toolId,
        output: hadDsml
          ? `规划员误输出了未完成伪工具标记而非草案正文。请重试，或${plan.fallbackHint}。`
          : `规划员返回了空草案（可能被中断或超时）。请重试，或${plan.fallbackHint}。`,
        metadata: { ok: false, reason: hadDsml ? 'malformed-dsml-output' : 'empty-output' },
      };
    }
    return {
      title: plan.toolId,
      output: cleanedContent,
      metadata: { ok: true },
    };
  } catch (err) {
    logger.warn(
      { sessionId: ctx.sessionId, err: err instanceof Error ? err.message : String(err) },
      `${plan.toolId}: dispatch failed → graceful degrade`,
    );
    return {
      title: plan.toolId,
      output: `规划员派发失败（${err instanceof Error ? err.message : String(err)}）。请重试，或${plan.fallbackHint}。`,
      metadata: { ok: false, reason: 'dispatch-failed' },
    };
  }
}

// ── dispatch_story_planner / dispatch_episode_planner tool（defineTool，mirror dispatchResearcherTool）──

const STORY_PLANNER_FALLBACK_HINT =
  '改在对话里直接用 outline_update / scene_graph_update 工具与作者共创大纲和场景结构';

export const dispatchStoryPlannerTool = defineTool({
  id: 'dispatch_story_planner',
  description:
    'Hand off an author-aligned story premise to the dedicated story planner to draft a complete master outline (central conflict, major turning points, ending direction, and volume phases with goals, resistance, climaxes, and hooks) plus a multi-line scene structure (storylines, causal links, and anchor scenes) for author review. Include all agreed structural decisions, main plotline, volume count, core characters, target scope, and special requirements in intent; do not dispatch until the overall structure is agreed with the author.',
  parameters: z.object({
    intent: z
      .string()
      .trim()
      .min(1)
      .max(8000)
      .describe(
        'Agreed story skeleton and requirements: confirmed structural model, main plotline, volume count, core characters, target scope (e.g. volume 1 or full book), and special constraints',
      ),
  }),
  async execute(params, ctx) {
    return executePlannerDispatch(params, ctx, {
      toolId: 'dispatch_story_planner',
      role: STORY_PLANNER_ROLE,
      allowedTools: STORY_PLANNER_ALLOWED_TOOLS,
      buildVars: buildStoryPlannerVars,
      withDanglingRefs: true,
      fallbackHint: STORY_PLANNER_FALLBACK_HINT,
    });
  },
});

const EPISODE_PLANNER_FALLBACK_HINT = '改在对话里直接用 episode_outlines_update 工具与作者共创集纲';

export const dispatchEpisodePlannerTool = defineTool({
  id: 'dispatch_episode_planner',
  description:
    'Hand off the outline to the dedicated episode planner to draft episode-by-episode plans for author review. Each episode covers purpose, summary, core events, character progression, emotional and pacing beats, foreshadowing setups/payoffs, and chapter hooks aligned with growth turning points and volume phases. Specify target episode counts, focus storylines, pacing preferences, and constraints in intent; existing project outlines, scene graph, curves, and cards are attached automatically.',
  parameters: z.object({
    intent: z
      .string()
      .trim()
      .min(1)
      .max(8000)
      .describe(
        'Author requirements for episode planning: approximate episode count per volume, focus storylines, pacing preferences, and special constraints',
      ),
  }),
  async execute(params, ctx) {
    return executePlannerDispatch(params, ctx, {
      toolId: 'dispatch_episode_planner',
      role: EPISODE_PLANNER_ROLE,
      allowedTools: EPISODE_PLANNER_ALLOWED_TOOLS,
      buildVars: (intent, projectDoc, styleBrief, _danglingRefs, projectPath, ratingOptions) =>
        buildEpisodePlannerVars(intent, projectDoc, styleBrief, projectPath, ratingOptions),
      fallbackHint: EPISODE_PLANNER_FALLBACK_HINT,
    });
  },
});
