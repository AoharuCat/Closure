import { canonicalSourceRefJson } from '@closure/shared-contracts';
import type { GraphEvidence } from '@closure/shared-contracts/contracts/character-graph';
import type { GraphNavigationResult } from '@closure/shared-contracts/contracts/character-graph-bridge';
import { coerceAssetCards } from '../setting/cardList';
import { useAppStore } from '../../shared/store/appStore';
import { useSettingStore } from '../../shared/store/settingStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';

type NavigationRequest =
  { kind: 'character'; assetCardId: string } | { kind: 'chapter'; evidence: GraphEvidence };

/** Capture the current project before IPC; a project reset cannot revive an old delivery. */
export function characterGraphNavigationRoute(projectId: string, projectPath: string) {
  const project = useAppStore.getState().currentProject;
  const current = () => {
    const now = useAppStore.getState().currentProject;
    return (
      project !== null &&
      now === project &&
      now.projectId === projectId &&
      sameProjectPath(now.path, projectPath)
    );
  };
  return (
    result: GraphNavigationResult,
    request: NavigationRequest,
    signal: AbortSignal,
  ): 'opened' | 'unavailable' | 'stale' => {
    if (signal.aborted || !current()) return 'unavailable';
    if (result.status !== 'ready') return result.status;
    const target = result.target;
    if (target.projectId !== projectId || target.kind !== request.kind) return 'unavailable';
    const state = useAppStore.getState();
    if (target.kind === 'character' && request.kind === 'character') {
      if (
        target.assetCardId !== request.assetCardId ||
        !coerceAssetCards(state.creativeFields.asset_cards).some(
          (card) => card.id === target.assetCardId && card.type === 'character',
        )
      )
        return 'unavailable';
      const setting = useSettingStore.getState();
      setting.setSettingTab('cards');
      setting.setSettingTypeFilter('character');
      setting.selectSettingCard(target.assetCardId);
      setting.requestSettingDetailOpen();
      state.setActivePage('setting');
      state.setMainView('page');
      const next = useAppStore.getState();
      return current() &&
        next.activePage === 'setting' &&
        next.mainView === 'page' &&
        useSettingStore.getState().settingView.selectedCardId === target.assetCardId
        ? 'opened'
        : 'unavailable';
    }
    if (target.kind !== 'chapter' || request.kind !== 'chapter') return 'unavailable';
    if (
      !request.evidence.navigationRef ||
      request.evidence.status !== 'current' ||
      target.chapterId !== target.source.sourceId ||
      canonicalSourceRefJson(target.source) !== request.evidence.sourceRef
    )
      return 'stale';
    // openFile preserves existing tab content, including unsaved edits. Never open a
    // mismatching tab as current evidence or replace the author's draft to do so.
    const existing = state.openFiles.find((file) => sameProjectPath(file.path, target.filePath));
    if (existing && (existing.kind !== 'text' || existing.content !== target.content))
      return 'stale';
    state.openFile(existing?.path ?? target.filePath, `${target.chapterId}.md`, target.content);
    const next = useAppStore.getState();
    return current() &&
      next.mainView === 'files' &&
      sameProjectPath(next.activeFilePath, target.filePath) &&
      next.openFiles.some(
        (file) =>
          sameProjectPath(file.path, target.filePath) &&
          file.kind === 'text' &&
          file.content === target.content,
      )
      ? 'opened'
      : 'unavailable';
  };
}
