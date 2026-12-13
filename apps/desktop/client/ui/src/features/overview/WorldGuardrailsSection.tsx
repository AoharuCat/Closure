import { useEffect, useState } from 'react';
import type { z } from 'zod';
import {
  SPECIALIZED_GUARDRAIL_MODULE_KEYS,
  buildRecommendedWorldGuardrails,
  resolveVisibleGuardrailModules,
  type BookDistributionProfile,
  type creativeBriefSchema,
  type PowerTierAnchor,
  type SpecializedGuardrailModuleKey,
  type WorldGuardrails,
  type worldSettingSchema,
} from '@closure/shared-contracts';
import { AddRegular, DismissRegular } from '@fluentui/react-icons';
import {
  Badge,
  Button,
  Checkbox,
  Field,
  FluentIcon,
  Input,
  Switch,
} from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { useToastStore } from '../../shared/store/toastStore';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';

type WorldSetting = z.infer<typeof worldSettingSchema>;
type CreativeBrief = z.infer<typeof creativeBriefSchema>;
type Props = { bookDistributionProfile: BookDistributionProfile };
type GuardrailModuleKey =
  | 'rationalAntagonistAndAntiSycophancy'
  | 'reversalThreeConditions'
  | 'antiDeusExMachinaAndSanderson'
  | SpecializedGuardrailModuleKey;

const FORESHADOW_COUNT_OPTIONS = [1, 2, 3, 4, 5] as const;

function resolvePresetPackLabel(
  packId: string | undefined,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const normalizedKey = (packId ?? 'universal-core').replace(/-/g, '_');
  const i18nKey = `overviewSetup.presetPack_${normalizedKey}`;
  const translated = t(i18nKey);
  if (!translated || translated === i18nKey || translated.startsWith('overviewSetup.presetPack_')) {
    return t('overviewSetup.presetPack_universal_core');
  }
  return translated;
}

export function WorldGuardrailsSection({ bookDistributionProfile }: Props) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);

  const currentProject = useAppStore((s) => s.currentProject);
  const projectPath = currentProject?.path;
  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);
  const worldSetting = useAppStore((s) => s.creativeFields.world_setting) as
    | WorldSetting
    | undefined;
  const creativeBrief = useAppStore((s) => s.creativeFields.creative_brief) as
    | CreativeBrief
    | undefined;
  const updateField = useAppStore((s) => s.updateField);
  const setAgentPanelOpen = useAppStore((s) => s.setAgentPanelOpen);
  const sendAgentMessage = useAppStore((s) => s.sendAgentMessage);
  const activeSessionRunning = useAppStore((s) => s.activeSessionRunning);
  const agentRunStates = useAppStore((s) => s.agentRunStates);

  // Outer block and every guardrail card start collapsed by default (never auto-expand by `enabled`).
  const [sectionExpanded, setSectionExpanded] = useState(false);
  const [showAllSpecialized, setShowAllSpecialized] = useState(false);
  const [expandedCards, setExpandedCards] = useState<Partial<Record<string, boolean>>>({});
  const [lastAppliedPackLabel, setLastAppliedPackLabel] = useState<string | null>(null);

  const [tierNameInput, setTierNameInput] = useState('');
  const [tierBenchmarkInput, setTierBenchmarkInput] = useState('');
  const [tierScarcityInput, setTierScarcityInput] = useState('');
  const [macroEventInput, setMacroEventInput] = useState('');
  const [coreRuleInput, setCoreRuleInput] = useState('');

  useEffect(() => {
    setSectionExpanded(false);
    setShowAllSpecialized(false);
    setExpandedCards({});
    setLastAppliedPackLabel(null);
  }, [projectPath]);

  const isCardExpanded = (moduleKey: string): boolean => Boolean(expandedCards[moduleKey]);
  const toggleCardExpanded = (moduleKey: string) =>
    setExpandedCards((prev) => ({ ...prev, [moduleKey]: !prev[moduleKey] }));

  const guardrails: WorldGuardrails = worldSetting?.world_guardrails ?? {};
  const isProjectRunActive =
    activeSessionRunning ||
    (Boolean(projectPath) &&
      Object.values(agentRunStates ?? {}).some(
        (run) => run?.phase === 'running' && sameProjectPath(run.projectPath, projectPath),
      ));

  const presetContext = {
    genreTags: creativeBrief?.genre_tags ?? [],
    genre: creativeBrief?.genre,
    audience: creativeBrief?.audience,
    powerSystemType: creativeBrief?.power_system_type,
    bookDistributionProfile,
    existingGuardrails: worldSetting?.world_guardrails ?? null,
  };

  const autoVisibleKeys = resolveVisibleGuardrailModules(presetContext);
  const autoVisibleSpecialized = SPECIALIZED_GUARDRAIL_MODULE_KEYS.filter((k) =>
    autoVisibleKeys.includes(k),
  );
  const hiddenSpecializedCount =
    SPECIALIZED_GUARDRAIL_MODULE_KEYS.length - autoVisibleSpecialized.length;
  const displayedSpecialized: readonly SpecializedGuardrailModuleKey[] = showAllSpecialized
    ? SPECIALIZED_GUARDRAIL_MODULE_KEYS
    : autoVisibleSpecialized;

  const commitGuardrails = (nextGuardrails: WorldGuardrails) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    updateField('world_setting', { ...(worldSetting ?? {}), world_guardrails: nextGuardrails });
  };

  const handleApplyRecommendedPreset = () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const recommended = buildRecommendedWorldGuardrails(presetContext);
    const existingPower = guardrails.powerAndMapGuard;
    const existingCanon = guardrails.canonAndRuleGuard;
    const merged: WorldGuardrails = {
      ...recommended,
      powerAndMapGuard: recommended.powerAndMapGuard
        ? {
            ...recommended.powerAndMapGuard,
            tierAnchors: existingPower?.tierAnchors?.length
              ? existingPower.tierAnchors
              : recommended.powerAndMapGuard.tierAnchors,
            ...(existingPower?.ceilingSummary
              ? { ceilingSummary: existingPower.ceilingSummary }
              : {}),
            ...(existingPower?.socialReferenceConstant
              ? { socialReferenceConstant: existingPower.socialReferenceConstant }
              : {}),
          }
        : recommended.powerAndMapGuard,
      canonAndRuleGuard: recommended.canonAndRuleGuard
        ? {
            ...recommended.canonAndRuleGuard,
            immutableMacroEvents: existingCanon?.immutableMacroEvents?.length
              ? existingCanon.immutableMacroEvents
              : recommended.canonAndRuleGuard.immutableMacroEvents,
            immutableCoreRules: existingCanon?.immutableCoreRules?.length
              ? existingCanon.immutableCoreRules
              : recommended.canonAndRuleGuard.immutableCoreRules,
          }
        : recommended.canonAndRuleGuard,
    };

    // Keep collapsed state after applying preset so the overview stays compact.
    setExpandedCards({});
    commitGuardrails(merged);
    const packLabel = resolvePresetPackLabel(merged.presetPackId, t);
    setLastAppliedPackLabel(packLabel);
    showToast(t('overviewSetup.guardrailsPresetAppliedToast', { packLabel }), 'success');
  };

  const handleAskWorkbenchFiveQuestions = () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (isProjectRunActive) return;
    setAgentPanelOpen(true);
    void sendAgentMessage(t('overviewSetup.guardrailsAskAiPrompt'));
  };

  const guardA = guardrails.rationalAntagonistAndAntiSycophancy;
  const guardAEnabled = Boolean(guardA?.enabled);
  const updateGuardA = (
    patch: Partial<NonNullable<WorldGuardrails['rationalAntagonistAndAntiSycophancy']>>,
  ) => {
    setLastAppliedPackLabel(null);
    commitGuardrails({
      ...guardrails,
      rationalAntagonistAndAntiSycophancy: {
        enabled: guardA?.enabled ?? true,
        antiSycophancy: guardA?.antiSycophancy ?? true,
        boundedRationalityVillains: guardA?.boundedRationalityVillains ?? true,
        independentNpcAgendas: guardA?.independentNpcAgendas ?? true,
        ...(guardA?.defaultResourceHierarchyRule
          ? { defaultResourceHierarchyRule: guardA.defaultResourceHierarchyRule }
          : {}),
        ...(guardA?.notes ? { notes: guardA.notes } : {}),
        ...patch,
      },
    });
  };

  const guardB = guardrails.reversalThreeConditions;
  const guardBEnabled = Boolean(guardB?.enabled);
  const updateGuardB = (
    patch: Partial<NonNullable<WorldGuardrails['reversalThreeConditions']>>,
  ) => {
    setLastAppliedPackLabel(null);
    commitGuardrails({
      ...guardrails,
      reversalThreeConditions: {
        enabled: guardB?.enabled ?? true,
        requireInterestOrCognitionShift: guardB?.requireInterestOrCognitionShift ?? true,
        minForeshadowCount: guardB?.minForeshadowCount ?? 2,
        requireMatchingHeavyCost: guardB?.requireMatchingHeavyCost ?? true,
        ...(guardB?.customBottomLine ? { customBottomLine: guardB.customBottomLine } : {}),
        ...patch,
      },
    });
  };

  const guardC = guardrails.antiDeusExMachinaAndSanderson;
  const guardCEnabled = Boolean(guardC?.enabled);
  const updateGuardC = (
    patch: Partial<NonNullable<WorldGuardrails['antiDeusExMachinaAndSanderson']>>,
  ) => {
    setLastAppliedPackLabel(null);
    commitGuardrails({
      ...guardrails,
      antiDeusExMachinaAndSanderson: {
        enabled: guardC?.enabled ?? true,
        forbidUnplantedSaviorOrPower: guardC?.forbidUnplantedSaviorOrPower ?? true,
        enforceThreeLegalEntrances: guardC?.enforceThreeLegalEntrances ?? true,
        preferDepthOverNewSystems: guardC?.preferDepthOverNewSystems ?? true,
        ...(guardC?.notes ? { notes: guardC.notes } : {}),
        ...patch,
      },
    });
  };

  const guardD = guardrails.powerAndMapGuard;
  const guardDEnabled = Boolean(guardD?.enabled);
  const updateGuardD = (patch: Partial<NonNullable<WorldGuardrails['powerAndMapGuard']>>) => {
    setLastAppliedPackLabel(null);
    commitGuardrails({
      ...guardrails,
      powerAndMapGuard: {
        enabled: guardD?.enabled ?? true,
        tierAnchors: guardD?.tierAnchors ?? [],
        ...(guardD?.ceilingSummary ? { ceilingSummary: guardD.ceilingSummary } : {}),
        ...(guardD?.socialReferenceConstant
          ? { socialReferenceConstant: guardD.socialReferenceConstant }
          : {}),
        ...(guardD?.crossTierRule ? { crossTierRule: guardD.crossTierRule } : {}),
        ...(guardD?.mapTransitionRule ? { mapTransitionRule: guardD.mapTransitionRule } : {}),
        ...patch,
      },
    });
  };

  const addPowerTierAnchor = () => {
    const tierName = tierNameInput.trim();
    const concreteBenchmark = tierBenchmarkInput.trim();
    const scarcityNote = tierScarcityInput.trim();
    if (!tierName || !concreteBenchmark) return;
    const entry: PowerTierAnchor = {
      tierName,
      concreteBenchmark,
      ...(scarcityNote ? { scarcityNote } : {}),
    };
    updateGuardD({ enabled: true, tierAnchors: [...(guardD?.tierAnchors ?? []), entry] });
    setTierNameInput('');
    setTierBenchmarkInput('');
    setTierScarcityInput('');
  };

  const guardE = guardrails.romanceAndPersonaGuard;
  const guardEEnabled = Boolean(guardE?.enabled);
  const updateGuardE = (patch: Partial<NonNullable<WorldGuardrails['romanceAndPersonaGuard']>>) => {
    setLastAppliedPackLabel(null);
    commitGuardrails({
      ...guardrails,
      romanceAndPersonaGuard: {
        enabled: guardE?.enabled ?? true,
        antiLoveBrainOoc: guardE?.antiLoveBrainOoc ?? true,
        forbidArtificialMisunderstanding: guardE?.forbidArtificialMisunderstanding ?? true,
        ...(guardE?.intimacyPersonaAnchor
          ? { intimacyPersonaAnchor: guardE.intimacyPersonaAnchor }
          : {}),
        ...patch,
      },
    });
  };

  const guardF = guardrails.canonAndRuleGuard;
  const guardFEnabled = Boolean(guardF?.enabled);
  const updateGuardF = (patch: Partial<NonNullable<WorldGuardrails['canonAndRuleGuard']>>) => {
    setLastAppliedPackLabel(null);
    commitGuardrails({
      ...guardrails,
      canonAndRuleGuard: {
        enabled: guardF?.enabled ?? true,
        immutableMacroEvents: guardF?.immutableMacroEvents ?? [],
        immutableCoreRules: guardF?.immutableCoreRules ?? [],
        ...(guardF?.butterflyConservationRule
          ? { butterflyConservationRule: guardF.butterflyConservationRule }
          : {}),
        ...patch,
      },
    });
  };

  const addUniqueGuardFItem = (
    field: 'immutableMacroEvents' | 'immutableCoreRules',
    rawValue: string,
    clearInput: () => void,
  ) => {
    const trimmed = rawValue.trim();
    if (!trimmed) return;
    const existing = guardF?.[field] ?? [];
    if (!existing.includes(trimmed)) {
      updateGuardF({ enabled: true, [field]: [...existing, trimmed] });
    }
    clearInput();
  };

  const activePackLabel = guardrails.presetPackId
    ? resolvePresetPackLabel(guardrails.presetPackId, t)
    : null;
  const visibleModuleStates: Array<{ key: GuardrailModuleKey; enabled: boolean }> = [
    { key: 'rationalAntagonistAndAntiSycophancy', enabled: guardAEnabled },
    { key: 'reversalThreeConditions', enabled: guardBEnabled },
    { key: 'antiDeusExMachinaAndSanderson', enabled: guardCEnabled },
    ...displayedSpecialized.map((key) => ({
      key,
      enabled:
        key === 'powerAndMapGuard'
          ? guardDEnabled
          : key === 'romanceAndPersonaGuard'
            ? guardEEnabled
            : guardFEnabled,
    })),
  ];
  const enabledModules = visibleModuleStates.filter((item) => item.enabled);

  const renderTextField = (
    labelKey: string,
    placeholderKey: string,
    value: string,
    onChangeValue: (next: string | undefined) => void,
  ) => (
    <Field label={t(labelKey)}>
      <Input
        size="small"
        aria-label={t(labelKey)}
        placeholder={t(placeholderKey)}
        value={value}
        onChange={(_, data) => onChangeValue(data.value || undefined)}
      />
    </Field>
  );

  const renderStringListEditor = (opts: {
    labelKey: string;
    placeholderKey: string;
    addBtnKey: string;
    items: readonly string[];
    inputValue: string;
    setInputValue: (val: string) => void;
    onAdd: () => void;
    onRemove: (idx: number) => void;
  }) => (
    <div className="overview-guardrail-card__sublist">
      <span className="overview-guardrail-card__inline-label">{t(opts.labelKey)}</span>
      {opts.items.length > 0 ? (
        <ul className="overview-guardrail-card__list">
          {opts.items.map((item, idx) => (
            <li key={`${item}-${idx}`} className="overview-guardrail-card__list-item">
              <span>{item}</span>
              <Button
                size="small"
                appearance="subtle"
                icon={<DismissRegular />}
                aria-label={t('overviewSetup.guardF_removeItemAria', { item })}
                onClick={() => opts.onRemove(idx)}
              />
            </li>
          ))}
        </ul>
      ) : null}
      <div className="overview-contract-add-row">
        <Input
          size="small"
          aria-label={t(opts.labelKey)}
          placeholder={t(opts.placeholderKey)}
          value={opts.inputValue}
          onChange={(_, data) => opts.setInputValue(data.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              opts.onAdd();
            }
          }}
        />
        <Button
          size="small"
          icon={<AddRegular />}
          disabled={!opts.inputValue.trim()}
          onClick={opts.onAdd}
        >
          {t(opts.addBtnKey)}
        </Button>
      </div>
    </div>
  );

  const renderGuardrailCard = (
    moduleKey: GuardrailModuleKey,
    titleKey: string,
    summaryKey: string,
    enabled: boolean,
    onToggleEnabled: (checked: boolean) => void,
    body: React.ReactNode,
  ) => {
    const titleText = t(titleKey);
    const expanded = isCardExpanded(moduleKey);
    return (
      <div
        className={`overview-guardrail-card${enabled ? ' is-enabled' : ''}${expanded ? ' is-expanded' : ''}`}
        data-guardrail-module={moduleKey}
      >
        <div className="overview-guardrail-card__head">
          <button
            type="button"
            className="overview-guardrail-card__disclosure"
            data-guardrail-disclosure={moduleKey}
            aria-expanded={expanded}
            aria-controls={expanded ? `guardrail-body-${moduleKey}` : undefined}
            aria-label={t(
              expanded
                ? 'overviewSetup.guardrailCardCollapseAria'
                : 'overviewSetup.guardrailCardExpandAria',
              { title: titleText },
            )}
            onClick={() => toggleCardExpanded(moduleKey)}
          >
            <FluentIcon
              name="chevronRight"
              className={`overview-guardrail-card__chevron overview-chevron--right${expanded ? ' is-open' : ''}`}
            />
            <span className="overview-guardrail-card__head-text">
              <span className="overview-guardrail-card__title">{titleText}</span>
              <span className="overview-guardrail-card__desc">{t(summaryKey)}</span>
            </span>
          </button>
          <Switch
            aria-label={titleText}
            checked={enabled}
            onChange={(_, data) => onToggleEnabled(data.checked)}
          />
        </div>
        <CollapseMotion visible={expanded}>
          <div id={`guardrail-body-${moduleKey}`} className="overview-collapse-host">
            <div className="overview-guardrail-card__body">{body}</div>
          </div>
        </CollapseMotion>
      </div>
    );
  };

  return (
    <section
      className={`overview-guardrails closure-card${sectionExpanded ? ' is-expanded' : ' is-collapsed'}`}
      data-testid="world-guardrails-section"
    >
      <div className="overview-guardrails__header">
        <div className="overview-guardrails__title-block">
          <div className="overview-guardrails__title-row">
            <h3 className="overview-section-title">{t('overviewSetup.guardrailsTitle')}</h3>
            {enabledModules.length > 0 ? (
              <Badge appearance="tint" color="brand" data-testid="guardrails-enabled-count-badge">
                {t('overviewSetup.guardrailsEnabledCount', {
                  enabled: enabledModules.length,
                  total: visibleModuleStates.length,
                })}
              </Badge>
            ) : null}
            {lastAppliedPackLabel ? (
              <Badge appearance="tint" color="success" data-testid="guardrails-applied-feedback">
                {t('overviewSetup.guardrailsPresetJustApplied', {
                  packLabel: lastAppliedPackLabel,
                })}
              </Badge>
            ) : activePackLabel ? (
              <Badge appearance="outline" color="informative">
                {activePackLabel}
              </Badge>
            ) : null}
          </div>

          {enabledModules.length > 0 ? (
            <div
              className="overview-guardrails__summary-strip"
              data-testid="guardrails-summary-strip"
            >
              {enabledModules.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className="overview-guardrails__summary-chip"
                  data-guardrail-summary-chip={item.key}
                  onClick={() => {
                    setSectionExpanded(true);
                    setExpandedCards((prev) => ({ ...prev, [item.key]: true }));
                  }}
                >
                  <FluentIcon name="check" className="overview-guardrails__summary-chip-icon" />
                  <span>{t(`overviewSetup.guardShort_${item.key}`)}</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>

        <div className="overview-guardrails__actions">
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="sparkle" />}
            data-testid="guardrails-apply-preset-btn"
            onClick={handleApplyRecommendedPreset}
          >
            {t('overviewSetup.guardrailsApplyPresetBtn')}
          </Button>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="bot" />}
            disabled={isProjectRunActive}
            data-testid="guardrails-ask-ai-btn"
            title={isProjectRunActive ? t('overviewSetup.guardrailsAskAiBusyHint') : undefined}
            onClick={handleAskWorkbenchFiveQuestions}
          >
            {t('overviewSetup.guardrailsAskAiBtn')}
          </Button>
          <Button
            size="small"
            appearance="secondary"
            className="overview-deck-toggle-btn overview-guardrails__toggle-btn"
            data-testid="guardrails-section-toggle-btn"
            aria-expanded={sectionExpanded}
            aria-controls={sectionExpanded ? 'world-guardrails-section-body' : undefined}
            icon={
              <FluentIcon
                name="chevronDown"
                className={`overview-chevron${sectionExpanded ? ' is-open' : ''}`}
              />
            }
            iconPosition="after"
            onClick={() => setSectionExpanded((prev) => !prev)}
          >
            {sectionExpanded
              ? t('overviewSetup.guardrailsCollapseBtn')
              : t('overviewSetup.guardrailsExpandBtn')}
          </Button>
        </div>
      </div>

      <CollapseMotion visible={sectionExpanded}>
        <div id="world-guardrails-section-body" className="overview-collapse-host">
          <div className="overview-guardrails__body">
            <p className="overview-guardrails__subtitle">{t('overviewSetup.guardrailsSubtitle')}</p>

            <div className="overview-guardrails__group">
              <span className="overview-contract-label">
                {t('overviewSetup.guardrailsCoreGroupLabel')}
              </span>
              <div className="overview-guardrails__grid">
                {renderGuardrailCard(
                  'rationalAntagonistAndAntiSycophancy',
                  'overviewSetup.guardA_title',
                  'overviewSetup.guardA_summary',
                  guardAEnabled,
                  (checked) => updateGuardA({ enabled: checked }),
                  <>
                    <Checkbox
                      label={t('overviewSetup.guardA_antiSycophancy')}
                      checked={guardA?.antiSycophancy ?? true}
                      onChange={(_, d) => updateGuardA({ antiSycophancy: Boolean(d.checked) })}
                    />
                    <Checkbox
                      label={t('overviewSetup.guardA_boundedRationality')}
                      checked={guardA?.boundedRationalityVillains ?? true}
                      onChange={(_, d) =>
                        updateGuardA({ boundedRationalityVillains: Boolean(d.checked) })
                      }
                    />
                    <Checkbox
                      label={t('overviewSetup.guardA_independentAgendas')}
                      checked={guardA?.independentNpcAgendas ?? true}
                      onChange={(_, d) =>
                        updateGuardA({ independentNpcAgendas: Boolean(d.checked) })
                      }
                    />
                    {renderTextField(
                      'overviewSetup.guardA_hierarchyLabel',
                      'overviewSetup.guardA_hierarchyPlaceholder',
                      guardA?.defaultResourceHierarchyRule ?? '',
                      (val) => updateGuardA({ defaultResourceHierarchyRule: val }),
                    )}
                  </>,
                )}

                {renderGuardrailCard(
                  'reversalThreeConditions',
                  'overviewSetup.guardB_title',
                  'overviewSetup.guardB_summary',
                  guardBEnabled,
                  (checked) => updateGuardB({ enabled: checked }),
                  <>
                    <Checkbox
                      label={t('overviewSetup.guardB_requireShift')}
                      checked={guardB?.requireInterestOrCognitionShift ?? true}
                      onChange={(_, d) =>
                        updateGuardB({ requireInterestOrCognitionShift: Boolean(d.checked) })
                      }
                    />
                    <Checkbox
                      label={t('overviewSetup.guardB_requireCost')}
                      checked={guardB?.requireMatchingHeavyCost ?? true}
                      onChange={(_, d) =>
                        updateGuardB({ requireMatchingHeavyCost: Boolean(d.checked) })
                      }
                    />
                    <div className="overview-guardrail-card__inline-row">
                      <span className="overview-guardrail-card__inline-label">
                        {t('overviewSetup.guardB_minForeshadowLabel')}
                      </span>
                      <SegmentedControl
                        variant="pill"
                        size="md"
                        className="overview-guardrail-card__pills"
                        aria-label={t('overviewSetup.guardB_minForeshadowLabel')}
                        value={String(guardB?.minForeshadowCount ?? 2)}
                        onChange={(val) =>
                          updateGuardB({
                            minForeshadowCount: Number(
                              val,
                            ) as (typeof FORESHADOW_COUNT_OPTIONS)[number],
                          })
                        }
                        options={FORESHADOW_COUNT_OPTIONS.map((num) => ({
                          value: String(num),
                          label: t('overviewSetup.guardB_minForeshadowUnit', { count: num }),
                        }))}
                      />
                    </div>
                    {renderTextField(
                      'overviewSetup.guardB_bottomLineLabel',
                      'overviewSetup.guardB_bottomLinePlaceholder',
                      guardB?.customBottomLine ?? '',
                      (val) => updateGuardB({ customBottomLine: val }),
                    )}
                  </>,
                )}

                {renderGuardrailCard(
                  'antiDeusExMachinaAndSanderson',
                  'overviewSetup.guardC_title',
                  'overviewSetup.guardC_summary',
                  guardCEnabled,
                  (checked) => updateGuardC({ enabled: checked }),
                  <>
                    <Checkbox
                      label={t('overviewSetup.guardC_forbidUnplanted')}
                      checked={guardC?.forbidUnplantedSaviorOrPower ?? true}
                      onChange={(_, d) =>
                        updateGuardC({ forbidUnplantedSaviorOrPower: Boolean(d.checked) })
                      }
                    />
                    <Checkbox
                      label={t('overviewSetup.guardC_threeEntrances')}
                      checked={guardC?.enforceThreeLegalEntrances ?? true}
                      onChange={(_, d) =>
                        updateGuardC({ enforceThreeLegalEntrances: Boolean(d.checked) })
                      }
                    />
                    <Checkbox
                      label={t('overviewSetup.guardC_preferDepth')}
                      checked={guardC?.preferDepthOverNewSystems ?? true}
                      onChange={(_, d) =>
                        updateGuardC({ preferDepthOverNewSystems: Boolean(d.checked) })
                      }
                    />
                  </>,
                )}
              </div>
            </div>

            <div className="overview-guardrails__group">
              <div className="overview-guardrails__group-head">
                <span className="overview-contract-label">
                  {t('overviewSetup.guardrailsSpecializedGroupLabel')}
                </span>
                {hiddenSpecializedCount > 0 ? (
                  <Button
                    size="small"
                    appearance="outline"
                    className="overview-volume-preset-btn"
                    onClick={() => setShowAllSpecialized((prev) => !prev)}
                  >
                    {showAllSpecialized
                      ? t('overviewSetup.guardrailsAutoFilterSpecialized')
                      : t('overviewSetup.guardrailsShowAllSpecialized', {
                          count: hiddenSpecializedCount,
                        })}
                  </Button>
                ) : null}
              </div>

              <div className="overview-guardrails__grid">
                {displayedSpecialized.includes('powerAndMapGuard')
                  ? renderGuardrailCard(
                      'powerAndMapGuard',
                      'overviewSetup.guardD_title',
                      'overviewSetup.guardD_summary',
                      guardDEnabled,
                      (checked) => updateGuardD({ enabled: checked }),
                      <>
                        {renderTextField(
                          'overviewSetup.guardD_ceilingLabel',
                          'overviewSetup.guardD_ceilingPlaceholder',
                          guardD?.ceilingSummary ?? '',
                          (val) => updateGuardD({ ceilingSummary: val }),
                        )}
                        {renderTextField(
                          'overviewSetup.guardD_socialConstantLabel',
                          'overviewSetup.guardD_socialConstantPlaceholder',
                          guardD?.socialReferenceConstant ?? '',
                          (val) => updateGuardD({ socialReferenceConstant: val }),
                        )}
                        {renderTextField(
                          'overviewSetup.guardD_crossTierLabel',
                          'overviewSetup.guardD_crossTierPlaceholder',
                          guardD?.crossTierRule ?? '',
                          (val) => updateGuardD({ crossTierRule: val }),
                        )}
                        {renderTextField(
                          'overviewSetup.guardD_mapTransitionLabel',
                          'overviewSetup.guardD_mapTransitionPlaceholder',
                          guardD?.mapTransitionRule ?? '',
                          (val) => updateGuardD({ mapTransitionRule: val }),
                        )}
                        <div className="overview-guardrail-card__sublist">
                          <span className="overview-guardrail-card__inline-label">
                            {t('overviewSetup.guardD_tierAnchorsLabel')}
                          </span>
                          {(guardD?.tierAnchors ?? []).length > 0 ? (
                            <ul className="overview-guardrail-card__list">
                              {(guardD?.tierAnchors ?? []).map((anchor, idx) => (
                                <li
                                  key={`${anchor.tierName}-${idx}`}
                                  className="overview-guardrail-card__list-item"
                                >
                                  <span>
                                    <strong>{anchor.tierName}</strong>：{anchor.concreteBenchmark}
                                    {anchor.scarcityNote ? `（${anchor.scarcityNote}）` : ''}
                                  </span>
                                  <Button
                                    size="small"
                                    appearance="subtle"
                                    icon={<DismissRegular />}
                                    aria-label={t('overviewSetup.guardD_removeTierAria', {
                                      name: anchor.tierName,
                                    })}
                                    onClick={() =>
                                      updateGuardD({
                                        tierAnchors: (guardD?.tierAnchors ?? []).filter(
                                          (_, i) => i !== idx,
                                        ),
                                      })
                                    }
                                  />
                                </li>
                              ))}
                            </ul>
                          ) : null}
                          <div className="overview-guardrail-card__add-tier-row">
                            <Input
                              size="small"
                              aria-label={t('overviewSetup.guardD_tierNamePlaceholder')}
                              placeholder={t('overviewSetup.guardD_tierNamePlaceholder')}
                              value={tierNameInput}
                              onChange={(_, d) => setTierNameInput(d.value)}
                            />
                            <Input
                              size="small"
                              aria-label={t('overviewSetup.guardD_tierBenchmarkPlaceholder')}
                              placeholder={t('overviewSetup.guardD_tierBenchmarkPlaceholder')}
                              value={tierBenchmarkInput}
                              onChange={(_, d) => setTierBenchmarkInput(d.value)}
                            />
                            <Input
                              size="small"
                              aria-label={t('overviewSetup.guardD_tierScarcityPlaceholder')}
                              placeholder={t('overviewSetup.guardD_tierScarcityPlaceholder')}
                              value={tierScarcityInput}
                              onChange={(_, d) => setTierScarcityInput(d.value)}
                            />
                            <Button
                              size="small"
                              icon={<AddRegular />}
                              disabled={!tierNameInput.trim() || !tierBenchmarkInput.trim()}
                              onClick={addPowerTierAnchor}
                            >
                              {t('overviewSetup.guardD_addTierBtn')}
                            </Button>
                          </div>
                        </div>
                      </>,
                    )
                  : null}

                {displayedSpecialized.includes('romanceAndPersonaGuard')
                  ? renderGuardrailCard(
                      'romanceAndPersonaGuard',
                      'overviewSetup.guardE_title',
                      'overviewSetup.guardE_summary',
                      guardEEnabled,
                      (checked) => updateGuardE({ enabled: checked }),
                      <>
                        <Checkbox
                          label={t('overviewSetup.guardE_antiLoveBrain')}
                          checked={guardE?.antiLoveBrainOoc ?? true}
                          onChange={(_, d) =>
                            updateGuardE({ antiLoveBrainOoc: Boolean(d.checked) })
                          }
                        />
                        <Checkbox
                          label={t('overviewSetup.guardE_forbidMisunderstanding')}
                          checked={guardE?.forbidArtificialMisunderstanding ?? true}
                          onChange={(_, d) =>
                            updateGuardE({ forbidArtificialMisunderstanding: Boolean(d.checked) })
                          }
                        />
                        {renderTextField(
                          'overviewSetup.guardE_intimacyAnchorLabel',
                          'overviewSetup.guardE_intimacyAnchorPlaceholder',
                          guardE?.intimacyPersonaAnchor ?? '',
                          (val) => updateGuardE({ intimacyPersonaAnchor: val }),
                        )}
                      </>,
                    )
                  : null}

                {displayedSpecialized.includes('canonAndRuleGuard')
                  ? renderGuardrailCard(
                      'canonAndRuleGuard',
                      'overviewSetup.guardF_title',
                      'overviewSetup.guardF_summary',
                      guardFEnabled,
                      (checked) => updateGuardF({ enabled: checked }),
                      <>
                        {renderTextField(
                          'overviewSetup.guardF_butterflyLabel',
                          'overviewSetup.guardF_butterflyPlaceholder',
                          guardF?.butterflyConservationRule ?? '',
                          (val) => updateGuardF({ butterflyConservationRule: val }),
                        )}
                        {renderStringListEditor({
                          labelKey: 'overviewSetup.guardF_macroEventsLabel',
                          placeholderKey: 'overviewSetup.guardF_macroEventPlaceholder',
                          addBtnKey: 'overviewSetup.guardF_addMacroEventBtn',
                          items: guardF?.immutableMacroEvents ?? [],
                          inputValue: macroEventInput,
                          setInputValue: setMacroEventInput,
                          onAdd: () =>
                            addUniqueGuardFItem('immutableMacroEvents', macroEventInput, () =>
                              setMacroEventInput(''),
                            ),
                          onRemove: (idx) =>
                            updateGuardF({
                              immutableMacroEvents: (guardF?.immutableMacroEvents ?? []).filter(
                                (_, i) => i !== idx,
                              ),
                            }),
                        })}
                        {renderStringListEditor({
                          labelKey: 'overviewSetup.guardF_coreRulesLabel',
                          placeholderKey: 'overviewSetup.guardF_coreRulePlaceholder',
                          addBtnKey: 'overviewSetup.guardF_addCoreRuleBtn',
                          items: guardF?.immutableCoreRules ?? [],
                          inputValue: coreRuleInput,
                          setInputValue: setCoreRuleInput,
                          onAdd: () =>
                            addUniqueGuardFItem('immutableCoreRules', coreRuleInput, () =>
                              setCoreRuleInput(''),
                            ),
                          onRemove: (idx) =>
                            updateGuardF({
                              immutableCoreRules: (guardF?.immutableCoreRules ?? []).filter(
                                (_, i) => i !== idx,
                              ),
                            }),
                        })}
                      </>,
                    )
                  : null}
              </div>
            </div>
          </div>
        </div>
      </CollapseMotion>
    </section>
  );
}
