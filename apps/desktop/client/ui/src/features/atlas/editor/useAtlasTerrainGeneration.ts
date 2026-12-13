import { useCallback, useMemo, useState } from 'react';
import type {
  AtlasWorkspace,
  GenerationConstraint,
  GenerationRequest,
  MapDocument,
  MapLayer,
  SpatialObject,
} from '@closure/shared-contracts/atlas';
import { GEOGRAPHY_GENERATOR_VERSION, ownValue } from '@closure/shared-contracts/atlas';
import { getAtlasGenrePreset, type AtlasGenrePreset } from '@closure/shared-contracts';
import { normalizeProjectPathForCompare } from '../../../shared/store/projectRunBusy';
import { storage } from '../../../shared/store/storage';
import type { EditorGenerationRequest } from '../ports';
import {
  INITIAL_CONSTRAINT_INPUT,
  INITIAL_GENERATION_INPUT,
  newId,
  parseNumberInput,
  type AtlasConstraintInput,
  type AtlasGenerationInput,
} from './atlasEditorTypes';

export interface UseAtlasTerrainGenerationParams {
  projectId: string;
  projectPath: string;
  workspace: AtlasWorkspace | undefined;
  map: MapDocument | undefined;
  layer: MapLayer | undefined;
  activeFrame: string | undefined;
  activeFloor: string | undefined;
  selectedObject: SpatialObject | undefined;
  blocked: boolean;
  hasUnsubmittedGeometry: boolean;
  hasCandidate: boolean;
  onGenerate: (request: EditorGenerationRequest) => Promise<void>;
  onInvalid: () => void;
}

export function useAtlasTerrainGeneration({
  projectId,
  projectPath,
  workspace,
  map,
  layer,
  activeFrame,
  activeFloor,
  selectedObject,
  blocked,
  hasUnsubmittedGeometry,
  hasCandidate,
  onGenerate,
  onInvalid,
}: UseAtlasTerrainGenerationParams) {
  const [genPopoverOpen, setGenPopoverOpen] = useState(false);
  const [genParamsOpen, setGenParamsOpen] = useState(false);
  const [seed, setSeed] = useState('Closure');
  const [template, setTemplate] = useState<GenerationRequest['template']>();

  const atlasGenreStorageKey = useMemo(() => {
    const norm = projectPath ? normalizeProjectPathForCompare(projectPath) : projectId;
    return norm ? `wave10.atlasGenrePreset:${norm}` : '';
  }, [projectPath, projectId]);

  const [genrePresetOpen, setGenrePresetOpen] = useState(false);
  const [activeGenrePresetId, setActiveGenrePresetId] = useState<string | null>(() =>
    atlasGenreStorageKey ? storage.get<string | null>(atlasGenreStorageKey, null) : null,
  );
  const activeGenrePreset = useMemo(
    () => (activeGenrePresetId ? (getAtlasGenrePreset(activeGenrePresetId) ?? null) : null),
    [activeGenrePresetId],
  );
  const handleApplyGenrePreset = useCallback(
    (preset: AtlasGenrePreset) => {
      setActiveGenrePresetId(preset.presetId);
      if (atlasGenreStorageKey) {
        storage.set(atlasGenreStorageKey, preset.presetId);
      }
      setTemplate(preset.generatorTemplate);
      setGenrePresetOpen(false);
    },
    [atlasGenreStorageKey],
  );

  const [generationInput, setGenerationInput] =
    useState<AtlasGenerationInput>(INITIAL_GENERATION_INPUT);
  const [localGeneration, setLocalGeneration] = useState(false);
  const [constraints, setConstraints] = useState<GenerationConstraint[]>([]);
  const [constraintKind, setConstraintKind] = useState<GenerationConstraint['kind']>('height');
  const [constraintStrength, setConstraintStrength] =
    useState<GenerationConstraint['strength']>('hard');
  const [constraintInput, setConstraintInput] =
    useState<AtlasConstraintInput>(INITIAL_CONSTRAINT_INPUT);
  const [includeConstraintSources, setIncludeConstraintSources] = useState(false);

  const generationFrame = activeFrame ? ownValue(workspace?.frames ?? {}, activeFrame) : undefined;
  const generationDomain = map ? ownValue(workspace?.domains ?? {}, map.domainId) : undefined;
  const generationCompatible = Boolean(
    map?.viewKind === 'region' &&
      !activeFloor &&
      map.frameId === generationFrame?.frameId &&
      generationFrame &&
      !generationFrame.transform &&
      !generationFrame.trajectoryRef &&
      generationDomain?.geometryKind === 'plane' &&
      generationDomain.dimension === 2 &&
      layer &&
      !layer.locked,
  );

  const settlements = Object.values(workspace?.objects ?? {}).filter(
    (object) =>
      object.kind === 'settlement' &&
      object.domainId === map?.domainId &&
      object.frameId === activeFrame &&
      !object.floorId &&
      object.geometry?.type === 'point',
  );

  const addConstraint = () => {
    if (constraints.length >= 128) return;
    const strength = constraintStrength;
    const n = (key: keyof AtlasConstraintInput, min?: number, max?: number, integer?: boolean) =>
      parseNumberInput(constraintInput[key], min, max, integer);
    try {
      let constraint: GenerationConstraint;
      if (constraintKind === 'height') {
        constraint = {
          kind: 'height',
          strength,
          cellX: n('cellX', 0, 95, true),
          cellY: n('cellY', 0, 95, true),
          min: n('min', 0, 1),
          max: n('max', 0, 1),
        };
      } else if (constraintKind === 'forbidden') {
        constraint = {
          kind: 'forbidden',
          strength,
          bounds: { minX: n('minX'), minY: n('minY'), maxX: n('maxX'), maxY: n('maxY') },
        };
      } else if (constraintKind === 'settlement') {
        const object = settlements.find((o) => o.objectId === constraintInput.objectId);
        if (!object || object.geometry?.type !== 'point')
          throw new Error('Choose a saved settlement');
        constraint = {
          kind: 'settlement',
          strength,
          objectId: object.objectId,
          title: object.title,
          at: { ...object.geometry.point },
        };
      } else if (constraintKind === 'road') {
        if (
          !settlements.some((o) => o.objectId === constraintInput.fromObjectId) ||
          !settlements.some((o) => o.objectId === constraintInput.toObjectId) ||
          constraintInput.fromObjectId === constraintInput.toObjectId
        ) {
          throw new Error('Choose two saved settlements');
        }
        constraint = {
          kind: 'road',
          strength,
          fromObjectId: constraintInput.fromObjectId,
          toObjectId: constraintInput.toObjectId,
        };
      } else {
        if (!constraintInput.description.trim()) throw new Error('Describe the unknown constraint');
        constraint = { kind: 'unknown', strength, description: constraintInput.description };
      }
      setConstraints((old) => [...old, constraint]);
    } catch {
      onInvalid();
    }
  };

  const requestGeneration = async (rebuild = false) => {
    if (!workspace || !map || !layer || blocked || hasUnsubmittedGeometry || hasCandidate) return;
    try {
      const operationId = newId();
      if (rebuild) {
        if (
          selectedObject?.geometry?.type !== 'terrain' ||
          !ownValue(workspace.objects, selectedObject.objectId)
        ) {
          return;
        }
        await onGenerate({
          kind: 'rebuild',
          operationId,
          terrainObjectId: selectedObject.objectId,
        });
        return;
      }
      if (
        !generationCompatible ||
        !generationFrame ||
        !template ||
        seed.length > 256 ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(generationInput.idPrefix)
      ) {
        throw new Error('Choose supported generation inputs');
      }
      const n = (key: keyof AtlasGenerationInput, min?: number, max?: number, integer?: boolean) =>
        parseNumberInput(generationInput[key], min, max, integer);
      const sourceIds = new Set(
        constraints.flatMap((c) =>
          c.kind === 'settlement'
            ? [c.objectId]
            : c.kind === 'road'
              ? [c.fromObjectId, c.toObjectId]
              : [],
        ),
      );
      const sourceRefs = includeConstraintSources
        ? settlements
            .filter((object) => sourceIds.has(object.objectId))
            .flatMap((object) => object.sourceRefs)
        : [];
      const request: GenerationRequest = {
        generatorVersion: GEOGRAPHY_GENERATOR_VERSION,
        seed,
        baseRevision: workspace.revision,
        mapId: map.mapId,
        layerId: layer.layerId,
        domainId: map.domainId,
        frameId: generationFrame.frameId,
        idPrefix: generationInput.idPrefix,
        template,
        width: n('width', 8, 96, true),
        height: n('height', 8, 96, true),
        cellSize: n('cellSize', Number.MIN_VALUE),
        origin: { x: n('originX'), y: n('originY') },
        waterLevel: n('waterLevel', Number.MIN_VALUE, 1 - Number.EPSILON),
        settlementCount: n('settlementCount', 0, 32, true),
        riverCount: n('riverCount', 0, 32, true),
        regionCount: n('regionCount', 0, 32, true),
        constraints: structuredClone(constraints),
        sourceRefs,
        ...(localGeneration
          ? {
              regeneration: {
                bounds: { minX: n('minX'), minY: n('minY'), maxX: n('maxX'), maxY: n('maxY') },
              },
            }
          : {}),
      };
      await onGenerate({ kind: 'generate', operationId, request });
    } catch {
      onInvalid();
    }
  };

  return {
    genPopoverOpen,
    setGenPopoverOpen,
    genParamsOpen,
    setGenParamsOpen,
    seed,
    setSeed,
    template,
    setTemplate,
    genrePresetOpen,
    setGenrePresetOpen,
    activeGenrePresetId,
    activeGenrePreset,
    handleApplyGenrePreset,
    generationInput,
    setGenerationInput,
    localGeneration,
    setLocalGeneration,
    constraints,
    setConstraints,
    constraintKind,
    setConstraintKind,
    constraintStrength,
    setConstraintStrength,
    constraintInput,
    setConstraintInput,
    includeConstraintSources,
    setIncludeConstraintSources,
    generationCompatible,
    settlements,
    addConstraint,
    requestGeneration,
  };
}
