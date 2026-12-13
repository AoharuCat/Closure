import { describe, expect, it } from 'vitest';
import {
  applyAtlasCommand,
  atlasImagePixelToPlane,
  createEmptyAtlas,
  isBaseImagePlacement,
  isFiniteAtlasImagePlane,
  makeAtlasCommand,
  measureDistance,
  readAtlasDocument,
  remapAtlasImageControlPoints,
  retainNormalizedAtlasImagePlacement,
  serializeAtlasDocument,
  undoAtlasCommand,
  validateAtlasWorkspace,
  type AtlasImageControlPoint,
  type AtlasWorkspace,
  type BaseImagePlacementV1,
} from '../src/atlas/index';

// Pure shared-data fixtures: no actual image decode, Main permission or native adoption proof.
function placement(): BaseImagePlacementV1 {
  return {
    schemaVersion: 1,
    frameId: 'image-frame',
    floorId: 'ground',
    origin: { x: 10, y: 20 },
    xAxis: { x: 200, y: 40 },
    yAxis: { x: -20, y: 100 },
  };
}
function workspace(): AtlasWorkspace {
  const w = createEmptyAtlas('placement-project');
  w.domains.plane = {
    domainId: 'plane',
    version: 0,
    title: 'Plane',
    geometryKind: 'plane',
    dimension: 2,
    capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
    ruleRefs: [],
  };
  w.frames['image-frame'] = {
    frameId: 'image-frame',
    version: 0,
    domainId: 'plane',
    spaceKind: 'image-pixels',
    unit: null,
    precision: 'uncalibrated',
  };
  w.floors.ground = {
    floorId: 'ground',
    version: 0,
    title: 'Ground',
    domainId: 'plane',
    frameId: 'image-frame',
    order: 0,
  };
  w.assets.image = {
    assetId: 'image',
    version: 0,
    relativePath: 'assets/image.png',
    mediaType: 'image/png',
    contentDigest: 'a'.repeat(64),
    byteSize: 10,
    origin: 'pure schema fixture, no image-byte proof',
  };
  w.maps.map = {
    mapId: 'map',
    version: 0,
    title: 'Map',
    domainId: 'plane',
    viewKind: 'floor',
    frameId: 'image-frame',
    floorId: 'ground',
    submapLinks: [],
    baseImageRef: 'image',
    baseImagePlacement: placement(),
  };
  w.objects.marker = {
    objectId: 'marker',
    version: 0,
    title: 'Marker',
    kind: 'landmark',
    domainId: 'plane',
    frameId: 'image-frame',
    floorId: 'ground',
    geometry: { type: 'point', point: { x: 30, y: 40 } },
    sourceRefs: [],
    adoption: 'adopted',
  };
  return w;
}
function withHistory(): AtlasWorkspace {
  const w = workspace();
  w.revision = 1;
  const before = structuredClone(w.maps.map),
    after = structuredClone(w.maps.map);
  after.version = 1;
  after.baseImagePlacement!.origin.x = 12;
  w.maps.map = after;
  w.history.push({
    historyId: 'placement-edit',
    operationId: 'placement-edit',
    revision: 1,
    actor: { id: 'author', kind: 'author' },
    intent: 'design_revision',
    deltas: [{ collection: 'maps', id: 'map', before, after: structuredClone(after) }],
  });
  return w;
}

describe('Atlas image placement', () => {
  it('keeps legacy image maps readable without inventing placement or scale', () => {
    const w = workspace();
    delete w.maps.map.baseImagePlacement;
    const raw = serializeAtlasDocument(w),
      read = readAtlasDocument(raw, w.projectId);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error('Expected readable legacy map.');
    expect(read.workspace.maps.map.baseImagePlacement).toBeUndefined();
    expect(isBaseImagePlacement(read.workspace.maps.map.baseImagePlacement)).toBe(false);
    expect(read.workspace.frames).toEqual(w.frames);
    expect(
      measureDistance({ x: 0, y: 0 }, { x: 10, y: 0 }, read.workspace.frames['image-frame']).status,
    ).toBe('unknown');
  });

  it('maps normalized image corners to the same explicit quadrilateral after a size change', () => {
    const old = placement(),
      retained = retainNormalizedAtlasImagePlacement(old);
    const corners = [
      { x: 10, y: 20 },
      { x: 210, y: 60 },
      { x: -10, y: 120 },
      { x: 190, y: 160 },
    ];
    for (const size of [
      { width: 100, height: 50 },
      { width: 400, height: 300 },
    ]) {
      const pixels = [
        { x: 0, y: 0 },
        { x: size.width, y: 0 },
        { x: 0, y: size.height },
        { x: size.width, y: size.height },
      ];
      expect(pixels.map((pixel) => atlasImagePixelToPlane(retained, pixel, size))).toEqual(corners);
    }
    expect(retained).toEqual(old);
    expect(retained).not.toBe(old);
    retained.origin.x++;
    expect(old.origin.x).toBe(10);
  });

  it('solves fractional control point clicks in the exact frame and floor plane', () => {
    const actual = { width: 40, height: 20 };
    const points: [AtlasImageControlPoint, AtlasImageControlPoint, AtlasImageControlPoint] = [
      { pixel: { x: 0.25, y: 0.5 }, plane: { x: 3.25, y: 8.5 } },
      { pixel: { x: 20.25, y: 0.5 }, plane: { x: 43.25, y: 28.5 } },
      { pixel: { x: 0.25, y: 10.5 }, plane: { x: -6.75, y: 38.5 } },
    ];
    const source = structuredClone(points);
    const mapped = remapAtlasImageControlPoints(
      { frameId: 'image-frame', floorId: 'ground' },
      actual,
      points,
    );
    expect(mapped).toEqual({
      schemaVersion: 1,
      frameId: 'image-frame',
      floorId: 'ground',
      origin: { x: 3.25, y: 6.75 },
      xAxis: { x: 80, y: 40 },
      yAxis: { x: -20, y: 60 },
    });
    for (const point of points)
      expect(atlasImagePixelToPlane(mapped, point.pixel, actual)).toEqual(point.plane);
    expect(points).toEqual(source);
  });

  it('refuses invalid control points and degenerate or overflowing remaps', () => {
    const actual = { width: 100, height: 50 };
    const valid: [AtlasImageControlPoint, AtlasImageControlPoint, AtlasImageControlPoint] = [
      { pixel: { x: 0, y: 0 }, plane: { x: 0, y: 0 } },
      { pixel: { x: 100, y: 0 }, plane: { x: 10, y: 0 } },
      { pixel: { x: 0, y: 50 }, plane: { x: 0, y: 10 } },
    ];
    for (const change of [
      (p: typeof valid) => {
        p[0].pixel.x = -0.25;
      },
      (p: typeof valid) => {
        p[0].pixel.y = 50.25;
      },
      (p: typeof valid) => {
        p[1].pixel.x = Number.NaN;
      },
      (p: typeof valid) => {
        p[2].plane.x = Number.POSITIVE_INFINITY;
      },
      (p: typeof valid) => {
        p[2].pixel = { x: 50, y: 0 };
      },
      (p: typeof valid) => {
        p[2].plane = { x: 20, y: 0 };
      },
      (p: typeof valid) => {
        p[1].plane.x = 1e308;
        p[2].plane.y = 1e308;
      },
    ]) {
      const points = structuredClone(valid);
      change(points);
      expect(() =>
        remapAtlasImageControlPoints({ frameId: 'image-frame' }, actual, points),
      ).toThrow(RangeError);
    }
  });

  it('requires positive safe integer decoded dimensions and finite pixels', () => {
    for (const size of [
      { width: 0, height: 1 },
      { width: -1, height: 1 },
      { width: 1.5, height: 1 },
      { width: 1, height: Infinity },
      { width: Number.MAX_SAFE_INTEGER + 1, height: 1 },
    ]) {
      expect(() => atlasImagePixelToPlane(placement(), { x: 0, y: 0 }, size)).toThrow(RangeError);
      expect(() =>
        remapAtlasImageControlPoints({ frameId: 'image-frame' }, size, [
          { pixel: { x: 0, y: 0 }, plane: { x: 0, y: 0 } },
          { pixel: { x: 1, y: 0 }, plane: { x: 1, y: 0 } },
          { pixel: { x: 0, y: 1 }, plane: { x: 0, y: 1 } },
        ]),
      ).toThrow(RangeError);
    }
    expect(() =>
      atlasImagePixelToPlane(placement(), { x: Infinity, y: 0 }, { width: 100, height: 50 }),
    ).toThrow(RangeError);
  });

  it('rejects invalid placement shapes nonfinite corners and zero determinants', () => {
    expect(isBaseImagePlacement({ ...placement(), schemaVersion: 2 })).toBe(false);
    expect(isBaseImagePlacement({ ...placement(), frameId: '' })).toBe(false);
    expect(isBaseImagePlacement({ ...placement(), floorId: null })).toBe(false);
    for (const plane of [
      { ...placement(), xAxis: { x: 0, y: 0 } },
      { ...placement(), xAxis: { x: 20, y: 40 }, yAxis: { x: 10, y: 20 } },
      { ...placement(), origin: { x: Infinity, y: 0 } },
      {
        ...placement(),
        origin: { x: 1e308, y: 0 },
        xAxis: { x: 1e308, y: 0 },
        yAxis: { x: 0, y: 1 },
      },
    ]) {
      expect(isFiniteAtlasImagePlane(plane)).toBe(false);
      expect(isBaseImagePlacement(plane)).toBe(false);
      expect(() => retainNormalizedAtlasImagePlacement(plane)).toThrow(RangeError);
    }
  });

  it('requires the current map asset frame domain and floor to match actual records', () => {
    for (const change of [
      (w: AtlasWorkspace) => {
        delete w.assets.image;
      },
      (w: AtlasWorkspace) => {
        delete w.maps.map.baseImageRef;
      },
      (w: AtlasWorkspace) => {
        delete w.frames['image-frame'];
      },
      (w: AtlasWorkspace) => {
        delete w.maps.map.frameId;
      },
      (w: AtlasWorkspace) => {
        w.maps.map.baseImagePlacement!.frameId = 'other';
      },
      (w: AtlasWorkspace) => {
        w.frames['image-frame'].domainId = 'other';
      },
      (w: AtlasWorkspace) => {
        delete w.floors.ground;
      },
      (w: AtlasWorkspace) => {
        w.floors.ground.frameId = 'other';
      },
      (w: AtlasWorkspace) => {
        w.floors.ground.domainId = 'other';
      },
      (w: AtlasWorkspace) => {
        delete w.maps.map.baseImagePlacement!.floorId;
      },
    ]) {
      const w = workspace();
      change(w);
      expect(validateAtlasWorkspace(w).length).toBeGreaterThan(0);
    }
  });

  it('accepts explicit floor and floorless planes without inventing a parent transform', () => {
    const w = workspace();
    w.frames.parent = {
      ...w.frames['image-frame'],
      frameId: 'parent',
      spaceKind: 'metric',
      unit: 'm',
      precision: 'declared',
    };
    w.frames['image-frame'].parentFrameId = 'parent';
    w.frames['image-frame'].transform = {
      schemaVersion: 1,
      translation: ['1000', '2000', '0'],
      rotation: ['0', '0', '0'],
      scale: ['10', '10', '1'],
    };
    expect(validateAtlasWorkspace(w)).toEqual([]);
    expect(
      atlasImagePixelToPlane(
        w.maps.map.baseImagePlacement!,
        { x: 0, y: 0 },
        { width: 100, height: 50 },
      ),
    ).toEqual({ x: 10, y: 20 });
    delete w.maps.map.floorId;
    delete w.maps.map.baseImagePlacement!.floorId;
    w.maps.map.viewKind = 'region';
    expect(validateAtlasWorkspace(w)).toEqual([]);
    w.maps.map.baseImagePlacement!.floorId = 'ground';
    expect(validateAtlasWorkspace(w).some((d) => d.path === 'maps.map.baseImagePlacement')).toBe(
      true,
    );
  });

  it('round trips current and historical image placements through the real document codec', () => {
    const w = withHistory(),
      raw = serializeAtlasDocument(w),
      read = readAtlasDocument(raw, w.projectId);
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') throw new Error('Expected a valid placement document.');
    expect(read.workspace).toEqual(w);
    expect(serializeAtlasDocument(read.workspace)).toBe(raw);
  });

  it('rejects malformed historical placement bodies without resolving them against current records', () => {
    for (const side of ['before', 'after'] as const) {
      const w = withHistory();
      const body = w.history[0].deltas[0][side] as AtlasWorkspace['maps'][string];
      body.baseImagePlacement!.xAxis = { x: 0, y: 0 };
      expect(
        validateAtlasWorkspace(w).some(
          (d) => d.path === `history.deltas.${side}.baseImagePlacement`,
        ),
      ).toBe(true);
    }
    const w = withHistory();
    const old = w.history[0].deltas[0].before as AtlasWorkspace['maps'][string];
    old.frameId = 'retired-frame';
    old.floorId = 'retired-floor';
    old.baseImageRef = 'retired-image';
    old.baseImagePlacement!.frameId = 'retired-frame';
    old.baseImagePlacement!.floorId = 'retired-floor';
    expect(validateAtlasWorkspace(w)).toEqual([]);
    old.baseImagePlacement!.floorId = 'different-floor';
    expect(
      validateAtlasWorkspace(w).some((d) => d.path === 'history.deltas.before.baseImagePlacement'),
    ).toBe(true);
  });

  it('keeps image mapping separate from physical scale and authored geometry', () => {
    const w = workspace(),
      before = structuredClone(w);
    const map = w.maps.map,
      frame = w.frames['image-frame'];
    map.baseImagePlacement = retainNormalizedAtlasImagePlacement(map.baseImagePlacement!);
    const start = atlasImagePixelToPlane(
      map.baseImagePlacement,
      { x: 0, y: 0 },
      { width: 200, height: 100 },
    );
    const end = atlasImagePixelToPlane(
      map.baseImagePlacement,
      { x: 200, y: 0 },
      { width: 200, height: 100 },
    );
    expect(measureDistance(start, end, frame).status).toBe('unknown');
    expect(w.objects).toEqual(before.objects);
    expect(w.frames).toEqual(before.frames);
    expect(w.floors).toEqual(before.floors);
  });

  it('supports existing selective map undo with placement and untouched geometry intact', () => {
    const w = workspace();
    const changed = {
      ...w.maps.map,
      baseImagePlacement: { ...placement(), origin: { x: 90, y: 80 } },
    };
    const result = applyAtlasCommand(
      w,
      makeAtlasCommand(
        w,
        {
          projectId: w.projectId,
          operationId: 'move-image',
          actor: { id: 'author', kind: 'author' },
        },
        [{ op: 'put', collection: 'maps', id: 'map', value: changed }],
      ),
    );
    expect(result.receipt.status).toBe('applied');
    const undone = undoAtlasCommand(result.workspace, 'move-image', {
      projectId: w.projectId,
      operationId: 'undo-image',
      baseRevision: result.workspace.revision,
      actor: { id: 'author', kind: 'author' },
    });
    expect(undone.receipt.status).toBe('applied');
    expect(undone.workspace.maps.map.baseImagePlacement).toEqual(w.maps.map.baseImagePlacement);
    expect(undone.workspace.objects).toEqual(w.objects);
    expect(undone.workspace.frames).toEqual(w.frames);
    expect(readAtlasDocument(serializeAtlasDocument(undone.workspace)).status).toBe('ok');
  });
});
