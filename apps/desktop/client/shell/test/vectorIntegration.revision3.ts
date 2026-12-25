import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import {
  craftCardSchema,
  projectDocumentSchema,
  type CraftDistillProgressEvent,
  type CraftMergeReview,
  type CraftTeaching,
  type DeconBudget,
  type Material,
} from '@closure/shared-contracts';
import type { EmbeddingRecipe, EmbeddingResult } from '@closure/pi-runtime-host/model/localEmbedding/types';
import { describeEmbeddingRecipe } from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { getDb } from '@closure/storage-engine/db';
import * as vectors from '../main/db/vectorIntegration';
import { SqliteVecVectorStore } from '@closure/storage-engine/db/sqliteVecVectorStore';
import { type VectorBinding, type VectorPayload } from '@closure/storage-engine/db/vectorStore';
import * as assets from '@closure/storage-engine/db/assetRepository';
import * as assetWriter from '../main/db/closureIndexer';
import * as claims from '../main/db/closureCraftCardRepository';
import * as reviews from '@closure/storage-engine/db/closureCraftMergeReviewRepository';
import { getCraftDistillLedger } from '@closure/storage-engine/db/closureCraftDistillRepository';
import * as craftSearch from '../main/db/closureCraftRetrieval';
import * as materials from '../main/db/materialIndexer';
import * as rebuild from '../main/db/vectorRebuild';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';
import { isSqliteVecAvailable } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  derivedRelPathFor,
  materialIdFor,
  splitParagraphBlocks,
} from '../main/ipc/toolHandlers/materialIngest';
import {
  cancelCraftDistillNativeOperation,
  distillMaterial,
  prepareCraftDistillOperation,
  runCraftDistillBatch,
  searchClaimSimilarities,
  teachingIdFor,
} from '../main/ipc/toolHandlers/craftDistillPipeline';
import { installCraftDistillLlmCoreProduction } from '../main/ipc/toolHandlers/craftDistillLlmCore';
import * as jobs from '../main/decon/deconJob';
import * as deconDb from '@closure/storage-engine/db/closure-decon';
import { sha256DeconContent } from '../main/decon/deconRun';
import { runDeconP6 } from '../main/decon/p6Craft';
import { installDeconLlmCoreProduction } from '@closure/creative-domains/decon/deconLlmCore';
import {
  prepareDeconNativeOperation,
  registerDeconNativeOperation,
} from '../main/decon/deconNativeOperation';
import { testIpcHandler } from './vectorIntegration.electron';

type RunCase = (name: string, action: () => void | Promise<void>) => Promise<void>;
type Address = {
  payload_key: string;
  binding_json: string;
  payload_json: string;
  entry_id: string;
  retired: number;
  owner_hash: string | null;
};
function cardEntrySnapshot(verifiedWitnessId: string) {
  const entries = getDb()
    .prepare('SELECT * FROM closure_craft_entry WHERE source_kind=? ORDER BY craft_id')
    .all(claims.CRAFT_CARD_SOURCE_KIND) as Array<{ craft_id: string }>;
  assert(entries.length > 0, 'the actual card-entry snapshot must not be an empty set');
  assert.equal(claims.getCraftCardRow(verifiedWitnessId)?.card.status, 'verified');
  assert(
    entries.some((row) => row.craft_id === claims.cardCraftId(verifiedWitnessId)),
    'retain the real verified card-entry witness',
  );
  return entries;
}
/** Numeric/text fixtures are components. Source, native-operation, SQLite and Lance implementations remain real. */
export async function runRevision3Cases(input: {
  run: RunCase;
  directory: string;
  projectId: string;
  otherProjectId: string;
  projectPath: string;
  materialId: string;
  recipe: EmbeddingRecipe;
  numeric: (text: string, dimension: number) => number[];
}): Promise<void> {
  const { run, directory, projectId, otherProjectId, projectPath, recipe, numeric } = input;
  const db = getDb();
  const documentProjects: string[] = [];
  let onQuery: (() => void | Promise<void>) | undefined;
  let onDocument: (() => void | Promise<void>) | undefined;
  let queryFails = false,
    providerClosed = false;
  let failNextDocument = false,
    documentFailures = 0,
    queryCalls = 0;
  const installP6Owner = () => {
    const resources = createLocalResources();
    vectors.installVectorIntegration({
      directory,
      selectionRevision: 'numeric-two',
      resources,
      assertCurrent() {},
      provider: {
        descriptor: describeEmbeddingRecipe(recipe),
        async embed(context, inputs): Promise<EmbeddingResult> {
          context.signal?.throwIfAborted();
          assert(inputs.length > 0 && inputs.length <= 8);
          for (const item of inputs) {
            assert(item.kind === 'query' || item.kind === 'document');
            if (item.kind === 'document') {
              assert.equal(typeof item.title, 'string');
              documentProjects.push(context.projectId);
              await onDocument?.();
              if (failNextDocument) {
                failNextDocument = false;
                documentFailures++;
                throw new Error('controlled P6 document unavailable');
              }
            } else {
              queryCalls++;
              await onQuery?.();
              if (queryFails) throw new Error('controlled P6 query unknown');
            }
          }
          context.signal?.throwIfAborted();
          return {
            projectId: context.projectId,
            requestId: context.requestId,
            indexGeneration: context.indexGeneration,
            selectionRevision: context.selectionRevision,
            epoch: 4,
            recipe,
            inputs: inputs.map((item) => ({ kind: item.kind })),
            vectors: inputs.map((item) =>
              numeric((item as { text: string }).text, recipe.dimension),
            ),
            usage: { kind: 'local', providerTokens: 'unknown' },
          };
        },
      },
      unload: async () => {
        await resources.runPhysical(
          { requestId: 'revision3-dispose', resource: 'load', priority: 'foreground' },
          () => {
            providerClosed = true;
          },
        );
      },
    });
  };
  installP6Owner();
  const addresses = () =>
    db.prepare('SELECT * FROM closure_vector_payload ORDER BY payload_key').all() as Address[];
  const exact = async (rows: Address[]) => {
    const images: unknown[] = [];
    for (const row of rows) {
      const binding = JSON.parse(row.binding_json) as VectorBinding,
        store = await SqliteVecVectorStore.open(directory, binding, 'open');
      try {
        images.push([row.payload_key, (await store.get([row.payload_key])).get(row.payload_key)]);
      } finally {
        store.close();
      }
    }
    return images;
  };
  const noRemote = {
    resolveModel: () => {
      throw new Error('P6 must not use old remote embedding admission');
    },
    resolveRerankModel: () => null,
  };
  try {
    await run('derived-payload-loss-existing-writer-repair', async () => {
      const before = JSON.stringify(
        db.prepare('SELECT * FROM closure_entry WHERE entry_id=?').get('asset-a'),
      );
      const row = addresses().find(
        (row) => row.entry_id === 'asset-a' && row.owner_hash !== null && !row.retired,
      );
      assert(row);
      const binding = JSON.parse(row.binding_json) as VectorBinding,
        store = await SqliteVecVectorStore.open(directory, binding, 'open');
      try {
        await store.remove([row.payload_key]);
        assert.equal((await store.get([row.payload_key])).size, 0);
      } finally {
        store.close();
      }
      assert.equal(
        JSON.stringify(db.prepare('SELECT * FROM closure_entry WHERE entry_id=?').get('asset-a')),
        before,
      );
      assert.equal(
        await vectors.hasCurrentVectorProjection(
          'entry',
          'asset-a',
          vectors.VECTOR_POLICIES.assets,
        ),
        false,
      );
      const status = (await testIpcHandler('closure:index-status')(undefined, { projectId })) as {
        story: { pending: number };
      };
      assert(status.story.pending > 0);
      await assetWriter.reindexAsset(projectId, 'asset-a', noRemote);
      assert.equal(
        await vectors.hasCurrentVectorProjection(
          'entry',
          'asset-a',
          vectors.VECTOR_POLICIES.assets,
        ),
        true,
      );
      const restored = await exact([row]);
      assert.equal(
        (restored[0] as [string, { payload: VectorPayload }])[1].payload.entryId,
        'asset-a',
      );
      assert.equal(
        addresses().find((value) => value.payload_key === row.payload_key)?.owner_hash,
        row.owner_hash,
      );
    });
    const other = getProjectById(otherProjectId);
    assert(other?.path);
    const craftPath = path.join(homedir(), '.orison', 'craft-kb', 'craft.md'),
      craftSource = readFileSync(craftPath, 'utf8');
    await run('ipc-project-rebuild-no-cross-scope', async () => {
      assets.upsertAsset({
        projectId: otherProjectId,
        assetId: 'revision3-other',
        assetType: 'image',
        assetName: '原来的星港',
        relativePath: 'assets/other.png',
        summary: '星港旧稿',
      });
      await assetWriter.reindexAsset(otherProjectId, 'revision3-other', noRemote);
      assets.updateAsset(otherProjectId, 'revision3-other', {
        summary: '星港只应在全源宿主扫中补入的新稿',
      });
      writeFileSync(craftPath, craftSource.replace('灯笼照亮', '星港替换'));
      const protectedSql = () =>
        JSON.stringify({
          other: db
            .prepare('SELECT * FROM closure_entry WHERE project_id=? ORDER BY entry_id')
            .all(otherProjectId),
          global: db.prepare('SELECT * FROM closure_craft_entry ORDER BY craft_id').all(),
          materials: db
            .prepare("SELECT * FROM closure_material WHERE scope='global' ORDER BY material_id")
            .all(),
        });
      const protectedRows = addresses().filter((row) => {
        const binding = JSON.parse(row.binding_json) as VectorBinding;
        return binding.work.namespace === 'global' || binding.work.registryId === otherProjectId;
      });
      const beforeSql = protectedSql(),
        beforeRows = JSON.stringify(protectedRows),
        beforePayloads = await exact(
          protectedRows.filter((row) => row.owner_hash !== null && !row.retired),
        );
      const calls = documentProjects.length;
      assert.deepEqual(
        await testIpcHandler('closure:rebuild-story-index')(undefined, { projectId }),
        { ok: false, error: 'operation-failed' },
      );
      const report = rebuild.vectorRebuildDiagnostics();
      assert(report);
      assert.deepEqual(report.registeredWorks, [projectId]);
      assert(
        report.attempted.every(
          (scope) => scope === 'exact-payload-tombstones' || scope.startsWith(`${projectId}/`),
        ),
      );
      assert(
        !report.attempted.some(
          (scope) => scope.startsWith('global/') || scope.startsWith(`${otherProjectId}/`),
        ),
      );
      assert.equal(protectedSql(), beforeSql);
      assert.equal(
        JSON.stringify(
          addresses().filter((row) =>
            protectedRows.some((old) => old.payload_key === row.payload_key),
          ),
        ),
        beforeRows,
      );
      assert.deepEqual(
        await exact(protectedRows.filter((row) => row.owner_hash !== null && !row.retired)),
        beforePayloads,
      );
      assert(documentProjects.slice(calls).every((id) => id === projectId));
      assert.equal(readFileSync(other.path! + '/project.yaml', 'utf8').length > 0, true);
      assert.equal(readFileSync(craftPath, 'utf8'), craftSource.replace('灯笼照亮', '星港替换'));
      writeFileSync(craftPath, craftSource);
    });
    await run('model-sweep-still-rebuilds-closed-work', async () => {
      const report = await rebuild.rebuildRegisteredVectorSources({ force: false });
      assert(report.registeredWorks.includes(otherProjectId));
      assert(report.attempted.includes(`${otherProjectId}/assets`));
      const row = db
        .prepare('SELECT body_text FROM closure_entry WHERE project_id=? AND entry_id=?')
        .get(otherProjectId, 'revision3-other') as { body_text: string };
      assert(row.body_text.includes('只应在全源宿主扫'));
      assert(
        await vectors.hasCurrentVectorProjection(
          'entry',
          'revision3-other',
          vectors.VECTOR_POLICIES.assets,
        ),
      );
    });

    installDeconLlmCoreProduction(); // Its real operation closure is used; no native execution/model admission is claimed.
    const termId = 'term-00000301';
    db.prepare(
      "INSERT INTO closure_craft_term(term_id,category,name,status) VALUES(?,?,?,'active')",
    ).run(termId, 'fubi', 'P6真实入口');
    const base = materials.getMaterialRow(input.materialId);
    assert(base);
    const baseQuote = '灯笼照亮雨巷。';
    const baseTeaching: CraftTeaching = {
      teachingId: teachingIdFor(base.materialId, base.contentHash, baseQuote),
      materialId: base.materialId,
      materialContentHash: base.contentHash,
      author: null,
      quote: baseQuote,
      anchor: {
        chapterIndex: 0,
        charStart: 0,
        charEnd: baseQuote.length,
        paraStart: 0,
        paraEnd: 1,
      },
      rank: 'normal',
      note: null,
      stale: false,
    };
    const target = craftCardSchema.parse({
      cardId: 'card-000000000301',
      category: 'fubi',
      termId,
      title: 'P6甲已有主张',
      claim: { condensed: 'P6甲已有主张', points: [], scenarios: [], counterexamples: [] },
      tags: [],
      teachings: [baseTeaching],
      dispute: false,
      status: 'pending_review',
      rejectReason: null,
      confidence: 0.8,
      createdAt: '2026-10-29T00:00:00.000Z',
      updatedAt: '2026-10-29T00:00:00.000Z',
    });
    await claims.insertCraftCard(target);
    const witness = craftCardSchema.parse({
      ...target,
      cardId: 'card-000000000302',
      title: '已核对快照见证',
      claim: { ...target.claim, condensed: '已核对快照见证' },
    });
    await claims.insertCraftCard(witness);
    assert((await claims.reviewCraftCard(witness.cardId, 'verify')).ok);
    cardEntrySnapshot(witness.cardId);
    let serial = 0;
    const p6 = async (
      texts: string[],
      options: {
        query?: (state: {
          jobId: string;
          derivedFile: string;
          operation: ReturnType<typeof prepareDeconNativeOperation>;
        }) => void | Promise<void>;
        qualified?: () => void;
        nativeOwner?: boolean;
        budget?: DeconBudget;
      } = {},
    ) => {
      const filename = `revision3-p6-${++serial}.txt`,
        relative = `materials/${filename}`;
      const text = [
        'P6原文第一段：灯笼伏笔在这里出现。',
        'P6原文第二段：星港重逢回应前文。',
        'P6原文第三段：角色认出隐藏的线索。',
      ].join('\n\n');
      const blocks = splitParagraphBlocks(text),
        id = materialIdFor('project', relative, projectId),
        derivedFile = path.join(projectPath, 'materials', derivedRelPathFor(filename));
      mkdirSync(path.dirname(derivedFile), { recursive: true });
      writeFileSync(path.join(projectPath, relative), text);
      writeFileSync(derivedFile, text);
      const material: Material = {
        ...base,
        materialId: id,
        name: `P6材料${serial}`,
        contentHash: sha256DeconContent(text),
        provenance: { ...base.provenance, sourcePath: relative },
        quality: { ...base.quality, charCount: text.length },
        chapters: [
          {
            index: 0,
            title: '第一章',
            charStart: 0,
            charEnd: text.length,
            paraStart: 0,
            paraEnd: blocks.length,
            confidence: 'high',
            method: 'regex',
          },
        ],
        chunkSpans: [],
        status: 'ready',
      };
      materials.upsertMaterialRow(material);
      const created = jobs.createDeconJob({
        materialId: id,
        tier: 'fine',
        dimensions: ['fubi'],
        ...(options.budget ? { budget: options.budget } : {}),
      });
      assert(created.ok);
      const jobId = created.job.jobId;
      const started = jobs.startDeconJob(jobId);
      assert(started.ok);
      const expectedIds: string[] = [];
      assert(
        deconDb.upsertDeconProduct({
          jobId,
          pass: 'p4:fubi',
          unit: 'ch:0',
          payload: {
            findings: texts.map((_, i) => {
              const block = blocks[i]!;
              const quote = text.slice(block.start, block.end);
              expectedIds.push(teachingIdFor(id, material.contentHash, quote));
              return {
                insight: `P6发现${i}`,
                elaboration: '依据原文归纳主张',
                evidence: [{ paraRange: { start: i, end: i + 1 }, quote }],
                craftHint: { category: 'fubi', termHint: 'P6真实入口', tags: [] },
              };
            }),
            synthesis: '真实入口资格测试',
          },
          updatedAt: new Date().toISOString(),
        }),
      );
      const operation = prepareDeconNativeOperation(started.job, false);
      const release =
        options.nativeOwner === false ? undefined : registerDeconNativeOperation(jobId, operation);
      let generated = 0;
      onQuery = options.query
        ? async () => {
            onQuery = undefined;
            await options.query!({ jobId, derivedFile, operation });
          }
        : undefined;
      try {
        const deps = {
          ...noRemote,
          onClaimComparisonQualified: options.qualified,
          generateText: async () => {
            const condensed = texts[generated++];
            assert(condensed);
            return {
              text: JSON.stringify({
                category: 'fubi',
                termId,
                condensed,
                points: [],
                scenarios: [],
                counterexamples: [],
                tags: [],
                confidence: 0.8,
              }),
              usage: { totalTokens: 17 },
            };
          },
        };
        const result = await runDeconP6(jobId, deps);
        return {
          result,
          jobId,
          material,
          expectedIds,
          generated,
          replay: () => runDeconP6(jobId, deps),
        };
      } finally {
        onQuery = undefined;
        release?.();
      }
    };
    const cardCount = () =>
      (db.prepare('SELECT COUNT(*) AS n FROM closure_craft_card').get() as { n: number }).n;
    const teachingCount = () => claims.getCraftCardRow(target.cardId)!.card.teachings.length;
    await run('p6-lance-provider-existing-pending-card-match', async () => {
      assert.equal(isSqliteVecAvailable(), false);
      const count = cardCount(),
        before = teachingCount();
      const previousKeys = new Set(addresses().map((row) => row.payload_key));
      const done = await p6(['P6甲已有主张']);
      assert.equal(done.result.status, 'done');
      assert('stats' in done.result);
      assert.equal(done.result.stats.appended, 1);
      assert.equal(done.result.stats.dedupOff, false);
      assert.equal(cardCount(), count);
      assert.equal(teachingCount(), before + 1);
      assert.equal(done.generated, 1);
      assert.deepEqual(
        await craftSearch.searchCraft(
          'P6甲已有主张',
          { eligibleCraftIds: [claims.cardCraftId(target.cardId)] },
          noRemote,
        ),
        [],
      );
      assert(
        (await searchClaimSimilarities('P6甲已有主张')).some((hit) => hit.cardId === target.cardId),
      );
      const abandoned = addresses().filter(
        (row) => !previousKeys.has(row.payload_key) && row.owner_hash === null && row.retired === 1,
      );
      assert(
        abandoned.length > 0,
        'successful append abandons its staged new-card fallback explicitly',
      );
      const stagedImages = await exact(abandoned);
      assert(stagedImages.every((image) => (image as [string, unknown])[1]));
      const published = addresses().filter((row) => row.owner_hash !== null && row.retired === 0),
        publishedImages = await exact(published);
      assert.equal((await vectors.reconcileVectorPayloads()).unknown, 0);
      assert(
        abandoned.every((row) => !addresses().some((live) => live.payload_key === row.payload_key)),
      );
      assert(
        (await exact(abandoned)).every((image) => (image as [string, unknown])[1] === undefined),
      );
      assert.deepEqual(await exact(published), publishedImages);
    });
    await run('p6-rejected-dedup-does-not-create-or-retrieve', async () => {
      assert(
        (await claims.reviewCraftCard(target.cardId, 'reject', { rejectReason: 'P6人审保留' })).ok,
      );
      const count = cardCount(),
        before = teachingCount();
      assert(
        (await searchClaimSimilarities('P6甲已有主张')).some((hit) => hit.cardId === target.cardId),
      );
      const reopened = await p6(['P6甲已有主张']);
      assert.equal(reopened.result.status, 'done');
      assert('stats' in reopened.result);
      assert.equal(reopened.result.stats.appended, 1);
      assert.equal(reopened.result.stats.newCards, 0);
      assert.equal(reopened.result.stats.mergeReviews, 0);
      assert.equal(cardCount(), count);
      assert.equal(teachingCount(), before + 1);
      const current = claims.getCraftCardRow(target.cardId);
      assert(current);
      assert.equal(current.card.status, 'pending_review');
      assert.equal(current.card.rejectReason, null);
      assert(
        current.card.teachings.some((teaching) => teaching.teachingId === reopened.expectedIds[0]),
      );
      assert.deepEqual(
        await craftSearch.searchCraft(
          'P6甲已有主张',
          { eligibleCraftIds: [claims.cardCraftId(target.cardId)] },
          noRemote,
        ),
        [],
      );
      // Original append contract reopens rejected cards for new evidence; exercise the
      // explicit recovery action after a real second rejection, without seeding state.
      assert(
        (
          await claims.reviewCraftCard(target.cardId, 'reject', {
            rejectReason: 'P6重开后人工复核',
          })
        ).ok,
      );
      assert((await claims.reviewCraftCard(target.cardId, 'recover')).ok);
    });
    await run('p6-thresholds-batch-and-idempotent-budget', async () => {
      const done = await p6(['P6乙不同主张', 'P6乙不同主张', 'P6中档待审主张']);
      assert.equal(done.result.status, 'done');
      assert('stats' in done.result);
      assert.equal(done.result.stats.newCards, 1);
      assert.equal(done.result.stats.appended, 1);
      assert.equal(done.result.stats.mergeReviews, 1);
      const job = deconDb.getDeconJob(done.jobId);
      assert.equal(job?.cost.calls, 3);
      const before = cardCount(),
        cost = JSON.stringify(job?.cost);
      const replay = await done.replay();
      assert.equal(replay.status, 'done');
      assert.equal(cardCount(), before);
      assert.equal(JSON.stringify(deconDb.getDeconJob(done.jobId)?.cost), cost);
      const deletedTarget = craftCardSchema.parse({
        ...target,
        cardId: 'card-000000000311',
        claim: { ...target.claim, condensed: 'P6 D4目标删除原主张' },
      });
      await claims.insertCraftCard(deletedTarget);
      const fallback = await p6([deletedTarget.claim.condensed], {
        query: () => {
          onDocument = () => {
            onDocument = undefined;
            claims.deleteCraftCardRow(deletedTarget.cardId);
          };
        },
      });
      assert.equal(fallback.result.status, 'done');
      assert('stats' in fallback.result);
      assert.equal(fallback.result.stats.appendTargetGone, 1);
      assert.equal(fallback.result.stats.newCards, 1);
      assert.equal(fallback.result.stats.appended, 0);
      assert.equal(claims.getCraftCardRow(deletedTarget.cardId), null);
      const fallbackId = db
        .prepare('SELECT card_id FROM closure_craft_card WHERE teachings_json LIKE ?')
        .get(`%${fallback.material.materialId}%`) as { card_id: string };
      assert(fallbackId && fallbackId.card_id !== deletedTarget.cardId);
      assert(
        await vectors.hasCurrentVectorProjection(
          'craft',
          claims.cardCraftId(fallbackId.card_id),
          vectors.VECTOR_POLICIES.claims,
        ),
      );
      await vectors.reconcileVectorPayloads();
      claims.deleteCraftCardRow(fallbackId.card_id);
      await vectors.reconcileVectorPayloads();
      // The query and both coverage passes remain real. Observe their completed boundary,
      // then use the original repository delete before the caller looks up the selected hit.
      for (const mode of ['absent', 'reappeared', 'other-drift'] as const) {
        const windowTarget = craftCardSchema.parse({
          ...deletedTarget,
          cardId: 'card-000000000312',
        });
        await claims.insertCraftCard(windowTarget);
        assert(
          await vectors.hasCurrentVectorProjection(
            'craft',
            claims.cardCraftId(windowTarget.cardId),
            vectors.VECTOR_POLICIES.claims,
          ),
        );
        const reviewsBefore = JSON.stringify(
          reviews.listCraftMergeReviews({ includeResolved: true }),
        );
        const original = claims.getCraftCardRow(target.cardId)!.card.claim;
        let reached = 0,
          expectedCount = cardCount();
        const window = await p6([windowTarget.claim.condensed], {
          qualified: () => {
            reached++;
            assert.equal(db.inTransaction, false);
            claims.deleteCraftCardRow(windowTarget.cardId);
            expectedCount--;
            if (mode !== 'absent')
              onDocument = async () => {
                onDocument = undefined;
                if (mode === 'reappeared') {
                  await claims.insertCraftCard({
                    ...windowTarget,
                    claim: { ...windowTarget.claim, condensed: 'P6 D4目标删除重现且改写' },
                  });
                  expectedCount++;
                } else
                  assert(
                    (
                      await claims.patchCraftCard(target.cardId, {
                        claim: { ...original, condensed: 'P6甲窗口外真实编辑' },
                      })
                    ).ok,
                  );
              };
          },
        });
        assert.equal(reached, 1);
        assert.equal(
          JSON.stringify(reviews.listCraftMergeReviews({ includeResolved: true })),
          reviewsBefore,
        );
        const published = db
          .prepare('SELECT card_id FROM closure_craft_card WHERE teachings_json LIKE ?')
          .all(`%${window.material.materialId}%`) as Array<{ card_id: string }>;
        if (mode === 'absent') {
          assert.equal(window.result.status, 'done');
          assert('stats' in window.result && window.result.stats.newCards === 1);
          assert.equal(published.length, 1);
          assert.equal(cardCount(), expectedCount + 1);
          assert(
            await vectors.hasCurrentVectorProjection(
              'craft',
              claims.cardCraftId(published[0]!.card_id),
              vectors.VECTOR_POLICIES.claims,
            ),
          );
          claims.deleteCraftCardRow(published[0]!.card_id);
        } else {
          assert.equal(window.result.status, 'failed');
          assert.equal(published.length, 0);
          assert.equal(cardCount(), expectedCount);
          assert.notEqual(deconDb.getDeconPassState(window.jobId, 'p6', 'all')?.status, 'done');
          if (mode === 'reappeared') {
            assert.equal(
              claims.getCraftCardRow(windowTarget.cardId)?.card.claim.condensed,
              'P6 D4目标删除重现且改写',
            );
            claims.deleteCraftCardRow(windowTarget.cardId);
          } else assert((await claims.patchCraftCard(target.cardId, { claim: original })).ok);
        }
        await vectors.reconcileVectorPayloads();
      }
    });
    await run('p6-source-drift-during-query-no-publication', async () => {
      const before = cardCount(),
        teachings = teachingCount();
      const drift = await p6(['P6甲已有主张'], {
        query: ({ derivedFile }) => {
          writeFileSync(derivedFile, readFileSync(derivedFile, 'utf8') + '\n\n源已改变');
        },
      });
      assert(drift.result.status === 'stale' || drift.result.status === 'failed');
      assert.equal(cardCount(), before);
      assert.equal(teachingCount(), teachings);
      assert.notEqual(deconDb.getDeconPassState(drift.jobId, 'p6', 'all')?.status, 'done');
    });
    await run('p6-budget-cap-before-new-vector-effects', async () => {
      const before = cardCount(),
        documents = documentProjects.length;
      const capped = await p6(['P6甲已有主张'], { budget: { totalTokens: 1, perPass: {} } });
      assert.equal(capped.result.status, 'capped');
      assert.equal(capped.generated, 0);
      assert.equal(cardCount(), before);
      assert.equal(documentProjects.length, documents);
    });
    await run('p6-cancel-during-query-no-publication', async () => {
      const before = cardCount(),
        teachings = teachingCount();
      const cancelled = await p6(['P6甲已有主张'], {
        query: ({ jobId }) => {
          jobs.transitionDeconJob(jobId, 'cancel');
        },
      });
      assert.equal(cancelled.result.status, 'cancelled');
      assert.equal(cardCount(), before);
      assert.equal(teachingCount(), teachings);
      assert.notEqual(deconDb.getDeconPassState(cancelled.jobId, 'p6', 'all')?.status, 'done');
    });
    await run('p6-unknown-query-does-not-become-new-card', async () => {
      const before = cardCount();
      queryFails = true;
      const unknown = await p6(['P6甲已有主张']);
      queryFails = false;
      assert.equal(unknown.result.status, 'failed');
      assert.equal(cardCount(), before);
      assert(
        await vectors.hasCurrentVectorProjection(
          'craft',
          claims.cardCraftId(target.cardId),
          vectors.VECTOR_POLICIES.claims,
        ),
      );
      const publication = () =>
        JSON.stringify({
          cards: db.prepare('SELECT * FROM closure_craft_card ORDER BY card_id').all(),
          reviews: db.prepare('SELECT * FROM closure_craft_merge_review ORDER BY review_id').all(),
          entries: cardEntrySnapshot(witness.cardId),
        });
      const beforeDocumentFailure = publication(),
        documentsBefore = documentProjects.length,
        failuresBefore = documentFailures,
        queriesBefore = queryCalls;
      failNextDocument = true;
      const failedDocument = await p6(['P6甲已有主张']);
      assert.equal(failedDocument.result.status, 'failed');
      assert.equal(publication(), beforeDocumentFailure);
      assert.equal(documentFailures, failuresBefore + 1);
      assert.equal(documentProjects.length, documentsBefore + 1);
      assert.equal(queryCalls, queriesBefore);
      assert.equal(failNextDocument, false);
      assert.notEqual(deconDb.getDeconPassState(failedDocument.jobId, 'p6', 'all')?.status, 'done');
      assert(
        (await searchClaimSimilarities('P6甲已有主张')).some((hit) => hit.cardId === target.cardId),
        'query remains usable after the one-shot document error',
      );
      const recovered = await p6(['P6甲已有主张']);
      assert.equal(recovered.result.status, 'done');
      assert('stats' in recovered.result);
      assert.equal(recovered.result.stats.newCards, 0);
      assert.equal(recovered.result.stats.appended, 1);
      const finalBefore = publication(),
        initialDocuments = documentProjects.length,
        initialQueries = queryCalls;
      const finalFailure = await p6(['P6甲已有主张'], {
        query: () => {
          failNextDocument = true;
        },
      });
      assert.equal(finalFailure.result.status, 'failed');
      assert.equal(publication(), finalBefore);
      assert(
        documentProjects.length >= initialDocuments + 2,
        'initial comparison document succeeded before final staging failed',
      );
      assert(queryCalls > initialQueries);
      assert.equal(failNextDocument, false);
      assert.notEqual(deconDb.getDeconPassState(finalFailure.jobId, 'p6', 'all')?.status, 'done');
      const finalRecovery = await p6(['P6甲已有主张']);
      assert.equal(finalRecovery.result.status, 'done');
      assert(
        'stats' in finalRecovery.result &&
          finalRecovery.result.stats.newCards === 0 &&
          finalRecovery.result.stats.appended === 1,
      );
      const teachingBaseline = teachingCount(),
        cardsBaseline = cardCount(),
        reviewsBaseline = JSON.stringify(reviews.listCraftMergeReviews({ includeResolved: true }));
      const originalClaim = claims.getCraftCardRow(target.cardId)!.card.claim;
      const claimDrift = await p6(['P6甲已有主张'], {
        query: () => {
          onDocument = async () => {
            onDocument = undefined;
            assert(
              (
                await claims.patchCraftCard(target.cardId, {
                  claim: { ...originalClaim, condensed: 'P6甲已被原编辑者改写' },
                })
              ).ok,
            );
          };
        },
      });
      assert.equal(claimDrift.result.status, 'failed');
      assert.equal(teachingCount(), teachingBaseline);
      assert.equal(cardCount(), cardsBaseline);
      assert.equal(
        JSON.stringify(reviews.listCraftMergeReviews({ includeResolved: true })),
        reviewsBaseline,
      );
      assert.equal(
        claims.getCraftCardRow(target.cardId)?.card.claim.condensed,
        'P6甲已被原编辑者改写',
      );
      assert.notEqual(deconDb.getDeconPassState(claimDrift.jobId, 'p6', 'all')?.status, 'done');
      assert((await claims.patchCraftCard(target.cardId, { claim: originalClaim })).ok);
      await vectors.reconcileVectorPayloads();
      assert(!addresses().some((row) => row.owner_hash === null && !row.retired));
    });
    await run('p6-native-cancel-unknown-no-publication', async () => {
      const before = cardCount(),
        teachings = teachingCount();
      const cancelled = await p6(['P6甲已有主张'], {
        query: async ({ jobId, operation }) => {
          await assert.rejects(operation.cancel('controlled-native-owner-absence'));
          assert.equal(deconDb.getDeconJob(jobId)?.status, 'running');
        },
      });
      assert.equal(cancelled.result.status, 'failed');
      assert.equal(cardCount(), before);
      assert.equal(teachingCount(), teachings);
    });
    await run('p6-native-owner-absent-refuses', async () => {
      const before = cardCount();
      const absent = await p6(['P6甲已有主张'], { nativeOwner: false });
      assert.equal(absent.result.status, 'failed');
      assert.equal(absent.generated, 0);
      assert.equal(cardCount(), before);
    });
    await run('p6-no-provider-fallback-stays-pending', async () => {
      await vectors.reconcileVectorPayloads();
      await vectors.closeVectorIntegration();
      assert(providerClosed);
      const done = await p6(['P6乙不同主张']);
      assert.equal(done.result.status, 'done');
      assert('stats' in done.result);
      assert.equal(done.result.stats.dedupOff, true);
      assert.equal(done.result.stats.newCards, 1);
      const rows = db
        .prepare('SELECT card_id,claim_model FROM closure_craft_card WHERE teachings_json LIKE ?')
        .all(`%${done.material.materialId}%`) as Array<{
        card_id: string;
        claim_model: string | null;
      }>;
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.claim_model, null);
      assert.equal(
        db
          .prepare('SELECT 1 FROM closure_craft_entry WHERE craft_id=?')
          .get(claims.cardCraftId(rows[0]!.card_id)),
        undefined,
      );
      assert(
        !addresses().some(
          (row) => row.entry_id === claims.cardCraftId(rows[0]!.card_id) && row.owner_hash !== null,
        ),
      );
      const nativeSources = await import('../main/runtime/nativeChapterSourceReceipt');
      const local = await import('../main/sync');
      const project = projectDocumentSchema.parse(
        nativeSources.readNativeChapterProjectDocumentWithSha(projectPath).doc,
      );
      const oldProof = db
        .prepare(
          'SELECT source_proof_json,content_hash,model,dim FROM closure_entry WHERE entry_id=?',
        )
        .get('asset-a') as {
        source_proof_json: string;
        content_hash: string;
        model: string;
        dim: number;
      };
      const denseBefore = JSON.stringify(addresses().filter((row) => row.entry_id === 'asset-a'));
      local.saveProject(projectPath, {
        ...project,
        meta: { ...project.meta, name: project.meta.name + ' D4原件修订' },
      });
      assert.deepEqual(await vectors.qualifyWriterEntries('entry', ['asset-a']), []);
      await assetWriter.reindexAsset(projectId, 'asset-a', noRemote);
      const freshProof = db
        .prepare(
          'SELECT source_proof_json,content_hash,model,dim FROM closure_entry WHERE entry_id=?',
        )
        .get('asset-a') as typeof oldProof;
      assert.notEqual(freshProof.source_proof_json, oldProof.source_proof_json);
      assert.deepEqual({ ...freshProof, source_proof_json: oldProof.source_proof_json }, oldProof);
      assert.deepEqual(await vectors.qualifyWriterEntries('entry', ['asset-a']), ['asset-a']);
      assert.equal(
        JSON.stringify(addresses().filter((row) => row.entry_id === 'asset-a')),
        denseBefore,
      );
      assert.equal(
        await vectors.hasCurrentVectorProjection(
          'entry',
          'asset-a',
          vectors.VECTOR_POLICIES.assets,
        ),
        false,
      );
      const startup = await import('../main/db/embeddingIndexReconcile');
      await startup.reconcileEmbeddingIndexOnStartup();
      assert.deepEqual(await vectors.qualifyWriterEntries('entry', ['asset-a']), ['asset-a']);
      assert.equal(materials.currentGlobalMaterialOwnerBinding(), undefined);
      assert.equal(
        db
          .prepare(
            "SELECT 1 FROM closure_craft_entry WHERE source_kind='material_chunk' AND source_proof_json IS NOT NULL",
          )
          .get(),
        undefined,
      );
      installP6Owner();
      await assetWriter.reindexAsset(projectId, 'asset-a', noRemote);
      assert(
        await vectors.hasCurrentVectorProjection(
          'entry',
          'asset-a',
          vectors.VECTOR_POLICIES.assets,
        ),
      );
      const publication = () =>
        JSON.stringify({
          cards: db.prepare('SELECT * FROM closure_craft_card ORDER BY card_id').all(),
          reviews: db.prepare('SELECT * FROM closure_craft_merge_review ORDER BY review_id').all(),
          entries: cardEntrySnapshot(witness.cardId),
        });
      const before = publication();
      const blocked = await p6(['P6乙不同主张']);
      assert.equal(blocked.result.status, 'failed');
      assert.equal(publication(), before);
      assert.notEqual(deconDb.getDeconPassState(blocked.jobId, 'p6', 'all')?.status, 'done');
      await assert.rejects(
        searchClaimSimilarities('P6乙不同主张'),
        /current-claim-payload-or-recipe-unavailable/,
      );
      assert(
        await vectors.hasCurrentVectorProjection(
          'craft',
          claims.cardCraftId(target.cardId),
          vectors.VECTOR_POLICIES.claims,
        ),
        'mixed ready and pending originals',
      );
      await claims.reindexAllCards();
      assert(
        await vectors.hasCurrentVectorProjection(
          'craft',
          claims.cardCraftId(rows[0]!.card_id),
          vectors.VECTOR_POLICIES.claims,
        ),
      );
      assert(
        (await searchClaimSimilarities('P6乙不同主张')).some(
          (hit) => hit.cardId === rows[0]!.card_id,
        ),
      );
      const recovered = await p6(['P6乙不同主张']);
      assert.equal(recovered.result.status, 'done');
      assert('stats' in recovered.result);
      assert.equal(recovered.result.stats.newCards, 0);
      assert.equal(recovered.result.stats.appended, 1);
      await vectors.closeVectorIntegration();
    });
    await runDistillConsumerCases({
      run,
      directory,
      projectId,
      projectPath,
      base,
      baseTeaching,
      recipe,
      numeric,
      verifiedWitnessId: witness.cardId,
    });
  } finally {
    if (vectors.vectorIntegrationAvailable()) await vectors.closeVectorIntegration();
  }
}

/** Actual batch/distill and repository consumers; only generation and numeric provider are injected. */
async function runDistillConsumerCases(input: {
  run: RunCase;
  directory: string;
  projectId: string;
  projectPath: string;
  base: Material;
  baseTeaching: CraftTeaching;
  recipe: EmbeddingRecipe;
  numeric: (text: string, dimension: number) => number[];
  verifiedWitnessId: string;
}): Promise<void> {
  const {
    run,
    directory,
    projectId,
    projectPath,
    base,
    baseTeaching,
    recipe,
    numeric,
    verifiedWitnessId,
  } = input;
  const db = getDb();
  let queryHook: (() => void | Promise<void>) | undefined,
    rejectQuery = false;
  let documentCalls = 0,
    queryCalls = 0;
  let documentHook: (() => void | Promise<void>) | undefined;
  let failFinalDocument = false;
  const installOwner = () => {
    const resources = createLocalResources();
    const owner: vectors.VectorIntegrationOwner = {
      directory,
      selectionRevision: 'consumer01',
      resources,
      assertCurrent() {},
      provider: {
        descriptor: describeEmbeddingRecipe(recipe),
        async embed(context, inputs): Promise<EmbeddingResult> {
          assert.equal(
            db.inTransaction,
            false,
            'provider awaits stay outside synchronous SQLite transactions',
          );
          context.signal?.throwIfAborted();
          assert(inputs.length > 0 && inputs.length <= 8);
          for (const item of inputs) {
            if (item.kind === 'document') {
              assert.equal(typeof item.title, 'string');
              assert.equal(typeof item.text, 'string');
              documentCalls++;
              await documentHook?.();
              if (failFinalDocument) {
                failFinalDocument = false;
                throw new Error('consumer01/final-document-rejected');
              }
            } else {
              assert.equal(item.kind, 'query');
              queryCalls++;
              await queryHook?.();
              if (rejectQuery) throw new Error('consumer01/query-rejected');
            }
          }
          return {
            projectId: context.projectId,
            requestId: context.requestId,
            indexGeneration: context.indexGeneration,
            selectionRevision: context.selectionRevision,
            epoch: 8,
            recipe,
            inputs: inputs.map((item) => ({ kind: item.kind })),
            vectors: inputs.map((item) => {
              assert(item.kind === 'query' || item.kind === 'document');
              return numeric(item.text, recipe.dimension);
            }),
            usage: { kind: 'local', providerTokens: 'unknown' },
          };
        },
      },
      unload: async () => {
        await resources.runPhysical(
          { requestId: 'consumer01-dispose', resource: 'load', priority: 'foreground' },
          () => {},
        );
      },
    };
    vectors.installVectorIntegration(owner);
    return owner;
  };
  let owner = installOwner();
  installCraftDistillLlmCoreProduction();
  const termId = 'term-00000401';
  db.prepare(
    "INSERT INTO closure_craft_term(term_id,category,name,status) VALUES(?,?,?,'active')",
  ).run(termId, 'fubi', '蒸馏真实入口');
  const target = craftCardSchema.parse({
    cardId: 'card-000000000401',
    category: 'fubi',
    termId,
    title: '蒸馏甲已有主张',
    claim: { condensed: '蒸馏甲已有主张', points: [], scenarios: [], counterexamples: [] },
    tags: [],
    teachings: [baseTeaching],
    dispute: false,
    status: 'pending_review',
    rejectReason: null,
    confidence: 0.8,
    createdAt: '2026-10-29T00:00:00.000Z',
    updatedAt: '2026-10-29T00:00:00.000Z',
  });
  await claims.insertCraftCard(target);
  let serial = 0;
  const publication = () =>
    JSON.stringify({
      cards: db.prepare('SELECT * FROM closure_craft_card ORDER BY card_id').all(),
      reviews: db.prepare('SELECT * FROM closure_craft_merge_review ORDER BY review_id').all(),
      entries: cardEntrySnapshot(verifiedWitnessId),
    });
  const materialFixture = () => {
    const filename = `consumer01-${++serial}.txt`,
      relative = `materials/${filename}`;
    const text = `蒸馏材料${serial}的原文依据：灯笼先出现，后段再回应。\n\n第二段保留原文位置。`;
    const blocks = splitParagraphBlocks(text),
      block = blocks[0]!,
      quote = text.slice(block.start, block.end);
    const materialId = materialIdFor('project', relative, projectId),
      derivedFile = path.join(projectPath, 'materials', derivedRelPathFor(filename));
    mkdirSync(path.dirname(derivedFile), { recursive: true });
    writeFileSync(path.join(projectPath, relative), text);
    writeFileSync(derivedFile, text);
    const material: Material = {
      ...base,
      materialId,
      name: `真实蒸馏材料${serial}`,
      contentHash: sha256DeconContent(text),
      provenance: { ...base.provenance, sourcePath: relative },
      quality: { ...base.quality, charCount: text.length },
      chapters: [],
      chunkSpans: [],
      status: 'ready',
    };
    materials.upsertMaterialRow(material);
    const teaching: CraftTeaching = {
      teachingId: teachingIdFor(materialId, material.contentHash, quote),
      materialId,
      materialContentHash: material.contentHash,
      author: null,
      quote,
      anchor: {
        chapterIndex: 0,
        charStart: block.start,
        charEnd: block.end,
        paraStart: 0,
        paraEnd: 1,
      },
      rank: 'normal',
      note: null,
      stale: false,
    };
    const operation = prepareCraftDistillOperation(materialId, false);
    return { material, derivedFile, text, blocks, quote, teaching, operation };
  };
  type Fixture = ReturnType<typeof materialFixture>;
  const distill = async (
    options: {
      query?: (fixture: Fixture) => void | Promise<void>;
      before?: (fixture: Fixture) => void | Promise<void>;
      qualified?: () => void;
      rejectQuery?: boolean;
      condensed?: string;
      condensedList?: string[];
    } = {},
  ) => {
    const fixture = materialFixture(),
      events: CraftDistillProgressEvent[] = [];
    let generated = 0;
    const deps = {
      onClaimComparisonQualified: options.qualified,
      operationForMaterial: (id: string) =>
        id === fixture.material.materialId ? fixture.operation : undefined,
      notify: (event: CraftDistillProgressEvent) => {
        events.push(event);
      },
      generateText: async (
        call: Parameters<
          NonNullable<
            import('../main/ipc/toolHandlers/craftDistillPipeline').CraftDistillDeps['generateText']
          >
        >[0],
      ) => {
        generated++;
        if (call.requestKey?.startsWith('extract:'))
          return {
            text: JSON.stringify(
              (options.condensedList ?? [options.condensed ?? target.claim.condensed]).map(
                (condensed, i) => {
                  const block = fixture.blocks[i]!;
                  return {
                    condensed,
                    points: [],
                    scenarios: [],
                    counterexamples: [],
                    tags: [],
                    quote: fixture.text.slice(block.start, block.end),
                    paraRange: { start: i, end: i + 1 },
                  };
                },
              ),
            ),
          };
        if (call.requestKey?.startsWith('categorize:'))
          return { text: JSON.stringify({ category: 'fubi', termId, confidence: 0.8 }) };
        assert.equal(call.slot, 'review-judge');
        return { text: JSON.stringify({ dispute: false, reason: '显式文本判定组件' }) };
      },
    };
    await options.before?.(fixture);
    const before = publication(),
      documentsBefore = documentCalls,
      queriesBefore = queryCalls;
    queryHook = options.query
      ? async () => {
          queryHook = undefined;
          await options.query!(fixture);
        }
      : undefined;
    rejectQuery = options.rejectQuery === true;
    try {
      const results = await runCraftDistillBatch([fixture.material.materialId], deps);
      assert.equal(results.length, 1);
      return {
        fixture,
        result: results[0]!,
        events,
        before,
        documents: documentCalls - documentsBefore,
        queries: queryCalls - queriesBefore,
        generated,
        replay: () => distillMaterial(fixture.material.materialId, deps),
      };
    } finally {
      queryHook = undefined;
      rejectQuery = false;
      owner.selectionRevision = 'consumer01';
    }
  };
  const failedWithoutPublication = (done: Awaited<ReturnType<typeof distill>>) => {
    assert.equal(done.result.ok, false);
    if (!done.result.ok) assert.equal(done.result.reason, 'failed');
    assert.equal(publication(), done.before);
    assert.equal(getCraftDistillLedger(done.fixture.material.materialId)?.status, 'failed');
    assert(done.events.some((event) => event.status === 'failed'));
    assert(!done.events.some((event) => event.status === 'done'));
    assert(done.documents > 0, 'document component remains usable before the rejected read');
  };
  let matched: Awaited<ReturnType<typeof distill>> | undefined,
    rejected: Awaited<ReturnType<typeof distill>> | undefined;
  try {
    await run('distill-current-all-status-match-and-replay', async () => {
      const count = (
        db.prepare('SELECT COUNT(*) AS n FROM closure_craft_card').get() as { n: number }
      ).n;
      matched = await distill();
      assert(matched.result.ok && matched.result.outcome === 'done');
      assert.equal(matched.result.ledger.stats.mergedAuto, 1);
      assert.equal(matched.result.ledger.stats.newCards, 0);
      assert.equal(matched.result.ledger.error, null);
      assert(matched.queries > 0);
      assert.equal(
        (db.prepare('SELECT COUNT(*) AS n FROM closure_craft_card').get() as { n: number }).n,
        count,
      );
      assert(
        claims
          .getCraftCardRow(target.cardId)!
          .card.teachings.some(
            (teaching) => teaching.teachingId === matched!.fixture.teaching.teachingId,
          ),
      );
      const before = publication();
      assert.deepEqual(await matched.replay(), {
        ok: false,
        reason: 'hash-unchanged',
        message: '已蒸馏且原件与派生均未变更',
      });
      assert.equal(publication(), before);
      assert.deepEqual(
        await craftSearch.searchCraft(
          target.claim.condensed,
          { eligibleCraftIds: [claims.cardCraftId(target.cardId)] },
          { resolveRerankModel: () => null },
        ),
        [],
      );
      for (const mode of ['absent', 'reappeared', 'other-drift'] as const) {
        const windowTarget = craftCardSchema.parse({
          ...target,
          cardId: 'card-000000000412',
          claim: { ...target.claim, condensed: '蒸馏 D4目标删除窗口原主张' },
        });
        await claims.insertCraftCard(windowTarget);
        assert(
          await vectors.hasCurrentVectorProjection(
            'craft',
            claims.cardCraftId(windowTarget.cardId),
            vectors.VECTOR_POLICIES.claims,
          ),
        );
        const original = claims.getCraftCardRow(target.cardId)!.card.claim;
        const reviewsBefore = JSON.stringify(
          reviews.listCraftMergeReviews({ includeResolved: true }),
        );
        let reached = 0;
        const window = await distill({
          condensed: windowTarget.claim.condensed,
          qualified: () => {
            reached++;
            assert.equal(db.inTransaction, false);
            claims.deleteCraftCardRow(windowTarget.cardId);
            if (mode !== 'absent')
              documentHook = async () => {
                documentHook = undefined;
                if (mode === 'reappeared')
                  await claims.insertCraftCard({
                    ...windowTarget,
                    claim: { ...windowTarget.claim, condensed: '蒸馏 D4目标删除重现且改写' },
                  });
                else
                  assert(
                    (
                      await claims.patchCraftCard(target.cardId, {
                        claim: { ...original, condensed: '蒸馏甲窗口外真实编辑' },
                      })
                    ).ok,
                  );
              };
          },
        });
        assert.equal(reached, 1);
        assert.equal(
          JSON.stringify(reviews.listCraftMergeReviews({ includeResolved: true })),
          reviewsBefore,
        );
        const published = db
          .prepare('SELECT card_id FROM closure_craft_card WHERE teachings_json LIKE ?')
          .all(`%${window.fixture.material.materialId}%`) as Array<{ card_id: string }>;
        if (mode === 'absent') {
          assert(window.result.ok && window.result.outcome === 'done');
          assert.equal(window.result.ledger.stats.newCards, 1);
          assert.equal(published.length, 1);
          assert(
            await vectors.hasCurrentVectorProjection(
              'craft',
              claims.cardCraftId(published[0]!.card_id),
              vectors.VECTOR_POLICIES.claims,
            ),
          );
          claims.deleteCraftCardRow(published[0]!.card_id);
        } else {
          assert(!window.result.ok && window.result.reason === 'failed');
          assert.equal(published.length, 0);
          assert.equal(getCraftDistillLedger(window.fixture.material.materialId)?.status, 'failed');
          assert(!window.events.some((event) => event.status === 'done'));
          if (mode === 'reappeared') {
            assert.equal(
              claims.getCraftCardRow(windowTarget.cardId)?.card.claim.condensed,
              '蒸馏 D4目标删除重现且改写',
            );
            claims.deleteCraftCardRow(windowTarget.cardId);
          } else assert((await claims.patchCraftCard(target.cardId, { claim: original })).ok);
        }
        await vectors.reconcileVectorPayloads();
      }
    });
    await run('distill-missing-all-status-lance-payload-refuses', async () => {
      assert(
        (
          await claims.reviewCraftCard(target.cardId, 'reject', {
            rejectReason: '保留全状态去重对象',
          })
        ).ok,
      );
      const row = db
        .prepare(
          "SELECT * FROM closure_vector_payload WHERE entry_id=? AND owner_kind='claim' AND retired=0 AND owner_hash IS NOT NULL",
        )
        .get(claims.cardCraftId(target.cardId)) as Address;
      assert(row);
      const store = await SqliteVecVectorStore.open(
        directory,
        JSON.parse(row.binding_json) as VectorBinding,
        'open',
      );
      const record = (await store.get([row.payload_key])).get(row.payload_key);
      assert(record);
      try {
        await store.remove([row.payload_key]);
        assert.equal((await store.get([row.payload_key])).size, 0);
        const done = await distill();
        failedWithoutPublication(done);
        assert.equal(done.queries, 0);
        assert(
          !done.result.ok &&
            done.result.message?.includes('current-claim-payload-or-recipe-unavailable'),
        );
      } finally {
        await store.put([record]);
        store.close();
      }
      assert(
        await vectors.hasCurrentVectorProjection(
          'craft',
          claims.cardCraftId(target.cardId),
          vectors.VECTOR_POLICIES.claims,
        ),
      );
      assert((await claims.reviewCraftCard(target.cardId, 'recover')).ok);
    });
    await run('distill-query-rejection-does-not-create-card', async () => {
      rejected = await distill({ rejectQuery: true });
      failedWithoutPublication(rejected);
      assert(rejected.queries > 0);
      assert(!rejected.result.ok && rejected.result.message?.includes('consumer01/query-rejected'));
      const finalFailure = await distill({
        condensed: '蒸馏D4全新主张',
        query: () => {
          failFinalDocument = true;
        },
      });
      failedWithoutPublication(finalFailure);
      assert(finalFailure.queries > 0);
      assert(finalFailure.documents >= 2);
      assert(
        !finalFailure.result.ok &&
          finalFailure.result.message?.includes('current-provider-staging-failed'),
      );
      const finalRecovery = await distill({ condensed: '蒸馏D4全新主张' });
      assert(finalRecovery.result.ok && finalRecovery.result.outcome === 'done');
      assert.equal(finalRecovery.result.ledger.stats.newCards, 1);
      // A second claim needs final staging after both comparisons/query reads succeeded.
      // Its document await legitimately edits the first matched original through its real writer.
      const originalClaim = claims.getCraftCardRow(target.cardId)!.card.claim;
      let expectedAfterEdit = '',
        documentsAtComparison = 0;
      const drift = await distill({
        condensedList: [target.claim.condensed, '蒸馏D4另一全新主张'],
        query: () => {
          documentsAtComparison = documentCalls;
          documentHook = async () => {
            if (documentCalls !== documentsAtComparison + 2) return;
            documentHook = undefined;
            assert(
              (
                await claims.patchCraftCard(target.cardId, {
                  claim: { ...originalClaim, condensed: '蒸馏甲编辑后主张' },
                })
              ).ok,
            );
            expectedAfterEdit = publication();
          };
        },
      });
      documentHook = undefined;
      assert(expectedAfterEdit);
      assert.equal(drift.result.ok, false);
      assert.equal(publication(), expectedAfterEdit);
      assert.equal(getCraftDistillLedger(drift.fixture.material.materialId)?.status, 'failed');
      assert(!drift.events.some((event) => event.status === 'done'));
      assert(drift.queries >= 2 && drift.documents >= 3);
      assert((await claims.patchCraftCard(target.cardId, { claim: originalClaim })).ok);
      await vectors.reconcileVectorPayloads();
    });
    await run('distill-source-drift-at-query-no-publication', async () => {
      const done = await distill({
        query: ({ derivedFile }) => {
          writeFileSync(derivedFile, readFileSync(derivedFile, 'utf8') + '\n\n原件派生已变更');
        },
      });
      failedWithoutPublication(done);
      assert(done.queries > 0);
    });
    await run('distill-native-cancel-at-query-no-publication', async () => {
      const done = await distill({
        query: async ({ material, operation }) => {
          try {
            await cancelCraftDistillNativeOperation(material.materialId);
          } catch {
            /* Missing native owner is an honest cancellation refusal. */
          }
          assert.throws(() => operation.assertCurrent(), /pipeline-cancelled/);
        },
      });
      failedWithoutPublication(done);
      assert(done.queries > 0);
    });
    await run('distill-provider-incarnation-at-query-no-publication', async () => {
      const done = await distill({
        query: () => {
          owner.selectionRevision = 'consumer01-replaced';
        },
      });
      failedWithoutPublication(done);
      assert(done.queries > 0);
      assert(!done.result.ok && done.result.message?.includes('descriptor-changed'));
    });
    await run('craft-merge-wrapper-atomic-actions-and-idempotence', async () => {
      assert(matched && rejected);
      const wrapperCard = craftCardSchema.parse({
        ...target,
        cardId: 'card-000000000402',
        teachings: [baseTeaching],
      });
      await claims.insertCraftCard(wrapperCard);
      const teaching = matched.fixture.teaching,
        otherTeaching = rejected.fixture.teaching;
      const makeReview = (reviewId: string): CraftMergeReview => ({
        reviewId,
        existingCardId: wrapperCard.cardId,
        similarity: 0.9,
        resolution: null,
        createdAt: '2026-10-29T00:00:00.000Z',
        newClaim: {
          claim: target.claim,
          quote: teaching.quote,
          anchor: teaching.anchor,
          materialId: teaching.materialId,
          materialContentHash: teaching.materialContentHash,
          author: null,
          category: 'fubi',
          termId,
          tags: [],
          confidence: 0.8,
        },
      });
      const resolution = (action: 'merge' | 'independent' | 'dismiss') => ({
        action,
        resolvedAt: '2026-10-29T00:00:00.000Z',
        note: null,
      });
      reviews.insertCraftMergeReview(makeReview('mrev-000000000401'));
      assert(
        (
          await claims.runCraftMergeResolveTransaction(
            { kind: 'merge', cardId: wrapperCard.cardId, teaching },
            'mrev-000000000401',
            resolution('merge'),
          )
        ).ok,
      );
      assert.equal(claims.getCraftCardRow(wrapperCard.cardId)!.card.teachings.length, 2);
      assert.equal(reviews.getCraftMergeReview('mrev-000000000401')?.resolution?.action, 'merge');
      const beforeReplay = JSON.stringify(claims.getCraftCardRow(wrapperCard.cardId));
      assert.deepEqual(
        await claims.runCraftMergeResolveTransaction(
          { kind: 'merge', cardId: wrapperCard.cardId, teaching: otherTeaching },
          'mrev-000000000401',
          resolution('merge'),
        ),
        { ok: false, error: 'invalid-state' },
      );
      assert.equal(
        JSON.stringify(claims.getCraftCardRow(wrapperCard.cardId)),
        beforeReplay,
        'failed resolution rolls back a distinct teaching append',
      );
      reviews.insertCraftMergeReview(makeReview('mrev-000000000402'));
      assert(
        (
          await claims.runCraftMergeResolveTransaction(
            { kind: 'merge', cardId: wrapperCard.cardId, teaching },
            'mrev-000000000402',
            resolution('merge'),
          )
        ).ok,
      );
      assert.equal(
        claims.getCraftCardRow(wrapperCard.cardId)!.card.teachings.length,
        2,
        'same teaching remains idempotent across reviews',
      );
      const independent = craftCardSchema.parse({
        ...target,
        cardId: 'card-000000000403',
        claim: { ...target.claim, condensed: '蒸馏乙独立主张' },
        teachings: [otherTeaching],
      });
      reviews.insertCraftMergeReview(makeReview('mrev-000000000403'));
      assert(
        (
          await claims.runCraftMergeResolveTransaction(
            { kind: 'independent', card: independent },
            'mrev-000000000403',
            resolution('independent'),
          )
        ).ok,
      );
      assert(
        await vectors.hasCurrentVectorProjection(
          'craft',
          claims.cardCraftId(independent.cardId),
          vectors.VECTOR_POLICIES.claims,
        ),
      );
      const phantom = { ...independent, cardId: 'card-000000000404' };
      assert.deepEqual(
        await claims.runCraftMergeResolveTransaction(
          { kind: 'independent', card: phantom },
          'mrev-000000000403',
          resolution('independent'),
        ),
        { ok: false, error: 'invalid-state' },
      );
      assert.equal(claims.getCraftCardRow(phantom.cardId), null);
      assert.equal(
        await vectors.hasCurrentVectorProjection(
          'craft',
          claims.cardCraftId(phantom.cardId),
          vectors.VECTOR_POLICIES.claims,
        ),
        false,
      );
      const abandoned = db
        .prepare('SELECT * FROM closure_vector_payload WHERE entry_id=?')
        .all(claims.cardCraftId(phantom.cardId)) as Address[];
      assert(
        abandoned.length > 0 &&
          abandoned.every((row) => row.retired === 1 && row.owner_hash === null),
      );
      for (const row of abandoned) {
        const store = await SqliteVecVectorStore.open(
          directory,
          JSON.parse(row.binding_json) as VectorBinding,
          'open',
        );
        try {
          assert((await store.get([row.payload_key])).has(row.payload_key));
        } finally {
          store.close();
        }
      }
      assert.equal((await vectors.reconcileVectorPayloads()).unknown, 0);
      for (const row of abandoned) {
        const store = await SqliteVecVectorStore.open(
          directory,
          JSON.parse(row.binding_json) as VectorBinding,
          'open',
        );
        try {
          assert.equal((await store.get([row.payload_key])).size, 0);
        } finally {
          store.close();
        }
      }
      assert(
        await vectors.hasCurrentVectorProjection(
          'craft',
          claims.cardCraftId(independent.cardId),
          vectors.VECTOR_POLICIES.claims,
        ),
      );
      reviews.insertCraftMergeReview(makeReview('mrev-000000000404'));
      const beforeDismiss = JSON.stringify(
          db.prepare('SELECT * FROM closure_craft_card ORDER BY card_id').all(),
        ),
        callsBeforeDismiss = documentCalls;
      assert.deepEqual(
        await claims.runCraftMergeResolveTransaction(
          { kind: 'dismiss' },
          'mrev-000000000404',
          resolution('dismiss'),
        ),
        { ok: true },
      );
      assert.equal(
        JSON.stringify(db.prepare('SELECT * FROM closure_craft_card ORDER BY card_id').all()),
        beforeDismiss,
      );
      assert.equal(documentCalls, callsBeforeDismiss);
      reviews.insertCraftMergeReview(makeReview('mrev-000000000405'));
      assert.deepEqual(
        await claims.runCraftMergeResolveTransaction(
          { kind: 'merge', cardId: 'card-ffffffffffff', teaching },
          'mrev-000000000405',
          resolution('merge'),
        ),
        { ok: false, error: 'not-found' },
      );
      assert.equal(reviews.getCraftMergeReview('mrev-000000000405')?.resolution, null);
      const stale = craftCardSchema.parse({
        ...independent,
        cardId: 'card-000000000408',
        claim: { ...target.claim, condensed: '蒸馏D4旧准备' },
      });
      const prepared = await claims.prepareCraftCardClaim(stale);
      const competing = craftCardSchema.parse({
        ...stale,
        claim: { ...stale.claim, condensed: '蒸馏D4真正并发原件' },
      });
      try {
        await claims.insertCraftCard(competing);
        assert.throws(() => claims.insertCraftCardRowSync(stale, prepared), /source-changed/);
        assert.equal(
          claims.getCraftCardRow(stale.cardId)?.card.claim.condensed,
          competing.claim.condensed,
        );
        assert(
          await vectors.hasCurrentVectorProjection(
            'craft',
            claims.cardCraftId(competing.cardId),
            vectors.VECTOR_POLICIES.claims,
          ),
        );
      } finally {
        prepared.dispose?.();
      }
      await vectors.reconcileVectorPayloads();
      assert(
        await vectors.hasCurrentVectorProjection(
          'craft',
          claims.cardCraftId(competing.cardId),
          vectors.VECTOR_POLICIES.claims,
        ),
        'abandoned preparation cannot retire the competing published owner',
      );
      claims.deleteCraftCardRow(competing.cardId);
      await vectors.reconcileVectorPayloads();
      // Author truth writes retain their original honest pending contract. They do not
      // certify native automatic dedup, even when an installed component fails staging.
      const authored = craftCardSchema.parse({
        ...independent,
        cardId: 'card-000000000410',
        claim: { ...independent.claim, condensed: '蒸馏D4作者原始真相' },
      });
      failFinalDocument = true;
      await claims.insertCraftCard(authored);
      assert.equal(failFinalDocument, false);
      assert.equal(claims.getCraftCardRow(authored.cardId)?.claimModel, null);
      assert.equal(claims.getCraftCardRow(authored.cardId)?.card.status, 'pending_review');
      failFinalDocument = true;
      assert((await claims.reviewCraftCard(authored.cardId, 'verify')).ok);
      assert.equal(failFinalDocument, false);
      assert.equal(claims.getCraftCardRow(authored.cardId)?.card.status, 'verified');
      assert.equal(claims.getCraftCardRow(authored.cardId)?.claimModel, null);
      assert.deepEqual(
        await vectors.qualifyWriterEntries('craft', [claims.cardCraftId(authored.cardId)]),
        [claims.cardCraftId(authored.cardId)],
      );
      assert.equal(
        await vectors.hasCurrentVectorProjection(
          'craft',
          claims.cardCraftId(authored.cardId),
          vectors.VECTOR_POLICIES.claims,
        ),
        false,
      );
      await assert.rejects(
        searchClaimSimilarities(authored.claim.condensed),
        /current-claim-payload-or-recipe-unavailable/,
      );
      failFinalDocument = true;
      const authorPatch = await claims.patchCraftCard(authored.cardId, {
        title: '作者核对后的标题',
        claim: { ...authored.claim, condensed: '蒸馏D4作者编辑真相' },
      });
      assert(authorPatch.ok);
      assert.equal(failFinalDocument, false);
      assert.equal(claims.getCraftCardRow(authored.cardId)?.card.title, '作者核对后的标题');
      assert.equal(
        claims.getCraftCardRow(authored.cardId)?.card.claim.condensed,
        '蒸馏D4作者编辑真相',
      );
      assert.equal(claims.getCraftCardRow(authored.cardId)?.card.status, 'pending_review');
      assert.equal(claims.getCraftCardRow(authored.cardId)?.claimModel, null);
      assert.equal(
        db
          .prepare('SELECT 1 FROM closure_craft_entry WHERE craft_id=?')
          .get(claims.cardCraftId(authored.cardId)),
        undefined,
      );
      await claims.reindexAllCards();
      assert(
        await vectors.hasCurrentVectorProjection(
          'craft',
          claims.cardCraftId(authored.cardId),
          vectors.VECTOR_POLICIES.claims,
        ),
      );
      assert.equal(
        claims.getCraftCardRow(authored.cardId)?.card.claim.condensed,
        '蒸馏D4作者编辑真相',
      );
      claims.deleteCraftCardRow(authored.cardId);
      await vectors.reconcileVectorPayloads();
    });
    await run('distill-no-provider-honest-pending-fallback', async () => {
      await vectors.closeVectorIntegration();
      const done = await distill({ condensed: '蒸馏乙无provider主张' });
      assert(done.result.ok && done.result.outcome === 'done');
      assert.equal(done.result.ledger.stats.newCards, 1);
      assert(done.result.ledger.error?.includes('去重不可用'));
      assert.equal(done.documents, 0);
      assert.equal(done.queries, 0);
      const row = db
        .prepare('SELECT card_id,claim_model FROM closure_craft_card WHERE teachings_json LIKE ?')
        .get(`%${done.fixture.material.materialId}%`) as {
        card_id: string;
        claim_model: string | null;
      };
      assert(row);
      assert.equal(row.claim_model, null);
      assert.equal(
        await vectors.hasCurrentVectorProjection(
          'craft',
          claims.cardCraftId(row.card_id),
          vectors.VECTOR_POLICIES.claims,
        ),
        false,
      );
      owner = installOwner();
      assert(
        await vectors.hasCurrentVectorProjection(
          'craft',
          claims.cardCraftId(target.cardId),
          vectors.VECTOR_POLICIES.claims,
        ),
        'ready original remains usable alongside the pending card',
      );
      const blocked = await distill({ condensed: '蒸馏乙无provider主张' });
      failedWithoutPublication(blocked);
      assert.equal(blocked.queries, 0);
      assert(
        !blocked.result.ok &&
          blocked.result.message?.includes('current-claim-payload-or-recipe-unavailable'),
      );
      assert.notEqual(blocked.fixture.material.materialId, done.fixture.material.materialId);
      assert.equal(claims.getCraftCardRow(row.card_id)?.claimModel, null);
      await assert.rejects(
        searchClaimSimilarities('蒸馏乙无provider主张'),
        /current-claim-payload-or-recipe-unavailable/,
      );
      await claims.reindexAllCards();
      assert(
        await vectors.hasCurrentVectorProjection(
          'craft',
          claims.cardCraftId(row.card_id),
          vectors.VECTOR_POLICIES.claims,
        ),
      );
      assert(
        (await searchClaimSimilarities('蒸馏乙无provider主张')).some(
          (hit) => hit.cardId === row.card_id,
        ),
      );
      const count = (
        db.prepare('SELECT COUNT(*) AS n FROM closure_craft_card').get() as { n: number }
      ).n;
      const recovered = await distill({ condensed: '蒸馏乙无provider主张' });
      assert(recovered.result.ok && recovered.result.outcome === 'done');
      assert.equal(recovered.result.ledger.stats.newCards, 0);
      assert.equal(recovered.result.ledger.stats.mergedAuto, 1);
      assert.equal(
        (db.prepare('SELECT COUNT(*) AS n FROM closure_craft_card').get() as { n: number }).n,
        count,
      );
      assert(
        claims
          .getCraftCardRow(row.card_id)!
          .card.teachings.some(
            (teaching) => teaching.teachingId === recovered.fixture.teaching.teachingId,
          ),
      );
    });
  } finally {
    if (vectors.vectorIntegrationAvailable()) await vectors.closeVectorIntegration();
  }
}
