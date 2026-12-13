import type {
  AtlasCommand,
  AtlasDelta,
  AtlasWorkspace,
  Geometry2,
  MapDocument,
  MapFeature,
  MapLayer,
  Point2,
  SpatialObject,
} from '@closure/shared-contracts/atlas';
import { ownValue } from '@closure/shared-contracts/atlas';
import type { BookDetectedPlace } from '../AtlasOnboardingGuide';
import {
  extractGeometryAnchor,
  geometryDeltas,
  parseDrawingPoints,
  parseGeometry,
  type EditorTool,
  type RenderItem,
} from '../editorModel';
import {
  computeEdgePlacementPositions,
  computeTopologyLayout,
  type TopologyLayoutAlgorithm,
  type TopologyLayoutEdge,
  type TopologyLayoutNode,
} from '../topologyLayout';
import type { AtlasMessages } from '../messages';
import { newId, pretty } from './atlasEditorTypes';

export interface BuildDrawingDeltasParams {
  workspace: AtlasWorkspace | undefined;
  map: MapDocument | undefined;
  layer: MapLayer | undefined;
  canDraw: boolean;
  tool: EditorTool;
  drawing: readonly Point2[];
  drawingInput: string | undefined;
  selectedObject: SpatialObject | undefined;
  selectedFeature: MapFeature | undefined;
  previews?: Record<string, Geometry2>;
  editable: boolean;
  activeFloor: string | undefined;
  activeFrame: string | undefined;
  viewMode: 'region' | 'topology' | 'floor';
  text: string;
  intent: AtlasCommand['intent'];
  m: AtlasMessages;
}

export function buildDrawingDeltas({
  workspace,
  map,
  layer,
  canDraw,
  tool,
  drawing,
  drawingInput,
  selectedObject,
  selectedFeature,
  previews,
  editable,
  activeFloor,
  activeFrame,
  viewMode,
  text,
  intent,
  m,
}: BuildDrawingDeltasParams): AtlasDelta[] | null {
  if (
    !workspace ||
    !map ||
    !layer ||
    !canDraw ||
    !['point', 'polyline', 'polygon', 'hole', 'label', 'stroke'].includes(tool)
  ) {
    return null;
  }
  try {
    const parsedPoints = parseDrawingPoints(drawingInput ?? pretty(drawing));
    if (!parsedPoints.length) return null;
    if (tool === 'hole') {
      if (!selectedObject || !selectedFeature || !editable) {
        return null;
      }
      const baseGeometry =
        (previews ? ownValue(previews, selectedFeature.featureId) : undefined) ??
        selectedObject.geometry;
      if (!baseGeometry || baseGeometry.type !== 'polygon') {
        return null;
      }
      const geometry = parseGeometry(
        pretty({ ...baseGeometry, holes: [...baseGeometry.holes, parsedPoints] }),
      );
      return geometryDeltas(workspace, { [selectedFeature.featureId]: geometry });
    }
    const geometry = parseGeometry(
      pretty(
        tool === 'point' || tool === 'label'
          ? { type: 'point', point: parsedPoints[0] }
          : tool === 'polygon'
            ? { type: 'polygon', exterior: parsedPoints, holes: [] }
            : { type: 'polyline', points: parsedPoints },
      ),
    );
    const featureId = newId();
    if (tool === 'label' || tool === 'stroke') {
      const feature: MapFeature = {
        featureId,
        mapId: map.mapId,
        layerId: layer.layerId,
        version: 0,
        ...(activeFloor ? { floorId: activeFloor } : {}),
        presentation: { geometry, label: text },
        annotation: text || m.annotations,
      };
      return [{ op: 'put', collection: 'features', id: featureId, value: feature }];
    }
    const objectId = newId();
    const object: SpatialObject = {
      objectId,
      version: 0,
      title: text.trim() || m.tool[tool],
      kind:
        tool === 'point'
          ? viewMode === 'topology'
            ? 'building'
            : 'landmark'
          : tool === 'polygon'
            ? 'region'
            : 'road',
      domainId: map.domainId,
      ...(activeFrame ? { frameId: activeFrame } : {}),
      ...(activeFloor ? { floorId: activeFloor } : {}),
      geometry,
      sourceRefs: [],
      adoption: intent === 'design_revision' ? 'adopted' : intent,
      authored: true,
    };
    const feature: MapFeature = {
      featureId,
      version: 0,
      mapId: map.mapId,
      layerId: layer.layerId,
      objectId,
      presentation: {},
    };
    return [
      { op: 'put', collection: 'objects', id: objectId, value: object },
      { op: 'put', collection: 'features', id: featureId, value: feature },
    ];
  } catch {
    return null;
  }
}

export function buildAutoLayoutPlan(
  workspace: AtlasWorkspace,
  items: readonly RenderItem[],
  mapConnections: AtlasWorkspace['connections'][string][],
  algorithm: TopologyLayoutAlgorithm,
): { deltas: AtlasDelta[]; positions: Record<string, Point2> } | null {
  const degree = new Map<string, number>();
  const layoutEdges: TopologyLayoutEdge[] = [];
  for (const conn of mapConnections) {
    if (conn.destination.kind !== 'object') continue;
    layoutEdges.push({
      connectionId: conn.connectionId,
      fromObjectId: conn.from.objectId,
      toObjectId: conn.destination.objectId,
    });
    degree.set(conn.from.objectId, (degree.get(conn.from.objectId) ?? 0) + 1);
    degree.set(conn.destination.objectId, (degree.get(conn.destination.objectId) ?? 0) + 1);
  }

  const layoutNodes: TopologyLayoutNode[] = items
    .filter((item) => item.object && item.editable && item.geometry.type === 'point')
    .map((item) => ({
      objectId: item.object!.objectId,
      title: item.object!.title,
      kind: item.object!.kind,
      parentObjectId: item.object!.parentObjectId,
      floorId: item.object!.floorId,
      degree: degree.get(item.object!.objectId) ?? 0,
      currentPosition: item.geometry.type === 'point' ? item.geometry.point : undefined,
    }));
  if (layoutNodes.length === 0) return null;

  const positions = computeTopologyLayout(layoutNodes, layoutEdges, algorithm);
  const deltas: AtlasDelta[] = [];
  for (const node of layoutNodes) {
    const obj = ownValue(workspace.objects, node.objectId);
    const pos = positions[node.objectId];
    if (!obj || !pos) continue;
    deltas.push({
      op: 'put',
      collection: 'objects',
      id: obj.objectId,
      value: { ...obj, geometry: { type: 'point', point: pos }, authored: true },
    });
  }
  return { deltas, positions };
}

export function buildPlaceBookPlacesPlan(
  items: readonly RenderItem[],
  map: MapDocument,
  layer: MapLayer,
  activeFrame: string | undefined,
  activeFloor: string | undefined,
  places: readonly BookDetectedPlace[],
): { deltas: AtlasDelta[]; firstFeatureId: string | undefined } {
  const existingPositions = items
    .map((item) => extractGeometryAnchor(item.geometry))
    .filter((pt): pt is Point2 => Boolean(pt));
  const coords = computeEdgePlacementPositions(existingPositions, places.length);
  const deltas: AtlasDelta[] = [];
  let firstFeatureId: string | undefined;
  places.forEach((place, idx) => {
    const objectId = newId();
    const featureId = newId();
    if (!firstFeatureId) firstFeatureId = featureId;
    const pos = coords[idx] ?? { x: idx * 200, y: 0 };
    const object: SpatialObject = {
      objectId,
      version: 0,
      title: place.title,
      kind: place.kind,
      domainId: map.domainId,
      ...(activeFrame ? { frameId: activeFrame } : {}),
      ...(activeFloor ? { floorId: activeFloor } : {}),
      ...(place.locationId ? { locationId: place.locationId } : {}),
      geometry: { type: 'point', point: pos },
      sourceRefs: [],
      adoption: 'adopted',
      authored: true,
    };
    const feature: MapFeature = {
      featureId,
      version: 0,
      mapId: map.mapId,
      layerId: layer.layerId,
      objectId,
      presentation: { position: pos },
    };
    deltas.push(
      { op: 'put', collection: 'objects', id: objectId, value: object },
      { op: 'put', collection: 'features', id: featureId, value: feature },
    );
  });
  return { deltas, firstFeatureId };
}

export function buildInitializeWorkspacePlan(
  viewKind: MapDocument['viewKind'],
  mapTitle: string,
  domainTitle: string,
  layerTitle: string,
): { deltas: AtlasDelta[]; createdMapId: string; createdLayerId: string } {
  const domainId = newId();
  const frameId = newId();
  const createdMapId = newId();
  const createdLayerId = newId();
  const deltas: AtlasDelta[] = [
    {
      op: 'put',
      collection: 'domains',
      id: domainId,
      value: {
        domainId,
        version: 0,
        title: domainTitle,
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
    {
      op: 'put',
      collection: 'frames',
      id: frameId,
      value: {
        frameId,
        domainId,
        version: 0,
        spaceKind: 'schematic',
        unit: null,
        precision: 'schematic',
      },
    },
    {
      op: 'put',
      collection: 'maps',
      id: createdMapId,
      value: {
        mapId: createdMapId,
        domainId,
        frameId,
        version: 0,
        title: mapTitle,
        viewKind,
        submapLinks: [],
      },
    },
    {
      op: 'put',
      collection: 'layers',
      id: createdLayerId,
      value: {
        layerId: createdLayerId,
        mapId: createdMapId,
        version: 0,
        title: layerTitle,
        order: 0,
        visible: true,
        locked: false,
      },
    },
  ];
  return { deltas, createdMapId, createdLayerId };
}
