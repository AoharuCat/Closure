import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  isLocalProseOnlyFinding,
  parseAllParagraphRangeMarkers,
  parseParagraphRangeMarkers,
  planAuditRevisionScope,
  resolveOptimizerMaxToolRounds,
  REVISION_OPTIMIZER_MAX_TOOL_ROUNDS,
} from '../src/nodes/revisionAuditLocatorHelper';
import { buildWritingMemoryCacheKey } from '../src/nodes/briefWritingMemoryCacheHelper';
import {
  createRevisionOptimizerNode,
  REVISION_INTENT_KEY,
  REVISION_OPTIMIZER_ALLOWED_TOOLS,
} from '../src/nodes/revision-optimizer-node';
import { mapAuditorFinding } from '../src/nodes/screenwritingProseAuditHelpers';
import { runScreenwritingProseAuditor } from '../src/nodes/screenwritingProseAuditor';
import { archiveDirName } from '../src/nodes/writer-node';
import { createChapterChainSegmentRunner } from '../src/runtime/workflow/chapterChainSegmentRunner';
import { registry } from '../src/tool/registry';
import { rmBestEffort } from './rmBestEffort';
import type { ChainNodeDef, RunSnapshot } from '../src/contracts/run';
import type { RevisionIntent } from '@closure/shared-contracts';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { SessionState } from '../src/types';

const DRAFT_TEXT = [
  '第一段：夜色压在瓦檐上。',
  '第二段：门槛上的泥脚印还没干。',
  '第三段：漏雨顺着梁柱滴在煤油炉旁边。',
  '第四段：他把灯芯挑低半寸。',
  '第五段：屋外的风停了一瞬。',
  '第六段：柜台后传来算盘珠轻响。',
].join('\n');

const LLM_INTENT = {
  change: { summary: '按审稿意见定点修订' },
  lockedItems: [{ field: '人物声线', authority: 'hard', evidence: '别改人物口气' }],
  rationale: { source: 'audit-finding', note: '修复阻塞问题' },
  provenance: { rawUserInstruction: '自动修订', compilerNote: 'LLM 编译' },
};

const makeRun = (artifacts: Record<string, unknown>, projectPath = '/test'): RunSnapshot => ({
  runId: 'run-locator',
  status: 'running',
  currentNodeId: null,
  projectPath,
  completedNodes: [],
  pendingNodes: [],
  artifacts,
  review: null,
  archive: null,
  delivery: null,
  feedback: null,
});

const fd = (
  severity: 'block' | 'warn',
  quote: string,
  location: string,
  explanation: string,
  subClass?: string,
) => ({ severity, quote, location, explanation, ...(subClass ? { subClass } : {}) });

const mkRev = (name: string, findings: Record<string, unknown>[]) => ({
  verdict: 'revise',
  dimensions: [{ name, findings }],
});

const mkContract = (nodeId: string, producedArtifactKeys: string[]) => ({
  nodeId,
  displayName: nodeId,
  inputSchemaName: 'i',
  outputSchemaName: 'o',
  requiredArtifactKeys: [],
  producedArtifactKeys,
  sideEffects: [],
});

describe('revisionAuditLocatorHelper + revision-optimizer convergence', () => {
  afterEach(() => registry.__clearForTest());

  it('parses [P#]/P#-P#/第N段 while rejecting P0, priority labels, and alphanumeric tokens', () => {
    expect(parseParagraphRangeMarkers('[P3] (sc-1)')).toEqual({ start: 3, end: 3 });
    expect(parseParagraphRangeMarkers('P3-P5')).toEqual({ start: 3, end: 5 });
    expect(parseAllParagraphRangeMarkers('[P3]-[P5]')).toEqual([{ start: 3, end: 5 }]);
    expect(parseAllParagraphRangeMarkers('[P3]~[P5] 说明')).toEqual([{ start: 3, end: 5 }]);
    expect(parseParagraphRangeMarkers('第3-5段')).toEqual({ start: 3, end: 5 });
    expect(parseParagraphRangeMarkers('P0 认知边界 [P4]')).toEqual({ start: 4, end: 4 });
    for (const s of 'P1 阻塞问题|P1级缺陷|P2建议修改|P1/P2 优先级|P0-P2 优先级|P2P 通信|P3D 投影|P10px 间距|EP20 无垫底情感饱和|MP3 声音'.split(
      '|',
    )) {
      expect(parseParagraphRangeMarkers(s)).toBeUndefined();
    }
    const plan = planAuditRevisionScope(
      DRAFT_TEXT,
      mkRev('consistency', [
        fd('block', '转述句未命中', '[P999] P0 认知边界 [P4]', 'P1 阻塞问题：越界不遮蔽 [P4]'),
      ]),
    );
    expect(plan?.mode).toBe('single_span');
    if (plan?.mode === 'single_span') expect(plan.passage).toBe('第四段：他把灯芯挑低半寸。');
  });

  it('falls back to [P3] for paraphrased BLOCK and switches to whole_draft_targeted when WARN is at P6', async () => {
    const review = mkRev('scene-craft-fidelity', [
      fd('warn', '算盘珠轻响', 'P6 (sc-1)', '动作略平', 'SceneCraft.staging'),
      fd('block', '先扫漏雨与煤油炉', 'P3 (sc-1)', '[P3] 阻力不足', 'SceneCraft.goal_obstacle'),
    ]);
    const plan = planAuditRevisionScope(DRAFT_TEXT, review);
    expect(plan).toMatchObject({
      mode: 'whole_draft_targeted',
      reason: 'multi_non_adjacent_spans',
      locatedCount: 2,
      unlocatedBlockCount: 0,
      maxToolRounds: 0,
    });
    expect(plan?.findings.map((f) => f.quote)).toEqual(['先扫漏雨与煤油炉', '算盘珠轻响']);

    const generate = vi.fn<GenerateFn>(async () => ({
      content: JSON.stringify(LLM_INTENT),
      finishReason: 'stop',
    }));
    const res = await createRevisionOptimizerNode({ generate }).run({
      run: makeRun({ 'draft.initial': { title: 'Ch', text: DRAFT_TEXT }, 'review.latest': review }),
      requirement: '',
    });
    expect(res.stateKey).toBe(REVISION_INTENT_KEY);
    expect((res.artifact as RevisionIntent).scope).toBeUndefined();
    const prompt = generate.mock.calls[0]?.[0][0]?.content ?? '';
    expect(prompt).toContain('[P3]');
    expect(prompt).toContain('先扫漏雨与煤油炉');
    expect(prompt).toContain('算盘珠轻响');
  });

  it('merges transitive overlap F1+F2+F3 without dropping F2, avoids truncating 4 blocks, and counts 1-char block', () => {
    const transitive = planAuditRevisionScope(
      DRAFT_TEXT,
      mkRev('consistency', [
        fd('block', '转述F1', '[P1-P2]', 'F1'),
        fd('block', '转述F2', '[P3-P4]', 'F2'),
        fd('warn', '转述F3', '[P2-P3]', 'F3'),
      ]),
    );
    expect(transitive?.mode).toBe('single_span');
    if (transitive?.mode === 'single_span') {
      expect(transitive.findings.map((f) => f.quote)).toEqual(['转述F1', '转述F2', '转述F3']);
      expect(transitive.passage).toContain('第一段：夜色压在瓦檐上。');
      expect(transitive.passage).toContain('第四段：他把灯芯挑低半寸。');
    }

    const fourBlocks = planAuditRevisionScope(
      DRAFT_TEXT,
      mkRev('consistency', [
        fd('block', '夜色压在瓦檐上', '[P1]', 'B1'),
        fd('block', '门槛上的泥脚印还没干', '[P2]', 'B2'),
        fd('block', '漏雨顺着梁柱滴在煤油炉旁边', '[P3]', 'B3'),
        fd('block', '他把灯芯挑低半寸', '[P4]', 'B4'),
      ]),
    );
    expect(fourBlocks).toMatchObject({
      mode: 'whole_draft_targeted',
      reason: 'batch_limit_exceeded',
      locatedCount: 4,
    });
    expect(fourBlocks?.findings).toHaveLength(4);

    const oneChar = planAuditRevisionScope(
      DRAFT_TEXT,
      mkRev('consistency', [
        fd('block', '错', '未知处', '单字引用阻塞'),
        fd('warn', '算盘珠轻响', '[P6]', '略平'),
      ]),
    );
    expect(oneChar).toMatchObject({
      mode: 'whole_draft_targeted',
      reason: 'unlocated_block',
      unlocatedBlockCount: 1,
    });
  });

  it('excludes character_bone/voice from 0-tool fast path while keeping 0 tools for local prose craft', async () => {
    const review = mkRev('scene-craft-fidelity', [
      fd('warn', '夜色压在瓦檐上', 'P1', '打卡', 'ProseCraft.trait_checklist_recitation'),
    ]);
    expect(planAuditRevisionScope(DRAFT_TEXT, review)).toMatchObject({
      mode: 'whole_draft_targeted',
      reason: 'chapter_wide_defect',
      maxToolRounds: 0,
    });
    const item = (dimName: string, subClass?: string) => ({
      dimName,
      finding: fd('warn', 'x', 'P1', 'y', subClass),
    });
    expect(resolveOptimizerMaxToolRounds([item('cadence')])).toBe(0);
    expect(resolveOptimizerMaxToolRounds([item('character_bone')])).toBe(
      REVISION_OPTIMIZER_MAX_TOOL_ROUNDS,
    );
    expect(resolveOptimizerMaxToolRounds([item('voice')])).toBe(REVISION_OPTIMIZER_MAX_TOOL_ROUNDS);
    expect(
      resolveOptimizerMaxToolRounds([item('scene-craft-fidelity', 'SceneCraft.character_bone')]),
    ).toBe(REVISION_OPTIMIZER_MAX_TOOL_ROUNDS);
    expect(isLocalProseOnlyFinding('scene-craft-fidelity', { subClass: 'voice_convergence' })).toBe(
      false,
    );
    expect(
      isLocalProseOnlyFinding('scene-craft-fidelity', { subClass: 'ProseCraft.voice-drift' }),
    ).toBe(false);

    registry.register({
      id: REVISION_OPTIMIZER_ALLOWED_TOOLS[0]!,
      description: 'mock',
      parameters: z.object({}).passthrough(),
      execute: async () => ({ title: 'mock', output: '{}' }),
    });
    const toolsSeen: number[] = [];
    const generate = vi.fn<GenerateFn>(async (_m, _s, tools) => {
      toolsSeen.push(tools.length);
      return { content: JSON.stringify(LLM_INTENT), finishReason: 'stop' };
    });
    await createRevisionOptimizerNode({ generate }).run({
      run: makeRun({ 'draft.initial': { title: 'Ch', text: DRAFT_TEXT }, 'review.latest': review }),
      requirement: '',
    });
    expect(toolsSeen).toEqual([0]);
  });

  it('keeps single_span scope and caps tool rounds at 2 for a single local archive-checkable defect', async () => {
    const review = mkRev('consistency', [
      fd('block', '漏雨顺着梁柱滴在煤油炉旁边', 'P3', '与前章屋顶冲突'),
    ]);
    expect(planAuditRevisionScope(DRAFT_TEXT, review)).toMatchObject({
      mode: 'single_span',
      maxToolRounds: 2,
    });

    registry.register({
      id: REVISION_OPTIMIZER_ALLOWED_TOOLS[0]!,
      description: 'mock',
      parameters: z.object({}).passthrough(),
      execute: async () => ({ title: 'mock', output: 'ctx' }),
    });
    let calls = 0;
    const generate = vi.fn<GenerateFn>(async (_m, _s, tools) => {
      calls += 1;
      if (calls <= 2) {
        expect(tools.length).toBeGreaterThan(0);
        return {
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [
            { id: `tc-${calls}`, name: REVISION_OPTIMIZER_ALLOWED_TOOLS[0]!, arguments: '{}' },
          ],
        };
      }
      expect(tools).toEqual([]);
      return { content: JSON.stringify(LLM_INTENT), finishReason: 'stop' };
    });
    const res = await createRevisionOptimizerNode({ generate }).run({
      run: makeRun({ 'draft.initial': { title: 'Ch', text: DRAFT_TEXT }, 'review.latest': review }),
      requirement: '',
    });
    expect(res.stateKey).toBe(REVISION_INTENT_KEY);
    expect(calls).toBe(3);
  });
});

describe('SPA verbatim quote & [P#] helper guards', () => {
  it('extracts verbatim quoted substring & [P#] without confusing P0, P1阻塞, P2P, or EP20', async () => {
    const ep = mapAuditorFinding({
      sceneId: 'sc-1',
      dimension: 'prose_scale',
      classification: 'execution_drift',
      severity: 'warning',
      evidence: 'EP20 无垫底情感饱和：「他胸口涌起万丈悲愤」',
      recommendation: '先垫冷细节',
    });
    expect(ep.finding).toMatchObject({ quote: '他胸口涌起万丈悲愤', location: 'sc-1' });
    const p0P4 = mapAuditorFinding({
      sceneId: 'sc-1',
      dimension: 'goal_obstacle',
      classification: 'execution_drift',
      severity: 'error',
      evidence: 'P0 认知边界 [P4] 「他把灯芯挑低半寸」未写出阻滞',
      recommendation: '补阻力',
    });
    expect(p0P4.finding).toMatchObject({ quote: '他把灯芯挑低半寸', location: 'P4 (sc-1)' });
    const prio = mapAuditorFinding({
      sceneId: 'sc-2',
      dimension: 'staging',
      classification: 'execution_drift',
      severity: 'warning',
      evidence: 'P1 阻塞问题且涉及 P2P 术语：「算盘珠轻响」',
      recommendation: 'P2建议调整节奏',
    });
    expect(prio.finding.location).toBe('sc-2');
    const dualBracket = mapAuditorFinding({
      sceneId: 'sc-3',
      dimension: 'staging',
      classification: 'execution_drift',
      severity: 'warning',
      evidence: '[P3]-[P5] 段落衔接断裂：「漏雨顺着梁柱滴在煤油炉旁边」',
      recommendation: '补写过渡动作',
    });
    expect(dualBracket.finding.location).toBe('P3-P5 (sc-3)');
    const dualTilde = mapAuditorFinding({
      sceneId: 'sc-4',
      dimension: 'staging',
      classification: 'execution_drift',
      severity: 'warning',
      evidence: '[P3]~[P5] 节奏发平：「屋外的风停了一瞬」',
      recommendation: '拉开长短句',
    });
    expect(dualTilde.finding.location).toBe('P3-P5 (sc-4)');
    const baseKeyIn = { runId: 'r1', episodeId: 'ep1', allowAdult: false, briefData: {} };
    expect(
      buildWritingMemoryCacheKey({ ...baseKeyIn, artifacts: { chapter_actual_inputs: { v: 1 } } }),
    ).not.toBe(
      buildWritingMemoryCacheKey({ ...baseKeyIn, artifacts: { chapter_actual_inputs: { v: 2 } } }),
    );

    let capturedSystem = '';
    const fiveSignals = Object.fromEntries(
      'goalAndObstacleHonor,polarityTurnDelivered,infoGapAndIronyIntact,stagingAndBlockingGrounded,voiceAndProseCalibrationMatch'
        .split(',')
        .map((k) => [k, 'pass']),
    );
    await runScreenwritingProseAuditor({
      run: makeRun({}),
      draftText: DRAFT_TEXT,
      generate: async (_m, system) => {
        capturedSystem = system;
        return {
          content: JSON.stringify({
            classification: 'aligned',
            fiveSignals,
            rationale: 'ok',
            organicElevationHighlights: [],
            executionDriftBlockers: [],
            sceneCraftFindings: [],
            recommendedAction: 'accept',
          }),
          finishReason: 'stop',
        };
      },
    });
    expect(capturedSystem).toContain('[P#]');
    expect(capturedSystem).toContain('8-30');
    expect(capturedSystem).toContain('严禁转述概括');
  });
});

describe('chapterChainSegmentRunner draft archival dedupe & post-splice behavior', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmBestEffort(d);
  });

  const makeRunner = (
    projectPath: string,
    chainNodes: ChainNodeDef[],
    pauseStages: ('draft' | 'revision-guard' | 'final')[] = [],
  ) =>
    createChapterChainSegmentRunner({
      ctx: {
        generateImpl: vi.fn(),
        nativeDialogue: undefined,
        runtime: { runAgentWithExplicitSystem: vi.fn() },
      } as never,
      bridge: { makeInChainReadonlyLoopRunner: () => vi.fn() } as never,
      chapterOps: {
        persistChainSnapshot: vi.fn(),
        persistDurableChainCheckpoint: vi.fn(async () => {}),
      } as never,
      chapterEnhanced: {} as never,
      parentSessionId: 'parent-1',
      childSession: {
        id: 'child-1',
        agentName: 'chain',
        projectPath,
        status: 'idle',
        messages: [],
        children: [],
        createdAt: 0,
        updatedAt: 0,
      } as SessionState,
      operation: { executionKey: 'exec-1' } as never,
      chainNodes,
      chainLoops: [],
      chainRoles: { route: 'route-agent' } as never,
      emitterState: { chainRunId: undefined } as never,
      persistChainModelHistory: vi.fn(),
      onNodeDone: vi.fn(),
      onNodeBlocked: vi.fn(),
      onVerdictOverwritten: vi.fn(),
      requirement: 'ch1',
      nowISO: '2026-12-30T00:00:00.000Z',
      signal: new AbortController().signal,
      checkpointMode: { pauseStages },
      onAccept: vi.fn(),
      options: undefined,
      originalCandidateArtifacts: {},
      preChainDirectTrigger: false,
      wasPreChainDirectExecuted: () => false,
      pausePublishedDerivedFailure: vi.fn(),
    });

  it('defers draft-v2.md until splice clean and does NOT duplicate draft-v2.md on resume after draft pause', async () => {
    const projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-archive-splice-'));
    dirs.push(projectPath);
    const [v1Text, v2Text] = ['第一段原文。\n第二段原文。', '第一段原文。\n第二段改写后。'];
    let round = 0;

    const nodes: ChainNodeDef[] = [
      {
        id: 'draft-writer-agent',
        checkpointStage: 'draft',
        node: {
          contract: mkContract('draft-writer-agent', ['draft.initial']),
          async run() {
            round += 1;
            const art =
              round === 1
                ? { title: 'Ch1', text: v1Text }
                : { title: 'Ch1', text: v1Text, passageText: '第二段改写后。' };
            return { stateKey: 'draft.initial', artifact: art };
          },
        },
      },
      {
        id: 'revision-guard-agent',
        checkpointStage: 'revision-guard',
        node: {
          contract: mkContract('revision-guard-agent', ['draft.initial', 'revision_guard']),
          async run({ run }) {
            if (round === 1) {
              run.artifacts['revision_guard'] = { verdict: 'clean', skipped: true, findings: [] };
              return { stateKey: 'draft.initial', artifact: run.artifacts['draft.initial'] };
            }
            if (round === 2) {
              run.artifacts['revision_guard'] = { verdict: 'soft-violation', findings: [] };
              return { stateKey: 'revision_guard', artifact: run.artifacts['revision_guard'] };
            }
            run.artifacts['revision_guard'] = { verdict: 'clean', findings: [] };
            return {
              stateKey: 'draft.initial',
              artifact: { title: 'Ch1', text: v2Text, passageText: undefined },
            };
          },
        },
      },
    ];

    const paused = await makeRunner(projectPath, nodes, ['draft'])(
      { chapter_brief_input: { episodeId: 'ep-1' } },
      undefined,
      false,
    );
    await makeRunner(projectPath, nodes)(paused.artifacts, ['draft-writer-agent'], false);
    const archiveDir = path.join(
      projectPath,
      WORKSPACE_DIRECTORY_NAME,
      'chapter-archive',
      archiveDirName('ep-1'),
    );
    expect(readdirSync(archiveDir).sort()).toEqual(['draft-v1.md']);

    const seg = makeRunner(projectPath, nodes);
    await seg({ chapter_brief_input: { episodeId: 'ep-1' } }, undefined, false);
    await seg({ chapter_brief_input: { episodeId: 'ep-1' } }, undefined, false);
    expect(readdirSync(archiveDir).sort()).toEqual(['draft-v1.md', 'draft-v2.md']);
    expect(readFileSync(path.join(archiveDir, 'draft-v1.md'), 'utf8')).toBe(v1Text);
    expect(readFileSync(path.join(archiveDir, 'draft-v2.md'), 'utf8')).toBe(v2Text);
  });
});
