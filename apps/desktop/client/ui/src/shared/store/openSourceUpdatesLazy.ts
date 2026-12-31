import { useAppStore } from './appStore';
import { getSourceUpdatesCloseEpoch } from './domainActiveRunRegistry';
import { sameProjectPath } from './projectRunBusy';

/**
 * Single-source lazy opener for `sourceUpdatesStore` used by initial-shell callers
 * (`StatusBar`, `CommandPalette`, `commandRegistry`), keeping `sourceUpdatesStore` out
 * of the entry chunk while guarding against project-switch, navigation, and close races
 * while the async chunk loads.
 */
export function openSourceUpdatesLazy(
  mode: 'batch' | 'detail' = 'batch',
  chapterId?: string,
): void {
  const live = useAppStore.getState();
  const targetProjectPath = live.currentProject?.path;
  if (!targetProjectPath || live.activePage !== 'writing' || (live.mainView ?? 'page') !== 'page') {
    return;
  }
  const targetOpenEpoch = live.projectOpenEpoch;
  const capturedCloseEpoch = getSourceUpdatesCloseEpoch();

  void import('./sourceUpdatesStore')
    .then(({ useSourceUpdatesStore }) => {
      const after = useAppStore.getState();
      if (
        !sameProjectPath(after.currentProject?.path, targetProjectPath) ||
        after.projectOpenEpoch !== targetOpenEpoch ||
        after.activePage !== 'writing' ||
        (after.mainView ?? 'page') !== 'page' ||
        getSourceUpdatesCloseEpoch() !== capturedCloseEpoch
      ) {
        return;
      }
      useSourceUpdatesStore.getState().showSourceUpdates(mode, chapterId);
    })
    .catch((err) => {
      console.warn('[sourceUpdates] lazy store load failed:', err);
    });
}
