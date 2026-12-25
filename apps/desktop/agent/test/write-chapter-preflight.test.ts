import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as yaml from 'yaml';
import { buildNativeReadContext, type NativeReadContext } from '@closure/shared-contracts';
import { z } from 'zod';
import {
  persistCandidateTitlesToProjectYaml,
  withProjectLock,
} from '../src/tool/writeChapter/dualTrackAndProjectLock';
import { loadChainProjectInput } from '../src/tool/writeChapter/paramsAndProjectInput';
import {
  getProjectYamlStatSignatureSync,
  readProjectDocumentAssembledSync,
} from '../src/tool/readShardedProjectYaml';
import { runPreFreezeWorldPreflight } from '../src/tool/writeChapter/worldPreflight';
import { registry } from '../src/tool/registry';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeProjectDir(doc: Record<string, unknown>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-preflight-'));
  tempDirs.push(dir);
  writeFileSync(path.join(dir, 'project.yaml'), yaml.stringify(doc), 'utf-8');
  return dir;
}

function hashObj(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function buildCtx(
  kind: 'ordinal-bound' | 'actual-ordinal-bound' | 'unknown',
  targetOrdinal = 1,
): NativeReadContext {
  const domainRef = {
    workId: 'w-pre',
    domainId: 'publication',
    revision: '1',
    registrationSource: {
      work: { namespace: 'project' as const, workId: 'w-pre', registryId: '10001' },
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
          ordinalPoint: '2',
        }
      : kind === 'ordinal-bound'
        ? {
            version: 1 as const,
            hBoundary: 'target-chapter' as const,
            pov: 'author' as const,
            storyTime: 10,
          }
        : { version: 1 as const, hBoundary: 'target-chapter' as const, pov: 'author' as const };

  const res = buildNativeReadContext({
    selection,
    projectPath: '/proj',
    sessionId: 'sess-pre',
    workId: 'w-pre',
    originalRequestId: 'req-pre',
    targetEpisodeId: targetOrdinal === 0 ? 'ep1' : 'ep2',
    episodeOutlines: [
      { id: 'ep1', index: 0 },
      { id: 'ep2', index: 1 },
    ],
    novelChapters: [
      { id: 'ch1', sort_order: 0 },
      { id: 'ch2', sort_order: 1 },
    ],
    characterCardIds: [],
    ordinalDomainRegistrations: kind === 'actual-ordinal-bound' ? [domainRef] : undefined,
    storyTimeEndByEpisode: kind === 'ordinal-bound' ? [{ episodeId: 'ep1', storyTimeEnd: 10 }] : [],
    provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
    hash: hashObj,
  });
  if (!res.ok) throw new Error(res.reason);
  return res.context;
}

describe('write-chapter L0 锁保护与写前预检（runPreFreezeWorldPreflight / withProjectLock）', () => {
  beforeEach(() => {
    registry.__clearForTest();
  });

  it('withProjectLock + persistCandidateTitlesToProjectYaml 在高并发下串行写盘且不丢任何章候选标题', async () => {
    const dir = makeProjectDir({
      meta: { id: 'w-lock', title: '并发锁测试' },
      novel: {
        chapters: [
          {
            id: 'ch1',
            title: '第一章',
            sort_order: 0,
            sections: [{ id: 'sec1', content_file: 'chapters/001.md' }],
          },
          {
            id: 'ch2',
            title: '第二章',
            sort_order: 1,
            sections: [{ id: 'sec2', content_file: 'chapters/002.md' }],
          },
          {
            id: 'ch3',
            title: '第三章',
            sort_order: 2,
            sections: [{ id: 'sec3', content_file: 'chapters/003.md' }],
          },
        ],
      },
    });
    const { mkdirSync } = await import('node:fs');
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    writeFileSync(path.join(dir, 'chapters', '001.md'), '第一章旧稿', 'utf-8');
    writeFileSync(path.join(dir, 'chapters', '002.md'), '', 'utf-8');
    writeFileSync(path.join(dir, 'chapters', '003.md'), '', 'utf-8');

    const events: string[] = [];
    await Promise.all([
      withProjectLock(dir, async () => {
        events.push('start:1');
        await new Promise((r) => setTimeout(r, 15));
        events.push('end:1');
      }),
      persistCandidateTitlesToProjectYaml(dir, 'ch1', ['暗巷惊雷', '风雪夜归']),
      persistCandidateTitlesToProjectYaml(dir, 'ch2', ['朱门锁密']),
      persistCandidateTitlesToProjectYaml(dir, 'ch3', ['孤灯决断']),
    ]);

    expect(events).toEqual(['start:1', 'end:1']);
    const reloaded = yaml.parse(readFileSync(path.join(dir, 'project.yaml'), 'utf-8')) as {
      novel: { chapters: Array<{ id: string; candidate_titles?: string[] }> };
    };
    const byId = Object.fromEntries(reloaded.novel.chapters.map((c) => [c.id, c.candidate_titles]));
    expect(byId.ch1).toEqual(['暗巷惊雷', '风雪夜归']);
    expect(byId.ch2).toEqual(['朱门锁密']);
    expect(byId.ch3).toEqual(['孤灯决断']);
  });

  it('unknown T 与第 1 章冷启（targetOrdinal=0）跳过 L0 世界探针与 backfill', async () => {
    let summaryCalled = 0;
    registry.register({
      id: 'query_chapter_summary',
      description: 'spy summary',
      parameters: z.object({}).passthrough(),
      execute: async () => {
        summaryCalled += 1;
        return { title: 'summary', output: '', metadata: { ok: true, summaries: [] } };
      },
    });
    const backfillSpy = vi.fn(async () => ({ ok: true }));

    for (const ctx of [buildCtx('unknown', 1), buildCtx('ordinal-bound', 0)]) {
      const res = await runPreFreezeWorldPreflight({
        projectPath: '/proj',
        sessionId: 'sess-pre',
        abort: new AbortController().signal,
        readContext: ctx,
        worldQuerySession: {
          sessionId: 'sess-pre',
          abort: new AbortController().signal,
          readContext: ctx,
          nativeTurnReference: { sessionId: 'sess-pre', originalRequestId: 'req-pre' },
        },
        writablePreflight: true,
        runBackfill: backfillSpy,
      });
      expect(res).toEqual({ warnings: [], staleFields: [], backfilled: false });
    }
    expect(summaryCalled).toBe(0);
    expect(backfillSpy).not.toHaveBeenCalled();
  });

  it('writable 预飞检测到前序章节 generation-stale 时在冻结前调用 runBackfill 且仅同步必要状态', async () => {
    const staleCtx = buildCtx('actual-ordinal-bound', 1);
    let currentStale = true;
    registry.register({
      id: 'list_stale_fields',
      description: 'spy stale fields',
      parameters: z.object({}).passthrough(),
      execute: async () => ({
        title: 'stale',
        output: '',
        metadata: { ok: true, staleFields: ['world_setting'] },
      }),
    });
    registry.register({
      id: 'query_chapter_summary',
      description: 'spy summary',
      parameters: z.object({}).passthrough(),
      execute: async () => ({
        title: 'summary',
        output: '',
        metadata: {
          ok: true,
          summaries: [{ episodeId: 'ep1', generationStale: currentStale }],
        },
      }),
    });

    const backfillSpy = vi.fn(async () => {
      currentStale = false;
      return { ok: true };
    });
    const resWritable = await runPreFreezeWorldPreflight({
      projectPath: '/proj',
      sessionId: 'sess-pre',
      abort: new AbortController().signal,
      readContext: staleCtx,
      worldQuerySession: {
        sessionId: 'sess-pre',
        abort: new AbortController().signal,
        readContext: staleCtx,
        nativeTurnReference: { sessionId: 'sess-pre', originalRequestId: 'req-pre' },
      },
      writablePreflight: true,
      runBackfill: backfillSpy,
    });

    expect(backfillSpy).toHaveBeenCalledOnce();
    expect(resWritable.backfilled).toBe(true);
    expect(resWritable.staleFields).toEqual(['world_setting']);
    expect(resWritable.warnings).toHaveLength(0);

    // 只读/回放态下检测到 stale：绝不触发 runBackfill 写世界库，转为结构化 warnings
    currentStale = true;
    const backfillReadonly = vi.fn(async () => ({ ok: true }));
    const resReadonly = await runPreFreezeWorldPreflight({
      projectPath: '/proj',
      sessionId: 'sess-pre',
      abort: new AbortController().signal,
      readContext: staleCtx,
      worldQuerySession: {
        sessionId: 'sess-pre',
        abort: new AbortController().signal,
        readContext: staleCtx,
        nativeTurnReference: { sessionId: 'sess-pre', originalRequestId: 'req-pre' },
      },
      writablePreflight: false,
      runBackfill: backfillReadonly,
    });

    expect(backfillReadonly).not.toHaveBeenCalled();
    expect(resReadonly.backfilled).toBe(false);
    expect(resReadonly.warnings).toEqual([
      expect.objectContaining({
        episodeId: 'ep1',
        code: 'world-slice-generation-stale',
        source: 'readonly-replay',
      }),
    ]);
  });

  it('②③ write_chapter 全链路 seam：L0 backfill 在 observe 冻结前执行，actual-ordinal-bound 保留 state+cognition 并优雅降级 partial-unverified，且跨章 settings_context 字节恒定', async () => {
    const { fixtureChapterTool } = await import('./chapterToolFixture');
    const dir = makeProjectDir({
      meta: {
        id: 'w-seam',
        name: 'seam-demo',
        type: 'novel',
        version: 1,
        logline: '废柴侦探破皇城奇案',
        synopsis: '全书唯一静态总览',
        created_at: '2026-07-31T00:00:00Z',
        updated_at: '2026-07-31T00:00:00Z',
      },
      creative_brief: {
        genre: '古风悬疑',
        genre_tags: ['悬疑'],
        commitments: [{ type: 'core', content: '全书零机械降神' }],
        taboos: ['绝不可让主角失去理智黑化'],
      },
      world_setting: { premise: '北境风雪王都' },
      outline_v2: {
        central_conflict: '旧案重审与皇室隐秘',
        ending_direction: '代价惨胜',
      },
      asset_cards: [
        {
          id: 'char-1',
          type: 'character',
          name: '林动',
          tier: 'core',
          summary: '守夜人',
        },
      ],
      scene_graph: {
        nodes: [
          { id: 's1', episodeId: 'ep2', storyTime: 5, presentationOrder: { chapter: 1, pos: 0 } },
          { id: 's2', episodeId: 'ep3', storyTime: 10, presentationOrder: { chapter: 2, pos: 0 } },
        ],
        edges: [],
        lines: [{ id: 'l1', name: '主线', topology_role: 'converging' }],
      },
      promise_registry: { promises: [], beats: [], version: 0 },
      episode_outlines: [
        { id: 'ep1', index: 0, title: '第一章' },
        { id: 'ep2', index: 1, title: '第二章' },
        { id: 'ep3', index: 2, title: '第三章' },
      ],
      novel: {
        chapters: [
          {
            id: 'ch1',
            title: '第一章',
            sort_order: 0,
            sections: [{ id: 'sec1', content_file: 'chapters/001.md' }],
          },
          {
            id: 'ch2',
            title: '第二章',
            sort_order: 1,
            sections: [{ id: 'sec2', content_file: 'chapters/002.md' }],
          },
          {
            id: 'ch3',
            title: '第三章',
            sort_order: 2,
            sections: [{ id: 'sec3', content_file: 'chapters/003.md' }],
          },
        ],
      },
    });
    const { mkdirSync } = await import('node:fs');
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    writeFileSync(path.join(dir, 'chapters', '001.md'), '第一章旧稿', 'utf-8');
    writeFileSync(path.join(dir, 'chapters', '002.md'), '', 'utf-8');
    writeFileSync(path.join(dir, 'chapters', '003.md'), '', 'utf-8');

    const actualCtxEp2 = buildCtx('actual-ordinal-bound', 1);
    const actualCtxEp3 = buildCtx('actual-ordinal-bound', 2);
    const orderLog: string[] = [];
    let summaryCalled = 0;

    registry.register({
      id: 'query_chapter_summary',
      description: 'spy summary',
      parameters: z.object({}).passthrough(),
      execute: async () => {
        summaryCalled += 1;
        orderLog.push(`preflight:summary#${summaryCalled}`);
        return {
          title: 'summary',
          output: '',
          metadata: {
            ok: true,
            summaries: [{ episodeId: 'ep1', generationStale: summaryCalled === 1 }],
          },
        };
      },
    });
    registry.register({
      id: 'build_world_snapshot',
      description: 'spy world snapshot',
      parameters: z.object({ projection: z.string() }).passthrough(),
      execute: async (input) => {
        const proj = String((input as { projection: string }).projection);
        orderLog.push(`fetch:${proj}`);
        if (proj === 'presence') {
          throw new Error('presence should be skipped under actual-ordinal-bound');
        }
        if (proj === 'state') {
          return {
            title: 'build_world_snapshot',
            output: '',
            metadata: {
              ok: true,
              projection: 'state',
              completeness: 'partial-unverified',
              time: actualCtxEp2.t,
              nativeChapterWorldSource: { projectId: 'native-p', valueSha256: 'sha-1' },
              snapshots: [
                {
                  at: null,
                  subjects: [{ subjectId: 'char-1', state: { hp: 90 }, issueCount: 0 }],
                },
              ],
            },
          };
        }
        return {
          title: 'build_world_snapshot',
          output: '',
          metadata: {
            ok: true,
            projection: 'cognition',
            completeness: 'qualified-sources',
            time: actualCtxEp2.t,
            nativeChapterWorldSource: { projectId: 'native-p', valueSha256: 'sha-1' },
            snapshot: {
              at: null,
              characters: [
                {
                  characterSubjectId: 'char-1',
                  facts: [{ path: '/secret', status: 'false_belief' }],
                },
              ],
            },
          },
        };
      },
    });

    const runChainMock = vi.fn().mockResolvedValue({
      status: 'completed',
      routeDecision: { decision: 'accept_as_truth', reason: 'ok' },
      reviewVerdict: 'pass',
      draftTitle: '第二章',
      draftWordCount: 1200,
      errors: [],
    });
    const ctxEp2 = {
      sessionId: 'sess-pre',
      projectPath: dir,
      abort: new AbortController().signal,
      nativeTurnReference: { originalRequestId: 'req-pre' },
      skillExecutor: {
        runChapterChain: runChainMock,
        runSubagent: vi.fn(),
        executeSkillByName: vi.fn(),
        runBackfill: vi.fn(async () => {
          orderLog.push('preflight:backfill');
          return { ok: true };
        }),
        qualifyChapterLanding: vi.fn(async () => true),
        observeNativeChapterWorldSource: vi.fn(async () => {
          orderLog.push('observe');
          return { state: 'present' as const, projectId: 'native-p', valueSha256: 'sha-1' };
        }),
        prepareChapterOperation: vi.fn(async () => {}),
        resolveNativeReadContext: vi.fn(async () => ({
          status: 'qualified' as const,
          context: actualCtxEp2,
        })),
      },
    };

    const writeChapterTool = await fixtureChapterTool();
    await writeChapterTool.execute(
      { episodeId: 'ep2', chapterBrief: { goal: '潜行查案' } },
      ctxEp2,
    );

    expect(orderLog.slice(0, 5)).toEqual([
      'preflight:summary#1',
      'preflight:backfill',
      'observe',
      'fetch:state',
      'fetch:cognition',
    ]);
    expect(orderLog).toContain('fetch:cognition');
    expect(orderLog).not.toContain('fetch:presence');

    const ep2Initial = runChainMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(ep2Initial['world_state_snapshot']).toBeDefined();
    expect(ep2Initial['cognition_snapshot']).toBeDefined();
    expect(ep2Initial['presence_signal']).toBeUndefined();
    expect(ep2Initial['world_preflight_warnings']).toEqual([
      expect.objectContaining({
        code: 'read-context-world-incomplete-projection',
        source: 'degraded-query',
      }),
    ]);

    // 第三章跑同项目：验证 settings_context 跨章字节一致，绝不混入动态快照
    const ctxEp3 = {
      ...ctxEp2,
      skillExecutor: {
        ...ctxEp2.skillExecutor,
        resolveNativeReadContext: vi.fn(async () => ({
          status: 'qualified' as const,
          context: actualCtxEp3,
        })),
      },
    };
    await writeChapterTool.execute(
      { episodeId: 'ep3', chapterBrief: { goal: '正面对峙' } },
      ctxEp3,
    );
    const ep3Initial = runChainMock.mock.calls[1]![1] as Record<string, unknown>;
    expect(ep2Initial['settings_context']).toBe(ep3Initial['settings_context']);
    expect(String(ep2Initial['settings_context'])).toContain('绝不可让主角失去理智黑化');
    expect(String(ep2Initial['settings_context'])).not.toContain('hp');
  });

  it('reads Option A+ v2 shards in loadChainProjectInput, invalidates stat signature on shard edit, and updates candidate_titles inside canon/outline.yaml without flattening root', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-v2-write-chapter-'));
    tempDirs.push(dir);
    const outlineYaml = yaml.stringify({
      novel: {
        chapters: [{ id: 'ch-1', title: '第一章', sort_order: 0 }],
      },
      episode_outlines: [{ id: 'ep-1', index: 0, title: '第一章' }],
    });
    const cardsYaml = yaml.stringify({
      asset_cards: [{ id: 'c-1', type: 'character', name: '林晚', tier: 'core' }],
      world_setting: { era: '现代都市' },
    });
    const scenesYaml = yaml.stringify({
      scene_graph: { scenes: [{ id: 's-1', title: '雨夜重逢', summary: '开场冲突' }] },
    });
    const promisesYaml = yaml.stringify({
      promise_registry: { promises: [] },
    });
    const sha = (s: string) => createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
    const canonDir = path.join(dir, 'canon');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(canonDir, { recursive: true });
    writeFileSync(path.join(canonDir, 'outline.yaml'), outlineYaml, 'utf-8');
    writeFileSync(path.join(canonDir, 'cards.yaml'), cardsYaml, 'utf-8');
    writeFileSync(path.join(canonDir, 'scenes.yaml'), scenesYaml, 'utf-8');
    writeFileSync(path.join(canonDir, 'promises.yaml'), promisesYaml, 'utf-8');
    writeFileSync(
      path.join(dir, 'project.yaml'),
      yaml.stringify({
        canon_layout_version: 2,
        meta: { id: 'p-v2', title: '分片项目' },
        creative_brief: { premise: '测试分片' },
        canon_shards: {
          outline: sha(outlineYaml),
          cards: sha(cardsYaml),
          scenes: sha(scenesYaml),
          promises: sha(promisesYaml),
        },
      }),
      'utf-8',
    );

    const loaded = await loadChainProjectInput(dir);
    expect(loaded).not.toBeNull();
    expect(loaded?.world_setting).toMatchObject({ era: '现代都市' });
    expect(loaded?.asset_cards).toHaveLength(1);
    expect(loaded?.scene_graph).toBeDefined();
    expect(loaded?.promise_registry).toBeDefined();
    expect(loaded?.novelChapters?.[0]?.id).toBe('ch-1');

    const sigBefore = getProjectYamlStatSignatureSync(dir);
    await persistCandidateTitlesToProjectYaml(dir, 'ch-1', ['备选标题A', '备选标题B']);
    const sigAfter = getProjectYamlStatSignatureSync(dir);
    expect(sigAfter).not.toBe(sigBefore);

    const rootRaw = yaml.parse(readFileSync(path.join(dir, 'project.yaml'), 'utf-8')) as Record<
      string,
      unknown
    >;
    expect(rootRaw.canon_layout_version).toBe(2);
    expect(rootRaw.novel).toBeUndefined();
    const updatedOutlineRaw = readFileSync(path.join(canonDir, 'outline.yaml'), 'utf-8');
    expect((rootRaw.canon_shards as Record<string, string>).outline).toBe(sha(updatedOutlineRaw));

    const assembled = readProjectDocumentAssembledSync(dir);
    expect(
      (assembled.novel as { chapters: Array<{ candidate_titles?: string[] }> }).chapters[0]
        ?.candidate_titles ?? [],
    ).toEqual(['备选标题A', '备选标题B']);
  });
});
