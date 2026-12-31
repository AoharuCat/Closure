import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { ReusableAgentNodeContract } from '@closure/shared-contracts';
import {
  computeChapterSceneWindow,
  detectStoryTimeDrift,
  isSceneInEpisode,
  resolveEpisodeUnitRef,
  resolveSceneDriftStoryTime,
  resolveSceneLiteraryTime,
  type EpisodeOutline,
  type SceneGraph,
  type SceneNode,
  type StoryTimeDriftWarning,
  type StoryUnit,
} from '@closure/shared-contracts';
import { extractAtlasBindingTargetId } from '@closure/shared-contracts/server';
import {
  compareAdjacentSceneTravel,
  computeCalibratedTravelRoute,
  readAtlasDocument,
  readSpatialFogExtension,
  type AtlasWorkspace,
  type Connection,
  type SpatialObject,
} from '@closure/shared-contracts/atlas';
import type { AgentNode, NodeResult, NodeRunInput, RunSnapshot } from '../contracts/run';
import { logger } from '../logger';
import { resolveEpisodeId } from './nodeArtifactHelpers';
import { projectAtlasHistoryAsOfT, type AtlasTimeCut } from './world-sim-precheck';

// ── Story 8.4 C2（design §3.3）：提取器 storyTime 漂移守卫节点（纯代码薄节点）──
//
// chapter-chain 链段纯代码观察节点（无 LLM / 无 db / 无工具调用——全输入来自链内 artifacts）：
// 读本章提取 slices 的 storyTime 集（`world_state.events` artifact 的 writes[]，world-merge 节点产）
// + 本章场 storyTime 窗（`scene_graph` × episodeId，`isSceneInEpisode` 单源）→ detectStoryTimeDrift
// 纯函数比对 → 产 `storytime_drift` artifact。窗外 → warnings（**零阻断**——warning 不进 errors 不停链）。
//
// **链位理由（design §3.3 定的 chapter-summary 链位旁，挂其紧后；链流程重排 W1d 后 = 提取段 E7）**：
// 1. 输入就绪时序：`world_state.events` 自 world-merge-node（E2）已产——守卫在其后任意位
//    皆可跑；与 chapter-summary 同族（「提取落表后的机械观测步骤」：summary 物化状态账 / 本节点审
//    提取 storyTime 漂移），邻位聚拢可读。
// 2. route 终态（accept）后自然前进进提取段 → 本节点对**最终稿**一次守卫；自审环
//    [revision-optimizer..route] 不含本节点 → auto_revise 环内回环不重复守卫；redo 重跑
//    到链尾全部（orchestration-pattern 语义 2）→ 本节点重跑幂等（纯函数 over artifacts，无副作用，
//    warnings 覆盖重写）。
//
// **warning 去向（3.3 校验议题通道，mirror Story 8.4 Step 3 档案议题接线形态）**：本节点产
// `storytime_drift` artifact → summarizeRunSnapshot 抽 `summary.driftWarnings`（deliverable 豁免
// context isolation，mirror archiveIssues）→ write_chapter output 文案行呈现 → leader 主动提 +
// 对话解决（不造新通道）。**零噪音**：无 slices / 本章无归属场 / 全在窗内 → warnings 空，summary
// 不带空载荷（零痕迹）。
//
// 范式判据（ADR-3）：本节点 = 纯代码机械中转（读 artifacts → 纯函数比对 → 记录 artifact），零语义。
// 「漂移怎么处理」归人（核对 scene_graph storyTime / 重提取该章），守卫只报不判。
//
// graceful 三态（mirror chapter-summary-node「增强非硬约束」哲学）：
// - episodeId 缺（chapter_brief_input 无）→ 跳过守卫（skipped:'no_episodeId'，链不破）。
// - `world_state.events` artifact 缺（旧链 resume / bypass 路径）→ 跳过（skipped:'no_world_events'）。
// - 坏形态 writes（非数组 / 坏条目丢好条目留，per-element 哲学）→ 只守可读条目。
//
// 链段节点（非 CONTRACTS[] 子 agent）：mirror chapter-summary-node / feedback-ledger-node 先例。

/** 节点产出 artifact key。 */
export const STORYTIME_DRIFT_NODE_KEY = 'storytime_drift';

const STORYTIME_DRIFT_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'storytime-drift-node',
  displayName: 'StoryTime Drift Guard Node',
  inputSchemaName: 'storyTimeDriftInput',
  outputSchemaName: 'storyTimeDriftResult',
  // graceful：requiredArtifactKeys=[]——episodeId 缺 / world_state.events 缺不阻断链（跳过守卫）。
  // pause/abort/escalate 早停时 artifact 不全，列 required 会致 chainRunner blocked（mirror
  // chapter-summary-node 注释）。
  requiredArtifactKeys: [],
  producedArtifactKeys: [STORYTIME_DRIFT_NODE_KEY],
  // 纯观测节点无副作用——sideEffects 枚举最小面用空数组（无 'none' 项；比谎报 persist 更诚实，
  // mirror brief-compiler-node sideEffects: [] 先例）。
  sideEffects: [],
};

/** 并列零阻断空间观测告警类型（Wave 8B）。 */
export type SpatialDriftWarningKind =
  'multi_hop_travel' | 'sealed_passage' | 'secret_passage_unexplored';

/** 并列零阻断空间观测条目（永不写入 errors，不阻断章节收尾链）。 */
export interface SpatialDriftWarning {
  kind: SpatialDriftWarningKind;
  severity: 'warning' | 'info';
  exempted: boolean;
  exemptionReason?: string;
  characterId: string;
  characterName?: string;
  fromObjectId?: string;
  fromTitle?: string;
  toObjectId: string;
  toTitle?: string;
  connectionId?: string;
  sceneId?: string;
  hops?: number;
  message: string;
}

export interface DetectSpatialDriftInput {
  workspace?: AtlasWorkspace;
  projectPath?: string;
  episodeId?: string | null;
  sceneGraph?: SceneGraph;
  physicalEvents?: unknown;
  worldStateSnapshot?: unknown;
  episodeOutlines?: readonly EpisodeOutline[];
  storyUnits?: readonly StoryUnit[];
  outlinePhases?: ReadonlyArray<{
    id?: string;
    freeform_override?: boolean;
    intentional_variance_reason?: string;
    story_units?: readonly StoryUnit[];
  }>;
}

/** storytime_drift artifact 形态（pass-through 观测记录，mirror chapter_summary_result 计数形态）。 */
export interface StoryTimeDriftArtifact {
  runId: string;
  episodeId: string | null;
  /** 守卫是否实际跑了（false + skipped = 跳过原因：无 episodeId / 无 world_state.events）。 */
  checked: boolean;
  skipped?: 'no_episodeId' | 'no_world_events';
  /** 本章场 storyTime 窗（checked 时必在——窗不可算时 detectStoryTimeDrift 返空且 checked 仍 true，
   * 消费方据 warnings 空判零漂移；窗字段缺失 = 本章无归属场场景）。 */
  windowMin?: number;
  windowMax?: number;
  warnings: StoryTimeDriftWarning[];
  /** 并列零阻断空间漂移观测（0 地图时为空数组，含 `[🕊️ 刻意破格]` 豁免路径）。 */
  spatialWarnings?: SpatialDriftWarning[];
  summary: string;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function normalizeLocationPointer(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('subject://')) {
    return trimmed.slice('subject://'.length).trim();
  }
  return extractAtlasBindingTargetId(trimmed, 'location') ?? trimmed;
}

function extractSnapshotLocationPointer(state: Record<string, unknown>): string | undefined {
  for (const key of [
    'location',
    '/location',
    'locationId',
    'location_id',
    'at',
    'position',
    'currentLocation',
  ]) {
    const raw = state[key];
    if (typeof raw === 'string' && raw.trim()) {
      return normalizeLocationPointer(raw);
    }
  }
  return undefined;
}

function loadAtlasWorkspaceSafe(projectPath: string | undefined): AtlasWorkspace | undefined {
  if (!projectPath || !projectPath.trim()) return undefined;
  const atlasPath = path.join(projectPath, 'maps', 'atlas.json');
  if (!existsSync(atlasPath)) return undefined;
  try {
    const raw = readFileSync(atlasPath, 'utf-8');
    const doc = readAtlasDocument(raw);
    return doc.status === 'ok' ? doc.workspace : undefined;
  } catch {
    return undefined;
  }
}

interface PhysicalLocationStep {
  characterId: string;
  characterName?: string;
  rawTarget: string;
  sceneIdHint?: string;
  storyTime?: number;
  summary?: string;
  grounding?: string;
}

const NON_CHARACTER_SUBJECT_PREFIXES = [
  'location:',
  'item:',
  'faction:',
  'quest:',
  'world:',
  'group:',
];

function isCharacterSubject(id: string, declaredType: string | undefined): boolean {
  if (declaredType) return declaredType === 'character';
  return !NON_CHARACTER_SUBJECT_PREFIXES.some((prefix) => id.startsWith(prefix));
}

function extractPhysicalLocationSteps(rawPhysical: unknown): {
  steps: PhysicalLocationStep[];
  maxStoryTime?: number;
} {
  const batches = Array.isArray(rawPhysical) ? rawPhysical : [rawPhysical];
  const subjectMeta = new Map<string, { type?: string; name?: string }>();
  const steps: PhysicalLocationStep[] = [];
  let maxStoryTime: number | undefined;

  for (const batch of batches) {
    if (!isPlainRecord(batch)) continue;
    const batchStoryTime =
      typeof batch.storyTime === 'number' && Number.isFinite(batch.storyTime)
        ? batch.storyTime
        : undefined;
    if (batchStoryTime !== undefined) {
      maxStoryTime =
        maxStoryTime === undefined ? batchStoryTime : Math.max(maxStoryTime, batchStoryTime);
    }

    if (Array.isArray(batch.subjects)) {
      for (const s of batch.subjects) {
        if (!isPlainRecord(s) || typeof s.id !== 'string' || !s.id.trim()) continue;
        subjectMeta.set(s.id.trim(), {
          ...(typeof s.type === 'string' && s.type.trim() ? { type: s.type.trim() } : {}),
          ...(typeof s.name === 'string' && s.name.trim() ? { name: s.name.trim() } : {}),
        });
      }
    }

    const patches = Array.isArray(batch.patches) ? batch.patches : [];
    const currentSceneByChar = new Map<string, string>();
    for (const p of patches) {
      if (!isPlainRecord(p)) continue;
      const subjectId = typeof p.subjectId === 'string' ? p.subjectId.trim() : '';
      const patchPath = typeof p.path === 'string' ? p.path.trim() : '';
      if (!subjectId || !patchPath) continue;

      if (patchPath === '/presence_scene' || patchPath === 'presence_scene') {
        if (typeof p.value === 'string' && p.value.trim()) {
          currentSceneByChar.set(subjectId, p.value.trim());
        }
        continue;
      }

      if ((patchPath === '/location' || patchPath === 'location') && p.op !== 'remove') {
        if (typeof p.value !== 'string' || !p.value.trim()) continue;
        const meta = subjectMeta.get(subjectId);
        if (!isCharacterSubject(subjectId, meta?.type)) continue;
        steps.push({
          characterId: subjectId,
          ...(meta?.name ? { characterName: meta.name } : {}),
          rawTarget: p.value.trim(),
          ...(currentSceneByChar.has(subjectId)
            ? { sceneIdHint: currentSceneByChar.get(subjectId) }
            : {}),
          ...(batchStoryTime !== undefined ? { storyTime: batchStoryTime } : {}),
          ...(typeof p.summary === 'string' && p.summary.trim()
            ? { summary: p.summary.trim() }
            : {}),
          ...(typeof p.grounding === 'string' && p.grounding.trim()
            ? { grounding: p.grounding.trim() }
            : {}),
        });
      }
    }
  }

  return { steps, maxStoryTime };
}

function buildObjectLookupMap(workspace: AtlasWorkspace): Map<string, string> {
  const lookup = new Map<string, string>();
  for (const obj of Object.values(workspace.objects ?? {})) {
    if (obj.adoption !== 'adopted' || obj.validityRef) continue;
    lookup.set(obj.objectId, obj.objectId);
    if (obj.locationId) {
      lookup.set(obj.locationId, obj.objectId);
      const bare = extractAtlasBindingTargetId(obj.locationId, 'location');
      if (bare) lookup.set(bare, obj.objectId);
    }
    if (obj.title) lookup.set(obj.title, obj.objectId);
  }
  for (const binding of Object.values(workspace.bindings ?? {})) {
    if (binding.targetKind !== 'location') continue;
    const obj = workspace.objects?.[binding.objectId];
    if (!obj || obj.adoption !== 'adopted' || obj.validityRef) continue;
    const bare = extractAtlasBindingTargetId(binding, 'location');
    if (bare) lookup.set(bare, binding.objectId);
  }
  return lookup;
}

function resolvePointerToObjectId(
  rawPointer: string,
  lookup: ReadonlyMap<string, string>,
): string | undefined {
  const norm = normalizeLocationPointer(rawPointer);
  return lookup.get(norm) ?? lookup.get(rawPointer.trim());
}

function isEdgeSealedOrFalse(conn: Connection): boolean {
  return conn.condition?.kind === 'constant' && conn.condition.value === 'false';
}

function isObjectDestroyedOrSealed(obj: SpatialObject | undefined): boolean {
  const state =
    typeof obj?.properties?.storyState === 'string' ? obj.properties.storyState.trim() : '';
  return state === 'destroyed' || state === 'sealed';
}

function resolveTransitionExemption(opts: {
  fromScene?: SceneNode;
  toScene?: SceneNode;
  sceneGraph?: SceneGraph;
  episodeFreeformOverride?: boolean;
  episodeOverrideReason?: string;
}): string | undefined {
  const tr = opts.toScene?.spatialTransition;
  if (tr?.mode && tr.mode !== 'continuous') {
    const modeLabel =
      tr.mode === 'montage_skip'
        ? '蒙太奇略写(montage_skip)'
        : tr.mode === 'hard_cut'
          ? '镜头硬切(hard_cut)'
          : tr.mode === 'flashback'
            ? '倒叙闪回(flashback)'
            : '作者自由破格(freeform_override)';
    return tr.freeformOverride?.reason?.trim()
      ? `${modeLabel}：${tr.freeformOverride.reason.trim()}`
      : modeLabel;
  }
  if (tr?.freeformOverride?.reason?.trim()) {
    return `作者自由破格(freeform_override)：${tr.freeformOverride.reason.trim()}`;
  }
  if (opts.episodeFreeformOverride) {
    return opts.episodeOverrideReason?.trim()
      ? `章节/单元自由破格(freeform_override)：${opts.episodeOverrideReason.trim()}`
      : '章节/单元自由破格(freeform_override)';
  }
  const overrides = opts.sceneGraph?.art_overrides;
  if (Array.isArray(overrides) && overrides.length > 0) {
    const fromId = opts.fromScene?.id;
    const toId = opts.toScene?.id;
    const pairScope = fromId && toId ? `${fromId}->${toId}` : undefined;
    const hit = overrides.find((ov) => {
      const checkMatch =
        ov.check === 'spatial-teleport' ||
        ov.check === 'spatial-travel' ||
        ov.check === 'spatial-seal' ||
        ov.check === 'spatial-secret' ||
        ov.check === '*';
      if (!checkMatch) return false;
      if (!ov.scope || !ov.scope.trim()) return true;
      const scope = ov.scope.trim();
      return (
        (toId !== undefined && scope === toId) ||
        (fromId !== undefined && scope === fromId) ||
        (pairScope !== undefined && scope === pairScope)
      );
    });
    if (hit) {
      return hit.reason?.trim()
        ? `场景图艺术豁免(art_overrides:${hit.check})：${hit.reason.trim()}`
        : `场景图艺术豁免(art_overrides:${hit.check})`;
    }
  }
  return undefined;
}

function sceneOrderKey(node: SceneNode): number {
  return resolveSceneLiteraryTime(node, { fallbackOrder: node.storyTime * 100 }).orderKey;
}
/** 并列零阻断空间观测纯函数。 */
export function detectSpatialDrift(input: DetectSpatialDriftInput): SpatialDriftWarning[] {
  const workspace = input.workspace ?? loadAtlasWorkspaceSafe(input.projectPath);
  if (!workspace) return [];
  if (
    Object.keys(workspace.maps ?? {}).length === 0 &&
    Object.keys(workspace.objects ?? {}).length === 0
  ) {
    return [];
  }

  const { steps, maxStoryTime } = extractPhysicalLocationSteps(input.physicalEvents);
  if (steps.length === 0) return [];

  const episodeId = input.episodeId?.trim() || undefined;
  const chapterScenes: SceneNode[] = input.sceneGraph?.nodes
    ? [...input.sceneGraph.nodes]
        .filter((n) => (episodeId ? isSceneInEpisode(n, episodeId) : true))
        .sort(
          (a, b) =>
            sceneOrderKey(a) - sceneOrderKey(b) ||
            a.presentationOrder.chapter - b.presentationOrder.chapter ||
            a.presentationOrder.pos - b.presentationOrder.pos,
        )
    : [];
  const targetStoryTime =
    chapterScenes.length > 0
      ? Math.max(...chapterScenes.map(resolveSceneDriftStoryTime))
      : maxStoryTime;

  const episodeIndexById = new Map<string, number>();
  for (const ep of input.episodeOutlines ?? []) {
    episodeIndexById.set(ep.id, ep.index);
  }
  const targetEpisodeIndex = episodeId ? episodeIndexById.get(episodeId) : undefined;

  let episodeFreeformOverride = false;
  let episodeOverrideReason: string | undefined;
  if (episodeId) {
    const allUnits: StoryUnit[] = [
      ...(input.storyUnits ?? []),
      ...(input.outlinePhases ?? []).flatMap((p) => p.story_units ?? []),
    ];
    const unitById = new Map(allUnits.map((u) => [u.id, u]));
    const phaseById = new Map(
      (input.outlinePhases ?? []).filter((p) => p.id).map((p) => [p.id!, p]),
    );
    const ep = input.episodeOutlines?.find((e) => e.id === episodeId);
    const unitId = ep ? resolveEpisodeUnitRef(ep) : undefined;
    const unit = unitId ? unitById.get(unitId) : undefined;
    const phase = unit?.phase_ref ? phaseById.get(unit.phase_ref) : undefined;
    if (unit?.freeform_override) {
      episodeFreeformOverride = true;
      episodeOverrideReason = unit.intentional_variance_reason;
    } else if (phase?.freeform_override) {
      episodeFreeformOverride = true;
      episodeOverrideReason = phase.intentional_variance_reason;
    }
  }

  const timeCut: AtlasTimeCut = {
    ...(targetStoryTime !== undefined ? { targetStoryTime } : {}),
    ...(episodeId ? { targetEpisodeId: episodeId } : {}),
    ...(targetEpisodeIndex !== undefined ? { targetEpisodeIndex } : {}),
    episodeIndexById,
    tUnknown: false,
  };

  const projected = projectAtlasHistoryAsOfT(workspace, timeCut);
  const projectedWs = projected.workspace;
  const objectLookup = buildObjectLookupMap(projectedWs);

  const sealedConnectionIds = new Set<string>(projected.appliedConnectionNotes.keys());
  const unsealedConnections: Record<string, Connection> = {};
  for (const [cid, conn] of Object.entries(projectedWs.connections ?? {})) {
    if (isEdgeSealedOrFalse(conn)) {
      sealedConnectionIds.add(cid);
      unsealedConnections[cid] = { ...conn, condition: undefined };
    } else {
      unsealedConnections[cid] = conn;
    }
  }
  const unsealedWs: AtlasWorkspace = {
    ...projectedWs,
    connections: unsealedConnections,
  };

  const sceneById = new Map(chapterScenes.map((s) => [s.id, s]));
  const sceneObjectIdBySceneId = new Map<string, string>();
  for (const binding of Object.values(projectedWs.bindings ?? {})) {
    if (binding.targetKind !== 'scene') continue;
    const sid = extractAtlasBindingTargetId(binding, 'scene');
    if (sid && projectedWs.objects?.[binding.objectId]) {
      sceneObjectIdBySceneId.set(sid, binding.objectId);
    }
  }
  for (const s of chapterScenes) {
    if (sceneObjectIdBySceneId.has(s.id)) continue;
    const refs = [...(s.location_refs ?? []), ...(s.assetRefs ?? [])];
    for (const r of refs) {
      const oid = resolvePointerToObjectId(r, objectLookup);
      if (oid) {
        sceneObjectIdBySceneId.set(s.id, oid);
        break;
      }
    }
  }

  const currentLocByCharId = new Map<string, string>();
  if (isPlainRecord(input.worldStateSnapshot) && Array.isArray(input.worldStateSnapshot.subjects)) {
    for (const rawSubj of input.worldStateSnapshot.subjects) {
      if (!isPlainRecord(rawSubj) || !isPlainRecord(rawSubj.state)) continue;
      const sid =
        typeof rawSubj.subjectId === 'string' && rawSubj.subjectId.trim()
          ? rawSubj.subjectId.trim()
          : typeof rawSubj.id === 'string' && rawSubj.id.trim()
            ? rawSubj.id.trim()
            : '';
      if (!sid) continue;
      const ptr = extractSnapshotLocationPointer(rawSubj.state);
      const oid = ptr ? resolvePointerToObjectId(ptr, objectLookup) : undefined;
      if (oid) currentLocByCharId.set(sid, oid);
    }
  }

  const prevSceneByCharId = new Map<string, SceneNode>();
  const warnings: SpatialDriftWarning[] = [];

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!;
    const toObjectId = resolvePointerToObjectId(step.rawTarget, objectLookup);
    if (!toObjectId) continue;
    const toObj = projectedWs.objects?.[toObjectId];
    if (!toObj || toObj.adoption !== 'adopted' || toObj.validityRef) continue;

    let toScene: SceneNode | undefined = step.sceneIdHint
      ? sceneById.get(step.sceneIdHint)
      : undefined;
    if (!toScene) {
      toScene = chapterScenes.find((s) => sceneObjectIdBySceneId.get(s.id) === toObjectId);
    }
    const effectiveToScene: SceneNode = toScene ?? {
      id: step.sceneIdHint ?? `physical-step-${i}`,
      episodeId: episodeId ?? 'ep',
      lineTags: [],
      role: 'normal',
      storyTime: step.storyTime ?? targetStoryTime ?? i,
      presentationOrder: { chapter: 0, pos: i },
      assetRefs: [],
      location_refs: [],
    };

    let fromObjectId = currentLocByCharId.get(step.characterId);
    if (
      !fromObjectId &&
      chapterScenes.length >= 2 &&
      effectiveToScene.id !== chapterScenes[0]!.id
    ) {
      const firstScene = chapterScenes[0]!;
      const firstLocId = sceneObjectIdBySceneId.get(firstScene.id);
      const charInFirst = (firstScene.assetRefs ?? []).includes(step.characterId);
      if (charInFirst && firstLocId) {
        fromObjectId = firstLocId;
        prevSceneByCharId.set(step.characterId, firstScene);
      }
    }

    const fromScene = prevSceneByCharId.get(step.characterId) ??
      chapterScenes[0] ?? {
        ...effectiveToScene,
        id: `${effectiveToScene.id}:prev`,
      };
    currentLocByCharId.set(step.characterId, toObjectId);
    prevSceneByCharId.set(step.characterId, effectiveToScene);

    const fromObj = fromObjectId ? projectedWs.objects?.[fromObjectId] : undefined;
    const fromTitle = fromObj?.title ?? fromObjectId;
    const toTitle = toObj.title ?? toObjectId;
    const charLabel = step.characterName
      ? `${step.characterName}(${step.characterId})`
      : step.characterId;
    const exemptionReason = resolveTransitionExemption({
      fromScene,
      toScene: effectiveToScene,
      sceneGraph: input.sceneGraph,
      episodeFreeformOverride,
      episodeOverrideReason,
    });

    const routeProjected =
      fromObjectId && fromObjectId !== toObjectId
        ? computeCalibratedTravelRoute(projectedWs, {
            fromObjectId,
            toObjectId,
            ensureLegacyFiniteRoute: true,
          })
        : undefined;

    // ── Check (2): 通行当前时刻已被 destroy_or_seal 封死/坍塌的通道或地点 ──
    let sealedHit = false;
    let sealedConnId: string | undefined;
    let sealedReasonNote: string | undefined;

    if (isObjectDestroyedOrSealed(toObj)) {
      sealedHit = true;
      const objNotes = projected.appliedObjectNotes.get(toObjectId);
      sealedReasonNote =
        objNotes?.[objNotes.length - 1] ??
        (typeof toObj.properties?.sealReason === 'string'
          ? toObj.properties.sealReason
          : '地点已坍塌或被封印');
    } else if (
      fromObjectId &&
      fromObjectId !== toObjectId &&
      routeProjected?.reachable === 'false'
    ) {
      const routeUnsealed = computeCalibratedTravelRoute(unsealedWs, {
        fromObjectId,
        toObjectId,
        ensureLegacyFiniteRoute: true,
      });
      if (routeUnsealed.reachable === 'true') {
        const hitCid = routeUnsealed.connectionIds.find((cid) => sealedConnectionIds.has(cid));
        if (hitCid) {
          sealedHit = true;
          sealedConnId = hitCid;
          const notes = projected.appliedConnectionNotes.get(hitCid);
          sealedReasonNote =
            notes?.[notes.length - 1] ?? '通道在当前 storyTime 已被 destroy_or_seal 封死/断绝';
        }
      }
      if (!sealedHit) {
        const directSealed = Object.values(projectedWs.connections ?? {}).find((c) => {
          if (!sealedConnectionIds.has(c.connectionId)) return false;
          const toId = c.destination.kind === 'object' ? c.destination.objectId : undefined;
          return (
            (c.from.objectId === fromObjectId && toId === toObjectId) ||
            (c.direction === 'bidirectional' &&
              c.from.objectId === toObjectId &&
              toId === fromObjectId)
          );
        });
        if (directSealed) {
          sealedHit = true;
          sealedConnId = directSealed.connectionId;
          const notes = projected.appliedConnectionNotes.get(directSealed.connectionId);
          sealedReasonNote = notes?.[notes.length - 1] ?? '直连通道已被 destroy_or_seal 封死/坍塌';
        }
      }
    }

    if (sealedHit) {
      warnings.push({
        kind: 'sealed_passage',
        severity: exemptionReason ? 'info' : 'warning',
        exempted: Boolean(exemptionReason),
        ...(exemptionReason ? { exemptionReason } : {}),
        characterId: step.characterId,
        ...(step.characterName ? { characterName: step.characterName } : {}),
        ...(fromObjectId ? { fromObjectId, fromTitle } : {}),
        toObjectId,
        toTitle,
        ...(sealedConnId ? { connectionId: sealedConnId } : {}),
        sceneId: effectiveToScene.id,
        message: exemptionReason
          ? `[🕊️ 刻意破格] ${charLabel} 进入/通行已封毁区域「${toTitle}」（${sealedReasonNote}），按「${exemptionReason}」保留豁免`
          : `${charLabel} ${fromTitle ? `自「${fromTitle}」→` : '进入'}「${toTitle}」涉及已被 destroy_or_seal 封死/坍塌的路径（${sealedReasonNote}），建议核对绕行、破封交代或标 freeform_override`,
      });
    }

    // ── Check (3): 未解锁认知状态下使用 secret_author_only 密道/暗区 ──
    let secretConnId: string | undefined;
    let secretObjTitle: string | undefined;
    if (routeProjected?.reachable === 'true') {
      for (const cid of routeProjected.connectionIds) {
        const conn = projectedWs.connections?.[cid];
        if (!conn) continue;
        const connFog = readSpatialFogExtension(conn.extensions);
        if (
          connFog?.defaultVisibility === 'secret_author_only' &&
          !connFog.discoveredByCharacterIds?.includes(step.characterId)
        ) {
          secretConnId = cid;
          break;
        }
      }
    }
    const toFog = readSpatialFogExtension(toObj.extensions);
    if (
      toFog?.defaultVisibility === 'secret_author_only' &&
      !toFog.discoveredByCharacterIds?.includes(step.characterId)
    ) {
      const patchText = `${step.rawTarget} ${step.summary ?? ''} ${step.grounding ?? ''}`;
      if (!toFog.surfaceFacadeTitle || (toObj.title && patchText.includes(toObj.title))) {
        secretObjTitle = toTitle;
      }
    }
    if (secretConnId || secretObjTitle) {
      const targetDesc = secretConnId
        ? `秘道(${secretConnId})`
        : `未揭露密区「${secretObjTitle ?? toTitle}」`;
      warnings.push({
        kind: 'secret_passage_unexplored',
        severity: exemptionReason ? 'info' : 'warning',
        exempted: Boolean(exemptionReason),
        ...(exemptionReason ? { exemptionReason } : {}),
        characterId: step.characterId,
        ...(step.characterName ? { characterName: step.characterName } : {}),
        ...(fromObjectId ? { fromObjectId, fromTitle } : {}),
        toObjectId,
        toTitle,
        ...(secretConnId ? { connectionId: secretConnId } : {}),
        sceneId: effectiveToScene.id,
        message: exemptionReason
          ? `[🕊️ 刻意破格] ${charLabel} 在未解锁认知下通行 ${targetDesc}，按「${exemptionReason}」保留豁免`
          : `${charLabel} 在未解锁认知状态（discoveredByCharacterIds 不含该角色）下使用了 secret_author_only ${targetDesc}，建议核对前置探索线或标记认知解锁`,
      });
    }

    // ── Check (1): 同角色连续场次跨多跳无豁免行程提示（compareAdjacentSceneTravel） ──
    if (fromObjectId && fromObjectId !== toObjectId) {
      const travelCheck = compareAdjacentSceneTravel({
        workspace: projectedWs,
        fromScene,
        toScene: effectiveToScene,
        fromObjectId,
        toObjectId,
        speedProfile: effectiveToScene.spatialTransition?.travelModeHint,
        artOverrides: input.sceneGraph?.art_overrides,
        episodeFreeformOverride,
        episodeOverrideReason,
        ensureLegacyFiniteRoute: true,
      });

      const hops = travelCheck.route.hops ?? 0;
      const crossedMultiHop = travelCheck.route.reachable === 'true' && hops >= 2;
      if (travelCheck.exempted && (crossedMultiHop || (sealedHit && !exemptionReason))) {
        warnings.push({
          kind: 'multi_hop_travel',
          severity: 'info',
          exempted: true,
          ...(travelCheck.exemptionReason ? { exemptionReason: travelCheck.exemptionReason } : {}),
          characterId: step.characterId,
          ...(step.characterName ? { characterName: step.characterName } : {}),
          fromObjectId,
          fromTitle,
          toObjectId,
          toTitle,
          sceneId: effectiveToScene.id,
          ...(hops > 0 ? { hops } : {}),
          message: `[🕊️ 刻意破格] ${charLabel} 自「${fromTitle}」→「${toTitle}」（${travelCheck.routeSummary}）：${travelCheck.exemptionReason ?? '作者保留跳切/自由破格'}`,
        });
      } else if (!travelCheck.exempted) {
        if (
          travelCheck.alertLevel === 'warning_teleport' &&
          !(sealedHit && travelCheck.route.reachable === 'false')
        ) {
          warnings.push({
            kind: 'multi_hop_travel',
            severity: 'warning',
            exempted: false,
            characterId: step.characterId,
            ...(step.characterName ? { characterName: step.characterName } : {}),
            fromObjectId,
            fromTitle,
            toObjectId,
            toTitle,
            sceneId: effectiveToScene.id,
            ...(hops > 0 ? { hops } : {}),
            message: `${charLabel} 连续场次从「${fromTitle}」→「${toTitle}」：${travelCheck.note ?? travelCheck.routeSummary}`,
          });
        } else if (crossedMultiHop) {
          warnings.push({
            kind: 'multi_hop_travel',
            severity: 'warning',
            exempted: false,
            characterId: step.characterId,
            ...(step.characterName ? { characterName: step.characterName } : {}),
            fromObjectId,
            fromTitle,
            toObjectId,
            toTitle,
            sceneId: effectiveToScene.id,
            hops,
            message: `${charLabel} 连续场次跨 ${hops} 跳从「${fromTitle}」→「${toTitle}」（${travelCheck.routeSummary}）且未标 freeform_override / montage_skip / hard_cut / art_overrides，建议补写赶路过渡或显式标为快切`,
          });
        }
      }
    }
  }

  return warnings;
}

function collectRunSpatialWarnings(
  run: RunSnapshot,
  episodeId: string | null,
): SpatialDriftWarning[] {
  try {
    const briefInput = isPlainRecord(run.artifacts['chapter_brief_input'])
      ? run.artifacts['chapter_brief_input']
      : undefined;
    const rawAtlasWs = run.artifacts['atlas_workspace'];
    const workspace =
      isPlainRecord(rawAtlasWs) &&
      (isPlainRecord(rawAtlasWs.objects) || isPlainRecord(rawAtlasWs.maps))
        ? (rawAtlasWs as unknown as AtlasWorkspace)
        : undefined;
    const episodeOutlines = Array.isArray(run.artifacts['episode_outlines'])
      ? (run.artifacts['episode_outlines'] as EpisodeOutline[])
      : Array.isArray(briefInput?.episodeOutlines)
        ? (briefInput.episodeOutlines as EpisodeOutline[])
        : undefined;
    const storyUnits = Array.isArray(briefInput?.storyUnits)
      ? (briefInput.storyUnits as StoryUnit[])
      : undefined;
    return detectSpatialDrift({
      ...(workspace ? { workspace } : {}),
      projectPath: run.projectPath,
      episodeId,
      sceneGraph: run.artifacts['scene_graph'] as SceneGraph | undefined,
      physicalEvents: run.artifacts['world_events.physical'],
      worldStateSnapshot: run.artifacts['world_state_snapshot'],
      episodeOutlines,
      storyUnits,
    });
  } catch (err) {
    logger.warn(
      { err, runId: run.runId },
      'storytime-drift-node: detectSpatialDrift failed (non-blocking degrade)',
    );
    return [];
  }
}

/**
 * 从 `world_state.events` artifact 提取本章 slices 的 {sliceId, storyTime}（防御性：非对象 /
 * writes 非数组 → 跳过守卫；坏条目丢好条目留——per-element 哲学，mirror parseAxisExtraction）。
 */
function extractSliceStoryTimes(
  worldEvents: unknown,
): { sliceId: string; storyTime: number }[] | undefined {
  if (!worldEvents || typeof worldEvents !== 'object' || Array.isArray(worldEvents))
    return undefined;
  const writes = (worldEvents as { writes?: unknown }).writes;
  if (!Array.isArray(writes)) return undefined;
  const out: { sliceId: string; storyTime: number }[] = [];
  for (const w of writes) {
    if (!w || typeof w !== 'object') continue;
    const sliceId = (w as { sliceId?: unknown }).sliceId;
    const storyTime = (w as { storyTime?: unknown }).storyTime;
    if (typeof sliceId !== 'string' || sliceId.length === 0) continue;
    if (typeof storyTime !== 'number' || !Number.isInteger(storyTime)) continue;
    out.push({ sliceId, storyTime });
  }
  return out;
}

/**
 * 构造 storyTime 漂移守卫节点（纯代码，无 LLM / 无 db）。
 *
 * run 流程：解析 episodeId → 提取本章 slices storyTime 集 → 读 scene_graph → detectStoryTimeDrift
 * 纯函数比对 → 产 storytime_drift artifact（warnings 空 = 零漂移零噪音）。永不返 error artifact
 * （守卫是观测非门禁，任何输入缺失都降级跳过，链不破）。
 */
export function createStoryTimeDriftNode(): AgentNode {
  return {
    contract: STORYTIME_DRIFT_CONTRACT,
    async run(input: NodeRunInput): Promise<NodeResult> {
      const { run } = input;

      // ── 1. episodeId（本章 episode，mirror chapter-summary / world-extractor）──
      const episodeId = resolveEpisodeId(run.artifacts['chapter_brief_input']);
      if (!episodeId) {
        logger.warn(
          { projectPath: run.projectPath },
          'storytime-drift-node: episodeId missing → skip drift guard (no episode association)',
        );
        return {
          stateKey: STORYTIME_DRIFT_NODE_KEY,
          artifact: {
            runId: run.runId,
            episodeId: null,
            checked: false,
            skipped: 'no_episodeId',
            warnings: [],
            spatialWarnings: [],
            summary: 'skip: no episodeId',
          } satisfies StoryTimeDriftArtifact,
        };
      }

      const spatialWarnings = collectRunSpatialWarnings(run, episodeId);
      if (spatialWarnings.length > 0) {
        logger.warn(
          {
            episodeId,
            count: spatialWarnings.length,
            spatial: spatialWarnings
              .map((w) => `${w.kind}:${w.characterId}->${w.toObjectId}(${w.severity})`)
              .join(' | '),
          },
          'storytime-drift-node: 并列零阻断空间漂移观测信号',
        );
      }

      // ── 2. 本章提取 slices（world_state.events.writes——world-merge 节点产）──
      const slices = extractSliceStoryTimes(run.artifacts['world_state.events']);
      if (slices === undefined) {
        logger.warn(
          { episodeId },
          'storytime-drift-node: world_state.events artifact missing/malformed → skip drift guard (chain continues)',
        );
        return {
          stateKey: STORYTIME_DRIFT_NODE_KEY,
          artifact: {
            runId: run.runId,
            episodeId,
            checked: false,
            skipped: 'no_world_events',
            warnings: [],
            spatialWarnings,
            summary:
              spatialWarnings.length > 0
                ? `skip: no world_state.events; spatial: ${spatialWarnings.length} observation(s)`
                : 'skip: no world_state.events',
          } satisfies StoryTimeDriftArtifact,
        };
      }

      // ── 3. 纯函数比对（scene_graph 场窗 × slices storyTime 集）──
      const sceneGraph = run.artifacts['scene_graph'] as SceneGraph | undefined;
      const warnings = detectStoryTimeDrift(sceneGraph, episodeId, slices);
      if (warnings.length > 0) {
        // 漂移信号可观测（warn 日志——观测亮灯非失败；链照常继续，warning 不进 errors 零阻断）。
        logger.warn(
          {
            episodeId,
            count: warnings.length,
            drift: warnings
              .map((w) => `${w.sliceId}@${w.storyTime}${w.direction === 'before' ? '<' : '>'}win`)
              .join(' | '),
          },
          'storytime-drift-node: 提取 storyTime 漂移（slices 落在本章场 storyTime 窗外——进校验议题，人核对）',
        );
      }

      // 窗字段（呈现给人核对用，computeChapterSceneWindow 与 detectStoryTimeDrift 单源）：本章无
      // 归属场时窗不可算 → 字段缺（warnings 恒空零噪音路径）。
      const window = computeChapterSceneWindow(sceneGraph, episodeId);
      const baseSummary =
        warnings.length > 0
          ? `drift: ${warnings.length} slice(s) outside chapter scene storyTime window`
          : 'ok: all slices within chapter scene storyTime window';
      return {
        stateKey: STORYTIME_DRIFT_NODE_KEY,
        artifact: {
          runId: run.runId,
          episodeId,
          checked: true,
          ...(window !== undefined ? { windowMin: window.min, windowMax: window.max } : {}),
          warnings,
          spatialWarnings,
          summary:
            spatialWarnings.length > 0
              ? `${baseSummary}; spatial: ${spatialWarnings.length} observation(s)`
              : baseSummary,
        } satisfies StoryTimeDriftArtifact,
      };
    },
  };
}
