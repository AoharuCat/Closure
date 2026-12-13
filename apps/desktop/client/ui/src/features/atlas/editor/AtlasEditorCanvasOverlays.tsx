import type { Dispatch, SetStateAction } from 'react';
import { Button, FluentIcon, Tooltip } from '../../../shared/components/fluent';
import { Sparkle } from '../../../shared/components/motion';
import type { BaseImagePlacementV1 } from '@closure/shared-contracts/atlas';
import type { AtlasCameraStore } from '../atlasCameraStore';
import type { AtlasAuthorImageInput } from '../AtlasCanvas';
import type { RenderItem } from '../editorModel';
import { createDefaultBaseImagePlacement, scaleBaseImagePlacement } from '../baseImageCornerDrag';
import type { AtlasRouteResult } from '../AtlasInspectorDrawer';
import type { BookGrowthDraft } from '../AtlasOnboardingGuide';
import type { AtlasPaintRouteOverlay } from '../paintAtlas';
import type { AtlasProjectedMetricConfig, AtlasTranslateFn } from './atlasEditorTypes';

export interface AtlasEditorCanvasOverlaysProps {
  undercurrentOpen: boolean;
  undercurrentHasData: boolean;
  onboardingDraft: BookGrowthDraft | null;
  blocked: boolean;
  onAdoptOnboardingDraft: () => void;
  onDiscardOnboardingDraft: () => void;
  cornerAlignActive: boolean;
  cornerAlignPlacement: BaseImagePlacementV1 | undefined;
  setCornerAlignPlacement: Dispatch<SetStateAction<BaseImagePlacementV1 | undefined>>;
  authorImage: AtlasAuthorImageInput | undefined;
  imageSize: { width: number; height: number } | undefined;
  items: RenderItem[];
  cameraStore: AtlasCameraStore;
  viewport: { width: number; height: number };
  precisionBaseImageOpen: boolean;
  onTogglePrecisionBaseImage: () => void;
  onCommitCornerAlign: () => void;
  onCancelCornerAlign: () => void;
  inquiryPreviewOverlay: AtlasPaintRouteOverlay | null;
  onClearInquiryPreview: () => void;
  unitFootprintOverlay: (AtlasPaintRouteOverlay & { unitId?: string }) | null;
  storyUnitTitleById: Map<string, string>;
  onClearUnitFootprint: () => void;
  activeRouteResult: AtlasRouteResult | null;
  onClearActiveRoute: () => void;
  phaseHighlightObjectIds: ReadonlySet<string> | undefined;
  onClearPhaseHighlight: () => void;
  projectedMetricConfig: AtlasProjectedMetricConfig | null;
  resolvedProjectedMetricLabel: string | undefined;
  onClearProjectedMetric: () => void;
  playbackDragHintVisible: boolean;
  playbackLocked: boolean;
  onBackToBaseline: () => void;
  onDismissPlaybackDragHint: () => void;
  t: AtlasTranslateFn;
}

export function AtlasEditorCanvasOverlays({
  undercurrentOpen,
  undercurrentHasData,
  onboardingDraft,
  blocked,
  onAdoptOnboardingDraft,
  onDiscardOnboardingDraft,
  cornerAlignActive,
  cornerAlignPlacement,
  setCornerAlignPlacement,
  authorImage,
  imageSize,
  items,
  cameraStore,
  viewport,
  precisionBaseImageOpen,
  onTogglePrecisionBaseImage,
  onCommitCornerAlign,
  onCancelCornerAlign,
  inquiryPreviewOverlay,
  onClearInquiryPreview,
  unitFootprintOverlay,
  storyUnitTitleById,
  onClearUnitFootprint,
  activeRouteResult,
  onClearActiveRoute,
  phaseHighlightObjectIds,
  onClearPhaseHighlight,
  projectedMetricConfig,
  resolvedProjectedMetricLabel,
  onClearProjectedMetric,
  playbackDragHintVisible,
  playbackLocked,
  onBackToBaseline,
  onDismissPlaybackDragHint,
  t,
}: AtlasEditorCanvasOverlaysProps) {
  return (
    <>
      {undercurrentOpen && (
        <div
          className="atlas-undercurrent-legend"
          role="region"
          aria-label={t('atlas.undercurrent.legendTitle')}
          data-atlas-undercurrent-legend="editor"
        >
          <span className="atlas-undercurrent-legend__title">
            {t('atlas.undercurrent.legendTitle')}
          </span>
          <span className="atlas-undercurrent-legend__item">
            <span className="atlas-undercurrent-legend__swatch atlas-undercurrent-legend__swatch--pressure" />
            {t('atlas.undercurrent.legendPressure')}
          </span>
          <span className="atlas-undercurrent-legend__item">
            <span className="atlas-undercurrent-legend__swatch atlas-undercurrent-legend__swatch--actor" />
            {t('atlas.undercurrent.legendActors')}
          </span>
          <span className="atlas-undercurrent-legend__item">
            <span className="atlas-undercurrent-legend__swatch atlas-undercurrent-legend__swatch--ripple" />
            {t('atlas.undercurrent.legendRipples')}
          </span>
          {!undercurrentHasData && (
            <span className="atlas-undercurrent-legend__empty">
              {t('atlas.undercurrent.emptyHint')}
            </span>
          )}
        </div>
      )}
      {onboardingDraft && (
        <div
          className="atlas-canvas-banner closure-glass"
          role="region"
          aria-label={t('atlas.onboarding.draftBannerTitle')}
        >
          <div className="atlas-canvas-banner__copy">
            <strong>
              <Sparkle size="sm" tone="accent" />
              <span>{t('atlas.onboarding.draftBannerTitle')}</span>
            </strong>
            <span>
              {t('atlas.onboarding.draftBannerHint', { count: onboardingDraft.placeCount })}
            </span>
          </div>
          <div className="atlas-actions">
            <Button
              size="small"
              appearance="primary"
              icon={<FluentIcon name="check" />}
              disabled={blocked}
              onClick={onAdoptOnboardingDraft}
            >
              {t('atlas.onboarding.adoptDraft')}
            </Button>
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="close" />}
              onClick={onDiscardOnboardingDraft}
            >
              {t('atlas.onboarding.discardDraft')}
            </Button>
          </div>
        </div>
      )}

      {cornerAlignActive && cornerAlignPlacement && (
        <div
          className="atlas-canvas-banner closure-glass"
          role="region"
          aria-label={t('atlas.evolution.baseImageDragAlign')}
        >
          <div className="atlas-canvas-banner__copy">
            <strong>{t('atlas.evolution.baseImageDragAlign')}</strong>
            <span>{t('atlas.evolution.baseImageAlignHint')}</span>
          </div>
          <div className="atlas-actions">
            <Button
              size="small"
              appearance="subtle"
              aria-label={t('atlas.evolution.baseImageAlignScaleDown')}
              onClick={() =>
                setCornerAlignPlacement((old) => (old ? scaleBaseImagePlacement(old, 0.9) : old))
              }
            >
              −
            </Button>
            <Button
              size="small"
              appearance="subtle"
              aria-label={t('atlas.evolution.baseImageAlignScaleUp')}
              onClick={() =>
                setCornerAlignPlacement((old) => (old ? scaleBaseImagePlacement(old, 1.1) : old))
              }
            >
              +
            </Button>
            <Button
              size="small"
              appearance="subtle"
              onClick={() => {
                if (!authorImage) return;
                setCornerAlignPlacement(
                  createDefaultBaseImagePlacement(
                    {
                      frameId: authorImage.frameId,
                      ...(authorImage.floorId ? { floorId: authorImage.floorId } : {}),
                    },
                    imageSize ?? { width: 1024, height: 768 },
                    items,
                    cameraStore.get(),
                    viewport,
                  ),
                );
              }}
            >
              {t('atlas.evolution.baseImageAlignReset')}
            </Button>
            <Button
              size="small"
              appearance="subtle"
              icon={
                <FluentIcon
                  name="chevronDown"
                  className={`atlas-collapse-chevron-down${precisionBaseImageOpen ? ' is-open' : ''}`}
                />
              }
              iconPosition="after"
              aria-expanded={precisionBaseImageOpen}
              onClick={onTogglePrecisionBaseImage}
            >
              {t('atlas.evolution.baseImageAlignAdvanced')}
            </Button>
            <Button
              size="small"
              appearance="primary"
              icon={<FluentIcon name="check" />}
              disabled={blocked}
              onClick={onCommitCornerAlign}
            >
              {t('atlas.evolution.baseImageAlignConfirm')}
            </Button>
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="close" />}
              onClick={onCancelCornerAlign}
            >
              {t('atlas.evolution.baseImageAlignCancel')}
            </Button>
          </div>
        </div>
      )}

      {inquiryPreviewOverlay && (
        <div className="atlas-canvas-banner closure-glass" role="status">
          <span>
            {t('atlas.overlays.routeSummary', {
              label: inquiryPreviewOverlay.label || t('atlas.anchors.inquiryPreviewRouteOnMap'),
              stops: inquiryPreviewOverlay.objectIds.length,
            })}
          </span>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="close" />}
            onClick={onClearInquiryPreview}
          >
            {t('atlas.overlays.clearPreview')}
          </Button>
        </div>
      )}

      {unitFootprintOverlay && (
        <div className="atlas-canvas-banner closure-glass" role="status">
          <span>
            {t('atlas.overlays.routeSummary', {
              label:
                (unitFootprintOverlay.unitId
                  ? storyUnitTitleById.get(unitFootprintOverlay.unitId)
                  : undefined) ||
                unitFootprintOverlay.label ||
                t('atlas.overlays.unitFootprint'),
              stops: unitFootprintOverlay.objectIds.length,
            })}
          </span>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="close" />}
            onClick={onClearUnitFootprint}
          >
            {t('atlas.overlays.clearPreview')}
          </Button>
        </div>
      )}

      {activeRouteResult && (
        <div className="atlas-canvas-banner closure-glass" role="status">
          <span>
            {activeRouteResult.durationSummary
              ? `${activeRouteResult.label ?? t('atlas.passageEditor.routePlanner')} · ${activeRouteResult.durationSummary}`
              : t('atlas.overlays.routeSummary', {
                  label: activeRouteResult.label ?? t('atlas.passageEditor.routePlanner'),
                  stops: activeRouteResult.objectIds.length,
                })}
          </span>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="close" />}
            onClick={onClearActiveRoute}
          >
            {t('atlas.passageEditor.clearRouteHighlight')}
          </Button>
        </div>
      )}

      {phaseHighlightObjectIds && phaseHighlightObjectIds.size > 0 && (
        <div className="atlas-canvas-banner closure-glass" role="status">
          <span>
            {t('atlas.overlays.phaseHighlightBanner', { count: phaseHighlightObjectIds.size })}
          </span>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="close" />}
            onClick={onClearPhaseHighlight}
          >
            {t('atlas.overlays.clearHighlight')}
          </Button>
        </div>
      )}

      {projectedMetricConfig && (
        <div className="atlas-canvas-banner closure-glass" role="status">
          <span>
            {t('atlas.overlays.metricProjected', {
              column: resolvedProjectedMetricLabel ?? projectedMetricConfig.metricColumn,
            })}
          </span>
          <Button
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="close" />}
            onClick={onClearProjectedMetric}
          >
            {t('atlas.overlays.clearHighlight')}
          </Button>
        </div>
      )}

      {playbackDragHintVisible && playbackLocked && (
        <div className="atlas-canvas-banner closure-glass" role="status">
          <span>{t('atlas.sandbox.playbackDragHint')}</span>
          <Button size="small" appearance="primary" onClick={onBackToBaseline}>
            {t('atlas.temporal.backToBaseline')}
          </Button>
          <Tooltip label={t('common.close')}>
            <Button
              size="small"
              appearance="subtle"
              icon={<FluentIcon name="close" />}
              aria-label={t('common.close')}
              title={t('common.close')}
              onClick={onDismissPlaybackDragHint}
            />
          </Tooltip>
        </div>
      )}
    </>
  );
}
