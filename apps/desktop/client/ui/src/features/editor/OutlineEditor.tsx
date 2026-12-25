import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import type { z } from 'zod';
import {
  collectAllStoryUnits,
  resolveEpisodeUnitRef,
  type outlineV2Schema,
  type outlinePhaseSchema,
  type majorTurningPointSchema,
  type EpisodeOutline,
  type OpeningAnchor,
  type EndingAnchor,
  type ResolvedStoryUnit,
  type StoryUnit,
} from '@closure/shared-contracts';
import { TiptapEditor } from './TiptapEditor';
import { OutlineToggle } from './OutlineToggle';
import {
  countPhaseScenes,
  episodesForPhase,
  projectEpisodeUpdate,
  projectEpisodeAdd,
  projectEpisodeAddInUnit,
  projectEpisodeReorder,
  projectAssignEpisodesToUnit,
  anchorScenesForTurningPoints,
  recordActivePhase,
  getRecordedActivePhase,
  latestChangedPhaseId,
  latestChangedEpisodePhase,
  moveItem,
  collectPhaseStoryUnits,
  findFirstSceneIdForChapter,
  buildEpisodeStructureFocus,
  buildUnitStructureFocus,
  OUTLINE_UNDO_SCOPE,
  type EpisodeUpdatePatch,
} from './outlinePanelModel';
import { isProjectRunActive } from '../../shared/store/agentSessionSlice';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { isOutlineEditableTarget, useOutlineHistoryBinding } from './outlineHistoryRegistration';
import { EmptyState } from '../../shared/components/EmptyState';
import { PanelLoading } from '../../shared/components/panel';
import {
  Button,
  FluentIcon,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Tooltip,
} from '../../shared/components/fluent';
import { dispatchDeepCreativeHandoff } from '../../shared/utils/deepCreativeEntryBridge';
import { useRetainedItem } from '../../shared/components/detail-pane';
import { isReducedMotion } from '../../shared/components/motion';
import { useAppStore } from '../../shared/store/appStore';
import { useOutlineViewStore } from '../../shared/store/outlineViewStore';
import { useStructureStore } from '../../shared/store/structureStore';
import { registerEditorContentFlush } from '../../shared/store/editorContentFlush';
import { registerPendingEdit } from '../../shared/store/pendingEditCoordinator';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import type { OutlineDraftKey, OutlineViewMode } from '../../shared/store/outlineViewStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { randomUUID } from '../../shared/util/id';
import { ensureSafeDeletePortalMounted, useSafeDeleteStore } from '../safe-delete';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import { AutoGrowTextarea } from '../outline/AutoGrowTextarea';
import { Ch13DualModeStrip } from '../outline/Ch13DualModeStrip';
import { EpisodeTacticalPane } from '../outline/EpisodeTacticalPane';
import { OutlineFieldStatus } from '../outline/OutlineFieldStatus';
import { OutlineSandboxView } from '../outline/OutlineSandboxView';
import { OutlineSectionHeading } from '../outline/OutlineSectionHeading';
import { PhaseCard } from '../outline/PhaseCard';
import { PhaseDetailPane } from '../outline/PhaseDetailPane';
import { PreWriteReadinessModal } from '../outline/PreWriteReadinessModal';
import { StoryUnitInspectorPane } from '../outline/StoryUnitInspectorPane';
import { OpeningEndingMirrorSection } from '../outline/OpeningEndingMirrorSection';
import { PhaseTitleRuleQuickCard } from '../outline/PhaseTitleRuleQuickCard';
import '../outline/outlineMirrorPrecheck.css';
import {
  ConstraintsSection,
  TurningPointsSection,
  type KeyedItem,
  type KeyedTurningPoint,
} from '../outline/OutlineListSections';

type OutlineV2 = z.infer<typeof outlineV2Schema>;
type OutlinePhase = z.infer<typeof outlinePhaseSchema>;
type MajorTurningPoint = z.infer<typeof majorTurningPointSchema>;

type ResolvedInspectorItem =
  | { kind: 'phase'; phase: OutlinePhase }
  | { kind: 'storyUnit'; phaseId: string; unit: ResolvedStoryUnit }
  | { kind: 'episode'; phaseId: string; episode: EpisodeOutline };

const toKeyed = (list: string[]): KeyedItem[] => list.map((text) => ({ id: randomUUID(), text }));
const toStrings = (list: KeyedItem[]): string[] => list.map((it) => it.text);

const toKeyedTurningPoints = (list: MajorTurningPoint[] | undefined): KeyedTurningPoint[] =>
  (list ?? []).map((tp) => ({
    id: randomUUID(),
    type: tp.type,
    label: tp.label,
    description: tp.description ?? '',
  }));
const toTurningPoints = (list: KeyedTurningPoint[]): MajorTurningPoint[] =>
  list
    .filter((tp) => tp.label.trim() !== '')
    .map((tp) => ({
      type: tp.type,
      label: tp.label,
      ...(tp.description.trim() ? { description: tp.description } : {}),
    }));

function normalizeOpeningAnchor(anchor: OpeningAnchor): OpeningAnchor | undefined {
  const next: OpeningAnchor = {
    ...(anchor.premise_snapshot ? { premise_snapshot: anchor.premise_snapshot } : {}),
    ...(anchor.inciting_conflict ? { inciting_conflict: anchor.inciting_conflict } : {}),
    ...(anchor.protagonist_start_state
      ? { protagonist_start_state: anchor.protagonist_start_state }
      : {}),
    ...(anchor.opening_hook ? { opening_hook: anchor.opening_hook } : {}),
  };
  return Object.keys(next).length > 0 ? next : undefined;
}

function normalizeEndingAnchor(anchor: EndingAnchor): EndingAnchor | undefined {
  const next: EndingAnchor = {
    ...(anchor.finale_snapshot ? { finale_snapshot: anchor.finale_snapshot } : {}),
    ...(anchor.resolution_method ? { resolution_method: anchor.resolution_method } : {}),
    ...(anchor.protagonist_end_state
      ? { protagonist_end_state: anchor.protagonist_end_state }
      : {}),
    ...(anchor.emotional_aftertaste ? { emotional_aftertaste: anchor.emotional_aftertaste } : {}),
  };
  return Object.keys(next).length > 0 ? next : undefined;
}

function stripResolvedMeta(unit: ResolvedStoryUnit | StoryUnit): StoryUnit {
  const { source: _source, phaseIndex: _phaseIndex, ...rest } = unit as ResolvedStoryUnit;
  return rest;
}

const DEBOUNCE_MS = 500;
const PULSE_MS = 2000;

const DRAFT_BLOCKS: ReadonlyArray<{
  key: OutlineDraftKey;
  titleKey: string;
  placeholderKey: string;
}> = [
  {
    key: 'characters',
    titleKey: 'outline.characters',
    placeholderKey: 'outline.charactersPlaceholder',
  },
  {
    key: 'arc',
    titleKey: 'outline.arcDesignNotes',
    placeholderKey: 'outline.arcDesignNotesPlaceholder',
  },
  {
    key: 'pacing',
    titleKey: 'outline.pacingDesignNotes',
    placeholderKey: 'outline.pacingDesignNotesPlaceholder',
  },
];

function genId() {
  return Math.random().toString(36).slice(2, 10);
}

export { isOutlineEditableTarget };

function useSyncedState<T>(initial: T) {
  const [state, setState] = useState<T>(initial);
  const ref = useRef<T>(state);
  const setSynced = useCallback((updater: T | ((prev: T) => T)) => {
    const next = typeof updater === 'function' ? (updater as (prev: T) => T)(ref.current) : updater;
    ref.current = next;
    setState(next);
  }, []);
  return [state, setSynced, ref] as const;
}

function useDragReorder<T>(
  _items: T[],
  setItems: (updater: T[] | ((prev: T[]) => T[])) => void,
  onEdit: () => void,
  disabled = false,
) {
  const dragIdx = useRef<number | null>(null);

  const onDragStart = (i: number) => (e: React.DragEvent) => {
    if (disabled) {
      e.preventDefault();
      return;
    }
    dragIdx.current = i;
    e.dataTransfer.effectAllowed = 'move';
  };

  const onDragOver = (i: number) => (e: React.DragEvent) => {
    if (disabled || dragIdx.current === null) return;
    e.preventDefault();
    const from = dragIdx.current;
    if (from === i) return;
    dragIdx.current = i;
    onEdit();
    setItems((prev) => {
      if (from < 0 || from >= prev.length || i < 0 || i >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(i, 0, moved);
      return next;
    });
  };

  const onDragEnd = () => {
    dragIdx.current = null;
  };

  const moveTo = (from: number, to: number) => {
    if (disabled) return;
    let changed = false;
    setItems((prev) => {
      const next = moveItem(prev, from, to);
      if (next !== prev) changed = true;
      return next;
    });
    if (changed) onEdit();
  };

  return { onDragStart, onDragOver, onDragEnd, moveTo };
}

export function OutlineEditor() {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const storeOutline = useAppStore((s) => s.creativeFields.outline) as OutlineV2 | undefined;
  const projectDocumentHydrated = useAppStore((s) => s.projectDocumentHydrated);
  const currentProject = useAppStore((s) => s.currentProject);
  const currentProjectPath = currentProject?.path ?? null;
  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);
  const updateField = useAppStore((s) => s.updateField);
  const storedOutlineLocked = useAppStore((s) => s.fieldMetadata.outline?.locked ?? false);
  const outlineLocked = storedOutlineLocked || isSandboxShowcase;
  const toggleFieldLock = useAppStore((s) => s.toggleFieldLock);
  const outlineMeta = useAppStore((s) => s.fieldMetadata.outline);
  const undoField = useAppStore((s) => s.undoField);
  const redoField = useAppStore((s) => s.redoField);
  const canUndo = useAppStore((s) => s.canUndoField(OUTLINE_UNDO_SCOPE));
  const canRedo = useAppStore((s) => s.canRedoField(OUTLINE_UNDO_SCOPE));
  const sceneGraph = useAppStore((s) => s.creativeFields.scene_graph);
  const episodeOutlines = useAppStore((s) => s.creativeFields.episode_outlines);
  const novelChaptersCount = useAppStore((s) => s.novelChapters.length);
  const storedEpisodesLocked = useAppStore(
    (s) => s.fieldMetadata.episode_outlines?.locked ?? false,
  );
  const episodesLocked = storedEpisodesLocked || isSandboxShowcase;
  const setActivePage = useAppStore((s) => s.setActivePage);
  const setFocusIssueTargets = useStructureStore((s) => s.setFocusIssueTargets);
  const setStructureChapterFocus = useStructureStore((s) => s.setStructureChapterFocus);
  const focusWorldMap = useAppStore((s) => s.focusWorldMap);
  const sendAgentMessage = useAppStore((s) => s.sendAgentMessage);
  const aiDisabled = useAppStore((s) => isProjectRunActive(s));

  // 双向跳转通道（旧 outlineFocusTarget + Wave 8A 新 outlineJumpTarget）
  const outlineFocusTarget = useAppStore((s) => s.outlineFocusTarget);
  const clearOutlineFocusTarget = useAppStore((s) => s.clearOutlineFocusTarget);
  const outlineJumpTarget = useOutlineViewStore((s) => s.outlineJumpTarget);
  const clearOutlineJumpTarget = useOutlineViewStore((s) => s.clearOutlineJumpTarget);

  // 视图态（按项目持久化）：选中阶段 / 详情栏开合 / 草稿块展开 / 视图模式 / 单层检视目标
  const outlineView = useOutlineViewStore((s) => s.outlineView);
  const outlineViewHydratedPath = useOutlineViewStore((s) => s.outlineViewHydratedPath);
  const storeViewMode = useOutlineViewStore((s) => s.viewMode);
  const inspectorTarget = useOutlineViewStore((s) => s.inspectorTarget);
  const hydrateOutlineViewState = useOutlineViewStore((s) => s.hydrateOutlineViewState);
  const selectOutlinePhase = useOutlineViewStore((s) => s.selectOutlinePhase);
  const setOutlineDetailOpen = useOutlineViewStore((s) => s.setOutlineDetailOpen);
  const setOutlineDraftOpen = useOutlineViewStore((s) => s.setOutlineDraftOpen);
  const setOutlineViewMode = useOutlineViewStore((s) => s.setOutlineViewMode);
  const setOutlineInspectorTarget = useOutlineViewStore((s) => s.setOutlineInspectorTarget);

  const viewHydrated = !currentProjectPath || outlineViewHydratedPath === currentProjectPath;

  const activeViewMode: OutlineViewMode =
    storeViewMode === 'grid' || storeViewMode === 'sandbox'
      ? storeViewMode
      : outlineView.viewMode === 'grid'
        ? 'grid'
        : 'sandbox';

  useEffect(() => {
    hydrateOutlineViewState();
  }, [hydrateOutlineViewState, currentProjectPath]);

  const [pulseTarget, setPulseTarget] = useState<string | null>(null);
  const [forceExpandRequest, setForceExpandRequest] = useState<{
    unitId: string;
    seq: number;
  } | null>(null);
  const lastForcedJumpRef = useRef<typeof outlineJumpTarget>(null);
  const requestExpandUnit = useCallback((unitId: string) => {
    setForceExpandRequest((prev) => ({ unitId, seq: (prev?.seq ?? 0) + 1 }));
  }, []);
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
    },
    [],
  );

  const [activePhaseId, setActivePhaseId] = useState<string | null>(getRecordedActivePhase());
  const trackActivePhase = useCallback((id: string) => {
    recordActivePhase(id);
    setActivePhaseId(id);
  }, []);
  const appliedOutlineRef = useRef<OutlineV2 | undefined>(undefined);
  const appliedEpisodesRef = useRef<unknown>(undefined);

  const [storyType, setStoryType, storyTypeRef] = useSyncedState('');
  const [writingStyle, setWritingStyle, writingStyleRef] = useSyncedState('');
  const [mainGoal, setMainGoal, mainGoalRef] = useSyncedState('');
  const [centralConflict, setCentralConflict, centralConflictRef] = useSyncedState('');
  const [endingDirection, setEndingDirection, endingDirectionRef] = useSyncedState('');
  const [openingAnchor, setOpeningAnchor, openingAnchorRef] = useSyncedState<OpeningAnchor>({});
  const [endingAnchor, setEndingAnchor, endingAnchorRef] = useSyncedState<EndingAnchor>({});
  const [phases, setPhases, phasesRef] = useSyncedState<OutlinePhase[]>([]);
  const [rootStoryUnits, setRootStoryUnits, rootStoryUnitsRef] = useSyncedState<
    StoryUnit[] | undefined
  >(undefined);
  const [characters, setCharacters, charactersRef] = useSyncedState('');
  const [arcDesignNotes, setArcDesignNotes, arcDesignNotesRef] = useSyncedState('');
  const [pacingDesignNotes, setPacingDesignNotes, pacingDesignNotesRef] = useSyncedState('');
  const [turningPoints, setTurningPoints, turningPointsRef] = useSyncedState<KeyedTurningPoint[]>(
    [],
  );
  const [constraints, setConstraints, constraintsRef] = useSyncedState<KeyedItem[]>([]);
  const [focusTitleRequest, setFocusTitleRequest] = useState(false);
  const consumeTitleFocus = useCallback(() => setFocusTitleRequest(false), []);

  const userEditedRef = useRef(false);
  const ownerProjectPathRef = useRef<string | null>(currentProjectPath);
  const prevProjectPathRef = useRef<string | null>(currentProjectPath);
  const isSandboxRef = useRef(isSandboxShowcase);
  isSandboxRef.current = isSandboxShowcase;
  const outlineLockedRef = useRef(outlineLocked);
  outlineLockedRef.current = outlineLocked;
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const lastWrittenRef = useRef<OutlineV2 | undefined>(undefined);
  const latestEpisodesRef = useRef<unknown>(episodeOutlines);
  const lastStoreEpisodesRef = useRef<unknown>(episodeOutlines);
  if (episodeOutlines !== lastStoreEpisodesRef.current) {
    lastStoreEpisodesRef.current = episodeOutlines;
    latestEpisodesRef.current = episodeOutlines;
  }

  const resetAllLocalOutlineState = useCallback(() => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = undefined;
    }
    userEditedRef.current = false;
    lastWrittenRef.current = undefined;
    appliedOutlineRef.current = undefined;
    appliedEpisodesRef.current = undefined;
    setStoryType('');
    setWritingStyle('');
    setMainGoal('');
    setCentralConflict('');
    setEndingDirection('');
    setOpeningAnchor({});
    setEndingAnchor({});
    setPhases([]);
    setRootStoryUnits(undefined);
    setCharacters('');
    setArcDesignNotes('');
    setPacingDesignNotes('');
    setTurningPoints([]);
    setConstraints([]);
  }, [
    setArcDesignNotes,
    setCentralConflict,
    setCharacters,
    setConstraints,
    setEndingAnchor,
    setEndingDirection,
    setMainGoal,
    setOpeningAnchor,
    setPacingDesignNotes,
    setPhases,
    setRootStoryUnits,
    setStoryType,
    setTurningPoints,
    setWritingStyle,
  ]);

  const buildOutline = (): OutlineV2 => {
    const normalizedOpening = normalizeOpeningAnchor(openingAnchorRef.current);
    const normalizedEnding = normalizeEndingAnchor(endingAnchorRef.current);
    // Wave 8 P0-03 & Batch 8A.3：完整保留根级 story_units 与任何既有的 V3 可选扩展键。
    const liveOutline = useAppStore.getState().creativeFields.outline;
    const baseOutline = (liveOutline !== undefined ? liveOutline : storeOutline) as
      | Record<string, unknown>
      | undefined;
    const {
      story_type: _storyType,
      writing_style: _writingStyle,
      main_goal: _mainGoal,
      central_conflict: _centralConflict,
      ending_direction: _endingDirection,
      opening_anchor: _openingAnchor,
      ending_anchor: _endingAnchor,
      phases: _phases,
      characters: _characters,
      arc_design_notes: _arcDesignNotes,
      pacing_design_notes: _pacingDesignNotes,
      major_turning_points: _majorTurningPoints,
      constraints: _constraints,
      story_units: preservedStoryUnits,
      ...preservedExtras
    } = baseOutline && typeof baseOutline === 'object' && !Array.isArray(baseOutline)
      ? baseOutline
      : {};
    const effectiveRootUnits =
      rootStoryUnitsRef.current !== undefined
        ? rootStoryUnitsRef.current
        : (preservedStoryUnits as OutlineV2['story_units']);
    return {
      ...preservedExtras,
      story_type: storyTypeRef.current || undefined,
      writing_style: writingStyleRef.current || undefined,
      main_goal: mainGoalRef.current || undefined,
      central_conflict: centralConflictRef.current || undefined,
      ending_direction: endingDirectionRef.current || undefined,
      ...(normalizedOpening ? { opening_anchor: normalizedOpening } : {}),
      ...(normalizedEnding ? { ending_anchor: normalizedEnding } : {}),
      phases: phasesRef.current,
      ...(effectiveRootUnits !== undefined ? { story_units: effectiveRootUnits } : {}),
      characters: charactersRef.current || undefined,
      arc_design_notes: arcDesignNotesRef.current || undefined,
      pacing_design_notes: pacingDesignNotesRef.current || undefined,
      major_turning_points: toTurningPoints(turningPointsRef.current),
      constraints: toStrings(constraintsRef.current),
    };
  };
  const latestRef = useRef<OutlineV2>(buildOutline());
  latestRef.current = buildOutline();

  const hasPendingOwnerEdit = () => {
    const livePath = useAppStore.getState().currentProject?.path ?? null;
    const ownerPath = ownerProjectPathRef.current;
    const ownerMatches =
      (!ownerPath && !livePath) ||
      (Boolean(ownerPath && livePath) && sameProjectPath(livePath, ownerPath));
    return (
      ownerMatches && !isSandboxRef.current && userEditedRef.current && projectDocumentHydrated
    );
  };
  const hasPendingOwnerEditRef = useRef(hasPendingOwnerEdit);
  hasPendingOwnerEditRef.current = hasPendingOwnerEdit;

  // Coalesce high-frequency phase draft edits into at most one React setState per animation frame
  // while keeping phasesRef.current synchronous for flushRef / registerEditorContentFlush barriers.
  const phaseRafRef = useRef<number | null>(null);
  const pendingPhasePatchesRef = useRef<Map<string, Partial<OutlinePhase>>>(new Map());
  const flushPendingPhasePatches = useCallback(() => {
    if (phaseRafRef.current !== null) {
      cancelAnimationFrame(phaseRafRef.current);
      phaseRafRef.current = null;
    }
    const patches = pendingPhasePatchesRef.current;
    if (patches.size === 0) return;
    pendingPhasePatchesRef.current = new Map();
    setPhases((prev) => prev.map((p) => (patches.has(p.id) ? { ...p, ...patches.get(p.id)! } : p)));
  }, [setPhases]);
  const flushPendingPhasePatchesRef = useRef(flushPendingPhasePatches);
  flushPendingPhasePatchesRef.current = flushPendingPhasePatches;

  const flush = () => {
    flushPendingPhasePatchesRef.current();
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = undefined;
    }
    if (!hasPendingOwnerEdit()) {
      userEditedRef.current = false;
      return;
    }
    const next = buildOutline();
    latestRef.current = next;
    lastWrittenRef.current = next;
    userEditedRef.current = false;
    updateField('outline', next);
  };
  const flushRef = useRef(flush);
  flushRef.current = flush;

  useEffect(() => {
    const prev = prevProjectPathRef.current;
    const same =
      (!prev && !currentProjectPath) ||
      (Boolean(prev && currentProjectPath) && sameProjectPath(prev, currentProjectPath));
    if (!same) {
      flushRef.current();
      prevProjectPathRef.current = currentProjectPath;
      ownerProjectPathRef.current = currentProjectPath;
      resetAllLocalOutlineState();
    }
  }, [currentProjectPath, resetAllLocalOutlineState]);

  useEffect(() => {
    if (storeOutline && storeOutline === lastWrittenRef.current) return;
    if (userEditedRef.current) return;
    if (!storeOutline) {
      resetAllLocalOutlineState();
      return;
    }
    if (appliedOutlineRef.current) {
      const changed = latestChangedPhaseId(appliedOutlineRef.current.phases, storeOutline.phases);
      if (changed) trackActivePhase(changed);
    }
    appliedOutlineRef.current = storeOutline;
    setStoryType(storeOutline.story_type ?? '');
    setWritingStyle(storeOutline.writing_style ?? '');
    setMainGoal(storeOutline.main_goal ?? '');
    setCentralConflict(storeOutline.central_conflict ?? '');
    setEndingDirection(storeOutline.ending_direction ?? '');
    setOpeningAnchor({
      premise_snapshot: storeOutline.opening_anchor?.premise_snapshot ?? '',
      inciting_conflict: storeOutline.opening_anchor?.inciting_conflict ?? '',
      protagonist_start_state: storeOutline.opening_anchor?.protagonist_start_state ?? '',
      opening_hook: storeOutline.opening_anchor?.opening_hook ?? '',
    });
    setEndingAnchor({
      finale_snapshot: storeOutline.ending_anchor?.finale_snapshot ?? '',
      resolution_method: storeOutline.ending_anchor?.resolution_method ?? '',
      protagonist_end_state: storeOutline.ending_anchor?.protagonist_end_state ?? '',
      emotional_aftertaste: storeOutline.ending_anchor?.emotional_aftertaste ?? '',
    });
    setPhases(Array.isArray(storeOutline.phases) ? storeOutline.phases : []);
    setRootStoryUnits(
      Array.isArray(storeOutline.story_units) ? storeOutline.story_units : undefined,
    );
    setCharacters(storeOutline.characters ?? '');
    setArcDesignNotes(storeOutline.arc_design_notes ?? '');
    setPacingDesignNotes(storeOutline.pacing_design_notes ?? '');
    setTurningPoints(toKeyedTurningPoints(storeOutline.major_turning_points));
    setConstraints(toKeyed(storeOutline.constraints ?? []));
  }, [storeOutline, currentProjectPath, resetAllLocalOutlineState, trackActivePhase]);

  useEffect(() => {
    if (appliedEpisodesRef.current !== undefined) {
      const phase = latestChangedEpisodePhase(appliedEpisodesRef.current, episodeOutlines);
      if (phase) trackActivePhase(phase);
    }
    appliedEpisodesRef.current = episodeOutlines;
  }, [episodeOutlines, trackActivePhase]);

  const markEdited = useCallback(() => {
    if (isSandboxRef.current || outlineLockedRef.current) return;
    userEditedRef.current = true;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => flushRef.current(), DEBOUNCE_MS);
  }, []);

  useEffect(() => {
    const unregisterFlush = registerEditorContentFlush(() => flushRef.current());
    const unregisterPending = registerPendingEdit(() => flushRef.current(), {
      id: 'outline-editor',
      isDirty: () => hasPendingOwnerEditRef.current(),
    });
    return () => {
      unregisterFlush();
      unregisterPending();
      flushRef.current();
    };
  }, []);

  const outlineRootRef = useRef<HTMLDivElement | null>(null);
  const canUndoRef = useRef(canUndo);
  canUndoRef.current = canUndo;
  const canRedoRef = useRef(canRedo);
  canRedoRef.current = canRedo;
  const undoFieldRef = useRef(undoField);
  undoFieldRef.current = undoField;
  const redoFieldRef = useRef(redoField);
  redoFieldRef.current = redoField;

  useOutlineHistoryBinding({
    hydrated: projectDocumentHydrated,
    rootRef: outlineRootRef,
    isSandboxRef,
    canUndoRef,
    canRedoRef,
    flushRef,
    undoFieldRef,
    redoFieldRef,
  });

  const resolveLatestEpisodes = () => {
    const storeEps = useAppStore.getState().creativeFields.episode_outlines;
    if (storeEps !== lastStoreEpisodesRef.current) {
      lastStoreEpisodesRef.current = storeEps;
      latestEpisodesRef.current = storeEps;
    }
    return latestEpisodesRef.current;
  };

  const allEpisodesList = useMemo<EpisodeOutline[]>(() => {
    if (!Array.isArray(episodeOutlines)) return [];
    return (episodeOutlines as EpisodeOutline[])
      .filter((e) => Boolean(e && typeof e === 'object' && typeof e.id === 'string'))
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  }, [episodeOutlines]);

  const episodeCountByPhase = useMemo(() => {
    const map = new Map<string, number>();
    for (const ep of allEpisodesList) {
      if (ep.phase_ref) map.set(ep.phase_ref, (map.get(ep.phase_ref) ?? 0) + 1);
    }
    return map;
  }, [allEpisodesList]);

  const liveOutlineContainer = useMemo(
    () => ({ phases, story_units: rootStoryUnits }),
    [phases, rootStoryUnits],
  );

  const allStoryUnits = useMemo(
    () => collectAllStoryUnits(liveOutlineContainer),
    [liveOutlineContainer],
  );

  const handleUpdateEpisode = useCallback(
    (episodeId: string, patch: EpisodeUpdatePatch) => {
      if (episodesLocked) {
        if (isSandboxShowcase) notifySandboxReadonly(resolvedLocale);
        return;
      }
      const current = resolveLatestEpisodes();
      const next = projectEpisodeUpdate(current, episodeId, patch);
      if (next === null) return;
      latestEpisodesRef.current = next;
      updateField('episode_outlines', next);
    },
    [episodesLocked, isSandboxShowcase, resolvedLocale, updateField],
  );

  const handleAddEpisode = useCallback(
    (phaseId: string) => {
      if (episodesLocked) {
        if (isSandboxShowcase) notifySandboxReadonly(resolvedLocale);
        return;
      }
      const current = resolveLatestEpisodes();
      const next = projectEpisodeAdd(current, phaseId, t('outline.newEpisodeTitle'));
      if (next === null) return;
      latestEpisodesRef.current = next;
      updateField('episode_outlines', next);
    },
    [episodesLocked, isSandboxShowcase, resolvedLocale, updateField, t],
  );

  const handleAddEpisodeInUnit = useCallback(
    (phaseId: string, unitId?: string): string | null => {
      if (episodesLocked) {
        if (isSandboxShowcase) notifySandboxReadonly(resolvedLocale);
        return null;
      }
      const current = resolveLatestEpisodes();
      const res = projectEpisodeAddInUnit(current, phaseId, t('outline.newEpisodeTitle'), {
        unitId,
      });
      if (res === null) return null;
      latestEpisodesRef.current = res.next;
      updateField('episode_outlines', res.next);
      return res.createdId;
    },
    [episodesLocked, isSandboxShowcase, resolvedLocale, updateField, t],
  );

  const handleReorderEpisodes = useCallback(
    (scopedEpisodes: readonly EpisodeOutline[], fromIndex: number, toIndex: number) => {
      if (episodesLocked) {
        if (isSandboxShowcase) notifySandboxReadonly(resolvedLocale);
        return;
      }
      const current = resolveLatestEpisodes();
      const next = projectEpisodeReorder(current, scopedEpisodes, fromIndex, toIndex);
      if (next === null || next === current) return;
      latestEpisodesRef.current = next;
      updateField('episode_outlines', next);
    },
    [episodesLocked, isSandboxShowcase, resolvedLocale, updateField],
  );

  const handleAssignEpisodesToUnit = useCallback(
    (episodeIds: readonly string[], unitId: string | null) => {
      if (episodesLocked) {
        if (isSandboxShowcase) notifySandboxReadonly(resolvedLocale);
        return;
      }
      const current = resolveLatestEpisodes();
      const next = projectAssignEpisodesToUnit(current, episodeIds, unitId);
      if (next === null || next === current) return;
      latestEpisodesRef.current = next;
      updateField('episode_outlines', next);
    },
    [episodesLocked, isSandboxShowcase, resolvedLocale, updateField],
  );

  const handleRemoveEpisode = useCallback(
    (episode: EpisodeOutline) => {
      if (episodesLocked) {
        if (isSandboxShowcase) notifySandboxReadonly(resolvedLocale);
        return;
      }
      const targetPath = useAppStore.getState().currentProject?.path ?? currentProjectPath;
      if (!targetPath) return;
      ensureSafeDeletePortalMounted();
      useSafeDeleteStore.getState().openSafeDelete({
        projectPath: targetPath,
        target: { kind: 'episode', id: episode.id, label: episode.title || episode.id },
        onCompleted: () => {
          const cur = useOutlineViewStore.getState().inspectorTarget;
          if (cur?.kind === 'episode' && cur.episodeId === episode.id)
            setOutlineInspectorTarget(null);
        },
      });
    },
    [
      currentProjectPath,
      episodesLocked,
      isSandboxShowcase,
      resolvedLocale,
      setOutlineInspectorTarget,
    ],
  );

  const handleRefineEpisodes = useCallback(
    (phaseTitle: string) => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(resolvedLocale);
        return;
      }
      void sendAgentMessage(t('outline.refineEpisodesMessage', { phase: phaseTitle }));
    },
    [isSandboxShowcase, resolvedLocale, sendAgentMessage, t],
  );

  const handlePolishField = useCallback(
    (fieldLabel: string, value: string) => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(resolvedLocale);
        return;
      }
      void sendAgentMessage(t('outline.polishFieldMessage', { field: fieldLabel, value }));
    },
    [isSandboxShowcase, resolvedLocale, sendAgentMessage, t],
  );

  // Wave 8A Batch 8A.3：解除 SceneNode 存在性限制！任何章纲无论是否已拆场景均永远可跳结构页。
  const canResolveEpisodeStructure = useCallback((_ep: EpisodeOutline) => true, []);

  const handleViewEpisodeStructure = useCallback(
    (ep: EpisodeOutline) => {
      const liveGraph = useAppStore.getState().creativeFields.scene_graph;
      const fallbackPhaseId = ep.phase_ref ?? phasesRef.current[0]?.id ?? '';
      const focus = buildEpisodeStructureFocus(fallbackPhaseId, ep, liveGraph);
      setStructureChapterFocus(focus);
      const firstSceneId = findFirstSceneIdForChapter(liveGraph, ep.index);
      if (firstSceneId) {
        setFocusIssueTargets([{ kind: 'node', id: firstSceneId }]);
      }
      setActivePage('structure');
    },
    [setStructureChapterFocus, setFocusIssueTargets, setActivePage, phasesRef],
  );

  const handleJumpStructureUnit = useCallback(
    (unit: ResolvedStoryUnit) => {
      const liveGraph = useAppStore.getState().creativeFields.scene_graph;
      const phaseId = unit.phase_ref ?? phasesRef.current[0]?.id ?? '';
      const phaseEps = episodesForPhase(latestEpisodesRef.current, phaseId);
      const unitEps = phaseEps.filter(
        (ep) =>
          resolveEpisodeUnitRef(ep as { unit_ref?: unknown; story_unit_id?: unknown }) === unit.id,
      );
      const focus = buildUnitStructureFocus(phaseId, unit, unitEps, phaseEps, liveGraph);
      setStructureChapterFocus(focus);
      setActivePage('structure');
    },
    [setStructureChapterFocus, setActivePage, phasesRef],
  );

  const handleFocusAtlasPhase = useCallback(
    (phase: OutlinePhase) => {
      if (!currentProjectPath) return;
      focusWorldMap(
        currentProjectPath,
        {
          kind: 'phase-stage',
          phaseId: phase.id,
          ...(phase.map_location_refs?.length ? { locationRefs: phase.map_location_refs } : {}),
        },
        {
          returnOrigin: {
            page: 'outline',
            label: phase.title?.trim() || t('outlinePage.title'),
            contextId: phase.id,
          },
        },
      );
    },
    [currentProjectPath, focusWorldMap, t],
  );

  const handleFocusAtlasUnitRoute = useCallback(
    (unit: ResolvedStoryUnit) => {
      if (!currentProjectPath) return;
      const phaseId = unit.phase_ref ?? phasesRef.current[0]?.id ?? '';
      const ownerPhase = phasesRef.current.find((p) => p.id === phaseId);
      focusWorldMap(
        currentProjectPath,
        {
          kind: 'story-unit-route',
          phaseId,
          unitId: unit.id,
          ...(ownerPhase?.map_location_refs?.length
            ? { locationRefs: ownerPhase.map_location_refs }
            : {}),
        },
        {
          returnOrigin: {
            page: 'outline',
            label: unit.title,
            contextId: unit.id,
          },
        },
      );
    },
    [currentProjectPath, focusWorldMap, phasesRef],
  );

  const handleDiscussEpisode = useCallback(
    (ep: EpisodeOutline) => {
      if (isSandboxShowcase) {
        notifySandboxReadonly(resolvedLocale);
        return;
      }
      void sendAgentMessage(
        t('outline.discussEpisodeMessage', {
          index: (ep.index ?? 0) + 1,
          title: ep.title,
        }),
      );
    },
    [isSandboxShowcase, resolvedLocale, sendAgentMessage, t],
  );

  const jumpToScene = useCallback(
    (sceneId: string) => {
      setFocusIssueTargets([{ kind: 'node', id: sceneId }]);
      setActivePage('structure');
    },
    [setFocusIssueTargets, setActivePage],
  );

  const jumpToTimeline = useCallback(() => {
    setActivePage('structure');
  }, [setActivePage]);

  const scrollToAnchor = useCallback((key: string, block: ScrollLogicalPosition = 'start') => {
    document.getElementById(`outline-anchor-${key}`)?.scrollIntoView({
      behavior: isReducedMotion() ? 'auto' : 'smooth',
      block,
    });
    setPulseTarget(key);
    if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
    pulseTimerRef.current = setTimeout(() => setPulseTarget(null), PULSE_MS);
  }, []);

  // ── 选中阶段派生 ──
  const persistedSelectedId =
    outlineView.selectedPhaseId !== null && phases.some((p) => p.id === outlineView.selectedPhaseId)
      ? outlineView.selectedPhaseId
      : null;
  const softSelectedId =
    activePhaseId && phases.some((p) => p.id === activePhaseId)
      ? activePhaseId
      : (phases[0]?.id ?? null);
  const selectedPhaseId = persistedSelectedId ?? softSelectedId;
  const selectedPhaseIndex = selectedPhaseId
    ? phases.findIndex((p) => p.id === selectedPhaseId)
    : -1;
  const activePhase = selectedPhaseIndex >= 0 ? phases[selectedPhaseIndex]! : null;

  // ── 消费旧 outlineFocusTarget（PatchReview 跳转：phase / turningPoints / core）──
  useEffect(() => {
    if (!outlineFocusTarget || !viewHydrated) return;
    if (outlineFocusTarget.section === 'phase') {
      const targetId = outlineFocusTarget.id;
      if (!targetId) {
        clearOutlineFocusTarget();
        return;
      }
      if (!phases.some((p) => p.id === targetId)) {
        const storePhases = Array.isArray(storeOutline?.phases) ? storeOutline!.phases : [];
        if (!storePhases.some((p) => p.id === targetId)) clearOutlineFocusTarget();
        return;
      }
      selectOutlinePhase(targetId, { open: true });
      scrollToAnchor(`phase-${targetId}`, 'nearest');
      clearOutlineFocusTarget();
      return;
    }
    const anchorKey = outlineFocusTarget.section === 'turningPoints' ? 'turning-points' : 'core';
    if (activeViewMode !== 'grid') {
      setOutlineViewMode('grid');
      return; // 等下一帧切至全书分卷鸟瞰 DOM 就位后再滚动并清空
    }
    scrollToAnchor(anchorKey);
    clearOutlineFocusTarget();
  }, [
    outlineFocusTarget,
    viewHydrated,
    phases,
    storeOutline,
    activeViewMode,
    scrollToAnchor,
    clearOutlineFocusTarget,
    selectOutlinePhase,
    setOutlineViewMode,
  ]);

  // ── 消费 Wave 8A 新 outlineJumpTarget（结构页 / 蓄水池 / 伏笔雷达 → 沙盘直达卷/单元/单章）──
  useEffect(() => {
    if (!outlineJumpTarget || !viewHydrated) return;
    const storePhases = Array.isArray(storeOutline?.phases) ? storeOutline!.phases : [];
    const targetPhaseId = outlineJumpTarget.phaseId;

    if (targetPhaseId && !phases.some((p) => p.id === targetPhaseId)) {
      if (storePhases.some((p) => p.id === targetPhaseId)) return; // 等本地 phases 同步
      if (outlineJumpTarget.section === 'phase') {
        clearOutlineJumpTarget();
        return;
      }
    }

    if (activeViewMode !== 'sandbox') {
      setOutlineViewMode('sandbox');
      return;
    }

    if (outlineJumpTarget.section === 'phase') {
      selectOutlinePhase(outlineJumpTarget.phaseId, { open: false });
      scrollToAnchor(`phase-${outlineJumpTarget.phaseId}`, 'nearest');
      clearOutlineJumpTarget();
      return;
    }

    if (outlineJumpTarget.section === 'storyUnit') {
      const unit = allStoryUnits.find((u) => u.id === outlineJumpTarget.unitId);
      if (!unit) {
        clearOutlineJumpTarget();
        return;
      }
      const resolvedPhaseId =
        (phases.some((p) => p.id === targetPhaseId) ? targetPhaseId : undefined) ??
        (unit.phase_ref && phases.some((p) => p.id === unit.phase_ref)
          ? unit.phase_ref
          : undefined) ??
        phases[0]?.id;
      if (!resolvedPhaseId) {
        clearOutlineJumpTarget();
        return;
      }
      if (lastForcedJumpRef.current !== outlineJumpTarget) {
        lastForcedJumpRef.current = outlineJumpTarget;
        requestExpandUnit(unit.id);
      }
      if (selectedPhaseId !== resolvedPhaseId) {
        setOutlineInspectorTarget({ kind: 'storyUnit', phaseId: resolvedPhaseId, unitId: unit.id });
        return;
      }
      setOutlineInspectorTarget({ kind: 'storyUnit', phaseId: resolvedPhaseId, unitId: unit.id });
      if (!document.getElementById(`outline-anchor-unit-${unit.id}`)) {
        return;
      }
      scrollToAnchor(`unit-${unit.id}`, 'nearest');
      clearOutlineJumpTarget();
      return;
    }

    if (outlineJumpTarget.section === 'episode') {
      const ep =
        (outlineJumpTarget.episodeId
          ? allEpisodesList.find((e) => e.id === outlineJumpTarget.episodeId)
          : undefined) ??
        (typeof outlineJumpTarget.episodeIndex === 'number'
          ? allEpisodesList.find((e) => e.index === outlineJumpTarget.episodeIndex)
          : undefined);
      if (!ep) {
        clearOutlineJumpTarget();
        return;
      }
      const resolvedPhaseId =
        (ep.phase_ref && phases.some((p) => p.id === ep.phase_ref) ? ep.phase_ref : undefined) ??
        (phases.some((p) => p.id === targetPhaseId) ? targetPhaseId : undefined) ??
        phases[0]?.id;
      if (!resolvedPhaseId) {
        clearOutlineJumpTarget();
        return;
      }
      const unitRef = resolveEpisodeUnitRef(ep as { unit_ref?: unknown; story_unit_id?: unknown });
      if (unitRef && lastForcedJumpRef.current !== outlineJumpTarget) {
        lastForcedJumpRef.current = outlineJumpTarget;
        requestExpandUnit(unitRef);
      }
      setOutlineInspectorTarget({ kind: 'episode', phaseId: resolvedPhaseId, episodeId: ep.id });
      if (
        selectedPhaseId !== resolvedPhaseId ||
        !document.getElementById(`outline-anchor-episode-${ep.id}`)
      ) {
        return;
      }
      scrollToAnchor(`episode-${ep.id}`, 'nearest');
      clearOutlineJumpTarget();
    }
  }, [
    outlineJumpTarget,
    viewHydrated,
    phases,
    storeOutline,
    activeViewMode,
    selectedPhaseId,
    forceExpandRequest,
    requestExpandUnit,
    allStoryUnits,
    allEpisodesList,
    selectOutlinePhase,
    setOutlineViewMode,
    setOutlineInspectorTarget,
    scrollToAnchor,
    clearOutlineJumpTarget,
  ]);

  const phaseDrag = useDragReorder(phases, setPhases, markEdited, outlineLocked);
  const tpDrag = useDragReorder(turningPoints, setTurningPoints, markEdited, outlineLocked);
  const cDrag = useDragReorder(constraints, setConstraints, markEdited, outlineLocked);

  const activePhaseUnits = useMemo(
    () =>
      activePhase
        ? collectPhaseStoryUnits(liveOutlineContainer, activePhase.id, selectedPhaseIndex === 0)
        : [],
    [liveOutlineContainer, activePhase, selectedPhaseIndex],
  );

  // ── 右侧单层 DetailPane 目标解析（默认 null 收起不占屏）──
  const resolvedInspector = useMemo<ResolvedInspectorItem | null>(() => {
    if (inspectorTarget?.kind === 'storyUnit') {
      const unit = allStoryUnits.find((u) => u.id === inspectorTarget.unitId);
      if (unit) return { kind: 'storyUnit', phaseId: inspectorTarget.phaseId, unit };
    }
    if (inspectorTarget?.kind === 'episode') {
      const ep = allEpisodesList.find((e) => e.id === inspectorTarget.episodeId);
      if (ep) return { kind: 'episode', phaseId: inspectorTarget.phaseId, episode: ep };
    }
    if (inspectorTarget?.kind === 'phase') {
      const phase = phases.find((p) => p.id === inspectorTarget.phaseId);
      if (phase) return { kind: 'phase', phase };
    }
    // 兼容 W11c 持久化 detailOpen（或既有单测直接置 outlineView.detailOpen = true）
    if (outlineView.detailOpen && persistedSelectedId !== null) {
      const phase = phases.find((p) => p.id === persistedSelectedId);
      if (phase) return { kind: 'phase', phase };
    }
    return null;
  }, [
    inspectorTarget,
    allStoryUnits,
    allEpisodesList,
    phases,
    outlineView.detailOpen,
    persistedSelectedId,
  ]);

  const pane = useRetainedItem(resolvedInspector);

  const tpAnchors = useMemo(
    () =>
      anchorScenesForTurningPoints(
        turningPoints.map((tp) => tp.type),
        sceneGraph,
      ),
    [turningPoints, sceneGraph],
  );

  const updatePhase = useCallback(
    (id: string, patch: Partial<OutlinePhase>) => {
      if (outlineLocked) return;
      markEdited();
      trackActivePhase(id);
      phasesRef.current = phasesRef.current.map((p) => (p.id === id ? { ...p, ...patch } : p));
      const existing = pendingPhasePatchesRef.current.get(id);
      pendingPhasePatchesRef.current.set(id, existing ? { ...existing, ...patch } : patch);
      if (typeof requestAnimationFrame !== 'function') {
        flushPendingPhasePatchesRef.current();
        return;
      }
      if (phaseRafRef.current === null) {
        phaseRafRef.current = requestAnimationFrame(() => {
          flushPendingPhasePatchesRef.current();
        });
      }
    },
    [outlineLocked, markEdited, trackActivePhase],
  );

  // 统一小故事单元写通道（同时兼容分卷级 phase.story_units 与根级 outline.story_units）
  const handleAddStoryUnit = useCallback(
    (phaseId: string, initialTitle?: string): string | null => {
      if (outlineLocked) return null;
      const phase = phasesRef.current.find((p) => p.id === phaseId);
      if (!phase) return null;
      const existingCount = collectPhaseStoryUnits(
        { phases: phasesRef.current, story_units: rootStoryUnitsRef.current },
        phaseId,
        phasesRef.current[0]?.id === phaseId,
      ).length;
      const newId = `unit-${randomUUID().slice(0, 8)}`;
      const newUnit: StoryUnit = {
        id: newId,
        phase_ref: phaseId,
        title:
          initialTitle?.trim() ||
          t('outlinePage.storyUnits.defaultUnitTitle', { index: existingCount + 1 }),
        estimated_episodes: 5,
      };
      updatePhase(phaseId, {
        story_units: [...(phase.story_units ?? []), newUnit],
      });
      return newId;
    },
    [outlineLocked, phasesRef, rootStoryUnitsRef, t, updatePhase],
  );

  const handleUpdateStoryUnit = useCallback(
    (target: ResolvedStoryUnit, patch: Partial<StoryUnit>) => {
      if (outlineLocked) return;
      if (target.source === 'root') {
        markEdited();
        setRootStoryUnits((prev) =>
          (prev ?? []).map((u) => (u.id === target.id ? { ...u, ...patch, id: u.id } : u)),
        );
        return;
      }
      const ownerPhaseId =
        (typeof target.phaseIndex === 'number'
          ? phasesRef.current[target.phaseIndex]?.id
          : undefined) ?? target.phase_ref;
      if (!ownerPhaseId) return;
      const ownerPhase = phasesRef.current.find((p) => p.id === ownerPhaseId);
      if (!ownerPhase) return;
      updatePhase(ownerPhaseId, {
        story_units: (ownerPhase.story_units ?? []).map((u) =>
          u.id === target.id ? { ...u, ...patch, id: u.id } : u,
        ),
      });
    },
    [outlineLocked, markEdited, setRootStoryUnits, phasesRef, updatePhase],
  );

  const handleMoveStoryUnit = useCallback(
    (target: ResolvedStoryUnit, direction: -1 | 1) => {
      if (outlineLocked) return;
      if (target.source === 'root') {
        const list = rootStoryUnitsRef.current ?? [];
        const from = list.findIndex((u) => u.id === target.id);
        const to = from + direction;
        if (from < 0 || to < 0 || to >= list.length) return;
        markEdited();
        setRootStoryUnits(moveItem(list, from, to));
        return;
      }
      const ownerPhaseId =
        (typeof target.phaseIndex === 'number'
          ? phasesRef.current[target.phaseIndex]?.id
          : undefined) ?? target.phase_ref;
      if (!ownerPhaseId) return;
      const ownerPhase = phasesRef.current.find((p) => p.id === ownerPhaseId);
      if (!ownerPhase?.story_units) return;
      const from = ownerPhase.story_units.findIndex((u) => u.id === target.id);
      const to = from + direction;
      if (from < 0 || to < 0 || to >= ownerPhase.story_units.length) return;
      updatePhase(ownerPhaseId, { story_units: moveItem(ownerPhase.story_units, from, to) });
    },
    [outlineLocked, rootStoryUnitsRef, markEdited, setRootStoryUnits, phasesRef, updatePhase],
  );

  const handleRemoveStoryUnit = useCallback(
    (target: ResolvedStoryUnit) => {
      if (outlineLocked) {
        if (isSandboxShowcase) notifySandboxReadonly(resolvedLocale);
        return;
      }
      const targetPath = useAppStore.getState().currentProject?.path ?? currentProjectPath;
      if (targetPath) {
        ensureSafeDeletePortalMounted();
        useSafeDeleteStore.getState().openSafeDelete({
          projectPath: targetPath,
          target: { kind: 'story_unit', id: target.id, label: target.title || target.id },
          onCompleted: () => {
            const cur = useOutlineViewStore.getState().inspectorTarget;
            if (cur?.kind === 'storyUnit' && cur.unitId === target.id)
              setOutlineInspectorTarget(null);
          },
        });
        return;
      }
      if (target.source === 'root') {
        markEdited();
        setRootStoryUnits((prev) => {
          const n = (prev ?? []).filter((u) => u.id !== target.id);
          return n.length > 0 ? n : undefined;
        });
      } else {
        const ownerPhaseId =
          (typeof target.phaseIndex === 'number'
            ? phasesRef.current[target.phaseIndex]?.id
            : undefined) ?? target.phase_ref;
        const ownerPhase = ownerPhaseId
          ? phasesRef.current.find((p) => p.id === ownerPhaseId)
          : undefined;
        if (ownerPhaseId && ownerPhase) {
          const next = (ownerPhase.story_units ?? []).filter((u) => u.id !== target.id);
          updatePhase(ownerPhaseId, { story_units: next.length > 0 ? next : undefined });
        }
      }
      const curInspector = useOutlineViewStore.getState().inspectorTarget;
      if (curInspector?.kind === 'storyUnit' && curInspector.unitId === target.id)
        setOutlineInspectorTarget(null);
    },
    [
      currentProjectPath,
      isSandboxShowcase,
      markEdited,
      outlineLocked,
      phasesRef,
      resolvedLocale,
      setOutlineInspectorTarget,
      setRootStoryUnits,
      updatePhase,
    ],
  );

  const handleChangePhaseStoryUnits = useCallback(
    (phaseId: string, nextUnits: StoryUnit[]) => {
      if (outlineLocked) return;
      const isFirst = phasesRef.current[0]?.id === phaseId;
      const rootUnits = rootStoryUnitsRef.current ?? [];
      const rootOwnedIds = new Set(
        rootUnits
          .filter((u) => u.phase_ref === phaseId || (isFirst && !u.phase_ref))
          .map((u) => u.id),
      );
      const nextPhaseUnits: StoryUnit[] = [];
      const nextRootForPhase: StoryUnit[] = [];
      for (const u of nextUnits) {
        const clean = stripResolvedMeta(u);
        if (rootOwnedIds.has(clean.id)) nextRootForPhase.push(clean);
        else nextPhaseUnits.push(clean);
      }
      updatePhase(phaseId, { story_units: nextPhaseUnits.length > 0 ? nextPhaseUnits : undefined });
      if (rootOwnedIds.size > 0) {
        const otherRoot = rootUnits.filter((u) => !rootOwnedIds.has(u.id));
        const mergedRoot = [...otherRoot, ...nextRootForPhase];
        setRootStoryUnits(mergedRoot.length > 0 ? mergedRoot : undefined);
      }
    },
    [outlineLocked, phasesRef, rootStoryUnitsRef, updatePhase, setRootStoryUnits],
  );

  if (!projectDocumentHydrated) {
    return (
      <div className="outline-page">
        <PanelLoading className="outline-loading" rows={6} twoLine />
      </div>
    );
  }

  const handleUndo = () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    flushRef.current();
    undoField(OUTLINE_UNDO_SCOPE);
  };
  const handleRedo = () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    flushRef.current();
    redoField(OUTLINE_UNDO_SCOPE);
  };

  const addPhase = () => {
    if (outlineLocked) return;
    markEdited();
    const id = genId();
    setPhases((prev) => [...prev, { id, title: t('outline.newPhase') }]);
    selectOutlinePhase(id, { open: activeViewMode === 'grid' });
    if (activeViewMode === 'grid') setFocusTitleRequest(true);
  };

  const removePhase = (phase: OutlinePhase) => {
    if (outlineLocked) {
      if (isSandboxShowcase) notifySandboxReadonly(resolvedLocale);
      return;
    }
    const targetPath = useAppStore.getState().currentProject?.path ?? currentProjectPath;
    if (!targetPath) return;
    ensureSafeDeletePortalMounted();
    useSafeDeleteStore.getState().openSafeDelete({
      projectPath: targetPath,
      target: { kind: 'volume', id: phase.id, label: phase.title?.trim() || phase.id },
      onCompleted: () => {
        if (useOutlineViewStore.getState().outlineView.selectedPhaseId === phase.id)
          selectOutlinePhase(null);
      },
    });
  };

  const selectPhaseOpenPane = (id: string) => selectOutlinePhase(id, { open: true });
  const selectPhaseSandbox = (id: string) => selectOutlinePhase(id, { open: false });

  const addTurningPoint = () => {
    if (outlineLocked) return;
    markEdited();
    setTurningPoints((prev) => [
      ...prev,
      { id: randomUUID(), type: 'core-anchor', label: '', description: '' },
    ]);
  };
  const updateTurningPoint = (i: number, patch: Partial<KeyedTurningPoint>) => {
    if (outlineLocked) return;
    markEdited();
    setTurningPoints((prev) => prev.map((tp, idx) => (idx === i ? { ...tp, ...patch } : tp)));
  };
  const removeTurningPoint = async (i: number) => {
    if (outlineLocked) return;
    const target = turningPointsRef.current[i];
    if (!target) return;
    if (target.label.trim() !== '' || target.description.trim() !== '') {
      const confirmed = await useConfirmStore.getState().requestConfirm({
        title: t('outlinePage.removeTurningPointConfirmTitle'),
        message: t('outlinePage.removeTurningPointConfirm', {
          title: target.label.trim() || t('outlinePage.untitled'),
        }),
        variant: 'danger',
        confirmLabel: t('outlinePage.remove'),
      });
      if (!confirmed) return;
      if (useAppStore.getState().fieldMetadata.outline?.locked ?? false) return;
    }
    markEdited();
    setTurningPoints((prev) => prev.filter((tp) => tp.id !== target.id));
  };

  const addConstraint = () => {
    if (outlineLocked) return;
    markEdited();
    setConstraints((prev) => [...prev, { id: randomUUID(), text: '' }]);
  };
  const updateConstraint = (i: number, v: string) => {
    if (outlineLocked) return;
    markEdited();
    setConstraints((prev) => prev.map((c, idx) => (idx === i ? { ...c, text: v } : c)));
  };
  const removeConstraint = async (i: number) => {
    if (outlineLocked) return;
    const target = constraintsRef.current[i];
    if (!target) return;
    if (target.text.trim() !== '') {
      const confirmed = await useConfirmStore.getState().requestConfirm({
        title: t('outlinePage.removeConstraintConfirmTitle'),
        message: t('outlinePage.removeConstraintConfirm', { title: target.text.trim() }),
        variant: 'danger',
        confirmLabel: t('outlinePage.remove'),
      });
      if (!confirmed) return;
      if (useAppStore.getState().fieldMetadata.outline?.locked ?? false) return;
    }
    markEdited();
    setConstraints((prev) => prev.filter((c) => c.id !== target.id));
  };

  const polishTitle = outlineLocked ? t('outline.lockedAiHint') : t('outline.aiPolish');
  const coreField = (
    labelKey: string,
    placeholderKey: string,
    value: string,
    setValue: (v: string) => void,
    fieldKey: string,
  ) => {
    const label = t(labelKey);
    const inputId = `outline-core-${fieldKey}`;
    return (
      <div className="outline-core-field" data-field={fieldKey}>
        <div className="outline-core-label-row">
          <label className="outline-core-label" htmlFor={inputId}>
            {label}
          </label>
          <Button
            className={`outline-ai-polish${outlineLocked ? ' is-locked' : ''}`}
            appearance="subtle"
            size="small"
            icon={<FluentIcon name="sparkle" />}
            disabled={aiDisabled || outlineLocked}
            title={polishTitle}
            aria-label={`${t('outline.aiPolish')}: ${label}`}
            onClick={() => handlePolishField(label, value)}
          />
        </div>
        <AutoGrowTextarea
          id={inputId}
          rows={2}
          textareaClassName="outline-core-textarea"
          value={value}
          readOnly={outlineLocked}
          placeholder={t(placeholderKey)}
          onChange={(e) => {
            if (outlineLocked) {
              if (isSandboxShowcase) notifySandboxReadonly(resolvedLocale);
              return;
            }
            markEdited();
            setValue(e.target.value);
          }}
        />
      </div>
    );
  };

  const draftValue: Record<OutlineDraftKey, [string, (v: string) => void]> = {
    characters: [characters, setCharacters],
    arc: [arcDesignNotes, setArcDesignNotes],
    pacing: [pacingDesignNotes, setPacingDesignNotes],
  };

  const closeInspector = () => {
    setOutlineInspectorTarget(null);
    setOutlineDetailOpen(false);
  };

  const paneDisplay = pane.display;
  const activeRulePhase = activePhase ?? phases[0] ?? null;
  const outlineDeepInquiryTarget = (() => {
    if (resolvedInspector?.kind === 'episode') {
      const ep = resolvedInspector.episode;
      const title = ep.title?.trim() || t('outlinePage.untitled');
      const summary = (ep.summary || ep.core_event || ep.purpose || ep.hook || '').trim();
      return { kind: t('outlinePage.deepInquiryKindEpisode'), title, summary };
    }
    if (resolvedInspector?.kind === 'storyUnit') {
      const unit = resolvedInspector.unit;
      const title = unit.title?.trim() || t('outlinePage.untitled');
      const u = unit as { goal?: string; summary?: string; climax?: string; hook?: string };
      const summary = (u.goal || u.summary || u.climax || u.hook || '').trim();
      return { kind: t('outlinePage.deepInquiryKindUnit'), title, summary };
    }
    const targetPhase =
      resolvedInspector?.kind === 'phase' ? resolvedInspector.phase : activeRulePhase;
    if (targetPhase) {
      const title = targetPhase.title?.trim() || t('outlinePage.untitled');
      const summary = (targetPhase.goal || targetPhase.climax || targetPhase.hook || '').trim();
      return { kind: t('outlinePage.deepInquiryKindPhase'), title, summary };
    }
    const bookSummary = (centralConflict || mainGoal || endingDirection || '').trim();
    if (bookSummary) {
      return {
        kind: t('outlinePage.title'),
        title: currentProject?.name?.trim() || t('outlinePage.title'),
        summary: bookSummary,
      };
    }
    return null;
  })();

  const handleDeepInquiryOutline = () => {
    if (!outlineDeepInquiryTarget) return;
    const summary = outlineDeepInquiryTarget.summary.slice(0, 240);
    const prompt = summary
      ? t('outlinePage.deepInquiryPromptWithSummary', {
          kind: outlineDeepInquiryTarget.kind,
          title: outlineDeepInquiryTarget.title,
          summary,
        })
      : t('outlinePage.deepInquiryPrompt', {
          kind: outlineDeepInquiryTarget.kind,
          title: outlineDeepInquiryTarget.title,
        });
    dispatchDeepCreativeHandoff({
      target: 'leader_chat',
      sourceLabel: `${outlineDeepInquiryTarget.kind} · ${outlineDeepInquiryTarget.title}`,
      prompt,
    });
  };

  return (
    <div
      ref={outlineRootRef}
      className="outline-page closure-detail-host"
      data-detail-open={pane.open ? 'true' : undefined}
      data-view-mode={activeViewMode}
    >
      <div className="outline-main">
        <header className="outline-page-header">
          <h1 className="outline-page-title">{t('outlinePage.title')}</h1>

          <div
            className="outline-mode-switch"
            role="tablist"
            aria-label={t('outlinePage.v3.modeSwitchAria')}
            data-testid="outline-view-mode-switch"
          >
            <Button
              size="small"
              role="tab"
              aria-selected={activeViewMode === 'sandbox'}
              appearance={activeViewMode === 'sandbox' ? 'primary' : 'subtle'}
              data-testid="outline-mode-sandbox-btn"
              onClick={() => setOutlineViewMode('sandbox')}
            >
              {t('outlinePage.v3.modeSandbox')}
            </Button>
            <Button
              size="small"
              role="tab"
              aria-selected={activeViewMode === 'grid'}
              appearance={activeViewMode === 'grid' ? 'primary' : 'subtle'}
              icon={<FluentIcon name="grid" />}
              data-testid="outline-mode-grid-btn"
              onClick={() => setOutlineViewMode('grid')}
            >
              {t('outlinePage.v3.modeGrid')}
            </Button>
          </div>

          {outlineDeepInquiryTarget && (
            <Tooltip
              label={t('outlinePage.deepInquiryGapHint', { title: outlineDeepInquiryTarget.title })}
            >
              <Button
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="sparkle" />}
                data-testid="outline-deep-inquiry-gap-btn"
                onClick={handleDeepInquiryOutline}
              >
                {t('outlinePage.deepInquiryGapBtn')}
              </Button>
            </Tooltip>
          )}

          <OutlineFieldStatus
            meta={outlineMeta}
            locked={outlineLocked}
            canUndo={canUndo && !isSandboxShowcase}
            canRedo={canRedo && !isSandboxShowcase}
            onUndo={handleUndo}
            onRedo={handleRedo}
            onToggleLock={() => {
              if (isSandboxShowcase) {
                notifySandboxReadonly(resolvedLocale);
                return;
              }
              toggleFieldLock('outline');
            }}
            undoLabel={t('outlinePage.undo')}
            redoLabel={t('outlinePage.redo')}
            undoHint={t('outlinePage.undoHint')}
            groupLabel={t('outlinePage.commandsLabel')}
            t={t}
          />
        </header>

        <div className="outline-scroll">
          <div
            className={`outline-content${activeViewMode === 'sandbox' ? ' outline-content--sandbox' : ''}`}
          >
            {isSandboxShowcase ? (
              <MessageBar
                intent="info"
                layout="multiline"
                className="outline-lockbar"
                role="status"
                data-testid="outline-sandbox-readonly-banner"
                data-outline-locked
              >
                <MessageBarBody>{t('outlinePage.sandboxReadonlyBanner')}</MessageBarBody>
              </MessageBar>
            ) : outlineLocked ? (
              <MessageBar
                intent="warning"
                layout="multiline"
                className="outline-lockbar"
                role="status"
                data-outline-locked
              >
                <MessageBarBody>{t('outlinePage.lockedBanner')}</MessageBarBody>
                <MessageBarActions>
                  <Button size="small" onClick={() => toggleFieldLock('outline')}>
                    {t('outlinePage.unlock')}
                  </Button>
                </MessageBarActions>
              </MessageBar>
            ) : null}

            <Ch13DualModeStrip
              phases={phases}
              storyUnitsCount={allStoryUnits.length}
              turningPointsCount={turningPoints.length}
              chapterCount={novelChaptersCount}
              projectScopeKey={currentProjectPath}
              locked={outlineLocked}
              onOpenPhase={selectPhaseOpenPane}
              t={t}
            />

            {activeViewMode === 'sandbox' ? (
              <OutlineSandboxView
                phases={phases}
                activePhase={activePhase}
                activePhaseIndex={selectedPhaseIndex}
                phaseUnits={activePhaseUnits}
                allStoryUnits={allStoryUnits}
                phaseEpisodes={activePhase ? episodesForPhase(episodeOutlines, activePhase.id) : []}
                allEpisodes={allEpisodesList}
                episodeCountByPhase={episodeCountByPhase}
                sceneGraph={sceneGraph}
                pulseTarget={pulseTarget}
                activeInspectorUnitId={
                  resolvedInspector?.kind === 'storyUnit' ? resolvedInspector.unit.id : null
                }
                activeInspectorEpisodeId={
                  resolvedInspector?.kind === 'episode' ? resolvedInspector.episode.id : null
                }
                forceExpandRequest={forceExpandRequest}
                outlineLocked={outlineLocked}
                episodesLocked={episodesLocked}
                aiDisabled={aiDisabled}
                canFocusAtlas={Boolean(currentProjectPath)}
                onSelectPhase={selectPhaseSandbox}
                onOpenPhaseSettings={selectPhaseOpenPane}
                onAddPhase={addPhase}
                onUpdatePhase={updatePhase}
                onSwitchToGrid={() => setOutlineViewMode('grid')}
                onFocusAtlasPhase={handleFocusAtlasPhase}
                onFocusAtlasUnitRoute={handleFocusAtlasUnitRoute}
                onAddUnit={handleAddStoryUnit}
                onMoveUnit={handleMoveStoryUnit}
                onRemoveUnit={handleRemoveStoryUnit}
                onOpenUnitInspector={(phaseId, unitId) =>
                  setOutlineInspectorTarget({ kind: 'storyUnit', phaseId, unitId })
                }
                onJumpStructureUnit={handleJumpStructureUnit}
                onAddEpisode={handleAddEpisodeInUnit}
                onUpdateEpisode={handleUpdateEpisode}
                onRemoveEpisode={(ep) => {
                  void handleRemoveEpisode(ep);
                }}
                onReorderEpisodes={handleReorderEpisodes}
                onAssignEpisodesToUnit={handleAssignEpisodesToUnit}
                onDiscussEpisode={handleDiscussEpisode}
                onOpenEpisodeInspector={(phaseId, episodeId) =>
                  setOutlineInspectorTarget({ kind: 'episode', phaseId, episodeId })
                }
                onJumpStructureEpisode={handleViewEpisodeStructure}
                t={t}
              />
            ) : (
              <>
                {/* ── 故事核心（全书分卷鸟瞰模式）── */}
                <section
                  id="outline-anchor-core"
                  className={`outline-section outline-core${pulseTarget === 'core' ? ' outline-pulse closure-outline-pulse' : ''}`}
                >
                  <OutlineSectionHeading title={t('outline.storyCore')} />
                  <div className="outline-core-tags">
                    <div className="outline-core-tag">
                      <label className="outline-core-label" htmlFor="outline-core-story-type">
                        {t('outline.storyType')}
                      </label>
                      <AutoGrowTextarea
                        id="outline-core-story-type"
                        rows={1}
                        textareaClassName="outline-tag-input outline-core-textarea"
                        value={storyType}
                        readOnly={outlineLocked}
                        placeholder={t('outline.storyTypePlaceholder')}
                        onChange={(e) => {
                          if (outlineLocked) {
                            if (isSandboxShowcase) notifySandboxReadonly(resolvedLocale);
                            return;
                          }
                          markEdited();
                          setStoryType(e.target.value);
                        }}
                      />
                    </div>
                    <div className="outline-core-tag">
                      <label className="outline-core-label" htmlFor="outline-core-writing-style">
                        {t('outline.writingStyle')}
                      </label>
                      <AutoGrowTextarea
                        id="outline-core-writing-style"
                        rows={1}
                        textareaClassName="outline-tag-input outline-core-textarea"
                        value={writingStyle}
                        readOnly={outlineLocked}
                        placeholder={t('outline.writingStylePlaceholder')}
                        onChange={(e) => {
                          if (outlineLocked) {
                            if (isSandboxShowcase) notifySandboxReadonly(resolvedLocale);
                            return;
                          }
                          markEdited();
                          setWritingStyle(e.target.value);
                        }}
                      />
                    </div>
                  </div>
                  <div className="outline-core-fields">
                    {coreField(
                      'outline.centralConflict',
                      'outline.centralConflictPlaceholder',
                      centralConflict,
                      setCentralConflict,
                      'central_conflict',
                    )}
                    {coreField(
                      'outline.mainGoal',
                      'outline.mainGoalPlaceholder',
                      mainGoal,
                      setMainGoal,
                      'main_goal',
                    )}
                    {coreField(
                      'outline.endingDirection',
                      'outline.endingDirectionPlaceholder',
                      endingDirection,
                      setEndingDirection,
                      'ending_direction',
                    )}
                  </div>
                  <OpeningEndingMirrorSection
                    openingAnchor={openingAnchor}
                    endingAnchor={endingAnchor}
                    centralConflict={centralConflict}
                    endingDirection={endingDirection}
                    locked={outlineLocked}
                    aiDisabled={aiDisabled}
                    onChangeOpening={(patch) => {
                      if (outlineLocked) return;
                      markEdited();
                      setOpeningAnchor((prev) => ({ ...prev, ...patch }));
                    }}
                    onChangeEnding={(patch) => {
                      if (outlineLocked) return;
                      markEdited();
                      setEndingAnchor((prev) => ({ ...prev, ...patch }));
                    }}
                    onPolishCell={handlePolishField}
                    onPolishMirrorPair={(prompt) => {
                      if (isSandboxShowcase) {
                        notifySandboxReadonly(resolvedLocale);
                        return;
                      }
                      void sendAgentMessage(prompt);
                    }}
                    t={t}
                  />
                </section>

                {/* ── 阶段：全书分卷鸟瞰卡片网格 ── */}
                <section id="outline-anchor-phases" className="outline-section outline-phases">
                  <OutlineSectionHeading
                    title={t('outline.phases')}
                    count={
                      phases.length > 0
                        ? t('outlinePage.phaseCount', { count: phases.length })
                        : undefined
                    }
                    hint={t('outlinePage.phasesHint')}
                  />
                  {phases.length === 0 ? (
                    <>
                      <EmptyState
                        className="outline-phases-empty"
                        size="compact"
                        iconName="book"
                        decorated={false}
                        title={t('outline.emptyPhasesTitle')}
                        description={t('outline.emptyPhasesBody')}
                      />
                      <Button
                        appearance="subtle"
                        className="outline-add-block"
                        icon={<FluentIcon name="add" />}
                        disabled={outlineLocked}
                        onClick={addPhase}
                      >
                        {t('outline.addPhase')}
                      </Button>
                    </>
                  ) : (
                    <div
                      className="outline-phase-grid"
                      role="list"
                      aria-label={t('outline.phases')}
                    >
                      {phases.map((phase, i) => (
                        <PhaseCard
                          key={phase.id}
                          phase={phase}
                          index={i}
                          selected={phase.id === selectedPhaseId}
                          sceneCount={countPhaseScenes(sceneGraph, phase.id)}
                          episodes={episodesForPhase(episodeOutlines, phase.id)}
                          pulse={pulseTarget === `phase-${phase.id}`}
                          locked={outlineLocked}
                          onSelect={selectPhaseOpenPane}
                          onRemove={(p) => {
                            void removePhase(p);
                          }}
                          onDragStart={phaseDrag.onDragStart(i)}
                          onDragOver={phaseDrag.onDragOver(i)}
                          onDragEnd={phaseDrag.onDragEnd}
                          moveMenu={{
                            prevTitle: i > 0 ? (phases[i - 1].title ?? '') : null,
                            nextTitle: i < phases.length - 1 ? (phases[i + 1].title ?? '') : null,
                            onMoveTo: (target: number) => phaseDrag.moveTo(i, target),
                          }}
                          t={t}
                        />
                      ))}
                      {!outlineLocked && (
                        <Button
                          appearance="subtle"
                          className="outline-add-block outline-phase-add"
                          icon={<FluentIcon name="add" />}
                          onClick={addPhase}
                        >
                          {t('outline.addPhase')}
                        </Button>
                      )}
                    </div>
                  )}
                  {activeRulePhase && (
                    <PhaseTitleRuleQuickCard
                      phaseId={activeRulePhase.id}
                      phaseTitle={activeRulePhase.title}
                      phases={phases}
                      onSelectPhase={(id) => selectOutlinePhase(id)}
                      projectPath={currentProjectPath}
                      locked={outlineLocked}
                      aiDisabled={aiDisabled}
                      onSendAiMessage={(msg) => {
                        if (isSandboxShowcase) {
                          notifySandboxReadonly(resolvedLocale);
                          return;
                        }
                        void sendAgentMessage(msg);
                      }}
                      t={t}
                    />
                  )}
                </section>

                <TurningPointsSection
                  items={turningPoints}
                  anchors={tpAnchors}
                  locked={outlineLocked}
                  pulse={pulseTarget === 'turning-points'}
                  drag={tpDrag}
                  onAdd={addTurningPoint}
                  onUpdate={updateTurningPoint}
                  onRemove={(i) => {
                    void removeTurningPoint(i);
                  }}
                  onJumpToScene={jumpToScene}
                  onJumpToTimeline={jumpToTimeline}
                  t={t}
                />

                <ConstraintsSection
                  items={constraints}
                  locked={outlineLocked}
                  drag={cDrag}
                  onAdd={addConstraint}
                  onUpdate={updateConstraint}
                  onRemove={(i) => {
                    void removeConstraint(i);
                  }}
                  t={t}
                />

                <section
                  id="outline-anchor-notes"
                  className={`outline-section outline-drafts${pulseTarget === 'notes' ? ' outline-pulse closure-outline-pulse' : ''}`}
                >
                  <OutlineSectionHeading title={t('outlinePage.draftsTitle')} />
                  <p className="outline-drafts-hint">{t('outline.auxiliaryHint')}</p>
                  {DRAFT_BLOCKS.map(({ key, titleKey, placeholderKey }) => {
                    const [value, setValue] = draftValue[key];
                    return (
                      <OutlineToggle
                        key={key}
                        title={t(titleKey)}
                        open={outlineView.draftsOpen[key]}
                        onOpenChange={(open) => setOutlineDraftOpen(key, open)}
                      >
                        <TiptapEditor
                          content={value}
                          placeholder={t(placeholderKey)}
                          editable={!outlineLocked}
                          onChange={(v) => {
                            if (outlineLocked) return;
                            markEdited();
                            setValue(v);
                          }}
                          format="markdown"
                        />
                      </OutlineToggle>
                    );
                  })}
                </section>
              </>
            )}
          </div>
        </div>
      </div>

      {paneDisplay?.kind === 'phase' &&
        (() => {
          const phase = paneDisplay.phase;
          const paneIndex = phases.findIndex((p) => p.id === phase.id);
          const normalizedUnits = collectPhaseStoryUnits(
            liveOutlineContainer,
            phase.id,
            paneIndex === 0,
          );
          return (
            <PhaseDetailPane
              phase={phase}
              index={paneIndex}
              open={pane.open}
              onExited={pane.onExited}
              onClose={closeInspector}
              prevTitle={paneIndex > 0 ? (phases[paneIndex - 1].title ?? '') : null}
              nextTitle={
                paneIndex >= 0 && paneIndex < phases.length - 1
                  ? (phases[paneIndex + 1].title ?? '')
                  : null
              }
              onMoveTo={(from, to) => phaseDrag.moveTo(from, to)}
              onRemove={(p) => {
                void removePhase(p);
              }}
              onUpdate={updatePhase}
              onPolishField={handlePolishField}
              sceneGraph={sceneGraph}
              sceneCount={countPhaseScenes(sceneGraph, phase.id)}
              episodes={episodesForPhase(episodeOutlines, phase.id)}
              storyUnits={normalizedUnits}
              onChangeStoryUnits={(nextUnits) => handleChangePhaseStoryUnits(phase.id, nextUnits)}
              turningPoints={turningPoints}
              turningPointAnchors={tpAnchors}
              onJumpToScene={jumpToScene}
              onGoStructure={jumpToTimeline}
              outlineLocked={outlineLocked}
              episodesLocked={episodesLocked}
              aiDisabled={aiDisabled}
              focusTitleRequest={focusTitleRequest}
              onTitleFocused={consumeTitleFocus}
              episodeHandlers={{
                onUpdateEpisode: handleUpdateEpisode,
                onAddEpisode: handleAddEpisode,
                onRemoveEpisode: (ep) => {
                  void handleRemoveEpisode(ep);
                },
                onRefineEpisodes: handleRefineEpisodes,
                episodeStructure: {
                  canResolve: canResolveEpisodeStructure,
                  onView: handleViewEpisodeStructure,
                },
                onDiscussEpisode: handleDiscussEpisode,
              }}
              t={t}
            />
          );
        })()}

      {paneDisplay?.kind === 'storyUnit' &&
        (() => {
          const { phaseId, unit } = paneDisplay;
          const ownerPhaseIdx = phases.findIndex((p) => p.id === phaseId);
          const ownerUnits = collectPhaseStoryUnits(
            liveOutlineContainer,
            phaseId,
            ownerPhaseIdx === 0,
          );
          const unitIdx = ownerUnits.findIndex((u) => u.id === unit.id);
          const unitEps = episodesForPhase(episodeOutlines, phaseId).filter(
            (ep) =>
              resolveEpisodeUnitRef(ep as { unit_ref?: unknown; story_unit_id?: unknown }) ===
              unit.id,
          );
          return (
            <StoryUnitInspectorPane
              unit={unit}
              unitIndex={unitIdx}
              phaseIndex={ownerPhaseIdx}
              allUnits={allStoryUnits}
              unitEpisodes={unitEps}
              sceneGraph={sceneGraph}
              open={pane.open}
              locked={outlineLocked}
              canFocusAtlas={Boolean(currentProjectPath)}
              onExited={pane.onExited}
              onClose={closeInspector}
              onUpdateUnit={handleUpdateStoryUnit}
              onRemoveUnit={handleRemoveStoryUnit}
              onJumpStructureLane={handleJumpStructureUnit}
              onFocusAtlasRoute={handleFocusAtlasUnitRoute}
              t={t}
            />
          );
        })()}

      {paneDisplay?.kind === 'episode' &&
        (() => {
          const { phaseId, episode } = paneDisplay;
          const ownerPhaseIdx = phases.findIndex((p) => p.id === phaseId);
          const ownerUnits = collectPhaseStoryUnits(
            liveOutlineContainer,
            phaseId,
            ownerPhaseIdx === 0,
          );
          const ownerPhaseEps = episodesForPhase(episodeOutlines, phaseId);
          return (
            <EpisodeTacticalPane
              episode={episode}
              phaseEpisodes={ownerPhaseEps}
              phaseUnits={ownerUnits}
              sceneGraph={sceneGraph}
              open={pane.open}
              locked={episodesLocked}
              aiDisabled={aiDisabled}
              onExited={pane.onExited}
              onClose={closeInspector}
              onUpdateEpisode={handleUpdateEpisode}
              onRemoveEpisode={(ep) => {
                void handleRemoveEpisode(ep);
              }}
              onDiscussEpisode={handleDiscussEpisode}
              onJumpStructureEpisode={handleViewEpisodeStructure}
              onJumpToScene={jumpToScene}
              t={t}
            />
          );
        })()}

      {/* 写前就绪阀门始终挂载在页面根部，确保沙盘直写 [写正文] 无需先打开右侧详情栏即可生效 */}
      <PreWriteReadinessModal />
    </div>
  );
}
