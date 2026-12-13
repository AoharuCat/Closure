// ── MR-6 R3 / MR-3 唯一集成 owner：完整研究域 DTO（JSON-safe，additive）──
//
// 边界（module-boundaries / m6-r3-domain interface-contract.md）：本文件描述
// R3 研究域（问题 DAG/frontier、六处置/errata、版本引用、同卡追问、精确 stale）
// 的公开载荷。执行事实仍由 R1 `closure.research*` 行/doc + R2
// `closure_research_activit*` 行承载；域谱系住 host schema8 的
// `closure_research_domain_*` 行（可重建投影，非第二运行权威）。域层不新增
// scheduler/DB/queue——驱动仍是 R2 `closure.researchActivityStep` per-step 链。
//
// R3 启用门：`ResearchActivityCreateInput.domainLimits` 存在 = R3 完整链
//（diverging phase / divergence 卡 / 六处置 response / frontier settle）；
// 缺省 = R2 链逐字节不变。domainLimits 是域结构预算（node/深度/卡/追问/修订
// 上限）；token/cost/wall/attempts 仍由 R1 ResearchBudgetSpec 真实承载。
//
// 本文件自包含（不 import researchActivity.ts），避免契约包内环。

// ── 域结构预算（创建冻结；全部 finite>0；无发明默认值）──

export interface ResearchDomainLimits {
  /** 本活动问题 node 总数上限（含 root/join/分支点；机械计数）。 */
  readonly maxNodes: number;
  /** node 深度上限（root=0；新 node = 1 + max(parent depths)）。 */
  readonly maxDepth: number;
  /** 同时 open 且在研的 node 上限（串行驱动下为真实上界）。 */
  readonly maxConcurrentNodes: number;
  /** 单 node 研究卡数上限（计划卡 + complementary 卡）。 */
  readonly maxCardsPerNode: number;
  /** 单卡同卡追问（ask command）次数上限。 */
  readonly maxResearchFollowups: number;
  /** error review→revise 循环轮数上限（超限 degraded 前进）。 */
  readonly maxErrorRevisions: number;
  /** gap 处理轮数上限。 */
  readonly maxGapRevisions: number;
  /** synthesis 版本总数上限（revise 累计）。 */
  readonly maxTotalRevisions: number;
}

// ── 问题 DAG 节点 ──

export type ResearchDomainNodeStatus = 'open' | 'closed';

/**
 * 问题节点投影。parents 创建后不可变（仅新 node 获得父边；既有 node 永不加父）；
 * parents 是本 run 既有 node id；谱系无环。join node = ≥2 个互非祖先父。
 */
export interface ResearchDomainNodeView {
  readonly nodeId: string;
  readonly parents: readonly string[];
  readonly depth: number;
  readonly status: ResearchDomainNodeStatus;
  /** 节点研究问题（root = 活动目标）。 */
  readonly question: string;
  /** alternative_premise 分支的前提（无 = 继承活动前提）。 */
  readonly premise?: string;
  /** 由哪个 frontier option 产生（root 无）。 */
  readonly originOptionId?: string;
  /** 精确 stale：本 node 实际消费的上游版本变更引用（无 = 未 stale）。 */
  readonly staleChangedRef?: string;
  readonly premiseRevision: number;
  readonly createdAtMs: number;
  readonly closedAtMs?: number;
}

// ── frontier 选项（每 pending option 在精确快照内恰一 outcome）──

/**
 * 选项分类（分歧复审模型判定 + 作者 decide 批准生效；gap 来自 gaps[] 永远是
 * gap——缺资料保持 gap，不静默转 branch）。
 */
export type ResearchDomainOptionKind =
  | 'new_question'
  | 'alternative_premise'
  | 'complementary_card'
  | 'already_covered'
  | 'gap';

/** settle 结果词表（一次事务内每 pending option 恰一）。 */
export type ResearchDomainOptionOutcome =
  | 'new-node'
  | 'join-node'
  | 'complementary-card'
  | 'covered'
  | 'gap'
  | 'parked'
  | 'not-pursued';

export interface ResearchDomainOptionView {
  readonly optionId: string;
  readonly originNodeId: string;
  readonly kind: ResearchDomainOptionKind;
  readonly question: string;
  readonly premise?: string;
  readonly note: string;
  /** already_covered 声明引用的已接受版本回执键（机械核验已接受且当前）。 */
  readonly coveringReceiptKey?: string;
  readonly status: 'pending' | 'settled';
  readonly outcome?: ResearchDomainOptionOutcome;
  readonly outcomeReason?: string;
  readonly settledAtMs?: number;
  readonly createdAtMs: number;
}

/** 作者对"同题多选项"的显式合并判断（语义同题 = 作者判断 + reason，永不标题等价自动合并）。 */
export interface ResearchDomainJoinGroup {
  readonly optionIds: readonly string[];
  readonly reason: string;
}

// ── 异议 / 六处置 / 勘误 ──

export type ResearchDomainDispositionAction =
  | 'revise'
  | 'rebut'
  | 'concede'
  | 'covered'
  | 'park'
  | 'branch';

export interface ResearchDomainIssueView {
  /** 轮次前缀身份（r<round>-<modelId>）——后轮异议新身份，旧 fulfilled 不吞新轮。 */
  readonly issueId: string;
  readonly reviewRound: number;
  readonly severity: string;
  readonly note: string;
  /** 指认它的 error review 版本回执键（exact-version lineage）。 */
  readonly sourceReviewReceiptKey: string;
  readonly status: 'open' | 'disposed';
  readonly disposition?: {
    readonly action: ResearchDomainDispositionAction;
    readonly reason: string;
    /** covered 处置引用的已接受当前目标回执键。 */
    readonly targetReceiptKey?: string;
    readonly erratumId?: string;
    readonly disposedAtMs: number;
  };
  readonly createdAtMs: number;
}

export interface ResearchDomainErratumView {
  readonly erratumId: string;
  /** 勘误来源产物（哪份 synthesis 版本）。 */
  readonly originArtifactKey: string;
  readonly originArtifactVersion: number;
  /** 受影响引用（issueId / claim 定位）。 */
  readonly affectedRef: string;
  readonly reason: string;
  readonly createdAtMs: number;
}

// ── 版本引用 / stale / 钉住 ──

/** 产物实际消费的精确版本引用（路径/字段不证明消费——以引用行为为准）。 */
export interface ResearchDomainVersionRefView {
  readonly consumerKey: string;
  readonly refKind: 'artifact' | 'source';
  readonly refKey: string;
  readonly refRevision: string;
  readonly recordedAtMs: number;
}

/** 精确 stale 暴露：实际消费了变更版本、尚未重跑的 consumer。 */
export interface ResearchDomainStaleConsumerView {
  readonly consumerKey: string;
  readonly changedRef: string;
}

export interface ResearchDomainPinnedInputView {
  readonly sourceKey: string;
  readonly pinnedRevision: string;
  readonly authorReason: string;
  /** 后续读取观察到的更新修订（R1 pinRevision 披露；未观察 = undefined）。 */
  readonly newerRevision?: string;
  readonly pinnedAtMs: number;
}

/** 跨 run 相似问题（只读建议：同项目其它活动相同问题文本的机械列举；非身份/权限合并）。 */
export interface ResearchDomainSimilarQuestionView {
  readonly activityId: string;
  readonly nodeId: string;
  readonly question: string;
}

/** 本活动 sourceReads 实际记录的读取（pin 修订词表的公开来源；逐 premise 组内每 source 最新一次）。 */
export interface ResearchDomainSourceReadView {
  readonly sourceKey: string;
  /** 真实修订形态 `r<counter>-<sha8>`（researchLane 派生；非 `rev<N>`）。 */
  readonly revision: string;
  readonly premiseRevision: number;
  readonly snapshotId: string;
}

// ── 嵌入活动 record 的有界域视图（仅 R3-gated 活动出现）──

export interface ResearchDomainView {
  readonly domainLimits: ResearchDomainLimits;
  readonly nodes: readonly ResearchDomainNodeView[];
  /** pending + 最近已 settle 选项（有界窗口）。 */
  readonly options: readonly ResearchDomainOptionView[];
  /** 当前 pending frontier 的 digest（作者 decide 回传 proof-of-review）。 */
  readonly pendingFrontierDigest?: string;
  readonly errata: readonly ResearchDomainErratumView[];
  readonly pinnedSources: readonly ResearchDomainPinnedInputView[];
}

// ── 详情读模型（有界；完整谱系以 SQL 行为准）──

export interface ResearchDomainDetailResult {
  readonly activityId: string;
  readonly issues: readonly ResearchDomainIssueView[];
  readonly errata: readonly ResearchDomainErratumView[];
  readonly versionRefs: readonly ResearchDomainVersionRefView[];
  readonly staleConsumers: readonly ResearchDomainStaleConsumerView[];
  readonly pinnedInputs: readonly ResearchDomainPinnedInputView[];
  readonly similarQuestions: readonly ResearchDomainSimilarQuestionView[];
  /** 实际记录的 source 读取（作者选择 pin 修订的依据词表；有界投影）。 */
  readonly sourceReads: readonly ResearchDomainSourceReadView[];
}

// ── 钉住旧 source 修订（显式作者决定；不改既有 stale、不把来源升格为真值）──

export interface ResearchDomainPinInput {
  readonly projectPath: string;
  readonly activityId: string;
  readonly sourceKey: string;
  /** 钉住 sourceReads 实际记录过的修订（真实形态 `r<counter>-<sha8>`，见 detail.sourceReads；未记录/不适用 = typed 拒）。 */
  readonly revision: string;
  readonly reason: string;
}

export type ResearchDomainPinResult =
  | { readonly status: 'pinned'; readonly pinned: ResearchDomainPinnedInputView }
  | { readonly status: 'replayed'; readonly pinned: ResearchDomainPinnedInputView }
  | { readonly status: 'rejected'; readonly reason: string };
