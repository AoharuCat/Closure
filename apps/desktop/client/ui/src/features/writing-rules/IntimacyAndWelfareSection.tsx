import { useMemo } from 'react';
import {
  resolveEffectiveArousalGate,
  type AdultDictionTier,
  type AdultIntimacyEngineConfig,
  type AdultIntimacyTone,
  type ArousalGatePolicy,
  type PlatformCompliantWelfareConfig,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  MessageBarTitle,
  Radio,
  RadioGroup,
  Select,
  Switch,
  Textarea,
} from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { useAppStore } from '../../shared/store/appStore';
import {
  evaluateEnhancedReadiness,
  requestEnhancedGenerationFocus,
} from '../model-settings/rolesModel';
import { isR18UnlockedProfile } from './builtInSuites';

export interface IntimacyAndWelfareSectionProps {
  config: WritingRulesConfig;
  onChange: (next: WritingRulesConfig) => void;
  genreTags: readonly string[];
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function IntimacyAndWelfareSection({
  config,
  onChange,
  genreTags,
  t,
}: IntimacyAndWelfareSectionProps) {
  const modelConfig = useAppStore((s) => s.modelConfig);
  const openSettingsSection = useAppStore((s) => s.openSettingsSection);
  const enhancedReadiness = useMemo(() => evaluateEnhancedReadiness(modelConfig), [modelConfig]);
  const r18Unlocked = isR18UnlockedProfile(config.bookDistributionProfile);
  const isAdultNativeMode = config.bookDistributionProfile === 'adult_native_r18';

  const welfare = config.platformCompliantWelfare;
  const adult = config.adultIntimacy;
  const publicCeiling = config.publicPlatformCeiling ?? {
    sex: 'S2' as const,
    violence: 'V2' as const,
  };
  const publicSexTier: 'S0' | 'S1' | 'S2' =
    publicCeiling.sex === 'S0' || publicCeiling.sex === 'S1' ? publicCeiling.sex : 'S2';
  const resolvedGate = resolveEffectiveArousalGate(adult.arousalGatePolicy, genreTags);

  const patchWelfare = (partial: Partial<PlatformCompliantWelfareConfig>) => {
    onChange({
      ...config,
      platformCompliantWelfare: {
        ...welfare,
        ...partial,
      },
    });
  };

  const handlePublicSexTierChange = (nextTier: 'S0' | 'S1' | 'S2') => {
    onChange({
      ...config,
      publicPlatformCeiling: {
        ...publicCeiling,
        sex: nextTier,
      },
      platformCompliantWelfare: {
        ...welfare,
        methods: {
          ...welfare.methods,
          ...(nextTier === 'S1' ? { curtainFallMorningAfter: false } : {}),
        },
      },
    });
  };

  const isMethodEffectivelyChecked = (
    methodKey: keyof PlatformCompliantWelfareConfig['methods'],
  ): boolean => {
    if (!welfare.methods[methodKey]) return false;
    if (publicSexTier === 'S0') return false;
    if (methodKey === 'curtainFallMorningAfter') return publicSexTier === 'S2';
    return true;
  };

  const handleToggleWelfareMethod = (
    methodKey: keyof PlatformCompliantWelfareConfig['methods'],
    checked: boolean,
  ) => {
    let nextSexTier = publicCeiling.sex;
    if (checked) {
      if (
        methodKey === 'curtainFallMorningAfter' &&
        (publicSexTier === 'S0' || publicSexTier === 'S1')
      ) {
        nextSexTier = 'S2';
      } else if (publicSexTier === 'S0') {
        nextSexTier = 'S1';
      }
    }
    onChange({
      ...config,
      publicPlatformCeiling: {
        ...publicCeiling,
        sex: nextSexTier,
      },
      platformCompliantWelfare: {
        ...welfare,
        methods: {
          ...welfare.methods,
          [methodKey]: checked,
        },
      },
    });
  };

  const patchAdult = (partial: Partial<AdultIntimacyEngineConfig>) => {
    onChange({
      ...config,
      adultIntimacy: {
        ...adult,
        ...partial,
      },
    });
  };

  return (
    <section className="wr-section" data-testid="intimacy-welfare-section">
      {/* Part 1: Platform-Compliant Welfare 5 Methods */}
      <div className="wr-Subpanel" data-testid="platform-welfare-panel">
        <div className="wr-subpanel-header">
          <div>
            <h2 className="wr-section-title">{t('writingRulesStudio.intimacy.welfareTitle')}</h2>
            <p className="wr-section-desc">{t('writingRulesStudio.intimacy.welfareDesc')}</p>
          </div>
          <Switch
            label={t('writingRulesStudio.intimacy.welfareEnabled')}
            checked={welfare.enabled}
            onChange={(_, data) => patchWelfare({ enabled: data.checked })}
          />
        </div>

        <div className="wr-title-controls-grid">
          <div className="wr-field-row">
            <label className="wr-field-label" htmlFor="wr-public-sex-ceiling-select">
              {t('writingRulesStudio.intimacy.ceilingLabel')}
            </label>
            <Select
              id="wr-public-sex-ceiling-select"
              size="small"
              aria-label={t('writingRulesStudio.intimacy.ceilingLabel')}
              data-testid="public-platform-sex-ceiling-select"
              disabled={!welfare.enabled}
              value={publicSexTier}
              onChange={(_, data) => handlePublicSexTierChange(data.value as 'S0' | 'S1' | 'S2')}
            >
              <option value="S0">{t('writingRulesStudio.intimacy.ceilingOptions.S0')}</option>
              <option value="S1">{t('writingRulesStudio.intimacy.ceilingOptions.S1')}</option>
              <option value="S2">{t('writingRulesStudio.intimacy.ceilingOptions.S2')}</option>
            </Select>
          </div>
        </div>

        <div className="wr-switch-wrap-row">
          <Switch
            label={t('writingRulesStudio.intimacy.sandwichRelay')}
            disabled={!welfare.enabled}
            checked={welfare.sandwichRelayS0ToS2}
            onChange={(_, data) => patchWelfare({ sandwichRelayS0ToS2: data.checked })}
          />
          <Switch
            label={t('writingRulesStudio.intimacy.autoAuditPrecheck')}
            disabled={!welfare.enabled}
            checked={welfare.autoAuditRedlinePrecheck}
            onChange={(_, data) => patchWelfare({ autoAuditRedlinePrecheck: data.checked })}
          />
        </div>

        <div className="wr-welfare-methods-grid">
          {(
            [
              'safeZoneDisplacement',
              'objectiveCorrelativeImagery',
              'draperyTensionFraming',
              'composureCrack',
              'curtainFallMorningAfter',
            ] as const
          ).map((methodKey) => (
            <Switch
              key={methodKey}
              data-testid={`welfare-method-${methodKey}`}
              disabled={!welfare.enabled}
              label={t(`writingRulesStudio.intimacy.methods.${methodKey}`)}
              checked={isMethodEffectivelyChecked(methodKey)}
              onChange={(_, data) => handleToggleWelfareMethod(methodKey, data.checked)}
            />
          ))}
        </div>
      </div>

      {/* Part 2: Adaptive Native R18 Deep Scene Control Panel (physically hidden on all-ages projects) */}
      {r18Unlocked ? (
        <div className="wr-Subpanel" data-testid="adult-r18-panel">
          <div className="wr-subpanel-header">
            <div>
              <h2 className="wr-section-title">{t('writingRulesStudio.intimacy.r18Title')}</h2>
              <p className="wr-section-desc">{t('writingRulesStudio.intimacy.r18Desc')}</p>
            </div>
            <InlineNotice intent="neutral" compact data-testid="resolved-arousal-gate-badge">
              {t('writingRulesStudio.intimacy.arousalGateResolved', {
                resolved: t(`writingRulesStudio.intimacy.arousalGateOptions.${resolvedGate}`),
              })}
            </InlineNotice>
          </div>

          {isAdultNativeMode && !enhancedReadiness.r18ReadyForAdultMode ? (
            <MessageBar
              layout="multiline"
              intent="warning"
              data-testid="intimacy-r18-enhanced-guide"
            >
              <MessageBarBody>
                <MessageBarTitle>{t('modelRoles.r18ReadinessBannerTitle')}</MessageBarTitle>{' '}
                {t('modelRoles.r18ReadinessMissingDesc')}
              </MessageBarBody>
              <MessageBarActions>
                <Button
                  type="button"
                  size="small"
                  appearance="secondary"
                  icon={<FluentIcon name="settings" />}
                  data-testid="intimacy-r18-jump-btn"
                  onClick={() => {
                    requestEnhancedGenerationFocus();
                    openSettingsSection('agent');
                  }}
                >
                  {t('modelRoles.r18ReadinessJumpAction')}
                </Button>
              </MessageBarActions>
            </MessageBar>
          ) : null}

          <div className="wr-title-controls-grid">
            <div className="wr-field-row">
              <label className="wr-field-label">
                {t('writingRulesStudio.intimacy.arousalGateLabel')}
              </label>
              <Select
                size="small"
                aria-label={t('writingRulesStudio.intimacy.arousalGateLabel')}
                data-testid="r18-arousal-gate-select"
                value={adult.arousalGatePolicy}
                onChange={(_, data) =>
                  patchAdult({ arousalGatePolicy: data.value as ArousalGatePolicy })
                }
              >
                <option value="auto">
                  {t('writingRulesStudio.intimacy.arousalGateOptions.auto')}
                </option>
                <option value="strict_narrative">
                  {t('writingRulesStudio.intimacy.arousalGateOptions.strict_narrative')}
                </option>
                <option value="flexible_romance">
                  {t('writingRulesStudio.intimacy.arousalGateOptions.flexible_romance')}
                </option>
                <option value="unrestricted_erotica">
                  {t('writingRulesStudio.intimacy.arousalGateOptions.unrestricted_erotica')}
                </option>
              </Select>
            </div>

            <div className="wr-field-row">
              <label className="wr-field-label">
                {t('writingRulesStudio.intimacy.dictionTierLabel')}
              </label>
              <Select
                size="small"
                aria-label={t('writingRulesStudio.intimacy.dictionTierLabel')}
                data-testid="r18-diction-tier-select"
                value={adult.dictionTier}
                onChange={(_, data) => patchAdult({ dictionTier: data.value as AdultDictionTier })}
              >
                <option value="direct_candid">
                  {t('writingRulesStudio.intimacy.dictionOptions.direct_candid')}
                </option>
                <option value="literary_implicit">
                  {t('writingRulesStudio.intimacy.dictionOptions.literary_implicit')}
                </option>
              </Select>
            </div>
          </div>

          <div className="wr-subtone-block">
            <div className="wr-col-label">{t('writingRulesStudio.intimacy.subtoneLabel')}</div>
            <RadioGroup
              value={adult.intimacyTone}
              aria-label={t('writingRulesStudio.intimacy.subtoneLabel')}
              onChange={(_, data) => patchAdult({ intimacyTone: data.value as AdultIntimacyTone })}
            >
              {(
                [
                  'gentle_mutual',
                  'power_tension_yielding',
                  'lush_sensory_gaze',
                  'unbridled_passion',
                ] as const
              ).map((tone) => (
                <Radio
                  key={tone}
                  value={tone}
                  data-testid={`r18-subtone-${tone}`}
                  label={t(`writingRulesStudio.intimacy.subtoneOptions.${tone}`)}
                />
              ))}
            </RadioGroup>
          </div>

          <div className="wr-switch-wrap-row">
            <Switch
              label={t('writingRulesStudio.intimacy.banCringeLock')}
              checked={adult.banCringeEuphemismsAndClinicalList}
              onChange={(_, data) =>
                patchAdult({ banCringeEuphemismsAndClinicalList: data.checked })
              }
            />
            <Switch
              label={t('writingRulesStudio.intimacy.multiBeatLock')}
              checked={adult.multiBeatNoFastForward}
              onChange={(_, data) => patchAdult({ multiBeatNoFastForward: data.checked })}
            />
            <Switch
              label={t('writingRulesStudio.intimacy.earsideAsmr')}
              data-testid="r18-earside-asmr-switch"
              checked={adult.earsideAsmr}
              onChange={(_, data) => patchAdult({ earsideAsmr: data.checked })}
            />
          </div>

          <div className="wr-kinematics-box" data-testid="physical-kinematics-box">
            <div className="wr-subpanel-header">
              <span className="wr-col-label">
                {t('writingRulesStudio.intimacy.kinematicsTitle')}
              </span>
              <Switch
                label={t('writingRulesStudio.intimacy.kinematicsEnabled')}
                data-testid="kinematics-master-switch"
                checked={adult.physicalKinematicsCheck.enabled}
                onChange={(_, data) =>
                  patchAdult({
                    physicalKinematicsCheck: {
                      ...adult.physicalKinematicsCheck,
                      enabled: data.checked,
                    },
                  })
                }
              />
            </div>
            <div className="wr-welfare-methods-grid">
              {(
                [
                  'heightAndBuildDiff',
                  'weightBearingSupport',
                  'fourHandsOccupationLock',
                  'clothingStateContinuity',
                ] as const
              ).map((kKey) => (
                <Switch
                  key={kKey}
                  data-testid={`kinematics-${kKey}`}
                  disabled={!adult.physicalKinematicsCheck.enabled}
                  label={t(`writingRulesStudio.intimacy.kinematics.${kKey}`)}
                  checked={adult.physicalKinematicsCheck[kKey]}
                  onChange={(_, data) =>
                    patchAdult({
                      physicalKinematicsCheck: {
                        ...adult.physicalKinematicsCheck,
                        [kKey]: data.checked,
                      },
                    })
                  }
                />
              ))}
            </div>
          </div>

          <div className="wr-whitebox-pref-box">
            <label className="wr-col-label" htmlFor="wr-r18-whitebox-prompt">
              {t('writingRulesStudio.intimacy.whiteBoxPromptLabel')}
            </label>
            <Textarea
              id="wr-r18-whitebox-prompt"
              data-testid="r18-whitebox-prompt"
              resize="vertical"
              rows={3}
              maxLength={800}
              placeholder={t('writingRulesStudio.intimacy.whiteBoxPromptPlaceholder')}
              value={adult.whiteBoxPreferencePrompt}
              onChange={(_, data) => patchAdult({ whiteBoxPreferencePrompt: data.value })}
            />
          </div>
        </div>
      ) : null}
    </section>
  );
}
