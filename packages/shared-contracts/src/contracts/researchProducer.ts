// ── MR-6 R6：deep-research producer bridge 契约（report → R5 staged proposal）──
//
// 冻结源：.trellis/tasks/10-02-mr-pi-agent-runtime/research/m6-r6-native-acceptance/
// interface-contract.md §3（2026-10-06）。一条公共正常路径：真实研究报告（R4 已接受
// 终稿 + manifest 投影）→ 校验 producer 草稿的每个 sourceRef 均解析到该活动冻结
// manifest/工件/source/claim 集 → 一次 R5 lane stage()（不可变提案版本 + manifest
// hash；幂等 replay）→ typed receipts。不建第二 DB/queue/issuer/journal：一切真值
// 仍是 R5 proposal/decision/occurrence 行。publish ≠ canon write；direction/计划
// 批准的 payloadHash ≠ apply 载荷 → native decision-required 拒绝语义不变。
//
// 本文件 JSON-safe、自包含（plain readonly interface，mirror researchAuthorApplication.ts
// 形态）；结构性校验在 shell lane 纯函数（producerBridge.ts）。

import type { AuthorApplyTarget, AuthorProposalSourceRef } from './researchAuthorApplication';

// ── Producer 草稿（研究报告产出侧 authored 内容经此进入 native 协议）──

/** Workbench 作者方向（方向/计划 ≠ 精确 canon 批准；仅展示 + 冻结进提案 payload）。 */
export interface ProducerDirection {
  readonly mode: 'default' | 'custom' | 'combined';
  readonly note: string;
}

/** 单个 LONG 候选：正文以 accepted artifact 精确引用（bodyRef），目标为数组。 */
export interface ProducerCandidate {
  /** 报告内稳定键（如 c1/c2/c3；不跨报告）。 */
  readonly candidateKey: string;
  readonly title: string;
  /** 已接受工件精确引用（activity artifact key + sha256；bridge 校验存在性）。 */
  readonly bodyRef: {
    readonly artifactKey: string;
    readonly sha256: string;
  };
  /**
   * MR-6 R6 followup（additive）：producer 轮返回的 overview 六键补丁。提供时
   * bridge 宿主侧 fresh 观测当前 project meta baseline 并铸造 overview target
   * （staging 时作者所见状态；apply 侧精确 equality 门不变）——renderer 不持
   * baseline 真值。与显式 targets 互斥（同时给出 = typed 拒）。
   */
  readonly overviewPatch?: ProducedOverviewPatch;
  readonly targets?: readonly AuthorApplyTarget[];
}

export interface ProducerProposalDraft {
  readonly proposalKind: 'deep-research';
  readonly summaryText: string;
  readonly direction: ProducerDirection;
  /** ≥1 候选（Workbench 三条实质不同 LONG 候选 + 作者 custom/combined 方向由此存活）。 */
  readonly candidates: readonly ProducerCandidate[];
  /** kind 'report' 元素必须存在且居首（bridge 强校验）。 */
  readonly sourceRefs: readonly AuthorProposalSourceRef[];
}

// ── Stage-from-report 输入/输出（IPC 'research-author:stage-from-report'）──

export interface StageFromReportInput {
  readonly projectPath: string;
  readonly activityId: string;
  readonly reportId: string;
  readonly draft: ProducerProposalDraft;
}

/** 逐候选逐目标 typed receipt 行（真值仍是 proposal/decision/occurrence 行，非第二 ledger）。 */
export interface AuthorStageReceiptLine {
  readonly candidateKey: string;
  readonly replayed: boolean;
  readonly targetId: string;
  readonly targetKind: string;
  readonly proposalId: string;
  readonly version: number;
  readonly manifestHash: string;
}

export type StageFromReportResult =
  | {
      readonly status: 'accepted';
      /** true = 全部候选均已以相同载荷持久化（零新行）。 */
      readonly replayed: boolean;
      readonly receipts: readonly AuthorStageReceiptLine[];
      /** staged（新铸造）proposal 数。 */
      readonly stagedCount: number;
    }
  | {
      /** MR-6 R6 followup：顺序 staging 中途拒后如实部分回执（已接受行不回滚、不伪造全败/全成）。 */
      readonly status: 'partial';
      readonly receipts: readonly AuthorStageReceiptLine[];
      readonly failed: readonly { readonly candidateKey: string; readonly reason: string }[];
      readonly replayed: boolean;
    }
  | { readonly status: 'rejected'; readonly reason: string };

// ── MR-6 R6 followup：normal native producer（report -> coordinator 轮 -> 候选工件）──
//
// 冻结源：.trellis/.runtime/mr3-m6-r6-followup-20261006/interface-contract-frozen.md §1。
// 正常公共生产路径：已发布报告 -> coordinator 伪卡既有 driveCardTurn（幂等 commandId
// 'produce:<requestId>:<candidateKey>'）-> 既有 acceptArtifact('research-candidate') 铸
// immutable 正文 -> 真实 bodyRef/sha/receipt。三条实质不同 LONG 候选（default）+ 作者
// custom/combined 方向；方向 ≠ canon 批准。零新 DB/queue/issuer/scheduler。

/** default 轮固定语义轴（更名/改措辞不算新方向；轴进 prompt 与 direction.note）。 */
export type ProducerAxis = 'primary' | 'counter' | 'synthesis' | 'custom' | 'combined';

export interface ProduceReportCandidatesInput {
  readonly projectPath: string;
  readonly activityId: string;
  /** 缺省最新 published manifest。 */
  readonly reportId?: string;
  readonly mode: 'default' | 'custom' | 'combined';
  /** custom 必填；default 必须省略（结构拒）。 */
  readonly directionNote?: string;
  /** combined 必填 >=2（均为已存在 `research-candidate` 的 candidateKey）。 */
  readonly baseCandidateKeys?: readonly string[];
  /** caller 幂等键（同键同载荷 replay；异载荷 typed conflict）。 */
  readonly requestId: string;
}

/** overview 六键有界子集补丁（turn JSON 原文字段；lane 只透传非空键，不代写）。 */
export interface ProducedOverviewPatch {
  readonly name?: string;
  readonly logline?: string;
  readonly synopsis?: string;
  readonly genre?: string;
  readonly theme?: string;
  readonly tone?: string;
}

export interface ProducedCandidate {
  readonly candidateKey: string;
  readonly title: string;
  readonly direction: ProducerDirection;
  readonly axis: ProducerAxis;
  /** 已接受工件精确引用（真实 accepted bytes 派生，非占位 hash）。 */
  readonly bodyRef: {
    readonly artifactKey: string;
    readonly sha256: string;
    readonly byteLength: number;
  };
  /** acceptArtifact 回执键（manifest bytes 真值；stale/依赖由此派生）。 */
  readonly receiptKey: string;
  readonly overviewPatch: ProducedOverviewPatch;
}

export type ProduceReportCandidatesResult =
  | {
      readonly status: 'accepted';
      readonly replayed: boolean;
      readonly reportId: string;
      readonly inputSnapshotHash: string;
      readonly candidates: readonly ProducedCandidate[];
    }
  | {
      /** ≥1 候选产出且 ≥1 typed 失败（如实部分；无 false all-or-nothing）。 */
      readonly status: 'partial';
      readonly reportId: string;
      readonly produced: readonly ProducedCandidate[];
      readonly failed: readonly { readonly candidateKey: string; readonly reason: string }[];
    }
  | {
      readonly status: 'replayed';
      readonly reportId: string;
      readonly candidates: readonly ProducedCandidate[];
    }
  | { readonly status: 'conflict'; readonly reason: string }
  | { readonly status: 'rejected'; readonly reason: string };
