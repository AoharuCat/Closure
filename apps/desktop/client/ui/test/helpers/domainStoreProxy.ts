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
