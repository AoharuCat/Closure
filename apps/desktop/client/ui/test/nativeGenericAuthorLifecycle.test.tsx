import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import type {
  AuthorApplyInput,
  AuthorDecideInput,
  AuthorReviseChoicesInput,
  AuthorSessionCandidate,
  AuthorSessionPendingResult,
} from '@closure/shared-contracts';
vi.hoisted(() => {
  (globalThis as unknown as { window: { closureDesktop: object } }).window.closureDesktop = {};
});
import { useAppStore } from '../src/shared/store/appStore';
import { __clearAgentEventTracks, rememberSessionProject } from '../src/shared/store/agentEvents';

const projectPath = 'native-author-ui-fixture';
const sid = 'native-author-session';
const candidate = (id = 'p1'): AuthorSessionCandidate => ({
  proposal: {
    proposalId: id,
    version: 1,
    proposalKind: 'native-field',
    summaryText: 'Two ordinary fields',
    generatedBy: 'genre_contract_update',
    manifestHash: `${id}-manifest-1`,
    createdAtMs: 1,
    sourceRefs: [
      {
        kind: 'native-tool',
        projectPath,
        ownerSessionId: sid,
        producerSessionId: sid,
        conversationId: '2',
        originalRequestId: 'original-A',
        submissionId: 8,
        inputEntryId: 7,
        taskId: 9,
        toolTaskId: 12,
        preparedOrigin: {
          version: 1,
          conversationId: 2,
          submissionId: 8,
          inputEntryId: 7,
          taskId: 9,
          requestId: 'original-A',
        },
        occurrence: {
          kind: 'live-tool',
          sourceMessageId: 'pi@11',
          callId: 'call-1',
          callIndex: 0,
          toolName: 'genre_contract_update',
        },
        originalBindingHash: 'b'.repeat(64),
        paramsHash: 'c'.repeat(64),
        callArgumentsHash: 'c'.repeat(64),
        resultHash: 'd'.repeat(64),
        publicationVersion: 1,
      },
    ],
    targets: [
      {
        targetKind: 'creative-field',
        targetId: 'creative_brief',
        ops: [
          {
            action: 'set',
            data: { rawRequirement: 'Trusted host proposal', genre_tags: ['suspense'] },
          },
        ],
        outputFieldVersion: 1,
        baseline: { fieldVersion: 0, valueSha256: '0'.repeat(64), locked: false, schemaVersion: 1 },
      },
      {
        targetKind: 'creative-field',
        targetId: 'world_setting',
        ops: [{ action: 'set', data: { world_constitution: ['Witnessed costs'] } }],
        outputFieldVersion: 1,
        baseline: { fieldVersion: 0, valueSha256: '0'.repeat(64), locked: false, schemaVersion: 1 },
      },
    ],
  },
  targets: [
    { targetId: 'creative_brief', state: 'pending', selected: true },
    { targetId: 'world_setting', state: 'pending', selected: true },
  ],
});

let candidates: AuthorSessionCandidate[];
let doc: Record<string, unknown>;
let applyGate: Promise<void> | undefined;
let partial: boolean;
const pending = vi.fn(
  async (): Promise<AuthorSessionPendingResult> => ({
    status: 'accepted',
    candidates: structuredClone(candidates),
    historicalQualification: 'pre-adapter-outcomes-unrecorded',
  }),
);
const revise = vi.fn(async (input: AuthorReviseChoicesInput) => {
  candidates = candidates.map((entry) =>
    entry.proposal.proposalId === input.proposalId
      ? {
          proposal: {
            ...entry.proposal,
            version: entry.proposal.version + 1,
            manifestHash: `${entry.proposal.proposalId}-manifest-${entry.proposal.version + 1}`,
            parent: {
              version: entry.proposal.version,
              manifestHash: entry.proposal.manifestHash,
              reason: 'draft-choices',
            },
            draftChoices: {
              parentVersion: entry.proposal.version,
              selectedTargetIds: input.selectedTargetIds,
            },
          },
          targets: entry.targets.map((target) => ({
            ...target,
            state: 'pending',
            selected: input.selectedTargetIds.includes(target.targetId),
            actionKey: undefined,
          })),
        }
      : entry,
  );
  const version = candidates.find(
    (entry) => entry.proposal.proposalId === input.proposalId,
  )!.proposal;
  return {
    status: 'accepted' as const,
    proposalId: version.proposalId,
    version: version.version,
    manifestHash: version.manifestHash,
    replayed: false,
  };
});
const decide = vi.fn(async (input: AuthorDecideInput) => {
  expect(input.selectedTargetIds.length).toBeGreaterThan(0);
  candidates = candidates.map((entry) =>
    entry.proposal.proposalId === input.proposalId
      ? {
          ...entry,
          targets: entry.targets.map((target) =>
            input.selectedTargetIds.includes(target.targetId)
              ? {
                  ...target,
                  state: input.decision === 'approved' ? 'approved' : 'rejected',
                  actionKey: input.actionKey,
                }
              : target,
          ),
        }
      : entry,
  );
  return {
    status: 'accepted' as const,
    ...input,
    manifestHash: 'frozen-manifest',
    payloadHash: 'frozen-payload',
    replayed: false,
  };
});
const apply = vi.fn(async (input: AuthorApplyInput) => {
  if (applyGate) await applyGate;
  const selected = candidates
    .find((entry) => entry.proposal.proposalId === input.proposalId)!
    .targets.filter((target) => target.actionKey === input.actionKey);
  const outcomes = selected.map((target, index) => {
    const declared = candidates
      .find((entry) => entry.proposal.proposalId === input.proposalId)!
      .proposal.targets.find((item) => item.targetId === target.targetId)!;
    if (partial && index > 0)
      return {
        targetId: target.targetId,
        status: 'rejected-conflict' as const,
        occurrenceKey: `native-${target.targetId}`,
        reason: 'baseline-conflict',
        detail: { expectedBaseline: {}, observed: {} },
      };
    if (declared.targetKind === 'creative-field') doc[declared.targetId] = declared.ops[0].data;
    return {
      targetId: target.targetId,
      status: 'applied' as const,
      occurrenceKey: `native-${target.targetId}`,
      writeReceipt: { writer: 'bounded' },
      postHashes: {},
      indexObservation: { kind: 'none' as const },
    };
  });
  candidates = candidates.map((entry) =>
    entry.proposal.proposalId === input.proposalId
      ? {
          ...entry,
          targets: entry.targets.map((target) => {
            const outcome = outcomes.find((item) => item.targetId === target.targetId);
            return outcome ? { ...target, state: outcome.status } : target;
          }),
        }
      : entry,
  );
  return partial
    ? { status: 'partially_applied' as const, actionKey: input.actionKey, outcomes }
    : { status: 'applied' as const, actionKey: input.actionKey, outcomes, replayed: false };
});

beforeEach(() => {
  candidates = [candidate()];
  applyGate = undefined;
  partial = false;
  vi.clearAllMocks();
  __clearAgentEventTracks();
  doc = {
    meta: {
      id: 'p',
      name: 'Fixture',
      type: 'novel',
      version: 0,
      created_at: '2026-10-09T00:00:00Z',
      updated_at: '2026-10-09T00:00:00Z',
    },
    novel: { chapters: [] },
    storyboard: { shots: [] },
  };
  ((window.closureDesktop as any).research = {
    ...((window.closureDesktop as any).research ?? {}),
    ...{
      authorSessionPending: pending,
      authorReviseChoices: revise,
      authorDecide: decide,
      authorApply: apply,
    },
  }),
    ((window.closureDesktop as any).project = {
      ...((window.closureDesktop as any).project ?? {}),
      ...{ loadProjectDocument: vi.fn(async () => structuredClone(doc)) },
    }),
    ((window.closureDesktop as any).setting = {
      ...((window.closureDesktop as any).setting ?? {}),
      ...{
        syncField: vi.fn(async () => undefined),
        applyAgentFieldPatch: vi.fn(async () => undefined),
      },
    }),
    ((window.closureDesktop as any).agent = {
      ...((window.closureDesktop as any).agent ?? {}),
      ...{
        getAgentSession: vi.fn(async () => ({
          id: sid,
          status: 'idle',
          permissionMode: 'suggest',
          messages: [],
        })),
      },
    }),
    window.closureDesktop;
  useAppStore.setState({
    currentProject: { path: projectPath, projectId: 'p', name: 'Fixture', type: 'novel' },
    resolvedLocale: 'en-US',
    agentSessionId: sid,
    pendingPatchBySession: {},
    nativeAuthorReadBySession: {},
    fieldMetadata: {},
    creativeFields: {},
    agentMessages: [],
    activeSessionRunning: false,
  });
  rememberSessionProject(sid, projectPath);
});
afterEach(cleanup);

describe('native generic author renderer lifecycle', () => {
  it('awaits actual apply receipt before refreshing canon, clears settled targets and avoids unconfirmed writers', async () => {
    await useAppStore.getState().restoreNativeAuthorProposals(sid);
    let release!: () => void;
    applyGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const applying = useAppStore.getState().applyNativeSelectedPatches(sid);
    await vi.waitFor(() => expect(apply).toHaveBeenCalledOnce());
    expect(useAppStore.getState().creativeFields.creative_brief).toBeUndefined();
    expect(useAppStore.getState().pendingPatchBySession[sid]?.nativeBusy).toBe(true);
    release();
    expect(await applying).not.toBeNull();
    expect(useAppStore.getState().creativeFields.creative_brief).toMatchObject({
      rawRequirement: 'Trusted host proposal',
    });
    expect(useAppStore.getState().pendingPatchBySession[sid]).toBeUndefined();
    expect(window.closureDesktop.setting.syncField).not.toHaveBeenCalled();
    expect(window.closureDesktop.setting.applyAgentFieldPatch).not.toHaveBeenCalled();
  });

  it('records unchecked visible declines while preserving hidden chapter candidates', async () => {
    useAppStore.getState().setPendingPatch(sid, {
      runId: 'chain',
      createdAt: '2026-10-09T00:00:00Z',
      patches: [
        {
          field: 'chapter_candidate',
          action: 'set',
          data: { chapterId: 'c1' },
          fieldVersion: 1,
          generatedBy: 'write_chapter',
        },
      ],
    });
    await useAppStore.getState().restoreNativeAuthorProposals(sid);
    await useAppStore.getState().togglePatchSelection('p1:world_setting', sid);
    await useAppStore.getState().applyNativeSelectedPatches(sid, ['chapter_candidate']);
    expect(decide.mock.calls.map(([input]) => [input.decision, input.selectedTargetIds])).toEqual([
      ['rejected', ['world_setting']],
      ['approved', ['creative_brief']],
    ]);
    expect(
      useAppStore.getState().pendingPatchBySession[sid]?.patch.patches.map((entry) => entry.field),
    ).toEqual(['chapter_candidate']);
    expect(window.closureDesktop.setting.applyAgentFieldPatch).not.toHaveBeenCalled();
  });

  it('all-deselected Apply never mints empty approval', async () => {
    await useAppStore.getState().restoreNativeAuthorProposals(sid);
    await useAppStore.getState().togglePatchSelection('p1:creative_brief', sid);
    await useAppStore.getState().togglePatchSelection('p1:world_setting', sid);
    expect(await useAppStore.getState().applyNativeSelectedPatches(sid)).toBeNull();
    expect(decide).toHaveBeenCalledOnce();
    expect(decide.mock.calls[0][0]).toMatchObject({
      decision: 'rejected',
      selectedTargetIds: ['creative_brief', 'world_setting'],
    });
    expect(apply).not.toHaveBeenCalled();
    expect(useAppStore.getState().pendingPatchBySession[sid]).toBeUndefined();
  });

  it('keeps a partial target failure while consuming confirmed canonical changes', async () => {
    partial = true;
    await useAppStore.getState().restoreNativeAuthorProposals(sid);
    expect(await useAppStore.getState().applyNativeSelectedPatches(sid)).toBeNull();
    expect(useAppStore.getState().creativeFields.creative_brief).toMatchObject({
      rawRequirement: 'Trusted host proposal',
    });
    expect(
      useAppStore.getState().pendingPatchBySession[sid]?.nativePatchRefs?.map((ref) => ref.state),
    ).toEqual(['rejected-conflict']);
    expect(useAppStore.getState().pendingPatchBySession[sid]?.nativeError).toContain(
      'partially-applied',
    );
  });

  it('does not apply competing full snapshots without a specific author selection', async () => {
    candidates = [candidate('p1'), candidate('p2')];
    await useAppStore.getState().restoreNativeAuthorProposals(sid);
    expect(await useAppStore.getState().applyNativeSelectedPatches(sid)).toBeNull();
    expect(decide).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(useAppStore.getState().pendingPatchBySession[sid]?.nativeError).toContain(
      'competing-proposals',
    );
    expect(useAppStore.getState().pendingPatchBySession[sid]?.patch.patches).toHaveLength(4);
  });
});
