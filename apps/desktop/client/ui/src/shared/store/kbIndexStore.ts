import { create } from 'zustand';
import type {
  CraftRebuildResult,
  IndexStatus,
  StoryRebuildResult,
} from '@closure/shared-contracts';
import { createProjectEpochGuard } from '../hooks/createProjectResource';
import { useToastStore } from './toastStore';
import { translate } from '../i18n/useI18n';
import { fetchIndexStatus, rebuildCraft, rebuildStory } from '../api/kbIndex';
import { useAppStore } from './appStore';

export type KbIndexRebuild = 'craft' | 'story';

export type KbIndexState = {
  indexStatus: IndexStatus | null;
  indexLoading: boolean;
  indexError: string | null;
  indexRebuilding: KbIndexRebuild | null;
  fetchIndexStatus: () => Promise<void>;
  rebuildCraftIndex: () => Promise<void>;
  rebuildStoryIndex: () => Promise<void>;
};

function rebuildErrorMessage(locale: string, error: string, fallback: string): string {
  switch (error) {
    case 'no-embedding-model':
      return translate(locale, 'kbIndex.errorNoEmbeddingModel');
    case 'no-project-path':
      return translate(locale, 'kbIndex.errorNoProjectPath');
    case 'sweep-in-progress':
      return translate(locale, 'kbIndex.errorSweepInProgress');
    case 'operation-failed':
      return translate(locale, 'kbIndex.errorOperationFailed');
    default:
      return fallback || translate(locale, 'kbIndex.errorOperationFailed');
  }
}

const guard = createProjectEpochGuard({
  domainId: 'kb-index',
  getProject: () => useAppStore.getState().currentProject,
  onReset: () => {
    useKbIndexStore.setState({
      indexStatus: null,
      indexLoading: false,
      indexRebuilding: null,
      indexError: null,
    });
  },
});

export const useKbIndexStore = create<KbIndexState>()((set, get) => ({
  indexStatus: null,
  indexError: null,
  indexLoading: false,
  indexRebuilding: null,

  async fetchIndexStatus() {
    const appState = useAppStore.getState();
    const projectId = appState.currentProject?.projectId;
    const capturedOpenEpoch = appState.projectOpenEpoch;
    const req = guard.begin('read');
    set({ indexLoading: true, indexError: null });
    try {
      const status = await fetchIndexStatus(projectId);
      if (req.isCurrent() && useAppStore.getState().projectOpenEpoch === capturedOpenEpoch) {
        set({ indexStatus: status });
      }
    } catch (err) {
      if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== capturedOpenEpoch) return;
      const locale = useAppStore.getState().resolvedLocale ?? 'en-US';
      useToastStore.getState().showToast(
        translate(locale, 'kbIndex.statusLoadFailed', {
          reason: err instanceof Error ? err.message : String(err),
        }),
        'error',
      );
      set({ indexStatus: null, indexError: err instanceof Error ? err.message : String(err) });
    } finally {
      if (req.isCurrent() && useAppStore.getState().projectOpenEpoch === capturedOpenEpoch) {
        set({ indexLoading: false });
      }
    }
  },

  async rebuildCraftIndex() {
    if (get().indexRebuilding) return;
    const appState = useAppStore.getState();
    const capturedOpenEpoch = appState.projectOpenEpoch;
    const req = guard.begin('rebuild');
    const locale = appState.resolvedLocale ?? 'en-US';
    set({ indexRebuilding: 'craft' });
    try {
      const result = (await rebuildCraft()) as CraftRebuildResult | null;
      if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== capturedOpenEpoch) return;
      if (result && result.ok) {
        await get().fetchIndexStatus();
        if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== capturedOpenEpoch)
          return;
        if (get().indexStatus?.sweepInflight) {
          useToastStore
            .getState()
            .showToast(translate(locale, 'kbIndex.errorSweepInProgress'), 'info');
        } else {
          useToastStore
            .getState()
            .showToast(
              translate(locale, 'kbIndex.rebuildCraftSuccess', { n: result.reindexed }),
              'success',
            );
        }
      } else if (result && !result.ok) {
        useToastStore.getState().showToast(rebuildErrorMessage(locale, result.error, ''), 'error');
        await get().fetchIndexStatus();
      } else {
        await get().fetchIndexStatus();
      }
    } catch (err) {
      if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== capturedOpenEpoch) return;
      useToastStore
        .getState()
        .showToast(
          rebuildErrorMessage(
            locale,
            'operation-failed',
            err instanceof Error ? err.message : String(err),
          ),
          'error',
        );
    } finally {
      if (req.isCurrent() && useAppStore.getState().projectOpenEpoch === capturedOpenEpoch) {
        set({ indexRebuilding: null });
      }
    }
  },

  async rebuildStoryIndex() {
    if (get().indexRebuilding) return;
    const appState = useAppStore.getState();
    const capturedOpenEpoch = appState.projectOpenEpoch;
    const req = guard.begin('rebuild');
    const locale = appState.resolvedLocale ?? 'en-US';
    const projectId = appState.currentProject?.projectId;
    if (!projectId) {
      useToastStore.getState().showToast(translate(locale, 'kbIndex.errorNoProjectPath'), 'error');
      return;
    }
    set({ indexRebuilding: 'story' });
    try {
      const result = (await rebuildStory(projectId)) as StoryRebuildResult | null;
      if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== capturedOpenEpoch) return;
      if (result && result.ok) {
        useToastStore
          .getState()
          .showToast(
            translate(locale, 'kbIndex.rebuildStorySuccess', { n: result.reindexed }),
            'success',
          );
      } else if (result && !result.ok) {
        const verificationPending = result.error === 'verification-pending';
        useToastStore
          .getState()
          .showToast(
            verificationPending
              ? translate(locale, 'kbIndex.rebuildStoryVerificationPending')
              : rebuildErrorMessage(locale, result.error, ''),
            verificationPending ? 'info' : 'error',
          );
      }
      await get().fetchIndexStatus();
    } catch (err) {
      if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== capturedOpenEpoch) return;
      useToastStore
        .getState()
        .showToast(
          rebuildErrorMessage(
            locale,
            'operation-failed',
            err instanceof Error ? err.message : String(err),
          ),
          'error',
        );
    } finally {
      if (req.isCurrent() && useAppStore.getState().projectOpenEpoch === capturedOpenEpoch) {
        set({ indexRebuilding: null });
      }
    }
  },
}));
