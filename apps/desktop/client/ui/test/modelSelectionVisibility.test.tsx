/**
 * 9.8 创作模式 W3（design D9/§3）：模型选中事件的 store 面测试（mirror
 * modelFallbackVisibility.test.ts——「选中哪个模型」通知与回退通知同款生命周期）。
 *
 * 覆盖（implement.md W3 清单）：
 * - agentEvents 'model-selected' 分发：通知写入（keyId/modelId/sceneTag/scopeLabel）/ cap 5。
 * - bg child lane（sessionRole='child'）同路写入。
 * - 最小测试 store 守卫：modelSelectionNotices 未注册 → 不写不炸。
 * - deleteAgentSession / sendAgentMessage 清理（随会话消亡 / 新 run 重置）。
 * - appStore 装配面冒烟（slice 字段在）。
 * - AgentMessages 渲染面在组件测试（此处钉 store 面 + strip 单元渲染）。
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { cleanup, render } from '@testing-library/react';
import type { AgentStreamEvent } from '../src/shared/api/agent';

const apiMocks = vi.hoisted(() => ({
  createAgentSession: vi.fn(async () => ({ id: 'sess-a', messages: [] })),
  fetchAgentSession: vi.fn(async () => ({ id: 'sess-a', status: 'idle', messages: [] })),
  setAgentSessionMode: vi.fn(async () => ({ ok: true })),
  setAgentSessionBehaviorMode: vi.fn(async () => ({ ok: true })),
  setAgentSessionCreationMode: vi.fn(async () => ({ ok: true })),
  setAgentSessionParticipationGear: vi.fn(async () => ({ ok: true })),
  deleteAgentSession: vi.fn(async (id: string) => ({ ok: true, deleted: [id] })),
  listAgentSessions: vi.fn(async () => []),
  streamAgentMessage: vi.fn(async () => ({ status: 'completed' })),
  resumeChapterChain: vi.fn(async () => ({ status: 'completed' })),
}));

vi.mock('../src/shared/api/agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/shared/api/agent')>()),
  ...apiMocks,
}));

import { AgentMessages } from '../src/features/agent-panel/AgentMessages';

import {
  handleAgentStreamEvent,
  MODEL_SELECTION_NOTICE_CAP,
  __clearAgentEventTracks,
  type AgentDispatchState,
  type AgentStreamWireEvent,
} from '../src/shared/store/agentEvents';
import {
  createAgentSessionSlice,
  type AgentSessionSlice,
} from '../src/shared/store/agentSessionSlice';
import { useAppStore } from '../src/shared/store/appStore';
import { __clearAgentStreamBuffers } from '../src/shared/store/agentStreamBuffer';

type SliceState = AgentSessionSlice & {
  currentProject: { path?: string } | null;
  activeChapterId: string | null;
  resolvedLocale?: string;
  clearSessionPending: (sessionId: string) => void;
  clearPausedReviewFor: (sessionId: string) => void;
  clearPendingPatchFor: (sessionId: string) => void;
  restoreNativeAuthorProposals: (sessionId: string) => Promise<boolean>;
  clearReviewLocalStateFor: (sessionId: string) => void;
};

const useTestStore = create<SliceState & AgentDispatchState>()(
  (...args) =>
    ({
      currentProject: { path: 'C:\\proj\\a' },
      activeChapterId: null,
      resolvedLocale: 'zh-CN',
      clearSessionPending: vi.fn(),
      clearPausedReviewFor: vi.fn(),
      clearPendingPatchFor: vi.fn(),
      restoreNativeAuthorProposals: vi.fn(async () => false),
      clearReviewLocalStateFor: vi.fn(),
      ...createAgentSessionSlice(...args),
    }) as never,
);

function ev(
  event: AgentStreamEvent,
  sessionId: string,
  projectPath?: string,
): AgentStreamWireEvent {
  return { ...event, sessionId, ...(projectPath !== undefined ? { projectPath } : {}) };
}

const SELECTED = { keyId: 'k1', modelId: 'glm-5.3' };
const COUNCIL_SELECTED = { ...SELECTED, sceneTag: 'council' };

function childSelectedEvent(
  data: { keyId: string; modelId: string; sceneTag?: string },
  role = 'council-member-agent·glm-5.3',
): AgentStreamEvent {
  return {
    type: 'child',
    data: {
      source: 'subagent',
      role,
      sessionId: 'child-1',
      depth: 1,
      event: { type: 'model-selected', data },
    },
  } as AgentStreamEvent;
}

beforeEach(() => {
  __clearAgentStreamBuffers();
  // tombstone / session→project 等模块级追踪清（delete 测试会把 sid 记进 tombstone，
  // 不清则后续测试对该 sid 的分发整体丢弃——CR-T1-029 守卫）。
  __clearAgentEventTracks();
  (window as unknown as { closureDesktop: unknown }).closureDesktop = {
    agent: { abortAgentRun: vi.fn() },
  };
  apiMocks.streamAgentMessage.mockClear();
  apiMocks.deleteAgentSession.mockClear();
  // 两段 setState（mirror modelFallbackChainUI）：currentProject 先落——projectSubscription
  // 对首个 currentProject 变更触发 resetAll，会话 id 必须在其后单独 set。
  useTestStore.setState({ currentProject: { path: 'C:\\proj\\a' } });
  useTestStore.setState({
    agentSessionId: 'sess-a',
    agentMessages: [],
    activeSessionRunning: false,
    agentError: null,
    agentRunStates: {},
    chainRunBySession: {},
    chainRunAnchorByProject: {},
    modelFallbackNotices: {},
    modelSelectionNotices: {},
    activeModelBySession: {},
  });
});

describe('model-selected 事件分发（agentEvents，9.8 W3）', () => {
  it('child 通道 → 通知写入（ref + sceneTag + scopeLabel=子代理角色）；chip（activeModel）不翻', () => {
    handleAgentStreamEvent(
      useTestStore,
      ev(childSelectedEvent(COUNCIL_SELECTED), 'sess-a', 'C:\\proj\\a'),
    );

    const state = useTestStore.getState();
    const notices = state.modelSelectionNotices['sess-a']!;
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      keyId: 'k1',
      modelId: 'glm-5.3',
      sceneTag: 'council',
      scopeLabel: 'council-member-agent·glm-5.3',
      childSessionId: 'child-1',
    });
    // 对话占位 chip 是 leader 车道语义——child 面只走通知条。
    expect(state.activeModelBySession['sess-a']).toBeUndefined();
  });

  it('sceneTag 缺席 → 通知不落 sceneTag 键（二态展开）', () => {
    handleAgentStreamEvent(useTestStore, ev(childSelectedEvent(SELECTED), 'sess-a', 'C:\\proj\\a'));

    const notice = useTestStore.getState().modelSelectionNotices['sess-a']![0]!;
    expect(notice.keyId).toBe('k1');
    expect('sceneTag' in notice).toBe(false);
  });

  it(`通知 cap ${MODEL_SELECTION_NOTICE_CAP}：超出裁最旧`, () => {
    for (let i = 0; i < MODEL_SELECTION_NOTICE_CAP + 3; i += 1) {
      handleAgentStreamEvent(
        useTestStore,
        ev(childSelectedEvent(SELECTED), 'sess-a', 'C:\\proj\\a'),
      );
    }
    const notices = useTestStore.getState().modelSelectionNotices['sess-a']!;
    expect(notices).toHaveLength(MODEL_SELECTION_NOTICE_CAP);
  });

  it('bg child lane（sessionRole=child）→ 通知同路写入', () => {
    handleAgentStreamEvent(useTestStore, {
      ...ev(childSelectedEvent(COUNCIL_SELECTED), 'sess-a', 'C:\\proj\\a'),
      sessionRole: 'child',
    } as AgentStreamWireEvent);

    expect(useTestStore.getState().modelSelectionNotices['sess-a']).toHaveLength(1);
    expect(useTestStore.getState().modelSelectionNotices['sess-a']![0]!.childSessionId).toBe(
      'sess-a',
    );
  });

  it('最小测试 store 守卫：modelSelectionNotices 未注册 → 事件不写不炸', () => {
    const minimal = create<AgentDispatchState>()(
      (...args) =>
        ({
          agentSessionId: 'sess-a',
          agentMessages: [],
          activeSessionRunning: false,
          agentError: null,
          currentProject: { path: 'C:\\proj\\a' },
          agentRunStates: {},
          setAgentRunState: vi.fn(),
          chainRunBySession: {},
          pushPendingDiff: vi.fn(),
          setPausedReview: vi.fn(),
          setPendingPatch: vi.fn(),
          fieldMetadata: {},
          setPendingToolConfirm: vi.fn(),
          ...args,
        }) as never,
    );
    expect(() =>
      handleAgentStreamEvent(minimal, ev(childSelectedEvent(SELECTED), 'sess-a')),
    ).not.toThrow();
    expect(minimal.getState().modelSelectionNotices).toBeUndefined();
  });

  it('deleteAgentSession → 通知随会话清（防悬空）', async () => {
    handleAgentStreamEvent(useTestStore, ev(childSelectedEvent(SELECTED), 'sess-a', 'C:\\proj\\a'));
    expect(useTestStore.getState().modelSelectionNotices['sess-a']).toHaveLength(1);

    await useTestStore.getState().deleteAgentSession('sess-a');
    expect(useTestStore.getState().modelSelectionNotices['sess-a']).toBeUndefined();
  });

  it('sendAgentMessage → 选中通知随新 run 清（本次 run 的选中记录语义）', async () => {
    handleAgentStreamEvent(useTestStore, ev(childSelectedEvent(SELECTED), 'sess-a', 'C:\\proj\\a'));
    expect(useTestStore.getState().modelSelectionNotices['sess-a']).toHaveLength(1);
    handleAgentStreamEvent(
      useTestStore,
      ev(
        { type: 'done', data: { status: 'completed' } } as AgentStreamEvent,
        'sess-a',
        'C:\\proj\\a',
      ),
    );
    expect(useTestStore.getState().modelSelectionNotices['sess-a']).toHaveLength(1);

    await useTestStore.getState().sendAgentMessage('继续');
    expect(useTestStore.getState().modelSelectionNotices['sess-a']).toBeUndefined();
  });
});

// AgentMessages 的通知条渲染断言在组件测试——本文件钉 store 面 + 装配面。
describe('appStore 装配面冒烟', () => {
  it('useAppStore 含 modelSelectionNotices 字段（slice 装配面）', () => {
    const s = useAppStore.getState();
    expect(typeof s.modelSelectionNotices).toBe('object');
  });
});

// ── 署名呈现（implement.md W3「署名呈现」测试项）：AgentMessages 渲染模型选中通知条。──
describe('AgentMessages 模型选中通知条渲染（design D9 署名呈现）', () => {
  afterEach(() => cleanup());

  it('渲染 friendly 模型名 + 角色标注（roleLabel 译 base 保模型后缀）', () => {
    // 两段 setState：currentProject 先落（projectSubscription 对首个变更触发 resetAll——
    // 会把 agentSessionId 打回 null），会话 id 与通知槽在其后单独 set。
    useAppStore.setState({
      resolvedLocale: 'en-US',
      currentProject: { path: '/proj-a' },
      chainRunBySession: {},
      chainRunAnchorByProject: {},
      pausedReviewBySession: {},
    } as never);
    useAppStore.setState({
      agentSessionId: 'sess-a',
      agentMessages: [],
      activeSessionRunning: true,
      modelConfig: {
        keys: [
          {
            id: 'k1',
            name: 'Zhipu',
            baseUrl: 'https://open.bigmodel.cn',
            apiKey: 'sk-test',
            models: [{ id: 'glm-5.3', alias: 'GLM 5.3', capability: 'text', enabled: true }],
          },
        ],
      },
      modelSelectionNotices: {
        'sess-a': [
          {
            id: 'n1',
            keyId: 'k1',
            modelId: 'glm-5.3',
            sceneTag: 'council',
            at: Date.now(),
            scopeLabel: 'council-member-agent·glm-5.3',
          },
        ],
      },
    } as never);
    render(<AgentMessages messages={[]} loading error={null} />);
    const strip = document.querySelector('.agent-fallback-notice');
    expect(strip).toBeTruthy();
    // CR-11 后 en 模板带主语；scope = roleLabel 译 base + 模型后缀剥除。
    expect(strip!.textContent).toContain('Council member will speak with GLM 5.3');
    // CR-09-23-e9-8-11 模型单显：role 后缀（·glm-5.3）与正文 friendly 名是同一模型
    // → 组件剥后缀，裸 modelId 不再出现在通知条（display name 是唯一模型呈现）。
    expect(strip!.textContent).not.toContain('glm-5.3');
    // role base 保留为 scope 标注（归属信息不丢）。
    expect(strip!.textContent).toContain('Council Member');
  });
});
