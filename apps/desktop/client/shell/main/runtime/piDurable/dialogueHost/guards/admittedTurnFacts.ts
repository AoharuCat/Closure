import type { ClosurePiAuthority } from '../../authority';

export interface AdmittedTurnFacts {
  inputRevision: number;
  providerId: string;
  modelId: string;
  role: string | undefined;
  media: readonly string[] | undefined;
  revisions: Record<string, string> | undefined;
  parentConversationId: string | undefined;
  originalCancelGeneration?: number;
  nativeParentGenerations?: readonly { conversationId: string; cancelGeneration: number }[];
}

export function evaluateAdmittedTurnFacts(input: {
  conversationId: string;
  facts: AdmittedTurnFacts;
  authority: Pick<ClosurePiAuthority, 'adjudicateMirror'>;
  actor: string;
  projectPath: string;
}): { ok: true } | { ok: false; reason: string } {
  const verdict = input.authority.adjudicateMirror('conversation', input.conversationId, {
    actor: input.actor,
    expectedProjectPath: input.projectPath,
    expectedInputRevision: input.facts.inputRevision,
    expectedModel: { provider: input.facts.providerId, modelId: input.facts.modelId },
    ...(input.facts.role !== undefined ? { expectedRole: input.facts.role } : {}),
    ...(input.facts.media !== undefined ? { requestedMedia: input.facts.media } : {}),
    ...(input.facts.revisions !== undefined ? { expectedRevisions: input.facts.revisions } : {}),
  });
  if (!verdict.ok) {
    return {
      ok: false,
      reason: `turn-${verdict.code}${verdict.detail ? `: ${verdict.detail}` : ''}`,
    };
  }
  if (
    input.facts.originalCancelGeneration !== undefined &&
    verdict.binding.cancelGeneration !== input.facts.originalCancelGeneration
  ) {
    return { ok: false, reason: 'turn-original-cancel-generation-mismatch' };
  }
  for (const original of input.facts.nativeParentGenerations ?? []) {
    const parent = input.authority.adjudicateMirror('conversation', original.conversationId, {
      actor: input.actor,
      expectedProjectPath: input.projectPath,
    });
    if (!parent.ok || parent.binding.cancelGeneration !== original.cancelGeneration) {
      return { ok: false, reason: 'turn-parent-cancel-generation-mismatch' };
    }
  }
  if (input.facts.parentConversationId !== undefined) {
    const parent = input.authority.adjudicateMirror(
      'conversation',
      input.facts.parentConversationId,
      {
        actor: input.actor,
        expectedProjectPath: input.projectPath,
      },
    );
    if (!parent.ok && parent.code === 'conversation-cancelled') {
      return {
        ok: false,
        reason: `turn-parent-cancelled: parent ${input.facts.parentConversationId} cancelled`,
      };
    }
  }
  return { ok: true };
}
