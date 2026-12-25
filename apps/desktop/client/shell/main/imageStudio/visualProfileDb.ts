/**
 * User-local private SQLite FTS5 storage manager for Personal Prompt Codex entries,
 * On-Demand Community Dictionary Packs, and Dual-Rail Scope Preferences.
 *
 * Security & Isolation Invariants:
 * - Strictly writes inside the user's local profile directory (NEVER into Closure source or resources/visual-kb/).
 * - Enforces dual-rail `rating_scope IN ('general', 'adult_only')` and exposes fail-closed
 *   `v_general_personal_codex_entries` / `v_general_community_dict_entries` views.
 * - Default scope preferences are strictly fail-closed: `includeLocalAdultRail = false`.
 */

import fs from 'node:fs';
import path from 'node:path';
import type BetterSqlite3 from 'better-sqlite3';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import {
  visualDictionaryScopePreferencesSchema,
  type CommunityDictionaryPackId,
  type VisualContentRail,
  type VisualDictionaryScopePreferences,
} from '@closure/shared-contracts';

export const VISUAL_USER_DB_FILENAME = 'visual-user-dictionary.sqlite';
export const VISUAL_PACKS_DIRNAME = 'visual-packs';

export interface VisualProfileDbHandle {
  readonly db: BetterSqlite3.Database;
  readonly profileDir: string;
  readonly dbPath: string;
  readonly packsDir: string;
  close(): void;
}

const STRICT_EXPLICIT_EN_RE =
  /\b(nsfw|r18|r-18|nude|naked|nipples?|areolae?|breasts?|boobs?|tits|titties|cleavage|bikini|lingerie|underwear|panties|bra|thong|pussy|vagina|vaginal|vulva|clitoris|penis|cock|dick|cum|cumshot|semen|orgasm|masturbat(?:e|ion|ing)|fellatio|cunnilingus|paizuri|handjob|blowjob|anal|anus|buttplug|dildo|vibrator|sex|hentai|ahegao|bdsm|shibari|bukkake|rape|incest|loli|shota|cameltoe|upskirt|futanari|mating[ _-]+press|topless|bottomless|uncensored|censored)\b/i;

const STRICT_EXPLICIT_ZH_RE =
  /(色色|色情|露点|裸体|全裸|半裸|乳头|乳晕|乳房|巨乳|爆乳|阴部|私处|阴蒂|阴茎|肉棒|鸡巴|阴道|小穴|高潮|潮吹|射精|精液|自慰|手淫|口交|乳交|肛交|性交|做爱|内衣|内裤|胸罩|文胸|比基尼|情趣|里番|工口|18禁|成人向|按摩棒|跳蛋)/;

const SAFE_ENGLISH_EXCEPTIONS = new Set([
  'breast_pocket',
  'breast pocket',
  'brass',
  'bracelet',
  'brand',
  'brave',
  'braid',
  'braids',
  'twin_braids',
]);

/**
 * Resolves the user-local writable visual profile directory.
 * Never points into bundled `resources/visual-kb` or repository source directories.
 */
export function resolveVisualProfileDir(explicitProfileDir?: string): string {
  const candidate =
    explicitProfileDir?.trim() ||
    process.env.CLOSURE_VISUAL_PROFILE_DIR?.trim() ||
    (process.env.CLOSURE_APP_DATA_DIR?.trim()
      ? path.join(process.env.CLOSURE_APP_DATA_DIR.trim(), 'visual-profile')
      : path.join(resolveClosureDataDir(), 'visual-profile'));

  const resolved = path.resolve(candidate);
  const normalized = resolved.replace(/\\/g, '/').toLowerCase();
  if (
    normalized.includes('/resources/visual-kb') ||
    normalized.includes('/apps/desktop/client/shell/main') ||
    normalized.includes('/packages/shared-contracts/src')
  ) {
    throw new Error(
      `Refusing to write user visual profile data into repository/bundled source path: ${resolved}`,
    );
  }
  return resolved;
}

/**
 * Generates deduplicated ASCII subtokens and CJK bigrams/trigrams so SQLite FTS5
 * `unicode61` tokenizer matches Chinese substrings cleanly.
 */
export function buildCjkSearchTokens(texts: readonly string[]): string {
  const tokens = new Set<string>();
  const addToken = (t: string): void => {
    const clean = t.trim().toLowerCase();
    if (clean.length > 0 && tokens.size < 256) {
      tokens.add(clean);
    }
  };

  for (const raw of texts) {
    if (!raw) continue;
    // Split ASCII identifiers (underscores, hyphens, colons, parens, slashes)
    const asciiParts = raw.toLowerCase().match(/[a-z0-9]+/g);
    if (asciiParts) {
      for (const p of asciiParts) {
        addToken(p);
      }
    }
    // Extract CJK runs and emit 1-grams (for short terms), 2-grams, and 3-grams
    const cjkRuns = raw.match(/[\u4e00-\u9fff]+/g);
    if (cjkRuns) {
      for (const run of cjkRuns) {
        addToken(run);
        const chars = Array.from(run);
        for (let i = 0; i < chars.length; i++) {
          if (chars.length <= 4) {
            addToken(chars[i]);
          }
          if (i + 1 < chars.length) {
            addToken(chars[i] + chars[i + 1]);
          }
          if (i + 2 < chars.length) {
            addToken(chars[i] + chars[i + 1] + chars[i + 2]);
          }
        }
      }
    }
  }
  return Array.from(tokens).join(' ');
}

/**
 * Sanitizes an arbitrary user search query into a safe SQLite FTS5 `MATCH` expression.
 * Quotes every token to avoid syntax errors on `:`, `-`, `(`, `)`, `*`, `^`, `+`, or boolean keywords.
 */
export function buildSafeFts5Query(rawQuery: string): string | null {
  const trimmed = rawQuery.trim();
  if (!trimmed) return null;

  // Split on whitespace and punctuation separators while preserving CJK & alphanumeric words,
  // and drop pure-delimiter/symbol tokens (e.g. "--", "__") that yield zero unicode61 tokens.
  const parts = trimmed
    .replace(/['"`]/g, ' ')
    .split(/[\s,，、;；/\\|()[\]{}:：]+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && /[\p{L}\p{N}]/u.test(p));

  if (parts.length === 0) return null;

  const clauses: string[] = [];
  for (const part of parts.slice(0, 12)) {
    const escaped = part.replace(/"/g, '""');
    // For ASCII words >= 2 chars containing at least one alphanumeric char, allow prefix matching;
    // for CJK or single-char tokens use exact quoted token.
    if (/^[a-z0-9_-]{2,}$/i.test(part) && /[a-z0-9]/i.test(part)) {
      clauses.push(`"${escaped}"*`);
    } else {
      clauses.push(`"${escaped}"`);
    }
  }
  return clauses.length > 0 ? clauses.join(' AND ') : null;
}

/**
 * Deterministic classifier for `general` vs `adult_only` rating scope when
 * `autoDetectRatingScope` is enabled during local user import or community pack ingestion.
 */
export function detectRatingScopeFromText(text: string, pathHint = ''): VisualContentRail {
  const combined = `${pathHint} ${text}`.trim();
  if (!combined) return 'general';

  const lowered = combined.toLowerCase();
  if (SAFE_ENGLISH_EXCEPTIONS.has(lowered)) {
    return 'general';
  }
  const normalizedSpace = lowered.replace(/[_/\\-]+/g, ' ');
  // Remove known safe compound phrases before checking English explicit word boundaries
  const scrubbed = normalizedSpace.replace(/\bbreast pocket\b/g, '');
  if (STRICT_EXPLICIT_EN_RE.test(scrubbed) || STRICT_EXPLICIT_ZH_RE.test(combined)) {
    return 'adult_only';
  }
  return 'general';
}

export function normalizeTagNorm(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, '_');
}

export function normalizeTagSpace(raw: string): string {
  return raw.trim().toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ');
}

function initializeVisualProfileSchema(db: BetterSqlite3.Database): void {
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS personal_codex_sources (
      source_id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('files', 'directory')),
      root_paths_json TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      general_entry_count INTEGER NOT NULL DEFAULT 0,
      adult_only_entry_count INTEGER NOT NULL DEFAULT 0,
      imported_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS personal_codex_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id TEXT NOT NULL UNIQUE,
      source_id TEXT NOT NULL REFERENCES personal_codex_sources(source_id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      section_path_json TEXT NOT NULL DEFAULT '[]',
      kind TEXT NOT NULL DEFAULT 'note',
      target_generation TEXT NOT NULL DEFAULT 'hybrid',
      rating_scope TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general', 'adult_only')),
      positive_prompt TEXT NOT NULL DEFAULT '',
      negative_prompt TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      notes_zh TEXT NOT NULL DEFAULT '',
      source_file TEXT NOT NULL DEFAULT '',
      source_format TEXT NOT NULL DEFAULT '',
      search_tokens TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_personal_codex_entries_source_rail
      ON personal_codex_entries(source_id, rating_scope);

    CREATE VIRTUAL TABLE IF NOT EXISTS personal_codex_entries_fts USING fts5(
      title,
      positive_prompt,
      negative_prompt,
      tags_json,
      notes_zh,
      section_path_json,
      search_tokens,
      content='personal_codex_entries',
      content_rowid='id',
      tokenize='unicode61'
    );

    CREATE TRIGGER IF NOT EXISTS trg_personal_codex_entries_ai
    AFTER INSERT ON personal_codex_entries BEGIN
      INSERT INTO personal_codex_entries_fts(
        rowid, title, positive_prompt, negative_prompt, tags_json, notes_zh, section_path_json, search_tokens
      ) VALUES (
        new.id, new.title, new.positive_prompt, new.negative_prompt, new.tags_json, new.notes_zh, new.section_path_json, new.search_tokens
      );
    END;

    CREATE TRIGGER IF NOT EXISTS trg_personal_codex_entries_ad
    AFTER DELETE ON personal_codex_entries BEGIN
      INSERT INTO personal_codex_entries_fts(
        personal_codex_entries_fts, rowid, title, positive_prompt, negative_prompt, tags_json, notes_zh, section_path_json, search_tokens
      ) VALUES (
        'delete', old.id, old.title, old.positive_prompt, old.negative_prompt, old.tags_json, old.notes_zh, old.section_path_json, old.search_tokens
      );
    END;

    CREATE TRIGGER IF NOT EXISTS trg_personal_codex_entries_au
    AFTER UPDATE ON personal_codex_entries BEGIN
      INSERT INTO personal_codex_entries_fts(
        personal_codex_entries_fts, rowid, title, positive_prompt, negative_prompt, tags_json, notes_zh, section_path_json, search_tokens
      ) VALUES (
        'delete', old.id, old.title, old.positive_prompt, old.negative_prompt, old.tags_json, old.notes_zh, old.section_path_json, old.search_tokens
      );
      INSERT INTO personal_codex_entries_fts(
        rowid, title, positive_prompt, negative_prompt, tags_json, notes_zh, section_path_json, search_tokens
      ) VALUES (
        new.id, new.title, new.positive_prompt, new.negative_prompt, new.tags_json, new.notes_zh, new.section_path_json, new.search_tokens
      );
    END;

    CREATE VIEW IF NOT EXISTS v_general_personal_codex_entries AS
      SELECT e.*
      FROM personal_codex_entries e
      JOIN personal_codex_sources s ON s.source_id = e.source_id
      WHERE e.rating_scope = 'general' AND s.enabled = 1;

    CREATE TABLE IF NOT EXISTS community_dict_packs (
      pack_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      author TEXT NOT NULL,
      license TEXT NOT NULL,
      description TEXT NOT NULL,
      download_url TEXT NOT NULL,
      format TEXT NOT NULL,
      contains_adult_tagged_entries INTEGER NOT NULL DEFAULT 1,
      expected_sha256 TEXT,
      actual_sha256 TEXT,
      local_archive_path TEXT,
      entry_count INTEGER NOT NULL DEFAULT 0,
      general_count INTEGER NOT NULL DEFAULT 0,
      adult_only_count INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      installed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS community_dict_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pack_id TEXT NOT NULL REFERENCES community_dict_packs(pack_id) ON DELETE CASCADE,
      tag_norm TEXT NOT NULL,
      tag_space TEXT NOT NULL,
      zh_name TEXT NOT NULL DEFAULT '',
      zh_aliases TEXT NOT NULL DEFAULT '',
      en_aliases TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'Unsorted',
      danbooru_cat INTEGER NOT NULL DEFAULT 0,
      popularity INTEGER NOT NULL DEFAULT 0,
      rating_scope TEXT NOT NULL DEFAULT 'general' CHECK (rating_scope IN ('general', 'adult_only')),
      search_tokens TEXT NOT NULL DEFAULT '',
      UNIQUE(pack_id, tag_norm)
    );

    CREATE INDEX IF NOT EXISTS idx_community_dict_entries_pack_rail
      ON community_dict_entries(pack_id, rating_scope, popularity DESC);

    CREATE INDEX IF NOT EXISTS idx_community_dict_entries_tag_norm
      ON community_dict_entries(tag_norm, rating_scope);

    CREATE VIRTUAL TABLE IF NOT EXISTS community_dict_entries_fts USING fts5(
      tag_norm,
      tag_space,
      zh_name,
      zh_aliases,
      en_aliases,
      category,
      search_tokens,
      content='community_dict_entries',
      content_rowid='id',
      tokenize='unicode61'
    );

    CREATE TRIGGER IF NOT EXISTS trg_community_dict_entries_ai
    AFTER INSERT ON community_dict_entries BEGIN
      INSERT INTO community_dict_entries_fts(
        rowid, tag_norm, tag_space, zh_name, zh_aliases, en_aliases, category, search_tokens
      ) VALUES (
        new.id, new.tag_norm, new.tag_space, new.zh_name, new.zh_aliases, new.en_aliases, new.category, new.search_tokens
      );
    END;

    CREATE TRIGGER IF NOT EXISTS trg_community_dict_entries_ad
    AFTER DELETE ON community_dict_entries BEGIN
      INSERT INTO community_dict_entries_fts(
        community_dict_entries_fts, rowid, tag_norm, tag_space, zh_name, zh_aliases, en_aliases, category, search_tokens
      ) VALUES (
        'delete', old.id, old.tag_norm, old.tag_space, old.zh_name, old.zh_aliases, old.en_aliases, old.category, old.search_tokens
      );
    END;

    CREATE TRIGGER IF NOT EXISTS trg_community_dict_entries_au
    AFTER UPDATE ON community_dict_entries BEGIN
      INSERT INTO community_dict_entries_fts(
        community_dict_entries_fts, rowid, tag_norm, tag_space, zh_name, zh_aliases, en_aliases, category, search_tokens
      ) VALUES (
        'delete', old.id, old.tag_norm, old.tag_space, old.zh_name, old.zh_aliases, old.en_aliases, old.category, old.search_tokens
      );
      INSERT INTO community_dict_entries_fts(
        rowid, tag_norm, tag_space, zh_name, zh_aliases, en_aliases, category, search_tokens
      ) VALUES (
        new.id, new.tag_norm, new.tag_space, new.zh_name, new.zh_aliases, new.en_aliases, new.category, new.search_tokens
      );
    END;

    CREATE VIEW IF NOT EXISTS v_general_community_dict_entries AS
      SELECT e.*
      FROM community_dict_entries e
      JOIN community_dict_packs p ON p.pack_id = e.pack_id
      WHERE e.rating_scope = 'general' AND p.enabled = 1;

    CREATE TABLE IF NOT EXISTS visual_scope_prefs (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      include_local_adult_rail INTEGER NOT NULL DEFAULT 0,
      link_safe_visual_blur_shield INTEGER NOT NULL DEFAULT 0,
      enabled_community_pack_ids_json TEXT NOT NULL DEFAULT '[]',
      enabled_codex_source_ids_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );
  `);
}

/**
 * Opens (and initializes if needed) the user-local private visual profile SQLite database.
 */
export function openVisualProfileDb(explicitProfileDir?: string): VisualProfileDbHandle {
  const profileDir = resolveVisualProfileDir(explicitProfileDir);
  const packsDir = path.join(profileDir, VISUAL_PACKS_DIRNAME);
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(packsDir, { recursive: true });

  const dbPath = path.join(profileDir, VISUAL_USER_DB_FILENAME);
  const db = openManagedSqliteDatabase(dbPath);
  initializeVisualProfileSchema(db);

  return {
    db,
    profileDir,
    dbPath,
    packsDir,
    close(): void {
      if (db.open) {
        db.close();
      }
    },
  };
}

/**
 * Opens the user-local private visual profile SQLite database in readonly mode if it already exists,
 * or returns null when the user has never imported codex / community packs yet.
 */
export function openVisualProfileDbIfExists(
  explicitProfileDir?: string,
): VisualProfileDbHandle | null {
  const profileDir = resolveVisualProfileDir(explicitProfileDir);
  const dbPath = path.join(profileDir, VISUAL_USER_DB_FILENAME);
  if (!fs.existsSync(dbPath)) {
    return null;
  }
  const packsDir = path.join(profileDir, VISUAL_PACKS_DIRNAME);
  const db = openManagedSqliteDatabase(dbPath, { readonly: true, fileMustExist: true });
  return {
    db,
    profileDir,
    dbPath,
    packsDir,
    close(): void {
      if (db.open) {
        db.close();
      }
    },
  };
}

interface ScopePrefsRow {
  include_local_adult_rail: number;
  link_safe_visual_blur_shield: number;
  enabled_community_pack_ids_json: string;
  enabled_codex_source_ids_json: string;
}

function safeParseStringArray(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === 'string' && x.length > 0)
      : [];
  } catch {
    return [];
  }
}

export function readScopePreferencesFromDb(
  db: BetterSqlite3.Database,
): VisualDictionaryScopePreferences {
  const row = db
    .prepare(
      `SELECT include_local_adult_rail, link_safe_visual_blur_shield,
              enabled_community_pack_ids_json, enabled_codex_source_ids_json
       FROM visual_scope_prefs
       WHERE id = 1`,
    )
    .get() as ScopePrefsRow | undefined;

  if (!row) {
    return visualDictionaryScopePreferencesSchema.parse({
      includeLocalAdultRail: false,
      linkSafeVisualBlurShield: false,
      enabledCommunityPackIds: [],
      enabledCodexSourceIds: [],
    });
  }

  return visualDictionaryScopePreferencesSchema.parse({
    includeLocalAdultRail: row.include_local_adult_rail === 1,
    linkSafeVisualBlurShield: row.link_safe_visual_blur_shield === 1,
    enabledCommunityPackIds: safeParseStringArray(row.enabled_community_pack_ids_json),
    enabledCodexSourceIds: safeParseStringArray(row.enabled_codex_source_ids_json),
  });
}

export function writeScopePreferencesToDb(
  db: BetterSqlite3.Database,
  patch: Partial<VisualDictionaryScopePreferences>,
): VisualDictionaryScopePreferences {
  const current = readScopePreferencesFromDb(db);
  const next = visualDictionaryScopePreferencesSchema.parse({
    includeLocalAdultRail: patch.includeLocalAdultRail ?? current.includeLocalAdultRail,
    linkSafeVisualBlurShield: patch.linkSafeVisualBlurShield ?? current.linkSafeVisualBlurShield,
    enabledCommunityPackIds: patch.enabledCommunityPackIds ?? current.enabledCommunityPackIds,
    enabledCodexSourceIds: patch.enabledCodexSourceIds ?? current.enabledCodexSourceIds,
  });

  db.prepare(
    `INSERT INTO visual_scope_prefs (
       id, include_local_adult_rail, link_safe_visual_blur_shield,
       enabled_community_pack_ids_json, enabled_codex_source_ids_json, updated_at
     ) VALUES (1, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       include_local_adult_rail = excluded.include_local_adult_rail,
       link_safe_visual_blur_shield = excluded.link_safe_visual_blur_shield,
       enabled_community_pack_ids_json = excluded.enabled_community_pack_ids_json,
       enabled_codex_source_ids_json = excluded.enabled_codex_source_ids_json,
       updated_at = excluded.updated_at`,
  ).run(
    next.includeLocalAdultRail ? 1 : 0,
    next.linkSafeVisualBlurShield ? 1 : 0,
    JSON.stringify(next.enabledCommunityPackIds),
    JSON.stringify(next.enabledCodexSourceIds),
    new Date().toISOString(),
  );

  return next;
}

export function addEnabledCodexSourceToPrefs(db: BetterSqlite3.Database, sourceId: string): void {
  const prefs = readScopePreferencesFromDb(db);
  if (!prefs.enabledCodexSourceIds.includes(sourceId)) {
    writeScopePreferencesToDb(db, {
      enabledCodexSourceIds: [...prefs.enabledCodexSourceIds, sourceId],
    });
  }
}

export function setCodexSourceEnabledInPrefs(
  db: BetterSqlite3.Database,
  sourceId: string,
  enabled: boolean,
): void {
  const prefs = readScopePreferencesFromDb(db);
  const filtered = prefs.enabledCodexSourceIds.filter((id) => id !== sourceId);
  writeScopePreferencesToDb(db, {
    enabledCodexSourceIds: enabled ? [...filtered, sourceId] : filtered,
  });
}

export function setCommunityPackEnabledInPrefs(
  db: BetterSqlite3.Database,
  packId: CommunityDictionaryPackId,
  enabled: boolean,
): void {
  const prefs = readScopePreferencesFromDb(db);
  const filtered = prefs.enabledCommunityPackIds.filter((id) => id !== packId);
  writeScopePreferencesToDb(db, {
    enabledCommunityPackIds: enabled ? [...filtered, packId] : filtered,
  });
}
