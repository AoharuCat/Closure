import { useEffect, useId, useRef, useState } from 'react';
import {
  DEFAULT_DECISION_ROUTING_CONFIG,
  FLAGSHIP_LOCKED_STAGES,
  HARD_REQUIRED_DECISION_STAGES,
  OPTIONAL_FALLBACK_DECISION_STAGES,
  type DecisionRoutingConfig,
  type FlagshipLockedStage,
  type HardRequiredDecisionStage,
  type ModelConfig,
  type ModelRef,
  type OptionalFallbackDecisionStage,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Select,
  Switch,
  type FluentIconName,
} from '../../shared/components/fluent';
import { SettingsCard, SettingsGroup } from '../../shared/components/settings/SettingsCard';
import { modelDisplayName } from '../../shared/model/modelDisplay';
import { localizeDecisionRoutingIssue } from './providerLabels';
import {
  buildEnhancedModelOptions,
  decisionRoutingDraft,
  refValue,
  staleOption,
  validateDecisionRoutingDraft,
  withDecisionRouting,
  type RolesT,
} from './rolesModel';
import type { RolesSave } from './useRolesSave';

export type RolesDecisionRoutingGroupProps = {
  t: RolesT;
  modelConfig: ModelConfig;
  save: RolesSave;
};

function parseRefValue(raw: string): ModelRef | undefined {
  const sepIdx = raw.indexOf('::');
  if (sepIdx <= 0 || sepIdx + 2 >= raw.length) return undefined;
  return { keyId: raw.slice(0, sepIdx), modelId: raw.slice(sepIdx + 2) };
}

const OPTIONAL_STAGE_ICONS: Record<OptionalFallbackDecisionStage, FluentIconName> = {
  lintClassify: 'review',
  retrievalTriage: 'search',
  worldGrounding: 'book',
  visionTriage: 'image',
};

const ORDERED_FLAGSHIP_STAGES = [
  'reader-audit',
  'director',
  'writer-draft',
  'tvd-solver',
  'activity-r4',
] as const satisfies readonly FlagshipLockedStage[];

// Compile-time check ensuring ORDERED_FLAGSHIP_STAGES covers every FlagshipLockedStage.
const _flagshipCoverageCheck: Record<FlagshipLockedStage, true> = {
  'reader-audit': true,
  director: true,
  'writer-draft': true,
  'tvd-solver': true,
  'activity-r4': true,
};
void _flagshipCoverageCheck;
void FLAGSHIP_LOCKED_STAGES;

export function RolesDecisionRoutingGroup({
  t,
  modelConfig,
  save,
}: RolesDecisionRoutingGroupProps) {
  const defaultModelSelectId = useId();
  const [draft, setDraft] = useState<DecisionRoutingConfig>(() =>
    decisionRoutingDraft(modelConfig),
  );
  const [hasUnpersistedEdit, setHasUnpersistedEdit] = useState(false);

  const latestConfigRef = useRef(modelConfig);
  const pendingWriteRef = useRef<ModelConfig | null>(null);
  if (pendingWriteRef.current === null) {
    latestConfigRef.current = modelConfig;
  } else if (modelConfig === pendingWriteRef.current) {
    pendingWriteRef.current = null;
    latestConfigRef.current = modelConfig;
  }
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());

  const persistedSignature = JSON.stringify(modelConfig.decisionRouting ?? null);
  useEffect(() => {
    if (pendingWriteRef.current !== null) return;
    setDraft(decisionRoutingDraft(modelConfig));
    setHasUnpersistedEdit(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [persistedSignature]);

  const decisionOptions = buildEnhancedModelOptions(modelConfig, 'decision');
  const decisionValueSet = new Set(decisionOptions.map((opt) => opt.value));

  function enqueueSave(nextConfig: ModelConfig) {
    const prev = latestConfigRef.current;
    latestConfigRef.current = nextConfig;
    pendingWriteRef.current = nextConfig;
    writeChainRef.current = writeChainRef.current
      .then(async () => {
        const ok = await save(nextConfig, prev);
        if (ok) {
          setHasUnpersistedEdit(false);
        }
      })
      .finally(() => {
        pendingWriteRef.current = null;
      });
  }

  function applyDraft(nextDraft: DecisionRoutingConfig) {
    setDraft(nextDraft);
    const currentConfig = latestConfigRef.current;
    const check = validateDecisionRoutingDraft(currentConfig, nextDraft);
    if (!check.ok) {
      setHasUnpersistedEdit(true);
      return;
    }

    if (
      currentConfig.decisionRouting === undefined &&
      JSON.stringify(check.value) === JSON.stringify(DEFAULT_DECISION_ROUTING_CONFIG)
    ) {
      setHasUnpersistedEdit(false);
      return;
    }

    if (JSON.stringify(currentConfig.decisionRouting) === JSON.stringify(check.value)) {
      setHasUnpersistedEdit(false);
      return;
    }

    enqueueSave(withDecisionRouting(currentConfig, check.value));
  }

  function clearStaleDecisionRefs() {
    const cleaned: DecisionRoutingConfig = {
      ...(draft.defaultModel && decisionValueSet.has(refValue(draft.defaultModel))
        ? { defaultModel: draft.defaultModel }
        : {}),
      lintClassify: {
        enabled: draft.lintClassify.enabled,
        ...(draft.lintClassify.model && decisionValueSet.has(refValue(draft.lintClassify.model))
          ? { model: draft.lintClassify.model }
          : {}),
      },
      retrievalTriage: {
        enabled: draft.retrievalTriage.enabled,
        ...(draft.retrievalTriage.model &&
        decisionValueSet.has(refValue(draft.retrievalTriage.model))
          ? { model: draft.retrievalTriage.model }
          : {}),
      },
      worldGrounding: {
        enabled: draft.worldGrounding.enabled,
        ...(draft.worldGrounding.model && decisionValueSet.has(refValue(draft.worldGrounding.model))
          ? { model: draft.worldGrounding.model }
          : {}),
      },
      visionTriage: {
        enabled: draft.visionTriage.enabled,
        ...(draft.visionTriage.model && decisionValueSet.has(refValue(draft.visionTriage.model))
          ? { model: draft.visionTriage.model }
          : {}),
      },
    };
    applyDraft(cleaned);
  }

  const handleDefaultModelChange = (raw: string) => {
    if (!raw) {
      const next = { ...draft };
      delete next.defaultModel;
      applyDraft(next);
      return;
    }
    const parsed = parseRefValue(raw);
    if (!parsed) return;
    applyDraft({ ...draft, defaultModel: parsed });
  };

  const handleStageToggle = (stage: OptionalFallbackDecisionStage, enabled: boolean) => {
    applyDraft({
      ...draft,
      [stage]: {
        ...draft[stage],
        enabled,
      },
    });
  };

  const handleStageModelChange = (stage: OptionalFallbackDecisionStage, raw: string) => {
    if (!raw) {
      applyDraft({
        ...draft,
        [stage]: {
          enabled: draft[stage].enabled,
        },
      });
      return;
    }
    const parsed = parseRefValue(raw);
    if (!parsed) return;
    applyDraft({
      ...draft,
      [stage]: {
        enabled: draft[stage].enabled,
        model: parsed,
      },
    });
  };

  const validation = validateDecisionRoutingDraft(modelConfig, draft);
  const uniqueIssues = validation.ok
    ? []
    : Array.from(new Set(validation.issues.map((issue) => localizeDecisionRoutingIssue(issue, t))));

  const defaultModelValue = draft.defaultModel ? refValue(draft.defaultModel) : '';
  const defaultModelStale =
    draft.defaultModel && !decisionValueSet.has(defaultModelValue)
      ? staleOption(t, draft.defaultModel)
      : null;

  const enhanced = modelConfig.enhancedGeneration;
  const executionMode = enhanced?.executionMode ?? 'tvd';

  function renderHardStageCard(stage: HardRequiredDecisionStage) {
    const isClassifier = stage === 'classifier';
    const assignedRef = isClassifier ? enhanced?.classifier : enhanced?.evaluator;
    const isValidAssigned = Boolean(assignedRef && decisionValueSet.has(refValue(assignedRef)));
    const bypassNote = !isClassifier && executionMode === 'tagged-direct';

    const statusDescription = assignedRef
      ? t('modelRoles.decisionHardCurrentModel', {
          model: modelDisplayName(modelConfig, assignedRef),
        })
      : bypassNote
        ? t('modelRoles.decisionHardDirectModeBypass')
        : t(
            isClassifier
              ? 'modelRoles.decisionHardClassifierUnset'
              : 'modelRoles.decisionHardEvaluatorUnset',
          );

    return (
      <div
        key={stage}
        className="decision-tier-item decision-tier-item--hard"
        data-hard-stage={stage}
      >
        <div className="decision-tier-item__main">
          <div className="decision-tier-item__title-row">
            <span className="decision-tier-item__title">
              {t(`modelRoles.decisionHardStage.${stage}.title`)}
            </span>
            <Badge appearance="tint" color="warning" size="small">
              {t('modelRoles.decisionNoFallbackBadge')}
            </Badge>
            <Badge
              appearance="outline"
              color={isValidAssigned ? 'success' : bypassNote ? 'informative' : 'warning'}
              size="small"
            >
              {t(
                isValidAssigned
                  ? 'modelRoles.decisionHardBoundBadge'
                  : bypassNote
                    ? 'modelRoles.judgeOptionalDirectBadge'
                    : 'modelRoles.decisionHardUnboundBadge',
              )}
            </Badge>
          </div>
          <p className="decision-tier-item__binding">{statusDescription}</p>
        </div>
      </div>
    );
  }

  return (
    <SettingsGroup
      className="model-roles-decision-routing"
      title={t('modelRoles.decisionRoutingTitle')}
      description={t('modelRoles.decisionRoutingDesc')}
    >
      {/* ── 第一层：🔒 硬需求环节（无回退，精简镜像上方增强生成绑定） ── */}
      <section
        className="decision-routing-tier decision-routing-tier--hard"
        aria-label={t('modelRoles.decisionHardTierTitle')}
      >
        <div className="decision-routing-tier__header">
          <div className="decision-routing-tier__title-row">
            <FluentIcon name="shield" className="decision-routing-tier__icon" />
            <h5 className="decision-routing-tier__title">
              {t('modelRoles.decisionHardTierTitle')}
            </h5>
          </div>
          <p className="decision-routing-tier__desc">{t('modelRoles.decisionHardSummaryNote')}</p>
        </div>

        <div className="decision-tier-grid">
          {HARD_REQUIRED_DECISION_STAGES.map(renderHardStageCard)}
        </div>
      </section>

      {/* ── 第二层：⚡ 可选提速环节（未配置或离线时 100% 自动静默回退） ── */}
      <section
        className="decision-routing-tier decision-routing-tier--optional"
        aria-label={t('modelRoles.decisionOptionalTierTitle')}
      >
        <div className="decision-routing-tier__header">
          <div className="decision-routing-tier__title-row">
            <FluentIcon name="sparkle" className="decision-routing-tier__icon" />
            <h5 className="decision-routing-tier__title">
              {t('modelRoles.decisionOptionalTierTitle')}
            </h5>
          </div>
          <p className="decision-routing-tier__desc">{t('modelRoles.decisionOptionalTierDesc')}</p>
        </div>

        {!validation.ok ? (
          <MessageBar layout="multiline" intent="warning" role="alert">
            <MessageBarBody>
              <span>{t('modelRoles.decisionRoutingStaleHint')}</span>
              <ul className="model-roles-issue-list">
                {uniqueIssues.map((msg) => (
                  <li key={msg}>{msg}</li>
                ))}
              </ul>
            </MessageBarBody>
            <MessageBarActions>
              <Button
                type="button"
                size="small"
                appearance="secondary"
                onClick={clearStaleDecisionRefs}
              >
                {t('modelRoles.decisionClearStaleAction')}
              </Button>
            </MessageBarActions>
          </MessageBar>
        ) : hasUnpersistedEdit ? (
          <MessageBar layout="multiline" intent="info" role="status">
            <MessageBarBody>{t('modelRoles.enhancedReadyToSaveHint')}</MessageBarBody>
            <MessageBarActions>
              <Button
                type="button"
                size="small"
                appearance="primary"
                onClick={() => applyDraft(draft)}
              >
                {t('settings.save')}
              </Button>
            </MessageBarActions>
          </MessageBar>
        ) : null}

        <SettingsCard
          icon={<FluentIcon name="bot" />}
          header={t('modelRoles.decisionDefaultModelTitle')}
          description={t('modelRoles.decisionDefaultModelDesc')}
          labelFor={defaultModelSelectId}
          action={
            <Select
              id={defaultModelSelectId}
              aria-label={t('modelRoles.decisionDefaultModelTitle')}
              className="model-roles-slot-select"
              value={defaultModelValue}
              onChange={(e) => handleDefaultModelChange(e.target.value)}
            >
              <option value="">{t('modelRoles.decisionDefaultModelNone')}</option>
              {defaultModelStale ? (
                <option value={defaultModelStale.value}>{defaultModelStale.label}</option>
              ) : null}
              {decisionOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>
          }
        />

        {OPTIONAL_FALLBACK_DECISION_STAGES.map((stage) => {
          const rule = draft[stage];
          const stageTitle = t(`modelRoles.decisionStage.${stage}.title`);
          const stageModelValue = rule.model ? refValue(rule.model) : '';
          const stageStale =
            rule.model && !decisionValueSet.has(stageModelValue)
              ? staleOption(t, rule.model)
              : null;
          return (
            <SettingsCard
              key={stage}
              icon={<FluentIcon name={OPTIONAL_STAGE_ICONS[stage]} />}
              header={
                <>
                  {stageTitle}{' '}
                  <Badge appearance="outline" color="informative" size="small">
                    {t('modelRoles.decisionSilentFallbackPill')}
                  </Badge>
                </>
              }
              description={t(`modelRoles.decisionStage.${stage}.desc`)}
              action={
                <div className="model-roles-inline-controls">
                  <Select
                    className="model-roles-threshold-select"
                    aria-label={t('modelRoles.decisionStageOverrideAria', { stage: stageTitle })}
                    value={stageModelValue}
                    disabled={!rule.enabled}
                    onChange={(e) => handleStageModelChange(stage, e.target.value)}
                  >
                    <option value="">{t('modelRoles.decisionStageFollowDefault')}</option>
                    {stageStale ? (
                      <option value={stageStale.value}>{stageStale.label}</option>
                    ) : null}
                    {decisionOptions.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </Select>
                  <Switch
                    aria-label={stageTitle}
                    checked={rule.enabled}
                    onChange={(_, data) => handleStageToggle(stage, data.checked)}
                  />
                </div>
              }
            />
          );
        })}
      </section>

      {/* ── 第三层：🔴 旗舰模型文学质量红线（只读锁定徽章） ── */}
      <section
        className="decision-routing-tier decision-routing-tier--redline"
        aria-label={t('modelRoles.decisionRedlineTierTitle')}
      >
        <div className="decision-routing-tier__header">
          <div className="decision-routing-tier__title-row">
            <FluentIcon name="pin" className="decision-routing-tier__icon" />
            <h5 className="decision-routing-tier__title">
              {t('modelRoles.decisionRedlineTierTitle')}
            </h5>
            <Badge appearance="tint" color="danger" size="small">
              {t('modelRoles.decisionRedlineTierBadge')}
            </Badge>
          </div>
          <p className="decision-routing-tier__desc">{t('modelRoles.decisionRedlineTierDesc')}</p>
        </div>

        <div className="decision-redline-list" role="list">
          {ORDERED_FLAGSHIP_STAGES.map((stage) => (
            <div
              key={stage}
              role="listitem"
              className="decision-redline-item"
              data-flagship-locked={stage}
            >
              <div className="decision-redline-item__text">
                <span className="decision-redline-item__title">
                  {t(`modelRoles.flagshipRedline.${stage}.title`)}
                </span>
                <span className="decision-redline-item__desc">
                  {t(`modelRoles.flagshipRedline.${stage}.desc`)}
                </span>
              </div>
              <Badge
                className="decision-redline-item__badge"
                appearance="tint"
                color="danger"
                size="small"
              >
                {t('modelRoles.decisionFlagshipLockedBadge')}
              </Badge>
            </div>
          ))}
        </div>
      </section>
    </SettingsGroup>
  );
}
