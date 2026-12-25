// ── MR-6 R5：exact author application 契约（generic staged generated-proposal 协议）──
//
// 冻结源：m6-r5-author-application 契约规范
// interface-contract.md（2026-10-06）。一条通用协议服务所有生成提案来源（deep
// research 报告 / world rules / characters / assets / chapter prose / revisions）：
//   stage（宿主冻结不可变提案版本 + manifest hash）
//   → decide（真实用户动作在既有 trusted UI/IPC issuer 铸 native authority 决策）
//   → apply（一次进程内项目锁内 fresh-read + 精确 baseline equality + 既有
//     bounded writer 调用；逐目标 typed occurrence receipt）
//   → repair-index（仅派生索引修复，绝不重复文件 mutation）。
//
// 安全语义（不在此重复实现，见 interface-contract §3/§4）：
// - 批准权威 = 既有 closure_pi_decisions（toolId 'closure.author-apply'，
//   requiresConfirmation），renderer 无 approved 直通字段；方向/计划/autoApply
//   批准的 payloadHash ≠ 本面载荷 → begin 即 decision-required 拒。
// - 逐目标真值 = 既有 closure_pi_occurrences 行（status/evidence/claim/result），
//   不建第二 write ledger。
// - baseline 与 producer 输出版本分开：baseline.fieldVersion 是作者所见版本；
//   outputFieldVersion 是既有 writer 写入 metadata 的 producer 声明版本。
// - 本文件 JSON-safe、自包含（plain readonly interface，mirror researchMaterial.ts
//   形态）；结构性校验在 shell lane 的纯函数模块（authorApplicationState.ts）。

import type { AssetCardAction } from './creativeFields/assetCardUnionSchema';
import type { CreativeFieldKey } from './creativeFields/fieldMetadata';
import type { ChapterCandidate } from './chapter-integration';
import type { SettingMdAction } from './setting-md-edit';
import type { StoryDecision } from './story-decision';
import type { PiNativeLiveToolOccurrence } from './piDialoguePorts';

/** Native IDs locate committed facts; they do not confer author or producer authority. */
export interface NativeAuthorToolSourceRef {
  readonly kind: 'native-tool';
  readonly projectPath: string;
  readonly ownerSessionId: string;
  readonly producerSessionId: string;
  readonly conversationId: string;
  readonly originalRequestId: string;
  readonly planId?: string;
  readonly submissionId: number;
  readonly inputEntryId: number;
  readonly taskId: number;
  readonly toolTaskId: number;
  /** The host freezes the native memo while live; native terminal tasks retire their memos. */
  readonly preparedOrigin: {
    readonly version: 1;
    readonly conversationId: number;
    readonly taskId: number;
    readonly submissionId: number;
    readonly inputEntryId: number;
    readonly requestId: string;
  };
  readonly occurrence: PiNativeLiveToolOccurrence;
  readonly originalBindingHash: string;
  readonly paramsHash: string;
  readonly callArgumentsHash: string;
  /** Hash of the normalized field envelopes, before proposal metadata is attached. */
  readonly resultHash: string;
  /** Host assigned version whose native tool result must publish this source. */
  readonly publicationVersion?: number;
}

export interface AuthorDraftChoices {
  readonly parentVersion: number;
  readonly selectedTargetIds: readonly string[];
}

export interface AuthorProposalParent {
  readonly version: number;
  readonly manifestHash: string;
  readonly reason: 'draft-choices' | 'native-continuation';
}

// ── SourceRef：精确 R3/R4 producer 引用（evidence，不是权限）──

export type AuthorProposalSourceRef =
  | NativeAuthorToolSourceRef
  | {
      readonly kind: 'report';
      readonly activityId: string;
      readonly reportId: string;
      /** 已接受 final report 正文 artifact key（`report:v<n>`）。 */
      readonly reportVersionRef: string;
      /** 报告 manifest 的 inputSnapshotHash（冻结绑定）。 */
      readonly manifestInputSnapshotHash: string;
    }
  | {
      readonly kind: 'domain-artifact';
      readonly activityId: string;
      /** R1/R3 接受 artifact key（`survey:…` / `report-draft:v<n>` / `critique:v<n>` / …）。 */
      readonly artifactKey: string;
      readonly sha256: string;
    }
  | {
      readonly kind: 'source';
      readonly activityId: string;
      readonly sourceKey: string;
      /** host 签发词表 `r<counter>-<sha8>` / `source:<key>@<rev>`。 */
      readonly revision: string;
    }
  | {
      readonly kind: 'claim';
      readonly activityId: string;
      readonly claimRef: string;
    };

// ── Target：generic 适配面 ──

/** creative-field 单条操作（bounded：set|merge|delete + data）。 */
export interface AuthorFieldPatchOp {
  readonly action: 'set' | 'merge' | 'delete';
  readonly data: unknown;
}

export interface AuthorProfileTargetWitness {
  readonly homePath: string;
  readonly profilePath: string;
  readonly registryPath: string;
  readonly realHomePath: string;
  readonly realOrisonPath: string;
  readonly realRegistryPath: string;
}

export type AuthorApplyTarget =
  | {
      readonly targetKind: 'author-profile-note';
      readonly targetId: 'author_profile';
      readonly note: string;
      /** Append to current content; content edits do not invalidate this root witness. */
      readonly baseline: AuthorProfileTargetWitness;
    }
  | {
      readonly targetKind: 'creative-field';
      /** 不含 'overview'——R6 起为独立 targetKind（见 union 尾部）；applyFieldPatchesWithSkipped 静默跳过 overview（UI 走 project:sync-meta 版本无基线 writer）。 */
      readonly targetId: CreativeFieldKey;
      readonly ops: readonly AuthorFieldPatchOp[];
      /** producer 声明输出版本（≠ baseline.fieldVersion；写入 field metadata）。 */
      readonly outputFieldVersion: number;
      readonly baseline: {
        readonly fieldVersion: number;
        readonly valueSha256: string;
        readonly locked: boolean;
        readonly schemaVersion: 1;
      };
    }
  | {
      readonly targetKind: 'asset-cards';
      readonly targetId: 'asset_cards';
      /** bounded ID-aware 动作（add_card/update_card/remove_card）——非 generic merge。 */
      readonly ops: readonly AssetCardAction[];
      readonly outputFieldVersion: number;
      readonly baseline: {
        readonly fieldVersion: number;
        readonly valueSha256: string;
        readonly locked: boolean;
      };
    }
  | {
      readonly targetKind: 'setting-md';
      readonly targetId: string;
      readonly ops: readonly SettingMdAction[];
      /** Frozen host projection for the exact author-visible file proposal. */
      readonly preview?: {
        readonly before: string;
        readonly after: string;
        readonly created: boolean;
      };
      readonly baseline:
        | { readonly absent: true }
        | { readonly absent: false; readonly fileSha256: string; readonly byteSha256?: string };
    }
  | {
      readonly targetKind: 'chapter-candidate';
      readonly targetId: string;
      readonly runId: string;
      readonly candidate: ChapterCandidate;
      readonly storyDecisions?: readonly StoryDecision[];
      readonly baseline:
        | { readonly mdAbsent: true; readonly yamlMetaVersion: number }
        | {
            readonly mdAbsent: false;
            readonly mdFileSha256: string;
            readonly yamlMetaVersion: number;
          };
    }
  | {
      readonly targetKind: 'story-decision';
      readonly targetId: 'story_decisions';
      /** 既有 decision actions 重放载荷（applyFieldPatches story_decisions 分支形态）。 */
      readonly ops: readonly unknown[];
      readonly baseline: {
        readonly yamlMetaVersion: number;
        readonly decisionsSha256: string;
      };
    }
  | {
      /** MR-6 R6 bounded exact-baseline overview 目标：project meta 子集（project.yaml
       * + json 镜像，project:sync-meta 同一持久层）。非 CreativeFieldKey（project-patch
       * §overview）；effect 时锁内 fresh 读 subset + meta.version 精确比对，writer 仅写
       * 声明的六个键（mirror sync-meta version+1/updated_at 语义）。 */
      readonly targetKind: 'overview';
      readonly targetId: 'overview';
      readonly subset: {
        readonly name?: string;
        readonly logline?: string;
        readonly synopsis?: string;
        readonly genre?: string;
        readonly theme?: string;
        readonly tone?: string;
      };
      /** producer 声明输出 meta 版本（≠ baseline.metaVersion；写进回执 metadata）。 */
      readonly outputMetaVersion: number;
      readonly baseline: {
        readonly metaVersion: number;
        /** sha256(canonicalJson(观测 subset；缺省键省略))——staging 时作者所见状态。 */
        readonly subsetSha256: string;
      };
    };

// ── Proposal payload / manifest ──

/** MR-6 R6 producer metadata（additive 可选；随 payload_json 持久化，不进 manifestHash）。 */
export interface AuthorProducerCandidateMeta {
  readonly candidateKey: string;
  readonly title: string;
  readonly bodyRef: { readonly artifactKey: string; readonly sha256: string };
}

export interface AuthorProducerMetadata {
  /** bridge 家族键 `deep-research:<activityId>:<reportId>`（幂等检索；非 proposalId）。 */
  readonly bridgeKey: string;
  readonly direction: { readonly mode: 'default' | 'custom' | 'combined'; readonly note: string };
  /** 本提案承载的单候选（多候选 = 多提案；targetId 唯一性 lane 规则）。 */
  readonly candidate: AuthorProducerCandidateMeta;
}

export interface AuthorProposalPayload {
  /** 宿主铸造 `p<counter>`（stage 入参缺省时；显式传入需唯一）。 */
  readonly proposalId?: string;
  /** 宿主铸造版本号（stage 始终铸造新版本或幂等 replay 既有版本）。 */
  readonly activityId?: string;
  readonly proposalKind: string;
  readonly sourceRefs: readonly AuthorProposalSourceRef[];
  readonly targets: readonly AuthorApplyTarget[];
  /** 展示摘要（display 字段，不进 manifest hash）。 */
  readonly summaryText: string;
  readonly generatedBy: string;
  /** MR-6 R6 producer bridge 元数据（display 字段族，不进 manifest hash）。 */
  readonly producer?: AuthorProducerMetadata;
  readonly draftChoices?: AuthorDraftChoices;
  readonly parent?: AuthorProposalParent;
}

/** 冻结后的提案版本（宿主视图：payload + 宿主铸造身份）。 */
export interface AuthorProposalVersion {
  readonly proposalId: string;
  readonly version: number;
  readonly activityId?: string;
  readonly proposalKind: string;
  readonly sourceRefs: readonly AuthorProposalSourceRef[];
  readonly targets: readonly AuthorApplyTarget[];
  readonly summaryText: string;
  readonly generatedBy: string;
  /** canonicalJsonHash(manifestPayload)——宿主计算（model 只声明意图）。 */
  readonly manifestHash: string;
  readonly createdAtMs: number;
  readonly draftChoices?: AuthorDraftChoices;
  readonly parent?: AuthorProposalParent;
}

export type AuthorPendingTargetState =
  | 'pending'
  | 'approved'
  | 'applied'
  | 'rejected'
  | 'rejected-conflict'
  | 'reconciliation-waiting'
  | 'blocked';

export interface AuthorSessionCandidate {
  readonly proposal: AuthorProposalVersion;
  readonly targets: readonly {
    readonly targetId: string;
    readonly state: AuthorPendingTargetState;
    readonly selected: boolean;
    readonly actionKey?: string;
    readonly reason?: string;
  }[];
}

export type AuthorSessionPendingResult =
  | {
      readonly status: 'accepted';
      readonly candidates: readonly AuthorSessionCandidate[];
      readonly historicalQualification: 'pre-adapter-outcomes-unrecorded';
    }
  | { readonly status: 'rejected'; readonly reason: string };

export interface AuthorReviseChoicesInput {
  readonly projectPath: string;
  readonly sessionId: string;
  readonly proposalId: string;
  readonly proposalVersion: number;
  readonly manifestHash: string;
  readonly selectedTargetIds: readonly string[];
}

// ── Stage / Decide / Apply / Detail / Repair 输入输出 ──

export interface AuthorStageInput {
  readonly projectPath: string;
  readonly payload: AuthorProposalPayload;
}

export type AuthorStageResult =
  | {
      readonly status: 'accepted';
      readonly proposalId: string;
      readonly version: number;
      readonly manifestHash: string;
      /** 同 proposalId + 完全相同 manifest → replay 既有版本（false = 新铸造）。 */
      readonly replayed: boolean;
    }
  | { readonly status: 'rejected'; readonly reason: string };

export interface AuthorDecideInput {
  readonly projectPath: string;
  readonly proposalId: string;
  readonly proposalVersion: number;
  /** 稳定用户动作键（UI 持有；同键同 payload 幂等 replay，换 payload typed 冲突）。 */
  readonly actionKey: string;
  readonly decision: 'approved' | 'rejected';
  /** 精确选定 targetId 集（排序去重后冻结进决策 payloadHash）。 */
  readonly selectedTargetIds: readonly string[];
  readonly expiresAtMs?: number;
}

export type AuthorDecideResult =
  | {
      readonly status: 'accepted';
      readonly actionKey: string;
      readonly proposalId: string;
      readonly proposalVersion: number;
      readonly manifestHash: string;
      /** canonicalJsonHash(applyParams)——与 native 决策 payloadHash 同函数。 */
      readonly payloadHash: string;
      readonly decision: 'approved' | 'rejected';
      /** true = 同 actionKey 同 payload 幂等 replay（零新 native 决策）。 */
      readonly replayed: boolean;
    }
  | { readonly status: 'rejected'; readonly reason: string };

export interface AuthorApplyInput {
  readonly projectPath: string;
  readonly proposalId: string;
  readonly proposalVersion: number;
  readonly actionKey: string;
}

/** 逐目标索引观察（写成功与索引真相分离；false ≠ 回滚）。 */
export type AuthorIndexObservation =
  | { readonly kind: 'none' }
  | { readonly kind: 'setting-md'; readonly indexed: boolean }
  | { readonly kind: 'asset-cards'; readonly mode: 'async-watcher' };

export type AuthorApplyTargetOutcome =
  | {
      readonly targetId: string;
      readonly status: 'applied';
      readonly occurrenceKey: string;
      /** 既有 writer 语义回执（appliedCount / version / mdPath 等按 targetKind）。 */
      readonly writeReceipt: Record<string, unknown>;
      readonly postHashes: Record<string, string>;
      readonly indexObservation: AuthorIndexObservation;
    }
  | {
      readonly targetId: string;
      readonly status: 'rejected-conflict';
      readonly occurrenceKey: string;
      readonly reason: string;
      readonly detail: { readonly expectedBaseline: unknown; readonly observed: unknown };
    }
  | {
      readonly targetId: string;
      readonly status: 'reconciliation-waiting';
      readonly occurrenceKey: string;
      readonly occurrenceStatus: 'prepared' | 'dispatching' | 'unknown';
      /** 当前目标字节 hash 如实读回（不据此下效果结论）。 */
      readonly currentBytes: Record<string, string | undefined>;
      readonly note: string;
    };

export type AuthorApplyResult =
  | {
      readonly status: 'applied';
      readonly actionKey: string;
      readonly outcomes: readonly AuthorApplyTargetOutcome[];
      /** true = 全部目标 occurrence terminal replay（lost-ACK 只重放已提交结果）。 */
      readonly replayed: boolean;
    }
  | {
      readonly status: 'partially_applied';
      readonly actionKey: string;
      readonly outcomes: readonly AuthorApplyTargetOutcome[];
    }
  | {
      readonly status: 'rejected';
      readonly reason: string;
      readonly outcomes?: readonly AuthorApplyTargetOutcome[];
    }
  | {
      readonly status: 'reconciliation-waiting';
      readonly reason: string;
      readonly outcomes: readonly AuthorApplyTargetOutcome[];
    };

export interface AuthorDecisionView {
  readonly actionKey: string;
  readonly proposalId: string;
  readonly proposalVersion: number;
  readonly manifestHash: string;
  readonly payloadHash: string;
  readonly decisionId: string;
  readonly sessionId: string;
  readonly actor: string;
  readonly decision: 'approved' | 'rejected';
  readonly selectedTargetIds: readonly string[];
  readonly grantedAtMs: number;
  readonly expiresAtMs?: number;
}

export interface AuthorApplyReceiptView {
  readonly occurrenceKey: string;
  readonly targetId: string;
  readonly proposalId: string;
  readonly proposalVersion: number;
  /** occurrence key 内的 sha8(actionKey) 段——原始 actionKey 在 decisions 列表。 */
  readonly actionKeyHash: string;
  readonly status: 'applied' | 'rejected-conflict' | 'reconciliation-waiting';
  readonly occurrenceStatus: string;
  readonly outcome?: AuthorApplyTargetOutcome;
}

export interface AuthorProposalDetailView {
  readonly proposalId: string;
  /** 最新版本在前（append-only 全史保留）。 */
  readonly versions: readonly AuthorProposalVersion[];
  readonly decisions: readonly AuthorDecisionView[];
  readonly receipts: readonly AuthorApplyReceiptView[];
  /** apply 前的如实 stale 披露（当前 refs 相对最高提案版本的变更）。 */
  readonly staleDisclosure: readonly { readonly ref: string; readonly reason: string }[];
}

export type AuthorDetailResult =
  | { readonly status: 'accepted'; readonly view: AuthorProposalDetailView }
  | { readonly status: 'rejected'; readonly reason: string };

export interface AuthorRepairIndexInput {
  readonly projectPath: string;
  readonly proposalId: string;
  readonly proposalVersion: number;
  readonly targetId: string;
  /** 仅修派生索引：目标字节须已是该版本 post-apply 期望 hash，否则 typed 拒。 */
  readonly expectedPostHash?: Record<string, string>;
}

export type AuthorRepairIndexResult =
  | {
      readonly status: 'accepted';
      readonly targetId: string;
      readonly observation: AuthorIndexObservation;
    }
  | { readonly status: 'rejected'; readonly reason: string };
