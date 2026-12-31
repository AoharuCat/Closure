import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  createRevisionOptimizerNode,
  isOptimizerFailedSignal,
  OPTIMIZER_FAILED_KEY,
  REVISION_INTENT_KEY,
} from '../src/nodes/revision-optimizer-node';
import { createRevisionGuardNode } from '../src/nodes/chapter-nodes';
import { createChapterChainNodes, CHAPTER_CHAIN_LOOPS } from './nativeChapterChainFixture';
import { runChain, summarizeRunSnapshot } from '../src/runtime/chainRunner';
import { WRITER_READONLY_TOOL_IDS } from '../src/nodes/writer-node';
import { registry } from '../src/tool/registry';
import { rmBestEffort } from './rmBestEffort';
import type { RevisionIntent } from '@closure/shared-contracts';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { RunSnapshot, RunChainOptions } from '../src/contracts/run';
import type { SessionState } from '../src/types';
import type { GenerateResult } from '../src/provider/ipc-provider';

// ─────────────────────────────────────────────────────────────────────────────
// 链流程重排 W1c：revision-optimizer-node（自审环 C1 位 in-chain 化）单测。
//
// 覆盖面（dispatch W1c）：
// 1. no-op 直通三条件：无 review.latest（首圈）/ 无 review + 外部预置意图 / 有 review + 外部预置
//    （rationale.source≠'audit-finding'）——均不调 generate，预置意图原样透传不覆盖
// 2. 编译路径：四 vars（selectedPassage=整稿 / userInstruction=机械指令 / chapterContext /
//    auditFindings=block+warn 投影 drop info）→ revision_intent artifact + source 机械盖戳
// 3. 失败信号：LLM 两轮均败 → optimizer_failed 信号（永不编造 intent）
// 4. 复用既有 revision-optimizer-agent.yaml（system 段真实加载）
// ─────────────────────────────────────────────────────────────────────────────

function makeRun(artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run_chapter',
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

function makeOkResult(json: object): GenerateResult {
  return { content: JSON.stringify(json), finishReason: 'stop' };
}

const DRAFT = { title: '第二章', text: '黄昏的荒野上，他把真相说了出来。', wordCount: 2800 };

const REVIEW = {
  verdict: 'revise',
  summary: '信息泄露',
  dimensions: [
    {
      name: 'consistency',
      findings: [
        {
          severity: 'block',
          quote: '他把真相说了出来',
          location: '第1段',
          explanation: 'mustHide 违背',
        },
        { severity: 'info', quote: 'info 级不该进投影', location: '第2段', explanation: '噪声' },
      ],
    },
  ],
  reasons: ['mustHide 违背'],
};

/** LLM 输出形态的合法 RevisionIntent（source 故意标 user-directive——测 parseOutput 机械盖戳）。 */
const LLM_INTENT_OUTPUT = {
  change: { summary: '回收 mustHide 泄露段', details: ['把知情台词改为暗示'] },
  lockedItems: [{ field: '角色性格', authority: 'hard', evidence: '别动角色性格' }],
  rationale: { source: 'user-directive', note: '审读发现 mustHide 违背' },
  provenance: { rawUserInstruction: '修订本章泄露', compilerNote: '据 findings 编译' },
};

/** 外部预置意图（终稿/裁决 redo 注入形态——source ≠ 'audit-finding'）。 */
const EXTERNAL_INTENT = {
  change: { summary: '按终稿意见调整结尾' },
  lockedItems: [],
  rationale: { source: 'redo-feedback', note: '终稿打回意见' },
  provenance: { rawUserInstruction: '结尾太赶', compilerNote: '编译' },
};

/** C1 自产上一轮产物形态（source='audit-finding'——重编译不 no-op）。 */
const OWN_LAST_INTENT = {
  change: { summary: '上一轮编译的意图' },
  lockedItems: [],
  rationale: { source: 'audit-finding', note: '上一轮' },
  provenance: { rawUserInstruction: '修订', compilerNote: '上一轮编译' },
};

describe('revision-optimizer 节点：no-op 直通三条件', () => {
  it('条件一（无 review.latest 且无预置）：不调 generate，产 no-op 标记（非 RevisionIntent shape）——draft.initial 缺也不读（W1d 写手前链位，环回圈才有稿）', async () => {
    const generate = vi.fn<GenerateFn>(async () => makeOkResult(LLM_INTENT_OUTPUT));
    const node = createRevisionOptimizerNode({ generate });

    // W1d 位调整钉死：C1 在写手**前**——首圈 draft.initial 不在场（写手还没跑），no-op 直通不读稿。
    const result = await node.run({
      run: makeRun({ chapter_brief: { goal: 'g' } }),
      requirement: '',
    });

    expect(generate).not.toHaveBeenCalled();
    expect(result.stateKey).toBe(REVISION_INTENT_KEY);
    expect(result.artifact).toEqual({
      optimizerNoOp: true,
      nodeId: 'revision-optimizer-node',
      reason: 'no-review-latest',
    });
  });

  it('条件一 + 外部预置（redo 清 review.latest 后注入）：预置意图原样透传，不编译不稀释', async () => {
    const generate = vi.fn<GenerateFn>(async () => makeOkResult(LLM_INTENT_OUTPUT));
    const node = createRevisionOptimizerNode({ generate });

    const result = await node.run({
      run: makeRun({ 'draft.initial': DRAFT, revision_intent: EXTERNAL_INTENT }),
      requirement: '',
    });

    expect(generate).not.toHaveBeenCalled();
    expect(result.stateKey).toBe(REVISION_INTENT_KEY);
    expect(result.artifact).toEqual(EXTERNAL_INTENT);
  });

  it('条件二（review.latest 在 + 外部预置 user-directive）：跳过编译，预置透传', async () => {
    const generate = vi.fn<GenerateFn>(async () => makeOkResult(LLM_INTENT_OUTPUT));
    const node = createRevisionOptimizerNode({ generate });
    const userDirectiveIntent = {
      ...EXTERNAL_INTENT,
      rationale: { source: 'user-directive', note: '选区指挥精修' },
    };

    const result = await node.run({
      run: makeRun({
        'draft.initial': DRAFT,
        'review.latest': REVIEW,
        revision_intent: userDirectiveIntent,
      }),
      requirement: '',
    });

    expect(generate).not.toHaveBeenCalled();
    expect(result.artifact).toEqual(userDirectiveIntent);
  });
});

// Run the production assembly and runner from C1 onward; only native model/tool
// boundaries are scripted. The two planning nodes are already completed on entry.
describe('C-A real chapter chain: local anchors and explicit whole chapter', () => {
  let projectPath: string;
  let session: SessionState;
  const readTool = vi.fn(async () => ({ title: '只读查询', output: '{}' }));

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-revision-stop-'));
    session = {
      id: 'revision-chain-child',
      agentName: 'chapter-chain',
      projectPath,
      status: 'idle',
      messages: [],
      children: [],
      createdAt: 0,
      updatedAt: 0,
    };
    registry.__clearForTest();
    readTool.mockClear();
    for (const id of WRITER_READONLY_TOOL_IDS) {
      registry.register({ id, description: id, parameters: z.object({}), execute: readTool });
    }
  });

  afterEach(() => {
    registry.__clearForTest();
    rmBestEffort(projectPath);
  });

  function runRevisionChain(
    generate: GenerateFn,
    artifacts: Record<string, unknown>,
    options: Pick<RunChainOptions, 'onAccept' | 'onNodeDone' | 'onCheckpoint'> = {},
  ) {
    const signal = new AbortController().signal;
    const chain = createChapterChainNodes(generate, undefined, session, signal);
    return runChain(
      {
        chain,
        loops: CHAPTER_CHAIN_LOOPS,
        requirement: '修订本章',
        resumedCompletedNodes: ['brief-compiler-node', 'brief-reviewer-node'],
        initialArtifacts: {
          chapter_brief: { goal: '保留秘密' },
          scene_graph: { nodes: [] },
          settings_context: '当前设定',
          ...artifacts,
        },
        ...options,
      },
      { generate, sessionContext: session, signal },
    );
  }

  const unlocatedReview = {
    ...REVIEW,
    dimensions: [
      {
        name: 'consistency',
        findings: [
          {
            severity: 'block',
            quote: '已经被作者改掉的原句',
            location: '未知段落',
            explanation: '需局部修订',
          },
        ],
      },
    ],
  };

  it.each([false, true])(
    'lost local anchors degrade safely to whole-chapter scope without optimizer_failed (prior intent=%s)',
    async (priorIntent) => {
      const archive = path.join(projectPath, '.orison', 'chapter-archive', 'ep-2');
      mkdirSync(archive, { recursive: true });
      const draftV1 = path.join(archive, 'draft-v1.md');
      const draftV2 = path.join(archive, 'draft-v2.md');
      const manuscript = path.join(projectPath, 'chapter.md');
      writeFileSync(draftV1, '第一版草稿');
      writeFileSync(draftV2, MULTI_PARA_DRAFT.text);
      writeFileSync(manuscript, '作者最新正式正文');
      const artifacts = {
        'draft.initial': MULTI_PARA_DRAFT,
        'review.latest': unlocatedReview,
        route_decision: { decision: 'accept_as_truth', reason: '上一版' },
        chapter_accept: { retained: '既有候选版本' },
        ...(priorIntent ? { revision_intent: OWN_LAST_INTENT } : {}),
      };
      const passVerdict = {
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
      };
      const generate = vi
        .fn<GenerateFn>()
        .mockResolvedValueOnce(makeOkResult(LLM_INTENT_OUTPUT))
        .mockResolvedValueOnce({
          content: `${JSON.stringify({ plan: '整章核查', entries: [], issues: [], execution_plan: [], deviations: [] })}\n<RESEARCH_BRIEF_READY>`,
          finishReason: 'stop',
        })
        .mockResolvedValueOnce({
          content: `${JSON.stringify(passVerdict)}\n<VERIFICATION_VERDICT_READY>`,
          finishReason: 'stop',
        })
        .mockResolvedValueOnce({
          content: `${JSON.stringify({ title: '第三章', text: '整章安全修订稿。' })}\n<DRAFT_READY>`,
          finishReason: 'stop',
        })
        .mockResolvedValueOnce({
          content: `${JSON.stringify({ synopsis: '申报', present: [], mentioned: [] })}\n<CAST_DECLARATION_READY>`,
          finishReason: 'stop',
        });
      const persistCandidate = vi.fn();
      const onNodeDone = vi.fn();

      const snapshot = await runRevisionChain(generate, artifacts, {
        onAccept: persistCandidate,
        onNodeDone,
        onCheckpoint: async (stage) => ({ action: stage === 'draft' ? 'pause' : 'continue' }),
      });

      expect(snapshot.status).toBe('paused');
      expect(snapshot.completedNodes).toContain('revision-optimizer-node');
      expect(snapshot.artifacts[OPTIMIZER_FAILED_KEY]).toBeUndefined();
      expect((snapshot.artifacts.revision_intent as RevisionIntent).scope).toBeUndefined();
    },
  );

  it('anchored local revision runs writer and guard, splices only the selected paragraph', async () => {
    const revisedPassage = '第二段：他把真相说了出来，声音轻得像叹息。';
    const passVerdict = {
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
    };
    const generate = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce(makeOkResult(LLM_INTENT_OUTPUT))
      .mockResolvedValueOnce({
        content: `${JSON.stringify({ plan: '段落核查', entries: [], issues: [], execution_plan: [], deviations: [] })}\n<RESEARCH_BRIEF_READY>`,
        finishReason: 'stop',
      })
      .mockResolvedValueOnce({
        content: `${JSON.stringify(passVerdict)}\n<VERIFICATION_VERDICT_READY>`,
        finishReason: 'stop',
      })
      .mockResolvedValueOnce({
        content: `${JSON.stringify({ title: '第三章', text: '', passageText: revisedPassage })}\n<DRAFT_READY>`,
        finishReason: 'stop',
      })
      .mockResolvedValueOnce(makeOkResult({ verdict: 'clean', findings: [], summary: '保义通过' }));
    const snapshot = await runRevisionChain(
      generate,
      {
        'draft.initial': MULTI_PARA_DRAFT,
        'review.latest': REVIEW,
      },
      {
        onCheckpoint: async (stage) => ({
          action: stage === 'revision-guard' ? 'pause' : 'continue',
        }),
      },
    );

    expect(snapshot.status).toBe('paused');
    expect(snapshot.currentNodeId).toBe('revision-guard-agent');
    expect(generate).toHaveBeenCalledTimes(5);
    expect(snapshot.artifacts['draft.initial']).toMatchObject({
      text: `第一段：夜色沉沉，他推开客栈的门。\n${revisedPassage}\n第三段：雨还在下。`,
    });
    expect((snapshot.artifacts.revision_intent as RevisionIntent).scope?.anchor.quote).toBe(
      '第二段：他把真相说了出来，声音很轻。',
    );
    expect(snapshot.artifacts.revision_guard).toMatchObject({ verdict: 'clean' });
  });

  it('explicit whole-chapter request still runs native research, verification, writing and declaration', async () => {
    const wholeIntent = {
      ...EXTERNAL_INTENT,
      change: { summary: '按作者要求重写整章' },
      rationale: { source: 'user-directive', note: '作者明确整章重写' },
      provenance: { rawUserInstruction: '请重写整个第三章', compilerNote: '明确整章范围' },
    };
    const generate = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce({
        content:
          JSON.stringify({
            plan: '保留秘密，整章重写',
            entries: [],
            issues: [],
            execution_plan: [],
            deviations: [],
          }) + '\n<RESEARCH_BRIEF_READY>',
        finishReason: 'stop',
      })
      .mockResolvedValueOnce({
        content:
          JSON.stringify({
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
          }) + '\n<VERIFICATION_VERDICT_READY>',
        finishReason: 'stop',
      })
      .mockResolvedValueOnce({
        content:
          JSON.stringify({ title: '第三章', text: '作者许可下的新整章正文' }) + '\n<DRAFT_READY>',
        finishReason: 'stop',
      })
      .mockResolvedValueOnce({
        content:
          JSON.stringify({ synopsis: '新整章梗概', present: [], mentioned: [] }) +
          '\n<CAST_DECLARATION_READY>',
        finishReason: 'stop',
      });
    const snapshot = await runRevisionChain(
      generate,
      {
        'draft.initial': MULTI_PARA_DRAFT,
        'review.latest': unlocatedReview,
        revision_intent: wholeIntent,
      },
      {
        onCheckpoint: async (stage) => ({
          action: stage === 'revision-guard' ? 'pause' : 'continue',
        }),
      },
    );

    expect(snapshot.status).toBe('paused');
    expect(snapshot.currentNodeId).toBe('revision-guard-agent');
    expect(generate).toHaveBeenCalledTimes(4);
    expect(snapshot.artifacts.revision_intent).toEqual(wholeIntent);
    expect(snapshot.artifacts['draft.initial']).toMatchObject({ text: '作者许可下的新整章正文' });
    expect(snapshot.artifacts.revision_guard).toMatchObject({ skipped: true });
    expect(snapshot.artifacts[OPTIMIZER_FAILED_KEY]).toBeUndefined();
  });
});

describe('revision-optimizer 节点：编译路径', () => {
  it('review.latest 在且无预置 → 编译：四 vars 注入（整稿/机械指令/brief/投影 findings）+ source 盖戳 audit-finding', async () => {
    const generate = vi.fn<GenerateFn>(async () => makeOkResult(LLM_INTENT_OUTPUT));
    const node = createRevisionOptimizerNode({ generate });

    const result = await node.run({
      run: makeRun({
        'draft.initial': DRAFT,
        chapter_brief: { goal: '主角识破伪装' },
        'review.latest': REVIEW,
      }),
      requirement: '',
    });

    expect(generate).toHaveBeenCalledTimes(1);
    const [messages, system] = generate.mock.calls[0];
    const userContent = messages[0]?.content ?? '';
    // selectedPassage = 整稿（mirror leader A-trigger）
    expect(userContent).toContain('黄昏的荒野上');
    // userInstruction 机械指令（与 write-chapter.ts leader 路径逐字对齐）
    expect(userContent).toContain(
      '据 Reader-Audit 审核发现修订本章明确缺陷（auto_revise route decision）',
    );
    // chapterContext
    expect(userContent).toContain('主角识破伪装');
    // auditFindings 投影：block 进、info 不进
    expect(userContent).toContain('他把真相说了出来');
    expect(userContent).not.toContain('info 级不该进投影');
    // 复用既有 revision-optimizer-agent.yaml（system 段真实加载）
    expect(system).toContain('改稿意图编译器');

    // revision_intent artifact：合法 RevisionIntent + source 机械盖戳（LLM 误标 user-directive 也归位）
    expect(result.stateKey).toBe(REVISION_INTENT_KEY);
    expect(result.artifact).toMatchObject({
      change: { summary: '回收 mustHide 泄露段' },
      lockedItems: [{ field: '角色性格', authority: 'hard' }],
      rationale: { source: 'audit-finding', note: '审读发现 mustHide 违背' },
    });
  });

  it('自产上一轮产物（source=audit-finding）+ 新 review.latest → 重编译（不 no-op）', async () => {
    const generate = vi.fn<GenerateFn>(async () => makeOkResult(LLM_INTENT_OUTPUT));
    const node = createRevisionOptimizerNode({ generate });

    await node.run({
      run: makeRun({
        'draft.initial': DRAFT,
        'review.latest': REVIEW,
        revision_intent: OWN_LAST_INTENT,
      }),
      requirement: '',
    });

    expect(generate).toHaveBeenCalledTimes(1);
  });

  it('auditFindings 超单选区 3 点上限时升级整稿定向精修（控量 8 条且不吞 block）', async () => {
    const findings = Array.from({ length: 9 }, (_, i) => ({
      severity: 'block',
      quote: `cap-quote-${i + 1}`,
      location: `第${i + 1}段`,
      explanation: `问题${i + 1}`,
    }));
    const generate = vi.fn<GenerateFn>(async () => makeOkResult(LLM_INTENT_OUTPUT));
    const out = await createRevisionOptimizerNode({ generate }).run({
      run: makeRun({
        'draft.initial': { ...DRAFT, text: findings.map((f) => f.quote).join('\n') },
        'review.latest': {
          verdict: 'revise',
          dimensions: [{ name: 'consistency', findings }],
          reasons: [],
        },
      }),
      requirement: '',
    });
    const userContent = generate.mock.calls[0][0][0]?.content ?? '';
    const findingsBlock = userContent.slice(userContent.indexOf('审核发现'));
    expect(findingsBlock).toContain('cap-quote-1');
    expect(findingsBlock).toContain('cap-quote-8');
    expect(findingsBlock).not.toContain('cap-quote-9');
    expect((out.artifact as { scope?: unknown })?.scope).toBeUndefined();
  });

  it('fuzzy quote alignment ignores whitespace & full/half-width punctuation diffs + injects D8/R18/world_simulation_sheet', async () => {
    const { resolveWriterChapterRulesFromRun } = await import('../src/nodes/chapter-nodes');
    const rules = {
      bookDistributionProfile: 'adult_native_r18' as const,
      cameraDiscipline: { enabled: true },
      adultIntimacy: { enabled: true },
    };
    const expectedCompiled = resolveWriterChapterRulesFromRun(makeRun({ writing_rules: rules }));
    const fuzzyReview = {
      verdict: 'revise',
      summary: '标点与空白差异引文',
      dimensions: [
        {
          name: 'consistency',
          findings: [
            {
              severity: 'block',
              quote: '第二段:  他把真相说了出来 , 声音很轻 . ',
              location: '第2段',
              explanation: '节奏偏慢',
            },
          ],
        },
      ],
      reasons: [],
    };
    const generate = vi.fn<GenerateFn>(async () => makeOkResult(LLM_INTENT_OUTPUT));
    const node = createRevisionOptimizerNode({ generate });

    const result = await node.run({
      run: makeRun({
        writing_rules: rules,
        'draft.initial': MULTI_PARA_DRAFT,
        'review.latest': fuzzyReview,
        world_simulation_sheet: {
          version: 1,
          episodeId: 'ep-1',
          summaryText: '【写前世界推演】林玄夜在客栈受审，门外雨夜有伏兵。',
          axes: [],
          warnings: [],
        },
      }),
      requirement: '',
    });

    expect(result.stateKey).toBe(REVISION_INTENT_KEY);
    const intent = result.artifact as RevisionIntent;
    expect(intent.scope?.anchor.quote).toBe('第二段：他把真相说了出来，声音很轻。');
    const [messages] = generate.mock.calls[0];
    expect(messages[0]?.content).toContain('林玄夜在客栈受审');
    if (expectedCompiled?.phase1SelfCheckBlock) {
      expect(messages[0]?.content).toContain(expectedCompiled.phase1SelfCheckBlock);
    }
  });
});

describe('revision-optimizer 节点：失败信号', () => {
  it('LLM 两轮均败 → optimizer_failed 信号（永不编造 intent，非 error artifact 破链）', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({
      content: '不是 JSON',
      finishReason: 'stop',
    }));
    const node = createRevisionOptimizerNode({ generate });

    const result = await node.run({
      run: makeRun({ 'draft.initial': DRAFT, 'review.latest': REVIEW }),
      requirement: '',
    });

    expect(generate).toHaveBeenCalledTimes(2); // MAX_ATTEMPTS（初试 + 重试一次）
    expect(result.stateKey).toBe(OPTIMIZER_FAILED_KEY);
    expect(isOptimizerFailedSignal(result.artifact)).toBe(true);
    expect(result.artifact).toMatchObject({
      optimizer_failed: true,
      nodeId: 'revision-optimizer-node',
    });
    expect((result.artifact as { message: string }).message).toContain(
      'parseRevisionIntent 返 null',
    );
  });

  it('isOptimizerFailedSignal：非信号形态（RevisionIntent / no-op 标记）→ false', () => {
    expect(isOptimizerFailedSignal(LLM_INTENT_OUTPUT)).toBe(false);
    expect(
      isOptimizerFailedSignal({ optimizerNoOp: true, nodeId: 'x', reason: 'no-review-latest' }),
    ).toBe(false);
    expect(isOptimizerFailedSignal(undefined)).toBe(false);
  });
});

describe('revision-optimizer 节点：契约', () => {
  it('requiredArtifactKeys=[]（W1d 位调整：C1 在写手前——首圈 no-op 不读稿，draft.initial 进 required 会首圈 DAG blocked）+ may-produce 双 key', () => {
    const node = createRevisionOptimizerNode({
      generate: vi.fn<GenerateFn>(async () => makeOkResult({})),
    });
    expect(node.contract).toMatchObject({
      nodeId: 'revision-optimizer-node',
      requiredArtifactKeys: [],
      producedArtifactKeys: [REVISION_INTENT_KEY, OPTIMIZER_FAILED_KEY],
      sideEffects: ['call_model'],
    });
  });
});

// ════════════════════════════════════════════════════════════════════════════
// CR-4（W-CR 批）：scope 机械构造——findings quote 命中段落 → anchored intent（C2 段落级 +
// C3 护栏真跑）；quote 不可定位 → anchorless 降级（guard skip 语义留）。
// ════════════════════════════════════════════════════════════════════════════

/** 多段正文 fixture（finding quote 命中第二段——段落级选区与整稿可区分）。 */
const MULTI_PARA_DRAFT = {
  title: '第三章',
  text: '第一段：夜色沉沉，他推开客栈的门。\n第二段：他把真相说了出来，声音很轻。\n第三段：雨还在下。',
  wordCount: 42,
};

/** LLM 自报 scope（幻觉形态——F2 订正后应被机械构造覆盖）。 */
const LLM_INTENT_WITH_HALLUCINATED_SCOPE = {
  ...LLM_INTENT_OUTPUT,
  scope: { anchor: { quote: '幻觉选区', prefix: '', suffix: '', rangeHint: { from: 0, to: 4 } } },
};

describe('revision-optimizer 节点：CR-4 scope 机械构造（anchored 主路径）', () => {
  it('findings quote 命中段落 → selectedPassage=命中段（非整稿）+ scope.anchor=该段（LLM 自报 scope 被覆盖）', async () => {
    const generate = vi.fn<GenerateFn>(async () =>
      makeOkResult(LLM_INTENT_WITH_HALLUCINATED_SCOPE),
    );
    const node = createRevisionOptimizerNode({ generate });

    const result = await node.run({
      run: makeRun({ 'draft.initial': MULTI_PARA_DRAFT, 'review.latest': REVIEW }),
      requirement: '',
    });

    // selectedPassage = 命中段（第二段），非整稿（第一段不进编译输入）。
    const userContent = generate.mock.calls[0][0][0]?.content ?? '';
    expect(userContent).toContain('第二段：他把真相说了出来，声音很轻。');
    expect(userContent).not.toContain('第一段：夜色沉沉');

    // scope 机械构造：anchor.quote = 命中段原文；rangeHint 指向该段在整稿中的位置；
    // LLM 自报 scope（幻觉选区）被覆盖。
    const artifact = result.artifact as RevisionIntent;
    expect(artifact.scope?.anchor.quote).toBe('第二段：他把真相说了出来，声音很轻。');
    expect(artifact.scope?.anchor.rangeHint.from).toBe(
      '第一段：夜色沉沉，他推开客栈的门。\n'.length,
    );
    expect(artifact.scope?.anchor.rangeHint.to).toBe(
      '第一段：夜色沉沉，他推开客栈的门。\n第二段：他把真相说了出来，声音很轻。'.length,
    );
    expect(artifact.scope?.anchor.quote).not.toBe('幻觉选区');
    // source 机械盖戳不变。
    expect(artifact.rationale.source).toBe('audit-finding');
  });

  it('首个 finding 转述引文带 第1段 + 次个在 第3段 → [P#]/第N段回退双定位并切为整稿定向修订（不静默丢弃首条 BLOCK）', async () => {
    const review = {
      verdict: 'revise',
      summary: '多发现',
      dimensions: [
        {
          name: 'consistency',
          findings: [
            {
              severity: 'block',
              quote: '他轻声说出了那个秘密（转述非原文）',
              location: '第1段',
              explanation: 'x',
            },
            { severity: 'block', quote: '雨还在下', location: '第3段', explanation: 'y' },
          ],
        },
      ],
      reasons: [],
    };
    const generate = vi.fn<GenerateFn>(async () => makeOkResult(LLM_INTENT_OUTPUT));
    const node = createRevisionOptimizerNode({ generate });

    const result = await node.run({
      run: makeRun({ 'draft.initial': MULTI_PARA_DRAFT, 'review.latest': review }),
      requirement: '',
    });
    const artifact = result.artifact as RevisionIntent;
    expect(artifact.scope).toBeUndefined();
    const userContent = generate.mock.calls[0]?.[0][0]?.content ?? '';
    expect(userContent).toContain('他轻声说出了那个秘密（转述非原文）');
    expect(userContent).toContain('雨还在下');
  });
});

describe('revision-optimizer 节点：失锚安全降级整章范围', () => {
  it('全部 findings quote 不可定位且无段号标记 → 安全降级为整章修订范围（不再 optimizer_failed 炸停）', async () => {
    const review = {
      verdict: 'revise',
      summary: '引文非逐字',
      dimensions: [
        {
          name: 'consistency',
          findings: [
            {
              severity: 'block',
              quote: '正文里不存在的一句转述',
              location: '未知段落',
              explanation: 'x',
            },
          ],
        },
      ],
      reasons: [],
    };
    const generate = vi.fn<GenerateFn>(async () => makeOkResult(LLM_INTENT_OUTPUT));
    const node = createRevisionOptimizerNode({ generate });

    const run = makeRun({
      'draft.initial': MULTI_PARA_DRAFT,
      'review.latest': review,
      revision_intent: OWN_LAST_INTENT,
    });
    const result = await node.run({ run, requirement: '' });

    expect(generate).toHaveBeenCalledTimes(1);
    expect(result.stateKey).toBe(REVISION_INTENT_KEY);
    const intent = result.artifact as RevisionIntent;
    expect(intent.scope).toBeUndefined();
    const [messages] = generate.mock.calls[0];
    expect(messages[0]?.content).toContain('整章安全修订范围');
  });
});

describe('revision-optimizer 节点：CR-20 空稿守卫（corrupt resume）', () => {
  it('review.latest 在 + draft.initial 缺 → no-op skip（reason=empty-draft-initial），不驱动空态编译', async () => {
    const generate = vi.fn<GenerateFn>(async () => makeOkResult(LLM_INTENT_OUTPUT));
    const node = createRevisionOptimizerNode({ generate });

    const result = await node.run({
      run: makeRun({ 'review.latest': REVIEW, chapter_brief: { goal: 'g' } }),
      requirement: '',
    });

    expect(generate).not.toHaveBeenCalled();
    expect(result.stateKey).toBe(REVISION_INTENT_KEY);
    expect(result.artifact).toEqual({
      optimizerNoOp: true,
      nodeId: 'revision-optimizer-node',
      reason: 'empty-draft-initial',
    });
  });

  it('review.latest 在 + draft.initial.text 空/纯空白 → 同款 no-op skip', async () => {
    const generate = vi.fn<GenerateFn>(async () => makeOkResult(LLM_INTENT_OUTPUT));
    const node = createRevisionOptimizerNode({ generate });

    for (const text of ['', '   \n  ']) {
      const result = await node.run({
        run: makeRun({ 'draft.initial': { title: 't', text }, 'review.latest': REVIEW }),
        requirement: '',
      });
      expect(generate).not.toHaveBeenCalled();
      expect((result.artifact as { reason: string }).reason).toBe('empty-draft-initial');
    }
  });

  it('空稿 + 外部预置意图 → 预置透传优先（redo 注入不被空稿守卫吞）', async () => {
    const generate = vi.fn<GenerateFn>(async () => makeOkResult(LLM_INTENT_OUTPUT));
    const node = createRevisionOptimizerNode({ generate });

    const result = await node.run({
      run: makeRun({ 'review.latest': REVIEW, revision_intent: EXTERNAL_INTENT }),
      requirement: '',
    });

    expect(generate).not.toHaveBeenCalled();
    expect(result.artifact).toEqual(EXTERNAL_INTENT);
  });
});

describe('C1→C3 修订范围（anchored intent → guard L2；明确整章 → guard skip）', () => {
  it('C1 产 anchored intent → C3 guard 真跑 L2（generate 被调）+ splice 落稿——环体主路径每圈有护栏', async () => {
    // C1：mock generate 产合法 intent（无 scope——机械构造补）。
    const optimizerGenerate = vi.fn<GenerateFn>(async () => makeOkResult(LLM_INTENT_OUTPUT));
    const optimizerNode = createRevisionOptimizerNode({ generate: optimizerGenerate });
    const optimizerResult = await optimizerNode.run({
      run: makeRun({ 'draft.initial': MULTI_PARA_DRAFT, 'review.latest': REVIEW }),
      requirement: '',
    });
    const intent = optimizerResult.artifact as RevisionIntent;
    expect(intent.scope?.anchor).toBeDefined();

    // C3：writer 段落级形态（text=改前整章 + passageText=改后段）→ guard 应真跑 L2 非 skip。
    const guardGenerate = vi.fn<GenerateFn>(async () =>
      makeOkResult({ verdict: 'clean', findings: [], summary: '保义通过' }),
    );
    const guardNode = createRevisionGuardNode({ generate: guardGenerate });
    const guardRun = makeRun({
      chapter_brief: { goal: 'g' },
      revision_intent: intent,
      'draft.initial': {
        title: MULTI_PARA_DRAFT.title,
        text: MULTI_PARA_DRAFT.text,
        passageText: '第二段：他把真相说了出来，声音轻得像叹息。',
      },
    });
    const guardResult = await guardNode.run({ run: guardRun, requirement: '' });

    // L2 实跑（anchored → 非 skip 路径——CR-4 主断言：环体护栏覆盖）。
    expect(guardGenerate).toHaveBeenCalledTimes(1);
    // clean → splice 落稿：命中段被换，其余段落不动。
    expect(guardResult.stateKey).toBe('draft.initial');
    expect((guardResult.artifact as { text: string }).text).toBe(
      '第一段：夜色沉沉，他推开客栈的门。\n第二段：他把真相说了出来，声音轻得像叹息。\n第三段：雨还在下。',
    );
  });

  it('作者明确整章请求保留无锚意图 → C3 guard 整章 skip，不被局部失锚规则拦截', async () => {
    const review = {
      verdict: 'revise',
      summary: '引文非逐字',
      dimensions: [
        {
          name: 'consistency',
          findings: [
            { severity: 'block', quote: '不存在的转述', location: '第1段', explanation: 'x' },
          ],
        },
      ],
      reasons: [],
    };
    const optimizerNode = createRevisionOptimizerNode({
      generate: vi.fn<GenerateFn>(async () => makeOkResult(LLM_INTENT_OUTPUT)),
    });
    const optimizerResult = await optimizerNode.run({
      run: makeRun({
        'draft.initial': MULTI_PARA_DRAFT,
        'review.latest': review,
        revision_intent: EXTERNAL_INTENT,
      }),
      requirement: '',
    });
    const intent = optimizerResult.artifact as RevisionIntent;
    expect(intent).toEqual(EXTERNAL_INTENT);
    expect(intent.scope).toBeUndefined();

    const guardGenerate = vi.fn<GenerateFn>(async () =>
      makeOkResult({ verdict: 'clean', findings: [], summary: 'x' }),
    );
    const guardNode = createRevisionGuardNode({ generate: guardGenerate });
    const guardRun = makeRun({
      chapter_brief: { goal: 'g' },
      revision_intent: intent,
      'draft.initial': { title: MULTI_PARA_DRAFT.title, text: MULTI_PARA_DRAFT.text },
    });
    const guardResult = await guardNode.run({ run: guardRun, requirement: '' });

    // 整章路径 skip：L2 不调，draft.initial 原样透传，guard 记 skipped。
    expect(guardGenerate).not.toHaveBeenCalled();
    expect(guardResult.stateKey).toBe('draft.initial');
    expect((guardRun.artifacts['revision_guard'] as { skipped?: boolean }).skipped).toBe(true);
  });

  it('CR-wave6-1 回归：native oneShot 链内强制 tools=[]，executeChainToolCall 非取消异常兜底配对，空引文不锚定第 0 段', async () => {
    const { REVISION_OPTIMIZER_ALLOWED_TOOLS } = await import(
      '../src/nodes/revision-optimizer-node'
    );
    const { runWithNativeChapterOperation } = await import('../src/nodes/native-chapter-operation');
    const { loadAgentPrompt } = await import('../src/prompt/agentPrompt');

    // 1. 空白或单字符 quote 不得经 indexOf("") === 0 锚定到第 0 段
    const multiDraft = { title: '第1章', text: '第一段无辜正文。\n\n第二段才是问题。' };
    const seenPrompts: string[] = [];
    const quoteNode = createRevisionOptimizerNode({
      generate: vi.fn<GenerateFn>(async (msgs) => {
        seenPrompts.push(String(msgs.at(-1)?.content ?? ''));
        return makeOkResult(LLM_INTENT_OUTPUT);
      }),
    });
    const onlyEmptyQuotesRes = await quoteNode.run({
      run: makeRun({
        'draft.initial': multiDraft,
        'review.latest': {
          verdict: 'revise',
          summary: '空引文',
          dimensions: [
            {
              name: 'logic',
              findings: [
                { severity: 'block', quote: '   ', location: '未知', explanation: '空引文' },
                { severity: 'block', quote: 'a', location: '未知', explanation: '单字符引文' },
              ],
            },
          ],
          reasons: [],
        },
      }),
      requirement: '',
    });
    const emptyQuoteIntent = onlyEmptyQuotesRes.artifact as RevisionIntent;
    expect(emptyQuoteIntent.scope).toBeUndefined();
    expect(seenPrompts[0]).toContain('引文未命中原文，已降级为整章安全修订范围');

    const skipEmptyTakeSecondRes = await quoteNode.run({
      run: makeRun({
        'draft.initial': multiDraft,
        'review.latest': {
          verdict: 'revise',
          summary: '跳过空引文',
          dimensions: [
            {
              name: 'logic',
              findings: [
                { severity: 'block', quote: '   ', location: '未知', explanation: '空引文' },
                {
                  severity: 'block',
                  quote: '第二段才是问题',
                  location: '第2段',
                  explanation: '真问题',
                },
              ],
            },
          ],
          reasons: [],
        },
      }),
      requirement: '',
    });
    const anchoredIntent = skipEmptyTakeSecondRes.artifact as RevisionIntent;
    expect(anchoredIntent.scope?.anchor?.quote).toBe('第二段才是问题。');

    // 2. 注册全套只读检索工具时：native oneShot（operation !== undefined）必须传 tools=[]
    registry.__clearForTest();
    try {
      for (const id of REVISION_OPTIMIZER_ALLOWED_TOOLS) {
        registry.register({
          id,
          description: `mock ${id}`,
          parameters: z.object({}).passthrough(),
          execute: async () => {
            throw new Error(`boom-${id}`);
          },
        });
      }

      const nativeToolsSeen: number[] = [];
      const nativeGenerate = vi.fn<GenerateFn>(async (_msgs, _sys, tools) => {
        nativeToolsSeen.push(tools.length);
        return makeOkResult({
          change: { summary: '压实冲突节奏' },
          lockedItems: [],
          rationale: { source: 'audit-finding', note: '按上下文编译' },
          provenance: { rawUserInstruction: '审核返修', compilerNote: 'LLM 理解，非作者原话' },
        });
      });
      const nativeOp = {
        operation: { kind: 'chapter-chain', sessionId: 's-nat' },
        projectPath: '/test',
        readToolContext: () => undefined,
      };
      const nativeNode = createRevisionOptimizerNode({ generate: nativeGenerate });
      const nativeRes = await runWithNativeChapterOperation(nativeOp as never, () =>
        nativeNode.run({
          run: makeRun({ 'draft.initial': DRAFT, 'review.latest': REVIEW }),
          requirement: '',
        }),
      );
      expect(nativeRes.stateKey).toBe(REVISION_INTENT_KEY);
      expect(nativeToolsSeen).toEqual([0]);

      // 3. 非受限工具循环模式保留 REVISION_OPTIMIZER_ALLOWED_TOOLS，且 executeChainToolCall 抛错后压入 ok:false toolResult 保配对
      let callRound = 0;
      const recordedMessages: Array<
        Array<{ role: string; toolCalls?: unknown[]; toolResults?: unknown[] }>
      > = [];
      const loopGenerate = vi.fn<GenerateFn>(async (msgs, _sys, tools) => {
        callRound += 1;
        recordedMessages.push(
          msgs.map((m) => ({ role: m.role, toolCalls: m.toolCalls, toolResults: m.toolResults })),
        );
        if (callRound === 1) {
          expect(tools.map((t) => t.id)).toEqual([...REVISION_OPTIMIZER_ALLOWED_TOOLS]);
          return {
            content: '',
            finishReason: 'tool_calls',
            toolCalls: [
              { id: 'tc-fail-1', name: REVISION_OPTIMIZER_ALLOWED_TOOLS[0]!, arguments: '{}' },
            ],
          };
        }
        return makeOkResult({
          change: { summary: '工具失败后仍安全编译' },
          lockedItems: [],
          rationale: { source: 'audit-finding', note: '降级依据输入编译' },
          provenance: { rawUserInstruction: '审核返修', compilerNote: 'LLM 理解，非作者原话' },
        });
      });
      const loopNode = createRevisionOptimizerNode({ generate: loopGenerate });
      const loopRes = await loopNode.run({
        run: makeRun({ 'draft.initial': DRAFT, 'review.latest': REVIEW }),
        requirement: '',
      });
      expect(loopRes.stateKey).toBe(REVISION_INTENT_KEY);
      expect(recordedMessages).toHaveLength(2);
      const toolMsg = recordedMessages[1]!.find((m) => m.role === 'tool');
      expect(toolMsg?.toolResults).toEqual([
        expect.objectContaining({
          toolCallId: 'tc-fail-1',
          toolName: REVISION_OPTIMIZER_ALLOWED_TOOLS[0],
          metadata: { ok: false, reason: 'tool-execution-failed' },
        }),
      ]);

      // 4. prompt yaml 条件化表述检查
      const promptDef = await loadAgentPrompt('revision-optimizer-agent');
      expect(promptDef.system).toContain('若当前挂载了只读查询工具');
      expect(promptDef.system).toContain('若未挂载任何工具，则严格基于输入上下文直接编译 JSON');
    } finally {
      registry.__clearForTest();
    }
  });
});
