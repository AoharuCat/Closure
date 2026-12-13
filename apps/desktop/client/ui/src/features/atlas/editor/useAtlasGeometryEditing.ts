import {
  useEffect,
  useId,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from 'react';
import type {
  AtlasCommand,
  AtlasDelta,
  AtlasWorkspace,
  Camera2,
  Geometry2,
  HistoryEntry,
  MapDocument,
  MapFeature,
  MapLayer,
  Point2,
  SpatialObject,
} from '@closure/shared-contracts/atlas';
import { applyTerrainBrush, ownValue } from '@closure/shared-contracts/atlas';
import { registerCloseSaveParticipant } from '../../../shared/hooks/closeSaveParticipants';
import { useConfirmStore } from '../../../shared/store/confirmStore';
import { registerEditorHistoryHandler } from '../../../shared/store/editorCommandSlice';
import { hasActiveBlockingModal, useModalStackStore } from '../../../shared/store/modalStackStore';
import {
  commandForDeltas,
  geometryDeltas,
  replaceVertex,
  translateGeometry,
  type EditorTool,
  type RenderItem,
} from '../editorModel';
import type { AtlasMessages } from '../messages';
import type { AtlasEditorPort } from '../ports';
import { isBaseChanged, newId, TOPOLOGY_TOOLS, type InputBase } from './atlasEditorTypes';
import { buildDrawingDeltas } from './atlasAuthoringDeltas';

function mergeCombinedDeltas(
  previewDeltas: AtlasDelta[],
  drawDeltas: AtlasDelta[] | null,
): AtlasDelta[] {
  if (!drawDeltas || drawDeltas.length === 0) return previewDeltas;
  const drawPutKeys = new Set(
    drawDeltas
      .filter((delta) => delta.op === 'put')
      .map((delta) => `${delta.collection}:${delta.id}`),
  );
  return [
    ...previewDeltas.filter(
      (delta) => !(delta.op === 'put' && drawPutKeys.has(`${delta.collection}:${delta.id}`)),
    ),
    ...drawDeltas,
  ];
}

const ATLAS_EDITABLE_SELECTOR =
  'input,textarea,[contenteditable="true"],[contenteditable=""],[role="dialog"]';
const ATLAS_NON_CANVAS_CONTROL_SELECTOR = 'select,[role="combobox"]';

function isAtlasEditableOrDialogTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return target.closest(ATLAS_EDITABLE_SELECTOR) !== null;
}

function isAtlasNonCanvasControl(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(ATLAS_NON_CANVAS_CONTROL_SELECTOR) !== null;
}

function isAtlasHistoryModalBlocked(): boolean {
  return (
    useModalStackStore.getState().hasAnyModal() ||
    useConfirmStore.getState().confirmOpen ||
    hasActiveBlockingModal()
  );
}

export interface UseAtlasGeometryEditingParams {
  editorRootRef?: RefObject<HTMLDivElement | null>;
  workspace: AtlasWorkspace | undefined;
  map: MapDocument | undefined;
  layer: MapLayer | undefined;
  items: RenderItem[];
  selectedFeature: MapFeature | undefined;
  selectedObject: SpatialObject | undefined;
  activeFloor: string | undefined;
  activeFrame: string | undefined;
  viewMode: 'region' | 'topology' | 'floor';
  selection: readonly string[];
  intent: AtlasCommand['intent'];
  readOnly: boolean;
  demoReadOnly: boolean;
  blocked: boolean;
  playbackLocked: boolean;
  editable: boolean;
  canDraw: boolean;
  hasCandidate: boolean;
  hasOnboardingDraft: boolean;
  undoTarget: HistoryEntry | undefined;
  redoTarget: HistoryEntry | undefined;
  actorId: string;
  port: AtlasEditorPort;
  previewBase: MutableRefObject<InputBase | undefined>;
  setCamera: Dispatch<SetStateAction<Camera2>>;
  runWithOutcome: (
    deltas: AtlasDelta[],
    after?: () => void,
    editIntent?: AtlasCommand['intent'],
  ) => Promise<boolean>;
  run: (
    deltas: AtlasDelta[],
    after?: () => void,
    editIntent?: AtlasCommand['intent'],
  ) => Promise<void>;
  onRestore: (kind: 'undo' | 'redo', targetId: string) => Promise<unknown>;
  onInvalid: () => void;
  m: AtlasMessages;
}

export function useAtlasGeometryEditing({
  editorRootRef,
  workspace,
  map,
  layer,
  items,
  selectedFeature,
  selectedObject,
  activeFloor,
  activeFrame,
  viewMode,
  selection,
  intent,
  readOnly,
  demoReadOnly,
  blocked,
  playbackLocked,
  editable,
  canDraw,
  hasCandidate,
  hasOnboardingDraft,
  undoTarget,
  redoTarget,
  actorId,
  port,
  previewBase,
  setCamera,
  runWithOutcome,
  run,
  onRestore,
  onInvalid,
  m,
}: UseAtlasGeometryEditingParams) {
  const [tool, setTool] = useState<EditorTool>('select');
  const [previews, setPreviews] = useState<Record<string, Geometry2>>({});
  const [drawing, setDrawing] = useState<Point2[]>([]);
  const [drawingInput, setDrawingInput] = useState<string>();
  const [coordinate, setCoordinate] = useState({ x: '0', y: '0' });
  const [vertex, setVertex] = useState({ ring: '0', index: '0' });
  const [brush, setBrush] = useState({ radius: '8', amount: '0.1' });
  const [text, setText] = useState('');

  // Ensure active tool stays valid when switching into topology/floor mode
  useEffect(() => {
    if ((viewMode === 'topology' || viewMode === 'floor') && !TOPOLOGY_TOOLS.includes(tool)) {
      setTool('select');
    }
  }, [viewMode, tool]);

  const geometryStale =
    Object.keys(previews).length > 0 && isBaseChanged(previewBase.current, workspace);
  const hasUnsubmittedGeometry =
    Object.keys(previews).length > 0 || drawing.length > 0 || Boolean(drawingInput?.trim());

  const capturePreviewBase = (): InputBase => ({
    revision: workspace!.revision,
    versions: geometryDeltas(workspace!, previews).map((delta) => ({
      collection: delta.collection,
      id: delta.id,
      version:
        ownValue(workspace![delta.collection] as Record<string, { version: number }>, delta.id)
          ?.version ?? null,
    })),
  });

  const rebasePreviews = () => {
    previewBase.current = capturePreviewBase();
    setPreviews((old) => ({ ...old }));
  };

  const changePreviews = (value: Record<string, Geometry2>) => {
    if (!workspace) return;
    if (!Object.keys(value).length) {
      previewBase.current = undefined;
    } else {
      const nextDeltas = geometryDeltas(workspace, value);
      if (!previewBase.current) {
        previewBase.current = {
          revision: workspace.revision,
          versions: nextDeltas.map((delta) => ({
            collection: delta.collection,
            id: delta.id,
            version:
              ownValue(workspace[delta.collection] as Record<string, { version: number }>, delta.id)
                ?.version ?? null,
          })),
        };
      } else {
        const existingVersions = new Map(
          previewBase.current.versions.map((guard) => [`${guard.collection}:${guard.id}`, guard]),
        );
        previewBase.current = {
          revision: previewBase.current.revision,
          versions: nextDeltas.map((delta) => {
            const key = `${delta.collection}:${delta.id}`;
            return (
              existingVersions.get(key) ?? {
                collection: delta.collection,
                id: delta.id,
                version:
                  ownValue(
                    workspace[delta.collection] as Record<string, { version: number }>,
                    delta.id,
                  )?.version ?? null,
              }
            );
          }),
        };
      }
    }
    setPreviews(value);
  };

  const clearSubmittedPreviews = (submittedIds?: Iterable<string>) => {
    const ids = submittedIds ? new Set(submittedIds) : undefined;
    const snapshot = previews;
    setPreviews((old) => {
      const next = { ...old };
      for (const [id, value] of Object.entries(snapshot)) {
        if (ids && !ids.has(id)) continue;
        if (JSON.stringify(ownValue(old, id)) === JSON.stringify(value)) delete next[id];
      }
      if (!Object.keys(next).length) {
        previewBase.current = undefined;
      } else if (previewBase.current && workspace) {
        const remainingKeys = new Set(
          geometryDeltas(workspace, next).map((delta) => `${delta.collection}:${delta.id}`),
        );
        previewBase.current = {
          ...previewBase.current,
          versions: previewBase.current.versions.filter((guard) =>
            remainingKeys.has(`${guard.collection}:${guard.id}`),
          ),
        };
      }
      return next;
    });
  };

  const resetUnsavedGeometry = () => {
    setPreviews({});
    previewBase.current = undefined;
    setDrawing([]);
    setDrawingInput(undefined);
  };

  const point = (): Point2 => {
    const value = { x: Number(coordinate.x), y: Number(coordinate.y) };
    if (
      !coordinate.x.trim() ||
      !coordinate.y.trim() ||
      !Number.isFinite(value.x) ||
      !Number.isFinite(value.y)
    ) {
      throw new Error('Invalid coordinate');
    }
    return value;
  };

  const applyMove = (delta: Point2) => {
    if (!workspace || blocked || playbackLocked || hasCandidate || geometryStale) return;
    const geometry = Object.fromEntries(
      items
        .filter((item) => selection.includes(item.feature.featureId) && item.editable)
        .map((item) => [
          item.feature.featureId,
          translateGeometry(ownValue(previews, item.feature.featureId) ?? item.geometry, delta),
        ]),
    );
    const submittedIds = Object.keys(geometry);
    void run(geometryDeltas(workspace, geometry), () => clearSubmittedPreviews(submittedIds));
  };

  const applyVertex = () => {
    if (!workspace || !selectedFeature || !editable || geometryStale) return;
    const item = items.find((entry) => entry.feature.featureId === selectedFeature.featureId);
    if (!item) return;
    try {
      const geometry = replaceVertex(
        ownValue(previews, item.feature.featureId) ?? item.geometry,
        Number(vertex.ring),
        Number(vertex.index),
        point(),
      );
      void run(geometryDeltas(workspace, { [item.feature.featureId]: geometry }), () =>
        clearSubmittedPreviews([item.feature.featureId]),
      );
    } catch {
      onInvalid();
    }
  };

  const brushAt = (center: Point2) => {
    if (!workspace || !editable || !selectedFeature || geometryStale) return;
    const item = items.find((entry) => entry.feature.featureId === selectedFeature.featureId);
    const geometry = item && (ownValue(previews, item.feature.featureId) ?? item.geometry);
    if (!geometry || geometry.type !== 'terrain') {
      onInvalid();
      return;
    }
    try {
      const amount = Number(brush.amount);
      const radius = Number(brush.radius);
      if (
        !Number.isFinite(amount) ||
        !Number.isFinite(radius) ||
        radius <= 0 ||
        Math.abs(amount) > 1
      ) {
        throw new Error('Invalid brush');
      }
      changePreviews({
        ...previews,
        [selectedFeature.featureId]: applyTerrainBrush(geometry, {
          center,
          radius,
          strength: Math.abs(amount),
          mode: amount < 0 ? 'lower' : 'raise',
        }),
      });
    } catch {
      onInvalid();
    }
  };

  const brushAtCoordinate = () => {
    try {
      brushAt(point());
    } catch {
      onInvalid();
    }
  };

  const addCoordinatePoint = () => {
    try {
      setDrawingInput(undefined);
      setDrawing((old) => (tool === 'point' || tool === 'label' ? [point()] : [...old, point()]));
    } catch {
      onInvalid();
    }
  };

  const clearDrawing = () => {
    setDrawing((old) => (JSON.stringify(old) === JSON.stringify(drawing) ? [] : old));
    setDrawingInput((old) => (old === drawingInput ? undefined : old));
  };

  const buildCurrentDrawingDeltas = (): AtlasDelta[] | null =>
    buildDrawingDeltas({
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
    });

  const applyDrawing = () => {
    if (
      !workspace ||
      !map ||
      !layer ||
      !canDraw ||
      !['point', 'polyline', 'polygon', 'hole', 'label', 'stroke'].includes(tool)
    ) {
      return;
    }
    if (
      tool === 'hole' &&
      selectedFeature &&
      ownValue(previews, selectedFeature.featureId) &&
      geometryStale
    ) {
      return;
    }
    const deltas = buildCurrentDrawingDeltas();
    if (!deltas) {
      onInvalid();
      return;
    }
    const holeFeatureId = tool === 'hole' ? selectedFeature?.featureId : undefined;
    void run(deltas, () => {
      clearDrawing();
      if (holeFeatureId) clearSubmittedPreviews([holeFeatureId]);
    });
  };

  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest(
        'input,textarea,select,[contenteditable="true"],[role="combobox"],[role="dialog"]',
      )
    ) {
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
      if (isAtlasHistoryModalBlocked()) return;
      event.preventDefault();
      if (readOnly || demoReadOnly || blocked) return;
      if (event.shiftKey) {
        if (redoTarget?.undoOf) void onRestore('redo', redoTarget.undoOf);
      } else if (undoTarget) {
        void onRestore('undo', undoTarget.operationId);
      }
    }
    const directions: Record<string, Point2> = {
      ArrowLeft: { x: -1, y: 0 },
      ArrowRight: { x: 1, y: 0 },
      ArrowUp: { x: 0, y: -1 },
      ArrowDown: { x: 0, y: 1 },
    };
    const delta = directions[event.key];
    if (
      !delta ||
      !(target instanceof Element) ||
      !(target.tagName === 'CANVAS' || target.hasAttribute('data-atlas-object'))
    ) {
      return;
    }
    event.preventDefault();
    const amount = event.shiftKey ? 10 : 1;
    if (tool === 'pan' || event.altKey) {
      setCamera((old) => ({ ...old, x: old.x + delta.x * 24, y: old.y + delta.y * 24 }));
    } else if (!blocked && !playbackLocked && !hasCandidate) {
      applyMove({ x: delta.x * amount, y: delta.y * amount });
    }
  };

  const participantId = useId();
  const discardedOnCloseRef = useRef(false);
  const unmountCommittedSnapRef = useRef('');

  const flushUnsubmittedBeforeLeave = async (): Promise<boolean> => {
    const hasPreviews = Object.keys(previews).length > 0;
    const hasDrawing = drawing.length > 0 || Boolean(drawingInput?.trim());
    if (!hasPreviews && !hasDrawing) return true;
    if (!workspace || readOnly || demoReadOnly) return !hasPreviews;
    if (
      blocked ||
      playbackLocked ||
      hasCandidate ||
      hasOnboardingDraft ||
      (hasPreviews && geometryStale)
    ) {
      if (!geometryStale) onInvalid();
      return false;
    }
    const previewDeltas = hasPreviews ? geometryDeltas(workspace, previews) : [];
    const drawDeltas = hasDrawing ? buildCurrentDrawingDeltas() : null;
    if (hasPreviews && previewDeltas.length === 0) clearSubmittedPreviews();
    const combinedDeltas = mergeCombinedDeltas(previewDeltas, drawDeltas);
    if (combinedDeltas.length === 0) return !hasPreviews;
    const submittedPreviewIds = Object.keys(previews);
    const snapKey = JSON.stringify({ rev: workspace.revision, previews, drawing, drawingInput });
    const committed = await runWithOutcome(combinedDeltas, () => {
      unmountCommittedSnapRef.current = snapKey;
      if (previewDeltas.length > 0) clearSubmittedPreviews(submittedPreviewIds);
      if (drawDeltas && drawDeltas.length > 0) clearDrawing();
    });
    return committed;
  };

  const historyStateRef = useRef({
    workspace,
    readOnly,
    demoReadOnly,
    blocked,
    undoTarget,
    redoTarget,
    onRestore,
  });
  historyStateRef.current = {
    workspace,
    readOnly,
    demoReadOnly,
    blocked,
    undoTarget,
    redoTarget,
    onRestore,
  };

  const hasWorkspace = Boolean(workspace);
  useEffect(() => {
    if (!hasWorkspace) return;
    const runAtlasHistory = (kind: 'undo' | 'redo'): boolean => {
      if (isAtlasHistoryModalBlocked()) return false;
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      if (isAtlasEditableOrDialogTarget(activeEl)) return false;
      if (isAtlasNonCanvasControl(activeEl)) return true;
      const state = historyStateRef.current;
      if (!state.workspace || state.readOnly || state.demoReadOnly || state.blocked) {
        return true;
      }
      if (kind === 'undo') {
        if (state.undoTarget) void state.onRestore('undo', state.undoTarget.operationId);
      } else if (state.redoTarget?.undoOf) {
        void state.onRestore('redo', state.redoTarget.undoOf);
      }
      return true;
    };
    return registerEditorHistoryHandler({
      getContainer: editorRootRef ? () => editorRootRef.current : undefined,
      focusOnInvoke: false,
      respectReturnValue: true,
      canHandle: (_action, target) => {
        if (isAtlasHistoryModalBlocked()) return false;
        const checkEl = target ?? (typeof document !== 'undefined' ? document.activeElement : null);
        return !isAtlasEditableOrDialogTarget(checkEl);
      },
      undo: () => runAtlasHistory('undo'),
      redo: () => runAtlasHistory('redo'),
    });
  }, [editorRootRef, hasWorkspace]);

  const flushUnsubmittedRef = useRef(flushUnsubmittedBeforeLeave);
  flushUnsubmittedRef.current = flushUnsubmittedBeforeLeave;

  const unmountSnapRef = useRef<{
    snapKey: string;
    workspace: AtlasWorkspace | undefined;
    deltas: AtlasDelta[];
    canCommit: boolean;
    intent: AtlasCommand['intent'];
  }>({
    snapKey: '',
    workspace: undefined,
    deltas: [],
    canCommit: false,
    intent: 'design_revision',
  });

  {
    const hasPreviews = Object.keys(previews).length > 0;
    const hasDrawing = drawing.length > 0 || Boolean(drawingInput?.trim());
    const canCommit = Boolean(
      workspace &&
        !readOnly &&
        !demoReadOnly &&
        !blocked &&
        !playbackLocked &&
        !hasCandidate &&
        !hasOnboardingDraft &&
        !(hasPreviews && geometryStale),
    );
    const previewDeltas =
      workspace && hasPreviews && canCommit ? geometryDeltas(workspace, previews) : [];
    const drawDeltas = workspace && hasDrawing && canCommit ? buildCurrentDrawingDeltas() : null;
    unmountSnapRef.current = {
      snapKey: workspace
        ? JSON.stringify({ rev: workspace.revision, previews, drawing, drawingInput })
        : '',
      workspace,
      deltas: mergeCombinedDeltas(previewDeltas, drawDeltas),
      canCommit,
      intent,
    };
  }

  useEffect(() => {
    discardedOnCloseRef.current = false;
    const onWindowKeyDown = (e: globalThis.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        void flushUnsubmittedRef.current();
      }
    };
    window.addEventListener('keydown', onWindowKeyDown, true);
    const unregister = registerCloseSaveParticipant(`atlas:${participantId}`, {
      labelKey: 'atlas.title',
      prepare: async () => {
        const ok = await flushUnsubmittedRef.current();
        if (!ok) throw new Error('atlas-unsubmitted-previews');
      },
      discard: () => {
        discardedOnCloseRef.current = true;
        previewBase.current = undefined;
        setPreviews({});
        setDrawing([]);
        setDrawingInput(undefined);
      },
    });
    return () => {
      window.removeEventListener('keydown', onWindowKeyDown, true);
      unregister();
      const snap = unmountSnapRef.current;
      if (
        !discardedOnCloseRef.current &&
        snap.canCommit &&
        snap.workspace &&
        snap.deltas.length > 0 &&
        snap.snapKey !== unmountCommittedSnapRef.current
      ) {
        unmountCommittedSnapRef.current = snap.snapKey;
        void port
          .edit(
            commandForDeltas(snap.workspace, snap.deltas, newId(), actorId, snap.intent),
            new AbortController().signal,
          )
          .catch(() => {});
      }
    };
  }, [actorId, participantId, port, previewBase]);

  return {
    tool,
    setTool,
    previews,
    drawing,
    setDrawing,
    drawingInput,
    setDrawingInput,
    coordinate,
    setCoordinate,
    vertex,
    setVertex,
    brush,
    setBrush,
    text,
    setText,
    geometryStale,
    hasUnsubmittedGeometry,
    rebasePreviews,
    changePreviews,
    clearSubmittedPreviews,
    resetUnsavedGeometry,
    applyVertex,
    brushAt,
    brushAtCoordinate,
    addCoordinatePoint,
    clearDrawing,
    applyDrawing,
    keyDown,
    flushUnsubmittedBeforeLeave,
  };
}
