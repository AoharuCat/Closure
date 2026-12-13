import { WORKSPACE_DIRECTORY_NAME } from '../../../../packages/shared-contracts/src/contracts/workspace-paths';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMessage } from '../src/types';
import type { AgyBridgeModeDecision, BridgeTurnRequest } from '../src/agent/bridgeExecutor';
import type { SkillCatalog } from '../src/skill/catalog';
import { nativeJudgmentPorts } from './nativeJudgmentFixture';

// ─────────────────────────────────────────────────────────────────────────────
// 9.1 W2（task 09-23-e9-1-inspiration-entry design §2）：方法论提议站 + CR-20 能力段 leader 专属化。
// 9.1 CR 批补面：CR-3（@skill 裸形态 picker → 真解析 → 预载 → 门抑制 seam）/
// CR-5（catalog 构建失败降级空表，turn 不中止）/ CR-6（静态时机行方法论子句按库门控）。
//
// A. 提议时机站（session_state_note 注记内，mirror cold-start-segment.test.ts 断言形态）三态：
//    ① 应提议——灵感已入档（rawRequirement 非空）+ 库有方法论 + 会话无 methodology 痕迹 →
//       信号行在场（候选 name + appliesTo，≤3 条）；
//    ② 已跑过——@skill 预载当 turn 起历史有 activeSkill kind=methodology 痕迹 → 不提（含跨 turn）；
//    ③ 婉拒克制——语义归 prompt 措辞（mirror 8.5/8.6「同一站不再主动提」），信号行带分寸句；
//    外加：冷启动不提 / 库空不提（零回归锚）/ 候选上限 3。
// B. CR-20：方法论能力段拼装上移 buildMainRunConfig——leader system 在场；.md child /
//    yaml 契约 child / skill 执行器三车道不得段（mirror workflow-stream-delta.test.ts 装配点直驱）。
//
// 9.5 W2 扩（design §7 时机门/信号行/影响面行）：判定时机门（active 反门 + 克制指纹重燃）/
// 判定成功态信号行 / AC2 turn 级零判定调用 spy / AC3 判定抛错 note 照常 / AC4 end 后重燃 /
// 'other-skill' 门照开 / AC7 workflow 级候选恒全量红线 / AC8 桥预检零调用 + child 零注入 /
// session meta 克制指纹落盘。
//
// 验证方式：真实 workflow 装配 + scripted native host 验证快照/调度；generate 按 taskType 分流。
// 权威、SQLite admission 和 live compiled instruction 另见 shell/preflightNativeDeadline.test.ts。
// ─────────────────────────────────────────────────────────────────────────────

const SIGNAL_ANCHOR = '方法论提议信号';
const REC_ANCHOR = '方法论推荐（判定）';
const SEGMENT_HEADER = '方法论 skill（生成式提问程序）';
/** 静态「主动提议时机」链的方法论站锚（CR-6：按「库含 ≥1 可用方法论」门控注入）。 */
const TIMING_STATION_ANCHOR = '提议用一条方法论 skill 把灵感深化成具体设计';
/** 婉拒克制分寸句锚（措辞级克制——纯代码不判语义，ADR-3）。 */
const RESTRAINT_ANCHOR = '婉拒过就不再提';
/** 判定调用计量标签（与实现常量同值——测面本地镜像，防 import 面扩散）。 */
const JUDGE_TASK_TYPE = 'methodology-judge';
/**
 * 9.6 W4：真实性预检判定车道标签（同上测面本地镜像）。本文件断言 9.1/9.5 行为——研究
 * 预检车道统一回 not-json（降级零占位），不进 runLoop 捕获分支。
 */
const RESEARCH_TASK_TYPE = 'research-precheck';

/** 合法方法论 skill（mirror leader-methodology-segment.test.ts 写入形态，全路由覆盖过一致性校验）。 */
function writeMethodologySkill(projectPath: string, name: string, appliesTo?: string): void {
  const skillDir = path.join(projectPath, '.orison', 'skills', name);
  mkdirSync(skillDir, { recursive: true });
  const lines = ['---', `name: ${name}`, 'kind: methodology'];
  if (appliesTo) lines.push(`appliesTo: ${appliesTo}`);
  lines.push('produces: scene-design');
  lines.push('allowed-tools: [scene_graph_update, creative_brief_update]');
  lines.push('permission: suggest');
  lines.push('---', '', '提问序列正文。');
  writeFileSync(path.join(skillDir, 'SKILL.md'), lines.join('\n'), 'utf-8');
}

/** 非 methodology skill（9.5 'other-skill' 门用例——@skill 装载后激活态非方法论）。 */
function writePlainSkill(projectPath: string, name: string): void {
  const skillDir = path.join(projectPath, '.orison', 'skills', name);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    ['---', `name: ${name}`, '---', '', '普通技能正文。'].join('\n'),
    'utf-8',
  );
}

interface CapturedTurn {
  system: string;
  note: SessionMessage | undefined;
}

/** generate mock 的 opts 形（runLoop wrapper 与判定调用两车道都带 taskType）。 */
interface GenerateOptsShape {
  taskType?: string;
}

/** 判定调用捕获（考卷 prompt + 调用计数——AC2/AC7/AC8 spy 面）。 */
interface JudgeCapture {
  prompts: string[];
}

describe('9.1 W2 — 方法论提议时机站（session_state_note 注记）', () => {
  let projectPath = '';
  let homePath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-method-proposal-project-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-method-proposal-home-'));
    // homedir 隔离（mirror leader-methodology-segment.test.ts）：防真 home 的 skills.json 配置漏进断言。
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

  function writeProjectYaml(doc: Record<string, unknown>): void {
    writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(doc), 'utf8');
  }

  /** 跑 N 轮对话，每轮捕获（system, note）。判定调用回非 JSON（降级态——本组用例锚 9.1 基线措辞）。 */
  async function runTurns(contents: string[]): Promise<CapturedTurn[]> {
    const captured: CapturedTurn[] = [];
    let authorTurn = 0;
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const generate = vi.fn(
      async (
        messages: SessionMessage[],
        system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: GenerateOptsShape,
      ) => {
        // 9.5 W2：判定调用先于 runLoop 发生——不进对话轮捕获，回非 JSON 让判定走降级
        //（本 helper 的既有用例全部断言降级态信号行，措辞锚与 9.1 基线一致）。
        // 9.6 W4：研究预检车道同款分流（降级零占位——本文件断言 9.1/9.5 面）。
        if (opts?.taskType === JUDGE_TASK_TYPE || opts?.taskType === RESEARCH_TASK_TYPE) {
          return { content: 'not-json', finishReason: 'stop' as const };
        }
        captured[authorTurn] ??= {
          system: String(system),
          note: messages.find((m) => m.content.includes('<session_state readonly="true">')),
        };
        return { content: '收到', finishReason: 'stop' as const };
      },
    );
    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    for (const [index, content] of contents.entries()) {
      authorTurn = index;
      await runtime.sendMessage({ sessionId: session.id, content });
    }
    expect(captured).toHaveLength(contents.length);
    return captured;
  }

  it('应提议：灵感已记 + 库有方法论 + 无痕迹 → 信号行在场（name + appliesTo + 选择区指向）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'six-step-method', '场景设计/新场景起步');
    writeMethodologySkill(projectPath, 'four-causes-method', '整体设计');

    const [{ note }] = await runTurns(['写点什么']);
    expect(note?.content).toContain(SIGNAL_ANCHOR);
    expect(note?.content).toContain('灵感已记下');
    expect(note?.content).toContain('「six-step-method」（适用：场景设计/新场景起步）');
    expect(note?.content).toContain('「four-causes-method」（适用：整体设计）');
    // 编排交接：指向 W1 选择面 + 清单段措辞引用（两段互引不重复）。
    expect(note?.content).toContain('方法论选择区');
    expect(note?.content).toContain('方法论 skill 清单段');
  });

  it('灵感未记（冷启动）→ 不提议（信号缺省零注入）', async () => {
    writeProjectYaml({ name: 'Test' });
    writeMethodologySkill(projectPath, 'six-step-method', '场景设计');

    const [{ note }] = await runTurns(['写点什么']);
    expect(note?.content).not.toContain(SIGNAL_ANCHOR);
  });

  it('灵感已记但库空 → 不提议（零回归锚——无方法论 skill 的既有项目注记零变化）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });

    const [{ note }] = await runTurns(['写点什么']);
    expect(note?.content).not.toContain(SIGNAL_ANCHOR);
  });

  it('方法论活跃中不提议（9.5 active 反门）：@skill 预载当 turn 即不提；未 end 跨 turn 仍不提', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'six-step-method', '场景设计');

    // 9.5 W2 语义订正：门从「历史存在态永熄火」改为「最新信号 active 反门」——轮 1 预载当
    // turn 即 active；轮 2 无 end 标记 → 仍 active → 仍不提（observable 与 9.1 相同，判据源不同）。
    const turns = await runTurns(['/skill six-step-method 高考前夜准考证被调包', '继续']);
    expect(turns[0]?.note?.content).not.toContain(SIGNAL_ANCHOR);
    expect(turns[1]?.note?.content).not.toContain(SIGNAL_ANCHOR);
  });

  it('CR-3 @skill 裸形态链（W1 picker 精确消息形态）：真解析 → 预载带 kind → 当 turn 信号缺省 + 跨 turn 仍缺省', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'six-step-method', '场景设计');

    // 与既有 /skill 带参用例互补：W1 MethodologyPicker 发的是 `@skill <name>` 裸形态零参数。
    // seam 三点断言：① 消息走真 parseSkillInvocation 识别（非普通文本）；② 预载 tool 消息携带
    // activeSkill.kind='methodology'（9.3 D13 kind 透传——W2 信号门 readLatestMethodologyActivation
    // 的判据源）；③ 当 turn 注记信号缺省 + 下一 turn 历史痕迹仍在仍缺省。
    let preloadKindSeen = false;
    const captured: CapturedTurn[] = [];
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const generate = vi.fn(
      async (
        messages: SessionMessage[],
        system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: GenerateOptsShape,
      ) => {
        if (opts?.taskType === JUDGE_TASK_TYPE || opts?.taskType === RESEARCH_TASK_TYPE) {
          return { content: 'not-json', finishReason: 'stop' as const };
        }
        captured.push({
          system: String(system),
          note: messages.find((m) => m.content.includes('<session_state readonly="true">')),
        });
        preloadKindSeen =
          preloadKindSeen ||
          messages.some(
            (m) =>
              m.role === 'tool' &&
              (m.toolResults ?? []).some((r) => {
                const record = r.metadata?.activeSkill;
                return (
                  !!record &&
                  typeof record === 'object' &&
                  (record as { kind?: unknown }).kind === 'methodology'
                );
              }),
          );
        return { content: '收到', finishReason: 'stop' as const };
      },
    );
    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.sendMessage({ sessionId: session.id, content: '@skill six-step-method' });
    await runtime.sendMessage({ sessionId: session.id, content: '继续' });

    const preload = runtime.getSession(session.id)?.messages.find(
      (message) =>
        message.role === 'tool' &&
        message.toolResults?.some((result) => {
          const record = result.metadata?.activeSkill;
          return (
            typeof record === 'object' &&
            record !== null &&
            'kind' in record &&
            record.kind === 'methodology'
          );
        }),
    );
    expect(preload).toBeDefined();
    expect(preloadKindSeen).toBe(false); // The native model view contains disclosure text, not business metadata.
    expect(captured[0]?.note?.content).not.toContain(SIGNAL_ANCHOR);
    expect(captured[1]?.note?.content).not.toContain(SIGNAL_ANCHOR);
  });

  it('降级态候选名封顶 3（D7 文本长度控制——全量清单在能力段）：第 4 条不进信号行', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'm1', '适用一');
    writeMethodologySkill(projectPath, 'm2', '适用二');
    writeMethodologySkill(projectPath, 'm3', '适用三');
    writeMethodologySkill(projectPath, 'm4', '适用四');

    const [{ note }] = await runTurns(['写点什么']);
    expect(note?.content).toContain('「m1」');
    expect(note?.content).toContain('「m2」');
    expect(note?.content).toContain('「m3」');
    expect(note?.content).not.toContain('「m4」');
  });

  it('婉拒克制走措辞（同 8.5/8.6 模式）：信号行带分寸句，纯代码不判拒绝语义', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'six-step-method', '场景设计');

    const [{ note }] = await runTurns(['写点什么']);
    expect(note?.content).toContain(RESTRAINT_ANCHOR);
    expect(note?.content).toContain('提议一次就够');
  });

  it('CR-6 零方法论：静态时机行在但方法论子句缺省——其余站措辞逐字不变 + 克制条款兜底', async () => {
    // 零 fixture（库空）——CR-6 门控后静态行仍在、方法论子句不注入（能力段/提议信号同缺省，
    // 三处一致；mirror cold-start-segment capabilityOnly 形态不打隔离，锚点词独特不撞面）。
    writeProjectYaml({ name: 'Test' });

    const [{ system }] = await runTurns(['写点什么']);
    expect(system).toContain('灵感记下后');
    expect(system).toContain('提议搭大纲');
    expect(system).toContain('提议开写第一章');
    expect(system).not.toContain(TIMING_STATION_ANCHOR);
    // 既有克制条款照常在场（方法论站同受「同一站不再主动提」约束）。
    expect(system).toContain('同一站不再主动提');
    expect(system).toContain('不要每轮重复刷屏');
  });

  it('CR-6 有可用方法论：静态时机行方法论子句在场（9.5 双态措辞 + 分寸）', async () => {
    writeProjectYaml({ name: 'Test' });
    writeMethodologySkill(projectPath, 'six-step-method', '场景设计');

    const [{ system }] = await runTurns(['写点什么']);
    expect(system).toContain(TIMING_STATION_ANCHOR);
    // 9.5 W2 子句微调（design §3）：有推荐信号按其推荐说；无信号挑 2-3 条适配的。
    expect(system).toContain('按它的排序与理由说给作者听');
    expect(system).toContain('从方法论清单挑 2-3 条适配');
    // 克制措辞随重燃门更新：婉拒仍抑 + 语境变例外（「跑过一条」不再永抑——end 后指纹变会再给信号）。
    expect(system).toContain('作者婉拒过就不再提——除非故事语境又变了');
  });
});

describe('9.5 W2 — 判定成功态 + 克制指纹（AC2/AC4/AC5）', () => {
  let projectPath = '';
  let homePath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-method-rec-project-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-method-rec-home-'));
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

  function writeProjectYaml(doc: Record<string, unknown>): void {
    writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(doc), 'utf8');
  }

  function lastNote(session: { messages: SessionMessage[] }): SessionMessage | undefined {
    return [...session.messages].reverse().find((m) => m.kind === 'session_state_note');
  }

  /**
   * 判定成功态 runtime：judge 调用回固定 JSON（候选名 ∈ 集），runLoop 调用回纯文本并捕获。
   * 返回 captured turns / judge 调用捕获 / runtime / session（多轮续用的活引用）。
   */
  async function makeJudgeRuntime(judgeJson: string) {
    const captured: CapturedTurn[] = [];
    const judge: JudgeCapture = { prompts: [] };
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const generate = vi.fn(
      async (
        messages: SessionMessage[],
        system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: GenerateOptsShape,
      ) => {
        if (opts?.taskType === JUDGE_TASK_TYPE) {
          judge.prompts.push(String(messages[0]?.content ?? ''));
          return { content: judgeJson, finishReason: 'stop' as const };
        }
        // 9.6 W4：研究预检车道回非 JSON 降级（零占位）——不进 captured / 不计 judge.prompts
        //（本 helper 的 judge 计数面只锚方法论判定）。
        if (opts?.taskType === RESEARCH_TASK_TYPE) {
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
    return { captured, judge, runtime, session };
  }

  it('AC5 成功态：排序 + 理由 + leader 纪律（意图匹配可直接调 skill，未明方向时自然提议）', async () => {
    writeProjectYaml({
      name: 'Test',
      creative_brief: { rawRequirement: '复仇少女夺回家产', genre_tags: ['都市'] },
    });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');
    writeMethodologySkill(projectPath, 'beta-method', '场景设计');
    const judgeJson = JSON.stringify({
      items: [
        { name: 'alpha-method', reason: '灵感刚记、根基未立，先把故事前提定住' },
        { name: 'beta-method', reason: '开场场结构还空着，六步法能先把第一场立起来' },
      ],
    });

    const { captured } = await makeJudgeRuntime(judgeJson).then(async (ctx) => {
      await ctx.runtime.sendMessage({ sessionId: ctx.session.id, content: '写点什么' });
      return ctx;
    });

    expect(captured).toHaveLength(1);
    const note = captured[0]?.note?.content ?? '';
    expect(note).toContain(REC_ANCHOR);
    expect(note).toContain('1.『alpha-method』：灵感刚记、根基未立，先把故事前提定住');
    expect(note).toContain('2.『beta-method』：开场场结构还空着，六步法能先把第一场立起来');
    // Option A leader 纪律：意图明确匹配时直接调用 skill({ name })，无需先空停等点头；
    // 未明方向时自然提议 + 可补充不硬推翻 + 婉拒克制。
    expect(note).toContain('直接调用 `skill({ name })`');
    expect(note).not.toContain('作者点头后按名加载 skill');
    expect(note).toContain('推荐是优先不是限制');
    expect(note).toContain('不说明理由不推翻推荐');
    expect(note).toContain(RESTRAINT_ANCHOR);
    // 降级态锚不在场（两态互斥）。
    expect(note).not.toContain(SIGNAL_ANCHOR);
  });

  it('AC2 同指纹二次 turn 零判定调用（计数 spy）+ 信号行不重提', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');
    const judgeJson = JSON.stringify({
      items: [{ name: 'alpha-method', reason: '根基未立先定前提' }],
    });

    const { captured, judge, runtime, session } = await makeJudgeRuntime(judgeJson);
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    expect(judge.prompts).toHaveLength(1);
    expect(captured[0]?.note?.content).toContain(REC_ANCHOR);

    // 轮 2（同指纹——事实零变化）：克制门拦 → 零判定调用；快照行撤（新注记不含推荐行）。
    await runtime.sendMessage({ sessionId: session.id, content: '再聊两句' });
    expect(judge.prompts).toHaveLength(1);
    expect(lastNote(session)?.content).not.toContain(REC_ANCHOR);
    // session meta 克制指纹已写（D4——判定成功且推荐行进场即写）。
    expect(session.methodologyRecFingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('AC2 跨会话同指纹缓存命中：新会话（克制指纹 undefined）零判定调用，推荐行照常', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');
    const judgeJson = JSON.stringify({
      items: [{ name: 'alpha-method', reason: '根基未立先定前提' }],
    });

    const { judge, runtime, session } = await makeJudgeRuntime(judgeJson);
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    expect(judge.prompts).toHaveLength(1);

    // 新会话同项目同输入（克制指纹 undefined ≠ 当前指纹 → 门开）→ 模块级 ok 缓存命中 →
    // 零 LLM 判定调用，judged 行照常进注记（同题同答——design §2 跨会话/跨项目缓存语义）。
    const session2 = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.sendMessage({ sessionId: session2.id, content: '写点什么' });
    expect(judge.prompts).toHaveLength(1);
    const note2 = [...session2.messages].reverse().find((m) => m.kind === 'session_state_note');
    expect(note2?.content).toContain(REC_ANCHOR);
    expect(note2?.content).toContain('『alpha-method』');
    expect(note2?.content).not.toContain(SIGNAL_ANCHOR);
  });

  it('AC4 end 后故事事实变化 → 再判定再燃；判定考卷含全部候选（AC7 workflow 级红线）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');
    writeMethodologySkill(projectPath, 'beta-method', '场景设计');
    writeMethodologySkill(projectPath, 'gamma-method', '信息设计');
    writeMethodologySkill(projectPath, 'delta-method', '角色设计');
    const judgeJson = JSON.stringify({
      items: [{ name: 'gamma-method', reason: '伏笔布局正当其时' }],
    });

    const { judge, runtime, session } = await makeJudgeRuntime(judgeJson);
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    expect(judge.prompts).toHaveLength(1);

    // AC7：判定考卷（候选简历段）= listConsistentMethodologies 全量——与 genre_tags 取值零耦合。
    const examText = judge.prompts[0] ?? '';
    for (const name of ['alpha-method', 'beta-method', 'gamma-method', 'delta-method']) {
      expect(examText).toContain(name);
    }
    expect(examText).toContain('复仇少女夺回家产');

    // 模拟方法论跑完（end 标记——读取器只看 metadata 形态，mirror 生产 tool result）+ 事实变更
    //（world_setting 落内容 → PipelineStageFacts.hasWorldSetting 翻转 → 指纹变）。
    session.messages.push({
      id: 'end-marker-1',
      role: 'tool',
      content: '',
      toolResults: [
        {
          toolCallId: 'end-call-1',
          toolName: 'end_methodology',
          output: '提问回路结束',
          metadata: { activeSkillEnd: true },
        },
      ],
      createdAt: Date.now(),
    });
    writeProjectYaml({
      name: 'Test',
      creative_brief: { rawRequirement: '复仇少女夺回家产' },
      world_setting: { tone: '暗黑都市' },
    });

    await runtime.sendMessage({ sessionId: session.id, content: '继续推进' });
    expect(judge.prompts).toHaveLength(2); // 指纹变 → 再判定（重燃）
    expect(lastNote(session)?.content).toContain(REC_ANCHOR);
    expect(lastNote(session)?.content).toContain('『gamma-method』');
  });

  it('AC4 end 后同指纹不重提（克制指纹跨 turn 持有）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');
    const judgeJson = JSON.stringify({
      items: [{ name: 'alpha-method', reason: '根基未立先定前提' }],
    });

    const { judge, runtime, session } = await makeJudgeRuntime(judgeJson);
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    expect(judge.prompts).toHaveLength(1);

    session.messages.push({
      id: 'end-marker-1',
      role: 'tool',
      content: '',
      toolResults: [
        {
          toolCallId: 'end-call-1',
          toolName: 'end_methodology',
          output: '提问回路结束',
          metadata: { activeSkillEnd: true },
        },
      ],
      createdAt: Date.now(),
    });

    // end 后事实零变化：克制指纹未变 → 零判定调用 + 推荐行不重提。
    await runtime.sendMessage({ sessionId: session.id, content: '继续推进' });
    expect(judge.prompts).toHaveLength(1);
    expect(lastNote(session)?.content).not.toContain(REC_ANCHOR);
  });

  it("AC4 'other-skill' 门照开：非方法论 skill 活跃时提议可燃（「方法论未在跑」字面成立，分寸归 leader）", async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');
    writePlainSkill(projectPath, 'plain-skill');
    const judgeJson = JSON.stringify({
      items: [{ name: 'alpha-method', reason: '根基未立先定前提' }],
    });

    const { judge, runtime, session } = await makeJudgeRuntime(judgeJson);
    // @skill 装载非方法论 skill → 激活态 'other-skill'（非 active-methodology）→ 门开。
    await runtime.sendMessage({ sessionId: session.id, content: '@skill plain-skill' });

    expect(judge.prompts).toHaveLength(1);
    const note = [...session.messages].reverse().find((m) => m.kind === 'session_state_note');
    expect(note?.content).toContain(REC_ANCHOR);
  });

  it('AC3 判定抛错 → 降级不炸：note 照常追加 + turn 装配照常完成（runLoop 恰一次）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');

    const captured: CapturedTurn[] = [];
    let judgeAttempts = 0;
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const generate = vi.fn(
      async (
        messages: SessionMessage[],
        system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: GenerateOptsShape,
      ) => {
        if (opts?.taskType === JUDGE_TASK_TYPE) {
          judgeAttempts += 1;
          throw new Error('generateText not initialized');
        }
        if (opts?.taskType === RESEARCH_TASK_TYPE) {
          // 9.6 W4：研究预检车道回非 JSON 降级（零占位）——不进 runLoop 捕获、不计 judgeAttempts。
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

    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });

    // 判定两次尝试均抛错（重试一次共享预算）→ 降级；turn 不因判定故障中止。
    expect(judgeAttempts).toBe(2);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.note?.content).toContain(SIGNAL_ANCHOR); // 降级态行
    expect(captured[0]?.note?.content).toContain('「alpha-method」');
    // CR-11：降级行事实级单档——「当前没有方法论在跑」；旧两档断言措辞退役
    //（meta undefined 时「故事语境有了新变化」是不真断言）。
    expect(captured[0]?.note?.content).toContain('当前没有方法论在跑');
    expect(captured[0]?.note?.content).not.toContain('这场对话还没用过任何方法论');
    expect(captured[0]?.note?.content).not.toContain('故事语境有了新变化');
  });

  it('session meta 克制指纹五触点之落盘面：meta.json 含 methodologyRecFingerprint（重启重载依据）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');
    const judgeJson = JSON.stringify({
      items: [{ name: 'alpha-method', reason: '根基未立先定前提' }],
    });

    const { runtime, session } = await makeJudgeRuntime(judgeJson);
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    const fingerprint = session.methodologyRecFingerprint;
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);

    // persistence.ts persistSessionMeta 手工映射落盘（漏写即不落盘——复审 S3 的机械面）。
    const metaPath = path.join(
      projectPath,
      WORKSPACE_DIRECTORY_NAME,
      'sessions',
      `${session.id}.meta.json`,
    );
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      methodologyRecFingerprint?: string;
    };
    expect(meta.methodologyRecFingerprint).toBe(fingerprint);
  });

  it('AC8 child 车道零判定注入：runSubagent 全程零判定调用（appendSessionStateNote 仅 leader 两调用点）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');
    const judgeJson = JSON.stringify({
      items: [{ name: 'alpha-method', reason: '根基未立先定前提' }],
    });

    const { judge, runtime, session } = await makeJudgeRuntime(judgeJson);
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    const leaderJudgeCalls = judge.prompts.length;
    expect(leaderJudgeCalls).toBe(1);

    // child 车道（.md child 装配点）不经过 appendSessionStateNote → 零判定调用。
    await runtime.runSubagent(session.id, 'researcher', '查资料');
    expect(judge.prompts).toHaveLength(leaderJudgeCalls);
  });

  it('AC7/CR-12 计数恒等：考卷候选数 === listConsistentMethodologies 数量（genre_tags 多组取值参数化）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');
    writeMethodologySkill(projectPath, 'beta-method', '场景设计');
    writeMethodologySkill(projectPath, 'gamma-method', '信息设计');
    writeMethodologySkill(projectPath, 'delta-method', '角色设计');
    const judgeJson = JSON.stringify({
      items: [{ name: 'alpha-method', reason: '根基未立先定前提' }],
    });

    // listConsistentMethodologies 同源对拍基线（kind=methodology ∧ 一致性零 issue）。
    const { buildSkillCatalog } = await import('../src/skill/catalog');
    const { checkMethodologyConsistency } = await import('../src/skill/methodology');
    const catalog = await buildSkillCatalog(projectPath, []);
    const consistentCount = catalog.skills.filter(
      (skill) => skill.kind === 'methodology' && checkMethodologyConsistency(skill).length === 0,
    ).length;
    expect(consistentCount).toBe(4);

    const genreTagVariants: string[][] = [[], ['都市'], ['爽文', '玄幻'], ['自定义自由值']];
    const { judge, runtime } = await makeJudgeRuntime(judgeJson);
    for (const genreTags of genreTagVariants) {
      writeProjectYaml({
        name: 'Test',
        creative_brief: { rawRequirement: '复仇少女夺回家产', genre_tags: genreTags },
      });
      const session = runtime.createSession({ agentName: 'writer', projectPath });
      await runtime.sendMessage({
        sessionId: session.id,
        content: `写点什么 ${genreTags.join('/')}`,
      });

      const examText = judge.prompts[judge.prompts.length - 1] ?? '';
      const candidatesSection = examText.slice(
        examText.indexOf('## 候选方法论'),
        examText.indexOf('## 题'),
      );
      const examCount = (candidatesSection.match(/^\d+\./gm) ?? []).length;
      // 计数恒等（AC7 机械断言）：考卷候选数与一致性通过数相等，与 genre_tags 取值零耦合。
      expect(examCount, `genre_tags=${JSON.stringify(genreTags)}`).toBe(consistentCount);
    }
  });

  it('both leader entrypoints publish the current guarded snapshot for each new author source', async () => {
    writeProjectYaml({
      name: 'Test',
      creative_brief: { rawRequirement: 'Original author source' },
    });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');
    const { runtime, session, judge } = await makeJudgeRuntime(
      JSON.stringify({ items: [{ name: 'alpha-method', reason: 'Owned judgment' }] }),
    );
    await runtime.sendMessage({ sessionId: session.id, content: 'First author request' });
    const first = session.methodologyRecFingerprint;
    const sendNotes = session.messages.filter((message) => message.kind === 'session_state_note');
    expect(sendNotes).toHaveLength(1);
    const sendSnapshot = structuredClone(sendNotes[0]);
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: 'Changed author source' } });
    await runtime.streamMessage({
      sessionId: session.id,
      content: 'Second author request',
      abortSignal: new AbortController().signal,
      sendEvent: () => undefined,
    });
    const notes = session.messages.filter((message) => message.kind === 'session_state_note');
    // Append-only transcript records the updated snapshot when author source / live radar changes.
    expect(notes.length).toBeGreaterThanOrEqual(1);
    expect(judge.prompts).toHaveLength(2);
    expect(session.methodologyRecFingerprint).not.toBe(first);
    const latestNote = notes[notes.length - 1]!;
    expect(sendSnapshot.content).toContain(REC_ANCHOR);
    expect(latestNote.content).toContain(REC_ANCHOR);
    expect(
      [sendSnapshot, latestNote].every((note) =>
        note.content.includes('<session_state readonly="true">'),
      ),
    ).toBe(true);
  });
});

describe('native judge routing and explicit legacy fallback probes', () => {
  let projectPath = '';
  let homePath = '';
  /** 动态 import 的 bridgeExecutor 实例（与 workflow 同批解析——防 resetModules 双实例 seam 漂移）。 */
  let bridgeModule: typeof import('../src/agent/bridgeExecutor') | undefined;

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-method-bridge-project-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-method-bridge-home-'));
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

  /** streamMessage 车道跑一轮，捕获（note / judge prompts / runLoop systems）。 */
  async function streamOneTurn(judgeJson: string) {
    bridgeModule = await import('../src/agent/bridgeExecutor');
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const judgePrompts: string[] = [];
    const notes: string[] = [];
    const generate = vi.fn(
      async (
        messages: SessionMessage[],
        system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: GenerateOptsShape,
      ) => {
        if (opts?.taskType === JUDGE_TASK_TYPE) {
          judgePrompts.push(String(messages[0]?.content ?? ''));
          return { content: judgeJson, finishReason: 'stop' as const };
        }
        notes.push(
          String(
            messages.find((m) => m.content.includes('<session_state readonly="true">'))?.content ??
              '',
          ),
        );
        return { content: '收到', finishReason: 'stop' as const };
      },
    );
    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.streamMessage({
      sessionId: session.id,
      content: '写点什么',
      abortSignal: new AbortController().signal,
      sendEvent: () => {},
    });
    return { judgePrompts, notes, session };
  }

  it('native AGY judgment with granted legacy consent uses zero tools and leaves the legacy executor idle', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');

    // 注册内置工具，使主对话工具面非空；判定仍保持零工具。
    const { registerBuiltinTools } = await import('../src/tool/builtin');
    registerBuiltinTools();
    // 显式指派 AGY judge 与对话档；native route 不受旧 bridge consent gate 阻断。
    const { setTaskSlotResolver } = await import('../src/runtime/taskModelRouting');
    setTaskSlotResolver((slot) =>
      slot === 'dialogue' || slot === 'review-judge' ? { keyId: 'agy', modelId: 'a' } : undefined,
    );
    const { setAgyBridgeModeResolver, setBridgeTurnFn } = await import(
      '../src/agent/bridgeExecutor'
    );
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

    const judgePrompts: string[] = [];
    const generate = vi.fn(
      async (
        _messages: SessionMessage[],
        _system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: GenerateOptsShape,
      ) => {
        if (opts?.taskType === JUDGE_TASK_TYPE) {
          judgePrompts.push('judge-called');
          return {
            content: JSON.stringify({
              items: [{ name: 'alpha-method', reason: 'Native zero-tool judgment.' }],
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

    // Native adapter 接管对话；旧 bridge executor 不执行，判定照常调用。
    expect(bridgeTurns).toBe(0);
    expect(judgePrompts).toHaveLength(1);
    expect(
      generate.mock.calls
        .filter((call) => call[4]?.taskType === JUDGE_TASK_TYPE)
        .every((call) => Array.isArray(call[2]) && call[2].length === 0),
    ).toBe(true);
    // 成功判定进入 readonly 状态注记。
    const note = [...session.messages].reverse().find((m) => m.kind === 'session_state_note');
    expect(note?.content).toContain(REC_ANCHOR);
    expect(note?.content).toContain('alpha-method');
    expect(note?.content).not.toContain(SIGNAL_ANCHOR);
  });

  it('mixed native AGY dialogue and HTTP judge preserve the recommendation and selected dialogue model', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');

    const { registerBuiltinTools } = await import('../src/tool/builtin');
    registerBuiltinTools();
    // 生产 resolver 真值表镜像（shell 判 key 级 protocol）：agy keyId → bridge；HTTP keyId →
    // off(not-cli)。G4 后 probe 输入 = judge 档 ref——HTTP judge 恒 off → 恒放行。
    const { setAgyBridgeModeResolver, setBridgeTurnFn } = await import(
      '../src/agent/bridgeExecutor'
    );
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
    let capturedRequest: BridgeTurnRequest | undefined;
    setBridgeTurnFn(async (request) => {
      bridgeTurns += 1;
      capturedRequest = request;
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

    const judgePrompts: string[] = [];
    const generate = vi.fn(
      async (
        _messages: SessionMessage[],
        _system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: GenerateOptsShape,
      ) => {
        if (opts?.taskType === JUDGE_TASK_TYPE) {
          judgePrompts.push('judge-called');
          return {
            content: JSON.stringify({
              items: [{ name: 'alpha-method', reason: '根基未立先定前提' }],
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

    // 两模型职责独立：HTTP 判定成功、对话仍使用选中的 AGY 模型。
    expect(bridgeTurns).toBe(0);
    expect(judgePrompts).toHaveLength(1);
    const note = [...session.messages].reverse().find((m) => m.kind === 'session_state_note');
    expect(note?.content).toContain(REC_ANCHOR);
    // 旧桥请求不构造；直接核对 native 对话输入。
    expect(capturedRequest).toBeUndefined();
    const { lastNativeFixtureInput } = await import('./nativeWorkflowFixture');
    expect(lastNativeFixtureInput).toMatchObject({
      sessionId: session.id,
      modelRef: { keyId: 'agy', modelId: 'a' },
    });
  });

  it('resolver off（必非桥）→ 判定照常执行（预检方向的反向锚；CR-3：judge modelRef 须在场——缺席即保守跳过）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');

    const { setAgyBridgeModeResolver } = await import('../src/agent/bridgeExecutor');
    setAgyBridgeModeResolver(() => ({ mode: 'off', reason: 'not-cli' }));
    // CR-3：probe 对 modelRef 缺席不伪造哨兵——保守返回桥可能。G4 换锚后反向锚读 **judge 档**：
    // 须 judge ref 在场（review-judge 已指派）才成立——注入 slot resolver（全 slot 同值，
    // judge 档随之有值 → resolver 判 off → 放行）。
    const { setTaskSlotResolver } = await import('../src/runtime/taskModelRouting');
    setTaskSlotResolver(() => ({ keyId: 'k', modelId: 'm' }));

    const judgeJson = JSON.stringify({
      items: [{ name: 'alpha-method', reason: '根基未立先定前提' }],
    });
    const { judgePrompts, session } = await streamOneTurn(judgeJson);

    expect(judgePrompts).toHaveLength(1);
    const note = [...session.messages].reverse().find((m) => m.kind === 'session_state_note');
    expect(note?.content).toContain(REC_ANCHOR);
  });

  it('missing dialogue tool consent preserves the zero-tool judgment and refuses the tool-bearing main turn', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');

    const { registerBuiltinTools } = await import('../src/tool/builtin');
    registerBuiltinTools();
    // 同模型的文本判定和工具对话是两个不同的 capability face。
    const { setTaskSlotResolver } = await import('../src/runtime/taskModelRouting');
    setTaskSlotResolver((slot) =>
      slot === 'dialogue' || slot === 'review-judge' ? { keyId: 'agy', modelId: 'a' } : undefined,
    );
    const { setAgyBridgeModeResolver, setBridgeTurnFn } = await import(
      '../src/agent/bridgeExecutor'
    );
    setAgyBridgeModeResolver(() => ({ mode: 'rejected', state: 'missing-consent', conflicts: [] }));
    let bridgeTurns = 0;
    setBridgeTurnFn(async () => {
      bridgeTurns += 1;
      return {
        text: '不应到达的桥终文。',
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

    const judgePrompts: string[] = [];
    const generate = vi.fn(
      async (
        _messages: SessionMessage[],
        _system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: GenerateOptsShape,
      ) => {
        if (opts?.taskType === JUDGE_TASK_TYPE) {
          judgePrompts.push('judge-called');
          return {
            content: JSON.stringify({
              items: [{ name: 'alpha-method', reason: 'Text judgment needs no tool consent.' }],
            }),
            finishReason: 'stop' as const,
          };
        }
        return { content: '收到', finishReason: 'stop' as const };
      },
    );
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const ports = await nativeJudgmentPorts(generate);
    ports.resolveExternalTurnMode = async (_ref, hasTools) => {
      if (hasTools) throw new Error('agy_bridge_consent|state=missing-consent');
      return 'text-only';
    };
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    // rejected → lane 判定 throw consent 错（类型化上抛面——turn error 事件 + reject）。
    await expect(
      runtime.streamMessage({
        sessionId: session.id,
        content: '写点什么',
        abortSignal: new AbortController().signal,
        sendEvent: () => {},
      }),
    ).rejects.toThrow('agy_bridge_consent|state=missing-consent');

    // 文本判定可用；缺同意的工具对话响亮失败，旧桥也未执行。
    expect(judgePrompts).toHaveLength(1);
    expect(bridgeTurns).toBe(0);
    expect(runtime.getRunState(session.id)?.status).toBe('error');
  });

  it('CR-3 预检健壮性（judge ref 在场直触坏 resolver）：resolver 抛错 / 契约外返回 → 保守 = 桥可能 = 零判定，预检自身不炸', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');

    // G4/F9：注入 slot resolver 使 judge ref 在场——probe 真正调到坏 resolver（judge 缺席时
    // probe 在早退分支根本不触 resolver，健壮性分支无 workflow 级覆盖）。
    const { setTaskSlotResolver } = await import('../src/runtime/taskModelRouting');
    setTaskSlotResolver(() => ({ keyId: 'k', modelId: 'm' }));
    const { setAgyBridgeModeResolver } = await import('../src/agent/bridgeExecutor');
    const badResolvers: Array<() => AgyBridgeModeDecision> = [
      () => {
        throw new Error('resolver exploded');
      },
      () => undefined as unknown as AgyBridgeModeDecision,
    ];
    for (const badResolver of badResolvers) {
      setAgyBridgeModeResolver(badResolver);
      const judgePrompts: string[] = [];
      const generate = vi.fn(
        async (
          _messages: SessionMessage[],
          _system: unknown,
          _tools: unknown,
          _abort: unknown,
          opts?: GenerateOptsShape,
        ) => {
          if (opts?.taskType === JUDGE_TASK_TYPE) {
            judgePrompts.push('judge-called');
            return { content: 'not-json', finishReason: 'stop' as const };
          }
          return { content: '收到', finishReason: 'stop' as const };
        },
      );
      const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
      const runtime = createWorkflowRuntime({ generate });
      const session = runtime.createSession({ agentName: 'writer', projectPath });
      // 预检吞异常（保守跳过判定，turn 装配面不炸）；lane 判定处的同源异常走 turn error
      // 面（响亮失败——resolver 契约违反，fail-safe 不误入桥车道，既有行为）。
      await runtime
        .streamMessage({
          sessionId: session.id,
          content: '写点什么',
          abortSignal: new AbortController().signal,
          sendEvent: () => {},
        })
        .catch(() => {
          /* turn error 面——判定零执行才是本用例锚点 */
        });
      expect(judgePrompts).toHaveLength(0);
      // 状态注记在 lane 分叉前已追加（降级措辞级）——预检异常不影响注记面。
      const note = [...session.messages].reverse().find((m) => m.kind === 'session_state_note');
      expect(note?.content).toContain(SIGNAL_ANCHOR);
      expect(note?.content).not.toContain(REC_ANCHOR);
    }
  });

  it('CR-3 双档缺席（judge 与 dialogue 均未指派）→ 回落 dialogue 探针仍 undefined → 保守拦（resolver 判 off 也不放行）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');

    // resolver 明确判 off，但不注入 slot resolver——G4 判据 judge 缺席回落 dialogue 亦
    // undefined → probe 不伪造哨兵，保守跳过（quadrant-8：双缺席本就不在对话主路径）。
    const { setAgyBridgeModeResolver } = await import('../src/agent/bridgeExecutor');
    setAgyBridgeModeResolver(() => ({ mode: 'off', reason: 'not-cli' }));

    const judgeJson = JSON.stringify({
      items: [{ name: 'alpha-method', reason: '根基未立先定前提' }],
    });
    const { judgePrompts, notes, session } = await streamOneTurn(judgeJson);

    // 判定零执行 + 信号行落降级措辞级；runLoop 纯文本路径照常（lane 判定处哨兵判 off）。
    expect(judgePrompts).toHaveLength(0);
    expect(notes.join('\n')).toContain(SIGNAL_ANCHOR);
    expect(notes.join('\n')).not.toContain(REC_ANCHOR);
    expect([...session.messages].reverse().some((m) => m.role === 'assistant')).toBe(true);
  });

  it('G4 缺席回落（F1 回归防护）：judge 缺席 ∧ dialogue=HTTP → 放行，判定真跑（auto-pick 代理——纯 HTTP 最小配置零回归）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');

    // judge 未指派 → 判定 wire 落 'default' 哨兵 auto-pick（生产落首个有启用模型的 key）；
    // 回落 dialogue 探针 = 落点最优代理——只配对话档（HTTP）的纯 HTTP 最小配置用户行为零变化。
    const { setAgyBridgeModeResolver } = await import('../src/agent/bridgeExecutor');
    setAgyBridgeModeResolver(({ modelRef }) =>
      modelRef.keyId === 'agy' ? { mode: 'bridge' } : { mode: 'off', reason: 'not-cli' },
    );
    const { setTaskSlotResolver } = await import('../src/runtime/taskModelRouting');
    setTaskSlotResolver((slot) =>
      slot === 'dialogue' ? { keyId: 'http', modelId: 'h' } : undefined,
    );

    const judgeJson = JSON.stringify({
      items: [{ name: 'alpha-method', reason: '根基未立先定前提' }],
    });
    const { judgePrompts, notes } = await streamOneTurn(judgeJson);

    // 放行：判定真跑 + 推荐信号行成功态（AC3 象限 6——换锚若无回落此处将静默翻拦）。
    expect(judgePrompts).toHaveLength(1);
    expect(notes.join('\n')).toContain(REC_ANCHOR);
  });

  it('G4 缺席回落：judge 缺席 ∧ dialogue=agy → 回落探针判桥可能 → 拦（AC6 真值表行）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');

    const { setAgyBridgeModeResolver } = await import('../src/agent/bridgeExecutor');
    setAgyBridgeModeResolver(({ modelRef }) =>
      modelRef.keyId === 'agy' ? { mode: 'bridge' } : { mode: 'off', reason: 'not-cli' },
    );
    const { setTaskSlotResolver } = await import('../src/runtime/taskModelRouting');
    setTaskSlotResolver((slot) =>
      slot === 'dialogue' ? { keyId: 'agy', modelId: 'a' } : undefined,
    );

    const judgeJson = JSON.stringify({
      items: [{ name: 'alpha-method', reason: '根基未立先定前提' }],
    });
    const { judgePrompts, notes } = await streamOneTurn(judgeJson);

    // 回落 dialogue=agy → probe 桥可能 → 拦：零判定调用 + 降级措辞级（agy-only 用户照旧跳过）。
    expect(judgePrompts).toHaveLength(0);
    expect(notes.join('\n')).toContain(SIGNAL_ANCHOR);
    expect(notes.join('\n')).not.toContain(REC_ANCHOR);
  });

  it('G4 declined 行（AC2/F2 钉死）：judge=agy ∧ 同意态 declined → resolver 判 off → 放行（CLI 文本车道语义）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');

    // resolver 语义「桥不可用」≠「网关不可服务」：declined → off → probe false → 放行——
    // 判定与 multi-review 审核族同机制经 CLI 文本车道服务，不随同意态停摆。
    const { setAgyBridgeModeResolver } = await import('../src/agent/bridgeExecutor');
    setAgyBridgeModeResolver(({ modelRef }) =>
      modelRef.keyId === 'agy'
        ? { mode: 'off', reason: 'declined' }
        : { mode: 'off', reason: 'not-cli' },
    );
    const { setTaskSlotResolver } = await import('../src/runtime/taskModelRouting');
    setTaskSlotResolver((slot) =>
      slot === 'dialogue' || slot === 'review-judge' ? { keyId: 'agy', modelId: 'a' } : undefined,
    );

    const judgeJson = JSON.stringify({
      items: [{ name: 'alpha-method', reason: '根基未立先定前提' }],
    });
    const { judgePrompts, notes } = await streamOneTurn(judgeJson);

    expect(judgePrompts).toHaveLength(1);
    expect(notes.join('\n')).toContain(REC_ANCHOR);
  });

  it('G4 quadrant-5（CR-6）：dialogue=HTTP ∧ judge=agy(ok) → 判定拦 + bridgePossible false（桥零执行零反扫）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');

    // 生产 resolver 真值表镜像（key 级 protocol：agy → bridge，HTTP → off/not-cli）。本象限
    // = prd Req2 披露的行为收窄面：换锚前 dialogue=HTTP → 门放行 → 判定经 CLI 文本车道真跑；
    // 换锚后门读 judge 档（agy 桥可能）→ 拦——判定停、信号行降级、桥装配与反射税零付费。
    const { registerBuiltinTools } = await import('../src/tool/builtin');
    registerBuiltinTools();
    const { setAgyBridgeModeResolver, setBridgeTurnFn } = await import(
      '../src/agent/bridgeExecutor'
    );
    setAgyBridgeModeResolver(({ modelRef }) =>
      modelRef.keyId === 'agy' ? { mode: 'bridge' } : { mode: 'off', reason: 'not-cli' },
    );
    const { setTaskSlotResolver } = await import('../src/runtime/taskModelRouting');
    setTaskSlotResolver((slot) =>
      slot === 'dialogue'
        ? { keyId: 'http', modelId: 'h' }
        : slot === 'review-judge'
          ? { keyId: 'agy', modelId: 'a' }
          : undefined,
    );
    let bridgeTurns = 0;
    let capturedRequest: BridgeTurnRequest | undefined;
    setBridgeTurnFn(async (request) => {
      bridgeTurns += 1;
      capturedRequest = request;
      return {
        text: '不应到达的桥终文。',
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

    const judgePrompts: string[] = [];
    const generate = vi.fn(
      async (
        _messages: SessionMessage[],
        _system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: GenerateOptsShape,
      ) => {
        if (opts?.taskType === JUDGE_TASK_TYPE) {
          judgePrompts.push('judge-called');
          return { content: 'not-json', finishReason: 'stop' as const };
        }
        return { content: '收到', finishReason: 'stop' as const };
      },
    );
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    // 历史预置非方法论 skill 装载痕迹（kind 缺省 → 9.5 信号门读 'other-skill' 门照开）：
    // 使「桥可能回合才付费」的 activeSkill 反扫有真实工作量（readLatestActiveSkillMetadata
    // 命中 → resolveLatestActiveSkillMetadata → runtime.loadSkill）——零反扫由 loadSkill
    // 计数钉死（见下方计数锚注记；mirror AC5 混合配置用例 answeredAskAuthorCount 的反向锚）。
    session.messages.push({
      id: 'seed-active-skill',
      role: 'tool',
      content: '',
      createdAt: Date.now(),
      toolResults: [
        {
          toolCallId: 'seed-call',
          toolName: 'skill',
          output: '',
          metadata: { activeSkill: { name: 'alpha-method', allowedTools: ['scene_graph_update'] } },
        },
      ],
    });
    const loadSkillSpy = vi.spyOn(runtime, 'loadSkill');
    await runtime.streamMessage({
      sessionId: session.id,
      content: '写点什么',
      abortSignal: new AbortController().signal,
      sendEvent: () => {},
    });

    // 判定拦（judge=agy(ok) 桥可能）：零判定调用 + 信号行降级措辞级。
    expect(judgePrompts).toHaveLength(0);
    const note = [...session.messages].reverse().find((m) => m.kind === 'session_state_note');
    expect(note?.content).toContain(SIGNAL_ANCHOR);
    expect(note?.content).not.toContain(REC_ANCHOR);
    // bridgePossible false（D2 独立求值：dialogue=HTTP → off）：桥零执行、BridgeTurnRequest
    // 零构造、activeSkill 反扫零付费。P0-3a 单轮作用域归位后，上一轮未标 kind='methodology' 的
    // 非方法论 skill 不再跨新用户轮次残留，因此既不会由桥反扫、也不会由 loop 跨轮恢复（loadSkill 恰 0 次）。
    expect(bridgeTurns).toBe(0);
    expect(capturedRequest).toBeUndefined();
    expect(loadSkillSpy).toHaveBeenCalledTimes(0);
  });

  it('resolver 未装配（HTTP 常态）→ 必非桥，判定照常执行', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');

    // 不装 resolver（__clearBridgeSeamsForTest 后的缺省态）。
    const judgeJson = JSON.stringify({
      items: [{ name: 'alpha-method', reason: '根基未立先定前提' }],
    });
    const { judgePrompts, session } = await streamOneTurn(judgeJson);

    expect(judgePrompts).toHaveLength(1);
    const note = [...session.messages].reverse().find((m) => m.kind === 'session_state_note');
    expect(note?.content).toContain(REC_ANCHOR);
  });
});

describe('9.1 W2 — CR-20 能力段 leader 专属化（三 child 车道不得段）', () => {
  let projectPath = '';
  let homePath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-method-cr20-project-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-method-cr20-home-'));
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

  it('leader owns the methodology segment; both child forms omit it and standalone compiled execution refuses missing authority', async () => {
    writeMethodologySkill(projectPath, 'six-step-method', '场景设计');

    const systems: string[] = [];
    const generate = vi.fn(async (_messages: unknown, system: unknown) => {
      systems.push(String(system));
      return { content: 'ok', finishReason: 'stop' as const };
    });
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { SkillRegistry } = await import('../src/skill/runtime/registry');
    // skill 执行器 fixture（mirror workflow-stream-delta.test.ts 装配点直驱：compiledPlan 指令节点）。
    const skillRegistry = new SkillRegistry();
    skillRegistry.register({
      format: 'manifest',
      name: 'story-setup',
      description: 'Prepare the story context',
      location: path.join(projectPath, 'skills-fixture', 'story-setup'),
      entryPath: path.join(projectPath, 'skills-fixture', 'story-setup', 'skill.json'),
      prompt: 'Prepare the story context.',
      workflowMode: 'workflow',
      assets: { references: [], scripts: [] },
      compiledPlan: {
        entryNodeId: 'instruction',
        nodes: [
          { id: 'instruction', type: 'instruction', content: '先收集设定。' },
          { id: 'finish', type: 'finish' },
        ],
        edges: [],
      },
    });
    const runtime = createWorkflowRuntime({ generate, skillRegistry });
    const session = runtime.createSession({ agentName: 'writer', projectPath });

    // ① leader（buildMainRunConfig 装配——CR-20 上移后的唯一得段车道）。
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    // ② .md child（runChildAgent）。
    await runtime.runSubagent(session.id, 'researcher', '查资料');
    // ③ yaml 契约 child（runChildAgentWithExplicitSystem——dispatch_* 全走此装配点）。
    await runtime.runAgentWithExplicitSystem(
      session.id,
      'adjudicator-agent',
      { question: '哪个更好' },
      {
        allowedTools: [],
      },
    );
    // Standalone compiled execution has no live native occurrence and cannot borrow the latest turn.
    await expect(runtime.executeSkill('story-setup', { sessionId: session.id })).rejects.toThrow(
      'native-skill-instruction:original-unavailable',
    );
    expect(systems).toHaveLength(3); // No fourth physical generation without source authority.
    expect(systems[0]).toContain(SEGMENT_HEADER);
    // 9.3 D13 同型：提问回路全部机械 leader 会话绑定，child 拿清单只会建议一条它无法主持的回路。
    for (const childSystem of systems.slice(1)) {
      expect(childSystem).not.toContain(SEGMENT_HEADER);
    }
  });

  it('零方法论：leader 段缺省不炸（CR-20 迁移后三态防御形态保持）', async () => {
    const systems: string[] = [];
    const generate = vi.fn(async (_messages: unknown, system: unknown) => {
      systems.push(String(system));
      return { content: 'ok', finishReason: 'stop' as const };
    });
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({ agentName: 'writer', projectPath });

    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });

    expect(systems).toHaveLength(1);
    expect(systems[0]).not.toContain(SEGMENT_HEADER);
    // prompt 其余部分照常组装（降级不炸 prompt 的回归锚）。
    expect(systems[0]).toContain('Project path');
  });
});

describe('9.1 CR-5 — skill 目录构建失败降级（turn 不中止）', () => {
  let projectPath = '';
  let homePath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-method-cr5-project-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-method-cr5-home-'));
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
    // mock 解除显式做（resetModules 清模块缓存，doMock 注册不放心的面不赌语义）——
    // 防抛错桩泄漏进文件内后续/并行序的其他用例。
    vi.doUnmock('../src/skill/catalog');
    vi.restoreAllMocks();
    vi.resetModules();
  });

  function writeProjectYaml(doc: Record<string, unknown>): void {
    writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(doc), 'utf8');
  }

  it('catalog 构建抛错 → turn 正常走：能力段缺省 + 提议信号缺省 + 降级 warn 留痕', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'six-step-method', '场景设计');

    // 整盘打桩：buildSkillCatalog 抛错（镜像真实故障面——盘点 IO/配置读意外炸），其余导出照旧
    //（装配位降级空表后 listMethodologies 等下游不再被触达）。
    vi.doMock('../src/skill/catalog', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/skill/catalog')>();
      return {
        ...actual,
        buildSkillCatalog: async (): Promise<SkillCatalog> => {
          throw new Error('boom: catalog scan exploded');
        },
      };
    });

    const { logger } = await import('../src/logger');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const captured: CapturedTurn[] = [];
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate: vi.fn(
        async (
          messages: SessionMessage[],
          system: unknown,
          _tools: unknown,
          _abort: unknown,
          opts?: GenerateOptsShape,
        ) => {
          if (opts?.taskType === JUDGE_TASK_TYPE || opts?.taskType === RESEARCH_TASK_TYPE) {
            return { content: 'not-json', finishReason: 'stop' as const };
          }
          captured.push({
            system: String(system),
            note: messages.find((m) => m.content.includes('<session_state readonly="true">')),
          });
          return { content: '收到', finishReason: 'stop' as const };
        },
      ),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });

    // turn 正常走完（不因目录故障中止）：恰一次 generate + system/注记照常产出。
    expect(captured).toHaveLength(1);
    // 能力段缺省（空表 → 可用清单空 → 段 undefined）+ 提议信号缺省（空候选）。
    expect(captured[0]?.system).not.toContain(SEGMENT_HEADER);
    expect(captured[0]?.note?.content).not.toContain(SIGNAL_ANCHOR);
    // 降级不可无声（mirror Edge-006 降级纪律）：warn 留痕。
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.stringContaining('boom') }),
      'skill catalog build failed → empty catalog downgrade (skill lists / proposal station omitted)',
    );
  });
});

describe('9.5 CR-1 三件套 — 拉取持久化 / 新鲜度 / 后台补算（workflow 级）', () => {
  let projectPath = '';
  let homePath = '';
  /** 动态 import 的 bridgeExecutor 实例（G4 拉取端门用例装 mode resolver——用例间清缝）。 */
  let bridgeModule: typeof import('../src/agent/bridgeExecutor') | undefined;

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-method-rec-cr1-project-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-method-rec-cr1-home-'));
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

  const JSON_OLD = JSON.stringify({
    items: [{ name: 'alpha-method', reason: '根基未立先定前提' }],
  });
  const JSON_NEW = JSON.stringify({
    items: [{ name: 'beta-method', reason: '语境已变，先立场结构' }],
  });

  /**
   * 判定捕获 runtime：judge 车道按 mode 分流（immediate 回 json / deferred 挂起待 resolve），
   * runLoop 车道回纯文本。judgeCalls 记考卷文本（计数即 LLM 判定调用次数）。
   */
  async function makeRecRuntime() {
    const judgeCalls: string[] = [];
    const maintenanceActions: string[] = [];
    const deferredResolvers: Array<(value: { content: string; finishReason: string }) => void> = [];
    let judgeMode: 'immediate' | 'deferred' = 'immediate';
    let judgeJson = JSON_OLD;
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { resolveTaskModel } = await import('../src/runtime/taskModelRouting');
    const generate = vi.fn(
      async (
        messages: SessionMessage[],
        _system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: GenerateOptsShape,
      ) => {
        if (opts?.taskType === JUDGE_TASK_TYPE) {
          judgeCalls.push(String(messages[0]?.content ?? ''));
          if (judgeMode === 'deferred') {
            return new Promise<{ content: string; finishReason: string }>((resolve) => {
              deferredResolvers.push(resolve);
            });
          }
          return { content: judgeJson, finishReason: 'stop' as const };
        }
        return { content: '收到', finishReason: 'stop' as const };
      },
    );
    const runtime = createWorkflowRuntime({ generate });
    return {
      runtime,
      // Scheduling dependency only; actual main capture/source validation is qualified in shell.
      maintenanceRead: (sessionId: string) => ({
        sessionId,
        begin: () => {
          maintenanceActions.push(sessionId);
          return {
            generate,
            modelRef: resolveTaskModel('review-judge') ?? resolveTaskModel('dialogue'),
            signal: new AbortController().signal,
            validateSource: () => {
              if (!runtime.getSession(sessionId))
                throw new Error('native-unit-selected-session-missing');
            },
            resolveExternalTurnMode: async (ref: { keyId: string } | undefined) =>
              ref?.keyId === 'agy' ? ('text-only' as const) : undefined,
            finish: async () => undefined,
          };
        },
      }),
      maintenanceActions,
      judgeCalls,
      deferredResolvers,
      setJudgeMode: (mode: 'immediate' | 'deferred') => {
        judgeMode = mode;
      },
      setJudgeJson: (json: string) => {
        judgeJson = json;
      },
    };
  }

  it('拉取持久化 roundtrip（重启恢复）：判定成功原子落盘；清内存缓存后拉取读回同形 + 零补算', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');
    writeMethodologySkill(projectPath, 'beta-method', '场景设计');

    const { runtime, judgeCalls } = await makeRecRuntime();
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    expect(judgeCalls).toHaveLength(1);

    // CR-1 #1：判定成功 → <project>/.closure/methodology-recommendation.json 原子在位。
    const filePath = path.join(
      projectPath,
      WORKSPACE_DIRECTORY_NAME,
      'methodology-recommendation.json',
    );
    expect(existsSync(filePath)).toBe(true);
    const persisted = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    expect(persisted.fingerprint).toBe(session.methodologyRecFingerprint);

    // 模拟重启（进程内）：清模块级缓存（与 workflow 同一模块实例）→ 拉取走磁盘读回。
    const recModule = await import('../src/runtime/methodologyRecommendation');
    recModule.__clearMethodologyRecommendationCachesForTest();
    const payload = await runtime.getMethodologyRecommendation(projectPath);
    expect(payload?.fingerprint).toBe(session.methodologyRecFingerprint);
    expect(payload?.items[0]?.name).toBe('alpha-method');
    // 新鲜度一致（项目状态未变）→ 直接服务存储结果，零补算。
    expect(judgeCalls).toHaveLength(1);
  });

  it('新鲜度一致（拉取时项目状态未变）→ 服务存储结果零 LLM', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');

    const { runtime, judgeCalls } = await makeRecRuntime();
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    expect(judgeCalls).toHaveLength(1);

    const payload = await runtime.getMethodologyRecommendation(projectPath);
    expect(payload?.items[0]?.name).toBe('alpha-method');
    expect(judgeCalls).toHaveLength(1); // 拉取零 LLM（读侧通道）
  });

  it('新鲜度不一致 → 先返旧结果（不阻塞拉取）+ 后台补算落新结果（CR-9：失败保留 stale 由模块级用例钉）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');
    writeMethodologySkill(projectPath, 'beta-method', '场景设计');

    const {
      runtime,
      maintenanceRead,
      maintenanceActions,
      judgeCalls,
      deferredResolvers,
      setJudgeMode,
      setJudgeJson,
    } = await makeRecRuntime();
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    expect(judgeCalls).toHaveLength(1);

    // 事实变更（灵感改口 → 指纹变）+ 后台判定挂起（deferred）——拉取必须先行返回旧结果。
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '改口的新灵感方向' } });
    setJudgeMode('deferred');
    setJudgeJson(JSON_NEW);
    const stalePayload = await runtime.getMethodologyRecommendation(
      projectPath,
      maintenanceRead(session.id),
    );
    expect(stalePayload?.items[0]?.name).toBe('alpha-method'); // 先服务旧结果（陈旧展示窗收口）
    expect(stalePayload?.fingerprint).toBe(session.methodologyRecFingerprint);

    // 后台补算已发起（deferred 挂起中拉取已返回——不阻塞 IPC 的可观测面）。
    await vi.waitFor(
      () => {
        expect(deferredResolvers.length).toBeGreaterThanOrEqual(1);
      },
      { timeout: 3000, interval: 20 },
    );
    expect(maintenanceActions).toEqual([session.id]);

    // 后台判定归来 → per-project 落新结果；再拉取即新。
    deferredResolvers[0]!({ content: JSON_NEW, finishReason: 'stop' });
    await vi.waitFor(
      async () => {
        const next = await runtime.getMethodologyRecommendation(projectPath);
        expect(next?.items[0]?.name).toBe('beta-method');
      },
      { timeout: 3000, interval: 50 },
    );
  });

  it('无存储结果（从未判定）→ 拉取 null 且不首发判定（prd 非目标：判定只挂 leader turn 装配）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');

    const { runtime, judgeCalls } = await makeRecRuntime();
    // 不跑任何 leader turn——直接拉取。
    const payload = await runtime.getMethodologyRecommendation(projectPath);
    expect(payload).toBeNull();
    expect(judgeCalls).toHaveLength(0);
  });

  it('project-only stale reads never guess a session or native source after model selection changes', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');
    writeMethodologySkill(projectPath, 'beta-method', '场景设计');

    // 生产 resolver 真值表镜像（key 级 protocol：agy → bridge，HTTP → off/not-cli）。
    bridgeModule = await import('../src/agent/bridgeExecutor');
    const { setAgyBridgeModeResolver } = bridgeModule;
    setAgyBridgeModeResolver(({ modelRef }) =>
      modelRef.keyId === 'agy' ? { mode: 'bridge' } : { mode: 'off', reason: 'not-cli' },
    );
    const { setTaskSlotResolver } = await import('../src/runtime/taskModelRouting');
    // 首轮全 HTTP：turn 端门放行，判定成功落盘。
    setTaskSlotResolver((slot) =>
      slot === 'dialogue' || slot === 'review-judge' ? { keyId: 'http', modelId: 'h' } : undefined,
    );

    const { runtime, judgeCalls, deferredResolvers, setJudgeMode } = await makeRecRuntime();
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    expect(judgeCalls).toHaveLength(1);

    // 改指派双 agy + 事实变更（指纹陈旧）+ 后台判定挂起（deferred——误发起即被捕获）。
    setTaskSlotResolver((slot) =>
      slot === 'dialogue' || slot === 'review-judge' ? { keyId: 'agy', modelId: 'a' } : undefined,
    );
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '改口的新灵感方向' } });
    setJudgeMode('deferred');
    const stalePayload = await runtime.getMethodologyRecommendation(projectPath);
    // stale 先服务语义不变（旧结果照返，不阻塞 IPC）。
    expect(stalePayload?.items[0]?.name).toBe('alpha-method');

    // 没有 selected locator 的只读拉取不得新签发维护调用；协议与旧 bridge 同意态无关。
    // 负断言双采样静默期（CR-3 加固，替换 150ms 单点 sleep 的假绿风险）：refresh 是
    // fire-and-forget（void + .catch），误发起需跨若干 IO await 才推入 deferredResolvers
    // ——慢 CI 下发起可能晚于单点断言窗，窗口内零调用 ≠ 零发起。两次带间隔采样计数零位移
    // （静默期确认）才断零：观察窗内任何到达都会被第二采样捕获（spec testing-discipline
    // 负断言纪律的就地理由注明）。
    const firstSample = { judges: judgeCalls.length, deferred: deferredResolvers.length };
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect({ judges: judgeCalls.length, deferred: deferredResolvers.length }).toEqual(firstSample);
    expect(judgeCalls).toHaveLength(1);
    expect(deferredResolvers).toHaveLength(0);
  });

  it('G4 拉取端对称门：judge=HTTP（dialogue=agy）→ 补算照常发起（AC4 可服务面——门读 judge 档不读对话档）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');
    writeMethodologySkill(projectPath, 'beta-method', '场景设计');

    bridgeModule = await import('../src/agent/bridgeExecutor');
    const { setAgyBridgeModeResolver } = bridgeModule;
    setAgyBridgeModeResolver(({ modelRef }) =>
      modelRef.keyId === 'agy' ? { mode: 'bridge' } : { mode: 'off', reason: 'not-cli' },
    );
    const { setTaskSlotResolver } = await import('../src/runtime/taskModelRouting');
    setTaskSlotResolver((slot) =>
      slot === 'dialogue' || slot === 'review-judge' ? { keyId: 'http', modelId: 'h' } : undefined,
    );

    const { runtime, maintenanceRead, judgeCalls, deferredResolvers, setJudgeMode, setJudgeJson } =
      await makeRecRuntime();
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    expect(judgeCalls).toHaveLength(1);

    // 改指派：dialogue=agy（桥）、judge 保持 HTTP——拉取端门读 judge 档 → 放行。
    setTaskSlotResolver((slot) =>
      slot === 'dialogue'
        ? { keyId: 'agy', modelId: 'a' }
        : slot === 'review-judge'
          ? { keyId: 'http', modelId: 'h' }
          : undefined,
    );
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '改口的新灵感方向' } });
    setJudgeMode('deferred');
    setJudgeJson(JSON_NEW);
    const stalePayload = await runtime.getMethodologyRecommendation(
      projectPath,
      maintenanceRead(session.id),
    );
    expect(stalePayload?.items[0]?.name).toBe('alpha-method');

    // 后台补算照常发起（deferred 挂起可见）→ 归来落新结果，再拉取即新。
    await vi.waitFor(
      () => {
        expect(deferredResolvers.length).toBeGreaterThanOrEqual(1);
      },
      { timeout: 3000, interval: 20 },
    );
    deferredResolvers[0]!({ content: JSON_NEW, finishReason: 'stop' });
    await vi.waitFor(
      async () => {
        const next = await runtime.getMethodologyRecommendation(projectPath);
        expect(next?.items[0]?.name).toBe('beta-method');
      },
      { timeout: 3000, interval: 50 },
    );
  });

  it('selected stale refresh resolves an unassigned judge from native AGY dialogue and replaces saved recommendations', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');
    writeMethodologySkill(projectPath, 'beta-method', '场景设计');

    bridgeModule = await import('../src/agent/bridgeExecutor');
    const { setAgyBridgeModeResolver } = bridgeModule;
    setAgyBridgeModeResolver(({ modelRef }) =>
      modelRef.keyId === 'agy' ? { mode: 'bridge' } : { mode: 'off', reason: 'not-cli' },
    );
    const { setTaskSlotResolver } = await import('../src/runtime/taskModelRouting');
    // 首轮 judge 在场（HTTP）判定成功落盘——存下 stale 服务基线。
    setTaskSlotResolver((slot) =>
      slot === 'dialogue' || slot === 'review-judge' ? { keyId: 'http', modelId: 'h' } : undefined,
    );

    const {
      runtime,
      maintenanceRead,
      maintenanceActions,
      judgeCalls,
      deferredResolvers,
      setJudgeMode,
      setJudgeJson,
    } = await makeRecRuntime();
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    expect(judgeCalls).toHaveLength(1);

    // 精确 selected source + native AGY 文本路由允许 fresh 维护，不复用旧对话 grant。
    setTaskSlotResolver((slot) =>
      slot === 'dialogue' ? { keyId: 'agy', modelId: 'a' } : undefined,
    );
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '改口的新灵感方向' } });
    setJudgeMode('deferred');
    setJudgeJson(JSON_NEW);
    const stalePayload = await runtime.getMethodologyRecommendation(
      projectPath,
      maintenanceRead(session.id),
    );
    expect(stalePayload?.items[0]?.name).toBe('alpha-method'); // stale 先服务语义不变

    await vi.waitFor(() => expect(deferredResolvers).toHaveLength(1));
    expect(maintenanceActions).toEqual([session.id]);
    expect(judgeCalls).toHaveLength(2);
    deferredResolvers[0]!({ content: JSON_NEW, finishReason: 'stop' });
    await vi.waitFor(async () =>
      expect((await runtime.getMethodologyRecommendation(projectPath))?.items[0]?.name).toBe(
        'beta-method',
      ),
    );
  });

  it('G4 拉取端对称门（CR-12 极性二）：judge 缺席 ∧ dialogue 槽=HTTP → 回落探针判 off → 补算照常发起', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    writeMethodologySkill(projectPath, 'alpha-method', '整体设计');
    writeMethodologySkill(projectPath, 'beta-method', '场景设计');

    bridgeModule = await import('../src/agent/bridgeExecutor');
    const { setAgyBridgeModeResolver } = bridgeModule;
    setAgyBridgeModeResolver(({ modelRef }) =>
      modelRef.keyId === 'agy' ? { mode: 'bridge' } : { mode: 'off', reason: 'not-cli' },
    );
    const { setTaskSlotResolver } = await import('../src/runtime/taskModelRouting');
    setTaskSlotResolver((slot) =>
      slot === 'dialogue' || slot === 'review-judge' ? { keyId: 'http', modelId: 'h' } : undefined,
    );

    const { runtime, maintenanceRead, judgeCalls, deferredResolvers, setJudgeMode, setJudgeJson } =
      await makeRecRuntime();
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.sendMessage({ sessionId: session.id, content: '写点什么' });
    expect(judgeCalls).toHaveLength(1);

    // 改指派：judge 撤指派（缺席）、dialogue 保持 HTTP——回落探针判 off → 放行补算
    //（判定 wire 落 'default' 哨兵 auto-pick——与 turn 端缺席回落同语义）。
    setTaskSlotResolver((slot) =>
      slot === 'dialogue' ? { keyId: 'http', modelId: 'h' } : undefined,
    );
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '改口的新灵感方向' } });
    setJudgeMode('deferred');
    setJudgeJson(JSON_NEW);
    const stalePayload = await runtime.getMethodologyRecommendation(
      projectPath,
      maintenanceRead(session.id),
    );
    expect(stalePayload?.items[0]?.name).toBe('alpha-method');

    // 补算照常发起（deferred 挂起可见）→ 归来落新结果，再拉取即新。
    await vi.waitFor(
      () => {
        expect(deferredResolvers.length).toBeGreaterThanOrEqual(1);
      },
      { timeout: 3000, interval: 20 },
    );
    deferredResolvers[0]!({ content: JSON_NEW, finishReason: 'stop' });
    await vi.waitFor(
      async () => {
        const next = await runtime.getMethodologyRecommendation(projectPath);
        expect(next?.items[0]?.name).toBe('beta-method');
      },
      { timeout: 3000, interval: 50 },
    );
  });

  it('.closure/skills 主路径优先扫描并兼容 .orison/skills 历史回退（同名以 .closure/skills 为准）', async () => {
    const primaryDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'skills', 'dual-method');
    const legacyDir = path.join(projectPath, '.orison', 'skills', 'dual-method');
    const fallbackOnlyDir = path.join(projectPath, '.orison', 'skills', 'legacy-only-method');
    mkdirSync(primaryDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(fallbackOnlyDir, { recursive: true });
    writeFileSync(
      path.join(primaryDir, 'SKILL.md'),
      [
        '---',
        'name: dual-method',
        'kind: methodology',
        'appliesTo: 新主目录优先',
        'produces: scene-design',
        'allowed-tools: [scene_graph_update, creative_brief_update]',
        'permission: suggest',
        '---',
        '',
        '主路径正文。',
      ].join('\n'),
      'utf-8',
    );
    writeFileSync(
      path.join(legacyDir, 'SKILL.md'),
      [
        '---',
        'name: dual-method',
        'kind: methodology',
        'appliesTo: 旧回退目录',
        'produces: scene-design',
        'allowed-tools: [scene_graph_update, creative_brief_update]',
        'permission: suggest',
        '---',
        '',
        '旧路径正文。',
      ].join('\n'),
      'utf-8',
    );
    writeFileSync(
      path.join(fallbackOnlyDir, 'SKILL.md'),
      [
        '---',
        'name: legacy-only-method',
        'kind: methodology',
        'appliesTo: 仅旧目录存在',
        'produces: scene-design',
        'allowed-tools: [scene_graph_update, creative_brief_update]',
        'permission: suggest',
        '---',
        '',
        '兼容回退正文。',
      ].join('\n'),
      'utf-8',
    );

    const { buildSkillCatalog } = await import('../src/skill/catalog');
    const catalog: SkillCatalog = await buildSkillCatalog(projectPath);
    expect(catalog.byName.get('dual-method')?.appliesTo).toBe('新主目录优先');
    expect(catalog.byName.get('dual-method')?.source).toBe('project');
    expect(catalog.byName.get('legacy-only-method')?.appliesTo).toBe('仅旧目录存在');
    expect(catalog.byName.get('legacy-only-method')?.source).toBe('project');
  });
});
