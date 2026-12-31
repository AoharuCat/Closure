/** Real slice outcomes keep an unconsumed author decision distinguishable from a completed resume. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';
import type { ChapterReviewMetadata, RunChapterChainSummary } from '@closure/shared-contracts';
import {
  useChapterReviewStore,
  metadataFromPausedSummary,
  projectResearchReviewHistory,
  type ChapterReviewState,
} from '../src/shared/store/chapterReviewStore';
import { useAppStore } from '../src/shared/store/appStore';
import { rememberSessionProject, __clearAgentEventTracks } from '../src/shared/store/agentEvents';
import type { EscalateFindingsEntry } from '../src/shared/store/chainTimeline';
import { runProjectResets } from '../src/shared/store/resetRegistry';
const api = vi.hoisted(() => ({ resumeChapterChain: vi.fn(), compileRevisionIntent: vi.fn() }));
vi.mock('../src/shared/api/agent', () => api);
const review: ChapterReviewMetadata = {
  type: 'chapter_review',
  stage: 'draft',
  chapterId: 'ch1',
  chainRunId: 'run-shown',
  researchSuspension: {
    kind: 'research_contradiction',
    rounds: 1,
    evidence: {
      contradictions: [{ desc: '任务与资料冲突', severity: 'contradiction' }],
      deviations: [],
    },
  },
  resumeOptions: ['redo', 'abort'],
};
type TestState = ChapterReviewState & {
  currentProject: { path: string } | null;
  agentSessionId: string | null;
  setPendingPatch: ReturnType<typeof vi.fn>;
  switchAgentSession: ReturnType<typeof vi.fn>;
  resolvedLocale: string;
  escalateFindingsBySession: Record<string, EscalateFindingsEntry>;
};
const APP_KEYS = new Set([
  'currentProject',
  'agentSessionId',
  'setPendingPatch',
  'switchAgentSession',
  'resolvedLocale',
  'escalateFindingsBySession',
  'chainRunBySession',
  'chainRunAnchorByProject',
  'interruptedWorkItems',
]);
function fixture(meta = review) {
  runProjectResets({ reason: 'switch', previousProjectPath: null, nextProjectPath: '/p' });
  useChapterReviewStore.setState({
    pausedReviewBySession: {},
    reviewPresentationUnavailableBySession: {},
    reviewResumingBySession: {},
    reviewResumeErrorBySession: {},
    reviewSelectionBySession: {},
    compiledIntentBySession: {},
    intentCompilingBySession: {},
    intentCompileErrorBySession: {},
  });
  useAppStore.setState({
    currentProject: { path: '/p' } as never,
    agentSessionId: 's',
    setPendingPatch: vi.fn() as never,
    switchAgentSession: vi.fn(async () => undefined) as never,
    resolvedLocale: 'en-US',
    escalateFindingsBySession: {},
    chainRunBySession: {},
  });
  const store = {
    getState: () =>
      ({ ...useAppStore.getState(), ...useChapterReviewStore.getState() }) as unknown as TestState,
    setState: (partial: Record<string, unknown> | ((st: TestState) => Record<string, unknown>)) => {
      const obj = typeof partial === 'function' ? partial(store.getState()) : partial;
      const appP: Record<string, unknown> = {};
      const domP: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) (APP_KEYS.has(k) ? appP : domP)[k] = v;
      if (Object.keys(appP).length) useAppStore.setState(appP as never);
      if (Object.keys(domP).length) useChapterReviewStore.setState(domP as never);
    },
  };
  store.getState().setPausedReview('s', meta);
  return store;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
beforeEach(() => {
  api.resumeChapterChain.mockReset();
  __clearAgentEventTracks();
});

describe('ordinary redo has explicit consumption results', () => {
  it.each([
    ['error', ['no paused chain to resume (chainSnapshot absent)'], 'error'],
    ['error', ['project_run_active|heldBy=another|project=/p'], 'busy'],
    ['error', ['chain_run_active|heldBy=another'], 'busy'],
    ['aborted', [], 'interrupted'],
    ['blocked', [], 'refused'],
    ['running', [], 'refused'],
    ['unknown', [], 'refused'],
  ])('%s response retains the same author card (%s)', async (status, errors, reason) => {
    const store = fixture();
    api.resumeChapterChain.mockResolvedValue({ status, errors });
    expect(await store.getState().reviewRedo('解释处理方向', 's')).toEqual({
      status: 'retained',
      reason,
    });
    expect(store.getState().pausedReviewBySession.s).toBe(review);
    expect(store.getState().reviewResumingBySession.s).toBeUndefined();
  });
  it('a transport throw retains evidence instead of returning success', async () => {
    const store = fixture();
    api.resumeChapterChain.mockRejectedValue(new Error('transport unavailable'));
    expect(await store.getState().reviewRedo('方向', 's')).toEqual({
      status: 'retained',
      reason: 'error',
    });
    expect(store.getState().pausedReviewBySession.s).toBe(review);
  });
  it('completed and actual next checkpoint consume the submitted decision', async () => {
    const store = fixture();
    api.resumeChapterChain.mockResolvedValue({ status: 'completed', errors: [] });
    expect(await store.getState().reviewRedo('方向', 's')).toEqual({ status: 'consumed' });
    expect(store.getState().pausedReviewBySession.s).toBeUndefined();
    store.getState().setPausedReview('s', review);
    api.resumeChapterChain.mockResolvedValue({
      status: 'paused',
      runId: 'run-next',
      pausedStage: 'brief',
      briefContent: '下一任务卡',
      errors: [],
    });
    expect(await store.getState().reviewRedo('方向', 's')).toEqual({ status: 'consumed' });
    expect(store.getState().pausedReviewBySession.s).toMatchObject({
      stage: 'brief',
      chainRunId: 'run-next',
      briefContent: '下一任务卡',
    });
  });
  it('double dispatch is busy and missing/invalid inputs make no IPC call', async () => {
    const store = fixture();
    const pending = deferred<RunChapterChainSummary>();
    api.resumeChapterChain.mockReturnValue(pending.promise);
    const first = store.getState().reviewRedo('方向', 's');
    expect(await store.getState().reviewRedo('重复', 's')).toEqual({
      status: 'retained',
      reason: 'busy',
    });
    expect(api.resumeChapterChain).toHaveBeenCalledTimes(1);
    pending.resolve({ status: 'aborted', errors: [] });
    await first;
    api.resumeChapterChain.mockClear();
    expect(await store.getState().reviewRedo('  ', 's')).toEqual({
      status: 'retained',
      reason: 'refused',
    });
    store.setState({ agentSessionId: null });
    expect(await store.getState().reviewRedo('方向')).toEqual({
      status: 'retained',
      reason: 'unavailable',
    });
    store.setState({ currentProject: null });
    expect(await store.getState().reviewRedo('方向', 's')).toEqual({
      status: 'retained',
      reason: 'unavailable',
    });
    expect(api.resumeChapterChain).not.toHaveBeenCalled();
  });
  it('A→B→A cannot make an old IPC completion current again', async () => {
    const store = fixture();
    rememberSessionProject('s', '/p');
    const pending = deferred<RunChapterChainSummary>();
    api.resumeChapterChain.mockReturnValue(pending.promise);
    const result = store.getState().reviewRedo('方向', 's');
    store.setState({ currentProject: { path: '/q' } });
    runProjectResets();
    store.setState({ currentProject: { path: '/p' } });
    runProjectResets();
    pending.resolve({ status: 'completed', errors: [] });
    expect(await result).toEqual({ status: 'retained', reason: 'scope-changed' });
    expect(store.getState().pausedReviewBySession.s).toBe(review);
  });
  it('a later completion cannot clear a replaced same-session review source', async () => {
    const store = fixture();
    const pending = deferred<RunChapterChainSummary>();
    api.resumeChapterChain.mockReturnValue(pending.promise);
    const result = store.getState().reviewRedo('方向', 's');
    const next = { ...review, chainRunId: 'different-native-run' };
    store.getState().setPausedReview('s', next);
    pending.resolve({ status: 'completed', runId: 'run-old-result', errors: [] });
    expect(await result).toEqual({ status: 'retained', reason: 'scope-changed' });
    expect(store.getState().pausedReviewBySession.s).toBe(next);
  });
  it('an actual matching next-checkpoint event before its IPC summary is still consumed', async () => {
    const store = fixture();
    const pending = deferred<RunChapterChainSummary>();
    api.resumeChapterChain.mockReturnValue(pending.promise);
    const result = store.getState().reviewRedo('方向', 's');
    store.getState().setPausedReview('s', {
      type: 'chapter_review',
      stage: 'brief',
      chainRunId: 'run-next',
      resumeOptions: ['redo', 'abort'],
    });
    pending.resolve({ status: 'paused', runId: 'run-next', pausedStage: 'brief', errors: [] });
    expect(await result).toEqual({ status: 'consumed' });
    expect(store.getState().pausedReviewBySession.s?.chainRunId).toBe('run-next');
  });
  it('an older cancelled flight cannot release or consume a newer checkpoint submission', async () => {
    const store = fixture();
    const old = deferred<RunChapterChainSummary>();
    const next = deferred<RunChapterChainSummary>();
    api.resumeChapterChain.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const oldResult = store.getState().reviewRedo('旧意见', 's');
    store.getState().clearReviewLocalStateFor('s');
    const nextReview = { ...review, chainRunId: 'next-checkpoint' };
    store.getState().setPausedReview('s', nextReview);
    const nextResult = store.getState().reviewRedo('新意见', 's');
    old.resolve({ status: 'completed', runId: 'old-run', errors: [] });
    expect(await oldResult).toEqual({ status: 'retained', reason: 'scope-changed' });
    expect(store.getState().pausedReviewBySession.s).toBe(nextReview);
    expect(store.getState().reviewResumingBySession.s).toBe(true);
    expect(await store.getState().reviewRedo('重复', 's')).toEqual({
      status: 'retained',
      reason: 'busy',
    });
    expect(api.resumeChapterChain).toHaveBeenCalledTimes(2);
    next.resolve({ status: 'aborted', errors: [] });
    expect(await nextResult).toEqual({ status: 'retained', reason: 'interrupted' });
    expect(store.getState().reviewResumingBySession.s).toBeUndefined();
  });
  it('a known foreign project or a missing review source cannot dispatch an ordinary redo', async () => {
    const store = fixture();
    rememberSessionProject('s', '/foreign');
    expect(await store.getState().reviewRedo('方向', 's')).toEqual({
      status: 'retained',
      reason: 'scope-changed',
    });
    rememberSessionProject('s', '/p');
    store.getState().clearPausedReviewFor('s');
    expect(await store.getState().reviewRedo('方向', 's')).toEqual({
      status: 'retained',
      reason: 'unavailable',
    });
    expect(api.resumeChapterChain).not.toHaveBeenCalled();
  });

  it('path normalization does not mistake the same Windows project for a switch', async () => {
    const store = fixture();
    store.setState({ currentProject: { path: 'C:/Novel' } });
    store.getState().setPausedReview('s', review);
    const pending = deferred<RunChapterChainSummary>();
    api.resumeChapterChain.mockReturnValue(pending.promise);
    const result = store.getState().reviewRedo('方向', 's');
    store.setState({ currentProject: { path: 'c:\\novel\\' } });
    pending.resolve({ status: 'completed', errors: [] });
    expect(await result).toEqual({ status: 'consumed' });
  });
});

describe('resume uses the displayed native locator only', () => {
  it.each(['continue', 'accept', 'redo', 'abort'] as const)(
    '%s forwards the exact shown run, never a latest assignment',
    async (action) => {
      const store = fixture({
        ...review,
        researchSuspension: undefined,
        resumeOptions: ['continue', 'redo', 'abort'],
      });
      api.resumeChapterChain.mockResolvedValue({
        status: action === 'abort' ? 'aborted' : 'completed',
        errors: [],
      });
      if (action === 'redo') await store.getState().reviewRedo('方向', 's');
      else if (action === 'accept') await store.getState().reviewAcceptFinal(undefined, 's');
      else if (action === 'abort') await store.getState().reviewAbort('s');
      else await store.getState().reviewContinue('s');
      expect(api.resumeChapterChain).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 's', expectedRunId: 'run-shown', action }),
      );
    },
  );
  it('unknown old-card identity is omitted rather than inferred', async () => {
    const store = fixture({ ...review, chainRunId: undefined });
    api.resumeChapterChain.mockResolvedValue({ status: 'error', errors: [] });
    await store.getState().reviewRedo('方向', 's');
    expect(api.resumeChapterChain.mock.calls[0][0]).not.toHaveProperty('expectedRunId');
  });
  it('a cold committed pause and a new summary preserve their own actual run IDs', () => {
    const projected = projectResearchReviewHistory(
      [
        {
          id: 'tool',
          nativeEntryId: 'entry',
          role: 'tool',
          content: '',
          createdAt: 100,
          toolResults: [
            {
              toolName: 'write_chapter',
              output: '',
              metadata: {
                ...review,
                chainRunId: 'run-cold',
                summary: { runId: 'run-cold', status: 'paused' },
              },
            },
          ],
        },
      ],
      { runId: 'run-cold', status: 'paused', updatedAt: 99 },
    );
    expect(projected?.chainRunId).toBe('run-cold');
    expect(metadataFromPausedSummary({ runId: 'run-next', pausedStage: 'brief' }).chainRunId).toBe(
      'run-next',
    );
    expect(metadataFromPausedSummary({ pausedStage: 'brief' })).not.toHaveProperty('chainRunId');
  });
});

const readerFinding: EscalateFindingsEntry = {
  source: 'reader-audit',
  runId: 'run-reader-card',
  at: 1,
  items: [{ severity: 'block', quote: '正文证据', location: '第二段', explanation: '已披露冲突' }],
};
const planFinding: EscalateFindingsEntry = {
  source: 'plan-review',
  runId: 'run-plan-card',
  at: 1,
  items: [
    {
      severity: 'hard',
      dimension: 'info-gap-control',
      grounding: 'brief.scenes[0]',
      note: '任务卡冲突',
    },
  ],
};
function findingsFixture(entry: EscalateFindingsEntry) {
  const store = fixture();
  store.getState().clearPausedReviewFor('s');
  store.setState({ escalateFindingsBySession: { s: entry } });
  return store;
}
async function dispatchFinding(
  store: ReturnType<typeof fixture>,
  action: 'continue' | 'accept' | 'redo' | 'abort',
  source?: EscalateFindingsEntry,
) {
  if (action === 'continue') return store.getState().reviewContinue('s', source);
  if (action === 'accept')
    return store.getState().reviewAcceptFinal(undefined, 's', '作者裁决', source);
  if (action === 'abort') return store.getState().reviewAbort('s', source);
  return store.getState().reviewRedo('作者裁决', 's', source);
}
describe('escalate resume is bound to the actual displayed finding source', () => {
  it.each(['continue', 'accept', 'redo', 'abort'] as const)(
    '%s forwards the current reader card exact run ID',
    async (action) => {
      const store = findingsFixture(readerFinding);
      api.resumeChapterChain.mockResolvedValue({
        status: action === 'abort' ? 'aborted' : 'completed',
        errors: [],
      });
      await dispatchFinding(store, action, readerFinding);
      expect(api.resumeChapterChain).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          action,
          expectedRunId: 'run-reader-card',
          sessionId: 's',
          projectPath: '/p',
        }),
      );
    },
  );
  it.each(['continue', 'redo', 'abort'] as const)(
    '%s forwards the plan card locator without final adoption',
    async (action) => {
      const store = findingsFixture(planFinding);
      api.resumeChapterChain.mockResolvedValue({
        status: action === 'abort' ? 'aborted' : 'completed',
        errors: [],
      });
      await dispatchFinding(store, action, planFinding);
      expect(api.resumeChapterChain).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ action, expectedRunId: 'run-plan-card' }),
      );
      expect(api.resumeChapterChain.mock.calls[0][0]).not.toHaveProperty('editedDraft');
    },
  );
  it('a plan source cannot invoke final accept even programmatically', async () => {
    const store = findingsFixture(planFinding);
    await dispatchFinding(store, 'accept', planFinding);
    expect(api.resumeChapterChain).not.toHaveBeenCalled();
    expect(store.getState().escalateFindingsBySession.s).toBe(planFinding);
  });
  it.each(['continue', 'accept', 'redo', 'abort'] as const)(
    '%s refuses unknown, absent, or replaced finding locators without guessing another source',
    async (action) => {
      for (const source of [
        undefined,
        { ...readerFinding, runId: undefined },
        { ...readerFinding, runId: ' ' },
        { ...readerFinding },
      ]) {
        const current = source?.runId?.trim() ? readerFinding : (source ?? readerFinding);
        const store = findingsFixture(current);
        await dispatchFinding(store, action, source);
        expect(api.resumeChapterChain).not.toHaveBeenCalled();
        expect(store.getState().escalateFindingsBySession.s).toBe(current);
        expect(store.getState().reviewResumingBySession.s).toBeUndefined();
      }
    },
  );
  it('a stale reader card cannot silently resume a current chapter checkpoint', async () => {
    const store = fixture();
    store.setState({ escalateFindingsBySession: { s: readerFinding } });
    expect(await store.getState().reviewRedo('意见', 's', readerFinding)).toEqual({
      status: 'retained',
      reason: 'scope-changed',
    });
    expect(store.getState().pausedReviewBySession.s).toBe(review);
    expect(api.resumeChapterChain).not.toHaveBeenCalled();
  });
  it('a delayed completion or throw cannot consume a replacement finding source', async () => {
    const store = findingsFixture(readerFinding);
    const pending = deferred<RunChapterChainSummary>();
    api.resumeChapterChain.mockReturnValue(pending.promise);
    const result = store.getState().reviewRedo('意见', 's', readerFinding);
    store.setState({ escalateFindingsBySession: { s: planFinding } });
    pending.resolve({ status: 'completed', errors: [] });
    expect(await result).toEqual({ status: 'retained', reason: 'scope-changed' });
    expect(store.getState().escalateFindingsBySession.s).toBe(planFinding);
    api.resumeChapterChain.mockImplementation(async () => {
      store.setState({ escalateFindingsBySession: { s: readerFinding } });
      throw new Error('old source transport failure');
    });
    expect(await store.getState().reviewRedo('意见', 's', planFinding)).toEqual({
      status: 'retained',
      reason: 'scope-changed',
    });
    expect(store.getState().escalateFindingsBySession.s).toBe(readerFinding);
  });
});

describe('legacy stub compatibility is distinct from a displayed review decision', () => {
  it.each(['continue', 'abort'] as const)(
    'a genuine empty stub keeps its existing %s call without inventing a run locator',
    async (action) => {
      const store = fixture();
      store.getState().clearPausedReviewFor('s');
      api.resumeChapterChain.mockResolvedValue({
        status: action === 'abort' ? 'aborted' : 'completed',
        errors: [],
      });
      await dispatchFinding(store, action);
      expect(api.resumeChapterChain).toHaveBeenCalledExactlyOnceWith({
        projectPath: '/p',
        sessionId: 's',
        action,
      });
      expect(api.resumeChapterChain.mock.calls[0][0]).not.toHaveProperty('expectedRunId');
    },
  );
  it('research metadata cannot fall back to a stub continue or final accept', async () => {
    const store = fixture();
    await store.getState().reviewContinue('s');
    await store.getState().reviewAcceptFinal(undefined, 's');
    expect(api.resumeChapterChain).not.toHaveBeenCalled();
    expect(store.getState().pausedReviewBySession.s).toBe(review);
  });
  it('reader resume fallback preserves the actual next summary locator', async () => {
    const store = fixture();
    api.resumeChapterChain.mockResolvedValueOnce({
      status: 'paused',
      runId: 'actual-reader-next',
      escalatePause: true,
      routeDecision: { decision: 'escalate_user', reason: 'reader findings' },
      escalateFindings: readerFinding.items,
      errors: [],
    });
    expect(await store.getState().reviewRedo('作者意见', 's')).toEqual({ status: 'consumed' });
    const nextFindings = store.getState().escalateFindingsBySession.s;
    expect(nextFindings?.runId).toBe('actual-reader-next');
    expect(nextFindings?.source).toBe('reader-audit');
    expect(store.getState().pausedReviewBySession.s).toBeUndefined();
    api.resumeChapterChain.mockResolvedValueOnce({ status: 'completed', errors: [] });
    await store.getState().reviewContinue('s', nextFindings);
    expect(api.resumeChapterChain).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sessionId: 's',
        action: 'continue',
        expectedRunId: 'actual-reader-next',
      }),
    );
  });
});
