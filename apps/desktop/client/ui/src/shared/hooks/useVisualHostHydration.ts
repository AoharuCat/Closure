import { useEffect } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { hasVisualStudioBridge } from '../api/visualStudioApi';
import { useAppStore } from '../store/appStore';
import { useVisualStudioStore } from '../store/visualStudioStore';
import { canonicalProjectPath } from '../store/canonicalProjectPath';

let lastObservedScopeKey: string | null = null;
const hydratedScopeKeys = new Set<string>();
const inFlightScopeKeys = new Set<string>();

function buildScopeKey(projectId: string, projectPath?: string | null): string {
  const normPath = projectPath ? canonicalProjectPath(projectPath) : '';
  return `${projectId}::${normPath}`;
}

/** Test-only reset helper for deterministic cold-start hydration assertions. */
export function resetVisualHostHydrationCache(): void {
  lastObservedScopeKey = null;
  hydratedScopeKeys.clear();
  inFlightScopeKeys.clear();
}

/**
 * Lightweight, deduplicated cold-start visual hydration hook for host pages.
 * On first mount for a given project, lazily populates `visualAssets` and
 * `visualDirectorPlan` once so host visual strips show real assets & director
 * prompts immediately without requiring the user to visit Visual Studio first.
 * Automatically resets when switching projects and degrades to a no-op when
 * the desktop visualStudio bridge is absent.
 */
export function useVisualHostHydration(override?: {
  projectId?: string | null;
  projectPath?: string | null;
}): void {
  const { storeProjectId, storeProjectPath } = useAppStore(
    useShallow((s) => ({
      storeProjectId: s.currentProject?.projectId ?? null,
      storeProjectPath: s.currentProject?.path ?? null,
    })),
  );
  const {
    visualStudioProjectId,
    visualAssetsCount,
    visualAssetsLoading,
    visualDirectorPlanProjectId,
    visualDirectorLoading,
    refreshVisualAssets,
    refreshVisualDirectorPlan,
  } = useVisualStudioStore(
    useShallow((s) => ({
      visualStudioProjectId: s.visualStudioProjectId,
      visualAssetsCount: s.visualAssets.length,
      visualAssetsLoading: s.visualAssetsLoading,
      visualDirectorPlanProjectId: s.visualDirectorPlan?.projectId ?? null,
      visualDirectorLoading: s.visualDirectorLoading,
      refreshVisualAssets: s.refreshVisualAssets,
      refreshVisualDirectorPlan: s.refreshVisualDirectorPlan,
    })),
  );

  const projectId = override?.projectId ?? storeProjectId;
  const projectPath = override?.projectPath ?? storeProjectPath;

  useEffect(() => {
    if (!projectId) {
      if (lastObservedScopeKey !== null) {
        lastObservedScopeKey = null;
        hydratedScopeKeys.clear();
        inFlightScopeKeys.clear();
      }
      return;
    }

    const scopeKey = buildScopeKey(projectId, projectPath);
    if (lastObservedScopeKey !== null && lastObservedScopeKey !== scopeKey) {
      hydratedScopeKeys.clear();
      inFlightScopeKeys.clear();
    }
    lastObservedScopeKey = scopeKey;

    if (!hasVisualStudioBridge()) return;
    if (hydratedScopeKeys.has(scopeKey) || inFlightScopeKeys.has(scopeKey)) return;

    const needsAssets =
      !visualAssetsLoading && (visualStudioProjectId !== projectId || visualAssetsCount === 0);
    const needsPlan = !visualDirectorLoading && visualDirectorPlanProjectId !== projectId;

    if (!needsAssets && !needsPlan) {
      hydratedScopeKeys.add(scopeKey);
      return;
    }

    inFlightScopeKeys.add(scopeKey);
    const tasks: Array<Promise<unknown>> = [];
    if (needsAssets) {
      tasks.push(
        refreshVisualAssets({
          projectId,
          ...(projectPath ? { projectPath } : {}),
          migrateLegacy: true,
        }),
      );
    }
    if (needsPlan) {
      tasks.push(refreshVisualDirectorPlan(projectId));
    }

    void Promise.allSettled(tasks).finally(() => {
      inFlightScopeKeys.delete(scopeKey);
      if (lastObservedScopeKey === scopeKey) {
        hydratedScopeKeys.add(scopeKey);
      }
    });
  }, [
    projectId,
    projectPath,
    visualStudioProjectId,
    visualAssetsCount,
    visualAssetsLoading,
    visualDirectorPlanProjectId,
    visualDirectorLoading,
    refreshVisualAssets,
    refreshVisualDirectorPlan,
  ]);
}
