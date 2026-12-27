import { bindGroundedBeatActions, sourceBeatOccurrences } from './groundedBeatOccurrences';
import { authorReferenceRead, resolveBoundedAuthorConstraint } from './authorReferenceRead';
import { checkCreativeFieldWriteAllowedForTrack } from './creativeFieldDualTrackGuard';
import { commitPreparedFieldEdit } from './nativeCreativeFieldApply';
import { preWriteRefusal } from './preWriteNoEffect';
import { currentNativeToolOccurrence } from '../../runtime/piDurable/nativeOperationTool';
/**
 * Arc ledger tool handlers (`query_arc` and `arc_ledger_update`).
 *
 * `arc_registry` is a creative field stored in project.yaml — write-time LLM
 * declarations (advance/close beats). Legacy `query_arc_summary` /
 * `record_arc_audit` / `closure_arc_summary` handlers have been retired in
 * favor of `MacroReviewEngine`.
 */
import path from 'node:path';
import {
  ARC_QUERY_BEAT_WINDOW,
  applyArcLedgerActions,
  arcLedgerActionSchema,
  arcRegistrySchema,
  arcBeatSchema,
  queryArcRequestSchema,
  type ArcBeat,
  type ArcLedgerAction,
  type ArcRegistry,
} from '@closure/shared-contracts';
import { collectAdultProjectEpisodeIds } from '../../db/worldStateRepository';
import { projectWriteKey, withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { getLogger } from '@closure/shell-core/logger';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import type { ToolHandler } from './types';
import { effectApplied } from './effectEvidence';
import {
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterCreativeMutations,
  readNativeChapterProjectDocumentWithSha,
} from '../../runtime/nativeChapterSourceReceipt';

const ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

function collectAdultEpisodeIndices(
  doc: Record<string, unknown> | null | undefined,
  adultEpisodeIds: ReadonlySet<string>,
): Set<number> {
  const indices = new Set<number>();
  if (!doc || adultEpisodeIds.size === 0) return indices;
  for (const rawEp of Array.isArray(doc.episode_outlines) ? doc.episode_outlines : []) {
    if (!isPlainObject(rawEp)) continue;
    const id = typeof rawEp.id === 'string' ? rawEp.id.trim() : '';
    if (id && adultEpisodeIds.has(id) && typeof rawEp.index === 'number') {
      indices.add(rawEp.index);
    }
  }
  return indices;
}

type ArcReadResult =
  | { status: 'absent'; registry: ArcRegistry; doc: Record<string, unknown> }
  | { status: 'ok'; registry: ArcRegistry; doc: Record<string, unknown> }
  | { status: 'corrupt'; reason: string };

async function readArcRegistry(projectDir: string): Promise<ArcReadResult> {
  let doc: Record<string, unknown> | null;
  try {
    const { loadProject } = await import('../../sync');
    doc = loadProject(projectDir) as Record<string, unknown> | null;
  } catch (err) {
    // loadProject normally catches + returns null; a throw here is unexpected.
    // Treat as corrupt so we don't silently overwrite via a fresh-registry projection.
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[arc_registry] loadProject threw for ${projectDir}: ${reason}`);
    return { status: 'corrupt', reason: `项目设定文件加载失败：${reason}` };
  }

  // loadProject null = whole project document judged corrupt/missing. Must NOT
  // treat arc_registry as absent-empty here: the update handler would project
  // onto a fresh registry and `action:'set'` would overwrite real (unreadable)
  // data on the next save (cross-field pollution). Refuse + surface.
  if (doc === null) {
    return {
      status: 'corrupt',
      reason: '项目设定文件无法读取（可能损坏或缺失）；为安全起见拒绝暂存弧节拍台账的增量编辑',
    };
  }

  const raw = doc.arc_registry;
  if (raw == null) {
    return { status: 'absent', registry: arcRegistrySchema.parse({}), doc };
  }

  // Direct 抽取 + per-element safeParse（db-repository.md Convention，非 full parent safeParse）：
  // envelope 形态坏（beats 非 array）= corrupt（真实不可读数据，update 须拒）；单条坏 beat 丢弃保留
  // 好条目（LLM-authored 演进 shape，1 坏不丢全 registry，mirror CR-4.1-07 / E5）。version/updatedBy 是
  // 装饰字段（onFieldEdited 落盘 bump），tolerant fallback 不判 corrupt。
  if (!isPlainObject(raw)) {
    console.warn(`[arc_registry] arc_registry field is not an object in ${projectDir}`);
    return { status: 'corrupt', reason: 'arc_registry 字段不是对象' };
  }
  const rawBeats = (raw as Record<string, unknown>).beats;
  if (rawBeats != null && !Array.isArray(rawBeats)) {
    console.warn(`[arc_registry] arc_registry.beats is not an array in ${projectDir}`);
    return { status: 'corrupt', reason: 'arc_registry.beats 不是数组' };
  }
  const beats: ArcBeat[] = (Array.isArray(rawBeats) ? rawBeats : []).flatMap((b) => {
    const parsed = arcBeatSchema.safeParse(b);
    if (!parsed.success) {
      console.warn(
        `[arc_registry] dropping malformed arc beat in ${projectDir}: ${parsed.error.message}`,
      );
      return [];
    }
    return [parsed.data];
  });
  const rawVersion = (raw as Record<string, unknown>).version;
  const rawUpdatedBy = (raw as Record<string, unknown>).updatedBy;
  const registry: ArcRegistry = {
    beats,
    version:
      typeof rawVersion === 'number' && Number.isInteger(rawVersion) && rawVersion >= 0
        ? rawVersion
        : 0,
    updatedBy:
      rawUpdatedBy === 'user' || rawUpdatedBy === 'agent' || rawUpdatedBy === 'sync'
        ? rawUpdatedBy
        : 'agent',
  };
  return { status: 'ok', registry, doc };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * query_arc：读 project.yaml arc_registry（写手声明的弧节拍），可按 episodeId/arcRef 收窄
 * （filter 命中的 beat 才返回）+ 最近窗 cap ARC_QUERY_BEAT_WINDOW(200) beats。永不抛。
 */
const queryArcHandlerReference: ToolHandler = async ({ params, projectDir, readContext }) => {
  let episodeId: string | undefined;
  let arcRef: string | undefined;
  try {
    const parsed = queryArcRequestSchema.parse(params);
    episodeId = parsed.episodeId;
    arcRef = parsed.arcRef;
  } catch (err) {
    return {
      title: 'query_arc',
      output: `参数无效: ${err instanceof Error ? err.message : String(err)}`,
      metadata: { ok: false, reason: 'invalid_params' },
    };
  }

  const result = await readArcRegistry(projectDir);
  if (result.status === 'corrupt') {
    return {
      title: 'query_arc',
      output: `弧节拍台账无法读取：${result.reason}`,
    };
  }
  const constraint = resolveBoundedAuthorConstraint(projectDir, readContext);
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir }) &&
    resolveProjectEffectiveRatingTrack(projectDir, { readContext }).allowAdult;
  let beats = result.registry.beats;
  if (!allowAdult) {
    const adultEpisodeIds = collectAdultProjectEpisodeIds(projectDir);
    const adultEpisodeIndices = collectAdultEpisodeIndices(result.doc, adultEpisodeIds);
    beats = beats
      .filter((b) => {
        if (b.episodeId && adultEpisodeIds.has(b.episodeId)) return false;
        if (!b.episodeId && adultEpisodeIndices.has(b.episodeIndex)) return false;
        return !isRestrictedJsonRecord(b as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS);
      })
      .map((b) => pruneRestrictedJsonValue(b, ADULT_PRUNE_OPTS));
  }
  if (constraint.bounded) {
    beats = beats.filter(
      (b) =>
        constraint.allowedEpisodeIds.has(b.episodeId) ||
        (constraint.maxEpisodeIndex !== undefined &&
          b.episodeIndex <= constraint.maxEpisodeIndex &&
          b.episodeId === ''),
    );
  }

  if (episodeId !== undefined || arcRef !== undefined) {
    beats = beats.filter((b) => {
      if (episodeId !== undefined && b.episodeId !== episodeId) return false;
      if (arcRef !== undefined && b.arcRef !== arcRef) return false;
      return true;
    });
  }

  // 最近窗 cap：episodeIndex 升序稳定排（tie 保 registry 序）后取尾部 N 条 = 最近 N 条，
  // 呈现按时间正序（最早→最新）。超窗 truncated 标记（截断不静默，mirror truncated 哲学）。
  const sorted = beats.slice().sort((a, b) => a.episodeIndex - b.episodeIndex);
  const truncated = sorted.length > ARC_QUERY_BEAT_WINDOW;
  const windowed = truncated ? sorted.slice(sorted.length - ARC_QUERY_BEAT_WINDOW) : sorted;

  if (windowed.length === 0) {
    const filterDesc = [episodeId ? `episodeId=${episodeId}` : '', arcRef ? `arcRef=${arcRef}` : '']
      .filter(Boolean)
      .join(' / ');
    return {
      title: 'query_arc',
      output: filterDesc
        ? `未找到匹配的弧节拍（filter: ${filterDesc}）。`
        : '项目尚未登记弧节拍（arc_registry 为空——写完一章后写手经 arc_ledger_update 声明推进/闭合）。',
      metadata: { ok: true, beatCount: 0, beats: [], truncated: false },
    };
  }
  return {
    title: `query_arc (${windowed.length} beat(s)${truncated ? `，最近 ${ARC_QUERY_BEAT_WINDOW} 条` : ''})`,
    output: JSON.stringify({ beats: windowed }, null, 2),
    metadata: { ok: true, beatCount: windowed.length, beats: windowed, truncated },
  };
};

/**
 * 投影 ArcLedger actions 到当前 registry → schema-validated full registry（trust-boundary：parse →
 * project → re-validate）。read+project+validate 单源 helper，leader PatchReview 路径 + emergence
 * autoApply 路径共用（mirror computeProjectedRegistry）。
 *
 * - corrupt on-disk registry（或整文档 corrupt）→ 拒绝（不投影到 fresh registry 致 action:'set' overwrite）。
 * - projected schema-invalid（projector drift / 坏 entry）→ 拒绝（belt-and-suspenders）。
 */
async function computeProjectedRegistry(
  projectDir: string,
  actions: ArcLedgerAction[],
): Promise<{ ok: true; registry: ArcRegistry } | { ok: false; message: string }> {
  const readResult = await readArcRegistry(projectDir);
  if (readResult.status === 'corrupt') {
    return {
      ok: false,
      message: `弧节拍更新被拒：${readResult.reason}。请先在项目设定文件中修复或移除损坏的 arc_registry，再重新提交增量编辑。`,
    };
  }
  const current = readResult.registry; // 'absent' -> fresh empty registry; 'ok' -> loaded registry

  const projected = applyArcLedgerActions(current, actions);

  // Trust-boundary defense: re-validate the projection (belt-and-suspenders +
  // guards against future projector drift, mirror computeProjectedRegistry).
  const validated = arcRegistrySchema.safeParse(projected);
  if (!validated.success) {
    return {
      ok: false,
      message: `弧节拍更新被拒：投影后的台账数据校验失败（${validated.error.message}）。节拍须完整（episodeId + episodeIndex + arcRef + arcKind + action；close 节拍须带正文引证）。`,
    };
  }
  return { ok: true, registry: validated.data };
}

/**
 * arc_ledger_update：bounded action（add_beat）→ 纯代码投影 full registry。**两种落盘模式**
 * （mirror promise_ledger_update A1 双档）：
 *
 * 1. **autoApply=true（emergence 自动落盘）**：arc-emergence-node 是自动链段节点（写手侧 LLM 写时
 *    声明，非人决策），mirror promise-emergence A1。handler **直接调** local-bff
 *    `onFieldEdited(source:'agent')` 写盘（version bump + markStaleFields + parse + saveProject），
 *    经 withProjectLock 串行化（防并发编辑丢更新）。返 `{ok, applied:true, beatCount}` metadata
 *    （非 field_patch envelope）。onFieldEdited throw（locked field / save fail）→ graceful error
 *    返（emergence 记 writeError 不破链）。
 *
 * 2. **autoApply 缺省/false（leader PatchReview 路径）**：返 `{type:'field_patch', field:'arc_registry',
 *    action:'set', data: fullRegistry}` envelope。field_patch → UI patch-review → syncField →
 *    onFieldEdited（source='user'）落盘 + version bump。leader / 用户 authoring 走此路径。
 */
export const arcLedgerUpdateHandler: ToolHandler = async ({
  params,
  projectDir,
  abort,
  readContext,
}) => {
  const rawActions = (params as { actions?: unknown }).actions;
  const actionList = Array.isArray(rawActions) ? rawActions : [];
  const autoApply = (params as { autoApply?: unknown }).autoApply === true;

  // Trust-boundary: parse each action through the discriminated-union schema
  // (close beats without grounding fail HERE — arcBeatWriteSchema superRefine).
  // An invalid action shape is surfaced to the LLM via the tool output rather
  // than silently dropping or persisting a malformed registry.
  let actions: ArcLedgerAction[];
  try {
    actions = (
      await bindGroundedBeatActions({ projectDir, abort }, actionList, undefined, false)
    ).map((a) => arcLedgerActionSchema.parse(a));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return preWriteRefusal(
      'arc_ledger_update',
      `弧节拍更新被拒：操作格式无效（${reason}）。` +
        '可用操作为 add_beat（beat 必填：episodeId + episodeIndex + arcRef + arcKind[volume|line|growth|unit] + ' +
        'action[advance|close]；close 节拍须带正文引证；note 可选）。',
      autoApply,
      'invalid-action-schema',
    );
  }

  let arcDocForTrack: Record<string, unknown> | null = null;
  try {
    const { loadProject } = await import('../../sync');
    arcDocForTrack = (loadProject(projectDir) as Record<string, unknown> | null) ?? null;
  } catch {
    arcDocForTrack = null;
  }
  const arcTargetIds = actions.flatMap((a) => {
    const rec = a as unknown as Record<string, unknown>;
    const ids: string[] = [];
    if (rec.beat && typeof rec.beat === 'object') {
      const b = rec.beat as Record<string, unknown>;
      if (typeof b.episodeId === 'string') ids.push(b.episodeId);
      if (typeof b.arcRef === 'string') ids.push(b.arcRef);
    }
    return ids;
  });
  const arcTrackGuard = checkCreativeFieldWriteAllowedForTrack({
    projectDir,
    doc: arcDocForTrack,
    payload: actions,
    readContext,
    targetIds: arcTargetIds,
    fieldLabel: 'arc_ledger_update',
  });
  if (!arcTrackGuard.allowed) {
    return preWriteRefusal(
      'arc_ledger_update',
      arcTrackGuard.message!,
      autoApply,
      arcTrackGuard.reason,
      { isError: true, extraMetadata: {} },
    );
  }

  // ── autoApply 路径：emergence 自动落盘（mirror promise A1，经 withProjectLock 串行化 read-modify-write）──
  if (autoApply) {
    let writerStarted = false;
    let hasNative = false;
    try {
      return await withProjectLock(projectDir, async () => {
        actions = (
          await bindGroundedBeatActions(
            { projectDir, abort },
            actions,
            params.groundingSource,
            true,
          )
        ).map((a) => arcLedgerActionSchema.parse(a));
        const result = await computeProjectedRegistry(projectDir, actions);
        if (!result.ok) return preWriteRefusal('arc_ledger_update', result.message, true);
        const registry = result.registry;
        const sync = await import('../../sync');
        const native = await assertNativeChapterSourceCurrent(projectDir);
        hasNative = Boolean(native);
        const beforeDocument = readNativeChapterProjectDocumentWithSha(projectDir);
        abort.throwIfAborted();
        commitPreparedFieldEdit(
          sync,
          projectDir,
          'arc_registry',
          registry,
          { source: 'agent', reason: '弧节拍登记（arc-emergence 写时声明，自动落盘非人决策）' },
          () => {
            writerStarted = true;
            native?.markEffectStarted();
          },
        );
        const afterDocument = readNativeChapterProjectDocumentWithSha(projectDir);
        const mutation = nativeChapterCreativeMutations(
          'arc_registry',
          beforeDocument.doc,
          afterDocument.doc,
          { before: beforeDocument, after: afterDocument },
        );
        await native?.recordSourceMutation(mutation);
        return {
          title: 'arc_ledger_update',
          output: `弧节拍已生效（共 ${registry.beats.length} 条，已写入项目设定）。`,
          metadata: {
            ok: true,
            applied: true,
            beatCount: registry.beats.length,
            nativeChapterSourceMutation: mutation,
          },
          ...effectApplied('arc_ledger_update:autoApply'),
        };
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[arc_registry] autoApply landing failed for ${projectDir}: ${reason}`);
      return {
        title: 'arc_ledger_update',
        output: `弧节拍自动生效失败：${reason}。${writerStarted ? '落盘结果无法确认，需先核对本次操作。' : '涌现登记的操作已产出但未落盘（链继续）。'}`,
        metadata: {
          ok: false,
          ...(writerStarted
            ? { nativeChapterSourceMutationUncertain: true }
            : hasNative || Boolean(currentNativeToolOccurrence())
              ? { nativeLeafDisposition: { status: 'failed-no-effect' } }
              : {}),
        },
      };
    }
  }
  const result = await computeProjectedRegistry(projectDir, actions);
  if (!result.ok) {
    return { title: 'arc_ledger_update', output: result.message };
  }
  const projectedRegistry = result.registry;
  return {
    title: 'arc_ledger_update',
    output: `弧节拍更新已备好：调整后共 ${projectedRegistry.beats.length} 条。请在补丁面板审阅——确认后写入项目设定。`,
    metadata: {
      type: 'field_patch',
      field: 'arc_registry',
      action: 'set',
      data: projectedRegistry,
    },
  };
};

const queryArcAuthorReference = authorReferenceRead('query_arc', queryArcHandlerReference);
const queryArcOccurrences = sourceBeatOccurrences('query_arc', 'arc_registry');
export const queryArcHandler: ToolHandler = (ctx) =>
  ctx.params.projection === 'source-occurrences'
    ? queryArcOccurrences(ctx)
    : queryArcAuthorReference(ctx);
