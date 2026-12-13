import { assertWorkbenchExternalSuccessor } from './workbenchExternalSuccessor';
import { isRollingChunkCheckpointValid } from '../cliBridge/antigravityAcpHangGuards';
import type {
  NativeExternalContextBoundary,
  NativeSupplementBoundary,
} from '../cliBridge/nativeExternalTurn';
import { captureWorkbenchInputOrigin, readWorkbenchInputOrigin } from './workbenchInputOrigin';
import { readExternalNativeCompletion } from './nativeCompletionFacts';
import {
  readRecoveredAuthorQuestion,
  RECOVERED_QUESTION_REVISION,
} from './nativeRecoveredQuestion';
import { randomUUID } from 'node:crypto';
import type { Message, Usage } from '@earendil-works/pi-ai';
import type {
  Json,
  PiAttemptRunBudgetResolution,
  PiAuthorityRefusalCode,
  PiInvocationCarrier,
  PiRunBudgetBindingBlock,
  PiAuthorityBinding,
  PiNativeOperationRef,
  PiBudgetCostEnvelope,
  PiBudgetUnits,
  SdkNwmViewBinding,
} from '@closure/shared-contracts';
import type { BetterSqliteAdapter, BetterSqliteTransactionContext } from './sqliteAdapter';
import { ClosurePiAuthority } from './authority';
import {
  assertNativePreparationDomain,
  PREPARATION_ORIGIN_MEMO,
  readNativeGenericPreparationFacts,
  readNativePreparationFacts,
} from './nativePreparationWitness';
import type { NativeHttpPreparedInput } from './nativePreparationWitness';
import type { PiNativePreparationWitness } from '@closure/shared-contracts';
import { realKeyIdOf } from './providerIdentity';
import {
  assertPlanTurnCurrent,
  currentChatgptPlanTurn,
  readChatgptPlanHistoryBinding,
  samePlanBinding,
  type PlanTurn,
} from './chatgptPlanNative';
import { planAttemptUsage } from './chatgptPlanCarrier';
import type { PlanUsage } from '../chatgptPlan';
import {
  workbenchTargetSchema,
  type WorkbenchTarget,
  cliObservedBudgetSchema,
  isCliProtocol,
} from '@closure/shared-contracts';
import { canonicalJsonHash } from '../storeRuntimeCore';
import { nativeSubmissionBinding } from './boundary';
import {
  captureResearchSummaryAttempt,
  type ResearchSummaryAttempt,
} from './nativeResearchSummaryOrigin';
import {
  cliCompletionTextHash,
  cliProviderCompletionSchema,
  type CliProviderCompletionWrite,
} from './cliProviderCompletion';
import {
  captureExternalAuthoritySnapshot,
  externalAuthorityMatches,
} from './externalAuthoritySnapshot';
import type { PiCompactionStaging } from './compaction';
import {
  clearCompactionStagingAttemptTx,
  updateCompactionStagingAttemptTx,
} from './compactionStagingStore';
import {
  externalTargetMatchesSelection,
  isRetiredExternalInvocation,
  type ExternalFallbackFailure,
  type ExternalInvocationTarget,
} from './externalInvocationFacts';
import {
  buildAttemptRunBudgetHoldJson,
  buildDynamicLeaseAttemptHoldJson,
  computeDynamicLeaseRequestAmount,
  computeRunBudgetRequestAmount,
  isPlainObject,
  mergeAttemptOutcomeJson,
  parseAttemptRunBudgetHold,
  readAttemptRunBudgetHoldJson,
  sameRunBudgetBindingBlock,
  readRunBudgetFromBindingJson,
  resolveSameTaskBudgetRef,
  RUN_BUDGET_DOMAIN_ACCOUNT_MAX_PAGES,
  RUN_BUDGET_DOMAIN_ACCOUNT_PAGE,
  RUN_BUDGET_DOMAIN_SCAN_LIMIT,
  RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
  scanConversationRunBudgetDomains,
  usageConsumedTokens,
} from './runBudget';
import {
  addBudgetUsage,
  budgetUnitEntries,
  buildMultiUnitHold,
  emptyBudgetUsage,
  envelopeRefusal,
  multiUnitAdmissionRefusal,
  multiUnitUsage,
  parseBudgetEnvelope,
  parseBudgetUnits,
  parseMultiUnitBudget,
  sameBudgetScope,
} from './multiUnitBudget';
import type {
  NativeEnhancedDecisionAdmissionInput,
  NativeEnhancedDecisionOriginal,
} from './nativeEnhancedDecisionAdmission';
import { nativeEnhancedDecisionOperationId } from './nativeEnhancedDecisionAdmission';
import { nativeEnhancedBudgetInTx } from './nativeEnhancedBudget';
import { readNativeEnhancedGoalState } from './nativeEnhancedGoalStore';
import { decisionRequestSchema } from '@closure/shared-contracts';
import {
  prepareNativeModelBudget,
  prepareNativeModelPriceSettlement,
  type NativeModelBudgetReceipt,
  type NativeModelPriceCalculatedSettlement,
} from './nativeModelBudget';
import { formatModelAdmissionErrorCode } from './modelAdmissionCodes';
const decisionIdentity = (value: unknown): string =>
  canonicalJsonHash(JSON.parse(JSON.stringify(value)) as Json);

// ── MR-3 D1：宿主 gateway 服务（D-PORT-01 attempt 账 + A-01/A-02 leaf occurrence +
//    E-D09 fail-closed latch + G1-I01 同事务宿主资格裁决）──
//
// 全部走 direct 短 fence 事务（`adapter.transactionSync`）：intent-before-IO——
// admitted/prepared 行以 synchronous FULL fsync 提交后，外部 I/O 才允许派发。
// 模型请求与 leaf 执行都发生在 mutation line 外（generation/compaction 的 provider
// await 不持 Session 行），与 facade 事务不交错；若撞上在途事务则 would-block 显式
// 失败，不静默排队掩盖。
//
// G1-I01：guard 与宿主 authority 裁决都在 reservation/intent 提交的**同一事务**内
// 执行（guard 前置后独立 tx 的变更窗不再存在；跨进程 authority 变更被同事务
// SELECT 复核堵死）。重复同 payload 的 leaf begin 也先重验完整资格再谈复用。
// 拒绝语义：latch = 纯 throw 零行（进程无 admission 事实）；guard/authority 拒绝
// = denied/hold 行随事务落盘（审计出处）+ 事务外 typed throw（marker-return 模式，
// 在 tx 内 throw 会连审计行一起回滚）。

export class ModelAdmissionDeniedError extends Error {
  readonly code: string;
  constructor(readonly denialReason: string) {
    super(`model request admission denied: ${denialReason}`);
    this.name = 'ModelAdmissionDeniedError';
    this.code = formatModelAdmissionErrorCode(denialReason);
  }
}

export class LeafOccurrenceConflictError extends Error {
  constructor(
    readonly conflictReason: 'args-mismatch' | 'manifest-revision-mismatch' | 'in-flight',
    readonly detail: string,
  ) {
    super(`gateway leaf occurrence conflict: ${conflictReason} (${detail})`);
    this.name = 'LeafOccurrenceConflictError';
  }
}

/** A-01 leaf 资格拒绝（begin 时）：typed code + 零 effects（occurrence 不落盘）。 */
export class LeafAuthorityRefusedError extends Error {
  constructor(
    readonly code: PiAuthorityRefusalCode,
    readonly detail: string,
  ) {
    super(`gateway leaf authority refused: ${code} (${detail})`);
    this.name = 'LeafAuthorityRefusedError';
  }
}

/** A-01 leaf 派发期资格拒绝（begin 与 dispatch 之间 authority 变更）。 */
export class LeafDispatchRefusedError extends Error {
  constructor(
    readonly code: PiAuthorityRefusalCode,
    readonly detail: string,
  ) {
    super(`gateway leaf dispatch refused: ${code} (${detail})`);
    this.name = 'LeafDispatchRefusedError';
  }
}

export class EvidenceRejectedError extends Error {
  constructor(readonly detail: string) {
    super(`application evidence rejected: ${detail}`);
    this.name = 'EvidenceRejectedError';
  }
}

/** §5j：closure 表字符串化的 vendor 数字 id（ConversationId/TaskId/EntryId）回数值。
 * 非十进制数字串 / 非 safe 正整数 → undefined（调用方 fail-closed，绝不猜测）。 */
function parseVendorNumericId(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined || value === '' || !/^\d+$/.test(value))
    return undefined;
  const num = Number(value);
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

/**
 * 模型物理请求的 usage 账：直接采用 pi-ai 的 `Usage` 形态
 * （input/output/cacheRead/cacheWrite/cacheWrite1h?/reasoning?/totalTokens/cost）。
 * 未知费用不是 0：缺席字段保持 undefined（unknown ≠ 0），存 usage_json 后 JSON 保真。
 */
export type AttemptUsage = Usage;

export interface ModelAttemptAdmission {
  readonly attemptId: string;
}
export interface SdkNwmEmbeddingAdmissionInput {
  kind: 'index' | 'query';
  conversationId: string;
  originalRequestId: string;
  nativeTaskId?: string;
  operation?: PiNativeOperationRef;
  role: string;
  expectedAuthority: PiAuthorityBinding;
  block: PiRunBudgetBindingBlock;
  view: SdkNwmViewBinding;
  contextSha256: string;
  requestId: string;
  payloadSha256: string;
  inputCount: number;
  model: { provider: string; modelId: string };
  recipeId: string;
  inputLimit: { version: 1; maxInputTokens: number; provenance: string };
  /** Current native issuer checks in this same fenced transaction. */
  qualify(tx: BetterSqliteTransactionContext): void;
}

/** attempt 终局结算（settle/settleQueued 单源；`aborted` 为 D2-I03 新增已知终局）。 */
export interface ModelAttemptSettlement {
  /** Final known per-physical-attempt units; omitted fields retain their reservation. */
  budgetActual?: PiBudgetUnits;
  /** Budget consumption at the original configured prices, not an invoice. */
  priceCalculated?: NativeModelPriceCalculatedSettlement;
  planUsage?: PlanUsage;
  /** CLI cumulative observations may be partial even when the local invocation ends. */
  usageFinal?: boolean;
  /** `aborted`：宿主/运行时主动停下的已知终局（不进 unknown 门）；`unknown`：结果不可观测的保守账。 */
  status: 'settled' | 'unknown' | 'aborted';
  usage?: AttemptUsage;
  reason?: string;
  /** R02：compaction-summary 成功 settle 时记录归一化摘要文本 hash（correlate 精确溯源）。 */
  summaryTextSha256?: string;
  releaseCompactionStaging?: boolean;
}

export interface BudgetAttemptReservationInput {
  readonly carrier: PiInvocationCarrier;
  readonly envelope: PiBudgetCostEnvelope;
  /** Main-only authorization seam: explicit Continue of an unknown READ-ONLY judgment.
   * Requalify the author action/source/permissions inside this transaction. No effect replay. */
  readonly continueUnknownReadOnly?: {
    readonly previousAttemptId: string;
    qualify(tx: BetterSqliteTransactionContext): void;
  };
}

/** 准入事务体结果（marker-return：拒绝审计行随事务落盘，typed throw 在事务外）。 */
type ModelAttemptAdmissionOutcome =
  | { kind: 'latch-refused' }
  | { kind: 'guard-denied'; reason: string }
  | { kind: 'authority-refused'; reason: string }
  | { kind: 'run-budget-denied'; reason: string }
  | { kind: 'admitted'; attemptId: string };

export type ModelAdmissionReader = Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>;
export type ModelAdmissionGuard = (
  carrier: PiInvocationCarrier,
  reader?: ModelAdmissionReader,
) => { ok: true } | { ok: false; reason: string };
const admissionReader = (tx: BetterSqliteTransactionContext): ModelAdmissionReader => ({
  getSync: (sql, ...params) => tx.getSync(sql, ...params),
  allSync: (sql, ...params) => tx.allSync(sql, ...params),
});

export interface LeafOccurrenceBeginResult {
  readonly status: 'started' | 'reused';
  readonly result?: unknown;
}

export interface BeginLeafOccurrenceInput {
  readonly occurrenceKey: string;
  readonly toolId: string;
  readonly origin: string;
  readonly sessionId: string;
  readonly params: Json;
  readonly manifestRevision: string;
}

export interface SettleLeafInput {
  readonly status: 'confirmed' | 'failed-no-effect' | 'unknown';
  readonly evidence?: Json;
  readonly claim?: Json;
  readonly result?: Json;
}

export interface GatewayServicesOptions {
  /** D-PORT-01 预算/策略硬门（在 admission 事务内调用；fail-closed：ok:false → fetch 0）。 */
  readonly modelAdmissionGuard?: ModelAdmissionGuard;
  readonly workbenchLeafGuard?: (
    tx: BetterSqliteTransactionContext,
    input: BeginLeafOccurrenceInput,
    targets: readonly WorkbenchTarget[],
  ) => void;
  /**
   * 宿主当前 actor（G1-I01）：与 authority 行 actor 在同一事务内比对。未配置记
   * '<unattributed>' —— authority 行按该字面签发/比对，不因缺省跳过 actor 检查。
   * 消费点不可自带 actor 覆盖（configured actor 不能被 input.actor 顶替）。
   */
  readonly actor?: string;
  /**
   * 宿主当前 project 路径（G1-I01 follow-up）：已配置时 authority 行 project_path
   * 必须一致（wrong-project typed 拒绝）；未配置不比较（不伪造项目身份）。
   */
  readonly projectPath?: string;
  /** Exact native namespace required for every authority adjudication. */
  readonly expectedOwnerScope?: import('@closure/shared-contracts').PiNativeOwnerScope;
  /**
   * MR-6 R1 unknownRecovery 追加（有界私有故障钩子）：settle 事务**提交之后**、
   * 结算事实回传 native（error 事件转发 → generation classify/terminal
   * checkpoint）之前同步回调。仅测试/诊断在真实 settlement/native 边界注入
   * 崩溃用；生产不配置（undefined）零行为变化。回调抛出的异常原样上抛。
   */
  readonly onAttemptSettled?: (info: { attemptId: string; status: string }) => void;
  /** D5 run-budget 准入缝：在 fenced 事务内解析 originating-run 域（none/budget/refused，fail-closed）。 */
  readonly attemptRunBudget?: (
    tx: BetterSqliteTransactionContext,
    carrier: PiInvocationCarrier,
    options?: { readonly allowLiveDispatchingNativeOperationTools?: boolean },
  ) => PiAttemptRunBudgetResolution;
  /** Main-only target qualification, in the original admission transaction. */
  readonly prepareModelBudgetInTx?: (
    tx: BetterSqliteTransactionContext,
    input: {
      carrier: PiInvocationCarrier;
      binding: PiRunBudgetBindingBlock;
      target?: ExternalInvocationTarget;
    },
  ) => NativeModelBudgetReceipt & { envelope: PiBudgetCostEnvelope };
  /** 共享 authority 实例（factory 注入；缺省自建）。 */
  readonly authority?: ClosurePiAuthority;
  readonly now?: () => number;
}

interface AttemptRow {
  attempt_id: string;
  status: string;
}

interface OccurrenceRow {
  occurrence_key: string;
  status: string;
  params_hash: string;
  manifest_revision: string;
  result_json: string | null;
}

interface LatchRow {
  latched: number;
  reason: string | null;
}

/**
 * pi-durable 宿主侧 gateway 服务：模型物理 attempt 账、leaf occurrence 资格/
 * receipt、fail-closed admission latch 与 boundary 可信状态镜像。
 *
 * 一个 runtime 一个实例；生命周期与 factory 相同。所有方法可重入调用（幂等键
 * 为 attemptId/occurrenceKey）；迟到 usage 只更新原 attempt 行，不推进业务状态。
 */
export class PiGatewayServices {
  private preparationSourceValidator:
    | ((conversationId: string) => void | Promise<void>)
    | undefined;
  setPreparationSourceValidator(validate: (conversationId: string) => void | Promise<void>): void {
    this.preparationSourceValidator = validate;
  }
  private readonly latchMirror = { latched: false, reason: undefined as string | undefined };
  private readonly authorWaiting = new Map<string, string>();
  private readonly workbenchLeaves = new Map<
    string,
    { revision: string; targets?: (params: Json) => readonly WorkbenchTarget[] }
  >();
  /** Trusted host registration only; missing mapper on a declared formal writer fails closed. */
  registerWorkbenchLeaf(input: {
    toolId: string;
    revision: string;
    targets?: (params: Json) => readonly WorkbenchTarget[];
  }): void {
    this.workbenchLeaves.set(input.toolId, { revision: input.revision, targets: input.targets });
  }
  private qualifyWorkbenchLeaf(
    tx: BetterSqliteTransactionContext,
    input: BeginLeafOccurrenceInput,
  ): readonly WorkbenchTarget[] | undefined {
    const registration = this.workbenchLeaves.get(input.toolId);
    if (!registration) return undefined;
    if (
      registration.revision !== input.manifestRevision ||
      !registration.targets ||
      !this.options.workbenchLeafGuard
    )
      throw new Error('workbench-local-writer-unqualified');
    const targets = registration.targets(structuredClone(input.params));
    if (!Array.isArray(targets) || targets.length === 0 || targets.length > 200)
      throw new Error('workbench-local-targets-invalid');
    const exact = targets.map((target) => workbenchTargetSchema.parse(target));
    this.options.workbenchLeafGuard(tx, input, exact);
    return exact;
  }
  private workbenchLeafRefusal(
    tx: BetterSqliteTransactionContext,
    input: BeginLeafOccurrenceInput,
    error: unknown,
    phase: 'begin' | 'dispatch',
    nowMs: number,
  ) {
    const detail = error instanceof Error ? error.message : String(error);
    tx.runSync(
      `INSERT INTO closure_pi_boundary(conversation_id,kind,action,reason,detail_json,decided_at_ms) VALUES(?,'leaf-authority','hold',?,?,?)`,
      input.sessionId,
      `workbench-${detail}`,
      JSON.stringify({ occurrenceKey: input.occurrenceKey, toolId: input.toolId, phase }),
      nowMs,
    );
    return { kind: 'authority-refused' as const, code: 'policy-denied' as const, detail };
  }
  private readonly unknownPresent = new Set<string>();
  /** Process-only passport for an actually retired no-output/no-tool fallback; never clears its unknown usage hold. */
  private readonly retiredExternalPassports = new Map<string, string>();
  /** Stage 2 RequestLeaseMeter: runtime hot-tunable ceiling overrides keyed by budgetRef. */
  private readonly dynamicBudgetOverrides = new Map<
    string,
    { ceilingTokens?: number; unlimitedCeiling?: boolean }
  >();
  /** Per-project-runtime active ChatGPT-plan turns keyed by native conversationId (survives shared pi-durable pump ALS). */
  private readonly activePlanTurns = new Map<string, PlanTurn>();
  /** G1-I01：宿主资格裁决器（factory 共享注入；缺省自建——裁决恒开启）。 */
  readonly authority: ClosurePiAuthority;

  constructor(
    private readonly adapter: BetterSqliteAdapter,
    private readonly options: GatewayServicesOptions = {},
  ) {
    const row = this.adapter.transactionSync((tx) =>
      tx.getSync<LatchRow>(
        'SELECT latched, reason FROM closure_pi_admission_latch WHERE singleton = 1',
      ),
    );
    this.latchMirror.latched = row !== undefined && Number(row.latched) === 1;
    this.latchMirror.reason = row?.reason ?? undefined;
    this.authority =
      options.authority ??
      new ClosurePiAuthority(this.adapter, {
        defaultActor: options.actor ?? '<unattributed-host>',
      });
  }

  /** 消费点当前 actor（authority 行比对字面量；缺省不跳过检查；不可被调用方覆盖）。 */
  private currentActor(): string {
    return this.options.actor ?? '<unattributed>';
  }

  /** 消费点当前 project（authority 行比对；未配置返回 undefined = 不比较）。 */
  private currentProjectPath(): string | undefined {
    return this.options.projectPath;
  }

  get preparationProjectPath(): string | undefined {
    return this.currentProjectPath();
  }
  private currentOwnerScope() {
    return this.options.expectedOwnerScope;
  }
  nativePreparationFlags(carrier: PiInvocationCarrier): Promise<{
    supportsImagePreparation: boolean;
    directVisionModel?: import('@closure/shared-contracts').ModelRef;
  }> {
    return this.adapter.transactionSyncQueued((tx) => {
      const row = tx.getSync<{ record: string }>(
        'SELECT record FROM tasks WHERE id=?',
        Number(carrier.task),
      );
      let task: unknown;
      try {
        task = JSON.parse(row?.record ?? 'null');
      } catch {
        return { supportsImagePreparation: false };
      }
      const memo =
        isPlainObject(task) && isPlainObject(task.memos)
          ? task.memos[PREPARATION_ORIGIN_MEMO]
          : undefined;
      // Generic frames can carry originals in their already-admitted request.
      // Their existing fresh authority check still grants no image-child parent.
      const supportsImagePreparation =
        isPlainObject(memo) && (memo.kind === 'generic' || typeof memo.requestId === 'string');
      return {
        supportsImagePreparation,
        ...(supportsImagePreparation
          ? { directVisionModel: this.nativeVisionPreparationModel(carrier) }
          : {}),
      };
    });
  }

  nativeVisionPreparationModel(
    carrier: PiInvocationCarrier,
  ): import('@closure/shared-contracts').ModelRef | undefined {
    const verdict = this.authority.adjudicateMirror('conversation', carrier.conversationId, {
      actor: this.currentActor(),
      expectedProjectPath: this.currentProjectPath(),
      ...(this.currentOwnerScope() === undefined
        ? {}
        : { expectedOwnerScope: this.currentOwnerScope() }),
      expectedModel: carrier.model,
    });
    if (!verdict.ok || verdict.binding.role !== 'vision') return undefined;
    try {
      const origin = JSON.parse(
        verdict.binding.revisions['closure.operation-origin'] ?? 'null',
      ) as { kind?: string; role?: string } | null;
      const root = JSON.parse(verdict.binding.revisions['closure.operation'] ?? 'null') as {
        rootRole?: string;
      } | null;
      if (origin?.role !== 'vision' && root?.rootRole !== 'vision') return undefined;
      const selection = JSON.parse(verdict.binding.revisions['closure.vision-role'] ?? 'null') as {
        modelRef?: { keyId?: unknown; modelId?: unknown };
        fallbacks?: unknown;
      } | null;
      const ref = selection?.modelRef;
      if (
        ref?.keyId !== realKeyIdOf(carrier.model.provider) ||
        ref?.modelId !== carrier.model.modelId ||
        !Array.isArray(selection?.fallbacks) ||
        selection.fallbacks.length !== 0
      )
        return undefined;
      return { keyId: String(ref.keyId), modelId: String(ref.modelId) };
    } catch {
      return undefined;
    }
  }

  /** Shared existing lost-hold witness ladder for a read-only domain projection. */
  classifyOperationProjectionAmbiguousInTx(
    tx: BetterSqliteTransactionContext,
    row: {
      attempt_id: string;
      conversation_id: string;
      task_id: string | null;
      status: string;
      denial_reason: string | null;
    },
    block: PiRunBudgetBindingBlock,
  ): string | undefined {
    return this.classifyAmbiguousOutcomeRowTx(tx, row, block, new Map());
  }

  /** Rechecks the already-held attempt after preparation; creates no second reservation. */
  async assertModelPreparationCurrent(
    witness: PiNativePreparationWitness,
    httpHardLimits?: PiInvocationCarrier['modelHardLimits'],
  ): Promise<void> {
    await this.preparationSourceValidator?.(witness.conversationId);
    await this.adapter.transactionSyncQueued((tx) => {
      if (this.isLatched()) throw new ModelAdmissionDeniedError('admission-latch');
      const carrier: PiInvocationCarrier = {
        conversationId: witness.conversationId,
        task: witness.taskId,
        phase: witness.phase,
        attempt: witness.ordinal,
        model: { provider: '', modelId: '' },
      };
      const actual = tx.getSync<{ model_provider: string; model_id: string }>(
        'SELECT model_provider,model_id FROM closure_pi_attempts WHERE attempt_id=?',
        witness.attemptId,
      );
      if (actual === undefined)
        throw new ModelAdmissionDeniedError('native-preparation-attempt-unavailable');
      const domain = this.options.attemptRunBudget?.(tx, {
        ...carrier,
        model: { provider: actual.model_provider, modelId: actual.model_id },
      }) ?? { kind: 'none' };
      const attempt = tx.getSync<{
        conversation_id: string;
        task_id: string;
        phase: string;
        carrier_attempt: number;
        status: string;
        actor: string;
        cutoff: string;
        outcome_json: string | null;
      }>('SELECT * FROM closure_pi_attempts WHERE attempt_id=?', witness.attemptId);
      const facts: unknown = JSON.parse(attempt?.outcome_json ?? 'null');
      const invocation =
        isPlainObject(facts) && isPlainObject(facts.cliInvocation)
          ? facts.cliInvocation
          : undefined;
      const target = isPlainObject(invocation?.target) ? invocation.target : undefined;
      if (
        isPlainObject(facts) &&
        facts.workbenchInputOrigin !== undefined &&
        target?.fallbackIndex === 0 &&
        (target.protocol === 'openai-compatible' ||
          target.protocol === 'anthropic-compatible' ||
          target.protocol === 'google-generative-ai' ||
          target.protocol === 'google-vertex' ||
          target.protocol === 'google-studio')
      ) {
        const refuse = (): never => {
          throw new ModelAdmissionDeniedError('native-preparation-http-workbench-unqualified');
        };
        const current = this.authority.adjudicateInTx(
          tx,
          'conversation',
          witness.conversationId,
          this.authority.checkForModelAttempt({
            actor: this.currentActor(),
            expectedProjectPath: this.currentProjectPath(),
            ...(this.currentOwnerScope() === undefined
              ? {}
              : { expectedOwnerScope: this.currentOwnerScope() }),
            phase: witness.phase,
            expectedModel: { provider: actual.model_provider, modelId: actual.model_id },
          }),
        );
        if (
          !current.ok ||
          witness.kind !== 'model-preparation' ||
          witness.phase !== 'generation' ||
          witness.projectPath !== this.currentProjectPath() ||
          attempt?.conversation_id !== witness.conversationId ||
          attempt.task_id !== witness.taskId ||
          attempt.phase !== witness.phase ||
          attempt.carrier_attempt !== witness.ordinal ||
          attempt.actor !== this.currentActor() ||
          attempt.status !== 'dispatching' ||
          !externalAuthorityMatches(facts.externalAuthoritySnapshot, current.binding)
        )
          return refuse();
        const controls = JSON.parse(current.binding.revisions['closure.turn-controls'] ?? 'null');
        const origin =
          typeof invocation?.originalRequestId === 'string'
            ? readWorkbenchInputOrigin(tx, {
                conversationId: witness.conversationId,
                taskId: witness.taskId,
                originalRequestId: invocation.originalRequestId,
                candidate: facts.workbenchInputOrigin,
                projectPath: witness.projectPath,
              })
            : undefined;
        const task: unknown = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM tasks WHERE id=?',
            Number(witness.taskId),
          )?.record ?? 'null',
        );
        if (
          !origin ||
          invocation?.version !== 1 ||
          invocation.taskId !== witness.taskId ||
          !isPlainObject(controls) ||
          controls.originRequestId !== origin.originalRequestId ||
          !externalTargetMatchesSelection(target, controls) ||
          !isPlainObject(task) ||
          !isPlainObject(task.state) ||
          task.state.status !== 'running' ||
          !isPlainObject(task.state.checkpoint) ||
          task.state.checkpoint.phase !== 'request' ||
          task.state.checkpoint.attempt !== witness.ordinal ||
          String(task.state.checkpoint.cutoff) !== attempt.cutoff
        )
          return refuse();
        // Request provenance is the current task, immutable target and authority snapshot.
        // Reservation/usage facts never qualify or disqualify preparation.
        if (JSON.stringify(target.hardLimits) !== JSON.stringify(httpHardLimits)) return refuse();
        if (domain.kind === 'refused') throw new ModelAdmissionDeniedError(domain.reason);
        return;
      }
      if (
        readNativeGenericPreparationFacts(tx, {
          witness,
          authority: this.authority,
          actor: this.currentActor(),
          projectPath: this.currentProjectPath() ?? '',
          domain,
        })
      )
        return;
      const original = readNativePreparationFacts(tx, {
        witness,
        authority: this.authority,
        actor: this.currentActor(),
        projectPath: this.currentProjectPath() ?? '',
        allowStandalone: true,
      });
      assertNativePreparationDomain(original, domain);
    });
  }

  // ── D-PORT-01：模型物理 attempt 账 ──

  bindChatgptPlanTurn(conversationId: string, active: PlanTurn): () => void {
    this.activePlanTurns.set(conversationId, active);
    return () => {
      if (this.activePlanTurns.get(conversationId) === active) {
        this.activePlanTurns.delete(conversationId);
      }
    };
  }

  chatgptPlanTurnFor(conversationId: string): PlanTurn | undefined {
    return this.activePlanTurns.get(conversationId);
  }

  activeChatgptPlanTurnCount(): number {
    return this.activePlanTurns.size;
  }

  /** Qualify the existing admitted row and hold; this creates neither admission nor a ledger. */
  async prepareChatgptPlanAttempt(carrier: PiInvocationCarrier, attemptId: string) {
    if (carrier.plan === undefined) return undefined;
    const resolveActive = (): PlanTurn | undefined =>
      this.chatgptPlanTurnFor(carrier.conversationId) ??
      currentChatgptPlanTurn(carrier.conversationId);
    const assertAdmitted = async (): Promise<void> => {
      assertPlanTurnCurrent(resolveActive());
      await this.assertNativeSourceCurrent(carrier);
      await this.adapter.transactionSyncQueued((tx) => {
        const active = resolveActive();
        const row = tx.getSync<{
          conversation_id: string;
          task_id: string;
          model_provider: string;
          model_id: string;
          status: string;
          outcome_json: string;
        }>('SELECT * FROM closure_pi_attempts WHERE attempt_id=?', attemptId);
        const domain = this.options.attemptRunBudget?.(tx, carrier) ?? { kind: 'none' };
        const authority = this.authority.adjudicateInTx(
          tx,
          'conversation',
          carrier.conversationId,
          this.authority.checkForModelAttempt({
            actor: this.currentActor(),
            expectedProjectPath: this.currentProjectPath(),
            ...(this.currentOwnerScope() === undefined
              ? {}
              : { expectedOwnerScope: this.currentOwnerScope() }),
            phase: carrier.phase,
            expectedModel: carrier.model,
          }),
        );
        if (
          !active ||
          active.conversationId !== carrier.conversationId ||
          !carrier.plan ||
          !samePlanBinding(carrier.plan, active.lease.binding) ||
          realKeyIdOf(carrier.model.provider) !== carrier.plan.keyId ||
          carrier.model.modelId !== carrier.plan.modelId ||
          row?.conversation_id !== carrier.conversationId ||
          row.task_id !== carrier.task ||
          row.model_provider !== carrier.model.provider ||
          row.model_id !== carrier.model.modelId ||
          row.status !== 'dispatching' ||
          !authority.ok ||
          domain.kind === 'refused'
        ) {
          throw new ModelAdmissionDeniedError('chatgpt-plan-native-hold-unqualified');
        }
        assertPlanTurnCurrent(active);
      });
      if (carrier.phase === 'generation')
        await this.assertModelPreparationCurrent({
          kind: 'model-preparation',
          projectPath: this.currentProjectPath() ?? '',
          conversationId: carrier.conversationId,
          taskId: carrier.task,
          phase: 'generation',
          ordinal: carrier.attempt!,
          attemptId,
        });
    };
    await assertAdmitted();
    const turn = resolveActive();
    const historyBinding = await this.adapter.transactionSyncQueued((tx) =>
      readChatgptPlanHistoryBinding(tx, carrier.conversationId),
    );
    return {
      ...(turn === undefined ? {} : { turn }),
      assertAdmitted,
      ...(historyBinding === undefined ? {} : { historyBinding }),
    };
  }

  /**
   * 准入（G1-I01 单事务：latch → guard → authority → INSERT admitted 全在同一
   * reservation 事务内）；拒绝抛 `ModelAdmissionDeniedError`（零 I/O）。
   * latch 拒绝零行；guard/authority 拒绝随事务落 denied 行（审计出处），事务外
   * typed throw（marker-return：tx 内 throw 会连审计行一起回滚）。
   */
  beginModelAttempt(carrier: PiInvocationCarrier): ModelAttemptAdmission {
    const guard = this.options.modelAdmissionGuard;
    const nowMs = this.options.now?.() ?? Date.now();
    const outcome = this.adapter.transactionSync((tx) =>
      this.admitModelAttemptTx(tx, carrier, guard, nowMs),
    );
    if (outcome.kind === 'latch-refused') {
      throw new ModelAdmissionDeniedError(
        `admission-latch: ${this.latchMirror.reason ?? 'critical save failure'}`,
      );
    }
    if (
      outcome.kind === 'guard-denied' ||
      outcome.kind === 'authority-refused' ||
      outcome.kind === 'run-budget-denied'
    ) {
      throw new ModelAdmissionDeniedError(outcome.reason);
    }
    return { attemptId: outcome.attemptId };
  }

  /** Reserve before ANY external call, using the same native attempt/fence/authority ledger.
   * Cache hits must reuse their completed result without calling this method.
   * Missing money caps are reported as unconfigured, never advertised as a money hard cap. */
  async reserveBudgetAttemptQueued(input: BudgetAttemptReservationInput): Promise<
    ModelAttemptAdmission & {
      moneyHardCap:
        | { status: 'configured'; currencies: readonly string[] }
        | { status: 'not-configured' };
    }
  > {
    const carrier = { ...input.carrier, budgetEnvelope: input.envelope };
    const result = await this.adapter.transactionSyncQueued((tx) => {
      const budget = this.options.attemptRunBudget?.(tx, carrier);
      if (budget?.kind !== 'budget' || !budget.binding.multiUnit)
        throw new ModelAdmissionDeniedError(
          'run-budget-envelope-required: explicit multi-unit budget required',
        );
      const outcome = this.admitModelAttemptTx(
        tx,
        carrier,
        this.options.modelAdmissionGuard,
        this.options.now?.() ?? Date.now(),
        input.continueUnknownReadOnly,
      );
      const currencies = Object.keys(budget.binding.multiUnit.limits.moneyMicros ?? {});
      return {
        outcome,
        moneyHardCap:
          currencies.length === 0
            ? { status: 'not-configured' as const }
            : { status: 'configured' as const, currencies },
      };
    });
    if (result.outcome.kind !== 'admitted')
      throw new ModelAdmissionDeniedError(
        result.outcome.kind === 'latch-refused' ? 'admission-latch' : result.outcome.reason,
      );
    return { attemptId: result.outcome.attemptId, moneyHardCap: result.moneyHardCap };
  }

  /** Units are final per attempt, not deltas. Repeat facts are idempotent; late facts fill unknowns. */
  settleBudgetAttemptQueued(attemptId: string, outcome: ModelAttemptSettlement): Promise<void> {
    return this.settleModelAttemptQueued(attemptId, outcome);
  }

  /** Private physical owner reads the receipt of its already admitted attempt. */
  nativeModelBudgetReceipt(attemptId: string): Promise<NativeModelBudgetReceipt | undefined> {
    return this.adapter.transactionSyncQueued((tx) => {
      const row = tx.getSync<{ outcome_json: string | null }>(
        'SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id=?',
        attemptId,
      );
      const saved: unknown = JSON.parse(row?.outcome_json ?? 'null');
      if (!isPlainObject(saved) || saved.modelBilling === undefined) return undefined;
      const receipt = saved.modelBilling as NativeModelBudgetReceipt;
      prepareNativeModelBudget(receipt.snapshot, receipt.facts);
      return structuredClone(receipt);
    });
  }

  private readonly nativeDecisionDispatch = new Map<
    string,
    (tx: BetterSqliteTransactionContext) => PiAuthorityBinding
  >();

  /** Dedicated readonly judgment on the real original task. A judge never
   * impersonates the generator's model carrier or acquires another budget. */
  async beginNativeDecisionAttemptQueued(
    input: NativeEnhancedDecisionAdmissionInput & NativeEnhancedDecisionOriginal,
  ): Promise<ModelAttemptAdmission> {
    input.context.signal.throwIfAborted();
    const request = decisionRequestSchema.parse(input.request);
    input = {
      ...input,
      request,
      expectedAuthority: structuredClone(input.expectedAuthority),
      block: structuredClone(input.block),
      selection: structuredClone(input.selection),
    };
    const outcome = await this.adapter.transactionSyncQueued((tx) => {
      if (this.isLatched())
        throw new ModelAdmissionDeniedError('native-decision-admission-latched');
      input.context.signal.throwIfAborted();
      input.qualify(tx, input);
      const original = tx.getSync<{
        binding_json: string;
        payload_hash: string;
        created_at_ms: number;
      }>(
        'SELECT binding_json,payload_hash,created_at_ms FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        input.conversationId,
        input.originalRequestId,
      );
      const binding: unknown = JSON.parse(original?.binding_json ?? 'null');
      const budget = readRunBudgetFromBindingJson(original?.binding_json);
      const expected = input.expectedAuthority;
      const decisionBudget = nativeEnhancedBudgetInTx(tx, input.block);
      const current = this.authority.adjudicateInTx(tx, 'conversation', input.conversationId, {
        actor: this.currentActor(),
        expectedProjectPath: this.currentProjectPath(),
        expectedOwnerScope: expected.ownerScope,
        expectedInputRevision: expected.inputRevision,
        expectedRole: expected.role,
        expectedModel: expected.model as { provider: string; modelId: string } | undefined,
        permissions: expected.permissions,
        expectedRevisions: expected.revisions,
      });
      const expectedAuthorityHash = decisionIdentity(expected);
      const bindingAuthorityHash =
        isPlainObject(binding) && isPlainObject(binding.authority)
          ? decisionIdentity(binding.authority)
          : '';
      if (
        !isPlainObject(binding) ||
        !isPlainObject(binding.authority) ||
        !current.ok ||
        expected.scope !== 'conversation' ||
        expected.scopeId !== input.conversationId ||
        expected.projectPath !== this.currentProjectPath() ||
        decisionIdentity(current.binding) !== expectedAuthorityHash ||
        bindingAuthorityHash !==
          decisionIdentity(
            nativeSubmissionBinding(
              input.conversationId,
              input.originalRequestId,
              original!.payload_hash,
              expected,
              undefined,
              original!.created_at_ms,
            ).authority,
          ) ||
        budget.kind !== 'block' ||
        !sameRunBudgetBindingBlock(budget.block, input.block) ||
        input.context.budgetRef !== input.block.budgetRef ||
        input.context.operationId !== nativeEnhancedDecisionOperationId(decisionBudget) ||
        input.context.cancelGeneration !== expected.cancelGeneration ||
        (decisionBudget.multiUnit !== undefined &&
          decisionBudget.multiUnit.cancelGeneration !== expected.cancelGeneration)
      ) {
        throw new ModelAdmissionDeniedError('native-decision-original-binding-mismatch');
      }
      let producer:
        | { assistantEntryId: number; assistantEntrySha256: string }
        | { inputEntryId: number; inputEntrySha256: string };
      if (input.nativeTaskId !== undefined) {
        const task: unknown = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM tasks WHERE id=?',
            Number(input.nativeTaskId),
          )?.record ?? 'null',
        );
        if (
          !isPlainObject(task) ||
          String(task.id) !== input.nativeTaskId ||
          String(task.conversationId) !== input.conversationId ||
          task.kind !== 'pi.generation' ||
          task.abortRequested !== false
        )
          throw new ModelAdmissionDeniedError('native-decision-original-task-mismatch');
        if (
          typeof input.assistantEntryId !== 'number' ||
          !Number.isSafeInteger(input.assistantEntryId)
        ) {
          throw new ModelAdmissionDeniedError('native-decision-original-assistant-mismatch');
        }
        const assistant: unknown = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=? AND conversation_id=?',
            input.assistantEntryId,
            Number(input.conversationId),
          )?.record ?? 'null',
        );
        if (
          !isPlainObject(assistant) ||
          assistant.id !== input.assistantEntryId ||
          assistant.kind !== 'pi.assistant' ||
          String(assistant.conversationId) !== input.conversationId ||
          String(assistant.byTaskId) !== input.nativeTaskId
        )
          throw new ModelAdmissionDeniedError('native-decision-original-assistant-mismatch');
        producer = {
          assistantEntryId: input.assistantEntryId,
          assistantEntrySha256: decisionIdentity(assistant),
        };
      } else {
        if (input.assistantEntryId !== undefined)
          throw new ModelAdmissionDeniedError('native-decision-original-assistant-mismatch');
        const submission: unknown = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
            Number(input.conversationId),
            input.originalRequestId,
          )?.record ?? 'null',
        );
        const entry: unknown =
          isPlainObject(submission) && typeof submission.entry === 'number'
            ? JSON.parse(
                tx.getSync<{ record: string }>(
                  'SELECT record FROM entries WHERE id=? AND conversation_id=?',
                  submission.entry,
                  Number(input.conversationId),
                )?.record ?? 'null',
              )
            : undefined;
        if (
          !isPlainObject(submission) ||
          submission.type !== 'input' ||
          submission.requestId !== input.originalRequestId ||
          String(submission.conversationId) !== input.conversationId ||
          !isPlainObject(entry) ||
          entry.id !== submission.entry ||
          entry.kind !== 'pi.user' ||
          String(entry.conversationId) !== input.conversationId
        ) {
          throw new ModelAdmissionDeniedError('native-decision-original-submission-mismatch');
        }
        producer = {
          inputEntryId: submission.entry as number,
          inputEntrySha256: decisionIdentity(entry),
        };
      }
      const capture: unknown = JSON.parse(expected.revisions['closure.operation'] ?? 'null');
      const enhanced =
        isPlainObject(capture) && isPlainObject(capture.enhancedGeneration)
          ? capture.enhancedGeneration
          : undefined;
      const frozen = enhanced?.[request.purpose === 'content-rating' ? 'classifier' : 'evaluator'];
      if (
        request.purpose !== input.purpose ||
        !isPlainObject(frozen) ||
        decisionIdentity(frozen) !== input.selectionIdentity ||
        decisionIdentity(input.selection) !== input.selectionIdentity ||
        request.model.keyId !== input.selection.modelRef.keyId ||
        request.model.modelId !== input.selection.modelRef.modelId ||
        request.backend !== input.selection.connection.backend ||
        decisionIdentity(request) !== input.payloadSha256
      ) {
        throw new ModelAdmissionDeniedError('native-decision-frozen-role-mismatch');
      }
      const envelope = parseBudgetEnvelope(input.envelope);
      if (input.billingReceipt !== undefined) {
        const { snapshot, facts } = input.billingReceipt;
        if (
          decisionIdentity(snapshot.modelRef) !== decisionIdentity(input.selection.modelRef) ||
          snapshot.connectionIdentity !== decisionIdentity(input.selection.connection) ||
          decisionIdentity(snapshot.pricing ?? null) !==
            decisionIdentity(input.selection.pricing ?? null) ||
          snapshot.snapshotId !==
            `decision-pricing:${decisionIdentity(input.selection.pricing ?? null)}` ||
          decisionIdentity(prepareNativeModelBudget(snapshot, facts)) !==
            decisionIdentity(input.envelope)
        ) {
          throw new ModelAdmissionDeniedError('native-decision-billing-receipt-mismatch');
        }
      }
      const refusal =
        decisionBudget.multiUnit === undefined
          ? undefined
          : envelopeRefusal(decisionBudget.multiUnit, envelope);
      if (refusal) throw new ModelAdmissionDeniedError(refusal);
      const intentIdentity = decisionIdentity({ ...request, requestId: '' });
      const uncertain =
        input.nativeTaskId !== undefined
          ? tx.allSync<{ status: string; outcome_json: string }>(
              `SELECT status,outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND task_id=? AND phase=?
          AND status IN ('admitted','dispatching','unknown') AND json_extract(outcome_json,'$.nativeDecision.intentIdentity')=?`,
              input.conversationId,
              input.nativeTaskId,
              `enhanced-decision:${request.purpose}`,
              intentIdentity,
            )
          : tx.allSync<{ status: string; outcome_json: string }>(
              `SELECT status,outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND task_id IS NULL AND phase=?
          AND status IN ('admitted','dispatching','unknown') AND json_extract(outcome_json,'$.nativeDecision.intentIdentity')=?`,
              input.conversationId,
              `enhanced-decision:${request.purpose}`,
              intentIdentity,
            );
      if (uncertain.length) {
        const action = input.continuation;
        const goal = action && readNativeEnhancedGoalState(tx, action.ref);
        if (
          !action ||
          !goal ||
          goal.state.completed ||
          goal.state.stage === 'cancelled' ||
          !goal.state.continueActionIds.includes(action.actionId) ||
          (decisionIdentity(action.ref.operation) !== decisionIdentity(input.operation) &&
            decisionIdentity(goal.state.decisionOriginal) !== decisionIdentity(input.operation)) ||
          uncertain.some(
            (row) =>
              row.status !== 'unknown' ||
              JSON.parse(row.outcome_json).nativeDecision.continueActionId === action.actionId,
          )
        )
          throw new ModelAdmissionDeniedError('unknown-replay-refused:native-decision');
      }
      if (!envelope) throw new ModelAdmissionDeniedError('native-decision-cost-envelope-corrupt');
      const denied =
        decisionBudget.multiUnit === undefined
          ? undefined
          : this.checkRunBudgetDomainTx(
              tx,
              decisionBudget,
              envelope.upperBounds.tokens ?? 0,
              envelope,
            );
      const attemptId = randomUUID();
      const facts = {
        nativeDecision: {
          version: 1,
          purpose: request.purpose,
          requestId: request.requestId,
          intentIdentity,
          ...(input.continuation ? { continueActionId: input.continuation.actionId } : {}),
          operation: input.operation,
          originalRequestId: input.originalRequestId,
          producer,
          payloadSha256: input.payloadSha256,
          selectionIdentity: input.selectionIdentity,
          originalAuthoritySha256: bindingAuthorityHash,
          budgetRef: decisionBudget.budgetRef,
          billingEnvelope: envelope,
          budgetMode: decisionBudget.multiUnit ? 'explicit-hard-caps' : 'observational',
        },
        ...(input.billingReceipt === undefined ? {} : { modelBilling: input.billingReceipt }),
        ...(denied
          ? {}
          : decisionBudget.multiUnit
            ? { runBudget: buildMultiUnitHold(decisionBudget, envelope) }
            : envelope.upperBounds.tokens === undefined
              ? {
                  runBudgetObservation: {
                    budgetRef: decisionBudget.budgetRef,
                    reason: 'request-bound-unavailable',
                  },
                }
              : {
                  runBudget: {
                    budgetRef: decisionBudget.budgetRef,
                    version: 1,
                    unit: 'total-tokens',
                    ceilingTokens: decisionBudget.ceilingTokens,
                    reservedTokens: envelope.upperBounds.tokens,
                    bound: {
                      source: 'declared-cost-envelope',
                      provenance: envelope.provenance,
                      requestAmount: envelope.upperBounds.tokens,
                    },
                  },
                }),
      };
      tx.runSync(
        `INSERT INTO closure_pi_attempts (attempt_id,conversation_id,task_id,phase,model_provider,model_id,carrier_attempt,status,admitted_at_ms,actor,outcome_json,denial_reason)
        VALUES(?,?,?,?,?,?,1,?,?,?,?,?)`,
        attemptId,
        input.conversationId,
        input.nativeTaskId ?? null,
        `enhanced-decision:${request.purpose}`,
        request.model.keyId,
        request.model.modelId,
        denied ? 'denied' : 'admitted',
        this.options.now?.() ?? Date.now(),
        expected.actor,
        JSON.stringify(facts),
        denied ?? null,
      );
      return denied ? { denied } : { attemptId };
    });
    if (outcome.denied) throw new ModelAdmissionDeniedError(outcome.denied);
    this.nativeDecisionDispatch.set(outcome.attemptId!, (tx) => {
      input.context.signal.throwIfAborted();
      input.qualify(tx, input);
      const expected = input.expectedAuthority;
      const current = this.authority.adjudicateInTx(tx, 'conversation', input.conversationId, {
        actor: this.currentActor(),
        expectedProjectPath: this.currentProjectPath(),
        expectedOwnerScope: expected.ownerScope,
        expectedInputRevision: expected.inputRevision,
        expectedRole: expected.role,
        expectedRevisions: expected.revisions,
        expectedModel: expected.model as { provider: string; modelId: string } | undefined,
        permissions: expected.permissions,
      });
      if (!current.ok || decisionIdentity(current.binding) !== decisionIdentity(expected))
        throw new ModelAdmissionDeniedError('native-decision-original-authority-changed');
      return current.binding;
    });
    return { attemptId: outcome.attemptId! };
  }

  /** Closed SDK physical embedding admission on the existing original and
   * attempt ledger. It is neither a generation carrier nor a new budget domain. */
  async beginSdkNwmEmbeddingAttemptQueued(
    input: SdkNwmEmbeddingAdmissionInput,
  ): Promise<ModelAttemptAdmission> {
    const nowMs = this.options.now?.() ?? Date.now();
    const outcome = await this.adapter.transactionSyncQueued((tx) => {
      if (this.isLatched()) return { denied: 'sdk-nwm-embedding-admission-latched' };
      input.qualify(tx);
      const original = tx.getSync<{
        binding_json: string;
        payload_hash: string;
        created_at_ms: number;
      }>(
        'SELECT binding_json,payload_hash,created_at_ms FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        input.conversationId,
        input.originalRequestId,
      );
      const binding: unknown = JSON.parse(original?.binding_json ?? 'null');
      const budget = readRunBudgetFromBindingJson(original?.binding_json);
      const expected = input.expectedAuthority;
      const projectPath = this.currentProjectPath();
      if (
        typeof projectPath !== 'string' ||
        expected.projectPath !== projectPath ||
        expected.scope !== 'conversation' ||
        expected.scopeId !== input.conversationId
      ) {
        throw new ModelAdmissionDeniedError('sdk-nwm-embedding-project-original-required');
      }
      if (
        !original ||
        !isPlainObject(binding) ||
        binding.conversationId !== input.conversationId ||
        binding.requestId !== input.originalRequestId ||
        canonicalJsonHash(binding.authority as Json) !==
          canonicalJsonHash(
            nativeSubmissionBinding(
              input.conversationId,
              input.originalRequestId,
              original.payload_hash,
              expected,
              undefined,
              original.created_at_ms,
            ).authority as unknown as Json,
          ) ||
        budget.kind !== 'block' ||
        !sameRunBudgetBindingBlock(budget.block, input.block) ||
        input.block.boundPolicy.source !== 'validated-hard-model-limits'
      )
        throw new ModelAdmissionDeniedError('sdk-nwm-embedding-original-binding-mismatch');
      const current = this.authority.adjudicateInTx(tx, 'conversation', input.conversationId, {
        actor: this.currentActor(),
        expectedProjectPath: projectPath,
        expectedOwnerScope: expected.ownerScope,
        expectedInputRevision: expected.inputRevision,
        expectedRole: expected.role,
        expectedModel: expected.model as { provider: string; modelId: string } | undefined,
        permissions: expected.permissions,
        expectedRevisions: expected.revisions,
      });
      if (
        !current.ok ||
        canonicalJsonHash(current.binding as unknown as Json) !==
          canonicalJsonHash(expected as unknown as Json)
      ) {
        throw new ModelAdmissionDeniedError('sdk-nwm-embedding-original-authority-changed');
      }
      const submission = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
          Number(input.conversationId),
          input.originalRequestId,
        )?.record ?? 'null',
      );
      const entry =
        isPlainObject(submission) && typeof submission.entry === 'number'
          ? JSON.parse(
              tx.getSync<{ record: string }>(
                'SELECT record FROM entries WHERE id=?',
                submission.entry,
              )?.record ?? 'null',
            )
          : undefined;
      if (
        !isPlainObject(submission) ||
        submission.requestId !== input.originalRequestId ||
        String(submission.conversationId) !== input.conversationId ||
        !isPlainObject(entry) ||
        entry.id !== submission.entry ||
        String(entry.conversationId) !== input.conversationId ||
        (input.kind === 'index'
          ? submission.type !== 'write' ||
            submission.status !== 'done' ||
            entry.kind !== 'closure.sdk-nwm-index-action' ||
            expected.role !== 'sdk-nwm-index'
          : entry.kind !== 'pi.user' ||
            !input.operation ||
            ![
              'writer-selfcheck',
              'sdk-retrieval:query_story',
              'sdk-retrieval:query_relations',
            ].includes(input.role))
      ) {
        throw new ModelAdmissionDeniedError('sdk-nwm-embedding-original-purpose-mismatch');
      }
      if (input.nativeTaskId !== undefined) {
        const task = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM tasks WHERE id=?',
            Number(input.nativeTaskId),
          )?.record ?? 'null',
        );
        if (
          !isPlainObject(task) ||
          String(task.id) !== input.nativeTaskId ||
          String(task.conversationId) !== input.conversationId
        ) {
          throw new ModelAdmissionDeniedError('sdk-nwm-embedding-native-task-mismatch');
        }
      } else if (input.kind !== 'index')
        throw new ModelAdmissionDeniedError('sdk-nwm-embedding-native-task-required');
      const limit = input.inputLimit,
        amount = limit.maxInputTokens * input.inputCount;
      if (
        limit.version !== 1 ||
        !limit.provenance ||
        !Number.isSafeInteger(limit.maxInputTokens) ||
        limit.maxInputTokens <= 0 ||
        !Number.isSafeInteger(input.inputCount) ||
        input.inputCount <= 0 ||
        !Number.isSafeInteger(amount) ||
        amount <= 0 ||
        input.recipeId !== input.view.embeddingRecipeId ||
        !input.requestId ||
        !/^[a-f0-9]{64}$/.test(input.payloadSha256)
      ) {
        throw new ModelAdmissionDeniedError('sdk-nwm-embedding-no-justifiable-input-bound');
      }
      const denied = this.checkRunBudgetDomainTx(
        tx,
        nativeEnhancedBudgetInTx(tx, input.block),
        amount,
      );
      const attemptId = randomUUID();
      const receipt = {
        version: 1,
        kind: input.kind,
        originalRequestId: input.originalRequestId,
        originalBindingSha256: canonicalJsonHash(binding as Json),
        inputEntryId: String(entry.id),
        ...(input.operation ? { operation: input.operation } : {}),
        role: input.role,
        view: input.view,
        contextSha256: input.contextSha256,
        requestId: input.requestId,
        payloadSha256: input.payloadSha256,
        modelRef: { keyId: input.model.provider, modelId: input.model.modelId },
        recipeId: input.recipeId,
      };
      const hold = {
        budgetRef: input.block.budgetRef,
        version: 1,
        unit: 'total-tokens',
        ceilingTokens: input.block.ceilingTokens,
        reservedTokens: amount,
        bound: {
          source: 'validated-embedding-input-limits',
          provenance: limit.provenance,
          maxInputTokens: limit.maxInputTokens,
          inputCount: input.inputCount,
          requestAmount: amount,
        },
      };
      tx.runSync(
        `INSERT INTO closure_pi_attempts (attempt_id,conversation_id,task_id,phase,model_provider,model_id,carrier_attempt,
        status,admitted_at_ms,actor,outcome_json,denial_reason) VALUES(?,?,?,'sdk-nwm-embedding',?,?,1,?,?,?,?,?)`,
        attemptId,
        input.conversationId,
        input.nativeTaskId ?? null,
        input.model.provider,
        input.model.modelId,
        denied ? 'denied' : 'admitted',
        nowMs,
        expected.actor,
        JSON.stringify({ sdkNwmEmbedding: receipt, ...(denied ? {} : { runBudget: hold }) }),
        denied ?? null,
      );
      return denied ? { denied } : { attemptId };
    });
    if (outcome.denied !== undefined) throw new ModelAdmissionDeniedError(outcome.denied);
    return { attemptId: outcome.attemptId! };
  }

  /**
   * 排队版模型 attempt 准入（D2-I02 burst）：异步上下文里同步准入撞上在途 async
   * facade 事务（`SqliteQueueBusyError`）时改走 `transactionSyncQueued`——与兄弟事务
   * FIFO 串行、语义/拒绝路径与同步版完全一致，仍在 provider I/O 之前提交。
   */
  async beginModelAttemptQueued(
    carrier: PiInvocationCarrier,
    target?: ExternalInvocationTarget,
    supplement?: { boundary: NativeSupplementBoundary; messages: readonly Message[] },
  ): Promise<ModelAttemptAdmission> {
    await this.assertNativeSourceCurrent(carrier);
    const guard = this.options.modelAdmissionGuard;
    const nowMs = this.options.now?.() ?? Date.now();
    const outcome = await this.adapter.transactionSyncQueued((tx) => {
      if (target !== undefined) {
        const current = this.authority.adjudicateInTx(
          tx,
          'conversation',
          carrier.conversationId,
          this.authority.checkForModelAttempt({
            actor: this.currentActor(),
            expectedProjectPath: this.currentProjectPath(),
            ...(this.currentOwnerScope() === undefined
              ? {}
              : { expectedOwnerScope: this.currentOwnerScope() }),
            phase: carrier.phase,
            expectedModel: carrier.model,
          }),
        );
        const controls = current.ok
          ? JSON.parse(current.binding.revisions['closure.turn-controls'] ?? 'null')
          : undefined;
        let reason: string | undefined;
        if (
          !current.ok ||
          !externalTargetMatchesSelection(target, controls) ||
          (isCliProtocol(target.protocol)
            ? carrier.cliBudget === undefined
            : carrier.cliBudget !== undefined ||
              target.fallbackIndex < 0 ||
              carrier.modelHardLimits === undefined ||
              JSON.stringify(carrier.modelHardLimits) !== JSON.stringify(target.hardLimits))
        )
          reason = 'external-target-selection-mismatch';
        else if (target.fallbackIndex > 0) {
          const previous = tx.getSync<{
            conversation_id: string;
            task_id: string;
            status: string;
            outcome_json: string | null;
          }>(
            'SELECT conversation_id, task_id, status, outcome_json FROM closure_pi_attempts WHERE attempt_id = ?',
            target.previousAttemptId!,
          );
          const facts = previous?.outcome_json ? JSON.parse(previous.outcome_json) : undefined;
          if (supplement) {
            try {
              const { previousAttemptId: _previous, ...currentTarget } = target;
              const { previousAttemptId: _ancestor, ...oldTarget } = supplement.boundary.target;
              const task = JSON.parse(
                tx.getSync<{ record: string }>(
                  'SELECT record FROM tasks WHERE id=?',
                  Number(carrier.task),
                )?.record ?? 'null',
              );
              const memo = isPlainObject(task?.memos)
                ? task.memos[PREPARATION_ORIGIN_MEMO]
                : undefined;
              const projectPath = this.currentProjectPath();
              const origin =
                isPlainObject(memo) && projectPath
                  ? captureWorkbenchInputOrigin(tx, {
                      conversationId: carrier.conversationId,
                      taskId: carrier.task,
                      originalRequestId: controls.originRequestId,
                      memo,
                      cutoff: Number(carrier.cutoff),
                      projectPath,
                    })
                  : undefined;
              if (
                !previous ||
                previous.conversation_id !== carrier.conversationId ||
                !['unknown', 'settled'].includes(previous.status) ||
                target.previousAttemptId !== supplement.boundary.attemptId ||
                !isCliProtocol(target.protocol) ||
                canonicalJsonHash(currentTarget as unknown as Json) !==
                  canonicalJsonHash(oldTarget as unknown as Json) ||
                !origin
              )
                throw new Error('unqualified');
              assertWorkbenchExternalSuccessor(tx, {
                boundary: supplement.boundary,
                carrier,
                messages: supplement.messages,
                live: {
                  taskId: Number(carrier.task),
                  inputs: origin.inputs.map((item) => item.submissionId),
                },
                projectPath: projectPath!,
                originalRequestId: controls.originRequestId,
              });
            } catch {
              reason = 'external-workbench-predecessor-unqualified';
            }
          } else if (
            !previous ||
            previous.conversation_id !== carrier.conversationId ||
            (isCliProtocol(target.protocol) && previous.task_id !== carrier.task) ||
            !['unknown', 'settled'].includes(previous.status) ||
            !isRetiredExternalInvocation(facts, controls.originRequestId, controls) ||
            facts.cliInvocation.target.fallbackIndex >= target.fallbackIndex
          )
            reason = 'external-fallback-predecessor-unqualified';
        }
        if (reason) {
          this.insertDeniedAttempt(tx, carrier, reason, nowMs);
          return { kind: 'guard-denied' as const, reason };
        }
      }
      const admitted = this.admitModelAttemptTx(tx, carrier, guard, nowMs, undefined, target);
      if (admitted.kind === 'admitted' && target !== undefined) {
        const row = tx.getSync<{ outcome_json: string }>(
          'SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id = ?',
          admitted.attemptId,
        )!;
        const saved: unknown = JSON.parse(row.outcome_json);
        // A standalone strict HTTP admission has no run-budget outcome yet.
        // Only that absent outcome may acquire the original external facts here.
        if (saved !== null && !isPlainObject(saved))
          throw new ModelAdmissionDeniedError('external-target-outcome-corrupt');
        const facts = saved ?? {};
        const current = this.authority.adjudicateInTx(tx, 'conversation', carrier.conversationId, {
          actor: this.currentActor(),
          expectedProjectPath: this.currentProjectPath(),
          ...(this.currentOwnerScope() === undefined
            ? {}
            : { expectedOwnerScope: this.currentOwnerScope() }),
          expectedModel: carrier.model,
        });
        if (!current.ok) throw new ModelAdmissionDeniedError('external-target-authority-changed');
        const controls = JSON.parse(current.binding.revisions['closure.turn-controls']);
        const invocation = facts.cliInvocation ?? {
          version: 1,
          originalRequestId: controls.originRequestId,
          taskId: carrier.task,
        };
        if (!isPlainObject(invocation))
          throw new ModelAdmissionDeniedError('external-target-invocation-corrupt');
        invocation.target = target;
        facts.cliInvocation = invocation;
        facts.externalAuthoritySnapshot = captureExternalAuthoritySnapshot(current.binding);
        tx.runSync(
          'UPDATE closure_pi_attempts SET outcome_json = ? WHERE attempt_id = ?',
          JSON.stringify(facts),
          admitted.attemptId,
        );
      }
      return admitted;
    });
    if (outcome.kind === 'latch-refused') {
      throw new ModelAdmissionDeniedError(
        `admission-latch: ${this.latchMirror.reason ?? 'critical save failure'}`,
      );
    }
    if (
      outcome.kind === 'guard-denied' ||
      outcome.kind === 'authority-refused' ||
      outcome.kind === 'run-budget-denied'
    ) {
      throw new ModelAdmissionDeniedError(outcome.reason);
    }
    return { attemptId: outcome.attemptId };
  }

  async retireExternalFallbackQueued(
    attemptId: string,
    failure: ExternalFallbackFailure,
  ): Promise<void> {
    await this.adapter
      .transactionSyncQueued((tx) => {
        const row = tx.getSync<{
          conversation_id: string;
          task_id: string;
          status: string;
          outcome_json: string | null;
        }>(
          'SELECT conversation_id, task_id, status, outcome_json FROM closure_pi_attempts WHERE attempt_id = ?',
          attemptId,
        );
        const facts = row?.outcome_json ? JSON.parse(row.outcome_json) : undefined;
        const task = row
          ? JSON.parse(
              tx.getSync<{ record: string }>(
                'SELECT record FROM tasks WHERE id = ?',
                Number(row.task_id),
              )?.record ?? 'null',
            )
          : undefined;
        if (
          !row ||
          row.status !== 'unknown' ||
          !isPlainObject(facts?.cliInvocation) ||
          !isPlainObject(task) ||
          task.kind !== 'pi.generation' ||
          task.abortRequested !== false ||
          !isPlainObject(task.state) ||
          task.state.status !== 'running' ||
          !isPlainObject(task.state.checkpoint) ||
          task.state.checkpoint.phase !== 'request' ||
          !['auth', 'quota', 'timeout', 'server', 'network'].includes(failure.kind)
        ) {
          throw new ModelAdmissionDeniedError('external-fallback-retirement-unqualified');
        }
        facts.cliFallbackRetired = {
          version: 1,
          ...failure,
          noVisibleOutput: true,
          noNativeToolBatch: true,
        };
        tx.runSync(
          'UPDATE closure_pi_attempts SET outcome_json = ? WHERE attempt_id = ?',
          JSON.stringify(facts),
          attemptId,
        );
        return row.conversation_id;
      })
      .then((conversationId) => {
        this.retiredExternalPassports.set(attemptId, conversationId);
      });
  }

  /** One live owner may replace an overflowed CLI only after stock Pi committed
   * its blocking compaction. This passport changes no incurred usage or hold. */
  async assertExternalCompactionSuccessor(
    boundary: NativeExternalContextBoundary,
    carrier: PiInvocationCarrier,
  ): Promise<void> {
    await this.assertNativeSourceCurrent(carrier);
    await this.adapter.transactionSyncQueued((tx) => {
      const refuse = (): never => {
        throw new ModelAdmissionDeniedError('external-native-compaction-successor-unqualified');
      };
      if (
        carrier.phase !== 'generation' ||
        boundary.carrier.phase !== 'generation' ||
        carrier.conversationId !== boundary.carrier.conversationId ||
        carrier.task !== boundary.carrier.task ||
        carrier.model.provider !== boundary.carrier.model.provider ||
        carrier.model.modelId !== boundary.carrier.model.modelId ||
        carrier.cutoff === undefined ||
        carrier.cutoff === boundary.carrier.cutoff
      )
        return refuse();
      const previous = tx.getSync<{
        conversation_id: string;
        task_id: string;
        status: string;
        outcome_json: string;
      }>(
        'SELECT conversation_id,task_id,status,outcome_json FROM closure_pi_attempts WHERE attempt_id=?',
        boundary.attemptId,
      );
      const facts = JSON.parse(previous?.outcome_json ?? 'null');
      const current = this.authority.adjudicateInTx(
        tx,
        'conversation',
        carrier.conversationId,
        this.authority.checkForModelAttempt({
          actor: this.currentActor(),
          expectedProjectPath: this.currentProjectPath(),
          ...(this.currentOwnerScope() === undefined
            ? {}
            : { expectedOwnerScope: this.currentOwnerScope() }),
          phase: carrier.phase,
          expectedModel: carrier.model,
        }),
      );
      if (
        !previous ||
        previous.status !== 'unknown' ||
        previous.conversation_id !== carrier.conversationId ||
        previous.task_id !== boundary.originalCarrier.task ||
        !current.ok ||
        !externalAuthorityMatches(facts?.externalAuthoritySnapshot, current.binding) ||
        canonicalJsonHash(facts?.cliInvocation?.target as Json) !==
          canonicalJsonHash(boundary.target as unknown as Json)
      )
        return refuse();
      const task = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(carrier.task))
          ?.record ?? 'null',
      );
      const checkpoint = task?.state?.checkpoint;
      if (
        String(task?.id) !== carrier.task ||
        String(task?.conversationId) !== carrier.conversationId ||
        task?.kind !== 'pi.generation' ||
        task.abortRequested !== false ||
        task.state.status !== 'running' ||
        checkpoint?.phase !== 'request' ||
        String(checkpoint.cutoff) !== carrier.cutoff ||
        !Number.isSafeInteger(checkpoint.compacted)
      )
        return refuse();
      const compacted = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', checkpoint.compacted)
          ?.record ?? 'null',
      );
      const entryId = compacted?.state?.outcome?.result?.entryId;
      if (
        compacted?.kind !== 'pi.compaction' ||
        String(compacted.conversationId) !== carrier.conversationId ||
        compacted.input?.reason !== 'overflow' ||
        compacted.state?.status !== 'terminal' ||
        compacted.state.outcome?.status !== 'completed' ||
        !Number.isSafeInteger(entryId)
      )
        return refuse();
      const provenance = tx.getSync<{ attempt_id: string; reason: string }>(
        'SELECT attempt_id,reason FROM closure_pi_compaction WHERE conversation_id=? AND summary_entry_id=?',
        carrier.conversationId,
        String(entryId),
      );
      const producer =
        provenance &&
        tx.getSync<{
          task_id: string;
          conversation_id: string;
          phase: string;
          summary_text_sha256: string | null;
        }>(
          'SELECT task_id,conversation_id,phase,summary_text_sha256 FROM closure_pi_attempts WHERE attempt_id=?',
          provenance.attempt_id,
        );
      const entry = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM entries WHERE conversation_id=? AND id=?',
          Number(carrier.conversationId),
          entryId,
        )?.record ?? 'null',
      );
      if (
        !provenance ||
        provenance.reason !== 'overflow' ||
        producer?.task_id !== String(compacted.id) ||
        producer.conversation_id !== carrier.conversationId ||
        producer.phase !== 'compaction-summary' ||
        !producer.summary_text_sha256 ||
        entry?.kind !== 'pi.compaction' ||
        Number(carrier.cutoff) < entryId
      )
        return refuse();
      // The preparation fence rereads same-task predecessors. Preserve their
      // unknown holds and record only this proven native replacement boundary.
      tx.runSync(
        'UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?',
        JSON.stringify({
          ...facts,
          cliCompactionRetired: {
            version: 1,
            generationTaskId: carrier.task,
            compactionTaskId: compacted.id,
            summaryEntryId: entryId,
            successorCutoff: carrier.cutoff,
          },
        }),
        boundary.attemptId,
      );
    });
    await this.assertNativeSourceCurrent(carrier);
    this.retiredExternalPassports.set(boundary.attemptId, carrier.conversationId);
  }

  /** Requalify a withheld external tool reply without creating another physical attempt. */
  async assertExternalContinuation(
    carrier: PiInvocationCarrier,
    original: PiInvocationCarrier,
    attemptId: string,
    options?: { readonly allowLiveDispatchingNativeOperationTools?: boolean },
  ): Promise<void> {
    await this.adapter.transactionSyncQueued((tx) => {
      if (this.isLatched()) throw new ModelAdmissionDeniedError('external-continuation-latched');
      if (
        carrier.conversationId !== original.conversationId ||
        carrier.model.provider !== original.model.provider ||
        carrier.model.modelId !== original.model.modelId
      )
        throw new ModelAdmissionDeniedError('external-continuation-identity-mismatch');
      const guard = this.options.modelAdmissionGuard?.(carrier, admissionReader(tx));
      if (guard && !guard.ok) throw new ModelAdmissionDeniedError(guard.reason);
      const current = this.authority.adjudicateInTx(
        tx,
        'conversation',
        carrier.conversationId,
        this.authority.checkForModelAttempt({
          actor: this.currentActor(),
          expectedProjectPath: this.currentProjectPath(),
          ...(this.currentOwnerScope() === undefined
            ? {}
            : { expectedOwnerScope: this.currentOwnerScope() }),
          phase: carrier.phase,
          expectedModel: carrier.model,
        }),
      );
      if (!current.ok) throw new ModelAdmissionDeniedError(`external-continuation-${current.code}`);
      const row = tx.getSync<{
        conversation_id: string;
        task_id: string;
        status: string;
        outcome_json: string | null;
      }>(
        'SELECT conversation_id, task_id, status, outcome_json FROM closure_pi_attempts WHERE attempt_id = ?',
        attemptId,
      );
      if (
        !row ||
        row.status !== 'dispatching' ||
        row.conversation_id !== original.conversationId ||
        row.task_id !== original.task
      ) {
        throw new ModelAdmissionDeniedError('external-continuation-original-attempt-unavailable');
      }
      const facts: unknown = JSON.parse(row.outcome_json ?? 'null');
      if (
        !isPlainObject(facts) ||
        !externalAuthorityMatches(facts.externalAuthoritySnapshot, current.binding)
      ) {
        throw new ModelAdmissionDeniedError('external-continuation-authority-snapshot-mismatch');
      }
      const domain = this.options.attemptRunBudget?.(tx, carrier, options) ?? {
        kind: 'none' as const,
      };
      if (domain.kind === 'refused')
        throw new ModelAdmissionDeniedError(`run-budget-${domain.reason}`);
    });
  }

  /** Closed image-only policy: genuine committed author action and its actual task. */
  private imageCliPolicyInTx(
    tx: BetterSqliteTransactionContext,
    carrier: PiInvocationCarrier,
    cancelGeneration: number,
    domain: PiAttemptRunBudgetResolution,
  ): string | undefined {
    if (carrier.phase !== 'image-operation' || carrier.attempt !== 1 || domain.kind !== 'budget')
      return undefined;
    const task = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM tasks WHERE id=? AND conversation_id=?',
        Number(carrier.task),
        Number(carrier.conversationId),
      )?.record ?? 'null',
    );
    if (
      !isPlainObject(task) ||
      task.kind !== 'closure.image-operation-http' ||
      task.abortRequested !== false ||
      !isPlainObject(task.input) ||
      !isPlainObject(task.state) ||
      task.state.status !== 'running' ||
      !isPlainObject(task.state.checkpoint) ||
      task.state.checkpoint.phase !== 'execute' ||
      task.state.checkpoint.dispatched !== false ||
      typeof task.input.operationId !== 'string' ||
      typeof task.input.actionId !== 'string' ||
      typeof task.input.actionHash !== 'string'
    )
      return undefined;
    const revision = task.input.actionHash;
    const requestId = `${task.input.operationId}:${task.input.actionId}`;
    const submission = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(carrier.conversationId),
        requestId,
      )?.record ?? 'null',
    );
    if (
      !isPlainObject(submission) ||
      submission.type !== 'write' ||
      submission.status !== 'done' ||
      submission.requestId !== requestId ||
      String(submission.conversationId) !== carrier.conversationId ||
      typeof submission.entry !== 'number'
    )
      return undefined;
    const entry = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM entries WHERE id=? AND conversation_id=?',
        submission.entry,
        Number(carrier.conversationId),
      )?.record ?? 'null',
    );
    if (
      !isPlainObject(entry) ||
      entry.kind !== 'closure.image-operation-action' ||
      !isPlainObject(entry.data) ||
      canonicalJsonHash(entry.data as Json) !== revision ||
      !isPlainObject(entry.data.packet) ||
      !isPlainObject(entry.data.event) ||
      (entry.data.event.kind !== 'start' && entry.data.event.kind !== 'refine')
    )
      return undefined;
    // New siblings may replace the live revision. Only an actual stop or later
    // selection closes this immutable action; neither is a new execution grant.
    if (
      tx.getSync(
        `SELECT 1 FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='closure.image-operation-action'
      AND json_extract(record,'$.data.packet.operationId')=? AND (json_extract(record,'$.data.event.kind')='stop'
      OR (json_extract(record,'$.data.event.kind')='select' AND (?='start' OR id>?))) LIMIT 1`,
        Number(carrier.conversationId),
        task.input.operationId,
        entry.data.event.kind,
        submission.entry,
      )
    )
      return undefined;
    const packet = entry.data.packet;
    if (
      packet.purpose !== 'image-operation' ||
      packet.projectPath !== this.currentProjectPath() ||
      packet.operationId !== task.input.operationId ||
      packet.actionId !== task.input.actionId ||
      !isPlainObject(packet.budget) ||
      packet.budget.planId !== domain.binding.sourceRef ||
      packet.budget.ceilingTokens !== domain.binding.ceilingTokens ||
      JSON.stringify(packet.budget.cli) !== JSON.stringify(carrier.cliBudget) ||
      domain.binding.source !== 'ordinary-run-plan' ||
      domain.binding.outputCapTokens !== undefined
    )
      return undefined;
    const binding = JSON.parse(
      tx.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        carrier.conversationId,
        requestId,
      )?.binding_json ?? 'null',
    );
    if (
      !isPlainObject(binding) ||
      !isPlainObject(binding.authority) ||
      !isPlainObject(binding.authority.revisions) ||
      !isPlainObject(binding.authority.model) ||
      binding.authority.actor !== this.currentActor() ||
      binding.authority.projectPath !== this.currentProjectPath() ||
      binding.authority.role !== 'image-operation' ||
      binding.authority.cancelGeneration !== cancelGeneration ||
      binding.authority.revisions['closure.image-operation-action'] !== revision ||
      binding.authority.model.provider !== carrier.model.provider ||
      binding.authority.model.modelId !== carrier.model.modelId ||
      binding.payloadHash !==
        canonicalJsonHash({
          type: 'write',
          requestId,
          entry: { kind: entry.kind, data: entry.data },
        } as Json) ||
      !isPlainObject(binding.runBudget) ||
      canonicalJsonHash(binding.runBudget as Json) !==
        canonicalJsonHash(domain.binding as unknown as Json)
    )
      return undefined;
    return requestId;
  }

  private admitModelAttemptTx(
    tx: BetterSqliteTransactionContext,
    carrier: PiInvocationCarrier,
    guard: ModelAdmissionGuard | undefined,
    nowMs: number,
    continuation?: BudgetAttemptReservationInput['continueUnknownReadOnly'],
    target?: ExternalInvocationTarget,
  ): ModelAttemptAdmissionOutcome {
    if (this.isLatched()) {
      return { kind: 'latch-refused' as const };
    }
    if (guard !== undefined) {
      const verdict = guard(carrier, admissionReader(tx));
      if (!verdict.ok) {
        this.insertDeniedAttempt(tx, carrier, verdict.reason, nowMs);
        return { kind: 'guard-denied' as const, reason: verdict.reason };
      }
    }
    const actor = this.currentActor();
    const adjudication = this.authority.adjudicateInTx(
      tx,
      'conversation',
      carrier.conversationId,
      this.authority.checkForModelAttempt({
        actor,
        ...(this.currentProjectPath() !== undefined
          ? { expectedProjectPath: this.currentProjectPath() }
          : {}),
        ...(this.currentOwnerScope() === undefined
          ? {}
          : { expectedOwnerScope: this.currentOwnerScope() }),
        phase: carrier.phase,
        // MR-3 D2：权威行 model 已限定时，物理请求目标必须一致（model-mismatch 拒）。
        expectedModel: { provider: carrier.model.provider, modelId: carrier.model.modelId },
      }),
    );
    if (!adjudication.ok) {
      const reason = `authority-${adjudication.code}${adjudication.detail ? `: ${adjudication.detail}` : ''}`;
      this.insertDeniedAttempt(tx, carrier, reason, nowMs);
      return { kind: 'authority-refused' as const, reason };
    }
    const turnControls = JSON.parse(
      adjudication.binding.revisions['closure.turn-controls'] ?? 'null',
    );
    if (turnControls?.recoveredAuthorQuestion !== undefined) {
      try {
        if (
          typeof turnControls.recoverySessionId !== 'string' ||
          typeof turnControls.originRequestId !== 'string' ||
          this.currentProjectPath() === undefined
        )
          throw new Error('native-author-question-recovery-controls-unavailable');
        readRecoveredAuthorQuestion(tx, {
          projectPath: this.currentProjectPath()!,
          sessionId: turnControls.recoverySessionId,
          conversationId: carrier.conversationId,
          requestId: turnControls.originRequestId,
          reference: turnControls.recoveredAuthorQuestion,
          expectedRevision: adjudication.binding.revisions[RECOVERED_QUESTION_REVISION],
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.insertDeniedAttempt(tx, carrier, reason, nowMs);
        return { kind: 'guard-denied' as const, reason };
      }
    }
    // MR-6 R1 safety followup（Contract A）：同 task 存在未结算的 dispatching attempt
    // （派发 intent 已提交、结算从未落盘——跨进程崩溃残迹）时，拒绝该 task 的再次
    // 物理派发。恢复进程的 in-memory latch/unknown 镜像为空，不能依赖镜像拦截；这里
    // 按持久 attempt 行的**精确 task 身份**把关，不做会话级盲拦（同会话无关 task 的
    // 合法准入不受影响）。进程内合法重试不受影响：重试 admission 前上一 attempt 已
    // settle（unknown/aborted/settled），不可能停在 dispatching。
    const runBudget = this.options.attemptRunBudget?.(tx, carrier) ?? { kind: 'none' as const };
    const crashedDispatch = tx.getSync<{ attempt_id: string }>(
      `SELECT attempt_id FROM closure_pi_attempts WHERE task_id = ? AND status = 'dispatching' LIMIT 1`,
      carrier.task,
    );
    if (
      crashedDispatch !== undefined &&
      continuation?.previousAttemptId !== crashedDispatch.attempt_id
    ) {
      const reason = `crash-dispatch-refused: task ${carrier.task} has unsettled dispatched attempt ${crashedDispatch.attempt_id}`;
      this.insertDeniedAttempt(tx, carrier, reason, nowMs);
      return { kind: 'guard-denied' as const, reason };
    }
    // MR-6 R1 unknownRecovery followup（Contract A 收尾）：崩溃也可能落在
    // settleFailure 已把该物理 attempt 落成 status='unknown'、而 native generation
    // 尚未为该轮写入 terminal/checkpoint 之间（wrapper 先结算、后转发 error 事件）。
    // 恢复进程重驱 checkpoint 携带同 task 身份（首次重驱同 attempt 序号，后续
    // native retry 递增序号），会重放/续派该 task 的物理调用；进程内 unknownPresent
    // 镜像为空拦不住。这里按**精确持久 task 身份**拒绝该 task 的一切再准入，直到
    // 对账。用进程内镜像作「本进程亲历该 unknown」的护照区分：settleFailure 落
    // 'unknown' 时同步 markUnknownPresent，进程内合法 stock retry（native retry
    // checkpoint attempt+1 绑同 task 新 attempt）镜像必在——放行，保持既有行为；
    // 镜像缺失 ⇒ 该 'unknown' 行是死进程残迹（跨进程恢复窗）——typed 拒，拒绝行
    // 随事务落账（零 I/O，含重试序号递增后的每一轮）。不做会话级盲拦：同会话
    // 无 unknown 残迹的其它 task 合法准入不受影响。
    const unknownRows = tx.allSync<{ attempt_id: string }>(
      `SELECT attempt_id FROM closure_pi_attempts WHERE task_id = ? AND status = 'unknown' LIMIT 129`,
      carrier.task,
    );
    const unknownResidue = unknownRows.find((r) => {
      const o = this.retiredExternalPassports.get(r.attempt_id);
      const tag = `rolling-task:${carrier.conversationId}:${carrier.task}`;
      return o !== carrier.conversationId && !(carrier.phase === 'compaction-summary' && o === tag);
    });
    const explicitHardCaps =
      runBudget.kind === 'budget' && runBudget.binding.multiUnit !== undefined;
    if (
      (unknownRows.length > 128 || unknownResidue !== undefined) &&
      (explicitHardCaps || !this.unknownPresent.has(carrier.conversationId)) &&
      continuation === undefined
    ) {
      const reason = `unknown-replay-refused: task ${carrier.task} has unknown-settled attempt ${unknownResidue?.attempt_id ?? 'bounded-window-exhausted'} from a dead process; reconcile before re-dispatch`;
      this.insertDeniedAttempt(tx, carrier, reason, nowMs);
      return { kind: 'guard-denied' as const, reason };
    }
    // ── D5 run-budget：originating-run 域解析 + 原子预留（同一 fenced 事务）──
    // seam 未配置 ≡ none（legacy 语义不变）。refused = 宿主解析层 typed 拒绝
    // （plan 不可解析/绑定损坏/域不明等）；budget = 先做时代闸（§5e.3：估计时代
    // 'model-maxima' 绑定对新 budget-required 派发 typed unsupported——readable 不
    // reseed），再算保守 REQUEST bound（modelHardLimits——VALIDATED 硬限额；缺失/
    // 非 finite → no-justifiable-request-bound），后对同域全部 attempt 行
    // （settled 消耗 + held 预留 + 未对账 violation）求和比较 finite ceiling；
    // 超限 → denied 行（inspectable 金额）+ typed throw（零 I/O）。预留 hold 在
    // INSERT 的 outcome_json 上随事务提交——provider I/O 之前。并发 parent/child
    // 竞态被既有 fence 串行化：一个 winner、一个 typed denial，无超订。
    if (runBudget.kind === 'refused') {
      const reason = `run-budget-${runBudget.reason}`;
      this.insertDeniedAttempt(tx, carrier, reason, nowMs);
      return { kind: 'run-budget-denied' as const, reason };
    }
    if (runBudget.kind === 'none' && carrier.budgetEnvelope !== undefined) {
      const reason = 'run-budget-envelope-required: original multi-unit budget missing';
      this.insertDeniedAttempt(tx, carrier, reason, nowMs);
      return { kind: 'run-budget-denied', reason };
    }
    if (continuation !== undefined) {
      const previous = tx.getSync<{
        conversation_id: string;
        task_id: string;
        status: string;
        outcome_json: string | null;
      }>(
        'SELECT conversation_id,task_id,status,outcome_json FROM closure_pi_attempts WHERE attempt_id=?',
        continuation.previousAttemptId,
      );
      const hold = readAttemptRunBudgetHoldJson(previous?.outcome_json);
      if (
        unknownRows.length > 128 ||
        runBudget.kind !== 'budget' ||
        !runBudget.binding.multiUnit ||
        !hold?.multiUnit ||
        previous?.conversation_id !== carrier.conversationId ||
        previous.task_id !== carrier.task ||
        !['unknown', 'dispatching'].includes(previous.status) ||
        hold.budgetRef !== runBudget.binding.budgetRef ||
        !sameBudgetScope(hold.multiUnit, runBudget.binding.multiUnit)
      ) {
        const reason = 'unknown-replay-refused: read-only Continue original mismatch';
        this.insertDeniedAttempt(tx, carrier, reason, nowMs);
        return { kind: 'guard-denied', reason };
      }
      continuation.qualify(tx);
    }
    let cliPolicy: import('@closure/shared-contracts').CliObservedBudget | undefined;
    let cliOriginalRequestId: string | undefined;
    if (carrier.cliBudget !== undefined) {
      const parsed = cliObservedBudgetSchema.safeParse(carrier.cliBudget);
      const frozen = JSON.parse(adjudication.binding.revisions['closure.turn-controls'] ?? '{}');
      const imageOriginal =
        adjudication.binding.role === 'image-operation'
          ? this.imageCliPolicyInTx(tx, carrier, adjudication.binding.cancelGeneration, runBudget)
          : undefined;
      const original =
        adjudication.binding.role === 'image-operation'
          ? imageOriginal
          : parsed.success &&
              JSON.stringify(frozen.cliBudget) === JSON.stringify(parsed.data) &&
              typeof frozen.originRequestId === 'string' &&
              frozen.originRequestId
            ? frozen.originRequestId
            : undefined;
      if (!parsed.success || original === undefined) {
        this.insertDeniedAttempt(tx, carrier, 'cli-observed-budget-policy-mismatch', nowMs);
        return { kind: 'run-budget-denied', reason: 'cli-observed-budget-policy-mismatch' };
      }
      cliPolicy = parsed.data;
      cliOriginalRequestId = original;
    }
    let holdJson: string | undefined;
    if (runBudget.kind === 'budget') {
      const binding = nativeEnhancedBudgetInTx(tx, runBudget.binding);
      if (binding.multiUnit !== undefined) {
        const multiUnit = parseMultiUnitBudget(binding.multiUnit);
        const prepared = this.options.prepareModelBudgetInTx?.(tx, {
          carrier,
          binding,
          ...(target === undefined ? {} : { target }),
        });
        if (
          prepared &&
          (decisionIdentity(prepareNativeModelBudget(prepared.snapshot, prepared.facts)) !==
            decisionIdentity(prepared.envelope) ||
            (carrier.budgetEnvelope !== undefined &&
              decisionIdentity(carrier.budgetEnvelope) !== decisionIdentity(prepared.envelope)))
        ) {
          throw new ModelAdmissionDeniedError('native-model-budget-receipt-mismatch');
        }
        const envelope = parseBudgetEnvelope(prepared?.envelope ?? carrier.budgetEnvelope);
        const refusal = !multiUnit
          ? 'run-budget-binding-corrupt: multi-unit budget'
          : multiUnit.cancelGeneration !== adjudication.binding.cancelGeneration
            ? 'authority-conversation-cancelled: budget cancel generation changed'
            : envelopeRefusal(multiUnit, envelope);
        const denied =
          refusal ??
          this.checkRunBudgetDomainTx(tx, binding, envelope!.upperBounds.tokens ?? 0, envelope);
        if (denied !== undefined) {
          this.insertDeniedAttempt(tx, carrier, denied, nowMs);
          return { kind: 'run-budget-denied', reason: denied };
        }
        holdJson = JSON.stringify({
          runBudget: buildMultiUnitHold(binding, envelope!),
          ...(prepared
            ? { modelBilling: { snapshot: prepared.snapshot, facts: prepared.facts } }
            : {}),
        });
      } else if (carrier.budgetEnvelope !== undefined) {
        const reason = 'run-budget-binding-unsupported: envelope without multi-unit budget';
        this.insertDeniedAttempt(tx, carrier, reason, nowMs);
        return { kind: 'run-budget-denied', reason };
      } else if (binding.boundPolicy.source === 'dynamic-request-lease') {
        const override = this.dynamicBudgetOverrides.get(binding.budgetRef);
        const effectiveCeiling =
          override?.ceilingTokens !== undefined ? override.ceilingTokens : binding.ceilingTokens;
        const effectiveUnlimited =
          override?.unlimitedCeiling !== undefined
            ? override.unlimitedCeiling
            : binding.boundPolicy.unlimitedCeiling;
        const effectivePolicy = {
          ...binding.boundPolicy,
          ...(effectiveUnlimited !== undefined ? { unlimitedCeiling: effectiveUnlimited } : {}),
        };
        const effectiveBinding: PiRunBudgetBindingBlock = {
          ...binding,
          ceilingTokens: effectiveCeiling,
          boundPolicy: effectivePolicy,
        };
        const dynamicAmount =
          cliPolicy?.reservationTokens ?? computeDynamicLeaseRequestAmount(effectivePolicy);
        if (dynamicAmount === undefined) {
          const reason = 'run-budget-binding-corrupt: dynamic-request-lease policy invalid';
          this.insertDeniedAttempt(tx, carrier, reason, nowMs);
          return { kind: 'run-budget-denied' as const, reason };
        }
        const denied = this.checkRunBudgetDomainTx(tx, effectiveBinding, dynamicAmount);
        if (denied !== undefined) {
          this.insertDeniedAttempt(tx, carrier, denied, nowMs);
          return { kind: 'run-budget-denied' as const, reason: denied };
        }
        holdJson = cliPolicy
          ? JSON.stringify({
              runBudget: {
                budgetRef: effectiveBinding.budgetRef,
                version: 1,
                unit: 'total-tokens',
                ceilingTokens: effectiveBinding.ceilingTokens,
                reservedTokens: cliPolicy.reservationTokens,
                bound: { source: 'cli-observed', ...cliPolicy },
              },
            })
          : buildDynamicLeaseAttemptHoldJson(effectiveBinding, effectivePolicy, dynamicAmount);
      } else {
        const requestAmount =
          cliPolicy?.reservationTokens ??
          computeRunBudgetRequestAmount(carrier.modelHardLimits, binding.outputCapTokens);
        // Preserve a justifiable observation when available. Unknown reservation is
        // recorded explicitly, rather than invented as zero or used as admission.
        holdJson = cliPolicy
          ? JSON.stringify({
              runBudget: {
                budgetRef: binding.budgetRef,
                version: 1,
                unit: 'total-tokens',
                ceilingTokens: binding.ceilingTokens,
                reservedTokens: cliPolicy.reservationTokens,
                bound: { source: 'cli-observed', ...cliPolicy },
              },
            })
          : requestAmount === undefined
            ? JSON.stringify({
                runBudgetObservation: {
                  budgetRef: binding.budgetRef,
                  reason: 'request-bound-unavailable',
                },
              })
            : buildAttemptRunBudgetHoldJson(binding, carrier.modelHardLimits!, requestAmount);
      }
    }
    if (cliOriginalRequestId !== undefined) {
      holdJson = JSON.stringify({
        ...(holdJson ? JSON.parse(holdJson) : {}),
        cliInvocation: {
          version: 1,
          originalRequestId: cliOriginalRequestId,
          taskId: carrier.task,
        },
      });
    }
    const attemptId = randomUUID();
    tx.runSync(
      `INSERT INTO closure_pi_attempts
       (attempt_id, conversation_id, task_id, phase, model_provider, model_id, carrier_attempt, cutoff, first_kept,
        status, admitted_at_ms, actor, outcome_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'admitted', ?, ?, ?)`,
      attemptId,
      carrier.conversationId,
      carrier.task,
      carrier.phase,
      carrier.model.provider,
      carrier.model.modelId,
      carrier.attempt ?? null,
      carrier.cutoff ?? null,
      carrier.firstKept ?? null,
      nowMs,
      adjudication.binding.actor,
      holdJson ?? null,
    );
    if (carrier.phase === 'compaction-summary' && carrier.firstKept !== undefined)
      updateCompactionStagingAttemptTx(
        tx,
        carrier.conversationId,
        carrier.task,
        carrier.firstKept,
        attemptId,
      );
    return { kind: 'admitted' as const, attemptId };
  }

  /** 同域消耗/预留求和 + ceiling 比较（keyset 分页有界扫描，含 NULL/不可解析行 fail-closed）。 */
  private checkRunBudgetDomainTx(
    tx: BetterSqliteTransactionContext,
    binding: PiRunBudgetBindingBlock,
    requestAmount: number,
    envelope?: PiBudgetCostEnvelope,
  ): string | undefined {
    let multiUsage = emptyBudgetUsage();
    let consumed = 0;
    let held = 0;
    let examined = 0;
    let complete = false;
    let cursor = Number.MAX_SAFE_INTEGER;
    const doneSubmissionsByConversation = new Map<
      string,
      { requestId: unknown; answer: unknown }[] | 'saturated'
    >();
    scan: for (let page = 0; page < RUN_BUDGET_DOMAIN_ACCOUNT_MAX_PAGES; page++) {
      const rows = tx.allSync<{
        rowid: number;
        attempt_id: string;
        conversation_id: string;
        task_id: string | null;
        status: string;
        denial_reason: string | null;
        usage_json: string | null;
        outcome_json: string | null;
      }>(
        `SELECT rowid AS rowid, attempt_id, conversation_id, task_id, status, denial_reason, usage_json, outcome_json FROM closure_pi_attempts
         WHERE rowid < ?
         ORDER BY rowid DESC LIMIT ${RUN_BUDGET_DOMAIN_ACCOUNT_PAGE}`,
        cursor,
      );
      for (const row of rows) {
        examined += 1;
        if (row.outcome_json === null) {
          const refusal = this.classifyAmbiguousOutcomeRowTx(
            tx,
            row,
            binding,
            doneSubmissionsByConversation,
          );
          if (refusal !== undefined) return refusal;
          continue;
        }
        let outcome: unknown;
        try {
          outcome = JSON.parse(row.outcome_json);
        } catch {
          return `run-budget-binding-corrupt: attempt ${row.attempt_id} outcome_json unparseable; domain ${binding.budgetRef} membership indeterminable`;
        }
        if (!isPlainObject(outcome)) {
          return `run-budget-binding-corrupt: attempt ${row.attempt_id} outcome_json parseable non-object; domain ${binding.budgetRef} membership/charge indeterminable`;
        }
        const runBudget = outcome.runBudget;
        if (runBudget === null || runBudget === undefined) {
          const refusal = this.classifyAmbiguousOutcomeRowTx(
            tx,
            row,
            binding,
            doneSubmissionsByConversation,
          );
          if (refusal !== undefined) return refusal;
          continue;
        }
        const hold = parseAttemptRunBudgetHold(runBudget);
        if (hold === undefined) {
          return `run-budget-binding-corrupt: attempt ${row.attempt_id} has unparseable/invalid runBudget hold; domain ${binding.budgetRef} membership indeterminable`;
        }
        if (hold.budgetRef !== binding.budgetRef) continue;
        const inFlight = row.status === 'admitted' || row.status === 'dispatching';
        if (binding.multiUnit !== undefined) {
          if (hold.multiUnit !== undefined) {
            // A budgetRef alone never transfers in-flight costs between roots/operations.
            if (
              hold.multiUnit.rootOperationId !== binding.multiUnit.rootOperationId ||
              hold.multiUnit.operationId !== binding.multiUnit.operationId
            )
              continue;
            if (!sameBudgetScope(hold.multiUnit, binding.multiUnit))
              return 'authority-conversation-cancelled: original budget cancellation lineage changed';
            const units = multiUnitUsage(hold.multiUnit);
            multiUsage = addBudgetUsage(multiUsage, inFlight ? units : { ...units, held: {} });
            continue;
          }
          // Old rows carry token facts only. Unknown request/decision/money charges cannot migrate as zero.
          if (Object.keys(binding.multiUnit.limits).some((key) => key !== 'tokens')) {
            return `run-budget-accounting-indeterminable: legacy attempt ${row.attempt_id} has no non-token billing facts`;
          }
          multiUsage = addBudgetUsage(multiUsage, {
            known: hold.settledTokens === undefined ? {} : { tokens: hold.settledTokens },
            held:
              hold.settledTokens === undefined && inFlight ? { tokens: hold.reservedTokens } : {},
            hasUnknown: hold.settledTokens === undefined,
            hasViolation: hold.violation !== undefined,
          });
          continue;
        }
        if (hold.violation !== undefined) {
          return `run-budget-violation-pending-reconciliation: attempt ${row.attempt_id} actual ${hold.violation.actualTokens} > reserved ${hold.violation.reservedTokens} in domain ${binding.budgetRef}`;
        }
        let usage: Usage | undefined;
        if (row.usage_json !== null) {
          try {
            usage = JSON.parse(row.usage_json) as Usage;
          } catch {
            usage = undefined;
          }
        }
        const trustedUsage =
          row.status === 'settled' &&
          !(typeof outcome.reason === 'string' && outcome.reason.startsWith('usage-unknown:'));
        const settled =
          hold.bound.source === 'cli-observed'
            ? hold.settledTokens
            : (hold.settledTokens ?? (trustedUsage ? usageConsumedTokens(usage) : undefined));
        if (settled !== undefined) {
          consumed += settled;
        } else {
          if (inFlight) held += hold.reservedTokens;
          if (hold.bound.source === 'cli-observed') consumed += hold.observedTokens ?? 0;
        }
      }
      if (rows.length < RUN_BUDGET_DOMAIN_ACCOUNT_PAGE) {
        complete = true;
        break scan;
      }
      cursor = Number(rows[rows.length - 1].rowid);
    }
    if (!complete) {
      return `run-budget-scan-exhausted: domain ${binding.budgetRef} accounting incomplete after ${examined} rows examined (bounded keyset read ${RUN_BUDGET_DOMAIN_ACCOUNT_PAGE}/page × ${RUN_BUDGET_DOMAIN_ACCOUNT_MAX_PAGES} max pages; complete accounting or precise refusal — no prefix charging)`;
    }
    if (binding.multiUnit !== undefined) {
      if (envelope === undefined) return 'run-budget-envelope-required';
      return multiUnitAdmissionRefusal(binding.multiUnit, multiUsage, envelope);
    }
    const isUnlimitedDynamicLease =
      (binding.boundPolicy.source === 'dynamic-request-lease' &&
        binding.boundPolicy.unlimitedCeiling === true) ||
      binding.ceilingTokens === 0;
    if (!isUnlimitedDynamicLease && consumed + held + requestAmount > binding.ceilingTokens) {
      return `run-budget-exceeded: domain ${binding.budgetRef} consumed ${consumed} + held ${held} + request ${requestAmount} > ceiling ${binding.ceilingTokens}`;
    }
    return undefined;
  }

  /**
   * Stage 2 RequestLeaseMeter：运行中 update-budget 热调上限（无需重启 run）。
   */
  updateDynamicRunBudgetCeiling(
    budgetRef: string,
    update: {
      ceilingTokens?: number;
      addTokensDelta?: number;
      unlimitedCeiling?: boolean;
      currentCeilingTokens?: number;
    },
  ): { ceilingTokens: number; unlimitedCeiling: boolean } {
    const prev = this.dynamicBudgetOverrides.get(budgetRef);
    const baseCeiling = prev?.ceilingTokens ?? update.currentCeilingTokens ?? 0;
    let nextCeiling =
      update.ceilingTokens !== undefined
        ? Math.max(0, Math.trunc(update.ceilingTokens))
        : baseCeiling;
    if (update.addTokensDelta !== undefined && Number.isFinite(update.addTokensDelta)) {
      nextCeiling = Math.max(0, nextCeiling + Math.trunc(update.addTokensDelta));
    }
    const nextUnlimited =
      update.unlimitedCeiling !== undefined
        ? update.unlimitedCeiling
        : (prev?.unlimitedCeiling ?? nextCeiling === 0);
    this.dynamicBudgetOverrides.set(budgetRef, {
      ceilingTokens: nextCeiling,
      unlimitedCeiling: nextUnlimited,
    });
    return { ceilingTokens: nextCeiling, unlimitedCeiling: nextUnlimited };
  }

  /**
   * Stage 2 RequestLeaseMeter：查询指定 budgetRef 的实际结算与在途预留 token 汇总。
   */
  readDynamicRunBudgetAccounting(budgetRef: string): {
    consumedTokens: number;
    heldTokens: number;
    override?: { ceilingTokens?: number; unlimitedCeiling?: boolean };
  } {
    return this.adapter.transactionSync((tx) => {
      let consumed = 0;
      let held = 0;
      let cursor = Number.MAX_SAFE_INTEGER;
      for (let page = 0; page < RUN_BUDGET_DOMAIN_ACCOUNT_MAX_PAGES; page++) {
        const rows = tx.allSync<{
          rowid: number;
          status: string;
          usage_json: string | null;
          outcome_json: string | null;
        }>(
          `SELECT rowid AS rowid, status, usage_json, outcome_json FROM closure_pi_attempts
           WHERE rowid < ? AND outcome_json IS NOT NULL
           ORDER BY rowid DESC LIMIT ${RUN_BUDGET_DOMAIN_ACCOUNT_PAGE}`,
          cursor,
        );
        for (const row of rows) {
          if (!row.outcome_json) continue;
          let outcome: unknown;
          try {
            outcome = JSON.parse(row.outcome_json);
          } catch {
            continue;
          }
          if (!isPlainObject(outcome) || !isPlainObject(outcome.runBudget)) continue;
          const hold = parseAttemptRunBudgetHold(outcome.runBudget);
          if (!hold || hold.budgetRef !== budgetRef) continue;
          let usage: Usage | undefined;
          if (row.usage_json !== null) {
            try {
              usage = JSON.parse(row.usage_json) as Usage;
            } catch {
              usage = undefined;
            }
          }
          const trustedUsage =
            row.status === 'settled' &&
            !(typeof outcome.reason === 'string' && outcome.reason.startsWith('usage-unknown:'));
          const settled =
            hold.settledTokens ?? (trustedUsage ? usageConsumedTokens(usage) : undefined);
          if (settled !== undefined) {
            consumed += settled;
          } else if (row.status === 'admitted' || row.status === 'dispatching') {
            held += hold.reservedTokens;
          }
        }
        if (rows.length < RUN_BUDGET_DOMAIN_ACCOUNT_PAGE) break;
        cursor = Number(rows[rows.length - 1].rowid);
      }
      const override = this.dynamicBudgetOverrides.get(budgetRef);
      return {
        consumedTokens: consumed,
        heldTokens: held,
        ...(override !== undefined ? { override } : {}),
      };
    });
  }

  private classifyAmbiguousOutcomeRowTx(
    tx: BetterSqliteTransactionContext,
    row: {
      attempt_id: string;
      conversation_id: string;
      task_id: string | null;
      status: string;
      denial_reason: string | null;
    },
    binding: PiRunBudgetBindingBlock,
    doneSubmissionsByConversation: Map<
      string,
      { requestId: unknown; answer: unknown }[] | 'saturated'
    >,
  ): string | undefined {
    return classifyNativeOperationProjectionAmbiguousInTx(
      tx,
      row,
      binding,
      doneSubmissionsByConversation,
    );
  }

  private insertDeniedAttempt(
    tx: BetterSqliteTransactionContext,
    carrier: PiInvocationCarrier,
    reason: string,
    nowMs: number,
  ): void {
    tx.runSync(
      `INSERT INTO closure_pi_attempts
       (attempt_id, conversation_id, task_id, phase, model_provider, model_id, carrier_attempt, cutoff, first_kept,
        status, admitted_at_ms, denial_reason, actor)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'denied', ?, ?, ?)`,
      randomUUID(),
      carrier.conversationId,
      carrier.task,
      carrier.phase,
      carrier.model.provider,
      carrier.model.modelId,
      carrier.attempt ?? null,
      carrier.cutoff ?? null,
      carrier.firstKept ?? null,
      nowMs,
      reason,
      this.currentActor(),
    );
  }

  /** 派发前标记（intent 链 admitted→dispatching；崩溃恢复按 unknown 对账）。 */
  markAttemptDispatching(attemptId: string): void {
    this.adapter.transactionSync((tx) => this.markDispatchingTx(tx, attemptId));
  }

  /** 排队版（D2-I02 burst）：异步生命周期撞上在途 async facade 事务时 FIFO 串行。 */
  markAttemptDispatchingQueued(attemptId: string): Promise<void> {
    return this.adapter.transactionSyncQueued((tx) => this.markDispatchingTx(tx, attemptId));
  }

  private markDispatchingTx(tx: BetterSqliteTransactionContext, attemptId: string): void {
    const reserved = tx.getSync<{
      status: string;
      conversation_id: string;
      phase: string;
      model_provider: string;
      model_id: string;
      outcome_json: string | null;
    }>(
      'SELECT status,conversation_id,phase,model_provider,model_id,outcome_json FROM closure_pi_attempts WHERE attempt_id=?',
      attemptId,
    );
    const budgetHold = readAttemptRunBudgetHoldJson(reserved?.outcome_json);
    if (budgetHold?.multiUnit || reserved?.phase.startsWith('enhanced-decision:')) {
      if (reserved!.status !== 'admitted')
        throw new ModelAdmissionDeniedError('run-budget-attempt-already-dispatched');
      const decision = reserved!.phase.startsWith('enhanced-decision:');
      const qualifyDecision = decision ? this.nativeDecisionDispatch.get(attemptId) : undefined;
      if (decision && !qualifyDecision)
        throw new ModelAdmissionDeniedError('native-decision-dispatch-issuer-unavailable');
      const current = qualifyDecision
        ? { ok: true as const, binding: qualifyDecision(tx) }
        : this.authority.adjudicateInTx(
            tx,
            'conversation',
            reserved!.conversation_id,
            this.authority.checkForModelAttempt({
              actor: this.currentActor(),
              expectedProjectPath: this.currentProjectPath(),
              ...(this.currentOwnerScope() === undefined
                ? {}
                : { expectedOwnerScope: this.currentOwnerScope() }),
              phase: reserved!.phase,
              expectedModel: { provider: reserved!.model_provider, modelId: reserved!.model_id },
            }),
          );
      if (
        !current.ok ||
        (budgetHold?.multiUnit !== undefined &&
          current.binding.cancelGeneration !== budgetHold.multiUnit.cancelGeneration)
      ) {
        throw new ModelAdmissionDeniedError(
          `authority-${current.ok ? 'conversation-cancelled' : current.code}`,
        );
      }
    }
    tx.runSync(
      `UPDATE closure_pi_attempts SET status = 'dispatching' WHERE attempt_id = ? AND status = 'admitted'`,
      attemptId,
    );
    const attempt = tx.getSync<ResearchSummaryAttempt & { cutoff: string | null }>(
      'SELECT * FROM closure_pi_attempts WHERE attempt_id=?',
      attemptId,
    );
    if (!attempt || attempt.status !== 'dispatching') return;
    if (attempt.phase === 'compaction-summary' && this.currentProjectPath()) {
      captureResearchSummaryAttempt(
        tx,
        attempt,
        () => {
          const verdict = this.authority.adjudicateInTx(
            tx,
            'conversation',
            attempt.conversation_id,
            this.authority.checkForModelAttempt({
              actor: this.currentActor(),
              expectedProjectPath: this.currentProjectPath(),
              ...(this.currentOwnerScope() === undefined
                ? {}
                : { expectedOwnerScope: this.currentOwnerScope() }),
              phase: attempt.phase,
              expectedModel: { provider: attempt.model_provider, modelId: attempt.model_id },
            }),
          );
          if (!verdict.ok) throw new ModelAdmissionDeniedError(`research-summary-${verdict.code}`);
          return verdict.binding;
        },
        this.currentActor(),
        this.currentProjectPath()!,
      );
      return;
    }
    if (attempt.phase !== 'generation') return;
    const task = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(attempt.task_id))
        ?.record ?? 'null',
    );
    const memo =
      isPlainObject(task) && isPlainObject(task.memos)
        ? task.memos[PREPARATION_ORIGIN_MEMO]
        : undefined;
    if (memo === undefined) return;
    if (isPlainObject(memo) && memo.kind === 'generic') {
      const saved =
        attempt.outcome_json === null ? {} : (JSON.parse(attempt.outcome_json) as unknown);
      // Only durable accepted workbench input gets this origin. Generic paid-child preparation is unchanged.
      if (!isPlainObject(saved))
        throw new ModelAdmissionDeniedError('workbench-input-outcome-corrupt');
      const projectPath = this.currentProjectPath();
      const current = this.authority.adjudicateInTx(
        tx,
        'conversation',
        attempt.conversation_id,
        this.authority.checkForModelAttempt({
          actor: this.currentActor(),
          expectedProjectPath: projectPath,
          ...(this.currentOwnerScope() === undefined
            ? {}
            : { expectedOwnerScope: this.currentOwnerScope() }),
          phase: attempt.phase,
          expectedModel: { provider: attempt.model_provider, modelId: attempt.model_id },
        }),
      );
      const originalRequestId = isPlainObject(saved.cliInvocation)
        ? saved.cliInvocation.originalRequestId
        : current.ok
          ? JSON.parse(current.binding.revisions['closure.turn-controls'] ?? 'null')
              ?.originRequestId
          : undefined;
      const origin =
        typeof originalRequestId === 'string' &&
        projectPath &&
        current.ok &&
        (saved.cliInvocation === undefined ||
          externalAuthorityMatches(saved.externalAuthoritySnapshot, current.binding))
          ? captureWorkbenchInputOrigin(tx, {
              conversationId: attempt.conversation_id,
              taskId: attempt.task_id,
              originalRequestId,
              memo,
              cutoff: Number(attempt.cutoff),
              projectPath,
            })
          : undefined;
      if (
        !origin &&
        saved.cliInvocation === undefined &&
        saved.workbenchInputOrigin === undefined
      ) {
        const hasWorkbench =
          Array.isArray(memo.inputs) &&
          memo.inputs
            .slice(0, 102)
            .some(
              (id) =>
                typeof id === 'number' &&
                tx.getSync(
                  "SELECT 1 FROM submissions s JOIN entries e ON e.id=json_extract(s.record,'$.entry') WHERE s.id=? AND json_extract(e.record,'$.kind')='closure.workbench-input'",
                  id,
                ),
            );
        if (!hasWorkbench) return;
      }
      if (
        !origin ||
        (saved.workbenchInputOrigin !== undefined &&
          canonicalJsonHash(saved.workbenchInputOrigin as Json) !==
            canonicalJsonHash(origin as unknown as Json))
      ) {
        throw new ModelAdmissionDeniedError('workbench-input-origin-unqualified');
      }
      tx.runSync(
        'UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?',
        JSON.stringify({ ...saved, workbenchInputOrigin: origin }),
        attemptId,
      );
      return;
    }
    if (
      !isPlainObject(memo) ||
      typeof memo.inputEntryId !== 'number' ||
      typeof memo.submissionId !== 'number' ||
      !Number.isSafeInteger(memo.inputEntryId) ||
      !Number.isSafeInteger(memo.submissionId)
    )
      throw new ModelAdmissionDeniedError('native-input-origin-memo-corrupt');
    const carrier: PiInvocationCarrier = {
      conversationId: attempt.conversation_id,
      task: attempt.task_id,
      phase: 'generation',
      attempt: attempt.carrier_attempt ?? undefined,
      model: { provider: attempt.model_provider, modelId: attempt.model_id },
    };
    const witness: PiNativePreparationWitness = {
      kind: 'model-preparation',
      projectPath: this.currentProjectPath() ?? '',
      conversationId: carrier.conversationId,
      taskId: carrier.task,
      phase: 'generation',
      ordinal: attempt.carrier_attempt!,
      attemptId,
    };
    const original = readNativePreparationFacts(tx, {
      witness,
      authority: this.authority,
      actor: this.currentActor(),
      projectPath: witness.projectPath,
      allowStandalone: true,
    });
    assertNativePreparationDomain(
      original,
      this.options.attemptRunBudget?.(tx, carrier) ?? { kind: 'none' },
    );
    const binding = JSON.parse(
      tx.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        carrier.conversationId,
        original.originalRequestId,
      )!.binding_json,
    );
    const user = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', memo.inputEntryId)!
        .record,
    );
    const origin = {
      version: 1,
      conversationId: carrier.conversationId,
      taskId: carrier.task,
      requestId: original.originalRequestId,
      submissionId: memo.submissionId,
      inputEntryId: memo.inputEntryId,
      bindingHash: canonicalJsonHash(binding as Json),
      inputEntryHash: canonicalJsonHash(user as Json),
    };
    const outcome = attempt.outcome_json === null ? {} : JSON.parse(attempt.outcome_json);
    if (
      !isPlainObject(outcome) ||
      (outcome.nativeInputOrigin !== undefined &&
        canonicalJsonHash(outcome.nativeInputOrigin as Json) !== canonicalJsonHash(origin as Json))
    ) {
      throw new ModelAdmissionDeniedError('native-input-origin-mismatch');
    }
    // Persist validated source facts before physical I/O; vendor task memos retire at completion.
    tx.runSync(
      'UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?',
      JSON.stringify({ ...outcome, nativeInputOrigin: origin }),
      attemptId,
    );
  }

  async recordArcHttpInput(
    witness: PiNativePreparationWitness,
    protocol: string,
    body: string,
    prepared: NativeHttpPreparedInput,
  ): Promise<void> {
    await this.assertModelPreparationCurrent(witness);
    const { recordArcHttpInputInTx } = await import('./nativeArcCompletion');
    const { recordAtlasSyncHttpInputInTx } = await import('./nativeAtlasSyncReview');
    const { recordNativePhysicalOperandsInTx } = await import('./nativePreparationWitness');
    await this.adapter.transactionSyncQueued((tx) => {
      recordNativePhysicalOperandsInTx(tx, witness, prepared.physicalOperands);
      recordArcHttpInputInTx(tx, witness, protocol, body, prepared);
      recordAtlasSyncHttpInputInTx(tx, witness, protocol, body, prepared);
    });
  }

  async recordToolImageDeliveries(
    witness: PiNativePreparationWitness,
    deliveries: readonly import('./nativeToolImageDelivery').NativeToolImageCarrierDelivery[],
  ): Promise<void> {
    await this.assertModelPreparationCurrent(witness);
    const { recordNativeToolImageDeliveriesInTx } = await import('./nativeToolImageDelivery');
    await this.adapter.transactionSyncQueued((tx) =>
      recordNativeToolImageDeliveriesInTx(tx, witness, deliveries),
    );
  }

  settleModelAttempt(attemptId: string, outcome: ModelAttemptSettlement): void {
    this.adapter.transactionSync((tx) => this.settleAttemptTx(tx, attemptId, outcome));
    this.options.onAttemptSettled?.({ attemptId, status: outcome.status });
  }

  /** 排队版 settle（D2-I02 burst）：异步生命周期撞上在途 async facade 事务时 FIFO 串行。 */
  settleModelAttemptQueued(
    attemptId: string,
    outcome: ModelAttemptSettlement,
    completion?: CliProviderCompletionWrite,
  ): Promise<void> {
    return this.adapter
      .transactionSyncQueued((tx) => this.settleAttemptTx(tx, attemptId, outcome, completion))
      .then(() => {
        this.nativeDecisionDispatch.delete(attemptId);
        this.options.onAttemptSettled?.({ attemptId, status: outcome.status });
      });
  }

  private settleAttemptTx(
    tx: BetterSqliteTransactionContext,
    attemptId: string,
    outcome: ModelAttemptSettlement,
    completion?: CliProviderCompletionWrite,
  ): void {
    // D5：merge-preserving 结算——既有 outcome_json 解析为对象时浅合并（reason
    // 更新、未知键与 runBudget hold 存活；可信 usage → settledTokens 恰好一次 +
    // 超 bound 真实 violation 记录）；既有文本不可解析 → 原字节保留（reason 跳过
    // 该行；usage_json 独立列不受影响）。无既有 outcome 且无 reason/hold 更新 →
    // 维持 null（与旧 COALESCE 语义一致）。
    const existing = tx.getSync<{
      outcome_json: string | null;
      status: string;
      usage_json: string | null;
      phase: string;
      conversation_id: string;
      task_id: string | null;
    }>(
      'SELECT outcome_json,status,usage_json,phase,conversation_id,task_id FROM closure_pi_attempts WHERE attempt_id = ?',
      attemptId,
    );
    let saved: unknown;
    try {
      saved = JSON.parse(existing?.outcome_json ?? 'null');
    } catch {
      /* The existing merge policy preserves corrupt outcome bytes. */
    }
    const observationalDecision =
      isPlainObject(saved) &&
      isPlainObject(saved.nativeDecision) &&
      saved.nativeDecision.version === 1 &&
      saved.nativeDecision.budgetMode === 'observational'
        ? saved.nativeDecision
        : undefined;
    let priced = outcome.priceCalculated;
    if (priced !== undefined) {
      if (outcome.usageFinal === false)
        throw new ModelAdmissionDeniedError('native-model-price-settlement-usage-not-final');
      const receipt = isPlainObject(saved)
        ? (saved.modelBilling as NativeModelBudgetReceipt | undefined)
        : undefined;
      const expected =
        receipt && prepareNativeModelPriceSettlement(receipt.snapshot, priced.usage, receipt.facts);
      if (
        !expected ||
        decisionIdentity(expected) !== decisionIdentity(priced) ||
        (isPlainObject(saved) &&
          saved.priceCalculated !== undefined &&
          decisionIdentity(saved.priceCalculated) !== decisionIdentity(priced))
      ) {
        throw new ModelAdmissionDeniedError('native-model-price-settlement-mismatch');
      }
      if (!readAttemptRunBudgetHoldJson(existing?.outcome_json)?.multiUnit) priced = undefined;
    }
    if (outcome.budgetActual !== undefined && !observationalDecision) {
      const hold = readAttemptRunBudgetHoldJson(existing?.outcome_json);
      if (!hold?.multiUnit)
        throw new ModelAdmissionDeniedError(
          'run-budget-settlement-conflict: original multi-unit hold required',
        );
    }
    const planUsage = outcome.planUsage;
    const usage =
      planUsage?.state === 'known' && outcome.status === 'settled'
        ? planAttemptUsage(planUsage)
        : planUsage === undefined
          ? outcome.usage
          : undefined;
    let mergedOutcomeJson = mergeAttemptOutcomeJson(
      existing?.outcome_json ?? null,
      {
        ...(observationalDecision && outcome.usageFinal === false
          ? { reason: 'usage-unknown:decision-partial' }
          : outcome.reason !== undefined
            ? { reason: outcome.reason }
            : {}),
        // A partial decision report is observable usage, never a complete token total.
        usage: observationalDecision && outcome.usageFinal === false ? undefined : usage,
        budgetActual: observationalDecision
          ? undefined
          : priced
            ? {
                ...outcome.budgetActual,
                moneyMicros: { ...priced.moneyMicros, ...outcome.budgetActual?.moneyMicros },
              }
            : outcome.budgetActual,
        cliUsageFinal: outcome.usageFinal ?? outcome.status === 'settled',
      },
      this.options.now?.() ?? Date.now(),
    );
    if (outcome.priceCalculated !== undefined) {
      mergedOutcomeJson = JSON.stringify({
        ...(isPlainObject(saved) ? saved : {}),
        ...JSON.parse(mergedOutcomeJson ?? '{}'),
        priceCalculated: outcome.priceCalculated,
        ...(outcome.budgetActual === undefined
          ? {}
          : { reportedBudgetUnits: outcome.budgetActual }),
      });
    }
    if (observationalDecision) {
      const actual =
        outcome.budgetActual === undefined ? undefined : parseBudgetUnits(outcome.budgetActual);
      if (outcome.budgetActual !== undefined && !actual)
        throw new ModelAdmissionDeniedError('native-decision-invalid-reported-units');
      const prior = parseBudgetUnits(observationalDecision.reportedUnits ?? {});
      if (!prior) throw new ModelAdmissionDeniedError('native-decision-reported-units-corrupt');
      const priorEntries = new Map(budgetUnitEntries(prior));
      for (const [unit, amount] of budgetUnitEntries(actual ?? {})) {
        if (priorEntries.has(unit) && priorEntries.get(unit) !== amount)
          throw new ModelAdmissionDeniedError(`run-budget-settlement-conflict: ${unit}`);
      }
      const reportedUnits = {
        ...prior,
        ...actual,
        ...(prior.moneyMicros || actual?.moneyMicros
          ? { moneyMicros: { ...prior.moneyMicros, ...actual?.moneyMicros } }
          : {}),
      };
      mergedOutcomeJson = JSON.stringify({
        ...(saved as Record<string, unknown>),
        ...JSON.parse(mergedOutcomeJson ?? '{}'),
        nativeDecision: {
          ...observationalDecision,
          reportedUnits,
          usageComplete:
            observationalDecision.usageComplete === true || outcome.usageFinal === true,
        },
      });
    }
    if (planUsage !== undefined) {
      const saved = JSON.parse(mergedOutcomeJson ?? existing?.outcome_json ?? '{}');
      mergedOutcomeJson = JSON.stringify({ ...saved, planUsage });
    }
    if (
      existing?.status === 'admitted' &&
      existing.phase === 'generation' &&
      existing.task_id !== null &&
      !(isPlainObject(saved) && saved.nativeInputOrigin !== undefined)
    ) {
      const task = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM tasks WHERE id=?',
          Number(existing.task_id),
        )?.record ?? 'null',
      );
      const memo =
        isPlainObject(task) && isPlainObject(task.memos)
          ? task.memos[PREPARATION_ORIGIN_MEMO]
          : undefined;
      if (
        isPlainObject(memo) &&
        memo.kind !== 'generic' &&
        typeof memo.requestId === 'string' &&
        memo.requestId &&
        typeof memo.submissionId === 'number' &&
        Number.isSafeInteger(memo.submissionId) &&
        typeof memo.inputEntryId === 'number' &&
        Number.isSafeInteger(memo.inputEntryId)
      ) {
        const bindingRow = tx.getSync<{ binding_json: string }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          existing.conversation_id,
          memo.requestId,
        );
        const userRow = tx.getSync<{ record: string }>(
          'SELECT record FROM entries WHERE id=?',
          memo.inputEntryId,
        );
        if (bindingRow && userRow) {
          const parsedOutcome = mergedOutcomeJson ? JSON.parse(mergedOutcomeJson) : {};
          if (isPlainObject(parsedOutcome)) {
            const origin = {
              version: 1,
              conversationId: existing.conversation_id,
              taskId: existing.task_id,
              requestId: memo.requestId,
              submissionId: memo.submissionId,
              inputEntryId: memo.inputEntryId,
              bindingHash: canonicalJsonHash(JSON.parse(bindingRow.binding_json) as Json),
              inputEntryHash: canonicalJsonHash(JSON.parse(userRow.record) as Json),
            };
            mergedOutcomeJson = JSON.stringify({ ...parsedOutcome, nativeInputOrigin: origin });
          }
        }
      }
    }
    if (completion) {
      const fact = this.providerCompletionTx(tx, attemptId, outcome, completion);
      if (fact !== undefined) {
        const merged: unknown = JSON.parse(mergedOutcomeJson ?? '{}');
        if (!isPlainObject(merged))
          throw new ModelAdmissionDeniedError('cli-provider-completion-outcome-corrupt');
        mergedOutcomeJson = JSON.stringify({ ...merged, cliProviderCompletion: fact });
        const prior: unknown = JSON.parse(existing?.outcome_json ?? 'null');
        if (isPlainObject(prior) && prior.cliProviderCompletion !== undefined) {
          if (
            existing!.status !== outcome.status ||
            existing!.outcome_json !== mergedOutcomeJson ||
            (outcome.usage !== undefined && existing!.usage_json !== JSON.stringify(outcome.usage))
          ) {
            throw new ModelAdmissionDeniedError('cli-provider-completion-conflict-mismatch');
          }
          return;
        }
      }
    }
    const priorBudget = readAttemptRunBudgetHoldJson(existing?.outcome_json);
    const status =
      (priorBudget?.multiUnit || observationalDecision) &&
      (existing!.status === 'aborted' ||
        (existing!.status === 'settled' && outcome.status === 'unknown'))
        ? existing!.status
        : outcome.status;
    if (
      priorBudget?.multiUnit &&
      status === existing!.status &&
      (mergedOutcomeJson ?? existing!.outcome_json) === existing!.outcome_json &&
      (outcome.usage === undefined || JSON.stringify(outcome.usage) === existing!.usage_json) &&
      outcome.summaryTextSha256 === undefined
    )
      return;
    tx.runSync(
      `UPDATE closure_pi_attempts
       SET status = ?, settled_at_ms = ?, usage_json = COALESCE(?, usage_json),
           outcome_json = COALESCE(?, outcome_json),
           summary_text_sha256 = COALESCE(?, summary_text_sha256)
       WHERE attempt_id = ?`,
      status,
      this.options.now?.() ?? Date.now(),
      planUsage !== undefined
        ? JSON.stringify({
            ...(usage ?? {}),
            ...planUsage.tokens,
            billing: 'chatgpt-plan',
            cost: null,
            state: planUsage.state,
          })
        : outcome.usage === undefined
          ? null
          : JSON.stringify(outcome.usage),
      mergedOutcomeJson ?? null,
      outcome.summaryTextSha256 ?? null,
      attemptId,
    );
    if (
      existing?.phase === 'compaction-summary' &&
      (status === 'aborted' || status === 'unknown' || outcome.releaseCompactionStaging === true)
    )
      clearCompactionStagingAttemptTx(tx, existing.conversation_id, attemptId);
  }

  private providerCompletionTx(
    tx: BetterSqliteTransactionContext,
    attemptId: string,
    settlement: ModelAttemptSettlement,
    input: CliProviderCompletionWrite,
  ) {
    input.assertLive();
    const carrier = input.carrier;
    const refuse = (part: string): never => {
      throw new ModelAdmissionDeniedError(`cli-provider-completion-${part}-mismatch`);
    };
    const row = tx.getSync<{
      conversation_id: string;
      task_id: string;
      phase: string;
      carrier_attempt: number;
      actor: string;
      model_provider: string;
      model_id: string;
      status: string;
      outcome_json: string | null;
      admitted_at_ms: number;
    }>('SELECT * FROM closure_pi_attempts WHERE attempt_id=?', attemptId);
    if (
      !row ||
      settlement.status === 'aborted' ||
      !['settled', 'unknown'].includes(settlement.status) ||
      row.conversation_id !== carrier.conversationId ||
      row.task_id !== carrier.task ||
      row.phase !== carrier.phase ||
      row.carrier_attempt !== carrier.attempt ||
      row.model_provider !== carrier.model.provider ||
      row.model_id !== carrier.model.modelId ||
      row.actor !== this.currentActor() ||
      !isCliProtocol(input.target.protocol)
    )
      return refuse('attempt');
    const saved: unknown = JSON.parse(row.outcome_json ?? 'null');
    if (
      !isPlainObject(saved) ||
      !isPlainObject(saved.cliInvocation) ||
      saved.cliInvocation.version !== 1 ||
      saved.cliInvocation.originalRequestId !== input.originalRequestId ||
      saved.cliInvocation.taskId !== carrier.task ||
      canonicalJsonHash(saved.cliInvocation.target as Json) !==
        canonicalJsonHash(input.target as unknown as Json)
    )
      return refuse('invocation');
    const bindingRow = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      carrier.conversationId,
      input.originalRequestId,
    );
    if (bindingRow === undefined && carrier.phase === 'compaction-summary') {
      const project = this.currentProjectPath();
      const manual =
        project === undefined
          ? []
          : tx.allSync<{ payload_hash: string }>(
              `SELECT payload_hash FROM closure_pi_manual_compactions
        WHERE project_path=? AND conversation_id=? AND request_id=? AND status='running' LIMIT 2`,
              project,
              carrier.conversationId,
              input.originalRequestId,
            );
      const current = this.authority.adjudicateInTx(
        tx,
        'conversation',
        carrier.conversationId,
        this.authority.checkForModelAttempt({
          actor: row.actor,
          expectedProjectPath: this.currentProjectPath(),
          ...(this.currentOwnerScope() === undefined
            ? {}
            : { expectedOwnerScope: this.currentOwnerScope() }),
          phase: carrier.phase,
          expectedModel: carrier.model,
        }),
      );
      const controls: unknown = current.ok
        ? JSON.parse(current.binding.revisions['closure.turn-controls'] ?? 'null')
        : undefined;
      const cli = cliObservedBudgetSchema.safeParse(carrier.cliBudget);
      if (
        manual.length === 1 &&
        /^[a-f0-9]{64}$/.test(manual[0].payload_hash) &&
        current.ok &&
        current.binding.role === 'contextSummary' &&
        externalAuthorityMatches(saved.externalAuthoritySnapshot, current.binding) &&
        current.binding.revisions['closure.maintenance-kind'] === 'manual-compaction' &&
        current.binding.revisions['closure.operation-source-validation'] === 'required' &&
        isPlainObject(controls) &&
        controls.originRequestId === input.originalRequestId &&
        externalTargetMatchesSelection(input.target, controls) &&
        cli.success &&
        canonicalJsonHash(controls.cliBudget as Json) ===
          canonicalJsonHash(cli.data as unknown as Json)
      ) {
        // A genuine manual compaction has no originating input submission. It
        // keeps its ordinary accounting, but cannot mint a research exception.
        return undefined;
      }
    }
    const binding: unknown = JSON.parse(bindingRow?.binding_json ?? 'null');
    if (
      !isPlainObject(binding) ||
      !isPlainObject(binding.authority) ||
      !isPlainObject(binding.authority.revisions) ||
      binding.conversationId !== carrier.conversationId ||
      binding.requestId !== input.originalRequestId ||
      binding.authority.actor !== row.actor ||
      binding.authority.projectPath !== this.currentProjectPath() ||
      canonicalJsonHash(binding.authority.model as Json) !==
        canonicalJsonHash(carrier.model as unknown as Json)
    )
      return refuse('binding');
    const controls: unknown = JSON.parse(
      String(binding.authority.revisions['closure.turn-controls'] ?? 'null'),
    );
    if (!externalTargetMatchesSelection(input.target, controls)) return refuse('target');
    const bindingHash = canonicalJsonHash(binding as Json);
    if (carrier.phase === 'generation') {
      const original = saved.nativeInputOrigin;
      if (saved.workbenchInputOrigin !== undefined) {
        const supplement = readWorkbenchInputOrigin(tx, {
          conversationId: carrier.conversationId,
          taskId: carrier.task,
          originalRequestId: input.originalRequestId,
          candidate: saved.workbenchInputOrigin,
          projectPath: this.currentProjectPath(),
        });
        if (!supplement || supplement.bindingHash !== bindingHash || original !== undefined)
          return refuse('origin');
      } else if (
        !isPlainObject(original) ||
        original.version !== 1 ||
        original.conversationId !== carrier.conversationId ||
        original.taskId !== carrier.task ||
        original.requestId !== input.originalRequestId ||
        original.bindingHash !== bindingHash
      )
        return refuse('origin');
    } else if (isPlainObject(saved.nativeResearchSummaryOrigin)) {
      const candidate = saved.nativeResearchSummaryOrigin.candidate;
      if (
        !isPlainObject(candidate) ||
        !isPlainObject(candidate.original) ||
        candidate.original.bindingHash !== bindingHash ||
        candidate.original.requestId !== input.originalRequestId ||
        candidate.conversationId !== carrier.conversationId ||
        candidate.summaryTaskId !== carrier.task
      )
        return refuse('origin');
    }
    const current = this.authority.adjudicateInTx(
      tx,
      'conversation',
      carrier.conversationId,
      this.authority.checkForModelAttempt({
        actor: row.actor,
        expectedProjectPath: this.currentProjectPath(),
        ...(this.currentOwnerScope() === undefined
          ? {}
          : { expectedOwnerScope: this.currentOwnerScope() }),
        phase: carrier.phase,
        expectedModel: carrier.model,
      }),
    );
    if (!current.ok || !externalAuthorityMatches(saved.externalAuthoritySnapshot, current.binding))
      return refuse('authority');
    if (
      current.binding.scope !== 'conversation' ||
      current.binding.scopeId !== carrier.conversationId ||
      Object.entries(binding.authority).some(
        ([key, value]) =>
          canonicalJsonHash(value as Json) !==
          canonicalJsonHash((current.binding as unknown as Record<string, Json>)[key]),
      )
    )
      return refuse('authority');
    const task = tx.getSync<{ record: string }>(
      'SELECT record FROM tasks WHERE id=?',
      Number(carrier.task),
    );
    const record: unknown = JSON.parse(task?.record ?? 'null');
    if (
      !isPlainObject(record) ||
      String(record.id) !== carrier.task ||
      String(record.conversationId) !== carrier.conversationId ||
      record.kind !== (carrier.phase === 'generation' ? 'pi.generation' : 'pi.compaction') ||
      record.abortRequested !== false
    )
      return refuse('task');
    const existing =
      saved.cliProviderCompletion === undefined
        ? undefined
        : cliProviderCompletionSchema.parse(saved.cliProviderCompletion);
    if (existing === undefined && row.status !== 'dispatching') return refuse('state');
    if (existing !== undefined && row.status !== settlement.status) return refuse('state');
    const now = existing?.completedAtMs ?? this.options.now?.() ?? Date.now();
    if (now < row.admitted_at_ms) return refuse('completion-time');
    const immutableHold = isPlainObject(saved.runBudget)
      ? Object.fromEntries(
          Object.entries(saved.runBudget).filter(
            ([k]) =>
              !['settledTokens', 'observedTokens', 'softLimitExceeded', 'violation'].includes(k),
          ),
        )
      : (saved.runBudget ?? null);
    const fact = cliProviderCompletionSchema.parse({
      version: 1,
      attemptId,
      conversationId: carrier.conversationId,
      taskId: carrier.task,
      phase: carrier.phase,
      ordinal: carrier.attempt,
      actor: row.actor,
      originalRequestId: input.originalRequestId,
      model: carrier.model,
      bindingHash,
      targetHash: canonicalJsonHash(input.target as unknown as Json),
      holdHash: canonicalJsonHash(immutableHold as Json),
      ...(carrier.phase === 'compaction-summary'
        ? { summaryTextSha256: cliCompletionTextHash(input.text.trim()) }
        : {
            textSha256: cliCompletionTextHash(input.text),
            ...(input.reasoning === undefined
              ? {}
              : { reasoningSha256: cliCompletionTextHash(input.reasoning) }),
          }),
      completedAtMs: now,
    });
    if (existing && canonicalJsonHash(existing as Json) !== canonicalJsonHash(fact as Json))
      return refuse('conflict');
    input.assertLive();
    return fact;
  }

  /**
   * 迟到 usage 更新原 attempt（不重置状态、不释放 unknown 预留）。D5：同规则
   * merge-preserve——有效 hold + 可信 usage → settledTokens/violation 落账
   * （迟到 usage 对账原 attempt，无新派发）；不可解析 outcome → 原字节保留。
   */
  updateAttemptUsage(attemptId: string, usage: AttemptUsage): void {
    this.adapter.transactionSync((tx) => {
      const existing = tx.getSync<{ outcome_json: string | null }>(
        'SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id = ?',
        attemptId,
      );
      const facts: unknown = existing?.outcome_json ? JSON.parse(existing.outcome_json) : undefined;
      if (isPlainObject(facts) && facts.planUsage !== undefined) {
        // A late generic observation cannot certify a missing plan terminal receipt.
        // Keep the original receipt, status and hold, and attach facts to that same attempt.
        tx.runSync(
          'UPDATE closure_pi_attempts SET outcome_json=? WHERE attempt_id=?',
          JSON.stringify({
            ...facts,
            planUsageObservation: { ...usage, billing: 'chatgpt-plan', cost: null },
          }),
          attemptId,
        );
        return;
      }
      const mergedOutcomeJson = mergeAttemptOutcomeJson(
        existing?.outcome_json ?? null,
        { usage },
        this.options.now?.() ?? Date.now(),
      );
      tx.runSync(
        'UPDATE closure_pi_attempts SET usage_json = COALESCE(?, usage_json), outcome_json = COALESCE(?, outcome_json) WHERE attempt_id = ?',
        JSON.stringify(usage),
        mergedOutcomeJson ?? null,
        attemptId,
      );
    });
  }

  /** Observations are facts, not final settlement: never mutate the original hold/outcome. */
  observeModelAttemptUsageQueued(
    attemptId: string,
    carrier: PiInvocationCarrier,
    usage: Partial<AttemptUsage>,
  ): Promise<void> {
    const fields = Object.entries(usage);
    if (fields.length === 0) return Promise.resolve();
    const allowed = new Set([
      'input',
      'output',
      'cacheRead',
      'cacheWrite',
      'reasoning',
      'totalTokens',
    ]);
    if (
      fields.some(
        ([key, value]) =>
          !allowed.has(key) || !Number.isSafeInteger(value) || (value as number) < 0,
      )
    ) {
      return Promise.reject(new ModelAdmissionDeniedError('model-usage-observation-invalid'));
    }
    const observed = { ...usage };
    return this.adapter.transactionSyncQueued((tx) => {
      const row = tx.getSync<{
        conversation_id: string;
        task_id: string;
        phase: string;
        carrier_attempt: number | null;
        model_provider: string;
        model_id: string;
        actor: string;
        status: string;
        usage_json: string | null;
      }>(
        'SELECT conversation_id,task_id,phase,carrier_attempt,model_provider,model_id,actor,status,usage_json FROM closure_pi_attempts WHERE attempt_id=?',
        attemptId,
      );
      if (
        !row ||
        row.conversation_id !== carrier.conversationId ||
        row.task_id !== carrier.task ||
        row.phase !== carrier.phase ||
        row.carrier_attempt !== (carrier.attempt ?? null) ||
        row.model_provider !== carrier.model.provider ||
        row.model_id !== carrier.model.modelId ||
        row.actor !== this.currentActor()
      )
        throw new ModelAdmissionDeniedError('model-usage-observation-attempt-mismatch');
      // A final trusted result wins over any delayed partial callback. Unknown/aborted observations stay factual and held.
      if (row.status === 'settled') return;
      if (!['dispatching', 'unknown', 'aborted'].includes(row.status))
        throw new ModelAdmissionDeniedError('model-usage-observation-state-unavailable');
      const prior: unknown = row.usage_json === null ? {} : JSON.parse(row.usage_json);
      if (!isPlainObject(prior))
        throw new ModelAdmissionDeniedError('model-usage-observation-original-corrupt');
      tx.runSync(
        'UPDATE closure_pi_attempts SET usage_json=? WHERE attempt_id=?',
        JSON.stringify({ ...prior, ...observed }),
        attemptId,
      );
    });
  }

  markExternalNativeCompletedQueued(attemptId: string): Promise<void> {
    return this.adapter.transactionSyncQueued((tx) => {
      const row = tx.getSync<{ conversation_id: string; outcome_json: string | null }>(
        'SELECT conversation_id, outcome_json FROM closure_pi_attempts WHERE attempt_id = ?',
        attemptId,
      );
      const outcome = row?.outcome_json ? JSON.parse(row.outcome_json) : undefined;
      const requestId = isPlainObject(outcome?.cliInvocation)
        ? outcome.cliInvocation.originalRequestId
        : undefined;
      const fact =
        row && typeof requestId === 'string'
          ? readExternalNativeCompletion(tx, {
              attemptId,
              conversationId: row.conversation_id,
              originalRequestId: requestId,
              outcome,
            })
          : undefined;
      if (!fact) throw new ModelAdmissionDeniedError('external-native-completion-unqualified');
      tx.runSync(
        'UPDATE closure_pi_attempts SET outcome_json = ? WHERE attempt_id = ?',
        JSON.stringify({ ...outcome, cliNativeCompletion: fact }),
        attemptId,
      );
    });
  }

  async assertNativeSourceCurrent(carrier: PiInvocationCarrier): Promise<void> {
    if (['generation', 'generation-poll', 'compaction-summary'].includes(carrier.phase)) {
      await this.preparationSourceValidator?.(carrier.conversationId);
    }
  }
  // Existing compaction callers retain the same port; all native model phases share the real source check.
  async assertCompactionSourceCurrent(carrier: PiInvocationCarrier): Promise<void> {
    await this.assertNativeSourceCurrent(carrier);
  }
  /** Capture only an actual dispatched summary's current native source; this creates no authority or hold. */
  async prepareCompactionSummary(
    carrier: PiInvocationCarrier,
    attemptId: string,
    readStaging: () => PiCompactionStaging | undefined,
    rollingChunk?: { readonly index: number; readonly total: number },
  ): Promise<() => Promise<void>> {
    let sourceHash: string | undefined;
    const assertCurrent = async (): Promise<void> => {
      const refuse = (reason: string): never => {
        throw new ModelAdmissionDeniedError(`native-compaction-preparation-${reason}`);
      };
      if (
        carrier.phase !== 'compaction-summary' ||
        !Number.isSafeInteger(carrier.attempt) ||
        carrier.attempt! < 1 ||
        !this.preparationSourceValidator ||
        !this.currentProjectPath()
      )
        refuse('source-unavailable');
      if (
        [carrier.conversationId, carrier.task, carrier.firstKept].some((id) => {
          const n = parseVendorNumericId(id);
          return n === undefined || String(n) !== id;
        })
      )
        refuse('identity-invalid');
      await this.assertCompactionSourceCurrent(carrier);
      await this.adapter.transactionSyncQueued((tx) => {
        if (this.isLatched()) refuse('latched');
        const guard = this.options.modelAdmissionGuard?.(carrier, admissionReader(tx));
        if (guard && !guard.ok) refuse(guard.reason);
        const ownerScope = this.currentOwnerScope();
        const verdict = this.authority.adjudicateInTx(
          tx,
          'conversation',
          carrier.conversationId,
          this.authority.checkForModelAttempt({
            actor: this.currentActor(),
            expectedProjectPath: this.currentProjectPath(),
            ...(ownerScope !== undefined ? { expectedOwnerScope: ownerScope } : {}),
            phase: carrier.phase,
            expectedModel: carrier.model,
          }),
        );
        if (!verdict.ok) return refuse(`authority-${verdict.code}`);
        const staging = readStaging();
        if (
          !staging ||
          staging.conversationId !== carrier.conversationId ||
          staging.taskId !== carrier.task ||
          staging.firstKept !== carrier.firstKept ||
          staging.attemptId !== attemptId ||
          !staging.sourceEntryIds.length ||
          staging.sourceTail !== staging.sourceEntryIds.at(-1) ||
          !staging.qualification
        )
          return refuse('staging-unavailable');
        const q = staging.qualification;
        const b = verdict.binding;
        if (
          q.actor !== this.currentActor() ||
          q.projectPath !== this.currentProjectPath() ||
          q.inputRevision !== b.inputRevision ||
          q.cancelGeneration !== b.cancelGeneration ||
          q.basisEpoch !== b.basisEpoch
        )
          refuse('source-drift');
        const row = tx.getSync<Record<string, unknown>>(
          'SELECT * FROM closure_pi_attempts WHERE attempt_id=?',
          attemptId,
        );
        if (
          !row ||
          row.conversation_id !== carrier.conversationId ||
          row.task_id !== carrier.task ||
          row.phase !== carrier.phase ||
          row.carrier_attempt !== carrier.attempt ||
          row.status !== 'dispatching' ||
          row.actor !== this.currentActor() ||
          row.model_provider !== carrier.model.provider ||
          row.model_id !== carrier.model.modelId ||
          row.first_kept !== carrier.firstKept
        )
          return refuse('attempt-mismatch');
        const taskRecord = tx.getSync<{ record: string }>(
          'SELECT record FROM tasks WHERE id=?',
          Number(carrier.task),
        );
        const task: unknown = JSON.parse(taskRecord?.record ?? 'null');
        const checkpoint =
          isPlainObject(task) && isPlainObject(task.state) ? task.state.checkpoint : undefined;
        if (
          !isPlainObject(task) ||
          task.kind !== 'pi.compaction' ||
          task.id !== Number(carrier.task) ||
          task.conversationId !== Number(carrier.conversationId) ||
          task.abortRequested !== false ||
          !isPlainObject(task.state) ||
          task.state.status !== 'running' ||
          !isPlainObject(checkpoint) ||
          checkpoint.phase !== 'summarize' ||
          checkpoint.attempt !== carrier.attempt ||
          !isPlainObject(checkpoint.model) ||
          checkpoint.model.provider !== carrier.model.provider ||
          checkpoint.model.modelId !== carrier.model.modelId ||
          String(checkpoint.firstKept) !== carrier.firstKept ||
          typeof checkpoint.tail !== 'number' ||
          !Number.isSafeInteger(checkpoint.tail) ||
          checkpoint.tail < Number(carrier.firstKept) ||
          !isRollingChunkCheckpointValid(checkpoint, rollingChunk)
        )
          return refuse('task-mismatch');
        const facts: unknown = JSON.parse(
          typeof row.outcome_json === 'string' ? row.outcome_json : 'null',
        );
        const controls = JSON.parse(verdict.binding.revisions['closure.turn-controls'] ?? 'null');
        const invocation =
          isPlainObject(facts) && isPlainObject(facts.cliInvocation)
            ? facts.cliInvocation
            : undefined;
        const target = externalTargetMatchesSelection(invocation?.target, controls)
          ? (invocation!.target as ExternalInvocationTarget)
          : undefined;
        if (
          carrier.cliBudget !== undefined &&
          (!isPlainObject(controls) ||
            !isPlainObject(invocation) ||
            invocation.version !== 1 ||
            invocation.taskId !== carrier.task ||
            invocation.originalRequestId !== controls.originRequestId ||
            !target ||
            !isCliProtocol(target.protocol))
        )
          return refuse('invocation-mismatch');
        if (target && target.fallbackIndex > 0) {
          const previous = tx.getSync<{
            conversation_id: string;
            task_id: string;
            status: string;
            outcome_json: string | null;
          }>(
            'SELECT conversation_id,task_id,status,outcome_json FROM closure_pi_attempts WHERE attempt_id=?',
            target.previousAttemptId!,
          );
          const retired = previous?.outcome_json ? JSON.parse(previous.outcome_json) : undefined;
          if (
            !previous ||
            previous.conversation_id !== carrier.conversationId ||
            previous.task_id !== carrier.task ||
            !['unknown', 'settled'].includes(previous.status) ||
            !isRetiredExternalInvocation(retired, controls.originRequestId, controls) ||
            retired.cliInvocation.target.fallbackIndex >= target.fallbackIndex
          )
            return refuse('fallback-origin-mismatch');
        }
        const entries = staging.sourceEntryIds.map((id) => {
          const entry = tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE conversation_id=? AND id=?',
            Number(carrier.conversationId),
            Number(id),
          );
          if (!entry) return refuse('entry-unavailable');
          return { id, record: entry.record };
        });
        const anchor = tx.getSync<{ record: string }>(
          'SELECT record FROM entries WHERE conversation_id=? AND id=?',
          Number(carrier.conversationId),
          Number(carrier.firstKept),
        );
        const tail = tx.getSync<{ record: string }>(
          'SELECT record FROM entries WHERE conversation_id=? AND id=?',
          Number(carrier.conversationId),
          checkpoint.tail,
        );
        if (!anchor || !tail) return refuse('anchor-unavailable');
        const observedHash = canonicalJsonHash({
          binding: verdict.binding,
          checkpoint,
          entries,
          firstKept: staging.firstKept,
          sourceTail: staging.sourceTail,
          anchor: anchor.record,
          tail: tail.record,
          ...(carrier.cliBudget === undefined
            ? {}
            : { cliInvocation: invocation, cliBound: carrier.cliBudget }),
        } as unknown as Json);
        if (sourceHash !== undefined && sourceHash !== observedHash) refuse('source-drift');
        sourceHash = observedHash;
      });
    };
    await assertCurrent();
    return assertCurrent;
  }
  recordExternalSummaryQueued(
    attemptId: string,
    carrier: PiInvocationCarrier,
    summaryTextSha256: string,
  ): Promise<void> {
    return this.adapter.transactionSyncQueued((tx) => {
      const row = tx.getSync<{ task_id: string; conversation_id: string; phase: string }>(
        'SELECT task_id, conversation_id, phase FROM closure_pi_attempts WHERE attempt_id = ?',
        attemptId,
      );
      if (
        !row ||
        row.phase !== 'compaction-summary' ||
        String(row.task_id) !== carrier.task ||
        String(row.conversation_id) !== carrier.conversationId ||
        !/^[0-9a-f]{64}$/.test(summaryTextSha256)
      )
        throw new ModelAdmissionDeniedError('external-summary-attempt-mismatch');
      tx.runSync(
        'UPDATE closure_pi_attempts SET summary_text_sha256 = ? WHERE attempt_id = ?',
        summaryTextSha256,
        attemptId,
      );
    });
  }
  updateExternalModelIdentityQueued(
    attemptId: string,
    identity: { requestedModelId: string; reportedModelIds: readonly string[] },
  ): Promise<void> {
    return this.adapter.transactionSyncQueued((tx) => {
      const row = tx.getSync<{ outcome_json: string | null }>(
        'SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id = ?',
        attemptId,
      );
      let outcome: unknown;
      try {
        outcome = JSON.parse(row?.outcome_json ?? 'null');
      } catch {
        throw new ModelAdmissionDeniedError('external-model-identity-original-attempt-corrupt');
      }
      if (
        !isPlainObject(outcome) ||
        !isPlainObject(outcome.cliInvocation) ||
        outcome.cliInvocation.version !== 1
      )
        throw new ModelAdmissionDeniedError('external-model-identity-original-attempt-unavailable');
      tx.runSync(
        'UPDATE closure_pi_attempts SET outcome_json = ? WHERE attempt_id = ?',
        JSON.stringify({ ...outcome, cliModelIdentity: { version: 1, ...identity } }),
        attemptId,
      );
    });
  }

  /** Actual cumulative CLI observations, serialized on the original invocation row. */
  updateExternalUsageQueued(attemptId: string, usage: AttemptUsage, final = false): Promise<void> {
    return this.adapter.transactionSyncQueued((tx) => {
      const row = tx.getSync<{ outcome_json: string | null }>(
        'SELECT outcome_json FROM closure_pi_attempts WHERE attempt_id = ?',
        attemptId,
      );
      if (!row) throw new ModelAdmissionDeniedError('external-usage-original-attempt-unavailable');
      const merged = mergeAttemptOutcomeJson(
        row.outcome_json,
        { usage, cliUsageFinal: final },
        this.options.now?.() ?? Date.now(),
      );
      tx.runSync(
        'UPDATE closure_pi_attempts SET usage_json = ?, outcome_json = COALESCE(?, outcome_json) WHERE attempt_id = ?',
        JSON.stringify(usage),
        merged ?? null,
        attemptId,
      );
    });
  }

  readAttempt(
    attemptId: string,
  ): (AttemptRow & { usage_json: string | null; outcome_json: string | null }) | undefined {
    return this.adapter.transactionSync((tx) =>
      tx.getSync<AttemptRow & { usage_json: string | null; outcome_json: string | null }>(
        'SELECT attempt_id, status, usage_json, outcome_json FROM closure_pi_attempts WHERE attempt_id = ?',
        attemptId,
      ),
    );
  }

  // ── A-01/A-02：gateway leaf occurrence ──

  /**
   * 首铸/复用/冲突（E-D05..E-D08 + G1-I01）：**先完整资格裁决**（同事务 DB 行：
   * actor/cancel/input/权限/tool manifest/required decision），后去重——重复同
   * payload 也重验完整资格，资格失效即拒绝复用。同 occurrence 已 confirmed 且参数/
   * manifest 一致 → reused（零新 I/O）；dispatching/unknown → in-flight 拒绝；参数
   * 漂移 → typed conflict。资格拒绝：boundary hold 行随事务落盘（审计出处），
   * 事务外抛 `LeafAuthorityRefusedError`（effects 0——occurrence 不落盘）。
   */
  beginLeafOccurrence(
    input: BeginLeafOccurrenceInput,
    transaction?: BetterSqliteTransactionContext,
  ): LeafOccurrenceBeginResult {
    const paramsHash = canonicalJsonHash(input.params);
    const nowMs = this.options.now?.() ?? Date.now();
    const apply = (tx: BetterSqliteTransactionContext) => {
      if (this.isLatched()) {
        return { kind: 'latch-refused' as const };
      }
      const adjudication = this.authority.adjudicateInTx(
        tx,
        'session',
        input.sessionId,
        this.authority.checkForLeaf({
          actor: this.currentActor(),
          ...(this.currentProjectPath() !== undefined
            ? { expectedProjectPath: this.currentProjectPath() }
            : {}),
          ...(this.currentOwnerScope() === undefined
            ? {}
            : { expectedOwnerScope: this.currentOwnerScope() }),
          toolId: input.toolId,
          manifestRevision: input.manifestRevision,
          payloadHash: paramsHash,
        }),
      );
      if (!adjudication.ok) {
        const reason = `authority-${adjudication.code}${adjudication.detail ? `: ${adjudication.detail}` : ''}`;
        tx.runSync(
          `INSERT INTO closure_pi_boundary (conversation_id, kind, action, reason, detail_json, decided_at_ms)
           VALUES (?, 'leaf-authority', 'hold', ?, ?, ?)`,
          input.sessionId,
          reason,
          JSON.stringify({
            occurrenceKey: input.occurrenceKey,
            toolId: input.toolId,
            origin: input.origin,
          }),
          nowMs,
        );
        return {
          kind: 'authority-refused' as const,
          code: adjudication.code,
          detail: adjudication.detail ?? '',
        };
      }
      let workbenchTargets: readonly WorkbenchTarget[] | undefined;
      try {
        workbenchTargets = this.qualifyWorkbenchLeaf(tx, input);
      } catch (error) {
        return this.workbenchLeafRefusal(tx, input, error, 'begin', nowMs);
      }
      const authorityJson = JSON.stringify({
        ...(workbenchTargets ? { workbenchTargets } : {}),
        actor: adjudication.binding.actor,
        projectPath: adjudication.binding.projectPath,
        inputRevision: adjudication.binding.inputRevision,
        cancelGeneration: adjudication.binding.cancelGeneration,
        basisEpoch: adjudication.binding.basisEpoch,
        permissions: adjudication.binding.permissions,
        ...(adjudication.binding.policyCeiling !== undefined
          ? { policyCeiling: adjudication.binding.policyCeiling }
          : {}),
        ...(adjudication.binding.role !== undefined ? { role: adjudication.binding.role } : {}),
        ...(adjudication.binding.model !== undefined ? { model: adjudication.binding.model } : {}),
        ...(adjudication.binding.media !== undefined ? { media: adjudication.binding.media } : {}),
        revisions: adjudication.binding.revisions,
      });
      const existing = tx.getSync<OccurrenceRow & { authority_json: string }>(
        'SELECT occurrence_key, status, params_hash, manifest_revision, result_json, authority_json FROM closure_pi_occurrences WHERE occurrence_key = ?',
        input.occurrenceKey,
      );
      if (existing !== undefined) {
        if (
          canonicalJsonHash(
            JSON.parse(existing.authority_json ?? 'null')?.workbenchTargets ?? null,
          ) !== canonicalJsonHash((workbenchTargets ?? null) as Json)
        )
          return this.workbenchLeafRefusal(
            tx,
            input,
            new Error('workbench-local-target-mapping-changed'),
            'begin',
            nowMs,
          );
        if (existing.params_hash !== paramsHash) {
          throw new LeafOccurrenceConflictError(
            'args-mismatch',
            `${input.occurrenceKey}: effective args changed`,
          );
        }
        if (existing.manifest_revision !== input.manifestRevision) {
          throw new LeafOccurrenceConflictError(
            'manifest-revision-mismatch',
            `${input.occurrenceKey}: ${existing.manifest_revision} → ${input.manifestRevision}`,
          );
        }
        if (existing.status === 'confirmed' || existing.status === 'failed-no-effect') {
          return {
            kind: 'reused' as const,
            result:
              existing.result_json === null
                ? undefined
                : (JSON.parse(existing.result_json) as unknown),
          };
        }
        throw new LeafOccurrenceConflictError(
          'in-flight',
          `${input.occurrenceKey}: ${existing.status}`,
        );
      }
      tx.runSync(
        `INSERT INTO closure_pi_occurrences
         (occurrence_key, tool_id, origin, session_id, params_hash, manifest_revision, status, prepared_at_ms, authority_json)
         VALUES (?, ?, ?, ?, ?, ?, 'prepared', ?, ?)`,
        input.occurrenceKey,
        input.toolId,
        input.origin,
        input.sessionId,
        paramsHash,
        input.manifestRevision,
        nowMs,
        authorityJson,
      );
      return { kind: 'started' as const };
    };
    const outcome =
      transaction === undefined ? this.adapter.transactionSync(apply) : apply(transaction);
    if (outcome.kind === 'latch-refused') {
      throw new ModelAdmissionDeniedError(
        `admission-latch: ${this.latchMirror.reason ?? 'critical save failure'}`,
      );
    }
    if (outcome.kind === 'authority-refused') {
      throw new LeafAuthorityRefusedError(outcome.code, outcome.detail);
    }
    if (outcome.kind === 'reused') {
      return {
        status: 'reused',
        ...(outcome.result !== undefined ? { result: outcome.result } : {}),
      };
    }
    return { status: 'started' };
  }

  /**
   * 派发前标记（intent 链 prepared→dispatching）。G1-I01：派发前在同事务内**重验**
   * 当前资格——begin 与 dispatch 之间的 authority 变更（取消/决定撤销/manifest 换版）
   → `LeafDispatchRefusedError`（boundary hold 行随事务落盘），不派发外部 I/O。
   */
  markLeafDispatching(
    input: BeginLeafOccurrenceInput,
    transaction?: BetterSqliteTransactionContext,
  ): void {
    const nowMs = this.options.now?.() ?? Date.now();
    const apply = (tx: BetterSqliteTransactionContext) => {
      if (this.isLatched()) {
        return { kind: 'latch-refused' as const };
      }
      const adjudication = this.authority.adjudicateInTx(
        tx,
        'session',
        input.sessionId,
        this.authority.checkForLeaf({
          actor: this.currentActor(),
          ...(this.currentProjectPath() !== undefined
            ? { expectedProjectPath: this.currentProjectPath() }
            : {}),
          ...(this.currentOwnerScope() === undefined
            ? {}
            : { expectedOwnerScope: this.currentOwnerScope() }),
          toolId: input.toolId,
          manifestRevision: input.manifestRevision,
          payloadHash: canonicalJsonHash(input.params),
        }),
      );
      if (!adjudication.ok) {
        const reason = `authority-${adjudication.code}${adjudication.detail ? `: ${adjudication.detail}` : ''}`;
        tx.runSync(
          `INSERT INTO closure_pi_boundary (conversation_id, kind, action, reason, detail_json, decided_at_ms)
           VALUES (?, 'leaf-authority', 'hold', ?, ?, ?)`,
          input.sessionId,
          reason,
          JSON.stringify({
            occurrenceKey: input.occurrenceKey,
            toolId: input.toolId,
            origin: input.origin,
            phase: 'dispatch',
          }),
          nowMs,
        );
        return {
          kind: 'authority-refused' as const,
          code: adjudication.code,
          detail: adjudication.detail ?? '',
        };
      }
      try {
        const targets = this.qualifyWorkbenchLeaf(tx, input);
        const original = tx.getSync<{ authority_json: string }>(
          'SELECT authority_json FROM closure_pi_occurrences WHERE occurrence_key=?',
          input.occurrenceKey,
        );
        if (
          (targets !== undefined || original?.authority_json) &&
          canonicalJsonHash(
            original
              ? (JSON.parse(original.authority_json ?? 'null')?.workbenchTargets ?? null)
              : null,
          ) !== canonicalJsonHash((targets ?? null) as Json)
        )
          throw new Error('workbench-local-target-mapping-changed');
      } catch (error) {
        return this.workbenchLeafRefusal(tx, input, error, 'dispatch', nowMs);
      }
      tx.runSync(
        `UPDATE closure_pi_occurrences SET status = 'dispatching'
         WHERE occurrence_key = ? AND status = 'prepared'`,
        input.occurrenceKey,
      );
      return { kind: 'ok' as const };
    };
    const outcome =
      transaction === undefined ? this.adapter.transactionSync(apply) : apply(transaction);
    if (outcome.kind === 'latch-refused') {
      throw new ModelAdmissionDeniedError(
        `admission-latch: ${this.latchMirror.reason ?? 'critical save failure'}`,
      );
    }
    if (outcome.kind === 'authority-refused') {
      throw new LeafDispatchRefusedError(outcome.code, outcome.detail);
    }
  }

  /**
   * 结算（E-D08）：`confirmed` 要求可信 application evidence——非空对象且带 `kind`
   * 标记（宿主登记的 adapter 证据合同）；schema-valid `{ok:false}`、provider 元数据或
   * 缺席证据一律拒绝确认（保持原状态，由调用方转 unknown）。
   */
  settleLeafOccurrence(
    occurrenceKey: string,
    settlement: SettleLeafInput,
    transaction?: BetterSqliteTransactionContext,
  ): void {
    if (settlement.status === 'confirmed') {
      const evidence = settlement.evidence;
      if (
        evidence === undefined ||
        evidence === null ||
        typeof evidence !== 'object' ||
        Array.isArray(evidence) ||
        typeof (evidence as { kind?: unknown }).kind !== 'string' ||
        (evidence as { kind?: unknown }).kind === ''
      ) {
        throw new EvidenceRejectedError(
          `${occurrenceKey}: confirmed requires trusted application evidence`,
        );
      }
    }
    const apply = (tx: BetterSqliteTransactionContext) => {
      tx.runSync(
        `UPDATE closure_pi_occurrences
         SET status = ?, settled_at_ms = ?, evidence_json = ?, claim_json = ?, result_json = ?
         WHERE occurrence_key = ?`,
        settlement.status,
        this.options.now?.() ?? Date.now(),
        settlement.evidence === undefined ? null : JSON.stringify(settlement.evidence),
        settlement.claim === undefined ? null : JSON.stringify(settlement.claim),
        settlement.result === undefined ? null : JSON.stringify(settlement.result),
        occurrenceKey,
      );
    };
    if (transaction === undefined) this.adapter.transactionSync(apply);
    else apply(transaction);
  }

  beginLeafOccurrenceQueued(
    input: BeginLeafOccurrenceInput,
    qualify: (tx: BetterSqliteTransactionContext) => void,
  ): Promise<LeafOccurrenceBeginResult> {
    return this.adapter
      .transactionSyncQueued((tx) => {
        qualify(tx);
        try {
          return { result: this.beginLeafOccurrence(input, tx) };
        } catch (error) {
          if (error instanceof LeafAuthorityRefusedError) return { error };
          throw error;
        }
      })
      .then((outcome) => {
        if (outcome.error !== undefined) throw outcome.error;
        return outcome.result!;
      });
  }
  markLeafDispatchingQueued(
    input: BeginLeafOccurrenceInput,
    qualify: (tx: BetterSqliteTransactionContext) => void,
  ): Promise<void> {
    return this.adapter
      .transactionSyncQueued((tx) => {
        qualify(tx);
        try {
          this.markLeafDispatching(input, tx);
        } catch (error) {
          if (error instanceof LeafDispatchRefusedError) return { error };
          throw error;
        }
        return { error: undefined };
      })
      .then((outcome) => {
        if (outcome.error !== undefined) throw outcome.error;
      });
  }
  settleLeafOccurrenceQueued(occurrenceKey: string, settlement: SettleLeafInput): Promise<void> {
    return this.adapter.transactionSyncQueued((tx) =>
      this.settleLeafOccurrence(occurrenceKey, settlement, tx),
    );
  }
  recordLeafProgressQueued(input: {
    occurrenceKey: string;
    paramsHash: string;
    manifestRevision: string;
    evidence: Json;
    result: Json;
  }): Promise<void> {
    return this.adapter.transactionSyncQueued((tx) => {
      const row = tx.getSync<{ status: string; params_hash: string; manifest_revision: string }>(
        'SELECT status,params_hash,manifest_revision FROM closure_pi_occurrences WHERE occurrence_key=?',
        input.occurrenceKey,
      );
      if (
        row?.status !== 'dispatching' ||
        row.params_hash !== input.paramsHash ||
        row.manifest_revision !== input.manifestRevision
      )
        throw new Error('native-operation-tool-progress-original-unavailable');
      tx.runSync(
        'UPDATE closure_pi_occurrences SET evidence_json=?,result_json=? WHERE occurrence_key=? AND status=?',
        JSON.stringify(input.evidence),
        JSON.stringify(input.result),
        input.occurrenceKey,
        'dispatching',
      );
    });
  }

  readOccurrence(occurrenceKey: string): OccurrenceRow | undefined {
    return this.adapter.transactionSync((tx) =>
      tx.getSync<OccurrenceRow>(
        'SELECT occurrence_key, status, params_hash, manifest_revision, result_json FROM closure_pi_occurrences WHERE occurrence_key = ?',
        occurrenceKey,
      ),
    );
  }

  // ── E-D09：fail-closed admission latch ──

  isLatched(): boolean {
    return this.latchMirror.latched;
  }
  latchReason(): string | undefined {
    return this.latchMirror.reason;
  }
  latchAdmission(reason: string, tx?: BetterSqliteTransactionContext): void {
    this.latchMirror.latched = true;
    this.latchMirror.reason = reason;
    const write = (handle: BetterSqliteTransactionContext): void => {
      handle.runSync(
        'UPDATE closure_pi_admission_latch SET latched = 1, reason = ?, latched_at_ms = ? WHERE singleton = 1',
        reason,
        this.options.now?.() ?? Date.now(),
      );
    };
    if (tx !== undefined) write(tx);
    else this.adapter.transactionSync(write);
  }
  unlatchAdmission(): void {
    this.adapter.transactionSync((tx) => {
      tx.runSync(
        'UPDATE closure_pi_admission_latch SET latched = 0, reason = NULL, latched_at_ms = NULL WHERE singleton = 1',
      );
    });
    this.latchMirror.latched = false;
    this.latchMirror.reason = undefined;
  }
  markAuthorWaiting(conversationId: string, reason: string): void {
    this.authorWaiting.set(conversationId, reason);
  }
  clearAuthorWaiting(conversationId: string): void {
    this.authorWaiting.delete(conversationId);
  }
  isAuthorWaiting(conversationId: string): string | undefined {
    return this.authorWaiting.get(conversationId);
  }
  markUnknownPresent(conversationId: string): void {
    this.unknownPresent.add(conversationId);
  }
  clearUnknownPresent(conversationId: string, preserveRollingTaskId?: string): void {
    this.unknownPresent.delete(conversationId);
    const prefix = `rolling-task:${conversationId}:`;
    const keep = preserveRollingTaskId ? `${prefix}${preserveRollingTaskId}` : undefined;
    for (const [id, o] of this.retiredExternalPassports)
      if (o === conversationId || (o.startsWith(prefix) && o !== keep))
        this.retiredExternalPassports.delete(id);
  }
  setRollingSummaryChunkPassport(attemptId: string | null, convId: string, taskId?: string): void {
    const tag = taskId !== undefined ? `rolling-task:${convId}:${taskId}` : undefined;
    if (attemptId !== null && tag) this.retiredExternalPassports.set(attemptId, tag);
    else
      for (const [id, o] of this.retiredExternalPassports)
        if (tag ? o === tag : o.startsWith(`rolling-task:${convId}:`))
          this.retiredExternalPassports.delete(id);
  }
  isUnknownPresent(conversationId: string): boolean {
    return this.unknownPresent.has(conversationId);
  }
}

export function classifyNativeOperationProjectionAmbiguousInTx(
  tx: BetterSqliteTransactionContext,
  row: {
    attempt_id: string;
    conversation_id: string;
    task_id: string | null;
    status: string;
    denial_reason: string | null;
  },
  binding: PiRunBudgetBindingBlock,
  doneSubmissionsByConversation: Map<
    string,
    { requestId: unknown; answer: unknown }[] | 'saturated'
  >,
): string | undefined {
  // J1 denied：出生 denied 的行（insertDeniedAttempt 恒写 denial_reason、无
  // outcome 列）——积极证明的出生非 budgeted 拒绝记账，跳过。
  if (row.status === 'denied' && row.denial_reason !== null) return undefined;

  // J2 同 task 精确 holds：本 task 其余行的有效 hold 给出精确原域身份。
  if (row.task_id !== null) {
    const sameTaskRows = tx.allSync<{ outcome_json: string }>(
      `SELECT outcome_json FROM closure_pi_attempts
         WHERE task_id = ? AND attempt_id != ? AND outcome_json IS NOT NULL
         ORDER BY rowid DESC LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT + 1}`,
      row.task_id,
      row.attempt_id,
    );
    const sameTask = resolveSameTaskBudgetRef(
      sameTaskRows.map((candidate) => candidate.outcome_json),
      RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
    );
    if (sameTask.kind === 'exact') {
      return sameTask.budgetRef === binding.budgetRef
        ? `run-budget-accounting-indeterminable: attempt ${row.attempt_id} outcome_json lost its ORIGINAL runBudget hold; same-task holds prove domain ${sameTask.budgetRef} membership — original charge unrecoverable from qualified original facts (requested domain ${binding.budgetRef})`
        : undefined;
    }
    if (sameTask.kind === 'ambiguous') {
      return `run-budget-accounting-indeterminable: attempt ${row.attempt_id} outcome_json lost its ORIGINAL runBudget hold and same-task holds are ambiguous (${sameTask.distinctRefs} distinct domains)`;
    }
    if (sameTask.kind === 'corrupt') {
      return `run-budget-binding-corrupt: attempt ${row.attempt_id} same-task hold evidence corrupt; domain ${binding.budgetRef} membership indeterminable`;
    }
    if (sameTask.kind === 'exhausted') {
      return `run-budget-scan-exhausted: attempt ${row.attempt_id} same-task hold window saturated (limit ${sameTask.windowLimit}) while classifying lost outcome_json; domain ${binding.budgetRef} membership indeterminable`;
    }
  }

  // J3 会话 binding 史：无任何冻结域 → 会话从未 budgeted（该行出生即非
  // budgeted 的积极证明），跳过。
  const bindingRows = tx.allSync<{ binding_json: string | null }>(
    `SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ?
       ORDER BY rowid DESC LIMIT ${RUN_BUDGET_DOMAIN_SCAN_LIMIT + 1}`,
    row.conversation_id,
  );
  const domainScan = scanConversationRunBudgetDomains(
    bindingRows.map((candidate) => candidate.binding_json),
    RUN_BUDGET_DOMAIN_SCAN_LIMIT,
  );
  if (domainScan.kind === 'none') return undefined;
  if (domainScan.kind === 'corrupt') {
    return `run-budget-binding-corrupt: attempt ${row.attempt_id} conversation binding history corrupt; domain ${binding.budgetRef} membership indeterminable`;
  }
  if (domainScan.kind === 'exhausted') {
    return `run-budget-scan-exhausted: attempt ${row.attempt_id} conversation binding-history window saturated (limit ${domainScan.windowLimit}) while classifying lost outcome_json; domain ${binding.budgetRef} membership indeterminable`;
  }

  // J4 原生 request 见证：completed 终态 task 的 result.entryId ↔ 会话 done
  // submission 的 answer ↔ 其 record.requestId → 精确 binding 行。
  const unprovable = (detail: string): string =>
    `run-budget-identity-unprovable: attempt ${row.attempt_id} outcome_json lost its ORIGINAL runBudget hold and its original budget identity cannot be proven from existing facts (${detail}); zero-charge absence is not qualified for domain ${binding.budgetRef}`;
  const taskId = parseVendorNumericId(row.task_id);
  if (taskId === undefined) return unprovable('attempt task_id is not a numeric vendor task id');
  const taskRow = tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id = ?', taskId);
  if (taskRow === undefined) return unprovable(`no vendor task row for id ${taskId}`);
  let taskRecord: unknown;
  try {
    taskRecord = JSON.parse(taskRow.record);
  } catch {
    return unprovable(`vendor task ${taskId} record unparseable`);
  }
  const taskState =
    isPlainObject(taskRecord) && isPlainObject(taskRecord.state) ? taskRecord.state : undefined;
  const taskOutcome =
    taskState !== undefined && isPlainObject(taskState.outcome)
      ? (taskState.outcome as Record<string, unknown>)
      : undefined;
  if (
    taskState === undefined ||
    taskState.status !== 'terminal' ||
    taskOutcome === undefined ||
    taskOutcome.status !== 'completed'
  ) {
    return unprovable(
      `vendor task ${taskId} is not completed-terminal (${JSON.stringify(taskState?.status ?? null)}/${JSON.stringify(taskOutcome?.status ?? null)}; failed/unanswered/handover tasks keep no durable request witness — exact unsupported case)`,
    );
  }
  const taskResult = isPlainObject(taskOutcome.result) ? taskOutcome.result : undefined;
  const entryId = taskResult?.entryId;
  if (typeof entryId !== 'number' || !Number.isSafeInteger(entryId)) {
    return unprovable(`vendor task ${taskId} completed outcome lacks a finite result.entryId`);
  }
  const conversationIdNum = parseVendorNumericId(row.conversation_id);
  if (conversationIdNum === undefined)
    return unprovable('attempt conversation_id is not a numeric vendor conversation id');
  let doneSubmissions = doneSubmissionsByConversation.get(row.conversation_id);
  if (doneSubmissions === undefined) {
    const submissionRows = tx.allSync<{ record: string }>(
      `SELECT record FROM submissions WHERE conversation_id = ? AND status = 'done'
         LIMIT ${RUN_BUDGET_DOMAIN_SCAN_LIMIT + 1}`,
      conversationIdNum,
    );
    if (submissionRows.length > RUN_BUDGET_DOMAIN_SCAN_LIMIT) {
      doneSubmissions = 'saturated';
    } else {
      doneSubmissions = [];
      for (const submission of submissionRows) {
        let record: unknown;
        try {
          record = JSON.parse(submission.record);
        } catch {
          continue; // vendor DDL CHECK(json_valid) 下不可达；不合规行不充当见证。
        }
        if (!isPlainObject(record)) continue;
        doneSubmissions.push({ requestId: record.requestId, answer: record.answer });
      }
    }
    doneSubmissionsByConversation.set(row.conversation_id, doneSubmissions);
  }
  if (doneSubmissions === 'saturated') {
    return `run-budget-scan-exhausted: attempt ${row.attempt_id} conversation done-submission window saturated (limit ${RUN_BUDGET_DOMAIN_SCAN_LIMIT}) while resolving native request witness; domain ${binding.budgetRef} membership indeterminable`;
  }
  const matches = doneSubmissions.filter((submission) => submission.answer === entryId);
  if (matches.length === 0) {
    return unprovable(`no done submission answers completed task ${taskId} entry ${entryId}`);
  }
  if (matches.length > 1) {
    return unprovable(
      `multiple done submissions answer completed task ${taskId} entry ${entryId} — request identity ambiguous`,
    );
  }
  const requestId = matches[0]!.requestId;
  if (typeof requestId !== 'string' || requestId === '') {
    return unprovable(
      `done submission for task ${taskId} entry ${entryId} lacks a usable requestId`,
    );
  }
  const requestBindingRow = tx.getSync<{ binding_json: string | null }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
    row.conversation_id,
    requestId,
  );
  if (requestBindingRow === undefined) {
    return unprovable(
      `no closure_pi_bindings row for request ${requestId} (native request witness ends without frozen budget evidence)`,
    );
  }
  const requestBudgetRead = readRunBudgetFromBindingJson(requestBindingRow.binding_json);
  if (requestBudgetRead.kind === 'corrupt') {
    return `run-budget-binding-corrupt: attempt ${row.attempt_id} request ${requestId} binding_json corrupt; domain ${binding.budgetRef} membership indeterminable`;
  }
  if (requestBudgetRead.kind === 'absent') return undefined; // born-none：request 冻结时无预算块。
  return requestBudgetRead.block.budgetRef === binding.budgetRef
    ? `run-budget-accounting-indeterminable: attempt ${row.attempt_id} outcome_json lost its ORIGINAL runBudget hold; native request witness (task ${taskId} → entry ${entryId} → submission request ${requestId} → binding) proves domain ${requestBudgetRead.block.budgetRef} membership — original charge unrecoverable from qualified original facts (requested domain ${binding.budgetRef})`
    : undefined; // 可证非成员（异域）：跳过，不误拒不误记账。
}
