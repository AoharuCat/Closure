import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { DETAIL_PANE_ESC_IGNORE_SELECTOR } from '../../shared/components/detail-pane';
import { hasActiveBlockingModal, useModalStackStore } from '../../shared/store/modalStackStore';
import { readTypedStorage, STORAGE_KEYS, writeTypedStorage } from '../../shared/store/storage';
import {
  CENTER_PROSE_FLOOR_PX,
  DEFAULT_DIRECTOR_WIDTH,
  DEFAULT_LEFT_CHAPTERS_WIDTH,
  DIRECTOR_GUTTER_PX,
  MAX_DIRECTOR_WIDTH,
  MIN_DIRECTOR_WIDTH,
  SLIDE_OVER_DIRECTOR_WIDTH,
  WRITING_LAYOUT_HYSTERESIS_PX,
  WRITING_TIER2_ENTER_PX,
  WRITING_TIER3_ENTER_PX,
  type DirectorWorkbenchTab,
  type WritingLayoutSnapshot,
  type WritingLayoutTier,
} from './writingDirectorTypes';

export { deriveWritingStages, type DeriveWritingStagesInput } from './writingDirectorTypes';

/**
 * Matches WorkspaceLayout's `singleSurface` threshold (`1180px`) against the enclosing
 * `.workspace-body` width so opening the global Workbench at 1440px (where WritingPage
 * itself shrinks to ~1000px) still collapses the director steering input to the 36px strip.
 */
export function resolveWorkbenchDockedBeside(
  hostEl: HTMLElement | null,
  effectiveWorkbenchOpen: boolean,
  agentExpanded: boolean,
): boolean {
  if (!effectiveWorkbenchOpen || agentExpanded) return false;
  const bodyEl = hostEl?.closest('.workspace-body');
  const bodyWidth = bodyEl ? bodyEl.getBoundingClientRect().width : 0;
  const fallbackWidth = typeof window === 'undefined' ? 1440 : window.innerWidth;
  return (bodyWidth > 0 ? bodyWidth : fallbackWidth) >= 1180;
}

/**
 * Resolve the WritingPage responsive tier from its actual host width (`writingHostWidth`),
 * with a symmetric hysteresis band so pixel jitter never thrashes docked/parked modes.
 *
 * - Tier 3: enter `>= 1120px`, leave `< 1104px`
 * - Tier 2: enter `920..1119px`, leave `< 904px` or `>= 1136px`
 * - Tier 1: enter `< 920px`, release `>= 936px`
 */
export function resolveWritingLayoutTier(
  writingHostWidth: number,
  previousTier?: WritingLayoutTier | null,
): WritingLayoutTier {
  const width = Number.isFinite(writingHostWidth) ? Math.max(0, writingHostWidth) : 0;
  const h = WRITING_LAYOUT_HYSTERESIS_PX;

  if (previousTier === 3) {
    if (width >= WRITING_TIER3_ENTER_PX - h) return 3;
    return width >= WRITING_TIER2_ENTER_PX ? 2 : 1;
  }
  if (previousTier === 2) {
    if (width >= WRITING_TIER3_ENTER_PX + h) return 3;
    if (width < WRITING_TIER2_ENTER_PX - h) return 1;
    return 2;
  }
  if (previousTier === 1) {
    if (width >= WRITING_TIER3_ENTER_PX + h) return 3;
    if (width >= WRITING_TIER2_ENTER_PX + h) return 2;
    return 1;
  }

  if (width >= WRITING_TIER3_ENTER_PX) return 3;
  if (width >= WRITING_TIER2_ENTER_PX) return 2;
  return 1;
}

/**
 * Dynamically clamp the docked director workbench width inside `[300, 420]` while strictly
 * preserving the center prose floor (`>= 520px`).
 */
export function clampDockedDirectorWidth(
  preferredWidth: number,
  writingHostWidth: number,
  leftChaptersWidth: number,
): number {
  const hostW = Number.isFinite(writingHostWidth) ? Math.max(0, writingHostWidth) : 0;
  const leftW = Number.isFinite(leftChaptersWidth) ? Math.max(0, leftChaptersWidth) : 0;
  const hardMax = Math.max(0, hostW - leftW - CENTER_PROSE_FLOOR_PX - DIRECTOR_GUTTER_PX);
  const upperBound = Math.min(MAX_DIRECTOR_WIDTH, hardMax);
  const roundedPreferred = Number.isFinite(preferredWidth)
    ? Math.round(preferredWidth)
    : DEFAULT_DIRECTOR_WIDTH;

  if (upperBound < MIN_DIRECTOR_WIDTH) {
    return upperBound;
  }
  return Math.max(MIN_DIRECTOR_WIDTH, Math.min(upperBound, roundedPreferred));
}

export type DeriveWritingLayoutInput = {
  writingHostWidth: number;
  previousTier?: WritingLayoutTier | null;
  hasChapters: boolean;
  chaptersUserOpen: boolean;
  chaptersOverlayOpen?: boolean;
  directorUserOpen: boolean;
  directorOverlayOpen: boolean;
  focusMode: boolean;
  sourceUpdatesOpen?: boolean;
  yieldWritingChapters?: boolean;
  tier1WorkbenchYielded?: boolean;
  yieldedWorkbenchReservePx?: number;
  preferredDirectorWidth?: number;
  leftChaptersWidth?: number;
};

/**
 * When the global Workbench is temporarily yielded by Tier 1 mutual exclusion, compute the
 * un-yielded baseline host width so the expanded container never tricks the state machine
 * into upgrading out of Tier 1 and self-closing its own Slide-Over on the next frame.
 */
export function resolveWritingBaselineWidth(
  writingHostWidth: number,
  tier1WorkbenchYielded = false,
  yieldedWorkbenchReservePx = 0,
): number {
  if (!tier1WorkbenchYielded || yieldedWorkbenchReservePx <= 0) return writingHostWidth;
  return Math.max(0, writingHostWidth - yieldedWorkbenchReservePx);
}

/**
 * Pure orthogonal state derivation between user intent (`*UserOpen`) and container-driven
 * auto-parking (`autoParked`). When the host widens (for example after closing the global
 * Workbench), auto-parked panels seamlessly restore only if the user had them open.
 */
export function deriveWritingLayoutSnapshot(
  input: DeriveWritingLayoutInput,
): WritingLayoutSnapshot {
  const {
    writingHostWidth,
    previousTier = null,
    hasChapters,
    chaptersUserOpen,
    chaptersOverlayOpen = false,
    directorUserOpen,
    directorOverlayOpen,
    focusMode,
    sourceUpdatesOpen = false,
    yieldWritingChapters = false,
    tier1WorkbenchYielded = false,
    yieldedWorkbenchReservePx = 0,
    preferredDirectorWidth = DEFAULT_DIRECTOR_WIDTH,
    leftChaptersWidth = DEFAULT_LEFT_CHAPTERS_WIDTH,
  } = input;

  const baselineWidth = resolveWritingBaselineWidth(
    writingHostWidth,
    tier1WorkbenchYielded,
    yieldedWorkbenchReservePx,
  );
  const tier = resolveWritingLayoutTier(baselineWidth, previousTier);
  const autoParked = {
    chapters: focusMode || yieldWritingChapters || tier === 1,
    director: focusMode || sourceUpdatesOpen || tier < 3,
  };

  let chaptersMode: WritingLayoutSnapshot['chaptersMode'] = 'hidden';
  let chaptersVisible = false;
  if (hasChapters && !focusMode) {
    if (autoParked.chapters) {
      chaptersVisible = chaptersOverlayOpen;
      chaptersMode = chaptersVisible ? 'overlay' : 'hidden';
    } else {
      chaptersVisible = chaptersUserOpen;
      chaptersMode = chaptersVisible ? 'docked' : 'hidden';
    }
  }
  const effectiveLeftW = chaptersMode === 'docked' ? leftChaptersWidth : 0;

  let directorMode: WritingLayoutSnapshot['directorMode'] = 'hidden';
  let directorVisible = false;
  if (!focusMode && !sourceUpdatesOpen) {
    if (tier === 3) {
      directorVisible = directorUserOpen;
      directorMode = directorVisible ? 'docked' : 'hidden';
    } else {
      directorVisible = directorOverlayOpen;
      directorMode = directorVisible ? 'overlay' : 'hidden';
    }
  }

  const dockedDirectorWidth = clampDockedDirectorWidth(
    preferredDirectorWidth,
    writingHostWidth,
    effectiveLeftW,
  );
  const effectiveDockedW = directorMode === 'docked' ? dockedDirectorWidth + DIRECTOR_GUTTER_PX : 0;
  const centerProseWidth = Math.max(
    0,
    Math.round(writingHostWidth - effectiveLeftW - effectiveDockedW),
  );
  const slideOverDirectorWidth = Math.min(
    SLIDE_OVER_DIRECTOR_WIDTH,
    Math.max(MIN_DIRECTOR_WIDTH, Math.round(writingHostWidth - 32)),
  );

  return {
    tier,
    writingHostWidth,
    autoParked,
    chaptersVisible,
    chaptersMode,
    directorVisible,
    directorMode,
    dockedDirectorWidth,
    slideOverDirectorWidth,
    centerProseWidth,
  };
}

function readStoredDirectorWidth(): number {
  const raw = Number(readTypedStorage(STORAGE_KEYS.writingReferenceDrawerWidth));
  if (Number.isFinite(raw) && raw >= MIN_DIRECTOR_WIDTH && raw <= MAX_DIRECTOR_WIDTH) {
    return Math.round(raw);
  }
  return DEFAULT_DIRECTOR_WIDTH;
}

export type UseWritingLayoutCoordinationOptions = {
  hostRef: RefObject<HTMLElement | null>;
  hasChapters: boolean;
  chaptersUserOpen: boolean;
  chaptersOverlayOpen: boolean;
  setChaptersOverlayOpen: (open: boolean) => void;
  directorUserOpen: boolean;
  directorOverlayOpen: boolean;
  setDirectorOverlayOpen: (open: boolean) => void;
  focusMode: boolean;
  sourceUpdatesOpen?: boolean;
  yieldWritingChapters: boolean;
  agentPanelOpen: boolean;
  persistedAgentPanelOpen: boolean;
  agentPanelWidth: number;
  tier1WorkbenchYielded: boolean;
  setTier1WorkbenchYielded: (yielded: boolean) => void;
};

/**
 * Observes the WritingPage host container via `ResizeObserver` and coordinates tier transitions,
 * slide-over auto-dismissal when the global Workbench opens, and Tier 1 mutual exclusion.
 */
export function useWritingLayoutCoordination(options: UseWritingLayoutCoordinationOptions) {
  const {
    hostRef,
    hasChapters,
    chaptersUserOpen,
    chaptersOverlayOpen,
    setChaptersOverlayOpen,
    directorUserOpen,
    directorOverlayOpen,
    setDirectorOverlayOpen,
    focusMode,
    sourceUpdatesOpen = false,
    yieldWritingChapters,
    agentPanelOpen,
    persistedAgentPanelOpen,
    agentPanelWidth,
    tier1WorkbenchYielded,
    setTier1WorkbenchYielded,
  } = options;
  const [hostWidth, setHostWidth] = useState<number>(() =>
    typeof window === 'undefined' ? 1200 : Math.max(960, window.innerWidth - 184),
  );
  const [preferredDirectorWidth, setPreferredDirectorWidth] =
    useState<number>(readStoredDirectorWidth);
  const previousTierRef = useRef<WritingLayoutTier | null>(null);
  const prevAgentOpenRef = useRef<boolean>(agentPanelOpen);
  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const measure = () => {
      const next = Math.round(el.getBoundingClientRect().width);
      if (next > 0) setHostWidth((prev) => (prev === next ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver((entries) => {
      const next = Math.round(entries[0]?.contentRect.width || el.getBoundingClientRect().width);
      if (next > 0) setHostWidth((prev) => (prev === next ? prev : next));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [hostRef]);
  const yieldedReservePx = persistedAgentPanelOpen ? agentPanelWidth + 26 : 0;
  const snapshot = deriveWritingLayoutSnapshot({
    writingHostWidth: hostWidth,
    previousTier: previousTierRef.current,
    hasChapters,
    chaptersUserOpen,
    chaptersOverlayOpen,
    directorUserOpen,
    directorOverlayOpen,
    focusMode,
    sourceUpdatesOpen,
    yieldWritingChapters,
    tier1WorkbenchYielded,
    yieldedWorkbenchReservePx: yieldedReservePx,
    preferredDirectorWidth,
  });
  useEffect(() => {
    previousTierRef.current = snapshot.tier;
  }, [snapshot.tier]);
  useEffect(() => {
    const wasOpen = prevAgentOpenRef.current;
    prevAgentOpenRef.current = agentPanelOpen;
    if (!wasOpen && agentPanelOpen) {
      if (directorOverlayOpen) setDirectorOverlayOpen(false);
      setTier1WorkbenchYielded(false);
    }
  }, [agentPanelOpen, directorOverlayOpen, setDirectorOverlayOpen, setTier1WorkbenchYielded]);
  useEffect(() => {
    if (sourceUpdatesOpen && directorOverlayOpen) setDirectorOverlayOpen(false);
    if (snapshot.tier === 3 && directorOverlayOpen) setDirectorOverlayOpen(false);
    if (!snapshot.autoParked.chapters && chaptersOverlayOpen) setChaptersOverlayOpen(false);
    if (tier1WorkbenchYielded && snapshot.tier > 1) setTier1WorkbenchYielded(false);
  }, [
    sourceUpdatesOpen,
    snapshot.tier,
    snapshot.autoParked.chapters,
    directorOverlayOpen,
    chaptersOverlayOpen,
    tier1WorkbenchYielded,
    setDirectorOverlayOpen,
    setChaptersOverlayOpen,
    setTier1WorkbenchYielded,
  ]);
  const updatePreferredDirectorWidth = useCallback((next: number, persist = false) => {
    const clamped = Math.max(MIN_DIRECTOR_WIDTH, Math.min(MAX_DIRECTOR_WIDTH, Math.round(next)));
    setPreferredDirectorWidth(clamped);
    if (persist) writeTypedStorage(STORAGE_KEYS.writingReferenceDrawerWidth, String(clamped));
  }, []);
  const openDirectorOverlay = useCallback(() => {
    if (snapshot.tier === 1 && agentPanelOpen) setTier1WorkbenchYielded(true);
    setDirectorOverlayOpen(true);
  }, [snapshot.tier, agentPanelOpen, setTier1WorkbenchYielded, setDirectorOverlayOpen]);
  return { snapshot, preferredDirectorWidth, updatePreferredDirectorWidth, openDirectorOverlay };
}

export function useWritingDirectorActions(params: {
  tier: WritingLayoutTier;
  directorTab: DirectorWorkbenchTab;
  directorUserOpen: boolean;
  directorOverlayOpen: boolean;
  setDirectorTab: (tab: DirectorWorkbenchTab) => void;
  setDirectorUserOpen: (open: boolean) => void;
  setDirectorOverlayOpen: (open: boolean) => void;
  openDirectorOverlay: () => void;
  tier1WorkbenchYielded?: boolean;
  setTier1WorkbenchYielded?: (yielded: boolean) => void;
  sourceUpdatesOpen?: boolean;
  onCloseSourceUpdates?: () => void;
  observedRunStatus?: string;
  hasPausedChapterEnhancedGoal: boolean;
  setAuxMode: (mode: 'reference' | 'rescue' | 'review') => void;
}) {
  const {
    tier,
    directorTab,
    directorUserOpen,
    directorOverlayOpen,
    setDirectorTab,
    setDirectorUserOpen,
    setDirectorOverlayOpen,
    openDirectorOverlay,
    tier1WorkbenchYielded,
    setTier1WorkbenchYielded,
    sourceUpdatesOpen = false,
    onCloseSourceUpdates,
    observedRunStatus,
    hasPausedChapterEnhancedGoal,
    setAuxMode,
  } = params;
  const isDirectorOpen =
    !sourceUpdatesOpen && (tier === 3 ? directorUserOpen : directorOverlayOpen);
  const persistRefDrawerOpen = useCallback((isOpen: boolean) => {
    writeTypedStorage(STORAGE_KEYS.writingReferenceDrawerOpen, String(isOpen));
  }, []);
  const openDirectorOnTab = useCallback(
    (tab: DirectorWorkbenchTab) => {
      if (sourceUpdatesOpen && onCloseSourceUpdates) onCloseSourceUpdates();
      setDirectorTab(tab);
      if (tier === 3) setDirectorUserOpen(true);
      else openDirectorOverlay();
    },
    [
      sourceUpdatesOpen,
      onCloseSourceUpdates,
      tier,
      setDirectorTab,
      setDirectorUserOpen,
      openDirectorOverlay,
    ],
  );
  const closeDirector = useCallback(() => {
    if (tier === 3) setDirectorUserOpen(false);
    else {
      setDirectorOverlayOpen(false);
      if (tier1WorkbenchYielded && setTier1WorkbenchYielded) setTier1WorkbenchYielded(false);
    }
    persistRefDrawerOpen(false);
  }, [
    tier,
    tier1WorkbenchYielded,
    setDirectorUserOpen,
    setDirectorOverlayOpen,
    setTier1WorkbenchYielded,
    persistRefDrawerOpen,
  ]);
  const setRightDrawer = useCallback(
    (next: 'closed' | 'reference' | 'rescue' | 'review') => {
      persistRefDrawerOpen(next === 'reference');
      if (next === 'closed') {
        closeDirector();
        return;
      }
      setAuxMode(next);
      openDirectorOnTab(next === 'reference' ? 'reference' : 'live');
    },
    [persistRefDrawerOpen, closeDirector, setAuxMode, openDirectorOnTab],
  );
  const toggleRefDrawer = useCallback(() => {
    if (isDirectorOpen && directorTab === 'reference') {
      closeDirector();
      return;
    }
    setAuxMode('reference');
    openDirectorOnTab('reference');
    persistRefDrawerOpen(true);
  }, [
    isDirectorOpen,
    directorTab,
    closeDirector,
    setAuxMode,
    openDirectorOnTab,
    persistRefDrawerOpen,
  ]);
  const clearLiveSubPanel = useCallback(() => {
    setAuxMode('reference');
  }, [setAuxMode]);
  const prevLiveActiveRef = useRef(false);
  useEffect(() => {
    const liveActive =
      observedRunStatus === 'running' ||
      observedRunStatus === 'paused' ||
      hasPausedChapterEnhancedGoal;
    if (liveActive && !prevLiveActiveRef.current) {
      setAuxMode('reference');
      setDirectorTab('live');
    }
    prevLiveActiveRef.current = liveActive;
  }, [observedRunStatus, hasPausedChapterEnhancedGoal, setDirectorTab, setAuxMode]);
  return {
    isDirectorOpen,
    openDirectorOnTab,
    closeDirector,
    setRightDrawer,
    toggleRefDrawer,
    clearLiveSubPanel,
  };
}

export function useAuxDrawerEscapeClose(open: boolean, onClose: () => void): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (useModalStackStore.getState().hasAnyModal() || hasActiveBlockingModal()) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest(DETAIL_PANE_ESC_IGNORE_SELECTOR)) return;
      if (document.querySelector('[role="menu"], [role="listbox"]')) return;
      e.preventDefault();
      onCloseRef.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);
}
