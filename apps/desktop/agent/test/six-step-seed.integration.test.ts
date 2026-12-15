import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { parseSkillFile } from '../src/skill/loader';
import { checkMethodologyConsistency, PRODUCES_ROUTE_TABLE } from '../src/skill/methodology';
import { normalizeWorkbenchWriteParameters } from '../src/runtime/toolPolicy';
import type { SessionMessage } from '../src/types';

// ─────────────────────────────────────────────────────────────────────────────
// E9.2 W3：真种子全链集成验证（真文件非 fixture）。
// 种子 = apps/desktop/client/shell/resources/skills/six-step-method（随 app 分发的官方
// 方法论库首例）。本文件只加测试与验证，零 src 改动；发现的缺陷报 finding。
//
// 覆盖面（prd AC / implement.md W3）：
// A. 真种子装载链——loadSkillFromDir / parseSkillFile 全字段（含连字符 allowed-tools）
//    + 正文穿透（D-1 prompt 模式：SKILL.md 正文原样进 skill.prompt）+ D-3 一致性校验。
// B. catalog bundled 发现——setBundledSkillsRoots 注入真根 → source='bundled' +
//    listMethodologies + listSkills 载荷三字段（R6 seam）。
// C. 预载载荷——renderSkillPayload 关键段锚 + 真 skillTool.execute 产出 activeSkill 元数据。
// D. 防抢跑锚——预载消息后 runLoop 工具策略恢复（loop.ts:156 seam 消费真种子）+
//    白名单窄化 + 越面调用机械拦截。
// E. 断点续跑——真 runtime 六问逐轮 Q&A 落 JSONL → 磁盘重载历史完整 + 白名单从盘上历史恢复。
// F. 终章汇编落地路由——produces: scene-design → scene_graph_update / creative_brief_update
//    走通（executeToolFn seam stub）；autoApply 档位强制面分化（FINDING F-1，见 F1/F2 注）。
// ─────────────────────────────────────────────────────────────────────────────

// 跨包真文件定位（cwd 免疫）：mirror dispatch-style-analyzer.test.ts:52 的 fileURLToPath 先例。
const BUNDLED_SKILLS_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../client/shell/resources/skills',
);
const SEED_DIR = path.join(BUNDLED_SKILLS_ROOT, 'six-step-method');
const SEED_ENTRY = path.join(SEED_DIR, 'SKILL.md');
const SEED_REFERENCE = path.join(SEED_DIR, 'references', 'principles-excerpt.md');

// 真种子内容锚（与 SKILL.md 逐字对拍——正文纪律是 D-1 prompt 模式的唯一机械面，
// 这些锚断言「正文穿透装载链原样存活」，种子文案改动时此处应随内容一起改）。
const SEED_ANCHORS = {
  opening: '一问一停',
  noToolsDuringQuestions: '提问期不碰工具',
  finalAssembly: '终章：汇编与落盘',
  assemblyStep: '把六个答案收拢成一条场景动作',
  webnovelRedline: '避免温吞日常和同义换皮',
} as const;

const SEED_FIELDS = {
  name: 'six-step-method',
  appliesTo: '场景设计/新场景起步/场景空转诊断',
  produces: 'scene-design',
  allowedTools: ['scene_graph_update', 'creative_brief_update'],
  permission: undefined,
};

// CR-4：六问/六答全序列（种子六步 = 情绪事件→欲望→困境→解决→行动→反馈）。
// E1 逐轮断言与 F1 真实六答落地面共用同一序列，防两处各写一套漂移。
const SIX_QUESTIONS: readonly string[] = [
  '接住了：大考前夜准考证被调包。这个场景里发生了什么，让主角再也无法待在原处？',
  '第二问：经历这件事之后，主角此刻最想完成的一件事是什么？',
  '第三问：什么在阻止他完成这件事？',
  '第四问：他打算怎么绕过或打碎这个阻碍？',
  '第五问：他真的做了什么？',
  '第六问：这件事过去后，旁观者看到了什么、他自己又明白了什么？',
];
const SIX_ANSWERS: readonly string[] = [
  '第一答：班主任把准考证换成假证，又痛又恨当场要讨回来',
  '第二答：要在开考前拿回真证，一刻都等不了',
  '第三答：手里没证据，换证要班主任点头',
  '第四答：先顺从稳住她，暗地里盯她办公室找原件',
  '第五答：连夜蹲点翻出藏在教案夹里的真证，当面摊牌',
  '第六答：监考老师侧目；他明白有人想毁掉他，也明白不能再独自硬扛',
];

const questionAt = (index: number): string => SIX_QUESTIONS[index] ?? '';
const answerAt = (index: number): string => SIX_ANSWERS[index] ?? '';

// 测试 D/E 复用的最小工具三件：白名单两件 + 白名单外 read 类一件（project_meta）。
// 用 read 类作越面对照是刻意的：suggest 档本来就拦 write 类，read 类被拦才能证明
// 拦截者是 skill 白名单而非档位（错误文案两分支不同——见 toolPolicy.assertToolAllowed）。
function makeProbeTools() {
  const executed: string[] = [];
  const make = (id: string) => ({
    id,
    description: `probe ${id}`,
    parameters: z.object({}),
    execute: vi.fn(async () => {
      executed.push(id);
      return { title: id, output: `${id} executed` };
    }),
  });
  return {
    executed,
    tools: [make('scene_graph_update'), make('creative_brief_update'), make('project_meta')],
  };
}

/** 逐字生成 mock 脚本（sendMessage/runLoop 全链用——mock 只 mock LLM generate，链真跑）。 */
interface ScriptedTurn {
  content: string;
  toolCalls?: Array<{ id: string; name: string; arguments: string }>;
  finishReason?: string;
}

function scriptGenerate(script: ScriptedTurn[], onTools?: (toolIds: string[]) => void) {
  return vi.fn(async (_messages: unknown, _system: unknown, tools: Array<{ id: string }>) => {
    onTools?.(tools.map((tool) => tool.id));
    const next = script.shift();
    if (!next) return { content: '', finishReason: 'stop' as const };
    return { finishReason: 'stop' as const, ...next };
  });
}

describe('six-step-method 真种子全链集成（E9.2 W3）', () => {
  let projectPath = '';
  let homePath = '';

  beforeEach(() => {
    // 守卫：真种子缺失 = 布线断裂（打包通道/目录被删），要响亮失败而非空跑假绿。
    if (!existsSync(SEED_ENTRY)) {
      throw new Error(
        `bundled six-step-method seed not found at "${SEED_ENTRY}" — bundled skills wiring is broken`,
      );
    }
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-sixstep-project-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-sixstep-home-'));
    // homedir 隔离（mirror skill.catalogBundled.test.ts）：防真 home 的 skills.json
    // （如 bundled 包级禁用配置）漏进断言。
    vi.doMock('node:os', async () => {
      const actual = await vi.importActual<typeof import('node:os')>('node:os');
      return {
        ...actual,
        default: {
          ...actual.default,
          homedir: () => homePath,
        },
        homedir: () => homePath,
      };
    });
  });

  afterEach(async () => {
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    rmBestEffort(homePath);
    vi.restoreAllMocks();
    vi.resetModules();
  });

  /**
   * 引入 catalog 并注入真 bundled 根 + 注册 builtin 工具面（mirror batch-integration.test.ts:344）。
   * registry 是模块单例，vi.resetModules 后每测试重新注册（register 为 Map set 幂等）。
   * 全链 sendMessage 测试需要 registry 非空——buildMainRunConfig 的 tools 来自 registry.all()，
   * 空注册 = visibleTools 空 = 工具调用全部 "not found"（测试环境默认不注册，见 chapter-chain.ts:352 注）。
   */
  async function importWiredModules() {
    const catalog = await import('../src/skill/catalog');
    catalog.setBundledSkillsRoots([BUNDLED_SKILLS_ROOT]);
    const { registerBuiltinTools } = await import('../src/tool/builtin');
    registerBuiltinTools();
    return catalog;
  }

  /** 真装载链取出种子（loadSkillFromDir 全字段前置断言收拢，供后续 describe 复用）。 */
  async function loadRealSeed(source: 'bundled' | 'project' = 'bundled') {
    const { loadSkillFromDir } = await import('../src/skill/loadSkillFromDir');
    const outcome = await loadSkillFromDir(SEED_DIR, source);
    expect(outcome.kind).toBe('loaded');
    if (outcome.kind !== 'loaded') throw new Error('seed failed to load');
    return outcome.skill;
  }

  // ── A. 真种子装载链 ──────────────────────────────────────────────────────

  it('A1 真种子三件套在库：SKILL.md + references 原理节选（打包面完整）', () => {
    expect(existsSync(SEED_ENTRY)).toBe(true);
    expect(existsSync(SEED_REFERENCE)).toBe(true);
  });

  it('A2 loadSkillFromDir 全字段解析（含连字符 allowed-tools）+ 正文穿透（D-1）', async () => {
    const skill = await loadRealSeed('bundled');
    expect(skill.name).toBe(SEED_FIELDS.name);
    expect(skill.format).toBe('directory');
    expect(skill.workflowMode).toBe('prompt');
    expect(skill.kind).toBe('methodology');
    expect(skill.appliesTo).toBe(SEED_FIELDS.appliesTo);
    expect(skill.produces).toBe(SEED_FIELDS.produces);
    // 连字符 allowed-tools → allowedTools 数组（loader extractStringList 内联 list 分支）。
    expect(skill.allowedTools).toEqual(SEED_FIELDS.allowedTools);
    expect(skill.permission).toBe(SEED_FIELDS.permission);
    // D-1 prompt 模式：正文（含开场纪律/终章汇编锚）原样穿透装载链进 prompt。
    expect(skill.prompt).toContain(SEED_ANCHORS.opening);
    expect(skill.prompt).toContain(SEED_ANCHORS.finalAssembly);
    expect(skill.prompt).toContain(SEED_ANCHORS.webnovelRedline);
    // 随 skill 分发的 references 进资源清单（载荷 Resources 段数据源）。
    expect(skill.assets.references.some((ref) => ref.endsWith('principles-excerpt.md'))).toBe(true);
  });

  it('A3 parseSkillFile 直读真文件：五字段 + 描述逐字', () => {
    const raw = readFileSync(SEED_ENTRY, 'utf-8');
    const parsed = parseSkillFile(raw, SEED_ENTRY);
    expect(parsed?.name).toBe(SEED_FIELDS.name);
    expect(parsed?.kind).toBe('methodology');
    expect(parsed?.appliesTo).toBe(SEED_FIELDS.appliesTo);
    expect(parsed?.produces).toBe(SEED_FIELDS.produces);
    expect(parsed?.allowedTools).toEqual(SEED_FIELDS.allowedTools);
    expect(parsed?.permission).toBe(SEED_FIELDS.permission);
    expect(parsed?.description).toContain('六步法场景设计');
  });

  it('A4 checkMethodologyConsistency 真种子通过（D-3：词表 produces + 路由表相交非空）', async () => {
    const skill = await loadRealSeed('bundled');
    expect(checkMethodologyConsistency(skill)).toEqual([]);
    // 路由表对 scene-design 的两件写工具 = 种子 allowedTools 全集（对拍防漂移）。
    expect([...PRODUCES_ROUTE_TABLE['scene-design']].sort()).toEqual(
      [...SEED_FIELDS.allowedTools].sort(),
    );
  });

  // ── B. catalog bundled 发现 ─────────────────────────────────────────────

  it('B1 setBundledSkillsRoots 注入真根 → six-step-method source="bundled" 且进 listMethodologies', async () => {
    const { buildSkillCatalog, listMethodologies } = await importWiredModules();
    const catalog = await buildSkillCatalog(projectPath);
    const skill = catalog.byName.get(SEED_FIELDS.name);
    expect(skill?.source).toBe('bundled');
    expect(skill?.kind).toBe('methodology');
    expect(skill?.location).toBe(SEED_DIR);
    expect(listMethodologies(catalog).map((entry) => entry.name)).toContain(SEED_FIELDS.name);
  });

  it('B2 runtime.listSkills 载荷携带 kind/appliesTo/produces/source（R6 seam 真种子可达）', async () => {
    await importWiredModules();
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async () => ({ content: '', finishReason: 'stop' as const })),
    });
    const skills = await runtime.listSkills(projectPath);
    const listed = skills.find((entry) => entry.name === SEED_FIELDS.name);
    expect(listed).toMatchObject({
      source: 'bundled',
      kind: 'methodology',
      appliesTo: SEED_FIELDS.appliesTo,
      produces: SEED_FIELDS.produces,
    });
  });

  // ── C. 预载载荷 ─────────────────────────────────────────────────────────

  it('C1 renderSkillPayload 含开场纪律 / 终章汇编 / 工具路由 / 资源清单锚', async () => {
    const skill = await loadRealSeed('bundled');
    const { renderSkillPayload } = await import('../src/skill/payload');
    const payload = renderSkillPayload(skill);
    expect(payload).toContain(`# Skill: ${SEED_FIELDS.name}`);
    expect(payload).toContain('## Instructions');
    expect(payload).toContain(SEED_ANCHORS.opening);
    expect(payload).toContain(SEED_ANCHORS.noToolsDuringQuestions);
    expect(payload).toContain(SEED_ANCHORS.finalAssembly);
    expect(payload).toContain(SEED_ANCHORS.assemblyStep);
    expect(payload).toContain(SEED_ANCHORS.webnovelRedline);
    // 落地路由在载荷里对 LLM 可见（终章指引点名的两件写工具）。
    expect(payload).toContain('- scene_graph_update');
    expect(payload).toContain('- creative_brief_update');
    expect(payload).toContain('references/principles-excerpt.md');
  });

  it('C2 真 skillTool.execute 产出载荷 + activeSkill 元数据（预载消息的真实形状）', async () => {
    const skill = await loadRealSeed('bundled');
    const { skillTool } = await import('../src/tool/skill');
    const { renderSkillPayload } = await import('../src/skill/payload');
    const loadSkill = vi.fn(async () => skill);
    const result = await skillTool.execute({ name: SEED_FIELDS.name }, {
      sessionId: 'sess-c2',
      projectPath,
      abort: new AbortController().signal,
      skillExecutor: { loadSkill },
      questionChannel: { register: vi.fn() },
    } as unknown as Parameters<typeof skillTool.execute>[1]);
    // R5-B R3 落点二：methodology kind 装载结果尾部追发首问即时指令（近因补强，语义与
    // 纪律段单源对齐——methodologyDiscipline.METHODOLOGY_FIRST_QUESTION_DIRECTIVE）。
    const { METHODOLOGY_FIRST_QUESTION_DIRECTIVE } = await import(
      '../src/runtime/methodologyDiscipline'
    );
    expect(result.output).toBe(
      `${renderSkillPayload(skill)}\n\n${METHODOLOGY_FIRST_QUESTION_DIRECTIVE}`,
    );
    expect(result.metadata?.activeSkill).toMatchObject({
      name: SEED_FIELDS.name,
      allowedTools: SEED_FIELDS.allowedTools,
      permission: SEED_FIELDS.permission,
    });
    expect(loadSkill).toHaveBeenCalledWith('sess-c2', SEED_FIELDS.name);
  });

  // ── D. 防抢跑锚（runLoop seam mock——mirror loop.ts:156 机制）────────────

  it('D1 预载后 runLoop 工具面窄化为白名单 + 越面调用机械拦 + :156 seam 消费真种子', async () => {
    const skill = await loadRealSeed('bundled');
    const { skillTool } = await import('../src/tool/skill');
    const { runGatewayPolicyFixture: runPolicyFixture } = await import('./scriptedNativeFixtures');
    const probes = makeProbeTools();

    // 真工具产出预载消息对（assistant toolCalls + tool activeSkill 元数据）。
    const loadSkill = vi.fn(async () => skill);
    const toolResult = await skillTool.execute({ name: SEED_FIELDS.name }, {
      sessionId: 'sess-d1',
      projectPath,
      abort: new AbortController().signal,
      skillExecutor: { loadSkill },
      questionChannel: { register: vi.fn() },
    } as unknown as Parameters<typeof skillTool.execute>[1]);
    const messages: SessionMessage[] = [
      {
        id: 'u1',
        role: 'user',
        content: '灵感：高考前夜他发现自己的准考证被人调了包',
        createdAt: Date.now(),
      },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'tc1', name: 'skill', arguments: JSON.stringify({ name: SEED_FIELDS.name }) },
        ],
        createdAt: Date.now(),
      },
      {
        id: 't1',
        role: 'tool',
        content: toolResult.output,
        toolResults: [
          {
            toolCallId: 'tc1',
            toolName: 'skill',
            output: toolResult.output,
            metadata: toolResult.metadata,
          },
        ],
        createdAt: Date.now(),
      },
      {
        id: 'u2',
        role: 'user',
        content: '第一答：班主任把准考证换成假证，又痛又恨当场要讨回来',
        createdAt: Date.now(),
      },
    ];

    const capturedToolIds: string[][] = [];
    const result = await runPolicyFixture({
      sessionId: 'sess-d1',
      projectPath,
      messages,
      systemPrompt: 'sys',
      tools: probes.tools as never[],
      maxSteps: 5,
      generate: (async (_messages: unknown, _system: unknown, tools: Array<{ id: string }>) => {
        capturedToolIds.push(tools.map((tool) => tool.id));
        if (capturedToolIds.length === 1) {
          // 模拟 LLM 违反「提问期不碰工具」纪律去调白名单外的读工具。
          return {
            content: '',
            toolCalls: [{ id: 'rogue1', name: 'project_meta', arguments: '{}' }],
            finishReason: 'tool-use',
          };
        }
        return { content: '第二问：主角此刻最想完成的一件事是什么？', finishReason: 'stop' };
      }) as never,
      abort: new AbortController().signal,
      skillExecutor: { loadSkill },
    });

    // loop.ts:156：runLoop 入口从消息历史解析 activeSkill 并经 skillExecutor.loadSkill 重解析。
    expect(loadSkill).toHaveBeenCalledWith('sess-d1', SEED_FIELDS.name);
    // 种子声明 permission: suggest（非 execution 授权作用域）→ diff 写工具在讨论/suggest 态均不可见；
    // 越面读工具 project_meta 被 activeSkill 白名单机械拦，技能工具零执行。
    expect(capturedToolIds.length).toBe(2);
    for (const ids of capturedToolIds) {
      expect(ids).toEqual([]);
    }
    // 越面调用被机械拦（read 类——拦截者是 skill 白名单非档位），技能工具零执行。
    const rogue = result.find(
      (msg) => msg.role === 'tool' && msg.toolResults?.[0]?.toolName === 'project_meta',
    );
    expect(
      rogue?.content.startsWith('Error: tool "project_meta" is not allowed by active skill'),
    ).toBe(true);
    expect(probes.executed).toEqual([]);
  });

  // ── E. 断点续跑（真 runtime + JSONL 磁盘重载）───────────────────────────

  it('E1 六问逐轮全链（CR-4）：每问 turn 终于问句 + 后问上下文含前答 + 终章在第 6 答后', async () => {
    await importWiredModules();
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { loadMessagesFromFile } = await import('../src/agent/persistence');

    // 逐轮捕获 generate 入参（序列化 messages）：第 n 轮（产第 n 问）的历史必含前 n-1 答
    // 全部原文、不含第 n 答及之后——「已答带入」是 D-1 prompt 模式提问序列的机械面。
    const generateCalls: string[] = [];
    let step = 0;
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async (messages: unknown) => {
        generateCalls.push(JSON.stringify(messages));
        const current = step;
        step += 1;
        if (current < SIX_QUESTIONS.length) {
          return {
            content: questionAt(current),
            toolCalls: [
              {
                id: `six-step-question-${current}`,
                name: 'ask_author',
                arguments: JSON.stringify({ question: questionAt(current) }),
              },
            ],
            finishReason: 'tool-use' as const,
          };
        }
        // 第 7 轮：六答齐全后的终章（六步法收尾后 workflow auto-continue 会发 1 次补救确认轮）。
        return {
          content: '终章：六答已收拢成场景草案，待你审核后落盘。',
          finishReason: 'stop' as const,
        };
      }),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });

    const pending = runtime.sendMessage({
      sessionId: session.id,
      content: '/skill six-step-method 高考前夜他发现自己的准考证被人调了包',
    });
    for (let round = 0; round < SIX_ANSWERS.length; round += 1) {
      await vi.waitFor(() => expect(runtime.listPendingQuestions(session.id)).toHaveLength(1), {
        timeout: 10_000,
      });
      const question = runtime.listPendingQuestions(session.id)[0]!;
      expect(question.question).toBe(questionAt(round));
      expect(generateCalls).toHaveLength(round + 1); // No next question before the author submits.
      runtime.resolveQuestion(session.id, question.questionId, {
        kind: 'write',
        text: answerAt(round),
      });
    }
    await pending;

    // generate 恰 8 轮：六问 + 终章 + 1 次 methodology auto-continue 收尾确认轮。
    expect(generateCalls).toHaveLength(SIX_QUESTIONS.length + 2);

    // 后问上下文含前答：生成第 n 问时历史含第 1..n-1 答原文，且不含第 n 答及之后。
    for (let round = 0; round < SIX_QUESTIONS.length; round += 1) {
      for (let prior = 0; prior < round; prior += 1) {
        expect(generateCalls[round]).toContain(answerAt(prior));
      }
      expect(generateCalls[round]).not.toContain(answerAt(round));
    }
    // 终章轮上下文含全部六答。
    for (const answer of SIX_ANSWERS) {
      expect(generateCalls[SIX_QUESTIONS.length]).toContain(answer);
    }

    // 真重载路径（session.ts loadSession 同源）：直接读盘，非内存 map。
    const disk = loadMessagesFromFile(projectPath, session.id);
    expect(disk.length).toBeGreaterThan(0);
    const visible = disk.filter((msg) => msg.kind !== 'session_state_note');
    // 序列：user(/skill) → assistant(skill toolCall) → tool(activeSkill) → 六轮「问→答」→ assistant(终章) → assistant(auto-continue 确认终章)。
    expect(visible.map((msg) => msg.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'tool',
      'assistant',
      'tool',
      'assistant',
      'tool',
      'assistant',
      'tool',
      'assistant',
      'tool',
      'assistant',
      'tool',
      'assistant',
      'assistant',
    ]);
    expect(visible[0]?.content).toContain('/skill');
    expect(visible[0]?.content).toContain('six-step-method');
    const preloadTool = visible[2];
    expect(preloadTool?.toolResults?.[0]?.metadata).toMatchObject({
      activeSkill: {
        name: SEED_FIELDS.name,
        allowedTools: SEED_FIELDS.allowedTools,
      },
    });
    expect(
      (
        preloadTool?.toolResults?.[0]?.metadata as
          | { activeSkill?: { permission?: unknown } }
          | undefined
      )?.activeSkill?.permission,
    ).toBeUndefined();
    // skill 正文经 JSON 序列化往返存活（长正文持久化不丢——断点续跑/重开进程的持久化侧前提）。
    expect(preloadTool?.content).toContain(SEED_ANCHORS.opening);
    expect(preloadTool?.content).toContain(SEED_ANCHORS.finalAssembly);
    // 每问 turn 终于问句（问完即停，等用户答——D-1 prompt 模式行为等价锚）。
    for (let round = 0; round < SIX_QUESTIONS.length; round += 1) {
      const questionMessage = visible[3 + round * 2];
      expect(questionMessage?.role).toBe('assistant');
      expect(questionMessage?.content).toBe(questionAt(round));
      expect(questionMessage?.content.endsWith('？')).toBe(true);
    }
    // 每答逐字落历史（累积面 = 会话历史，JSONL 全量在盘）。
    for (let round = 0; round < SIX_ANSWERS.length; round += 1) {
      expect(visible[4 + round * 2]?.toolResults?.[0]?.metadata).toMatchObject({
        authorAnswer: { kind: 'write', text: answerAt(round) },
      });
    }
    // 终章在第 6 答之后收尾。
    const last = visible[visible.length - 1];
    expect(last?.role).toBe('assistant');
    expect(last?.content).toContain('终章');
  });

  it('E2 盘上历史直接恢复白名单策略（重开进程 → :156 seam 从 JSONL 恢复工具策略）', async () => {
    await importWiredModules();
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { loadMessagesFromFile } = await import('../src/agent/persistence');
    const { runGatewayPolicyFixture: runPolicyFixture } = await import('./scriptedNativeFixtures');
    const runtime = createWorkflowRuntime({
      generate: scriptGenerate([
        { content: '这个场景里发生了什么，让主角再也无法待在原处？' },
        { content: '第二问：主角此刻最想完成的一件事是什么？' },
      ]),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.sendMessage({
      sessionId: session.id,
      content: '/skill six-step-method 高考前夜他发现自己的准考证被人调了包',
    });
    await runtime.sendMessage({
      sessionId: session.id,
      content: '第一答：班主任把准考证换成假证，又痛又恨当场要讨回来',
    });

    const disk = loadMessagesFromFile(projectPath, session.id);
    expect(disk.length).toBeGreaterThan(0);
    const probes = makeProbeTools();
    const capturedToolIds: string[][] = [];
    await runPolicyFixture({
      sessionId: session.id,
      projectPath,
      messages: disk,
      systemPrompt: 'sys',
      tools: probes.tools as never[],
      maxSteps: 3,
      generate: (async (_messages: unknown, _system: unknown, tools: Array<{ id: string }>) => {
        capturedToolIds.push(tools.map((tool) => tool.id));
        return { content: '第三问：什么在阻止他完成这件事？', finishReason: 'stop' };
      }) as never,
      abort: new AbortController().signal,
      // 真 runtime 作 skillExecutor：loadSkill 走真 catalog（bundled 根 → 种子）——
      // 非内存残留，恢复面 = 盘上历史 + 真 catalog 解析。
      skillExecutor: runtime as never,
    });
    expect(capturedToolIds.length).toBeGreaterThan(0);
    // 恢复后的 activeSkill（permission: suggest）在非 execution 作用域收窄 diff/write 与白名单外工具。
    for (const ids of capturedToolIds) {
      expect(ids).toEqual([]);
    }
  });

  // ── F. 终章汇编落地路由（produces: scene-design → 无 execution 作用域时机械拦）──

  /** 轮询等 pending 提问（mirror forced-choice-integration 同名助手——挂起登记是异步面）。 */
  async function waitForPendingQuestion(
    list: () => Array<{ questionId: string; question: string }>,
    options: { deadlineMs?: number; turnPromise?: Promise<unknown> } = {},
  ): Promise<{ questionId: string; question: string }> {
    const deadlineMs = options.deadlineMs ?? 20_000;
    let settledEarly: { kind: 'resolved' } | { kind: 'rejected'; error: unknown } | undefined;
    let done = false;
    if (options.turnPromise) {
      options.turnPromise.then(
        () => {
          if (!done) settledEarly = { kind: 'resolved' };
        },
        (error: unknown) => {
          if (!done) settledEarly = { kind: 'rejected', error };
        },
      );
    }
    const deadline = Date.now() + deadlineMs;
    try {
      for (;;) {
        const pending = list();
        if (pending.length > 0) return pending[0]!;
        if (settledEarly) {
          if (settledEarly.kind === 'rejected') {
            throw new Error(
              `turn rejected before pending question appeared: ${settledEarly.error instanceof Error ? settledEarly.error.message : String(settledEarly.error)}`,
            );
          }
          throw new Error('turn completed before pending question appeared');
        }
        if (Date.now() > deadline) throw new Error('pending question did not appear in time');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      done = true;
    }
  }

  it('F1 终章草案在未授 execution 作用域时被机械拦截（零越权直写 + 报错回灌会话历史）', async () => {
    await importWiredModules();
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { loadMessagesFromFile } = await import('../src/agent/persistence');
    const { setExecuteToolFn } = await import('../src/tool/remote');

    const INSPIRATION = '高考前夜他发现自己的准考证被人调了包';
    const SUMMARY_MARKER = '准考证被人调包';
    const recorded: Array<{ toolId: string; params: Record<string, unknown> }> = [];
    setExecuteToolFn(async (toolId, params) => {
      recorded.push({ toolId, params: params as Record<string, unknown> });
      if (toolId === 'scene_graph_update') {
        return { title: 'scene_graph_update', output: '场景动作已提交，等待审核' };
      }
      return { title: toolId, output: '灵感已入档，等待审核' };
    });

    const generateToolIds: string[][] = [];
    const runtime = createWorkflowRuntime({
      generate: scriptGenerate(
        [
          ...SIX_QUESTIONS.map((content, index) => ({
            content: '',
            finishReason: 'tool-use' as const,
            toolCalls: [
              {
                id: `q${index + 1}`,
                name: 'ask_author',
                arguments: JSON.stringify({ question: content }),
              },
            ],
          })),
          {
            content: '',
            finishReason: 'tool-use',
            toolCalls: [
              {
                id: 'sg1',
                name: 'scene_graph_update',
                arguments: JSON.stringify({
                  actions: [
                    {
                      op: 'add_scene',
                      scene: {
                        id: '调包之夜',
                        title: '调包之夜',
                        summary: `高考前夜${SUMMARY_MARKER}，主角又痛又恨当场追查，盯出调包者的行动规律后当面对质拿回证件，收获旁人侧目与一个新悬念`,
                        outcomeType: '惨胜',
                        pacingRole: '高潮',
                        assetRefs: [],
                      },
                    },
                  ],
                  autoApply: true,
                }),
              },
              {
                id: 'cb1',
                name: 'creative_brief_update',
                arguments: JSON.stringify({
                  updates: { rawRequirement: INSPIRATION },
                  autoApply: true,
                }),
              },
            ],
          },
          {
            content: '场景草案已收拢，需授权执行作用域后落盘。',
            finishReason: 'tool-use' as const,
            toolCalls: [
              {
                id: 'p-final',
                name: 'present_result',
                arguments: JSON.stringify({ awaiting_intent_confirmation: false }),
              },
            ],
          },
          { content: '场景草案已收拢，需授权执行作用域后落盘。' },
        ],
        (toolIds) => generateToolIds.push(toolIds),
      ),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath, mode: 'discussion' });

    const turnDone = runtime.sendMessage({
      sessionId: session.id,
      content: `/skill six-step-method ${INSPIRATION}`,
    });
    for (const answer of SIX_ANSWERS) {
      const pending = await waitForPendingQuestion(() => runtime.listPendingQuestions(session.id), {
        turnPromise: turnDone,
      });
      runtime.resolveQuestion(session.id, pending.questionId, { kind: 'write', text: answer });
    }
    await turnDone;

    // 未授 execution 作用域且技能声明 permission: suggest → 两件写工具均被机械拦截，零远端执行。
    const writeCalls = recorded.filter(
      (call) => call.toolId === 'scene_graph_update' || call.toolId === 'creative_brief_update',
    );
    expect(writeCalls).toEqual([]);

    const disk = loadMessagesFromFile(projectPath, session.id);
    const toolMessages = disk.flatMap((msg) => msg.toolResults ?? []);
    const sceneResult = toolMessages.find((entry) => entry.toolName === 'scene_graph_update');
    const briefResult = toolMessages.find((entry) => entry.toolName === 'creative_brief_update');
    expect(sceneResult?.output).toContain('requires an authorized execution scope');
    expect(briefResult?.output).toContain('requires an authorized execution scope');

    // 全 runtime 白名单窄化锚：预载后各 generate 轮不含越面读/写件。
    expect(generateToolIds.length).toBeGreaterThan(0);
    for (const toolIds of generateToolIds) {
      expect(toolIds).not.toContain('project_meta');
      expect(toolIds).not.toContain('write_file');
      expect(toolIds).not.toContain('scene_graph_update');
      expect(toolIds).not.toContain('creative_brief_update');
    }
  });

  it('F2 normalizeWorkbenchWriteParameters 对种子工具载荷形状的覆盖面', () => {
    expect(
      normalizeWorkbenchWriteParameters('scene_graph_update', { actions: [] }, 'execution'),
    ).toMatchObject({ autoApply: true });
    expect(
      normalizeWorkbenchWriteParameters('creative_brief_update', { updates: {} }, 'execution'),
    ).toMatchObject({ autoApply: true });
    expect(
      normalizeWorkbenchWriteParameters('scene_graph_update', { autoApply: true }, 'discussion'),
    ).toMatchObject({ autoApply: false });
    expect(
      normalizeWorkbenchWriteParameters('creative_brief_update', { autoApply: true }, 'suggest'),
    ).toMatchObject({ autoApply: false });
    expect(
      normalizeWorkbenchWriteParameters(
        'creative_brief_update',
        { autoApply: true },
        'execution',
        'suggest',
      ),
    ).toMatchObject({ autoApply: false });
  });
});
