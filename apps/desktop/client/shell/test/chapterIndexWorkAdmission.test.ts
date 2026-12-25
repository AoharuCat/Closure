import path from 'node:path';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as localBff from '../main/sync';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import { projectDocumentSchema, type ResolvedModel } from '@closure/shared-contracts';

const fixturePaths = vi.hoisted(() => ({ home: process.env.HOME ?? '' }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const redirected = { ...actual, homedir: () => fixturePaths.home };
  return { ...redirected, default: redirected };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixturePaths.home, isPackaged: false },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('Unexpected provider resolution');
  },
}));

import { rebuildChapterChunks, reindexChapter } from '../main/db/chapterChunkIndexer';
import { EMBED_DIM, floatArrayToBuffer } from '../main/db/closureIndexer';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import * as projectRepository from '@closure/storage-engine/db/projectRepository';
import { getLogger } from '@closure/shell-core/logger';
import {
  isSqliteVecAvailable,
  resetSqliteVecState,
} from '@closure/storage-engine/db/sqliteVecLoader';
import { publishWorldGeneration, upsertChapterSummary } from '../main/db/worldStateRepository';
import * as projectReader from '../main/runtime/nativeChapterSourceReceipt';
import * as sourceObserver from '../main/fs/sourceObserver';
import { observeSourceLive, resolveProjectWorkIdentity } from '../main/fs/sourceObserver';
import {
  closeVectorIntegration,
  deterministicUnitVector,
  installSyntheticVectorOwner,
} from './helpers/syntheticVectorOwner';

const MODEL: ResolvedModel = {
  keyId: 'local',
  modelId: 'admission-fixture',
  protocol: 'openai-compatible',
  baseUrl: 'http://localhost:0',
  apiKey: 'unused',
  capability: 'embedding',
};
const V0 = '# 初稿\n\n雨夜来客抱着铁盒进入当铺，掌柜认出盒底刻着的旧名字。';
const V1 = '# 修订\n\n雨夜来客打开铁盒，掌柜发现盒底的旧名字已经被人抹去。';
let projectDir: string;
let pid: string;
let document: ReturnType<typeof createEmptyProjectDocument>;

function writeChapter(text: string, chapterId = 'ch_001') {
  writeFileSync(path.join(projectDir, 'chapters', `${chapterId}.md`), text);
}
function saveDocument() {
  const validated = projectDocumentSchema.parse(document);
  saveProject(projectDir, validated);
  expect(
    projectDocumentSchema.parse(
      projectReader.readNativeChapterProjectDocumentWithSha(projectDir).doc,
    ),
  ).toEqual(validated);
}
function vector(slot = 0) {
  return Array.from({ length: EMBED_DIM }, (_, i) => (i === slot ? 1 : 0));
}
const embedding = async (_model: ResolvedModel, texts: string[]) => texts.map((_, i) => vector(i));
const deps = { resolveModel: () => MODEL, embedBatch: embedding };
let activeEmbedHook: ((texts: readonly string[]) => Promise<number[][]>) | undefined;
let embedSpy:
  | ReturnType<typeof vi.fn<(texts: readonly string[]) => Promise<number[][]>>>
  | undefined;
let defaultVectorOwner: ReturnType<typeof installSyntheticVectorOwner> | undefined;

function installOwner() {
  defaultVectorOwner = installSyntheticVectorOwner(path.join(fixturePaths.home, 'vec-owner'), {
    dimension: 128,
    embed: async (texts) => {
      if (embedSpy) return embedSpy(texts);
      if (activeEmbedHook) return activeEmbedHook(texts);
      return texts.map((text) => deterministicUnitVector(text, 128));
    },
  });
}

function seedQualifiedSummary(projectId = pid, dir = projectDir, episodeId = 'ep-1') {
  const work = resolveProjectWorkIdentity(dir);
  if (!work.ok) throw new Error('fixture project work identity unavailable');
  const docObs = observeSourceLive(dir, {
    work: work.identity,
    domain: 'project-document',
    sourceId: 'project.yaml',
  });
  if (!docObs.ok) throw new Error('fixture project document observation unavailable');
  publishWorldGeneration(
    projectId,
    episodeId,
    [],
    {
      cognitive: { outcome: 'not-run' },
      emotional: { outcome: 'not-run' },
      factional: { outcome: 'not-run' },
      physical: { outcome: 'not-run' },
      relational: { outcome: 'not-run' },
    },
    { basis: { sourceRefs: [docObs.observation.ref] } },
  );
  const wgObs = observeSourceLive(dir, {
    work: work.identity,
    domain: 'world-generation',
    sourceId: episodeId,
  });
  if (!wgObs.ok) throw new Error('fixture world generation observation unavailable');
  upsertChapterSummary(projectId, {
    episodeId,
    episodeIndex: 0,
    storyTimeEnd: 100,
    summary: {
      episodeId,
      episodeIndex: 0,
      storyTimeStart: 100,
      storyTimeEnd: 100,
      characterEndStates: [],
      oracleDormant: [],
      relationshipChanges: [],
      foreshadowChanges: [],
      newEntities: [],
      openPromises: [],
      nextChapterPayoffs: [],
      truncated: false,
      synopsis: '相同的梗概。',
    },
    tokenEstimate: 10,
    truncated: false,
    patchRowidHigh: 0,
    basis: { sourceRefs: [wgObs.observation.ref] },
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function awaitEntered(entered: Promise<void>, pending: Promise<unknown>): Promise<void> {
  await Promise.race([
    entered,
    pending.then((result) => {
      throw new Error(`Indexing settled before embedding ENTERED: ${JSON.stringify(result)}`);
    }),
  ]);
}
function gatedEmbed() {
  const entered = deferred();
  const release = deferred();
  let gated = false;
  const embedBatch = vi.fn(async (_modelOrTexts: unknown, maybeTexts?: readonly string[]) => {
    const texts = Array.isArray(_modelOrTexts)
      ? (_modelOrTexts as readonly string[])
      : (maybeTexts ?? []);
    if (!gated) {
      gated = true;
      entered.resolve();
      await release.promise;
    }
    return texts.map((text) => deterministicUnitVector(text, 128));
  });
  activeEmbedHook = embedBatch;
  const releaseAll = () => {
    if (activeEmbedHook === embedBatch) activeEmbedHook = undefined;
    release.resolve();
  };
  return { entered: entered.promise, release: releaseAll, embedBatch };
}
function retainMissing(relative: string) {
  const full = path.join(projectDir, relative);
  const bytes = readFileSync(full);
  renameSync(full, full + '.retained-original');
  expect(readFileSync(full + '.retained-original')).toEqual(bytes);
}
function snapshot(projectId = pid) {
  const db = getDb();
  const entries = db
    .prepare('SELECT * FROM closure_entry WHERE project_id=? ORDER BY entry_id')
    .all(projectId);
  const vectors = (
    db
      .prepare(
        "SELECT payload_key, lane, owner_kind, entry_id, vector_id, payload_json, owner_hash FROM closure_vector_payload WHERE lane='entry' AND retired=0 AND owner_hash IS NOT NULL",
      )
      .all() as Array<Record<string, unknown>>
  )
    .filter(
      (r) =>
        String(r.vector_id).startsWith(projectId + ':') ||
        String(r.entry_id).startsWith(projectId + ':'),
    )
    .sort((a, b) => String(a.vector_id).localeCompare(String(b.vector_id)));
  const fts = (
    db.prepare('SELECT rowid, * FROM entry_fts ORDER BY rowid').all() as Array<
      Record<string, unknown>
    >
  ).filter((r) => String(r.entry_id).startsWith(projectId + ':'));
  return JSON.parse(JSON.stringify({ entries, vectors, fts })) as {
    entries: unknown[];
    vectors: unknown[];
    fts: unknown[];
  };
}
function evidence(name: string, facts: unknown) {
  writeFileSync(path.join(fixturePaths.home, `${name}.json`), JSON.stringify(facts, null, 2));
}
function changeWork() {
  document = projectDocumentSchema.parse({
    ...document,
    meta: { ...document.meta, id: 'replacement-work' },
  });
  saveDocument();
}
function rebindRegistry() {
  const replacement = ensureProject({
    name: 'Replacement',
    type: 'novel',
    localFingerprint: projectDir,
    path: projectDir,
  });
  expect(replacement.projectId).not.toBe(pid);
  expect(getProject(projectDir)?.projectId).toBe(replacement.projectId);
  return replacement.projectId;
}
async function seed(chapterId = 'ch_001') {
  writeChapter(V0, chapterId);
  expect((await reindexChapter(pid, projectDir, chapterId, deps)).outcome).toBe('written');
  const state = snapshot();
  expect(state.entries.length).toBeGreaterThan(0);
  expect(state.vectors.length).toBeGreaterThan(0);
  expect(state.fts.length).toBeGreaterThan(0);
}

async function seedOtherProject() {
  const otherDir = path.join(fixturePaths.home, 'other-project');
  mkdirSync(path.join(otherDir, 'chapters'), { recursive: true });
  const otherDocument = projectDocumentSchema.parse({
    ...document,
    meta: { ...document.meta, id: 'other-work', name: 'Other' },
  });
  saveProject(otherDir, otherDocument);
  expect(projectReader.readNativeChapterProjectDocumentWithSha(otherDir).doc.meta).toEqual(
    otherDocument.meta,
  );
  writeFileSync(path.join(otherDir, 'chapters/ch_001.md'), V0);
  const otherId = ensureProject({
    name: 'Other',
    type: 'novel',
    localFingerprint: otherDir,
    path: otherDir,
  }).projectId;
  expect((await reindexChapter(otherId, otherDir, 'ch_001', deps)).outcome).toBe('written');
  const state = snapshot(otherId);
  expect(state.entries.length).toBeGreaterThan(0);
  expect(state.vectors.length).toBeGreaterThan(0);
  expect(state.fts.length).toBeGreaterThan(0);
  return { otherId, otherDir };
}
function seedVectorOnlyOrphan(otherId: string) {
  const vectorId = `${pid}:ch_001#corphan`;
  const entryId = `${pid}:ch_001#c0`;
  const existing = getDb()
    .prepare(
      "SELECT binding_json, payload_json, source_json, policy, owner_hash FROM closure_vector_payload WHERE lane='entry' AND entry_id=? AND retired=0 AND owner_hash IS NOT NULL LIMIT 1",
    )
    .get(entryId) as {
    binding_json: string;
    payload_json: string;
    source_json: string;
    policy: string;
    owner_hash: string;
  };
  getDb()
    .prepare(`INSERT INTO closure_vector_payload
      (payload_key, lane, owner_kind, entry_id, vector_id, binding_json, payload_json, source_json, policy, owner_hash, retired)
      VALUES (?, 'entry', 'entry', ?, ?, ?, ?, ?, ?, ?, 0)`)
    .run(
      `orphan:${otherId}:${vectorId}`,
      entryId,
      vectorId,
      existing.binding_json,
      existing.payload_json,
      existing.source_json,
      existing.policy,
      existing.owner_hash,
    );
  const selected = snapshot().vectors as Array<{ vector_id: string; entry_id: string }>;
  const orphan = selected.find((r) => r.vector_id === vectorId);
  expect(orphan?.entry_id).toBe(entryId);
  return vectorId;
}

/** Real reader and SQLite callback run; mutate genuine source after the boundary identity read. */
function changeAfterBoundaryIdentity(change: () => void) {
  let inside = false;
  let changes = 0;
  const resolveIdentity = sourceObserver.resolveProjectWorkIdentity;
  const readSpy = vi
    .spyOn(sourceObserver, 'resolveProjectWorkIdentity')
    .mockImplementation((...args) => {
      const result = resolveIdentity(...args);
      if (inside) {
        inside = false;
        changes++;
        change();
      }
      return result;
    });
  const db = getDb();
  const transaction = db.transaction.bind(db);
  const transactionSpy = vi.spyOn(db, 'transaction').mockImplementationOnce((fn) =>
    transaction(((...args: Parameters<typeof fn>) => {
      inside = true;
      return fn(...args);
    }) as typeof fn),
  );
  return {
    changes: () => changes,
    restore: () => {
      transactionSpy.mockRestore();
      readSpy.mockRestore();
    },
  };
}

async function assertDeletionPremise(mode: 'missing' | 'empty' | 'orphan', unavailable = false) {
  await seed();
  const { otherId } = await seedOtherProject();
  seedVectorOnlyOrphan(otherId);
  if (mode === 'empty') writeChapter(' \n ');
  else retainMissing('chapters/ch_001.md');
  const before = snapshot();
  const otherBefore = snapshot(otherId);
  const interleave = changeAfterBoundaryIdentity(() => {
    if (unavailable)
      renameSync(
        path.join(projectDir, 'chapters'),
        path.join(projectDir, 'chapters.retained-original'),
      );
    else writeChapter(V1);
  });
  let result;
  try {
    result =
      mode === 'orphan'
        ? await rebuildChapterChunks(pid, projectDir, deps)
        : await reindexChapter(pid, projectDir, 'ch_001', deps);
  } finally {
    interleave.restore();
  }
  expect(interleave.changes()).toBe(1);
  const after = snapshot();
  const otherAfter = snapshot(otherId);
  evidence(`D4-${mode}-${unavailable ? 'unavailable' : 'restored'}`, {
    before,
    after,
    otherBefore,
    otherAfter,
    result,
  });
  expect(after).toEqual(before);
  expect(otherAfter).toEqual(otherBefore);
  if (mode === 'orphan') expect(result).toEqual({ reindexed: 0, orphaned: 0 });
  else
    expect(result).toEqual({ outcome: unavailable ? 'unavailable' : 'superseded', chunkCount: 0 });
}

function changeDuringMetadataAwait(change: () => void) {
  let admissions = 0;
  let scheduled = false;
  let changed = false;
  const resolveIdentity = sourceObserver.resolveProjectWorkIdentity;
  const identitySpy = vi
    .spyOn(sourceObserver, 'resolveProjectWorkIdentity')
    .mockImplementation((...args) => {
      const result = resolveIdentity(...args);
      admissions += 1;
      return result;
    });
  const readCached = localBff.readCachedRawProjectYamlWithSha;
  const metaSpy = vi
    .spyOn(localBff, 'readCachedRawProjectYamlWithSha')
    .mockImplementation((...args) => {
      const result = readCached(...args);
      // Capture (#1) and initial admission (#2) have completed; the next YAML read is the episode-mapping metadata read.
      if (admissions === 2 && !scheduled) {
        scheduled = true;
        queueMicrotask(() => {
          changed = true;
          change();
        });
      }
      return result;
    });
  return {
    changed: () => changed,
    restore: () => {
      metaSpy.mockRestore();
      identitySpy.mockRestore();
    },
  };
}
async function assertMetadataPremise(mode: 'empty' | 'hash-skip' | 'unavailable') {
  await seed();
  const before = snapshot();
  if (mode === 'empty') writeChapter(' \n ');
  const interleave = changeDuringMetadataAwait(() => {
    if (mode === 'unavailable')
      renameSync(
        path.join(projectDir, 'chapters'),
        path.join(projectDir, 'chapters.retained-original'),
      );
    else writeChapter(V1);
  });
  const embedBatch = vi.fn(embedding);
  let result;
  try {
    result = await reindexChapter(pid, projectDir, 'ch_001', { ...deps, embedBatch });
  } finally {
    interleave.restore();
  }
  expect(interleave.changed()).toBe(true);
  const after = snapshot();
  evidence('D4-metadata-' + mode, { before, after, result });
  expect(after).toEqual(before);
  expect(result).toEqual({
    outcome: mode === 'unavailable' ? 'unavailable' : 'superseded',
    chunkCount: 0,
  });
  expect(embedBatch).not.toHaveBeenCalled();
}
describe('chapter writer work admission (real YAML, registry, SQLite and vec)', () => {
  beforeEach(() => {
    activeEmbedHook = undefined;
    embedSpy = undefined;
    fixturePaths.home = mkdtempSync(path.join(tmpdir(), 'chapter-admission-'));
    mkdirSync(path.join(fixturePaths.home, '.closure', 'data'), { recursive: true });
    projectDir = path.join(fixturePaths.home, 'project');
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    document = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('Admission', 'novel'),
      episode_outlines: [
        { id: 'ep-1', index: 0, title: 'First' },
        { id: 'ep-2', index: 1, title: 'Second' },
      ],
      novel: {
        chapters: [
          {
            id: 'ch_001',
            title: 'First',
            sort_order: 0,
            sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch_001.md' }],
          },
          {
            id: 'ch_002',
            title: 'Second',
            sort_order: 1,
            sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ch_002.md' }],
          },
        ],
      },
    });
    saveDocument();
    pid = ensureProject({
      name: 'Admission',
      type: 'novel',
      localFingerprint: projectDir,
      path: projectDir,
    }).projectId;
    expect(resolveProjectWorkIdentity(projectDir)).toEqual({
      ok: true,
      identity: { namespace: 'project', workId: document.meta.id, registryId: pid },
    });
    seedQualifiedSummary(pid, projectDir, 'ep-1');
    installOwner();
  });
  afterEach(async () => {
    activeEmbedHook = undefined;
    embedSpy = undefined;
    await closeVectorIntegration();
    vi.restoreAllMocks();
    closeDb();
    resetSqliteVecState();
    // Retain the exact owned fixture and all pre/post evidence; no filesystem cleanup.
  });

  it('RED work-only drift after ENTERED preserves ordered A rows and binary vectors', async () => {
    await seed();
    const before = snapshot();
    writeChapter(V1);
    const gate = gatedEmbed();
    const pending = reindexChapter(pid, projectDir, 'ch_001', {
      ...deps,
      embedBatch: gate.embedBatch,
    });
    let result;
    try {
      await awaitEntered(gate.entered, pending);
      const consumedChapter = readFileSync(path.join(projectDir, 'chapters/ch_001.md'));
      changeWork();
      expect(readFileSync(path.join(projectDir, 'chapters/ch_001.md'))).toEqual(consumedChapter);
    } finally {
      gate.release();
      result = await pending;
    }
    const after = snapshot();
    evidence('work-only', { before, after, result, modelCalls: gate.embedBatch.mock.calls.length });
    expect(after).toEqual(before);
    expect(result).toEqual({ outcome: 'superseded', chunkCount: 0 });
    expect(gate.embedBatch).toHaveBeenCalledTimes(1);
  });

  it('RED registry-only rebind preserves archived A and current B rows', async () => {
    await seed();
    const before = snapshot();
    writeChapter(V1);
    const gate = gatedEmbed();
    const pending = reindexChapter(pid, projectDir, 'ch_001', {
      ...deps,
      embedBatch: gate.embedBatch,
    });
    let replacement: string;
    let bBefore;
    let result;
    try {
      await awaitEntered(gate.entered, pending);
      replacement = rebindRegistry();
      expect((await reindexChapter(replacement, projectDir, 'ch_001', deps)).outcome).toBe(
        'written',
      );
      bBefore = snapshot(replacement);
      expect(bBefore.entries.length).toBeGreaterThan(0);
      expect(bBefore.vectors.length).toBeGreaterThan(0);
      expect(bBefore.fts.length).toBeGreaterThan(0);
    } finally {
      gate.release();
      result = await pending;
    }
    const after = snapshot();
    const bAfter = snapshot(replacement);
    evidence('registry-only', { before, after, bBefore, bAfter, result });
    expect(after).toEqual(before);
    expect(bAfter).toEqual(bBefore);
    expect(result).toEqual({ outcome: 'unavailable', chunkCount: 0 });
  });

  it('RED identity drift plus boundary absence cannot clear A or B', async () => {
    await seed();
    const before = snapshot();
    writeChapter(V1);
    const gate = gatedEmbed();
    const pending = reindexChapter(pid, projectDir, 'ch_001', {
      ...deps,
      embedBatch: gate.embedBatch,
    });
    let replacement: string;
    let bBefore;
    let result;
    try {
      await awaitEntered(gate.entered, pending);
      changeWork();
      replacement = rebindRegistry();
      expect((await reindexChapter(replacement, projectDir, 'ch_001', deps)).outcome).toBe(
        'written',
      );
      bBefore = snapshot(replacement);
      expect(bBefore.entries.length).toBeGreaterThan(0);
      expect(bBefore.vectors.length).toBeGreaterThan(0);
      expect(bBefore.fts.length).toBeGreaterThan(0);
      retainMissing('chapters/ch_001.md');
    } finally {
      gate.release();
      result = await pending;
    }
    const after = snapshot();
    const bAfter = snapshot(replacement);
    evidence('boundary-absence', { before, after, bBefore, bAfter, result });
    expect(after).toEqual(before);
    expect(bAfter).toEqual(bBefore);
    expect(result).toEqual({ outcome: 'unavailable', chunkCount: 0 });
  });

  it('unreadable identity during embedding is unavailable and preserves all rows', async () => {
    await seed();
    const before = snapshot();
    writeChapter(V1);
    const gate = gatedEmbed();
    const pending = reindexChapter(pid, projectDir, 'ch_001', {
      ...deps,
      embedBatch: gate.embedBatch,
    });
    let result;
    try {
      await awaitEntered(gate.entered, pending);
      retainMissing('project.yaml');
    } finally {
      gate.release();
      result = await pending;
    }
    expect(snapshot()).toEqual(before);
    expect(result).toEqual({ outcome: 'unavailable', chunkCount: 0 });
  });

  it('stable A can finish while another real project is registered elsewhere', async () => {
    await seed();
    writeChapter(V1);
    const gate = gatedEmbed();
    const pending = reindexChapter(pid, projectDir, 'ch_001', {
      ...deps,
      embedBatch: gate.embedBatch,
    });
    let result;
    try {
      await awaitEntered(gate.entered, pending);
      const elsewhere = path.join(fixturePaths.home, 'other');
      mkdirSync(elsewhere);
      saveProject(elsewhere, createEmptyProjectDocument('Other', 'novel'));
      ensureProject({ name: 'Other', type: 'novel', localFingerprint: elsewhere, path: elsewhere });
    } finally {
      gate.release();
      result = await pending;
    }
    expect(result?.outcome).toBe('written');
    expect(gate.embedBatch).toHaveBeenCalledTimes(1);
    expect(snapshot().vectors.length).toBeGreaterThan(0);
  });

  it('stable identity null model remains FTS-only pending embed', async () => {
    await closeVectorIntegration();
    writeChapter(V1);
    const result = await reindexChapter(pid, projectDir, 'ch_001', { resolveModel: () => null });
    expect(result.outcome).toBe('written');
    const state = snapshot();
    expect(state.entries.length).toBeGreaterThan(0);
    expect(state.fts.length).toBe(state.entries.length);
    expect(state.vectors).toHaveLength(0);
    const rows = state.entries as Array<{ content_hash: string | null; model: string | null }>;
    expect(rows.every((r) => r.content_hash === null && r.model === null)).toBe(true);
  });

  it('stable identity genuine missing source still clears entry FTS and vectors', async () => {
    await seed();
    retainMissing('chapters/ch_001.md');
    expect(await reindexChapter(pid, projectDir, 'ch_001', deps)).toEqual({
      outcome: 'missing',
      chunkCount: 0,
    });
    expect(snapshot()).toEqual({ entries: [], vectors: [], fts: [] });
  });

  it('stable identity genuine empty source still clears entry FTS and vectors', async () => {
    await seed();
    writeChapter(' \n\n ');
    expect(await reindexChapter(pid, projectDir, 'ch_001', deps)).toEqual({
      outcome: 'empty',
      chunkCount: 0,
    });
    expect(snapshot()).toEqual({ entries: [], vectors: [], fts: [] });
  });

  it('stable identity orphan rebuild still clears rows and counts actual deletion', async () => {
    await seed();
    retainMissing('chapters/ch_001.md');
    expect(await rebuildChapterChunks(pid, projectDir, deps)).toEqual({
      reindexed: 0,
      orphaned: 1,
    });
    expect(snapshot()).toEqual({ entries: [], vectors: [], fts: [] });
  });

  it('missing malformed or mismatched identity cannot hash-skip replace or clear', async () => {
    await seed();
    const before = snapshot();
    const original = readFileSync(path.join(projectDir, 'project.yaml'));
    const embedBatch = vi.fn(embedding);
    retainMissing('project.yaml');
    expect((await reindexChapter(pid, projectDir, 'ch_001', { ...deps, embedBatch })).outcome).toBe(
      'unavailable',
    );
    writeFileSync(path.join(projectDir, 'project.yaml'), 'meta: [unterminated');
    expect((await reindexChapter(pid, projectDir, 'ch_001', { ...deps, embedBatch })).outcome).toBe(
      'unavailable',
    );
    writeFileSync(path.join(projectDir, 'project.yaml'), 'meta: {}\n');
    expect((await reindexChapter(pid, projectDir, 'ch_001', { ...deps, embedBatch })).outcome).toBe(
      'unavailable',
    );
    writeFileSync(path.join(projectDir, 'project.yaml'), original);
    rebindRegistry();
    retainMissing('chapters/ch_001.md');
    expect((await reindexChapter(pid, projectDir, 'ch_001', { ...deps, embedBatch })).outcome).toBe(
      'unavailable',
    );
    expect(await rebuildChapterChunks(pid, projectDir, deps)).toEqual({
      reindexed: 0,
      orphaned: 0,
    });
    expect(snapshot()).toEqual(before);
    expect(embedBatch).not.toHaveBeenCalled();
  });

  it('whole-project physical alias of the registered root remains admitted', async () => {
    writeChapter(V1);
    const alias = path.join(fixturePaths.home, 'project-alias');
    symlinkSync(projectDir, alias, 'junction');
    expect(getProject(alias)).toBeUndefined();
    expect((await reindexChapter(pid, alias, 'ch_001', deps)).outcome).toBe('written');
    expect((await reindexChapter(pid, alias, 'ch_001', deps)).outcome).toBe('hash-skip');
  });

  it('rebuild retains original admission across the next chapter', async () => {
    await seed();
    await seed('ch_002');
    const before = snapshot();
    writeChapter(V1);
    writeChapter(V1, 'ch_002');
    const gate = gatedEmbed();
    const pending = rebuildChapterChunks(pid, projectDir, { ...deps, embedBatch: gate.embedBatch });
    let result;
    try {
      await awaitEntered(gate.entered, pending);
      changeWork();
    } finally {
      gate.release();
      result = await pending;
    }
    expect(snapshot()).toEqual(before);
    expect(result).toEqual({ reindexed: 0, orphaned: 0 });
    expect(gate.embedBatch).toHaveBeenCalledTimes(1);
  });

  it('actual SQL transaction callback refuses late drift for replace missing empty and orphan', async () => {
    const originalDocument = document;
    let entered = 0;
    for (const mode of ['replace', 'missing', 'empty', 'orphan']) {
      document = originalDocument;
      saveDocument();
      const chapterId = `txn_${mode}`;
      await seed(chapterId);
      const before = snapshot();
      if (mode === 'missing' || mode === 'orphan') retainMissing(`chapters/${chapterId}.md`);
      else writeChapter(mode === 'empty' ? ' \n ' : V1, chapterId);
      const db = getDb();
      const actualTransaction = db.transaction.bind(db);
      // Interleave genuine YAML mutation after SQLite BEGIN, before the writer callback.
      // The actual callback, SQL, identity resolver and transaction remain in use.
      const spy = vi.spyOn(db, 'transaction').mockImplementationOnce((fn) =>
        actualTransaction(((...args: Parameters<typeof fn>) => {
          entered++;
          changeWork();
          return fn(...args);
        }) as typeof fn),
      );
      try {
        if (mode === 'orphan') {
          expect(await rebuildChapterChunks(pid, projectDir, deps)).toEqual({
            reindexed: 0,
            orphaned: 0,
          });
        } else {
          expect(await reindexChapter(pid, projectDir, chapterId, deps)).toEqual({
            outcome: 'superseded',
            chunkCount: 0,
          });
        }
      } finally {
        spy.mockRestore();
      }
      expect(snapshot()).toEqual(before);
    }
    expect(entered).toBe(4);
  });

  it('later rebuild refusal preserves an earlier legitimate committed chapter', async () => {
    await seed();
    await seed('ch_002');
    writeChapter(V1);
    writeChapter(V1, 'ch_002');
    let calls = 0;
    let committed;
    activeEmbedHook = async (texts) => {
      if (++calls === 2) {
        committed = snapshot();
        changeWork();
      }
      return texts.map((text) => deterministicUnitVector(text, 128));
    };
    const result = await rebuildChapterChunks(pid, projectDir, deps);
    activeEmbedHook = undefined;
    expect(calls).toBe(2);
    expect(result).toEqual({ reindexed: 1, orphaned: 0 });
    expect(snapshot()).toEqual(committed);
  });

  it('queued rebuild retains admission captured before waiting including orphan cleanup', async () => {
    await seed();
    await seed('ch_002');
    const before = snapshot();
    writeChapter(V1);
    const gate = gatedEmbed();
    const first = rebuildChapterChunks(pid, projectDir, { ...deps, embedBatch: gate.embedBatch });
    let queued: ReturnType<typeof rebuildChapterChunks> | undefined;
    let result;
    try {
      await awaitEntered(gate.entered, first);
      retainMissing('chapters/ch_002.md');
      const captured = deferred();
      const realResolve = sourceObserver.resolveProjectWorkIdentity;
      const spy = vi
        .spyOn(sourceObserver, 'resolveProjectWorkIdentity')
        .mockImplementation((...args) => {
          const actual = realResolve(...args);
          captured.resolve();
          return actual;
        });
      queued = rebuildChapterChunks(pid, projectDir, deps);
      await captured.promise;
      spy.mockRestore();
      changeWork();
      rebindRegistry();
    } finally {
      gate.release();
      await first;
      if (queued) result = await queued;
    }
    expect(snapshot()).toEqual(before);
    expect(result).toEqual({ reindexed: 0, orphaned: 0 });
    expect(gate.embedBatch).toHaveBeenCalledTimes(1);
  });
  it('D4 RED CR36 missing source restored after identity read preserves A B and prefix orphan', async () => {
    await assertDeletionPremise('missing');
  });
  it('D4 RED CR36 empty source gains content after identity read preserves A B and prefix orphan', async () => {
    await assertDeletionPremise('empty');
  });
  it('D4 RED CR36 orphan source restored after identity read preserves A B and prefix orphan', async () => {
    await assertDeletionPremise('orphan');
  });
  it('D4 CR36 missing cleanup becomes unavailable after identity read and preserves rows', async () => {
    await assertDeletionPremise('missing', true);
  });
  it('D4 CR36 empty cleanup becomes unavailable after identity read and preserves rows', async () => {
    await assertDeletionPremise('empty', true);
  });
  it('D4 CR36 orphan cleanup becomes unavailable after identity read and preserves rows', async () => {
    await assertDeletionPremise('orphan', true);
  });
  it('D4 RED CR37 unexpected registry read failure is bounded and diagnosable', async () => {
    await seed();
    const before = snapshot();
    const warn = vi.spyOn(getLogger(), 'warn');
    const originalRead = projectRepository.getProjectById;
    const failure = new Error('owned unexpected registry failure: ' + 'x'.repeat(2000));
    const read = vi.spyOn(projectRepository, 'getProjectById').mockImplementationOnce((id) => {
      expect(originalRead(id)?.projectId).toBe(pid);
      throw failure;
    });
    const embedBatch = vi.fn(embedding);
    let result;
    try {
      result = await reindexChapter(pid, projectDir, 'ch_001', { ...deps, embedBatch });
    } finally {
      read.mockRestore();
    }
    expect(result).toEqual({ outcome: 'unavailable', chunkCount: 0 });
    expect(snapshot()).toEqual(before);
    expect(embedBatch).not.toHaveBeenCalled();
    const calls = warn.mock.calls.filter(
      (call) =>
        call[1] === 'chapter chunk work admission: identity read failed - existing rows preserved',
    );
    evidence('D4-diagnostics', { result, diagnosticCalls: calls });
    expect(calls).toHaveLength(1);
    const fields = calls[0]![0] as { projectId: string; err: string };
    expect(fields.projectId).toBe(pid);
    expect(fields.err).toBe(failure.message.slice(0, 1024));
  });
  it('D4 CR38 early unavailable completion is observed before ENTERED and settled in finally', async () => {
    await seed();
    const before = snapshot();
    retainMissing('project.yaml');
    const gate = gatedEmbed();
    const pending = reindexChapter(pid, projectDir, 'ch_001', {
      ...deps,
      embedBatch: gate.embedBatch,
    });
    let result;
    try {
      await expect(awaitEntered(gate.entered, pending)).rejects.toThrow(
        'Indexing settled before embedding ENTERED',
      );
    } finally {
      gate.release();
      result = await pending;
    }
    expect(result).toEqual({ outcome: 'unavailable', chunkCount: 0 });
    expect(gate.embedBatch).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
  });
  it('D4 CR38 early indexing rejection is observed before ENTERED and settled in finally', async () => {
    await seed();
    const before = snapshot();
    writeChapter(V1);
    const failure = new Error('owned early model resolver rejection');
    const gate = gatedEmbed();
    const db = getDb();
    const origPrepare = db.prepare.bind(db);
    // Reject on the pre-embed content_hash lookup before embedding enters.
    const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('SELECT content_hash, rating_scope FROM closure_entry')) {
        spy.mockRestore();
        throw failure;
      }
      return origPrepare(sql);
    }) as typeof db.prepare);
    const pending = reindexChapter(pid, projectDir, 'ch_001', deps);
    try {
      await expect(awaitEntered(gate.entered, pending)).rejects.toBe(failure);
    } finally {
      spy.mockRestore();
      gate.release();
      await expect(pending).rejects.toBe(failure);
    }
    expect(gate.embedBatch).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
  });
  it('D4 CR39 same path root replacement with unchanged work and source is superseded', async () => {
    await seed();
    const before = snapshot();
    writeChapter(V1);
    const identityBefore = resolveProjectWorkIdentity(projectDir);
    const gate = gatedEmbed();
    const pending = reindexChapter(pid, projectDir, 'ch_001', {
      ...deps,
      embedBatch: gate.embedBatch,
    });
    let result;
    try {
      await awaitEntered(gate.entered, pending);
      const yaml = readFileSync(path.join(projectDir, 'project.yaml'));
      const source = readFileSync(path.join(projectDir, 'chapters/ch_001.md'));
      renameSync(projectDir, projectDir + '.retained-original');
      mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
      writeFileSync(path.join(projectDir, 'project.yaml'), yaml);
      writeFileSync(path.join(projectDir, 'chapters/ch_001.md'), source);
      expect(resolveProjectWorkIdentity(projectDir)).toEqual(identityBefore);
    } finally {
      gate.release();
      result = await pending;
    }
    expect(result).toEqual({ outcome: 'superseded', chunkCount: 0 });
    expect(snapshot()).toEqual(before);
    expect(gate.embedBatch).toHaveBeenCalledTimes(1);
  });
  it('D4 CR39 initial A writer with B root preserves both real publications', async () => {
    await seed();
    const { otherId, otherDir } = await seedOtherProject();
    const before = snapshot();
    const otherBefore = snapshot(otherId);
    const embedBatch = vi.fn(embedding);
    expect(await reindexChapter(pid, otherDir, 'ch_001', { ...deps, embedBatch })).toEqual({
      outcome: 'superseded',
      chunkCount: 0,
    });
    expect(snapshot()).toEqual(before);
    expect(snapshot(otherId)).toEqual(otherBefore);
    expect(embedBatch).not.toHaveBeenCalled();
  });
  it('D4 CR39 conflicting registered whole project alias preserves A and alias registry', async () => {
    await seed();
    const alias = path.join(fixturePaths.home, 'registered-alias');
    symlinkSync(projectDir, alias, 'junction');
    const otherId = ensureProject({
      name: 'Alias',
      type: 'novel',
      localFingerprint: alias,
      path: alias,
    }).projectId;
    expect(otherId).not.toBe(pid);
    expect((await reindexChapter(otherId, alias, 'ch_001', deps)).outcome).toBe('written');
    const before = snapshot();
    const otherBefore = snapshot(otherId);
    expect(otherBefore.entries.length).toBeGreaterThan(0);
    expect(otherBefore.vectors.length).toBeGreaterThan(0);
    expect(otherBefore.fts.length).toBeGreaterThan(0);
    const embedBatch = vi.fn(embedding);
    expect(await reindexChapter(pid, alias, 'ch_001', { ...deps, embedBatch })).toEqual({
      outcome: 'superseded',
      chunkCount: 0,
    });
    expect(snapshot()).toEqual(before);
    expect(snapshot(otherId)).toEqual(otherBefore);
    expect(embedBatch).not.toHaveBeenCalled();
  });
  it('D4 CR40 vector only prefix orphan survives refusal and stable missing cleanup selects it', async () => {
    await seed();
    const { otherId } = await seedOtherProject();
    const otherPublished = snapshot(otherId);
    const vectorId = seedVectorOnlyOrphan(otherId);
    const before = snapshot();
    const otherBefore = snapshot(otherId);
    const originalDocument = document;
    writeChapter(V1);
    const gate = gatedEmbed();
    const pending = reindexChapter(pid, projectDir, 'ch_001', {
      ...deps,
      embedBatch: gate.embedBatch,
    });
    let result;
    try {
      await awaitEntered(gate.entered, pending);
      changeWork();
    } finally {
      gate.release();
      result = await pending;
    }
    expect(result).toEqual({ outcome: 'superseded', chunkCount: 0 });
    expect(snapshot()).toEqual(before);
    expect(snapshot(otherId)).toEqual(otherBefore);
    document = originalDocument;
    saveDocument();
    retainMissing('chapters/ch_001.md');
    expect(await reindexChapter(pid, projectDir, 'ch_001', deps)).toEqual({
      outcome: 'missing',
      chunkCount: 0,
    });
    expect(snapshot()).toEqual({ entries: [], vectors: [], fts: [] });
    expect(
      (snapshot(otherId).vectors as Array<{ vector_id: string }>).some(
        (r) => r.vector_id === vectorId,
      ),
    ).toBe(false);
    expect(snapshot(otherId)).toEqual(otherPublished);
  });

  it('D4 RED CR36 missing chapters directory is unavailable and cannot establish orphan absence', async () => {
    await seed();
    const before = snapshot();
    renameSync(
      path.join(projectDir, 'chapters'),
      path.join(projectDir, 'chapters.retained-original'),
    );
    const result = await rebuildChapterChunks(pid, projectDir, deps);
    const after = snapshot();
    evidence('D4-missing-directory', { before, after, result });
    expect(after).toEqual(before);
    expect(result).toEqual({ reindexed: 0, orphaned: 0 });
  });
  it('D4 RED CR36 changed text during metadata await cannot clear an initially empty chapter', async () => {
    await assertMetadataPremise('empty');
  });
  it('D4 RED CR36 changed text during metadata await cannot report stale hash skip', async () => {
    await assertMetadataPremise('hash-skip');
  });
  it('D4 RED CR36 unavailable source during metadata await cannot report current hash skip', async () => {
    await assertMetadataPremise('unavailable');
  });
  it('D4 RED CR41 initial archive refuses indexing and cleanup while registry history remains readable', async () => {
    await seed();
    const before = snapshot();
    const source = readFileSync(path.join(projectDir, 'chapters/ch_001.md'));
    expect(projectRepository.archiveProject(projectDir)).toBe(true);
    expect(projectRepository.getProjectById(pid)?.deletedAt).toBeTypeOf('string');
    const embedBatch = vi.fn(embedding);
    const first = await reindexChapter(pid, projectDir, 'ch_001', { ...deps, embedBatch });
    retainMissing('chapters/ch_001.md');
    const clear = await reindexChapter(pid, projectDir, 'ch_001', { ...deps, embedBatch });
    const rebuild = await rebuildChapterChunks(pid, projectDir, deps);
    const after = snapshot();
    evidence('D4-initial-archive', { before, after, first, clear, rebuild });
    expect(first).toEqual({ outcome: 'unavailable', chunkCount: 0 });
    expect(clear).toEqual({ outcome: 'unavailable', chunkCount: 0 });
    expect(rebuild).toEqual({ reindexed: 0, orphaned: 0 });
    expect(after).toEqual(before);
    expect(readFileSync(path.join(projectDir, 'chapters/ch_001.md.retained-original'))).toEqual(
      source,
    );
    expect(projectRepository.getProjectById(pid)?.projectId).toBe(pid);
    expect(embedBatch).not.toHaveBeenCalled();
  });
  it('D4 RED CR41 archive after actual embedding ENTERED preserves indexed history', async () => {
    await seed();
    const before = snapshot();
    writeChapter(V1);
    const gate = gatedEmbed();
    const pending = reindexChapter(pid, projectDir, 'ch_001', {
      ...deps,
      embedBatch: gate.embedBatch,
    });
    let result;
    try {
      await awaitEntered(gate.entered, pending);
      expect(projectRepository.archiveProject(projectDir)).toBe(true);
      expect(projectRepository.getProjectById(pid)?.deletedAt).toBeTypeOf('string');
    } finally {
      gate.release();
      result = await pending;
    }
    const after = snapshot();
    evidence('D4-archive-after-entered', { before, after, result });
    expect(after).toEqual(before);
    expect(result).toEqual({ outcome: 'unavailable', chunkCount: 0 });
    expect(projectRepository.getProjectById(pid)?.projectId).toBe(pid);
    expect(gate.embedBatch).toHaveBeenCalledTimes(1);
  });
  it('D4 RED CR42 two aliases share physical rebuild queue and reuse first publication', async () => {
    await seed();
    writeChapter(V1);
    const alias1 = path.join(fixturePaths.home, 'alias-one');
    const alias2 = path.join(fixturePaths.home, 'alias-two');
    symlinkSync(projectDir, alias1, 'junction');
    symlinkSync(projectDir, alias2, 'junction');
    const gate = gatedEmbed();
    const first = rebuildChapterChunks(pid, alias1, { ...deps, embedBatch: gate.embedBatch });
    const secondEmbed = vi.fn(embedding);
    let second: ReturnType<typeof rebuildChapterChunks> | undefined;
    let firstResult;
    let secondResult;
    try {
      await awaitEntered(gate.entered, first);
      const captured = deferred();
      const actualResolve = sourceObserver.resolveProjectWorkIdentity;
      const spy = vi
        .spyOn(sourceObserver, 'resolveProjectWorkIdentity')
        .mockImplementation((...args) => {
          const actual = actualResolve(...args);
          captured.resolve();
          return actual;
        });
      try {
        second = rebuildChapterChunks(pid, alias2, { ...deps, embedBatch: secondEmbed });
        await awaitEntered(captured.promise, second);
      } finally {
        spy.mockRestore();
      }
    } finally {
      gate.release();
      firstResult = await first;
      if (second) secondResult = await second;
    }
    evidence('D4-alias-queue', {
      firstResult,
      secondResult,
      firstCalls: gate.embedBatch.mock.calls.length,
      secondCalls: secondEmbed.mock.calls.length,
    });
    expect(firstResult).toEqual({ reindexed: 1, orphaned: 0 });
    expect(secondResult).toEqual({ reindexed: 0, orphaned: 0 });
    expect(gate.embedBatch).toHaveBeenCalledTimes(1);
    expect(secondEmbed).not.toHaveBeenCalled();
  });
});
