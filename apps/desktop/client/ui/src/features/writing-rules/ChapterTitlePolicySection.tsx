import { useState } from 'react';
import {
  resolveEffectiveVolumeTitleRule,
  type ChapterTitlePolicy,
  type TitleAntiCloneMode,
  type VolumeChapterTitleRule,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  Select,
  Switch,
  Tag,
  TagGroup,
} from '../../shared/components/fluent';
import {
  BUILTIN_TITLE_PRESETS,
  isR18UnlockedProfile,
  resolveLocalizedTitlePresetLabel,
} from './builtInSuites';

export interface OutlinePhaseSummary {
  id: string;
  title: string;
}

export interface ChapterTitlePolicySectionProps {
  config: WritingRulesConfig;
  onChange: (next: WritingRulesConfig) => void;
  outlinePhases: readonly OutlinePhaseSummary[];
  locale: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function ChapterTitlePolicySection({
  config,
  onChange,
  outlinePhases,
  locale,
  t,
}: ChapterTitlePolicySectionProps) {
  const [newBanned, setNewBanned] = useState('');
  const [exampleInputs, setExampleInputs] = useState<Record<string, string>>({});
  const policy = config.chapterTitlePolicy;
  const r18Unlocked = isR18UnlockedProfile(config.bookDistributionProfile);
  const globalAntiClone: TitleAntiCloneMode = policy.defaultRule?.antiCloneMode ?? 'diverse_hooks';
  const globalPresetId =
    policy.defaultRule?.presetCardId ?? BUILTIN_TITLE_PRESETS[0]?.presetId ?? 'minimal_punch';

  const patchPolicy = (partial: Partial<ChapterTitlePolicy>) => {
    onChange({
      ...config,
      chapterTitlePolicy: {
        ...policy,
        ...partial,
      },
    });
  };

  // Merge outline.phases[] with configured volumeOverrides so every outline volume has a card
  const mergedVolumes: Array<{ phaseId: string; rule: VolumeChapterTitleRule }> = [];
  const seenIds = new Set<string>();
  for (const phase of outlinePhases) {
    seenIds.add(phase.id);
    const existing = policy.volumeOverrides[phase.id];
    if (existing) {
      mergedVolumes.push({
        phaseId: phase.id,
        rule: {
          ...existing,
          phaseId: existing.phaseId ?? phase.id,
          volumeLabelSnapshot: existing.volumeLabelSnapshot || phase.title,
        },
      });
    } else {
      mergedVolumes.push({
        phaseId: phase.id,
        rule: {
          phaseId: phase.id,
          volumeLabelSnapshot: phase.title,
          enabled: false,
          customRulePrompt: '',
          exampleTitles: [],
          antiCloneMode: globalAntiClone,
        },
      });
    }
  }
  for (const [key, rule] of Object.entries(policy.volumeOverrides)) {
    if (!seenIds.has(key)) {
      mergedVolumes.push({
        phaseId: key,
        rule: {
          ...rule,
          phaseId: rule.phaseId ?? key,
        },
      });
    }
  }

  const upsertVolumeRule = (
    phaseId: string,
    phaseTitle: string,
    updater: (prev: VolumeChapterTitleRule) => VolumeChapterTitleRule,
  ) => {
    const base: VolumeChapterTitleRule = policy.volumeOverrides[phaseId] ?? {
      phaseId,
      volumeLabelSnapshot: phaseTitle,
      enabled: true,
      customRulePrompt: '',
      exampleTitles: [],
      antiCloneMode: globalAntiClone,
    };
    const updated = updater({
      ...base,
      phaseId: base.phaseId ?? phaseId,
      volumeLabelSnapshot: base.volumeLabelSnapshot || phaseTitle,
    });
    patchPolicy({
      volumeOverrides: {
        ...policy.volumeOverrides,
        [phaseId]: updated,
      },
    });
  };

  const handleAddCustomVolume = () => {
    const idx = mergedVolumes.length + 1;
    const phaseId = `vol-${idx}-${Date.now().toString(36).slice(-4)}`;
    const phaseTitle = t('writingRulesStudio.titles.defaultVolumeTitle', { index: idx });
    patchPolicy({
      volumeOverrides: {
        ...policy.volumeOverrides,
        [phaseId]: {
          phaseId,
          volumeLabelSnapshot: phaseTitle,
          enabled: true,
          customRulePrompt: '',
          exampleTitles: [],
          antiCloneMode: globalAntiClone,
        },
      },
    });
  };

  const handleAddBanned = () => {
    const trimmed = newBanned.trim();
    if (!trimmed) return;
    if (!policy.bannedTitlePatterns.includes(trimmed)) {
      patchPolicy({
        bannedTitlePatterns: [...policy.bannedTitlePatterns, trimmed],
      });
    }
    setNewBanned('');
  };

  const handleAddExample = (phaseId: string, phaseTitle: string) => {
    const val = (exampleInputs[phaseId] ?? '').trim().slice(0, 60);
    if (!val) return;
    upsertVolumeRule(phaseId, phaseTitle, (prev) => ({
      ...prev,
      enabled: true,
      exampleTitles: prev.exampleTitles.includes(val)
        ? prev.exampleTitles
        : [...prev.exampleTitles, val].slice(0, 5),
    }));
    setExampleInputs((prev) => ({ ...prev, [phaseId]: '' }));
  };

  const allowedTitlePresets = BUILTIN_TITLE_PRESETS.filter((p) => !p.isAdultR18Only || r18Unlocked);

  return (
    <section className="wr-section" data-testid="chapter-title-policy-section">
      <div className="wr-section-header">
        <h2 className="wr-section-title">{t('writingRulesStudio.titles.sectionTitle')}</h2>
      </div>

      <div className="wr-Subpanel">
        <div className="wr-subpanel-header">
          <span className="wr-subpanel-title">{t('writingRulesStudio.titles.generalTitle')}</span>
        </div>

        <div className="wr-title-controls-grid">
          <div className="wr-field-row">
            <label className="wr-field-label">{t('writingRulesStudio.titles.minChars')}</label>
            <Input
              size="small"
              type="number"
              aria-label={t('writingRulesStudio.titles.minChars')}
              data-testid="title-min-chars"
              value={String(policy.generalChecks.minChars)}
              onChange={(_, data) => {
                const n = Number.parseInt(data.value, 10);
                if (Number.isFinite(n) && n >= 1 && n <= policy.generalChecks.maxChars) {
                  patchPolicy({
                    generalChecks: { ...policy.generalChecks, minChars: n },
                  });
                }
              }}
            />
          </div>

          <div className="wr-field-row">
            <label className="wr-field-label">{t('writingRulesStudio.titles.maxChars')}</label>
            <Input
              size="small"
              type="number"
              aria-label={t('writingRulesStudio.titles.maxChars')}
              data-testid="title-max-chars"
              value={String(policy.generalChecks.maxChars)}
              onChange={(_, data) => {
                const n = Number.parseInt(data.value, 10);
                if (Number.isFinite(n) && n >= policy.generalChecks.minChars && n <= 60) {
                  patchPolicy({
                    generalChecks: { ...policy.generalChecks, maxChars: n },
                  });
                }
              }}
            />
          </div>

          <div className="wr-field-row">
            <label className="wr-field-label">
              {t('writingRulesStudio.titles.antiCloneModeLabel')}
            </label>
            <Select
              size="small"
              aria-label={t('writingRulesStudio.titles.antiCloneModeLabel')}
              data-testid="global-title-anti-clone"
              value={globalAntiClone}
              onChange={(_, data) =>
                patchPolicy({
                  defaultRule: {
                    ...(policy.defaultRule ?? {
                      enabled: true,
                      exampleTitles: [],
                      antiCloneMode: 'diverse_hooks',
                    }),
                    antiCloneMode: data.value as TitleAntiCloneMode,
                  },
                })
              }
            >
              <option value="diverse_hooks">
                {t('writingRulesStudio.titles.antiCloneModes.diverse_hooks')}
              </option>
              <option value="fixed_pattern_vary_core">
                {t('writingRulesStudio.titles.antiCloneModes.fixed_pattern_vary_core')}
              </option>
            </Select>
          </div>

          <div className="wr-field-row">
            <label className="wr-field-label">
              {t('writingRulesStudio.titles.presetStyleLabel')}
            </label>
            <Select
              size="small"
              aria-label={t('writingRulesStudio.titles.presetStyleLabel')}
              value={globalPresetId}
              onChange={(_, data) =>
                patchPolicy({
                  defaultRule: {
                    ...(policy.defaultRule ?? {
                      enabled: true,
                      exampleTitles: [],
                      antiCloneMode: globalAntiClone,
                    }),
                    presetCardId: data.value,
                  },
                })
              }
            >
              {allowedTitlePresets.map((p) => (
                <option key={p.presetId} value={p.presetId}>
                  {t('writingRulesStudio.titles.presetOptionFormat', {
                    label: resolveLocalizedTitlePresetLabel(p, t),
                    examples: p.examples.slice(0, 2).join(' / '),
                  })}
                </option>
              ))}
            </Select>
          </div>
        </div>

        <div className="wr-switch-wrap-row">
          <Switch
            label={t('writingRulesStudio.titles.banEmDash')}
            data-testid="switch-ban-em-dash"
            checked={policy.generalChecks.banEmDash}
            onChange={(_, data) =>
              patchPolicy({
                generalChecks: { ...policy.generalChecks, banEmDash: data.checked },
              })
            }
          />
          <Switch
            label={t('writingRulesStudio.titles.banColon')}
            data-testid="switch-ban-colon"
            checked={policy.generalChecks.banColon}
            onChange={(_, data) =>
              patchPolicy({
                generalChecks: { ...policy.generalChecks, banColon: data.checked },
              })
            }
          />
          <Switch
            label={t('writingRulesStudio.titles.banSubtitles')}
            checked={policy.generalChecks.banEmDashAndColonSubtitles}
            onChange={(_, data) =>
              patchPolicy({
                generalChecks: {
                  ...policy.generalChecks,
                  banEmDashAndColonSubtitles: data.checked,
                },
              })
            }
          />
          <Switch
            label={t('writingRulesStudio.titles.requireConcrete')}
            checked={policy.generalChecks.requireConcreteAnchor}
            onChange={(_, data) =>
              patchPolicy({
                generalChecks: {
                  ...policy.generalChecks,
                  requireConcreteAnchor: data.checked,
                },
              })
            }
          />
          <Switch
            label={t('writingRulesStudio.titles.antiSpoiler')}
            checked={policy.generalChecks.antiSpoilerLock}
            onChange={(_, data) =>
              patchPolicy({
                generalChecks: {
                  ...policy.generalChecks,
                  antiSpoilerLock: data.checked,
                },
              })
            }
          />
        </div>

        <div className="wr-blacklist-box">
          <div className="wr-col-label">{t('writingRulesStudio.titles.blacklistTitle')}</div>
          {policy.bannedTitlePatterns.length > 0 && (
            <TagGroup
              className="wr-tag-list"
              aria-label={t('writingRulesStudio.titles.blacklistTitle')}
              onDismiss={(_, data) =>
                patchPolicy({
                  bannedTitlePatterns: policy.bannedTitlePatterns.filter((p) => p !== data.value),
                })
              }
            >
              {policy.bannedTitlePatterns.map((pat) => (
                <Tag
                  key={pat}
                  value={pat}
                  size="small"
                  dismissible
                  data-banned-pattern={pat}
                  dismissIcon={{
                    'aria-label': `${t('writingRulesStudio.fiveStage.removeLine')} ${pat}`,
                  }}
                >
                  {pat}
                </Tag>
              ))}
            </TagGroup>
          )}
          <div className="wr-inline-add-row">
            <Input
              size="small"
              placeholder={t('writingRulesStudio.titles.blacklistPlaceholder')}
              aria-label={t('writingRulesStudio.titles.blacklistPlaceholder')}
              value={newBanned}
              onChange={(_, data) => setNewBanned(data.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  handleAddBanned();
                }
              }}
            />
            <Button size="small" appearance="secondary" onClick={handleAddBanned}>
              {t('writingRulesStudio.titles.addPatternBtn')}
            </Button>
          </div>
        </div>
      </div>

      {/* Per-Volume Rules */}
      <div className="wr-Subpanel">
        <div className="wr-subpanel-header">
          <span className="wr-subpanel-title">{t('writingRulesStudio.titles.volumesTitle')}</span>
          <Button
            size="small"
            appearance="secondary"
            data-testid="add-custom-volume-rule-btn"
            onClick={handleAddCustomVolume}
          >
            {t('writingRulesStudio.titles.addCustomVolumeBtn')}
          </Button>
        </div>

        {mergedVolumes.length === 0 ? (
          <p className="wr-muted-hint">{t('writingRulesStudio.titles.noVolumesHint')}</p>
        ) : (
          <div className="wr-volumes-list">
            {mergedVolumes.map(({ phaseId, rule: vol }) => {
              const titleText = vol.volumeLabelSnapshot || phaseId;
              const resolved = resolveEffectiveVolumeTitleRule(
                {
                  ...policy,
                  volumeOverrides: policy.volumeOverrides[phaseId]
                    ? policy.volumeOverrides
                    : { ...policy.volumeOverrides, [phaseId]: vol },
                },
                phaseId,
              );

              return (
                <div key={phaseId} className="wr-volume-card" data-volume-phase-id={phaseId}>
                  <div className="wr-volume-card-top">
                    <span className="wr-volume-title">{titleText}</span>
                    <Switch
                      label={t('writingRulesStudio.titles.volumeEnabled')}
                      checked={vol.enabled}
                      onChange={(_, data) =>
                        upsertVolumeRule(phaseId, titleText, (prev) => ({
                          ...prev,
                          enabled: data.checked,
                        }))
                      }
                    />
                  </div>

                  <div className="wr-title-controls-grid">
                    <div className="wr-field-row">
                      <label className="wr-field-label">
                        {t('writingRulesStudio.titles.volumePatternLabel')}
                      </label>
                      <Input
                        size="small"
                        aria-label={`${titleText} ${t('writingRulesStudio.titles.volumePatternLabel')}`}
                        value={vol.customRulePrompt ?? ''}
                        onChange={(_, data) =>
                          upsertVolumeRule(phaseId, titleText, (prev) => ({
                            ...prev,
                            enabled: true,
                            customRulePrompt: data.value.slice(0, 500),
                          }))
                        }
                      />
                    </div>

                    <div className="wr-field-row">
                      <label className="wr-field-label">
                        {t('writingRulesStudio.titles.antiCloneModeLabel')}
                      </label>
                      <Select
                        size="small"
                        aria-label={`${titleText} ${t('writingRulesStudio.titles.antiCloneModeLabel')}`}
                        data-testid={`volume-anti-clone-${phaseId}`}
                        value={vol.antiCloneMode}
                        onChange={(_, data) =>
                          upsertVolumeRule(phaseId, titleText, (prev) => ({
                            ...prev,
                            enabled: true,
                            antiCloneMode: data.value as TitleAntiCloneMode,
                          }))
                        }
                      >
                        <option value="diverse_hooks">
                          {t('writingRulesStudio.titles.antiCloneModes.diverse_hooks')}
                        </option>
                        <option value="fixed_pattern_vary_core">
                          {t('writingRulesStudio.titles.antiCloneModes.fixed_pattern_vary_core')}
                        </option>
                      </Select>
                    </div>
                  </div>

                  <div className="wr-volume-examples">
                    <div className="wr-col-label">
                      {t('writingRulesStudio.titles.volumeExamplesLabel')}
                    </div>
                    {vol.exampleTitles.length > 0 && (
                      <TagGroup
                        className="wr-tag-list"
                        aria-label={`${titleText} ${t('writingRulesStudio.titles.volumeExamplesLabel')}`}
                        onDismiss={(_, data) =>
                          upsertVolumeRule(phaseId, titleText, (prev) => ({
                            ...prev,
                            exampleTitles: prev.exampleTitles.filter((item) => item !== data.value),
                          }))
                        }
                      >
                        {vol.exampleTitles.map((ex) => (
                          <Tag
                            key={ex}
                            value={ex}
                            size="small"
                            dismissible
                            data-example-title={ex}
                            dismissIcon={{
                              'aria-label': `${t('writingRulesStudio.fiveStage.removeLine')} ${ex}`,
                            }}
                          >
                            {ex}
                          </Tag>
                        ))}
                      </TagGroup>
                    )}
                    <div className="wr-inline-add-row">
                      <Input
                        size="small"
                        data-testid={`volume-example-input-${phaseId}`}
                        placeholder={t('writingRulesStudio.titles.volumeExamplePlaceholder')}
                        aria-label={`${titleText} ${t('writingRulesStudio.titles.volumeExamplePlaceholder')}`}
                        value={exampleInputs[phaseId] ?? ''}
                        onChange={(_, data) =>
                          setExampleInputs((prev) => ({ ...prev, [phaseId]: data.value }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            handleAddExample(phaseId, titleText);
                          }
                        }}
                      />
                      <Button
                        size="small"
                        appearance="secondary"
                        data-testid={`volume-add-example-${phaseId}`}
                        onClick={() => handleAddExample(phaseId, titleText)}
                      >
                        {t('writingRulesStudio.titles.addExampleBtn')}
                      </Button>
                    </div>
                  </div>

                  {resolved.autoExemptions.length > 0 && (
                    <div
                      className="wr-smart-exemptions"
                      data-testid={`volume-smart-exemptions-${phaseId}`}
                    >
                      <FluentIcon name="sparkle" />
                      <span className="wr-smart-exemption-label">
                        {t('writingRulesStudio.titles.smartExemptionTitle')}:
                      </span>
                      <div className="wr-exemption-badges">
                        {resolved.autoExemptions.map((exKey) => (
                          <Badge
                            key={exKey}
                            size="small"
                            appearance="tint"
                            color="informative"
                            data-exemption-key={exKey}
                          >
                            {exKey === 'lengthRangeWidened'
                              ? t('writingRulesStudio.titles.exemptions.lengthRangeWidened', {
                                  min: resolved.minChars,
                                  max: resolved.maxChars,
                                })
                              : t(`writingRulesStudio.titles.exemptions.${exKey}`)}
                          </Badge>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
