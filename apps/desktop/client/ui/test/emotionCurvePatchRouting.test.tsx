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

describe('Story 5.2 - write_chapter emotionCurvePatch metadata 路由（non-auto）', () => {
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

  it('retains the entire historical emotion curve without staging or applying it', async () => {
    const sending = useAppStore.getState().sendAgentMessage('请写第 1 章');
    await waitFor(() => expect(useAppStore.getState().agentSessionId).not.toBeNull());

    await act(async () => {
      emitStreamEvent?.({
        type: 'tool',
        data: {
          id: 'tool-msg-em-1',
          results: [
            {
              toolCallId: 'call_em_1',
              toolName: 'write_chapter',
              output: '已生成情绪目标弧--等待你审阅后落盘。',
              metadata: {
                type: 'chapter_review',
                stage: 'draft',
                chapterId: 'ch_001',
                draftContent: '第一章草稿正文…',
                resumeOptions: ['continue', 'redo', 'abort'],
                emotionCurvePatch: {
                  type: 'field_patch',
                  field: 'emotion_curve',
                  action: 'set',
                  data: {
                    unit: 'scene',
                    points: [
                      {
                        refId: 'sc_1',
                        sceneMood: '压抑',
                        characters: [
                          { characterId: 'char_main', emotion: '恐惧', emotionEnd: '决心' },
                        ],
                      },
                    ],
                    emotional_promises: [],
                    catharsis_points: [],
                  },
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

  it('a result without an emotion patch never invents one', async () => {
    const sending = useAppStore.getState().sendAgentMessage('请写第 1 章');
    await waitFor(() => expect(useAppStore.getState().agentSessionId).not.toBeNull());

    await act(async () => {
      emitStreamEvent?.({
        type: 'tool',
        data: {
          id: 'tool-msg-em-2',
          results: [
            {
              toolCallId: 'call_em_2',
              toolName: 'write_chapter',
              output: '完成。',
              metadata: {
                type: 'chapter_review',
                stage: 'draft',
                chapterId: 'ch_001',
                draftContent: '草稿…',
                resumeOptions: ['continue', 'redo', 'abort'],
                // 无 emotionCurvePatch（auto mode Director 已持久化 / 无 Director emotion 产出）。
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
