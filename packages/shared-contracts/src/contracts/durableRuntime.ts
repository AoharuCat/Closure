import { z } from 'zod';
import type { Json, ReplayPolicy, ToolEffect } from './toolGateway';

// ── Durable Run Store 契约（MR-1 S3/S4/S5）──
//
// 项目级耐久运行事实库（<project>/.orison/runtime/runs.sqlite）的类型与消费方契约。
// 权威实现：shell `main/runtime/`（同步 better-sqlite3 repository + 注入式 async facade）。
// 消费方：agent 侧经注入 seam 拿 async facade（DurableRunStore）；shell 装配/恢复
// （mr1-impl）可直接用同步 repository。本文件不得 import agent 或 shell（依赖方向：
// shared-contracts 是最底层）。
//
// 语义合同：task research/durable-run-store.md、pi-child-host-contract.md、
// implementation-contract-freeze.md。不承诺 exactly-once；外部效果按
// intent/prepared→dispatching→confirmed|failed-no-effect|unknown 状态机记账，
// unknown mutation 阻塞资源、永不因 TTL/进程退出/按钮重试自动重放。

// ── 状态词表（封闭枚举，db CHECK 约束同源）──

export const RUN_KINDS = ['dialogue', 'chapter-chain', 'research'] as const;
export type RunKind = (typeof RUN_KINDS)[number];

export const RUN_STATUSES = [
  'queued',
  'running',
  'waiting',
  'paused',
  'recovering',
  'cancelling',
  'cancelled',
  'completed',
  'failed',
  'blocked',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** 终态（sealed）：completed/failed/cancelled 后不可原地复活；后续工作走新关联 run。 */
export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = ['completed', 'failed', 'cancelled'];

export const NODE_STATUSES = [
  'pending',
  'ready',
  'running',
  'waiting',
  'succeeded',
  'failed',
  'cancelled',
  'blocked',
  'superseded',
] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];

export const ATTEMPT_STATUSES = [
  'running',
  'waiting',
  'succeeded',
  'failed',
  'cancelled',
  'unknown',
  'superseded',
] as const;
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];

export const EFFECT_STATES = [
  'prepared',
  'dispatching',
  'confirmed',
  'failed-no-effect',
  'unknown',
  'abandoned',
] as const;
export type EffectState = (typeof EFFECT_STATES)[number];

export const UNKNOWN_DECISIONS = ['adopt-receipt', 'confirmed-not-applied', 'abandon'] as const;
export type UnknownDecision = (typeof UNKNOWN_DECISIONS)[number];

export const CHILD_COMMAND_ACTIONS = ['start', 'recover', 'follow-up'] as const;
export type ChildCommandAction = (typeof CHILD_COMMAND_ACTIONS)[number];

export const CHILD_COMMAND_STATES = [
  'queued',
  'dispatched',
  'consumed',
  'cancelled',
  'rejected',
] as const;
export type ChildCommandState = (typeof CHILD_COMMAND_STATES)[number];

export const CHILD_LIFECYCLES = ['attached-research', 'legacy-detached-background'] as const;
export type ChildLifecycle = (typeof CHILD_LIFECYCLES)[number];

export const RESOURCE_CLAIM_STATES = ['held', 'blocked-unknown', 'released'] as const;
export type ResourceClaimState = (typeof RESOURCE_CLAIM_STATES)[number];

export const BUDGET_RESERVATION_STATES = ['active', 'settled', 'released'] as const;
export type BudgetReservationState = (typeof BUDGET_RESERVATION_STATES)[number];

export const OUTBOX_STATES = ['pending', 'delivered'] as const;
export type OutboxState = (typeof OUTBOX_STATES)[number];

// ── StoreResult 失败词表 ──

export const STORE_FAILURE_REASONS = [
  'not-found',
  'conflict',
  'owner-lost',
  'cancelled',
  'dependency-stale',
  'unavailable',
  'unsupported-version',
  'budget-exhausted',
] as const;
export type StoreFailureReason = (typeof STORE_FAILURE_REASONS)[number];

/**
 * 统一结果 envelope。`detail` 是诊断 token（英文稳定小写串，供日志/测试断言；
 * 非跨包机读协议——消费者不得对 detail 做 === 语义分支，判定只看 reason）。
 * 已冻结的 detail 词表（shell 实现侧统一小写）：
 * lease-expired / lease-mismatch / fence-mismatch / parent-fence-mismatch /
 * revision-mismatch / cancel-generation-stale / sealed / resource-busy /
 * resource-blocked-unknown / artifact-hash-mismatch / artifact-missing /
 * duplicate-payload-conflict / child-active / card-version-changed /
 * input-changed / budget-cap-exceeded / budget-unit-mismatch /
 * budget-lineage-mismatch / continued-run-not-found / lineage-cycle /
 * lineage-ancestor-not-found / lineage-project-mismatch /
 * budget-lineage-fragmented / usage-receipt-invalid /
 * reservation-actual-conflict / reservation-not-active /
 * release-evidence-required / run-terminal / schema-version-newer /
 * native-unavailable / corrupted。
 */
export type StoreResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: StoreFailureReason; detail?: string };

// ── 身份与版本 ──

/**
 * 不可变产物引用。`version` 是宿主数字 artifact version（与领域字符串 versionId 的
 * 映射归宿主）；`hash` 为确定性内容哈希（canonical JSON 或 raw bytes，见
 * DURABLE_HASH_VERSION）；`uri` 指向不可变 payload（inline 或安全 artifact 相对路径）。
 */
export interface VersionedRef {
  id: string;
  version: number;
  hash: string;
  schemaVersion: string;
  uri: string;
}

export const DURABLE_HASH_VERSION = 'sha256-canonical-json-v1';

// ── 租约与 fencing ──

export interface LeaseScope {
  runId: string;
  /** 缺省 = run scheduler lease；有值 = node 执行 lease（须匹配 run 当前 fence）。 */
  nodeId?: string;
}

export interface Lease {
  scope: LeaseScope;
  /** 进程实例 id（随机、不只 PID——PID 复用不是授权）。 */
  ownerInstanceId: string;
  /** 每次 claim 接棒单调 +1，永不重置。 */
  fence: number;
  /** node lease 必须匹配 claim 时的 run scheduler fence。 */
  parentFence?: number;
  /** store clock 毫秒；过期即失去提交权（无论是否被接棒）。 */
  expiresAt: number;
  heartbeatAt: number;
}

// ── Run / Node / Attempt 记录 ──

export interface BudgetCap {
  /** 数值上限（单位由 unit 描述；store 只做原子算术，不解释语义）。 */
  value: number;
  unit: string;
}

export interface RunRecord {
  schemaVersion: 1;
  runId: string;
  projectId: string;
  canonicalProjectRoot: string;
  sessionId: string;
  /** 研究子 run 指向宿主 run（pi-child-host）。子 run 与宿主共享同一预算域：budget 三元组必须与父完全一致，预留/用量沿 parentRunId 边并入同一 lineage 原子累计——子 run 不能另立/重置预算。 */
  parentRunId?: string;
  /** follow-up 新关联执行指向被封存的旧 runtime run（sealed 执行的续链证据）。预算身份（budgetRef+budgetCap）必须与所指 run 完全一致——lineage 共享同一逻辑总预算。 */
  continuedFromRunId?: string;
  kind: RunKind;
  revision: number;
  status: RunStatus;
  input: VersionedRef;
  planRevision: string;
  runtimeRevision: string;
  policyRef: string;
  budgetRef: string;
  budgetCap?: BudgetCap;
  cancelGeneration: number;
  cancelRequestedAt?: number;
  lease?: Lease;
  lastEventSequence: number;
}

export interface NodeDependency {
  nodeId: string;
  output: VersionedRef;
}

export interface NodeRecord {
  runId: string;
  nodeId: string;
  revision: number;
  status: NodeStatus;
  /** 首次执行 = 1；重试/追问开新 attempt，不覆盖旧 attempt。 */
  attempt: number;
  input: VersionedRef;
  dependencies: readonly NodeDependency[];
  outputs: readonly VersionedRef[];
  childSessionId?: string;
  lease?: Lease;
}

export interface AttemptRecord {
  runId: string;
  nodeId: string;
  attempt: number;
  fence: number;
  input: VersionedRef;
  dependencies: readonly NodeDependency[];
  startedAt: number;
  settledAt?: number;
  status: AttemptStatus;
  usageRefs: readonly string[];
  errorCode?: string;
}

// ── Effect intent / 结果 ──

export interface EffectIntent {
  effectId: string;
  operationId: string;
  revision: number;
  runId: string;
  nodeId: string;
  attempt: number;
  fence: number;
  invocationId: string;
  parentInvocationId?: string;
  toolId: string;
  manifestRevision: string;
  /** 本次调用判定的持久化效果面（gateway recordEffectIntent 的 effects）。 */
  effects: readonly ToolEffect[];
  rawArgsHash: string;
  normalizedArgs: Json;
  normalizedArgsHash: string;
  targetResourceIds: readonly string[];
  expectedResourceVersions: readonly VersionedRef[];
  approvalRef?: string;
  policyRevision: string;
  replay: ReplayPolicy;
  state: EffectState;
  receiptRef?: string;
  resultRef?: VersionedRef;
}

export interface EffectResultRecord {
  effectId: string;
  outcome: 'confirmed' | 'failed-no-effect' | 'unknown';
  result?: Json;
  receipt?: Json;
  detail?: string;
  settledAt: number;
  /** 迟到结算（lease/attempt 已失配）被留作 observation 时的记录位。 */
  observedAsStale?: boolean;
}

// ── Checkpoint / 恢复 ──

export interface CheckpointCompletedEntry {
  nodeId: string;
  attempt: number;
  inputHash: string;
  outputs: readonly VersionedRef[];
}

export interface Checkpoint {
  runId: string;
  revision: number;
  planRevision: string;
  completed: readonly CheckpointCompletedEntry[];
  pending: readonly string[];
  /** chain 游标/环计数等 opaque adapter state（宿主 schemaVersion 内解释）。 */
  controlState: VersionedRef;
  sessionCursors: readonly { sessionId: string; lastMessageId?: string }[];
  pendingConfirmationIds: readonly string[];
  unresolvedEffectIds: readonly string[];
  eventSequence: number;
}

export const RECOVERY_ACTIONS = [
  'reuse',
  'retry-read',
  'wait-owner',
  'wait-confirmation',
  'reconcile-effect',
  'invalidate-dependent',
  'blocked',
] as const;
export type RecoveryActionKind = (typeof RECOVERY_ACTIONS)[number];

export interface RecoveryAction {
  nodeId: string;
  action: RecoveryActionKind;
  reason: string;
  effectIds: readonly string[];
}

// ── Outbox（与 mr1-transcript 单一 sink 协同）──

export interface OutboxMessageInput {
  messageId: string;
  payload: Json;
}

export interface OutboxRecord {
  outboxId: string;
  sessionId: string;
  messageId: string;
  /** per-session 单调分配，插入即不可变（不改序、不删行）。 */
  sequence: number;
  payload: Json;
  state: OutboxState;
  createdAt: number;
  deliveredAt?: number;
}

// ── Child binding / command / outcome ──

export interface ResearchBindingRef {
  researchRunId: string;
  researchNodeId: string;
  cardId: string;
  cardVersion: number;
}

export interface ChildBindingRecord {
  bindingId: string;
  projectId: string;
  canonicalProjectRoot: string;
  rootSessionId: string;
  parentSessionId: string;
  /** 稳定逻辑会话 id：跨重启/追问不变；Core Agent 实例可重建。 */
  childSessionId: string;
  roleId: string;
  roleRevision: string;
  runtimeRunId: string;
  runtimeNodeId: string;
  attempt: number;
  fence: number;
  parentFence: number;
  /** opaque 领域身份（MR-6 拥有语义；store 只透传/校验存在性）。 */
  research?: ResearchBindingRef;
  modelAssignmentRef: string;
  /** 权限模式快照（agent PermissionMode 的字符串形态；shared 不 import agent）。 */
  requestedMode: string;
  policyRef: string;
  inheritedPolicyRefs: readonly string[];
  budgetRef: string;
  contextSnapshot: VersionedRef;
  messageCursor?: string;
  cancelScopeId: string;
  lifecycle: ChildLifecycle;
}

export interface ChildCommandRecord {
  commandId: string;
  bindingId: string;
  action: ChildCommandAction;
  expectedCardVersion?: number;
  expectedContextHash: string;
  prompt: VersionedRef;
  state: ChildCommandState;
  /** 关联 runtime run（command 派发须在有效 lease 的 run 内）。 */
  runId?: string;
  enqueuedAt: number;
  dispatchedAt?: number;
  consumedAt?: number;
  /** 同 commandId 重投递命中既有行（不二次入队）时为 true。 */
  deduplicated?: boolean;
}

export interface ChildOutcomeRecord {
  commandId: string;
  bindingId: string;
  childSessionId: string;
  runtimeRunId: string;
  runtimeNodeId: string;
  attempt: number;
  fence: number;
  status: 'completed' | 'failed' | 'cancelled' | 'waiting' | 'outcome-unknown';
  outputRefs: readonly VersionedRef[];
  lastMessageId?: string;
  usageRefs: readonly string[];
  unresolvedEffectIds: readonly string[];
  recordedAt: number;
  /** 迟到 outcome（fence/cancelGeneration 失配）只作 observation 时的标记。 */
  observedAsStale?: boolean;
}

// ── 预算与 usage ──

/**
 * 预算预留。**lineage 语义**：预算域 = continuedFromRunId 链（含分支 follow-up），
 * 不是单 run——reserve/settle 的裁决都按域内 Σactive + Σknown 计算（M0 合同：
 * 封存执行与 follow-up 保持同一逻辑总预算，新关联 run 不能重置/扩张）。
 */
export interface BudgetReservationRecord {
  reservationId: string;
  runId: string;
  amount: number;
  unit: string;
  /**
   * 'active' = 占用容量（进入 Σactive）。settle 无 actualAmount 时**不**转 settled
   * （unknown 成本不得凭缺值清零释放）——state 保持 active 并打 settledUnknownAt 标记
   * （保守占用直到可信对账）；有 actualAmount 才转 settled 并落 synthetic usage receipt。
   */
  state: BudgetReservationState;
  createdAt: number;
  settledAt?: number;
  /** settle 缺 actualAmount 的保守占用标记（state 仍 active）。 */
  settledUnknownAt?: number;
  releasedAt?: number;
  /** release 审计：安全核对证据与操作者（release 仅经人工对账路径）。 */
  releaseEvidenceRef?: string;
  releaseActorSessionId?: string;
}

export interface UsageReceiptDraft {
  /** 稳定去重 id：同 usageId 重投递不重复计费（幂等 receipt）。 */
  usageId: string;
  scopeKind: 'run' | 'node' | 'attempt' | 'child' | 'invocation';
  scopeId: string;
  provider?: string;
  model?: string;
  /** null = unknown（unknown ≠ 0；永不回填假值）。 */
  promptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  costValue?: number | null;
  costUnit?: string;
  /** 显式 unknown 标记（估算/预留未核实时 true；与字段 null 并存）。 */
  unknown?: boolean;
  reservationId?: string;
  raw?: Json;
}

export interface UsageReceiptRecord extends UsageReceiptDraft {
  runId: string;
  late: boolean;
  recordedAt: number;
}

// ── Opaque 领域接纳缝（bounded trusted synchronous extension）──

/**
 * 宿主注册的可信同步校验器：纯函数、无 IO、无模型 SQL、无任意 async callback。
 * 返回 ok=false 即整体拒收（不部分采纳）。
 */
export type DomainAcceptanceValidator = (
  payload: Json,
  manifest: Json,
) => { ok: true; projection?: Json } | { ok: false; error: string };

export interface DomainAcceptanceInput {
  acceptanceId: string;
  runId: string;
  nodeId?: string;
  attempt?: number;
  bindingId?: string;
  commandId?: string;
  /** 领域 manifest（opaque Json；校验器解释）。 */
  manifest: Json;
  /** 已 stage 的不可变 artifact（事务外落盘 + hash；事务内只登记引用）。 */
  artifact: VersionedRef;
  payload: Json;
  validatorName: string;
  expectedCardVersion?: number;
  approvalRef?: string;
}

export interface DomainAcceptanceRecord {
  acceptanceId: string;
  runId: string;
  nodeId?: string;
  attempt?: number;
  bindingId?: string;
  commandId?: string;
  validatorName: string;
  manifest: Json;
  artifact: VersionedRef;
  projection?: Json;
  approvalRef?: string;
  acceptedAt: number;
}

// ── 运行事件（审计/诊断投影）──

export interface RunEventRecord {
  runId: string;
  sequence: number;
  kind: string;
  detail?: Json;
  createdAt: number;
}

// ── async 消费方 facade（agent 注入 seam 形态）──
//
// 全部方法 async（shell 侧由同步 repository 包装；事务保持短 BEGIN IMMEDIATE，
// 事务内无网络/FS/模型 await——外部 stage 在事务外完成，事务内只登记引用）。

export interface DurableRunStore {
  // 生命周期
  close(): Promise<void>;

  // run / lease / cancel
  createRun(record: RunRecord): Promise<StoreResult<RunRecord>>;
  readRun(runId: string): Promise<StoreResult<RunRecord>>;
  claim(input: {
    scope: LeaseScope;
    ownerInstanceId: string;
    expectedRevision: number;
    parentFence?: number;
    ttlMs: number;
  }): Promise<StoreResult<Lease>>;
  heartbeat(lease: Lease): Promise<StoreResult<Lease>>;
  /** trusted control-plane：不需要 worker lease（故障 worker 也须可被用户停）。无活动 lease 时直接终态 cancelled；有则转 cancelling 由持约 worker 收敛。 */
  requestCancel(input: {
    runId: string;
    expectedRevision?: number;
    reason: string;
  }): Promise<StoreResult<RunRecord>>;
  /** 终态封存（completed/failed/cancelled）。sealed 后一切 worker 提交路径拒收。 */
  sealRun(input: {
    lease: Lease;
    status: 'completed' | 'failed' | 'cancelled';
    expectedRevision: number;
    cancelGeneration: number;
  }): Promise<StoreResult<RunRecord>>;

  // node / attempt / artifact / checkpoint
  registerArtifact(input: {
    id: string;
    version: number;
    hash: string;
    schemaVersion: string;
    uri: string;
    inlinePayload?: Json;
  }): Promise<StoreResult<VersionedRef>>;
  /** DAG 节点登记（pending 态；幂等——同 shape 重登记 ok，异 shape conflict）。 */
  registerNode(input: {
    runId: string;
    nodeId: string;
    input: VersionedRef;
    dependencies: readonly NodeDependency[];
    childSessionId?: string;
  }): Promise<StoreResult<NodeRecord>>;
  readNode(input: { runId: string; nodeId: string }): Promise<StoreResult<NodeRecord>>;
  startAttempt(input: {
    lease: Lease;
    expectedNodeRevision: number;
    input: VersionedRef;
    dependencies: readonly NodeDependency[];
    cancelGeneration: number;
  }): Promise<StoreResult<AttemptRecord>>;
  commitNode(input: {
    lease: Lease;
    expectedNodeRevision: number;
    attempt: number;
    outputs: readonly VersionedRef[];
    controlState?: VersionedRef;
    cancelGeneration: number;
    outbox?: readonly { sessionId: string; messages: readonly OutboxMessageInput[] }[];
  }): Promise<StoreResult<Checkpoint>>;
  /** 显式失败结算：attempt failed + node failed（可再 claim 新 attempt；旧 attempt 保留）。 */
  failNode(input: {
    lease: Lease;
    expectedNodeRevision: number;
    attempt: number;
    errorCode?: string;
    cancelGeneration: number;
  }): Promise<StoreResult<NodeRecord>>;
  readCheckpoint(runId: string): Promise<StoreResult<Checkpoint>>;
  planRecovery(runId: string): Promise<StoreResult<readonly RecoveryAction[]>>;

  // effect 生命周期
  prepareEffect(input: {
    lease: Lease;
    intent: Omit<EffectIntent, 'revision' | 'state'>;
    cancelGeneration: number;
  }): Promise<StoreResult<EffectIntent>>;
  /** 成功返回后 adapter 才可派发外部调用（resource claims 在此原子获取）。 */
  markDispatching(input: {
    lease: Lease;
    effectId: string;
    cancelGeneration: number;
  }): Promise<StoreResult<EffectIntent>>;
  /**
   * gateway recordEffectIntent 钩子的组合缝：prepare 成功后立即 markDispatching（同一
   * 调用）。两步各自短事务——两步间崩溃 = prepared 态（可证明未派发，恢复安全重试）；
   * dispatch 失败（resource-busy 等）保留 prepared intent 供恢复重试，不丢弃授权记录。
   */
  prepareAndDispatchEffect(input: {
    lease: Lease;
    intent: Omit<EffectIntent, 'revision' | 'state'>;
    cancelGeneration: number;
  }): Promise<StoreResult<EffectIntent>>;
  readEffect(effectId: string): Promise<StoreResult<EffectIntent>>;
  settleEffect(input: {
    lease: Lease;
    effectId: string;
    cancelGeneration: number;
    outcome: 'confirmed' | 'failed-no-effect' | 'unknown';
    result?: Json;
    receipt?: Json;
    detail?: string;
    usages?: readonly UsageReceiptDraft[];
    outbox?: readonly { sessionId: string; messages: readonly OutboxMessageInput[] }[];
  }): Promise<StoreResult<EffectIntent>>;
  resolveUnknown(input: {
    lease: Lease;
    effectId: string;
    expectedRevision: number;
    decision: UnknownDecision;
    evidenceRef: string;
    actorSessionId: string;
  }): Promise<StoreResult<EffectIntent>>;
  /** abandon 后的人工资源解除（须安全核对证据；不自动触发）。 */
  releaseResourceClaim(input: {
    resourceId: string;
    evidenceRef: string;
    actorSessionId: string;
  }): Promise<StoreResult<{ resourceId: string }>>;

  // outbox（mr1-transcript 单一 sink 协同）
  enqueueOutbox(input: {
    sessionId: string;
    messages: readonly OutboxMessageInput[];
  }): Promise<StoreResult<readonly OutboxRecord[]>>;
  listPendingOutbox(sessionId?: string): Promise<StoreResult<readonly OutboxRecord[]>>;
  /** 仅在 sink flush 确认后调用（delivered 幂等）。 */
  acknowledgeOutbox(input: {
    outboxIds: readonly string[];
  }): Promise<StoreResult<readonly OutboxRecord[]>>;

  // child binding / command / outcome
  upsertChildBinding(binding: ChildBindingRecord): Promise<StoreResult<ChildBindingRecord>>;
  enqueueChildCommand(input: {
    commandId: string;
    bindingId: string;
    action: ChildCommandAction;
    expectedCardVersion?: number;
    expectedContextHash: string;
    prompt: VersionedRef;
    runId: string;
    cancelGeneration: number;
  }): Promise<StoreResult<ChildCommandRecord>>;
  markCommandDispatched(input: {
    commandId: string;
    lease: Lease;
    cancelGeneration: number;
  }): Promise<StoreResult<ChildCommandRecord>>;
  recordChildOutcome(outcome: ChildOutcomeRecord): Promise<StoreResult<ChildOutcomeRecord>>;
  /** 取消一个 cancel scope（attached-research 后代级联；不触碰其他 scope/chat turn）。 */
  requestCancelScope(input: {
    cancelScopeId: string;
    reason: string;
    actorSessionId: string;
  }): Promise<StoreResult<{ cancelledCommandIds: readonly string[] }>>;

  // budget / usage
  /**
   * 原子预留：writer 事务内按**预算 lineage**（continuedFromRunId 链全域，含分支）
   * 裁决 `Σ(active reservations) + Σ(known usage cost) + amount ≤ lineage budgetCap`。
   * 封存 run 的既有消耗同样计入——新关联 run 不能重置/扩张原预算。
   */
  reserveBudget(input: {
    runId: string;
    reservationId: string;
    amount: number;
    unit: string;
  }): Promise<StoreResult<BudgetReservationRecord>>;
  /**
   * 结算预留。有 actualAmount → settled + synthetic usage receipt（`reservation-usage:<id>`）
   * 同事务落账进入 Σknown；缺 actualAmount → **不释放容量**（unknown ≠ 0），state 保持
   * active + settledUnknownAt 标记，直到真实回执（recordUsageReceipts 带 reservationId
   * + 已知成本）到达时收敛。
   */
  settleReservation(input: {
    reservationId: string;
    actualAmount?: number;
  }): Promise<StoreResult<BudgetReservationRecord>>;
  /** 人工对账解除（须证据 + 操作者；不因 TTL/取消/封存/新执行自动发生）。 */
  releaseReservation(input: {
    reservationId: string;
    evidenceRef: string;
    actorSessionId: string;
  }): Promise<StoreResult<BudgetReservationRecord>>;
  /**
   * usage 回执落账（幂等去重按 usageId 全载荷身份：同 id 同载荷 = 幂等返回既有行；
   * 同 id 异载荷 = duplicate-payload-conflict，不覆写不静默授权第二次操作）。
   * 迟到/取消后/封存后回执照实留账（late 标记），仍计入 lineage 累计预算。
   */
  recordUsageReceipts(input: {
    runId: string;
    receipts: readonly UsageReceiptDraft[];
  }): Promise<StoreResult<readonly UsageReceiptRecord[]>>;
  recordLateUsage(input: {
    runId: string;
    receipts: readonly UsageReceiptDraft[];
  }): Promise<StoreResult<readonly UsageReceiptRecord[]>>;

  // opaque 领域接纳缝
  acceptDomainArtifact(input: DomainAcceptanceInput): Promise<StoreResult<DomainAcceptanceRecord>>;
}

// ── 跨包 wire 校验（IPC/装配边界用；db 侧另有 CHECK 约束）──

export const versionedRefSchema = z.object({
  id: z.string().min(1),
  version: z.number().int().nonnegative(),
  hash: z.string().min(1),
  schemaVersion: z.string().min(1),
  uri: z.string().min(1),
});

export const outboxMessageInputSchema = z.object({
  messageId: z.string().min(1),
  payload: z.unknown(),
});

export const usageReceiptDraftSchema = z.object({
  usageId: z.string().min(1),
  scopeKind: z.enum(['run', 'node', 'attempt', 'child', 'invocation']),
  scopeId: z.string().min(1),
  provider: z.string().optional(),
  model: z.string().optional(),
  promptTokens: z.number().int().nonnegative().nullable().optional(),
  completionTokens: z.number().int().nonnegative().nullable().optional(),
  totalTokens: z.number().int().nonnegative().nullable().optional(),
  costValue: z.number().finite().nonnegative().nullable().optional(),
  costUnit: z.string().optional(),
  unknown: z.boolean().optional(),
  reservationId: z.string().optional(),
  raw: z.unknown().optional(),
});

export const childOutcomeRecordSchema = z.object({
  commandId: z.string().min(1),
  bindingId: z.string().min(1),
  childSessionId: z.string().min(1),
  runtimeRunId: z.string().min(1),
  runtimeNodeId: z.string().min(1),
  attempt: z.number().int().positive(),
  fence: z.number().int().nonnegative(),
  status: z.enum(['completed', 'failed', 'cancelled', 'waiting', 'outcome-unknown']),
  outputRefs: z.array(versionedRefSchema),
  lastMessageId: z.string().optional(),
  usageRefs: z.array(z.string()),
  unresolvedEffectIds: z.array(z.string()),
  recordedAt: z.number().int().nonnegative(),
  observedAsStale: z.boolean().optional(),
});
