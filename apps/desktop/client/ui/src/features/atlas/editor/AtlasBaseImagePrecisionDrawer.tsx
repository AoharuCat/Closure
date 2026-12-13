import { useState } from 'react';
import { Button, Field, FluentIcon, Input, Select } from '../../../shared/components/fluent';
import { SlideIn, useReducedMotion } from '../../../shared/components/motion';
import type { MapDocument } from '@closure/shared-contracts/atlas';
import type { AtlasMessages } from '../messages';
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
  const reduced = useReducedMotion();
  const [settledClosed, setSettledClosed] = useState(!precisionBaseImageOpen);
  if (precisionBaseImageOpen && settledClosed) {
    setSettledClosed(false);
  }
  const collapsed = !precisionBaseImageOpen && (reduced || settledClosed);
  const closing = !precisionBaseImageOpen && !collapsed;

  if (!map.baseImageRef) return null;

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
          {!authorImage && <p role="status">{m.baseImage.inactive}</p>}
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
            <div role="alert">
              <p>{m.baseImage.stale}</p>
              <Button size="small" disabled={blocked || !authorImage} onClick={onRebaseImageDraft}>
                {m.baseImage.rebase}
              </Button>
            </div>
          )}
          {imageInputError && <p role="alert">{m.baseImage.invalid}</p>}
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
      </div>
    </SlideIn>
  );
}
