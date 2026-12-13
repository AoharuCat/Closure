// ── MR-3 D1：pi-durable 五个公开接缝（D-PORT-01..05）的跨包 DTO ──
//
// 新增 additive 契约：pi-durable Harness/Session 接入层的宿主事实行、模型 invocation
// carrier 与 factory 选项。agent/UI 层只消费这些 JSON DTO，不接触 pi-durable、
// better-sqlite3 或 DB 连接（module-boundaries：shell 持库与凭据，业务只收注入合同）。
// 类型与 `contracts/durableRuntime.ts`（MR-1 schema7 词汇）同层并存；D1 不改动后者。

/** D-PORT-01：随每个物理模型请求 options.metadata 携带的可信调用身份（上游补丁注入）。 */
export const INVOCATION_CARRIER_KEY = 'org.closure.invocation';

/** carrier 内容 = pi-durable runtime 的精确身份；宿主不得从消息内容或全局状态猜测。 */
export interface PiInvocationCarrier {
  /** Main-derived protocol/price snapshot envelope; never inferred from model names. */
  readonly budgetEnvelope?: PiBudgetCostEnvelope;
  readonly plan?: import('./chatgptPlanAccounting').ChatgptPlanBinding;
  /** Main-only external carrier policy, compared with its frozen native turn controls. */
  readonly cliBudget?: import('./cliBridge').CliObservedBudget;
  readonly conversationId: string;
  readonly task: string;
  readonly phase: 'generation' | 'generation-poll' | 'compaction-summary' | (string & {});
  readonly attempt?: number;
  readonly cutoff?: string;
  readonly firstKept?: string;
  readonly model: { readonly provider: string; readonly modelId: string };
  /**
   * D5 run-budget（§5e.3 修正）：VALIDATED 硬限额（trusted 注册面
   * GatewayModelsHandle.setModelHardLimits——main-process 唯一写者；catalog 估计值
   * 不再进预算路径）。仅 wrapper 写入；caller/patch 不设置——缺失即无可证上界，
   * budget-required 请求 typed 拒（no-justifiable-request-bound）。
   */
  readonly modelHardLimits?: {
    readonly contextWindow: number;
    readonly maxOutputTokens: number;
    readonly provenance: string;
    readonly version: 1;
    readonly plan?: import('./chatgptPlanAccounting').ChatgptPlanInherentBound;
  };
}

/** 物理模型请求 attempt 状态（长寿命：迟到 usage/unknown 不随任务终态消失）。 */
export const PI_ATTEMPT_STATUSES = [
  'admitted',
  'dispatching',
  'settled',
  'denied',
  'unknown',
] as const;
export type PiAttemptStatus = (typeof PI_ATTEMPT_STATUSES)[number];

/** gateway leaf occurrence 状态（与 MR-1 EFFECT_STATES 对齐的 D1 子集）。 */
export const PI_OCCURRENCE_STATUSES = [
  'prepared',
  'dispatching',
  'confirmed',
  'failed-no-effect',
  'unknown',
] as const;
export type PiOccurrenceStatus = (typeof PI_OCCURRENCE_STATUSES)[number];

/** D-PORT-02：native submission 的宿主消费绑定（same key + full payload hash）。 */
export interface PiSubmissionBinding {
  readonly conversationId: string;
  readonly requestId: string;
  readonly payloadHash: string;
  readonly actor: string;
  readonly inputRevision?: string;
  readonly policyRevision?: string;
  readonly runBinding?: string;
  readonly createdAtMs: number;
}

/** D-PORT-03：领域屏障决定（proceed/end/wait/hold）。 */
export const PI_BOUNDARY_ACTIONS = ['proceed', 'end', 'wait', 'hold'] as const;
export type PiBoundaryAction = (typeof PI_BOUNDARY_ACTIONS)[number];

/** D-PORT-04：summary placement 的 provenance 行（与 placement 同事务提交）。 */
export interface PiCompactionProvenance {
  readonly summaryEntryId: string;
  readonly conversationId: string;
  readonly firstKept: string;
  readonly reason: string;
  readonly sourceEntryIds: readonly string[];
  readonly sourceHead?: string;
  readonly summarySha256: string;
  readonly attemptId?: string;
}

/** 模型物理请求准入的外部裁决缝（预算/策略由宿主注入；D1 内核只要求硬门存在）。 */
export interface PiModelAdmissionGuard {
  (carrier: PiInvocationCarrier): { ok: true } | { ok: false; reason: string };
}

// ── D5：native originating-run token 预算/预留 DTO（binding_json/outcome_json additive）──
//
// 冻结域 = 原生 parent submission/turn binding（project + 原始 conversation + request
// 绑定身份）；parent 与所有 attached children/one-shots/retries 共享同一冻结块副本。
// 天花板只来自显式 finite declared run budget：research parent 用既有宿主已批
// maxTotalTokens；ordinary parent 用宿主已批 run plan 的 typed finite total-token cap
// （宿主解析加载；renderer/caller 提供的数值/路径/approved 不是权威）。无新
// ledger/表/issuer/scheduler；MR-1 schema7 与上游 durable_schema 不变。

/** Stage 2 dynamic request-level token lease policy (avoids static 240k admission deadlock). */
export interface PiDynamicRequestLeasePolicy {
  readonly source: 'dynamic-request-lease';
  readonly version: 1;
  readonly estimatedInputTokens: number;
  readonly requestedMaxOutputTokens: number;
  readonly thinkingAllowanceTokens?: number;
  readonly unlimitedCeiling?: boolean;
}

export type PiRunBudgetBoundPolicy =
  | { readonly source: 'validated-hard-model-limits'; readonly version: 1 }
  | { readonly source: 'model-maxima' }
  | PiDynamicRequestLeasePolicy;

/** Orthogonal billing units. Absence means unknown/unconfigured, never zero.
 * Money uses integer millionths of EACH currency; no exchange or token conversion. */
export interface PiBudgetUnits {
  readonly tokens?: number;
  readonly billableRequests?: number;
  readonly decisions?: number;
  readonly moneyMicros?: Readonly<Record<string, number>>;
}
export interface PiMultiUnitBudget {
  readonly version: 1;
  readonly rootOperationId: string;
  readonly operationId: string;
  readonly cancelGeneration: number;
  readonly limits: PiBudgetUnits;
}
/** All billable dimensions, including explicit zero bounds for non-charged units.
 * The protocol adapter derives this from qualified input accounting and frozen prices. */
export interface PiBudgetCostEnvelope {
  readonly version: 1;
  readonly upperBounds: PiBudgetUnits;
  readonly provenance: string;
  readonly priceSnapshotRef?: string;
}
export interface PiMultiUnitBudgetHold extends Omit<PiMultiUnitBudget, 'limits'> {
  readonly envelope: PiBudgetCostEnvelope;
  /** Per-attempt final known facts, accumulated monotonically. Unreported units remain held. */
  readonly actual?: PiBudgetUnits;
  readonly violations?: readonly string[];
}
export interface PiBudgetUsageSummary {
  readonly known: PiBudgetUnits;
  readonly held: PiBudgetUnits;
  readonly hasUnknown: boolean;
  readonly hasViolation: boolean;
}

/** 冻结的 run-budget 绑定块（嵌入每个域成员 binding_json.runBudget；typed 校验）。 */
export interface PiRunBudgetBindingBlock {
  /** Explicit hard caps. Legacy token-only bindings retain their existing semantics. */
  readonly multiUnit?: PiMultiUnitBudget;
  readonly budgetRef: string;
  readonly version: 1;
  readonly unit: 'total-tokens';
  /** finite positive 总 token 天花板（never inferred、never defaulted）。 */
  readonly ceilingTokens: number;
  readonly source: 'research-maxTotalTokens' | 'ordinary-run-plan';
  /** researchRunId | planId —— ceiling 的可检视来源。 */
  readonly sourceRef: string;
  /**
   * 请求上界冻结策略（§5e.3）：新域一律 validated 硬限额政策；'model-maxima' 是
   * 首pass 估计时代的旧形状——readable，但对新 budget-required 派发 typed
   * unsupported（run-budget-binding-unsupported），不静默 reseed。
   * Stage 2 新增 'dynamic-request-lease' 请求级动态租约策略。
   */
  readonly boundPolicy: PiRunBudgetBoundPolicy;
  /** caller ::cap wire 限制（若有；参与 request bound 的 min）。 */
  readonly outputCapTokens?: number;
  /** 冻结时权威代（诊断用；不替代 admission 同事务裁决）。 */
  readonly frozenAuthority?: { readonly inputRevision: number; readonly cancelGeneration: number };
}

/** admitted attempt 上持久化的预留记录（outcome_json.runBudget；I/O 前同事务写入）。 */
export interface PiAttemptRunBudgetHold {
  readonly multiUnit?: PiMultiUnitBudgetHold;
  readonly budgetRef: string;
  readonly version: 1;
  readonly unit: 'total-tokens';
  readonly ceilingTokens: number;
  readonly reservedTokens: number;
  readonly bound:
    | {
        readonly source: 'declared-cost-envelope';
        readonly provenance: string;
        readonly requestAmount: number;
      }
    | ({ readonly source: 'cli-observed' } & import('./cliBridge').CliObservedBudget)
    | {
        readonly source: 'validated-embedding-input-limits';
        readonly provenance: string;
        readonly maxInputTokens: number;
        readonly inputCount: number;
        readonly requestAmount: number;
      }
    | {
        readonly source: 'validated-hard-model-limits';
        readonly provenance: string;
        readonly contextWindow: number;
        readonly maxOutputTokens: number;
        readonly requestAmount: number;
        readonly plan?: import('./chatgptPlanAccounting').ChatgptPlanInherentBound;
      }
    | {
        readonly source: 'model-maxima';
        readonly contextWindow: number;
        readonly maxTokens: number;
        readonly requestAmount: number;
      }
    | {
        readonly source: 'dynamic-request-lease';
        readonly version: 1;
        readonly estimatedInputTokens: number;
        readonly requestedMaxOutputTokens: number;
        readonly thinkingAllowanceTokens?: number;
        readonly unlimitedCeiling?: boolean;
        readonly requestAmount?: number;
      };
  /** 可信 settled usage 恰好一次替换 held 金额后的实际消耗（finite）。 */
  readonly settledTokens?: number;
  /** Known partial consumption, retaining the policy reservation while the invocation is uncertain. */
  readonly observedTokens?: number;
  readonly softLimitExceeded?: {
    readonly actualTokens: number;
    readonly limitTokens: number;
    readonly atMs: number;
  };
  /** 实际 usage 超出 stated bound：保留的真实 violation（never clipped/erased）。 */
  readonly violation?: {
    readonly actualTokens: number;
    readonly reservedTokens: number;
    readonly atMs: number;
  };
}

/** 准入缝的 run-budget 解析结果（宿主注入 gatewayServices.attemptRunBudget seam）。 */
export type PiAttemptRunBudgetResolution =
  | { readonly kind: 'none' }
  | { readonly kind: 'budget'; readonly binding: PiRunBudgetBindingBlock }
  | { readonly kind: 'refused'; readonly reason: string };

/** run-budget typed 拒绝码（fail-closed：I/O 前拒绝、inspectable cause、无 paid 重发）。
 * CR-42（Closure review blind#16）：与实际发射码对齐——gateway 发射
 * `run-budget-no-justifiable-request-bound`（带前缀），dialogueHost turn 侧发射
 * `run-budget-scan-exhausted`（§5f.2 窗饱和）；两者原先缺席/错形。 */
export const PI_RUN_BUDGET_REFUSAL_CODES = [
  'run-budget-exceeded',
  'run-budget-violation-pending-reconciliation',
  'run-budget-no-justifiable-request-bound',
  'run-budget-binding-corrupt',
  'run-budget-plan-unresolvable',
  'run-budget-reseed-conflict',
  'run-budget-origin-ambiguous',
  'run-budget-plan-conflict',
  'run-budget-binding-unsupported',
  'run-budget-scan-exhausted',
  'run-budget-money-bound-unavailable',
  'run-budget-envelope-required',
  'run-budget-accounting-indeterminable',
  'run-budget-settlement-conflict',
  'run-budget-currency-unconfigured',
] as const;
export type PiRunBudgetRefusalCode = (typeof PI_RUN_BUDGET_REFUSAL_CODES)[number];

// ── G1-I01：typed 宿主 authority / 资格裁决 DTO（A-02 同事务当前资格）──
//
// 权威行（closure_pi_authority）由宿主签发：actor/project/inputRevision/cancel 代际/
// 策略上限/权限/role/model/media/revisions 是完整 binding——不能只拿 SubmissionDraft
// hash 充数。裁决在消费点（intent/admission 提交）的同一事务内对 DB 行执行；镜像
// 只用于 mutation line 上的同步初判，drain 断言在同事务重验（跨进程变更窗被堵死）。

/** 资格拒绝码（typed；fail-closed，不静默 allow）。 */
export const PI_AUTHORITY_REFUSAL_CODES = [
  'authority-missing',
  'wrong-actor',
  'wrong-project',
  'wrong-owner-scope',
  'stale-input',
  'conversation-cancelled',
  'policy-denied',
  'decision-required',
  'decision-invalid',
  'stale-decision',
  'tool-unregistered',
  'manifest-mismatch',
  // ── MR-3 D2（mr3-d2）：权威行已记录的 role/model/media/revisions 消费面（fail-closed：
  // 行内记录了限定值而消费查询未携带匹配值 → 拒绝；未记录限定 → 不比较）。──
  'role-mismatch',
  'model-mismatch',
  'media-denied',
  'revision-mismatch',
] as const;
export type PiAuthorityRefusalCode = (typeof PI_AUTHORITY_REFUSAL_CODES)[number];

/** 权威行覆盖的会话/子系统范围（模型/compaction 用 conversation；leaf 用 session）。 */
export type PiAuthorityScopeKind = 'conversation' | 'session';

/** Explicit native owner scopes; project and global material bindings never share a shape. */
export type PiNativeOwnerScope =
  | {
      readonly kind: 'project';
      readonly projectPath: string;
      readonly workId: string;
      readonly registryId: string;
    }
  | {
      readonly kind: 'global-materials';
      readonly storeId: string;
      readonly libraryId: string;
      readonly libraryGeneration: number;
      readonly rootBindingRevision: number;
    };

/** 宿主签发的完整资格 binding（裁决通过的返回载荷；也是 leaf/admission 落账快照）。 */
export interface PiAuthorityBinding {
  readonly scope: PiAuthorityScopeKind;
  readonly scopeId: string;
  readonly actor: string;
  readonly projectPath: string | null;
  readonly inputRevision: number;
  readonly cancelGeneration: number;
  /** 权威基代：任一 authority 写（重签/取消/推进）单调 +1；决定记录签发时基代。 */
  readonly basisEpoch: number;
  readonly permissions: readonly string[];
  readonly policyCeiling?: string;
  readonly role?: string;
  readonly model?: Record<string, unknown>;
  readonly media?: Record<string, unknown>;
  readonly revisions: Record<string, string>;
  /** Additive v17 scope. Absent means a legacy project row; global rows must set it. */
  readonly ownerScope?: PiNativeOwnerScope;
}

/** 裁决结果：ok 携带完整 binding；refused 携带 typed code（+ 人读 detail）。 */
export type PiAuthorityVerdict =
  | { ok: true; binding: PiAuthorityBinding }
  | { ok: false; code: PiAuthorityRefusalCode; detail?: string };

/** D-PORT-02 提交接纳的资格查询（gate mirror 初判 + drain 同事务重验共用形态）。 */
export interface PiAdmissionAuthorityQuery {
  readonly actor: string;
  /** 宿主配置的项目身份：已配置时权威行 projectPath 必须一致（未配置不比较）。 */
  readonly expectedProjectPath?: string;
  readonly expectedInputRevision?: number;
  // ── MR-3 D2：权威行限定值的消费查询（authority 记录了对应限定才比较）。──
  /** 权威行 role 已记录时，消费方当前业务角色必须一致。 */
  readonly expectedRole?: string;
  /** 逐 key 期望修订（source-edit/输入修订族）；权威行记录的 key 必须逐一匹配。 */
  readonly expectedRevisions?: Record<string, string>;
  /** Exact scope required by a namespace-aware consumer. */
  readonly expectedOwnerScope?: PiNativeOwnerScope;
}

/** D-PORT-01 模型物理请求的资格查询（预算 guard 之外的宿主资格）。 */
export interface PiModelAuthorityQuery extends PiAdmissionAuthorityQuery {
  readonly phase?: string;
  /** 权威行 model 已记录时，本次物理请求的目标 {provider, modelId} 必须一致。 */
  readonly expectedModel?: { readonly provider: string; readonly modelId: string };
}

/**
 * A-01 gateway leaf 的资格查询：tool 必须在宿主 manifest 目录登记且 revision 与
 * caller 自报一致；payloadHash 是宿主对**实际生效参数**的 canonical hash——确认决定
 * 按该 hash 检索，caller 无从代填独立 hash。manifest `requiresConfirmation` 为真时
 * 无论 caller 是否携带决定都必须存在有效 approved 决定，否则 fail-closed（effects 0）。
 */
export interface PiLeafAuthorityQuery extends PiAdmissionAuthorityQuery {
  readonly toolId: string;
  readonly manifestRevision?: string;
  readonly payloadHash: string;
}

/** 宿主 authority 行的签发输入（setAuthority；actor/project 为签发时事实）。 */
export interface PiAuthoritySpec {
  readonly scope: PiAuthorityScopeKind;
  readonly scopeId: string;
  readonly actor: string;
  readonly projectPath: string | null;
  readonly permissions?: readonly string[];
  readonly policyCeiling?: string;
  readonly role?: string;
  readonly model?: Record<string, unknown>;
  readonly media?: Record<string, unknown>;
  readonly revisions?: Record<string, string>;
  /** Required for a global-material authority row; project rows retain the legacy shape. */
  readonly ownerScope?: PiNativeOwnerScope;
}

/**
 * 宿主工具 manifest 目录行（真实 revision 锚定；caller 自报版本不作数）。
 * `requiresConfirmation` 是宿主策略判定的强制确认位：true 时该 tool 执行必须有
 * 绑定当前 canonical payload hash 的有效 approved 决定；未配置（undefined ≡ false）
 * 时维持可选确认（caller 携带决定则按同规则校验）。
 */
export interface PiToolManifestSpec {
  readonly toolId: string;
  readonly revision: string;
  readonly requiresConfirmation?: boolean;
}

/** 宿主签发的确认决定（绑定 scope/tool/payload hash/actor；可过期/可撤销）。 */
export interface PiDecisionSpec {
  readonly decisionId: string;
  readonly scope: PiAuthorityScopeKind;
  readonly scopeId: string;
  readonly toolId?: string;
  readonly payloadHash?: string;
  readonly actor: string;
  readonly decision: 'approved' | 'denied';
  readonly expiresAtMs?: number;
}
