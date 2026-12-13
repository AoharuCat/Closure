/** Retain exact historical cards without running backend handlers or staging approvals. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { assetCardsSchema } from '@closure/shared-contracts';
import {
  __clearAgentEventTracks,
  handleAgentStreamEvent,
  rememberSessionMode,
  rememberSessionProject,
  type AgentDispatchState,
} from '../src/shared/store/agentEvents';
import {
  createCreativeFieldsSlice,
  type CreativeFieldsSlice,
} from '../src/shared/store/creativeFieldsSlice';
import { createProjectSlice, type ProjectSlice } from '../src/shared/store/projectSlice';
import { selectWorkbenchRetainedRecords } from '../src/shared/store/workbenchRetainedRecords';

type TestState = AgentDispatchState & CreativeFieldsSlice & ProjectSlice;
const SESSION = 'asset-proposal-session';
const PROJECT = '/asset-proposal-project';
const cards = assetCardsSchema.parse(
  [1, 2, 3, 4].map((n) => ({ id: `c${n}`, type: 'character', name: `角色${n}` })),
);
const useTestStore = create<TestState>()((...args) => ({
  ...createProjectSlice(...args),
  ...createCreativeFieldsSlice(...args),
  agentSessionId: SESSION,
  agentMessages: [],
  activeSessionRunning: false,
  agentError: null,
  agentRunStates: {},
  chainRunBySession: {},
  setAgentRunState: vi.fn(),
  setPendingToolConfirm: vi.fn(),
  pushPendingDiff: vi.fn(),
  setPausedReview: vi.fn(),
}));
function emit(id: string, result: { output: string; metadata?: unknown }) {
  const entry = { ...result, toolName: 'asset_cards_update', toolCallId: id };
  handleAgentStreamEvent(useTestStore, {
    type: 'tool',
    sessionId: SESSION,
    projectPath: PROJECT,
    data: { id, results: [entry] },
  });
  return entry;
}
function legacyMemory(selected: boolean) {
  return {
    sessionId: SESSION,
    patch: {
      runId: 'retained-assets',
      createdAt: '2026-10-21T00:00:00.000Z',
      patches: [
        {
          field: 'asset_cards' as const,
          action: 'set' as const,
          data: cards,
          generatedBy: 'asset_cards_update',
          fieldVersion: 1,
        },
      ],
    },
    selections: { asset_cards: selected },
    issues: [],
  };
}
beforeEach(() => {
  __clearAgentEventTracks();
  rememberSessionMode(SESSION, 'discussion');
  rememberSessionProject(SESSION, PROJECT);
  useTestStore.setState({
    currentProject: { path: PROJECT, name: 'P', type: 'novel' },
    agentMessages: [],
    pendingPatchBySession: {},
    creativeFields: {},
    fieldMetadata: {},
  });
});

describe('retained asset-card history after approval retirement', () => {
  it.each([true, false])(
    'a refused update preserves all four historical cards and old selection=%s',
    (selected) => {
      const memory = legacyMemory(selected);
      useTestStore.setState({ pendingPatchBySession: { [SESSION]: memory } });
      const refusal = emit('update-unapplied', {
        output: '资产卡更新被拒：目标在已接纳的项目卡中不存在。整批未做改动。',
      });
      expect(useTestStore.getState().pendingPatchBySession[SESSION]).toBe(memory);
      expect(
        useTestStore.getState().pendingPatchBySession[SESSION]?.patch?.patches[0].data,
      ).toEqual(cards);
      expect(useTestStore.getState().pendingPatchBySession[SESSION]?.selections.asset_cards).toBe(
        selected,
      );
      expect(useTestStore.getState().agentMessages[0]?.toolResults).toEqual([refusal]);
      expect(useTestStore.getState().creativeFields).toEqual({});
      expect(useTestStore.getState().fieldMetadata).toEqual({});
    },
  );
  it('a complete later payload stays readable without replacing earlier renderer-only data or author deselection', () => {
    const memory = legacyMemory(false);
    useTestStore.setState({ pendingPatchBySession: { [SESSION]: memory } });
    const detailed = assetCardsSchema.parse(
      cards.map((card) => ({ ...card, details: { 身份: '调查员', 动机: '寻找失踪同伴' } })),
    );
    const result = emit('complete-four', {
      output: 'Historical complete card payload',
      metadata: { type: 'field_patch', field: 'asset_cards', action: 'set', data: detailed },
    });
    expect(useTestStore.getState().pendingPatchBySession[SESSION]).toBe(memory);
    expect(useTestStore.getState().agentMessages[0]?.toolResults).toEqual([result]);
    expect(selectWorkbenchRetainedRecords(useTestStore.getState(), PROJECT, SESSION)).toEqual([
      expect.objectContaining({
        kind: 'pending-patch',
        storage: 'renderer-memory-only',
        raw: memory,
      }),
    ]);
    expect(useTestStore.getState().creativeFields).toEqual({});
    expect(useTestStore.getState().fieldMetadata).toEqual({});
  });
  it('does not stage a fresh complete payload or treat it as formal project content', () => {
    const result = emit('new-four', {
      output: 'Original candidate',
      metadata: { type: 'field_patch', field: 'asset_cards', action: 'set', data: cards },
    });
    expect(useTestStore.getState().pendingPatchBySession).toEqual({});
    expect(useTestStore.getState().agentMessages[0]?.toolResults).toEqual([result]);
    expect(useTestStore.getState().creativeFields).toEqual({});
  });
  it('cannot disclose or deliver an old project payload into the newly selected project', () => {
    const memory = legacyMemory(false);
    useTestStore.setState({
      currentProject: { path: '/new-project', name: 'New', type: 'novel' },
      pendingPatchBySession: { [SESSION]: memory },
    });
    emit('late-old-project', {
      output: 'Old project candidate',
      metadata: { type: 'field_patch', field: 'asset_cards', action: 'set', data: cards },
    });
    expect(useTestStore.getState().agentMessages).toEqual([]);
    expect(
      selectWorkbenchRetainedRecords(useTestStore.getState(), '/new-project', SESSION),
    ).toEqual([]);
    expect(useTestStore.getState().pendingPatchBySession[SESSION]).toBe(memory);
  });
});
