import type { AuthorProposalDetailView, AuthorSessionCandidate } from '@closure/shared-contracts';

/** Derive effect truth from receipts and exact target decisions, never a timestamp winner. */
export function projectNativeAuthorCandidate(
  detail: AuthorProposalDetailView,
): AuthorSessionCandidate {
  const proposal = detail.versions[0];
  const targets = proposal.targets.map((target): AuthorSessionCandidate['targets'][number] => {
    const receipts = detail.receipts.filter((receipt) => receipt.targetId === target.targetId);
    const selected = proposal.draftChoices?.selectedTargetIds.includes(target.targetId) ?? true;
    const base = { targetId: target.targetId, selected };
    if (receipts.some((receipt) => receipt.status === 'reconciliation-waiting'))
      return { ...base, state: 'reconciliation-waiting', reason: 'native-effect-unsettled' };
    if (receipts.some((receipt) => receipt.status === 'applied'))
      return { ...base, state: 'applied' };
    if (
      detail.decisions.some(
        (decision) =>
          decision.decision === 'rejected' && decision.selectedTargetIds.includes(target.targetId),
      )
    )
      return { ...base, state: 'rejected' };
    const conflict = receipts.find((receipt) => receipt.status === 'rejected-conflict');
    if (conflict)
      return {
        ...base,
        state: 'rejected-conflict',
        reason:
          conflict.outcome?.status === 'rejected-conflict'
            ? conflict.outcome.reason
            : 'native-effect-conflict',
      };
    const approvals = detail.decisions.filter(
      (decision) =>
        decision.proposalVersion === proposal.version &&
        decision.manifestHash === proposal.manifestHash &&
        decision.decision === 'approved' &&
        decision.selectedTargetIds.includes(target.targetId),
    );
    if (approvals.length > 1)
      return { ...base, state: 'blocked', reason: 'competing-author-decisions' };
    if (detail.staleDisclosure.length)
      return {
        ...base,
        state: 'blocked',
        reason: detail.staleDisclosure.map((finding) => finding.reason).join('; '),
      };
    return approvals.length
      ? { ...base, state: 'approved', actionKey: approvals[0].actionKey }
      : { ...base, state: 'pending' };
  });
  return { proposal, targets };
}
