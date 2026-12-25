import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  collectWorkSourceManifestRefs,
  globalLaneSourceManifestSchema,
  sourceLifecycleRefSchema,
  workSourceManifestSchema,
  type CraftCard,
  type ResolvedModel,
} from '@closure/shared-contracts';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';

const state = vi.hoisted(() => ({
  home: '',
  embeds: [] as { text: string; hash: string }[],
  openFiles: new Map<number, string>(),
  inputEvents: [] as string[],
  afterRead: undefined as undefined | ((target: string) => void),
}));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args);
      state.openFiles.set(fd, String(args[0]));
      return fd;
    },
    closeSync: (fd: number) => {
      state.openFiles.delete(fd);
      return actual.closeSync(fd);
    },
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const bytes = actual.readFileSync(...args);
      const target = typeof args[0] === 'number' ? state.openFiles.get(args[0]) : String(args[0]);
      if (target) state.afterRead?.(target);
      return bytes;
    },
  };
});
vi.mock('@closure/storage-engine/db/settingMd', async (original) => {
  const actual = await original<typeof import('@closure/storage-engine/db/settingMd')>();
  return {
    ...actual,
    parseSettingMd: (text: string) => {
      const parsed = actual.parseSettingMd(text);
      state.inputEvents.push(`parsed:${parsed.frontmatter.id}`);
      return parsed;
    },
  };
});
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const resolveHome = () =>
    state.home || process.env.HOME || process.env.USERPROFILE || actual.homedir();
  return { ...actual, homedir: resolveHome, default: { ...actual, homedir: resolveHome } };
});
vi.mock('electron', () => ({
  app: { getPath: () => state.home || process.env.APPDATA!, isPackaged: false },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({}),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveSummaryModel: () => null,
  resolveRerankModel: () => null,
  resolveModel: () => {
    throw new Error('Real model forbidden');
  },
  handleGenerateText: () => {
    throw new Error('Real provider forbidden');
  },
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { closeVectorIntegration, installVectorIntegration } from '../main/db/vectorIntegration';
import { registeredAssetEntryId } from '@closure/storage-engine/db/registeredAssetIdentity';
import { createRecipe, describeEmbeddingRecipe } from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import {
  archiveProject,
  ensureProject,
  listProjects,
} from '@closure/storage-engine/db/projectRepository';
import { upsertAsset, updateAsset, listAssets } from '@closure/storage-engine/db/assetRepository';
import { reindexAsset } from '../main/db/closureIndexer';
import { reindexAssetCards } from '../main/db/assetCardsIndexer';
import { reindexSettingMd, settingEntryId } from '../main/db/settingMdIndexer';
import { reindexChapter } from '../main/db/chapterChunkIndexer';
import {
  reindexChapterSummaryEntry,
  chapterSummaryEntryId,
} from '../main/db/chapterSummaryIndexer';
import {
  publishWorldGeneration,
  readChapterSummaryGeneration,
  upsertChapterSummary,
} from '../main/db/worldStateRepository';
import {
  materializeChapterSummaryCore,
  waitForSummaryIndexQueue,
} from '../main/db/worldStateMaterialize';
import { recordEpisodeMentionsCore } from '../main/db/mentionLedgerMaterialize';
import { reindexCraftDoc } from '../main/db/closureCraftIndexer';
import { _setCraftKbBundledDirForTest } from '@closure/storage-engine/db/craftKbPaths';
import {
  insertCraftCard,
  reviewCraftCard,
  cardCraftId,
  getCraftCard,
} from '../main/db/closureCraftCardRepository';
import { insertCraftTerm } from '../main/db/closureCraftTermRepository';
import {
  registerMaterial,
  getMaterialRow,
  currentGlobalMaterialOwnerBinding,
  derivedRelPathForMaterial,
} from '../main/db/materialIndexer';
import {
  captureWorkSourceManifest,
  captureGlobalLaneSourceManifest,
  captureRegisteredSourceInputHandoff,
  observeSourceLive,
  qualifyDerived,
  validateExpectedSources,
} from '../main/fs/sourceObserver';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';

const roots: string[] = [];
const resourcesDescriptor = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
function evidence(name: string, facts: unknown) {
  const directory = process.env.HANDOFF_EVIDENCE ?? path.join(state.home, 'test-evidence');
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, name + '.json'), JSON.stringify(facts, null, 2) + '\n');
}
const model: ResolvedModel = {
  keyId: 'test-only',
  modelId: 'source-handoff-test',
  protocol: 'openai-compatible',
  baseUrl: 'http://owned.invalid',
  apiKey: 'test-only',
  capability: 'embedding',
};
async function embed(_model: ResolvedModel, text: string) {
  const hash = sha(text);
  state.embeds.push({ text, hash });
  const vector = Array<number>(1024).fill(0);
  vector[0] = 1;
  vector[1 + (parseInt(hash.slice(0, 4), 16) % 1023)] = 1;
  return vector;
}
const deps = {
  resolveModel: () => model,
  embed,
  embedBatch: async (resolved: ResolvedModel, texts: string[]) =>
    Promise.all(texts.map((text) => embed(resolved, text))),
  resolveSummaryModel: () => null,
};
const handoffRecipe = createRecipe({
  mode: 'local',
  selectionRevision: 'source-handoff',
  dimension: 128,
  build: {
    transformers: '4.3.2',
    ort: '1.31.1',
    platform: 'win32',
    arch: 'x64',
    provider: 'cpu',
    nativePayloadSha256: 'a'.repeat(64),
  },
});
const handoffDescriptor = describeEmbeddingRecipe(handoffRecipe);
function home() {
  state.home = mkdtempSync(path.join(tmpdir(), 'vector-source-handoff-'));
  state.embeds = [];
  state.afterRead = undefined;
  state.inputEvents = [];
  const resources = path.join(state.home, 'owned-default-resources');
  mkdirSync(path.join(resources, 'craft-kb'), { recursive: true });
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resources });
  allowPath(state.home);
  roots.push(state.home);
  getDb();
  installVectorIntegration({
    directory: path.join(state.home, 'vectors'),
    selectionRevision: 'source-handoff',
    resources: createLocalResources(),
    assertCurrent() {},
    unload: async () => {},
    provider: {
      descriptor: handoffDescriptor,
      async embed(context, inputs) {
        const vectors = inputs.map((input) => {
          const text = 'text' in input ? input.text : JSON.stringify(input);
          const hash = sha(text);
          state.embeds.push({ text, hash });
          const vec = Array<number>(128).fill(0);
          vec[0] = 1;
          vec[1 + (parseInt(hash.slice(0, 4), 16) % 127)] = 1;
          return vec;
        });
        return {
          projectId: context.projectId,
          requestId: context.requestId,
          indexGeneration: context.indexGeneration,
          selectionRevision: context.selectionRevision,
          recipe: { id: handoffRecipe.id },
          vectors,
        };
      },
    },
  });
}
function project(name: string) {
  const root = path.join(state.home, name);
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  const doc = createEmptyProjectDocument(name);
  doc.novel = {
    chapters: [
      {
        id: 'chapter-1',
        title: 'Opening',
        sort_order: 0,
        sections: [
          {
            id: 'section-1',
            sort_order: 0,
            content_file: path.posix.join('chapters', 'chapter-1.md'),
          },
        ],
      },
    ],
    story_decisions: [],
  };
  Object.assign(doc, { episode_outlines: [{ id: 'episode-1', index: 0, title: 'Opening' }] });
  const cardId = randomUUID();
  doc.asset_cards = [
    {
      id: cardId,
      type: 'character',
      name: 'Handoff Hero',
      summary: 'Original author card',
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'draft',
    },
  ];
  writeFileSync(
    path.join(root, 'chapters', 'chapter-1.md'),
    '# Opening\nHero walks into the archive.',
  );
  saveProject(root, doc);
  const registration = ensureProject({ name, type: 'novel', localFingerprint: root, path: root });
  return { root, doc, id: registration.projectId, cardId };
}
type Work = ReturnType<typeof project>;
async function manifest(work: Work) {
  const result = await captureWorkSourceManifest(work.root);
  if ('error' in result) throw new Error(result.error + ': ' + result.message);
  return workSourceManifestSchema.parse(result);
}
function semantic(value: Awaited<ReturnType<typeof manifest>>) {
  return {
    refs: collectWorkSourceManifestRefs(value),
    originalVectorInputs: value.originalVectorInputs,
  };
}
function projectRows(work: Work) {
  return getDb()
    .prepare(
      'SELECT entry_id,project_id,source_kind,body_text,index_text,content_hash,model,dim FROM closure_entry WHERE project_id=? ORDER BY entry_id',
    )
    .all(work.id);
}
function projectVectors(work: Work) {
  return getDb()
    .prepare(
      `SELECT payload_key, entry_id, vector_id, policy, owner_hash
       FROM closure_vector_payload
       WHERE lane='entry' AND retired=0 AND owner_hash IS NOT NULL
         AND json_extract(binding_json,'$.work.registryId')=?
       ORDER BY vector_id`,
    )
    .all(work.id) as Array<{
    payload_key: string;
    entry_id: string;
    vector_id: string;
    policy: string;
    owner_hash: string;
  }>;
}
afterEach(async () => {
  state.afterRead = undefined;
  _setCraftKbBundledDirForTest(undefined);
  await waitForSummaryIndexQueue();
  await closeVectorIntegration();
  closeDb();
  if (resourcesDescriptor) Object.defineProperty(process, 'resourcesPath', resourcesDescriptor);
  else Reflect.deleteProperty(process, 'resourcesPath');
  for (const root of roots.splice(0)) {
    revokePath(root);
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {}
  }
});

it('ACS8 closed registered works and settings edits before reindex retain actual original inputs', async () => {
  home();
  const opened = project('selected-work'),
    closed = project('closed-work');
  expect(opened.doc.meta.id).not.toBe(closed.doc.meta.id);
  expect(opened.id).not.toBe(closed.id);
  expect(
    listProjects()
      .map((row) => row.projectId)
      .sort(),
  ).toEqual([opened.id, closed.id].sort());
  // No UI or host is opened for closed-work; registry/path APIs can still read it.
  const discovered = await Promise.all(
    listProjects().map(async (row) => {
      const value = await captureWorkSourceManifest(row.path!);
      if ('error' in value) throw new Error(value.error);
      return workSourceManifestSchema.parse(value);
    }),
  );
  expect(discovered).toHaveLength(2);
  expect(
    discovered
      .map((row) => {
        if (row.work.namespace !== 'project')
          throw new Error('project manifest must retain project identity');
        return row.work.workId;
      })
      .sort(),
  ).toEqual([opened.doc.meta.id, closed.doc.meta.id].sort());
  expect(discovered.every((row) => row.chapters.length === 1)).toBe(true);
  await reindexAssetCards(closed.root, deps);
  await reindexChapter(closed.id, closed.root, 'chapter-1', deps);
  mkdirSync(path.join(closed.root, 'settings', 'lore'), { recursive: true });
  const setting = path.join(closed.root, 'settings', 'lore', 'archive.md');
  const initial =
    '---\nid: archive-lore\ntype: location\nsummary: Author curated archive\n---\n# Archive\nThe archive is north.';
  writeFileSync(setting, initial);
  expect(await reindexSettingMd(closed.root, setting, deps)).toBe(true);
  const before = await manifest(closed),
    beforeRows = projectRows(closed);
  const beforeYaml = readFileSync(path.join(closed.root, 'project.yaml'));
  const afterText = initial.replace('north', 'south');
  writeFileSync(setting, afterText);
  const beforeReindex = await manifest(closed);
  expect(projectRows(closed)).toEqual(beforeRows);
  expect(before.originalVectorInputs).toEqual([
    {
      kind: 'setting-markdown',
      settingId: 'archive-lore',
      relativePath: 'settings/lore/archive.md',
      sha256: sha(initial),
    },
  ]);
  expect(beforeReindex.originalVectorInputs).toEqual([
    {
      kind: 'setting-markdown',
      settingId: 'archive-lore',
      relativePath: 'settings/lore/archive.md',
      sha256: sha(afterText),
    },
  ]);
  expect(collectWorkSourceManifestRefs(beforeReindex)).toEqual(
    collectWorkSourceManifestRefs(before),
  );
  expect(sourceLifecycleRefSchema.safeParse(beforeReindex.originalVectorInputs![0]).success).toBe(
    false,
  );
  expect(await reindexSettingMd(closed.root, setting, deps)).toBe(true);
  const after = await manifest(closed),
    rows = projectRows(closed),
    vectors = projectVectors(closed);
  evidence('closed-settings', {
    opened,
    closed,
    discovered,
    before,
    beforeReindex,
    after,
    beforeRows,
    rows,
    vectors,
    setting,
    initial,
    afterText,
    actualSettingEntryId: settingEntryId(closed.id, 'archive-lore'),
    embeds: state.embeds,
    manualRegistryIteration: true,
  });
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        entry_id: settingEntryId(closed.id, 'archive-lore'),
        source_kind: 'setting_md',
        body_text: expect.stringContaining('south'),
      }),
      expect.objectContaining({ entry_id: closed.cardId, source_kind: 'setting_card' }),
      expect.objectContaining({ source_kind: 'chapter' }),
    ]),
  );
  expect(vectors.length).toBeGreaterThanOrEqual(4);
  expect(readFileSync(path.join(closed.root, 'project.yaml'))).toEqual(beforeYaml);
  expect(after.originalVectorInputs).toEqual(beforeReindex.originalVectorInputs);
  expect(
    semantic(after),
    'an actual settings Markdown source change must change the recoverable handoff',
  ).not.toEqual(semantic(before));
}, 30000);

it('ACS8 asset metadata vector source changes must be represented independently of unchanged project YAML and binary bytes', async () => {
  home();
  const work = project('asset-work');
  mkdirSync(path.join(work.root, 'assets'));
  const file = path.join(work.root, 'assets', 'owned.bin'),
    bytes = Buffer.from([71, 65, 80, 1]);
  writeFileSync(file, bytes);
  const assetId = randomUUID();
  upsertAsset({
    projectId: work.id,
    assetId,
    assetName: 'Archive image',
    assetType: 'document',
    relativePath: 'assets/owned.bin',
    summary: 'Manual original description',
  });
  await reindexAsset(work.id, assetId, deps);
  const before = await manifest(work),
    priorAssets = listAssets(work.id),
    beforeRows = projectRows(work);
  const unchangedYaml = readFileSync(path.join(work.root, 'project.yaml'));
  updateAsset(work.id, assetId, { summary: 'Manual edit with the same existing row version' });
  const sameVersion = await manifest(work),
    sameVersionAssets = listAssets(work.id);
  expect(sameVersionAssets[0].version).toBe(priorAssets[0].version);
  expect(sameVersion.originalVectorInputs).toHaveLength(1);
  expect(sameVersion.originalVectorInputs![0]).toMatchObject({
    kind: 'asset-metadata',
    assetId,
    version: priorAssets[0].version,
  });
  expect(sameVersion.originalVectorInputs).not.toEqual(before.originalVectorInputs);
  expect(projectRows(work)).toEqual(beforeRows);
  upsertAsset({
    projectId: work.id,
    assetId,
    assetName: 'Archive image',
    assetType: 'document',
    relativePath: 'assets/owned.bin',
    summary: 'Manual corrected description',
  });
  await reindexAsset(work.id, assetId, deps);
  const after = await manifest(work),
    assets = listAssets(work.id),
    rows = projectRows(work),
    vectors = projectVectors(work);
  const assetEntryId = registeredAssetEntryId(work.id, assetId);
  evidence('asset-metadata', {
    work,
    file,
    sourceBytesSha256: sha(bytes),
    assetId,
    priorAssets,
    sameVersion,
    sameVersionAssets,
    assets,
    before,
    after,
    beforeRows,
    rows,
    vectors,
    embeds: state.embeds,
  });
  expect(assets).toHaveLength(1);
  expect(assets[0].version).toBe(priorAssets[0].version + 1);
  expect(rows).toEqual([
    expect.objectContaining({
      entry_id: assetEntryId,
      project_id: work.id,
      source_kind: 'asset_card',
      body_text: expect.stringContaining('corrected'),
      model: handoffDescriptor.model,
      dim: 128,
    }),
  ]);
  expect(vectors).toEqual([expect.objectContaining({ entry_id: assetEntryId })]);
  expect(readFileSync(file)).toEqual(bytes);
  expect(readFileSync(path.join(work.root, 'project.yaml'))).toEqual(unchangedYaml);
  expect(collectWorkSourceManifestRefs(after)).toEqual(collectWorkSourceManifestRefs(before));
  expect(
    semantic(after),
    'manual project_assets source revision must enter the handoff',
  ).not.toEqual(semantic(before));
}, 30000);

it('ACS8 genuine summary publication has its own source generation that the work manifest must hand off', async () => {
  home();
  const work = project('summary-work'),
    other = project('summary-unrelated-work');
  const manualText = 'Original manual notes; manifest capture must preserve these bytes.';
  const protectedFiles = [work, other].flatMap((item) => [
    path.join(item.root, 'project.yaml'),
    path.join(item.root, 'chapters', 'chapter-1.md'),
    path.join(item.root, 'author-notes.md'),
  ]);
  for (const item of [work, other])
    writeFileSync(path.join(item.root, 'author-notes.md'), manualText);
  const stableBytes = () =>
    Object.fromEntries(protectedFiles.map((file) => [file, sha(readFileSync(file))]));
  const originalBytes = stableBytes();
  const otherBefore = await manifest(other);
  const otherRows = () =>
    getDb().prepare('SELECT * FROM closure_chapter_summary WHERE project_id=?').all(other.id);
  const originalOtherRows = otherRows();
  const observed = observeSourceLive(work.root, {
    work: { namespace: 'project', registryId: work.id, workId: work.doc.meta.id },
    domain: 'chapter-file',
    sourceId: 'chapter-1',
  });
  if (!observed.ok) throw new Error(observed.message);
  const published = publishWorldGeneration(
    work.id,
    'episode-1',
    [
      {
        slice: { id: 'episode-1:1', episodeId: 'episode-1', storyTime: 1, title: 'Archive' },
        patches: [
          {
            subjectId: 'hero',
            path: '/location',
            op: 'replace',
            value: 'archive',
            axis: 'physical',
          },
        ],
        subjects: [{ id: 'hero', type: 'character', name: 'Handoff Hero', firstSeenStoryTime: 1 }],
      },
    ],
    {
      physical: { outcome: 'succeeded' },
      cognitive: { outcome: 'succeeded' },
      emotional: { outcome: 'succeeded' },
      relational: { outcome: 'succeeded' },
      factional: { outcome: 'succeeded' },
    },
    { basis: { sourceRefs: [observed.observation.ref] } },
  );
  const notMaterialized = await manifest(work);
  expect(notMaterialized.worldGenerations).toHaveLength(1);
  expect(notMaterialized.chapterSummaries).toEqual([]);
  await materializeChapterSummaryCore(work.id, work.root, 'episode-1', deps);
  await waitForSummaryIndexQueue();
  const before = await manifest(work),
    beforeSummary = readChapterSummaryGeneration(work.id, 'episode-1');
  const collectedBefore = collectWorkSourceManifestRefs(before);
  expect(collectedBefore).toEqual([
    before.projectDocument,
    ...before.chapters,
    ...before.creativeFields,
    ...before.materials,
    ...before.worldGenerations,
    ...before.chapterSummaries!,
  ]);
  expect(collectedBefore.every((ref) => sourceLifecycleRefSchema.safeParse(ref).success)).toBe(
    true,
  );
  expect(before.chapterSummaries).toHaveLength(1);
  const beforeLive = observeSourceLive(work.root, {
    work: before.work,
    domain: 'chapter-summary',
    sourceId: 'episode-1',
  });
  if (!beforeLive.ok) throw new Error(beforeLive.message);
  expect(before.chapterSummaries).toEqual([beforeLive.observation.ref]);
  const beforeValidation = await validateExpectedSources({
    projectPath: work.root,
    expected: before.chapterSummaries!,
  });
  expect(beforeValidation).toHaveLength(1);
  expect(beforeValidation[0].ok).toBe(true);
  const mention = await recordEpisodeMentionsCore(work.id, work.root, 'episode-1', {
    draftText: readFileSync(path.join(work.root, 'chapters', 'chapter-1.md'), 'utf8'),
    declaration: {
      synopsis: 'TEST declaration: the archive doors open.',
      present: [],
      mentioned: [{ name: 'Handoff Hero' }],
    },
  });
  expect(mention.synopsis).toBe('skipped');
  expect(mention.degradedReasons).toContain('summary_generation_replacement_required');
  const nextSummary = {
    ...JSON.parse(beforeSummary!.summaryJson),
    synopsis: 'TEST declaration: the archive doors open.',
  };
  upsertChapterSummary(work.id, {
    episodeId: 'episode-1',
    episodeIndex: 0,
    storyTimeEnd: null,
    summary: nextSummary,
    tokenEstimate: 20,
    truncated: false,
    patchRowidHigh: 0,
    basis: JSON.parse(beforeSummary!.basisJson!),
  });
  await reindexChapterSummaryEntry(work.id, work.root, 'episode-1', deps);
  await waitForSummaryIndexQueue();
  const actualSummary = observeSourceLive(work.root, {
    work: observed.observation.ref.work,
    domain: 'chapter-summary',
    sourceId: 'episode-1',
  });
  const after = await manifest(work),
    summary = readChapterSummaryGeneration(work.id, 'episode-1'),
    rows = projectRows(work),
    vectors = projectVectors(work);
  const oldValidation = await validateExpectedSources({
    projectPath: work.root,
    expected: before.chapterSummaries!,
  });
  const newValidation = await validateExpectedSources({
    projectPath: work.root,
    expected: after.chapterSummaries!,
  });
  const consumerValidation = await validateExpectedSources({
    projectPath: work.root,
    expected: collectedBefore,
  });
  expect(consumerValidation).toHaveLength(collectedBefore.length);
  expect(consumerValidation.filter((result) => !result.ok)).toEqual([
    expect.objectContaining({
      ok: false,
      drift: 'revision-changed',
      expected: before.chapterSummaries![0],
    }),
  ]);
  const otherAfter = await manifest(other),
    afterBytes = stableBytes(),
    afterOtherRows = otherRows();
  evidence('summary-source', {
    work,
    other,
    published,
    notMaterialized,
    before,
    after,
    beforeSummary,
    summary,
    beforeLive,
    actualSummary,
    mention,
    rows,
    vectors,
    embeds: state.embeds,
    collectedBefore,
    consumerValidation,
    beforeValidation,
    oldValidation,
    newValidation,
    originalBytes,
    afterBytes,
    manualText,
    otherBefore,
    otherAfter,
    originalOtherRows,
    afterOtherRows,
    declarationOrigin: 'deterministic TEST artifact through the existing production postprocessor',
  });
  expect(actualSummary.ok).toBe(true);
  expect(summary?.summaryJson).not.toBe(beforeSummary?.summaryJson);
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        entry_id: chapterSummaryEntryId(work.id, 'episode-1'),
        source_kind: 'chapter_summary',
        body_text: expect.stringContaining('doors open'),
      }),
    ]),
  );
  expect(vectors).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ entry_id: chapterSummaryEntryId(work.id, 'episode-1') }),
    ]),
  );
  expect(after.worldGenerations).toEqual(before.worldGenerations);
  if (!actualSummary.ok) throw new Error(actualSummary.message);
  expect(after.chapterSummaries).toHaveLength(1);
  expect(after.chapterSummaries).toEqual([actualSummary.observation.ref]);
  expect(after.chapterSummaries).not.toEqual(before.chapterSummaries);
  expect(oldValidation).toHaveLength(1);
  expect(oldValidation[0]).toMatchObject({
    ok: false,
    drift: 'revision-changed',
    expected: before.chapterSummaries![0],
    observed: after.chapterSummaries![0],
  });
  expect(newValidation).toHaveLength(1);
  expect(newValidation[0].ok).toBe(true);
  expect(other.id).not.toBe(work.id);
  expect(other.doc.meta.id).not.toBe(work.doc.meta.id);
  expect(otherAfter.chapterSummaries).toEqual([]);
  expect(semantic(otherAfter)).toEqual(semantic(otherBefore));
  expect(afterOtherRows).toEqual(originalOtherRows);
  expect(afterBytes).toEqual(originalBytes);
  expect(
    semantic(after),
    'published chapter-summary source must not disappear behind unchanged world generation refs',
  ).not.toEqual(semantic(before));
}, 30000);

it('ACS8 original craft documents and pending rejected cards stay separate from indexed retrieval refs', async () => {
  home();
  const work = project('material-craft-work');
  mkdirSync(path.join(work.root, 'materials'));
  const source = '# 第一章 档案\n' + '档案中的原始记录属于作者，必须保留出处与正文。'.repeat(90);
  const rel = 'handoff.md';
  writeFileSync(path.join(work.root, 'materials', rel), source);
  const registered = await registerMaterial({ scope: 'project', projectDir: work.root }, rel, deps);
  expect(registered.outcome).toBe('registered');
  const material = getMaterialRow(registered.materialId!);
  expect(material).not.toBeNull();
  const local = await manifest(work);
  expect(local.materials).toEqual([
    expect.objectContaining({
      sourceId: registered.materialId,
      revision: material!.contentHash,
      work: local.work,
    }),
  ]);
  expect(
    (await validateExpectedSources({ projectPath: work.root, expected: local.materials })).every(
      (row) => row.ok,
    ),
  ).toBe(true);
  const craftRoot = path.join(resolveClosureDataDir({ homedir: state.home }), 'craft-kb');
  mkdirSync(craftRoot, { recursive: true });
  const craftFile = path.join(craftRoot, 'owned-craft.md');
  const craftText =
    '---\nid: owned-handoff-craft\ncraft_type: qingxu\nsummary: Author curated technique\n---\n# Archive technique\nUse the original source.';
  writeFileSync(craftFile, craftText);
  await reindexCraftDoc(craftFile, 'user', deps);
  const indexedCraft = globalLaneSourceManifestSchema.parse(captureGlobalLaneSourceManifest());
  expect(indexedCraft.crafts).toEqual([
    expect.objectContaining({ sourceId: 'owned-handoff-craft', clock: 'craft-content-hash' }),
  ]);
  const cardId = 'card-' + randomUUID().replaceAll('-', '').slice(0, 12),
    termId = 'term-' + randomUUID().replaceAll('-', '').slice(0, 8);
  insertCraftTerm({
    termId,
    category: 'qingxu',
    name: 'Archive technique',
    status: 'active',
    mergedInto: null,
    note: null,
  });
  const now = new Date().toISOString();
  expect(material!.chunkSpans.length).toBeGreaterThan(0);
  const span = material!.chunkSpans[0];
  const derived = readFileSync(
    path.join(work.root, 'materials', derivedRelPathForMaterial(material!)!),
    'utf8',
  );
  const quote = derived.slice(span.charStart, span.charEnd);
  expect(quote.length).toBeGreaterThan(0);
  const card: CraftCard = {
    cardId,
    termId,
    category: 'qingxu',
    title: 'Preserve provenance',
    claim: {
      condensed: 'Keep the original source alongside the interpreted technique.',
      points: [],
      scenarios: [],
      counterexamples: [],
    },
    teachings: [
      {
        teachingId: 'tea-' + randomUUID().replaceAll('-', '').slice(0, 12),
        materialId: material!.materialId,
        materialContentHash: material!.contentHash,
        author: null,
        quote,
        anchor: {
          chapterIndex: span.chapterIndex,
          charStart: span.charStart,
          charEnd: span.charEnd,
          paraStart: span.paraStart,
          paraEnd: span.paraEnd,
        },
        rank: 'normal',
        note: null,
        stale: false,
      },
    ],
    tags: [],
    dispute: false,
    status: 'pending_review',
    rejectReason: null,
    confidence: 0.8,
    createdAt: now,
    updatedAt: now,
  };
  await insertCraftCard(card, deps);
  const pending = globalLaneSourceManifestSchema.parse(captureGlobalLaneSourceManifest());
  const pendingVectors = getDb()
    .prepare(
      "SELECT payload_key,entry_id,vector_id,owner_kind FROM closure_vector_payload WHERE owner_kind='claim' AND retired=0 AND owner_hash IS NOT NULL ORDER BY vector_id",
    )
    .all();
  expect(pendingVectors).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ entry_id: cardCraftId(cardId), owner_kind: 'claim' }),
    ]),
  );
  expect(pending.crafts.some((ref) => ref.sourceId === cardCraftId(cardId))).toBe(false);
  expect(pending.originalVectorInputs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'craft-card',
        cardId,
        status: 'pending_review',
        fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    ]),
  );
  const reviewed = await reviewCraftCard(
    cardId,
    'reject',
    { rejectReason: 'TEST manual rejection preserves the original' },
    deps,
  );
  expect(reviewed.ok).toBe(true);
  const rejected = globalLaneSourceManifestSchema.parse(captureGlobalLaneSourceManifest());
  expect(rejected.crafts).toEqual(indexedCraft.crafts);
  expect(rejected.originalVectorInputs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'craft-card', cardId, status: 'rejected' }),
    ]),
  );
  expect(rejected.originalVectorInputs!.find((input) => input.kind === 'craft-card')).not.toEqual(
    pending.originalVectorInputs!.find((input) => input.kind === 'craft-card'),
  );
  writeFileSync(craftFile, craftText.replace('original source.', 'edited original source.'));
  const unindexedFile = path.join(craftRoot, 'unindexed.md');
  writeFileSync(unindexedFile, '# Original unindexed technique');
  const resources = path.join(state.home, 'owned-resources');
  mkdirSync(path.join(resources, 'craft-kb'), { recursive: true });
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resources });
  const bundledFile = path.join(resources, 'craft-kb', 'seed.md');
  writeFileSync(bundledFile, craftText);
  const rawEdit = captureGlobalLaneSourceManifest();
  expect(rawEdit.crafts).toEqual(rejected.crafts);
  expect(rawEdit.originalVectorInputs).toHaveLength(4);
  expect(rawEdit.originalVectorInputs).toEqual(
    expect.arrayContaining([
      {
        kind: 'craft-document',
        craftId: 'owned-handoff-craft',
        sourceKind: 'user',
        relativePath: 'owned-craft.md',
        sha256: sha(readFileSync(craftFile)),
      },
      {
        kind: 'craft-document',
        craftId: 'unindexed',
        sourceKind: 'user',
        relativePath: 'unindexed.md',
        sha256: sha(readFileSync(unindexedFile)),
      },
      {
        kind: 'craft-document',
        craftId: 'owned-handoff-craft',
        sourceKind: 'bundled',
        relativePath: 'seed.md',
        sha256: sha(craftText),
      },
    ]),
  );
  expect(
    rawEdit.originalVectorInputs!.find(
      (input) =>
        input.kind === 'craft-document' &&
        input.sourceKind === 'user' &&
        input.craftId === 'owned-handoff-craft',
    ),
  ).not.toEqual(indexedCraft.originalVectorInputs![0]);
  expect(
    rawEdit.originalVectorInputs!.every(
      (input) => !sourceLifecycleRefSchema.safeParse(input).success,
    ),
  ).toBe(true);
  expect(currentGlobalMaterialOwnerBinding()).toBeUndefined();
  const globalMaterialRows = getDb()
    .prepare("SELECT material_id FROM closure_material WHERE scope='global'")
    .all();
  expect(globalMaterialRows).toEqual([]);
  evidence('material-craft', {
    work,
    source,
    registered,
    material,
    local,
    craftFile,
    craftText,
    craftEdited: readFileSync(craftFile, 'utf8'),
    indexedCraft,
    pending,
    pendingVectors,
    reviewed,
    actualCard: getCraftCard(cardId),
    rejected,
    rawEdit,
    unindexedFile,
    bundledFile,
    rows: projectRows(work),
    vectors: projectVectors(work),
    craftEntries: getDb().prepare('SELECT * FROM closure_craft_entry ORDER BY craft_id').all(),
    embeds: state.embeds,
    globalMaterial: {
      ownerBinding: currentGlobalMaterialOwnerBinding() ?? null,
      globalMaterialRows,
      noRegistrationAttempt: true,
      nativeEffectsInspected: false,
    },
  });
  expect(readFileSync(path.join(work.root, 'materials', rel), 'utf8')).toBe(source);
  expect(getCraftCard(cardId)?.teachings).toEqual(card.teachings);
}, 30000);

it('ACS8 summary manifest accepts omitted legacy enumeration while a fresh empty capture explicitly reports no summaries', async () => {
  home();
  const work = project('empty-summary-work');
  const current = await manifest(work);
  expect(current.originalVectorInputs).toEqual([]);
  expect(current.chapterSummaries).toEqual([]);
  expect(current.worldGenerations).toEqual([]);
  expect(
    getDb()
      .prepare('SELECT episode_id FROM closure_chapter_summary WHERE project_id=?')
      .all(work.id),
  ).toEqual([]);
  const legacy = { ...current };
  delete legacy.chapterSummaries;
  delete legacy.originalVectorInputs;
  const parsedLegacy = workSourceManifestSchema.parse(JSON.parse(JSON.stringify(legacy)));
  expect(parsedLegacy).not.toHaveProperty('chapterSummaries');
  expect(parsedLegacy).not.toHaveProperty('originalVectorInputs');
  expect(collectWorkSourceManifestRefs(parsedLegacy)).toEqual(
    collectWorkSourceManifestRefs(current),
  );
  expect(
    workSourceManifestSchema.safeParse({ ...current, originalVectorInputs: null }).success,
  ).toBe(false);
  const global = captureGlobalLaneSourceManifest(),
    legacyGlobal = { ...global };
  delete legacyGlobal.originalVectorInputs;
  expect(global.originalVectorInputs).toEqual([]);
  expect(globalLaneSourceManifestSchema.parse(legacyGlobal)).not.toHaveProperty(
    'originalVectorInputs',
  );
  expect(
    workSourceManifestSchema.parse(JSON.parse(JSON.stringify(current))).chapterSummaries,
  ).toEqual([]);
  expect(workSourceManifestSchema.safeParse({ ...current, chapterSummaries: null }).success).toBe(
    false,
  );
  expect(parsedLegacy.work).toEqual(current.work);
  evidence('empty-and-legacy', {
    current,
    legacy,
    parsedLegacy,
    sourceMeaning: 'omitted enumeration remains unknown; empty is only no rows at capture',
  });
}, 30000);

it('ACS8 registered composition includes closed distinct works and refuses copied work identities without reviving archives', async () => {
  home();
  const first = project('registered-first'),
    closed = project('registered-closed'),
    archived = project('registered-archived');
  writeFileSync(path.join(closed.root, 'manual-notes.md'), 'Retain closed work manual bytes');
  expect(archiveProject(archived.root)).toBe(true);
  const files = [first, closed, archived].flatMap((work) => [
    path.join(work.root, 'project.yaml'),
    path.join(work.root, 'chapters', 'chapter-1.md'),
  ]);
  files.push(path.join(closed.root, 'manual-notes.md'));
  const stableBytes = () =>
    Object.fromEntries(files.map((file) => [file, sha(readFileSync(file))]));
  const beforeBytes = stableBytes(),
    beforeRegistry = listProjects();
  const before = await captureRegisteredSourceInputHandoff();
  expect(before.status).toBe('captured');
  expect(before.works).toHaveLength(2);
  expect(before.works.every((work) => work.status === 'captured')).toBe(true);
  expect(before.works.map((work) => work.registryId).sort()).toEqual([first.id, closed.id].sort());
  expect(before.global.status).toBe('captured');
  const ids = before.works.flatMap((work) =>
    work.status === 'captured' && work.manifest.work.namespace === 'project'
      ? [work.manifest.work.workId]
      : [],
  );
  expect(ids.sort()).toEqual([first.doc.meta.id, closed.doc.meta.id].sort());
  expect(stableBytes()).toEqual(beforeBytes);
  expect(listProjects()).toEqual(beforeRegistry);
  // A real copied YAML identity is not a third distinct work merely because its registry/path differs.
  const copied = project('registered-copy');
  writeFileSync(
    path.join(copied.root, 'project.yaml'),
    readFileSync(path.join(first.root, 'project.yaml')),
  );
  const partial = await captureRegisteredSourceInputHandoff();
  expect(partial.status).toBe('partial');
  expect(partial.works).toHaveLength(3);
  const ambiguous = partial.works.filter(
    (work) => work.registryId === first.id || work.registryId === copied.id,
  );
  expect(ambiguous).toHaveLength(2);
  for (const work of ambiguous)
    expect(work).toMatchObject({
      status: 'unavailable',
      error: 'identity-mismatch',
      message: `ambiguous copied workId: ${first.doc.meta.id}`,
    });
  expect(partial.works.find((work) => work.registryId === closed.id)?.status).toBe('captured');
  expect(partial.works.some((work) => work.registryId === archived.id)).toBe(false);
  expect(stableBytes()).toEqual(beforeBytes);
  evidence('registered-composition', {
    first,
    closed,
    archived,
    copied,
    before,
    partial,
    beforeBytes,
    afterBytes: stableBytes(),
    beforeRegistry,
    afterRegistry: listProjects(),
  });
}, 30000);

it('ACS8 unsupported aliased and unreadable original scopes remain explicit partial failures with unaffected data retained', async () => {
  home();
  const unreadable = project('bad-settings-root'),
    aliased = project('aliased-settings'),
    unaffected = project('unaffected');
  writeFileSync(
    path.join(unreadable.root, 'settings'),
    'A file cannot be enumerated as a settings directory',
  );
  const outside = path.join(state.home, 'outside-originals');
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'external.md'), '# Do not follow this original');
  mkdirSync(path.join(aliased.root, 'settings'));
  symlinkSync(outside, path.join(aliased.root, 'settings', 'escape'), 'junction');
  const outsideBefore = readFileSync(path.join(outside, 'external.md')),
    unaffectedBefore = await manifest(unaffected);
  const fileFailure = await captureWorkSourceManifest(unreadable.root),
    aliasFailure = await captureWorkSourceManifest(aliased.root);
  expect(fileFailure).toMatchObject({
    error: 'read-failed',
    message: expect.stringContaining('original-input/root-not-directory'),
  });
  expect(aliasFailure).toMatchObject({
    error: 'read-failed',
    message: expect.stringContaining('original-input/unsupported-alias'),
  });
  const resources = path.join(state.home, 'unavailable-bundled-resources');
  mkdirSync(resources);
  symlinkSync(
    path.join(state.home, 'missing-bundled-originals'),
    path.join(resources, 'craft-kb'),
    'junction',
  );
  _setCraftKbBundledDirForTest(null);
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: resources });
  let bundledFailure: unknown;
  try {
    captureGlobalLaneSourceManifest();
  } catch (error) {
    bundledFailure = error;
  }
  evidence('bundled-alias-boundary', {
    resources,
    outcome:
      bundledFailure instanceof Error
        ? { name: bundledFailure.name, message: bundledFailure.message }
        : { returnedWithoutFailure: true },
  });
  expect(
    bundledFailure,
    'an existing dangling bundled alias is unavailable, not an empty original-input capture',
  ).toBeInstanceOf(Error);
  expect((bundledFailure as Error).message).toContain('original-input/read-failed');
  // Continue the independent user-root failure using an actual absent bundled directory.
  _setCraftKbBundledDirForTest(null);
  Object.defineProperty(process, 'resourcesPath', {
    configurable: true,
    value: path.join(state.home, 'absent-resources'),
  });
  const userDataDir = resolveClosureDataDir({ homedir: state.home });
  mkdirSync(userDataDir, { recursive: true });
  writeFileSync(path.join(userDataDir, 'craft-kb'), 'Not a craft directory');
  expect(() => captureGlobalLaneSourceManifest()).toThrow('original-input/root-not-directory');
  const composed = await captureRegisteredSourceInputHandoff();
  expect(composed.status).toBe('partial');
  expect(composed.works).toHaveLength(3);
  expect(composed.works.filter((work) => work.status === 'unavailable')).toHaveLength(2);
  expect(composed.global).toMatchObject({
    status: 'unavailable',
    error: 'read-failed',
    message: expect.stringContaining('original-input/root-not-directory'),
  });
  const unaffectedAfter = await manifest(unaffected);
  expect(semantic(unaffectedAfter)).toEqual(semantic(unaffectedBefore));
  expect(readFileSync(path.join(outside, 'external.md'))).toEqual(outsideBefore);
  evidence('typed-input-failures', {
    unreadable,
    aliased,
    unaffected,
    fileFailure,
    aliasFailure,
    composed,
    unaffectedBefore,
    unaffectedAfter,
    outsideSha256: sha(outsideBefore),
  });
}, 30000);

it('CR52 consumes each original before reading the next file instead of retaining library buffers', async () => {
  home();
  const work = project('incremental-originals');
  mkdirSync(path.join(work.root, 'settings'));
  for (const id of ['first', 'second'])
    writeFileSync(path.join(work.root, 'settings', `${id}.md`), `---\nid: ${id}\n---\n# ${id}`);
  state.inputEvents = [];
  state.afterRead = (target) => {
    if (path.dirname(target) === path.join(work.root, 'settings'))
      state.inputEvents.push(`read:${path.basename(target, '.md')}`);
  };
  const captured = await manifest(work);
  state.afterRead = undefined;
  evidence('CR52-incremental', { captured, inputEvents: state.inputEvents });
  expect(captured.originalVectorInputs).toHaveLength(2);
  expect(state.inputEvents).toEqual(['read:first', 'parsed:first', 'read:second', 'parsed:second']);
}, 30000);

it('CR52 refuses an observed in-place original mutation after the actual file read', async () => {
  home();
  const work = project('in-place-original');
  mkdirSync(path.join(work.root, 'settings'));
  const file = path.join(work.root, 'settings', 'mutable.md'),
    before = '# Original bytes',
    changed = '# Changed original bytes with a different actual length';
  writeFileSync(file, before);
  let writes = 0;
  state.afterRead = (target) => {
    if (target === file && writes === 0) {
      writes += 1;
      writeFileSync(file, changed);
    }
  };
  const captured = await captureWorkSourceManifest(work.root);
  state.afterRead = undefined;
  evidence('CR52-in-place', {
    before,
    changed,
    writes,
    captured,
    retained: readFileSync(file, 'utf8'),
  });
  expect(writes).toBe(1);
  expect(readFileSync(file, 'utf8')).toBe(changed);
  expect(captured).toMatchObject({
    error: 'read-failed',
    message: expect.stringContaining('original-input/file-changed-during-read'),
  });
}, 30000);

it('CR52 refuses a missing optional library underneath a dangling ancestor alias', () => {
  home();
  const parent = path.join(state.home, 'dangling-resources');
  symlinkSync(path.join(state.home, 'missing-resources-target'), parent, 'junction');
  _setCraftKbBundledDirForTest(null);
  Object.defineProperty(process, 'resourcesPath', { configurable: true, value: parent });
  let failure: unknown;
  try {
    captureGlobalLaneSourceManifest();
  } catch (error) {
    failure = error;
  }
  evidence('CR52-dangling-ancestor', {
    parent,
    failure: failure instanceof Error ? { name: failure.name, message: failure.message } : null,
  });
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message).toContain('original-input/unsupported-ancestor-alias');
}, 30000);

it('CR53 counts copied identities independently when one copy has unreadable originals', async () => {
  home();
  const first = project('copy-readable'),
    second = project('copy-unreadable');
  writeFileSync(
    path.join(second.root, 'project.yaml'),
    readFileSync(path.join(first.root, 'project.yaml')),
  );
  writeFileSync(path.join(second.root, 'settings'), 'Unreadable settings root retained');
  const originalFailure = await captureWorkSourceManifest(second.root);
  expect(originalFailure).toMatchObject({ error: 'read-failed' });
  const composed = await captureRegisteredSourceInputHandoff();
  evidence('CR53-failed-copy', { first, second, originalFailure, composed });
  expect(composed.status).toBe('partial');
  expect(composed.works).toHaveLength(2);
  for (const scope of composed.works)
    expect(scope).toMatchObject({
      status: 'unavailable',
      error: 'identity-mismatch',
      message: `ambiguous copied workId: ${first.doc.meta.id}`,
    });
}, 30000);

async function captureAcrossRegistrationChange(work: Work, change: () => void) {
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((resolve) => {
      release = resolve;
    }),
    ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
  const held = withProjectLock(work.root, async () => {
    entered();
    await gate;
  });
  await ready;
  const pending = captureRegisteredSourceInputHandoff();
  try {
    change();
  } finally {
    release();
    await held;
  }
  return await pending;
}

it('CR53 refuses a re-registered path after awaiting the actual project lock', async () => {
  home();
  const work = project('registration-rebound');
  let replacementId = '';
  const composed = await captureAcrossRegistrationChange(work, () => {
    replacementId = ensureProject({
      name: 'Replacement registration',
      type: 'novel',
      localFingerprint: work.root,
      path: work.root,
    }).projectId;
  });
  evidence('CR53-rebound', { work, replacementId, composed, registrations: listProjects() });
  expect(replacementId).not.toBe(work.id);
  expect(composed.status).toBe('partial');
  expect(composed.works).toHaveLength(1);
  expect(composed.works[0]).toMatchObject({
    registryId: work.id,
    status: 'unavailable',
    error: 'identity-mismatch',
  });
  expect(composed.works[0]).not.toHaveProperty('manifest');
  expect(listProjects().map((row) => row.projectId)).toEqual([replacementId]);
}, 30000);

it('CR53 refuses changed registration scope and does not revive an archive during capture', async () => {
  home();
  const work = project('registration-scope');
  const newPath = path.join(state.home, 'other-location');
  mkdirSync(newPath);
  saveProject(newPath, createEmptyProjectDocument('Different saved work'));
  const moved = await captureAcrossRegistrationChange(work, () => {
    ensureProject({
      projectId: work.id,
      name: 'Moved scope',
      type: 'novel',
      localFingerprint: work.root,
      path: newPath,
    });
  });
  expect(moved.status).toBe('partial');
  expect(moved.works[0]).toMatchObject({
    registryId: work.id,
    status: 'unavailable',
    error: 'identity-mismatch',
  });
  // Return the legitimate registration to its initial scope through the existing API,
  // then archive it while a second exact capture is waiting. No history is erased.
  ensureProject({
    projectId: work.id,
    name: 'Returned scope',
    type: 'novel',
    localFingerprint: work.root,
    path: work.root,
  });
  const archived = await captureAcrossRegistrationChange(work, () => {
    expect(archiveProject(work.root)).toBe(true);
  });
  evidence('CR53-scope-and-archive', {
    work,
    newPath,
    moved,
    archived,
    registrations: listProjects(),
  });
  expect(archived.status).toBe('partial');
  expect(archived.works[0]).toMatchObject({
    registryId: work.id,
    status: 'unavailable',
    error: 'identity-mismatch',
  });
  expect(listProjects()).toEqual([]);
}, 30000);

it('CR56 preserves unverified null-basis summaries and refuses their placeholder equality as manifest content proof', async () => {
  home();
  const work = project('legacy-unproved-summary');
  const materialized = await materializeChapterSummaryCore(work.id, work.root, 'episode-1', {
    ...deps,
    resolveModel: () => null,
  });
  await waitForSummaryIndexQueue();
  // Existing repository API explicitly supports an unproved row when basis is
  // omitted; generation is produced by that API, never assigned by this fixture.
  upsertChapterSummary(work.id, {
    episodeId: 'episode-1',
    episodeIndex: 0,
    storyTimeEnd: null,
    summary: materialized.summary,
    tokenEstimate: materialized.tokenEstimate,
    truncated: false,
    patchRowidHigh: 0,
  });
  const beforeRow = readChapterSummaryGeneration(work.id, 'episode-1');
  expect(beforeRow?.basisJson).toBeNull();
  const identity = {
    work: { namespace: 'project' as const, workId: work.doc.meta.id, registryId: work.id },
    domain: 'chapter-summary' as const,
    sourceId: 'episode-1',
  };
  const beforeLive = observeSourceLive(work.root, identity),
    beforeCapture = await captureWorkSourceManifest(work.root),
    beforeQualification = await qualifyDerived({ projectPath: work.root, product: identity });
  const changed = await recordEpisodeMentionsCore(work.id, work.root, 'episode-1', {
    draftText: readFileSync(path.join(work.root, 'chapters', 'chapter-1.md'), 'utf8'),
    declaration: { synopsis: 'TEST changed original unproved summary', present: [], mentioned: [] },
  });
  expect(changed.synopsis).toBe('applied');
  const afterRow = readChapterSummaryGeneration(work.id, 'episode-1'),
    afterLive = observeSourceLive(work.root, identity),
    afterCapture = await captureWorkSourceManifest(work.root),
    afterQualification = await qualifyDerived({ projectPath: work.root, product: identity });
  evidence('CR56-missing-proof', {
    work,
    beforeRow,
    afterRow,
    beforeLive,
    afterLive,
    beforeCapture,
    afterCapture,
    beforeQualification,
    afterQualification,
    changed,
  });
  expect(afterRow?.basisJson).toBeNull();
  expect(afterRow?.summaryJson).not.toBe(beforeRow?.summaryJson);
  expect(afterRow?.generation).toBe(beforeRow?.generation);
  expect(beforeLive.ok).toBe(true);
  expect(afterLive.ok).toBe(true);
  if (!beforeLive.ok || !afterLive.ok) throw new Error('Actual legacy live observation failed');
  expect(beforeLive.observation.ref).toEqual(afterLive.observation.ref);
  expect(afterLive.observation.ref).toMatchObject({
    clock: 'source-generation',
    revision: 'legacy:unproved',
  });
  expect(beforeQualification).toMatchObject({
    status: 'unverified',
    reason: 'dependency-unverified',
  });
  expect(afterQualification).toMatchObject({
    status: 'unverified',
    reason: 'dependency-unverified',
  });
  for (const captured of [beforeCapture, afterCapture])
    expect(captured).toMatchObject({
      error: 'read-failed',
      message: expect.stringContaining('chapter-summary content proof unavailable'),
    });
}, 30000);
