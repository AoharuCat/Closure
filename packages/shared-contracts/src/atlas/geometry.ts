import type {
  BaseImagePlacementV1,
  Bounds2,
  Camera2,
  Diagnostic,
  EvaluationStatus,
  Geometry2,
  Point2,
  ReferenceFrame,
  SpatialObject,
} from './types';

const EPS = 1e-9;
const MAX_COORDINATE = 1e9;
const MAX_VERTICES = 2048;
export type Polygon2 = Extract<Geometry2, { type: 'polygon' }>;
export type Terrain2 = Extract<Geometry2, { type: 'terrain' }>;
export interface PlaneScope {
  domainId: string;
  frameId?: string;
  floorId?: string;
}
export interface GeometryTransform {
  translation?: Point2;
  rotation?: number;
  scale?: number;
  origin?: Point2;
}
export interface AtlasDecodedImageSize {
  width: number;
  height: number;
}
export interface AtlasImageControlPoint {
  pixel: Point2;
  plane: Point2;
}

export function isFiniteAtlasImagePlane(
  plane: Pick<BaseImagePlacementV1, 'origin' | 'xAxis' | 'yAxis'>,
): boolean {
  if (
    ![plane.origin, plane.xAxis, plane.yAxis].every(
      (p) => Number.isFinite(p.x) && Number.isFinite(p.y),
    )
  )
    return false;
  const determinant = plane.xAxis.x * plane.yAxis.y - plane.xAxis.y * plane.yAxis.x;
  return (
    Number.isFinite(determinant) &&
    determinant !== 0 &&
    Number.isFinite(plane.origin.x + plane.xAxis.x + plane.yAxis.x) &&
    Number.isFinite(plane.origin.y + plane.xAxis.y + plane.yAxis.y) &&
    Number.isFinite(plane.origin.x + plane.xAxis.x) &&
    Number.isFinite(plane.origin.y + plane.xAxis.y) &&
    Number.isFinite(plane.origin.x + plane.yAxis.x) &&
    Number.isFinite(plane.origin.y + plane.yAxis.y)
  );
}
function assertImageSize(size: AtlasDecodedImageSize): void {
  if (
    !Number.isSafeInteger(size.width) ||
    size.width <= 0 ||
    !Number.isSafeInteger(size.height) ||
    size.height <= 0
  ) {
    throw new RangeError('Image dimensions must be positive safe integers from the decoded image.');
  }
}
/** Pixel-to-plane conversion only; no metric qualification or parent transform is inferred. */
export function atlasImagePixelToPlane(
  placement: BaseImagePlacementV1,
  pixel: Point2,
  actual: AtlasDecodedImageSize,
): Point2 {
  assertImageSize(actual);
  if (!isFiniteAtlasImagePlane(placement) || !Number.isFinite(pixel.x) || !Number.isFinite(pixel.y))
    throw new RangeError('Invalid image placement or pixel.');
  const u = pixel.x / actual.width,
    v = pixel.y / actual.height;
  const result = {
    x: placement.origin.x + u * placement.xAxis.x + v * placement.yAxis.x,
    y: placement.origin.y + u * placement.xAxis.y + v * placement.yAxis.y,
  };
  if (!Number.isFinite(result.x) || !Number.isFinite(result.y))
    throw new RangeError('Image placement overflows the plane.');
  return result;
}
export function retainNormalizedAtlasImagePlacement(
  old: BaseImagePlacementV1,
): BaseImagePlacementV1 {
  if (!isFiniteAtlasImagePlane(old))
    throw new RangeError('Image placement is unresolved or degenerate.');
  return structuredClone(old);
}
export function remapAtlasImageControlPoints(
  frame: { frameId: string; floorId?: string },
  actual: AtlasDecodedImageSize,
  points: readonly [AtlasImageControlPoint, AtlasImageControlPoint, AtlasImageControlPoint],
): BaseImagePlacementV1 {
  assertImageSize(actual);
  if (
    points.length !== 3 ||
    points.some(
      (p) =>
        !Number.isFinite(p.pixel.x) ||
        !Number.isFinite(p.pixel.y) ||
        p.pixel.x < 0 ||
        p.pixel.x > actual.width ||
        p.pixel.y < 0 ||
        p.pixel.y > actual.height ||
        !Number.isFinite(p.plane.x) ||
        !Number.isFinite(p.plane.y),
    )
  )
    throw new RangeError('Three finite in-image control points are required.');
  const [p0, p1, p2] = points;
  const du1 = p1.pixel.x - p0.pixel.x,
    dv1 = p1.pixel.y - p0.pixel.y;
  const du2 = p2.pixel.x - p0.pixel.x,
    dv2 = p2.pixel.y - p0.pixel.y;
  const determinant = du1 * dv2 - dv1 * du2;
  if (!Number.isFinite(determinant) || determinant === 0)
    throw new RangeError('Image control points are collinear.');
  const dx1 = p1.plane.x - p0.plane.x,
    dy1 = p1.plane.y - p0.plane.y;
  const dx2 = p2.plane.x - p0.plane.x,
    dy2 = p2.plane.y - p0.plane.y;
  const perU = {
    x: (dx1 * dv2 - dx2 * dv1) / determinant,
    y: (dy1 * dv2 - dy2 * dv1) / determinant,
  };
  const perV = {
    x: (du1 * dx2 - du2 * dx1) / determinant,
    y: (du1 * dy2 - du2 * dy1) / determinant,
  };
  const placement: BaseImagePlacementV1 = {
    schemaVersion: 1,
    frameId: frame.frameId,
    ...(frame.floorId === undefined ? {} : { floorId: frame.floorId }),
    origin: {
      x: p0.plane.x - p0.pixel.x * perU.x - p0.pixel.y * perV.x,
      y: p0.plane.y - p0.pixel.x * perU.y - p0.pixel.y * perV.y,
    },
    xAxis: { x: actual.width * perU.x, y: actual.width * perU.y },
    yAxis: { x: actual.height * perV.x, y: actual.height * perV.y },
  };
  if (!isFiniteAtlasImagePlane(placement))
    throw new RangeError('Image control points produce a degenerate or overflowing plane.');
  return placement;
}
const diagnostic = (code: string, message: string): Diagnostic => ({ code, message });
const samePoint = (a: Point2, b: Point2) => a.x === b.x && a.y === b.y;
export const finitePoint = (p: Point2): boolean =>
  !!p &&
  Number.isFinite(p.x) &&
  Number.isFinite(p.y) &&
  Math.abs(p.x) <= MAX_COORDINATE &&
  Math.abs(p.y) <= MAX_COORDINATE;
function vertices(ring: readonly Point2[]): readonly Point2[] {
  return ring.length > 1 && samePoint(ring[0]!, ring[ring.length - 1]!) ? ring.slice(0, -1) : ring;
}
function cross(a: Point2, b: Point2, c: Point2): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}
export function pointSegmentDistance(p: Point2, a: Point2, b: Point2): number {
  const dx = b.x - a.x,
    dy = b.y - a.y;
  const squared = dx * dx + dy * dy;
  const t =
    squared === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / squared));
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
}
function onSegment(p: Point2, a: Point2, b: Point2): boolean {
  return pointSegmentDistance(p, a, b) <= EPS;
}
export function segmentsIntersect(a: Point2, b: Point2, c: Point2, d: Point2): boolean {
  const abC = cross(a, b, c),
    abD = cross(a, b, d),
    cdA = cross(c, d, a),
    cdB = cross(c, d, b);
  if (
    ((abC > 0 && abD < 0) || (abC < 0 && abD > 0)) &&
    ((cdA > 0 && cdB < 0) || (cdA < 0 && cdB > 0))
  )
    return true;
  return onSegment(a, c, d) || onSegment(b, c, d) || onSegment(c, a, b) || onSegment(d, a, b);
}
/** Boundary is distinguished so a hole never becomes filled by parity ambiguity. */
export function classifyPointInRing(
  point: Point2,
  ring: readonly Point2[],
): 'inside' | 'outside' | 'boundary' {
  const pts = vertices(ring);
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[j]!,
      b = pts[i]!;
    if (onSegment(point, a, b)) return 'boundary';
    if (
      a.y > point.y !== b.y > point.y &&
      point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x
    )
      inside = !inside;
  }
  return inside ? 'inside' : 'outside';
}
export function pointInPolygon(point: Point2, polygon: Polygon2): boolean {
  const outer = classifyPointInRing(point, polygon.exterior);
  if (outer === 'outside') return false;
  for (const hole of polygon.holes) if (classifyPointInRing(point, hole) === 'inside') return false;
  return true;
}
function ringEdges(ring: readonly Point2[]): [Point2, Point2][] {
  const pts = vertices(ring);
  return pts.map((p, i) => [p, pts[(i + 1) % pts.length]!] as [Point2, Point2]);
}
function ringsIntersect(a: readonly Point2[], b: readonly Point2[]): boolean {
  return ringEdges(a).some(([p, q]) =>
    ringEdges(b).some(([r, s]) => segmentsIntersect(p, q, r, s)),
  );
}
function validateRing(ring: readonly Point2[]): Diagnostic[] {
  const pts = vertices(ring);
  if (pts.length < 3 || pts.some((p) => !finitePoint(p)))
    return [diagnostic('invalid-ring', 'A ring needs at least three finite bounded vertices.')];
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!,
      b = pts[(i + 1) % pts.length]!;
    if (samePoint(a, b))
      return [diagnostic('duplicate-vertex', 'A ring contains a zero-length edge.')];
    area += (a.x - pts[0]!.x) * (b.y - pts[0]!.y) - (b.x - pts[0]!.x) * (a.y - pts[0]!.y);
  }
  if (Math.abs(area) <= EPS)
    return [diagnostic('zero-area', 'A polygon ring must have nonzero area.')];
  const edges = ringEdges(pts);
  for (let i = 0; i < edges.length; i++) {
    const [a, b] = edges[i]!;
    for (let j = i + 1; j < edges.length; j++) {
      if (j === i + 1 || (i === 0 && j === edges.length - 1)) continue;
      const [c, d] = edges[j]!;
      if (segmentsIntersect(a, b, c, d))
        return [diagnostic('self-intersection', 'A ring intersects itself.')];
    }
    const c = pts[(i + 2) % pts.length]!;
    if (Math.abs(cross(a, b, c)) <= EPS && onSegment(c, a, b))
      return [diagnostic('folded-edge', 'Adjacent ring edges overlap.')];
  }
  return [];
}
export function validateGeometry(geometry: Geometry2): Diagnostic[] {
  if (geometry.type === 'point')
    return finitePoint(geometry.point)
      ? []
      : [diagnostic('invalid-point', 'Point is not finite or exceeds the local coordinate bound.')];
  if (geometry.type === 'terrain') {
    const n = geometry.width * geometry.height;
    if (
      !Number.isInteger(geometry.width) ||
      !Number.isInteger(geometry.height) ||
      geometry.width < 2 ||
      geometry.height < 2 ||
      n > 16384 ||
      geometry.values.length !== n ||
      !finitePoint(geometry.origin) ||
      !Number.isFinite(geometry.cellSize) ||
      geometry.cellSize <= 0 ||
      geometry.values.some((v) => !Number.isFinite(v) || v < 0 || v > 1) ||
      (geometry.waterLevel !== undefined &&
        (!Number.isFinite(geometry.waterLevel) ||
          geometry.waterLevel < 0 ||
          geometry.waterLevel > 1))
    )
      return [
        diagnostic(
          'invalid-terrain',
          'Terrain dimensions, height values or cell size are invalid.',
        ),
      ];
    return finitePoint({
      x: geometry.origin.x + geometry.width * geometry.cellSize,
      y: geometry.origin.y + geometry.height * geometry.cellSize,
    })
      ? []
      : [diagnostic('terrain-bounds', 'Terrain extent exceeds local coordinate bounds.')];
  }
  if (geometry.type === 'polyline') {
    if (
      geometry.points.length < 2 ||
      geometry.points.length > MAX_VERTICES ||
      geometry.points.some((p) => !finitePoint(p))
    )
      return [diagnostic('invalid-polyline', 'Polyline needs 2–2048 finite bounded vertices.')];
    return geometry.points.every((p, i) => i === 0 || !samePoint(p, geometry.points[i - 1]!))
      ? []
      : [diagnostic('duplicate-vertex', 'Polyline contains a zero-length segment.')];
  }
  const rings = [geometry.exterior, ...geometry.holes];
  if (rings.reduce((n, r) => n + r.length, 0) > MAX_VERTICES || geometry.holes.length > 128)
    return [diagnostic('geometry-budget', 'Polygon exceeds the finite vertex/hole budget.')];
  const errors = rings.flatMap(validateRing);
  if (errors.length) return errors;
  for (let i = 0; i < geometry.holes.length; i++) {
    const hole = geometry.holes[i]!;
    if (
      classifyPointInRing(hole[0]!, geometry.exterior) !== 'inside' ||
      ringsIntersect(hole, geometry.exterior)
    )
      return [
        diagnostic(
          'invalid-hole',
          'A hole must lie strictly inside its exterior without touching it.',
        ),
      ];
    for (let j = 0; j < i; j++) {
      const other = geometry.holes[j]!;
      if (
        ringsIntersect(hole, other) ||
        classifyPointInRing(hole[0]!, other) !== 'outside' ||
        classifyPointInRing(other[0]!, hole) !== 'outside'
      )
        return [diagnostic('overlapping-holes', 'Holes must not overlap, touch or nest.')];
    }
  }
  return [];
}
function requireCamera(camera: Camera2): void {
  if (
    ![camera.x, camera.y, camera.zoom, camera.rotation].every(Number.isFinite) ||
    camera.zoom <= 0
  )
    throw new RangeError('Camera requires finite translation/rotation and positive zoom.');
}
/** Camera x/y are screen translation; rotation is radians. No domain data is mutated. */
export function worldToScreen(point: Point2, camera: Camera2): Point2 {
  requireCamera(camera);
  const c = Math.cos(camera.rotation),
    s = Math.sin(camera.rotation);
  return {
    x: camera.x + camera.zoom * (point.x * c - point.y * s),
    y: camera.y + camera.zoom * (point.x * s + point.y * c),
  };
}
export function screenToWorld(point: Point2, camera: Camera2): Point2 {
  requireCamera(camera);
  const x = (point.x - camera.x) / camera.zoom,
    y = (point.y - camera.y) / camera.zoom;
  const c = Math.cos(camera.rotation),
    s = Math.sin(camera.rotation);
  return { x: x * c + y * s, y: -x * s + y * c };
}
export function geometryBounds(geometry: Geometry2): Bounds2 {
  let points: Point2[];
  if (geometry.type === 'point') points = [geometry.point];
  else if (geometry.type === 'terrain')
    points = [
      geometry.origin,
      {
        x: geometry.origin.x + geometry.width * geometry.cellSize,
        y: geometry.origin.y + geometry.height * geometry.cellSize,
      },
    ];
  else points = geometry.type === 'polyline' ? geometry.points : geometry.exterior;
  return points.reduce<Bounds2>(
    (b, p) => ({
      minX: Math.min(b.minX, p.x),
      minY: Math.min(b.minY, p.y),
      maxX: Math.max(b.maxX, p.x),
      maxY: Math.max(b.maxY, p.y),
    }),
    { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity },
  );
}
export function hitTestGeometry(point: Point2, geometry: Geometry2, tolerance = 0): boolean {
  if (
    !finitePoint(point) ||
    !Number.isFinite(tolerance) ||
    tolerance < 0 ||
    validateGeometry(geometry).length
  )
    return false;
  if (geometry.type === 'point')
    return Math.hypot(point.x - geometry.point.x, point.y - geometry.point.y) <= tolerance;
  if (geometry.type === 'terrain') {
    const b = geometryBounds(geometry);
    return point.x >= b.minX && point.x <= b.maxX && point.y >= b.minY && point.y <= b.maxY;
  }
  if (geometry.type === 'polyline')
    return geometry.points
      .slice(1)
      .some((p, i) => pointSegmentDistance(point, geometry.points[i]!, p) <= tolerance);
  return (
    pointInPolygon(point, geometry) ||
    [geometry.exterior, ...geometry.holes].some((r) =>
      ringEdges(r).some(([a, b]) => pointSegmentDistance(point, a, b) <= tolerance),
    )
  );
}
export function samePlane(a: PlaneScope, b: PlaneScope): boolean {
  return a.domainId === b.domainId && a.frameId === b.frameId && a.floorId === b.floorId;
}
export function hitTestObject(
  screenPoint: Point2,
  object: SpatialObject,
  camera: Camera2,
  scope: PlaneScope,
  tolerancePixels = 6,
): boolean {
  if (!samePlane(object, scope) || !object.geometry) return false;
  return hitTestGeometry(
    screenToWorld(screenPoint, camera),
    object.geometry,
    tolerancePixels / camera.zoom,
  );
}
export function transformGeometry(geometry: Geometry2, transform: GeometryTransform): Geometry2 {
  if (geometry.type === 'terrain')
    throw new RangeError(
      'Terrain rotation/scaling requires explicit grid resampling; use its terrain brush or translateTerrain.',
    );
  const {
    translation = { x: 0, y: 0 },
    rotation = 0,
    scale = 1,
    origin = { x: 0, y: 0 },
  } = transform;
  if (
    !finitePoint(translation) ||
    !finitePoint(origin) ||
    !Number.isFinite(rotation) ||
    !Number.isFinite(scale) ||
    scale <= 0
  )
    throw new RangeError('Invalid geometry transform.');
  const c = Math.cos(rotation),
    s = Math.sin(rotation);
  const point = (p: Point2): Point2 => {
    const x = (p.x - origin.x) * scale,
      y = (p.y - origin.y) * scale;
    return {
      x: x * c - y * s + origin.x + translation.x,
      y: x * s + y * c + origin.y + translation.y,
    };
  };
  const result: Geometry2 =
    geometry.type === 'point'
      ? { ...geometry, point: point(geometry.point) }
      : geometry.type === 'polyline'
        ? { ...geometry, points: geometry.points.map(point) }
        : {
            ...geometry,
            exterior: geometry.exterior.map(point),
            holes: geometry.holes.map((h) => h.map(point)),
          };
  if (validateGeometry(result).length)
    throw new RangeError('Transformed geometry is invalid or outside finite bounds.');
  return result;
}
export function translateTerrain(geometry: Terrain2, offset: Point2): Terrain2 {
  const result = {
    ...geometry,
    origin: { x: geometry.origin.x + offset.x, y: geometry.origin.y + offset.y },
    values: [...geometry.values],
  };
  if (validateGeometry(result).length) throw new RangeError('Invalid terrain translation.');
  return result;
}
const LENGTH_UNITS: Record<string, number> = { mm: 0.001, cm: 0.01, m: 1, km: 1000 };
export interface MeasurementResult {
  status: EvaluationStatus;
  canvasDistance?: number;
  distance?: { value: number; unit: string };
  diagnostics: Diagnostic[];
}
export function measureDistance(a: Point2, b: Point2, frame: ReferenceFrame): MeasurementResult {
  if (!finitePoint(a) || !finitePoint(b))
    return {
      status: 'conflict',
      diagnostics: [diagnostic('invalid-point', 'Cannot measure invalid coordinates.')],
    };
  const canvasDistance = Math.hypot(a.x - b.x, a.y - b.y);
  if (
    frame.spaceKind !== 'metric' ||
    frame.unit === null ||
    !Object.hasOwn(LENGTH_UNITS, frame.unit) ||
    frame.trajectoryRef
  )
    return {
      status: 'unknown',
      canvasDistance,
      diagnostics: [
        diagnostic(
          'unknown-scale',
          'Canvas distance has no verified physical calibration in this static frame.',
        ),
      ],
    };
  return {
    status: 'satisfied',
    canvasDistance,
    distance: { value: canvasDistance, unit: frame.unit },
    diagnostics: [],
  };
}
export interface LineOfSightRequest {
  from: Point2;
  to: Point2;
  scope: PlaneScope;
  blockers: SpatialObject[];
  coverageComplete: boolean;
  planarCoverageDeclared: boolean;
}
export interface LineOfSightResult {
  status: EvaluationStatus;
  visible: 'true' | 'false' | 'unknown';
  blockerIds: string[];
  diagnostics: Diagnostic[];
}
/** Only caller-declared opaque 2D obstacles are considered. No lighting, height or hearing model. */
export function queryLineOfSight(request: LineOfSightRequest): LineOfSightResult {
  if (!request.planarCoverageDeclared)
    return {
      status: 'unsupported',
      visible: 'unknown',
      blockerIds: [],
      diagnostics: [
        diagnostic(
          'los-coverage',
          'Opaque outlines/openings and planar applicability must be explicitly declared.',
        ),
      ],
    };
  if (!finitePoint(request.from) || !finitePoint(request.to))
    return {
      status: 'conflict',
      visible: 'unknown',
      blockerIds: [],
      diagnostics: [diagnostic('invalid-point', 'Invalid sight endpoints.')],
    };
  let unknown = !request.coverageComplete;
  const blockerIds: string[] = [];
  for (const object of request.blockers) {
    if (!samePlane(object, request.scope)) continue;
    const g = object.geometry;
    if (!g || validateGeometry(g).length || g.type === 'terrain' || g.type === 'point') {
      unknown = true;
      continue;
    }
    const edges =
      g.type === 'polyline'
        ? g.points.slice(1).map((p, i) => [g.points[i]!, p] as [Point2, Point2])
        : [g.exterior, ...g.holes].flatMap(ringEdges);
    if (
      (g.type === 'polygon' &&
        (pointInPolygon(request.from, g) || pointInPolygon(request.to, g))) ||
      edges.some(([a, b]) => segmentsIntersect(request.from, request.to, a, b))
    )
      blockerIds.push(object.objectId);
  }
  if (blockerIds.length)
    return { status: 'satisfied', visible: 'false', blockerIds, diagnostics: [] };
  return {
    status: unknown ? 'unknown' : 'satisfied',
    visible: unknown ? 'unknown' : 'true',
    blockerIds,
    diagnostics: unknown
      ? [
          diagnostic(
            'los-incomplete',
            'Unspecified obstacles or incomplete coverage prevent a clear-sight proof.',
          ),
        ]
      : [],
  };
}

/** Versioned invalidation fingerprint; this is derived metadata, never an authorization token. */
export function terrainFingerprint(terrain: Terrain2): string {
  const text = JSON.stringify([
    terrain.width,
    terrain.height,
    terrain.origin.x,
    terrain.origin.y,
    terrain.cellSize,
    terrain.waterLevel ?? null,
    terrain.values,
  ]);
  const hashes = [2166136261, 2246822519, 3266489917, 668265263];
  for (let i = 0; i < text.length; i++)
    for (let j = 0; j < hashes.length; j++)
      hashes[j] = Math.imul(hashes[j]! ^ (text.charCodeAt(i) + j), 16777619) >>> 0;
  return 'terrain-v1:' + hashes.map((h) => h.toString(16).padStart(8, '0')).join('');
}
