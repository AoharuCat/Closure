import { bindGroundedBeatActions, sourceBeatOccurrences } from './groundedBeatOccurrences';
import { authorReferenceRead, resolveBoundedAuthorConstraint } from './authorReferenceRead';
import { checkCreativeFieldWriteAllowedForTrack } from './creativeFieldDualTrackGuard';
import { readPackageBPromiseProgress } from '../../narrativeTime/packageBPromiseProgress';
/**
 * Story 6.5 Promise ledger tool handlers (ADR-3 / ADR-14 / design §2 / §5 方案 C).
 *
 * Mirrors infoReleaseHandlers.ts (the creative-field write pattern). Neither
 * writes to disk directly:
 * - query_promise returns the curated promise_registry from project.yaml
 *   (parsed via local-bff loadProject — single source of truth, shell has no
 *   direct yaml dep), optional sceneId/episodeId filter (beats carry sceneRef).
 * - promise_ledger_update receives a BOUNDED action enum (add_promise /
 *   add_beat / update_beat / remove_promise / remove_beat), projects the actions
 *   onto the current promise_registry via applyPromiseActions (pure code,
 *   shared-contracts), re-validates via promiseRegistrySchema, and returns a
 *   `field_patch` metadata envelope with the full projected registry as `data`
 *   (action: 'set'). The UI surfaces the change in the patch-review flow;
 *   acceptance persists via syncField → fieldSyncBridge.onFieldEdited (version
 *   bump + stale propagate).
 *
 * Trust-boundary defense (interface-contracts / data-flow spec): LLM output is
 * parsed via promiseActionSchema before projection; the projection is re-
 * validated via promiseRegistrySchema. An invalid action shape / invalid
 * projection is surfaced to the LLM rather than persisted. corrupt-project guard
 * (mirror sceneGraphReadHandler / infoReleaseHandlers): refuse to stage an
 * incremental edit when the on-disk field / whole project is corrupt —
 * projecting onto a fresh empty registry would `action:'set'`-overwrite real
 * unreadable data (cross-field pollution).
 *
 * Promise ledger is a creative field (project.yaml promise_registry) that spans
 * BOTH tracks (design §5 方案 C / NeuroBook PromiseBeat planned/factual dual
 * state): target-track = the Promise debt itself + planned beats (author /
 * Director intent); actual-track = factual beats (prose-actual after Scene
 * written). It is NOT a closure_* derived table. Emergence registration is
 * driven by the actual track (promise-emergence-node, Phase D) but persisted
 * here as creative field — mirror InfoReleaseMap 「LLM 写入并对它负责」 mode.
 *
 * Crosses processes via the UNIFIED `toolExecution` channel (remoteToolProxy →
 * handleToolExecute → these handlers). NO dedicated IPC channel / preload /
 * OrisonDesktopApi entry — same unified-channel pattern as scene_graph_* /
 * info_release_map_* / query_world_*.
 *
 * Handlers NEVER throw on bad input (mirror worldStateHandlers / sceneGraph /
 * infoReleaseHandlers 「never throws」 contract): a malformed param / missing
 * project / repo failure degrades to a friendly message so the agent runLoop
 * turn never sees a rejection.
 *
 * version 注释（mirror infoReleaseHandlers :159-161 + 6.1 CR-O1）：in-data
 * promise_registry.version/updatedBy 是装饰字段——sync 真值是
 * field_metadata[field].version，由 fieldSyncBridge.onFieldEdited 落盘时 bump。
 * projector 只管 promises/beats（纯机械），不动 version/updatedBy（透传 current
 * 的装饰值，落盘时 onFieldEdited 覆盖）。
 *
 * ⚠ snapshot fetch（fetchPromiseLedgerSnapshotForIpc）不在本 Phase（归 Phase D：
 * Reader-Audit 接入时判断 chapter-chain artifact 流是否已覆盖，design §8.1）。
 * 本文件只做写/读 handler + toolExecution 注册。
 */
import type { ToolHandler } from './types';
import {
  applyPromiseLifecycleActions,
  promiseLifecycleActionSchema,
  sceneGraphSchema,
  episodeOutlineSchema,
  promiseRegistrySchema,
  type PromiseLifecycleAction,
  type PromiseRegistry,
} from '@closure/shared-contracts';
import { collectAdultProjectEpisodeIds } from '../../db/worldStateRepository';
import { withProjectLock } from '../../fs/projectWriteLock';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '../showcaseExecutionPolicy';
import { effectApplied } from './effectEvidence';
import { applyNativeCreativeField } from './nativeCreativeFieldApply';
import { isRestrictedJsonRecord, pruneRestrictedJsonValue } from './restrictedBlockSanitizer';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterCreativeMutations,
  readNativeChapterProjectDocumentWithSha,
} from '../../runtime/nativeChapterSourceReceipt';

const ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

type PromiseReadResult =
  | { status: 'absent'; registry: PromiseRegistry; doc: Record<string, unknown> }
  | { status: 'ok'; registry: PromiseRegistry; doc: Record<string, unknown> }
  | { status: 'corrupt'; reason: string };

async function readPromiseRegistry(projectDir: string): Promise<PromiseReadResult> {
  let doc: Record<string, unknown> | null;
  try {
    const { loadProject } = await import('../../sync');
    doc = loadProject(projectDir) as Record<string, unknown> | null;
  } catch (err) {
    // loadProject normally catches + returns null; a throw here is unexpected.
    // Treat as corrupt so we don't silently overwrite via a fresh-registry projection.
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[promise_registry] loadProject threw for ${projectDir}: ${reason}`);
    return { status: 'corrupt', reason: `项目设定文件加载失败：${reason}` };
  }

  // loadProject null = whole project document judged corrupt/missing. Must NOT
  // treat promise_registry as absent-empty here: the update handler would project
  // onto a fresh registry and `action:'set'` would overwrite real (unreadable)
  // data on the next save (cross-field pollution). Refuse + surface.
  if (doc === null) {
    return {
      status: 'corrupt',
      reason: '项目设定文件无法读取（可能损坏或缺失）；为安全起见拒绝暂存 Promise 台账的增量编辑',
    };
  }

  const raw = doc.promise_registry;
  if (raw == null) {
    return { status: 'absent', registry: promiseRegistrySchema.parse({}), doc };
  }

  try {
    return { status: 'ok', registry: promiseRegistrySchema.parse(raw), doc };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(
      `[promise_registry] promise_registry field exists but is schema-invalid in ${projectDir}: ${reason}`,
    );
    return { status: 'corrupt', reason: `Promise 台账字段数据校验失败：${reason}` };
  }
}

/** 非空 string 归一（undefined/null/空串/非 string → undefined）。 */
function optionalNonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

const queryPromiseHandlerReference: ToolHandler = async ({ params, projectDir, readContext }) => {
  const sceneId = optionalNonEmptyString(params.sceneId);
  const episodeId = optionalNonEmptyString(params.episodeId);

  const result = await readPromiseRegistry(projectDir);
  if (result.status === 'corrupt') {
    return {
      title: 'query_promise',
      output: `Promise 台账无法读取：${result.reason}`,
    };
  }
  const constraint = resolveBoundedAuthorConstraint(projectDir, readContext);
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir }) &&
    resolveProjectEffectiveRatingTrack(projectDir, { readContext }).allowAdult;
  const adultEpisodeIds = allowAdult
    ? new Set<string>()
    : collectAdultProjectEpisodeIds(projectDir);
  const adultSceneIds = new Set<string>();
  const sceneAnchors = new Map<string, string[]>();
  const rawSg = result.doc.scene_graph as { nodes?: unknown[] } | undefined;
  for (const rawNode of Array.isArray(rawSg?.nodes) ? rawSg.nodes : []) {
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
    sceneAnchors.set(id, anchors);
    if (
      !allowAdult &&
      (anchors.some((ep) => adultEpisodeIds.has(ep)) ||
        isRestrictedJsonRecord(node, ADULT_PRUNE_OPTS))
    ) {
      adultSceneIds.add(id);
    }
  }

  let promises = result.registry.promises;
  let beats = result.registry.beats;
  let arrangements = result.registry.arrangements ?? [];
  const allWithTimeline = new Set([
    ...beats.map((b) => b.promiseId),
    ...arrangements.map((a) => a.promiseId),
  ]);

  if (!allowAdult) {
    beats = beats
      .filter(
        (b) =>
          !(b.episodeId && adultEpisodeIds.has(b.episodeId)) &&
          !adultSceneIds.has(b.sceneRef) &&
          !isRestrictedJsonRecord(b as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS),
      )
      .map((b) => pruneRestrictedJsonValue(b, ADULT_PRUNE_OPTS));
    arrangements = arrangements
      .filter(
        (a) =>
          !adultEpisodeIds.has(a.episodeId) &&
          !(a.sceneRef && adultSceneIds.has(a.sceneRef)) &&
          !isRestrictedJsonRecord(a as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS),
      )
      .map((a) => pruneRestrictedJsonValue(a, ADULT_PRUNE_OPTS));
    const adultSafeIds = new Set([...beats, ...arrangements].map((b) => b.promiseId));
    promises = promises
      .filter((p) => {
        if (isRestrictedJsonRecord(p as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS))
          return false;
        if (p.deadlineEpisodeId && adultEpisodeIds.has(p.deadlineEpisodeId)) return false;
        if (p.resolvedChapter && adultEpisodeIds.has(p.resolvedChapter)) return false;
        if (allWithTimeline.has(p.id) && !adultSafeIds.has(p.id)) return false;
        return true;
      })
      .map((p) => pruneRestrictedJsonValue(p, ADULT_PRUNE_OPTS));
  }

  if (constraint.bounded) {
    beats = beats.filter((b) => {
      if (b.episodeId !== undefined) return constraint.allowedEpisodeIds.has(b.episodeId);
      const anchors = sceneAnchors.get(b.sceneRef);
      return (
        anchors === undefined ||
        (anchors.length > 0 && anchors.every((ep) => constraint.allowedEpisodeIds.has(ep)))
      );
    });
    arrangements = arrangements.filter((a) => constraint.allowedEpisodeIds.has(a.episodeId));
    const visibleIds = new Set([...beats, ...arrangements].map((b) => b.promiseId));
    promises = promises.filter((p) => !allWithTimeline.has(p.id) || visibleIds.has(p.id));
  }

  if (sceneId || episodeId) {
    const filteredBeats = beats.filter((b) => {
      if (sceneId !== undefined && b.sceneRef !== sceneId) return false;
      if (episodeId !== undefined && b.episodeId !== episodeId) return false;
      return true;
    });
    // 子集自洽：只返回命中的 beat 所属的 promise（无 beat 的 promise 不挂具体场，
    // 不属于某 scene/episode 的「活跃 Promise」，filter 时排除）。
    arrangements = arrangements.filter(
      (row) =>
        (!episodeId || row.episodeId === episodeId) && (!sceneId || row.sceneRef === sceneId),
    );
    const ownerIds = new Set([...filteredBeats, ...arrangements].map((b) => b.promiseId));
    promises = promises.filter((p) => ownerIds.has(p.id));
    beats = filteredBeats;
  }

  if (promises.length === 0 && beats.length === 0) {
    const filterDesc = [
      sceneId ? `sceneId=${sceneId}` : '',
      episodeId ? `episodeId=${episodeId}` : '',
    ]
      .filter(Boolean)
      .join(' / ');
    return {
      title: 'query_promise',
      output: filterDesc
        ? `未找到匹配的 Promise（filter: ${filterDesc}）。`
        : '项目尚未登记 Promise（promise_registry 为空）。',
      metadata: {
        ok: true,
        promiseCount: 0,
        beatCount: 0,
        promises: [],
        beats: [],
        arrangements: [],
        interpretation: 'author-intent',
      },
    };
  }
  return {
    title: `query_promise (${promises.length} promise(s), ${beats.length} beat(s))`,
    output: JSON.stringify(
      { interpretation: 'author-intent', promises, beats, arrangements },
      null,
      2,
    ),
    metadata: {
      ok: true,
      promiseCount: promises.length,
      beatCount: beats.length,
      promises,
      beats,
      arrangements,
      interpretation: 'author-intent',
    },
  };
};

/**
 * 投影 Promise actions 到当前 registry → schema-validated full registry（trust-boundary：parse → project →
 * re-validate）。read+project+validate 单源 helper，leader PatchReview 路径 + emergence autoApply 路径共用。
 *
 * - corrupt on-disk registry（或整文档 corrupt）→ 拒绝（不投影到 fresh registry 致 action:'set' overwrite）。
 * - projected schema-invalid（projector drift / 坏 entry）→ 拒绝（belt-and-suspenders，trust-boundary defense）。
 */
async function computeProjectedRegistry(
  projectDir: string,
  actions: PromiseLifecycleAction[],
): Promise<{ ok: true; registry: PromiseRegistry } | { ok: false; message: string }> {
  // Project actions onto the current registry → full projected registry (mirror
  // sceneGraphUpdateHandler / infoReleaseMapUpdateHandler). CR-corrupt: refuse
  // to stage an incremental edit when the on-disk promise_registry is corrupt
  // (or the whole project failed to load) — projecting onto a fresh empty
  // registry would `action:'set'`-overwrite real unreadable data. absent (legit
  // empty / new project) is the only case where a fresh registry is correct.
  const readResult = await readPromiseRegistry(projectDir);
  if (readResult.status === 'corrupt') {
    return {
      ok: false,
      message: `Promise 台账更新被拒：${readResult.reason}。请先在项目设定文件中修复或移除损坏的 promise_registry，再重新提交增量编辑。`,
    };
  }
  const current = readResult.registry; // 'absent' -> fresh empty registry; 'ok' -> loaded registry

  // Resolve authored targets from the same current document inside the write lock.
  // Legacy subject/beat edits do not need a scene structure.
  const needsStructure = actions.some((action) => action.type === 'set_arrangement' && action.next);
  const doc = needsStructure ? readNativeChapterProjectDocumentWithSha(projectDir).doc : {};
  const projected = applyPromiseLifecycleActions(current, actions, {
    graph: sceneGraphSchema.parse(needsStructure ? (doc.scene_graph ?? {}) : {}),
    episodes:
      needsStructure && Array.isArray(doc.episode_outlines)
        ? doc.episode_outlines.map((row) => episodeOutlineSchema.parse(row))
        : [],
  });

  // Trust-boundary defense: re-validate the projection. applyPromiseActions is
  // pure mechanical by-id + natural-key beat merge, but a malformed entry (e.g.
  // add_promise carrying a promise missing required summary would already fail
  // promiseActionSchema.parse above). The safeParse here is belt-and-suspenders
  // + guards against future projector drift.
  const validated = promiseRegistrySchema.safeParse(projected);
  if (!validated.success) {
    return {
      ok: false,
      message: `Promise 台账更新被拒：投影后的台账数据校验失败（${validated.error.message}）。Promise 须完整（id + title + summary），节拍须完整（promiseId + sceneRef + kind）。`,
    };
  }
  return { ok: true, registry: validated.data };
}

/**
 * promise_ledger_update：bounded action enum（add_promise/add_beat/update_beat/remove_promise/
 * remove_beat）→ 纯代码投影 full registry。**两种落盘模式**（A1 fix / design §3.3）：
 *
 * 1. **autoApply=true（emergence 自动落盘）**：emergence 是自动链段节点（LLM 从 gap 涌现，非人决策），
 *    mirror 6.6 world-state 自动写 closure_world_patch（不经 PatchReview）。Promise 是实际轨（factual beats），
 *    应自动落盘 creative field。handler **直接调** local-bff `onFieldEdited(source:'agent')` 写盘（version bump
 *    + markStaleFields + projectDocumentSchema.parse + saveProject，mirror 用户编辑流但 source='agent'），
 *    经 withProjectLock 串行化（防并发编辑丢更新，mirror fieldSyncIpc / closureChainIpc accept 路径）。
 *    返 `{ok, applied:true, promiseCount, beatCount}` metadata（非 field_patch envelope）。onFieldEdited throw
 *    （locked field / save fail）→ graceful error 返（emergence 记 writeError 不破 chain，mirror node graceful）。
 *
 * 2. **autoApply 缺省/false（leader PatchReview 路径）**：返 `{type:'field_patch', field:'promise_registry',
 *    action:'set', data: fullRegistry}` envelope（当前既有行为）。field_patch → UI patch-review → syncField →
 *    onFieldEdited（source='user'）落盘 + version bump。leader / Director authoring Promise 走此路径。
 *
 * LLM 经此工具登记/推进 Promise（AC「涌现登记由实际轨提取驱动 + Promise ledger 创意字段写入」）。
 * **sync version**（field_metadata[field].version）由 fieldSyncBridge.onFieldEdited 落盘时 bump
 * （sync 真值）；in-data promise_registry.version/updatedBy 为既有装饰字段（mirror foreshadow_registry +
 * InfoReleaseMap，非 sync 真值——CR-O1）。projector 只管 promises/beats（纯机械 by-id + 自然键 beat 归并）。
 *
 * 🔑 A1（CR-A1 critical，block AC2）：原实现 emergence 走 field_patch envelope，但 summarizeRunSnapshot 不提
 * promise_emergence / write_chapter metadata 只记 chapter_candidate field_patch / UI WRITE_TOOLS 不含
 * promise_ledger_update → emergence 产的 Promise 永不落盘（feature 无效 + AC2 违反）。autoApply 模式绕开
 * PatchReview 直接落盘，emergence 自动画上闭环（mirror 6.6 world-state 自动写）。
 */
export const promiseLedgerUpdateHandler: ToolHandler = async (ctx) => {
  const { params, projectDir, abort } = ctx;
  const rawActions = (params as { actions?: unknown }).actions;
  let actionList: unknown[] = [];
  if (Array.isArray(rawActions)) {
    actionList = rawActions;
  } else if (typeof rawActions === 'string' && rawActions.trim().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(rawActions.trim());
      if (Array.isArray(parsed)) actionList = parsed;
    } catch {
      // Leave invalid strings to empty/parse handling.
    }
  }
  // A1：emergence node 调时传 autoApply:true → 自动落盘 creative field（绕开 PatchReview）。
  // leader / Director 调缺省 false → field_patch envelope 走 UI patch-review。
  const autoApply = (params as { autoApply?: unknown }).autoApply === true;

  // Trust-boundary: parse each action through the discriminated-union schema.
  // An invalid action shape is surfaced to the LLM via the tool output rather
  // than silently dropping or persisting a malformed registry.
  let actions: PromiseLifecycleAction[];
  try {
    actions = (
      await bindGroundedBeatActions({ projectDir, abort }, actionList, undefined, false)
    ).map((a) => promiseLifecycleActionSchema.parse(a));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      title: 'promise_ledger_update',
      output:
        `Promise 台账更新被拒：操作格式无效（${reason}）。` +
        '可用操作为 add_promise（promise 必填：id + title + summary；firstBeat 可选）/ ' +
        'add_beat（beat：promiseId + sceneRef + kind）/ update_beat（beatId + patch）/ ' +
        'remove_promise（promiseId）/ remove_beat（beatId）。',
      ...(autoApply ? { isError: true } : {}),
    };
  }

  const authorIntent = actions.some(
    (action) => action.type === 'set_arrangement' || action.type === 'author_control',
  );
  let docForTrack: Record<string, unknown> | null = null;
  try {
    const { loadProject } = await import('../../sync');
    docForTrack = (loadProject(projectDir) as Record<string, unknown> | null) ?? null;
  } catch {
    docForTrack = null;
  }
  const promiseTargetIds = actions.flatMap((a) => {
    const rec = a as unknown as Record<string, unknown>;
    const ids: string[] = [];
    for (const k of ['promiseId', 'beatId', 'sceneRef', 'episodeId']) {
      if (typeof rec[k] === 'string' && rec[k]) ids.push(rec[k] as string);
    }
    if (
      rec.promise &&
      typeof rec.promise === 'object' &&
      typeof (rec.promise as { id?: unknown }).id === 'string'
    ) {
      ids.push(String((rec.promise as { id: string }).id));
    }
    if (rec.beat && typeof rec.beat === 'object') {
      const b = rec.beat as Record<string, unknown>;
      if (typeof b.promiseId === 'string') ids.push(b.promiseId);
      if (typeof b.sceneRef === 'string') ids.push(b.sceneRef);
      if (typeof b.episodeId === 'string') ids.push(b.episodeId);
    }
    return ids;
  });
  const promiseTrackGuard = checkCreativeFieldWriteAllowedForTrack({
    projectDir,
    doc: docForTrack,
    payload: {
      actions,
      fulfilledPromises: (params as { fulfilledPromises?: unknown }).fulfilledPromises,
    },
    readContext: ctx.readContext,
    targetIds: promiseTargetIds,
    fieldLabel: 'promise_ledger_update',
  });
  if (!promiseTrackGuard.allowed) {
    return {
      title: 'promise_ledger_update',
      output: promiseTrackGuard.message!,
      isError: true,
      metadata: { ok: false, applied: false, reason: promiseTrackGuard.reason },
    };
  }
  if (!autoApply && authorIntent) {
    return {
      title: 'promise_ledger_update',
      output: 'Promise 计划与作者控制需要原生授权执行，不能作为字段补丁提交。',
      metadata: { ok: false, reason: 'native-effect-required' },
    };
  }

  if (autoApply && authorIntent) {
    // The existing native adapter owns author permission, exact operands, target
    // scope, current source, project lock, receipt and final observations.
    return applyNativeCreativeField(ctx, 'promise_ledger_update', async () => {
      actions = (await bindGroundedBeatActions(ctx, actions, params.groundingSource, true)).map(
        (action) => promiseLifecycleActionSchema.parse(action),
      );
      const result = await computeProjectedRegistry(projectDir, actions);
      if (!result.ok) return { ok: false, output: result.message };
      return {
        ok: true,
        data: result.registry,
        output: 'Promise 作者计划与控制已生效。',
        metadata: {
          promiseCount: result.registry.promises.length,
          arrangementCount: result.registry.arrangements?.length ?? 0,
        },
      };
    });
  }

  // ── autoApply 路径：emergence 自动落盘（mirror 6.6 world-state 自动写 closure_world_patch）──
  // 经 withProjectLock 串行化 read-modify-write（read + project + onFieldEdited 一原子单元，防并发编辑丢更新）。
  // onFieldEdited 内部 loadProject→mutate→save（source='agent'）；lock 保证 read 与 onFieldEdited 内 read 间无并发写。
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
        ).map((a) => promiseLifecycleActionSchema.parse(a));
        const result = await computeProjectedRegistry(projectDir, actions);
        if (!result.ok) {
          return { title: 'promise_ledger_update', output: result.message, isError: true };
        }
        let registry = result.registry;
        const rawFulfilled = (params as { fulfilledPromises?: unknown }).fulfilledPromises;
        if (Array.isArray(rawFulfilled) && rawFulfilled.length > 0) {
          const fulfilledByPromiseId = new Map<
            string,
            { resolvedChapter: string; payoffBeatId?: string }
          >();
          for (const item of rawFulfilled) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as {
              promiseId?: unknown;
              status?: unknown;
              resolvedChapter?: unknown;
              payoffBeatId?: unknown;
            };
            if (
              typeof rec.promiseId === 'string' &&
              rec.promiseId.length > 0 &&
              rec.status === 'fulfilled' &&
              typeof rec.resolvedChapter === 'string' &&
              rec.resolvedChapter.length > 0
            ) {
              fulfilledByPromiseId.set(rec.promiseId, {
                resolvedChapter: rec.resolvedChapter,
                ...(typeof rec.payoffBeatId === 'string' && rec.payoffBeatId.length > 0
                  ? { payoffBeatId: rec.payoffBeatId }
                  : {}),
              });
            }
          }
          if (fulfilledByPromiseId.size > 0) {
            const nextPromises = registry.promises.map((entry) => {
              const fulfillment = fulfilledByPromiseId.get(entry.id);
              if (!fulfillment || entry.autoFulfill === false || entry.status === 'abandoned') {
                return entry;
              }
              const hasGroundedPayoff = registry.beats.some(
                (beat) =>
                  beat.promiseId === entry.id &&
                  beat.kind === 'payoff' &&
                  (!fulfillment.payoffBeatId || beat.id === fulfillment.payoffBeatId) &&
                  typeof beat.grounding === 'string' &&
                  beat.grounding.trim().length > 0,
              );
              if (!hasGroundedPayoff) return entry;
              return {
                ...entry,
                status: 'fulfilled' as const,
                paused: false,
                resolvedChapter: fulfillment.resolvedChapter,
                statusOrigin:
                  entry.statusOrigin === 'initial'
                    ? ('legacy-unknown' as const)
                    : entry.statusOrigin,
              };
            });
            const fulfilledCheck = promiseRegistrySchema.safeParse({
              ...registry,
              promises: nextPromises,
            });
            if (fulfilledCheck.success) {
              registry = fulfilledCheck.data;
            }
          }
        }
        // dynamic import local-bff（mirror readPromiseHandlers 的 dynamic import 模式，避 shell 静态依赖 local-bff）。
        const { onFieldEdited } = await import('../../sync');
        const native = await assertNativeChapterSourceCurrent(projectDir);
        const beforeDocument = readNativeChapterProjectDocumentWithSha(projectDir);
        const fresh = beforeDocument.doc;
        if (native) {
          const { projectDocumentSchema } = await import('@closure/shared-contracts');
          const docCheck = projectDocumentSchema.safeParse({
            ...fresh,
            promise_registry: registry,
          });
          if (!docCheck.success) {
            return {
              title: 'promise_ledger_update',
              output: `Promise 台账写入被拒（项目设定整体契约校验未通过，未修改文件）：${docCheck.error.message}`,
              isError: true,
              metadata: {
                ok: false,
                applied: false,
                reason: 'document-schema-invalid',
                nativeLeafDisposition: { status: 'failed-no-effect' },
              },
            };
          }
        }
        abort.throwIfAborted();
        writerStarted = true;
        native?.markEffectStarted();
        onFieldEdited(projectDir, 'promise_registry', registry, {
          source: 'agent',
          reason: 'Promise 原生工具操作',
        });
        const afterDocument = readNativeChapterProjectDocumentWithSha(projectDir);
        const saved = afterDocument.doc;
        const mutation = nativeChapterCreativeMutations('promise_registry', fresh, saved, {
          before: beforeDocument,
          after: afterDocument,
        });
        await native?.recordSourceMutation(mutation);
        return {
          title: 'promise_ledger_update',
          output: `Promise 台账已生效（${registry.promises.length} 条 Promise、${registry.beats.length} 条节拍，已写入项目设定）。`,
          metadata: {
            ok: true,
            applied: true,
            promiseCount: registry.promises.length,
            beatCount: registry.beats.length,
            nativeChapterSourceMutation: mutation,
          },
          // A2：onFieldEdited 同步落盘完成。
          ...effectApplied('promise_ledger_update:autoApply'),
        };
      });
    } catch (err) {
      // onFieldEdited throws on locked field（用户锁 promise_registry 拒自动改）/ save failure / parse fail →
      // graceful（emergence node 记 writeError 不破 chain，mirror writePromiseActions graceful）。
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[promise_registry] autoApply landing failed for ${projectDir}: ${reason}`);
      return {
        title: 'promise_ledger_update',
        output: `Promise 台账自动生效失败：${reason}。${writerStarted ? '落盘结果无法确认，需先核对本次操作。' : '涌现登记的操作已产出但未落盘（链继续）。'}`,
        metadata: {
          ok: false,
          ...(writerStarted ? { nativeChapterSourceMutationUncertain: true } : {}),
        },
      };
    }
  }

  // ── leader PatchReview 路径（默认）：field_patch envelope → UI patch-review → syncField → onFieldEdited ──
  const result = await computeProjectedRegistry(projectDir, actions);
  if (!result.ok) {
    return { title: 'promise_ledger_update', output: result.message };
  }
  const projectedRegistry = result.registry;
  const promiseCount = projectedRegistry.promises.length;
  const beatCount = projectedRegistry.beats.length;
  return {
    title: 'promise_ledger_update',
    output: `Promise 台账更新已备好：调整后共 ${promiseCount} 条 Promise、${beatCount} 条节拍。请在补丁面板审阅——确认后写入项目设定。`,
    metadata: {
      type: 'field_patch',
      field: 'promise_registry',
      action: 'set',
      data: projectedRegistry,
    },
  };
};

const queryPromiseAuthorReference = authorReferenceRead(
  'query_promise',
  queryPromiseHandlerReference,
);
const queryPromiseOccurrences = sourceBeatOccurrences('query_promise', 'promise_registry');
export const queryPromiseHandler: ToolHandler = (ctx) =>
  ctx.params.projection === 'actual-progress'
    ? readPackageBPromiseProgress(ctx)
    : ctx.params.projection === 'source-occurrences'
      ? queryPromiseOccurrences(ctx)
      : queryPromiseAuthorReference(ctx);
