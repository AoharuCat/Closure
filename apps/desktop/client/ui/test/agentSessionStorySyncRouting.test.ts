/** Legacy story-sync envelopes are immutable history after per-patch approval retirement. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
const apiMocks = vi.hoisted(() => ({ fetchAgentSession: vi.fn() }));
vi.mock('../src/shared/api/agent', () => apiMocks);
import {
  createAgentSessionSlice,
  type AgentSessionSlice,
} from '../src/shared/store/agentSessionSlice';
import {
  handleAgentStreamEvent,
  __clearAgentEventTracks,
  rememberSessionMode,
} from '../src/shared/store/agentEvents';

type TestState = AgentSessionSlice & {
  currentProject: { path: string };
  activeChapterId: null;
  fieldMetadata: Record<string, { version: number }>;
  setPendingPatch: ReturnType<typeof vi.fn>;
  setPausedReview: ReturnType<typeof vi.fn>;
  pushPendingDiff: ReturnType<typeof vi.fn>;
  setPendingToolConfirm: ReturnType<typeof vi.fn>;
};
function fixture() {
  return create<TestState>()((...args) => ({
    ...createAgentSessionSlice(...args),
    currentProject: { path: 'I:/project-a' },
    activeChapterId: null,
    fieldMetadata: { world_setting: { version: 7 }, asset_cards: { version: 2 } },
    setPendingPatch: vi.fn(),
    setPausedReview: vi.fn(),
    pushPendingDiff: vi.fn(),
    setPendingToolConfirm: vi.fn(),
  }));
}
const envelopes = [
  {
    type: 'field_patch',
    field: 'world_setting',
    action: 'set',
    data: { premise: 'Original suggestion' },
    fieldVersion: 8,
  },
  { type: 'field_patch', field: 'asset_cards', action: 'set', data: [], fieldVersion: 3 },
];
beforeEach(__clearAgentEventTracks);

describe('story-sync legacy output remains readable without renderer application', () => {
  it.each([
    {
      type: 'field_patch',
      field: 'chapter_candidate',
      action: 'set',
      data: { chapterId: 'ch7', candidate: { content: 'Original chapter' } },
      storySyncPatches: envelopes,
    },
    { storySyncPatches: envelopes },
    { storySyncPatches: [{ type: 'field_patch', field: 'asset_cards', action: 'set', data: [] }] },
    { storySyncPatches: [{ type: 'field_patch', field: 42, data: {} }, ...envelopes] },
  ])(
    'preserves the complete original payload without synthesizing field versions: %j',
    (metadata) => {
      const store = fixture();
      store.setState({ agentSessionId: 'sess-1' });
      rememberSessionMode('sess-1', 'suggest');
      const result = {
        toolCallId: 'c1',
        toolName: 'write_chapter',
        output: 'Original tool result',
        metadata,
      };
      const original = JSON.stringify(result);
      handleAgentStreamEvent(store, {
        type: 'tool',
        sessionId: 'sess-1',
        projectPath: 'I:/project-a',
        data: { id: 't1', results: [result] },
      });
      expect(store.getState().setPendingPatch).not.toHaveBeenCalled();
      expect(store.getState().setPausedReview).not.toHaveBeenCalled();
      expect(store.getState().pushPendingDiff).not.toHaveBeenCalled();
      expect(store.getState().agentMessages[0]?.toolResults?.[0]).toBe(result);
      expect(JSON.stringify(result)).toBe(original);
      expect(store.getState().fieldMetadata).toEqual({
        world_setting: { version: 7 },
        asset_cards: { version: 2 },
      });
    },
  );

  it('retains readonly output under the same factual contract', () => {
    const store = fixture();
    store.setState({ agentSessionId: 'sess-1' });
    rememberSessionMode('sess-1', 'readonly');
    const metadata = { storySyncPatches: envelopes };
    handleAgentStreamEvent(store, {
      type: 'tool',
      sessionId: 'sess-1',
      projectPath: 'I:/project-a',
      data: {
        id: 't1',
        results: [{ toolName: 'write_chapter', output: 'Unapplied original', metadata }],
      },
    });
    expect(store.getState().setPendingPatch).not.toHaveBeenCalled();
    expect(store.getState().agentMessages[0]?.toolResults?.[0]?.metadata).toBe(metadata);
  });
});
