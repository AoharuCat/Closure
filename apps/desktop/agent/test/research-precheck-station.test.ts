import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { SessionMessage } from '../src/types';
import { rmBestEffort } from './rmBestEffort';
import { nativeJudgmentPorts } from './nativeJudgmentFixture';

// ─────────────────────────────────────────────────────────────────────────────
// E9.6 W4（design D4.2）：真实性预检判定站 + 信号行——workflow 级 end-to-end
//（mirror methodology-proposal-station.test.ts 断言形态；mock 只 mock generate，
// 判定调用按 opts.taskType='research-precheck' 分流）。
// 覆盖：时机门（材料空跳过 / 同指纹跳过 / 变化重燃含 kaogu 策展重燃）/ 信号行两态
//（成功排序+纪律 / 降级零占位）/ 桥车道整站跳过 / 克制指纹落盘 + S7 幂等早退双写点。
// ─────────────────────────────────────────────────────────────────────────────

const REC_ANCHOR = '查证建议（真实性预检判定）';
const RESTRAINT_ANCHOR = '婉拒过就不再提';
const RESEARCH_TASK_TYPE = 'research-precheck';
const METHODOLOGY_TASK_TYPE = 'methodology-judge';

interface CapturedTurn {
  system: string;
  note: SessionMessage | undefined;
}

interface GenerateOptsShape {
  taskType?: string;
}

describe('9.6 W4 — 真实性预检判定站（时机门 + 信号行两态 + 克制指纹）', () => {
  let projectPath = '';
  let homePath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-research-precheck-project-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-research-precheck-home-'));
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
    const { registry } = await import('../src/tool/registry');
    registry.__clearForTest();
    const { __clearResearchRecommendationCachesForTest } = await import(
      '../src/runtime/researchRecommendation'
    );
    __clearResearchRecommendationCachesForTest();
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    rmBestEffort(homePath);
    vi.restoreAllMocks();
    vi.resetModules();
  });

  function writeProjectYaml(doc: Record<string, unknown>): void {
    writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(doc), 'utf8');
  }

  function lastNote(session: { messages: SessionMessage[] }): SessionMessage | undefined {
    return [...session.messages].reverse().find((m) => m.kind === 'session_state_note');
  }

  /**
   * 判定捕获 runtime：research-precheck 车道回 researchJson（捕获考卷），methodology-judge
   * 车道回 not-json（降级——本文件不涉方法论面），runLoop 车道回纯文本并捕获。
   */
  async function makeResearchRuntime(researchJson: string) {
    const captured: CapturedTurn[] = [];
    const judgePrompts: string[] = [];
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const generate = vi.fn(
      async (
        messages: SessionMessage[],
        system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: GenerateOptsShape,
      ) => {
        if (opts?.taskType === RESEARCH_TASK_TYPE) {
          judgePrompts.push(String(messages[0]?.content ?? ''));
          return { content: researchJson, finishReason: 'stop' as const };
        }
        if (opts?.taskType === METHODOLOGY_TASK_TYPE) {
          return { content: 'not-json', finishReason: 'stop' as const };
        }
        captured.push({
          system: String(system),
          note: messages.find((m) => m.content.includes('<session_state readonly="true">')),
        });
        return { content: '收到', finishReason: 'stop' as const };
      },
    );
    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    return { captured, judgePrompts, runtime, session };
  }

  const VALID_RESEARCH_JSON = JSON.stringify({
    suggestions: [
      {
        domain: '医学',
        point: '现代急诊抢救流程与手法',
        covered: false,
        reason: '主角是急诊医生，抢救场面是核心场面',
      },
      {
        domain: '历史',
        point: '宋代太医署官制',
        covered: true,
        reason: '已有考据条目覆盖，供作者知晓覆盖现状',
      },
    ],
  });

  it('成功态：排序建议（域+点+已覆盖/还缺+理由）+ leader 纪律（点头才派 / kaogu 策展 / 婉拒克制）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '都市文写急诊科女医生' } });

    const { captured } = await makeResearchRuntime(VALID_RESEARCH_JSON).then(async (ctx) => {
      await ctx.runtime.sendMessage({ sessionId: ctx.session.id, content: '写点什么' });
      return ctx;
    });

    expect(captured).toHaveLength(1);
    const note = captured[0]?.note?.content ?? '';
    expect(note).toContain(REC_ANCHOR);
    expect(note).toContain('1.『医学』现代急诊抢救流程与手法（还缺考据）');
    expect(note).toContain('2.『历史』宋代太医署官制（已有考据覆盖）');
    expect(note).toContain('作者点头才派研究员');
    expect(note).toContain("craft_type='kaogu'");
    expect(note).toContain('sourceUrl');
    expect(note).toContain('建议是提醒不是门槛');
    expect(note).toContain(RESTRAINT_ANCHOR);
  });

  it('时机门材料空：无灵感/设定卡/集纲 → 零判定调用零信号行（零回归锚）', async () => {
    writeProjectYaml({ name: 'Test' });

    const { captured, judgePrompts } = await makeResearchRuntime(VALID_RESEARCH_JSON).then(
      async (ctx) => {
        await ctx.runtime.sendMessage({ sessionId: ctx.session.id, content: '写点什么' });
        return ctx;
      },
    );
    expect(judgePrompts).toHaveLength(0);
    expect(captured[0]?.note?.content ?? '').not.toContain(REC_ANCHOR);
  });

  it('考卷四输入在场：灵感原文 + 设定卡摘要 + 集纲标题进考卷（kaogu 对照「暂无命中」段同载）', async () => {
    writeProjectYaml({
      name: 'Test',
      creative_brief: { rawRequirement: '都市文写急诊科女医生' },
      asset_cards: [
        { id: 'a1', type: 'character', name: '林晚', summary: '急诊科住院医师', tier: 'core' },
      ],
      episode_outlines: [{ id: 'e1', index: 0, title: '第一集 深夜急诊' }],
    });

    const { judgePrompts } = await makeResearchRuntime(VALID_RESEARCH_JSON).then(async (ctx) => {
      await ctx.runtime.sendMessage({ sessionId: ctx.session.id, content: '写点什么' });
      return ctx;
    });
    const exam = judgePrompts[0] ?? '';
    expect(exam).toContain('都市文写急诊科女医生');
    expect(exam).toContain('林晚（核心卡：急诊科住院医师）');
    expect(exam).toContain('第一集 深夜急诊');
    expect(exam).toContain('· （暂无命中）'); // query_craft 未注册（测试环境）→ 合法空对照
  });

  it('同指纹二次 turn 零判定调用 + 信号行不重提 + session 克制指纹写点', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '都市文写急诊科女医生' } });

    const { captured, judgePrompts, runtime, session } =
      await makeResearchRuntime(VALID_RESEARCH_JSON);
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    expect(judgePrompts).toHaveLength(1);
    expect(captured[0]?.note?.content).toContain(REC_ANCHOR);
    expect(session.researchRecFingerprint).toMatch(/^[0-9a-f]{64}$/);

    // 轮 2（同指纹——项目零变化）：克制门拦 → 零判定调用；快照行撤。
    await runtime.sendMessage({ sessionId: session.id, content: '再聊两句' });
    expect(judgePrompts).toHaveLength(1);
    expect(lastNote(session)?.content).not.toContain(REC_ANCHOR);
  });

  it('材料变化重燃：新增设定卡 → 指纹变 → 再判定（新卡进考卷）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '都市文写急诊科女医生' } });

    const { judgePrompts, runtime, session } = await makeResearchRuntime(VALID_RESEARCH_JSON);
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    expect(judgePrompts).toHaveLength(1);

    writeProjectYaml({
      name: 'Test',
      creative_brief: { rawRequirement: '都市文写急诊科女医生' },
      asset_cards: [{ id: 'a1', type: 'location', name: '仁济医院', summary: '三甲综合医院' }],
    });
    await runtime.sendMessage({ sessionId: session.id, content: '继续推进' });
    expect(judgePrompts).toHaveLength(2); // 指纹变 → 再判定
    expect(judgePrompts[1]).toContain('仁济医院');
  });

  it('kaogu 策展重燃：query_craft 命中变化 → 指纹变 → 再判定（考卷对照段携带命中）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '都市文写急诊科女医生' } });
    const { registry } = await import('../src/tool/registry');
    const { defineTool } = await import('../src/tool/define');
    const { invalidateKaoguCoverageCache } = await import('../src/runtime/researchRecommendation');
    let stubOutput = '';
    registry.register(
      defineTool({
        id: 'query_craft',
        description: 'stub',
        parameters: z.object({}),
        execute: (async () => ({
          title: 'craft',
          output: stubOutput,
          metadata: { count: stubOutput ? 1 : 0 },
        })) as never,
      }),
    );

    const { judgePrompts, runtime, session } = await makeResearchRuntime(VALID_RESEARCH_JSON);
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    expect(judgePrompts).toHaveLength(1);
    expect(judgePrompts[0]).toContain('· （暂无命中）');

    // 模拟策展：kaogu 命中出现（craft KB 新考据条目）。app 路径 = save_craft_doc(craft_type=kaogu)
    // 完成 → loop.ts 完成层钩子清覆盖 TTL 缓存（09-25 CR 批 CR-1②写穿失效）——此处直接调
    // invalidateKaoguCoverageCache 等效模拟（不清缓存则 TTL 命中旧空对照、指纹不变不重燃）。
    stubOutput = '· 急诊抢救流程考据（来源：https://example.com/er）';
    invalidateKaoguCoverageCache();
    await runtime.sendMessage({ sessionId: session.id, content: '继续' });
    expect(judgePrompts).toHaveLength(2);
    expect(judgePrompts[1]).toContain('急诊抢救流程考据');
  });

  it('降级态零占位：判定双失败 → 无信号行（与 9.5 降级行不同形——失败静默优于噪音）+ turn 照常', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '都市文写急诊科女医生' } });

    const { captured, judgePrompts, runtime, session } = await makeResearchRuntime('not-json');
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });

    expect(judgePrompts).toHaveLength(2); // 重试一次后仍败（考卷双捕获）
    expect(captured).toHaveLength(1); // turn 装配照常（runLoop 恰一次）
    expect(captured[0]?.note?.content ?? '').not.toContain(REC_ANCHOR);
    expect(session.researchRecFingerprint).toBeUndefined(); // 降级不写克制指纹
  });

  it('克制指纹落盘面：判定成功 → meta.json 含 researchRecFingerprint（重启重载依据）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '都市文写急诊科女医生' } });

    const { runtime, session } = await makeResearchRuntime(VALID_RESEARCH_JSON);
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    const fingerprint = session.researchRecFingerprint;
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);

    const metaPath = path.join(
      projectPath,
      WORKSPACE_DIRECTORY_NAME,
      'sessions',
      `${session.id}.meta.json`,
    );
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { researchRecFingerprint?: string };
    expect(meta.researchRecFingerprint).toBe(fingerprint);
  });

  it('S7 幂等早退双写点：克制指纹内存丢失（崩溃缝重放形）+ 缓存命中 → 同快照早退仍落盘', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '都市文写急诊科女医生' } });

    const { judgePrompts, runtime, session } = await makeResearchRuntime(VALID_RESEARCH_JSON);
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    const fingerprint = session.researchRecFingerprint;
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    // 落盘后抹掉内存值（模拟 meta 未写即崩 / 会话重载前的重放窗）。
    session.researchRecFingerprint = undefined;

    await runtime.sendMessage({ sessionId: session.id, content: '再聊两句' });
    // 缓存命中 ok（模块级）→ judged → 行进 snapshot；项目零变化 → 同快照同注记 → 幂等早退；
    // S7：researchRestraintDirty 在早退分支仍 persistSession——指纹回内存且盘上有值。
    expect(session.researchRecFingerprint).toBe(fingerprint);
    const metaPath = path.join(
      projectPath,
      WORKSPACE_DIRECTORY_NAME,
      'sessions',
      `${session.id}.meta.json`,
    );
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { researchRecFingerprint?: string };
    expect(meta.researchRecFingerprint).toBe(fingerprint);
    // 缓存命中路径零新判定调用（judgePrompts 仍 1——首轮的考卷）。
    expect(judgePrompts).toHaveLength(1);
  });

  // ── 09-25 CR 批 CR-1③：kaogu 覆盖 TTL 缓存命中 → 信号行新鲜度标注 ──

  it('CR-1③：覆盖 TTL 缓存命中 turn（材料变指纹变重判）→ 信号行注「考据覆盖快照 · N 分钟前 · 新收藏即时计入」；新鲜检索 turn 无注', async () => {
    writeProjectYaml({
      name: 'Test',
      creative_brief: { rawRequirement: '都市文写急诊科女医生' },
      asset_cards: [{ id: 'a1', type: 'character', name: '林晚', summary: '急诊科住院医师' }],
    });
    const { registry } = await import('../src/tool/registry');
    const { defineTool } = await import('../src/tool/define');
    let craftCalls = 0;
    registry.register(
      defineTool({
        id: 'query_craft',
        description: 'stub',
        parameters: z.object({}),
        execute: (async () => {
          craftCalls += 1;
          return { title: '', output: '· 急诊抢救流程考据', metadata: { count: 1 } };
        }) as never,
      }),
    );

    const { runtime, session } = await makeResearchRuntime(VALID_RESEARCH_JSON);
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    expect(craftCalls).toBe(1); // 新鲜检索
    const note1 = lastNote(session)?.content ?? '';
    expect(note1).toContain(REC_ANCHOR);
    expect(note1).not.toContain('考据覆盖快照'); // 新鲜检索无快照龄注

    // 材料元信息变（卡 tier 升为 core）→ 指纹变 → 重判；检索键（rawRequirement + 卡名/摘要）不变 → TTL 缓存命中。
    writeProjectYaml({
      name: 'Test',
      creative_brief: { rawRequirement: '都市文写急诊科女医生' },
      asset_cards: [
        { id: 'a1', type: 'character', name: '林晚', summary: '急诊科住院医师', tier: 'core' },
      ],
    });
    await runtime.sendMessage({ sessionId: session.id, content: '继续推进' });
    expect(craftCalls).toBe(1); // TTL 内同键命中零重复检索
    const note2 = lastNote(session)?.content ?? '';
    expect(note2).toContain(REC_ANCHOR);
    expect(note2).toContain('考据覆盖快照');
    expect(note2).toContain('分钟前');
    expect(note2).toContain('新收藏即时计入');
  });

  // ── 09-25 CR 批 CR-1④：显式刷新命令 → 无视 TTL 与克制指纹强制重判 ──

  it('CR-1④：命令短语「刷新查证推荐」→ 无视克制指纹与判定 ok 缓存强制重判 + 覆盖缓存失效重检索；信号行纪律句带命令提示', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '都市文写急诊科女医生' } });
    const { registry } = await import('../src/tool/registry');
    const { defineTool } = await import('../src/tool/define');
    let craftCalls = 0;
    registry.register(
      defineTool({
        id: 'query_craft',
        description: 'stub',
        parameters: z.object({}),
        execute: (async () => {
          craftCalls += 1;
          return { title: '', output: '', metadata: { count: 0 } };
        }) as never,
      }),
    );

    const { judgePrompts, runtime, session } = await makeResearchRuntime(VALID_RESEARCH_JSON);
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    expect(judgePrompts).toHaveLength(1);
    expect(craftCalls).toBe(1);

    // 同指纹普通 turn：克制门拦 → 零新判定（fetch 走 TTL 缓存零检索）。
    await runtime.sendMessage({ sessionId: session.id, content: '再聊两句' });
    expect(judgePrompts).toHaveLength(1);
    expect(craftCalls).toBe(1);

    // 命令短语 turn：强制重判（绕克制指纹 + ok 缓存）+ 覆盖缓存失效重检索。
    await runtime.sendMessage({ sessionId: session.id, content: '刷新查证推荐' });
    expect(judgePrompts).toHaveLength(2);
    expect(craftCalls).toBe(2); // invalidate → 重检索
    const note = lastNote(session)?.content ?? '';
    expect(note).toContain(REC_ANCHOR); // 重判成功 → 信号行再现
    expect(note).toContain('可立即重查更新'); // 纪律句自带命令提示

    // 命令后普通 turn：克制指纹已重写 → 不重复判（「立即更新」非「每 turn 重判」）。
    await runtime.sendMessage({ sessionId: session.id, content: '继续' });
    expect(judgePrompts).toHaveLength(2);
  });

  it('CR-1④：同义命令「更新考据覆盖」同样触发；非命令消息（语义相近但无短语）不触发', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '都市文写急诊科女医生' } });

    const { judgePrompts, runtime, session } = await makeResearchRuntime(VALID_RESEARCH_JSON);
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    expect(judgePrompts).toHaveLength(1);

    // 语义相近但不含命令短语（显式命令路由——字面短语表，非语义内容检测）。
    await runtime.sendMessage({ sessionId: session.id, content: '再看看前面' });
    expect(judgePrompts).toHaveLength(1);

    await runtime.sendMessage({ sessionId: session.id, content: '更新考据覆盖' });
    expect(judgePrompts).toHaveLength(2);
  });

  it('Wave 6B：空 project.yaml 首轮对话提及二次创作/外部 IP 要素即可触发 research-precheck，且不受 allowMethodologyJudgment=false 阻断', async () => {
    writeProjectYaml({ name: 'Test' });

    const { captured, judgePrompts, runtime, session } =
      await makeResearchRuntime(VALID_RESEARCH_JSON);
    await runtime.sendMessage({
      sessionId: session.id,
      content: '我想写一部原创奇幻，但局部融入钢铁雄心4烈焰升腾 Mod 的势力与冷战历史设定',
    });

    expect(judgePrompts).toHaveLength(1);
    expect(judgePrompts[0]).toContain('钢铁雄心4烈焰升腾 Mod');
    const note = captured[0]?.note?.content ?? '';
    expect(note).toContain(REC_ANCHOR);
    expect(note).toContain('原典全量摸排');
    expect(note).toContain('deep_inquiry_start');
    expect(note).toContain('promote_research_cache');

    // 直接验证 appendSessionStateNote 在 allowMethodologyJudgment=false 时依然放行外部考据预检
    const { appendSessionStateNote } = await import('../src/runtime/workflow/sessionStateNote');
    const { __clearResearchRecommendationCachesForTest } = await import(
      '../src/runtime/researchRecommendation'
    );
    __clearResearchRecommendationCachesForTest();
    session.researchRecFingerprint = undefined;
    const directPrompts: string[] = [];
    const directGenerate = vi.fn(
      async (
        messages: SessionMessage[],
        _sys: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: GenerateOptsShape,
      ) => {
        if (opts?.taskType === RESEARCH_TASK_TYPE) {
          directPrompts.push(String(messages[0]?.content ?? ''));
          return { content: VALID_RESEARCH_JSON, finishReason: 'stop' as const };
        }
        return { content: 'not-json', finishReason: 'stop' as const };
      },
    );
    await appendSessionStateNote(
      session,
      { skills: [], byName: new Map() },
      directGenerate as never,
      undefined,
      false, // allowMethodologyJudgment === false 不应再连带跳过 research-precheck
      { signal: new AbortController().signal },
    );
    expect(directPrompts).toHaveLength(1);
    expect(directPrompts[0]).toContain('钢铁雄心4烈焰升腾 Mod');
  });

  // ── 09-25 CR 批 CR-12：预检站 degraded 遥测（briefParseFailed 材料门 false 区分数据坏）──

  it('CR-12：材料门 false ∧ briefParseFailed → warn 遥测（数据坏不与「真无材料」同态静默）；真无材料不 warn', async () => {
    // creative_brief 存在但 schema parse fail（丢 rawRequirement）→ briefParseFailed=true 且宽容抽取
    // 无灵感 → 材料门 false——与「真没写过灵感」在门上同形，warn 留痕区分。
    writeProjectYaml({ name: 'Test', creative_brief: { genre_tags: ['都市'] } });

    const { logger } = await import('../src/logger');
    const warnSpy = vi.spyOn(logger, 'warn');
    const { judgePrompts, runtime, session } = await makeResearchRuntime(VALID_RESEARCH_JSON);
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });

    expect(judgePrompts).toHaveLength(0); // 门关零判定
    expect(
      warnSpy.mock.calls.some((call) => String(call[1] ?? '').includes('briefParseFailed')),
    ).toBe(true);

    // 对照：真无材料（无 creative_brief 键——合法空）不产该遥测。
    warnSpy.mockClear();
    writeProjectYaml({ name: 'Test' });
    await runtime.sendMessage({ sessionId: session.id, content: '再聊两句' });
    expect(
      warnSpy.mock.calls.some((call) => String(call[1] ?? '').includes('briefParseFailed')),
    ).toBe(false);
  });
});

describe('native research judgment and mixed dialogue model routing', () => {
  let projectPath = '';
  let homePath = '';
  let bridgeModule: typeof import('../src/agent/bridgeExecutor') | undefined;

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-research-bridge-project-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-research-bridge-home-'));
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
    bridgeModule?.__clearBridgeSeamsForTest();
    bridgeModule = undefined;
    const { registry } = await import('../src/tool/registry');
    registry.__clearForTest();
    const { __clearResearchRecommendationCachesForTest } = await import(
      '../src/runtime/researchRecommendation'
    );
    __clearResearchRecommendationCachesForTest();
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    rmBestEffort(homePath);
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('native AGY research judgment ignores granted legacy tool consent and uses zero tools', async () => {
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({ name: 'Test', creative_brief: { rawRequirement: '都市文写急诊科女医生' } }),
      'utf8',
    );

    bridgeModule = await import('../src/agent/bridgeExecutor');
    const { registerBuiltinTools } = await import('../src/tool/builtin');
    registerBuiltinTools();
    // 显式 AGY judge + dialogue；文本预检不能被旧工具同意态拦住。
    const { setTaskSlotResolver } = await import('../src/runtime/taskModelRouting');
    setTaskSlotResolver((slot) =>
      slot === 'dialogue' || slot === 'review-judge' ? { keyId: 'agy', modelId: 'a' } : undefined,
    );
    // query_craft 是代码侧检索；成功预检仍须包含真实调度的覆盖对照。
    const { registry } = await import('../src/tool/registry');
    const { defineTool } = await import('../src/tool/define');
    let craftCalls = 0;
    registry.register(
      defineTool({
        id: 'query_craft',
        description: 'stub',
        parameters: z.object({}),
        execute: (async () => {
          craftCalls += 1;
          return { title: '', output: '· 桩命中', metadata: { count: 1 } };
        }) as never,
      }),
    );
    const { setAgyBridgeModeResolver, setBridgeTurnFn } = bridgeModule;
    let bridgeTurns = 0;
    setAgyBridgeModeResolver(() => ({ mode: 'bridge' }));
    setBridgeTurnFn(async () => {
      bridgeTurns += 1;
      return {
        text: '桥终文。',
        usage: undefined,
        presentResultCalled: false,
        presentResultAwaiting: undefined,
        sentBack: false,
        secondPassMissedPresentResult: false,
        stallNudged: false,
        mcpSoftDenied: false,
        bridgeToolCalls: 0,
      };
    });

    const researchPrompts: string[] = [];
    const generate = vi.fn(
      async (
        _messages: SessionMessage[],
        _system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: GenerateOptsShape,
      ) => {
        if (opts?.taskType === RESEARCH_TASK_TYPE) {
          researchPrompts.push('research-called');
          return {
            content: JSON.stringify({
              suggestions: [
                {
                  domain: 'history',
                  point: 'Clock records',
                  covered: false,
                  reason: 'Native source.',
                },
              ],
            }),
            finishReason: 'stop' as const,
          };
        }
        return { content: '收到', finishReason: 'stop' as const };
      },
    );
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate,
      nativeDialogue: await nativeJudgmentPorts(generate),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.streamMessage({
      sessionId: session.id,
      content: '写点什么',
      abortSignal: new AbortController().signal,
      sendEvent: () => {},
    });

    // Native 文本判定与覆盖检索照常执行，旧桥零执行。
    expect(bridgeTurns).toBe(0);
    expect(researchPrompts).toHaveLength(1);
    expect(craftCalls).toBeGreaterThanOrEqual(1);
    const note = [...session.messages].reverse().find((m) => m.kind === 'session_state_note');
    expect(note?.content ?? '').toContain(REC_ANCHOR);
  });

  it('native AGY dialogue with an HTTP judge preserves research judgment and coverage retrieval', async () => {
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      JSON.stringify({ name: 'Test', creative_brief: { rawRequirement: '都市文写急诊科女医生' } }),
      'utf8',
    );

    bridgeModule = await import('../src/agent/bridgeExecutor');
    const { registerBuiltinTools } = await import('../src/tool/builtin');
    registerBuiltinTools();
    // kaogu 检索面桩（Req 6：放行回合 fetchKaoguCoverageForExam 连带恢复——调用可观测）。
    const { registry } = await import('../src/tool/registry');
    const { defineTool } = await import('../src/tool/define');
    let craftCalls = 0;
    registry.register(
      defineTool({
        id: 'query_craft',
        description: 'stub',
        parameters: z.object({}),
        execute: (async () => {
          craftCalls += 1;
          return { title: '', output: '· 桩命中', metadata: { count: 1 } };
        }) as never,
      }),
    );
    // 生产 resolver 真值表镜像（key 级 protocol）：agy → bridge，HTTP → off/not-cli。
    const { setAgyBridgeModeResolver, setBridgeTurnFn } = bridgeModule;
    setAgyBridgeModeResolver(({ modelRef }) =>
      modelRef.keyId === 'agy' ? { mode: 'bridge' } : { mode: 'off', reason: 'not-cli' },
    );
    // 混合指派：对话档 agy（桥车道），judge 档 HTTP（网关可服务判定）。
    const { setTaskSlotResolver } = await import('../src/runtime/taskModelRouting');
    setTaskSlotResolver((slot) =>
      slot === 'dialogue'
        ? { keyId: 'agy', modelId: 'a' }
        : slot === 'review-judge'
          ? { keyId: 'http', modelId: 'h' }
          : undefined,
    );
    let bridgeTurns = 0;
    setBridgeTurnFn(async () => {
      bridgeTurns += 1;
      return {
        text: '桥终文。',
        usage: undefined,
        presentResultCalled: false,
        presentResultAwaiting: undefined,
        sentBack: false,
        secondPassMissedPresentResult: false,
        stallNudged: false,
        mcpSoftDenied: false,
        bridgeToolCalls: 0,
      };
    });

    const researchPrompts: string[] = [];
    // 主 describe 的 VALID_RESEARCH_JSON 同形（该常量块级作用域不在本 describe——本地镜像）。
    const researchJson = JSON.stringify({
      suggestions: [
        {
          domain: '医学',
          point: '现代急诊抢救流程与手法',
          covered: false,
          reason: '主角是急诊医生，抢救场面是核心场面',
        },
        {
          domain: '历史',
          point: '宋代太医署官制',
          covered: true,
          reason: '已有考据条目覆盖，供作者知晓覆盖现状',
        },
      ],
    });
    const generate = vi.fn(
      async (
        _messages: SessionMessage[],
        _system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: GenerateOptsShape,
      ) => {
        if (opts?.taskType === RESEARCH_TASK_TYPE) {
          researchPrompts.push('research-called');
          return { content: researchJson, finishReason: 'stop' as const };
        }
        if (opts?.taskType === METHODOLOGY_TASK_TYPE) {
          return { content: 'not-json', finishReason: 'stop' as const };
        }
        return { content: '收到', finishReason: 'stop' as const };
      },
    );
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate,
      nativeDialogue: await nativeJudgmentPorts(generate),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.streamMessage({
      sessionId: session.id,
      content: '写点什么',
      abortSignal: new AbortController().signal,
      sendEvent: () => {},
    });

    // 两档独立：预检判定 + 覆盖检索 + 成功信号行，旧桥零执行。
    expect(bridgeTurns).toBe(0);
    expect(researchPrompts).toHaveLength(1);
    expect(craftCalls).toBeGreaterThanOrEqual(1);
    const note = [...session.messages].reverse().find((m) => m.kind === 'session_state_note');
    expect(note?.content ?? '').toContain(REC_ANCHOR);
  });
});
