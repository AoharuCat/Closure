import type { StateCreator } from 'zustand';
import type { RerankerResourceAction, RerankerResourceSnapshot } from '@closure/shared-contracts';
import {
  commandRerankerResources,
  onRerankerResourcesChanged,
  readRerankerResources,
} from '../api/rerankerResources';

export type RerankerResourceSlice = {
  rerankerResourceSnapshot: RerankerResourceSnapshot | null;
  rerankerResourceReading: boolean;
  rerankerResourceSubscribed: boolean;
  rerankerResourcePendingAction: RerankerResourceAction | null;
  rerankerResourceError: string | null;
  readRerankerResources: () => Promise<void>;
  runRerankerResourceCommand: (action: RerankerResourceAction) => Promise<void>;
  watchRerankerResources: () => () => void;
};

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

// The model cache and runtime are machine-scoped. This state deliberately does
// not participate in project reset; only the renderer subscription is mounted
// and torn down with the settings section.
export const createRerankerResourceSlice: StateCreator<
  RerankerResourceSlice,
  [],
  [],
  RerankerResourceSlice
> = (set, get) => {
  let revision = 0;
  let readId = 0;
  let commandId = 0;
  let watchId = 0;
  let stopCurrentWatch: (() => void) | undefined;

  return {
    rerankerResourceSnapshot: null,
    rerankerResourceReading: false,
    rerankerResourceSubscribed: false,
    rerankerResourcePendingAction: null,
    rerankerResourceError: null,

    async readRerankerResources() {
      const id = ++readId;
      const observedRevision = revision;
      const observedCommand = commandId;
      set({ rerankerResourceReading: true });
      try {
        const status = await readRerankerResources();
        if (id !== readId) return;
        // Any pushed snapshot observed after dispatch is newer than this read.
        if (observedRevision === revision && observedCommand === commandId) {
          set({ rerankerResourceSnapshot: status, rerankerResourceError: null });
        }
      } catch (error) {
        if (id === readId && observedRevision === revision && observedCommand === commandId) {
          set({ rerankerResourceError: errorMessage(error) });
        }
      } finally {
        if (id === readId) set({ rerankerResourceReading: false });
      }
    },

    async runRerankerResourceCommand(action) {
      const status = get().rerankerResourceSnapshot;
      const pending = get().rerankerResourcePendingAction;
      // A download command remains pending while pushes expose its operationId.
      // Cancellation is the one command allowed to supersede that owned pending call.
      if (
        !status ||
        !get().rerankerResourceSubscribed ||
        (pending && !(pending === 'download' && action === 'cancel-download'))
      )
        return;
      const operationId = action === 'cancel-download' ? status.operationId : null;
      if (action === 'cancel-download' && (status.state !== 'downloading' || !operationId)) {
        set({ rerankerResourceError: 'reranker-operation-unavailable' });
        return;
      }

      const id = ++commandId;
      const observedRevision = revision;
      set({ rerankerResourcePendingAction: action, rerankerResourceError: null });
      try {
        const result = await commandRerankerResources(
          action === 'cancel-download' ? { action, operationId: operationId! } : { action },
        );
        if (id !== commandId) return;
        if (observedRevision === revision) {
          revision++;
          set({ rerankerResourceSnapshot: result.status });
        }
        set({ rerankerResourceError: result.ok ? null : result.error });
      } catch (error) {
        if (id === commandId) set({ rerankerResourceError: errorMessage(error) });
      } finally {
        if (id === commandId) set({ rerankerResourcePendingAction: null });
      }
    },

    watchRerankerResources() {
      stopCurrentWatch?.();
      const generation = ++watchId;
      let active = true;
      let unsubscribe: (() => void) | undefined;
      const stop = () => {
        if (!active) return;
        active = false;
        try {
          unsubscribe?.();
        } finally {
          if (generation === watchId) {
            readId++;
            commandId++;
            set({
              rerankerResourceReading: false,
              rerankerResourceSubscribed: false,
              rerankerResourcePendingAction: null,
            });
          }
          if (stopCurrentWatch === stop) stopCurrentWatch = undefined;
        }
      };
      stopCurrentWatch = stop;
      set({ rerankerResourceSubscribed: false, rerankerResourceError: null });

      try {
        unsubscribe = onRerankerResourcesChanged((status) => {
          if (!active) return;
          revision++;
          set({ rerankerResourceSnapshot: status, rerankerResourceError: null });
        });
        if (active) {
          set({ rerankerResourceSubscribed: true });
          void get().readRerankerResources();
        }
      } catch (error) {
        if (active) set({ rerankerResourceError: errorMessage(error) });
      }
      return stop;
    },
  };
};
