import { executeSkillFromLiveTurn } from './liveSkillFixture';
import { mkdtempSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type {
  NativeDialoguePorts,
  PiNativeChildInput,
  ResearchBrief,
  VerificationVerdict,
} from '@closure/shared-contracts';
import {
  createWriterNode,
  WRITER_PHASE1_COMPLETE_BRIEF_MAX_ROUNDS,
  WRITER_READONLY_TOOL_IDS,
  type WriterNodeDeps,
} from '../src/nodes/writer-node';
import {
  createResearchVerifier,
  VERIFIER_COMPLETE_BRIEF_MAX_ROUNDS,
  VERIFIER_TOOL_IDS,
  type VerifierAmmo,
} from '../src/nodes/research-verifier';
import type {
  AgentLoopInput,
  AgentLoopResult,
  CreateNativeAgentLoopSession,
  NativeAgentLoopSession,
} from '../src/nodes/native-agent-loop';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { GenerateResult } from '../src/provider/ipc-provider';
import type { NodeRunInput, RunSnapshot } from '../src/contracts/run';
import type { SessionMessage, ToolDefinition } from '../src/types';

// ─────────────────────────────────────────────────────────────────────────────
// MR-3 D3 consumer migration：native-Pi 条件分支消费侧回归锚（只做 TEST 消费侧驱动，不测 shell 宿主实现）。
//   A. runAgentWithExplicitSystem 的 native child 车道（workflow.ts 装配投影）
//   B. writer 节点 createNativeLoop 会话（两阶段 + 申报同 conversation 续航）
//   C. research-verifier 的 native 循环（verify 车道 + reasoning-only 流滤镜）
//   D. runPhaseWithParse 会话契约经 native 消费面（retry prompt / priorMessages /
//      stopped-vs-turn_end 等价——parse 是唯一权威）
//   E. skill 指令节点 native gating（skill:<sid>:<name>:<uuid> 独立 conversation）
// fixture 模式 mirror writer-node / research-verifier / runAgentWithExplicitSystem / skill.workflowExecutor.
// ─────────────────────────────────────────────────────────────────────────────

vi.mock('../src/skill/discovery', () => ({
  discoverSkills: vi.fn(async () => []),
}));

// ══ 共用 fixture ══

type MockGenerate = ReturnType<typeof vi.fn<GenerateFn>>;

const VALID_BRIEF: ResearchBrief = {
  plan: '先城门对峙再入城收束，节奏前紧后松',
  entries: [
    {
      ref: 'char-lin',
      kind: 'asset',
      key_facts: [{ fact: '林昭左臂旧伤未愈', source: '人物卡 char-lin' }],
    },
    {
      ref: 'ch_0003',
      kind: 'chapter',
      key_facts: [{ fact: '第 3 章两人已在城门分手', source: '第 3 章正文' }],
    },
  ],
  issues: [],
  execution_plan: [{ scene_ref: 's_gate', beat_coverage: '对峙节拍', notes: '短句提速' }],
  deviations: [],
};

const VALID_DRAFT = {
  title: '第二章 B 城',
  text: '黄昏的荒野上……',
  wordCount: 2800,
  chapterId: 'ch_2',
};

const VALID_DECLARATION = {
  synopsis: '林昭与江白在城门分手后各自遇袭，双双负伤入城。',
  present: [{ name: '林昭' }, { name: '三师叔', card: '李玄' }],
  mentioned: [{ name: '江白' }],
};

function passVerdict(overrides: Partial<VerificationVerdict> = {}): VerificationVerdict {
  return {
    checklist: {
      entities_checked: true,
      sources_grounded: true,
      gaps_cleared: true,
      contradictions_zero: true,
    },
    pass: true,
    gaps: [],
    suggestions: [],
    archive_issues: [],
    ...overrides,
  };
}

const PHASE1_CONTENT = `${JSON.stringify(VALID_BRIEF)}\n<RESEARCH_BRIEF_READY>`;
const PHASE2_CONTENT = `${JSON.stringify(VALID_DRAFT)}\n<DRAFT_READY>`;
const DECL_CONTENT = `${JSON.stringify(VALID_DECLARATION)}\n<CAST_DECLARATION_READY>`;

function makeFakeTool(id: string): ToolDefinition {
  return {
    id,
    description: `fake tool ${id}`,
    parameters: z.object({ q: z.string().optional() }),
    execute: vi.fn(async () => ({ title: id, output: `${id} 查询结果` })),
  };
}

function makeTools(ids: readonly string[]): Map<string, ToolDefinition> {
  return new Map(ids.map((id) => [id, makeFakeTool(id)]));
}

function textRound(content: string): GenerateResult {
  return { content, finishReason: 'stop' };
}

function toolCallRound(name: string): GenerateResult {
  return {
    content: '',
    toolCalls: [{ id: `call-${name}`, name, arguments: '{"q":"x"}' }],
    finishReason: 'tool_calls',
  };
}

function makeRun(artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run_native_consumer',
    status: 'running',
    currentNodeId: null,
    projectPath: '/test',
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

function writerInput(artifacts: Record<string, unknown> = {}): NodeRunInput {
  return {
    run: makeRun({
      chapter_brief: { goal: '抵达 B 城' },
      chapter_brief_input: { episodeId: 'ep-12', brief: { goal: '抵达 B 城' } },
      scene_graph: { nodes: [] },
      settings_context: '设定前缀文本',
      ...artifacts,
    }),
    requirement: '',
  };
}

// ══ native 循环会话脚本桩（B/C/D 共用）══

interface ScriptedNativeTurn {
  status: AgentLoopResult['status'];
  content: string;
  messages: SessionMessage[];
  rounds: number;
  deltas?: Array<{ channel: 'text' | 'reasoning'; delta: string }>;
}

function nmsg(id: string, role: 'user' | 'assistant', content: string): SessionMessage {
  return { id, role, content, createdAt: 1_750_000_000_000 };
}

type NativeLoopArgs = Parameters<NativeAgentLoopSession['loop']>[0];

function makeScriptedNativeSession(script: ScriptedNativeTurn[]) {
  const loopArgs: NativeLoopArgs[] = [];
  const loopInputs: AgentLoopInput[] = [];
  const loop = vi.fn((args: NativeLoopArgs) => {
    loopArgs.push(args);
    return async (input: AgentLoopInput): Promise<AgentLoopResult> => {
      loopInputs.push(input);
      const turn = script[loopInputs.length - 1];
      if (!turn) throw new Error(`native loop turn #${loopInputs.length} not scripted`);
      for (const d of turn.deltas ?? []) {
        args.onDelta?.({ messageId: 'native-m1', channel: d.channel, delta: d.delta });
      }
      return {
        status: turn.status,
        content: turn.content,
        messages: turn.messages,
        rounds: turn.rounds,
      };
    };
  });
  const session: NativeAgentLoopSession = {
    loop: loop as unknown as NativeAgentLoopSession['loop'],
  };
  return { session, loop, loopArgs, loopInputs };
}

/** writer 标准 deps（native 工厂注入位 + 全工具 fake + 内存档案）。 */
function writerNativeDeps(
  overrides: { createNativeLoop?: CreateNativeAgentLoopSession; generate?: MockGenerate } = {},
): WriterNodeDeps & { generate: MockGenerate } {
  const generate = overrides.generate ?? vi.fn<GenerateFn>();
  const writerTools = makeTools(WRITER_READONLY_TOOL_IDS);
  return {
    generate,
    resolveTool: (id: string) => writerTools.get(id),
    archiveIo: {
      async read() {
        return null;
      },
      async write(_p, entry) {
        void entry;
      },
    },
    nowISO: () => '2026-10-02T00:00:00Z',
    modelRef: { keyId: 'key-draft', modelId: 'model-draft' },
    selfcheckModelRef: { keyId: 'key-self', modelId: 'model-self' },
    ...(overrides.createNativeLoop ? { createNativeLoop: overrides.createNativeLoop } : {}),
  };
}

// ══ native dialogue ports 桩（A/E 共用）══

function makeNativePorts(opts: { supportsNative: boolean; childText?: string }) {
  const childText = opts.childText ?? 'NATIVE_CHILD_OUTPUT';
  const runNativeChild = vi.fn(async (input: PiNativeChildInput) => {
    if (input.operation && !(await supportsNativeModel(undefined)))
      return { status: 'error' as const, error: 'native-agent-loop:model-unsupported' };
    // The explicit-system child consumes this final host content; the plain
    // child branch keeps its existing event projection behavior.
    // 两处故意给不同值，验证消费面取投影。
    input.onEvent?.({
      kind: 'assistant',
      messageId: 'native-msg-1',
      nativeEntryId: 'native-entry-1',
      text: childText,
      toolCalls: [],
    });
    return {
      status: 'completed' as const,
      content: 'HOST_FINAL_CHILD_CONTENT',
      nativeConversationId: 'native-conv-1',
    };
  });
  const supportsNativeModel = vi.fn(async (_ref?: unknown) => opts.supportsNative);
  // MR-3 D5：workflow 六处消费面守卫先问 isProjectNativeActive（安装门+项目记录）再进
  // native 车道——stub 恒 true（本文件窗口假设 native-active 项目，D5 激活门自有 fixture）。
  const isProjectNativeActive = vi.fn(async () => true);
  const ports = {
    runNativeTurn: vi.fn(async () => ({ status: 'error' as const, error: 'not scripted' })),
    runNativeChild,
    runNativeCard: vi.fn(async () => ({ status: 'error' as const, error: 'not scripted' })),
    sealCardRun: vi.fn(async () => true),
    cancelCardRuns: vi.fn(async () => ({
      status: 'cancelled' as const,
      cancelledConversations: [],
    })),
    recordExternalTurn: vi.fn(async () => undefined),
    isProjectNativeActive,
    readNativeWorkbenchPolicy: vi.fn(async () => 'discussion' as const),
    runNativeOneShot: vi.fn(async () => {
      throw new Error('not scripted');
    }),
    supportsNativeModel,
  } as unknown as NativeDialoguePorts;
  return { ports, runNativeChild, supportsNativeModel, isProjectNativeActive };
}

// ═════════════════════════════════════════════════════════════════════════════
// A. runAgentWithExplicitSystem — native child 车道（MR-3 D3）
// ═════════════════════════════════════════════════════════════════════════════

describe('A. runAgentWithExplicitSystem — native child 车道', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-native-explicit-'));
  });

  afterEach(async () => {
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    vi.resetModules();
  });

  it('supportsNativeModel=true → runNativeChild 恰一次：role/systemPrompt/taskPrompt/tools 投影 + 返回宿主最终文本（generate 零调用）', async () => {
    const { registerBuiltinTools } = await import('../src/tool/builtin');
    registerBuiltinTools();
    const generate = vi.fn<GenerateFn>();
    const { ports, runNativeChild, supportsNativeModel } = makeNativePorts({
      supportsNative: true,
      childText: 'NATIVE_EXPLICIT_OUT',
    });
    const { createWorkflowRuntime } = await import('../src/runtime/workflow');
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const parent = await runtime.createSession({ agentName: 'creative-director', projectPath });

    const result = await runtime.runAgentWithExplicitSystem(
      parent.id,
      'retrieval-agent',
      {
        chapterTask: JSON.stringify({ episodeId: 'ep_cast_1', goal: '抵达 B 城' }),
        researchBrief: '{}',
        ammo: '',
      },
      { allowedTools: ['recall_story'] },
    );

    // 门探测：override 缺省 = undefined（provider default 哨兵语义）。
    expect(supportsNativeModel).toHaveBeenCalledWith(undefined);
    expect(runNativeChild).toHaveBeenCalledTimes(1);
    expect(generate).not.toHaveBeenCalled();

    const input = runNativeChild.mock.calls[0][0];
    // role = 派发 agent 名（native conversation 绑定角色）。
    expect(input.role).toBe('retrieval-agent');
    // systemPrompt = yaml system 段在前 + base runtime system 拼接（'---' 分隔）。
    expect(input.systemPrompt).toContain('出发核查员');
    expect(input.systemPrompt).toContain('---');
    // taskPrompt = role 头 + 渲染后的 yaml user 段（vars 递入）。
    expect(input.taskPrompt.startsWith('You are the **retrieval-agent** agent.')).toBe(true);
    expect(input.taskPrompt).toContain('ep_cast_1');
    expect(input.taskPrompt).toContain('抵达 B 城');
    // requestId 全载荷去重键绑定 child 会话身份。
    expect(input.requestId).toBe(`child:${input.childSessionId}`);
    expect(input.parentSessionId).toBe(parent.id);
    expect(input.projectPath).toBe(projectPath);
    expect(input.permissionMode).toBe('discussion');
    // allowedTools 白名单投影（registry.all() 过滤 + policy 可见集）。
    expect(input.tools.map((t) => t.id)).toEqual(['recall_story']);
    expect(input.abort).toBeInstanceOf(AbortSignal);
    expect(typeof input.onEvent).toBe('function');
    // Final host content is authoritative, including silent replay; projection
    // events still reach the child UI but intermediate messages are not joined.
    expect(result.content).toBe('HOST_FINAL_CHILD_CONTENT');
    expect(result.terminal).toMatchObject({
      status: 'completed',
      content: 'HOST_FINAL_CHILD_CONTENT',
      committedRounds: 1,
    });
  });

  it('unsupported native model refuses before native/provider I/O', async () => {
    const generate = vi.fn<GenerateFn>(async () => textRound('LEGACY_EXPLICIT_OUT'));
    const { ports, runNativeChild } = makeNativePorts({ supportsNative: false });
    const { createWorkflowRuntime } = await import('../src/runtime/workflow');
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const parent = await runtime.createSession({ agentName: 'creative-director', projectPath });

    await expect(
      runtime.runAgentWithExplicitSystem(
        parent.id,
        'retrieval-agent',
        { chapterTask: '{}', researchBrief: '{}', ammo: '' },
        { allowedTools: ['recall_story'] },
      ),
    ).rejects.toThrow('native-agent-loop:model-unsupported');

    expect(runNativeChild).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// B. writer 节点 native 循环会话（createNativeLoop）
// ═════════════════════════════════════════════════════════════════════════════

describe('B. writer createNativeLoop — 两阶段 + 申报同 conversation 续航', () => {
  it('工厂恰一次（lane=writer + 双档 modelRefs）→ 三相位同 session loop：PHASE1/2/2.5 标记 + selfcheck/draft 档位 + stablePrefix + priorMessages 续航 + brief/draft/cast 产物', async () => {
    const { session, loop, loopArgs, loopInputs } = makeScriptedNativeSession([
      {
        status: 'stopped',
        content: PHASE1_CONTENT,
        messages: [nmsg('w-a1', 'assistant', PHASE1_CONTENT)],
        rounds: 2,
      },
      {
        status: 'stopped',
        content: PHASE2_CONTENT,
        messages: [nmsg('w-a2', 'assistant', PHASE2_CONTENT)],
        rounds: 1,
      },
      {
        status: 'stopped',
        content: DECL_CONTENT,
        messages: [nmsg('w-a3', 'assistant', DECL_CONTENT)],
        rounds: 1,
      },
    ]);
    const factory = vi.fn(async () => session);
    const deps = writerNativeDeps({
      createNativeLoop: factory as unknown as CreateNativeAgentLoopSession,
    });
    const node = createWriterNode(deps);
    const input = writerInput();

    const result = await node.run(input);

    // 工厂：本 run 恰一次；lane + 所用全部档位（selfcheck 在前、draft 在后）。
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({
        lane: 'writer',
        modelRefs: [
          { keyId: 'key-self', modelId: 'model-self' },
          { keyId: 'key-draft', modelId: 'model-draft' },
        ],
      }),
    );
    // 同一 session 承载全部相位（conversation 连续性；无中途劈车道）。
    expect(loop).toHaveBeenCalledTimes(3);

    // 相位一：自查标记 + yaml system + 十四只读工具 + selfcheck 档 + stablePrefix 任务卡。
    expect(loopArgs[0].stopMarker).toBe('<RESEARCH_BRIEF_READY>');
    expect(loopArgs[0].systemPrompt).toContain('故事写作者');
    expect(loopArgs[0].tools.map((t) => t.id)).toEqual([...WRITER_READONLY_TOOL_IDS]);
    expect(loopArgs[0].modelRef).toEqual({ keyId: 'key-self', modelId: 'model-self' });
    expect(loopArgs[0].budget).toBe(WRITER_PHASE1_COMPLETE_BRIEF_MAX_ROUNDS); // Wave 19 (07ff0b76)
    expect(loopArgs[0].stablePrefix.length).toBeGreaterThan(0);
    expect(loopArgs[0].stablePrefix[0].role).toBe('user');
    expect(loopArgs[0].stablePrefix[0].content).toContain('抵达 B 城');
    expect(loopArgs[0].stablePrefix[0].content).toContain('设定前缀文本');
    expect(loopInputs[0].userPrompt).toContain('第一步·动笔前自查');
    expect(loopInputs[0].priorMessages).toBeUndefined();

    // 相位二：写作标记 + draft 档 + 阶段一消息作 priorMessages（同 conversation 续问）。
    expect(loopArgs[1].stopMarker).toBe('<DRAFT_READY>');
    expect(loopArgs[1].modelRef).toEqual({ keyId: 'key-draft', modelId: 'model-draft' });
    expect(loopArgs[1].budget).toBe(50); // 相位预算独立（每相位重置；扣减只发生在同相位 parse 重试内）
    expect(loopInputs[1].priorMessages?.some((m) => m.id === 'w-a1')).toBe(true);

    // 相位 2.5：申报标记（同 session 第三轮）。
    expect(loopArgs[2].stopMarker).toBe('<CAST_DECLARATION_READY>');
    expect(loopInputs[2].priorMessages?.some((m) => m.id === 'w-a2')).toBe(true);

    // 交付契约零变 + 简报/申报 artifact 落账 + legacy generate 零调用。
    expect(result.stateKey).toBe('draft.initial');
    expect(result.artifact).toEqual(VALID_DRAFT);
    const briefArtifact = input.run.artifacts['research_brief'] as {
      brief: ResearchBrief;
      briefHash: string;
    };
    expect(briefArtifact.brief.plan).toBe(VALID_BRIEF.plan);
    expect(typeof briefArtifact.briefHash).toBe('string');
    const castArtifact = input.run.artifacts['cast_declaration'] as {
      declaration: { synopsis: string };
      source: string;
    };
    expect(castArtifact.source).toBe('declared');
    expect(castArtifact.declaration.synopsis).toBe(VALID_DECLARATION.synopsis);
    expect(deps.generate).not.toHaveBeenCalled();
  });

  it('missing native writer session returns a precise error artifact without provider I/O', async () => {
    const generate = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce(toolCallRound('query_story'))
      .mockResolvedValueOnce(textRound(PHASE1_CONTENT))
      .mockResolvedValueOnce(textRound(PHASE2_CONTENT))
      .mockResolvedValueOnce(textRound(DECL_CONTENT));
    const factory = vi.fn(async () => undefined);
    const deps = writerNativeDeps({
      createNativeLoop: factory as unknown as CreateNativeAgentLoopSession,
      generate,
    });
    const node = createWriterNode(deps);

    const result = await node.run(writerInput());

    expect(factory).toHaveBeenCalledTimes(1); // 探测过，判定不适用
    expect(generate).not.toHaveBeenCalled();
    expect(result.stateKey).toBe('draft-writer-agent');
    expect(result.artifact).toMatchObject({
      error: true,
      message: expect.stringContaining('native-agent-loop:session-unavailable'),
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// C. research-verifier native 循环（lane=verify）
// ═════════════════════════════════════════════════════════════════════════════

describe('C. research-verifier createNativeLoop — verify 车道', () => {
  const CLEAN_BRIEF: ResearchBrief = {
    plan: '城门对峙后入城收束',
    entries: [
      {
        ref: 'char-lin',
        kind: 'asset',
        key_facts: [{ fact: '林昭左臂旧伤', source: '人物卡 char-lin' }],
      },
    ],
    issues: [],
    execution_plan: [{ scene_ref: 's_gate', beat_coverage: '对峙', notes: '短句提速' }],
    deviations: [],
  };

  const verifyAmmo: VerifierAmmo = {
    intervals: [
      {
        entryId: 'char-mei',
        basis: 'mention',
        lastEpisodeId: 'ep-1',
        lastStoryTime: 5,
        storyTimeGap: 95,
      },
    ],
    stagnantArcs: [],
    degradedReasons: [],
  };

  function verifierDeps(overrides: Record<string, unknown> = {}) {
    const verifierTools = makeTools(VERIFIER_TOOL_IDS);
    return {
      generate: vi.fn<GenerateFn>(),
      resolveTool: (id: string) => verifierTools.get(id),
      projectPath: '/test',
      fetchAmmo: async () => verifyAmmo,
      modelRef: { keyId: 'key-verify', modelId: 'model-verify' },
      ...overrides,
    };
  }

  function verifyInput() {
    return {
      brief: CLEAN_BRIEF,
      episodeId: 'ep-12',
      chapterBrief: { goal: '抵达 B 城' },
      sceneGraph: undefined,
      episodeOutlines: undefined,
    };
  }

  it('lane=verify + VERIFICATION_VERDICT_READY 收束 + stablePrefix 三件 + onDelta 只放行 reasoning + verdict 映射 pass（generate 零调用）', async () => {
    const { session, loop, loopArgs, loopInputs } = makeScriptedNativeSession([
      {
        status: 'stopped',
        content: `${JSON.stringify(passVerdict())}\n<VERIFICATION_VERDICT_READY>`,
        messages: [nmsg('v-a1', 'assistant', 'verdict')],
        rounds: 1,
        deltas: [
          { channel: 'text', delta: '{"checklist"' }, // 裸 JSON text——滤除
          { channel: 'reasoning', delta: '核对中' },
        ],
      },
    ]);
    const factory = vi.fn(async () => session);
    const deltas: Array<{ messageId: string; channel: string; delta: string }> = [];
    const verifier = createResearchVerifier(
      verifierDeps({
        createNativeLoop: factory as unknown as CreateNativeAgentLoopSession,
        onDelta: (d: { messageId: string; channel: string; delta: string }) => deltas.push(d),
      }),
    );

    const outcome = await verifier(verifyInput());

    // 工厂：核实调用一次创建；lane=verify + 单档 modelRefs。
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({
        lane: 'verify',
        modelRefs: [{ keyId: 'key-verify', modelId: 'model-verify' }],
      }),
    );
    expect(loop).toHaveBeenCalledTimes(1);
    // 收束标记 + retrieval-agent yaml system + 十四只读工具 + 预算 20。
    expect(loopArgs[0].stopMarker).toBe('<VERIFICATION_VERDICT_READY>');
    expect(loopArgs[0].systemPrompt).toContain('出发核查员');
    expect(loopArgs[0].tools.map((t) => t.id)).toEqual([...VERIFIER_TOOL_IDS]);
    expect(loopArgs[0].modelRef).toEqual({ keyId: 'key-verify', modelId: 'model-verify' });
    expect(loopArgs[0].budget).toBe(VERIFIER_COMPLETE_BRIEF_MAX_ROUNDS); // Wave 19 (07ff0b76)
    // stablePrefix：任务卡 + 简报 + 弹药三件渲染。
    expect(loopArgs[0].stablePrefix[0].content).toContain('抵达 B 城');
    expect(loopArgs[0].stablePrefix[0].content).toContain('林昭左臂旧伤');
    expect(loopArgs[0].stablePrefix[0].content).toContain('char-mei');
    expect(loopInputs[0].userPrompt).toContain('请对照上方任务卡核查写手的调查简报');
    // 流滤镜：native 车道 reasoning-only（text 不上行）。
    expect(deltas).toEqual([{ messageId: 'native-m1', channel: 'reasoning', delta: '核对中' }]);
    // verdict JSON → pass outcome 映射（契约与 legacy 同形）。
    expect(outcome).toEqual({ kind: 'pass', verdict: passVerdict() });
  });

  it('missing native verifier session refuses instead of invoking the old engine', async () => {
    const generate = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce(
        textRound(`${JSON.stringify(passVerdict())}\n<VERIFICATION_VERDICT_READY>`),
      );
    const factory = vi.fn(async () => undefined);
    const verifier = createResearchVerifier(
      verifierDeps({
        createNativeLoop: factory as unknown as CreateNativeAgentLoopSession,
        generate,
      }),
    );

    await expect(verifier(verifyInput())).rejects.toThrow('native-agent-loop:session-unavailable');
    expect(factory).toHaveBeenCalledTimes(1);
    expect(generate).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// D. runPhaseWithParse 会话契约（经 native 消费面）
// ═════════════════════════════════════════════════════════════════════════════

describe('D. runPhaseWithParse 契约 — native 消费侧', () => {
  it('phase1 parse 失败 → 重发轮收 briefRetryPrompt + 上一试消息作 priorMessages（error-feedback 契约经 native 透传，同 conversation 续航）', async () => {
    const { session, loop, loopArgs, loopInputs } = makeScriptedNativeSession([
      {
        status: 'turn_end',
        content: '这不是简报 JSON',
        messages: [nmsg('w-u1', 'user', '自查指令'), nmsg('w-a1', 'assistant', '这不是简报 JSON')],
        rounds: 2,
      },
      {
        status: 'stopped',
        content: PHASE1_CONTENT,
        messages: [nmsg('w-u2', 'user', '重发指令'), nmsg('w-a2', 'assistant', PHASE1_CONTENT)],
        rounds: 1,
      },
      {
        status: 'stopped',
        content: PHASE2_CONTENT,
        messages: [nmsg('w-a3', 'assistant', PHASE2_CONTENT)],
        rounds: 1,
      },
      {
        status: 'stopped',
        content: DECL_CONTENT,
        messages: [nmsg('w-a4', 'assistant', DECL_CONTENT)],
        rounds: 1,
      },
    ]);
    const factory = vi.fn(async () => session);
    const deps = writerNativeDeps({
      createNativeLoop: factory as unknown as CreateNativeAgentLoopSession,
    });
    const node = createWriterNode(deps);

    const result = await node.run(writerInput());

    // 重试不换会话（工厂仍恰一次）；四轮 = 相位一两试 + 正文 + 申报。
    expect(factory).toHaveBeenCalledTimes(1);
    expect(loop).toHaveBeenCalledTimes(4);
    // 重发轮 userPrompt = briefRetryPrompt（回执错误信息，非 blind-retry）。
    expect(loopInputs[1].userPrompt).toContain('你上次的调查简报无法解析为合法简报');
    // 重发轮 priorMessages = 首试全部消息（user + assistant 原文）。
    expect(loopInputs[1].priorMessages?.some((m) => m.id === 'w-u1')).toBe(true);
    expect(loopInputs[1].priorMessages?.some((m) => m.id === 'w-a1')).toBe(true);
    expect(loopArgs[1].stopMarker).toBe('<RESEARCH_BRIEF_READY>');
    expect(loopArgs[1].budget).toBe(Math.min(WRITER_PHASE1_COMPLETE_BRIEF_MAX_ROUNDS, 4)); // 07ff0b76
    // 相位二续会话：priorMessages 含重试产出的简报回合。
    expect(loopInputs[2].priorMessages?.some((m) => m.id === 'w-a2')).toBe(true);
    expect(result.stateKey).toBe('draft.initial');
  });

  it('stopped 与 turn_end 等价：content 可解析即单轮收束进相位二（status 不参与 parse 裁决）', async () => {
    async function runVariant(status: 'stopped' | 'turn_end') {
      const content = status === 'stopped' ? PHASE1_CONTENT : JSON.stringify(VALID_BRIEF);
      const { session, loop, loopInputs } = makeScriptedNativeSession([
        { status, content, messages: [nmsg('w-a1', 'assistant', content)], rounds: 1 },
        {
          status: 'stopped',
          content: PHASE2_CONTENT,
          messages: [nmsg('w-a2', 'assistant', PHASE2_CONTENT)],
          rounds: 1,
        },
        {
          status: 'stopped',
          content: DECL_CONTENT,
          messages: [nmsg('w-a3', 'assistant', DECL_CONTENT)],
          rounds: 1,
        },
      ]);
      const factory = vi.fn(async () => session);
      const deps = writerNativeDeps({
        createNativeLoop: factory as unknown as CreateNativeAgentLoopSession,
      });
      const node = createWriterNode(deps);
      const result = await node.run(writerInput());
      return { loop, loopInputs, result };
    }

    const stopped = await runVariant('stopped');
    const turnEnd = await runVariant('turn_end');

    // 两态同形：相位一均单轮（无重试）→ 三轮总账 + 交付零差。
    expect(stopped.loop).toHaveBeenCalledTimes(3);
    expect(turnEnd.loop).toHaveBeenCalledTimes(3);
    expect(stopped.loopInputs[0].priorMessages).toBeUndefined();
    expect(turnEnd.loopInputs[0].priorMessages).toBeUndefined();
    expect(stopped.result.stateKey).toBe('draft.initial');
    expect(turnEnd.result.stateKey).toBe('draft.initial');
    expect(turnEnd.result.artifact).toEqual(VALID_DRAFT);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// E. skill 指令节点 native gating（executeSkill 车道）
// ═════════════════════════════════════════════════════════════════════════════

describe('E. skill 指令节点 — native gating', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-native-skill-'));
  });

  afterEach(async () => {
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    vi.resetModules();
  });

  /** workflow-mode skill 经自定义 registry 全局册注入（无 scope——syncSkillsForSession
   * 的 replaceAll 只覆写 project scope，全局册技能经 get 回退存活）。 */
  async function makeSkillRegistry() {
    const { SkillRegistry } = await import('../src/skill/runtime/registry');
    const skillRegistry = new SkillRegistry();
    skillRegistry.register({
      format: 'manifest',
      name: 'wf-native-probe',
      description: 'native lane probe skill',
      location: 'x:/skills/wf-native-probe',
      entryPath: 'x:/skills/wf-native-probe/skill.json',
      prompt: '给出章名建议。',
      workflowMode: 'workflow',
      assets: { references: [], scripts: [] },
      workflow: {
        steps: [{ id: 's1', type: 'prompt', content: '请基于现有资料给出三个章名建议。' }],
      },
    });
    return skillRegistry;
  }

  it('supportsNativeModel(undefined)=true → 独立 skill conversation（skill:<sid>:<name>:<uuid>）+ role/requestId/parentSessionId 投影 + outputs 取投影 assistant', async () => {
    const skillRegistry = await makeSkillRegistry();
    const generate = vi.fn<GenerateFn>();
    const { ports, runNativeChild, supportsNativeModel } = makeNativePorts({
      supportsNative: true,
      childText: 'SKILL_NATIVE_OUT',
    });
    const { createWorkflowRuntime } = await import('../src/runtime/workflow');
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports, skillRegistry });
    const session = await runtime.createSession({ agentName: 'creative-director', projectPath });

    const result = await executeSkillFromLiveTurn(
      runtime,
      ports,
      session.id,
      'wf-native-probe',
      '帮我起三个章名',
    );

    // 门探测语义：undefined = 「是否存在可自动选择的非 CLI 缺省」。
    expect(supportsNativeModel).toHaveBeenCalledWith(undefined);
    expect(runNativeChild).toHaveBeenCalledTimes(1);
    expect(generate).not.toHaveBeenCalled();

    const input = runNativeChild.mock.calls[0][0];
    // 每次执行独立 native conversation（key 与父会话身份分离；ToolContext 仍父会话）。
    expect(input.childSessionId.startsWith(`skill:${session.id}:skill:turn:${session.id}:`)).toBe(
      true,
    );
    expect(input.childSessionId).toContain(':wf-native-probe:');
    expect(input.role).toBe('wf-native-probe');
    expect(input.parentSessionId).toBe(session.id);
    expect(input.requestId).toBe(`child:${input.childSessionId}`);
    expect(input.projectPath).toBe(projectPath);
    // taskPrompt = workflow 指令步 content + 项目树 + 用户输入。
    expect(input.taskPrompt).toContain('请基于现有资料给出三个章名建议。');
    expect(input.taskPrompt).toContain('User request:');
    expect(input.taskPrompt).toContain('帮我起三个章名');
    // 交付面：prompt 步产出 = 投影 assistant 文本。
    expect(result.status).toBe('completed');
    expect(result.outputs).toEqual(['SKILL_NATIVE_OUT']);
  });

  it('unsupported native skill model refuses without provider I/O', async () => {
    const skillRegistry = await makeSkillRegistry();
    const generate = vi.fn<GenerateFn>(async () => textRound('SKILL_LEGACY_OUT'));
    const { ports, runNativeChild } = makeNativePorts({ supportsNative: false });
    const { createWorkflowRuntime } = await import('../src/runtime/workflow');
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports, skillRegistry });
    const session = await runtime.createSession({ agentName: 'creative-director', projectPath });

    await expect(
      executeSkillFromLiveTurn(runtime, ports, session.id, 'wf-native-probe', '帮我起三个章名'),
    ).rejects.toThrow('native-agent-loop:model-unsupported');

    expect(runNativeChild).toHaveBeenCalledTimes(1);
    expect(generate).not.toHaveBeenCalled();
  });
});
