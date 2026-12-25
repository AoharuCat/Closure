import { type ApplyAuthorProfileNoteResult } from '@closure/shared-contracts';
import { applyAuthorProfileNoteInputSchema } from '@closure/shared-contracts/server';
import { ensureDialogueHost } from '../runtime/piDurable/dialogueHostRegistry';
import { defineDomainAction } from '../security/domainAction';
import { authorizedNativeProject } from '../core/nativeProjectAuthority';
import {
  isShowcaseSandboxTarget,
  SHOWCASE_SANDBOX_READONLY_ERROR,
} from '@closure/shell-core/core/showcaseExecutionPolicy';

/** Author actions consume the immutable native note; renderer text never selects an effect. */
export function registerAuthorProfileIpc(): void {
  defineDomainAction<[unknown], ApplyAuthorProfileNoteResult>({
    channel: 'author-profile:apply',
    frame: 'main',
    auth: 'optional-project-bound',
    sandboxWrite: 'write',
    idempotent: false,
    onGuardRejected: (error) => ({ ok: false, reason: error.message }),
    handler: async ({ event }, input: unknown): Promise<ApplyAuthorProfileNoteResult> => {
      const parsed = applyAuthorProfileNoteInputSchema.safeParse(input);
      if (!parsed.success) return { ok: false, reason: 'author-profile-native-identity-required' };
      try {
        const value = parsed.data;
        const authorized = authorizedNativeProject(event, value.projectPath);
        if (isShowcaseSandboxTarget({ projectDir: authorized, event })) {
          return { ok: false, reason: SHOWCASE_SANDBOX_READONLY_ERROR };
        }
        const host = await ensureDialogueHost(authorized);
        const lane = host.authorApplication;
        if (!lane) return { ok: false, reason: 'author-application-unavailable' };
        const detail = await lane.detail(value.projectPath, value.proposalId);
        if (detail.status !== 'accepted') return { ok: false, reason: detail.reason };
        const proposal = detail.view.versions.find(
          (version) =>
            version.version === value.proposalVersion &&
            version.manifestHash === value.manifestHash,
        );
        const target = proposal?.targets.find(
          (candidate) => candidate.targetKind === 'author-profile-note',
        );
        if (
          !proposal ||
          !target ||
          target.targetKind !== 'author-profile-note' ||
          proposal.targets.length !== 1 ||
          !proposal.sourceRefs.some(
            (source) => source.kind === 'native-tool' && source.projectPath === value.projectPath,
          )
        )
          return { ok: false, reason: 'author-profile-native-publication-required' };
        const receipt = await lane.apply(value);
        if (receipt.status === 'applied')
          return { ok: true, filePath: target.baseline.profilePath, receipt };
        return {
          ok: false,
          reason:
            receipt.status === 'rejected' ? receipt.reason : `author-profile-${receipt.status}`,
          receipt,
        };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },
  });
}
