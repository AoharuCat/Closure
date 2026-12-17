import {
  Badge,
  Button,
  DangerButton,
  FluentIcon,
  Input,
  Spinner,
} from '../../shared/components/fluent';
import { AnimatedMetric } from '../../shared/components/motion';
import { SettingsPageHeader } from '../../shared/components/settings/SettingsCard';
/**
 * 「用量」settings page（09-12 子5 W3，design §5；2026-11-21 分支 2 共识：移除文本大模型
 * 月度预算配置/拦截，仅保留纯只读本地 Token/费用统计展示与记录治理）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  USAGE_RETENTION_DAYS_MAX,
  USAGE_RETENTION_DAYS_MIN,
  clampUsageRetentionDays,
  type UsageBillingSummary,
  type UsageCurrencyCost,
  type UsageOverview,
  type UsageRecentCall,
  type UsageWindowTotals,
} from '@closure/shared-contracts';
import {
  fetchUsageOverview,
  clearUsage,
  openExternalLink,
  saveUsageRetentionDays,
} from '../../shared/api/usagePanel';
import { useAppStore } from '../../shared/store/appStore';
import { providerNameForKeyId } from '../../shared/model/modelDisplay';
import { useToastStore } from '../../shared/store/toastStore';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { AgyTosRiskNote } from '../../shared/components/AgyTosRiskNote';
import { formatTokenCount } from '../../shared/utils/numberFormat';
import {
  formatNonTokenBillableUnits,
  hasBillingSummary,
  UsageBillingSummaryBlock,
  UsageCurrencyCostItem,
} from './UsageBillingSummary';

type Props = { t: (key: string, vars?: Record<string, string | number>) => string };

// ── 配额外链 URL 常量（全仓唯一定义点——W4 grep 守门：不得出现第二处字面量）──
/** 月度 AI credits——官方网页端唯一可查的配额面（月度 credits 余额与历史）。 */
const GOOGLE_ONE_AI_ACTIVITY_URL = 'https://one.google.com/ai/activity';
/** 5 小时/周窗口查看指引——官方口径 = IDE 设置页或 CLI /usage（无网页查询通道）。 */
const AGY_USAGE_GUIDE_URL = 'https://antigravity.google/docs/cli/commands/usage/';
/** Gemini 聊天用量设置——仅 Gemini 聊天产品配额，不含 Antigravity。 */
const GEMINI_SETTINGS_URL = 'https://gemini.google.com/';

// ── 纯格式化 helper（导出供测试断言；确定性实现，不依赖运行环境 locale）──

/** 金额：最多 4 位小数、去尾零（单价 per-1M 折算后常是小数；整数不带点）。 */
export function formatCost(n: number): string {
  return n
    .toFixed(4)
    .replace(/(\.\d*?)0+$/, '$1')
    .replace(/\.$/, '');
}

/** 耗时：<1s 毫秒整数，≥1s 一位小数秒。 */
export function formatLatency(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * 本地时间「YYYY-MM-DD HH:mm」（CR-13：弃 toLocaleString——对齐 formatTokenCount
 * 拒 locale API 先例，不同 node ICU 下形态不漂移）。
 */
export function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 协议 → 既有 i18n 键（settings.protocol*，两 locale 已有）；未知协议回落原文。 */
function protocolLabel(protocol: string, t: Props['t']): string {
  switch (protocol) {
    case 'openai-chatgpt':
      return t('settings.protocolChatgptPlan');
    case 'openai-compatible':
      return t('settings.protocolOpenAICompatible');
    case 'anthropic-compatible':
      return t('settings.protocolAnthropicCompatible');
    case 'antigravity-cli':
      return t('settings.protocolAntigravityCli');
    case 'codex-cli':
      return t('settings.protocolCodexCli');
    case 'claude-code-cli':
      return t('settings.protocolClaudeCodeCli');
    default:
      return protocol;
  }
}

// ── 行渲染零件 ──

/**
 * 「档位」列（W9 design §14.1）：已知 taskType（写作环节 id 与各调用点的流程标签，词表见
 * `modelRoles.taskTypes`）显示中文环节名，原始 id 留在 tooltip；未收录的值（taskType 是自由
 * 字符串，词表随调用点演进）原样显示。NULL = 未标注。
 */
export function TaskTypeCell({ t, taskType }: { t: Props['t']; taskType: string | null }) {
  if (taskType === null) {
    return <span className="usage-cell-null">{t('usagePanel.taskUnlabeled')}</span>;
  }
  if (taskType.startsWith('enhanced-decision:')) {
    const purpose = taskType.slice('enhanced-decision:'.length);
    if (purpose.length > 0 && !purpose.includes('.')) {
      const decisionKey = `usageBilling.taskTypes.${purpose}`;
      const decisionLabel = t(decisionKey);
      if (decisionLabel !== decisionKey) {
        return (
          <span className="usage-task-label" title={taskType}>
            {decisionLabel}
          </span>
        );
      }
    }
  }
  const key = `modelRoles.taskTypes.${taskType}`;
  const label = taskType.includes('.') ? key : t(key);
  if (label === key) return <>{taskType}</>;
  return (
    <span className="usage-task-label" title={taskType}>
      {label}
    </span>
  );
}

/**
 * NULL means the provider did not report tokens; it is never displayed as zero.
 */
function TokenCell({ t, value }: { t: Props['t']; value: number | null }) {
  if (value === null) {
    return <span className="usage-cell-null">{t('usagePanel.tokensUnreported')}</span>;
  }
  return <>{formatTokenCount(value)}</>;
}

/** Token components retain the same null semantics as the total. */
function TokenBreakdown({ t, totals }: { t: Props['t']; totals: UsageWindowTotals }) {
  const part = (label: string, value: number | null) =>
    value === null ? (
      <span>{`${label} ${t('usagePanel.tokensUnreported')}`}</span>
    ) : (
      <span>{`${label} ${formatTokenCount(value)}`}</span>
    );
  return (
    <span className="usage-tile-breakdown">
      {part(t('usagePanel.input'), totals.inputTokens)}
      {part(t('usagePanel.output'), totals.outputTokens)}
      {part(t('usagePanel.thinking'), totals.thinkingTokens)}
      {part(t('usagePanel.cacheRead'), totals.cacheReadTokens)}
    </span>
  );
}

/** 聚合瓦片（kb-index 瓦片语汇：大数字 + 小标签；口径备注作标签行内弱化后缀；
 * 金额行虚线分隔后置 + 「仅供参考」chip 降权）。 */
function UsageTile({
  t,
  windowLabel,
  totals,
  windowNote,
  partialKnown,
}: {
  t: Props['t'];
  windowLabel: string;
  totals: UsageWindowTotals;
  windowNote?: string;
  /** 窗口内有未上报行：合计只覆盖已上报部分，不得冒充全量（§7.16）。 */
  partialKnown?: boolean;
}) {
  return (
    <div className="usage-tile" data-testid="usage-tile">
      <span className="usage-tile-window">
        {windowLabel}
        {windowNote ? <span className="usage-tile-note">{windowNote}</span> : null}
      </span>
      <span className="usage-tile-value-row">
        {totals.totalTokens === null ? (
          <span className="usage-tile-value">{t('usagePanel.tokensUnreported')}</span>
        ) : (
          <AnimatedMetric className="usage-tile-value" value={totals.totalTokens} locales="en-US" />
        )}
        <span className="usage-tile-unit">{t('usagePanel.tokens')}</span>
      </span>
      <span className="usage-tile-calls">
        {`${t('usagePanel.calls', { n: totals.calls })} · ${t('usagePanel.failedCalls', { n: totals.failedCalls })}`}
      </span>
      <TokenBreakdown t={t} totals={totals} />
      {hasBillingSummary(totals.billing) ? (
        <div className="usage-tile-cost usage-tile-cost--structured">
          {totals.estimatedCost !== undefined ? (
            <div className="usage-billing-legacy-row">
              <span className="usage-billing-legacy-amount">
                {(() => {
                  const marker = '__AMT__';
                  const raw = t('usagePanel.costEstimate', { amount: marker });
                  const idx = raw.indexOf(marker);
                  if (idx < 0)
                    return t('usagePanel.costEstimate', {
                      amount: formatCost(totals.estimatedCost),
                    });
                  return (
                    <>
                      {raw.slice(0, idx)}
                      <AnimatedMetric
                        value={totals.estimatedCost}
                        locales="en-US"
                        format={{ useGrouping: false, maximumFractionDigits: 4 }}
                      />
                      {raw.slice(idx + marker.length)}
                    </>
                  );
                })()}
              </span>
              <span className="usage-billing-badge is-neutral">
                {t('usageBilling.legacyTokenTag')}
              </span>
              <span className="usage-cost-tag">{t('usagePanel.costNoteShort')}</span>
            </div>
          ) : null}
          <UsageBillingSummaryBlock
            t={t}
            billing={totals.billing}
            formatAmount={formatCost}
            showHeader
          />
        </div>
      ) : totals.estimatedCost !== undefined ? (
        <span className="usage-tile-cost">
          {(() => {
            const marker = '__AMT__';
            const raw = t('usagePanel.costEstimate', { amount: marker });
            const idx = raw.indexOf(marker);
            if (idx < 0)
              return t('usagePanel.costEstimate', { amount: formatCost(totals.estimatedCost) });
            return (
              <>
                {raw.slice(0, idx)}
                <AnimatedMetric
                  value={totals.estimatedCost}
                  locales="en-US"
                  format={{ useGrouping: false, maximumFractionDigits: 4 }}
                />
                {raw.slice(idx + marker.length)}
              </>
            );
          })()}
          <span className="usage-cost-tag">{t('usagePanel.costNoteShort')}</span>
        </span>
      ) : null}
      {partialKnown ? (
        <span className="usage-tile-partial" title={t('usagePanel.partialKnownTitle')}>
          {t('usagePanel.partialKnown')}
        </span>
      ) : null}
    </div>
  );
}

/** 失败行 error_kind 短徽标（title = 错误摘要）；成功行绿「成功」。
 * 配色对（success/diff-add-bg、error/error-bg）均为既有 chip 语汇。 */
function StatusCell({ t, row }: { t: Props['t']; row: UsageRecentCall }) {
  if (row.success) {
    return <span className="usage-status-chip is-ok">{t('usagePanel.statusOk')}</span>;
  }
  return (
    <span
      className="usage-status-chip is-fail"
      title={row.errorMessage ?? row.errorKind ?? undefined}
    >
      {row.errorKind ?? t('usagePanel.statusFailed')}
    </span>
  );
}

function openExternal(url: string): void {
  openExternalLink(url);
}

// ── 治理区：保留天数输入 ──

/** 保留天数可编辑输入。number = 键盘类（schema-driven-forms Pattern 2）——change 只进
 * 本地草稿，blur 才落盘（防逐键 IPC + 盘上中间值）；blur 语义 mirror setting 表单
 * FormNumberControl 纪律：空/非数 → 回存量显示不落盘；越界 → 钳到最近边界（带内
 * [7,730] 单源 = shared-contracts 常量）；聚焦期不回写外部值（回声抑制——保存后重拉
 * overview 回显的新值不覆盖用户草稿、回显写回也不再触发保存）。保存走
 * saveUsageRetentionDays（整对象单字段覆盖），成功后父层重拉 overview——「累计 =
 * 保留窗内」口径跟着新保留窗走，收紧时懒 prune 随读触发。 */
function RetentionField({
  t,
  value,
  onSaved,
}: {
  t: Props['t'];
  value: number;
  onSaved: () => void;
}) {
  const showToast = useToastStore((s) => s.showToast);
  const [draft, setDraft] = useState(String(value));
  const [saving, setSaving] = useState(false);
  const lastSyncedRef = useRef(value);
  const focusedRef = useRef(false);
  // CR-9（09-12 子5 CR 批）：prop 最新值 ref——保存失败回滚用 ref 值而非闭包值（await
  // 期间外部可能已重拉翻新 prop〔手动刷新等〕，闭包 value 是 stale，回滚会 clobber 新值）。
  const valueRef = useRef(value);
  valueRef.current = value;

  useEffect(() => {
    if (focusedRef.current) return;
    if (value !== lastSyncedRef.current) {
      lastSyncedRef.current = value;
      setDraft(String(value));
    }
  }, [value]);

  // 带内即时反馈（打字期可见，不打断输入）：空/非数 与 越界 各一句；归位/落盘后消失。
  const parsedDraft = draft.trim() === '' ? NaN : Number(draft);
  const warn = !Number.isFinite(parsedDraft)
    ? t('usagePanel.retentionInvalidWarn')
    : parsedDraft < USAGE_RETENTION_DAYS_MIN || parsedDraft > USAGE_RETENTION_DAYS_MAX
      ? t('usagePanel.retentionRangeWarn')
      : null;

  async function commit() {
    focusedRef.current = false;
    if (!Number.isFinite(parsedDraft)) {
      setDraft(String(value));
      return;
    }
    // 天数取整 + 带内钳制（钳制单源 clampUsageRetentionDays，与 shell 写侧同函数）。
    const next = clampUsageRetentionDays(Math.round(parsedDraft));
    setDraft(String(next));
    if (next === lastSyncedRef.current && value !== lastSyncedRef.current) {
      // 聚焦期用户未动而外部已翻新 → 收养外部值（防陈旧草稿 blur 反向覆盖回写）。
      lastSyncedRef.current = value;
      setDraft(String(value));
      return;
    }
    if (next === lastSyncedRef.current) return;
    lastSyncedRef.current = next;
    setSaving(true);
    const saved = await saveUsageRetentionDays(next);
    setSaving(false);
    if (saved === null) {
      showToast(t('usagePanel.retentionSaveFailed'), 'error');
      // CR-9：回滚读 ref 最新 prop（await 期间重拉翻新的值不被 stale 闭包 clobber）。
      lastSyncedRef.current = valueRef.current;
      setDraft(String(valueRef.current));
      return;
    }
    onSaved();
  }

  return (
    <>
      <span className="usage-retention-field">
        <label className="usage-retention-label" htmlFor="usage-retention-days-input">
          {t('usagePanel.retentionLabel')}
        </label>
        <Input
          id="usage-retention-days-input"
          type="number"
          className="usage-retention-input"
          min={USAGE_RETENTION_DAYS_MIN}
          max={USAGE_RETENTION_DAYS_MAX}
          step={1}
          value={draft}
          disabled={saving}
          onChange={(e) => setDraft(e.target.value)}
          onFocus={() => {
            focusedRef.current = true;
          }}
          onBlur={() => void commit()}
        />
        <span className="usage-retention-unit">{t('usagePanel.retentionUnit')}</span>
      </span>
      {warn !== null ? (
        <span className="usage-retention-warn" role="status">
          {warn}
        </span>
      ) : null}
    </>
  );
}

export function isEnhancedUsageTaskType(taskType: string | null): boolean {
  if (!taskType) return false;
  return (
    taskType.startsWith('enhanced-decision:') ||
    taskType.startsWith('enhanced-') ||
    taskType.startsWith('enhanced:') ||
    taskType.startsWith('tvd-') ||
    taskType === 'tvd'
  );
}

export type EnhancedVsRegularBucket = {
  calls: number;
  failedCalls: number;
  decisionCalls: number;
  totalTokens: number | null;
  billing: UsageBillingSummary;
};

export type EnhancedVsRegularUsageSummary = {
  enhanced: EnhancedVsRegularBucket;
  regular: EnhancedVsRegularBucket;
  totalCalls: number;
  totalReportedTokens: number;
};

function mergeRecentBilling(rows: readonly UsageRecentCall[]): UsageBillingSummary {
  const byKey = new Map<string, UsageCurrencyCost>();
  let unpricedCalls = 0;
  for (const row of rows) {
    if (row.billing) {
      const key = `${row.billing.currency}::${row.billing.usageMeasurement}`;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          ...row.billing,
          missingUnits: [...row.billing.missingUnits],
        });
      } else {
        const missingSet = new Set([...existing.missingUnits, ...row.billing.missingUnits]);
        byKey.set(key, {
          currency: existing.currency,
          usageMeasurement: existing.usageMeasurement,
          calls: existing.calls + row.billing.calls,
          knownSubtotal: existing.knownSubtotal + row.billing.knownSubtotal,
          complete: existing.complete && row.billing.complete,
          missingUnits: Array.from(missingSet),
        });
      }
    } else if (row.billableUsage !== undefined) {
      unpricedCalls += 1;
    }
  }
  const byCurrency = Array.from(byKey.values()).sort(
    (a, b) =>
      a.currency.localeCompare(b.currency) || a.usageMeasurement.localeCompare(b.usageMeasurement),
  );
  return { byCurrency, unpricedCalls };
}

export function aggregateEnhancedVsRegularUsage(
  overview: UsageOverview,
): EnhancedVsRegularUsageSummary {
  const enhancedRows = overview.byTask.filter((r) => isEnhancedUsageTaskType(r.taskType));
  const regularRows = overview.byTask.filter((r) => !isEnhancedUsageTaskType(r.taskType));

  const sumBucket = (rows: typeof overview.byTask) => {
    let calls = 0;
    let failedCalls = 0;
    let decisionCalls = 0;
    let reportedTokens = 0;
    let hasReported = false;
    for (const row of rows) {
      calls += row.calls;
      failedCalls += row.failedCalls;
      if (row.taskType?.startsWith('enhanced-decision:')) {
        decisionCalls += row.calls;
      }
      if (row.totalTokens !== null) {
        reportedTokens += row.totalTokens;
        hasReported = true;
      }
    }
    const totalTokens = calls === 0 ? 0 : hasReported ? reportedTokens : null;
    return { calls, failedCalls, decisionCalls, totalTokens };
  };

  const enhStats = sumBucket(enhancedRows);
  const regStats = sumBucket(regularRows);
  const recentEnhanced = overview.recent.filter((r) => isEnhancedUsageTaskType(r.taskType));
  const recentRegular = overview.recent.filter((r) => !isEnhancedUsageTaskType(r.taskType));

  const enhancedBilling = mergeRecentBilling(recentEnhanced);
  const regularBilling = mergeRecentBilling(recentRegular);

  return {
    enhanced: { ...enhStats, billing: enhancedBilling },
    regular: { ...regStats, billing: regularBilling },
    totalCalls: enhStats.calls + regStats.calls,
    totalReportedTokens: (enhStats.totalTokens ?? 0) + (regStats.totalTokens ?? 0),
  };
}

function EnhancedUsageComparisonSection({
  t,
  overview,
}: {
  t: Props['t'];
  overview: UsageOverview;
}) {
  const summary = useMemo(() => aggregateEnhancedVsRegularUsage(overview), [overview]);

  const pct = (part: number, whole: number): number =>
    whole > 0 ? Math.round((part / whole) * 100) : 0;

  const renderCard = (
    testId: string,
    titleKey: string,
    badgeColor: 'brand' | 'subtle',
    bucket: EnhancedVsRegularBucket,
  ) => {
    const callShare = pct(bucket.calls, summary.totalCalls);
    const tokenShare =
      bucket.totalTokens !== null ? pct(bucket.totalTokens, summary.totalReportedTokens) : null;
    const hasBilling = hasBillingSummary(bucket.billing);
    return (
      <div
        data-testid={testId}
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--space-xs)',
          padding: 'var(--space-md)',
          borderRadius: 'var(--radius-md)',
          border: '1px solid var(--border-subtle)',
          background: 'var(--surface-container-low)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 'var(--space-xs)',
            flexWrap: 'wrap',
          }}
        >
          <strong style={{ fontSize: 'var(--fontSizeBase300, 14px)' }}>{t(titleKey)}</strong>
          <Badge appearance="tint" color={badgeColor} size="small">
            {t('usagePanel.enhancedCompareCallsShare', { pct: callShare })}
          </Badge>
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'baseline',
            gap: 'var(--space-sm)',
            flexWrap: 'wrap',
          }}
        >
          <span style={{ fontSize: 'var(--fontSizeBase500, 20px)', fontWeight: 600 }}>
            {bucket.totalTokens === null
              ? t('usagePanel.tokensUnreported')
              : formatTokenCount(bucket.totalTokens)}
          </span>
          <span
            style={{ fontSize: 'var(--fontSizeBase200, 12px)', color: 'var(--on-surface-variant)' }}
          >
            {t('usagePanel.tokens')}
            {tokenShare !== null
              ? ` · ${t('usagePanel.enhancedCompareTokensShare', { pct: tokenShare })}`
              : ''}
          </span>
        </div>

        <span
          style={{ fontSize: 'var(--fontSizeBase200, 12px)', color: 'var(--on-surface-variant)' }}
        >
          {`${t('usagePanel.calls', { n: bucket.calls })} · ${t('usagePanel.failedCalls', { n: bucket.failedCalls })}`}
        </span>

        {bucket.decisionCalls > 0 ? (
          <span
            data-testid={`${testId}-decisions`}
            style={{ fontSize: 'var(--fontSizeBase200, 12px)', color: 'var(--on-surface-variant)' }}
          >
            {t('usagePanel.enhancedCompareDecisionSub', { calls: bucket.decisionCalls })}
          </span>
        ) : null}

        <div
          style={{
            marginTop: 'var(--space-xs)',
            paddingTop: 'var(--space-xs)',
            borderTop: '1px dashed var(--border-subtle)',
            fontSize: 'var(--fontSizeBase200, 12px)',
          }}
        >
          <div style={{ color: 'var(--on-surface-variant)', marginBottom: 'var(--space-xs)' }}>
            {t('usagePanel.enhancedCompareRecentCostLabel')}
          </div>
          {hasBilling ? (
            <UsageBillingSummaryBlock
              t={t}
              billing={bucket.billing}
              formatAmount={formatCost}
              compact
            />
          ) : (
            <span style={{ color: 'var(--on-surface-variant)' }}>
              {t('usagePanel.enhancedCompareNoCost')}
            </span>
          )}
        </div>
      </div>
    );
  };

  return (
    <section
      aria-label={t('usagePanel.enhancedCompareTitle')}
      data-testid="usage-enhanced-comparison"
    >
      <h3 className="settings-page-title">{t('usagePanel.enhancedCompareTitle')}</h3>
      <p className="usage-hint">{t('usagePanel.enhancedCompareDesc')}</p>
      {summary.enhanced.calls === 0 && !hasBillingSummary(summary.enhanced.billing) ? (
        <p className="usage-hint" data-testid="usage-enhanced-empty-note">
          {t('usagePanel.enhancedCompareNoEnhanced')}
        </p>
      ) : null}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
          gap: 'var(--space-sm)',
          marginTop: 'var(--space-xs)',
        }}
      >
        {renderCard(
          'usage-enhanced-card',
          'usagePanel.enhancedCompareEnhancedLabel',
          'brand',
          summary.enhanced,
        )}
        {renderCard(
          'usage-regular-card',
          'usagePanel.enhancedCompareRegularLabel',
          'subtle',
          summary.regular,
        )}
      </div>
      <p className="usage-hint">{t('usagePanel.enhancedCompareScopeNote')}</p>
    </section>
  );
}

// ── 页面 ──

export function UsageSettingsPage({ t }: Props) {
  const showToast = useToastStore((s) => s.showToast);
  const requestConfirm = useConfirmStore((s) => s.requestConfirm);
  const modelKeys = useAppStore((s) => s.modelConfig.keys);
  const [overview, setOverview] = useState<UsageOverview | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [clearing, setClearing] = useState(false);
  const load = useCallback(async () => {
    setRefreshing(true);
    const view = await fetchUsageOverview();
    if (view) {
      setOverview(view);
      setLoadFailed(false);
    } else {
      setLoadFailed(true);
    }
    setRefreshing(false);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  async function onClear() {
    const confirmed = await requestConfirm({
      title: t('usagePanel.clearConfirmTitle'),
      message: t('usagePanel.clearConfirmBody'),
      confirmLabel: t('usagePanel.clear'),
      variant: 'danger',
    });
    if (!confirmed) return;
    setClearing(true);
    const result = await clearUsage();
    setClearing(false);
    if (result?.ok) {
      showToast(t('usagePanel.clearDone', { n: result.deleted }), 'success');
      await load();
    } else {
      showToast(t('usagePanel.clearFailed'), 'error');
    }
  }

  if (loadFailed) {
    return (
      <div className="settings-page usage-settings-page">
        <SettingsPageHeader
          title={t('settings.usage')}
          description={t('usagePanel.pageSubtitle')}
        />
        <div className="usage-state-block" role="alert">
          <FluentIcon name="cloudOff" />
          <p className="usage-hint">{t('usagePanel.loadFailed')}</p>
          <Button type="button" className="usage-retry-button" onClick={() => void load()}>
            <FluentIcon name="refresh" />
            {t('usagePanel.refresh')}
          </Button>
        </div>
      </div>
    );
  }

  if (!overview) {
    return (
      <div className="settings-page usage-settings-page">
        <div className="usage-state-block">
          <Spinner size="tiny" />
          <p className="usage-hint">{t('usagePanel.loading')}</p>
        </div>
      </div>
    );
  }

  const isEmpty = overview.total.calls === 0;
  const showMonthBilling = hasBillingSummary(overview.month.billing);
  const showByModelBilling = overview.byModel.some((row) => hasBillingSummary(row.billing));
  const showRecentBilling = overview.recent.some(
    (row) => row.billing !== undefined || row.billableUsage !== undefined,
  );
  const hasAntigravityQuotaContext =
    modelKeys.some((key) => key.protocol === 'antigravity-cli') ||
    overview.byModel.some((row) => row.protocol === 'antigravity-cli') ||
    overview.recent.some((row) => row.protocol === 'antigravity-cli');

  return (
    <div className="settings-page usage-settings-page">
      <SettingsPageHeader
        title={t('settings.usage')}
        description={t('usagePanel.pageSubtitle')}
        actions={
          <Button
            type="button"
            appearance="secondary"
            icon={refreshing ? <Spinner size="tiny" /> : <FluentIcon name="refresh" />}
            onClick={() => void load()}
            disabled={refreshing}
          >
            {t('usagePanel.refresh')}
          </Button>
        }
      />

      {/* ① 聚合瓦片（CR-13：section 标签用中性「用量概览」——无本月新域计费时保持 3 窗不变） */}
      <section
        className={showMonthBilling ? 'usage-tiles usage-tiles--with-month' : 'usage-tiles'}
        aria-label={t('usagePanel.tilesSection')}
      >
        <UsageTile t={t} windowLabel={t('usagePanel.today')} totals={overview.today} />
        {/* 已批准方案 §7.16：部分可用合计标「已知用量」。窗口级 partial 信号仅 last7d
            可从 byModel 行推导（today/total/month 需契约扩展，超出 F3 边界）。 */}
        <UsageTile
          t={t}
          windowLabel={t('usagePanel.last7d')}
          totals={overview.last7d}
          partialKnown={
            overview.last7d.totalTokens !== null &&
            overview.byModel.some((row) => row.totalTokens === null)
          }
        />
        {showMonthBilling ? (
          <UsageTile t={t} windowLabel={t('usageBilling.monthWindow')} totals={overview.month} />
        ) : null}
        <UsageTile
          t={t}
          windowLabel={t('usagePanel.total')}
          totals={overview.total}
          windowNote={t('usagePanel.totalRetentionNote')}
        />
      </section>

      {isEmpty ? (
        <p className="usage-empty">
          {t('usagePanel.empty')}
          <FluentIcon name="dataUsage" />
        </p>
      ) : (
        <>
          {/* ② per-model 分解表（近 7 日；CR-3：(modelId, protocol) 折叠——同模型多键一行，
              键差异进 keyIds/title；CR-16：空窗显示空态提示，不渲染 header-only 空表） */}
          <section aria-label={t('usagePanel.byModel')}>
            <h3 className="settings-page-title">{t('usagePanel.byModel')}</h3>
            {overview.byModel.length === 0 ? (
              <p className="usage-hint">{t('usagePanel.recentEmpty')}</p>
            ) : (
              <>
                <div
                  className="usage-table-scroll"
                  role="region"
                  tabIndex={0}
                  aria-label={t('usagePanel.tableScrollByModel')}
                >
                  <table className="usage-table">
                    <thead>
                      <tr>
                        <th>{t('settings.modelName')}</th>
                        <th className="usage-table-num">{t('usagePanel.callsColumn')}</th>
                        <th className="usage-table-num">{t('usagePanel.input')}</th>
                        <th className="usage-table-num">{t('usagePanel.output')}</th>
                        <th className="usage-table-num">{t('usagePanel.thinking')}</th>
                        <th className="usage-table-num">{t('usagePanel.cacheRead')}</th>
                        <th className="usage-table-num">{t('usagePanel.tokens')}</th>
                        <th className="usage-table-num">
                          {t('usagePanel.costEstimateHeader')}
                          <span className="usage-cost-tag">{t('usagePanel.costNoteShort')}</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview.byModel.map((row) => (
                        <tr key={`${row.modelId}:${row.protocol}`}>
                          <td>
                            <span className="usage-model-cell">
                              <span
                                className="usage-model-id"
                                title={`${row.keyIds.join(' · ')} · ${row.modelId}`}
                              >
                                {row.modelId}
                              </span>
                              <span
                                className="usage-model-sub"
                                title={`${row.keyIds.join(' · ')} · ${protocolLabel(row.protocol, t)}`}
                              >
                                {`${
                                  row.keyIds.length === 1
                                    ? row.keyIds[0]
                                    : t('usagePanel.modelMultiKeys', { n: row.keyIds.length })
                                } · ${protocolLabel(row.protocol, t)}${row.failedCalls > 0 ? ` · ${t('usagePanel.failedCalls', { n: row.failedCalls })}` : ''}`}
                              </span>
                            </span>
                          </td>
                          <td className="usage-table-num">{formatTokenCount(row.calls)}</td>
                          <td className="usage-table-num">
                            <TokenCell t={t} value={row.inputTokens} />
                          </td>
                          <td className="usage-table-num">
                            <TokenCell t={t} value={row.outputTokens} />
                          </td>
                          <td className="usage-table-num">
                            <TokenCell t={t} value={row.thinkingTokens} />
                          </td>
                          <td className="usage-table-num">
                            <TokenCell t={t} value={row.cacheReadTokens} />
                          </td>
                          <td className="usage-table-num">
                            <TokenCell t={t} value={row.totalTokens} />
                          </td>
                          {hasBillingSummary(row.billing) ? (
                            <td className="usage-table-num usage-table-billing-cell">
                              <div className="usage-cell-billing-stack">
                                {row.estimatedCost !== undefined ? (
                                  <span className="usage-billing-legacy-inline">
                                    <span>
                                      {t('usageBilling.legacyRowEstimate', {
                                        amount: formatCost(row.estimatedCost),
                                      })}
                                    </span>
                                    <span className="usage-billing-badge is-neutral">
                                      {t('usageBilling.legacyTokenShort')}
                                    </span>
                                  </span>
                                ) : null}
                                <UsageBillingSummaryBlock
                                  t={t}
                                  billing={row.billing}
                                  formatAmount={formatCost}
                                  compact
                                />
                              </div>
                            </td>
                          ) : (
                            <td className="usage-table-num">
                              {row.estimatedCost !== undefined
                                ? formatCost(row.estimatedCost)
                                : null}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="usage-hint">{t('usagePanel.costNote')}</p>
                {showByModelBilling ? (
                  <p className="usage-hint">{t('usageBilling.costNote')}</p>
                ) : null}
              </>
            )}
          </section>

          {/* ③ 按档位分解（近 7 日；CR-16：空窗空态提示同 byModel） */}
          <section aria-label={t('usagePanel.byTask')}>
            <h3 className="settings-page-title">{t('usagePanel.byTask')}</h3>
            {overview.byTask.length === 0 ? (
              <p className="usage-hint">{t('usagePanel.recentEmpty')}</p>
            ) : (
              <div
                className="usage-table-scroll"
                role="region"
                tabIndex={0}
                aria-label={t('usagePanel.tableScrollByTask')}
              >
                <table className="usage-table">
                  <thead>
                    <tr>
                      <th>{t('usagePanel.taskColumn')}</th>
                      <th className="usage-table-num">{t('usagePanel.callsColumn')}</th>
                      <th className="usage-table-num">{t('usagePanel.tokens')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overview.byTask.map((row, i) => (
                      <tr key={row.taskType ?? `__unlabeled_${i}`}>
                        <td>
                          <TaskTypeCell t={t} taskType={row.taskType} />
                        </td>
                        <td className="usage-table-num">{formatTokenCount(row.calls)}</td>
                        <td className="usage-table-num">
                          <TokenCell t={t} value={row.totalTokens} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* ③′ 增强生成（含 enhanced-decision:*）vs 常规生成聚合对比（P2-6） */}
          <EnhancedUsageComparisonSection t={t} overview={overview} />

          {/* ④ 最近调用列表（20 条；sessionKey 进 title 不占列；CR-4：tokens 细分四列
              ——NULL cell「—」与 byModel 表头同族，行级未上报形态） */}
          <section aria-label={t('usagePanel.recent')}>
            <h3 className="settings-page-title">{t('usagePanel.recent')}</h3>
            {overview.recent.length === 0 ? (
              <p className="usage-hint">{t('usagePanel.recentEmpty')}</p>
            ) : (
              <div
                className="usage-table-scroll"
                role="region"
                tabIndex={0}
                aria-label={t('usagePanel.tableScrollRecent')}
              >
                <table className="usage-table">
                  <thead>
                    <tr>
                      <th>{t('usagePanel.timeColumn')}</th>
                      <th>{t('usagePanel.protocolColumn')}</th>
                      <th>{t('settings.modelName')}</th>
                      <th>{t('usagePanel.taskColumn')}</th>
                      <th className="usage-table-num">{t('usagePanel.input')}</th>
                      <th className="usage-table-num">{t('usagePanel.output')}</th>
                      <th className="usage-table-num">{t('usagePanel.thinking')}</th>
                      <th className="usage-table-num">{t('usagePanel.cacheRead')}</th>
                      <th className="usage-table-num">{t('usagePanel.tokens')}</th>
                      {showRecentBilling ? (
                        <th className="usage-table-num">{t('usageBilling.recentCostColumn')}</th>
                      ) : null}
                      <th className="usage-table-num">{t('usagePanel.latency')}</th>
                      <th>{t('usagePanel.statusColumn')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overview.recent.map((row) => {
                      const nonTokenUnits = formatNonTokenBillableUnits(row.billableUsage, t);
                      return (
                        <tr key={row.id}>
                          <td className="usage-table-time" title={new Date(row.ts).toISOString()}>
                            {formatTime(row.ts)}
                          </td>
                          <td>{protocolLabel(row.protocol, t)}</td>
                          <td>
                            <span
                              className="usage-model-provider"
                              title={
                                row.sessionKey ? `${row.keyId} · ${row.sessionKey}` : row.keyId
                              }
                            >
                              {providerNameForKeyId(modelKeys, row.keyId)}
                            </span>
                            <span className="usage-model-sub usage-model-id">{row.modelId}</span>
                            {/* C3.1 M3：生图张数（有值才显示——非生图行 NULL 不渲染；
                              token 列该行如实全「—」，张数是唯一量纲）。 */}
                            {row.imageCount !== null ? (
                              <span className="usage-model-sub">
                                {t('usagePanel.imageCount', { n: row.imageCount })}
                              </span>
                            ) : null}
                            {nonTokenUnits !== null ? (
                              <span className="usage-model-sub usage-model-units">
                                {nonTokenUnits}
                              </span>
                            ) : null}
                          </td>
                          <td>
                            <TaskTypeCell t={t} taskType={row.taskType} />
                          </td>
                          <td className="usage-table-num">
                            <TokenCell t={t} value={row.inputTokens} />
                          </td>
                          <td className="usage-table-num">
                            <TokenCell t={t} value={row.outputTokens} />
                          </td>
                          <td className="usage-table-num">
                            <TokenCell t={t} value={row.thinkingTokens} />
                          </td>
                          <td className="usage-table-num">
                            <TokenCell t={t} value={row.cacheReadTokens} />
                          </td>
                          <td className="usage-table-num">
                            <TokenCell t={t} value={row.totalTokens} />
                          </td>
                          {showRecentBilling ? (
                            <td className="usage-table-num usage-table-billing-cell">
                              {row.billing !== undefined ? (
                                <UsageCurrencyCostItem
                                  t={t}
                                  cost={row.billing}
                                  formatAmount={formatCost}
                                  showCalls={false}
                                  compact
                                />
                              ) : row.billableUsage !== undefined ? (
                                <span className="usage-billing-unpriced">
                                  {t('usageBilling.recentUnpriced')}
                                </span>
                              ) : null}
                            </td>
                          ) : null}
                          <td className="usage-table-num">
                            {formatLatency(row.latencyMs)}
                            {row.stream && row.firstDeltaMs !== null
                              ? ` · ${t('usagePanel.firstDelta', { ms: formatLatency(row.firstDeltaMs) })}`
                              : ''}
                          </td>
                          <td>
                            <StatusCell t={t} row={row} />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      {/* ⑤ 治理区：保留天数（可编辑 blur 落盘，保存后重拉 overview——懒 prune 随读
          触发，「累计 = 保留窗内」跟着新值走）+ 清空。 */}
      <section aria-label={t('usagePanel.retention')}>
        <h3 className="settings-page-title">{t('usagePanel.retention')}</h3>
        <div className="usage-governance-row">
          <div className="usage-governance-info">
            <RetentionField t={t} value={overview.retentionDays} onSaved={() => void load()} />
            <span className="usage-hint">{t('usagePanel.retentionHint')}</span>
          </div>
          <DangerButton
            type="button"
            className="usage-clear-button"
            onClick={() => void onClear()}
            disabled={clearing}
          >
            <FluentIcon name="delete" />
            {t('usagePanel.clear')}
          </DangerButton>
        </div>
      </section>

      {/* ⑥ 配额外链组（仅实际配置或使用过 Antigravity CLI 时展示，不向无关用户强推 Google One 外链） */}
      {hasAntigravityQuotaContext ? (
        <section className="usage-links" aria-label={t('usagePanel.linksTitle')}>
          <h3 className="settings-page-title">{t('usagePanel.linksTitle')}</h3>
          <div className="usage-link-row">
            <Button
              type="button"
              className="usage-link-button"
              onClick={() => openExternal(GOOGLE_ONE_AI_ACTIVITY_URL)}
            >
              <FluentIcon name="openInNew" />
              {t('usagePanel.linkCredits')}
            </Button>
            <span className="usage-link-note">{t('usagePanel.linkCreditsNote')}</span>
          </div>
          <div className="usage-link-row">
            <Button
              type="button"
              className="usage-link-button"
              onClick={() => openExternal(AGY_USAGE_GUIDE_URL)}
            >
              <FluentIcon name="openInNew" />
              {t('usagePanel.linkUsageGuide')}
            </Button>
            <span className="usage-link-note">{t('usagePanel.linkUsageGuideNote')}</span>
          </div>
          <div className="usage-link-row">
            <Button
              type="button"
              className="usage-link-button"
              onClick={() => openExternal(GEMINI_SETTINGS_URL)}
            >
              <FluentIcon name="openInNew" />
              {t('usagePanel.linkGemini')}
            </Button>
            <span className="usage-link-note">{t('usagePanel.linkGeminiNote')}</span>
          </div>
        </section>
      ) : null}

      {/* ⑦ ToS 风险备注行（共享组件；文案单源 = settings.cliTosRiskNote） */}
      <AgyTosRiskNote t={t} />
    </div>
  );
}
