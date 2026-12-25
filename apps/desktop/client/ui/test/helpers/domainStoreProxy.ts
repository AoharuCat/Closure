import type { StoreApi } from 'zustand/vanilla';
import { useAppStore } from '../../src/shared/store/appStore';
import { runProjectResets } from '../../src/shared/store/resetRegistry';

export function createDomainStoreProxy<TState extends object>(
  domainStore: StoreApi<any>,
  appKeys: readonly string[],
  initialAppState: Record<string, unknown>,
  initialDomainState?: Record<string, unknown>,
): StoreApi<TState> {
  const nextPath =
    (initialAppState.currentProject as { path?: string } | null | undefined)?.path ?? null;
  runProjectResets({ reason: 'switch', previousProjectPath: null, nextProjectPath: nextPath });
  if (initialDomainState) domainStore.setState(initialDomainState);
  useAppStore.setState(initialAppState as never);
  const keySet = new Set(appKeys);
  const getState = (): TState => {
    const app = useAppStore.getState() as unknown as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...domainStore.getState() };
    for (const k of appKeys) merged[k] = app[k];
    return merged as TState;
  };
  const proxy: StoreApi<TState> = {
    getState,
    getInitialState: getState,
    subscribe: (listener) => domainStore.subscribe(listener as never),
    setState: (partial) => {
      const obj = typeof partial === 'function' ? partial(getState()) : partial;
      if (!obj || typeof obj !== 'object') return;
      const appPatch: Record<string, unknown> = {};
      const domainPatch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        (keySet.has(k) ? appPatch : domainPatch)[k] = v;
      }
      if (Object.keys(appPatch).length) useAppStore.setState(appPatch as never);
      if (Object.keys(domainPatch).length) domainStore.setState(domainPatch);
    },
  };
  return proxy;
}

export function resetChapterReviewStore(domainStore: StoreApi<any>): void {
  domainStore.setState({
    pausedReviewBySession: {},
    reviewPresentationUnavailableBySession: {},
    reviewResumingBySession: {},
    reviewResumeErrorBySession: {},
    reviewSelectionBySession: {},
    compiledIntentBySession: {},
    intentCompilingBySession: {},
    intentCompileErrorBySession: {},
  });
}

export function attachChapterReviewStore<TState extends object>(
  baseStore: StoreApi<TState>,
  chapterReviewStore: StoreApi<any>,
  options?: { syncAppStore?: boolean; initAppState?: Record<string, unknown> },
): { store: StoreApi<TState>; dispose: () => void } {
  resetChapterReviewStore(chapterReviewStore);
  if (options?.initAppState) useAppStore.setState(options.initAppState as never);
  const getMerged = (): TState => ({ ...baseStore.getState(), ...chapterReviewStore.getState() });
  const dispose = options?.syncAppStore
    ? useAppStore.subscribe((next, prev) => {
        const patch: Record<string, unknown> = {};
        if (next.chainRunBySession !== prev.chainRunBySession && next.chainRunBySession) {
          patch.chainRunBySession = next.chainRunBySession;
        }
        if (
          next.chainRunAnchorByProject !== prev.chainRunAnchorByProject &&
          next.chainRunAnchorByProject
        ) {
          patch.chainRunAnchorByProject = next.chainRunAnchorByProject;
        }
        if (Object.keys(patch).length > 0) baseStore.setState(patch as never);
      })
    : () => {};
  const store: StoreApi<TState> = {
    ...baseStore,
    getState: getMerged,
    getInitialState: getMerged,
    setState: (partial, replace) => {
      const obj = typeof partial === 'function' ? partial(getMerged()) : partial;
      if (obj && typeof obj === 'object' && 'pausedReviewBySession' in obj) {
        chapterReviewStore.setState({
          pausedReviewBySession: (obj as Record<string, unknown>).pausedReviewBySession,
        });
      }
      baseStore.setState(partial as never, replace as never);
      if (options?.syncAppStore) {
        const s = baseStore.getState() as Record<string, unknown>;
        useAppStore.setState({
          currentProject: s.currentProject as never,
          activeChapterId: s.activeChapterId as never,
          resolvedLocale: s.resolvedLocale as never,
          modelConfig: s.modelConfig as never,
          chainRunBySession: s.chainRunBySession as never,
          agentSessionId: s.agentSessionId as never,
        } as never);
      }
    },
  };
  return { store, dispose };
}
