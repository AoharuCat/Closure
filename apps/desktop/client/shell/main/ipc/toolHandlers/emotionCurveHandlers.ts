/**
 * EmotionCurve / GrowthCurve / PacingCurve tool handlers.
 * Uses `@closure/shared-contracts` `curveResolver` for mixed-granularity resolution while
 * preserving `EffectiveRatingTrack` Fail-Closed R18 filtering and `readContext` (H/POV) clipping.
 */
import type { ToolHandler } from './types';
import { checkCreativeFieldWriteAllowedForTrack } from './creativeFieldDualTrackGuard';
import { commitPreparedFieldEdit } from './nativeCreativeFieldApply';
import { currentNativeToolOccurrence } from '../../runtime/piDurable/nativeOperationTool';
import {
  applyEmotionCurveActions,
  emotionCurveActionSchema,
  emotionCurveSchema,
  episodeOutlinesSchema,
  growthCurveReadInputSchema,
  isAdultOnlyAssetCard,
  pacingCurveReadInputSchema,
  pacingCurveSchema,
  parseCurveChapterRefId,
  projectGrowthCurvesForReadContext,
  projectPacingCurveForReadContext,
  readGrowthCurves,
  readGrowthCurveSkipCount,
  resolveEmotionCurveMixed,
  resolvePacingCurveMixed,
  resolveSceneChapterIndices,
  resolveSceneEpisodeIds,
  sceneGraphSchema,
  type EmotionCurve,
  type EmotionCurveAction,
} from '@closure/shared-contracts';
import { collectAdultProjectEpisodeIds } from '../../db/worldStateRepository';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import { effectApplied } from './effectEvidence';
import {
  EMOTION_ADULT_PRUNE_OPTS,
  normalizeLegacyAuthorPulseFields,
  readCurveEpisodesAndPhases,
  resolveActPhaseId,
  sanitizeEmotionCurvePointForWrite,
  sanitizeEmotionCurvePointsForRead,
  sanitizePacingCurveForRead,
} from './emotionCurveSanitizer';
import {
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterCreativeMutations,
  readNativeChapterProjectDocumentWithSha,
} from '../../runtime/nativeChapterSourceReceipt';

const ADULT_PRUNE_OPTS = EMOTION_ADULT_PRUNE_OPTS;

function collectAdultAndBoundedSceneContext(
  doc: Record<string, unknown>,
  projectDir: string,
  allowAdult: boolean,
  allowedEpisodeIds: ReadonlySet<string> | null,
) {
  const { episodes, episodeById, phases } = readCurveEpisodesAndPhases(doc);
  const adultEpisodeIds = allowAdult
    ? new Set<string>()
    : collectAdultProjectEpisodeIds(projectDir);
  const adultChapterIndices = new Set<number>();
  for (const epId of adultEpisodeIds) {
    const ep = episodeById.get(epId);
    if (ep) adultChapterIndices.add(ep.index);
  }
  const allowedChapterIndices = new Set<number>();
  if (allowedEpisodeIds !== null) {
    for (const epId of allowedEpisodeIds) {
      const ep = episodeById.get(epId);
      if (ep) allowedChapterIndices.add(ep.index);
    }
  }
  const adultSceneIds = new Set<string>();
  const allowedSceneIds = new Set<string>();
  const adultCardIds = new Set<string>();
  const rawSg = doc.scene_graph as { nodes?: unknown[] } | undefined;
  for (const rawNode of Array.isArray(rawSg?.nodes) ? rawSg.nodes : []) {
    if (!rawNode || typeof rawNode !== 'object' || Array.isArray(rawNode)) continue;
    const node = rawNode as Record<string, unknown>;
    const id = typeof node.id === 'string' ? node.id.trim() : '';
    if (!id) continue;
    const anchors = resolveSceneEpisodeIds(node, episodes);
    const chIndices = resolveSceneChapterIndices(node, episodes);
    if (
      !allowAdult &&
      (anchors.some((ep) => adultEpisodeIds.has(ep)) ||
        chIndices.some((idx) => adultChapterIndices.has(idx)) ||
        isRestrictedJsonRecord(node, ADULT_PRUNE_OPTS))
    ) {
      adultSceneIds.add(id);
    }
    if (
      allowedEpisodeIds !== null &&
      ((anchors.length > 0 && anchors.every((ep) => allowedEpisodeIds.has(ep))) ||
        (anchors.length === 0 &&
          chIndices.length > 0 &&
          chIndices.every((idx) => allowedChapterIndices.has(idx))))
    ) {
      allowedSceneIds.add(id);
    }
  }
  if (!allowAdult && Array.isArray(doc.asset_cards)) {
    const cardSchema = (() => {
      try {
        return readCardSchemaOptionalSync(projectDir);
      } catch {
        return null;
      }
    })();
    for (const rawCard of doc.asset_cards) {
      if (!rawCard || typeof rawCard !== 'object' || Array.isArray(rawCard)) continue;
      const rec = rawCard as Record<string, unknown>;
      const cid = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (
        cid &&
        (isAdultOnlyAssetCard(rec, cardSchema) || isRestrictedJsonRecord(rec, ADULT_PRUNE_OPTS))
      ) {
        adultCardIds.add(cid);
      }
    }
  }
  return {
    adultEpisodeIds,
    adultChapterIndices,
    adultSceneIds,
    adultCardIds,
    allowedSceneIds,
    allowedChapterIndices,
    episodes,
    episodeById,
    phases,
  };
}

function isMixedRefAllowed(
  refId: string,
  allowedEpisodeIds: ReadonlySet<string>,
  ctxInfo: ReturnType<typeof collectAdultAndBoundedSceneContext>,
  numericIsZeroBased: boolean,
): boolean {
  if (ctxInfo.allowedSceneIds.has(refId) || allowedEpisodeIds.has(refId)) return true;
  const chIdx = parseCurveChapterRefId(refId, ctxInfo.episodeById, numericIsZeroBased);
  if (chIdx !== null && ctxInfo.allowedChapterIndices.has(chIdx)) return true;
  const phaseId = resolveActPhaseId(refId, ctxInfo.phases);
  if (phaseId) {
    const phaseEps = ctxInfo.episodes.filter((ep) => ep.phase_ref === phaseId);
    return phaseEps.length > 0 && phaseEps.every((ep) => allowedEpisodeIds.has(ep.id));
  }
  return false;
}

type EmotionCurveReadResult =
  | { status: 'absent'; curve: EmotionCurve; doc: Record<string, unknown> }
  | { status: 'ok'; curve: EmotionCurve; doc: Record<string, unknown> }
  | { status: 'corrupt'; reason: string };

async function readEmotionCurve(projectDir: string): Promise<EmotionCurveReadResult> {
  let doc: Record<string, unknown> | null;
  try {
    const { loadProject } = await import('../../sync');
    doc = loadProject(projectDir) as Record<string, unknown> | null;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[emotion_curve] loadProject threw for ${projectDir}: ${reason}`);
    return { status: 'corrupt', reason: `项目设定文件加载失败：${reason}` };
  }
  if (doc === null) {
    return {
      status: 'corrupt',
      reason: '项目设定文件无法读取（可能损坏或缺失）；为安全起见拒绝暂存情绪目标弧的增量编辑',
    };
  }
  if (doc.emotion_curve == null) {
    return { status: 'absent', curve: emotionCurveSchema.parse({ unit: 'scene' }), doc };
  }
  try {
    return {
      status: 'ok',
      curve: emotionCurveSchema.parse(normalizeLegacyAuthorPulseFields(doc.emotion_curve)),
      doc,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(
      `[emotion_curve] emotion_curve field exists but is schema-invalid in ${projectDir}: ${reason}`,
    );
    return { status: 'corrupt', reason: `情绪目标弧字段数据校验失败：${reason}` };
  }
}

const optionalNonEmptyString = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v : undefined;

export const emotionCurveReadHandler: ToolHandler = async ({ params, projectDir, readContext }) => {
  if (readContext) {
    if (readContext.h.kind === 'unavailable') {
      const rawReason = readContext.h.reason ?? 'unknown';
      return {
        title: 'emotion_curve_read',
        output: `当前阅读范围不可用（${rawReason}）。请确认阅读范围后再查询情绪目标弧。`,
        metadata: {
          ok: false,
          reason: `read-context-unavailable:${rawReason}`,
          readContextStatus: 'unavailable',
        },
      };
    }
    if (readContext.pov.kind !== 'author') {
      return {
        title: 'emotion_curve_read',
        output: `当前视角为「${readContext.pov.kind}」，无权读取作者目标轨情绪曲线（emotion_curve）。`,
        metadata: {
          ok: false,
          reason: 'author-plan-scope-required',
          readContextStatus: 'unavailable',
        },
      };
    }
  }
  const sceneId = optionalNonEmptyString(params.sceneId);
  const result = await readEmotionCurve(projectDir);
  if (result.status === 'corrupt') {
    return { title: 'emotion_curve_read', output: `情绪目标弧无法读取：${result.reason}` };
  }
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir }) &&
    resolveProjectEffectiveRatingTrack(projectDir, { readContext }).allowAdult;
  const bounded = readContext?.h.kind === 'chapter-bounded';
  const allowedEpisodeIds =
    readContext?.h.kind === 'chapter-bounded'
      ? new Set(
          (readContext.presentationOrder?.orderedEpisodeIds ?? []).slice(
            0,
            Math.max(0, Math.floor(readContext.h.targetOrdinal)) + 1,
          ),
        )
      : null;
  const ctxInfo = collectAdultAndBoundedSceneContext(
    result.doc,
    projectDir,
    allowAdult,
    allowedEpisodeIds,
  );
  const numericIsZeroBased = result.curve.points.some((p) => /^(?:e)?0$/i.test(p.refId.trim()));
  let points = sanitizeEmotionCurvePointsForRead(result.curve.points, {
    allowAdult,
    povKind: readContext?.pov.kind,
    adultSceneIds: ctxInfo.adultSceneIds,
    adultEpisodeIds: ctxInfo.adultEpisodeIds,
    adultCardIds: ctxInfo.adultCardIds,
  });
  if (!allowAdult && ctxInfo.adultChapterIndices.size > 0) {
    points = points.filter((p) => {
      const i = parseCurveChapterRefId(p.refId, ctxInfo.episodeById, numericIsZeroBased);
      return i === null || !ctxInfo.adultChapterIndices.has(i);
    });
  }
  if (bounded && allowedEpisodeIds !== null) {
    points = points.filter((p) =>
      isMixedRefAllowed(p.refId, allowedEpisodeIds, ctxInfo, numericIsZeroBased),
    );
  }
  const mixed = resolveEmotionCurveMixed(
    { ...result.curve, points },
    result.doc.scene_graph as Parameters<typeof resolveEmotionCurveMixed>[1],
    ctxInfo.episodes,
    ctxInfo.phases,
  );
  if (sceneId) points = points.filter((p) => p.refId === sceneId);
  const emptyOut = sceneId
    ? `未找到匹配的情绪目标点（sceneId=${sceneId}）。`
    : '项目尚未填写情绪目标弧（emotion_curve 为空）。';
  return {
    title: points.length ? `emotion_curve_read (${points.length})` : 'emotion_curve_read',
    output: points.length ? JSON.stringify({ points }, null, 2) : emptyOut,
    metadata: {
      ok: true,
      count: points.length,
      points,
      allowAdult,
      clipped: bounded,
      resolvedChapterCount: mixed.byChapter.size,
    },
  };
};

async function computeProjectedCurve(
  projectDir: string,
  actions: EmotionCurveAction[],
  allowAdult: boolean,
): Promise<{ ok: true; curve: EmotionCurve } | { ok: false; message: string }> {
  const readResult = await readEmotionCurve(projectDir);
  if (readResult.status === 'corrupt') {
    return {
      ok: false,
      message: `情绪目标弧更新被拒：${readResult.reason}。请先在项目设定文件中修复或移除损坏的 emotion_curve，再重新提交增量编辑。`,
    };
  }
  const projected = applyEmotionCurveActions(readResult.curve, actions);
  const sanitized = allowAdult
    ? projected
    : {
        ...projected,
        points: projected.points.map((p) => sanitizeEmotionCurvePointForWrite(p, false)),
      };
  const validated = emotionCurveSchema.safeParse(sanitized);
  if (!validated.success) {
    return {
      ok: false,
      message: `情绪目标弧更新被拒：投影后的曲线数据校验失败（${validated.error.message}）。add/update 须携带完整目标点（refId 必填）。`,
    };
  }
  return { ok: true, curve: validated.data };
}

export const emotionCurveUpdateHandler: ToolHandler = async ({
  params,
  projectDir,
  readContext,
}) => {
  const rawActions = (params as { actions?: unknown }).actions;
  const actionList = Array.isArray(rawActions) ? rawActions : [];
  const autoApply = (params as { autoApply?: unknown }).autoApply === true;
  let actions: EmotionCurveAction[];
  try {
    actions = actionList.map((a) => emotionCurveActionSchema.parse(a));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      title: 'emotion_curve_update',
      output:
        `情绪目标弧更新被拒：操作格式无效（${reason}）。` +
        '可用操作为 add_point/update_point（携带完整目标点：refId 必填）/ remove_point（携带 refId）。',
    };
  }
  let emotionDocForTrack: Record<string, unknown> | null = null;
  try {
    const { loadProject } = await import('../../sync');
    emotionDocForTrack = (loadProject(projectDir) as Record<string, unknown> | null) ?? null;
  } catch {
    emotionDocForTrack = null;
  }
  const { episodes: emoEpisodes, episodeById: emoEpisodeById } = emotionDocForTrack
    ? readCurveEpisodesAndPhases(emotionDocForTrack)
    : { episodes: [], episodeById: new Map() };
  const numericIsZeroBased = actions.some((a) =>
    /^(?:e)?0$/i.test((a.op === 'remove_point' ? a.refId : a.point.refId).trim()),
  );
  const emotionTargetIds = actions.flatMap((a) => {
    const refId = a.op === 'remove_point' ? a.refId : a.point.refId;
    const chIdx = parseCurveChapterRefId(refId, emoEpisodeById, numericIsZeroBased);
    const matchedEp = chIdx !== null ? emoEpisodes.find((ep) => ep.index === chIdx) : undefined;
    const ids: string[] = matchedEp && matchedEp.id !== refId ? [refId, matchedEp.id] : [refId];
    if (a.op !== 'remove_point') {
      for (const ch of Array.isArray(a.point.characters) ? a.point.characters : []) {
        if (typeof ch.characterId === 'string' && ch.characterId) ids.push(ch.characterId);
      }
    }
    return ids;
  });
  const emotionTrackGuard = checkCreativeFieldWriteAllowedForTrack({
    projectDir,
    doc: emotionDocForTrack,
    payload: actions,
    readContext,
    targetIds: emotionTargetIds,
    fieldLabel: 'emotion_curve_update',
  });
  if (!emotionTrackGuard.allowed) {
    return {
      title: 'emotion_curve_update',
      output: emotionTrackGuard.message!,
      isError: true,
      metadata: { ok: false, applied: false, reason: emotionTrackGuard.reason },
    };
  }
  if (autoApply) {
    let writerStarted = false;
    let hasNative = false;
    try {
      return await withProjectLock(projectDir, async () => {
        const result = await computeProjectedCurve(
          projectDir,
          actions,
          emotionTrackGuard.allowAdult,
        );
        if (!result.ok) return { title: 'emotion_curve_update', output: result.message };
        const sync = await import('../../sync');
        const native = await assertNativeChapterSourceCurrent(projectDir);
        hasNative = Boolean(native);
        const beforeDocument = readNativeChapterProjectDocumentWithSha(projectDir);
        commitPreparedFieldEdit(
          sync,
          projectDir,
          'emotion_curve',
          result.curve,
          { source: 'agent', reason: 'Director 自动 authoring（5.2，非人决策）' },
          () => {
            writerStarted = true;
            native?.markEffectStarted();
          },
        );
        const afterDocument = readNativeChapterProjectDocumentWithSha(projectDir);
        const mutation = nativeChapterCreativeMutations(
          'emotion_curve',
          beforeDocument.doc,
          afterDocument.doc,
          { before: beforeDocument, after: afterDocument },
        );
        await native?.recordSourceMutation(mutation);
        return {
          title: 'emotion_curve_update',
          output: `情绪目标弧已生效（共 ${result.curve.points.length} 个目标点，已写入项目设定）。`,
          metadata: {
            ok: true,
            applied: true,
            pointCount: result.curve.points.length,
            nativeChapterSourceMutation: mutation,
          },
          ...effectApplied('emotion_curve_update:autoApply'),
        };
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[emotion_curve] autoApply landing failed for ${projectDir}: ${reason}`);
      const disposition = writerStarted
        ? { nativeChapterSourceMutationUncertain: true }
        : hasNative || Boolean(currentNativeToolOccurrence())
          ? { nativeLeafDisposition: { status: 'failed-no-effect' } }
          : {};
      return {
        title: 'emotion_curve_update',
        output: `情绪目标弧自动生效失败：${reason}。${writerStarted ? '落盘结果无法确认，需先核对本次操作。' : 'Director 的操作已产出但未落盘（链继续）。'}`,
        metadata: { ok: false, ...disposition },
      };
    }
  }
  const result = await computeProjectedCurve(projectDir, actions, emotionTrackGuard.allowAdult);
  if (!result.ok) return { title: 'emotion_curve_update', output: result.message };
  return {
    title: 'emotion_curve_update',
    output: `情绪目标弧更新已备好：调整后共 ${result.curve.points.length} 个目标点。请在补丁面板审阅——确认后写入项目设定。`,
    metadata: {
      type: 'field_patch',
      field: 'emotion_curve',
      action: 'set',
      data: result.curve,
    },
  };
};

async function loadProjectDocForRead(
  projectDir: string,
  validateReadContext?: () => Promise<void>,
): Promise<
  { ok: true; doc: Record<string, unknown> } | { ok: false; reason: string; message: string }
> {
  if (typeof validateReadContext === 'function') {
    try {
      await validateReadContext();
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : 'read-context-unavailable',
        message: '读取上下文已变化或不可用，无法安全读取曲线。',
      };
    }
  }
  try {
    const { loadProject } = await import('../../sync');
    const doc = loadProject(projectDir) as Record<string, unknown> | null;
    if (doc === null) {
      return { ok: false, reason: 'corrupt', message: '项目设定文件无法读取（可能损坏或缺失）。' };
    }
    return { ok: true, doc };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { ok: false, reason, message: `项目设定文件加载失败：${reason}` };
  }
}

export const growthCurveReadHandler: ToolHandler = async ({
  params,
  projectDir,
  readContext,
  validateReadContext,
}) => {
  const parsedParams = growthCurveReadInputSchema.safeParse(params ?? {});
  if (!parsedParams.success) {
    return {
      title: 'growth_curve_read',
      output: `参数无效：${parsedParams.error.issues.map((i) => i.message).join('; ')}`,
      metadata: { ok: false, reason: 'invalid-params' },
    };
  }
  const loaded = await loadProjectDocForRead(projectDir, validateReadContext);
  if (!loaded.ok) {
    return {
      title: 'growth_curve_read',
      output: `成长弧无法读取：${loaded.message}`,
      metadata: { ok: false, reason: loaded.reason },
    };
  }
  if (loaded.doc.growth_curve == null) {
    return {
      title: 'growth_curve_read (0)',
      output: '项目尚未填写角色成长弧（growth_curve 为空）。',
      metadata: { ok: true, count: 0, curves: [], clipped: false },
    };
  }
  const curves = readGrowthCurves(loaded.doc.growth_curve) ?? [];
  const skippedCount = readGrowthCurveSkipCount(loaded.doc.growth_curve);
  if (curves.length === 0 && skippedCount > 0) {
    return {
      title: 'growth_curve_read',
      output: `成长弧无法读取：共有 ${skippedCount} 条记录格式损坏。`,
      metadata: { ok: false, reason: 'corrupt', skippedCount },
    };
  }
  const episodesParsed = episodeOutlinesSchema.safeParse(loaded.doc.episode_outlines);
  const projected = projectGrowthCurvesForReadContext(curves, {
    readContext,
    episodes: episodesParsed.success ? episodesParsed.data : undefined,
    characterId: parsedParams.data.characterId,
  });
  if (!projected.ok || !projected.data) {
    return {
      title: 'growth_curve_read',
      output: '当前读取上下文不可用，拒绝返回可能包含未来规划的成长弧。',
      metadata: { ok: false, reason: projected.reason ?? 'read-context-unavailable' },
    };
  }
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir }) &&
    resolveProjectEffectiveRatingTrack(projectDir, { readContext }).allowAdult;
  let safeCurves = projected.data;
  if (!allowAdult) {
    const { adultEpisodeIds, adultCardIds } = collectAdultAndBoundedSceneContext(
      loaded.doc,
      projectDir,
      false,
      null,
    );
    safeCurves = projected.data
      .filter(
        (c) =>
          !adultCardIds.has(c.character_id) &&
          !isRestrictedJsonRecord(c as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS),
      )
      .flatMap((c) => {
        const nextLinked = c.linked_episode_ids.filter((ep) => !adultEpisodeIds.has(ep));
        const nextTps = c.turning_points
          .filter(
            (tp) =>
              !isRestrictedJsonRecord(tp as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS),
          )
          .flatMap((tp) => {
            if (tp.linked_episode_ids.length === 0) return [tp];
            const kept = tp.linked_episode_ids.filter((ep) => !adultEpisodeIds.has(ep));
            return kept.length > 0 ? [{ ...tp, linked_episode_ids: kept }] : [];
          });
        if (c.linked_episode_ids.length > 0 && nextLinked.length === 0 && nextTps.length === 0)
          return [];
        return [
          pruneRestrictedJsonValue(
            { ...c, linked_episode_ids: nextLinked, turning_points: nextTps },
            ADULT_PRUNE_OPTS,
          ),
        ];
      });
  }
  return {
    title: `growth_curve_read (${safeCurves.length})`,
    output: JSON.stringify(
      {
        curves: safeCurves,
        clipped: projected.clipped,
        ...(skippedCount > 0 ? { droppedBadCount: skippedCount } : {}),
      },
      null,
      2,
    ),
    metadata: {
      ok: true,
      count: safeCurves.length,
      curves: safeCurves,
      clipped: projected.clipped,
      allowAdult,
      horizonKind: projected.horizonKind,
      povKind: projected.povKind,
      ...(skippedCount > 0 ? { droppedBadCount: skippedCount } : {}),
    },
  };
};

export const pacingCurveReadHandler: ToolHandler = async ({
  params,
  projectDir,
  readContext,
  validateReadContext,
}) => {
  const parsedParams = pacingCurveReadInputSchema.safeParse(params ?? {});
  if (!parsedParams.success) {
    return {
      title: 'pacing_curve_read',
      output: `参数无效：${parsedParams.error.issues.map((i) => i.message).join('; ')}`,
      metadata: { ok: false, reason: 'invalid-params' },
    };
  }
  const loaded = await loadProjectDocForRead(projectDir, validateReadContext);
  if (!loaded.ok) {
    return {
      title: 'pacing_curve_read',
      output: `节奏曲线无法读取：${loaded.message}`,
      metadata: { ok: false, reason: loaded.reason },
    };
  }
  if (loaded.doc.pacing_curve == null) {
    const emptyCurve = { unit: 'episode' as const, points: [], risks: [] };
    return {
      title: 'pacing_curve_read (0)',
      output: '项目尚未填写节奏曲线（pacing_curve 为空）。',
      metadata: { ok: true, count: 0, curve: emptyCurve, clipped: false },
    };
  }
  const parsedCurve = pacingCurveSchema.safeParse(loaded.doc.pacing_curve);
  if (!parsedCurve.success) {
    return {
      title: 'pacing_curve_read',
      output: `节奏曲线无法读取：pacing_curve 格式损坏（${parsedCurve.error.issues.map((i) => i.message).join('; ')}）。`,
      metadata: { ok: false, reason: 'corrupt' },
    };
  }
  const episodesParsed = episodeOutlinesSchema.safeParse(loaded.doc.episode_outlines);
  const sceneGraphParsed = sceneGraphSchema.safeParse(loaded.doc.scene_graph);
  const projected = projectPacingCurveForReadContext(parsedCurve.data, {
    readContext,
    episodes: episodesParsed.success ? episodesParsed.data : undefined,
    sceneGraph: sceneGraphParsed.success ? sceneGraphParsed.data : undefined,
    refId: parsedParams.data.refId,
  });
  if (!projected.ok || !projected.data) {
    return {
      title: 'pacing_curve_read',
      output: '当前读取上下文不可用，拒绝返回可能包含未来分集的节奏规划。',
      metadata: { ok: false, reason: projected.reason ?? 'read-context-unavailable' },
    };
  }
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir }) &&
    resolveProjectEffectiveRatingTrack(projectDir, { readContext }).allowAdult;
  const bounded = readContext?.h.kind === 'chapter-bounded';
  const allowedEpisodeIds =
    readContext?.h.kind === 'chapter-bounded'
      ? new Set(
          (readContext.presentationOrder?.orderedEpisodeIds ?? []).slice(
            0,
            Math.max(0, Math.floor(readContext.h.targetOrdinal)) + 1,
          ),
        )
      : null;
  const ctxInfo = collectAdultAndBoundedSceneContext(
    loaded.doc,
    projectDir,
    allowAdult,
    allowedEpisodeIds,
  );
  const numericIsZeroBased = parsedCurve.data.points.some((p) => /^(?:e)?0$/i.test(p.refId.trim()));
  let safeCurve = projected.data;
  if (bounded && allowedEpisodeIds !== null) {
    const mixedPoints = parsedCurve.data.points.filter(
      (pt) =>
        (!parsedParams.data.refId || pt.refId === parsedParams.data.refId) &&
        isMixedRefAllowed(pt.refId, allowedEpisodeIds, ctxInfo, numericIsZeroBased),
    );
    safeCurve = { ...safeCurve, points: mixedPoints };
  }
  if (!allowAdult) {
    safeCurve = sanitizePacingCurveForRead(
      safeCurve,
      ctxInfo.adultEpisodeIds,
      ctxInfo.adultSceneIds,
    );
    if (ctxInfo.adultChapterIndices.size > 0) {
      safeCurve = {
        ...safeCurve,
        points: safeCurve.points.filter((pt) => {
          const chIdx = parseCurveChapterRefId(pt.refId, ctxInfo.episodeById, numericIsZeroBased);
          return chIdx === null || !ctxInfo.adultChapterIndices.has(chIdx);
        }),
      };
    }
  }
  const mixedResolved = resolvePacingCurveMixed(
    safeCurve,
    loaded.doc.scene_graph as Parameters<typeof resolvePacingCurveMixed>[1],
    ctxInfo.episodes,
    ctxInfo.phases,
  );
  return {
    title: `pacing_curve_read (${safeCurve.points.length})`,
    output: JSON.stringify({ ...safeCurve, clipped: projected.clipped }, null, 2),
    metadata: {
      ok: true,
      count: safeCurve.points.length,
      curve: safeCurve,
      clipped: projected.clipped,
      allowAdult,
      horizonKind: projected.horizonKind,
      povKind: projected.povKind,
      resolvedChapterCount: mixedResolved.byChapter.size,
    },
  };
};
