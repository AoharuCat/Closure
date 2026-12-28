import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EmotionCurve, WorldPatch } from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import {
  createEmotionVerifyNode,
  EMOTION_VERIFY_RESULT_KEY,
} from '../src/nodes/emotion-verify-node';
import {
  createMentionLedgerNode,
  MENTION_SIGNALS_NODE_KEY,
} from '../src/nodes/mention-ledger-node';
import {
  registerReExtractChapterHostBridge,
  runWithReExtractChapterScope,
} from '../src/nodes/reExtractChapterScope';
import { createSession, deleteSession } from '../src/agent/session';
import { reExtractChapterImpl } from '../src/runtime/workflow/reExtractChapterRuntime';
import { executeChapterWorkflow } from '../src/tool/write-chapter';
import { registry } from '../src/tool/registry';
import type { ToolContext, ToolDefinition } from '../src/types';

function makeEmotionCurve(): EmotionCurve {
  return {
    unit: 'scene',
    points: [
      {
        refId: 'scene-1',
        sceneMood: '压抑',
        sceneVad: { v: -0.6, a: 0.3, d: -0.4 },
        characters: [{ characterId: 'char-a', emotion: '紧张', vad: { v: -0.4, a: 0.7, d: -0.2 } }],
      },
      {
        refId: 'scene-2',
        sceneMood: '缓和',
        sceneVad: { v: 0.5, a: 0.7, d: 0.4 },
        characters: [{ characterId: 'char-a', emotion: '释然', vad: { v: 0.6, a: 0.8, d: 0.5 } }],
      },
    ],
    emotional_promises: [],
    catharsis_points: [],
  };
}

function makeRun(
  artifacts: Record<string, unknown>,
  projectPath = '/tmp/proj-reextract',
): RunSnapshot {
  return {
    runId: 'run-reextract-1',
    projectPath,
    status: 'running',
    currentNodeId: null,
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

describe('reExtractChapter scope: emotion-verify DTW & mention-ledger', () => {
  const prevMentionTool = registry.get('record_episode_mentions');
  afterEach(() => {
    if (prevMentionTool) registry.register(prevMentionTool);
  });

  it('computes real DTW from in-chain world_state.events inside reExtractChapterScope without NativeChapterOperation', async () => {
    const node = createEmotionVerifyNode();
    const run = makeRun({
      chapter_brief_input: { episodeId: 'ep1' },
      emotion_curve: makeEmotionCurve(),
      'world_state.events': {
        writes: [
          {
            sliceId: 'ep1:1',
            episodeId: 'ep1',
            storyTime: 1,
            patches: [
              {
                subjectId: 'char-a',
                axis: 'emotional',
                path: '/mood',
                op: 'replace',
                value: { mood: 'tense', vad: { v: -0.35, a: 0.65, d: -0.15 } },
              },
            ],
          },
          {
            sliceId: 'ep1:2',
            episodeId: 'ep1',
            storyTime: 2,
            patches: [
              {
                subjectId: 'char-a',
                axis: 'emotional',
                path: '/mood',
                op: 'replace',
                value: { mood: 'relieved', vad: { v: 0.55, a: 0.75, d: 0.45 } },
              },
            ],
          },
        ],
      },
    });

    const result = await runWithReExtractChapterScope(
      {
        projectPath: run.projectPath,
        parentSessionId: 'sess-reextract',
        chapterId: 'ch-001',
        episodeId: 'ep1',
        abort: new AbortController().signal,
      },
      () => node.run({ run, requirement: 'ep1' }),
    );

    expect(result.stateKey).toBe(EMOTION_VERIFY_RESULT_KEY);
    const verify = result.artifact as { chapterDtwDistance?: number; degraded?: boolean };
    expect(typeof verify.chapterDtwDistance).toBe('number');
    expect(Number.isFinite(verify.chapterDtwDistance)).toBe(true);
    expect(verify.degraded).not.toBe(true);
  });

  it('falls back to host loadEpisodeWorldPatches when skipWorldExtraction omitted world_state.events', async () => {
    const node = createEmotionVerifyNode();
    const hostPatches: WorldPatch[] = [
      {
        id: 'p1',
        sliceId: 'ep1:1',
        storyTime: 1,
        source: 'derived',
        subjectId: 'char-a',
        axis: 'emotional',
        path: '/mood',
        op: 'replace',
        value: { mood: 'fear', vad: { v: -0.5, a: 0.8, d: -0.3 } },
      },
      {
        id: 'p2',
        sliceId: 'ep1:2',
        storyTime: 2,
        source: 'derived',
        subjectId: 'char-a',
        axis: 'emotional',
        path: '/mood',
        op: 'replace',
        value: { mood: 'calm', vad: { v: 0.5, a: 0.6, d: 0.4 } },
      },
    ];
    const loadEpisodeWorldPatches = vi.fn(async () => hostPatches);
    const run = makeRun({
      chapter_brief_input: { episodeId: 'ep1' },
      emotion_curve: makeEmotionCurve(),
    });

    const result = await runWithReExtractChapterScope(
      {
        projectPath: run.projectPath,
        parentSessionId: 'sess-reextract',
        chapterId: 'ch-001',
        episodeId: 'ep1',
        abort: new AbortController().signal,
        loadEpisodeWorldPatches,
      },
      () => node.run({ run, requirement: 'ep1' }),
    );

    expect(loadEpisodeWorldPatches).toHaveBeenCalledWith('ep1');
    const verify = result.artifact as { chapterDtwDistance?: number };
    expect(typeof verify.chapterDtwDistance).toBe('number');
  });

  it('persists mention-ledger rows via reExtractChapterScope bridge and stays fail-closed outside scope', async () => {
    const node = createMentionLedgerNode();
    const recordReExtractedMentions = vi.fn(async () => ({
      ok: true,
      rowCount: 2,
      signals: [],
      synopsis: 'no_declaration',
      degradedReasons: [],
      rows: [{ entryId: 'c1', episodeId: 'ep1', presence: 'present' }],
    }));
    const run = makeRun({
      chapter_brief_input: { episodeId: 'ep1' },
      'draft.initial': {
        title: '第一章',
        text: '林澈推开铁门，看见苏岚站在窗边。',
        wordCount: 16,
      },
      scene_graph: {
        nodes: [{ id: 's1', episodeId: 'ep1', assetRefs: ['c1'] }],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 1,
        updatedBy: 'agent',
      },
    });

    const bridgedResult = await runWithReExtractChapterScope(
      {
        projectPath: run.projectPath,
        parentSessionId: 'sess-reextract',
        chapterId: 'ch-001',
        episodeId: 'ep1',
        abort: new AbortController().signal,
        recordReExtractedMentions,
      },
      () => node.run({ run, requirement: 'ep1' }),
    );

    expect(bridgedResult.stateKey).toBe(MENTION_SIGNALS_NODE_KEY);
    expect(bridgedResult.artifact).toMatchObject({ ok: true, episodeId: 'ep1', rowCount: 2 });
    expect(recordReExtractedMentions).toHaveBeenCalledWith(
      expect.objectContaining({
        episodeId: 'ep1',
        draftText: '林澈推开铁门，看见苏岚站在窗边。',
        plannedAssetRefs: ['c1'],
      }),
    );

    // Outside both NativeChapterOperation and ReExtractChapterScope: must fail closed.
    registry.register({
      id: 'record_episode_mentions',
      description: 'stub',
      parameters: {} as ToolDefinition['parameters'],
      execute: vi.fn(async () => ({ title: 'stub', output: 'ok', metadata: { ok: true } })),
    });
    const unbridged = await node.run({ run, requirement: 'ep1' });
    expect(unbridged.artifact).toMatchObject({ ok: false, reason: 'execute_failed' });
  });
});

describe('write_chapter aborted guidance', () => {
  it('returns actionable Chinese checkpoint guidance on aborted chain summary and caught abort', async () => {
    const projectDoc = {
      meta: { id: 'p1', title: 'Test' },
      world_setting: { premise: '雾城暗影世界观' },
      episode_outlines: [{ id: 'ep1', index: 1, title: '第一章' }],
      novel: { chapters: [{ id: 'ch-001', title: '第一章', sort_order: 0, sections: [] }] },
      scene_graph: {
        nodes: [
          {
            id: 's1',
            episodeId: 'ep1',
            title: '开场',
            summary: '主角登场',
            storyTime: 1,
            presentationOrder: { chapter: 1, pos: 0 },
            placement: {
              status: 'scheduled',
              episodeIds: ['ep1'],
              orderInChapter: 0,
              span: 'single',
            },
            role: 'core-anchor',
            lineTags: ['l1'],
          },
        ],
        edges: [],
        lines: [
          {
            id: 'l1',
            name: '主线',
            topology_role: 'converging',
            displacement: 'none',
            visibility: { status: 'open' },
          },
        ],
        art_overrides: [],
        version: 1,
        updatedBy: 'agent',
      },
    };
    const baseCtx = (
      abort: AbortSignal,
      runChapterChain: ReturnType<typeof vi.fn>,
      resumableSnap: boolean,
    ): ToolContext => ({
      projectPath: '/tmp/proj-abort',
      sessionId: 'sess-abort',
      abort,
      nativeTurnReference: { sessionId: 'sess-abort', originalRequestId: 'req-1' },
      manualChapter: {
        author: {
          operation: {
            projectPath: '/tmp/proj-abort',
            sessionId: 'sess-abort',
            originalRequestId: 'req-1',
          },
          packetSha256: 'b'.repeat(64),
        },
        basis: {
          version: 1,
          project: projectDoc,
          style: { state: 'absent' },
          world: { state: 'absent' },
          priorChapters: [],
        },
        validateSource: async () => undefined,
      } as unknown as ToolContext['manualChapter'],
      skillExecutor: {
        prepareChapterOperation: vi.fn(async () => undefined),
        prepareChapterContinuation: vi.fn(async () => undefined),
        observeNativeChapterWorldSource: vi.fn(async () => ({ state: 'absent' as const })),
        runChapterChain,
        resolveNativeReadContext: vi.fn(async () => ({
          status: 'qualified' as const,
          context: {
            version: 1,
            projectPath: '/tmp/proj-abort',
            sessionId: 'sess-abort',
            originalRequestId: 'req-1',
            contextSha256: 'a'.repeat(64),
            target: { episodeId: 'ep1' },
            h: { kind: 'whole-book-author-plan' as const },
            pov: { kind: 'author' as const },
            t: { kind: 'ordinal-bound' as const, ceiling: 1 },
          },
        })),
        getChainSnapshot: vi.fn(() => ({
          runId: 'run-1',
          projectPath: '/tmp/proj-abort',
          status: 'aborted' as const,
          resumable: resumableSnap,
          currentNodeId: 'draft-writer-agent',
          failedNodeId: 'draft-writer-agent',
          completedNodes: ['brief-compiler-node', 'brief-reviewer-agent'],
          pendingNodes: ['draft-writer-agent'],
          artifacts: {},
          review: null,
          archive: null,
          delivery: null,
          feedback: null,
        })),
      } as unknown as ToolContext['skillExecutor'],
    });

    // 1. Returned aborted summary with resumable=true -> actionable Chinese resume guidance
    const resResumable = await executeChapterWorkflow(
      {
        episodeId: 'ep1',
        chapterBrief: { goal: '推进开场冲突' },
        outlineDepth: 'skeleton',
        enforceReadinessValve: false,
      },
      baseCtx(
        new AbortController().signal,
        vi.fn(async () => ({
          status: 'aborted',
          resumable: true,
          completedNodeCount: 2,
          failedNodeId: 'draft-writer-agent',
          partialDraftSaved: true,
          errors: [],
        })),
        true,
      ),
    );
    expect(resResumable.output).toContain('status: aborted');
    expect(resResumable.output).toContain('写章中断——已保存可续跑断点');
    expect(resResumable.output).toContain('继续');
    expect(resResumable.output).toContain('draft-writer-agent');

    // 2. Caught AbortError with non-resumable snapshot -> actionable retry guidance
    const liveAbort = new AbortController();
    const resCaught = await executeChapterWorkflow(
      {
        episodeId: 'ep1',
        chapterBrief: { goal: '推进开场冲突' },
        outlineDepth: 'skeleton',
        enforceReadinessValve: false,
      },
      baseCtx(
        liveAbort.signal,
        vi.fn(async () => {
          liveAbort.abort(new Error('upstream-reset'));
          throw new DOMException('upstream-reset', 'AbortError');
        }),
        false,
      ),
    );
    expect(resCaught.output).toContain('写章已中止——无挂起断点');
    expect(resCaught.output).toContain('write_chapter');
  });

  it('hydrates initialArtifacts[world_state.events] from hostCallbacks.loadEpisodeWorldEvents when skipWorldExtraction=true', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'reextract-events-'));
    const session = createSession({ projectPath: tmpDir, permissionMode: 'execution' });
    const publishedArtifact = {
      writes: [
        {
          sliceId: 'ep1:1',
          episodeId: 'ep1',
          storyTime: 1,
          title: 's1',
          patchCount: 1,
          subjectCount: 1,
          patches: [],
        },
      ],
      totalPatches: 1,
      totalSubjects: 1,
      writeErrors: [],
      backfilledFromPublished: true as const,
    };
    const loadEpisodeWorldEvents = vi.fn(async () => publishedArtifact);
    try {
      mkdirSync(path.join(tmpDir, 'chapters'), { recursive: true });
      writeFileSync(
        path.join(tmpDir, 'project.yaml'),
        [
          'episode_outlines:',
          '  - id: ep1',
          '    index: 0',
          '    title: 第一章',
          'novel:',
          '  chapters:',
          '    - id: ch-001',
          '      title: 第一章',
          '      sort_order: 0',
          '      sections:',
          '        - id: sec-1',
          '          title: 第一节',
          '          sort_order: 0',
          '          content_file: chapters/ch-001.md',
        ].join('\n'),
        'utf8',
      );
      writeFileSync(
        path.join(tmpDir, 'chapters', 'ch-001.md'),
        '---\ntitle: 第一章\n---\n林澈推开铁门，看见窗边的旧信。',
        'utf8',
      );
      registerReExtractChapterHostBridge({
        forProject: () => ({ loadEpisodeWorldEvents }),
      });
      const reExtract = reExtractChapterImpl({
        generateImpl: vi.fn(async () => ({
          content: '{}',
          toolCalls: [],
          finishReason: 'stop' as const,
          usage: { inputTokens: 1, outputTokens: 1 },
        })),
      } as never);
      const res = await reExtract(session.id, {
        chapterId: 'ch-001',
        skipWorldExtraction: true,
      });
      expect(loadEpisodeWorldEvents).toHaveBeenCalledWith('ep1');
      expect(res.stats?.worldWrites).toBe(1);
      expect(res.stats?.worldPatches).toBe(1);
    } finally {
      registerReExtractChapterHostBridge(undefined);
      deleteSession(session.id);
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
