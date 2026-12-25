/**
 * dogfood R2 #92：世界状态面板读面 IPC（design v2「三级缩放 + 实时交互」· implement.md S2；
 * BMad CR 2026-08-30 #1+#200 / #3+#104 / #4 / #13 修订）。
 *
 * 三只读通道（`world:overview` / `world:slice-detail` / `world:subject-detail`——desktopIpcSchema
 * enum S1 已登记），数据契约单源 contracts/world-panel.ts。**纯读面零写副作用**：取数全部经
 * worldStateRepository 读接口；活动计数走 db 层 GROUP BY 聚合查询（CR #1+#200——**不实例化
 * patch 行**，替代旧「全量 listWorldSlices({withPatches:true}) 内存现算」的轻查询违例）：
 *
 * - overview = listWorldSubjects + listWorldSubjectActivityStats（每主体 patchCount/lastStoryTime/
 *   axes）+ listWorldAnchorStats（每 storyTime subjectCount/patchCount/axisCounts）+ listWorldSlices
 *   仅 slice 行（锚点 label=title / epRange 归并源）。**零 patch 的 storyTime 无锚点行、不抬
 *   latestT**（CR #13——锚点计数源 = patch 行 GROUP BY，空切片天然无行）；patchTotal = 锚点
 *   patchCount 合计。
 * - slice-detail = listWorldSlices({withPatches, storyTime: t})——**storyTime 精确切窄**，只拉该
 *   时点 patches（CR #1+#200，修掉与 overview 的全量照会共享；同 storyTime 跨多 slice：一场景
 *   跨多章时每章各产 `${episodeId}:${storyTime}` 切片，归并成同一锚点，research §1.2/§2.4）；
 *   主体组头行同 overview 聚合源（全史口径，契约注释）。
 * - subject-detail = listWorldPatches（全史，按主体收窄）。**零 reduce 计算**（CR #4：as-of 切线
 *   的快照折叠/issues 是 UI 本地纯函数重算——reduceSubject 单源复用，全史 patches 已在手；
 *   通道不收 at，切线零 IPC 不变式由「全史一次拉回」承载）。
 *
 * TODO(dogfood #92 S3+)：AnchorRow.label 的语义源是 project.yaml 场 storyTimeLabel（「入学首日」）
 * ——repository 无现成查询面，本版 label 以 slice.title 代（title 同源）。接 storyTimeLabel 时**勿
 * 为它加 db 面**：走 local-bff loadProject（mirror worldStateMaterialize 三源读取）在 handler 组装。
 *
 * TODO(dogfood #92 S3+)：overview.extracting（「世界提取中…」态）本版不产（shell 侧无写章链世界
 * 提取相位的现成真相源；schema optional 缺省）。S3 若需真源，从 per-project run 租约（agentIpc）
 * 或链相位事件推导，不在本层造轮询。
 *
 * 入口无路径解析：projectId = registry 5 位 id（mirror closureIndexIpc 的 projectId 直查形态——
 * 读查询参数全绑定，无路径安全面）；Zod 在 handler 入口校验（ipc-handlers.md「Zod 在边界」），
 * 坏参 throw（模式 B 不变量，mirror task:upsert 的 parse 形态）。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import * as yaml from 'yaml';
import { z } from 'zod';
import {
  customTableOpSchema,
  customTableRowSchema,
  customWorldTableDefSchema,
  hasExplicitR18Tag,
  isAdultOnlyAssetCard,
  mergeEffectiveWorldOverlays,
  parseTableColumnsShorthand,
  type WorldAnchorRow,
  type WorldOverview,
  type WorldPatch,
  type WorldPatchAxis,
  type WorldSimPatch,
  type WorldSimTick,
  type WorldSlice,
  type WorldSliceDetail,
  type WorldSubject,
  type WorldSubjectDetail,
  type WorldSubjectRow,
} from '@closure/shared-contracts';
import {
  worldOverviewRequestSchema,
  worldSliceDetailRequestSchema,
  worldSubjectDetailRequestSchema,
} from '@closure/shared-contracts/server';
import { createDomainActionRegistrar } from '../security/domainAction';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '../core/showcaseExecutionPolicy';
import { readCardSchemaOptionalSync } from './toolHandlers/cardSchemaAndGraphHandlers';
import {
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
  stripRestrictedTextBlocks,
} from '../core/restrictedBlockSanitizer';
import * as projectRepository from '../db/projectRepository';
import {
  deleteCustomWorldTable,
  getCustomWorldTable,
  listCustomWorldTables,
  mutateCustomWorldTable,
  projectCustomWorldTableAtStoryTime,
  summarizeCustomWorldTablesForRadar,
  upsertCustomWorldTable,
  type CustomWorldTableAsOfSnapshot,
  type CustomWorldTableDetail,
  type CustomWorldTableSummary,
  type CustomWorldTablesRadarSummary,
  type MutateCustomWorldTableResult,
} from '../db/worldCustomTablesRepository';
import { sendWorldChanged } from '../core/worldNotify';
import { getLatestCommittedSimTick, listWorldSimPatches } from '../db/worldSimV2Repository';
import {
  collectAdultProjectEpisodeIds,
  listWorldAnchorStats,
  listWorldPatches,
  listWorldSlices,
  listWorldSubjects,
  listWorldSubjectActivityStats,
  parseEpisodeIdFromSliceId,
  type WorldAnchorStats,
  type WorldSubjectActivityStats,
} from '../db/worldStateRepository';

// ── 每主体活动投影（WorldSubjectRow）──

/** 轴呈现序 = worldPatchAxisSchema enum 序（physical→cognitive→emotional→relational→factional）。 */
const AXIS_ORDER: readonly WorldPatchAxis[] = [
  'physical',
  'cognitive',
  'emotional',
  'relational',
  'factional',
];
/** 已知五轴集合（db 轴漂移防御——未知轴不进 axes/axisCounts，仍计入 patchCount）。 */
const KNOWN_AXES: ReadonlySet<string> = new Set(AXIS_ORDER);

/**
 * 单主体聚合行。registeredById 未命中（patch 引用未登记主体——数据漂移防御）时合成 entity 哨兵
 * 形态（#91 迁移同语义），不静默丢组（L2 组头完整性）。计数源 = db 聚合行（全史口径，
 * SubjectRow.patchCount / axes 契约语义）；无聚合行 = 登记未写（0 / null / []）。
 */
function subjectRowFor(
  subjectId: string,
  registeredById: Map<string, WorldSubject>,
  statsById: Map<string, WorldSubjectActivityStats>,
): WorldSubjectRow {
  const stat = statsById.get(subjectId);
  const base: WorldSubject = registeredById.get(subjectId) ?? {
    id: subjectId,
    type: 'entity',
    firstSeenStoryTime: stat?.firstStoryTime ?? 0,
  };
  return {
    ...base,
    patchCount: stat?.patchCount ?? 0,
    // null = 无任何 patch（登记未写——契约注释：主体选择区沉底呈现的判定键）。
    lastStoryTime: stat?.lastStoryTime ?? null,
    // db 聚合 axes 无序——canonical 轴序在此归一（AXIS_ORDER filter 兼做未知轴过滤）。
    axes: stat ? AXIS_ORDER.filter((a) => stat.axes.includes(a)) : [],
  };
}

// ── storyTime 场锚点（WorldAnchorRow）──

/** 全键 total record 构造器（缺轴计 0——契约：灰显由数据承载，UI 不各自补默认）。 */
function zeroAxisCounts(): Record<WorldPatchAxis, number> {
  return { physical: 0, cognitive: 0, emotional: 0, relational: 0, factional: 0 };
}

/** 尾部数字串拆分（'ep1-10' → {head:'ep1-', tail:10}；无数字尾 → tail null）。 */
function splitTrailingNumber(id: string): { head: string; tail: number | null } {
  const m = /^(.*?)(\d+)$/.exec(id);
  if (!m) return { head: id, tail: null };
  return { head: m[1], tail: Number.parseInt(m[2], 10) };
}

/**
 * 章 id 数值序 comparator（BMad CR #3+#104——修字典序倒置：`'ep1-10' < 'ep1-9'` 按字典序使
 * epRange 首尾倒挂）。先比数字尾外的 head（跨卷 `ep1-…` < `ep2-…` 正确），head 同则尾数字
 * **数值**序（ep1-9 < ep1-10 < ep1-101）；任一无数字尾回退 localeCompare 全串。
 */
function compareEpisodeIds(a: string, b: string): number {
  const sa = splitTrailingNumber(a);
  const sb = splitTrailingNumber(b);
  if (sa.tail !== null && sb.tail !== null) {
    if (sa.head !== sb.head) return sa.head.localeCompare(sb.head);
    return sa.tail !== sb.tail ? sa.tail - sb.tail : a.localeCompare(b);
  }
  return a.localeCompare(b);
}

/**
 * 章范围徽标（contract 示例 "ep1-13..20"）：去重**数值尾排序**后公共前缀 + 双侧数字尾 → 紧凑形；
 * 非数字尾回落全 id `a..b`；单 id 原样；无 episodeId → undefined（「不可算时缺省」）。
 */
function computeEpRange(episodeIds: Array<string | undefined>): string | undefined {
  const uniq = [
    ...new Set(episodeIds.filter((id): id is string => typeof id === 'string' && id.length > 0)),
  ].sort(compareEpisodeIds);
  if (uniq.length === 0) return undefined;
  if (uniq.length === 1) return uniq[0];
  const first = uniq[0];
  const last = uniq[uniq.length - 1];
  let i = 0;
  while (i < first.length && i < last.length && first[i] === last[i]) i += 1;
  const head = first.slice(0, i);
  const firstTail = first.slice(i);
  const lastTail = last.slice(i);
  if (/^\d+$/.test(firstTail) && /^\d+$/.test(lastTail)) {
    return `${head}${firstTail}..${lastTail}`;
  }
  return `${first}..${last}`;
}

/** 组内首个非空 slice.title（merge 机械取「首个非空轴标题」的镜像；组序 = repo id ASC，确定性）。 */
function firstNonEmptyTitle(slices: WorldSlice[]): string | undefined {
  for (const s of slices) {
    if (typeof s.title === 'string' && s.title.length > 0) return s.title;
  }
  return undefined;
}

/** 锚点行的 label/title/epRange 装配（label 现以 slice.title 代，见文件头 TODO）。 */
function anchorChrome(slices: WorldSlice[]): Pick<WorldAnchorRow, 'label' | 'title' | 'epRange'> {
  const title = firstNonEmptyTitle(slices);
  return { label: title, title, epRange: computeEpRange(slices.map((s) => s.episodeId)) };
}

/**
 * L1 锚点行：db 聚合计数（listWorldAnchorStats——零 patch storyTime 无行，CR #13）× slice 行
 * 归并（title/epRange）。slice 行缺失（数据漂移）时计数照用、chrome 字段缺省——graceful 不造数。
 */
function buildOverviewAnchors(stats: WorldAnchorStats[], slices: WorldSlice[]): WorldAnchorRow[] {
  const slicesByT = new Map<number, WorldSlice[]>();
  for (const slice of slices) {
    const group = slicesByT.get(slice.storyTime);
    if (group) group.push(slice);
    else slicesByT.set(slice.storyTime, [slice]);
  }
  return stats.map((stat) => ({
    t: stat.t,
    ...anchorChrome(slicesByT.get(stat.t) ?? []),
    subjectCount: stat.subjectCount,
    patchCount: stat.patchCount,
    axisCounts: stat.axisCounts,
  }));
}

/** L2 锚点行：该时点 patches 已在手（storyTime 精确拉取）——计数现算，与组内容同源。 */
function buildAnchorRowFromPatches(
  t: number,
  slices: Array<WorldSlice & { patches?: WorldPatch[] }>,
): WorldAnchorRow {
  const axisCounts = zeroAxisCounts();
  const subjectIds = new Set<string>();
  let patchCount = 0;
  for (const slice of slices) {
    for (const p of slice.patches ?? []) {
      patchCount += 1;
      subjectIds.add(p.subjectId);
      if (KNOWN_AXES.has(p.axis)) axisCounts[p.axis as WorldPatchAxis] += 1;
    }
  }
  return {
    t,
    ...anchorChrome(slices),
    subjectCount: subjectIds.size,
    patchCount,
    axisCounts,
  };
}

/** ABI-free 单测或尚未建表环境下容错读取暗流投影，绝不阻断 CR49 读面。 */
function safeReadUndercurrentOverlay<T>(reader: () => T, fallback: T): T {
  try {
    return reader();
  } catch {
    return fallback;
  }
}

function normalizeUndercurrentOverlayKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '/';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

/**
 * 纯内存判定：剔除已被同 `(subjectId, axis, fieldKey)` 的 `amendment` 补丁覆写的活跃暗流，
 * 确保 `world:slice-detail` / `world:subject-detail` 纯读零写库副作用。
 */
function filterUndercurrentNotSupersededByAmendments(
  undercurrentPatches: readonly WorldSimPatch[],
  worldPatches: readonly WorldPatch[],
): WorldSimPatch[] {
  if (undercurrentPatches.length === 0 || worldPatches.length === 0) {
    return [...undercurrentPatches];
  }
  const amendmentKeys = new Set<string>();
  for (const patch of worldPatches) {
    if (patch.source !== 'amendment') continue;
    amendmentKeys.add(
      `${patch.subjectId}\u0000${patch.axis}\u0000${normalizeUndercurrentOverlayKey(patch.path)}`,
    );
  }
  if (amendmentKeys.size === 0) {
    return [...undercurrentPatches];
  }
  return undercurrentPatches.filter((simPatch) => {
    const key = `${simPatch.subjectId}\u0000${simPatch.axis}\u0000${normalizeUndercurrentOverlayKey(simPatch.fieldKey)}`;
    return !amendmentKeys.has(key);
  });
}

const WORLD_IPC_ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;

function hasAdultWorldMarker(text: string | undefined): boolean {
  return Boolean(
    text &&
      (stripRestrictedTextBlocks(text, WORLD_IPC_ADULT_PRUNE) !== text ||
        hasExplicitR18Tag(text.split(/[_:()[\]|]+/)) ||
        /(?:^|[\s_\-|/:])r-?18g?\+?(?=$|[\s_\-|/:]|[^\x00-\x7f])/i.test(text)),
  );
}

function matchesAdultCardId(id: string | undefined, adultCardIds: ReadonlySet<string>): boolean {
  if (!id || adultCardIds.size === 0) return false;
  if (adultCardIds.has(id)) return true;
  const colon = id.indexOf(':');
  return colon > 0 && adultCardIds.has(id.slice(colon + 1));
}

export function collectAdultAssetCardIds(projectPath?: string): Set<string> {
  const ids = new Set<string>();
  if (!projectPath?.trim()) return ids;
  try {
    const resolved = path.resolve(projectPath);
    const yamlPath = path.join(resolved, 'project.yaml');
    if (!existsSync(yamlPath)) return ids;
    let cardSchema: ReturnType<typeof readCardSchemaOptionalSync> | undefined;
    try {
      cardSchema = readCardSchemaOptionalSync(resolved);
    } catch {
      cardSchema = undefined;
    }
    const doc = yaml.parse(readFileSync(yamlPath, 'utf8').replace(/^\uFEFF/, '')) as {
      asset_cards?: unknown;
    } | null;
    for (const raw of Array.isArray(doc?.asset_cards) ? doc.asset_cards : []) {
      const rec = asPlainObj(raw);
      const id = typeof rec?.id === 'string' ? rec.id.trim() : '';
      if (!rec || !id) continue;
      const tags = Array.isArray(rec.tags)
        ? rec.tags.filter((t): t is string => typeof t === 'string')
        : [];
      const legacyAdult = (Array.isArray(rec.legacyFields) ? rec.legacyFields : []).some((f) => {
        const lf = asPlainObj(f);
        const p = typeof lf?.path === 'string' ? lf.path.toLowerCase() : '';
        return (
          ((p.endsWith('ratingscope') || p.endsWith('rating_scope')) &&
            lf?.value === 'adult_only') ||
          ((p.endsWith('adult_only') || p.endsWith('adultonly')) && lf?.value === true) ||
          ((p.endsWith('distributionmode') || p.endsWith('distribution_mode')) &&
            lf?.value === 'internal_unlocked')
        );
      });
      if (
        isAdultOnlyAssetCard(rec, cardSchema) ||
        isRestrictedJsonRecord(rec, WORLD_IPC_ADULT_PRUNE) ||
        hasExplicitR18Tag(tags) ||
        hasAdultWorldMarker(typeof rec.name === 'string' ? rec.name : undefined) ||
        legacyAdult
      ) {
        ids.add(id);
      }
    }
  } catch {
    /* unreadable project.yaml degrades cleanly */
  }
  return ids;
}

function resolveWorldSliceEpisodeId(
  slice: Pick<WorldSlice, 'id' | 'episodeId'>,
): string | undefined {
  return (
    slice.episodeId?.trim() ||
    (typeof parseEpisodeIdFromSliceId === 'function'
      ? parseEpisodeIdFromSliceId(slice.id)
      : undefined)
  );
}

interface WorldTrackPolicy {
  allowAdult: boolean;
  adultEpisodeIds: Set<string>;
  adultAssetCardIds: Set<string>;
  hasProjectPath: boolean;
}

function resolveWorldTrackPolicy(projectId: string): WorldTrackPolicy {
  let projectPath: string | undefined;
  try {
    projectPath =
      typeof projectRepository.getProjectById === 'function'
        ? projectRepository.getProjectById(projectId)?.path
        : undefined;
  } catch {
    projectPath = undefined;
  }
  const hasProjectPath = Boolean(projectPath);
  const allowAdult =
    hasProjectPath &&
    !isShowcaseSandboxTarget({ projectId, projectPath }) &&
    resolveProjectEffectiveRatingTrack(projectPath).allowAdult;
  const adultEpisodeIds =
    allowAdult || !projectPath || typeof collectAdultProjectEpisodeIds !== 'function'
      ? new Set<string>()
      : collectAdultProjectEpisodeIds(projectPath);
  const adultAssetCardIds =
    allowAdult || !projectPath ? new Set<string>() : collectAdultAssetCardIds(projectPath);
  return { allowAdult, adultEpisodeIds, adultAssetCardIds, hasProjectPath };
}

function isAdultWorldSlice(slice: WorldSlice, adultEpisodeIds: ReadonlySet<string>): boolean {
  const ep = resolveWorldSliceEpisodeId(slice);
  return Boolean(
    (ep && adultEpisodeIds.has(ep)) ||
      hasAdultWorldMarker(slice.title) ||
      hasAdultWorldMarker(slice.summary) ||
      hasAdultWorldMarker(slice.kind),
  );
}

function filterWorldPatchesForTrack(
  patches: WorldPatch[],
  allowAdult: boolean,
  adultSliceIds: ReadonlySet<string>,
  adultEpisodeIds: ReadonlySet<string>,
  adultAssetCardIds?: ReadonlySet<string>,
): WorldPatch[] {
  if (allowAdult) return patches;
  let changed = false;
  const out: WorldPatch[] = [];
  for (const p of patches) {
    const ep =
      typeof parseEpisodeIdFromSliceId === 'function'
        ? parseEpisodeIdFromSliceId(p.sliceId)
        : undefined;
    if (
      adultSliceIds.has(p.sliceId) ||
      (ep && adultEpisodeIds.has(ep)) ||
      hasAdultWorldMarker(p.path) ||
      (adultAssetCardIds && matchesAdultCardId(p.subjectId, adultAssetCardIds))
    ) {
      changed = true;
      continue;
    }
    if (
      p.value &&
      typeof p.value === 'object' &&
      !Array.isArray(p.value) &&
      isRestrictedJsonRecord(p.value as Record<string, unknown>, WORLD_IPC_ADULT_PRUNE)
    ) {
      changed = true;
      continue;
    }
    const prunedVal =
      p.value !== undefined ? pruneRestrictedJsonValue(p.value, WORLD_IPC_ADULT_PRUNE) : undefined;
    if (
      typeof p.value === 'string' &&
      p.value.trim() &&
      typeof prunedVal === 'string' &&
      !prunedVal.trim()
    ) {
      changed = true;
      continue;
    }
    const prunedSummary =
      p.summary !== undefined
        ? stripRestrictedTextBlocks(p.summary, WORLD_IPC_ADULT_PRUNE)
        : undefined;
    if (p.summary?.trim() && prunedSummary === '' && p.value === undefined) {
      changed = true;
      continue;
    }
    const valChanged =
      p.value !== undefined && JSON.stringify(prunedVal) !== JSON.stringify(p.value);
    const sumChanged = prunedSummary !== p.summary;
    if (valChanged || sumChanged) {
      changed = true;
      out.push({
        ...p,
        value: prunedVal,
        ...(prunedSummary !== undefined ? { summary: prunedSummary } : {}),
      });
    } else {
      out.push(p);
    }
  }
  return changed ? out : patches;
}

function filterUndercurrentPatchesForTrack(
  patches: readonly WorldSimPatch[],
  allowAdult: boolean,
  adultEpisodeIds: ReadonlySet<string>,
  adultAssetCardIds?: ReadonlySet<string>,
): WorldSimPatch[] {
  if (allowAdult) return [...patches];
  return patches.flatMap((p) => {
    if (
      (p.asOfEpisodeId && adultEpisodeIds.has(p.asOfEpisodeId)) ||
      hasAdultWorldMarker(p.fieldKey) ||
      (adultAssetCardIds && matchesAdultCardId(p.subjectId, adultAssetCardIds))
    )
      return [];
    if (isRestrictedJsonRecord(p as unknown as Record<string, unknown>, WORLD_IPC_ADULT_PRUNE))
      return [];
    if (
      p.value &&
      typeof p.value === 'object' &&
      !Array.isArray(p.value) &&
      isRestrictedJsonRecord(p.value as Record<string, unknown>, WORLD_IPC_ADULT_PRUNE)
    )
      return [];
    const pruned = pruneRestrictedJsonValue(p, WORLD_IPC_ADULT_PRUNE);
    if (
      typeof p.value === 'string' &&
      p.value.trim() &&
      typeof pruned.value === 'string' &&
      !pruned.value.trim()
    )
      return [];
    if (
      p.summary &&
      hasAdultWorldMarker(p.summary) &&
      !pruned.summary?.trim() &&
      p.value === undefined
    )
      return [];
    return [pruned];
  });
}

function pruneEffectiveEntriesForTrack<T extends { effectiveValue?: unknown; summary?: string }>(
  entries: T[],
  allowAdult: boolean,
): T[] {
  if (allowAdult) return entries;
  return entries.flatMap((entry) => {
    if (isRestrictedJsonRecord(entry as unknown as Record<string, unknown>, WORLD_IPC_ADULT_PRUNE))
      return [];
    const pruned = pruneRestrictedJsonValue(entry, WORLD_IPC_ADULT_PRUNE);
    if (
      typeof entry.effectiveValue === 'string' &&
      entry.effectiveValue.trim() &&
      typeof pruned.effectiveValue === 'string' &&
      !pruned.effectiveValue.trim()
    )
      return [];
    return [pruned];
  });
}

function rebuildOverviewStatsFromSlices(slices: Array<WorldSlice & { patches?: WorldPatch[] }>): {
  statsById: Map<string, WorldSubjectActivityStats>;
  anchors: WorldAnchorRow[];
} {
  const subjMap = new Map<
    string,
    { patchCount: number; firstStoryTime: number; lastStoryTime: number; axes: Set<WorldPatchAxis> }
  >();
  const slicesByT = new Map<number, Array<WorldSlice & { patches?: WorldPatch[] }>>();
  for (const s of slices) {
    const group = slicesByT.get(s.storyTime) ?? [];
    group.push(s);
    slicesByT.set(s.storyTime, group);
    for (const p of s.patches ?? []) {
      const cur = subjMap.get(p.subjectId) ?? {
        patchCount: 0,
        firstStoryTime: p.storyTime,
        lastStoryTime: p.storyTime,
        axes: new Set<WorldPatchAxis>(),
      };
      cur.patchCount += 1;
      cur.firstStoryTime = Math.min(cur.firstStoryTime, p.storyTime);
      cur.lastStoryTime = Math.max(cur.lastStoryTime, p.storyTime);
      if (KNOWN_AXES.has(p.axis)) cur.axes.add(p.axis as WorldPatchAxis);
      subjMap.set(p.subjectId, cur);
    }
  }
  const statsById = new Map<string, WorldSubjectActivityStats>();
  for (const [subjectId, v] of subjMap.entries()) {
    statsById.set(subjectId, {
      subjectId,
      patchCount: v.patchCount,
      firstStoryTime: v.firstStoryTime,
      lastStoryTime: v.lastStoryTime,
      axes: [...v.axes],
    });
  }
  const anchors = [...slicesByT.entries()]
    .sort(([a], [b]) => a - b)
    .map(([t, group]) => buildAnchorRowFromPatches(t, group))
    .filter((row) => row.patchCount > 0);
  return { statsById, anchors };
}

function resolveWorldSubjectStatsAndAnchorsForTrack(
  projectId: string,
  track: WorldTrackPolicy,
  needAnchors: boolean,
): {
  statsById: Map<string, WorldSubjectActivityStats>;
  anchors: WorldAnchorRow[];
  hiddenAdultOnlySubjectIds: Set<string>;
} {
  const rawSlices =
    needAnchors || (!track.allowAdult && track.hasProjectPath)
      ? safeReadUndercurrentOverlay<WorldSlice[]>(() => listWorldSlices(projectId, {}) ?? [], [])
      : [];
  const adultSliceIds = track.allowAdult
    ? new Set<string>()
    : new Set(
        rawSlices.filter((s) => isAdultWorldSlice(s, track.adultEpisodeIds)).map((s) => s.id),
      );
  const hasRestrictedMainlinePatch =
    !track.allowAdult && track.hasProjectPath && adultSliceIds.size === 0
      ? safeReadUndercurrentOverlay<boolean>(() => {
          const patches = listWorldPatches(projectId) ?? [];
          return (
            filterWorldPatchesForTrack(
              patches,
              false,
              adultSliceIds,
              track.adultEpisodeIds,
              track.adultAssetCardIds,
            ).length < patches.length
          );
        }, false)
      : false;
  if (!track.allowAdult && (adultSliceIds.size > 0 || hasRestrictedMainlinePatch)) {
    const allDetailedSlices = listWorldSlices(projectId, { withPatches: true });
    const rawPatchSubjects = new Set<string>();
    for (const s of allDetailedSlices)
      for (const p of s.patches ?? []) rawPatchSubjects.add(p.subjectId);
    const detailedSlices = allDetailedSlices
      .filter((s) => !adultSliceIds.has(s.id))
      .map((s) => ({
        ...s,
        patches: filterWorldPatchesForTrack(
          s.patches ?? [],
          false,
          adultSliceIds,
          track.adultEpisodeIds,
          track.adultAssetCardIds,
        ),
      }));
    const rebuilt = rebuildOverviewStatsFromSlices(detailedSlices);
    const hiddenAdultOnlySubjectIds = new Set(
      [...rawPatchSubjects].filter((id) => !rebuilt.statsById.has(id)),
    );
    return { ...rebuilt, hiddenAdultOnlySubjectIds };
  }
  return {
    statsById: new Map(listWorldSubjectActivityStats(projectId).map((s) => [s.subjectId, s])),
    anchors: needAnchors ? buildOverviewAnchors(listWorldAnchorStats(projectId), rawSlices) : [],
    hiddenAdultOnlySubjectIds: new Set(),
  };
}

// ── 注册（registerAllIpc 恰一次；纯读通道无窗口面——world:changed 发射归 worldNotify 广播）──

export function registerWorldIpc(): void {
  const registrar = createDomainActionRegistrar({ frame: 'main' });

  registrar.action<[z.infer<typeof worldOverviewRequestSchema>], WorldOverview>({
    channel: 'world:overview',
    schema: worldOverviewRequestSchema,
    handler: async (_ctx, { projectId }): Promise<WorldOverview> => {
      const track = resolveWorldTrackPolicy(projectId);
      const { allowAdult, adultEpisodeIds, adultAssetCardIds } = track;
      const subjects = listWorldSubjects(projectId);
      const registeredById = new Map(subjects.map((s) => [s.id, s]));
      const {
        statsById,
        anchors: baseAnchors,
        hiddenAdultOnlySubjectIds,
      } = resolveWorldSubjectStatsAndAnchorsForTrack(projectId, track, true);
      const rawUndercurrentSummary = safeReadUndercurrentOverlay<{
        activePatches: WorldSimPatch[];
        latestTick: WorldSimTick | null;
      }>(
        () => ({
          activePatches: listWorldSimPatches(projectId, { status: 'active' }),
          latestTick: getLatestCommittedSimTick(projectId),
        }),
        { activePatches: [], latestTick: null },
      );
      const filteredActivePatches = filterUndercurrentPatchesForTrack(
        rawUndercurrentSummary.activePatches,
        allowAdult,
        adultEpisodeIds,
        adultAssetCardIds,
      );
      const undercurrentSubjects = new Set(filteredActivePatches.map((patch) => patch.subjectId));
      const isHiddenAdultSubject = (row: WorldSubjectRow): boolean => {
        if (allowAdult) return false;
        if (
          matchesAdultCardId(row.sourceCardId, adultAssetCardIds) ||
          matchesAdultCardId(row.id, adultAssetCardIds)
        )
          return true;
        if (hasAdultWorldMarker(row.name) || hasAdultWorldMarker(row.id)) return true;
        return (
          row.patchCount === 0 &&
          !undercurrentSubjects.has(row.id) &&
          hiddenAdultOnlySubjectIds.has(row.id)
        );
      };
      const baseSubjects: WorldSubjectRow[] = [
        ...subjects.map((s) => subjectRowFor(s.id, registeredById, statsById)),
        ...[...statsById.keys()]
          .filter((id) => !registeredById.has(id))
          .sort()
          .map((id) => subjectRowFor(id, registeredById, statsById)),
      ].filter((row) => !isHiddenAdultSubject(row));

      if (filteredActivePatches.length === 0 && rawUndercurrentSummary.latestTick === null) {
        return {
          subjects: baseSubjects,
          anchors: baseAnchors,
          patchTotal: baseAnchors.reduce((sum, a) => sum + a.patchCount, 0),
          latestT: baseAnchors.length > 0 ? baseAnchors[baseAnchors.length - 1].t : null,
        };
      }

      const undercurrentCountByT = new Map<number, number>();
      for (const patch of filteredActivePatches) {
        if (patch.storyTime !== undefined)
          undercurrentCountByT.set(
            patch.storyTime,
            (undercurrentCountByT.get(patch.storyTime) ?? 0) + 1,
          );
      }

      const enrichedSubjects: WorldSubjectRow[] = baseSubjects.map((row) =>
        undercurrentSubjects.has(row.id)
          ? {
              ...row,
              hasActiveUndercurrent: true,
              ...(row.patchCount === 0 ? { displayOrigin: 'undercurrent' as const } : {}),
            }
          : row,
      );
      const enrichedAnchors: WorldAnchorRow[] = baseAnchors.map((anchor) => {
        const ucCount = undercurrentCountByT.get(anchor.t);
        return ucCount !== undefined && ucCount > 0
          ? { ...anchor, undercurrentPatchCount: ucCount }
          : anchor;
      });

      return {
        subjects: enrichedSubjects,
        anchors: enrichedAnchors,
        patchTotal: enrichedAnchors.reduce((sum, a) => sum + a.patchCount, 0),
        latestT: enrichedAnchors.length > 0 ? enrichedAnchors[enrichedAnchors.length - 1].t : null,
        ...(rawUndercurrentSummary.latestTick
          ? {
              autonomyMode: rawUndercurrentSummary.latestTick.autonomyMode,
              latestSimTickId: rawUndercurrentSummary.latestTick.tickId,
            }
          : {}),
        activeUndercurrentCount: filteredActivePatches.length,
      };
    },
  });

  registrar.action<[z.infer<typeof worldSliceDetailRequestSchema>], WorldSliceDetail>({
    channel: 'world:slice-detail',
    schema: worldSliceDetailRequestSchema,
    handler: async (_ctx, { projectId, t }): Promise<WorldSliceDetail> => {
      const track = resolveWorldTrackPolicy(projectId);
      const { allowAdult, adultEpisodeIds, adultAssetCardIds } = track;
      const rawSlices = listWorldSlices(projectId, { withPatches: true, storyTime: t });
      const adultSliceIds = allowAdult
        ? new Set<string>()
        : new Set(rawSlices.filter((s) => isAdultWorldSlice(s, adultEpisodeIds)).map((s) => s.id));
      const slices = allowAdult
        ? rawSlices
        : rawSlices
            .filter((s) => !adultSliceIds.has(s.id))
            .map((s) => ({
              ...s,
              patches: filterWorldPatchesForTrack(
                s.patches ?? [],
                false,
                adultSliceIds,
                adultEpisodeIds,
                adultAssetCardIds,
              ),
            }));
      const subjects = listWorldSubjects(projectId);
      const { statsById } = resolveWorldSubjectStatsAndAnchorsForTrack(projectId, track, false);
      const registeredById = new Map(subjects.map((s) => [s.id, s]));
      const patchesBySubject = new Map<string, WorldPatch[]>();
      const allPatchesAtT: WorldPatch[] = [];
      for (const slice of slices) {
        for (const p of slice.patches ?? []) {
          allPatchesAtT.push(p);
          const list = patchesBySubject.get(p.subjectId);
          if (list) list.push(p);
          else patchesBySubject.set(p.subjectId, [p]);
        }
      }

      const rawUndercurrentAtT = safeReadUndercurrentOverlay<WorldSimPatch[]>(
        () => listWorldSimPatches(projectId, { status: 'active', storyTime: t }),
        [],
      );
      const trackUndercurrentAtT = filterUndercurrentPatchesForTrack(
        rawUndercurrentAtT,
        allowAdult,
        adultEpisodeIds,
        adultAssetCardIds,
      );
      const undercurrentAtT = filterUndercurrentNotSupersededByAmendments(
        trackUndercurrentAtT,
        allPatchesAtT,
      );

      if (undercurrentAtT.length === 0) {
        const groups = [...patchesBySubject.keys()].sort().map((subjectId) => ({
          subject: subjectRowFor(subjectId, registeredById, statsById),
          patches: patchesBySubject.get(subjectId)!,
        }));
        return { anchor: buildAnchorRowFromPatches(t, slices), groups };
      }

      const undercurrentBySubject = new Map<string, WorldSimPatch[]>();
      for (const simPatch of undercurrentAtT) {
        const list = undercurrentBySubject.get(simPatch.subjectId);
        if (list) list.push(simPatch);
        else undercurrentBySubject.set(simPatch.subjectId, [simPatch]);
      }
      const allSubjectIds = [
        ...new Set([...patchesBySubject.keys(), ...undercurrentBySubject.keys()]),
      ].sort();
      const groups = allSubjectIds.map((subjectId) => {
        const groupPatches = patchesBySubject.get(subjectId) ?? [];
        const groupUndercurrent = undercurrentBySubject.get(subjectId) ?? [];
        const baseSubject = subjectRowFor(subjectId, registeredById, statsById);
        const subject: WorldSubjectRow =
          groupUndercurrent.length > 0
            ? {
                ...baseSubject,
                hasActiveUndercurrent: true,
                ...(groupPatches.length === 0 ? { displayOrigin: 'undercurrent' as const } : {}),
              }
            : baseSubject;
        if (groupUndercurrent.length === 0) return { subject, patches: groupPatches };
        const effective = mergeEffectiveWorldOverlays({
          projectId,
          asOfStoryTime: t,
          worldPatches: groupPatches,
          undercurrentPatches: groupUndercurrent,
        });
        const effectiveEntries = pruneEffectiveEntriesForTrack(effective.entries, allowAdult);
        return {
          subject,
          patches: groupPatches,
          undercurrentPatches: groupUndercurrent,
          ...(effectiveEntries.length > 0 ? { effectiveEntries } : {}),
        };
      });

      const baseAnchor = buildAnchorRowFromPatches(t, slices);
      return { anchor: { ...baseAnchor, undercurrentPatchCount: undercurrentAtT.length }, groups };
    },
  });

  registrar.action<[z.infer<typeof worldSubjectDetailRequestSchema>], WorldSubjectDetail>({
    channel: 'world:subject-detail',
    schema: worldSubjectDetailRequestSchema,
    handler: async (_ctx, { projectId, subjectId }): Promise<WorldSubjectDetail> => {
      const { allowAdult, adultEpisodeIds, adultAssetCardIds } = resolveWorldTrackPolicy(projectId);
      const rawSlices = allowAdult
        ? []
        : safeReadUndercurrentOverlay<WorldSlice[]>(() => listWorldSlices(projectId, {}) ?? [], []);
      const adultSliceIds = allowAdult
        ? new Set<string>()
        : new Set(rawSlices.filter((s) => isAdultWorldSlice(s, adultEpisodeIds)).map((s) => s.id));
      const patches = filterWorldPatchesForTrack(
        listWorldPatches(projectId, subjectId),
        allowAdult,
        adultSliceIds,
        adultEpisodeIds,
        adultAssetCardIds,
      );
      const rawUndercurrentPatches = safeReadUndercurrentOverlay<WorldSimPatch[]>(
        () => listWorldSimPatches(projectId, { status: 'active', subjectId }),
        [],
      );
      const trackUndercurrent = filterUndercurrentPatchesForTrack(
        rawUndercurrentPatches,
        allowAdult,
        adultEpisodeIds,
        adultAssetCardIds,
      );
      const undercurrentPatches = filterUndercurrentNotSupersededByAmendments(
        trackUndercurrent,
        patches,
      );
      if (undercurrentPatches.length === 0) return { patches };
      const effective = mergeEffectiveWorldOverlays({
        projectId,
        worldPatches: patches,
        undercurrentPatches,
      });
      const effectiveEntries = pruneEffectiveEntriesForTrack(effective.entries, allowAdult);
      return {
        patches,
        undercurrentPatches,
        ...(effectiveEntries.length > 0 ? { effectiveEntries } : {}),
      };
    },
  });

  registerWorldCustomTablesIpc();
}

// ── M6 自定义系统表 IPC 通道（Zod 边界校验）──

export const CUSTOM_TABLE_IPC_CHANNELS = [
  'world:custom-tables-list',
  'world:custom-table-detail',
  'world:custom-table-upsert',
  'world:custom-table-mutate',
  'world:custom-table-delete',
] as const;

export const worldCustomTablesListRequestSchema = z.object({ projectId: z.string().min(1) });
export type WorldCustomTablesListRequest = z.infer<typeof worldCustomTablesListRequestSchema>;
export interface WorldCustomTablesListResponse {
  tables: CustomWorldTableSummary[];
  radar: CustomWorldTablesRadarSummary;
}

export const worldCustomTableDetailRequestSchema = z.object({
  projectId: z.string().min(1),
  tableId: z.string().min(1),
  atStoryTime: z.number().int().optional(),
});
export type WorldCustomTableDetailRequest = z.infer<typeof worldCustomTableDetailRequestSchema>;
export type WorldCustomTableDetailResponse =
  (CustomWorldTableDetail & { asOf?: CustomWorldTableAsOfSnapshot }) | null;

export const worldCustomTableUpsertRequestSchema = z.object({
  projectId: z.string().min(1),
  schema: customWorldTableDefSchema,
  rows: z.array(customTableRowSchema).optional(),
});
export type WorldCustomTableUpsertRequest = z.infer<typeof worldCustomTableUpsertRequestSchema>;
export type WorldCustomTableUpsertResponse = CustomWorldTableDetail;

export const customTableInlineTriggerSchema = z.enum([
  'first_awakening_or_unlock',
  'major_breakthrough_or_upgrade',
  'structural_arc_boundary',
  'routine_delta',
]);

export const worldCustomTableMutateRequestSchema = z.object({
  projectId: z.string().min(1),
  tableId: z.string().min(1),
  op: z.union([customTableOpSchema, z.array(customTableOpSchema).min(1)]),
  storyTime: z.number().int().optional(),
  chapterId: z.string().min(1).optional(),
  episodeId: z.string().min(1).optional(),
  dryRun: z.boolean().optional(),
  allowDebt: z.boolean().optional(),
  allowHistoricalEdit: z.boolean().optional(),
  strict: z.boolean().optional(),
  source: z.string().min(1).optional(),
  trigger: customTableInlineTriggerSchema.optional(),
});
export type WorldCustomTableMutateRequest = z.infer<typeof worldCustomTableMutateRequestSchema>;
export type WorldCustomTableMutateResponse = MutateCustomWorldTableResult;

export const worldCustomTableDeleteRequestSchema = z.object({
  projectId: z.string().min(1),
  tableId: z.string().min(1),
});
export type WorldCustomTableDeleteRequest = z.infer<typeof worldCustomTableDeleteRequestSchema>;
export interface WorldCustomTableDeleteResponse {
  deleted: boolean;
  projectId: string;
  tableId: string;
}

function emitCustomTableChanged(
  projectId: string,
  ownerSubjectId: string | undefined,
  storyTime: number | undefined,
): void {
  const subjectOpt = ownerSubjectId ? { subjectIds: [ownerSubjectId] } : {};
  sendWorldChanged(
    storyTime !== undefined && Number.isInteger(storyTime) && storyTime >= 0
      ? { projectId, kind: 'slice-written', sliceT: storyTime, ...subjectOpt }
      : { projectId, kind: 'backfill', ...subjectOpt },
  );
}
const asPlainObj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const isAdultTableDef = (
  def: CustomWorldTableDetail['def'],
  adultCardIds: ReadonlySet<string>,
): boolean =>
  matchesAdultCardId(def.ownerSubjectId, adultCardIds) ||
  isRestrictedJsonRecord(def as unknown as Record<string, unknown>, WORLD_IPC_ADULT_PRUNE) ||
  hasAdultWorldMarker(def.name) ||
  hasAdultWorldMarker(def.tableId) ||
  containsAdultPayload(def.columns, adultCardIds) ||
  Boolean(
    def.description &&
      hasAdultWorldMarker(def.description) &&
      !stripRestrictedTextBlocks(def.description, WORLD_IPC_ADULT_PRUNE),
  );
function containsAdultPayload(val: unknown, adultCardIds: ReadonlySet<string>, depth = 0): boolean {
  if (depth > 8 || val === null || val === undefined) return false;
  if (typeof val === 'string') return hasAdultWorldMarker(val);
  if (Array.isArray(val))
    return val.some((item) => containsAdultPayload(item, adultCardIds, depth + 1));
  const rec = asPlainObj(val);
  if (!rec) return false;
  if (isRestrictedJsonRecord(rec, WORLD_IPC_ADULT_PRUNE)) return true;
  if (
    matchesAdultCardId(
      typeof rec.ownerSubjectId === 'string' ? rec.ownerSubjectId : undefined,
      adultCardIds,
    )
  )
    return true;
  if (
    Array.isArray(rec.tags) &&
    hasExplicitR18Tag(rec.tags.filter((t): t is string => typeof t === 'string'))
  )
    return true;
  return Object.values(rec).some((v) => containsAdultPayload(v, adultCardIds, depth + 1));
}
function sanitizeTableRowsForAllAges<T extends { rowKey: string; values: Record<string, unknown> }>(
  rows: readonly T[],
): T[] {
  return rows.flatMap((r) => {
    if (hasAdultWorldMarker(r.rowKey) || isRestrictedJsonRecord(r.values, WORLD_IPC_ADULT_PRUNE))
      return [];
    const pruned = pruneRestrictedJsonValue(r.values, WORLD_IPC_ADULT_PRUNE);
    for (const [k, raw] of Object.entries(r.values)) {
      if (typeof raw === 'string' && raw.trim() && hasAdultWorldMarker(raw)) {
        const clean = typeof pruned[k] === 'string' ? pruned[k].trim() : '';
        if (
          !clean &&
          (Object.keys(r.values).length <= 2 || k === 'title' || k === 'name' || k === 'label')
        )
          return [];
      }
    }
    return [{ ...r, values: pruned }];
  });
}
function sanitizeMutateResultForAllAges(
  res: MutateCustomWorldTableResult,
): MutateCustomWorldTableResult {
  const def = pruneRestrictedJsonValue(res.def, WORLD_IPC_ADULT_PRUNE);
  const rows = sanitizeTableRowsForAllAges(res.rows);
  const previousRows = sanitizeTableRowsForAllAges(res.previousRows);
  const keptKeys = new Set([...rows.map((r) => r.rowKey), ...previousRows.map((r) => r.rowKey)]);
  const rawKeys = new Set([
    ...res.rows.map((r) => r.rowKey),
    ...res.previousRows.map((r) => r.rowKey),
  ]);
  const changes = res.changes.flatMap((ch) =>
    hasAdultWorldMarker(ch.rowKey) || (rawKeys.has(ch.rowKey) && !keptKeys.has(ch.rowKey))
      ? []
      : [pruneRestrictedJsonValue(ch, WORLD_IPC_ADULT_PRUNE)],
  );
  return {
    ...res,
    def,
    rows,
    previousRows,
    changes,
    preview: { ...res.preview, def, rows, previousRows, changes },
    ...(res.deltaRecord
      ? {
          deltaRecord: pruneRestrictedJsonValue(
            { ...res.deltaRecord, beforeRows: previousRows, afterRows: rows, changes },
            WORLD_IPC_ADULT_PRUNE,
          ),
        }
      : {}),
    ...(res.storedDelta
      ? {
          storedDelta: pruneRestrictedJsonValue(
            {
              ...res.storedDelta,
              deltaRecord: {
                ...res.storedDelta.deltaRecord,
                beforeRows: previousRows,
                afterRows: rows,
                changes,
              },
            },
            WORLD_IPC_ADULT_PRUNE,
          ),
        }
      : {}),
    ...(res.rejectedOps
      ? { rejectedOps: pruneRestrictedJsonValue(res.rejectedOps, WORLD_IPC_ADULT_PRUNE) }
      : {}),
    renderedFull: stripRestrictedTextBlocks(res.renderedFull, WORLD_IPC_ADULT_PRUNE),
    renderedCompact: stripRestrictedTextBlocks(res.renderedCompact, WORLD_IPC_ADULT_PRUNE),
  };
}
function assertCustomTableTrackWritable(
  projectId: string,
  tableId: string,
  opts?: {
    rawSchema?: unknown;
    parsedSchema?: CustomWorldTableDetail['def'];
    rows?: unknown;
    rawOp?: unknown;
    chapterId?: string;
    episodeId?: string;
  },
): WorldTrackPolicy {
  const policy = resolveWorldTrackPolicy(projectId);
  if (policy.allowAdult) return policy;
  const deny = (): never => {
    throw new Error(`dual-track-adult-table-denied:${tableId}`);
  };
  if (
    (opts?.chapterId && policy.adultEpisodeIds.has(opts.chapterId)) ||
    (opts?.episodeId && policy.adultEpisodeIds.has(opts.episodeId)) ||
    hasAdultWorldMarker(tableId)
  )
    deny();
  const existing = getCustomWorldTable(projectId, tableId, { allowAdult: true, deltaLimit: 1 });
  if (existing && isAdultTableDef(existing.def, policy.adultAssetCardIds)) deny();
  if (opts?.parsedSchema && isAdultTableDef(opts.parsedSchema, policy.adultAssetCardIds)) deny();
  if (
    containsAdultPayload(opts?.rawSchema, policy.adultAssetCardIds) ||
    containsAdultPayload(opts?.rows, policy.adultAssetCardIds) ||
    containsAdultPayload(opts?.rawOp, policy.adultAssetCardIds)
  )
    deny();
  return policy;
}

/** 注册 M6 自定义系统表 IPC 通道（独立导出供 Step 1B 或按需单独注册）。 */
export function registerWorldCustomTablesIpc(): void {
  const registrar = createDomainActionRegistrar({ frame: 'main' });

  registrar.action<[WorldCustomTablesListRequest], WorldCustomTablesListResponse>({
    channel: 'world:custom-tables-list',
    schema: worldCustomTablesListRequestSchema,
    handler: (_ctx, { projectId }): WorldCustomTablesListResponse => {
      const { allowAdult, adultAssetCardIds } = resolveWorldTrackPolicy(projectId);
      const trackOpts = { allowAdult, adultSubjectIds: adultAssetCardIds };
      return {
        tables: listCustomWorldTables(projectId, trackOpts),
        radar: summarizeCustomWorldTablesForRadar(projectId, trackOpts),
      };
    },
  });
  registrar.action<[WorldCustomTableDetailRequest], WorldCustomTableDetailResponse>({
    channel: 'world:custom-table-detail',
    schema: worldCustomTableDetailRequestSchema,
    handler: (_ctx, { projectId, tableId, atStoryTime }): WorldCustomTableDetailResponse => {
      const { allowAdult, adultAssetCardIds: adultSubjectIds } = resolveWorldTrackPolicy(projectId);
      const trackOpts = { allowAdult, adultSubjectIds };
      if (atStoryTime === undefined) return getCustomWorldTable(projectId, tableId, trackOpts);
      const snap = projectCustomWorldTableAtStoryTime(projectId, tableId, atStoryTime, trackOpts);
      const detail = getCustomWorldTable(projectId, tableId, {
        maxStoryTime: atStoryTime,
        ...trackOpts,
      });
      return snap && detail ? { ...detail, def: snap.def, rows: snap.rows, asOf: snap } : null;
    },
  });
  registrar.action<[unknown], WorldCustomTableUpsertResponse>({
    channel: 'world:custom-table-upsert',
    sandboxWrite: 'write',
    handler: (_ctx, input): WorldCustomTableUpsertResponse => {
      const rawObj = asPlainObj(input);
      const rawSchema = asPlainObj(rawObj?.schema);
      const shorthand = rawObj?.columnsShorthand ?? rawSchema?.columnsShorthand;
      let normalizedInput = input;
      const hasShorthand = typeof shorthand === 'string' || Boolean(asPlainObj(shorthand));
      if (hasShorthand && rawObj && rawSchema && !Array.isArray(rawSchema.columns)) {
        const res = parseTableColumnsShorthand(shorthand as string | Record<string, string>);
        if (!res.ok) throw new Error(`columnsShorthand 解析失败：${res.errors.join('；')}`);
        normalizedInput = { ...rawObj, schema: { ...rawSchema, columns: res.columns } };
      }
      const { projectId, schema, rows } =
        worldCustomTableUpsertRequestSchema.parse(normalizedInput);
      const rawCheck = {
        ...rawSchema,
        columns: schema.columns,
        ...(shorthand !== undefined ? { columnsShorthand: shorthand } : {}),
      };
      const policy = assertCustomTableTrackWritable(projectId, schema.tableId, {
        rawSchema: rawCheck,
        parsedSchema: schema,
        rows,
      });
      const detail = upsertCustomWorldTable(projectId, schema, rows);
      emitCustomTableChanged(projectId, detail.def.ownerSubjectId, undefined);
      if (policy.allowAdult) return detail;
      return (
        getCustomWorldTable(projectId, detail.tableId, {
          allowAdult: false,
          adultSubjectIds: policy.adultAssetCardIds,
        }) ?? detail
      );
    },
  });
  registrar.action<[unknown], WorldCustomTableMutateResponse>({
    channel: 'world:custom-table-mutate',
    sandboxWrite: 'write',
    handler: (_ctx, input): WorldCustomTableMutateResponse => {
      const parsed = worldCustomTableMutateRequestSchema.parse(input);
      const policy = assertCustomTableTrackWritable(parsed.projectId, parsed.tableId, {
        rawOp: asPlainObj(input)?.op,
        chapterId: parsed.chapterId,
        episodeId: parsed.episodeId,
      });
      const result = mutateCustomWorldTable({ ...parsed, source: parsed.source ?? 'ipc' });
      if (result.committed)
        emitCustomTableChanged(parsed.projectId, result.def.ownerSubjectId, parsed.storyTime);
      return policy.allowAdult ? result : sanitizeMutateResultForAllAges(result);
    },
  });
  registrar.action<[WorldCustomTableDeleteRequest], WorldCustomTableDeleteResponse>({
    channel: 'world:custom-table-delete',
    schema: worldCustomTableDeleteRequestSchema,
    sandboxWrite: 'write',
    handler: (_ctx, { projectId, tableId }): WorldCustomTableDeleteResponse => {
      assertCustomTableTrackWritable(projectId, tableId);
      const deleted = deleteCustomWorldTable(projectId, tableId);
      if (deleted) emitCustomTableChanged(projectId, undefined, undefined);
      return { deleted, projectId, tableId };
    },
  });
}
