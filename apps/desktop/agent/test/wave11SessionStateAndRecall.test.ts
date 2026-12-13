import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn } from '../src/tool/remote';
import {
  loadMentionSignalsForLeader,
  loadSettingCoverageForLeader,
  loadStructureIssuesForLeader,
  readProjectYamlOnce,
} from '../src/runtime/workflow/leaderContextLoaders';
import { fetchRecentMentionSignalsViaTool } from '../src/nodes/mention-query';
import {
  fetchKaoguCoverageForExam,
  invalidateKaoguCoverageCache,
} from '../src/runtime/researchRecommendation';
import { createSession, deleteSession, getSession } from '../src/agent/session';
import { appendSessionStateNote } from '../src/runtime/workflow/sessionStateNote';
import type { ToolContext } from '../src/types';
import { rmBestEffort } from './rmBestEffort';

function makeToolCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    sessionId: 'sess-w11-agent',
    projectPath: 'C:/fake-w11-project',
    abort: new AbortController().signal,
    ...overrides,
  };
}

describe('Wave 11 Track 3 — recall_story supplemental cold-start & unified facade metadata backfill', () => {
  beforeEach(() => {
    registry.__clearForTest();
    registerBuiltinTools();
  });

  afterEach(() => {
    setExecuteToolFn(undefined);
    registry.__clearForTest();
  });

  it('clears red-box unavailable telemetry when recall_story(mode="search") falls back to supplemental materials on cold-start / scope-pending', async () => {
    for (const scenario of [
      {
        name: '0-chapter cold-start',
        queryMeta: {
          ok: false,
          reason: 'read-context-unavailable:ancestor-unavailable',
          readContextStatus: 'unavailable',
          coldStartNoChapters: true,
          scopePending: false,
          narrativeReadUsage: {
            kind: 'story',
            status: 'unavailable',
            gaps: ['read-context-cold-start-no-chapters'],
          },
        },
        expectedColdStart: true,
      },
      {
        name: 'multi-chapter scope-pending',
        queryMeta: {
          ok: false,
          reason: 'read-context-unavailable:legacy-missing-evidence',
          readContextStatus: 'unavailable',
          coldStartNoChapters: false,
          scopePending: true,
          narrativeReadUsage: {
            kind: 'story',
            status: 'unavailable',
            gaps: ['read-context-scope-pending'],
          },
        },
        expectedColdStart: false,
      },
    ]) {
      setExecuteToolFn(async (toolId) => {
        if (toolId === 'query_story') {
          return {
            title: 'query_story',
            output: '本次阅读范围尚未确定。',
            metadata: scenario.queryMeta,
          };
        }
        if (toolId === 'material_library_read') {
          return {
            title: 'material_library_read',
            output: '## 补充命中：项目参考材料\n- `research/canal-notes.md`：明代漕运史料节选',
            metadata: { ok: true, hitCount: 2 },
          };
        }
        return { title: toolId, output: 'ok', metadata: { ok: true } };
      });

      const recall = registry.get('recall_story')!;
      const res = await recall.execute({ mode: 'search', query: '明代漕运' }, makeToolCtx());

      expect(res.metadata?.ok, scenario.name).toBe(true);
      expect(res.metadata?.narrativeReadUsage, scenario.name).toBeUndefined();
      expect(res.metadata?.readContextStatus, scenario.name).toBeUndefined();
      expect(res.metadata, scenario.name).toMatchObject({
        facadeToolId: 'recall_story',
        mode: 'search',
        query: '明代漕运',
        supplementalMaterialsOnly: true,
        supplementalMaterialsIncluded: true,
        supplementalMaterialHitCount: 2,
        count: 2,
        scopePending: true,
        coldStartNoChapters: scenario.expectedColdStart,
      });
      expect(res.output, scenario.name).toContain('明代漕运史料节选');
      expect(res.output, scenario.name).not.toContain('readContextChoices');
    }
  });

  it('never masks source-changed or real retrieval-unavailable faults with supplemental hits', async () => {
    // 1. source-changed
    setExecuteToolFn(async (toolId) => {
      if (toolId === 'query_story') {
        return {
          title: 'query_story',
          output: '项目元数据已更新（read-context-unavailable:source-changed）',
          metadata: {
            ok: false,
            reason: 'read-context-unavailable:source-changed',
            readContextStatus: 'unavailable',
            narrativeReadUsage: {
              kind: 'story',
              status: 'unavailable',
              gaps: ['read-context-source-changed'],
            },
          },
        };
      }
      if (toolId === 'material_library_read') {
        return {
          title: 'material_library_read',
          output: '考据命中',
          metadata: { ok: true, hitCount: 1 },
        };
      }
      return { title: toolId, output: 'ok', metadata: { ok: true } };
    });

    const recall = registry.get('recall_story')!;
    const driftRes = await recall.execute({ mode: 'search', query: '星轨' }, makeToolCtx());
    expect(driftRes.metadata?.ok).toBe(false);
    expect(driftRes.metadata?.reason).toBe('read-context-unavailable:source-changed');
    expect(driftRes.metadata?.readContextStatus).toBe('unavailable');

    // 2. Real infrastructure fault (retrieval-unavailable)
    setExecuteToolFn(async (toolId) => {
      if (toolId === 'query_story') {
        return {
          title: 'query_story',
          output: '索引数据库不可用',
          metadata: {
            ok: false,
            reason: 'retrieval-unavailable',
            narrativeReadUsage: {
              kind: 'story',
              status: 'unavailable',
              gaps: ['retrieval-unavailable'],
            },
          },
        };
      }
      if (toolId === 'material_library_read') {
        return {
          title: 'material_library_read',
          output: '考据命中',
          metadata: { ok: true, hitCount: 1 },
        };
      }
      return { title: toolId, output: 'ok', metadata: { ok: true } };
    });

    const faultRes = await recall.execute({ mode: 'search', query: '星轨' }, makeToolCtx());
    expect(faultRes.metadata?.ok).toBe(false);
    expect(faultRes.metadata?.narrativeReadUsage).toMatchObject({
      status: 'unavailable',
      gaps: ['retrieval-unavailable'],
    });
  });

  it('backfills stable mode and key locator metadata across all 11 recall_story modes and the other 5 facades', async () => {
    setExecuteToolFn(async (toolId, params) => {
      if (toolId === 'catalog_entries') {
        return {
          title: 'catalog_entries',
          output: '- char-1 · 主角',
          metadata: { ok: true, total: 1, rows: [{ entryId: 'char-1' }] },
        };
      }
      if (toolId === 'material_library_read') {
        const action = (params as { action?: string })?.action;
        return {
          title: 'material_library_read',
          output: action === 'read' ? '资料正文' : '- materials/lore.md',
          metadata: { ok: true, hitCount: 3, count: 3 },
        };
      }
      return { title: toolId, output: 'ok-body', metadata: { ok: true, count: 1 } };
    });

    const authorCtx = makeToolCtx({
      readContext: {
        pov: { kind: 'author' },
        h: { kind: 'whole-book-author-plan' },
        t: { kind: 'unknown', reason: 'none' },
      } as unknown as ToolContext['readContext'],
    });

    const recall = registry.get('recall_story')!;
    expect(
      (await recall.execute({ mode: 'search', query: '古塔' }, authorCtx)).metadata,
    ).toMatchObject({
      mode: 'search',
      query: '古塔',
      supplementalMaterialHitCount: 3,
    });
    expect(
      (await recall.execute({ mode: 'expand', evidenceHandle: 'ev-1', query: '古塔' }, authorCtx))
        .metadata,
    ).toMatchObject({
      mode: 'expand',
      evidenceHandle: 'ev-1',
      query: '古塔',
    });
    expect(
      (await recall.execute({ mode: 'catalog', entryType: 'character' }, authorCtx)).metadata,
    ).toMatchObject({
      mode: 'catalog',
      entryType: 'character',
      count: 1,
    });
    expect(
      (await recall.execute({ mode: 'entry', entryId: 'char-1' }, authorCtx)).metadata,
    ).toMatchObject({
      mode: 'entry',
      entryId: 'char-1',
    });
    expect(
      (await recall.execute({ mode: 'entries', entryIds: ['char-1'] }, authorCtx)).metadata,
    ).toMatchObject({
      mode: 'entries',
      entryIds: ['char-1'],
      count: 1,
    });
    expect(
      (await recall.execute({ mode: 'relations', entryId: 'char-1' }, authorCtx)).metadata,
    ).toMatchObject({
      mode: 'relations',
      entryId: 'char-1',
    });
    expect(
      (await recall.execute({ mode: 'relationship_graph', relationType: 'ally' }, authorCtx))
        .metadata,
    ).toMatchObject({
      mode: 'relationship_graph',
      relationType: 'ally',
    });
    expect(
      (await recall.execute({ mode: 'mentions', entryId: 'char-1', episodeId: 'ep-1' }, authorCtx))
        .metadata,
    ).toMatchObject({
      mode: 'mentions',
      entryId: 'char-1',
      episodeId: 'ep-1',
    });
    expect(
      (await recall.execute({ mode: 'memory', query: '约定' }, authorCtx)).metadata,
    ).toMatchObject({
      mode: 'memory',
      query: '约定',
    });
    expect((await recall.execute({ mode: 'materials' }, authorCtx)).metadata).toMatchObject({
      mode: 'materials',
      materialAction: 'list',
      count: 3,
    });
    expect(
      (await recall.execute({ mode: 'materials', query: '漕运' }, authorCtx)).metadata,
    ).toMatchObject({
      mode: 'materials',
      materialAction: 'search',
      query: '漕运',
    });
    expect(
      (await recall.execute({ mode: 'materials', materialPath: 'materials/lore.md' }, authorCtx))
        .metadata,
    ).toMatchObject({
      mode: 'materials',
      materialAction: 'read',
      materialPath: 'materials/lore.md',
    });
    expect(
      (await recall.execute({ mode: 'chapter_archive', episodeId: 'ep-1' }, authorCtx)).metadata,
    ).toMatchObject({
      mode: 'chapter_archive',
      episodeId: 'ep-1',
    });

    // Other 5 facades
    const readChapters = registry.get('read_chapters')!;
    expect(
      (await readChapters.execute({ mode: 'full_text', chapterId: 'ch-0001' }, authorCtx)).metadata,
    ).toMatchObject({
      mode: 'full_text',
      chapterId: 'ch-0001',
      count: 1,
    });

    const inspectWorld = registry.get('inspect_world')!;
    expect(
      (await inspectWorld.execute({ mode: 'state', subjectId: 'char-1' }, authorCtx)).metadata,
    ).toMatchObject({
      mode: 'state',
      subjectId: 'char-1',
      entryId: 'char-1',
    });

    const inspectPlot = registry.get('inspect_plot')!;
    expect(
      (await inspectPlot.execute({ mode: 'episodes', episodeId: 'ep-1' }, authorCtx)).metadata,
    ).toMatchObject({
      mode: 'episodes',
      episodeId: 'ep-1',
    });

    const inspectAtlas = registry.get('inspect_atlas')!;
    expect(
      (await inspectAtlas.execute({ mode: 'read', collection: 'maps' }, authorCtx)).metadata,
    ).toMatchObject({
      mode: 'read',
      collection: 'maps',
    });

    const searchCraft = registry.get('search_craft')!;
    expect(
      (await searchCraft.execute({ mode: 'read', slug: 'pacing-basics' }, authorCtx)).metadata,
    ).toMatchObject({
      mode: 'read',
      slug: 'pacing-basics',
    });
  });
});

describe('Wave 11 Track 3 — session_state_note false errors eliminated & real sessionId propagated', () => {
  let tmpDir = '';

  beforeEach(() => {
    registry.__clearForTest();
    invalidateKaoguCoverageCache();
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'closure-w11-state-'));
  });

  afterEach(() => {
    registry.__clearForTest();
    invalidateKaoguCoverageCache();
    rmBestEffort(tmpDir);
  });

  it('treats scene_graph === undefined as valid empty prep state while preserving degraded null for malformed non-objects', async () => {
    writeFileSync(
      path.join(tmpDir, 'project.yaml'),
      [
        'schema_version: 2',
        'meta:',
        '  id: empty-w11',
        '  name: 新书空项目',
        'novel:',
        '  chapters: []',
      ].join('\n'),
      'utf8',
    );
    const validYaml = await readProjectYamlOnce(tmpDir);
    expect(await loadStructureIssuesForLeader(tmpDir, validYaml)).toEqual({ top: [], total: 0 });
    expect(await loadSettingCoverageForLeader(tmpDir, validYaml)).toEqual({
      top: [],
      total: 0,
      characterCardCount: 0,
    });

    // Malformed scene_graph: null or primitive -> MUST still return null (real degraded alert)
    writeFileSync(
      path.join(tmpDir, 'project.yaml'),
      ['schema_version: 2', 'meta:', '  id: broken-w11', 'scene_graph: "corrupted-string"'].join(
        '\n',
      ),
      'utf8',
    );
    const brokenYaml = await readProjectYamlOnce(tmpDir);
    expect(await loadStructureIssuesForLeader(tmpDir, brokenYaml)).toBeNull();
    expect(await loadSettingCoverageForLeader(tmpDir, brokenYaml)).toBeNull();
  });

  it('propagates real sessionId & nativeTurnReference to query_mentions and classifies unselected scope as prep_no_scope/silent', async () => {
    const capturedContexts: ToolContext[] = [];
    let mockResponseMeta: Record<string, unknown> = {
      ok: false,
      reason: 'read-context-original-required',
    };
    registry.register({
      id: 'query_mentions',
      description: 'mock query_mentions',
      parameters: z.object({}),
      execute: async (_params, ctx) => {
        capturedContexts.push(ctx);
        return { title: 'query_mentions', output: '', metadata: mockResponseMeta };
      },
    });

    const ref = { sessionId: 'sess-real-42', originalRequestId: 'req-42' };

    // 1. Pre-probe refused with read-context-original-required -> prep_no_scope -> silent
    const fetchedOriginalReq = await fetchRecentMentionSignalsViaTool(tmpDir, {
      sessionId: 'sess-real-42',
      nativeTurnReference: ref,
    });
    expect(fetchedOriginalReq).toEqual({
      kind: 'prep_no_scope',
      reason: 'read-context-original-required',
    });
    expect(capturedContexts[0]?.sessionId).toBe('sess-real-42');
    expect(capturedContexts[0]?.nativeTurnReference).toEqual(ref);

    const segOriginalReq = await loadMentionSignalsForLeader(tmpDir, {
      sessionId: 'sess-real-42',
      nativeTurnReference: ref,
    });
    expect(segOriginalReq).toEqual({ kind: 'silent' });

    // 2. read-context-cold-start-no-chapters / read-context-scope-pending -> prep_no_scope
    for (const reason of ['read-context-cold-start-no-chapters', 'read-context-scope-pending']) {
      mockResponseMeta = { ok: false, reason, readContextStatus: 'unavailable' };
      const fetched = await fetchRecentMentionSignalsViaTool(tmpDir, { sessionId: 'sess-real-42' });
      expect(fetched).toEqual({ kind: 'prep_no_scope', reason });
    }

    // 3. 0-chapter short-circuit avoids unnecessary IPC call and returns prep_no_scope
    const beforeCount = capturedContexts.length;
    const fetchedZero = await fetchRecentMentionSignalsViaTool(tmpDir, {
      sessionId: 'sess-real-42',
      chapterCount: 0,
    });
    expect(fetchedZero).toEqual({
      kind: 'prep_no_scope',
      reason: 'read-context-cold-start-no-chapters',
    });
    expect(capturedContexts.length).toBe(beforeCount);

    // 4. Real failure (or source-changed) STILL returns unavailable -> degraded
    mockResponseMeta = { ok: false, reason: 'db-corrupt' };
    expect(await loadMentionSignalsForLeader(tmpDir, { sessionId: 'sess-real-42' })).toEqual({
      kind: 'degraded',
    });
  });

  it('propagates real sessionId in fetchKaoguCoverageForExam instead of empty string', async () => {
    let seenSessionId: string | undefined;
    registry.register({
      id: 'query_craft',
      description: 'mock query_craft',
      parameters: z.object({}),
      execute: async (_params, ctx) => {
        seenSessionId = ctx.sessionId;
        return { title: 'query_craft', output: '考据命中', metadata: { ok: true, count: 1 } };
      },
    });

    const res = await fetchKaoguCoverageForExam(tmpDir, '明代锦衣卫官制考据', 2000, {
      sessionId: 'sess-kaogu-99',
    });
    expect(res.coverage).toBe('考据命中');
    expect(seenSessionId).toBe('sess-kaogu-99');
  });

  it('appendSessionStateNote injects zero false errors on a valid 0-chapter empty project', async () => {
    writeFileSync(
      path.join(tmpDir, 'project.yaml'),
      [
        'schema_version: 2',
        'meta:',
        '  id: empty-note-w11',
        '  name: 全新空项目',
        'creative_brief:',
        '  raw_requirement: 写一部赛博唐朝悬疑长篇',
        'novel:',
        '  chapters: []',
      ].join('\n'),
      'utf8',
    );

    let craftSessionId: string | undefined;
    registry.register({
      id: 'query_craft',
      description: 'mock query_craft',
      parameters: z.object({}),
      execute: async (_params, ctx) => {
        craftSessionId = ctx.sessionId;
        return { title: 'query_craft', output: '', metadata: { ok: true, count: 0 } };
      },
    });
    registry.register({
      id: 'query_mentions',
      description: 'mock query_mentions',
      parameters: z.object({}),
      execute: async () => ({
        title: 'query_mentions',
        output: '',
        metadata: { ok: false, reason: 'read-context-original-required' },
      }),
    });

    const session = createSession({
      id: 'sess-empty-w11',
      agentName: 'writer',
      projectPath: tmpDir,
      permissionMode: 'execution',
      behaviorMode: 'execute',
    });
    session.messages.push({
      id: 'm1',
      role: 'user',
      content: '我想先聊聊世界观',
      timestamp: Date.now(),
    });

    try {
      await appendSessionStateNote(
        session,
        { entries: [], warnings: [] },
        vi.fn(async () => ({ content: '{}', finishReason: 'stop' })) as never,
        undefined,
        false,
        { signal: new AbortController().signal },
      );

      const stored = getSession(session.id);
      const noteMsg = stored?.messages.find((m) => m.kind === 'session_state_note');
      expect(noteMsg).toBeDefined();
      expect(noteMsg!.content).not.toContain('设定覆盖检查暂不可用');
      expect(noteMsg!.content).not.toContain('结构校验暂不可用');
      expect(noteMsg!.content).not.toContain('出场账对拍信号：暂不可用');
      expect(craftSessionId).toBe('sess-empty-w11');
    } finally {
      deleteSession(session.id);
    }
  });
});
