/** Retired envelopes remain exact readable tool history; they do not stage approvals or mutate formal fields. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  createAgentSession: vi.fn(async () => ({ id: 'session-1', messages: [] })),
  fetchAgentSession: vi.fn(),
  setAgentSessionMode: vi.fn(async () => ({ ok: true })),
  setAgentSessionBehaviorMode: vi.fn(async () => ({ ok: true })),
  deleteAgentSession: vi.fn(async (id: string) => ({ ok: true, deleted: [id] })),
  listAgentSessions: vi.fn(async () => []),
  streamAgentMessage: vi.fn(async () => ({ status: 'completed' })),
}));

vi.mock('../src/shared/api/agent', () => apiMocks);

import type { AgentStreamEvent } from '../src/shared/api/agent';
import { WRITE_TOOLS } from '../src/shared/store/agentDiffSlice';
import { __clearAgentEventTracks, handleAgentStreamEvent } from '../src/shared/store/agentEvents';
import { useAppStore } from '../src/shared/store/appStore';

interface RetiredEnvelopeCase {
  name: string;
  id: string;
  prompt: string;
  agentMode?: 'suggest' | 'readonly';
  initialPausedReview?: Record<string, unknown>;
  initialFieldMetadata?: Record<string, unknown>;
  results: Array<Record<string, unknown>>;
}

const patchCase = (
  toolName: string,
  field: string,
  data: unknown,
  id: string,
): RetiredEnvelopeCase => ({
  name: `${toolName} (${field})`,
  id,
  prompt: `test ${toolName}`,
  results: [
    {
      toolCallId: `call_${id}`,
      toolName,
      output: `${toolName} prepared.`,
      metadata: { type: 'field_patch', field, action: 'set', data },
    },
  ],
});

const reviewCase = (
  name: string,
  id: string,
  extraMeta: Record<string, unknown>,
  opts: Partial<
    Pick<RetiredEnvelopeCase, 'agentMode' | 'initialPausedReview' | 'initialFieldMetadata'>
  > = {},
): RetiredEnvelopeCase => ({
  name,
  id,
  prompt: 'write chapter 1',
  ...opts,
  results: [
    {
      toolCallId: `call_${id}`,
      toolName: 'write_chapter',
      output: 'paused at draft checkpoint',
      metadata: {
        type: 'chapter_review',
        stage: 'draft',
        chapterId: 'ch_001',
        resumeOptions: ['continue', 'redo', 'abort'],
        ...extraMeta,
      },
    },
  ],
});

const STALE_REVIEW = {
  type: 'chapter_review',
  stage: 'draft',
  chapterId: 'ch_OLD',
  draftContent: 'previous draft',
  resumeOptions: ['continue', 'redo', 'abort'],
};

const RETIRED_CASES: RetiredEnvelopeCase[] = [
  patchCase(
    'arc_ledger_update',
    'arc_registry',
    {
      beats: [{ id: 'phase-1::ep2::close', episodeId: 'ep2', arcRef: 'phase-1', action: 'close' }],
      version: 0,
      updatedBy: 'agent',
    },
    'arc-1',
  ),
  patchCase(
    'growth_curve_update',
    'growth_curve',
    [{ character_id: 'char-lin', start_state: 'guarded', desire: 'find truth' }],
    'gc-1',
  ),
  patchCase(
    'pacing_curve_update',
    'pacing_curve',
    { unit: 'episode', points: [{ refId: 'ep-3', intensity: 9 }], risks: [] },
    'pc-1',
  ),
  patchCase(
    'episode_outlines_update',
    'episode_outlines',
    [{ id: 'ep-10', index: 10, title: 'Trial', phase_ref: 'phase-1', status: 'planned' }],
    'eo-1',
  ),
  patchCase(
    'emotion_curve_update',
    'emotion_curve',
    { unit: 'scene', points: [{ refId: 'scene-1', sceneMood: 'tense', characters: [] }] },
    'ec-1',
  ),
  patchCase(
    'creative_brief_update',
    'creative_brief',
    { rawRequirement: 'Last trial', genre: 'fantasy', theme: 'redemption' },
    'cb-1',
  ),
  patchCase(
    'creative_preferences_update',
    'creative_preferences',
    { outline_depth: 'skeleton', arc_timing: 'as_you_go' },
    'cp-1',
  ),
  patchCase(
    'story_decisions_update',
    'story_decisions',
    { actions: [{ op: 'register', decision: { id: 'd1', summary: 'betrayal', status: 'open' } }] },
    'sd-1',
  ),
  reviewCase(
    'chapter_review draft preserves stale pausedReview',
    'cr-1',
    { draftContent: 'chapter 1 draft' },
    { initialPausedReview: { 'session-1': STALE_REVIEW } },
  ),
  reviewCase(
    'chapter_review researchSuspension in readonly mode',
    'cr-susp',
    {
      researchSuspension: { kind: 'research_contradiction', rounds: 1, evidence: {} },
      resumeOptions: ['redo', 'abort'],
    },
    { agentMode: 'readonly' },
  ),
  reviewCase('write_chapter nested emotionCurvePatch', 'em-1', {
    emotionCurvePatch: {
      type: 'field_patch',
      field: 'emotion_curve',
      action: 'set',
      data: { unit: 'scene', points: [{ refId: 'sc_1', sceneMood: 'tense', characters: [] }] },
    },
  }),
  reviewCase(
    'write_chapter nested infoReleasePatch preserves fieldMetadata version',
    'ir-1',
    {
      infoReleasePatch: {
        type: 'field_patch',
        field: 'info_release_map',
        action: 'set',
        data: { entries: [{ id: 'ir_e1', sceneRef: 'sc_1' }], version: 6 },
      },
    },
    {
      initialFieldMetadata: {
        info_release_map: {
          version: 5,
          source: 'user',
          locked: false,
          dependsOn: [],
          stale: false,
        },
      },
    },
  ),
];

describe('retired envelopes remain exact readable history without staging or mutation', () => {
  beforeEach(() => {
    __clearAgentEventTracks();
    apiMocks.streamAgentMessage.mockReset().mockResolvedValue({ status: 'completed' });
    apiMocks.createAgentSession.mockReset().mockResolvedValue({ id: 'session-1', messages: [] });
    const g = globalThis as Record<string, unknown>;
    g.window = g.window ?? {};
    (g.window as Record<string, unknown>).closureDesktop = { agent: { abortAgentRun: vi.fn() } };
    useAppStore.setState({
      currentProject: { projectId: 'p1', name: 'P', path: '/proj', type: 'novel' },
      agentSessionId: null,
      agentMessages: [],
      activeSessionRunning: false,
      agentRunStates: {},
      agentError: null,
      agentMode: 'suggest',
      pendingPatchBySession: {},
      fieldMetadata: {},
      pausedReviewBySession: {},
      reviewResuming: false,
      reviewResumingBySession: {},
      resolvedLocale: 'zh-CN',
    } as never);
  });

  afterEach(() => vi.restoreAllMocks());

  it.each(RETIRED_CASES)('$name', async (tc) => {
    if (tc.agentMode || tc.initialPausedReview || tc.initialFieldMetadata) {
      useAppStore.setState({
        ...(tc.agentMode ? { agentMode: tc.agentMode } : {}),
        ...(tc.initialPausedReview ? { pausedReviewBySession: tc.initialPausedReview } : {}),
        ...(tc.initialFieldMetadata ? { fieldMetadata: tc.initialFieldMetadata } : {}),
      } as never);
    }
    const sending = useAppStore.getState().sendAgentMessage(tc.prompt);
    await vi.waitFor(() => expect(useAppStore.getState().agentSessionId).not.toBeNull());
    const expectedResults = structuredClone(tc.results);
    const before = useAppStore.getState();
    const event: AgentStreamEvent = { type: 'tool', data: { id: tc.id, results: tc.results } };
    handleAgentStreamEvent(useAppStore, {
      ...event,
      sessionId: before.agentSessionId ?? '',
      projectPath: before.currentProject?.path,
    });
    await sending;
    const current = useAppStore.getState();
    const sid = current.agentSessionId ?? '';
    expect(current.agentMessages.find((m) => m.id === tc.id)?.toolResults).toEqual(expectedResults);
    expect(current.pendingPatchBySession[sid]).toBe(before.pendingPatchBySession[sid]);
    expect(current.pausedReviewBySession[sid]).toBe(before.pausedReviewBySession[sid]);
    expect(current.creativeFields).toBe(before.creativeFields);
    expect(current.fieldMetadata).toBe(before.fieldMetadata);
  });

  it('keeps cold-start WRITE_TOOLS membership invariant', () => {
    expect(WRITE_TOOLS).toContain('creative_brief_update');
    expect(WRITE_TOOLS).toContain('creative_preferences_update');
    expect(WRITE_TOOLS).not.toContain('author_profile_update');
  });
});
