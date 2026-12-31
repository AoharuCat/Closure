import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const TEST_HOME = vi.hoisted(() => {
  const fsMod = process.getBuiltinModule('node:fs');
  const pathMod = process.getBuiltinModule('node:path');
  const osMod = process.getBuiltinModule('node:os');
  return fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'closure-cw-reextract-home-'));
});
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const redirected = { ...actual, homedir: () => TEST_HOME };
  return { ...redirected, default: redirected };
});

import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import {
  clearChapterDerivationStale,
  markChapterDerivationStale,
} from '@closure/storage-engine/db/chapterDerivationState';
import { upsertEpisodeMentions } from '@closure/storage-engine/db/mentionLedgerRepository';
import {
  insertWorldSlice,
  listChapterSummaries,
  publishWorldGeneration,
  readChapterSummaryGeneration,
} from '../../main/db/worldStateRepository';
import { resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';
import { readSourceUpdateStageState } from '../../main/runtime/sourceUpdates/sourceUpdateProducer';
import { hasChapterEvidenceBasisJson } from '../../main/runtime/sourceUpdates/mentionReconcileState';
import { chapterWriteHandler } from '../../main/ipc/toolHandlers/chapterHandlers';
import {
  isAuthorizedInternalReExtractWrite,
  runWithActiveReExtractChapterScope,
} from '../../main/runtime/piDurable/syncChapterStateParentScope';
import {
  backfillSkipWorldExtractionStats,
  ensureEpisodeSummaryMaterializedBestEffort,
  finalizeReExtractedChapterPostWriteHelper,
  loadPublishedEpisodeWorldEventsArtifact,
} from '../../main/ipc/reExtractHostBridge';
import { listStaleChaptersForProject } from '../../main/ipc/closureChainIpc';
import { rmBestEffort } from '../piDurable/piDurableFixture';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});
afterAll(() => {
  try {
    closeDb();
  } catch {
    /* ignore */
  }
  rmBestEffort(TEST_HOME);
});

function createTempProject(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-cw-reextract-'));
  allowPath(dir);
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  cleanup.push(() => {
    try {
      closeDb();
    } catch {
      /* ignore */
    }
    revokePath(dir);
    rmBestEffort(dir);
  });
  const doc = createEmptyProjectDocument(name);
  doc.episode_outlines = [
    { id: 'ep-1', index: 0, title: '第一集', summary: '开篇', sceneRefs: ['sc-1'] },
    { id: 'ep-2', index: 1, title: '第二集', summary: '推进', sceneRefs: [] },
    { id: 'ep-3', index: 2, title: '第三集', summary: '转折', sceneRefs: [] },
    { id: 'ep-4', index: 3, title: '第四集', summary: '冲突', sceneRefs: [] },
    { id: 'ep-5', index: 4, title: '第五集', summary: '雨夜破局', sceneRefs: ['sc-5'] },
  ] as never;
  doc.scene_graph = {
    nodes: [
      {
        id: 'sc-5',
        episodeId: 'ep-5',
        title: '雨夜交锋',
        summary: '主角在旧码头摊牌',
        storyTime: 4,
        presentationOrder: { chapter: 4, pos: 0 },
        placement: { status: 'scheduled', episodeIds: ['ep-5'], orderInChapter: 0, span: 'single' },
        role: 'core-anchor',
        lineTags: ['line-main'],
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
    updatedBy: 'agent',
  } as never;
  saveProject(dir, doc);
  return dir;
}

describe('chapter_write auto-registration and reExtractChapter summary sync', () => {
  it('auto-registers a brand-new chapter written via chapter_write into novel.chapters with inferred order and episode binding', async () => {
    const projectDir = createTempProject('Auto Register Ch05');
    const markdown = '# 雨夜破局\n\n雨水砸在铁皮棚顶上，林清越推开了木门。\n';

    const res = await chapterWriteHandler({
      params: { chapterId: '第05章', content: markdown },
      projectDir,
      sessionId: 'sess-ch-write',
      abort: new AbortController().signal,
    });
    expect(res.output).toContain('已写入并保存');

    const reloaded = loadProject(projectDir);
    const entry = reloaded?.novel?.chapters.find((c) => c.id === '第05章');
    expect(entry).toBeDefined();
    expect(entry?.title).toBe('雨夜破局');
    expect(entry?.sort_order).toBe(4);
    expect(entry?.episodeRefs).toEqual(['ep-5']);
    expect(entry?.sceneSpanBindings?.map((b) => b.sceneId)).toEqual(['sc-5']);
    expect(entry?.sections[0]?.content_file).toBe('chapters/第05章.md');

    // Re-writing the same chapter stays idempotent (no duplicate entry in novel.chapters).
    await chapterWriteHandler({
      params: { chapterId: '第05章', content: `${markdown}\n风声渐紧。` },
      projectDir,
      sessionId: 'sess-ch-write',
      abort: new AbortController().signal,
    });
    const afterSecond = loadProject(projectDir);
    expect(afterSecond?.novel?.chapters.filter((c) => c.id === '第05章')).toHaveLength(1);
  });

  it('authorizes only the 4 internal derived-write tools inside runWithActiveReExtractChapterScope for the exact canonical project', () => {
    const projectDir = createTempProject('ReExtract Scope Guard');
    const foreignDir = path.join(tmpdir(), 'closure-foreign-project-scope');

    expect(isAuthorizedInternalReExtractWrite('materialize_chapter_summary', projectDir)).toBe(
      false,
    );

    runWithActiveReExtractChapterScope(
      { projectPath: projectDir, sessionId: 'reextract-stub-1', source: 're-extract-chapter' },
      () => {
        expect(isAuthorizedInternalReExtractWrite('materialize_chapter_summary', projectDir)).toBe(
          true,
        );
        expect(isAuthorizedInternalReExtractWrite('relationship_graph_apply', projectDir)).toBe(
          true,
        );
        expect(isAuthorizedInternalReExtractWrite('promise_ledger_update', projectDir)).toBe(true);
        expect(isAuthorizedInternalReExtractWrite('arc_ledger_update', projectDir)).toBe(true);
        // Non-allowlisted tools and foreign project paths stay strictly fail-closed.
        expect(isAuthorizedInternalReExtractWrite('chapter_write', projectDir)).toBe(false);
        expect(isAuthorizedInternalReExtractWrite('write_file', projectDir)).toBe(false);
        expect(isAuthorizedInternalReExtractWrite('materialize_chapter_summary', foreignDir)).toBe(
          false,
        );
      },
    );

    expect(isAuthorizedInternalReExtractWrite('materialize_chapter_summary', projectDir)).toBe(
      false,
    );
  });

  it('materializes missing closure_chapter_summary row in finalizeReExtractedChapterPostWriteHelper', async () => {
    const projectDir = createTempProject('ReExtract Summary Fallback');
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch04.md'),
      '# 第四章\n\n他在雾中收回长剑。\n',
      'utf8',
    );
    getDb();
    const projectId = ensureProject({
      name: 'ReExtract Summary Fallback',
      type: 'novel',
      localFingerprint: path.resolve(projectDir),
      path: path.resolve(projectDir),
    }).projectId;
    expect(listChapterSummaries(projectId)).toHaveLength(0);

    const clearChapterStale = vi.fn(async () => undefined);
    await finalizeReExtractedChapterPostWriteHelper({
      projectPath: projectDir,
      chapterId: 'ch04',
      episodeId: 'ep-4',
      autonomy: 'auto',
      result: { ok: true, chapterId: 'ch04', episodeId: 'ep-4' },
      refreshPrefix: 're_extract',
      onRecordSelfEvolution: () => ({ forwardedCount: 0, skippedCount: 0, outcomes: [] }),
      clearChapterStale,
    });

    const summaries = listChapterSummaries(projectId);
    expect(summaries.some((s) => s.episodeId === 'ep-4')).toBe(true);
    expect(clearChapterStale).toHaveBeenCalledWith(projectDir, 'ch04');
  });

  it('clears conservative mention-degraded stale dot after clean sync watermark and re-flags if re-degraded or re-edited', async () => {
    const projectDir = createTempProject('Conservative Mention Reconcile');
    await chapterWriteHandler({
      params: { chapterId: 'ch04', content: '# 第四章\n\n正文。\n' },
      projectDir,
      sessionId: 'sess-stale-dot',
      abort: new AbortController().signal,
    });
    getDb();
    const projectId = ensureProject({
      name: 'Conservative Mention Reconcile',
      type: 'novel',
      localFingerprint: path.resolve(projectDir),
      path: path.resolve(projectDir),
    }).projectId;

    getDb()
      .prepare(
        `INSERT INTO closure_chapter_summary
          (project_id, episode_id, episode_index, summary, token_estimate, truncated, patch_rowid_high, generation)
         VALUES (?, 'ep-4', 3, ?, 10, 0, 0, 1)`,
      )
      .run(projectId, JSON.stringify({ episodeId: 'ep-4', episodeIndex: 3, truncated: false }));

    upsertEpisodeMentions(projectId, 'ep-4', [
      {
        entryId: 'char-a',
        presence: 'present',
        declared: 0,
        presenceShot: 1,
        coarseHit: 1,
        planLinked: 0,
        coarseCount: 2,
        stateChanged: 0,
        source: 'conservative',
      },
    ]);

    // Before a clean sync clear watermark, conservative mention stays flagged.
    const beforeClear = await listStaleChaptersForProject(projectDir);
    expect(beforeClear).toHaveLength(1);
    expect(beforeClear[0]?.staleReasons).toContain('mention-degraded');

    // Recording clean sync clear watermark >= SQLite UTC mention timestamp clears the stale dot.
    expect(
      clearChapterDerivationStale(projectDir, 'ch04', {
        forceRecordClear: true,
        nowMs: Date.now() + 5_000,
      }),
    ).toBe(true);
    expect(await listStaleChaptersForProject(projectDir)).toEqual([]);

    // Re-editing the chapter marks derivation stale again -> both reasons resurface.
    markChapterDerivationStale(projectDir, 'ch04', {
      reason: 'manual-edit',
      nowMs: Date.now() + 10_000,
    });
    const afterEdit = await listStaleChaptersForProject(projectDir);
    expect(afterEdit).toHaveLength(1);
    expect(afterEdit[0]?.staleReasons).toEqual(
      expect.arrayContaining(['mention-degraded', 'derivation-stale']),
    );
  });

  it('backfills published world_state.events on skipWorldExtraction and materializes missing ep-5 summary without explicit episodeId', async () => {
    const projectDir = createTempProject('Published Events Backfill');
    await chapterWriteHandler({
      params: { chapterId: 'ch02', content: '# 第二章\n\n推进。\n' },
      projectDir,
      sessionId: 'sess-backfill',
      abort: new AbortController().signal,
    });
    await chapterWriteHandler({
      params: { chapterId: 'ch05', content: '# 第五章\n\n雨夜摊牌。\n' },
      projectDir,
      sessionId: 'sess-backfill',
      abort: new AbortController().signal,
    });
    getDb();
    const projectId = ensureProject({
      name: 'Published Events Backfill',
      type: 'novel',
      localFingerprint: path.resolve(projectDir),
      path: path.resolve(projectDir),
    }).projectId;

    insertWorldSlice(
      projectId,
      {
        id: 'slice-ep-2-1',
        storyTime: 2,
        kind: 'episode',
        title: '第二集事件',
        summary: '推进',
        episodeId: 'ep-2',
      },
      [
        {
          subjectId: 'char-hero',
          axis: 'physical',
          path: 'location',
          op: 'replace',
          value: '旧码头',
        },
      ],
      [{ id: 'char-hero', type: 'character', sourceCardId: 'card-hero', firstSeenStoryTime: 1 }],
      'derived',
    );

    const artifact = loadPublishedEpisodeWorldEventsArtifact(projectDir, 'ch02', 'ep-2');
    expect(artifact).toMatchObject({
      totalPatches: 1,
      totalSubjects: 1,
      writeErrors: [],
      backfilledFromPublished: true,
    });
    expect(artifact?.writes).toHaveLength(1);
    expect(artifact?.writes[0]?.sliceId).toBe('slice-ep-2-1');

    const reExtractResult = {
      ok: true,
      chapterId: 'ch02',
      episodeId: 'ep-2',
      stats: { worldWrites: 0, worldPatches: 0, mentionRows: 1, summaryMaterialized: true },
    };
    backfillSkipWorldExtractionStats(projectDir, 'ch02', 'ep-2', reExtractResult as never);
    expect(reExtractResult.stats.worldWrites).toBe(1);
    expect(reExtractResult.stats.worldPatches).toBe(1);

    expect(listChapterSummaries(projectId).some((s) => s.episodeId === 'ep-5')).toBe(false);
    await ensureEpisodeSummaryMaterializedBestEffort({
      projectPath: projectDir,
      chapterId: 'ch05',
      logLabel: 'test-backfill',
    });
    expect(listChapterSummaries(projectId).some((s) => s.episodeId === 'ep-5')).toBe(true);
  });

  it('aligns chapter badge and source-update catalog after clean sync + basis_json repair, and re-flags both on prose edit', async () => {
    const projectDir = createTempProject('BUG-P1-22 Parity');
    const doc = loadProject(projectDir)!;
    doc.promise_registry = { promises: [], beats: [] } as never;
    saveProject(projectDir, doc);

    await chapterWriteHandler({
      params: { chapterId: 'ch04', content: '# 第四章\n\n雾色初合，长剑归鞘。\n' },
      projectDir,
      sessionId: 'sess-parity',
      abort: new AbortController().signal,
    });
    getDb();
    const projectId = ensureProject({
      name: 'BUG-P1-22 Parity',
      type: 'novel',
      localFingerprint: path.resolve(projectDir),
      path: path.resolve(projectDir),
    }).projectId;
    const identity = resolveProjectWorkIdentity(projectDir);
    expect(identity.ok).toBe(true);
    if (!identity.ok) return;
    const work = identity.identity;
    const raw = readFileSync(path.join(projectDir, 'chapters', 'ch04.md'));

    publishWorldGeneration(
      projectId,
      'ep-4',
      [
        {
          slice: { id: 'slice-ep-4-1', episodeId: 'ep-4', storyTime: 4, title: '雾中收剑' },
          patches: [
            {
              subjectId: 'char-hero',
              axis: 'physical',
              path: 'location',
              op: 'replace',
              value: '古渡口',
            },
          ],
          subjects: [{ id: 'char-hero', type: 'character', name: '林清越', firstSeenStoryTime: 1 }],
        },
      ],
      {
        physical: { outcome: 'succeeded', patchCount: 1, subjectCount: 1 },
        cognitive: { outcome: 'succeeded', patchCount: 0, subjectCount: 0 },
        emotional: { outcome: 'succeeded', patchCount: 0, subjectCount: 0 },
        relational: { outcome: 'succeeded', patchCount: 0, subjectCount: 0 },
        factional: { outcome: 'succeeded', patchCount: 0, subjectCount: 0 },
      },
      {
        basis: {
          sourceRefs: [
            {
              work,
              domain: 'chapter-file',
              sourceId: 'ch04',
              clock: 'chapter-file-sha',
              revision: createHash('sha256').update(raw).digest('hex'),
            },
          ],
        },
      },
    );

    // Seed a legacy weak summary row (no chapter-file / world-generation ref) + conservative mention.
    const weakBasis = JSON.stringify({
      sourceRefs: [
        {
          work,
          domain: 'project-document',
          sourceId: 'project.yaml',
          clock: 'project-document-version',
          revision: '1',
        },
      ],
    });
    getDb()
      .prepare(
        `INSERT INTO closure_chapter_summary
          (project_id, episode_id, episode_index, summary, token_estimate, truncated, patch_rowid_high, generation, basis_json)
         VALUES (?, 'ep-4', 3, ?, 10, 0, 0, 1, ?)`,
      )
      .run(
        projectId,
        JSON.stringify({ episodeId: 'ep-4', episodeIndex: 3, truncated: false }),
        weakBasis,
      );

    upsertEpisodeMentions(projectId, 'ep-4', [
      {
        entryId: 'char-hero',
        presence: 'present',
        declared: 0,
        presenceShot: 1,
        coarseHit: 1,
        planLinked: 0,
        coarseCount: 1,
        stateChanged: 0,
        source: 'conservative',
      },
    ]);

    // Before repair + clean sync watermark, both surfaces report stale / unverified.
    expect(
      hasChapterEvidenceBasisJson(readChapterSummaryGeneration(projectId, 'ep-4')?.basisJson),
    ).toBe(false);
    expect(await listStaleChaptersForProject(projectDir)).toHaveLength(1);
    const before = (await readSourceUpdateStageState(projectDir, projectId, ['ep-4']))[0]!;
    expect(before.summary.status).toBe('unverified');
    expect(before.mention.status).toBe('stale');

    // ensureEpisodeSummaryMaterializedBestEffort upgrades the weak basis_json to a real world-generation ref.
    const repaired = await ensureEpisodeSummaryMaterializedBestEffort({
      projectPath: projectDir,
      chapterId: 'ch04',
      episodeId: 'ep-4',
      logLabel: 'test-basis-repair',
    });
    expect(repaired).toBe(true);
    expect(
      hasChapterEvidenceBasisJson(readChapterSummaryGeneration(projectId, 'ep-4')?.basisJson),
    ).toBe(true);

    // Clean sync clear watermark >= conservative mention timestamp reconciles BOTH surfaces to current.
    expect(
      clearChapterDerivationStale(projectDir, 'ch04', {
        forceRecordClear: true,
        nowMs: Date.now() + 5_000,
      }),
    ).toBe(true);
    expect(await listStaleChaptersForProject(projectDir)).toEqual([]);
    const clean = (await readSourceUpdateStageState(projectDir, projectId, ['ep-4']))[0]!;
    expect(clean.world.status).toBe('current');
    expect(clean.summary.status).toBe('current');
    expect(clean.mention.status).toBe('current');
    expect(clean.promise.status).toBe('current');
    expect(clean.arc.status).toBe('current');
    expect(clean['story-sync'].status).toBe('current');
    expect(clean.atlas.status).toBe('current');
    expect(clean['world-sim'].status).toBe('current');

    // Genuine prose edit flips BOTH chapter badge and source-update catalog back to stale.
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch04.md'),
      '# 第四章\n\n雾色初合，长剑折断在古渡口。\n',
      'utf8',
    );
    markChapterDerivationStale(projectDir, 'ch04', {
      reason: 'manual-edit',
      nowMs: Date.now() + 10_000,
    });
    expect(await listStaleChaptersForProject(projectDir)).toHaveLength(1);
    const drifted = (await readSourceUpdateStageState(projectDir, projectId, ['ep-4']))[0]!;
    expect(drifted.world.status).toBe('stale');
    expect(drifted.summary.status).toBe('stale');
    expect(drifted.mention.status).toBe('stale');
    expect(drifted.promise.status).toBe('stale');
    expect(drifted.arc.status).toBe('stale');
    expect(drifted['story-sync'].status).toBe('stale');
    expect(drifted.atlas.status).toBe('stale');
  });
});
