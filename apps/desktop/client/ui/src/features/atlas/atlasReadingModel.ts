import type { AtlasWorkspace, ReadPage } from '@closure/shared-contracts/atlas';
import type { AtlasSelectedRead } from '@closure/shared-contracts/contracts/atlas-workspace';
import type { RenderItem } from './editorModel';
import type { AtlasReadingPort } from './ports';

export const readingCollections = [
  'maps',
  'layers',
  'floors',
  'frames',
  'features',
  'objects',
  'connections',
] as const;
export type ReadingCollection = (typeof readingCollections)[number];
export type ReadingPages = { [K in ReadingCollection]?: ReadPage<AtlasWorkspace[K][string]> };
export const READING_PAGE_LIMIT = 100;

export function assertSelected(actual: AtlasSelectedRead, expected: AtlasSelectedRead) {
  if (
    actual.selectionId !== expected.selectionId ||
    actual.contextRevision !== expected.contextRevision
  )
    throw new Error('atlas:selected-response-replaced');
}

export async function readInitialPages(
  port: AtlasReadingPort,
  selected: AtlasSelectedRead,
  signal: AbortSignal,
): Promise<ReadingPages> {
  const read = async <K extends ReadingCollection>(collection: K) => {
    const result = await port.readQualified(
      selected.selectionId,
      collection,
      { limit: READING_PAGE_LIMIT },
      signal,
    );
    assertSelected(result.selected, selected);
    return result.page;
  };
  const [maps, layers, floors, frames, features, objects, connections] = await Promise.all([
    read('maps'),
    read('layers'),
    read('floors'),
    read('frames'),
    read('features'),
    read('objects'),
    read('connections'),
  ]);
  return { maps, layers, floors, frames, features, objects, connections };
}

/** Only returned qualified entities participate. Belief fields never enter this
 * model, and no raw author workspace is accepted as an argument. */
export function qualifiedCanvasItems(
  pages: ReadingPages,
  mapId: string,
  floorId?: string,
): RenderItem[] {
  const map = pages.maps?.items.find((value) => value.mapId === mapId);
  if (!map) return [];
  const floor = floorId || map.floorId;
  const frame = floor
    ? (pages.floors?.items.find((value) => value.floorId === floor)?.frameId ?? map.frameId)
    : map.frameId;
  return (pages.features?.items ?? []).flatMap((feature) => {
    const layer = pages.layers?.items.find((value) => value.layerId === feature.layerId);
    if (
      feature.mapId !== mapId ||
      !layer ||
      layer.mapId !== mapId ||
      !layer.visible ||
      feature.presentation.hidden
    )
      return [];
    const object = feature.objectId
      ? pages.objects?.items.find((value) => value.objectId === feature.objectId)
      : undefined;
    if (feature.objectId && !object) return [];
    if (
      object &&
      (object.domainId !== map.domainId ||
        object.floorId !== floor ||
        (frame &&
          (object.frameId ??
            pages.floors?.items.find((value) => value.floorId === object.floorId)?.frameId) !==
            frame))
    )
      return [];
    if (!object && (feature.floorId ?? map.floorId) !== floor) return [];
    const geometry =
      object?.geometry ??
      feature.presentation.geometry ??
      (feature.presentation.position
        ? { type: 'point' as const, point: feature.presentation.position }
        : undefined);
    return geometry
      ? [
          {
            feature,
            object,
            geometry,
            editable: false,
            label: feature.presentation.label ?? object?.title ?? feature.annotation,
          },
        ]
      : [];
  });
}
