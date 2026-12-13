import type { FluentIconName } from '../../../shared/components/fluent';
import type { TranslateVars } from '../../../shared/i18n/useI18n';
import type {
  AtlasWorkspace,
  CommandReceipt,
  SpatialObject,
  VersionPrecondition,
} from '@closure/shared-contracts/atlas';
import { ownValue } from '@closure/shared-contracts/atlas';
import type { AtlasRouteResult } from '../AtlasInspectorDrawer';
import type { EditorTool } from '../editorModel';
import type { AtlasOverlayVisibility } from '../paintAtlas';
import type { AtlasFilePort } from '../ports';

export type AtlasFloor = AtlasWorkspace['floors'][string];
export type AtlasTranslateFn = (key: string, vars?: TranslateVars) => string;

export interface InputBase {
  revision: number;
  versions: VersionPrecondition[];
}

export interface ImagePointInput {
  pixelX: string;
  pixelY: string;
  planeX: string;
  planeY: string;
}

export interface ImageMappingDraft {
  base: {
    revision: number;
    mapVersion: number;
    assetId: string;
    assetVersion: number;
    digest: string;
    frameId: string;
    floorId?: string;
    sourceToken: number;
  };
  mode: 'keep' | 'remap';
  points: [ImagePointInput, ImagePointInput, ImagePointInput];
}

export interface AtlasProjectedMetricConfig {
  tableId: string;
  metricColumn: string;
  metricLabel?: string;
}

export interface AtlasGenerationInput {
  width: string;
  height: string;
  cellSize: string;
  originX: string;
  originY: string;
  waterLevel: string;
  settlementCount: string;
  riverCount: string;
  regionCount: string;
  idPrefix: string;
  minX: string;
  minY: string;
  maxX: string;
  maxY: string;
}

export interface AtlasConstraintInput {
  cellX: string;
  cellY: string;
  min: string;
  max: string;
  minX: string;
  minY: string;
  maxX: string;
  maxY: string;
  objectId: string;
  fromObjectId: string;
  toObjectId: string;
  description: string;
}

export const INITIAL_GENERATION_INPUT: AtlasGenerationInput = {
  width: '32',
  height: '32',
  cellSize: '1',
  originX: '0',
  originY: '0',
  waterLevel: '0.35',
  settlementCount: '6',
  riverCount: '3',
  regionCount: '3',
  idPrefix: 'geography',
  minX: '0',
  minY: '0',
  maxX: '32',
  maxY: '32',
};

export const INITIAL_CONSTRAINT_INPUT: AtlasConstraintInput = {
  cellX: '0',
  cellY: '0',
  min: '0',
  max: '1',
  minX: '0',
  minY: '0',
  maxX: '1',
  maxY: '1',
  objectId: '',
  fromObjectId: '',
  toObjectId: '',
  description: '',
};

export const emptyImagePoints = (): ImageMappingDraft['points'] => [
  { pixelX: '', pixelY: '', planeX: '', planeY: '' },
  { pixelX: '', pixelY: '', planeX: '', planeY: '' },
  { pixelX: '', pixelY: '', planeX: '', planeY: '' },
];

export const newId = () => crypto.randomUUID();

export const pretty = (value: unknown) => JSON.stringify(value, null, 2);

export const TOPOLOGY_TOOLS: readonly EditorTool[] = [
  'select',
  'pan',
  'point',
  'polyline',
  'polygon',
  'label',
];

export const TOOL_ICONS: Record<EditorTool, FluentIconName> = {
  select: 'selectAll',
  pan: 'openFolder',
  point: 'pin',
  polyline: 'link',
  polygon: 'tab',
  hole: 'cut',
  vertex: 'edit',
  terrain: 'dataUsage',
  label: 'quote',
  stroke: 'sparkle',
};

export const OBJECT_KIND_ICONS: Partial<Record<SpatialObject['kind'], FluentIconName>> = {
  settlement: 'home',
  building: 'library',
  room: 'tab',
  region: 'folder',
  road: 'link',
  river: 'dataUsage',
  water: 'cloud',
  terrain: 'image',
  landmark: 'pin',
};

export const INACTIVE_FILE_PORT: AtlasFilePort = {
  saveArchive: async () => ({ status: 'cancelled' }),
  savePng: async () => ({ status: 'cancelled' }),
  openArchive: async () => ({ status: 'cancelled' }),
  chooseBaseImage: async () => ({ status: 'cancelled' }),
  readPreviewImage: async () => {
    throw new Error('Atlas file port inactive');
  },
  readManagedImage: async () => {
    throw new Error('Atlas file port inactive');
  },
  discardPreview: async () => {},
};

export const DEFAULT_OVERLAYS: Required<AtlasOverlayVisibility> = {
  pawns: true,
  rivalThreat: true,
  battleDamage: true,
  factionTerritory: true,
  unitFootprint: true,
  systemMetrics: true,
  fogLayer: true,
};

export function isBaseChanged(
  base: InputBase | undefined,
  workspace: AtlasWorkspace | undefined,
): boolean {
  return Boolean(
    base &&
      workspace &&
      (base.revision !== workspace.revision ||
        base.versions.some(
          (guard) =>
            (ownValue(workspace[guard.collection] as Record<string, { version: number }>, guard.id)
              ?.version ?? null) !== guard.version,
        )),
  );
}

export function advanceOwnedBase(
  base: InputBase,
  next: AtlasWorkspace,
  result: CommandReceipt,
): InputBase {
  if (base.revision !== result.baseRevision || next.revision !== result.revision) return base;
  const matches = base.versions.every((guard) => {
    const actual =
      ownValue(next[guard.collection] as Record<string, { version: number }>, guard.id)?.version ??
      null;
    const changed = result.changes.find(
      (entry) => entry.collection === guard.collection && entry.id === guard.id,
    );
    return changed
      ? changed.beforeVersion === guard.version && changed.afterVersion === actual
      : actual === guard.version;
  });
  return matches
    ? {
        revision: next.revision,
        versions: base.versions.map((guard) => ({
          ...guard,
          version:
            ownValue(next[guard.collection] as Record<string, { version: number }>, guard.id)
              ?.version ?? null,
        })),
      }
    : base;
}

export function advanceUntouchedBase(
  base: InputBase,
  next: AtlasWorkspace,
  result: CommandReceipt,
): InputBase {
  return base.revision === result.baseRevision &&
    next.revision === result.revision &&
    base.versions.every(
      (guard) =>
        (ownValue(next[guard.collection] as Record<string, { version: number }>, guard.id)
          ?.version ?? null) === guard.version,
    )
    ? { ...base, revision: next.revision }
    : base;
}

export function parseNumberInput(
  value: string,
  min = -Infinity,
  max = Infinity,
  integer = false,
): number {
  const n = Number(value);
  if (
    !value.trim() ||
    !Number.isFinite(n) ||
    n < min ||
    n > max ||
    (integer && !Number.isInteger(n))
  ) {
    throw new Error('Invalid generation parameter');
  }
  return n;
}

/** Deterministic local BFS shortest path over non-blocked connections for instant Shift+click route highlight. */
export function computeInstantRoute(
  workspace: AtlasWorkspace,
  fromObjectId: string,
  toObjectId: string,
  blockedIds: ReadonlySet<string>,
): AtlasRouteResult | null {
  if (fromObjectId === toObjectId) return null;
  const adj = new Map<string, Array<{ nextId: string; connectionId: string }>>();
  for (const conn of Object.values(workspace.connections)) {
    if (conn.destination.kind !== 'object') continue;
    if (blockedIds.has(conn.connectionId)) continue;
    const from = conn.from.objectId;
    const to = conn.destination.objectId;
    const listF = adj.get(from) ?? [];
    listF.push({ nextId: to, connectionId: conn.connectionId });
    adj.set(from, listF);
    if (conn.direction === 'bidirectional') {
      const listT = adj.get(to) ?? [];
      listT.push({ nextId: from, connectionId: conn.connectionId });
      adj.set(to, listT);
    }
  }

  const visited = new Set<string>([fromObjectId]);
  const parent = new Map<string, { prevId: string; connectionId: string }>();
  const queue: string[] = [fromObjectId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur === toObjectId) {
      const objectIds: string[] = [toObjectId];
      const connectionIds: string[] = [];
      let cursor = toObjectId;
      while (cursor !== fromObjectId) {
        const step = parent.get(cursor);
        if (!step) break;
        connectionIds.unshift(step.connectionId);
        objectIds.unshift(step.prevId);
        cursor = step.prevId;
      }
      const fromTitle = ownValue(workspace.objects, fromObjectId)?.title ?? fromObjectId;
      const toTitle = ownValue(workspace.objects, toObjectId)?.title ?? toObjectId;
      return {
        objectIds,
        connectionIds,
        label: `${fromTitle} → ${toTitle}`,
      };
    }
    const edges = (adj.get(cur) ?? []).sort((a, b) => a.nextId.localeCompare(b.nextId));
    for (const edge of edges) {
      if (visited.has(edge.nextId)) continue;
      visited.add(edge.nextId);
      parent.set(edge.nextId, { prevId: cur, connectionId: edge.connectionId });
      queue.push(edge.nextId);
    }
  }
  return null;
}
