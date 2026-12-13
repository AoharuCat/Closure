/** Historical planning decisions stay as native evidence, never executable approval cards. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';
import {
  createAgentSessionSlice,
  type AgentSessionSlice,
} from '../src/shared/store/agentSessionSlice';
import type { ChainBufferState } from '../src/shared/store/chainStreamBuffer';

const api = vi.hoisted(() => ({
  fetchAgentSession: vi.fn(),
  listAgentSessions: vi.fn(),
  createAgentSession: vi.fn(),
  deleteAgentSession: vi.fn(),
  listAgentBgTasks: vi.fn(),
  streamAgentMessage: vi.fn(),
}));
vi.mock('../src/shared/api/agent', () => api);
const finding = {
  dimension: 'info-gap-control',
  severity: 'hard',
  grounding: 'chapterBrief.manipulationDirectives[0].forbiddenMoves[0]',
  note: '只限定 sc-0101，保留 sc-0102 揭露。',
};
function session(overrides: Record<string, unknown> = {}) {
  return {
    id: 'session-plan',
    projectPath: '/plan-project',
    status: 'idle',
    messages: [
      {
        id: '2347',
        nativeEntryId: 'native-2347',
        role: 'tool',
        content: '',
        createdAt: 100,
        toolResults: [
          {
            toolName: 'write_chapter',
            output: '规划审核灰区',
            metadata: {
              chainRunId: 'run-plan',
              chainModelSelections: [],
              chainModelFallbacks: [],
              summary: { runId: 'run-plan', status: 'paused' },
              findings: {
                source: 'plan-review',
                route: 'escalate',
                chapterId: '第01章',
                items: [finding],
              },
            },
          },
        ],
      },
    ],
    ...overrides,
  };
}
function history(status: string, updatedAt: number) {
  return [
    {
      projectPath: '/plan-project',
      sessionId: 'session-plan',
      runId: 'run-plan',
      status,
      updatedAt,
      modelSelections: [],
      modelFallbacks: [],
    },
  ];
}
function fixture() {
  return createStore<
    AgentSessionSlice & ChainBufferState & { currentProject: { path: string } | null }
  >()((...args) => ({
    ...createAgentSessionSlice(...args),
    currentProject: { path: '/plan-project' },
    chainRunBySession: {},
    activeChapterId: null,
    clearSessionPending: vi.fn(),
    clearPausedReviewFor: vi.fn(),
    clearPendingPatchFor: vi.fn(),
    restoreNativeAuthorProposals: vi.fn(async () => true),
  }));
}

beforeEach(() => {
  localStorage.clear();
  api.fetchAgentSession.mockReset();
});

describe('normal session selection preserves plan history without approval restoration', () => {
  it('cold selection keeps the persisted native payload without creating an approval', async () => {
    const store = fixture();
    api.fetchAgentSession.mockResolvedValue(session());
    await store.getState().switchAgentSession('session-plan');
    expect(api.fetchAgentSession).toHaveBeenCalledExactlyOnceWith('session-plan', '/plan-project');
    expect(store.getState().escalateFindingsBySession['session-plan']).toBeUndefined();
    expect(store.getState().agentMessages[0]?.nativeEntryId).toBe('native-2347');
    expect(store.getState().agentMessages[0]?.toolResults?.[0]?.metadata).toEqual(
      session().messages[0].toolResults[0].metadata,
    );
    expect(store.getState().restoreNativeAuthorProposals).not.toHaveBeenCalled();
    expect(store.getState().chainRunBySession['session-plan'].modelSelections).toBeUndefined();
    expect(store.getState().agentSessionId).toBe('session-plan');
  });

  it.each(['completed', 'aborted', 'error'])(
    'later durable %s state cannot restore the old paused card',
    async (status) => {
      const store = fixture();
      api.fetchAgentSession.mockResolvedValue(session({ chainModelHistory: history(status, 200) }));
      await store.getState().switchAgentSession('session-plan');
      expect(store.getState().chainRunBySession['session-plan'].status).toBe(status);
      expect(store.getState().escalateFindingsBySession['session-plan']).toBeUndefined();
    },
  );

  it('does not destroy an existing renderer-only planning payload while browsing terminal history', async () => {
    const store = fixture();
    store.setState({
      escalateFindingsBySession: {
        'session-plan': {
          source: 'plan-review',
          runId: 'run-plan',
          at: 90,
          items: [{ ...finding, severity: 'hard' }],
        },
      },
    });
    api.fetchAgentSession.mockResolvedValue(
      session({ chainModelHistory: history('completed', 200) }),
    );
    await store.getState().switchAgentSession('session-plan');
    expect(store.getState().escalateFindingsBySession['session-plan']?.items).toEqual([
      { ...finding, severity: 'hard' },
    ]);
  });

  it('a later resumed pause of the same run is not evidence that old plan findings are still pending', async () => {
    const store = fixture();
    api.fetchAgentSession.mockResolvedValue(session({ chainModelHistory: history('paused', 200) }));
    await store.getState().switchAgentSession('session-plan');
    expect(store.getState().chainRunBySession['session-plan'].updatedAt).toBe(200);
    expect(store.getState().escalateFindingsBySession['session-plan']).toBeUndefined();
  });

  it('a foreign-project projection or child session cannot supply the current planning card', async () => {
    const store = fixture();
    api.fetchAgentSession.mockResolvedValueOnce(
      session({
        messages: [],
        chainModelHistory: [{ ...history('paused', 100)[0], projectPath: '/foreign' }],
      }),
    );
    await store.getState().switchAgentSession('session-plan');
    expect(store.getState().escalateFindingsBySession['session-plan']).toBeUndefined();
    api.fetchAgentSession.mockResolvedValueOnce(
      session({ sessionRole: 'child', parentId: 'parent' }),
    );
    await store.getState().switchAgentSession('session-plan');
    expect(store.getState().escalateFindingsBySession['session-plan']).toBeUndefined();
  });

  it('switching project while fetch is pending discards the entire old restoration', async () => {
    const store = fixture();
    let resolve!: (value: ReturnType<typeof session>) => void;
    api.fetchAgentSession.mockReturnValue(
      new Promise((res) => {
        resolve = res;
      }),
    );
    const pending = store.getState().switchAgentSession('session-plan');
    store.setState({ currentProject: { path: '/new-project' } });
    resolve(session());
    await pending;
    expect(store.getState().agentSessionId).toBeNull();
    expect(store.getState().escalateFindingsBySession).toEqual({});
  });
});
