import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DeconExportPlotRulerResult,
  DeconPlotRulerPresetComparison,
  DeconPlotRulerSourceItem,
  PlotRulerBand,
  PlotRulerProfile,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  Spinner,
} from '../../shared/components/fluent';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { formatBandCore, formatBandOuter } from './plotRulerHelpers';
import { getDesktopBridge } from '../../shared/api/callDesktop';
import { AlertBanner, InlineNotice } from '../../shared/components/feedback';

export interface DeconPlotRulerImportDialogProps {
  open: boolean;
  projectPath?: string;
  projectId?: string;
  genreTags: readonly string[];
  resolvedLocale: string;
  onClose: () => void;
  onApplyProfile: (profile: PlotRulerProfile, toastMessage: string) => void;
  onNavigateToDecon: () => void;
}
function formatCompareBand(
  band: PlotRulerBand | undefined,
  decimals: number,
  unitSuffix: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (!band) return '—';
  const core = formatBandCore(band, decimals);
  const outer = formatBandOuter(band, decimals);
  const wrapped = t('overviewSetup.rulerOuterBand', { outer });
  return unitSuffix ? `${core} ${unitSuffix}${wrapped}` : `${core}${wrapped}`;
}

export function DeconPlotRulerImportDialog({
  open,
  projectPath,
  projectId,
  genreTags,
  resolvedLocale,
  onClose,
  onApplyProfile,
  onNavigateToDecon,
}: DeconPlotRulerImportDialogProps) {
  const { t } = useI18n(resolvedLocale);
  const motion = useDialogMotion(open);
  useModalStackRegistration('decon-plot-ruler-import-dialog', open, 'dialog', onClose);
  const [loadingSources, setLoadingSources] = useState(false);
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const [sources, setSources] = useState<DeconPlotRulerSourceItem[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [exportResult, setExportResult] = useState<DeconExportPlotRulerResult | null>(null);
  const [exportException, setExportException] = useState<string | null>(null);
  const listReqSeqRef = useRef(0);
  const previewReqSeqRef = useRef(0);
  const loadPreviewForJob = useCallback(
    async (jobId: string) => {
      const api = typeof window !== 'undefined' ? getDesktopBridge() : undefined;
      if (!api?.decon?.deconExportPlotRuler) {
        setExportResult(null);
        setExportException(t('overviewSetup.deconImportBridgeUnavailable'));
        return;
      }
      const seq = ++previewReqSeqRef.current;
      setLoadingPreview(true);
      setExportException(null);
      setExportResult(null);
      try {
        const res = await api.decon.deconExportPlotRuler({
          jobId,
          ...(projectPath ? { projectPath } : {}),
          ...(projectId ? { projectId } : {}),
          ...(genreTags.length > 0 ? { genreHint: [...genreTags] } : {}),
        });
        if (previewReqSeqRef.current !== seq) return;
        setExportResult(res);
      } catch (err) {
        if (previewReqSeqRef.current !== seq) return;
        const msg = err instanceof Error ? err.message : String(err);
        setExportException(t('overviewSetup.deconImportExportFailed', { message: msg }));
      } finally {
        if (previewReqSeqRef.current === seq) {
          setLoadingPreview(false);
        }
      }
    },
    [genreTags, projectId, projectPath, t],
  );

  const loadSources = useCallback(async () => {
    const api = typeof window !== 'undefined' ? getDesktopBridge() : undefined;
    if (!api?.decon?.deconListPlotRulerSources) {
      setSources([]);
      setSelectedJobId(null);
      setExportResult(null);
      setSourcesError(t('overviewSetup.deconImportBridgeUnavailable'));
      return;
    }
    const seq = ++listReqSeqRef.current;
    setLoadingSources(true);
    setLoadingPreview(false);
    setSourcesError(null);
    setSources([]);
    setSelectedJobId(null);
    setExportResult(null);
    setExportException(null);
    try {
      const res = await api.decon.deconListPlotRulerSources({
        ...(projectPath ? { projectPath } : {}),
        ...(projectId ? { projectId } : {}),
      });
      if (listReqSeqRef.current !== seq) return;
      if (!res.ok) {
        setSourcesError(t('overviewSetup.deconImportLoadFailed', { message: res.message }));
        return;
      }
      setSources(res.sources);
      const preferred =
        res.sources.find((item) => item.fresh && item.hasP3Metrics) ?? res.sources[0];
      if (preferred) {
        setSelectedJobId(preferred.jobId);
        void loadPreviewForJob(preferred.jobId);
      }
    } catch (err) {
      if (listReqSeqRef.current !== seq) return;
      const msg = err instanceof Error ? err.message : String(err);
      setSourcesError(t('overviewSetup.deconImportLoadFailed', { message: msg }));
    } finally {
      if (listReqSeqRef.current === seq) {
        setLoadingSources(false);
      }
    }
  }, [loadPreviewForJob, projectId, projectPath, t]);
  useEffect(() => {
    const cancelPending = () => {
      listReqSeqRef.current += 1;
      previewReqSeqRef.current += 1;
      setLoadingSources(false);
      setLoadingPreview(false);
    };
    if (!open) {
      cancelPending();
      return;
    }
    void loadSources();
    return cancelPending;
  }, [open, loadSources]);
  const handleSelectSource = (jobId: string) => {
    setSelectedJobId(jobId);
    void loadPreviewForJob(jobId);
  };
  const applyMeasuredProfile = () => {
    if (!exportResult || !exportResult.ok) return;
    const nextProfile: PlotRulerProfile = {
      ...exportResult.profile,
      sourceDeconTitle: exportResult.profile.sourceDeconTitle ?? exportResult.sourceDeconTitle,
      source: 'decon_derived',
    };
    onApplyProfile(
      nextProfile,
      t('overviewSetup.deconImportAppliedToast', { title: exportResult.sourceDeconTitle }),
    );
    onClose();
  };
  const applyRecommendedPreset = (comparison: DeconPlotRulerPresetComparison) => {
    const { sourceDeconTitle: _omitDeconTitle, ...restPreset } = comparison.preset;
    const nextProfile: PlotRulerProfile = {
      ...restPreset,
      presetKey: comparison.presetKey,
      label: comparison.label,
      source: 'genre_preset',
      generatedAt: new Date().toISOString(),
    };
    onApplyProfile(
      nextProfile,
      t('overviewSetup.deconImportFallbackAppliedToast', { label: comparison.label }),
    );
    onClose();
  };

  const renderPresetComparisonRows = (
    measured: PlotRulerProfile | null,
    preset: DeconPlotRulerPresetComparison,
  ) => {
    const chUnit = t('overviewSetup.rulerUnitChapters');
    const hookUnit = t('overviewSetup.rulerUnitHooksPer10');
    const ratioUnit = t('overviewSetup.rulerUnitRatio');

    const rows = [
      {
        key: 'ratio',
        label: t('overviewSetup.rulerMetricRatioTitle'),
        measuredText: measured
          ? formatCompareBand(measured.compressionToReboundRatioBand, 2, ratioUnit, t)
          : null,
        presetText: formatCompareBand(preset.preset.compressionToReboundRatioBand, 2, ratioUnit, t),
      },
      {
        key: 'unit',
        label: t('overviewSetup.rulerMetricUnitTitle'),
        measuredText: measured
          ? formatCompareBand(measured.unitChapterSpanBand, 0, chUnit, t)
          : null,
        presetText: formatCompareBand(preset.preset.unitChapterSpanBand, 0, chUnit, t),
      },
      {
        key: 'hook',
        label: t('overviewSetup.rulerMetricHookTitle'),
        measuredText: measured
          ? formatCompareBand(measured.hookDensityPer10EpisodesBand, 0, hookUnit, t)
          : null,
        presetText: formatCompareBand(preset.preset.hookDensityPer10EpisodesBand, 0, hookUnit, t),
      },
      {
        key: 'starve',
        label: t('overviewSetup.rulerMetricStarveTitle'),
        measuredText: measured
          ? measured.sellingPointMaxStarvationChapters !== undefined
            ? t('overviewSetup.rulerStarveDisplay', {
                count: measured.sellingPointMaxStarvationChapters,
              })
            : '—'
          : null,
        presetText:
          preset.preset.sellingPointMaxStarvationChapters !== undefined
            ? t('overviewSetup.rulerStarveDisplay', {
                count: preset.preset.sellingPointMaxStarvationChapters,
              })
            : '—',
      },
    ];

    return (
      <div className="decon-ruler-compare" data-testid="decon-ruler-compare">
        <div className="decon-ruler-compare__head">
          <span className="decon-ruler-compare__title">
            {measured
              ? t('overviewSetup.deconImportCompareTitle')
              : t('overviewSetup.deconImportFallbackPresetTitle', { label: preset.label })}
          </span>
          <Badge appearance="tint" color="informative" size="small">
            {t(
              preset.matchReason === 'genre_hint'
                ? 'overviewSetup.deconImportMatchReasonGenre'
                : 'overviewSetup.deconImportMatchReasonMetrics',
              { score: Math.round(preset.similarityScore * 100) },
            )}
          </Badge>
        </div>
        <div className={`decon-ruler-compare__table${measured ? '' : ' is-fallback-only'}`}>
          <div className="decon-ruler-compare__row decon-ruler-compare__row--head">
            <span>{t('overviewSetup.deconImportCompareColMetric')}</span>
            {measured ? <span>{t('overviewSetup.deconImportCompareColMeasured')}</span> : null}
            <span>{t('overviewSetup.deconImportCompareColPreset', { label: preset.label })}</span>
          </div>
          {rows.map((row) => (
            <div key={row.key} className="decon-ruler-compare__row">
              <span className="decon-ruler-compare__metric">{row.label}</span>
              {measured ? (
                <span className="decon-ruler-compare__measured">{row.measuredText}</span>
              ) : null}
              <span className="decon-ruler-compare__preset">{row.presetText}</span>
            </div>
          ))}
        </div>
      </div>
    );
  };

  const fallbackPreset =
    exportResult && !exportResult.ok ? exportResult.recommendedPreset : undefined;

  return (
    <Dialog
      open={open}
      onOpenChange={(_, data) => {
        if (!data.open) onClose();
      }}
      {...motion.dialog}
    >
      <DialogSurface
        className="closure-global-dialog closure-global-dialog--lg decon-ruler-dialog"
        data-testid="decon-ruler-import-dialog"
        {...motion.surface}
      >
        <DialogBody>
          <DialogTitle
            action={
              <Button
                appearance="subtle"
                icon={<FluentIcon name="close" />}
                aria-label={t('overviewSetup.deconImportCloseAria')}
                onClick={onClose}
              />
            }
          >
            {t('overviewSetup.deconImportTitle')}
          </DialogTitle>

          <DialogContent className="decon-ruler-dialog__content">
            <p className="closure-dialog-description decon-ruler-dialog__subtitle">
              {t('overviewSetup.deconImportSubtitle')}
            </p>

            {loadingSources ? (
              <InlineNotice
                intent="neutral"
                compact
                animated={false}
                className="decon-ruler-dialog__state"
                role="status"
              >
                <Spinner size="small" label={t('overviewSetup.deconImportLoadingSources')} />
              </InlineNotice>
            ) : sourcesError ? (
              <AlertBanner
                intent="error"
                action={{
                  label: t('overviewSetup.deconImportRetryBtn'),
                  appearance: 'subtle',
                  onClick: () => {
                    void loadSources();
                  },
                }}
              >
                {sourcesError}
              </AlertBanner>
            ) : sources.length === 0 ? (
              <div className="decon-ruler-dialog__empty" data-testid="decon-ruler-empty">
                <p className="decon-ruler-dialog__empty-title">
                  {t('overviewSetup.deconImportEmptyTitle')}
                </p>
                <p className="decon-ruler-dialog__empty-desc">
                  {t('overviewSetup.deconImportEmptyDesc')}
                </p>
                <Button
                  size="small"
                  appearance="secondary"
                  onClick={() => {
                    onClose();
                    onNavigateToDecon();
                  }}
                >
                  {t('overviewSetup.deconImportGoDeconBtn')}
                </Button>
              </div>
            ) : (
              <div className="decon-ruler-dialog__body-grid">
                <div className="decon-ruler-dialog__sources">
                  <span className="decon-ruler-dialog__col-heading">
                    {t('overviewSetup.deconImportSourcesHeading')}
                  </span>
                  <div
                    role="listbox"
                    aria-label={t('overviewSetup.deconImportSourcesHeading')}
                    className="decon-ruler-dialog__source-list"
                  >
                    {sources.map((src) => {
                      const active = src.jobId === selectedJobId;
                      const statusLabel = !src.fresh
                        ? t('overviewSetup.deconImportStatusStale')
                        : src.hasP3Metrics
                          ? t('overviewSetup.deconImportStatusReady')
                          : t('overviewSetup.deconImportStatusMissingMetrics');
                      const statusColor = !src.fresh
                        ? 'danger'
                        : src.hasP3Metrics
                          ? 'success'
                          : 'warning';
                      return (
                        <button
                          key={src.jobId}
                          type="button"
                          role="option"
                          aria-selected={active}
                          data-decon-source-id={src.jobId}
                          className={`decon-ruler-source-item${active ? ' is-selected' : ''}`}
                          onClick={() => handleSelectSource(src.jobId)}
                        >
                          <span className="decon-ruler-source-item__top">
                            <span className="decon-ruler-source-item__title">{src.title}</span>
                            <Badge appearance="tint" color={statusColor} size="small">
                              {statusLabel}
                            </Badge>
                          </span>
                          <span className="decon-ruler-source-item__meta">
                            <span>
                              {src.scope === 'project'
                                ? t('overviewSetup.deconImportScopeProject')
                                : t('overviewSetup.deconImportScopeGlobal')}
                            </span>
                            <span>{t(`overviewSetup.deconImportTier_${src.tier}`)}</span>
                            <span>
                              {t('overviewSetup.deconImportSourceMeta', {
                                chapters: src.chapterCount,
                                arcs: src.arcCount,
                                highlights: src.highlightCount,
                              })}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="decon-ruler-dialog__preview">
                  {loadingPreview ? (
                    <InlineNotice
                      intent="neutral"
                      compact
                      animated={false}
                      className="decon-ruler-dialog__state"
                      role="status"
                    >
                      <Spinner size="small" label={t('overviewSetup.deconImportLoadingPreview')} />
                    </InlineNotice>
                  ) : exportException ? (
                    <AlertBanner intent="error">{exportException}</AlertBanner>
                  ) : !exportResult ? (
                    <p className="overview-empty-hint">
                      {t('overviewSetup.deconImportSelectHint')}
                    </p>
                  ) : exportResult.ok ? (
                    <div className="decon-ruler-preview" data-testid="decon-ruler-preview-ok">
                      <div className="decon-ruler-metrics">
                        <span className="decon-ruler-metrics__title">
                          {t('overviewSetup.deconImportMetricsTitle')}
                        </span>
                        <span className="decon-ruler-metrics__line">
                          {t('overviewSetup.deconImportMetricsChapters', {
                            count: exportResult.metricsSummary.chapterCount,
                            words: exportResult.metricsSummary.charCount.toLocaleString(),
                          })}
                        </span>
                        <span className="decon-ruler-metrics__line">
                          {t('overviewSetup.deconImportMetricsArcsHighlights', {
                            arcs: exportResult.metricsSummary.arcCount,
                            highlights: exportResult.metricsSummary.highlightCount,
                            hooks: exportResult.metricsSummary.hookCount,
                          })}
                        </span>
                        <span className="decon-ruler-metrics__line">
                          {t('overviewSetup.deconImportMetricsDensity', {
                            density: Number(
                              exportResult.metricsSummary.foreshadowDensityPer10k.toFixed(2),
                            ),
                            interval: Number(
                              exportResult.metricsSummary.highlightIntervalAvg.toFixed(1),
                            ),
                            span: Number(
                              exportResult.metricsSummary.hookToKernelSpanAvg.toFixed(1),
                            ),
                          })}
                        </span>
                      </div>

                      {renderPresetComparisonRows(
                        exportResult.profile,
                        exportResult.recommendedPreset,
                      )}
                    </div>
                  ) : (
                    <div
                      className="decon-ruler-preview"
                      data-testid={`decon-ruler-error-${exportResult.error}`}
                    >
                      <AlertBanner
                        intent={exportResult.error === 'p3-metrics-missing' ? 'warning' : 'error'}
                        title={
                          exportResult.error === 'p3-metrics-missing'
                            ? t('overviewSetup.deconImportMissingMetricsTitle')
                            : undefined
                        }
                      >
                        {exportResult.error === 'p3-metrics-missing'
                          ? t('overviewSetup.deconImportMissingMetricsBody')
                          : exportResult.message}
                      </AlertBanner>

                      {fallbackPreset ? renderPresetComparisonRows(null, fallbackPreset) : null}
                    </div>
                  )}
                </div>
              </div>
            )}
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={onClose}>
              {t('overviewSetup.deconImportCancelBtn')}
            </Button>
            {exportResult?.ok ? (
              <>
                <Button
                  appearance="outline"
                  data-testid="decon-ruler-use-preset-btn"
                  onClick={() => applyRecommendedPreset(exportResult.recommendedPreset)}
                >
                  {t('overviewSetup.deconImportUsePresetInsteadBtn')}
                </Button>
                <Button
                  appearance="primary"
                  data-testid="decon-ruler-apply-btn"
                  onClick={applyMeasuredProfile}
                >
                  {t('overviewSetup.deconImportApplyBtn')}
                </Button>
              </>
            ) : fallbackPreset ? (
              <Button
                appearance="primary"
                data-testid="decon-ruler-apply-fallback-btn"
                onClick={() => applyRecommendedPreset(fallbackPreset)}
              >
                {t('overviewSetup.deconImportApplyFallbackBtn')}
              </Button>
            ) : null}
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
