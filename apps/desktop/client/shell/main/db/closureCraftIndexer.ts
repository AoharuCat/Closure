import {
  qualifyWriterEntries,
  captureVectorSource,
  prepareWriterVectors,
  hasCurrentVectorProjection,
  VECTOR_POLICIES,
  vectorIntegrationDescriptor,
} from './vectorIntegration';
import { vectorDigest } from './vectorStore';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import path from 'node:path';
import {
  normalizeCraftDocType,
  type CraftKbRatingScope,
  type ResolvedModel,
} from '@closure/shared-contracts';
import { requireModelResolutionPort } from '../core/modelResolutionPort';
import { vectorWriterDb as getDb } from './vectorIntegration';
import { EMBED_DIM } from './closureIndexer';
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
import {
  parseCraftMd,
  extractCraftName,
  deriveCraftId,
  normalizeCraftRatingScope,
} from './craftMd';
import {
  getActiveCraftKbLocale,
  getBundledCraftRatingScopes,
  listCraftMdFiles,
} from './craftKbPaths';
// E10.2b Wave 2（F-05）：reindexAllCraft 末尾串接卡 sweep。单向依赖（卡 repository 不 import
// 本模块——dim 读取走 craftVecDim leaf，见该文件头注记）。
import { reindexAllCards } from './closureCraftCardRepository';
import { getLogger } from '../logger';

/**
 * Global craft KB reindex indexer (ADR-3 / Story 2.1). Mirrors `closureIndexer`
 * for the GLOBAL craft reference library. Source of truth = markdown docs under
 * `~/.orison/craft-kb/` (+ bundled seeds); `closure_craft_*` is a DERIVED
 * query/retrieval face that can be dropped + rebuilt from the docs at any time.
 *
 * Differences from closureIndexer: source is a markdown FILE (frontmatter +
 * body), not a `project_assets` row; no `projectId` (global); `craft_type`
 * instead of `entry_type`; no `visibility` (craft docs are all public). The
 * crash-consistency contract (gate G3) is identical: the embed call AND the
 * Story 8.7 summary generate run OUTSIDE any txn, only the closure_craft_*
 * writes are wrapped in a single WAL transaction.
 *
 * Story 8.7 (S4): craft docs are long docs → summary layer (curated /
 * generated one-liner + body-hash fingerprint cache, `docSummary.ts`) + dual
 * vector (#body full text + #identity name+type+summary, design §1.3).
 */

/**
 * Read the current `closure_craft_vec` embedding dimension from the live schema
 * (mirror of `getCurrentVecDim` for the craft table). null when the table is
 * absent (vec extension not loaded, or not yet created).
 *
 * E10.2b Wave 2: implementation moved to the `craftVecDim.ts` leaf (breaks the
 * indexer ↔ card-repository cycle — see that file). Re-exported here so the
 * existing import points (materialIndexer / retrieval side) stay untouched.
 */

export { getCurrentCraftVecDim } from './craftVecDim';

/**
 * Dependency-injection seam (mirrors closureIndexer.ReindexDeps). Tests pass
 * stubs so the DB-integration suite runs (under the Electron ABI) with ZERO
 * network - no real embed / summary endpoint is hit.
 */
export type CraftReindexDeps = {
  /** Resolve the embedding model; null -> FTS-only (pending_embed). Defaults to resolveEmbeddingModel. */
  resolveModel?: () => ResolvedModel | null;
  /** Embed a single body string -> vector. Defaults to a generateEmbeddings wrapper. */
  embed?: (model: ResolvedModel, body: string) => Promise<number[]>;
  /** Resolve the summary model (Story 8.7 §3.1); null -> no LLM summary (graceful).
   *  Defaults to resolveSummaryModel. */
  resolveSummaryModel?: () => ResolvedModel | null;
  /** Global craft documents have no implicit project/run authority. A caller
   *  may supply its actual native context; otherwise generation degrades. */
  nativeSummaryContext?: DocSummaryNativeContext;
  /** Bypass the content-hash skip. Single-doc default false; whole-library default true. */
  force?: boolean;
  /** Cooperative cancellation signal for background scans/rebuilds. */
  signal?: AbortSignal;
};

/**
 * Default embed: one generateEmbeddings call, return the first vector. 30s
 * `AbortSignal.timeout` (mirror closureIndexer.defaultEmbed CR-06).
 */

/**
 * Reindex a single craft md doc into the derived `closure_craft_*` index.
 * Idempotent + content-hash aware (unchanged body -> no-op). Best-effort
 * embedding: no model / failure / dim-mismatch -> FTS-only (pending_embed). Never
 * throws on embed failure (logs + degrades); db write errors propagate.
 *
 * @param filePath  absolute path to the craft md doc.
 * @param sourceKind 'bundled' (read-only seed) or 'user' (writable override).
 */
export async function reindexCraftDoc(
  filePath: string,
  sourceKind: 'bundled' | 'user',
  deps: CraftReindexDeps = {},
): Promise<void> {
  await (await prepareCraftDoc(filePath, sourceKind, deps))?.index();
}

/** Reconstruct only the original writer. The host must requalify its authority. */
export async function prepareCraftSummaryPublication(
  target: Extract<DocSummaryTarget, { kind: 'craft-md' }>,
  context: DocSummaryNativeContext,
): Promise<DocSummaryIndexPublication> {
  const prepared = await prepareCraftDoc(
    target.filePath,
    target.sourceKind,
    { nativeSummaryContext: context },
    target,
  );
  if (!prepared) throw new Error('doc-summary:craft-target-unavailable');
  prepared.assertSourceCurrent();
  return prepared.indexPublication;
}

const ratingScopeMigratedDbs = new WeakSet<object>();

function ensureCraftRatingScopeColumn(db: ReturnType<typeof getDb>): void {
  if (ratingScopeMigratedDbs.has(db as unknown as object)) return;
  try {
    const cols = db.pragma('table_info(closure_craft_entry)') as Array<{ name?: string }>;
    if (Array.isArray(cols) && cols.length > 0 && !cols.some((c) => c.name === 'rating_scope')) {
      db.exec(
        "ALTER TABLE closure_craft_entry ADD COLUMN rating_scope TEXT NOT NULL DEFAULT 'general'",
      );
    }
    ratingScopeMigratedDbs.add(db as unknown as object);
  } catch {
    // Table may not exist yet in minimal mock environments; ignore safely.
  }
}

export function extractCraftRatingScope(rawMarkdown: string): CraftKbRatingScope {
  const { frontmatter } = parseCraftMd(rawMarkdown);
  return normalizeCraftRatingScope(frontmatter.rating_scope);
}

async function prepareCraftDoc(
  filePath: string,
  sourceKind: 'bundled' | 'user',
  deps: CraftReindexDeps,
  savedTarget?: Extract<DocSummaryTarget, { kind: 'craft-md' }>,
) {
  deps.nativeSummaryContext?.abortSignal.throwIfAborted();
  if (deps.signal?.aborted) return;
  const resolveSummary =
    deps.resolveSummaryModel ??
    (requireModelResolutionPort('resolveSummaryModel') as () => ResolvedModel | null);
  const db = getDb();
  ensureCraftRatingScopeColumn(db);

  // 1. Read + parse the craft md doc (source of truth; parseCraftMd strips UTF-8 BOM first).
  const fileName = path.basename(filePath);
  const fileBytes = readFileSync(filePath);
  const fileSha256 = createHash('sha256').update(fileBytes).digest('hex');
  const content = fileBytes.toString('utf8');
  const { frontmatter, body } = parseCraftMd(content);
  const craftId = deriveCraftId(fileName, frontmatter);
  // CR-craft-kb-007: an empty craft_id (`.md` filename + no frontmatter id) is
  // a legal TEXT PK and would collide with every other empty-id doc. The scan
  // path (listCraftMdFiles) already filters these, but a direct reindexCraftDoc
  // call (e.g. a targeted watcher event) must also skip + warn, never index.
  if (!craftId) {
    getLogger().warn(
      { filePath },
      'craft reindex: doc derives to an empty craft_id - skipping (no stable PK)',
    );
    return;
  }
  // Dual-track isolation lock: a user doc/overlay overriding a bundled `adult_only`
  // craft doc can NEVER downgrade its indexed `rating_scope` to `general`.
  const parsedRatingScope: CraftKbRatingScope = normalizeCraftRatingScope(frontmatter.rating_scope);
  const ratingScope: CraftKbRatingScope =
    sourceKind === 'user' &&
    parsedRatingScope !== 'adult_only' &&
    getBundledCraftRatingScopes().get(craftId) === 'adult_only'
      ? 'adult_only'
      : parsedRatingScope;
  const craftType = normalizeCraftDocType(frontmatter.craft_type);
  const name = extractCraftName(body) ?? frontmatter.title ?? craftId;
  const bodyText = body;
  // CR-craft-kb-012: persist frontmatter tags (JSON array) + source (provenance).
  const tagsJson = frontmatter.tags ? JSON.stringify(frontmatter.tags) : null;
  const sourceText = frontmatter.source ?? null;

  // 2. Content hash for diff/skip. CR-craft-kb-005: the hash includes the
  //    FRONTMATTER (id / craft_type / source / tags / summary / rating_scope), not just bodyText.
  const hashPayload = JSON.stringify({
    id: craftId,
    craft_type: craftType,
    source: sourceText,
    tags: frontmatter.tags ?? [],
    summary: frontmatter.summary ?? null,
    rating_scope: ratingScope,
    body: bodyText,
  });
  const hash = createHash('sha256').update(hashPayload).digest('hex');

  // 3. Content-hash skip: body unchanged AND a vector landed -> FTS fresh, vec
  //    preserved. A pending_embed entry (null hash) is retried. `force`
  //    (reindexAllCraft) bypasses the skip on a model/dim swap.
  const existing = db
    .prepare(
      'SELECT content_hash, summary_text, summary_source, summary_hash FROM closure_craft_entry WHERE craft_id=?',
    )
    .get(craftId) as
    | {
        content_hash: string | null;
        summary_text: string | null;
        summary_source: string | null;
        summary_hash: string | null;
      }
    | undefined;
  if (
    !savedTarget &&
    !(deps.nativeSummaryContext?.enhancedArmed && frontmatter.summary === undefined) &&
    !deps.force &&
    existing?.content_hash === hash &&
    (await hasCurrentVectorProjection('craft', craftId, VECTOR_POLICIES.craft)) &&
    (await qualifyWriterEntries('craft', [craftId])).length === 1
  )
    return;

  const readProjection = () =>
    db.prepare('SELECT * FROM closure_craft_entry WHERE craft_id=?').get(craftId);
  const readBaseline = (): DocSummaryIndexBaseline => ({
    projection: JSON.stringify(readProjection() ?? null),
    vectors: JSON.stringify(
      db
        .prepare(
          "SELECT * FROM closure_vector_payload WHERE lane='craft' AND owner_kind='craft' AND entry_id=? AND owner_hash IS NOT NULL AND retired=0 ORDER BY payload_key",
        )
        .all(craftId),
    ),
  });
  const baseline = readBaseline();
  const source = await captureVectorSource(null, [], {
    kind: 'file',
    root: path.dirname(filePath),
    relative: path.basename(filePath),
    digest: vectorDigest(content),
    craftId,
    sourceKind,
  });
  const assertSourceCurrent = () => {
    deps.nativeSummaryContext?.abortSignal.throwIfAborted();
    if (
      !source.current() ||
      createHash('sha256').update(readFileSync(filePath)).digest('hex') !== fileSha256
    )
      throw new Error('doc-summary:craft-source-changed');
  };
  const target: Extract<DocSummaryTarget, { kind: 'craft-md' }> = {
    version: 1,
    kind: 'craft-md',
    craftId,
    sourceKind,
    filePath: path.resolve(filePath),
    relativePath: path.basename(filePath),
    fileSha256,
    bodySha256: createHash('sha256').update(bodyText).digest('hex'),
    assemblyHash: hash,
    baseline: savedTarget?.baseline ?? baseline,
    baselineSha256: vectorDigest(savedTarget?.baseline ?? baseline),
    source: JSON.stringify(source),
  };
  if (savedTarget && vectorDigest(target) !== vectorDigest(savedTarget))
    throw new Error('doc-summary:craft-target-changed');
  assertSourceCurrent();
  const writeIndex = async (
    summary: ResolvedDocSummary,
    expected: DocSummaryIndexBaseline,
  ): Promise<boolean> => {
    if (deps.signal?.aborted) return false;
    const identityText = buildIdentityText(name, craftType, summary.text);
    const prepared = await prepareWriterVectors(source, VECTOR_POLICIES.craft, hash, [
      {
        entryId: craftId,
        vectorId: `${craftId}#body`,
        kind: 'body',
        title: '',
        text: bodyText,
        occurrence: 'body',
      },
      {
        entryId: craftId,
        vectorId: `${craftId}#identity`,
        kind: 'identity',
        title: '',
        text: identityText,
        occurrence: 'identity',
      },
    ]);
    try {
      let published = false;
      const bodyVec = prepared.vectors?.[0] ?? null;
      const identityVec = prepared.vectors?.[1] ?? null;
      const modelId = prepared.modelId;
      // 6. Single WAL transaction: closure_craft_entry upsert (trigger syncs
      //    closure_craft_fts) + closure_craft_vec delete-then-insert (both vector
      //    kinds). vec0 gated on the sqlite-vec extension being loaded.
      db.transaction(() => {
        assertSourceCurrent();
        prepared.assertCurrent();
        if (
          JSON.stringify(readProjection() ?? null) !== expected.projection ||
          readBaseline().vectors !== expected.vectors
        )
          return;
        if (!prepared.vectors && existing?.content_hash === hash) {
          db.prepare(`UPDATE closure_craft_entry SET craft_type=?,source_kind=?,name=?,body_text=?,tags=?,source=?,
            rating_scope=?,summary_text=?,summary_source=?,summary_hash=? WHERE craft_id=?`).run(
            craftType,
            sourceKind,
            name,
            bodyText,
            tagsJson,
            sourceText,
            ratingScope,
            summary.text,
            summary.source,
            summary.hash,
            craftId,
          );
          prepared.publish(hash);
          published = true;
          return;
        }

        db.prepare(
          `INSERT INTO closure_craft_entry
             (craft_id, craft_type, source_kind, name, body_text, tags, source, rating_scope,
              summary_text, summary_source, summary_hash, content_hash, model, dim, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
           ON CONFLICT(craft_id) DO UPDATE SET
             craft_type=excluded.craft_type,
             source_kind=excluded.source_kind,
             name=excluded.name,
             body_text=excluded.body_text,
             tags=excluded.tags,
             source=excluded.source,
             rating_scope=excluded.rating_scope,
             summary_text=excluded.summary_text,
             summary_source=excluded.summary_source,
             summary_hash=excluded.summary_hash,
             content_hash=excluded.content_hash,
             model=excluded.model,
             dim=excluded.dim,
             updated_at=datetime('now')`,
        ).run(
          craftId,
          craftType,
          sourceKind,
          name,
          bodyText,
          tagsJson,
          sourceText,
          ratingScope,
          summary.text,
          summary.source,
          summary.hash,
          // pending_embed: write the hash ONLY when the full vector set landed
          // (mirror CR-03; dual-vector = both vectors, all-or-nothing).
          bodyVec && identityVec ? hash : null,
          modelId,
          bodyVec && identityVec ? bodyVec.length : null,
        );

        // CR-craft-kb-009: ALWAYS delete the existing closure_craft_vec rows for
        // this craft_id (even when the vectors failed / mismatched), THEN insert
        // only when fresh vectors landed. Without the unconditional delete, a
        // transient embed failure on an EDITED doc would leave a stale vector that
        // KNN-matches OLD content JOINed to the NEW body_text just written above.
        // Story 8.7 §1.3: the delete is by craft_id (ALL vector kinds — #body +
        // #identity), the multi-vector PK is vector_id. Gated on the vec extension
        // so a no-vec build skips cleanly.
        prepared.publish(hash);
        published = true;
      })();
      assertSourceCurrent();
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
      const row = readProjection() as { content_hash: string | null } | undefined;
      if (
        !row ||
        (await qualifyWriterEntries('craft', [craftId], deps.nativeSummaryContext?.abortSignal))
          .length !== 1
      )
        return false;
      return (
        row.content_hash === null ||
        (await hasCurrentVectorProjection('craft', craftId, VECTOR_POLICIES.craft))
      );
    },
  });
  return {
    target,
    indexPublication,
    assertSourceCurrent,
    async index() {
      const summary = await resolveDocSummary({
        curated: frontmatter.summary,
        body: bodyText,
        existing,
        resolveModel: resolveSummary,
        nativeRoute: deps.nativeSummaryContext && {
          projectPath: deps.nativeSummaryContext.projectPath,
          docKey: craftId,
          context: deps.nativeSummaryContext,
          target,
          indexPublication,
        },
        logLabel: 'craft reindex',
      });
      if (!summary.publication) await writeIndex(summary, baseline);
    },
  };
}

/**
 * Remove a craft doc's derived index rows. closure_craft_entry delete fires the
 * AFTER DELETE trigger (clears closure_craft_fts); closure_craft_vec delete is
 * gated on the vec extension and removes ALL of the doc's vector kinds (#body +
 * #identity — Story 8.7 multi-vector, WHERE craft_id covers both rows). Single
 * transaction keeps the three faces consistent.
 */
export function reindexCraftDelete(craftId: string): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare('DELETE FROM closure_craft_entry WHERE craft_id=?').run(craftId);
  })();
}

/**
 * Rebuild the ENTIRE craft vector index under the resolved embedding model
 * (mirror of `reindexAll` - Path B model swap). vec0 dim is fixed at CREATE time;
 * a dim change DROPs + reCREATEs `closure_craft_vec`. Re-embeds every craft doc
 * (force=true bypasses the hash skip). Unlike single-doc `reindexCraftDoc`, this
 * REQUIRES a configured embedding model (the user explicitly asked to switch).
 *
 * E10.2b Wave 2（F-05）：末尾串接 **reindexAllCards sweep**——手艺卡 #claim 向量路在同一
 * DROP+清 hash 点位之后重嵌全部卡（含 pending/rejected——去重面常驻全卡），entry 检索行按卡
 * 状态重建。卡行不能两条路都没有（8.7/10.1 同款教训）：上方结构重建的 `UPDATE ... SET
 * content_hash = NULL WHERE model IS NOT NULL` 天然连带卡 entry 行（同表），sweep 必须在同一次
 * 调用内把重嵌补回。craft KB 零文档但有卡的形态（两百份语料先行蒸馏、未挂任何 doc）：探针
 * 体回退到首个卡 condensed，避免早退把卡 sweep 一并跳过。
 *
 * F1：结构自愈段（探维度 + 缺表/维度不符 → DROP+reCREATE + 清 hash 联动）在「无文件无卡」
 * 早退**之前**跑——craft KB 零文档零卡时 closure_craft_entry 里仍可能住着材料 chunk 行
 * （全局材料车道同表共栖），早退会把整表锁死在旧维度：材料行重嵌全被维度门拒收，「重建
 * Craft KB」永远修不好降级横幅。维度一致且表在 → 零重建零写零清（不做每次空轮 DROP）；
 * 迁移完成后零文件零卡 → 原样早退。代价：空库也走一次探测 embed——维度一致性只能实测。
 *
 * @returns `reindexed` (success count), `dimChanged`, `newDim` (null when no docs and
 *   no structural repair happened), `cardsReembedded` (E10.2b additive — card sweep success count).
 */
export async function reindexAllCraft(deps: CraftReindexDeps = {}): Promise<{
  reindexed: number;
  dimChanged: boolean;
  newDim: number | null;
  cardsReembedded: number;
}> {
  deps.nativeSummaryContext?.abortSignal.throwIfAborted();
  if (deps.signal?.aborted)
    return {
      reindexed: 0,
      dimChanged: false,
      newDim: vectorIntegrationDescriptor()?.dimension ?? null,
      cardsReembedded: 0,
    };
  const scanLocale = getActiveCraftKbLocale();
  let reindexed = 0;
  for (const { filePath, sourceKind, craftId } of listCraftMdFiles()) {
    await yieldToEventLoop();
    deps.nativeSummaryContext?.abortSignal.throwIfAborted();
    if (deps.signal?.aborted) break;
    if (getActiveCraftKbLocale() !== scanLocale) {
      getLogger().info(
        { scanLocale, activeLocale: getActiveCraftKbLocale() },
        'craft reindexAll: active locale changed mid-sweep - yielding cleanly to latest locale',
      );
      break;
    }
    try {
      await reindexCraftDoc(filePath, sourceKind, { ...deps, force: deps.force ?? true });
      if (await hasCurrentVectorProjection('craft', craftId, VECTOR_POLICIES.craft)) reindexed++;
    } catch (error) {
      deps.nativeSummaryContext?.abortSignal.throwIfAborted();
      if (deps.signal?.aborted) break;
      if (getActiveCraftKbLocale() !== scanLocale) {
        getLogger().info(
          { scanLocale, activeLocale: getActiveCraftKbLocale() },
          'craft reindexAll: active locale changed mid-doc - stopping stale sweep cleanly',
        );
        break;
      }
      if (deps.nativeSummaryContext?.enhancedArmed || isNativeSummaryControlError(error))
        throw error;
      getLogger().warn({ err: String(error), filePath }, 'craft writer remains pending');
    }
  }
  deps.nativeSummaryContext?.abortSignal.throwIfAborted();
  if (deps.signal?.aborted || getActiveCraftKbLocale() !== scanLocale)
    return {
      reindexed,
      dimChanged: false,
      newDim: vectorIntegrationDescriptor()?.dimension ?? null,
      cardsReembedded: 0,
    };
  const cardsReembedded = await reindexAllCards({ signal: deps.signal });
  deps.nativeSummaryContext?.abortSignal.throwIfAborted();
  return {
    reindexed,
    dimChanged: false,
    newDim: vectorIntegrationDescriptor()?.dimension ?? null,
    cardsReembedded,
  };
}
/**
 * Scan both craft KB dirs (bundled + user, user-priority merge), diff against the
 * indexed set, and incrementally reindex new/changed docs + delete orphans
 * (mirror of the on-save reindex hook, but for the global craft dir). Best-effort:
 * ordinary per-doc failures are logged + skipped. Native control denials and
 * armed goal failures stop the batch instead of continuing more work.
 * Called fire-and-forget on app startup (never block app launch on a reindex).
 */
export async function scanAndReindexCraftKb(deps?: CraftReindexDeps): Promise<void> {
  deps?.nativeSummaryContext?.abortSignal.throwIfAborted();
  if (deps?.signal?.aborted) return;
  const scanLocale = getActiveCraftKbLocale();
  const db = getDb();
  const files = listCraftMdFiles();
  const scannedCraftIds = new Set(files.map((f) => f.craftId));

  // Delete orphans: indexed craft_ids no longer present on disk.
  // ⚠️ Story 10.1 Wave C（F-01）：closure_craft_entry 现与材料 chunk 行同表共存
  // （source_kind='material_chunk'，materialIndexer 写入，craft_id = `mat:...` 不在
  // craft KB 扫描集内）。orphan 枚举/删除谓词必须排除它们——否则每次启动扫描/重扫会把
  // 材料索引当 orphan 全删。**用 `!= 'material_chunk'` 而非 `= 'craft_md'`**：生产
  // source_kind 值域是 'bundled'|'user'（reindexCraftDoc 写入侧），'craft_md' 仅是 schema
  // DEFAULT 零行持有——`= 'craft_md'` 会清不掉任何行；`!=` 排除式对未来 craft kind 也稳
  // （新 craft kind 仍由本扫描管理）。
  // ⚠️ E10.2b Wave 2（F-01 三犯防御）：手艺卡 entry 行（source_kind='craft_card'，craft_id =
  // `card:...` 前缀，卡 repository 写入）同不在此扫描的领地——卡行生命周期归卡索引器（verify 写/
  // reject 删/降级删）。**排除式值域同步扩**：NOT IN ('material_chunk','craft_card')。卡行是
  // db 真相源的派生检索面（无盘上文件对应），按「不在扫描集」判 orphan 会把已核卡的检索行
  // 在每次启动时全删（8.7/10.1 同款教训第三犯防御，值域按生产写点核实在先）。
  let indexed: Array<{ craft_id: string }>;
  try {
    indexed = db
      .prepare(
        "SELECT craft_id FROM closure_craft_entry WHERE source_kind NOT IN ('material_chunk','craft_card')",
      )
      .all() as Array<{ craft_id: string }>;
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err) },
      'craft KB scan: cannot enumerate indexed docs - skipping orphan cleanup',
    );
    indexed = [];
  }
  let orphanChecked = 0;
  for (const { craft_id } of indexed) {
    if (orphanChecked > 0 && orphanChecked % 8 === 0) {
      await yieldToEventLoop();
      deps?.nativeSummaryContext?.abortSignal.throwIfAborted();
      if (deps?.signal?.aborted || getActiveCraftKbLocale() !== scanLocale) return;
    }
    orphanChecked += 1;
    if (!scannedCraftIds.has(craft_id)) {
      try {
        reindexCraftDelete(craft_id);
      } catch (err) {
        getLogger().warn(
          { err: err instanceof Error ? err.message : String(err), craftId: craft_id },
          'craft KB scan: orphan delete failed - continuing',
        );
      }
    }
  }

  // Reindex new/changed docs (hash-skip makes unchanged docs a no-op).
  for (const { filePath, sourceKind } of files) {
    await yieldToEventLoop();
    deps?.nativeSummaryContext?.abortSignal.throwIfAborted();
    if (deps?.signal?.aborted) return;
    if (getActiveCraftKbLocale() !== scanLocale) {
      getLogger().info(
        { scanLocale, activeLocale: getActiveCraftKbLocale() },
        'craft KB scan: active locale changed mid-scan - yielding cleanly to latest locale',
      );
      return;
    }
    try {
      await reindexCraftDoc(filePath, sourceKind, deps);
    } catch (err) {
      deps?.nativeSummaryContext?.abortSignal.throwIfAborted();
      if (deps?.signal?.aborted) return;
      if (getActiveCraftKbLocale() !== scanLocale) {
        getLogger().info(
          { scanLocale, activeLocale: getActiveCraftKbLocale() },
          'craft KB scan: active locale changed mid-doc - stopping stale scan cleanly',
        );
        return;
      }
      if (deps?.nativeSummaryContext?.enhancedArmed || isNativeSummaryControlError(err)) throw err;
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), filePath },
        'craft KB scan: reindex failed - continuing',
      );
    }
  }
  deps?.nativeSummaryContext?.abortSignal.throwIfAborted();
}

// Re-export EMBED_DIM for craft tests that build unit 1024-dim vectors (mirror
// closureIndexer.EMBED_DIM usage in closureRetrieval.test.ts).
export { EMBED_DIM };
