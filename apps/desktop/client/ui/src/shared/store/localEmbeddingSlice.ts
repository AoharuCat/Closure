import type { StateCreator } from 'zustand';
import type { EmbeddingSettingsCommand, EmbeddingSettingsStatus } from '@closure/shared-contracts';
import {
  commandEmbeddingSettings,
  onEmbeddingSettingsChanged,
  readEmbeddingSettings,
} from '../api/localEmbedding';
import { subscribeDocumentVisibility } from '../hooks/createProjectResource';

export type LocalEmbeddingSlice = {
  localEmbeddingStatus: EmbeddingSettingsStatus | null;
  localEmbeddingReading: boolean;
  localEmbeddingAction: EmbeddingSettingsCommand['action'] | null;
  localEmbeddingError: string | null;
  readLocalEmbedding: () => Promise<void>;
  runLocalEmbeddingCommand: (action: EmbeddingSettingsCommand['action']) => Promise<void>;
  watchLocalEmbedding: () => () => void;
};

const ACTIVE_JOB_POLL_MS = 2000;

/** True only while a download, load/unload, build, or retirement job is actively running. */
export function isActiveEmbeddingJob(status: EmbeddingSettingsStatus | null): boolean {
  if (!status) return false;
  return (
    status.runtime.phase === 'loading' ||
    status.runtime.phase === 'unloading' ||
    status.activation.phase === 'pending' ||
    status.activation.phase === 'building' ||
    status.activation.phase === 'retiring' ||
    status.artifacts.phase === 'downloading' ||
    status.artifacts.phase === 'verifying'
  );
}

// Model files and residency are machine-scoped; project reset intentionally preserves this snapshot.
export const createLocalEmbeddingSlice: StateCreator<
  LocalEmbeddingSlice,
  [],
  [],
  LocalEmbeddingSlice
> = (set, get) => {
  let revision = 0;
  let readId = 0;
  let commandId = 0;
  const watchSyncers = new Set<() => void>();
  const notifyWatchers = () => {
    for (const sync of watchSyncers) sync();
  };
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

  return {
    localEmbeddingStatus: null,
    localEmbeddingReading: false,
    localEmbeddingAction: null,
    localEmbeddingError: null,
    async readLocalEmbedding() {
      const id = ++readId;
      const before = revision;
      set({ localEmbeddingReading: true });
      try {
        const status = await readEmbeddingSettings();
        if (id === readId && before === revision) {
          revision++;
          set({ localEmbeddingStatus: status, localEmbeddingError: null });
        }
      } catch (error) {
        if (id === readId && before === revision) set({ localEmbeddingError: message(error) });
      } finally {
        if (id === readId) {
          set({ localEmbeddingReading: false });
          notifyWatchers();
        }
      }
    },
    async runLocalEmbeddingCommand(action) {
      const status = get().localEmbeddingStatus;
      const pending = get().localEmbeddingAction;
      const interrupt = action === 'cancel-download' || (action === 'unload' && pending === 'load');
      if (!status || (pending && !interrupt)) return;
      const operationId = action === 'cancel-download' ? status.artifacts.operationId : undefined;
      if (action === 'cancel-download' && !operationId) return;
      const id = ++commandId;
      const before = revision;
      set({ localEmbeddingAction: action, localEmbeddingError: null });
      try {
        const result = await commandEmbeddingSettings({
          action,
          catalogId: status.catalog.id,
          selectionRevision: status.selectionRevision,
          ...(operationId ? { operationId } : {}),
        });
        if (id !== commandId) return;
        // A push received after dispatch is newer than this response snapshot.
        if (before === revision) {
          revision++;
          set({ localEmbeddingStatus: result.status });
        }
        set({ localEmbeddingError: result.ok ? null : result.error });
      } catch (error) {
        if (id === commandId) set({ localEmbeddingError: message(error) });
      } finally {
        if (id === commandId) {
          set({ localEmbeddingAction: null });
          notifyWatchers();
        }
      }
    },
    watchLocalEmbedding() {
      let active = true;
      let unsubscribePush: (() => void) | undefined;
      let pollTimer: number | null = null;
      let ownedReadId = 0;

      const clearPollTimer = () => {
        if (pollTimer !== null) {
          window.clearTimeout(pollTimer);
          pollTimer = null;
        }
      };

      const refresh = () => {
        if (!active || get().localEmbeddingReading) return;
        void get().readLocalEmbedding();
        ownedReadId = readId;
      };

      // Poll ONLY while an active job is running and the tab is visible; zero timers when idle/ready.
      const syncPollTimer = () => {
        clearPollTimer();
        if (!active || document.visibilityState === 'hidden') return;
        if (!isActiveEmbeddingJob(get().localEmbeddingStatus)) return;
        pollTimer = window.setTimeout(() => {
          pollTimer = null;
          if (!active || document.visibilityState === 'hidden') return;
          if (isActiveEmbeddingJob(get().localEmbeddingStatus)) refresh();
        }, ACTIVE_JOB_POLL_MS);
      };

      const handleFocusOrVisible = () => {
        if (!active || document.visibilityState === 'hidden') {
          clearPollTimer();
          return;
        }
        const status = get().localEmbeddingStatus;
        if (isActiveEmbeddingJob(status) || status?.runtime.phase === 'ready') {
          refresh();
        }
        syncPollTimer();
      };

      watchSyncers.add(syncPollTimer);
      try {
        unsubscribePush = onEmbeddingSettingsChanged((status) => {
          if (!active) return;
          revision++;
          set({ localEmbeddingStatus: status });
          syncPollTimer();
        });
      } catch (error) {
        set({ localEmbeddingError: message(error) });
      }

      refresh();
      window.addEventListener('focus', handleFocusOrVisible);
      const unsubVisibility = subscribeDocumentVisibility((visible) => {
        if (visible) handleFocusOrVisible();
        else clearPollTimer();
      });

      return () => {
        active = false;
        clearPollTimer();
        watchSyncers.delete(syncPollTimer);
        window.removeEventListener('focus', handleFocusOrVisible);
        unsubVisibility();
        unsubscribePush?.();
        if (ownedReadId === readId) {
          readId++;
          set({ localEmbeddingReading: false });
        }
      };
    },
  };
};
