import { useMemo, useState, type ReactNode } from 'react';
import {
  Badge,
  Button,
  Checkbox,
  Divider,
  Field,
  FluentIcon,
  Input,
  ProgressBar,
  Select,
  Textarea,
  ToggleButton,
} from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { SpringCollapse } from '../../shared/components/motion';
import { PanelBody, PanelShell } from '../../shared/components/panel';
import { SegmentedControl, type SegmentedOption } from '../../shared/components/SegmentedControl';
import { MarkdownView } from '../../shared/components/shells';
import type { OpeningReferenceData } from './cocreationModalStore';
import type {
  DrawVariantCandidateDto,
  DrawVariantMode,
  DrawVariantsSessionExtendedDto,
  ScenarioDirectorConstraintId,
} from '../../shared/api/cocreationKernel';

export const OPENING_ARENA_MIN_VARIANTS = 2;
export const OPENING_ARENA_MAX_VARIANTS = 10;
export const OPENING_ARENA_DEFAULT_COUNT = 5;
export const SCENARIO_PIVOT_DEFAULT_COUNT = 3;

export const SCENARIO_DIRECTOR_CONSTRAINT_IDS: readonly ScenarioDirectorConstraintId[] = [
  'lower_volume_undercurrent',
  'zero_psych_pure_action',
  'foil_noise_buffer',
  'moving_stage',
];

export interface ScenarioOptionalConstraints {
  readonly timeSpace: string;
  readonly relationshipPressure: string;
  readonly corePropOrSecret: string;
  readonly sensoryAnchor: string;
}

export const EMPTY_SCENARIO_OPTIONAL_CONSTRAINTS: ScenarioOptionalConstraints = {
  timeSpace: '',
  relationshipPressure: '',
  corePropOrSecret: '',
  sensoryAnchor: '',
};

type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

export function composeScenarioPromptWithConstraints(
  basePrompt: string,
  constraints: ScenarioOptionalConstraints,
  t: TranslateFn,
): string {
  const map: ReadonlyArray<[string, string]> = [
    ['cocreation.draw.arena.optTimeSpace', constraints.timeSpace],
    ['cocreation.draw.arena.optRelationshipPressure', constraints.relationshipPressure],
    ['cocreation.draw.arena.optCorePropOrSecret', constraints.corePropOrSecret],
    ['cocreation.draw.arena.optSensoryAnchor', constraints.sensoryAnchor],
  ];
  const parts = map.filter(([, v]) => v.trim()).map(([k, v]) => `${t(k)}: ${v.trim()}`);
  const trimmedBase = basePrompt.trim();
  return parts.length === 0
    ? trimmedBase
    : `${trimmedBase}\n\n[${t('cocreation.draw.arena.optionalConstraintsHeader')}]\n- ${parts.join('\n- ')}`;
}
export function sortVariantsForArena(
  variants: readonly DrawVariantCandidateDto[],
  sortByRank: boolean,
): DrawVariantCandidateDto[] {
  if (!sortByRank) return [...variants];
  return [...variants].sort((a, b) => {
    const rankA = typeof a.blindRank === 'number' ? a.blindRank : Number.MAX_SAFE_INTEGER;
    const rankB = typeof b.blindRank === 'number' ? b.blindRank : Number.MAX_SAFE_INTEGER;
    return rankA !== rankB ? rankA - rankB : a.index - b.index;
  });
}

export interface OpeningArenaPanelProps {
  mode: DrawVariantMode;
  onModeChange: (mode: DrawVariantMode) => void;
  variantCount: number;
  onVariantCountChange: (count: number) => void;
  directorConstraints: readonly ScenarioDirectorConstraintId[];
  onToggleDirectorConstraint: (id: ScenarioDirectorConstraintId) => void;
  optionalConstraints: ScenarioOptionalConstraints;
  onOptionalConstraintsChange: (patch: Partial<ScenarioOptionalConstraints>) => void;
  antiClicheInput: string;
  onAntiClicheInputChange: (value: string) => void;
  openingReference?: OpeningReferenceData | null;
  onClearOpeningReference?: () => void;
  running: boolean;
  onCancelRun: () => void;
  session: DrawVariantsSessionExtendedDto | null;
  readOnly: boolean;
  canAdopt: boolean;
  actionBusy: boolean;
  selectedForHybrid: readonly string[];
  onToggleHybridPick: (variantId: string) => void;
  compareMode: boolean;
  onToggleCompareMode: (next: boolean) => void;
  sortByRank: boolean;
  onToggleSortByRank: (next: boolean) => void;
  onHybridSynthesize: (beatInstructions: string) => Promise<void>;
  onCritiqueAndRegenerate: (critique: string, positiveReplacement: string) => Promise<boolean>;
  lastReceiptSummary?: string | null;
  t: TranslateFn;
}

const VARIANT_COUNT_OPTIONS = [2, 3, 4, 5, 6, 7, 8, 9, 10] as const;

export function OpeningArenaPanel({
  mode,
  onModeChange,
  variantCount,
  onVariantCountChange,
  directorConstraints,
  onToggleDirectorConstraint,
  optionalConstraints,
  onOptionalConstraintsChange,
  antiClicheInput,
  onAntiClicheInputChange,
  openingReference,
  onClearOpeningReference,
  running,
  onCancelRun,
  session,
  readOnly,
  canAdopt,
  actionBusy,
  selectedForHybrid,
  onToggleHybridPick,
  compareMode,
  onToggleCompareMode,
  sortByRank,
  onToggleSortByRank,
  onHybridSynthesize,
  onCritiqueAndRegenerate,
  lastReceiptSummary,
  t,
}: OpeningArenaPanelProps) {
  const [optionalExpanded, setOptionalExpanded] = useState(false);
  const [hybridExpanded, setHybridExpanded] = useState(false);
  const [critiqueExpanded, setCritiqueExpanded] = useState(false);
  const [beatInstructions, setBeatInstructions] = useState('');
  const [critiqueText, setCritiqueText] = useState('');
  const [positiveReplacement, setPositiveReplacement] = useState('');
  const modeOptions = useMemo<readonly SegmentedOption<DrawVariantMode>[]>(
    () => [
      {
        value: 'standard',
        label: t('cocreation.draw.arena.modeStandard'),
        testId: 'draw-mode-standard',
      },
      {
        value: 'opening',
        label: t('cocreation.draw.arena.modeOpening'),
        testId: 'draw-mode-opening',
      },
      {
        value: 'scenario_pivot',
        label: t('cocreation.draw.arena.modeScenarioPivot'),
        testId: 'draw-mode-scenario-pivot',
      },
    ],
    [t],
  );

  const okVariants = useMemo(
    () => (session?.variants ?? []).filter((v) => v.status === 'ok'),
    [session],
  );
  const hasBlindRanking = useMemo(
    () =>
      Boolean(session?.arenaRanking) ||
      (session?.variants ?? []).some((v) => typeof v.blindRank === 'number'),
    [session],
  );
  const comparePair = useMemo<DrawVariantCandidateDto[]>(() => {
    if (!compareMode || okVariants.length < 2) return [];
    const picked = selectedForHybrid
      .map((id) => okVariants.find((v) => v.variantId === id))
      .filter((v): v is DrawVariantCandidateDto => Boolean(v));
    return picked.length >= 2
      ? picked.slice(0, 2)
      : sortVariantsForArena(okVariants, true).slice(0, 2);
  }, [compareMode, okVariants, selectedForHybrid]);

  const activeOptionalCount = useMemo(
    () => Object.values(optionalConstraints).filter((v) => v.trim().length > 0).length,
    [optionalConstraints],
  );

  return (
    <PanelShell
      as="section"
      surface="layer"
      className="cc-arena-panel"
      data-testid="opening-arena-panel"
    >
      <PanelBody flush fadeEdges={false} className="cc-stack cc-stack--tight">
        <div className="cc-arena-mode-bar">
          <SegmentedControl<DrawVariantMode>
            options={modeOptions}
            value={mode}
            onChange={onModeChange}
            size="sm"
            variant="compact"
            disabled={running || actionBusy}
            aria-label={t('cocreation.draw.arena.modeAria')}
            data-testid="draw-mode-selector"
          />
          {mode !== 'standard' && (
            <div className="cc-arena-count-control">
              <label className="cc-arena-inline-label" htmlFor="cc-arena-variant-count">
                {t('cocreation.draw.arena.variantCountLabel')}
              </label>
              <Select
                id="cc-arena-variant-count"
                size="small"
                value={String(variantCount)}
                disabled={running || actionBusy}
                data-testid="arena-variant-count-select"
                onChange={(_, data) => {
                  const parsed = Number(data.value);
                  if (
                    Number.isInteger(parsed) &&
                    parsed >= OPENING_ARENA_MIN_VARIANTS &&
                    parsed <= OPENING_ARENA_MAX_VARIANTS
                  ) {
                    onVariantCountChange(parsed);
                  }
                }}
              >
                {VARIANT_COUNT_OPTIONS.map((num) => (
                  <option key={num} value={String(num)}>
                    {t('cocreation.draw.arena.variantCountOption', { count: num })}
                  </option>
                ))}
              </Select>
            </div>
          )}
        </div>

        {mode === 'opening' && (
          <div className="cc-surface-card cc-stack--tight" data-testid="arena-opening-config">
            {openingReference ? (
              <InlineNotice intent="info" compact data-testid="arena-opening-ref-notice">
                {t('decon.openingRef.banner', { source: openingReference.sourceLabel })}
                {onClearOpeningReference && (
                  <Button
                    size="small"
                    appearance="subtle"
                    onClick={onClearOpeningReference}
                    data-testid="arena-opening-ref-clear"
                  >
                    {t('decon.openingRef.clear')}
                  </Button>
                )}
              </InlineNotice>
            ) : (
              <InlineNotice intent="info" compact>
                {t('cocreation.draw.arena.openingModeHint')}
              </InlineNotice>
            )}
            <Field label={t('cocreation.draw.arena.antiClicheLabel')}>
              <Input
                size="small"
                value={antiClicheInput}
                disabled={running || actionBusy || readOnly}
                placeholder={t('cocreation.draw.arena.antiClichePlaceholder')}
                data-testid="arena-anti-cliche-input"
                onChange={(_, data) => onAntiClicheInputChange(data.value)}
              />
            </Field>
          </div>
        )}

        {mode === 'scenario_pivot' && (
          <div className="cc-surface-card cc-stack--tight" data-testid="arena-scenario-config">
            <div className="cc-section-header">
              <span className="cc-section-title">
                <FluentIcon name="sparkle" />
                {t('cocreation.draw.arena.directorPresetsTitle')}
              </span>
              <Badge size="small" appearance="tint" color="informative">
                {t('cocreation.draw.arena.selectedCount', { count: directorConstraints.length })}
              </Badge>
            </div>
            <div className="cc-chip-list" data-testid="arena-director-presets">
              {SCENARIO_DIRECTOR_CONSTRAINT_IDS.map((id) => {
                const checked = directorConstraints.includes(id);
                return (
                  <ToggleButton
                    key={id}
                    size="small"
                    appearance={checked ? 'primary' : 'subtle'}
                    checked={checked}
                    disabled={running || actionBusy || readOnly}
                    data-testid={`arena-director-preset-${id}`}
                    onClick={() => onToggleDirectorConstraint(id)}
                  >
                    {t(`cocreation.draw.arena.preset.${id}`)}
                  </ToggleButton>
                );
              })}
            </div>

            <div className="cc-arena-disclosure-row">
              <Button
                size="small"
                appearance="subtle"
                icon={<FluentIcon name={optionalExpanded ? 'chevronDown' : 'chevronRight'} />}
                aria-expanded={optionalExpanded}
                data-testid="arena-optional-constraints-toggle"
                onClick={() => setOptionalExpanded((v) => !v)}
              >
                {t('cocreation.draw.arena.optionalConstraintsToggle')}
                {activeOptionalCount > 0 ? ` (${activeOptionalCount})` : ''}
              </Button>
            </div>
            <SpringCollapse open={optionalExpanded}>
              <div className="cc-field-grid" data-testid="arena-optional-constraints-fields">
                <Field label={t('cocreation.draw.arena.optTimeSpace')}>
                  <Input
                    size="small"
                    value={optionalConstraints.timeSpace}
                    disabled={running || actionBusy || readOnly}
                    placeholder={t('cocreation.draw.arena.optTimeSpacePlaceholder')}
                    data-testid="arena-opt-timeSpace"
                    onChange={(_, data) => onOptionalConstraintsChange({ timeSpace: data.value })}
                  />
                </Field>
                <Field label={t('cocreation.draw.arena.optRelationshipPressure')}>
                  <Input
                    size="small"
                    value={optionalConstraints.relationshipPressure}
                    disabled={running || actionBusy || readOnly}
                    placeholder={t('cocreation.draw.arena.optRelationshipPressurePlaceholder')}
                    data-testid="arena-opt-relationshipPressure"
                    onChange={(_, data) =>
                      onOptionalConstraintsChange({ relationshipPressure: data.value })
                    }
                  />
                </Field>
                <Field label={t('cocreation.draw.arena.optCorePropOrSecret')}>
                  <Input
                    size="small"
                    value={optionalConstraints.corePropOrSecret}
                    disabled={running || actionBusy || readOnly}
                    placeholder={t('cocreation.draw.arena.optCorePropOrSecretPlaceholder')}
                    data-testid="arena-opt-corePropOrSecret"
                    onChange={(_, data) =>
                      onOptionalConstraintsChange({ corePropOrSecret: data.value })
                    }
                  />
                </Field>
                <Field label={t('cocreation.draw.arena.optSensoryAnchor')}>
                  <Input
                    size="small"
                    value={optionalConstraints.sensoryAnchor}
                    disabled={running || actionBusy || readOnly}
                    placeholder={t('cocreation.draw.arena.optSensoryAnchorPlaceholder')}
                    data-testid="arena-opt-sensoryAnchor"
                    onChange={(_, data) =>
                      onOptionalConstraintsChange({ sensoryAnchor: data.value })
                    }
                  />
                </Field>
              </div>
            </SpringCollapse>
          </div>
        )}

        {running && (
          <div className="cc-arena-progress-bar" data-testid="arena-progress-strip">
            <div className="cc-row cc-row--between cc-row--wrap">
              <span className="cc-muted">
                {t('cocreation.draw.generatingDesc', { count: variantCount })}
              </span>
              <Button
                size="small"
                appearance="secondary"
                icon={<FluentIcon name="stop" />}
                data-testid="draw-cancel-btn"
                onClick={onCancelRun}
              >
                {t('cocreation.draw.arena.cancelRun')}
              </Button>
            </div>
            <ProgressBar thickness="medium" />
          </div>
        )}

        {session && okVariants.length > 0 && (
          <div className="cc-arena-toolbar" data-testid="arena-results-toolbar">
            <div className="cc-row cc-row--wrap">
              {hasBlindRanking && (
                <Badge
                  size="small"
                  appearance="tint"
                  color="brand"
                  data-testid="arena-ranking-badge"
                >
                  {session.arenaRanking?.method === 'llm_bradley_terry'
                    ? t('cocreation.draw.arena.rankingBlindPairwise')
                    : t('cocreation.draw.arena.rankingRubricRank')}
                </Badge>
              )}
              {typeof session.groundedContextTokens === 'number' &&
                session.groundedContextTokens > 0 && (
                  <Badge size="small" appearance="tint" color="informative">
                    {t('cocreation.draw.arena.groundedBadge')}
                  </Badge>
                )}
            </div>

            <div className="cc-row cc-row--wrap">
              {hasBlindRanking && (
                <ToggleButton
                  size="small"
                  appearance="subtle"
                  checked={sortByRank}
                  data-testid="arena-sort-rank-toggle"
                  onClick={() => onToggleSortByRank(!sortByRank)}
                >
                  {t('cocreation.draw.arena.sortByRank')}
                </ToggleButton>
              )}
              {okVariants.length >= 2 && (
                <ToggleButton
                  size="small"
                  appearance={compareMode ? 'primary' : 'subtle'}
                  checked={compareMode}
                  icon={<FluentIcon name="splitHorizontal" />}
                  data-testid="arena-compare-toggle"
                  onClick={() => onToggleCompareMode(!compareMode)}
                >
                  {t('cocreation.draw.arena.sideBySideCompare')}
                </ToggleButton>
              )}
              {!readOnly && okVariants.length >= 2 && (
                <Button
                  size="small"
                  appearance={hybridExpanded ? 'primary' : 'secondary'}
                  icon={<FluentIcon name="branch" />}
                  aria-expanded={hybridExpanded}
                  data-testid="arena-hybrid-panel-toggle"
                  onClick={() => setHybridExpanded((v) => !v)}
                >
                  {t('cocreation.draw.arena.hybridAction', { count: selectedForHybrid.length })}
                </Button>
              )}
              {!readOnly && (
                <Button
                  size="small"
                  appearance={critiqueExpanded ? 'primary' : 'secondary'}
                  icon={<FluentIcon name="review" />}
                  aria-expanded={critiqueExpanded}
                  data-testid="arena-critique-panel-toggle"
                  onClick={() => setCritiqueExpanded((v) => !v)}
                >
                  {t('cocreation.draw.arena.critiqueAction')}
                </Button>
              )}
            </div>
          </div>
        )}

        {lastReceiptSummary && (
          <InlineNotice intent="success" compact data-testid="arena-opinion-receipt-notice">
            {t('cocreation.draw.arena.critiqueSavedNotice', { summary: lastReceiptSummary })}
          </InlineNotice>
        )}

        {session && !readOnly && okVariants.length >= 2 && (
          <SpringCollapse open={hybridExpanded}>
            <div
              className="cc-surface-card cc-surface-card--opaque"
              data-testid="arena-hybrid-panel"
            >
              <div className="cc-section-header">
                <span className="cc-section-title">
                  <FluentIcon name="branch" />
                  {t('cocreation.draw.arena.hybridTitle')}
                </span>
                <Badge
                  size="small"
                  appearance="tint"
                  color={selectedForHybrid.length >= 2 ? 'brand' : 'warning'}
                >
                  {t('cocreation.draw.arena.hybridSelectedBadge', {
                    count: selectedForHybrid.length,
                  })}
                </Badge>
              </div>
              <div className="cc-chip-list">
                {okVariants.map((variant) => (
                  <Checkbox
                    key={variant.variantId}
                    label={variant.label}
                    checked={selectedForHybrid.includes(variant.variantId)}
                    disabled={actionBusy}
                    data-testid={`arena-hybrid-checkbox-${variant.variantId}`}
                    onChange={() => onToggleHybridPick(variant.variantId)}
                  />
                ))}
              </div>
              <Field label={t('cocreation.draw.arena.hybridInstructionsLabel')}>
                <Textarea
                  rows={2}
                  maxLength={4000}
                  value={beatInstructions}
                  disabled={actionBusy}
                  placeholder={t('cocreation.draw.arena.hybridInstructionsPlaceholder')}
                  data-testid="arena-hybrid-instructions"
                  onChange={(_, data) => setBeatInstructions(data.value)}
                />
              </Field>
              <div className="cc-row cc-row--between cc-row--wrap">
                <span className="cc-muted">{t('cocreation.draw.arena.hybridHint')}</span>
                <Button
                  size="small"
                  appearance="primary"
                  icon={<FluentIcon name="sparkle" />}
                  disabled={actionBusy || !canAdopt || selectedForHybrid.length < 2}
                  data-testid="arena-hybrid-submit-btn"
                  onClick={() => void onHybridSynthesize(beatInstructions)}
                >
                  {actionBusy
                    ? t('cocreation.common.saving')
                    : t('cocreation.draw.arena.hybridSubmit')}
                </Button>
              </div>
            </div>
          </SpringCollapse>
        )}

        {session && !readOnly && (
          <SpringCollapse open={critiqueExpanded}>
            <div
              className="cc-surface-card cc-surface-card--opaque"
              data-testid="arena-critique-panel"
            >
              <div className="cc-section-header">
                <span className="cc-section-title">
                  <FluentIcon name="review" />
                  {t('cocreation.draw.arena.critiqueTitle')}
                </span>
              </div>
              <Field label={t('cocreation.draw.arena.critiqueLabel')} required>
                <Textarea
                  rows={2}
                  value={critiqueText}
                  disabled={actionBusy}
                  placeholder={t('cocreation.draw.arena.critiquePlaceholder')}
                  data-testid="arena-critique-input"
                  onChange={(_, data) => setCritiqueText(data.value)}
                />
              </Field>
              <Field label={t('cocreation.draw.arena.positiveReplacementLabel')}>
                <Input
                  size="small"
                  maxLength={600}
                  value={positiveReplacement}
                  disabled={actionBusy}
                  placeholder={t('cocreation.draw.arena.positiveReplacementPlaceholder')}
                  data-testid="arena-positive-replacement-input"
                  onChange={(_, data) => setPositiveReplacement(data.value)}
                />
              </Field>
              <div className="cc-row cc-row--between cc-row--wrap">
                <span className="cc-muted">{t('cocreation.draw.arena.critiqueHint')}</span>
                <Button
                  size="small"
                  appearance="primary"
                  icon={<FluentIcon name="refresh" />}
                  disabled={actionBusy || running || !critiqueText.trim()}
                  data-testid="arena-critique-submit-btn"
                  onClick={() => {
                    const nextCritique = critiqueText.trim();
                    const nextPositive = positiveReplacement.trim();
                    void onCritiqueAndRegenerate(nextCritique, nextPositive).then((ok) => {
                      if (!ok) return;
                      setCritiqueText('');
                      setPositiveReplacement('');
                    });
                  }}
                >
                  {actionBusy
                    ? t('cocreation.draw.generating')
                    : t('cocreation.draw.arena.critiqueSubmit')}
                </Button>
              </div>
            </div>
          </SpringCollapse>
        )}

        {compareMode && comparePair.length === 2 && (
          <>
            <Divider />
            <div className="cc-arena-compare-grid" data-testid="arena-side-by-side-compare">
              {comparePair.map((variant) => (
                <article key={variant.variantId} className="cc-draw-card">
                  <div className="cc-row cc-row--between cc-row--wrap">
                    <span className="cc-section-title">{variant.label}</span>
                    <div className="cc-chip-list">
                      {typeof variant.blindRank === 'number' && (
                        <Badge size="small" appearance="tint" color="brand">
                          {t('cocreation.draw.arena.rankBadge', { rank: variant.blindRank })}
                        </Badge>
                      )}
                      {typeof variant.signingScore === 'number' && (
                        <Badge size="small" appearance="tint" color="informative">
                          {t('cocreation.draw.arena.signingScoreBadge', {
                            score: variant.signingScore,
                          })}
                        </Badge>
                      )}
                    </div>
                  </div>
                  <div className="cc-draw-prose cc-draw-prose--compare">
                    <MarkdownView content={variant.text} compact />
                  </div>
                </article>
              ))}
            </div>
          </>
        )}
      </PanelBody>
    </PanelShell>
  );
}

export interface OpeningArenaVariantGridProps {
  session: DrawVariantsSessionExtendedDto;
  variants: readonly DrawVariantCandidateDto[];
  readOnly: boolean;
  actionBusy: boolean;
  committingId: string | null;
  hasAdoptTarget: boolean;
  autoCreateChapter: boolean;
  selectedForHybrid: readonly string[];
  onToggleHybridPick: (variantId: string) => void;
  onAdoptVariant: (variantId: string, label: string) => void;
  renderVariantError: (message: string) => ReactNode;
  t: TranslateFn;
}

export function OpeningArenaVariantGrid({
  session,
  variants,
  readOnly,
  actionBusy,
  committingId,
  hasAdoptTarget,
  autoCreateChapter,
  selectedForHybrid,
  onToggleHybridPick,
  onAdoptVariant,
  renderVariantError,
  t,
}: OpeningArenaVariantGridProps) {
  return (
    <>
      <Divider />
      <div className="cc-row cc-row--between cc-row--wrap">
        <h3 className="cc-section-title">
          <FluentIcon name="grid" />
          {t('cocreation.draw.resultsTitle', { count: session.variants.length })}
        </h3>
        <Badge size="small" appearance="tint" color="brand">
          {t('cocreation.recall.trackBadge', {
            track: t(`cocreation.common.track.${session.effectiveRatingTrack}`),
          })}
        </Badge>
      </div>
      <div className="cc-draw-grid" data-testid="draw-variants-grid">
        {variants.map((variant) => {
          const isWinner = session.winnerVariantId === variant.variantId;
          const isCommitting = committingId === variant.variantId;
          const isHybridPicked = selectedForHybrid.includes(variant.variantId);
          return (
            <article
              key={variant.variantId}
              className={`cc-draw-card${isWinner ? ' cc-draw-card--winner' : ''}`}
              data-testid={`draw-variant-card-${variant.variantId}`}
            >
              <div className="cc-row cc-row--between cc-row--wrap">
                <div className="cc-row cc-row--wrap">
                  {variant.status === 'ok' && !readOnly && (
                    <Checkbox
                      checked={isHybridPicked}
                      disabled={actionBusy || Boolean(committingId)}
                      aria-label={t('cocreation.draw.arena.pickForCompareOrHybrid', {
                        label: variant.label,
                      })}
                      data-testid={`arena-pick-${variant.variantId}`}
                      onChange={() => onToggleHybridPick(variant.variantId)}
                    />
                  )}
                  <span className="cc-section-title">{variant.label}</span>
                </div>
                <div className="cc-chip-list">
                  {typeof variant.blindRank === 'number' && (
                    <Badge
                      size="small"
                      appearance="tint"
                      color={variant.blindRank === 1 ? 'brand' : 'informative'}
                      data-testid={`draw-rank-${variant.variantId}`}
                    >
                      {t('cocreation.draw.arena.rankBadge', { rank: variant.blindRank })}
                    </Badge>
                  )}
                  {typeof variant.signingScore === 'number' && (
                    <Badge
                      size="small"
                      appearance="tint"
                      color="success"
                      data-testid={`draw-signing-score-${variant.variantId}`}
                    >
                      {t('cocreation.draw.arena.signingScoreBadge', {
                        score: variant.signingScore,
                      })}
                    </Badge>
                  )}
                  {isWinner && (
                    <Badge size="small" appearance="tint" color="success">
                      {t('cocreation.draw.winnerBadge')}
                    </Badge>
                  )}
                  <Badge
                    size="small"
                    appearance="tint"
                    color={variant.status === 'ok' ? 'informative' : 'danger'}
                  >
                    {variant.status === 'ok'
                      ? t('cocreation.draw.charsBadge', { count: variant.metrics.charCount })
                      : t('cocreation.draw.errorBadge')}
                  </Badge>
                </div>
              </div>
              {variant.status === 'ok' && (
                <div className="cc-chip-list">
                  <Badge size="small" appearance="tint" color="subtle">
                    {t('cocreation.draw.dialogueRatio', {
                      percent: Math.round(variant.metrics.dialogueRatio * 100),
                    })}
                  </Badge>
                  <Badge size="small" appearance="tint" color="subtle">
                    {t('cocreation.draw.avgSentence', {
                      value: variant.metrics.avgSentenceLength.toFixed(1),
                    })}
                  </Badge>
                  <Badge size="small" appearance="tint" color="subtle">
                    {t('cocreation.draw.latencyMs', { ms: Math.round(variant.latencyMs) })}
                  </Badge>
                </div>
              )}
              {variant.status === 'ok' &&
                Array.isArray(variant.signingHighlights) &&
                variant.signingHighlights.length > 0 && (
                  <div
                    className="cc-arena-highlights"
                    data-testid={`draw-highlights-${variant.variantId}`}
                  >
                    {variant.signingHighlights.slice(0, 3).map((item, idx) => (
                      <span key={idx} className="cc-muted">
                        · {item}
                      </span>
                    ))}
                  </div>
                )}
              {variant.status === 'error' ? (
                renderVariantError(variant.error || t('cocreation.common.actionFailed'))
              ) : (
                <div className="cc-draw-prose">
                  <MarkdownView content={variant.text} compact />
                </div>
              )}
              {variant.status === 'ok' && !readOnly && (
                <Button
                  size="small"
                  appearance={isWinner ? 'secondary' : 'primary'}
                  icon={<FluentIcon name="check" />}
                  disabled={
                    Boolean(committingId) ||
                    actionBusy ||
                    !hasAdoptTarget ||
                    (session.committed && isWinner)
                  }
                  data-testid={`draw-adopt-${variant.variantId}`}
                  onClick={() => onAdoptVariant(variant.variantId, variant.label)}
                >
                  {isWinner
                    ? t('cocreation.draw.adoptedLabel')
                    : isCommitting
                      ? t('cocreation.common.saving')
                      : autoCreateChapter
                        ? t('cocreation.draw.arena.adoptCreateCh1Action')
                        : t('cocreation.draw.adoptAction')}
                </Button>
              )}
            </article>
          );
        })}
      </div>
    </>
  );
}
