import { useContext, useState } from 'react';
import {
  Button,
  Field,
  FluentIcon,
  Input,
  Select,
  Switch,
} from '../../../shared/components/fluent';
import { InlineNotice, FieldError } from '../../../shared/components/feedback';
import { SlideIn, useReducedMotion } from '../../../shared/components/motion';
import { showAppToast } from '../../../shared/components/shells';
import { useAppStore } from '../../../shared/store/appStore';
import { useI18n } from '../../../shared/i18n/useI18n';
import type { MapDocument } from '@closure/shared-contracts/atlas';
import type { AtlasMessages } from '../messages';
import {
  AtlasBaseImageExtractContext,
  buildBaseImageTerrainDeltas,
  sampleBaseImageRgba,
  type BaseImageTerrainResolution,
} from './extractBaseImageTerrain';
import type { useAtlasBaseImage } from './useAtlasBaseImage';

export interface AtlasBaseImagePrecisionDrawerProps {
  map: MapDocument;
  baseImage: ReturnType<typeof useAtlasBaseImage>;
  blocked: boolean;
  busy: boolean;
  hasCandidate: boolean;
  m: AtlasMessages;
}

export function AtlasBaseImagePrecisionDrawer({
  map,
  baseImage,
  blocked,
  busy,
  hasCandidate,
  m,
}: AtlasBaseImagePrecisionDrawerProps) {
  const {
    authorImage,
    imageSize,
    imagePainted,
    imageDraft,
    imageDraftStale,
    imageInputError,
    precisionBaseImageOpen,
    setPrecisionBaseImageOpen,
    chooseImageMapping: onChooseImageMapping,
    changeImagePoint: onChangeImagePoint,
    rebaseImageDraft: onRebaseImageDraft,
    applyImageMapping: onApplyImageMapping,
    clearImageDraft: onClearImageDraft,
  } = baseImage;
  const { t } = useI18n(useAppStore((s) => s.resolvedLocale));
  const extractCtx = useContext(AtlasBaseImageExtractContext);
  const reduced = useReducedMotion();
  const [settledClosed, setSettledClosed] = useState(!precisionBaseImageOpen);
  const [resolution, setResolution] = useState<BaseImageTerrainResolution>(64);
  const [darkOcean, setDarkOcean] = useState(false);
  const [includeBarriers, setIncludeBarriers] = useState(true);
  const [extracting, setExtracting] = useState(false);
  if (precisionBaseImageOpen && settledClosed) {
    setSettledClosed(false);
  }
  const collapsed = !precisionBaseImageOpen && (reduced || settledClosed);
  const closing = !precisionBaseImageOpen && !collapsed;

  if (!map.baseImageRef) return null;

  const canExtract = Boolean(
    !blocked &&
      !busy &&
      !hasCandidate &&
      !extracting &&
      authorImage?.placement &&
      imagePainted &&
      extractCtx?.plane &&
      extractCtx.layerId,
  );

  const handleExtract = async () => {
    if (!canExtract || !extractCtx || !authorImage?.placement || !extractCtx.layerId) return;
    const decoded = extractCtx.getDecodedImage();
    if (!decoded) {
      showAppToast({ message: t('atlas.baseImage.extract.unavailable'), level: 'warning' });
      return;
    }
    setExtracting(true);
    try {
      const sampled = sampleBaseImageRgba(decoded.image, decoded.width, decoded.height);
      if (!sampled) {
        showAppToast({ message: t('atlas.baseImage.extract.failed'), level: 'error' });
        return;
      }
      const result = buildBaseImageTerrainDeltas({
        rgba: sampled.rgba,
        width: sampled.width,
        height: sampled.height,
        map,
        layerId: extractCtx.layerId,
        frameId: extractCtx.activeFrame,
        floorId: extractCtx.activeFloor,
        placement: authorImage.placement,
        options: { resolution, darkOcean, includeBarriers },
        terrainTitle: extractCtx.terrainTitle,
        barrierTitle: extractCtx.barrierTitle,
      });
      await extractCtx.run(result.deltas, undefined, 'design_revision');
      showAppToast({
        message: t('atlas.baseImage.extract.success', { count: result.barrierCount }),
        level: 'success',
      });
    } catch {
      showAppToast({ message: t('atlas.baseImage.extract.failed'), level: 'error' });
    } finally {
      setExtracting(false);
    }
  };

  return (
    <SlideIn
      visible={precisionBaseImageOpen}
      appear={false}
      unmountOnExit={false}
      from="up"
      distance={12}
      onMotionFinish={(_, data) => {
        if (data.direction === 'exit') setSettledClosed(true);
      }}
      onMotionCancel={(_, data) => {
        if (data.direction === 'exit') setSettledClosed(true);
      }}
    >
      <div
        className={`atlas-base-image-drawer ${collapsed ? 'atlas-drawer-body--collapsed' : ''}`}
        data-closing={closing ? 'true' : undefined}
        onFocusCapture={() => {
          if (!precisionBaseImageOpen) setPrecisionBaseImageOpen(true);
        }}
      >
        <fieldset
          className="atlas-section-card"
          disabled={blocked || hasCandidate}
          aria-label={m.baseImage.title}
        >
          <legend>{m.baseImage.title}</legend>
          <p>{m.baseImage.noMetric}</p>
          <p>
            {m.baseImageScopeLabel(
              map.baseImageRef,
              map.frameId ?? m.unavailable,
              map.floorId ?? m.mapScope,
            )}
          </p>
          {!authorImage && (
            <InlineNotice intent="neutral" compact animated={false} role="status">
              {m.baseImage.inactive}
            </InlineNotice>
          )}
          {imageSize && <p>{m.baseImageSizeLabel(imageSize.width, imageSize.height)}</p>}
          {!imagePainted && <p>{m.baseImage.pngPending}</p>}
          {authorImage?.placement && <p>{m.baseImagePlacementLabel(authorImage.placement)}</p>}
          <Field label={m.baseImage.mode}>
            <Select
              size="small"
              value={imageDraft?.mode ?? ''}
              disabled={blocked || !authorImage}
              onChange={(_, data) => {
                if (data.value === 'keep' || data.value === 'remap')
                  onChooseImageMapping(data.value);
              }}
            >
              <option value="">{m.baseImage.chooseMode}</option>
              <option value="keep" disabled={!authorImage?.placement}>
                {m.baseImage.keep}
              </option>
              <option value="remap">{m.baseImage.remap}</option>
            </Select>
          </Field>
          {imageDraft?.mode === 'remap' &&
            ([0, 1, 2] as const).map((index) => (
              <fieldset
                key={index}
                className="atlas-control-point-card"
                aria-label={m.baseImagePointLabel(index + 1)}
              >
                <legend>{m.baseImagePointLabel(index + 1)}</legend>
                <div className="atlas-fields">
                  {(['pixelX', 'pixelY', 'planeX', 'planeY'] as const).map((field) => (
                    <div key={field}>
                      <Field label={m.baseImage[field]}>
                        <Input
                          type="number"
                          value={imageDraft.points[index][field]}
                          onChange={(_, data) => onChangeImagePoint(index, field, data.value)}
                          disabled={blocked || !authorImage}
                        />
                      </Field>
                    </div>
                  ))}
                </div>
              </fieldset>
            ))}
          {imageDraftStale && (
            <FieldError role="alert">
              <p>{m.baseImage.stale}</p>
              <Button size="small" disabled={blocked || !authorImage} onClick={onRebaseImageDraft}>
                {m.baseImage.rebase}
              </Button>
            </FieldError>
          )}
          {imageInputError && <FieldError role="alert">{m.baseImage.invalid}</FieldError>}
          <div className="atlas-actions">
            <Button
              size="small"
              appearance="primary"
              icon={<FluentIcon name="check" />}
              disabled={
                blocked ||
                !authorImage ||
                !imageSize ||
                !imageDraft ||
                imageDraftStale ||
                hasCandidate
              }
              onClick={onApplyImageMapping}
            >
              {m.baseImage.apply}
            </Button>
            <Button
              size="small"
              icon={<FluentIcon name="close" />}
              disabled={busy || !imageDraft}
              onClick={onClearImageDraft}
            >
              {m.baseImage.cancel}
            </Button>
          </div>
        </fieldset>
        {extractCtx && (
          <fieldset
            className="atlas-section-card"
            disabled={blocked || hasCandidate || busy || extracting}
            aria-label={t('atlas.baseImage.extract.title')}
          >
            <legend>{t('atlas.baseImage.extract.title')}</legend>
            {(!authorImage?.placement || !imagePainted || !extractCtx.plane) && (
              <InlineNotice intent="info">{t('atlas.baseImage.extract.unavailable')}</InlineNotice>
            )}
            <div className="atlas-fields">
              <Field label={t('atlas.baseImage.extract.resolution')} size="small">
                <Select
                  size="small"
                  value={String(resolution)}
                  disabled={!canExtract}
                  onChange={(_, data) => {
                    const next = Number(data.value) as BaseImageTerrainResolution;
                    if (next === 48 || next === 64 || next === 96) setResolution(next);
                  }}
                >
                  {([48, 64, 96] as const).map((sz) => (
                    <option key={sz} value={String(sz)}>
                      {t('atlas.baseImage.extract.resolutionOption', { size: sz })}
                    </option>
                  ))}
                </Select>
              </Field>
              <Switch
                checked={darkOcean}
                disabled={!canExtract}
                label={t('atlas.baseImage.extract.darkOcean')}
                onChange={(_, data) => setDarkOcean(Boolean(data.checked))}
              />
              <Switch
                checked={includeBarriers}
                disabled={!canExtract}
                label={t('atlas.baseImage.extract.includeBarriers')}
                onChange={(_, data) => setIncludeBarriers(Boolean(data.checked))}
              />
            </div>
            <div className="atlas-actions">
              <Button
                size="small"
                appearance="primary"
                data-testid="atlas-extract-base-terrain-btn"
                icon={<FluentIcon name="sparkle" />}
                disabled={!canExtract}
                onClick={() => void handleExtract()}
              >
                {t('atlas.baseImage.extract.run')}
              </Button>
            </div>
          </fieldset>
        )}
      </div>
    </SlideIn>
  );
}
