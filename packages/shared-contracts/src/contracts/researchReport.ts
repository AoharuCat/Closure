// ── MR-6 R4 / MR-3 唯一集成 owner：报告链 DTO（JSON-safe，additive）──
//
// 边界（module-boundaries / m6-r4-materials interface-contract.md §1.2）：
// 报告子状态是 `closure_research_report_state` 行真值，在既有活动 phase
// 'reporting' 内细化——活动级 ResearchActivityPhase 词表零改动。每步产物走
// R1 stage/accept 同一 native commit（绑当前 actor/input/source/owner/cancel/
// budget）；发布 ≠ author canon 写（R5 边界）；零第二 publication journal——
// 报告 checkpoint = 已接受 artifact 字节 + 行真值本身。
//
// U26：survey 节绑定 exact inputRefs digest，恢复复用有效节、仅重建 changedRef
// 命中节。U27：final review 是强合同——Missing/old/partial/空 critique 永不
// clean；attempt = 当前物理 attempt。U28：逐 issue typed adjudication（本文件
// 新面，不动 R3 六处置词表）；substantive 变更须 maxFinalReviews 内再审，超限
// = 如实 partial，不自动 clean。

import type { ResearchDomainVersionRefView } from './researchDomain';

// ── 报告子状态（行真值；'reporting' phase 内细化）──

export type ResearchReportPhaseState =
  | 'surveying' // 逐选中 node 建 survey section（coordinator survey command）
  | 'drafting' // sections 就绪 → report-draft command → report-draft artifact
  | 'reviewing' // 独立 report-review 卡（独立会话）→ issues[] + critique
  | 'adjudicating' // 逐 issue accept/rebut/retain 映射（机械恰一覆盖校验）
  | 'publishing' // manifest 组装 + final report artifact + manifest 行 append
  | 'published'; // 终态：manifest 不可变；外部改动检测走下次读取 hash 比对

// ── Survey section（U26：exact inputs / stale 复用）──

export interface ResearchSurveySectionView {
  /** `survey:<nodeId>`（每 node 恰一有效节；重建同 id 覆盖 stale 态）。 */
  readonly sectionId: string;
  readonly activityId: string;
  /** 'root' = 无域（R2）活动的单一节。 */
  readonly nodeId: string;
  /** 排序后 inputRefs 的 sha256（恢复复用判据：digest 相同 = 复用）。 */
  readonly inputRefsDigest: string;
  /** 精确输入（该 node 最新已接受 synthesis/review/response 的 version refs + source refs）。 */
  readonly inputRefs: readonly ResearchDomainVersionRefView[];
  /** 已接受 survey 正文（`survey:<nodeId>:v<n>` artifact key；未生成 = 缺省）。 */
  readonly bodyArtifactKey?: string;
  /** 选中未研究节点的显式理由（coverage 授权词）。 */
  readonly unresearchedReason?: string;
  /** 输入变化 → 该节 stale（changedRef = 变更的 version ref；复用 R3 词表）。 */
  readonly staleChangedRef?: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

// ── Draft（U26/U28：coverage 机械校验）──

export interface ResearchReportCoverageEntry {
  readonly nodeId: string;
  readonly status: 'covered' | 'unresearched' | 'excluded';
  /** unresearched/excluded 必填授权理由。 */
  readonly reason?: string;
}

export interface ResearchReportDraftView {
  /** `draft:v<n>`（版本递增；不可变）。 */
  readonly draftId: string;
  readonly activityId: string;
  readonly draftVersion: number;
  /** 活动 premise_revision（review 绑定输入之一）。 */
  readonly inputRevision: number;
  /** 已接受草稿（`report-draft:v<n>` artifact key）。 */
  readonly artifactKey?: string;
  /** 接受字节 sha256（review 强绑定；外部改动检测比对值）。 */
  readonly artifactSha256?: string;
  readonly sectionRefs: readonly string[];
  /** 每选中 node 恰一状态（机械校验；covered 之外须理由）。 */
  readonly coverage: readonly ResearchReportCoverageEntry[];
  readonly sourceManifestRef?: string;
  readonly costsKnownUnknown?: { readonly hasUnknownUsage: boolean };
  readonly createdAtMs: number;
}

// ── Exact independent final review（U27 强合同）──

export interface ResearchFinalReviewIssue {
  /** `fr<reviewN>-<i>`（报告轮独立身份；后轮 review 全新 id）。 */
  readonly issueId: string;
  /** reviewer 声明的严重度词（非空字符串；机械透传不裁判）。 */
  readonly severity: string;
  readonly note: string;
  readonly affectedClaimRefs: readonly string[];
}

export interface ResearchFinalReviewView {
  /** `fr:v<n>`。 */
  readonly reviewId: string;
  readonly activityId: string;
  /** 必须 == 当前 draft 版本（旧版本 review 永不 clean）。 */
  readonly targetDraftVersion: number;
  /** 必须 == 当前 draft 接受字节 hash。 */
  readonly targetDraftSha256: string;
  /** 必须 == 当前活动 premise_revision。 */
  readonly targetInputRevision: number;
  /** 当前物理 attempt（复用/旧 attempt 永不 clean）。 */
  readonly attempt: number;
  /** 独立逻辑会话卡（card kind 'report-review'；非 error-review 卡）。 */
  readonly reviewerCardId: string;
  /** explicit issues[]（缺失/部分 JSON = not clean，degraded 重试一次）。 */
  readonly issues: readonly ResearchFinalReviewIssue[];
  /** 非空 critique 正文（`critique:v<n>` artifact key；空/缺 = not clean）。 */
  readonly critiqueArtifactKey?: string;
  readonly createdAtMs: number;
}

// ── Typed adjudication（U28：R4 新面）──

export type ResearchAdjudicationResponse = 'accept' | 'rebut' | 'retain';

export interface ResearchAdjudicationEntry {
  /** 映射目标 = 最终 review issues[]（恰一；机械恰一覆盖校验）。 */
  readonly issueId: string;
  readonly response: ResearchAdjudicationResponse;
  /** 非空理由。 */
  readonly reason: string;
  readonly affectedClaimRefs: readonly string[];
  /** 新证据披露（accept 纠错/rebut 举证）。 */
  readonly evidenceRefs: readonly string[];
}

export interface ResearchAdjudicationView {
  /** `adj:v<n>`。 */
  readonly adjudicationId: string;
  readonly activityId: string;
  /** 映射的最终 review。 */
  readonly reviewId: string;
  readonly responses: readonly ResearchAdjudicationEntry[];
  /** 纠错后的候选新草稿版本（accept 纠错 → substantive 再审）；无 = 当前稿过审。 */
  readonly candidateDraftVersion?: number;
  /** cosmetic 新稿继承 review applicability 的显式理由（机械记录，非自动判定）。 */
  readonly inheritReason?: string;
  readonly createdAtMs: number;
}

// ── FinalReportManifest（U28：发布事实；不可变 append）──

export interface ResearchFinalReportManifestView {
  /** `report:v<n>`。 */
  readonly reportId: string;
  readonly activityId: string;
  /** 已接受 final report 正文 artifact key。 */
  readonly reportVersionRef: string;
  readonly inputSnapshotHash: string;
  readonly surveySectionRefs: readonly string[];
  readonly draftRef: string;
  readonly reviewReceiptRefs: readonly string[];
  readonly adjudicationRef: string;
  readonly nodeCoverage: readonly ResearchReportCoverageEntry[];
  readonly claimRefs: readonly string[];
  /** unavailable 时缺省 + degradedReasons 如实（必需快照失败另行阻断）。 */
  readonly sourceManifestRef?: string;
  readonly sourceEvidence?: readonly import('./researchBridge').ResearchSourceEvidence[];
  readonly lateEvidenceRefs: readonly string[];
  /** retain/park 的争议如实保留（不以多数抹少数）。 */
  readonly unresolvedIssueRefs: readonly string[];
  /** unknown 不归零；settled-only 投影。 */
  readonly costs: { readonly hasUnknownUsage: boolean; readonly totalTokensSettled: number };
  readonly notPursuedRefs: readonly string[];
  readonly assumptions: readonly string[];
  readonly counterexamples: readonly string[];
  readonly nextExperiment?: string;
  /** false = partial（如实，不假 clean）。 */
  readonly reviewBudgetSatisfied: boolean;
  readonly incompleteReasons: readonly string[];
  /** 含 source manifest 降级 + R3 内部 degraded 注记公开化（PF-MR6-R3-01）。 */
  readonly degradedReasons?: readonly string[];
  readonly publishedAtMs: number;
}

// ── 创建输入 additive（冻结进 payload hash）──

/** substantive 终稿再审轮上限（host 冻结缺省 3；创建冻结，之后不可变）。 */
export interface ResearchReportLimits {
  readonly maxFinalReviews: number;
}

// ── 详情读模型（有界；完整史 SQL 行承载）──

export interface ResearchReportDetailResult {
  readonly activityId: string;
  readonly reportPhase: ResearchReportPhaseState;
  readonly maxFinalReviews: number;
  readonly finalReviewsUsed: number;
  /** 每选中 node 的有效节窗（含 stale/unresearched 态）。 */
  readonly sections: readonly ResearchSurveySectionView[];
  readonly drafts: readonly ResearchReportDraftView[];
  readonly reviews: readonly ResearchFinalReviewView[];
  readonly adjudications: readonly ResearchAdjudicationView[];
  /** 已发布 manifest（append-only；最新在前）。 */
  readonly manifests: readonly ResearchFinalReportManifestView[];
  /** PF-MR6-R3-01 公开化：报告面当前看到的 degraded 注记（无 = 空数组）。 */
  readonly degradedNotes: readonly string[];
}
