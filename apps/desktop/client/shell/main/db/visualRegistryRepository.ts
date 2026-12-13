/**
 * Wave 9B · Unified Visual Asset Registry Repository
 *
 * Manages the 3 additive SQLite tables in `projects.db`:
 *   1. `closure_visual_assets`      — SHA-256 deduplicated visual assets with `rating_scope` dual-rail isolation
 *   2. `closure_visual_derivations` — directed parent -> child derivation edges (branch/inpaint/outpaint/upscale/etc.)
 *   3. `closure_visual_asset_uses`  — bidirectional backlinks connecting assets to covers, cards, stages, disguises, scenes, chapters, Atlas maps/landmarks
 *
 * Also provides idempotent migration from legacy project asset stores (Studio `workbench.json`,
 * `project_assets`, `maps/atlas.json`, and `project.yaml` cover_image) and complete per-project purge.
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  MediaUseTarget,
  VisualAssetRecord,
  VisualContentRail,
} from '@closure/shared-contracts';
import { getDb } from './index';

export interface VisualDerivationEdge {
  derivationId: string;
  projectId: string;
  parentAssetId: string;
  childAssetId: string;
  derivationKind: VisualAssetRecord['derivationKind'];
  operationId: string | null;
  paramsJson: string | null;
  createdAt: string;
}

export interface VisualAssetUseRecord {
  useId: string;
  projectId: string;
  assetId: string;
  targetKind: MediaUseTarget['kind'];
  subjectId: string;
  slot: string;
  stageId: string | null;
  personaId: string | null;
  passageAnchorHash: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertVisualAssetInput {
  assetId?: string;
  projectId: string;
  sha256: string;
  relativePath: string;
  mimeType: VisualAssetRecord['mimeType'];
  byteLength: number;
  width: number;
  height: number;
  originKind?: VisualAssetRecord['originKind'];
  parentAssetId?: string | null;
  derivationKind?: VisualAssetRecord['derivationKind'];
  recipeId?: string | null;
  stylePackId?: string | null;
  sourceHash?: string | null;
  promptFingerprint?: string | null;
  ratingScope?: VisualContentRail;
  blurOverride?: VisualAssetRecord['blurOverride'];
  metadataSource?: VisualAssetRecord['metadataSource'];
  seed?: number | null;
  metadataJson?: string | null;
  deletedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
  /** When true (default), returns existing active asset with identical `(project_id, sha256)`. */
  deduplicateBySha256?: boolean;
  /** Optional operationId recorded on auto-created derivation edge when `parentAssetId` is set. */
  operationId?: string | null;
}

export interface UpsertVisualAssetResult {
  asset: VisualAssetRecord;
  deduplicated: boolean;
}

export interface BindVisualAssetUseInput {
  useId?: string;
  projectId: string;
  assetId: string;
  target: MediaUseTarget;
  revision?: number;
}

export interface ListVisualAssetsOptions {
  includeDeleted?: boolean;
  allowedRail?: VisualContentRail;
  projectAdultRailEnabled?: boolean;
  originKind?: VisualAssetRecord['originKind'];
  limit?: number;
}

export interface VisualDerivationTree {
  rootAssetId: string;
  targetAssetId: string;
  ancestors: VisualAssetRecord[];
  descendants: VisualAssetRecord[];
  edges: VisualDerivationEdge[];
}

export interface LegacyVisualMigrationSummary {
  projectId: string;
  migratedAssets: number;
  deduplicatedAssets: number;
  migratedUses: number;
  sourcesScanned: string[];
}

export interface PurgeVisualRegistryResult {
  totalDeletedRows: number;
  deletedByTable: Record<string, number>;
}

function normalizePosixRelPath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
}

function hasTable(db: ReturnType<typeof getDb>, tableName: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ? LIMIT 1")
      .get(tableName),
  );
}

function rowToVisualAsset(row: Record<string, unknown>): VisualAssetRecord {
  const rail: VisualContentRail = row.rating_scope === 'adult_only' ? 'adult_only' : 'general';
  return {
    assetId: String(row.asset_id),
    projectId: String(row.project_id),
    sha256: String(row.sha256),
    relativePath: String(row.relative_path),
    mimeType: (row.mime_type === 'image/jpeg' || row.mime_type === 'image/webp'
      ? row.mime_type
      : 'image/png') as VisualAssetRecord['mimeType'],
    byteLength: Number(row.byte_length ?? 0),
    width: Math.max(1, Number(row.width ?? 1)),
    height: Math.max(1, Number(row.height ?? 1)),
    originKind: String(row.origin_kind ?? 'imported') as VisualAssetRecord['originKind'],
    parentAssetId: typeof row.parent_asset_id === 'string' ? row.parent_asset_id : null,
    derivationKind: String(row.derivation_kind ?? 'root') as VisualAssetRecord['derivationKind'],
    recipeId: typeof row.recipe_id === 'string' ? row.recipe_id : null,
    stylePackId: typeof row.style_pack_id === 'string' ? row.style_pack_id : null,
    sourceHash: typeof row.source_hash === 'string' ? row.source_hash : null,
    promptFingerprint: typeof row.prompt_fingerprint === 'string' ? row.prompt_fingerprint : null,
    rail,
    blurOverride: (row.blur_override === 'force_blur' || row.blur_override === 'force_clear'
      ? row.blur_override
      : 'auto') as VisualAssetRecord['blurOverride'],
    metadataSource: String(row.metadata_source ?? 'none') as VisualAssetRecord['metadataSource'],
    seed: typeof row.seed === 'number' ? row.seed : null,
    deletedAt: typeof row.deleted_at === 'string' ? row.deleted_at : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function rowToDerivationEdge(row: Record<string, unknown>): VisualDerivationEdge {
  return {
    derivationId: String(row.derivation_id),
    projectId: String(row.project_id),
    parentAssetId: String(row.parent_asset_id),
    childAssetId: String(row.child_asset_id),
    derivationKind: String(row.derivation_kind) as VisualAssetRecord['derivationKind'],
    operationId: typeof row.operation_id === 'string' ? row.operation_id : null,
    paramsJson: typeof row.params_json === 'string' ? row.params_json : null,
    createdAt: String(row.created_at),
  };
}

function rowToAssetUse(row: Record<string, unknown>): VisualAssetUseRecord {
  return {
    useId: String(row.use_id),
    projectId: String(row.project_id),
    assetId: String(row.asset_id),
    targetKind: String(row.target_kind) as MediaUseTarget['kind'],
    subjectId: String(row.subject_id),
    slot: String(row.slot),
    stageId: typeof row.stage_id === 'string' ? row.stage_id : null,
    personaId: typeof row.persona_id === 'string' ? row.persona_id : null,
    passageAnchorHash: typeof row.passage_anchor_hash === 'string' ? row.passage_anchor_hash : null,
    revision: Number(row.revision ?? 1),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function getVisualAsset(projectId: string, assetId: string): VisualAssetRecord | null {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM closure_visual_assets WHERE project_id = ? AND asset_id = ? LIMIT 1')
    .get(projectId, assetId) as Record<string, unknown> | undefined;
  return row ? rowToVisualAsset(row) : null;
}

export function findVisualAssetBySha256(
  projectId: string,
  sha256: string,
  options?: { includeDeleted?: boolean; ratingScope?: VisualContentRail },
): VisualAssetRecord | null {
  const db = getDb();
  const clauses = ['project_id = ?', 'sha256 = ?'];
  const params: unknown[] = [projectId, sha256.trim().toLowerCase()];
  if (!options?.includeDeleted) clauses.push('deleted_at IS NULL');
  if (options?.ratingScope) {
    clauses.push('rating_scope = ?');
    params.push(options.ratingScope);
  }
  const row = db
    .prepare(
      `SELECT * FROM closure_visual_assets WHERE ${clauses.join(' AND ')} ORDER BY CASE WHEN rating_scope = 'adult_only' THEN 0 ELSE 1 END ASC, created_at ASC LIMIT 1`,
    )
    .get(...params) as Record<string, unknown> | undefined;
  return row ? rowToVisualAsset(row) : null;
}

export function findVisualAssetByRelativePath(
  projectId: string,
  relativePath: string,
): VisualAssetRecord | null {
  const db = getDb();
  const norm = normalizePosixRelPath(relativePath);
  const row = db
    .prepare(
      `SELECT * FROM closure_visual_assets WHERE project_id = ? AND (LOWER(REPLACE(relative_path, '\\', '/')) = LOWER(?) OR LOWER(relative_path) = LOWER(?)) ORDER BY CASE WHEN deleted_at IS NOT NULL THEN 0 ELSE 1 END ASC, CASE WHEN rating_scope = 'adult_only' THEN 0 ELSE 1 END ASC, updated_at DESC LIMIT 1`,
    )
    .get(projectId, norm, relativePath.trim()) as Record<string, unknown> | undefined;
  return row ? rowToVisualAsset(row) : null;
}

export function listVisualAssets(
  projectId: string,
  options?: ListVisualAssetsOptions,
): VisualAssetRecord[] {
  const db = getDb();
  const allowAdult =
    options?.allowedRail === 'adult_only' && options?.projectAdultRailEnabled === true;

  const clauses: string[] = ['project_id = ?'];
  const params: unknown[] = [projectId];

  if (!options?.includeDeleted) {
    clauses.push('deleted_at IS NULL');
  }
  if (!allowAdult) {
    clauses.push("rating_scope = 'general'");
  }
  if (options?.originKind) {
    clauses.push('origin_kind = ?');
    params.push(options.originKind);
  }

  const limitClause =
    typeof options?.limit === 'number' && options.limit > 0
      ? ` LIMIT ${Math.min(5000, Math.floor(options.limit))}`
      : '';

  const rows = db
    .prepare(
      `SELECT * FROM closure_visual_assets WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, asset_id ASC${limitClause}`,
    )
    .all(...params) as Array<Record<string, unknown>>;

  return rows.map(rowToVisualAsset);
}

export function upsertVisualAsset(input: UpsertVisualAssetInput): UpsertVisualAssetResult {
  const db = getDb();
  const now = new Date().toISOString();
  const normalizedSha = input.sha256.trim().toLowerCase();
  const normalizedPath = normalizePosixRelPath(input.relativePath);
  const ratingScope: VisualContentRail =
    input.ratingScope === 'adult_only' ? 'adult_only' : 'general';
  if (ratingScope !== 'adult_only') {
    const existingAdultBySha = findVisualAssetBySha256(input.projectId, normalizedSha, {
      includeDeleted: true,
      ratingScope: 'adult_only',
    });
    if (existingAdultBySha && (!input.assetId || existingAdultBySha.assetId !== input.assetId)) {
      throw new Error(
        'VISUAL_ASSET_CROSS_RAIL_DEDUP_FORBIDDEN: 禁止按 SHA-256 跨轨复用或降格既有 adult_only 视觉资产。',
      );
    }
  }
  if (input.deduplicateBySha256 !== false) {
    const existingBySha = findVisualAssetBySha256(input.projectId, normalizedSha);
    if (
      existingBySha &&
      (!input.assetId || existingBySha.assetId !== input.assetId) &&
      existingBySha.rail === ratingScope
    ) {
      if (input.parentAssetId && input.parentAssetId !== existingBySha.assetId) {
        recordVisualDerivation({
          projectId: input.projectId,
          parentAssetId: input.parentAssetId,
          childAssetId: existingBySha.assetId,
          derivationKind: input.derivationKind ?? 'variant',
          operationId: input.operationId ?? null,
        });
      }
      return { asset: existingBySha, deduplicated: true };
    }
  }

  const assetId = input.assetId?.trim() || `vis-${randomUUID()}`;
  const createdAt = input.createdAt ?? now;
  const updatedAt = input.updatedAt ?? now;

  db.transaction(() => {
    db.prepare(
      `INSERT INTO closure_visual_assets (
        asset_id, project_id, sha256, relative_path, mime_type,
        byte_length, width, height, origin_kind, parent_asset_id,
        derivation_kind, recipe_id, style_pack_id, source_hash,
        prompt_fingerprint, rating_scope, blur_override, metadata_source,
        seed, metadata_json, deleted_at, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?
      )
      ON CONFLICT(project_id, asset_id) DO UPDATE SET
        sha256 = excluded.sha256,
        relative_path = excluded.relative_path,
        mime_type = excluded.mime_type,
        byte_length = excluded.byte_length,
        width = excluded.width,
        height = excluded.height,
        origin_kind = excluded.origin_kind,
        parent_asset_id = COALESCE(excluded.parent_asset_id, closure_visual_assets.parent_asset_id),
        derivation_kind = excluded.derivation_kind,
        recipe_id = COALESCE(excluded.recipe_id, closure_visual_assets.recipe_id),
        style_pack_id = COALESCE(excluded.style_pack_id, closure_visual_assets.style_pack_id),
        source_hash = COALESCE(excluded.source_hash, closure_visual_assets.source_hash),
        prompt_fingerprint = COALESCE(excluded.prompt_fingerprint, closure_visual_assets.prompt_fingerprint),
        rating_scope = CASE WHEN closure_visual_assets.rating_scope = 'adult_only' THEN 'adult_only' ELSE excluded.rating_scope END,
        blur_override = excluded.blur_override,
        metadata_source = excluded.metadata_source,
        seed = COALESCE(excluded.seed, closure_visual_assets.seed),
        metadata_json = COALESCE(excluded.metadata_json, closure_visual_assets.metadata_json),
        deleted_at = COALESCE(closure_visual_assets.deleted_at, excluded.deleted_at),
        updated_at = excluded.updated_at`,
    ).run(
      assetId,
      input.projectId,
      normalizedSha,
      normalizedPath,
      input.mimeType,
      Math.max(0, Math.floor(input.byteLength)),
      Math.max(1, Math.floor(input.width)),
      Math.max(1, Math.floor(input.height)),
      input.originKind ?? 'imported',
      input.parentAssetId ?? null,
      input.derivationKind ?? 'root',
      input.recipeId ?? null,
      input.stylePackId ?? null,
      input.sourceHash ?? null,
      input.promptFingerprint ?? null,
      ratingScope,
      input.blurOverride ?? 'auto',
      input.metadataSource ?? 'none',
      input.seed ?? null,
      input.metadataJson ?? null,
      input.deletedAt ?? null,
      createdAt,
      updatedAt,
    );

    if (input.parentAssetId && input.parentAssetId !== assetId) {
      recordVisualDerivation({
        projectId: input.projectId,
        parentAssetId: input.parentAssetId,
        childAssetId: assetId,
        derivationKind: input.derivationKind ?? 'variant',
        operationId: input.operationId ?? null,
      });
    }
  })();

  const stored = getVisualAsset(input.projectId, assetId)!;
  return { asset: stored, deduplicated: false };
}

export function softDeleteVisualAsset(
  projectId: string,
  assetId: string,
  deletedAt = new Date().toISOString(),
): boolean {
  const db = getDb();
  const res = db
    .prepare(
      'UPDATE closure_visual_assets SET deleted_at = ?, updated_at = ? WHERE project_id = ? AND asset_id = ? AND deleted_at IS NULL',
    )
    .run(deletedAt, deletedAt, projectId, assetId);
  return res.changes > 0;
}

export function restoreVisualAsset(projectId: string, assetId: string): boolean {
  const db = getDb();
  const now = new Date().toISOString();
  const res = db
    .prepare(
      'UPDATE closure_visual_assets SET deleted_at = NULL, updated_at = ? WHERE project_id = ? AND asset_id = ? AND deleted_at IS NOT NULL',
    )
    .run(now, projectId, assetId);
  return res.changes > 0;
}

export function hardDeleteVisualAsset(projectId: string, assetId: string): boolean {
  const db = getDb();
  let deleted = false;
  db.transaction(() => {
    db.prepare('DELETE FROM closure_visual_asset_uses WHERE project_id = ? AND asset_id = ?').run(
      projectId,
      assetId,
    );
    db.prepare(
      'DELETE FROM closure_visual_derivations WHERE project_id = ? AND (parent_asset_id = ? OR child_asset_id = ?)',
    ).run(projectId, assetId, assetId);
    const res = db
      .prepare('DELETE FROM closure_visual_assets WHERE project_id = ? AND asset_id = ?')
      .run(projectId, assetId);
    deleted = res.changes > 0;
  })();
  return deleted;
}

export function recordVisualDerivation(input: {
  derivationId?: string;
  projectId: string;
  parentAssetId: string;
  childAssetId: string;
  derivationKind: VisualAssetRecord['derivationKind'];
  operationId?: string | null;
  paramsJson?: string | null;
  createdAt?: string;
}): VisualDerivationEdge {
  if (input.parentAssetId === input.childAssetId) {
    throw new Error('Visual derivation cannot reference itself as parent');
  }
  const db = getDb();
  const derivationId = input.derivationId?.trim() || `drv-${randomUUID()}`;
  const createdAt = input.createdAt ?? new Date().toISOString();

  db.prepare(
    `INSERT INTO closure_visual_derivations (
      derivation_id, project_id, parent_asset_id, child_asset_id,
      derivation_kind, operation_id, params_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, parent_asset_id, child_asset_id, derivation_kind) DO UPDATE SET
      operation_id = COALESCE(excluded.operation_id, closure_visual_derivations.operation_id),
      params_json = COALESCE(excluded.params_json, closure_visual_derivations.params_json)`,
  ).run(
    derivationId,
    input.projectId,
    input.parentAssetId,
    input.childAssetId,
    input.derivationKind,
    input.operationId ?? null,
    input.paramsJson ?? null,
    createdAt,
  );

  const row = db
    .prepare(
      `SELECT * FROM closure_visual_derivations
       WHERE project_id = ? AND parent_asset_id = ? AND child_asset_id = ? AND derivation_kind = ? LIMIT 1`,
    )
    .get(input.projectId, input.parentAssetId, input.childAssetId, input.derivationKind) as Record<
    string,
    unknown
  >;
  return rowToDerivationEdge(row);
}

export function getVisualDerivationTree(
  projectId: string,
  targetAssetId: string,
): VisualDerivationTree {
  const db = getDb();
  const allEdges = (
    db
      .prepare(
        'SELECT * FROM closure_visual_derivations WHERE project_id = ? ORDER BY created_at ASC',
      )
      .all(projectId) as Array<Record<string, unknown>>
  ).map(rowToDerivationEdge);

  const parentsOf = new Map<string, VisualDerivationEdge[]>();
  const childrenOf = new Map<string, VisualDerivationEdge[]>();
  for (const edge of allEdges) {
    const pList = parentsOf.get(edge.childAssetId) ?? [];
    pList.push(edge);
    parentsOf.set(edge.childAssetId, pList);

    const cList = childrenOf.get(edge.parentAssetId) ?? [];
    cList.push(edge);
    childrenOf.set(edge.parentAssetId, cList);
  }

  // Walk upward iteratively to collect ancestors and locate root
  const ancestorIds: string[] = [];
  const visitedUp = new Set<string>([targetAssetId]);
  const upQueue: string[] = [targetAssetId];
  let rootAssetId = targetAssetId;
  while (upQueue.length > 0) {
    const cur = upQueue.shift()!;
    const incoming = parentsOf.get(cur) ?? [];
    if (incoming.length === 0) {
      rootAssetId = cur;
      continue;
    }
    for (const edge of incoming) {
      if (!visitedUp.has(edge.parentAssetId)) {
        visitedUp.add(edge.parentAssetId);
        ancestorIds.push(edge.parentAssetId);
        upQueue.push(edge.parentAssetId);
      }
    }
  }

  // Walk downward iteratively from rootAssetId to collect full component edges & descendants from target
  const descendantIds: string[] = [];
  const visitedDown = new Set<string>([targetAssetId]);
  const downQueue: string[] = [targetAssetId];
  while (downQueue.length > 0) {
    const cur = downQueue.shift()!;
    for (const edge of childrenOf.get(cur) ?? []) {
      if (!visitedDown.has(edge.childAssetId)) {
        visitedDown.add(edge.childAssetId);
        descendantIds.push(edge.childAssetId);
        downQueue.push(edge.childAssetId);
      }
    }
  }

  const componentNodes = new Set<string>([
    rootAssetId,
    targetAssetId,
    ...ancestorIds,
    ...descendantIds,
  ]);
  const compQueue: string[] = [rootAssetId];
  const compVisited = new Set<string>([rootAssetId]);
  while (compQueue.length > 0) {
    const cur = compQueue.shift()!;
    for (const edge of childrenOf.get(cur) ?? []) {
      componentNodes.add(edge.childAssetId);
      if (!compVisited.has(edge.childAssetId)) {
        compVisited.add(edge.childAssetId);
        compQueue.push(edge.childAssetId);
      }
    }
  }

  const componentEdges = allEdges.filter(
    (e) => componentNodes.has(e.parentAssetId) && componentNodes.has(e.childAssetId),
  );

  const loadAssets = (ids: string[]): VisualAssetRecord[] =>
    ids
      .map((id) => getVisualAsset(projectId, id))
      .filter((a): a is VisualAssetRecord => a !== null);

  return {
    rootAssetId,
    targetAssetId,
    ancestors: loadAssets(ancestorIds),
    descendants: loadAssets(descendantIds),
    edges: componentEdges,
  };
}

export function bindVisualAssetUse(input: BindVisualAssetUseInput): VisualAssetUseRecord {
  const db = getDb();
  const now = new Date().toISOString();
  const useId = input.useId?.trim() || `vuse-${randomUUID()}`;
  const stageId = input.target.kind === 'character-stage-portrait' ? input.target.stageId : null;
  const personaId =
    input.target.kind === 'character-disguise-portrait' ? input.target.personaId : null;
  const passageAnchorHash =
    input.target.kind === 'chapter-passage-illustration'
      ? (input.target.passageAnchorHash ?? null)
      : null;

  db.prepare(
    `INSERT INTO closure_visual_asset_uses (
      use_id, project_id, asset_id, target_kind, subject_id, slot,
      stage_id, persona_id, passage_anchor_hash, revision, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_id, target_kind, subject_id, slot) DO UPDATE SET
      asset_id = excluded.asset_id,
      stage_id = excluded.stage_id,
      persona_id = excluded.persona_id,
      passage_anchor_hash = excluded.passage_anchor_hash,
      revision = CASE
        WHEN excluded.revision > closure_visual_asset_uses.revision THEN excluded.revision
        ELSE closure_visual_asset_uses.revision + 1
      END,
      updated_at = excluded.updated_at`,
  ).run(
    useId,
    input.projectId,
    input.assetId,
    input.target.kind,
    input.target.subjectId,
    input.target.slot,
    stageId,
    personaId,
    passageAnchorHash,
    input.revision ?? 1,
    now,
    now,
  );

  const row = db
    .prepare(
      `SELECT * FROM closure_visual_asset_uses
       WHERE project_id = ? AND target_kind = ? AND subject_id = ? AND slot = ? LIMIT 1`,
    )
    .get(input.projectId, input.target.kind, input.target.subjectId, input.target.slot) as Record<
    string,
    unknown
  >;
  return rowToAssetUse(row);
}

export function listBacklinksForAsset(
  projectId: string,
  assetIdOrPath: string,
): VisualAssetUseRecord[] {
  const db = getDb();
  if (!hasTable(db, 'closure_visual_asset_uses')) return [];
  const candidateIds = new Set<string>([assetIdOrPath]);
  const byPath = hasTable(db, 'closure_visual_assets')
    ? findVisualAssetByRelativePath(projectId, assetIdOrPath)
    : null;
  if (byPath) candidateIds.add(byPath.assetId);

  const idsJson = JSON.stringify([...candidateIds]);
  const rows = db
    .prepare(
      `SELECT * FROM closure_visual_asset_uses
       WHERE project_id = ? AND asset_id IN (SELECT value FROM json_each(?))
       ORDER BY target_kind ASC, subject_id ASC, slot ASC`,
    )
    .all(projectId, idsJson) as Array<Record<string, unknown>>;
  return rows.map(rowToAssetUse);
}

export function listUsesForSubject(
  projectId: string,
  subjectId: string,
  targetKinds?: readonly MediaUseTarget['kind'][],
): VisualAssetUseRecord[] {
  const db = getDb();
  if (!hasTable(db, 'closure_visual_asset_uses')) return [];
  if (targetKinds && targetKinds.length > 0) {
    const kindsJson = JSON.stringify([...targetKinds]);
    const rows = db
      .prepare(
        `SELECT * FROM closure_visual_asset_uses
         WHERE project_id = ? AND subject_id = ? AND target_kind IN (SELECT value FROM json_each(?))
         ORDER BY target_kind ASC, slot ASC`,
      )
      .all(projectId, subjectId, kindsJson) as Array<Record<string, unknown>>;
    return rows.map(rowToAssetUse);
  }
  const rows = db
    .prepare(
      `SELECT * FROM closure_visual_asset_uses
       WHERE project_id = ? AND subject_id = ?
       ORDER BY target_kind ASC, slot ASC`,
    )
    .all(projectId, subjectId) as Array<Record<string, unknown>>;
  return rows.map(rowToAssetUse);
}

export function listAllVisualAssetUses(projectId: string): VisualAssetUseRecord[] {
  const db = getDb();
  if (!hasTable(db, 'closure_visual_asset_uses')) return [];
  const rows = db
    .prepare(
      `SELECT * FROM closure_visual_asset_uses
       WHERE project_id = ?
       ORDER BY target_kind ASC, subject_id ASC, slot ASC`,
    )
    .all(projectId) as Array<Record<string, unknown>>;
  return rows.map(rowToAssetUse);
}

export function unbindVisualAssetUse(projectId: string, useId: string): boolean {
  const db = getDb();
  const res = db
    .prepare('DELETE FROM closure_visual_asset_uses WHERE project_id = ? AND use_id = ?')
    .run(projectId, useId);
  return res.changes > 0;
}

export function unbindVisualAssetUsesByAsset(
  projectId: string,
  assetIdOrPath: string,
): Array<Record<string, unknown>> {
  const db = getDb();
  if (!hasTable(db, 'closure_visual_asset_uses')) return [];
  const candidateIds = new Set<string>([assetIdOrPath]);
  const byPath = hasTable(db, 'closure_visual_assets')
    ? findVisualAssetByRelativePath(projectId, assetIdOrPath)
    : null;
  if (byPath) candidateIds.add(byPath.assetId);

  const idsJson = JSON.stringify([...candidateIds]);
  const existing = db
    .prepare(
      `SELECT * FROM closure_visual_asset_uses
       WHERE project_id = ? AND asset_id IN (SELECT value FROM json_each(?))`,
    )
    .all(projectId, idsJson) as Array<Record<string, unknown>>;
  if (existing.length > 0) {
    db.prepare(
      `DELETE FROM closure_visual_asset_uses
       WHERE project_id = ? AND asset_id IN (SELECT value FROM json_each(?))`,
    ).run(projectId, idsJson);
  }
  return existing;
}

export function unbindVisualAssetUsesBySubject(
  projectId: string,
  subjectId: string,
  targetKinds?: readonly MediaUseTarget['kind'][],
): Array<Record<string, unknown>> {
  const db = getDb();
  if (!hasTable(db, 'closure_visual_asset_uses')) return [];
  if (targetKinds && targetKinds.length > 0) {
    const kindsJson = JSON.stringify([...targetKinds]);
    const existing = db
      .prepare(
        `SELECT * FROM closure_visual_asset_uses
         WHERE project_id = ? AND subject_id = ? AND target_kind IN (SELECT value FROM json_each(?))`,
      )
      .all(projectId, subjectId, kindsJson) as Array<Record<string, unknown>>;
    if (existing.length > 0) {
      db.prepare(
        `DELETE FROM closure_visual_asset_uses
         WHERE project_id = ? AND subject_id = ? AND target_kind IN (SELECT value FROM json_each(?))`,
      ).run(projectId, subjectId, kindsJson);
    }
    return existing;
  }
  const existing = db
    .prepare('SELECT * FROM closure_visual_asset_uses WHERE project_id = ? AND subject_id = ?')
    .all(projectId, subjectId) as Array<Record<string, unknown>>;
  if (existing.length > 0) {
    db.prepare('DELETE FROM closure_visual_asset_uses WHERE project_id = ? AND subject_id = ?').run(
      projectId,
      subjectId,
    );
  }
  return existing;
}

function inferMimeType(relPath: string): VisualAssetRecord['mimeType'] {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return 'image/png';
}

function computeFileShaAndSize(absPath: string): { sha256: string; byteLength: number } | null {
  try {
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return null;
    const buf = fs.readFileSync(absPath);
    return {
      sha256: createHash('sha256').update(buf).digest('hex'),
      byteLength: buf.byteLength,
    };
  } catch {
    return null;
  }
}

/**
 * Idempotent one-shot / repeatable migration of legacy visual assets from:
 * - Studio state (`.closure/image-studio/workbench.json` or supplied path)
 * - SQLite `project_assets` (`asset_type = 'image'`)
 * - `maps/atlas.json` (`assets` map, including `.webp`)
 * - `project.yaml` `meta.cover_image`
 */
export function migrateLegacyProjectVisualAssets(input: {
  projectId: string;
  projectPath: string;
  workId?: string;
  coverImage?: string | null;
  studioStateRelativePath?: string;
}): LegacyVisualMigrationSummary {
  const db = getDb();
  const sourcesScanned: string[] = [];
  let migratedAssets = 0;
  let deduplicatedAssets = 0;
  let migratedUses = 0;

  const studioRel = input.studioStateRelativePath ?? 'assets/studio/workbench.json';
  const fallbackStudioRels = [
    '.closure/image-studio/workbench.json',
    '.orison/image-studio/workbench.json',
  ];

  const resolveExisting = (relPath: string): string | null => {
    const abs = path.resolve(input.projectPath, relPath);
    const root = path.resolve(input.projectPath);
    if (!abs.startsWith(root + path.sep) && abs !== root) return null;
    return fs.existsSync(abs) ? abs : null;
  };

  // 1. Studio state (media + uses)
  let studioAbs = resolveExisting(studioRel);
  if (!studioAbs) {
    for (const candidate of fallbackStudioRels) {
      studioAbs = resolveExisting(candidate);
      if (studioAbs) break;
    }
  }
  if (studioAbs) {
    sourcesScanned.push(path.relative(input.projectPath, studioAbs).replace(/\\/g, '/'));
    try {
      const parsed = JSON.parse(fs.readFileSync(studioAbs, 'utf8')) as {
        media?: Array<Record<string, unknown>>;
        uses?: Array<{ target?: MediaUseTarget; assetId?: string; revision?: number }>;
      };
      const idRemap = new Map<string, string>();
      for (const m of parsed.media ?? []) {
        const assetId = typeof m.assetId === 'string' ? m.assetId : '';
        const sha256 = typeof m.sha256 === 'string' ? m.sha256.toLowerCase() : '';
        const rel = typeof m.relativePath === 'string' ? normalizePosixRelPath(m.relativePath) : '';
        if (!assetId || !/^[a-f0-9]{64}$/.test(sha256) || !rel) continue;

        const existingExact =
          getVisualAsset(input.projectId, assetId) ??
          findVisualAssetByRelativePath(input.projectId, rel);
        if (existingExact) {
          idRemap.set(assetId, existingExact.assetId);
          deduplicatedAssets += 1;
          continue;
        }
        const absFile = resolveExisting(rel);
        const statSize = absFile ? fs.statSync(absFile).size : 0;
        const res = upsertVisualAsset({
          assetId,
          projectId: input.projectId,
          sha256,
          relativePath: rel,
          mimeType:
            m.mimeType === 'image/jpeg' || m.mimeType === 'image/webp' ? m.mimeType : 'image/png',
          byteLength: statSize,
          width: typeof m.width === 'number' && m.width > 0 ? m.width : 1,
          height: typeof m.height === 'number' && m.height > 0 ? m.height : 1,
          originKind: 'imported',
          deletedAt: typeof m.deletedAt === 'string' ? m.deletedAt : null,
          deduplicateBySha256: true,
        });
        idRemap.set(assetId, res.asset.assetId);
        if (res.deduplicated) deduplicatedAssets += 1;
        else migratedAssets += 1;
      }

      for (const u of parsed.uses ?? []) {
        if (!u?.target || typeof u.assetId !== 'string') continue;
        const canonicalId = idRemap.get(u.assetId) ?? u.assetId;
        if (!getVisualAsset(input.projectId, canonicalId)) continue;
        const existingUses = listUsesForSubject(input.projectId, u.target.subjectId, [
          u.target.kind,
        ]);
        const alreadyBound = existingUses.some(
          (row) => row.slot === u.target!.slot && row.assetId === canonicalId,
        );
        if (!alreadyBound) {
          bindVisualAssetUse({
            projectId: input.projectId,
            assetId: canonicalId,
            target: u.target,
            revision: typeof u.revision === 'number' && u.revision > 0 ? u.revision : 1,
          });
          migratedUses += 1;
        }
      }
    } catch {
      // Ignore malformed legacy studio file during best-effort migration
    }
  }

  // 2. Legacy SQLite `project_assets` (asset_type = 'image')
  if (hasTable(db, 'project_assets')) {
    sourcesScanned.push('sqlite:project_assets');
    const rows = db
      .prepare(
        "SELECT asset_id, relative_path, summary FROM project_assets WHERE project_id = ? AND asset_type = 'image'",
      )
      .all(input.projectId) as Array<{
      asset_id: string;
      relative_path: string;
      summary: string | null;
    }>;
    for (const row of rows) {
      const rel = normalizePosixRelPath(row.relative_path || '');
      if (!rel) continue;
      if (
        getVisualAsset(input.projectId, row.asset_id) ||
        findVisualAssetByRelativePath(input.projectId, rel)
      ) {
        deduplicatedAssets += 1;
        continue;
      }
      const absFile = resolveExisting(rel);
      const diskInfo = absFile ? computeFileShaAndSize(absFile) : null;
      const sha256 =
        diskInfo?.sha256 ??
        (row.summary && /^[a-f0-9]{64}$/i.test(row.summary)
          ? row.summary.toLowerCase()
          : createHash('sha256').update(`${input.projectId}:${row.asset_id}:${rel}`).digest('hex'));
      const res = upsertVisualAsset({
        assetId: row.asset_id,
        projectId: input.projectId,
        sha256,
        relativePath: rel,
        mimeType: inferMimeType(rel),
        byteLength: diskInfo?.byteLength ?? 0,
        width: 1,
        height: 1,
        originKind: 'imported',
        deduplicateBySha256: true,
      });
      if (res.deduplicated) deduplicatedAssets += 1;
      else migratedAssets += 1;
    }
  }

  // 3. Legacy `maps/atlas.json` assets (including webp)
  const atlasAbs = resolveExisting('maps/atlas.json');
  if (atlasAbs) {
    sourcesScanned.push('maps/atlas.json');
    try {
      const parsed = JSON.parse(fs.readFileSync(atlasAbs, 'utf8')) as {
        assets?: Record<string, { assetId?: string; relativePath?: string; sha256?: string }>;
        maps?: Record<string, { mapId?: string; baseImageRef?: string }>;
      };
      const atlasIdToCanonical = new Map<string, string>();
      for (const [key, item] of Object.entries(parsed.assets ?? {})) {
        const rawRel =
          typeof item?.relativePath === 'string' ? normalizePosixRelPath(item.relativePath) : '';
        if (!rawRel) continue;
        const rel = rawRel.startsWith('maps/') ? rawRel : `maps/${rawRel}`;
        const absFile = resolveExisting(rel) ?? resolveExisting(rawRel);
        const diskInfo = absFile ? computeFileShaAndSize(absFile) : null;
        const sha256 =
          diskInfo?.sha256 ??
          (typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(item.sha256)
            ? item.sha256.toLowerCase()
            : createHash('sha256').update(`${input.projectId}:atlas:${key}:${rel}`).digest('hex'));
        const candidateId = item.assetId || key;
        if (getVisualAsset(input.projectId, candidateId)) {
          atlasIdToCanonical.set(candidateId, candidateId);
          deduplicatedAssets += 1;
          continue;
        }
        const res = upsertVisualAsset({
          assetId: candidateId,
          projectId: input.projectId,
          sha256,
          relativePath: absFile
            ? path.relative(input.projectPath, absFile).replace(/\\/g, '/')
            : rel,
          mimeType: inferMimeType(rel),
          byteLength: diskInfo?.byteLength ?? 0,
          width: 1,
          height: 1,
          originKind: 'imported',
          deduplicateBySha256: true,
        });
        atlasIdToCanonical.set(candidateId, res.asset.assetId);
        if (res.deduplicated) deduplicatedAssets += 1;
        else migratedAssets += 1;
      }

      for (const [mapId, mapDoc] of Object.entries(parsed.maps ?? {})) {
        const ref = typeof mapDoc?.baseImageRef === 'string' ? mapDoc.baseImageRef : '';
        if (!ref) continue;
        const canonicalId =
          atlasIdToCanonical.get(ref) ??
          findVisualAssetByRelativePath(input.projectId, ref)?.assetId ??
          findVisualAssetByRelativePath(input.projectId, `maps/${normalizePosixRelPath(ref)}`)
            ?.assetId;
        if (!canonicalId) continue;
        const existingUses = listUsesForSubject(input.projectId, mapDoc.mapId || mapId, [
          'atlas-base-image',
        ]);
        if (!existingUses.some((u) => u.slot === 'base' && u.assetId === canonicalId)) {
          bindVisualAssetUse({
            projectId: input.projectId,
            assetId: canonicalId,
            target: { kind: 'atlas-base-image', subjectId: mapDoc.mapId || mapId, slot: 'base' },
          });
          migratedUses += 1;
        }
      }
    } catch {
      // Ignore malformed atlas.json during migration
    }
  }

  // 4. Project cover image from project.yaml meta.cover_image
  if (input.coverImage && input.coverImage.trim()) {
    const coverRel = normalizePosixRelPath(input.coverImage);
    const absCover = resolveExisting(coverRel);
    const diskInfo = absCover ? computeFileShaAndSize(absCover) : null;
    if (diskInfo) {
      sourcesScanned.push('project.yaml:meta.cover_image');
      const res = upsertVisualAsset({
        projectId: input.projectId,
        sha256: diskInfo.sha256,
        relativePath: coverRel,
        mimeType: inferMimeType(coverRel),
        byteLength: diskInfo.byteLength,
        width: 1,
        height: 1,
        originKind: 'imported',
        deduplicateBySha256: true,
      });
      if (res.deduplicated) deduplicatedAssets += 1;
      else migratedAssets += 1;
      const subjectId = input.workId || input.projectId;
      const existingCover = listUsesForSubject(input.projectId, subjectId, ['project-cover']);
      if (!existingCover.some((u) => u.slot === 'cover' && u.assetId === res.asset.assetId)) {
        bindVisualAssetUse({
          projectId: input.projectId,
          assetId: res.asset.assetId,
          target: { kind: 'project-cover', subjectId, slot: 'cover' },
        });
        migratedUses += 1;
      }
    }
  }

  return {
    projectId: input.projectId,
    migratedAssets,
    deduplicatedAssets,
    migratedUses,
    sourcesScanned,
  };
}

/**
 * Purges all rows belonging to `projectId` across the 3 Wave 9B visual registry tables
 * in child-first order. Invoked by `projectRepository.purgeProjectDerivedRows` / `purgeProject`.
 */
export function purgeVisualRegistryByProjectId(projectId: string): PurgeVisualRegistryResult {
  const normalizedId = typeof projectId === 'string' ? projectId.trim() : '';
  if (!normalizedId) {
    return { totalDeletedRows: 0, deletedByTable: {} };
  }
  const db = getDb();
  const deletedByTable: Record<string, number> = {};
  let totalDeletedRows = 0;

  const tables = [
    'closure_visual_asset_uses',
    'closure_visual_derivations',
    'closure_visual_assets',
  ] as const;

  for (const table of tables) {
    if (!hasTable(db, table)) continue;
    const res = db.prepare(`DELETE FROM "${table}" WHERE project_id = ?`).run(normalizedId);
    if (res.changes > 0) {
      deletedByTable[table] = res.changes;
      totalDeletedRows += res.changes;
    }
  }

  return { totalDeletedRows, deletedByTable };
}
