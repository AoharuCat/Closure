import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type {
  AuthorProposalDetailView,
  AuthorDecideInput,
  ApplyAuthorProfileNoteInput,
} from '@closure/shared-contracts';
const bridge = vi.hoisted(() => {
  const value = {};
  window.closureDesktop = value as typeof window.closureDesktop;
  return value;
});
import { useAppStore } from '../src/shared/store/appStore';
import { AgentMessageItem } from '../src/features/agent-panel/AgentMessageItem';
import { CandidateQuestionCard } from '../src/features/agent-panel/CandidateQuestionCard';
import { __clearAgentEventTracks, rememberSessionProject } from '../src/shared/store/agentEvents';
import { translate } from '../src/shared/i18n/useI18n';
import { runProjectResets } from '../src/shared/store/resetRegistry';

const projectPath = 'private-profile-ui';
const manifestHash = 'f'.repeat(64);
const ref = { proposalId: 'profile-p1', version: 1, manifestHash };
const note = 'Prefer a concrete example.';
const result = {
  toolName: 'author_profile_update',
  toolCallId: 'same-provider-call',
  metadata: {
    type: 'author_profile_patch',
    note,
    before: 'Old preview content',
    after: 'Old preview plus proposal-time date',
    authorProposal: ref,
  },
};
let view: { -readonly [K in keyof AuthorProposalDetailView]: AuthorProposalDetailView[K] };
let gate: Promise<void> | undefined;
const resolveQuestion = vi.fn(async () => ({ fallback: false }));
const detail = vi.fn(async () => ({ status: 'accepted', view: structuredClone(view) }));
const decide = vi.fn(async (input: AuthorDecideInput) => {
  if (gate) await gate;
  view.decisions = [
    {
      ...input,
      manifestHash,
      payloadHash: 'e'.repeat(64),
      actor: 'author',
      sessionId: 'author-session',
      grantedAtMs: 10,
      decisionId: 'profile-decision',
    },
  ];
  return {
    status: 'accepted',
    ...input,
    manifestHash,
    payloadHash: 'e'.repeat(64),
    replayed: false,
  };
});
const apply = vi.fn(async (input: ApplyAuthorProfileNoteInput) => {
  view.receipts = [
    {
      proposalId: ref.proposalId,
      proposalVersion: 1,
      actionKeyHash: 'action-hash',
      occurrenceStatus: 'confirmed',
      targetId: 'author_profile',
      status: 'applied',
      occurrenceKey: 'profile-effect',
      outcome: {
        targetId: 'author_profile',
        status: 'applied',
        occurrenceKey: 'profile-effect',
        writeReceipt: { writer: 'appendAuthorProfileNote' },
        postHashes: {},
        indexObservation: { kind: 'none' },
      },
    },
  ];
  return {
    ok: true,
    filePath: 'private-home/.orison/author_profile.md',
    receipt: {
      status: 'applied',
      actionKey: input.actionKey,
      outcomes: view.receipts.map((receipt) => receipt.outcome),
      replayed: false,
    },
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  gate = undefined;
  __clearAgentEventTracks();
  rememberSessionProject('profile-owner', projectPath);
  view = {
    proposalId: ref.proposalId,
    versions: [
      {
        ...ref,
        proposalKind: 'native-field',
        summaryText: 'A profile note',
        generatedBy: 'author_profile_update',
        createdAtMs: 1,
        sourceRefs: [
          {
            kind: 'native-tool',
            projectPath,
            ownerSessionId: 'owner',
            producerSessionId: 'owner',
            conversationId: '2',
            originalRequestId: 'original',
            submissionId: 3,
            inputEntryId: 4,
            taskId: 5,
            toolTaskId: 6,
            preparedOrigin: {
              version: 1,
              conversationId: 2,
              submissionId: 3,
              inputEntryId: 4,
              taskId: 5,
              requestId: 'original',
            },
            occurrence: {
              kind: 'live-tool',
              sourceMessageId: 'pi@7',
              callId: 'same-provider-call',
              callIndex: 0,
              toolName: 'author_profile_update',
            },
            originalBindingHash: 'a'.repeat(64),
            paramsHash: 'b'.repeat(64),
            callArgumentsHash: 'b'.repeat(64),
            resultHash: 'c'.repeat(64),
            publicationVersion: 1,
          },
        ],
        targets: [
          {
            targetKind: 'author-profile-note',
            targetId: 'author_profile',
            note,
            baseline: {
              homePath: 'private-home',
              profilePath: 'private-home/.orison/author_profile.md',
              registryPath: 'private-home/.orison/data/projects.db',
              realHomePath: 'private-home',
              realOrisonPath: 'private-home/.orison',
              realRegistryPath: 'private-home/.orison/data/projects.db',
            },
          },
        ],
      },
    ],
    decisions: [],
    receipts: [],
    staleDisclosure: [],
  };
  ((bridge as any).research = {
    ...((bridge as any).research ?? {}),
    ...{ authorDetail: detail, authorDecide: decide },
  }),
    ((bridge as any).setting = {
      ...((bridge as any).setting ?? {}),
      ...{ applyAuthorProfileNote: apply },
    }),
    ((bridge as any).agent = {
      ...((bridge as any).agent ?? {}),
      ...{ resolveAgentQuestion: resolveQuestion },
    }),
    bridge;
  useAppStore.setState({
    currentProject: { path: projectPath } as never,
    resolvedLocale: 'en-US',
    agentSessionId: 'profile-owner',
    agentMessages: [],
    pendingQuestionsBySession: {},
    submittingQuestionIds: {},
    activeSessionRunning: false,
    agentRunStates: {},
    resolvedAuthorProfilePatches: {},
    nativeAuthorProfileDetails: {},
  });
});
afterEach(cleanup);

const noEffects = () => {
  expect(decide).not.toHaveBeenCalled();
  expect(apply).not.toHaveBeenCalled();
};
function mountHistorical(
  value: { toolName: string; toolCallId: string; metadata: Record<string, unknown> } = result,
) {
  const message = {
    id: 'profile-history',
    nativeEntryId: '75',
    role: 'tool' as const,
    content: '',
    createdAt: 1,
    toolResults: [{ ...value, output: 'Historical profile note proposal' }],
  };
  useAppStore.setState({ agentMessages: [message] });
  const rendered = render(<AgentMessageItem message={message} />);
  const header = rendered.container.querySelector<HTMLButtonElement>('.agent-tool-card-header');
  expect(header).not.toBeNull();
  fireEvent.click(header!);
  const historyTrigger =
    rendered.container.querySelector<HTMLButtonElement>('.wb-collapsible-trigger');
  expect(historyTrigger).not.toBeNull();
  fireEvent.click(historyTrigger!);
  expect(rendered.container.querySelector('.wb-collapsible-body pre')?.textContent).toBe(
    JSON.stringify(value.metadata, null, 2),
  );
  expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
  expect(useAppStore.getState().agentMessages[0].nativeEntryId).toBe('75');
  return rendered;
}

describe('native author profile history after approval retirement', () => {
  it('keeps the complete note and proposal identity readable without an approval or append call', () => {
    mountHistorical();
    expect(detail).not.toHaveBeenCalled();
    noEffects();
    expect(useAppStore.getState().agentMessages[0].toolResults?.[0]?.metadata).toEqual(
      result.metadata,
    );
    expect(useAppStore.getState().resolvedAuthorProfilePatches).toEqual({});
  });
  it('does not resurrect local applied/rejected flags as an executable native decision', () => {
    useAppStore.setState({ resolvedAuthorProfilePatches: { 'old-profile-card': 'rejected' } });
    const { rerender } = mountHistorical();
    rerender(<AgentMessageItem message={useAppStore.getState().agentMessages[0]} />);
    expect(useAppStore.getState().resolvedAuthorProfilePatches).toEqual({
      'old-profile-card': 'rejected',
    });
    expect(detail).not.toHaveBeenCalled();
    noEffects();
  });
  it('keeps an uncertain original effect readable without claiming an apply or offering a retry', () => {
    const uncertain = {
      ...result,
      metadata: {
        ...result.metadata,
        receipt: { occurrenceStatus: 'dispatching', status: 'reconciliation-waiting' },
      },
    };
    mountHistorical(uncertain);
    expect(screen.getByText(/"reconciliation-waiting"/, { exact: false })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
    expect(detail).not.toHaveBeenCalled();
    noEffects();
  });
  it('displays unbound old notes as raw history without inferring native approval', () => {
    const old = { ...result, metadata: { ...result.metadata, authorProposal: undefined } };
    mountHistorical(old);
    expect(detail).not.toHaveBeenCalled();
    noEffects();
  });
  it('clears read-only native detail projections on project reset without executing the note', async () => {
    await useAppStore.getState().refreshAuthorProfileProposal(projectPath, ref.proposalId);
    expect(Object.keys(useAppStore.getState().nativeAuthorProfileDetails)).toHaveLength(1);
    runProjectResets();
    expect(useAppStore.getState().nativeAuthorProfileDetails).toEqual({});
    expect(useAppStore.getState().resolvedAuthorProfilePatches).toEqual({});
    noEffects();
  });
  it('retains a real author question beside historical profile data and submits only the actual user choice', async () => {
    mountHistorical();
    useAppStore.setState({
      pendingQuestionsBySession: {
        'profile-owner': [
          {
            questionId: 'real-question',
            question: 'Which example should remain?',
            createdAt: 2,
            candidates: [{ headline: 'Keep the example' }, { headline: 'Use a different example' }],
          },
        ],
      },
    });
    render(<CandidateQuestionCard />);
    const submit = screen.getByRole('button', { name: translate('en-US', 'agent.questionSubmit') });
    expect(submit).toBeDisabled();
    expect(
      screen.getAllByRole('radio').every((radio) => !(radio as HTMLInputElement).checked),
    ).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'Keep the example' }));
    fireEvent.click(submit);
    await waitFor(() =>
      expect(resolveQuestion).toHaveBeenCalledWith(
        'profile-owner',
        'real-question',
        { kind: 'candidate', index: 0 },
        projectPath,
      ),
    );
    await waitFor(() =>
      expect(useAppStore.getState().pendingQuestionsBySession['profile-owner']).toBeUndefined(),
    );
    noEffects();
  });
});
