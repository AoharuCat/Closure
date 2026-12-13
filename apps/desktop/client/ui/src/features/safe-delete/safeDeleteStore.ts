import { create } from 'zustand';
import type {
  DeleteImpactReport,
  DeleteTarget,
  ExtendedChapterDeletePolicy,
} from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { refreshProjectDocument } from '../../shared/store/projectSubscription';
import { registerProjectReset } from '../../shared/store/resetRegistry';
import { normalizePath } from '../../shared/utils/paths';

export type SafeDeleteModalMode = 'safe_delete' | 'chapter_rollback';

export interface SafeDeleteModalRequest {
  mode: SafeDeleteModalMode;
  projectPath: string;
  target?: DeleteTarget;
  /** True when deleting a non-latest chapter so the 2-policy numbering selector is displayed. */
  isIntermediateChapter?: boolean;
  initialChapterPolicy?: ExtendedChapterDeletePolicy;
  initialRollbackPolicy?: 'rollback_latest_keep_episode' | 'rollback_latest_with_episode';
  chapterId?: string;
  operationId?: string;
  initialReport?: DeleteImpactReport;
  reason?: string;
  onCompleted?: () => void;
}

export interface SafeDeleteStoreState {
  modalOpen: boolean;
  modalRequest: SafeDeleteModalRequest | null;
  trashDrawerOpen: boolean;
  trashProjectPath: string | null;
  trashRefreshToken: number;
  openSafeDelete: (params: {
    projectPath: string;
    target: DeleteTarget;
    isIntermediateChapter?: boolean;
    initialChapterPolicy?: ExtendedChapterDeletePolicy;
    operationId?: string;
    initialReport?: DeleteImpactReport;
    reason?: string;
    onCompleted?: () => void;
  }) => void;
  openChapterRollback: (params: {
    projectPath: string;
    chapterId?: string;
    initialPolicy?: 'rollback_latest_keep_episode' | 'rollback_latest_with_episode';
    operationId?: string;
    initialReport?: DeleteImpactReport;
    reason?: string;
    onCompleted?: () => void;
  }) => void;
  closeModal: () => void;
  openTrashDrawer: (params: { projectPath: string }) => void;
  closeTrashDrawer: () => void;
  bumpTrashRefresh: () => void;
  reset: () => void;
}

let ensurePortalCallback: (() => void) | null = null;

export function registerSafeDeletePortalEnsurer(cb: (() => void) | null): void {
  ensurePortalCallback = cb;
}

export const useSafeDeleteStore = create<SafeDeleteStoreState>((set) => ({
  modalOpen: false,
  modalRequest: null,
  trashDrawerOpen: false,
  trashProjectPath: null,
  trashRefreshToken: 0,

  openSafeDelete: (params) => {
    ensurePortalCallback?.();
    set({
      modalOpen: true,
      modalRequest: {
        mode: 'safe_delete',
        projectPath: params.projectPath,
        target: params.target,
        isIntermediateChapter: params.isIntermediateChapter,
        initialChapterPolicy: params.initialChapterPolicy,
        operationId: params.operationId,
        initialReport: params.initialReport,
        reason: params.reason,
        onCompleted: params.onCompleted,
      },
    });
  },

  openChapterRollback: (params) => {
    ensurePortalCallback?.();
    set({
      modalOpen: true,
      modalRequest: {
        mode: 'chapter_rollback',
        projectPath: params.projectPath,
        chapterId: params.chapterId,
        initialRollbackPolicy: params.initialPolicy ?? 'rollback_latest_keep_episode',
        operationId: params.operationId,
        initialReport: params.initialReport,
        reason: params.reason,
        onCompleted: params.onCompleted,
      },
    });
  },

  closeModal: () => set({ modalOpen: false, modalRequest: null }),

  openTrashDrawer: ({ projectPath }) => {
    ensurePortalCallback?.();
    set((s) => ({
      trashDrawerOpen: true,
      trashProjectPath: projectPath,
      trashRefreshToken: s.trashRefreshToken + 1,
    }));
  },

  closeTrashDrawer: () => set({ trashDrawerOpen: false, trashProjectPath: null }),

  bumpTrashRefresh: () => set((s) => ({ trashRefreshToken: s.trashRefreshToken + 1 })),

  reset: () =>
    set({
      modalOpen: false,
      modalRequest: null,
      trashDrawerOpen: false,
      trashProjectPath: null,
      trashRefreshToken: 0,
    }),
}));

registerProjectReset(() => {
  useSafeDeleteStore.getState().reset();
});

/**
 * Synchronize open editor tabs, ProjectTree, and appStore document after a SafeDelete,
 * Latest Chapter Rollback, or Trash Restore completes.
 */
export async function syncWorkspaceAfterSafeDeleteMutation(params: {
  projectPath: string;
  closedRelativePaths?: readonly string[];
}): Promise<void> {
  const { projectPath, closedRelativePaths = [] } = params;
  const store = useAppStore.getState();

  for (const rel of closedRelativePaths) {
    if (!rel) continue;
    const fullPath = normalizePath(`${projectPath}/${rel.replace(/^\/+/, '')}`);
    store.closeFilesUnder?.(fullPath);
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('closure:tool-event', {
        detail: { type: 'file:changed', projectPath },
      }),
    );
    window.dispatchEvent(
      new CustomEvent('closure:tool-event', {
        detail: { type: 'git:changed', projectPath },
      }),
    );
  }

  if (sameProjectPath(store.currentProject?.path, projectPath)) {
    await refreshProjectDocument(useAppStore, projectPath, {
      hydrate: false,
      forceFullReload: true,
    }).catch(() => undefined);
    await store.refreshWordCount?.().catch(() => undefined);
  }
}
