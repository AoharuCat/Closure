import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type {
  ContradictionCategory,
  ResearchBrief,
  VerificationVerdict,
} from '@closure/shared-contracts';
import {
  applyEscalateBelt,
  createWriterNode,
  formatContradictionGuardrails,
  isBlockingContradictionIssue,
  isNonBlockingContradictionCategory,
  phase2Prompt,
  WRITER_READONLY_TOOL_IDS,
} from './nativeWriterFixture';
import { mapVerdictToOutcome } from './nativeVerifierFixture';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import type { NodeRunInput, RunSnapshot } from '../src/contracts/run';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { GenerateResult } from '../src/provider/ipc-provider';
import type { ToolDefinition } from '../src/types';

function makeBrief(overrides: Partial<ResearchBrief> = {}): ResearchBrief {
  return {
    plan: '借宴席暗流呈现双方立场撕裂，留白幕后主使身份',
    entries: [
      {
        ref: 'char-lin',
        kind: 'asset',
        key_facts: [{ fact: '林昭曾立誓守城', source: '人物卡 char-lin' }],
      },
    ],
    issues: [],
    execution_plan: [{ scene_ref: 's_banquet', beat_coverage: '宴席交锋', notes: '暗流涌动' }],
    deviations: [],
    ...overrides,
  };
}

function makePassVerdict(overrides: Partial<VerificationVerdict> = {}): VerificationVerdict {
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

function makeFailVerdict(overrides: Partial<VerificationVerdict> = {}): VerificationVerdict {
  return {
    checklist: {
      entities_checked: true,
      sources_grounded: true,
      gaps_cleared: false,
      contradictions_zero: true,
    },
    pass: false,
    gaps: [{ desc: '缺少城防兵力来源核查', source_hint: '查第 2 章摘要' }],
    suggestions: [],
    archive_issues: [],
    ...overrides,
  };
}

function makeFakeTool(id: string): ToolDefinition {
  return {
    id,
    description: `fake readonly tool ${id}`,
    parameters: z.object({}),
    execute: async () => ({ title: id, output: 'ok' }),
  };
}

function makeRun(artifacts: Record<string, unknown> = {}): RunSnapshot {
  return {
    runId: 'run_taxonomy_test',
    status: 'running',
    currentNodeId: null,
    projectPath: '/test-taxonomy',
    completedNodes: [],
    pendingNodes: [],
    artifacts: {
      chapter_brief: { episodeId: 'ep_05', title: '第五章 夜宴', goal: '双雄夜宴试探' },
      ...artifacts,
    },
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

describe('矛盾四分法（Misaka v0.19.29）— 分类判定与 applyEscalateBelt / mapVerdictToOutcome', () => {
  it('向下兼容：未标注 contradictionCategory 的传统 contradiction 依然强制触发 escalate', () => {
    const legacyBrief = makeBrief({
      issues: [{ desc: '任务卡写角色在北城，第 4 章末其实已在南疆', severity: 'contradiction' }],
    });
    const verdict = makePassVerdict();

    expect(isBlockingContradictionIssue(legacyBrief.issues[0])).toBe(true);
    expect(applyEscalateBelt(legacyBrief, { kind: 'pass', verdict })).toEqual({
      kind: 'escalate',
      verdict,
    });
    expect(mapVerdictToOutcome(legacyBrief, verdict)).toEqual({
      kind: 'escalate',
      verdict,
    });
  });

  it('fact_error（硬性事实吃书）：无论出现在简报 issues 还是 verdict 上均强制触发 escalate', () => {
    const factErrorBrief = makeBrief({
      issues: [
        {
          desc: '第 2 章已阵亡的副将在本章无铺垫登场',
          severity: 'contradiction',
          contradictionCategory: 'fact_error',
        },
      ],
    });
    const cleanBrief = makeBrief();
    const passV = makePassVerdict();
    const factErrorVerdict: VerificationVerdict = {
      checklist: {
        entities_checked: true,
        sources_grounded: true,
        gaps_cleared: true,
        contradictions_zero: false,
      },
      pass: false,
      gaps: [{ desc: '副将生死状态与第 2 章硬冲突', source_hint: '读第 2 章正文' }],
      suggestions: [],
      archive_issues: [],
      escalate: false,
      contradictionCategory: 'fact_error',
    };

    expect(isNonBlockingContradictionCategory('fact_error')).toBe(false);
    expect(isBlockingContradictionIssue(factErrorBrief.issues[0])).toBe(true);
    expect(applyEscalateBelt(factErrorBrief, { kind: 'pass', verdict: passV })).toEqual({
      kind: 'escalate',
      verdict: passV,
    });
    expect(mapVerdictToOutcome(cleanBrief, factErrorVerdict)).toEqual({
      kind: 'escalate',
      verdict: factErrorVerdict,
    });
  });

  it.each<Exclude<ContradictionCategory, 'fact_error'>>([
    'dramatic_tension',
    'subjective_cognition',
    'poetic_ambiguity',
  ])(
    '非阻断创作张力 %s：不触发强制挂起阻断，放行进入阶段二（即便核实器误置 escalate=true 亦降级放行）',
    (category) => {
      expect(isNonBlockingContradictionCategory(category)).toBe(true);

      const creativeBrief = makeBrief({
        issues: [
          {
            desc: `创作张力测试项 (${category})`,
            severity: 'contradiction',
            contradictionCategory: category,
          },
        ],
      });
      expect(isBlockingContradictionIssue(creativeBrief.issues[0])).toBe(false);

      const normalPassVerdict = makePassVerdict({
        contradictionCategory: category,
        escalate: false,
      });
      expect(mapVerdictToOutcome(creativeBrief, normalPassVerdict)).toEqual({
        kind: 'pass',
        verdict: normalPassVerdict,
      });

      // 即使 LLM 在非阻断分类下仍手滑输出了 escalate: true，机械护栏也按非阻断分类放行
      const overEscalatedVerdict = makePassVerdict({
        contradictionCategory: category,
        escalate: true,
      });
      expect(mapVerdictToOutcome(creativeBrief, overEscalatedVerdict)).toEqual({
        kind: 'pass',
        verdict: overEscalatedVerdict,
      });

      // 若同时存在信息缺漏（pass=false），则走正常 gaps 补查而非直接挂起阻断
      const gapsWithCategory = makeFailVerdict({ contradictionCategory: category, escalate: true });
      expect(mapVerdictToOutcome(creativeBrief, gapsWithCategory)).toEqual({
        kind: 'gaps',
        verdict: gapsWithCategory,
      });
    },
  );

  it('混合场景：非阻断戏剧张力与硬性 fact_error 并存时，fact_error 依然严格阻断且仅阻断项进入挂起证据', () => {
    const mixedBrief = makeBrief({
      issues: [
        {
          desc: '林昭守城誓言与救妹私心正面撕裂',
          severity: 'contradiction',
          contradictionCategory: 'dramatic_tension',
        },
        {
          desc: '北门兵符第 3 章已销毁，任务卡仍写林昭持兵符调兵',
          severity: 'contradiction',
          contradictionCategory: 'fact_error',
        },
      ],
    });
    const verdict = makePassVerdict({ contradictionCategory: 'dramatic_tension' });
    expect(applyEscalateBelt(mixedBrief, { kind: 'pass', verdict })).toEqual({
      kind: 'escalate',
      verdict,
    });
    const blockingOnly = mixedBrief.issues.filter(isBlockingContradictionIssue);
    expect(blockingOnly).toHaveLength(1);
    expect(blockingOnly[0].contradictionCategory).toBe('fact_error');
  });
});

describe('formatContradictionGuardrails & phase2Prompt — 阶段二写作护栏注入', () => {
  it('无非阻断矛盾分类时返回空串，phase2Prompt 保持零额外提示词噪音', () => {
    const clean = makeBrief({
      issues: [{ desc: '普通背景提示', severity: 'info' }],
    });
    expect(formatContradictionGuardrails(clean)).toBe('');
    expect(phase2Prompt(clean)).not.toContain('矛盾四分法·创作护栏指令');
  });

  it('三类非阻断创作张力分别注入精确护栏标签与写作禁令', () => {
    const brief = makeBrief({
      issues: [
        {
          desc: '家族血仇与盟约义务不可调和',
          severity: 'contradiction',
          contradictionCategory: 'dramatic_tension',
        },
        {
          desc: '沈青误以为师父背叛，实则师父暗中替他顶罪',
          severity: 'contradiction',
          contradictionCategory: 'subjective_cognition',
        },
        {
          desc: '旧神陨落真相在民间有三种互相抵牾的歌谣',
          severity: 'contradiction',
          contradictionCategory: 'poetic_ambiguity',
        },
      ],
    });

    const guardrails = formatContradictionGuardrails(brief);
    expect(guardrails).toContain('[🔥戏剧张力源·保护并放大]');
    expect(guardrails).toContain('严禁抹平冲突');
    expect(guardrails).toContain('家族血仇与盟约义务不可调和');

    expect(guardrails).toContain('[🎭主观认知差·保持视点隔离]');
    expect(guardrails).toContain('沈青误以为师父背叛');

    expect(guardrails).toContain('[🌙诗意留白·勿强行填死]');
    expect(guardrails).toContain('旧神陨落真相在民间有三种互相抵牾的歌谣');

    const prompt = phase2Prompt(brief);
    expect(prompt).toContain('[🔥戏剧张力源·保护并放大]');
    expect(prompt).toContain('[🎭主观认知差·保持视点隔离]');
    expect(prompt).toContain('[🌙诗意留白·勿强行填死]');
  });

  it('简报未标但核实员 verdict 标注非阻断分类时，同样向阶段二注入对应护栏', () => {
    const brief = makeBrief();
    const verdict = makePassVerdict({ contradictionCategory: 'dramatic_tension' });
    const prompt = phase2Prompt(brief, verdict);
    expect(prompt).toContain('[🔥戏剧张力源·保护并放大]');
  });
});

describe('writer-node 端到端四分法护栏流转与提示词契约', () => {
  it('阶段一产出 dramatic_tension + subjective_cognition 时不挂起，并将护栏指令注入阶段二写手上下文', async () => {
    const briefWithTension = makeBrief({
      issues: [
        {
          desc: '林昭护城军令与放走挚友的私情正面冲突',
          severity: 'contradiction',
          contradictionCategory: 'dramatic_tension',
        },
        {
          desc: '江白视角误认林昭已投靠朝廷',
          severity: 'contradiction',
          contradictionCategory: 'subjective_cognition',
        },
      ],
    });
    const draftJson = {
      title: '第五章 夜宴',
      text: '酒杯落案，两人隔席相望，谁也没有退让半步。',
      wordCount: 1200,
      chapterId: 'ep_05',
    };
    const declarationJson = {
      synopsis: '林昭与江白在夜宴上因理念与误解正面交锋。',
      present: [{ name: '林昭' }, { name: '江白' }],
      mentioned: [],
    };

    const capturedPrompts: string[] = [];
    let callIndex = 0;
    const generate: GenerateFn = vi.fn(async (messages): Promise<GenerateResult> => {
      const allText = messages
        .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
        .join('\n');
      capturedPrompts.push(allText);
      callIndex += 1;
      if (callIndex === 1) {
        return {
          content: `${JSON.stringify(briefWithTension)}\n<RESEARCH_BRIEF_READY>`,
          finishReason: 'stop',
        };
      }
      if (callIndex === 2) {
        return {
          content: `${JSON.stringify(draftJson)}\n<DRAFT_READY>`,
          finishReason: 'stop',
        };
      }
      return {
        content: `${JSON.stringify(declarationJson)}\n<CAST_DECLARATION_READY>`,
        finishReason: 'stop',
      };
    });

    const toolMap = new Map(WRITER_READONLY_TOOL_IDS.map((id) => [id, makeFakeTool(id)]));
    const node = createWriterNode({
      generate,
      resolveTool: (id) => toolMap.get(id),
      archiveIo: {
        read: async () => null,
        write: async () => {},
      },
      verifier: async () => ({
        kind: 'pass',
        verdict: makePassVerdict({ contradictionCategory: 'poetic_ambiguity' }),
      }),
    });

    const run = makeRun({
      chapter_brief_input: { episodeId: 'ep_05', brief: { goal: '双雄夜宴试探' } },
      scene_graph: { nodes: [] },
      settings_context: '设定前缀文本',
    });
    const input: NodeRunInput = { run, requirement: '' };
    const result = await node.run(input);

    expect(result.pause).toBeUndefined();
    expect(result.stateKey).toBe('draft.initial');
    expect((result.artifact as { title?: string }).title).toBe('第五章 夜宴');
    expect(capturedPrompts.length).toBeGreaterThanOrEqual(2);
    // 第 2 次调用（阶段二动笔）必须携带简报与核实器合并后的三类护栏指令
    expect(capturedPrompts[1]).toContain('[🔥戏剧张力源·保护并放大]');
    expect(capturedPrompts[1]).toContain('[🎭主观认知差·保持视点隔离]');
    expect(capturedPrompts[1]).toContain('[🌙诗意留白·勿强行填死]');
  });

  it('retrieval-agent.yaml 与 draft-writer-agent.yaml 系统提示词均声明矛盾四分法契约', async () => {
    const retrievalPrompt = await loadAgentPrompt('retrieval-agent');
    expect(retrievalPrompt.system).toContain('fact_error');
    expect(retrievalPrompt.system).toContain('dramatic_tension');
    expect(retrievalPrompt.system).toContain('subjective_cognition');
    expect(retrievalPrompt.system).toContain('poetic_ambiguity');

    const writerPrompt = await loadAgentPrompt('draft-writer-agent');
    expect(writerPrompt.system).toContain('[🔥戏剧张力源·保护并放大]');
    expect(writerPrompt.system).toContain('[🎭主观认知差·保持视点隔离]');
    expect(writerPrompt.system).toContain('[🌙诗意留白·勿强行填死]');
  });
});
