import type { StateCreator } from 'zustand';
import type { AuthorProposalDetailView } from '@closure/shared-contracts';
import { fetchAuthorProposalDetail } from '../api/researchAuthorApplication';
import { registerProjectReset } from './resetRegistry';
import type { ProjectMeta } from './types';

export const nativeSettingCardKey = (
  projectPath: string,
  proposalId: string,
  version: number,
  settingId: string,
) => `native-setting-md:${projectPath}:${proposalId}:${version}:${settingId}`;
export const nativeSettingDetailKey = (projectPath: string, proposalId: string) =>
  `${projectPath}:${proposalId}`;

export type SettingMdPatchSlice = {
  resolvedSettingMdPatches: Record<string, 'applied' | 'rejected'>;
  nativeSettingMdDetails: Record<string, AuthorProposalDetailView>;
  refreshSettingMdProposal: (
    projectPath: string,
    proposalId: string,
  ) => Promise<AuthorProposalDetailView>;
};

/** Memory is a disposable projection; cold decisions and effects come from native detail. */
export const createSettingMdPatchSlice: StateCreator<
  SettingMdPatchSlice & { currentProject: ProjectMeta | null },
  [],
  [],
  SettingMdPatchSlice
> = (set, get) => {
  const reads = new Map<string, symbol>();
  registerProjectReset(() => {
    reads.clear();
    set({ resolvedSettingMdPatches: {}, nativeSettingMdDetails: {} });
  });
  return {
    resolvedSettingMdPatches: {},
    nativeSettingMdDetails: {},
    refreshSettingMdProposal: async (projectPath, proposalId) => {
      const key = nativeSettingDetailKey(projectPath, proposalId);
      const token = Symbol();
      reads.set(key, token);
      const result = await fetchAuthorProposalDetail(projectPath, proposalId);
      if (get().currentProject?.path !== projectPath || reads.get(key) !== token)
        throw new Error('native-author-project-changed');
      if (!result || result.status !== 'accepted')
        throw new Error(result?.reason ?? 'native-author-detail-unavailable');
      const resolved = { ...get().resolvedSettingMdPatches };
      for (const version of result.view.versions) {
        for (const target of version.targets) {
          if (target.targetKind !== 'setting-md') continue;
          const cardKey = nativeSettingCardKey(
            projectPath,
            proposalId,
            version.version,
            target.targetId,
          );
          delete resolved[cardKey];
          if (
            result.view.receipts.some(
              (receipt) =>
                receipt.targetId === target.targetId && receipt.status === 'reconciliation-waiting',
            )
          )
            continue;
          if (
            result.view.receipts.some(
              (receipt) => receipt.targetId === target.targetId && receipt.status === 'applied',
            )
          )
            resolved[cardKey] = 'applied';
          else if (
            result.view.decisions.some(
              (decision) =>
                decision.decision === 'rejected' &&
                decision.selectedTargetIds.includes(target.targetId),
            )
          )
            resolved[cardKey] = 'rejected';
        }
      }
      set({
        nativeSettingMdDetails: { ...get().nativeSettingMdDetails, [key]: result.view },
        resolvedSettingMdPatches: resolved,
      });
      return result.view;
    },
  };
};
