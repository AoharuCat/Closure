/**
 * 9.3 强制选择互动（task 09-22-e9-3 W3）：`agent:resolve-question` / `agent:list-pending-questions`
 * 两通道三处同步的 shell 侧——handler 装配 + 契约行为：
 *
 * - resolve write：`{kind:'write', text}` 透传 runtime.resolveQuestion；
 * - resolve candidate：只携 index（shared-contracts ResolveQuestionAnswer 契约）——headline
 *   文本据 runtime.listPendingQuestions 待答状态单源查回后组装完整答案（防 UI 侧文本漂移）；
 * - CR-1 批 B：projectPath 透传 listPendingQuestions / resolveQuestion（重启后无缓存会话——
 *   meta 镜像回落 loadSession 定位）；返回值归一为 `{ fallback }`（runtime 重启兜底标记
 *   原样回传 renderer，活路解挂 = false）；
 * - CR-10 批 B：载荷本地白名单校验（kind ∈ {candidate, write} / candidate.index 非负整数 /
 *   write.text 非空 string）——坏载荷响亮拒绝，runtime 不被调；
 * - 候选不可解析（index 越界 / 无候选 / 提问已不在）→ 响亮抛错作 IPC rejection（mirror
 *   resolve-confirmation 的 not found 语义），resolveQuestion 不被调；
 * - list：sessionId/projectPath 透传（断点恢复对账读侧入口，W4 消费）。
 *
 * harness mirror agentIpcCompactSession.test.ts（stub runtime + electron ipcMain.handle 捕获）。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { handle, warn, info, getSession } = vi.hoisted(() => ({
  handle: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  getSession: vi.fn(
    (): { id: string; projectPath: string; status: string } | undefined => undefined,
  ),
}));

// Dedicated sign-in registration has its own lifecycle/owner integration tests.
vi.mock('../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { handle },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));

vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn, info }) }));

// Mutable stub runtime（mirror compact-session 测试——agentIpc 注册期捕获 createWorkflowRuntime
// 返回值进模块级 runtime，per-test 改 shape 免重注册）。
const stubRuntime: Record<string, unknown> = { getSession };

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    createWorkflowRuntime: vi.fn(() => stubRuntime),
  };
});

vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));

import { registerAgentIpc } from '../main/ipc/agentIpc';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';
afterEach(() => vi.restoreAllMocks());

type ResolveHandler = (
  event: unknown,
  sessionId: string,
  questionId: string,
  answer: unknown,
  projectPath?: string,
) => Promise<unknown>;
type ListHandler = (event: unknown, sessionId: string, projectPath?: string) => Promise<unknown>;

let resolveHandler: ResolveHandler;
let listHandler: ListHandler;

const PENDING = [
  {
    questionId: 'q-1',
    question: '主角的困境选哪种？',
    candidates: [{ headline: '人为谋略阻碍' }, { headline: '内心自身阻碍' }],
    projectPath: '/proj-a',
    createdAt: 1,
    sessionId: 'sess-1',
  },
];

beforeAll(() => {
  registerAgentIpc(() => null);
  const registeredResolve = handle.mock.calls.find(([c]) => c === 'agent:resolve-question');
  const registeredList = handle.mock.calls.find(([c]) => c === 'agent:list-pending-questions');
  expect(registeredResolve).toBeDefined();
  expect(registeredList).toBeDefined();
  const rawResolve = registeredResolve![1] as ResolveHandler;
  const rawList = registeredList![1] as ListHandler;
  const wrapEvent = (ev: unknown) => {
    if (ev && typeof ev === 'object' && 'senderFrame' in (ev as Record<string, unknown>)) return ev;
    const mainFrame = { isDestroyed: () => false };
    return { sender: { id: 1, mainFrame, isDestroyed: () => false }, senderFrame: mainFrame };
  };
  resolveHandler = (ev, ...rest) => rawResolve(wrapEvent(ev), ...rest);
  listHandler = (ev, ...rest) => rawList(wrapEvent(ev), ...rest);
});

beforeEach(() => {
  warn.mockReset();
  info.mockReset();
  getSession.mockReset();
  getSession.mockImplementation((...args: unknown[]) => ({
    id: String(args[0]),
    projectPath: '/proj-a',
    status: 'idle',
    messages: [],
    pendingQuestions:
      typeof stubRuntime.listPendingQuestions === 'function'
        ? stubRuntime.listPendingQuestions(String(args[0]), '/proj-a')
        : [],
  }));
  delete stubRuntime.resolveQuestion;
  delete stubRuntime.listPendingQuestions;
});

describe('agent:resolve-question handler (9.3 W3 提问回传面)', () => {
  it('write 答案 → `{kind:"write", text}` 透传 runtime.resolveQuestion（projectPath 同参）+ 返回 {fallback:false}', async () => {
    const resolveQuestion = vi.fn((_sid: string, _qid: string, answer: unknown) => answer);
    stubRuntime.resolveQuestion = resolveQuestion;

    await expect(
      resolveHandler({}, 'sess-1', 'q-1', { kind: 'write', text: '我自己写：内心阻碍' }, '/proj-a'),
    ).resolves.toEqual({
      fallback: false,
    });
    expect(resolveQuestion).toHaveBeenCalledWith(
      'sess-1',
      'q-1',
      { kind: 'write', text: '我自己写：内心阻碍' },
      '/proj-a',
    );
  });

  it('candidate 答案 → headline 据 listPendingQuestions 待答状态单源查回（UI 只传 index；projectPath 透传）', async () => {
    const resolveQuestion = vi.fn((_sid: string, _qid: string, answer: unknown) => answer);
    stubRuntime.resolveQuestion = resolveQuestion;
    stubRuntime.listPendingQuestions = vi.fn(() => PENDING);

    await expect(
      resolveHandler({}, 'sess-1', 'q-1', { kind: 'candidate', index: 1 }, '/proj-a'),
    ).resolves.toEqual({
      fallback: false,
    });
    expect(stubRuntime.listPendingQuestions).toHaveBeenCalledWith('sess-1', '/proj-a');
    expect(resolveQuestion).toHaveBeenCalledWith(
      'sess-1',
      'q-1',
      {
        kind: 'candidate',
        index: 1,
        text: '内心自身阻碍',
      },
      '/proj-a',
    );
  });

  it('CR-1：runtime 返回值带 fallback 标记（重启兜底：答案落会话历史）→ 原样回传 renderer', async () => {
    stubRuntime.resolveQuestion = vi.fn((_sid: string, _qid: string, answer: unknown) => ({
      ...(answer as Record<string, unknown>),
      fallback: true,
    }));
    stubRuntime.listPendingQuestions = vi.fn(() => PENDING);

    await expect(
      resolveHandler({}, 'sess-1', 'q-1', { kind: 'candidate', index: 0 }, '/proj-a'),
    ).resolves.toEqual({
      fallback: true,
    });
  });

  it('CR-10：未知 kind → 响亮拒绝，runtime 不被调', async () => {
    const resolveQuestion = vi.fn();
    stubRuntime.resolveQuestion = resolveQuestion;

    await expect(resolveHandler({}, 'sess-1', 'q-1', { kind: 'aborted' })).rejects.toThrow(
      /kind must be/,
    );
    await expect(resolveHandler({}, 'sess-1', 'q-1', undefined)).rejects.toThrow(/kind must be/);
    expect(resolveQuestion).not.toHaveBeenCalled();
  });

  it('CR-10：candidate index 非非负整数（负数 / 非整数 / 非数值）→ 响亮拒绝', async () => {
    const resolveQuestion = vi.fn();
    stubRuntime.resolveQuestion = resolveQuestion;
    stubRuntime.listPendingQuestions = vi.fn(() => PENDING);

    await expect(
      resolveHandler({}, 'sess-1', 'q-1', { kind: 'candidate', index: -1 }),
    ).rejects.toThrow(/non-negative integer/);
    await expect(
      resolveHandler({}, 'sess-1', 'q-1', { kind: 'candidate', index: 1.5 }),
    ).rejects.toThrow(/non-negative integer/);
    await expect(
      resolveHandler({}, 'sess-1', 'q-1', { kind: 'candidate', index: '0' }),
    ).rejects.toThrow(/non-negative integer/);
    expect(resolveQuestion).not.toHaveBeenCalled();
    expect(stubRuntime.listPendingQuestions).not.toHaveBeenCalled();
  });

  it('CR-10：write text 非非空 string（空串 / 空白 / 非字符串）→ 响亮拒绝', async () => {
    const resolveQuestion = vi.fn();
    stubRuntime.resolveQuestion = resolveQuestion;

    await expect(resolveHandler({}, 'sess-1', 'q-1', { kind: 'write', text: '' })).rejects.toThrow(
      /non-empty string/,
    );
    await expect(
      resolveHandler({}, 'sess-1', 'q-1', { kind: 'write', text: '   ' }),
    ).rejects.toThrow(/non-empty string/);
    await expect(resolveHandler({}, 'sess-1', 'q-1', { kind: 'write', text: 42 })).rejects.toThrow(
      /non-empty string/,
    );
    expect(resolveQuestion).not.toHaveBeenCalled();
  });

  it('candidate index 越界 → 响亮抛错，resolveQuestion 不被调', async () => {
    const resolveQuestion = vi.fn();
    stubRuntime.resolveQuestion = resolveQuestion;
    stubRuntime.listPendingQuestions = vi.fn(() => PENDING);

    await expect(
      resolveHandler({}, 'sess-1', 'q-1', { kind: 'candidate', index: 5 }),
    ).rejects.toThrow(/candidate index 5/);
    expect(resolveQuestion).not.toHaveBeenCalled();
  });

  it('提问无候选（index 无从解析）→ 响亮抛错', async () => {
    stubRuntime.resolveQuestion = vi.fn();
    stubRuntime.listPendingQuestions = vi.fn(() => [
      { ...PENDING[0], questionId: 'q-open', candidates: undefined },
    ]);

    await expect(
      resolveHandler({}, 'sess-1', 'q-open', { kind: 'candidate', index: 0 }),
    ).rejects.toThrow(/not resolvable/);
  });

  it('提问已不在（questionId 查无）→ 响亮抛错（mirror not found 语义）', async () => {
    stubRuntime.resolveQuestion = vi.fn(() => {
      throw new Error('pending question "ghost" not found for session "sess-1"');
    });
    stubRuntime.listPendingQuestions = vi.fn(() => PENDING);

    await expect(
      resolveHandler({}, 'sess-1', 'ghost', { kind: 'candidate', index: 0 }),
    ).rejects.toThrow(/not resolvable/);
    // write 路径无候选解析面，直接透传 runtime——not found 语义由 runtime 抛（W2 域），handler 不吞。
    await expect(
      resolveHandler({}, 'sess-1', 'ghost', { kind: 'write', text: 'x' }),
    ).rejects.toThrow(/not found/);
  });
});

describe('agent:list-pending-questions handler (9.3 W3 / D10 对账读侧)', () => {
  it('sessionId + projectPath 透传 runtime.listPendingQuestions，载荷原样返回', async () => {
    stubRuntime.listPendingQuestions = vi.fn(() => PENDING);

    await expect(listHandler({}, 'sess-1', '/proj-a')).resolves.toEqual(PENDING);
    expect(stubRuntime.listPendingQuestions).toHaveBeenCalledWith('sess-1', '/proj-a');
  });

  it('projectPath 缺省使用实际缓存会话项目，不猜当前项目', async () => {
    stubRuntime.listPendingQuestions = vi.fn(() => []);

    await expect(listHandler({}, 'sess-2')).resolves.toEqual([]);
    expect(stubRuntime.listPendingQuestions).toHaveBeenCalledWith('sess-2', '/proj-a');
  });
});

const DISCUSSION_REF = {
  projectPath: '/proj-a',
  sessionId: 'sess-1',
  conversationId: '1',
  id: 'plan',
  entryId: '2',
  sha256: 'a'.repeat(64),
};
describe('purpose-specific discussion plan author answer', () => {
  const prepare = () => {
    stubRuntime.listPendingQuestions = vi.fn(() => [
      {
        questionId: 'workbench-discussion:plan',
        question: 'Exact plan',
        candidates: [{ headline: '启动这份讨论计划' }, { headline: '继续讨论，不派发成员' }],
        discussionPlan: DISCUSSION_REF,
        projectPath: '/proj-a',
        createdAt: 1,
        sessionId: 'sess-1',
      },
    ]);
  };
  it('commits genuine candidate before resolving live waiter', async () => {
    prepare();
    const order: string[] = [];
    vi.spyOn(nativeDialoguePorts, 'answerNativeDiscussionPlan').mockImplementation(
      async (input) => {
        order.push('commit');
        expect(input.answer).toEqual({ kind: 'candidate', index: 0, text: '启动这份讨论计划' });
        return {} as never;
      },
    );
    stubRuntime.resolveQuestion = vi.fn(() => {
      order.push('resolve');
      return {};
    });
    await expect(
      resolveHandler(
        {},
        'sess-1',
        'workbench-discussion:plan',
        { kind: 'candidate', index: 0 },
        '/proj-a',
      ),
    ).resolves.toEqual({ fallback: false });
    expect(order).toEqual(['commit', 'resolve']);
  });
  it('failed native commit never releases waiter', async () => {
    prepare();
    vi.spyOn(nativeDialoguePorts, 'answerNativeDiscussionPlan').mockRejectedValue(
      new Error('durable failure'),
    );
    stubRuntime.resolveQuestion = vi.fn();
    await expect(
      resolveHandler(
        {},
        'sess-1',
        'workbench-discussion:plan',
        { kind: 'candidate', index: 0 },
        '/proj-a',
      ),
    ).rejects.toThrow('durable failure');
    expect(stubRuntime.resolveQuestion).not.toHaveBeenCalled();
  });
  it('free written yes is never plan admission', async () => {
    prepare();
    const answer = vi.spyOn(nativeDialoguePorts, 'answerNativeDiscussionPlan');
    stubRuntime.resolveQuestion = vi.fn();
    await expect(
      resolveHandler(
        {},
        'sess-1',
        'workbench-discussion:plan',
        { kind: 'write', text: 'yes' },
        '/proj-a',
      ),
    ).rejects.toThrow('exact-candidate');
    expect(answer).not.toHaveBeenCalled();
    expect(stubRuntime.resolveQuestion).not.toHaveBeenCalled();
  });
  it('reopened missing waiter returns explicit recovery after durable answer without starting a run', async () => {
    prepare();
    vi.spyOn(nativeDialoguePorts, 'answerNativeDiscussionPlan').mockResolvedValue({} as never);
    stubRuntime.resolveQuestion = vi.fn(() => ({ fallback: true }));
    await expect(
      resolveHandler(
        {},
        'sess-1',
        'workbench-discussion:plan',
        { kind: 'candidate', index: 0 },
        '/proj-a',
      ),
    ).rejects.toThrow('explicit-continuation-required');
  });
});
