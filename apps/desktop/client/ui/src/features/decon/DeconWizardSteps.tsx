import {
  DECON_DIMENSIONS,
  type DeconScopeConfig,
  type DeconTier,
  type MaterialSummary,
  type ModelRef,
} from '@closure/shared-contracts';
import { Button, FluentIcon, Input, Select } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import {
  deconDimensionGranularityKey,
  deconDimensionLabelKey,
  deconDimensionsForTier,
  deconEstimateNoteKey,
  deconPassLabel,
  isDeconFallbackChapterMaterial,
  type deconEstimateRows,
} from './deconView';
import {
  DeconCoarseDimPreview,
  DeconModeSelector,
  type DeconWizardMode,
} from './DeconModeSelector';
import { DeconModelSlotBar } from './DeconModelSlotBar';
import { DeconScopeSelector, estimateDeconScopeHit } from './DeconScopeSelector';

const DECON_TIERS: ReadonlyArray<DeconTier> = ['coarse', 'fine', 'deep'];
const CRAFT_DIM_CATALOG = DECON_DIMENSIONS.filter((d) => d.id !== 'style');

type TranslateFn = (key: string, vars?: Record<string, string | number>) => string;

export interface DeconWizardFormStepsProps {
  pool: MaterialSummary[] | null;
  eligible: MaterialSummary[];
  excluded: MaterialSummary[];
  materialId: string;
  selectedMaterial: MaterialSummary | undefined;
  onSelectMaterial: (id: string) => void;
  wizardMode: DeconWizardMode;
  onWizardModeChange: (next: DeconWizardMode) => void;
  tier: DeconTier;
  onSwitchTier: (next: DeconTier) => void;
  dims: string[];
  onToggleDim: (id: string) => void;
  dimsValid: boolean;
  dimPreviewOpen: boolean;
  onToggleDimPreview: () => void;
  scope: DeconScopeConfig;
  onScopeChange: (next: DeconScopeConfig) => void;
  concurrency: number;
  onConcurrencyChange: (next: number) => void;
  extractionOverride?: ModelRef;
  onExtractionOverrideChange: (next?: ModelRef) => void;
  onOpenModelSettings: () => void;
  reviewGates: boolean;
  onToggleReviewGates: () => void;
  budgetInput: string;
  onBudgetInputChange: (val: string) => void;
  t: TranslateFn;
}

export function DeconWizardFormSteps({
  pool,
  eligible,
  excluded,
  materialId,
  selectedMaterial,
  onSelectMaterial,
  wizardMode,
  onWizardModeChange,
  tier,
  onSwitchTier,
  dims,
  onToggleDim,
  dimsValid,
  dimPreviewOpen,
  onToggleDimPreview,
  scope,
  onScopeChange,
  concurrency,
  onConcurrencyChange,
  extractionOverride,
  onExtractionOverrideChange,
  onOpenModelSettings,
  reviewGates,
  onToggleReviewGates,
  budgetInput,
  onBudgetInputChange,
  t,
}: DeconWizardFormStepsProps) {
  const isStyleOnly = wizardMode === 'style_only';
  const visibleDims = deconDimensionsForTier(tier);
  const craftCount = dims.filter((d) => d !== 'style').length;
  const chapterCount = selectedMaterial?.chapterCount ?? 0;
  const charCount = selectedMaterial?.charCount ?? 0;
  const scopeEstimate = estimateDeconScopeHit(scope, chapterCount, charCount);

  return (
    <>
      <section className="decon-wizard-section">
        <div className="decon-stephead" data-decon-step="material">
          <span className="decon-step-badge">1</span>
          <span>{t('decon.wizard.stepMaterial')}</span>
        </div>
        <label className="materials-form-field">
          <span className="materials-form-label">{t('decon.wizard.material')}</span>
          <Select
            className="materials-form-select"
            value={materialId}
            onChange={(e) => onSelectMaterial(e.target.value)}
            data-decon-field="material"
          >
            <option value="">
              {pool === null ? t('decon.list.loading') : t('decon.wizard.materialPlaceholder')}
            </option>
            {eligible.map((m) => (
              <option key={m.materialId} value={m.materialId}>
                {t('decon.wizard.materialOption', { name: m.name, chapters: m.chapterCount })}
              </option>
            ))}
          </Select>
        </label>
        {selectedMaterial && isDeconFallbackChapterMaterial(selectedMaterial) && (
          <InlineNotice intent="warning" compact data-testid="decon-fallback-chapters-notice">
            {t('decon.wizard.fallbackChaptersNotice')}
          </InlineNotice>
        )}
        {pool !== null && eligible.length === 0 && (
          <div className="materials-empty decon-wizard-note" data-decon-material-empty="true">
            {t('decon.wizard.materialEmpty')}
          </div>
        )}
        {excluded.length > 0 && (
          <div
            className="materials-form-loading decon-wizard-note"
            data-decon-material-excluded={excluded.length}
          >
            {t('decon.wizard.materialExcludedHint', { count: excluded.length })}
          </div>
        )}
      </section>

      <section className="decon-wizard-section">
        <div className="decon-stephead" data-decon-step="goal">
          <span className="decon-step-badge">2</span>
          <span>{t('decon.wizard.stepGoal')}</span>
        </div>
        <DeconModeSelector mode={wizardMode} onChange={onWizardModeChange} t={t} />
        <DeconScopeSelector
          chapterCount={chapterCount}
          charCount={charCount}
          scope={scope}
          onScopeChange={onScopeChange}
          concurrency={concurrency}
          onConcurrencyChange={onConcurrencyChange}
          t={t}
        />
        {!isStyleOnly && (
          <>
            <span className="materials-form-label">{t('decon.wizard.tier')}</span>
            <div className="decon-tiercards">
              {DECON_TIERS.map((id) => (
                <Button
                  key={id}
                  type="button"
                  appearance={tier === id ? 'primary' : 'secondary'}
                  aria-pressed={tier === id}
                  className={`decon-tiercard${tier === id ? ' is-active' : ''}`}
                  onClick={() => onSwitchTier(id)}
                  data-decon-tier={id}
                >
                  <span className="decon-tiercard-name">{t(`decon.tier.${id}`)}</span>
                  <span className="decon-tiercard-hint">{t(`decon.tier.${id}Hint`)}</span>
                </Button>
              ))}
            </div>

            <span className="materials-form-label decon-wizard-sublabel">
              {t('decon.wizard.dimensions')}
            </span>
            <div className="decon-dimgrid" data-decon-dim-tier={tier}>
              {visibleDims.map((dim) => (
                <Button
                  key={dim.id}
                  type="button"
                  size="small"
                  appearance={dims.includes(dim.id) ? 'primary' : 'secondary'}
                  aria-pressed={dims.includes(dim.id)}
                  className={`materials-crafttag decon-dimchip${dims.includes(dim.id) ? ' is-active' : ''}`}
                  onClick={() => onToggleDim(dim.id)}
                  title={t(deconDimensionGranularityKey(dim.id))}
                  data-decon-dim={dim.id}
                >
                  {t(deconDimensionLabelKey(dim.id))}
                </Button>
              ))}
            </div>
            <div className="materials-form-loading decon-wizard-note" data-decon-dim-hint={tier}>
              {tier === 'coarse'
                ? t('decon.wizard.dimCoarseHint')
                : tier === 'deep'
                  ? t('decon.wizard.dimDeepHint')
                  : t('decon.wizard.dimFineCount', { count: craftCount })}
            </div>
            {tier === 'coarse' && (
              <DeconCoarseDimPreview
                open={dimPreviewOpen}
                catalog={CRAFT_DIM_CATALOG}
                onToggle={onToggleDimPreview}
                t={t}
              />
            )}
            {!dimsValid && (
              <div className="materials-form-error" data-decon-dim-invalid="true">
                {t('decon.wizard.invalidDims')}
              </div>
            )}
          </>
        )}
      </section>

      <section className="decon-wizard-section">
        <div className="decon-stephead" data-decon-step="budget">
          <span className="decon-step-badge">3</span>
          <span>{t('decon.wizard.stepBudget')}</span>
        </div>
        <DeconModelSlotBar
          estimatedCharCount={scopeEstimate.chars}
          extractionOverride={extractionOverride}
          onExtractionOverrideChange={onExtractionOverrideChange}
          onOpenModelSettings={onOpenModelSettings}
          t={t}
        />
        <div className="materials-form-loading decon-wizard-note" data-decon-model-note="true">
          {t('decon.wizard.modelNote')}
        </div>
        {!isStyleOnly && (
          <div className="materials-form-field">
            <span className="materials-form-label">{t('decon.wizard.reviewGates')}</span>
            <div>
              <Button
                type="button"
                size="small"
                appearance={reviewGates ? 'primary' : 'secondary'}
                aria-pressed={reviewGates}
                className={`materials-crafttag decon-dimchip${reviewGates ? ' is-active' : ''}`}
                onClick={onToggleReviewGates}
                data-decon-field="review-gates"
                data-decon-review-gates={reviewGates ? 'on' : 'off'}
              >
                {reviewGates ? t('decon.wizard.gatesOn') : t('decon.wizard.gatesOff')}
              </Button>
            </div>
          </div>
        )}
        <label className="materials-form-field">
          <span className="materials-form-label">{t('decon.wizard.budget')}</span>
          <Input
            type="number"
            className="decon-budget-input"
            placeholder={t('decon.wizard.budgetPlaceholder')}
            value={budgetInput}
            onChange={(_e, data) => onBudgetInputChange(data.value)}
            input={{ 'data-decon-field': 'budget' } as Record<string, string>}
          />
        </label>
      </section>
    </>
  );
}

export function DeconWizardEstimateStep({
  rows,
  totalTokens,
  t,
}: {
  rows: ReturnType<typeof deconEstimateRows>;
  totalTokens: number;
  t: TranslateFn;
}) {
  return (
    <section className="decon-wizard-section">
      <div className="craft-grouphead">
        <FluentIcon name="dataUsage" className="craft-grouphead-icon" />
        <span className="craft-grouphead-name">{t('decon.wizard.estimateTitle')}</span>
      </div>
      <div className="decon-estimate" data-decon-estimate="true">
        <div className="decon-estimate-note" data-decon-estimate-basis="true">
          {t('decon.wizard.estimateBasis')}
        </div>
        {rows.map((row) => {
          const label = deconPassLabel(row.pass);
          const passText = [t(label.stemKey), ...label.suffixKeys.map((k) => t(k))].join('·');
          return (
            <div key={row.pass} className="decon-estimate-row" data-decon-estimate-pass={row.pass}>
              <div className="decon-estimate-line">
                <span className="decon-estimate-pass">{passText}</span>
                <span className="decon-estimate-tokens">{row.tokens.toLocaleString()}</span>
                {row.inherited && (
                  <span className="materials-badge decon-status-badge decon-status-badge--done materials-badge--ok">
                    {t('decon.wizard.estimateInherited')}
                  </span>
                )}
              </div>
              <div className="decon-estimate-note" data-decon-estimate-note={row.pass}>
                {t(deconEstimateNoteKey(row.pass))}
              </div>
            </div>
          );
        })}
        <div
          className="decon-estimate-row decon-estimate-row--total"
          data-decon-estimate-total={totalTokens}
        >
          <span className="decon-estimate-pass">
            {t('decon.wizard.estimateTotal', { tokens: totalTokens.toLocaleString() })}
          </span>
        </div>
      </div>
    </section>
  );
}
