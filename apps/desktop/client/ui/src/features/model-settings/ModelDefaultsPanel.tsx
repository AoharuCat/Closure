import { Button, FluentIcon, Input, Select, Textarea } from '../../shared/components/fluent';
import { useEffect, useId, useState, type ChangeEvent } from 'react';
import {
  resolveModelInfo,
  MODEL_DEFAULT_RANGES,
  usagePriceComponentSchema,
  type UsagePriceComponent,
} from '@closure/shared-contracts';
import { SettingsExpander } from '../../shared/components/settings/SettingsCard';
import { PRICING_UNIT_LABEL_KEYS } from './providerLabels';
import { formatParamRangeLabel } from './utils';
import type { KeyDraftModel, KeyDraftModelDefaults } from './utils';

type Props = {
  model: KeyDraftModel;
  /** CLI sampling/extraBody remain unavailable; output control follows actual model capability. */
  isCli: boolean;
  isDecision?: boolean;
  cliOutputLimitSupported?: boolean;
  onChange: (values: Partial<KeyDraftModel>) => void;
  /** t 支持原生 {var} 插值（useI18n 同签名）。 */
  t: (key: string, vars?: Record<string, string | number>) => string;
};

type FieldProps = {
  label: string;
  value: string;
  placeholder?: string;
  inputMode: 'decimal' | 'numeric';
  disabled?: boolean;
  onChange: (event: ChangeEvent<HTMLInputElement>) => void;
};

const NON_NEGATIVE_DECIMAL = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

function parseComponentNumber(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed || !NON_NEGATIVE_DECIMAL.test(trimmed)) return Number.NaN;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/** 参数网格里的一格：标签在上、输入框在下（`<label htmlFor>` 让输入框以标签命名）。 */
function ParamField({ label, value, placeholder, inputMode, disabled, onChange }: FieldProps) {
  const id = useId();
  return (
    <div className="provider-param-field">
      <label className="provider-param-label" htmlFor={id}>
        {label}
      </label>
      <Input
        id={id}
        className="provider-param-input"
        inputMode={inputMode}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={onChange}
      />
    </div>
  );
}

/**
 * 模型条目的参数区（模型卡展开后显示；W9 design §14.2，承接 09-12 子3「常用直出 + 高级
 * 折叠」）：常用 = 随机性 + 三种单价（或多量纲组合计费）；「高级」可展开 = Top P / 双惩罚 /
 * 上下文窗口 / 输出上限 / 附加请求体。专用判定模型（capability: 'decision'）仅保留图片能力声明、
 * 上下文窗口与计费，不暴露不适用的采样控制和 extraBody。
 *
 * 文件名保留 `*Panel.tsx`：它是设置卡片内的子区块，不是独立面板（designSystemGuards
 * 的 PanelShell 豁免登记在该文件名上）。
 */
export function ModelDefaultsPanel({
  model,
  isCli,
  isDecision = false,
  cliOutputLimitSupported = false,
  onChange,
  t,
}: Props) {
  const extraBodyId = useId();
  const visionId = useId();
  const visionHintId = useId();
  const pricingModeId = useId();
  const currencyId = useId();
  const componentBaseId = useId();
  const decisionModel = isDecision || model.capability === 'decision';
  const limits = isCli ? undefined : resolveModelInfo(model.id).limits;
  const windowPlaceholder = limits?.contextWindow
    ? t('settings.registryValuePlaceholder', { value: limits.contextWindow })
    : '';
  const outputPlaceholder = limits?.maxOutputTokens
    ? t('settings.registryValuePlaceholder', { value: limits.maxOutputTokens })
    : '';
  // CR-15：range 占位从域常量派生（formatParamRangeLabel——单一真相源随 zod 域联动）。
  const temperaturePlaceholder = formatParamRangeLabel(MODEL_DEFAULT_RANGES.temperature);
  const topPPlaceholder = formatParamRangeLabel(MODEL_DEFAULT_RANGES.topP);
  const penaltyPlaceholder = formatParamRangeLabel(MODEL_DEFAULT_RANGES.frequencyPenalty);

  // 组合计费数值输入的本行文本缓冲，确保键入 "0." / "0.05" 不被 Number() 截断小数点，
  // 同时让空白/非法字符串写入 Number.NaN 触发 isKeyDirty 与 findKeyDraftIssue 拦截。
  const [componentTexts, setComponentTexts] = useState<
    Record<string, { per: string; amount: string }>
  >({});
  useEffect(() => {
    if (!model.pricing.components) {
      setComponentTexts({});
      return;
    }
    setComponentTexts((prev) => {
      let changed = false;
      const next: Record<string, { per: string; amount: string }> = {};
      for (const comp of model.pricing.components ?? []) {
        const existing = prev[comp.unit];
        const perStr = Number.isFinite(comp.per)
          ? existing && parseComponentNumber(existing.per) === comp.per
            ? existing.per
            : String(comp.per)
          : (existing?.per ?? '');
        const amountStr = Number.isFinite(comp.amount)
          ? existing && parseComponentNumber(existing.amount) === comp.amount
            ? existing.amount
            : String(comp.amount)
          : (existing?.amount ?? '');
        next[comp.unit] = { per: perStr, amount: amountStr };
        if (!existing || existing.per !== perStr || existing.amount !== amountStr) {
          changed = true;
        }
      }
      if (Object.keys(prev).length !== Object.keys(next).length) changed = true;
      return changed ? next : prev;
    });
  }, [model.pricing.components]);

  const setDefault =
    (field: Exclude<keyof KeyDraftModelDefaults, 'vision'>) =>
    (e: { target: { value: string } }) => {
      if (isCli && field === 'maxOutputTokens' && !cliOutputLimitSupported && e.target.value.trim())
        return;
      onChange({ defaults: { ...model.defaults, [field]: e.target.value } });
    };
  const setLegacyPricing =
    (field: 'inputPerMillion' | 'outputPerMillion' | 'cachedInputPerMillion') =>
    (e: { target: { value: string } }) =>
      onChange({
        pricing: {
          inputPerMillion:
            field === 'inputPerMillion' ? e.target.value : model.pricing.inputPerMillion,
          outputPerMillion:
            field === 'outputPerMillion' ? e.target.value : model.pricing.outputPerMillion,
          cachedInputPerMillion:
            field === 'cachedInputPerMillion'
              ? e.target.value
              : model.pricing.cachedInputPerMillion,
        },
      });

  const visionControl = (
    <div className="provider-param-field">
      <label className="provider-param-label" htmlFor={visionId}>
        {t('settings.modelVisionDeclaration')}
      </label>
      <Select
        id={visionId}
        aria-describedby={visionHintId}
        value={model.defaults.vision ?? ''}
        onChange={(event) => {
          const value = event.target.value;
          if (value === '' || value === 'true' || value === 'false')
            onChange({ defaults: { ...model.defaults, vision: value } });
        }}
      >
        <option value="">{t('settings.modelVisionAutomatic')}</option>
        <option value="true">{t('settings.modelVisionSupported')}</option>
        <option value="false">{t('settings.modelVisionUnsupported')}</option>
      </Select>
      <span id={visionHintId} className="provider-param-hint">
        {t(decisionModel ? 'settings.decisionVisionHint' : 'settings.modelVisionDeclarationHint')}
      </span>
    </div>
  );

  if (isCli) {
    return (
      <div
        className="model-defaults-panel"
        role="group"
        aria-label={t('settings.modelDefaultsSection')}
      >
        <div className="provider-param-grid">
          {visionControl}
          <ParamField
            label={t('settings.modelContextWindow')}
            inputMode="numeric"
            value={model.defaults.contextWindow}
            placeholder={windowPlaceholder}
            onChange={setDefault('contextWindow')}
          />
          {cliOutputLimitSupported || model.defaults.maxOutputTokens.trim() ? (
            <ParamField
              label={t('settings.modelMaxOutputTokens')}
              inputMode="numeric"
              value={model.defaults.maxOutputTokens}
              disabled={!cliOutputLimitSupported}
              onChange={setDefault('maxOutputTokens')}
            />
          ) : null}
        </div>
        <p className="provider-param-hint">
          {t(
            cliOutputLimitSupported
              ? 'settings.cliPerRequestOutputLimitHint'
              : 'settings.cliOutputLimitUnavailable',
          )}
        </p>
        {!cliOutputLimitSupported && model.defaults.maxOutputTokens.trim() ? (
          <>
            <p className="provider-param-hint">
              {t('settings.cliOutputLimitNeedsSupport', { model: model.id })}
            </p>
            <Button
              appearance="subtle"
              size="small"
              onClick={() => onChange({ defaults: { ...model.defaults, maxOutputTokens: '' } })}
            >
              {t('settings.cliClearOutputLimit')}
            </Button>
          </>
        ) : null}
      </div>
    );
  }

  const isComponentPricing = model.pricing.components !== undefined;
  const unitOptions = usagePriceComponentSchema.shape.unit.options;
  const components = model.pricing.components ?? [];
  const usedUnits = new Set(components.map((c) => c.unit));
  const nextUnusedUnit = unitOptions.find((u) => !usedUnits.has(u));

  const handlePricingModeChange = (mode: string) => {
    if (mode === 'components' && !isComponentPricing) {
      const seedUnit: UsagePriceComponent['unit'] = decisionModel ? 'decisions' : 'input-tokens';
      const seedPer = seedUnit === 'decisions' ? 1 : 1_000_000;
      onChange({
        pricing: {
          inputPerMillion: '',
          outputPerMillion: '',
          cachedInputPerMillion: '',
          currency: model.pricing.currency?.trim() || 'USD',
          components: [{ unit: seedUnit, per: seedPer, amount: 0 }],
        },
      });
    } else if (mode === 'legacy' && isComponentPricing) {
      onChange({
        pricing: {
          inputPerMillion: '',
          outputPerMillion: '',
          cachedInputPerMillion: '',
        },
      });
    }
  };

  const handleComponentUnitChange = (index: number, rawUnit: string) => {
    const parsed = usagePriceComponentSchema.shape.unit.safeParse(rawUnit);
    if (!parsed.success) return;
    const prevComp = components[index];
    if (!prevComp || prevComp.unit === parsed.data) return;
    if (components.some((c, i) => i !== index && c.unit === parsed.data)) return;
    const nextComponents = components.map((c, i) =>
      i === index ? { ...c, unit: parsed.data } : c,
    );
    setComponentTexts((prev) => {
      const existing = prev[prevComp.unit];
      if (!existing) return prev;
      const next = { ...prev, [parsed.data]: existing };
      delete next[prevComp.unit];
      return next;
    });
    onChange({ pricing: { ...model.pricing, components: nextComponents } });
  };

  const handleComponentNumberChange = (index: number, field: 'per' | 'amount', raw: string) => {
    const comp = components[index];
    if (!comp) return;
    const currentTexts = componentTexts[comp.unit] ?? {
      per: Number.isFinite(comp.per) ? String(comp.per) : '',
      amount: Number.isFinite(comp.amount) ? String(comp.amount) : '',
    };
    setComponentTexts((prev) => ({
      ...prev,
      [comp.unit]: { ...currentTexts, [field]: raw },
    }));
    const numeric = parseComponentNumber(raw);
    const nextComponents = components.map((c, i) => (i === index ? { ...c, [field]: numeric } : c));
    onChange({ pricing: { ...model.pricing, components: nextComponents } });
  };

  const handleAddComponent = () => {
    if (!nextUnusedUnit) return;
    const defaultPer =
      nextUnusedUnit === 'decisions' || nextUnusedUnit === 'requests' ? 1 : 1_000_000;
    onChange({
      pricing: {
        ...model.pricing,
        components: [...components, { unit: nextUnusedUnit, per: defaultPer, amount: 0 }],
      },
    });
  };

  const handleRemoveComponent = (index: number) => {
    if (components.length <= 1) return;
    const removed = components[index];
    const nextComponents = components.filter((_, i) => i !== index);
    if (removed) {
      setComponentTexts((prev) => {
        if (!(removed.unit in prev)) return prev;
        const next = { ...prev };
        delete next[removed.unit];
        return next;
      });
    }
    onChange({ pricing: { ...model.pricing, components: nextComponents } });
  };

  const pricingSection = (
    <>
      <div className="provider-param-field">
        <label className="provider-param-label" htmlFor={pricingModeId}>
          {t('settings.pricingMode')}
        </label>
        <Select
          id={pricingModeId}
          value={isComponentPricing ? 'components' : 'legacy'}
          onChange={(e) => handlePricingModeChange(e.target.value)}
        >
          <option value="legacy">{t('settings.pricingModeLegacy')}</option>
          <option value="components">{t('settings.pricingModeComponents')}</option>
        </Select>
      </div>

      {!isComponentPricing ? (
        <>
          <ParamField
            label={t('settings.pricingInput')}
            inputMode="decimal"
            value={model.pricing.inputPerMillion}
            placeholder="0.00"
            onChange={setLegacyPricing('inputPerMillion')}
          />
          <ParamField
            label={t('settings.pricingOutput')}
            inputMode="decimal"
            value={model.pricing.outputPerMillion}
            placeholder="0.00"
            onChange={setLegacyPricing('outputPerMillion')}
          />
          <ParamField
            label={t('settings.pricingCachedInput')}
            inputMode="decimal"
            value={model.pricing.cachedInputPerMillion}
            placeholder="0.00"
            onChange={setLegacyPricing('cachedInputPerMillion')}
          />
        </>
      ) : (
        <div className="provider-param-field provider-param-field--wide provider-pricing-block">
          <div className="provider-pricing-currency-row">
            <label className="provider-param-label" htmlFor={currencyId}>
              {t('settings.pricingCurrency')}
            </label>
            <div className="provider-pricing-currency-inline">
              <Input
                id={currencyId}
                className="provider-param-input provider-currency-input"
                maxLength={3}
                value={model.pricing.currency ?? ''}
                placeholder="USD"
                onChange={(e) =>
                  onChange({
                    pricing: { ...model.pricing, currency: e.target.value.toUpperCase() },
                  })
                }
              />
              <span className="provider-param-hint">{t('settings.pricingCurrencyHint')}</span>
            </div>
          </div>

          <div className="provider-headers provider-pricing-components">
            <span className="provider-headers__title">
              {t('settings.pricingComponentsSection')}
            </span>
            {components.map((comp, index) => {
              const rowUnitId = `${componentBaseId}-unit-${comp.unit}`;
              const rowPerId = `${componentBaseId}-per-${comp.unit}`;
              const rowAmountId = `${componentBaseId}-amount-${comp.unit}`;
              const labelClass =
                index === 0
                  ? 'provider-param-label'
                  : 'provider-param-label provider-pricing-repeat-label';
              const texts = componentTexts[comp.unit];
              const perText = texts?.per ?? (Number.isFinite(comp.per) ? String(comp.per) : '');
              const amountText =
                texts?.amount ?? (Number.isFinite(comp.amount) ? String(comp.amount) : '');
              return (
                <div key={comp.unit} className="provider-pricing-row">
                  <div className="provider-param-field">
                    <label className={labelClass} htmlFor={rowUnitId}>
                      {t('settings.pricingComponentUnit')}
                    </label>
                    <Select
                      id={rowUnitId}
                      value={comp.unit}
                      onChange={(e) => handleComponentUnitChange(index, e.target.value)}
                    >
                      {unitOptions.map((u) => (
                        <option key={u} value={u} disabled={u !== comp.unit && usedUnits.has(u)}>
                          {t(PRICING_UNIT_LABEL_KEYS[u])}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <div className="provider-param-field">
                    <label className={labelClass} htmlFor={rowPerId}>
                      {t('settings.pricingComponentPer')}
                    </label>
                    <Input
                      id={rowPerId}
                      className="provider-param-input"
                      inputMode="decimal"
                      value={perText}
                      placeholder="1000000"
                      onChange={(e) => handleComponentNumberChange(index, 'per', e.target.value)}
                    />
                  </div>
                  <div className="provider-param-field">
                    <label className={labelClass} htmlFor={rowAmountId}>
                      {t('settings.pricingComponentAmount')}
                    </label>
                    <Input
                      id={rowAmountId}
                      className="provider-param-input"
                      inputMode="decimal"
                      value={amountText}
                      placeholder="0.00"
                      onChange={(e) => handleComponentNumberChange(index, 'amount', e.target.value)}
                    />
                  </div>
                  <div className="provider-param-field provider-param-field--action">
                    <Button
                      type="button"
                      appearance="subtle"
                      icon={<FluentIcon name="delete" />}
                      disabled={components.length <= 1}
                      onClick={() => handleRemoveComponent(index)}
                      aria-label={t('settings.pricingComponentRemove')}
                      title={t('settings.pricingComponentRemove')}
                    />
                  </div>
                </div>
              );
            })}
            <div className="provider-headers__actions">
              <Button
                type="button"
                appearance="secondary"
                size="small"
                icon={<FluentIcon name="add" />}
                disabled={!nextUnusedUnit}
                onClick={handleAddComponent}
              >
                {t('settings.pricingComponentAdd')}
              </Button>
            </div>
            <span className="provider-headers__hint">{t('settings.pricingComponentsHint')}</span>
          </div>
        </div>
      )}
    </>
  );

  if (decisionModel) {
    return (
      <div
        className="model-defaults-panel"
        role="group"
        aria-label={t('settings.modelDefaultsSection')}
      >
        <div className="provider-param-grid">
          {visionControl}
          <ParamField
            label={t('settings.modelContextWindow')}
            inputMode="numeric"
            value={model.defaults.contextWindow}
            placeholder={windowPlaceholder}
            onChange={setDefault('contextWindow')}
          />
          {pricingSection}
        </div>
      </div>
    );
  }

  return (
    <div
      className="model-defaults-panel"
      role="group"
      aria-label={t('settings.modelDefaultsSection')}
    >
      <div className="provider-param-grid">
        {visionControl}
        <ParamField
          label={t('settings.modelTemperature')}
          inputMode="decimal"
          value={model.defaults.temperature}
          placeholder={temperaturePlaceholder}
          onChange={setDefault('temperature')}
        />
        {pricingSection}
      </div>

      <SettingsExpander
        className="provider-param-advanced"
        header={t('settings.advancedSettings')}
        description={t('settings.modelAdvancedDesc')}
      >
        <div className="provider-param-advanced-body">
          <div className="provider-param-grid">
            <ParamField
              label={t('settings.modelTopP')}
              inputMode="decimal"
              value={model.defaults.topP}
              placeholder={topPPlaceholder}
              onChange={setDefault('topP')}
            />
            <ParamField
              label={t('settings.modelFrequencyPenalty')}
              inputMode="decimal"
              value={model.defaults.frequencyPenalty}
              placeholder={penaltyPlaceholder}
              onChange={setDefault('frequencyPenalty')}
            />
            <ParamField
              label={t('settings.modelPresencePenalty')}
              inputMode="decimal"
              value={model.defaults.presencePenalty}
              placeholder={penaltyPlaceholder}
              onChange={setDefault('presencePenalty')}
            />
            <ParamField
              label={t('settings.modelContextWindow')}
              inputMode="numeric"
              value={model.defaults.contextWindow}
              placeholder={windowPlaceholder}
              onChange={setDefault('contextWindow')}
            />
            <ParamField
              label={t('settings.modelMaxOutputTokens')}
              inputMode="numeric"
              value={model.defaults.maxOutputTokens}
              placeholder={outputPlaceholder}
              onChange={setDefault('maxOutputTokens')}
            />
          </div>
          <div className="provider-param-field provider-param-field--wide">
            <label className="provider-param-label" htmlFor={extraBodyId}>
              {t('settings.modelExtraBody')}
            </label>
            <Textarea
              id={extraBodyId}
              className="provider-param-textarea"
              rows={4}
              spellCheck={false}
              value={model.extraBody}
              placeholder={'{ "safe_prompt": true }'}
              onChange={(e) => onChange({ extraBody: e.target.value })}
            />
            <span className="provider-param-hint">{t('settings.modelExtraBodyHint')}</span>
          </div>
        </div>
      </SettingsExpander>
    </div>
  );
}
