import { useCallback, useEffect, useRef, useState } from 'react';
import { isSameCanonicalProjectPath } from '../store/canonicalProjectPath';
import { registerDomainStoreReset, registerProjectReset } from '../store/resetRegistry';

// Shared deduplicated document.visibilitychange listener (at most 1 DOM listener).
type VisibilityListener = (visible: boolean) => void;
const visibilityListeners = new Set<VisibilityListener>();
let visibilityAttached = false;

function dispatchVisibilityChange(): void {
  const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
  for (const fn of [...visibilityListeners]) {
    try {
      fn(visible);
    } catch {
      /* isolate subscriber errors */
    }
  }
}

export function subscribeDocumentVisibility(listener: VisibilityListener): () => void {
  visibilityListeners.add(listener);
  if (!visibilityAttached && typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', dispatchVisibilityChange);
    visibilityAttached = true;
  }
  return () => {
    visibilityListeners.delete(listener);
    if (visibilityAttached && visibilityListeners.size === 0 && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', dispatchVisibilityChange);
      visibilityAttached = false;
    }
  };
}
export function getDocumentVisibilityListenerCount(): number {
  return visibilityListeners.size;
}

// Store-level monotonic epoch + per-channel request sequence guard.
export interface ProjectIdentity {
  path?: string | null;
  projectId?: string | null;
}
export interface ProjectScopeToken {
  readonly epoch: number;
  readonly seq: number;
  readonly projectPath: string | null;
  readonly projectId: string | null;
  isCurrent(): boolean;
  isSameScope(): boolean;
}
export interface ProjectEpochGuard {
  readonly epoch: number;
  invalidate(): number;
  cancelChannel(channel?: string): number;
  begin(channel?: string): ProjectScopeToken;
  isScopeCurrent(
    capturedEpoch: number,
    projectPath?: string | null,
    projectId?: string | null,
  ): boolean;
}

export function createProjectEpochGuard(options?: {
  domainId?: string;
  getProject?: () => ProjectIdentity | null | undefined;
  onReset?: () => void;
}): ProjectEpochGuard {
  let epoch = 0,
    seqCounter = 0;
  const seqs = new Map<string, number>();
  const bump = (ch: string) => {
    const n = ++seqCounter;
    seqs.set(ch, n);
    return n;
  };
  const isScopeCurrent = (
    capturedEpoch: number,
    path: string | null = null,
    projectId: string | null = null,
  ) => {
    if (capturedEpoch !== epoch) return false;
    if (!options?.getProject) return true;
    const cur = options.getProject();
    return (
      (cur?.projectId ?? null) === projectId && isSameCanonicalProjectPath(cur?.path ?? null, path)
    );
  };
  const invalidate = () => {
    epoch += 1;
    seqs.clear();
    return epoch;
  };
  if (options?.onReset) {
    const fn = options.onReset;
    const handler = () => {
      invalidate();
      fn();
    };
    if (options.domainId) {
      registerDomainStoreReset(options.domainId, handler);
    } else {
      registerProjectReset(handler);
    }
  }
  return {
    get epoch() {
      return epoch;
    },
    invalidate,
    cancelChannel: (channel = 'default') => bump(channel),
    begin(channel = 'default'): ProjectScopeToken {
      const capturedEpoch = epoch,
        seq = bump(channel),
        proj = options?.getProject?.();
      const projectPath = proj?.path ?? null,
        projectId = proj?.projectId ?? null;
      return {
        epoch: capturedEpoch,
        seq,
        projectPath,
        projectId,
        isSameScope: () => isScopeCurrent(capturedEpoch, projectPath, projectId),
        isCurrent: () =>
          isScopeCurrent(capturedEpoch, projectPath, projectId) && seqs.get(channel) === seq,
      };
    },
    isScopeCurrent,
  };
}

// React project-scoped async resource hook & factory.
export interface ProjectResourceOptions<TData> {
  projectPath: string | null | undefined;
  projectOpenEpoch?: number;
  enabled?: boolean;
  refreshOnVisible?: boolean;
  initialData?: TData | null;
  fetcher: (ctx: { projectPath: string; epoch: number; signal: AbortSignal }) => Promise<TData>;
}
export interface ProjectResourceState<TData> {
  data: TData | null;
  loading: boolean;
  error: Error | null;
  epoch: number;
  reload: () => Promise<void>;
}

export function useProjectResource<TData>(
  options: ProjectResourceOptions<TData>,
): ProjectResourceState<TData> {
  const { projectPath, projectOpenEpoch = 0, enabled = true, refreshOnVisible = false } = options;
  const fetcherRef = useRef(options.fetcher);
  fetcherRef.current = options.fetcher;
  const epochRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const [data, setData] = useState<TData | null>(options.initialData ?? null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const reload = useCallback(async () => {
    abortRef.current?.abort();
    const nextEpoch = ++epochRef.current;
    if (!projectPath || !enabled) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const next = await fetcherRef.current({
        projectPath,
        epoch: nextEpoch,
        signal: controller.signal,
      });
      if (epochRef.current === nextEpoch && !controller.signal.aborted) {
        setData(next);
        setLoading(false);
      }
    } catch (err) {
      if (epochRef.current === nextEpoch && !controller.signal.aborted) {
        setError(err instanceof Error ? err : new Error(String(err)));
        setLoading(false);
      }
    }
  }, [projectPath, enabled]);
  useEffect(() => {
    setData(options.initialData ?? null);
    setError(null);
    void reload();
    return () => {
      epochRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [projectPath, projectOpenEpoch, enabled, reload]);
  useEffect(() => {
    if (!refreshOnVisible || !projectPath || !enabled) return;
    return subscribeDocumentVisibility((visible) => {
      if (visible) void reload();
    });
  }, [refreshOnVisible, projectPath, enabled, reload]);
  return { data, loading, error, epoch: epochRef.current, reload };
}

export function createProjectResource<TData>(
  config: Omit<ProjectResourceOptions<TData>, 'projectPath' | 'projectOpenEpoch' | 'enabled'>,
) {
  return (
    projectPath: string | null | undefined,
    opts?: { projectOpenEpoch?: number; enabled?: boolean },
  ) => useProjectResource({ ...config, projectPath, ...opts });
}

// Declarative multi-surface visibility coordinator (consolidates App.tsx visibility hooks).
export interface ProjectSurfaceVisibilityBinding {
  key: string;
  visible: boolean;
  onVisibility: (visible: boolean) => void;
  projectScoped?: boolean;
}
export function useProjectSurfaceVisibility(
  bindings: readonly ProjectSurfaceVisibilityBinding[],
  projectKey: string | null,
  projectOpenEpoch: number,
): void {
  const prevRef = useRef(
    new Map<
      string,
      {
        visible: boolean;
        scopeKey: string;
        onVisibility: (v: boolean) => void;
        projectScoped: boolean;
      }
    >(),
  );
  const scopeKey = `${projectKey ?? ''}::${projectOpenEpoch}`;
  useEffect(() => {
    const prevMap = prevRef.current;
    for (const b of bindings) {
      const projectScoped = b.projectScoped !== false;
      const effectiveScope = projectScoped ? scopeKey : '__global__';
      const prev = prevMap.get(b.key);
      const scopeChanged = prev !== undefined && prev.scopeKey !== effectiveScope;
      if (scopeChanged && prev.visible && prev.projectScoped) prev.onVisibility(false);
      if (
        !prev ||
        prev.visible !== b.visible ||
        scopeChanged ||
        prev.onVisibility !== b.onVisibility
      ) {
        b.onVisibility(b.visible);
        prevMap.set(b.key, {
          visible: b.visible,
          scopeKey: effectiveScope,
          onVisibility: b.onVisibility,
          projectScoped,
        });
      }
    }
  });
  useEffect(
    () => () => {
      for (const p of prevRef.current.values())
        if (p.visible && p.projectScoped) p.onVisibility(false);
      prevRef.current.clear();
    },
    [],
  );
}
