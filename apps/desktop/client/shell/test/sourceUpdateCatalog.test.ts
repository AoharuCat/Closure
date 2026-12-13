import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import type { ResolvedModel } from '@closure/shared-contracts';
const deniedRead = vi.hoisted(() => ({ file: '' }));
// Interleave only after an actual production read/write has completed. Every
// wrapper returns the real result unchanged; callbacks mutate genuine fixtures.
const interleave = vi.hoisted(() => ({
  mapping: undefined as undefined | (() => void | Promise<void>),
  assembly: undefined as undefined | (() => void | Promise<void>),
  summary: undefined as undefined | (() => void | Promise<void>),
  reindex: undefined as undefined | (() => void | Promise<void>),
  assemblyCalls: 0,
}));
vi.mock('../main/db/chapterChunkIndexer', async (original) => {
  const actual = await original<typeof import('../main/db/chapterChunkIndexer')>();
  return {
    ...actual,
    resolveEpisodeMetaForChapter: async (
      ...args: Parameters<typeof actual.resolveEpisodeMetaForChapter>
    ) => {
      const result = await actual.resolveEpisodeMetaForChapter(...args);
      const callback = interleave.mapping;
      interleave.mapping = undefined;
      await callback?.();
      return result;
    },
    reindexChapter: async (...args: Parameters<typeof actual.reindexChapter>) => {
      const result = await actual.reindexChapter(...args);
      const callback = interleave.reindex;
      interleave.reindex = undefined;
      await callback?.();
      return result;
    },
  };
});
vi.mock('../main/db/chapterIndexQualification', async (original) => {
  const actual = await original<typeof import('../main/db/chapterIndexQualification')>();
  return {
    ...actual,
    qualifyChapterIndexStage: async (
      ...args: Parameters<typeof actual.qualifyChapterIndexStage>
    ) => {
      const result = await actual.qualifyChapterIndexStage(...args);
      interleave.assemblyCalls++;
      const callback = interleave.assembly;
      interleave.assembly = undefined;
      await callback?.();
      return result;
    },
  };
});
vi.mock('../main/fs/sourceObserver', async (original) => {
  const actual = await original<typeof import('../main/fs/sourceObserver')>();
  return {
    ...actual,
    qualifyDerived: async (...args: Parameters<typeof actual.qualifyDerived>) => {
      const result = await actual.qualifyDerived(...args);
      if (args[0].product.domain === 'chapter-summary') {
        const callback = interleave.summary;
        interleave.summary = undefined;
        await callback?.();
      }
      return result;
    },
  };
});
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  const value = {
    ...actual,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      if (String(args[0]) === deniedRead.file)
        throw Object.assign(new Error('owned fixture EACCES'), { code: 'EACCES' });
      return actual.openSync(...args);
    }) as typeof actual.openSync,
  };
  return { ...value, default: value };
});
const TEST_HOME = vi.hoisted(
  () =>
    `${process.env.TEMP ?? process.env.TMP ?? '/tmp'}/source-catalog-${globalThis.crypto.randomUUID()}`,
);
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const value = { ...actual, homedir: () => TEST_HOME };
  return { ...value, default: value };
});
vi.mock('electron', () => ({
  app: { getPath: () => TEST_HOME, isPackaged: false },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: vi.fn(() => null),
  resolveModel: vi.fn(() => {
    throw new Error('no model allowed');
  }),
}));
import { closeDb, getDb } from '../main/db/index';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { inspectSourceUpdateCatalog } from '../main/runtime/sourceUpdates/sourceUpdateCatalog';
import {
  planSourceUpdateGaps,
  readSourceUpdateStageState,
  runSourceUpdateStages,
} from '../main/runtime/sourceUpdates/sourceUpdateProducer';
import {
  materializeChapterSummaryCore,
  waitForSummaryIndexQueue,
} from '../main/db/worldStateMaterialize';
import {
  publishWorldGeneration,
  readChapterSummaryGeneration,
} from '../main/db/worldStateRepository';
import { recordEpisodeMentionsCore } from '../main/db/mentionLedgerMaterialize';
import { reindexChapter, readChapterSynopsis } from '../main/db/chapterChunkIndexer';
import { qualifyChapterIndexStage } from '../main/db/chapterIndexQualification';
import { EMBED_DIM } from '../main/db/closureIndexer';
import { qualifyDerived } from '../main/fs/sourceObserver';
import {
  closeVectorIntegration,
  deterministicUnitVector,
  installSyntheticVectorOwner,
} from './helpers/syntheticVectorOwner';

function createFixture(count = 1) {
  const root = path.join(TEST_HOME, `project-${globalThis.crypto.randomUUID()}`);
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  const document = createEmptyProjectDocument('Catalog', 'novel');
  Object.assign(document, {
    episode_outlines: Array.from({ length: count }, (_, index) => ({
      id: `episode-${index}`,
      index,
      title: `Episode ${index}`,
    })),
    novel: {
      chapters: Array.from({ length: count }, (_, index) => ({
        id: `chapter-${index}`,
        title: `Chapter ${index}`,
        sort_order: index,
        sections: [
          { id: `section-${index}`, sort_order: 0, content_file: `chapters/chapter-${index}.md` },
        ],
      })),
    },
  });
  saveProject(root, document);
  ensureProject({ name: 'Catalog', type: 'novel', path: root, localFingerprint: root });
  const registration = getProject(path.resolve(root));
  if (!registration) throw new Error('fixture registration missing');
  for (let i = 0; i < count; i++)
    writeFileSync(
      path.join(root, 'chapters', `chapter-${i}.md`),
      `# 第${i + 1}章\n\n灯没有熄灭。`,
      'utf8',
    );
  return {
    root,
    work: {
      namespace: 'project' as const,
      registryId: registration.projectId,
      workId: document.meta.id,
    },
  };
}
let nextEmbedHook: ((texts: readonly string[]) => Promise<void> | void) | undefined;
let embedSpy = vi.fn();
async function installTestVectorOwner() {
  await closeVectorIntegration();
  installSyntheticVectorOwner(path.join(TEST_HOME, `vectors-${globalThis.crypto.randomUUID()}`), {
    embed: async (texts) => {
      embedSpy(texts);
      const hook = nextEmbedHook;
      nextEmbedHook = undefined;
      await hook?.(texts);
      return texts.map((text) => deterministicUnitVector(text, 128));
    },
  });
}
beforeAll(() => {
  mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
  getDb();
});
afterAll(async () => {
  await closeVectorIntegration();
  closeDb();
}); // Retain this owned-profile fixture. Never remove a directory.
afterEach(async () => {
  deniedRead.file = '';
  nextEmbedHook = undefined;
  interleave.mapping = interleave.assembly = interleave.summary = interleave.reindex = undefined;
  await closeVectorIntegration();
});
describe('actual source catalog reads', () => {
  it('returns real chapter proof and unbuilt stages without creating action/derived records', async () => {
    const { root, work } = createFixture();
    const db = getDb();
    const before = db.prepare('SELECT COUNT(*) AS n FROM closure_world_generation').get();
    const result = await inspectSourceUpdateCatalog(
      { projectPath: root, chapterIds: ['chapter-0'] },
      work,
    );
    expect(result.items[0]).toMatchObject({
      chapterId: 'chapter-0',
      episodeId: 'episode-0',
      episodeIndex: 0,
      sourceState: { status: 'current' },
      world: { status: 'unverified' },
      summary: { status: 'unverified' },
      index: { status: 'missing', reason: 'never-indexed' },
    });
    expect(result.items[0]?.source?.revision).toBe(
      createHash('sha256')
        .update(readFileSync(path.join(root, 'chapters/chapter-0.md')))
        .digest('hex'),
    );
    expect(db.prepare('SELECT COUNT(*) AS n FROM closure_world_generation').get()).toEqual(before);
    expect(
      db
        .prepare('SELECT COUNT(*) AS n FROM closure_chapter_summary WHERE project_id=?')
        .get(work.registryId),
    ).toEqual({ n: 0 });
  });
  it('selects the real chapter beyond the first20 without confusing business order or scope', async () => {
    const { root, work } = createFixture(40);
    const result = await inspectSourceUpdateCatalog(
      { projectPath: root, chapterIds: ['chapter-31', 'chapter-2'] },
      work,
    );
    expect(result.items.map((row) => [row.chapterId, row.episodeId, row.episodeIndex])).toEqual([
      ['chapter-31', 'episode-31', 31],
      ['chapter-2', 'episode-2', 2],
    ]);
  });
  it('corrupt source remains at the exact filename and bytes with no quarantine or migration', async () => {
    const { root, work } = createFixture();
    const file = path.join(root, 'project.yaml');
    const raw = Buffer.from('meta: [broken\n');
    writeFileSync(file, raw);
    const names = readdirSync(root).sort();
    const result = await inspectSourceUpdateCatalog(
      { projectPath: root, chapterIds: ['chapter-0'] },
      work,
    );
    expect(result.items[0]).toMatchObject({
      sourceState: { status: 'unavailable' },
      world: { status: 'unavailable' },
    });
    expect(readFileSync(file)).toEqual(raw);
    expect(readdirSync(root).sort()).toEqual(names);
    expect(readdirSync(root).some((name) => name.includes('corrupt'))).toBe(false);
  });
  it('unmapped source stays visible and unavailable, rather than current or silently skipped', async () => {
    const { root, work } = createFixture();
    const result = await inspectSourceUpdateCatalog(
      { projectPath: root, chapterIds: ['not-mapped'] },
      work,
    );
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      chapterId: 'not-mapped',
      sourceState: { status: 'unavailable' },
      world: { status: 'unavailable', reason: 'episode-unmapped' },
      index: { status: 'unavailable' },
    });
  });
});

// Genuine materializer, declaration writer, chunk/vector writer and qualifiers. Only the
// provider seam is synthetic; no qualifier status or assembly hash is hand-stamped.
describe('CR2 synopsis dependency closure', () => {
  const model: ResolvedModel = {
    keyId: 'fixture',
    modelId: 'fixture-embedding',
    protocol: 'openai-compatible',
    baseUrl: 'http://localhost:0',
    apiKey: 'fixture',
    capability: 'embedding',
  };
  const embedding = () => ({
    resolveModel: vi.fn(() => model),
    embedBatch: vi.fn(async (_model: ResolvedModel, texts: string[]) =>
      texts.map(() => Array.from({ length: EMBED_DIM }, (_, index) => (index === 0 ? 1 : 0))),
    ),
  });
  const rows = (projectId: string) =>
    getDb()
      .prepare(
        "SELECT * FROM closure_entry WHERE project_id=? AND source_kind='chapter' ORDER BY entry_id",
      )
      .all(projectId);
  function driftProject(root: string) {
    const document = loadProject(root)!;
    document.meta.logline = 'An unrelated author metadata edit changes the actual summary basis.';
    saveProject(root, document);
  }
  async function prepared(synopsis = true) {
    const fixture = createFixture();
    const { root, work } = fixture;
    const raw = readFileSync(path.join(root, 'chapters/chapter-0.md'));
    publishWorldGeneration(
      work.registryId,
      'episode-0',
      [
        {
          slice: { id: 'slice-0', episodeId: 'episode-0', storyTime: 0, title: 'Arrival' },
          patches: [
            {
              subjectId: 'character:test',
              path: '/hp',
              op: 'replace',
              value: 100,
              axis: 'physical',
            },
          ],
          subjects: [
            { id: 'character:test', type: 'character', name: 'Test', firstSeenStoryTime: 0 },
          ],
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
              sourceId: 'chapter-0',
              clock: 'chapter-file-sha',
              revision: createHash('sha256').update(raw).digest('hex'),
            },
          ],
        },
      },
    );
    await materializeChapterSummaryCore(work.registryId, root, 'episode-0', {
      resolveModel: () => null,
    });
    await waitForSummaryIndexQueue();
    if (synopsis) {
      getDb()
        .prepare(
          "UPDATE closure_chapter_summary SET summary = json_set(summary, '$.synopsis', ?) WHERE project_id = ? AND episode_id = ?",
        )
        .run('灯没有熄灭。', work.registryId, 'episode-0');
      expect(readChapterSynopsis(work.registryId, 'episode-0')).toBe('灯没有熄灭。');
    }
    await installTestVectorOwner();
    embedSpy = vi.fn();
    const deps = embedding();
    await reindexChapter(work.registryId, root, 'chapter-0', deps);
    expect(embedSpy).toHaveBeenCalledTimes(1);
    expect((await qualifyChapterIndexStage(work.registryId, root, 'chapter-0')).status).toBe(
      'current',
    );
    embedSpy.mockClear();
    return fixture;
  }
  async function snapshot(root: string, work: ReturnType<typeof createFixture>['work']) {
    const catalog = await inspectSourceUpdateCatalog(
      { projectPath: root, chapterIds: ['chapter-0'] },
      work,
    );
    const state = (await readSourceUpdateStageState(root, work.registryId, ['episode-0']))[0]!;
    expect(catalog.items[0]!.index).toEqual(state.index);
    return {
      row: catalog.items[0]!,
      plan: (await planSourceUpdateGaps(root, work.registryId, { episodeIds: ['episode-0'] }))
        .episodes[0]!,
    };
  }
  function noNative(root: string) {
    expect(existsSync(path.join(root, '.closure/runtime/runs.sqlite'))).toBe(false);
  }

  it('identical synopsis/index bytes with changed upstream basis cannot certify current or reuse', async () => {
    const { root, work } = await prepared();
    const before = rows(work.registryId);
    const summary = readChapterSummaryGeneration(work.registryId, 'episode-0');
    driftProject(root);
    expect(readChapterSummaryGeneration(work.registryId, 'episode-0')).toEqual(summary);
    expect((await qualifyChapterIndexStage(work.registryId, root, 'chapter-0')).status).toBe(
      'current',
    );
    const { row, plan } = await snapshot(root, work);
    expect(row.summary.status).toBe('stale');
    expect(row.index).toMatchObject({ status: 'stale', reason: 'dependency-not-current' });
    expect(plan.summary).toMatchObject({ kind: 'gap', reason: 'dependencies-drifted' });
    expect(plan.index).toMatchObject({ kind: 'blocked', reason: 'source-unavailable' });
    const deps = embedding();
    const run = await runSourceUpdateStages(root, work.registryId, {
      episodeIds: ['episode-0'],
      stages: ['index'],
      deps: { chapterReindex: deps },
    });
    expect(run[0]).toMatchObject({ stage: 'index', outcome: 'failed' });
    expect(run[0]!.detail).toContain('consumed synopsis');
    expect(deps.resolveModel).not.toHaveBeenCalled();
    expect(deps.embedBatch).not.toHaveBeenCalled();
    expect(rows(work.registryId)).toEqual(before);
    noNative(root);
  });

  it('legacy unproved synopsis basis blocks index reuse without fabricating a current generation', async () => {
    const { root, work } = await prepared();
    getDb()
      .prepare(
        'UPDATE closure_chapter_summary SET generation=NULL, basis_json=NULL WHERE project_id=?',
      )
      .run(work.registryId);
    const before = rows(work.registryId);
    const { row, plan } = await snapshot(root, work);
    expect(row.index).toMatchObject({ status: 'unverified', reason: 'dependency-unverified' });
    expect(plan.summary).toMatchObject({ kind: 'gap', reason: 'unproved-basis' });
    expect(plan.index).toMatchObject({ kind: 'blocked', reason: 'source-unavailable' });
    const run = await runSourceUpdateStages(root, work.registryId, {
      episodeIds: ['episode-0'],
      stages: ['index'],
    });
    expect(run[0]!.outcome).toBe('failed');
    expect(rows(work.registryId)).toEqual(before);
    expect(readChapterSummaryGeneration(work.registryId, 'episode-0')!.generation).toBeNull();
    noNative(root);
  });

  it('unreadable actual chapter preserves index rows and remains unavailable in catalog/plan/run', async () => {
    const { root, work } = await prepared();
    const before = rows(work.registryId);
    deniedRead.file = path.join(root, 'chapters/chapter-0.md');
    try {
      const { row, plan } = await snapshot(root, work);
      expect(row.sourceState.status).toBe('unavailable');
      expect(row.index).toMatchObject({ status: 'unavailable', reason: 'source-unavailable' });
      expect(plan.index).toMatchObject({ kind: 'blocked', reason: 'source-unavailable' });
      const run = await runSourceUpdateStages(root, work.registryId, {
        episodeIds: ['episode-0'],
        stages: ['index'],
      });
      expect(run[0]!.outcome).toBe('failed');
      expect(rows(work.registryId)).toEqual(before);
    } finally {
      deniedRead.file = '';
    }
    noNative(root);
  });

  it('current synopsis and valid no-synopsis controls reuse exact current native-compatible outputs', async () => {
    for (const hasSynopsis of [true, false]) {
      const { root, work } = await prepared(hasSynopsis);
      const before = rows(work.registryId);
      const { row, plan } = await snapshot(root, work);
      expect(row.index.status).toBe('current');
      expect(plan.index).toBeUndefined();
      const deps = embedding();
      const run = await runSourceUpdateStages(root, work.registryId, {
        episodeIds: ['episode-0'],
        stages: ['summary', 'index'],
        deps: { chapterReindex: deps },
      });
      expect(run.map((value) => value.outcome)).toEqual(['current-reused', 'current-reused']);
      expect(deps.resolveModel).not.toHaveBeenCalled();
      expect(deps.embedBatch).not.toHaveBeenCalled();
      expect(rows(work.registryId)).toEqual(before);
      noNative(root);
    }
  });

  it('explicit rematerialization with identical summary text and current basis reuses unchanged index with zero extra work', async () => {
    const { root, work } = await prepared(false);
    const summary = readChapterSummaryGeneration(work.registryId, 'episode-0')!;
    const before = rows(work.registryId);
    driftProject(root);
    const deps = embedding();
    const run = await runSourceUpdateStages(root, work.registryId, {
      episodeIds: ['episode-0'],
      stages: ['summary', 'index'],
      deps: { chapterReindex: { resolveModel: () => null, embedBatch: deps.embedBatch } },
    });
    expect(run.map((value) => value.outcome)).toEqual(['rebuilt', 'current-reused']);
    const after = readChapterSummaryGeneration(work.registryId, 'episode-0')!;
    expect(after.summaryJson).toBe(summary.summaryJson);
    expect(after.basisJson).not.toBe(summary.basisJson);
    expect(deps.embedBatch).not.toHaveBeenCalled();
    const stripVolatile = (list: unknown[]) =>
      list.map((row) => {
        const {
          source_proof_json: _proof,
          updated_at: _ts,
          ...rest
        } = row as Record<string, unknown>;
        return rest;
      });
    expect(stripVolatile(rows(work.registryId))).toEqual(stripVolatile(before));
    expect((await snapshot(root, work)).row.summary.status).toBe('current');
    noNative(root);
  });

  it('explicit summary recovery uses real changed assembly rebuild and null-model stays FTS-only pending embed', async () => {
    const { root, work } = await prepared();
    driftProject(root);
    await closeVectorIntegration();
    const run = await runSourceUpdateStages(root, work.registryId, {
      episodeIds: ['episode-0'],
      stages: ['summary', 'index'],
      deps: { chapterReindex: { resolveModel: () => null } },
    });
    // The actual deterministic materializer emits no writer declaration synopsis. Do
    // not carry the old unqualified prose into the newly materialized generation.
    expect(readChapterSynopsis(work.registryId, 'episode-0')).toBeUndefined();
    expect(run.map((value) => value.outcome)).toEqual(['rebuilt', 'rebuilt']);
    const { row, plan } = await snapshot(root, work);
    expect(row.summary.status).toBe('current');
    expect(row.index).toMatchObject({ status: 'partial', reason: 'pending-embed' });
    expect(plan.index).toMatchObject({ kind: 'gap', reason: 'pending-embed' });
    expect(row.world.status).toBe('current');
    noNative(root);
  });

  it('changed chapter during index completion cannot qualify stale consumed synopsis inputs', async () => {
    const { root, work } = await prepared();
    await installTestVectorOwner();
    getDb()
      .prepare(
        "UPDATE closure_entry SET content_hash=NULL WHERE project_id=? AND source_kind='chapter'",
      )
      .run(work.registryId);
    const before = rows(work.registryId);
    const deps = embedding();
    nextEmbedHook = () => {
      writeFileSync(path.join(root, 'chapters/chapter-0.md'), '# Changed\n实际源已改变。');
    };
    const run = await runSourceUpdateStages(root, work.registryId, {
      episodeIds: ['episode-0'],
      stages: ['index'],
      deps: { chapterReindex: deps },
    });
    expect(run[0]!.outcome).toBe('failed');
    expect(rows(work.registryId)).toEqual(before);
    const { row, plan } = await snapshot(root, work);
    expect(row.index.status).toBe('stale');
    expect(plan.index).toMatchObject({ kind: 'blocked', reason: 'source-unavailable' });
    noNative(root);
  });

  it('changed summary basis during real index completion refuses qualification despite identical assembly bytes', async () => {
    const { root, work } = await prepared();
    await installTestVectorOwner();
    getDb()
      .prepare(
        "UPDATE closure_entry SET content_hash=NULL WHERE project_id=? AND source_kind='chapter'",
      )
      .run(work.registryId);
    const deps = embedding();
    nextEmbedHook = () => {
      driftProject(root);
    };
    const run = await runSourceUpdateStages(root, work.registryId, {
      episodeIds: ['episode-0'],
      stages: ['index'],
      deps: { chapterReindex: deps },
    });
    expect(embedSpy).toHaveBeenCalledTimes(1);
    // The existing writer landed equal assembly bytes (or vector CAS withheld
    // content_hash on source drift), and its output is not certified against the
    // now-stale dependency. Preserve that actual sink fact.
    expect(['current', 'partial']).toContain(
      (await qualifyChapterIndexStage(work.registryId, root, 'chapter-0')).status,
    );
    expect(run[0]!.outcome).toBe('failed');
    expect(run[0]!.detail).toMatch(/consumed synopsis|superseded|source-changed/);
    expect((await snapshot(root, work)).row.index.status).toBe('stale');
    noNative(root);
  });

  it('changed work before index completion cannot reuse the original work qualification', async () => {
    const { root, work } = await prepared(false);
    await installTestVectorOwner();
    getDb()
      .prepare(
        "UPDATE closure_entry SET content_hash=NULL WHERE project_id=? AND source_kind='chapter'",
      )
      .run(work.registryId);
    const deps = embedding();
    nextEmbedHook = () => {
      const document = loadProject(root)!;
      document.meta.id = globalThis.crypto.randomUUID();
      saveProject(root, document);
    };
    const run = await runSourceUpdateStages(root, work.registryId, {
      episodeIds: ['episode-0'],
      stages: ['index'],
      deps: { chapterReindex: deps },
    });
    expect(run[0]).toMatchObject({ outcome: 'failed' });
    expect(run[0]!.detail).toMatch(/work identity changed before index completion|superseded/);
    expect(embedSpy).toHaveBeenCalledTimes(1);
    noNative(root);
  });

  it('D4 CR31 removed synopsis after awaited mapping rechecks actual assembly and projects public fields only', async () => {
    const { root, work } = await prepared();
    const beforeCalls = interleave.assemblyCalls;
    interleave.assembly = () => {
      interleave.mapping = async () => {
        await materializeChapterSummaryCore(work.registryId, root, 'episode-0', {
          resolveModel: () => null,
        });
        await waitForSummaryIndexQueue();
        expect(readChapterSynopsis(work.registryId, 'episode-0')).toBeUndefined();
      };
    };
    await closeVectorIntegration();
    const result = await runSourceUpdateStages(root, work.registryId, {
      episodeIds: ['episode-0'],
      stages: ['index'],
      deps: { chapterReindex: { resolveModel: () => null } },
    });
    expect(result[0]!.outcome).not.toBe('current-reused');
    expect(interleave.assemblyCalls - beforeCalls).toBeGreaterThanOrEqual(2);
    const state = (await readSourceUpdateStageState(root, work.registryId, ['episode-0']))[0]!
      .index;
    expect(Object.keys(state).sort()).toEqual(['detail', 'reason', 'status']);
    expect(state).toMatchObject({ status: 'partial', reason: 'pending-embed' });
    noNative(root);
  });

  it('D4 CR32 identical-prefix episode remap cannot reuse the previous episode closure', async () => {
    const { root, work } = await prepared();
    const oldAssembly = await qualifyChapterIndexStage(work.registryId, root, 'chapter-0');
    interleave.summary = async () => {
      const document = loadProject(root)!;
      document.episode_outlines![0]!.id = 'replacement';
      saveProject(root, document);
      await materializeChapterSummaryCore(work.registryId, root, 'replacement', {
        resolveModel: () => null,
      });
      await waitForSummaryIndexQueue();
      getDb()
        .prepare(
          "UPDATE closure_chapter_summary SET summary = json_set(summary, '$.synopsis', ?) WHERE project_id = ? AND episode_id = ?",
        )
        .run('灯没有熄灭。', work.registryId, 'replacement');
    };
    const deps = embedding();
    const result = await runSourceUpdateStages(root, work.registryId, {
      episodeIds: ['episode-0'],
      stages: ['index'],
      deps: { chapterReindex: deps },
    });
    const actual = await qualifyChapterIndexStage(work.registryId, root, 'chapter-0');
    expect(actual.expectedHash).toBe(oldAssembly.expectedHash);
    expect(actual.expectedChunkCount).toBe(oldAssembly.expectedChunkCount);
    expect(
      (
        await qualifyDerived({
          projectPath: root,
          product: { work, domain: 'chapter-summary', sourceId: 'replacement' },
        })
      ).status,
    ).not.toBe('current');
    expect(result[0]!.outcome).toBe('failed');
    expect(deps.resolveModel).not.toHaveBeenCalled();
    noNative(root);
  });

  it('D4 CR33 final stale assembly fails after an actual committed index write without rolling it back', async () => {
    const { root, work } = await prepared(false);
    getDb()
      .prepare(
        "UPDATE closure_entry SET content_hash=NULL WHERE project_id=? AND source_kind='chapter'",
      )
      .run(work.registryId);
    let landed: unknown;
    interleave.reindex = () => {
      landed = rows(work.registryId);
      writeFileSync(path.join(root, 'chapters/chapter-0.md'), '# Changed\n最后观察前的真实变更。');
    };
    const result = await runSourceUpdateStages(root, work.registryId, {
      episodeIds: ['episode-0'],
      stages: ['index'],
      deps: { chapterReindex: embedding() },
    });
    expect((await qualifyChapterIndexStage(work.registryId, root, 'chapter-0')).status).toBe(
      'stale',
    );
    expect(result[0]!.outcome).toBe('failed');
    expect(rows(work.registryId)).toEqual(landed);
    noNative(root);
  });

  it('D4 CR33 final missing assembly fails after a real write while preserving actual landed rows', async () => {
    const { root, work } = await prepared(false);
    getDb()
      .prepare(
        "UPDATE closure_entry SET content_hash=NULL WHERE project_id=? AND source_kind='chapter'",
      )
      .run(work.registryId);
    let landed: unknown;
    interleave.reindex = () => {
      landed = rows(work.registryId);
      const file = path.join(root, 'chapters/chapter-0.md');
      renameSync(file, file + '.retained');
    };
    const result = await runSourceUpdateStages(root, work.registryId, {
      episodeIds: ['episode-0'],
      stages: ['index'],
      deps: { chapterReindex: embedding() },
    });
    expect((await qualifyChapterIndexStage(work.registryId, root, 'chapter-0')).status).toBe(
      'missing',
    );
    expect(result[0]!.outcome).toBe('failed');
    expect(rows(work.registryId)).toEqual(landed);
    noNative(root);
  });

  it('D4 CR33 final unreadable assembly fails after a real write and does not delete committed effects', async () => {
    const { root, work } = await prepared(false);
    getDb()
      .prepare(
        "UPDATE closure_entry SET content_hash=NULL WHERE project_id=? AND source_kind='chapter'",
      )
      .run(work.registryId);
    let landed: unknown;
    interleave.reindex = () => {
      landed = rows(work.registryId);
      deniedRead.file = path.join(root, 'chapters/chapter-0.md');
    };
    const result = await runSourceUpdateStages(root, work.registryId, {
      episodeIds: ['episode-0'],
      stages: ['index'],
      deps: { chapterReindex: embedding() },
    });
    expect((await qualifyChapterIndexStage(work.registryId, root, 'chapter-0')).status).toBe(
      'unavailable',
    );
    expect(result[0]!.outcome).toBe('failed');
    expect(rows(work.registryId)).toEqual(landed);
    noNative(root);
  });

  it('D4 CR33 dependency drift across the final assembly await cannot certify unchanged synopsis bytes', async () => {
    const { root, work } = await prepared();
    const before = readChapterSummaryGeneration(work.registryId, 'episode-0');
    interleave.summary = () => {
      interleave.assembly = () => driftProject(root);
    };
    const deps = embedding();
    const result = await runSourceUpdateStages(root, work.registryId, {
      episodeIds: ['episode-0'],
      stages: ['index'],
      deps: { chapterReindex: deps },
    });
    expect(readChapterSummaryGeneration(work.registryId, 'episode-0')).toEqual(before);
    expect((await qualifyChapterIndexStage(work.registryId, root, 'chapter-0')).status).toBe(
      'current',
    );
    expect(
      (
        await qualifyDerived({
          projectPath: root,
          product: { work, domain: 'chapter-summary', sourceId: 'episode-0' },
        })
      ).status,
    ).toBe('stale');
    expect(result[0]!.outcome).toBe('failed');
    expect(deps.resolveModel).not.toHaveBeenCalled();
    noNative(root);
  });

  it('D4 CR34 no-synopsis unresolved work identity agrees across catalog read plan and run', async () => {
    const { root, work } = await prepared(false);
    const before = rows(work.registryId);
    getDb()
      .prepare(
        "UPDATE projects SET local_fingerprint=local_fingerprint || '.detached' WHERE project_id=?",
      )
      .run(work.registryId);
    const { row, plan } = await snapshot(root, work);
    expect(row.index).toMatchObject({ status: 'unavailable', reason: 'identity-unresolved' });
    expect(row.index.detail).toContain('index assembly: current');
    expect(plan.index).toMatchObject({ kind: 'blocked', reason: 'source-unavailable' });
    const deps = embedding();
    const result = await runSourceUpdateStages(root, work.registryId, {
      episodeIds: ['episode-0'],
      stages: ['index'],
      deps: { chapterReindex: deps },
    });
    expect(result[0]!.outcome).toBe('failed');
    expect(deps.resolveModel).not.toHaveBeenCalled();
    expect(rows(work.registryId)).toEqual(before);
    noNative(root);
  });

  it('D4 CR35 newer index prerequisite adds an honest summary recovery plan for explicit summary and index', async () => {
    const { root, work } = await prepared();
    interleave.summary = () => driftProject(root);
    const plan = await planSourceUpdateGaps(root, work.registryId, { episodeIds: ['episode-0'] });
    expect(plan.episodes[0]!.index).toMatchObject({
      kind: 'blocked',
      reason: 'source-unavailable',
    });
    expect(plan.episodes[0]!.summary).toMatchObject({
      kind: 'gap',
      reason: 'dependencies-drifted',
    });
    await closeVectorIntegration();
    const result = await runSourceUpdateStages(root, work.registryId, {
      episodeIds: ['episode-0'],
      stages: ['summary', 'index'],
      deps: { chapterReindex: { resolveModel: () => null } },
    });
    expect(result.map((value) => value.outcome)).toEqual(['rebuilt', 'rebuilt']);
    expect((await snapshot(root, work)).row.index).toMatchObject({
      status: 'partial',
      reason: 'pending-embed',
    });
    noNative(root);
  });

  it('D4 CR35 index-only selection never rematerializes a newly unqualified summary or extracts world', async () => {
    const { root, work } = await prepared();
    driftProject(root);
    const before = readChapterSummaryGeneration(work.registryId, 'episode-0');
    const beforeRows = rows(work.registryId);
    const port = vi.fn(async () => undefined);
    const deps = embedding();
    const result = await runSourceUpdateStages(root, work.registryId, {
      episodeIds: ['episode-0'],
      stages: ['index'],
      deps: { chapterReindex: deps, runWorldExtraction: port },
    });
    expect(result.map((value) => value.stage)).toEqual(['index']);
    expect(result[0]!.outcome).toBe('failed');
    expect(readChapterSummaryGeneration(work.registryId, 'episode-0')).toEqual(before);
    expect(rows(work.registryId)).toEqual(beforeRows);
    expect(port).not.toHaveBeenCalled();
    expect(deps.resolveModel).not.toHaveBeenCalled();
    noNative(root);
  });
});
