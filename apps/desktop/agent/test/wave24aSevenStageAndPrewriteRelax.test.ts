import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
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
import { createSession, addMessage, deleteSession } from '../src/agent/session';
import { __clearReadinessSkipChallengesForTest } from '../src/tool/readinessSkipChallenge';
import { closeDb } from '../src/agent/persistence';
import { rmBestEffort } from './rmBestEffort';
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

describe('Wave 24A Lane 6 — Unified Prewrite Hard Gate, Cross-Turn Skip & Unified 7-Stage Pipeline', () => {
  const tempDirs: string[] = [];
  const createdSessions: string[] = [];

  afterEach(() => {
    __clearReadinessSkipChallengesForTest();
    registry.__clearForTest();
    while (createdSessions.length > 0) {
      deleteSession(createdSessions.pop()!);
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      closeDb(dir);
      rmBestEffort(dir);
    }
  });

  it('hard-blocks first-chapter write by default on 5-domain prewrite valve failures, and proceeds only when enforceReadinessValve: false is explicit', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-w24a-valve-'));
    tempDirs.push(dir);
    writeMinimalProject(dir);

    const runChapterChain = vi.fn(async () => ({
      runId: 'run-w24a-valve',
      status: 'completed' as const,
      draftTitle: '第一章',
      draftWordCount: 1500,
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

    // Default behavior: unified 5-domain hard gate blocks first-chapter write
    const blocked = await executeChapterWorkflow(
      { episodeId: 'ep-01', chapterBrief: { goal: '暗巷破局' } },
      ctx,
    );
    expect(runChapterChain).toHaveBeenCalledTimes(0);
    const blockedMeta = (blocked.metadata ?? {}) as { type?: string };
    expect(blockedMeta.type).toBe('prewrite-readiness-blocked');

    // Explicit opt-out: enforceReadinessValve: false bypasses the gate
    const bypassed = await executeChapterWorkflow(
      {
        episodeId: 'ep-01',
        chapterBrief: { goal: '暗巷破局' },
        enforceReadinessValve: false,
      },
      ctx,
    );
    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect((bypassed.metadata as { type?: string } | undefined)?.type).not.toBe(
      'prewrite-readiness-blocked',
    );
  });

  it('enforces cross-turn author confirmation for skipReadinessValve: blocks same-turn AI self-retry and allows proceed after real author turn', async () => {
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
    const sess = createSession({ id: 'sess-w24a-skip', projectPath: dir, agentName: 'writer' });
    createdSessions.push(sess.id);
    addMessage(sess.id, {
      id: 'msg-w24a-u1',
      role: 'user',
      content: '跳过前置检查直接开写第一章',
      createdAt: Date.now(),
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
      sessionId: sess.id,
      projectPath: dir,
      abort: new AbortController().signal,
      nativeTurnReference: { sessionId: sess.id, originalRequestId: 'req-w24a' } as never,
      skillExecutor: {
        runChapterChain: runChapterChain as never,
        resolveNativeReadContext: async () => ({ status: 'qualified', context: makeReadCtx(dir) }),
        observeNativeChapterWorldSource: async () => ({ state: 'absent' }),
        qualifyChapterLanding: async () => true,
        prepareChapterOperation: async () => undefined,
      },
    };

    // Step 1: AI requests skip -> issues challenge token & blocks
    const challenge = await executeChapterWorkflow(
      {
        episodeId: 'ep-01',
        chapterBrief: { goal: '暗巷破局' },
        hasConfiguredTextModel: true,
        skipReadinessValve: true,
      },
      ctx,
    );
    expect(runChapterChain).toHaveBeenCalledTimes(0);
    const challengeMeta = (challenge.metadata ?? {}) as {
      type?: string;
      confirmToken?: string;
    };
    expect(challengeMeta.type).toBe('prewrite-skip-confirmation-required');
    expect(challengeMeta.confirmToken).toBeTruthy();

    // Step 2: Same-turn AI self-retry with token -> hard rejected
    const sameTurnRetry = await executeChapterWorkflow(
      {
        episodeId: 'ep-01',
        chapterBrief: { goal: '暗巷破局' },
        hasConfiguredTextModel: true,
        skipReadinessValve: true,
        skipReadinessConfirmToken: challengeMeta.confirmToken,
        skipReadinessConfirmReason: 'AI 同轮尝试自跳',
      },
      ctx,
    );
    expect(runChapterChain).toHaveBeenCalledTimes(0);
    const retryMeta = (sameTurnRetry.metadata ?? {}) as { type?: string; failureCode?: string };
    expect(retryMeta.type).toBe('prewrite-skip-confirmation-required');
    expect(retryMeta.failureCode).toBe('requires-author-turn-confirmation');

    // Step 3: Next real author turn confirms skip -> consumes token and runs chain
    addMessage(sess.id, {
      id: 'msg-w24a-u2',
      role: 'user',
      content: '确认跳过，继续开写',
      createdAt: Date.now() + 10,
    });
    const confirmed = await executeChapterWorkflow(
      {
        episodeId: 'ep-01',
        chapterBrief: { goal: '暗巷破局' },
        hasConfiguredTextModel: true,
        skipReadinessValve: true,
        skipReadinessConfirmToken: challengeMeta.confirmToken,
        skipReadinessConfirmReason: '作者明确确认跳过前置检查',
      },
      ctx,
    );
    expect(runChapterChain).toHaveBeenCalledTimes(1);
    expect((confirmed.metadata as { type?: string } | undefined)?.type).not.toBe(
      'prewrite-readiness-blocked',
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
    writeFileSync(path.join(dir, 'chapters', 'ch-01.md'), '第一章已完稿正文。'.repeat(20), 'utf8');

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
      { episodeId: 'ep-02', chapterBrief: { goal: '暗巷破局' }, enforceReadinessValve: false },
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
