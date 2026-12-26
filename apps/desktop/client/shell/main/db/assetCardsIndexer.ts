import {
  qualifyWriterEntries,
  captureVectorSource,
  prepareWriterVectors,
  hasCurrentVectorProjection,
  VECTOR_POLICIES,
} from './vectorIntegration';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import path from 'node:path';

import { vectorWriterDb as getDb, isTargetVectorWriter } from './vectorIntegration';

import type { ReindexDeps } from './closureIndexer';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { ensureClosureEntryRatingScopeColumn } from './chapterChunkIndexer';
import { reindexRelationGraph } from './relationIndexer';
import { reindexForeshadowRegistry } from './foreshadowIndexer';

import { type CardSchemaSpec } from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import { buildAssetCardCustomIndexText } from '@closure/storage-engine/db/assetCardRepresentation';
import {
  canonicalAssetCardBody,
  readAssetCardSource,
  assetCardIndexMatches,
  type AssetCardSource,
  type CanonicalAssetCard,
} from './assetCardSource';

/**
 * Asset-cards derived reindex indexer (ADR-3 / Story 2.7). Mirrors `closureIndexer`
 * (project_assets) + `closureCraftIndexer` (craft docs) for the per-project
 * `asset_cards` creative field (Story 2.4 typed card model). Source of truth =
 * `<project>/project.yaml` `asset_cards` field; `closure_entry` / `entry_fts` /
 * `entry_vec` are a DERIVED query/retrieval face that can be dropped + rebuilt from
 * the yaml at any time.
 *
 * Differences from closureIndexer (project_assets): source is a project.yaml
 * creative field (NOT a `project_assets` SQLite row); projectId is the REGISTRY
 * project_id (5-digit, resolved via `getProject(path)` — the SAME namespace
 * `reindexAsset` / `query_story` use, NOT `project.yaml meta.id` which is a UUID
 * in a different namespace and would hide cards from query_story); body is
 * materialized as canonical card JSON with a UTF-16 span in the canonical
 * asset_cards array; source_kind = `'setting_card'` distinguishes these rows from
 * project_assets' `'asset_card'` (same closure_entry table, single-lib JOIN
 * preserved). The crash-consistency contract (gate G3) is identical to the sibling
 * indexers: embed runs OUTSIDE any txn, only the closure_* writes are wrapped in a
 * single WAL transaction.
 */

/**
 * `source_kind` value for asset_cards rows. Distinguishes them from project_assets
 * rows (`'asset_card'`) in the shared `closure_entry` / `entry_vec` tables. The
 * retrieval funnel does NOT filter by source_kind (VS1 design §8 reserves it as a
 * provenance mechanism); it exists so the KB index management page (B段) can count
 * the two populations separately and so a future chapter-text source (`'chapter'`)
 * does not collide. Naming collision with `'asset_card'` is intentional-but-named:
 * `asset_card` = OrisonSpace file asset (image etc.), `setting_card` = Closure
 * setting card (character/location/.../golden_finger).
 */
export const ASSET_CARD_SOURCE_KIND = 'setting_card';

/** Canonical JSON preserves all authored/migrated card fields. */
export const materializeAssetCardBody = canonicalAssetCardBody;

/**
 * Reindex a single setting card into the derived `closure_*` index. Idempotent +
 * content-hash aware (unchanged body → no-op). Best-effort embedding: no model /
 * failure / dim-mismatch / model-mismatch → FTS-only (pending_embed). Never throws
 * on embed failure (logs + degrades); db write errors propagate to the per-card
 * caller which logs + continues.
 *
 * Mirror closureIndexer.reindexAsset (project_assets) + closureCraftIndexer.reindexCraftDoc
 * (craft), adapted for a yaml-sourced card. The content-hash payload includes
 * the canonical JSON recipe and exact array span. Old flattened bodies and
 * old ordering cannot hash-skip into this representation.
 *
 * @returns true when the card was actually (re)written / re-embedded (the caller
 *   counts it as `reindexed`); false for a hash-skip no-op (unchanged body, vec
 *   preserved) or an F9 collision skip (card.id撞 project_assets row). `force`
 *   bypasses the hash-skip, so a forced reindex returns true for every card - the
 *   rebuild toast thus shows the full count (F1 / BLIND-1=EDGE-1).
 */
async function reindexAssetCard(
  card: CanonicalAssetCard,
  original: AssetCardSource,
  projectId: string,
  deps: AssetCardsReindexDeps,
): Promise<boolean> {
  const db = getDb();
  ensureClosureEntryRatingScopeColumn(db);
  original.assertCurrent();
  const { body, publicBody, hash, status: materializedStatus, visibility, ratingScope } = card;
  const indexText = buildAssetCardCustomIndexText(card.original, deps.cardSchema, visibility, {
    includeAdultFields: ratingScope === 'adult_only',
  });
  const read = () =>
    db.prepare('SELECT * FROM closure_entry WHERE entry_id=?').get(card.id) as
      | (Parameters<typeof assetCardIndexMatches>[0] & {
          source_kind: string;
          project_id: string;
          model?: string | null;
          index_text?: string | null;
          rating_scope?: string | null;
        })
      | undefined;
  const existing = read(),
    baseline = JSON.stringify(existing);
  if (
    existing &&
    (existing.source_kind !== ASSET_CARD_SOURCE_KIND || existing.project_id !== projectId)
  )
    return false;
  const indexTextDirty = (existing?.index_text ?? null) !== indexText;
  const ratingScopeDirty = (existing?.rating_scope ?? 'general') !== ratingScope;
  const vectorsCurrent =
    visibility === 'known'
      ? (await hasCurrentVectorProjection('entry', card.id, VECTOR_POLICIES.cards)) &&
        (await qualifyWriterEntries('entry', [card.id])).length === 1
      : existing?.model === null;
  if (
    !deps.force &&
    !indexTextDirty &&
    !ratingScopeDirty &&
    existing?.content_hash === hash &&
    assetCardIndexMatches(existing, card) &&
    (existing.visibility ?? 'known') === visibility &&
    vectorsCurrent
  ) {
    original.assertCurrent();
    return false;
  }
  const source = await captureVectorSource(
    projectId,
    [{ domain: 'creative-field', sourceId: 'asset_cards' }],
    { kind: 'creative-card', id: card.id, value: JSON.stringify(card.original) },
  );
  // P1-6 / P0-2：非 known 卡不生成语义向量；known 卡剥除 secrets/innerTruth/hiddenFace 及全龄卡的 adultOnly 字段后向量化。
  const vectorItems =
    visibility === 'known'
      ? [
          {
            entryId: card.id,
            vectorId: `${card.id}#body`,
            kind: 'body' as const,
            title: '',
            text: publicBody,
            occurrence: card.id,
          },
        ]
      : [];
  const prepared = await prepareWriterVectors(source, VECTOR_POLICIES.cards, hash, vectorItems);
  const embeddedVectors = prepared.vectors && prepared.vectors.length > 0 ? prepared.vectors : null;
  try {
    return db.transaction(() => {
      prepared.assertCurrent();
      original.assertCurrent();
      if (JSON.stringify(read()) !== baseline) return false;
      if (!embeddedVectors && existing?.content_hash === hash && visibility === 'known') {
        db.prepare(
          'UPDATE closure_entry SET entry_type=?,name=?,body_text=?,visibility=?,status=?,char_start=?,char_end=?,index_text=?,rating_scope=? WHERE project_id=? AND entry_id=? AND source_kind=?',
        ).run(
          card.type,
          card.name,
          body,
          visibility,
          materializedStatus,
          card.start,
          card.end,
          indexText,
          ratingScope,
          projectId,
          card.id,
          ASSET_CARD_SOURCE_KIND,
        );
        prepared.publish(hash);
        return false;
      }
      db.prepare(`INSERT INTO closure_entry(entry_id,project_id,entry_type,source_kind,name,body_text,visibility,status,content_hash,model,dim,char_start,char_end,index_text,rating_scope,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now')) ON CONFLICT(entry_id) DO UPDATE SET entry_type=excluded.entry_type,
        source_kind=excluded.source_kind,name=excluded.name,body_text=excluded.body_text,visibility=excluded.visibility,status=excluded.status,
        content_hash=excluded.content_hash,model=excluded.model,dim=excluded.dim,
        char_start=excluded.char_start,char_end=excluded.char_end,index_text=excluded.index_text,rating_scope=excluded.rating_scope,updated_at=datetime('now')`).run(
        card.id,
        projectId,
        card.type,
        ASSET_CARD_SOURCE_KIND,
        card.name,
        body,
        visibility,
        materializedStatus,
        embeddedVectors ? hash : null,
        embeddedVectors ? prepared.modelId : null,
        embeddedVectors?.[0]?.length ?? null,
        card.start,
        card.end,
        indexText,
        ratingScope,
      );
      prepared.publish(hash);
      return embeddedVectors !== null;
    })();
  } finally {
    prepared.dispose();
  }
}
/**
 * Remove a setting card's derived index rows (closure_entry delete fires the AFTER
 * DELETE trigger clearing entry_fts; entry_vec delete gated on the vec extension).
 * Single transaction keeps the derived faces consistent. Used by orphan cleanup.
 */
function reindexAssetCardDelete(cardId: string, source: AssetCardSource): void {
  const db = getDb();
  db.transaction(() => {
    source.assertCurrent();
    db.prepare('DELETE FROM closure_entry WHERE entry_id=? AND project_id=? AND source_kind=?').run(
      cardId,
      source.projectId,
      ASSET_CARD_SOURCE_KIND,
    );
  })();
}

/**
 * Reindex EVERY setting card for a project into the derived `closure_*` index.
 * Mirror closureCraftIndexer.scanAndReindexCraftKb (scan + orphan cleanup + per-doc
 * reindex), adapted for a project.yaml source.
 *
 * Flow:
 * 1. Resolve the REGISTRY project_id via `getProject(path.resolve(projectPath))`
 *    (same namespace `query_story` / `reindexAsset` use — NOT `meta.id`), then
 *    `loadProject(projectPath)` → cards = `asset_cards`.
 * 2. Orphan cleanup: closure_entry rows with (project_id, source_kind='setting_card')
 *    whose entry_id is no longer in the yaml → delete (a deleted/reclassified card
 *    leaves no stale derived row). Only `'setting_card'` rows are touched —
 *    project_assets' `'asset_card'` rows are owned by `reindexAsset`.
 * 3. Per-card reindex (hash skip + best-effort embed + single WAL txn).
 *
 * Best-effort: a missing/corrupt project.yaml (loadProject null) returns zero
 * counts without touching the index (the watcher will retry on the next save; a
 * null doc cannot yield a trustworthy projectId for orphan cleanup). Per-card
 * failures are logged + skipped so one bad card never aborts the scan.
 *
 * @returns `reindexed` (cards actually (re)written / re-embedded; hash-skip no-ops
 *   are NOT counted - F1 / BLIND-1=EDGE-1) + `orphaned` (stale derived rows deleted).
 */
export type AssetCardsReindexDeps = ReindexDeps & {
  signal?: AbortSignal;
  cardSchema?: CardSchemaSpec | null;
};

async function runReindexAssetCards(
  projectPath: string,
  deps: AssetCardsReindexDeps = {},
): Promise<{ reindexed: number; orphaned: number }> {
  deps.signal?.throwIfAborted();
  const db = getDb();
  let cardSchema = deps.cardSchema;
  if (cardSchema === undefined) {
    try {
      cardSchema = readCardSchemaOptionalSync(projectPath);
    } catch {
      cardSchema = null;
    }
  }

  // 1. Resolve the db project_id + source-of-truth cards.
  //
  // projectId is the REGISTRY project_id (5-digit `projects.project_id`), resolved
  // via `getProject(path.resolve(projectPath))?.projectId` — the SAME lookup
  // `query_story` (closureHandlers) and `reindexAsset` (project_assets) use. The
  // design's `loadProject().meta.id` (UUID) is a DIFFERENT namespace: project_assets
  // rows + the retrieval funnel live on the registry id, so asset_cards MUST share
  // it or query_story's project_id filter would never match them (AC2 would break).
  // This overrides design.md's `meta.id` constraint after fresh code verification
  // (the task's "fresh-read-code when design conflicts code" guidance).
  const projectId = getProject(path.resolve(projectPath))?.projectId;
  if (!projectId) {
    // Project not registered yet (brand-new, pre ensure-registration). Card rows
    // would be unqueryable without a registry id; the watcher + the post-
    // registration open-project backfill will reconcile.
    getLogger().warn(
      { projectPath },
      'asset_cards reindex: project not registered — skipping (no registry projectId)',
    );
    return { reindexed: 0, orphaned: 0 };
  }

  let source: AssetCardSource;
  try {
    const { loadProject } = await import('../sync');
    const doc = loadProject(projectPath);
    if (!doc) {
      // project.yaml missing/corrupt — keep the existing derived rows (the watcher
      // + next valid save reconcile); do not orphan-clean on a null doc.
      return { reindexed: 0, orphaned: 0 };
    }
    source = readAssetCardSource(projectPath, projectId, cardSchema);
    // Story 6.4 D2：relationship_graph → closure_relation 物化（复用 doc load，on-save 触发——
    // asset_cards watcher 监 project.yaml 变化，relationship_graph 同源，顺带 reindex，一处管两索引）。
    try {
      if (!isTargetVectorWriter()) reindexRelationGraph(doc.relationship_graph, projectId);
    } catch (relErr) {
      getLogger().warn(
        { err: relErr instanceof Error ? relErr.message : String(relErr), projectId },
        'relationship_graph reindex failed — continuing (asset_cards indexing unaffected)',
      );
    }
    // Project promise_registry into project.sqlite:project_foreshadow_items on save (reusing loaded doc).
    try {
      if (!isTargetVectorWriter()) {
        reindexForeshadowRegistry(doc.promise_registry, projectId, {
          projectDir: projectPath,
          projectDoc: doc as unknown as Record<string, unknown>,
        });
      }
    } catch (foreshadowErr) {
      getLogger().warn(
        {
          err: foreshadowErr instanceof Error ? foreshadowErr.message : String(foreshadowErr),
          projectId,
        },
        'promise_registry reindex failed — continuing (asset_cards indexing unaffected)',
      );
    }
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), projectPath },
      'asset_cards reindex: loadProject threw — skipping (nothing to index)',
    );
    return { reindexed: 0, orphaned: 0 };
  }
  const cards = source.cards;
  const cardIds = new Set(cards.map((c) => c.id));

  // 2. Orphan cleanup (project + setting_card scope only).
  let orphaned = 0;
  let indexed: Array<{ entry_id: string }>;
  try {
    indexed = db
      .prepare(
        "SELECT entry_id FROM closure_entry WHERE project_id=? AND source_kind='setting_card'",
      )
      .all(projectId) as Array<{ entry_id: string }>;
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), projectId },
      'asset_cards reindex: cannot enumerate indexed cards — skipping orphan cleanup',
    );
    indexed = [];
  }
  for (const { entry_id } of indexed) {
    if (!cardIds.has(entry_id)) {
      try {
        reindexAssetCardDelete(entry_id, source);
        orphaned++;
      } catch (err) {
        getLogger().warn(
          { err: err instanceof Error ? err.message : String(err), cardId: entry_id },
          'asset_cards reindex: orphan delete failed — continuing',
        );
      }
    }
  }

  // 3. Per-card reindex (hash skip makes unchanged cards a cheap no-op).
  // F2 (BLIND-3=ACCEPT-3): on a dim-change model swap, ensure entry_vec is rebuilt
  // at the new dim BEFORE per-card embedding. A pure-card project (no
  // project_assets) makes `reindexAll` early-return before its dim probe, so
  // without this the stale-dim entry_vec degrades every card re-embed to FTS-only
  // (the dim-mismatch guard). Only on `force` (the authorized model-swap migration
  // path): a normal save keeps the same model, so the dim is unchanged and a probe
  // would be a wasted embed on every save. Idempotent `ensureEntryVecDim` no-ops
  // when the dim already matches, so the GAP2 sweep (reindexAll then
  // reindexAssetCards) does not double-DROP.
  let reindexed = 0;
  for (const card of cards) {
    await yieldToEventLoop(undefined, deps.signal ? { signal: deps.signal } : undefined);
    deps.signal?.throwIfAborted();
    try {
      if (await reindexAssetCard(card, source, projectId, { ...deps, cardSchema })) reindexed++;
    } catch (err) {
      if (deps.signal?.aborted) throw err;
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), cardId: card.id },
        'asset_cards reindex: per-card reindex failed — continuing',
      );
    }
  }

  return { reindexed, orphaned };
}

/**
 * Per-project serialization wrapper (F5 / EDGE-2). A concurrent backfill + watcher
 * reindex on the same project can race: the backfill reads the card list once,
 * then slowly iterates embeds; a mid-scan delete + save makes the watcher reindex
 * see the deleted card as an orphan (correct) while the still-running backfill
 * re-upserts it from its STALE list (resurrects it) until the next save. Serialize
 * same-project reindexes via a module-level in-flight Map: a second call CHAINS
 * onto the prior promise (runs after it settles, re-reading the latest yaml) so it
 * never races. This also honors the API-concurrency guard (no parallel embeds per
 * project - memory feedback-api-concurrency-no-parallel).
 *
 * The chain runs the second call AFTER the first settles (fulfilled OR rejected),
 * mirroring withProjectLock's `prev.then(() => op(), () => op())` pattern so a
 * failed prior reindex never dead-locks the queue. The in-flight slot is cleared
 * on settle so a later call starts fresh. `runReindexAssetCards` itself never
 * rejects on per-card / embed failures (all caught + logged), so rejection is
 * limited to a db-structural throw (e.g. ensureEntryVecDim's DROP/CREATE) - the
 * chain still runs the next call to recover.
 */
const inflightReindexes = new Map<string, Promise<{ reindexed: number; orphaned: number }>>();

export async function reindexAssetCards(
  projectPath: string,
  deps: AssetCardsReindexDeps = {},
): Promise<{ reindexed: number; orphaned: number }> {
  const resolved = path.resolve(projectPath);
  const prior = inflightReindexes.get(resolved);
  if (prior) {
    // Chain: run AGAIN after the in-flight one settles so this call re-reads the
    // latest yaml (the caller's save may have changed it mid-prior-scan). Runs on
    // both fulfillment and rejection so a failed prior never blocks the queue.
    const chained = prior.then(
      () => runReindexAssetCards(resolved, deps),
      () => runReindexAssetCards(resolved, deps),
    );
    inflightReindexes.set(resolved, chained);
    chained.finally(() => {
      if (inflightReindexes.get(resolved) === chained) inflightReindexes.delete(resolved);
    });
    return chained;
  }
  const current = runReindexAssetCards(resolved, deps);
  inflightReindexes.set(resolved, current);
  current.finally(() => {
    if (inflightReindexes.get(resolved) === current) inflightReindexes.delete(resolved);
  });
  return current;
}
