import { bindGroundedBeatActions, sourceBeatOccurrences } from './groundedBeatOccurrences';
import { authorReferenceRead, resolveBoundedAuthorConstraint } from './authorReferenceRead';
import {
  checkCreativeFieldWriteAllowedForTrack,
  collectProjectAdultIsolationScope,
} from './creativeFieldDualTrackGuard';
import { commitPreparedFieldEdit } from './nativeCreativeFieldApply';
import { currentNativeToolOccurrence } from '../../runtime/piDurable/nativeOperationTool';
import { readPackageBPromiseProgress } from '../../narrativeTime/packageBPromiseProgress';
import type { ToolHandler } from './types';
import { preWriteRefusal } from './preWriteNoEffect';
import {
  applyPromiseLifecycleActions,
  episodeOutlineSchema,
  hasAdultPromiseMetaInText,
  promiseLifecycleActionSchema,
  promiseRegistrySchema,
  resolveEffectivePromiseRatingScope,
  sceneGraphSchema,
  type PromiseLifecycleAction,
  type PromiseMilestone,
  type PromiseRegistry,
} from '@closure/shared-contracts';
import {
  enforcePromiseLockedFields,
  syncPromiseRegistryMilestones,
} from '@closure/shared-contracts/contracts/promise-author-workspace';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { effectApplied } from './effectEvidence';
import { applyNativeCreativeField } from './nativeCreativeFieldApply';
import {
  hasAdultRestrictedTextContent,
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterCreativeMutations,
  readNativeChapterProjectDocumentWithSha,
} from '../../runtime/nativeChapterSourceReceipt';

const ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

type PromiseReadResult =
  | { status: 'absent' | 'ok'; registry: PromiseRegistry; doc: Record<string, unknown> }
  | { status: 'corrupt'; reason: string };

async function readPromiseRegistry(projectDir: string): Promise<PromiseReadResult> {
  let doc: Record<string, unknown> | null;
  try {
    const { loadProject } = await import('../../sync');
    doc = loadProject(projectDir) as Record<string, unknown> | null;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[promise_registry] loadProject threw for ${projectDir}: ${reason}`);
    return { status: 'corrupt', reason: `项目设定文件加载失败：${reason}` };
  }
  if (doc === null) {
    return {
      status: 'corrupt',
      reason: '项目设定文件无法读取（可能损坏或缺失）；为安全起见拒绝暂存 Promise 台账的增量编辑',
    };
  }
  if (doc.promise_registry == null) {
    return { status: 'absent', registry: promiseRegistrySchema.parse({}), doc };
  }
  try {
    return { status: 'ok', registry: promiseRegistrySchema.parse(doc.promise_registry), doc };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(
      `[promise_registry] promise_registry field exists but is schema-invalid in ${projectDir}: ${reason}`,
    );
    return { status: 'corrupt', reason: `Promise 台账字段数据校验失败：${reason}` };
  }
}

const optStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;

function isMilestoneAdult(
  ms: PromiseMilestone,
  adultScope: ReturnType<typeof collectProjectAdultIsolationScope>,
): boolean {
  if (
    adultScope.adultPromiseIds.has(ms.id) ||
    (ms.episodeId && adultScope.allHiddenIds.has(ms.episodeId)) ||
    (ms.sceneId && adultScope.allHiddenIds.has(ms.sceneId)) ||
    (ms.sourceRef && adultScope.allHiddenIds.has(ms.sourceRef.replace(/\.md$/i, '')))
  ) {
    return true;
  }
  const text = [ms.summary, ms.sourceRef].filter(Boolean).join('\n');
  return Boolean(text && (hasAdultPromiseMetaInText(text) || hasAdultRestrictedTextContent(text)));
}

const queryPromiseHandlerReference: ToolHandler = async ({ params, projectDir, readContext }) => {
  const sceneId = optStr(params.sceneId);
  const episodeId = optStr(params.episodeId);
  const result = await readPromiseRegistry(projectDir);
  if (result.status === 'corrupt') {
    return { title: 'query_promise', output: `Promise 台账无法读取：${result.reason}` };
  }
  const constraint = resolveBoundedAuthorConstraint(projectDir, readContext);
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir }) &&
    resolveProjectEffectiveRatingTrack(projectDir, { readContext }).allowAdult;
  const adultScope = allowAdult
    ? undefined
    : collectProjectAdultIsolationScope(projectDir, result.doc);
  const sceneAnchors = new Map<string, string[]>();
  const rawSg = result.doc.scene_graph as { nodes?: unknown[] } | undefined;
  for (const rawNode of Array.isArray(rawSg?.nodes) ? rawSg.nodes : []) {
    if (!rawNode || typeof rawNode !== 'object' || Array.isArray(rawNode)) continue;
    const node = rawNode as Record<string, unknown>;
    const id = optStr(node.id);
    if (!id) continue;
    const spans = Array.isArray(node.presentationSpans)
      ? (node.presentationSpans as Array<{ episodeId?: unknown }>).map(
          (s) => optStr(s?.episodeId) ?? '',
        )
      : [];
    sceneAnchors.set(id, [optStr(node.episodeId) ?? '', ...spans].filter(Boolean));
  }

  let promises = result.registry.promises;
  let beats = result.registry.beats;
  let arrangements = result.registry.arrangements ?? [];
  let occurrences = result.registry.occurrences ?? [];
  const allWithTimeline = new Set([
    ...beats.map((b) => b.promiseId),
    ...arrangements.map((a) => a.promiseId),
    ...occurrences.map((o) => o.promiseId),
  ]);

  if (!allowAdult && adultScope) {
    const isHidden = (id: string | undefined) => Boolean(id && adultScope.allHiddenIds.has(id));
    const filterChild = <
      T extends {
        promiseId: string;
        episodeId?: string;
        sceneRef?: string;
        note?: string;
        grounding?: string;
      },
    >(
      rows: readonly T[],
    ): T[] =>
      rows
        .filter(
          (r) =>
            !adultScope.adultPromiseIds.has(r.promiseId) &&
            !isHidden(r.episodeId) &&
            !isHidden(r.sceneRef) &&
            !isRestrictedJsonRecord(r as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS) &&
            !hasAdultPromiseMetaInText(r.note) &&
            !hasAdultRestrictedTextContent([r.note, r.grounding].filter(Boolean).join('\n')),
        )
        .map((r) => pruneRestrictedJsonValue(r, ADULT_PRUNE_OPTS));
    beats = filterChild(beats);
    arrangements = filterChild(arrangements);
    occurrences = filterChild(occurrences);
    const safeIds = new Set([...beats, ...arrangements, ...occurrences].map((b) => b.promiseId));
    promises = promises
      .filter((p) => {
        if (
          adultScope.adultPromiseIds.has(p.id) ||
          resolveEffectivePromiseRatingScope(p) === 'adult_only' ||
          isRestrictedJsonRecord(p as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS) ||
          isHidden(p.deadlineEpisodeId) ||
          isHidden(p.resolvedChapter) ||
          (allWithTimeline.has(p.id) && !safeIds.has(p.id))
        ) {
          return false;
        }
        return !hasAdultRestrictedTextContent(
          [p.title, p.summary, p.payoffExpectation, p.notes].filter(Boolean).join('\n'),
        );
      })
      .map((p) => {
        const pruned = pruneRestrictedJsonValue(p, ADULT_PRUNE_OPTS);
        return Array.isArray(pruned.milestones)
          ? {
              ...pruned,
              milestones: pruned.milestones.filter((m) => !isMilestoneAdult(m, adultScope)),
            }
          : pruned;
      });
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
    occurrences = occurrences.filter((o) => constraint.allowedEpisodeIds.has(o.episodeId));
    const visibleIds = new Set([...beats, ...arrangements, ...occurrences].map((b) => b.promiseId));
    promises = promises.filter((p) => !allWithTimeline.has(p.id) || visibleIds.has(p.id));
  }

  if (sceneId || episodeId) {
    const matchFilter = (r: { episodeId?: string; sceneRef?: string }) =>
      (!episodeId || r.episodeId === episodeId) && (!sceneId || r.sceneRef === sceneId);
    beats = beats.filter(matchFilter);
    arrangements = arrangements.filter(matchFilter);
    occurrences = occurrences.filter(matchFilter);
    const msOwners = promises
      .filter((p) =>
        (p.milestones ?? []).some(
          (m) => (!episodeId || m.episodeId === episodeId) && (!sceneId || m.sceneId === sceneId),
        ),
      )
      .map((p) => p.id);
    const ownerIds = new Set([
      ...beats.map((b) => b.promiseId),
      ...arrangements.map((a) => a.promiseId),
      ...occurrences.map((o) => o.promiseId),
      ...msOwners,
    ]);
    promises = promises.filter((p) => ownerIds.has(p.id));
  }

  const metadata = {
    ok: true,
    promiseCount: promises.length,
    beatCount: beats.length,
    promises,
    beats,
    arrangements,
    occurrences,
    interpretation: 'author-intent',
  };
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
      metadata,
    };
  }
  return {
    title: `query_promise (${promises.length} promise(s), ${beats.length} beat(s))`,
    output: JSON.stringify(
      { interpretation: 'author-intent', promises, beats, arrangements, occurrences },
      null,
      2,
    ),
    metadata,
  };
};

async function computeProjectedRegistry(projectDir: string, actions: PromiseLifecycleAction[]) {
  const readResult = await readPromiseRegistry(projectDir);
  if (readResult.status === 'corrupt') {
    return {
      ok: false as const,
      message: `Promise 台账更新被拒：${readResult.reason}。请先在项目设定文件中修复或移除损坏的 promise_registry，再重新提交增量编辑。`,
    };
  }
  const current = readResult.registry;
  const needsStructure = actions.some((action) => action.type === 'set_arrangement' && action.next);
  const doc = needsStructure
    ? readNativeChapterProjectDocumentWithSha(projectDir).doc
    : readResult.doc;
  const projected = applyPromiseLifecycleActions(current, actions, {
    graph: sceneGraphSchema.parse(needsStructure ? (doc.scene_graph ?? {}) : {}),
    episodes:
      needsStructure && Array.isArray(doc.episode_outlines)
        ? doc.episode_outlines.map((row) => episodeOutlineSchema.parse(row))
        : [],
  });
  const validated = promiseRegistrySchema.safeParse(projected);
  if (!validated.success) {
    return {
      ok: false as const,
      message: `Promise 台账更新被拒：投影后的台账数据校验失败（${validated.error.message}）。Promise 须完整（id + title + summary），节拍须完整（promiseId + sceneRef + kind）。`,
    };
  }
  return { ok: true as const, registry: validated.data, previousRegistry: current, doc };
}

function collectTargetIds(
  actions: readonly PromiseLifecycleAction[],
  rawOccurrences: unknown,
  rawFulfilled: unknown,
): string[] {
  const ids: string[] = [];
  const push = (v: unknown) => {
    const s = optStr(v);
    if (s) ids.push(s);
  };
  for (const a of actions) {
    const rec = a as unknown as Record<string, unknown>;
    for (const k of ['promiseId', 'beatId', 'arrangementId', 'sceneRef', 'episodeId']) push(rec[k]);
    for (const nk of ['promise', 'beat', 'firstBeat', 'next', 'expected']) {
      const nested = rec[nk] as Record<string, unknown> | undefined;
      if (!nested || typeof nested !== 'object') continue;
      for (const k of ['id', 'promiseId', 'sceneRef', 'episodeId']) push(nested[k]);
      if (Array.isArray(nested.milestones)) {
        for (const ms of nested.milestones as Array<Record<string, unknown>>) {
          if (ms && typeof ms === 'object')
            for (const k of ['id', 'episodeId', 'sceneId', 'sourceRef']) push(ms[k]);
        }
      }
    }
  }
  for (const list of [rawOccurrences, rawFulfilled]) {
    if (!Array.isArray(list)) continue;
    for (const item of list as Array<Record<string, unknown>>) {
      if (item && typeof item === 'object') {
        for (const k of ['id', 'promiseId', 'episodeId', 'sceneRef', 'sceneId', 'resolvedChapter'])
          push(item[k]);
      }
    }
  }
  return ids;
}

function applyFulfilledPromises(registry: PromiseRegistry, rawFulfilled: unknown): PromiseRegistry {
  if (!Array.isArray(rawFulfilled) || rawFulfilled.length === 0) return registry;
  const byId = new Map<string, { resolvedChapter: string; payoffBeatId?: string }>();
  for (const item of rawFulfilled) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const pid = optStr(rec.promiseId);
    const resolvedChapter = optStr(rec.resolvedChapter);
    if (pid && rec.status === 'fulfilled' && resolvedChapter) {
      const payoffBeatId = optStr(rec.payoffBeatId);
      byId.set(pid, { resolvedChapter, ...(payoffBeatId ? { payoffBeatId } : {}) });
    }
  }
  if (byId.size === 0) return registry;
  return {
    ...registry,
    promises: registry.promises.map((entry) => {
      const f = byId.get(entry.id);
      if (!f || entry.autoFulfill === false || entry.status === 'abandoned') return entry;
      const grounded = registry.beats.some(
        (b) =>
          b.promiseId === entry.id &&
          b.kind === 'payoff' &&
          (!f.payoffBeatId || b.id === f.payoffBeatId) &&
          typeof b.grounding === 'string' &&
          b.grounding.trim().length > 0,
      );
      if (!grounded) return entry;
      return {
        ...entry,
        status: 'fulfilled' as const,
        paused: false,
        resolvedChapter: f.resolvedChapter,
        statusOrigin:
          entry.statusOrigin === 'initial' ? ('legacy-unknown' as const) : entry.statusOrigin,
      };
    }),
  };
}

export const promiseLedgerUpdateHandler: ToolHandler = async (ctx) => {
  const { params, projectDir, abort } = ctx;
  const rawActions = (params as { actions?: unknown }).actions;
  const rawOccurrences = (params as { occurrences?: unknown }).occurrences;
  const rawFulfilled = (params as { fulfilledPromises?: unknown }).fulfilledPromises;
  let actionList: unknown[] = Array.isArray(rawActions) ? rawActions : [];
  if (
    !Array.isArray(rawActions) &&
    typeof rawActions === 'string' &&
    rawActions.trim().startsWith('[')
  ) {
    try {
      const parsed: unknown = JSON.parse(rawActions.trim());
      if (Array.isArray(parsed)) actionList = parsed;
    } catch {
      /* handled below */
    }
  }
  const autoApply = (params as { autoApply?: unknown }).autoApply === true;

  let actions: PromiseLifecycleAction[];
  try {
    actions = (
      await bindGroundedBeatActions({ projectDir, abort }, actionList, undefined, false)
    ).map((a) => promiseLifecycleActionSchema.parse(a));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return preWriteRefusal(
      'promise_ledger_update',
      `Promise 台账更新被拒：操作格式无效（${reason}）。可用操作为 add_promise / add_beat / update_beat / remove_promise / remove_beat。`,
      autoApply,
      'invalid-action-schema',
    );
  }

  const authorIntent = actions.some(
    (a) => a.type === 'set_arrangement' || a.type === 'author_control',
  );
  let docForTrack: Record<string, unknown> | null = null;
  try {
    docForTrack =
      ((await import('../../sync')).loadProject(projectDir) as Record<string, unknown> | null) ??
      null;
  } catch {
    docForTrack = null;
  }
  const guard = checkCreativeFieldWriteAllowedForTrack({
    projectDir,
    doc: docForTrack,
    payload: { actions, occurrences: rawOccurrences, fulfilledPromises: rawFulfilled },
    readContext: ctx.readContext,
    targetIds: collectTargetIds(actions, rawOccurrences, rawFulfilled),
    fieldLabel: 'promise_ledger_update',
  });
  if (!guard.allowed) {
    return preWriteRefusal('promise_ledger_update', guard.message!, autoApply, guard.reason, {
      isError: true,
      extraMetadata: {},
    });
  }
  if (!autoApply && authorIntent) {
    return {
      title: 'promise_ledger_update',
      output: 'Promise 计划与作者控制需要原生授权执行，不能作为字段补丁提交。',
      metadata: { ok: false, reason: 'native-effect-required' },
    };
  }
  const nowIso = new Date().toISOString();

  if (autoApply && authorIntent) {
    return applyNativeCreativeField(ctx, 'promise_ledger_update', async () => {
      actions = (await bindGroundedBeatActions(ctx, actions, params.groundingSource, true)).map(
        (a) => promiseLifecycleActionSchema.parse(a),
      );
      const result = await computeProjectedRegistry(projectDir, actions);
      if (!result.ok) return { ok: false, output: result.message };
      const synced = syncPromiseRegistryMilestones(
        result.registry,
        actions,
        rawOccurrences,
        result.doc,
        {
          isAutoApply: false,
          nowIso,
        },
      );
      const validated = promiseRegistrySchema.safeParse(synced);
      if (!validated.success)
        return { ok: false, output: `Promise 里程碑校验失败：${validated.error.message}` };
      return {
        ok: true,
        data: validated.data,
        output: 'Promise 作者计划与控制已生效。',
        metadata: {
          promiseCount: validated.data.promises.length,
          arrangementCount: validated.data.arrangements?.length ?? 0,
        },
      };
    });
  }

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
        ).map((a) => promiseLifecycleActionSchema.parse(a));
        const result = await computeProjectedRegistry(projectDir, actions);
        if (!result.ok) return preWriteRefusal('promise_ledger_update', result.message, true);
        let registry = syncPromiseRegistryMilestones(
          result.registry,
          actions,
          rawOccurrences,
          result.doc,
          {
            isAutoApply: true,
            nowIso,
          },
        );
        registry = applyFulfilledPromises(registry, rawFulfilled);
        registry = enforcePromiseLockedFields(result.previousRegistry, registry);
        const finalCheck = promiseRegistrySchema.safeParse(registry);
        if (!finalCheck.success) {
          return preWriteRefusal(
            'promise_ledger_update',
            `Promise 台账更新被拒：校验失败（${finalCheck.error.message}）。`,
            true,
            'promise-registry-schema-invalid',
          );
        }
        registry = finalCheck.data;

        const sync = await import('../../sync');
        const native = await assertNativeChapterSourceCurrent(projectDir);
        hasNative = Boolean(native);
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
        commitPreparedFieldEdit(
          sync,
          projectDir,
          'promise_registry',
          registry,
          { source: 'agent', reason: 'Promise 原生工具操作' },
          () => {
            writerStarted = true;
            native?.markEffectStarted();
          },
        );
        const afterDocument = readNativeChapterProjectDocumentWithSha(projectDir);
        const mutation = nativeChapterCreativeMutations(
          'promise_registry',
          fresh,
          afterDocument.doc,
          {
            before: beforeDocument,
            after: afterDocument,
          },
        );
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
          ...effectApplied('promise_ledger_update:autoApply'),
        };
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[promise_registry] autoApply landing failed for ${projectDir}: ${reason}`);
      return {
        title: 'promise_ledger_update',
        output: `Promise 台账自动生效失败：${reason}。${writerStarted ? '落盘结果无法确认，需先核对本次操作。' : '涌现登记的操作已产出但未落盘（链继续）。'}`,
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
  if (!result.ok) return { title: 'promise_ledger_update', output: result.message };
  const synced = syncPromiseRegistryMilestones(
    result.registry,
    actions,
    rawOccurrences,
    result.doc,
    {
      isAutoApply: false,
      nowIso,
    },
  );
  const validated = promiseRegistrySchema.safeParse(synced);
  const projectedRegistry = validated.success ? validated.data : result.registry;
  return {
    title: 'promise_ledger_update',
    output: `Promise 台账更新已备好：调整后共 ${projectedRegistry.promises.length} 条 Promise、${projectedRegistry.beats.length} 条节拍。请在补丁面板审阅——确认后写入项目设定。`,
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
