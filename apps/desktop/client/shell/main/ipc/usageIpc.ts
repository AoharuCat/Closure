/**
 * 应用内用量面 IPC（`usage:overview` / `usage:clear`）与全仓唯一计量 sink 装配点。
 *
 * - `usage:overview`：今日 / 近7日 / 月 / 累计四窗聚合（本地自然日边界）+ byModel / byTask / 最近 20 条 + 读侧懒 prune。
 * - `usage:clear`：清空账本（模式 A 类型化返回，db 错误记 warn 不上抛）。
 * - `installUsageMeteringProduction()`：连接协议层 wrapper 与 agent 桥 turn 计量到 `insertUsageLog`、
 *   `notifyProviderUsageOutcome` 与 `observeProviderCall`。
 * - ¥ 估算单源：`readModelConfigFromDisk` 按 `(keyId, modelId)` 查价 + `@closure/shared-contracts:estimateUsageCost`
 *   （无价或非有限值 ABSENT，不硬造 0 或 Infinity）。
 */
import { BrowserWindow } from 'electron';
import { observeProviderCall } from '../observability/events';
import {
  classifyProviderFailureCategory,
  emitRuntimeIncident,
} from '@closure/shell-core/observability/incidentSink';
import { getRuntimeIncidentInbox } from '../observability/runtimeIncidentInbox';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import type {
  ModelConfig,
  ModelPricing,
  ModelProtocol,
  UsageBillingSummary,
  UsageClearResult,
  UsageCurrencyCost,
  UsageModelBreakdown,
  UsageModelKeyRow,
  UsageOverview,
  UsageRecentCall,
  UsageWindowTotals,
} from '@closure/shared-contracts';
import {
  clampUsageRetentionDays,
  estimateBillableUsageCost,
  estimateUsageCost,
  isCliProtocol,
} from '@closure/shared-contracts';
import { setBridgeUsageSink } from '@closure/desktop-agent';
import type { GenerationCallRecord } from '@closure/model-protocols';
import {
  dispatchGenerationCallRecord,
  setGenerationUsageProjectIdResolver,
  setGenerationUsageSink,
} from '@closure/model-protocols';
import { isDbOpen } from '@closure/storage-engine/db';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import {
  clearLedger,
  insertUsageLog,
  pruneExpiredLedger,
  recentUsageLogs,
  usageByKeyModelSince,
  usageBillableByKeyModelSince,
  usageByTaskSince,
} from '@closure/storage-engine/db/llmUsageLedgerRepository';
import type { UsageBillableGroup } from '@closure/storage-engine/db/llmUsageLedgerRepository';
import { readRedactedModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { readUserPreferencesFromDisk } from '../config/userPreferencesStore';
import { getLogger } from '@closure/shell-core/logger';

/** 最近调用列表缺省条数（design §3：缺省 20；UI 后续要分页再扩参数面）。 */
export const USAGE_RECENT_LIMIT = 20;

// ── 窗口边界（本地时区自然日——「今日」是用户语义，UTC 切日会错位）──

/** 本地午夜 epoch ms（查询侧 JS 算日界单源——导出供测试锚定）。 */
export function localMidnightMs(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/**
 * 「今日」= 本地午夜起；「近 7 日」= 含今日的最近 7 个自然日（今日午夜 − 6 天）。
 * CR-7（09-12 子5 CR 批）：日历算术（setDate）替代固定毫秒减法——DST 切日时
 * 6×86400000 会偏一小时（边界落进前一天 23:00 / 次日 01:00，窗口收放一天）；
 * setDate 跨月/跨年同样安全。
 */
export function usageWindowBoundaries(now: number): { today: number; last7d: number } {
  const today = localMidnightMs(now);
  const d = new Date(today);
  d.setDate(d.getDate() - 6);
  return { today, last7d: d.getTime() };
}

/** 本地自然月一日零点 epoch ms（月窗统计单源——mirror localMidnightMs，导出供测试锚定）。 */
export function localMonthStartMs(now: number): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

// ── 聚合组装（窗口汇总 + byModel 折叠 + ¥）──

/**
 * token 分量 null-aware 求和（CR-2）：有任一上报值 → 非空和（NULL 行不贡献）；
 * 行组非空但全程未上报 → null（未知 ≠ 0）；零行 → 0（真零）。
 */
function sumTokenField(
  rows: UsageModelKeyRow[],
  pick: (r: UsageModelKeyRow) => number | null,
): number | null {
  let sum = 0;
  let reported = false;
  for (const row of rows) {
    const v = pick(row);
    if (v !== null) {
      sum += v;
      reported = true;
    }
  }
  return rows.length > 0 && !reported ? null : sum;
}

/** 金额累加取整（CR-13：分位——聚合金额的浮点噪声在此归位，行级计价保精确值）。 */
function roundToCent(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * 行组 → 窗口合计（calls/failedCalls 求和；tokens null-aware——见 sumTokenField；
 * ¥ 行组各自精确计价后求和取整——任一行组有价窗口即有 estimatedCost，全无价 → ABSENT）。
 */
export function foldWindowTotals(rows: UsageModelKeyRow[]): UsageWindowTotals {
  const totals: UsageWindowTotals = {
    calls: rows.reduce((n, r) => n + r.calls, 0),
    failedCalls: rows.reduce((n, r) => n + r.failedCalls, 0),
    inputTokens: sumTokenField(rows, (r) => r.inputTokens),
    outputTokens: sumTokenField(rows, (r) => r.outputTokens),
    thinkingTokens: sumTokenField(rows, (r) => r.thinkingTokens),
    cacheReadTokens: sumTokenField(rows, (r) => r.cacheReadTokens),
    totalTokens: sumTokenField(rows, (r) => r.totalTokens),
    ...billingField(mergeBilling(rows.flatMap((row) => (row.billing ? [row.billing] : [])))),
  };
  let costSum = 0;
  let hasCost = false;
  for (const row of rows) {
    if (row.estimatedCost !== undefined) {
      costSum += row.estimatedCost;
      hasCost = true;
    }
  }
  return hasCost ? { ...totals, estimatedCost: roundToCent(costSum) } : totals;
}

/**
 * (modelId, protocol) 折叠（CR-3，design §3 拍定）：同模型多键一行——tokens/calls
 * 相加（null-aware 复用 foldWindowTotals）、金额各自精确计价后求和取整（行组的
 * estimatedCost 已按 per-(key,model) 单价算好）、键差异进 keyIds（UI title 消费）。
 * 行序 = repository ORDER BY（model_id, key_id, protocol）的首见序，keyIds 同序确定。
 */
export function foldModelRows(rows: UsageModelKeyRow[]): UsageModelBreakdown[] {
  const groups = new Map<string, UsageModelKeyRow[]>();
  for (const row of rows) {
    const key = `${row.modelId} ${row.protocol}`;
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()].map((groupRows) => {
    const { estimatedCost: _foldedCost, ...tokenTotals } = foldWindowTotals(groupRows);
    let costSum = 0;
    let hasCost = false;
    for (const r of groupRows) {
      if (r.estimatedCost !== undefined) {
        costSum += r.estimatedCost;
        hasCost = true;
      }
    }
    return {
      ...tokenTotals,
      keyIds: groupRows.map((r) => r.keyId),
      modelId: groupRows[0]!.modelId,
      protocol: groupRows[0]!.protocol,
      ...(hasCost ? { estimatedCost: roundToCent(costSum) } : {}),
    };
  });
}

/**
 * (keyId, modelId) → per-model pricing 查价闭包。config 读失败（病态 sidecar 等）
 * 静默降级为「全无价」（¥ 面隐藏而非整页红——mirror readModelConfigFromDisk 的
 * lenient 语义）；单次 overview 调用内查一次建 Map。
 */
function buildPricingLookup(): (
  keyId: string,
  modelId: string,
  protocol: ModelProtocol,
) => ModelPricing | undefined {
  let config: ModelConfig;
  try {
    config = readRedactedModelConfigFromDisk();
  } catch {
    return () => undefined;
  }
  const keyById = new Map(config.keys.map((k) => [k.id, k]));
  return (keyId, modelId, protocol) => {
    const key = keyById.get(keyId);
    return key?.protocol === protocol
      ? key.models.find((m) => m.id === modelId)?.pricing
      : undefined;
  };
}

function billingField(billing: UsageBillingSummary | undefined): { billing?: UsageBillingSummary } {
  return billing === undefined ? {} : { billing };
}

function mergeBilling(summaries: UsageBillingSummary[]): UsageBillingSummary | undefined {
  if (summaries.length === 0) return undefined;
  const currencies = new Map<string, UsageCurrencyCost>();
  let unpricedCalls = 0;
  for (const summary of summaries) {
    unpricedCalls += summary.unpricedCalls;
    for (const cost of summary.byCurrency) {
      const key = `${cost.currency}:${cost.usageMeasurement}`;
      const previous = currencies.get(key);
      currencies.set(
        key,
        previous
          ? {
              ...cost,
              calls: previous.calls + cost.calls,
              knownSubtotal: previous.knownSubtotal + cost.knownSubtotal,
              complete: previous.complete && cost.complete,
              missingUnits: [...new Set([...previous.missingUnits, ...cost.missingUnits])],
            }
          : { ...cost },
      );
    }
  }
  return {
    byCurrency: [...currencies.values()].sort(
      (a, b) =>
        a.currency.localeCompare(b.currency) ||
        a.usageMeasurement.localeCompare(b.usageMeasurement),
    ),
    unpricedCalls,
  };
}

export function priceBillableGroup(
  row: UsageBillableGroup,
  pricing: ModelPricing | undefined,
): UsageBillingSummary | undefined {
  if (isCliProtocol(row.protocol)) return undefined;
  // Pure legacy records stay exclusively in the historical token/¥ projection.
  if (!pricing?.components || !pricing.currency) {
    return row.measurement === null ? undefined : { byCurrency: [], unpricedCalls: row.calls };
  }
  // The estimator needs a measurement discriminator; for the all-NULL group its
  // counters remain absent and the output explicitly retains 'unknown'.
  const estimate = estimateBillableUsageCost(
    { measurement: row.measurement ?? 'actual', ...row.counts },
    {
      currency: pricing.currency,
      components: pricing.components,
    },
  );
  const missingUnits = pricing.components
    .filter(
      (component) =>
        component.amount !== 0 &&
        (row.missingUnits.includes(component.unit) ||
          estimate.missingUnits.includes(component.unit)),
    )
    .map((component) => component.unit);
  return {
    unpricedCalls: 0,
    byCurrency: [
      {
        currency: estimate.currency,
        usageMeasurement: row.measurement ?? 'unknown',
        calls: row.calls,
        knownSubtotal: estimate.knownSubtotal,
        complete: missingUnits.length === 0,
        missingUnits,
      },
    ],
  };
}

/**
 * 行组逐条注入 estimatedCost（estimateUsageCost 单源折算；无价 → 键 ABSENT）。
 * CR-6：折算结果非有限（手改 pricing 1e999/.inf → Infinity/NaN）同 ABSENT——该行
 * 不计成本，不向下游渲染 Infinity。
 */
function attachRowCosts(
  rows: UsageModelKeyRow[],
  pricingFor = buildPricingLookup(),
): UsageModelKeyRow[] {
  return rows.map((row) => {
    const pricing = pricingFor(row.keyId, row.modelId, row.protocol);
    const cost = pricing?.components ? undefined : estimateUsageCost(row, pricing);
    return cost !== undefined && Number.isFinite(cost) ? { ...row, estimatedCost: cost } : row;
  });
}

function windowRows(
  since: number,
  pricingFor: ReturnType<typeof buildPricingLookup>,
): UsageModelKeyRow[] {
  const grouped = new Map<string, UsageBillingSummary[]>();
  const identity = (row: { keyId: string; modelId: string; protocol: ModelProtocol }) =>
    JSON.stringify([row.keyId, row.modelId, row.protocol]);
  for (const group of usageBillableByKeyModelSince(since)) {
    const billing = priceBillableGroup(
      group,
      pricingFor(group.keyId, group.modelId, group.protocol),
    );
    if (billing) {
      const key = identity(group);
      grouped.set(key, [...(grouped.get(key) ?? []), billing]);
    }
  }
  return attachRowCosts(usageByKeyModelSince(since), pricingFor).map((row) => ({
    ...row,
    ...billingField(mergeBilling(grouped.get(identity(row)) ?? [])),
  }));
}

function recentWithBilling(
  row: UsageRecentCall,
  pricingFor: ReturnType<typeof buildPricingLookup>,
): UsageRecentCall {
  const summary = priceBillableGroup(
    {
      keyId: row.keyId,
      modelId: row.modelId,
      protocol: row.protocol,
      calls: 1,
      measurement: row.billableUsage?.measurement ?? null,
      counts: row.billableUsage ?? {},
      missingUnits: [],
    },
    pricingFor(row.keyId, row.modelId, row.protocol),
  );
  const cost = summary?.byCurrency[0];
  return cost ? { ...row, billing: cost } : row;
}

/** 当前 retention（读侧 lenient：preferences 键缺席/带外 → clamp 回默认带内值）。 */
export function currentUsageRetentionDays(): number {
  try {
    return clampUsageRetentionDays(readUserPreferencesFromDisk().usageRetentionDays);
  } catch {
    return clampUsageRetentionDays(undefined);
  }
}

/** overview 组装核心（handler 与测试共用同一实现——零复制粘贴）。纯只读本地用量/Token 统计。 */
export function buildUsageOverview(): UsageOverview {
  // 懒触发 prune（R5 读侧形态，见文件头注记）：typically 0 行删除，幂等无害。
  pruneExpiredLedger(currentUsageRetentionDays());
  const now = Date.now();
  const { today, last7d } = usageWindowBoundaries(now);
  const pricingFor = buildPricingLookup();
  const todayRows = windowRows(today, pricingFor);
  const last7dRows = windowRows(last7d, pricingFor);
  const totalRows = windowRows(0, pricingFor);
  const monthRows = windowRows(localMonthStartMs(now), pricingFor);
  return {
    today: foldWindowTotals(todayRows),
    last7d: foldWindowTotals(last7dRows),
    total: foldWindowTotals(totalRows),
    month: foldWindowTotals(monthRows),
    byModel: foldModelRows(last7dRows),
    byTask: usageByTaskSince(last7d),
    recent: recentUsageLogs(USAGE_RECENT_LIMIT).map((row) => recentWithBilling(row, pricingFor)),
    retentionDays: currentUsageRetentionDays(),
  };
}

// ── sink 生产装配（main/index.ts whenReady；全仓唯一装配点）──

/**
 * 协议层计量 sink → closure_llm_log 落行。幂等（重复装同一 repository 函数引用，
 * 行为不变）。未装配时协议层 wrapper 缺省 no-op（先行批回归锚——零行为变化）。
 *
 * C3.1 W2b（B1 桥车道第 4 计量面）：agent 包桥 turn settle 发射缝同点装配——
 * `setBridgeUsageSink(dispatchGenerationCallRecord)` 直传（BridgeUsageRecord 结构镜像
 * GenerationCallRecord，agent 包零 model-protocols 依赖；结构类型化在本行编译钉死，
 * 缺字段/类型漂移 typecheck 即红）。桥行与协议层行同走 dispatch → insertUsageLog →
 * closure_llm_log 单一落库面——无平行发射点、无第二落库写入方。
 */
const INTERNAL_OVERFLOW_COMPACTION_HANDOFF_RE =
  /(?:cli-acp-input-transfer-unqualified|cli-acp-native-compaction-required|cli-acp-context-reset|native\s+compaction\s+required)/i;

/**
 * 识别 Closure 本地主动中断以交由 PiDurable 自动溢出压缩后重试的内部交接信号。
 * 仅限未归入具体外部故障族（auth/quota/timeout/network/server/budget/program/interrupted）
 * 的记录，严禁吞掉真实外部服务或未知异常。
 */
export function isInternalOverflowCompactionHandoffRecord(
  record: Pick<GenerationCallRecord, 'success' | 'errorKind' | 'errorMessage'>,
): boolean {
  if (record.success) return false;
  if (
    record.errorKind !== undefined &&
    record.errorKind !== 'other' &&
    record.errorKind !== 'overflow'
  ) {
    return false;
  }
  return (
    typeof record.errorMessage === 'string' &&
    INTERNAL_OVERFLOW_COMPACTION_HANDOFF_RE.test(record.errorMessage)
  );
}

function hasLiveRendererWindow(): boolean {
  if (typeof BrowserWindow?.getAllWindows !== 'function') return false;
  return BrowserWindow.getAllWindows().some(
    (win) => !win.isDestroyed() && !win.webContents.isDestroyed(),
  );
}

export function notifyProviderUsageOutcome(record: GenerationCallRecord): boolean {
  const internalHandoff = isInternalOverflowCompactionHandoffRecord(record);
  const health = getRuntimeIncidentInbox().recordProviderOutcome({
    success: record.success,
    errorKind: record.errorKind,
    errorMessage: record.errorMessage,
    internalCompactionHandoff: internalHandoff,
  });
  if (record.success || internalHandoff) return false;
  const category = classifyProviderFailureCategory(record.errorKind, record.errorMessage, false);
  if (!category) return false;
  const isImmediate = category !== 'provider' && category !== 'timeout';
  if (!isImmediate && record.errorKind !== 'server' && !health.open) return false;
  const tier = isImmediate || health.open ? 'D' : 'C';
  const emitted = emitRuntimeIncident({
    subsystem: 'provider',
    category,
    tier,
    title: `模型服务异常（${category}）`,
    summary: record.errorMessage?.trim() || `模型调用失败（${record.errorKind ?? category}）`,
    ...(record.errorKind ? { errorCode: record.errorKind } : {}),
    ...(record.errorMessage ? { errorMessage: record.errorMessage } : {}),
    ...(record.sessionId ? { sessionId: record.sessionId } : {}),
    providerId: record.protocol,
    modelId: record.modelId,
  });
  return tier === 'D' && emitted && hasLiveRendererWindow();
}

export function installUsageMeteringProduction(): void {
  setGenerationUsageProjectIdResolver((projectPath) => {
    if (!isDbOpen()) return undefined;
    return getProject(projectPath)?.projectId;
  });
  setGenerationUsageSink((record) => {
    insertUsageLog(record);
    const internalHandoff = isInternalOverflowCompactionHandoffRecord(record);
    const handledInline = notifyProviderUsageOutcome(record) && Boolean(record.sessionId?.trim());
    observeProviderCall({
      success: record.success,
      errorKind: record.errorKind,
      errorMessage: record.errorMessage,
      latencyMs: record.latencyMs,
      ...(internalHandoff ? { internalCompactionHandoff: true } : {}),
      ...(handledInline ? { handledInline: true } : {}),
    });
  });
  setBridgeUsageSink(dispatchGenerationCallRecord);
}

// ── 注册（registerAllIpc 恰一次；纯 machine 级读写，无窗口面无 pathGuard 面）──

export function registerUsageIpc(): void {
  const domain = defineGuardedIpcDomain({ domain: 'usage', idempotent: false, syncPrecheck: true });
  // CR-8（09-12 子5 CR 批）：overview 读路径内含懒 prune **写**——db 锁/损坏时守卫
  // 对齐 usage:clear（catch + warn 留日志，不留零日志 generic 错误）。上抛保持 renderer
  // 契约不变（fetchUsageOverview 的 catch 把 rejection 归 null → 错误态）。
  domain.handle('usage:overview', (): UsageOverview => {
    try {
      return buildUsageOverview();
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err) },
        'usage:overview failed (ledger read/lazy-prune error)',
      );
      throw err;
    }
  });

  domain.handle('usage:clear', (): UsageClearResult => {
    try {
      return { ok: true, deleted: clearLedger() };
    } catch (err) {
      // 模式 A：db 错误 warn 记日志，不上抛 renderer（spec ipc-handlers 错误契约）。
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err) },
        'usage:clear failed (ledger clear error)',
      );
      return { ok: false, error: 'operation-failed' };
    }
  });
}
