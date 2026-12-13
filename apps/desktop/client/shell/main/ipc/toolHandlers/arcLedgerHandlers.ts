import {
  readNativeCompletedArcAudit,
  assertNativeArcPublicationTarget,
  type NativeArcSummaryEnvelope,
} from '../../runtime/piDurable/nativeArcCompletion';
import { getDb } from '../../db/index';
import { bindGroundedBeatActions, sourceBeatOccurrences } from './groundedBeatOccurrences';
import { authorReferenceRead, resolveBoundedAuthorConstraint } from './authorReferenceRead';
import { checkCreativeFieldWriteAllowedForTrack } from './creativeFieldDualTrackGuard';
/**
 * Story 8.2 arc ledger tool handlers (design §2 / §5 / ADR-3).
 *
 * Mirrors promiseLedgerHandlers.ts (the creative-field bounded-write pattern) +
 * worldStateHandlers.ts (registry projectId resolution for the DERIVED summary
 * table). Neither write path touches disk directly:
 * - query_arc returns the curated arc_registry from project.yaml (parsed via
 *   local-bff loadProject — single source of truth, shell has no direct yaml
 *   dep), optional episodeId/arcRef filter + nearest-window cap
 *   (ARC_QUERY_BEAT_WINDOW=200 beats — million-word projects carry thousands of
 *   beats, the read side windows, design §7).
 * - arc_ledger_update receives a BOUNDED action enum (add_beat), projects the
 *   actions onto the current arc_registry via applyArcLedgerActions (pure code,
 *   shared-contracts arc-registry.ts), re-validates via arcRegistrySchema, and
 *   returns a `field_patch` metadata envelope with the full projected registry
 *   as `data` (action: 'set'). The UI surfaces the change in the patch-review
 *   flow; acceptance persists via syncField → fieldSyncBridge.onFieldEdited.
 *   autoApply=true (arc-emergence-node, mirror promise A1) bypasses PatchReview
 *   and lands directly via onFieldEdited(source:'agent') under withProjectLock.
 * - query_arc_summary reads closure_arc_summary (DERIVED arc-audit snapshots)
 *   via arcSummaryRepository, optional arcRef filter, default = latest row per
 *   arc (design §4). Never throws on bad rows — corrupt JSON is flagged
 *   corruptPayload (CR-E6 pattern).
 *
 * Trust-boundary defense (interface-contracts / data-flow spec): LLM output is
 * parsed via arcLedgerActionSchema before projection (close beats REQUIRE
 * grounding — enforced at the write schema, shared-contracts arc-registry.ts);
 * the projection is re-validated via arcRegistrySchema. corrupt-project guard
 * (mirror promiseLedgerHandlers): refuse to stage an incremental edit when the
 * on-disk field / whole project is corrupt — projecting onto a fresh empty
 * registry would `action:'set'`-overwrite real unreadable data.
 *
 * Read path uses DIRECT extraction + per-element safeParse (db-repository.md
 * Convention), NOT full-parent safeParse: arc_registry is LLM-authored with an
 * evolving beat shape — one bad beat entry is dropped (console.warn + keep the
 * good ones, mirror CR-4.1-07 / E5 per-element philosophy), it never renders
 * the whole field corrupt/unwritable. Envelope-level breakage (beats non-array)
 * IS corrupt — that is real unreadable data the update path must refuse.
 *
 * arc_registry is a creative field (project.yaml) — write-time LLM declarations
 * (advance/close beats), mirror promise_registry attribution. It is NOT a
 * closure_* derived table. Arc audit snapshots (ArcAuditResult) live in
 * closure_arc_summary (DERIVED), read via query_arc_summary.
 *
 * Crosses processes via the UNIFIED `toolExecution` channel (remoteToolProxy →
 * handleToolExecute → these handlers). NO dedicated IPC channel / preload /
 * OrisonDesktopApi entry — same unified-channel pattern as query_promise /
 * promise_ledger_update / query_world_*.
 *
 * Handlers NEVER throw on bad input (mirror promiseLedgerHandlers「never throws」
 * contract): a malformed param / missing project / repo failure degrades to a
 * friendly message so the agent runLoop turn never sees a rejection.
 *
 * version 注释（mirror promiseLedgerHandlers CR-O1）：in-data arc_registry.version/
 * updatedBy 是装饰字段——sync 真值是 field_metadata[field].version，由
 * fieldSyncBridge.onFieldEdited 落盘时 bump。projector 只管 beats（纯机械），不动
 * version/updatedBy（透传 current 的装饰值，落盘时 onFieldEdited 覆盖）。
 */
import path from 'node:path';
import { researchArchiveRead } from './researchArchiveRead';
import {
  ARC_QUERY_BEAT_WINDOW,
  applyArcLedgerActions,
  arcLedgerActionSchema,
  arcRegistrySchema,
  arcBeatSchema,
  isAdultOnlyAssetCard,
  queryArcRequestSchema,
  queryArcSummaryRequestSchema,
  recordArcAuditRequestSchema,
  type ArcAuditResult,
  type ArcBeat,
  type ArcLedgerAction,
  type ArcRegistry,
} from '@closure/shared-contracts';
import { getProject } from '../../db/projectRepository';
import { readLatestArcSummarySnapshot, upsertArcSummary } from '../../db/arcSummaryRepository';
import {
  arcSummaryHistoryProjection,
  arcSummaryQualification,
} from '../../db/arcSummaryQualification';
import { collectAdultProjectEpisodeIds } from '../../db/worldStateRepository';
import { resolveProjectWorkIdentity } from '../../fs/sourceObserver';
import { projectWriteKey, withProjectLock } from '../../fs/projectWriteLock';
import { getLogger } from '../../logger';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '../showcaseExecutionPolicy';
import { readCardSchemaOptionalSync } from './cardSchemaAndGraphHandlers';
import type { ToolHandler } from './types';
import { effectApplied } from './effectEvidence';
import { isRestrictedJsonRecord, pruneRestrictedJsonValue } from './restrictedBlockSanitizer';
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
    return {
      title: 'arc_ledger_update',
      output:
        `弧节拍更新被拒：操作格式无效（${reason}）。` +
        '可用操作为 add_beat（beat 必填：episodeId + episodeIndex + arcRef + arcKind[volume|line|growth|unit] + ' +
        'action[advance|close]；close 节拍须带正文引证；note 可选）。',
    };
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
    return {
      title: 'arc_ledger_update',
      output: arcTrackGuard.message!,
      isError: true,
      metadata: { ok: false, applied: false, reason: arcTrackGuard.reason },
    };
  }

  // ── autoApply 路径：emergence 自动落盘（mirror promise A1，经 withProjectLock 串行化 read-modify-write）──
  if (autoApply) {
    let writerStarted = false;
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
        if (!result.ok) {
          return { title: 'arc_ledger_update', output: result.message };
        }
        const registry = result.registry;
        // dynamic import local-bff（mirror readArcRegistry dynamic import 模式，避 shell 静态依赖）。
        const { onFieldEdited } = await import('../../sync');
        const native = await assertNativeChapterSourceCurrent(projectDir);
        const beforeDocument = readNativeChapterProjectDocumentWithSha(projectDir);
        const fresh = beforeDocument.doc;
        abort.throwIfAborted();
        writerStarted = true;
        native?.markEffectStarted();
        onFieldEdited(projectDir, 'arc_registry', registry, {
          source: 'agent',
          reason: '弧节拍登记（arc-emergence 写时声明，自动落盘非人决策）',
        });
        const afterDocument = readNativeChapterProjectDocumentWithSha(projectDir);
        const saved = afterDocument.doc;
        const mutation = nativeChapterCreativeMutations('arc_registry', fresh, saved, {
          before: beforeDocument,
          after: afterDocument,
        });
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
          // A2：onFieldEdited 同步落盘完成（throw 即落 catch graceful，不达此处）。
          ...effectApplied('arc_ledger_update:autoApply'),
        };
      });
    } catch (err) {
      // onFieldEdited throws on locked field（用户锁 arc_registry 拒自动改）/ save failure / parse fail →
      // graceful（emergence node 记 writeError 不破 chain）。
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[arc_registry] autoApply landing failed for ${projectDir}: ${reason}`);
      return {
        title: 'arc_ledger_update',
        output: `弧节拍自动生效失败：${reason}。${writerStarted ? '落盘结果无法确认，需先核对本次操作。' : '涌现登记的操作已产出但未落盘（链继续）。'}`,
        metadata: {
          ok: false,
          ...(writerStarted ? { nativeChapterSourceMutationUncertain: true } : {}),
        },
      };
    }
  }

  // ── leader PatchReview 路径（默认）：field_patch envelope → UI patch-review → syncField ──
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

/**
 * query_arc_summary：读物化弧审快照（closure_arc_summary，DERIVED——arc-audit-agent 大审/停滞专注审
 * 产物）。收窄 arcRef（缺省 = 每弧最新一行，含 closure/stagnation 两 kind 并列，design §4「查询侧取
 * 最新」）。目前仅供显式全书作者参考；`summaries` 保持为空，历史放入 `auditHistory`，
 * 不向 chain-start 反哺、arcSnapshot 或停滞审防重提供缺少完成输入证明的行。
 */
function formatArcSummaryResult(
  summaries: import('../../db/arcSummaryRepository').ArcSummaryRecord[],
  arcRef: string | undefined,
) {
  if (summaries.length === 0) {
    return {
      title: 'query_arc_summary',
      output: arcRef
        ? `弧「${arcRef}」尚无留存的弧审历史；完成输入尚未核实，不能据此判定已审或没有发现。`
        : '项目尚无留存的弧审历史；完成输入尚未核实，不能据此判定已审或没有发现。',
      metadata: { ok: true, ...arcSummaryHistoryProjection([]) },
    };
  }
  const lines = summaries.map((r) => {
    const flags = [
      r.qualification.status === 'current'
        ? '原生完成输入与当前物理来源已核验；语义仍待作者核实'
        : '未核实（缺少原生弧审完成输入证明；不能用作当前反哺或停滞审防重）',
      r.corruptPayload === true ? '⚠ result JSON 损坏' : '',
      r.result?.degraded === true ? '⚠ degraded（大审 parse 失败，findings 空非真无发现）' : '',
    ]
      .filter(Boolean)
      .join('，');
    const findingsCount =
      r.corruptPayload || r.result?.degraded ? '?' : String(r.result?.findings.length ?? 0);
    return (
      `- ${r.arcRef}〔${r.arcKind}/${r.auditKind}〕span #${r.fromEpisodeIndex}-#${r.toEpisodeIndex}` +
      ` — findings ${findingsCount}（≈${r.tokenEstimate} tokens${flags ? `；${flags}` : ''}）`
    );
  });
  return {
    title: `query_arc_summary history (${summaries.length})`,
    output: `## 弧审记录（来源资格逐项列明；语义仍待作者核实）\n${lines.join('\n')}`,
    metadata: { ok: true, ...arcSummaryHistoryProjection(summaries) },
  };
}

const queryArcSummaryHandlerReference = async (
  { params, projectDir, readContext }: Parameters<ToolHandler>[0],
  capture: (
    snapshot: ReturnType<typeof readLatestArcSummarySnapshot>,
    arcRef: string | undefined,
  ) => void,
) => {
  let arcRef: string | undefined;
  try {
    arcRef = queryArcSummaryRequestSchema.parse(params).arcRef;
  } catch (err) {
    return {
      title: 'query_arc_summary',
      output: `参数无效: ${err instanceof Error ? err.message : String(err)}`,
      metadata: { ok: false, reason: 'invalid_params' },
    };
  }

  // projectId 从 projectDir 解析（mirror query_chapter_summary / query_world_*，5 位 registry id）。
  const projectId = getProject(path.resolve(projectDir))?.projectId ?? null;
  if (!projectId) {
    return {
      title: 'query_arc_summary',
      output: '当前项目未注册到数据库，无法读取弧审摘要。',
      metadata: { ok: false, reason: 'project_not_registered' },
    };
  }

  try {
    const rawSnapshot = readLatestArcSummarySnapshot(projectId, arcRef);
    const constraint = resolveBoundedAuthorConstraint(projectDir, readContext);
    const allowAdult =
      !isShowcaseSandboxTarget({ projectDir }) &&
      resolveProjectEffectiveRatingTrack(projectDir, { readContext }).allowAdult;
    const adultEpisodeIds = allowAdult
      ? new Set<string>()
      : collectAdultProjectEpisodeIds(projectDir);
    let adultEpisodeIndices = new Set<number>();
    const allEpisodeIndices = new Set<number>();
    const adultCardIds = new Set<string>();
    if (!allowAdult) {
      try {
        const { loadProject } = await import('../../sync');
        const projectDoc = loadProject(projectDir) as Record<string, unknown> | null;
        if (projectDoc) {
          for (const rawEp of Array.isArray(projectDoc.episode_outlines)
            ? projectDoc.episode_outlines
            : []) {
            if (isPlainObject(rawEp) && typeof rawEp.index === 'number')
              allEpisodeIndices.add(rawEp.index);
          }
          adultEpisodeIndices = collectAdultEpisodeIndices(projectDoc, adultEpisodeIds);
          const cardSchema = readCardSchemaOptionalSync(projectDir);
          for (const rawCard of Array.isArray(projectDoc.asset_cards)
            ? projectDoc.asset_cards
            : []) {
            if (!isPlainObject(rawCard)) continue;
            const id = typeof rawCard.id === 'string' ? rawCard.id.trim() : '';
            if (
              id &&
              (isAdultOnlyAssetCard(rawCard, cardSchema) ||
                isRestrictedJsonRecord(rawCard, ADULT_PRUNE_OPTS))
            ) {
              adultCardIds.add(id);
            }
          }
        }
      } catch {
        /* ignore */
      }
    }
    const stripEntityPrefix = (id: string): string =>
      id.replace(/^(?:character|card|episode|entity):/i, '').trim();
    const adultTokens = [...adultEpisodeIds, ...adultCardIds].filter((t) => t.length > 0);
    const adultTokenRe =
      adultTokens.length > 0
        ? new RegExp(
            `(?:^|[^A-Za-z0-9_-])(?:${adultTokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?=$|[^A-Za-z0-9_-])`,
          )
        : null;
    const adultChapterLabelRe =
      adultEpisodeIndices.size > 0
        ? new RegExp(`第\\s*(?:${[...adultEpisodeIndices].join('|')})\\s*[章集回节]`)
        : null;
    const isSpanAllAdult = (fromIdx: number, toIdx: number): boolean => {
      if (adultEpisodeIndices.size === 0 || fromIdx > toIdx) return false;
      const inSpan: number[] = [];
      for (const idx of allEpisodeIndices) if (idx >= fromIdx && idx <= toIdx) inSpan.push(idx);
      if (inSpan.length > 0) return inSpan.every((idx) => adultEpisodeIndices.has(idx));
      for (let idx = fromIdx; idx <= toIdx; idx += 1)
        if (!adultEpisodeIndices.has(idx)) return false;
      return true;
    };
    const mentionsAdultText = (text: unknown): boolean =>
      typeof text === 'string' &&
      ((adultTokenRe !== null && adultTokenRe.test(text)) ||
        (adultChapterLabelRe !== null && adultChapterLabelRe.test(text)));
    const filterRecords = (records: typeof rawSnapshot.records) => {
      let next = records;
      if (constraint.bounded) {
        const ceiling = constraint.maxEpisodeIndex;
        next = ceiling === undefined ? [] : next.filter((r) => r.toEpisodeIndex <= ceiling);
      }
      if (!allowAdult) {
        next = next
          .filter((r) => {
            if (adultEpisodeIds.has(r.arcRef) || adultCardIds.has(stripEntityPrefix(r.arcRef)))
              return false;
            if (isSpanAllAdult(r.fromEpisodeIndex, r.toEpisodeIndex)) return false;
            if (
              r.result &&
              isRestrictedJsonRecord(
                r.result as unknown as Record<string, unknown>,
                ADULT_PRUNE_OPTS,
              )
            )
              return false;
            return true;
          })
          .map((r) => {
            if (!r.result) return r;
            const filteredFindings = Array.isArray(r.result.findings)
              ? r.result.findings.filter((f) => {
                  const rec = f as unknown as Record<string, unknown>;
                  if (isRestrictedJsonRecord(rec, ADULT_PRUNE_OPTS)) return false;
                  const entityId = typeof rec.entityId === 'string' ? rec.entityId.trim() : '';
                  const bareEntityId = stripEntityPrefix(entityId);
                  if (
                    entityId &&
                    (adultCardIds.has(entityId) ||
                      adultCardIds.has(bareEntityId) ||
                      adultEpisodeIds.has(entityId) ||
                      adultEpisodeIds.has(bareEntityId))
                  )
                    return false;
                  const ep = typeof rec.episodeId === 'string' ? rec.episodeId : '';
                  if (ep && adultEpisodeIds.has(ep)) return false;
                  const eps = Array.isArray(rec.episodeIds)
                    ? rec.episodeIds.filter((v): v is string => typeof v === 'string')
                    : [];
                  if (eps.some((id) => adultEpisodeIds.has(id))) return false;
                  if (
                    mentionsAdultText(rec.location) ||
                    mentionsAdultText(rec.quote) ||
                    mentionsAdultText(rec.explanation) ||
                    mentionsAdultText(rec.entityLabel)
                  )
                    return false;
                  return true;
                })
              : r.result.findings;
            const nextSummary = r.result.arcSummary
              ? {
                  ...r.result.arcSummary,
                  characterArcs: (r.result.arcSummary.characterArcs ?? []).filter((c) => {
                    const cid = stripEntityPrefix(c.characterId);
                    return (
                      !adultCardIds.has(c.characterId) &&
                      !adultCardIds.has(cid) &&
                      !mentionsAdultText(c.summary)
                    );
                  }),
                  lineSections: (r.result.arcSummary.lineSections ?? []).filter(
                    (l) =>
                      !adultEpisodeIds.has(l.lineId) &&
                      !adultCardIds.has(stripEntityPrefix(l.lineId)) &&
                      !mentionsAdultText(l.summary),
                  ),
                  openThreads: (r.result.arcSummary.openThreads ?? []).filter(
                    (t) => !mentionsAdultText(t),
                  ),
                }
              : undefined;
            return {
              ...r,
              result: pruneRestrictedJsonValue(
                {
                  ...r.result,
                  findings: filteredFindings,
                  ...(nextSummary ? { arcSummary: nextSummary } : {}),
                },
                ADULT_PRUNE_OPTS,
              ),
            };
          });
      }
      return next;
    };
    const snapshot =
      constraint.bounded || !allowAdult
        ? {
            records: filterRecords(rawSnapshot.records),
            revalidate: () => filterRecords(rawSnapshot.revalidate()),
          }
        : rawSnapshot;
    capture(snapshot, arcRef);
    return formatArcSummaryResult(snapshot.records, arcRef);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg, projectId }, 'query_arc_summary failed');
    return {
      title: 'query_arc_summary',
      output: `弧审摘要查询失败: ${msg}`,
      metadata: { ok: false, reason: 'list_failed', error: msg },
    };
  }
};

/**
 * record_arc_audit：arc-audit-agent 产物（ArcAuditResult）upsert closure_arc_summary DERIVED 表（Story 8.2
 * Step 4，write_chapter post-settle 程序化调用——关口大审/停滞专注审收尾，非 LLM 直接调）。autoApply 语义
 * （无人审：DERIVED 快照可 drop 重跑重建，mirror materialize_chapter_summary 链内写工具定位）。
 *
 * Trust-boundary：recordArcAuditRequestSchema parse（result 内嵌 arcAuditResultSchema 校验）+ 机械字段
 * 一致性 belt（result.arcKind 与 auditKind 匹配——closure 审 = volume | unit 弧 / stagnation 审 = line | growth 弧
 * 〔终审 F2 修：growth 停滞弧诚实标注，不再错标 line；Wave 8 P0-08：unit 单元弧闭合轻量专注审〕。不一致拒收防 caller 混列）。tokenEstimate 机械估算
 * （JSON 长度 / 4，mirror closure_chapter_summary 观测口径）。普通错误返诊断；取消继续向上传播。
 * `ok` 仅表示历史记录写入成功，`qualified:false` 明示未证明弧审的完成输入或当前来源资格。
 */
export const recordArcAuditHandler: ToolHandler = async ({ params, projectDir, abort }) => {
  abort.throwIfAborted();
  let parsed: {
    auditKind: 'closure' | 'stagnation';
    result: ArcAuditResult;
    nativeCompletedInput?: import('@closure/shared-contracts').PiNativeCompletedArcAuditLocator;
  };
  try {
    parsed = recordArcAuditRequestSchema.parse(params);
  } catch (err) {
    return {
      title: 'record_arc_audit',
      output: `参数无效: ${err instanceof Error ? err.message : String(err)}`,
      metadata: { ok: false, reason: 'invalid_params' },
    };
  }
  const { auditKind, result } = parsed;
  if (result.span.fromEpisodeIndex > result.span.toEpisodeIndex) {
    return {
      title: 'record_arc_audit',
      output: '弧审记录被拒：章区间起点晚于终点。',
      metadata: { ok: false, reason: 'invalid_span' },
    };
  }

  // 机械字段 belt：arcKind 与 auditKind 匹配（closure 审 = volume|unit 弧 / stagnation 审 = line|growth 弧）。
  if (
    (auditKind === 'closure' && result.arcKind !== 'volume' && result.arcKind !== 'unit') ||
    (auditKind === 'stagnation' && result.arcKind !== 'line' && result.arcKind !== 'growth')
  ) {
    return {
      title: 'record_arc_audit',
      output: `弧审记录被拒：auditKind=${auditKind} 与 result.arcKind=${result.arcKind} 不匹配（closure 审对应 volume|unit 弧 / stagnation 审对应 line|growth 弧）。`,
      metadata: { ok: false, reason: 'kind_mismatch' },
    };
  }

  const projectId = getProject(path.resolve(projectDir))?.projectId ?? null;
  if (!projectId) {
    return {
      title: 'record_arc_audit',
      output: '当前项目未注册到数据库，无法记录弧审摘要。',
      metadata: { ok: false, reason: 'project_not_registered' },
    };
  }

  try {
    // Recording-time source checks are NOT the original audit's input basis.
    // Preserve output as history until the native owner can reopen its actual
    // completed input, original recipe and complete delivered source closure.
    const work = resolveProjectWorkIdentity(projectDir);
    if (!work.ok || work.identity.registryId !== projectId)
      throw new Error('arc-audit-work-unavailable');
    const rootKey = projectWriteKey(projectDir);
    const snapshot = readNativeChapterProjectDocumentWithSha(projectDir);
    if ((snapshot.doc.meta as { id?: unknown } | undefined)?.id !== work.identity.workId)
      throw new Error('arc-audit-work-changed');
    const native = await assertNativeChapterSourceCurrent(projectDir);
    abort.throwIfAborted();
    return await withProjectLock(projectDir, async () => {
      abort.throwIfAborted();
      await native?.assertCurrent();
      abort.throwIfAborted();
      const currentWork = resolveProjectWorkIdentity(projectDir);
      const registration = getProject(path.resolve(projectDir));
      if (
        !currentWork.ok ||
        currentWork.identity.registryId !== projectId ||
        currentWork.identity.workId !== work.identity.workId ||
        registration?.projectId !== projectId ||
        registration.deletedAt ||
        registration.identityBackfillPending ||
        projectWriteKey(projectDir) !== rootKey
      )
        throw new Error('arc-audit-work-changed');
      const currentSnapshot = readNativeChapterProjectDocumentWithSha(projectDir);
      if (
        (currentSnapshot.doc.meta as { id?: unknown } | undefined)?.id !== work.identity.workId ||
        JSON.stringify(currentSnapshot.source) !== JSON.stringify(snapshot.source)
      )
        throw new Error('arc-audit-recording-source-changed');
      abort.throwIfAborted();
      if (parsed.nativeCompletedInput !== undefined) {
        if (!native || native.toolId !== 'record_arc_audit')
          throw new Error('native-arc-publication-original-occurrence-required');
        const locator = parsed.nativeCompletedInput;
        let publication!: ReturnType<typeof readNativeCompletedArcAudit>;
        getDb().transaction(() => {
          abort.throwIfAborted();
          publication = readNativeCompletedArcAudit(locator);
          assertNativeArcPublicationTarget(publication, parsed);
          if (
            publication.auditKind !== auditKind ||
            publication.witness.recipe.work.registryId !== projectId
          )
            throw new Error('native-arc-publication-owner');
          const envelope: NativeArcSummaryEnvelope = {
            kind: 'native-arc-audit',
            version: 1,
            result: publication.result,
            witness: publication.witness,
            witnessSha256: publication.witnessSha256,
          };
          const actual = publication.result;
          upsertArcSummary(projectId, {
            arcRef: actual.arcRef,
            arcKind: actual.arcKind,
            auditKind,
            fromEpisodeIndex: actual.span.fromEpisodeIndex,
            toEpisodeIndex: actual.span.toEpisodeIndex,
            result: actual,
            nativeEnvelope: envelope,
            tokenEstimate: Math.ceil(JSON.stringify(actual).length / 4),
          });
          abort.throwIfAborted();
          const final = readNativeCompletedArcAudit(locator);
          if (final.witnessSha256 !== publication.witnessSha256)
            throw new Error('native-arc-publication-final-bookend');
          if (projectWriteKey(projectDir) !== rootKey)
            throw new Error('native-arc-publication-root-changed');
        })();
        const nativeArcPublication = {
          kind: 'native-arc-audit',
          witnessSha256: publication.witnessSha256,
          arcRef: publication.result.arcRef,
          auditKind,
        };
        const evidence = {
          kind: 'native-arc-audit-publication',
          version: 1,
          operation: native.operation,
          occurrenceKey: native.occurrenceKey,
          toolId: native.toolId,
          paramsHash: native.paramsHash,
          manifestRevision: native.manifestRevision,
          publication: nativeArcPublication,
        };
        return {
          title: 'record_arc_audit',
          output: '弧审已由原始原生完成输入和完整物理来源核验并发布；不代表语义事实或写入授权。',
          metadata: {
            ok: true,
            recorded: true,
            qualified: true,
            arcRef: publication.result.arcRef,
            auditKind,
            nativeArcPublication,
            nativeLeafDisposition: { status: 'confirmed', evidence },
          },
        };
      }
      upsertArcSummary(projectId, {
        arcRef: result.arcRef,
        arcKind: result.arcKind,
        auditKind,
        fromEpisodeIndex: result.span.fromEpisodeIndex,
        toEpisodeIndex: result.span.toEpisodeIndex,
        result,
        tokenEstimate: Math.ceil(JSON.stringify(result).length / 4),
      });
      return {
        title: 'record_arc_audit',
        output: `弧审历史已留存（${result.arcRef}〔${result.arcKind}/${auditKind}〕span #${result.span.fromEpisodeIndex}-#${result.span.toEpisodeIndex}）。本次缺少原生完成输入证明，未核实来源资格，不能据此宣称通读完成或用于当前反哺。`,
        metadata: {
          ok: true,
          recorded: true,
          qualified: false,
          arcRef: result.arcRef,
          auditKind,
          findingsCount: result.findings.length,
          qualification: arcSummaryQualification({ result }),
        },
      };
    });
  } catch (err) {
    abort.throwIfAborted();
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg, projectId, arcRef: result.arcRef }, 'record_arc_audit failed');
    return {
      title: 'record_arc_audit',
      output: `弧审摘要记录失败: ${msg}`,
      metadata: { ok: false, reason: 'upsert_failed', error: msg },
    };
  }
};

const queryArcAuthorReference = authorReferenceRead('query_arc', queryArcHandlerReference);
const queryArcOccurrences = sourceBeatOccurrences('query_arc', 'arc_registry');
export const queryArcHandler: ToolHandler = (ctx) =>
  ctx.params.projection === 'source-occurrences'
    ? queryArcOccurrences(ctx)
    : queryArcAuthorReference(ctx);

export const queryArcSummaryHandler: ToolHandler = async (ctx) => {
  const captured: {
    snapshot?: ReturnType<typeof readLatestArcSummarySnapshot>;
    arcRef?: string;
    originalOutput: string;
  } = { originalOutput: '' };
  const result = await authorReferenceRead('query_arc_summary', async (input) => {
    const value = await queryArcSummaryHandlerReference(input, (current, ref) => {
      captured.snapshot = current;
      captured.arcRef = ref;
    });
    captured.originalOutput = value.output;
    return value;
  })(ctx);
  if (!captured.snapshot || result.metadata?.ok !== true) return result;
  ctx.abort.throwIfAborted();
  // The author-reference gate awaited above tracks YAML, not Arc chapter bytes.
  // Reopen these exact original row witnesses synchronously after its last await.
  const current = formatArcSummaryResult(captured.snapshot.revalidate(), captured.arcRef);
  const response = {
    ...result,
    output:
      result.output.slice(0, result.output.length - captured.originalOutput.length) +
      current.output,
    metadata: { ...result.metadata, ...current.metadata },
  };
  const records = captured.snapshot.records;
  if (records.some((record) => record.qualification.status !== 'current')) return response;
  const snapshot = captured.snapshot;
  return researchArchiveRead(
    ctx,
    'query_arc_summary',
    response,
    'native-completed-arc-query:v1',
    { records },
    () => {
      const latest = snapshot.revalidate();
      if (JSON.stringify(latest) !== JSON.stringify(records))
        throw new Error('archive-arc-source-changed');
    },
  );
};
