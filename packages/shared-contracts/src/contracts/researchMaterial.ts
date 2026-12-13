// ── MR-6 R4 / MR-3 唯一集成 owner：材料谱系 + 有界上下文 DTO（JSON-safe，additive）──
//
// 边界（module-boundaries / m6-r4-materials interface-contract.md）：本文件描述
// R4 材料/引用闭包/source manifest/有界查询/上下文 packet 的公开载荷。执行事实
// 仍由 R1 `closure.research*` 行/doc + R2/R3 活动域行承载；R4 材料事实住 host
// schema9 的 `closure_research_material_*` 行（可重建投影，非第二运行权威）。
// 不新增 scheduler/DB/queue——查询/组装由 materialLane 在既有事务线内完成。
//
// U19 语义：`inspected` = 字节实际送进会话，不证明理解；requested/retrieved/
// inspected/failed 四档分立；失败调用也留 failed 回执。URI 是 locator，不是
// 最新版本身份；原始/抽取/脱敏版本与 hash 各自保留（R1 snapshot 承载）。
//
// 依赖方向：仅 import R1 词表（ResearchSourceRange）——researchBridge 依赖
// ipc/generation/piDialoguePorts，不依赖本文件，无环。不 import
// researchActivity/researchDomain（保持活动域无耦合）。

import type { ResearchSourceEvidence, ResearchSourceRange } from './researchBridge';

// ── Source consultation（U19：真实来源咨询记录）──

export type ResearchSourceConsultationOutcome = 'requested' | 'retrieved' | 'inspected' | 'failed';

/**
 * 一次真实 source 咨询（host 工具 occurrence/attempt 绑定 + 实际交付范围/hash）。
 * requested 或快照存在不证明 inspected——inspected 只在字节送进会话时记。
 */
export interface ResearchSourceConsultationRecord {
  readonly consultationId: string;
  readonly projectPath: string;
  readonly activityId: string;
  /** 交付目标卡（无 = lane 级读取/查询）。 */
  readonly cardId?: string;
  /** 交付所在 command（prompt 附着点；如 `plan:p1:v1`）。 */
  readonly commandId?: string;
  /** R1 card run / native attempt 绑定（execution receipt ref）。 */
  readonly executionReceiptRef?: string;
  /** tool leaf occurrence 键（MCP/CodeMode 交付时）。 */
  readonly occurrenceKey?: string;
  /** R1 source 键（本地 source；如 `material:main-notes`）。 */
  readonly sourceKey?: string;
  /** host 签发修订（`r<counter>-<sha8>`；R1 词表）。 */
  readonly sourceRevision?: string;
  /** R1 不可变快照 id。 */
  readonly snapshotId?: string;
  readonly operation: string;
  /** 不含密钥的 locator 描述（URI/路径说明；非版本身份）。 */
  readonly requestedLocator: string;
  readonly outcome: ResearchSourceConsultationOutcome;
  readonly returnedRanges: readonly (ResearchSourceRange & {
    readonly evidence?: ResearchSourceEvidence;
  })[];
  /** 实际交付（截断后）文本 sha256；inspected 时非空。 */
  readonly deliveredTextSha256?: string;
  readonly deliveredCharCount?: number;
  readonly truncated: boolean;
  /** outcome 'failed' 时非空（typed 原因）。 */
  readonly failureReason?: string;
  readonly observedAtMs: number;
}

// ── Citation relation（U18：引用闭包机械分类）──

/**
 * 引用闭包分类。Citation existence is not semantic support——本分类是机械
 * 谱系事实，不是论证成立证明。direct = typed refs 声明的精确 claim↔source；
 * inherited 摘要是导航不是另一票；second_hand = 只读衍生品引用原著。
 */
export type ResearchCitationLinkKind =
  | 'direct'
  | 'transitive'
  | 'inherited'
  | 'second_hand'
  | 'consulted-not-cited';

/** 产物声明的 claim↔source 关系（typed refs 权威；正文抓 URL 不建边）。 */
export interface ResearchCitationRelation {
  /** 消费产物版本（accepted artifact receipt key）。 */
  readonly sourceVersionRef: string;
  /** 被引版本（`source:<key>@<rev>` 快照或 artifact key）。 */
  readonly targetVersionRef: string;
  readonly linkKind: ResearchCitationLinkKind;
  /** 模型明确声明的 claim 定位（空 = mentioned，不建支持边）。 */
  readonly claimRefs: readonly string[];
}

// ── Source manifest（U20/U21：不可变 append 版本）──

/** 不可变 source manifest 版本（从 accepted refs + 咨询/引用行重建；append-only）。 */
export interface ResearchSourceManifestView {
  readonly evidence?: readonly ResearchSourceEvidence[];
  readonly manifestId: string;
  readonly activityId: string;
  /** 冻结的 productRefs 排序 sha256（生成时的精确输入快照）。 */
  readonly inputSnapshotHash: string;
  /** 冻结的 accepted artifact receipt keys（生成输入）。 */
  readonly productRefs: readonly string[];
  readonly directCitations: readonly string[];
  readonly transitiveMaterials: readonly string[];
  readonly consultedNotCited: readonly string[];
  readonly unresolved: readonly { readonly ref: string; readonly reason: string }[];
  readonly excludedCounts: {
    readonly unresolved: number;
    readonly excluded: number;
    readonly truncated: number;
  };
  readonly generationVersion: number;
  readonly createdAtMs: number;
}

// ── 有界上下文查询（U24/U25：cursor 绑定 scope+snapshot+filter）──

export type ResearchContextViewKind =
  | 'graph'
  | 'nodes'
  | 'cards'
  | 'issues'
  | 'findings'
  | 'materials'
  | 'artifacts'
  | 'context-packet';

export interface ResearchContextQueryFilter {
  readonly nodeId?: string;
  readonly cardId?: string;
  readonly kind?: string;
}

export interface ResearchContextQueryInput {
  readonly projectPath: string;
  readonly activityId: string;
  /** inputSnapshotHash（manifest/packet 词表）；'latest' = 当前状态。 */
  readonly snapshotRevision: string;
  readonly view: ResearchContextViewKind;
  readonly filter?: ResearchContextQueryFilter;
  /** 缺省第一页；后续页回传 nextCursor。 */
  readonly cursor?: string;
  /** finite >0；host cap 128 KiB（超出 = typed 拒，不静默截断请求上限）。 */
  readonly maxBytes: number;
}

/** 逐 view 的 typed 记录（materialLane 投影；见 interface-contract §2 表）。 */
export interface ResearchContextQueryPage {
  readonly view: ResearchContextViewKind;
  /** 本次快照精确版本 digest（行集语义；'latest' 物化为当前 digest）。 */
  readonly revision: string;
  readonly records: readonly unknown[];
  readonly nextCursor?: string;
  readonly truncated: boolean;
  readonly omittedCounts: Readonly<Record<string, number>>;
}

export type ResearchContextQueryResult =
  | { readonly status: 'accepted'; readonly page: ResearchContextQueryPage }
  | { readonly status: 'rejected'; readonly reason: string };

// ── Context packet（U24：一次输入版本的地图；不内联无界正文）──

export interface ResearchContextPacketParentLine {
  readonly nodeId: string;
  /** 父线最新已接受 synthesis 版本引用（版本指针，不是摘要替代证据）。 */
  readonly synthesisVersion: string;
  readonly premiseRevision: number;
}

export interface ResearchContextPacketView {
  readonly packetId: string;
  readonly activityId: string;
  /** join/节点 packet 绑定（缺省 = 活动级目录 packet）。 */
  readonly nodeId?: string;
  readonly selectedInputSnapshotHash: string;
  readonly parentLineRefs: readonly ResearchContextPacketParentLine[];
  readonly errataRefs: readonly string[];
  /** 目录引用（标题 + 版本引用集合，不含全量正文）。 */
  readonly catalogRef: string;
  /** 逐 view 翻页入口（cursor 绑定本 packet 快照）。 */
  readonly cursors: Readonly<Record<string, string>>;
  /**
   * MR-6 R6 followup：逐 view 自身物化 digest（cursor 的真实 snapshotRevision 来源；
   * 与 selectedInputSnapshotHash 输入绑定分开——前者是该 view 当前行集指纹，后者是
   * 报告输入快照引用）。仅含成功物化的 view。
   */
  readonly viewSnapshots?: Readonly<
    Record<string, { readonly snapshotRevision: string; readonly rowCount: number }>
  >;
  /** 无法物化的 view = 如实类型化省略（不发明知不可用的 cursor）。 */
  readonly viewOmissions?: readonly { readonly view: string; readonly reason: string }[];
  readonly byteLength: number;
  readonly tokenEstimate?: number;
  readonly truncation: {
    readonly capped: boolean;
    readonly omitted: Readonly<Record<string, number>>;
  };
  readonly createdAtMs: number;
}

// ── 详情读模型（有界；完整谱系以 SQL 行为准）──

export interface ResearchMaterialDetailView {
  readonly activityId: string;
  /** 最近咨询窗（倒序；完整历史 SQL 行承载）。 */
  readonly consultations: readonly ResearchSourceConsultationRecord[];
  /** 最近引用关系窗。 */
  readonly citations: readonly ResearchCitationRelation[];
  /** manifest 版本（最近窗；append-only 全史 SQL 行）。 */
  readonly sourceManifests: readonly ResearchSourceManifestView[];
  /** context packet 版本（最近窗）。 */
  readonly contextPackets: readonly ResearchContextPacketView[];
  /** PF-MR6-R3-01 公开化：当前材料面看到的内部 degraded 注记（无 = 空数组）。 */
  readonly degradedNotes: readonly string[];
}

export type ResearchMaterialDetailResult =
  | { readonly status: 'accepted'; readonly view: ResearchMaterialDetailView }
  | { readonly status: 'rejected'; readonly reason: string };

// ── 公共 qualified 消费者门面（M2 MCP / M4 LCM / M5 CodeMode；interface-contract §6）──
//
// 安装 ≠ 暴露：门面按当前活动/会话限定读；缺省 tools:[] 零暴露不变。MCP fresh
// outcome 的完整 raw envelope 在 bounded view 丢弃前由 host 侧留存（immutable
// 行 + sha256 回读）；native turn 的 extension 直执行不经过本门面——该窗口不产
// envelope 留存，如实登记为 R4 限定（delivery.md）。

/** qualified MCP 调用（host 侧 envelope 留存 + consultation 记录）。 */
export interface ResearchMcpToolCallInput {
  readonly projectPath: string;
  readonly activityId: string;
  readonly sessionId: string;
  /** catalog hostId（`mcp:<serverId>:<safeName>`）。 */
  readonly hostId: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export type ResearchMcpToolCallResult =
  | {
      readonly status: 'accepted';
      readonly occurrenceKey: string;
      /** confirmed / failed-no-effect / unknown（宿主结算真值）。 */
      readonly settlement: string;
      /** ok / invalid-output / tool-error / pre-send-reject / unknown。 */
      readonly outcomeKind: string;
      /** 发生 refusal 时非空（typed 原因；零派发）。 */
      readonly refusalReason?: string;
      /** bounded view（回给消费者的内容；非证据完整性）。 */
      readonly boundedView?: unknown;
      /** fresh outcome 留存 envelope 的 sha256（回读键）。 */
      readonly envelopeSha256?: string;
      readonly reused: boolean;
      readonly consultationId: string;
    }
  | { readonly status: 'rejected'; readonly reason: string };

/** envelope 回读（sha256 校验失配 = typed 拒，不回部分内容）。 */
export type ResearchMcpRawEnvelopeReadResult =
  | {
      readonly status: 'accepted';
      readonly occurrenceKey: string;
      readonly toolId: string;
      readonly envelopeSha256: string;
      readonly envelope: unknown;
      readonly receivedAtMs: number;
    }
  | { readonly status: 'rejected'; readonly reason: string };

/** CodeMode run 证据回读（run 行 + 全量 leaf audit；raw value 按 digest 另读）。 */
export type ResearchCodeModeEvidenceResult =
  | {
      readonly status: 'accepted';
      readonly run: unknown;
      readonly leafAudits: readonly unknown[];
    }
  | { readonly status: 'rejected'; readonly reason: string };

/** LCM qualified search（固定 projectPath；结果集为检索投影非第二权威）。 */
export type ResearchLcmSearchResult =
  | { readonly status: 'accepted'; readonly result: unknown; readonly consultationId: string }
  | { readonly status: 'rejected'; readonly reason: string };

/** LCM qualified expand（有界展开；omissions/truncated 如实透传）。 */
export interface ResearchLcmExpandInput {
  readonly projectPath: string;
  readonly activityId: string;
  readonly root: { readonly conversationId: string; readonly entryId: string };
}

export type ResearchLcmExpandResult =
  | { readonly status: 'accepted'; readonly result: unknown; readonly consultationId: string }
  | { readonly status: 'rejected'; readonly reason: string };
