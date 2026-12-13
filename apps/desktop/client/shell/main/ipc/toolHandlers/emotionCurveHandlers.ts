/**
 * Story 5.2 EmotionCurve tool handlers（mirror infoReleaseHandlers.ts，ADR-3 / conclusions §3.1）。
 *
 * emotion_curve 是**目标轨** creative field（作者意图「打算怎么写」的情绪目标弧，Director per-scene 前向产生）。
 * 实际轨（写后抽实际情绪）在 worldStateHandlers 的 emotional axis（closure_world_state 派生，6.6）。两轨「计划 vs
 * 实际」由 5.3 verify-loop 比对、5.4 Reader-Audit 裁。
 *
 * Neither writes to disk directly（mirror infoReleaseHandlers / sceneGraphHandlers 创作字段写模式）：
 * - emotion_curve_read 返 project.yaml 的 emotion_curve（loadProject single source of truth），可按 sceneId 收窄 points。
 * - emotion_curve_update 收 bounded action enum（add_point / update_point / remove_point），经 applyEmotionCurveActions
 *   （纯代码 by-refId 投影）→ emotionCurveSchema revalidate → autoApply 双落盘：
 *   · autoApply=true（Director 自动 authoring，5.2 mirror 6.3 DW-4）：withProjectLock + onFieldEdited(source:'agent')
 *     直接落盘（返 applied metadata，非 field_patch）。
 *   · autoApply 缺省/false（leader PatchReview / 工作台手 authoring）：返 field_patch envelope（field:'emotion_curve',
 *     action:'set', data: fullCurve）→ UI patch-review → syncField → onFieldEdited(source:'user')。
 *
 * Trust-boundary defense（interface-contracts / data-flow spec）：LLM 输出经 emotionCurveActionSchema parse 后投影；
 * 投影再经 emotionCurveSchema revalidate。非法 action shape / 非法投影 surfaced 给 LLM 非持久化。corrupt-project
 * guard（mirror readInfoReleaseMap / sceneGraphReadHandler）：拒向 fresh empty curve 投影增量编辑——否则 action:'set'
 * 覆盖真实不可读数据（cross-field pollution）。
 *
 * Crosses processes via the UNIFIED `toolExecution` channel（remoteToolProxy → handleToolExecute → these handlers）。
 * NO dedicated IPC channel / preload / OrisonDesktopApi entry——同 scene_graph_* / query_story / info_release_*。
 *
 * Handlers NEVER throw on bad input（mirror worldStateHandlers / sceneGraph / infoReleaseHandlers「never throws」契约）：
 * malformed param / missing project / repo failure 降级为友好消息，agent runLoop turn 永不收 rejection。
 *
 * 范式判据（ADR-3 / creative-vs-mechanical）：projector = 纯代码机械 by-refId（非语义裁判）；「这个情绪点该不该加 /
 * 情绪值合不合理」归 Director LLM 产 + Reader-Audit 5.4 裁。
 */
import type { ToolHandler } from './types';
import { checkCreativeFieldWriteAllowedForTrack } from './creativeFieldDualTrackGuard';
import {
  applyEmotionCurveActions,
  emotionCurveActionSchema,
  emotionCurveSchema,
  episodeOutlinesSchema,
  growthCurveReadInputSchema,
  isAdultOnlyAssetCard,
  pacingCurveReadInputSchema,
  pacingCurveSchema,
  projectGrowthCurvesForReadContext,
  projectPacingCurveForReadContext,
  readGrowthCurves,
  readGrowthCurveSkipCount,
  sceneGraphSchema,
  type EmotionCurve,
  type EmotionCurveAction,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { collectAdultProjectEpisodeIds } from '../../db/worldStateRepository';
import { withProjectLock } from '../../fs/projectWriteLock';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '../showcaseExecutionPolicy';
import { readCardSchemaOptionalSync } from './cardSchemaAndGraphHandlers';
import { effectApplied } from './effectEvidence';
import { isRestrictedJsonRecord, pruneRestrictedJsonValue } from './restrictedBlockSanitizer';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterCreativeMutations,
  readNativeChapterProjectDocumentWithSha,
} from '../../runtime/nativeChapterSourceReceipt';

const ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

function collectAdultAndBoundedSceneContext(
  doc: Record<string, unknown>,
  projectDir: string,
  allowAdult: boolean,
  allowedEpisodeIds: ReadonlySet<string> | null,
): {
  adultEpisodeIds: Set<string>;
  adultSceneIds: Set<string>;
  adultCardIds: Set<string>;
  allowedSceneIds: Set<string>;
} {
  const adultEpisodeIds = allowAdult
    ? new Set<string>()
    : collectAdultProjectEpisodeIds(projectDir);
  const adultSceneIds = new Set<string>();
  const allowedSceneIds = new Set<string>();
  const adultCardIds = new Set<string>();
  const rawSg = doc.scene_graph as { nodes?: unknown[] } | undefined;
  const nodes = Array.isArray(rawSg?.nodes) ? rawSg.nodes : [];
  for (const rawNode of nodes) {
    if (!rawNode || typeof rawNode !== 'object' || Array.isArray(rawNode)) continue;
    const node = rawNode as Record<string, unknown>;
    const id = typeof node.id === 'string' ? node.id.trim() : '';
    if (!id) continue;
    const anchors = [
      typeof node.episodeId === 'string' ? node.episodeId.trim() : '',
      ...(Array.isArray(node.presentationSpans)
        ? (node.presentationSpans as Array<{ episodeId?: unknown }>).map((s) =>
            typeof s?.episodeId === 'string' ? s.episodeId.trim() : '',
          )
        : []),
    ].filter(Boolean);
    if (
      !allowAdult &&
      (anchors.some((ep) => adultEpisodeIds.has(ep)) ||
        isRestrictedJsonRecord(node, ADULT_PRUNE_OPTS))
    ) {
      adultSceneIds.add(id);
    }
    if (
      allowedEpisodeIds !== null &&
      anchors.length > 0 &&
      anchors.every((ep) => allowedEpisodeIds.has(ep))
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
  return { adultEpisodeIds, adultSceneIds, adultCardIds, allowedSceneIds };
}

type EmotionCurveReadResult =
  | { status: 'absent'; curve: EmotionCurve; doc: Record<string, unknown> }
  | { status: 'ok'; curve: EmotionCurve; doc: Record<string, unknown> }
  | { status: 'corrupt'; reason: string };

/**
 * 读 emotion_curve（absent/ok/corrupt 三态，mirror readInfoReleaseMap）。
 *
 * ⚠ emotionCurveSchema.unit required（无 .default，5.1 schema）——absent 时 fresh empty curve 须显式给 unit:'scene'
 * （D-5.1-1：Director per-scene 产 → unit=scene），否则 parse 抛。
 */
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

  // loadProject null = 整文档 corrupt/missing。不可当 absent-empty：update handler 会向 fresh curve 投影 →
  // action:'set' overwrite 真实（不可读）数据（cross-field pollution）。拒 + surface。
  if (doc === null) {
    return {
      status: 'corrupt',
      reason: '项目设定文件无法读取（可能损坏或缺失）；为安全起见拒绝暂存情绪目标弧的增量编辑',
    };
  }

  const raw = doc.emotion_curve;
  if (raw == null) {
    return { status: 'absent', curve: emotionCurveSchema.parse({ unit: 'scene' }), doc };
  }

  try {
    return { status: 'ok', curve: emotionCurveSchema.parse(raw), doc };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(
      `[emotion_curve] emotion_curve field exists but is schema-invalid in ${projectDir}: ${reason}`,
    );
    return { status: 'corrupt', reason: `情绪目标弧字段数据校验失败：${reason}` };
  }
}

/** 非空 string 归一（undefined/null/空串/非 string → undefined）。 */
function optionalNonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/**
 * emotion_curve_read：读 project.yaml emotion_curve.points，可按 sceneId（refId）收窄；
 * 遵循 EffectiveRatingTrack（剔除成人集/场/角色点位）与 readContext（H/POV）。永不抛。
 */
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
    return {
      title: 'emotion_curve_read',
      output: `情绪目标弧无法读取：${result.reason}`,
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
  const { adultEpisodeIds, adultSceneIds, adultCardIds, allowedSceneIds } =
    collectAdultAndBoundedSceneContext(result.doc, projectDir, allowAdult, allowedEpisodeIds);

  let points = result.curve.points;
  if (!allowAdult) {
    points = points
      .filter(
        (p) =>
          !adultSceneIds.has(p.refId) &&
          !adultEpisodeIds.has(p.refId) &&
          !isRestrictedJsonRecord(p as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS),
      )
      .map((p) => {
        const nextChars = Array.isArray(p.characters)
          ? p.characters.filter(
              (c) =>
                !adultCardIds.has(c.characterId) &&
                !isRestrictedJsonRecord(c as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS),
            )
          : p.characters;
        return pruneRestrictedJsonValue({ ...p, characters: nextChars }, ADULT_PRUNE_OPTS);
      });
  }
  if (bounded && allowedEpisodeIds !== null) {
    points = points.filter((p) =>
      result.curve.unit === 'scene'
        ? allowedSceneIds.has(p.refId) || allowedEpisodeIds.has(p.refId)
        : allowedEpisodeIds.has(p.refId),
    );
  }
  if (sceneId) points = points.filter((p) => p.refId === sceneId);

  if (points.length === 0) {
    return {
      title: 'emotion_curve_read',
      output: sceneId
        ? `未找到匹配的情绪目标点（sceneId=${sceneId}）。`
        : '项目尚未填写情绪目标弧（emotion_curve 为空）。',
      metadata: { ok: true, count: 0, points: [], allowAdult, clipped: bounded },
    };
  }
  return {
    title: `emotion_curve_read (${points.length})`,
    output: JSON.stringify({ points }, null, 2),
    metadata: { ok: true, count: points.length, points, allowAdult, clipped: bounded },
  };
};

/**
 * 投影 EmotionCurve actions 到当前 curve → schema-validated full curve（trust-boundary：parse → project → revalidate）。
 * read+project+validate 单源 helper，leader PatchReview 路径 + Director autoApply 路径共用。
 *
 * - corrupt on-disk curve（或整文档 corrupt）→ 拒（不投影到 fresh curve 致 action:'set' overwrite）。
 * - projected schema-invalid（projector drift / 坏 point）→ 拒（belt-and-suspenders，trust-boundary defense）。
 */
async function computeProjectedCurve(
  projectDir: string,
  actions: EmotionCurveAction[],
): Promise<{ ok: true; curve: EmotionCurve } | { ok: false; message: string }> {
  const readResult = await readEmotionCurve(projectDir);
  if (readResult.status === 'corrupt') {
    return {
      ok: false,
      message: `情绪目标弧更新被拒：${readResult.reason}。请先在项目设定文件中修复或移除损坏的 emotion_curve，再重新提交增量编辑。`,
    };
  }
  const current = readResult.curve; // 'absent' -> fresh empty curve; 'ok' -> loaded curve

  const projected = applyEmotionCurveActions(current, actions);

  // Trust-boundary defense：revalidate 投影。applyEmotionCurveActions 纯机械 by-refId，但坏 point（如 add_point 带
  // 缺 refId 的 point 会在 actionSchema.parse 阶段已拒）。safeParse belt-and-suspenders + 防 projector drift。
  const validated = emotionCurveSchema.safeParse(projected);
  if (!validated.success) {
    return {
      ok: false,
      message: `情绪目标弧更新被拒：投影后的曲线数据校验失败（${validated.error.message}）。add/update 须携带完整目标点（refId 必填）。`,
    };
  }
  return { ok: true, curve: validated.data };
}

/**
 * emotion_curve_update：bounded action enum（add/update/remove point）→ 纯代码投影 full curve。**两种落盘模式**
 * （Story 5.2，mirror info_release_map_update DW-4 / promise_ledger_update A1 双落盘模式）：
 *
 * 1. **autoApply=true（Director 自动 authoring 落盘）**：Director 是 leader 侧子 agent（非人决策的自动 authoring），
 *    mirror 6.3 Director / 6.5 emergence autoApply + 6.6 world-state 自动写。handler **直接调** local-bff
 *    `onFieldEdited(source:'agent')` 写盘（version bump in field_metadata + markStaleFields + projectDocumentSchema.parse
 *    + saveProject），经 withProjectLock 串行化（防并发编辑丢更新）。返 `{ok, applied:true, pointCount}` metadata
 *    （非 field_patch envelope）。onFieldEdited throw（locked field / save fail）→ graceful error 返（Director 记
 *    writeError 不破 chain，mirror infoReleaseMapUpdateHandler autoApply graceful）。
 *
 * 2. **autoApply 缺省/false（leader PatchReview 路径，默认）**：返 `{type:'field_patch', field:'emotion_curve',
 *    action:'set', data: fullCurve}` envelope。field_patch → UI patch-review → syncField → onFieldEdited(source:'user')
 *    落盘。leader / 工作台手 authoring 走此路径。
 *
 * LLM 经此工具写 emotion_curve 情绪目标点（AC「LLM 写入并对它负责」，mirror 6.3）。**sync version**
 * （field_metadata[field].version）由 fieldSyncBridge.onFieldEdited 落盘时 bump（sync 真值）。emotion_curve 无 in-data
 * version/updatedBy 字段（mirror emotion_curve 简洁形态，区别于 info_release_map/promise_registry 带 version）。
 */
export const emotionCurveUpdateHandler: ToolHandler = async ({
  params,
  projectDir,
  readContext,
}) => {
  const rawActions = (params as { actions?: unknown }).actions;
  const actionList = Array.isArray(rawActions) ? rawActions : [];
  // Story 5.2 DW-4：Director 调时传 autoApply:true → 自动落盘 creative field（绕开 PatchReview）。
  // leader / 工作台手 authoring 调缺省 false → field_patch envelope 走 UI patch-review。
  const autoApply = (params as { autoApply?: unknown }).autoApply === true;

  // Trust-boundary：逐 action 经 discriminated-union schema parse。非法 action shape surfaced 给 LLM（非静默丢/持久化坏 curve）。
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
  const emotionTargetIds = actions.flatMap((a) => {
    if (a.op === 'remove_point') return [a.refId];
    const ids: string[] = [a.point.refId];
    if (Array.isArray(a.point.characters)) {
      for (const ch of a.point.characters) {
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

  // ── autoApply 路径：Director 自动落盘（mirror infoReleaseMapUpdateHandler autoApply + 6.5 promiseLedgerHandlers）──
  // 经 withProjectLock 串行化 read-modify-write（read + project + onFieldEdited 一原子单元，防并发编辑丢更新）。
  if (autoApply) {
    let writerStarted = false;
    try {
      return await withProjectLock(projectDir, async () => {
        const result = await computeProjectedCurve(projectDir, actions);
        if (!result.ok) {
          return { title: 'emotion_curve_update', output: result.message };
        }
        const curve = result.curve;
        // dynamic import local-bff（mirror readEmotionCurve / infoReleaseMapUpdateHandler dynamic import 模式，
        // 避 shell 静态依赖 local-bff）。
        const { onFieldEdited } = await import('../../sync');
        const native = await assertNativeChapterSourceCurrent(projectDir);
        const beforeDocument = readNativeChapterProjectDocumentWithSha(projectDir);
        const before = beforeDocument.doc;
        writerStarted = true;
        native?.markEffectStarted();
        onFieldEdited(projectDir, 'emotion_curve', curve, {
          source: 'agent',
          reason: 'Director 自动 authoring（5.2，非人决策）',
        });
        const afterDocument = readNativeChapterProjectDocumentWithSha(projectDir);
        const after = afterDocument.doc;
        const mutation = nativeChapterCreativeMutations('emotion_curve', before, after, {
          before: beforeDocument,
          after: afterDocument,
        });
        await native?.recordSourceMutation(mutation);
        return {
          title: 'emotion_curve_update',
          output: `情绪目标弧已生效（共 ${curve.points.length} 个目标点，已写入项目设定）。`,
          metadata: {
            ok: true,
            applied: true,
            pointCount: curve.points.length,
            nativeChapterSourceMutation: mutation,
          },
          // A2：onFieldEdited 同步落盘完成。
          ...effectApplied('emotion_curve_update:autoApply'),
        };
      });
    } catch (err) {
      // onFieldEdited throws on locked field（用户锁 emotion_curve 拒自动改）/ save failure / parse fail →
      // graceful（Director 记 writeError 不破 chain，mirror infoReleaseMapUpdateHandler autoApply graceful）。
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[emotion_curve] autoApply landing failed for ${projectDir}: ${reason}`);
      return {
        title: 'emotion_curve_update',
        output: `情绪目标弧自动生效失败：${reason}。${writerStarted ? '落盘结果无法确认，需先核对本次操作。' : 'Director 的操作已产出但未落盘（链继续）。'}`,
        metadata: {
          ok: false,
          ...(writerStarted ? { nativeChapterSourceMutationUncertain: true } : {}),
        },
      };
    }
  }

  // ── leader PatchReview 路径（默认）：field_patch envelope → UI patch-review → syncField → onFieldEdited ──
  const result = await computeProjectedCurve(projectDir, actions);
  if (!result.ok) {
    return { title: 'emotion_curve_update', output: result.message };
  }
  const projectedCurve = result.curve;

  const pointCount = projectedCurve.points.length;
  return {
    title: 'emotion_curve_update',
    output: `情绪目标弧更新已备好：调整后共 ${pointCount} 个目标点。请在补丁面板审阅——确认后写入项目设定。`,
    metadata: {
      type: 'field_patch',
      field: 'emotion_curve',
      action: 'set',
      data: projectedCurve,
    },
  };
};

// ── L3/P1-5 缺失曲线只读工具（growth_curve_read + pacing_curve_read，按 readContext.h/pov 安全裁剪）──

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

  const rawGrowth = loaded.doc.growth_curve;
  if (rawGrowth === undefined || rawGrowth === null) {
    return {
      title: 'growth_curve_read (0)',
      output: '项目尚未填写角色成长弧（growth_curve 为空）。',
      metadata: { ok: true, count: 0, curves: [], clipped: false },
    };
  }

  const curves = readGrowthCurves(rawGrowth) ?? [];
  const skippedCount = readGrowthCurveSkipCount(rawGrowth);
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

  const rawPacing = loaded.doc.pacing_curve;
  if (rawPacing === undefined || rawPacing === null) {
    const emptyCurve = { unit: 'episode' as const, points: [], risks: [] };
    return {
      title: 'pacing_curve_read (0)',
      output: '项目尚未填写节奏曲线（pacing_curve 为空）。',
      metadata: { ok: true, count: 0, curve: emptyCurve, clipped: false },
    };
  }

  const parsedCurve = pacingCurveSchema.safeParse(rawPacing);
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
  let safeCurve = projected.data;
  if (!allowAdult) {
    const { adultEpisodeIds, adultSceneIds } = collectAdultAndBoundedSceneContext(
      loaded.doc,
      projectDir,
      false,
      null,
    );
    const filteredPoints = safeCurve.points.filter(
      (pt) =>
        !adultEpisodeIds.has(pt.refId) &&
        !adultSceneIds.has(pt.refId) &&
        !isRestrictedJsonRecord(pt as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS),
    );
    const adultRefTokenRe =
      adultEpisodeIds.size > 0 || adultSceneIds.size > 0
        ? new RegExp(
            `(?:^|[^A-Za-z0-9_-])(?:${[...adultEpisodeIds, ...adultSceneIds].map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?=$|[^A-Za-z0-9_-])`,
          )
        : null;
    const filteredRisks = Array.isArray(safeCurve.risks)
      ? safeCurve.risks.filter((r) => {
          if (typeof r === 'string') return !(adultRefTokenRe && adultRefTokenRe.test(r));
          const rec = r as unknown as Record<string, unknown>;
          if (isRestrictedJsonRecord(rec, ADULT_PRUNE_OPTS)) return false;
          const refs = [
            ...(typeof rec.refId === 'string' ? [rec.refId] : []),
            ...(Array.isArray(rec.refIds)
              ? rec.refIds.filter((v): v is string => typeof v === 'string')
              : []),
          ];
          return !refs.some((id) => adultEpisodeIds.has(id) || adultSceneIds.has(id));
        })
      : safeCurve.risks;
    safeCurve = pruneRestrictedJsonValue(
      { ...safeCurve, points: filteredPoints, risks: filteredRisks },
      ADULT_PRUNE_OPTS,
    );
  }

  return {
    title: `pacing_curve_read (${safeCurve.points.length})`,
    output: JSON.stringify(
      {
        ...safeCurve,
        clipped: projected.clipped,
      },
      null,
      2,
    ),
    metadata: {
      ok: true,
      count: safeCurve.points.length,
      curve: safeCurve,
      clipped: projected.clipped,
      allowAdult,
      horizonKind: projected.horizonKind,
      povKind: projected.povKind,
    },
  };
};
