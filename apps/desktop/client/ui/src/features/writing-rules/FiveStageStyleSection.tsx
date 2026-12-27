import { useMemo, useState } from 'react';
import {
  STYLE_STAGE_SLOTS,
  resolveGenrePresetBundle,
  type BaseStylePackId,
  type FiveStageStyleConfig,
  type StyleStageSlot,
  type WhiteBoxStyleCard,
  type WritingPreset,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Input, Select } from '../../shared/components/fluent';
import { AutoGrowTextarea } from '../outline/AutoGrowTextarea';
import { isAdultRestrictedWritingPreset } from '../../shared/api/presetHubApi';
import {
  AbstractStyleMutedNotice,
  FiveStageTopNotices,
  StageSlotTakeoverBadges,
  UnsetFiveStageCard,
} from './exemplars/AbstractStyleMutedNotice';
import {
  BUILT_IN_STYLE_SUITES,
  applySuiteToConfig,
  getActiveSuiteId,
  isR18UnlockedProfile,
  resolveLocalizedSuiteName,
  resolveLocalizedSuiteTagline,
  swapSingleSlotCard,
} from './builtInSuites';
import { AlertBanner } from '../../shared/components/feedback';

export interface FiveStageStyleSectionProps {
  config: WritingRulesConfig;
  styleEstablished?: boolean;
  abstractStyleMuted?: boolean;
  chapterCount?: number;
  onWakeAi?: () => void;
  onOpenDecon?: () => void;
  onChange: (next: WritingRulesConfig) => void;
  presets: readonly WritingPreset[];
  genreTags?: readonly string[];
  onSavePreset: (name: string) => Promise<boolean | void>;
  onApplyPreset: (preset: WritingPreset) => void;
  onDeletePreset: (presetId: string) => Promise<void>;
  presetError?: string | null;
  onClearPresetError?: () => void;
  locale: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function FiveStageStyleSection({
  config,
  styleEstablished = true,
  abstractStyleMuted = false,
  chapterCount = 0,
  onWakeAi,
  onOpenDecon,
  onChange,
  presets,
  genreTags = [],
  onSavePreset,
  onApplyPreset,
  onDeletePreset,
  presetError = null,
  onClearPresetError,
  t,
}: FiveStageStyleSectionProps) {
  const [presetName, setPresetName] = useState('');
  const [savingPreset, setSavingPreset] = useState(false);
  const [localPresetError, setLocalPresetError] = useState<string | null>(null);
  const r18Unlocked = isR18UnlockedProfile(config.bookDistributionProfile);
  const displayedPresetError = localPresetError ?? presetError;
  const visiblePresets = useMemo(
    () => presets.filter((preset) => r18Unlocked || !isAdultRestrictedWritingPreset(preset)),
    [presets, r18Unlocked],
  );
  const hasAnyStageCard = STYLE_STAGE_SLOTS.some((slot) => Boolean(config.fiveStageStyle?.[slot]));
  const activeSuiteId = styleEstablished ? getActiveSuiteId(config.fiveStageStyle) : null;
  const recommendedSuiteId = useMemo(() => {
    if (!genreTags || genreTags.length === 0) return undefined;
    const bundle = resolveGenrePresetBundle(genreTags, config.bookDistributionProfile);
    return bundle.isFallback ? undefined : bundle.styleSuiteId;
  }, [genreTags, config.bookDistributionProfile]);

  // All-ages books physically filter out R18-only suites (no locked/greyed cards or R18 unlock hints).
  const visibleSuites = useMemo(
    () => BUILT_IN_STYLE_SUITES.filter((suite) => r18Unlocked || !suite.isAdultR18Only),
    [r18Unlocked],
  );

  const orderedSuites = useMemo(() => {
    if (!recommendedSuiteId) return visibleSuites;
    return [...visibleSuites].sort(
      (a, b) => Number(b.suiteId === recommendedSuiteId) - Number(a.suiteId === recommendedSuiteId),
    );
  }, [recommendedSuiteId, visibleSuites]);

  const handleChangeBaseStylePack = (nextPack: BaseStylePackId) => {
    onChange({
      ...config,
      cameraDiscipline: {
        ...config.cameraDiscipline,
        contextualSubPacks: {
          ...config.cameraDiscipline.contextualSubPacks,
          baseStylePack: nextPack,
        },
      },
    });
  };

  const createBlankCard = (slot: StyleStageSlot): WhiteBoxStyleCard => ({
    cardId: `custom-${slot}`,
    slot,
    sourceSuiteId: 'custom',
    isAdultR18Only: false,
    label: t(`writingRulesStudio.fiveStage.slots.${slot}`),
    actionDirectives: [t('writingRulesStudio.fiveStage.defaultNewDirective')],
    antiPatterns: [],
    userCustomized: true,
  });

  const updateCard = (
    slot: StyleStageSlot,
    updater: (prev: WhiteBoxStyleCard) => WhiteBoxStyleCard,
  ) => {
    // Only touch the edited slot; never silently backfill empty slots with urban-finance presets.
    const existing = config.fiveStageStyle?.[slot] ?? createBlankCard(slot);
    const nextFiveStage: FiveStageStyleConfig = {
      ...(config.fiveStageStyle ?? {}),
      [slot]: updater(existing),
    };
    onChange({ ...config, styleConfirmed: true, fiveStageStyle: nextFiveStage });
  };

  const renderRuleColumn = (
    slot: StyleStageSlot,
    slotLabel: string,
    card: WhiteBoxStyleCard,
    field: 'actionDirectives' | 'antiPatterns',
  ) => {
    const isDir = field === 'actionDirectives';
    const items = card[field];
    const testPrefix = isDir ? 'directive' : 'antipattern';
    return (
      <div className="wr-directive-col">
        <div className="wr-col-label">
          {t(`writingRulesStudio.fiveStage.${isDir ? 'directivesLabel' : 'antiPatternsLabel'}`)}
        </div>
        {items.map((text, idx) => (
          <div key={`${slot}-${testPrefix}-${idx}`} className="wr-editable-line">
            <AutoGrowTextarea
              size="small"
              rows={1}
              className="wr-line-input"
              textareaClassName="wr-line-textarea"
              textareaTestId={`${testPrefix}-${slot}-${idx}`}
              aria-label={t(
                `writingRulesStudio.fiveStage.${isDir ? 'directiveItemAria' : 'antiPatternItemAria'}`,
                { slot: slotLabel, index: idx + 1 },
              )}
              value={text}
              onChange={(_, data) =>
                updateCard(slot, (prev) => {
                  const next = [...prev[field]];
                  next[idx] = data.value || '—';
                  return { ...prev, [field]: next, userCustomized: true };
                })
              }
            />
            {(!isDir || items.length > 1) && (
              <Button
                size="small"
                appearance="subtle"
                className="wr-line-remove-btn"
                icon={<FluentIcon name="close" />}
                aria-label={t('writingRulesStudio.fiveStage.removeLine')}
                onClick={() =>
                  updateCard(slot, (prev) => ({
                    ...prev,
                    [field]: prev[field].filter((_, i) => i !== idx),
                    userCustomized: true,
                  }))
                }
              />
            )}
          </div>
        ))}
        {items.length < 8 && (
          <Button
            size="small"
            appearance="subtle"
            className="wr-add-line-btn"
            onClick={() =>
              updateCard(slot, (prev) => ({
                ...prev,
                [field]: [
                  ...prev[field],
                  t(
                    `writingRulesStudio.fiveStage.${isDir ? 'defaultNewDirective' : 'defaultNewAntiPattern'}`,
                  ),
                ],
                userCustomized: true,
              }))
            }
          >
            {t(`writingRulesStudio.fiveStage.${isDir ? 'addDirective' : 'addAntiPattern'}`)}
          </Button>
        )}
      </div>
    );
  };

  const handleStartCustomStyle = () => {
    onChange({
      ...config,
      styleConfirmed: true,
    });
  };

  const formatPresetError = (err: unknown) =>
    (err instanceof Error && err.message.trim()) || t('writingRulesStudio.page.saveFailedToast');

  const handleSavePreset = async () => {
    const trimmed = presetName.trim();
    if (!trimmed || savingPreset) return;
    setSavingPreset(true);
    setLocalPresetError(null);
    onClearPresetError?.();
    try {
      const saved = await onSavePreset(trimmed);
      if (saved !== false) setPresetName('');
    } catch (err) {
      const reason = formatPresetError(err);
      setLocalPresetError(t('writingRulesStudio.fiveStage.presetSaveFailedToast', { reason }));
    } finally {
      setSavingPreset(false);
    }
  };

  const handleDeletePreset = async (presetId: string) => {
    setLocalPresetError(null);
    onClearPresetError?.();
    try {
      await onDeletePreset(presetId);
    } catch (err) {
      const reason = formatPresetError(err);
      setLocalPresetError(t('writingRulesStudio.fiveStage.presetDeleteFailedToast', { reason }));
    }
  };

  return (
    <section className="wr-section" data-testid="five-stage-style-section">
      <div className="wr-section-header">
        <div>
          <h2 className="wr-section-title">{t('writingRulesStudio.fiveStage.sectionTitle')}</h2>
          <p className="wr-section-desc">
            {t('writingRulesStudio.fiveStage.sectionDesc', { count: visibleSuites.length })}
          </p>
        </div>
        {styleEstablished && (
          <Badge
            appearance="tint"
            color={activeSuiteId ? 'brand' : hasAnyStageCard ? 'informative' : 'subtle'}
            data-testid="writing-style-status-badge"
          >
            {activeSuiteId
              ? t('writingRulesStudio.fiveStage.activeSuiteBadge')
              : hasAnyStageCard
                ? t('writingRulesStudio.fiveStage.mixedSuiteBadge')
                : t('writingRulesStudio.fiveStage.unsetSlotBadge')}
          </Badge>
        )}
      </div>

      <FiveStageTopNotices
        styleEstablished={styleEstablished}
        abstractStyleMuted={abstractStyleMuted}
        config={config}
        onChangeBaseStylePack={handleChangeBaseStylePack}
        onWakeAi={onWakeAi}
        onOpenDecon={onOpenDecon}
        onStartCustom={handleStartCustomStyle}
        chapterCount={chapterCount}
        t={t}
      />

      <div className="wr-Subpanel">
        <div className="wr-subpanel-header">
          <span className="wr-subpanel-title" data-testid="suite-bar-title">
            {t('writingRulesStudio.fiveStage.suiteBarTitle', { count: visibleSuites.length })}
          </span>
        </div>
        <div className="wr-suite-grid" role="list">
          {orderedSuites.map((suite) => {
            const isActive = activeSuiteId === suite.suiteId;
            const isRecommended = recommendedSuiteId === suite.suiteId;
            return (
              <div
                key={suite.suiteId}
                role="listitem"
                data-suite-id={suite.suiteId}
                data-recommended-suite={isRecommended ? 'true' : undefined}
                className={`wr-suite-card${isActive ? ' is-active' : ''}${isRecommended ? ' is-recommended' : ''}`}
              >
                <div className="wr-suite-card-top">
                  <span className="wr-suite-name">{resolveLocalizedSuiteName(suite, t)}</span>
                  <div className="wr-suite-badges">
                    {isRecommended && (
                      <Badge
                        size="small"
                        appearance="tint"
                        color="brand"
                        data-recommended-suite-badge
                      >
                        {t('writingRulesStudio.fiveStage.recommendedSuiteBadge')}
                      </Badge>
                    )}
                    {suite.isAdultR18Only ? (
                      <Badge size="small" appearance="tint" color="warning">
                        {t('writingRulesStudio.fiveStage.r18SuiteTag')}
                      </Badge>
                    ) : null}
                  </div>
                </div>
                <p className="wr-suite-tagline">{resolveLocalizedSuiteTagline(suite, t)}</p>
                <div className="wr-suite-actions">
                  <Button
                    size="small"
                    appearance={isActive ? 'primary' : 'secondary'}
                    data-testid={`apply-suite-${suite.suiteId}`}
                    onClick={() => onChange(applySuiteToConfig(config, suite.suiteId))}
                  >
                    {isActive
                      ? t('writingRulesStudio.fiveStage.activeSuiteBadge')
                      : t('writingRulesStudio.fiveStage.applyFullSuite')}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {abstractStyleMuted && (
        <AbstractStyleMutedNotice t={t} compact testId="five-stage-abstract-muted-notice" />
      )}
      {!styleEstablished ? (
        <div className="wr-unestablished-hint-bar" data-testid="unestablished-stage-cards-hint">
          <FluentIcon name="info" />
          <span>{t('writingRulesStudio.fiveStage.unestablishedCardsHint')}</span>
        </div>
      ) : (
        <div className="wr-stage-cards-list">
          {STYLE_STAGE_SLOTS.map((slot) => {
            const card = config.fiveStageStyle?.[slot];
            const mutedSlot = abstractStyleMuted && slot !== 'chapterTitle';
            const slotLabel = t(`writingRulesStudio.fiveStage.slots.${slot}`);
            const swapOptions = visibleSuites.map((s) => (
              <option key={s.suiteId} value={s.suiteId}>
                {resolveLocalizedSuiteName(s, t)} · {s.cards[slot].label}
              </option>
            ));
            if (!card) {
              return (
                <UnsetFiveStageCard
                  key={slot}
                  slot={slot}
                  slotLabel={slotLabel}
                  mutedSlot={mutedSlot}
                  abstractStyleMuted={abstractStyleMuted}
                  swapOptions={swapOptions}
                  onSwapSlot={(suiteId) => onChange(swapSingleSlotCard(config, slot, suiteId))}
                  onAddDirective={() =>
                    updateCard(slot, (prev) => ({
                      ...prev,
                      actionDirectives: [t('writingRulesStudio.fiveStage.defaultNewDirective')],
                    }))
                  }
                  onAddAntiPattern={() =>
                    updateCard(slot, (prev) => ({
                      ...prev,
                      antiPatterns: [t('writingRulesStudio.fiveStage.defaultNewAntiPattern')],
                    }))
                  }
                  t={t}
                />
              );
            }
            const selectVal =
              !card.userCustomized &&
              card.sourceSuiteId &&
              visibleSuites.some((s) => s.suiteId === card.sourceSuiteId)
                ? card.sourceSuiteId
                : '__custom__';
            return (
              <div
                key={slot}
                className={`wr-stage-card${mutedSlot ? ' se-muted-stage-overlay' : ''}`}
                data-stage-slot={slot}
                data-abstract-muted={mutedSlot ? 'true' : undefined}
              >
                <div className="wr-stage-card-header">
                  <div className="wr-stage-card-title-group">
                    <span className="wr-stage-slot-pill">{slotLabel}</span>
                    <Input
                      size="small"
                      className="wr-stage-title-input"
                      aria-label={t('writingRulesStudio.fiveStage.cardTitleAria', {
                        slot: slotLabel,
                      })}
                      value={card.label}
                      onChange={(_, data) =>
                        updateCard(slot, (prev) => ({
                          ...prev,
                          label: data.value || prev.label,
                          userCustomized: true,
                        }))
                      }
                    />
                    <StageSlotTakeoverBadges
                      abstractStyleMuted={abstractStyleMuted}
                      mutedSlot={mutedSlot}
                      isChapterTitle={slot === 'chapterTitle'}
                      userCustomized={card.userCustomized}
                      t={t}
                    />
                  </div>

                  <div className="wr-stage-swap-control">
                    <span className="wr-control-caption">
                      {t('writingRulesStudio.fiveStage.slotSwapLabel')}
                    </span>
                    <Select
                      size="small"
                      aria-label={`${t('writingRulesStudio.fiveStage.slotSwapLabel')} ${slotLabel}`}
                      data-testid={`swap-slot-${slot}`}
                      value={selectVal}
                      onChange={(_, data) => {
                        if (data.value && data.value !== '__custom__') {
                          onChange(swapSingleSlotCard(config, slot, data.value));
                        }
                      }}
                    >
                      {selectVal === '__custom__' && (
                        <option value="__custom__">
                          {t('writingRulesStudio.fiveStage.customizedBadge')}
                        </option>
                      )}
                      {swapOptions}
                    </Select>
                  </div>
                </div>

                <div className="wr-stage-card-columns">
                  {renderRuleColumn(slot, slotLabel, card, 'actionDirectives')}
                  {renderRuleColumn(slot, slotLabel, card, 'antiPatterns')}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="wr-Subpanel wr-presets-panel" data-testid="personal-presets-panel">
        <div className="wr-subpanel-header">
          <span className="wr-subpanel-title">
            {t('writingRulesStudio.fiveStage.presetsTitle')}
          </span>
        </div>
        <div className="wr-preset-save-row">
          <Input
            size="small"
            className="wr-preset-name-input"
            placeholder={t('writingRulesStudio.fiveStage.presetNamePlaceholder')}
            aria-label={t('writingRulesStudio.fiveStage.presetNamePlaceholder')}
            value={presetName}
            onChange={(_, data) => {
              setPresetName(data.value);
              if (localPresetError) setLocalPresetError(null);
              onClearPresetError?.();
            }}
          />
          <Button
            size="small"
            appearance="primary"
            icon={<FluentIcon name="save" />}
            disabled={!presetName.trim() || savingPreset}
            data-testid="save-personal-preset-btn"
            onClick={() => void handleSavePreset()}
          >
            {t('writingRulesStudio.fiveStage.savePresetBtn')}
          </Button>
        </div>

        {displayedPresetError && (
          <AlertBanner intent="error" data-testid="personal-preset-error">
            {displayedPresetError}
          </AlertBanner>
        )}

        {visiblePresets.length === 0 ? (
          <p className="wr-muted-hint">{t('writingRulesStudio.fiveStage.noPresetsYet')}</p>
        ) : (
          <div className="wr-preset-chips">
            {visiblePresets.map((preset) => (
              <div
                key={preset.presetId}
                className="wr-preset-chip"
                data-preset-id={preset.presetId}
              >
                <span className="wr-preset-chip-name">{preset.name}</span>
                {preset.isAdultR18Only && (
                  <Badge size="small" appearance="tint" color="warning">
                    {t('writingRulesStudio.fiveStage.r18SuiteTag')}
                  </Badge>
                )}
                <Button
                  size="small"
                  appearance="secondary"
                  onClick={() => {
                    if (isAdultRestrictedWritingPreset(preset) && !r18Unlocked) return;
                    onApplyPreset(preset);
                  }}
                >
                  {t('writingRulesStudio.fiveStage.applyPresetBtn')}
                </Button>
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="delete" />}
                  aria-label={`${t('writingRulesStudio.fiveStage.deletePresetBtn')} ${preset.name}`}
                  onClick={() => void handleDeletePreset(preset.presetId)}
                />
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
