import type { ToolHandler } from './types';
import {
  checkCreativeFieldWriteAllowedForTrack,
  collectProjectAdultIsolationScope,
} from './creativeFieldDualTrackGuard';
import { commitPreparedFieldEdit } from './nativeCreativeFieldApply';
import { currentNativeToolOccurrence } from '../../runtime/piDurable/nativeOperationTool';
import {
  applyInfoReleaseActions,
  infoReleaseActionSchema,
  infoReleaseMapSchema,
  resolveSceneEpisodeIds,
  sceneGraphSchema,
  type EpisodeAccessorInput,
  type InfoReleaseAction,
  type InfoReleaseEntry,
  type InfoReleaseMap,
  type SceneInfoGapHook,
} from '@closure/shared-contracts';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { effectApplied } from './effectEvidence';
import {
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
  valueContainsAdultSignal,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterCreativeMutations,
  readNativeChapterProjectDocumentWithSha,
} from '../../runtime/nativeChapterSourceReceipt';

const ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const [LEGACY_EP_PREFIX, CH_PLAN_PREFIX] = ['episode:', 'chapter-plan:'] as const;
const asStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const asRec = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const cleanRefList = (v: unknown, bad: ReadonlySet<string>) =>
  Array.isArray(v) ? v.filter((x) => typeof x !== 'string' || !bad.has(x)) : v;
const isSceneGraphLocked = (d: Record<string, unknown>) =>
  asRec(asRec(d.field_metadata)?.scene_graph)?.locked === true;

const legacyAnchorEpId = (ref: string | undefined) => {
  const t = ref?.trim() ?? '';
  if (t.startsWith(LEGACY_EP_PREFIX)) return t.slice(8).trim() || undefined;
  return t.startsWith(CH_PLAN_PREFIX) ? t.slice(13).trim() || undefined : undefined;
};
const entryEpId = (e: InfoReleaseEntry) => asStr(e.episodeId) || legacyAnchorEpId(e.sceneRef);
const readEpisodes = (doc: Record<string, unknown> | null): EpisodeAccessorInput[] =>
  Array.isArray(doc?.episode_outlines)
    ? doc.episode_outlines.flatMap((x) => {
        const r = asRec(x);
        const id = asStr(r?.id);
        return id && typeof r?.index === 'number' && Number.isInteger(r.index) && r.index >= 0
          ? [{ id, index: r.index }]
          : [];
      })
    : [];
const sceneNodesOf = (doc: Record<string, unknown> | null) =>
  Array.isArray(asRec(doc?.scene_graph)?.nodes)
    ? (asRec(doc?.scene_graph)!.nodes as unknown[])
        .map(asRec)
        .filter((n): n is Record<string, unknown> => Boolean(n && asStr(n.id)))
    : [];

function normalizeActions(
  actions: readonly InfoReleaseAction[],
  doc: Record<string, unknown> | null,
): InfoReleaseAction[] {
  const [eps, nodes] = [readEpisodes(doc), sceneNodesOf(doc)];
  return actions.map((a) => {
    if (a.op === 'remove_entry') return a;
    const [ref, legEp] = [a.entry.sceneRef.trim(), legacyAnchorEpId(a.entry.sceneRef)];
    if (ref.startsWith(LEGACY_EP_PREFIX) && legEp) {
      const epId = asStr(a.entry.episodeId) || legEp;
      const hit = nodes.find((n) => resolveSceneEpisodeIds(n, eps).includes(epId));
      return {
        ...a,
        entry: {
          ...a.entry,
          sceneRef: hit ? asStr(hit.id) : `${CH_PLAN_PREFIX}${epId}`,
          episodeId: epId,
        },
      };
    }
    return ref.startsWith(CH_PLAN_PREFIX) && legEp && !asStr(a.entry.episodeId)
      ? { ...a, entry: { ...a.entry, episodeId: legEp } }
      : a;
  });
}
const joinHook = (vals: readonly string[]) =>
  [...new Set(vals.map((v) => v.trim()).filter(Boolean))].join('；').slice(0, 600) || undefined;
function hookFromEntries(entries: readonly InfoReleaseEntry[]): SceneInfoGapHook | undefined {
  const r = joinHook(entries.flatMap((e) => e.reveal ?? []));
  const b = joinHook(entries.flatMap((e) => e.withhold ?? []));
  const d = joinHook(entries.flatMap((e) => e.dramaticIrony ?? []));
  return r || b || d
    ? {
        ...(r ? { readerKnows: r } : {}),
        ...(b ? { characterBlinds: b } : {}),
        ...(d ? { dramaticIrony: d } : {}),
      }
    : undefined;
}
const sameHook = (a?: SceneInfoGapHook, b?: SceneInfoGapHook) =>
  (a?.readerKnows ?? '') === (b?.readerKnows ?? '') &&
  (a?.characterBlinds ?? '') === (b?.characterBlinds ?? '') &&
  (a?.dramaticIrony ?? '') === (b?.dramaticIrony ?? '');

function syncSceneGraphForInfo(
  doc: Record<string, unknown>,
  touched: ReadonlySet<string>,
  afterMap: InfoReleaseMap,
  skip?: ReadonlySet<string>,
) {
  const parsed = sceneGraphSchema.safeParse(doc.scene_graph);
  if (!parsed.success || !parsed.data.nodes.length || !touched.size) return null;
  const byScene = new Map<string, InfoReleaseEntry[]>();
  for (const e of afterMap.entries)
    byScene.set(e.sceneRef, [...(byScene.get(e.sceneRef) ?? []), e]);
  const syncedSceneIds: string[] = [];
  const nextNodes = parsed.data.nodes.map((node) => {
    if (!touched.has(node.id) || skip?.has(node.id)) return node;
    const next = hookFromEntries(byScene.get(node.id) ?? []);
    if (sameHook(node.craftBlueprint?.infoGapHook, next)) return node;
    syncedSceneIds.push(node.id);
    const bp = { ...(node.craftBlueprint ?? {}) };
    if (next) return { ...node, craftBlueprint: { ...bp, infoGapHook: next } };
    delete bp.infoGapHook;
    const out = { ...node };
    if (Object.keys(bp).length) out.craftBlueprint = bp;
    else delete out.craftBlueprint;
    return out;
  });
  if (!syncedSceneIds.length) return null;
  const valid = sceneGraphSchema.safeParse({
    ...parsed.data,
    nodes: nextNodes,
    version: parsed.data.version + 1,
    updatedBy: 'agent' as const,
  });
  return valid.success ? { graph: valid.data, syncedSceneIds } : null;
}

type ReadResult =
  | { status: 'absent' | 'ok'; map: InfoReleaseMap; doc: Record<string, unknown> }
  | { status: 'corrupt'; reason: string };
async function readInfoReleaseMap(projectDir: string): Promise<ReadResult> {
  let doc: Record<string, unknown> | null;
  try {
    doc = (await import('../../sync')).loadProject(projectDir) as Record<string, unknown> | null;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[info_release_map] loadProject threw for ${projectDir}: ${reason}`);
    return { status: 'corrupt', reason: `项目设定文件加载失败：${reason}` };
  }
  if (!doc)
    return {
      status: 'corrupt',
      reason: '项目设定文件无法读取（可能损坏或缺失）；为安全起见拒绝暂存信息释放计划的增量编辑',
    };
  if (doc.info_release_map == null)
    return { status: 'absent', map: infoReleaseMapSchema.parse({}), doc };
  try {
    return { status: 'ok', map: infoReleaseMapSchema.parse(doc.info_release_map), doc };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[info_release_map] schema-invalid in ${projectDir}: ${reason}`);
    return { status: 'corrupt', reason: `信息释放计划字段数据校验失败：${reason}` };
  }
}

export const infoReleaseMapReadHandler: ToolHandler = async ({
  params,
  projectDir,
  readContext,
}) => {
  if (readContext?.h.kind === 'unavailable') {
    const r = readContext.h.reason ?? 'unknown';
    return {
      title: 'info_release_map_read',
      output: `当前阅读范围不可用（${r}）。请确认阅读范围后再查询信息释放计划。`,
      metadata: {
        ok: false,
        reason: `read-context-unavailable:${r}`,
        readContextStatus: 'unavailable',
      },
    };
  }
  if (readContext && readContext.pov.kind !== 'author') {
    return {
      title: 'info_release_map_read',
      output: `当前视角为「${readContext.pov.kind}」，无权读取作者全知维度的信息释放计划（info_release_map）。`,
      metadata: {
        ok: false,
        reason: 'author-plan-scope-required',
        readContextStatus: 'unavailable',
      },
    };
  }
  const [sceneId, episodeId] = [
    typeof params.sceneId === 'string' && params.sceneId ? params.sceneId : undefined,
    typeof params.episodeId === 'string' && params.episodeId ? params.episodeId : undefined,
  ];
  const result = await readInfoReleaseMap(projectDir);
  if (result.status === 'corrupt')
    return { title: 'info_release_map_read', output: `信息释放计划无法读取：${result.reason}` };
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir }) &&
    resolveProjectEffectiveRatingTrack(projectDir, { readContext }).allowAdult;
  const bounded = readContext?.h.kind === 'chapter-bounded';
  const allowedEpIds =
    readContext?.h.kind === 'chapter-bounded'
      ? new Set(
          (readContext.presentationOrder?.orderedEpisodeIds ?? []).slice(
            0,
            Math.max(0, Math.floor(readContext.h.targetOrdinal)) + 1,
          ),
        )
      : null;
  const scope = allowAdult ? null : collectProjectAdultIsolationScope(projectDir, result.doc);
  const allowedSceneIds = new Set<string>();
  const episodes = readEpisodes(result.doc);
  if (allowedEpIds) {
    for (const node of sceneNodesOf(result.doc)) {
      const anchors = resolveSceneEpisodeIds(node, episodes);
      if (anchors.length > 0 && anchors.every((ep) => allowedEpIds.has(ep)))
        allowedSceneIds.add(asStr(node.id));
    }
  }
  let entries = result.map.entries;
  if (scope) {
    entries = entries
      .filter((e) => {
        const [epId, rec] = [entryEpId(e), e as unknown as Record<string, unknown>];
        return !(
          (epId && scope.allHiddenIds.has(epId)) ||
          scope.adultSceneIds.has(e.sceneRef) ||
          isRestrictedJsonRecord(rec, ADULT_PRUNE) ||
          (typeof rec.subjectId === 'string' && scope.adultCardIds.has(rec.subjectId))
        );
      })
      .map((e) => {
        const rec = { ...(e as unknown as Record<string, unknown>) };
        for (const k of ['targetCharacters', 'observers', 'characterIds', 'participants'])
          rec[k] = cleanRefList(rec[k], scope.adultCardIds);
        return pruneRestrictedJsonValue(rec, ADULT_PRUNE) as unknown as typeof e;
      });
  }
  if (bounded && allowedEpIds)
    entries = entries.filter((e) =>
      entryEpId(e) ? allowedEpIds.has(entryEpId(e)!) : allowedSceneIds.has(e.sceneRef),
    );
  if (sceneId) entries = entries.filter((e) => e.sceneRef === sceneId);
  if (episodeId) entries = entries.filter((e) => entryEpId(e) === episodeId);
  if (!entries.length) {
    const desc = [sceneId ? `sceneId=${sceneId}` : '', episodeId ? `episodeId=${episodeId}` : '']
      .filter(Boolean)
      .join(' / ');
    return {
      title: 'info_release_map_read',
      output: desc
        ? `未找到匹配的信息释放计划条目（filter: ${desc}）。`
        : '项目尚未填写信息释放计划（info_release_map 为空）。',
      metadata: { ok: true, count: 0, entries: [], allowAdult, clipped: bounded },
    };
  }
  return {
    title: `info_release_map_read (${entries.length})`,
    output: JSON.stringify({ entries }, null, 2),
    metadata: { ok: true, count: entries.length, entries, allowAdult, clipped: bounded },
  };
};

async function computeProjectedMap(
  projectDir: string,
  actions: InfoReleaseAction[],
  skipSceneIds?: ReadonlySet<string>,
) {
  const readResult = await readInfoReleaseMap(projectDir);
  if (readResult.status === 'corrupt')
    return {
      ok: false as const,
      message: `信息释放计划更新被拒：${readResult.reason}。请先在项目设定文件中修复或移除损坏的 info_release_map，再重新提交增量编辑。`,
    };
  const normalized = normalizeActions(actions, readResult.doc);
  const existingById = new Map(readResult.map.entries.map((e) => [e.id, e]));
  const touched = new Set<string>();
  for (const a of normalized) {
    const prev = existingById.get(a.op === 'remove_entry' ? a.entryId : a.entry.id);
    if (prev) touched.add(prev.sceneRef);
    if (a.op !== 'remove_entry') touched.add(a.entry.sceneRef);
  }
  const validated = infoReleaseMapSchema.safeParse(
    applyInfoReleaseActions(readResult.map, normalized),
  );
  if (!validated.success)
    return {
      ok: false as const,
      message: `信息释放计划更新被拒：投影后的计划数据校验失败（${validated.error.message}）。add/update 须携带完整条目（id + sceneRef 必填）。`,
    };
  return {
    ok: true as const,
    map: validated.data,
    doc: readResult.doc,
    sceneGraphSync: syncSceneGraphForInfo(readResult.doc, touched, validated.data, skipSceneIds),
  };
}

export const infoReleaseMapUpdateHandler: ToolHandler = async ({
  params,
  projectDir,
  readContext,
}) => {
  const actionList = Array.isArray((params as { actions?: unknown }).actions)
    ? (params as { actions: unknown[] }).actions
    : [];
  const autoApply = (params as { autoApply?: unknown }).autoApply === true;
  let actions: InfoReleaseAction[];
  try {
    actions = actionList.map((a) => infoReleaseActionSchema.parse(a));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      title: 'info_release_map_update',
      output: `信息释放计划更新被拒：操作格式无效（${reason}）。可用操作为 add_entry/update_entry（携带完整条目：id + sceneRef 必填）/ remove_entry（携带 entryId）。`,
    };
  }
  let docForTrack: Record<string, unknown> | null = null;
  try {
    docForTrack =
      ((await import('../../sync')).loadProject(projectDir) as Record<string, unknown> | null) ??
      null;
  } catch {
    docForTrack = null;
  }
  const rawEntries = asRec(docForTrack?.info_release_map)?.entries;
  const existingById = new Map(
    (Array.isArray(rawEntries) ? rawEntries : []).flatMap((x) => {
      const r = asRec(x);
      return r && asStr(r.id) ? [[asStr(r.id), r] as const] : [];
    }),
  );
  const idsOf = (r: Record<string, unknown> | undefined) =>
    r
      ? [
          asStr(r.id),
          asStr(r.sceneRef),
          asStr(r.episodeId),
          legacyAnchorEpId(asStr(r.sceneRef)) ?? '',
        ].filter(Boolean)
      : [];
  const existingTargets = actions.flatMap((a) => {
    const p = existingById.get(a.op === 'remove_entry' ? a.entryId : a.entry.id);
    return p ? [p] : [];
  });
  const targetIds = actions.flatMap((a) => [
    ...(a.op === 'remove_entry' ? [a.entryId] : idsOf(a.entry as Record<string, unknown>)),
    ...idsOf(existingById.get(a.op === 'remove_entry' ? a.entryId : a.entry.id)),
  ]);
  const trackGuard = checkCreativeFieldWriteAllowedForTrack({
    projectDir,
    doc: docForTrack,
    payload: actions,
    readContext,
    targetIds,
    fieldLabel: 'info_release_map_update',
  });
  const existingBlocked =
    !trackGuard.allowAdult &&
    existingTargets.some(
      (t) =>
        isRestrictedJsonRecord(t, ADULT_PRUNE) ||
        valueContainsAdultSignal(t, trackGuard.scope.adultCustomCategoryIds),
    );
  if (!trackGuard.allowed || existingBlocked) {
    return {
      title: 'info_release_map_update',
      output:
        trackGuard.message ?? '目标信息释放计划条目含当前全龄/公开轨不可见的受限内容，已拒绝修改。',
      isError: true,
      metadata: { ok: false, applied: false, reason: trackGuard.reason ?? 'dual-track-isolated' },
    };
  }
  const skipSceneIds = trackGuard.allowAdult ? undefined : trackGuard.scope.adultSceneIds;
  if (autoApply) {
    let writerStarted = false;
    let hasNative = false;
    try {
      return await withProjectLock(projectDir, async () => {
        const result = await computeProjectedMap(projectDir, actions, skipSceneIds);
        if (!result.ok) return { title: 'info_release_map_update', output: result.message };
        const [sync, native, beforeDoc] = [
          await import('../../sync'),
          await assertNativeChapterSourceCurrent(projectDir),
          readNativeChapterProjectDocumentWithSha(projectDir),
        ];
        hasNative = Boolean(native);
        commitPreparedFieldEdit(
          sync,
          projectDir,
          'info_release_map',
          result.map,
          { source: 'agent', reason: 'Director 自动 authoring（6.3，非人决策）' },
          () => {
            writerStarted = true;
            native?.markEffectStarted();
          },
        );
        const syncedSceneIds: string[] = [];
        if (result.sceneGraphSync && !isSceneGraphLocked(result.doc)) {
          commitPreparedFieldEdit(
            sync,
            projectDir,
            'scene_graph',
            result.sceneGraphSync.graph,
            {
              source: 'agent',
              reason: 'info_release_map ↔ scene_graph.craftBlueprint.infoGapHook 双向同步',
            },
            () => undefined,
          );
          syncedSceneIds.push(...result.sceneGraphSync.syncedSceneIds);
        }
        const afterDoc = readNativeChapterProjectDocumentWithSha(projectDir);
        const docStep = { before: beforeDoc, after: afterDoc };
        const infoMut = nativeChapterCreativeMutations(
          'info_release_map',
          beforeDoc.doc,
          afterDoc.doc,
          docStep,
        );
        const sgTargets = syncedSceneIds.length
          ? nativeChapterCreativeMutations('scene_graph', beforeDoc.doc, afterDoc.doc, docStep)
              .targets
          : [];
        const tKey = (t: (typeof infoMut.targets)[number]) =>
          `${t.kind}:${'field' in t ? t.field : ''}`;
        const seen = new Set(infoMut.targets.map(tKey));
        const mutation = {
          version: 1 as const,
          targets: [...infoMut.targets, ...sgTargets.filter((t) => !seen.has(tKey(t)))],
        };
        await native?.recordSourceMutation(mutation);
        return {
          title: 'info_release_map_update',
          output: `信息释放计划已生效（共 ${result.map.entries.length} 条，已写入项目设定）。`,
          metadata: {
            ok: true,
            applied: true,
            entryCount: result.map.entries.length,
            ...(syncedSceneIds.length ? { syncedSceneIds } : {}),
            nativeChapterSourceMutation: mutation,
          },
          ...effectApplied('info_release_map_update:autoApply'),
        };
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[info_release_map] autoApply landing failed for ${projectDir}: ${reason}`);
      const disp = writerStarted
        ? { nativeChapterSourceMutationUncertain: true }
        : hasNative || Boolean(currentNativeToolOccurrence())
          ? { nativeLeafDisposition: { status: 'failed-no-effect' } }
          : {};
      return {
        title: 'info_release_map_update',
        output: `信息释放计划自动生效失败：${reason}。${writerStarted ? '落盘结果无法确认，需先核对本次操作。' : 'Director 的操作已产出但未落盘（链继续）。'}`,
        metadata: { ok: false, ...disp },
      };
    }
  }
  const result = await computeProjectedMap(projectDir, actions, skipSceneIds);
  if (!result.ok) return { title: 'info_release_map_update', output: result.message };
  const sgPatch =
    result.sceneGraphSync && !isSceneGraphLocked(result.doc)
      ? {
          syncedSceneIds: result.sceneGraphSync.syncedSceneIds,
          sceneGraphPatch: {
            type: 'field_patch',
            field: 'scene_graph',
            action: 'set',
            data: result.sceneGraphSync.graph,
          },
        }
      : {};
  return {
    title: 'info_release_map_update',
    output: `信息释放计划更新已备好：调整后共 ${result.map.entries.length} 条。请在补丁面板审阅——确认后写入项目设定。`,
    metadata: {
      type: 'field_patch',
      field: 'info_release_map',
      action: 'set',
      data: result.map,
      ...sgPatch,
    },
  };
};
