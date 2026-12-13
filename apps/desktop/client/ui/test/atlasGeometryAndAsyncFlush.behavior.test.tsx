// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type {
  AtlasDelta,
  AtlasWorkspace,
  Geometry2,
  MapDocument,
  MapFeature,
  MapLayer,
  SpatialObject,
} from '@closure/shared-contracts/atlas';
import { createEmptyAtlas } from '@closure/shared-contracts/atlas';
import { atlasMessages } from '../src/features/atlas/messages';
import type { AtlasEditorPort } from '../src/features/atlas/ports';
import type { RenderItem } from '../src/features/atlas/editorModel';
import { isBaseChanged, type InputBase } from '../src/features/atlas/editor/atlasEditorTypes';
import { useAtlasGeometryEditing } from '../src/features/atlas/editor/useAtlasGeometryEditing';
import { useAtlasAuthoringActions } from '../src/features/atlas/editor/useAtlasAuthoringActions';

function makePolygonWorkspace(): {
  workspace: AtlasWorkspace;
  map: MapDocument;
  submap: MapDocument;
  layer: MapLayer;
  polyObj: SpatialObject;
  polyFeat: MapFeature;
  pointObj: SpatialObject;
  pointFeat: MapFeature;
  items: RenderItem[];
} {
  const base = createEmptyAtlas('proj-atlas-r6');
  const map: MapDocument = {
    mapId: 'map-main',
    domainId: 'dom-1',
    frameId: 'frame-1',
    version: 0,
    title: 'Main Map',
    viewKind: 'region',
    submapLinks: [{ objectId: 'obj-point', mapId: 'map-sub' }],
  };
  const submap: MapDocument = {
    mapId: 'map-sub',
    domainId: 'dom-1',
    frameId: 'frame-1',
    version: 0,
    title: 'Submap',
    viewKind: 'region',
    submapLinks: [],
  };
  const layer: MapLayer = {
    layerId: 'layer-1',
    mapId: 'map-main',
    version: 0,
    title: 'Base Layer',
    order: 0,
    visible: true,
    locked: false,
  };
  const polyGeom: Geometry2 = {
    type: 'polygon',
    exterior: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ],
    holes: [],
  };
  const pointGeom: Geometry2 = { type: 'point', point: { x: 20, y: 30 } };
  const polyObj: SpatialObject = {
    objectId: 'obj-poly',
    version: 1,
    title: 'Region A',
    kind: 'region',
    domainId: 'dom-1',
    frameId: 'frame-1',
    geometry: polyGeom,
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
  };
  const pointObj: SpatialObject = {
    objectId: 'obj-point',
    version: 2,
    title: 'Landmark B',
    kind: 'landmark',
    domainId: 'dom-1',
    frameId: 'frame-1',
    geometry: pointGeom,
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
  };
  const polyFeat: MapFeature = {
    featureId: 'feat-poly',
    version: 0,
    mapId: 'map-main',
    layerId: 'layer-1',
    objectId: 'obj-poly',
    presentation: {},
  };
  const pointFeat: MapFeature = {
    featureId: 'feat-point',
    version: 0,
    mapId: 'map-main',
    layerId: 'layer-1',
    objectId: 'obj-point',
    presentation: {},
  };

  const workspace: AtlasWorkspace = {
    ...base,
    revision: 3,
    domains: {
      'dom-1': {
        domainId: 'dom-1',
        version: 0,
        title: 'Domain',
        geometryKind: 'plane',
        dimension: 2,
        capabilities: {
          read: true,
          write: true,
          compute: ['geometry', 'route', 'finite-route'],
          generate: ['geography'],
          render: ['plane', 'topology'],
        },
        ruleRefs: [],
      },
    },
    frames: {
      'frame-1': {
        frameId: 'frame-1',
        domainId: 'dom-1',
        version: 0,
        spaceKind: 'schematic',
        unit: null,
        precision: 'schematic',
      },
    },
    maps: { 'map-main': map, 'map-sub': submap },
    layers: { 'layer-1': layer },
    objects: { 'obj-poly': polyObj, 'obj-point': pointObj },
    features: { 'feat-poly': polyFeat, 'feat-point': pointFeat },
  };

  const items: RenderItem[] = [
    { feature: polyFeat, object: polyObj, geometry: polyGeom, editable: true, label: 'Region A' },
    {
      feature: pointFeat,
      object: pointObj,
      geometry: pointGeom,
      editable: true,
      label: 'Landmark B',
    },
  ];

  return { workspace, map, submap, layer, polyObj, polyFeat, pointObj, pointFeat, items };
}

function makeStubPort(): AtlasEditorPort {
  return {
    read: vi.fn(async () => createEmptyAtlas('proj-atlas-r6')),
    edit: vi.fn(async () => ({ status: 'unknown', operationId: 'op', reason: 'stub' })),
    undo: vi.fn(async () => ({ status: 'unknown', operationId: 'op', reason: 'stub' })),
    redo: vi.fn(async () => ({ status: 'unknown', operationId: 'op', reason: 'stub' })),
    reconcile: vi.fn(async () => ({ status: 'not-found' })),
    openSubmap: vi.fn(async () => {}),
  };
}

describe('Round 6 — Atlas geometry preview integrity & async flush race guards', () => {
  it('1(a) clearSubmittedPreviews removes only submitted featureIds and preserves unselected unsubmitted previews', () => {
    const fx = makePolygonWorkspace();
    const previewBase = { current: undefined as InputBase | undefined };
    const run = vi.fn(async (_deltas: AtlasDelta[], after?: () => void) => {
      after?.();
    });

    const { result } = renderHook(() =>
      useAtlasGeometryEditing({
        workspace: fx.workspace,
        map: fx.map,
        layer: fx.layer,
        items: fx.items,
        selectedFeature: fx.pointFeat,
        selectedObject: fx.pointObj,
        activeFloor: undefined,
        activeFrame: 'frame-1',
        viewMode: 'region',
        selection: ['feat-point'],
        intent: 'design_revision',
        readOnly: false,
        demoReadOnly: false,
        blocked: false,
        playbackLocked: false,
        editable: true,
        canDraw: true,
        hasCandidate: false,
        hasOnboardingDraft: false,
        undoTarget: undefined,
        redoTarget: undefined,
        actorId: 'author-1',
        port: makeStubPort(),
        previewBase,
        setCamera: vi.fn(),
        runWithOutcome: async (d, a) => {
          await run(d, a);
          return true;
        },
        run,
        onRestore: vi.fn(async () => {}),
        onInvalid: vi.fn(),
        m: atlasMessages['en-US'],
      }),
    );

    const movedPoint: Geometry2 = { type: 'point', point: { x: 25, y: 35 } };
    const movedPoly: Geometry2 = {
      type: 'polygon',
      exterior: [
        { x: 10, y: 10 },
        { x: 110, y: 10 },
        { x: 110, y: 110 },
        { x: 10, y: 110 },
      ],
      holes: [],
    };

    act(() => {
      result.current.changePreviews({ 'feat-point': movedPoint, 'feat-poly': movedPoly });
    });
    expect(Object.keys(result.current.previews).sort()).toEqual(['feat-point', 'feat-poly']);

    // Simulate arrow nudge on selected feat-point only -> must clear feat-point and KEEP feat-poly preview
    const canvasEl = document.createElement('canvas');
    act(() => {
      result.current.keyDown({
        key: 'ArrowRight',
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        target: canvasEl,
        preventDefault: vi.fn(),
      } as never);
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(result.current.previews['feat-point']).toBeUndefined();
    expect(result.current.previews['feat-poly']).toEqual(movedPoly);
    // previewBase should still track remaining obj-poly only
    expect(previewBase.current?.versions).toEqual([
      { collection: 'objects', id: 'obj-poly', version: 1 },
    ]);
  });

  it('1(b) applyVertex clears the committed feature preview on success while preserving unrelated previews', () => {
    const fx = makePolygonWorkspace();
    const previewBase = { current: undefined as InputBase | undefined };
    const run = vi.fn(async (_deltas: AtlasDelta[], after?: () => void) => {
      after?.();
    });

    const { result } = renderHook(() =>
      useAtlasGeometryEditing({
        workspace: fx.workspace,
        map: fx.map,
        layer: fx.layer,
        items: fx.items,
        selectedFeature: fx.polyFeat,
        selectedObject: fx.polyObj,
        activeFloor: undefined,
        activeFrame: 'frame-1',
        viewMode: 'region',
        selection: ['feat-poly'],
        intent: 'design_revision',
        readOnly: false,
        demoReadOnly: false,
        blocked: false,
        playbackLocked: false,
        editable: true,
        canDraw: true,
        hasCandidate: false,
        hasOnboardingDraft: false,
        undoTarget: undefined,
        redoTarget: undefined,
        actorId: 'author-1',
        port: makeStubPort(),
        previewBase,
        setCamera: vi.fn(),
        runWithOutcome: async (d, a) => {
          await run(d, a);
          return true;
        },
        run,
        onRestore: vi.fn(async () => {}),
        onInvalid: vi.fn(),
        m: atlasMessages['en-US'],
      }),
    );

    const movedPoly: Geometry2 = {
      type: 'polygon',
      exterior: [
        { x: 5, y: 5 },
        { x: 105, y: 5 },
        { x: 105, y: 105 },
        { x: 5, y: 105 },
      ],
      holes: [],
    };
    const movedPoint: Geometry2 = { type: 'point', point: { x: 40, y: 50 } };

    act(() => {
      result.current.changePreviews({ 'feat-poly': movedPoly, 'feat-point': movedPoint });
      result.current.setCoordinate({ x: '12', y: '15' });
      result.current.setVertex({ ring: '0', index: '0' });
    });

    act(() => {
      result.current.applyVertex();
    });

    expect(run).toHaveBeenCalledTimes(1);
    const submittedDelta = run.mock.calls[0]![0][0]!;
    expect(submittedDelta).toMatchObject({ op: 'put', collection: 'objects', id: 'obj-poly' });
    // Committed feature preview is cleared; unrelated feature preview stays intact
    expect(result.current.previews['feat-poly']).toBeUndefined();
    expect(result.current.previews['feat-point']).toEqual(movedPoint);
  });

  it('1(c) changePreviews incrementally records CAS baseline versions for features added in sequential drags', () => {
    const fx = makePolygonWorkspace();
    const previewBase = { current: undefined as InputBase | undefined };

    const { result, rerender } = renderHook(
      ({ ws }: { ws: AtlasWorkspace }) =>
        useAtlasGeometryEditing({
          workspace: ws,
          map: fx.map,
          layer: fx.layer,
          items: fx.items,
          selectedFeature: fx.polyFeat,
          selectedObject: fx.polyObj,
          activeFloor: undefined,
          activeFrame: 'frame-1',
          viewMode: 'region',
          selection: ['feat-poly'],
          intent: 'design_revision',
          readOnly: false,
          demoReadOnly: false,
          blocked: false,
          playbackLocked: false,
          editable: true,
          canDraw: true,
          hasCandidate: false,
          hasOnboardingDraft: false,
          undoTarget: undefined,
          redoTarget: undefined,
          actorId: 'author-1',
          port: makeStubPort(),
          previewBase,
          setCamera: vi.fn(),
          runWithOutcome: vi.fn(async () => true),
          run: vi.fn(async () => {}),
          onRestore: vi.fn(async () => {}),
          onInvalid: vi.fn(),
          m: atlasMessages['en-US'],
        }),
      { initialProps: { ws: fx.workspace } },
    );

    const movedPoly: Geometry2 = {
      type: 'polygon',
      exterior: [
        { x: 1, y: 1 },
        { x: 101, y: 1 },
        { x: 101, y: 101 },
        { x: 1, y: 101 },
      ],
      holes: [],
    };
    const movedPoint: Geometry2 = { type: 'point', point: { x: 25, y: 35 } };

    // Drag 1: feat-poly enters previews first
    act(() => {
      result.current.changePreviews({ 'feat-poly': movedPoly });
    });
    expect(previewBase.current).toEqual({
      revision: 3,
      versions: [{ collection: 'objects', id: 'obj-poly', version: 1 }],
    });

    // Drag 2: feat-point sequentially enters previews while feat-poly is still unsubmitted
    act(() => {
      result.current.changePreviews({ 'feat-poly': movedPoly, 'feat-point': movedPoint });
    });
    expect(previewBase.current).toEqual({
      revision: 3,
      versions: [
        { collection: 'objects', id: 'obj-poly', version: 1 },
        { collection: 'objects', id: 'obj-point', version: 2 },
      ],
    });

    // CAS conflict check: bumping obj-point version detects staleness even with same revision
    const conflictedWs: AtlasWorkspace = {
      ...fx.workspace,
      objects: {
        ...fx.workspace.objects,
        'obj-point': { ...fx.pointObj, version: 3 },
      },
    };
    expect(isBaseChanged(previewBase.current, conflictedWs)).toBe(true);
    rerender({ ws: conflictedWs });
    expect(result.current.geometryStale).toBe(true);
  });

  it('2(a) & 2(b) switchMap returns Promise<boolean>, openSubmap awaits flush & uses latest revision, and initializeWithKind preserves createdLayerId', async () => {
    const fx = makePolygonWorkspace();
    const port = makeStubPort();
    const setMapId = vi.fn();
    const setFloorId = vi.fn();
    const setLayerId = vi.fn();
    const setPanel = vi.fn();
    let latestRevision = fx.workspace.revision;

    let sessionPending = false;
    let resolveFlush!: (ok: boolean) => void;
    const flushUnsubmittedBeforeLeave = vi.fn(() => {
      // Must NEVER be invoked while an enclosing session.edit (`run`) is still pending
      expect(sessionPending).toBe(false);
      return new Promise<boolean>((resolve) => {
        resolveFlush = resolve;
      });
    });

    const run = vi.fn(async (_deltas: AtlasDelta[], after?: () => void) => {
      sessionPending = true;
      try {
        after?.();
      } finally {
        sessionPending = false;
      }
    });

    const { result } = renderHook(() =>
      useAtlasAuthoringActions({
        projectId: 'proj-atlas-r6',
        workspace: fx.workspace,
        effectiveWorkspace: fx.workspace,
        momentProjection: undefined,
        map: fx.map,
        mapId: 'map-main',
        floorId: '',
        layers: [fx.layer],
        layer: fx.layer,
        activeFrame: 'frame-1',
        activeFloor: undefined,
        items: fx.items,
        mapConnections: [],
        selectedObject: fx.pointObj,
        multi: false,
        blocked: false,
        playbackLocked: false,
        hasCandidate: false,
        onboardingDraft: null,
        setOnboardingDraft: vi.fn(),
        detectedBook: { places: [], chaptersScanned: 0, sources: [] },
        resolvedLocale: 'en-US',
        locale: 'en-US',
        viewport: { width: 800, height: 600 },
        hasUnsubmittedGeometry: true,
        flushUnsubmittedBeforeLeave,
        resetUnsavedGeometry: vi.fn(),
        resetCornerAlignState: vi.fn(),
        getCurrentInputSnapshot: () => 'snap-1',
        getLatestRevision: () => latestRevision,
        setMapId,
        setFloorId,
        setLayerId,
        setPanel,
        setSelection: vi.fn(),
        setSelectedConnectionId: vi.fn(),
        setInspectorOpen: vi.fn(),
        setLayoutMenuOpen: vi.fn(),
        setActiveRouteResult: vi.fn(),
        setCamera: vi.fn(),
        choose: vi.fn(),
        selectObjectById: vi.fn(),
        run,
        onNavigate: async (invoke) => {
          await invoke(new AbortController().signal);
        },
        port,
        m: atlasMessages['en-US'],
      }),
    );

    // 1. Trigger openSubmap while flush is pending -> must NOT switch panel or navigate early
    let openPromise!: Promise<boolean>;
    act(() => {
      openPromise = result.current.openSubmap('map-sub');
    });
    expect(flushUnsubmittedBeforeLeave).toHaveBeenCalledTimes(1);
    expect(setPanel).not.toHaveBeenCalled();
    expect(port.openSubmap).not.toHaveBeenCalled();

    // Flush succeeds and advances workspace revision from 3 -> 4
    latestRevision = 4;
    await act(async () => {
      resolveFlush(true);
      await expect(openPromise).resolves.toBe(true);
    });
    expect(setMapId).toHaveBeenCalledWith('map-sub');
    expect(setPanel).toHaveBeenCalledWith('map');
    expect(port.openSubmap).toHaveBeenCalledWith(
      'map-sub',
      { projectId: 'proj-atlas-r6', revision: 4 },
      expect.any(AbortSignal),
    );

    // 2. If flush fails, openSubmap resolves false and does NOT touch panel or port.openSubmap
    setPanel.mockClear();
    vi.mocked(port.openSubmap!).mockClear();
    act(() => {
      openPromise = result.current.openSubmap('map-sub');
    });
    await act(async () => {
      resolveFlush(false);
      await expect(openPromise).resolves.toBe(false);
    });
    expect(setPanel).not.toHaveBeenCalled();
    expect(port.openSubmap).not.toHaveBeenCalled();

    // 3. initializeWithKind defers async switchMap until after `run` settles (pending=false) and preserves createdLayerId
    setLayerId.mockClear();
    flushUnsubmittedBeforeLeave.mockClear();
    await act(async () => {
      result.current.initializeWithKind('region');
      await Promise.resolve();
    });
    expect(flushUnsubmittedBeforeLeave).toHaveBeenCalledTimes(1);
    // Layer must not be prematurely set before flush finishes
    expect(setLayerId).not.toHaveBeenCalled();

    await act(async () => {
      resolveFlush(true);
      await Promise.resolve();
    });
    expect(setLayerId).toHaveBeenCalledTimes(1);
    expect(setLayerId.mock.calls[0]![0]).toBeTruthy();
    expect(setLayerId.mock.calls[0]![0]).not.toBe('');

    // 4. submitNewMap defers async switchMap until after `run` settles (pending=false) and switches cleanly
    setMapId.mockClear();
    flushUnsubmittedBeforeLeave.mockClear();
    act(() => {
      result.current.setNewMap('New Island');
    });
    await act(async () => {
      result.current.submitNewMap();
      await Promise.resolve();
    });
    expect(flushUnsubmittedBeforeLeave).toHaveBeenCalledTimes(1);
    expect(setMapId).not.toHaveBeenCalled();
    await act(async () => {
      resolveFlush(true);
      await Promise.resolve();
    });
    expect(setMapId).toHaveBeenCalledTimes(1);
  });

  it('2(c) hole tool uses previews[id] geometry and deduplicates same-ID put deltas during flush', async () => {
    const fx = makePolygonWorkspace();
    const previewBase = { current: undefined as InputBase | undefined };
    const submittedBatches: AtlasDelta[][] = [];
    const runWithOutcome = vi.fn(async (deltas: AtlasDelta[], after?: () => void) => {
      submittedBatches.push(deltas);
      after?.();
      return true;
    });

    const { result } = renderHook(() =>
      useAtlasGeometryEditing({
        workspace: fx.workspace,
        map: fx.map,
        layer: fx.layer,
        items: fx.items,
        selectedFeature: fx.polyFeat,
        selectedObject: fx.polyObj,
        activeFloor: undefined,
        activeFrame: 'frame-1',
        viewMode: 'region',
        selection: ['feat-poly'],
        intent: 'design_revision',
        readOnly: false,
        demoReadOnly: false,
        blocked: false,
        playbackLocked: false,
        editable: true,
        canDraw: true,
        hasCandidate: false,
        hasOnboardingDraft: false,
        undoTarget: undefined,
        redoTarget: undefined,
        actorId: 'author-1',
        port: makeStubPort(),
        previewBase,
        setCamera: vi.fn(),
        runWithOutcome,
        run: async (d, a) => {
          await runWithOutcome(d, a);
        },
        onRestore: vi.fn(async () => {}),
        onInvalid: vi.fn(),
        m: atlasMessages['en-US'],
      }),
    );

    const movedPoly: Geometry2 = {
      type: 'polygon',
      exterior: [
        { x: 50, y: 50 },
        { x: 150, y: 50 },
        { x: 150, y: 150 },
        { x: 50, y: 150 },
      ],
      holes: [],
    };
    const movedPoint: Geometry2 = { type: 'point', point: { x: 90, y: 95 } };
    const holeRing = [
      { x: 70, y: 70 },
      { x: 120, y: 70 },
      { x: 120, y: 120 },
      { x: 70, y: 120 },
    ];

    act(() => {
      result.current.changePreviews({ 'feat-poly': movedPoly, 'feat-point': movedPoint });
      result.current.setTool('hole');
      result.current.setDrawing(holeRing);
    });

    await act(async () => {
      const ok = await result.current.flushUnsubmittedBeforeLeave();
      expect(ok).toBe(true);
    });

    expect(submittedBatches).toHaveLength(1);
    const deltas = submittedBatches[0]!;
    // Must emit exactly one delta per target entity (no duplicate put for objects:obj-poly)
    const polyDeltas = deltas.filter(
      (d) => d.op === 'put' && d.collection === 'objects' && d.id === 'obj-poly',
    );
    const pointDeltas = deltas.filter(
      (d) => d.op === 'put' && d.collection === 'objects' && d.id === 'obj-point',
    );
    expect(polyDeltas).toHaveLength(1);
    expect(pointDeltas).toHaveLength(1);

    // The single obj-poly delta must combine movedPoly exterior AND the new hole
    const committedPoly = (
      polyDeltas[0] as Extract<AtlasDelta, { op: 'put'; collection: 'objects' }>
    ).value;
    expect(committedPoly.geometry).toEqual({
      type: 'polygon',
      exterior: movedPoly.exterior,
      holes: [holeRing],
    });
    expect(result.current.previews).toEqual({});
    expect(result.current.drawing).toEqual([]);
  });
});
