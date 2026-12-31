/**
 * Bounded creative-field projection for `growth_curve_update` and `pacing_curve_update`.
 * Formal landing uses the native occurrence, immutable source basis, actual author grant and lock.
 */
import type { ToolHandler } from './types';
import { preWriteRefusal } from './preWriteNoEffect';
import {
  applyGrowthCurveActions,
  applyPacingCurveActions,
  growthCurveActionSchema,
  growthCurveFieldSchema,
  growthCurveSchema,
  pacingCurveActionSchema,
  pacingCurveSchema,
  parseCurveChapterRefId,
  resolvePacingCurveMixed,
  type GrowthCurve,
  type GrowthCurveAction,
  type PacingCurve,
  type PacingCurveAction,
} from '@closure/shared-contracts';
import { applyNativeCreativeField } from './nativeCreativeFieldApply';
import { checkCreativeFieldWriteAllowedForTrack } from './creativeFieldDualTrackGuard';
import { readCurveEpisodesAndPhases } from './emotionCurveSanitizer';
import { getLogger } from '@closure/shell-core/logger';

async function readGrowthCurvesField(
  projectDir: string,
): Promise<
  | { status: 'absent'; curves: GrowthCurve[] }
  | { status: 'ok'; curves: GrowthCurve[]; droppedBadCurves: string[] }
  | { status: 'corrupt'; reason: string }
> {
  let doc: Record<string, unknown> | null;
  try {
    const { loadProject } = await import('../../sync');
    doc = loadProject(projectDir) as Record<string, unknown> | null;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: reason, projectDir }, '[growth_curve] loadProject threw');
    return { status: 'corrupt', reason: `项目设定文件加载失败：${reason}` };
  }
  if (doc === null) {
    return {
      status: 'corrupt',
      reason: '项目设定文件无法读取（可能损坏或缺失）；为安全起见拒绝暂存角色成长弧的增量编辑',
    };
  }
  const raw = doc.growth_curve;
  if (raw == null) return { status: 'absent', curves: [] };
  const curves: GrowthCurve[] = [];
  const droppedBadCurves: string[] = [];
  if (Array.isArray(raw)) {
    raw.forEach((item, idx) => {
      const parsed = growthCurveSchema.safeParse(item);
      if (parsed.success) curves.push(parsed.data);
      else {
        const cid =
          item && typeof item === 'object' && !Array.isArray(item)
            ? (item as { character_id?: unknown }).character_id
            : undefined;
        const who = typeof cid === 'string' && cid.length > 0 ? `（角色 ${cid}）` : '';
        droppedBadCurves.push(
          `第 ${idx + 1} 条${who}：${parsed.error.issues[0]?.message ?? 'invalid'}`,
        );
      }
    });
  } else if (typeof raw === 'object') {
    const single = growthCurveSchema.safeParse(raw);
    if (single.success) curves.push(single.data);
    else {
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const candidate =
          value && typeof value === 'object' && !Array.isArray(value)
            ? { ...(value as Record<string, unknown>) }
            : undefined;
        const inValueId = candidate?.character_id;
        const parsed = candidate
          ? growthCurveSchema.safeParse({
              ...candidate,
              ...(typeof inValueId === 'string' && inValueId.length > 0
                ? {}
                : { character_id: key }),
            })
          : undefined;
        if (parsed?.success) curves.push(parsed.data);
        else
          droppedBadCurves.push(`键 ${key}：${parsed?.error.issues[0]?.message ?? '值非曲线对象'}`);
      }
    }
  } else {
    getLogger().warn({ projectDir }, '[growth_curve] field is malformed (non-object)');
    return {
      status: 'corrupt',
      reason: 'growth_curve 字段形态坏（既非对象也非数组）；为安全起见拒绝暂存角色成长弧的增量编辑',
    };
  }
  if (curves.length === 0 && droppedBadCurves.length > 0) {
    getLogger().warn(
      { projectDir, badCount: droppedBadCurves.length },
      '[growth_curve] all entries schema-invalid',
    );
    return {
      status: 'corrupt',
      reason: `growth_curve 有 ${droppedBadCurves.length} 条坏形态条目且无可读条目；请先在项目设定文件中修复这些条目，再提交增量编辑`,
    };
  }
  if (droppedBadCurves.length > 0) {
    getLogger().warn(
      { projectDir, badCount: droppedBadCurves.length },
      '[growth_curve] some entries schema-invalid (dropped from projection base)',
    );
  }
  return { status: 'ok', curves, droppedBadCurves };
}

async function computeProjectedCurves(
  projectDir: string,
  actions: GrowthCurveAction[],
): Promise<
  { ok: true; curves: GrowthCurve[]; droppedBadCurves: string[] } | { ok: false; message: string }
> {
  const readResult = await readGrowthCurvesField(projectDir);
  if (readResult.status === 'corrupt') {
    return {
      ok: false,
      message: `角色成长弧更新被拒：${readResult.reason}。请先在项目设定文件中修复或移除损坏的 growth_curve，再重新提交增量编辑。`,
    };
  }
  const droppedBadCurves = readResult.status === 'ok' ? readResult.droppedBadCurves : [];
  const validated = growthCurveFieldSchema.safeParse(
    applyGrowthCurveActions(readResult.curves, actions),
  );
  if (!validated.success) {
    return {
      ok: false,
      message: `角色成长弧更新被拒：投影后的曲线数据校验失败（${validated.error.message}）。add_curve 须带 character_id + start_state；patch 须能合并进合法曲线。`,
    };
  }
  return { ok: true, curves: validated.data, droppedBadCurves };
}

function formatDroppedBadCurves(dropped: readonly string[]): string {
  if (dropped.length === 0) return '';
  const listed = dropped
    .slice(0, 5)
    .map((d) => `· ${d}`)
    .join('\n');
  const more = dropped.length > 5 ? `\n· …等共 ${dropped.length} 条` : '';
  return `\n⚠ 既有 growth_curve 有 ${dropped.length} 条坏形态条目未读入（本次编辑基于可读条目投影，落盘后这些坏条目将被移除；如需保留请先手动修复项目设定文件）：\n${listed}${more}`;
}

function summarizeGrowthCurveActions(actions: readonly GrowthCurveAction[]): string {
  return actions
    .map((a) => {
      if (a.op === 'add_curve')
        return `+ 弧 ${a.curve.character_id}（${a.curve.desire ?? 'desire 未设'}）`;
      if (a.op === 'update_curve') {
        return `~ 弧 ${a.character_id}（${Object.keys(a.patch).join(', ') || '无字段'}）`;
      }
      return `- 弧 ${a.character_id}`;
    })
    .join('\n');
}

export const growthCurveUpdateHandler: ToolHandler = async (ctx) => {
  const { params, projectDir } = ctx;
  const p = (params ?? {}) as { actions?: unknown; autoApply?: unknown };
  const actionList = Array.isArray(p.actions) ? p.actions : [];
  const autoApply = p.autoApply === true;
  if (actionList.length === 0) {
    return preWriteRefusal(
      'growth_curve_update',
      '角色成长弧更新已跳过：操作列表为空。请至少提供一条操作——add_curve（curve：character_id + start_state 必填，wound_or_lack/desire/need/turning_points/end_state 可选）/ update_curve（character_id + patch）/ remove_curve（character_id）。',
      autoApply,
      'empty-actions',
    );
  }
  let actions: GrowthCurveAction[];
  try {
    actions = actionList.map((a) => growthCurveActionSchema.parse(a));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return preWriteRefusal(
      'growth_curve_update',
      `角色成长弧更新被拒：操作格式无效（${reason}）。` +
        '可用操作为 add_curve（curve：character_id + start_state 必填）/ update_curve（character_id + patch）/ remove_curve（character_id）。',
      autoApply,
      'invalid-action-schema',
    );
  }
  let growthDocForTrack: Record<string, unknown> | null = null;
  try {
    const { loadProject } = await import('../../sync');
    growthDocForTrack = (loadProject(projectDir) as Record<string, unknown> | null) ?? null;
  } catch {
    growthDocForTrack = null;
  }
  const growthTargetIds = actions.map((a) =>
    a.op === 'add_curve' ? a.curve.character_id : a.character_id,
  );
  const growthTrackGuard = checkCreativeFieldWriteAllowedForTrack({
    projectDir,
    doc: growthDocForTrack,
    payload: actions,
    readContext: ctx.readContext,
    targetIds: growthTargetIds,
    fieldLabel: 'growth_curve_update',
  });
  if (!growthTrackGuard.allowed) {
    return {
      title: 'growth_curve_update',
      output: growthTrackGuard.message!,
      isError: true,
      metadata: {
        ok: false,
        applied: false,
        reason: growthTrackGuard.reason,
        ...(autoApply ? { nativeLeafDisposition: { status: 'failed-no-effect' } } : {}),
      },
    };
  }
  if (autoApply) {
    return applyNativeCreativeField(ctx, 'growth_curve_update', async () => {
      const result = await computeProjectedCurves(projectDir, actions);
      if (!result.ok) return { ok: false, output: result.message };
      const data = result.curves;
      return {
        ok: true,
        data,
        output:
          `角色成长弧已生效（${actions.length} 项操作 → 调整后共 ${data.length} 条弧，已写入项目设定）。\n` +
          summarizeGrowthCurveActions(actions) +
          formatDroppedBadCurves(result.droppedBadCurves),
        metadata: {
          actionCount: actions.length,
          curveCount: data.length,
          droppedBadCurveCount: result.droppedBadCurves.length,
          summary: `角色成长弧 · ${actions.length} 项操作已生效`,
        },
      };
    });
  }
  const result = await computeProjectedCurves(projectDir, actions);
  if (!result.ok) return { title: 'growth_curve_update', output: result.message };
  return {
    title: 'growth_curve_update',
    output:
      `角色成长弧更新已备好：调整后共 ${result.curves.length} 条弧。` +
      `请在补丁面板审阅——确认后写入项目设定。` +
      formatDroppedBadCurves(result.droppedBadCurves),
    metadata: {
      type: 'field_patch',
      field: 'growth_curve',
      action: 'set',
      data: result.curves,
      droppedBadCurveCount: result.droppedBadCurves.length,
    },
  };
};

type PacingCurveReadResult =
  | { status: 'absent'; curve: PacingCurve }
  | { status: 'ok'; curve: PacingCurve }
  | { status: 'corrupt'; reason: string };

async function readPacingCurve(projectDir: string): Promise<PacingCurveReadResult> {
  let doc: Record<string, unknown> | null;
  try {
    const { loadProject } = await import('../../sync');
    doc = loadProject(projectDir) as Record<string, unknown> | null;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: reason, projectDir }, '[pacing_curve] loadProject threw');
    return { status: 'corrupt', reason: `项目设定文件加载失败：${reason}` };
  }
  if (doc === null) {
    return {
      status: 'corrupt',
      reason: '项目设定文件无法读取（可能损坏或缺失）；为安全起见拒绝暂存节奏曲线的增量编辑',
    };
  }
  if (doc.pacing_curve == null) {
    return { status: 'absent', curve: pacingCurveSchema.parse({ unit: 'episode' }) };
  }
  const validated = pacingCurveSchema.safeParse(doc.pacing_curve);
  if (!validated.success) {
    getLogger().warn({ projectDir }, '[pacing_curve] field is schema-invalid');
    return { status: 'corrupt', reason: `节奏曲线字段数据校验失败：${validated.error.message}` };
  }
  return { status: 'ok', curve: validated.data };
}

async function computeProjectedPacingCurve(
  projectDir: string,
  actions: PacingCurveAction[],
): Promise<{ ok: true; curve: PacingCurve } | { ok: false; message: string }> {
  const readResult = await readPacingCurve(projectDir);
  if (readResult.status === 'corrupt') {
    return {
      ok: false,
      message: `节奏曲线更新被拒：${readResult.reason}。请先在项目设定文件中修复或移除损坏的 pacing_curve，再重新提交增量编辑。`,
    };
  }
  const validated = pacingCurveSchema.safeParse(applyPacingCurveActions(readResult.curve, actions));
  if (!validated.success) {
    return {
      ok: false,
      message: `节奏曲线更新被拒：投影后的曲线数据校验失败（${validated.error.message}）。add/update 须携带完整节奏点（refId + intensity 0-10 必填）。`,
    };
  }
  return { ok: true, curve: validated.data };
}

export const pacingCurveUpdateHandler: ToolHandler = async (ctx) => {
  const { params, projectDir } = ctx;
  const p = (params ?? {}) as { actions?: unknown; autoApply?: unknown };
  const actionList = Array.isArray(p.actions) ? p.actions : [];
  const autoApply = p.autoApply === true;
  if (actionList.length === 0) {
    return preWriteRefusal(
      'pacing_curve_update',
      '节奏曲线更新已跳过：操作列表为空。请至少提供一条操作——add_point / update_point（point：refId + intensity 必填）/ remove_point（refId）。',
      autoApply,
      'empty-actions',
    );
  }
  let actions: PacingCurveAction[];
  try {
    actions = actionList.map((a) => pacingCurveActionSchema.parse(a));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return preWriteRefusal(
      'pacing_curve_update',
      `节奏曲线更新被拒：操作格式无效（${reason}）。` +
        '可用操作为 add_point/update_point（携带完整节奏点：refId + intensity 必填）/ remove_point（携带 refId）。',
      autoApply,
      'invalid-action-schema',
    );
  }
  let pacingDocForTrack: Record<string, unknown> | null = null;
  try {
    const { loadProject } = await import('../../sync');
    pacingDocForTrack = (loadProject(projectDir) as Record<string, unknown> | null) ?? null;
  } catch {
    pacingDocForTrack = null;
  }
  const {
    episodes: pacingEpisodes,
    episodeById: pacingEpisodeById,
    phases: pacingPhases,
  } = pacingDocForTrack
    ? readCurveEpisodesAndPhases(pacingDocForTrack)
    : { episodes: [], episodeById: new Map(), phases: [] };
  const numericIsZeroBased = actions.some((a) =>
    /^(?:e)?0$/i.test((a.op === 'remove_point' ? a.refId : a.point.refId).trim()),
  );
  const pacingTargetIds = actions.flatMap((a) => {
    const refId = a.op === 'remove_point' ? a.refId : a.point.refId;
    const chIdx = parseCurveChapterRefId(refId, pacingEpisodeById, numericIsZeroBased);
    const matchedEp = chIdx !== null ? pacingEpisodes.find((ep) => ep.index === chIdx) : undefined;
    return matchedEp && matchedEp.id !== refId ? [refId, matchedEp.id] : [refId];
  });
  const pacingTrackGuard = checkCreativeFieldWriteAllowedForTrack({
    projectDir,
    doc: pacingDocForTrack,
    payload: actions,
    readContext: ctx.readContext,
    targetIds: pacingTargetIds,
    fieldLabel: 'pacing_curve_update',
  });
  if (!pacingTrackGuard.allowed) {
    return {
      title: 'pacing_curve_update',
      output: pacingTrackGuard.message!,
      isError: true,
      metadata: {
        ok: false,
        applied: false,
        reason: pacingTrackGuard.reason,
        ...(autoApply ? { nativeLeafDisposition: { status: 'failed-no-effect' } } : {}),
      },
    };
  }
  if (autoApply) {
    return applyNativeCreativeField(ctx, 'pacing_curve_update', async () => {
      const result = await computeProjectedPacingCurve(projectDir, actions);
      if (!result.ok) return { ok: false, output: result.message };
      const data = result.curve;
      const mixed = resolvePacingCurveMixed(
        data,
        pacingDocForTrack?.scene_graph as Parameters<typeof resolvePacingCurveMixed>[1],
        pacingEpisodes,
        pacingPhases,
      );
      return {
        ok: true,
        data,
        output:
          `节奏曲线已生效（共 ${data.points.length} 个节奏点，已写入项目设定）。\n` +
          actions
            .map((a) => (a.op === 'remove_point' ? `- ${a.refId}` : `${a.op} ${a.point.refId}`))
            .join('\n'),
        metadata: {
          pointCount: data.points.length,
          resolvedChapterCount: mixed.byChapter.size,
          summary: `节奏曲线 · ${actions.length} 项操作已生效`,
        },
      };
    });
  }
  const result = await computeProjectedPacingCurve(projectDir, actions);
  if (!result.ok) return { title: 'pacing_curve_update', output: result.message };
  const mixed = resolvePacingCurveMixed(
    result.curve,
    pacingDocForTrack?.scene_graph as Parameters<typeof resolvePacingCurveMixed>[1],
    pacingEpisodes,
    pacingPhases,
  );
  return {
    title: 'pacing_curve_update',
    output: `节奏曲线更新已备好：调整后共 ${result.curve.points.length} 个节奏点。请在补丁面板审阅——确认后写入项目设定。`,
    metadata: {
      type: 'field_patch',
      field: 'pacing_curve',
      action: 'set',
      data: result.curve,
      resolvedChapterCount: mixed.byChapter.size,
    },
  };
};
