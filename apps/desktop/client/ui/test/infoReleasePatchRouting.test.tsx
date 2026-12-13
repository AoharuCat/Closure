/** Retired envelopes remain exact readable tool history; they do not stage approvals or mutate formal fields. */
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';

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

import { AgentMessageItem } from '../src/features/agent-panel/AgentMessageItem';
import { useAppStore } from '../src/shared/store/appStore';
import { handleAgentStreamEvent, __clearAgentEventTracks } from '../src/shared/store/agentEvents';
import type { AgentStreamEvent } from '../src/shared/api/agent';

describe('Story 6.3 CR-6a - write_chapter infoReleasePatch metadata 路由', () => {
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
      reviewResumingBySession: {},
      resolvedLocale: 'zh-CN',
    } as any);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('retains the entire information-release payload without staging or applying it', async () => {
    const sending = useAppStore.getState().sendAgentMessage('请写第 1 章');
    await waitFor(() => expect(useAppStore.getState().agentSessionId).not.toBeNull());

    await act(async () => {
      emitStreamEvent?.({
        type: 'tool',
        data: {
          id: 'tool-msg-ir-1',
          results: [
            {
              toolCallId: 'call_ir_1',
              toolName: 'write_chapter',
              output: '已生成信息释放计划--等待你审阅后落盘。',
              metadata: {
                type: 'chapter_review',
                stage: 'draft',
                chapterId: 'ch_001',
                draftContent: '第一章草稿正文…',
                resumeOptions: ['continue', 'redo', 'abort'],
                infoReleasePatch: {
                  type: 'field_patch',
                  field: 'info_release_map',
                  action: 'set',
                  data: {
                    entries: [
                      {
                        id: 'ir_e1',
                        sceneRef: 'sc_1',
                        episodeId: 'ep1',
                        reveal: ['国王真意'],
                        withhold: ['暗杀计划'],
                        directive: {
                          mode: 'sustain_unknown',
                          actions: ['withhold'],
                          forbiddenMoves: ['不可透露暗杀者身份'],
                        },
                      },
                    ],
                    version: 3,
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

  it('keeps chapter and nested information-release metadata together as history', async () => {
    const sending = useAppStore.getState().sendAgentMessage('请写第 1 章');
    await waitFor(() => expect(useAppStore.getState().agentSessionId).not.toBeNull());

    await act(async () => {
      emitStreamEvent?.({
        type: 'tool',
        data: {
          id: 'tool-msg-ir-2',
          results: [
            {
              toolCallId: 'call_ir_2',
              toolName: 'write_chapter',
              output: '草稿暂停 + 信息释放计划待审。',
              metadata: {
                type: 'chapter_review',
                stage: 'draft',
                chapterId: 'ch_001',
                draftContent: '草稿…',
                resumeOptions: ['continue', 'redo', 'abort'],
                infoReleasePatch: {
                  type: 'field_patch',
                  field: 'info_release_map',
                  action: 'set',
                  data: { entries: [{ id: 'ir_e1', sceneRef: 'sc_1' }], version: 1 },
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

  it('a proposed version does not increment the current field metadata', async () => {
    useAppStore.setState({
      fieldMetadata: {
        info_release_map: {
          version: 5,
          source: 'user',
          locked: false,
          dependsOn: [],
          stale: false,
        },
      } as any,
    });
    const sending = useAppStore.getState().sendAgentMessage('请写第 1 章');
    await waitFor(() => expect(useAppStore.getState().agentSessionId).not.toBeNull());

    await act(async () => {
      emitStreamEvent?.({
        type: 'tool',
        data: {
          id: 'tool-msg-ir-3',
          results: [
            {
              toolCallId: 'call_ir_3',
              toolName: 'write_chapter',
              output: '信息释放计划待审。',
              metadata: {
                type: 'chapter_review',
                stage: 'draft',
                resumeOptions: ['continue', 'redo', 'abort'],
                infoReleasePatch: {
                  type: 'field_patch',
                  field: 'info_release_map',
                  action: 'set',
                  data: { entries: [], version: 6 },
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

  it('a result without an information-release patch never invents one', async () => {
    const sending = useAppStore.getState().sendAgentMessage('请写第 1 章');
    await waitFor(() => expect(useAppStore.getState().agentSessionId).not.toBeNull());

    await act(async () => {
      emitStreamEvent?.({
        type: 'tool',
        data: {
          id: 'tool-msg-ir-4',
          results: [
            {
              toolCallId: 'call_ir_4',
              toolName: 'write_chapter',
              output: 'status: completed',
              metadata: {
                type: 'chapter_review',
                stage: 'draft',
                resumeOptions: ['continue', 'redo', 'abort'],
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

  it('the real tool card exposes exact historical information-release data without approval controls', async () => {
    useAppStore.setState({ agentSessionId: 'session-1' } as any);
    const sending = useAppStore.getState().sendAgentMessage('请写第 1 章');
    await waitFor(() => expect(useAppStore.getState().agentSessionId).not.toBeNull());

    await act(async () => {
      emitStreamEvent?.({
        type: 'tool',
        data: {
          id: 'tool-msg-ir-5',
          results: [
            {
              toolCallId: 'call_ir_5',
              toolName: 'write_chapter',
              output: '信息释放计划待审。',
              metadata: {
                type: 'chapter_review',
                stage: 'draft',
                resumeOptions: ['continue', 'redo', 'abort'],
                infoReleasePatch: {
                  type: 'field_patch',
                  field: 'info_release_map',
                  action: 'set',
                  data: { entries: [{ id: 'ir_e1', sceneRef: 'sc_1' }], version: 1 },
                },
              },
            },
          ],
        },
      });
      await Promise.resolve();
    });
    await sending;

    const retained = assertRetainedTool();
    const { container } = render(<AgentMessageItem message={retained} />);
    expect(container.querySelector('.agent-diff-card')).toBeNull();
    expect(screen.queryByRole('button', { name: /继续写|改稿重跑|放弃|Apply|Reject/ })).toBeNull();
    const header = container.querySelector<HTMLButtonElement>('.agent-tool-card-header');
    expect(header).not.toBeNull();
    fireEvent.click(header!);
    expect(container.querySelector('.agent-tool-card-output')?.textContent).toBe(
      retained.toolResults?.[0]?.output,
    );
    const historyTrigger = container.querySelector<HTMLButtonElement>('.wb-collapsible-trigger');
    expect(historyTrigger).not.toBeNull();
    fireEvent.click(historyTrigger!);
    expect(container.querySelector('.wb-collapsible-body pre')?.textContent).toBe(
      JSON.stringify(retained.toolResults?.[0]?.metadata, null, 2),
    );
  });
});
