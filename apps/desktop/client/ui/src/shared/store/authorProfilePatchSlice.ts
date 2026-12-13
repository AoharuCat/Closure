import type { StateCreator } from 'zustand';
import type { AuthorProposalDetailView } from '@closure/shared-contracts';
import { fetchAuthorProposalDetail } from '../api/researchAuthorApplication';
import { registerProjectReset } from './resetRegistry';
import type { ProjectMeta } from './types';

export const nativeProfileCardKey = (project: string, proposal: string, version: number) =>
  `native-author-profile:${project}:${proposal}:${version}`;
export const nativeProfileDetailKey = (project: string, proposal: string) =>
  `${project}:${proposal}`;
export type AuthorProfilePatchSlice = {
  resolvedAuthorProfilePatches: Record<string, 'applied' | 'rejected'>;
  nativeAuthorProfileDetails: Record<string, AuthorProposalDetailView>;
  refreshAuthorProfileProposal: (
    project: string,
    proposal: string,
  ) => Promise<AuthorProposalDetailView>;
};

/** The shared physical file does not make proposals transferable between projects. */
export const createAuthorProfilePatchSlice: StateCreator<
  AuthorProfilePatchSlice & { currentProject: ProjectMeta | null },
  [],
  [],
  AuthorProfilePatchSlice
> = (set, get) => {
  const reads = new Map<string, symbol>();
  registerProjectReset(() => {
    reads.clear();
    set({ resolvedAuthorProfilePatches: {}, nativeAuthorProfileDetails: {} });
  });
  return {
    resolvedAuthorProfilePatches: {},
    nativeAuthorProfileDetails: {},
    refreshAuthorProfileProposal: async (project, proposal) => {
      const key = nativeProfileDetailKey(project, proposal);
      const token = Symbol();
      reads.set(key, token);
      const result = await fetchAuthorProposalDetail(project, proposal);
      if (get().currentProject?.path !== project || reads.get(key) !== token)
        throw new Error('native-author-project-changed');
      if (!result || result.status !== 'accepted')
        throw new Error(result?.reason ?? 'native-author-detail-unavailable');
      const resolved = { ...get().resolvedAuthorProfilePatches };
      for (const version of result.view.versions) {
        if (!version.targets.some((target) => target.targetKind === 'author-profile-note'))
          continue;
        const card = nativeProfileCardKey(project, proposal, version.version);
        delete resolved[card];
        if (
          result.view.receipts.some(
            (receipt) =>
              receipt.targetId === 'author_profile' && receipt.status === 'reconciliation-waiting',
          )
        )
          continue;
        if (
          result.view.receipts.some(
            (receipt) => receipt.targetId === 'author_profile' && receipt.status === 'applied',
          )
        )
          resolved[card] = 'applied';
        else if (
          result.view.decisions.some(
            (decision) =>
              decision.decision === 'rejected' &&
              decision.selectedTargetIds.includes('author_profile'),
          )
        )
          resolved[card] = 'rejected';
      }
      set({
        nativeAuthorProfileDetails: { ...get().nativeAuthorProfileDetails, [key]: result.view },
        resolvedAuthorProfilePatches: resolved,
      });
      return result.view;
    },
  };
};
