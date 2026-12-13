/**
 * 09-12 子5（应用内用量面板）：i18n 真实 yaml 装配断言（design §5 键清单）。
 *
 * 用 `translate` 通道（真实装配 i18n/<locale>/*.yaml，非 mock t）断言 zh/en 双语
 * 全键在位——键缺失时 translate 回落键名本身，断言「≠ 键名」即装配守门。另断言
 * zh/en 键集对齐（单侧漏键 = 漂移）。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { translate } from '../src/shared/i18n/useI18n';
import { loadYamlDocument } from '../src/shared/utils/yaml';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));

function collectLeafKeys(node: unknown, prefix = ''): string[] {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return prefix ? [prefix] : [];
  }
  const keys: string[] = [];
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    keys.push(...collectLeafKeys(v, next));
  }
  return keys.sort();
}

/** design §5 键清单（nav 键 + usagePanel.* 全套 + R6 两键 + 实施补列的表头键）。 */
const USAGE_PANEL_KEYS = [
  'pageSubtitle',
  'today',
  'last7d',
  'total',
  'totalRetentionNote',
  'tilesSection',
  'modelMultiKeys',
  'calls',
  'failedCalls',
  'callsColumn',
  'tokens',
  'input',
  'output',
  'thinking',
  'cacheRead',
  'tokensUnreported',
  'costEstimate',
  'costEstimateHeader',
  'costNoteShort',
  'costNote',
  'byModel',
  'byTask',
  'taskColumn',
  'taskUnlabeled',
  'recent',
  'recentEmpty',
  'timeColumn',
  'protocolColumn',
  'latency',
  'firstDelta',
  'imageCount',
  'statusColumn',
  'statusOk',
  'statusFailed',
  'retention',
  'retentionLabel',
  'retentionUnit',
  'retentionRangeWarn',
  'retentionInvalidWarn',
  'retentionSaveFailed',
  'retentionHint',
  'clear',
  'clearConfirmTitle',
  'clearConfirmBody',
  'clearDone',
  'clearFailed',
  'loading',
  'loadFailed',
  'empty',
  'refresh',
  'linksTitle',
  'linkCredits',
  'linkCreditsNote',
  'linkUsageGuide',
  'linkUsageGuideNote',
  'linkGemini',
  'linkGeminiNote',
  'contextBarLabel',
  'contextBarEstimated',
] as const;

describe('usagePanel i18n 装配（真实 yaml，translate 通道）', () => {
  it('nav 键 settings.usage 双语在位', () => {
    expect(translate('zh-CN', 'settings.usage')).toBe('用量');
    expect(translate('en-US', 'settings.usage')).toBe('Usage');
  });

  it.each(USAGE_PANEL_KEYS)('usagePanel.%s zh/en 双语在位（回落键名 = 缺键）', (key) => {
    const fullKey = `usagePanel.${key}`;
    expect(translate('zh-CN', fullKey), `zh-CN 缺键 ${fullKey}`).not.toBe(fullKey);
    expect(translate('en-US', fullKey), `en-US 缺键 ${fullKey}`).not.toBe(fullKey);
  });

  it('插值键带 {n}/{amount}/{ms} 占位（变量不被吞）', () => {
    expect(translate('zh-CN', 'usagePanel.calls', { n: 3 })).toContain('3');
    expect(translate('zh-CN', 'usagePanel.costEstimate', { amount: '1.5' })).toContain('1.5');
    expect(translate('zh-CN', 'usagePanel.firstDelta', { ms: '320ms' })).toContain('320ms');
    expect(translate('en-US', 'usagePanel.failedCalls', { n: 2 })).toContain('2');
  });

  it('外链标注如实：Gemini 不含 Antigravity / 5h 周窗无网页通道（zh 关键词）', () => {
    expect(translate('zh-CN', 'usagePanel.linkGeminiNote')).toContain('Antigravity');
    expect(translate('zh-CN', 'usagePanel.linkUsageGuideNote')).toContain('/usage');
    expect(translate('zh-CN', 'usagePanel.costNote')).toContain('仅供参考');
  });

  it('ToS 共享文案键（子1 落地单源）双语在位', () => {
    expect(translate('zh-CN', 'settings.cliTosRiskNote')).not.toBe('settings.cliTosRiskNote');
    expect(translate('en-US', 'settings.cliTosRiskNote')).not.toBe('settings.cliTosRiskNote');
  });
});

const USAGE_BILLING_KEYS = [
  'monthWindow',
  'sectionTitle',
  'priceDerivedTag',
  'sectionTooltip',
  'legacyTokenTag',
  'legacyTokenShort',
  'legacyRowEstimate',
  'measurementActual',
  'measurementActualTooltip',
  'measurementEstimated',
  'measurementEstimatedTooltip',
  'measurementUnknown',
  'measurementUnknownTooltip',
  'completeEstimate',
  'partialSubtotal',
  'partialSubtotalTooltip',
  'callsSuffix',
  'missingUnitsBadge',
  'listSeparator',
  'unpricedCallsOnly',
  'unpricedCallsAdditional',
  'recentCostColumn',
  'recentUnpriced',
  'budgetIsolationNote',
  'costNote',
  'units.input-tokens',
  'units.output-tokens',
  'units.thinking-tokens',
  'units.cached-input-tokens',
  'units.requests',
  'units.decisions',
  'unitCounts.requests',
  'unitCounts.decisions',
  'taskTypes.content-rating',
  'taskTypes.goal-validation',
  'taskTypes.assertion-check',
] as const;

describe('usageBilling i18n 装配（独立命名空间 zh-CN / en-US 对称与占位符守门）', () => {
  it('zh-CN 与 en-US usageBilling.yaml 叶子键集严格对齐（防单侧漏键借 en-US 回退假绿）', () => {
    const zhRaw = readFileSync(resolve(TEST_DIR, '../src/shared/i18n/zh-CN/settings.yaml'), 'utf8');
    const enRaw = readFileSync(resolve(TEST_DIR, '../src/shared/i18n/en-US/settings.yaml'), 'utf8');
    const zhDoc = loadYamlDocument(zhRaw) as { usageBilling?: Record<string, unknown> };
    const enDoc = loadYamlDocument(enRaw) as { usageBilling?: Record<string, unknown> };
    const zhKeys = collectLeafKeys({ usageBilling: zhDoc.usageBilling ?? {} });
    const enKeys = collectLeafKeys({ usageBilling: enDoc.usageBilling ?? {} });
    expect(zhKeys).toEqual(enKeys);
    expect(zhKeys).toEqual(USAGE_BILLING_KEYS.map((k) => `usageBilling.${k}`).sort());
  });

  it.each(USAGE_BILLING_KEYS)('usageBilling.%s zh/en 真实 translate 可达', (key) => {
    const fullKey = `usageBilling.${key}`;
    expect(translate('zh-CN', fullKey), `zh-CN 缺键 ${fullKey}`).not.toBe(fullKey);
    expect(translate('en-US', fullKey), `en-US 缺键 ${fullKey}`).not.toBe(fullKey);
  });

  it('usageBilling 插值占位与语义守卫（配置单价推算 ≠ 账单实扣 / 已知小计 / 数量未报）', () => {
    expect(
      translate('zh-CN', 'usageBilling.completeEstimate', { currency: 'EUR', amount: '0.42' }),
    ).toBe('EUR ≈ 0.42');
    expect(
      translate('en-US', 'usageBilling.completeEstimate', { currency: 'EUR', amount: '0.42' }),
    ).toBe('EUR ≈ 0.42');
    expect(
      translate('zh-CN', 'usageBilling.partialSubtotal', { currency: 'USD', amount: '0.15' }),
    ).toBe('USD 已知小计 ≈ 0.15');
    expect(
      translate('en-US', 'usageBilling.partialSubtotal', { currency: 'USD', amount: '0.15' }),
    ).toBe('USD known subtotal ≈ 0.15');
    expect(translate('zh-CN', 'usageBilling.callsSuffix', { n: '12' })).toContain('12');
    expect(translate('en-US', 'usageBilling.callsSuffix', { n: '12' })).toContain('12');
    expect(translate('zh-CN', 'usageBilling.missingUnitsBadge', { units: '请求数、判定数' })).toBe(
      '缺：请求数、判定数',
    );
    expect(
      translate('en-US', 'usageBilling.missingUnitsBadge', { units: 'requests, decisions' }),
    ).toBe('Missing: requests, decisions');
    expect(translate('zh-CN', 'usageBilling.unitCounts.requests', { count: '2' })).toBe('请求 ×2');
    expect(translate('en-US', 'usageBilling.unitCounts.decisions', { count: '3' })).toBe('dec ×3');
    expect(translate('zh-CN', 'usageBilling.unpricedCallsOnly', { n: '4' })).toContain('4');
    expect(translate('zh-CN', 'usageBilling.unpricedCallsAdditional', { n: '5' })).toContain('5');
    expect(translate('zh-CN', 'usageBilling.sectionTooltip')).toContain('不代表服务商账单实扣');
    expect(translate('en-US', 'usageBilling.sectionTooltip')).toContain('never actual vendor');
  });
});
