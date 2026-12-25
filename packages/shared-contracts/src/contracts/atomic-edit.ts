// ── Story 7.3 原子编辑词汇（child3 R2 / PLOTTER Table 8）──
//
// 结构修订用 5 个标准原子操作（加桥段/加悬念/加伏笔/插反转/改事件）表达，使修订结构化、可追踪。
// 范式判据（ADR-3 / .trellis/spec/core/creative-vs-mechanical.md）：
//   - 原子操作**执行**（图操作展开 + 约束校验）= 纯代码（expandAtomicEditOp / validateAtomicEditOps）；
//   - 编辑**提议**（哪个 issue 用哪个操作 + 目标参数 + 创作判断）= LLM Director（director-agent.yaml 重规划段）。
// 纯代码只做机械展开 + 图约束校验（DAG/reachability/dangling），**绝不判**「这个反转/桥段合理吗」——归 Director。
//
// 🔑 设计决断（code reality 驱动，design §1）：
//   5 操作是 schema 层**复合宏**，expander 展开成既有 SceneGraphAction/PromiseAction bounded primitives，
//   喂既有 applySceneGraphActions/applyPromiseActions（projector 零改）→ 既有 handler 落地（零新 IPC/写工具）。
//   完全 mirror Story 1.7 expandForkBranch（图操作 intent → 纯代码 expander → bounded actions 批次）。
//
// 5 操作改**结构化数据**（scene_graph / promise_registry 创作字段），**不改正文 prose**。
// prose 重生成 + isomorphic-git 落地 + 护栏联动 = Story 7.4 范围（design §5）。

import { z } from 'zod';
import type { PromiseAction } from './creativeFields/promiseActions';
import type { PromiseRegistry } from './creativeFields/promiseRegistry';
import type { SceneGraph, SceneGraphAction } from './creativeFields/sceneGraph';
import { promiseActionSchema } from './creativeFields/promiseActions';
import { promiseBeatKindSchema, promiseRegistrySchema } from './creativeFields/promiseRegistry';
import {
  sceneGraphActionSchema,
  sceneGraphSchema,
  sceneNodeSchema,
} from './creativeFields/sceneGraph';
import {
  applySceneGraphActions,
  validateSceneGraph,
  type SceneGraphIssue,
} from './scene-graph-analytics';
import { patchShapeOf } from './creativeFields/fieldMetadata';

// ── 共用 partial shape（复用既有 schema，保持 single source of truth）──
//
// sceneNodeSchema 的写入 partial：id 必填（语义命名），其余 optional。直接复用既有 sceneNodeSchema
// （export const，creative-fields:1489），与 sceneGraphActionSchema add_scene/update_scene 分支同形
// （patchShapeOf(sceneNodeSchema.shape).required({ id: true })）。零重复声明。
// patchShapeOf（非 .partial()）：zod 4 下 .partial() 会物化字段内层 default（缺键被填
// []/枚举初值），partial 写入语义要求「未提供 = 不改」——见 creative-fields 同名注释。
const sceneNodeWritePartial = z.object(patchShapeOf(sceneNodeSchema.shape)).required({ id: true });

// ── 5 原子操作 schema（discriminated union by `op`）──
//
// 每 op 的 params 来自 PLOTTER Table 8（planning-graph-emotion design §2.2:226-230）+ design §2 创作语义。
// 字段语义（非机械结构）由 LLM Director 定（哪个节点、埋在哪场、桥段内容），expander 只机械展开。

/** 反转前有效前置伏笔硬锁下限（Wave 8 V3：没有 >=2 处前置铺垫的反转视为机械降神）。 */
export const MIN_TWIST_PRIOR_FORESHADOWS = 2;

/** 需要联动校验伪装人物（⑥伪装人物）的反转机制子集（Wave 8 V3）。 */
export const DISGUISER_REQUIRED_TWIST_MECHANISMS = [
  '伪装跳反',
  '立场翻转',
  '身份掉马',
  '替罪换人',
  '人物反差·目的转折',
] as const;

/** 不足 2 处前置伏笔时允许声明的两条合法纯结构补救策略。 */
export const twistRemediationStrategySchema = z.enum([
  'retroactive_mortise',
  'deferred_plant_bridge',
]);
export type TwistRemediationStrategy = z.infer<typeof twistRemediationStrategySchema>;

/** 插反转原子操作（具名导出，Wave 8 V3 增补严格可选反转公平性/伪装者/补救字段，100% 向后兼容老调用）。 */
export const insertTwistOpSchema = z.object({
  op: z.literal('insert_twist'),
  afterSceneId: z.string().min(1),
  twistScene: sceneNodeWritePartial,
  rewireEdgesTo: z.array(z.string().min(1)).default([]),
  /** 可选：反转机制类型（先验词表 TWIST_MECHANISM_VOCAB 或 伪装跳反/立场翻转/身份掉马/替罪换人）。 */
  twistMechanism: z.string().min(1).optional(),
  /** 可选：关联伪装者角色资产卡 ID（触发 functionalRole='伪装人物' 联动核验，并在展开时合入 twistScene.assetRefs）。 */
  disguiserAssetId: z.string().min(1).optional(),
  /** 可选：已埋前置伏笔引用（promise_registry.promises[].id / 同批 add_foreshadow id / 前序场次 id，去重计数）。 */
  priorForeshadowRefs: z.array(z.string().min(1)).optional(),
  /** 可选：前置伏笔不足 2 处时显式声明的合法自动补救策略（retroactive_mortise 逆向接榫 / deferred_plant_bridge 延迟桥接）。 */
  remediationStrategy: twistRemediationStrategySchema.optional(),
  /** 可选：显式开启 V3 反转公平性检核（即使未填 twistMechanism）。 */
  enforceFairness: z.boolean().optional(),
});
export type InsertTwistOp = z.infer<typeof insertTwistOpSchema>;

const _atomicEditOpSchemaRaw = z.discriminatedUnion('op', [
  // 加桥段（修断裂）：A 线到 B 线中间断了，补一个桥节点 + 因果边连上。最常用叙事完整性修复。
  z.object({
    op: z.literal('add_plot_bridge'),
    between: z.object({
      fromSceneId: z.string().min(1),
      toSceneId: z.string().min(1),
    }),
    bridgeScene: sceneNodeWritePartial,
    causality: z.enum(['forward', 'flashback']).optional(),
  }),
  // 加悬念线索：某段太平，插一个悬而未决的线索钩子。SUSPENSE 边入因果 DAG。
  z.object({
    op: z.literal('add_suspense'),
    atSceneId: z.string().min(1),
    suspenseScene: sceneNodeWritePartial.optional(),
    resolveTowardsSceneId: z.string().min(1),
  }),
  // 加伏笔：后面有兑现但前面没埋。补一条 Promise + plant beat 在前场景。promise ledger（6.5）头号用例。
  z.object({
    op: z.literal('add_foreshadow'),
    promise: z.object({
      id: z.string().min(1),
      title: z.string().min(1).max(200),
      summary: z.string().min(1),
      payoffExpectation: z.string().optional(),
      category: z.string().min(1).optional(),
      importance: z.number().min(0).max(1).optional(),
      deadlineEpisodeId: z.string().min(1).optional(),
    }),
    plantBeatSceneId: z.string().min(1),
    payoffBeatSceneId: z.string().min(1),
    // CR-002：plant==payoff 同场碰撞在 schema 顶层 refine 检（见 atomicEditOpSchema 顶层 refine，非 member 层——
    // member 层 .refine 返 ZodEffects 破 discriminatedUnion 推断 → expandAtomicEditOp switch 失穷尽性）。
  }),
  // 插反转：太平直没转折，在某节点后插反转节点 + 改后续因果指向。第二幕转折/中点反转常用。
  insertTwistOpSchema,
  // 改现有事件：节点动机弱/关系不合理（Reader-Audit Motive-Weak）。改语义字段，不删不增节点。最外科手术。
  z.object({
    op: z.literal('revise_event'),
    sceneId: z.string().min(1),
    patch: sceneNodeWritePartial,
  }),
]);
// CR-002：顶层 refine 检 add_foreshadow plant≠payoff（member 层 .refine 会破 discriminatedUnion 推断，
// 致 expandAtomicEditOp switch 失穷尽性——顶层 refine 不改 z.infer 类型，保 switch 穷尽）。
// plant==payoff 同场时两 beat 同 `${promiseId}::${sceneRef}` 自然键（creative-fields.ts:581 normalizeBeat），
// upsertBeat 全量覆盖 → plant 被 payoff 覆盖，Promise 瞬间 paid_off、plant 丢失。创作上埋即兑现=没埋。
export const atomicEditOpSchema = _atomicEditOpSchemaRaw.refine(
  (op) => op.op !== 'add_foreshadow' || op.plantBeatSceneId !== op.payoffBeatSceneId,
  {
    message:
      'add_foreshadow: plantBeatSceneId 与 payoffBeatSceneId 不能同场（同场则 plant 被 payoff 自然键覆盖，Promise 瞬间 paid_off）',
    path: ['payoffBeatSceneId'],
  },
);
export type AtomicEditOp = z.infer<typeof atomicEditOpSchema>;

// ── AtomicEditProposal（Director 输出契约）──
//
// Director 对 Reader-Audit findings 产提议：用哪个 op + 目标参数 + 来源 issue 关联 + 创作理由 + 预期效果。
// sourceIssueRef / rationale / predictedEffect 是创作语义说明（归 LLM），expander/validator 不消费它们。

export const atomicEditProposalSchema = z.object({
  op: atomicEditOpSchema,
  /** 关联的 Reader-Audit finding（issue id / 维度/类型描述），审计追溯用。optional——人直接提议时无。 */
  sourceIssueRef: z.string().min(1).optional(),
  /** 创作理由：为什么这个 issue 该用这个操作（LLM 创作判断说明）。 */
  rationale: z.string().min(1),
  /** 预期效果：操作后叙事结构预期改善（LLM 预判，供人审参考）。optional。 */
  predictedEffect: z.string().min(1).optional(),
});
export type AtomicEditProposal = z.infer<typeof atomicEditProposalSchema>;

// ── expandAtomicEditOp（纯代码 expander，mirror expandForkBranch）──
//
// 图操作 intent（AtomicEditOp）→ 既有 SceneGraphAction[] / PromiseAction[] 批次。
// 纯函数零副作用零语义判断（AGENT-001）：只机械生成 id / 连边 / rewire，不判「这个桥合理吗」。
// 边 id 用确定性命名（`${op}:${from}:${to}` 类），projector by-id 幂等（重复提议不重复落）。

/** expander 输出：graph 边与 promise 边分离（两套既有 projector 各自吃）。 */
export interface AtomicEditExpansion {
  sceneGraphActions: SceneGraphAction[];
  promiseActions: PromiseAction[];
}

/** 反转伪装者校验用角色资产卡最小兼容形态（结构兼容 character AssetCard，避免紧耦合）。 */
export interface CharacterCardForTwistAudit {
  id: string;
  type?: string;
  name?: string;
  basics?: {
    functionalRole?: string;
  } | null;
  personality?: {
    surface?: string;
    innerTruth?: string;
  } | null;
}

/** 既有 scene_graph 读上下文（查 dangling ref / rewire 目标存在性 / 既有边 + Wave 8 V3 反转公平性可选查表）。 */
export interface ExpandContext {
  sceneGraph: SceneGraph;
  /** 可选：既有伏笔/承诺账本（供 insert_twist 核验早于 afterSceneId 的前置 plant 伏笔）。 */
  promiseRegistry?: PromiseRegistry | null;
  /** 可选：角色资产卡查表（供伪装掉马类反转核验 functionalRole 是否包含 '伪装人物'）。 */
  assetCards?: readonly CharacterCardForTwistAudit[] | null;
  /** 可选：上下文级显式开启 V3 反转公平性检核（默认仅当 op 携带 V3 参数或 enforceFairness 时触发，100% 兼容老调用）。 */
  enforceTwistFairness?: boolean;
  /** 可选：调用通道（'director' 默认严格阻断缺伏笔且无补救的 V3 反转；'author' 宽待人类降级为 warning）。 */
  channel?: 'director' | 'author';
  /** 可选：自由破格 / 刻意为之豁免（降级为 warning，绝不卡死作者）。 */
  freeformOverride?: boolean;
  intentionalVarianceReason?: string | null;
}

/** 生成确定性 edge id（projector by-id 幂等，重复提议同 op 同端点 = 覆盖非重复追加）。 */
function edgeId(kind: string, from: string, to: string): string {
  return `${kind}:${from}->${to}`;
}

/**
 * 把一个 AtomicEditOp 机械展开成既有 bounded actions 批次（design §2）。
 *
 * - add_plot_bridge：add_scene(桥) + add_edge(CAUSAL from→桥) + add_edge(CAUSAL 桥→to)。
 *   flashback 时 bridge.storyTime 语义由 LLM 定（expander 不碰 storyTime 排序——归校验/writer）。
 * - add_suspense：可选 add_scene(钩子) + add_edge(SUSPENSE at→resolve)。钩子可挂既有场（suspenseScene 缺省）。
 * - add_foreshadow：add_promise(promise + firstBeat kind=plant) + add_beat(kind=payoff)。
 *   beat id 缺省——projector 按 (promiseId, sceneRef) 自然键生成（applyPromiseActions 既有）。
 * - insert_twist：add_scene(twistScene outcomeType=反转) + add_edge(CAUSAL after→twist) +
 *   rewire：remove 既有 afterScene→下游 CAUSAL 直边 + add_edge(CAUSAL twist→下游)。
 *   rewire 只动 CAUSAL 直边（from===afterSceneId 的），SUSPENSE/其他边不动（反转改因果不改悬念指向）。
 * - revise_event：update_scene(sceneId + patch)。
 *
 * 不做校验（校验归 validateAtomicEditOps）；不判目标节点是否存在（校验层报 dangling）。
 */
export function expandAtomicEditOp(op: AtomicEditOp, _ctx: ExpandContext): AtomicEditExpansion {
  switch (op.op) {
    case 'add_plot_bridge': {
      const bridgeId = op.bridgeScene.id;
      const edgeType = 'CAUSAL' as const;
      return {
        sceneGraphActions: [
          { op: 'add_scene', scene: op.bridgeScene },
          {
            op: 'add_edge',
            edge: {
              id: edgeId('bridge-in', op.between.fromSceneId, bridgeId),
              from: op.between.fromSceneId,
              to: bridgeId,
              type: edgeType,
            },
          },
          {
            op: 'add_edge',
            edge: {
              id: edgeId('bridge-out', bridgeId, op.between.toSceneId),
              from: bridgeId,
              to: op.between.toSceneId,
              type: edgeType,
            },
          },
        ],
        promiseActions: [],
      };
    }
    case 'add_suspense': {
      const sceneGraphActions: SceneGraphAction[] = [];
      if (op.suspenseScene) {
        sceneGraphActions.push({ op: 'add_scene', scene: op.suspenseScene });
        // CR-001：钩子场须连进因果链——补 atSceneId→suspenseScene 边（CAUSAL），否则钩子场作为孤立节点进图。
        // 悬念指向边（hook→resolve）仍发 SUSPENSE。无此边时 atSceneId 字段对图零影响（既有 bug）。
        sceneGraphActions.push({
          op: 'add_edge',
          edge: {
            id: edgeId('suspense-attach', op.atSceneId, op.suspenseScene.id),
            from: op.atSceneId,
            to: op.suspenseScene.id,
            type: 'CAUSAL' as const,
          },
        });
        sceneGraphActions.push({
          op: 'add_edge',
          edge: {
            id: edgeId('suspense', op.suspenseScene.id, op.resolveTowardsSceneId),
            from: op.suspenseScene.id,
            to: op.resolveTowardsSceneId,
            type: 'SUSPENSE',
          },
        });
      } else {
        // 无独立钩子场：悬念边直接挂既有 atScene。
        sceneGraphActions.push({
          op: 'add_edge',
          edge: {
            id: edgeId('suspense', op.atSceneId, op.resolveTowardsSceneId),
            from: op.atSceneId,
            to: op.resolveTowardsSceneId,
            type: 'SUSPENSE',
          },
        });
      }
      return { sceneGraphActions, promiseActions: [] };
    }
    case 'add_foreshadow': {
      return {
        sceneGraphActions: [],
        promiseActions: [
          {
            type: 'add_promise',
            promise: op.promise,
            firstBeat: { kind: 'plant', promiseId: op.promise.id, sceneRef: op.plantBeatSceneId },
          },
          {
            type: 'add_beat',
            beat: { kind: 'payoff', promiseId: op.promise.id, sceneRef: op.payoffBeatSceneId },
          },
        ],
      };
    }
    case 'insert_twist': {
      const twistId = op.twistScene.id;
      // Wave 8 V3：若携带 disguiserAssetId，自动去重合入 twistScene.assetRefs，便于涟漪诊断与认知图谱反查。
      const mergedAssetRefs = op.disguiserAssetId
        ? Array.from(new Set([...(op.twistScene.assetRefs ?? []), op.disguiserAssetId]))
        : op.twistScene.assetRefs;
      const sceneGraphActions: SceneGraphAction[] = [
        // 反转节点：outcomeType=反转（1.9 开放语义枚举，LLM 可超词表）。
        {
          op: 'add_scene',
          scene: {
            ...op.twistScene,
            outcomeType: op.twistScene.outcomeType ?? '反转',
            ...(mergedAssetRefs !== undefined ? { assetRefs: mergedAssetRefs } : {}),
          },
        },
        {
          op: 'add_edge',
          edge: {
            id: edgeId('twist-in', op.afterSceneId, twistId),
            from: op.afterSceneId,
            to: twistId,
            type: 'CAUSAL' as const,
          },
        },
      ];
      // rewire：既有 afterScene→下游 CAUSAL 直边 remove（反转改因果指向），twist→下游 add。
      // 下游 id 来自 rewireEdgesTo（LLM 定哪些下游因果改道）；既有边查 ctx.sceneGraph（纯代码图遍历）。
      // CR-006：dedup rewireEdgesTo——`['s2','s2']` 否则产重复 remove/add（projector 幂等图不变但 action 列表污染）。
      const seenDownstream = new Set<string>();
      for (const downstreamId of op.rewireEdgesTo) {
        if (seenDownstream.has(downstreamId)) continue;
        seenDownstream.add(downstreamId);
        // remove afterScene→downstream 的既有 CAUSAL 直边（若存在；不存在幂等跳过）。
        for (const e of _ctx.sceneGraph.edges) {
          if (e.from === op.afterSceneId && e.to === downstreamId && e.type === 'CAUSAL') {
            sceneGraphActions.push({ op: 'remove_edge', id: e.id });
          }
        }
        sceneGraphActions.push({
          op: 'add_edge',
          edge: {
            id: edgeId('twist-out', twistId, downstreamId),
            from: twistId,
            to: downstreamId,
            type: 'CAUSAL' as const,
          },
        });
      }
      return { sceneGraphActions, promiseActions: [] };
    }
    case 'revise_event': {
      return {
        sceneGraphActions: [{ op: 'update_scene', scene: { ...op.patch, id: op.sceneId } }],
        promiseActions: [],
      };
    }
  }
}

// ── validateAtomicEditOps（纯代码校验，复用既有 validateSceneGraph + diff）──
//
// 两道校验（design §3）：
// 1. 展开后跑既有 validateSceneGraph（projected graph）—— DAG/reachability/mesh/IF/dangling 全检。
// 2. diff 校验（新薄层）：对比展开前后 issue 列表——要求「不引入新 error 级 issue」。
//    art_overrides 可显式豁免某 check（既有机制，Type3 林奇式故意打破因果留痕）。
//
// 注意：add_foreshadow 改 promise_registry（非 scene_graph），scene_graph validator 不覆盖——
// CR-008（7.4 DEFER 补）：validatePromiseActions 加 promise 形态/碰撞校验（duplicate promiseId /
// dangling beat sceneRef），mirror scene graph 校验复用哲学。beat sceneRef 锚定检查用 projected graph
// （含批次创建场，batch-aware）。promise 链完整性（派生态机）仍靠既有 resolvePromiseFulfillment + applyPromiseActions
// 内 sync，CR-008 不重造（只加批次级结构校验）。

/** 反转前置伏笔不足时的纯结构自动补救策略选项（逆向接榫 / 延迟桥接）。 */
export interface TwistRemediationOption {
  strategy: TwistRemediationStrategy;
  label: string;
  description: string;
  /** retroactive_mortise：按同角色/物品优先 + 时序靠前扫描出的可榫接前序场次 ID。 */
  candidateSceneIds?: string[];
  /** retroactive_mortise：其中因共享角色/物品 assetRefs 直接命中的前序场次 ID。 */
  matchedByAssetSceneIds?: string[];
  /** deferred_plant_bridge：建议在 afterSceneId 之前桥接插入埋线场的目标锚点。 */
  bridgeBeforeSceneId?: string;
  /** deferred_plant_bridge：afterSceneId 的既有前驱场次 ID（供 add_plot_bridge.between.fromSceneId 参考）。 */
  bridgeFromSceneIds?: string[];
  /** 还需补足的前置伏笔条数。 */
  neededForeshadowCount: number;
}

/** 单条 insert_twist 的 V3 反转公平性与伪装者校验诊断详情（纯结构，绝不篡改角色设定）。 */
export interface TwistFairnessDiagnostic {
  twistSceneId: string;
  afterSceneId: string;
  twistMechanism?: string;
  disguiserAssetId?: string;
  /** 去重后严格早于 afterSceneId 的有效前置伏笔 ID 列表。 */
  validPriorForeshadowIds: string[];
  /** 未早于 afterSceneId 或无法解析的前置伏笔引用。 */
  invalidPriorForeshadowRefs: string[];
  requiredForeshadowCount: number;
  foreshadowDeficit: number;
  remediationStrategy?: TwistRemediationStrategy;
  /** 当有效前置伏笔 < 2 时附带的两条合法纯结构补救策略。 */
  remediationOptions: TwistRemediationOption[];
  /** 伪装掉马类反转的角色卡 functionalRole='伪装人物' 联动核验结果。 */
  disguiserCheck: {
    required: boolean;
    status:
      | 'not_applicable'
      | 'valid'
      | 'missing_disguiser_ref'
      | 'card_not_found'
      | 'missing_functional_role'
      | 'cards_not_provided';
    currentFunctionalRole?: string;
    suggestedFunctionalRole?: '伪装人物';
    suggestion?: string;
  };
}

export interface AtomicEditValidation {
  valid: boolean;
  /** 展开后新引入的 issue（展开后有、展开前无）。warning/error 都列，供人审/Director 参考。 */
  newIssues: SceneGraphIssue[];
  /** 新引入的 error 级 issue（阻断落地）。art_override 未豁免的。 */
  blockingIssues: SceneGraphIssue[];
  /** Wave 8 V3：触发公平性校验的 insert_twist 纯结构诊断列表（未触发时省略，100% 兼容老调用）。 */
  twistDiagnostics?: TwistFairnessDiagnostic[];
}

/** issue 标识（code + severity + targets.id 排序）用于 diff 前后（同 code 同 severity 同 targets = 同 issue）。
 *  CR-003：含 severity——否则 before 有 warning 级 issue、expansion 引入 error 级同 code 同 targets 时，
 *  被 beforeKeys 吞掉 → blockingIssues 漏报 → valid 假阴（漏 canon cycle）。severity 是 issue 身份一部分。 */
function issueKey(issue: SceneGraphIssue): string {
  const targets = [...issue.targets]
    .map((t) => `${t.kind}:${t.id}`)
    .sort()
    .join(',');
  return `${issue.severity}|${issue.code}|${targets}`;
}

/**
 * 校验一组 AtomicEditOp 展开后是否引入图约束违规（design §3 + Wave 8 V3 反转双伏笔与伪装者硬锁）。
 *
 * 算法：
 * 1. 展开 ops → sceneGraphActions（promise_actions 收集供 CR-008 与反转伏笔联检）。
 * 2. projected = applySceneGraphActions(currentGraph, sceneGraphActions)。
 * 3. beforeIssues = validateSceneGraph(currentGraph)；afterIssues = validateSceneGraph(projected)。
 * 4. newIssues = afterIssues 中 beforeIssues 没有的（key diff）。
 * 5. promiseIssues = validatePromiseActions(allPromiseActions, projected) 合入 newIssues。
 * 6. twistCheck = validateInsertTwistFairness(ops, projected, ctx)（仅对带 V3 字段/enforceFairness 或开启严格上下文的 insert_twist 生效）。
 * 7. blockingIssues = newIssues 中 severity==='error' 的（art_override 已在 validateSceneGraph 内降级）。
 *
 * valid = blockingIssues.length === 0。warning 级 newIssues 不阻断（供参考，mirror 既有 art_overrides 软降级哲学）。
 *
 * 失败处置（design §3，mirror 7.2 hard-violation）：blocking → Director 重提议 OR 人审改 OR art_override 豁免。
 * **不静默落地**（落地公理延伸：校验失败不悄悄改图）。
 */
export function validateAtomicEditOps(
  ops: AtomicEditOp[],
  ctx: ExpandContext,
): AtomicEditValidation {
  // 展开（promise_actions 收集入 allPromiseActions，CR-008 promise 校验消费）。
  const allSceneGraphActions: SceneGraphAction[] = [];
  const allPromiseActions: PromiseAction[] = [];
  for (const op of ops) {
    const expansion = expandAtomicEditOp(op, ctx);
    allSceneGraphActions.push(...expansion.sceneGraphActions);
    allPromiseActions.push(...expansion.promiseActions);
  }

  const projected = applySceneGraphActions(ctx.sceneGraph, allSceneGraphActions);

  const beforeIssues = validateSceneGraph(ctx.sceneGraph);
  const afterIssues = validateSceneGraph(projected);

  const beforeKeys = new Set(beforeIssues.map(issueKey));
  const newIssues = afterIssues.filter((i) => !beforeKeys.has(issueKey(i)));
  // CR-008（7.3 DEFER 补，design §5）：promise-only 批次校验（add_foreshadow 只产 promiseActions，
  // graph validator 不覆盖）。promise issues 全是批次新引入（before 无 promise 校验），合入 newIssues。
  // projected graph 含批次创建的新场（applySceneGraphActions 已应用），故 beat sceneRef 锚批次内
  // add_plot_bridge 创的场不会被误报（batch-aware，同 CR-009）。
  const promiseIssues = validatePromiseActions(allPromiseActions, projected);
  newIssues.push(...promiseIssues);

  // Wave 8 V3：反转 × 伪装者 × >=2 前置伏笔纯结构校验（老调用无 V3 字段且未开启上下文严格校验时完全跳过，100% 向后兼容）。
  const { issues: twistIssues, diagnostics: twistDiagnostics } = validateInsertTwistFairness(
    ops,
    projected,
    ctx,
  );
  newIssues.push(...twistIssues);

  const blockingIssues = newIssues.filter((i) => i.severity === 'error');

  return {
    valid: blockingIssues.length === 0,
    newIssues,
    blockingIssues,
    ...(twistDiagnostics.length > 0 ? { twistDiagnostics } : {}),
  };
}

// ── Wave 8 V3：insert_twist 反转×伪装者×≥2 前置伏笔纯结构校验（严格 ADR-3）──

function isDisguiserRequiredMechanism(mechanism: string | undefined): boolean {
  if (!mechanism) return false;
  const trimmed = mechanism.trim();
  if (!trimmed) return false;
  return DISGUISER_REQUIRED_TWIST_MECHANISMS.some((m) => trimmed === m || trimmed.includes(m));
}

/** 构建无环安全的双向邻接表（仅 CAUSAL + SUSPENSE 前向边）。 */
function buildForwardAndReverseAdjacency(graph: SceneGraph): {
  forward: Map<string, string[]>;
  reverse: Map<string, string[]>;
} {
  const forward = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  for (const n of graph.nodes) {
    forward.set(n.id, []);
    reverse.set(n.id, []);
  }
  for (const e of graph.edges) {
    if (e.type !== 'CAUSAL' && e.type !== 'SUSPENSE') continue;
    if (!forward.has(e.from)) forward.set(e.from, []);
    if (!reverse.has(e.to)) reverse.set(e.to, []);
    forward.get(e.from)!.push(e.to);
    reverse.get(e.to)!.push(e.from);
  }
  return { forward, reverse };
}

function collectReachable(startId: string, adj: ReadonlyMap<string, string[]>): Set<string> {
  const visited = new Set<string>();
  const queue: string[] = [...(adj.get(startId) ?? [])];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur === startId || visited.has(cur)) continue;
    visited.add(cur);
    for (const nxt of adj.get(cur) ?? []) {
      if (!visited.has(nxt)) queue.push(nxt);
    }
  }
  return visited;
}

/**
 * 纯结构时序判定：candidateSceneId 是否严格早于 afterSceneId。
 *
 * 判定顺序（100% 确定性）：
 * 1. 同场（candidateSceneId === afterSceneId）→ false；
 * 2. DAG 可达性：candidate 能沿前向边到达 after（且非反向可达闭环）→ true；after 能到达 candidate → false；
 * 3. 无直接因果路径时（如平行线），按 presentationOrder (chapter, pos) 严格小于比较；
 * 4. 展示序相同时，按 storyTime 严格小于比较。
 */
function isSceneStrictlyPriorTo(
  candidateSceneId: string,
  afterSceneId: string,
  nodeById: ReadonlyMap<string, SceneGraph['nodes'][number]>,
  ancestorsOfAfter: ReadonlySet<string>,
  descendantsOfAfter: ReadonlySet<string>,
): boolean {
  if (candidateSceneId === afterSceneId) return false;
  const cand = nodeById.get(candidateSceneId);
  const after = nodeById.get(afterSceneId);
  if (!cand || !after) return false;

  const isAncestor = ancestorsOfAfter.has(candidateSceneId);
  const isDescendant = descendantsOfAfter.has(candidateSceneId);
  if (isAncestor && !isDescendant) return true;
  if (isDescendant && !isAncestor) return false;

  const cChap = cand.presentationOrder?.chapter ?? 0;
  const aChap = after.presentationOrder?.chapter ?? 0;
  if (cChap !== aChap) return cChap < aChap;

  const cPos = cand.presentationOrder?.pos ?? 0;
  const aPos = after.presentationOrder?.pos ?? 0;
  if (cPos !== aPos) return cPos < aPos;

  const cTime = cand.storyTime ?? 0;
  const aTime = after.storyTime ?? 0;
  if (cTime !== aTime) return cTime < aTime;

  return false;
}

function validateInsertTwistFairness(
  ops: readonly AtomicEditOp[],
  projected: SceneGraph,
  ctx: ExpandContext,
): { issues: SceneGraphIssue[]; diagnostics: TwistFairnessDiagnostic[] } {
  const twistOps = ops.filter((o): o is InsertTwistOp => o.op === 'insert_twist');
  if (twistOps.length === 0) return { issues: [], diagnostics: [] };

  const activeTwists = twistOps.filter((op) =>
    Boolean(
      ctx.enforceTwistFairness ||
        op.enforceFairness ||
        op.twistMechanism ||
        op.disguiserAssetId ||
        op.priorForeshadowRefs !== undefined ||
        op.remediationStrategy,
    ),
  );
  if (activeTwists.length === 0) return { issues: [], diagnostics: [] };

  const issues: SceneGraphIssue[] = [];
  const diagnostics: TwistFairnessDiagnostic[] = [];

  const nodeById = new Map(projected.nodes.map((n) => [n.id, n]));
  const { forward, reverse } = buildForwardAndReverseAdjacency(projected);

  const sameBatchForeshadowById = new Map<
    string,
    Extract<AtomicEditOp, { op: 'add_foreshadow' }>
  >();
  const sameBatchForeshadows: Array<Extract<AtomicEditOp, { op: 'add_foreshadow' }>> = [];
  for (const op of ops) {
    if (op.op === 'add_foreshadow') {
      sameBatchForeshadowById.set(op.promise.id, op);
      sameBatchForeshadows.push(op);
    }
  }

  const hasRegistry = ctx.promiseRegistry !== undefined && ctx.promiseRegistry !== null;
  const registryPromisesById = new Map<string, PromiseRegistry['promises'][number]>();
  const registryBeatsByPromise = new Map<string, PromiseRegistry['beats']>();
  if (hasRegistry) {
    for (const p of ctx.promiseRegistry!.promises ?? []) {
      registryPromisesById.set(p.id, p);
    }
    for (const b of ctx.promiseRegistry!.beats ?? []) {
      const list = registryBeatsByPromise.get(b.promiseId);
      if (list) list.push(b);
      else registryBeatsByPromise.set(b.promiseId, [b]);
    }
  }

  const isSoftDowngrade =
    ctx.channel === 'author' ||
    ctx.freeformOverride === true ||
    (typeof ctx.intentionalVarianceReason === 'string' &&
      ctx.intentionalVarianceReason.trim().length > 0);

  for (const op of activeTwists) {
    const twistSceneId = op.twistScene.id;
    const afterSceneId = op.afterSceneId;
    const ancestorsOfAfter = collectReachable(afterSceneId, reverse);
    const descendantsOfAfter = collectReachable(afterSceneId, forward);

    const isPrior = (sceneId: string): boolean =>
      isSceneStrictlyPriorTo(sceneId, afterSceneId, nodeById, ancestorsOfAfter, descendantsOfAfter);

    const validIds = new Set<string>();
    const invalidRefs = new Set<string>();

    // 来源 1：显式 priorForeshadowRefs（去重 + 严格早于 afterSceneId 校验）
    for (const rawRef of op.priorForeshadowRefs ?? []) {
      const ref = rawRef.trim();
      if (!ref) continue;

      const batchForeshadow = sameBatchForeshadowById.get(ref);
      if (batchForeshadow) {
        if (isPrior(batchForeshadow.plantBeatSceneId)) {
          validIds.add(ref);
        } else {
          invalidRefs.add(ref);
        }
        continue;
      }

      if (hasRegistry) {
        if (registryPromisesById.has(ref)) {
          const ownBeats = registryBeatsByPromise.get(ref) ?? [];
          const hasPriorPlant = ownBeats.some((b) => b.kind === 'plant' && isPrior(b.sceneRef));
          if (hasPriorPlant) validIds.add(ref);
          else invalidRefs.add(ref);
        } else if (nodeById.has(ref)) {
          if (isPrior(ref)) validIds.add(ref);
          else invalidRefs.add(ref);
        } else {
          invalidRefs.add(ref);
        }
      } else if (nodeById.has(ref)) {
        if (isPrior(ref)) validIds.add(ref);
        else invalidRefs.add(ref);
      } else {
        // 未传 promiseRegistry 时，非场次 ID 视为外部声明伏笔 ID（仍严格去重并受 >=2 约束）
        validIds.add(ref);
      }
    }

    // 来源 2：同批 add_foreshadow（payoffBeatSceneId === twistScene.id 且 plantBeatSceneId 严格早于 afterSceneId）
    for (const f of sameBatchForeshadows) {
      if (f.payoffBeatSceneId === twistSceneId && isPrior(f.plantBeatSceneId)) {
        validIds.add(f.promise.id);
        invalidRefs.delete(f.promise.id);
      }
    }

    // 来源 3：既有 promiseRegistry 中已关联该反转场 payoff 且含早于 afterSceneId 的 plant beat
    if (hasRegistry) {
      for (const p of ctx.promiseRegistry!.promises ?? []) {
        const ownBeats = registryBeatsByPromise.get(p.id) ?? [];
        const targetsTwist = ownBeats.some(
          (b) => b.kind === 'payoff' && b.sceneRef === twistSceneId,
        );
        if (!targetsTwist) continue;
        const hasPriorPlant = ownBeats.some((b) => b.kind === 'plant' && isPrior(b.sceneRef));
        if (hasPriorPlant) {
          validIds.add(p.id);
          invalidRefs.delete(p.id);
        }
      }
    }

    // 来源 4：图内既有前序 SUSPENSE 指向该反转场（不与已计入的同名场次重复计数）
    for (const e of projected.edges) {
      if (e.type === 'SUSPENSE' && e.to === twistSceneId && isPrior(e.from)) {
        if (!validIds.has(e.from)) {
          validIds.add(`suspense:${e.from}`);
        }
      }
    }

    const validPriorForeshadowIds = Array.from(validIds);
    const invalidPriorForeshadowRefs = Array.from(invalidRefs);
    const foreshadowDeficit = Math.max(
      0,
      MIN_TWIST_PRIOR_FORESHADOWS - validPriorForeshadowIds.length,
    );
    const remediationOptions: TwistRemediationOption[] = [];

    if (foreshadowDeficit > 0) {
      // 策略 A：retroactive_mortise（扫描同角色/同物品前序场次可榫接点）
      const targetAssets = new Set<string>();
      if (op.disguiserAssetId) targetAssets.add(op.disguiserAssetId);
      for (const ref of op.twistScene.assetRefs ?? []) {
        if (typeof ref === 'string' && ref.trim()) targetAssets.add(ref.trim());
      }
      const twistLines = new Set(op.twistScene.lineTags ?? []);

      const priorNodes = projected.nodes
        .filter((n) => n.id !== twistSceneId && isPrior(n.id))
        .sort((a, b) => {
          const ca = a.presentationOrder?.chapter ?? 0;
          const cb = b.presentationOrder?.chapter ?? 0;
          if (ca !== cb) return ca - cb;
          const pa = a.presentationOrder?.pos ?? 0;
          const pb = b.presentationOrder?.pos ?? 0;
          if (pa !== pb) return pa - pb;
          if (a.storyTime !== b.storyTime) return a.storyTime - b.storyTime;
          return a.id.localeCompare(b.id);
        });

      const matchedByAssetNodes =
        targetAssets.size > 0
          ? priorNodes.filter(
              (n) => Array.isArray(n.assetRefs) && n.assetRefs.some((r) => targetAssets.has(r)),
            )
          : [];
      const matchedByAssetSet = new Set(matchedByAssetNodes.map((n) => n.id));
      const sameLineOtherNodes = priorNodes.filter(
        (n) => !matchedByAssetSet.has(n.id) && n.lineTags.some((t) => twistLines.has(t)),
      );
      const sameLineSet = new Set(sameLineOtherNodes.map((n) => n.id));
      const fallbackPriorNodes = priorNodes.filter(
        (n) => !matchedByAssetSet.has(n.id) && !sameLineSet.has(n.id),
      );

      const orderedCandidates = [
        ...matchedByAssetNodes,
        ...sameLineOtherNodes,
        ...fallbackPriorNodes,
      ];
      const candidateSceneIds = orderedCandidates
        .slice(0, Math.max(MIN_TWIST_PRIOR_FORESHADOWS, foreshadowDeficit))
        .map((n) => n.id);
      const matchedByAssetSceneIds = matchedByAssetNodes
        .slice(0, Math.max(MIN_TWIST_PRIOR_FORESHADOWS, foreshadowDeficit))
        .map((n) => n.id);

      remediationOptions.push({
        strategy: 'retroactive_mortise',
        label: '逆向接榫（retroactive_mortise）',
        description:
          candidateSceneIds.length > 0
            ? `在前序既有场次（${candidateSceneIds.join('、')}）上同批追加 ${foreshadowDeficit} 条 add_foreshadow，将反转线索榫接进同角色/物品既有细节`
            : `扫描前序同角色/物品场次补挂 ${foreshadowDeficit} 条 add_foreshadow（当前图内暂无早于 ${afterSceneId} 的前序场次，建议改用 deferred_plant_bridge）`,
        candidateSceneIds,
        matchedByAssetSceneIds,
        neededForeshadowCount: foreshadowDeficit,
      });

      // 策略 B：deferred_plant_bridge（延迟桥接）
      const bridgeFromSceneIds = Array.from(
        new Set(
          ctx.sceneGraph.edges
            .filter((e) => e.type === 'CAUSAL' && e.to === afterSceneId)
            .map((e) => e.from),
        ),
      );
      remediationOptions.push({
        strategy: 'deferred_plant_bridge',
        label: '滞后补埋桥接（deferred_plant_bridge）',
        description:
          bridgeFromSceneIds.length > 0
            ? `在 ${bridgeFromSceneIds.join('/')} → ${afterSceneId} 之间插入 ${foreshadowDeficit} 个 add_plot_bridge 铺垫桥场并配对 add_foreshadow，将反转延后至桥场埋线后引爆`
            : `在 ${afterSceneId} 之前插入 ${foreshadowDeficit} 个 add_plot_bridge 铺垫桥场并配对 add_foreshadow，将反转延后引爆`,
        bridgeBeforeSceneId: afterSceneId,
        bridgeFromSceneIds,
        neededForeshadowCount: foreshadowDeficit,
      });

      const severity = op.remediationStrategy || isSoftDowngrade ? 'warning' : 'error';
      const invalidNote =
        invalidPriorForeshadowRefs.length > 0
          ? `（另有 ${invalidPriorForeshadowRefs.length} 项无效或未早于 ${afterSceneId} 的引用：${invalidPriorForeshadowRefs.join('、')}）`
          : '';
      const mortiseHint =
        candidateSceneIds.length > 0
          ? `① 逆向接榫 retroactive_mortise（推荐前序场：${candidateSceneIds.join('、')}）`
          : '① 逆向接榫 retroactive_mortise（补挂至前序同角色/物品场次）';
      const bridgeHint = `② 延迟桥接 deferred_plant_bridge（在 ${afterSceneId} 前插 add_plot_bridge 埋线桥场 + add_foreshadow）`;

      issues.push({
        code: 'twist_insufficient_foreshadow',
        severity,
        message: op.remediationStrategy
          ? `反转场「${twistSceneId}」早于「${afterSceneId}」的有效前置伏笔仅 ${validPriorForeshadowIds.length}/${MIN_TWIST_PRIOR_FORESHADOWS} 处${invalidNote}；已声明补救策略「${op.remediationStrategy}」，请落实配对伏笔动作`
          : `反转场「${twistSceneId}」早于「${afterSceneId}」的有效前置伏笔仅 ${validPriorForeshadowIds.length}/${MIN_TWIST_PRIOR_FORESHADOWS} 处${invalidNote}，缺少 >=${MIN_TWIST_PRIOR_FORESHADOWS} 处公平铺垫且未声明补救策略`,
        targets: [
          { kind: 'node', id: twistSceneId },
          { kind: 'node', id: afterSceneId },
        ],
        suggestion: `可选补救策略：${mortiseHint}；或 ${bridgeHint}。`,
      });
    }

    // ── 规则 ②：伪装掉马类反转 × 角色卡 functionalRole='伪装人物' 联动核验 ──
    const requiresDisguiser =
      isDisguiserRequiredMechanism(op.twistMechanism) || Boolean(op.disguiserAssetId);
    let disguiserCheck: TwistFairnessDiagnostic['disguiserCheck'] = {
      required: false,
      status: 'not_applicable',
    };

    if (requiresDisguiser) {
      if (!op.disguiserAssetId) {
        const suggestion =
          '请为该伪装/掉马类反转指定 disguiserAssetId（关联在场角色资产卡），并确认该角色卡 basics.functionalRole 包含「伪装人物」。';
        disguiserCheck = {
          required: true,
          status: 'missing_disguiser_ref',
          suggestedFunctionalRole: '伪装人物',
          suggestion,
        };
        issues.push({
          code: 'twist_missing_disguiser',
          severity: 'warning',
          message: `反转场「${twistSceneId}」（机制：${op.twistMechanism}）属伪装/掉马类反转，但未关联 disguiserAssetId 伪装人物角色卡`,
          targets: [{ kind: 'node', id: twistSceneId }],
          suggestion,
        });
      } else if (!Array.isArray(ctx.assetCards)) {
        disguiserCheck = {
          required: true,
          status: 'cards_not_provided',
          suggestedFunctionalRole: '伪装人物',
        };
      } else {
        const card = ctx.assetCards.find(
          (c) =>
            c && c.id === op.disguiserAssetId && (c.type === undefined || c.type === 'character'),
        );
        if (!card) {
          const suggestion = `未在角色资产卡查表中找到 ID 为「${op.disguiserAssetId}」的角色卡，请核对 ID 或先建立角色卡并标注 functionalRole: '伪装人物'（纯结构提醒，不自动伪造设定）。`;
          disguiserCheck = {
            required: true,
            status: 'card_not_found',
            suggestedFunctionalRole: '伪装人物',
            suggestion,
          };
          issues.push({
            code: 'twist_disguiser_card_not_found',
            severity: 'warning',
            message: `反转场「${twistSceneId}」关联的伪装人物角色卡「${op.disguiserAssetId}」不存在于当前角色卡查表中`,
            targets: [{ kind: 'node', id: twistSceneId }],
            suggestion,
          });
        } else {
          const currentRole =
            typeof card.basics?.functionalRole === 'string'
              ? card.basics.functionalRole.trim()
              : '';
          if (currentRole.includes('伪装人物')) {
            disguiserCheck = {
              required: true,
              status: 'valid',
              currentFunctionalRole: currentRole,
            };
          } else {
            const cardLabel = card.name ? `${card.name}(${card.id})` : card.id;
            const suggestion = `建议在角色卡「${cardLabel}」的 basics.functionalRole 中补标「伪装人物」，并同步确认 personality.surface（表层伪装）与 personality.innerTruth（内在真相）反差设定（本校验仅提示补标，不越界直接修改角色设定）。`;
            disguiserCheck = {
              required: true,
              status: 'missing_functional_role',
              ...(currentRole ? { currentFunctionalRole: currentRole } : {}),
              suggestedFunctionalRole: '伪装人物',
              suggestion,
            };
            issues.push({
              code: 'twist_disguiser_role_mismatch',
              severity: 'warning',
              message: `反转场「${twistSceneId}」关联角色「${cardLabel}」的 functionalRole${
                currentRole ? ` 为「${currentRole}」` : ' 尚未填写'
              }，未包含「伪装人物」定位`,
              targets: [{ kind: 'node', id: twistSceneId }],
              suggestion,
            });
          }
        }
      }
    }

    diagnostics.push({
      twistSceneId,
      afterSceneId,
      ...(op.twistMechanism ? { twistMechanism: op.twistMechanism } : {}),
      ...(op.disguiserAssetId ? { disguiserAssetId: op.disguiserAssetId } : {}),
      validPriorForeshadowIds,
      invalidPriorForeshadowRefs,
      requiredForeshadowCount: MIN_TWIST_PRIOR_FORESHADOWS,
      foreshadowDeficit,
      ...(op.remediationStrategy ? { remediationStrategy: op.remediationStrategy } : {}),
      remediationOptions,
      disguiserCheck,
    });
  }

  return { issues, diagnostics };
}

// ── CR-008（7.3 DEFER 补）：promise-only 批次校验 ──
//
// add_foreshadow 只产 promiseActions（无 sceneGraphActions），validateSceneGraph 不覆盖 promise 链。
// 7.3 design §3 注释明 defer 7.4 补。mirror validateSceneGraph 哲学：纯代码机械结构校验（duplicate id /
// dangling sceneref），不判语义（「这个伏笔合理吗」归 Director / 人审）。复用 SceneGraphIssue 形态（code/
// severity/targets 复用，art_override 按 id scope 匹配不受 kind 'node' 限制）。
//
// 两道检查：
// 1. 同 promiseId 批次内重复登记（两 add_promise 同 id → applyPromiseActions 后者 clobber 前者，数据丢失风险）。
// 2. beat sceneRef dangling（plant/payoff beat 指向 projected graph 不存在的场景——projected 含批次创建场，
//    故锚批次内 add_plot_bridge 创的场不误报）。

/**
 * 校验一批 promiseActions 的结构完整性（CR-008，design §5）。
 *
 * 纯函数零副作用：只读 promiseActions + projectedGraph.nodes，产 SceneGraphIssue[]（severity='error'）。
 * caller (validateAtomicEditOps) 合入 newIssues + blockingIssues（severity='error' 自动进 blocking）。
 *
 * 不校验 plant==payoff 同场（schema 顶层 refine CR-002 已拒）。
 * 不校验 promise 字段完整性（promiseEntryWriteSchema 已守）。
 */
function validatePromiseActions(
  promiseActions: readonly PromiseAction[],
  projectedGraph: SceneGraph,
): SceneGraphIssue[] {
  if (promiseActions.length === 0) return [];
  const issues: SceneGraphIssue[] = [];
  const sceneIds = new Set(projectedGraph.nodes.map((n) => n.id));

  // 1. 同 promiseId 批次内重复登记（两 add_promise 同 id 不同内容 → 后者 clobber 前者）。
  const addPromiseCounts = new Map<string, number>();
  for (const action of promiseActions) {
    if (action.type === 'add_promise') {
      const id = action.promise.id;
      addPromiseCounts.set(id, (addPromiseCounts.get(id) ?? 0) + 1);
    }
  }
  for (const [promiseId, count] of addPromiseCounts) {
    if (count > 1) {
      issues.push({
        code: 'promise-duplicate-id',
        severity: 'error',
        message: `批次内多个 add_promise 登记同一 promise id "${promiseId}"（${count} 次），后者覆盖前者`,
        targets: [{ kind: 'node', id: promiseId }],
      });
    }
  }

  // 2. beat sceneRef dangling（firstBeat / add_beat 指向 projected graph 不存在的场景）。
  for (const action of promiseActions) {
    if (action.type === 'add_promise' && action.firstBeat) {
      const ref = action.firstBeat.sceneRef;
      if (!sceneIds.has(ref)) {
        issues.push({
          code: 'promise-dangling-sceneref',
          severity: 'error',
          message: `promise plant beat 指向不存在的场景 "${ref}"`,
          targets: [{ kind: 'node', id: ref }],
        });
      }
    } else if (action.type === 'add_beat') {
      const ref = action.beat.sceneRef;
      if (!sceneIds.has(ref)) {
        issues.push({
          code: 'promise-dangling-sceneref',
          severity: 'error',
          message: `promise beat 指向不存在的场景 "${ref}"`,
          targets: [{ kind: 'node', id: ref }],
        });
      }
    }
  }

  return issues;
}

// ── CR-009（7.3 DEFER 补）：batch-aware filter 支持 ──

/**
 * 收集一批 ops 将要创建的新场景 id（CR-009 batch-aware filter 支持，design §5）。
 *
 * add_plot_bridge/add_suspense/insert_twist 创建新场景（expand 后 add_scene action）；add_foreshadow/
 * revise_event 不创建。用于 write-chapter.ts proposalAnchorsExistingScene 预过滤——proposal B 锚 proposal A
 * 创的新场（如 B 的 atSceneId = A 的 bridgeScene.id）不应被当幻觉滤掉。将批次创建场 id 合入既有场景集后
 * 过滤，B 正确保留。
 *
 * 纯代码机械提取（op→sceneId 字段），mirror expandAtomicEditOp 的 add_scene 分支场景 id 来源。
 */
export function collectCreatedSceneIds(ops: readonly AtomicEditOp[]): Set<string> {
  const ids = new Set<string>();
  for (const op of ops) {
    switch (op.op) {
      case 'add_plot_bridge':
        ids.add(op.bridgeScene.id);
        break;
      case 'add_suspense':
        if (op.suspenseScene) ids.add(op.suspenseScene.id);
        break;
      case 'insert_twist':
        ids.add(op.twistScene.id);
        break;
      case 'add_foreshadow':
      case 'revise_event':
        // 不创建场景（add_foreshadow 只产 promise/beats，revise_event 只 update 既有场）
        break;
    }
  }
  return ids;
}

// ── parseDirectorAtomicEdits（三路径鲁棒 + per-element filter，mirror parseRevisionIntent）──
//
// 落 shared-contracts（shell IPC + agent 两入口共享，mirror parseRevisionIntent 同理）。
// 🔑 per-element filter（7.2 CR-EDGE-003 教训）：单条畸形 proposal（LLM 漏 rationale / op params 坏）
// 不丢整体 verdict——逐条 safeParse，drop bad keep good。

/** Director 输出契约 shape（per-element 校验用）。Director 也可输出单对象（非数组），coerce 归一成数组。 */
const directorAtomicEditsEnvelopeSchema = z.object({
  atomicEditProposals: z.array(atomicEditProposalSchema).default([]),
});

/** 逐条 coerce（per-element filter：drop bad keep good，防单条畸形丢整体）。 */
function coerceProposals(raw: unknown): AtomicEditProposal[] {
  if (!Array.isArray(raw)) return [];
  const valid: AtomicEditProposal[] = [];
  for (const item of raw) {
    const result = atomicEditProposalSchema.safeParse(item);
    if (result.success) valid.push(result.data);
  }
  return valid;
}

function tryExtractAtomicEdits(text: string): AtomicEditProposal[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  // 形态 1：{ atomicEditProposals: [...] }（envelope，字段须真实存在——非 default 空数组，
  // 否则裸单 proposal 对象会被 envelope 吞掉返空）。
  if (
    parsed &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    'atomicEditProposals' in parsed
  ) {
    const envelope = directorAtomicEditsEnvelopeSchema.safeParse(parsed);
    if (envelope.success) return envelope.data.atomicEditProposals;
  }
  // 形态 2：裸数组 [...]。
  if (Array.isArray(parsed)) return coerceProposals(parsed);
  // 形态 3：裸单 proposal 对象（无 envelope 无数组）。
  const single = atomicEditProposalSchema.safeParse(parsed);
  return single.success ? [single.data] : [];
}

/**
 * 解析 director-agent 返回的 atomicEditProposals JSON 串（三路径鲁棒，mirror parseRevisionIntent）。
 *
 * 三路径：
 * 1. 扫所有 ```json/``` fenced 块（multi-fence tolerant）。
 * 2. brace-match（first `[` or `{` to last `]` or `}`）。
 * 3. 整体试 parse。
 *
 * per-element filter：逐条 safeParse，drop bad keep good（7.2 CR-EDGE-003——单条畸形不丢整体）。
 * 全路径全条失败 → 返空数组（caller graceful 降级，链段照跑）。
 *
 * @param content director-agent 返的 assistant content（期望是 atomicEditProposals JSON 串）。
 * @returns         合法 AtomicEditProposal[]（可能空——无提议或全畸形）。
 */
export function parseDirectorAtomicEdits(content: string): AtomicEditProposal[] {
  const trimmed = (content ?? '').trim();
  if (!trimmed) return [];

  // 路径 1：fenced 块（multi-fence tolerant）。
  for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)) {
    const inner = match[1];
    if (!inner) continue;
    const proposals = tryExtractAtomicEdits(inner);
    if (proposals.length > 0) return proposals;
  }

  // 路径 2：bracket/brace-match（first 开括号 to last 闭括号，mirror parseRevisionIntent brace-match）。
  // 用 indexOf/lastIndexOf 非 $ 锚定——content 可能带 narration 尾巴（「，请确认。」），
  // $ 锚定会漏掉这种「数组后还有文字」的常见形态。
  const openMatch = trimmed.search(/[[{]/);
  const closeBracket = Math.max(trimmed.lastIndexOf(']'), trimmed.lastIndexOf('}'));
  if (openMatch !== -1 && closeBracket > openMatch) {
    const proposals = tryExtractAtomicEdits(trimmed.slice(openMatch, closeBracket + 1));
    if (proposals.length > 0) return proposals;
  }

  // 路径 3：整体试 parse。
  return tryExtractAtomicEdits(trimmed);
}

// ── 重导出既有类型供 dispatch helper 便利（mirror revision-intent.ts 风格）──
export type { PromiseRegistry } from './creativeFields/promiseRegistry';
export type { SceneGraph, SceneGraphAction } from './creativeFields/sceneGraph';
export type { PromiseAction } from './creativeFields/promiseActions';
export type { SceneGraphIssue } from './scene-graph-analytics';

// 防御：导出既有 schema 供 dispatch helper 做信任边界 safeParse（mirror 既有 handler 模式）。
export { sceneGraphSchema } from './creativeFields/sceneGraph';
export { promiseRegistrySchema, promiseBeatKindSchema } from './creativeFields/promiseRegistry';
export { promiseActionSchema } from './creativeFields/promiseActions';
