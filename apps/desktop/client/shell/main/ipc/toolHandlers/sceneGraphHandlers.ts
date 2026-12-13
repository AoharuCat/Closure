import {
  assertScenePlanStateUnchanged,
  parseScenePlanTimeQuery,
  queryScenePlanTime,
  resolveSceneTimePlan,
  sameSourceIdentity,
  sameSourceRevision,
  serializeScenePlanTimeQueryOutput,
  structureOnlyProjection,
} from '@closure/shared-contracts';
import { authorCalendarReceiptOutput } from '@closure/shared-contracts/server';
/** Scene-graph tool handlers — scene_graph_read, scene_graph_update (Story 1.3 / 7.4). */
import type { ToolExecuteResponse, ToolHandler, ToolHandlerContext } from './types';
import {
  applySceneGraphActions,
  buildCascadeCleanupForScene,
  chapterReadEligibility,
  expandForkBranch,
  scanDeleteImpactForScene,
  sceneGraphActionSchema,
  sceneGraphSchema,
  type CreativeFieldKey,
  type DeleteImpactProjectSnapshot,
  type DeleteImpactScanSummary,
  type NativeReadContext,
  type SceneGraph,
  type SceneGraphAction,
} from '@closure/shared-contracts';
import { collectAdultProjectEpisodeIds } from '../../db/worldStateRepository';
import { withProjectLock } from '../../fs/projectWriteLock';
import { resolveProjectWorkIdentity } from '../../fs/sourceObserver';
import {
  changeScenePlans,
  queryScenePlans,
  readScenePlanDocument,
  readScenePlans,
} from '../../narrativeTime/scenePlanService';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '../showcaseExecutionPolicy';
import { effectApplied } from './effectEvidence';
import { isRestrictedJsonRecord, pruneRestrictedJsonValue } from './restrictedBlockSanitizer';
import {
  assertNativeChapterSourceCurrent,
  nativeChapterCreativeMutations,
  nativeChapterSourceMutationSchema,
  readNativeChapterProjectDocumentWithSha,
} from '../../runtime/nativeChapterSourceReceipt';
import { getLogger } from '../../logger';
import { checkCreativeFieldWriteAllowedForTrack } from './creativeFieldDualTrackGuard';

const ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

type SceneGraphReadResult =
  | { status: 'absent'; graph: SceneGraph }
  | { status: 'ok'; graph: SceneGraph }
  | { status: 'corrupt'; reason: string };

async function readSceneGraph(projectDir: string): Promise<SceneGraphReadResult> {
  let doc: Record<string, unknown> | null;
  try {
    const { loadProject } = await import('../../sync');
    doc = loadProject(projectDir) as Record<string, unknown> | null;
  } catch (err) {
    // loadProject normally catches + returns null; a throw here is unexpected.
    // Treat as corrupt so we don't silently overwrite via a fresh-graph projection.
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`[scene_graph] loadProject threw for ${projectDir}: ${reason}`);
    return { status: 'corrupt', reason: `项目设定文件加载失败：${reason}` };
  }

  // loadProject null = whole project document judged corrupt/missing. Must NOT
  // treat scene_graph as absent-empty here: the update handler would project
  // onto a fresh graph and `action:'set'` would overwrite real (unreadable)
  // data on the next save (cross-field pollution). Refuse + surface.
  if (doc === null) {
    return {
      status: 'corrupt',
      reason: '项目设定文件无法读取（可能损坏或缺失）；为安全起见拒绝暂存场景结构的增量编辑',
    };
  }

  const raw = doc.scene_graph;
  if (raw == null) {
    // Legit empty: project loads fine but has no scene_graph field yet.
    return { status: 'absent', graph: sceneGraphSchema.parse({}) };
  }

  try {
    return { status: 'ok', graph: sceneGraphSchema.parse(raw) };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(
      `[scene_graph] scene_graph field exists but is schema-invalid in ${projectDir}: ${reason}`,
    );
    return { status: 'corrupt', reason: `场景结构字段数据校验失败：${reason}` };
  }
}

/**
 * ── Author calendar/time-plan branches (wiring macro 2026-10-23) ──
 *
 * `scene_graph_read {authorPlans:true | planPreview}` / `scene_graph_update {planChange}` ride the
 * SAME host-qualified read context as narrative evidence reads (narrativeRead seam in
 * toolExecution): the frozen context must be h=whole-book-author-plan AND pov=author, bound to
 * this project's work. A caller flag alone can never widen a chapter/reader/character scope;
 * missing seam, narrow H/POV, revoked/expired context or a foreign work all fail CLOSED before
 * any plan data is exposed (mirror NarrativeReadScope.open discipline). validateReadContext
 * proves read scope only — the write side stays gated by the wrapper's native workbench-effect
 * authorization (nativeTurnReference), which this handler never bypasses; the commit goes through
 * changeScenePlans (source CAS + project lock + FIFO), never raw onFieldEdited. planPreview stays
 * on the read tool: it acquires no write grant, no source-effect checkpoint and writes nothing —
 * scene_graph_update planChange is the only commit. Plan responses
 * deliberately use author_time_plan_* metadata types (no `applied`/`data` keys), so neither the
 * wrapper's patch-refusal list nor the agent-side dangling-gates reconciliation fires on them.
 */
type AuthorPlanGate = Pick<
  ToolHandlerContext,
  'projectDir' | 'abort' | 'readContext' | 'validateReadContext'
>;

async function openAuthorPlanScope(
  gate: AuthorPlanGate,
): Promise<
  { ok: true; revalidate: () => Promise<void> } | { ok: false; code: string; message: string }
> {
  // Security-relevant refusals (missing/forged/narrow scope, foreign work, infra failure) leave a
  // structured warn trail — code only, never plan payload data — so a fail-closed gate is auditable.
  const refused = (code: string, message: string): { ok: false; code: string; message: string } => {
    if (code !== 'cancelled') getLogger().warn(`[scene-graph author-plan] scope refused: ${code}`);
    return { ok: false, code, message };
  };
  if (gate.abort.aborted) {
    // Cancellation is not a scope problem — classify it as its own refusal so an aborted
    // request is never misreported as an unavailable host read context.
    return refused('cancelled', '请求已取消；未执行作者时间计划操作。');
  }
  try {
    gate.abort.throwIfAborted();
    if (!gate.readContext || typeof gate.validateReadContext !== 'function') {
      return refused(
        'read-context-required',
        '本次调用未携带宿主阅读范围（author-plan 通道未接线）；作者时间计划读写需要作者全览计划模式的宿主资格，已拒绝。',
      );
    }
    await gate.validateReadContext();
    gate.abort.throwIfAborted();
    const context = gate.readContext;
    if (context.h.kind !== 'whole-book-author-plan' || context.pov.kind !== 'author') {
      return refused(
        'author-plan-scope-required',
        `作者时间计划需要作者全览计划范围（whole-book-author-plan + author 视角）；当前为 H=${context.h.kind}、POV=${context.pov.kind}，已拒绝。`,
      );
    }
    const identity = resolveProjectWorkIdentity(gate.projectDir);
    // Identity-resolution failure (unreadable project, missing manifest) is an infra problem,
    // not a foreign-work disagreement — keep the two refusal classes distinguishable for diagnosis.
    if (!identity.ok) {
      return refused(
        'read-context-unavailable',
        `当前作品身份解析失败（${identity.errorKind}）；作者时间计划读写已拒绝。`,
      );
    }
    if (identity.identity.workId !== context.workId) {
      return refused(
        'read-context-work-mismatch',
        '宿主阅读范围与当前作品不一致；作者时间计划读写已拒绝。',
      );
    }
    return { ok: true, revalidate: gate.validateReadContext };
  } catch (error) {
    const failure = scopeFailure(gate, error);
    return refused(failure.code, failure.message);
  }
}

/** Classify a throw from inside the scope gate: abort → cancelled, anything else → unavailable. */
function scopeFailure(
  gate: AuthorPlanGate,
  error: unknown,
): { ok: false; code: string; message: string } {
  if (gate.abort.aborted || (error instanceof Error && error.name === 'AbortError')) {
    return { ok: false, code: 'cancelled', message: '请求已取消；未执行作者时间计划操作。' };
  }
  const reason = error instanceof Error ? error.message : String(error);
  return {
    ok: false,
    code: 'read-context-unavailable',
    message: `宿主阅读范围已失效或被取消（${reason}）；作者时间计划读写已拒绝。`,
  };
}

function authorPlanRefusal(
  title: string,
  code: string,
  message: string,
  effect?: 'none' | 'unknown',
): ToolExecuteResponse {
  return {
    title,
    output: message,
    metadata: {
      type: 'author_time_plan_refusal',
      ok: false,
      code,
      ...(effect !== undefined ? { effect } : {}),
      ...(effect === 'none'
        ? { applied: false, nativeLeafDisposition: { status: 'failed-no-effect' as const } }
        : {}),
    },
  };
}

/**
 * 写手章内安全时间视野闸门（P1-2）：
 * - 保留 `openAuthorPlanScope` 对 `whole-book-author-plan + author` 的全书门禁；
 * - 放行 `chapter-bounded`（且非 character/unavailable 视角）与 `whole-book-author-plan + author`
 *   走有界时间投影查询，绝不放行 `character` / `unavailable` 或伪造宽权限请求。
 */
async function openBoundedTimeHorizonScope(
  gate: AuthorPlanGate,
): Promise<
  | { ok: true; context: NativeReadContext; revalidate: () => Promise<void> }
  | { ok: false; code: string; message: string }
> {
  const refused = (code: string, message: string): { ok: false; code: string; message: string } => {
    if (code !== 'cancelled') getLogger().warn(`[scene-graph time-horizon] scope refused: ${code}`);
    return { ok: false, code, message };
  };
  if (gate.abort.aborted) {
    return refused('cancelled', '请求已取消；未执行时间视野读取。');
  }
  try {
    gate.abort.throwIfAborted();
    if (!gate.readContext || typeof gate.validateReadContext !== 'function') {
      return refused(
        'read-context-required',
        '本次调用未携带宿主阅读范围；安全时间视野需要已授权的章节或作者范围，已拒绝。',
      );
    }
    await gate.validateReadContext();
    gate.abort.throwIfAborted();
    const context = gate.readContext;
    const isWholeAuthor =
      context.h.kind === 'whole-book-author-plan' && context.pov.kind === 'author';
    const isBoundedWriter =
      context.h.kind === 'chapter-bounded' &&
      (context.pov.kind === 'author' || context.pov.kind === 'reader');
    if (!isWholeAuthor && !isBoundedWriter) {
      return refused(
        'author-plan-scope-required',
        `当前阅读范围不允许读取时间计划视野（H=${context.h.kind}、POV=${context.pov.kind}），已拒绝。`,
      );
    }
    const identity = resolveProjectWorkIdentity(gate.projectDir);
    if (!identity.ok) {
      return refused(
        'read-context-unavailable',
        `当前作品身份解析失败（${identity.errorKind}）；时间视野读取已拒绝。`,
      );
    }
    if (identity.identity.workId !== context.workId) {
      return refused(
        'read-context-work-mismatch',
        '宿主阅读范围与当前作品不一致；时间视野读取已拒绝。',
      );
    }
    return { ok: true, context, revalidate: gate.validateReadContext };
  } catch (error) {
    const failure = scopeFailure(gate, error);
    return refused(failure.code, failure.message);
  }
}

function collectAnchorIdsDeep(value: unknown, out: Set<string>): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectAnchorIdsDeep(item, out);
    return;
  }
  const rec = value as Record<string, unknown>;
  if (typeof rec.anchorId === 'string' && rec.anchorId.length > 0) {
    out.add(rec.anchorId);
  }
  for (const child of Object.values(rec)) collectAnchorIdsDeep(child, out);
}

/**
 * 写手章内安全时间投影（P1-2）：
 * 当处于 `chapter-bounded` 时，保留 `narrativeTime.calendars` 与仅限 `ordinal <= targetOrdinal`
 * 场景的时间计划及可传递依赖锚点；严格剥离所有未来章节节点、未来场计划、未来锚点与剧情剧透字段。
 */
export function projectBoundedTimeHorizonGraph(
  graph: SceneGraph,
  readContext: NativeReadContext,
): SceneGraph {
  if (readContext.h.kind === 'whole-book-author-plan' && readContext.pov.kind === 'author') {
    return structuredClone(graph);
  }
  if (readContext.h.kind !== 'chapter-bounded') {
    return sceneGraphSchema.parse({ version: graph.version, updatedBy: graph.updatedBy });
  }

  const targetOrdinal = readContext.h.targetOrdinal;
  const eligible = new Set<string>();
  readContext.presentationOrder.orderedEpisodeIds.forEach((episodeId, ordinal) => {
    if (ordinal <= targetOrdinal) eligible.add(episodeId);
  });

  const anchorsOf = (node: SceneGraph['nodes'][number]): string[] => {
    return [
      node.episodeId,
      ...(
        (node as { presentationSpans?: ReadonlyArray<{ episodeId?: string }> }).presentationSpans ??
        []
      ).map((span) => span.episodeId),
    ].filter((value): value is string => typeof value === 'string' && value.length > 0);
  };

  const keptNodes = graph.nodes
    .filter((node) => {
      const anchors = anchorsOf(node);
      return anchors.length > 0 && anchors.every((episodeId) => eligible.has(episodeId));
    })
    .map((node) => {
      const {
        lineTags: _dropLines,
        origin_ref: _dropOrigin,
        art_overrides: _dropArt,
        ...safe
      } = node as typeof node & {
        origin_ref?: unknown;
        art_overrides?: unknown;
      };
      return { ...structuredClone(safe), lineTags: [] } as SceneGraph['nodes'][number];
    });

  const keptIds = new Set(keptNodes.map((n) => n.id));
  const keptEdges = structuredClone(
    graph.edges.filter((edge) => keptIds.has(edge.from) && keptIds.has(edge.to)),
  );

  const nt = graph.narrativeTime;
  if (!nt) {
    return {
      version: graph.version,
      updatedBy: graph.updatedBy,
      art_overrides: [],
      nodes: keptNodes,
      edges: keptEdges,
      lines: [],
    };
  }

  const keptPlanIds = new Set(
    keptNodes
      .map((n) => n.timePlanRef?.planId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0),
  );
  const keptPlans = structuredClone(nt.plans.filter((p) => keptPlanIds.has(p.planId)));

  const referencedAnchorIds = new Set<string>();
  for (const plan of keptPlans) collectAnchorIdsDeep(plan, referencedAnchorIds);
  const anchorById = new Map(nt.anchors.map((a) => [a.anchorId, a] as const));
  const queue = [...referencedAnchorIds];
  while (queue.length > 0) {
    const id = queue.pop()!;
    const anchor = anchorById.get(id);
    if (!anchor) continue;
    const nested = new Set<string>();
    collectAnchorIdsDeep(anchor, nested);
    for (const nextId of nested) {
      if (!referencedAnchorIds.has(nextId)) {
        referencedAnchorIds.add(nextId);
        queue.push(nextId);
      }
    }
  }
  const keptAnchors = structuredClone(
    nt.anchors.filter((a) => referencedAnchorIds.has(a.anchorId)),
  );

  return {
    version: graph.version,
    updatedBy: graph.updatedBy,
    art_overrides: [],
    nodes: keptNodes,
    edges: keptEdges,
    lines: [],
    narrativeTime: {
      ...structuredClone(nt),
      calendars: structuredClone(nt.calendars),
      plans: keptPlans,
      anchors: keptAnchors,
    },
  };
}

/** Filter out adult-track scenes, dangling edges, and adult-only narrativeTime plans/anchors when `!allowAdult`. */
function filterSceneGraphForRatingTrack(
  graph: SceneGraph,
  projectDir: string,
  readContext: NativeReadContext | undefined,
): SceneGraph {
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir }) &&
    resolveProjectEffectiveRatingTrack(projectDir, { readContext }).allowAdult;
  if (allowAdult) return graph;
  const adultEpisodeIds = collectAdultProjectEpisodeIds(projectDir);
  const keptNodes = graph.nodes.filter((node) => {
    const anchors = [
      node.episodeId,
      ...(
        (node as { presentationSpans?: ReadonlyArray<{ episodeId?: string }> }).presentationSpans ??
        []
      ).map((s) => s.episodeId),
    ].filter((v): v is string => typeof v === 'string' && v.length > 0);
    if (anchors.some((ep) => adultEpisodeIds.has(ep))) return false;
    return !isRestrictedJsonRecord(node as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS);
  });
  const keptIds = new Set(keptNodes.map((n) => n.id));
  const keptEdges = graph.edges.filter(
    (e) =>
      keptIds.has(e.from) &&
      keptIds.has(e.to) &&
      !isRestrictedJsonRecord(e as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS),
  );
  let nextNt = graph.narrativeTime;
  if (nextNt) {
    const keptPlanIds = new Set(
      keptNodes.map((n) => n.timePlanRef?.planId).filter((id): id is string => Boolean(id)),
    );
    const keptPlans = nextNt.plans.filter(
      (p) =>
        keptPlanIds.has(p.planId) &&
        !isRestrictedJsonRecord(p as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS),
    );
    const refAnchorIds = new Set<string>();
    for (const p of keptPlans) collectAnchorIdsDeep(p, refAnchorIds);
    const byId = new Map(nextNt.anchors.map((a) => [a.anchorId, a] as const));
    const queue = [...refAnchorIds];
    while (queue.length > 0) {
      const a = byId.get(queue.pop()!);
      if (!a) continue;
      const nested = new Set<string>();
      collectAnchorIdsDeep(a, nested);
      for (const id of nested)
        if (!refAnchorIds.has(id)) {
          refAnchorIds.add(id);
          queue.push(id);
        }
    }
    const keptAnchors = nextNt.anchors.filter(
      (a) =>
        refAnchorIds.has(a.anchorId) &&
        !isRestrictedJsonRecord(a as unknown as Record<string, unknown>, ADULT_PRUNE_OPTS),
    );
    nextNt = { ...nextNt, plans: keptPlans, anchors: keptAnchors };
  }
  return pruneRestrictedJsonValue(
    { ...graph, nodes: keptNodes, edges: keptEdges, ...(nextNt ? { narrativeTime: nextNt } : {}) },
    ADULT_PRUNE_OPTS,
  );
}

async function runBoundedTimeHorizonRead(gate: AuthorPlanGate): Promise<ToolExecuteResponse> {
  const scope = await openBoundedTimeHorizonScope(gate);
  if (!scope.ok) return authorPlanRefusal('scene_graph_read', scope.code, scope.message);
  const docResult = await readScenePlanDocument(gate.projectDir, {
    source: 'agent',
    signal: gate.abort,
    assertCurrent: scope.revalidate,
  });
  if (!docResult.ok) {
    return authorPlanRefusal(
      'scene_graph_read',
      docResult.code,
      `章内安全时间视野读取失败：${docResult.message}`,
    );
  }
  try {
    await scope.revalidate();
  } catch (error) {
    const failure = scopeFailure(gate, error);
    return authorPlanRefusal('scene_graph_read', failure.code, failure.message);
  }
  const trackGraph = filterSceneGraphForRatingTrack(
    docResult.graph ?? sceneGraphSchema.parse({}),
    gate.projectDir,
    scope.context,
  );
  const boundedGraph = projectBoundedTimeHorizonGraph(trackGraph, scope.context);
  const scenes = boundedGraph.nodes.map((node) => ({
    sceneId: node.id,
    ...(node.title !== undefined ? { title: node.title } : {}),
    ...(node.summary !== undefined ? { summary: node.summary } : {}),
    ...(node.episodeId !== undefined ? { episodeId: node.episodeId } : {}),
    role: node.role,
    ...(node.outcomeType !== undefined ? { outcomeType: node.outcomeType } : {}),
    ...(node.pacingRole !== undefined ? { pacingRole: node.pacingRole } : {}),
    ...(node.assetRefs !== undefined ? { assetRefs: [...node.assetRefs] } : {}),
    ...(node.location_refs !== undefined ? { location_refs: [...node.location_refs] } : {}),
    ...(node.spatialTransition !== undefined ? { spatialTransition: node.spatialTransition } : {}),
    ...(node.craftBlueprint !== undefined ? { craftBlueprint: node.craftBlueprint } : {}),
    ...(node.craftBlueprint?.authoredBy !== undefined
      ? { authoredBy: node.craftBlueprint.authoredBy }
      : {}),
    storyTime: node.storyTime,
    ...(node.storyTimeLabel !== undefined ? { storyTimeLabel: node.storyTimeLabel } : {}),
    presentationOrder: { ...node.presentationOrder },
    ...(node.timePlanRef
      ? {
          timePlanRef: { ...node.timePlanRef },
          authorTimePlan: resolveSceneTimePlan(boundedGraph, node.timePlanRef),
        }
      : { timeStatus: 'unknown' as const }),
  }));
  const targetOrdinal =
    scope.context.h.kind === 'chapter-bounded' ? scope.context.h.targetOrdinal : undefined;
  return {
    title: 'scene_graph_read',
    output: JSON.stringify(
      {
        sourceBasis: docResult.source,
        ...(targetOrdinal !== undefined ? { boundedProjection: { targetOrdinal } } : {}),
        ...(boundedGraph.narrativeTime ? { narrativeTime: boundedGraph.narrativeTime } : {}),
        scenes,
      },
      null,
      2,
    ),
    metadata: {
      type: 'chapter_time_horizon_read',
      ok: true,
      sceneCount: scenes.length,
      hasNarrativeTime: boundedGraph.narrativeTime !== undefined,
      ...(targetOrdinal !== undefined ? { targetOrdinal } : {}),
    },
  };
}

async function runBoundedTimeHorizonQuery(
  gate: AuthorPlanGate,
  timeQuery: unknown,
): Promise<ToolExecuteResponse> {
  const scope = await openBoundedTimeHorizonScope(gate);
  if (!scope.ok) return authorPlanRefusal('scene_graph_read', scope.code, scope.message);
  const request = parseScenePlanTimeQuery(timeQuery);
  if (!request.ok) {
    return authorPlanRefusal(
      'scene_graph_read',
      request.code,
      `章内时间查询参数无效：${request.message}`,
    );
  }
  if (request.value.workId !== scope.context.workId) {
    return authorPlanRefusal(
      'scene_graph_read',
      'wrong-work',
      '章内时间查询的 workId 与当前作品不一致；已拒绝。',
    );
  }
  const docResult = await readScenePlanDocument(gate.projectDir, {
    source: 'agent',
    signal: gate.abort,
    assertCurrent: scope.revalidate,
  });
  if (!docResult.ok) {
    return authorPlanRefusal(
      'scene_graph_read',
      docResult.code,
      `章内安全时间查询读取失败：${docResult.message}`,
    );
  }
  const trackGraph = filterSceneGraphForRatingTrack(
    docResult.graph ?? sceneGraphSchema.parse({}),
    gate.projectDir,
    scope.context,
  );
  const boundedGraph = projectBoundedTimeHorizonGraph(trackGraph, scope.context);
  const queryResult = queryScenePlanTime(boundedGraph, request.value, { signal: gate.abort });
  if (!queryResult.ok) {
    return authorPlanRefusal(
      'scene_graph_read',
      queryResult.code,
      `章内安全时间查询失败：${queryResult.message}`,
    );
  }
  try {
    await scope.revalidate();
  } catch (error) {
    const failure = scopeFailure(gate, error);
    return authorPlanRefusal('scene_graph_read', failure.code, failure.message);
  }
  const serialized = serializeScenePlanTimeQueryOutput({
    sourceBasis: docResult.source,
    interpretation: 'author-intent',
    answer: queryResult.value,
  });
  if (!serialized.ok) {
    return authorPlanRefusal(
      'scene_graph_read',
      'range',
      '章内安全时间查询结果过大，无法完整返回；resolve 可显式请求 projection:compact，其他查询请缩小范围。',
    );
  }
  return {
    title: 'scene_graph_read',
    output: serialized.value,
    metadata: {
      type: 'chapter_time_horizon_query',
      ok: true,
      status: queryResult.value.status,
      ...(scope.context.h.kind === 'chapter-bounded'
        ? { targetOrdinal: scope.context.h.targetOrdinal }
        : {}),
    },
  };
}

async function runAuthorPlanRead(gate: AuthorPlanGate): Promise<ToolExecuteResponse> {
  const scope = await openAuthorPlanScope(gate);
  if (!scope.ok) return authorPlanRefusal('scene_graph_read', scope.code, scope.message);
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir: gate.projectDir }) &&
    resolveProjectEffectiveRatingTrack(gate.projectDir, { readContext: gate.readContext })
      .allowAdult;
  if (!allowAdult) {
    const docRes = await readScenePlanDocument(gate.projectDir, {
      source: 'agent',
      signal: gate.abort,
      assertCurrent: scope.revalidate,
    });
    if (!docRes.ok)
      return authorPlanRefusal(
        'scene_graph_read',
        docRes.code,
        `作者时间计划读取失败：${docRes.message}`,
      );
    try {
      await scope.revalidate();
    } catch (error) {
      const failure = scopeFailure(gate, error);
      return authorPlanRefusal('scene_graph_read', failure.code, failure.message);
    }
    const fg = filterSceneGraphForRatingTrack(
      docRes.graph ?? sceneGraphSchema.parse({}),
      gate.projectDir,
      gate.readContext,
    );
    const safeScenes = fg.nodes.map((node) => ({
      sceneId: node.id,
      storyTime: node.storyTime,
      ...(node.storyTimeLabel !== undefined ? { storyTimeLabel: node.storyTimeLabel } : {}),
      presentationOrder: { ...node.presentationOrder },
      ...(node.timePlanRef
        ? {
            timePlanRef: { ...node.timePlanRef },
            authorTimePlan: resolveSceneTimePlan(fg, node.timePlanRef),
          }
        : { timeStatus: 'unknown' as const }),
    }));
    const safeNt = fg.narrativeTime;
    return {
      title: 'scene_graph_read',
      output: JSON.stringify(
        {
          sourceBasis: docRes.source,
          ...(safeNt ? { narrativeTime: safeNt } : {}),
          scenes: safeScenes,
        },
        null,
        2,
      ),
      metadata: {
        type: 'author_time_plan_read',
        ok: true,
        sceneCount: safeScenes.length,
        hasNarrativeTime: safeNt !== undefined,
      },
    };
  }
  const plans = await readScenePlans(gate.projectDir);
  if (!plans.ok)
    return authorPlanRefusal(
      'scene_graph_read',
      plans.code,
      `作者时间计划读取失败：${plans.message}`,
    );
  try {
    await scope.revalidate();
  } catch (error) {
    const failure = scopeFailure(gate, error);
    return authorPlanRefusal('scene_graph_read', failure.code, failure.message);
  }
  return {
    title: 'scene_graph_read',
    output: JSON.stringify(
      {
        sourceBasis: plans.source,
        ...(plans.narrativeTime ? { narrativeTime: plans.narrativeTime } : {}),
        scenes: plans.scenes,
      },
      null,
      2,
    ),
    metadata: {
      type: 'author_time_plan_read',
      ok: true,
      sceneCount: plans.scenes.length,
      hasNarrativeTime: plans.narrativeTime !== undefined,
    },
  };
}

async function runAuthorTimeQuery(
  gate: AuthorPlanGate,
  timeQuery: unknown,
): Promise<ToolExecuteResponse> {
  const scope = await openAuthorPlanScope(gate);
  if (!scope.ok) return authorPlanRefusal('scene_graph_read', scope.code, scope.message);
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir: gate.projectDir }) &&
    resolveProjectEffectiveRatingTrack(gate.projectDir, { readContext: gate.readContext })
      .allowAdult;
  if (!allowAdult) {
    const request = parseScenePlanTimeQuery(timeQuery);
    if (!request.ok)
      return authorPlanRefusal(
        'scene_graph_read',
        request.code,
        `作者时间查询失败：${request.message}`,
      );
    if (request.value.workId !== gate.readContext!.workId) {
      return authorPlanRefusal(
        'scene_graph_read',
        'wrong-work',
        '作者时间查询失败：Time query belongs to another work',
      );
    }
    const docResult = await readScenePlanDocument(gate.projectDir, {
      source: 'agent',
      signal: gate.abort,
      assertCurrent: scope.revalidate,
    });
    if (!docResult.ok)
      return authorPlanRefusal(
        'scene_graph_read',
        docResult.code,
        `作者时间查询失败：${docResult.message}`,
      );
    const expected = request.value.expectedSource;
    if (
      expected &&
      (!sameSourceIdentity(expected, docResult.source) ||
        !sameSourceRevision(expected, docResult.source))
    ) {
      return authorPlanRefusal(
        'scene_graph_read',
        'conflict',
        '作者时间查询失败：Project source revision or content changed',
      );
    }
    const filteredGraph = filterSceneGraphForRatingTrack(
      docResult.graph ?? sceneGraphSchema.parse({}),
      gate.projectDir,
      gate.readContext,
    );
    const queryResult = queryScenePlanTime(filteredGraph, request.value, { signal: gate.abort });
    if (!queryResult.ok)
      return authorPlanRefusal(
        'scene_graph_read',
        queryResult.code,
        `作者时间查询失败：${queryResult.message}`,
      );
    try {
      await scope.revalidate();
    } catch (error) {
      const failure = scopeFailure(gate, error);
      return authorPlanRefusal('scene_graph_read', failure.code, failure.message);
    }
    const serialized = serializeScenePlanTimeQueryOutput({
      sourceBasis: docResult.source,
      interpretation: 'author-intent',
      answer: queryResult.value,
    });
    if (!serialized.ok)
      return authorPlanRefusal(
        'scene_graph_read',
        'range',
        '作者时间查询结果过大，无法完整返回；resolve 可显式请求 projection:compact，其他查询请缩小范围。',
      );
    return {
      title: 'scene_graph_read',
      output: serialized.value,
      metadata: { type: 'author_time_plan_query', ok: true, status: queryResult.value.status },
    };
  }
  const result = await queryScenePlans(gate.projectDir, timeQuery, {
    source: 'agent',
    signal: gate.abort,
    assertCurrent: scope.revalidate,
  });
  if (!result.ok)
    return authorPlanRefusal(
      'scene_graph_read',
      result.code,
      `作者时间查询失败：${result.message}`,
    );
  const serialized = serializeScenePlanTimeQueryOutput({
    sourceBasis: result.source,
    interpretation: result.interpretation,
    answer: result.answer,
  });
  if (!serialized.ok)
    return authorPlanRefusal(
      'scene_graph_read',
      'range',
      '作者时间查询结果过大，无法完整返回；resolve 可显式请求 projection:compact，其他查询请缩小范围。',
    );
  return {
    title: 'scene_graph_read',
    output: serialized.value,
    metadata: { type: 'author_time_plan_query', ok: true, status: result.answer.status },
  };
}

/** Carrier-size summary shared by the committed and preview responses (kept in one place). */
function authorPlanSummary(graph: {
  narrativeTime?: { anchors: unknown[]; plans: unknown[]; calendars: unknown[] };
}): string {
  const nt = graph.narrativeTime;
  return `anchors ${nt?.anchors.length ?? 0}、plans ${nt?.plans.length ?? 0}、calendars ${nt?.calendars.length ?? 0}`;
}

/** Read-side dry-run of a plan change: same scope gate and source CAS as the commit, but no
 *  write grant, no source-effect checkpoint and no disk mutation — ever. */
async function runAuthorPlanPreview(
  gate: AuthorPlanGate,
  planPreview: unknown,
): Promise<ToolExecuteResponse> {
  const scope = await openAuthorPlanScope(gate);
  if (!scope.ok) return authorPlanRefusal('scene_graph_read', scope.code, scope.message);
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir: gate.projectDir }) &&
    resolveProjectEffectiveRatingTrack(gate.projectDir, { readContext: gate.readContext })
      .allowAdult;
  if (!allowAdult) {
    if (
      planPreview &&
      typeof planPreview === 'object' &&
      isRestrictedJsonRecord(planPreview as Record<string, unknown>, ADULT_PRUNE_OPTS)
    ) {
      return authorPlanRefusal(
        'scene_graph_read',
        'adult-track-restricted',
        '公开创作轨道禁止预览包含成人轨道标记的时间计划。',
      );
    }
    const docRes = await readScenePlanDocument(gate.projectDir, {
      source: 'agent',
      signal: gate.abort,
      assertCurrent: scope.revalidate,
    });
    if (!docRes.ok)
      return authorPlanRefusal(
        'scene_graph_read',
        docRes.code,
        `作者时间计划预览失败：${docRes.message}`,
      );
    const rawGraph = docRes.graph ?? sceneGraphSchema.parse({});
    const filteredGraph = filterSceneGraphForRatingTrack(
      rawGraph,
      gate.projectDir,
      gate.readContext,
    );
    const hasHiddenAdult =
      filteredGraph.nodes.length !== rawGraph.nodes.length ||
      (filteredGraph.narrativeTime?.plans.length ?? 0) !==
        (rawGraph.narrativeTime?.plans.length ?? 0) ||
      (filteredGraph.narrativeTime?.anchors.length ?? 0) !==
        (rawGraph.narrativeTime?.anchors.length ?? 0);
    if (hasHiddenAdult) {
      return authorPlanRefusal(
        'scene_graph_read',
        'adult-track-restricted',
        '当前公开创作轨道包含受限成人场景或时间计划，已 Fail-Closed 拒绝全书计划预览以防泄露。',
      );
    }
  }
  const result = await changeScenePlans(gate.projectDir, planPreview, 'preview', {
    source: 'agent',
    signal: gate.abort,
    assertCurrent: scope.revalidate,
  });
  if (!result.ok) {
    return authorPlanRefusal(
      'scene_graph_read',
      result.code,
      `作者时间计划预览失败：${result.message}`,
    );
  }
  if (result.status === 'unchanged') {
    return {
      title: 'scene_graph_read',
      output: '作者时间计划无变化（与当前源基线一致），未落盘、未推进版本。',
      metadata: {
        type: 'author_time_plan_preview',
        ok: true,
        status: 'unchanged',
        source: result.source,
      },
    };
  }
  const safeGraph = allowAdult
    ? result.graph
    : filterSceneGraphForRatingTrack(result.graph, gate.projectDir, gate.readContext);
  const summary = authorPlanSummary(safeGraph);
  return {
    title: 'scene_graph_read',
    output: result.receipt
      ? authorCalendarReceiptOutput({
          status: 'preview',
          sourceBasis: result.source,
          receipt: result.receipt,
          message: `作者时间计划预览完成（${summary}），未写入任何内容。仅在对应迁移提交生效后才可用收据回退；回退时必须重新读取当前来源基线。`,
        })
      : `作者时间计划预览完成（${summary}）。未写入任何内容；提交请用 scene_graph_update planChange 传同一请求。`,
    metadata: {
      type: 'author_time_plan_preview',
      ok: true,
      status: 'preview',
      source: result.source,
      ...(result.receipt ? { receipt: result.receipt } : {}),
    },
  };
}

async function runAuthorPlanChange(
  gate: AuthorPlanGate,
  planChange: unknown,
  actionCount: number,
): Promise<ToolExecuteResponse> {
  // All refusals below happen before any write is attempted — effect:'none' is uniformly
  // truthful so downstream accounting never has to guess what a missing key means.
  if (actionCount > 0) {
    return authorPlanRefusal(
      'scene_graph_update',
      'mixed-operations',
      '作者时间计划变更不能与结构编辑（actions）混在同一请求；请分开提交，避免隐式排序。',
      'none',
    );
  }
  const scope = await openAuthorPlanScope(gate);
  if (!scope.ok) {
    return authorPlanRefusal('scene_graph_update', scope.code, scope.message, 'none');
  }
  const result = await changeScenePlans(gate.projectDir, planChange, 'commit', {
    source: 'agent',
    signal: gate.abort,
    assertCurrent: scope.revalidate,
  });
  if (!result.ok) {
    return authorPlanRefusal(
      'scene_graph_update',
      result.code,
      `作者时间计划提交失败：${result.message}` +
        (result.effect === 'unknown'
          ? '（落盘结果无法确认：请先核对项目文件的实际状态，再决定下一步，勿当作未发生。）'
          : ''),
      result.effect,
    );
  }
  if (result.status === 'committed') {
    const summary = authorPlanSummary(result.graph);
    return {
      title: 'scene_graph_update',
      output: result.receipt
        ? authorCalendarReceiptOutput({
            status: 'committed',
            sourceBasis: result.source,
            receipt: result.receipt,
            message: `作者时间计划已生效（${summary}）。显式回退需保留完整迁移收据，并重新读取当前来源基线。`,
          })
        : `作者时间计划已生效（${summary}；只写入项目设定的 author plan 层，不改正文或提取事实）。`,
      metadata: {
        type: 'author_time_plan_commit',
        ok: true,
        status: 'committed',
        source: result.source,
        nativeChapterSourceMutation: result.nativeChapterSourceMutation,
        ...(result.receipt ? { receipt: result.receipt } : {}),
      },
      ...effectApplied('scene_graph_update:plan-commit'),
    };
  }
  return {
    title: 'scene_graph_update',
    output: '作者时间计划无变化（与当前源基线一致），未落盘、未推进版本。',
    metadata: {
      type: 'author_time_plan_commit',
      ok: true,
      status: 'unchanged',
      source: result.source,
    },
  };
}

/**
 * Root-confirmed leak repair (2026-10-23): the default structural read carries NO author-plan
 * scope (toolExecution narrativeRead is deliberately false for it), so serializing the persisted
 * graph would hand out the author-plan carrier (graph.narrativeTime / node.timePlanRef) without
 * the whole-book-author-plan+author gate. This detached structure-only projection strips exactly
 * those keys from a JSON copy — legacy structural fields (nodes minus timePlanRef / edges / lines)
 * are unchanged and the persisted graph is never mutated. Plan data stays reachable only through
 * the gated authorPlans / planPreview surfaces.
 */

// ── Default read projection gate（raw-read scope macro 2026-10-23，required behavior 4）──
// The wrapper (toolExecution) now acquires a qualified native reading scope for the DEFAULT
// scene_graph_read, so the handler only ever sees: a character POV, a chapter-bounded scope, or a
// whole-book author plan. Behavior 4 mapping:
// - whole-book author reference (plan) → the EXISTING structureOnlyProjection, byte-for-byte;
// - chapter-bounded → derived bounded projection (nodes whose EVERY episode anchor is H-eligible,
//   edges between kept nodes; lines carry no episode anchor = unknown chronology → dropped; no
//   future summaries/edges/labels/counts escape);
// - character POV → no verified disclosure span over the scene structure → explicit unavailable;
// - readContext missing (direct/defensive calls) → fail closed with question guidance.
// The full structureOnlyProjection positive is reserved for the QUALIFIED whole-book AUTHOR
// reference (whole-book h × author POV): a reader POV cannot widen a whole-book h to it (the
// forged-scope rule the author-plan branches already enforce), and an h that is itself
// unavailable has no reading range at all — neither has a derivable bounded projection, so both
// fail closed as unavailable rather than fabricate a full projection.
// Eligibility uses the same ordinal comparison as query_story / computeChapterGateFromReadContext
// (chapterReadEligibility over presentationOrder.orderedEpisodeIds), NOT filename or list order.
function sceneGraphRefusal(reason: string, output: string): ToolExecuteResponse {
  return {
    title: 'scene_graph_read',
    output,
    metadata: { ok: false, reason, readContextStatus: 'unavailable' },
  };
}

/**
 * r6 P8（root ruling 4）：default projection 返回的是**文本引用**（textual reference），
 * 不是 as-of-T 事实。T 语义 = worldstate 故事时间（story-time ceiling），不是
 * chapterOrdinal——本层没有章→故事时间映射，不做伪造的时间过滤，只如实标注
 * textual-reference / 事件时间资格未证实，并带上已选的限定 T（ordinal-bound 的
 * ceiling）或 unknown。真正按 as-of-T 查事实走 query_world_state。只写 metadata
 * （UI/管道面，开放 Record），不改共享 DTO、不动 output JSON。
 */
function textualReferenceMetadata(readContext: NativeReadContext): Record<string, unknown> {
  return {
    temporalReference: {
      reference: 'textual',
      eventQualification: 'temporal-event-qualification-unverified',
      boundT: readContext.t.kind === 'ordinal-bound' ? readContext.t.ceiling : 'unknown',
    },
  };
}

function boundedSceneProjection(
  graph: SceneGraph,
  h: Extract<NativeReadContext['h'], { kind: 'chapter-bounded' }>,
  presentationOrder: NativeReadContext['presentationOrder'],
): SceneGraph {
  const eligible = new Set<string>();
  presentationOrder.orderedEpisodeIds.forEach((episodeId, ordinal) => {
    if (chapterReadEligibility(h, ordinal).eligible) eligible.add(episodeId);
  });
  const anchorsOf = (node: SceneGraph['nodes'][number]): string[] => {
    return [
      node.episodeId,
      ...(
        (node as { presentationSpans?: ReadonlyArray<{ episodeId?: string }> }).presentationSpans ??
        []
      ).map((span) => span.episodeId),
    ].filter((value): value is string => typeof value === 'string' && value.length > 0);
  };
  const nodes = graph.nodes
    .filter((node) => {
      const anchors = anchorsOf(node);
      return anchors.length > 0 && anchors.every((episodeId) => eligible.has(episodeId));
    })
    // Lines are dropped below (no episode anchor → unprovable chronology), so a kept node's
    // lineTags would dangle at line ids that no longer exist — strip them (r4 P5). The
    // projection reports real bounded coverage via the caller's boundedProjection marker;
    // it never claims to be the complete graph.
    .map(({ lineTags: _dropped, ...node }) => node as (typeof graph.nodes)[number]);
  const kept = new Set(nodes.map((node) => node.id));
  const edges = graph.edges.filter((edge) => kept.has(edge.from) && kept.has(edge.to));
  return structureOnlyProjection({ ...graph, nodes, edges, lines: [] });
}

export const sceneGraphReadHandler: ToolHandler = async ({
  params,
  projectDir,
  abort,
  readContext,
  validateReadContext,
}) => {
  const authorPlansFlag = (params as { authorPlans?: unknown }).authorPlans;
  const chapterTimeHorizonFlag = (params as { chapterTimeHorizon?: unknown }).chapterTimeHorizon;
  const planPreview = (params as { planPreview?: unknown }).planPreview;
  const timeQuery = (params as { timeQuery?: unknown }).timeQuery;
  if (chapterTimeHorizonFlag !== undefined && typeof chapterTimeHorizonFlag !== 'boolean') {
    return authorPlanRefusal(
      'scene_graph_read',
      'invalid-input',
      'chapterTimeHorizon 只接受布尔 true（普通结构读取请不要传该参数）；已拒绝。',
    );
  }
  if (chapterTimeHorizonFlag === true && planPreview !== undefined) {
    return authorPlanRefusal(
      'scene_graph_read',
      'invalid-input',
      'chapterTimeHorizon 与 planPreview 不能同时传入；请分开调用。',
    );
  }
  if (chapterTimeHorizonFlag === true) {
    return timeQuery !== undefined
      ? runBoundedTimeHorizonQuery(
          { projectDir, abort, readContext, validateReadContext },
          timeQuery,
        )
      : runBoundedTimeHorizonRead({ projectDir, abort, readContext, validateReadContext });
  }
  // authorPlans===true activates the existing wrapper's native author-plan scope gate.
  // A bare query must never fall through to the default structural read.
  if (timeQuery !== undefined && (authorPlansFlag !== true || planPreview !== undefined)) {
    return authorPlanRefusal(
      'scene_graph_read',
      'invalid-input',
      'timeQuery 必须同时传 authorPlans:true（或 chapterTimeHorizon:true），且不能与 planPreview 混用。',
    );
  }
  if (authorPlansFlag !== undefined && planPreview !== undefined) {
    return authorPlanRefusal(
      'scene_graph_read',
      'invalid-input',
      'authorPlans 与 planPreview 一次只能传其一；请分开调用。',
    );
  }
  if (authorPlansFlag !== undefined) {
    // The handler is the trust boundary — the agent-side zod boolean does not excuse a
    // truthy non-boolean silently falling through to the ungated structural read.
    if (authorPlansFlag !== true) {
      return authorPlanRefusal(
        'scene_graph_read',
        'invalid-input',
        'authorPlans 只接受布尔 true（普通结构读取请不要传该参数）；已拒绝。',
      );
    }
    return timeQuery !== undefined
      ? runAuthorTimeQuery({ projectDir, abort, readContext, validateReadContext }, timeQuery)
      : runAuthorPlanRead({ projectDir, abort, readContext, validateReadContext });
  }
  if (planPreview !== undefined) {
    // Preview rides the read tool: same qualified author-plan scope and source CAS as the
    // commit, but the read tool never enters the wrapper's write-authority/effect path.
    return runAuthorPlanPreview(
      { projectDir, abort, readContext, validateReadContext },
      planPreview,
    );
  }
  const result = await readSceneGraph(projectDir);
  if (result.status === 'absent') {
    return { title: 'scene_graph_read', output: '项目尚未建立场景结构（scene_graph 为空）。' };
  }
  if (result.status === 'corrupt') {
    return { title: 'scene_graph_read', output: `场景结构无法读取：${result.reason}` };
  }
  // Raw-read behavior 4: absent/corrupt carry no scene data and stay honest above; a PRESENT
  // graph is projected by the qualified scope the wrapper acquired (see boundedSceneProjection).
  if (!readContext) {
    return sceneGraphRefusal(
      'read-context-missing',
      '本次阅读范围尚未确定或依据已变化。请通过作者问题选择目标章、视角与时间后再查证。',
    );
  }
  if (readContext.pov.kind === 'character') {
    return sceneGraphRefusal(
      'character-scene-projection-unavailable',
      '当前视角为指定人物，场景结构没有经证实的披露跨度投影——本次不可读。请通过作者问题确认视角后再查证。',
    );
  }
  const safeGraph = filterSceneGraphForRatingTrack(result.graph, projectDir, readContext);
  if (readContext.h.kind === 'chapter-bounded') {
    const projected = boundedSceneProjection(
      safeGraph,
      readContext.h,
      readContext.presentationOrder,
    );
    return {
      title: 'scene_graph_read',
      output: JSON.stringify(
        { ...projected, boundedProjection: { targetOrdinal: readContext.h.targetOrdinal } },
        null,
        2,
      ),
      metadata: textualReferenceMetadata(readContext),
    };
  }
  if (readContext.h.kind === 'whole-book-author-plan' && readContext.pov.kind === 'author') {
    return {
      title: 'scene_graph_read',
      output: JSON.stringify(structureOnlyProjection(safeGraph), null, 2),
      metadata: textualReferenceMetadata(readContext),
    };
  }
  return sceneGraphRefusal(
    'read-context-unavailable',
    '当前阅读范围没有可证实的场景结构投影——本次不可读。请通过作者问题选择目标章、视角与时间后再查证。',
  );
};

/** 绑定集 diff（nodeId → planId）：当前图 vs 投影图。 */
function planBindingChanges(current: SceneGraph, projected: SceneGraph): string[] {
  const before = new Map<string, string>();
  for (const node of current.nodes)
    if (node.timePlanRef) before.set(node.id, node.timePlanRef.planId);
  const after = new Map<string, string>();
  for (const node of projected.nodes)
    if (node.timePlanRef) after.set(node.id, node.timePlanRef.planId);
  const changes: string[] = [];
  for (const [id, planId] of after) {
    if (!before.has(id)) changes.push(`scene ${id}：新增绑定`);
    else if (before.get(id) !== planId) changes.push(`scene ${id}：绑定被替换`);
  }
  for (const id of before.keys()) if (!after.has(id)) changes.push(`scene ${id}：绑定被移除`);
  return changes;
}

async function computeProjectedGraph(
  projectDir: string,
  actions: SceneGraphAction[],
): Promise<{ ok: true; graph: SceneGraph } | { ok: false; message: string }> {
  const readResult = await readSceneGraph(projectDir);
  if (readResult.status === 'corrupt') {
    return {
      ok: false,
      message: `场景结构更新被拒：${readResult.reason}。请先在项目设定文件中修复或移除损坏的 scene_graph，再重新提交增量编辑。`,
    };
  }
  const current = readResult.graph;

  const expandedActions: SceneGraphAction[] = [];
  for (const a of actions) {
    if (a.op === 'fork_branch') expandedActions.push(...expandForkBranch(current, a));
    else expandedActions.push(a);
  }

  const projected = applySceneGraphActions(current, expandedActions);
  const validated = sceneGraphSchema.safeParse(projected);
  if (!validated.success) {
    return {
      ok: false,
      message: `场景结构更新被拒：投影后的结构数据校验失败（${validated.error.message}）。add 边须完整（id/from/to/type），add 线须完整（id/name）。`,
    };
  }
  const firstDuplicateId = (nodes: SceneGraph['nodes']): string | undefined => {
    const seen = new Set<string>();
    for (const node of nodes) {
      if (seen.has(node.id)) return node.id;
      seen.add(node.id);
    }
    return undefined;
  };
  const duplicateId = firstDuplicateId(current.nodes) ?? firstDuplicateId(validated.data.nodes);
  if (
    duplicateId !== undefined &&
    [...current.nodes, ...validated.data.nodes].some((n) => n.timePlanRef)
  ) {
    return {
      ok: false,
      message: `场景结构更新被拒：场景图存在重复节点 id（${duplicateId}），绑定比对在重复 id 上不可靠（损坏数据）。请先修复重复 id 后再执行结构操作。`,
    };
  }
  const bindingChanges = planBindingChanges(current, validated.data);
  if (bindingChanges.length > 0) {
    const shown = bindingChanges.slice(0, 8);
    const tail =
      bindingChanges.length > shown.length ? `；另 ${bindingChanges.length - shown.length} 处` : '';
    return {
      ok: false,
      message: `场景结构更新被拒：操作会改变作者时间计划绑定（${shown.join('；')}${tail}）。结构操作不能新增、替换或移除 timePlanRef——绑定与解绑只能经 scene_graph_update {planChange}（作者计划路线：whole-book-author-plan 资格 + 源 CAS + 项目锁）。删除已绑定场景前须先用 planChange 显式解绑。`,
    };
  }
  try {
    assertScenePlanStateUnchanged(current, validated.data);
  } catch (error) {
    return {
      ok: false,
      message: `场景结构更新被拒：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return { ok: true, graph: validated.data };
}

/** scene_graph_update：bounded action enum 投影并按 autoApply 落盘或返 field_patch。 */
const SCENE_CASCADE_SIBLING_FIELDS: readonly CreativeFieldKey[] = [
  'promise_registry',
  'info_release_map',
  'emotion_curve',
  'pacing_curve',
];

async function scanSceneRemovalImpacts(
  projectDir: string,
  actions: readonly SceneGraphAction[],
): Promise<{
  removedSceneIds: string[];
  deleteImpacts: DeleteImpactScanSummary[];
  doc: Record<string, unknown> | null;
}> {
  const removedSceneIds = [
    ...new Set(actions.filter((a) => a.op === 'remove_scene').map((a) => a.id)),
  ];
  if (removedSceneIds.length === 0) return { removedSceneIds: [], deleteImpacts: [], doc: null };
  try {
    const { loadProject } = await import('../../sync');
    const doc = loadProject(projectDir) as Record<string, unknown> | null;
    if (!doc) return { removedSceneIds, deleteImpacts: [], doc: null };
    const deleteImpacts: DeleteImpactScanSummary[] = [];
    for (const sceneId of removedSceneIds) {
      const impact = scanDeleteImpactForScene(doc as DeleteImpactProjectSnapshot, sceneId);
      if (impact.totalCount > 0) deleteImpacts.push(impact);
    }
    return { removedSceneIds, deleteImpacts, doc };
  } catch {
    return { removedSceneIds, deleteImpacts: [], doc: null };
  }
}

function formatSceneDeleteImpacts(impacts: readonly DeleteImpactScanSummary[]): string {
  if (impacts.length === 0) return '';
  const lines = impacts.map((impact) => {
    const parts: string[] = [];
    if (impact.counts.scene_graph > 0) parts.push(`scene_graph ${impact.counts.scene_graph} 处`);
    if (impact.counts.narrativeTimePlans > 0)
      parts.push(`narrativeTime.plans ${impact.counts.narrativeTimePlans} 条`);
    if (impact.counts.promiseArrangements > 0)
      parts.push(`promise_registry.arrangements ${impact.counts.promiseArrangements} 条`);
    if (impact.counts.promiseBeats > 0)
      parts.push(`promise_registry.beats ${impact.counts.promiseBeats} 条`);
    if (impact.counts.emotionCurvePoints > 0)
      parts.push(`emotion_curve.points ${impact.counts.emotionCurvePoints} 个`);
    if (impact.counts.chapters > 0) parts.push(`chapters ${impact.counts.chapters} 处`);
    return `- 场景 ${impact.targetId}（共 ${impact.totalCount} 处引用）：${parts.join('、') || '关联引用'}`;
  });
  return `\n受影响下游引用清单：\n${lines.join('\n')}`;
}

function buildSceneCascadeSiblingPatches(
  doc: Record<string, unknown> | null,
  removedSceneIds: readonly string[],
): Array<{ field: CreativeFieldKey; data: unknown }> {
  if (!doc || removedSceneIds.length === 0) return [];
  const working: Record<string, unknown> = structuredClone(doc);
  const touched = new Set<CreativeFieldKey>();
  for (const sceneId of removedSceneIds) {
    const cleanup = buildCascadeCleanupForScene(working as DeleteImpactProjectSnapshot, sceneId);
    for (const field of SCENE_CASCADE_SIBLING_FIELDS) {
      if (cleanup.changedFields[field as keyof DeleteImpactProjectSnapshot] !== undefined) {
        working[field] = cleanup.changedFields[field as keyof DeleteImpactProjectSnapshot];
        touched.add(field);
      }
    }
  }
  return [...touched].map((field) => ({ field, data: working[field] }));
}

export const sceneGraphUpdateHandler: ToolHandler = async ({
  params,
  projectDir,
  abort,
  readContext,
  validateReadContext,
}) => {
  const rawActions = (params as { actions?: unknown }).actions;
  let actionList: unknown[] = [];
  if (Array.isArray(rawActions)) {
    actionList = rawActions;
  } else if (
    (params as { planChange?: unknown }).planChange === undefined &&
    typeof rawActions === 'string' &&
    rawActions.trim().startsWith('[')
  ) {
    try {
      const parsed: unknown = JSON.parse(rawActions.trim());
      if (Array.isArray(parsed)) actionList = parsed;
    } catch {
      // Leave invalid strings to empty/parse handling.
    }
  }
  // Story 7.4：leader 调时传 autoApply:true → 自动落盘 creative field（绕开 PatchReview，mirror DW-4）。
  // leader / 工作台手 authoring 调缺省 false → field_patch envelope 走 UI patch-review（1.3 既有行为不变）。
  const autoApply = (params as { autoApply?: unknown }).autoApply === true;
  const previewDeleteImpact =
    (params as { previewDeleteImpact?: unknown }).previewDeleteImpact === true;
  const cascadeCleanup = (params as { cascadeCleanup?: unknown }).cascadeCleanup === true;

  // Author time-plan mode (wiring macro 2026-10-23; route fix per root message227): planChange is
  // the only commit on this tool and takes the request to the author-plan branch BEFORE any
  // structural action handling — the wrapper forces autoApply true for mutating tools and the
  // commit applies directly (no product patch-review envelope), mixed actions+plan ops are
  // refused, and authorization comes from the host read-context scope plus the wrapper's native
  // workbench-effect gate, not from params. Previews live on scene_graph_read planPreview.
  const planChange = (params as { planChange?: unknown }).planChange;
  const legacyPlanCommit = (params as { planCommit?: unknown }).planCommit;
  if (legacyPlanCommit !== undefined) {
    // Refuse the retired route explicitly instead of silently ignoring the key — a stale caller
    // must not get a no-op structural response that reads as success.
    return authorPlanRefusal(
      'scene_graph_update',
      'invalid-input',
      'planCommit 已下线：作者时间计划提交请改传 planChange（预览走 scene_graph_read 的 planPreview）。',
      'none',
    );
  }
  if (planChange !== undefined) {
    // Trust-boundary: a non-array actions value alongside a plan op is malformed caller intent,
    // not an empty action list — refusing beats silently dropping half of the request.
    if (rawActions !== undefined && !Array.isArray(rawActions)) {
      return authorPlanRefusal(
        'scene_graph_update',
        'invalid-input',
        'actions 必须是结构操作数组；与作者时间计划变更混传的非数组 actions 已整体拒绝。',
        'none',
      );
    }
    return runAuthorPlanChange(
      { projectDir, abort, readContext, validateReadContext },
      planChange,
      actionList.length,
    );
  }

  // Trust-boundary: normalize common snake_case `episode_id` alias on scene ops
  // before parsing through the discriminated-union schema, without weakening validation.
  const normalizeSceneActionAlias = (raw: unknown): unknown => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const rec = raw as Record<string, unknown>;
    let next: Record<string, unknown> = rec;
    if (
      (rec.op === 'add_scene' || rec.op === 'update_scene') &&
      rec.scene &&
      typeof rec.scene === 'object' &&
      !Array.isArray(rec.scene)
    ) {
      const scene = rec.scene as Record<string, unknown>;
      if (
        scene.episodeId === undefined &&
        typeof scene.episode_id === 'string' &&
        scene.episode_id.trim().length > 0
      ) {
        const { episode_id, ...rest } = scene;
        next = { ...next, scene: { ...rest, episodeId: episode_id.trim() } };
      }
    }
    if (
      rec.op === 'update_scene' &&
      rec.patch &&
      typeof rec.patch === 'object' &&
      !Array.isArray(rec.patch)
    ) {
      const patch = rec.patch as Record<string, unknown>;
      if (
        patch.episodeId === undefined &&
        typeof patch.episode_id === 'string' &&
        patch.episode_id.trim().length > 0
      ) {
        const { episode_id, ...rest } = patch;
        next = { ...next, patch: { ...rest, episodeId: episode_id.trim() } };
      }
    }
    return next;
  };
  let actions: SceneGraphAction[];
  try {
    actions = actionList.map((a) => sceneGraphActionSchema.parse(normalizeSceneActionAlias(a)));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      title: 'scene_graph_update',
      output: `场景结构更新被拒：操作格式无效（${reason}）。可用操作为 add_scene（可含 episodeId/title/summary/storyTime/role/assetRefs）/update_scene/remove_scene/add_edge（需 id/from/to/type）/remove_edge/add_line（需 id/name）/update_line/remove_line。`,
      ...(autoApply
        ? {
            isError: true,
            metadata: {
              ok: false,
              applied: false,
              reason: 'invalid-action-schema',
              nativeLeafDisposition: { status: 'failed-no-effect' },
            },
          }
        : {}),
    };
  }

  let docForTrack: Record<string, unknown> | null = null;
  try {
    const { loadProject } = await import('../../sync');
    docForTrack = (loadProject(projectDir) as Record<string, unknown> | null) ?? null;
  } catch {
    docForTrack = null;
  }
  const sceneTargetIds = actions.flatMap((a) => {
    const rec = a as unknown as Record<string, unknown>;
    const ids: string[] = [];
    for (const k of ['id', 'sceneId', 'lineId', 'edgeId', 'from', 'to', 'episodeId']) {
      if (typeof rec[k] === 'string' && rec[k]) ids.push(rec[k] as string);
    }
    if (rec.scene && typeof rec.scene === 'object') {
      const s = rec.scene as Record<string, unknown>;
      if (typeof s.id === 'string') ids.push(s.id);
      if (typeof s.episodeId === 'string') ids.push(s.episodeId);
    }
    if (rec.edge && typeof rec.edge === 'object') {
      const e = rec.edge as Record<string, unknown>;
      if (typeof e.from === 'string') ids.push(e.from);
      if (typeof e.to === 'string') ids.push(e.to);
    }
    return ids;
  });
  const sceneTrackGuard = checkCreativeFieldWriteAllowedForTrack({
    projectDir,
    doc: docForTrack,
    payload: actions,
    readContext,
    targetIds: sceneTargetIds,
    fieldLabel: 'scene_graph_update',
  });
  if (!sceneTrackGuard.allowed) {
    return {
      title: 'scene_graph_update',
      output: sceneTrackGuard.message!,
      isError: true,
      metadata: {
        ok: false,
        applied: false,
        reason: sceneTrackGuard.reason,
        ...(autoApply ? { nativeLeafDisposition: { status: 'failed-no-effect' } } : {}),
      },
    };
  }

  // P0-08: delete impact preview mode — zero writes, returns full downstream reference inventory.
  if (previewDeleteImpact) {
    const scan = await scanSceneRemovalImpacts(projectDir, actions);
    const impactText = formatSceneDeleteImpacts(scan.deleteImpacts);
    return {
      title: 'scene_graph_update',
      output:
        scan.deleteImpacts.length > 0
          ? `场景删除影响预览（未写入磁盘）：待删场景存在下游引用，可由作者确认后传 cascadeCleanup: true 执行级联清理。${impactText}`
          : '场景删除影响预览（未写入磁盘）：未检出任何下游悬空引用，可安全删除。',
      metadata: {
        type: 'delete_impact_preview',
        ok: true,
        applied: false,
        deleteImpacts: scan.deleteImpacts,
      },
    };
  }

  // ── autoApply 路径：leader 自动落盘（mirror 6.5 promiseLedgerHandlers autoApply + 6.3 DW-4 + 6.6 world-state 自动写）──
  // 经 withProjectLock 串行化 read-modify-write（read + project + onFieldEdited 一原子单元，防并发编辑丢更新）。
  // onFieldEdited 内部 loadProject→mutate→save（source='agent'）；lock 保证 read 与 onFieldEdited 内 read 间无并发写。
  if (autoApply) {
    let writerStarted = false;
    try {
      return await withProjectLock(projectDir, async () => {
        const removalScan = await scanSceneRemovalImpacts(projectDir, actions);
        const result = await computeProjectedGraph(projectDir, actions);
        if (!result.ok) {
          return {
            title: 'scene_graph_update',
            output: result.message,
            isError: true,
            metadata: {
              ok: false,
              applied: false,
              reason: 'projection-validation-failed',
              nativeLeafDisposition: { status: 'failed-no-effect' },
            },
          };
        }
        const graph = result.graph;
        // BMad CR-005：空操作短路——actions 空 / 投影后 graph 与 current 相同 → 不调 onFieldEdited（免虚假
        // version bump + markStaleFields）。对比 projected vs current graph（JSON 纯 equality，非浅比较）。
        // current 读自 readSceneGraph（lock 保证 read 与 onFieldEdited 间无并发写）。
        const currentRead = await readSceneGraph(projectDir);
        const currentGraph = currentRead.status === 'ok' ? currentRead.graph : null;
        const isNoChange =
          actions.length === 0 ||
          (currentGraph !== null && JSON.stringify(graph) === JSON.stringify(currentGraph));
        if (isNoChange) {
          return {
            title: 'scene_graph_update',
            output: '场景结构无变化（空操作），未落盘、未更新版本号。',
            metadata: {
              ok: true,
              applied: false,
              reason: 'no_change',
              nativeLeafDisposition: { status: 'failed-no-effect' },
            },
          };
        }
        // dynamic import local-bff（mirror readSceneGraph / infoReleaseHandlers 的 dynamic import 模式，
        // 避 shell 静态依赖 local-bff）。
        const { applyFieldPatchesWithSkipped, onFieldEdited } = await import('../../sync');
        const native = await assertNativeChapterSourceCurrent(projectDir);
        const beforeDocument = readNativeChapterProjectDocumentWithSha(projectDir);
        const before = beforeDocument.doc;
        const fieldMeta = (before.field_metadata ?? {}) as Record<
          string,
          { locked?: boolean; version?: number } | undefined
        >;
        const cascadeAppliedFields: CreativeFieldKey[] = [];
        const cascadeSkippedLockedFields: CreativeFieldKey[] = [];
        const unlockedSiblingPatches: Array<{
          field: CreativeFieldKey;
          action: 'set';
          data: unknown;
          fieldVersion: number;
          generatedBy: string;
        }> = [];
        if (cascadeCleanup && removalScan.removedSceneIds.length > 0) {
          const siblingPatches = buildSceneCascadeSiblingPatches(
            before,
            removalScan.removedSceneIds,
          );
          for (const sp of siblingPatches) {
            if (fieldMeta[sp.field]?.locked) {
              cascadeSkippedLockedFields.push(sp.field);
              continue;
            }
            cascadeAppliedFields.push(sp.field);
            unlockedSiblingPatches.push({
              field: sp.field,
              action: 'set',
              data: sp.data,
              fieldVersion: (fieldMeta[sp.field]?.version ?? 0) + 1,
              generatedBy: 'scene_graph_update',
            });
          }
        }
        if (native || unlockedSiblingPatches.length > 0) {
          const { projectDocumentSchema } = await import('@closure/shared-contracts');
          const nextDoc: Record<string, unknown> = { ...before, scene_graph: graph };
          for (const sp of unlockedSiblingPatches) {
            nextDoc[sp.field === 'outline' ? 'outline_v2' : sp.field] = sp.data;
          }
          const docCheck = projectDocumentSchema.safeParse(nextDoc);
          if (!docCheck.success) {
            return {
              title: 'scene_graph_update',
              output: `场景结构写入被拒（项目设定整体契约校验未通过，未修改文件）：${docCheck.error.message}`,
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
        if (unlockedSiblingPatches.length > 0 && fieldMeta.scene_graph?.locked) {
          throw new Error('Field "scene_graph" is locked');
        }
        writerStarted = true;
        native?.markEffectStarted();
        if (unlockedSiblingPatches.length > 0) {
          const allPatches = [
            {
              field: 'scene_graph' as CreativeFieldKey,
              action: 'set' as const,
              data: graph,
              fieldVersion: (fieldMeta.scene_graph?.version ?? 0) + 1,
              generatedBy: 'scene_graph_update',
            },
            ...unlockedSiblingPatches,
          ];
          const applied = applyFieldPatchesWithSkipped(projectDir, {
            runId: native
              ? `workbench:${native.occurrenceKey}`
              : `scene-graph-cascade:${Date.now()}`,
            createdAt: new Date().toISOString(),
            patches: allPatches,
          });
          if (applied.skipped.length > 0) {
            throw new Error(
              `scene-graph-cascade-skipped:${applied.skipped.map((s) => s.field).join(',')}`,
            );
          }
        } else {
          onFieldEdited(projectDir, 'scene_graph', graph, {
            source: 'agent',
            reason: '7.4 Director atomic-edit 自动落盘（非人决策，leader 调度）',
          });
        }
        const afterDocument = readNativeChapterProjectDocumentWithSha(projectDir);
        const appliedFields: CreativeFieldKey[] = ['scene_graph', ...cascadeAppliedFields];
        const targets = new Map<
          string,
          ReturnType<typeof nativeChapterCreativeMutations>['targets'][number]
        >();
        for (const field of appliedFields) {
          for (const target of nativeChapterCreativeMutations(field, before, afterDocument.doc, {
            before: beforeDocument,
            after: afterDocument,
          }).targets) {
            const key =
              target.kind === 'creative-field' ? `field:${target.field}` : JSON.stringify(target);
            targets.set(key, target);
          }
        }
        const mutation = nativeChapterSourceMutationSchema.parse({
          version: 1,
          targets: [...targets.values()],
        });
        await native?.recordSourceMutation(mutation);
        const sceneCount = graph.nodes.length;
        const edgeCount = graph.edges.length;
        const lineCount = graph.lines.length;
        const cascadeNote =
          cascadeAppliedFields.length > 0
            ? `\n已同步级联清理下游引用字段：${cascadeAppliedFields.join('、')}。`
            : removalScan.deleteImpacts.length > 0
              ? formatSceneDeleteImpacts(removalScan.deleteImpacts)
              : '';
        return {
          title: 'scene_graph_update',
          output: `场景结构已生效（${sceneCount} 场、${edgeCount} 边、${lineCount} 线，已写入项目设定）。${cascadeNote}`,
          metadata: {
            ok: true,
            applied: true,
            nativeChapterSourceMutation: mutation,
            data: structureOnlyProjection(graph),
            sceneCount,
            edgeCount,
            lineCount,
            ...(removalScan.deleteImpacts.length > 0
              ? { deleteImpacts: removalScan.deleteImpacts }
              : {}),
            ...(cascadeAppliedFields.length > 0
              ? { cascadeCleanedFields: cascadeAppliedFields }
              : {}),
            ...(cascadeSkippedLockedFields.length > 0 ? { cascadeSkippedLockedFields } : {}),
          },
          // A2：onFieldEdited 同步落盘完成（空操作 no-change 分支不落盘也不附着）。
          ...effectApplied('scene_graph_update:autoApply'),
        };
      });
    } catch (err) {
      // onFieldEdited throws on locked field（用户锁 scene_graph 拒自动改）/ save failure / parse fail →
      // graceful（leader 记 warn 不破 chain，mirror promiseLedgerHandlers autoApply graceful）。
      // BMad CR-010：getLogger 结构化日志（含 sessionId/projectId 上下文），非 console.warn。
      const reason = err instanceof Error ? err.message : String(err);
      getLogger().warn({ err: reason, projectDir }, '[scene_graph] autoApply landing failed');
      return {
        title: 'scene_graph_update',
        output: `场景结构自动生效失败：${reason}。${writerStarted ? '落盘结果无法确认，需先核对本次操作。' : '操作未落盘。'}`,
        metadata: {
          ok: false,
          ...(writerStarted
            ? { nativeChapterSourceMutationUncertain: true }
            : { applied: false, nativeLeafDisposition: { status: 'failed-no-effect' } }),
        },
      };
    }
  }

  // ── leader PatchReview 路径（默认，1.3 既有行为不变）：field_patch envelope → UI patch-review → syncField → onFieldEdited ──
  const removalScan = await scanSceneRemovalImpacts(projectDir, actions);
  const result = await computeProjectedGraph(projectDir, actions);
  if (!result.ok) {
    return { title: 'scene_graph_update', output: result.message };
  }
  const projectedGraph = result.graph;
  const cascadeFieldPatches =
    cascadeCleanup && removalScan.removedSceneIds.length > 0
      ? buildSceneCascadeSiblingPatches(removalScan.doc, removalScan.removedSceneIds).map((sp) => ({
          type: 'field_patch',
          field: sp.field,
          action: 'set' as const,
          data: sp.data,
        }))
      : [];

  const sceneCount = projectedGraph.nodes.length;
  const edgeCount = projectedGraph.edges.length;
  const lineCount = projectedGraph.lines.length;
  return {
    title: 'scene_graph_update',
    output:
      `场景结构更新已备好：${sceneCount} 场、${edgeCount} 边、${lineCount} 线。请在补丁面板审阅——确认后写入项目设定（审阅时会对暂存的结构跑校验）。` +
      (removalScan.deleteImpacts.length > 0
        ? formatSceneDeleteImpacts(removalScan.deleteImpacts)
        : '') +
      (cascadeFieldPatches.length > 0
        ? `\n已附带 ${cascadeFieldPatches.length} 项级联清理补丁（${cascadeFieldPatches.map((p) => p.field).join('、')}）。`
        : ''),
    metadata: {
      type: 'field_patch',
      field: 'scene_graph',
      action: 'set',
      data: projectedGraph,
      ...(removalScan.deleteImpacts.length > 0 ? { deleteImpacts: removalScan.deleteImpacts } : {}),
      ...(cascadeFieldPatches.length > 0 ? { cascadeFieldPatches } : {}),
    },
  };
};
