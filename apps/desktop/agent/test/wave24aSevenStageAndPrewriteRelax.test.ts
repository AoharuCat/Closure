import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nativeReadContextSchema } from '@closure/shared-contracts';
import {
  CANONICAL_CHAPTER_STAGE_IDS,
  CANONICAL_SEVEN_STAGE_PIPELINE,
  compileChapterStoryContext,
  loadOptionalStyleContext,
  mapNodeToCanonicalChapterStage,
} from '../src/runtime/storyContextCompiler';
import { CHAPTER_CHAIN_NODE_IDS, COMPACT_CHAPTER_CHAIN_STEP_IDS } from '../src/nodes/chapter-chain';
import { executeChapterWorkflow } from '../src/tool/write-chapter';
import { registry } from '../src/tool/registry';
import { defineTool } from '../src/tool/define';
import { z } from 'zod';
import type { ToolContext } from '../src/types';

function makeReadCtx(projectPath: string, episodeId = 'ep-01', withTime = false) {
  const ordered = episodeId === 'ep-02' ? ['ep-01', 'ep-02'] : [episodeId];
  const targetOrdinal = ordered.indexOf(episodeId);
  return nativeReadContextSchema.parse({
    version: 1,
    workId: 'w24a-test',
    projectPath,
    sessionId: 'sess-w24a',
    originalRequestId: 'req-w24a',
    target: { episodeId, targetOrdinal },
    presentationOrder: { orderedEpisodeIds: ordered, witnessSha256: 'a'.repeat(64) },
    h: { kind: 'chapter-bounded', targetOrdinal, includeTargetPreEdit: true },
    t: withTime ? { kind: 'ordinal-bound', ceiling: 5 } : { kind: 'unknown', reason: 'test' },
    pov: { kind: 'author' },
    provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
    contextSha256: 'b'.repeat(64),
  });
}

function writeMinimalProject(dir: string, overrides: Record<string, unknown> = {}) {
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  writeFileSync(path.join(dir, 'chapters', 'ch-01.md'), '', 'utf8');
  const doc = {
    meta: { id: 'w24a-test', title: '七阶段测试书' },
    storyboard: { version: 1 },
    creative_brief: { rawRequirement: '主角破局', genre: '玄幻', tone: '冷峻' },
    outline_v2: {
      phases: [],
      central_conflict: '',
    },
    episode_outlines: [
      {
        id: 'ep-01',
        index: 0,
        title: '第一章',
        summary: '主角踏入暗巷破局',
        core_event: '暗巷破局',
        status: 'planned',
      },
    ],
    scene_graph: {
      nodes: [
        {
          id: 'sc-01',
          episodeId: 'ep-01',
          storyTime: 1,
          presentationOrder: { chapter: 0, pos: 0 },
          role: 'normal',
          lineTags: ['line-main'],
          title: '暗巷对峙',
          summary: '主角暗巷破局',
          assetRefs: ['char-1'],
        },
      ],
      edges: [],
      lines: [
        {
          id: 'line-main',
          name: '主线',
          topology_role: 'converging',
          displacement: 'none',
          visibility: { status: 'open' },
        },
      ],
      art_overrides: [],
      version: 1,
      updatedBy: 'user',
    },
    asset_cards: [
      { id: 'char-1', type: 'character', name: '林渊', tags: ['主角'], status: 'active' },
    ],
    novel: {
      chapters: [
        {
          id: 'ch-01',
          title: '第一章',
          sort_order: 0,
          episodeRefs: ['ep-01'],
          sections: [{ id: 's1', content_file: 'chapters/ch-01.md' }],
        },
      ],
      story_decisions: [
        { id: 'dec-1', summary: '待拍板分支', status: 'open', relatedEpisodeId: 'ep-01' },
      ],
    },
    ...overrides,
  };
  writeFileSync(path.join(dir, 'project.yaml'), yaml.stringify(doc), 'utf8');
  return doc;
}

describe('Wave 24A Lane 6 — Relaxed Wave 7 Prewrite Advisory & Unified 7-Stage Pipeline', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    registry.__clearForTest();
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('converts Wave 7 5-dim prewrite valve failures into soft advisory warnings instead of hard-aborting by default', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-w24a-valve-'));
    tempDirs.push(dir);
    writeMinimalProject(dir);

    let capturedArtifacts: Record<string, unknown> | undefined;
    const runChapterChain = vi.fn(async (_sid: string, artifacts: Record<string, unknown>) => {
      capturedArtifacts = artifacts;
      return {
        runId: 'run-w24a-valve',
        status: 'completed' as const,
        draftTitle: '第一章',
        draftWordCount: 1500,
        draftText: '正文内容',
        routeDecision: { decision: 'accept_as_truth' as const, reason: 'ok' },
        errors: [],
      };
    });

    const ctx: ToolContext = {
      sessionId: 'sess-w24a',
      projectPath: dir,
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 'sess-w24a', originalRequestId: 'req-w24a' } as never,
      skillExecutor: {
        runChapterChain: runChapterChain as never,
        resolveNativeReadContext: async () => ({ status: 'qualified', context: makeReadCtx(dir) }),
        observeNativeChapterWorldSource: async () => ({ state: 'absent' }),
        qualifyChapterLanding: async () => true,
        prepareChapterOperation: async () => undefined,
      },
    };

    const res = await executeChapterWorkflow(
      { episodeId: 'ep-01', chapterBrief: { goal: '暗巷破局' } },
      ctx,
    );
    expect(runChapterChain).toHaveBeenCalledTimes(1);
    const meta = (res.metadata ?? {}) as {
      type?: string;
      prewriteAdvisoryWarnings?: Array<{ code: string }>;
    };
    expect(meta.type).not.toBe('prewrite-readiness-blocked');
    expect(meta.prewriteAdvisoryWarnings?.some((w) => w.code === 'prewrite-valve-advisory')).toBe(
      true,
    );
    expect(Array.isArray(capturedArtifacts?.['prewrite_advisory_warnings'])).toBe(true);
    expect(
      (capturedArtifacts?.['prewrite_readiness_valve'] as { advisoryOnly?: boolean } | undefined)
        ?.advisoryOnly,
    ).toBe(true);
    expect(res.output).toContain('prewrite-valve-advisory');
  });

  it('converts AI skipReadinessValve token-challenge into soft advisory warning instead of blocking when not in strict enforceReadinessValve mode', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-w24a-skip-'));
    tempDirs.push(dir);
    writeMinimalProject(dir, {
      scene_graph: {
        nodes: [],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 1,
        updatedBy: 'user',
      },
    });

    const runChapterChain = vi.fn(async () => ({
      runId: 'run-w24a-skip',
      status: 'completed' as const,
      draftTitle: '第一章',
      draftWordCount: 1200,
      draftText: '正文内容',
      routeDecision: { decision: 'accept_as_truth' as const, reason: 'ok' },
      errors: [],
    }));

    const ctx: ToolContext = {
      sessionId: 'sess-w24a',
      projectPath: dir,
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 'sess-w24a', originalRequestId: 'req-w24a' } as never,
      skillExecutor: {
        runChapterChain: runChapterChain as never,
        resolveNativeReadContext: async () => ({ status: 'qualified', context: makeReadCtx(dir) }),
        observeNativeChapterWorldSource: async () => ({ state: 'absent' }),
        qualifyChapterLanding: async () => true,
        prepareChapterOperation: async () => undefined,
      },
    };

    const res = await executeChapterWorkflow(
      { episodeId: 'ep-01', chapterBrief: { goal: '暗巷破局' }, skipReadinessValve: true },
      ctx,
    );
    expect(runChapterChain).toHaveBeenCalledTimes(1);
    const meta = (res.metadata ?? {}) as {
      status?: string;
      prewriteAdvisoryWarnings?: Array<{ code: string }>;
    };
    expect(meta.status).not.toBe('prewrite-skip-confirmation-required');
    expect(meta.prewriteAdvisoryWarnings?.some((w) => w.code === 'readiness-skip-advisory')).toBe(
      true,
    );
  });

  it('gracefully degrades unreadable optional style card instead of throwing source-observation-incomplete', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-w24a-style-'));
    tempDirs.push(dir);
    // Create a directory at settings/style.md to force EISDIR read error on optional style card
    mkdirSync(path.join(dir, 'settings', 'style.md'), { recursive: true });

    const loaded = await loadOptionalStyleContext(dir);
    expect(loaded.styleSource).toEqual({ state: 'absent' });
    expect(loaded.styleContext).toBeUndefined();
    expect(loaded.warning?.code).toBe('style-card-unavailable');
  });

  it('auto-refreshes once on stale non-critical world-source drift instead of hard-aborting chapter generation', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-w24a-world-'));
    tempDirs.push(dir);
    writeMinimalProject(dir, {
      episode_outlines: [
        {
          id: 'ep-01',
          index: 0,
          title: '第一章',
          summary: '开局',
          core_event: '开局',
          status: 'drafted',
        },
        {
          id: 'ep-02',
          index: 1,
          title: '第二章',
          summary: '主角破局',
          core_event: '暗巷破局',
          status: 'planned',
        },
      ],
      scene_graph: {
        nodes: [
          {
            id: 'sc-01',
            episodeId: 'ep-01',
            storyTime: 1,
            presentationOrder: { chapter: 0, pos: 0 },
            role: 'normal',
            lineTags: ['line-main'],
            title: '序幕',
            summary: '开局',
            assetRefs: ['char-1'],
          },
          {
            id: 'sc-02',
            episodeId: 'ep-02',
            storyTime: 2,
            presentationOrder: { chapter: 1, pos: 0 },
            role: 'normal',
            lineTags: ['line-main'],
            title: '暗巷对峙',
            summary: '主角暗巷破局',
            assetRefs: ['char-1'],
          },
        ],
        edges: [],
        lines: [
          {
            id: 'line-main',
            name: '主线',
            topology_role: 'converging',
            displacement: 'none',
            visibility: { status: 'open' },
          },
        ],
        art_overrides: [],
        version: 1,
        updatedBy: 'user',
      },
      novel: {
        chapters: [
          {
            id: 'ch-01',
            title: '第一章',
            sort_order: 0,
            episodeRefs: ['ep-01'],
            sections: [{ id: 's1', content_file: 'chapters/ch-01.md' }],
          },
          { id: 'ch-02', title: '第二章', sort_order: 1, episodeRefs: ['ep-02'], sections: [] },
        ],
      },
    });

    let worldObserveCalls = 0;
    registry.register(
      defineTool({
        id: 'build_world_snapshot',
        description: 'mock world snapshot',
        parameters: z.object({}).passthrough(),
        execute: async () => ({
          title: 'build_world_snapshot',
          output: JSON.stringify({ snapshot: {}, slices: [] }),
          metadata: {
            ok: true,
            status: 'ok',
            snapshot: { subjects: [], characters: [] },
            signals: [],
            nativeChapterWorldSource: { projectId: 'w24a-test', valueSha256: 'rev-2' },
          },
        }),
      }),
    );

    const runChapterChain = vi.fn(async () => ({
      runId: 'run-w24a-world',
      status: 'completed' as const,
      draftTitle: '第二章',
      draftWordCount: 1400,
      draftText: '正文内容',
      routeDecision: { decision: 'accept_as_truth' as const, reason: 'ok' },
      errors: [],
    }));

    const ctx: ToolContext = {
      sessionId: 'sess-w24a',
      projectPath: dir,
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: 'sess-w24a', originalRequestId: 'req-w24a' } as never,
      skillExecutor: {
        runChapterChain: runChapterChain as never,
        resolveNativeReadContext: async () => ({
          status: 'qualified',
          context: makeReadCtx(dir, 'ep-02', true),
        }),
        observeNativeChapterWorldSource: async () => {
          worldObserveCalls += 1;
          return {
            state: 'present',
            projectId: 'w24a-test',
            valueSha256: worldObserveCalls === 1 ? 'rev-1' : 'rev-2',
          };
        },
        qualifyChapterLanding: async () => true,
        prepareChapterOperation: async () => undefined,
      },
    };

    const res = await executeChapterWorkflow(
      { episodeId: 'ep-02', chapterBrief: { goal: '暗巷破局' } },
      ctx,
    );
    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect(worldObserveCalls).toBe(2);
    const meta = (res.metadata ?? {}) as { prewriteAdvisoryWarnings?: Array<{ code: string }> };
    expect(meta.prewriteAdvisoryWarnings?.some((w) => w.code === 'world-source-refreshed')).toBe(
      true,
    );
  });

  it('unifies canonical 7-stage chapter pipeline covering all 23 legacy and 8 compact nodes plus compileChapterStoryContext', () => {
    expect(CANONICAL_CHAPTER_STAGE_IDS).toHaveLength(7);
    expect(CANONICAL_SEVEN_STAGE_PIPELINE.map((s) => s.stageId)).toEqual([
      ...CANONICAL_CHAPTER_STAGE_IDS,
    ]);
    for (const nodeId of CHAPTER_CHAIN_NODE_IDS) {
      expect(mapNodeToCanonicalChapterStage(nodeId), `legacy node ${nodeId}`).not.toBeNull();
    }
    for (const stepId of COMPACT_CHAPTER_CHAIN_STEP_IDS) {
      expect(mapNodeToCanonicalChapterStage(stepId), `compact step ${stepId}`).not.toBeNull();
    }
    const compiled = compileChapterStoryContext({
      projectPath: tmpdir(),
      episodeId: 'ep-01',
      initialArtifacts: {
        story_decisions: [{ id: 'd1', summary: '保留暗线', status: 'decided', source: 'user' }],
      },
    });
    expect(compiled.effectiveEpisodeIds).toEqual(['ep-01']);
    expect(compiled.activeDecisions).toHaveLength(1);
  });
});
