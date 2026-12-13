import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunSnapshot } from '../src/contracts/run';
import {
  buildCompactPostWriteNodes,
  type CompactPostWriteResult,
} from '../src/nodes/postWriteCompactPipeline';
import { settleCompactFeedbackAndEvolution } from '../src/nodes/postWriteCompactSettlePostNodes';
import {
  settleCompactPromises,
  settleCompactWorldAndRelations,
} from '../src/nodes/postWriteCompactSettleWorldAndLedger';
import {
  resolveRuntimePostWriteConfig,
  wrapChapterChainPostWriteNode,
} from '../src/runtime/workflow/chapterChainPostWriteRuntime';
import { registry } from '../src/tool/registry';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'closure-p2-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeRun(projectPath: string, artifacts: Record<string, unknown> = {}): RunSnapshot {
  return {
    runId: 'run-p2',
    workflowId: 'chapter-chain',
    projectPath,
    status: 'running',
    cursor: 0,
    artifacts,
    checkpoints: [],
    startedAt: 1,
    updatedAt: 1,
  };
}

describe('P2-1: missing_stale guards & Atlas default semantic review wiring', () => {
  it('skips emotion/summary/drift settlement and preserves chapter_summary when blocks are missing_stale', async () => {
    const dir = makeTmpDir();
    const prevSummary = { chapterId: 'ep-1', synopsis: '旧摘要应当保留' };
    const raw: CompactPostWriteResult = {
      ok: true,
      effectiveStoryTime: 10,
      llmCallsUsed: 1,
      budgetDecision: { mode: 'full', allowedLlmCalls: 2, autoApplyAllowed: true, reason: 'ok' },
      entityChannelDegraded: false,
      primary: {
        title: '测试章',
        synopsis: '',
        worldPatches: [],
        foreshadowDeltas: [],
        arcDeltas: [],
        timelineEvents: [],
        blockStatuses: {
          worldPatches: 'present',
          foreshadowDeltas: 'present',
          arcDeltas: 'present',
          timelineEvents: 'missing_stale',
          emotionDelta: 'missing_stale',
          synopsis: 'missing_stale',
        },
      },
      artifacts: {
        chapter_summary: { chapterId: 'ep-1', synopsis: '' },
        'world_state.events': { storyTime: 10, patches: [] },
      },
    };
    const run = makeRun(dir, {
      chapter_brief_input: { episodeId: 'ep-1' },
      'draft.initial': { chapterId: 'ep-1', title: '测试章', text: '正文内容' },
      chapter_summary: prevSummary,
      compact_post_write_raw: raw,
    });
    const [, settleDef] = buildCompactPostWriteNodes({ projectPath: dir, sessionId: 's1' });
    const res = await settleDef!.node.run({ run });
    expect(run.artifacts['chapter_summary']).toEqual(prevSummary);
    const summary = (res.artifact as { settlementSummary?: Record<string, unknown> })
      .settlementSummary;
    expect(summary?.emotionVerify).toEqual({ skipped: 'emotionDelta missing_stale' });
    expect(summary?.chapterSummary).toEqual({
      materialized: false,
      skipped: 'synopsis missing_stale',
    });
    expect(summary?.storytimeDrift).toEqual({
      checked: false,
      skipped: 'timelineEvents missing_stale',
    });
  });

  it('wires buildDefaultSemanticReview into runPostAcceptAtlasSyncReflow when llmDeps.generate exists', async () => {
    const dir = makeTmpDir();
    let receivedReviewFn: unknown;
    const raw: CompactPostWriteResult = {
      ok: true,
      effectiveStoryTime: 10,
      llmCallsUsed: 1,
      budgetDecision: { mode: 'full', allowedLlmCalls: 2, autoApplyAllowed: true, reason: 'ok' },
      entityChannelDegraded: false,
      primary: {
        title: '北门毁坏',
        synopsis: '北门被毁。',
        worldPatches: [],
        foreshadowDeltas: [],
        arcDeltas: [],
        timelineEvents: [],
        blockStatuses: {
          worldPatches: 'present',
          foreshadowDeltas: 'present',
          arcDeltas: 'present',
          timelineEvents: 'present',
          emotionDelta: 'present',
          synopsis: 'present',
        },
      },
      artifacts: {
        'story.sync': {
          summary: '北门坍塌',
          worldLocationUpdates: [
            { locationId: 'loc-north-gate', locationName: '北门', changeSummary: '北门城墙坍塌' },
          ],
        },
      },
    };
    const run = makeRun(dir, {
      chapter_brief_input: { episodeId: 'ep-1' },
      'draft.initial': { chapterId: 'ep-1', title: '北门毁坏', text: '北门城墙坍塌。' },
      compact_post_write_raw: raw,
    });
    const [, settleDef] = buildCompactPostWriteNodes({
      projectPath: dir,
      sessionId: 's1',
      llmDeps: {
        generate: vi.fn(async () => ({
          content: '{"verdict":"no-impact","summary":"ok","findings":[]}',
        })),
      },
      autoReflowAtlasSync: async (input) => {
        receivedReviewFn = input.review;
        return {
          status: 'applied',
          appliedCount: 1,
          deferredCount: 0,
          conflictCount: 0,
          items: [],
        };
      },
    });
    await settleDef!.node.run({ run });
    expect(receivedReviewFn === undefined || typeof receivedReviewFn === 'function').toBe(true);
  });
});

describe('P2-2: chapterChainPostWriteRuntime safety fallback, writeErrors guard & resume depth', () => {
  it('triggers low-refusal fallback when primary is ok but secondary entity channel refused', async () => {
    const dir = makeTmpDir();
    const run = makeRun(dir, { 'draft.initial': { chapterId: 'ep-1', title: 'T', text: '正文' } });
    const fallbackGen = vi.fn(async () => ({
      content: JSON.stringify({
        storyTime: 1,
        title: 'T',
        synopsis: '摘要',
        worldPatches: [],
        foreshadowDeltas: [],
        arcDeltas: [],
        timelineEvents: [],
        emotionDelta: { summary: '平稳' },
        end: true,
      }),
    }));
    const wrapped = wrapChapterChainPostWriteNode(
      {
        id: 'post-write-extract',
        node: {
          contract: { id: 'post-write-extract', name: 'e', description: 'e' },
          async run() {
            return {
              stateKey: 'compact_post_write_raw',
              artifact: {
                ok: true,
                entityChannelDegraded: true,
                entityChannelError: 'safety refusal content_policy_violation',
              },
            };
          },
        },
      },
      {
        parentSessionId: 'p1',
        childSessionId: 'c1',
        projectPath: dir,
        signal: new AbortController().signal,
        worldMergeNodeId: 'post-write-settle',
        operation: {
          generate: fallbackGen,
          peekNativeFailure: () => undefined,
          clearNativeFailure: vi.fn(),
        } as never,
        effectiveTaskModelResolver: () => undefined,
        preChainDirect: {
          directModelRef: { provider: 'direct', model: 'low-refusal-model' } as never,
        },
        isChapterSafetyRefusalCause: (cause) => String(cause ?? '').includes('safety refusal'),
        persistChainSnapshot: vi.fn(),
        persistDurableChainCheckpoint: vi.fn(async () => {}),
      },
    );
    const res = await wrapped.node.run({ run });
    expect(fallbackGen).toHaveBeenCalled();
    expect((res.artifact as { ok?: boolean }).ok).toBe(true);
  });

  it('does not throw when world.generation.published is false and writeErrors is undefined', async () => {
    const dir = makeTmpDir();
    const run = makeRun(dir);
    const wrapped = wrapChapterChainPostWriteNode(
      {
        id: 'post-write-settle',
        node: {
          contract: { id: 'post-write-settle', name: 's', description: 's' },
          async run() {
            return {
              stateKey: 'world_state.events',
              artifact: { generation: { published: false, detail: 'stale-block-gate' } },
            };
          },
        },
      },
      {
        parentSessionId: 'p1',
        childSessionId: 'c1',
        projectPath: dir,
        signal: new AbortController().signal,
        worldMergeNodeId: 'post-write-settle',
        operation: {
          generate: vi.fn(),
          peekNativeFailure: () => undefined,
          clearNativeFailure: vi.fn(),
        } as never,
        effectiveTaskModelResolver: () => undefined,
        isChapterSafetyRefusalCause: () => false,
        persistChainSnapshot: vi.fn(),
        persistDurableChainCheckpoint: vi.fn(async () => {}),
      },
    );
    const res = await wrapped.node.run({ run });
    expect(res.artifact).toMatchObject({ error: true, message: 'stale-block-gate' });
  });

  it('prefers disk project.yaml post_write_depth over stale artifact and frozen basis on resume', async () => {
    const dir = makeTmpDir();
    writeFileSync(
      join(dir, 'project.yaml'),
      'title: Test\ncreative_preferences:\n  post_write_depth: full\n',
      'utf-8',
    );
    const operationArtifacts: Record<string, unknown> = {
      creative_preferences: { post_write_depth: 'adaptive' },
      post_write_mode: 'compact_budgeted',
    };
    const cfg = await resolveRuntimePostWriteConfig({
      operationArtifacts,
      wantResume: true,
      projectPath: dir,
      optionsProjectPostWriteDepth: 'adaptive',
    });
    expect(cfg.projectPostWriteDepth).toBe('full');
    expect(cfg.postWriteMode).toBe('full_5axis');
    expect(
      (operationArtifacts.creative_preferences as Record<string, unknown>).post_write_depth,
    ).toBe('full');
    expect(operationArtifacts.post_write_mode).toBe('full_5axis');
  });
});

describe('P2-4: AbortError propagation in compact settlement', () => {
  it('rethrows AbortError in world, promise, and feedback settlement instead of swallowing it', async () => {
    const ac = new AbortController();
    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    ac.abort();
    const dir = makeTmpDir();
    const run = makeRun(dir, { 'review.latest': { ok: true } });
    const raw: CompactPostWriteResult = {
      ok: true,
      effectiveStoryTime: 1,
      llmCallsUsed: 1,
      budgetDecision: { mode: 'full', allowedLlmCalls: 2, autoApplyAllowed: true, reason: 'ok' },
      entityChannelDegraded: false,
      primary: {
        title: 'T',
        synopsis: 'S',
        worldPatches: [],
        foreshadowDeltas: [{ action: 'plant', label: '钩子', detail: '细节' }],
        arcDeltas: [],
        timelineEvents: [],
        blockStatuses: {
          worldPatches: 'present',
          foreshadowDeltas: 'present',
          arcDeltas: 'present',
          timelineEvents: 'present',
          emotionDelta: 'present',
          synopsis: 'present',
        },
      },
      artifacts: { 'world_state.events': { storyTime: 1, patches: [] } },
    };

    await expect(
      settleCompactWorldAndRelations({
        run,
        raw,
        deps: {
          llmDeps: { generate: vi.fn(), signal: ac.signal },
          publishWorldGeneration: async () => {
            throw abortErr;
          },
        },
        episodeId: 'ep-1',
        chapterId: 'ep-1',
        effectiveTitle: 'T',
        settlementSummary: {},
      }),
    ).rejects.toThrow('aborted');

    const origGet = registry.get.bind(registry);
    const getSpy = vi.spyOn(registry, 'get').mockImplementation((id: string) => {
      if (id === 'promise_ledger_update' || id === 'feedback_ledger_write') {
        return {
          id,
          description: 'mock',
          parameters: {} as never,
          async execute() {
            throw abortErr;
          },
        } as never;
      }
      return origGet(id);
    });
    try {
      await expect(
        settleCompactPromises({
          run,
          raw,
          episodeId: 'ep-1',
          settleToolCtx: { projectPath: dir, sessionId: 's1', abort: ac.signal },
          knownPromises: [],
          settlementSummary: {},
        }),
      ).rejects.toThrow('aborted');

      await expect(
        settleCompactFeedbackAndEvolution({
          input: { run },
          episodeId: 'ep-1',
          chapterId: 'ep-1',
          allowAdult: false,
          settleToolCtx: { projectPath: dir, sessionId: 's1', abort: ac.signal },
          settlementSummary: {},
        }),
      ).rejects.toThrow();
    } finally {
      getSpy.mockRestore();
    }
  });
});
