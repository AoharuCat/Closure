/**
 * Story 6.4 D2 relation 图遍历召回臂物化（mirror assetCardsIndexer reindex 模式）。
 *
 * 物化 project.yaml relationship_graph.edges → closure_relation 派生索引。edge.from/to 是 node id
 * （非 assetCardId），经 graph.nodes[] 解析成 src/tgt_entry_id（对齐 closure_entry.entry_id）。
 *
 * 结构索引（不 embed/FTS，design §3.1）——全量替换（删旧+插新，幂等）+ WAL transaction。
 * 可 drop 重建（派生索引，source of truth = project.yaml relationship_graph）。
 *
 * 范式判据（ADR-3）：物化 = 纯代码汇编（yaml → 派生索引），无 LLM/无语义裁判。
 *
 * Story 8.7 §1.4（两写者共存）：closure_relation 现有两个写者——本索引器（source='graph'）与
 * settingMdIndexer（source='setting_link'，frontmatter linked_entities 物化）。本函数的全量替换
 * scope 收窄到 `source='graph'`（含空 graph 清空路径）——graph 替换绝不清 setting_link 行，反之
 * setting_md 的 per-doc 替换也不清 graph 行（scope 隔离错=互相清边，implement.md 风险注记）。
 * query_relations BFS 读全边零改动（seed 可为 setting entry，closure_entry JOIN 已覆盖）。
 */
import type Database from 'better-sqlite3';
import { readNativeChapterProjectDocumentWithSha } from '@closure/storage-engine/fs/nativeProjectDocument';
import {
  assetCardsSchema,
  detectConservativeRatingScope,
  isAdultOnlyAssetCard,
  relationshipGraphSchema,
  type RatingScope,
  type RelationshipGraph,
} from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import { getLogger } from '@closure/shell-core/logger';
import { assertRelationIndexBasisCurrent, captureRelationIndexBasis } from './relationIndexBasis';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';
import { registeredAssetEntryId } from '@closure/storage-engine/db/registeredAssetIdentity';

/** Existing card IDs win; only actual registered-file IDs enter the asset domain. */
export function registeredRelationAssets(
  db: Database.Database,
  projectId: string,
  cards: unknown,
): Set<string> {
  const cardIds = new Set(assetCardsSchema.parse(cards ?? []).map((card) => card.id));
  const rows = db
    .prepare('SELECT asset_id FROM project_assets WHERE project_id=? ORDER BY asset_id')
    .all(projectId) as Array<{ asset_id: string }>;
  return new Set(rows.map((row) => row.asset_id).filter((id) => !cardIds.has(id)));
}
export function ensureClosureRelationRatingScopeColumn(db: Database.Database): void {
  if (!db.open || db.readonly) return;
  const cols = db.pragma('table_info(closure_relation)') as Array<{ name: string }>;
  if (cols.length > 0 && !cols.some((c) => c.name === 'rating_scope')) {
    db.exec("ALTER TABLE closure_relation ADD COLUMN rating_scope TEXT NOT NULL DEFAULT 'general'");
  }
}

function isAdultGraphRecord(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const rec = raw as Record<string, unknown>;
  if (
    rec.ratingScope === 'adult_only' ||
    rec.rating_scope === 'adult_only' ||
    rec.adultOnly === true ||
    rec.adult_only === true ||
    rec.distributionMode === 'internal_unlocked'
  ) {
    return true;
  }
  const textParts = [rec.label, rec.description, rec.note, rec.summary, rec.originalRelationType]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join('\n');
  return (
    textParts.length > 0 && detectConservativeRatingScope({ text: textParts }) === 'adult_only'
  );
}

export function relationGraphRows(
  graph: RelationshipGraph | undefined,
  projectId: string,
  assets: ReadonlySet<string> = new Set(),
  adultIds: ReadonlySet<string> = new Set(),
) {
  const nodeToCard = new Map<string, string>();
  const nodeIsAdult = new Set<string>();
  const nodeIds = new Set<string>();
  for (const node of graph?.nodes ?? []) {
    if (nodeIds.has(node.id)) throw new Error('duplicate-relation-node-id');
    nodeIds.add(node.id);
    if (isAdultGraphRecord(node)) nodeIsAdult.add(node.id);
    if (node.id && node.assetCardId) {
      const resolvedId = assets.has(node.assetCardId)
        ? registeredAssetEntryId(projectId, node.assetCardId)
        : node.assetCardId;
      nodeToCard.set(node.id, resolvedId);
      if (adultIds.has(node.assetCardId) || adultIds.has(resolvedId)) nodeIsAdult.add(node.id);
    }
  }
  const edgeIds = new Set<string>();
  const rows = new Map<
    string,
    {
      relation_id: string;
      src_entry_id: string;
      tgt_entry_id: string;
      relation_type: string;
      polarity: string | null;
      visibility: string | null;
      strength: number | null;
      source_refs: string;
      rating_scope: RatingScope;
    }
  >();
  for (const e of graph?.edges ?? []) {
    if (edgeIds.has(e.id)) throw new Error('duplicate-relation-id');
    edgeIds.add(e.id);
    if (
      (graph?.nodes.filter((node) => node.id === e.from).length ?? 0) !== 1 ||
      (graph?.nodes.filter((node) => node.id === e.to).length ?? 0) !== 1
    )
      continue;
    const src = nodeToCard.get(e.from),
      tgt = nodeToCard.get(e.to);
    if (!src || !tgt) continue;
    const rating_scope: RatingScope =
      nodeIsAdult.has(e.from) ||
      nodeIsAdult.has(e.to) ||
      adultIds.has(src) ||
      adultIds.has(tgt) ||
      isAdultGraphRecord(e)
        ? 'adult_only'
        : 'general';
    const id = `${projectId}:graph:${e.id}`;
    rows.set(id, {
      relation_id: id,
      src_entry_id: src,
      tgt_entry_id: tgt,
      relation_type:
        e.relationType === 'custom' ? (e.originalRelationType ?? e.relationType) : e.relationType,
      polarity: e.polarity ?? null,
      visibility: e.visibility ?? null,
      strength: e.strength ?? null,
      source_refs: JSON.stringify(e.sourceRefs ?? []),
      rating_scope,
    });
  }
  return [...rows.values()];
}

/**
 * 物化 relationship_graph → closure_relation（全量替换 per project：删旧 + 插新，幂等）。
 *
 * @param graph      relationship_graph creative field（nodes + edges）。undefined/空 → 清空该
 *                   项目的 graph 侧索引行（source='setting_link' 行不受影响）。
 * @param projectId  项目 scope。
 * @returns          写入的 edge 数（解析失败 / 空 graph → 0）。
 */
export function reindexRelationGraph(
  graph: RelationshipGraph | undefined,
  projectId: string,
  signal?: AbortSignal,
): number {
  signal?.throwIfAborted();
  const db = getDb();
  ensureClosureRelationRatingScopeColumn(db);
  const basis = captureRelationIndexBasis(projectId, graph);
  const sourcePath = getProjectById(projectId)?.path;
  // 无 graph / 无 edges → 清空该项目 graph 侧旧 relation（派生索引一致性：graph 删空时
  // graph 索引也空；setting_link 行归 settingMdIndexer 管，不动）。
  if (!graph || !Array.isArray(graph.edges) || graph.edges.length === 0) {
    if (basis && sourcePath) assertRelationIndexBasisCurrent(sourcePath, projectId, basis);
    signal?.throwIfAborted();
    db.prepare("DELETE FROM closure_relation WHERE project_id = ? AND source = 'graph'").run(
      projectId,
    );
    return 0;
  }
  const cards = sourcePath
    ? (readNativeChapterProjectDocumentWithSha(sourcePath).doc.asset_cards ?? [])
    : [];
  const adultIds = new Set<string>();
  for (const rawCard of Array.isArray(cards) ? cards : []) {
    if (
      rawCard &&
      typeof rawCard === 'object' &&
      typeof (rawCard as { id?: unknown }).id === 'string' &&
      isAdultOnlyAssetCard(rawCard as Record<string, unknown>, null)
    ) {
      adultIds.add((rawCard as { id: string }).id);
    }
  }
  try {
    const entryCols = db.pragma('table_info(closure_entry)') as Array<{ name: string }>;
    if (entryCols.some((c) => c.name === 'rating_scope')) {
      for (const r of db
        .prepare(
          "SELECT entry_id FROM closure_entry WHERE project_id=? AND rating_scope='adult_only'",
        )
        .all(projectId) as Array<{ entry_id: string }>) {
        adultIds.add(r.entry_id);
      }
    }
  } catch {
    /* ignore in minimal test schemas */
  }
  const assets = sourcePath ? registeredRelationAssets(db, projectId, cards) : new Set<string>();
  const rows = relationGraphRows(graph, projectId, assets, adultIds);

  let written = 0;
  // WAL transaction：删旧 + 插新（全量替换，幂等——mirror craft indexer rebuild 模式）。
  // 替换 scope 限定 source='graph'（Story 8.7 §1.4 两写者隔离）。
  db.transaction(() => {
    db.prepare("DELETE FROM closure_relation WHERE project_id = ? AND source = 'graph'").run(
      projectId,
    );
    const stmt = db.prepare(`
      INSERT INTO closure_relation
        (relation_id, project_id, src_entry_id, tgt_entry_id, relation_type,
         polarity, visibility, strength, source_refs, source, rating_scope, basis_json, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?, 'graph', ?, ?, datetime('now'))
      ON CONFLICT(relation_id) DO UPDATE SET
        src_entry_id=excluded.src_entry_id, tgt_entry_id=excluded.tgt_entry_id,
        relation_type=excluded.relation_type, polarity=excluded.polarity,
        visibility=excluded.visibility, strength=excluded.strength,
        source_refs=excluded.source_refs, source=excluded.source,
        rating_scope=excluded.rating_scope, basis_json=excluded.basis_json, updated_at=datetime('now')
    `);
    for (const row of rows) {
      signal?.throwIfAborted();
      stmt.run(
        row.relation_id,
        projectId,
        row.src_entry_id,
        row.tgt_entry_id,
        row.relation_type,
        row.polarity,
        row.visibility,
        row.strength,
        row.source_refs,
        row.rating_scope,
        basis === null ? null : JSON.stringify(basis),
      );
      written += 1;
    }
    if (basis && sourcePath) assertRelationIndexBasisCurrent(sourcePath, projectId, basis);
    if (
      sourcePath &&
      JSON.stringify([...registeredRelationAssets(db, projectId, cards)]) !==
        JSON.stringify([...assets])
    )
      throw new Error('relation-asset-source-changed');
    signal?.throwIfAborted();
  })();

  if (written < graph.edges.length) {
    getLogger().warn(
      { projectId, total: graph.edges.length, written, skipped: graph.edges.length - written },
      'relation indexer: skipped edges with unresolved node→assetCardId (orphan nodes missing assetCardId)',
    );
  }
  return written;
}

/** Called only inside an asset writer transaction after proving the old projection's exact original owner. */
export function migrateRegisteredAssetRelations(
  db: Database.Database,
  projectId: string,
  previous: string,
  next: string,
): void {
  const project = getProjectById(projectId);
  if (!project?.path) throw new Error('relation-source-project-unavailable');
  const read = readNativeChapterProjectDocumentWithSha(project.path),
    document = read.doc;
  const cards = new Set(assetCardsSchema.parse(document.asset_cards ?? []).map((card) => card.id));
  const graph =
    document.relationship_graph === undefined
      ? undefined
      : relationshipGraphSchema.parse(document.relationship_graph);
  const basis = captureRelationIndexBasis(projectId, graph);
  if (basis && JSON.stringify(read.source) !== JSON.stringify(basis.file))
    throw new Error('relation-source-file-changed');
  const expected = new Map(
    relationGraphRows(graph, projectId).map(({ rating_scope: _rs, ...row }) => [
      row.relation_id,
      row,
    ]),
  );
  const rows = db
    .prepare(`SELECT relation_id,src_entry_id,tgt_entry_id,relation_type,polarity,visibility,strength,source_refs
    FROM closure_relation WHERE project_id=? AND source='graph' AND (src_entry_id=? OR tgt_entry_id=?)`)
    .all(projectId, previous, previous) as Array<
    Omit<ReturnType<typeof relationGraphRows>[number], 'rating_scope'>
  >;
  const update = db.prepare(`UPDATE closure_relation SET
    src_entry_id=CASE WHEN src_entry_id=? THEN ? ELSE src_entry_id END,
    tgt_entry_id=CASE WHEN tgt_entry_id=? THEN ? ELSE tgt_entry_id END,
    basis_json=NULL,updated_at=datetime('now') WHERE project_id=? AND relation_id=? AND source='graph'`);
  for (const row of rows) {
    // An explicit creative-card source owns its matching graph row, even if a
    // legacy asset projection occupied the same spelling. Manual asset edges do not inherit it.
    if (
      cards.has(previous) &&
      JSON.stringify(row) === JSON.stringify(expected.get(row.relation_id))
    )
      continue;
    update.run(previous, next, previous, next, projectId, row.relation_id);
  }
  // Migrated bytes no longer match the old derivation. Only the original producer
  // can rebuild that proof. Setting-link rows keep their independent business-source authority.
  if (basis) assertRelationIndexBasisCurrent(project.path, projectId, basis);
}
