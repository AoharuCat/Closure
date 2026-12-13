/** Retired envelopes remain exact readable tool history; they do not stage approvals or mutate formal fields. */
import { act, cleanup, render, waitFor } from '@testing-library/react';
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
import { WRITE_TOOLS } from '../src/shared/store/agentDiffSlice';
import { AgentMessageItem } from '../src/features/agent-panel/AgentMessageItem';
import type { AgentStreamEvent } from '../src/shared/api/agent';
import type { AgentMessage } from '../src/shared/store/agentSlice';

describe('Story 8.6 B01 - 冷启动写工具 envelope 捕获（suggest 档主路径）', () => {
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

  it('leader 调 creative_brief_update（field_patch field=creative_brief）-> exact tool history without approval', async () => {
    const sending = useAppStore.getState().sendAgentMessage('我想写一个关于审判日的故事');
    await waitFor(() => expect(useAppStore.getState().agentSessionId).not.toBeNull());

    await act(async () => {
      emitStreamEvent?.({
        type: 'tool',
        data: {
          id: 'tool-msg-cb-1',
          results: [
            {
              toolCallId: 'call_cb_1',
              toolName: 'creative_brief_update',
              output:
                'Creative-brief update prepared (raw_requirement, genre). Awaiting user review.',
              metadata: {
                type: 'field_patch',
                field: 'creative_brief',
                action: 'set',
                data: {
                  rawRequirement: '我想写一个关于审判日的故事：末法时代最后一场审判。',
                  genre: '奇幻',
                  theme: '审判与救赎',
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

  it('leader 调 creative_preferences_update（field_patch field=creative_preferences）-> exact tool history without approval', async () => {
    const sending = useAppStore.getState().sendAgentMessage('我习惯先写大纲骨架');
    await waitFor(() => expect(useAppStore.getState().agentSessionId).not.toBeNull());

    await act(async () => {
      emitStreamEvent?.({
        type: 'tool',
        data: {
          id: 'tool-msg-cp-1',
          results: [
            {
              toolCallId: 'call_cp_1',
              toolName: 'creative_preferences_update',
              output: 'Creative-preferences update prepared (outline_depth). Awaiting user review.',
              metadata: {
                type: 'field_patch',
                field: 'creative_preferences',
                action: 'set',
                data: {
                  outline_depth: 'skeleton',
                  arc_timing: 'as_you_go',
                  note: '先骨架后 flesh，边写边排弧',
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

describe('WRITE_TOOLS 集合断言（B01 三处同步 #3）', () => {
  it('creative_brief_update / creative_preferences_update 在集合中；author_profile_update 不在（专用分流）', () => {
    expect(WRITE_TOOLS).toContain('creative_brief_update');
    expect(WRITE_TOOLS).toContain('creative_preferences_update');
    // author_profile_patch 走 AgentMessageItem 专用分流（mirror setting_md_update 的
    // setting_md_patch 先例位——但 setting_md_update 因 autoApply 档 field_patch 需求在
    // WRITE_TOOLS，author_profile_update 无 field_patch 形态，不进）。
    expect(WRITE_TOOLS).not.toContain('author_profile_update');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// CR-003（8.6 BMad CR HIGH）：AgentMessageItem 渲染路由——两工具 autoApply 直落结果（非
// envelope）不落 WRITE_TOOLS fallthrough 渲染 DiffCard 误导壳（mirror setting_md 非 envelope
// 分支理由：无 pending diff 可匹配 →「已处理」壳）；field_patch envelope 照旧走 DiffCard。
// ─────────────────────────────────────────────────────────────────────────────

describe('CR-003 — autoApply 直落结果不进 DiffCard（AgentMessageItem 渲染路由）', () => {
  function toolMessage(id: string, results: Array<Record<string, unknown>>): AgentMessage {
    return {
      id,
      role: 'tool',
      content: '',
      toolResults: results as AgentMessage['toolResults'],
      createdAt: Date.now(),
    };
  }

  beforeEach(() => {
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      activeSessionRunning: false,
      agentRunStates: {},
      agentMode: 'suggest',
      pendingDiffsBySession: {},
      agentMessages: [],
      currentProject: { projectId: 'p1', name: 'P', path: '/proj', type: 'novel' },
    } as any);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('autoApply 直落结果（metadata {ok, applied}，非 field_patch）→ 步骤卡（agent-tool-card），无 DiffCard 误导壳', () => {
    for (const toolName of ['creative_brief_update', 'creative_preferences_update']) {
      const msg = toolMessage(`m-${toolName}`, [
        {
          toolCallId: `call-${toolName}`,
          toolName,
          output: '创作简报已直接生效（本次更新字段：genre）。',
          metadata: { ok: true, applied: true, updatedFields: ['genre'] },
        },
      ]);
      const { container } = render(<AgentMessageItem message={msg} />);
      // 无 pending diff 可匹配——DiffCard 的「已处理」壳不得出现（误导）。
      expect(container.querySelector('.agent-diff-card')).toBeNull();
      // 落普通步骤卡（output 摘要默认折叠在卡内展开钮后——呈现位断言即可，mirror setting_md_update
      // 非 envelope 分支）。
      expect(container.querySelector('.agent-tool-card')).toBeTruthy();
    }
  });

  it('field_patch envelope keeps a factual tool card without a DiffCard', () => {
    const msg = toolMessage('m-envelope', [
      {
        toolCallId: 'call-env',
        toolName: 'creative_brief_update',
        output: '创作简报更新已备好——默认会先呈现给作者。',
        metadata: {
          type: 'field_patch',
          field: 'creative_brief',
          action: 'set',
          data: { rawRequirement: '末法时代最后一场审判' },
        },
      },
    ]);
    const { container } = render(<AgentMessageItem message={msg} />);
    // envelope 是人审 patch——DiffCard 呈现位保留（CR-003 只拦「非 field_patch 结果」）。
    expect(container.querySelector('.agent-diff-card')).toBeNull();
    expect(container.querySelector('.agent-tool-card')).toBeTruthy();
  });

  it('autoApply 失败无 metadata 的结果同样不进 DiffCard（步骤卡）', () => {
    const msg = toolMessage('m-fail', [
      {
        toolCallId: 'call-fail',
        toolName: 'creative_preferences_update',
        output:
          'Creative-preferences auto-apply failed: locked. Updates were validated but nothing was persisted.',
      },
    ]);
    const { container } = render(<AgentMessageItem message={msg} />);
    expect(container.querySelector('.agent-diff-card')).toBeNull();
    expect(container.querySelector('.agent-tool-card')).toBeTruthy();
  });
});
