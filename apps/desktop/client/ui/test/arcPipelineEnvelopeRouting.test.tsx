/** Retired envelopes remain exact readable tool history; they do not stage approvals or mutate formal fields. */
import { act, cleanup, waitFor } from '@testing-library/react';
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

import { useAppStore } from '../src/shared/store/appStore';
import { handleAgentStreamEvent, __clearAgentEventTracks } from '../src/shared/store/agentEvents';
import type { AgentStreamEvent } from '../src/shared/api/agent';

describe('Story 8.5 B01 - arc-pipeline 三工具 envelope 捕获（suggest 档主路径）', () => {
  let expectedTool: { id: string; results: unknown[] } | undefined;
  let beforeTool: ReturnType<typeof useAppStore.getState> | undefined;
  const assertRetainedTool = () => {
    if (!expectedTool || !beforeTool) throw new Error('Expected an actual emitted tool event');
    const current = useAppStore.getState();
    const sid = current.agentSessionId ?? '';
    const retained = current.agentMessages.find((message) => message.id === expectedTool!.id);
    expect(retained?.toolResults).toEqual(expectedTool.results);
    expect(current.pendingPatchBySession[sid]).toBe(beforeTool.pendingPatchBySession[sid]);
    expect(current.pausedReviewBySession[sid]).toBe(beforeTool.pausedReviewBySession[sid]);
    expect(current.creativeFields).toBe(beforeTool.creativeFields);
    expect(current.fieldMetadata).toBe(beforeTool.fieldMetadata);
    if (!retained) throw new Error('Original tool history was lost');
    return retained;
  };
  const emitStreamEvent = (event: AgentStreamEvent): void => {
    if (event.type === 'tool') {
      expectedTool = structuredClone(event.data as { id: string; results: unknown[] });
      beforeTool = useAppStore.getState();
    }
    // dogfood T1 Stage 3：路由测试直驱全局分发器（事件带 sessionId+projectPath 进活跃分支）。
    const s = useAppStore.getState();
    handleAgentStreamEvent(useAppStore, {
      ...event,
      sessionId: s.agentSessionId ?? '',
      projectPath: s.currentProject?.path,
    });
  };

  beforeEach(() => {
    __clearAgentEventTracks();
    apiMocks.streamAgentMessage.mockReset();
    apiMocks.createAgentSession.mockReset();
    apiMocks.createAgentSession.mockResolvedValue({ id: 'session-1', messages: [] });
    apiMocks.streamAgentMessage.mockImplementation(async () => ({ status: 'completed' }));
    (globalThis as any).window = globalThis.window ?? {};
    (window as any).closureDesktop = { agent: { abortAgentRun: vi.fn() } };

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
      resolvedLocale: 'zh-CN',
    } as any);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('retains growth_curve_update output without approval staging', async () => {
    const sending = useAppStore.getState().sendAgentMessage('给林昭设计成长弧');
    await waitFor(() => expect(useAppStore.getState().agentSessionId).not.toBeNull());

    await act(async () => {
      emitStreamEvent?.({
        type: 'tool',
        data: {
          id: 'tool-msg-gc-1',
          results: [
            {
              toolCallId: 'call_gc_1',
              toolName: 'growth_curve_update',
              output:
                'Growth-curve update prepared (1 curve(s) after projection). Awaiting user review in the patch panel.',
              metadata: {
                type: 'field_patch',
                field: 'growth_curve',
                action: 'set',
                data: [
                  {
                    character_id: 'char-lin',
                    start_state: '封闭自保',
                    desire: '查清真相',
                    turning_points: [
                      { turning_point: '审判日作证', linked_episode_ids: ['ep-10'] },
                    ],
                    regressions: [],
                    linked_episode_ids: [],
                  },
                ],
              },
            },
          ],
        },
      });
      await Promise.resolve();
    });
    await sending;

    assertRetainedTool();
  });

  it('retains pacing_curve_update output without approval staging', async () => {
    const sending = useAppStore.getState().sendAgentMessage('给审判日一集标节奏强度');
    await waitFor(() => expect(useAppStore.getState().agentSessionId).not.toBeNull());

    await act(async () => {
      emitStreamEvent?.({
        type: 'tool',
        data: {
          id: 'tool-msg-pc-1',
          results: [
            {
              toolCallId: 'call_pc_1',
              toolName: 'pacing_curve_update',
              output:
                'Pacing-curve update prepared (2 point(s) after projection). Awaiting user review in the patch panel.',
              metadata: {
                type: 'field_patch',
                field: 'pacing_curve',
                action: 'set',
                data: {
                  unit: 'episode',
                  points: [
                    { refId: 'ep-3', intensity: 9 },
                    { refId: 'ep-4', intensity: 2 },
                  ],
                  risks: [],
                },
              },
            },
          ],
        },
      });
      await Promise.resolve();
    });
    await sending;

    assertRetainedTool();
  });

  it('retains episode_outlines_update output without approval staging', async () => {
    const sending = useAppStore.getState().sendAgentMessage('排第一卷的集纲');
    await waitFor(() => expect(useAppStore.getState().agentSessionId).not.toBeNull());

    await act(async () => {
      emitStreamEvent?.({
        type: 'tool',
        data: {
          id: 'tool-msg-eo-1',
          results: [
            {
              toolCallId: 'call_eo_1',
              toolName: 'episode_outlines_update',
              output:
                'Episode-outlines update prepared (1 episode(s) after projection). Awaiting user review in the patch panel.',
              metadata: {
                type: 'field_patch',
                field: 'episode_outlines',
                action: 'set',
                data: [
                  {
                    id: 'ep-10',
                    index: 10,
                    title: '审判日',
                    phase_ref: 'phase-1',
                    status: 'planned',
                  },
                ],
              },
            },
          ],
        },
      });
      await Promise.resolve();
    });
    await sending;

    assertRetainedTool();
  });

  it('retains emotion_curve_update output without approval staging', async () => {
    const sending = useAppStore.getState().sendAgentMessage('给第一场定目标情绪');
    await waitFor(() => expect(useAppStore.getState().agentSessionId).not.toBeNull());

    await act(async () => {
      emitStreamEvent?.({
        type: 'tool',
        data: {
          id: 'tool-msg-ec-1',
          results: [
            {
              toolCallId: 'call_ec_1',
              toolName: 'emotion_curve_update',
              output:
                'EmotionCurve update prepared (1 point(s) after projection). Awaiting user review in the patch panel.',
              metadata: {
                type: 'field_patch',
                field: 'emotion_curve',
                action: 'set',
                data: {
                  unit: 'scene',
                  points: [{ refId: 'scene-1', sceneMood: '压抑紧绷', characters: [] }],
                },
              },
            },
          ],
        },
      });
      await Promise.resolve();
    });
    await sending;

    assertRetainedTool();
  });
});
