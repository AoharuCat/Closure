import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  craftCardSchema,
  projectDocumentSchema,
  type ModelConfig,
  type ResolvedModel,
} from '@closure/shared-contracts';
import { saveProject } from '../main/sync';
import { createRemoteEmbeddingProvider } from '@closure/pi-runtime-host/model/remoteEmbeddingProvider';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import type { VectorIntegrationOwner, TargetVectorGeneration } from '../main/db/vectorIntegration';
import type { VectorGenerationAdmission } from '../main/db/vectorRebuild';
import * as vectors from '../main/db/vectorIntegration';
import { closeDb, getDb } from '@closure/storage-engine/db';
import * as registry from '@closure/storage-engine/db/projectRepository';
import * as assets from '@closure/storage-engine/db/assetRepository';
import * as writer from '../main/db/closureIndexer';
import { registeredAssetEntryId } from '@closure/storage-engine/db/registeredAssetIdentity';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { SqliteVecVectorStore } from '@closure/storage-engine/db/sqliteVecVectorStore';
import Database from 'better-sqlite3';
import { vectorDigest, type VectorBinding } from '@closure/storage-engine/db/vectorStore';
import { createRecipe, describeEmbeddingRecipe } from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import { loadProject } from '../main/sync';
import { reindexSettingMd } from '../main/db/settingMdIndexer';
import { reindexChapter } from '../main/db/chapterChunkIndexer';
import { searchClosure } from '../main/db/closureRetrieval';
import { insertCraftCard } from '../main/db/closureCraftCardRepository';
import { searchClaimSimilarities } from '../main/ipc/toolHandlers/craftDistillPipeline';
import { EmbeddingSettings } from '../main/model/embeddingSettings';
import { ModelResolutionError } from '../main/ipc/modelGatewayIpc';

const { ownsDirectory, directory, isolatedHome } = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const p = require('node:path') as typeof import('node:path');
  const owns = !process.env.TARGET_EVIDENCE;
  const dir =
    process.env.TARGET_EVIDENCE || fs.mkdtempSync(p.join(os.tmpdir(), 'vector-target-generation-'));
  const home = p.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  return { ownsDirectory: owns, directory: dir, isolatedHome: home };
});
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    default: { ...actual, homedir: () => isolatedHome },
    homedir: () => isolatedHome,
  };
});
vi.mock('electron', () => import('./vectorIntegration.electron'));
let server: Server;
let model: ResolvedModel;
let db: ReturnType<typeof import('@closure/storage-engine/db')['getDb']>;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let serial = 0;
let handle: TargetVectorGeneration | undefined;
let expectedCloseError = false;
let mode: 'valid' | 'error' | 'hold' = 'valid';
let held: { response: ServerResponse; body: { input: string[]; model: string } } | undefined;
let onTarget: (() => void) | undefined;
let onHeld: (() => void) | undefined;
const requests: Array<{ input: string[]; model: string }> = [];
const teardown: Array<() => void> = [];
const gate = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const send = (response: ServerResponse, body: { input: string[]; model: string }) => {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(
    JSON.stringify({
      model: body.model,
      data: body.input.map((_, index) => ({
        index,
        embedding: Array.from({ length: 1536 }, (_, i) => (i === 0 ? 2 : 0)),
      })),
      usage: { prompt_tokens: 3, total_tokens: 3 },
    }),
  );
};
beforeAll(async () => {
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = isolatedHome;
  process.env.USERPROFILE = isolatedHome;
  allowPath(directory);
  server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { input: string[]; model: string };
    requests.push(body);
    expect(request.url).toBe('/v1/embeddings');
    if (body.model.startsWith('target')) {
      onTarget?.();
      if (mode === 'error') {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end('{"error":{"message":"TEST target refused"}}');
        return;
      }
      if (mode === 'hold') {
        held = { response, body };
        onHeld?.();
        return;
      }
    }
    send(response, body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test/listener');
  model = {
    keyId: 'TEST-key',
    modelId: 'old',
    capability: 'embedding',
    protocol: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${address.port}`,
    apiKey: 'TEST-only',
  };
  db = getDb();
});
afterEach(async () => {
  mode = 'valid';
  onTarget = undefined;
  onHeld = undefined;
  for (const release of teardown.splice(0)) release();
  if (held) {
    send(held.response, held.body);
    held = undefined;
  }
  if (handle && !handle.receipt.activationCommitted) await handle.dispose();
  handle = undefined;
  if (expectedCloseError)
    await expect(vectors.closeVectorIntegration()).rejects.toThrow('close-incomplete');
  else await vectors.closeVectorIntegration();
});
afterAll(async () => {
  if (server)
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  closeDb();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (!ownsDirectory)
    writeFileSync(path.join(directory, 'HTTP.json'), JSON.stringify(requests, null, 2));
  revokePath(directory);
  if (ownsDirectory) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {}
  }
});

it('backend-review target publishes real scoped writer deletions after chapter shrink and setting orphan cleanup', async () => {
  const f = await fixture(),
    doc = loadProject(f.root);
  if (!doc) throw new Error('test/project-original-missing');
  doc.novel = {
    chapters: [
      {
        id: 'chapter-1',
        title: 'Opening',
        sort_order: 0,
        sections: [{ id: 'section-1', sort_order: 0, content_file: 'chapters/chapter-1.md' }],
      },
    ],
    story_decisions: [],
  };
  saveProject(f.root, doc);
  mkdirSync(path.join(f.root, 'chapters'));
  const file = path.join(f.root, 'chapters/chapter-1.md');
  writeFileSync(file, '# Opening\n' + '原始章节正文。'.repeat(2400));
  expect((await reindexChapter(f.projectId, f.root, 'chapter-1')).outcome).toBe('written');
  const before = db
    .prepare("SELECT entry_id FROM closure_entry WHERE project_id=? AND source_kind='chapter'")
    .all(f.projectId);
  expect(before.length).toBeGreaterThan(1);
  mkdirSync(path.join(f.root, 'settings'));
  const setting = path.join(f.root, 'settings/obsolete.md');
  writeFileSync(setting, '---\nid: obsolete\ntype: rule\nsummary: 原文\n---\n# 旧设定\n原文');
  await reindexSettingMd(f.root, setting, { resolveSummaryModel: () => null });
  unlinkSync(setting);
  writeFileSync(file, '# Opening\n缩短后的真实章节正文。');
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission);
  await handle.ready;
  expect(
    db.prepare('SELECT 1 FROM closure_entry WHERE entry_id=?').get(f.projectId + ':obsolete'),
  ).toBeDefined();
  await handle.activate();
  expect(
    db.prepare('SELECT 1 FROM closure_entry WHERE entry_id=?').get(f.projectId + ':obsolete'),
  ).toBeUndefined();
  expect(
    db
      .prepare("SELECT entry_id FROM closure_entry WHERE project_id=? AND source_kind='chapter'")
      .all(f.projectId),
  ).toHaveLength(1);
});

it('backend-review setting-link basis is committed after source projections and concurrent relation changes refuse activation', async () => {
  const f = await fixture(),
    doc = loadProject(f.root),
    id = '09f302ad-1c3f-4de1-9aa9-25004f5aa555';
  if (!doc) throw new Error('test/project-original-missing');
  doc.asset_cards = [
    {
      id,
      type: 'character',
      name: '真实人物',
      summary: '原文',
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'draft',
    },
  ];
  saveProject(f.root, doc);
  mkdirSync(path.join(f.root, 'settings'));
  writeFileSync(
    path.join(f.root, 'settings/lore.md'),
    `---\nid: lore\ntype: setting\nsummary: 原文\nlinked_entities: [${id}]\n---\n# 设定\n原始正文`,
  );
  db.prepare(
    "INSERT INTO closure_relation(relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,source) VALUES(?,?,?,?,?,'graph')",
  ).run('foreign-' + f.projectId, f.projectId, id, id, 'knows');
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission);
  await handle.ready;
  const graph = db.prepare("SELECT * FROM closure_relation WHERE source='graph'").all();
  await handle.activate();
  const links = db
    .prepare("SELECT * FROM closure_relation WHERE source='setting_link' AND project_id=?")
    .all(f.projectId) as Array<{ basis_json: string; src_entry_id: string }>;
  expect(links).toHaveLength(1);
  expect(JSON.parse(links[0]!.basis_json)).toBeTruthy();
  expect(
    db
      .prepare('SELECT source_proof_json FROM closure_entry WHERE entry_id=?')
      .get(links[0]!.src_entry_id),
  ).toMatchObject({ source_proof_json: expect.any(String) });
  expect(db.prepare("SELECT * FROM closure_relation WHERE source='graph'").all()).toEqual(graph);
  handle = undefined;
  await vectors.closeVectorIntegration();
  const second = await fixture();
  handle = vectors.prepareTargetVectorGeneration(second.next, second.admission);
  await handle.ready;
  db.prepare(
    "INSERT INTO closure_relation(relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,source) VALUES(?,?,?,?,?,'setting_link')",
  ).run('late-' + second.projectId, second.projectId, 'x', 'y', 'knows');
  await expect(handle.activate()).rejects.toThrow('publication-cas-changed');
  expect(
    db
      .prepare('SELECT 1 FROM closure_relation WHERE relation_id=?')
      .get('late-' + second.projectId),
  ).toBeDefined();
});

it('backend-review final lexical qualification rejects an earlier original changed during a later source read', async () => {
  const f = await fixture(),
    root = path.join(directory, 'later-source');
  mkdirSync(root, { recursive: true });
  saveProject(
    root,
    projectDocumentSchema.parse({
      meta: {
        id: 'later-work',
        name: 'later',
        type: 'novel',
        version: 1,
        created_at: '2026-10-30T00:00:00.000Z',
        updated_at: '2026-10-30T00:00:00.000Z',
      },
      storyboard: { shots: [] },
    }),
  );
  const projectId = registry.ensureProject({
    name: 'later',
    type: 'novel',
    path: root,
    localFingerprint: root,
  }).projectId;
  const laterEntryId = registeredAssetEntryId(projectId, 'later-asset');
  assets.upsertAsset({
    projectId,
    assetId: 'later-asset',
    assetType: 'document',
    assetName: 'later',
    relativePath: 'a.md',
  });
  await writer.reindexAsset(projectId, 'later-asset');
  const get = registry.getProjectById;
  let changed = false;
  const spy = vi.spyOn(registry, 'getProjectById').mockImplementation((id) => {
    if (id === projectId && !changed) {
      changed = true;
      assets.updateAsset(f.projectId, f.assetId, { summary: '较晚await期间已变化' });
    }
    return get(id);
  });
  try {
    expect(await vectors.qualifyWriterEntries('entry', [f.entryId, laterEntryId])).toEqual([
      laterEntryId,
    ]);
    expect(changed).toBe(true);
  } finally {
    spy.mockRestore();
  }
});

it('backend-review failed local runtime preserves qualified lexical refresh while authority/source errors remain fatal', async () => {
  const f = await fixture();
  await vectors.closeVectorIntegration();
  let failure: string | undefined,
    unloads = 0,
    embeds = 0;
  const recipe = createRecipe({
    mode: 'local',
    selectionRevision: 'local-review',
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
  const owner: VectorIntegrationOwner = {
    directory: path.join(directory, 'local-review'),
    selectionRevision: 'local-review',
    resources: createLocalResources(),
    assertCurrent() {
      if (failure) throw Object.assign(new Error('controlled native failure'), { code: failure });
    },
    unload: async () => {
      unloads++;
    },
    provider: {
      descriptor: describeEmbeddingRecipe(recipe),
      async embed(context, inputs) {
        embeds++;
        return {
          projectId: context.projectId,
          requestId: context.requestId,
          indexGeneration: context.indexGeneration,
          selectionRevision: context.selectionRevision,
          recipe,
          vectors: inputs.map(() => [1, ...Array<number>(127).fill(0)]),
        };
      },
    },
  };
  vectors.installVectorIntegration(owner);
  failure = 'fresh-process-required';
  assets.updateAsset(f.projectId, f.assetId, { summary: '故障后仍应更新的词法正文' });
  await writer.reindexAsset(f.projectId, f.assetId);
  expect(
    db.prepare('SELECT body_text,content_hash FROM closure_entry WHERE entry_id=?').get(f.entryId),
  ).toMatchObject({ body_text: expect.stringContaining('词法正文'), content_hash: null });
  expect(await vectors.qualifyWriterEntries('entry', [f.entryId])).toEqual([f.entryId]);
  expect(embeds).toBe(0);
  expect(unloads).toBe(0);
  expect(
    await searchClosure(f.projectId, '词法正文', { eligibleEntryIds: [f.entryId] }),
  ).toHaveLength(1);
  failure = 'selection-changed';
  assets.updateAsset(f.projectId, f.assetId, { summary: '未经允许的新选择' });
  await expect(writer.reindexAsset(f.projectId, f.assetId)).rejects.toThrow(
    'controlled native failure',
  );
  const source = await vectors
    .captureVectorSource(f.projectId, [], {
      kind: 'asset',
      projectId: f.projectId,
      id: f.assetId,
      value: 'stale-original',
    })
    .catch(() => undefined);
  expect(source).toBeUndefined();
});

it('backend-review rollback retains actual OLD addresses and SQLite-vec vectors across reconcile with bound SQLite/app/config/model context', async () => {
  const f = await fixture();
  const old = db
    .prepare('SELECT * FROM closure_vector_payload WHERE entry_id=? AND retired=0')
    .get(f.entryId) as { payload_key: string; binding_json: string; owner_hash: string };
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission);
  await handle.ready;
  await handle.activate();
  const stored = db
    .prepare('SELECT * FROM closure_vector_payload WHERE payload_key=?')
    .get(old.payload_key) as { retired: number; rollback_json: string };
  expect(stored.retired).toBe(1);
  const context = JSON.parse(stored.rollback_json);
  expect(context).toMatchObject({
    capture: {
      applicationVersion: expect.any(String),
      residentOwner: {
        selectionRevision: f.old.selectionRevision,
        descriptor: { recipeId: f.old.provider.descriptor.recipeId },
      },
      vectorDirectory: f.old.directory,
    },
    retainedBinding: JSON.parse(old.binding_json),
    producerIdentity: 'unobserved',
  });
  await vectors.reconcileVectorPayloads({ projectId: f.projectId });
  expect(
    db.prepare('SELECT * FROM closure_vector_payload WHERE payload_key=?').get(old.payload_key),
  ).toEqual(stored);
  const bytes = readFileSync(context.databaseSnapshot.file);
  expect(bytes.length).toBe(context.databaseSnapshot.bytes);
  expect(vectorDigest(bytes)).toBe(context.databaseSnapshot.digest);
  const snapshot = new Database(bytes);
  try {
    expect(
      snapshot
        .prepare('SELECT owner_hash,retired FROM closure_vector_payload WHERE payload_key=?')
        .get(old.payload_key),
    ).toEqual({ owner_hash: old.owner_hash, retired: 0 });
  } finally {
    snapshot.close();
  }
  const physical = await SqliteVecVectorStore.open(
    context.capture.vectorDirectory,
    JSON.parse(old.binding_json) as VectorBinding,
    'open',
  );
  try {
    expect((await physical.get([old.payload_key])).get(old.payload_key)?.vector).toHaveLength(1536);
  } finally {
    physical.close();
  }
  expect(
    await vectors.searchWriterVectors('仅新代', 'entry', [f.entryId], 4, {
      projectId: f.projectId,
    }),
  ).toHaveLength(1);
  const legacy = new Database(':memory:');
  try {
    legacy.exec(
      "CREATE TABLE closure_entry(entry_id TEXT);CREATE TABLE closure_craft_entry(craft_id TEXT);CREATE TABLE closure_craft_card(card_id TEXT,claim_json TEXT);CREATE TABLE closure_vector_payload(payload_key TEXT PRIMARY KEY,lane TEXT,owner_kind TEXT,entry_id TEXT,vector_id TEXT,binding_json TEXT,payload_json TEXT,source_json TEXT,policy TEXT,owner_hash TEXT,retired INTEGER DEFAULT 0,effect_error TEXT);INSERT INTO closure_vector_payload(payload_key) VALUES('retained-legacy')",
    );
    vectors.initVectorProjection(legacy);
    vectors.initVectorProjection(legacy);
    expect(
      legacy
        .prepare('SELECT rollback_json FROM closure_vector_payload WHERE payload_key=?')
        .get('retained-legacy'),
    ).toEqual({ rollback_json: null });
  } finally {
    legacy.close();
  }
});

it('backend-review remote query total deadline and caller abort settle one real held HTTP request each; FTS survives deadline', async () => {
  const f = await fixture();
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission);
  await handle.ready;
  await handle.activate();
  for (const scenario of ['deadline', 'caller', 'fts'] as const) {
    const controller = new AbortController(),
      deadline = new AbortController(),
      entered = gate();
    onHeld = entered.resolve;
    mode = 'hold';
    const before = requests.length;
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      expect(ms).toBe(30_000);
      return deadline.signal;
    });
    try {
      const pending =
        scenario === 'fts'
          ? searchClosure(f.projectId, '原始正文', { eligibleEntryIds: [f.entryId] })
          : vectors.searchWriterVectors('挂起查询', 'entry', [f.entryId], 2, {
              projectId: f.projectId,
              signal: controller.signal,
            });
      const outcome =
        scenario === 'fts'
          ? expect(pending).resolves.toHaveLength(1)
          : expect(pending).rejects.toThrow();
      await entered.promise;
      const closed = new Promise<void>((resolve) => held!.response.once('close', resolve));
      (scenario === 'caller' ? controller : deadline).abort(
        new Error(scenario === 'caller' ? 'test/caller-cancel' : 'test/total-deadline'),
      );
      await outcome;
      await closed;
      held = undefined;
      expect(requests.length - before).toBe(1);
    } finally {
      timeout.mockRestore();
      mode = 'valid';
    }
  }
});

it('backend-review claim dedup uses document/document similarity while ordinary retrieval retains query role and no native query deadline', async () => {
  const f = await fixture();
  await vectors.closeVectorIntegration();
  const recipe = createRecipe({
    mode: 'local',
    selectionRevision: 'roles',
    dimension: 128,
    build: {
      transformers: '4.3.2',
      ort: '1.31.1',
      platform: 'win32',
      arch: 'x64',
      provider: 'cpu',
      nativePayloadSha256: 'b'.repeat(64),
    },
  });
  const roles: string[] = [];
  vectors.installVectorIntegration({
    directory: path.join(directory, 'role-lance'),
    selectionRevision: 'roles',
    resources: createLocalResources(),
    assertCurrent() {},
    unload: async () => {},
    provider: {
      descriptor: describeEmbeddingRecipe(recipe),
      async embed(context, inputs) {
        roles.push(...inputs.map((input) => input.kind));
        return {
          projectId: context.projectId,
          requestId: context.requestId,
          indexGeneration: context.indexGeneration,
          selectionRevision: context.selectionRevision,
          recipe,
          vectors: inputs.map((input) =>
            Array.from({ length: 128 }, (_, i) => (i === (input.kind === 'query' ? 1 : 0) ? 1 : 0)),
          ),
        };
      },
    },
  });
  const card = craftCardSchema.parse({
    cardId: 'card-000000000173',
    category: 'fubi',
    termId: 'term-00000173',
    title: '真实去重',
    claim: {
      condensed: '相同主张应按document比较',
      points: [],
      scenarios: [],
      counterexamples: [],
    },
    tags: [],
    teachings: [
      {
        teachingId: 'tea-000000000173',
        materialId: 'mat-000000000173',
        materialContentHash: 'sha256:' + 'a'.repeat(64),
        author: null,
        quote: '受控原文',
        anchor: { chapterIndex: 0, charStart: 0, charEnd: 4, paraStart: 0, paraEnd: 1 },
        rank: 'normal',
        note: null,
        stale: false,
      },
    ],
    dispute: false,
    status: 'pending_review',
    rejectReason: null,
    confidence: 0.8,
    createdAt: '2026-10-30T00:00:00.000Z',
    updatedAt: '2026-10-30T00:00:00.000Z',
  });
  db.prepare(
    "INSERT INTO closure_craft_term(term_id,category,name,status) VALUES(?,?,?,'active')",
  ).run(card.termId, card.category, '真实去重');
  await insertCraftCard(card);
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  try {
    const hits = await searchClaimSimilarities(card.claim.condensed);
    expect(hits).toMatchObject([{ cardId: card.cardId, similarity: 1 }]);
    expect(roles.at(-1)).toBe('document');
    expect(
      await vectors.searchWriterVectors(card.claim.condensed, 'craft', ['card:' + card.cardId], 3),
    ).toMatchObject([{ distance: 1 }]);
    expect(roles.at(-1)).toBe('query');
    expect(timeout).not.toHaveBeenCalled();
  } finally {
    timeout.mockRestore();
  }
});

it('CR18 real Main remote key removal/credential change keeps ordinary asset/chapter FTS current without using the rejected model', async () => {
  const key = {
    id: model.keyId,
    name: 'TEST remote config',
    protocol: model.protocol,
    baseUrl: model.baseUrl,
    apiKey: model.apiKey,
    models: [
      {
        id: model.modelId,
        alias: 'TEST embedding',
        capability: 'embedding' as const,
        enabled: true,
      },
    ],
  };
  const initial: ModelConfig = {
    keys: [key],
    embeddingBackend: 'remote',
    embeddingModel: { keyId: model.keyId, modelId: model.modelId },
  };
  let config = initial;
  const service = new EmbeddingSettings({
    packageRoot: path.join(directory, 'CR18-package-model'),
    writableRoot: path.join(directory, 'CR18-writable-model'),
    runtimeDirectory: path.join(directory, 'CR18-runtime'),
    workerEntry: path.join(directory, 'CR18-worker.cjs'),
    vectorDirectory: path.join(directory, 'mv'),
    resources: createLocalResources(),
    utility: {
      fork: () => {
        throw new Error('native model forbidden');
      },
    },
    readConfig: () => config,
    publishedVectorOwner: vectors.publishedVectorIntegrationOwner,
    retireVector: vectors.retireVectorIntegration,
    prepareVector(owner, signal, purpose) {
      expect(purpose).toBe('startup');
      const projectIds = registry.listProjects().map((project) => project.projectId);
      if (projectIds.length)
        return {
          kind: 'generation',
          handle: vectors.prepareTargetVectorGeneration(
            owner,
            {
              projectIds,
              craftDocumentIds: [],
              craftCardIds: [],
              maxSnapshotBytes: 32 * 1024 * 1024,
              maxPayloads: 64,
            },
            signal,
          ),
        };
      vectors.installVectorIntegration(owner);
      return { kind: 'initial-provider', owner };
    },
  });
  await service.restoreStartup();
  const owner = vectors.publishedVectorIntegrationOwner()!;
  expect(owner).toBeDefined();
  const root = path.join(directory, 'CR18-work');
  mkdirSync(path.join(root, 'chapters'), { recursive: true });
  saveProject(
    root,
    projectDocumentSchema.parse({
      meta: {
        id: 'CR18-work',
        name: 'CR18',
        type: 'novel',
        version: 1,
        created_at: '2026-10-30T00:00:00.000Z',
        updated_at: '2026-10-30T00:00:00.000Z',
      },
      storyboard: { shots: [] },
      novel: {
        chapters: [
          {
            id: 'chapter-1',
            title: '原章',
            sort_order: 0,
            sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/chapter-1.md' }],
          },
        ],
        story_decisions: [],
      },
    }),
  );
  const projectId = registry.ensureProject({
    name: 'CR18',
    type: 'novel',
    path: root,
    localFingerprint: root,
  }).projectId;
  const cr18EntryId = registeredAssetEntryId(projectId, 'CR18-asset');
  assets.upsertAsset({
    projectId,
    assetId: 'CR18-asset',
    assetType: 'document',
    assetName: '原资源',
    relativePath: 'a.md',
    summary: '原文',
  });
  await writer.reindexAsset(projectId, 'CR18-asset');
  for (const [index, next] of [
    { keys: [], embeddingBackend: 'remote' },
    { ...initial, keys: [{ ...key, apiKey: 'TEST-changed-credential' }] },
    { ...initial, keys: [{ ...key, models: [{ ...key.models[0]!, enabled: false }] }] },
  ].entries()) {
    config = next as ModelConfig;
    service.configurationChanged();
    expect(service.snapshot.activation.phase).toBe('pending');
    expect(vectors.publishedVectorIntegrationOwner()).toBe(owner);
    expect(() => owner.assertCurrent()).toThrow();
    const before = requests.length;
    const text = 'CR18当前词法正文' + index;
    assets.updateAsset(projectId, 'CR18-asset', { summary: text });
    await writer.reindexAsset(projectId, 'CR18-asset');
    writeFileSync(path.join(root, 'chapters/chapter-1.md'), '# 原章\n' + text);
    expect((await reindexChapter(projectId, root, 'chapter-1')).outcome).toBe('written');
    expect(
      db
        .prepare('SELECT body_text,content_hash,model FROM closure_entry WHERE entry_id=?')
        .get(cr18EntryId),
    ).toMatchObject({ body_text: expect.stringContaining(text), content_hash: null, model: null });
    expect(await vectors.qualifyWriterEntries('entry', [cr18EntryId])).toEqual([cr18EntryId]);
    expect(await searchClosure(projectId, text, { eligibleEntryIds: [cr18EntryId] })).toHaveLength(
      1,
    );
    await expect(
      vectors.embedVectorDocument('不得调用旧模型', { projectId, generation: 'CR18' }),
    ).rejects.toThrow();
    expect(requests.length).toBe(before);
  }
  await vectors.retireVectorIntegration(owner);
  config = { keys: [], embeddingBackend: 'remote' };
  service.configurationChanged();
  assets.updateAsset(projectId, 'CR18-asset', { summary: 'CR18冷启动无host词法正文' });
  await writer.reindexAsset(projectId, 'CR18-asset');
  expect(
    await searchClosure(projectId, 'CR18冷启动无host词法正文', { eligibleEntryIds: [cr18EntryId] }),
  ).toHaveLength(1);
  await service.prepareQuit();
  await vectors.closeVectorIntegration();
  await service.finishQuit();
});

it('CR18 lexical pending rejects source/author errors, generic owner defects, descriptor replacement and stopped admission', async () => {
  const f = await fixture();
  const source = await vectors.captureVectorSource(f.projectId, [], {
    kind: 'asset',
    projectId: f.projectId,
    id: f.assetId,
    value: JSON.stringify(
      db
        .prepare(
          'SELECT asset_name, summary, asset_type FROM project_assets WHERE project_id=? AND asset_id=?',
        )
        .get(f.projectId, f.assetId),
    ),
  });
  const item = {
    entryId: f.assetId,
    vectorId: f.assetId + '#body',
    kind: 'body',
    title: '',
    text: '原文',
    occurrence: f.assetId,
  };
  f.old.assertCurrent = () => {
    throw new ModelResolutionError('TEST removed model key');
  };
  const pending = await vectors.prepareWriterVectors(
    source,
    vectors.VECTOR_POLICIES.assets,
    'CR18',
    [item],
  );
  expect(pending.vectors).toBeNull();
  pending.assertCurrent();
  const author = Object.assign(new Error('TEST native author refused'), {
    code: 'selection-changed',
  });
  const refused = await vectors.prepareWriterVectors(
    {
      ...source,
      current() {
        throw author;
      },
    },
    vectors.VECTOR_POLICIES.assets,
    'CR18',
    [item],
  );
  expect(() => refused.assertCurrent()).toThrow(author);
  refused.dispose();
  assets.updateAsset(f.projectId, f.assetId, { summary: '源已经变更' });
  expect(() => pending.assertCurrent()).toThrow('source-changed');
  pending.dispose();
  f.old.assertCurrent = () => {
    throw new Error('TEST internal owner defect');
  };
  await expect(
    vectors.prepareWriterVectors(source, vectors.VECTOR_POLICIES.assets, 'CR18', [item]),
  ).rejects.toThrow('internal owner defect');
  f.old.assertCurrent = () => {
    throw Object.assign(new Error('TEST model selection changed'), { code: 'selection-changed' });
  };
  const current = await vectors.captureVectorSource(f.projectId, [], {
    kind: 'asset',
    projectId: f.projectId,
    id: f.assetId,
    value: JSON.stringify(
      db
        .prepare(
          'SELECT asset_name, summary, asset_type FROM project_assets WHERE project_id=? AND asset_id=?',
        )
        .get(f.projectId, f.assetId),
    ),
  });
  const changed = await vectors.prepareWriterVectors(
    current,
    vectors.VECTOR_POLICIES.assets,
    'CR18',
    [item],
  );
  f.old.provider = createRemoteEmbeddingProvider({
    model: { ...model, modelId: 'different-model' },
    selectionRevision: f.old.selectionRevision,
    dimension: 1536,
    assertCurrent: () => {},
  });
  expect(() => changed.assertCurrent()).toThrow('selection-changed');
  changed.dispose();
  vectors.stopVectorIntegrationAdmission();
  const stopped = await vectors.prepareWriterVectors(
    current,
    vectors.VECTOR_POLICIES.assets,
    'CR18',
    [item],
  );
  expect(() => stopped.assertCurrent()).toThrow('admission-closed');
  stopped.dispose();
});

it('CR18 remote configuration rejection during TARGET work never qualifies or publishes a lexical-only target', async () => {
  const f = await fixture(),
    before = publication(),
    original = f.next.assertCurrent;
  let changed = false;
  f.next.assertCurrent = () => {
    if (changed) throw new ModelResolutionError('TEST target configuration removed');
    original();
  };
  onTarget = () => {
    changed = true;
  };
  const count = requests.length;
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission);
  await expect(handle.ready).rejects.toThrow();
  expect(handle.receipt).toMatchObject({ state: 'failed', activationCommitted: false });
  expect(publication()).toBe(before);
  expect(requests.length - count).toBe(1);
  expect(vectors.publishedVectorIntegrationOwner()).toBe(f.old);
});

async function retainedAfterReconcile(
  f: Awaited<ReturnType<typeof fixture>>,
  old: { payload_key: string; binding_json: string },
  resident: boolean,
) {
  const stored = db
    .prepare('SELECT * FROM closure_vector_payload WHERE payload_key=?')
    .get(old.payload_key) as { retired: number; rollback_json: string };
  expect(stored.retired).toBe(1);
  const context = JSON.parse(stored.rollback_json);
  expect(context.retainedBinding).toEqual(JSON.parse(old.binding_json));
  expect(context.producerIdentity).toBe('unobserved');
  expect(context.generationId).toBeUndefined();
  if (resident) expect(context.capture.residentOwner.sessionGenerationId).toBeNull();
  else expect(context.capture.residentOwner).toBeNull();
  await vectors.reconcileVectorPayloads({ projectId: f.projectId });
  expect(
    db.prepare('SELECT * FROM closure_vector_payload WHERE payload_key=?').get(old.payload_key),
  ).toEqual(stored);
  const physical = await SqliteVecVectorStore.open(
    f.old.directory,
    JSON.parse(old.binding_json) as VectorBinding,
    'open',
  );
  try {
    const record = (await physical.get([old.payload_key])).get(old.payload_key);
    expect(record?.vector).toHaveLength(1536);
    expect(record?.payload.entryId).toBe(f.entryId);
  } finally {
    physical.close();
  }
  const snapshot = new Database(readFileSync(context.databaseSnapshot.file));
  try {
    expect(
      snapshot
        .prepare('SELECT binding_json,retired FROM closure_vector_payload WHERE payload_key=?')
        .get(old.payload_key),
    ).toEqual({ binding_json: old.binding_json, retired: 0 });
  } finally {
    snapshot.close();
  }
}
it('CR20 normal OLD retirement then TARGET activation preserves actual SQL and SQLite-vec rollback records without a resident owner', async () => {
  const f = await fixture();
  const old = db
    .prepare(
      'SELECT payload_key,binding_json FROM closure_vector_payload WHERE entry_id=? AND retired=0',
    )
    .get(f.entryId) as { payload_key: string; binding_json: string };
  await vectors.retireVectorIntegration(f.old);
  expect(vectors.publishedVectorIntegrationOwner()).toBeUndefined();
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission);
  await handle.ready;
  await handle.activate();
  await retainedAfterReconcile(f, old, false);
  expect(f.oldUnloads()).toBe(1);
});
it('CR20 cold-restored resident session never replaces the historical stored binding generation', async () => {
  const f = await fixture();
  const old = db
    .prepare(
      'SELECT payload_key,binding_json FROM closure_vector_payload WHERE entry_id=? AND retired=0',
    )
    .get(f.entryId) as { payload_key: string; binding_json: string };
  await vectors.retireVectorIntegration(f.old);
  vectors.installVectorIntegration({ ...f.old });
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission);
  await handle.ready;
  await handle.activate();
  await retainedAfterReconcile(f, old, true);
});
async function fixture() {
  const id = ++serial,
    root = path.join(directory, '作品' + id);
  mkdirSync(root, { recursive: true });
  saveProject(
    root,
    projectDocumentSchema.parse({
      meta: {
        id: 'work-' + id,
        name: '作品' + id,
        type: 'novel',
        version: 1,
        created_at: '2026-10-30T00:00:00.000Z',
        updated_at: '2026-10-30T00:00:00.000Z',
      },
      storyboard: { shots: [] },
    }),
  );
  const projectId = registry.ensureProject({
    name: String(id),
    type: 'novel',
    path: root,
    localFingerprint: root,
  }).projectId;
  const assetId = 'asset-' + id,
    entryId = registeredAssetEntryId(projectId, assetId);
  assets.upsertAsset({
    projectId,
    assetId,
    assetType: 'document',
    assetName: '原名' + id,
    relativePath: 'assets/a.md',
    summary: '原始正文',
  });
  const resources = createLocalResources();
  let epoch = 1,
    oldUnloads = 0,
    targetUnloads = 0;
  let oldSignal: AbortSignal | undefined;
  let oldCleanup = async () => {};
  let targetCleanup = async () => {};
  const makeOwner = (
    name: string,
    current: () => void,
    unload: () => Promise<void>,
  ): VectorIntegrationOwner => {
    const selectionRevision = name;
    const provider = createRemoteEmbeddingProvider({
      model: { ...model, modelId: name },
      selectionRevision,
      dimension: 1536,
      assertCurrent: current,
    });
    return {
      directory: path.join(directory, 'v' + id),
      provider,
      selectionRevision,
      resources,
      assertCurrent: current,
      unload,
    };
  };
  const old = makeOwner(
    'old-' + id,
    () => {},
    async () => {
      oldUnloads++;
      await oldCleanup();
    },
  );
  const originalOld = old.provider;
  old.provider = {
    descriptor: originalOld.descriptor,
    embed(context, inputs, session) {
      oldSignal = context.signal;
      return originalOld.embed(context, inputs, session);
    },
  };
  const next: VectorIntegrationOwner = makeOwner(
    'target-' + id,
    () => {
      if (epoch !== 1 && vectors.publishedVectorIntegrationOwner() !== next)
        throw new Error('test/desired-operation-changed');
    },
    async () => {
      targetUnloads++;
      await targetCleanup();
    },
  );
  vectors.installVectorIntegration(old);
  await writer.reindexAsset(projectId, assetId);
  const admission: VectorGenerationAdmission = {
    projectIds: [projectId],
    craftDocumentIds: [],
    craftCardIds: [],
    maxSnapshotBytes: 32 * 1024 * 1024,
    maxPayloads: 64,
  };
  return {
    root,
    projectId,
    assetId,
    entryId,
    old,
    next,
    admission,
    resources,
    oldSignal: () => oldSignal,
    changeEpoch: () => {
      epoch++;
    },
    oldUnloads: () => oldUnloads,
    targetUnloads: () => targetUnloads,
    oldCleanup: (callback: () => Promise<void>) => {
      oldCleanup = callback;
    },
    targetCleanup: (callback: () => Promise<void>) => {
      targetCleanup = callback;
    },
  };
}
function publication() {
  return JSON.stringify([
    db.prepare('SELECT * FROM closure_entry ORDER BY entry_id').all(),
    db.prepare('SELECT * FROM closure_vector_payload ORDER BY payload_key').all(),
  ]);
}

it('real SQLite/HTTP/sqlite-vec stages independently, reads complete target and activates once; OLD late publish is refused', async () => {
  const f = await fixture();
  const source = await vectors.captureVectorSource(f.projectId, [], {
    kind: 'asset',
    projectId: f.projectId,
    id: f.assetId,
    value: JSON.stringify(
      db
        .prepare(
          'SELECT asset_name, summary, asset_type FROM project_assets WHERE project_id=? AND asset_id=?',
        )
        .get(f.projectId, f.assetId),
    ),
  });
  const prepared = await vectors.prepareWriterVectors(
    source,
    vectors.VECTOR_POLICIES.assets,
    'late-assembly',
    [
      {
        entryId: f.entryId,
        vectorId: f.entryId + '#body',
        kind: 'body',
        text: '原始正文',
        title: '',
        occurrence: f.assetId,
      },
    ],
  );
  f.oldCleanup(async () => {
    expect(() => prepared.publish('late')).toThrow('admission-closed');
    prepared.dispose();
  });
  const before = publication();
  const reached = gate();
  mode = 'hold';
  onHeld = reached.resolve;
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission);
  await Promise.race([
    reached.promise,
    handle.ready.then(() => {
      throw new Error('test/target-finished-before-hold');
    }),
  ]);
  expect(handle.receipt).toMatchObject({
    state: 'preparing',
    activeSelectionRevision: f.old.selectionRevision,
    selectedTargetRevision: f.next.selectionRevision,
    activationCommitted: false,
  });
  expect(publication()).toBe(before);
  expect(
    await vectors.searchWriterVectors('旧查询', 'entry', [f.entryId], 3, {
      projectId: f.projectId,
    }),
  ).toHaveLength(1);
  mode = 'valid';
  send(held!.response, held!.body);
  held = undefined;
  const qualified = await handle.ready;
  expect(qualified).toMatchObject({
    state: 'qualified',
    readbackPayloads: 1,
    activationCommitted: false,
  });
  expect(publication()).toBe(before);
  expect(f.oldUnloads()).toBe(0);
  const activation = handle.activate();
  expect(handle.activate()).toBe(activation);
  expect(await activation).toMatchObject({
    state: 'active',
    activationCommitted: true,
    activeSelectionRevision: f.next.selectionRevision,
    readbackPayloads: 1,
  });
  expect(f.oldUnloads()).toBe(1);
  expect(f.targetUnloads()).toBe(0);
  expect(
    await vectors.searchWriterVectors('新查询', 'entry', [f.entryId], 3, {
      projectId: f.projectId,
    }),
  ).toHaveLength(1);
  await f.resources.runPhysical(
    { requestId: 'next-usable', resource: 'execute', priority: 'foreground' },
    async () => undefined,
  );
});
it('actual target HTTP refusal leaves qualified OLD SQL, sqlite-vec and queries unchanged', async () => {
  const f = await fixture(),
    before = publication();
  mode = 'error';
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission);
  await expect(handle.ready).rejects.toThrow();
  expect(handle.receipt).toMatchObject({
    state: 'failed',
    activationCommitted: false,
    activeSelectionRevision: f.old.selectionRevision,
  });
  expect(publication()).toBe(before);
  expect(f.oldUnloads()).toBe(0);
  mode = 'valid';
  expect(
    await vectors.searchWriterVectors('旧仍有效', 'entry', [f.entryId], 3, {
      projectId: f.projectId,
    }),
  ).toHaveLength(1);
});
it('cancellation/reentrant switch joins controlled physical target work without sealing OLD pool', async () => {
  const f = await fixture(),
    entered = gate(),
    physical = gate(),
    exit = gate();
  const original = f.next.provider;
  f.next.provider = {
    descriptor: original.descriptor,
    async embed(context, inputs, session) {
      entered.resolve();
      await physical.promise;
      return original.embed(context, inputs, session);
    },
  };
  f.targetCleanup(async () => {
    physical.resolve();
    await exit.promise;
  });
  teardown.push(physical.resolve, exit.resolve);
  const cancel = new AbortController();
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission, cancel.signal);
  const ready = expect(handle.ready).rejects.toThrow();
  await Promise.race([entered.promise, handle.ready]);
  expect(() => vectors.prepareTargetVectorGeneration(f.next, f.admission)).toThrow(
    'selection-busy',
  );
  expect(() => vectors.installVectorIntegration(f.next)).toThrow('owner-already-installed');
  cancel.abort();
  let disposed = false;
  const disposal = handle.dispose().then(() => {
    disposed = true;
  });
  await ready;
  expect(disposed).toBe(false);
  expect(f.oldUnloads()).toBe(0);
  expect(f.targetUnloads()).toBe(1);
  exit.resolve();
  await disposal;
  await f.resources.runPhysical(
    { requestId: 'pool-still-open', resource: 'execute', priority: 'foreground' },
    async () => undefined,
  );
  expect(
    await vectors.searchWriterVectors('旧查询', 'entry', [f.entryId], 3, {
      projectId: f.projectId,
    }),
  ).toHaveLength(1);
});
it('actual source mutation rejects TARGET and also disqualifies changed OLD rather than silently falling back', async () => {
  const f = await fixture();
  onTarget = () => assets.updateAsset(f.projectId, f.assetId, { summary: '已变化正文' });
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission);
  await expect(handle.ready).rejects.toThrow();
  onTarget = undefined;
  expect(f.oldUnloads()).toBe(0);
  expect(
    await vectors.searchWriterVectors('不得旧源回退', 'entry', [f.entryId], 3, {
      projectId: f.projectId,
    }),
  ).toEqual([]);
});
it('qualified target fails late desired epoch CAS including a real SQLite commit hook; every write rolls back', async () => {
  const f = await fixture();
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission);
  await handle.ready;
  const before = publication();
  db.function('test_desired_epoch', f.changeEpoch);
  db.exec(
    `CREATE TEMP TRIGGER test_target_commit AFTER UPDATE ON closure_entry WHEN new.project_id='${f.projectId}' BEGIN SELECT test_desired_epoch(); END`,
  );
  try {
    await expect(handle.activate()).rejects.toThrow('desired-operation-changed');
  } finally {
    db.exec('DROP TRIGGER test_target_commit');
  }
  expect(publication()).toBe(before);
  expect(f.oldUnloads()).toBe(0);
  expect(handle.receipt.activationCommitted).toBe(false);
});
it('a late OLD publication cannot be overwritten by a previously qualified TARGET', async () => {
  const f = await fixture();
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission);
  await handle.ready;
  db.prepare('UPDATE closure_entry SET name=? WHERE entry_id=?').run('并发旧发布', f.entryId);
  const before = publication();
  await expect(handle.activate()).rejects.toThrow('publication-cas-changed');
  expect(publication()).toBe(before);
  expect(f.oldUnloads()).toBe(0);
});
it('explicit actual craft original activates without global-material authority; unavailable selected scope never completes', async () => {
  const f = await fixture();
  const craft = await import('@closure/storage-engine/db/craftKbPaths');
  const dir = path.join(directory, 'craft');
  mkdirSync(dir, { recursive: true });
  craft._setCraftKbUserDirForTest(dir);
  writeFileSync(
    path.join(dir, 'generation05.md'),
    '---\nid: generation05\ncraft_type: technique\nsummary: 原文提要\n---\n# 原生手艺\n真实手艺正文',
  );
  handle = vectors.prepareTargetVectorGeneration(f.next, {
    ...f.admission,
    craftDocumentIds: ['generation05'],
  });
  const ready = await handle.ready;
  expect(ready.readbackPayloads).toBe(3);
  expect(ready.excludedScopes).toContain(
    'unlisted-projects-global-materials-and-craft-originals:not-admitted',
  );
  await handle.activate();
  expect(await vectors.searchWriterVectors('手艺', 'craft', ['generation05'], 3)).toHaveLength(1);
  handle = undefined;
  await vectors.closeVectorIntegration();
  const next = await fixture();
  handle = vectors.prepareTargetVectorGeneration(next.next, {
    ...next.admission,
    craftDocumentIds: ['missing-original'],
  });
  await expect(handle.ready).rejects.toThrow('craft-original-unavailable');
  expect(handle.receipt).toMatchObject({
    state: 'failed',
    readbackPayloads: 0,
    activationCommitted: false,
  });
  expect(next.oldUnloads()).toBe(0);
  craft._setCraftKbUserDirForTest(null);
});
it('terminal App close cancels and joins pending target owner exit, OLD and shared resource drain', async () => {
  const f = await fixture(),
    entered = gate(),
    physical = gate(),
    exit = gate();
  const original = f.next.provider;
  f.next.provider = {
    descriptor: original.descriptor,
    async embed(context, inputs, session) {
      entered.resolve();
      await physical.promise;
      return original.embed(context, inputs, session);
    },
  };
  f.targetCleanup(async () => {
    physical.resolve();
    await exit.promise;
  });
  teardown.push(physical.resolve, exit.resolve);
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission);
  const ready = expect(handle.ready).rejects.toThrow();
  await Promise.race([entered.promise, handle.ready]);
  let closed = false;
  const close = vectors.closeVectorIntegration().then(() => {
    closed = true;
  });
  await ready;
  expect(closed).toBe(false);
  expect(f.targetUnloads()).toBe(1);
  exit.resolve();
  await close;
  expect(f.oldUnloads()).toBe(1);
  expect(closed).toBe(true);
  await expect(
    f.resources.runPhysical(
      { requestId: 'sealed', resource: 'execute', priority: 'foreground' },
      async () => undefined,
    ),
  ).rejects.toThrow();
});

it('actual missing target sqlite-vec record fails activation readback while OLD stays queryable', async () => {
  const f = await fixture();
  let captured: { store: SqliteVecVectorStore; keys: string[] } | undefined;
  const get = SqliteVecVectorStore.prototype.get;
  const spy = vi.spyOn(SqliteVecVectorStore.prototype, 'get').mockImplementation(async function (
    this: SqliteVecVectorStore,
    keys,
  ) {
    const records = await get.call(this, keys);
    if (
      [...records.keys()].some(
        (key) => !db.prepare('SELECT 1 FROM closure_vector_payload WHERE payload_key=?').get(key),
      )
    )
      captured = { store: this, keys: [...keys] };
    return records;
  });
  try {
    handle = vectors.prepareTargetVectorGeneration(f.next, f.admission);
    await handle.ready;
  } finally {
    spy.mockRestore();
  }
  expect(captured).toBeDefined();
  await captured!.store.remove(captured!.keys);
  const before = publication();
  await expect(handle!.activate()).rejects.toThrow('readback-mismatch');
  expect(publication()).toBe(before);
  expect(
    await vectors.searchWriterVectors('旧完整', 'entry', [f.entryId], 3, {
      projectId: f.projectId,
    }),
  ).toHaveLength(1);
  expect(f.oldUnloads()).toBe(0);
});
it('new desired choice/abort after real commit cannot dispose the published target while OLD exit is pending', async () => {
  const f = await fixture(),
    committed = gate(),
    exit = gate();
  teardown.push(exit.resolve);
  f.oldCleanup(async () => {
    committed.resolve();
    await exit.promise;
  });
  const cancel = new AbortController();
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission, cancel.signal);
  await handle.ready;
  let synchronousOwner: VectorIntegrationOwner | undefined,
    synchronousCommitted = false;
  f.oldSignal()!.addEventListener(
    'abort',
    () => {
      synchronousOwner = vectors.publishedVectorIntegrationOwner();
      synchronousCommitted = handle!.receipt.activationCommitted;
      f.changeEpoch();
      cancel.abort();
    },
    { once: true },
  );
  const activation = handle.activate();
  await committed.promise;
  expect(synchronousOwner).toBe(f.next);
  expect(synchronousCommitted).toBe(true);
  expect(vectors.publishedVectorIntegrationOwner()).toBe(f.next);
  expect(handle.receipt.activationCommitted).toBe(true);
  f.changeEpoch();
  cancel.abort();
  const retryCleanup = handle.dispose();
  expect(() => vectors.prepareTargetVectorGeneration(f.old, f.admission)).toThrow('selection-busy');
  expect(f.targetUnloads()).toBe(0);
  expect(
    await vectors.searchWriterVectors('新选择仍待准备', 'entry', [f.entryId], 3, {
      projectId: f.projectId,
    }),
  ).toHaveLength(1);
  exit.resolve();
  await retryCleanup;
  expect(await activation).toMatchObject({
    state: 'active',
    activationCommitted: true,
    activeSelectionRevision: f.next.selectionRevision,
  });
});
it('a new original appearing during SQL activation invalidates full-scope CAS even without a prior vector', async () => {
  const f = await fixture();
  mkdirSync(path.join(f.root, 'chapters'), { recursive: true });
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission);
  await handle.ready;
  const before = publication();
  db.function('test_new_original', () => {
    writeFileSync(path.join(f.root, 'chapters', '新章.md'), '# 新的原始章节\n新的正文');
  });
  db.exec(
    `CREATE TEMP TRIGGER test_source_commit AFTER UPDATE ON closure_entry WHEN new.project_id='${f.projectId}' BEGIN SELECT test_new_original(); END`,
  );
  try {
    await expect(handle.activate()).rejects.toThrow('original-inventory-changed');
  } finally {
    db.exec('DROP TRIGGER test_source_commit');
  }
  expect(publication()).toBe(before);
  expect(handle.receipt.activationCommitted).toBe(false);
  expect(f.oldUnloads()).toBe(0);
});
it('FTS-only retirement retains exact shared pool ownership for a later real target and final shutdown', async () => {
  const f = await fixture();
  await vectors.retireVectorIntegration(f.old);
  const foreignPool = createLocalResources();
  expect(() =>
    vectors.prepareTargetVectorGeneration({ ...f.next, resources: foreignPool }, f.admission),
  ).toThrow('shared-pool-required');
  foreignPool.seal();
  await foreignPool.drain();
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission);
  await handle.ready;
  expect(await handle.activate()).toMatchObject({
    state: 'active',
    activeSelectionRevision: f.next.selectionRevision,
    activationCommitted: true,
  });
  expect(f.oldUnloads()).toBe(1);
  await f.resources.runPhysical(
    { requestId: 'FTS-next-pool', resource: 'execute', priority: 'foreground' },
    async () => undefined,
  );
});
it('postcommit OLD exit failure reports actual committed owner and fails closed, never pretends OLD retention', async () => {
  const f = await fixture();
  f.oldCleanup(async () => {
    throw new Error('test/OLD-exit-unconfirmed');
  });
  handle = vectors.prepareTargetVectorGeneration(f.next, f.admission);
  await handle.ready;
  await expect(handle.activate()).rejects.toThrow('retirement-incomplete');
  expect(handle.receipt).toMatchObject({
    state: 'cleanup-failed',
    activationCommitted: true,
    activeSelectionRevision: f.next.selectionRevision,
  });
  expect(vectors.publishedVectorIntegrationOwner()).toBe(f.next);
  expect(vectors.vectorIntegrationAvailable()).toBe(false);
  expect(f.targetUnloads()).toBe(0);
  await expect(handle.dispose()).rejects.toThrow('retirement-incomplete');
  expectedCloseError = true;
});
