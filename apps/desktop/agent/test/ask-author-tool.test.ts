import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { askAuthorTool } from '../src/tool/ask-author';
import { endMethodologyTool } from '../src/tool/end-methodology';
import { createQuestionChannel } from '../src/runtime/questionChannel';
import { runGatewayPolicyFixture as runPolicyFixture } from './scriptedNativeFixtures';
import type { SessionMessage, ToolCall, ToolDefinition, ToolResult } from '../src/types';

// ─────────────────────────────────────────────────────────────────────────────
// 9.3 强制选择互动（task 09-22-e9-3 W2 / design §2.1/§2.2）：ask_author 工具测试。
// 覆盖：Zod 契约边界（数量 [2,5] / headline 非空 / 去重互异 / 开放态合法）/ pending-resolve
// 往返（候选与自写两态 + metadata.authorAnswer）/ 无通道 graceful 降级 / runLoop 集成
// （工具 await 真阻塞 + resolve 续跑 / abort 必 resolve 否则 throwIfAborted 不可达——T1）。
// ─────────────────────────────────────────────────────────────────────────────

const CANDIDATES = [
  { headline: '人为谋略阻碍', detail: '对手设局' },
  { headline: '前提不足阻碍' },
  { headline: '内心自身阻碍', axisTag: '阻碍·内心自身' },
];

function parse(params: unknown): { ok: boolean; error?: string } {
  const result = askAuthorTool.parameters.safeParse(params);
  return result.success
    ? { ok: true }
    : { ok: false, error: result.error.issues.map((i) => i.message).join('; ') };
}

/** 造 ask_author 的 toolCall。 */
function askCall(id: string, params: unknown): ToolCall {
  return { id, name: 'ask_author', arguments: JSON.stringify(params) };
}

/** runLoop 集成用的哑工具（白名单外探针 / 收束轮 filler）。 */
function makeEchoTool(): ToolDefinition {
  return {
    id: 'echo_probe',
    description: 'echo probe',
    parameters: z.object({}),
    execute: async () => ({ title: 'echo_probe', output: 'probe ran' }),
  };
}

/**
 * CR-3（2026-09-23 CR 批 A）反向过滤后的集成测试前置：ask_author 只在 methodology 活跃期
 * 于工具面可见——runLoop 集成测试的历史须带 methodology skill 装载消息（反扫恢复 kind），
 * mirror methodology-write-gate.test.ts 同款 helper。
 */
function skillLoadMessage(): SessionMessage {
  return {
    id: `skill-${Math.random().toString(36).slice(2, 8)}`,
    role: 'tool',
    content: '',
    toolResults: [
      {
        toolCallId: 'tc-skill',
        toolName: 'skill',
        output: 'payload',
        metadata: {
          activeSkill: {
            name: 'six-step-method',
            allowedTools: [],
            permission: 'auto',
            kind: 'methodology',
          },
        },
      },
    ],
    createdAt: Date.now(),
  };
}

describe('ask_author — Zod 契约边界（AC2 结构校验纯代码）', () => {
  it('合法：2-5 候选 / 3 候选带 detail+axisTag', () => {
    expect(parse({ question: '困境选哪条？', candidates: CANDIDATES })).toEqual({ ok: true });
    expect(
      parse({
        question: 'q',
        candidates: [{ headline: 'A' }, { headline: 'B', detail: 'x', axisTag: 't' }],
      }),
    ).toEqual({ ok: true });
    expect(
      parse({
        question: 'q',
        candidates: [
          { headline: 'A' },
          { headline: 'B' },
          { headline: 'C' },
          { headline: 'D' },
          { headline: 'E' },
        ],
      }),
    ).toEqual({ ok: true });
  });

  it('开放必答态合法：省略 candidates（D9 两态——硬凑候选 = 同义变体假选项）', () => {
    expect(parse({ question: '主角叫什么名字更贴气质？' })).toEqual({ ok: true });
  });

  it('候选数越界拒绝：1 个（<2）与 6 个（>5）', () => {
    expect(parse({ question: 'q', candidates: [{ headline: 'only' }] }).ok).toBe(false);
    expect(
      parse({
        question: 'q',
        candidates: [
          { headline: 'A' },
          { headline: 'B' },
          { headline: 'C' },
          { headline: 'D' },
          { headline: 'E' },
          { headline: 'F' },
        ],
      }).ok,
    ).toBe(false);
  });

  it('headline 空串 / 纯空白拒绝（方向句承载方向——D11）', () => {
    expect(parse({ question: 'q', candidates: [{ headline: '' }, { headline: 'B' }] }).ok).toBe(
      false,
    );
    expect(parse({ question: 'q', candidates: [{ headline: '   ' }, { headline: 'B' }] }).ok).toBe(
      false,
    );
  });

  it('headline 长度上限 40（CR-8：design §2.1 方向句 ≈40 字——80 上限漂移已修）', () => {
    expect(
      parse({ question: 'q', candidates: [{ headline: '好'.repeat(40) }, { headline: 'B' }] }),
    ).toEqual({ ok: true });
    expect(
      parse({ question: 'q', candidates: [{ headline: '好'.repeat(41) }, { headline: 'B' }] }).ok,
    ).toBe(false);
  });

  it('headline 重复拒绝（去重互异——同义变体在结构面拦）', () => {
    expect(
      parse({
        question: 'q',
        candidates: [{ headline: '同一个方向' }, { headline: '同一个方向' }],
      }).ok,
    ).toBe(false);
    // trim 后同形也拒（防空白绕过）。
    expect(
      parse({
        question: 'q',
        candidates: [{ headline: '同一个方向' }, { headline: ' 同一个方向 ' }],
      }).ok,
    ).toBe(false);
  });

  it('question 空缺拒绝', () => {
    expect(parse({ candidates: CANDIDATES }).ok).toBe(false);
    expect(parse({ question: '', candidates: CANDIDATES }).ok).toBe(false);
  });
});

describe('ask_author — 工具执行（pending-resolve 往返）', () => {
  function makeCtx(
    partial: Partial<import('../src/types').ToolContext>,
  ): import('../src/types').ToolContext {
    return {
      sessionId: 's1',
      projectPath: '/proj',
      abort: new AbortController().signal,
      ...partial,
    };
  }

  it('真链：execute 挂起 → 通道 resolve(candidate) → 输出 + metadata.authorAnswer', async () => {
    const channel = createQuestionChannel();
    const ctx = makeCtx({
      sessionId: 's1',
      projectPath: '/proj',
      abort: new AbortController().signal,
      questionChannel: channel,
    });
    const executePromise = askAuthorTool.execute(
      { question: '困境选哪条？', candidates: CANDIDATES },
      ctx,
    );
    const [pending] = channel.listPending('s1');
    expect(pending.question).toBe('困境选哪条？');
    expect(pending.candidates).toHaveLength(3);
    channel.resolve('s1', pending.questionId, {
      kind: 'candidate',
      index: 3,
      text: '内心自身阻碍',
    });
    const result = await executePromise;
    expect(result.output).toContain('候选 3');
    expect(result.output).toContain('内心自身阻碍');
    expect(result.metadata?.authorAnswer).toEqual({
      kind: 'candidate',
      index: 3,
      text: '内心自身阻碍',
    });
  });

  it('真链：resolve(write) → 自写与选候选等价回传', async () => {
    const channel = createQuestionChannel();
    const executePromise = askAuthorTool.execute(
      { question: '开放问：主角叫什么？' },
      makeCtx({
        sessionId: 's1',
        projectPath: '/proj',
        abort: new AbortController().signal,
        questionChannel: channel,
      }),
    );
    const [pending] = channel.listPending('s1');
    expect(pending.candidates).toBeUndefined(); // 开放态不带 candidates（D9）
    channel.resolve('s1', pending.questionId, { kind: 'write', text: '林昭' });
    const result = await executePromise;
    expect(result.output).toContain('林昭');
    expect(result.metadata?.authorAnswer).toEqual({ kind: 'write', text: '林昭' });
  });

  it('无通道环境 graceful 降级（不崩，mirror skillExecutor? optional 先例）', async () => {
    const result = await askAuthorTool.execute(
      { question: 'q' },
      makeCtx({
        sessionId: 's1',
        projectPath: '/proj',
        abort: new AbortController().signal,
      }),
    );
    expect(result.output).toContain('无法等待作者提交答案');
  });
});

describe('ask_author — R5-B R1 执行入口校验闸（F-506 空卡机械闸）', () => {
  // 两车道 execute seam 均无通用参数校验——畸形参数此前可穿透 register 产出空题干 pending
  //（无题干开放卡 + meta 4 字段残行）。R1 在 execute 入口 safeParse：失败不注册、返回
  // 自纠指引（非 throw、无「Error: 」前缀——mirror AUTO_APPLY_SELF_REVIEW_MESSAGE 闸门口径）。
  function ctxWithChannel() {
    const channel = createQuestionChannel();
    const ctx = {
      sessionId: 's1',
      projectPath: '/proj',
      abort: new AbortController().signal,
      questionChannel: channel,
    };
    return { channel, ctx };
  }

  const malformedFamily: Array<{ label: string; params: unknown }> = [
    { label: '缺 question（F-506 残行形态之源）', params: { candidates: CANDIDATES } },
    { label: 'question 空串', params: { question: '', candidates: CANDIDATES } },
    {
      label: 'candidates 仅 1 个（<2）',
      params: { question: 'q', candidates: [{ headline: 'only' }] },
    },
    {
      label: 'candidates 6 个（>5）',
      params: {
        question: 'q',
        candidates: [
          { headline: 'A' },
          { headline: 'B' },
          { headline: 'C' },
          { headline: 'D' },
          { headline: 'E' },
          { headline: 'F' },
        ],
      },
    },
    {
      label: 'headline 空串',
      params: { question: 'q', candidates: [{ headline: '' }, { headline: 'B' }] },
    },
    {
      label: 'headline 超 40 字',
      params: { question: 'q', candidates: [{ headline: '好'.repeat(41) }, { headline: 'B' }] },
    },
    {
      label: 'headline 重复（同义变体）',
      params: { question: 'q', candidates: [{ headline: '同一方向' }, { headline: '同一方向' }] },
    },
  ];

  it.each(malformedFamily)(
    '畸形参数「$label」→ 不注册 pending + 自纠指引（非 Error 前缀）',
    async ({ params }) => {
      const { channel, ctx } = ctxWithChannel();
      const result = await askAuthorTool.execute(params as never, ctx);
      // 未注册：通道零 pending（空卡在源头不可能产生）。
      expect(channel.listPending('s1')).toHaveLength(0);
      expect(channel.hasPending('s1')).toBe(false);
      // 输出：说明未创建卡 + 首条 issue + 重发指引。
      expect(result.output).toContain('本次没有向作者提问');
      expect(result.output).toContain('请修正后重新调用 ask_author');
      // 闸门口径：非「Error: 」前缀（流程提示非失败，不进连续工具错误计数）。
      expect(result.output.startsWith('Error:')).toBe(false);
      // 失败结果不带 authorAnswer metadata（桥侧已答计数不误计——agyBridge.ts 判据）。
      expect(
        (result.metadata as { authorAnswer?: unknown } | undefined)?.authorAnswer,
      ).toBeUndefined();
    },
  );

  it('畸形参数校验先于通道在场检查（无通道 + 畸形 → 仍是校验指引，不是降级文案）', async () => {
    const result = await askAuthorTool.execute({} as never, {
      sessionId: 's1',
      projectPath: '/proj',
      abort: new AbortController().signal,
    });
    expect(result.output).toContain('本次没有向作者提问');
    expect(result.output).not.toContain('提问通道未接入');
  });

  it('非对象参数形态（null / 数组 / 字符串——桥侧 args 强转 {} 前的边界）同被拦', async () => {
    const { channel, ctx } = ctxWithChannel();
    for (const params of [null, [], 'question?']) {
      const result = await askAuthorTool.execute(params as never, ctx);
      expect(result.output).toContain('本次没有向作者提问');
    }
    expect(channel.listPending('s1')).toHaveLength(0);
  });

  it('合法开放问 / 候选问在校验后照常注册（回归锚——R1 不误伤正常路径）', async () => {
    const { channel, ctx } = ctxWithChannel();
    const p1 = askAuthorTool.execute({ question: '开放问：主角叫什么？' }, ctx);
    const [pending1] = channel.listPending('s1');
    expect(pending1.question).toBe('开放问：主角叫什么？');
    channel.resolve('s1', pending1.questionId, { kind: 'write', text: '答' });
    await p1;

    const p2 = askAuthorTool.execute({ question: '困境选哪条？', candidates: CANDIDATES }, ctx);
    const [pending2] = channel.listPending('s1');
    expect(pending2.candidates).toHaveLength(3);
    channel.resolve('s1', pending2.questionId, {
      kind: 'candidate',
      index: 1,
      text: '前提不足阻碍',
    });
    await p2;
  });
});

describe('ask_author — runLoop 集成（工具 await 真阻塞）', () => {
  it('resolve 续跑：首轮 ask_author 挂起 → 作者提交 → 次轮收束，答案随工具结果入历史', async () => {
    const channel = createQuestionChannel();
    const controller = new AbortController();
    const collected: SessionMessage[] = [];
    let generateCalls = 0;

    const runPromise = runPolicyFixture({
      sessionId: 's1',
      projectPath: '/proj',
      messages: [
        { id: 'u1', role: 'user', content: '开始六步法', createdAt: Date.now() },
        skillLoadMessage(),
      ],
      systemPrompt: 'sys',
      tools: [askAuthorTool],
      maxSteps: 5,
      generate: async () => {
        generateCalls++;
        if (generateCalls === 1) {
          return {
            content: '',
            toolCalls: [askCall('c1', { question: '困境选哪条？', candidates: CANDIDATES })],
            finishReason: 'tool_calls',
          };
        }
        return { content: '收到答案，继续', finishReason: 'stop' };
      },
      onMessage: (m) => collected.push(m),
      abort: controller.signal,
      questionChannel: channel,
    });

    // 轮询等 pending 出现（事件同步发射于 register 内，微任务后可查）。
    await vi.waitFor(() => {
      const pending = channel.listPending('s1');
      expect(pending).toHaveLength(1);
    });
    const pendingQuestionId = channel.listPending('s1')[0].questionId;
    // 阻塞证明：pending 未解时 generate 只跑了一轮。
    expect(generateCalls).toBe(1);

    channel.resolve('s1', pendingQuestionId, { kind: 'write', text: '选内心自身阻碍' });
    await runPromise;

    expect(generateCalls).toBe(2);
    const toolMsg = collected.find((m) => m.role === 'tool');
    expect(toolMsg?.toolResults?.[0]?.output).toContain('内心自身阻碍');
    // 答案以 tool 结果进会话历史（累积连贯的技术通道——后问候选生成于已答上下文）。
    expect(toolMsg?.toolResults?.[0]?.metadata?.authorAnswer).toEqual({
      kind: 'write',
      text: '选内心自身阻碍',
    });
  });

  it('abort 路径：pending 期中止 → promise 以 aborted 解挂 → runLoop 抛 AbortError 且工具结果已落盘（T1：不 resolve 则中止检查不可达）', async () => {
    const channel = createQuestionChannel();
    const controller = new AbortController();
    const collected: SessionMessage[] = [];
    let generateCalls = 0;

    const runPromise = runPolicyFixture({
      sessionId: 's1',
      projectPath: '/proj',
      messages: [
        { id: 'u1', role: 'user', content: '开始', createdAt: Date.now() },
        skillLoadMessage(),
      ],
      systemPrompt: 'sys',
      tools: [askAuthorTool],
      maxSteps: 5,
      generate: async () => {
        generateCalls++;
        return {
          content: '',
          toolCalls: [askCall('c1', { question: 'q' })],
          finishReason: 'tool_calls',
        };
      },
      onMessage: (m) => collected.push(m),
      abort: controller.signal,
      questionChannel: channel,
    });

    await vi.waitFor(() => expect(channel.listPending('s1')).toHaveLength(1));
    // 模拟用户按停止：abort → 通道监听以 aborted 解挂 → 工具返回 → 消息入栈 → throwIfAborted。
    controller.abort();

    await expect(runPromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(generateCalls).toBe(1); // 未进第二轮（中止生效）
    const toolMsg = collected.find((m) => m.role === 'tool');
    expect(toolMsg?.toolResults?.[0]?.output).toContain('已被作者停止');
    expect(toolMsg?.toolResults?.[0]?.metadata?.authorAnswer).toEqual({ kind: 'aborted' });
  });
});

describe('end_methodology — 工具结果（D12 出口标记）', () => {
  it('执行产 activeSkillEnd 标记（非 activeSkill 形态——防 loadSkill 重建复活）', async () => {
    const result: ToolResult = await endMethodologyTool.execute(
      {},
      {
        sessionId: 's1',
        projectPath: '/proj',
        abort: new AbortController().signal,
      },
    );
    expect(result.metadata?.activeSkillEnd).toBe(true);
    expect(result.metadata?.activeSkill).toBeUndefined();
    expect(result.output).toContain('普通对话模式');
  });

  it('无参数契约（零参 schema）且友好兼容可选 summary/artifacts 参数', async () => {
    expect(endMethodologyTool.parameters.safeParse({}).success).toBe(true);
    expect(
      endMethodologyTool.parameters.safeParse({ summary: '调研完毕', artifacts: ['notes.md'] })
        .success,
    ).toBe(true);
    const result = await endMethodologyTool.execute(
      { summary: '调研完毕', artifacts: ['notes.md'] },
      { sessionId: 's1', projectPath: '/proj', abort: new AbortController().signal },
    );
    expect(result.metadata?.activeSkillEnd).toBe(true);
    expect(result.metadata?.summary).toBe('调研完毕');
    expect(result.metadata?.artifacts).toEqual(['notes.md']);
  });
});

// Transport fixtures exercise the native publisher seam; they do not qualify registrations.
describe('ordinal transport native question', () => {
  const metadata: import('@closure/shared-contracts').ReadOrdinalDomainOptions = {
    status: 'available',
    options: [
      {
        label: 'Sequence',
        unit: 'step',
        ref: {
          workId: 'work-transport',
          domainId: 'sequence',
          revision: '1',
          registrationSource: {
            work: { namespace: 'project', workId: 'work-transport', registryId: '10001' },
            domain: 'project-document',
            sourceId: 'project.yaml',
            clock: 'project-document-version',
            revision: '7',
            contentHash: 'a'.repeat(64),
          },
        },
      },
    ],
  };
  const choice = {
    episodeId: 'chapter-1',
    selection: {
      version: 1 as const,
      hBoundary: 'target-chapter' as const,
      pov: 'author' as const,
    },
  };
  const reference = {
    projectPath: '/proj',
    sessionId: 's1',
    conversationId: '1',
    entryId: '2',
    questionId: 'read-context:test',
    sha256: 'b'.repeat(64),
  };
  const nativeQuestion = {
    ref: reference,
    question: 'Native scope',
    candidates: [{ headline: 'Native choice', detail: 'Native detail' }],
    choices: [choice],
  };

  it('accepts available and unbound metadata while preserving legacy absence', async () => {
    const { nativeReadContextQuestionSchema } = await import('@closure/shared-contracts');
    for (const ordinalDomains of [
      metadata,
      { status: 'unbound', reason: 'no-registered-ordinal-domain' },
      { status: 'unbound', reason: 'registration-unavailable' },
    ]) {
      const value = { ...nativeQuestion, ordinalDomains };
      expect(nativeReadContextQuestionSchema.parse(JSON.parse(JSON.stringify(value)))).toEqual(
        value,
      );
    }
    expect(nativeReadContextQuestionSchema.parse(nativeQuestion)).not.toHaveProperty(
      'ordinalDomains',
    );
  });

  it('rejects malformed metadata at the native question schema boundary', async () => {
    const { nativeReadContextQuestionSchema } = await import('@closure/shared-contracts');
    for (const ordinalDomains of [
      { status: 'available', options: [] },
      { status: 'unbound', reason: 'unknown' },
      { status: 'available', options: [{ label: 'Bad', unit: 'step', ref: {} }] },
      { status: 'unbound', reason: 'registration-unavailable', options: [] },
    ])
      expect(
        nativeReadContextQuestionSchema.safeParse({ ...nativeQuestion, ordinalDomains }).success,
      ).toBe(false);
  });

  it('forwards only the native result through register persist event and refresh', async () => {
    const { nativeReadContextQuestionSchema } = await import('@closure/shared-contracts');
    const params = {
      question: 'Choose scope',
      readContextChoices: [choice],
      ordinalDomains: { status: 'unbound', reason: 'caller-forgery' },
    };
    for (const ordinalDomains of [
      metadata,
      { status: 'unbound' as const, reason: 'registration-unavailable' as const },
      undefined,
    ]) {
      const events: import('../src/types').RuntimeEventPayload[] = [];
      const snapshots: import('../src/types').PendingQuestionState[][] = [];
      const channel = createQuestionChannel({
        emit: (_sid, event) => events.push(event),
        persist: (_sid, questions) => snapshots.push(questions),
      });
      const original = { originalRequestId: 'original-transport' };
      const nativeChoices =
        ordinalDomains?.status === 'available'
          ? [
              {
                ...choice,
                selection: {
                  ...choice.selection,
                  ordinalDomainRef: ordinalDomains.options[0].ref,
                  ordinalPoint: '9007199254740993',
                },
              },
            ]
          : [choice];
      const publish = vi.fn<
        NonNullable<import('../src/types').SkillExecutorRef['publishReadContextQuestion']>
      >(async (_sid, _params, _choices, questionId) =>
        nativeReadContextQuestionSchema.parse({
          ...nativeQuestion,
          choices: nativeChoices,
          ref: { ...reference, questionId },
          ...(ordinalDomains !== undefined ? { ordinalDomains } : {}),
        }),
      );
      const result = askAuthorTool.execute(params, {
        sessionId: 's1',
        projectPath: '/proj',
        abort: new AbortController().signal,
        questionChannel: channel,
        nativeTurnReference: original,
        skillExecutor: {
          publishReadContextQuestion: publish,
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
        },
      });
      await vi.waitFor(() => expect(channel.listPending('s1')).toHaveLength(1));
      const [pending] = channel.listPending('s1');
      expect(publish).toHaveBeenCalledWith('s1', params, [choice], pending.questionId, original);
      expect(pending.questionId).toMatch(/^read-context:/);
      expect(pending.candidates).toEqual(nativeQuestion.candidates);
      expect(pending.readContextQuestion).toEqual({ ...reference, questionId: pending.questionId });
      expect(pending.ordinalDomains).toEqual(ordinalDomains);
      expect(pending.readContextChoices).toEqual(nativeChoices);
      if (ordinalDomains?.status === 'available') {
        expect(pending.readContextChoices![0].selection.ordinalPoint).toBe('9007199254740993');
        expect(pending.readContextChoices).not.toEqual(params.readContextChoices);
      }
      expect(snapshots[0][0]).toBe(pending);
      channel.refresh('s1', pending.questionId);
      const emitted = events.filter((event) => event.type === 'question_pending');
      expect(emitted).toHaveLength(2);
      for (const event of emitted) {
        expect(event.data.readContextQuestion).toEqual(pending.readContextQuestion);
        expect(event.data.readContextChoices).toBe(pending.readContextChoices);
        if (ordinalDomains !== undefined) expect(event.data.ordinalDomains).toEqual(ordinalDomains);
        else expect(event.data).not.toHaveProperty('ordinalDomains');
      }
      channel.resolve('s1', pending.questionId, {
        kind: 'candidate',
        index: 0,
        text: 'Native choice',
      });
      expect((await result).metadata?.authorAnswer).toEqual({
        kind: 'candidate',
        index: 0,
        text: 'Native choice',
      });
      expect(snapshots.at(-1)).toEqual([]);
    }
  });

  it('keeps cancellation and ordinary caller metadata behavior unchanged', async () => {
    const controller = new AbortController();
    const channel = createQuestionChannel();
    const params = { question: 'Ordinary', ordinalDomains: metadata };
    const result = askAuthorTool.execute(params, {
      sessionId: 's1',
      projectPath: '/proj',
      abort: controller.signal,
      questionChannel: channel,
    });
    expect(channel.listPending('s1')[0]).not.toHaveProperty('ordinalDomains');
    expect(channel.listPending('s1')[0]).not.toHaveProperty('readContextQuestion');
    controller.abort();
    expect((await result).metadata?.authorAnswer).toEqual({ kind: 'aborted' });
    expect(channel.listPending('s1')).toEqual([]);
  });
});
