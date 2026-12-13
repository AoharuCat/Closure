import { useMemo, useState } from 'react';
import {
  STYLE_STAGE_SLOTS,
  resolveGenrePresetBundle,
  type FiveStageStyleConfig,
  type StyleStageSlot,
  type WhiteBoxStyleCard,
  type WritingPreset,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  MessageBar,
  MessageBarBody,
  Select,
} from '../../shared/components/fluent';
import { AutoGrowTextarea } from '../outline/AutoGrowTextarea';
import { isAdultRestrictedWritingPreset } from '../../shared/api/presetHubApi';
import {
  BUILT_IN_STYLE_SUITES,
  applySuiteToConfig,
  getActiveSuiteId,
  isR18UnlockedProfile,
  resolveLocalizedSuiteName,
  resolveLocalizedSuiteTagline,
  resolveStageCard,
  swapSingleSlotCard,
} from './builtInSuites';

export interface FiveStageStyleSectionProps {
  config: WritingRulesConfig;
  styleEstablished?: boolean;
  onWakeAi?: () => void;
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
  onWakeAi,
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
    const copy = [...visibleSuites];
    copy.sort((a, b) => {
      if (a.suiteId === recommendedSuiteId) return -1;
      if (b.suiteId === recommendedSuiteId) return 1;
      return 0;
    });
    return copy;
  }, [recommendedSuiteId, visibleSuites]);

  const updateCard = (
    slot: StyleStageSlot,
    updater: (prev: WhiteBoxStyleCard) => WhiteBoxStyleCard,
  ) => {
    const nextFiveStage: FiveStageStyleConfig = {};
    for (const s of STYLE_STAGE_SLOTS) {
      nextFiveStage[s] = resolveStageCard(config.fiveStageStyle, s);
    }
    nextFiveStage[slot] = updater(resolveStageCard(config.fiveStageStyle, slot));
    onChange({
      ...config,
      styleConfirmed: true,
      fiveStageStyle: nextFiveStage,
    });
  };

  const handleStartCustomStyle = () => {
    const nextFiveStage: FiveStageStyleConfig = {};
    for (const s of STYLE_STAGE_SLOTS) {
      nextFiveStage[s] = {
        ...resolveStageCard(config.fiveStageStyle, s),
        userCustomized: true,
      };
    }
    onChange({
      ...config,
      styleConfirmed: true,
      fiveStageStyle: nextFiveStage,
    });
  };

  const handleSavePreset = async () => {
    const trimmed = presetName.trim();
    if (!trimmed || savingPreset) return;
    setSavingPreset(true);
    setLocalPresetError(null);
    onClearPresetError?.();
    try {
      const saved = await onSavePreset(trimmed);
      if (saved !== false) {
        setPresetName('');
      }
    } catch (err) {
      const reason =
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : t('writingRulesStudio.page.saveFailedToast');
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
      const reason =
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : t('writingRulesStudio.page.saveFailedToast');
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
        <Badge
          appearance="tint"
          color={!styleEstablished ? 'warning' : activeSuiteId ? 'brand' : 'informative'}
          data-testid="writing-style-status-badge"
        >
          {!styleEstablished
            ? t('writingRulesStudio.fiveStage.unestablishedBadge')
            : activeSuiteId
              ? t('writingRulesStudio.fiveStage.activeSuiteBadge')
              : t('writingRulesStudio.fiveStage.mixedSuiteBadge')}
        </Badge>
      </div>

      {!styleEstablished && (
        <div
          className="wr-unestablished-card"
          role="region"
          aria-label={t('writingRulesStudio.fiveStage.unestablishedTitle')}
          data-testid="writing-style-unestablished-banner"
        >
          <div className="wr-unestablished-card__icon">
            <FluentIcon name="sparkle" />
          </div>
          <div className="wr-unestablished-card__body">
            <h3 className="wr-unestablished-card__title">
              {t('writingRulesStudio.fiveStage.unestablishedTitle')}
            </h3>
            <p className="wr-unestablished-card__desc">
              {t('writingRulesStudio.fiveStage.unestablishedDesc')}
            </p>
          </div>
          <div className="wr-unestablished-card__actions">
            {onWakeAi && (
              <Button
                size="small"
                appearance="primary"
                icon={<FluentIcon name="bot" />}
                data-testid="unestablished-wake-ai-btn"
                onClick={onWakeAi}
              >
                {t('writingRulesStudio.fiveStage.unestablishedWakeAiBtn')}
              </Button>
            )}
            <Button
              size="small"
              appearance="subtle"
              data-testid="unestablished-start-custom-btn"
              onClick={handleStartCustomStyle}
            >
              {t('writingRulesStudio.fiveStage.unestablishedCustomBtn')}
            </Button>
          </div>
        </div>
      )}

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
                    ) : !isRecommended ? (
                      <Badge size="small" appearance="tint" color="subtle">
                        {t('writingRulesStudio.fiveStage.generalSuiteTag')}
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

      {!styleEstablished ? (
        <div className="wr-unestablished-hint-bar" data-testid="unestablished-stage-cards-hint">
          <FluentIcon name="info" />
          <span>{t('writingRulesStudio.fiveStage.unestablishedCardsHint')}</span>
        </div>
      ) : (
        <div className="wr-stage-cards-list">
          {STYLE_STAGE_SLOTS.map((slot) => {
            const card = resolveStageCard(config.fiveStageStyle, slot);
            const selectVal =
              !card.userCustomized &&
              card.sourceSuiteId &&
              visibleSuites.some((s) => s.suiteId === card.sourceSuiteId)
                ? card.sourceSuiteId
                : '__custom__';

            return (
              <div key={slot} className="wr-stage-card" data-stage-slot={slot}>
                <div className="wr-stage-card-header">
                  <div className="wr-stage-card-title-group">
                    <span className="wr-stage-slot-pill">
                      {t(`writingRulesStudio.fiveStage.slots.${slot}`)}
                    </span>
                    <Input
                      size="small"
                      className="wr-stage-title-input"
                      aria-label={t('writingRulesStudio.fiveStage.cardTitleAria', {
                        slot: t(`writingRulesStudio.fiveStage.slots.${slot}`),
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
                    {card.userCustomized && (
                      <Badge size="small" appearance="tint" color="warning">
                        {t('writingRulesStudio.fiveStage.customizedBadge')}
                      </Badge>
                    )}
                  </div>

                  <div className="wr-stage-swap-control">
                    <span className="wr-control-caption">
                      {t('writingRulesStudio.fiveStage.slotSwapLabel')}
                    </span>
                    <Select
                      size="small"
                      aria-label={`${t('writingRulesStudio.fiveStage.slotSwapLabel')} ${t(`writingRulesStudio.fiveStage.slots.${slot}`)}`}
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
                      {visibleSuites.map((s) => (
                        <option key={s.suiteId} value={s.suiteId}>
                          {resolveLocalizedSuiteName(s, t)} · {s.cards[slot].label}
                        </option>
                      ))}
                    </Select>
                  </div>
                </div>

                <div className="wr-stage-card-columns">
                  <div className="wr-directive-col">
                    <div className="wr-col-label">
                      {t('writingRulesStudio.fiveStage.directivesLabel')}
                    </div>
                    {card.actionDirectives.map((dir, idx) => (
                      <div key={`${slot}-dir-${idx}`} className="wr-editable-line">
                        <AutoGrowTextarea
                          size="small"
                          rows={1}
                          className="wr-line-input"
                          textareaClassName="wr-line-textarea"
                          textareaTestId={`directive-${slot}-${idx}`}
                          aria-label={t('writingRulesStudio.fiveStage.directiveItemAria', {
                            slot: t(`writingRulesStudio.fiveStage.slots.${slot}`),
                            index: idx + 1,
                          })}
                          value={dir}
                          onChange={(_, data) =>
                            updateCard(slot, (prev) => {
                              const nextDirs = [...prev.actionDirectives];
                              nextDirs[idx] = data.value || '—';
                              return {
                                ...prev,
                                actionDirectives: nextDirs,
                                userCustomized: true,
                              };
                            })
                          }
                        />
                        {card.actionDirectives.length > 1 && (
                          <Button
                            size="small"
                            appearance="subtle"
                            className="wr-line-remove-btn"
                            icon={<FluentIcon name="close" />}
                            aria-label={t('writingRulesStudio.fiveStage.removeLine')}
                            onClick={() =>
                              updateCard(slot, (prev) => ({
                                ...prev,
                                actionDirectives: prev.actionDirectives.filter((_, i) => i !== idx),
                                userCustomized: true,
                              }))
                            }
                          />
                        )}
                      </div>
                    ))}
                    {card.actionDirectives.length < 8 && (
                      <Button
                        size="small"
                        appearance="subtle"
                        className="wr-add-line-btn"
                        onClick={() =>
                          updateCard(slot, (prev) => ({
                            ...prev,
                            actionDirectives: [
                              ...prev.actionDirectives,
                              t('writingRulesStudio.fiveStage.defaultNewDirective'),
                            ],
                            userCustomized: true,
                          }))
                        }
                      >
                        {t('writingRulesStudio.fiveStage.addDirective')}
                      </Button>
                    )}
                  </div>

                  <div className="wr-directive-col">
                    <div className="wr-col-label">
                      {t('writingRulesStudio.fiveStage.antiPatternsLabel')}
                    </div>
                    {card.antiPatterns.map((anti, idx) => (
                      <div key={`${slot}-anti-${idx}`} className="wr-editable-line">
                        <AutoGrowTextarea
                          size="small"
                          rows={1}
                          className="wr-line-input"
                          textareaClassName="wr-line-textarea"
                          textareaTestId={`antipattern-${slot}-${idx}`}
                          aria-label={t('writingRulesStudio.fiveStage.antiPatternItemAria', {
                            slot: t(`writingRulesStudio.fiveStage.slots.${slot}`),
                            index: idx + 1,
                          })}
                          value={anti}
                          onChange={(_, data) =>
                            updateCard(slot, (prev) => {
                              const nextAnti = [...prev.antiPatterns];
                              nextAnti[idx] = data.value || '—';
                              return {
                                ...prev,
                                antiPatterns: nextAnti,
                                userCustomized: true,
                              };
                            })
                          }
                        />
                        <Button
                          size="small"
                          appearance="subtle"
                          className="wr-line-remove-btn"
                          icon={<FluentIcon name="close" />}
                          aria-label={t('writingRulesStudio.fiveStage.removeLine')}
                          onClick={() =>
                            updateCard(slot, (prev) => ({
                              ...prev,
                              antiPatterns: prev.antiPatterns.filter((_, i) => i !== idx),
                              userCustomized: true,
                            }))
                          }
                        />
                      </div>
                    ))}
                    {card.antiPatterns.length < 8 && (
                      <Button
                        size="small"
                        appearance="subtle"
                        className="wr-add-line-btn"
                        onClick={() =>
                          updateCard(slot, (prev) => ({
                            ...prev,
                            antiPatterns: [
                              ...prev.antiPatterns,
                              t('writingRulesStudio.fiveStage.defaultNewAntiPattern'),
                            ],
                            userCustomized: true,
                          }))
                        }
                      >
                        {t('writingRulesStudio.fiveStage.addAntiPattern')}
                      </Button>
                    )}
                  </div>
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
            onClick={() => {
              void handleSavePreset();
            }}
          >
            {t('writingRulesStudio.fiveStage.savePresetBtn')}
          </Button>
        </div>

        {displayedPresetError && (
          <MessageBar intent="error" layout="multiline" data-testid="personal-preset-error">
            <MessageBarBody>{displayedPresetError}</MessageBarBody>
          </MessageBar>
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
                  onClick={() => {
                    void handleDeletePreset(preset.presetId);
                  }}
                />
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
