/**
 * Project-scoped SQLite FTS5 research cache pool (`<projectDir>/.closure/project.sqlite`).
 * Enforces `00000` sandbox zero-write, readonly zero-lazy-create, and full markdown storage.
 */
import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { sanitizeDiskName } from '@closure/shared-contracts/fs/naming';
import { detectConservativeRatingScope, type RatingScope } from '@closure/shared-contracts';
import {
  isProjectSqliteDatabaseOpen,
  openProjectSqliteDatabase,
  resolveAuthoritativeProjectId,
  resolveProjectSqlitePath,
} from '@closure/storage-engine/db/projectDatabase';
import { runWithinProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { registerSelfWrite } from '../fs/projectWatcher';
import { sendMaterialChanged } from '@closure/shell-core/core/materialNotify';
import { assertWithinProject, assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  hasAdultRestrictedTextContent,
  isRestrictedAdultRelativePath,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { getLogger } from '@closure/shell-core/logger';
import {
  expandCjkSubTerms,
  extractSearchFocusAnchors,
  rankRelevantCacheDocs,
} from '@closure/shell-core/runtime/deepInquiry/searchQueryFocus';

// ── Public Contracts ──

export type ResearchCacheSourceKind = 'wiki' | 'web' | 'deep-inquiry';

export interface ResearchCacheEntry {
  cacheKey: string;
  projectId: string;
  sourceKind: ResearchCacheSourceKind;
  url: string;
  finalUrl: string;
  siteId?: string;
  title: string;
  contentMarkdown: string;
  summary: string;
  charCount: number;
  etag?: string;
  fetchedAtMs: number;
  promotedMaterialId?: string;
  ratingScope: RatingScope;
}

export interface ResearchCacheSearchHit {
  cacheKey: string;
  sourceKind: ResearchCacheSourceKind;
  title: string;
  url: string;
  siteId?: string;
  snippet: string;
  charCount: number;
  fetchedAtMs: number;
  promotedMaterialId?: string;
  ratingScope: RatingScope;
}

export const DEFAULT_RESEARCH_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const SUMMARY_MAX_CHARS = 320;
const SNIPPET_RADIUS_CHARS = 120;

// ── Cache Key Builders ──

/**
 * Normalize an HTTP(S) URL into a stable cache key:
 * - http → https
 * - lowercase hostname
 * - strip trailing slashes on pathname (preserving root `/`)
 * - strip `#fragment` (client-side anchor does not change fetched document)
 * - keep query string intact
 */
export function buildUrlCacheKey(url: string): string {
  const raw = url.trim();
  if (!raw) return 'url:';
  try {
    const parsed = new URL(raw);
    const protocol = parsed.protocol === 'http:' ? 'https:' : parsed.protocol.toLowerCase();
    const host = parsed.hostname.toLowerCase();
    const port = parsed.port ? `:${parsed.port}` : '';
    const pathname = parsed.pathname.replace(/\/+$/, '');
    const search = parsed.search;
    return `url:${protocol}//${host}${port}${pathname}${search}`;
  } catch {
    return `url:${raw}`;
  }
}

/**
 * Normalize a MediaWiki site + article title pair into a stable cache key.
 * MediaWiki treats spaces and underscores identically in page titles.
 */
export function buildWikiCacheKey(siteId: string, title: string): string {
  const normSite = siteId.trim().toLowerCase();
  const normTitle = title.trim().replace(/\s+/g, '_');
  return `wiki:${normSite}:${normTitle}`;
}

// ── Schema Initialization ──

const RESEARCH_CACHE_DDL = `
  CREATE TABLE IF NOT EXISTS closure_research_cache (
    cache_key            TEXT PRIMARY KEY,
    project_id           TEXT NOT NULL DEFAULT '',
    source_kind          TEXT NOT NULL CHECK (source_kind IN ('wiki','web','deep-inquiry')),
    url                  TEXT NOT NULL,
    final_url            TEXT NOT NULL,
    site_id              TEXT,
    title                TEXT NOT NULL,
    content_markdown     TEXT NOT NULL,
    summary              TEXT NOT NULL DEFAULT '',
    char_count           INTEGER NOT NULL DEFAULT 0,
    etag                 TEXT,
    fetched_at_ms        INTEGER NOT NULL,
    promoted_material_id TEXT,
    rating_scope         TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general','adult_only')),
    updated_at_ms        INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_research_cache_project_kind
    ON closure_research_cache (project_id, source_kind, fetched_at_ms DESC);

  CREATE INDEX IF NOT EXISTS idx_research_cache_url
    ON closure_research_cache (url);

  CREATE VIRTUAL TABLE IF NOT EXISTS closure_research_cache_fts USING fts5(
    cache_key UNINDEXED,
    title,
    summary,
    content_markdown,
    url,
    content='closure_research_cache',
    content_rowid='rowid',
    tokenize='trigram'
  );

  CREATE TRIGGER IF NOT EXISTS trg_research_cache_ai AFTER INSERT ON closure_research_cache BEGIN
    INSERT INTO closure_research_cache_fts(rowid, cache_key, title, summary, content_markdown, url)
    VALUES (new.rowid, new.cache_key, new.title, new.summary, new.content_markdown, new.url);
  END;

  CREATE TRIGGER IF NOT EXISTS trg_research_cache_ad AFTER DELETE ON closure_research_cache BEGIN
    INSERT INTO closure_research_cache_fts(closure_research_cache_fts, rowid, cache_key, title, summary, content_markdown, url)
    VALUES ('delete', old.rowid, old.cache_key, old.title, old.summary, old.content_markdown, old.url);
  END;

  CREATE TRIGGER IF NOT EXISTS trg_research_cache_au AFTER UPDATE ON closure_research_cache BEGIN
    INSERT INTO closure_research_cache_fts(closure_research_cache_fts, rowid, cache_key, title, summary, content_markdown, url)
    VALUES ('delete', old.rowid, old.cache_key, old.title, old.summary, old.content_markdown, old.url);
    INSERT INTO closure_research_cache_fts(rowid, cache_key, title, summary, content_markdown, url)
    VALUES (new.rowid, new.cache_key, new.title, new.summary, new.content_markdown, new.url);
  END;
`;

function hasResearchCacheRatingScopeColumn(db: Database.Database): boolean {
  try {
    const cols = db.prepare('PRAGMA table_info(closure_research_cache)').all() as Array<{
      name?: string;
    }>;
    return cols.some((col) => col.name === 'rating_scope');
  } catch {
    return false;
  }
}

export function ensureResearchCacheTables(db: Database.Database): void {
  db.exec(RESEARCH_CACHE_DDL);
  if (!hasResearchCacheRatingScopeColumn(db)) {
    db.exec(
      "ALTER TABLE closure_research_cache ADD COLUMN rating_scope TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general','adult_only'))",
    );
  }
}

// ── Internal Helpers ──

interface RawCacheRow {
  cache_key: string;
  project_id: string;
  source_kind: ResearchCacheSourceKind;
  url: string;
  final_url: string;
  site_id: string | null;
  title: string;
  content_markdown: string;
  summary: string;
  char_count: number;
  etag: string | null;
  fetched_at_ms: number;
  promoted_material_id: string | null;
  rating_scope?: string | null;
}

function classifyResearchCacheRatingScope(input: {
  explicitScope?: RatingScope | string | null;
  title: string;
  url: string;
  finalUrl?: string;
  contentMarkdown: string;
}): RatingScope {
  const explicit: RatingScope | undefined =
    input.explicitScope === 'adult_only'
      ? 'adult_only'
      : input.explicitScope === 'general'
        ? 'general'
        : undefined;
  if (explicit === 'adult_only') return 'adult_only';
  if (
    hasAdultRestrictedTextContent(input.contentMarkdown) ||
    hasAdultRestrictedTextContent(input.title) ||
    isRestrictedAdultRelativePath(input.url) ||
    (input.finalUrl ? isRestrictedAdultRelativePath(input.finalUrl) : false)
  ) {
    return 'adult_only';
  }
  return detectConservativeRatingScope({
    explicitScope: explicit,
    title: input.title,
    filePath: input.finalUrl || input.url,
    text: input.contentMarkdown,
  });
}

function resolveCacheAllowAdult(
  projectPath: string | undefined,
  opts?: { allowAdult?: boolean; readContext?: unknown },
): boolean {
  const trimmed = projectPath?.trim();
  if (trimmed && isShowcaseSandboxTarget({ projectDir: trimmed })) return false;
  if (typeof opts?.allowAdult === 'boolean') return opts.allowAdult;
  if (!trimmed) return false;
  try {
    return resolveProjectEffectiveRatingTrack(trimmed, {
      ...(opts?.readContext !== undefined ? { readContext: opts.readContext } : {}),
    }).allowAdult;
  } catch {
    return false;
  }
}

function classifyRowScope(row: RawCacheRow): RatingScope {
  return classifyResearchCacheRatingScope({
    explicitScope: row.rating_scope,
    title: row.title,
    url: row.url,
    finalUrl: row.final_url,
    contentMarkdown: row.content_markdown,
  });
}

function rowToEntry(row: RawCacheRow): ResearchCacheEntry {
  const ratingScope = classifyRowScope(row);
  return {
    cacheKey: row.cache_key,
    projectId: row.project_id,
    sourceKind: row.source_kind,
    url: row.url,
    finalUrl: row.final_url,
    ...(row.site_id ? { siteId: row.site_id } : {}),
    title: row.title,
    contentMarkdown: row.content_markdown,
    summary: row.summary,
    charCount: row.char_count,
    ...(row.etag ? { etag: row.etag } : {}),
    fetchedAtMs: row.fetched_at_ms,
    ...(row.promoted_material_id ? { promotedMaterialId: row.promoted_material_id } : {}),
    ratingScope,
  };
}

function buildSummary(contentMarkdown: string): string {
  const plain = contentMarkdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= SUMMARY_MAX_CHARS) return plain;
  return `${plain.slice(0, SUMMARY_MAX_CHARS).trimEnd()}…`;
}

function hasResearchCacheTable(db: Database.Database): boolean {
  try {
    const row = db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'closure_research_cache' LIMIT 1",
      )
      .get();
    return Boolean(row);
  } catch {
    return false;
  }
}

function hasResearchCacheFtsTable(db: Database.Database): boolean {
  try {
    const row = db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'closure_research_cache_fts' LIMIT 1",
      )
      .get();
    return Boolean(row);
  } catch {
    return false;
  }
}

function withExistingCacheDbReadonly<T>(
  projectPath: string | undefined,
  fn: (db: Database.Database) => T,
  fallback: T,
): T {
  const trimmed = projectPath?.trim();
  if (!trimmed) return fallback;
  let db: Database.Database | null = null;
  let shouldClose = false;
  try {
    if (isProjectSqliteDatabaseOpen(trimmed)) {
      db = openProjectSqliteDatabase(trimmed);
    } else {
      if (!existsSync(resolveProjectSqlitePath(trimmed))) return fallback;
      db = openProjectSqliteDatabase(trimmed, { readonly: true });
      shouldClose = true;
    }
    return hasResearchCacheTable(db) ? fn(db) : fallback;
  } catch {
    return fallback;
  } finally {
    if (shouldClose && db) {
      try {
        db.close();
      } catch {
        // Ignore close error on transient readonly handle.
      }
    }
  }
}

function escapeLikePattern(term: string): string {
  return term.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function buildContextualSnippet(
  content: string,
  summary: string,
  terms: readonly string[],
): string {
  if (!content) return summary;
  const lower = content.toLowerCase();
  let bestPos = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx !== -1 && (bestPos === -1 || idx < bestPos)) {
      bestPos = idx;
    }
  }
  if (bestPos === -1) return summary || content.slice(0, SUMMARY_MAX_CHARS);
  const start = Math.max(0, bestPos - SNIPPET_RADIUS_CHARS);
  const end = Math.min(content.length, bestPos + SNIPPET_RADIUS_CHARS * 2);
  const slice = content.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${slice}${end < content.length ? '…' : ''}`;
}

// ── CRUD & FTS5 Search API ──

export function upsertResearchCacheEntry(input: {
  projectPath?: string;
  cacheKey: string;
  sourceKind: ResearchCacheSourceKind;
  url: string;
  finalUrl?: string;
  siteId?: string;
  title: string;
  contentMarkdown: string;
  etag?: string;
  fetchedAtMs?: number;
  ratingScope?: RatingScope;
  allowAdult?: boolean;
  readContext?: unknown;
}): ResearchCacheEntry | null {
  const trimmedProject = input.projectPath?.trim();
  if (!trimmedProject) return null;
  if (isShowcaseSandboxTarget(trimmedProject)) return null;
  const resolvedProject = path.resolve(trimmedProject);
  if (!existsSync(resolvedProject)) return null;

  const cacheKey = input.cacheKey.trim();
  if (!cacheKey) return null;

  const contentMarkdown = input.contentMarkdown;
  const fetchedAtMs =
    typeof input.fetchedAtMs === 'number' && Number.isFinite(input.fetchedAtMs)
      ? Math.trunc(input.fetchedAtMs)
      : Date.now();
  const updatedAtMs = Date.now();
  const finalUrl = input.finalUrl?.trim() || input.url.trim();
  const url = input.url.trim();
  const siteId = input.siteId?.trim() || null;
  const title = input.title.trim() || url || cacheKey;
  const summary = buildSummary(contentMarkdown);
  const charCount = contentMarkdown.length;
  const etag = input.etag?.trim() || null;
  const projectId = resolveAuthoritativeProjectId(resolvedProject);
  const allowAdult = resolveCacheAllowAdult(resolvedProject, input);
  const ratingScope = classifyResearchCacheRatingScope({
    explicitScope: input.ratingScope,
    title,
    url,
    finalUrl,
    contentMarkdown,
  });

  if (!allowAdult && ratingScope === 'adult_only') {
    return null;
  }

  try {
    const db = openProjectSqliteDatabase(resolvedProject);
    ensureResearchCacheTables(db);
    const existingRow = db
      .prepare('SELECT rating_scope FROM closure_research_cache WHERE cache_key = ? LIMIT 1')
      .get(cacheKey) as { rating_scope?: string | null } | undefined;
    if (!allowAdult && existingRow?.rating_scope === 'adult_only') {
      return null;
    }
    const effectiveRatingScope: RatingScope =
      existingRow?.rating_scope === 'adult_only' ? 'adult_only' : ratingScope;

    db.prepare(
      `INSERT INTO closure_research_cache (
         cache_key, project_id, source_kind, url, final_url, site_id,
         title, content_markdown, summary, char_count, etag,
         fetched_at_ms, promoted_material_id, rating_scope, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
         project_id           = excluded.project_id,
         source_kind          = excluded.source_kind,
         url                  = excluded.url,
         final_url            = excluded.final_url,
         site_id              = excluded.site_id,
         title                = excluded.title,
         content_markdown     = excluded.content_markdown,
         summary              = excluded.summary,
         char_count           = excluded.char_count,
         etag                 = COALESCE(excluded.etag, closure_research_cache.etag),
         fetched_at_ms        = excluded.fetched_at_ms,
         promoted_material_id = closure_research_cache.promoted_material_id,
         rating_scope         = CASE
                                  WHEN closure_research_cache.rating_scope = 'adult_only' OR excluded.rating_scope = 'adult_only'
                                  THEN 'adult_only'
                                  ELSE 'general'
                                END,
         updated_at_ms        = excluded.updated_at_ms`,
    ).run(
      cacheKey,
      projectId,
      input.sourceKind,
      url,
      finalUrl,
      siteId,
      title,
      contentMarkdown,
      summary,
      charCount,
      etag,
      fetchedAtMs,
      effectiveRatingScope,
      updatedAtMs,
    );

    const row = db
      .prepare(
        `SELECT cache_key, project_id, source_kind, url, final_url, site_id,
                title, content_markdown, summary, char_count, etag,
                fetched_at_ms, promoted_material_id, rating_scope
         FROM closure_research_cache
         WHERE cache_key = ? LIMIT 1`,
      )
      .get(cacheKey) as RawCacheRow | undefined;
    return row ? rowToEntry(row) : null;
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), cacheKey },
      'researchCachePool: upsert failed',
    );
    return null;
  }
}

export function getResearchCacheEntry(input: {
  projectPath?: string;
  cacheKey: string;
  maxAgeMs?: number;
  allowAdult?: boolean;
  readContext?: unknown;
}): ResearchCacheEntry | null {
  const cacheKey = input.cacheKey.trim();
  if (!cacheKey) return null;
  const maxAgeMs =
    input.maxAgeMs === undefined ? DEFAULT_RESEARCH_CACHE_MAX_AGE_MS : input.maxAgeMs;
  const allowAdult = resolveCacheAllowAdult(input.projectPath, input);

  return withExistingCacheDbReadonly(
    input.projectPath,
    (db) => {
      const selectScope = hasResearchCacheRatingScopeColumn(db) ? ', rating_scope' : '';
      const row = db
        .prepare(
          `SELECT cache_key, project_id, source_kind, url, final_url, site_id,
                  title, content_markdown, summary, char_count, etag,
                  fetched_at_ms, promoted_material_id${selectScope}
           FROM closure_research_cache
           WHERE cache_key = ? LIMIT 1`,
        )
        .get(cacheKey) as RawCacheRow | undefined;
      if (!row) return null;
      if (Number.isFinite(maxAgeMs) && maxAgeMs >= 0) {
        if (Date.now() - row.fetched_at_ms > maxAgeMs) return null;
      }
      const entry = rowToEntry(row);
      if (!allowAdult && entry.ratingScope === 'adult_only') return null;
      return entry;
    },
    null,
  );
}

export function searchResearchCachePool(input: {
  projectPath?: string;
  query: string;
  limit?: number;
  sourceKind?: ResearchCacheSourceKind;
  allowAdult?: boolean;
  readContext?: unknown;
}): ResearchCacheSearchHit[] {
  const query = input.query.trim();
  if (!query) return [];
  const limit =
    typeof input.limit === 'number' && Number.isFinite(input.limit)
      ? Math.min(Math.max(Math.trunc(input.limit), 1), 200)
      : 20;
  const allowAdult = resolveCacheAllowAdult(input.projectPath, input);

  return withExistingCacheDbReadonly(
    input.projectPath,
    (db) => {
      const terms = query
        .split(/\s+/)
        .map((t) => t.replace(/^["'`(（《【[]+|["'`）)》】\],，。；;]+$/g, '').trim())
        .filter((t) => t.length > 0);
      if (terms.length === 0) return [];

      const hasScopeCol = hasResearchCacheRatingScopeColumn(db);
      const selectCols = `c.cache_key, c.source_kind, c.title, c.url, c.final_url, c.site_id, c.summary, c.content_markdown, c.char_count, c.fetched_at_ms, c.promoted_material_id${hasScopeCol ? ', c.rating_scope' : ''}`;
      const scopeClause = !allowAdult && hasScopeCol ? " AND c.rating_scope != 'adult_only'" : '';
      const fetchLimit = !allowAdult ? Math.min(limit * 3, 500) : limit;
      const kindClause = input.sourceKind ? ' AND c.source_kind = ?' : '';
      const hasFts = hasResearchCacheFtsTable(db);

      const mapRows = (
        rows: Array<RawCacheRow & { fts_snippet?: string | null }>,
        snippetTerms: readonly string[],
      ): ResearchCacheSearchHit[] =>
        rows
          .map((row) => ({ row, ratingScope: classifyRowScope(row) }))
          .filter((item) => allowAdult || item.ratingScope !== 'adult_only')
          .slice(0, limit)
          .map(({ row, ratingScope }) => ({
            cacheKey: row.cache_key,
            sourceKind: row.source_kind,
            title: row.title,
            url: row.url,
            ...(row.site_id ? { siteId: row.site_id } : {}),
            snippet:
              row.fts_snippet?.trim() ||
              buildContextualSnippet(row.content_markdown, row.summary, snippetTerms),
            charCount: row.char_count,
            fetchedAtMs: row.fetched_at_ms,
            ...(row.promoted_material_id ? { promotedMaterialId: row.promoted_material_id } : {}),
            ratingScope,
          }));

      const runFts = (matchExpr: string, maxRows: number) => {
        const sql = `SELECT ${selectCols}, snippet(closure_research_cache_fts, 3, '', '', '…', 32) AS fts_snippet FROM closure_research_cache_fts f JOIN closure_research_cache c ON c.rowid = f.rowid WHERE closure_research_cache_fts MATCH ?${kindClause}${scopeClause} ORDER BY bm25(closure_research_cache_fts) ASC, c.fetched_at_ms DESC LIMIT ?`;
        return db
          .prepare(sql)
          .all(
            ...(input.sourceKind ? [matchExpr, input.sourceKind, maxRows] : [matchExpr, maxRows]),
          ) as Array<RawCacheRow & { fts_snippet?: string | null }>;
      };

      const runLike = (likeTerms: readonly string[], joiner: ' AND ' | ' OR ', maxRows: number) => {
        const conds = likeTerms
          .map(
            () =>
              `(lower(c.title) LIKE lower(?) ESCAPE '\\' OR lower(c.content_markdown) LIKE lower(?) ESCAPE '\\' OR lower(c.url) LIKE lower(?) ESCAPE '\\')`,
          )
          .join(joiner);
        const params: unknown[] = likeTerms.flatMap((t) => {
          const p = `%${escapeLikePattern(t)}%`;
          return [p, p, p];
        });
        if (input.sourceKind) params.push(input.sourceKind);
        params.push(maxRows);
        return db
          .prepare(
            `SELECT ${selectCols} FROM closure_research_cache c WHERE (${conds})${kindClause}${scopeClause} ORDER BY c.fetched_at_ms DESC LIMIT ?`,
          )
          .all(...params) as RawCacheRow[];
      };

      if (terms.length <= 4) {
        if (hasFts && terms.every((t) => t.length >= 3)) {
          try {
            const hits = mapRows(
              runFts(terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' '), fetchLimit),
              terms,
            );
            if (hits.length > 0) return hits;
          } catch {
            // Fall through to LIKE query if FTS5 query fails.
          }
        }
        const andHits = mapRows(runLike(terms, ' AND ', fetchLimit), terms);
        if (andHits.length > 0 || (terms.length <= 3 && query.length <= 24)) return andHits;
      }

      const anchors = extractSearchFocusAnchors(query);
      const baseTerms = anchors.allAnchors.length > 0 ? anchors.allAnchors : anchors.rawTokens;
      const expanded = baseTerms.flatMap((t) =>
        /^[\u4e00-\u9fff]{5,}$/.test(t) ? [t, ...expandCjkSubTerms(t).slice(0, 8)] : [t],
      );
      const recallTerms = [...new Set([...expanded, ...anchors.rawTokens])].slice(0, 16);
      if (recallTerms.length === 0) return [];
      const candidateLimit = Math.min(Math.max(limit * 6, 48), 200);
      const seenKeys = new Set<string>();
      const candidates: Array<RawCacheRow & { fts_snippet?: string | null }> = [];
      const addCandidates = (rows: Array<RawCacheRow & { fts_snippet?: string | null }>) => {
        for (const row of rows) {
          if (seenKeys.has(row.cache_key)) continue;
          seenKeys.add(row.cache_key);
          candidates.push(row);
        }
      };
      const trigramTerms = recallTerms.filter((t) => t.length >= 3);
      if (hasFts && trigramTerms.length > 0) {
        try {
          addCandidates(
            runFts(
              trigramTerms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR '),
              candidateLimit,
            ),
          );
        } catch {
          // Fall through to LIKE OR below.
        }
      }
      const shortTerms = recallTerms.filter((t) => t.length < 3);
      if (shortTerms.length > 0 || candidates.length === 0) {
        addCandidates(
          runLike(candidates.length === 0 ? recallTerms : shortTerms, ' OR ', candidateLimit),
        );
      }
      const ranked = rankRelevantCacheDocs(
        candidates,
        (r) => ({
          title: r.title,
          url: r.final_url || r.url,
          text: `${r.summary}\n${r.content_markdown}`,
          fetchedAtMs: r.fetched_at_ms,
        }),
        anchors,
      );
      return mapRows(ranked, recallTerms);
    },
    [],
  );
}

export function listResearchCacheEntries(input: {
  projectPath?: string;
  limit?: number;
  sourceKind?: ResearchCacheSourceKind;
  allowAdult?: boolean;
  readContext?: unknown;
}): ResearchCacheEntry[] {
  const limit =
    typeof input.limit === 'number' && Number.isFinite(input.limit)
      ? Math.min(Math.max(Math.trunc(input.limit), 1), 500)
      : 100;
  const allowAdult = resolveCacheAllowAdult(input.projectPath, input);

  return withExistingCacheDbReadonly(
    input.projectPath,
    (db) => {
      const hasScopeCol = hasResearchCacheRatingScopeColumn(db);
      const selectScope = hasScopeCol ? ', rating_scope' : '';
      const scopeWhere = !allowAdult && hasScopeCol ? "rating_scope != 'adult_only'" : '';
      const fetchLimit = !allowAdult ? Math.min(limit * 3, 1000) : limit;
      const whereParts: string[] = [];
      const params: unknown[] = [];
      if (input.sourceKind) {
        whereParts.push('source_kind = ?');
        params.push(input.sourceKind);
      }
      if (scopeWhere) whereParts.push(scopeWhere);
      const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
      params.push(fetchLimit);
      const sql = `SELECT cache_key, project_id, source_kind, url, final_url, site_id,
                title, content_markdown, summary, char_count, etag,
                fetched_at_ms, promoted_material_id${selectScope}
         FROM closure_research_cache
         ${whereClause}
         ORDER BY fetched_at_ms DESC
         LIMIT ?`;
      const rows = db.prepare(sql).all(...params) as RawCacheRow[];
      return rows
        .map(rowToEntry)
        .filter((entry) => allowAdult || entry.ratingScope !== 'adult_only')
        .slice(0, limit);
    },
    [],
  );
}

// ── Promotion to Project Material Library ──

function buildFallbackOnlineFileName(title: string, cacheKey: string, width: number): string {
  const base = (sanitizeDiskName(title) || 'research-note').slice(0, 64);
  const sha = createHash('sha256').update(cacheKey, 'utf-8').digest('hex').slice(0, width);
  return `${base}-${sha}.md`;
}

export async function promoteResearchCacheToMaterial(input: {
  projectPath: string;
  cacheKey: string;
  category?: 'community-wiki' | 'criticism' | 'author-interview' | 'other';
  allowAdult?: boolean;
  readContext?: unknown;
}): Promise<
  | { ok: true; materialId: string; relPath: string; title: string; ratingScope: RatingScope }
  | { ok: false; error: string }
> {
  const projectPath = input.projectPath?.trim();
  const cacheKey = input.cacheKey?.trim();
  if (!projectPath) {
    return { ok: false, error: '未指定项目目录，无法将考据缓存转正为项目材料。' };
  }
  if (!cacheKey) {
    return { ok: false, error: '缺少 cacheKey，无法定位待转正的考据缓存条目。' };
  }
  if (isShowcaseSandboxTarget(projectPath)) {
    return {
      ok: false,
      error: 'showcase-sandbox-readonly: 当前为 00000 示范书只读沙盒，禁止写入项目材料目录。',
    };
  }

  const resolvedProject = path.resolve(projectPath);
  if (!existsSync(resolvedProject)) {
    return { ok: false, error: `项目目录不存在：${resolvedProject}` };
  }

  const allowAdult = resolveCacheAllowAdult(resolvedProject, input);
  const entry = getResearchCacheEntry({
    projectPath: resolvedProject,
    cacheKey,
    maxAgeMs: Number.POSITIVE_INFINITY,
    allowAdult,
  });
  if (!entry) {
    return { ok: false, error: `未在项目考据缓存池中找到条目（cacheKey: ${cacheKey}）。` };
  }
  if (!allowAdult && entry.ratingScope === 'adult_only') {
    return { ok: false, error: `未在项目考据缓存池中找到条目（cacheKey: ${cacheKey}）。` };
  }
  if (!entry.contentMarkdown.trim()) {
    return { ok: false, error: '缓存条目正文为空，无法转正为项目材料。' };
  }

  const category = input.category ?? (entry.sourceKind === 'wiki' ? 'community-wiki' : 'other');

  try {
    assertNotShowcaseSandboxWrite(resolvedProject);
    assertWritableSafePath(resolvedProject);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'showcase-sandbox-readonly',
    };
  }

  // Lazy dynamic imports break circular dependency with onlineMaterial / materialIndexer / projectFileIpc
  const [onlineMod, indexerMod, ingestMod, fileIpcMod] = await Promise.all([
    import('../ipc/toolHandlers/onlineMaterial'),
    import('../db/materialIndexer'),
    import('../ipc/toolHandlers/materialIngest'),
    import('../ipc/projectFileIpc'),
  ]);

  const mapped = onlineMod.categoryToProvenanceDefaults(category);
  const canonicalUrl = entry.finalUrl || entry.url;
  const projectId = resolveAuthoritativeProjectId(resolvedProject);

  return runWithinProjectLock(resolvedProject, async () => {
    const materialsRoot = path.join(resolvedProject, 'materials');
    const onlineDir = path.join(materialsRoot, onlineMod.ONLINE_SOURCE_DIR);
    assertWithinProject(resolvedProject, onlineDir);
    assertWritableSafePath(onlineDir);

    let fileName: string | null = null;
    for (const width of onlineMod.ONLINE_STEM_HASH_WIDTHS) {
      const candidate = /^https?:\/\//i.test(canonicalUrl)
        ? onlineMod.onlineFileNameFor(canonicalUrl, width)
        : buildFallbackOnlineFileName(entry.title, entry.cacheKey, width);
      const absCandidate = path.join(onlineDir, candidate);
      if (!existsSync(absCandidate)) {
        fileName = candidate;
        break;
      }
      const relCandidate = `${onlineMod.ONLINE_SOURCE_DIR}/${candidate}`;
      const existingRow = (() => {
        try {
          return indexerMod.getMaterialRow(
            ingestMod.materialIdFor(
              'project',
              ingestMod.materialSourcePath('project', relCandidate),
              projectId,
            ),
          );
        } catch {
          return null;
        }
      })();
      if (
        existingRow === null ||
        existingRow.provenance.url === entry.url ||
        existingRow.provenance.url === canonicalUrl
      ) {
        fileName = candidate;
        break;
      }
    }
    if (!fileName) {
      return {
        ok: false,
        error: '在线材料路径占位冲突（sha 宽度阶梯用尽），请检查 materials/online/ 目录。',
      };
    }

    const relInMaterials = `${onlineMod.ONLINE_SOURCE_DIR}/${fileName}`;
    const absTarget = path.join(onlineDir, fileName);
    assertWithinProject(resolvedProject, absTarget);
    assertWritableSafePath(absTarget);

    const fetchedDate = new Date(entry.fetchedAtMs).toISOString().slice(0, 10);
    const provenanceLines = [
      `> 标题：${entry.title}`,
      ...(canonicalUrl ? [`> 来源网址：${canonicalUrl}`] : []),
      `> 缓存类型：${entry.sourceKind}${entry.siteId ? `（${entry.siteId}）` : ''}`,
      `> 原始抓取日期：${fetchedDate}`,
    ];
    const adultFrontmatter =
      entry.ratingScope === 'adult_only' ? '---\nrating_scope: adult_only\n---\n\n' : '';
    const diskContent = `${adultFrontmatter}${provenanceLines.join('\n')}\n\n---\n\n${entry.contentMarkdown}`;

    mkdirSync(onlineDir, { recursive: true });
    registerSelfWrite(absTarget);
    atomicWriteFileSync(absTarget, diskContent, 'utf-8');

    let materialId: string | undefined;
    try {
      const reg = await indexerMod.registerMaterial(
        { scope: 'project', projectDir: resolvedProject },
        relInMaterials,
        {
          provenanceOverrides: {
            medium: mapped.medium,
            tier: mapped.tier,
            via: 'web-fetch',
            url: canonicalUrl || null,
          },
          nameOverride: entry.title,
        },
      );
      if (reg.outcome === 'registered' || reg.outcome === 'reused') {
        materialId = reg.materialId;
      } else if (reg.outcome === 'rejected') {
        return {
          ok: false,
          error: `材料已落盘至 materials/${relInMaterials}，但自动登记失败：${reg.reason ?? 'unknown'}`,
        };
      }
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), cacheKey, relInMaterials },
        'researchCachePool: registerMaterial after promote threw; falling back to deterministic materialId',
      );
    }

    if (!materialId) {
      materialId = ingestMod.materialIdFor(
        'project',
        ingestMod.materialSourcePath('project', relInMaterials),
        projectId,
      );
    }

    try {
      const db = openProjectSqliteDatabase(resolvedProject);
      ensureResearchCacheTables(db);
      db.prepare(
        'UPDATE closure_research_cache SET promoted_material_id = ?, updated_at_ms = ? WHERE cache_key = ?',
      ).run(materialId, Date.now(), cacheKey);
    } catch (err) {
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), cacheKey, materialId },
        'researchCachePool: failed to backfill promoted_material_id',
      );
    }

    const relPath = `materials/${relInMaterials}`;
    await fileIpcMod
      .publishDerivedSourceFileBestEffort(resolvedProject, relPath)
      .catch(() => undefined);
    sendMaterialChanged({
      scope: 'project',
      projectId,
      materialId,
      reason: 'imported',
    });

    return {
      ok: true,
      materialId,
      relPath,
      title: entry.title,
      ratingScope: entry.ratingScope,
    };
  });
}
