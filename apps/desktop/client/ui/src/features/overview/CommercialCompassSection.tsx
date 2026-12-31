import { useState } from 'react';
import type { z } from 'zod';
import {
  PLOT_MODE_VOCAB,
  READER_DESIRE_SUBSTITUTE_PRESETS,
  type creativeBriefSchema,
  type StructurePattern,
} from '@closure/shared-contracts';
import {
  AddRegular,
  CheckmarkRegular,
  DismissRegular,
  LightbulbRegular,
  WarningRegular,
} from '@fluentui/react-icons';
import {
  Badge,
  Button,
  Field,
  InfoLabel,
  Input,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Select,
  Tag,
  TagGroup,
  ToggleButton,
  Tooltip,
  type FieldProps,
  type InfoLabelProps,
} from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { notifySandboxReadonly } from '../tour/sandboxGuard';
import {
  CLASSIC_STRUCTURE_PATTERNS,
  WEBNOVEL_STRUCTURE_PATTERNS,
  appendDesirePresetValue,
  patternI18nSuffix,
} from './plotRulerHelpers';
import { InlineNotice } from '../../shared/components/feedback';

type CreativeBrief = z.infer<typeof creativeBriefSchema>;

export interface CommercialCompassSectionProps {
  creativeBrief: CreativeBrief | undefined;
  onUpdateBrief: (patch: Partial<CreativeBrief>) => void;
  isSandboxShowcase: boolean;
  resolvedLocale: string;
}

const SOFT_PLOT_MODE_LIMIT = 3;
const PRESET_PLOT_MODE_SET = new Set<string>(PLOT_MODE_VOCAB.map((entry) => entry.value));

function makeInfoFieldLabel(
  labelText: string,
  tooltipText: string,
): Exclude<FieldProps['label'], undefined> {
  return {
    children: (_Component: unknown, slotProps: InfoLabelProps) => (
      <InfoLabel
        {...slotProps}
        size="small"
        info={tooltipText}
        className="overview-compass__field-label overview-info-label"
      >
        {labelText}
      </InfoLabel>
    ),
  };
}

export function CommercialCompassSection({
  creativeBrief,
  onUpdateBrief,
  isSandboxShowcase,
  resolvedLocale,
}: CommercialCompassSectionProps) {
  const { t } = useI18n(resolvedLocale);
  const [keywordInput, setKeywordInput] = useState('');
  const [desirePopoverOpen, setDesirePopoverOpen] = useState(false);

  const coreSellingPoint = creativeBrief?.core_selling_point ?? '';
  const structurePattern: StructurePattern = creativeBrief?.structure_pattern ?? 'blank';
  const keywords = creativeBrief?.selling_point_keywords ?? [];
  const readerDesire = creativeBrief?.reader_desire_substitute ?? '';
  const primaryPlotModes = creativeBrief?.primary_plot_modes ?? [];
  const customPlotModes = primaryPlotModes.filter((mode) => !PRESET_PLOT_MODE_SET.has(mode));
  const overSoftLimit = primaryPlotModes.length > SOFT_PLOT_MODE_LIMIT;

  const guardEditable = (): boolean => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return false;
    }
    return true;
  };

  const handleAddKeyword = (raw: string) => {
    if (!guardEditable()) return;
    const trimmed = raw.trim();
    if (!trimmed || keywords.includes(trimmed)) {
      setKeywordInput('');
      return;
    }
    onUpdateBrief({ selling_point_keywords: [...keywords, trimmed] });
    setKeywordInput('');
  };

  const handleRemoveKeyword = (target: string) => {
    if (!guardEditable()) return;
    const next = keywords.filter((item) => item !== target);
    onUpdateBrief({ selling_point_keywords: next.length > 0 ? next : undefined });
  };

  const handlePickDesirePreset = (value: string) => {
    if (!guardEditable()) return;
    const sep = ['zh-CN', 'zh-TW', 'ja-JP'].includes(resolvedLocale) ? '、' : ', '; // i18n-guard-allow: CJK ideographic comma separator (zh-CN/zh-TW/ja-JP)
    const nextValue = appendDesirePresetValue(readerDesire, value, sep);
    if (nextValue !== readerDesire) {
      onUpdateBrief({ reader_desire_substitute: nextValue });
    }
  };

  const handleTogglePlotMode = (mode: string) => {
    if (!guardEditable()) return;
    const exists = primaryPlotModes.includes(mode);
    const next = exists
      ? primaryPlotModes.filter((item) => item !== mode)
      : [...primaryPlotModes, mode];
    onUpdateBrief({ primary_plot_modes: next.length > 0 ? next : undefined });
  };

  const patternDescKey = `overviewSetup.pattern_${patternI18nSuffix(structurePattern)}_desc`;

  return (
    <div
      className="overview-setup-deck__block overview-compass"
      data-testid="overview-commercial-compass"
    >
      <div className="overview-compass__header">
        <InfoLabel
          size="small"
          info={t('overviewSetup.compassInfoTooltip')}
          className="overview-info-label"
          label={{ className: 'overview-contract-label' }}
        >
          {t('overviewSetup.compassTitle')}
        </InfoLabel>
      </div>

      {/* 1. 一句话核心卖点 + 全书结构骨架 */}
      <div className="overview-compass__top-grid">
        <Field
          label={makeInfoFieldLabel(
            t('overviewSetup.compassSellingPointLabel'),
            t('overviewSetup.compassSellingPointTooltip'),
          )}
          className="overview-compass__selling-point-field"
        >
          {isSandboxShowcase ? (
            <div className="overview-readonly-text" data-testid="compass-selling-point-readonly">
              {coreSellingPoint || '—'}
            </div>
          ) : (
            <Input
              size="small"
              aria-label={t('overviewSetup.compassSellingPointLabel')}
              placeholder={t('overviewSetup.compassSellingPointPlaceholder')}
              value={coreSellingPoint}
              onChange={(_, data) => {
                if (!guardEditable()) return;
                onUpdateBrief({ core_selling_point: data.value || undefined });
              }}
            />
          )}
        </Field>

        <Field
          label={makeInfoFieldLabel(
            t('overviewSetup.compassStructurePatternLabel'),
            t('overviewSetup.compassStructurePatternTooltip'),
          )}
          hint={t(patternDescKey)}
          className="overview-compass__pattern-field"
        >
          {isSandboxShowcase ? (
            <div className="overview-readonly-pill" data-testid="compass-pattern-readonly">
              {t(`overviewSetup.pattern_${patternI18nSuffix(structurePattern)}`)}
            </div>
          ) : (
            <Select
              size="small"
              className="overview-compass__pattern-select"
              aria-label={t('overviewSetup.compassStructurePatternLabel')}
              value={structurePattern}
              onChange={(_, data) => {
                if (!guardEditable()) return;
                const nextPattern = data.value as StructurePattern;
                onUpdateBrief({
                  structure_pattern: nextPattern === 'blank' ? 'blank' : nextPattern,
                });
              }}
            >
              <optgroup label={t('overviewSetup.compassPatternGroupBlank')}>
                <option value="blank">{t('overviewSetup.pattern_blank')}</option>
              </optgroup>
              <optgroup label={t('overviewSetup.compassPatternGroupWebnovel')}>
                {WEBNOVEL_STRUCTURE_PATTERNS.map((pattern) => (
                  <option key={pattern} value={pattern}>
                    {t(`overviewSetup.pattern_${patternI18nSuffix(pattern)}`)}
                  </option>
                ))}
              </optgroup>
              <optgroup label={t('overviewSetup.compassPatternGroupClassic')}>
                {CLASSIC_STRUCTURE_PATTERNS.map((pattern) => (
                  <option key={pattern} value={pattern}>
                    {t(`overviewSetup.pattern_${patternI18nSuffix(pattern)}`)}
                  </option>
                ))}
              </optgroup>
            </Select>
          )}
        </Field>
      </div>

      {/* 1b. 卖点线索词（轻量 L1 线索，不硬锁） */}
      <div className="overview-compass__keywords">
        <div className="overview-compass__subhead">
          <InfoLabel
            size="small"
            info={t('overviewSetup.compassKeywordsTooltip')}
            className="overview-info-label"
            label={{ className: 'overview-guardrail-card__inline-label' }}
          >
            {t('overviewSetup.compassKeywordsLabel')}
          </InfoLabel>
        </div>
        <div className="overview-compass__keywords-row">
          {keywords.length > 0 ? (
            <TagGroup
              className="overview-compass__keyword-tags"
              aria-label={t('overviewSetup.compassKeywordsLabel')}
              onDismiss={(_, data) => {
                handleRemoveKeyword(String(data.value));
              }}
            >
              {keywords.map((keyword) => (
                <Tag
                  key={keyword}
                  value={keyword}
                  size="small"
                  dismissible={!isSandboxShowcase}
                  appearance="outline"
                  aria-label={t('overviewSetup.compassKeywordsRemoveAria', { keyword })}
                >
                  {keyword}
                </Tag>
              ))}
            </TagGroup>
          ) : null}
          {!isSandboxShowcase ? (
            <div className="overview-compass__keyword-add">
              <Input
                size="small"
                className="overview-compass__keyword-input"
                aria-label={t('overviewSetup.compassKeywordsAddAria')}
                placeholder={t('overviewSetup.compassKeywordsPlaceholder')}
                value={keywordInput}
                onChange={(_, data) => setKeywordInput(data.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    handleAddKeyword(keywordInput);
                  }
                }}
              />
              <Button
                size="small"
                appearance="secondary"
                icon={<AddRegular />}
                className="overview-compass__keyword-add-btn"
                disabled={!keywordInput.trim()}
                aria-label={t('overviewSetup.compassKeywordsAddAria')}
                onClick={() => handleAddKeyword(keywordInput)}
              >
                {t('overviewSetup.compassKeywordsAddBtn')}
              </Button>
            </div>
          ) : null}
        </div>
      </div>

      {/* 2. 读者代入爽感 + [常见欲望灵感] Fluent Popover */}
      <div className="overview-compass__desire">
        <div className="overview-compass__desire-head">
          <InfoLabel
            size="small"
            info={t('overviewSetup.compassDesireTooltip')}
            className="overview-compass__field-label overview-info-label"
            label={{ className: 'overview-guardrail-card__inline-label' }}
          >
            {t('overviewSetup.compassDesireLabel')}
          </InfoLabel>

          {!isSandboxShowcase ? (
            <Popover
              open={desirePopoverOpen}
              onOpenChange={(_, data) => setDesirePopoverOpen(data.open)}
              positioning="below-end"
              trapFocus
            >
              <PopoverTrigger disableButtonEnhancement>
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<LightbulbRegular />}
                  data-testid="desire-presets-trigger"
                >
                  {t('overviewSetup.compassDesirePresetsBtn')}
                </Button>
              </PopoverTrigger>
              <PopoverSurface
                className="overview-desire-popover"
                data-testid="desire-presets-popover"
              >
                <div className="overview-desire-popover__head">
                  <span className="overview-desire-popover__title">
                    {t('overviewSetup.compassDesirePresetsTitle')}
                  </span>
                  <span className="overview-desire-popover__hint">
                    {t('overviewSetup.compassDesirePresetsHint')}
                  </span>
                </div>
                <div className="overview-desire-popover__list">
                  {READER_DESIRE_SUBSTITUTE_PRESETS.map((preset) => {
                    const alreadyInText = readerDesire.includes(preset.value);
                    return (
                      <Button
                        key={preset.value}
                        size="small"
                        appearance="subtle"
                        className={`overview-desire-popover__item${alreadyInText ? ' is-included' : ''}`}
                        data-desire-preset={preset.value}
                        onClick={() => handlePickDesirePreset(preset.value)}
                      >
                        <span className="overview-desire-popover__item-body">
                          <span className="overview-desire-popover__item-head">
                            <span className="overview-desire-popover__item-title">
                              {preset.value}
                            </span>
                            {alreadyInText ? (
                              <CheckmarkRegular
                                aria-hidden="true"
                                className="overview-desire-popover__item-check"
                              />
                            ) : null}
                          </span>
                          <span className="overview-desire-popover__item-gloss">
                            {preset.gloss}
                          </span>
                        </span>
                      </Button>
                    );
                  })}
                </div>
              </PopoverSurface>
            </Popover>
          ) : null}
        </div>

        {isSandboxShowcase ? (
          <div className="overview-readonly-text">{readerDesire || '—'}</div>
        ) : (
          <Input
            size="small"
            aria-label={t('overviewSetup.compassDesireLabel')}
            placeholder={t('overviewSetup.compassDesirePlaceholder')}
            value={readerDesire}
            onChange={(_, data) => {
              if (!guardEditable()) return;
              onUpdateBrief({ reader_desire_substitute: data.value || undefined });
            }}
          />
        )}
      </div>

      {/* 3. 主打推进模式（PLOT_MODE_VOCAB 9 类，超 3 项温和软提示不锁死） */}
      <div className="overview-compass__modes">
        <div className="overview-compass__modes-head">
          <span className="overview-compass__field-label">
            <InfoLabel
              size="small"
              info={t('overviewSetup.compassPlotModesTooltip')}
              className="overview-info-label"
              label={{ className: 'overview-guardrail-card__inline-label' }}
            >
              {t('overviewSetup.compassPlotModesLabel')}
            </InfoLabel>
            <Badge
              appearance={overSoftLimit ? 'tint' : 'outline'}
              color={overSoftLimit ? 'warning' : 'informative'}
              size="small"
            >
              {t('overviewSetup.compassPlotModesCount', { count: primaryPlotModes.length })}
            </Badge>
          </span>
        </div>

        <div
          role="group"
          aria-label={t('overviewSetup.compassPlotModesLabel')}
          className="overview-compass__mode-pills"
        >
          {PLOT_MODE_VOCAB.map((entry) => {
            const active = primaryPlotModes.includes(entry.value);
            return (
              <Tooltip key={entry.value} label={entry.gloss} multiline>
                <ToggleButton
                  size="small"
                  checked={active}
                  appearance={active ? 'primary' : 'subtle'}
                  className="overview-compass__mode-pill"
                  data-plot-mode={entry.value}
                  onClick={() => handleTogglePlotMode(entry.value)}
                >
                  {entry.value}
                </ToggleButton>
              </Tooltip>
            );
          })}
          {customPlotModes.map((mode) => (
            <Tooltip key={mode} label={t('overviewSetup.compassPlotModeCustomTooltip')} multiline>
              <ToggleButton
                size="small"
                checked
                appearance="primary"
                icon={<DismissRegular />}
                iconPosition="after"
                className="overview-compass__mode-pill overview-compass__mode-pill--custom"
                data-plot-mode={mode}
                data-plot-mode-custom="true"
                onClick={() => handleTogglePlotMode(mode)}
              >
                {mode}
              </ToggleButton>
            </Tooltip>
          ))}
        </div>

        {overSoftLimit ? (
          <InlineNotice
            intent="warning"
            icon={
              <WarningRegular aria-hidden="true" className="overview-compass__soft-warning-icon" />
            }
            compact
            animated={false}
            role="status"
            className="overview-compass__soft-warning"
            data-testid="plot-modes-soft-warning"
          >
            <span>{t('overviewSetup.compassPlotModesSoftWarning')}</span>
          </InlineNotice>
        ) : null}
      </div>
    </div>
  );
}
