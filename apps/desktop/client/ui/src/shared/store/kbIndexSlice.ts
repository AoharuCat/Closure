/**
 * KB index management slice (Story 2.7 B段). Powers the「知识库索引」settings
 * page: derived-index status (craft global + current-project story) + manual
 * rebuild actions. Mirrors the slice composition pattern (settingsSlice /
 * backgroundTasksSlice): project-scoped state self-registers a project-reset so
 * switching projects never bleeds the previous project's story counts into the
 * new one (spec/ui/state-management invariant).
 *
 * Rebuild feedback: the manual rebuild IPCs return typed results synchronously
 * (StoryRebuildResult / CraftRebuildResult, 模式 A), so the slice surfaces a
 * success/pending/error toast directly from the result — distinct from the watcher's
 * fire-and-forget backfill, which goes through the `closure:indexed` event →
 * useToolEvents toast pipeline (C段). One toast per click, no event coupling.
 */
import type { StateCreator } from 'zustand';
import type {
  CraftRebuildResult,
  IndexStatus,
  StoryRebuildResult,
} from '@closure/shared-contracts';
import { createProjectEpochGuard } from '../hooks/createProjectResource';
import { useToastStore } from './toastStore';
import { translate } from '../i18n/useI18n';
import { fetchIndexStatus, rebuildCraft, rebuildStory } from '../api/kbIndex';

export type KbIndexRebuild = 'craft' | 'story';

export type KbIndexSlice = {
  indexStatus: IndexStatus | null;
  indexLoading: boolean;
  indexError: string | null;
  /** Which rebuild is in flight (craft | story), or null when idle. Drives the
   *  per-button disabled +「重建中…」affordance on the settings page. */
  indexRebuilding: KbIndexRebuild | null;
  fetchIndexStatus: () => Promise<void>;
  rebuildCraftIndex: () => Promise<void>;
  rebuildStoryIndex: () => Promise<void>;
};

type Deps = KbIndexSlice & {
  currentProject: { projectId?: string; path?: string } | null;
  resolvedLocale: string;
};

/** Map a rebuild error code to a translated user message. Both rebuild IPCs use
 *  the same 模式 A codes (no-embedding-model / operation-failed), plus story adds
 *  no-project-path and sweep-in-progress (CR-T2-005). The message is surfaced as
 *  an error toast. */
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

export const createKbIndexSlice: StateCreator<Deps, [], [], KbIndexSlice> = (set, get) => {
  const guard = createProjectEpochGuard({
    getProject: () => get().currentProject,
    onReset: () => {
      set({ indexStatus: null, indexLoading: false, indexRebuilding: null, indexError: null });
    },
  });

  return {
    indexStatus: null,
    indexError: null,
    indexLoading: false,
    indexRebuilding: null,

    async fetchIndexStatus() {
      const projectId = get().currentProject?.projectId;
      const req = guard.begin('read');
      set({ indexLoading: true, indexError: null });
      try {
        const status = await fetchIndexStatus(projectId);
        if (req.isCurrent()) set({ indexStatus: status });
      } catch (err) {
        if (!req.isCurrent()) return;
        const locale = get().resolvedLocale ?? 'en-US';
        useToastStore.getState().showToast(
          translate(locale, 'kbIndex.statusLoadFailed', {
            reason: err instanceof Error ? err.message : String(err),
          }),
          'error',
        );
        set({ indexStatus: null, indexError: err instanceof Error ? err.message : String(err) });
      } finally {
        if (req.isCurrent()) set({ indexLoading: false });
      }
    },

    async rebuildCraftIndex() {
      if (get().indexRebuilding) return;
      const req = guard.begin('rebuild');
      const locale = get().resolvedLocale ?? 'en-US';
      set({ indexRebuilding: 'craft' });
      try {
        const result = (await rebuildCraft()) as CraftRebuildResult | null;
        if (!req.isCurrent()) return;
        if (result && result.ok) {
          await get().fetchIndexStatus();
          if (!req.isCurrent()) return;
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
          useToastStore
            .getState()
            .showToast(rebuildErrorMessage(locale, result.error, ''), 'error');
          await get().fetchIndexStatus();
        } else {
          await get().fetchIndexStatus();
        }
      } catch (err) {
        if (!req.isCurrent()) return;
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
        if (req.isCurrent()) set({ indexRebuilding: null });
      }
    },

    async rebuildStoryIndex() {
      if (get().indexRebuilding) return;
      const req = guard.begin('rebuild');
      const locale = get().resolvedLocale ?? 'en-US';
      const projectId = get().currentProject?.projectId;
      if (!projectId) {
        useToastStore
          .getState()
          .showToast(translate(locale, 'kbIndex.errorNoProjectPath'), 'error');
        return;
      }
      set({ indexRebuilding: 'story' });
      try {
        const result = (await rebuildStory(projectId)) as StoryRebuildResult | null;
        if (!req.isCurrent()) return;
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
        if (!req.isCurrent()) return;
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
        if (req.isCurrent()) set({ indexRebuilding: null });
      }
    },
  };
};
