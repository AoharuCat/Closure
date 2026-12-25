import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  WORKSPACE_DIRECTORY_NAME,
  foldPathForDenyOrKey,
  type HindsightDirective,
  type HindsightDomain,
  type HindsightFactType,
  type HindsightLinkType,
  type HindsightMemoryLink,
  type HindsightMemoryStatus,
  type HindsightMemoryUnit,
  type HindsightMentalModel,
  type HindsightMentalModelKey,
  type HindsightRatingScope,
  type HindsightScope,
  type HindsightSource,
} from '@closure/shared-contracts';
import { resolveClosureDataDir } from '../../bootstrap/closureUserDirs';
import {
  DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
  openManagedSqliteDatabase,
  registerManagedDbCloser,
} from '../../db/index';
import { registerProjectDbCloseHook } from '../../db/projectDatabase';
import { resolveSqliteVecExtensionPath } from '../../db/sqliteVecLoader';
import {
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxTarget,
} from '../../core/showcaseExecutionPolicy';
import {
  HINDSIGHT_GLOBAL_DB_FILENAME,
  HINDSIGHT_PROJECT_DB_FILENAME,
  initHindsightSchema,
  type HindsightBankKind,
} from './schema';

export interface HindsightStoreOptions {
  readonly globalDbPath?: string;
  readonly busyTimeoutMs?: number;
}

interface CachedHindsightDb {
  readonly key: string;
  readonly dbPath: string;
  readonly bankKind: HindsightBankKind;
  readonly db: Database.Database;
  readonly vecLoaded: boolean;
}

const openProjectHindsightDbs = new Map<string, CachedHindsightDb>();
const openGlobalHindsightDbs = new Map<string, CachedHindsightDb>();
const vecAvailabilityByDb = new WeakMap<Database.Database, boolean>();

let hindsightCloserRegistered = false;
let hindsightProjectCloseHookRegistered = false;

function ensureHindsightLifecyclesRegistered(): void {
  if (!hindsightCloserRegistered) {
    hindsightCloserRegistered = true;
    registerManagedDbCloser(closeAllHindsightDbs);
  }
  if (!hindsightProjectCloseHookRegistered) {
    hindsightProjectCloseHookRegistered = true;
    registerProjectDbCloseHook((projectDir) => {
      closeProjectHindsightDb(projectDir);
    });
  }
}

function tryLoadSqliteVecOnHindsightConn(conn: Database.Database): boolean {
  try {
    const extPath = resolveSqliteVecExtensionPath();
    if (!extPath) {
      vecAvailabilityByDb.set(conn, false);
      return false;
    }
    conn.loadExtension(extPath);
    vecAvailabilityByDb.set(conn, true);
    return true;
  } catch {
    vecAvailabilityByDb.set(conn, false);
    return false;
  }
}

export function isHindsightVecLoaded(conn: Database.Database): boolean {
  return vecAvailabilityByDb.get(conn) === true;
}

export function resolveProjectHindsightDbPath(projectPath: string): string {
  const trimmed = projectPath.trim();
  if (!trimmed) {
    throw new Error('hindsight/empty-project-path');
  }
  return path.join(path.resolve(trimmed), WORKSPACE_DIRECTORY_NAME, HINDSIGHT_PROJECT_DB_FILENAME);
}

export function resolveGlobalHindsightDbPath(explicitPath?: string): string {
  const trimmed = explicitPath?.trim();
  if (trimmed) {
    return path.resolve(trimmed);
  }
  return path.join(resolveClosureDataDir(), HINDSIGHT_GLOBAL_DB_FILENAME);
}

function cacheKeyForPath(filePath: string): string {
  return foldPathForDenyOrKey(path.resolve(filePath.trim()));
}

function checkpointAndCloseEntry(entry: CachedHindsightDb): void {
  if (!entry.db.open) return;
  try {
    if (!entry.db.readonly) {
      entry.db.pragma('wal_checkpoint(TRUNCATE)');
    }
  } catch {
    // Best-effort WAL truncate before close.
  }
  try {
    entry.db.close();
  } catch {
    // Ignore close errors during teardown fan-out.
  }
}

/**
 * Open (or reuse) the writable project Hindsight SQLite database at
 * `<projectPath>/.closure/hindsight.sqlite`.
 *
 * Fail-Closed on `00000` showcase sandbox: throws `ShowcaseSandboxReadonlyError`
 * before creating any directory or SQLite file.
 */
export function openProjectHindsightDb(
  projectPath: string,
  options: { busyTimeoutMs?: number } = {},
): Database.Database {
  assertNotShowcaseSandboxWrite(projectPath);
  const dbPath = resolveProjectHindsightDbPath(projectPath);
  const key = cacheKeyForPath(projectPath);
  const existing = openProjectHindsightDbs.get(key);
  if (existing) {
    if (existing.db.open) {
      return existing.db;
    }
    openProjectHindsightDbs.delete(key);
  }

  mkdirSync(path.dirname(dbPath), { recursive: true });
  const conn = openManagedSqliteDatabase(dbPath, {
    busyTimeoutMs: options.busyTimeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
    journalMode: 'WAL',
    synchronous: 'NORMAL',
    enforceForeignKeys: true,
  });

  try {
    const vecLoaded = tryLoadSqliteVecOnHindsightConn(conn);
    initHindsightSchema(conn, 'project');
    openProjectHindsightDbs.set(key, {
      key,
      dbPath,
      bankKind: 'project',
      db: conn,
      vecLoaded,
    });
    ensureHindsightLifecyclesRegistered();
    return conn;
  } catch (error) {
    try {
      conn.close();
    } catch {
      // Preserve schema initialization error.
    }
    throw error;
  }
}

/**
 * Pure read-only lookup for `<projectPath>/.closure/hindsight.sqlite`.
 * - Short-circuits to `null` immediately for `00000` showcase sandbox (zero disk I/O).
 * - Never lazily creates the DB file when absent on disk.
 * - Reuses an already-open cached handle when present, or opens a temporary readonly handle
 *   (caller MUST call `dispose()` if `owned === true`).
 */
export function acquireProjectHindsightDbForRead(
  projectPath: string,
  options: { busyTimeoutMs?: number } = {},
): { db: Database.Database; owned: boolean; dispose: () => void } | null {
  if (!projectPath || !projectPath.trim()) return null;
  if (isShowcaseSandboxTarget(projectPath)) return null;

  const key = cacheKeyForPath(projectPath);
  const existing = openProjectHindsightDbs.get(key);
  if (existing && existing.db.open) {
    return { db: existing.db, owned: false, dispose: () => {} };
  }

  const dbPath = resolveProjectHindsightDbPath(projectPath);
  if (!existsSync(dbPath)) return null;

  const roConn = openManagedSqliteDatabase(dbPath, {
    readonly: true,
    fileMustExist: true,
    queryOnly: true,
    busyTimeoutMs: options.busyTimeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
  });
  tryLoadSqliteVecOnHindsightConn(roConn);
  return {
    db: roConn,
    owned: true,
    dispose: () => {
      try {
        if (roConn.open) roConn.close();
      } catch {
        // Ignore readonly close errors.
      }
    },
  };
}

/**
 * Open (or reuse) the writable cross-book global author Hindsight SQLite database
 * at `<userData>/author-hindsight.sqlite` (or custom `globalDbPath` for test isolation).
 */
export function openGlobalHindsightDb(
  globalDbPath?: string,
  options: { busyTimeoutMs?: number; callerProjectPath?: string } = {},
): Database.Database {
  if (options.callerProjectPath) {
    assertNotShowcaseSandboxWrite(options.callerProjectPath);
  }
  const dbPath = resolveGlobalHindsightDbPath(globalDbPath);
  const key = cacheKeyForPath(dbPath);
  const existing = openGlobalHindsightDbs.get(key);
  if (existing) {
    if (existing.db.open) {
      return existing.db;
    }
    openGlobalHindsightDbs.delete(key);
  }

  mkdirSync(path.dirname(dbPath), { recursive: true });
  const conn = openManagedSqliteDatabase(dbPath, {
    busyTimeoutMs: options.busyTimeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
    journalMode: 'WAL',
    synchronous: 'NORMAL',
    enforceForeignKeys: true,
  });

  try {
    const vecLoaded = tryLoadSqliteVecOnHindsightConn(conn);
    initHindsightSchema(conn, 'global');
    openGlobalHindsightDbs.set(key, {
      key,
      dbPath,
      bankKind: 'global',
      db: conn,
      vecLoaded,
    });
    ensureHindsightLifecyclesRegistered();
    return conn;
  } catch (error) {
    try {
      conn.close();
    } catch {
      // Preserve schema initialization error.
    }
    throw error;
  }
}

/**
 * Pure read-only lookup for `<userData>/author-hindsight.sqlite`.
 * Never lazily creates the DB file when absent on disk.
 */
export function acquireGlobalHindsightDbForRead(
  globalDbPath?: string,
  options: { busyTimeoutMs?: number } = {},
): { db: Database.Database; owned: boolean; dispose: () => void } | null {
  const dbPath = resolveGlobalHindsightDbPath(globalDbPath);
  const key = cacheKeyForPath(dbPath);
  const existing = openGlobalHindsightDbs.get(key);
  if (existing && existing.db.open) {
    return { db: existing.db, owned: false, dispose: () => {} };
  }
  if (!existsSync(dbPath)) return null;

  const roConn = openManagedSqliteDatabase(dbPath, {
    readonly: true,
    fileMustExist: true,
    queryOnly: true,
    busyTimeoutMs: options.busyTimeoutMs ?? DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
  });
  tryLoadSqliteVecOnHindsightConn(roConn);
  return {
    db: roConn,
    owned: true,
    dispose: () => {
      try {
        if (roConn.open) roConn.close();
      } catch {
        // Ignore readonly close errors.
      }
    },
  };
}

export function isProjectHindsightDbOpen(projectPath: string): boolean {
  if (!projectPath || !projectPath.trim()) return false;
  const entry = openProjectHindsightDbs.get(cacheKeyForPath(projectPath));
  return Boolean(entry && entry.db.open);
}

export function isGlobalHindsightDbOpen(globalDbPath?: string): boolean {
  const dbPath = resolveGlobalHindsightDbPath(globalDbPath);
  const entry = openGlobalHindsightDbs.get(cacheKeyForPath(dbPath));
  return Boolean(entry && entry.db.open);
}

/** Close and evict a single project's Hindsight SQLite handle (never lazy-opens). */
export function closeProjectHindsightDb(projectPath: string): void {
  if (!projectPath || !projectPath.trim()) return;
  const key = cacheKeyForPath(projectPath);
  const entry = openProjectHindsightDbs.get(key);
  if (!entry) return;
  openProjectHindsightDbs.delete(key);
  checkpointAndCloseEntry(entry);
}

/** Close and evict a specific global Hindsight SQLite handle (never lazy-opens). */
export function closeGlobalHindsightDb(globalDbPath?: string): void {
  const dbPath = resolveGlobalHindsightDbPath(globalDbPath);
  const key = cacheKeyForPath(dbPath);
  const entry = openGlobalHindsightDbs.get(key);
  if (!entry) return;
  openGlobalHindsightDbs.delete(key);
  checkpointAndCloseEntry(entry);
}

/** Close all open project and global Hindsight SQLite handles (registered into `closeAllDbs()`). */
export function closeAllHindsightDbs(): void {
  const projectEntries = [...openProjectHindsightDbs.values()];
  openProjectHindsightDbs.clear();
  for (const entry of projectEntries) {
    checkpointAndCloseEntry(entry);
  }

  const globalEntries = [...openGlobalHindsightDbs.values()];
  openGlobalHindsightDbs.clear();
  for (const entry of globalEntries) {
    checkpointAndCloseEntry(entry);
  }
}

export function listOpenHindsightDatabasePaths(): string[] {
  const paths: string[] = [];
  for (const [key, entry] of openProjectHindsightDbs.entries()) {
    if (!entry.db.open) {
      openProjectHindsightDbs.delete(key);
      continue;
    }
    paths.push(entry.dbPath);
  }
  for (const [key, entry] of openGlobalHindsightDbs.entries()) {
    if (!entry.db.open) {
      openGlobalHindsightDbs.delete(key);
      continue;
    }
    paths.push(entry.dbPath);
  }
  return paths;
}

// ── Shared Pure Row Mapping, Vector & Canonicalization Helpers ───────────────

export interface HsMemoryUnitRow {
  unit_id: string;
  fact_type: HindsightFactType;
  source: HindsightSource;
  domain: HindsightDomain;
  scope: HindsightScope;
  rating_scope: HindsightRatingScope;
  chapter_id: string | null;
  entity_refs_json: string;
  canonical_key: string;
  content: string;
  positive_replacement: string | null;
  status: HindsightMemoryStatus;
  proof_count: number;
  confidence: number;
  evidence_ids_json: string;
  superseded_by: string | null;
  locked: number;
  pattern_signature: string | null;
  avg_counterfactual_delta: number | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface HsDirectiveRow {
  directive_id: string;
  unit_id: string | null;
  domain: HindsightDomain;
  scope: HindsightScope;
  rating_scope: HindsightRatingScope;
  chapter_id: string | null;
  entity_refs_json: string;
  canonical_key: string;
  content: string;
  positive_replacement: string | null;
  source: HindsightSource;
  priority: number;
  status: HindsightMemoryStatus;
  superseded_by: string | null;
  locked: number;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface HsMemoryLinkRow {
  link_id: string;
  from_unit_id: string;
  to_unit_id: string;
  link_type: HindsightLinkType;
  weight: number;
  entity_ref: string | null;
  metadata_json: string | null;
  created_at_ms: number;
}

export interface HsMentalModelRow {
  model_key: HindsightMentalModelKey;
  rating_scope: HindsightRatingScope;
  markdown: string;
  based_on_unit_ids_json: string;
  token_estimate: number;
  dirty: number;
  version: number;
  updated_at_ms: number;
}

export function safeParseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
  } catch {
    return [];
  }
}

export function safeParseRecord(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function rowToMemoryUnit(row: HsMemoryUnitRow): HindsightMemoryUnit {
  return {
    unitId: row.unit_id,
    factType: row.fact_type,
    source: row.source,
    domain: row.domain,
    scope: row.scope,
    ratingScope: row.rating_scope,
    chapterId: row.chapter_id ?? null,
    entityRefs: safeParseStringArray(row.entity_refs_json),
    canonicalKey: row.canonical_key,
    content: row.content,
    positiveReplacement: row.positive_replacement ?? null,
    status: row.status,
    proofCount: Number(row.proof_count) || 1,
    confidence: Number(row.confidence),
    evidenceIds: safeParseStringArray(row.evidence_ids_json),
    supersededBy: row.superseded_by ?? null,
    locked: Number(row.locked) === 1,
    patternSignature: row.pattern_signature ?? null,
    avgCounterfactualDelta:
      typeof row.avg_counterfactual_delta === 'number' &&
      Number.isFinite(row.avg_counterfactual_delta)
        ? row.avg_counterfactual_delta
        : null,
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

export function rowToDirective(row: HsDirectiveRow): HindsightDirective {
  return {
    directiveId: row.directive_id,
    unitId: row.unit_id ?? null,
    domain: row.domain,
    scope: row.scope,
    ratingScope: row.rating_scope,
    chapterId: row.chapter_id ?? null,
    entityRefs: safeParseStringArray(row.entity_refs_json),
    canonicalKey: row.canonical_key,
    content: row.content,
    positiveReplacement: row.positive_replacement ?? null,
    source: row.source,
    priority: Number(row.priority),
    status: row.status,
    supersededBy: row.superseded_by ?? null,
    locked: Number(row.locked) === 1,
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
  };
}

export function rowToMemoryLink(row: HsMemoryLinkRow): HindsightMemoryLink {
  return {
    linkId: row.link_id,
    fromUnitId: row.from_unit_id,
    toUnitId: row.to_unit_id,
    linkType: row.link_type,
    weight: Number(row.weight),
    entityRef: row.entity_ref ?? null,
    metadata: safeParseRecord(row.metadata_json),
    createdAtMs: Number(row.created_at_ms),
  };
}

export function rowToMentalModel(row: HsMentalModelRow): HindsightMentalModel {
  return {
    modelKey: row.model_key,
    ratingScope: row.rating_scope,
    markdown: row.markdown,
    basedOnUnitIds: safeParseStringArray(row.based_on_unit_ids_json),
    tokenEstimate: Number(row.token_estimate) || 0,
    dirty: Number(row.dirty) === 1,
    version: Number(row.version) || 0,
    updatedAtMs: Number(row.updated_at_ms),
  };
}

export function dedupeTrimmedStrings(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const clean = v.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function normalizeCanonicalKey(
  explicitKey: string | undefined,
  domain: HindsightDomain,
  content: string,
): string {
  const cleanExplicit = explicitKey?.trim();
  if (cleanExplicit) {
    return cleanExplicit.toLowerCase().replace(/\s+/g, '_').slice(0, 120);
  }
  const normalized = content
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim()
    .slice(0, 80);
  const digest = createHash('sha256')
    .update(`${domain}:${normalized}`, 'utf8')
    .digest('hex')
    .slice(0, 12);
  return `${domain}:${digest}`;
}

export function estimateTokenCount(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let nonCjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk += 1;
    } else {
      nonCjk += 1;
    }
  }
  return Math.ceil(cjk * 0.7 + nonCjk * 0.28);
}

export function mapDomainToMentalModelKeys(
  domain: HindsightDomain,
  source?: HindsightSource,
): HindsightMentalModelKey[] {
  const keys = new Set<HindsightMentalModelKey>();
  switch (domain) {
    case 'prose_style':
    case 'global_habit':
      keys.add('prose_charter');
      break;
    case 'narrative_craft':
    case 'opening_hook':
    case 'world_canon':
      keys.add('narrative_craft_charter');
      break;
    case 'character_voice':
      keys.add('character_voice_charter');
      break;
  }
  if (source === 'self_revision_lesson') {
    keys.add('craft_evolution_ledger');
  }
  return [...keys];
}

export function markMentalModelsDirty(
  db: Database.Database,
  modelKeys: readonly HindsightMentalModelKey[],
  ratingScope: HindsightRatingScope,
): void {
  const now = Date.now();
  const stmt = db.prepare(
    `INSERT INTO hs_mental_models (
       model_key, rating_scope, markdown, based_on_unit_ids_json,
       token_estimate, dirty, version, updated_at_ms
     ) VALUES (?, ?, '', '[]', 0, 1, 0, ?)
     ON CONFLICT(model_key, rating_scope) DO UPDATE SET
       dirty = 1,
       updated_at_ms = excluded.updated_at_ms`,
  );
  for (const key of modelKeys) {
    stmt.run(key, ratingScope, now);
  }
}

export function encodeHindsightFloat32Blob(vector: readonly number[] | Float32Array): Buffer {
  const f32 = vector instanceof Float32Array ? vector : Float32Array.from(vector);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function upsertMemoryVector(
  db: Database.Database,
  unitId: string,
  vector: readonly number[] | Float32Array,
  modelSig = '',
): void {
  const f32 = vector instanceof Float32Array ? vector : Float32Array.from(vector);
  if (f32.length === 0) return;
  for (let i = 0; i < f32.length; i++) {
    if (!Number.isFinite(f32[i]!)) return;
  }
  const blob = encodeHindsightFloat32Blob(f32);
  db.prepare(
    `INSERT INTO hs_memory_vectors (unit_id, embedding_blob, embedding_dim, model_sig, updated_at_ms)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(unit_id) DO UPDATE SET
       embedding_blob = excluded.embedding_blob,
       embedding_dim = excluded.embedding_dim,
       model_sig = excluded.model_sig,
       updated_at_ms = excluded.updated_at_ms`,
  ).run(unitId, blob, f32.length, modelSig, Date.now());
}

export function decodeMemoryVector(blob: Buffer, dim: number): Float32Array | null {
  if (
    !Buffer.isBuffer(blob) ||
    !Number.isSafeInteger(dim) ||
    dim < 1 ||
    blob.byteLength !== dim * 4
  ) {
    return null;
  }
  try {
    let f32: Float32Array;
    if (blob.byteOffset % 4 === 0) {
      f32 = new Float32Array(blob.buffer, blob.byteOffset, dim);
    } else {
      const aligned = Uint8Array.from(blob);
      f32 = new Float32Array(aligned.buffer, aligned.byteOffset, dim);
    }
    const copy = new Float32Array(f32);
    for (let i = 0; i < copy.length; i++) {
      if (!Number.isFinite(copy[i]!)) return null;
    }
    return copy;
  } catch {
    return null;
  }
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom <= 1e-12) return 0;
  return dot / denom;
}

export function computeSummaryLabel(content: string, maxLen = 48): string {
  const compact = content.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(1, maxLen - 1))}…`;
}
