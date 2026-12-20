/**
 * Typed frontend adapter and per-project cache for `style-exemplars:load` / `style-exemplars:mutate`.
 * Uses `callDesktop` (never touches `window.closureDesktop` directly) so renderer code stays
 * compliant with architecture rules and works cleanly with mocked bridges in unit tests.
 */
import type {
  DeconStyleExemplarPack,
  ProjectStyleExemplarLibrary,
  StyleExemplarsLoadRequest,
  StyleExemplarsLoadResult,
  StyleExemplarsMutateRequest,
  StyleExemplarsMutateResult,
} from '@closure/shared-contracts';
import { callDesktop, hasDesktopMethod, toDesktopErrorMessage } from './callDesktop';
import { canonicalProjectKey } from '../store/canonicalProjectPath';

export interface StyleExemplarCacheEntry {
  readonly library: ProjectStyleExemplarLibrary | null;
  readonly hiddenByTrack: boolean;
  readonly fetchedAt: number;
}

const projectLibraryCache = new Map<string, StyleExemplarCacheEntry>();
const cacheListeners = new Set<(projectKey: string | null) => void>();

function normalizeKey(projectPath: string | null | undefined): string | null {
  if (!projectPath?.trim()) return null;
  const key = canonicalProjectKey(projectPath);
  return key || projectPath.trim().toLowerCase();
}

function notifyListeners(projectKey: string | null): void {
  for (const listener of cacheListeners) {
    try {
      listener(projectKey);
    } catch {
      // Keep notifying remaining listeners.
    }
  }
}

export function subscribeStyleExemplarsCache(
  listener: (projectKey: string | null) => void,
): () => void {
  cacheListeners.add(listener);
  return () => {
    cacheListeners.delete(listener);
  };
}

export function getCachedStyleExemplars(
  projectPath: string | null | undefined,
): StyleExemplarCacheEntry | undefined {
  const key = normalizeKey(projectPath);
  return key ? projectLibraryCache.get(key) : undefined;
}

export function setCachedStyleExemplars(
  projectPath: string | null | undefined,
  entry: { library: ProjectStyleExemplarLibrary | null; hiddenByTrack?: boolean },
): void {
  const key = normalizeKey(projectPath);
  if (!key) return;
  projectLibraryCache.set(key, {
    library: entry.library,
    hiddenByTrack: entry.hiddenByTrack === true,
    fetchedAt: Date.now(),
  });
  notifyListeners(key);
}

export function clearCachedStyleExemplars(projectPath?: string | null): void {
  if (!projectPath) {
    if (projectLibraryCache.size === 0) return;
    projectLibraryCache.clear();
    notifyListeners(null);
    return;
  }
  const key = normalizeKey(projectPath);
  if (!key) return;
  projectLibraryCache.delete(key);
  notifyListeners(key);
}

export function hasStyleExemplarsBridge(): boolean {
  return (
    hasDesktopMethod('setting', 'loadStyleExemplars') &&
    hasDesktopMethod('setting', 'mutateStyleExemplars')
  );
}

export async function loadStyleExemplars(
  input: StyleExemplarsLoadRequest,
): Promise<StyleExemplarsLoadResult> {
  if (!hasDesktopMethod('setting', 'loadStyleExemplars')) {
    return { ok: false, error: 'style-exemplars-bridge-unavailable' };
  }
  try {
    const res = await callDesktop('setting', 'loadStyleExemplars', input);
    if (input.mode === 'project' && input.projectPath && res.ok) {
      setCachedStyleExemplars(input.projectPath, {
        library: res.library ?? null,
        hiddenByTrack: res.hiddenByTrack === true,
      });
    }
    return res;
  } catch (err) {
    return { ok: false, error: toDesktopErrorMessage(err) };
  }
}

export async function mutateStyleExemplars(
  input: StyleExemplarsMutateRequest,
): Promise<StyleExemplarsMutateResult> {
  if (!hasDesktopMethod('setting', 'mutateStyleExemplars')) {
    return { ok: false, error: 'style-exemplars-bridge-unavailable' };
  }
  try {
    const res = await callDesktop('setting', 'mutateStyleExemplars', input);
    if (res.ok && input.projectPath && res.library !== undefined) {
      setCachedStyleExemplars(input.projectPath, {
        library: res.library ?? null,
        hiddenByTrack: false,
      });
    }
    return res;
  } catch (err) {
    return { ok: false, error: toDesktopErrorMessage(err) };
  }
}

export async function loadProjectStyleExemplarLibrary(
  projectPath: string,
  options?: { force?: boolean },
): Promise<StyleExemplarsLoadResult> {
  if (!options?.force) {
    const cached = getCachedStyleExemplars(projectPath);
    if (cached) {
      return {
        ok: true,
        library: cached.library,
        hiddenByTrack: cached.hiddenByTrack,
      };
    }
  }
  return loadStyleExemplars({ mode: 'project', projectPath });
}

export async function loadDeconStyleExemplarPack(
  jobId: string,
  projectPath?: string,
): Promise<{
  ok: boolean;
  exemplarPack: DeconStyleExemplarPack | null;
  hiddenByTrack: boolean;
  error?: string;
}> {
  const res = await loadStyleExemplars({
    mode: 'decon_job',
    jobId,
    ...(projectPath ? { projectPath } : {}),
  });
  return {
    ok: res.ok,
    exemplarPack: res.exemplarPack ?? null,
    hiddenByTrack: res.hiddenByTrack === true,
    ...(res.error ? { error: res.error } : {}),
  };
}
