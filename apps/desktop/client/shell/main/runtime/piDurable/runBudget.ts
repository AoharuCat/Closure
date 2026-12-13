// ── D5：native originating-run token 预算/预留 —— typed 有界读取/计算助手 ──
//
// 消费点：boundary（暂存/reseed 比对/水合）、gatewayServices（域扫描/准入预留/
// merge-preserving 结算）、dialogueHost（恢复窗回读）与 D5 fixtures。全部
// unknown-in typed-out：损坏/越界输入返回区分结果（absent=合法缺席，corrupt=
// fail-closed 拒绝依据），不抛异常、不猜默认值、不做原始日志重建。

import type {
  PiAttemptRunBudgetHold,
  PiDynamicRequestLeasePolicy,
  PiInvocationCarrier,
  PiRunBudgetBindingBlock,
  PiBudgetUnits,
} from '@closure/shared-contracts';
import type { Usage } from '@earendil-works/pi-ai';
import { cliObservedBudgetSchema, isGoogleProtocol } from '@closure/shared-contracts';
import { validPlanBound } from './chatgptPlanNative';
import {
  parseMultiUnitBudget,
  parseMultiUnitHold,
  sameBudgetScope,
  settleMultiUnitHold,
} from './multiUnitBudget';

function isFinitePositiveInt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= Number.MAX_SAFE_INTEGER
  );
}

function isFiniteNonNegativeInt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER
  );
}

/** §5h.2/§5i 统一损坏判据的共享原子：JSON 值是否为可持有 runBudget 块的对象。 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 冻结绑定块的 typed 有界读取（binding_json.runBudget / 恢复窗回读共用）。 */
export function parseRunBudgetBindingBlock(value: unknown): PiRunBudgetBindingBlock | undefined {
  if (!isPlainObject(value)) return undefined;
  const multiUnit =
    value.multiUnit === undefined ? undefined : parseMultiUnitBudget(value.multiUnit);
  if (value.multiUnit !== undefined && multiUnit === undefined) return undefined;
  if (typeof value.budgetRef !== 'string' || value.budgetRef === '') return undefined;
  if (value.version !== 1) return undefined;
  if (value.unit !== 'total-tokens') return undefined;
  const isDynamicZeroCeiling =
    isPlainObject(value.boundPolicy) &&
    value.boundPolicy.source === 'dynamic-request-lease' &&
    value.ceilingTokens === 0;
  if (
    !isFinitePositiveInt(value.ceilingTokens) &&
    !isDynamicZeroCeiling &&
    !(multiUnit && value.ceilingTokens === 0)
  )
    return undefined;
  if (value.source !== 'research-maxTotalTokens' && value.source !== 'ordinary-run-plan')
    return undefined;
  if (typeof value.sourceRef !== 'string' || value.sourceRef === '') return undefined;
  // §5e.3：boundPolicy 双时代 readable——validated（新域唯一可铸形状）与首pass
  // 估计时代 'model-maxima'（readable；新 budget-required 派发由准入缝 typed
  // unsupported，不在此静默改写）。Stage 2 新增 'dynamic-request-lease'。
  if (!isPlainObject(value.boundPolicy)) return undefined;
  let boundPolicy: PiRunBudgetBindingBlock['boundPolicy'];
  if (value.boundPolicy.source === 'validated-hard-model-limits') {
    if (value.boundPolicy.version !== 1) return undefined;
    boundPolicy = { source: 'validated-hard-model-limits', version: 1 };
  } else if (value.boundPolicy.source === 'model-maxima') {
    boundPolicy = { source: 'model-maxima' };
  } else if (value.boundPolicy.source === 'dynamic-request-lease') {
    if (value.boundPolicy.version !== 1) return undefined;
    if (!isFiniteNonNegativeInt(value.boundPolicy.estimatedInputTokens)) return undefined;
    if (!isFinitePositiveInt(value.boundPolicy.requestedMaxOutputTokens)) return undefined;
    if (
      value.boundPolicy.thinkingAllowanceTokens !== undefined &&
      !isFiniteNonNegativeInt(value.boundPolicy.thinkingAllowanceTokens)
    ) {
      return undefined;
    }
    if (
      value.boundPolicy.unlimitedCeiling !== undefined &&
      typeof value.boundPolicy.unlimitedCeiling !== 'boolean'
    ) {
      return undefined;
    }
    boundPolicy = {
      source: 'dynamic-request-lease',
      version: 1,
      estimatedInputTokens: value.boundPolicy.estimatedInputTokens,
      requestedMaxOutputTokens: value.boundPolicy.requestedMaxOutputTokens,
      ...(value.boundPolicy.thinkingAllowanceTokens !== undefined
        ? { thinkingAllowanceTokens: value.boundPolicy.thinkingAllowanceTokens }
        : {}),
      ...(value.boundPolicy.unlimitedCeiling !== undefined
        ? { unlimitedCeiling: value.boundPolicy.unlimitedCeiling }
        : {}),
    };
  } else {
    return undefined;
  }
  if (value.outputCapTokens !== undefined && !isFinitePositiveInt(value.outputCapTokens))
    return undefined;
  if (value.frozenAuthority !== undefined) {
    const fa = value.frozenAuthority;
    if (
      !isPlainObject(fa) ||
      !isFiniteNonNegativeInt(fa.inputRevision) ||
      !isFiniteNonNegativeInt(fa.cancelGeneration)
    ) {
      return undefined;
    }
  }
  return {
    ...(multiUnit === undefined ? {} : { multiUnit }),
    budgetRef: value.budgetRef,
    version: 1,
    unit: 'total-tokens',
    ceilingTokens: value.ceilingTokens as number,
    source: value.source,
    sourceRef: value.sourceRef,
    boundPolicy,
    ...(value.outputCapTokens !== undefined ? { outputCapTokens: value.outputCapTokens } : {}),
    ...(value.frozenAuthority !== undefined
      ? {
          frozenAuthority: {
            inputRevision: (value.frozenAuthority as { inputRevision: number }).inputRevision,
            cancelGeneration: (value.frozenAuthority as { cancelGeneration: number })
              .cancelGeneration,
          },
        }
      : {}),
  };
}

/** attempt 持久 hold（outcome_json.runBudget）的 typed 有界读取。 */
export function parseAttemptRunBudgetHold(value: unknown): PiAttemptRunBudgetHold | undefined {
  if (!isPlainObject(value)) return undefined;
  const multiUnit = value.multiUnit === undefined ? undefined : parseMultiUnitHold(value.multiUnit);
  if (value.multiUnit !== undefined && multiUnit === undefined) return undefined;
  // hold DTO 与 binding 块共享 budgetRef/version/unit/ceilingTokens 四字段，但不含
  // source/sourceRef/boundPolicy——按 hold 自身形状校验（若先跑 binding 块校验会把
  // 合法写出的 hold 误判 corrupt；leaf D5-Budget-A 缺陷#3）。
  if (typeof value.budgetRef !== 'string' || value.budgetRef === '') return undefined;
  if (value.version !== 1) return undefined;
  if (value.unit !== 'total-tokens') return undefined;
  const isDynamicHoldZeroCeiling =
    isPlainObject(value.bound) &&
    value.bound.source === 'dynamic-request-lease' &&
    value.ceilingTokens === 0;
  if (
    !isFinitePositiveInt(value.ceilingTokens) &&
    !isDynamicHoldZeroCeiling &&
    !(multiUnit && value.ceilingTokens === 0)
  )
    return undefined;
  if (!isFinitePositiveInt(value.reservedTokens) && !(multiUnit && value.reservedTokens === 0))
    return undefined;
  if (!isPlainObject(value.bound)) return undefined;
  if (multiUnit !== undefined && value.bound.source !== 'declared-cost-envelope') return undefined;
  let bound: PiAttemptRunBudgetHold['bound'];
  if (value.bound.source === 'declared-cost-envelope') {
    // A qualified physical request bound is also an observational fact. It does
    // not opt the original operation into combined hard limits.
    if (
      typeof value.bound.provenance !== 'string' ||
      !value.bound.provenance ||
      value.bound.requestAmount !== value.reservedTokens ||
      (multiUnit &&
        (value.reservedTokens !== (multiUnit.envelope.upperBounds.tokens ?? 0) ||
          value.bound.provenance !== multiUnit.envelope.provenance))
    )
      return undefined;
    bound = {
      source: 'declared-cost-envelope',
      provenance: value.bound.provenance,
      requestAmount: value.reservedTokens as number,
    };
  } else if (value.bound.source === 'validated-hard-model-limits') {
    if (typeof value.bound.provenance !== 'string' || value.bound.provenance === '')
      return undefined;
    if (
      !isFinitePositiveInt(value.bound.contextWindow) ||
      !isFinitePositiveInt(value.bound.maxOutputTokens)
    ) {
      return undefined;
    }
    if (
      !isFiniteNonNegativeInt(value.bound.requestAmount) ||
      value.bound.requestAmount !== value.reservedTokens
    ) {
      return undefined;
    }
    bound = {
      source: 'validated-hard-model-limits',
      provenance: value.bound.provenance,
      contextWindow: value.bound.contextWindow,
      maxOutputTokens: value.bound.maxOutputTokens,
      requestAmount: value.bound.requestAmount,
      ...(value.bound.plan === undefined
        ? {}
        : {
            plan: value.bound.plan as NonNullable<PiInvocationCarrier['modelHardLimits']>['plan'],
          }),
    };
    if (value.bound.plan !== undefined && !validPlanBound({ ...bound, version: 1 }))
      return undefined;
  } else if (value.bound.source === 'validated-embedding-input-limits') {
    if (
      typeof value.bound.provenance !== 'string' ||
      !value.bound.provenance ||
      !isFinitePositiveInt(value.bound.maxInputTokens) ||
      !isFinitePositiveInt(value.bound.inputCount) ||
      !isFinitePositiveInt(value.bound.requestAmount) ||
      value.bound.requestAmount !== value.reservedTokens ||
      value.bound.requestAmount !== value.bound.maxInputTokens * value.bound.inputCount
    )
      return undefined;
    bound = {
      source: 'validated-embedding-input-limits',
      provenance: value.bound.provenance,
      maxInputTokens: value.bound.maxInputTokens,
      inputCount: value.bound.inputCount,
      requestAmount: value.bound.requestAmount,
    };
  } else if (value.bound.source === 'cli-observed') {
    const policy = cliObservedBudgetSchema.safeParse(value.bound);
    if (!policy.success || policy.data.reservationTokens !== value.reservedTokens) return undefined;
    bound = { source: 'cli-observed', ...policy.data };
  } else if (value.bound.source === 'model-maxima') {
    if (
      !isFinitePositiveInt(value.bound.contextWindow) ||
      !isFinitePositiveInt(value.bound.maxTokens)
    )
      return undefined;
    if (
      !isFiniteNonNegativeInt(value.bound.requestAmount) ||
      value.bound.requestAmount !== value.reservedTokens
    ) {
      return undefined;
    }
    bound = {
      source: 'model-maxima',
      contextWindow: value.bound.contextWindow,
      maxTokens: value.bound.maxTokens,
      requestAmount: value.bound.requestAmount,
    };
  } else if (value.bound.source === 'dynamic-request-lease') {
    if (value.bound.version !== 1) return undefined;
    if (
      !isFiniteNonNegativeInt(value.bound.estimatedInputTokens) ||
      !isFinitePositiveInt(value.bound.requestedMaxOutputTokens)
    ) {
      return undefined;
    }
    if (
      value.bound.thinkingAllowanceTokens !== undefined &&
      !isFiniteNonNegativeInt(value.bound.thinkingAllowanceTokens)
    ) {
      return undefined;
    }
    if (
      value.bound.unlimitedCeiling !== undefined &&
      typeof value.bound.unlimitedCeiling !== 'boolean'
    ) {
      return undefined;
    }
    if (
      value.bound.requestAmount !== undefined &&
      (!isFinitePositiveInt(value.bound.requestAmount) ||
        value.bound.requestAmount !== value.reservedTokens)
    ) {
      return undefined;
    }
    bound = {
      source: 'dynamic-request-lease',
      version: 1,
      estimatedInputTokens: value.bound.estimatedInputTokens,
      requestedMaxOutputTokens: value.bound.requestedMaxOutputTokens,
      ...(value.bound.thinkingAllowanceTokens !== undefined
        ? { thinkingAllowanceTokens: value.bound.thinkingAllowanceTokens }
        : {}),
      ...(value.bound.unlimitedCeiling !== undefined
        ? { unlimitedCeiling: value.bound.unlimitedCeiling }
        : {}),
      ...(value.bound.requestAmount !== undefined
        ? { requestAmount: value.bound.requestAmount }
        : {}),
    };
  } else {
    return undefined;
  }
  if (value.settledTokens !== undefined && !isFiniteNonNegativeInt(value.settledTokens))
    return undefined;
  if (multiUnit !== undefined && value.settledTokens !== multiUnit.actual?.tokens) return undefined;
  if (value.observedTokens !== undefined && !isFiniteNonNegativeInt(value.observedTokens))
    return undefined;
  if (value.violation !== undefined) {
    const v = value.violation;
    if (
      !isPlainObject(v) ||
      !isFiniteNonNegativeInt(v.actualTokens) ||
      !isFinitePositiveInt(v.reservedTokens) ||
      !isFiniteNonNegativeInt(v.atMs)
    ) {
      return undefined;
    }
  }
  return {
    ...(multiUnit === undefined ? {} : { multiUnit }),
    budgetRef: value.budgetRef,
    version: 1,
    unit: 'total-tokens',
    ceilingTokens: value.ceilingTokens as number,
    reservedTokens: value.reservedTokens,
    bound,
    ...(value.settledTokens !== undefined ? { settledTokens: value.settledTokens } : {}),
    ...(value.observedTokens !== undefined ? { observedTokens: value.observedTokens } : {}),
    ...(value.softLimitExceeded !== undefined &&
    isPlainObject(value.softLimitExceeded) &&
    isFiniteNonNegativeInt(value.softLimitExceeded.actualTokens) &&
    isFinitePositiveInt(value.softLimitExceeded.limitTokens) &&
    isFiniteNonNegativeInt(value.softLimitExceeded.atMs)
      ? {
          softLimitExceeded: value.softLimitExceeded as unknown as NonNullable<
            PiAttemptRunBudgetHold['softLimitExceeded']
          >,
        }
      : {}),
    ...(value.violation !== undefined
      ? {
          violation: {
            actualTokens: (value.violation as { actualTokens: number }).actualTokens,
            reservedTokens: (value.violation as { reservedTokens: number }).reservedTokens,
            atMs: (value.violation as { atMs: number }).atMs,
          },
        }
      : {}),
  };
}

/** Optional projection only. Accounting scans separately distinguish corrupt from absent bytes. */
export function readAttemptRunBudgetHoldJson(
  text: string | null | undefined,
): PiAttemptRunBudgetHold | undefined {
  if (!text) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  return isPlainObject(value) ? parseAttemptRunBudgetHold(value.runBudget) : undefined;
}

/**
 * 冻结块 canonical 语义比对（budgetRef/version/unit/ceiling/source/sourceRef/
 * boundPolicy（source + version/provenance）/outputCapTokens 全量；frozenAuthority
 * 为诊断字段不参与——避免权威代自然演进造成假冲突）。消费点：同 requestId 重投的
 * reseed 检查（§5d.1/§5e.1）与域史 distinct 判定。
 */
export function sameRunBudgetBindingBlock(
  a: PiRunBudgetBindingBlock,
  b: PiRunBudgetBindingBlock,
): boolean {
  return (
    a.budgetRef === b.budgetRef &&
    a.source === b.source &&
    a.sourceRef === b.sourceRef &&
    (a.multiUnit === undefined
      ? b.multiUnit === undefined
      : b.multiUnit !== undefined && sameBudgetScope(a.multiUnit, b.multiUnit))
  );
}

/**
 * binding_json 文本的 runBudget 读取（absent=合法缺席；corrupt=fail-closed 依据）。
 * CR-49（root disposition 2026-10-07，§5h.2）：损坏的 ORIGINAL 身份统一 fail-closed
 * ——非空文本不可解析 / 可解析但非对象 = corrupt（绝不静默当缺席：否则水合丢冻结
 * 指纹 → reseed 保护失效，域扫描误判 none → 无上限放行）。合法缺席只剩三种：
 * NULL/undefined/''，以及可解析对象**不含** runBudget 键（genuine standalone）。
 */
export type BindingRunBudgetRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'block'; readonly block: PiRunBudgetBindingBlock }
  | { readonly kind: 'corrupt' };

export function readRunBudgetFromBindingJson(
  bindingJson: string | null | undefined,
): BindingRunBudgetRead {
  if (bindingJson === null || bindingJson === undefined || bindingJson === '')
    return { kind: 'absent' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(bindingJson);
  } catch {
    return { kind: 'corrupt' };
  }
  if (!isPlainObject(parsed)) return { kind: 'corrupt' };
  if (parsed.runBudget === undefined || parsed.runBudget === null) return { kind: 'absent' };
  const block = parseRunBudgetBindingBlock(parsed.runBudget);
  return block === undefined ? { kind: 'corrupt' } : { kind: 'block', block };
}

/**
 * 保守请求上界 = contextWindow + min(maxOutputTokens, outputCapTokens ?? maxOutputTokens)
 * （§5e.3：仅 VALIDATED 硬限额——trusted 注册面的硬输入/输出上界之保守使用，非
 * run ceiling；catalog 估计值不进本路径）。hardLimits 缺失/非 finite → undefined
 * （budget-required 调用方 typed 拒绝 no-justifiable-request-bound，不虚构上界）。
 */
export function computeRunBudgetRequestAmount(
  modelHardLimits: PiInvocationCarrier['modelHardLimits'],
  outputCapTokens: number | undefined,
): number | undefined {
  if (modelHardLimits === undefined) return undefined;
  if (modelHardLimits.version !== 1) return undefined;
  const { contextWindow, maxOutputTokens } = modelHardLimits;
  if (!isFinitePositiveInt(contextWindow) || !isFinitePositiveInt(maxOutputTokens))
    return undefined;
  if (typeof modelHardLimits.provenance !== 'string' || modelHardLimits.provenance === '')
    return undefined;
  if (modelHardLimits.plan !== undefined) {
    if (
      !validPlanBound(modelHardLimits) ||
      (outputCapTokens !== undefined &&
        (!isFinitePositiveInt(outputCapTokens) || outputCapTokens < maxOutputTokens))
    )
      return undefined;
    return contextWindow + maxOutputTokens;
  }
  const effectiveCap =
    outputCapTokens !== undefined && isFinitePositiveInt(outputCapTokens)
      ? Math.min(maxOutputTokens, outputCapTokens)
      : maxOutputTokens;
  const amount = contextWindow + effectiveCap;
  return Number.isSafeInteger(amount) ? amount : undefined;
}

/** admitted attempt 的 outcome_json 初始值（`{runBudget: hold}` 嵌套——§5e.3 合同形状；I/O 前同事务写入）。 */
export function buildAttemptRunBudgetHoldJson(
  binding: PiRunBudgetBindingBlock,
  hardLimits: NonNullable<PiInvocationCarrier['modelHardLimits']>,
  requestAmount: number,
): string {
  const hold: PiAttemptRunBudgetHold = {
    budgetRef: binding.budgetRef,
    version: 1,
    unit: 'total-tokens',
    ceilingTokens: binding.ceilingTokens,
    reservedTokens: requestAmount,
    bound: {
      source: 'validated-hard-model-limits',
      provenance: hardLimits.provenance,
      contextWindow: hardLimits.contextWindow,
      maxOutputTokens: hardLimits.maxOutputTokens,
      requestAmount,
      ...(hardLimits.plan === undefined ? {} : { plan: hardLimits.plan }),
    },
  };
  // 嵌套形状：域扫描 json_extract('$.runBudget.budgetRef') 与 mergeAttemptOutcomeJson
  // 读 merged.runBudget 都按此键消费（leaf D5-Budget-A 缺陷#1 修复——扁平形状使两读方失明）。
  return JSON.stringify({ runBudget: hold });
}

/**
 * Stage 2 RequestLeaseMeter 请求级动态租约额度计算：
 * requestAmount = estimatedInputTokens + requestedMaxOutputTokens + (thinkingAllowanceTokens ?? 0)
 * 根治 240k 静态全窗口预留导致的并发死锁。
 */
export function computeDynamicLeaseRequestAmount(
  policy: PiDynamicRequestLeasePolicy | undefined,
): number | undefined {
  if (policy === undefined || policy.source !== 'dynamic-request-lease' || policy.version !== 1) {
    return undefined;
  }
  if (!isFiniteNonNegativeInt(policy.estimatedInputTokens)) return undefined;
  if (!isFinitePositiveInt(policy.requestedMaxOutputTokens)) return undefined;
  const thinking = policy.thinkingAllowanceTokens ?? 0;
  if (!isFiniteNonNegativeInt(thinking)) return undefined;
  const amount = policy.estimatedInputTokens + policy.requestedMaxOutputTokens + thinking;
  return Number.isSafeInteger(amount) && amount > 0 ? amount : undefined;
}

/** Stage 2 RequestLeaseMeter：admitted attempt 的动态租约 outcome_json 初始值。 */
export function buildDynamicLeaseAttemptHoldJson(
  binding: PiRunBudgetBindingBlock,
  policy: PiDynamicRequestLeasePolicy,
  requestAmount: number,
): string {
  const hold: PiAttemptRunBudgetHold = {
    budgetRef: binding.budgetRef,
    version: 1,
    unit: 'total-tokens',
    ceilingTokens: binding.ceilingTokens,
    reservedTokens: requestAmount,
    bound: {
      source: 'dynamic-request-lease',
      version: 1,
      estimatedInputTokens: policy.estimatedInputTokens,
      requestedMaxOutputTokens: policy.requestedMaxOutputTokens,
      ...(policy.thinkingAllowanceTokens !== undefined
        ? { thinkingAllowanceTokens: policy.thinkingAllowanceTokens }
        : {}),
      ...(policy.unlimitedCeiling !== undefined
        ? { unlimitedCeiling: policy.unlimitedCeiling }
        : {}),
      requestAmount,
    },
  };
  return JSON.stringify({ runBudget: hold });
}

// ── §5e.1 精确 originating-run 身份：域史/同 task hold 的 typed 有界扫描 ──

/** 域史扫描上限（typed bounded 读合同：最新 N 行内不收敛即按 ambiguous 拒，不全文扫描）。 */
export const RUN_BUDGET_DOMAIN_SCAN_LIMIT = 64;
/** 同 task hold 扫描上限（物理 attempt 数有界；超出不收敛 = ambiguous）。 */
export const RUN_BUDGET_TASK_HOLD_SCAN_LIMIT = 16;
/**
 * CR-52 bounded half（§5h.3，root disposition 2026-10-07）：domain 账务检查的
 * keyset 分页参数——每页行数（单条 SQL 的有界 I/O）与最大页数（资源上限）。
 * 域成员跨会话（attached member 记父域；research-run 域跨会话），会话索引收窄
 * 会漏成员 → 全表 rowid keyset 扫描；页数耗尽仍未到表首 = scan-exhausted typed
 * 拒（完整账务或精确拒，绝不把可见前缀当全域、不截断）。单代普通域成员数为个
 * 位数——32,768 行上限对真实域宽裕，对 fence 串行路径有限。
 */
export const RUN_BUDGET_DOMAIN_ACCOUNT_PAGE = 512;
export const RUN_BUDGET_DOMAIN_ACCOUNT_MAX_PAGES = 64;

export type ConversationDomainScan =
  | { readonly kind: 'none' }
  | { readonly kind: 'single'; readonly block: PiRunBudgetBindingBlock }
  | { readonly kind: 'ambiguous'; readonly distinctDomains: number }
  | { readonly kind: 'corrupt' }
  /**
   * §5f.2：有界窗饱和（调用方取 LIMIT+1 行、rows.length > windowLimit）——窗内
   * none/single 结论不能证明完整历史（窗外可能存在更老的域/缺席证据）。调用方
   * 必须 typed 拒（scan-exhausted，fail-closed 零 I/O），绝不把前缀缺席当已证
   * 缺席、窗内唯一当全史唯一。
   */
  | { readonly kind: 'exhausted'; readonly windowLimit: number };

/**
 * 会话 binding 史的 distinct 冻结域扫描（§5e.1：latest-row 推断的替代——0 个域 =
 * none；恰好 1 个 distinct 域 = unambiguous 继承；多个 distinct 域 = ambiguous，
 * 调用方必须 typed 拒（never take B's latest block）；任一行损坏 = corrupt）。
 * 输入为 rowid 降序的 binding_json 文本行（调用方 SQL 有界）。
 * §5f.2：windowLimit 提供时启用饱和限定——rows 超限（LIMIT+1 检出）且窗内结论
 * 会是 none/single 时返回 exhausted（corrupt/ambiguous 不受影响——本就 fail-closed）。
 * windowLimit 缺省 = 不限定（既有调用语义；生产调用方恒传限值）。
 */
export function scanConversationRunBudgetDomains(
  bindingJsonRows: readonly (string | null | undefined)[],
  windowLimit?: number,
): ConversationDomainScan {
  const distinct: PiRunBudgetBindingBlock[] = [];
  for (const text of bindingJsonRows) {
    const read = readRunBudgetFromBindingJson(text);
    if (read.kind === 'absent') continue;
    if (read.kind === 'corrupt') return { kind: 'corrupt' };
    if (!distinct.some((block) => sameRunBudgetBindingBlock(block, read.block)))
      distinct.push(read.block);
    if (distinct.length > 1) return { kind: 'ambiguous', distinctDomains: distinct.length };
  }
  if (windowLimit !== undefined && bindingJsonRows.length > windowLimit && distinct.length <= 1) {
    return { kind: 'exhausted', windowLimit };
  }
  if (distinct.length === 0) return { kind: 'none' };
  return { kind: 'single', block: distinct[0] };
}

/**
 * 同 task 精确域解析（§5e.1 恢复窗）：本物理 task 的既有 admitted attempts 的
 * holds（outcome_json.runBudget）给出原域 budgetRef——同 task = 同一 originating
 * 物理工作，其历史 hold 即精确原身份。distinct budgetRef 恰好 1 = 精确；0 = 无
 * （调用方回退域史扫描）；>1 或损坏 = ambiguous/corrupt（fail-closed）。
 * CR-49（§5h.2）：不可解析行 / 可解析非对象 = corrupt（原 catch-continue 把最该
 * 引起怀疑的损坏当"非证据"丢弃 → 域史可能误判 none → 无上限放行——fail-open
 * 洞已闭）。合法无 hold = 可解析对象不含 runBudget 键。
 */
export type SameTaskDomainRef =
  | { readonly kind: 'none' }
  | { readonly kind: 'exact'; readonly budgetRef: string }
  | { readonly kind: 'ambiguous'; readonly distinctRefs: number }
  | { readonly kind: 'corrupt' }
  /** §5f.2：同 task hold 窗饱和（rows.length > windowLimit）——窗内 none/exact 不能证明完整同 task 史。 */
  | { readonly kind: 'exhausted'; readonly windowLimit: number };

export function resolveSameTaskBudgetRef(
  outcomeJsonRows: readonly (string | null)[],
  windowLimit?: number,
): SameTaskDomainRef {
  const refs: string[] = [];
  for (const text of outcomeJsonRows) {
    if (text === null || text === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { kind: 'corrupt' };
    }
    if (!isPlainObject(parsed)) return { kind: 'corrupt' };
    const runBudget = parsed.runBudget;
    if (runBudget === undefined || runBudget === null) continue;
    const hold = parseAttemptRunBudgetHold(runBudget);
    if (hold === undefined) return { kind: 'corrupt' };
    if (!refs.includes(hold.budgetRef)) refs.push(hold.budgetRef);
    if (refs.length > 1) return { kind: 'ambiguous', distinctRefs: refs.length };
  }
  if (windowLimit !== undefined && outcomeJsonRows.length > windowLimit && refs.length <= 1) {
    return { kind: 'exhausted', windowLimit };
  }
  if (refs.length === 0) return { kind: 'none' };
  return { kind: 'exact', budgetRef: refs[0] };
}

/** 可信 usage 的域消耗：finite totalTokens 优先；退回已知 charged 维度和（CR-43：含
 * cacheWrite——pi-ai Usage 必填字段，缺它 cache 重 provider 结算低估致超顶准入）；
 * 不可得 → undefined（保持 held）。 */
export function usageConsumedTokens(usage: Usage | undefined): number | undefined {
  if (usage === undefined || !isPlainObject(usage)) return undefined;
  if (isFiniteNonNegativeInt(usage.totalTokens)) return usage.totalTokens;
  const parts = [usage.input, usage.output, usage.reasoning, usage.cacheRead, usage.cacheWrite];
  let sum = 0;
  let any = false;
  for (const part of parts) {
    if (part === undefined) continue;
    if (!isFiniteNonNegativeInt(part)) return undefined;
    sum += part;
    any = true;
  }
  return any ? sum : undefined;
}

/**
 * merge-preserving outcome_json 计算：既有文本可解析为对象 → 浅合并（reason 更新、
 * 未知键与 runBudget 块存活）；带可信 usage 且既有有效 hold → settledTokens 写入 +
 * 超 stated bound 的真实 violation 记录（never clipped/erased）。既有 hold 损坏 →
 * 原样保留该键（顶层合并仍进行，reason 不丢）。既有文本不可解析 → 返回 undefined
 * （原字节保留，reason 跳过；usage_json 独立列不受影响）。
 * CR-49（§5h.2）：这是统一损坏策略的**写侧**——读者对不可解析身份 fail-closed
 * typed 拒（readRunBudgetFromBindingJson / resolveSameTaskBudgetRef / 域账务扫描），
 * 写者永不销毁证据（原字节保留 = 保守：hold 保持 held，不静默清账、不 lossy 覆写）。
 * 读写两侧的不对称是策略，不是不一致。
 */
export function mergeAttemptOutcomeJson(
  existingOutcomeJson: string | null,
  update: { reason?: string; usage?: Usage; cliUsageFinal?: boolean; budgetActual?: PiBudgetUnits },
  nowMs: number,
): string | undefined {
  let parsed: unknown;
  const hasExisting = existingOutcomeJson !== null && existingOutcomeJson !== '';
  if (hasExisting) {
    try {
      parsed = JSON.parse(existingOutcomeJson as string);
    } catch {
      return undefined;
    }
    if (!isPlainObject(parsed)) return undefined;
  }
  const merged: Record<string, unknown> = hasExisting
    ? { ...(parsed as Record<string, unknown>) }
    : {};
  let touched = false;
  if (
    isPlainObject(merged.cliInvocation) &&
    merged.cliInvocation.version === 1 &&
    update.cliUsageFinal !== undefined
  ) {
    merged.cliUsageComplete = update.cliUsageFinal;
    touched = true;
  }
  if (update.reason !== undefined) {
    merged.reason = update.reason;
    touched = true;
  }
  const budgetHold = parseAttemptRunBudgetHold(merged.runBudget);
  if (budgetHold?.multiUnit !== undefined) {
    const tokens = update.cliUsageFinal === false ? undefined : usageConsumedTokens(update.usage);
    const explicitTokens = update.budgetActual?.tokens;
    if (tokens !== undefined && explicitTokens !== undefined && tokens !== explicitTokens)
      throw new Error('run-budget-settlement-conflict: tokens');
    if (update.budgetActual !== undefined || tokens !== undefined) {
      const multiUnit = settleMultiUnitHold(budgetHold.multiUnit, {
        ...update.budgetActual,
        ...(tokens === undefined ? {} : { tokens }),
      });
      merged.runBudget = {
        ...budgetHold,
        multiUnit,
        ...(multiUnit.actual?.tokens === undefined
          ? {}
          : { settledTokens: multiUnit.actual.tokens }),
      };
      touched = true;
    }
  } else if (update.usage !== undefined) {
    const existingHold = parseAttemptRunBudgetHold(merged.runBudget);
    const tokens = usageConsumedTokens(update.usage);
    if (existingHold !== undefined && tokens !== undefined) {
      const observed = existingHold.bound.source === 'cli-observed';
      const dynamicLease = existingHold.bound.source === 'dynamic-request-lease';
      const dynamicSoftCeilingActive =
        dynamicLease &&
        existingHold.ceilingTokens > 0 &&
        existingHold.bound.unlimitedCeiling !== true;
      const target = isPlainObject(merged.cliInvocation) ? merged.cliInvocation.target : undefined;
      const partialHttpSuccessor =
        update.cliUsageFinal === false &&
        isPlainObject(target) &&
        (target.protocol === 'openai-compatible' ||
          target.protocol === 'anthropic-compatible' ||
          isGoogleProtocol(String(target.protocol)));
      const nextHold: PiAttemptRunBudgetHold = {
        ...existingHold,
        ...((observed && update.cliUsageFinal !== true) ||
        partialHttpSuccessor ||
        (existingHold.bound.source === 'declared-cost-envelope' &&
          update.cliUsageFinal === false) ||
        (existingHold.bound.source === 'validated-hard-model-limits' &&
          existingHold.bound.plan !== undefined &&
          update.cliUsageFinal === false)
          ? { observedTokens: tokens }
          : { settledTokens: tokens }),
        ...((observed || dynamicSoftCeilingActive) &&
        existingHold.ceilingTokens > 0 &&
        tokens >= existingHold.ceilingTokens
          ? {
              softLimitExceeded: {
                actualTokens: tokens,
                limitTokens: existingHold.ceilingTokens,
                atMs: nowMs,
              },
            }
          : {}),
        ...(!observed && !dynamicLease && tokens > existingHold.reservedTokens
          ? {
              violation: {
                actualTokens: tokens,
                reservedTokens: existingHold.reservedTokens,
                atMs: nowMs,
              },
            }
          : {}),
      };
      merged.runBudget = nextHold;
      touched = true;
    }
  }
  return touched ? JSON.stringify(merged) : undefined;
}
