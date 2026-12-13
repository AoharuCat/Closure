/**
 * 9.3 强制选择互动（task 09-22-e9-3 W3）：提问通道 UI 侧——slice 键控 + 事件消费 +
 * 项目重置归属 + 提交乐观/回滚 + i18n 键守卫。
 *
 * 覆盖（implement.md W3 测试清单的 slice 部分）：
 * - dispatcher `question_pending`/`question_resolved`：活跃视图 / 后台会话键控（后台提问卡
 *   不漏前台，mirror confirm_required）、断点恢复重发同 id 幂等、resolved（含 aborted）
 *   移卡如实收起、最小测试 store 缺可选字段事件不炸。
 * - slice：upsert questionId 幂等 / remove 未知 id 幂等 / clearSessionPending 清提问键 /
 *   项目重置 dropUnattributed（有归属存活、无归属清——第六个「等待用户」挂起键）。
 * - submitQuestionAnswer：CR-1 批 B 条件乐观翻转（活路 run 才翻 running；重启恢复路径不翻 +
 *   D15 引导 toast）/ 失败（回滚等待相位 + 卡保留可重试 + toast）/ busy 双击防抖。
 * - i18n：zh-CN / en-US 双 locale 全键覆盖（translate 缺键回落键本身——等于键即漏登）。
 *
 * 测试照 ui seam-mock 约定：真 slice/dispatcher + vi.mock shared/api/agent 的 IPC 边界。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';

const apiMocks = vi.hoisted(() => ({
  resolveAgentQuestion: vi.fn(async () => ({})),
}));
vi.mock('../src/shared/api/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/api/agent')>();
  return {
    ...actual,
    resolveAgentQuestion: (...args: unknown[]) => apiMocks.resolveAgentQuestion(...(args as [any])),
  };
});

import { createAgentDiffSlice, type AgentDiffSlice } from '../src/shared/store/agentDiffSlice';
import {
  handleAgentStreamEvent,
  forgetSessionTrack,
  __clearAgentEventTracks,
  type AgentDispatchState,
  type AgentRunState,
  type AgentRunStatePatch,
  type AgentStreamWireEvent,
} from '../src/shared/store/agentEvents';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';
import type { AgentStreamEvent } from '../src/shared/api/agent';

type TestState = AgentDiffSlice & AgentDispatchState & { resolvedLocale: string };

const useTestStore = create<TestState>()((set, ...a) => ({
  ...createAgentDiffSlice(...([set, ...a] as unknown as Parameters<typeof createAgentDiffSlice>)),
  agentSessionId: 'sess-a',
  agentMessages: [],
  activeSessionRunning: false,
  agentError: null,
  currentProject: { path: '/proj-a' },
  agentRunStates: {},
  chainRunBySession: {},
  setAgentRunState: (sessionId: string, patch: AgentRunStatePatch) =>
    set((s) => {
      const prev = s.agentRunStates[sessionId];
      const next: AgentRunState = {
        sessionId,
        phase: patch.phase ?? prev?.phase ?? 'idle',
        projectPath: 'projectPath' in patch ? patch.projectPath : prev?.projectPath,
        activity: 'activity' in patch ? patch.activity : prev?.activity,
        updatedAt: Date.now(),
      };
      if (
        prev &&
        prev.phase === next.phase &&
        prev.projectPath === next.projectPath &&
        prev.activity === next.activity
      )
        return s;
      return { agentRunStates: { ...s.agentRunStates, [sessionId]: next } };
    }),
  setPendingToolConfirm: vi.fn(),
  pushPendingDiff: vi.fn(),
  setPausedReview: vi.fn(),
  setPendingPatch: vi.fn(),
  fieldMetadata: {},
  resolvedLocale: 'zh-CN',
}));

function ev(
  event: AgentStreamEvent,
  sessionId: string,
  extra?: Partial<AgentStreamWireEvent>,
): AgentStreamWireEvent {
  return { ...event, sessionId, ...extra } as AgentStreamWireEvent;
}

const CANDIDATES = [
  { headline: '候选A：人为谋略阻碍', detail: '后果一', axisTag: '阻碍·人为谋略' },
  { headline: '候选B：内心自身阻碍' },
  { headline: '候选C：前提不足阻碍' },
];

beforeEach(() => {
  apiMocks.resolveAgentQuestion.mockReset();
  apiMocks.resolveAgentQuestion.mockResolvedValue({});
  useToastStore.setState({ toasts: [] });
  __clearAgentEventTracks();
  useTestStore.setState({
    pendingQuestionsBySession: {},
    submittingQuestionIds: {},
    pendingToolConfirmBySession: {},
    agentSessionId: 'sess-a',
    activeSessionRunning: false,
    agentRunStates: {},
    currentProject: { path: '/proj-a' },
  } as Partial<TestState>);
});

// ── dispatcher：question_pending / question_resolved ──

describe('dispatcher question 事件（键控 + 相位镜像）', () => {
  it('活跃视图 question_pending → upsert 进视图会话键 + spinner 停（等待作者相位）', () => {
    useTestStore.setState({ activeSessionRunning: true });
    handleAgentStreamEvent(
      useTestStore,
      ev(
        {
          type: 'question_pending',
          data: {
            questionId: 'q1',
            question: '主角的困境选哪种？',
            candidates: CANDIDATES,
            projectPath: '/proj-a',
          },
        },
        'sess-a',
        { projectPath: '/proj-a' },
      ),
    );

    const questions = useTestStore.getState().pendingQuestionsBySession['sess-a'];
    expect(questions).toHaveLength(1);
    expect(questions![0]).toMatchObject({ questionId: 'q1', question: '主角的困境选哪种？' });
    expect(questions![0].candidates).toHaveLength(3);
    expect(useTestStore.getState().activeSessionRunning).toBe(false);
  });

  it('后台会话 question_pending → 落自己的键（不漏前台）+ run 态 running 记 projectPath', () => {
    handleAgentStreamEvent(
      useTestStore,
      ev(
        {
          type: 'question_pending',
          data: { questionId: 'q-bg', question: '背景会话的问题', projectPath: '/proj-a' },
        },
        'sess-bg',
        { projectPath: '/proj-a' },
      ),
    );

    expect(useTestStore.getState().pendingQuestionsBySession['sess-a']).toBeUndefined();
    expect(useTestStore.getState().pendingQuestionsBySession['sess-bg']).toHaveLength(1);
    expect(useTestStore.getState().agentRunStates['sess-bg']).toMatchObject({
      phase: 'running',
      projectPath: '/proj-a',
    });
  });

  it('断点恢复重发同 questionId → 幂等不重复（覆盖刷新）', () => {
    const pending = {
      type: 'question_pending' as const,
      data: {
        questionId: 'q1',
        question: '主角的困境选哪种？',
        candidates: CANDIDATES,
        projectPath: '/proj-a',
      },
    };
    handleAgentStreamEvent(useTestStore, ev(pending, 'sess-a', { projectPath: '/proj-a' }));
    handleAgentStreamEvent(
      useTestStore,
      ev(
        { ...pending, data: { ...pending.data, question: '主角的困境选哪种？（重发）' } },
        'sess-a',
        { projectPath: '/proj-a' },
      ),
    );

    const questions = useTestStore.getState().pendingQuestionsBySession['sess-a'];
    expect(questions).toHaveLength(1);
    expect(questions![0].question).toBe('主角的困境选哪种？（重发）');
  });

  it('question_resolved（answered 与 aborted 两态）→ 移卡如实收起；未知 id 幂等不炸', () => {
    handleAgentStreamEvent(
      useTestStore,
      ev(
        {
          type: 'question_pending',
          data: { questionId: 'q1', question: 'Q', projectPath: '/proj-a' },
        },
        'sess-a',
        { projectPath: '/proj-a' },
      ),
    );

    handleAgentStreamEvent(
      useTestStore,
      ev(
        {
          type: 'question_resolved',
          data: { questionId: 'q1', projectPath: '/proj-a', answered: true },
        },
        'sess-a',
        { projectPath: '/proj-a' },
      ),
    );
    expect(useTestStore.getState().pendingQuestionsBySession['sess-a']).toBeUndefined();

    // aborted（answered:false）同样移卡。
    handleAgentStreamEvent(
      useTestStore,
      ev(
        {
          type: 'question_pending',
          data: { questionId: 'q2', question: 'Q2', projectPath: '/proj-a' },
        },
        'sess-a',
        { projectPath: '/proj-a' },
      ),
    );
    handleAgentStreamEvent(
      useTestStore,
      ev(
        {
          type: 'question_resolved',
          data: { questionId: 'q2', projectPath: '/proj-a', answered: false },
        },
        'sess-a',
        { projectPath: '/proj-a' },
      ),
    );
    expect(useTestStore.getState().pendingQuestionsBySession['sess-a']).toBeUndefined();

    // 未知 questionId / 空键——静默幂等。
    expect(() =>
      handleAgentStreamEvent(
        useTestStore,
        ev(
          {
            type: 'question_resolved',
            data: { questionId: 'ghost', projectPath: '/proj-a', answered: false },
          },
          'sess-a',
          { projectPath: '/proj-a' },
        ),
      ),
    ).not.toThrow();
  });

  it('最小 store 缺可选字段（pendingQuestionsBySession / 写入面）→ 事件不炸', () => {
    const minimal = create<AgentDispatchState>()(() => ({
      agentSessionId: null,
      agentMessages: [],
      activeSessionRunning: false,
      agentError: null,
      currentProject: null,
      agentRunStates: {},
      chainRunBySession: {},
      setAgentRunState: vi.fn(),
      setPendingToolConfirm: vi.fn(),
      pushPendingDiff: vi.fn(),
      setPausedReview: vi.fn(),
      setPendingPatch: vi.fn(),
      fieldMetadata: {},
    }));
    expect(() =>
      handleAgentStreamEvent(
        minimal,
        ev(
          {
            type: 'question_pending',
            data: { questionId: 'q1', question: 'Q', projectPath: '/p' },
          },
          's1',
          { projectPath: '/p' },
        ),
      ),
    ).not.toThrow();
    expect(() =>
      handleAgentStreamEvent(
        minimal,
        ev(
          {
            type: 'question_resolved',
            data: { questionId: 'q1', projectPath: '/p', answered: true },
          },
          's1',
          { projectPath: '/p' },
        ),
      ),
    ).not.toThrow();
  });
});

// ── slice：upsert / remove / clearSessionPending / 项目重置 ──

describe('slice 键控原语', () => {
  it('upsert questionId 幂等 + 多问并存（multi-slot）', () => {
    const s = useTestStore.getState();
    s.upsertPendingQuestion('sess-a', { questionId: 'q1', question: 'Q1', createdAt: 1 });
    s.upsertPendingQuestion('sess-a', { questionId: 'q2', question: 'Q2', createdAt: 2 });
    s.upsertPendingQuestion('sess-a', { questionId: 'q1', question: 'Q1（重发）', createdAt: 3 });

    const questions = useTestStore.getState().pendingQuestionsBySession['sess-a']!;
    expect(questions.map((q) => q.questionId)).toEqual(['q1', 'q2']);
    expect(questions[0].question).toBe('Q1（重发）');
  });

  it('remove 最后一条清会话键；未知 id 不新建键', () => {
    const s = useTestStore.getState();
    s.upsertPendingQuestion('sess-a', { questionId: 'q1', question: 'Q1', createdAt: 1 });
    s.removePendingQuestion('sess-b', 'ghost');
    expect(useTestStore.getState().pendingQuestionsBySession['sess-b']).toBeUndefined();
    s.removePendingQuestion('sess-a', 'q1');
    expect(useTestStore.getState().pendingQuestionsBySession['sess-a']).toBeUndefined();
  });

  it('clearSessionPending 清提问键（cancelAgent / deleteAgentSession 清理链）', () => {
    const s = useTestStore.getState();
    s.upsertPendingQuestion('sess-a', { questionId: 'q1', question: 'Q1', createdAt: 1 });
    s.clearSessionPending('sess-a');
    expect(useTestStore.getState().pendingQuestionsBySession['sess-a']).toBeUndefined();
  });
});

describe('项目重置（dropUnattributed——提问是「等待用户」挂起键）', () => {
  it('有归属的键跨项目存活；无归属的键清', () => {
    // 归属经事件面登记（rememberSessionProject）。
    handleAgentStreamEvent(
      useTestStore,
      ev(
        {
          type: 'question_pending',
          data: { questionId: 'q-attr', question: 'Q', projectPath: '/proj-a' },
        },
        'sess-attr',
        { projectPath: '/proj-a' },
      ),
    );
    // 无归属：直调 upsert（会话从未经事件/发送登记 project）。
    useTestStore.getState().upsertPendingQuestion('sess-orphan', {
      questionId: 'q-orphan',
      question: 'Q',
      createdAt: 1,
    });

    runProjectResets();

    const record = useTestStore.getState().pendingQuestionsBySession;
    expect(record['sess-attr']).toHaveLength(1);
    expect(record['sess-orphan']).toBeUndefined();
    forgetSessionTrack('sess-attr');
    forgetSessionTrack('sess-bg');
  });
});

// ── submitQuestionAnswer：CR-1 批 B 条件乐观翻转 / D15 fallback 引导 / 回滚 / 防抖 ──

describe('submitQuestionAnswer（CR-1 批 B：条件乐观翻转 + D15 fallback 引导）', () => {
  function seedPendingViaEvent(questionId = 'q1'): void {
    // 事件面建卡 + 登记归属（getSessionProject 单源——projectPath 透传断言的前提）。
    handleAgentStreamEvent(
      useTestStore,
      ev(
        {
          type: 'question_pending',
          data: { questionId, question: 'Q', candidates: CANDIDATES, projectPath: '/proj-a' },
        },
        'sess-a',
        { projectPath: '/proj-a' },
      ),
    );
  }

  it('活路 run：候选答案按 index-only 契约发 IPC（projectPath 归属透传）+ 翻 running + 移卡 + 零引导 toast', async () => {
    seedPendingViaEvent();
    // 活路 run 态（runLoop 阻塞在 ask_author 上——agentRunStates 相位 running）。
    useTestStore.setState({
      activeSessionRunning: false,
      agentRunStates: { 'sess-a': { sessionId: 'sess-a', phase: 'running', updatedAt: 1 } },
    });

    useTestStore.getState().submitQuestionAnswer('sess-a', 'q1', { kind: 'candidate', index: 1 });

    // 活路 → 乐观翻 running（view spinner 续跑）。
    expect(useTestStore.getState().activeSessionRunning).toBe(true);
    expect(useTestStore.getState().agentRunStates['sess-a']?.phase).toBe('running');
    await vi.waitFor(() =>
      expect(apiMocks.resolveAgentQuestion).toHaveBeenCalledWith(
        'sess-a',
        'q1',
        { kind: 'candidate', index: 1 },
        '/proj-a',
      ),
    );
    // 成功移卡 + busy 清（resolved 事件未到前 UI 已一致；事件到达幂等）。
    expect(useTestStore.getState().pendingQuestionsBySession['sess-a']).toBeUndefined();
    expect(useTestStore.getState().submittingQuestionIds['q1']).toBeUndefined();
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });

  it('CR-1/D15 重启恢复（无活路 run）：不翻 running + 引导 toast「发送下一条消息继续」+ 移卡', async () => {
    const s = useTestStore.getState();
    s.upsertPendingQuestion('sess-a', {
      questionId: 'q1',
      question: 'Q',
      candidates: CANDIDATES,
      createdAt: 1,
    });
    useTestStore.setState({ activeSessionRunning: false, agentRunStates: {} });

    s.submitQuestionAnswer('sess-a', 'q1', { kind: 'write', text: '重启后的答案' });

    // 无活 run 可续——乐观翻转不发生（翻转 = spinner 永挂）。
    expect(useTestStore.getState().activeSessionRunning).toBe(false);
    expect(useTestStore.getState().agentRunStates['sess-a']).toBeUndefined();
    await vi.waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    expect(useToastStore.getState().toasts[0]).toMatchObject({ level: 'info' });
    expect(useToastStore.getState().toasts[0].message).toContain('发送下一条消息');
    // 答案已落会话历史（runtime fallback）——卡收起。
    expect(useTestStore.getState().pendingQuestionsBySession['sess-a']).toBeUndefined();
    expect(useTestStore.getState().submittingQuestionIds['q1']).toBeUndefined();
  });

  it('CR-1 belt：runtime fallback 标记（活路相位误判对齐）→ 还原等待相位 + 引导 toast', async () => {
    apiMocks.resolveAgentQuestion.mockResolvedValueOnce({ fallback: true });
    seedPendingViaEvent();
    useTestStore.setState({
      activeSessionRunning: false,
      agentRunStates: { 'sess-a': { sessionId: 'sess-a', phase: 'running', updatedAt: 1 } },
    });

    useTestStore.getState().submitQuestionAnswer('sess-a', 'q1', { kind: 'write', text: '答案' });

    await vi.waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    expect(useToastStore.getState().toasts[0].message).toContain('发送下一条消息');
    expect(useTestStore.getState().activeSessionRunning).toBe(false);
    expect(useTestStore.getState().pendingQuestionsBySession['sess-a']).toBeUndefined();
  });

  it('失败（无活路 run）：run 态零触碰 + 卡保留可重试 + toast（i18n）', async () => {
    apiMocks.resolveAgentQuestion.mockRejectedValueOnce(
      new Error('pending question "q1" not found'),
    );
    const s = useTestStore.getState();
    s.upsertPendingQuestion('sess-a', {
      questionId: 'q1',
      question: 'Q',
      candidates: CANDIDATES,
      createdAt: 1,
    });

    s.submitQuestionAnswer('sess-a', 'q1', { kind: 'write', text: '我的答案' });

    // toast 断言走 toasts 状态面（testing spec 纪律：新代码禁局部 spyOn(getState())）。
    await vi.waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    expect(useToastStore.getState().toasts[0]).toMatchObject({ level: 'error' });
    expect(useToastStore.getState().toasts[0].message).toContain('答案未送达');
    expect(useTestStore.getState().activeSessionRunning).toBe(false);
    expect(useTestStore.getState().agentRunStates['sess-a']).toBeUndefined();
    // 卡保留（可重试——与确认卡「清卡」语义不同：提问答案未送达不能丢）。
    expect(useTestStore.getState().pendingQuestionsBySession['sess-a']).toHaveLength(1);
    expect(useTestStore.getState().submittingQuestionIds['q1']).toBeUndefined();
  });

  it('失败（活路 run）：相位还原「等待作者」（running + view spinner 停）+ 卡保留', async () => {
    apiMocks.resolveAgentQuestion.mockRejectedValueOnce(new Error('boom'));
    seedPendingViaEvent();
    useTestStore.setState({
      activeSessionRunning: true,
      agentRunStates: { 'sess-a': { sessionId: 'sess-a', phase: 'running', updatedAt: 1 } },
    });

    useTestStore.getState().submitQuestionAnswer('sess-a', 'q1', { kind: 'write', text: '答案' });

    await vi.waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    // 活路 run 仍阻塞在提问上——回滚到 running（不是 idle），view spinner 停回等待态。
    expect(useTestStore.getState().agentRunStates['sess-a']?.phase).toBe('running');
    expect(useTestStore.getState().activeSessionRunning).toBe(false);
    expect(useTestStore.getState().pendingQuestionsBySession['sess-a']).toHaveLength(1);
  });

  it('提交在途（busy）二次提交 → 不重复发 IPC', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    apiMocks.resolveAgentQuestion.mockReturnValueOnce(gate);
    const s = useTestStore.getState();
    s.upsertPendingQuestion('sess-a', { questionId: 'q1', question: 'Q', createdAt: 1 });

    s.submitQuestionAnswer('sess-a', 'q1', { kind: 'write', text: '答案' });
    s.submitQuestionAnswer('sess-a', 'q1', { kind: 'write', text: '答案' });
    release();
    await vi.waitFor(() =>
      expect(useTestStore.getState().submittingQuestionIds['q1']).toBeUndefined(),
    );

    expect(apiMocks.resolveAgentQuestion).toHaveBeenCalledTimes(1);
  });
});

// ── i18n 键守卫（双 locale 全覆盖） ──

describe('i18n：提问卡 + 输入门文案键（zh-CN / en-US）', () => {
  const KEYS = [
    'agent.questionCardLabel',
    'agent.questionOpenHint',
    'agent.questionPrefilledNote',
    'agent.questionWritePlaceholder',
    'agent.questionDetailExpand',
    'agent.questionDetailCollapse',
    'agent.questionSubmit',
    'agent.questionSubmitBusy',
    'agent.questionAwaitingBanner',
    'agent.questionResolveFailed',
    'agent.questionAnswerRecorded',
  ];

  for (const locale of ['zh-CN', 'en-US'] as const) {
    it(`${locale}：全键有 label（非裸键名、非空）`, () => {
      for (const key of KEYS) {
        const label = translate(locale, key);
        expect(label, `${locale} 缺 ${key}`).not.toBe(key);
        expect(label.trim().length, `${locale} ${key} label 不得为空白`).toBeGreaterThan(0);
      }
    });
  }
});

// Transport only: a publisher seam supplies metadata, without proving native registration.
describe('ordinal transport renderer', () => {
  it('carries the actual ask_author result to the store and keeps answers index-only', async () => {
    // Logging is outside the renderer transport assertion and owns Node stdout hooks.
    vi.doMock('../../../agent/src/logger', () => ({ logger: { warn: vi.fn() } }));
    const { askAuthorTool } = await import('../../../agent/src/tool/ask-author');
    const { createQuestionChannel } = await import('../../../agent/src/runtime/questionChannel');
    const { nativeReadContextQuestionSchema } = await import('@closure/shared-contracts');
    const ordinalDomains = {
      status: 'available' as const,
      options: [
        {
          label: 'Sequence',
          unit: 'step',
          ref: {
            workId: 'work-transport',
            domainId: 'sequence',
            revision: '1',
            registrationSource: {
              work: {
                namespace: 'project' as const,
                workId: 'work-transport',
                registryId: '10001',
              },
              domain: 'project-document' as const,
              sourceId: 'project.yaml',
              clock: 'project-document-version' as const,
              revision: '7',
              contentHash: 'a'.repeat(64),
            },
          },
        },
      ],
    };
    const controller = new AbortController();
    const channel = createQuestionChannel({
      emit: (sid, event) =>
        handleAgentStreamEvent(useTestStore, ev(event, sid, { projectPath: '/proj-a' })),
    });
    const choice = {
      episodeId: 'chapter-1',
      selection: {
        version: 1 as const,
        hBoundary: 'target-chapter' as const,
        pov: 'author' as const,
      },
    };
    const nativeChoice = {
      ...choice,
      selection: {
        ...choice.selection,
        ordinalDomainRef: ordinalDomains.options[0].ref,
        ordinalPoint: '9007199254740993',
      },
    };
    const result = askAuthorTool.execute(
      { question: 'Choose', readContextChoices: [choice] },
      {
        sessionId: 'sess-a',
        projectPath: '/proj-a',
        abort: controller.signal,
        questionChannel: channel,
        nativeTurnReference: { originalRequestId: 'transport-original' },
        skillExecutor: {
          executeSkillByName: vi.fn(async () => {
            throw new Error('unused seam');
          }),
          runSubagent: vi.fn(async () => {
            throw new Error('unused seam');
          }),
          runAgentWithExplicitSystem: vi.fn(async () => {
            throw new Error('unused seam');
          }),
          runChapterChain: vi.fn(async () => {
            throw new Error('unused seam');
          }),
          publishReadContextQuestion: async (_sid, _params, _choices, questionId) =>
            nativeReadContextQuestionSchema.parse({
              ref: {
                projectPath: '/proj-a',
                sessionId: 'sess-a',
                questionId,
                conversationId: '1',
                entryId: '2',
                sha256: 'b'.repeat(64),
              },
              question: 'Native scope',
              candidates: [{ headline: 'Native choice', detail: 'Native detail' }],
              choices: [nativeChoice],
              ordinalDomains,
            }),
        },
      },
    );
    try {
      await vi.waitFor(() =>
        expect(useTestStore.getState().pendingQuestionsBySession['sess-a']).toHaveLength(1),
      );
      const [view] = useTestStore.getState().pendingQuestionsBySession['sess-a']!;
      expect(view.ordinalDomains).toEqual(ordinalDomains);
      expect(view.readContextChoices).toEqual([nativeChoice]);
      expect(view.readContextChoices?.[0].selection.ordinalPoint).toBe('9007199254740993');
      expect(view.readContextQuestion).toEqual(
        channel.listPending('sess-a')[0].readContextQuestion,
      );
      expect(view.candidates).toEqual([{ headline: 'Native choice', detail: 'Native detail' }]);
      channel.refresh('sess-a', view.questionId);
      expect(useTestStore.getState().pendingQuestionsBySession['sess-a']).toHaveLength(1);
      expect(
        useTestStore.getState().pendingQuestionsBySession['sess-a']![0].ordinalDomains,
      ).toEqual(ordinalDomains);
      expect(
        useTestStore.getState().pendingQuestionsBySession['sess-a']![0].readContextChoices,
      ).toEqual([nativeChoice]);
      apiMocks.resolveAgentQuestion.mockImplementationOnce(async (...args) => {
        const [sid, questionId] = args as unknown as [string, string];
        channel.resolve(sid, questionId, { kind: 'candidate', index: 0, text: 'Native choice' });
        return {};
      });
      useTestStore.setState({
        agentRunStates: { 'sess-a': { sessionId: 'sess-a', phase: 'running', updatedAt: 1 } },
      });
      useTestStore
        .getState()
        .submitQuestionAnswer('sess-a', view.questionId, { kind: 'candidate', index: 0 });
      await vi.waitFor(() =>
        expect(apiMocks.resolveAgentQuestion).toHaveBeenCalledWith(
          'sess-a',
          view.questionId,
          { kind: 'candidate', index: 0 },
          '/proj-a',
        ),
      );
      expect((await result).metadata?.authorAnswer).toEqual({
        kind: 'candidate',
        index: 0,
        text: 'Native choice',
      });
      expect(useTestStore.getState().pendingQuestionsBySession['sess-a']).toBeUndefined();
    } finally {
      controller.abort();
      await result;
    }
  });

  it('retains unbound metadata and leaves legacy absence unchanged', () => {
    const ordinalDomains = {
      status: 'unbound' as const,
      reason: 'no-registered-ordinal-domain' as const,
    };
    handleAgentStreamEvent(
      useTestStore,
      ev(
        {
          type: 'question_pending',
          data: {
            questionId: 'unbound',
            question: 'Scope',
            projectPath: '/proj-a',
            ordinalDomains,
          },
        },
        'sess-a',
        { projectPath: '/proj-a' },
      ),
    );
    expect(useTestStore.getState().pendingQuestionsBySession['sess-a']![0].ordinalDomains).toEqual(
      ordinalDomains,
    );
    handleAgentStreamEvent(
      useTestStore,
      ev(
        {
          type: 'question_pending',
          data: { questionId: 'unbound', question: 'Legacy refresh', projectPath: '/proj-a' },
        },
        'sess-a',
        { projectPath: '/proj-a' },
      ),
    );
    const [view] = useTestStore.getState().pendingQuestionsBySession['sess-a']!;
    expect(view).not.toHaveProperty('ordinalDomains');
    expect(view).not.toHaveProperty('readContextQuestion');
    expect(view).not.toHaveProperty('readContextChoices');
  });
});
