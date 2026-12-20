import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { createRef, type MutableRefObject } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  createEmptyAtlas,
  validateGeometry,
  type BaseImagePlacementV1,
  type MapDocument,
} from '@closure/shared-contracts/atlas';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useToastStore } from '../src/shared/store/toastStore';
import {
  AtlasBaseImageExtractContext,
  buildBaseImageTerrainDeltas,
  type AtlasBaseImageExtractBridge,
} from '../src/features/atlas/editor/extractBaseImageTerrain';
import {
  observeAtlasCanvasHost,
  syncCanvasBackingSize,
} from '../src/features/atlas/editor/atlasCanvasViewport';
import {
  centerWorldInSafeRect,
  computeAtlasDrawerInsets,
  computeAtlasSafeRect,
  fitCameraInSafeRect,
} from '../src/features/atlas/editor/atlasSafeViewport';
import {
  ATLAS_PNG_MAX_DIMENSION,
  clampExportCanvasDimensions,
  exportAtlasPngBytes,
  filterItemsForPngLayers,
} from '../src/features/atlas/editor/atlasPngExport';
import { AtlasPngExportMenuItems } from '../src/features/atlas/editor/AtlasPngExportMenuItems';
import { AtlasBaseImagePrecisionDrawer } from '../src/features/atlas/editor/AtlasBaseImagePrecisionDrawer';
import { useAtlasFileBridge } from '../src/features/atlas/editor/useAtlasFileBridge';
import type { AtlasEditorPort, AtlasFilePort } from '../src/features/atlas/ports';
import type { useAtlasSession } from '../src/features/atlas/useAtlasSession';
import { paintAtlas } from '../src/features/atlas/paintAtlas';
import type { RenderItem } from '../src/features/atlas/editorModel';
import { atlasMessages } from '../src/features/atlas/messages';
import type { useAtlasBaseImage } from '../src/features/atlas/editor/useAtlasBaseImage';

function makeSyntheticMapImage(width = 48, height = 48): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const inLand = x >= 10 && x < 38 && y >= 10 && y < 38;
      const inRidge = x >= 22 && x <= 25 && y >= 16 && y <= 30;
      if (inRidge) {
        // Dark ink mountain ridge barrier
        rgba[idx] = 20;
        rgba[idx + 1] = 20;
        rgba[idx + 2] = 20;
        rgba[idx + 3] = 255;
      } else if (inLand) {
        // Warm parchment land
        rgba[idx] = 212;
        rgba[idx + 1] = 192;
        rgba[idx + 2] = 152;
        rgba[idx + 3] = 255;
      } else {
        // Blue ocean
        rgba[idx] = 48;
        rgba[idx + 1] = 104;
        rgba[idx + 2] = 186;
        rgba[idx + 3] = 255;
      }
    }
  }
  return rgba;
}

const samplePlacement: BaseImagePlacementV1 = {
  schemaVersion: 1,
  frameId: 'frame-1',
  origin: { x: 100, y: 200 },
  xAxis: { x: 480, y: 0 },
  yAxis: { x: 0, y: 480 },
};

const sampleMap: MapDocument = {
  mapId: 'map-1',
  version: 1,
  title: 'World',
  domainId: 'domain-1',
  frameId: 'frame-1',
  viewKind: 'region',
  baseImageRef: 'asset-1',
  baseImagePlacement: samplePlacement,
};

function makeRenderItem(
  id: string,
  kind: NonNullable<RenderItem['object']>['kind'],
  x: number,
  y: number,
  label = id,
): RenderItem {
  return {
    feature: {
      featureId: `feat-${id}`,
      version: 0,
      mapId: 'map-1',
      layerId: 'layer-1',
      objectId: `obj-${id}`,
      presentation: {},
    },
    object: {
      objectId: `obj-${id}`,
      version: 0,
      title: label,
      kind,
      domainId: 'domain-1',
      geometry:
        kind === 'road'
          ? {
              type: 'polyline',
              points: [
                { x, y },
                { x: x + 40, y: y + 20 },
              ],
            }
          : kind === 'terrain'
            ? {
                type: 'terrain',
                width: 2,
                height: 2,
                origin: { x, y },
                cellSize: 10,
                values: [0.2, 0.6, 0.6, 0.8],
                waterLevel: 0.35,
              }
            : { type: 'point', point: { x, y } },
      sourceRefs: [],
      adoption: 'adopted',
    },
    geometry:
      kind === 'road'
        ? {
            type: 'polyline',
            points: [
              { x, y },
              { x: x + 40, y: y + 20 },
            ],
          }
        : kind === 'terrain'
          ? {
              type: 'terrain',
              width: 2,
              height: 2,
              origin: { x, y },
              cellSize: 10,
              values: [0.2, 0.6, 0.6, 0.8],
              waterLevel: 0.35,
            }
          : { type: 'point', point: { x, y } },
    editable: true,
    label,
  };
}

function makeMock2dContext() {
  const ops: Array<{ method: string; args: unknown[] }> = [];
  const ctx = {
    clearRect: vi.fn((...args: unknown[]) => ops.push({ method: 'clearRect', args })),
    fillRect: vi.fn((...args: unknown[]) => ops.push({ method: 'fillRect', args })),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn((...args: unknown[]) => ops.push({ method: 'moveTo', args })),
    lineTo: vi.fn((...args: unknown[]) => ops.push({ method: 'lineTo', args })),
    arc: vi.fn(),
    rect: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn((...args: unknown[]) => ops.push({ method: 'stroke', args })),
    save: vi.fn(),
    restore: vi.fn(),
    clip: vi.fn(),
    transform: vi.fn(),
    setTransform: vi.fn(),
    setLineDash: vi.fn(),
    fillText: vi.fn(),
    strokeText: vi.fn(),
    measureText: vi.fn((text: string) => ({ width: text.length * 7 })),
    drawImage: vi.fn(),
    getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => ({
      width: w,
      height: h,
      data: makeSyntheticMapImage(w, h),
    })),
    roundRect: vi.fn(),
    quadraticCurveTo: vi.fn(),
    createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
    createPattern: vi.fn(() => null),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    font: '12px sans-serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    lineCap: 'butt',
    lineJoin: 'miter',
    shadowColor: '',
    shadowBlur: 0,
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, ops };
}

describe('UI-5 Atlas base image terrain extraction', () => {
  it('extracts valid terrain and barrier polygon deltas mapped to placement coordinates', () => {
    let seq = 0;
    const result = buildBaseImageTerrainDeltas({
      rgba: makeSyntheticMapImage(48, 48),
      width: 48,
      height: 48,
      map: sampleMap,
      layerId: 'layer-1',
      frameId: 'frame-1',
      placement: samplePlacement,
      options: { resolution: 48, darkOcean: false, includeBarriers: true },
      terrainTitle: 'Extracted Terrain',
      barrierTitle: 'Extracted Barrier',
      idFactory: () => `id-${++seq}`,
    });

    expect(result.deltas.length).toBeGreaterThanOrEqual(4);
    expect(result.barrierCount).toBeGreaterThanOrEqual(1);
    const terrainDelta = result.deltas[0]!;
    expect(terrainDelta.op).toBe('put');
    if (terrainDelta.op === 'put' && terrainDelta.collection === 'objects') {
      expect(terrainDelta.value.kind).toBe('terrain');
      expect(terrainDelta.value.geometry?.type).toBe('terrain');
      if (terrainDelta.value.geometry?.type === 'terrain') {
        expect(terrainDelta.value.geometry.origin).toEqual(samplePlacement.origin);
        expect(validateGeometry(terrainDelta.value.geometry)).toEqual([]);
      }
    }
    const barrierObjDelta = result.deltas.find(
      (d) => d.op === 'put' && d.collection === 'objects' && d.value.kind === 'region',
    );
    expect(barrierObjDelta).toBeDefined();
    if (barrierObjDelta?.op === 'put' && barrierObjDelta.collection === 'objects') {
      expect(barrierObjDelta.value.geometry?.type).toBe('polygon');
      if (barrierObjDelta.value.geometry) {
        expect(validateGeometry(barrierObjDelta.value.geometry)).toEqual([]);
      }
    }
  });

  it('inverts ocean/land polarity on darkOcean and skips barriers when disabled', () => {
    const normal = buildBaseImageTerrainDeltas({
      rgba: makeSyntheticMapImage(48, 48),
      width: 48,
      height: 48,
      map: sampleMap,
      layerId: 'layer-1',
      placement: samplePlacement,
      options: { resolution: 48, darkOcean: false, includeBarriers: false },
      terrainTitle: 'T',
      barrierTitle: 'B',
    });
    const inverted = buildBaseImageTerrainDeltas({
      rgba: makeSyntheticMapImage(48, 48),
      width: 48,
      height: 48,
      map: sampleMap,
      layerId: 'layer-1',
      placement: samplePlacement,
      options: { resolution: 48, darkOcean: true, includeBarriers: false },
      terrainTitle: 'T',
      barrierTitle: 'B',
    });

    expect(normal.deltas).toHaveLength(2);
    expect(inverted.deltas).toHaveLength(2);
    expect(normal.barrierCount).toBe(0);
    const nGeo =
      normal.deltas[0]!.op === 'put' && normal.deltas[0]!.collection === 'objects'
        ? normal.deltas[0]!.value.geometry
        : undefined;
    const iGeo =
      inverted.deltas[0]!.op === 'put' && inverted.deltas[0]!.collection === 'objects'
        ? inverted.deltas[0]!.value.geometry
        : undefined;
    expect(nGeo?.type === 'terrain' && iGeo?.type === 'terrain').toBe(true);
    if (nGeo?.type === 'terrain' && iGeo?.type === 'terrain') {
      expect(validateGeometry(iGeo)).toEqual([]);
      expect(nGeo.values[0]! < (nGeo.waterLevel ?? 0.35)).toBe(true);
      expect(iGeo.values[0]! >= (iGeo.waterLevel ?? 0.35)).toBe(true);
    }
  });

  it('renders extract trigger in AtlasBaseImagePrecisionDrawer, blocks readOnly, and submits design_revision deltas', async () => {
    const runSpy = vi.fn(async () => {});
    const { ctx } = makeMock2dContext();
    const getCtxSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);
    const fakeImage = {} as CanvasImageSource;
    const bridge: AtlasBaseImageExtractBridge = {
      getDecodedImage: () => ({ source: {}, image: fakeImage, width: 48, height: 48 }),
      setDecodedImage: vi.fn(),
      plane: true,
      layerId: 'layer-1',
      activeFrame: 'frame-1',
      activeFloor: undefined,
      run: runSpy,
      terrainTitle: 'Terrain',
      barrierTitle: 'Barrier',
    };
    const baseImageMock = {
      authorImage: {
        mapId: 'map-1',
        revision: 1,
        assetId: 'asset-1',
        assetVersion: 1,
        contentDigest: 'abc',
        mediaType: 'image/png',
        byteSize: 100,
        frameId: 'frame-1',
        sourceToken: 0,
        placement: samplePlacement,
        read: vi.fn(),
      },
      imageSize: { width: 48, height: 48 },
      imagePainted: true,
      imageDraft: undefined,
      imageDraftStale: false,
      imageInputError: false,
      precisionBaseImageOpen: true,
      setPrecisionBaseImageOpen: vi.fn(),
      chooseImageMapping: vi.fn(),
      changeImagePoint: vi.fn(),
      rebaseImageDraft: vi.fn(),
      applyImageMapping: vi.fn(),
      clearImageDraft: vi.fn(),
    } as unknown as ReturnType<typeof useAtlasBaseImage>;

    const { rerender } = render(
      <ClosureFluentProvider>
        <AtlasBaseImageExtractContext.Provider value={bridge}>
          <AtlasBaseImagePrecisionDrawer
            map={sampleMap}
            baseImage={baseImageMock}
            blocked={true}
            busy={false}
            hasCandidate={false}
            m={atlasMessages['zh-CN']}
          />
        </AtlasBaseImageExtractContext.Provider>
      </ClosureFluentProvider>,
    );

    const blockedBtn = screen.getByTestId('atlas-extract-base-terrain-btn');
    expect(blockedBtn).toBeDisabled();

    rerender(
      <ClosureFluentProvider>
        <AtlasBaseImageExtractContext.Provider value={bridge}>
          <AtlasBaseImagePrecisionDrawer
            map={sampleMap}
            baseImage={baseImageMock}
            blocked={false}
            busy={false}
            hasCandidate={false}
            m={atlasMessages['zh-CN']}
          />
        </AtlasBaseImageExtractContext.Provider>
      </ClosureFluentProvider>,
    );

    const btn = screen.getByTestId('atlas-extract-base-terrain-btn');
    expect(btn).not.toBeDisabled();
    fireEvent.click(btn);
    await waitFor(() => expect(runSpy).toHaveBeenCalledTimes(1));
    expect(runSpy.mock.calls[0]![2]).toBe('design_revision');
    expect((runSpy.mock.calls[0]![0] as unknown[]).length).toBeGreaterThanOrEqual(2);
    getCtxSpy.mockRestore();
  });
});

describe('UI-5 canvas resize anti-flash & safe viewport centering', () => {
  it('syncs canvas backing buffer only on integer change and paints synchronously on resize', () => {
    const canvas = document.createElement('canvas');
    expect(syncCanvasBackingSize(canvas, 400, 300, 2)).toBe(true);
    expect(canvas.width).toBe(800);
    expect(canvas.height).toBe(600);
    expect(syncCanvasBackingSize(canvas, 400, 300, 2)).toBe(false);

    const host = document.createElement('div');
    let cw = 500;
    let ch = 360;
    Object.defineProperty(host, 'clientWidth', { get: () => cw });
    Object.defineProperty(host, 'clientHeight', { get: () => ch });

    let roCallback: (() => void) | undefined;
    const origRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        roCallback = () => cb([], this as unknown as ResizeObserver);
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    } as unknown as typeof ResizeObserver;

    const callOrder: string[] = [];
    const cleanup = observeAtlasCanvasHost(host, {
      getCanvas: () => canvas,
      getRatio: () => 2,
      paintSync: () => callOrder.push(`paint:${canvas.width}x${canvas.height}`),
      onResize: () => callOrder.push('state'),
    });

    expect(callOrder).toEqual(['paint:1000x720', 'state']);
    // Duplicate measurement is ignored
    roCallback?.();
    expect(callOrder).toHaveLength(2);
    // Real resize updates backing buffer and repaints synchronously BEFORE onResize
    cw = 640;
    ch = 400;
    roCallback?.();
    expect(callOrder).toEqual(['paint:1000x720', 'state', 'paint:1280x800', 'state']);
    cleanup();
    globalThis.ResizeObserver = origRO;
  });

  it('centers focused targets inside drawer-subtracted safe viewport rect', () => {
    const safe = computeAtlasSafeRect(
      { width: 1000, height: 600 },
      { leftInset: 200, rightInset: 300 },
    );
    expect(safe).toEqual({
      x: 200,
      y: 0,
      width: 500,
      height: 600,
      centerX: 450,
      centerY: 300,
    });

    const cam = centerWorldInSafeRect(
      { x: 100, y: 50 },
      2,
      { width: 1000, height: 600 },
      { leftInset: 200, rightInset: 300 },
    );
    expect(cam.x + 100 * 2).toBeCloseTo(450);
    expect(cam.y + 50 * 2).toBeCloseTo(300);

    const item = makeRenderItem('city', 'settlement', 120, 80);
    const fitted = fitCameraInSafeRect([item], { width: 1000, height: 600 }, { rightInset: 300 });
    expect(fitted.x + 120 * fitted.zoom).toBeCloseTo(350);
    expect(fitted.y + 80 * fitted.zoom).toBeCloseTo(300);

    const desktopOpenInsets = computeAtlasDrawerInsets({
      rootWidth: 1200,
      directoryOpen: true,
      inspectorOpen: true,
      pendingInspectorOpen: false,
    });
    expect(desktopOpenInsets.leftInset).toBe(0);
    expect(desktopOpenInsets.rightInset).toBe(0);

    const exactFlexBoundary = computeAtlasDrawerInsets({
      rootWidth: 720,
      directoryOpen: true,
      inspectorOpen: true,
      pendingInspectorOpen: false,
    });
    expect(exactFlexBoundary.leftInset).toBe(0);
    expect(exactFlexBoundary.rightInset).toBe(0);

    const desktopOpeningInsets = computeAtlasDrawerInsets({
      rootWidth: 1200,
      directoryOpen: false,
      inspectorOpen: false,
      pendingInspectorOpen: true,
    });
    expect(desktopOpeningInsets.rightInset).toBe(316);

    const narrowInsets = computeAtlasDrawerInsets({
      rootWidth: 680,
      directoryOpen: true,
      inspectorOpen: true,
    });
    expect(narrowInsets.leftInset).toBeGreaterThan(0);
    expect(narrowInsets.rightInset).toBeGreaterThan(0);
  });
});

describe('UI-5 high-res & transparent layered PNG export', () => {
  it('enforces 8192px hard ceiling and reports downgrade metadata', () => {
    const ok = clampExportCanvasDimensions(1000, 800, 4);
    expect(ok).toEqual({ width: 4000, height: 3200, effectiveScale: 4, downgraded: false });

    const capped = clampExportCanvasDimensions(3000, 2000, 4);
    expect(capped.downgraded).toBe(true);
    expect(capped.width).toBeLessThanOrEqual(ATLAS_PNG_MAX_DIMENSION);
    expect(capped.height).toBeLessThanOrEqual(ATLAS_PNG_MAX_DIMENSION);
  });

  it('filters layer items and honors hideGrid + transparentBackdrop in paintAtlas', () => {
    const items = [
      makeRenderItem('t', 'terrain', 0, 0),
      makeRenderItem('w', 'water', 20, 20),
      makeRenderItem('r', 'road', 40, 40),
      makeRenderItem('a', 'annotation', 60, 60),
      makeRenderItem('s', 'settlement', 80, 80),
    ];
    const filtered = filterItemsForPngLayers(items, {
      terrain: false,
      water: true,
      routes: false,
      labels: false,
    });
    expect(filtered.map((i) => i.object?.kind)).toEqual(['water', 'settlement']);
    expect(filtered.every((i) => i.label === undefined)).toBe(true);

    const { ctx, ops } = makeMock2dContext();
    paintAtlas(
      ctx,
      [],
      { x: 0, y: 0, zoom: 1, rotation: 0 },
      [],
      {},
      [],
      {
        background: '#ffffff',
        line: '#111',
        text: '#111',
        fill: '#ddd',
        accent: '#00f',
        water: '#0af',
        tokens: { canvasBg: '#ffffff', gridStroke: '#cccccc' },
      },
      400,
      300,
      false,
      undefined,
      { transparentBackdrop: true, hideGrid: true },
    );
    expect(ops.filter((o) => o.method === 'fillRect')).toHaveLength(0);
    expect(ops.filter((o) => o.method === 'stroke')).toHaveLength(0);
  });

  it('exports PNG Uint8Array with downgrade callback and renders menu items', async () => {
    const { ctx } = makeMock2dContext();
    const getCtxSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);
    const toBlobSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'toBlob')
      .mockImplementation((cb) =>
        cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })),
      );
    const onDowngrade = vi.fn();
    const res = await exportAtlasPngBytes({
      items: [makeRenderItem('s', 'settlement', 100, 100)],
      camera: { x: 0, y: 0, zoom: 1, rotation: 0 },
      selection: [],
      colors: {
        background: '#fff',
        line: '#111',
        text: '#111',
        fill: '#eee',
        accent: '#06f',
        water: '#9cf',
      },
      baseWidth: 2500,
      baseHeight: 2000,
      options: {
        mode: 'viewport',
        scale: 1,
        transparentBackdrop: true,
        hideGrid: true,
        layers: { terrain: true, water: true, routes: true, labels: true },
      },
      maxDimension: 1024,
      onDowngrade,
    });
    expect(res.bytes).toEqual(new Uint8Array([137, 80, 78, 71]));
    expect(res.width).toBeLessThanOrEqual(1024);

    const onExport = vi.fn();
    render(
      <ClosureFluentProvider>
        <AtlasPngExportMenuItems disabled={false} onExport={onExport} />
      </ClosureFluentProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('atlas-png-export-options-toggle'));
    });
    expect(screen.getByTestId('atlas-png-export-options')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('atlas-png-export-run-btn'));
    expect(onExport).toHaveBeenCalledTimes(1);

    getCtxSpy.mockRestore();
    toBlobSpy.mockRestore();
  });

  it('catches exportWithOptions failures and surfaces error toast without unhandled rejection', async () => {
    const { ctx } = makeMock2dContext();
    const getCtxSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx);
    const toBlobSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'toBlob')
      .mockImplementation((cb) =>
        cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })),
      );
    const showToastSpy = vi.spyOn(useToastStore.getState(), 'showToast');

    const workspace = createEmptyAtlas('proj-export-err');
    const savePng = vi.fn(async () => {
      throw new Error('disk full');
    });
    const filePort = {
      saveArchive: vi.fn(async () => ({ status: 'cancelled' as const })),
      openArchive: vi.fn(async () => ({ status: 'cancelled' as const })),
      chooseBaseImage: vi.fn(async () => ({ status: 'cancelled' as const })),
      readPreviewImage: vi.fn(),
      readManagedImage: vi.fn(),
      discardPreview: vi.fn(async () => {}),
      savePng,
    } as unknown as AtlasFilePort;
    const sessionMock = {
      candidate: undefined,
      archivePreparation: undefined,
      adoptArchive: vi.fn(),
      adoptManagedImage: vi.fn(),
    } as unknown as ReturnType<typeof useAtlasSession>;
    const previewBase = createRef() as MutableRefObject<undefined>;

    const { result } = renderHook(() =>
      useAtlasFileBridge({
        projectId: 'proj-export-err',
        invalidationToken: 0,
        port: {} as AtlasEditorPort,
        filePort,
        workspace,
        map: { ...sampleMap, baseImageRef: undefined },
        plane: true,
        activeFrame: 'frame-1',
        activeFloor: undefined,
        authorImage: undefined,
        imagePainted: false,
        demoReadOnly: false,
        blocked: false,
        contextAvailable: true,
        hasOnboardingDraft: false,
        session: sessionMock,
        previewBase,
        m: atlasMessages['zh-CN'],
        items: [makeRenderItem('s', 'settlement', 100, 100)],
        viewport: { width: 400, height: 300 },
      }),
    );

    const canvas = document.createElement('canvas');
    act(() => {
      result.current.retainCanvas(canvas);
    });

    await expect(
      result.current.exportWithOptions({
        mode: 'full',
        scale: 2,
        transparentBackdrop: false,
        hideGrid: true,
        layers: { terrain: true, water: true, routes: true, labels: true },
      }),
    ).resolves.toBeUndefined();

    expect(savePng).toHaveBeenCalledTimes(1);
    expect(showToastSpy).toHaveBeenCalledTimes(1);
    expect(showToastSpy.mock.calls[0]![0]).toBe(atlasMessages['zh-CN'].files.rejected);
    expect(showToastSpy.mock.calls[0]![1]).toBe('error');

    showToastSpy.mockRestore();
    getCtxSpy.mockRestore();
    toBlobSpy.mockRestore();
  });
});
