import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () =>
    `${process.env.TEMP ?? process.env.TMP ?? '/tmp'}/summary-basis-vec-timeout-${globalThis.crypto.randomUUID()}`,
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const value = { ...actual, homedir: () => TEST_HOME };
  return { ...value, default: value };
});

vi.mock('electron', () => ({
  app: { getPath: () => TEST_HOME, isPackaged: false },
  ipcMain: { handle: vi.fn() },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveModel: () => {
    throw new Error('no model allowed');
  },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { RetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import {
  materializeChapterSummaryCore,
  waitForSummaryIndexQueue,
} from '../main/db/worldStateMaterialize';
import {
  publishWorldGeneration,
  readChapterSummaryGeneration,
} from '../main/db/worldStateRepository';
import { observeSourceLive, qualifyDerived } from '../main/fs/sourceObserver';
import { readSourceUpdateStageState } from '../main/runtime/sourceUpdates/sourceUpdateProducer';
import { searchClosure } from '../main/db/closureRetrieval';
import { reindexChapter } from '../main/db/chapterChunkIndexer';
import {
  LOCAL_EMBEDDING_QUERY_TIMEOUT_MS,
  runTrackedBoundedVectorSearch,
  type TrackedVectorHostLike,
} from '../main/db/vectorQueryTimeoutHelper';
import {
  closeVectorIntegration,
  deterministicUnitVector,
  installSyntheticVectorOwner,
} from './helpers/syntheticVectorOwner';

const ALL_AXES: Parameters<typeof publishWorldGeneration>[3] = {
  physical: { outcome: 'succeeded', patchCount: 1 },
  cognitive: { outcome: 'succeeded', patchCount: 0 },
  emotional: { outcome: 'succeeded', patchCount: 0 },
  relational: { outcome: 'succeeded', patchCount: 0 },
  factional: { outcome: 'succeeded', patchCount: 0 },
};

function makeProject(chapterCount = 6) {
  const root = path.join(TEST_HOME, `book-${globalThis.crypto.randomUUID()}`);
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  const doc = createEmptyProjectDocument('SixChapterBook', 'novel');
  Object.assign(doc, {
    episode_outlines: Array.from({ length: chapterCount }, (_, idx) => ({
      id: `ep-${idx + 1}`,
      index: idx + 1,
      title: `第${idx + 1}章`,
    })),
    novel: {
      chapters: Array.from({ length: chapterCount }, (_, idx) => ({
        id: `ch-${idx + 1}`,
        title: `第${idx + 1}章`,
        sort_order: idx,
        sections: [
          { id: `sec-${idx + 1}`, sort_order: 0, content_file: `chapters/ch-${idx + 1}.md` },
        ],
      })),
    },
  });
  saveProject(root, doc);
  ensureProject({ name: 'SixChapterBook', type: 'novel', path: root, localFingerprint: root });
  const reg = getProject(path.resolve(root))!;
  for (let i = 1; i <= chapterCount; i += 1) {
    writeFileSync(
      path.join(root, 'chapters', `ch-${i}.md`),
      `# 第${i}章\n\n沈砚巡查黑塔第${i}层。`,
      'utf-8',
    );
  }
  return {
    root,
    projectId: reg.projectId,
    work: { namespace: 'project' as const, registryId: reg.projectId, workId: doc.meta.id },
  };
}

function makeWrite(
  ep: string,
  storyTime: number,
): Parameters<typeof publishWorldGeneration>[2][number] {
  return {
    slice: { id: `${ep}:${storyTime}`, storyTime, title: `t${storyTime}`, episodeId: ep },
    patches: [
      {
        subjectId: 'character:shen-yan',
        path: '/hp',
        op: 'replace',
        value: 100 - storyTime,
        axis: 'physical',
      },
    ],
    subjects: [
      { id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: storyTime },
    ],
  };
}

describe('chapter summary basis closure & query_story bounded vector timeout', () => {
  beforeEach(() => {
    closeDb();
    mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
    getDb();
  });

  afterEach(async () => {
    await closeVectorIntegration();
    closeDb();
  });

  afterAll(() => {
    rmBestEffort(TEST_HOME);
  });

  it('keeps Ch 1..6 summaries current when preparing Ch 7 bumps project.yaml, while failing closed on ABA/edit/remap', async () => {
    const { root, projectId, work } = makeProject(6);
    for (let i = 1; i <= 6; i += 1) {
      const epId = `ep-${i}`;
      const chId = `ch-${i}`;
      const docObs = observeSourceLive(root, {
        work,
        domain: 'project-document',
        sourceId: 'project.yaml',
      });
      const chObs = observeSourceLive(root, { work, domain: 'chapter-file', sourceId: chId });
      expect(docObs.ok && chObs.ok).toBe(true);
      if (!docObs.ok || !chObs.ok) throw new Error('expected live observations');
      publishWorldGeneration(projectId, epId, [makeWrite(epId, i * 10)], ALL_AXES, {
        basis: { sourceRefs: [docObs.observation.ref, chObs.observation.ref] },
      });
      await materializeChapterSummaryCore(projectId, root, epId, { resolveModel: () => null });
      await waitForSummaryIndexQueue();
      const row = readChapterSummaryGeneration(projectId, epId);
      const domains = (
        JSON.parse(row!.basisJson!) as { sourceRefs: Array<{ domain: string }> }
      ).sourceRefs.map((r) => r.domain);
      expect(domains).toContain('chapter-file');
      expect(domains).toContain('world-generation');
      expect(domains).not.toContain('world-projection');
    }

    // Prepare Ch 7: add ep-7 + ch-7 and advance meta.version in project.yaml.
    const doc = loadProject(root)!;
    const prevVersion =
      typeof (doc.meta as { version?: unknown }).version === 'number'
        ? (doc.meta as { version: number }).version
        : 0;
    (doc.meta as { version: number }).version = prevVersion + 1;
    (doc.episode_outlines as Array<Record<string, unknown>>).push({
      id: 'ep-7',
      index: 7,
      title: '第7章',
    });
    (doc.novel as { chapters: Array<Record<string, unknown>> }).chapters.push({
      id: 'ch-7',
      title: '第7章',
      sort_order: 6,
      sections: [{ id: 'sec-7', sort_order: 0, content_file: 'chapters/ch-7.md' }],
    });
    saveProject(root, doc);

    const states = await readSourceUpdateStageState(root, projectId, [
      'ep-1',
      'ep-2',
      'ep-3',
      'ep-4',
      'ep-5',
      'ep-6',
    ]);
    for (const s of states) {
      expect(s.world.status).toBe('current');
      expect(s.summary.status).toBe('current');
      expect(s.promise.status).toBe('current');
      expect(s.arc.status).toBe('current');
      expect(s['story-sync'].status).toBe('current');
      expect(s.atlas.status).toBe('current');
    }

    // Real edit to ch-3 prose must immediately mark ep-3 stale while ep-1 remains current.
    writeFileSync(path.join(root, 'chapters', 'ch-3.md'), '# 第3章\n\n改写后的正文。', 'utf-8');
    expect(
      (
        await qualifyDerived({
          projectPath: root,
          product: { work, domain: 'chapter-summary', sourceId: 'ep-3' },
        })
      ).status,
    ).toBe('stale');
    expect(
      (
        await qualifyDerived({
          projectPath: root,
          product: { work, domain: 'chapter-summary', sourceId: 'ep-1' },
        })
      ).status,
    ).toBe('current');

    // Re-materialize ep-1 at the bumped meta.version, then perform a same-version ABA edit -> must fail closed.
    await materializeChapterSummaryCore(projectId, root, 'ep-1', { resolveModel: () => null });
    await waitForSummaryIndexQueue();
    appendFileSync(path.join(root, 'project.yaml'), '\n# same-version aba\n', 'utf-8');
    expect(
      (
        await qualifyDerived({
          projectPath: root,
          product: { work, domain: 'chapter-summary', sourceId: 'ep-1' },
        })
      ).status,
    ).toBe('stale');
  });

  it('degrades query_story gracefully to FTS5/BM25 within bounded timeout when local embedding stalls', async () => {
    const { root, projectId } = makeProject(1);
    writeFileSync(
      path.join(root, 'chapters', 'ch-1.md'),
      '# 第1章\n\n沈砚在黑塔地下室发现了一枚古老铜印。',
      'utf-8',
    );
    let stallEmbed = false;
    installSyntheticVectorOwner(path.join(TEST_HOME, `vec-${globalThis.crypto.randomUUID()}`), {
      embed: (texts) => {
        if (stallEmbed) return new Promise<never>(() => {});
        return Promise.resolve(texts.map((text) => deterministicUnitVector(text)));
      },
    });
    await reindexChapter(projectId, root, 'ch-1', {});
    stallEmbed = true;

    const session = new RetrievalQuerySession();
    const start = Date.now();
    const hits = await searchClosure(projectId, '古老铜印', {
      querySession: session,
      vectorTimeoutMs: 60,
    });
    const elapsedMs = Date.now() - start;

    expect(elapsedMs).toBeLessThan(1500);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.bodyText).toContain('古老铜印');
    expect(session.diagnostics.fallbacks).toContain('vector-query-timeout:fts-only');
  });

  it('re-reads live host via getCaptured() after cold-start warmUp, tracks operations, refreshes idle clock, and spares remote providers from 10s local timeout', async () => {
    let liveHost: TrackedVectorHostLike | null = null;
    let opsSizeDuringExecute = 0;
    const localOut = await runTrackedBoundedVectorSearch({
      getCaptured: () => liveHost,
      hasActiveQuery: true,
      remoteDefaultTimeoutMs: 30_000,
      warmUp: async () => {
        liveHost = {
          accepting: true,
          lastEmbedCompletedAtMs: 1,
          operations: new Set(),
          owner: { provider: { descriptor: { mode: 'local' } } },
        };
      },
      execute: async () => {
        opsSizeDuringExecute = liveHost!.operations.size;
        return 'local-ok';
      },
    });
    expect(localOut).toBe('local-ok');
    expect(opsSizeDuringExecute).toBe(1);
    expect(liveHost!.operations.size).toBe(0);
    expect(liveHost!.lastEmbedCompletedAtMs).toBeGreaterThan(1);

    vi.useFakeTimers();
    try {
      let remoteHost: TrackedVectorHostLike | null = null;
      let remoteOpsDuringExec = 0;
      const promise = runTrackedBoundedVectorSearch({
        getCaptured: () => remoteHost,
        hasActiveQuery: true,
        remoteDefaultTimeoutMs: 30_000,
        warmUp: async () => {
          remoteHost = {
            accepting: true,
            lastEmbedCompletedAtMs: 1,
            operations: new Set(),
            owner: { provider: { descriptor: { mode: 'remote' } } },
          };
        },
        execute: async () => {
          remoteOpsDuringExec = remoteHost!.operations.size;
          await new Promise((resolve) =>
            setTimeout(resolve, LOCAL_EMBEDDING_QUERY_TIMEOUT_MS + 2000),
          );
          return 'remote-ok';
        },
      });
      await vi.advanceTimersByTimeAsync(LOCAL_EMBEDDING_QUERY_TIMEOUT_MS + 2500);
      await expect(promise).resolves.toBe('remote-ok');
      expect(remoteOpsDuringExec).toBe(1);
      expect(remoteHost!.operations.size).toBe(0);
      expect(remoteHost!.lastEmbedCompletedAtMs).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
