/** History and legacy tool envelopes once revived executable approval slots on session selection. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'zustand/vanilla';
const api = vi.hoisted(() => ({
  fetchAgentSession: vi.fn(),
  abortAgentRun: vi.fn(async () => true),
}));
vi.mock('../src/shared/api/agent', () => api);
import {
  createAgentSessionSlice,
  nativeForkTarget,
  type AgentSessionSlice,
} from '../src/shared/store/agentSessionSlice';
import {
  __clearAgentEventTracks,
  handleAgentStreamEvent,
  rememberSessionMode,
  type AgentDispatchState,
} from '../src/shared/store/agentEvents';
import type { AgentMessage } from '../src/shared/api/agent';
import { __clearAgentStreamBuffers } from '../src/shared/store/agentStreamBuffer';
import { useToastStore } from '../src/shared/store/toastStore';

const projectPath = 'C:/fixture/retired-review-project';
const sessionId = 'review-session';
const message: AgentMessage = {
  id: 'a1',
  nativeEntryId: 'native-a1',
  role: 'assistant',
  content: 'Original answer',
  createdAt: 1,
};
function fixture() {
  return createStore<
    AgentSessionSlice &
      AgentDispatchState & {
        currentProject: { path: string };
        activeChapterId: null;
        restoreNativeAuthorProposals: ReturnType<typeof vi.fn>;
        pendingDiffsBySession: Record<string, unknown[]>;
        pendingPatchBySession: Record<string, unknown>;
        pausedReviewBySession: Record<string, unknown>;
        pendingPassageResolveBySession: Record<string, unknown>;
        pendingQuestionsBySession: Record<
          string,
          Array<{ questionId: string; question: string; createdAt: number }>
        >;
      }
  >()((set, get, store) => ({
    ...createAgentSessionSlice(set as never, get as never, store as never),
    currentProject: { path: projectPath },
    activeChapterId: null,
    resolvedLocale: 'en-US',
    setPendingToolConfirm: vi.fn(),
    pushPendingDiff: vi.fn(),
    setPausedReview: vi.fn(),
    setPendingPatch: vi.fn(),
    clearSessionPending: vi.fn(),
    clearPausedReviewFor: vi.fn(),
    clearPendingPatchFor: vi.fn(),
    clearReviewLocalStateFor: vi.fn(),
    restoreNativeAuthorProposals: vi.fn(async () => true),
    pendingDiffsBySession: {},
    pendingPatchBySession: {},
    pausedReviewBySession: {},
    pendingPassageResolveBySession: {},
    pendingQuestionsBySession: {},
    fieldMetadata: {},
    upsertPendingQuestion: (sid, question) =>
      set((state) => ({
        pendingQuestionsBySession: {
          ...state.pendingQuestionsBySession,
          [sid]: [
            ...(state.pendingQuestionsBySession[sid] ?? []).filter(
              (q) => q.questionId !== question.questionId,
            ),
            question,
          ],
        },
      })),
    removePendingQuestion: (sid, id) =>
      set((state) => ({
        pendingQuestionsBySession: {
          ...state.pendingQuestionsBySession,
          [sid]: (state.pendingQuestionsBySession[sid] ?? []).filter((q) => q.questionId !== id),
        },
      })),
  }));
}
const legacyResults = [
  {
    toolName: 'outline_update',
    metadata: { type: 'field_patch', field: 'outline', action: 'set', data: { phases: [] } },
  },
  {
    toolName: 'write_chapter',
    metadata: {
      type: 'chapter_review',
      stage: 'draft',
      chapterId: 'ch1',
      draftContent: 'Unapplied chapter',
      resumeOptions: ['continue', 'abort'],
    },
  },
  {
    toolName: 'write_chapter',
    metadata: {
      findings: { source: 'plan-review', route: 'escalate', items: [] },
      infoReleasePatch: { data: { neverApplied: true } },
      storySyncPatches: [{ field: 'world_setting', data: {} }],
    },
  },
  {
    toolName: 'rewrite_passage',
    metadata: {
      type: 'passage',
      chapterId: 'ch1',
      originalText: 'duplicate',
      replacement: 'Unapplied passage',
    },
  },
  {
    toolName: 'write_file',
    metadata: { content: 'Unapplied file', fileName: 'draft.md', previousContent: 'Before' },
  },
  {
    toolName: 'asset_cards_update',
    metadata: {
      type: 'field_patch',
      field: 'asset_cards',
      data: {},
      authorProposal: { proposalId: 'old', version: 1, manifestHash: 'old-hash' },
    },
  },
].map((entry, index) => ({
  ...entry,
  toolCallId: `call-${index}`,
  output: `Original result ${index}`,
}));

beforeEach(() => {
  __clearAgentEventTracks();
  __clearAgentStreamBuffers();
  localStorage.clear();
  api.fetchAgentSession.mockReset();
  useToastStore.setState({ toasts: [] });
});

describe('renderer approval retirement', () => {
  it.each(['readonly', 'suggest', 'auto'] as const)(
    'retains factual tool results in %s without staging or changing old memory slots',
    (mode) => {
      const store = fixture();
      const oldDiffs = { [sessionId]: [{ id: 'unsaved-diff', replacement: 'Keep this text' }] };
      const oldPatches = { [sessionId]: { patches: [{ data: 'Keep this structure' }] } };
      const oldReviews = { [sessionId]: { draftContent: 'Keep this draft' } };
      const oldResolution = { [sessionId]: { candidates: ['Original passage choices'] } };
      const oldFindings = { [sessionId]: { source: 'plan-review' as const, items: [], at: 1 } };
      store.setState({
        agentSessionId: sessionId,
        pendingDiffsBySession: oldDiffs,
        pendingPatchBySession: oldPatches,
        pausedReviewBySession: oldReviews,
        pendingPassageResolveBySession: oldResolution,
        escalateFindingsBySession: oldFindings,
      });
      rememberSessionMode(sessionId, mode);
      const original = JSON.stringify(legacyResults);
      handleAgentStreamEvent(store, {
        sessionId,
        projectPath,
        type: 'tool',
        data: { id: 'tool1', results: legacyResults },
      });
      expect(store.getState().agentMessages[0]?.toolResults).toBe(legacyResults);
      expect(JSON.stringify(legacyResults)).toBe(original);
      expect(store.getState().setPausedReview).not.toHaveBeenCalled();
      expect(store.getState().setPendingPatch).not.toHaveBeenCalled();
      expect(store.getState().pushPendingDiff).not.toHaveBeenCalled();
      expect(store.getState().restoreNativeAuthorProposals).not.toHaveBeenCalled();
      expect(store.getState().pendingDiffsBySession).toBe(oldDiffs);
      expect(store.getState().pendingPatchBySession).toBe(oldPatches);
      expect(store.getState().pausedReviewBySession).toBe(oldReviews);
      expect(store.getState().pendingPassageResolveBySession).toBe(oldResolution);
      expect(store.getState().escalateFindingsBySession).toBe(oldFindings);
      expect(useToastStore.getState().toasts).toEqual([]);
    },
  );

  it.each(['current', 'unavailable', 'historical'])(
    'loads %s native checkpoint history without executable rehydration',
    async (kind) => {
      const store = fixture();
      const savedMessages: AgentMessage[] = [
        message,
        {
          id: 'tool1',
          nativeEntryId: 'native-tool1',
          role: 'tool',
          content: '',
          createdAt: 2,
          toolResults: legacyResults,
        },
      ];
      const rawSession = {
        id: sessionId,
        projectPath,
        status: 'idle',
        messages: savedMessages,
        ...(kind === 'current'
          ? {
              currentChapterReview: {
                sessionId,
                projectPath,
                runId: 'old-run',
                chapterId: 'ch1',
                at: 2,
                revision: 1,
                snapshotHash: 'old-hash',
                summary: {
                  status: 'paused',
                  runId: 'old-run',
                  draftContent: 'Raw native checkpoint',
                },
              },
            }
          : {}),
        ...(kind === 'unavailable'
          ? {
              currentChapterReview: null,
              currentChapterReviewUnavailable: { sessionId, projectPath, runId: 'old-run', at: 2 },
            }
          : {}),
        pendingQuestions: [
          { questionId: 'scope-q', question: 'May I execute for this chapter?', createdAt: 2 },
        ],
      };
      const original = JSON.stringify(rawSession);
      api.fetchAgentSession.mockResolvedValue(rawSession);
      await store.getState().switchAgentSession(sessionId);
      expect(JSON.stringify(rawSession)).toBe(original);
      expect(store.getState().agentMessages.map((entry) => entry.nativeEntryId)).toEqual([
        'native-a1',
        'native-tool1',
      ]);
      expect(store.getState().agentMessages[1]?.toolResults).toBe(legacyResults);
      expect(store.getState().setPausedReview).not.toHaveBeenCalled();
      expect(store.getState().setPendingPatch).not.toHaveBeenCalled();
      expect(store.getState().restoreNativeAuthorProposals).not.toHaveBeenCalled();
      expect(store.getState().escalateFindingsBySession).toEqual({});
      expect(store.getState().pendingQuestionsBySession[sessionId]?.[0]?.questionId).toBe(
        'scope-q',
      );
    },
  );

  it('fork availability ignores retired approval/read slots while still respecting live activity and author questions', () => {
    const store = fixture();
    store.setState({ agentSessionId: sessionId, agentMessages: [message] });
    const old = {
      pendingToolConfirmBySession: { [sessionId]: { callId: 'old' } },
      pendingPatchBySession: { [sessionId]: { patches: [] } },
      pendingDiffsBySession: { [sessionId]: [{ id: 'old' }] },
      pausedReviewBySession: { [sessionId]: { draftContent: 'old' } },
      nativeAuthorReadBySession: { [sessionId]: { status: 'error' as const } },
    };
    const state = { ...store.getState(), ...old };
    expect(nativeForkTarget(state, message).ok).toBe(true);
    expect(nativeForkTarget({ ...state, activeSessionRunning: true }, message)).toEqual({
      ok: false,
      reason: 'busy',
    });
    expect(
      nativeForkTarget(
        {
          ...state,
          agentRunStates: { [sessionId]: { sessionId, phase: 'running', updatedAt: 1 } },
        },
        message,
      ),
    ).toEqual({ ok: false, reason: 'busy' });
    expect(
      nativeForkTarget(
        { ...state, pendingQuestionsBySession: { [sessionId]: [{ questionId: 'q1' }] } },
        message,
      ),
    ).toEqual({ ok: false, reason: 'busy' });
  });

  it('keeps real author questions and passage resolution independent of approval retirement', () => {
    const store = fixture();
    const passage = {
      [sessionId]: { candidates: ['One', 'Two'], originalText: 'Duplicate quote' },
    };
    store.setState({
      agentSessionId: sessionId,
      activeSessionRunning: true,
      pendingPassageResolveBySession: passage,
    });
    handleAgentStreamEvent(store, {
      sessionId,
      projectPath,
      type: 'question_pending',
      data: {
        questionId: 'author-q',
        question: 'Which direction?',
        candidates: [{ id: 'a', label: 'A' }],
      },
    });
    expect(store.getState().pendingQuestionsBySession[sessionId]?.[0]?.questionId).toBe('author-q');
    expect(store.getState().activeSessionRunning).toBe(false);
    expect(store.getState().pendingPassageResolveBySession).toBe(passage);
    handleAgentStreamEvent(store, {
      sessionId,
      projectPath,
      type: 'question_resolved',
      data: { questionId: 'author-q', status: 'answered' },
    } as never);
    expect(store.getState().pendingQuestionsBySession[sessionId]).toEqual([]);
    expect(api.abortAgentRun).not.toHaveBeenCalled();
  });
});
