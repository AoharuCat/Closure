import { create } from 'zustand';
import type { TaskAdapter, TaskEntry, TaskRequest, PatchOperation } from './types';
import { registerDomainStoreReset } from './resetRegistry';
import { useAppStore } from './appStore';

export type TasksState = {
  taskAdapter: TaskAdapter | null;
  setTaskAdapter: (adapter: TaskAdapter) => void;
  currentTask: TaskEntry | null;
  submitRewrite: (instruction: string) => Promise<void>;
  cancelPolling: () => void;
  acceptTaskResult: () => void;
  acceptedPatches: PatchOperation[];
};

let abortController: AbortController | null = null;

export const useTasksStore = create<TasksState>()((set, get) => ({
  taskAdapter: null,
  setTaskAdapter: (adapter) => set({ taskAdapter: adapter }),
  currentTask: null,
  acceptedPatches: [],

  cancelPolling() {
    abortController?.abort();
    abortController = null;
  },

  async submitRewrite(instruction: string) {
    const adapter = get().taskAdapter;
    const currentProject = useAppStore.getState().currentProject;
    if (!adapter || !currentProject?.projectId) return;

    const capturedOpenEpoch = useAppStore.getState().projectOpenEpoch;
    abortController?.abort();
    abortController = new AbortController();
    const signal = abortController.signal;

    const request: TaskRequest = {
      projectId: currentProject.projectId,
      targetId: 'act_1',
      assetIds: [],
      type: 'outline.rewrite',
      name: 'Rewrite Current Passage',
      description: instruction,
      input: instruction,
    };

    const { taskId } = await adapter.submitTask(request);
    if (signal.aborted || useAppStore.getState().projectOpenEpoch !== capturedOpenEpoch) return;
    set({ currentTask: { request, result: null } });

    const poll = async () => {
      if (signal.aborted || useAppStore.getState().projectOpenEpoch !== capturedOpenEpoch) return;
      const result = await adapter.getTaskResult(taskId);
      if (signal.aborted || useAppStore.getState().projectOpenEpoch !== capturedOpenEpoch) return;
      set({ currentTask: { request, result } });
      if (result.status !== 'completed' && result.status !== 'failed') {
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (!signal.aborted) return poll();
      }
    };

    try {
      await poll();
    } finally {
      if (abortController?.signal === signal) {
        abortController = null;
      }
    }
  },

  acceptTaskResult() {
    const task = get().currentTask;
    if (!task?.result?.outputPayload?.operations) return;

    set({
      acceptedPatches: [...get().acceptedPatches, ...task.result.outputPayload.operations],
      currentTask: null,
    });
  },
}));

registerDomainStoreReset('tasks', () => {
  abortController?.abort();
  abortController = null;
  useTasksStore.setState({ currentTask: null, acceptedPatches: [] });
});
