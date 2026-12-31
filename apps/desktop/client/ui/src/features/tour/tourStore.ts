import { useEffect, useRef } from 'react';
import { create } from 'zustand';
import { ONBOARDING_V3_VERSION } from '@closure/shared-contracts';
import { translate } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useStructureStore } from '../../shared/store/structureStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { registerProjectReset } from '../../shared/store/resetRegistry';
import { registerGuideOpenListener } from '../../shared/store/settingsSlice';
import { useToastStore } from '../../shared/store/toastStore';
import type { NavPage, ProjectMeta } from '../../shared/store/types';
import { TOUR_STEPS } from './tourSteps';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from './sandboxGuard';
import { getDesktopBridge } from '../../shared/api/callDesktop';

export { notifySandboxReadonly };

export const ONBOARDING_V2_CONTENT_VERSION = '0.5.0-v2';
export const ONBOARDING_V3_CONTENT_VERSION = ONBOARDING_V3_VERSION;
export const ONBOARDING_ACTION_EVENT = 'closure:onboarding-action';

export type OnboardingTourStatus = 'not-started' | 'in-progress' | 'completed' | 'skipped';

export type OnboardingBridgeAction =
  { type: 'start-showcase-tour' } | { type: 'open-showcase-only' } | { type: 'open-new-project' };

export function dispatchOnboardingAction(action: OnboardingBridgeAction): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<OnboardingBridgeAction>(ONBOARDING_ACTION_EVENT, { detail: action }),
    );
  }
}

type SandboxProjectMeta = ProjectMeta & { isSandboxShowcase: true };

interface DesktopSandboxBridge {
  system?: {
    openShowcaseSandbox?: () => Promise<unknown>;
    resetShowcaseSandbox?: () => Promise<unknown>;
    closeShowcaseSandbox?: () => Promise<unknown>;
  };
}

function getDesktopSandboxBridge(): DesktopSandboxBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return getDesktopBridge() as unknown as DesktopSandboxBridge | undefined;
}

export function isSandboxShowcaseProject(project: ProjectMeta | null | undefined): boolean {
  return isSandboxShowcaseMeta(project);
}

function extractSandboxPayload(
  raw: unknown,
): { meta: SandboxProjectMeta; replay?: unknown } | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const candidate = (obj.project && typeof obj.project === 'object' ? obj.project : obj) as Record<
    string,
    unknown
  >;
  const projectPath =
    typeof candidate.path === 'string' && candidate.path.trim() ? candidate.path : null;
  if (!projectPath) return null;

  const { replay: _omitReplay, ok: _omitOk, project: _omitProject, ...rest } = candidate;
  const meta: SandboxProjectMeta = {
    ...(rest as unknown as ProjectMeta),
    path: projectPath,
    name:
      typeof candidate.name === 'string' && candidate.name.trim() ? candidate.name : '魔法少女米浴',
    type: candidate.type === 'script' ? 'script' : 'novel',
    projectId:
      typeof candidate.projectId === 'string' && candidate.projectId.trim()
        ? candidate.projectId
        : '00000',
    isSandboxShowcase: true,
  };
  return { meta, replay: obj.replay ?? candidate.replay };
}

async function persistTourProgress(
  tourStatus: OnboardingTourStatus,
  tourStep: number,
): Promise<void> {
  const state = useAppStore.getState();
  if (state.preferencesReadState !== 'available') return;
  const existing = (state.onboarding ?? null) as Record<string, unknown> | null;
  const baseStatus =
    typeof existing?.status === 'string' && existing.status !== 'not-started'
      ? existing.status
      : 'completed';
  const nextProgress = {
    ...(existing ?? {}),
    contentVersion:
      typeof existing?.contentVersion === 'string' && existing.contentVersion.trim()
        ? existing.contentVersion
        : ONBOARDING_V3_CONTENT_VERSION,
    status: baseStatus,
    sections: existing?.sections && typeof existing.sections === 'object' ? existing.sections : {},
    tourStatus,
    tourStep,
  };
  try {
    await state.persistOnboarding(nextProgress as never);
  } catch {
    // Non-blocking: tour UI state never stalls on preferences disk I/O.
  }
}

function applyStepWorkspaceRoute(stepIndex: number): void {
  const step = TOUR_STEPS[stepIndex];
  if (!step) return;
  const app = useAppStore.getState();
  if (app.mainView !== 'page') {
    app.setMainView('page');
  }
  if (app.agentExpanded) {
    app.setAgentExpanded(false);
  }
  if (useStructureStore.getState().selectedNodeId !== null) {
    useStructureStore.getState().setSelectedNodeId(null);
  }
  const accepted = step.acceptedPages ?? [step.activePage];
  if (!accepted.includes(app.activePage)) {
    app.setActivePage(step.activePage);
  }
  app.setAgentPanelOpen(step.agentPanelOpen);
}

export interface TourStoreState {
  active: boolean;
  stepIndex: number;
  busy: boolean;
  sandboxReplayData: unknown | null;
  startTour: (initialStep?: number) => void;
  goToStep: (index: number) => void;
  nextStep: () => void;
  prevStep: () => void;
  skipTour: () => void;
  completeTourAndStay: () => void;
  setAtlasOrGraphSubpage: (page: Extract<NavPage, 'world_map' | 'character_graph'>) => void;
  setSandboxReplayData: (data: unknown | null) => void;
  openShowcaseAndStartTour: () => Promise<boolean>;
  openShowcaseOnly: () => Promise<boolean>;
  resetShowcase: () => Promise<boolean>;
  exitShowcaseAndCreateProject: (onOpenNewFallback?: () => void) => Promise<void>;
  openNewRealProject: (onOpenNewFallback?: () => void) => Promise<void>;
}

function hasDocumentHydrationBridge(): boolean {
  if (typeof window === 'undefined') return false;
  const desktop = getDesktopBridge() as unknown as
    | {
        project?: {
          openProjectShell?: unknown;
          loadProjectDocument?: unknown;
        };
      }
    | undefined;
  return (
    typeof desktop?.project?.openProjectShell === 'function' ||
    typeof desktop?.project?.loadProjectDocument === 'function'
  );
}

function nextPaintFrame(): Promise<void> {
  if (typeof requestAnimationFrame !== 'function') return Promise.resolve();
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

/**
 * M-P1-24: Strictly await `projectDocumentHydrated` before starting the 6-stop
 * spotlight tour so Step 1 never flashes over a cold skeleton or renders a
 * centered un-cutout modal claiming "click inside the spotlight".
 */
async function waitForShowcaseHydration(expectedPath: string, timeoutMs = 4000): Promise<boolean> {
  if (!hasDocumentHydrationBridge()) {
    return sameProjectPath(useAppStore.getState().currentProject?.path, expectedPath);
  }
  const initial = useAppStore.getState();
  if (!sameProjectPath(initial.currentProject?.path, expectedPath)) return false;
  if (initial.projectDocumentHydrated) {
    await nextPaintFrame();
    return sameProjectPath(useAppStore.getState().currentProject?.path, expectedPath);
  }

  const hydrated = await new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      unsub();
      resolve(ok);
    };
    const unsub = useAppStore.subscribe((state) => {
      if (!sameProjectPath(state.currentProject?.path, expectedPath)) {
        finish(false);
        return;
      }
      if (state.projectDocumentHydrated) {
        finish(true);
      }
    });
    timer = setTimeout(() => {
      finish(sameProjectPath(useAppStore.getState().currentProject?.path, expectedPath));
    }, timeoutMs);
    // Re-check synchronously in case hydration flipped between check and subscribe.
    const latest = useAppStore.getState();
    if (!sameProjectPath(latest.currentProject?.path, expectedPath)) {
      finish(false);
    } else if (latest.projectDocumentHydrated) {
      finish(true);
    }
  });

  if (!hydrated) return false;
  await nextPaintFrame();
  return sameProjectPath(useAppStore.getState().currentProject?.path, expectedPath);
}

let inFlightStartTourPromise: Promise<boolean> | null = null;

export const useTourStore = create<TourStoreState>((set, get) => ({
  active: false,
  stepIndex: 0,
  busy: false,
  sandboxReplayData: null,

  startTour: (initialStep = 0) => {
    const app = useAppStore.getState();
    // BUG-W9B-P1-02：6 站聚光灯导览仅限 00000 示范书有效，无项目或处于普通真实项目时均拦截且不写持久化进度。
    if (!app.currentProject || !isSandboxShowcaseProject(app.currentProject)) {
      if (get().active) set({ active: false, sandboxReplayData: null });
      return;
    }
    const clamped = Math.max(0, Math.min(TOUR_STEPS.length - 1, initialStep));
    if (app.guideOpen) app.closeGuide();
    if (app.settingsDialogOpen) app.setSettingsDialogOpen(false);
    if (app.aboutDialogOpen) app.setAboutDialogOpen(false);
    applyStepWorkspaceRoute(clamped);
    set({ active: true, stepIndex: clamped });
    void persistTourProgress('in-progress', clamped);
  },

  goToStep: (index) => {
    const clamped = Math.max(0, Math.min(TOUR_STEPS.length - 1, index));
    applyStepWorkspaceRoute(clamped);
    set({ stepIndex: clamped });
    void persistTourProgress('in-progress', clamped);
  },

  nextStep: () => {
    const { stepIndex } = get();
    if (stepIndex >= TOUR_STEPS.length - 1) {
      get().completeTourAndStay();
      return;
    }
    const next = stepIndex + 1;
    applyStepWorkspaceRoute(next);
    set({ stepIndex: next });
    void persistTourProgress('in-progress', next);
  },

  prevStep: () => {
    const { stepIndex } = get();
    if (stepIndex <= 0) return;
    const prev = stepIndex - 1;
    applyStepWorkspaceRoute(prev);
    set({ stepIndex: prev });
    void persistTourProgress('in-progress', prev);
  },

  skipTour: () => {
    const { stepIndex } = get();
    set({ active: false });
    void persistTourProgress('skipped', stepIndex);
  },

  completeTourAndStay: () => {
    set({ active: false });
    void persistTourProgress('completed', TOUR_STEPS.length - 1);
  },

  setAtlasOrGraphSubpage: (page) => {
    const app = useAppStore.getState();
    if (app.mainView !== 'page') app.setMainView('page');
    if (page === 'character_graph' && app.currentProject?.path && !app.characterGraphTarget) {
      app.openCharacterGraph(app.currentProject.path, 'char-rice-shower');
      return;
    }
    app.setActivePage(page);
  },

  setSandboxReplayData: (data) => {
    set({ sandboxReplayData: data });
  },

  openShowcaseAndStartTour: () => {
    if (inFlightStartTourPromise) return inFlightStartTourPromise;
    if (get().busy) return Promise.resolve(false);
    set({ busy: true });
    const run = (async (): Promise<boolean> => {
      try {
        const bridge = getDesktopSandboxBridge();
        if (bridge?.system?.openShowcaseSandbox) {
          const raw = await bridge.system.openShowcaseSandbox();
          const extracted = extractSandboxPayload(raw);
          if (!extracted) {
            throw new Error('showcase-sandbox-invalid-payload');
          }
          if (extracted.replay !== undefined) {
            set({ sandboxReplayData: extracted.replay });
          }
          const opened = await useAppStore.getState().openProject(extracted.meta);
          if (!opened.opened) return false;
          const stillActive = await waitForShowcaseHydration(extracted.meta.path);
          if (!stillActive) return false;
        } else if (!isSandboxShowcaseProject(useAppStore.getState().currentProject)) {
          const locale = useAppStore.getState().resolvedLocale;
          useToastStore
            .getState()
            .showToast(translate(locale, 'guide.tour.bridgeUnavailable'), 'warning');
          return false;
        } else if (useAppStore.getState().currentProject?.path) {
          const stillActive = await waitForShowcaseHydration(
            useAppStore.getState().currentProject!.path,
          );
          if (!stillActive) return false;
        }

        // Only close the onboarding modal and related dialogs once the showcase project is open,
        // so Step 4 / whats-new keeps its loading state and preserves the modal on failure.
        get().startTour(0);
        return true;
      } catch (err) {
        const locale = useAppStore.getState().resolvedLocale;
        const detail = err instanceof Error ? err.message : String(err);
        useToastStore
          .getState()
          .showToast(translate(locale, 'guide.tour.openSandboxFailed', { detail }), 'error');
        return false;
      }
    })();
    const tracked = run.finally(() => {
      if (inFlightStartTourPromise === tracked) {
        inFlightStartTourPromise = null;
      }
      set({ busy: false });
    });
    inFlightStartTourPromise = tracked;
    return tracked;
  },

  openShowcaseOnly: async () => {
    if (get().busy) return false;
    set({ busy: true });
    try {
      const bridge = getDesktopSandboxBridge();
      if (!bridge?.system?.openShowcaseSandbox) {
        const alreadyInSandbox = isSandboxShowcaseProject(useAppStore.getState().currentProject);
        if (alreadyInSandbox) {
          const app = useAppStore.getState();
          if (app.guideOpen) app.closeGuide();
          if (app.settingsDialogOpen) app.setSettingsDialogOpen(false);
          if (app.aboutDialogOpen) app.setAboutDialogOpen(false);
        }
        return alreadyInSandbox;
      }
      const raw = await bridge.system.openShowcaseSandbox();
      const extracted = extractSandboxPayload(raw);
      if (!extracted) return false;
      if (extracted.replay !== undefined) {
        set({ sandboxReplayData: extracted.replay });
      }
      const opened = await useAppStore.getState().openProject(extracted.meta);
      if (opened.opened) {
        const app = useAppStore.getState();
        if (app.guideOpen) app.closeGuide();
        if (app.settingsDialogOpen) app.setSettingsDialogOpen(false);
        if (app.aboutDialogOpen) app.setAboutDialogOpen(false);
        app.setActivePage('overview');
      }
      return opened.opened;
    } catch (err) {
      const locale = useAppStore.getState().resolvedLocale;
      const detail = err instanceof Error ? err.message : String(err);
      useToastStore
        .getState()
        .showToast(translate(locale, 'guide.tour.openSandboxFailed', { detail }), 'error');
      return false;
    } finally {
      set({ busy: false });
    }
  },

  resetShowcase: async () => {
    if (get().busy) return false;
    set({ busy: true });
    try {
      const bridge = getDesktopSandboxBridge();
      if (!bridge?.system?.resetShowcaseSandbox) return false;
      const raw = await bridge.system.resetShowcaseSandbox();
      const extracted = extractSandboxPayload(raw);
      if (!extracted) return false;
      if (extracted.replay !== undefined) {
        set({ sandboxReplayData: extracted.replay });
      }
      const opened = await useAppStore.getState().openProject(extracted.meta);
      if (opened.opened) {
        const locale = useAppStore.getState().resolvedLocale;
        useToastStore
          .getState()
          .showToast(translate(locale, 'guide.tour.resetSandboxSuccess'), 'success');
      }
      return opened.opened;
    } catch (err) {
      const locale = useAppStore.getState().resolvedLocale;
      const detail = err instanceof Error ? err.message : String(err);
      useToastStore
        .getState()
        .showToast(translate(locale, 'guide.tour.resetSandboxFailed', { detail }), 'error');
      return false;
    } finally {
      set({ busy: false });
    }
  },

  exitShowcaseAndCreateProject: async (onOpenNewFallback) => {
    const wasActiveTour = get().active;
    set({ active: false, sandboxReplayData: null });
    if (wasActiveTour) {
      void persistTourProgress('completed', TOUR_STEPS.length - 1);
    }
    const app = useAppStore.getState();
    if (app.currentProject) {
      await app.closeProject();
    }
    useAppStore.getState().setNewProjectDialogOpen(true);
    if (
      onOpenNewFallback &&
      typeof document !== 'undefined' &&
      !document.querySelector('.workspace-topbar')
    ) {
      onOpenNewFallback();
    }
  },

  openNewRealProject: async (onOpenNewFallback) => {
    const app = useAppStore.getState();
    if (app.guideOpen) app.closeGuide();
    if (isSandboxShowcaseProject(app.currentProject)) {
      await get().exitShowcaseAndCreateProject(onOpenNewFallback);
      return;
    }
    useAppStore.getState().setNewProjectDialogOpen(true);
    if (
      onOpenNewFallback &&
      typeof document !== 'undefined' &&
      !document.querySelector('.workspace-topbar')
    ) {
      onOpenNewFallback();
    }
  },
}));

// Stage A <-> Stage B bidirectional strict anti-overlap (zero circular dependency):
// whenever the onboarding or whats-new guide modal opens, dismiss any active
// SpotlightTourOverlay synchronously so two backdrops never layer on screen.
registerGuideOpenListener(() => {
  const tour = useTourStore.getState();
  if (tour.active) {
    tour.skipTour();
  }
});

// BUG-W9B-P1-02：离开 00000 示范书或切入任意真实项目时立即清理 6 站聚光灯导览态，严防跨项目串台残留。
useAppStore.subscribe((state, prevState) => {
  if (state.currentProject === prevState.currentProject) return;
  const enteredRealProject =
    state.currentProject !== null && !isSandboxShowcaseProject(state.currentProject);
  const leftSandboxProject =
    isSandboxShowcaseProject(prevState.currentProject) &&
    !isSandboxShowcaseProject(state.currentProject);
  if (enteredRealProject || leftSandboxProject) {
    const tour = useTourStore.getState();
    if (tour.active || tour.sandboxReplayData !== null) {
      useTourStore.setState({ active: false, sandboxReplayData: null });
    }
  }
});

registerProjectReset(() => {
  const app = useAppStore.getState();
  if (!isSandboxShowcaseProject(app.currentProject)) {
    const tour = useTourStore.getState();
    if (tour.active || tour.sandboxReplayData !== null) {
      useTourStore.setState({ active: false, sandboxReplayData: null });
    }
  }
});

const handledEvents = new WeakSet<Event>();

/**
 * Idempotent event bridge hook so `closure:onboarding-action` works whether the user
 * is on the empty bookshelf (`ProjectsWelcome`) or inside `WorkspaceLayout`.
 */
export function useOnboardingActionBridge(onOpenNewFallback?: () => void): void {
  const fallbackRef = useRef(onOpenNewFallback);
  fallbackRef.current = onOpenNewFallback;

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onEvent = (event: Event) => {
      if (handledEvents.has(event)) return;
      handledEvents.add(event);
      const detail = (event as CustomEvent<OnboardingBridgeAction | undefined>).detail;
      if (!detail || typeof detail.type !== 'string') return;
      if (detail.type === 'start-showcase-tour') {
        void useTourStore.getState().openShowcaseAndStartTour();
      } else if (detail.type === 'open-showcase-only') {
        void useTourStore.getState().openShowcaseOnly();
      } else if (detail.type === 'open-new-project') {
        void useTourStore.getState().openNewRealProject(fallbackRef.current);
      }
    };
    window.addEventListener(ONBOARDING_ACTION_EVENT, onEvent);
    return () => window.removeEventListener(ONBOARDING_ACTION_EVENT, onEvent);
  }, []);
}
