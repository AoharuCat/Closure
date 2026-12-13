import {
  qualifyWriterEntries,
  captureVectorSource,
  prepareWriterVectors,
  hasCurrentVectorProjection,
  VECTOR_POLICIES,
} from './vectorIntegration';
import { vectorDigest } from './vectorStore';
import { createHash } from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import path from 'node:path';
import type { ResolvedModel } from '@closure/shared-contracts';

import { vectorWriterDb as getDb } from './vectorIntegration';

import {
  buildIdentityText,
  createDocSummaryIndexPublication,
  isNativeSummaryControlError,
  resolveDocSummary,
  type ResolvedDocSummary,
} from './docSummary';
import type {
  DocSummaryIndexBaseline,
  DocSummaryIndexPublication,
  DocSummaryNativeContext,
  DocSummaryTarget,
} from './docSummaryNativeRoute';
import { getProject } from './projectRepository';
import { ensureClosureEntryRatingScopeColumn } from './chapterChunkIndexer';
import {
  extractSettingName,
  hasDocumentAdultFrontmatter,
  hasDocumentAuthorOnlyFrontmatter,
  isSettingAuthorOnly,
  resolveSettingMdRatingScope,
  sanitizeIndexableTextForScope,
} from './settingMd';
import { resolveSettingLinkTargets } from './settingLinks';
import {
  readSettingLinkSource,
  assembleSettingLinkBasis,
  assertSettingLinkSourceCurrent,
  settingLinkRowsMatch,
  serializeSettingLinkBasis,
  readSettingLinkRows,
  readSettingLinkProject,
  MAX_SETTING_LINK_PROOF_BYTES,
} from './settingLinkSource';
import { observeSourceLive } from '../fs/sourceObserver';
import { scanSettingMdInventory, type SettingMdInventory } from './settingMdPaths';
import {
  publishSettingLinkDocument,
  readSettingLinkDocuments,
  settingLinkCompletionIssue,
  settingLinkDocumentMatches,
} from './settingLinkCompletion';
import { getLogger } from '../logger';

/**
 * Per-project long-form setting-prose derived reindex indexer (ADR-3 / Story
 * 2.3, design §3.1). Mirrors `closureCraftIndexer` (markdown file source +
 * frontmatter + content-hash) + `assetCardsIndexer` (project-scoped, registry
 * projectId, per-project serialization, F9 clobber guard, force-path dim probe),
 * but writes to the SHARED `closure_entry` / `entry_fts` / `entry_vec` tables
 * (NOT `closure_craft_*`) so `query_story` retrieves setting prose alongside
 * asset_cards in one JOIN.
 *
 * Source of truth = `<project>/settings/*.md` (markdown + frontmatter); the
 * closure_* rows are a DERIVED query/retrieval face that can be dropped + rebuilt
 * from the docs at any time.
 *
 * 🔑 entry_id namespace: `${projectId}:${settingId}` (NOT the raw settingId).
 * Story 2.7's asset_cards indexer uses raw `card.id` as entry_id, which risks a
 * cross-project PK collision when two projects have a card with the same id.
 * setting_md namespaces by the registry projectId so two projects' `magic-system`
 * docs never collide (design §6 tradeoff). projectId is the REGISTRY project_id
 * (5-digit, `getProject(path).projectId`) - the SAME namespace `query_story` /
 * `reindexAsset` / `reindexAssetCards` use (mirror 2.7 as-built, NOT meta.id).
 *
 * source_kind='setting_md' distinguishes these rows from project_assets'
 * 'asset_card' + asset_cards' 'setting_card' in the shared closure_entry table.
 * The retrieval funnel does NOT filter by source_kind (design §3.1: query_story
 * auto-queries setting_md); source_kind is for orphan-cleanup scoping + the
 * management-page count (Step 4). The crash-consistency contract (gate G3) is
 * identical to the sibling indexers: the embed call AND the Story 8.7 summary
 * generate run OUTSIDE any txn; only the closure_* writes (entry + vec + the
 * doc's setting_link relation edges) are wrapped in a single WAL transaction.
 *
 * Story 8.7 (S4): long doc → summary layer (curated / generated one-liner +
 * body-hash fingerprint cache, `docSummary.ts`) + dual vector (#body full text
 * + #identity name+type+summary, design §1.3) + linked_entities materialized
 * into closure_relation as source='setting_link' edges (design §1.4).
 */

/**
 * `source_kind` for setting_md rows. Distinguishes them from project_assets
 * (`'asset_card'`) + asset_cards (`'setting_card'`) in the shared closure_entry
 * table. Naming follows the existing convention (asset_card / setting_card /
 * setting_md). The retrieval funnel does NOT filter by source_kind; it exists so
 * orphan cleanup scopes to setting_md rows only + a future management-page count
 * can split the populations (mirror ASSET_CARD_SOURCE_KIND).
 */
export const SETTING_MD_SOURCE_KIND = 'setting_md';

/** Default entry_type when frontmatter `type` is absent (mirror craft's
 *  'uncategorized' default; open string, not a closed enum - ADR-3). */
const DEFAULT_SETTING_TYPE = 'uncategorized';

/**
 * Dependency-injection seam (mirrors closureIndexer.ReindexDeps / craft
 * CraftReindexDeps). Tests pass stubs so the DB-integration suite runs (under
 * the Electron ABI) with ZERO network - no real embed / summary endpoint is hit.
 */
export type SettingReindexDeps = {
  /** Resolve the embedding model; null -> FTS-only (pending_embed). Defaults to resolveEmbeddingModel. */
  resolveModel?: () => ResolvedModel | null;
  /** Embed a single body string -> vector. Defaults to a generateEmbeddings wrapper. */
  embed?: (model: ResolvedModel, body: string) => Promise<number[]>;
  /** Resolve the summary model (Story 8.7 §3.1); null -> no LLM summary (graceful).
   *  Defaults to resolveSummaryModel. */
  resolveSummaryModel?: () => ResolvedModel | null;
  /** Original native run context supplied by the invoking operation. Watcher
   *  indexing without it preserves curated/cached summaries and degrades. */
  nativeSummaryContext?: DocSummaryNativeContext;
  /** Bypass the content-hash skip (reindexAllSettingMd on a model/dim swap). Default false. */
  force?: boolean;
  /** Optional cancellation signal for Stage 2B background indexing. */
  signal?: AbortSignal;
};

/**
 * Default embed: one generateEmbeddings call, return the first vector. 30s
 * `AbortSignal.timeout` (mirror closureIndexer.defaultEmbed CR-06) so a hung
 * embed endpoint never hangs a save / backfill forever.
 */

/** Build the namespaced entry_id (`${projectId}:${settingId}`). Exported for the
 *  watcher / tests + to document the namespace convention in one place. */
export function settingEntryId(projectId: string, settingId: string): string {
  return `${projectId}:${settingId}`;
}

/**
 * Build the asset-card lookup index for linked_entities resolution (Story 8.7
 * §1.4): card id / card name / card alias -> card id (= the card's entry_id —
 * the raw `card.id` namespace assetCardsIndexer writes, so relation edges JOIN
 * closure_entry directly). Tolerant resolution: a linked_entities entry may be
 * any of the three spellings. Best-effort: missing/corrupt project.yaml -> an
 * empty index (every link then warns + skips; never throws). Structural shape
 * only (mirror assetCardsIndexer's AssetCard cast — loadProject already
 * validated the doc).
 */

/**
 * Resolve frontmatter linked_entities refs to card entry_ids. Unresolvable
 * refs warn + skip (a typo'd name must not炸 the doc's whole reindex); the
 * returned ids are deduped (a name + an id spelling of the same card yield one
 * edge). Pure + exported for unit testing.
 */
export function resolveSettingLinks(
  linked: string[] | undefined,
  lookup: Map<string, string>,
  logCtx: { projectId: string; entryId: string },
): string[] {
  return resolveSettingLinkTargets(linked, lookup, (raw) => {
    getLogger().warn(
      { ...logCtx, ref: raw },
      'setting_md reindex: linked_entities entry unresolved (not a card id/name/alias) - skipped',
    );
  });
}

/**
 * Delete a setting doc's setting_link edges (per-doc scope: source='setting_link'
 * AND src=this entry — the graph indexer's rows are NEVER touched, mirror
 * relationIndexer's source-scoped replacement). Used by reindexSettingMd (full
 * replacement before insert) + reindexSettingMdDelete (doc removed from disk).
 */
function deleteSettingLinks(
  db: ReturnType<typeof getDb>,
  projectId: string,
  entryId: string,
): void {
  db.prepare(
    "DELETE FROM closure_relation WHERE project_id=? AND src_entry_id=? AND source='setting_link'",
  ).run(projectId, entryId);
  db.prepare('DELETE FROM closure_setting_link_document WHERE project_id=? AND entry_id=?').run(
    projectId,
    entryId,
  );
}

/**
 * Reindex a single setting md doc into the derived `closure_*` index. Idempotent
 * + content-hash aware (unchanged body/frontmatter -> no-op). Best-effort
 * embedding: no model / failure / dim-mismatch / model-mismatch -> FTS-only
 * (pending_embed). Never throws on embed failure (logs + degrades); db write
 * errors propagate to the per-doc caller which logs + continues.
 *
 * Mirror closureCraftIndexer.reindexCraftDoc (file source + frontmatter-in-hash)
 * + assetCardsIndexer.reindexAssetCard (registry projectId + F9 clobber guard +
 * reindexed boolean). The content-hash payload covers every frontmatter/body
 * field that affects the STORED derived state (id / type / body / summary /
 * linked_entities — see step 3 below; tags / source are parsed but unstored and
 * deliberately excluded): a frontmatter-only edit (e.g. reclassifying `type`,
 * curating `summary`, editing `linked_entities`) triggers a reindex instead of
 * leaving a stale derived row (mirror craft CR-craft-kb-005 convention).
 *
 * @returns true when the doc was actually (re)written / re-embedded (the caller
 *   counts it as `reindexed`); false for a hash-skip no-op or an F9 collision
 *   skip (entry_id collides with a non-setting_md row). `force` bypasses the
 *   hash-skip, so a forced reindex returns true for every doc.
 */
export async function reindexSettingMd(
  projectDir: string,
  filePath: string,
  deps: SettingReindexDeps = {},
): Promise<boolean> {
  return reindexSettingMdDocument(projectDir, filePath, deps);
}

/** A sweep inventory selects work; every document still captures and guards its own current source. */
async function reindexSettingMdDocument(
  projectDir: string,
  filePath: string,
  deps: SettingReindexDeps,
  sweepInventory?: SettingMdInventory,
): Promise<boolean> {
  const prepared = await prepareSettingMdDocument(projectDir, filePath, deps, sweepInventory);
  return prepared ? prepared.index() : false;
}

/** Reconstruct only the original writer. The host must requalify its authority. */
export async function prepareSettingMdSummaryPublication(
  target: Extract<DocSummaryTarget, { kind: 'setting-md' }>,
  context: DocSummaryNativeContext,
): Promise<DocSummaryIndexPublication> {
  const prepared = await prepareSettingMdDocument(
    context.projectPath,
    target.filePath,
    { nativeSummaryContext: context },
    undefined,
    target,
  );
  if (!prepared) throw new Error('doc-summary:setting-target-unavailable');
  prepared.assertSourceCurrent();
  return prepared.indexPublication;
}

async function prepareSettingMdDocument(
  projectDir: string,
  filePath: string,
  deps: SettingReindexDeps,
  sweepInventory?: SettingMdInventory,
  savedTarget?: Extract<DocSummaryTarget, { kind: 'setting-md' }>,
) {
  deps.nativeSummaryContext?.abortSignal.throwIfAborted();

  const resolveSummary =
    deps.resolveSummaryModel ?? (await import('../ipc/modelGatewayIpc')).resolveSummaryModel;
  const db = getDb();
  ensureClosureEntryRatingScopeColumn(db);

  // 1. Resolve the REGISTRY project_id (mirror 2.7 as-built: getProject(path)
  //    ?.projectId, the namespace query_story / reindexAsset / reindexAssetCards
  //    use - NOT project.yaml meta.id which is a UUID in a different namespace).
  //    Without it, the row would be unqueryable (query_story's project_id filter
  //    would never match); the watcher + post-registration open backfill reconcile.
  const projectId = getProject(path.resolve(projectDir))?.projectId;
  if (!projectId) {
    getLogger().warn(
      { projectDir, filePath },
      'setting_md reindex: project not registered - skipping (no registry projectId)',
    );
    return undefined;
  }

  // 2. Read + parse the setting md doc (source of truth).
  const capturedLinks = readSettingLinkSource(db, projectDir, filePath, projectId);
  const content = capturedLinks.content;
  const { frontmatter, body } = capturedLinks.parsed;
  const settingId = capturedLinks.input.settingId;
  // CR-craft-kb-007 (mirrored): an empty settingId (`.md` filename + no
  // frontmatter id) namespaces to `${projectId}:` with an empty suffix, colliding
  // with every other empty-id doc in the project. The scan path filters these,
  // but a direct reindexSettingMd call must also skip + warn, never index.
  if (!settingId) {
    getLogger().warn(
      { filePath },
      'setting_md reindex: doc derives to an empty settingId - skipping (no stable PK suffix)',
    );
    return undefined;
  }
  if (isSettingAuthorOnly(frontmatter) || hasDocumentAuthorOnlyFrontmatter(content)) {
    reindexSettingMdDelete(projectId, settingId);
    return undefined;
  }
  const entryId = settingEntryId(projectId, settingId);
  const entryType = frontmatter.type ?? DEFAULT_SETTING_TYPE;
  const ratingScope = hasDocumentAdultFrontmatter(content)
    ? 'adult_only'
    : resolveSettingMdRatingScope(frontmatter, body, filePath);
  const bodyText = sanitizeIndexableTextForScope(body, ratingScope);
  const curatedSummary =
    frontmatter.summary !== undefined
      ? sanitizeIndexableTextForScope(frontmatter.summary, ratingScope) || undefined
      : undefined;
  const name = extractSettingName(bodyText) ?? settingId;

  // 3. Content hash for diff/skip (BMad CR B2). Includes ONLY fields that affect
  //    the STORED derived state: id (entry_id PK suffix), type (entry_type,
  //    query_story entry_type filter), body (body_text + FTS + vec), rating_scope — plus, as
  //    of Story 8.7 §3.1, summary (stored summary_text / identity vector) and
  //    linked_entities (materialized closure_relation setting_link edges).
  const hashPayload = JSON.stringify({
    id: settingId,
    type: entryType,
    body: bodyText,
    summary: curatedSummary ?? null,
    linked_entities: frontmatter.linked_entities ?? [],
    rating_scope: ratingScope,
  });
  const hash = createHash('sha256').update(hashPayload).digest('hex');

  // 4. Content-hash skip + F9 clobber guard. The entry_id namespace
  //    (`${projectId}:${settingId}`) makes a collision with a raw card.id /
  //    asset_id unlikely, but normalize the asymmetry (mirror assetCardsIndexer
  //    F9): if an existing row at this entry_id is NOT a setting_md row, skip +
  //    warn so a project_assets / asset_card row is never clobbered by a setting
  //    doc upsert.
  const existing = db
    .prepare(
      'SELECT project_id, body_text, content_hash, source_kind, summary_text, summary_source, summary_hash, rating_scope FROM closure_entry WHERE entry_id=?',
    )
    .get(entryId) as
    | {
        content_hash: string | null;
        project_id: string;
        body_text: string;
        source_kind: string;
        summary_text: string | null;
        summary_source: string | null;
        summary_hash: string | null;
        rating_scope?: string | null;
      }
    | undefined;
  if (
    existing &&
    (existing.source_kind !== SETTING_MD_SOURCE_KIND || existing.project_id !== projectId)
  ) {
    getLogger().warn(
      { entryId, projectId, sourceKind: existing.source_kind },
      'setting_md reindex: entry_id collides with a non-setting_md row - skipping to avoid clobbering',
    );
    return undefined;
  }
  // Capture the resolver inputs before every summary/vector/readback await.
  resolveSettingLinks(frontmatter.linked_entities, capturedLinks.lookup, { projectId, entryId });
  const observed = observeSourceLive(projectDir, {
    work: { namespace: 'project', registryId: projectId, workId: capturedLinks.input.workId },
    domain: 'project-document',
    sourceId: 'project.yaml',
  });
  if (!observed.ok) throw new Error('setting-link-project-source-unavailable');
  const linkBasis = assembleSettingLinkBasis(capturedLinks, observed.observation.ref);
  const serializedLinkBasis = serializeSettingLinkBasis(linkBasis);
  const inventory =
    sweepInventory ??
    scanSettingMdInventory(
      capturedLinks.input.physicalProjectPath,
      deps.nativeSummaryContext?.abortSignal,
    );
  const inventoryBaseline = JSON.stringify(inventory);
  const inventoryDocument = inventory.documents.find(
    (document) => document.relativePath === capturedLinks.input.relativePath,
  );
  const complete =
    inventory.complete &&
    !!inventoryDocument &&
    !inventoryDocument.issue &&
    inventoryDocument.settingId === settingId &&
    JSON.stringify(inventoryDocument.source) === JSON.stringify(capturedLinks.input.settingFile) &&
    !settingLinkCompletionIssue(capturedLinks);
  const assertLinksCurrent = () => {
    deps.nativeSummaryContext?.abortSignal.throwIfAborted();
    assertSettingLinkSourceCurrent(db, projectDir, linkBasis);
  };
  const assertDirectInventoryCurrent = () => {
    if (sweepInventory) return;
    if (
      JSON.stringify(
        scanSettingMdInventory(
          capturedLinks.input.physicalProjectPath,
          deps.nativeSummaryContext?.abortSignal,
        ),
      ) !== inventoryBaseline
    )
      throw new Error('setting-link-inventory-changed');
  };
  assertLinksCurrent();
  const readProjection = () =>
    db.prepare('SELECT * FROM closure_entry WHERE entry_id=?').get(entryId);
  const readRelations = () => {
    const snapshot = readSettingLinkRows(db, projectId, entryId);
    if (snapshot.proofBytes > MAX_SETTING_LINK_PROOF_BYTES)
      throw new Error('setting-link-basis-limit');
    if (snapshot.rows.length > 4096) throw new Error('setting-link-work-limit');
    return snapshot;
  };
  const relationSnapshot = readRelations();
  const readDocument = () => readSettingLinkDocuments(db, projectId, entryId);
  const documentBaseline = JSON.stringify(readDocument());
  const baseline = JSON.stringify(readProjection()),
    relationBaseline = JSON.stringify(relationSnapshot);
  if (
    !savedTarget &&
    !(deps.nativeSummaryContext?.enhancedArmed && curatedSummary === undefined) &&
    !deps.force &&
    complete &&
    existing?.content_hash === hash &&
    existing.body_text === bodyText &&
    (existing.rating_scope ?? 'general') === ratingScope &&
    settingLinkRowsMatch(db, linkBasis, serializedLinkBasis) &&
    settingLinkDocumentMatches(db, linkBasis, serializedLinkBasis) &&
    (await hasCurrentVectorProjection('entry', entryId, VECTOR_POLICIES.settings)) &&
    (await qualifyWriterEntries('entry', [entryId])).length === 1
  ) {
    assertLinksCurrent();
    assertDirectInventoryCurrent();
    if (
      JSON.stringify(readProjection()) !== baseline ||
      JSON.stringify(readRelations()) !== relationBaseline ||
      JSON.stringify(readDocument()) !== documentBaseline
    )
      throw new Error('setting-link-index-changed-during-skip');
    return undefined;
  }
  const readBaseline = (): DocSummaryIndexBaseline => ({
    projection: JSON.stringify(readProjection() ?? null),
    relations: JSON.stringify(readRelations()),
    document: JSON.stringify(readDocument()),
    vectors: JSON.stringify(
      db
        .prepare(
          "SELECT * FROM closure_vector_payload WHERE lane='entry' AND owner_kind='entry' AND entry_id=? AND owner_hash IS NOT NULL AND retired=0 ORDER BY payload_key",
        )
        .all(entryId),
    ),
  });
  const indexBaseline = readBaseline();
  const source = await captureVectorSource(projectId, [], {
    kind: 'file',
    root: path.dirname(filePath),
    relative: path.basename(filePath),
    digest: vectorDigest(content),
  });
  const assertSourceCurrent = () => {
    deps.nativeSummaryContext?.abortSignal.throwIfAborted();
    assertLinksCurrent();
    assertDirectInventoryCurrent();
    if (!source.current()) throw new Error('doc-summary:setting-source-changed');
  };
  const target: Extract<DocSummaryTarget, { kind: 'setting-md' }> = {
    version: 1,
    kind: 'setting-md',
    projectId,
    settingId,
    filePath: path.resolve(filePath),
    relativePath: capturedLinks.input.relativePath,
    fileSha256: capturedLinks.input.settingFile.sha256!,
    bodySha256: createHash('sha256').update(bodyText).digest('hex'),
    assemblyHash: hash,
    baseline: savedTarget?.baseline ?? indexBaseline,
    baselineSha256: vectorDigest(savedTarget?.baseline ?? indexBaseline),
    source: JSON.stringify({ links: linkBasis, vector: source, inventory }),
  };
  if (savedTarget && vectorDigest(target) !== vectorDigest(savedTarget))
    throw new Error('doc-summary:setting-target-changed');
  assertSourceCurrent();
  const writeIndex = async (
    summary: ResolvedDocSummary,
    expected: DocSummaryIndexBaseline,
  ): Promise<boolean> => {
    const identityText = buildIdentityText(name, entryType, summary.text);
    assertLinksCurrent();
    const prepared = await prepareWriterVectors(source, VECTOR_POLICIES.settings, hash, [
      {
        entryId: entryId,
        vectorId: `${entryId}#body`,
        kind: 'body',
        title: '',
        text: bodyText,
        occurrence: 'body',
      },
      {
        entryId: entryId,
        vectorId: `${entryId}#identity`,
        kind: 'identity',
        title: '',
        text: identityText,
        occurrence: 'identity',
      },
    ]);
    try {
      assertLinksCurrent();
      assertDirectInventoryCurrent();
      const publishLinks = () => {
        assertLinksCurrent();
        deleteSettingLinks(db, projectId, entryId);
        const insert = db.prepare(`INSERT INTO closure_relation
          (relation_id,project_id,src_entry_id,tgt_entry_id,relation_type,polarity,visibility,strength,source_refs,source,basis_json,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,datetime('now'))`);
        for (const edge of linkBasis.edges)
          insert.run(
            edge.relation_id,
            edge.project_id,
            edge.src_entry_id,
            edge.tgt_entry_id,
            edge.relation_type,
            edge.polarity,
            edge.visibility,
            edge.strength,
            edge.source_refs,
            edge.source,
            serializedLinkBasis,
          );
        publishSettingLinkDocument(db, linkBasis, complete, serializedLinkBasis);
        assertLinksCurrent();
      };
      let published = false;
      const bodyVec = prepared.vectors?.[0] ?? null;
      const identityVec = prepared.vectors?.[1] ?? null;
      const modelId = prepared.modelId;
      // 8. Single WAL transaction: closure_entry upsert (trigger syncs entry_fts) +
      //    entry_vec delete-then-insert (both vector kinds) + closure_relation
      //    setting_link replacement. CR-craft-kb-009 pattern: ALWAYS delete the
      //    existing entry_vec rows for this entry_id (even when the vectors failed /
      //    mismatched), THEN insert only when fresh vectors landed - without the
      //    unconditional delete, a transient embed failure on an EDITED doc would
      //    leave a stale vector that KNN-matches OLD content JOINed to the NEW
      //    body_text just written above. The setting_link delete-then-insert is the
      //    doc's self-managed orphan cleanup (targets no longer listed are dropped);
      //    it is scoped to source='setting_link' so the graph indexer's rows are
      //    never touched.
      db.transaction(() => {
        prepared.assertCurrent();
        assertLinksCurrent();
        if (
          db
            .prepare(
              'SELECT 1 FROM closure_entry WHERE entry_id=? AND (project_id<>? OR source_kind<>?)',
            )
            .get(entryId, projectId, SETTING_MD_SOURCE_KIND)
        )
          return;
        if (
          JSON.stringify(readProjection() ?? null) !== expected.projection ||
          JSON.stringify(readRelations()) !== expected.relations ||
          JSON.stringify(readDocument()) !== expected.document ||
          readBaseline().vectors !== expected.vectors
        )
          return;
        if (!prepared.vectors && existing?.content_hash === hash) {
          db.prepare(`UPDATE closure_entry SET entry_type=?,name=?,body_text=?,summary_text=?,summary_source=?,summary_hash=?,rating_scope=?
            WHERE project_id=? AND entry_id=? AND source_kind=?`).run(
            entryType,
            name,
            bodyText,
            summary.text,
            summary.source,
            summary.hash,
            ratingScope,
            projectId,
            entryId,
            SETTING_MD_SOURCE_KIND,
          );
          prepared.publish(hash);
          publishLinks();
          published = true;
          return;
        }

        db.prepare(
          `INSERT INTO closure_entry
             (entry_id, project_id, entry_type, source_kind, name, body_text, visibility,
              summary_text, summary_source, summary_hash, content_hash, model, dim, rating_scope, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
           ON CONFLICT(entry_id) DO UPDATE SET
             entry_type=excluded.entry_type,
             source_kind=excluded.source_kind,
             name=excluded.name,
             body_text=excluded.body_text,
             summary_text=excluded.summary_text,
             summary_source=excluded.summary_source,
             summary_hash=excluded.summary_hash,
             content_hash=excluded.content_hash,
             model=excluded.model,
             dim=excluded.dim,
             rating_scope=excluded.rating_scope,
             updated_at=datetime('now')`,
        ).run(
          entryId,
          projectId,
          entryType,
          SETTING_MD_SOURCE_KIND,
          name,
          bodyText,
          'known',
          summary.text,
          summary.source,
          summary.hash,
          // pending_embed: write the hash ONLY when the full vector set landed
          // (mirror CR-03; dual-vector = both vectors, all-or-nothing).
          bodyVec && identityVec ? hash : null,
          modelId,
          bodyVec && identityVec ? bodyVec.length : null,
          ratingScope,
        );

        prepared.publish(hash);

        publishLinks();
        published = true;
      })();
      assertLinksCurrent();
      return published;
    } finally {
      prepared.dispose();
    }
  };
  const indexPublication = createDocSummaryIndexPublication({
    target,
    assertSourceCurrent,
    readBaseline,
    readSummary: () => {
      const row = readProjection() as
        | {
            body_text: string;
            summary_text: string | null;
            summary_source: string | null;
            summary_hash: string | null;
          }
        | undefined;
      return (
        row && {
          body: row.body_text,
          text: row.summary_text,
          source: row.summary_source,
          hash: row.summary_hash,
        }
      );
    },
    write: writeIndex,
    async qualifyReadback() {
      assertSourceCurrent();
      if (
        !settingLinkRowsMatch(db, linkBasis, serializedLinkBasis) ||
        !settingLinkDocumentMatches(db, linkBasis, serializedLinkBasis)
      )
        return false;
      const row = readProjection() as { content_hash: string | null } | undefined;
      if (
        !row ||
        (await qualifyWriterEntries('entry', [entryId], deps.nativeSummaryContext?.abortSignal))
          .length !== 1
      )
        return false;
      return (
        row.content_hash === null ||
        (await hasCurrentVectorProjection('entry', entryId, VECTOR_POLICIES.settings))
      );
    },
  });
  return {
    target,
    indexPublication,
    assertSourceCurrent,
    async index() {
      const summary = await resolveDocSummary({
        curated: curatedSummary,
        body: bodyText,
        existing,
        resolveModel: resolveSummary,
        nativeRoute: {
          projectPath: path.resolve(projectDir),
          docKey: settingId,
          context: deps.nativeSummaryContext,
          target,
          indexPublication,
        },
        logLabel: 'setting_md reindex',
      });
      if (summary.publication) return true;
      return writeIndex(summary, indexBaseline);
    },
  };
}

/**
 * Remove a setting doc's derived index rows (closure_entry delete fires the AFTER
 * DELETE trigger clearing entry_fts; entry_vec delete gated on the vec
 * extension; setting_link relation delete clears the doc's materialized
 * linked_entities edges — Story 8.7 §1.4, scoped to source='setting_link' so
 * graph-indexer rows are untouched). Single transaction keeps the derived faces
 * consistent. Used by orphan cleanup.
 *
 * @param projectId  the registry project_id (entry_id namespace prefix).
 * @param settingId  the doc's stable id (entry_id namespace suffix).
 */
export function reindexSettingMdDelete(projectId: string, settingId: string): void {
  const entryId = settingEntryId(projectId, settingId);
  const db = getDb();
  db.transaction(() => {
    const row = db
      .prepare('SELECT project_id,source_kind FROM closure_entry WHERE entry_id=?')
      .get(entryId) as { project_id: string; source_kind: string } | undefined;
    if (row && (row.project_id !== projectId || row.source_kind !== SETTING_MD_SOURCE_KIND)) return;
    db.prepare('DELETE FROM closure_entry WHERE entry_id=? AND project_id=? AND source_kind=?').run(
      entryId,
      projectId,
      SETTING_MD_SOURCE_KIND,
    );

    deleteSettingLinks(db, projectId, entryId);
  })();
}

/**
 * Reindex EVERY setting md doc for a project into the derived `closure_*` index.
 * Mirror closureCraftIndexer.scanAndReindexCraftKb + assetCardsIndexer.reindexAssetCards
 * (scan + orphan cleanup + per-doc reindex + per-project serialization +
 * force-path dim probe), adapted for a project-scoped `settings/` source.
 *
 * Flow:
 * 1. Resolve the REGISTRY project_id via `getProject(path.resolve(projectDir))`
 *    (same namespace `query_story` / `reindexAssetCards` use - NOT `meta.id`),
 *    then `listSettingMdFiles(projectDir)` -> docs.
 * 2. Orphan cleanup: closure_entry rows with (project_id, source_kind='setting_md')
 *    whose entry_id is no longer on disk -> delete. Only `'setting_md'` rows are
 *    touched - project_assets' `'asset_card'` + asset_cards' `'setting_card'`
 *    rows are owned by their own indexers.
 * 3. Per-doc reindex (hash skip + best-effort embed + single WAL txn).
 *
 * Best-effort: a project not yet registered (no registry projectId) returns zero
 * counts without touching the index (the watcher + post-registration open backfill
 * reconcile). Per-doc failures are logged + skipped so one bad doc never aborts
 * the scan. No embedding model -> FTS-only for every doc (does NOT throw - mirror
 * reindexAssetCards; the manual rebuild IPC's `reindexAll` throws first on a
 * no-model state, so this path is only reached when a model IS configured).
 *
 * @returns `reindexed` (docs actually (re)written / re-embedded; hash-skip no-ops
 *   are NOT counted - mirror assetCardsIndexer F1) + `orphaned` (stale derived
 *   rows deleted).
 */
async function runReindexAllSettingMd(
  projectDir: string,
  deps: SettingReindexDeps = {},
): Promise<{ reindexed: number; orphaned: number }> {
  const db = getDb();

  // 1. Resolve the db project_id + source-of-truth docs.
  const projectId = getProject(path.resolve(projectDir))?.projectId;
  if (!projectId) {
    getLogger().warn(
      { projectDir },
      'setting_md reindex: project not registered - skipping (no registry projectId)',
    );
    return { reindexed: 0, orphaned: 0 };
  }

  const sweepSignal = deps.signal ?? deps.nativeSummaryContext?.abortSignal;
  sweepSignal?.throwIfAborted();
  const project = readSettingLinkProject(db, projectDir, projectId);
  const projectBaseline = JSON.stringify(project);
  const inventory = scanSettingMdInventory(project.physicalProjectPath, sweepSignal);
  if (!inventory.complete)
    getLogger().warn(
      {
        projectId,
        documentCount: inventory.documents.length,
        issueCount: inventory.issues.length,
        issues: inventory.issues.slice(0, 8),
      },
      'setting_md reindex: incomplete settings inventory',
    );
  const inventoryBaseline = JSON.stringify(inventory);
  const seen = new Set<string>();
  const files = inventory.documents.filter((document) => {
    if (!document.settingId || !document.source || seen.has(document.settingId)) return false;
    seen.add(document.settingId);
    return true;
  });
  const scannedEntryIds = new Set(files.map((f) => settingEntryId(projectId, f.settingId)));

  // 2. Orphan cleanup (project + setting_md scope only). entry_id is namespaced
  //    `${projectId}:${settingId}`; recover the settingId suffix by slicing past
  //    the projectId prefix + ':' (projectId is a 5-digit registry id with no
  //    ':', so this is safe even if the settingId itself contains ':').
  let orphaned = 0;
  let indexed: Array<{ entry_id: string }>;
  try {
    indexed = db
      .prepare(
        `SELECT entry_id FROM closure_entry WHERE project_id=? AND source_kind='setting_md'
         UNION SELECT entry_id FROM closure_setting_link_document WHERE project_id=?
         UNION SELECT src_entry_id AS entry_id FROM closure_relation WHERE project_id=? AND source='setting_link'`,
      )
      .all(projectId, projectId, projectId) as Array<{ entry_id: string }>;
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), projectId },
      'setting_md reindex: cannot enumerate indexed docs - skipping orphan cleanup',
    );
    indexed = [];
  }
  const orphans = indexed.filter(
    ({ entry_id }) => entry_id.startsWith(`${projectId}:`) && !scannedEntryIds.has(entry_id),
  );
  if (inventory.complete && orphans.length) {
    const assertCleanupCurrent = () => {
      deps.nativeSummaryContext?.abortSignal.throwIfAborted();
      if (JSON.stringify(readSettingLinkProject(db, projectDir, projectId)) !== projectBaseline)
        throw new Error('setting-link-work-changed-during-cleanup');
      if (
        JSON.stringify(
          scanSettingMdInventory(
            project.physicalProjectPath,
            deps.nativeSummaryContext?.abortSignal,
          ),
        ) !== inventoryBaseline
      )
        throw new Error('setting-link-inventory-changed-during-cleanup');
      deps.nativeSummaryContext?.abortSignal.throwIfAborted();
    };
    db.transaction(() => {
      assertCleanupCurrent();
      for (const { entry_id } of orphans) {
        const owner = db
          .prepare('SELECT project_id,source_kind FROM closure_entry WHERE entry_id=?')
          .get(entry_id) as { project_id: string; source_kind: string } | undefined;
        if (
          owner &&
          (owner.project_id !== projectId || owner.source_kind !== SETTING_MD_SOURCE_KIND)
        )
          continue;
        reindexSettingMdDelete(projectId, entry_id.slice(projectId.length + 1));
        orphaned++;
      }
      assertCleanupCurrent();
    })();
  }

  // 3. Force-path dim probe (mirror assetCardsIndexer F2 / BLIND-3=ACCEPT-3): on
  //    a dim-change model swap, ensure entry_vec is rebuilt at the new dim BEFORE
  //    per-doc embedding. setting_md shares entry_vec with project_assets +
  //    asset_cards; a pure-setting_md project (no project_assets / cards) makes
  //    `reindexAll` early-return before its dim probe, so without this the stale
  //    entry_vec degrades every doc re-embed to FTS-only (dim-mismatch guard).
  //    Only on `force` (the authorized model-swap migration path): a normal save
  //    keeps the same model, so a probe would be a wasted embed on every save.
  //    Idempotent `ensureEntryVecDim` no-ops when the dim already matches, so the
  //    rebuild sweep (reindexAll -> reindexAssetCards -> reindexAllSettingMd)
  //    does not double-DROP.
  // 4. Per-doc reindex (hash skip makes unchanged docs a cheap no-op).
  let reindexed = 0;
  for (const { relativePath } of files) {
    await yieldToEventLoop(undefined, sweepSignal ? { signal: sweepSignal } : undefined);
    sweepSignal?.throwIfAborted();
    const filePath = path.join(projectDir, relativePath);
    try {
      if (await reindexSettingMdDocument(projectDir, filePath, deps, inventory)) reindexed++;
    } catch (err) {
      sweepSignal?.throwIfAborted();
      if (deps.nativeSummaryContext?.enhancedArmed || isNativeSummaryControlError(err)) throw err;
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), filePath },
        'setting_md reindex: per-doc reindex failed - continuing',
      );
    }
  }

  sweepSignal?.throwIfAborted();
  if (JSON.stringify(readSettingLinkProject(db, projectDir, projectId)) !== projectBaseline)
    throw new Error('setting-link-work-changed-during-sweep');
  const finalInventory = scanSettingMdInventory(
    project.physicalProjectPath,
    deps.nativeSummaryContext?.abortSignal,
  );
  if (JSON.stringify(finalInventory) !== inventoryBaseline) {
    getLogger().warn(
      {
        projectId,
        documentCount: finalInventory.documents.length,
        issueCount: finalInventory.issues.length,
        issues: finalInventory.issues.slice(0, 8),
      },
      'setting_md reindex: settings inventory changed during incremental sweep',
    );
    throw new Error('setting-link-inventory-changed-during-sweep');
  }

  return { reindexed, orphaned };
}

/** Read a setting md doc's body for the force-path dim probe (best-effort:
 *  unreadable -> empty string). */
/**
 * Per-project serialization wrapper (mirror assetCardsIndexer F5 / EDGE-2). A
 * concurrent backfill + watcher reindex on the same project can race: the
 * backfill reads the doc list once, then slowly iterates embeds; a mid-scan
 * delete + save makes the watcher reindex see the deleted doc as an orphan
 * (correct) while the still-running backfill re-upserts it from its STALE list
 * (resurrects it) until the next save. Serialize same-project reindexes via a
 * module-level in-flight Map: a second call CHAINS onto the prior promise (runs
 * after it settles, re-reading the latest docs) so it never races. This also
 * honors the API-concurrency guard (no parallel embeds per project - memory
 * feedback-api-concurrency-no-parallel).
 *
 * The chain runs the second call AFTER the first settles (fulfilled OR rejected),
 * mirroring withProjectLock's `prev.then(() => op(), () => op())` pattern so a
 * failed prior reindex never dead-locks the queue. The in-flight slot is cleared
 * on settle so a later call starts fresh.
 */
const inflightReindexes = new Map<string, Promise<{ reindexed: number; orphaned: number }>>();

export async function reindexAllSettingMd(
  projectDir: string,
  deps: SettingReindexDeps = {},
): Promise<{ reindexed: number; orphaned: number }> {
  const resolved = path.resolve(projectDir);
  const prior = inflightReindexes.get(resolved);
  const current = prior
    ? prior.then(
        () => runReindexAllSettingMd(resolved, deps),
        () => runReindexAllSettingMd(resolved, deps),
      )
    : runReindexAllSettingMd(resolved, deps);
  inflightReindexes.set(resolved, current);
  const clear = () => {
    if (inflightReindexes.get(resolved) === current) inflightReindexes.delete(resolved);
  };
  void current.then(clear, clear);
  return current;
}
