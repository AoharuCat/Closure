import { useCallback, useMemo, useRef, useState } from 'react';
import type {
  AtlasCommand,
  AtlasDelta,
  AtlasImageControlPoint,
  AtlasWorkspace,
  BaseImagePlacementV1,
  MapDocument,
} from '@closure/shared-contracts/atlas';
import {
  isBaseImagePlacement,
  ownValue,
  remapAtlasImageControlPoints,
  retainNormalizedAtlasImagePlacement,
} from '@closure/shared-contracts/atlas';
import type { AtlasCameraStore } from '../atlasCameraStore';
import type { AtlasAuthorImageInput, AtlasAuthorImageState } from '../AtlasCanvas';
import type { RenderItem } from '../editorModel';
import { createDefaultBaseImagePlacement, placementToControlPoints } from '../baseImageCornerDrag';
import type { AtlasFilePort } from '../ports';
import { emptyImagePoints, type ImageMappingDraft, type ImagePointInput } from './atlasEditorTypes';

export interface UseAtlasBaseImageParams {
  workspace: AtlasWorkspace | undefined;
  map: MapDocument | undefined;
  mapId: string;
  activeFrame: string | undefined;
  activeFloor: string | undefined;
  filePort?: AtlasFilePort;
  contextAvailable: boolean;
  imageReadBlocked: boolean;
  blocked: boolean;
  hasCandidate: boolean;
  invalidationToken: number;
  items: RenderItem[];
  cameraStore: AtlasCameraStore;
  viewport: { width: number; height: number };
  run: (
    deltas: AtlasDelta[],
    after?: () => void,
    editIntent?: AtlasCommand['intent'],
  ) => Promise<void>;
}

export function useAtlasBaseImage({
  workspace,
  map,
  mapId,
  activeFrame,
  activeFloor,
  filePort,
  contextAvailable,
  imageReadBlocked,
  blocked,
  hasCandidate,
  invalidationToken,
  items,
  cameraStore,
  viewport,
  run,
}: UseAtlasBaseImageParams) {
  const [imageState, setImageState] = useState<AtlasAuthorImageState>();
  const retainImageState = useCallback(
    (value: AtlasAuthorImageState | undefined) => setImageState(value),
    [],
  );
  const [imageDrafts, setImageDrafts] = useState<Record<string, ImageMappingDraft>>({});
  const [imageInputError, setImageInputError] = useState(false);

  const [cornerAlignActive, setCornerAlignActive] = useState(false);
  const [cornerAlignPlacement, setCornerAlignPlacement] = useState<
    BaseImagePlacementV1 | undefined
  >(undefined);
  const [precisionBaseImageOpen, setPrecisionBaseImageOpen] = useState(false);

  const stableAuthorImageRef = useRef<{ key: string; value: AtlasAuthorImageInput } | undefined>(
    undefined,
  );
  const authorImage = useMemo<AtlasAuthorImageInput | undefined>(() => {
    if (!workspace || !filePort || !contextAvailable || imageReadBlocked) {
      stableAuthorImageRef.current = undefined;
      return;
    }
    const authorMap =
      ownValue(workspace.maps, map?.mapId ?? mapId) ?? Object.values(workspace.maps)[0];
    if (!authorMap) {
      stableAuthorImageRef.current = undefined;
      return;
    }
    const asset = ownValue(workspace.assets, authorMap.baseImageRef ?? '');
    const frame = ownValue(workspace.frames, authorMap.frameId ?? '');
    const domain = ownValue(workspace.domains, authorMap.domainId);
    const floor = authorMap.floorId ? ownValue(workspace.floors, authorMap.floorId) : undefined;
    if (
      !asset ||
      !frame ||
      domain?.geometryKind !== 'plane' ||
      domain.dimension !== 2 ||
      frame.domainId !== authorMap.domainId ||
      activeFrame !== frame.frameId ||
      activeFloor !== authorMap.floorId ||
      (authorMap.floorId &&
        (!floor || floor.frameId !== frame.frameId || floor.domainId !== authorMap.domainId))
    ) {
      stableAuthorImageRef.current = undefined;
      return;
    }
    const placement =
      isBaseImagePlacement(authorMap.baseImagePlacement) &&
      authorMap.baseImagePlacement.frameId === frame.frameId &&
      authorMap.baseImagePlacement.floorId === authorMap.floorId
        ? authorMap.baseImagePlacement
        : undefined;
    const placementKey = placement
      ? `${placement.schemaVersion}:${placement.frameId}:${placement.floorId ?? ''}:${placement.origin.x},${placement.origin.y}:${placement.xAxis.x},${placement.xAxis.y}:${placement.yAxis.x},${placement.yAxis.y}`
      : '';
    const semanticKey = [
      authorMap.mapId,
      workspace.revision,
      asset.assetId,
      asset.version,
      asset.contentDigest,
      asset.mediaType,
      asset.byteSize,
      frame.frameId,
      authorMap.floorId ?? '',
      invalidationToken,
      placementKey,
    ].join('\u0000');
    const prev = stableAuthorImageRef.current;
    if (prev && prev.key === semanticKey && prev.value.read === filePort.readManagedImage) {
      return prev.value;
    }
    const next: AtlasAuthorImageInput = {
      mapId: authorMap.mapId,
      revision: workspace.revision,
      assetId: asset.assetId,
      assetVersion: asset.version,
      contentDigest: asset.contentDigest,
      mediaType: asset.mediaType,
      byteSize: asset.byteSize,
      frameId: frame.frameId,
      ...(authorMap.floorId ? { floorId: authorMap.floorId } : {}),
      sourceToken: invalidationToken,
      placement,
      read: filePort.readManagedImage,
    };
    stableAuthorImageRef.current = { key: semanticKey, value: next };
    return next;
  }, [
    workspace,
    map?.mapId,
    mapId,
    filePort,
    contextAvailable,
    imageReadBlocked,
    activeFrame,
    activeFloor,
    invalidationToken,
  ]);

  const imagePainted = Boolean(
    authorImage && imageState?.source === authorImage && imageState.status === 'painted',
  );
  const imageSize = authorImage && imageState?.source === authorImage ? imageState.size : undefined;

  const enterCornerAlign = useCallback(() => {
    if (!map || !authorImage) return;
    const initial =
      authorImage.placement ??
      createDefaultBaseImagePlacement(
        {
          frameId: authorImage.frameId,
          ...(authorImage.floorId ? { floorId: authorImage.floorId } : {}),
        },
        imageSize ?? { width: 1024, height: 768 },
        items,
        cameraStore.get(),
        viewport,
      );
    setCornerAlignPlacement(initial);
    setCornerAlignActive(true);
  }, [map, authorImage, imageSize, items, cameraStore, viewport]);

  const cancelCornerAlign = useCallback(() => {
    setCornerAlignActive(false);
    setCornerAlignPlacement(undefined);
    setPrecisionBaseImageOpen(false);
  }, []);

  const imageDraft = map ? ownValue(imageDrafts, map.mapId) : undefined;
  const currentImageBase = (): ImageMappingDraft['base'] | undefined =>
    map && authorImage
      ? {
          revision: authorImage.revision,
          mapVersion: map.version,
          assetId: authorImage.assetId,
          assetVersion: authorImage.assetVersion,
          digest: authorImage.contentDigest,
          frameId: authorImage.frameId,
          ...(authorImage.floorId ? { floorId: authorImage.floorId } : {}),
          sourceToken: invalidationToken,
        }
      : undefined;

  const imageDraftStale = Boolean(
    imageDraft && JSON.stringify(imageDraft.base) !== JSON.stringify(currentImageBase()),
  );

  const chooseImageMapping = (mode: ImageMappingDraft['mode']) => {
    const base = currentImageBase();
    if (!map || !base) return;
    setImageInputError(false);
    setImageDrafts((old) => ({
      ...old,
      [map.mapId]: {
        base: ownValue(old, map.mapId)?.base ?? base,
        mode,
        points: ownValue(old, map.mapId)?.points ?? emptyImagePoints(),
      },
    }));
  };

  const changeImagePoint = (index: 0 | 1 | 2, field: keyof ImagePointInput, value: string) => {
    if (!map || !imageDraft) return;
    setImageInputError(false);
    setImageDrafts((old) => {
      const draft = ownValue(old, map.mapId);
      if (!draft) return old;
      const points: ImageMappingDraft['points'] = [...draft.points];
      points[index] = { ...points[index], [field]: value };
      return { ...old, [map.mapId]: { ...draft, points } };
    });
  };

  const clearImageDraft = () => {
    if (!map) return;
    setImageInputError(false);
    setImageDrafts((old) => {
      const next = { ...old };
      delete next[map.mapId];
      return next;
    });
  };

  const rebaseImageDraft = () => {
    const base = currentImageBase();
    if (!base || !map || !imageDraft) return;
    setImageDrafts((old) => ({ ...old, [map.mapId]: { ...imageDraft, base } }));
  };

  const applyImageMapping = () => {
    if (
      !map ||
      !authorImage ||
      !imageSize ||
      !imageDraft ||
      imageDraftStale ||
      blocked ||
      hasCandidate
    )
      return;
    try {
      const number = (value: string) => {
        const parsed = Number(value);
        if (!value.trim() || !Number.isFinite(parsed))
          throw new Error('Invalid image control point');
        return parsed;
      };
      const pt = (input: ImagePointInput): AtlasImageControlPoint => ({
        pixel: { x: number(input.pixelX), y: number(input.pixelY) },
        plane: { x: number(input.planeX), y: number(input.planeY) },
      });
      const placement =
        imageDraft.mode === 'keep' && authorImage.placement
          ? retainNormalizedAtlasImagePlacement(authorImage.placement)
          : imageDraft.mode === 'remap'
            ? remapAtlasImageControlPoints(
                {
                  frameId: authorImage.frameId,
                  ...(authorImage.floorId ? { floorId: authorImage.floorId } : {}),
                },
                imageSize,
                [pt(imageDraft.points[0]), pt(imageDraft.points[1]), pt(imageDraft.points[2])],
              )
            : undefined;
      if (!placement) throw new Error('Choose an image placement');
      setImageInputError(false);
      void run(
        [
          {
            op: 'put',
            collection: 'maps',
            id: map.mapId,
            value: { ...map, baseImagePlacement: placement },
          },
        ],
        () => {
          setImageDrafts((old) => {
            if (ownValue(old, map.mapId) !== imageDraft) return old;
            const next = { ...old };
            delete next[map.mapId];
            return next;
          });
          setCornerAlignActive(false);
          setCornerAlignPlacement(undefined);
        },
        'design_revision',
      );
    } catch {
      setImageInputError(true);
    }
  };

  const commitCornerAlign = () => {
    if (!map || !cornerAlignPlacement || blocked || hasCandidate) return;
    void run(
      [
        {
          op: 'put',
          collection: 'maps',
          id: map.mapId,
          value: { ...map, baseImagePlacement: cornerAlignPlacement },
        },
      ],
      () => {
        setCornerAlignActive(false);
        setCornerAlignPlacement(undefined);
        setPrecisionBaseImageOpen(false);
      },
      'design_revision',
    );
  };

  const syncCornerAlignToPrecisionPoints = () => {
    if (!map || !authorImage || !cornerAlignPlacement) return;
    const base = currentImageBase();
    if (!base) return;
    const pts = placementToControlPoints(
      cornerAlignPlacement,
      imageSize ?? { width: 1024, height: 768 },
    );
    setImageDrafts((old) => ({
      ...old,
      [map.mapId]: {
        base,
        mode: 'remap',
        points: [
          {
            pixelX: String(pts[0].pixel.x),
            pixelY: String(pts[0].pixel.y),
            planeX: String(Number(pts[0].plane.x.toFixed(2))),
            planeY: String(Number(pts[0].plane.y.toFixed(2))),
          },
          {
            pixelX: String(pts[1].pixel.x),
            pixelY: String(pts[1].pixel.y),
            planeX: String(Number(pts[1].plane.x.toFixed(2))),
            planeY: String(Number(pts[1].plane.y.toFixed(2))),
          },
          {
            pixelX: String(pts[2].pixel.x),
            pixelY: String(pts[2].pixel.y),
            planeX: String(Number(pts[2].plane.x.toFixed(2))),
            planeY: String(Number(pts[2].plane.y.toFixed(2))),
          },
        ],
      },
    }));
  };

  const resetCornerAlignState = () => {
    setCornerAlignActive(false);
    setCornerAlignPlacement(undefined);
  };

  return {
    authorImage,
    retainImageState,
    imagePainted,
    imageSize,
    cornerAlignActive,
    setCornerAlignActive,
    cornerAlignPlacement,
    setCornerAlignPlacement,
    precisionBaseImageOpen,
    setPrecisionBaseImageOpen,
    enterCornerAlign,
    cancelCornerAlign,
    commitCornerAlign,
    syncCornerAlignToPrecisionPoints,
    resetCornerAlignState,
    imageDraft,
    imageDraftStale,
    imageInputError,
    chooseImageMapping,
    changeImagePoint,
    clearImageDraft,
    rebaseImageDraft,
    applyImageMapping,
  };
}
