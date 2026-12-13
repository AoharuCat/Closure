import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─────────────────────────────────────────────────────────────────────────────
// 9.3 强制选择互动（task 09-22-e9-3 W2 / design §2.5 / D13）：方法论提问纪律段。
// 单元面：buildMethodologyQuestioningSegment 三态防御（无信号 / 非方法论 / end 标记 /
// 读失败 → 段缺省）+ 反扫序（end 在前、装载在后 → 重新生效）。
// 全链面：mirror leader-methodology-segment.test.ts（mock generate 捕获 system，走
// runtime.sendMessage 全链）——@skill 预载同 turn 段在场（buildMainRunConfig 在预载后装配，
// w1-probe T2④ 时序 nuance）；end_methodology 落史后下一 turn 段消失（D12 出口闭环）。
// ─────────────────────────────────────────────────────────────────────────────

const SEGMENT_HEADER = '方法论提问纪律';

function writeSkill(
  skillDir: string,
  frontmatter: Record<string, string>,
  body = '提问序列正文。',
): void {
  mkdirSync(skillDir, { recursive: true });
  const lines = ['---', `name: ${path.basename(skillDir)}`];
  for (const [key, value] of Object.entries(frontmatter)) {
    if (key !== 'name') lines.push(`${key}: ${value}`);
  }
  lines.push('---', '', body);
  writeFileSync(path.join(skillDir, 'SKILL.md'), lines.join('\n'), 'utf-8');
}

describe('buildMethodologyQuestioningSegment — 三态与反扫序（单元面）', () => {
  it('无信号 → undefined；非方法论 skill → undefined', async () => {
    const { buildMethodologyQuestioningSegment } = await import(
      '../src/runtime/methodologyDiscipline'
    );
    expect(buildMethodologyQuestioningSegment([])).toBeUndefined();
    expect(
      buildMethodologyQuestioningSegment([
        {
          id: 't1',
          role: 'tool',
          content: '',
          toolResults: [
            {
              toolCallId: 'c1',
              toolName: 'skill',
              output: '',
              metadata: { activeSkill: { name: 'plain', kind: 'other' } },
            },
          ],
          createdAt: 1,
        },
      ]),
    ).toBeUndefined();
    // 旧消息无 kind 字段（9.2 之前的历史）→ 非 methodology → undefined。
    expect(
      buildMethodologyQuestioningSegment([
        {
          id: 't2',
          role: 'tool',
          content: '',
          toolResults: [
            {
              toolCallId: 'c2',
              toolName: 'skill',
              output: '',
              metadata: { activeSkill: { name: 'legacy' } },
            },
          ],
          createdAt: 2,
        },
      ]),
    ).toBeUndefined();
  });

  it('methodology 装载 → 段含 skill 名 + 六条纪律锚点', async () => {
    const { buildMethodologyQuestioningSegment } = await import(
      '../src/runtime/methodologyDiscipline'
    );
    const segment = buildMethodologyQuestioningSegment([
      {
        id: 't1',
        role: 'tool',
        content: '',
        toolResults: [
          {
            toolCallId: 'c1',
            toolName: 'skill',
            output: '',
            metadata: {
              activeSkill: {
                name: 'six-step-method',
                kind: 'methodology',
                allowedTools: ['scene_graph_update'],
              },
            },
          },
        ],
        createdAt: 1,
      },
    ]);
    expect(segment).toBeDefined();
    expect(segment).toContain(SEGMENT_HEADER);
    expect(segment).toContain('six-step-method');
    expect(segment).toContain('ask_author');
    // W3/F-502 首问时点指令（2026-09-25；CR-4 限定形态）：时点行插在六条纪律之前、限定
    // 「回路尚未发出首个提问时」（无条件形态会令离题插话回合也被令先发问——车道无关）。
    expect(segment).toContain('回路尚未发出首个提问时，先经 ask_author 发出首个提问，再做其他动作');
    expect(segment).toContain('2-5 个候选');
    expect(segment).toContain('不同创作方向');
    expect(segment).toContain('end_methodology');
    expect(segment).toContain('不超过 2 轮');
  });

  it('end 标记在其后 → undefined；end 在前、装载在后 → 生效（结束后再载合法）', async () => {
    const { buildMethodologyQuestioningSegment } = await import(
      '../src/runtime/methodologyDiscipline'
    );
    const load = {
      id: 'load',
      role: 'tool' as const,
      content: '',
      toolResults: [
        {
          toolCallId: 'c1',
          toolName: 'skill',
          output: '',
          metadata: { activeSkill: { name: 'six-step-method', kind: 'methodology' } },
        },
      ],
      createdAt: 1,
    };
    const end = {
      id: 'end',
      role: 'tool' as const,
      content: '',
      toolResults: [
        {
          toolCallId: 'c2',
          toolName: 'end_methodology',
          output: '',
          metadata: { activeSkillEnd: true },
        },
      ],
      createdAt: 2,
    };
    expect(buildMethodologyQuestioningSegment([load, end])).toBeUndefined();
    expect(buildMethodologyQuestioningSegment([end, load])).toBeDefined();
  });

  it('读失败（metadata 访问抛错）→ 段缺省 + warn 留痕（三态防御第三态）', async () => {
    const { logger } = await import('../src/logger');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const { buildMethodologyQuestioningSegment } = await import(
      '../src/runtime/methodologyDiscipline'
    );
    const poison = {
      id: 'poison',
      role: 'tool' as const,
      content: '',
      toolResults: [
        {
          toolCallId: 'c3',
          toolName: 'skill',
          output: '',
          metadata: {
            get activeSkill(): never {
              throw new Error('boom: metadata exploded');
            },
          },
        },
      ],
      createdAt: 3,
    };
    expect(buildMethodologyQuestioningSegment([poison])).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.stringContaining('boom') }),
      'methodology questioning discipline segment build failed → segment omitted',
    );
    warnSpy.mockRestore();
  });
});

describe('方法论提问纪律段 — 全链（leader 专属 + end 出口闭环）', () => {
  let projectPath = '';
  let homePath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-question-seg-project-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-question-seg-home-'));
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

  it('零信号 → 段缺省（普通对话 system 不含纪律段）', async () => {
    const capturedSystem: string[] = [];
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async (_messages, system) => {
        if (typeof system === 'string') capturedSystem.push(system);
        return { content: 'done', finishReason: 'stop' as const };
      }),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.sendMessage({ sessionId: session.id, content: '随便聊聊' });
    const system = capturedSystem.join('\n');
    expect(system).not.toContain(SEGMENT_HEADER);
    expect(system).toContain('Interaction Mode');
  });

  it('@skill 预载 → 同 turn 纪律段在场（预载先于 buildMainRunConfig，T2④ 时序）', async () => {
    writeSkill(path.join(projectPath, '.orison', 'skills', 'six-step-method'), {
      kind: 'methodology',
      description: '六步法场景设计',
      produces: 'scene-design',
      'allowed-tools': '[scene_graph_update]',
    });
    const capturedSystem: string[] = [];
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async (_messages, system) => {
        if (typeof system === 'string') capturedSystem.push(system);
        return { content: '第一个问题：……', finishReason: 'stop' as const };
      }),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.sendMessage({
      sessionId: session.id,
      content: '@skill six-step-method 帮我设计新场景',
    });
    expect(capturedSystem.length).toBeGreaterThan(0);
    const system = capturedSystem.join('\n');
    expect(system).toContain(SEGMENT_HEADER);
    expect(system).toContain('six-step-method');
    expect(system).toContain('ask_author');
  });

  it('end_methodology 落史 → 下一 turn 纪律段消失（D12 出口闭环：白名单解除 + 段消失）', async () => {
    writeSkill(path.join(projectPath, '.orison', 'skills', 'six-step-method'), {
      kind: 'methodology',
      description: '六步法场景设计',
      produces: 'scene-design',
      'allowed-tools': '[scene_graph_update]',
    });
    // 注册 end_methodology 供 leader 轮内调用（其余面不需要）。
    const { registry } = await import('../src/tool/registry');
    const { endMethodologyTool } = await import('../src/tool/end-methodology');
    registry.register(endMethodologyTool);

    const capturedSystem: string[] = [];
    let generateCalls = 0;
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async (_messages, system) => {
        if (typeof system === 'string') capturedSystem.push(system);
        generateCalls++;
        if (generateCalls === 1) {
          // @skill 预载后的首轮：leader 调 end_methodology（豁免保证白名单期可达）。
          return {
            content: '',
            toolCalls: [{ id: 'c1', name: 'end_methodology', arguments: '{}' }],
            finishReason: 'tool_calls' as const,
          };
        }
        if (generateCalls === 2) {
          return { content: '方法论完成。', finishReason: 'stop' as const };
        }
        return { content: '普通对话回复', finishReason: 'stop' as const };
      }),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });

    // Turn 1：@skill 预载 + end_methodology 调用——system（turn 1 装配点）段在场。
    await runtime.sendMessage({ sessionId: session.id, content: '@skill six-step-method 走一遍' });
    const turn1System = capturedSystem[0] ?? '';
    expect(turn1System).toContain(SEGMENT_HEADER);

    // Turn 2：end 标记已在历史 → 反扫终局 → 纪律段消失。
    await runtime.sendMessage({ sessionId: session.id, content: '继续聊聊别的' });
    const turn2System = capturedSystem[capturedSystem.length - 1] ?? '';
    expect(turn2System).not.toContain(SEGMENT_HEADER);
    expect(turn2System).toContain('Interaction Mode'); // 段缺省不炸，其余照常
  });
});
