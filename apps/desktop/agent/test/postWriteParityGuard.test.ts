import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { promiseActionSchema } from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import { __clearGatewayServicesForTest, installGatewayServices } from '../src/gateway';
import { canonicalJsonString } from '../src/gateway/canonical';
import {
  buildExtractionSegment,
  CANONICAL_POST_WRITE_PERSISTENCE_TARGETS,
  COMPACT_BUDGETED_POST_WRITE_COVERAGE,
  EXTRACTION_SEGMENT_SHARED_CALLBACK_KEYS,
  FULL_5AXIS_POST_WRITE_COVERAGE,
  resolveChapterChainPostWriteMode,
  setDefaultChapterChainPostWriteMode,
} from '../src/nodes/chapter-chain';
import {
  buildCompactPostWriteNodes,
  registerPostWriteSelfEvolutionCallback,
  runCompactPostWritePipeline,
  SELF_REVISION_LESSONS_ARTIFACT_KEY,
} from '../src/nodes/postWriteCompactPipeline';
import {
  runWithNativeChapterOperation,
  type NativeChapterOperation,
} from '../src/nodes/native-chapter-operation';
import { currentChainNodeScope, runWithChainNodeScope } from '../src/runtime/chainNodeScope';
import { registry } from '../src/tool/registry';
import type { Tool, ToolResult } from '../src/types';

const tempDirs: string[] = [];
const mockedTools = new Map<string, Tool>();
let registryGetSpy: ReturnType<typeof vi.spyOn> | null = null;

function mockTool(id: string, fn: (p: Record<string, unknown>) => Omit<ToolResult, 'title'>) {
  if (!registryGetSpy) {
    const realGet = registry.get.bind(registry);
    registryGetSpy = vi
      .spyOn(registry, 'get')
      .mockImplementation((toolId: string) => mockedTools.get(toolId) ?? realGet(toolId));
  }
  const spy = vi.fn(async (params: Record<string, unknown>) => ({ title: id, ...fn(params) }));
  mockedTools.set(id, {
    id,
    description: id,
    parameters: z.object({}).passthrough(),
    execute: spy as Tool['execute'],
  });
  return spy;
}

afterEach(() => {
  __clearGatewayServicesForTest();
  mockedTools.clear();
  registryGetSpy?.mockRestore();
  registryGetSpy = null;
  registerPostWriteSelfEvolutionCallback(undefined);
  setDefaultChapterChainPostWriteMode(null);
  delete process.env.CLOSURE_CHAPTER_CHAIN_COMPACT;
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors on Windows
    }
  }
});

const TTL_RULE = {
  id: 'ooc-hedge-ep1',
  title: '林渊口吻矫正',
  instruction: '林渊本场保持冷静克制，不得突然崩溃',
  enabled: true,
  applyTo: ['write', 'review'] as const,
  condition: { characterIds: ['c-hero'] },
  ttl: {
    remainingChapters: 2,
    autoDisableOnCleanPasses: 1,
    cleanPassStreak: 0,
    sourceKind: 'ooc_hedge' as const,
  },
};

function createTempProjectDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-parity-guard-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({ conditionalFeedbackRules: [TTL_RULE] }, null, 2),
    'utf-8',
  );
  return dir;
}

const STATIC_WORLD_FIXTURE_JSON =
  '{"scene_graph":{"nodes":[{"id":"sc-01","episodeId":"ep-01","storyTime":10,"presentationOrder":{"chapter":1,"pos":0},"role":"normal","lineTags":["line-main"],"assetRefs":["c-hero","c-ally"]}],"lines":[{"id":"line-main","name":"旧案主线","is_main_thread":true}]},"episode_outlines":[{"id":"ep-01","index":1,"title":"第一章 桥边试探"}],"outline_phases":[{"id":"vol-1","title":"第一卷 迷雾"}],"asset_cards":[{"id":"c-hero","type":"character","name":"林渊","status":"active"},{"id":"c-ally","type":"character","name":"苏清","status":"active"},{"id":"c-foe","type":"character","name":"周妄","status":"active"}],"relationship_graph":{"version":1,"nodes":[{"id":"n-hero","assetCardId":"c-hero","label":"林渊","type":"character","locked":false},{"id":"n-ally","assetCardId":"c-ally","label":"苏清","type":"character","locked":false},{"id":"n-foe","assetCardId":"c-foe","label":"周妄","type":"character","locked":false}],"edges":[{"id":"edge-open","from":"n-hero","to":"n-ally","relationType":"alliance","label":"试探同行","actuality":"established","direction":"directed","emotionalOpenness":"guarded","sourceRefs":[],"locked":false},{"id":"edge-locked","from":"n-hero","to":"n-foe","relationType":"rivalry","label":"死敌","actuality":"established","direction":"directed","emotionalOpenness":"closed","sourceRefs":[],"locked":true}]},"promise_registry":{"promises":[{"id":"pr-old-case","title":"旧案隐情","summary":"城楼旧案真相","status":"open","category":"plot_hook","beats":[]}]},"emotion_curve":{"targetPoints":[{"sceneRef":"sc-01","valence":0.3,"arousal":0.6}]},"world_sim_autonomy_mode":"living_world","world_sim_story_time_delta_days":5,"world_sim_v2_state":{"recentPatches":[],"ripples":[],"activeActorClocks":[]},"review.latest":{"verdict":"pass","findings":[]},"review.multi":{"verdict":"pass","findings":[]},"completeness_verify_result":{"ok":true,"missing":[]}}';

function makeBaseRun(projectPath: string, runId: string): RunSnapshot {
  const text = '林渊在石桥边停下脚步，对苏清点了点头，终于松口承认当年那桩旧案另有隐情。';
  const accepted = { chapterId: 'ch-01', candidate: { content: text } };
  return {
    runId,
    status: 'running',
    currentNodeId: 'extract',
    projectPath,
    completedNodes: [],
    pendingNodes: [],
    artifacts: {
      ...(JSON.parse(STATIC_WORLD_FIXTURE_JSON) as Record<string, unknown>),
      session_permission_mode: 'execution',
      chapter_brief_input: {
        episodeId: 'ep-01',
        chapterId: 'ch-01',
        characterIds: ['c-hero', 'c-ally'],
        brief: { goal: '破冰结盟' },
      },
      writing_rules: { conditionalFeedbackRules: [structuredClone(TTL_RULE)] },
      'draft.initial': { chapterId: 'ch-01', title: '第一章 桥边试探', text },
      chapter_accept: accepted,
      native_manual_pre_extraction_landing: { candidate: accepted },
      [SELF_REVISION_LESSONS_ARTIFACT_KEY]: [
        {
          verifiedImproved: true,
          patternSignature: 'dialogue-subtext-trim',
          beforeExcerpt: '他心里非常紧张地看着她说道',
          afterExcerpt: '他停在桥栏边，半晌才抬头。',
          counterfactualDelta: {
            scoreDelta: 0.25,
            voicePreserved: true,
            pairwiseOutcome: 'improved',
          },
        },
      ],
    },
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
    errors: [],
  };
}

function makeNativeOp(projectPath: string, sessionId: string): NativeChapterOperation {
  const opMeta = { projectPath, sessionId, originalRequestId: `req-${sessionId}` };
  const ctx = {
    projectPath,
    sessionId,
    abort: new AbortController().signal,
    readContext: { t: { kind: 'unbounded' as const } },
    nativeTurnReference: {
      operation: opMeta,
      conversationId: sessionId,
      requestId: opMeta.originalRequestId,
    },
  };
  let seq = 0;
  return {
    projectPath,
    readToolContext: () => ctx,
    derivativeToolContext: () => ctx,
    recordUnqualifiedResearchArchiveInput: () => {},
    runResearchArchivePreparedRead: <T>(_i: string, _p: unknown, exec: () => Promise<T>) => exec(),
    prepareResearchArchiveAmmo: <T>(_i: unknown, prep: () => Promise<T>) => prep(),
    runTool: <T>(req: { toolId: string; params: unknown }, exec: (occ: unknown) => Promise<T>) =>
      exec({
        operation: opMeta,
        occurrenceKey: `parity:${sessionId}:${req.toolId}:${++seq}`,
        toolId: req.toolId,
        paramsHash: createHash('sha256')
          .update(canonicalJsonString(req.params), 'utf8')
          .digest('hex'),
        manifestRevision: 'v1',
        conversationId: sessionId,
        requestId: opMeta.originalRequestId,
        assertCurrent: async () => {},
      }),
  } as unknown as NativeChapterOperation;
}

const jsonResp = (obj: unknown) => ({ content: JSON.stringify(obj), finishReason: 'stop' });
const REL_PATCHES = [
  {
    subjectId: 'c-hero',
    path: '/relationship/c-ally/emotionalOpenness',
    op: 'replace',
    value: 'ajar',
    summary: '心扉微启',
  },
  {
    subjectId: 'c-hero',
    path: '/relationship/c-foe/emotionalOpenness',
    op: 'replace',
    value: 'open',
    summary: '尝试改锁定边',
  },
];

function buildModeMockResponse(mode: 'full_5axis' | 'compact_budgeted', sys: string) {
  if (mode === 'compact_budgeted') {
    if (sys.includes('必成通道 #1')) {
      return jsonResp({
        storyTime: 10,
        title: '第一章 桥边试探',
        synopsis: '林渊与苏清桥边松口结盟。',
        worldPatches: [
          {
            axis: 'physical',
            subjectId: 'c-hero',
            path: '/location',
            op: 'replace',
            value: '石桥',
            summary: '到石桥',
          },
          ...REL_PATCHES.map((p) => ({ axis: 'relational', ...p })),
        ],
        foreshadowDeltas: [{ action: 'advance', label: 'pr-old-case', detail: '承认旧案隐情' }],
        arcDeltas: [{ arcKind: 'line', arcRef: 'line-main', action: 'advance', summary: '旧案' }],
        timelineEvents: [{ what: '桥边结盟', storyTimeDeltaDays: 0, isFlashback: false }],
        emotionDelta: { dominantMood: '试探缓和', valence: 0.3, arousal: 0.6 },
        end: true,
      });
    }
    return jsonResp({
      entityCandidates: [{ name: '石桥', type: 'location', summary: '城楼外石桥' }],
      relationshipChanges: [],
      end: true,
    });
  }
  const nodeId = currentChainNodeScope()?.chainNodeId ?? '';
  const byNode: Record<string, unknown> = {
    'world-extractor-relational': {
      storyTime: 10,
      title: '关系松动',
      subjects: [],
      patches: REL_PATCHES,
    },
    'promise-emergence-node': {
      actions: [
        {
          type: 'add_beat',
          beat: {
            promiseId: 'pr-old-case',
            kind: 'advance',
            sceneRef: 'sc-01',
            episodeId: 'ep-01',
            note: '旧案隐情',
          },
        },
      ],
    },
    'arc-emergence-node': {
      actions: [
        {
          type: 'add_beat',
          beat: {
            arcKind: 'line',
            arcRef: 'line-main',
            action: 'advance',
            episodeId: 'ep-01',
            episodeIndex: 1,
            note: '旧案线索',
          },
        },
      ],
    },
    'story-sync-agent': { summary: '结盟', patches: [] },
  };
  return jsonResp(
    byNode[nodeId] ?? {
      storyTime: 10,
      title: '桥边',
      subjects: [],
      patches: [
        { subjectId: 'c-hero', path: '/location', op: 'replace', value: '石桥', summary: '到石桥' },
      ],
    },
  );
}

async function runModeForParity(mode: 'full_5axis' | 'compact_budgeted') {
  __clearGatewayServicesForTest();
  const projectPath = createTempProjectDir();
  const sessionId = `sess-${mode}`;
  let invSeq = 0;
  installGatewayServices({
    gatewayMode: 'enforce',
    durableMode: 'record',
    beginInvocation: () => ({ status: 'started', invocationId: `inv-${mode}-${++invSeq}` }),
    recordEffectIntent: () => undefined,
    settleEffect: () => undefined,
    readInvocation: ({ invocationId }) => ({ invocationId, state: 'confirmed' }) as never,
  });

  const okMeta = { output: 'ok', metadata: { ok: true, applied: true } };
  const relApplySpy = mockTool('relationship_graph_apply', () => okMeta);
  const promiseSpy = mockTool('promise_ledger_update', () => okMeta);
  const arcSpy = mockTool('arc_ledger_update', () => okMeta);
  const summarySpy = mockTool('materialize_chapter_summary', () => ({
    output: 'ok',
    metadata: { ok: true, tokenEstimate: 120, truncated: false, checkpointCount: 1 },
  }));
  const mentionSpy = mockTool('record_episode_mentions', () => ({
    output: 'ok',
    metadata: { ok: true, rowCount: 2, signals: [], synopsis: 'applied' },
  }));
  const feedbackWrittenKeys: string[] = [];
  mockTool('feedback_ledger_write', (p) => {
    if (typeof p.artifactKey === 'string') feedbackWrittenKeys.push(p.artifactKey);
    return { output: 'ok', metadata: { ok: true } };
  });
  for (const id of [
    'query_world_slice',
    'query_promises',
    'query_arc',
    'query_mentions',
    'feedback_ledger_read',
  ]) {
    mockTool(id, () => ({
      output: '[]',
      metadata: { ok: true, patches: [], promises: [], beats: [], rows: [], records: [] },
    }));
  }

  const proseEvolutionSpy = vi.fn(async () => ({ outcomes: [] }));
  registerPostWriteSelfEvolutionCallback(proseEvolutionSpy);
  const publishWorldGeneration = vi.fn(async () => ({ published: true, generation: 1 }));
  const reconcileUndercurrentManifestation = vi.fn(async () => ({
    manifestedPatchCount: 1,
    manifestedRippleCount: 0,
    manifestedStepCount: 0,
  }));
  const scheduleWorldSimTick = vi.fn(async () => {});
  let llmCalls = 0;
  const generate = vi.fn(async (_m: unknown, sys: string) => {
    llmCalls += 1;
    return buildModeMockResponse(mode, sys);
  });

  const run = makeBaseRun(projectPath, `run-${mode}`);
  const nodes = buildExtractionSegment({
    llmDeps: { generate: generate as never },
    writeWorldEvents: vi.fn(async () => {}),
    publishWorldGeneration,
    projectPath,
    sessionId,
    reconcileUndercurrentManifestation,
    scheduleWorldSimTick,
    postWriteMode: mode,
  });

  await runWithNativeChapterOperation(makeNativeOp(projectPath, sessionId), async () => {
    for (const def of nodes) {
      await runWithChainNodeScope(
        {
          projectPath,
          parentSessionId: sessionId,
          effectSessionId: sessionId,
          chainNodeId: def.id,
        },
        false,
        async () => {
          const res = await def.node.run({ run });
          run.artifacts[res.stateKey] = res.artifact;
        },
      );
    }
  });

  const updatedRules = JSON.parse(
    readFileSync(path.join(projectPath, 'settings', 'writing-rules.json'), 'utf-8'),
  ) as { conditionalFeedbackRules: Array<{ enabled: boolean }> };
  return {
    run,
    llmCalls,
    publishWorldGeneration,
    relApplySpy,
    reconcileUndercurrentManifestation,
    scheduleWorldSimTick,
    promiseSpy,
    arcSpy,
    summarySpy,
    mentionSpy,
    feedbackWrittenKeys,
    proseEvolutionSpy,
    ttlDisabledOnDisk: updatedRules.conditionalFeedbackRules[0]?.enabled === false,
  };
}

describe('Post-Write Persistence Parity Architecture Guard', () => {
  it('STATIC GUARD: both modes cover 100% of CANONICAL_POST_WRITE_PERSISTENCE_TARGETS and forward identical callbacks', () => {
    const canonical = [...CANONICAL_POST_WRITE_PERSISTENCE_TARGETS].sort();
    expect(Object.keys(FULL_5AXIS_POST_WRITE_COVERAGE).sort()).toEqual(canonical);
    expect(Object.keys(COMPACT_BUDGETED_POST_WRITE_COVERAGE).sort()).toEqual(canonical);
    for (const t of CANONICAL_POST_WRITE_PERSISTENCE_TARGETS) {
      expect(FULL_5AXIS_POST_WRITE_COVERAGE[t].nodeId).toBeTruthy();
      expect(COMPACT_BUDGETED_POST_WRITE_COVERAGE[t].nodeId).toBeTruthy();
    }
    const src = readFileSync(path.resolve(process.cwd(), 'src/nodes/chapter-chain.ts'), 'utf-8');
    const segIdx = src.indexOf('export function buildExtractionSegment');
    const compactBranch = src.slice(segIdx, src.indexOf('const streamWrap', segIdx));
    expect(compactBranch).toContain('buildCompactPostWriteNodes');
    for (const key of EXTRACTION_SEGMENT_SHARED_CALLBACK_KEYS) {
      expect(compactBranch).toContain(`deps.${key}`);
    }
  });

  it('CALL-BOUNDARY GUARD: resolveChapterChainPostWriteMode follows strict precedence and defaults to full_5axis', () => {
    delete process.env.CLOSURE_CHAPTER_CHAIN_COMPACT;
    expect(resolveChapterChainPostWriteMode()).toBe('full_5axis');
    process.env.CLOSURE_CHAPTER_CHAIN_COMPACT = '1';
    expect(resolveChapterChainPostWriteMode()).toBe('compact_budgeted');
    expect(
      resolveChapterChainPostWriteMode({ postWriteMode: 'full_5axis', compactMode: true }),
    ).toBe('full_5axis');
    expect(resolveChapterChainPostWriteMode({ compactMode: false })).toBe('full_5axis');
  });

  it('DYNAMIC PARITY GUARD: full_5axis and compact_budgeted persist all core targets identically with compact <= 2 LLM calls', async () => {
    const full = await runModeForParity('full_5axis');
    const compact = await runModeForParity('compact_budgeted');
    expect(compact.llmCalls).toBeLessThanOrEqual(2);
    expect(full.llmCalls).toBeGreaterThan(2);

    for (const r of [full, compact]) {
      expect(r.publishWorldGeneration).toHaveBeenCalledTimes(1);
      expect(r.relApplySpy).toHaveBeenCalledTimes(1);
      const relActs = (r.relApplySpy.mock.calls[0]?.[0] as { actions: Array<{ edgeId?: string }> })
        .actions;
      expect(relActs.some((a) => a.edgeId === 'edge-open')).toBe(true);
      expect(relActs.some((a) => a.edgeId === 'edge-locked')).toBe(false);
      expect(r.reconcileUndercurrentManifestation).toHaveBeenCalledTimes(1);
      expect(r.scheduleWorldSimTick).toHaveBeenCalledTimes(1);
      expect(r.run.artifacts['emotion_verify_result']).toBeDefined();
      expect(r.promiseSpy).toHaveBeenCalledTimes(1);
      const pActs = (r.promiseSpy.mock.calls[0]?.[0] as { actions: unknown[] }).actions;
      expect(pActs.every((a) => promiseActionSchema.safeParse(a).success)).toBe(true);
      expect(r.arcSpy).toHaveBeenCalledTimes(1);
      expect((r.run.artifacts['arc_emergence'] as { beats: unknown[] }).beats.length).toBe(1);
      expect(r.summarySpy).toHaveBeenCalledTimes(1);
      expect((r.run.artifacts['chapter_summary_result'] as { ok: boolean }).ok).toBe(true);
      expect((r.run.artifacts['storytime_drift'] as { checked: boolean }).checked).toBe(true);
      expect(r.mentionSpy).toHaveBeenCalledTimes(1);
      expect((r.run.artifacts['mention_signals'] as { ok: boolean }).ok).toBe(true);
      expect(r.run.artifacts['story.sync']).toBeDefined();
      expect(r.feedbackWrittenKeys).toEqual(
        expect.arrayContaining([
          'review.latest',
          'emotion_verify_result',
          'completeness_verify_result',
        ]),
      );
      expect(r.run.artifacts['feedback_ledger']).toBeDefined();
      expect(r.proseEvolutionSpy).toHaveBeenCalledTimes(1);
      expect(r.run.artifacts['conditional_feedback_ttl_settle']).toBeDefined();
      expect(r.ttlDisabledOnDisk).toBe(true);
    }
  });

  it('N3-A GUARD: compact_budgeted skips arc_ledger_update when arcDeltas is missing_stale', async () => {
    const arcSpy = mockTool('arc_ledger_update', () => ({
      output: 'ok',
      metadata: { applied: true },
    }));
    const pipe = await runCompactPostWritePipeline({
      chapterId: 'ch-stale',
      chapterText: '正文内容',
      llmDeps: {
        generate: (async () =>
          jsonResp({
            storyTime: 1,
            title: '漏弧块',
            synopsis: '摘要',
            worldPatches: [],
            foreshadowDeltas: [],
            timelineEvents: [],
            emotionDelta: null,
            end: true,
          })) as never,
      },
      budgetPolicy: { mode: 'auto-with-budget', maxLlmCallsPerChapter: 1 },
    });
    expect(pipe.staleBlocks).toContain('arcDeltas');
    const [, settleDef] = buildCompactPostWriteNodes({});
    const run = makeBaseRun(createTempProjectDir(), 'run-stale-arc');
    run.artifacts['compact_post_write_raw'] = pipe;
    await settleDef!.node.run({ run });
    expect(arcSpy).not.toHaveBeenCalled();
    expect((run.artifacts['arc_emergence'] as { skipped?: string }).skipped).toBe(
      'arcDeltas missing_stale',
    );
  });
});
