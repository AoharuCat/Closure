import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMessage } from '../src/types';

// ─────────────────────────────────────────────────────────────────────────────
// 9.4 W2（task 09-24-e9-4-genre-taxonomy design §4）：leader 接线三件——
// ① radar 题材强调先验行（buildSessionStateSnapshot 的 pipelineStage 块内，三态：genre_tags 空 →
//    缺省 / 非空 → 行在场含标签清单 / creative_brief 解析失败 → 缺省 + warn 单行，mirror
//    preferencesParseFailed 形态）；
// ② Genre 承诺能力段措辞升级（教「先看状态注记的题材先验行、按 genre_tags 路由 playbook 检索词」
//    ——静态段只教去哪看，动态事实走 radar 行）；
// ③ 题材提议站（仅动态信号行，主动提议静态链行不动）：灵感已记 ∧ genre_tags 空 → 提议定类型；
//    genre_tags 非空 ∧ commitments 空 → 提议定核心承诺。
// 红线（AC7 / conclusions §3.10「类型 = 强调先验非门禁」）：先验行带「永不禁」兜底句；方法论提议
// 信号不因 genre_tags 在场而消失（两库独立，零过滤）；全 diff 无按 genre_tags 过滤方法论的逻辑。
//
// 验证方式：loader / 快照函数非 exported → 经 runtime 全链 end-to-end（mock 只 mock generate，
// mirror methodology-proposal-station.test.ts 断言形态）。
// ─────────────────────────────────────────────────────────────────────────────

/** 先验行本体锚（与 warn 行 / 能力段措辞区分——「题材先验」三处出现，锚取整句前缀）。 */
const PRIOR_LINE_ANCHOR = '题材先验：本项目类型标签';
/** 红线兜底句锚（AC7：只荐不禁——「永不禁」必须在场）。 */
const PRIOR_NOT_GATE_ANCHOR = '类型是先验不是门禁——信息差等其他路线永不禁';
/** 解析失败 warn 单行锚（mirror preferencesParseFailed「数据异常」形态）。 */
const PRIOR_WARN_ANCHOR = '题材先验：数据异常';
/** 提议站两行锚（互斥真值表判据）。 */
const GENRE_STATION_ANCHOR = '题材提议信号';
const COMMITMENT_STATION_ANCHOR = '承诺提议信号';
/** 能力段升级锚（静态段教去哪看——两段互引）。 */
const CAPABILITY_ROUTING_ANCHOR = '先看状态注记的题材先验行';
const CAPABILITY_ROUTING_RULE = '按项目当前 genre_tags 路由 playbook 检索词';
/** 方法论提议信号锚（红线负对照——类型在场不得消失）。 */
const METHODOLOGY_SIGNAL_ANCHOR = '方法论提议信号';

/** 合法方法论 skill（mirror methodology-proposal-station.test.ts 写入形态，过一致性校验）。 */
function writeMethodologySkill(projectPath: string, name: string, appliesTo?: string): void {
  const skillDir = path.join(projectPath, '.orison', 'skills', name);
  mkdirSync(skillDir, { recursive: true });
  const lines = ['---', `name: ${name}`, 'kind: methodology'];
  if (appliesTo) lines.push(`appliesTo: ${appliesTo}`);
  lines.push('produces: scene-design');
  lines.push('allowed-tools: [scene_graph_update, creative_brief_update]');
  lines.push('permission: suggest');
  lines.push('---', '', '提问序列正文。');
  writeFileSync(path.join(skillDir, 'SKILL.md'), lines.join('\n'), 'utf8');
}

describe('9.4 W2 — radar 题材先验行三态', () => {
  let projectPath = '';
  let homePath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-genre-prior-project-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-genre-prior-home-'));
    // homedir 隔离（mirror methodology-proposal-station.test.ts）：防真 home 的 skills.json 配置漏进断言。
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

  /** 跑 N 轮对话，每轮捕获最近一条状态注记。文本收束响应 → 每 turn 恰一次 generate。 */
  async function runTurns(contents: string[]): Promise<string[]> {
    const lastNotes: string[] = [];
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    // 9.6 W4：研究预检判定车道（taskType='research-precheck'）先于 runLoop——回非 JSON 降级
    //（零占位），不进 note 捕获与计数（methodology-judge 车道零候选本就不触发）。计数锚
    // 对话车道（dialogueCalls）非 generate 总调用（判定车道调用不计入）。
    let dialogueCalls = 0;
    const generate = vi.fn(
      async (
        messages: SessionMessage[],
        _system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: { taskType?: string },
      ) => {
        if (opts?.taskType === 'research-precheck') {
          return { content: 'not-json', finishReason: 'stop' as const };
        }
        dialogueCalls += 1;
        const notes = messages.filter((m) =>
          m.content.includes('<session_state readonly=\"true\">'),
        );
        lastNotes.push(notes[notes.length - 1]?.content ?? '');
        return { content: '收到', finishReason: 'stop' as const };
      },
    );
    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    for (const content of contents) {
      await runtime.sendMessage({ sessionId: session.id, content });
    }
    expect(dialogueCalls).toBe(contents.length);
    return lastNotes;
  }

  it('genre_tags 空（灵感已记）→ 先验行缺省（零注入零噪音，非空才注入）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });

    const [note] = await runTurns(['写点什么']);
    expect(note).not.toContain(PRIOR_LINE_ANCHOR);
    // 空态是合法常态非降级——不走 warn 行。
    expect(note).not.toContain(PRIOR_WARN_ANCHOR);
  });

  it('genre_tags 非空 → 先验行在场含标签清单 + 「永不禁」兜底句（红线 AC7 措辞锚）', async () => {
    writeProjectYaml({
      name: 'Test',
      creative_brief: {
        rawRequirement: '复仇少女夺回家产',
        genre_tags: ['悬疑', '无限流'],
        commitments: [{ type: 'HE', content: '结局圆满' }],
      },
    });

    const [note] = await runTurns(['写点什么']);
    expect(note).toContain(`${PRIOR_LINE_ANCHOR} = [悬疑、无限流]`);
    expect(note).toContain('提问、候选与方法论建议可优先贴合这些类型的强调面');
    expect(note).toContain(
      '题材 playbook 可用 search_craft(mode="craft", craftType="题材playbook") 查',
    );
    // 红线兜底句在场：先验非门禁——信息差等其他路线永不禁。
    expect(note).toContain(PRIOR_NOT_GATE_ANCHOR);
    // commitments 已定 → 两提议站皆缺省（真值表双满行的雷达面隔离断言）。
    expect(note).not.toContain(GENRE_STATION_ANCHOR);
    expect(note).not.toContain(COMMITMENT_STATION_ANCHOR);
  });

  it('creative_brief 解析失败 → 先验行缺省 + 单行如实告知 + 两站缺省（rawRequirement 宽容面不动）', async () => {
    // structure_pattern 非法枚举值 → briefParse 整体 fail（genre_tags 虽形态完好同判不可信——半解析
    // 形态不宽容抽取，design §4.1 三态）；compileSettingPrefix 对字符串值不抛（雷达整体不降级）。
    writeProjectYaml({
      name: 'Test',
      creative_brief: {
        rawRequirement: '复仇少女夺回家产',
        genre_tags: ['悬疑'],
        structure_pattern: 'bogus-pattern',
      },
    });

    // CR-14（9.4 CR 批）：loader 侧 logger.warn 留痕（mirror preferencesParseFailed 先例——雷达单行
    // 告知之外 loader 日志也记 zod 错误摘要，防「数据异常」只有渲染面无诊断面）。文件级单 spy。
    const { logger } = await import('../src/logger');
    const warnSpy = vi.spyOn(logger, 'warn');

    const [note] = await runTurns(['写点什么']);
    // 单行如实告知（mirror preferencesParseFailed「数据异常」形态，非静默弃守）。
    expect(note).toContain(
      '题材先验：数据异常，本轮不注入类型标签（修复 project.yaml 的 creative_brief 后恢复）',
    );
    // 不可信不判：先验行 + 两提议站皆缺省（tags 恰有值也不注入——guard 证明）。
    expect(note).not.toContain(PRIOR_LINE_ANCHOR);
    expect(note).not.toContain(GENRE_STATION_ANCHOR);
    expect(note).not.toContain(COMMITMENT_STATION_ANCHOR);
    // 既有宽容面零回归：rawRequirement 宽容抽取 → 里程碑事实照常（雷达其他事实不被拖垮）。
    expect(note).toContain('灵感已记');
    // loader 侧 warn 在场（含 projectPath 定位 + zod 错误摘要）。
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ projectPath }),
      expect.stringContaining('creative_brief parse failed'),
    );
  });

  it('CR-1：空白 tag 滤除（schema .min(1) 不拒纯空白——loader trim 后滤空，假非空不点亮先验行）', async () => {
    writeProjectYaml({
      name: 'Test',
      creative_brief: {
        rawRequirement: '复仇少女夺回家产',
        genre_tags: [' ', '\t'],
        commitments: [{ type: 'HE', content: '结局圆满' }],
      },
    });

    const [note] = await runTurns(['写点什么']);
    // 全空白 tag 归一后为空 → 先验行缺省（非降级，不走 warn 行）+ 定类型站照常触发。
    expect(note).not.toContain(PRIOR_LINE_ANCHOR);
    expect(note).not.toContain(PRIOR_WARN_ANCHOR);
    expect(note).toContain(GENRE_STATION_ANCHOR);
    expect(note).not.toContain(COMMITMENT_STATION_ANCHOR); // commitments 已定
  });

  it('CR-3：tag 内嵌控制字符清洗（换行/制表 → 空格——防拆注记行/伪造结构注入 leader 注记）', async () => {
    writeProjectYaml({
      name: 'Test',
      creative_brief: {
        rawRequirement: '复仇少女夺回家产',
        genre_tags: ['推\n理', '\t悬疑'],
        commitments: [{ type: 'HE', content: '结局圆满' }],
      },
    });

    const [note] = await runTurns(['写点什么']);
    expect(note).toContain(PRIOR_LINE_ANCHOR);
    // 换行/制表被清洗为空格（'推\n理' → '推 理'；'\t悬疑' trim 后 '悬疑'）——先验行单行完整。
    expect(note).toContain('= [推 理、悬疑]');
    // 原始控制字符形态不再注入（不拆注记行）。
    expect(note).not.toContain('推\n理');
  });

  it('CR-2：空洞承诺条目（type/content 纯空白）滤除 → 不再误压制承诺提议信号', async () => {
    writeProjectYaml({
      name: 'Test',
      creative_brief: {
        rawRequirement: '复仇少女夺回家产',
        genre_tags: ['都市'],
        commitments: [{ type: ' ', content: ' ' }],
      },
    });

    const [note] = await runTurns(['写点什么']);
    expect(note).toContain(PRIOR_LINE_ANCHOR);
    // 空洞条目归一后 commitments 为空 → 提议定核心承诺站照常触发（schema .min(1) 不拒纯空白的补漏）。
    expect(note).toContain(COMMITMENT_STATION_ANCHOR);
    expect(note).not.toContain(GENRE_STATION_ANCHOR);
  });

  it('Genre 承诺能力段措辞升级在场（静态段教去哪看——先验行/检索词路由两锚）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });

    const [note] = await runTurns(['写点什么']);
    expect(note).toContain(CAPABILITY_ROUTING_ANCHOR);
    expect(note).toContain(CAPABILITY_ROUTING_RULE);
    expect(note).toContain('如标签含『悬疑』则拉悬疑 playbook');
  });
});

describe('9.4 W2 — 题材提议站时机门真值表', () => {
  let projectPath = '';
  let homePath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-genre-station-project-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-genre-station-home-'));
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

  async function runTurn(content: string): Promise<string> {
    let note = '';
    let dialogueCalls = 0;
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    // 9.5 W2：判定调用（taskType='methodology-judge'）先于 runLoop——不进 note 捕获与计数，
    // 回非 JSON 让判定走降级（红线用例锚「方法论提议信号」降级态措辞，与 9.4 基线一致）。
    // 9.6 W4：研究预检判定车道（taskType='research-precheck'）同款分流降级（零占位）。
    const generate = vi.fn(
      async (
        messages: SessionMessage[],
        _system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: { taskType?: string },
      ) => {
        if (opts?.taskType === 'methodology-judge' || opts?.taskType === 'research-precheck') {
          return { content: 'not-json', finishReason: 'stop' as const };
        }
        dialogueCalls += 1;
        const notes = messages.filter((m) =>
          m.content.includes('<session_state readonly=\"true\">'),
        );
        note = notes[notes.length - 1]?.content ?? '';
        return { content: '收到', finishReason: 'stop' as const };
      },
    );
    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.sendMessage({ sessionId: session.id, content });
    expect(dialogueCalls).toBe(1);
    return note;
  }

  it('灵感已记 ∧ genre_tags 空 → 提议定类型（选择器指向 + 分寸句；承诺站缺省）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });

    const note = await runTurn('写点什么');
    expect(note).toContain(GENRE_STATION_ANCHOR);
    expect(note).toContain('还没定类型标签');
    // 编排交接：指向 W1 总览页轴分组选择器 + 对话直接定两通道。
    expect(note).toContain('总览页的类型选择器可以直接选');
    expect(note).toContain('也可以在对话里聊定');
    // 婉拒克制走措辞（mirror 方法论站分寸句——纯代码不判拒绝语义）。
    expect(note).toContain('提议一次就够');
    expect(note).toContain('婉拒过或已自己定了就不再提');
    expect(note).not.toContain(COMMITMENT_STATION_ANCHOR);
  });

  it('genre_tags 非空 ∧ commitments 空 → 提议定核心承诺（能力段流程指向 + playbook；定类型站缺省）', async () => {
    writeProjectYaml({
      name: 'Test',
      creative_brief: { rawRequirement: '复仇少女夺回家产', genre_tags: ['都市', '悬疑'] },
    });

    const note = await runTurn('写点什么');
    expect(note).toContain(COMMITMENT_STATION_ANCHOR);
    expect(note).toContain('还没定核心承诺');
    expect(note).toContain('Genre 设定/承诺能力段流程查题材 playbook');
    expect(note).toContain('提议一次就够');
    expect(note).not.toContain(GENRE_STATION_ANCHOR);
    // 同态下先验行在场（两行共存：先验 + 提议正交）。
    expect(note).toContain(PRIOR_LINE_ANCHOR);
  });

  it('双满（genre_tags 非空 ∧ commitments 非空）→ 两提议站皆缺省（先验行独在场）', async () => {
    writeProjectYaml({
      name: 'Test',
      creative_brief: {
        rawRequirement: '复仇少女夺回家产',
        genre_tags: ['都市'],
        commitments: [{ type: 'HE', content: '结局圆满' }],
      },
    });

    const note = await runTurn('写点什么');
    expect(note).not.toContain(GENRE_STATION_ANCHOR);
    expect(note).not.toContain(COMMITMENT_STATION_ANCHOR);
    expect(note).toContain(PRIOR_LINE_ANCHOR);
  });

  it('灵感未记（无 creative_brief，冷启动）→ 定类型站不触发（第一问协议本就覆盖，不双报）', async () => {
    writeProjectYaml({ name: 'Test' });

    const note = await runTurn('写点什么');
    expect(note).toContain('这是一个刚起步的项目');
    expect(note).not.toContain(GENRE_STATION_ANCHOR);
    expect(note).not.toContain(COMMITMENT_STATION_ANCHOR);
  });

  it('红线（AC7）：genre_tags 在场 + 方法论库在场 → 方法论提议信号照常共存（类型零过滤方法论面）', async () => {
    writeProjectYaml({
      name: 'Test',
      creative_brief: { rawRequirement: '复仇少女夺回家产', genre_tags: ['悬疑'] },
    });
    writeMethodologySkill(projectPath, 'information-gap-method', '信息设计');

    const note = await runTurn('写点什么');
    // 两库独立机械锚：题材先验行与方法论提议信号同注记共存——类型不锁/不缩方法论清单面。
    expect(note).toContain(PRIOR_LINE_ANCHOR);
    expect(note).toContain(METHODOLOGY_SIGNAL_ANCHOR);
    expect(note).toContain('information-gap-method');
    // 该态 commitments 空 → 承诺提议站同在场（三个信号行共存零互斥）。
    expect(note).toContain(COMMITMENT_STATION_ANCHOR);
  });
});

describe('9.4 W2 — hash 对账（genre_tags 变更 → 注记 diverge 重发）', () => {
  let projectPath = '';
  let homePath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-genre-hash-project-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-genre-hash-home-'));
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

  it('yaml 未变 → hash 门幂等不重发；genre_tags 变更 → snapshot 变化注记 diverge（不吃缓存旧值）', async () => {
    writeProjectYaml({ name: 'Test', creative_brief: { rawRequirement: '复仇少女夺回家产' } });
    const notesPerTurn: string[][] = [];
    const noteCountsPerTurn: number[] = [];
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    // 9.6 W4：研究预检判定车道（taskType='research-precheck'）先于 runLoop——回非 JSON 降级
    //（零占位），不进 note 捕获与计数（methodology-judge 车道零候选本就不触发）。
    const generate = vi.fn(
      async (
        messages: SessionMessage[],
        _system: unknown,
        _tools: unknown,
        _abort: unknown,
        opts?: { taskType?: string },
      ) => {
        if (opts?.taskType === 'research-precheck') {
          return { content: 'not-json', finishReason: 'stop' as const };
        }
        const notes = messages.filter((m) =>
          m.content.includes('<session_state readonly=\"true\">'),
        );
        noteCountsPerTurn.push(notes.length);
        notesPerTurn.push(notes.map((n) => n.content));
        return { content: '收到', finishReason: 'stop' as const };
      },
    );
    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({ agentName: 'writer', projectPath });

    await runtime.sendMessage({ sessionId: session.id, content: '第一轮' });
    // 负对照：yaml 未变 → 同快照同 hash → 不追加（仍恰 1 条注记）——证明下述 diverge 源于 genre_tags
    // 变更而非注记天然不稳定。
    await runtime.sendMessage({ sessionId: session.id, content: '第二轮' });
    expect(noteCountsPerTurn[1]).toBe(1);
    expect(notesPerTurn[1][0]).toContain(GENRE_STATION_ANCHOR);

    // genre_tags 变更 → 先验行进 snapshot → hash 变化 → 注记 diverge 重发。
    writeProjectYaml({
      name: 'Test',
      creative_brief: { rawRequirement: '复仇少女夺回家产', genre_tags: ['悬疑', '无限流'] },
    });
    await runtime.sendMessage({ sessionId: session.id, content: '第三轮' });
    expect(noteCountsPerTurn[2]).toBe(2);
    const diverged = notesPerTurn[2][1] ?? '';
    expect(diverged).toContain(PRIOR_LINE_ANCHOR);
    expect(diverged).toContain('悬疑、无限流');
    expect(diverged).not.toEqual(notesPerTurn[2][0]);
  });
});
