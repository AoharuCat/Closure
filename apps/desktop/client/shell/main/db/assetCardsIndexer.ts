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
import { scheduleSettingMdReverseLinkReindex } from './settingMdIndexer';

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
 * Asset-cards derived reindex indexer (`project.yaml:asset_cards` -> `closure_entry` / `entry_fts`).
 * Uses the registry 5-digit `project_id` so `query_story` matches, with `source_kind='setting_card'`.
 * Embed runs outside transactions; closure_* writes happen in a single WAL transaction.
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
): Promise<{ written: boolean; sourceChanged: boolean }> {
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
    return { written: false, sourceChanged: false };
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
    return { written: false, sourceChanged: false };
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
  const sourceChanged = !embeddedVectors && isRetryableAssetSourceChange(prepared.reason);
  try {
    const written = db.transaction(() => {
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
    return { written, sourceChanged };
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
  sourceRetryDebounceMs?: number;
  reverseLinkDebounceMs?: number;
};

const MAX_ASSET_SOURCE_RETRIES = 2;
const DEFAULT_ASSET_SOURCE_RETRY_DEBOUNCE_MS = 150;
const assetSourceRetryStates = new Map<
  string,
  { timer?: ReturnType<typeof setTimeout>; attempts: number }
>();

function isRetryableAssetSourceChange(value: unknown): boolean {
  const msg = value instanceof Error ? value.message : typeof value === 'string' ? value : '';
  return msg.includes('source-changed');
}

function scheduleAssetCardsSourceRetry(projectPath: string, deps: AssetCardsReindexDeps): boolean {
  if (isTargetVectorWriter() || deps.signal?.aborted) return false;
  const resolved = path.resolve(projectPath);
  const state = assetSourceRetryStates.get(resolved) ?? { attempts: 0 };
  if (state.attempts >= MAX_ASSET_SOURCE_RETRIES) return false;
  if (state.timer) clearTimeout(state.timer);
  state.attempts += 1;
  const delayMs = deps.sourceRetryDebounceMs ?? DEFAULT_ASSET_SOURCE_RETRY_DEBOUNCE_MS;
  const timer = setTimeout(() => {
    const live = assetSourceRetryStates.get(resolved);
    if (live && live.timer === timer) live.timer = undefined;
    void reindexAssetCardsInternal(resolved, deps, true).catch(() => undefined);
  }, delayMs);
  timer.unref?.();
  state.timer = timer;
  assetSourceRetryStates.set(resolved, state);
  return true;
}

export function cancelPendingAssetCardsRetries(projectPath?: string): void {
  if (projectPath) {
    const resolved = path.resolve(projectPath);
    const state = assetSourceRetryStates.get(resolved);
    if (state?.timer) clearTimeout(state.timer);
    assetSourceRetryStates.delete(resolved);
    return;
  }
  for (const state of assetSourceRetryStates.values()) {
    if (state.timer) clearTimeout(state.timer);
  }
  assetSourceRetryStates.clear();
}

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
    if (isRetryableAssetSourceChange(err)) {
      scheduleAssetCardsSourceRetry(projectPath, deps);
    }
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

  // 3. Per-card reindex (hash-skip makes unchanged cards a cheap no-op).
  let reindexed = 0;
  let sawSourceChange = false;
  for (const card of cards) {
    await yieldToEventLoop(undefined, deps.signal ? { signal: deps.signal } : undefined);
    deps.signal?.throwIfAborted();
    try {
      const outcome = await reindexAssetCard(card, source, projectId, { ...deps, cardSchema });
      if (outcome.written) reindexed++;
      if (outcome.sourceChanged) sawSourceChange = true;
    } catch (err) {
      if (deps.signal?.aborted) throw err;
      if (isRetryableAssetSourceChange(err)) sawSourceChange = true;
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), cardId: card.id },
        'asset_cards reindex: per-card reindex failed — continuing',
      );
    }
  }

  if (sawSourceChange) {
    scheduleAssetCardsSourceRetry(projectPath, deps);
  } else {
    const retry = assetSourceRetryStates.get(path.resolve(projectPath));
    if (retry) {
      if (retry.timer) clearTimeout(retry.timer);
      assetSourceRetryStates.delete(path.resolve(projectPath));
    }
  }

  if (!isTargetVectorWriter() && !deps.signal?.aborted && cards.length > 0) {
    const cardSignature = cards
      .map((c) => {
        const rawAliases = (c.original as { basics?: { aliases?: unknown } } | null)?.basics
          ?.aliases;
        const aliases = Array.isArray(rawAliases)
          ? rawAliases
              .filter((a): a is string => typeof a === 'string')
              .sort()
              .join(',')
          : '';
        return `${c.id}:${c.name}:${aliases}`;
      })
      .sort()
      .join('|');
    scheduleSettingMdReverseLinkReindex(projectPath, {
      cardSignature,
      debounceMs: deps.reverseLinkDebounceMs,
    });
  }

  return { reindexed, orphaned };
}

const inflightReindexes = new Map<string, Promise<{ reindexed: number; orphaned: number }>>();

function reindexAssetCardsInternal(
  resolved: string,
  deps: AssetCardsReindexDeps,
  fromRetry: boolean,
): Promise<{ reindexed: number; orphaned: number }> {
  if (!fromRetry) {
    const retry = assetSourceRetryStates.get(resolved);
    if (retry?.timer) clearTimeout(retry.timer);
    assetSourceRetryStates.delete(resolved);
  }
  const prior = inflightReindexes.get(resolved);
  const current = prior
    ? prior.then(
        () => runReindexAssetCards(resolved, deps),
        () => runReindexAssetCards(resolved, deps),
      )
    : runReindexAssetCards(resolved, deps);
  inflightReindexes.set(resolved, current);
  const clear = () => {
    if (inflightReindexes.get(resolved) === current) inflightReindexes.delete(resolved);
  };
  void current.then(clear, clear);
  return current;
}

export async function reindexAssetCards(
  projectPath: string,
  deps: AssetCardsReindexDeps = {},
): Promise<{ reindexed: number; orphaned: number }> {
  return reindexAssetCardsInternal(path.resolve(projectPath), deps, false);
}
