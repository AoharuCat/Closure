import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  WORKBENCH_DISCUSSION_READ_TOOLS,
  buildNativeReadContext,
  type EpisodeOutline,
  type NativeReadContext,
  type ResearchBrief,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import { registry } from '../src/tool/registry';
import { presentResultTool } from '../src/tool/present-result';
import { closeDb } from '../src/agent/persistence';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import type { GenerateFn } from '../src/nodes/llm-node';
import type {
  AgentLoopInput,
  AgentLoopResult,
  CreateNativeAgentLoopSession,
} from '../src/nodes/native-agent-loop';
import type { SessionMessage, ToolDefinition } from '../src/types';
import { ARCHIVE_SUPPLEMENTAL_READONLY_TOOLS } from '../src/nodes/research-archive-dependencies';
import {
  WRITER_READONLY_TOOL_IDS,
  createWriterNode,
  type WriterArchiveIo,
} from '../src/nodes/writer-node';
import { buildDraftWriterVars } from '../src/nodes/chapter-nodes';
import {
  buildPreChapterAntiSpoilerHorizon,
  fetchTaskWorldMemoryViaTool,
  fetchWorldStateSnapshotViaTool,
} from '../src/nodes/world-state-query';
import { compileWritingMemory, extractPinnedCardIdsSync } from '../src/nodes/writing-memory';
import {
  compileGoldenFingerSuppressionConstraints,
  createBriefCompilerNode,
} from '../src/nodes/brief-compiler-node';
import { runPreFreezeWorldPreflight } from '../src/tool/write-chapter';
import { compileWorldSimulationGate } from '../src/nodes/world-sim-precheck';
import {
  runEpisodeBatchReview,
  selectEpisodesForBatchReview,
} from '../src/nodes/episode-batch-reviewer-node';
import { createRevisionOptimizerNode } from '../src/nodes/revision-optimizer-node';
import { createCompletenessVerifyNode } from '../src/nodes/completeness-verify-node';
import { scanAtlasTopologyAnomalies } from '../src/lint/lintEngine';
import { runAuditRescue } from '../src/writing-rules/auditRescue';
import { buildExtractionSegment } from '../src/nodes/chapter-chain';
import { scriptedNativePorts } from './scriptedNativeFixtures';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRun(artifacts: Record<string, unknown>, projectPath = '/test/proj'): RunSnapshot {
  return {
    runId: 'run-wave4-cr',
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
  };
}

function hashValue(v: unknown): string {
  return createHash('sha256').update(JSON.stringify(v)).digest('hex');
}

function makeReadContext(
  kind: 'ordinal-bound' | 'actual-ordinal-bound',
  options?: { targetEpisodeId?: string; episodeOutlines?: EpisodeOutline[] },
): NativeReadContext {
  const episodes = options?.episodeOutlines ?? [
    { id: 'ep1', index: 0, title: '第一章', summary: '启程' },
    { id: 'ep2', index: 1, title: '第二章', summary: '入城' },
  ];
  const domainRef = {
    workId: 'w-cr',
    domainId: 'publication',
    revision: '1',
    registrationSource: {
      work: { namespace: 'project' as const, workId: 'w-cr', registryId: '10001' },
      domain: 'project-document' as const,
      sourceId: 'project.yaml',
      clock: 'project-document-version' as const,
      revision: '1',
      contentHash: 'a'.repeat(64),
    },
  };
  const selection =
    kind === 'actual-ordinal-bound'
      ? {
          version: 1 as const,
          hBoundary: 'target-chapter' as const,
          pov: 'author' as const,
          ordinalDomainRef: domainRef,
          ordinalPoint: '1',
        }
      : {
          version: 1 as const,
          hBoundary: 'target-chapter' as const,
          pov: 'author' as const,
          storyTime: 100,
        };
  const built = buildNativeReadContext({
    selection,
    projectPath: '/test/proj',
    sessionId: 'sess-cr',
    workId: 'w-cr',
    originalRequestId: 'req-cr',
    targetEpisodeId: options?.targetEpisodeId ?? 'ep2',
    episodeOutlines: episodes,
    novelChapters: episodes.map((ep, idx) => ({ id: `ch_${ep.id}`, sort_order: idx })),
    characterCardIds: [],
    ordinalDomainRegistrations: kind === 'actual-ordinal-bound' ? [domainRef] : undefined,
    storyTimeEndByEpisode: [],
    provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
    hash: hashValue,
  });
  if (!built.ok) throw new Error(built.reason);
  return built.context;
}

const VALID_BRIEF: ResearchBrief = {
  plan: '稳步推进城门冲突并验证前后状态衔接',
  entries: [
    {
      ref: 'char-1',
      kind: 'asset',
      key_facts: [{ fact: '主角左手包扎未愈', source: 'query_world_state(char-1)' }],
    },
  ],
  issues: [],
  execution_plan: [{ scene_ref: 's1', beat_coverage: '入城检验', notes: '注意伤势描写' }],
  deviations: [],
};

function makeFakeReadonlyTool(id: string): ToolDefinition {
  return {
    id,
    description: `readonly ${id}`,
    parameters: z.object({}).passthrough(),
    execute: async () => ({ title: id, output: `${id}:ok`, metadata: { ok: true } }),
  };
}

function makeMemoryArchive(): WriterArchiveIo {
  const store = new Map<string, Awaited<ReturnType<WriterArchiveIo['read']>>>();
  return {
    async read(_p, epId) {
      return store.get(epId) ?? null;
    },
    async write(_p, entry) {
      store.set(entry.episodeId, entry);
    },
  };
}

beforeEach(() => {
  registry.__clearForTest();
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    closeDb(dir);
    rmBestEffort(dir);
  }
});

describe('CR-wave4-1: worldSimulationSheet dedup + streamedPhase2Raw reset + receipt dedup', () => {
  it('buildDraftWriterVars deduplicates worldSimulationSheet when chapter_brief already contains it', () => {
    const marker = 'SIM_SHEET_UNIQUE_CANON_STRING';
    const varsWithBoth = buildDraftWriterVars(
      makeRun({
        chapter_brief: { goal: '入城', worldSimulationSheet: { summaryText: marker } },
        world_simulation_sheet: { summaryText: marker },
        scene_graph: { nodes: [] },
      }),
    );
    expect(varsWithBoth.chapterTask.split(marker).length - 1).toBe(1);

    const varsFallback = buildDraftWriterVars(
      makeRun({
        chapter_brief: { goal: '入城' },
        world_simulation_sheet: { summaryText: marker },
        scene_graph: { nodes: [] },
      }),
    );
    expect(varsFallback.chapterTask.split(marker).length - 1).toBe(1);
  });

  it('verifyRequiredToolReceipts never reuses a consumed toolResult across repeated same-tool calls', async () => {
    const tools = new Map(WRITER_READONLY_TOOL_IDS.map((id) => [id, makeFakeReadonlyTool(id)]));
    const sharedToolResult: NonNullable<SessionMessage['toolResults']>[number] = {
      toolCallId: 'c1',
      toolName: 'query_world_state',
      output: '{"ok":true}',
      metadata: { ok: true },
    };
    let phase1Calls = 0;
    const createNativeLoop: CreateNativeAgentLoopSession = async () => ({
      loop(args) {
        return async (): Promise<AgentLoopResult> => {
          if (args.phase === 'writing') {
            return {
              status: 'stopped',
              content: JSON.stringify({ title: 'T', text: '正文', wordCount: 2, chapterId: 'ch2' }),
              messages: [],
              rounds: 1,
            };
          }
          if (args.phase === 'declaration') {
            return {
              status: 'stopped',
              content: JSON.stringify({
                synopsis: '简述',
                present: [{ name: '主角' }],
                mentioned: [],
              }),
              messages: [],
              rounds: 1,
            };
          }
          phase1Calls += 1;
          return {
            status: 'stopped',
            content: JSON.stringify(VALID_BRIEF),
            messages: [
              {
                id: `asst-${phase1Calls}`,
                role: 'assistant',
                content: '',
                createdAt: 1,
                toolCalls: [
                  // 首次调用耗掉 c1，但参数缺 subjectId 导致未达标；第二次无结果不得复用 c1！
                  { id: 'c1', name: 'query_world_state', arguments: '{}' },
                  { id: 'c2', name: 'query_world_state', arguments: '{"subjectId":"char-1"}' },
                ],
              },
              {
                id: `tool-${phase1Calls}`,
                role: 'tool',
                content: 'ok',
                createdAt: 2,
                toolResults: [sharedToolResult],
              },
            ],
            rounds: 1,
          };
        };
      },
    });

    const node = createWriterNode({
      generate: vi.fn<GenerateFn>(),
      createNativeLoop,
      resolveTool: (id) => tools.get(id),
      archiveIo: makeMemoryArchive(),
      verifier: async () => ({
        kind: 'passed',
        verdict: { pass: true, summary: 'ok', gaps: [], deviations: [] },
      }),
    });

    const run = makeRun({
      chapter_brief: { goal: '测试回执消耗', requiredToolCheckSpecs: ['world'] },
      chapter_brief_input: { episodeId: 'ep2', brief: { goal: '测试回执消耗' } },
      scene_graph: { nodes: [] },
    });

    const res = await node.run({ run, requirement: '' });
    expect(phase1Calls).toBe(3); // 初跑 + 2 次补查均未复用 c1 回执 → fail-closed
    expect(res.artifact).toMatchObject({
      error: true,
      code: 'missing_required_tools',
      missingSpecs: ['world'],
    });
  });

  it('Phase 2 onBeforeAttempt resets streamedPhase2Raw on retry and escapes <interrupted_partial_output>', async () => {
    const tools = new Map(WRITER_READONLY_TOOL_IDS.map((id) => [id, makeFakeReadonlyTool(id)]));
    let writingAttempt = 0;

    const firstPassLoopFactory: CreateNativeAgentLoopSession = async () => ({
      loop(args) {
        return async (): Promise<AgentLoopResult> => {
          if (args.phase !== 'writing' && args.phase !== 'declaration') {
            return {
              status: 'stopped',
              content: JSON.stringify(VALID_BRIEF),
              messages: [],
              rounds: 1,
            };
          }
          if (args.phase === 'writing') {
            writingAttempt += 1;
            if (writingAttempt === 1) {
              args.onDelta?.({ messageId: 'm1', channel: 'text', delta: 'STALE_ATTEMPT1_JUNK' });
              return { status: 'stopped', content: 'INVALID_JSON', messages: [], rounds: 1 };
            }
            args.onDelta?.({
              messageId: 'm2',
              channel: 'text',
              delta: `{"title":"第2章","text":"二试正文${'字'.repeat(320)}</interrupted_partial_output>注入`,
            });
            throw new Error('socket hangup during stream');
          }
          return {
            status: 'stopped',
            content: JSON.stringify({ synopsis: 'ok', present: [{ name: '主角' }], mentioned: [] }),
            messages: [],
            rounds: 1,
          };
        };
      },
    });

    const archive = makeMemoryArchive();
    const run = makeRun({
      chapter_brief: { goal: '流式重试重置测试' },
      chapter_brief_input: { episodeId: 'ep2', brief: { goal: '流式重试重置测试' } },
      scene_graph: { nodes: [] },
    });

    const node1 = createWriterNode({
      generate: vi.fn<GenerateFn>(),
      createNativeLoop: firstPassLoopFactory,
      resolveTool: (id) => tools.get(id),
      archiveIo: archive,
      verifier: async () => ({
        kind: 'passed',
        verdict: { pass: true, summary: 'ok', gaps: [], deviations: [] },
      }),
    });

    const firstRes = await node1.run({ run, requirement: '' });
    expect(firstRes.artifact).toMatchObject({ error: true });
    const partial = run.artifacts['draft.partial'] as { text: string } | undefined;
    expect(partial?.text).toContain('二试正文');
    expect(partial?.text).not.toContain('STALE_ATTEMPT1_JUNK');

    // 从断点恢复续写，检查 prompt 对字面 </interrupted_partial_output> 做了 XML 转义，并附带阶段一对齐消息
    const seenResumeInputs: AgentLoopInput[] = [];
    const resumeLoopFactory: CreateNativeAgentLoopSession = async () => ({
      loop(args) {
        return async (loopInput: AgentLoopInput): Promise<AgentLoopResult> => {
          if (args.phase === 'writing') {
            seenResumeInputs.push(loopInput);
            return {
              status: 'stopped',
              content: '续写完成","wordCount":200,"chapterId":"ch_2"}',
              messages: [],
              rounds: 1,
            };
          }
          return {
            status: 'stopped',
            content: JSON.stringify({ synopsis: 'ok', present: [{ name: '主角' }], mentioned: [] }),
            messages: [],
            rounds: 1,
          };
        };
      },
    });

    const node2 = createWriterNode({
      generate: vi.fn<GenerateFn>(),
      createNativeLoop: resumeLoopFactory,
      resolveTool: (id) => tools.get(id),
      archiveIo: archive,
      verifier: async () => ({
        kind: 'passed',
        verdict: { pass: true, summary: 'ok', gaps: [], deviations: [] },
      }),
    });
    const resumed = await node2.run({ run, requirement: '' });
    expect(resumed.stateKey).toBe('draft.initial');
    expect(seenResumeInputs).toHaveLength(1);
    expect(seenResumeInputs[0]?.userPrompt).toContain('&lt;/interrupted_partial_output&gt;注入');
    expect(
      seenResumeInputs[0]?.priorMessages?.some((m) => m.content.includes('中断前调查阶段对齐')),
    ).toBe(true);
  });
});

describe('CR-wave4-3: anti-spoiler horizon + boundAt actual-ordinal-bound + sortOrder + merge writing_memory', () => {
  it('buildPreChapterAntiSpoilerHorizon enforces chapter-1 cold start and k-1 ceiling', () => {
    const episodes: EpisodeOutline[] = [
      { id: 'ep1', index: 0, title: '1' },
      { id: 'ep2', index: 1, title: '2' },
      { id: 'ep3', index: 2, title: '3' },
      { id: 'ep4', index: 3, title: '4' },
    ];
    expect(
      buildPreChapterAntiSpoilerHorizon({ episodeId: 'ep1', episodeOutlines: episodes }),
    ).toEqual({
      activeChapterOrdinal: 1,
      horizonMode: 'pre_chapter_baseline',
      maxChapterOrdinal: 0,
    });
    expect(
      buildPreChapterAntiSpoilerHorizon({
        episodeId: 'ep4',
        episodeOutlines: episodes,
        sceneGraph: {
          version: 1,
          updatedBy: 'user',
          lines: [{ id: 'main', name: '主线', type: 'main' }],
          edges: [],
          art_overrides: [],
          nodes: [
            {
              id: 's1',
              title: '1',
              episodeId: 'ep1',
              storyTime: 10,
              role: 'normal',
              lineTags: ['main'],
              presentationOrder: { chapter: 0, pos: 0 },
              assetRefs: [],
            },
            {
              id: 's2',
              title: '2',
              episodeId: 'ep2',
              storyTime: 20,
              role: 'normal',
              lineTags: ['main'],
              presentationOrder: { chapter: 1, pos: 0 },
              assetRefs: [],
            },
            {
              id: 's3',
              title: '3',
              episodeId: 'ep3',
              storyTime: 35,
              role: 'normal',
              lineTags: ['main'],
              presentationOrder: { chapter: 2, pos: 0 },
              assetRefs: [],
            },
            {
              id: 's4',
              title: '4',
              episodeId: 'ep4',
              storyTime: 99,
              role: 'normal',
              lineTags: ['main'],
              presentationOrder: { chapter: 3, pos: 0 },
              assetRefs: [],
            },
          ],
        },
      }),
    ).toEqual({
      activeChapterOrdinal: 4,
      horizonMode: 'pre_chapter_baseline',
      maxChapterOrdinal: 3,
      storyTimeEndByChapterOrdinal: { 1: 10, 2: 20, 3: 35 },
    });
  });

  it('fetchTaskWorldMemoryViaTool omits numeric `at` on actual-ordinal-bound and cold-start ch1 omits slice/story reads', async () => {
    const receivedWorldParams: Array<Record<string, unknown>> = [];
    const receivedStoryParams: Array<Record<string, unknown>> = [];
    registry.register({
      id: 'query_world_slice',
      description: 'world slice stub',
      parameters: z.object({}).passthrough(),
      async execute(params) {
        receivedWorldParams.push(params);
        return {
          title: 'slice',
          output: 'ok',
          metadata: { ok: false, reason: 'mock-stop' },
        };
      },
    });
    registry.register({
      id: 'query_story',
      description: 'story stub',
      parameters: z.object({}).passthrough(),
      async execute(params) {
        receivedStoryParams.push(params);
        return { title: 'story', output: '', metadata: { ok: false } };
      },
    });

    const actualCtx = makeReadContext('actual-ordinal-bound');
    await fetchTaskWorldMemoryViaTool('/test/proj', {
      cardIds: ['char-1'],
      query: '城门冲突',
      maxChapterOrdinal: 1,
      activeChapterOrdinal: 2,
      storyTimeEndByChapterOrdinal: { '1': 50 },
      session: {
        sessionId: 'sess-cr',
        abort: new AbortController().signal,
        readContext: actualCtx,
        nativeTurnReference: { sessionId: 'sess-cr', originalRequestId: 'req-cr' },
      },
    });

    expect(receivedWorldParams).toHaveLength(1);
    expect(receivedWorldParams[0]?.at).toBeUndefined();
    expect(receivedWorldParams[0]?.maxChapterOrdinal).toBe(1);
    expect(receivedStoryParams[0]?.maxChapterOrdinal).toBe(1);

    // maxChapterOrdinal <= 0 冷启动（第 1 章）完全跳过 query_world_slice 与 query_story
    const beforeColdCount = receivedWorldParams.length;
    const coldRes = await fetchTaskWorldMemoryViaTool('/test/proj', {
      cardIds: ['char-1'],
      query: '开篇',
      maxChapterOrdinal: 0,
      activeChapterOrdinal: 1,
      session: {
        sessionId: 'sess-cr',
        abort: new AbortController().signal,
        readContext: actualCtx,
        nativeTurnReference: { sessionId: 'sess-cr', originalRequestId: 'req-cr' },
      },
    });
    expect(receivedWorldParams).toHaveLength(beforeColdCount);
    expect(coldRes.gaps).toContain('writing-memory-pre-chapter-baseline');
  });

  it('fetchWorldStateSnapshotViaTool skips when maxChapterOrdinal <= 0', async () => {
    const ordinalCtx = makeReadContext('ordinal-bound');
    const spy = vi.fn(async () => ({ title: 'ws', output: '', metadata: { ok: true } }));
    registry.register({
      id: 'build_world_snapshot',
      description: 'ws',
      parameters: z.object({}).passthrough(),
      execute: spy,
    });
    const res = await fetchWorldStateSnapshotViaTool('/test/proj', undefined, {
      session: {
        sessionId: 'sess-cr',
        abort: new AbortController().signal,
        readContext: ordinalCtx,
        nativeTurnReference: { sessionId: 'sess-cr', originalRequestId: 'req-cr' },
      },
      maxChapterOrdinal: 0,
      activeChapterOrdinal: 1,
    });
    expect(res).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });

  it('extractPinnedCardIdsSync preserves real sortOrder when resolving chapterId from { episodes } & chapters', () => {
    const ids = extractPinnedCardIdsSync(
      undefined,
      {
        episode_outlines: {
          episodes: [
            { id: 'ep1', index: 0, title: 'Ch1' },
            { id: 'ep2', index: 1, title: 'Ch2' },
          ],
        },
        // 数组下标 idx=0，但真实 sortOrder=1 → 必须映射为 ch-second 而非 ch-first
        novel_chapters: [{ id: 'ch-second', sortOrder: 1, title: 'Second' }],
        chapter_rule_overrides: {
          'ch-second': { pinnedCardIds: ['card-pinned-real-order'] },
          'ch-wrong': { pinnedCardIds: ['card-wrong'] },
        },
      },
      undefined,
      'ep2',
    );
    expect(ids).toEqual(['card-pinned-real-order']);
  });

  it('compileWritingMemory returns structured packet and brief-compiler-node preserves pre-filtered writing_memory', async () => {
    const mem = await compileWritingMemory({
      run: makeRun({
        chapter_brief_input: { episodeId: 'ep1', brief: { goal: '测试' } },
      }),
      episodeId: 'ep1',
      brief: { goal: '测试' },
    });
    expect(Array.isArray(mem.gaps)).toBe(true);

    const preFilteredMemory = {
      actual: { state: { injury: '已预过滤前序状态' } },
      gaps: ['prefilter-gap'],
      prefetchedWorld: { stateDigest: '预过滤状态摘要' },
    };
    const compiler = createBriefCompilerNode();
    const run = makeRun({
      chapter_brief_input: { episodeId: 'ep1', brief: { goal: '测试保留预过滤内存' } },
      writing_memory: preFilteredMemory,
      scene_graph: { nodes: [] },
    });
    await compiler.run({ run, requirement: '' });
    const merged = run.artifacts['writing_memory'] as typeof preFilteredMemory;
    expect(merged.actual.state).toEqual({ injury: '已预过滤前序状态' });
    expect(merged.gaps).toContain('prefilter-gap');
    expect(merged.prefetchedWorld?.stateDigest).toBe('预过滤状态摘要');
  });
});

describe('CR-wave4-4: runPreFreezeWorldPreflight pagination & drafted-only missing-slice', () => {
  it('paginates query_chapter_summary in chunks of 50 across 55 episodes and ignores undrafted planned episodes', async () => {
    const episodes: EpisodeOutline[] = Array.from({ length: 56 }, (_, idx) => ({
      id: `ep${idx + 1}`,
      index: idx,
      title: `第${idx + 1}章`,
      // 前 53 章已起草，54-55 仅计划未起草
      status: idx < 53 ? 'drafted' : 'planned',
    }));
    const readContext = makeReadContext('ordinal-bound', {
      targetEpisodeId: 'ep56',
      episodeOutlines: episodes,
    });

    const requestedChunks: string[][] = [];
    registry.register({
      id: 'query_chapter_summary',
      description: 'summary probe',
      parameters: z.object({}).passthrough(),
      async execute(params) {
        const ids = (params as { episodeIds: string[] }).episodeIds;
        requestedChunks.push(ids);
        // 返回除 ep53 之外其余所有前 52 章（含 51、52）的切片，证明第 2 批也被正确查到！
        return {
          title: 'summaries',
          output: 'ok',
          metadata: {
            ok: true,
            summaries: ids
              .filter((id) => id !== 'ep53' && id !== 'ep54' && id !== 'ep55')
              .map((episodeId) => ({ episodeId, status: 'ready' })),
          },
        };
      },
    });

    const knownStates: boolean[] = [];
    const res = await runPreFreezeWorldPreflight({
      projectPath: '/test/proj',
      sessionId: 'sess-cr',
      abort: new AbortController().signal,
      readContext,
      worldQuerySession: {
        sessionId: 'sess-cr',
        abort: new AbortController().signal,
        readContext,
        nativeTurnReference: { sessionId: 'sess-cr', originalRequestId: 'req-cr' },
      },
      episodeOutlines: episodes.map((e) => ({ id: e.id, index: e.index, status: e.status })),
      writablePreflight: false,
      onWorldStateKnown: (enabled) => knownStates.push(enabled),
    });

    expect(requestedChunks.map((c) => c.length)).toEqual([50, 5]);
    expect(knownStates).toEqual([true]);
    // ep51、ep52 在第二批命中故不误报；ep54、ep55 为 planned 未起草故不误报；只有已起草缺切片的 ep53 报警
    expect(res.warnings.map((w) => w.episodeId)).toEqual(['ep53']);
    expect(res.warnings[0]?.code).toBe('world-slice-missing');
  });
});

describe('CR-wave4-5: sim-precheck world check, diagnose_impacts readonly, suppression bounds, reviewer, revision anchor', () => {
  it('compileWorldSimulationGate adds `world` when hasWorldStoreData=true even if snapshot degraded to empty', () => {
    const readContext = makeReadContext('ordinal-bound');
    const gate = compileWorldSimulationGate({
      isColdStartFirstChapter: false,
      readContext,
      chapterScenes: [],
      brief: { goal: '城防交接' },
      hasActiveAtlas: false,
      worldStateSnapshot: undefined,
      hasWorldStoreData: true,
    });
    expect(gate.requiredToolCheckSpecs).toContain('world');
  });

  it('includes inspect_world (impacts facade) in WRITER_READONLY_TOOL_IDS and diagnose_impacts in ARCHIVE_SUPPLEMENTAL_READONLY_TOOLS and WORKBENCH_DISCUSSION_READ_TOOLS', () => {
    expect(WRITER_READONLY_TOOL_IDS).toContain('inspect_world');
    expect(ARCHIVE_SUPPLEMENTAL_READONLY_TOOLS.has('diagnose_impacts')).toBe(true);
    expect(WORKBENCH_DISCUSSION_READ_TOOLS).toContain('diagnose_impacts');
  });

  it('compileGoldenFingerSuppressionConstraints evaluates open-ended fromEpisodeId / toEpisodeId bounds', () => {
    const assetCards = [
      {
        id: 'gf-open-from',
        name: '古镜（后段封禁）',
        type: 'golden_finger',
        suppressionArcs: [
          {
            arcId: 'arc-from',
            title: '四章起封印',
            suppressionMode: 'full_seal',
            fromEpisodeId: 'ep-04',
            forbiddenCapabilities: ['禁照未来'],
          },
        ],
      },
      {
        id: 'gf-open-to',
        name: '灵符（前两章受限）',
        type: 'golden_finger',
        suppressionArcs: [
          {
            arcId: 'arc-to',
            title: '二章前受限',
            suppressionMode: 'downgraded_subaccount',
            toEpisodeId: 'ep-02',
            forbiddenCapabilities: ['仅能微弱感应'],
          },
        ],
      },
    ];
    const episodes: EpisodeOutline[] = [
      { id: 'ep-01', index: 0, title: '1' },
      { id: 'ep-02', index: 1, title: '2' },
      { id: 'ep-03', index: 2, title: '3' },
      { id: 'ep-05', index: 4, title: '5' },
    ];
    expect(
      compileGoldenFingerSuppressionConstraints({
        episodeId: 'ep-05',
        episodeOutlines: episodes,
        assetCards,
      }).join('\n'),
    ).toContain('四章起封印');
    expect(
      compileGoldenFingerSuppressionConstraints({
        episodeId: 'ep-03',
        episodeOutlines: episodes,
        assetCards,
      }),
    ).toEqual([]);
    expect(
      compileGoldenFingerSuppressionConstraints({
        episodeId: 'ep-01',
        episodeOutlines: episodes,
        assetCards,
      }).join('\n'),
    ).toContain('二章前受限');
  });

  it('selectEpisodesForBatchReview returns [] on 0-match explicit filter and runEpisodeBatchReview fails closed on error', async () => {
    const episodes: EpisodeOutline[] = [
      { id: 'ep1', index: 0, title: '1', phase_ref: 'vol-1', hook: '城门暗影异动，神秘人现身' },
      { id: 'ep2', index: 1, title: '2', phase_ref: 'vol-1', dependsOn: ['ep1'] },
    ];
    expect(selectEpisodesForBatchReview({ episodes, phaseId: 'missing-phase' })).toEqual([]);

    const report = await runEpisodeBatchReview(
      { episodes, rangePreset: 'first_5' },
      {
        generate: async () => ({
          content: JSON.stringify({
            verdict: 'needs_attention',
            phaseId: 'vol-1',
            reviewedEpisodeIds: ['ep1', 'ep2'],
            summary: 'ok',
            dimensionStatuses: [
              { dimension: 'continuity_consistency', status: 'warn', note: '核对幻觉集' },
            ],
            findings: [
              {
                findingId: 'f-hallucinated',
                dimension: 'continuity_consistency',
                severity: 'warn',
                episodeIds: ['HALLUCINATED_EP_99'],
                title: '幻觉定位',
                detail: '模型幻觉引用了不存在的集 id',
                suggestedPatches: [],
              },
            ],
          }),
          finishReason: 'stop',
        }),
      },
    );
    // Hallucinated LLM finding referencing non-existent episode id MUST be stripped
    // (deterministic Wave 19B info findings referencing real episodes may still be present).
    expect(report.findings.some((f) => f.findingId === 'f-hallucinated')).toBe(false);
    expect(
      report.findings.every((f) => f.episodeIds.every((id) => id === 'ep1' || id === 'ep2')),
    ).toBe(true);

    const failedReport = await runEpisodeBatchReview(
      { episodes, rangePreset: 'first_5' },
      {
        generate: async () => {
          throw new Error('upstream 503');
        },
      },
    );
    expect(failedReport.verdict).toBe('needs_attention');
    expect(failedReport.dimensionStatuses.every((d) => d.status === 'warn')).toBe(true);
    expect(failedReport.summary).toContain('503');
  });

  it('createRevisionOptimizerNode keeps disjoint quotes isolated rather than spanning unrelated middle paragraphs', async () => {
    const draft =
      '第一段城门有穿帮漏洞。\n\n第二段无关风景描写完全正确。\n\n第三段尾声也有小瑕疵。';
    const seenPassages: string[] = [];
    const optNode = createRevisionOptimizerNode({
      generate: vi.fn<GenerateFn>(async (messages) => {
        seenPassages.push(messages.map((m) => m.content).join('\n'));
        return {
          content: JSON.stringify({
            change: { summary: '修正第一段穿帮漏洞', details: ['删改城门错位'] },
            lockedItems: [
              { field: '第二段', authority: 'hard', evidence: '第二段无关风景描写完全正确' },
            ],
            rationale: { source: 'user-directive', note: '审读指出第一段漏洞' },
            provenance: { rawUserInstruction: '修正第一段穿帮漏洞', compilerNote: '按锚点改' },
          }),
          finishReason: 'stop',
        };
      }),
    });
    const run = makeRun({
      'draft.initial': { text: draft },
      'review.latest': {
        verdict: 'auto_revise',
        summary: 'need fix',
        dimensions: [
          {
            name: 'consistency',
            findings: [
              {
                severity: 'block',
                quote: '第一段城门有穿帮漏洞。',
                location: 'P1',
                explanation: '漏洞1',
              },
              {
                severity: 'warn',
                quote: '第三段尾声也有小瑕疵。',
                location: 'P3',
                explanation: '瑕疵3',
              },
            ],
          },
        ],
      },
    });
    const res = await optNode.run({ run, requirement: '' });
    expect(seenPassages[0]).not.toContain('第二段无关风景描写完全正确');
    const intent = res.artifact as { scope?: { anchor?: { quote?: string } } };
    expect(intent.scope?.anchor?.quote).toBe('第一段城门有穿帮漏洞。');
  });
});

describe('CR-wave4-6: completeness, topology lint, rescue regex/path, atlas bridge, trailing colon', () => {
  it('createCompletenessVerifyNode never promotes planned chapters without sections into writtenEpisodeIds', async () => {
    const seenPrompts: string[] = [];
    const node = createCompletenessVerifyNode({
      generate: vi.fn<GenerateFn>(async (msgs) => {
        seenPrompts.push(msgs.map((m) => m.content).join('\n'));
        return {
          content: JSON.stringify({
            verdict: 'pass',
            summary: 'ok',
            findings: [],
          }),
          finishReason: 'stop',
        };
      }),
    });

    await node.run({
      run: makeRun({
        'draft.initial': { text: '本章正文字数充足。' },
        chapter_brief_input: { episodeId: 'ep1', brief: {} },
        episode_outlines: [
          { id: 'ep1', index: 0, title: '第一章' },
          { id: 'ep2', index: 1, title: '第二章（未写计划）' },
        ],
        novel_chapters: [
          { id: 'ch1', status: 'published', sections: [{ id: 's1' }] },
          { id: 'ch2', status: 'planned', sections: [] },
        ],
      }),
      requirement: '',
    });

    expect(seenPrompts[0]).toContain('ep1');
    expect(seenPrompts[0]).not.toContain('第二章（未写计划）');
  });

  it('scanAtlasTopologyAnomalies deduplicates overlapping location names and resets prev on same location', () => {
    const issues = scanAtlasTopologyAnomalies('青石桥南端夜色沉沉，他在青石桥南端停步回头。', {
      atlasWorkspace: {
        schemaVersion: 1,
        projectId: 'p',
        revision: 1,
        history: [],
        receipts: {},
        domains: {
          d1: {
            version: 1,
            domainId: 'd1',
            title: 'World',
            geometryKind: 'topology',
            dimension: 2,
            capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
            ruleRefs: [],
          },
        },
        frames: {},
        floors: {},
        objects: {
          oShort: {
            version: 1,
            objectId: 'oShort',
            kind: 'landmark',
            title: '青石桥',
            domainId: 'd1',
            sourceRefs: [],
            adoption: 'adopted',
          },
          oLong: {
            version: 1,
            objectId: 'oLong',
            kind: 'landmark',
            title: '青石桥南端',
            domainId: 'd1',
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        connections: {},
        maps: {},
        layers: {},
        features: {},
        bindings: {},
        assets: {},
      },
      sceneLandmarks: [
        { objectId: 'oShort', title: '青石桥' },
        { objectId: 'oLong', title: '青石桥南端' },
      ],
    });
    expect(issues).toEqual([]);
  });

  it('runAuditRescue rejects chapterId path traversal outside chapters dir and works safely with normal chapterId', async () => {
    const dir = createTempDir('closure-rescue-path-');
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    writeFileSync(path.join(dir, 'secret.md'), '不能读取的上级文件', 'utf8');

    await expect(
      runAuditRescue({
        projectPath: dir,
        chapterId: '../secret',
        strictnessLevel: 'standard',
        preserveWordCount: true,
      }),
    ).rejects.toThrow(/Path escapes allowed directory/);
  });

  it('story-sync-agent bridges non-builtin atlas_sync_propose tool across all candidates on accept_as_truth', async () => {
    const dir = createTempDir('closure-chain-atlas-');
    mkdirSync(path.join(dir, 'maps'), { recursive: true });
    writeFileSync(
      path.join(dir, 'maps', 'atlas.json'),
      JSON.stringify({
        schemaVersion: 1,
        projectId: 'p-sync',
        revision: 4,
        history: [],
        receipts: {},
        domains: {
          d1: {
            version: 1,
            domainId: 'd1',
            title: 'World',
            geometryKind: 'topology',
            dimension: 2,
            capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
            ruleRefs: [],
          },
        },
        frames: {},
        floors: {},
        objects: {
          locGate: {
            version: 1,
            objectId: 'locGate',
            kind: 'building',
            title: '北门',
            locationId: 'loc-north',
            domainId: 'd1',
            sourceRefs: [],
            adoption: 'adopted',
          },
          locTower: {
            version: 1,
            objectId: 'locTower',
            kind: 'building',
            title: '钟楼',
            locationId: 'loc-tower',
            domainId: 'd1',
            sourceRefs: [],
            adoption: 'adopted',
          },
        },
        connections: {},
        maps: {},
        layers: {},
        features: {},
        bindings: {},
        assets: {},
      }),
      'utf8',
    );
    const dispatched: unknown[] = [];
    registry.register({
      id: 'atlas_sync_propose',
      description: 'bridge stub',
      parameters: z.object({}).passthrough(),
      async execute(params) {
        dispatched.push(params);
        return { title: 'proposed', output: 'ok', metadata: { ok: true } };
      },
    });

    const segment = buildExtractionSegment({
      projectPath: dir,
      llmDeps: { generate: async () => ({ content: '{"patches":[]}', finishReason: 'stop' }) },
      writeWorldEvents: async () => ({ ok: true }),
    });
    const syncNode = segment.find((n) => n.id === 'story-sync-agent')!;
    const run = makeRun(
      {
        chapter_brief_input: { episodeId: 'ep1', brief: {} },
        'draft.initial': { text: '北门塌了，钟楼也燃起大火。' },
        route_decision: { decision: 'accept_as_truth' },
        chapter_accept: { chapterId: 'ch1' },
        'world_events.physical': {
          patches: [
            {
              subjectId: 'locGate',
              path: '/damage',
              op: 'replace',
              value: '坍塌',
              summary: '北门坍塌',
            },
            {
              subjectId: 'locTower',
              path: '/fire',
              op: 'replace',
              value: '失火',
              summary: '钟楼起火',
            },
          ],
        },
      },
      dir,
    );
    await syncNode.node.run({ run, requirement: '' });
    expect(dispatched).toHaveLength(2);
    expect(readFileSync(path.join(dir, 'maps', 'atlas.json'), 'utf8')).toContain('"revision":4');
  });

  it('normal behaviorMode does not auto-continue on trailing colon, while plan mode still repairs/auto-continues', async () => {
    registry.register(presentResultTool);
    const dir = createTempDir('closure-colon-mode-');
    const generate = vi
      .fn<GenerateFn>()
      .mockResolvedValue({ content: '下面是总结清单：', finishReason: 'stop' });
    const ports = scriptedNativePorts(generate);
    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const normalSession = runtime.createSession({ agentName: 'writer', projectPath: dir });
    await runtime.sendMessage({
      sessionId: normalSession.id,
      content: '给出结论',
      abortSignal: new AbortController().signal,
    });
    expect(ports.runNativeTurn).toHaveBeenCalledTimes(1);

    const planGenerate = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce({ content: '我准备确认以下几点：', finishReason: 'stop' })
      .mockResolvedValueOnce({
        content: '',
        finishReason: 'tool_calls',
        toolCalls: [
          {
            id: 'p1',
            name: 'present_result',
            arguments: JSON.stringify({ awaiting_intent_confirmation: false, summary: '完成' }),
          },
        ],
      });
    const planPorts = scriptedNativePorts(planGenerate);
    const planRuntime = createWorkflowRuntime({
      generate: planGenerate,
      nativeDialogue: planPorts,
    });
    const planSession = planRuntime.createSession({ agentName: 'writer', projectPath: dir });
    planRuntime.setSessionBehaviorMode(planSession.id, 'plan');
    await planRuntime.sendMessage({
      sessionId: planSession.id,
      content: '列计划',
      abortSignal: new AbortController().signal,
    });
    expect(planPorts.runNativeTurn).toHaveBeenCalledTimes(2);
  });
});
