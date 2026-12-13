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

describe('Story 2.6 CR-B01 - story_decisions_update envelope 捕获（suggest 档主路径）', () => {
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

  it('keeps complete story-decision evidence without creating a pending approval', async () => {
    const sending = useAppStore.getState().sendAgentMessage('把女主背叛线登记为 open 决策');
    await waitFor(() => expect(useAppStore.getState().agentSessionId).not.toBeNull());

    await act(async () => {
      emitStreamEvent?.({
        type: 'tool',
        data: {
          id: 'tool-msg-sd-1',
          results: [
            {
              toolCallId: 'call_sd_1',
              toolName: 'story_decisions_update',
              output: '创作决策登记已准备（register d1）。等待你在工作台 patch 面板审阅后落盘。',
              metadata: {
                type: 'field_patch',
                field: 'story_decisions',
                action: 'set',
                data: {
                  actions: [
                    {
                      op: 'register',
                      decision: {
                        id: 'd1',
                        summary: '女主真背叛',
                        reason: '妹妹被挟持',
                        risk: '铺垫不足弃书',
                        status: 'open',
                        source: 'user',
                      },
                    },
                  ],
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
