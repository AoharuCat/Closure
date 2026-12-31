import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import {
  atlasSyncExtendedProposeParamsSchema,
  atlasSyncProposalSelectionSchema,
  buildStoryPatchesFromDescriptor,
  type AtlasStoryChangeDescriptor,
  type AtlasSyncExtendedProposeParams,
  type AtlasSyncProposeParams,
} from '@closure/shared-contracts';
import { extractAtlasBindingTargetId } from '@closure/shared-contracts/server';
import {
  readAtlasDocument,
  type AtlasWorkspace,
  type Condition,
  type Connection,
  type SpatialObject,
  type StoryPatch,
} from '@closure/shared-contracts/atlas';
import { readProjectDocumentAssembledSync } from './readShardedProjectYaml';
import { defineTool } from './define';
import { registry } from './registry';
import type { NativeTurnReference, ToolContext } from '../types';

function original(ctx: ToolContext, tool: string) {
  const ref = ctx.nativeTurnReference;
  if (
    !ref?.toolOccurrence ||
    ref.toolOccurrence.toolName !== tool ||
    ref.sessionId !== ctx.sessionId
  )
    throw new Error('atlas-sync-live-native-original-required');
  return ref;
}

export const atlasSyncProposeTool = defineTool({
  id: 'atlas_sync_propose',
  parameters: atlasSyncExtendedProposeParamsSchema,
  description:
    'Propose spatial map updates for an accepted story source, supporting incremental design revisions (intent="design_revision") and story-driven spatial changes (intent="story_change": update_object_state, update_connection_condition, or destroy_or_seal). Records exact sources and diffs without reviewing or writing to the map; use atlas_operation(kind="bootstrap_workspace") to initialize an empty map.',
  async execute(params, ctx) {
    if (!ctx.skillExecutor?.atlasSyncPropose)
      throw new Error('atlas-sync-native-supplier-unavailable');
    return {
      title: 'atlas_sync_propose',
      output: JSON.stringify(
        await ctx.skillExecutor.atlasSyncPropose(
          ctx.sessionId,
          params as unknown as AtlasSyncProposeParams,
          original(ctx, 'atlas_sync_propose'),
          ctx.abort,
        ),
      ),
    };
  },
});

export const atlasSyncReviewParamsSchema = z
  .object({ proposal: atlasSyncProposalSelectionSchema })
  .strict();
export const atlasSyncReviewTool = defineTool({
  id: 'atlas_sync_review',
  parameters: atlasSyncReviewParamsSchema,
  description:
    'Review a proposed map revision or story-driven spatial change against existing chapter prose using the read-only reviewer role. Retains differences without modifying the map whenever coverage is insufficient, conflicting, or uncertain.',
  async execute(params, ctx) {
    if (!ctx.skillExecutor?.atlasSyncReview)
      throw new Error('atlas-sync-native-supplier-unavailable');
    return {
      title: 'atlas_sync_review',
      output: JSON.stringify(
        await ctx.skillExecutor.atlasSyncReview(
          ctx.sessionId,
          params.proposal,
          original(ctx, 'atlas_sync_review'),
          { abort: ctx.abort, spawnDepth: ctx.spawnDepth, emitChildEvent: ctx.emitChildEvent },
        ),
      ),
    };
  },
});

export const atlasSyncApplyParamsSchema = z
  .object({
    proposal: atlasSyncProposalSelectionSchema,
    review: z
      .object({
        kind: z.literal('live-tool'),
        sourceMessageId: z.string().regex(/^pi@[1-9][0-9]*$/),
        callId: z.string().min(1).max(4096),
        callIndex: z.number().int().nonnegative().max(127),
        toolName: z.literal('atlas_sync_review'),
      })
      .strict(),
  })
  .strict();

export const atlasSyncApplyTool = defineTool({
  id: 'atlas_sync_apply',
  parameters: atlasSyncApplyParamsSchema,
  description:
    'Apply an approved, conflict-free map addition or story-driven spatial change within the author-permitted scope. Re-verifies source basis, prose coverage, locks, and map revision before writing, returning a verified receipt or unknown status.',
  async execute(params, ctx) {
    if (!ctx.skillExecutor?.atlasSyncApply)
      throw new Error('atlas-sync-native-supplier-unavailable');
    // Native Atlas owns the actual approved decision and effect. This tool does
    // not enter nativeOperationTool's chapter-confirmation wrapper.
    return {
      title: 'atlas_sync_apply',
      output: JSON.stringify(
        await ctx.skillExecutor.atlasSyncApply(
          ctx.sessionId,
          params,
          original(ctx, 'atlas_sync_apply'),
          ctx.abort,
        ),
      ),
    };
  },
});

export interface AtlasBootstrapHint {
  bootstrapSuggested: boolean;
  action: 'bootstrap_workspace';
  baseRevision: 0;
  detectedLocationIds: string[];
}

export interface AtlasSyncCandidate {
  locationObjectId: string;
  locationTitle: string;
  subjectId: string;
  path: string;
  patchSummary: string;
  suggestedIntent: 'design_revision' | 'story_change';
  proposedDelta: {
    collection: 'objects' | 'connections' | 'features';
    note: string;
  };
  storyChangeDescriptor?: AtlasStoryChangeDescriptor;
  storyPatches?: StoryPatch[];
}

export interface PostAcceptAtlasSyncOutcome {
  status:
    | 'skipped-not-accepted'
    | 'skipped-no-atlas'
    | 'no-spatial-deltas'
    | 'proposed-pending-review'
    | 'dispatched-for-review';
  workspaceRevision?: number;
  candidates: AtlasSyncCandidate[];
  dispatchedCount?: number;
  bootstrapHint?: AtlasBootstrapHint;
  error?: string;
}

// ── Wave 8 Stage 0.2: 写后三步自动回流（自动审核 → 改前自动存档 → 自动落稿）进程内桥接契约 ──
// 对齐 w8-s0-shell-p0（#547）与 chapter-chain.ts 消费端：agent 不反向依赖 shell，通过模块级
// setPostAcceptAtlasAutoReflowHandler 注入与 deps 可注入双轨对接宿主自动回流管线。

export type AtlasSyncConflictReason =
  | 'author-lock'
  | 'hard-plot-conflict'
  | 'spatial-conflict'
  | 'review-uncertain'
  | 'preimage-or-validation-conflict';

export interface AtlasSyncConflictFinding {
  code: string;
  target?: { collection: 'objects' | 'connections' | 'features'; id: string };
  message: string;
  anchors?: Array<{
    chapterId: string;
    startByte: number;
    endByte: number;
    quoteSha256: string;
  }>;
}

export interface AtlasSyncConflictSummary {
  id: string;
  projectId: string;
  status: 'open' | 'resolved' | 'dismissed';
  reason: AtlasSyncConflictReason;
  summary: string;
  source: {
    episodeId?: string;
    chapterId?: string;
    operationId?: string;
    locationObjectId?: string;
    locationId?: string;
    intent?: 'design_revision' | 'story_change';
  };
  targetIds: string[];
  lockedTargetIds: string[];
  findings: AtlasSyncConflictFinding[];
  diagnostics: Array<{ code: string; message: string }>;
  createdAt: string;
  updatedAt: string;
}

export type AtlasPostWriteSemanticReviewCallback = (context: {
  workspace: unknown;
  command: unknown;
}) => Promise<unknown> | unknown;

export interface AtlasPostWriteAutoReflowInput {
  projectPath: string;
  episodeId?: string;
  chapterId?: string;
  sessionId?: string;
  workspaceRevision: number;
  candidates: AtlasSyncCandidate[];
  signal?: AbortSignal;
  /**
   * Wave 8 Stage 0 M-2：写后实时 `atlas_sync_review` 只读语义连贯性审核回调。
   * 返回与 `@closure/shared-contracts` `AtlasSyncReviewResult` 兼容的审核结论（无矛盾 / 硬矛盾 / unknown fail-closed）；
   * 缺省时由宿主侧按 fail-closed 策略处理，绝不伪造通过。
   */
  review?: AtlasPostWriteSemanticReviewCallback;
}

export type PostAcceptAtlasAutoReflowInput = AtlasPostWriteAutoReflowInput;

export interface AtlasPostWriteAutoReflowItemResult {
  status:
    | 'applied'
    | 'deferred-to-conflict-inbox'
    | 'skipped-no-atlas'
    | 'skipped-unsupported-candidate';
  applied: boolean;
  revision?: number;
  reason?: AtlasSyncConflictReason;
  conflictId?: string;
}

export interface AtlasPostWriteAutoReflowOutcome {
  appliedCount: number;
  conflictCount: number;
  skippedCount: number;
  conflicts: AtlasSyncConflictSummary[];
  results: AtlasPostWriteAutoReflowItemResult[];
}

export type PostAcceptAtlasAutoReflowHandler = (
  input: AtlasPostWriteAutoReflowInput,
) => Promise<AtlasPostWriteAutoReflowOutcome>;

let _postAcceptAtlasAutoReflowHandler: PostAcceptAtlasAutoReflowHandler | undefined;

/** 注册/清理写后 Atlas 自动回流进程内桥接器（mirror setExecuteToolFn；测试传 undefined 还原）。 */
export function setPostAcceptAtlasAutoReflowHandler(
  fn: PostAcceptAtlasAutoReflowHandler | undefined,
): void {
  _postAcceptAtlasAutoReflowHandler = fn;
}

/** 读取当前已注册的写后 Atlas 自动回流桥接器（供 chapter-chain 消费 atlasSyncProposals）。 */
export function getPostAcceptAtlasAutoReflowHandler():
  | PostAcceptAtlasAutoReflowHandler
  | undefined {
  return _postAcceptAtlasAutoReflowHandler;
}

const SPATIAL_PATH_RE =
  /^\/?(location|connected_to|exit|exits|passage|route|structure|damage|destroyed|barrier|seal|sealed|collapse|collapsed|condition|state|status|region|map)\b/i;
const DESTROY_KEYWORDS_RE =
  /(摧毁|坍塌|崩塌|炸毁|损毁|断裂|焚毁|毁灭|倒塌|彻底毁坏|collapsed|destroyed|demolished|ruined)/i;
const SEAL_KEYWORDS_RE =
  /(封印|封锁|封闭|结界开启|锁死|禁制封闭|断绝通行|sealed|blocked|locked_down|barricaded)/i;
const CONDITION_PATH_RE =
  /\/?(connected_to|exit|exits|passage|route|condition|bridge|gate|door|portal)\b/i;
const ATLAS_SYNC_CANDIDATES_CAP = 16;

function isChapterAcceptedForAtlasSync(artifacts: Readonly<Record<string, unknown>>): boolean {
  const routeDecision = artifacts['route_decision'] as { decision?: unknown } | undefined;
  if (
    routeDecision &&
    typeof routeDecision === 'object' &&
    typeof routeDecision.decision === 'string'
  ) {
    return routeDecision.decision === 'accept_as_truth';
  }
  return Boolean(artifacts['chapter_accept'] || artifacts['native_manual_pre_extraction_landing']);
}

export function detectAtlasBootstrapHint(
  projectPath: string,
  artifacts: Readonly<Record<string, unknown>>,
): AtlasBootstrapHint | undefined {
  const locationIds = new Set<string>();
  const collectCards = (cards: unknown) => {
    if (!Array.isArray(cards)) return;
    for (const c of cards) {
      if (!c || typeof c !== 'object') continue;
      const rec = c as Record<string, unknown>;
      if (rec.type === 'location' && typeof rec.id === 'string' && rec.id.trim()) {
        locationIds.add(rec.id.trim());
      }
    }
  };
  collectCards(artifacts['asset_cards']);
  if (locationIds.size === 0 && projectPath) {
    try {
      const yamlPath = resolve(projectPath, 'project.yaml');
      if (existsSync(yamlPath)) {
        const parsed = readProjectDocumentAssembledSync(projectPath);
        if (parsed && typeof parsed === 'object') {
          collectCards((parsed as Record<string, unknown>).asset_cards);
        }
      }
    } catch {
      // ignore
    }
  }
  const physical = artifacts['world_events.physical'] as
    | {
        patches?: Array<{ subjectId?: unknown; path?: unknown }>;
      }
    | undefined;
  if (Array.isArray(physical?.patches)) {
    for (const p of physical!.patches) {
      if (
        p &&
        typeof p.subjectId === 'string' &&
        typeof p.path === 'string' &&
        SPATIAL_PATH_RE.test(p.path)
      ) {
        locationIds.add(p.subjectId);
      }
    }
  }
  if (locationIds.size === 0) return undefined;
  return {
    bootstrapSuggested: true,
    action: 'bootstrap_workspace',
    baseRevision: 0,
    detectedLocationIds: [...locationIds].slice(0, 32),
  };
}

function findObjectByLocationKey(
  workspace: AtlasWorkspace,
  rawKey: string,
): SpatialObject | undefined {
  const objs = workspace.objects ?? {};
  const normalized = extractAtlasBindingTargetId(rawKey, 'location') ?? rawKey;
  if (objs[rawKey]) return objs[rawKey];
  if (objs[normalized]) return objs[normalized];
  const byLocationId = Object.values(objs).find(
    (o) => o.locationId === rawKey || o.locationId === normalized,
  );
  if (byLocationId) return byLocationId;
  for (const binding of Object.values(workspace.bindings ?? {})) {
    if (binding.targetKind !== 'location') continue;
    const targetId = extractAtlasBindingTargetId(binding, 'location');
    if (targetId && (targetId === normalized || targetId === rawKey)) {
      const boundObj = objs[binding.objectId];
      if (boundObj) return boundObj;
    }
  }
  return undefined;
}

function resolveTargetLocationObject(
  workspace: AtlasWorkspace,
  subjectId: string,
  value: unknown,
  episodeLocationIds: readonly string[],
): SpatialObject | undefined {
  const direct = findObjectByLocationKey(workspace, subjectId);
  if (direct) return direct;
  if (typeof value === 'string' && value.startsWith('subject://')) {
    const refId = value.slice('subject://'.length);
    const refObj = findObjectByLocationKey(workspace, refId);
    if (refObj) return refObj;
  }
  for (const locId of episodeLocationIds) {
    const matched = findObjectByLocationKey(workspace, locId);
    if (matched) return matched;
  }
  return undefined;
}

function resolveMatchingConnection(
  workspace: AtlasWorkspace,
  fromObjId: string,
  subjectId: string,
  value: unknown,
): Connection | undefined {
  const conns = workspace.connections ?? {};
  if (conns[subjectId]) return conns[subjectId];
  const targetStr =
    typeof value === 'string' && value.startsWith('subject://')
      ? value.slice('subject://'.length)
      : typeof value === 'string'
        ? value
        : '';
  const objs = workspace.objects ?? {};
  const targetObjId =
    targetStr && objs[targetStr]
      ? targetStr
      : targetStr
        ? Object.values(objs).find((o) => o.locationId === targetStr || o.title === targetStr)
            ?.objectId
        : undefined;

  return Object.values(conns).find((conn) => {
    const cFrom = conn.from?.objectId;
    const cTo = (conn.destination as { objectId?: string } | undefined)?.objectId;
    if (targetObjId) {
      return (
        (cFrom === fromObjId && cTo === targetObjId) || (cFrom === targetObjId && cTo === fromObjId)
      );
    }
    return cFrom === fromObjId || cTo === fromObjId;
  });
}

function buildStoryChangeCandidateMetadata(
  workspace: AtlasWorkspace,
  matchedObj: SpatialObject,
  subjectId: string,
  patchPath: string,
  value: unknown,
  summary: string,
): { descriptor: AtlasStoryChangeDescriptor; patches: StoryPatch[] } | undefined {
  const combinedSignal = `${patchPath} ${typeof value === 'string' ? value : JSON.stringify(value ?? '')} ${summary}`;
  const isDestroy =
    DESTROY_KEYWORDS_RE.test(combinedSignal) ||
    /\/?(damage|destroyed|collapse|collapsed)\b/i.test(patchPath);
  const isSeal =
    !isDestroy &&
    (SEAL_KEYWORDS_RE.test(combinedSignal) || /\/?(barrier|seal|sealed)\b/i.test(patchPath));
  const matchedConn = CONDITION_PATH_RE.test(patchPath)
    ? resolveMatchingConnection(workspace, matchedObj.objectId, subjectId, value)
    : undefined;

  try {
    if (isDestroy || isSeal) {
      const descriptor: AtlasStoryChangeDescriptor = matchedConn
        ? {
            kind: 'destroy_or_seal',
            targetCollection: 'connections',
            targetId: matchedConn.connectionId,
            expectedVersion: matchedConn.version,
            mode: isDestroy ? 'destroy' : 'seal',
            reason: summary.slice(0, 512),
            afterCondition: { kind: 'constant', value: 'false' },
          }
        : {
            kind: 'destroy_or_seal',
            targetCollection: 'objects',
            targetId: matchedObj.objectId,
            expectedVersion: matchedObj.version,
            mode: isDestroy ? 'destroy' : 'seal',
            reason: summary.slice(0, 512),
          };
      const patches = buildStoryPatchesFromDescriptor(workspace, descriptor);
      if (patches.length > 0) return { descriptor, patches };
    }

    if (matchedConn && CONDITION_PATH_RE.test(patchPath)) {
      const condValue: Condition =
        value && typeof value === 'object' && 'kind' in (value as Record<string, unknown>)
          ? (value as Condition)
          : {
              kind: 'predicate',
              key: 'passability',
              expected: summary.slice(0, 240),
            };
      const descriptor: AtlasStoryChangeDescriptor = {
        kind: 'update_connection_condition',
        connectionId: matchedConn.connectionId,
        expectedVersion: matchedConn.version,
        afterCondition: JSON.parse(JSON.stringify(condValue)) as Extract<
          AtlasStoryChangeDescriptor,
          { kind: 'update_connection_condition' }
        >['afterCondition'],
      };
      const patches = buildStoryPatchesFromDescriptor(workspace, descriptor);
      if (patches.length > 0) return { descriptor, patches };
    }

    if (/\/?(state|status|structure|condition)\b/i.test(patchPath)) {
      const nextState = (typeof value === 'string' && value.trim() ? value.trim() : summary).slice(
        0,
        256,
      );
      const descriptor: AtlasStoryChangeDescriptor = {
        kind: 'update_object_state',
        objectId: matchedObj.objectId,
        expectedVersion: matchedObj.version,
        state: nextState,
      };
      const patches = buildStoryPatchesFromDescriptor(workspace, descriptor);
      if (patches.length > 0) return { descriptor, patches };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function buildPostAcceptAtlasSyncCandidates(params: {
  workspace: AtlasWorkspace;
  artifacts: Readonly<Record<string, unknown>>;
  episodeId?: string;
}): AtlasSyncCandidate[] {
  const { workspace, artifacts, episodeId } = params;
  const physical = artifacts['world_events.physical'] as
    | {
        patches?: Array<{
          subjectId?: unknown;
          path?: unknown;
          value?: unknown;
          summary?: unknown;
          grounding?: unknown;
        }>;
      }
    | undefined;
  const storySync = artifacts['story.sync'] as
    | {
        spatialChanges?: Array<{
          subjectId?: unknown;
          path?: unknown;
          value?: unknown;
          summary?: unknown;
        }>;
      }
    | undefined;
  const patches = [
    ...(Array.isArray(physical?.patches) ? physical!.patches : []),
    ...(Array.isArray(storySync?.spatialChanges) ? storySync!.spatialChanges : []),
  ];
  if (patches.length === 0) return [];

  const sceneGraph = artifacts['scene_graph'] as
    | {
        nodes?: Array<{
          id?: unknown;
          episodeId?: unknown;
          episodeRef?: unknown;
          assetRefs?: unknown;
          locationRef?: unknown;
        }>;
      }
    | undefined;
  const episodeLocationIds: string[] = [];
  if (sceneGraph && Array.isArray(sceneGraph.nodes)) {
    for (const node of sceneGraph.nodes) {
      if (!node) continue;
      const nodeEp = node.episodeId ?? node.episodeRef;
      if (episodeId && nodeEp !== episodeId) continue;
      if (typeof node.locationRef === 'string') episodeLocationIds.push(node.locationRef);
      if (Array.isArray(node.assetRefs)) {
        for (const ref of node.assetRefs) {
          if (typeof ref === 'string') episodeLocationIds.push(ref);
        }
      }
    }
  }

  const seen = new Set<string>();
  const candidates: AtlasSyncCandidate[] = [];
  for (const p of patches) {
    if (!p || typeof p.subjectId !== 'string' || typeof p.path !== 'string') continue;
    const isSpatialPath = SPATIAL_PATH_RE.test(p.path);
    const matchedObj = resolveTargetLocationObject(
      workspace,
      p.subjectId,
      p.value,
      episodeLocationIds,
    );
    const isDirectLocationSubject = Boolean(
      findObjectByLocationKey(workspace, p.subjectId) || workspace.connections?.[p.subjectId],
    );
    if (!isSpatialPath && !isDirectLocationSubject) continue;
    if (!matchedObj) continue;

    const dedupKey = `${matchedObj.objectId}::${p.subjectId}::${p.path}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const summary =
      typeof p.summary === 'string' && p.summary.trim()
        ? p.summary.trim()
        : `${p.subjectId} ${p.path} -> ${typeof p.value === 'string' ? p.value : JSON.stringify(p.value ?? '')}`;
    const collection: AtlasSyncCandidate['proposedDelta']['collection'] =
      /connected_to|exit|exits|passage|route|condition/i.test(p.path)
        ? 'connections'
        : /feature|mark|tag|note/i.test(p.path)
          ? 'features'
          : 'objects';

    const storyChange = buildStoryChangeCandidateMetadata(
      workspace,
      matchedObj,
      p.subjectId,
      p.path,
      p.value,
      summary,
    );

    candidates.push({
      locationObjectId: matchedObj.objectId,
      locationTitle: matchedObj.title,
      subjectId: p.subjectId,
      path: p.path,
      patchSummary: summary,
      suggestedIntent: storyChange ? 'story_change' : 'design_revision',
      proposedDelta: {
        collection,
        note: summary,
      },
      ...(storyChange
        ? {
            storyChangeDescriptor: storyChange.descriptor,
            storyPatches: storyChange.patches,
          }
        : {}),
    });
    if (candidates.length >= ATLAS_SYNC_CANDIDATES_CAP) break;
  }
  return candidates;
}

/**
 * 章节 accept 后非破坏性触发 `atlas_sync_propose` 候选生成：
 * - 项目未启用 `maps/atlas.json` 时返回 `status: 'skipped-no-atlas'`，并在存在地点卡/空间增量时附带 `bootstrapHint`；
 * - 绝不直接修改 `maps/atlas.json`（保留 `atlas_sync_review` → `atlas_sync_apply` 审阅流）；
 * - 同时产出 `design_revision`（增量补图）与 `story_change`（坍塌/封印/连接条件/对象状态变更）两类结构化提案。
 */
export async function proposePostAcceptAtlasSync(params: {
  projectPath?: string;
  artifacts: Readonly<Record<string, unknown>>;
  episodeId?: string;
  signal?: AbortSignal;
  nativeTurnReference?: NativeTurnReference;
  sessionId?: string;
  propose?: (candidate: AtlasSyncCandidate, workspaceRevision: number) => Promise<void> | void;
  buildNativeProposeParams?: (
    candidate: AtlasSyncCandidate,
    workspaceRevision: number,
  ) => AtlasSyncProposeParams | AtlasSyncExtendedProposeParams | undefined;
}): Promise<PostAcceptAtlasSyncOutcome> {
  const projectPath = params.projectPath?.trim();
  if (!projectPath) return { status: 'skipped-no-atlas', candidates: [] };
  if (!isChapterAcceptedForAtlasSync(params.artifacts)) {
    return { status: 'skipped-not-accepted', candidates: [] };
  }

  const bootstrapHint = detectAtlasBootstrapHint(projectPath, params.artifacts);
  const atlasPath = resolve(projectPath, 'maps', 'atlas.json');
  if (!existsSync(atlasPath)) {
    return {
      status: 'skipped-no-atlas',
      candidates: [],
      ...(bootstrapHint ? { bootstrapHint } : {}),
    };
  }
  let workspace: AtlasWorkspace;
  try {
    const doc = readAtlasDocument(readFileSync(atlasPath, 'utf8'));
    if (doc.status !== 'ok') {
      return {
        status: 'skipped-no-atlas',
        candidates: [],
        ...(bootstrapHint ? { bootstrapHint } : {}),
      };
    }
    workspace = doc.workspace;
  } catch {
    return {
      status: 'skipped-no-atlas',
      candidates: [],
      ...(bootstrapHint ? { bootstrapHint } : {}),
    };
  }
  if (Object.keys(workspace.objects ?? {}).length === 0) {
    return {
      status: 'skipped-no-atlas',
      candidates: [],
      ...(bootstrapHint ? { bootstrapHint } : {}),
    };
  }

  const candidates = buildPostAcceptAtlasSyncCandidates({
    workspace,
    artifacts: params.artifacts,
    episodeId: params.episodeId,
  });
  if (candidates.length === 0) {
    return {
      status: 'no-spatial-deltas',
      workspaceRevision: workspace.revision,
      candidates: [],
    };
  }

  if (params.propose) {
    let dispatchedCount = 0;
    for (const c of candidates) {
      if (params.signal?.aborted) break;
      try {
        await params.propose(c, workspace.revision);
        dispatchedCount++;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw err;
        return {
          status: 'proposed-pending-review',
          workspaceRevision: workspace.revision,
          candidates,
          dispatchedCount,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    return {
      status: dispatchedCount > 0 ? 'dispatched-for-review' : 'proposed-pending-review',
      workspaceRevision: workspace.revision,
      candidates,
      dispatchedCount,
    };
  }

  const proposeTool = registry.get('atlas_sync_propose');
  if (proposeTool && proposeTool.id === 'atlas_sync_propose') {
    const isBuiltinNativeTool = proposeTool === atlasSyncProposeTool;
    const hasNativeOccurrence =
      params.nativeTurnReference?.toolOccurrence?.toolName === 'atlas_sync_propose' &&
      (!params.sessionId || params.nativeTurnReference.sessionId === params.sessionId);
    if (
      !isBuiltinNativeTool ||
      (hasNativeOccurrence && typeof params.buildNativeProposeParams === 'function')
    ) {
      let dispatchedCount = 0;
      let lastError: string | undefined;
      for (const candidate of candidates) {
        if (params.signal?.aborted) break;
        const toolParams = isBuiltinNativeTool
          ? params.buildNativeProposeParams?.(candidate, workspace.revision)
          : {
              candidate,
              workspaceRevision: workspace.revision,
              ...(params.episodeId ? { episodeId: params.episodeId } : {}),
              projectPath,
            };
        if (!toolParams) continue;
        try {
          await proposeTool.execute(toolParams, {
            projectPath,
            sessionId: params.sessionId ?? '',
            abort: params.signal ?? new AbortController().signal,
            ...(params.nativeTurnReference
              ? { nativeTurnReference: params.nativeTurnReference }
              : {}),
          });
          dispatchedCount++;
        } catch (err) {
          if (err instanceof Error && err.name === 'AbortError') throw err;
          lastError = err instanceof Error ? err.message : String(err);
        }
      }
      if (dispatchedCount > 0) {
        return {
          status: 'dispatched-for-review',
          workspaceRevision: workspace.revision,
          candidates,
          dispatchedCount,
          ...(lastError ? { error: lastError } : {}),
        };
      }
      return {
        status: 'proposed-pending-review',
        workspaceRevision: workspace.revision,
        candidates,
        ...(lastError ? { error: lastError } : {}),
      };
    }
  }

  return {
    status: 'proposed-pending-review',
    workspaceRevision: workspace.revision,
    candidates,
  };
}
