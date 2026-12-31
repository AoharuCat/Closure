import { z } from 'zod';
import { literaryTimeSpecSchema } from '../literaryTime';
import {
  sceneNarrativeTimeSchema,
  sceneTimePlanRefSchema,
  sceneTimeReferenceIssues,
} from '../narrative-time/scene-plan';
import { sceneCraftBlueprintSchema } from '../screenwritingBlueprint';
import { spatialTransitionSchema } from './creativeBriefAndWorld';
import { patchShapeOf } from './fieldMetadata';
import type {
  majorTurningPointSchema,
  majorTurningPointTypeSchema,
} from './outlineV2SchemaAndHelpers';

// ── Scene Graph 多线叙事结构 ──
// Story 1.1 (Epic 1 foundation): unified scene-graph skeleton (scenes + edges
// + lines + dual time coordinates) that all downstream narrative state
// (cognition / emotion / info-gap) anchors to. Schema only (codify, LLM
// writable) - no validation logic here; DAG/reachability/topology routing land
// in Story 1.2/1.3. See child3 design §1.1-§1.13 (referenced, not copied).

// Scene node role (child3 §1.4; anchor placement = LLM, high-indegree calc =
// pure code, reserved for 1.2)
export const sceneNodeRoleSchema = z
  .enum([
    'normal',
    'core-anchor', // multi-line convergence, max fan-in
    'secondary-anchor', // 2-3 line junction
    'fork-point', // IF branch fan-out (Story 1.7)
  ])
  .default('normal');

// Presentation order (dual coordinate之一: chapter + position)
export const presentationOrderSchema = z.object({
  chapter: z.number().int().nonnegative(),
  pos: z.number().int().nonnegative(),
});

// 场↔章 M:N 交汇（Story 1.8，§3.8）。span 引用 episode（承载树原子 episode_outlines[].id）；
// 章号从 episode.index 派生（非存储键，charter #1「写作单位=情节弧非章」+ 1.5 flag）。
// pos = 该 span 在该 episode 内的阅读序位（与 presentationOrder.pos 同语义）。多项 = 跨章场。
export const presentationSpanSchema = z.object({
  episodeId: z.string().min(1), // refs episode_outlines[].id
  pos: z.number().int().nonnegative(),
});

/** Single-source additive chapter placement (replaces scattered episodeId/presentationSpans/999_999 sentinel). */
export const scenePlacementSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('unscheduled') }),
  z.object({
    status: z.literal('scheduled'),
    episodeIds: z.array(z.string().min(1)),
    orderInChapter: z.number().int().nonnegative().optional(),
    span: z.enum(['single', 'multi']).optional(),
  }),
]);
export type ScenePlacement = z.infer<typeof scenePlacementSchema>;

export const sceneNodeSchema = z.object({
  id: z.string().min(1),
  timePlanRef: sceneTimePlanRefSchema.optional(),
  lineTags: z.array(z.string().min(1)).default([]), // refs Line.id; one scene may belong to multiple lines
  episodeId: z.string().min(1).optional(), // D1: refs episode_outlines[].id (episode->scene hierarchy)
  storyTime: z.number().int().nonnegative(), // D2: story chronology ordinal (1.3 DAG ordering)
  storyTimeLabel: z.string().optional(), // D2: semantic label (e.g. "day 3 dusk")
  presentationOrder: presentationOrderSchema, // dual coordinate之二: presentation (flashback = misaligned with storyTime, causal graph unchanged)
  // Story 1.8（§3.8 M:N）：跨哪些 episode 发布。缺失 = 单章场 = 1.1 行为（向后兼容，零 migration）。
  // 与 presentationOrder 解耦：presentationOrder = 阅读起始位（排序键，单值，layout readPosition 轴）；
  // presentationSpans = 发布交汇（场跨哪些 episode，M:N，承载树↔因果树）。projector 不自动派生两者
  // 关系（守 applySceneGraphActions 机械 by-id 哲学）；一致性靠 story-planner 约定 + 未来 validation warning。
  // .min(1)（CR-001/007/008）：契约穷尽二态——undefined=单章场 OR ≥1 span=跨章场；空 [] 不属于任何
  // episode（无意义）故拒收，免 LLM/手改产 [] 落第三态 + shallowNodeEqual ?? [] 把 []≡undefined 混淆。
  presentationSpans: z.array(presentationSpanSchema).min(1).optional(),
  role: sceneNodeRoleSchema,
  // Story 1.9（叙事枚举，§3.9/§3.10）：场级语义结构角色。自由值（z.string，非 closed z.enum）+
  // co-located 词表（OUTCOME_TYPE_VOCAB / PACING_ROLE_VOCAB）作先验注入 story-planner，不锁死。
  // 范式判据（ADR-3 / creative-vs-mechanical）：语义型枚举值穷举归 LLM；封闭枚举让纯代码判叙事分类
  // = 假信心门（词库命中→pass/fail）。词表是先验非门禁，可超出（§3.10）。camelCase 跟 SceneNode 约定
  // （多数字段 camelCase；origin_ref 是 1.7 偏差）。optional additive → 零 migration。
  // 下游消费者：brief §4 节奏/§6 剧情点（Epic 4）/ retrieval（Epic 4-10）/ 工作台 UI 补全（Epic 3）。
  outcomeType: z.string().optional(), // 本场结果（达成/惨胜/受挫/反转/无冲突/被动…）
  pacingRole: z.string().optional(), // 张弛角色（铺垫/推进/高潮/喘息/收束…）
  actRef: z.string().min(1).optional(), // D3: reserved A-dimension line/act ref, semantics deferred to 1.2/1.4
  // Story 1.7 (IF branch): branch 拷贝节点指向 canon 源节点 id（CoW origin）。
  // canon 节点缺省 undefined；branch 新增节点（无 canon 对应）亦缺省 → canonDiff 分类 added。
  // additive optional，零 migration（旧 graph 无此字段仍 valid）。
  origin_ref: z.string().min(1).optional(),
  // dogfood R2 批次0（阅读缺失1）：场景人类标题与内容摘要。additive optional 零迁移（同
  // outcomeType/pacingRole/assetRefs 先例）。title = 时间线格/抽屉的人类名（缺省显示 id）；
  // summary = 场景摘要（「由 AI 补全」的落点）。填充语义归 LLM/作者，手编直写（作者主权）。
  // .min(1) 同 id 约定——空串无意义拒收；缺省 undefined = 未命名回退 id / 未写摘要。
  // expected_downstream_consumers: 时间线 SceneCell title??id 显示 + 抽屉编辑表单（批次 A）+
  // AI 摘要补全落点（批次 C）；canonDiff shallowNodeEqual 已纳入比较（scene-graph-analytics）。
  title: z.string().min(1).optional(),
  summary: z.string().min(1).optional(),
  // Story 3.4（D6）：本场涉及的 asset_card id 列表。scene_graph 是无正文轻量壳（prose 是结构
  // 声明非内容），assetRefs 是「场↔设定」的反向引用锚点——供涟漪诊断（3.4）reverse-ref 缩小
  // 「改了 asset X 影响哪些场」+ 3.7 InsightCard 数据源。与 WorldSubject.sourceCardId
  // （world-state.ts:114）/ relationship_node.assetCardId 同 id 空间（asset_card.id），零转换。
  // additive optional，零 migration（mirror :1508/:1515/:1592 先例）。消费者用 `?? []`。
  // 范式判据（ADR-3）：填充归 LLM——「这场涉及哪些设定卡」是语义判断（哪些角色/地点/道具出场），
  // 非「按字段名机械匹配」。story-planner 产 scene 时填 / scene_graph_update 工具改时填 / 手编填。
  // expected_downstream_consumers: Story 3.4 涟漪 reverse-ref（scenesByAssetRef）+ Story 3.7 InsightCard。
  assetRefs: z.array(z.string().min(1)).optional(),
  // 场级空间转场模式（含 freeform_override / montage_skip / hard_cut / flashback）与显式地点引用（100% additive optional）
  spatialTransition: spatialTransitionSchema.optional(),
  location_refs: z.array(z.string().min(1)).optional(),
  // 单源章-场排期、地点引用与三阶文学时序（100% additive optional，零破坏既有调用方）
  placement: scenePlacementSchema.optional(),
  locationIds: z.array(z.string().min(1)).optional(),
  literaryTime: literaryTimeSpecSchema.optional(),
  // L4 场次编剧执行蓝图（自动继承至 .strict() structuralNodeSchema 与 scene_graph_update）
  craftBlueprint: sceneCraftBlueprintSchema.optional(),
});

// Edge types (child3 §1.3 / Story 1.3 §6 边收口): only forward edges that enter the
// causal DAG. CAUSAL + SUSPENSE both feed DAG cycle detection (scene-graph-analytics).
// FORESHADOW → Promise ledger (Epic 6 Story 6.5); REVERSAL / SHARED-MOTIF /
// WORLD-COUPLING → mesh-cohesion edges, defer until mesh lines are actually built (§3.8).
export const sceneEdgeTypeSchema = z.enum([
  'CAUSAL', // forward, enters DAG (1.3 cycle detection)
  'SUSPENSE', // forward, enters DAG (1.3; serves DAG only, unrelated to cliffhanger per §3.9)
]);

export const sceneEdgeSchema = z.object({
  id: z.string().min(1),
  from: z.string().min(1), // SceneNode.id
  to: z.string().min(1), // SceneNode.id
  type: sceneEdgeTypeSchema,
  // validation (DAG/reachability/mesh mapping) deferred to 1.3
});

// Line track (full field set stored without validation; validation in 1.2/1.3)
export const lineTopologyRoleSchema = z
  .enum([
    'converging', // Type 1 convergence (1.2/1.3 multi-root reachability BFS)
    'parallel-worldview', // Type 2 mesh (1.3 world-event/theme mapping existence)
    'offline', // offline (1.3 exempt from mainline reachability)
    'if-branch', // IF branch (1.7 fork-point self-validation)
    'side', // side story / 番外 (1.7)
  ])
  .default('converging');

export const lineDisplacementSchema = z
  .enum(['none', 'prologue', 'epilogue', 'flashback', 'distant'])
  .default('none');

// Story 1.2 (CR-004): discriminated union 替代 placeholder enum 'hidden-until-X'。
// target 不强约束 ref 类型（SceneNode.id | episodeId | storyTime label）——
// "隐藏直到哪个节点/事件"的语义判断归 LLM，纯代码不强指定 ref schema（1.3+ 视需要收紧）。
export const lineVisibilitySchema = z
  .discriminatedUnion('status', [
    z.object({ status: z.literal('open') }),
    z.object({ status: z.literal('hidden-until'), target: z.string().min(1) }),
  ])
  .default({ status: 'open' });

export const lineWeightSchema = z
  .object({
    value: z.number().min(0),
    mode: z.enum(['equal', 'main-sub']).default('equal'), // main-sub: weight parity does not apply
  })
  .optional();

export const plotLineFamilySchema = z.enum([
  'continuous', // 持续线（4 子型）
  'prerequisite', // 前提线（5 子型）
  'delayed', // 延时线（5 子型）
  'foreshadowing', // 伏笔线（3 子型）
  'pacing_side', // 节奏支线（5 子型）
]);
export type PlotLineFamily = z.infer<typeof plotLineFamilySchema>;

export const lineWeavingModeSchema = z.enum([
  'interleaved', // 穿插法
  'progressive', // 递进法
  'fused', // 融合法
]);
export type LineWeavingMode = z.infer<typeof lineWeavingModeSchema>;

export const sceneLineSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  topology_role: lineTopologyRoleSchema,
  // Story 1.9（叙事枚举，§3.9/§3.10）：线级叙事单元 + 收束契约（MICE）。自由值（z.string，非 closed
  // z.enum）+ co-located 词表（MICE_TYPE_VOCAB）作先验注入 story-planner，不锁死。snake_case 跟 Line
  // 约定（**非** miceType，interface-contracts 规则3 后加让步 + 1.2 phase_ref 先例）。
  // 正交区分（同一线两维度）：topology_role = 拓扑型（机械，封闭 enum，驱动 LINE_VALIDATION_PROFILE
  // 路由）vs mice_type = 叙事单元型（语义，开放 + 词表）。一机械一语义不冲突。
  // 范式判据（ADR-3 / creative-vs-mechanical）：语义型枚举值穷举归 LLM；词表是先验非门禁（§3.10）。
  // MICE 是线级收束契约（场属于线，场非叙事单元）——故挂 Line 而非 SceneNode（design D2）。
  // optional additive → 零 migration。下游：brief §6 关键剧情点（Epic 4）/ 收束检查（Epic 6 创作
  // 完整性）/ 工作台 UI（Epic 3）。
  mice_type: z.string().optional(), // 线叙事单元（世界/观念/角色/事件 + 收束契约）
  // ：网文功能分类与主线前提反哺目标节点。
  line_function: z.string().optional(),
  supplies_prerequisite_for: z.union([z.string().min(1), z.array(z.string().min(1))]).optional(),
  // ：与 mice_type / topology_role 100% 正交共存，全部 additive optional。
  line_family: plotLineFamilySchema.optional(),
  cadence_chapters: z.number().int().positive().optional(),
  weaving_mode: lineWeavingModeSchema.optional(),
  payoff_prerequisite_for_units: z.array(z.string().min(1)).optional(),
  freeform_override: z.boolean().optional(),
  intentional_variance_reason: z.string().optional(),
  thread_ref: z.string().min(1).optional(), // thread anchor (asset_ref); absent = floating line warning (1.2)
  weight: lineWeightSchema, // weight parity (1.2 warning)
  worldEventRef: z.string().min(1).optional(), // Type 2 validation anchor (1.3)
  themeRef: z.string().min(1).optional(), // Type 2 validation anchor (1.3)
  displacement: lineDisplacementSchema,
  visibility: lineVisibilitySchema,
  convergence_target: z.string().min(1).optional(), // Type 1 convergence target anchor_ref (1.3 BFS)
  phase_ref: z.string().min(1).optional(), // Story 1.2 Thread model: ref outline_v2.phases[].id (§3.8). snake_case 跟随既有 thread_ref 约定（interface-contracts 规则3 后加让步）。
  is_main_thread: z.boolean().optional(), // Story 1.2 Thread model: 主线定义阶段、其他线跨阶段（§3.8，语义校验推 1.3）
  story_time_span: z
    .object({
      start: z.number().int().nonnegative(),
      end: z.number().int().nonnegative(),
    })
    .optional(),
});

// Story 1.3 (§5 art-mode override): per-check 豁免记录，与 fieldMetadata.locked 正交
// （locked = AI 不擅改字段；art_overrides = 忽略某项校验）。零 migration（optional default []）。
// validateSceneGraph 读 art_overrides → 命中的 issue 降级为 info（不 block、仍可见）。
export const sceneArtOverrideSchema = z.object({
  check: z.string().min(1), // issue code 被豁免，如 'causal-cycle'
  scope: z.string().optional(), // 可选：限定到某 node/edge/line id；缺省 = 该 check 全豁免
  reason: z.string().optional(), // 人写的理由（Type3 林奇式故意打破因果留痕）
});

export const sceneGraphSchema = z
  .object({
    narrativeTime: sceneNarrativeTimeSchema.optional(),
    nodes: z.array(sceneNodeSchema).default([]),
    edges: z.array(sceneEdgeSchema).default([]),
    lines: z.array(sceneLineSchema).default([]),
    art_overrides: z.array(sceneArtOverrideSchema).default([]),
    version: z.number().int().nonnegative().default(0),
    updatedBy: z.enum(['user', 'agent', 'sync']).default('agent'), // aligns with relationshipGraphSchema/promiseRegistrySchema
  })
  .superRefine((graph, ctx) => {
    for (const message of sceneTimeReferenceIssues(graph))
      ctx.addIssue({ code: 'custom', message, path: ['narrativeTime'] });
  });

export type SceneNode = z.infer<typeof sceneNodeSchema>;
export type SceneEdge = z.infer<typeof sceneEdgeSchema>;
export type SceneLine = z.infer<typeof sceneLineSchema>;
export type SceneGraph = z.infer<typeof sceneGraphSchema>;
export type SceneArtOverride = z.infer<typeof sceneArtOverrideSchema>;
export type SceneNodeRole = z.infer<typeof sceneNodeRoleSchema>;
export type PresentationSpan = z.infer<typeof presentationSpanSchema>;
export type LineTopologyRole = z.infer<typeof lineTopologyRoleSchema>;
export type LineVisibility = z.infer<typeof lineVisibilitySchema>;
export type MajorTurningPoint = z.infer<typeof majorTurningPointSchema>;
export type MajorTurningPointType = z.infer<typeof majorTurningPointTypeSchema>;

// ── Story 1.3 edit-path: bounded action enum for scene_graph_update tool ──
// design §1.2 / D3. 多线图大，全量替换（outline_update 式）易丢作者手改；bounded 操作
// 可逐条 review + 可逆（§3.8「write 是 action 枚举有界操作，不摸原始图」）。LLM 提议
// actions；shell handler 经 applySceneGraphActions（scene-graph-analytics.ts）投影成完整
// graph 进 field_patch（action:'set'，data=完整 graph），与 outline_update 同形，UI
// patch-review 不变。8 ops：scene/line 各 add/update/remove + edge add/remove（edge 无
// update——边是扁平 {from,to,type}，改它 = remove+add）。
const sceneNodeActionPayloadSchema = z
  .object(patchShapeOf(sceneNodeSchema.shape))
  .required({ id: true })
  .extend({
    /** Single-line alias accepted on scene actions and normalized into `lineTags` during projection. */
    lineId: z.string().min(1).optional(),
  });
const sceneNodeUpdatePatchSchema = z.object(patchShapeOf(sceneNodeSchema.shape)).extend({
  /** Single-line alias accepted on update_scene patch and normalized into `lineTags` during projection. */
  lineId: z.string().min(1).optional(),
});

export const sceneGraphActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add_scene'), scene: sceneNodeActionPayloadSchema }),
  z.object({
    op: z.literal('update_scene'),
    scene: sceneNodeActionPayloadSchema,
    patch: sceneNodeUpdatePatchSchema.optional(),
  }),
  z.object({ op: z.literal('remove_scene'), id: z.string().min(1) }),
  z.object({
    op: z.literal('add_edge'),
    edge: z.object(patchShapeOf(sceneEdgeSchema.shape)).required({ id: true }),
  }),
  z.object({ op: z.literal('remove_edge'), id: z.string().min(1) }),
  z.object({
    op: z.literal('add_line'),
    line: z.object(patchShapeOf(sceneLineSchema.shape)).required({ id: true, name: true }),
  }),
  z.object({
    op: z.literal('update_line'),
    line: z.object(patchShapeOf(sceneLineSchema.shape)).required({ id: true }),
  }),
  z.object({ op: z.literal('remove_line'), id: z.string().min(1) }),
  // Story 1.7 (IF branch): fork-point 图操作 intent（在哪 fork + 新 branch 名）。
  // 下游拷贝集计算归纯代码 expander expandForkBranch（AGENT-001：图遍历非语义判断），
  // expander 输出 add_line/add_scene(带 origin_ref)/add_edge 批次喂 applySceneGraphActions
  // （projector 保持机械 by-id，design §6 trade-off：expander 独立 vs 入 projector 选独立）。
  // expected_downstream_consumers: 同人-1（IF 结构深化 E1 S.1.7）。
  // wiring（handler 调 expandForkBranch）随 fork UI/agent 流落地另接，1.7 仅落 schema + expander。
  z.object({
    op: z.literal('fork_branch'),
    fork_from_scene_id: z.string().min(1), // canon fork-point（须 role:'fork-point'，在 is_main_thread 线）
    branch_line_id: z.string().min(1), // 新 if-branch Line id
    branch_line_name: z.string().min(1).optional(),
  }),
]);

export type SceneGraphAction = z.infer<typeof sceneGraphActionSchema>;
