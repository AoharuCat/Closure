import { z } from 'zod';
import { craftCardCategorySchema } from './closure-craft-card';
import { deconCanonDomainSchema, deconReportKindSchema } from './closure-decon';
import type { EpisodeOutline } from './creativeFields/outlineV2SchemaAndHelpers';
import type { GrowthCurve, PacingCurve } from './creativeFields/curvesAndInfoRelease';
import type { SceneGraph } from './creativeFields/sceneGraph';
import type { NativeReadContext } from './read-context';
import {
  isSceneUnscheduled,
  resolveSceneChapterIndices,
  resolveSceneEpisodeIds,
} from './narrativeAccessors';

/** Task 4：长篇世界状态默认最大读取 patch 窗口（替代旧硬编码 512）。 */
export const DEFAULT_WORLD_READ_MAX_PATCHES = 8192;

// ── L3 + P1-5 缺失只读工具入参契约（统一 shared-contracts 单源）──

export const emotionCurveReadInputSchema = z.object({
  sceneId: z
    .string()
    .min(1)
    .optional()
    .describe('可选场景 ID；传入时仅返回匹配该 refId 的情绪目标点。'),
});
export type EmotionCurveReadInput = z.infer<typeof emotionCurveReadInputSchema>;

export const growthCurveReadInputSchema = z.object({
  characterId: z.string().min(1).optional().describe('可选角色卡 ID；传入时仅返回该角色的成长弧。'),
});
export type GrowthCurveReadInput = z.infer<typeof growthCurveReadInputSchema>;

export const pacingCurveReadInputSchema = z.object({
  refId: z
    .string()
    .min(1)
    .optional()
    .describe('可选节奏点引用 ID（集/场/章/幕 ID）；传入时仅返回匹配点位。'),
});
export type PacingCurveReadInput = z.infer<typeof pacingCurveReadInputSchema>;

export const craftTermsReadInputSchema = z.object({
  query: z.string().optional().describe('可选关键词，按术语名称、说明或 ID 模糊检索。'),
  category: craftCardCategorySchema.optional().describe('可选技法大类过滤。'),
  limit: z.number().int().min(1).max(100).default(30).describe('最大返回条数（1-100，默认 30）。'),
});
export type CraftTermsReadInput = z.infer<typeof craftTermsReadInputSchema>;

export const deconReportAliasSchema = z.enum([
  'reading',
  'chapters',
  'scenes',
  'style',
  'book_reading',
  'chapter_review',
  'scene_annotation',
  'style_report',
]);
export type DeconReportKindOrAlias = z.infer<typeof deconReportAliasSchema>;

export const deconCanonReadInputSchema = z.object({
  projectId: z
    .string()
    .min(1)
    .optional()
    .describe('可选作品注册 projectId，仅查询关联该作品的材料拆解产物。'),
  sourceId: z
    .string()
    .min(1)
    .optional()
    .describe('可选来源材料 ID / material_ref / jobId 精确匹配。'),
  jobId: z.string().min(1).optional().describe('可选拆解任务 ID（decon-...）。'),
  domain: deconCanonDomainSchema.optional().describe('可选世界/规则/人物等拆解设定域过滤。'),
  reportKinds: z
    .array(deconReportAliasSchema)
    .optional()
    .describe('可选报告摘要类型：reading/chapters/scenes/style（或标准 kind）。'),
  query: z.string().optional().describe('可选关键词检索，匹配设定条目名称/内容或报告摘要。'),
  includeContent: z
    .boolean()
    .default(false)
    .describe('是否附带报告正文切片（默认仅返回精简摘要）。'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(30)
    .describe('每类最大返回条数（1-100，默认 30）。'),
});
export type DeconCanonReadInput = z.infer<typeof deconCanonReadInputSchema>;

export function normalizeDeconReportKinds(
  kinds?: readonly DeconReportKindOrAlias[],
): Array<z.infer<typeof deconReportKindSchema>> | undefined {
  if (!kinds || kinds.length === 0) return undefined;
  const aliasMap: Record<DeconReportKindOrAlias, z.infer<typeof deconReportKindSchema>> = {
    reading: 'book_reading',
    book_reading: 'book_reading',
    chapters: 'chapter_review',
    chapter_review: 'chapter_review',
    scenes: 'scene_annotation',
    scene_annotation: 'scene_annotation',
    style: 'style_report',
    style_report: 'style_report',
  };
  return Array.from(new Set(kinds.map((k) => aliasMap[k])));
}

// ── GrowthCurve / PacingCurve 按 readContext.h + pov 安全裁剪 ──

function resolveUnlockedEpisodeContext(
  readContext: NativeReadContext,
  episodes?: readonly EpisodeOutline[],
): { eligibleEpisodeIds: Set<string>; eligibleChapterIndices: Set<number> } {
  const ordered = readContext.presentationOrder.orderedEpisodeIds;
  const eligibleEpisodeIds = new Set<string>();
  const eligibleChapterIndices = new Set<number>();

  if (readContext.h.kind === 'whole-book-author-plan') {
    for (const id of ordered) eligibleEpisodeIds.add(id);
    if (episodes) {
      for (const ep of episodes) {
        eligibleEpisodeIds.add(ep.id);
        eligibleChapterIndices.add(ep.index);
      }
    }
    return { eligibleEpisodeIds, eligibleChapterIndices };
  }

  if (readContext.h.kind !== 'chapter-bounded') {
    return { eligibleEpisodeIds, eligibleChapterIndices };
  }

  const targetOrdinal = readContext.h.targetOrdinal;
  const indexById = new Map<string, number>();
  if (episodes) {
    for (const ep of episodes) indexById.set(ep.id, ep.index);
  }

  if (ordered.length > 0) {
    ordered.forEach((epId, ordinal) => {
      if (ordinal <= targetOrdinal) {
        eligibleEpisodeIds.add(epId);
        const epIdx = indexById.get(epId);
        eligibleChapterIndices.add(epIdx ?? ordinal);
      }
    });
  } else if (episodes && episodes.length > 0) {
    const sorted = [...episodes].sort((a, b) => a.index - b.index);
    sorted.forEach((ep, ordinal) => {
      if (ordinal <= targetOrdinal || ep.index <= targetOrdinal) {
        eligibleEpisodeIds.add(ep.id);
        eligibleChapterIndices.add(ep.index);
      }
    });
  } else if (targetOrdinal >= 0) {
    for (let i = 0; i <= targetOrdinal; i++) eligibleChapterIndices.add(i);
  }

  return { eligibleEpisodeIds, eligibleChapterIndices };
}

export interface CurveProjectionResult<T> {
  ok: boolean;
  reason?: string;
  clipped: boolean;
  horizonKind: string;
  povKind: string;
  data?: T;
}

/**
 * 按 `readContext.h` 与 `readContext.pov` 裁剪角色成长弧，防止非 author / 章界视野提前看到未解锁分集目标或结局状态。
 */
export function projectGrowthCurvesForReadContext(
  curves: readonly GrowthCurve[],
  options?: {
    readContext?: NativeReadContext;
    episodes?: readonly EpisodeOutline[];
    characterId?: string;
  },
): CurveProjectionResult<GrowthCurve[]> {
  const filtered = options?.characterId
    ? curves.filter((c) => c.character_id === options.characterId)
    : [...curves];

  const rc = options?.readContext;
  if (!rc) {
    return {
      ok: false,
      reason: 'read-context-unavailable',
      clipped: true,
      horizonKind: 'unavailable',
      povKind: 'unavailable',
    };
  }
  if (rc.h.kind === 'unavailable' || rc.pov.kind === 'unavailable') {
    return {
      ok: false,
      reason: 'read-context-unavailable',
      clipped: true,
      horizonKind: rc.h.kind,
      povKind: rc.pov.kind,
    };
  }
  if (rc.h.kind === 'whole-book-author-plan' && rc.pov.kind === 'author') {
    return {
      ok: true,
      clipped: false,
      horizonKind: rc.h.kind,
      povKind: rc.pov.kind,
      data: filtered,
    };
  }

  const isBounded = rc.h.kind === 'chapter-bounded';
  const hideAuthorSpoilers = rc.pov.kind !== 'author';
  const { eligibleEpisodeIds } = resolveUnlockedEpisodeContext(rc, options?.episodes);

  const projected: GrowthCurve[] = [];
  for (const curve of filtered) {
    let nextLinked = [...curve.linked_episode_ids];
    let nextTurningPoints = [...curve.turning_points];

    if (isBounded) {
      if (curve.linked_episode_ids.length > 0) {
        nextLinked = curve.linked_episode_ids.filter((id) => eligibleEpisodeIds.has(id));
      }
      nextTurningPoints = [];
      for (const tp of curve.turning_points) {
        if (tp.linked_episode_ids.length > 0) {
          const allowedTpIds = tp.linked_episode_ids.filter((id) => eligibleEpisodeIds.has(id));
          if (allowedTpIds.length === 0) continue;
          nextTurningPoints.push({ ...tp, linked_episode_ids: allowedTpIds });
        } else if (!hideAuthorSpoilers) {
          nextTurningPoints.push(tp);
        }
      }

      if (
        (curve.linked_episode_ids.length > 0 &&
          nextLinked.length === 0 &&
          nextTurningPoints.length === 0) ||
        (hideAuthorSpoilers &&
          curve.linked_episode_ids.length === 0 &&
          nextTurningPoints.length === 0 &&
          !(
            rc.pov.kind === 'character' &&
            (rc.pov.subjectId === curve.character_id || rc.pov.cardId === curve.character_id)
          ))
      ) {
        // 整条成长弧全部绑定在未来尚未解锁的分集中（或受限非作者视野下无任何已解锁分集关联）→ 裁剪掉。
        continue;
      }
    }

    const { end_state: _omitEndState, ...withoutEndState } = curve;
    const baseCurve: GrowthCurve = hideAuthorSpoilers
      ? {
          ...withoutEndState,
          linked_episode_ids: nextLinked,
          turning_points: nextTurningPoints,
          regressions: [],
        }
      : {
          ...curve,
          linked_episode_ids: nextLinked,
          turning_points: nextTurningPoints,
        };
    projected.push(baseCurve);
  }

  return {
    ok: true,
    clipped: isBounded || hideAuthorSpoilers,
    horizonKind: rc.h.kind,
    povKind: rc.pov.kind,
    data: projected,
  };
}

/**
 * 按 `readContext.h` 与 `readContext.pov` 裁剪节奏曲线点位，防止非 author / 章界视野读取未来章/集/场点位与全书目标形态。
 */
export function projectPacingCurveForReadContext(
  curve: PacingCurve,
  options?: {
    readContext?: NativeReadContext;
    episodes?: readonly EpisodeOutline[];
    sceneGraph?: SceneGraph;
    refId?: string;
  },
): CurveProjectionResult<PacingCurve> {
  const basePoints = options?.refId
    ? curve.points.filter((p) => p.refId === options.refId)
    : [...curve.points];

  const rc = options?.readContext;
  if (!rc) {
    return {
      ok: false,
      reason: 'read-context-unavailable',
      clipped: true,
      horizonKind: 'unavailable',
      povKind: 'unavailable',
    };
  }
  if (rc.h.kind === 'unavailable' || rc.pov.kind === 'unavailable') {
    return {
      ok: false,
      reason: 'read-context-unavailable',
      clipped: true,
      horizonKind: rc.h.kind,
      povKind: rc.pov.kind,
    };
  }
  if (rc.h.kind === 'whole-book-author-plan' && rc.pov.kind === 'author') {
    return {
      ok: true,
      clipped: false,
      horizonKind: rc.h.kind,
      povKind: rc.pov.kind,
      data: { ...curve, points: basePoints },
    };
  }

  const isBounded = rc.h.kind === 'chapter-bounded';
  const hideAuthorSpoilers = rc.pov.kind !== 'author';
  let filteredPoints = basePoints;

  if (isBounded) {
    const { eligibleEpisodeIds, eligibleChapterIndices } = resolveUnlockedEpisodeContext(
      rc,
      options?.episodes,
    );
    const eligibleSceneIds = new Set<string>();
    const blockedActRefs = new Set<string>();
    const candidateActRefs = new Set<string>();

    if (options?.sceneGraph) {
      for (const node of options.sceneGraph.nodes) {
        const anchors = resolveSceneEpisodeIds(node, options.episodes);
        const chapterIdx = resolveSceneChapterIndices(node, options.episodes)[0];
        const sceneUnlocked =
          anchors.length > 0
            ? anchors.every((epId) => eligibleEpisodeIds.has(epId))
            : !isSceneUnscheduled(node) &&
              chapterIdx !== undefined &&
              eligibleChapterIndices.has(chapterIdx);

        if (sceneUnlocked) eligibleSceneIds.add(node.id);
        if (node.actRef) {
          if (sceneUnlocked) candidateActRefs.add(node.actRef);
          else blockedActRefs.add(node.actRef);
        }
      }
    }

    const eligibleActRefs = new Set<string>(
      [...candidateActRefs].filter((act) => !blockedActRefs.has(act)),
    );

    filteredPoints = basePoints.filter((pt) => {
      if (curve.unit === 'episode') return eligibleEpisodeIds.has(pt.refId);
      if (curve.unit === 'scene') return eligibleSceneIds.has(pt.refId);
      if (curve.unit === 'chapter') {
        if (eligibleEpisodeIds.has(pt.refId)) return true;
        const mEp = /^(?:ep|episode)[-_]?(\d+)$/i.exec(pt.refId.trim());
        if (mEp) {
          const epOrd = Number.parseInt(mEp[1]!, 10);
          if (
            eligibleChapterIndices.has(epOrd) ||
            (epOrd >= 1 && eligibleChapterIndices.has(epOrd - 1))
          )
            return true;
          return false;
        }
        const m = /^(?:ch|chapter|章)?[-_]?(\d+)$/i.exec(pt.refId.trim());
        if (m) {
          const num = Number.parseInt(m[1]!, 10);
          const zeroBased = num >= 1 ? num - 1 : num;
          if (eligibleChapterIndices.has(zeroBased)) return true;
        }
        return false;
      }
      if (curve.unit === 'act') return eligibleActRefs.has(pt.refId);
      return false;
    });
  }

  const { target_shape: _omitTargetShape, ...withoutTargetShape } = curve;
  const safeCurve: PacingCurve = hideAuthorSpoilers
    ? {
        ...withoutTargetShape,
        points: filteredPoints,
        risks: [],
      }
    : {
        ...curve,
        points: filteredPoints,
      };

  return {
    ok: true,
    clipped: isBounded || hideAuthorSpoilers,
    horizonKind: rc.h.kind,
    povKind: rc.pov.kind,
    data: safeCurve,
  };
}
