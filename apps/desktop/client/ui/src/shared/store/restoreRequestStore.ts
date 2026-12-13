import { create } from 'zustand';
import type { GitRestoreInput, GitRestoreResult } from '@closure/shared-contracts';
import { sameProjectPath } from './projectRunBusy';

export type RestoreRequestView = {
  request: GitRestoreInput;
  registryId: string;
  pending: boolean;
  uncertain: boolean;
  result?: GitRestoreResult;
};
type RestoreRequestState = {
  entries: RestoreRequestView[];
  begin(request: GitRestoreInput, registryId: string): boolean;
  received(request: GitRestoreInput, result: GitRestoreResult): void;
  lost(request: GitRestoreInput): void;
};
const sameRequest = (entry: RestoreRequestView, request: GitRestoreInput) =>
  sameProjectPath(entry.request.projectPath, request.projectPath) &&
  entry.request.actionId === request.actionId;

/** Bounded in-memory transport views survive panel unmount. Native facts own
 * recovery and admission; this cache cannot authorize or replay a restore. */
export const useRestoreRequestStore = create<RestoreRequestState>((set, get) => ({
  entries: [],
  begin: (request, registryId) => {
    const entries = get().entries;
    if (
      entries.some(
        (entry) =>
          sameProjectPath(entry.request.projectPath, request.projectPath) &&
          (entry.pending || entry.uncertain),
      )
    )
      return false;
    const retained = entries.filter(
      (entry) => !sameProjectPath(entry.request.projectPath, request.projectPath),
    );
    // Unresolved requests must never disappear merely because another project was opened.
    if (retained.length >= 20) {
      const settled = retained.findIndex((entry) => !entry.pending && !entry.uncertain);
      if (settled === -1) return false;
      retained.splice(settled, 1);
    }
    set({ entries: [...retained, { request, registryId, pending: true, uncertain: false }] });
    return true;
  },
  received: (request, result) =>
    set((state) => ({
      entries: state.entries.map((entry) =>
        sameRequest(entry, request)
          ? { ...entry, result, pending: false, uncertain: result.state === 'partial-or-unknown' }
          : entry,
      ),
    })),
  lost: (request) =>
    set((state) => ({
      entries: state.entries.map((entry) =>
        sameRequest(entry, request) ? { ...entry, pending: false, uncertain: true } : entry,
      ),
    })),
}));
