import { useEffect, useRef, useState } from 'react';
import {
  EXPRESSION_LIGHT_MODES,
  PROSE_RULER_AXES,
  formatTextAsTypographicSkeleton,
  type ExpressionLightMode,
  type ProseRulerAxis,
  type ProseScaleCalibration,
  type ProseTargetProjection,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Field,
  FluentIcon,
  Input,
  Select,
  Tab,
  TabList,
  ToggleButton,
} from '../../shared/components/fluent';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { ContentTransition } from '../../shared/components/motion';
import { Collapsible } from '../../shared/components/Collapsible';

export const MAX_PRIMARY_PROSE_RULERS = 2;

type SpecimenTab = 'thickness' | 'space' | 'speed' | 'typographic' | 'diagnosis';

const THICKNESS_TIERS = ['t1', 't2', 't3', 't4'] as const;
const DIAGNOSIS_CASES = ['d1', 'd2', 'd3', 'd4', 'd5'] as const;

export function sanitizeProseScaleCalibration(
  raw: ProseScaleCalibration | undefined,
): ProseScaleCalibration | undefined {
  if (!raw) return undefined;
  const next: ProseScaleCalibration = {};
  if (raw.expressionLight) {
    next.expressionLight = raw.expressionLight;
  }
  const customNote = raw.customLightNote?.trim().slice(0, 600);
  if (customNote) {
    next.customLightNote = customNote;
  }
  if (raw.primaryRulers && raw.primaryRulers.length > 0) {
    next.primaryRulers = raw.primaryRulers.slice(0, MAX_PRIMARY_PROSE_RULERS);
  }
  if (raw.guardrailRuler && !(next.primaryRulers ?? []).includes(raw.guardrailRuler)) {
    next.guardrailRuler = raw.guardrailRuler;
  }
  if (raw.targetProjection) {
    const tp: ProseTargetProjection = {};
    if (raw.targetProjection.cadence) tp.cadence = raw.targetProjection.cadence;
    if (raw.targetProjection.distance) tp.distance = raw.targetProjection.distance;
    if (raw.targetProjection.thickness) tp.thickness = raw.targetProjection.thickness;
    if (Object.keys(tp).length > 0) {
      next.targetProjection = tp;
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export interface ProseScaleCalibrationSectionProps {
  config: WritingRulesConfig;
  readOnly?: boolean;
  onChange: (next: WritingRulesConfig) => void;
  onOpenStyleLearningDrawer?: () => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function ProseScaleCalibrationSection({
  config,
  readOnly = false,
  onChange,
  onOpenStyleLearningDrawer,
  t,
}: ProseScaleCalibrationSectionProps) {
  const [specimenTab, setSpecimenTab] = useState<SpecimenTab>('thickness');
  const [typographicOrderView, setTypographicOrderView] = useState(false);
  const renderSpecimenText = (raw: string) =>
    typographicOrderView ? formatTextAsTypographicSkeleton(raw) : raw;
  const specimenTextClass = `wr-specimen-card__text${typographicOrderView ? ' is-skeleton' : ''}`;
  const calibration: ProseScaleCalibration = config.proseScaleCalibration ?? {};
  const primaryRulers = calibration.primaryRulers ?? [];
  const guardrailRuler = calibration.guardrailRuler;
  const projection = calibration.targetProjection ?? {};
  const [customNoteDraft, setCustomNoteDraft] = useState<string>(calibration.customLightNote ?? '');
  const customNoteFocusedRef = useRef(false);

  useEffect(() => {
    if (!customNoteFocusedRef.current) {
      setCustomNoteDraft(calibration.customLightNote ?? '');
    }
  }, [calibration.customLightNote]);

  const commitCalibration = (patch: Partial<ProseScaleCalibration>) => {
    if (readOnly) return;
    const merged: ProseScaleCalibration = { ...calibration, ...patch };
    const sanitized = sanitizeProseScaleCalibration(merged);
    onChange({
      ...config,
      proseScaleCalibration: sanitized,
    });
  };

  const handleTogglePrimaryRuler = (axis: ProseRulerAxis) => {
    if (readOnly) return;
    if (primaryRulers.includes(axis)) {
      commitCalibration({
        primaryRulers: primaryRulers.filter((item) => item !== axis),
      });
      return;
    }
    if (primaryRulers.length >= MAX_PRIMARY_PROSE_RULERS) return;
    commitCalibration({
      primaryRulers: [...primaryRulers, axis],
      ...(guardrailRuler === axis ? { guardrailRuler: undefined } : {}),
    });
  };

  const handleSelectGuardrail = (rawValue: string) => {
    if (readOnly) return;
    const axis = PROSE_RULER_AXES.find((item) => item === rawValue);
    commitCalibration({ guardrailRuler: axis });
  };

  const handleToggleProjection = <K extends keyof ProseTargetProjection>(
    key: K,
    value: NonNullable<ProseTargetProjection[K]>,
  ) => {
    if (readOnly) return;
    const current = projection[key];
    commitCalibration({
      targetProjection: {
        ...projection,
        [key]: current === value ? undefined : value,
      },
    });
  };

  return (
    <section className="wr-section" data-testid="prose-scale-calibration-section">
      <div className="wr-section-header">
        <div>
          <h3 className="wr-section-title">{t('writingRulesStudio.proseScale.sectionTitle')}</h3>
          <p className="wr-section-desc">{t('writingRulesStudio.proseScale.sectionDesc')}</p>
        </div>
        {onOpenStyleLearningDrawer && (
          <Button
            size="small"
            appearance="secondary"
            icon={<FluentIcon name="sparkle" />}
            data-testid="prose-scale-open-style-learning-btn"
            onClick={onOpenStyleLearningDrawer}
          >
            {t('writingRulesStudio.proseScale.openStyleLearningBtn')}
          </Button>
        )}
      </div>

      <div className="wr-Subpanel">
        {/* 1. Expression Light */}
        <div className="wr-field-row">
          <span className="wr-field-label">
            {t('writingRulesStudio.proseScale.expressionLightLabel')}
          </span>
          <SegmentedControl
            size="md"
            aria-label={t('writingRulesStudio.proseScale.expressionLightLabel')}
            value={calibration.expressionLight}
            onChange={(mode: ExpressionLightMode) => commitCalibration({ expressionLight: mode })}
            options={EXPRESSION_LIGHT_MODES.map((mode) => ({
              value: mode,
              disabled: readOnly,
              label: t(`writingRulesStudio.proseScale.light_${mode}`),
              testId: `prose-light-${mode}`,
            }))}
          />
          {calibration.expressionLight && (
            <p className="wr-muted-hint">
              {t(`writingRulesStudio.proseScale.light_${calibration.expressionLight}_desc`)}
            </p>
          )}
        </div>

        {(calibration.expressionLight === 'custom' ||
          Boolean(calibration.customLightNote) ||
          Boolean(customNoteDraft)) && (
          <Field label={t('writingRulesStudio.proseScale.customLightNoteLabel')}>
            <Input
              size="small"
              maxLength={600}
              disabled={readOnly}
              data-testid="prose-custom-light-note"
              aria-label={t('writingRulesStudio.proseScale.customLightNoteLabel')}
              placeholder={t('writingRulesStudio.proseScale.customLightNotePlaceholder')}
              value={customNoteDraft}
              onFocus={() => {
                customNoteFocusedRef.current = true;
              }}
              onChange={(_, data) => setCustomNoteDraft(data.value)}
              onBlur={() => {
                customNoteFocusedRef.current = false;
                const trimmed = customNoteDraft.trim().slice(0, 600);
                setCustomNoteDraft(trimmed);
                const current = (calibration.customLightNote ?? '').trim();
                if (trimmed !== current) {
                  commitCalibration({ customLightNote: trimmed || undefined });
                }
              }}
            />
          </Field>
        )}

        {/* 2. Primary Rulers (max 2) + Guardrail Ruler */}
        <div className="wr-prose-rulers-grid">
          <div className="wr-field-row">
            <div className="wr-subpanel-header">
              <span className="wr-field-label">
                {t('writingRulesStudio.proseScale.primaryRulersLabel')}
              </span>
              <span className="wr-control-caption" data-testid="prose-primary-count">
                {t('writingRulesStudio.proseScale.primaryRulersCount', {
                  count: primaryRulers.length,
                  max: MAX_PRIMARY_PROSE_RULERS,
                })}
              </span>
            </div>
            <div
              className="wr-prose-ruler-pills"
              role="group"
              aria-label={t('writingRulesStudio.proseScale.primaryRulersLabel')}
            >
              {PROSE_RULER_AXES.map((axis) => {
                const active = primaryRulers.includes(axis);
                const disabled =
                  readOnly || (!active && primaryRulers.length >= MAX_PRIMARY_PROSE_RULERS);
                return (
                  <ToggleButton
                    key={axis}
                    size="small"
                    checked={active}
                    appearance={active ? 'primary' : 'subtle'}
                    disabled={disabled}
                    data-testid={`prose-primary-ruler-${axis}`}
                    onClick={() => handleTogglePrimaryRuler(axis)}
                  >
                    {t(`writingRulesStudio.proseScale.ruler_${axis}`)}
                  </ToggleButton>
                );
              })}
            </div>
          </div>

          <div className="wr-field-row">
            <span className="wr-field-label">
              {t('writingRulesStudio.proseScale.guardrailRulerLabel')}
            </span>
            <Select
              size="small"
              disabled={readOnly}
              data-testid="prose-guardrail-select"
              aria-label={t('writingRulesStudio.proseScale.guardrailRulerLabel')}
              value={guardrailRuler ?? ''}
              onChange={(_, data) => handleSelectGuardrail(data.value)}
            >
              <option value="">{t('writingRulesStudio.proseScale.guardrailNone')}</option>
              {PROSE_RULER_AXES.filter((axis) => !primaryRulers.includes(axis)).map((axis) => (
                <option key={axis} value={axis}>
                  {t(`writingRulesStudio.proseScale.ruler_${axis}`)}
                </option>
              ))}
            </Select>
            <p className="wr-muted-hint">{t('writingRulesStudio.proseScale.guardrailHint')}</p>
          </div>
        </div>

        {/* 3. Target Projection (3 axes) */}
        <div className="wr-field-row">
          <span className="wr-field-label">
            {t('writingRulesStudio.proseScale.targetProjectionLabel')}
          </span>
          <div className="wr-prose-projection-grid">
            <div className="wr-prose-projection-axis">
              <span className="wr-control-caption">
                {t('writingRulesStudio.proseScale.projectionCadence')}
              </span>
              <div className="wr-prose-ruler-pills" role="group">
                {(['steady_cool', 'dynamic_surge'] as const).map((val) => {
                  const active = projection.cadence === val;
                  return (
                    <ToggleButton
                      key={val}
                      size="small"
                      checked={active}
                      appearance={active ? 'primary' : 'subtle'}
                      disabled={readOnly}
                      data-testid={`prose-proj-cadence-${val}`}
                      onClick={() => handleToggleProjection('cadence', val)}
                    >
                      {t(`writingRulesStudio.proseScale.cadence_${val}`)}
                    </ToggleButton>
                  );
                })}
              </div>
            </div>

            <div className="wr-prose-projection-axis">
              <span className="wr-control-caption">
                {t('writingRulesStudio.proseScale.projectionDistance')}
              </span>
              <div className="wr-prose-ruler-pills" role="group">
                {(['close_subjective', 'panoramic_detached'] as const).map((val) => {
                  const active = projection.distance === val;
                  return (
                    <ToggleButton
                      key={val}
                      size="small"
                      checked={active}
                      appearance={active ? 'primary' : 'subtle'}
                      disabled={readOnly}
                      data-testid={`prose-proj-distance-${val}`}
                      onClick={() => handleToggleProjection('distance', val)}
                    >
                      {t(`writingRulesStudio.proseScale.distance_${val}`)}
                    </ToggleButton>
                  );
                })}
              </div>
            </div>

            <div className="wr-prose-projection-axis">
              <span className="wr-control-caption">
                {t('writingRulesStudio.proseScale.projectionThickness')}
              </span>
              <div className="wr-prose-ruler-pills" role="group">
                {(['single_direct', 'layered_subtext'] as const).map((val) => {
                  const active = projection.thickness === val;
                  return (
                    <ToggleButton
                      key={val}
                      size="small"
                      checked={active}
                      appearance={active ? 'primary' : 'subtle'}
                      disabled={readOnly}
                      data-testid={`prose-proj-thickness-${val}`}
                      onClick={() => handleToggleProjection('thickness', val)}
                    >
                      {t(`writingRulesStudio.proseScale.thickness_${val}`)}
                    </ToggleButton>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 4. 0-LLM Static Specimen Comparison Tabs */}
      <Collapsible
        defaultOpen={false}
        className="wr-Subpanel wr-specimens-collapsible"
        headerClassName="wr-specimens-toggle"
        bodyClassName="wr-specimens-body"
        header={
          <div className="wr-specimens-head">
            <FluentIcon name="book" />
            <span className="wr-subpanel-title">
              {t('writingRulesStudio.proseScale.specimensTitle')}
            </span>
          </div>
        }
      >
        <div
          data-testid="prose-scale-specimens"
          data-skeleton-view={typographicOrderView ? 'true' : 'false'}
        >
          <div className="wr-specimens-toolbar">
            <TabList
              size="small"
              selectedValue={specimenTab}
              onTabSelect={(_, data) => setSpecimenTab(data.value as SpecimenTab)}
              aria-label={t('writingRulesStudio.proseScale.specimensTitle')}
            >
              {(['thickness', 'space', 'speed', 'typographic', 'diagnosis'] as const).map(
                (tabKey) => (
                  <Tab key={tabKey} value={tabKey} data-testid={`prose-specimen-tab-${tabKey}`}>
                    {t(`writingRulesStudio.proseScale.specimenTab_${tabKey}`)}
                  </Tab>
                ),
              )}
            </TabList>
            <ToggleButton
              size="small"
              checked={typographicOrderView}
              appearance={typographicOrderView ? 'primary' : 'subtle'}
              data-testid="prose-specimen-typographic-toggle"
              onClick={() => setTypographicOrderView((prev) => !prev)}
            >
              {t('writingRulesStudio.proseScale.typographicOrderToggle')}
            </ToggleButton>
          </div>

          {typographicOrderView && (
            <p
              className="wr-muted-hint wr-specimen-typographic-guide"
              data-testid="prose-specimen-typographic-guide"
            >
              {t('writingRulesStudio.proseScale.typographicOrderGuide')}
            </p>
          )}

          <ContentTransition transitionKey={specimenTab} className="wr-specimen-panel">
            {specimenTab === 'thickness' && (
              <div className="wr-specimen-grid" data-testid="prose-specimen-thickness">
                {THICKNESS_TIERS.map((tier) => (
                  <div key={tier} className="wr-specimen-card">
                    <div className="wr-specimen-card__head">
                      <Badge appearance="tint" color="brand">
                        {t(`writingRulesStudio.proseScale.specThickness_${tier}_label`)}
                      </Badge>
                    </div>
                    <p className={specimenTextClass}>
                      {renderSpecimenText(
                        t(`writingRulesStudio.proseScale.specThickness_${tier}_sample`),
                      )}
                    </p>
                  </div>
                ))}
              </div>
            )}

            {(specimenTab === 'space' ||
              specimenTab === 'speed' ||
              specimenTab === 'typographic') && (
              <div className="wr-specimen-compare" data-testid={`prose-specimen-${specimenTab}`}>
                <div className="wr-specimen-card">
                  <Badge appearance="outline" color="warning">
                    {t('writingRulesStudio.proseScale.specimenBeforeLabel')}
                  </Badge>
                  <p
                    className={specimenTextClass}
                    data-testid={`prose-specimen-${specimenTab}-before`}
                  >
                    {renderSpecimenText(
                      t(`writingRulesStudio.proseScale.spec_${specimenTab}_before`),
                    )}
                  </p>
                </div>
                <div className="wr-specimen-card is-after">
                  <Badge appearance="tint" color="success">
                    {t('writingRulesStudio.proseScale.specimenAfterLabel')}
                  </Badge>
                  <p
                    className={specimenTextClass}
                    data-testid={`prose-specimen-${specimenTab}-after`}
                  >
                    {renderSpecimenText(
                      t(`writingRulesStudio.proseScale.spec_${specimenTab}_after`),
                    )}
                  </p>
                </div>
              </div>
            )}

            {specimenTab === 'diagnosis' && (
              <div className="wr-specimen-diagnosis-list" data-testid="prose-specimen-diagnosis">
                {DIAGNOSIS_CASES.map((caseId) => (
                  <div key={caseId} className="wr-specimen-diagnosis-row">
                    <span className="wr-subpanel-title">
                      {t(`writingRulesStudio.proseScale.specDiag_${caseId}_title`)}
                    </span>
                    <div className="wr-specimen-compare">
                      <div className="wr-specimen-card">
                        <Badge appearance="outline" color="warning">
                          {t('writingRulesStudio.proseScale.specimenBeforeLabel')}
                        </Badge>
                        <p className={specimenTextClass}>
                          {renderSpecimenText(
                            t(`writingRulesStudio.proseScale.specDiag_${caseId}_before`),
                          )}
                        </p>
                      </div>
                      <div className="wr-specimen-card is-after">
                        <Badge appearance="tint" color="success">
                          {t('writingRulesStudio.proseScale.specimenAfterLabel')}
                        </Badge>
                        <p className={specimenTextClass}>
                          {renderSpecimenText(
                            t(`writingRulesStudio.proseScale.specDiag_${caseId}_after`),
                          )}
                        </p>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </ContentTransition>
        </div>
      </Collapsible>
    </section>
  );
}
