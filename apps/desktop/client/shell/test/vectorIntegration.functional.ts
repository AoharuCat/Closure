import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import type { CraftCard, Material, ResolvedModel } from '@closure/shared-contracts';
import type {
  EmbeddingInput,
  EmbeddingRequestContext,
  EmbeddingResult,
} from '@closure/pi-runtime-host/model/localEmbedding/types';
import { createRecipe, describeEmbeddingRecipe } from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import {
  vectorDigest,
  vectorPayloadKey,
  type VectorBinding,
  type VectorPayload,
} from '@closure/storage-engine/db/vectorStore';
import { SqliteVecVectorStore } from '@closure/storage-engine/db/sqliteVecVectorStore';
import { testIpcHandler } from './vectorIntegration.electron';

const root = path.resolve(process.argv[2]!),
  phase = process.argv[3];
assert(phase === 'write' || phase === 'reopen');
assert.equal(
  path.resolve(homedir()),
  path.join(root, 'home'),
  'controlled write/reopen must share this private HOME/USERPROFILE',
);
process.env.VITEST = '1';
const directory = path.join(root, '数据 中文', 'vectors');
const projectA = path.join(root, '作品甲'),
  projectB = path.join(root, '作品乙');
const reports: Array<{ name: string; passed: true }> = [];
const run = async (name: string, action: () => Promise<void> | void) => {
  await action();
  reports.push({ name, passed: true });
  console.log(JSON.stringify({ name, passed: true }));
};
const noRemote = {
  resolveModel: () => {
    throw new Error('implicit remote embedding forbidden');
  },
  resolveSummaryModel: () => null,
  resolveRerankModel: () => null,
};
const documents: string[] = [],
  queries: string[] = [];
let documentHook: ((context: EmbeddingRequestContext) => void | Promise<void>) | undefined;
let queryHook: ((context: EmbeddingRequestContext) => void | Promise<void>) | undefined;
let failDocuments = false;
let documentFailures = 0;
let buildTag = 'numeric-one';
const nativeAcceptance = false;
const numeric = (text: string, dimension: number) => {
  const vector = new Array<number>(dimension).fill(0);
  if (text.includes('D4目标删除')) vector[10] = 1;
  else if (text.includes('D4另一全新')) vector[9] = 1;
  else if (text.includes('D4全新')) vector[8] = 1;
  else if (text.includes('无provider主张')) vector[7] = 1;
  else if (text.includes('蒸馏甲')) vector[5] = 1;
  else if (text.includes('蒸馏乙')) vector[6] = 1;
  else if (text.includes('P6中档')) {
    vector[3] = 0.9;
    vector[4] = Math.sqrt(1 - 0.9 ** 2);
  } else
    vector[
      text.includes('P6甲')
        ? 3
        : text.includes('P6乙')
          ? 4
          : text.includes('灯笼')
            ? 0
            : text.includes('星港')
              ? 1
              : 2
    ] = 1;
  return vector;
};
let recipe = createRecipe({
  mode: 'local',
  selectionRevision: buildTag,
  dimension: 128,
  build: {
    transformers: '4.3.2',
    ort: '1.31.1',
    platform: 'win32',
    arch: 'x64',
    provider: 'cpu',
    nativePayloadSha256: vectorDigest({ controlledNumeric: buildTag, nativeAcceptance }),
  },
});

async function main() {
  const dbModule = await import('@closure/storage-engine/db');
  const vectors = await import('../main/db/vectorIntegration');
  const registry = await import('@closure/storage-engine/db/projectRepository');
  const assets = await import('@closure/storage-engine/db/assetRepository');
  const assetWriter = await import('../main/db/closureIndexer');
  const cardWriter = await import('../main/db/assetCardsIndexer');
  const settings = await import('../main/db/settingMdIndexer');
  const craft = await import('../main/db/closureCraftIndexer');
  const chapters = await import('../main/db/chapterChunkIndexer');
  const summaries = await import('../main/db/chapterSummaryIndexer');
  const world = await import('../main/db/worldStateRepository');
  const materials = await import('../main/db/materialIndexer');
  const claims = await import('../main/db/closureCraftCardRepository');
  const storySearch = await import('../main/db/closureRetrieval');
  const craftSearch = await import('../main/db/closureCraftRetrieval');
  const distill = await import('../main/ipc/toolHandlers/craftDistillPipeline');
  const observer = await import('../main/fs/sourceObserver');
  const sweep = await import('@closure/storage-engine/db/embeddingSweepGate');
  const rebuild = await import('../main/db/vectorRebuild');
  const identity = await import('@closure/storage-engine/db/materialIdentityMigration');
  const contracts = await import('@closure/shared-contracts');
  const local = await import('../main/sync');
  const db = dbModule.getDb();
  const resources = createLocalResources();
  let activeResources = resources;
  let disposals = 0;
  let unloaded = false;
  const numericProvider = (
    selected: typeof recipe,
    epoch: number,
  ): import('../main/db/vectorIntegration').VectorEmbeddingProvider => ({
    descriptor: describeEmbeddingRecipe(selected),
    async embed(context, inputs): Promise<EmbeddingResult> {
      context.signal?.throwIfAborted();
      assert(inputs.length > 0 && inputs.length <= 8);
      for (const input of inputs) {
        assert(input.kind === 'query' || input.kind === 'document');
        if (input.kind === 'document') {
          assert.equal(typeof input.title, 'string');
          documents.push(input.text);
          if (failDocuments) {
            documentFailures++;
            throw new Error('controlled numeric document failure');
          }
          await documentHook?.(context);
        } else {
          queries.push(input.text);
          await queryHook?.(context);
        }
      }
      context.signal?.throwIfAborted();
      return {
        projectId: context.projectId,
        requestId: context.requestId,
        indexGeneration: context.indexGeneration,
        selectionRevision: context.selectionRevision,
        epoch,
        recipe: selected,
        inputs: inputs.map((input) => ({ kind: input.kind })),
        vectors: inputs.map((input) =>
          numeric(
            (input as Extract<EmbeddingInput, { kind: 'query' | 'document' }>).text,
            selected.dimension,
          ),
        ),
        usage: { kind: 'local', providerTokens: 'unknown' },
      };
    },
  });
  const install = () => {
    const selected = recipe;
    vectors.installVectorIntegration({
      directory,
      selectionRevision: buildTag,
      resources,
      assertCurrent() {
        assert.equal(recipe.id, selected.id);
      },
      provider: numericProvider(selected, 1),
      async unload() {
        await resources.runPhysical(
          { requestId: `dispose-${buildTag}`, resource: 'load', priority: 'foreground' },
          () => {
            unloaded = true;
            disposals++;
          },
        );
      },
    });
  };
  install();
  const save = (projectPath: string, id: string, name: string, cards: unknown[] = []) => {
    mkdirSync(projectPath, { recursive: true });
    local.saveProject(
      projectPath,
      contracts.projectDocumentSchema.parse({
        meta: {
          id,
          name,
          type: 'novel',
          version: 1,
          created_at: '2026-10-29T00:00:00.000Z',
          updated_at: '2026-10-29T00:00:00.000Z',
        },
        storyboard: { shots: [] },
        asset_cards: cards,
        ...(id === 'work-a'
          ? {
              novel: { chapters: [{ id: 'chapter-one', title: '雨巷', sort_order: 0 }] },
              episode_outlines: [{ id: 'episode-one', index: 0, title: '雨巷' }],
            }
          : {}),
      }),
    );
    return registry.ensureProject({
      name,
      type: 'novel',
      localFingerprint: projectPath,
      path: projectPath,
    }).projectId;
  };
  let a = registry.getProject(projectA)?.projectId ?? '',
    b = registry.getProject(projectB)?.projectId ?? '';
  type Row = {
    payload_key: string;
    binding_json: string;
    payload_json: string;
    source_json: string;
    owner_kind: string;
    owner_hash: string | null;
    retired: number;
    entry_id: string;
    policy: string;
  };
  const payloads = () =>
    db.prepare('SELECT * FROM closure_vector_payload ORDER BY payload_key').all() as Row[];
  const entry = (id: string) =>
    db.prepare('SELECT * FROM closure_entry WHERE entry_id=?').get(id) as
      | {
          entry_type: string;
          content_hash: string | null;
          body_text: string;
          summary_text: string | null;
          model: string | null;
          dim: number | null;
        }
      | undefined;
  const persisted = path.join(root, 'expected-integration02.json');
  const freezePayloads = async () => {
    const images: Array<{
      key: string;
      binding: VectorBinding;
      payload: VectorPayload;
      vector: number[];
    }> = [];
    for (const row of payloads().filter((value) => !value.retired && value.owner_hash !== null)) {
      const binding = JSON.parse(row.binding_json) as VectorBinding;
      const store = await SqliteVecVectorStore.open(directory, binding, 'open');
      try {
        const record = (await store.get([row.payload_key])).get(row.payload_key);
        assert(record);
        assert.equal(vectorPayloadKey(binding, record.payload), row.payload_key);
        images.push({
          key: row.payload_key,
          binding,
          payload: record.payload,
          vector: record.vector,
        });
      } finally {
        store.close();
      }
    }
    return images;
  };
  const chapterText = [
    '灯笼照亮雨巷。'.repeat(160),
    '灯笼照亮雨巷。'.repeat(160),
    '星港里的门缓缓打开。'.repeat(120),
  ].join('\n\n');
  const chapterFile = path.join(projectA, 'chapters', 'chapter-one.md');
  let materialId = '';
  const craftPath = path.join(homedir(), '.orison', 'craft-kb', 'craft.md');
  const settingPath = path.join(projectA, 'settings', 'setting.md');
  const card: CraftCard = {
    cardId: 'card-000000000101',
    category: 'fubi',
    termId: 'term-00000101',
    title: '灯笼线索',
    claim: {
      condensed: '灯笼照亮雨巷，线索在后段回收。',
      points: [],
      scenarios: [],
      counterexamples: [],
    },
    tags: ['线索'],
    teachings: [],
    dispute: false,
    status: 'pending_review',
    rejectReason: null,
    confidence: 0.8,
    createdAt: '2026-10-29T00:00:00.000Z',
    updatedAt: '2026-10-29T00:00:00.000Z',
  };

  if (phase === 'write') {
    await run('schema-and-material-identity-order', () => {
      assert(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='closure_vector_payload'").get());
      assert.equal(
        db
          .prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('entry_vec','closure_craft_vec')")
          .get(),
        undefined,
      );
      assert.equal(identity.migrateMaterialProjectIdentity(db).vectorWorkDeferred, undefined);
      a = save(projectA, 'work-a', '作品甲', [
        { id: 'hero-a', type: 'character', name: '灯笼守夜人', status: 'active' },
      ]);
      b = save(projectB, 'work-b', '作品乙');
      assert.notEqual(a, b);
    });
    await run('assets-two-works-prefilter', async () => {
      assets.upsertAsset({
        projectId: a,
        assetId: 'asset-a',
        assetType: 'image',
        assetName: '灯笼甲',
        relativePath: 'assets/a.png',
        summary: '灯笼照亮雨巷',
      });
      assets.upsertAsset({
        projectId: b,
        assetId: 'asset-b',
        assetType: 'image',
        assetName: '灯笼乙',
        relativePath: 'assets/b.png',
        summary: '灯笼照亮雨巷',
      });
      await assetWriter.reindexAsset(a, 'asset-a', noRemote);
      await assetWriter.reindexAsset(b, 'asset-b', noRemote);
      assert(entry('asset-a')?.content_hash);
      assert(entry('asset-b')?.content_hash);
      const found = await storySearch.searchClosure(
        a,
        '灯笼',
        { k: 1, eligibleEntryIds: ['asset-a'] },
        noRemote,
      );
      assert.deepEqual(
        found.map((hit) => hit.entryId),
        ['asset-a'],
      );
      assert(found[0]!.vecDistance !== undefined);
      assert.deepEqual(
        await storySearch.searchClosure(a, '灯笼', { eligibleEntryIds: [] }, noRemote),
        [],
      );
    });
    await run('asset-source-race', async () => {
      assets.updateAsset(a, 'asset-a', { summary: '星港改稿基线' });
      documentHook = () => {
        documentHook = undefined;
        assets.updateAsset(a, 'asset-a', { summary: '灯笼是最新稿' });
      };
      await assert.rejects(assetWriter.reindexAsset(a, 'asset-a', noRemote));
      assert(!entry('asset-a')?.body_text.includes('星港改稿基线'));
      await assetWriter.reindexAsset(a, 'asset-a', noRemote);
      assert(entry('asset-a')?.body_text.includes('最新稿'));
    });
    await run('cross-work-id-collision-refusal', async () => {
      assets.upsertAsset({
        projectId: b,
        assetId: 'asset-a',
        assetType: 'image',
        assetName: '另一个作品的星港',
        relativePath: 'assets/collision.png',
      });
      await assert.rejects(
        assetWriter.reindexAsset(b, 'asset-a', noRemote),
        /owned-by-other-source/,
      );
      assert.deepEqual(
        await storySearch.searchClosure(b, '星港', { eligibleEntryIds: ['asset-a'] }, noRemote),
        [],
      );
      assets.upsertAsset({
        projectId: b,
        assetId: 'd4-after-refusal',
        assetType: 'image',
        assetName: '灯笼后续资源',
        relativePath: 'assets/after.png',
      });
      const rebuilt = await assetWriter.reindexAll(b, noRemote);
      assert(
        rebuilt.failures.some(
          (failure) =>
            failure.assetId === 'asset-a' && failure.reason.includes('owned-by-other-source'),
        ),
      );
      assert(
        await vectors.hasCurrentVectorProjection(
          'entry',
          'd4-after-refusal',
          vectors.VECTOR_POLICIES.assets,
        ),
      );
      assets.deleteAsset(b, 'd4-after-refusal');
      await assetWriter.reindexAssetDelete(b, 'd4-after-refusal');
      assets.deleteAsset(b, 'asset-a');
    });
    await run('asset-delete-race', async () => {
      assets.upsertAsset({
        projectId: a,
        assetId: 'race-delete',
        assetType: 'image',
        assetName: '待删灯笼',
        relativePath: 'assets/delete.png',
      });
      documentHook = () => {
        documentHook = undefined;
        assets.deleteAsset(a, 'race-delete');
      };
      await assert.rejects(assetWriter.reindexAsset(a, 'race-delete', noRemote));
      assert.equal(entry('race-delete'), undefined);
    });
    await run('asset-card-writer', async () => {
      const result = await cardWriter.reindexAssetCards(projectA, noRemote);
      assert.equal(result.reindexed, 1);
      assert(entry('hero-a')?.content_hash);
    });
    await run('setting-dual-and-same-input-reuse', async () => {
      mkdirSync(path.dirname(settingPath), { recursive: true });
      writeFileSync(
        settingPath,
        '---\nid: setting-one\ntype: rule\nsummary: 灯笼规则\n---\n# 灯笼规则\n灯笼照亮雨巷。\n',
      );
      assert(await settings.reindexSettingMd(projectA, settingPath, noRemote));
      assert.equal(entry(`${a}:setting-one`)?.entry_type, 'rule');
      const rows = payloads().filter((row) => row.entry_id === `${a}:setting-one` && !row.retired);
      assert.equal(rows.length, 2);
      const calls = documents.length;
      await settings.reindexSettingMd(projectA, settingPath, { ...noRemote, force: true });
      assert.equal(documents.length, calls);
      const settingId = `${a}:setting-one`,
        beforeDelete = JSON.stringify(entry(settingId)),
        beforeKeys = payloads().filter((row) => row.entry_id === settingId);
      assets.upsertAsset({
        projectId: a,
        assetId: settingId,
        assetType: 'image',
        assetName: '同作品重叠资源ID',
        relativePath: 'assets/same-id.png',
      });
      assets.deleteAsset(a, settingId);
      await assetWriter.reindexAssetDelete(a, settingId);
      assert.equal(JSON.stringify(entry(settingId)), beforeDelete);
      assert.deepEqual(
        payloads().filter((row) => row.entry_id === settingId),
        beforeKeys,
      );
      assert(
        await vectors.hasCurrentVectorProjection(
          'entry',
          settingId,
          vectors.VECTOR_POLICIES.settings,
        ),
      );
    });
    await run('craft-winner-and-dual', async () => {
      const resourcesPath = path.join(root, 'resources');
      Object.defineProperty(process, 'resourcesPath', {
        value: resourcesPath,
        writable: true,
        configurable: true,
      });
      const bundled = path.join(resourcesPath, 'craft-kb', 'craft.md');
      mkdirSync(path.dirname(bundled), { recursive: true });
      writeFileSync(
        bundled,
        '---\nid: craft-one\ncraft_type: plot\n---\n# 旧种子\n星港里的旧种子。\n',
      );
      mkdirSync(path.dirname(craftPath), { recursive: true });
      writeFileSync(
        craftPath,
        '---\nid: craft-one\ncraft_type: plot\ntags: [线索]\nsummary: 灯笼回收\n---\n# 灯笼回收\n灯笼照亮雨巷，线索需要回收。\n',
      );
      await craft.reindexCraftDoc(craftPath, 'user', noRemote);
      await assert.rejects(craft.reindexCraftDoc(bundled, 'bundled', noRemote));
      assert.equal(
        payloads().filter((row) => row.entry_id === 'craft-one' && !row.retired).length,
        2,
      );
      const found = await craftSearch.searchCraft('灯笼', { tags: ['线索'], k: 1 }, noRemote);
      assert.equal(found[0]?.craftId, 'craft-one');
      assert(found[0]!.vecDistance !== undefined);
      // Real summary producer/router + real native parent/child host. Only textual
      // generation is a deterministic component; no completed/native/basis port is replaced.
      const { createGatewayModels } = await import('@closure/pi-runtime-host/runtime/piDurable/modelsGateway');
      const { openClosureDialogueHost } = await import('../main/runtime/piDurable/dialogueHost');
      const summaryRoute = await import('@closure/storage-engine/db/docSummaryNativeRoute');
      const summaryModel: ResolvedModel = {
        keyId: 'd4-summary-component',
        modelId: 'd4-summary-component',
        protocol: 'openai-compatible',
        baseUrl: '',
        apiKey: '',
        capability: 'text',
      };
      let summaryText = '原始摘要操作已运行',
        dispatches = 0,
        summaryRoutes = 0;
      const gateway = createGatewayModels({
        gatewayDispatch: async () => {
          dispatches++;
          return {
            model: summaryModel.modelId,
            text: summaryText,
            finishReason: 'stop',
            usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
          };
        },
      });
      gateway.setModelHardLimits(summaryModel.keyId, summaryModel.modelId, {
        version: 1,
        provenance: 'd4-deterministic-text-component',
        contextWindow: 128,
        maxOutputTokens: 64,
      });
      const { finiteHttpModelResolver } = await import('./piDurable/finiteModelResolver');
      const summaryHost = await openClosureDialogueHost({
        projectPath: projectA,
        gateway,
        resolveExternalModel: finiteHttpModelResolver([summaryModel]),
        runBudgetPlans: { resolve: () => ({ ceilingTokens: 256 }) },
      });
      const previousRouter = summaryRoute.getDocSummaryNativeRouter();
      const summaryAbort = new AbortController();
      try {
        const parent = await summaryHost.ports.runNativeTurn(
          {
            projectPath: projectA,
            sessionId: 'd4-summary-origin',
            requestId: 'd4-summary-origin',
            userContent: '核验同源文档生成摘要和双向量资格',
            modelRef: summaryModel,
            role: 'writer',
            tools: [],
            permissionMode: 'suggest',
            sourceRevisions: {
              project: vectorDigest(readFileSync(path.join(projectA, 'project.yaml'), 'utf8')),
            },
            thinkingLevel: 'off',
            maxRounds: 2,
            runPlan: { planId: 'd4-summary-plan' },
            abort: summaryAbort.signal,
            onEvent: () => {},
          },
          async () => {
            throw new Error('no tools admitted for the deterministic summary component');
          },
        );
        assert.equal(parent.status, 'completed', JSON.stringify(parent));
        assert.equal(dispatches, 1);
        summaryRoute.setDocSummaryNativeRouter(async (input) => {
          summaryRoutes++;
          assert.equal(input.projectPath, projectA);
          assert(input.body.includes('灯笼'));
          const result = await summaryHost.ports.runNativeOneShot({
            projectPath: input.projectPath,
            source: 'doc-summary',
            invocationKey: `${input.originalRequestId}:${input.docKey}:${vectorDigest(input.body)}`,
            attempt: 1,
            userContent: input.body,
            modelRef: input.model,
            origin: { ...input.origin, originalRequestId: input.originalRequestId },
            runPlan: input.runPlan,
            maxOutputTokens: input.maxOutputTokens,
            abort: input.abortSignal,
          });
          assert.equal(result.replayed, false);
          return { kind: 'candidate', text: result.content };
        });
        const nativeSummaryContext = {
          projectPath: projectA,
          originalRequestId: 'd4-summary-origin',
          origin: {
            sessionId: 'd4-summary-origin',
            lane: 'background' as const,
            requireNativeParent: true as const,
          },
          runPlan: { planId: 'd4-summary-plan' },
          abortSignal: summaryAbort.signal,
          maxOutputTokens: 64,
        };
        for (const lane of ['entry', 'craft'] as const) {
          const docKey = lane === 'entry' ? 'd4-generated-setting' : 'd4-generated-craft';
          const file = path.join(
            lane === 'entry' ? path.join(projectA, 'settings') : path.dirname(craftPath),
            `${docKey}.md`,
          );
          const id = lane === 'entry' ? `${a}:${docKey}` : docKey;
          const raw = `---\nid: ${docKey}\n${lane === 'entry' ? 'type: rule' : 'craft_type: plot'}\n---\n# 灯笼生成摘要\n灯笼线索始终来自同一原文。\n`;
          writeFileSync(file, raw);
          const readOwner = () =>
            db
              .prepare(
                lane === 'entry'
                  ? 'SELECT * FROM closure_entry WHERE entry_id=?'
                  : 'SELECT * FROM closure_craft_entry WHERE craft_id=?',
              )
              .get(id) as {
              content_hash: string | null;
              model: string | null;
              dim: number | null;
              summary_text: string | null;
              summary_source: string | null;
            };
          const policy =
            lane === 'entry' ? vectors.VECTOR_POLICIES.settings : vectors.VECTOR_POLICIES.craft;
          const index = async (generated: boolean) => {
            const deps = {
              ...noRemote,
              force: true,
              resolveSummaryModel: () => summaryModel,
              ...(generated ? { nativeSummaryContext } : {}),
            };
            if (lane === 'entry') await settings.reindexSettingMd(projectA, file, deps);
            else await craft.reindexCraftDoc(file, 'user', deps);
          };
          await index(false);
          assert.equal(readOwner().summary_text, null);
          assert(await vectors.hasCurrentVectorProjection(lane, id, policy));
          const originalHash = readOwner().content_hash;
          assert(originalHash);
          const oldRows = payloads().filter(
            (row) => row.entry_id === id && !row.retired && row.owner_hash !== null,
          );
          assert.equal(oldRows.length, 2);
          const oldImages: unknown[] = [];
          for (const row of oldRows) {
            const store = await SqliteVecVectorStore.open(
              directory,
              JSON.parse(row.binding_json) as VectorBinding,
              'open',
            );
            try {
              oldImages.push((await store.get([row.payload_key])).get(row.payload_key));
            } finally {
              store.close();
            }
          }
          summaryText = `灯笼${lane}经真实原生摘要路由生成的新简述`;
          const callsBefore = documents.length,
            failuresBefore = documentFailures,
            routesBefore = summaryRoutes;
          failDocuments = true;
          try {
            await index(true);
          } finally {
            failDocuments = false;
          }
          assert.equal(summaryRoutes, routesBefore + 1);
          assert.equal(documents.length, callsBefore + 1);
          assert.equal(documentFailures, failuresBefore + 1);
          assert(
            documents.at(-1)!.includes(summaryText),
            'the failed document is the genuinely changed rendered identity input',
          );
          assert.equal(readFileSync(file, 'utf8'), raw);
          assert.equal(readOwner().summary_text, summaryText);
          assert.equal(readOwner().summary_source, 'generated');
          assert.equal(readOwner().content_hash, null);
          assert.equal(readOwner().model, null);
          assert.equal(readOwner().dim, null);
          assert.deepEqual(await vectors.qualifyWriterEntries(lane, [id]), [id]);
          assert.equal(await vectors.hasCurrentVectorProjection(lane, id, policy), false);
          for (const [i, row] of oldRows.entries()) {
            assert.deepEqual(
              payloads().find((value) => value.payload_key === row.payload_key),
              row,
            );
            const store = await SqliteVecVectorStore.open(
              directory,
              JSON.parse(row.binding_json) as VectorBinding,
              'open',
            );
            try {
              assert.deepEqual(
                (await store.get([row.payload_key])).get(row.payload_key),
                oldImages[i],
              );
            } finally {
              store.close();
            }
          }
          const recoveryCalls = documents.length,
            recoveryRoutes = summaryRoutes;
          await index(true);
          assert.equal(readOwner().content_hash, originalHash);
          assert(await vectors.hasCurrentVectorProjection(lane, id, policy));
          assert.equal(
            summaryRoutes,
            recoveryRoutes,
            'the actual produced summary is now the original resolver cache',
          );
          assert.equal(documents.length, recoveryCalls + 1);
          assert.equal((await vectors.reconcileVectorPayloads()).unknown, 0);
        }
        assert.equal(summaryRoutes, 2);
        assert.equal(dispatches, 3);
      } finally {
        summaryRoute.setDocSummaryNativeRouter(previousRouter);
        await summaryHost.close();
      }
    });
    await run('chapter-duplicates-spans-and-H', async () => {
      mkdirSync(path.dirname(chapterFile), { recursive: true });
      writeFileSync(chapterFile, chapterText);
      const result = await chapters.reindexChapter(a, projectA, 'chapter-one', noRemote);
      assert.equal(result.outcome, 'written');
      assert(result.chunkCount > 1);
      const rows = db
        .prepare(
          "SELECT entry_id,char_start,char_end,body_text FROM closure_entry WHERE project_id=? AND source_kind='chapter' ORDER BY char_start",
        )
        .all(a) as Array<{
        entry_id: string;
        char_start: number;
        char_end: number;
        body_text: string;
      }>;
      for (const row of rows)
        assert.equal(chapterText.slice(row.char_start, row.char_end), row.body_text);
      assert(new Set(rows.map((row) => row.entry_id)).size === rows.length);
      assert.deepEqual(
        await storySearch.searchClosure(
          a,
          '灯笼',
          { entryType: 'chapter', allowedChapterIds: [] },
          noRemote,
        ),
        [],
      );
      const hits = await storySearch.searchClosure(
        a,
        '灯笼',
        { entryType: 'chapter', allowedChapterIds: ['chapter-one'], k: 2 },
        noRemote,
      );
      assert(hits.length > 0);
      assert(hits.every((hit) => hit.chapterId === 'chapter-one'));
    });
    await run('qualified-summary-and-legacy-pending', async () => {
      const work = observer.resolveProjectWorkIdentity(projectA);
      assert(work.ok);
      const observed = observer.observeSourceLive(projectA, {
        work: work.identity,
        domain: 'project-document',
        sourceId: 'project.yaml',
      });
      assert(observed.ok);
      const summary = contracts.chapterStateSummarySchema.parse({
        episodeId: 'episode-one',
        episodeIndex: 0,
        storyTimeStart: 0,
        storyTimeEnd: 1,
        characterEndStates: [],
        oracleDormant: [],
        relationshipChanges: [],
        foreshadowChanges: [],
        newEntities: [],
        openPromises: [],
        nextChapterPayoffs: [],
        truncated: false,
        synopsis: '灯笼照亮雨巷',
      });
      world.upsertChapterSummary(a, {
        episodeId: 'episode-one',
        episodeIndex: 0,
        storyTimeEnd: 1,
        summary,
        tokenEstimate: 10,
        truncated: false,
        patchRowidHigh: 0,
        basis: { sourceRefs: [observed.observation.ref] },
      });
      await summaries.reindexChapterSummaryEntry(a, projectA, 'episode-one', noRemote);
      assert.equal(
        entry(summaries.chapterSummaryEntryId(a, 'episode-one'))?.content_hash,
        null,
        'a project-document-only basis is correctly unverified',
      );
      const { backfillWorldState } = await import('../../../agent/src/nodes/world-state-backfill');
      const { writeWorldEventsHandler } = await import(
        '../main/ipc/toolHandlers/worldStateHandlers'
      );
      const materialize = await import('../main/db/worldStateMaterialize');
      const prose = chapters.readChapterSource(projectA, 'chapter-one');
      assert.equal(prose, chapterText);
      const physicalPatch = contracts.worldPatchInputSchema.parse({
        subjectId: 'night-watch',
        axis: 'physical',
        path: '/location',
        op: 'replace',
        value: '雨巷',
        summary: '灯笼照亮雨巷',
      });
      let generated = 0;
      const extraction = await backfillWorldState(
        { episodes: [{ episodeId: 'episode-one', prose }] },
        {
          async generate(messages, _system, _tools, signal) {
            signal.throwIfAborted();
            assert(
              messages.some(
                (message) => message.role === 'user' && message.content.includes(chapterText),
              ),
            );
            const physical = generated++ === 0;
            return {
              content: JSON.stringify({
                storyTime: 1,
                title: '灯笼照亮雨巷',
                subjects: physical
                  ? [{ id: 'night-watch', type: 'character', name: '守夜人' }]
                  : [],
                patches: physical ? [{ ...physicalPatch, grounding: '灯笼照亮雨巷。' }] : [],
              }),
              toolCalls: [],
              finishReason: 'stop',
            };
          },
          async publishWorldGeneration(request) {
            assert.equal(request.writes.length, 1);
            assert.equal(request.writes[0]?.patches.length, 1);
            assert.equal(request.writes[0]?.patches[0]?.op, 'replace');
            const response = await writeWorldEventsHandler({
              params: request,
              projectDir: projectA,
              sessionId: 'summary-producer-fixture',
              abort: new AbortController().signal,
            });
            assert.equal(response.metadata?.ok, true, JSON.stringify(response));
            assert.equal(response.metadata?.published, true, JSON.stringify(response));
            assert.equal(response.metadata?.generationStatus, 'published');
            assert.equal(typeof response.metadata?.generation, 'number');
            return {
              published: response.metadata.published,
              generation: response.metadata.generation as number,
              generationStatus: 'published',
            };
          },
        },
      );
      assert.equal(generated, 5);
      assert.deepEqual(extraction.writeErrors, []);
      assert.equal(extraction.totalPatches, 1);
      assert.equal(extraction.episodes[0]?.generation?.published, true);
      const produced = await materialize.materializeChapterSummaryCore(
        a,
        projectA,
        'episode-one',
        noRemote,
      );
      await materialize.waitForSummaryIndexQueue();
      assert(produced.summary.characterEndStates.length > 0);
      const stored = world.readChapterSummaryGeneration(a, 'episode-one');
      assert(stored?.basisJson);
      const basis = JSON.parse(stored.basisJson) as {
        sourceRefs: Array<{ domain: string; sourceId: string }>;
      };
      assert.deepEqual(
        basis.sourceRefs.map((ref) => ref.domain),
        ['project-document', 'world-projection', 'world-generation'],
      );
      assert.equal(basis.sourceRefs[2]?.sourceId, 'episode-one');
      const summaryObserved = observer.observeSourceLive(projectA, {
        work: work.identity,
        domain: 'chapter-summary',
        sourceId: 'episode-one',
      });
      assert(summaryObserved.ok);
      const summaryQualification = await observer.qualifyDerived({
        projectPath: projectA,
        product: summaryObserved.observation.ref,
      });
      assert.equal(summaryQualification.status, 'current', JSON.stringify(summaryQualification));
      await summaries.reindexChapterSummaryEntry(a, projectA, 'episode-one', noRemote);
      assert(entry(summaries.chapterSummaryEntryId(a, 'episode-one'))?.content_hash);
      world.upsertChapterSummary(a, {
        episodeId: 'legacy-episode',
        episodeIndex: 1,
        storyTimeEnd: 1,
        summary: { ...summary, episodeId: 'legacy-episode' },
        tokenEstimate: 10,
        truncated: false,
        patchRowidHigh: 0,
      });
      await summaries.reindexChapterSummaryEntry(a, projectA, 'legacy-episode', noRemote);
      assert.equal(entry(summaries.chapterSummaryEntryId(a, 'legacy-episode'))?.content_hash, null);
    });
    await run('material-original-strategy-and-many-chunks', async () => {
      const original = path.join(projectA, 'materials', 'manual.txt');
      mkdirSync(path.dirname(original), { recursive: true });
      writeFileSync(original, chapterText.repeat(4));
      const ingest = await import('../main/ipc/toolHandlers/materialIngest');
      materialId = ingest.materialIdFor('project', 'materials/manual.txt', a);
      const derivedRelative = ingest.derivedRelPathFor('manual.txt');
      const derived = path.join(projectA, 'materials', derivedRelative);
      mkdirSync(path.dirname(derived), { recursive: true });
      writeFileSync(derived, chapterText.repeat(4));
      const material: Material = contracts.materialSchema.parse({
        materialId,
        scope: 'project',
        projectId: a,
        kind: 'prose',
        name: '人工灯笼材料',
        format: 'txt',
        provenance: {
          medium: 'other',
          tier: 'unspecified',
          sourcePath: 'materials/manual.txt',
          via: 'direct-read',
          extractor: 'builtin-text',
          ingestedAt: '2026-10-29T00:00:00.000Z',
          author: null,
          lang: null,
          originDate: null,
          description: '保留人工策展',
        },
        quality: {
          ok: true,
          scanned: false,
          nonUtf8: false,
          parseNotes: [],
          charCount: chapterText.length * 4,
          chapterDetection: { method: 'regex', confidence: 'high', matchedFormats: [] },
        },
        chapters: [],
        chunkSpans: [],
        contentHash: `sha256:${vectorDigest(chapterText.repeat(4))}`,
        status: 'ready',
      });
      materials.upsertMaterialRow(material);
      const result = await materials.reindexMaterial(materialId, noRemote);
      assert.equal(result.outcome, 'written');
      assert(result.chunkCount > 8);
      const current = materials.getMaterialRow(materialId);
      assert.equal(current?.provenance.description, '保留人工策展');
      assert.equal(current?.chunkSpans.length, result.chunkCount);
    });
    await run('craft-card-review-all-status-dedup', async () => {
      const material = materials.getMaterialRow(materialId)!;
      const quote = '灯笼照亮雨巷。';
      card.teachings = [
        {
          teachingId: distill.teachingIdFor(materialId, material.contentHash, quote),
          materialId,
          materialContentHash: material.contentHash,
          author: null,
          quote,
          anchor: {
            chapterIndex: 0,
            charStart: 0,
            charEnd: quote.length,
            paraStart: 0,
            paraEnd: 1,
          },
          rank: 'normal',
          note: null,
          stale: false,
        },
      ];
      contracts.craftCardSchema.parse(card);
      db.prepare(
        "INSERT INTO closure_craft_term(term_id,category,name,status) VALUES(?,?,?,'active')",
      ).run(card.termId, card.category, '线索回收');
      await claims.insertCraftCard(card, noRemote);
      assert.equal(
        db
          .prepare('SELECT 1 FROM closure_craft_entry WHERE craft_id=?')
          .get(claims.cardCraftId(card.cardId)),
        undefined,
      );
      assert(
        (await distill.searchClaimSimilarities(card.claim.condensed)).some(
          (hit) => hit.cardId === card.cardId,
        ),
      );
      assert((await claims.reviewCraftCard(card.cardId, 'verify', {}, noRemote)).ok);
      const verifiedHits = await craftSearch.searchCraft(
        '灯笼',
        { eligibleCraftIds: [claims.cardCraftId(card.cardId)] },
        noRemote,
      );
      assert(verifiedHits.length > 0);
      assert.equal(verifiedHits[0]!.vectorKind, 'claim');
      assert(verifiedHits[0]!.vecDistance !== undefined);
      await claims.reviewCraftCard(card.cardId, 'reject', { rejectReason: '人工复核' }, noRemote);
      assert.deepEqual(
        await craftSearch.searchCraft(
          '灯笼',
          { eligibleCraftIds: [claims.cardCraftId(card.cardId)] },
          noRemote,
        ),
        [],
      );
      assert(
        (await distill.searchClaimSimilarities(card.claim.condensed)).some(
          (hit) => hit.cardId === card.cardId,
        ),
      );
      await claims.reviewCraftCard(card.cardId, 'recover', {}, noRemote);
    });
    await run('sync-card-numeric-alone-stays-pending', () => {
      claims.insertCraftCardRowSync(
        { ...card, cardId: 'card-000000000102' },
        { vector: numeric('灯笼', 128), modelId: recipe.model },
      );
      assert.equal(claims.getCraftCardRow('card-000000000102')?.claimModel, null);
      assert(!payloads().some((row) => row.entry_id === claims.cardCraftId('card-000000000102')));
      assert.throws(() => distill.knnClaimSimilarities(numeric('灯笼', 128)), /async-exact-recipe/);
    });
    await run('source-current-before-fts-window', async () => {
      const content = readFileSync(settingPath, 'utf8');
      writeFileSync(settingPath, content.replace('照亮', '不再照亮'));
      const found = await storySearch.searchClosure(
        a,
        '灯笼',
        { eligibleEntryIds: [`${a}:setting-one`], k: 1 },
        noRemote,
      );
      assert.deepEqual(found, []);
      writeFileSync(settingPath, content);
      await settings.reindexSettingMd(projectA, settingPath, noRemote);
    });
    await run('provider-cancellation-query', async () => {
      const abort = new AbortController();
      queryHook = (context) => {
        abort.abort(new Error('caller cancelled'));
        context.signal?.throwIfAborted();
      };
      await assert.rejects(
        storySearch.searchClosure(
          a,
          '灯笼',
          { eligibleEntryIds: ['asset-a'], signal: abort.signal },
          noRemote,
        ),
      );
      queryHook = undefined;
      assets.upsertAsset({
        projectId: a,
        assetId: 'd4-document-deadline',
        assetType: 'image',
        assetName: '真实文档超时',
        relativePath: 'assets/deadline.png',
      });
      let deadlineObserved = false;
      documentHook = async (context) => {
        documentHook = undefined;
        assert(context.signal && !context.signal.aborted);
        // AbortSignal.timeout is unref'd in Node. Keep only this same30s request boundary alive;
        // this does not extend the request or the controller's180s process cap.
        const requestLifetime = setTimeout(() => {}, 30_000);
        try {
          await new Promise<void>((resolve) =>
            context.signal!.addEventListener(
              'abort',
              () => {
                deadlineObserved = true;
                resolve();
              },
              { once: true },
            ),
          );
        } finally {
          clearTimeout(requestLifetime);
        }
        assert(context.signal.aborted);
        assert.equal(context.signal.reason.name, 'TimeoutError');
      };
      await assetWriter.reindexAsset(a, 'd4-document-deadline', noRemote);
      assert(deadlineObserved);
      assert.equal(entry('d4-document-deadline')?.content_hash, null);
      assert(
        !payloads().some(
          (row) => row.entry_id === 'd4-document-deadline' && row.owner_hash !== null,
        ),
      );
      assets.deleteAsset(a, 'd4-document-deadline');
      await assetWriter.reindexAssetDelete(a, 'd4-document-deadline');
    });
    await run('same-dim-recipe-change-and-retained-failure', async () => {
      const before = JSON.stringify(entry('asset-a'));
      await vectors.closeVectorIntegration();
      assert(unloaded);
      buildTag = 'numeric-two';
      recipe = createRecipe({
        mode: 'local',
        selectionRevision: buildTag,
        dimension: 128,
        build: {
          ...recipe.build,
          nativePayloadSha256: vectorDigest({ controlledNumeric: buildTag, nativeAcceptance }),
        },
      });
      // A new explicit owner receives the same real physical-resource implementation after the old one sealed its incarnation.
      const nextResources = createLocalResources();
      activeResources = nextResources;
      const nextProvider = numericProvider(recipe, 2);
      vectors.installVectorIntegration({
        directory,
        provider: nextProvider,
        resources: nextResources,
        selectionRevision: buildTag,
        assertCurrent() {},
        unload: async () => {
          await nextResources.runPhysical(
            { requestId: 'dispose-two', resource: 'load', priority: 'foreground' },
            () => {
              disposals++;
            },
          );
        },
      });
      failDocuments = true;
      await assetWriter.reindexAsset(a, 'asset-a', { ...noRemote, force: true });
      failDocuments = false;
      assert.equal(JSON.stringify(entry('asset-a')), before);
      assert(
        payloads().some(
          (row) => row.entry_id === 'asset-a' && row.owner_hash !== null && !row.retired,
        ),
      );
      const nativeSource = await import('../main/runtime/nativeChapterSourceReceipt');
      const doc = contracts.projectDocumentSchema.parse(
        nativeSource.readNativeChapterProjectDocumentWithSha(projectA).doc,
      );
      const original = db
        .prepare('SELECT * FROM closure_entry WHERE entry_id=?')
        .get('asset-a') as Record<string, unknown>;
      const oldAddresses = JSON.stringify(payloads().filter((row) => row.entry_id === 'asset-a'));
      local.saveProject(projectA, {
        ...doc,
        meta: { ...doc.meta, name: doc.meta.name + ' D4词法恢复' },
      });
      assert.deepEqual(await vectors.qualifyWriterEntries('entry', ['asset-a']), []);
      failDocuments = true;
      try {
        await assetWriter.reindexAsset(a, 'asset-a', { ...noRemote, force: true });
      } finally {
        failDocuments = false;
      }
      const refreshed = db
        .prepare('SELECT * FROM closure_entry WHERE entry_id=?')
        .get('asset-a') as Record<string, unknown>;
      assert.notEqual(refreshed.source_proof_json, original.source_proof_json);
      assert.deepEqual({ ...refreshed, source_proof_json: original.source_proof_json }, original);
      assert.deepEqual(await vectors.qualifyWriterEntries('entry', ['asset-a']), ['asset-a']);
      assert.equal(
        await vectors.hasCurrentVectorProjection(
          'entry',
          'asset-a',
          vectors.VECTOR_POLICIES.assets,
        ),
        false,
      );
      assert.equal(
        JSON.stringify(payloads().filter((row) => row.entry_id === 'asset-a')),
        oldAddresses,
      );
      const typeId = 'd4-type-only';
      const typeAsset = {
        projectId: a,
        assetId: typeId,
        assetType: 'image' as const,
        assetName: '灯笼类型投影',
        relativePath: 'assets/type-only.png',
        summary: '同名同摘要的类型修改',
      };
      assets.upsertAsset(typeAsset);
      await assetWriter.reindexAsset(a, typeId, noRemote);
      assert(
        await vectors.hasCurrentVectorProjection('entry', typeId, vectors.VECTOR_POLICIES.assets),
      );
      const beforeReuse = documents.length;
      assets.upsertAsset({ ...typeAsset, assetType: 'audio' });
      await assetWriter.reindexAsset(a, typeId, noRemote);
      assert.equal(entry(typeId)?.entry_type, 'audio');
      assert(
        await vectors.hasCurrentVectorProjection('entry', typeId, vectors.VECTOR_POLICIES.assets),
      );
      assert.equal(
        documents.length,
        beforeReuse,
        'a healthy compatible numeric payload remains reusable for a type-only edit',
      );
      assets.upsertAsset(typeAsset);
      await assetWriter.reindexAsset(a, typeId, noRemote);
      assert(
        await vectors.hasCurrentVectorProjection('entry', typeId, vectors.VECTOR_POLICIES.assets),
      );
      const denseBefore = JSON.stringify(payloads().filter((row) => row.entry_id === typeId));
      const currentAddress = payloads().find(
        (row) => row.entry_id === typeId && row.owner_hash !== null && !row.retired,
      );
      assert(currentAddress);
      const missingStore = await SqliteVecVectorStore.open(
        directory,
        JSON.parse(currentAddress.binding_json) as VectorBinding,
        'open',
      );
      try {
        await missingStore.remove([currentAddress.payload_key]);
        assert.equal((await missingStore.get([currentAddress.payload_key])).size, 0);
      } finally {
        missingStore.close();
      }
      const assertType = async (current: string, old: string) => {
        assert.equal(entry(typeId)?.entry_type, current);
        assert.deepEqual(await vectors.qualifyWriterEntries('entry', [typeId]), [typeId]);
        assert.equal(
          await vectors.hasCurrentVectorProjection('entry', typeId, vectors.VECTOR_POLICIES.assets),
          false,
        );
        const fresh = await storySearch.searchClosure(
          a,
          typeAsset.assetName,
          { entryType: current, eligibleEntryIds: [typeId] },
          noRemote,
        );
        assert.deepEqual(
          fresh.map((hit) => hit.entryId),
          [typeId],
        );
        assert.equal(fresh[0]?.entryType, current);
        assert.equal(fresh[0]?.vecDistance, undefined);
        assert.deepEqual(
          await storySearch.searchClosure(
            a,
            typeAsset.assetName,
            { entryType: old, eligibleEntryIds: [typeId] },
            noRemote,
          ),
          [],
        );
        assert.equal(
          JSON.stringify(payloads().filter((row) => row.entry_id === typeId)),
          denseBefore,
        );
      };
      const beforeFailure = documents.length,
        failedBefore = documentFailures;
      assets.upsertAsset({ ...typeAsset, assetType: 'audio' });
      failDocuments = true;
      try {
        await assetWriter.reindexAsset(a, typeId, noRemote);
      } finally {
        failDocuments = false;
      }
      assert.equal(documents.length, beforeFailure + 1);
      assert.equal(documentFailures, failedBefore + 1);
      await assertType('audio', 'image');
      await vectors.closeVectorIntegration();
      assets.upsertAsset(typeAsset);
      await assetWriter.reindexAsset(a, typeId, noRemote);
      await assertType('image', 'audio');
      const restoredResources = createLocalResources();
      activeResources = restoredResources;
      vectors.installVectorIntegration({
        directory,
        provider: numericProvider(recipe, 2),
        resources: restoredResources,
        selectionRevision: buildTag,
        assertCurrent() {},
        unload: async () => {
          await restoredResources.runPhysical(
            { requestId: 'dispose-type-only', resource: 'load', priority: 'foreground' },
            () => {
              disposals++;
            },
          );
        },
      });
      const beforeRecovery = documents.length;
      await assetWriter.reindexAsset(a, typeId, noRemote);
      assert.equal(documents.length, beforeRecovery + 1);
      assert(
        await vectors.hasCurrentVectorProjection('entry', typeId, vectors.VECTOR_POLICIES.assets),
      );
      const recoveredStore = await SqliteVecVectorStore.open(
        directory,
        JSON.parse(currentAddress.binding_json) as VectorBinding,
        'open',
      );
      try {
        assert(
          (await recoveredStore.get([currentAddress.payload_key])).has(currentAddress.payload_key),
        );
      } finally {
        recoveredStore.close();
      }
      assets.deleteAsset(a, typeId);
      await assetWriter.reindexAssetDelete(a, typeId);
      await vectors.reconcileVectorPayloads();
    });
    await run('same-dim-recipe-rebuild', async () => {
      await assetWriter.reindexAsset(a, 'asset-a', noRemote);
      assert(entry('asset-a')?.content_hash);
      const found = await storySearch.searchClosure(
        a,
        '灯笼',
        { eligibleEntryIds: ['asset-a'] },
        noRemote,
      );
      assert(found[0]?.vecDistance !== undefined);
    });
    await run('registered-closed-originals-and-orphans', async () => {
      const report = await rebuild.rebuildRegisteredVectorSources({ force: false });
      assert(report.registeredWorks.includes(a));
      assert(report.registeredWorks.includes(b));
      assert(report.attempted.includes(`${b}/assets`));
      assert(report.originalUnits > 0);
      assert(
        report.gaps.some((gap) => gap.scope.includes('pending') || gap.scope.includes('global')),
      );
    });
    await run('global-owner-and-cold-cancel-refusal', async () => {
      assert.equal(materials.currentGlobalMaterialOwnerBinding(), undefined);
      assert.throws(
        () => materials.captureGlobalMaterialOwnerReadWitness(undefined),
        /unqualified/,
      );
      await assert.rejects(materials.assertGlobalMaterialColdCancellation(undefined));
      assert.throws(
        () =>
          materials.prepareMaterialAuthorGeneration(
            { scope: 'global' },
            'no-native-intake',
            {},
            () => {},
          ),
        /author-intake-required/,
      );
    });
    await run('ipc-diagnostics-and-sweep', async () => {
      const ipc = await import('../main/ipc/closureIndexIpc');
      ipc.registerClosureIndexIpc();
      const status = (await testIpcHandler('closure:index-status')(undefined, {
        projectId: a,
      })) as { story: { pending: number }; craft: { pending: number } };
      assert(status.story.pending > 0);
      let release!: () => void;
      const holding = sweep.runWithEmbeddingSweepGate(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      assert.deepEqual(
        await testIpcHandler('closure:rebuild-story-index')(undefined, { projectId: a }),
        { ok: false, error: 'sweep-in-progress' },
      );
      await assert.rejects(
        sweep.runWithEmbeddingSweepGate(async () => {}),
        /sweep-in-progress/,
      );
      release();
      await holding;
    });
    await run('world-summary-exact-tombstone', () => {
      const id = summaries.chapterSummaryEntryId(a, 'episode-one');
      assert(entry(id));
      world.resetWorldState(a);
      assert.equal(entry(id), undefined);
      assert(payloads().some((row) => row.entry_id === id && row.retired === 1));
    });
    await run('delete-overlap-refuses-vector-publication', async () => {
      assert(payloads().some((row) => row.retired));
      assets.updateAsset(a, 'asset-a', { summary: '灯笼最新物理删除重放稿' });
      documentHook = async () => {
        documentHook = undefined;
        assert.equal((await vectors.reconcileVectorPayloads()).unknown, 0);
      };
      await assetWriter.reindexAsset(a, 'asset-a', noRemote);
      assert.equal(entry('asset-a')?.content_hash, null);
      await assetWriter.reindexAsset(a, 'asset-a', noRemote);
      assert(entry('asset-a')?.content_hash);
    });
    await run('exact-delete-and-reconcile', async () => {
      // Partial deletion/restored-address state: the registration and one SQL entry are gone,
      // while exact Lance payloads and other derived rows still exist.
      const ingest = await import('../main/ipc/toolHandlers/materialIngest');
      const orphanText = ['孤儿段落。'.repeat(400), '另一孤儿段落。'.repeat(400)].join('\n\n');
      const orphanId = ingest.materialIdFor('project', 'materials/orphan.txt', a);
      const orphanDerived = path.join(
        projectA,
        'materials',
        ingest.derivedRelPathFor('orphan.txt'),
      );
      mkdirSync(path.dirname(orphanDerived), { recursive: true });
      writeFileSync(path.join(projectA, 'materials', 'orphan.txt'), orphanText);
      writeFileSync(orphanDerived, orphanText);
      const originalMaterial = materials.getMaterialRow(materialId)!;
      materials.upsertMaterialRow({
        ...originalMaterial,
        materialId: orphanId,
        name: '部分删除材料',
        provenance: { ...originalMaterial.provenance, sourcePath: 'materials/orphan.txt' },
        quality: { ...originalMaterial.quality, charCount: orphanText.length },
        chapters: [],
        chunkSpans: [],
        contentHash: `sha256:${vectorDigest(orphanText)}`,
      });
      assert.equal((await materials.reindexMaterial(orphanId, noRemote)).outcome, 'written');
      const orphanPayloads = payloads().filter((row) =>
        (JSON.parse(row.payload_json) as VectorPayload).sourceRefs.some(
          (ref) => ref.domain === 'material' && ref.sourceId === orphanId,
        ),
      );
      assert(orphanPayloads.length > 1);
      const first = orphanPayloads[0]!;
      db.prepare('DELETE FROM closure_entry WHERE project_id=? AND entry_id=?').run(
        a,
        first.entry_id,
      );
      db.prepare('UPDATE closure_vector_payload SET retired=0 WHERE payload_key=?').run(
        first.payload_key,
      );
      const globalOrphanId = `mat:${orphanId}.ch0#c0`;
      db.prepare(
        'INSERT INTO closure_craft_entry(craft_id,craft_type,source_kind,name,body_text) VALUES(?,?,?,?,?)',
      ).run(globalOrphanId, 'prose', 'material_chunk', '派生孤儿', '孤儿行不构成原件或native权限');
      db.prepare('DELETE FROM closure_material WHERE material_id=?').run(orphanId);
      materials.deleteMaterialRows(orphanId);
      assert(
        orphanPayloads.every(
          (row) => payloads().find((live) => live.payload_key === row.payload_key)?.retired === 1,
        ),
      );
      assert.equal(
        db
          .prepare(
            "SELECT 1 FROM closure_entry WHERE project_id=? AND source_kind='material' AND chapter_id LIKE ?",
          )
          .get(a, `${orphanId}.ch%`),
        undefined,
      );
      assert.equal(
        db.prepare('SELECT 1 FROM closure_craft_entry WHERE craft_id=?').get(globalOrphanId),
        undefined,
      );
      assert.equal(materials.getMaterialRow(materialId)?.provenance.description, '保留人工策展');
      assets.deleteAsset(b, 'asset-b');
      await assetWriter.reindexAssetDelete(b, 'asset-b');
      const obsolete = payloads()
        .filter((row) => row.entry_id === 'asset-b')
        .map((row) => row.payload_key);
      assert(obsolete.length > 0);
      const result = await vectors.reconcileVectorPayloads();
      assert.equal(result.unknown, 0);
      assert(!payloads().some((row) => obsolete.includes(row.payload_key)));
      assert(
        !payloads().some((row) =>
          orphanPayloads.some((orphan) => orphan.payload_key === row.payload_key),
        ),
      );
      await chapters.reindexChapter(a, projectA, 'chapter-one', { ...noRemote, force: true });
      const images = await freezePayloads();
      assert(images.length > 0);
      writeFileSync(persisted, JSON.stringify({ a, b, recipe, buildTag, images, materialId }));
    });
    await run('shutdown-disposal-before-resource-seal', async () => {
      let releaseDocument!: () => void, enteredDocument!: () => void;
      const documentEntered = new Promise<void>((resolve) => {
        enteredDocument = resolve;
      });
      documentHook = async () => {
        documentHook = undefined;
        enteredDocument();
        await new Promise<void>((resolve) => {
          releaseDocument = resolve;
        });
      };
      const cancelledDocument = new AbortController();
      const stillPhysical = vectors
        .embedVectorDocument('D4未物理完成的文档', {
          projectId: a,
          generation: 'D4-physical-cancel',
          signal: cancelledDocument.signal,
        })
        .then(
          () => null,
          (error) => error,
        );
      await documentEntered;
      cancelledDocument.abort(new Error('D4 caller cancelled; physical component still pending'));
      vectors.stopVectorIntegrationAdmission();
      let barrierPassed = false;
      const previousDisposals = disposals;
      const closing = vectors.closeVectorIntegration(async () => {
        assert.equal(disposals, previousDisposals + 1);
        await activeResources.runPhysical(
          { requestId: 'barrier-close', resource: 'load', priority: 'foreground' },
          () => {},
        );
        barrierPassed = true;
      });
      await activeResources.runPhysical(
        { requestId: 'D4-unload-observed', resource: 'load', priority: 'foreground' },
        () => {},
      );
      assert.equal(disposals, previousDisposals + 1);
      assert.equal(
        barrierPassed,
        false,
        'signal cancellation cannot pass the physical operation barrier',
      );
      releaseDocument();
      assert((await stillPhysical) instanceof Error);
      await closing;
      assert(barrierPassed);
      assert.equal(vectors.vectorIntegrationAvailable(), false);
      await assert.rejects(
        activeResources.runPhysical(
          { requestId: 'post-close', resource: 'load', priority: 'foreground' },
          () => {},
        ),
      );
      const cleanupResources = createLocalResources();
      let unloadAttempts = 0,
        independentCloseAttempted = false;
      vectors.installVectorIntegration({
        directory,
        selectionRevision: buildTag,
        resources: cleanupResources,
        provider: numericProvider(recipe, 3),
        assertCurrent() {},
        unload: async () => {
          await cleanupResources.runPhysical(
            {
              requestId: `D4-dispose-attempt-${++unloadAttempts}`,
              resource: 'load',
              priority: 'foreground',
            },
            () => {
              if (unloadAttempts === 1) throw new Error('D4 numeric owner disposal failed');
            },
          );
        },
      });
      await assetWriter.reindexAsset(a, 'asset-a', { ...noRemote, force: true });
      const failure = await vectors
        .closeVectorIntegration(async () => {
          await cleanupResources.runPhysical(
            { requestId: 'D4-other-owner-close-failed', resource: 'load', priority: 'foreground' },
            () => {
              independentCloseAttempted = true;
              throw new Error('D4 independent owner close failed');
            },
          );
        })
        .then(
          () => null,
          (error) => error,
        );
      assert(failure instanceof AggregateError && failure.errors.length === 2);
      assert(independentCloseAttempted);
      await cleanupResources.runPhysical(
        {
          requestId: 'D4-unsealed-after-failed-disposal',
          resource: 'load',
          priority: 'foreground',
        },
        () => {},
      );
      await vectors.closeVectorIntegration(async () => {
        await cleanupResources.runPhysical(
          { requestId: 'D4-other-owner-positive-close', resource: 'load', priority: 'foreground' },
          () => {},
        );
      });
      await assert.rejects(
        cleanupResources.runPhysical(
          { requestId: 'D4-sealed-after-positive-close', resource: 'load', priority: 'foreground' },
          () => {},
        ),
      );
    });
    const revision3 = await import('./vectorIntegration.revision3');
    await revision3.runRevision3Cases({
      run: async (name, action) =>
        run(name, async () => {
          await action();
          if (name === 'distill-no-provider-honest-pending-fallback') {
            // Earlier original-project edits deliberately invalidate source proofs. Finish
            // through the genuine writers so the produced summary/pair is current on reopen.
            const restoredChapter = await chapters.reindexChapter(
              a,
              projectA,
              'chapter-one',
              noRemote,
            );
            assert.equal(restoredChapter.outcome, 'written');
            await settings.reindexSettingMd(
              projectA,
              path.join(projectA, 'settings', 'd4-generated-setting.md'),
              noRemote,
            );
            await craft.reindexCraftDoc(
              path.join(path.dirname(craftPath), 'd4-generated-craft.md'),
              'user',
              noRemote,
            );
            assert(
              await vectors.hasCurrentVectorProjection(
                'entry',
                `${a}:d4-generated-setting`,
                vectors.VECTOR_POLICIES.settings,
              ),
            );
            assert(
              await vectors.hasCurrentVectorProjection(
                'craft',
                'd4-generated-craft',
                vectors.VECTOR_POLICIES.craft,
              ),
            );
          }
        }),
      directory,
      projectId: a,
      otherProjectId: b,
      projectPath: projectA,
      materialId,
      recipe,
      numeric,
    });
    const images = await freezePayloads();
    writeFileSync(persisted, JSON.stringify({ a, b, recipe, buildTag, images, materialId }));
  } else {
    const expected = JSON.parse(readFileSync(persisted, 'utf8')) as {
      a: string;
      b: string;
      recipe: typeof recipe;
      buildTag: string;
      images: Awaited<ReturnType<typeof freezePayloads>>;
      materialId: string;
    };
    await vectors.closeVectorIntegration();
    recipe = expected.recipe;
    buildTag = expected.buildTag;
    const reopenResources = createLocalResources();
    vectors.installVectorIntegration({
      directory,
      selectionRevision: buildTag,
      resources: reopenResources,
      assertCurrent() {},
      unload: async () => {
        await reopenResources.runPhysical(
          { requestId: 'reopen-dispose', resource: 'load', priority: 'foreground' },
          () => {},
        );
      },
      provider: numericProvider(recipe, 3),
    });
    a = expected.a;
    b = expected.b;
    materialId = expected.materialId;
    await run('reopen-exact-sql-projection-and-payloads', async () => {
      assert.deepEqual(await freezePayloads(), expected.images);
    });
    await run('reopen-work-scope-and-fts-ann', async () => {
      const found = await storySearch.searchClosure(
        a,
        '灯笼',
        { eligibleEntryIds: ['asset-a'], k: 1 },
        noRemote,
      );
      assert.deepEqual(
        found.map((hit) => hit.entryId),
        ['asset-a'],
      );
      assert(found[0]!.vecDistance !== undefined);
      assert.equal(entry('asset-b'), undefined);
    });
    await run('reopen-craft-original-source-and-best-vector', async () => {
      const found = await craftSearch.searchCraft(
        '灯笼',
        { eligibleCraftIds: ['craft-one'], k: 1 },
        noRemote,
      );
      assert.equal(found[0]?.craftId, 'craft-one');
      assert(found[0]!.vectorKind);
      const settingId = `${a}:d4-generated-setting`,
        craftId = 'd4-generated-craft';
      assert.equal(entry(settingId)?.summary_text, '灯笼entry经真实原生摘要路由生成的新简述');
      assert.equal(
        (
          db
            .prepare('SELECT summary_text FROM closure_craft_entry WHERE craft_id=?')
            .get(craftId) as { summary_text: string }
        ).summary_text,
        '灯笼craft经真实原生摘要路由生成的新简述',
      );
      assert(
        await vectors.hasCurrentVectorProjection(
          'entry',
          settingId,
          vectors.VECTOR_POLICIES.settings,
        ),
      );
      assert(
        await vectors.hasCurrentVectorProjection('craft', craftId, vectors.VECTOR_POLICIES.craft),
      );
      assert(
        (await storySearch.searchClosure(a, '灯笼', { eligibleEntryIds: [settingId] }, noRemote))[0]
          ?.vecDistance !== undefined,
      );
      assert(
        (await craftSearch.searchCraft('灯笼', { eligibleCraftIds: [craftId] }, noRemote))[0]
          ?.vecDistance !== undefined,
      );
    });
    await run('reopen-chapter-occurrence-and-provenance', async () => {
      const found = await storySearch.searchClosure(
        a,
        '灯笼',
        { entryType: 'chapter', allowedChapterIds: ['chapter-one'], k: 3 },
        noRemote,
      );
      assert(found.length > 0);
      assert(
        found.every(
          (hit) =>
            hit.charStart !== undefined &&
            hit.charEnd !== undefined &&
            chapterText.slice(hit.charStart, hit.charEnd) === hit.bodyText,
        ),
      );
    });
    await run('reopen-material-manual-curation-and-span-map', () => {
      const material = materials.getMaterialRow(materialId);
      assert.equal(material?.provenance.description, '保留人工策展');
      assert(material!.chunkSpans.length > 8);
    });
    await run('reopen-all-status-claim-and-native-refusal', async () => {
      assert(
        (await distill.searchClaimSimilarities(card.claim.condensed)).some(
          (hit) => hit.cardId === card.cardId,
        ),
      );
      assert.throws(() => materials.captureGlobalMaterialOwnerReadWitness(undefined));
    });
    await run('reopen-no-resurrection-and-tombstone-replay', async () => {
      assert.equal(entry('race-delete'), undefined);
      assert.equal(entry(summaries.chapterSummaryEntryId(a, 'episode-one')), undefined);
      const result = await vectors.reconcileVectorPayloads();
      assert.equal(result.unknown, 0);
    });
    await run('reopen-positive-close', async () => {
      await vectors.closeVectorIntegration();
      await assert.rejects(
        reopenResources.runPhysical(
          { requestId: 'sealed-check', resource: 'load', priority: 'foreground' },
          () => {},
        ),
      );
    });
  }
  dbModule.closeDb();
  writeFileSync(
    path.join(root, `report-${phase}.json`),
    JSON.stringify({
      passed: true,
      closed: true,
      total: reports.length,
      cases: reports,
      nativeAcceptance,
      runtimeClosureAvailable: false,
    }),
  );
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
