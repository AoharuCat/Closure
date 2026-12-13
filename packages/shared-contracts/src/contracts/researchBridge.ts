// ── MR-6 R1 / MR-3 唯一集成 owner：host-native 研究卡桥 DTO（JSON-safe）──
//
// 边界（module-boundaries）：shell 持 pi-durable Harness/Storage/DB/文件/凭据；
// agent/未来 MR6 域层只消费本文件的注入接口，不 import shell runtime。载荷全部
// JSON 可表达（研究身份 ↔ native conversation/task/submission 的映射由 host 落
// 库并经本 DTO 回读；caller 不持 branded native id，不强转）。
//
// R1 有限范围（m6-r1-shared-bridge-brief）：
// - 一条公开研究车道：durable run 绑定 + 稳定研究卡（ownerless conversation）+
//   typed 不可变 artifact 接受（同一 native commit 内复核 CURRENT 资格后落账）。
// - first-party 本地 source-read 生产者（实际 bytes → hash 快照 → host 签发修订）。
// - 冻结有限预算（round/attempt/token/wall-time/concurrency）在 host 入口登记、
//   物理调用前消费；unknown 费用/效果不得记零。
// - 可冷恢复的 durable task（typed persisted input + executorVersion resolver）。
// 搜索/web/MCP 生产者、完整研究 DAG、作者 canon 写入仍是 R2..R6，不在此处。

import { z } from 'zod';
import { craftClaimSchema, craftCardCategorySchema } from './closure-craft-card';
import type { ModelRef } from '../ipc';
import type { GenerateFallbackEntry } from './generation';
import type { PiNativeToolSpec } from './piDialoguePorts';

// ── 预算（host 入口冻结；非 caller 可变建议）──

/** 冻结的有限预算（run 级；创建时落库，之后不可变）。全部必填——R1 不设隐式默认。 */
export interface ResearchBudgetSpec {
  /** 每张卡每次 command 的 assistant 轮上限（既有 turn 轮保险丝消费）。 */
  readonly maxRoundsPerCard: number;
  /** 每张卡每次 command 的物理模型 attempt 上限（admission 事务内递增消费）。 */
  readonly maxModelAttemptsPerCard: number;
  /** run 级 token 上限（settled usage 累计；unknown usage 保守阻断后续物理调用）。 */
  readonly maxTotalTokens: number;
  /** run 级墙钟上限（admission 时比对 run 起点）。 */
  readonly wallTimeMs: number;
  /** run 级并发研究卡任务上限（新任务接纳时检查）。 */
  readonly maxConcurrentCardTasks: number;
}

/** 预算谱系（run 身份的一部分；跨 command/follow-up 保留）。 */
export interface ResearchBudgetLineage {
  readonly lineageId: string;
  readonly issuer: string;
}

/** 预算消费事实（host 观察真值；unknown 不得归零）。 */
export interface ResearchBudgetFacts {
  readonly roundsCommitted: number;
  readonly modelAttemptsAdmitted: number;
  readonly totalTokensSettled: number;
  /** 任一 settled attempt 的 usage 缺失/unknown → true（后续物理调用保守拒绝）。 */
  readonly hasUnknownUsage: boolean;
  readonly wallElapsedMs: number;
}

// ── run / 卡绑定（业务身份 ↔ native 身份映射，host 验证后签发）──

/** 研究卡 run 的完整绑定（typed host 事实；receipt/行/doc 同源）。 */
export interface ResearchCardBinding {
  readonly researchRunId: string;
  readonly cardId: string;
  readonly cardVersion: number;
  readonly commandId: string;
  /** 本研究卡 run 行（closure_research_card_runs.run_id；`pi-research-run-*`）。 */
  readonly cardRunId: string;
  readonly conversationId: string;
  readonly nativeTaskId: string;
  /** native 提交的 requestId（crash 恢复对账键）。 */
  readonly submissionRequestId: string;
  /** 业务输入修订（caller 域计数）与 native 准入修订（authority 行计数）各自显式。 */
  readonly domainInputRevision: number;
  readonly nativeAdmittedInputRevision: number;
  readonly attempt: number;
  readonly ownerEpoch: number;
  readonly cancelGeneration: number;
  readonly budgetLineage: ResearchBudgetLineage;
}

export type ResearchCardRunStatus = 'running' | 'completed' | 'aborted' | 'failed' | 'quarantined';

/** runResearchCard 的回执（host 读 durable 行/doc 真值构造）。 */
export interface ResearchCardRunRecord {
  readonly binding: ResearchCardBinding;
  readonly status: ResearchCardRunStatus;
  /** quarantined 时的对账证据（submission 状态/观察时间；无则为空）。 */
  readonly quarantineEvidence?: {
    readonly submissionStatus: string;
    readonly observedAtMs: number;
    readonly note: string;
  };
  readonly budgets: ResearchBudgetSpec;
  readonly budgetFacts: ResearchBudgetFacts;
  readonly resolvedModel?: { readonly providerId: string; readonly modelId: string };
}

export interface ResearchCardRunResult {
  readonly status: 'completed' | 'aborted' | 'error';
  readonly run: ResearchCardRunRecord;
  readonly content?: string;
  readonly error?: string;
}

/** runResearchCard 入参（JSON-safe；tools 显式选择语义同 PiNativeCardRunInput）。 */
export interface ResearchCardRunInput {
  readonly projectPath: string;
  readonly researchRunId: string;
  readonly cardId: string;
  readonly cardVersion: number;
  readonly commandId: string;
  readonly content: string;
  /** caller 域输入修订（每次 follow-up 递增；同 command 同载荷幂等，异载荷冲突）。 */
  readonly domainInputRevision: number;
  readonly modelRef: ModelRef;
  readonly systemPrompt?: string;
  readonly tools: readonly PiNativeToolSpec[];
  readonly permissionMode: string;
  readonly media?: readonly string[];
  /** 准入时冻结的 source 修订（键 `source:<sourceKey>`；host 签发，非 caller 自报）。 */
  readonly sourceRevisions?: Readonly<Record<string, string>>;
  readonly budgets: ResearchBudgetSpec;
  readonly budgetLineage: ResearchBudgetLineage;
  readonly executorVersion: string;
  readonly fallbacks?: readonly GenerateFallbackEntry[];
  readonly abort?: AbortSignal;
  readonly onEvent?: (event: unknown) => void;
}

// ── first-party 本地 source-read 生产者（R1 唯一生产者形态）──

export type ResearchSourceRange =
  | { readonly kind: 'full' }
  | { readonly kind: 'lines'; readonly start: number; readonly end: number }
  | {
      readonly kind: 'web-observation';
      readonly materialId: string;
      readonly revisionId: string;
      readonly observationId: string;
      readonly step?: number;
    }
  | {
      readonly kind: 'media-time';
      readonly materialId: string;
      readonly revisionId: string;
      readonly startMs: number;
      readonly endMs: number;
      readonly transcriptRevisionId?: string;
    }
  | {
      readonly kind: 'media-frames';
      readonly materialId: string;
      readonly revisionId: string;
      readonly frameIds: readonly string[];
      readonly observationPath: string;
      readonly observationHash: string;
    }
  | {
      readonly kind: 'transcript-cues';
      readonly materialId: string;
      readonly revisionId: string;
      readonly cueIds: readonly string[];
    };

/** Source bytes/metadata were read; pixels/audio are consumed only through their qualified transport. */
export interface ResearchSourceEvidence {
  readonly materialId: string;
  readonly sourceId: string;
  readonly revisionId: string;
  readonly originalEvidenceHash: string;
  readonly derivedTextHash?: string;
  readonly recipe: { readonly id: string; readonly version: string | number };
  readonly artifactPaths: readonly string[];
  readonly transcriptRevisions?: readonly {
    readonly revisionId: string;
    readonly sourceByteHash: string;
    readonly transcriptHash: string;
    readonly offsetMs: number;
    readonly calibrated: boolean;
    readonly recipe: string;
  }[];
  readonly frameEvidence?: readonly import('./media-evidence').MediaFrameEvidence[];
  readonly webActionBefore?: import('./browser-research').WebSnapshotRevision['actionBefore'];
  readonly requested: ResearchSourceRange;
  readonly covered: readonly ResearchSourceRange[];
  readonly uncovered: readonly { readonly range: ResearchSourceRange; readonly reason: string }[];
  readonly modalities: readonly ('text' | 'rendered-text' | 'subtitles' | 'frames' | 'audio')[];
  readonly limitations: readonly string[];
}

export interface ResearchSourceReadRequest {
  readonly projectPath: string;
  readonly researchRunId: string;
  /** 研究域 source 键（修订命名空间；如 `material:main-notes`）。 */
  readonly sourceKey: string;
  /** 项目内相对路径（host pathGuard 校验；`.orison` 内部拒绝）。 */
  readonly relativePath: string;
  readonly encoding?: 'utf-8';
  readonly range?: ResearchSourceRange;
  /** 显式钉住旧快照（披露有新版；不绕过 access/权限检查）。 */
  readonly pinRevision?: string;
  /** 绑定到的实际 native occurrence（研究卡上下文；host 侧驱动时提供）。 */
  readonly occurrence?: {
    readonly conversationId?: string;
    readonly taskId?: string;
    readonly commandId?: string;
  };
}

/** 不可变 source 快照回执（host 事实：一次实际读取的 raw/decoded hash 与范围）。 */
export interface ResearchSourceSnapshotReceipt {
  readonly snapshotId: string;
  readonly researchRunId: string;
  readonly sourceKey: string;
  readonly relativePath: string;
  /** 本次读取实际观测的 host 签发修订（`rev<N>`，run 内单调）。 */
  readonly revision: string;
  readonly pinned: boolean;
  readonly rawSha256: string;
  readonly decodedSha256: string;
  readonly byteLength: number;
  readonly charLength: number;
  readonly encoding: string;
  readonly range: ResearchSourceRange;
  /** 截断（范围外仍有内容）如实标注，不静默。 */
  readonly truncated: boolean;
  readonly readAtMs: number;
  readonly occurrence?: ResearchSourceReadRequest['occurrence'];
  readonly evidence?: ResearchSourceEvidence;
}

export interface ResearchSourceReadFailure {
  readonly status: 'denied' | 'missing' | 'unreadable';
  readonly reason: string;
}

export type ResearchSourceReadResult =
  | {
      readonly status: 'read';
      readonly content: string;
      readonly receipt: ResearchSourceSnapshotReceipt;
      /** pin 时披露的较新修订（如果存在且未被钉住）。 */
      readonly newerRevision?: string;
    }
  | { readonly status: 'failed'; readonly failure: ResearchSourceReadFailure };

// ── artifact staging + 同事务 typed 接受 ──

/** staged artifact 引用（host 先 flush 后哈希的字节事实）。 */
export interface ResearchArtifactStagingRef {
  readonly blobKey: string;
  readonly byteLength: number;
  readonly sha256: string;
}

/** 完整不可变 manifest（接受前由 caller 组装、host 复核 hash/refs）。 */
export interface ResearchArtifactManifest {
  readonly researchRunId: string;
  readonly cardId: string;
  readonly artifactKey: string;
  readonly artifactVersion: number;
  readonly kind: string;
  readonly bytes: ResearchArtifactStagingRef;
  /** 产出本次 artifact 的实际绑定（与行内当前值逐项比对）。 */
  readonly producedBy: ResearchCardBinding;
  /** 消费的 source 快照（exact refs；接受时比对当前修订）。 */
  readonly sourceRefs: readonly {
    readonly sourceKey: string;
    readonly revision: string;
    readonly snapshotId: string;
  }[];
  readonly budgets: ResearchBudgetSpec;
  readonly actor: string;
  readonly createdAtMs: number;
}

/** typed 接受回执（host 事实：同一 native commit 内复核通过后签发）。 */
export interface ResearchArtifactReceipt {
  readonly receiptId: string;
  readonly manifestSha256: string;
  readonly acceptedAtMs: number;
  readonly manifest: ResearchArtifactManifest;
  /** 接受时点冻结的资格快照（复核证据）。 */
  readonly qualification: {
    readonly cardRunStatus: ResearchCardRunStatus;
    readonly ownerEpoch: number;
    readonly cancelGeneration: number;
    readonly sourceRevisions: Readonly<Record<string, string>>;
    readonly budgetFacts: ResearchBudgetFacts;
  };
}

export type ResearchArtifactAcceptance =
  | { readonly status: 'accepted'; readonly receipt: ResearchArtifactReceipt }
  | { readonly status: 'replayed'; readonly receipt: ResearchArtifactReceipt }
  | {
      readonly status: 'conflict';
      readonly reason: string;
      readonly recordedManifestSha256?: string;
    }
  | { readonly status: 'rejected'; readonly reason: string };

// ── run 级投影（只读；供未来 MR6 域层消费）──

export interface ResearchRunRecord {
  readonly researchRunId: string;
  readonly nodeId?: string;
  readonly projectPath: string;
  readonly status: 'active' | 'cancelled' | 'waiting-reconciliation';
  readonly cancelGeneration: number;
  readonly ownerEpoch: number;
  readonly budgets: ResearchBudgetSpec;
  readonly budgetLineage: ResearchBudgetLineage;
  readonly budgetFacts: ResearchBudgetFacts;
  readonly sourceManifest: Readonly<
    Record<
      string,
      { readonly revision: string; readonly snapshotId: string; readonly rawSha256: string }
    >
  >;
  readonly cardIds: readonly string[];
  /** 已接受 artifact 的 receipt doc key（有界最近窗口；MR-6 R1 接受证据投影）。 */
  readonly acceptedArtifactKeys: readonly string[];
  readonly createdAtMs: number;
}

/** Internal analysed research drafts only: source identity and consumed modalities come from Main. */
export const researchMediaCandidateInputSchema = z
  .object({
    observationToken: z.string().regex(/^[0-9a-f]{64}$/),
    candidates: z
      .array(
        z
          .object({
            claim: craftClaimSchema
              .extend({
                condensed: z.string().min(1).max(8000),
                points: z.array(z.string().min(1).max(2000)).max(24),
                scenarios: z.array(z.string().min(1).max(2000)).max(24),
                counterexamples: z.array(z.string().min(1).max(2000)).max(24),
              })
              .strict(),
            category: craftCardCategorySchema,
            termId: z.string().regex(/^term-[0-9a-f]{8}$/),
            confidence: z.number().min(0).max(1),
            tags: z.array(z.string().min(1).max(200)).max(16),
            observation: z.string().min(1).max(16000),
            limitations: z.array(z.string().min(1).max(2000)).max(24),
          })
          .strict(),
      )
      .min(1)
      .max(12)
      .optional(),
  })
  .strict();
export type ResearchMediaCandidateInput = z.infer<typeof researchMediaCandidateInputSchema>;

/** Research tools policy: read-only observations stay 'read', while disk-writing / potentially billed ingest tools are explicitly 'write'. */
export const RESEARCH_TOOL_POLICY = {
  browser_start: { capability: 'read', persists: true },
  browser_action: { capability: 'read', persists: true },
  browser_observe: { capability: 'read', persists: true },
  browser_list: { capability: 'read', persists: false },
  browser_close: { capability: 'read', persists: false },
  media_observe: { capability: 'read', persists: true },
  media_subtitles: { capability: 'read', persists: false },
  research_media_candidate: { capability: 'read', persists: true },
  media_transcribe: { capability: 'write', persists: true },
  video_fetch_evidence: { capability: 'write', persists: true },
} as const;
export function researchToolPolicy(
  toolId: string,
): { readonly capability: 'read' | 'write'; readonly persists: boolean } | undefined {
  return Object.hasOwn(RESEARCH_TOOL_POLICY, toolId)
    ? RESEARCH_TOOL_POLICY[toolId as keyof typeof RESEARCH_TOOL_POLICY]
    : undefined;
}
