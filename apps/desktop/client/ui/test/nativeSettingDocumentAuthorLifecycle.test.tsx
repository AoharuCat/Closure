import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type {
  AuthorProposalDetailView,
  AuthorDecideInput,
  AuthorApplyInput,
} from '@closure/shared-contracts';
import { projectDocumentSchema } from '@closure/shared-contracts';
vi.hoisted(() => {
  (globalThis as unknown as { window: { closureDesktop: object } }).window.closureDesktop = {};
});
import { useAppStore } from '../src/shared/store/appStore';
import { SettingMdPatchCard } from '../src/features/agent-panel/SettingMdPatchCard';

const projectPath = 'private-setting-ui';
const manifestHash = 'f'.repeat(64);
const ref = { proposalId: 'p1', version: 1, manifestHash };
const result = {
  toolName: 'setting_md_update',
  toolCallId: 'same-call',
  metadata: {
    type: 'setting_md_patch',
    settingId: 'witness-rules',
    actions: [{ op: 'create_file', title: 'Rules', content: 'Untrusted renderer projection' }],
    before: '',
    after: 'Untrusted renderer projection',
    authorProposal: ref,
  },
};
let view: { -readonly [K in keyof AuthorProposalDetailView]: AuthorProposalDetailView[K] };
let gate: Promise<void> | undefined;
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
      grantedAtMs: 1,
      decisionId: 'decision-1',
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
const apply = vi.fn(async (input: AuthorApplyInput) => {
  if (gate) await gate;
  view.receipts = [
    {
      proposalId: 'p1',
      proposalVersion: 1,
      actionKeyHash: 'action-key-hash',
      occurrenceStatus: 'completed',
      targetId: 'witness-rules',
      status: 'applied',
      occurrenceKey: 'exact-native-target',
      outcome: {
        targetId: 'witness-rules',
        status: 'applied',
        occurrenceKey: 'exact-native-target',
        writeReceipt: { writer: 'bounded' },
        postHashes: {},
        indexObservation: { kind: 'setting-md', indexed: false },
      },
    },
  ];
  return {
    status: 'applied',
    actionKey: input.actionKey,
    outcomes: view.receipts.map((receipt) => receipt.outcome),
    replayed: false,
  };
});
const rawAccept = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  gate = undefined;
  view = {
    proposalId: 'p1',
    versions: [
      {
        ...ref,
        proposalKind: 'native-field',
        summaryText: 'Host file proposal',
        generatedBy: 'setting_md_update',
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
              callId: 'same-call',
              callIndex: 0,
              toolName: 'setting_md_update',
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
            targetKind: 'setting-md',
            targetId: 'witness-rules',
            ops: [{ op: 'create_file', title: 'Rules', content: 'Host-frozen witnessed rules.' }],
            preview: { before: '', after: 'Host-frozen witnessed rules.', created: true },
            baseline: { absent: true },
          },
        ],
      },
    ],
    decisions: [],
    receipts: [],
    staleDisclosure: [],
  };
  window.closureDesktop = {
    research: { authorDetail: detail, authorDecide: decide, authorApply: apply },
    setting: { acceptSettingMdPatch: rawAccept },
  } as unknown as typeof window.closureDesktop;
  useAppStore.setState({
    currentProject: { path: projectPath } as never,
    resolvedLocale: 'en-US',
    activeSessionRunning: false,
    agentRunStates: {},
    resolvedSettingMdPatches: {},
    nativeSettingMdDetails: {},
  });
});
afterEach(cleanup);

describe('native setting document author card', () => {
  it('displays the host-frozen projection and awaits an exact decision and apply receipt', async () => {
    let release!: () => void;
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rendered = render(<SettingMdPatchCard result={result} />);
    await waitFor(() =>
      expect(rendered.container.querySelector('.diff-side-by-side')?.textContent).toContain(
        'Host-frozen witnessed rules.',
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(decide).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState().resolvedSettingMdPatches).toEqual({});
    expect(apply).not.toHaveBeenCalled();
    expect(rawAccept).not.toHaveBeenCalled();
    release();
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    expect(apply.mock.calls[0][0]).toEqual({
      projectPath,
      proposalId: 'p1',
      proposalVersion: 1,
      actionKey: decide.mock.calls[0][0].actionKey,
    });
    await waitFor(() => expect(screen.getByText(/Applied/)).toBeTruthy());
  });

  it('records a durable rejection before hiding buttons and restores it from cold host detail', async () => {
    render(<SettingMdPatchCard result={result} />);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Reject' }).hasAttribute('disabled')).toBe(false),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(screen.getByText(/Discarded/)).toBeTruthy());
    expect(decide).toHaveBeenCalledWith(
      expect.objectContaining({ decision: 'rejected', selectedTargetIds: ['witness-rules'] }),
    );
    expect(apply).not.toHaveBeenCalled();
    cleanup();
    useAppStore.setState({ resolvedSettingMdPatches: {}, nativeSettingMdDetails: {} });
    render(<SettingMdPatchCard result={result} />);
    await waitFor(() => expect(screen.getByText(/Discarded/)).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
  });

  it('keeps missing-publication cards unsupported with zero author or raw effects', async () => {
    render(
      <SettingMdPatchCard
        result={{ ...result, metadata: { ...result.metadata, authorProposal: undefined } }}
      />,
    );
    expect(screen.getByRole('button', { name: 'Accept' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Reject' }).hasAttribute('disabled')).toBe(true);
    expect(decide).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(rawAccept).not.toHaveBeenCalled();
  });

  it('excludes setting files from the field bulk-review projection', async () => {
    window.closureDesktop.research.authorSessionPending = vi.fn(async () => ({
      status: 'accepted',
      candidates: [
        {
          proposal: view.versions[0],
          targets: [{ targetId: 'witness-rules', selected: true, state: 'pending' }],
        },
      ],
      historicalQualification: 'pre-adapter-outcomes-unrecorded',
    })) as typeof window.closureDesktop.research.authorSessionPending;
    useAppStore.setState({ pendingPatchBySession: {} });
    expect(await useAppStore.getState().restoreNativeAuthorProposals('owner')).toBe(true);
    expect(useAppStore.getState().pendingPatchBySession.owner).toBeUndefined();
    expect(await useAppStore.getState().applyNativeSelectedPatches('owner')).toBeNull();
    expect(await useAppStore.getState().rejectNativePatches('owner')).toBe(false);
    expect(decide).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('applies a visible field while leaving a separate unreviewed file proposal untouched', async () => {
    let fieldApplied = false;
    const field = {
      ...view.versions[0],
      proposalId: 'p2',
      generatedBy: 'genre_contract_update',
      targets: [
        {
          targetKind: 'creative-field' as const,
          targetId: 'creative_brief' as const,
          ops: [{ action: 'set' as const, data: { rawRequirement: 'Visible field change.' } }],
          outputFieldVersion: 1,
          baseline: {
            fieldVersion: 0,
            valueSha256: '0'.repeat(64),
            locked: false,
            schemaVersion: 1,
          },
        },
      ],
    };
    const bridge = window.closureDesktop.research;
    bridge.authorSessionPending = vi.fn(async () => ({
      status: 'accepted',
      candidates: [
        {
          proposal: view.versions[0],
          targets: [{ targetId: 'witness-rules', selected: true, state: 'pending' }],
        },
        {
          proposal: field,
          targets: [
            {
              targetId: 'creative_brief',
              selected: true,
              state: fieldApplied ? 'applied' : 'pending',
            },
          ],
        },
      ],
      historicalQualification: 'pre-adapter-outcomes-unrecorded',
    })) as typeof bridge.authorSessionPending;
    const fieldDecide = vi.fn(async (input: AuthorDecideInput) => {
      expect(input.proposalId).toBe('p2');
      expect(input.selectedTargetIds).toEqual(['creative_brief']);
      return {
        ...input,
        status: 'accepted' as const,
        manifestHash,
        payloadHash: 'e'.repeat(64),
        replayed: false,
      };
    });
    const fieldApply = vi.fn(async (input: AuthorApplyInput) => {
      expect(input.proposalId).toBe('p2');
      fieldApplied = true;
      return {
        status: 'applied' as const,
        actionKey: input.actionKey,
        replayed: false,
        outcomes: [
          {
            targetId: 'creative_brief',
            status: 'applied' as const,
            occurrenceKey: 'field-only',
            writeReceipt: {},
            postHashes: {},
            indexObservation: { kind: 'none' as const },
          },
        ],
      };
    });
    bridge.authorDecide = fieldDecide;
    bridge.authorApply = fieldApply;
    const loadProjectDocument = vi.fn(async () =>
      projectDocumentSchema.parse({
        meta: {
          id: 'private',
          name: 'Fixture',
          type: 'novel',
          version: 1,
          created_at: '2026-10-09T00:00:00Z',
          updated_at: '2026-10-09T00:00:00Z',
        },
        novel: { chapters: [] },
        storyboard: { shots: [] },
        creative_brief: { rawRequirement: 'Visible field change.' },
      }),
    );
    (window.closureDesktop as any).project = {
      ...((window.closureDesktop as any).project ?? {}),
      loadProjectDocument,
    };
    useAppStore.setState({ pendingPatchBySession: {} });
    await useAppStore.getState().restoreNativeAuthorProposals('owner');
    expect(
      useAppStore
        .getState()
        .pendingPatchBySession.owner?.nativeCandidates?.map(
          (candidate) => candidate.proposal.proposalId,
        ),
    ).toEqual(['p2']);
    const applied = await useAppStore.getState().applyNativeSelectedPatches('owner');
    expect(
      applied,
      JSON.stringify({
        calls: fieldApply.mock.calls,
        pending: useAppStore.getState().pendingPatchBySession.owner,
      }),
    ).toMatchObject({ patches: [{ field: 'creative_brief' }] });
    expect(fieldDecide).toHaveBeenCalledTimes(1);
    expect(fieldApply).toHaveBeenCalledTimes(1);
    expect(view.decisions).toEqual([]);
    expect(view.receipts).toEqual([]);
  });
});
