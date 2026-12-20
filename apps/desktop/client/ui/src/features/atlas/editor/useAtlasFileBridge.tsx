import { useCallback, useMemo, useRef, useState, type MutableRefObject } from 'react';
import type {
  AtlasCommand,
  AtlasDelta,
  AtlasWorkspace,
  MapDocument,
} from '@closure/shared-contracts/atlas';
import { showAppToast } from '../../../shared/components/shells';
import type { AtlasCameraStore } from '../atlasCameraStore';
import type { AtlasAuthorImageInput } from '../AtlasCanvas';
import type { RenderItem } from '../editorModel';
import { useAtlasFilesController } from '../AtlasFilesPanel';
import { AtlasArchiveAdoptionPanel } from '../AtlasArchiveAdoptionPanel';
import type { AtlasMessages } from '../messages';
import type { AtlasEditorPort, AtlasFilePort } from '../ports';
import type { AtlasWorkspaceHost } from '../atlasWorkspaceHost';
import type { useAtlasSession } from '../useAtlasSession';
import {
  exportAtlasPngBytes,
  readCanvasPaintColors,
  type AtlasPngDowngradeInfo,
  type AtlasPngExportBridge,
  type AtlasPngExportOptions,
} from './atlasPngExport';
import type {
  AtlasBaseImageExtractBridge,
  DecodedAtlasBaseImageRef,
} from './extractBaseImageTerrain';
import {
  advanceOwnedBase,
  advanceUntouchedBase,
  INACTIVE_FILE_PORT,
  type InputBase,
} from './atlasEditorTypes';

export interface UseAtlasFileBridgeParams {
  projectId: string;
  invalidationToken: number;
  port: AtlasEditorPort;
  filePort?: AtlasFilePort;
  host?: AtlasWorkspaceHost;
  workspace: AtlasWorkspace | undefined;
  map: MapDocument | undefined;
  plane: boolean;
  activeFrame: string | undefined;
  activeFloor: string | undefined;
  authorImage: AtlasAuthorImageInput | undefined;
  imagePainted: boolean;
  demoReadOnly: boolean;
  blocked: boolean;
  contextAvailable: boolean;
  hasOnboardingDraft: boolean;
  session: ReturnType<typeof useAtlasSession>;
  previewBase: MutableRefObject<InputBase | undefined>;
  m: AtlasMessages;
  items?: readonly RenderItem[];
  cameraStore?: AtlasCameraStore;
  selection?: string[];
  viewport?: { width: number; height: number };
  layerId?: string;
  run?: (
    deltas: AtlasDelta[],
    after?: () => void,
    editIntent?: AtlasCommand['intent'],
  ) => Promise<void>;
  t?: (key: string, vars?: Record<string, string | number>) => string;
}

export function useAtlasFileBridge({
  projectId,
  invalidationToken,
  port,
  filePort,
  host,
  workspace,
  map,
  plane,
  activeFrame,
  activeFloor,
  authorImage,
  imagePainted,
  demoReadOnly,
  blocked,
  contextAvailable,
  hasOnboardingDraft,
  session,
  previewBase,
  m,
  items,
  cameraStore,
  selection,
  viewport,
  layerId,
  run,
  t,
}: UseAtlasFileBridgeParams) {
  const decodedBaseImageRef = useRef<DecodedAtlasBaseImageRef | null>(null);
  const getDecodedImage = useCallback(() => decodedBaseImageRef.current, []);
  const setDecodedImage = useCallback((next: DecodedAtlasBaseImageRef | null) => {
    decodedBaseImageRef.current = next;
  }, []);
  const onExportDowngrade = useCallback(
    (info: AtlasPngDowngradeInfo) => {
      if (!t) return;
      showAppToast({
        message: t('atlas.files.export.downgraded', {
          scale: info.effectiveScale,
          width: info.width,
          height: info.height,
        }),
        level: 'warning',
      });
    },
    [t],
  );
  const fileActivityRef = useRef(0);
  const [fileActivity, setFileActivity] = useState(0);
  const trackFile = useCallback(async <T,>(invoke: () => Promise<T>): Promise<T> => {
    fileActivityRef.current++;
    setFileActivity(fileActivityRef.current);
    try {
      return await invoke();
    } finally {
      fileActivityRef.current--;
      setFileActivity(fileActivityRef.current);
    }
  }, []);

  const trackedFilePort = useMemo<AtlasFilePort | undefined>(
    () =>
      filePort && {
        ...filePort,
        saveArchive: (signal) => trackFile(() => filePort.saveArchive(signal)),
        savePng: (image, signal) => trackFile(() => filePort.savePng(image, signal)),
        openArchive: (signal) => trackFile(() => filePort.openArchive(signal)),
        chooseBaseImage: (signal) => trackFile(() => filePort.chooseBaseImage(signal)),
      },
    [filePort, trackFile],
  );

  const effectiveHost = useMemo<AtlasWorkspaceHost>(
    () => host ?? { port, ...(trackedFilePort ? { filePort: trackedFilePort } : {}) },
    [host, port, trackedFilePort],
  );

  const authorCanvas = useRef<HTMLCanvasElement | null>(null);
  const retainCanvas = useCallback((element: HTMLCanvasElement | null) => {
    authorCanvas.current = element;
  }, []);

  const exportScope = useRef<{
    mapId?: string;
    revision?: number;
    sourceToken: number;
    image?: AtlasAuthorImageInput;
    enabled: boolean;
  }>({ enabled: false, sourceToken: 0 });

  exportScope.current = {
    mapId: map?.mapId,
    revision: workspace?.revision,
    sourceToken: invalidationToken,
    image: authorImage,
    enabled:
      !blocked &&
      contextAvailable &&
      !session.candidate &&
      !hasOnboardingDraft &&
      (!map?.baseImageRef || imagePainted),
  };

  const capturePng = async (signal: AbortSignal) => {
    const captured = exportScope.current;
    const element = authorCanvas.current;
    signal.throwIfAborted();
    if (
      !captured.enabled ||
      !captured.mapId ||
      captured.revision === undefined ||
      !element?.getContext('2d')
    ) {
      throw new Error(m.files.canvasUnavailable);
    }
    const blob = await new Promise<Blob>((resolve, reject) =>
      element.toBlob(
        (value) => (value ? resolve(value) : reject(new Error(m.files.canvasUnavailable))),
        'image/png',
      ),
    );
    const bytes = new Uint8Array(await blob.arrayBuffer());
    signal.throwIfAborted();
    const latest = exportScope.current;
    if (
      !latest.enabled ||
      latest.mapId !== captured.mapId ||
      latest.revision !== captured.revision ||
      latest.sourceToken !== captured.sourceToken ||
      latest.image !== captured.image ||
      authorCanvas.current !== element
    ) {
      throw new Error(m.files.canvasChanged);
    }
    return { mapId: captured.mapId, revision: captured.revision, bytes };
  };

  const filesController = useAtlasFilesController({
    port: trackedFilePort ?? INACTIVE_FILE_PORT,
    enabled: Boolean(!demoReadOnly && trackedFilePort && workspace && !blocked && contextAvailable),
    canExport: Boolean(
      workspace &&
        map &&
        !session.candidate &&
        !hasOnboardingDraft &&
        (!map.baseImageRef || imagePainted),
    ),
    scopeKey: `${map?.mapId ?? ''}:${workspace?.revision ?? 'unloaded'}:${invalidationToken}`,
    capturePng,
    messages: m,
    archiveReview: workspace
      ? (previewId, complete, unavailable) => (
          <AtlasArchiveAdoptionPanel
            key={previewId}
            projectId={projectId}
            baseRevision={workspace.revision}
            previewId={previewId}
            invalidationToken={invalidationToken}
            port={port}
            messages={m}
            disabled={
              blocked ||
              !contextAvailable ||
              Boolean(session.candidate) ||
              fileActivity > 0 ||
              unavailable
            }
            preparation={session.archivePreparation}
            submit={async (input) => {
              if (fileActivityRef.current > 0) return;
              await session.adoptArchive(input, (next, result) => {
                complete();
                if (previewBase.current)
                  previewBase.current = advanceUntouchedBase(previewBase.current, next, result);
              });
            }}
          />
        )
      : undefined,
    adoption:
      workspace && map && plane && map.frameId === activeFrame && map.floorId === activeFloor
        ? { map, revision: workspace.revision }
        : undefined,
    onAdopt:
      workspace && port.adoptManagedImage && !session.candidate
        ? async (input, complete) => {
            await session.adoptManagedImage(input, (next, result) => {
              complete();
              if (previewBase.current)
                previewBase.current = advanceOwnedBase(previewBase.current, next, result);
            });
          }
        : undefined,
  });

  const exportWithOptions = useCallback(
    async (options: AtlasPngExportOptions) => {
      const captured = exportScope.current;
      const element = authorCanvas.current;
      if (
        !captured.enabled ||
        !captured.mapId ||
        captured.revision === undefined ||
        !element ||
        !trackedFilePort ||
        demoReadOnly
      )
        return;
      try {
        if (options.mode === 'viewport' && !options.hideGrid && !options.transparentBackdrop) {
          await filesController.write(true);
          return;
        }
        const decoded = getDecodedImage?.();
        const backgroundImage =
          decoded && captured.image?.placement
            ? {
                image: decoded.image,
                width: decoded.width,
                height: decoded.height,
                placement: captured.image.placement,
              }
            : undefined;
        const result = await exportAtlasPngBytes({
          items: items ?? [],
          camera: cameraStore?.get() ?? { x: 48, y: 48, zoom: 1, rotation: 0 },
          selection: selection ?? [],
          colors: readCanvasPaintColors(element),
          baseWidth: viewport?.width ?? element.clientWidth ?? 800,
          baseHeight: viewport?.height ?? element.clientHeight ?? 540,
          options,
          backgroundImage,
          onDowngrade: onExportDowngrade,
        });
        await trackedFilePort.savePng(
          { mapId: captured.mapId, revision: captured.revision, bytes: result.bytes },
          new AbortController().signal,
        );
      } catch (failure) {
        const isCanvasErr = failure instanceof Error && failure.message.startsWith('atlas:export-');
        showAppToast({
          message: isCanvasErr ? m.files.canvasUnavailable : m.files.rejected,
          level: 'error',
        });
      }
    },
    [
      cameraStore,
      demoReadOnly,
      filesController,
      getDecodedImage,
      items,
      m.files.canvasUnavailable,
      m.files.rejected,
      onExportDowngrade,
      selection,
      trackedFilePort,
      viewport,
    ],
  );

  const pngExportBridge = useMemo<AtlasPngExportBridge>(
    () => ({ exportWithOptions }),
    [exportWithOptions],
  );
  const noopRun = useCallback(async () => {}, []);
  const extractBridge = useMemo<AtlasBaseImageExtractBridge>(
    () => ({
      getDecodedImage,
      setDecodedImage,
      plane,
      layerId,
      activeFrame,
      activeFloor,
      run: run ?? noopRun,
      terrainTitle: t ? t('atlas.baseImage.extract.terrainTitle') : 'Terrain',
      barrierTitle: t ? t('atlas.baseImage.extract.barrierTitle') : 'Barrier',
    }),
    [getDecodedImage, setDecodedImage, plane, layerId, activeFrame, activeFloor, run, noopRun, t],
  );

  return {
    trackedFilePort,
    effectiveHost,
    retainCanvas,
    filesController,
    exportWithOptions,
    pngExportBridge,
    extractBridge,
  };
}
