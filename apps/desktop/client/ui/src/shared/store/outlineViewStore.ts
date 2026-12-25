import { create } from 'zustand';
import { registerDomainStoreReset } from './resetRegistry';
import { storage } from './storage';
import { normalizeProjectPathForCompare } from './projectRunBusy';
import { useAppStore } from './appStore';

export const OUTLINE_DRAFT_KEYS = ['characters', 'arc', 'pacing'] as const;
export type OutlineDraftKey = (typeof OUTLINE_DRAFT_KEYS)[number];

export type OutlineViewMode = 'sandbox' | 'grid';

export type OutlineJumpTarget =
  | { section: 'phase'; phaseId: string }
  | { section: 'storyUnit'; phaseId?: string; unitId: string }
  | { section: 'episode'; phaseId?: string; episodeId?: string; episodeIndex?: number };

export type OutlineInspectorTarget =
  | { kind: 'phase'; phaseId: string }
  | { kind: 'storyUnit'; phaseId: string; unitId: string }
  | { kind: 'episode'; phaseId: string; episodeId: string }
  | null;

export type OutlineViewState = {
  selectedPhaseId: string | null;
  detailOpen: boolean;
  draftsOpen: Record<OutlineDraftKey, boolean>;
  viewMode: OutlineViewMode;
};

const DEFAULT_DRAFTS_OPEN: Record<OutlineDraftKey, boolean> = {
  characters: false,
  arc: false,
  pacing: false,
};

function createDefaultViewState(): OutlineViewState {
  return {
    selectedPhaseId: null,
    detailOpen: false,
    draftsOpen: { ...DEFAULT_DRAFTS_OPEN },
    viewMode: 'sandbox',
  };
}

const VIEW_STATE_KEY_PREFIX = 'outline_view_state:';

function viewStateStorageKey(projectPath: string): string {
  return VIEW_STATE_KEY_PREFIX + normalizeProjectPathForCompare(projectPath);
}

function persistViewState(state: OutlineViewState, projectPath: string | null | undefined): void {
  if (!projectPath) return;
  storage.set(viewStateStorageKey(projectPath), state);
}

function normalizeViewMode(raw: unknown): OutlineViewMode {
  return raw === 'grid' || raw === 'sandbox' ? raw : 'sandbox';
}

export function coerceSavedOutlineViewState(raw: unknown): OutlineViewState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const selectedPhaseId =
    typeof r.selectedPhaseId === 'string' && r.selectedPhaseId.length > 0
      ? r.selectedPhaseId
      : null;
  const draftsRaw =
    r.draftsOpen && typeof r.draftsOpen === 'object' && !Array.isArray(r.draftsOpen)
      ? (r.draftsOpen as Record<string, unknown>)
      : {};
  const draftsOpen = { ...DEFAULT_DRAFTS_OPEN };
  for (const key of OUTLINE_DRAFT_KEYS) draftsOpen[key] = draftsRaw[key] === true;
  return {
    selectedPhaseId,
    detailOpen: selectedPhaseId !== null && r.detailOpen === true,
    draftsOpen,
    viewMode: normalizeViewMode(r.viewMode),
  };
}

export type OutlineViewStoreState = {
  outlineView: OutlineViewState;
  outlineViewHydratedPath: string | null;
  viewMode: OutlineViewMode;
  inspectorTarget: OutlineInspectorTarget;
  outlineJumpTarget: OutlineJumpTarget | null;

  selectOutlinePhase: (id: string | null, opts?: { open?: boolean }) => void;
  setOutlineDetailOpen: (open: boolean) => void;
  setOutlineDraftOpen: (key: OutlineDraftKey, open: boolean) => void;
  setOutlineViewMode: (mode: OutlineViewMode) => void;
  setOutlineInspectorTarget: (target: OutlineInspectorTarget) => void;
  setOutlineJumpTarget: (target: OutlineJumpTarget | null) => void;
  clearOutlineJumpTarget: () => void;
  hydrateOutlineViewState: () => void;
};

export const useOutlineViewStore = create<OutlineViewStoreState>()((set, get) => {
  const applyView = (
    patch: (prev: OutlineViewState) => OutlineViewState,
    extra?: Partial<Pick<OutlineViewStoreState, 'inspectorTarget'>>,
  ) => {
    const projectPath = useAppStore.getState().currentProject?.path;
    const hydrated =
      typeof projectPath === 'string' && get().outlineViewHydratedPath === projectPath;
    const rawCurrent = get().outlineView;
    const base: OutlineViewState = hydrated
      ? {
          ...rawCurrent,
          viewMode: normalizeViewMode(rawCurrent.viewMode ?? get().viewMode),
        }
      : ((projectPath
          ? coerceSavedOutlineViewState(
              storage.get<unknown>(viewStateStorageKey(projectPath), null),
            )
          : null) ?? createDefaultViewState());
    const outlineView = patch(base);
    persistViewState(outlineView, projectPath);
    set({
      outlineView,
      viewMode: outlineView.viewMode,
      ...(extra ?? {}),
      ...(projectPath && !hydrated ? { outlineViewHydratedPath: projectPath } : {}),
    });
  };

  return {
    outlineView: createDefaultViewState(),
    outlineViewHydratedPath: null,
    viewMode: 'sandbox',
    inspectorTarget: null,
    outlineJumpTarget: null,

    selectOutlinePhase: (id, opts) => {
      const prevInspector = get().inspectorTarget;
      let nextInspector: OutlineInspectorTarget;
      if (id === null) {
        nextInspector = null;
      } else if (opts?.open === true) {
        nextInspector = { kind: 'phase', phaseId: id };
      } else if (opts?.open === false) {
        nextInspector = null;
      } else if (prevInspector?.kind === 'phase') {
        nextInspector = { kind: 'phase', phaseId: id };
      } else if (prevInspector && prevInspector.phaseId !== id) {
        nextInspector = null;
      } else {
        nextInspector = prevInspector;
      }

      applyView(
        (prev) => ({
          ...prev,
          selectedPhaseId: id,
          detailOpen: id === null ? false : (opts?.open ?? prev.detailOpen),
        }),
        { inspectorTarget: nextInspector },
      );
    },

    setOutlineDetailOpen: (open) => {
      const prevInspector = get().inspectorTarget;
      applyView((prev) => {
        const nextOpen = prev.selectedPhaseId === null ? false : open;
        return { ...prev, detailOpen: nextOpen };
      });
      const updated = get().outlineView;
      if (!open || updated.selectedPhaseId === null) {
        set({ inspectorTarget: null });
      } else if (prevInspector === null) {
        set({ inspectorTarget: { kind: 'phase', phaseId: updated.selectedPhaseId } });
      }
    },

    setOutlineDraftOpen: (key, open) =>
      applyView((prev) => ({
        ...prev,
        draftsOpen: { ...prev.draftsOpen, [key]: open },
      })),

    setOutlineViewMode: (mode) => {
      const nextMode = normalizeViewMode(mode);
      applyView((prev) => ({ ...prev, viewMode: nextMode }));
    },

    setOutlineInspectorTarget: (target) => {
      if (target === null) {
        applyView((prev) => ({ ...prev, detailOpen: false }), { inspectorTarget: null });
        return;
      }
      applyView(
        (prev) => ({
          ...prev,
          selectedPhaseId: target.phaseId,
          detailOpen: target.kind === 'phase',
        }),
        { inspectorTarget: target },
      );
    },

    setOutlineJumpTarget: (target) => set({ outlineJumpTarget: target }),

    clearOutlineJumpTarget: () =>
      set((s) => (s.outlineJumpTarget === null ? s : { outlineJumpTarget: null })),

    hydrateOutlineViewState: () => {
      const projectPath = useAppStore.getState().currentProject?.path;
      if (!projectPath) return;
      if (get().outlineViewHydratedPath === projectPath) return;
      const saved = coerceSavedOutlineViewState(
        storage.get<unknown>(viewStateStorageKey(projectPath), null),
      );
      const nextView = saved ?? createDefaultViewState();
      set({
        outlineViewHydratedPath: projectPath,
        outlineView: nextView,
        viewMode: nextView.viewMode,
        inspectorTarget:
          nextView.detailOpen && nextView.selectedPhaseId
            ? { kind: 'phase', phaseId: nextView.selectedPhaseId }
            : null,
      });
    },
  };
});

registerDomainStoreReset('outline-view', () => {
  useOutlineViewStore.setState({
    outlineView: createDefaultViewState(),
    outlineViewHydratedPath: null,
    viewMode: 'sandbox',
    inspectorTarget: null,
    outlineJumpTarget: null,
  });
});
