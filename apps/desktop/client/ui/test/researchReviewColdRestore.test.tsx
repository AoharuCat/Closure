/** Legacy research/checkpoint payloads remain readable history. Cold selection
 * must not recreate executable review actions or overwrite renderer-only originals. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createStore, useStore } from 'zustand';
import {
  createAgentSessionSlice,
  type AgentSessionSlice,
} from '../src/shared/store/agentSessionSlice';
import {
  createChapterReviewSlice,
  projectResearchReviewHistory,
  type ChapterReviewSlice,
} from '../src/shared/store/chapterReviewSlice';
import { createAgentDiffSlice, type AgentDiffSlice } from '../src/shared/store/agentDiffSlice';
import type { ChainBufferState } from '../src/shared/store/chainStreamBuffer';
import type { AgentMessage } from '../src/shared/api/agent';
import { AgentMessageItem } from '../src/features/agent-panel/AgentMessageItem';
import { CandidateQuestionCard } from '../src/features/agent-panel/CandidateQuestionCard';
import { selectWorkbenchRetainedRecords } from '../src/shared/store/workbenchRetainedRecords';
import { __clearAgentEventTracks, rememberDeletedSession } from '../src/shared/store/agentEvents';

const api = vi.hoisted(() => ({
  fetchAgentSession: vi.fn(),
  listAgentSessions: vi.fn(),
  createAgentSession: vi.fn(),
  deleteAgentSession: vi.fn(),
  listAgentBgTasks: vi.fn(),
  streamAgentMessage: vi.fn(),
  resolveAgentQuestion: vi.fn(async () => ({ fallback: false })),
  resumeChapterChain: vi.fn(),
  compileRevisionIntent: vi.fn(),
}));
vi.mock('../src/shared/api/agent', () => api);
vi.mock('../src/shared/store/appStore', () => ({
  useAppStore: (selector: (state: State) => unknown) => useStore(activeStore, selector),
}));

type State = AgentSessionSlice &
  ChapterReviewSlice &
  AgentDiffSlice &
  ChainBufferState & {
    currentProject: { path: string } | null;
    activeChapterId: string | null;
    resolvedLocale: string;
    clearPendingPatchFor: () => void;
    restoreNativeAuthorProposals: () => Promise<boolean>;
    setPendingPatch: () => void;
  };
let activeStore: ReturnType<typeof fixture>;
const run = { runId: 'research-run', status: 'paused', updatedAt: 100 };
const suspension = {
  kind: 'research_contradiction' as const,
  rounds: 1,
  evidence: {
    contradictions: [
      {
        desc: '任务卡要求首场隐藏父亲关联，草稿卡却提前揭露。',
        severity: 'contradiction' as const,
      },
    ],
    deviations: [],
  },
};
const metadata = () => ({
  type: 'chapter_review',
  stage: 'draft',
  chapterId: '第01章',
  chainRunId: run.runId,
  chainModelSelections: [],
  chainModelFallbacks: [],
  summary: { runId: run.runId, status: 'paused' },
  researchSuspension: suspension,
  resumeOptions: ['redo', 'abort'],
});
function message(meta: unknown = metadata()): AgentMessage {
  return {
    id: '2632',
    nativeEntryId: '2632',
    role: 'tool',
    content: '',
    createdAt: 100,
    toolResults: [{ toolName: 'write_chapter', output: '出发核查等待作者裁决', metadata: meta }],
  };
}
function session(overrides: Record<string, unknown> = {}) {
  return {
    id: 'research-session',
    projectPath: '/research-project',
    status: 'idle',
    messages: [message()],
    ...overrides,
  };
}
function durable(status = 'paused', updatedAt = 100) {
  return [
    {
      projectPath: '/research-project',
      sessionId: 'research-session',
      runId: run.runId,
      status,
      updatedAt,
      modelSelections: [],
      modelFallbacks: [],
    },
  ];
}
function fixture() {
  return createStore<State>()((...args) => ({
    ...createAgentSessionSlice(...args),
    ...createChapterReviewSlice(...args),
    // Only the real question actions are exercised; unused file-diff dependencies
    // stay outside this focused store, as in the existing slice-composition seam.
    ...createAgentDiffSlice(...(args as unknown as Parameters<typeof createAgentDiffSlice>)),
    currentProject: { path: '/research-project' },
    activeChapterId: null,
    resolvedLocale: 'en-US',
    chainRunBySession: {},
    clearPendingPatchFor: vi.fn(),
    setPendingPatch: vi.fn(),
    restoreNativeAuthorProposals: vi.fn(async () => true),
  }));
}
beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  __clearAgentEventTracks();
  activeStore = fixture();
  api.fetchAgentSession.mockReset();
  api.fetchAgentSession.mockResolvedValue(session());
});
afterEach(cleanup);
function assertNoRestoration() {
  expect(activeStore.getState().pausedReviewBySession['research-session']).toBeUndefined();
  expect(activeStore.getState().escalateFindingsBySession['research-session']).toBeUndefined();
  expect(activeStore.getState().restoreNativeAuthorProposals).not.toHaveBeenCalled();
  expect(api.resumeChapterChain).not.toHaveBeenCalled();
  expect(api.compileRevisionIntent).not.toHaveBeenCalled();
  expect(api.streamAgentMessage).not.toHaveBeenCalled();
}
function assertRaw(expected = message()) {
  expect(activeStore.getState().agentMessages[0]).toMatchObject(expected);
  expect(activeStore.getState().agentMessages[0].toolResults).toEqual(expected.toolResults);
  assertNoRestoration();
}

describe('research pause projects only an exact committed current checkpoint', () => {
  it('reuses typed suspension conversion and never invents prose, findings, or model selection', () => {
    const projected = projectResearchReviewHistory(
      [message({ ...metadata(), draftContent: 'not a draft review' })],
      run,
    );
    expect(projected).toEqual({
      type: 'chapter_review',
      stage: 'draft',
      chapterId: '第01章',
      chainRunId: run.runId,
      researchSuspension: suspension,
      resumeOptions: ['redo', 'abort'],
    });
    expect(projected).not.toHaveProperty('draftContent');
    expect(projected).not.toHaveProperty('reviewSummary');
  });

  it('also preserves the typed verify-exhausted decision family', () => {
    const exhausted = {
      kind: 'verify_exhausted',
      rounds: 2,
      gaps: [{ desc: '待作者提供依据', source_hint: '原始档案' }],
    };
    expect(
      projectResearchReviewHistory([message({ ...metadata(), researchSuspension: exhausted })], run)
        ?.researchSuspension,
    ).toEqual(exhausted);
  });

  it.each(['completed', 'aborted', 'error', 'running'])('rejects current %s state', (status) => {
    expect(projectResearchReviewHistory([message()], { ...run, status })).toBeNull();
  });
  it.each([
    ['wrong run', { ...metadata(), chainRunId: 'foreign' }],
    ['wrong summary run', { ...metadata(), summary: { runId: 'foreign', status: 'paused' } }],
    ['terminal summary', { ...metadata(), summary: { runId: run.runId, status: 'completed' } }],
    ['wrong metadata family', { ...metadata(), type: 'field_patch' }],
    ['final stage', { ...metadata(), stage: 'final' }],
    ['missing chapter', { ...metadata(), chapterId: '' }],
    ['continue offered', { ...metadata(), resumeOptions: ['continue', 'redo', 'abort'] }],
    ['accept offered', { ...metadata(), resumeOptions: ['accept', 'abort'] }],
    ['malformed suspension', { ...metadata(), researchSuspension: { ...suspension, rounds: -1 } }],
  ])('rejects %s without parsing prose', (_label, bad) => {
    expect(projectResearchReviewHistory([message(bad)], run)).toBeNull();
  });
  it('rejects uncommitted, child, later write result, and a consumed same-run observation', () => {
    expect(
      projectResearchReviewHistory([{ ...message(), nativeEntryId: undefined }], run),
    ).toBeNull();
    expect(
      projectResearchReviewHistory(
        [
          {
            ...message(),
            childSource: { parentSessionId: 'p', childSessionId: 'c', role: 'writer', depth: 1 },
          },
        ],
        run,
      ),
    ).toBeNull();
    expect(
      projectResearchReviewHistory(
        [message(), { ...message({ summary: { status: 'completed' } }), createdAt: 200 }],
        run,
      ),
    ).toBeNull();
    expect(projectResearchReviewHistory([message()], { ...run, updatedAt: 101 })).toBeNull();
  });
});

describe('cold research history after approval retirement', () => {
  it('keeps exact native metadata/anchor through the scoped read and an actual expandable tool card', async () => {
    await activeStore.getState().switchAgentSession('research-session');
    expect(api.fetchAgentSession).toHaveBeenCalledExactlyOnceWith(
      'research-session',
      '/research-project',
    );
    assertRaw();
    const { container } = render(
      <AgentMessageItem message={activeStore.getState().agentMessages[0]} />,
    );
    expect(screen.queryByRole('button', { name: /Continue|Redo|Abort|Accept|Reject/ })).toBeNull();
    fireEvent.click(container.querySelector<HTMLButtonElement>('.agent-tool-card-header')!);
    expect(container.querySelector('.agent-tool-card-output')?.textContent).toBe(
      message().toolResults?.[0]?.output,
    );
    const historyTrigger = container.querySelector<HTMLButtonElement>('.wb-collapsible-trigger');
    expect(historyTrigger).not.toBeNull();
    fireEvent.click(historyTrigger!);
    expect(container.querySelector('.wb-collapsible-body pre')?.textContent).toBe(
      JSON.stringify(metadata(), null, 2),
    );
    assertNoRestoration();
  });
  it.each(['completed', 'aborted', 'error', 'running', 'paused'])(
    'retains actual durable %s history without reviving the old review',
    async (status) => {
      api.fetchAgentSession.mockResolvedValue(session({ chainModelHistory: durable(status, 200) }));
      await activeStore.getState().switchAgentSession('research-session');
      // Persisted running mirrors cannot resurrect an active run. Its older raw
      // tool history remains readable, and qualified current-state reads are separate.
      expect(activeStore.getState().chainRunBySession['research-session'].status).toBe(
        status === 'running' ? 'paused' : status,
      );
      expect(activeStore.getState().activeSessionRunning).toBe(false);
      assertRaw();
    },
  );
  it.each([
    { sessionRole: 'child', parentId: 'parent' },
    { sessionRole: 'fork' },
    { agentName: 'chapter-chain-dogfood' },
    { chainModelHistory: [{ ...durable()[0], projectPath: '/foreign' }] },
  ])('does not promote derived/foreign review projections %#', async (override) => {
    api.fetchAgentSession.mockResolvedValue(session(override));
    await activeStore.getState().switchAgentSession('research-session');
    assertRaw();
  });
  it.each(['path', 'epoch', 'switch-token', 'deleted-session'])(
    'a late history response loses its %s without resurrecting old actions',
    async (change) => {
      let resolve!: (value: ReturnType<typeof session>) => void;
      api.fetchAgentSession.mockReturnValueOnce(
        new Promise((res) => {
          resolve = res;
        }),
      );
      const pending = activeStore.getState().switchAgentSession('research-session');
      if (change === 'path') activeStore.setState({ currentProject: { path: '/new-project' } });
      else if (change === 'epoch') activeStore.getState().resetAgentForProjectSwitch();
      else if (change === 'deleted-session') rememberDeletedSession('research-session');
      else {
        api.fetchAgentSession.mockResolvedValueOnce(session({ id: 'other-session', messages: [] }));
        await activeStore.getState().switchAgentSession('other-session');
      }
      resolve(session());
      await pending;
      expect(activeStore.getState().agentMessages).toEqual([]);
      expect(activeStore.getState().agentSessionId).not.toBe('research-session');
      assertNoRestoration();
    },
  );
  it('preserves an existing renderer-only original and its current-view disclosure during terminal history browsing', async () => {
    const original = { ...metadata(), draftContent: 'The complete existing unsaved text.' };
    activeStore.setState({ pausedReviewBySession: { 'research-session': original as never } });
    api.fetchAgentSession.mockResolvedValue(
      session({ chainModelHistory: durable('completed', 200) }),
    );
    await activeStore.getState().switchAgentSession('research-session');
    expect(activeStore.getState().pausedReviewBySession['research-session']).toBe(original);
    expect(
      selectWorkbenchRetainedRecords(
        activeStore.getState(),
        '/research-project',
        'research-session',
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'paused-chapter-review',
          raw: original,
          storage: 'renderer-memory-only',
        }),
      ]),
    );
    expect(
      selectWorkbenchRetainedRecords(activeStore.getState(), '/other-project', 'research-session'),
    ).toEqual([]);
    expect(api.resumeChapterChain).not.toHaveBeenCalled();
  });
  it('a late old read cannot replace a newer same-run renderer original', async () => {
    let resolve!: (value: ReturnType<typeof session>) => void;
    api.fetchAgentSession.mockReturnValueOnce(
      new Promise((res) => {
        resolve = res;
      }),
    );
    const pending = activeStore.getState().switchAgentSession('research-session');
    const fresh = {
      ...metadata(),
      draftContent: 'New live original',
      checkpoint: { revision: 9, snapshotHash: 'new-native-hash' },
    };
    activeStore.getState().setPausedReview('research-session', fresh as never);
    resolve(
      session({
        currentChapterReview: { status: 'unavailable', runId: run.runId, reason: 'old read' },
      }),
    );
    await pending;
    expect(activeStore.getState().pausedReviewBySession['research-session']).toBe(fresh);
    expect(api.resumeChapterChain).not.toHaveBeenCalled();
  });
  it('a genuine current author question survives retirement and only the actual author choice is submitted', async () => {
    api.fetchAgentSession.mockResolvedValue(
      session({
        pendingQuestions: [
          {
            questionId: 'q-research',
            question: 'Which source should guide the next step?',
            createdAt: 101,
            candidates: [{ headline: 'Original archive' }, { headline: 'Author notes' }],
          },
        ],
      }),
    );
    await activeStore.getState().switchAgentSession('research-session');
    assertRaw();
    render(<CandidateQuestionCard />);
    const submit = screen.getByRole('button', { name: /Submit/ });
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByRole('radio', { name: 'Original archive' }));
    fireEvent.click(submit);
    await vi.waitFor(() =>
      expect(api.resolveAgentQuestion).toHaveBeenCalledWith(
        'research-session',
        'q-research',
        { kind: 'candidate', index: 0 },
        '/research-project',
      ),
    );
    await vi.waitFor(() =>
      expect(activeStore.getState().pendingQuestionsBySession['research-session']).toBeUndefined(),
    );
    assertNoRestoration();
  });
});

describe('checkpoint identity is retained evidence rather than an approval-restoration trigger', () => {
  it.each([
    ['successor run', { runId: 'author-redo-run', revision: 10, snapshotHash: 'a'.repeat(64) }],
    [
      'unavailable current',
      { status: 'unavailable', runId: run.runId, reason: 'checkpoint unavailable' },
    ],
    [
      'older revision with later clock',
      { runId: run.runId, revision: 1, at: 1000, snapshotHash: 'old' },
    ],
    ['changed hash same revision', { runId: run.runId, revision: 10, snapshotHash: 'changed' }],
    ['different run same clock', { runId: 'independent-run', revision: 1, at: 100 }],
    [
      'reader findings',
      {
        kind: 'reader-review',
        runId: run.runId,
        items: [{ severity: 'hard', note: 'Keep the source distinction.' }],
      },
    ],
    [
      'malformed escalation',
      { kind: 'escalation', runId: run.runId, items: 'untrusted old shape' },
    ],
    [
      'final supplement',
      {
        stage: 'final',
        runId: run.runId,
        draftContent: 'Final supplement',
        reviewSummary: { loopCount: 2 },
      },
    ],
    [
      'untimed marker',
      { status: 'unavailable', projectPath: '/research-project', runId: run.runId },
    ],
    [
      'new source revision',
      { runId: run.runId, revision: 11, inputEntryId: 'new-input', snapshotHash: 'new' },
    ],
  ])('does not turn %s into an executable card', async (_name, checkpoint) => {
    const original = message({ ...metadata(), checkpoint });
    api.fetchAgentSession.mockResolvedValue(
      session({ messages: [original], currentChapterReview: checkpoint }),
    );
    await activeStore.getState().switchAgentSession('research-session');
    assertRaw(original);
  });
  it.each([
    'research_contradiction',
    'verify_exhausted',
    'plan-review',
    'reader-review',
    'revision-guard',
    'final',
  ])('preserves raw %s payloads after a second cold selection', async (kind) => {
    const original = message({
      ...metadata(),
      source: kind,
      rawFindings: [{ note: '完整原文依据', grounding: 'native:2632', kind }],
      savedSelection: ['A'],
      rejected: ['B'],
    });
    api.fetchAgentSession.mockResolvedValue(session({ messages: [original] }));
    await activeStore.getState().switchAgentSession('research-session');
    await activeStore.getState().switchAgentSession('research-session');
    assertRaw(original);
  });
  it('does not share preserved renderer evidence with an independently created store', async () => {
    activeStore.getState().setPausedReview('research-session', {
      ...metadata(),
      draftContent: 'Private in-memory text',
    } as never);
    activeStore = fixture();
    await activeStore.getState().switchAgentSession('research-session');
    assertRaw();
  });
});

describe('retired checkpoint case families preserve their original data and race boundaries', () => {
  it.each(['brief', 'draft', 'final', 'revision-guard'])(
    'retains complete %s display content without a review action',
    async (stage) => {
      const original = message({
        ...metadata(),
        stage,
        briefContent: { goal: 'Original brief' },
        draftContent: 'Original complete draft',
        reviewSummary: { loopCount: 2, capExhausted: true },
        revisionGuard: { source: 'native', reason: 'Original restriction' },
      });
      api.fetchAgentSession.mockResolvedValue(
        session({
          messages: [original],
          currentChapterReview: original.toolResults?.[0]?.metadata,
        }),
      );
      await activeStore.getState().switchAgentSession('research-session');
      assertRaw(original);
    },
  );
  it.each([
    null,
    {},
    { revision: 0 },
    { projectPath: '/foreign' },
    { sessionId: 'foreign' },
    { snapshotHash: 'bad' },
  ])(
    'a missing/malformed current projection %# cannot manufacture an author card',
    async (current) => {
      api.fetchAgentSession.mockResolvedValue(session({ currentChapterReview: current }));
      await activeStore.getState().switchAgentSession('research-session');
      assertRaw();
    },
  );
  it.each([1, 50])(
    'a model-history display clock %i ms later does not promote a native checkpoint into approval',
    async (delta) => {
      api.fetchAgentSession.mockResolvedValue(
        session({
          chainModelHistory: durable('paused', 100 + delta),
          currentChapterReview: {
            revision: 10,
            at: 100,
            runId: run.runId,
            snapshotHash: 'a'.repeat(64),
          },
        }),
      );
      await activeStore.getState().switchAgentSession('research-session');
      expect(activeStore.getState().chainRunBySession['research-session'].updatedAt).toBe(
        100 + delta,
      );
      assertRaw();
    },
  );
  it.each(['timestamp', 'revision', 'changed-hash', 'duplicate-display-clock'])(
    'preserves both exact historical records across a %s ordering conflict',
    async (ordering) => {
      const first = message({
        ...metadata(),
        checkpoint: { revision: 10, at: 100, snapshotHash: 'first', ordering },
      });
      const second = {
        ...message({
          ...metadata(),
          checkpoint: { revision: 9, at: 200, snapshotHash: 'second', ordering },
        }),
        id: '2633',
        nativeEntryId: '2633',
        createdAt: 200,
      };
      api.fetchAgentSession.mockResolvedValue(session({ messages: [first, second] }));
      await activeStore.getState().switchAgentSession('research-session');
      expect(
        activeStore
          .getState()
          .agentMessages.map((value) => [value.nativeEntryId, value.toolResults]),
      ).toEqual([
        [first.nativeEntryId, first.toolResults],
        [second.nativeEntryId, second.toolResults],
      ]);
      assertNoRestoration();
    },
  );
  it.each(['paused', 'running', 'completed', 'aborted'])(
    'a new same-run live %s observation wins while an older read is pending',
    async (status) => {
      let resolve!: (value: ReturnType<typeof session>) => void;
      api.fetchAgentSession.mockReturnValueOnce(
        new Promise((res) => {
          resolve = res;
        }),
      );
      const pending = activeStore.getState().switchAgentSession('research-session');
      const live = { runId: run.runId, status, updatedAt: 200 };
      activeStore.setState({ chainRunBySession: { 'research-session': live as never } });
      resolve(
        session({
          chainModelHistory: durable('paused', 100),
          currentChapterReview: { status: 'unavailable', runId: run.runId },
        }),
      );
      await pending;
      expect(activeStore.getState().chainRunBySession['research-session']).toBe(live);
      assertRaw();
    },
  );
  it.each(['completed', 'aborted', 'error'])(
    'same-time %s history stays terminal despite an old readonly pause projection',
    async (status) => {
      api.fetchAgentSession.mockResolvedValue(
        session({
          chainModelHistory: durable(status, 100),
          currentChapterReview: {
            runId: run.runId,
            at: 100,
            revision: 10,
            snapshotHash: 'a'.repeat(64),
          },
        }),
      );
      await activeStore.getState().switchAgentSession('research-session');
      expect(activeStore.getState().chainRunBySession['research-session'].status).toBe(status);
      assertRaw();
    },
  );
  it.each(['plan', 'reader'])(
    'keeps %s findings, per-item author feedback and exact checkpoint source as history',
    async (family) => {
      const original = message({
        ...metadata(),
        source: `${family}-review`,
        findings: [
          {
            severity: 'hard',
            grounding: 'native-source',
            note: 'Original item',
            authorFeedback: 'Retain this exact qualification.',
          },
        ],
        checkpoint: { runId: 'new-run', revision: 4, snapshotHash: 'f'.repeat(64) },
      });
      api.fetchAgentSession.mockResolvedValue(session({ messages: [original] }));
      await activeStore.getState().switchAgentSession('research-session');
      assertRaw(original);
    },
  );
  it.each(['omitted', 'old-tool', 'old-history'])(
    'an untimed unavailable marker with %s source is not converted into an actionable Abort card',
    async (source) => {
      const original = message({
        ...metadata(),
        unavailable: {
          projectPath: '/research-project',
          runId: run.runId,
          reason: 'original unavailable source',
          source,
        },
      });
      api.fetchAgentSession.mockResolvedValue(
        session({
          messages: [original],
          ...(source === 'omitted' ? {} : { chainModelHistory: durable('paused', 50) }),
          currentChapterReview: { status: 'unavailable', runId: run.runId },
        }),
      );
      await activeStore.getState().switchAgentSession('research-session');
      assertRaw(original);
    },
  );
  it.each(['review', 'unavailable'])(
    'a late readonly %s cannot replace a newer retained renderer original',
    async (kind) => {
      let resolve!: (value: ReturnType<typeof session>) => void;
      api.fetchAgentSession.mockReturnValueOnce(
        new Promise((res) => {
          resolve = res;
        }),
      );
      const pending = activeStore.getState().switchAgentSession('research-session');
      const original = {
        ...metadata(),
        draftContent: 'Later actual in-memory text',
        checkpoint: { revision: 12, snapshotHash: 'new' },
      };
      activeStore.getState().setPausedReview('research-session', original as never);
      resolve(
        session({
          currentChapterReview: {
            status: kind,
            revision: 1,
            runId: run.runId,
            snapshotHash: 'old',
          },
        }),
      );
      await pending;
      expect(activeStore.getState().pausedReviewBySession['research-session']).toBe(original);
      expect(api.resumeChapterChain).not.toHaveBeenCalled();
    },
  );
  it.each(['plan', 'reader'])(
    'an empty live %s payload remains raw evidence without an empty card or generic continuation',
    async (family) => {
      const original = message({ ...metadata(), source: family, items: [], current: null });
      api.fetchAgentSession.mockResolvedValue(
        session({ messages: [original], currentChapterReview: null }),
      );
      await activeStore.getState().switchAgentSession('research-session');
      assertRaw(original);
    },
  );
});
