import { useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { INTENTIONAL_VARIANCE_BADGE_PREFIX, type SceneGraph } from '@closure/shared-contracts';
import { Button, FluentIcon, Input, Tooltip, controlSize } from '../../shared/components/fluent';
import { useAppStore } from '../../shared/store/appStore';
import { useStructureStore } from '../../shared/store/structureStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import { isSceneGraphLike } from './layout';
import { jumpToOutlineFromStructure } from './outlineJumpBridge';
import {
  buildIntentionalVariancePersistence,
  buildReservoirBandModel,
  type ReservoirDiagnosticCapsule,
} from './reservoirBandModel';
import {
  deriveAuthorPulseTint,
  resolveEmotionCurve,
  resolveEmotionPointsForTimeline,
} from './EmotionOverlay';
import { computeAuthorialFlowTips, readWritingOrientationFromBrief } from './authorPulseHelpers';

type EmotionalReservoirBandProps = {
  chapterTrackCount: number;
};

/**
 * Collapsible full-granularity (`chapter` / `episode` / `scene` / `act`)
 * compression-rebound emotional reservoir band.
 *
 * Rendered as a DIRECT child of `.structure-canvas` using CSS `subgrid` so every
 * bipolar column aligns 1:1 to its chapter track.
 * Strictly uses `--plot-reservoir-*` semantic tokens (never `--error` red for
 * negative-valence compression).
 */
export function EmotionalReservoirBand({ chapterTrackCount }: EmotionalReservoirBandProps) {
  const {
    rawEmotionCurve,
    rawPacingCurve,
    rawOutline,
    rawEpisodes,
    rawCreativeBrief,
    rawPromiseRegistry,
    rawSceneGraph,
    resolvedLocale,
    currentProject,
    updateField,
  } = useAppStore(
    useShallow((s) => ({
      rawEmotionCurve: s.creativeFields.emotion_curve,
      rawPacingCurve: s.creativeFields.pacing_curve,
      rawOutline: s.creativeFields.outline,
      rawEpisodes: s.creativeFields.episode_outlines,
      rawCreativeBrief: s.creativeFields.creative_brief,
      rawPromiseRegistry: s.creativeFields.promise_registry,
      rawSceneGraph: s.creativeFields.scene_graph,
      resolvedLocale: s.resolvedLocale,
      currentProject: s.currentProject,
      updateField: s.updateField,
    })),
  );
  const setStructureChapterFocus = useStructureStore((s) => s.setStructureChapterFocus);
  const { t } = useI18n(resolvedLocale);
  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);
  const [reasonDraft, setReasonDraft] = useState('');
  const [reasonInputOpen, setReasonInputOpen] = useState(false);
  const [dismissedTips, setDismissedTips] = useState<Record<string, boolean>>({});
  const [prevProjectPath, setPrevProjectPath] = useState(currentProject?.path);
  if (prevProjectPath !== currentProject?.path) {
    setPrevProjectPath(currentProject?.path);
    setDismissedTips({});
  }

  const sceneGraph = isSceneGraphLike(rawSceneGraph) ? (rawSceneGraph as SceneGraph) : undefined;
  const visibleTrackCountBase = chapterTrackCount;

  const pulseByChapter = useMemo(() => {
    const curve = resolveEmotionCurve(rawEmotionCurve);
    const phases = (rawOutline as { phases?: never[] } | null | undefined)?.phases;
    const rawEpArr = Array.isArray(rawEpisodes) ? rawEpisodes : undefined;
    return resolveEmotionPointsForTimeline(curve, sceneGraph?.nodes, rawEpArr, phases).byChapter;
  }, [rawEmotionCurve, rawOutline, rawEpisodes, sceneGraph]);

  const model = useMemo(
    () =>
      buildReservoirBandModel({
        chapterTrackCount,
        rawEmotionCurve,
        rawPacingCurve,
        rawOutline,
        rawEpisodes,
        rawCreativeBrief,
        rawPromiseRegistry,
        sceneGraph,
      }),
    [
      chapterTrackCount,
      rawEmotionCurve,
      rawPacingCurve,
      rawOutline,
      rawEpisodes,
      rawCreativeBrief,
      rawPromiseRegistry,
      sceneGraph,
    ],
  );

  const handleMarkIntentionalVariance = (capsule: ReservoirDiagnosticCapsule) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const persisted = buildIntentionalVariancePersistence({
      rawOutline,
      rawEpisodes,
      unitIds: capsule.monotonyUnitIds,
      episodeIds: capsule.monotonyEpisodeIds,
      reason: reasonDraft.trim() || t('structure.reservoir.defaultVarianceReason'),
    });
    if (persisted.nextOutline) {
      updateField('outline', persisted.nextOutline);
    }
    if (persisted.nextEpisodes) {
      updateField('episode_outlines', persisted.nextEpisodes);
    }
    setReasonInputOpen(false);
    setReasonDraft('');
  };

  const granularityLabel =
    model.granularity === 'none'
      ? t('structure.reservoir.granularityNone')
      : t(`structure.reservoir.granularity.${model.granularity}`);

  const visibleTrackCount = Math.max(visibleTrackCountBase, model.samples.length);
  const flowTips = useMemo(
    () =>
      computeAuthorialFlowTips({
        chapterCount: visibleTrackCount,
        emotionByChapter: pulseByChapter,
        writingOrientation: readWritingOrientationFromBrief(rawCreativeBrief),
        rawOutline,
        rawEpisodes,
      }),
    [visibleTrackCount, pulseByChapter, rawCreativeBrief, rawOutline, rawEpisodes],
  );
  const dismissTip = (tipId: string) => setDismissedTips((prev) => ({ ...prev, [tipId]: true }));
  const showColdCraftTip = flowTips.coldCraftStreak !== null && !dismissedTips['cold_craft_streak'];
  const visibleQuotaTips = flowTips.quotaImbalanceUnits.filter(
    (u) => !dismissedTips[`quota:${u.unitId}`],
  );

  return (
    <section
      className="structure-subgrid-band structure-reservoir-band"
      data-subgrid-band="reservoir"
      data-reservoir-granularity={model.granularity}
      aria-label={t('structure.bands.reservoir')}
    >
      {/* Row 1: Sticky diagnostic header spanning full canvas width */}
      <div
        className="structure-reservoir-band__header"
        style={{ gridColumn: '1 / -1', gridRow: 1 }}
      >
        <div className="structure-subgrid-band__sticky-header">
          <div className="structure-reservoir-band__title-group">
            <span className="structure-subgrid-band__title">{t('structure.bands.reservoir')}</span>
            <span className="structure-reservoir-band__chip" data-reservoir-granularity-badge>
              {granularityLabel}
            </span>
            <span
              className="structure-reservoir-band__ratio"
              title={t('structure.reservoir.ratioHint')}
            >
              {t('structure.reservoir.ratioBand', {
                min: model.thresholds.minRatio.toFixed(2),
                max: model.thresholds.maxRatio.toFixed(2),
              })}
            </span>
          </div>

          <div className="structure-reservoir-band__diagnostics" data-reservoir-diagnostics>
            {model.diagnostics.map((diag) => {
              if (diag.kind === 'anti_formulaic_monotony') {
                return (
                  <div
                    key={diag.id}
                    className="structure-reservoir-capsule structure-reservoir-capsule--soft"
                    data-reservoir-diag={diag.kind}
                  >
                    <Tooltip label={diag.summary} multiline>
                      <Button
                        appearance="transparent"
                        size="small"
                        type="button"
                        className="structure-reservoir-capsule__trigger"
                        onClick={() => {
                          if (diag.jumpTarget) jumpToOutlineFromStructure(diag.jumpTarget);
                        }}
                      >
                        <FluentIcon name={diag.icon} width={12} height={12} /> {diag.badge}
                      </Button>
                    </Tooltip>
                    {reasonInputOpen ? (
                      <span className="structure-reservoir-variance-inline">
                        <Input
                          size="small"
                          className="structure-reservoir-variance-input"
                          data-field="intentional-variance-reason"
                          value={reasonDraft}
                          placeholder={t('structure.reservoir.variancePlaceholder')}
                          onChange={(_, data) => setReasonDraft(data.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleMarkIntentionalVariance(diag);
                            if (e.key === 'Escape') setReasonInputOpen(false);
                          }}
                        />
                        <Button
                          size={controlSize.compact}
                          appearance="primary"
                          data-action="confirm-intentional-variance"
                          onClick={() => handleMarkIntentionalVariance(diag)}
                        >
                          {t('structure.reservoir.confirmVariance')}
                        </Button>
                      </span>
                    ) : (
                      <Button
                        size={controlSize.compact}
                        appearance="subtle"
                        className="structure-reservoir-override-btn"
                        data-action="mark-intentional-variance"
                        onClick={() => handleMarkIntentionalVariance(diag)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setReasonInputOpen(true);
                        }}
                      >
                        {t('structure.reservoir.markIntentionalVariance')}
                      </Button>
                    )}
                  </div>
                );
              }

              return (
                <Tooltip key={diag.id} label={diag.summary} multiline>
                  <Button
                    appearance="transparent"
                    size="small"
                    type="button"
                    className={`structure-reservoir-capsule structure-reservoir-capsule--${diag.severity}`}
                    data-reservoir-diag={diag.kind}
                    onClick={() => {
                      if (diag.jumpTarget) jumpToOutlineFromStructure(diag.jumpTarget);
                    }}
                  >
                    <span>
                      <FluentIcon name={diag.icon} width={12} height={12} /> {diag.badge}
                    </span>
                    <span className="structure-reservoir-capsule__cta">
                      {t('structure.reservoir.jumpOutline')}
                    </span>
                  </Button>
                </Tooltip>
              );
            })}

            {model.activeOverrides.map((ov) => (
              <Tooltip key={`${ov.targetKind}:${ov.id}`} label={ov.badgeText} multiline>
                <span
                  className="structure-reservoir-override-badge"
                  data-reservoir-override-badge={ov.id}
                  title={ov.badgeText}
                >
                  {`${INTENTIONAL_VARIANCE_BADGE_PREFIX} · ${ov.label}`}
                </span>
              </Tooltip>
            ))}

            {showColdCraftTip && (
              <div
                className="structure-reservoir-capsule structure-reservoir-capsule--soft"
                data-reservoir-diag="cold_craft_streak"
              >
                <span>
                  {t('structure.reservoir.coldCraftTip', {
                    count: flowTips.coldCraftStreak!,
                  })}
                </span>
                <Button
                  size={controlSize.compact}
                  appearance="subtle"
                  icon={<FluentIcon name="close" width={12} height={12} />}
                  aria-label={t('structure.reservoir.dismissTipAria')}
                  data-action="dismiss-cold-craft-tip"
                  onClick={() => dismissTip('cold_craft_streak')}
                />
              </div>
            )}

            {visibleQuotaTips.map((tip) => (
              <div
                key={`quota-${tip.unitId}`}
                className="structure-reservoir-capsule structure-reservoir-capsule--soft"
                data-reservoir-diag="quota_imbalance"
              >
                <span>
                  {t('structure.reservoir.quotaImbalanceTip', {
                    unit: tip.unitTitle,
                    used: tip.used,
                    cap: tip.cap,
                  })}
                </span>
                <Button
                  size={controlSize.compact}
                  appearance="subtle"
                  icon={<FluentIcon name="close" width={12} height={12} />}
                  aria-label={t('structure.reservoir.dismissTipAria')}
                  data-action={`dismiss-quota-tip-${tip.unitId}`}
                  onClick={() => dismissTip(`quota:${tip.unitId}`)}
                />
              </div>
            ))}

            {model.diagnostics.length === 0 &&
              model.activeOverrides.length === 0 &&
              !showColdCraftTip &&
              visibleQuotaTips.length === 0 && (
                <span className="structure-reservoir-band__calm" data-reservoir-healthy="true">
                  {t('structure.reservoir.balancedHint')}
                </span>
              )}
          </div>
        </div>
      </div>

      {/* Row 2: Left axis scale + per-chapter subgrid bipolar bars */}
      <div className="structure-reservoir-axis-label" style={{ gridColumn: 1, gridRow: 2 }}>
        <span className="structure-reservoir-axis-label__rebound">
          {t('structure.reservoir.reboundLegend')}
        </span>
        <span className="structure-reservoir-axis-label__zero">
          {t('structure.reservoir.axisLegend')}
        </span>
        <span className="structure-reservoir-axis-label__compress">
          {t('structure.reservoir.compressLegend')}
        </span>
        <span className="structure-reservoir-axis-label__arousal">
          {t('structure.reservoir.arousalLegend')}
        </span>
      </div>

      {Array.from({ length: visibleTrackCount }, (_, c) => {
        const sample = model.samples[c];
        const valence = sample?.valence ?? null;
        const arousal = sample?.arousal ?? null;
        const polarity = sample?.polarity ?? 'empty';
        const magnitudePct =
          valence !== null ? Math.max(12, Math.min(100, Math.round(Math.abs(valence) * 100))) : 0;
        const arousalBottomPct =
          arousal !== null
            ? Math.max(8, Math.min(92, Math.round(((arousal + 1) / 2) * 100)))
            : null;

        const chapterPoint = pulseByChapter.get(c);
        const pulseTint = deriveAuthorPulseTint(chapterPoint?.authorPulse);
        const pulseLabel = pulseTint
          ? t(`structure.reservoir.pulse_${pulseTint.pulse}`)
          : undefined;
        const tooltipParts = [
          t('structure.workbench.chapterColumn', { n: c + 1 }),
          sample?.episodeTitle,
          sample?.moodLabel,
          pulseLabel,
          chapterPoint?.authorImpulseNote?.trim(),
          valence !== null
            ? `V ${valence > 0 ? `+${valence.toFixed(2)}` : valence.toFixed(2)}`
            : undefined,
          arousal !== null ? `A ${arousal.toFixed(2)}` : undefined,
          sample?.freeformOverride
            ? sample.intentionalVarianceReason
              ? `${INTENTIONAL_VARIANCE_BADGE_PREFIX}：${sample.intentionalVarianceReason}`
              : INTENTIONAL_VARIANCE_BADGE_PREFIX
            : undefined,
        ].filter(Boolean);

        const focusReservoirChapter = () =>
          setStructureChapterFocus({
            phaseId: sample?.phaseId,
            unitId: sample?.unitId,
            episodeId: sample?.episodeId,
            chapterFrom: c,
            chapterTo: c,
            label: sample?.episodeTitle ?? t('structure.workbench.chapterColumn', { n: c + 1 }),
          });

        return (
          <div
            key={`reservoir-col-${c}`}
            className={`structure-reservoir-cell structure-reservoir-cell--${polarity}${sample?.freeformOverride ? ' structure-reservoir-cell--override' : ''}`}
            style={{ gridColumn: c + 2, gridRow: 2 }}
            role="button"
            tabIndex={0}
            aria-label={tooltipParts.join(' · ')}
            data-reservoir-col={c}
            data-reservoir-polarity={polarity}
            data-reservoir-source={sample?.pointSource ?? 'none'}
            title={tooltipParts.join(' · ')}
            onClick={focusReservoirChapter}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                focusReservoirChapter();
              }
            }}
          >
            <span className="structure-reservoir-cell__axis" aria-hidden="true" />
            <div className="structure-reservoir-cell__upper">
              {valence !== null && valence > 0 && (
                <div
                  className="structure-reservoir-bar structure-reservoir-bar--rebound"
                  style={{ height: `${magnitudePct}%` }}
                  data-reservoir-bar="rebound"
                />
              )}
            </div>
            <div className="structure-reservoir-cell__lower">
              {valence !== null && valence < 0 && (
                <div
                  className="structure-reservoir-bar structure-reservoir-bar--compress"
                  style={{ height: `${magnitudePct}%` }}
                  data-reservoir-bar="compress"
                />
              )}
            </div>
            {arousalBottomPct !== null && (
              <span
                className="structure-reservoir-arousal-dot"
                style={{ bottom: `${arousalBottomPct}%` }}
                data-reservoir-arousal={arousal?.toFixed(2)}
                aria-hidden="true"
              />
            )}
            {pulseTint && (
              <span
                className={`structure-reservoir-pulse-mark structure-reservoir-pulse-mark--${pulseTint.pulse}`}
                data-reservoir-pulse={pulseTint.pulse}
                aria-hidden="true"
              />
            )}
            {sample?.freeformOverride && (
              <span className="structure-reservoir-cell__override-mark" aria-hidden="true">
                <FluentIcon name="sparkle" width={12} height={12} />
              </span>
            )}
          </div>
        );
      })}
    </section>
  );
}
