import { memo, type Dispatch, type SetStateAction } from 'react';
import type { Camera2 } from '@closure/shared-contracts/atlas';
import { Button, Input } from '../../shared/components/fluent';
import { useAtlasCameraZoomRotation, type AtlasCameraStore } from './atlasCameraStore';

export const AtlasCameraFooterLabel = memo(function AtlasCameraFooterLabel({
  cameraStore,
  format,
}: {
  cameraStore: AtlasCameraStore;
  format: (zoomPercent: number, rotationDegrees: number) => string;
}) {
  const { zoomPercent, rotationDegrees } = useAtlasCameraZoomRotation(cameraStore);
  return <span>{format(zoomPercent, rotationDegrees)}</span>;
});

export const AtlasCameraStageControls = memo(function AtlasCameraStageControls({
  cameraStore,
  onSetCamera,
  zoomLabel,
  rotationLabel,
}: {
  cameraStore: AtlasCameraStore;
  onSetCamera: Dispatch<SetStateAction<Camera2>>;
  zoomLabel: string;
  rotationLabel: string;
}) {
  const { zoomPercent, rotationDegrees } = useAtlasCameraZoomRotation(cameraStore);

  return (
    <>
      <div className="atlas-stage-spin-group">
        <Button
          size="small"
          appearance="subtle"
          className="atlas-step-btn"
          aria-label={`${zoomLabel} -`}
          onClick={() =>
            onSetCamera((prev) => ({
              ...prev,
              zoom: Math.max(0.05, Math.round(prev.zoom * 90) / 100),
            }))
          }
        >
          −
        </Button>
        <Input
          size="small"
          type="number"
          className="atlas-compact-spin"
          aria-label={zoomLabel}
          value={String(zoomPercent)}
          onChange={(_, data) => {
            const zoom = Number(data.value) / 100;
            if (Number.isFinite(zoom) && zoom >= 0.05 && zoom <= 16) {
              onSetCamera((prev) => ({ ...prev, zoom }));
            }
          }}
        />
        <span className="atlas-unit-suffix" aria-hidden="true">
          %
        </span>
        <Button
          size="small"
          appearance="subtle"
          className="atlas-step-btn"
          aria-label={`${zoomLabel} +`}
          onClick={() =>
            onSetCamera((prev) => ({
              ...prev,
              zoom: Math.min(16, Math.round(prev.zoom * 110) / 100),
            }))
          }
        >
          +
        </Button>
      </div>
      <div className="atlas-stage-spin-group">
        <Input
          size="small"
          type="number"
          className="atlas-compact-spin atlas-compact-spin--narrow"
          aria-label={rotationLabel}
          value={String(rotationDegrees)}
          onChange={(_, data) => {
            const degrees = Number(data.value);
            if (Number.isFinite(degrees)) {
              onSetCamera((prev) => ({ ...prev, rotation: (degrees * Math.PI) / 180 }));
            }
          }}
        />
        <span className="atlas-unit-suffix" aria-hidden="true">
          °
        </span>
      </div>
    </>
  );
});
