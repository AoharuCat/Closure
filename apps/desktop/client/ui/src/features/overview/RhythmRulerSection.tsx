import { useRef, useState } from 'react';
import type { z } from 'zod';
import {
  GENRE_PLOT_RULER_PRESETS,
  type GenrePlotRulerPreset,
  type PlotRulerBand,
  type PlotRulerProfile,
  type StructureStrictness,
  type creativeBriefSchema,
} from '@closure/shared-contracts';
import {
  ArrowDownloadRegular,
  CheckmarkRegular,
  EditRegular,
  FlashRegular,
} from '@fluentui/react-icons';
import {
  Badge,
  Button,
  FluentIcon,
  InfoLabel,
  Input,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Tooltip,
} from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import { useI18n } from '../../shared/i18n/useI18n';
import { useToastStore } from '../../shared/store/toastStore';
import { notifySandboxReadonly } from '../tour/sandboxGuard';
import { DeconPlotRulerImportDialog } from './DeconPlotRulerImportDialog';
import {
  CORE_DOMAIN_PRESET_KEYS,
  RULER_BAND_BOUNDS,
  STRUCTURE_STRICTNESS_OPTIONS,
  SUBGENRE_PRESET_KEYS,
  computeBandTrackGeometry,
  formatBandCore,
  formatBandOuter,
  formatRulerNumber,
  normalizePlotRulerBand,
  resolveRulerDisplay,
  type RulerBandMetricKey,
  type RulerMetricKey,
} from './plotRulerHelpers';

type CreativeBrief = z.infer<typeof creativeBriefSchema>;

export interface RhythmRulerSectionProps {
  creativeBrief: CreativeBrief | undefined;
  projectPath?: string;
  projectId?: string;
  allowAdult?: boolean;
  isSandboxShowcase: boolean;
  resolvedLocale: string;
  onUpdateBrief: (patch: Partial<CreativeBrief>) => void;
  onNavigateToDecon: () => void;
}

interface BandDraft {
  min: string;
  p25: string;
  p75: string;
  max: string;
  variance_note: string;
}

export function RhythmRulerSection({
  creativeBrief,
  projectPath,
  projectId,
  allowAdult = false,
  isSandboxShowcase,
  resolvedLocale,
  onUpdateBrief,
  onNavigateToDecon,
}: RhythmRulerSectionProps) {
  const { t } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);

  const [presetPopoverOpen, setPresetPopoverOpen] = useState(false);
  const [deconDialogOpen, setDeconDialogOpen] = useState(false);
  const [editingMetric, setEditingMetric] = useState<RulerMetricKey | null>(null);
  const [bandDraft, setBandDraft] = useState<BandDraft>({
    min: '',
    p25: '',
    p75: '',
    max: '',
    variance_note: '',
  });
  const [starveDraft, setStarveDraft] = useState('');

  const genreTags = creativeBrief?.genre_tags ?? [];
  const profile = creativeBrief?.plot_ruler_profile;
  const strictness: StructureStrictness = creativeBrief?.structure_strictness ?? 'balanced_organic';
  const resolved = resolveRulerDisplay(profile, genreTags, { allowAdult });
  const visibleCoreDomainKeys = CORE_DOMAIN_PRESET_KEYS.filter(
    (key) => allowAdult || GENRE_PLOT_RULER_PRESETS[key].adultOnly !== true,
  );
  const visibleSubgenreKeys = SUBGENRE_PRESET_KEYS.filter(
    (key) => allowAdult || GENRE_PLOT_RULER_PRESETS[key].adultOnly !== true,
  );

  const guardEditable = (): boolean => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return false;
    }
    return true;
  };

  const handleSelectStrictness = (next: StructureStrictness) => {
    if (!guardEditable()) return;
    onUpdateBrief({ structure_strictness: next });
  };

  const handleApplyGenrePreset = (preset: GenrePlotRulerPreset) => {
    if (!guardEditable()) return;
    const nextProfile: PlotRulerProfile = {
      ...preset,
      source: 'genre_preset',
      generatedAt: new Date().toISOString(),
    };
    onUpdateBrief({ plot_ruler_profile: nextProfile });
    setPresetPopoverOpen(false);
    setEditingMetric(null);
    showToast(t('overviewSetup.rulerPresetAppliedToast', { label: preset.label }), 'success');
  };

  const handleApplyImportedProfile = (nextProfile: PlotRulerProfile, toastMessage: string) => {
    if (!guardEditable()) return;
    onUpdateBrief({ plot_ruler_profile: nextProfile });
    setEditingMetric(null);
    showToast(toastMessage, 'success');
  };

  const openTweakEditor = (metric: RulerMetricKey) => {
    if (!guardEditable()) return;
    if (editingMetric === metric) {
      setEditingMetric(null);
      return;
    }
    setEditingMetric(metric);
    if (metric === 'sellingPointMaxStarvationChapters') {
      setStarveDraft(String(resolved.sellingPointMaxStarvationChapters));
      return;
    }
    const band = resolved[metric];
    const decimals = RULER_BAND_BOUNDS[metric].decimals;
    setBandDraft({
      min: formatRulerNumber(band.min, decimals),
      p25: formatRulerNumber(band.p25, decimals),
      p75: formatRulerNumber(band.p75, decimals),
      max: formatRulerNumber(band.max, decimals),
      variance_note: band.variance_note ?? '',
    });
  };

  const commitTweakEditor = () => {
    if (!editingMetric || !guardEditable()) return;
    const baseProfile: PlotRulerProfile = {
      compressionToReboundRatioBand: resolved.compressionToReboundRatioBand,
      unitChapterSpanBand: resolved.unitChapterSpanBand,
      hookDensityPer10EpisodesBand: resolved.hookDensityPer10EpisodesBand,
      sellingPointMaxStarvationChapters: resolved.sellingPointMaxStarvationChapters,
      ...(resolved.foreshadowDensityPer10kBand
        ? { foreshadowDensityPer10kBand: resolved.foreshadowDensityPer10kBand }
        : {}),
      ...(profile ?? {}),
    };

    if (editingMetric === 'sellingPointMaxStarvationChapters') {
      const parsed = Math.max(
        1,
        Math.min(30, Math.round(Number(starveDraft) || resolved.sellingPointMaxStarvationChapters)),
      );
      onUpdateBrief({
        plot_ruler_profile: {
          ...baseProfile,
          sellingPointMaxStarvationChapters: parsed,
          source: profile?.sourceDeconTitle ? 'decon_derived' : 'author_custom',
          generatedAt: new Date().toISOString(),
        },
      });
    } else {
      const bounds = RULER_BAND_BOUNDS[editingMetric];
      const nextBand = normalizePlotRulerBand(
        {
          min: Number(bandDraft.min),
          p25: Number(bandDraft.p25),
          p75: Number(bandDraft.p75),
          max: Number(bandDraft.max),
          variance_note: bandDraft.variance_note,
        },
        resolved[editingMetric],
        bounds,
      );
      onUpdateBrief({
        plot_ruler_profile: {
          ...baseProfile,
          [editingMetric]: nextBand,
          source: profile?.sourceDeconTitle ? 'decon_derived' : 'author_custom',
          generatedAt: new Date().toISOString(),
        },
      });
    }

    setEditingMetric(null);
    showToast(t('overviewSetup.rulerTweakSavedToast'), 'success');
  };

  const sourceBadgeText =
    resolved.sourceKind === 'decon'
      ? t('overviewSetup.rulerSourceDeconBadge', { title: resolved.sourceLabel ?? '' })
      : resolved.sourceKind === 'preset'
        ? t('overviewSetup.rulerSourcePresetBadge', { label: resolved.sourceLabel ?? '' })
        : resolved.sourceKind === 'custom'
          ? t('overviewSetup.rulerSourceCustomBadge')
          : t('overviewSetup.rulerSourceDefaultBadge');

  const sourceBadgeColor =
    resolved.sourceKind === 'decon'
      ? 'brand'
      : resolved.sourceKind === 'preset'
        ? 'informative'
        : 'subtle';

  const bandCards: Array<{
    key: RulerBandMetricKey;
    title: string;
    tooltip: string;
    band: PlotRulerBand;
    unit: string;
    toneClass: string;
  }> = [
    {
      key: 'compressionToReboundRatioBand',
      title: t('overviewSetup.rulerMetricRatioTitle'),
      tooltip: t('overviewSetup.rulerMetricRatioTooltip'),
      band: resolved.compressionToReboundRatioBand,
      unit: t('overviewSetup.rulerUnitRatio'),
      toneClass: 'overview-ruler-tile--ratio',
    },
    {
      key: 'unitChapterSpanBand',
      title: t('overviewSetup.rulerMetricUnitTitle'),
      tooltip: t('overviewSetup.rulerMetricUnitTooltip'),
      band: resolved.unitChapterSpanBand,
      unit: t('overviewSetup.rulerUnitChapters'),
      toneClass: 'overview-ruler-tile--unit',
    },
    {
      key: 'hookDensityPer10EpisodesBand',
      title: t('overviewSetup.rulerMetricHookTitle'),
      tooltip: t('overviewSetup.rulerMetricHookTooltip'),
      band: resolved.hookDensityPer10EpisodesBand,
      unit: t('overviewSetup.rulerUnitHooksPer10'),
      toneClass: 'overview-ruler-tile--hook',
    },
  ];

  const renderPresetOption = (preset: GenrePlotRulerPreset, isMatched: boolean) => {
    const isCurrent = profile?.presetKey === preset.presetKey && !profile?.sourceDeconTitle;
    return (
      <Button
        key={preset.presetKey}
        size="small"
        appearance="subtle"
        className={`overview-ruler-preset-item${isMatched ? ' is-recommended' : ''}${isCurrent ? ' is-current' : ''}`}
        data-preset-key={preset.presetKey}
        data-preset-recommended={isMatched ? 'true' : undefined}
        onClick={() => handleApplyGenrePreset(preset)}
      >
        <span className="overview-ruler-preset-item__body">
          <span className="overview-ruler-preset-item__top">
            <span className="overview-ruler-preset-item__label">{preset.label}</span>
            <span className="overview-ruler-preset-item__badges">
              {isMatched ? (
                <Badge appearance="tint" color="brand" size="small">
                  {t('overviewSetup.rulerPresetMatchedBadge')}
                </Badge>
              ) : null}
              {isCurrent ? <CheckmarkRegular aria-hidden="true" /> : null}
            </span>
          </span>
          <span className="overview-ruler-preset-item__meta">
            {t('overviewSetup.rulerPresetMiniSummary', {
              ratio: formatBandCore(preset.compressionToReboundRatioBand, 2),
              unit: formatBandCore(preset.unitChapterSpanBand, 0),
              starve: preset.sellingPointMaxStarvationChapters,
            })}
          </span>
        </span>
      </Button>
    );
  };

  const starveHintKey =
    strictness === 'commercial_tight'
      ? 'overviewSetup.rulerStarveHintTight'
      : strictness === 'literary_freeform'
        ? 'overviewSetup.rulerStarveHintFreeform'
        : 'overviewSetup.rulerStarveHintBalanced';

  const lastEditingMetricRef = useRef<RulerMetricKey | null>(null);
  if (editingMetric) {
    lastEditingMetricRef.current = editingMetric;
  }
  const activeEditorMetric = editingMetric ?? lastEditingMetricRef.current;

  const editingMetricTitle =
    activeEditorMetric === 'compressionToReboundRatioBand'
      ? t('overviewSetup.rulerMetricRatioTitle')
      : activeEditorMetric === 'unitChapterSpanBand'
        ? t('overviewSetup.rulerMetricUnitTitle')
        : activeEditorMetric === 'hookDensityPer10EpisodesBand'
          ? t('overviewSetup.rulerMetricHookTitle')
          : activeEditorMetric === 'sellingPointMaxStarvationChapters'
            ? t('overviewSetup.rulerMetricStarveTitle')
            : '';

  return (
    <div className="overview-setup-deck__block overview-ruler" data-testid="overview-rhythm-ruler">
      {/* Header + Action Toolbar */}
      <div className="overview-ruler__top">
        <div className="overview-setup-deck__title-row">
          <InfoLabel
            size="small"
            info={t('overviewSetup.rulerInfoTooltip')}
            className="overview-info-label"
            label={{ className: 'overview-contract-label' }}
          >
            {t('overviewSetup.rulerTitle')}
          </InfoLabel>
          <Badge
            appearance={resolved.sourceKind === 'decon' ? 'tint' : 'outline'}
            color={sourceBadgeColor}
            data-testid="ruler-source-badge"
          >
            {sourceBadgeText}
          </Badge>
        </div>

        <div className="overview-ruler__actions">
          <Button
            size="small"
            appearance="secondary"
            icon={<ArrowDownloadRegular />}
            disabled={isSandboxShowcase}
            data-testid="rhythm-ruler-import-btn"
            onClick={() => {
              if (!guardEditable()) return;
              setDeconDialogOpen(true);
            }}
          >
            {t('overviewSetup.rulerImportDeconBtn')}
          </Button>

          <Popover
            open={presetPopoverOpen}
            onOpenChange={(_, data) => setPresetPopoverOpen(data.open)}
            positioning="below-end"
            trapFocus
          >
            <PopoverTrigger disableButtonEnhancement>
              <Button
                size="small"
                appearance="outline"
                icon={<FlashRegular />}
                disabled={isSandboxShowcase}
                className="overview-volume-preset-btn"
                data-testid="rhythm-ruler-preset-trigger"
              >
                {t('overviewSetup.rulerApplyPresetBtn')}
              </Button>
            </PopoverTrigger>
            <PopoverSurface
              className="overview-ruler-preset-popover"
              data-testid="rhythm-ruler-preset-popover"
            >
              <div className="overview-ruler-preset-popover__head">
                <span className="overview-desire-popover__title">
                  {t('overviewSetup.rulerPresetPopoverTitle')}
                </span>
                <span className="overview-desire-popover__hint">
                  {t('overviewSetup.rulerPresetPopoverHint')}
                </span>
              </div>

              {resolved.matchedGenrePreset ? (
                <div className="overview-ruler-preset-group">
                  <span className="overview-ruler-preset-group__label">
                    {t('overviewSetup.rulerPresetRecommendedGroup')}
                  </span>
                  {renderPresetOption(resolved.matchedGenrePreset, true)}
                </div>
              ) : null}

              <div className="overview-ruler-preset-group">
                <span className="overview-ruler-preset-group__label">
                  {t('overviewSetup.rulerPresetCoreDomainsGroup')}
                </span>
                {visibleCoreDomainKeys.map((key) =>
                  renderPresetOption(
                    GENRE_PLOT_RULER_PRESETS[key],
                    resolved.matchedGenrePreset?.presetKey === key,
                  ),
                )}
              </div>

              <div className="overview-ruler-preset-group">
                <span className="overview-ruler-preset-group__label">
                  {t('overviewSetup.rulerPresetSubgenresGroup')}
                </span>
                {visibleSubgenreKeys.map((key) =>
                  renderPresetOption(
                    GENRE_PLOT_RULER_PRESETS[key],
                    resolved.matchedGenrePreset?.presetKey === key,
                  ),
                )}
              </div>
            </PopoverSurface>
          </Popover>
        </div>
      </div>

      {/* 三档节奏松紧度（commercial_tight / balanced_organic / literary_freeform） */}
      <div className="overview-ruler-strictness" data-testid="overview-structure-strictness">
        <div className="overview-ruler-strictness__controls">
          <InfoLabel
            size="small"
            info={t('overviewSetup.strictnessTooltip')}
            className="overview-compass__field-label overview-info-label"
            label={{ className: 'overview-guardrail-card__inline-label' }}
          >
            {t('overviewSetup.strictnessLabel')}
          </InfoLabel>
          <SegmentedControl<StructureStrictness>
            variant="pill"
            size="md"
            className="overview-perspective-pills"
            aria-label={t('overviewSetup.strictnessLabel')}
            value={strictness}
            onChange={handleSelectStrictness}
            options={STRUCTURE_STRICTNESS_OPTIONS.map((opt) => ({
              value: opt,
              label: t(`overviewSetup.strictness_${opt}`),
              buttonProps: { 'data-strictness': opt },
            }))}
          />
        </div>
        <p className="overview-ruler-strictness__desc">
          <span>{t(`overviewSetup.strictness_${strictness}_desc`)}</span>
          <span className="overview-ruler-strictness__reassure">
            {t('overviewSetup.strictnessReassurance')}
          </span>
        </p>
      </div>

      {/* 4 项非均质分布区间标尺 */}
      <div className="overview-ruler-grid" data-testid="overview-ruler-metrics">
        {bandCards.map(({ key, title, tooltip, band, unit, toneClass }) => {
          const bounds = RULER_BAND_BOUNDS[key];
          const geom = computeBandTrackGeometry(band, bounds.scaleMin, bounds.scaleMax);
          const coreText = formatBandCore(band, bounds.decimals);
          const minText = formatRulerNumber(band.min, bounds.decimals);
          const maxText = formatRulerNumber(band.max, bounds.decimals);
          const isEditing = editingMetric === key;

          return (
            <div
              key={key}
              className={`overview-ruler-tile ${toneClass}${isEditing ? ' is-editing' : ''}`}
              data-ruler-metric={key}
              data-band-min={minText}
              data-band-p25={formatRulerNumber(band.p25, bounds.decimals)}
              data-band-p75={formatRulerNumber(band.p75, bounds.decimals)}
              data-band-max={maxText}
            >
              <div className="overview-ruler-tile__head">
                <InfoLabel
                  size="small"
                  info={tooltip}
                  className="overview-ruler-tile__title-wrap overview-info-label"
                  label={{ className: 'overview-ruler-tile__title', title }}
                >
                  {title}
                </InfoLabel>
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<EditRegular />}
                  disabled={isSandboxShowcase}
                  className="overview-ruler-tile__edit-btn"
                  aria-label={t('overviewSetup.rulerTweakAria', { metric: title })}
                  aria-expanded={isEditing}
                  aria-controls={isEditing ? 'overview-ruler-tweak-editor-host' : undefined}
                  onClick={() => openTweakEditor(key)}
                >
                  {t('overviewSetup.rulerTweakBtn')}
                  <FluentIcon
                    name="chevronDown"
                    className={`overview-chevron overview-ruler-tile__chevron${isEditing ? ' is-open' : ''}`}
                  />
                </Button>
              </div>

              <div className="overview-ruler-tile__value-row">
                <span className="overview-ruler-tile__core">
                  {coreText}
                  <span className="overview-ruler-tile__unit"> {unit}</span>
                </span>
                <span className="overview-ruler-tile__core-tag">
                  {t('overviewSetup.rulerCoreBandLabel')}
                </span>
              </div>

              {/* 视觉双层区间轨道：浅色宽轨=min–max 弹性边界，深色核条=P25–P75 常见区间 */}
              <div className="overview-ruler-track" aria-hidden="true">
                <span
                  className="overview-ruler-track__outer"
                  style={{
                    left: `${geom.outerLeftPct}%`,
                    width: `${geom.outerWidthPct}%`,
                  }}
                />
                <span
                  className="overview-ruler-track__inner"
                  style={{
                    left: `${geom.innerLeftPct}%`,
                    width: `${geom.innerWidthPct}%`,
                  }}
                />
              </div>

              <span className="overview-ruler-tile__elastic">
                {t('overviewSetup.rulerElasticRangeUnit', {
                  min: minText,
                  max: maxText,
                  unit,
                })}
              </span>

              {band.variance_note ? (
                <Tooltip label={band.variance_note} multiline>
                  <p className="overview-ruler-tile__note">{band.variance_note}</p>
                </Tooltip>
              ) : null}
            </div>
          );
        })}

        {/* 第 4 格：卖点最大断粮上限 */}
        <div
          className={`overview-ruler-tile overview-ruler-tile--starve${
            strictness === 'literary_freeform' ? ' is-freeform' : ''
          }${editingMetric === 'sellingPointMaxStarvationChapters' ? ' is-editing' : ''}`}
          data-ruler-metric="sellingPointMaxStarvationChapters"
          data-starvation-max={String(resolved.sellingPointMaxStarvationChapters)}
        >
          <div className="overview-ruler-tile__head">
            <InfoLabel
              size="small"
              info={t('overviewSetup.rulerMetricStarveTooltip')}
              className="overview-ruler-tile__title-wrap overview-info-label"
              label={{
                className: 'overview-ruler-tile__title',
                title: t('overviewSetup.rulerMetricStarveTitle'),
              }}
            >
              {t('overviewSetup.rulerMetricStarveTitle')}
            </InfoLabel>
            <Button
              size="small"
              appearance="subtle"
              icon={<EditRegular />}
              disabled={isSandboxShowcase}
              className="overview-ruler-tile__edit-btn"
              aria-label={t('overviewSetup.rulerTweakAria', {
                metric: t('overviewSetup.rulerMetricStarveTitle'),
              })}
              aria-expanded={editingMetric === 'sellingPointMaxStarvationChapters'}
              aria-controls={
                editingMetric === 'sellingPointMaxStarvationChapters'
                  ? 'overview-ruler-tweak-editor-host'
                  : undefined
              }
              onClick={() => openTweakEditor('sellingPointMaxStarvationChapters')}
            >
              {t('overviewSetup.rulerTweakBtn')}
              <FluentIcon
                name="chevronDown"
                className={`overview-chevron overview-ruler-tile__chevron${
                  editingMetric === 'sellingPointMaxStarvationChapters' ? ' is-open' : ''
                }`}
              />
            </Button>
          </div>

          <div className="overview-ruler-tile__value-row">
            <span className="overview-ruler-tile__core">
              {t('overviewSetup.rulerStarveDisplay', {
                count: resolved.sellingPointMaxStarvationChapters,
              })}
            </span>
          </div>

          <span className="overview-ruler-tile__elastic">{t(starveHintKey)}</span>
          <p className="overview-ruler-tile__note">
            {t('overviewSetup.rulerStarveVarianceDefault')}
          </p>
        </div>
      </div>

      {/* 行内轻量微调面板（点击任一指标「微调」展开，一次只改一项，零嵌套套娃） */}
      <SpringCollapse
        open={editingMetric !== null}
        id="overview-ruler-tweak-editor-host"
        className="overview-collapse-host"
      >
        {activeEditorMetric ? (
          <div
            className="overview-ruler-editor"
            data-testid="overview-ruler-tweak-editor"
            data-editing-metric={activeEditorMetric}
          >
            <div className="overview-ruler-editor__head">
              <span className="overview-ruler-editor__title">
                {t('overviewSetup.rulerTweakPanelTitle', { metric: editingMetricTitle })}
              </span>
              <div className="overview-ruler-editor__actions">
                <Button size="small" appearance="subtle" onClick={() => setEditingMetric(null)}>
                  {t('overviewSetup.rulerTweakCancelBtn')}
                </Button>
                <Button
                  size="small"
                  appearance="primary"
                  data-testid="ruler-tweak-apply-btn"
                  onClick={commitTweakEditor}
                >
                  {t('overviewSetup.rulerTweakApplyBtn')}
                </Button>
              </div>
            </div>

            {activeEditorMetric === 'sellingPointMaxStarvationChapters' ? (
              <div className="overview-ruler-editor__starve-row">
                <label className="overview-ruler-editor__field">
                  <span>{t('overviewSetup.rulerTweakStarveLabel')}</span>
                  <Input
                    size="small"
                    type="number"
                    min={1}
                    max={30}
                    aria-label={t('overviewSetup.rulerTweakStarveLabel')}
                    value={starveDraft}
                    onChange={(_, data) => setStarveDraft(data.value)}
                  />
                </label>
              </div>
            ) : (
              <>
                <div className="overview-ruler-editor__band-grid">
                  {(
                    [
                      ['min', 'overviewSetup.rulerTweakMinLabel'],
                      ['p25', 'overviewSetup.rulerTweakP25Label'],
                      ['p75', 'overviewSetup.rulerTweakP75Label'],
                      ['max', 'overviewSetup.rulerTweakMaxLabel'],
                    ] as const
                  ).map(([fieldKey, labelKey]) => (
                    <label key={fieldKey} className="overview-ruler-editor__field">
                      <span>{t(labelKey)}</span>
                      <Input
                        size="small"
                        type="number"
                        step={RULER_BAND_BOUNDS[activeEditorMetric].step}
                        min={RULER_BAND_BOUNDS[activeEditorMetric].min}
                        max={RULER_BAND_BOUNDS[activeEditorMetric].max}
                        aria-label={t(labelKey)}
                        value={bandDraft[fieldKey]}
                        onChange={(_, data) =>
                          setBandDraft((prev) => ({ ...prev, [fieldKey]: data.value }))
                        }
                      />
                    </label>
                  ))}
                </div>
                <label className="overview-ruler-editor__field overview-ruler-editor__note-field">
                  <span>{t('overviewSetup.rulerTweakNoteLabel')}</span>
                  <Input
                    size="small"
                    aria-label={t('overviewSetup.rulerTweakNoteLabel')}
                    placeholder={t('overviewSetup.rulerTweakNotePlaceholder')}
                    value={bandDraft.variance_note}
                    onChange={(_, data) =>
                      setBandDraft((prev) => ({ ...prev, variance_note: data.value }))
                    }
                  />
                </label>
              </>
            )}
          </div>
        ) : null}
      </SpringCollapse>

      {/* 可选静默脚注：伏笔密度区间 & 核心节奏走势 */}
      {resolved.foreshadowDensityPer10kBand || resolved.coreRhythmFormula ? (
        <div className="overview-ruler__footnote">
          {resolved.foreshadowDensityPer10kBand ? (
            <span>
              {t('overviewSetup.rulerForeshadowSummary', {
                p25: formatRulerNumber(resolved.foreshadowDensityPer10kBand.p25, 1),
                p75: formatRulerNumber(resolved.foreshadowDensityPer10kBand.p75, 1),
                min: formatRulerNumber(resolved.foreshadowDensityPer10kBand.min, 1),
                max: formatRulerNumber(resolved.foreshadowDensityPer10kBand.max, 1),
              })}
            </span>
          ) : null}
          {resolved.coreRhythmFormula ? (
            <span>
              {t('overviewSetup.rulerFormulaPrefix')}
              {resolved.coreRhythmFormula}
            </span>
          ) : null}
        </div>
      ) : null}

      {deconDialogOpen ? (
        <DeconPlotRulerImportDialog
          open={true}
          projectPath={projectPath}
          projectId={projectId}
          genreTags={genreTags}
          resolvedLocale={resolvedLocale}
          onClose={() => setDeconDialogOpen(false)}
          onApplyProfile={handleApplyImportedProfile}
          onNavigateToDecon={onNavigateToDecon}
        />
      ) : null}
    </div>
  );
}
