import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type SetStateAction,
} from 'react';
import type {
  BaseImagePlacementV1,
  Camera2,
  Connection,
  Geometry2,
  Point2,
} from '@closure/shared-contracts/atlas';
import { screenToWorld, worldToScreen } from '@closure/shared-contracts/atlas';
import {
  fitCamera,
  geometryPoints,
  nearestVertex,
  pickConnection,
  pickItem,
  projectEditPreviews,
  replaceVertex,
  translateGeometry,
  type EditorTool,
  type RenderItem,
} from './editorModel';
import { paintAtlas, type AtlasPaintOptions, type AtlasSemanticPaintTokens } from './paintAtlas';
import {
  applyBaseImageCornerDrag,
  hitTestBaseImageHandle,
  scaleBaseImagePlacement,
  type BaseImageDragHandle,
} from './baseImageCornerDrag';
import { Button } from '../../shared/components/fluent';
import type { AtlasCameraStore } from './atlasCameraStore';
import type { AtlasFilePort } from './ports';
import type { AtlasMessages } from './messages';

/** Current author read locators and plane only; never native asset authority. */
export interface AtlasAuthorImageInput {
  mapId: string;
  revision: number;
  assetId: string;
  assetVersion: number;
  contentDigest: string;
  mediaType: 'image/png' | 'image/jpeg';
  byteSize: number;
  frameId: string;
  floorId?: string;
  sourceToken: number;
  placement?: BaseImagePlacementV1;
  read: AtlasFilePort['readManagedImage'];
}

export interface AtlasAuthorImageState {
  source: AtlasAuthorImageInput;
  status: 'loading' | 'decoded' | 'painted' | 'error';
  size?: { width: number; height: number };
}

type Gesture = {
  pointerId: number;
  start: Point2;
  world: Point2;
  camera: Camera2;
  previous: Record<string, Geometry2>;
  mode: 'pan' | 'move' | 'vertex' | 'stroke' | 'corner' | 'playback-blocked';
  originals: Record<string, Geometry2>;
  vertex?: { featureId: string; ring: number; vertex: number };
  cornerHandle?: BaseImageDragHandle;
  initialPlacement?: BaseImagePlacementV1;
  notifiedPlaybackDrag?: boolean;
};

export interface AtlasCanvasProps {
  authorImage?: AtlasAuthorImageInput;
  imageMessages?: AtlasMessages;
  onImageState?(state: AtlasAuthorImageState | undefined): void;
  onCanvas?(element: HTMLCanvasElement | null): void;
  items: RenderItem[];
  camera?: Camera2;
  cameraStore?: AtlasCameraStore;
  setCamera: Dispatch<SetStateAction<Camera2>>;
  tool: EditorTool;
  disabled: boolean;
  selection: string[];
  select(ids: string[]): void;
  previews: Record<string, Geometry2>;
  preview(value: Record<string, Geometry2>): void;
  drawing: Point2[];
  draw(value: Point2[]): void;
  brush(point: Point2): void;
  label: string;
  descriptionId: string;
  onSize(value: { width: number; height: number }): void;
  // Wave 8B optional extensions (all backward-compatible with AtlasReadingPanel)
  viewMode?: 'region' | 'topology' | 'floor';
  connections?: readonly Connection[];
  hiddenConnectionIds?: ReadonlySet<string>;
  selectedConnectionId?: string | null;
  onSelectConnection?(connectionId: string | null): void;
  onShiftSelectObject?(objectId: string): void;
  onDoubleClickObject?(objectId: string): void;
  paintOptions?: Omit<AtlasPaintOptions, 'cornerAlign' | 'viewMode'>;
  cornerAlignActive?: boolean;
  cornerAlignPlacement?: BaseImagePlacementV1;
  onCornerAlignChange?(placement: BaseImagePlacementV1): void;
  playbackLocked?: boolean;
  onPlaybackDragAttempt?(): void;
  topOverlay?: ReactNode;
  bottomLeftOverlay?: ReactNode;
}

function readAtlasSemanticTokens(style: CSSStyleDeclaration): Partial<AtlasSemanticPaintTokens> {
  const token = (name: string) => style.getPropertyValue(name).trim() || undefined;
  const factions = [0, 1, 2, 3, 4, 5].map((i) => ({
    fill: style.getPropertyValue(`--atlas-faction-${i}-fill`).trim(),
    stroke: style.getPropertyValue(`--atlas-faction-${i}-stroke`).trim(),
  }));
  const hasAllFactions = factions.every((f) => Boolean(f.fill && f.stroke));
  return {
    canvasBg: token('--atlas-canvas-bg'),
    gridStroke: token('--atlas-grid-stroke'),
    nodeCardBg: token('--atlas-node-card-bg'),
    nodeCardStroke: token('--atlas-node-card-stroke'),
    candidateBg: token('--atlas-candidate-bg'),
    candidateStroke: token('--atlas-candidate-stroke'),
    candidateText: token('--atlas-candidate-text'),
    passageOpen: token('--atlas-passage-open'),
    passageSecret: token('--atlas-passage-secret'),
    passageBlocked: token('--atlas-passage-blocked'),
    routeHighlight: token('--atlas-route-highlight'),
    routeFootprint: token('--atlas-route-footprint'),
    pawnProtagonist: token('--atlas-pawn-protagonist'),
    pawnAlly: token('--atlas-pawn-ally'),
    pawnRival: token('--atlas-pawn-rival'),
    threatBg: token('--atlas-threat-bg'),
    threatStroke: token('--atlas-threat-stroke'),
    threatText: token('--atlas-threat-text'),
    damageBg: token('--atlas-damage-bg'),
    damageStroke: token('--atlas-damage-stroke'),
    damageText: token('--atlas-damage-text'),
    fogFill: token('--atlas-fog-fill'),
    fogStroke: token('--atlas-fog-stroke'),
    fogHatch: token('--atlas-fog-hatch'),
    fogText: token('--atlas-fog-text'),
    overrideBg: token('--atlas-override-bg'),
    overrideStroke: token('--atlas-override-stroke'),
    overrideFg: token('--atlas-override-fg'),
    ...(hasAllFactions ? { factions } : {}),
  };
}

function cursorForCornerHandle(handle: BaseImageDragHandle | null): string | undefined {
  if (!handle) return undefined;
  if (handle === 'tl' || handle === 'br') return 'nwse-resize';
  if (handle === 'tr' || handle === 'bl') return 'nesw-resize';
  return 'move';
}

/**
 * Decodes a managed base image Blob URL into a CanvasImageSource without stalling
 * in hidden/occluded Chromium BrowserWindows where `HTMLImageElement.decode()` waits
 * indefinitely for a paused compositor BeginMainFrame commit.
 */
function decodeManagedImageSource(
  element: HTMLImageElement,
  blob: Blob,
  objectUrl: string,
  expectedWidth: number,
  expectedHeight: number,
  signal: AbortSignal,
  onBitmapCreated: (bitmap: ImageBitmap) => void,
): Promise<CanvasImageSource> {
  return new Promise<CanvasImageSource>((resolve, reject) => {
    let settled = false;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (fallbackTimer !== undefined) {
        clearTimeout(fallbackTimer);
        fallbackTimer = undefined;
      }
      element.removeEventListener('load', handleLoad);
      element.removeEventListener('error', handleError);
      signal.removeEventListener('abort', handleAbort);
    };

    const finishResolve = (source: CanvasImageSource) => {
      if (settled) {
        if (
          source !== element &&
          typeof ImageBitmap !== 'undefined' &&
          source instanceof ImageBitmap
        ) {
          source.close();
        }
        return;
      }
      settled = true;
      cleanup();
      resolve(source);
    };

    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const handleAbort = () => {
      finishReject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };

    const handleError = () => {
      finishReject(new Error('atlas:managed-image-decode-failed'));
    };

    const handleLoad = () => {
      if (settled || signal.aborted) return;
      const graceMs = typeof document !== 'undefined' && document.hidden ? 30 : 180;
      fallbackTimer = setTimeout(() => {
        if (settled || signal.aborted) return;
        if (
          element.naturalWidth !== expectedWidth ||
          element.naturalHeight !== expectedHeight ||
          expectedWidth <= 0 ||
          expectedHeight <= 0
        ) {
          finishReject(new Error('atlas:managed-image-decoded-size-mismatch'));
          return;
        }
        if (typeof createImageBitmap === 'function') {
          void createImageBitmap(blob).then(
            (bitmap) => {
              if (settled || signal.aborted) {
                bitmap.close();
                return;
              }
              if (bitmap.width !== expectedWidth || bitmap.height !== expectedHeight) {
                bitmap.close();
                finishReject(new Error('atlas:managed-image-decoded-size-mismatch'));
                return;
              }
              onBitmapCreated(bitmap);
              finishResolve(bitmap);
            },
            (err) => {
              finishReject(err);
            },
          );
          return;
        }
        finishResolve(element);
      }, graceMs);
    };

    if (signal.aborted) {
      handleAbort();
      return;
    }

    signal.addEventListener('abort', handleAbort, { once: true });
    element.addEventListener('load', handleLoad, { once: true });
    element.addEventListener('error', handleError, { once: true });
    element.src = objectUrl;

    if (typeof element.decode === 'function') {
      void element.decode().then(
        () => {
          if (settled || signal.aborted) return;
          if (
            element.naturalWidth !== expectedWidth ||
            element.naturalHeight !== expectedHeight ||
            expectedWidth <= 0 ||
            expectedHeight <= 0
          ) {
            finishReject(new Error('atlas:managed-image-decoded-size-mismatch'));
            return;
          }
          finishResolve(element);
        },
        (err) => {
          finishReject(err);
        },
      );
    }
  });
}

function managedImageContentKey(source: AtlasAuthorImageInput): string {
  return [
    source.mapId,
    source.assetId,
    source.assetVersion,
    source.contentDigest,
    source.mediaType,
    source.byteSize,
  ].join('\u0000');
}

interface ManagedImageResource {
  contentKey: string;
  source: AtlasAuthorImageInput;
  image: CanvasImageSource;
  width: number;
  height: number;
  objectUrl?: string;
  element?: HTMLImageElement;
  bitmap?: ImageBitmap;
}

function releaseManagedImageResource(
  resource: { objectUrl?: string; element?: HTMLImageElement; bitmap?: ImageBitmap } | undefined,
): void {
  if (!resource) return;
  if (resource.bitmap) {
    resource.bitmap.close();
    resource.bitmap = undefined;
  }
  if (resource.element) {
    resource.element.src = '';
    resource.element = undefined;
  }
  if (resource.objectUrl) {
    URL.revokeObjectURL(resource.objectUrl);
    resource.objectUrl = undefined;
  }
}

const DEFAULT_CAMERA: Camera2 = { x: 48, y: 48, zoom: 1, rotation: 0 };

function computeClampedMinimapPoints(
  cam: Camera2,
  miniCam: Camera2,
  width: number,
  height: number,
): string {
  const corners = [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ];
  return corners
    .map((point) => {
      const projected = worldToScreen(screenToWorld(point, cam), miniCam);
      const cx = Math.max(2, Math.min(174, projected.x));
      const cy = Math.max(2, Math.min(114, projected.y));
      return `${cx.toFixed(1)},${cy.toFixed(1)}`;
    })
    .join(' ');
}

export function AtlasCanvas(props: AtlasCanvasProps) {
  const {
    items,
    camera,
    cameraStore,
    setCamera,
    tool,
    disabled,
    selection,
    select,
    previews,
    preview,
    drawing,
    draw,
    brush,
    label,
    descriptionId,
    onSize,
    onCanvas,
    authorImage,
    imageMessages,
    onImageState,
    viewMode = 'region',
    connections,
    hiddenConnectionIds,
    selectedConnectionId,
    onSelectConnection,
    onShiftSelectObject,
    onDoubleClickObject,
    paintOptions,
    cornerAlignActive = false,
    cornerAlignPlacement,
    onCornerAlignChange,
    playbackLocked = false,
    onPlaybackDragAttempt,
    topOverlay,
    bottomLeftOverlay,
  } = props;

  const getCamera = useCallback((): Camera2 => {
    return cameraStore ? cameraStore.get() : (camera ?? DEFAULT_CAMERA);
  }, [cameraStore, camera]);

  const projectedItems = useMemo(() => projectEditPreviews(items, previews), [items, previews]);
  const miniCamera = useMemo(() => fitCamera(projectedItems, 176, 116), [projectedItems]);
  const canvas = useRef<HTMLCanvasElement>(null);
  const minimapViewportRef = useRef<SVGPolygonElement | null>(null);
  const retainCanvas = useCallback(
    (element: HTMLCanvasElement | null) => {
      canvas.current = element;
      onCanvas?.(element);
    },
    [onCanvas],
  );
  const host = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | undefined>(undefined);
  const [size, setSize] = useState({ width: 800, height: 540 });
  const liveDecodedRef = useRef<ManagedImageResource | undefined>(undefined);
  const lastImageRetryRef = useRef(0);
  const [decoded, setDecoded] = useState<{
    contentKey: string;
    source: AtlasAuthorImageInput;
    image: CanvasImageSource;
    width: number;
    height: number;
  }>();
  const [imageError, setImageError] = useState<{
    source: AtlasAuthorImageInput;
    message: string;
  }>();
  const [painted, setPainted] = useState<{ source: AtlasAuthorImageInput; contentKey: string }>();
  const lastPaintedReportedRef = useRef<{
    source?: AtlasAuthorImageInput;
    status?: 'painted' | 'error';
    message?: string;
  }>({});
  const [imageRetry, setImageRetry] = useState(0);
  const [themeVersion, setThemeVersion] = useState(0);
  const [hoveredConnectionId, setHoveredConnectionId] = useState<string | null>(null);
  const [activeCornerHandle, setActiveCornerHandle] = useState<BaseImageDragHandle | null>(null);

  // Release any retained decoded image resource exactly once on unmount.
  useEffect(() => {
    return () => {
      releaseManagedImageResource(liveDecodedRef.current);
      liveDecodedRef.current = undefined;
    };
  }, []);

  // Trigger canvas repaint when theme, preset, custom theme, wallpaper, or transparency attributes change on documentElement.
  useEffect(() => {
    if (typeof MutationObserver !== 'function' || typeof document === 'undefined') return;
    const observer = new MutationObserver(() => setThemeVersion((v) => v + 1));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [
        'data-theme',
        'data-preset',
        'data-palette',
        'data-custom-theme',
        'data-wallpaper',
        'data-transparency',
        'class',
        'style',
      ],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const isRetry = imageRetry !== lastImageRetryRef.current;
    lastImageRetryRef.current = imageRetry;

    if (!authorImage) {
      releaseManagedImageResource(liveDecodedRef.current);
      liveDecodedRef.current = undefined;
      setDecoded(undefined);
      setImageError(undefined);
      setPainted(undefined);
      lastPaintedReportedRef.current = {};
      onImageState?.(undefined);
      return;
    }

    const source = authorImage;
    const contentKey = managedImageContentKey(source);
    const existingLive = liveDecodedRef.current;
    const reuseLive = Boolean(!isRetry && existingLive && existingLive.contentKey === contentKey);

    if (reuseLive && existingLive) {
      const prevSource = existingLive.source;
      existingLive.source = source;
      if (lastPaintedReportedRef.current.source !== source) {
        onImageState?.({
          source,
          status: 'decoded',
          size: { width: existingLive.width, height: existingLive.height },
        });
      }
      const revalidateNeeded =
        prevSource.revision !== source.revision ||
        prevSource.sourceToken !== source.sourceToken ||
        prevSource.read !== source.read;
      if (!revalidateNeeded) {
        return;
      }
    } else {
      releaseManagedImageResource(liveDecodedRef.current);
      liveDecodedRef.current = undefined;
      setDecoded(undefined);
      setImageError(undefined);
      setPainted(undefined);
      lastPaintedReportedRef.current = {};
      onImageState?.({ source, status: 'loading' });
    }

    const controller = new AbortController();
    const pendingTemp: { objectUrl?: string; element?: HTMLImageElement; bitmap?: ImageBitmap } =
      {};
    void (async () => {
      try {
        const value = await source.read(
          { mapId: source.mapId, revision: source.revision, assetId: source.assetId },
          controller.signal,
        );
        controller.signal.throwIfAborted();
        if (
          value.mapId !== source.mapId ||
          value.revision !== source.revision ||
          value.assetId !== source.assetId ||
          value.assetVersion !== source.assetVersion ||
          value.contentDigest !== source.contentDigest ||
          value.mediaType !== source.mediaType ||
          value.bytes.byteLength !== source.byteSize
        ) {
          throw new Error('atlas:managed-image-identity-mismatch');
        }
        const live = liveDecodedRef.current;
        if (
          reuseLive &&
          live &&
          live.contentKey === contentKey &&
          live.width === value.width &&
          live.height === value.height
        ) {
          // Exact same verified managed asset content & dimensions: retain live decoded
          // bitmap and blob URL without re-decoding or blanking the canvas.
          live.source = source;
          return;
        }
        const blob = new Blob([Uint8Array.from(value.bytes)], { type: value.mediaType });
        pendingTemp.objectUrl = URL.createObjectURL(blob);
        const element = new Image();
        pendingTemp.element = element;
        const drawable = await decodeManagedImageSource(
          element,
          blob,
          pendingTemp.objectUrl,
          value.width,
          value.height,
          controller.signal,
          (created) => {
            pendingTemp.bitmap = created;
          },
        );
        controller.signal.throwIfAborted();
        const actual = { width: value.width, height: value.height };
        const nextResource: ManagedImageResource = {
          contentKey,
          source,
          image: drawable,
          ...actual,
          objectUrl: pendingTemp.objectUrl,
          element: pendingTemp.element,
          bitmap: pendingTemp.bitmap,
        };
        pendingTemp.objectUrl = undefined;
        pendingTemp.element = undefined;
        pendingTemp.bitmap = undefined;
        releaseManagedImageResource(liveDecodedRef.current);
        liveDecodedRef.current = nextResource;
        setDecoded({ contentKey, source, image: drawable, ...actual });
        onImageState?.({ source, status: 'decoded', size: actual });
      } catch (error) {
        releaseManagedImageResource(pendingTemp);
        if (!controller.signal.aborted) {
          if (reuseLive && liveDecodedRef.current?.contentKey === contentKey) {
            releaseManagedImageResource(liveDecodedRef.current);
            liveDecodedRef.current = undefined;
            setDecoded(undefined);
            setPainted(undefined);
            lastPaintedReportedRef.current = {};
          }
          setImageError({
            source,
            message: error instanceof Error ? error.message : String(error),
          });
          onImageState?.({ source, status: 'error' });
        }
      }
    })();
    return () => {
      controller.abort();
      releaseManagedImageResource(pendingTemp);
    };
  }, [authorImage, imageRetry, onImageState]);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const measure = () => {
      const next = {
        width: Math.max(1, element.clientWidth),
        height: Math.max(1, element.clientHeight),
      };
      setSize(next);
      onSize(next);
    };
    measure();
    if (typeof ResizeObserver !== 'function') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [onSize]);

  const effectivePaintOptions = useMemo<AtlasPaintOptions | undefined>(() => {
    const hasCustomOptions = Boolean(
      paintOptions || viewMode !== 'region' || (cornerAlignActive && cornerAlignPlacement),
    );
    if (!hasCustomOptions) return undefined;
    const hydratedConnections = paintOptions?.connections?.map((c) => ({
      ...c,
      selected: c.selected || c.connectionId === selectedConnectionId,
      hovered: c.hovered || c.connectionId === hoveredConnectionId,
    }));
    return {
      ...paintOptions,
      viewMode,
      ...(hydratedConnections ? { connections: hydratedConnections } : {}),
      ...(cornerAlignActive && cornerAlignPlacement
        ? {
            cornerAlign: {
              placement: cornerAlignPlacement,
              activeHandle: activeCornerHandle,
              opacity: 0.65,
            },
          }
        : {}),
    };
  }, [
    paintOptions,
    viewMode,
    selectedConnectionId,
    hoveredConnectionId,
    cornerAlignActive,
    cornerAlignPlacement,
    activeCornerHandle,
  ]);

  const paintFrame = useCallback(() => {
    const activeCamera = getCamera();
    if (minimapViewportRef.current) {
      minimapViewportRef.current.setAttribute(
        'points',
        computeClampedMinimapPoints(activeCamera, miniCamera, size.width, size.height),
      );
    }
    const element = canvas.current;
    const context = element?.getContext('2d');
    if (!context || !element) {
      setPainted(undefined);
      if (authorImage) {
        if (
          lastPaintedReportedRef.current.source !== authorImage ||
          lastPaintedReportedRef.current.status !== 'error' ||
          lastPaintedReportedRef.current.message !== 'atlas:canvas-context-unavailable'
        ) {
          lastPaintedReportedRef.current = {
            source: authorImage,
            status: 'error',
            message: 'atlas:canvas-context-unavailable',
          };
          setImageError({ source: authorImage, message: 'atlas:canvas-context-unavailable' });
          onImageState?.({ source: authorImage, status: 'error' });
        }
      }
      return;
    }
    const ratio = window.devicePixelRatio || 1;
    const targetW = Math.round(size.width * ratio);
    const targetH = Math.round(size.height * ratio);
    if (element.width !== targetW) element.width = targetW;
    if (element.height !== targetH) element.height = targetH;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    const style = getComputedStyle(element);
    const color = (token: string) => style.getPropertyValue(token).trim();
    const authorContentKey = authorImage ? managedImageContentKey(authorImage) : undefined;
    const decodedMatchesAuthor = Boolean(
      authorImage &&
        decoded &&
        (decoded.source === authorImage || decoded.contentKey === authorContentKey),
    );
    const activePlacement =
      cornerAlignActive && cornerAlignPlacement ? cornerAlignPlacement : authorImage?.placement;
    const currentImage =
      authorImage && decodedMatchesAuthor && activePlacement
        ? { ...decoded!, source: authorImage, placement: activePlacement }
        : undefined;
    const semanticTokens = readAtlasSemanticTokens(style);
    const wallpaperTranslucent =
      typeof document !== 'undefined' &&
      document.documentElement.dataset.wallpaper === 'on' &&
      document.documentElement.dataset.transparency !== 'off';
    const framePaintOptions = wallpaperTranslucent
      ? { ...effectivePaintOptions, transparentBackdrop: true }
      : effectivePaintOptions;

    const imageFailure = paintAtlas(
      context,
      projectedItems,
      activeCamera,
      selection,
      {},
      drawing,
      {
        background: color('--colorNeutralBackground1'),
        line: color('--colorNeutralStroke1'),
        text: color('--colorNeutralForeground1'),
        fontFamily: style.fontFamily,
        fill: color('--colorNeutralBackground3'),
        accent: color('--colorBrandForeground1'),
        water: color('--colorPaletteBlueBackground2'),
        tokens: semanticTokens,
      },
      size.width,
      size.height,
      tool === 'vertex',
      currentImage,
      framePaintOptions,
    );

    const isCommittedPlacement = Boolean(
      currentImage && authorImage?.placement && !cornerAlignActive,
    );
    if (currentImage && imageFailure) {
      setPainted(undefined);
      if (
        lastPaintedReportedRef.current.source !== currentImage.source ||
        lastPaintedReportedRef.current.status !== 'error' ||
        lastPaintedReportedRef.current.message !== imageFailure
      ) {
        lastPaintedReportedRef.current = {
          source: currentImage.source,
          status: 'error',
          message: imageFailure,
        };
        setImageError({ source: currentImage.source, message: imageFailure });
        onImageState?.({
          source: currentImage.source,
          status: 'error',
          size: { width: currentImage.width, height: currentImage.height },
        });
      }
    } else if (isCommittedPlacement && currentImage) {
      setPainted((old) =>
        old?.source === currentImage.source && old.contentKey === currentImage.contentKey
          ? old
          : { source: currentImage.source, contentKey: currentImage.contentKey },
      );
      if (
        lastPaintedReportedRef.current.source !== currentImage.source ||
        lastPaintedReportedRef.current.status !== 'painted'
      ) {
        lastPaintedReportedRef.current = { source: currentImage.source, status: 'painted' };
        setImageError((old) => (old?.source === currentImage.source ? undefined : old));
        onImageState?.({
          source: currentImage.source,
          status: 'painted',
          size: { width: currentImage.width, height: currentImage.height },
        });
      }
    } else if (!currentImage) {
      lastPaintedReportedRef.current = {};
      setPainted((old) => (old === undefined ? old : undefined));
    }
  }, [
    getCamera,
    miniCamera,
    projectedItems,
    selection,
    drawing,
    size,
    tool,
    decoded,
    authorImage,
    onImageState,
    effectivePaintOptions,
    cornerAlignActive,
    cornerAlignPlacement,
    themeVersion,
  ]);

  const paintFrameRef = useRef(paintFrame);
  paintFrameRef.current = paintFrame;

  useLayoutEffect(() => {
    paintFrame();
  }, [paintFrame, camera]);

  // 60fps imperative camera subscription: pan & wheel zoom repaint the Canvas + minimap polygon
  // directly via requestAnimationFrame with ZERO React re-renders of AtlasEditor or AtlasCanvas.
  useEffect(() => {
    if (!cameraStore) return;
    let rafId: number | null = null;
    const unsubscribe = cameraStore.subscribe(() => {
      if (typeof requestAnimationFrame === 'function') {
        if (rafId !== null) return;
        rafId = requestAnimationFrame(() => {
          rafId = null;
          paintFrameRef.current();
        });
      } else {
        paintFrameRef.current();
      }
    });
    return () => {
      unsubscribe();
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [cameraStore]);

  const pixelFromCoords = (
    clientX: number,
    clientY: number,
    currentTarget: HTMLCanvasElement,
  ): Point2 => {
    const rect = currentTarget.getBoundingClientRect();
    return {
      x: ((clientX - rect.left) * size.width) / Math.max(rect.width, 1),
      y: ((clientY - rect.top) * size.height) / Math.max(rect.height, 1),
    };
  };

  const pixel = (event: PointerEvent<HTMLCanvasElement> | MouseEvent<HTMLCanvasElement>): Point2 =>
    pixelFromCoords(event.clientX, event.clientY, event.currentTarget);

  const down = (event: PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.focus();
    const activeCamera = getCamera();
    const start = pixel(event);
    const world = screenToWorld(start, activeCamera);
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      /* synthetic/untracked pointer */
    }
    const initial: Gesture = {
      pointerId: event.pointerId,
      start,
      world,
      camera: activeCamera,
      previous: previews,
      mode: 'pan',
      originals: {},
    };

    // Visual 4-corner base image alignment takes priority when active
    if (cornerAlignActive && cornerAlignPlacement && !event.altKey) {
      const handle = hitTestBaseImageHandle(start, cornerAlignPlacement, activeCamera);
      if (handle) {
        setActiveCornerHandle(handle);
        gesture.current = {
          ...initial,
          mode: 'corner',
          cornerHandle: handle,
          initialPlacement: cornerAlignPlacement,
        };
        return;
      }
      gesture.current = initial;
      return;
    }

    if (tool === 'pan' || event.altKey) {
      gesture.current = initial;
      return;
    }

    if (tool === 'select') {
      const picked = pickItem(projectedItems, start, activeCamera, viewMode);
      if (picked) {
        onSelectConnection?.(null);
        const alreadySingleObject = selection.length === 1;
        const next = event.shiftKey
          ? selection.includes(picked.feature.featureId)
            ? selection.filter((id) => id !== picked.feature.featureId)
            : [...selection, picked.feature.featureId]
          : selection.includes(picked.feature.featureId)
            ? selection
            : [picked.feature.featureId];
        if (event.shiftKey && alreadySingleObject && picked.object && onShiftSelectObject) {
          onShiftSelectObject(picked.object.objectId);
        }
        select(next);
        if (playbackLocked) {
          gesture.current = { ...initial, mode: 'playback-blocked', notifiedPlaybackDrag: false };
        } else if (!disabled && picked.editable && next.includes(picked.feature.featureId)) {
          gesture.current = {
            ...initial,
            mode: 'move',
            originals: Object.fromEntries(
              projectedItems
                .filter((item) => next.includes(item.feature.featureId) && item.editable)
                .map((item) => [item.feature.featureId, item.geometry]),
            ),
          };
        } else {
          gesture.current = initial;
        }
        return;
      }

      // If no object hit, check connections
      if (connections && connections.length > 0 && onSelectConnection) {
        const hitConn = pickConnection(
          connections,
          projectedItems,
          start,
          activeCamera,
          hiddenConnectionIds,
        );
        if (hitConn) {
          select([]);
          onSelectConnection(hitConn.connectionId);
          return;
        }
      }

      onSelectConnection?.(null);
      select([]);
      gesture.current = initial;
      return;
    }

    if (disabled) return;
    if (tool === 'vertex') {
      for (const item of projectedItems.filter(
        (item) => selection.includes(item.feature.featureId) && item.editable,
      )) {
        const geometry = item.geometry;
        const hit = nearestVertex(geometry, start, activeCamera);
        if (hit) {
          gesture.current = {
            ...initial,
            mode: 'vertex',
            originals: { [item.feature.featureId]: geometry },
            vertex: { featureId: item.feature.featureId, ...hit },
          };
          return;
        }
      }
    } else if (tool === 'terrain') {
      brush(world);
    } else if (tool === 'stroke') {
      draw([world]);
      gesture.current = { ...initial, mode: 'stroke' };
    } else {
      draw(tool === 'point' || tool === 'label' ? [world] : [...drawing, world]);
    }
  };

  const move = (event: PointerEvent<HTMLCanvasElement>) => {
    const current = pixel(event);
    const active = gesture.current;

    if (!active) {
      const activeCamera = getCamera();
      if (cornerAlignActive && cornerAlignPlacement) {
        const hovered = hitTestBaseImageHandle(current, cornerAlignPlacement, activeCamera);
        if (hovered !== activeCornerHandle) setActiveCornerHandle(hovered);
        return;
      }
      if (tool === 'select' && connections && connections.length > 0 && onSelectConnection) {
        const hit = pickConnection(
          connections,
          projectedItems,
          current,
          activeCamera,
          hiddenConnectionIds,
        );
        const nextId = hit?.connectionId ?? null;
        if (nextId !== hoveredConnectionId) setHoveredConnectionId(nextId);
      } else if (hoveredConnectionId !== null) {
        setHoveredConnectionId(null);
      }
      return;
    }

    if (active.pointerId !== event.pointerId) return;

    if (
      active.mode === 'corner' &&
      active.cornerHandle &&
      active.initialPlacement &&
      onCornerAlignChange
    ) {
      const world = screenToWorld(current, active.camera);
      const next = applyBaseImageCornerDrag(
        active.initialPlacement,
        active.cornerHandle,
        active.world,
        world,
        { freeAffine: event.shiftKey },
      );
      onCornerAlignChange(next);
      return;
    }

    if (active.mode === 'playback-blocked') {
      if (
        !active.notifiedPlaybackDrag &&
        Math.hypot(current.x - active.start.x, current.y - active.start.y) >= 5
      ) {
        active.notifiedPlaybackDrag = true;
        onPlaybackDragAttempt?.();
      }
      return;
    }

    if (active.mode === 'pan') {
      setCamera({
        ...active.camera,
        x: active.camera.x + current.x - active.start.x,
        y: active.camera.y + current.y - active.start.y,
      });
    } else if (!disabled) {
      const world = screenToWorld(current, active.camera);
      if (active.mode === 'stroke') {
        draw([...drawing, world]);
      } else if (active.mode === 'move') {
        preview({
          ...active.previous,
          ...Object.fromEntries(
            Object.entries(active.originals).map(([id, geometry]) => [
              id,
              translateGeometry(geometry, {
                x: world.x - active.world.x,
                y: world.y - active.world.y,
              }),
            ]),
          ),
        });
      } else if (active.vertex) {
        const hit = active.vertex;
        preview({
          ...active.previous,
          [hit.featureId]: replaceVertex(
            active.originals[hit.featureId]!,
            hit.ring,
            hit.vertex,
            world,
          ),
        });
      }
    }
  };

  const end = (event: PointerEvent<HTMLCanvasElement>) => {
    if (gesture.current?.pointerId === event.pointerId) {
      gesture.current = undefined;
      if (cornerAlignActive) setActiveCornerHandle(null);
    }
  };

  const cancel = (event: PointerEvent<HTMLCanvasElement>) => {
    if (gesture.current?.pointerId !== event.pointerId) return;
    if (
      gesture.current.mode === 'corner' &&
      gesture.current.initialPlacement &&
      onCornerAlignChange
    ) {
      onCornerAlignChange(gesture.current.initialPlacement);
    } else {
      preview(gesture.current.previous);
    }
    gesture.current = undefined;
    if (cornerAlignActive) setActiveCornerHandle(null);
  };

  const handleDoubleClick = (event: MouseEvent<HTMLCanvasElement>) => {
    if (cornerAlignActive || tool !== 'select' || !onDoubleClickObject) return;
    const pt = pixel(event);
    const picked = pickItem(projectedItems, pt, getCamera(), viewMode);
    if (picked?.object) {
      onDoubleClickObject(picked.object.objectId);
    }
  };

  const initialMinimapPoints = computeClampedMinimapPoints(
    getCamera(),
    miniCamera,
    size.width,
    size.height,
  );

  const dynamicCursor = cornerAlignActive
    ? cursorForCornerHandle(activeCornerHandle)
    : hoveredConnectionId
      ? 'pointer'
      : tool === 'pan'
        ? 'grab'
        : undefined;

  const authorContentKey = authorImage ? managedImageContentKey(authorImage) : undefined;
  const decodedMatchesAuthor = Boolean(
    authorImage &&
      decoded &&
      (decoded.source === authorImage || decoded.contentKey === authorContentKey),
  );
  const paintedMatchesAuthor = Boolean(
    authorImage &&
      painted &&
      (painted.source === authorImage || painted.contentKey === authorContentKey),
  );
  const baseImageReady = Boolean(
    authorImage &&
      imageError?.source !== authorImage &&
      decodedMatchesAuthor &&
      authorImage.placement &&
      (paintedMatchesAuthor || cornerAlignActive),
  );

  return (
    <>
      {authorImage && imageMessages && (
        <div
          role="status"
          className={`atlas-state-strip atlas-canvas-base-status${baseImageReady ? ' atlas-canvas-base-status--ready' : ''}`}
        >
          {imageError?.source === authorImage ? (
            <>
              <span>{imageMessages.baseImage.error}</span>
              <p>{imageError.message}</p>
              <Button onClick={() => setImageRetry((value) => value + 1)}>
                {imageMessages.baseImage.retry}
              </Button>
            </>
          ) : !decodedMatchesAuthor ? (
            imageMessages.baseImage.loading
          ) : !authorImage.placement ? (
            imageMessages.baseImage.needsMapping
          ) : paintedMatchesAuthor || cornerAlignActive ? (
            imageMessages.baseImage.ready
          ) : (
            imageMessages.baseImage.paintPending
          )}
        </div>
      )}
      <div
        className="atlas-canvas-host"
        ref={host}
        data-view-mode={viewMode}
        data-corner-align={cornerAlignActive ? 'true' : undefined}
      >
        <canvas
          ref={retainCanvas}
          className="atlas-canvas"
          style={dynamicCursor ? { cursor: dynamicCursor } : undefined}
          tabIndex={0}
          aria-label={label}
          aria-describedby={descriptionId}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={cancel}
          onLostPointerCapture={end}
          onDoubleClick={handleDoubleClick}
          onWheel={(event) => {
            if (cornerAlignActive && cornerAlignPlacement && onCornerAlignChange && event.altKey) {
              const factor = event.deltaY > 0 ? 0.94 : 1.06;
              onCornerAlignChange(scaleBaseImagePlacement(cornerAlignPlacement, factor));
              return;
            }
            const activeCamera = getCamera();
            const zoom = Math.max(
              0.05,
              Math.min(16, activeCamera.zoom * (event.deltaY > 0 ? 0.9 : 1.1)),
            );
            setCamera({ ...activeCamera, zoom });
          }}
        />
        {topOverlay && <div className="atlas-canvas-top-overlay">{topOverlay}</div>}
        {bottomLeftOverlay && (
          <div className="atlas-canvas-bottom-left-overlay">{bottomLeftOverlay}</div>
        )}
        <svg
          className="atlas-minimap closure-glass"
          viewBox="0 0 176 116"
          aria-hidden="true"
          onPointerDown={(event) => {
            const activeCamera = getCamera();
            const rect = event.currentTarget.getBoundingClientRect();
            const world = screenToWorld(
              {
                x: ((event.clientX - rect.left) * 176) / Math.max(rect.width, 1),
                y: ((event.clientY - rect.top) * 116) / Math.max(rect.height, 1),
              },
              miniCamera,
            );
            const offset = worldToScreen(world, { ...activeCamera, x: 0, y: 0 });
            setCamera({
              ...activeCamera,
              x: size.width / 2 - offset.x,
              y: size.height / 2 - offset.y,
            });
          }}
        >
          {projectedItems.map((item) => (
            <g key={item.feature.featureId}>
              {geometryPoints(item.geometry).map((ring, index) => {
                const points = ring.map((point) => worldToScreen(point, miniCamera));
                return points.length === 1 ? (
                  <circle key={index} cx={points[0]!.x} cy={points[0]!.y} r={2} />
                ) : (
                  <polyline
                    key={index}
                    points={points.map((point) => `${point.x},${point.y}`).join(' ')}
                  />
                );
              })}
            </g>
          ))}
          <polygon
            ref={minimapViewportRef}
            className="atlas-minimap-viewport"
            points={initialMinimapPoints}
          />
        </svg>
      </div>
    </>
  );
}
