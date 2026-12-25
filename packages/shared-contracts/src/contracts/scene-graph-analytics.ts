// Scene-graph analytics — pure-code utilities over SceneGraph.
// Story 1.2 landed lineTags reference-integrity check + topology_role → validation
// profile routing declaration. Story 1.3 lands the validation layer itself:
// CAUSAL DAG cycle detection + Type 1 converging reachability + Type 2 mesh mapping
// existence + profile dispatch + structured Issue type + art-mode override downgrade.
//
// 范式判据 (ADR-3 / .trellis/spec/core/creative-vs-mechanical.md): all logic here is
// deterministic reference/topology routing — "does not understand meaning". Anchor
// placement, Thread-role semantics, issue detection that needs semantic judgement
// remain LLM-side. No LLM calls, no subjective thresholds.

import {
  collectAllStoryUnits,
  normalizeUnitPhase,
  resolveEpisodeUnitRef,
  type EpisodeOutline,
  type OutlineStoryUnitContainer,
  type OutlineV2,
} from './creativeFields/outlineV2SchemaAndHelpers';
import type {
  LineTopologyRole,
  LineWeavingMode,
  PlotLineFamily,
  SceneArtOverride,
  SceneEdge,
  SceneGraph,
  SceneGraphAction,
  SceneLine,
  SceneNode,
} from './creativeFields/sceneGraph';
import type { SpatialTransition } from './creativeFields/creativeBriefAndWorld';
import type { StructureStrictness } from './creativeFields/fieldMetadata';
import {
  mergeSceneCraftBlueprint,
  type SceneAuthoredBy,
  type SceneCraftBlueprint,
} from './screenwritingBlueprint';
import { PLOT_LINE_FUNCTION_VOCAB } from './narrative-enums';
import { resolveSceneTimePlan, type ResolvedSceneTimePlan } from './narrative-time/scene-plan';

// ── lineTags reference integrity (Story 1.2 D5) ──
// 1.2 唯一落地的纯代码校验（字段 1.1 已落、确定性 ref 检查、即时消费者）。
// lineTags 引用 Line.id；引用不存在的 line = dangling。校验归纯代码 utility
// （非 Zod refine —— 跨节点需全 graph，schema 内省不适合）。

export interface DanglingLineTag {
  /** SceneNode.id that carries the dangling tag(s). */
  node: string;
  /** lineTags values that do not match any Line.id. */
  danglingTags: string[];
}

/**
 * 找出所有引用了不存在 Line.id 的 lineTags。
 * 返回空数组 = 所有 lineTags 都解析到 line（无 dangling）。
 */
export function findDanglingLineTags(graph: SceneGraph): DanglingLineTag[] {
  const lineIds = new Set(graph.lines.map((l) => l.id));
  return graph.nodes
    .filter((n) => n.lineTags.some((t) => !lineIds.has(t)))
    .map((n) => ({
      node: n.id,
      danglingTags: n.lineTags.filter((t) => !lineIds.has(t)),
    }));
}

// ── Story 1.3 edit-path projection (design §1.2 / §4) ──
// bounded action 枚举 → 完整 graph 投影。shell handler 调此函数把 LLM 提议的 actions
// 投影成完整 graph 进 field_patch（action:'set'），与 outline_update 全量 data 同形，
// UI patch-review 不变。纯机械应用（add/update/remove by id），不做校验——校验归
// validateSceneGraph。范式：确定性结构变换，零语义判断。

// add 新条目时的机械默认（与 schema 默认一致：role 'normal' / lineTags [] /
// storyTime 0 / presentationOrder {0,0}；line: topology_role 'converging' /
// displacement 'none' / visibility open）。保证投影后 graph schema-valid（落盘 reload
// 不 corrupt）。add 接收 partial（设计 §1.2）；缺省字段填默认。
const SCENE_DEFAULTS = {
  storyTime: 0,
  presentationOrder: { chapter: 0, pos: 0 },
  role: 'normal' as const,
  lineTags: [] as string[],
};
const LINE_DEFAULTS = {
  topology_role: 'converging' as const,
  displacement: 'none' as const,
  visibility: { status: 'open' as const },
};

/**
 * 应用 bounded actions 到 graph，产出投影后的完整 graph（design §1.2 edit-path）。
 *
 * 语义（mechanical by id）：
 * - add_scene/add_edge/add_line: upsert。id 不存在 → 追加（partial 字段填机械默认）；
 *   id 已存在 → 浅合并（不丢既有字段，LLM 重提同 id = 修订）。
 * - update_scene/update_line: id 存在 → 浅合并 partial；不存在 → no-op（不能更新不存在的条目）。
 * - remove_scene/remove_edge/remove_line: 按 id 过滤；不存在 → no-op。不级联（remove_scene
 *   不自动清残留 edge——校验/可达性会暴露，保持机械可预测）。
 *
 * 不做 schema re-parse（输入 graph 已 parsed；默认与 schema 一致；actions 已独立 parse）。
 */
function normalizeSceneActionPayload(
  payload: Record<string, unknown>,
  existingLineTags?: readonly string[],
): Partial<SceneNode> {
  const { lineId, ...rest } = payload as Partial<SceneNode> & { lineId?: string };
  const normalized: Partial<SceneNode> = { ...rest };
  if (typeof lineId === 'string' && lineId.trim().length > 0) {
    const trimmed = lineId.trim();
    const baseTags = Array.isArray(normalized.lineTags)
      ? normalized.lineTags
      : Array.isArray(existingLineTags)
        ? existingLineTags
        : [];
    normalized.lineTags = Array.from(new Set([...baseTags, trimmed]));
  }
  return normalized;
}

export function applySceneGraphActions(graph: SceneGraph, actions: SceneGraphAction[]): SceneGraph {
  let nodes = [...graph.nodes];
  let edges = [...graph.edges];
  let lines = [...graph.lines];

  for (const action of actions) {
    switch (action.op) {
      case 'add_scene': {
        const idx = nodes.findIndex((n) => n.id === action.scene.id);
        const normalizedScene = normalizeSceneActionPayload(
          action.scene as Record<string, unknown>,
          idx === -1 ? undefined : nodes[idx]?.lineTags,
        );
        if (idx === -1) {
          nodes.push({ ...SCENE_DEFAULTS, ...normalizedScene } as SceneNode);
        } else {
          const mergedBp = mergeSceneCraftBlueprint(
            nodes[idx]?.craftBlueprint,
            normalizedScene.craftBlueprint,
          );
          nodes[idx] = {
            ...nodes[idx],
            ...normalizedScene,
            ...(mergedBp !== undefined ? { craftBlueprint: mergedBp } : {}),
          };
        }
        break;
      }
      case 'update_scene': {
        const idx = nodes.findIndex((n) => n.id === action.scene.id);
        if (idx !== -1) {
          const normalizedScene = normalizeSceneActionPayload(
            action.scene as Record<string, unknown>,
            nodes[idx]?.lineTags,
          );
          const mergedPatch = action.patch
            ? normalizeSceneActionPayload(
                action.patch as Record<string, unknown>,
                normalizedScene.lineTags ?? nodes[idx]?.lineTags,
              )
            : undefined;
          const mergedBp = mergeSceneCraftBlueprint(
            mergeSceneCraftBlueprint(nodes[idx]?.craftBlueprint, normalizedScene.craftBlueprint),
            mergedPatch?.craftBlueprint,
          );
          nodes[idx] = {
            ...nodes[idx],
            ...normalizedScene,
            ...(mergedPatch ?? {}),
            ...(mergedBp !== undefined ? { craftBlueprint: mergedBp } : {}),
            id: nodes[idx]!.id,
          };
        }
        break;
      }
      case 'remove_scene': {
        nodes = nodes.filter((n) => n.id !== action.id);
        break;
      }
      case 'add_edge': {
        const idx = edges.findIndex((e) => e.id === action.edge.id);
        if (idx === -1) {
          edges.push({ ...action.edge } as SceneEdge);
        } else {
          edges[idx] = { ...edges[idx], ...action.edge };
        }
        break;
      }
      case 'remove_edge': {
        edges = edges.filter((e) => e.id !== action.id);
        break;
      }
      case 'add_line': {
        const idx = lines.findIndex((l) => l.id === action.line.id);
        if (idx === -1) {
          lines.push({ ...LINE_DEFAULTS, ...action.line } as SceneLine);
        } else {
          lines[idx] = { ...lines[idx], ...action.line };
        }
        break;
      }
      case 'update_line': {
        const idx = lines.findIndex((l) => l.id === action.line.id);
        if (idx !== -1) lines[idx] = { ...lines[idx], ...action.line };
        break;
      }
      case 'remove_line': {
        lines = lines.filter((l) => l.id !== action.id);
        break;
      }
    }
  }

  return {
    ...graph,
    nodes: nodes.map((node) =>
      node.timePlanRef ? { ...node, timePlanRef: { ...node.timePlanRef } } : node,
    ),
    edges,
    lines,
    ...(graph.narrativeTime ? { narrativeTime: structuredClone(graph.narrativeTime) } : {}),
  };
}

// ── topology_role → validation profile routing (Story 1.2 D4) ──
// 声明表：哪型走哪套校验。Story 1.3 的 checkReachability / checkMeshMapping 基于此
// profile dispatch（mainlineReachability / meshMapping 标志驱动，非硬编码 role 名），
// profile 改表即自动跟随。

export interface ValidationProfile {
  /**
   * Type 1 收敛线：要求每条 converging 线有路径到 convergence_target 锚点
   * (PLOTTER K_N 多线版多根可达 BFS)。1.3 实现。
   */
  mainlineReachability: boolean;
  /**
   * Type 2 网状线：要求 worldEventRef|themeRef 映射存在（§1.7 mesh mapping）。
   * 1.3 实现。
   */
  meshMapping: boolean;
  /**
   * 豁免主线可达性：offline / if-branch / side 本就脱离主线（1.7 self-validation）。
   */
  exempt: boolean;
}

/**
 * topology_role → 校验 profile 路由声明表。
 * checkReachability / checkMeshMapping / validateSceneGraph 经 getValidationProfile 消费。
 */
export const LINE_VALIDATION_PROFILE = {
  converging: { mainlineReachability: true, meshMapping: false, exempt: false },
  'parallel-worldview': { mainlineReachability: false, meshMapping: true, exempt: false },
  offline: { mainlineReachability: false, meshMapping: false, exempt: true },
  'if-branch': { mainlineReachability: false, meshMapping: false, exempt: true }, // 1.7 self-validation
  side: { mainlineReachability: false, meshMapping: false, exempt: true },
} as const satisfies Readonly<Record<LineTopologyRole, ValidationProfile>>;

/**
 * consumer-facing profile dispatch（1.2 声明、1.3 实现）。
 * 给定 topology_role 返回该校验 profile；checkReachability / checkMeshMapping 据此决定是否跑。
 */
export function getValidationProfile(role: LineTopologyRole): ValidationProfile {
  return LINE_VALIDATION_PROFILE[role];
}

// ── Story 1.3 校验层（design §3）──
// 全部确定性图算法（DFS/BFS/集合存在性），零 LLM 调用、零主观阈值。
// Issue 用叙事语言表述（message），不暴露图论术语 / topology_role 给最终读者。

export type IssueSeverity = 'error' | 'warning' | 'info';

export interface SceneGraphIssue {
  /** issue code，如 'causal-cycle' | 'unreachable-line' | 'missing-mesh-mapping' | 'dangling-line-tag'。 */
  code: string;
  severity: IssueSeverity;
  /** 叙事语言表述（非图论术语）。 */
  message: string;
  /** 牵涉的 node / edge / line。art_overrides.scope 按此 id 限定。 */
  targets: { kind: 'node' | 'edge' | 'line'; id: string }[];
  /** 可选的修复建议（叙事语言）。 */
  suggestion?: string;
}

// 仅 CAUSAL + SUSPENSE 是进 DAG 的前向边（design §6 / sceneEdgeTypeSchema）。
const FORWARD_EDGE_TYPES = new Set(['CAUSAL', 'SUSPENSE']);

/**
 * 构造前向边邻接表（CAUSAL + SUSPENSE）。防御性：edge.from/to 不在 nodes 列表时
 * 仍为其建 key（schema 不强制 edge↔node ref 完整性，纯代码校验须容忍），故 cycle/
 * reachability 不会因幻影端点崩溃。幻影端点本身由 findDanglingEdgeEndpoints 单独
 * 报 dangling-edge-endpoint warning（CR-010），cycle/reachability 结果仍按图结构如实计算。
 *
 * Story 1.7：detectCausalCycle 改 branch-aware 后，canon / 每 branch 各用独立 adjacency；
 * checkReachability 仍用此「全前向边」adjacency（可达性不分 branch——branch 节点经 fork
 * in-edge 可达 canon target 是合法的，不该被分支隔离误判为不可达）。
 */
function buildForwardAdjacency(graph: SceneGraph): Map<string, string[]> {
  const adjacency = new Map<string, string[]>();
  for (const n of graph.nodes) adjacency.set(n.id, []);
  for (const edge of graph.edges) {
    if (!FORWARD_EDGE_TYPES.has(edge.type)) continue;
    if (!adjacency.has(edge.from)) adjacency.set(edge.from, []);
    if (!adjacency.has(edge.to)) adjacency.set(edge.to, []);
    adjacency.get(edge.from)!.push(edge.to);
  }
  return adjacency;
}

// ── Story 1.7: branch-aware 边归属推断（design §3.1，不加 edge 字段）──
// 边归属从端点 origin_ref 推断：canon 边 = 两端点均无 origin_ref；
// 涉及 branch 拷贝（任一端点有 origin_ref）= branch 边，归该拷贝所在 if-branch 线。
// canon cycle 排除所有 branch 边 → 不因 branch 存在报假环（AC1 边级）。

/**
 * 找 branch 拷贝节点所属的 if-branch 线 id（lineTags 中的 if-branch 线）。
 * 退化：lineTags 无 if-branch 线时取首个 lineTag，再退化取 sentinel（防御性，不崩）。
 */
function findBranchLineId(graph: SceneGraph, branchNode: SceneNode): string {
  const branchLine = graph.lines.find(
    (l) => l.topology_role === 'if-branch' && branchNode.lineTags.includes(l.id),
  );
  return branchLine?.id ?? branchNode.lineTags[0] ?? '__unknown_branch';
}

/**
 * 推断前向边归属（design §3.1）。
 * - 两端点 origin_ref 均空 → canon 边，返回 null。
 * - 否则（任一端点为 branch 拷贝）→ branch 边，返回该拷贝所属 if-branch 线 id。
 *   归属优先看 `to` 端点（P→拷贝 fork in-edge 的 to 是拷贝）；merge-back（拷贝→canon）
 *   用 `from` 端点。canon cycle 因此排除所有触及 branch 拷贝的边。
 */
function edgeBranchKey(
  graph: SceneGraph,
  edge: SceneEdge,
  nodeById: Map<string, SceneNode>,
): string | null {
  const toNode = nodeById.get(edge.to);
  const fromNode = nodeById.get(edge.from);
  const toHasOrigin = !!toNode?.origin_ref;
  const fromHasOrigin = !!fromNode?.origin_ref;
  if (!toHasOrigin && !fromHasOrigin) return null; // canon 边
  const branchNode = toHasOrigin ? toNode! : fromNode!;
  return findBranchLineId(graph, branchNode);
}

/**
 * 三色 DFS 环检测（显式栈迭代，CR-011/CR-005 深链不溢出）。输入 adjacency → 返回所有环
 * （每个环 = 构成环的 node id 列表）。算法语义：回边到 GRAY = 环，环路径 = 当前 DFS
 * 路径从 v 到 top.node 这一段。
 */
function detectCyclesInAdjacency(adjacency: Map<string, string[]>): string[][] {
  const WHITE = 0,
    GRAY = 1,
    BLACK = 2;
  const color = new Map<string, number>();
  for (const id of adjacency.keys()) color.set(id, WHITE);
  const cycles: string[][] = [];

  for (const root of adjacency.keys()) {
    if (color.get(root) !== WHITE) continue;
    const path: string[] = [];
    const stack: Array<{ node: string; next: number }> = [{ node: root, next: 0 }];
    color.set(root, GRAY);
    path.push(root);

    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      const neighbors = adjacency.get(top.node) ?? [];
      if (top.next < neighbors.length) {
        const v = neighbors[top.next++];
        const c = color.get(v);
        if (c === GRAY) {
          const cycleStart = path.indexOf(v);
          cycles.push(path.slice(cycleStart));
        } else if (c === WHITE) {
          color.set(v, GRAY);
          path.push(v);
          stack.push({ node: v, next: 0 });
        }
        // BLACK = 已完成，跳过。
      } else {
        color.set(top.node, BLACK);
        path.pop();
        stack.pop();
      }
    }
  }
  return cycles;
}

/**
 * CAUSAL + SUSPENSE 前向边 DAG 无环检测（design §3.1 / child3 §2.1 K_C）。
 * 三色 DFS：遇回边（指向当前路径中 GRAY 节点）= 环。
 *
 * Story 1.7 branch-aware（design §3.1）：按 branch 分区（端点 origin_ref 推断归属，不加
 * edge 字段）：canon cycle 排除所有 branch 边（不因 branch 报假环 → AC1）；每 branch 独立
 * cycle 检测（AC2）。canon 环 = error（读者可见情节洞）；branch 环 = warning（if-branch
 * validation warning 级，分支可选内容、严重度低于 canon）。
 *
 * 回归：无 branch（无 origin_ref 节点）时所有前向边归 canon → 与原实现完全等价（同测过）。
 */
export function detectCausalCycle(graph: SceneGraph): SceneGraphIssue[] {
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));

  // 分区：canon adjacency + 每 branch 独立 adjacency（均初始化全 node key，含幻影端点防御）
  const canonAdj = new Map<string, string[]>();
  for (const n of graph.nodes) canonAdj.set(n.id, []);
  const branchAdjs = new Map<string, Map<string, string[]>>();

  for (const edge of graph.edges) {
    if (!FORWARD_EDGE_TYPES.has(edge.type)) continue;
    const branchKey = edgeBranchKey(graph, edge, nodeById);
    let adj: Map<string, string[]>;
    if (branchKey === null) {
      adj = canonAdj;
    } else {
      adj = branchAdjs.get(branchKey) ?? new Map();
      if (!branchAdjs.has(branchKey)) {
        for (const n of graph.nodes) adj.set(n.id, []);
        branchAdjs.set(branchKey, adj);
      }
    }
    if (!adj.has(edge.from)) adj.set(edge.from, []);
    if (!adj.has(edge.to)) adj.set(edge.to, []);
    adj.get(edge.from)!.push(edge.to);
  }

  const issues: SceneGraphIssue[] = [];

  // canon cycle → error
  for (const cycle of detectCyclesInAdjacency(canonAdj)) {
    issues.push({
      code: 'causal-cycle',
      severity: 'error',
      message: '因果链形成闭环：读者会看到一个没有来源的结果，情节出现可见的洞。',
      targets: cycle.map((id) => ({ kind: 'node' as const, id })),
      suggestion: '打断环中某条因果边，或把它改为非因果的关联。',
    });
  }

  // per-branch cycle → warning
  for (const adj of branchAdjs.values()) {
    for (const cycle of detectCyclesInAdjacency(adj)) {
      issues.push({
        code: 'causal-cycle',
        severity: 'warning',
        message: '这条 IF 分支的因果链绕回了它自己：分支里会出现一个没有来源的结果。',
        targets: cycle.map((id) => ({ kind: 'node' as const, id })),
        suggestion: '打断这条分支里的某个环，或把它改为非因果的关联。',
      });
    }
  }

  return issues;
}

/**
 * Type 1 收敛线多根可达（design §3.2 / child3 §2.1 K_N）。
 * 对每条 profile.mainlineReachability=true 的线：BFS 该线节点能否（经前向边）到达
 * convergence_target。不可达 = warning（网状天然松，不 block）。
 * 反向 BFS（从 target 沿反向边扩展）= 一次 per target 求出「能到达 target 的节点集」，
 * 线节点不在集内 = 不可达。
 */
export function checkReachability(graph: SceneGraph): SceneGraphIssue[] {
  const adjacency = buildForwardAdjacency(graph);
  const reverseAdj = new Map<string, string[]>();
  for (const [u, vs] of adjacency) {
    for (const v of vs) {
      if (!reverseAdj.has(v)) reverseAdj.set(v, []);
      reverseAdj.get(v)!.push(u);
    }
  }

  const targetCache = new Map<string, Set<string>>();
  const computeCanReach = (target: string): Set<string> => {
    const cached = targetCache.get(target);
    if (cached) return cached;
    const reachable = new Set<string>([target]);
    const queue: string[] = [target];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const prev of reverseAdj.get(cur) ?? []) {
        if (!reachable.has(prev)) {
          reachable.add(prev);
          queue.push(prev);
        }
      }
    }
    targetCache.set(target, reachable);
    return reachable;
  };

  const issues: SceneGraphIssue[] = [];
  const nodeIds = new Set(graph.nodes.map((n) => n.id));
  for (const line of graph.lines) {
    if (!getValidationProfile(line.topology_role).mainlineReachability) continue;
    // converging 线无 convergence_target = 结构性缺陷（收束线必须收束到某锚点）。
    // 与 §3.3 missing-mesh-mapping 对称：parallel-worldview 缺 worldEventRef/themeRef
    // 报 warning，converging 缺 target 同理报 warning。确定性存在性检查（非语义），
    // 补 prompt 侧 guard 之外的防线（用户手改 yaml 删 target 也兜住）。原 silent-skip
    // 会隐藏该缺陷——data channel 应暴露，不应静默。
    if (!line.convergence_target) {
      issues.push({
        code: 'missing-convergence-target',
        severity: 'warning',
        message: `线「${line.name}」是收束线但没有指定收束锚点，不知道这条线要汇向哪个场景。`,
        targets: [{ kind: 'line' as const, id: line.id }],
        suggestion: '为这条线指定 convergence_target（通常是 core-anchor 场景的 id）。',
      });
      continue; // 无 target 无法做可达性 BFS
    }
    // CR-010/CR-016: convergence_target 指向不存在的 node -> dangling（区别于
    // unreachable-line：修复方向是 target ref 本身，不是因果链）。确定性存在性检查，
    // 兑现 docstring「校验会暴露残留」承诺（remove_scene 不级联 -> 残留 target 由这里报）。
    if (!nodeIds.has(line.convergence_target)) {
      issues.push({
        code: 'dangling-convergence-target',
        severity: 'warning',
        message: `线「${line.name}」的收束锚点「${line.convergence_target}」不存在，这条线不知道汇向哪。`,
        targets: [{ kind: 'line' as const, id: line.id }],
        suggestion: '把 convergence_target 改成已存在的 core-anchor 场景 id，或补上该锚点场景。',
      });
      continue; // target 悬空无法做可达性 BFS
    }
    const lineNodeIds = graph.nodes.filter((n) => n.lineTags.includes(line.id)).map((n) => n.id);
    if (lineNodeIds.length === 0) continue;
    const canReach = computeCanReach(line.convergence_target);
    const unreachable = lineNodeIds.filter((id) => !canReach.has(id));
    if (unreachable.length > 0) {
      issues.push({
        code: 'unreachable-line',
        severity: 'warning',
        message: `线「${line.name}」有场景接不上收束锚点，这条线可能悬空或断链。`,
        targets: unreachable.map((id) => ({ kind: 'node' as const, id })),
        suggestion: '补上因果链让它通向锚点，或把这条线改为 offline / side 类型。',
      });
    }
  }
  return issues;
}

/**
 * Type 2 网状映射存在性（design §3.3 / child3 §1.7/§2.1）。
 * 对每条 profile.meshMapping=true 的线：要求 worldEventRef | themeRef 至少有一个。
 * 缺 = warning。无 parallel-worldview 线时自动 no-op（profile 路由）。
 *
 * CR-006 by-design 边界：仅检查字段「存在性」（line 是否声明了 worldEventRef/themeRef），
 * 非引用完整性--scene_graph 内无世界事件/主题表，worldEventRef/themeRef 指向的实体
 * 在图外（world_setting / 主题画像），ref 是否指向真实存在的实体归未来消费者（brief 编译
 * 4.1 / 一致性校验）在拥有该表时校验。纯代码此处只做不依赖外部表的确定性存在性检查。
 */
export function checkMeshMapping(graph: SceneGraph): SceneGraphIssue[] {
  const issues: SceneGraphIssue[] = [];
  for (const line of graph.lines) {
    if (!getValidationProfile(line.topology_role).meshMapping) continue;
    if (!line.worldEventRef && !line.themeRef) {
      issues.push({
        code: 'missing-mesh-mapping',
        severity: 'warning',
        message: `网状线「${line.name}」没有锚定任何世界事件或主题，可能与主线脱节。`,
        targets: [{ kind: 'line' as const, id: line.id }],
        suggestion: '为这条线指定 worldEventRef 或 themeRef，或改为 converging 类型。',
      });
    }
  }
  return issues;
}

// ── edge endpoint reference integrity (Story 1.3 CR-010/CR-016) ──
// edge.from/to 应指向现存 SceneNode.id；指向幻影节点 = dangling。确定性存在性检查
// （非语义）。remove_scene 不级联（design 选择：保持机械可预测）-> 残留 edge 由这里暴露，
// 兑现 applySceneGraphActions docstring「校验会暴露残留」承诺。

export interface DanglingEdgeEndpoint {
  /** edge.id whose from/to doesn't resolve to a SceneNode. */
  edge: string;
  /** endpoint ids that don't match any SceneNode.id. */
  missing: string[];
}

/**
 * 找出所有 from/to 不指向现存 SceneNode.id 的 edge。
 * 返回空数组 = 所有 edge 端点都解析到 node（无 dangling）。
 */
export function findDanglingEdgeEndpoints(graph: SceneGraph): DanglingEdgeEndpoint[] {
  const nodeIds = new Set(graph.nodes.map((n) => n.id));
  const result: DanglingEdgeEndpoint[] = [];
  for (const edge of graph.edges) {
    const missing: string[] = [];
    if (!nodeIds.has(edge.from)) missing.push(edge.from);
    if (!nodeIds.has(edge.to)) missing.push(edge.to);
    if (missing.length > 0) result.push({ edge: edge.id, missing });
  }
  return result;
}

// ── cross-field sceneRef integrity（task 09-23-e9-followup-fixes W2 战线 C）──
// info_release_map entries.sceneRef 与 promise_registry beats.sceneRef 都指向 SceneNode.id
// （sibling *_ref 约定）。方法论期场景未建时允许语义占位 id 悬空（9.2b-d skill 明文指引
// 「场景还没建时用语义短名占位」），建场者（story-planner / leader 直改 scene_graph_update）
// 落地时对账收敛。唯一机械判据 = 引用值 ∉ sceneGraph.nodes[].id——「待场景落地对齐」是
// 汇报文字非数据标记（notes 无占位惯例），无法从数据面区分「故意占位」与「拼错 id」，
// 语义分野归 LLM/人审（ADR-3 范式判据：本函数只做存在性检查，不判意图）。
// CR-4 可判定性归一（仍纯机械、零语义）：空/空白 sceneRef 不是引用（'' ∉ nodes 恒真会产
// refId='' 的假悬空行）——跳过不判；条目缺 id / id 非字符串 / 空串 id 时 ownerHint 回退
// '未命名条目'（防下游渲染「条目「」」空锚文案）。
// growth_curve.linked_episode_ids **不在**检测范围（episode 侧责任分界归 episode-planner
// 家族；可空数组 default [] = 合法留空，与必填 sceneRef 的悬空形态不同类——task prd R3 /
// research C §1.3）。

/**
 * 悬空所在的意图轨 field 标签。命名分叉注记：数据 field 键是 `promise_registry`（creativeFieldKeys，
 * yaml from_state / agentContracts reads 用它），本标签取**写工具家族**名 `promise_ledger`
 * （promise_ledger_update——对账改写路由目标；mirror agentContracts owns 注释「promise_registry 的
 * 实际写入 = promise_ledger_update 工具」既有双名惯例）。读通道输入键 promiseLedger ↔ 读工具 query_promise。
 */
export type DanglingSceneRefField = 'info_release_map' | 'promise_ledger';

export interface DanglingSceneRef {
  /** 悬空引用所在的意图轨 field（对账改写按 field 路由：info_release_map_update / promise_ledger_update）。 */
  field: DanglingSceneRefField;
  /** 悬空的占位场景 id（sceneRef 值，∉ sceneGraph.nodes[].id）。 */
  refId: string;
  /** 待改写条目定位锚：info_release = entry.id；promise beat = beat.id（含 projector 自然键 `${promiseId}::${sceneRef}` 形态）。缺 id / 非字符串 / 空串 id → '未命名条目'（CR-4）。 */
  ownerHint: string;
  /** 语义短摘（info_release = notes；promise = note）——占位与真场景的语义对上靠它读。 */
  note?: string;
}

export interface DanglingSceneRefsInput {
  /** info_release_map 现值（`{entries:[…]}` 读形态或完整 map；null/undefined = 该 field 读失败，跳过不判）。 */
  infoRelease?: unknown;
  /** promise_registry 现值（`{beats:[…]}` 读形态或完整 registry；null/undefined = 该 field 读失败，跳过不判）。 */
  promiseLedger?: unknown;
  /**
   * scene_graph 现值（`{nodes:[…]}` 读形态或完整 graph）。
   * **缺失 / nodes 非数组（读失败/损坏）→ 返 []**：无从判定 id 集 ≠ 全部悬空，静默产全量
   * 假阳性会训练消费者无视提示（mirror 读失败不阻断主路径哲学；空数组 nodes 是合法判定
   * 基线——fresh 项目还没建场，entries/beats 确实全悬空）。
   */
  sceneGraph?: unknown;
}

/** 宽容取 object 属性里的对象数组（unknown → Array 过滤非 object 元素；形态不对 → 空）。 */
function objectArrayOf(
  source: unknown,
  key: 'nodes' | 'entries' | 'beats',
): Record<string, unknown>[] {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return [];
  const arr = (source as Record<string, unknown>)[key];
  if (!Array.isArray(arr)) return [];
  return arr.filter(
    (x): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x),
  );
}

/** 非空 string 归一（undefined/null/空白串 → undefined）。 */
function optionalRefNote(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v : undefined;
}

/**
 * ownerHint 回退（CR-4）：缺 id / id 非字符串 / 空串 id → '未命名条目'
 * （空锚会让下游渲染「条目「」引用…」假条目文案）。非空 id 原样透传（不 trim）。
 */
function ownerHintOf(v: unknown): string {
  return optionalRefNote(v) ?? '未命名条目';
}

/**
 * 找出 info_release_map entries 与 promise beats 里引用了不存在 SceneNode.id 的 sceneRef
 * （cross-field 悬空引用检测，findDangling* 家族——确定性存在性检查，非语义）。
 * 可判定性归一（CR-4）：sceneRef 空/纯空白不是引用（无对账意义），跳过不判。
 * 返回空数组 = 全部引用都解析到现存场景（或 scene_graph 不可读无从判定——见输入契约）。
 */
export function findDanglingSceneRefs(input: DanglingSceneRefsInput): DanglingSceneRef[] {
  const rawNodes =
    input.sceneGraph !== null && typeof input.sceneGraph === 'object'
      ? (input.sceneGraph as Record<string, unknown>).nodes
      : undefined;
  if (!Array.isArray(rawNodes)) return []; // scene_graph 不可读 → 无从判定，不产议题（防假阳性）
  const nodeIds = new Set(
    objectArrayOf(input.sceneGraph, 'nodes')
      .map((n) => n.id)
      .filter((id): id is string => typeof id === 'string'),
  );

  const result: DanglingSceneRef[] = [];
  for (const entry of objectArrayOf(input.infoRelease, 'entries')) {
    const sceneRef = optionalRefNote(entry.sceneRef); // 空/空白 sceneRef → undefined = 非引用，跳过
    if (sceneRef === undefined || nodeIds.has(sceneRef)) continue;
    const note = optionalRefNote(entry.notes);
    result.push({
      field: 'info_release_map',
      refId: sceneRef,
      ownerHint: ownerHintOf(entry.id),
      ...(note !== undefined ? { note } : {}),
    });
  }
  for (const beat of objectArrayOf(input.promiseLedger, 'beats')) {
    const sceneRef = optionalRefNote(beat.sceneRef); // 空/空白 sceneRef → undefined = 非引用，跳过
    if (sceneRef === undefined || nodeIds.has(sceneRef)) continue;
    const note = optionalRefNote(beat.note);
    result.push({
      field: 'promise_ledger',
      refId: sceneRef,
      ownerHint: ownerHintOf(beat.id),
      ...(note !== undefined ? { note } : {}),
    });
  }
  return result;
}

// ── isolated node（08-26 结构页重构 批 5 / dogfood R2 #34）──
// 无任何连边（from/to 均不触及）的节点 = 孤立。孤立 ≠ 错——草稿期合法
// （severity info，非 error/warning）；无线可数 = 结构判定非语义（ADR-3 纯代码）。
// if-branch-orphan 只覆盖 if 分支线内部；本规则是全图通用的「单点无线」提示，
// 经 UI ValidationBadges 通道零新 UI（灰 i 角标）。消费面：Timeline/工作台校验
// 角标 + SceneEditPopover issues 区 + leader prompt structure-issues 段。

/**
 * 找出所有不被任何 edge（from 或 to）触及的孤立节点。
 * 返回空数组 = 所有节点都有连边（或图无节点）。
 */
export function findIsolatedNodes(graph: SceneGraph): SceneNode[] {
  const touched = new Set<string>();
  for (const edge of graph.edges) {
    touched.add(edge.from);
    touched.add(edge.to);
  }
  return graph.nodes.filter((n) => !touched.has(n.id));
}

/**
 * 应用 art_overrides（design §5）：命中的 issue 降级为 info（不 block、仍可见）。
 * 匹配规则（CR-012 修正）：
 * - check 相等；
 * - scope 缺省 = 该 code 全豁免（语义不变）；
 * - scope 给定 = issue 的 target 集合须整体落在 override.scope 所标识的 target 集合内。
 *   buildArtOverridesForErrors 把整 target 集合的稳定签名（sorted ids join）写入 scope，
 *   故此匹配精确到 issue 实例，不再因共享某 node 连带静音结构不同的同 code issue
 *   （如两个共享一个节点的不同因果环--旧 `targets.some(t => t.id === scope)` 的 bug）。
 */
function applyArtOverrides(
  issues: SceneGraphIssue[],
  overrides: SceneArtOverride[],
): SceneGraphIssue[] {
  if (overrides.length === 0) return issues;
  return issues.map((issue) => {
    const issueIds = new Set(issue.targets.map((t) => t.id));
    const matched = overrides.some((o) => {
      if (o.check !== issue.code) return false;
      if (o.scope === undefined) return true; // 全豁免该 check
      // scope = sorted-joined target ids（buildArtOverridesForErrors 写入）。
      const overrideIds = new Set(o.scope.split(',').filter(Boolean));
      if (overrideIds.size === 0) return true; // 防御：空 scope 视为全豁免
      // issue 的 target 集合须整体落在 override 所标识的实例内（实例级精确匹配）。
      return [...issueIds].every((id) => overrideIds.has(id));
    });
    return matched ? { ...issue, severity: 'info' } : issue;
  });
}

// ── Story 1.7 共享 helper（CR-05 抽取：fork 下游集 + fork-point 推断单一修复点）──
// expandForkBranch / canonDiff / checkIfBranches 三处复用，避免算法漂移分散。
// 范式：纯代码图遍历 + 集合存在性，零 LLM、零语义判断（ADR-3）。

/**
 * 计算 fork-point P 的 canon 下游集（post-fork 范围，CR-01 核心 + CR-05）。
 *
 * 从 forkId 沿前向边（CAUSAL/SUSPENSE）BFS，限 main-thread Line 节点（lineTags 含
 * 主线 id）。**不含 forkId 自身**。**不限 storyTime**（CR-01 修正：旧 `storyTime>P`
 * proxy 在等故事时链 `P(t1)→X(t1)→Y(t2)` 上破裂——X 等故事时不拷、Y 拷，Y' 无入边
 * 假阳性 orphan/missing-fork-point；前向 BFS 已天然是「P 之后 causally」，storyTime
 * 过滤是多余且有害的 proxy）。
 *
 * main-thread Line 取 `is_main_thread:true`；群像退化（无主线）→ forkNode 所在 Line。
 *
 * 消费者：expandForkBranch（决定拷贝集）+ canonDiff（决定 post-fork canon 范围）。
 */
function computeCanonDownstream(graph: SceneGraph, forkId: string): Set<string> {
  const forkNode = graph.nodes.find((n) => n.id === forkId);
  if (!forkNode) return new Set();

  const mainLine =
    graph.lines.find((l) => l.is_main_thread) ??
    graph.lines.find((l) => forkNode.lineTags.includes(l.id)) ??
    null;
  const mainLineIds: Set<string> = mainLine ? new Set([mainLine.id]) : new Set(forkNode.lineTags);

  const forwardAdj = buildForwardAdjacency(graph);
  const downstream = new Set<string>();
  const visited = new Set<string>([forkId]); // 排除 forkId 自身
  const queue: string[] = [forkId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of forwardAdj.get(cur) ?? []) {
      if (visited.has(next)) continue;
      const nextNode = graph.nodes.find((n) => n.id === next);
      if (!nextNode) continue;
      // 限 main-thread 子图：非主线节点阻断（不拷贝、不穿过）
      if (!nextNode.lineTags.some((t) => mainLineIds.has(t))) continue;
      visited.add(next);
      downstream.add(next); // 不限 storyTime（CR-01：proxy 破裂）
      queue.push(next);
    }
  }
  return downstream;
}

/**
 * 推断 branch 的 fork-point（CR-05）：canon 节点（无 origin_ref）经前向边连入 branch
 * （`e.to ∈ branchNodeIds`）的 canon `from` 端 = fork in-edge 的 canon 源头。
 *
 * 消费者：checkIfBranches（fork-point 合法性 + 可达性 BFS 起点）+ canonDiff（post-fork
 * 范围起点）。返回 null = branch 无合法 fork-point（来源不明）。
 */
function inferForkPoint(graph: SceneGraph, branchNodeIds: Set<string>): SceneNode | null {
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  for (const e of graph.edges) {
    if (!FORWARD_EDGE_TYPES.has(e.type)) continue;
    if (!branchNodeIds.has(e.to)) continue;
    const fromNode = nodeById.get(e.from);
    if (fromNode && !fromNode.origin_ref) return fromNode;
  }
  return null;
}

/**
 * Story 1.7 if-branch 自校验（design §3.2，warning 级，松）。
 *
 * 对每条 if-branch 线（已 exempt 主线可达，1.2 profile）增 self-validation：
 * - fork-point 合法：存在 canon 节点（无 origin_ref）经前向边连入 branch（= fork in-edge 的 canon 端）。
 * - fork-point 角色正确：该 canon 节点 role='fork-point'（让分叉关系显式）。
 * - branch 节点从 fork-point 可达（无孤儿）：BFS over 前向边，branch 节点不在可达集 = 孤儿。
 * - origin_ref 悬空（design §2.4）：branch 拷贝指向已删 canon 节点 → warning（确定性存在性检查，
 *   同 findDanglingEdgeEndpoints 范式；用户删 canon 节点后 branch 拷贝追溯不上来源须暴露，不静默）。
 *
 * **不强制到达结局**（design §3.2 Q4 松：what-if 可开放未结；"结局好不好"= 语义归 Epic 4 LLM）。
 * branch 内部环由 detectCausalCycle per-branch cycle 报（warning），此处不重复。
 * Issue 用叙事语言（design §3.2 ④：用户不看图论词，如"这条 IF 分支有场够不到分叉点"）。
 *
 * 范式判据：全确定性图遍历 + 存在性检查，零 LLM、零语义判断。
 *
 * side（番外，design §3.3）：topology_role:'side' 已 exempt 主线可达（1.2 profile），无 fork/
 * origin_ref/自校验要求。**OOC + 基调语义校验 = stub 占位**（1.7 不实现，归同人 / Epic 5 LLM 裁判）。
 */
function checkIfBranches(graph: SceneGraph): SceneGraphIssue[] {
  const issues: SceneGraphIssue[] = [];
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const ifBranchLines = graph.lines.filter((l) => l.topology_role === 'if-branch');

  // CR-02: buildForwardAdjacency 一次构造（O(N+E)），可达性 BFS 复用，替代 per-branch
  // 全表 `for (const e of graph.edges)` 扫边（旧实现每分支 O(K×E)）。
  const fwd = buildForwardAdjacency(graph);

  for (const line of ifBranchLines) {
    const branchNodes = graph.nodes.filter((n) => n.lineTags.includes(line.id));
    const branchNodeIds = new Set(branchNodes.map((n) => n.id));
    if (branchNodeIds.size === 0) continue; // 空 branch 不校验

    // origin_ref 悬空（design §2.4）：branch 拷贝指向已删 canon 节点 → warning。
    // 确定性存在性检查（同 findDanglingEdgeEndpoints 范式）。放在 fork-point 推断之前：
    // 即使 fork-point 仍合法（P 在），branch 拷贝 origin_ref 悬空也是独立的来源追溯缺失，须单独暴露。
    for (const bn of branchNodes) {
      if (bn.origin_ref && !nodeById.has(bn.origin_ref)) {
        issues.push({
          code: 'if-branch-dangling-origin',
          severity: 'warning',
          message: `IF 分支「${line.name}」的场景「${bn.id}」指向了已被删除的主线场景（${bn.origin_ref}），追溯不上它的分叉来源。`,
          targets: [{ kind: 'node', id: bn.id }],
          suggestion: '补回被删的主线场景，或把这个分支场景的 origin_ref 清掉让它独立。',
        });
      }
    }

    // CR-05: fork-point 推断复用 inferForkPoint helper（与 canonDiff 单一修复点）
    const forkPoint = inferForkPoint(graph, branchNodeIds);
    if (!forkPoint) {
      issues.push({
        code: 'if-branch-missing-fork-point',
        severity: 'warning',
        message: `IF 分支「${line.name}」没有明确的分叉起点，看不出它是从主线的哪个抉择点分出来的。`,
        targets: [{ kind: 'line', id: line.id }],
        suggestion: '从主线某个抉择场景连一条因果边到这条分支的第一场。',
      });
      continue; // 无 fork-point 无法做可达性 BFS
    }

    // fork-point 角色合法（role='fork-point'，让分叉关系显式）
    if (forkPoint.role !== 'fork-point') {
      issues.push({
        code: 'if-branch-fork-point-role',
        severity: 'warning',
        message: `IF 分支「${line.name}」的分叉起点（场景「${forkPoint.id}」）没标成分叉点角色，分叉关系不够清晰。`,
        targets: [{ kind: 'node', id: forkPoint.id }],
        suggestion: `把场景「${forkPoint.id}」的角色标为 fork-point。`,
      });
    }

    // branch 节点从 fork-point 可达（无孤儿）：CR-02 复用 fwd adjacency BFS（不再全表扫边）
    const reachable = new Set<string>([forkPoint.id]);
    const queue: string[] = [forkPoint.id];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const next of fwd.get(cur) ?? []) {
        if (!reachable.has(next)) {
          reachable.add(next);
          queue.push(next);
        }
      }
    }
    const orphans = [...branchNodeIds].filter((id) => !reachable.has(id));
    if (orphans.length > 0) {
      issues.push({
        code: 'if-branch-orphan',
        severity: 'warning',
        message: `IF 分支「${line.name}」有场够不到分叉点，像悬在半空，接不上这条分支的因果。`,
        targets: orphans.map((id) => ({ kind: 'node' as const, id })),
        suggestion: '补上因果链让它从分叉点连下来，或把它拆成单独的线。',
      });
    }
    // Q4 松：不强制到达结局（what-if 可开放未结）—— 可选 ending 可达性 warning 推 Epic 4。
  }
  return issues;
}

/**
 * 编排（design §3.5）：全局因果环检测 + 按 profile 的 per-line 可达 / 映射 +
 * if-branch 自校验（1.7）+ 既有 lineTags 引用完整性（1.2 回归）→ 汇总 Issue[]，
 * 最后读 art_overrides 降级。供 1.5 Timeline flag / Epic 3 工作台 chat 消费。
 */
export function validateSceneGraph(graph: SceneGraph): SceneGraphIssue[] {
  const issues: SceneGraphIssue[] = [];

  // 全局：因果环（branch-aware：canon error + per-branch warning，1.7 §3.1）。
  issues.push(...detectCausalCycle(graph));

  // Per-line（按 profile dispatch）：可达性（converging）/ 映射（parallel-worldview）。
  issues.push(...checkReachability(graph));
  issues.push(...checkMeshMapping(graph));

  // Story 1.7 §3.2：if-branch 自校验（fork-point 合法 + 角色正确 + 无孤儿，warning 级）。
  // side 线 OOC/基调语义校验 = stub（design §3.3，归同人 / Epic 5），此处不实现。
  issues.push(...checkIfBranches(graph));

  // 1.2 回归：lineTags 引用完整性 → 结构化 Issue。
  for (const d of findDanglingLineTags(graph)) {
    issues.push({
      code: 'dangling-line-tag',
      severity: 'warning',
      message: `场景「${d.node}」标记了不存在的叙事线（${d.danglingTags.join(', ')}）。`,
      targets: [{ kind: 'node', id: d.node }],
      suggestion: '检查 lineTags 拼写，或先创建对应的叙事线。',
    });
  }

  // Story 1.3 CR-010/CR-016: edge 端点引用完整性 -> 结构化 Issue。
  // remove_scene 不级联 -> 残留 edge 端点悬空由这里暴露（兑现 docstring 承诺）。
  for (const d of findDanglingEdgeEndpoints(graph)) {
    issues.push({
      code: 'dangling-edge-endpoint',
      severity: 'warning',
      message: `场景连线「${d.edge}」指向了不存在的场景（${d.missing.join(', ')}），这条因果链是断的。`,
      targets: [{ kind: 'edge', id: d.edge }],
      suggestion: '补上缺失的场景节点，或删掉这条悬空边。',
    });
  }

  // 08-26 结构页重构 批 5（#34）：孤立节点（无任何连边）→ info（草稿期合法，
  // 提示「这场还没接进结构」——不 block、不催修）。
  // BMad CR 组4：① seenIds 去重——schema 不强制 node.id 唯一，重复 id 的损坏图
  // 会产出逐条相同的 issue（UI 角标计数虚高 + prompt 注入同质行）；同一 id 只报
  // 首个节点。② 消息用 title ?? id——author 可读名优先，id 兜底（title 与 UI 卡面
  // 同一显示口径）。
  const isolatedSeenIds = new Set<string>();
  for (const n of findIsolatedNodes(graph)) {
    if (isolatedSeenIds.has(n.id)) continue;
    isolatedSeenIds.add(n.id);
    issues.push({
      code: 'isolated-node',
      severity: 'info',
      message: `场景「${n.title ?? n.id}」没有任何连边，孤立地悬在结构之外（草稿期合法）。`,
      targets: [{ kind: 'node', id: n.id }],
      suggestion: '若它该推动剧情，从相邻场景连一条因果边过来；若只是草稿占位，可忽略。',
    });
  }

  return applyArtOverrides(issues, graph.art_overrides ?? []);
}

// ── Story 1.7: IF branch fork expander + canon diff（纯代码，ADR-3）──
// expandForkBranch：fork_branch action intent → 机械 add_line/add_scene/add_edge 批次
// （design §2.3）。canonDiff：post-fork 范围 branch vs canon 结构 shallow diff（design §2.4）。
// 范式判据：图遍历 / 拷贝 / 字段比较全确定性，零 LLM、零语义判断（"分叉含义"归 Epic 4 LLM）。

/**
 * Story 1.7 expandForkBranch（纯代码 expander，design §2.3）。
 *
 * 输入 graph + fork_branch action（fork_from_scene_id + branch_line_id）→ 输出既有
 * add_line / add_scene(带 origin_ref) / add_edge 批次，喂 applySceneGraphActions（projector
 * 保持机械 by-id）。LLM 只提 fork intent（在哪 fork + branch 名）；下游拷贝集计算 = 纯代码
 * 图遍历（AGENT-001：非语义判断，不该让 LLM 算）。
 *
 * 算法（design §2.3，CR-01/CR-04/CR-05 修正后）：
 * 1. CR-04 碰撞 guard：branch_line_id 已存在且非 if-branch → 跳过 add_line（不覆盖既有线身份）。
 * 2. 找 main-thread Line（is_main_thread:true；群像退化：fork-point 所在 Line）。
 * 3. CR-01 + CR-05：下游拷贝集 = computeCanonDownstream（前向 BFS、限主线、丢 storyTime proxy）。
 * 4. 每个下游 canon 节点 N → add_scene：新 id `${N.id}__${branchLineId}`（确定性可追溯），
 *    origin_ref=N.id，lineTags=[branchLineId]，role 降级 normal（fork-point 角色不继承）。
 * 5. 下游集内部前向边（两端皆 downstream）→ add_edge（from/to 重映新 id，type 保留，新 edge id）。
 * 6. CR-01 桥接边：每个无 branch-internal 入边的 downstream 拷贝 N' 补 P→N' 桥接（保 fan-out，
 *    避免 orphan）。type 取 canon P→N 直边 type（直边必存在——BFS 到达 N 必经某前驱，前驱不在
 *    downstream 则必是 P 直连；fallback 'CAUSAL' 纯防御，留作算法演进守卫）。
 *
 * expected_downstream_consumers:
 * - 同人-1（IF 结构深化 E1 S.1.7）：消费 fork_branch + expander 输出。
 * - Story 1.8（场↔章 M:N，已落地）：branch 拷贝继承 canon 的 presentationSpans（跨章发布交汇）。
 * - Story 1.9（叙事枚举，已落地）：branch 拷贝继承 canon 的 outcomeType/pacingRole（场结果/张弛角色）。
 */
export function expandForkBranch(
  graph: SceneGraph,
  action: Extract<SceneGraphAction, { op: 'fork_branch' }>,
): SceneGraphAction[] {
  const {
    fork_from_scene_id: forkId,
    branch_line_id: branchLineId,
    branch_line_name: branchLineName,
  } = action;

  // CR-04 碰撞 guard：branch_line_id 已存在且非 if-branch → 跳过 add_line（不静默改写既有线身份）。
  // 仍发 scene/edge 拷贝（branch 节点 lineTags 指 branchLineId，让既有线事实上承载 branch 节点；
  // 是否真承担 if-branch 角色由后续校验/人工裁决，不静默改写 topology_role）。
  const existingLine = graph.lines.find((l) => l.id === branchLineId);
  const skipAddLine = !!existingLine && existingLine.topology_role !== 'if-branch';

  // add_line（branch）— 总是声明（除非碰撞）；即使 P 缺失/无下游，作者声明 IF branch 的意图有效。
  // P 缺失 → 校验层报 if-branch-missing-fork-point（expander 不重复语义判断，design §6 职责分离）。
  const actions: SceneGraphAction[] = [];
  if (!skipAddLine) {
    actions.push({
      op: 'add_line',
      line: {
        id: branchLineId,
        name: branchLineName ?? branchLineId,
        topology_role: 'if-branch',
      },
    });
  }

  const forkNode = graph.nodes.find((n) => n.id === forkId);
  if (!forkNode) return actions; // P 不存在 → 仅声明空 branch，校验层报 fork-point 非法

  // CR-01 + CR-05: 下游拷贝集复用 computeCanonDownstream（causal-reachability，丢 storyTime proxy）
  const downstreamIds = computeCanonDownstream(graph, forkId);
  const downstream: SceneNode[] = [];
  for (const id of downstreamIds) {
    const n = graph.nodes.find((x) => x.id === id);
    if (n) downstream.push(n);
  }

  // 拷贝 downstream canon 节点 → add_scene（确定性 ID、origin_ref、lineTags、role 降级）
  const idMap = new Map<string, string>(); // canonId → branchCopyId
  for (const n of downstream) {
    const copyId = `${n.id}__${branchLineId}`;
    idMap.set(n.id, copyId);
    actions.push({
      op: 'add_scene',
      scene: {
        id: copyId,
        origin_ref: n.id,
        lineTags: [branchLineId],
        storyTime: n.storyTime,
        storyTimeLabel: n.storyTimeLabel,
        ...(n.timePlanRef ? { timePlanRef: { ...n.timePlanRef } } : {}),
        presentationOrder: n.presentationOrder,
        role: 'normal', // 降级：branch 拷贝不继承 fork-point/core-anchor 角色
        actRef: n.actRef,
        episodeId: n.episodeId,
        // Story 1.9：branch 拷贝继承 canon 场的结构角色（场结果 + 张弛角色），与 role/actRef 同理
        // （fork 后作者/LLM 可单独调整 branch 的这两字段）。primitive string，按值继承（无 deep-copy
        // 问题）。canonDiff.shallowNodeEqual 已纳入这两字段比较——分叉后 branch 改了会报 changed。
        outcomeType: n.outcomeType,
        pacingRole: n.pacingRole,
        // Story 1.8：branch 拷贝继承 canon 发布 spans（与 presentationOrder/episodeId 同列），
        // 让 IF 分支同样表达「这场跨哪些 episode 发布」。fork 后作者/LLM 可单独调整 branch 的 spans。
        // deep-copy（CR-002/006）：按值拷贝数组 + 每 span，免 branch 原地改（push/splice）静默 corrupt
        // canon + canonDiff 漏报（对齐 pattern-seeds CR-007 spread-copy 先例）。handler 路径经 Zod 重 parse
        // 已断别名；此 deep-copy 保护 action list 的直消费者（同人-1 IF / Epic 4.5 retrieval）。
        presentationSpans: n.presentationSpans?.map((s) => ({ ...s })),
      },
    });
  }

  // 下游集内部前向边（两端皆 downstream）→ add_edge（重映 id，type 保留）
  // 同时记录哪些 downstream 节点已有 branch-internal 入边（CR-01 桥接边判定用）
  const hasBranchInternalInput = new Set<string>();
  for (const e of graph.edges) {
    if (!FORWARD_EDGE_TYPES.has(e.type)) continue;
    if (downstreamIds.has(e.from) && downstreamIds.has(e.to)) {
      actions.push({
        op: 'add_edge',
        edge: {
          id: `${e.id}__${branchLineId}`,
          from: idMap.get(e.from)!,
          to: idMap.get(e.to)!,
          type: e.type,
        },
      });
      hasBranchInternalInput.add(e.to);
    }
  }

  // CR-01 桥接边：每个无 branch-internal 入边的 downstream 拷贝 N' 补 P→N' 桥接（保 fan-out，无 orphan）。
  // canon `P→X→Y`（X 等故事时）fork 后得 `P→X'→Y'`：X 无 branch-internal 入边（canon 前驱 P 不在 downstream）
  // → 补 P→X' 桥接；Y 有 branch-internal 入边（X'→Y'）→ 不补。
  for (const n of downstream) {
    if (hasBranchInternalInput.has(n.id)) continue; // 已有 branch-internal 入边，不需桥接
    const directEdge = graph.edges.find(
      (e) => FORWARD_EDGE_TYPES.has(e.type) && e.from === forkId && e.to === n.id,
    );
    actions.push({
      op: 'add_edge',
      edge: {
        id: `fork__${n.id}__${branchLineId}`,
        from: forkId,
        to: idMap.get(n.id)!,
        type: directEdge?.type ?? 'CAUSAL', // 直边必存在（BFS 不经非 downstream 前驱到达 N → 必 P 直连）；fallback 防御
      },
    });
  }

  return actions;
}

/**
 * Story 1.7 canonDiff（纯代码结构 diff，design §2.4）。
 *
 * 对比 branch Line 与其 canon 源（post-fork 范围），按 origin_ref 分类：
 * - added：branch 节点 origin_ref 缺省或指向不存在 canon（branch 独有）。
 * - removed：canon 下游节点无对应 branch 拷贝（canon 节点 fork 后被删 → 拷贝 origin_ref 悬空）。
 * - changed：origin_ref 指向现存 canon，结构字段 shallow diff（design §2.4）。
 * - same：origin_ref 指向现存 canon，结构字段全同。
 *
 * "changed" = 结构字段 shallow diff（role/storyTime/storyTimeLabel/presentationOrder/actRef/episodeId/outcomeType/pacingRole/presentationSpans；
 * **不含 lineTags**——branch 拷贝机械地标到不同 line 是 fork 本身的目的、非"分叉后变了什么"，
 * 含 lineTags 会让所有拷贝恒为 changed 失去信号；不含 id/origin_ref——id 恒不同，origin_ref 是指针）。
 * SceneNode 无 prose（D3 轻量壳），故 diff 仅结构层。范式：确定性字段比较，零语义（"分叉含义"归 Epic 4）。
 *
 * post-fork 范围 = fork-point P 之后主线节点（CR-05：复用 `computeCanonDownstream` + `inferForkPoint`
 * helper，与 expandForkBranch 单一修复点同算法）。P 推断 = `inferForkPoint`（canon 节点无 origin_ref
 * 且经前向边连入 branch = fork in-edge 的 canon 端）。
 *
 * expected_downstream_consumers:
 * - 同人-1（IF 结构深化）：消费 diff 做"分叉后变了什么"结构展示。
 * - Epic 4.5 retrieval：canonDiff 签名预留（不建 agent 工具包装，承 1.6 决议 scene_graph 不进 closure_*）。
 *   签名稳定：canonDiff(graph, branchLineId) → CanonDiff，调用方不该耦合内部字段顺序。
 */
export interface CanonDiffEdgeDelta {
  added: SceneEdge[];
  removed: SceneEdge[];
  changed: { branch: SceneEdge; canon: SceneEdge }[];
}

export interface CanonDiff {
  added: SceneNode[];
  removed: SceneNode[];
  changed: { branch: SceneNode; canon: SceneNode }[];
  same: SceneNode[];
  edges: CanonDiffEdgeDelta;
}

export function canonDiff(graph: SceneGraph, branchLineId: string): CanonDiff {
  const result: CanonDiff = {
    added: [],
    removed: [],
    changed: [],
    same: [],
    edges: { added: [], removed: [], changed: [] },
  };

  const branchNodes = graph.nodes.filter((n) => n.lineTags.includes(branchLineId));
  // branch 不存在（无 if-branch 线 / 无拷贝）→ 空delta（防御性，不崩）
  if (branchNodes.length === 0) return result;

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const branchNodeIds = new Set(branchNodes.map((n) => n.id));

  // CR-05: fork-point 推断 + canon 下游集复用 helper（与 expandForkBranch 同算法，单一修复点）。
  // canonDownstreamIds = post-fork canon 范围（P 之后主线 canon 节点）；computeCanonDownstream
  // 限 main-thread lineTags 已天然排除 branch 拷贝（branch lineTags=[branchLineId] 非主线）。
  const forkPoint = inferForkPoint(graph, branchNodeIds);
  const canonDownstreamIds = forkPoint
    ? computeCanonDownstream(graph, forkPoint.id)
    : new Set<string>();

  // branch 拷贝 → canon 源映射（仅当 origin_ref 指向现存 canon 节点）
  const branchToCanon = new Map<string, string>();
  for (const bn of branchNodes) {
    if (bn.origin_ref && nodeById.has(bn.origin_ref)) {
      branchToCanon.set(bn.id, bn.origin_ref);
    }
  }
  const canonToBranch = new Map<string, string>();
  for (const [copyId, canonId] of branchToCanon) canonToBranch.set(canonId, copyId);

  // 节点分类：added / same / changed
  for (const bn of branchNodes) {
    const canonId = branchToCanon.get(bn.id);
    if (!canonId) {
      // origin_ref 缺省 OR 指向不存在 canon（悬空）→ branch 独有 → added
      result.added.push(bn);
    } else {
      const canonNode = nodeById.get(canonId)!;
      if (shallowNodeEqual(bn, canonNode)) result.same.push(bn);
      else result.changed.push({ branch: bn, canon: canonNode });
    }
  }

  // removed：canon downstream 节点无对应 branch 拷贝
  for (const canonId of canonDownstreamIds) {
    if (!canonToBranch.has(canonId)) {
      const cn = nodeById.get(canonId);
      if (cn) result.removed.push(cn);
    }
  }

  // 边分类（仅 branch 内部边 vs canon post-fork 边；fork in-edge 一端 canon 一端 branch，排除）
  const branchInternalEdges = graph.edges.filter(
    (e) => branchNodeIds.has(e.from) && branchNodeIds.has(e.to),
  );
  const matchedCanonEdgeIds = new Set<string>();
  for (const be of branchInternalEdges) {
    const canonFrom = branchToCanon.get(be.from);
    const canonTo = branchToCanon.get(be.to);
    if (!canonFrom || !canonTo) {
      // branch 端点是 added 节点（无 canon 映射）→ 边 added
      result.edges.added.push(be);
      continue;
    }
    const matchingCanon = graph.edges.find(
      (ce) =>
        ce.from === canonFrom &&
        ce.to === canonTo &&
        canonDownstreamIds.has(canonFrom) &&
        canonDownstreamIds.has(canonTo),
    );
    if (!matchingCanon) {
      result.edges.added.push(be);
    } else {
      matchedCanonEdgeIds.add(matchingCanon.id);
      if (be.type !== matchingCanon.type) {
        result.edges.changed.push({ branch: be, canon: matchingCanon });
      }
      // type 相同 → same（不报告，design §2.4 edges 无 same 类）
    }
  }
  // canon post-fork 边未被任何 branch 边匹配 → removed
  for (const ce of graph.edges) {
    if (!canonDownstreamIds.has(ce.from) || !canonDownstreamIds.has(ce.to)) continue;
    if (branchNodeIds.has(ce.from) || branchNodeIds.has(ce.to)) continue;
    if (!matchedCanonEdgeIds.has(ce.id)) result.edges.removed.push(ce);
  }

  return result;
}

/**
 * SceneNode 结构字段 shallow 相等（canonDiff "changed" 判定）。
 * 比较字段：role/storyTime/storyTimeLabel/presentationOrder/actRef/episodeId/outcomeType/pacingRole/title/summary/presentationSpans。
 * **不含 lineTags**（branch 拷贝机械标到不同 line 是 fork 目的、非分叉后变更信号）。
 * **不含 id/origin_ref**（id 恒不同；origin_ref 是指针）。SceneNode 无 prose（D3 壳）。
 *
 * presentationSpans 数组比较（Story 1.8）：用 JSON.stringify 稳定序列化后字符串比较。spans 是
 * `[{episodeId, pos}]` 简单值数组，JSON 序列化对元素顺序敏感（顺序变 = 不同发布编排 = 分叉后变了），
 * 满足 canonDiff「分叉后变了什么」的语义。undefined 归一为 [] 与缺失 spans（单章场）一致。
 * 简单值数组无需 deep-equal 库；稳定且可读（implement 选型理由）。
 *
 * outcomeType/pacingRole（Story 1.9）：primitive string，`?? ''` 归一后按值比较（对齐上方
 * presentationSpans `?? []` 的第三态归一哲学——undefined 与 '' 同为「未设」，免 LLM/手改产 ''
 * 落第三态致假 changed；BMad CR EDGE-1）。实值差异（如 '惨胜' vs '反转'、'达成' vs ''/undefined）
 * 仍是「分叉后变了什么」的合法 changed 信号。mice_type 在 Line 上不进 node diff（见 §4.3）。
 *
 * title/summary（dogfood R2 批次0）：同 `?? ''` 归一比较（mirror 1.9 两字段）——branch 改了场景
 * 标题/摘要是「分叉后变了什么」的合法 changed 信号；schema .min(1) + `?? ''` 归一致 '' 不入数据。
 */
function shallowNodeEqual(a: SceneNode, b: SceneNode): boolean {
  return (
    a.role === b.role &&
    a.storyTime === b.storyTime &&
    a.storyTimeLabel === b.storyTimeLabel &&
    JSON.stringify(a.timePlanRef ?? null) === JSON.stringify(b.timePlanRef ?? null) &&
    a.presentationOrder.chapter === b.presentationOrder.chapter &&
    a.presentationOrder.pos === b.presentationOrder.pos &&
    a.actRef === b.actRef &&
    a.episodeId === b.episodeId &&
    (a.outcomeType ?? '') === (b.outcomeType ?? '') &&
    (a.pacingRole ?? '') === (b.pacingRole ?? '') &&
    (a.title ?? '') === (b.title ?? '') &&
    (a.summary ?? '') === (b.summary ?? '') &&
    JSON.stringify(a.presentationSpans ?? []) === JSON.stringify(b.presentationSpans ?? [])
  );
}

// ── Story 4.1 scene 精选：按 episode 取本章相关 scene 结构摘要（design §3.1）──
//
// 4.0 draft-writer 的 `{{storyPlan}}` 是 `JSON.stringify(scene_graph 全量)`（粗 dump，含 edges/lines/
// art_overrides/version/updatedBy 等写作无关字段）。4.1 升级为「精选本章涉及场的结构面」——既瘦身上下文
// （只注本章相关 + 只注结构字段），又承接 Story 1.6 deferred（scene 召回消费点 = Writer compiled context，
// scene_graph 走纯代码结构查询，不进 closure_* 语义索引）。
//
// 范式判据（ADR-3 / .trellis/spec/core/creative-vs-mechanical.md）：本节全是确定性结构查询（id 相等比较
// + 字段投影）——「不理解意义」。episode 归属判定（episodeId 直挂 / presentationSpans M:N）= 机械 ref
// 匹配；结构面投影 = 字段子集提取。不判「这场重要不重要」「这场讲什么」（归 LLM）。scene_graph 走纯代码
// 结构查询，**不进 closure_***（Story 1.6 决议：scene 召回消费点 = Writer compiled context，非语义索引）。
//
// scene 匹配单源（DRY）：原 brief-compiler `sceneMatchesEpisode`（nodes/brief-compiler-node.ts）+ chapter-brief
// `episodeHasScenes`（chapter-brief.ts readiness 用）+ 本节 `selectScenesForEpisode` 三处同形逻辑，统一抽到
// `isSceneInEpisode` 单一 source（保守：brief-compiler-node 19 case + chapter-brief 35 case 不破——逻辑等价）。
//
// expected_downstream_consumers:
// - Story 4.1：draft-writer `{{storyPlan}}` 注入选精选（替代全量 dump）。
// - Story 4.5：retrieval 复用 `selectScenesForEpisode` 作 scene 召回消费点（承接 1.6 deferred）。

/**
 * 判断 scene 是否属于某 episode（Story 1.8 M:N 交汇）——单源真值，brief-compiler / chapter-brief readiness
 * / selectScenesForEpisode 三处共用（DRY）。
 *
 * 匹配规则（与原 brief-compiler `sceneMatchesEpisode` / chapter-brief `episodeHasScenes` 同形）：
 * - `SceneNode.episodeId === episodeId`（单章场直挂，1.1 行为）
 * - 或 `presentationSpans` 任一 `span.episodeId === episodeId`（跨章场 M:N，1.8）
 *
 * 范式判据（ADR-3）：纯结构 ref 比较，非语义。不进 closure_*（1.6 决议）。
 */
export interface EpisodeMatchContext {
  /** 可选集纲列表，用于兼容仅有 presentationOrder.chapter 的历史/拖拽场景。 */
  episodes?: ReadonlyArray<{ id: string; index: number }>;
  /** 已知目标 episodeId 对应的 chapter index，优先于 episodes 线性查找。 */
  episodeIndex?: number;
  /** 已知 episodeId → chapter index 映射表。 */
  episodeIndexById?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
}

function resolveEpisodeIndexFromContext(
  episodeId: string,
  context?: EpisodeMatchContext,
): number | undefined {
  if (!context) return undefined;
  if (typeof context.episodeIndex === 'number' && Number.isFinite(context.episodeIndex)) {
    return context.episodeIndex;
  }
  if (context.episodeIndexById) {
    const mapped =
      context.episodeIndexById instanceof Map
        ? context.episodeIndexById.get(episodeId)
        : (context.episodeIndexById as Readonly<Record<string, number>>)[episodeId];
    if (typeof mapped === 'number' && Number.isFinite(mapped)) return mapped;
  }
  if (context.episodes) {
    const matched = context.episodes.find((ep) => ep.id === episodeId);
    if (matched && Number.isFinite(matched.index)) return matched.index;
  }
  return undefined;
}

export function isSceneInEpisode(
  node: SceneNode,
  episodeId: string,
  context?: EpisodeMatchContext,
): boolean {
  if (node.episodeId === episodeId) return true;
  if (node.presentationSpans?.some((s) => s.episodeId === episodeId)) return true;
  if (!context || node.episodeId !== undefined || (node.presentationSpans?.length ?? 0) > 0) {
    return false;
  }
  const targetIndex = resolveEpisodeIndexFromContext(episodeId, context);
  if (targetIndex === undefined) return false;
  const chapter = node.presentationOrder?.chapter;
  return typeof chapter === 'number' && Number.isFinite(chapter) && chapter === targetIndex;
}

/**
 * Scene 的结构面摘要（design §3.1）——供 draft-writer compiled context（4.1）/ retrieval（4.5）复用。
 *
 * 字段 = `SceneNode` 结构面子集（`Pick`）：id / role / lineTags（所在 curves）/ storyTime(+Label) /
 * presentationOrder（topology 锚点）/ presentationSpans（M:N 发布交汇）/ episodeId / outcomeType（场结果）
 * / pacingRole（张弛角色）/ actRef。**不含 `origin_ref`**（IF branch 拷贝指针 = 分叉机制，非写作结构面）；
 * **不含正文**（SceneNode 无 prose 字段——D3 轻量壳）；**不含全量 dump**（edges/lines/art_overrides/version
 * 等写作无关字段）。结构坐标面，非 embed 语义条目（范式判据：纯代码结构查询，不进 closure_*，1.6 决议）。
 *
 * 计划门（root 2026-10-23 无资格数据泄漏修复）：`timePlanRef` / `authorTimePlan` 是作者计划载体字段，
 * **默认不在摘要输出中**——当前每个模型可见消费者都把本摘要 JSON 直注 prompt（chapter-nodes storyPlan /
 * brief-compiler story_plan / research-verifier / world-extractor / promise-emergence），无条件携带即
 * 无 host 作者计划闸门地改变模型上下文。两字段仅在 trusted-library 显式 opt-in
 * （`SceneDigestOptions.includeAuthorTimePlan`，默认 false）时出现；该参数不是模型工具开关、不授予任何
 * 资格——调用方必须已持 host 作者计划资格（如 `scene_graph_read {authorPlans}` 闸门）才可传 true。
 * 落盘载体（graph.narrativeTime / node.timePlanRef）与纯读工具 `resolveSceneTimePlan` 不受影响；
 * 真正的源资格计划→写作注入集成仍属 Task5/7 后续工作（本修复不假装其完成）。
 */
export type SceneStructureDigest = Pick<
  SceneNode,
  | 'id'
  | 'role'
  | 'lineTags'
  | 'storyTime'
  | 'storyTimeLabel'
  | 'timePlanRef'
  | 'presentationOrder'
  | 'presentationSpans'
  | 'episodeId'
  | 'outcomeType'
  | 'pacingRole'
  | 'actRef'
> & { authorTimePlan?: ResolvedSceneTimePlan };

/**
 * 摘要选择器选项（root 2026-10-23 计划门）。`includeAuthorTimePlan` 是 **trusted-library** 显式
 * opt-in，默认 false：不是模型可见工具参数、不构成资格授予——仅 host 侧已通过作者计划闸门
 * （如 `scene_graph_read {authorPlans}`）的代码可传 true。现状无任何模型可见消费者 opt-in。
 */
export interface SceneDigestOptions {
  includeAuthorTimePlan?: boolean;
  /**
   * 可选集序号对照上下文（P0-1）：供无法直接携带 `episodeId` 的历史/拖拽纯章序号场景
   * (`!node.episodeId && !node.presentationSpans?.length`) 回落匹配 `presentationOrder.chapter === episode.index`。
   */
  episodeContext?: EpisodeMatchContext;
}

/**
 * 摘要投影单源（三个 selector 共用，防三处漂移）。默认 structure-only：不投 `timePlanRef` /
 * `authorTimePlan`（计划门，见 SceneStructureDigest 文档）。opt-in 时投两者：`authorTimePlan` 由
 * `resolveSceneTimePlan` 解析（内部 structuredClone，深隔离）；`timePlanRef` 为一层展开拷贝——
 * 隔离完整性依赖 ref 类型保持 schema-flat `{planId}`（scene-plan.ts sceneTimePlanRefSchema），
 * 若该类型未来新增嵌套可变字段须改为深拷贝（CR-51 测试同时变更两个投影字段锁住隔离性）。
 * 纯投影：不改动 graph。
 */
export function projectSceneDigest(
  graph: SceneGraph,
  n: SceneNode,
  includePlans: boolean,
): SceneStructureDigest {
  const digest: SceneStructureDigest = {
    id: n.id,
    role: n.role,
    lineTags: n.lineTags,
    storyTime: n.storyTime,
    storyTimeLabel: n.storyTimeLabel,
    presentationOrder: n.presentationOrder,
    presentationSpans: n.presentationSpans,
    episodeId: n.episodeId,
    outcomeType: n.outcomeType,
    pacingRole: n.pacingRole,
    actRef: n.actRef,
  };
  if (!includePlans || !n.timePlanRef) return digest;
  const authorTimePlan = resolveSceneTimePlan(graph, n.timePlanRef);
  return {
    ...digest,
    timePlanRef: { ...n.timePlanRef },
    ...(authorTimePlan ? { authorTimePlan } : {}),
  };
}

export type WriterSceneSpanRole = 'start' | 'continue' | 'close';

export interface WriterScenePlanDigest extends SceneStructureDigest {
  title?: string;
  summary?: string;
  spanRole?: WriterSceneSpanRole;
  assetRefs?: string[];
  location_refs?: string[];
  spatialTransition?: SpatialTransition;
  craftBlueprint?: SceneCraftBlueprint;
  authoredBy?: SceneAuthoredBy;
}

export interface WriterScenePlanOptions {
  includeAuthorTimePlan?: boolean;
  episodeContext?: { episodes: ReadonlyArray<{ id: string; index: number }> };
  episodeId?: string;
  episodeIds?: readonly string[];
  sceneSpanBindings?: ReadonlyArray<{
    sceneId: string;
    spanPos?: number;
    spanRole?: WriterSceneSpanRole;
  }>;
}

function resolveWriterSceneSpanRole(
  n: SceneNode,
  options?: WriterScenePlanOptions,
): WriterSceneSpanRole | undefined {
  const explicitBinding = options?.sceneSpanBindings?.find((b) => b.sceneId === n.id);
  if (explicitBinding?.spanRole) return explicitBinding.spanRole;

  const spans = n.presentationSpans;
  if (!spans || spans.length <= 1) return undefined;

  const targetIds = new Set<string>([
    ...(options?.episodeId ? [options.episodeId] : []),
    ...(options?.episodeIds ?? []),
  ]);
  if (targetIds.size === 0) return undefined;

  const epIndexById = new Map<string, number>();
  for (const ep of options?.episodeContext?.episodes ?? []) {
    epIndexById.set(ep.id, ep.index);
  }
  const orderedSpans = spans
    .map((span, originalIndex) => ({
      episodeId: span.episodeId,
      order: epIndexById.get(span.episodeId) ?? originalIndex,
      pos: span.pos,
    }))
    .sort((a, b) => (a.order !== b.order ? a.order - b.order : a.pos - b.pos));

  const hitIndices: number[] = [];
  for (let i = 0; i < orderedSpans.length; i += 1) {
    if (targetIds.has(orderedSpans[i]!.episodeId)) hitIndices.push(i);
  }
  if (hitIndices.length === 0) return undefined;
  const firstHit = hitIndices[0]!;
  const lastHit = hitIndices[hitIndices.length - 1]!;
  if (firstHit === 0 && lastHit === orderedSpans.length - 1) return undefined;
  if (firstHit === 0) return 'start';
  if (lastHit === orderedSpans.length - 1) return 'close';
  return 'continue';
}

/**
 * 面向 Write/Brief 消费的场景摘要投影：保留 `projectSceneDigest` 全部结构字段，
 * 并附带写手真正需要的人类读名/概要及跨章段承载角色（`title`、`summary`、`lineTags`、
 * `presentationSpans`、`spanRole`）。
 */
export function projectWriterScenePlanDigest(
  graph: SceneGraph,
  n: SceneNode,
  options?: WriterScenePlanOptions,
): WriterScenePlanDigest {
  const base = projectSceneDigest(graph, n, options?.includeAuthorTimePlan === true);
  const spanRole = resolveWriterSceneSpanRole(n, options);
  const authoredBy = n.craftBlueprint?.authoredBy;
  return {
    ...base,
    ...(n.title !== undefined ? { title: n.title } : {}),
    ...(n.summary !== undefined ? { summary: n.summary } : {}),
    ...(spanRole !== undefined ? { spanRole } : {}),
    ...(n.assetRefs !== undefined ? { assetRefs: [...n.assetRefs] } : {}),
    ...(n.location_refs !== undefined ? { location_refs: [...n.location_refs] } : {}),
    ...(n.spatialTransition !== undefined ? { spatialTransition: n.spatialTransition } : {}),
    ...(n.craftBlueprint !== undefined ? { craftBlueprint: n.craftBlueprint } : {}),
    ...(authoredBy !== undefined ? { authoredBy } : {}),
  };
}

/**
 * M:N 写手场景计划精选：支持一章对应多个细纲（`episodeIds: 1..M`）与显式 `sceneSpanBindings`，
 * 去重并保留 `graph.nodes` 序输出 `WriterScenePlanDigest[]`。
 */
export function selectWriterScenePlanForChapter(
  graph: SceneGraph | undefined,
  options: WriterScenePlanOptions,
): WriterScenePlanDigest[] {
  if (!graph) return [];
  const episodeIds = Array.from(
    new Set([...(options.episodeId ? [options.episodeId] : []), ...(options.episodeIds ?? [])]),
  ).filter((id) => id.length > 0);
  const boundSceneIds = new Set(
    (options.sceneSpanBindings ?? []).map((b) => b.sceneId).filter((id) => id.length > 0),
  );
  if (episodeIds.length === 0 && boundSceneIds.size === 0) return [];

  const episodeContext = options.episodeContext;
  return graph.nodes
    .filter(
      (n) =>
        boundSceneIds.has(n.id) ||
        episodeIds.some((epId) => isSceneInEpisode(n, epId, episodeContext)),
    )
    .map((n) => projectWriterScenePlanDigest(graph, n, options));
}

/**
 * 选取本章（episodeId）相关的 scene 结构摘要（design §3.1 scene 精选）。
 *
 * filter `graph.nodes` 命中本章（`isSceneInEpisode`，M:N-aware）→ 投影成 `SceneStructureDigest`（结构面，
 * 无正文/无全量 dump）。供 draft-writer `{{storyPlan}}` 注入（替代 4.0 全量 dump）+ 4.5 retrieval 复用
 * （承接 1.6 deferred：scene 召回消费点 = Writer compiled context）。
 *
 * 计划门（root 2026-10-23）：默认 structure-only，不投计划载体字段（见 SceneStructureDigest 文档）；
 * trusted-library opt-in 见 `SceneDigestOptions`。
 *
 * 范式判据（ADR-3）：纯代码 filter + 字段投影，非语义判断。scene_graph 走结构查询，不进 closure_*。
 *
 * @param graph     SceneGraph（结构查询源；缺 → []）
 * @param episodeId 本章目标 episode id（缺 → []，无匹配——graceful）
 * @param options   trusted-library opt-in（默认 false；非模型工具开关、非资格授予）
 * @returns         命中场结构摘要数组（按 `graph.nodes` 原序）；无匹配 → []。
 */
export function selectScenesForEpisode(
  graph: SceneGraph | undefined,
  episodeId: string | undefined,
  options?: SceneDigestOptions,
): SceneStructureDigest[] {
  if (!graph || !episodeId) return [];
  const includePlans = options?.includeAuthorTimePlan === true;
  const episodeContext = options?.episodeContext;
  return graph.nodes
    .filter((n) => isSceneInEpisode(n, episodeId, episodeContext))
    .map((n) => projectSceneDigest(graph, n, includePlans));
}

// ── Story 3.4 涟漪诊断 reverse-ref 原语（C-A7/D2，纯代码，ADR-3）──
//
// 改一条设定/线索后「缩小到哪些场/线受影响」的候选集汇编。供 ripple-diagnosis L1 候选缩小层
// （design §2.2）消费：纯代码结构过滤（id 相等比较）→ 产候选集；「实际受不受影响」归 L2 LLM。
// mirror selectScenesForEpisode 的 filter + Pick 投影范式。scene_graph 走纯代码结构查询，不进 closure_*。
//
// 三条 reverse-ref 经不同的结构字段（D6 design §4）：
// - scenesByAssetRef：scene.assetRefs（Story 3.4 D6 新增）——「这场涉及哪些设定卡」的反查。
// - scenesByLine：scene.lineTags（既有，refs Line.id）——「这线上有哪些场」。
// - linesByAssetRef：Line.thread_ref（既有，asset_ref anchor）——「哪些线锚定这张设定卡」。
//
// 各 ~5 行 filter + 投影。消费者用 `?? []` 归一 optional 数组（assetRefs/lineTags 缺省）。
// expected_downstream_consumers: Story 3.4 ripple-diagnosis L1 候选缩小 + Story 3.7 InsightCard。

/** Line 结构面摘要（涟漪诊断 reverse-ref 用）。结构子集投影，非语义。 */
export type SceneLineDigest = Pick<
  SceneLine,
  'id' | 'name' | 'topology_role' | 'thread_ref' | 'convergence_target' | 'mice_type'
>;

/**
 * 反查涉及某个 asset_card 的所有场（经 `scene.assetRefs`，Story 3.4 D6）。
 *
 * 改一张设定卡 → 这些场的结构/世界状态可能受影响（候选集）。范式判据（ADR-3）：纯结构 ref 过滤
 * （assetRefs 含 assetId 否），非语义。assetRefs 填充归 LLM（story-planner/scene_graph_update）；
 * 缺失场（旧项目未填 assetRefs）→ 不在候选集（涟漪诊断 graceful 标 degraded，design §2.3）。
 * 计划门（root 2026-10-23）：默认 structure-only，不投计划载体字段（见 SceneStructureDigest 文档）。
 *
 * @param graph   SceneGraph（结构查询源；缺 → []）
 * @param assetId asset_card id（与 WorldSubject.sourceCardId 同 id 空间）
 * @param options trusted-library opt-in（默认 false；非模型工具开关、非资格授予）
 * @returns       命中场结构摘要数组（按 graph.nodes 原序）；无匹配 → []。
 */
export function scenesByAssetRef(
  graph: SceneGraph | undefined,
  assetId: string | undefined,
  options?: SceneDigestOptions,
): SceneStructureDigest[] {
  if (!graph || !assetId) return [];
  const includePlans = options?.includeAuthorTimePlan === true;
  return graph.nodes
    .filter((n) => (n.assetRefs ?? []).includes(assetId))
    .map((n) => projectSceneDigest(graph, n, includePlans));
}

/**
 * 反查某条线（Line）上的所有场（经 `scene.lineTags`，既有 ref）。
 *
 * 改一条线（收束契约 / 线叙事单元）→ 这些场可能受影响。纯结构 ref 过滤，非语义。
 * 计划门（root 2026-10-23）：默认 structure-only，不投计划载体字段（见 SceneStructureDigest 文档）。
 *
 * @param graph  SceneGraph（缺 → []）
 * @param lineId Line.id（缺 → []）
 * @param options trusted-library opt-in（默认 false；非模型工具开关、非资格授予）
 * @returns      命中场结构摘要数组（按 graph.nodes 原序）；无匹配 → []。
 */
export function scenesByLine(
  graph: SceneGraph | undefined,
  lineId: string | undefined,
  options?: SceneDigestOptions,
): SceneStructureDigest[] {
  if (!graph || !lineId) return [];
  const includePlans = options?.includeAuthorTimePlan === true;
  return graph.nodes
    .filter((n) => n.lineTags.includes(lineId))
    .map((n) => projectSceneDigest(graph, n, includePlans));
}

/**
 * 反查锚定某个 asset_card 的所有线（经 `Line.thread_ref`，既有 asset_ref anchor）。
 *
 * 改一张设定卡 → 锚定它的线（thread_ref 指向该 assetId）可能受影响。纯结构 ref 比较，非语义。
 * thread_ref 缺省的线（floating line，1.2 warning）→ 不被任何 assetId 命中。
 *
 * @param graph   SceneGraph（缺 → []）
 * @param assetId asset_card id（thread_ref 值空间）
 * @returns       命中线结构摘要数组（按 graph.lines 原序）；无匹配 → []。
 */
export function linesByAssetRef(
  graph: SceneGraph | undefined,
  assetId: string | undefined,
): SceneLineDigest[] {
  if (!graph || !assetId) return [];
  return graph.lines
    .filter((l) => l.thread_ref === assetId)
    .map((l) => ({
      id: l.id,
      name: l.name,
      topology_role: l.topology_role,
      thread_ref: l.thread_ref,
      convergence_target: l.convergence_target,
      mice_type: l.mice_type,
    }));
}

// ── Wave 8 V3：五族 22 子型正交剧情线分析（与 MICE / topology_role 100% 正交共存，ADR-3 纯代码）──

const VALID_PLOT_LINE_FAMILIES: ReadonlySet<PlotLineFamily> = new Set<PlotLineFamily>([
  'continuous',
  'prerequisite',
  'delayed',
  'foreshadowing',
  'pacing_side',
]);

function mapLineFunctionPrefixToFamily(raw: string): PlotLineFamily | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (trimmed.startsWith('持续线') || lower.startsWith('continuous')) return 'continuous';
  if (trimmed.startsWith('前提线') || lower.startsWith('prerequisite')) return 'prerequisite';
  if (trimmed.startsWith('延时线') || lower.startsWith('delayed')) return 'delayed';
  if (trimmed.startsWith('伏笔线') || lower.startsWith('foreshadowing')) return 'foreshadowing';
  if (
    trimmed.startsWith('支线') ||
    trimmed.startsWith('节奏支线') ||
    lower.startsWith('pacing_side') ||
    lower.startsWith('pacing-side')
  ) {
    return 'pacing_side';
  }
  return undefined;
}

const CANONICAL_LINE_FUNCTION_TO_FAMILY: ReadonlyMap<string, PlotLineFamily> = new Map(
  PLOT_LINE_FUNCTION_VOCAB.flatMap((entry) => {
    const family = mapLineFunctionPrefixToFamily(entry.value);
    return family ? [[entry.value, family] as const] : [];
  }),
);

export type PlotLineFamilyInferenceInput =
  Pick<Partial<SceneLine>, 'line_family' | 'line_function'> | null | undefined;

/**
 * 纯代码确定性推导剧情线的网文五族归属（Wave 8 V3）：
 * 1. 若显式声明合法 `line_family`，优先直接采用；
 * 2. 否则从 `line_function`（覆盖 `PLOT_LINE_FUNCTION_VOCAB` 全部 22 子型及标准前缀自定义值）确定性映射；
 * 3. 与 `mice_type` / `topology_role` 100% 正交共存，绝不从西方 MICE 或拓扑角色猜测五族；未分类返回 `undefined`。
 */
export function inferPlotLineFamily(
  line: PlotLineFamilyInferenceInput,
): PlotLineFamily | undefined {
  if (!line || typeof line !== 'object') return undefined;
  if (line.line_family && VALID_PLOT_LINE_FAMILIES.has(line.line_family)) {
    return line.line_family;
  }
  if (typeof line.line_function !== 'string') return undefined;
  const trimmed = line.line_function.trim();
  if (!trimmed) return undefined;
  const canonical = CANONICAL_LINE_FUNCTION_TO_FAMILY.get(trimmed);
  if (canonical) return canonical;
  return mapLineFunctionPrefixToFamily(trimmed);
}

export type FiveFamilyLineBucket = PlotLineFamily | 'unclassified';

export type FiveFamilyPlotLineIssueCode =
  | 'prerequisite_dangling_target'
  | 'prerequisite_cycle'
  | 'orphan_prerequisite_line'
  | 'prerequisite_delivered_too_late'
  | 'line_cadence_silent';

export interface FiveFamilyPlotLineIssue extends SceneGraphIssue {
  code: FiveFamilyPlotLineIssueCode;
  lineId?: string;
  targetId?: string;
  chaptersSinceLastTouch?: number;
  cadenceLimit?: number;
}

export type PrerequisiteSupplyStatus =
  'not_applicable' | 'supplied' | 'pending' | 'dangling' | 'cycle' | 'orphan' | 'too_late';

export interface FiveFamilyLineReport {
  lineId: string;
  name: string;
  family: FiveFamilyLineBucket;
  lineFunction?: string;
  weavingMode?: LineWeavingMode;
  miceType?: string;
  topologyRole: LineTopologyRole;
  sceneCount: number;
  firstChapter?: number;
  lastChapter?: number;
  chaptersSinceLastTouch?: number;
  cadenceLimit?: number;
  cadenceExceeded: boolean;
  freeformExempted: boolean;
  suppliesPrerequisiteFor: string[];
  payoffPrerequisiteForUnits: string[];
  prerequisiteSupplyStatus: PrerequisiteSupplyStatus;
}

export interface FiveFamilyDistributionStats {
  totalLines: number;
  totalScenes: number;
  lineCountByFamily: Record<FiveFamilyLineBucket, number>;
  sceneCountByFamily: Record<FiveFamilyLineBucket, number>;
  sceneRatioByFamily: Record<FiveFamilyLineBucket, number>;
  consecutivePacingSideOnlyChapters: number;
  pacingSideOvertakeCandidate: boolean;
}

export interface FiveFamilyEpisodeLike {
  id: string;
  index: number;
  unit_ref?: string;
  story_unit_id?: string;
  unit_phase?: EpisodeOutline['unit_phase'] | string;
  phase_ref?: string;
  freeform_override?: boolean;
  intentional_variance_reason?: string;
}

export interface FiveFamilyPlotLineAnalysisInput {
  graph: SceneGraph;
  /** 可选集纲列表：用于解析场景真实章序号、目标单元章跨度与 freeform_override 豁免。 */
  episodes?: ReadonlyArray<FiveFamilyEpisodeLike>;
  /** 可选大纲：用于校验 StoryUnit / Phase 目标引用及单元/分卷级 freeform_override。 */
  outline?: OutlineV2 | OutlineStoryUnitContainer | null;
  /** 当前最新章序号（用于检测 continuous/delayed 线沉默章数；缺省时自动取图与集纲中的最大章序号）。 */
  currentEpisodeIndex?: number;
  /** 全书结构松紧度：`literary_freeform` 下静音沉默提醒与节奏支线超窗候选。 */
  structureStrictness?: StructureStrictness;
  /** 线未显式声明 `cadence_chapters` 时的默认沉默上限（continuous 默认 6 章，delayed 默认 10 章）。 */
  defaultCadenceChapters?: Partial<Record<'continuous' | 'delayed', number>>;
  /** 节奏支线连续占满全部场景的滑窗阈值（默认 3 章，纯计数候选，绝非硬门禁）。 */
  pacingSideOvertakeWindowChapters?: number;
}

export interface FiveFamilyPlotLineAnalysis {
  issues: FiveFamilyPlotLineIssue[];
  lines: FiveFamilyLineReport[];
  stats: FiveFamilyDistributionStats;
  currentEpisodeIndex?: number;
}

const DEFAULT_CONTINUOUS_CADENCE = 6;
const DEFAULT_DELAYED_CADENCE = 10;
const DEFAULT_PACING_SIDE_OVERTAKE_WINDOW = 3;

function normalizeStringTargetList(raw: string | readonly string[] | undefined): string[] {
  if (!raw) return [];
  const items = typeof raw === 'string' ? [raw] : raw;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

interface NodeTiming {
  minChapter?: number;
  maxChapter?: number;
  storyTime: number;
}

function resolveNodeTiming(
  node: SceneNode,
  episodeIndexById: ReadonlyMap<string, number>,
): NodeTiming {
  const chapters: number[] = [];
  if (node.episodeId) {
    const mapped = episodeIndexById.get(node.episodeId);
    if (mapped !== undefined) chapters.push(mapped);
  }
  if (node.presentationSpans && node.presentationSpans.length > 0) {
    for (const span of node.presentationSpans) {
      const mapped = episodeIndexById.get(span.episodeId);
      if (mapped !== undefined) chapters.push(mapped);
    }
  }
  if (chapters.length === 0 && node.presentationOrder && node.presentationOrder.chapter > 0) {
    chapters.push(node.presentationOrder.chapter);
  }
  if (chapters.length === 0) {
    return { storyTime: node.storyTime };
  }
  return {
    minChapter: Math.min(...chapters),
    maxChapter: Math.max(...chapters),
    storyTime: node.storyTime,
  };
}

function createEmptyFamilyBuckets(): Record<FiveFamilyLineBucket, number> {
  return {
    continuous: 0,
    prerequisite: 0,
    delayed: 0,
    foreshadowing: 0,
    pacing_side: 0,
    unclassified: 0,
  };
}

/**
 * 纯代码五族 22 子型正交图分析（Wave 8 V3，严格遵守 ADR-3：零 LLM、零关键词伪信心分）：
 * 1. 前提线供能有向图 4 项确定性检验：
 *    - `prerequisite_dangling_target`（悬空目标）
 *    - `prerequisite_cycle`（前提死锁环）
 *    - `orphan_prerequisite_line`（孤立无消费前提线）
 *    - `prerequisite_delivered_too_late`（时序倒置：前提交付晚于目标线/目标单元/目标节点）
 * 2. `continuous` / `delayed` 线沉默步频检验（`line_cadence_silent`，完整遵守 `freeform_override` 与 `literary_freeform` 豁免）；
 * 3. 输出五族线/场分布统计与 `pacingSideOvertakeCandidate` 供 `completeness-candidates` 与 `StructurePage` 消费。
 */
export function analyzeFiveFamilyPlotLines(
  input: FiveFamilyPlotLineAnalysisInput,
): FiveFamilyPlotLineAnalysis {
  const { graph, episodes = [], outline, structureStrictness } = input;
  const lineById = new Map<string, SceneLine>(graph.lines.map((l) => [l.id, l]));
  const nodeById = new Map<string, SceneNode>(graph.nodes.map((n) => [n.id, n]));

  // 解析 outline 中的 StoryUnit 与 Phase（含 freeform_override 标记）
  const hasOutline = outline !== undefined && outline !== null;
  const resolvedUnits = hasOutline ? collectAllStoryUnits(outline) : [];
  const unitIds = new Set<string>(resolvedUnits.map((u) => u.id));
  const freeformUnitIds = new Set<string>(
    resolvedUnits.filter((u) => u.freeform_override === true).map((u) => u.id),
  );
  const phaseIds = new Set<string>();
  const freeformPhaseIds = new Set<string>();
  if (hasOutline && Array.isArray(outline.phases)) {
    for (const rawPhase of outline.phases) {
      if (!rawPhase || typeof rawPhase !== 'object') continue;
      const phaseRecord = rawPhase as Record<string, unknown>;
      if (typeof phaseRecord.id === 'string' && phaseRecord.id.trim().length > 0) {
        const pid = phaseRecord.id.trim();
        phaseIds.add(pid);
        if (phaseRecord.freeform_override === true) freeformPhaseIds.add(pid);
      }
    }
  }

  // 解析集纲索引与单元截止章（climax 优先，否则单元末章）
  const episodeIndexById = new Map<string, number>();
  const episodeByIndex = new Map<number, FiveFamilyEpisodeLike[]>();
  const unitAllEpisodeIndices = new Map<string, number[]>();
  const unitClimaxEpisodeIndices = new Map<string, number[]>();

  for (const ep of episodes) {
    if (!Number.isFinite(ep.index)) continue;
    episodeIndexById.set(ep.id, ep.index);
    const atIndex = episodeByIndex.get(ep.index) ?? [];
    atIndex.push(ep);
    episodeByIndex.set(ep.index, atIndex);

    const unitId = resolveEpisodeUnitRef(ep);
    if (unitId) {
      const list = unitAllEpisodeIndices.get(unitId) ?? [];
      list.push(ep.index);
      unitAllEpisodeIndices.set(unitId, list);
      if (normalizeUnitPhase(ep.unit_phase) === 'climax') {
        const climaxList = unitClimaxEpisodeIndices.get(unitId) ?? [];
        climaxList.push(ep.index);
        unitClimaxEpisodeIndices.set(unitId, climaxList);
      }
    }
  }

  const isEpisodeFreeform = (ep: FiveFamilyEpisodeLike): boolean => {
    if (ep.freeform_override === true) return true;
    const unitId = resolveEpisodeUnitRef(ep);
    if (unitId && freeformUnitIds.has(unitId)) return true;
    if (ep.phase_ref && freeformPhaseIds.has(ep.phase_ref)) return true;
    return false;
  };

  // 预计算每个节点的时序坐标与每条线的场景列表
  const nodeTimingById = new Map<string, NodeTiming>();
  const nodesByLineId = new Map<string, SceneNode[]>();
  for (const line of graph.lines) nodesByLineId.set(line.id, []);

  let maxObservedChapter: number | undefined;
  for (const ep of episodes) {
    if (Number.isFinite(ep.index)) {
      maxObservedChapter =
        maxObservedChapter === undefined ? ep.index : Math.max(maxObservedChapter, ep.index);
    }
  }
  for (const node of graph.nodes) {
    const timing = resolveNodeTiming(node, episodeIndexById);
    nodeTimingById.set(node.id, timing);
    if (timing.maxChapter !== undefined) {
      maxObservedChapter =
        maxObservedChapter === undefined
          ? timing.maxChapter
          : Math.max(maxObservedChapter, timing.maxChapter);
    }
    for (const tag of node.lineTags) {
      const list = nodesByLineId.get(tag);
      if (list) list.push(node);
    }
  }

  const effectiveCurrentEpisodeIndex =
    typeof input.currentEpisodeIndex === 'number' && Number.isFinite(input.currentEpisodeIndex)
      ? input.currentEpisodeIndex
      : maxObservedChapter;

  // 推导每条线的五族归属与供能边
  const familyByLineId = new Map<string, FiveFamilyLineBucket>();
  const suppliesByLineId = new Map<string, string[]>();
  const unitTargetsByLineId = new Map<string, string[]>();
  const lineStatusById = new Map<string, PrerequisiteSupplyStatus>();

  for (const line of graph.lines) {
    const family = inferPlotLineFamily(line) ?? 'unclassified';
    familyByLineId.set(line.id, family);
    suppliesByLineId.set(line.id, normalizeStringTargetList(line.supplies_prerequisite_for));
    unitTargetsByLineId.set(line.id, normalizeStringTargetList(line.payoff_prerequisite_for_units));
    lineStatusById.set(line.id, family === 'prerequisite' ? 'pending' : 'not_applicable');
  }

  const issues: FiveFamilyPlotLineIssue[] = [];

  // ── 检验 1：prerequisite_cycle（前提线供能有向环，三色迭代 DFS）──
  const prereqAdj = new Map<string, string[]>();
  for (const line of graph.lines) prereqAdj.set(line.id, []);
  for (const line of graph.lines) {
    const targets = suppliesByLineId.get(line.id) ?? [];
    for (const targetId of targets) {
      if (lineById.has(targetId)) {
        prereqAdj.get(line.id)!.push(targetId);
      }
    }
  }
  const cycleLineIds = new Set<string>();
  for (const cycle of detectCyclesInAdjacency(prereqAdj)) {
    for (const id of cycle) {
      cycleLineIds.add(id);
      lineStatusById.set(id, 'cycle');
    }
    const labels = cycle.map((id) => lineById.get(id)?.name ?? id).join(' → ');
    issues.push({
      code: 'prerequisite_cycle',
      severity: 'error',
      lineId: cycle[0],
      message: `前提线供能形成死锁环（${labels}），互为前置条件会导致剧情无法推进而卡文。`,
      targets: cycle.map((id) => ({ kind: 'line' as const, id })),
      suggestion: '打破循环供能链，让其中一条前提线先落地交付筹码，或拆出独立起始前提。',
    });
  }

  // ── 检验 2：prerequisite_dangling_target（悬空供能目标）──
  const danglingLineIds = new Set<string>();
  for (const line of graph.lines) {
    const supplies = suppliesByLineId.get(line.id) ?? [];
    for (const targetId of supplies) {
      const exists =
        lineById.has(targetId) ||
        nodeById.has(targetId) ||
        unitIds.has(targetId) ||
        phaseIds.has(targetId) ||
        unitAllEpisodeIndices.has(targetId);
      if (!exists) {
        danglingLineIds.add(line.id);
        if (!cycleLineIds.has(line.id)) lineStatusById.set(line.id, 'dangling');
        issues.push({
          code: 'prerequisite_dangling_target',
          severity: 'warning',
          lineId: line.id,
          targetId,
          message: `线「${line.name}」声明向前提供能「${targetId}」，但该目标在当前剧情线、场景或故事单元中不存在。`,
          targets: [{ kind: 'line', id: line.id }],
          suggestion: '修正 supplies_prerequisite_for 指向现存剧情线/单元 ID，或先补建目标线。',
        });
      }
    }

    if (hasOutline) {
      const unitTargets = unitTargetsByLineId.get(line.id) ?? [];
      for (const unitId of unitTargets) {
        if (!unitIds.has(unitId)) {
          danglingLineIds.add(line.id);
          if (!cycleLineIds.has(line.id)) lineStatusById.set(line.id, 'dangling');
          issues.push({
            code: 'prerequisite_dangling_target',
            severity: 'warning',
            lineId: line.id,
            targetId: unitId,
            message: `线「${line.name}」声明服务中观故事单元「${unitId}」，但大纲中未找到该单元。`,
            targets: [{ kind: 'line', id: line.id }],
            suggestion: '检查 payoff_prerequisite_for_units 拼写，或在大纲中补建对应 StoryUnit。',
          });
        }
      }
    }
  }

  // ── 检验 3：orphan_prerequisite_line（孤立无消费前提线）──
  for (const line of graph.lines) {
    if (familyByLineId.get(line.id) !== 'prerequisite') continue;
    const supplies = suppliesByLineId.get(line.id) ?? [];
    const unitTargets = unitTargetsByLineId.get(line.id) ?? [];
    if (supplies.length === 0 && unitTargets.length === 0 && !line.convergence_target) {
      lineStatusById.set(line.id, 'orphan');
      if (line.freeform_override !== true) {
        issues.push({
          code: 'orphan_prerequisite_line',
          severity: 'warning',
          lineId: line.id,
          message: `前提线「${line.name}」未绑定任何供能目标（主线、故事单元或收束锚点），可能写完副本却不知反哺谁。`,
          targets: [{ kind: 'line', id: line.id }],
          suggestion:
            '为其补充 supplies_prerequisite_for、payoff_prerequisite_for_units 或 convergence_target，或改归节奏支线。',
        });
      }
    }
  }

  // ── 检验 4：prerequisite_delivered_too_late（时序倒置：前提交付晚于目标线/目标单元/目标节点）──
  const forwardEdges = graph.edges.filter((e) => FORWARD_EDGE_TYPES.has(e.type));
  const getDeliveryTiming = (
    lineNodes: readonly SceneNode[],
    excludeNodeId?: string,
  ): { maxChapter?: number; maxStoryTime: number } | undefined => {
    if (lineNodes.length === 0) return undefined;
    const filtered =
      excludeNodeId && lineNodes.length > 1
        ? lineNodes.filter((n) => n.id !== excludeNodeId)
        : lineNodes;
    const candidates = filtered.length > 0 ? filtered : lineNodes;
    let maxChapter: number | undefined;
    let maxStoryTime = -Infinity;
    for (const n of candidates) {
      const t = nodeTimingById.get(n.id)!;
      if (t.maxChapter !== undefined) {
        maxChapter = maxChapter === undefined ? t.maxChapter : Math.max(maxChapter, t.maxChapter);
      }
      if (t.storyTime > maxStoryTime) maxStoryTime = t.storyTime;
    }
    return { maxChapter, maxStoryTime };
  };

  const tooLateLineIds = new Set<string>();
  for (const line of graph.lines) {
    const lineNodes = nodesByLineId.get(line.id) ?? [];
    if (lineNodes.length === 0) continue;
    const lineNodeIdSet = new Set(lineNodes.map((n) => n.id));
    const supplies = suppliesByLineId.get(line.id) ?? [];
    const unitTargets = unitTargetsByLineId.get(line.id) ?? [];
    const checkedUnitTargets = new Set<string>();
    const checkedTargetKeys = new Set<string>();

    const checkUnitDeadline = (unitId: string): void => {
      if (checkedUnitTargets.has(unitId)) return;
      checkedUnitTargets.add(unitId);
      const climaxIndices = unitClimaxEpisodeIndices.get(unitId);
      const allIndices = unitAllEpisodeIndices.get(unitId);
      const deadlineIndices =
        climaxIndices && climaxIndices.length > 0 ? climaxIndices : allIndices;
      if (!deadlineIndices || deadlineIndices.length === 0) return;
      const unitDeadlineChapter = Math.max(...deadlineIndices);
      const delivery = getDeliveryTiming(lineNodes);
      if (!delivery || delivery.maxChapter === undefined) return;
      if (delivery.maxChapter > unitDeadlineChapter) {
        tooLateLineIds.add(line.id);
        if (!cycleLineIds.has(line.id) && !danglingLineIds.has(line.id)) {
          lineStatusById.set(line.id, 'too_late');
        }
        issues.push({
          code: 'prerequisite_delivered_too_late',
          severity: 'warning',
          lineId: line.id,
          targetId: unitId,
          message: `前提线「${line.name}」最晚交付在第 ${delivery.maxChapter} 章，晚于目标单元「${unitId}」的关键兑现章（第 ${unitDeadlineChapter} 章），存在时序倒置。`,
          targets: [{ kind: 'line', id: line.id }],
          suggestion: '将前提线的收获交付场次提前到目标单元高潮之前，或调整目标单元排期。',
        });
      }
    };

    for (const unitId of unitTargets) {
      checkUnitDeadline(unitId);
    }

    for (const targetId of supplies) {
      if (targetId === line.id) continue; // 自环已由 prerequisite_cycle 报
      if (checkedTargetKeys.has(targetId)) continue;
      checkedTargetKeys.add(targetId);

      // 目标是另一条 SceneLine
      const targetLine = lineById.get(targetId);
      if (targetLine) {
        const targetNodes = nodesByLineId.get(targetLine.id) ?? [];
        const targetNodeIds = new Set(targetNodes.map((n) => n.id));

        // 优先定位两线之间真实连边的最早消费节点；其次收敛锚点；最后目标线末节点
        let anchorNode: SceneNode | undefined;
        const crossEdges = forwardEdges.filter(
          (e) => lineNodeIdSet.has(e.from) && targetNodeIds.has(e.to),
        );
        if (crossEdges.length > 0) {
          const consumerNodes = crossEdges
            .map((e) => nodeById.get(e.to))
            .filter((n): n is SceneNode => n !== undefined);
          consumerNodes.sort((a, b) => {
            const ta = nodeTimingById.get(a.id)!;
            const tb = nodeTimingById.get(b.id)!;
            if (
              ta.minChapter !== undefined &&
              tb.minChapter !== undefined &&
              ta.minChapter !== tb.minChapter
            ) {
              return ta.minChapter - tb.minChapter;
            }
            return ta.storyTime - tb.storyTime;
          });
          anchorNode = consumerNodes[0];
        } else if (line.convergence_target && nodeById.has(line.convergence_target)) {
          const conv = nodeById.get(line.convergence_target)!;
          if (conv.lineTags.includes(targetLine.id)) anchorNode = conv;
        }
        if (
          !anchorNode &&
          targetLine.convergence_target &&
          nodeById.has(targetLine.convergence_target)
        ) {
          anchorNode = nodeById.get(targetLine.convergence_target);
        }
        if (!anchorNode && targetNodes.length > 0) {
          const sortedTarget = [...targetNodes].sort((a, b) => {
            const ta = nodeTimingById.get(a.id)!;
            const tb = nodeTimingById.get(b.id)!;
            if (
              ta.maxChapter !== undefined &&
              tb.maxChapter !== undefined &&
              ta.maxChapter !== tb.maxChapter
            ) {
              return tb.maxChapter - ta.maxChapter;
            }
            return tb.storyTime - ta.storyTime;
          });
          anchorNode = sortedTarget[0];
        }

        if (anchorNode) {
          const delivery = getDeliveryTiming(lineNodes, anchorNode.id);
          const targetTiming = nodeTimingById.get(anchorNode.id)!;
          if (delivery) {
            const isLateByChapter =
              delivery.maxChapter !== undefined && targetTiming.maxChapter !== undefined
                ? delivery.maxChapter > targetTiming.maxChapter
                : false;
            const isLateByStoryTime =
              delivery.maxChapter === undefined || targetTiming.maxChapter === undefined
                ? delivery.maxStoryTime > targetTiming.storyTime
                : false;
            if (isLateByChapter || isLateByStoryTime) {
              tooLateLineIds.add(line.id);
              if (!cycleLineIds.has(line.id) && !danglingLineIds.has(line.id)) {
                lineStatusById.set(line.id, 'too_late');
              }
              const detail = isLateByChapter
                ? `最晚交付在第 ${delivery.maxChapter} 章，晚于目标线「${targetLine.name}」依赖节点所在第 ${targetTiming.maxChapter} 章`
                : `最晚交付故事时序(${delivery.maxStoryTime})晚于目标线「${targetLine.name}」依赖节点(${targetTiming.storyTime})`;
              issues.push({
                code: 'prerequisite_delivered_too_late',
                severity: 'warning',
                lineId: line.id,
                targetId: targetLine.id,
                message: `前提线「${line.name}」${detail}，存在时序倒置。`,
                targets: [
                  { kind: 'line', id: line.id },
                  { kind: 'line', id: targetLine.id },
                ],
                suggestion: '将前提线的关键交付场次前移至目标线消费节点之前，或后移目标线节点。',
              });
            }
          }
        }
        continue;
      }

      // 目标是具体 SceneNode
      const targetNode = nodeById.get(targetId);
      if (targetNode) {
        const delivery = getDeliveryTiming(lineNodes, targetNode.id);
        const targetTiming = nodeTimingById.get(targetNode.id)!;
        if (delivery) {
          const isLateByChapter =
            delivery.maxChapter !== undefined && targetTiming.maxChapter !== undefined
              ? delivery.maxChapter > targetTiming.maxChapter
              : false;
          const isLateByStoryTime =
            delivery.maxChapter === undefined || targetTiming.maxChapter === undefined
              ? delivery.maxStoryTime > targetTiming.storyTime
              : false;
          if (isLateByChapter || isLateByStoryTime) {
            tooLateLineIds.add(line.id);
            if (!cycleLineIds.has(line.id) && !danglingLineIds.has(line.id)) {
              lineStatusById.set(line.id, 'too_late');
            }
            issues.push({
              code: 'prerequisite_delivered_too_late',
              severity: 'warning',
              lineId: line.id,
              targetId: targetNode.id,
              message: `前提线「${line.name}」的交付时序晚于目标场景「${targetNode.title ?? targetNode.id}」，存在时序倒置。`,
              targets: [
                { kind: 'line', id: line.id },
                { kind: 'node', id: targetNode.id },
              ],
              suggestion: '将前提线交付场景排在目标场景之前。',
            });
          }
        }
        continue;
      }

      // 目标是 StoryUnit
      if (unitIds.has(targetId) || unitAllEpisodeIndices.has(targetId)) {
        checkUnitDeadline(targetId);
      }
    }

    // 健康前提线状态归一：有有效目标、有落地场景且无环/无悬空/无倒置 → supplied
    if (
      familyByLineId.get(line.id) === 'prerequisite' &&
      lineStatusById.get(line.id) === 'pending' &&
      (supplies.length > 0 || unitTargets.length > 0 || Boolean(line.convergence_target)) &&
      !cycleLineIds.has(line.id) &&
      !danglingLineIds.has(line.id) &&
      !tooLateLineIds.has(line.id)
    ) {
      lineStatusById.set(line.id, 'supplied');
    }
  }

  // ── 检验 5：持续线 / 延时线沉默步频检测（遵守 freeform_override & literary_freeform 豁免）──
  const lineReports: FiveFamilyLineReport[] = [];
  const lineCountByFamily = createEmptyFamilyBuckets();
  const sceneCountByFamily = createEmptyFamilyBuckets();

  const continuousDefaultCadence =
    input.defaultCadenceChapters?.continuous ?? DEFAULT_CONTINUOUS_CADENCE;
  const delayedDefaultCadence = input.defaultCadenceChapters?.delayed ?? DEFAULT_DELAYED_CADENCE;

  for (const line of graph.lines) {
    const family = familyByLineId.get(line.id) ?? 'unclassified';
    lineCountByFamily[family] += 1;
    const lineNodes = nodesByLineId.get(line.id) ?? [];
    sceneCountByFamily[family] += lineNodes.length;

    const chapters = lineNodes
      .map((n) => nodeTimingById.get(n.id))
      .filter((t): t is NodeTiming => t !== undefined);
    const minChapters = chapters
      .map((t) => t.minChapter)
      .filter((v): v is number => v !== undefined);
    const maxChapters = chapters
      .map((t) => t.maxChapter)
      .filter((v): v is number => v !== undefined);
    const firstChapter = minChapters.length > 0 ? Math.min(...minChapters) : undefined;
    const lastChapter = maxChapters.length > 0 ? Math.max(...maxChapters) : undefined;

    const chaptersSinceLastTouch =
      lastChapter !== undefined && effectiveCurrentEpisodeIndex !== undefined
        ? Math.max(0, effectiveCurrentEpisodeIndex - lastChapter)
        : undefined;

    const isCadenceTracked =
      (family === 'continuous' || family === 'delayed') &&
      line.topology_role !== 'offline' &&
      line.topology_role !== 'if-branch';

    const cadenceLimit = isCadenceTracked
      ? (line.cadence_chapters ??
        (family === 'continuous' ? continuousDefaultCadence : delayedDefaultCadence))
      : line.cadence_chapters;

    const cadenceExceeded =
      isCadenceTracked &&
      chaptersSinceLastTouch !== undefined &&
      cadenceLimit !== undefined &&
      chaptersSinceLastTouch > cadenceLimit;

    let freeformExempted = line.freeform_override === true;
    if (cadenceExceeded) {
      if (structureStrictness === 'literary_freeform') {
        freeformExempted = true;
      } else if (
        !freeformExempted &&
        episodes.length > 0 &&
        lastChapter !== undefined &&
        effectiveCurrentEpisodeIndex !== undefined
      ) {
        const silentWindowEpisodes = episodes.filter(
          (ep) =>
            Number.isFinite(ep.index) &&
            ep.index > lastChapter &&
            ep.index <= effectiveCurrentEpisodeIndex,
        );
        if (silentWindowEpisodes.length > 0 && silentWindowEpisodes.every(isEpisodeFreeform)) {
          freeformExempted = true;
        }
      }

      if (!freeformExempted) {
        const familyLabel = family === 'continuous' ? '持续线' : '延时线';
        issues.push({
          code: 'line_cadence_silent',
          severity: 'warning',
          lineId: line.id,
          chaptersSinceLastTouch,
          cadenceLimit,
          message: `${familyLabel}「${line.name}」已连续 ${chaptersSinceLastTouch} 章未推进（超过步频上限 ${cadenceLimit} 章），可能导致核心拉力断档。`,
          targets: [{ kind: 'line', id: line.id }],
          suggestion: '在近期章节安排一次轻量回响/推进，或如为刻意留白可勾选刻意破格豁免。',
        });
      }
    }

    lineReports.push({
      lineId: line.id,
      name: line.name,
      family,
      ...(line.line_function !== undefined ? { lineFunction: line.line_function } : {}),
      ...(line.weaving_mode !== undefined ? { weavingMode: line.weaving_mode } : {}),
      ...(line.mice_type !== undefined ? { miceType: line.mice_type } : {}),
      topologyRole: line.topology_role,
      sceneCount: lineNodes.length,
      ...(firstChapter !== undefined ? { firstChapter } : {}),
      ...(lastChapter !== undefined ? { lastChapter } : {}),
      ...(chaptersSinceLastTouch !== undefined ? { chaptersSinceLastTouch } : {}),
      ...(cadenceLimit !== undefined ? { cadenceLimit } : {}),
      cadenceExceeded,
      freeformExempted,
      suppliesPrerequisiteFor: suppliesByLineId.get(line.id) ?? [],
      payoffPrerequisiteForUnits: unitTargetsByLineId.get(line.id) ?? [],
      prerequisiteSupplyStatus: lineStatusById.get(line.id) ?? 'not_applicable',
    });
  }

  // ── 统计分布与节奏支线连续占窗检测（ADR-3 纯计数）──
  const totalFamilySceneTouches = Object.values(sceneCountByFamily).reduce((acc, n) => acc + n, 0);
  const sceneRatioByFamily = createEmptyFamilyBuckets();
  if (totalFamilySceneTouches > 0) {
    for (const key of Object.keys(sceneCountByFamily) as FiveFamilyLineBucket[]) {
      sceneRatioByFamily[key] = Number(
        (sceneCountByFamily[key] / totalFamilySceneTouches).toFixed(4),
      );
    }
  }

  const chapterFamilies = new Map<number, Set<FiveFamilyLineBucket>>();
  for (const node of graph.nodes) {
    const timing = nodeTimingById.get(node.id);
    if (!timing || timing.maxChapter === undefined) continue;
    const chapSet = chapterFamilies.get(timing.maxChapter) ?? new Set<FiveFamilyLineBucket>();
    if (node.lineTags.length === 0) {
      chapSet.add('unclassified');
    } else {
      for (const tag of node.lineTags) {
        chapSet.add(familyByLineId.get(tag) ?? 'unclassified');
      }
    }
    chapterFamilies.set(timing.maxChapter, chapSet);
  }

  const sortedChapters = [...chapterFamilies.keys()].sort((a, b) => a - b);
  let consecutivePacingSideOnlyChapters = 0;
  for (let i = sortedChapters.length - 1; i >= 0; i -= 1) {
    const chap = sortedChapters[i]!;
    const epsAtChap = episodeByIndex.get(chap) ?? [];
    if (epsAtChap.length > 0 && epsAtChap.every(isEpisodeFreeform)) {
      break;
    }
    const families = chapterFamilies.get(chap)!;
    if (families.size === 1 && families.has('pacing_side')) {
      consecutivePacingSideOnlyChapters += 1;
    } else {
      break;
    }
  }

  const overtakeWindow =
    input.pacingSideOvertakeWindowChapters ?? DEFAULT_PACING_SIDE_OVERTAKE_WINDOW;
  const pacingSideOvertakeCandidate =
    structureStrictness !== 'literary_freeform' &&
    consecutivePacingSideOnlyChapters >= overtakeWindow;

  const finalIssues = applyArtOverrides(
    issues,
    graph.art_overrides ?? [],
  ) as FiveFamilyPlotLineIssue[];

  return {
    issues: finalIssues,
    lines: lineReports,
    stats: {
      totalLines: graph.lines.length,
      totalScenes: graph.nodes.length,
      lineCountByFamily,
      sceneCountByFamily,
      sceneRatioByFamily,
      consecutivePacingSideOnlyChapters,
      pacingSideOvertakeCandidate,
    },
    ...(effectiveCurrentEpisodeIndex !== undefined
      ? { currentEpisodeIndex: effectiveCurrentEpisodeIndex }
      : {}),
  };
}

// ── P0-08：删集 / 删场 / 删设定卡引用扫描与级联清理纯函数（Shell & UI 单源复用）──

export type DeleteImpactBucketKey =
  | 'scene_graph'
  | 'narrative_time_plans'
  | 'promise_registry'
  | 'emotion_curve'
  | 'growth_curve'
  | 'relationship_graph'
  | 'chapters'
  | 'episode_outlines'
  | 'info_release_map'
  | 'pacing_curve'
  | 'arc_registry'
  | 'asset_cards';

export interface DeleteImpactDetail {
  bucket: DeleteImpactBucketKey;
  id: string;
  label?: string;
  reason: string;
}

export interface DeleteImpactScanCounts {
  scene_graph: number;
  narrativeTimePlans: number;
  promiseArrangements: number;
  promiseBeats: number;
  emotionCurvePoints: number;
  growthCurve: number;
  relationshipGraph: number;
  chapters: number;
  episodeOutlines: number;
  infoReleaseEntries: number;
  pacingCurvePoints: number;
  arcBeats: number;
  assetCards: number;
}

export interface DeleteImpactScanSummary {
  targetKind: 'episode' | 'scene' | 'card';
  targetId: string;
  totalCount: number;
  counts: DeleteImpactScanCounts;
  details: DeleteImpactDetail[];
}

export interface DeleteImpactProjectSnapshot {
  episode_outlines?: ReadonlyArray<Record<string, unknown>>;
  scene_graph?: SceneGraph | Record<string, unknown> | null;
  promise_registry?: Record<string, unknown> | null;
  info_release_map?: Record<string, unknown> | null;
  emotion_curve?: Record<string, unknown> | null;
  pacing_curve?: Record<string, unknown> | null;
  growth_curve?: unknown;
  relationship_graph?: Record<string, unknown> | null;
  asset_cards?: ReadonlyArray<Record<string, unknown>>;
  arc_registry?: Record<string, unknown> | null;
  chapters?: ReadonlyArray<Record<string, unknown>>;
  novel?: { chapters?: ReadonlyArray<Record<string, unknown>>; [k: string]: unknown } | null;
}

export interface CascadeDeleteCleanupResult {
  impact: DeleteImpactScanSummary;
  changedFields: Partial<DeleteImpactProjectSnapshot>;
  removedIds: {
    sceneIds: string[];
    edgeIds: string[];
    planIds: string[];
    arrangementIds: string[];
    beatIds: string[];
    emotionPointRefs: string[];
    relationshipNodeIds: string[];
    relationshipEdgeIds: string[];
    growthCurveCharacterIds: string[];
  };
}

function emptyDeleteImpactCounts(): DeleteImpactScanCounts {
  return {
    scene_graph: 0,
    narrativeTimePlans: 0,
    promiseArrangements: 0,
    promiseBeats: 0,
    emotionCurvePoints: 0,
    growthCurve: 0,
    relationshipGraph: 0,
    chapters: 0,
    episodeOutlines: 0,
    infoReleaseEntries: 0,
    pacingCurvePoints: 0,
    arcBeats: 0,
    assetCards: 0,
  };
}

function asPlainObj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asObjArray(v: unknown): Record<string, unknown>[] {
  if (!Array.isArray(v)) return [];
  return v.filter((item): item is Record<string, unknown> => asPlainObj(item) !== null);
}

function readStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function readChaptersList(project: DeleteImpactProjectSnapshot): Record<string, unknown>[] {
  if (Array.isArray(project.chapters)) return asObjArray(project.chapters);
  if (project.novel && Array.isArray(project.novel.chapters))
    return asObjArray(project.novel.chapters);
  return [];
}

function readSceneGraphNodes(project: DeleteImpactProjectSnapshot): Record<string, unknown>[] {
  const sg = asPlainObj(project.scene_graph);
  return sg ? asObjArray(sg.nodes) : [];
}

function readSceneGraphEdges(project: DeleteImpactProjectSnapshot): Record<string, unknown>[] {
  const sg = asPlainObj(project.scene_graph);
  return sg ? asObjArray(sg.edges) : [];
}

function readSceneGraphLines(project: DeleteImpactProjectSnapshot): Record<string, unknown>[] {
  const sg = asPlainObj(project.scene_graph);
  return sg ? asObjArray(sg.lines) : [];
}

function readNarrativeTimePlans(project: DeleteImpactProjectSnapshot): Record<string, unknown>[] {
  const sg = asPlainObj(project.scene_graph);
  const nt = sg ? asPlainObj(sg.narrativeTime) : null;
  return nt ? asObjArray(nt.plans) : [];
}

function nodeMatchesEpisode(node: Record<string, unknown>, episodeId: string): boolean {
  if (node.episodeId === episodeId) return true;
  const spans = asObjArray(node.presentationSpans);
  return spans.some((s) => s.episodeId === episodeId);
}

function nodeWouldBeRemovedByEpisode(node: Record<string, unknown>, episodeId: string): boolean {
  const spans = asObjArray(node.presentationSpans);
  if (spans.length > 0) {
    const remaining = spans.filter((s) => s.episodeId !== episodeId);
    return remaining.length === 0;
  }
  return node.episodeId === episodeId;
}

function collectOrphanedPlanIds(
  nodes: readonly Record<string, unknown>[],
  plans: readonly Record<string, unknown>[],
  removedNodeIds: ReadonlySet<string>,
): Set<string> {
  const candidatePlanIds = new Set<string>();
  const survivingPlanIds = new Set<string>();

  for (const node of nodes) {
    const nodeId = readStr(node.id);
    const planRef = asPlainObj(node.timePlanRef);
    const planId = planRef ? readStr(planRef.planId) : undefined;
    if (!planId) continue;
    if (nodeId && removedNodeIds.has(nodeId)) {
      candidatePlanIds.add(planId);
    } else {
      survivingPlanIds.add(planId);
    }
  }

  // Only consider plans that are no longer referenced by any surviving scene
  const toRemove = new Set<string>();
  for (const pid of candidatePlanIds) {
    if (!survivingPlanIds.has(pid)) toRemove.add(pid);
  }
  if (toRemove.size === 0) return toRemove;

  // Protect any plan referenced by a surviving plan's provenance.derivedFromPlanId (fixed-point)
  let changed = true;
  while (changed) {
    changed = false;
    for (const plan of plans) {
      const pid = readStr(plan.planId);
      if (!pid || toRemove.has(pid)) continue;
      const prov = asPlainObj(plan.provenance);
      const derivedFrom = prov ? readStr(prov.derivedFromPlanId) : undefined;
      if (derivedFrom && toRemove.has(derivedFrom)) {
        toRemove.delete(derivedFrom);
        changed = true;
      }
    }
  }
  return toRemove;
}

function collectGrowthCurveItems(
  raw: unknown,
): Array<{ key: string; curve: Record<string, unknown> }> {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw
      .map((item, idx) => ({ key: String(idx), curve: asPlainObj(item) }))
      .filter(
        (entry): entry is { key: string; curve: Record<string, unknown> } => entry.curve !== null,
      );
  }
  const obj = asPlainObj(raw);
  if (!obj) return [];
  if (typeof obj.character_id === 'string') {
    return [{ key: obj.character_id, curve: obj }];
  }
  return Object.entries(obj)
    .map(([k, v]) => ({ key: k, curve: asPlainObj(v) }))
    .filter(
      (entry): entry is { key: string; curve: Record<string, unknown> } => entry.curve !== null,
    );
}

/**
 * 扫描删除指定集（episodeId）将波及的全部跨模块引用（纯函数，零副作用）。
 */
export function scanDeleteImpactForEpisode(
  project: DeleteImpactProjectSnapshot,
  episodeId: string,
): DeleteImpactScanSummary {
  const counts = emptyDeleteImpactCounts();
  const details: DeleteImpactDetail[] = [];

  const nodes = readSceneGraphNodes(project);
  const edges = readSceneGraphEdges(project);
  const lines = readSceneGraphLines(project);
  const plans = readNarrativeTimePlans(project);

  const affectedSceneIds = new Set<string>();
  const removedSceneIds = new Set<string>();
  for (const node of nodes) {
    const id = readStr(node.id);
    if (!id || !nodeMatchesEpisode(node, episodeId)) continue;
    affectedSceneIds.add(id);
    if (nodeWouldBeRemovedByEpisode(node, episodeId)) {
      removedSceneIds.add(id);
    }
    counts.scene_graph += 1;
    details.push({
      bucket: 'scene_graph',
      id,
      label: readStr(node.title) ?? id,
      reason: removedSceneIds.has(id) ? '绑定至本集的场景节点将被移除' : '跨集场景将解除本集挂载',
    });
  }

  for (const edge of edges) {
    const eid = readStr(edge.id) ?? `${String(edge.from)}->${String(edge.to)}`;
    const from = readStr(edge.from);
    const to = readStr(edge.to);
    if ((from && removedSceneIds.has(from)) || (to && removedSceneIds.has(to))) {
      counts.scene_graph += 1;
      details.push({
        bucket: 'scene_graph',
        id: eid,
        reason: '连接至被删场景的因果/关系边将被移除',
      });
    }
  }

  for (const line of lines) {
    const target = readStr(line.convergence_target);
    if (target && removedSceneIds.has(target)) {
      const lid = readStr(line.id) ?? target;
      counts.scene_graph += 1;
      details.push({
        bucket: 'scene_graph',
        id: lid,
        label: readStr(line.name) ?? lid,
        reason: '剧情线收束锚点指向本集被删场景',
      });
    }
  }

  const orphanPlans = collectOrphanedPlanIds(nodes, plans, removedSceneIds);
  for (const plan of plans) {
    const pid = readStr(plan.planId);
    if (!pid) continue;
    const prov = asPlainObj(plan.provenance);
    const sourceRefs = prov ? asObjArray(prov.sourceRefs) : [];
    const hitsEpisodeSource = sourceRefs.some((ref) => ref.sourceId === episodeId);
    if (orphanPlans.has(pid) || hitsEpisodeSource) {
      counts.narrativeTimePlans += 1;
      details.push({
        bucket: 'narrative_time_plans',
        id: pid,
        reason: orphanPlans.has(pid)
          ? '随本集场景失效的叙事时间计划将被清理'
          : '引用本集来源的叙事时间计划',
      });
    }
  }

  const pr = asPlainObj(project.promise_registry);
  if (pr) {
    for (const arr of asObjArray(pr.arrangements)) {
      const sceneRef = readStr(arr.sceneRef);
      if (arr.episodeId === episodeId || (sceneRef && removedSceneIds.has(sceneRef))) {
        counts.promiseArrangements += 1;
        details.push({
          bucket: 'promise_registry',
          id: readStr(arr.id) ?? episodeId,
          label: readStr(arr.promiseId),
          reason: '伏笔工作台安排指向本集或本集场景',
        });
      }
    }
    for (const beat of asObjArray(pr.beats)) {
      const sceneRef = readStr(beat.sceneRef);
      if (beat.episodeId === episodeId || (sceneRef && removedSceneIds.has(sceneRef))) {
        counts.promiseBeats += 1;
        details.push({
          bucket: 'promise_registry',
          id: readStr(beat.id) ?? episodeId,
          label: readStr(beat.promiseId),
          reason: '伏笔节拍指向本集或本集场景',
        });
      }
    }
    for (const occ of asObjArray(pr.occurrences)) {
      const sceneRef = readStr(occ.sceneRef);
      if (occ.episodeId === episodeId || (sceneRef && removedSceneIds.has(sceneRef))) {
        counts.promiseBeats += 1;
        details.push({
          bucket: 'promise_registry',
          id: readStr(occ.id) ?? episodeId,
          label: readStr(occ.promiseId),
          reason: '伏笔兑现记录指向本集或本集场景',
        });
      }
    }
    for (const p of asObjArray(pr.promises)) {
      if (p.deadlineEpisodeId === episodeId) {
        counts.promiseArrangements += 1;
        details.push({
          bucket: 'promise_registry',
          id: readStr(p.id) ?? episodeId,
          label: readStr(p.title),
          reason: '伏笔截止集锚点指向本集',
        });
      }
    }
  }

  const ir = asPlainObj(project.info_release_map);
  if (ir) {
    for (const entry of asObjArray(ir.entries)) {
      const sceneRef = readStr(entry.sceneRef);
      if (entry.episodeId === episodeId || (sceneRef && removedSceneIds.has(sceneRef))) {
        counts.infoReleaseEntries += 1;
        details.push({
          bucket: 'info_release_map',
          id: readStr(entry.id) ?? episodeId,
          reason: '信息释放条目指向本集或本集场景',
        });
      }
    }
  }

  const ec = asPlainObj(project.emotion_curve);
  if (ec) {
    for (const pt of asObjArray(ec.points)) {
      const refId = readStr(pt.refId);
      if (refId && (refId === episodeId || removedSceneIds.has(refId))) {
        counts.emotionCurvePoints += 1;
        details.push({
          bucket: 'emotion_curve',
          id: refId,
          reason: '情绪曲线节点锚定本集或本集场景',
        });
      }
    }
  }

  const pc = asPlainObj(project.pacing_curve);
  if (pc) {
    for (const pt of asObjArray(pc.points)) {
      const refId = readStr(pt.refId);
      if (refId && (refId === episodeId || removedSceneIds.has(refId))) {
        counts.pacingCurvePoints += 1;
        details.push({
          bucket: 'pacing_curve',
          id: refId,
          reason: '节奏曲线节点锚定本集或本集场景',
        });
      }
    }
  }

  for (const { curve } of collectGrowthCurveItems(project.growth_curve)) {
    const linked = Array.isArray(curve.linked_episode_ids) ? curve.linked_episode_ids : [];
    const tps = asObjArray(curve.turning_points);
    const hasLinked = linked.includes(episodeId);
    const hasTp = tps.some((tp) => tp.episodeId === episodeId || tp.episode_id === episodeId);
    if (hasLinked || hasTp) {
      counts.growthCurve += 1;
      details.push({
        bucket: 'growth_curve',
        id: readStr(curve.character_id) ?? episodeId,
        reason: '人物成长曲线关联本集',
      });
    }
  }

  const rg = asPlainObj(project.relationship_graph);
  if (rg) {
    for (const edge of asObjArray(rg.edges)) {
      const refs = Array.isArray(edge.sourceRefs) ? edge.sourceRefs : [];
      if (refs.includes(episodeId)) {
        counts.relationshipGraph += 1;
        details.push({
          bucket: 'relationship_graph',
          id: readStr(edge.id) ?? episodeId,
          label: readStr(edge.label),
          reason: '人物关系边来源引用本集',
        });
      }
    }
  }

  for (const ch of readChaptersList(project)) {
    const epRefs = Array.isArray(ch.episodeRefs) ? ch.episodeRefs : [];
    const spans = asObjArray(ch.sceneSpanBindings);
    const hitsEp = epRefs.includes(episodeId);
    const hitsScene = spans.some((s) => {
      const sid = readStr(s.sceneId);
      return sid ? removedSceneIds.has(sid) : false;
    });
    if (hitsEp || hitsScene) {
      counts.chapters += 1;
      details.push({
        bucket: 'chapters',
        id: readStr(ch.id) ?? episodeId,
        label: readStr(ch.title),
        reason: '正文卷章元数据引用本集或本集场景',
      });
    }
  }

  for (const ep of asObjArray(project.episode_outlines)) {
    if (ep.id === episodeId) continue;
    const deps = Array.isArray(ep.dependsOn) ? ep.dependsOn : [];
    if (deps.includes(episodeId)) {
      counts.episodeOutlines += 1;
      details.push({
        bucket: 'episode_outlines',
        id: readStr(ep.id) ?? episodeId,
        label: readStr(ep.title),
        reason: '其他集大纲前置依赖本集',
      });
    }
  }

  const ar = asPlainObj(project.arc_registry);
  if (ar) {
    for (const beat of asObjArray(ar.beats)) {
      if (beat.episodeId === episodeId) {
        counts.arcBeats += 1;
        details.push({
          bucket: 'arc_registry',
          id: readStr(beat.id) ?? episodeId,
          reason: '弧光推进节拍绑定本集',
        });
      }
    }
  }

  for (const card of asObjArray(project.asset_cards)) {
    const cid = readStr(card.id) ?? episodeId;
    const masks = asObjArray(card.masqueradeIdentities);
    const arcs = asObjArray(card.suppressionArcs);
    const hitMask = masks.some((m) => m.plannedRevealEpisodeRef === episodeId);
    const hitArc = arcs.some((a) => a.fromEpisodeId === episodeId || a.toEpisodeId === episodeId);
    if (hitMask || hitArc) {
      counts.assetCards += 1;
      details.push({
        bucket: 'asset_cards',
        id: cid,
        label: readStr(card.name),
        reason: '设定卡马甲/压制弧线引用本集',
      });
    }
  }

  return {
    targetKind: 'episode',
    targetId: episodeId,
    totalCount: details.length,
    counts,
    details,
  };
}

/**
 * 扫描删除指定场景（sceneId）将波及的全部跨模块引用（纯函数，零副作用）。
 */
export function scanDeleteImpactForScene(
  project: DeleteImpactProjectSnapshot,
  sceneId: string,
): DeleteImpactScanSummary {
  const counts = emptyDeleteImpactCounts();
  const details: DeleteImpactDetail[] = [];

  const nodes = readSceneGraphNodes(project);
  const edges = readSceneGraphEdges(project);
  const lines = readSceneGraphLines(project);
  const plans = readNarrativeTimePlans(project);
  const removedSceneIds = new Set<string>([sceneId]);

  for (const edge of edges) {
    if (edge.from === sceneId || edge.to === sceneId) {
      counts.scene_graph += 1;
      details.push({
        bucket: 'scene_graph',
        id: readStr(edge.id) ?? `${String(edge.from)}->${String(edge.to)}`,
        reason: '关联该场景的因果/时序边将被移除',
      });
    }
  }

  for (const node of nodes) {
    if (node.id !== sceneId && node.origin_ref === sceneId) {
      counts.scene_graph += 1;
      details.push({
        bucket: 'scene_graph',
        id: readStr(node.id) ?? sceneId,
        label: readStr(node.title),
        reason: '分支场景 origin_ref 指向该场景',
      });
    }
  }

  for (const line of lines) {
    if (line.convergence_target === sceneId) {
      counts.scene_graph += 1;
      details.push({
        bucket: 'scene_graph',
        id: readStr(line.id) ?? sceneId,
        label: readStr(line.name),
        reason: '剧情线收束锚点指向该场景',
      });
    }
  }

  const orphanPlans = collectOrphanedPlanIds(nodes, plans, removedSceneIds);
  for (const pid of orphanPlans) {
    counts.narrativeTimePlans += 1;
    details.push({
      bucket: 'narrative_time_plans',
      id: pid,
      reason: '仅由该场景引用的叙事时间计划将被清理',
    });
  }

  const pr = asPlainObj(project.promise_registry);
  if (pr) {
    for (const arr of asObjArray(pr.arrangements)) {
      if (arr.sceneRef === sceneId) {
        counts.promiseArrangements += 1;
        details.push({
          bucket: 'promise_registry',
          id: readStr(arr.id) ?? sceneId,
          label: readStr(arr.promiseId),
          reason: '伏笔工作台安排绑定该场景',
        });
      }
    }
    for (const beat of asObjArray(pr.beats)) {
      if (beat.sceneRef === sceneId) {
        counts.promiseBeats += 1;
        details.push({
          bucket: 'promise_registry',
          id: readStr(beat.id) ?? sceneId,
          label: readStr(beat.promiseId),
          reason: '伏笔节拍绑定该场景',
        });
      }
    }
    for (const occ of asObjArray(pr.occurrences)) {
      if (occ.sceneRef === sceneId) {
        counts.promiseBeats += 1;
        details.push({
          bucket: 'promise_registry',
          id: readStr(occ.id) ?? sceneId,
          label: readStr(occ.promiseId),
          reason: '伏笔兑现记录绑定该场景',
        });
      }
    }
  }

  const ir = asPlainObj(project.info_release_map);
  if (ir) {
    for (const entry of asObjArray(ir.entries)) {
      if (entry.sceneRef === sceneId) {
        counts.infoReleaseEntries += 1;
        details.push({
          bucket: 'info_release_map',
          id: readStr(entry.id) ?? sceneId,
          reason: '信息释放条目绑定该场景',
        });
      }
    }
  }

  const ec = asPlainObj(project.emotion_curve);
  if (ec) {
    for (const pt of asObjArray(ec.points)) {
      if (pt.refId === sceneId) {
        counts.emotionCurvePoints += 1;
        details.push({
          bucket: 'emotion_curve',
          id: sceneId,
          reason: '情绪曲线节点锚定该场景',
        });
      }
    }
  }

  const pc = asPlainObj(project.pacing_curve);
  if (pc) {
    for (const pt of asObjArray(pc.points)) {
      if (pt.refId === sceneId) {
        counts.pacingCurvePoints += 1;
        details.push({
          bucket: 'pacing_curve',
          id: sceneId,
          reason: '节奏曲线节点锚定该场景',
        });
      }
    }
  }

  for (const ch of readChaptersList(project)) {
    const spans = asObjArray(ch.sceneSpanBindings);
    if (spans.some((s) => s.sceneId === sceneId)) {
      counts.chapters += 1;
      details.push({
        bucket: 'chapters',
        id: readStr(ch.id) ?? sceneId,
        label: readStr(ch.title),
        reason: '章正文分段挂载绑定该场景',
      });
    }
  }

  return {
    targetKind: 'scene',
    targetId: sceneId,
    totalCount: details.length,
    counts,
    details,
  };
}

/**
 * 扫描删除指定设定卡（cardId）将波及的全部跨模块引用（纯函数，零副作用）。
 */
export function scanDeleteImpactForCard(
  project: DeleteImpactProjectSnapshot,
  cardId: string,
): DeleteImpactScanSummary {
  const counts = emptyDeleteImpactCounts();
  const details: DeleteImpactDetail[] = [];

  for (const node of readSceneGraphNodes(project)) {
    const assetRefs = Array.isArray(node.assetRefs) ? node.assetRefs : [];
    const hitAsset = assetRefs.includes(cardId);
    const hitPov = node.pov === cardId;
    if (hitAsset || hitPov) {
      counts.scene_graph += 1;
      details.push({
        bucket: 'scene_graph',
        id: readStr(node.id) ?? cardId,
        label: readStr(node.title),
        reason: hitPov ? '场景视点或出场设定引用该卡片' : '场景出场设定引用该卡片',
      });
    }
  }

  const rg = asPlainObj(project.relationship_graph);
  if (rg) {
    const matchedNodeIds = new Set<string>([cardId]);
    for (const n of asObjArray(rg.nodes)) {
      const nid = readStr(n.id);
      if (n.assetCardId === cardId || nid === cardId) {
        if (nid) matchedNodeIds.add(nid);
        counts.relationshipGraph += 1;
        details.push({
          bucket: 'relationship_graph',
          id: nid ?? cardId,
          label: readStr(n.label),
          reason: '人物关系图节点绑定该设定卡',
        });
      }
    }
    for (const edge of asObjArray(rg.edges)) {
      const from = readStr(edge.from);
      const to = readStr(edge.to);
      const persp = readStr(edge.perspectiveCardId);
      if (
        (from && matchedNodeIds.has(from)) ||
        (to && matchedNodeIds.has(to)) ||
        persp === cardId
      ) {
        counts.relationshipGraph += 1;
        details.push({
          bucket: 'relationship_graph',
          id: readStr(edge.id) ?? cardId,
          label: readStr(edge.label),
          reason: '人物关系边关联该设定卡',
        });
      }
    }
  }

  const ec = asPlainObj(project.emotion_curve);
  if (ec) {
    for (const pt of asObjArray(ec.points)) {
      const chars = asObjArray(pt.characters);
      if (chars.some((c) => c.characterId === cardId)) {
        counts.emotionCurvePoints += 1;
        details.push({
          bucket: 'emotion_curve',
          id: readStr(pt.refId) ?? cardId,
          reason: '情绪曲线角色轨道引用该设定卡',
        });
      }
    }
  }

  for (const { curve } of collectGrowthCurveItems(project.growth_curve)) {
    if (curve.character_id === cardId) {
      counts.growthCurve += 1;
      details.push({
        bucket: 'growth_curve',
        id: cardId,
        reason: '存在该角色的专属成长曲线',
      });
    }
  }

  const pr = asPlainObj(project.promise_registry);
  if (pr) {
    for (const p of asObjArray(pr.promises)) {
      const rel = Array.isArray(p.related_asset_ids) ? p.related_asset_ids : [];
      if (rel.includes(cardId)) {
        counts.promiseArrangements += 1;
        details.push({
          bucket: 'promise_registry',
          id: readStr(p.id) ?? cardId,
          label: readStr(p.title),
          reason: '伏笔关联资产列表引用该设定卡',
        });
      }
    }
  }

  for (const ep of asObjArray(project.episode_outlines)) {
    const progs = asObjArray(ep.character_progressions);
    if (progs.some((p) => p.characterId === cardId)) {
      counts.episodeOutlines += 1;
      details.push({
        bucket: 'episode_outlines',
        id: readStr(ep.id) ?? cardId,
        label: readStr(ep.title),
        reason: '集大纲人物成长节点引用该设定卡',
      });
    }
  }

  for (const card of asObjArray(project.asset_cards)) {
    if (card.id === cardId) continue;
    const rels = asObjArray(card.relationships);
    const basics = asPlainObj(card.basics);
    const masks = asObjArray(card.masqueradeIdentities);
    const hitRel = rels.some((r) => r.targetId === cardId);
    const hitHq = basics?.headquarters === cardId;
    const hitMask = masks.some(
      (m) => Array.isArray(m.knownByCharacterIds) && m.knownByCharacterIds.includes(cardId),
    );
    if (hitRel || hitHq || hitMask) {
      counts.assetCards += 1;
      details.push({
        bucket: 'asset_cards',
        id: readStr(card.id) ?? cardId,
        label: readStr(card.name),
        reason: '其他设定卡关系/据点/知情人引用该卡片',
      });
    }
  }

  return {
    targetKind: 'card',
    targetId: cardId,
    totalCount: details.length,
    counts,
    details,
  };
}

function cleanSceneGraphByRemovedNodes(
  rawGraph: Record<string, unknown>,
  removedSceneIds: ReadonlySet<string>,
  episodeIdToDetach?: string,
): {
  nextGraph: Record<string, unknown>;
  changed: boolean;
  removedEdgeIds: string[];
  removedPlanIds: string[];
} {
  const cloned = structuredClone(rawGraph);
  const origNodes = asObjArray(cloned.nodes);
  const origEdges = asObjArray(cloned.edges);
  const origLines = asObjArray(cloned.lines);
  const nt = asPlainObj(cloned.narrativeTime);
  const origPlans = nt ? asObjArray(nt.plans) : [];

  let changed = false;
  const removedEdgeIds: string[] = [];

  const nextNodes: Record<string, unknown>[] = [];
  for (const node of origNodes) {
    const nid = readStr(node.id);
    if (nid && removedSceneIds.has(nid)) {
      changed = true;
      continue;
    }
    const nextNode = { ...node };
    if (episodeIdToDetach && nodeMatchesEpisode(nextNode, episodeIdToDetach)) {
      const spans = asObjArray(nextNode.presentationSpans);
      if (spans.length > 0) {
        const filteredSpans = spans.filter((s) => s.episodeId !== episodeIdToDetach);
        if (filteredSpans.length !== spans.length) {
          nextNode.presentationSpans = filteredSpans;
          changed = true;
        }
        if (nextNode.episodeId === episodeIdToDetach) {
          const fallbackEp = readStr(filteredSpans[0]?.episodeId);
          if (fallbackEp) nextNode.episodeId = fallbackEp;
          else delete nextNode.episodeId;
          changed = true;
        }
      } else if (nextNode.episodeId === episodeIdToDetach) {
        delete nextNode.episodeId;
        changed = true;
      }
    }
    if (typeof nextNode.origin_ref === 'string' && removedSceneIds.has(nextNode.origin_ref)) {
      delete nextNode.origin_ref;
      changed = true;
    }
    nextNodes.push(nextNode);
  }

  const nextEdges = origEdges.filter((edge) => {
    const from = readStr(edge.from);
    const to = readStr(edge.to);
    const drop = (from && removedSceneIds.has(from)) || (to && removedSceneIds.has(to));
    if (drop) {
      changed = true;
      const eid = readStr(edge.id);
      if (eid) removedEdgeIds.push(eid);
    }
    return !drop;
  });

  const nextLines = origLines.map((line) => {
    if (
      typeof line.convergence_target === 'string' &&
      removedSceneIds.has(line.convergence_target)
    ) {
      changed = true;
      const copy = { ...line };
      delete copy.convergence_target;
      return copy;
    }
    return line;
  });

  const orphanPlans = collectOrphanedPlanIds(origNodes, origPlans, removedSceneIds);
  const removedPlanIds = [...orphanPlans];
  if (nt && removedPlanIds.length > 0) {
    nt.plans = origPlans.filter((p) => {
      const pid = readStr(p.planId);
      return !(pid && orphanPlans.has(pid));
    });
    changed = true;
  }

  if (Array.isArray(cloned.art_overrides)) {
    const origOverrides = asObjArray(cloned.art_overrides);
    const nextOverrides = origOverrides.filter((ov) => {
      const scope = readStr(ov.scope);
      if (!scope) return true;
      const ids = scope
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const hits = ids.some((id) => removedSceneIds.has(id));
      if (hits) changed = true;
      return !hits;
    });
    if (nextOverrides.length !== origOverrides.length) {
      cloned.art_overrides = nextOverrides;
    }
  }

  cloned.nodes = nextNodes;
  cloned.edges = nextEdges;
  cloned.lines = nextLines;

  return { nextGraph: cloned, changed, removedEdgeIds, removedPlanIds };
}

/**
 * 纯函数级联清理：删除指定集（episodeId）后同步清理所有悬空引用，仅返回发生变更的字段补丁。
 */
export function buildCascadeCleanupForEpisode(
  project: DeleteImpactProjectSnapshot,
  episodeId: string,
): CascadeDeleteCleanupResult {
  const impact = scanDeleteImpactForEpisode(project, episodeId);
  const changedFields: Partial<DeleteImpactProjectSnapshot> = {};
  const removedIds: CascadeDeleteCleanupResult['removedIds'] = {
    sceneIds: [],
    edgeIds: [],
    planIds: [],
    arrangementIds: [],
    beatIds: [],
    emotionPointRefs: [],
    relationshipNodeIds: [],
    relationshipEdgeIds: [],
    growthCurveCharacterIds: [],
  };

  if (Array.isArray(project.episode_outlines)) {
    let epChanged = false;
    const nextEpisodes: Record<string, unknown>[] = [];
    for (const ep of asObjArray(project.episode_outlines)) {
      if (ep.id === episodeId) {
        epChanged = true;
        continue;
      }
      const copy = structuredClone(ep);
      if (Array.isArray(copy.dependsOn) && copy.dependsOn.includes(episodeId)) {
        copy.dependsOn = copy.dependsOn.filter((d) => d !== episodeId);
        epChanged = true;
      }
      nextEpisodes.push(copy);
    }
    if (epChanged) changedFields.episode_outlines = nextEpisodes;
  }

  const removedSceneSet = new Set<string>();
  const rawSg = asPlainObj(project.scene_graph);
  if (rawSg) {
    for (const node of asObjArray(rawSg.nodes)) {
      const nid = readStr(node.id);
      if (nid && nodeWouldBeRemovedByEpisode(node, episodeId)) {
        removedSceneSet.add(nid);
      }
    }
    removedIds.sceneIds = [...removedSceneSet];
    const sgClean = cleanSceneGraphByRemovedNodes(rawSg, removedSceneSet, episodeId);
    if (sgClean.changed) {
      changedFields.scene_graph = sgClean.nextGraph;
      removedIds.edgeIds = sgClean.removedEdgeIds;
      removedIds.planIds = sgClean.removedPlanIds;
    }
  }

  const rawPr = asPlainObj(project.promise_registry);
  if (rawPr) {
    const nextPr = structuredClone(rawPr);
    let prChanged = false;
    if (Array.isArray(nextPr.arrangements)) {
      const orig = asObjArray(nextPr.arrangements);
      nextPr.arrangements = orig.filter((arr) => {
        const sr = readStr(arr.sceneRef);
        const drop = arr.episodeId === episodeId || (sr !== undefined && removedSceneSet.has(sr));
        if (drop) {
          prChanged = true;
          const aid = readStr(arr.id);
          if (aid) removedIds.arrangementIds.push(aid);
        }
        return !drop;
      });
    }
    if (Array.isArray(nextPr.beats)) {
      const orig = asObjArray(nextPr.beats);
      nextPr.beats = orig.filter((b) => {
        const sr = readStr(b.sceneRef);
        const drop = b.episodeId === episodeId || (sr !== undefined && removedSceneSet.has(sr));
        if (drop) {
          prChanged = true;
          const bid = readStr(b.id);
          if (bid) removedIds.beatIds.push(bid);
        }
        return !drop;
      });
    }
    if (Array.isArray(nextPr.occurrences)) {
      const orig = asObjArray(nextPr.occurrences);
      nextPr.occurrences = orig.filter((o) => {
        const sr = readStr(o.sceneRef);
        const drop = o.episodeId === episodeId || (sr !== undefined && removedSceneSet.has(sr));
        if (drop) prChanged = true;
        return !drop;
      });
    }
    if (Array.isArray(nextPr.promises)) {
      for (const p of asObjArray(nextPr.promises)) {
        if (p.deadlineEpisodeId === episodeId) {
          delete p.deadlineEpisodeId;
          prChanged = true;
        }
      }
    }
    if (prChanged) changedFields.promise_registry = nextPr;
  }

  const rawIr = asPlainObj(project.info_release_map);
  if (rawIr && Array.isArray(rawIr.entries)) {
    const nextIr = structuredClone(rawIr);
    const orig = asObjArray(nextIr.entries);
    const kept = orig.filter((e) => {
      const sr = readStr(e.sceneRef);
      return !(e.episodeId === episodeId || (sr !== undefined && removedSceneSet.has(sr)));
    });
    if (kept.length !== orig.length) {
      nextIr.entries = kept;
      changedFields.info_release_map = nextIr;
    }
  }

  const rawEc = asPlainObj(project.emotion_curve);
  if (rawEc && Array.isArray(rawEc.points)) {
    const nextEc = structuredClone(rawEc);
    const orig = asObjArray(nextEc.points);
    const kept = orig.filter((pt) => {
      const refId = readStr(pt.refId);
      const drop = refId !== undefined && (refId === episodeId || removedSceneSet.has(refId));
      if (drop && refId) removedIds.emotionPointRefs.push(refId);
      return !drop;
    });
    if (kept.length !== orig.length) {
      nextEc.points = kept;
      changedFields.emotion_curve = nextEc;
    }
  }

  const rawPc = asPlainObj(project.pacing_curve);
  if (rawPc && Array.isArray(rawPc.points)) {
    const nextPc = structuredClone(rawPc);
    const orig = asObjArray(nextPc.points);
    const kept = orig.filter((pt) => {
      const refId = readStr(pt.refId);
      return !(refId !== undefined && (refId === episodeId || removedSceneSet.has(refId)));
    });
    if (kept.length !== orig.length) {
      nextPc.points = kept;
      changedFields.pacing_curve = nextPc;
    }
  }

  if (project.growth_curve !== undefined && project.growth_curve !== null) {
    let gcChanged = false;
    const cleanCurve = (curve: Record<string, unknown>): Record<string, unknown> => {
      const copy = structuredClone(curve);
      if (Array.isArray(copy.linked_episode_ids) && copy.linked_episode_ids.includes(episodeId)) {
        copy.linked_episode_ids = copy.linked_episode_ids.filter((id) => id !== episodeId);
        gcChanged = true;
      }
      if (Array.isArray(copy.turning_points)) {
        const origTps = asObjArray(copy.turning_points);
        const keptTps = origTps.filter(
          (tp) => tp.episodeId !== episodeId && tp.episode_id !== episodeId,
        );
        if (keptTps.length !== origTps.length) {
          copy.turning_points = keptTps;
          gcChanged = true;
        }
      }
      return copy;
    };
    if (Array.isArray(project.growth_curve)) {
      const nextArr = asObjArray(project.growth_curve).map(cleanCurve);
      if (gcChanged) changedFields.growth_curve = nextArr;
    } else {
      const gcObj = asPlainObj(project.growth_curve);
      if (gcObj && typeof gcObj.character_id === 'string') {
        const nextSingle = cleanCurve(gcObj);
        if (gcChanged) changedFields.growth_curve = nextSingle;
      } else if (gcObj) {
        const nextRec: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(gcObj)) {
          const vo = asPlainObj(v);
          nextRec[k] = vo ? cleanCurve(vo) : v;
        }
        if (gcChanged) changedFields.growth_curve = nextRec;
      }
    }
  }

  const rawRg = asPlainObj(project.relationship_graph);
  if (rawRg && Array.isArray(rawRg.edges)) {
    const nextRg = structuredClone(rawRg);
    let rgChanged = false;
    for (const edge of asObjArray(nextRg.edges)) {
      if (Array.isArray(edge.sourceRefs) && edge.sourceRefs.includes(episodeId)) {
        edge.sourceRefs = edge.sourceRefs.filter((r) => r !== episodeId);
        rgChanged = true;
      }
    }
    if (rgChanged) changedFields.relationship_graph = nextRg;
  }

  const rawAr = asPlainObj(project.arc_registry);
  if (rawAr && Array.isArray(rawAr.beats)) {
    const nextAr = structuredClone(rawAr);
    const orig = asObjArray(nextAr.beats);
    const kept = orig.filter((b) => b.episodeId !== episodeId);
    if (kept.length !== orig.length) {
      nextAr.beats = kept;
      changedFields.arc_registry = nextAr;
    }
  }

  if (Array.isArray(project.asset_cards)) {
    let cardsChanged = false;
    const nextCards = asObjArray(project.asset_cards).map((card) => {
      const copy = structuredClone(card);
      if (Array.isArray(copy.masqueradeIdentities)) {
        for (const m of asObjArray(copy.masqueradeIdentities)) {
          if (m.plannedRevealEpisodeRef === episodeId) {
            delete m.plannedRevealEpisodeRef;
            cardsChanged = true;
          }
        }
      }
      if (Array.isArray(copy.suppressionArcs)) {
        for (const a of asObjArray(copy.suppressionArcs)) {
          if (a.fromEpisodeId === episodeId) {
            delete a.fromEpisodeId;
            cardsChanged = true;
          }
          if (a.toEpisodeId === episodeId) {
            delete a.toEpisodeId;
            cardsChanged = true;
          }
        }
      }
      return copy;
    });
    if (cardsChanged) changedFields.asset_cards = nextCards;
  }

  const chapters = readChaptersList(project);
  if (chapters.length > 0) {
    let chChanged = false;
    const nextChapters = chapters.map((ch) => {
      const copy = structuredClone(ch);
      if (Array.isArray(copy.episodeRefs) && copy.episodeRefs.includes(episodeId)) {
        copy.episodeRefs = copy.episodeRefs.filter((e) => e !== episodeId);
        chChanged = true;
      }
      if (Array.isArray(copy.sceneSpanBindings)) {
        const origSpans = asObjArray(copy.sceneSpanBindings);
        const keptSpans = origSpans.filter((s) => {
          const sid = readStr(s.sceneId);
          return !(sid && removedSceneSet.has(sid));
        });
        if (keptSpans.length !== origSpans.length) {
          copy.sceneSpanBindings = keptSpans;
          chChanged = true;
        }
      }
      return copy;
    });
    if (chChanged) {
      if (Array.isArray(project.chapters)) {
        changedFields.chapters = nextChapters;
      } else if (project.novel) {
        changedFields.novel = { ...structuredClone(project.novel), chapters: nextChapters };
      }
    }
  }

  return { impact, changedFields, removedIds };
}

/**
 * 纯函数级联清理：删除指定场景（sceneId）后同步清理所有悬空引用，仅返回发生变更的字段补丁。
 */
export function buildCascadeCleanupForScene(
  project: DeleteImpactProjectSnapshot,
  sceneId: string,
): CascadeDeleteCleanupResult {
  const impact = scanDeleteImpactForScene(project, sceneId);
  const changedFields: Partial<DeleteImpactProjectSnapshot> = {};
  const removedSceneSet = new Set<string>([sceneId]);
  const removedIds: CascadeDeleteCleanupResult['removedIds'] = {
    sceneIds: [sceneId],
    edgeIds: [],
    planIds: [],
    arrangementIds: [],
    beatIds: [],
    emotionPointRefs: [],
    relationshipNodeIds: [],
    relationshipEdgeIds: [],
    growthCurveCharacterIds: [],
  };

  const rawSg = asPlainObj(project.scene_graph);
  if (rawSg) {
    const sgClean = cleanSceneGraphByRemovedNodes(rawSg, removedSceneSet);
    if (sgClean.changed) {
      changedFields.scene_graph = sgClean.nextGraph;
      removedIds.edgeIds = sgClean.removedEdgeIds;
      removedIds.planIds = sgClean.removedPlanIds;
    }
  }

  const rawPr = asPlainObj(project.promise_registry);
  if (rawPr) {
    const nextPr = structuredClone(rawPr);
    let prChanged = false;
    if (Array.isArray(nextPr.arrangements)) {
      const orig = asObjArray(nextPr.arrangements);
      nextPr.arrangements = orig.filter((arr) => {
        if (arr.sceneRef === sceneId) {
          prChanged = true;
          const aid = readStr(arr.id);
          if (aid) removedIds.arrangementIds.push(aid);
          return false;
        }
        return true;
      });
    }
    if (Array.isArray(nextPr.beats)) {
      const orig = asObjArray(nextPr.beats);
      nextPr.beats = orig.filter((b) => {
        if (b.sceneRef === sceneId) {
          prChanged = true;
          const bid = readStr(b.id);
          if (bid) removedIds.beatIds.push(bid);
          return false;
        }
        return true;
      });
    }
    if (Array.isArray(nextPr.occurrences)) {
      const orig = asObjArray(nextPr.occurrences);
      nextPr.occurrences = orig.filter((o) => {
        if (o.sceneRef === sceneId) {
          prChanged = true;
          return false;
        }
        return true;
      });
    }
    if (prChanged) changedFields.promise_registry = nextPr;
  }

  const rawIr = asPlainObj(project.info_release_map);
  if (rawIr && Array.isArray(rawIr.entries)) {
    const nextIr = structuredClone(rawIr);
    const orig = asObjArray(nextIr.entries);
    const kept = orig.filter((e) => e.sceneRef !== sceneId);
    if (kept.length !== orig.length) {
      nextIr.entries = kept;
      changedFields.info_release_map = nextIr;
    }
  }

  const rawEc = asPlainObj(project.emotion_curve);
  if (rawEc && Array.isArray(rawEc.points)) {
    const nextEc = structuredClone(rawEc);
    const orig = asObjArray(nextEc.points);
    const kept = orig.filter((pt) => {
      if (pt.refId === sceneId) {
        removedIds.emotionPointRefs.push(sceneId);
        return false;
      }
      return true;
    });
    if (kept.length !== orig.length) {
      nextEc.points = kept;
      changedFields.emotion_curve = nextEc;
    }
  }

  const rawPc = asPlainObj(project.pacing_curve);
  if (rawPc && Array.isArray(rawPc.points)) {
    const nextPc = structuredClone(rawPc);
    const orig = asObjArray(nextPc.points);
    const kept = orig.filter((pt) => pt.refId !== sceneId);
    if (kept.length !== orig.length) {
      nextPc.points = kept;
      changedFields.pacing_curve = nextPc;
    }
  }

  const chapters = readChaptersList(project);
  if (chapters.length > 0) {
    let chChanged = false;
    const nextChapters = chapters.map((ch) => {
      const copy = structuredClone(ch);
      if (Array.isArray(copy.sceneSpanBindings)) {
        const origSpans = asObjArray(copy.sceneSpanBindings);
        const keptSpans = origSpans.filter((s) => s.sceneId !== sceneId);
        if (keptSpans.length !== origSpans.length) {
          copy.sceneSpanBindings = keptSpans;
          chChanged = true;
        }
      }
      return copy;
    });
    if (chChanged) {
      if (Array.isArray(project.chapters)) {
        changedFields.chapters = nextChapters;
      } else if (project.novel) {
        changedFields.novel = { ...structuredClone(project.novel), chapters: nextChapters };
      }
    }
  }

  return { impact, changedFields, removedIds };
}

/**
 * 纯函数级联清理：删除指定设定卡（cardId）后同步清理所有悬空引用，仅返回发生变更的字段补丁。
 */
export function buildCascadeCleanupForCard(
  project: DeleteImpactProjectSnapshot,
  cardId: string,
): CascadeDeleteCleanupResult {
  const impact = scanDeleteImpactForCard(project, cardId);
  const changedFields: Partial<DeleteImpactProjectSnapshot> = {};
  const removedIds: CascadeDeleteCleanupResult['removedIds'] = {
    sceneIds: [],
    edgeIds: [],
    planIds: [],
    arrangementIds: [],
    beatIds: [],
    emotionPointRefs: [],
    relationshipNodeIds: [],
    relationshipEdgeIds: [],
    growthCurveCharacterIds: [],
  };

  if (Array.isArray(project.asset_cards)) {
    let cardsChanged = false;
    const nextCards: Record<string, unknown>[] = [];
    for (const card of asObjArray(project.asset_cards)) {
      if (card.id === cardId) {
        cardsChanged = true;
        continue;
      }
      const copy = structuredClone(card);
      if (Array.isArray(copy.relationships)) {
        const origRels = asObjArray(copy.relationships);
        const keptRels = origRels.filter((r) => r.targetId !== cardId);
        if (keptRels.length !== origRels.length) {
          copy.relationships = keptRels;
          cardsChanged = true;
        }
      }
      const basics = asPlainObj(copy.basics);
      if (basics && basics.headquarters === cardId) {
        delete basics.headquarters;
        cardsChanged = true;
      }
      if (Array.isArray(copy.masqueradeIdentities)) {
        for (const m of asObjArray(copy.masqueradeIdentities)) {
          if (Array.isArray(m.knownByCharacterIds) && m.knownByCharacterIds.includes(cardId)) {
            m.knownByCharacterIds = m.knownByCharacterIds.filter((id) => id !== cardId);
            cardsChanged = true;
          }
        }
      }
      nextCards.push(copy);
    }
    if (cardsChanged) changedFields.asset_cards = nextCards;
  }

  const rawSg = asPlainObj(project.scene_graph);
  if (rawSg && Array.isArray(rawSg.nodes)) {
    const nextSg = structuredClone(rawSg);
    let sgChanged = false;
    for (const node of asObjArray(nextSg.nodes)) {
      if (Array.isArray(node.assetRefs) && node.assetRefs.includes(cardId)) {
        node.assetRefs = node.assetRefs.filter((r) => r !== cardId);
        sgChanged = true;
      }
      if (node.pov === cardId) {
        delete node.pov;
        sgChanged = true;
      }
    }
    if (sgChanged) changedFields.scene_graph = nextSg;
  }

  const rawRg = asPlainObj(project.relationship_graph);
  if (rawRg) {
    const nextRg = structuredClone(rawRg);
    let rgChanged = false;
    const removedNodeSet = new Set<string>([cardId]);
    if (Array.isArray(nextRg.nodes)) {
      const origNodes = asObjArray(nextRg.nodes);
      nextRg.nodes = origNodes.filter((n) => {
        const nid = readStr(n.id);
        if (n.assetCardId === cardId || nid === cardId) {
          if (nid) {
            removedNodeSet.add(nid);
            removedIds.relationshipNodeIds.push(nid);
          }
          rgChanged = true;
          return false;
        }
        return true;
      });
    }
    if (Array.isArray(nextRg.edges)) {
      const origEdges = asObjArray(nextRg.edges);
      const nextEdges: Record<string, unknown>[] = [];
      for (const edge of origEdges) {
        const from = readStr(edge.from);
        const to = readStr(edge.to);
        if ((from && removedNodeSet.has(from)) || (to && removedNodeSet.has(to))) {
          const eid = readStr(edge.id);
          if (eid) removedIds.relationshipEdgeIds.push(eid);
          rgChanged = true;
          continue;
        }
        if (edge.perspectiveCardId === cardId) {
          delete edge.perspectiveCardId;
          rgChanged = true;
        }
        nextEdges.push(edge);
      }
      nextRg.edges = nextEdges;
    }
    if (rgChanged) changedFields.relationship_graph = nextRg;
  }

  const rawEc = asPlainObj(project.emotion_curve);
  if (rawEc && Array.isArray(rawEc.points)) {
    const nextEc = structuredClone(rawEc);
    let ecChanged = false;
    for (const pt of asObjArray(nextEc.points)) {
      if (Array.isArray(pt.characters)) {
        const origChars = asObjArray(pt.characters);
        const keptChars = origChars.filter((c) => c.characterId !== cardId);
        if (keptChars.length !== origChars.length) {
          pt.characters = keptChars;
          const refId = readStr(pt.refId);
          if (refId) removedIds.emotionPointRefs.push(refId);
          ecChanged = true;
        }
      }
    }
    if (ecChanged) changedFields.emotion_curve = nextEc;
  }

  if (project.growth_curve !== undefined && project.growth_curve !== null) {
    if (Array.isArray(project.growth_curve)) {
      const orig = asObjArray(project.growth_curve);
      const kept = orig.filter((c) => c.character_id !== cardId);
      if (kept.length !== orig.length) {
        removedIds.growthCurveCharacterIds.push(cardId);
        changedFields.growth_curve = kept.map((c) => structuredClone(c));
      }
    } else {
      const gcObj = asPlainObj(project.growth_curve);
      if (gcObj && gcObj.character_id === cardId) {
        removedIds.growthCurveCharacterIds.push(cardId);
        changedFields.growth_curve = [];
      } else if (gcObj) {
        let gcChanged = false;
        const nextRec: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(gcObj)) {
          const vo = asPlainObj(v);
          if (k === cardId || vo?.character_id === cardId) {
            removedIds.growthCurveCharacterIds.push(cardId);
            gcChanged = true;
            continue;
          }
          nextRec[k] = structuredClone(v);
        }
        if (gcChanged) changedFields.growth_curve = nextRec;
      }
    }
  }

  const rawPr = asPlainObj(project.promise_registry);
  if (rawPr && Array.isArray(rawPr.promises)) {
    const nextPr = structuredClone(rawPr);
    let prChanged = false;
    for (const p of asObjArray(nextPr.promises)) {
      if (Array.isArray(p.related_asset_ids) && p.related_asset_ids.includes(cardId)) {
        p.related_asset_ids = p.related_asset_ids.filter((id) => id !== cardId);
        prChanged = true;
      }
    }
    if (prChanged) changedFields.promise_registry = nextPr;
  }

  if (Array.isArray(project.episode_outlines)) {
    let epChanged = false;
    const nextEpisodes = asObjArray(project.episode_outlines).map((ep) => {
      const copy = structuredClone(ep);
      if (Array.isArray(copy.character_progressions)) {
        const origProgs = asObjArray(copy.character_progressions);
        const keptProgs = origProgs.filter((p) => p.characterId !== cardId);
        if (keptProgs.length !== origProgs.length) {
          copy.character_progressions = keptProgs;
          epChanged = true;
        }
      }
      return copy;
    });
    if (epChanged) changedFields.episode_outlines = nextEpisodes;
  }

  return { impact, changedFields, removedIds };
}
