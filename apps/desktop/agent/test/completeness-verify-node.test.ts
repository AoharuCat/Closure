import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@closure/shared-contracts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/shared-contracts')>();
  return {
    ...actual,
    computeCompletenessCandidates: vi.fn(actual.computeCompletenessCandidates),
  };
});

let mockGet: ((id: string) => unknown) | undefined;
vi.mock('../src/tool/registry', () => ({
  registry: {
    get: (id: string) => mockGet?.(id),
    getPublic: (id: string) => mockGet?.(id),
  },
}));

import {
  COMPLETENESS_VERIFY_CONTRACT,
  COMPLETENESS_VERIFY_RESULT_KEY,
  completenessVerifyResultSchema,
  computeCompletenessCandidates,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import {
  COMPLETENESS_VERIFY_ALLOWED_TOOLS,
  createCompletenessVerifyNode,
} from '../src/nodes/completeness-verify-node';
import type { GenerateFn } from '../src/nodes/llm-node';

function makeRun(artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run_completeness',
    status: 'running',
    currentNodeId: null,
    projectPath: '/test/project',
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

describe('completeness-verify-node — 0-LLM light pulse sensor & contract preservation', () => {
  beforeEach(() => {
    mockGet = undefined;
  });

  it('preserves node contract ID, schema output, and invokes 0 LLM calls', async () => {
    const generate = vi.fn<GenerateFn>(async () => {
      throw new Error('must not call LLM');
    });
    const node = createCompletenessVerifyNode({ generate });

    expect(node.contract.nodeId).toBe(COMPLETENESS_VERIFY_CONTRACT.nodeId);
    expect(COMPLETENESS_VERIFY_ALLOWED_TOOLS).toEqual([]);

    const run = makeRun({
      'draft.initial': { text: '林昭推开客栈木门，风雪灌了进来。' },
      chapter_brief_input: { episodeId: 'ep-2' },
      episode_outlines: [
        { id: 'ep-1', index: 0, title: '雪夜启程' },
        { id: 'ep-2', index: 1, title: '渡口潜行' },
      ],
    });
    const result = await node.run({ run, requirement: '' });

    expect(generate).not.toHaveBeenCalled();
    expect(result.stateKey).toBe(COMPLETENESS_VERIFY_RESULT_KEY);
    const parsed = completenessVerifyResultSchema.parse(result.artifact);
    expect(parsed.findings).toEqual([]);
    expect(parsed.summary).toContain('0-LLM');
  });

  it('flags short-horizon (1-3 chapters) unlanded decided StoryDecision and overdue promise', async () => {
    const node = createCompletenessVerifyNode();
    const run = makeRun({
      'draft.initial': { text: '城外下起细雨，主角在茶棚静静擦拭长靴。' },
      chapter_brief_input: { episodeId: 'ep-3' },
      episode_outlines: [
        { id: 'ep-1', index: 0, title: '第一章' },
        { id: 'ep-2', index: 1, title: '第二章' },
        { id: 'ep-3', index: 2, title: '第三章' },
      ],
      story_decisions: [
        {
          id: 'dec-1',
          summary: '潜入北营盗取军械账册',
          reason: '前章拍板的短期行动',
          alternatives: [],
          risk: '暴露行踪',
          status: 'decided',
          source: 'user',
          relatedEpisodeId: 'ep-2',
          createdAt: '2026-01-01T00:00:00Z',
        },
      ],
      promise_registry: {
        promises: [
          {
            id: 'p-key',
            title: '铜钥匙兑现',
            summary: '交付铜钥匙',
            status: 'open',
            deadlineEpisodeId: 'ep-1',
          },
        ],
        beats: [{ id: 'b1', promiseId: 'p-key', sceneRef: 's1', episodeId: 'ep-1', kind: 'plant' }],
      },
    });

    const result = await node.run({ run, requirement: '' });
    const parsed = completenessVerifyResultSchema.parse(result.artifact);
    expect(parsed.findings.some((f) => f.entityId === 'decision:dec-1')).toBe(true);
    expect(parsed.findings.some((f) => f.entityId === 'p-key')).toBe(true);
  });

  it('catches consecutive 3-chapter pacing monotony and respects freeform/authorPulse exemptions', async () => {
    const node = createCompletenessVerifyNode();
    const baseArtifacts = {
      'draft.initial': { text: '三人沿着官道一路疾行，气氛紧绷。' },
      chapter_brief_input: { episodeId: 'ep-3' },
      episode_outlines: [
        { id: 'ep-1', index: 0, title: '第一章' },
        { id: 'ep-2', index: 1, title: '第二章' },
        { id: 'ep-3', index: 2, title: '第三章' },
      ],
      pacing_curve: {
        unit: 'episode',
        points: [
          { refId: 'ep-1', intensity: 0.9 },
          { refId: 'ep-2', intensity: 0.91 },
          { refId: 'ep-3', intensity: 0.92 },
        ],
      },
    };

    const flagged = await node.run({ run: makeRun(baseArtifacts), requirement: '' });
    const flaggedParsed = completenessVerifyResultSchema.parse(flagged.artifact);
    expect(flaggedParsed.findings.some((f) => f.entityId === 'short-horizon-pacing-monotony')).toBe(
      true,
    );

    const exempt = await node.run({
      run: makeRun({
        ...baseArtifacts,
        emotion_curve: {
          unit: 'episode',
          points: [{ refId: 'ep-3', authorPulse: 'obsessed', characters: [] }],
          emotional_promises: [],
          catharsis_points: [],
        },
      }),
      requirement: '',
    });
    const exemptParsed = completenessVerifyResultSchema.parse(exempt.artifact);
    expect(exemptParsed.findings.some((f) => f.entityId === 'short-horizon-pacing-monotony')).toBe(
      false,
    );
  });

  it('degrades gracefully on missing artifacts or L1 compute throw without failing the chain', async () => {
    vi.mocked(computeCompletenessCandidates).mockImplementationOnce(() => {
      throw new Error('L1 compute boom');
    });
    const node = createCompletenessVerifyNode();
    const result = await node.run({ run: makeRun({}), requirement: '' });
    const parsed = completenessVerifyResultSchema.parse(result.artifact);
    expect(parsed.degraded).toBe(true);
    expect(parsed.degradationNote).toContain('L1 候选汇编异常');
  });

  it('enforces readContext.h anti-spoiler boundary on written episodes and future promise beats', async () => {
    const HASH64 = 'a'.repeat(64);
    const node = createCompletenessVerifyNode();
    const run = makeRun({
      'draft.initial': { text: '林昭掏出铜钥匙。' },
      chapter_brief_input: { episodeId: 'ep-2' },
      episode_outlines: [
        { id: 'ep-1', index: 0, title: '第一章' },
        { id: 'ep-2', index: 1, title: '第二章' },
        { id: 'ep-3', index: 2, title: '第三章：未来剧透' },
      ],
      novel_chapters: [
        { id: 'ch-1', sort_order: 0, status: 'published', sections: [{ id: 's1' }] },
        { id: 'ch-2', sort_order: 1, status: 'draft', sections: [] },
      ],
      read_context: {
        context: {
          version: 1,
          projectPath: '/test/project',
          sessionId: 'sess-1',
          workId: 'work-1',
          originalRequestId: 'req-1',
          target: { episodeId: 'ep-2', chapterId: 'ch-2', targetOrdinal: 1 },
          presentationOrder: { orderedEpisodeIds: ['ep-1', 'ep-2', 'ep-3'], witnessSha256: HASH64 },
          h: { kind: 'chapter-bounded', targetOrdinal: 1, includeTargetPreEdit: true },
          t: { kind: 'ordinal-bound', ceiling: 10 },
          pov: { kind: 'author' },
          provenance: { source: 'manual-chapter', manualActionId: 'act-1' },
          contextSha256: HASH64,
        },
      },
    });
    const result = await node.run({ run, requirement: '' });
    expect(result.stateKey).toBe(COMPLETENESS_VERIFY_RESULT_KEY);
    const telemetry = run.artifacts['completeness_pulse_telemetry'] as {
      writtenEpisodeIds: string[];
    };
    expect(telemetry.writtenEpisodeIds).toEqual(['ep-1']);
  });
});
