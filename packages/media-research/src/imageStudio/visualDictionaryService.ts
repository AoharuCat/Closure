/**
 * Unified Visual Dictionary & Knowledge Base Service.
 *
 * - Connects read-only to built-in `visual-dictionary.sqlite` (resolving both dev
 *   `resources/visual-kb/visual-dictionary.sqlite` and packaged
 *   `${process.resourcesPath}/visual-kb/visual-dictionary.sqlite`).
 * - Strictly locks built-in queries to fail-closed views:
 *   `v_general_tags`, `v_general_recipes`, `v_general_guides`, and `visual_credits_attributions` (20 entries).
 * - Federates queries with the user's local `profile` private SQLite FTS5
 *   (`personal_codex_entries` & `community_dict_entries`):
 *   local `adult_only` entries are ONLY included when BOTH:
 *     1) User local preference `includeLocalAdultRail === true`, AND
 *     2) Caller explicitly passes authorized scope (`requestedRail === 'adult_only'`
 *        AND `projectAdultRailEnabled === true`).
 *   Default queries strictly leak 0 `adult_only` entries.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type BetterSqlite3 from 'better-sqlite3';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import {
  BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS,
  assertVisualRailAccess,
  visualTagSuggestionSchema,
  type VisualContentRail,
  type VisualDictionaryScopePreferences,
  type VisualTagCategory,
  type VisualTagSuggestion,
  type VisualTagTier,
} from '@closure/shared-contracts';
import {
  buildSafeFts5Query,
  normalizeTagNorm,
  openVisualProfileDbIfExists,
  readScopePreferencesFromDb,
  type VisualProfileDbHandle,
} from './visualProfileDb';

export interface VisualDictionaryServiceOptions {
  /** Override path to built-in `visual-dictionary.sqlite` (for tests or custom installs). */
  builtinDbPath?: string;
  /** Override user-local profile directory containing private `visual-user-dictionary.sqlite`. */
  profileDir?: string;
}

export interface VisualDictionaryQueryScope {
  /** Defaults to `'general'`. Requesting `'adult_only'` fails closed unless authorized. */
  requestedRail?: VisualContentRail;
  /** Explicit project/session authorization flag (must be `true` to unlock `'adult_only'`). */
  projectAdultRailEnabled?: boolean;
  /**
   * When true (default), requesting `requestedRail: 'adult_only'` while
   * `projectAdultRailEnabled !== true` throws via `assertVisualRailAccess`.
   * When false, silently degrades to fail-closed `'general'` only.
   */
  strictScopeCheck?: boolean;
}

export interface VisualTagSearchItem extends VisualTagSuggestion {
  readonly tagNorm: string;
  readonly tagSpace: string;
  readonly preserveParens: boolean;
  readonly source: 'builtin' | 'community_pack';
  readonly sourcePack: string;
}

export interface VisualRecipeRecord {
  readonly id: number;
  readonly recipeKey: string;
  readonly title: string;
  readonly recipeKind: string;
  readonly domain: string;
  readonly naVersion: string;
  readonly promptPositive: string;
  readonly promptNegative: string;
  readonly charCaptions: unknown[];
  readonly nluNotes: string;
  readonly params: Record<string, unknown>;
  readonly tags: string[];
  readonly sourceDoc: string;
  readonly sourceSection: string;
  readonly rail: VisualContentRail;
  readonly source: 'builtin' | 'personal_codex';
}

export interface VisualGuideRecord {
  readonly id: number;
  readonly guideKey: string;
  readonly title: string;
  readonly topic: string;
  readonly naVersion: string;
  readonly summary: string;
  readonly rules: string[];
  readonly examples: string[];
  readonly sourceDoc: string;
  readonly rail: VisualContentRail;
}

export interface VisualCreditRow {
  readonly id: number;
  readonly packId: string;
  readonly name: string;
  readonly authors: string;
  readonly sourceUrl: string;
  readonly licenseSpdx: string;
  readonly licenseNotice: string;
  readonly scopeSummary: string;
  readonly rail: VisualContentRail;
  readonly sortOrder: number;
}

export interface PersonalCodexSearchRecord {
  readonly entryId: string;
  readonly sourceId: string;
  readonly sourceLabel: string;
  readonly title: string;
  readonly sectionPath: string[];
  readonly kind: string;
  readonly targetGeneration: string;
  readonly rail: VisualContentRail;
  readonly positivePrompt: string;
  readonly negativePrompt: string;
  readonly tags: string[];
  readonly notesZh: string;
  readonly sourceFile: string;
  readonly sourceFormat: string;
}

export interface VisualDictionaryStats {
  readonly builtinDbPath: string | null;
  readonly builtinConnected: boolean;
  readonly tagsGeneral: number;
  readonly recipesGeneral: number;
  readonly guidesGeneral: number;
  readonly creditsTotal: number;
  readonly localProfileConnected: boolean;
  readonly includeLocalAdultRail: boolean;
  readonly personalCodexGeneral: number;
  readonly personalCodexAdultOnly: number;
  readonly communityDictGeneral: number;
  readonly communityDictAdultOnly: number;
}

const CATEGORY_DB_TO_CONTRACT: Readonly<Record<string, VisualTagCategory>> = {
  ArtistEra: 'artist_era',
  artist_era: 'artist_era',
  Subject: 'subject',
  subject: 'subject',
  Identity: 'identity',
  identity: 'identity',
  Body: 'body',
  body: 'body',
  Clothing: 'clothing',
  clothing: 'clothing',
  Action: 'action',
  action: 'action',
  Environment: 'environment',
  environment: 'environment',
  Composition: 'composition',
  composition: 'composition',
  StyleQuality: 'style_quality',
  style_quality: 'style_quality',
  Unsorted: 'unsorted',
  unsorted: 'unsorted',
};

const CONTRACT_TO_CATEGORY_DB: Readonly<Record<VisualTagCategory, string>> = {
  artist_era: 'ArtistEra',
  subject: 'Subject',
  identity: 'Identity',
  body: 'Body',
  clothing: 'Clothing',
  action: 'Action',
  environment: 'Environment',
  composition: 'Composition',
  style_quality: 'StyleQuality',
  unsorted: 'Unsorted',
};

function mapCategoryToContract(raw: string): VisualTagCategory {
  return CATEGORY_DB_TO_CONTRACT[raw] ?? 'unsorted';
}

function mapTierToContract(rawTier: string, danbooruCat: number): VisualTagTier {
  switch (rawTier) {
    case 'nai_control':
      return 'nai_control';
    case 'danbooru_meta':
      return 'danbooru_meta';
    case 'danbooru_dso':
      return 'danbooru_dso';
    case 'artist_whitelist':
      return 'artist_whitelist';
    case 'nlu_prose_phrase':
      return 'nlu_prose_phrase';
    case 'dropped_slop':
      return 'dropped_slop';
    case 'builtin_curated':
      if (danbooruCat === 1) return 'artist_whitelist';
      if (danbooruCat === 5) return 'danbooru_meta';
      if (danbooruCat === 9) return 'nai_control';
      return 'danbooru_dso';
    default:
      return danbooruCat === 1
        ? 'artist_whitelist'
        : danbooruCat === 5
          ? 'danbooru_meta'
          : 'danbooru_dso';
  }
}

function parseZhAliases(zhPrimary: string, zhAliasesRaw: string): string[] {
  const parts = zhAliasesRaw
    .split(/[,，、;；|]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s.length <= 200);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [zhPrimary.trim(), ...parts]) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= 32) break;
  }
  return out;
}

function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Resolves the built-in read-only `visual-dictionary.sqlite` path across both:
 * 1) Packaged Electron runtime (`${process.resourcesPath}/visual-kb/visual-dictionary.sqlite`), and
 * 2) Development / Vitest workspace (`apps/desktop/client/shell/resources/visual-kb/visual-dictionary.sqlite`).
 */
export function resolveBuiltinVisualDictionaryPath(explicitPath?: string): string | null {
  const candidates: string[] = [];
  if (explicitPath?.trim()) {
    candidates.push(path.resolve(explicitPath.trim()));
  }

  // Packaged Electron resources path
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath && resourcesPath.trim().length > 0) {
    candidates.push(path.join(resourcesPath, 'visual-kb', 'visual-dictionary.sqlite'));
  }

  // Development paths relative to this module file
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  candidates.push(
    path.resolve(currentDir, '..', '..', 'resources', 'visual-kb', 'visual-dictionary.sqlite'),
    path.resolve(
      currentDir,
      '..',
      '..',
      '..',
      'resources',
      'visual-kb',
      'visual-dictionary.sqlite',
    ),
    path.resolve(process.cwd(), 'resources', 'visual-kb', 'visual-dictionary.sqlite'),
    path.resolve(
      process.cwd(),
      'apps',
      'desktop',
      'client',
      'shell',
      'resources',
      'visual-kb',
      'visual-dictionary.sqlite',
    ),
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

interface BuiltinTagRow {
  id: number;
  tag_norm: string;
  tag_space: string;
  zh_name: string;
  zh_aliases: string;
  en_aliases: string;
  category: string;
  danbooru_cat: number;
  tier: string;
  popularity: number;
  preserve_parens: number;
  rail: string;
  source_pack: string;
}

interface BuiltinRecipeRow {
  id: number;
  recipe_key: string;
  title: string;
  recipe_kind: string;
  domain: string;
  na_version: string;
  prompt_positive: string;
  prompt_negative: string;
  char_captions_json: string;
  nlu_notes: string;
  params_json: string;
  tags_json: string;
  source_doc: string;
  source_section: string;
  rail: string;
}

interface BuiltinGuideRow {
  id: number;
  guide_key: string;
  title: string;
  topic: string;
  na_version: string;
  summary: string;
  rules_json: string;
  examples_json: string;
  source_doc: string;
  rail: string;
}

interface BuiltinCreditRow {
  id: number;
  pack_id: string;
  name: string;
  authors: string;
  source_url: string;
  license_spdx: string;
  license_notice: string;
  scope_summary: string;
  rail: string;
  sort_order: number;
}

interface CommunityEntryRow {
  pack_id: string;
  tag_norm: string;
  tag_space: string;
  zh_name: string;
  zh_aliases: string;
  en_aliases: string;
  category: string;
  danbooru_cat: number;
  popularity: number;
  rating_scope: string;
}

interface PersonalCodexRow {
  entry_id: string;
  source_id: string;
  source_label: string;
  title: string;
  section_path_json: string;
  kind: string;
  target_generation: string;
  rating_scope: string;
  positive_prompt: string;
  negative_prompt: string;
  tags_json: string;
  notes_zh: string;
  source_file: string;
  source_format: string;
}

export class VisualDictionaryService {
  private readonly builtinDbPath: string | null;
  private readonly profileDir: string | undefined;
  private builtinDb: BetterSqlite3.Database | null = null;

  constructor(options: VisualDictionaryServiceOptions = {}) {
    this.builtinDbPath = resolveBuiltinVisualDictionaryPath(options.builtinDbPath);
    this.profileDir = options.profileDir;
  }

  private getBuiltinDb(): BetterSqlite3.Database | null {
    if (this.builtinDb && this.builtinDb.open) {
      return this.builtinDb;
    }
    if (!this.builtinDbPath || !fs.existsSync(this.builtinDbPath)) {
      return null;
    }
    this.builtinDb = openManagedSqliteDatabase(this.builtinDbPath, {
      readonly: true,
      fileMustExist: true,
    });
    return this.builtinDb;
  }

  /**
   * Opens a short-lived readonly handle to the user's private profile DB so any
   * newly imported codex / downloaded community packs / updated preferences are always visible immediately.
   */
  private withProfileDb<T>(
    fn: (handle: VisualProfileDbHandle, prefs: VisualDictionaryScopePreferences) => T,
    fallback: T,
  ): T {
    const handle = openVisualProfileDbIfExists(this.profileDir);
    if (!handle) return fallback;
    try {
      const prefs = readScopePreferencesFromDb(handle.db);
      return fn(handle, prefs);
    } finally {
      handle.close();
    }
  }

  /**
   * Fail-closed dual-rail gate:
   * Local `adult_only` entries are ONLY unlocked when:
   * 1) `scope?.requestedRail === 'adult_only'`
   * 2) `scope?.projectAdultRailEnabled === true` (verified via `assertVisualRailAccess`)
   * 3) User's local profile preference `prefs.includeLocalAdultRail === true`
   */
  private evaluateLocalAdultAccess(
    scope: VisualDictionaryQueryScope | undefined,
    prefs: VisualDictionaryScopePreferences,
  ): boolean {
    const requestedRail: VisualContentRail = scope?.requestedRail ?? 'general';
    const projectAdultRailEnabled = scope?.projectAdultRailEnabled === true;

    if (requestedRail === 'adult_only') {
      if (scope?.strictScopeCheck !== false) {
        assertVisualRailAccess(requestedRail, projectAdultRailEnabled);
      } else if (!projectAdultRailEnabled) {
        return false;
      }
      return projectAdultRailEnabled && prefs.includeLocalAdultRail === true;
    }

    return false;
  }

  private mapBuiltinTagRow(row: BuiltinTagRow): VisualTagSearchItem {
    const tier = mapTierToContract(row.tier, row.danbooru_cat);
    const category = mapCategoryToContract(row.category);
    const zhPrimary = (row.zh_name || '').slice(0, 200);
    const zhAliases = parseZhAliases(zhPrimary, row.zh_aliases || '');
    const validated = visualTagSuggestionSchema.parse({
      tag: row.tag_space || row.tag_norm,
      zhPrimary,
      zhAliases,
      category,
      tier,
      postCount: Math.max(0, Math.trunc(row.popularity || 0)),
      rail: 'general',
      isV5Control: tier === 'nai_control',
    });
    return {
      ...validated,
      tagNorm: row.tag_norm,
      tagSpace: row.tag_space,
      preserveParens: row.preserve_parens === 1,
      source: 'builtin',
      sourcePack: row.source_pack,
    };
  }

  private mapCommunityTagRow(row: CommunityEntryRow): VisualTagSearchItem {
    const rail: VisualContentRail = row.rating_scope === 'adult_only' ? 'adult_only' : 'general';
    const tier = mapTierToContract('', row.danbooru_cat);
    const category = mapCategoryToContract(row.category);
    const zhPrimary = (row.zh_name || '').slice(0, 200);
    const zhAliases = parseZhAliases(zhPrimary, row.zh_aliases || '');
    const validated = visualTagSuggestionSchema.parse({
      tag: row.tag_space || row.tag_norm,
      zhPrimary,
      zhAliases,
      category,
      tier,
      postCount: Math.max(0, Math.trunc(row.popularity || 0)),
      rail,
      isV5Control: false,
    });
    return {
      ...validated,
      tagNorm: row.tag_norm,
      tagSpace: row.tag_space,
      preserveParens: /\([^)]+\)/.test(row.tag_space || row.tag_norm),
      source: 'community_pack',
      sourcePack: row.pack_id,
    };
  }

  /**
   * Exact tag lookup across built-in fail-closed `v_general_tags` and (optionally)
   * enabled user-local community dictionary packs.
   */
  public lookupTag(
    rawTag: string,
    options: { scope?: VisualDictionaryQueryScope; includeCommunityPacks?: boolean } = {},
  ): VisualTagSearchItem | null {
    const trimmed = rawTag.trim();
    if (!trimmed) return null;

    // Validate scope up front even if built-in hit is returned
    if (options.scope?.requestedRail === 'adult_only' && options.scope.strictScopeCheck !== false) {
      assertVisualRailAccess('adult_only', options.scope.projectAdultRailEnabled === true);
    }

    const norm = normalizeTagNorm(trimmed);
    const artistNorm = norm.startsWith('artist:') ? norm : `artist:${norm}`;

    const builtin = this.getBuiltinDb();
    if (builtin) {
      // Query indexed `tag_norm` directly (UNIQUE index O(log N), avoiding 52k full-table scan on `tag_space`)
      const row = builtin
        .prepare(
          `SELECT id, tag_norm, tag_space, zh_name, zh_aliases, en_aliases, category,
                  danbooru_cat, tier, popularity, preserve_parens, rail, source_pack
           FROM v_general_tags
           WHERE tag_norm IN (?, ?)
           ORDER BY CASE WHEN tag_norm = ? THEN 0 ELSE 1 END, popularity DESC
           LIMIT 1`,
        )
        .get(norm, artistNorm, norm) as BuiltinTagRow | undefined;

      if (row) {
        return this.mapBuiltinTagRow(row);
      }
    }

    if (options.includeCommunityPacks === false) {
      return null;
    }

    return this.withProfileDb<VisualTagSearchItem | null>((handle, prefs) => {
      const allowLocalAdult = this.evaluateLocalAdultAccess(options.scope, prefs);
      const row = allowLocalAdult
        ? (handle.db
            .prepare(
              `SELECT e.pack_id, e.tag_norm, e.tag_space, e.zh_name, e.zh_aliases, e.en_aliases,
                      e.category, e.danbooru_cat, e.popularity, e.rating_scope
               FROM community_dict_entries e
               JOIN community_dict_packs p ON p.pack_id = e.pack_id
               WHERE p.enabled = 1 AND e.tag_norm IN (?, ?)
               ORDER BY CASE WHEN e.tag_norm = ? THEN 0 ELSE 1 END, e.popularity DESC
               LIMIT 1`,
            )
            .get(norm, artistNorm, norm) as CommunityEntryRow | undefined)
        : (handle.db
            .prepare(
              `SELECT pack_id, tag_norm, tag_space, zh_name, zh_aliases, en_aliases,
                      category, danbooru_cat, popularity, rating_scope
               FROM v_general_community_dict_entries
               WHERE tag_norm IN (?, ?)
               ORDER BY CASE WHEN tag_norm = ? THEN 0 ELSE 1 END, popularity DESC
               LIMIT 1`,
            )
            .get(norm, artistNorm, norm) as CommunityEntryRow | undefined);

      return row ? this.mapCommunityTagRow(row) : null;
    }, null);
  }

  /**
   * Bilingual FTS5 search over built-in `v_general_tags` (fail-closed) federated with
   * user-local `community_dict_entries` (adult_only gated by `includeLocalAdultRail` + explicit scope).
   */
  public searchTags(
    query: string,
    options: {
      category?: VisualTagCategory | string;
      limit?: number;
      scope?: VisualDictionaryQueryScope;
      includeCommunityPacks?: boolean;
    } = {},
  ): VisualTagSearchItem[] {
    if (options.scope?.requestedRail === 'adult_only' && options.scope.strictScopeCheck !== false) {
      assertVisualRailAccess('adult_only', options.scope.projectAdultRailEnabled === true);
    }

    const limit = Math.max(1, Math.min(options.limit ?? 30, 200));
    const trimmed = query.trim();
    const ftsExpr = buildSafeFts5Query(trimmed);
    const dbCategory = options.category
      ? (CONTRACT_TO_CATEGORY_DB[options.category as VisualTagCategory] ?? options.category)
      : null;

    const resultsByNorm = new Map<string, VisualTagSearchItem>();

    // 1. Built-in read-only DB (strictly `v_general_tags` fail-closed view)
    const builtin = this.getBuiltinDb();
    if (builtin) {
      let rows: BuiltinTagRow[] = [];
      if (!trimmed) {
        rows = dbCategory
          ? (builtin
              .prepare(
                `SELECT id, tag_norm, tag_space, zh_name, zh_aliases, en_aliases, category,
                        danbooru_cat, tier, popularity, preserve_parens, rail, source_pack
                 FROM v_general_tags
                 WHERE category = ?
                 ORDER BY popularity DESC
                 LIMIT ?`,
              )
              .all(dbCategory, limit) as BuiltinTagRow[])
          : (builtin
              .prepare(
                `SELECT id, tag_norm, tag_space, zh_name, zh_aliases, en_aliases, category,
                        danbooru_cat, tier, popularity, preserve_parens, rail, source_pack
                 FROM v_general_tags
                 ORDER BY popularity DESC
                 LIMIT ?`,
              )
              .all(limit) as BuiltinTagRow[]);
      } else {
        if (ftsExpr) {
          try {
            rows = dbCategory
              ? (builtin
                  .prepare(
                    `SELECT t.id, t.tag_norm, t.tag_space, t.zh_name, t.zh_aliases, t.en_aliases, t.category,
                            t.danbooru_cat, t.tier, t.popularity, t.preserve_parens, t.rail, t.source_pack
                     FROM visual_tags_fts f
                     JOIN v_general_tags t ON t.id = f.rowid
                     WHERE visual_tags_fts MATCH ? AND t.category = ?
                     ORDER BY t.popularity DESC
                     LIMIT ?`,
                  )
                  .all(ftsExpr, dbCategory, limit) as BuiltinTagRow[])
              : (builtin
                  .prepare(
                    `SELECT t.id, t.tag_norm, t.tag_space, t.zh_name, t.zh_aliases, t.en_aliases, t.category,
                            t.danbooru_cat, t.tier, t.popularity, t.preserve_parens, t.rail, t.source_pack
                     FROM visual_tags_fts f
                     JOIN v_general_tags t ON t.id = f.rowid
                     WHERE visual_tags_fts MATCH ?
                     ORDER BY t.popularity DESC
                     LIMIT ?`,
                  )
                  .all(ftsExpr, limit) as BuiltinTagRow[]);
          } catch {
            rows = [];
          }
        }

        // Prefix/LIKE fallback for exact underscore tags or single CJK chars
        if (rows.length < Math.min(limit, 5)) {
          const like = `%${trimmed.toLowerCase()}%`;
          const normLike = `%${normalizeTagNorm(trimmed)}%`;
          const fallbackRows = dbCategory
            ? (builtin
                .prepare(
                  `SELECT id, tag_norm, tag_space, zh_name, zh_aliases, en_aliases, category,
                          danbooru_cat, tier, popularity, preserve_parens, rail, source_pack
                   FROM v_general_tags
                   WHERE category = ? AND (tag_norm LIKE ? OR tag_space LIKE ? OR zh_aliases LIKE ?)
                   ORDER BY popularity DESC
                   LIMIT ?`,
                )
                .all(dbCategory, normLike, like, like, limit) as BuiltinTagRow[])
            : (builtin
                .prepare(
                  `SELECT id, tag_norm, tag_space, zh_name, zh_aliases, en_aliases, category,
                          danbooru_cat, tier, popularity, preserve_parens, rail, source_pack
                   FROM v_general_tags
                   WHERE tag_norm LIKE ? OR tag_space LIKE ? OR zh_aliases LIKE ?
                   ORDER BY popularity DESC
                   LIMIT ?`,
                )
                .all(normLike, like, like, limit) as BuiltinTagRow[]);
          rows = [...rows, ...fallbackRows];
        }
      }

      for (const row of rows) {
        if (!resultsByNorm.has(row.tag_norm)) {
          resultsByNorm.set(row.tag_norm, this.mapBuiltinTagRow(row));
        }
      }
    }

    // 2. Federated user-local community dictionary packs (strictly gated for adult_only)
    if (options.includeCommunityPacks !== false) {
      this.withProfileDb<void>((handle, prefs) => {
        const allowLocalAdult = this.evaluateLocalAdultAccess(options.scope, prefs);
        let communityRows: CommunityEntryRow[] = [];

        if (!trimmed) {
          communityRows = allowLocalAdult
            ? (handle.db
                .prepare(
                  `SELECT e.pack_id, e.tag_norm, e.tag_space, e.zh_name, e.zh_aliases, e.en_aliases,
                          e.category, e.danbooru_cat, e.popularity, e.rating_scope
                   FROM community_dict_entries e
                   JOIN community_dict_packs p ON p.pack_id = e.pack_id
                   WHERE p.enabled = 1
                   ORDER BY e.popularity DESC
                   LIMIT ?`,
                )
                .all(limit) as CommunityEntryRow[])
            : (handle.db
                .prepare(
                  `SELECT pack_id, tag_norm, tag_space, zh_name, zh_aliases, en_aliases,
                          category, danbooru_cat, popularity, rating_scope
                   FROM v_general_community_dict_entries
                   ORDER BY popularity DESC
                   LIMIT ?`,
                )
                .all(limit) as CommunityEntryRow[]);
        } else {
          if (ftsExpr) {
            try {
              communityRows = allowLocalAdult
                ? (handle.db
                    .prepare(
                      `SELECT e.pack_id, e.tag_norm, e.tag_space, e.zh_name, e.zh_aliases, e.en_aliases,
                              e.category, e.danbooru_cat, e.popularity, e.rating_scope
                       FROM community_dict_entries_fts f
                       JOIN community_dict_entries e ON e.id = f.rowid
                       JOIN community_dict_packs p ON p.pack_id = e.pack_id
                       WHERE community_dict_entries_fts MATCH ? AND p.enabled = 1
                       ORDER BY e.popularity DESC
                       LIMIT ?`,
                    )
                    .all(ftsExpr, limit) as CommunityEntryRow[])
                : (handle.db
                    .prepare(
                      `SELECT e.pack_id, e.tag_norm, e.tag_space, e.zh_name, e.zh_aliases, e.en_aliases,
                              e.category, e.danbooru_cat, e.popularity, e.rating_scope
                       FROM community_dict_entries_fts f
                       JOIN v_general_community_dict_entries e ON e.id = f.rowid
                       WHERE community_dict_entries_fts MATCH ?
                       ORDER BY e.popularity DESC
                       LIMIT ?`,
                    )
                    .all(ftsExpr, limit) as CommunityEntryRow[]);
            } catch {
              communityRows = [];
            }
          }

          if (communityRows.length < Math.min(limit, 5)) {
            const like = `%${trimmed.toLowerCase()}%`;
            const normLike = `%${normalizeTagNorm(trimmed)}%`;
            const fallback = allowLocalAdult
              ? (handle.db
                  .prepare(
                    `SELECT e.pack_id, e.tag_norm, e.tag_space, e.zh_name, e.zh_aliases, e.en_aliases,
                            e.category, e.danbooru_cat, e.popularity, e.rating_scope
                     FROM community_dict_entries e
                     JOIN community_dict_packs p ON p.pack_id = e.pack_id
                     WHERE p.enabled = 1 AND (e.tag_norm LIKE ? OR e.tag_space LIKE ? OR e.zh_aliases LIKE ?)
                     ORDER BY e.popularity DESC
                     LIMIT ?`,
                  )
                  .all(normLike, like, like, limit) as CommunityEntryRow[])
              : (handle.db
                  .prepare(
                    `SELECT pack_id, tag_norm, tag_space, zh_name, zh_aliases, en_aliases,
                            category, danbooru_cat, popularity, rating_scope
                     FROM v_general_community_dict_entries
                     WHERE tag_norm LIKE ? OR tag_space LIKE ? OR zh_aliases LIKE ?
                     ORDER BY popularity DESC
                     LIMIT ?`,
                  )
                  .all(normLike, like, like, limit) as CommunityEntryRow[]);
            communityRows = [...communityRows, ...fallback];
          }
        }

        for (const row of communityRows) {
          if (
            dbCategory &&
            row.category !== dbCategory &&
            mapCategoryToContract(row.category) !== options.category
          ) {
            continue;
          }
          const mapped = this.mapCommunityTagRow(row);
          if (!allowLocalAdult && mapped.rail !== 'general') {
            continue;
          }
          const existing = resultsByNorm.get(row.tag_norm);
          if (!existing) {
            resultsByNorm.set(row.tag_norm, mapped);
          } else {
            // Merge extra Chinese aliases without downgrading built-in metadata
            const mergedAliases = Array.from(
              new Set([...existing.zhAliases, ...mapped.zhAliases]),
            ).slice(0, 32);
            resultsByNorm.set(row.tag_norm, {
              ...existing,
              zhAliases: mergedAliases,
            });
          }
        }
      }, undefined);
    }

    return Array.from(resultsByNorm.values())
      .sort((a, b) => b.postCount - a.postCount || a.tag.localeCompare(b.tag))
      .slice(0, limit);
  }

  /**
   * Exact lookup of a built-in general recipe (e.g., `genre_xianxia_cultivation`, `cover_qidian_tomato_3x4`).
   */
  public getRecipeByKey(recipeKey: string): VisualRecipeRecord | null {
    const builtin = this.getBuiltinDb();
    if (!builtin) return null;
    const row = builtin
      .prepare(
        `SELECT id, recipe_key, title, recipe_kind, domain, na_version,
                prompt_positive, prompt_negative, char_captions_json, nlu_notes,
                params_json, tags_json, source_doc, source_section, rail
         FROM v_general_recipes
         WHERE recipe_key = ?
         LIMIT 1`,
      )
      .get(recipeKey) as BuiltinRecipeRow | undefined;

    if (!row) return null;
    return this.mapBuiltinRecipeRow(row);
  }

  private mapBuiltinRecipeRow(row: BuiltinRecipeRow): VisualRecipeRecord {
    return {
      id: row.id,
      recipeKey: row.recipe_key,
      title: row.title,
      recipeKind: row.recipe_kind,
      domain: row.domain,
      naVersion: row.na_version,
      promptPositive: row.prompt_positive,
      promptNegative: row.prompt_negative,
      charCaptions: safeJsonParse<unknown[]>(row.char_captions_json, []),
      nluNotes: row.nlu_notes,
      params: safeJsonParse<Record<string, unknown>>(row.params_json, {}),
      tags: safeJsonParse<string[]>(row.tags_json, []),
      sourceDoc: row.source_doc,
      sourceSection: row.source_section,
      rail: 'general',
      source: 'builtin',
    };
  }

  /**
   * Searches built-in `v_general_recipes` (fail-closed) and optionally federates with
   * user-local `personal_codex_entries` (adult_only gated by `includeLocalAdultRail` + explicit scope).
   */
  public searchRecipes(
    query: string,
    options: {
      recipeKind?: string;
      domain?: string;
      naVersion?: string;
      limit?: number;
      scope?: VisualDictionaryQueryScope;
      includePersonalCodex?: boolean;
    } = {},
  ): VisualRecipeRecord[] {
    if (options.scope?.requestedRail === 'adult_only' && options.scope.strictScopeCheck !== false) {
      assertVisualRailAccess('adult_only', options.scope.projectAdultRailEnabled === true);
    }

    const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
    const trimmed = query.trim();
    const ftsExpr = buildSafeFts5Query(trimmed);
    const out: VisualRecipeRecord[] = [];

    const builtin = this.getBuiltinDb();
    if (builtin) {
      const filters: string[] = [];
      const params: unknown[] = [];
      if (options.recipeKind) {
        filters.push('r.recipe_kind = ?');
        params.push(options.recipeKind);
      }
      if (options.domain) {
        filters.push('r.domain = ?');
        params.push(options.domain);
      }
      if (options.naVersion) {
        filters.push('r.na_version LIKE ?');
        params.push(`%${options.naVersion}%`);
      }

      let rows: BuiltinRecipeRow[] = [];
      if (trimmed && ftsExpr) {
        const whereClause = filters.length > 0 ? `AND ${filters.join(' AND ')}` : '';
        try {
          rows = builtin
            .prepare(
              `SELECT r.id, r.recipe_key, r.title, r.recipe_kind, r.domain, r.na_version,
                      r.prompt_positive, r.prompt_negative, r.char_captions_json, r.nlu_notes,
                      r.params_json, r.tags_json, r.source_doc, r.source_section, r.rail
               FROM visual_recipes_fts f
               JOIN v_general_recipes r ON r.id = f.rowid
               WHERE visual_recipes_fts MATCH ? ${whereClause}
               LIMIT ?`,
            )
            .all(ftsExpr, ...params, limit) as BuiltinRecipeRow[];
        } catch {
          rows = [];
        }
      } else {
        const whereClause = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
        rows = builtin
          .prepare(
            `SELECT r.id, r.recipe_key, r.title, r.recipe_kind, r.domain, r.na_version,
                    r.prompt_positive, r.prompt_negative, r.char_captions_json, r.nlu_notes,
                    r.params_json, r.tags_json, r.source_doc, r.source_section, r.rail
             FROM v_general_recipes r
             ${whereClause}
             LIMIT ?`,
          )
          .all(...params, limit) as BuiltinRecipeRow[];
      }

      for (const row of rows) {
        out.push(this.mapBuiltinRecipeRow(row));
      }
    }

    if (options.includePersonalCodex !== false && out.length < limit) {
      const codexHits = this.searchPersonalCodex(query, {
        limit: limit - out.length,
        scope: options.scope,
      });
      for (let i = 0; i < codexHits.length; i++) {
        const c = codexHits[i];
        out.push({
          id: -(i + 1),
          recipeKey: `codex:${c.entryId}`,
          title: c.title,
          recipeKind: c.kind,
          domain: 'personal_codex',
          naVersion: c.targetGeneration,
          promptPositive: c.positivePrompt,
          promptNegative: c.negativePrompt,
          charCaptions: [],
          nluNotes: c.notesZh,
          params: {},
          tags: c.tags,
          sourceDoc: c.sourceLabel,
          sourceSection: c.sectionPath.join(' / '),
          rail: c.rail,
          source: 'personal_codex',
        });
      }
    }

    return out.slice(0, limit);
  }

  /**
   * Searches built-in fail-closed `v_general_guides`.
   */
  public searchGuides(
    query: string,
    options: { topic?: string; naVersion?: string; limit?: number } = {},
  ): VisualGuideRecord[] {
    const builtin = this.getBuiltinDb();
    if (!builtin) return [];

    const limit = Math.max(1, Math.min(options.limit ?? 12, 50));
    const trimmed = query.trim();
    const ftsExpr = buildSafeFts5Query(trimmed);

    const filters: string[] = [];
    const params: unknown[] = [];
    if (options.topic) {
      filters.push('g.topic = ?');
      params.push(options.topic);
    }
    if (options.naVersion) {
      filters.push('g.na_version LIKE ?');
      params.push(`%${options.naVersion}%`);
    }

    let rows: BuiltinGuideRow[] = [];
    if (trimmed && ftsExpr) {
      const whereClause = filters.length > 0 ? `AND ${filters.join(' AND ')}` : '';
      try {
        rows = builtin
          .prepare(
            `SELECT g.id, g.guide_key, g.title, g.topic, g.na_version, g.summary,
                    g.rules_json, g.examples_json, g.source_doc, g.rail
             FROM visual_guides_fts f
             JOIN v_general_guides g ON g.id = f.rowid
             WHERE visual_guides_fts MATCH ? ${whereClause}
             LIMIT ?`,
          )
          .all(ftsExpr, ...params, limit) as BuiltinGuideRow[];
      } catch {
        rows = [];
      }
    } else {
      const whereClause = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
      rows = builtin
        .prepare(
          `SELECT g.id, g.guide_key, g.title, g.topic, g.na_version, g.summary,
                  g.rules_json, g.examples_json, g.source_doc, g.rail
           FROM v_general_guides g
           ${whereClause}
           LIMIT ?`,
        )
        .all(...params, limit) as BuiltinGuideRow[];
    }

    return rows.map((row) => ({
      id: row.id,
      guideKey: row.guide_key,
      title: row.title,
      topic: row.topic,
      naVersion: row.na_version,
      summary: row.summary,
      rules: safeJsonParse<string[]>(row.rules_json, []),
      examples: safeJsonParse<string[]>(row.examples_json, []),
      sourceDoc: row.source_doc,
      rail: 'general',
    }));
  }

  /**
   * Searches the user's local private `personal_codex_entries` FTS5 table.
   * Strictly fail-closed: `adult_only` entries are ONLY returned when BOTH
   * `prefs.includeLocalAdultRail === true` AND caller passed authorized `adult_only` scope.
   */
  public searchPersonalCodex(
    query: string,
    options: { limit?: number; scope?: VisualDictionaryQueryScope; sourceId?: string } = {},
  ): PersonalCodexSearchRecord[] {
    if (options.scope?.requestedRail === 'adult_only' && options.scope.strictScopeCheck !== false) {
      assertVisualRailAccess('adult_only', options.scope.projectAdultRailEnabled === true);
    }

    const limit = Math.max(1, Math.min(options.limit ?? 25, 200));
    const trimmed = query.trim();
    const ftsExpr = buildSafeFts5Query(trimmed);

    return this.withProfileDb<PersonalCodexSearchRecord[]>((handle, prefs) => {
      const allowLocalAdult = this.evaluateLocalAdultAccess(options.scope, prefs);
      const railFilter = allowLocalAdult ? '' : `AND e.rating_scope = 'general'`;
      const sourceFilter = options.sourceId ? `AND e.source_id = ?` : '';
      const sourceArgs = options.sourceId ? [options.sourceId] : [];

      let rows: PersonalCodexRow[] = [];
      if (trimmed && ftsExpr) {
        try {
          rows = handle.db
            .prepare(
              `SELECT e.entry_id, e.source_id, s.label AS source_label, e.title, e.section_path_json,
                      e.kind, e.target_generation, e.rating_scope, e.positive_prompt, e.negative_prompt,
                      e.tags_json, e.notes_zh, e.source_file, e.source_format
               FROM personal_codex_entries_fts f
               JOIN personal_codex_entries e ON e.id = f.rowid
               JOIN personal_codex_sources s ON s.source_id = e.source_id
               WHERE personal_codex_entries_fts MATCH ? AND s.enabled = 1 ${railFilter} ${sourceFilter}
               LIMIT ?`,
            )
            .all(ftsExpr, ...sourceArgs, limit) as PersonalCodexRow[];
        } catch {
          rows = [];
        }

        if (rows.length === 0) {
          const like = `%${trimmed}%`;
          rows = handle.db
            .prepare(
              `SELECT e.entry_id, e.source_id, s.label AS source_label, e.title, e.section_path_json,
                      e.kind, e.target_generation, e.rating_scope, e.positive_prompt, e.negative_prompt,
                      e.tags_json, e.notes_zh, e.source_file, e.source_format
               FROM personal_codex_entries e
               JOIN personal_codex_sources s ON s.source_id = e.source_id
               WHERE s.enabled = 1 ${railFilter} ${sourceFilter}
                 AND (e.title LIKE ? OR e.positive_prompt LIKE ? OR e.notes_zh LIKE ? OR e.tags_json LIKE ?)
               LIMIT ?`,
            )
            .all(...sourceArgs, like, like, like, like, limit) as PersonalCodexRow[];
        }
      } else {
        rows = handle.db
          .prepare(
            `SELECT e.entry_id, e.source_id, s.label AS source_label, e.title, e.section_path_json,
                    e.kind, e.target_generation, e.rating_scope, e.positive_prompt, e.negative_prompt,
                    e.tags_json, e.notes_zh, e.source_file, e.source_format
             FROM personal_codex_entries e
             JOIN personal_codex_sources s ON s.source_id = e.source_id
             WHERE s.enabled = 1 ${railFilter} ${sourceFilter}
             ORDER BY e.id DESC
             LIMIT ?`,
          )
          .all(...sourceArgs, limit) as PersonalCodexRow[];
      }

      return rows
        .filter((row) => allowLocalAdult || row.rating_scope === 'general')
        .map((row) => ({
          entryId: row.entry_id,
          sourceId: row.source_id,
          sourceLabel: row.source_label,
          title: row.title,
          sectionPath: safeJsonParse<string[]>(row.section_path_json, []),
          kind: row.kind,
          targetGeneration: row.target_generation,
          rail: row.rating_scope === 'adult_only' ? 'adult_only' : 'general',
          positivePrompt: row.positive_prompt,
          negativePrompt: row.negative_prompt,
          tags: safeJsonParse<string[]>(row.tags_json, []),
          notesZh: row.notes_zh,
          sourceFile: row.source_file,
          sourceFormat: row.source_format,
        }));
    }, []);
  }

  /**
   * Returns all 20 formal open-source & community credits attributions from `visual_credits_attributions`
   * (falling back to contract single source if DB is absent).
   */
  public listCreditsAttributions(): VisualCreditRow[] {
    const builtin = this.getBuiltinDb();
    if (builtin) {
      const rows = builtin
        .prepare(
          `SELECT id, pack_id, name, authors, source_url, license_spdx,
                  license_notice, scope_summary, rail, sort_order
           FROM visual_credits_attributions
           ORDER BY sort_order ASC`,
        )
        .all() as BuiltinCreditRow[];

      if (rows.length > 0) {
        return rows.map((r) => ({
          id: r.id,
          packId: r.pack_id,
          name: r.name,
          authors: r.authors,
          sourceUrl: r.source_url,
          licenseSpdx: r.license_spdx,
          licenseNotice: r.license_notice,
          scopeSummary: r.scope_summary,
          rail: r.rail === 'adult_only' ? 'adult_only' : 'general',
          sortOrder: r.sort_order,
        }));
      }
    }

    return BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS.map((c) => ({
      id: c.order,
      packId: c.creditId,
      name: c.name,
      authors: c.authors.join(' / '),
      sourceUrl: c.sourceUrl,
      licenseSpdx: c.license,
      licenseNotice: `${c.name} — ${c.license}`,
      scopeSummary: c.distilledContentSummary,
      rail: 'general',
      sortOrder: c.order,
    }));
  }

  /**
   * Lists distinct tag category summaries from built-in fail-closed `v_general_tags`.
   */
  public getTagCategoryCounts(): Array<{ category: VisualTagCategory; count: number }> {
    const builtin = this.getBuiltinDb();
    if (!builtin) return [];
    const rows = builtin
      .prepare(
        `SELECT category, COUNT(*) AS count FROM v_general_tags GROUP BY category ORDER BY count DESC`,
      )
      .all() as Array<{ category: string; count: number }>;
    return rows.map((r) => ({
      category: mapCategoryToContract(r.category),
      count: r.count,
    }));
  }

  /**
   * Returns aggregate statistics across the read-only built-in general views and local profile DB.
   * Fail-closed dual-rail isolation: when `allowAdult !== true`, adult counts are zeroed and
   * `includeLocalAdultRail` is reported as `false` with zero differential oracle in general totals.
   */
  public getStats(options?: { allowAdult?: boolean }): VisualDictionaryStats {
    const allowAdult = options?.allowAdult === true;
    const builtin = this.getBuiltinDb();
    let tagsGeneral = 0;
    let recipesGeneral = 0;
    let guidesGeneral = 0;
    let creditsTotal = 0;

    if (builtin) {
      tagsGeneral = (
        builtin.prepare(`SELECT COUNT(*) AS c FROM v_general_tags`).get() as { c: number }
      ).c;
      recipesGeneral = (
        builtin.prepare(`SELECT COUNT(*) AS c FROM v_general_recipes`).get() as { c: number }
      ).c;
      guidesGeneral = (
        builtin.prepare(`SELECT COUNT(*) AS c FROM v_general_guides`).get() as { c: number }
      ).c;
      creditsTotal = (
        builtin.prepare(`SELECT COUNT(*) AS c FROM visual_credits_attributions`).get() as {
          c: number;
        }
      ).c;
    }

    const localStats = this.withProfileDb(
      (handle, prefs) => {
        const count = (sql: string) => (handle.db.prepare(sql).get() as { c: number }).c;
        return {
          localProfileConnected: true,
          includeLocalAdultRail: allowAdult ? prefs.includeLocalAdultRail : false,
          personalCodexGeneral: count(
            `SELECT COUNT(*) AS c FROM personal_codex_entries WHERE rating_scope = 'general'`,
          ),
          personalCodexAdultOnly: allowAdult
            ? count(
                `SELECT COUNT(*) AS c FROM personal_codex_entries WHERE rating_scope = 'adult_only'`,
              )
            : 0,
          communityDictGeneral: count(
            `SELECT COUNT(*) AS c FROM community_dict_entries WHERE rating_scope = 'general'`,
          ),
          communityDictAdultOnly: allowAdult
            ? count(
                `SELECT COUNT(*) AS c FROM community_dict_entries WHERE rating_scope = 'adult_only'`,
              )
            : 0,
        };
      },
      {
        localProfileConnected: false,
        includeLocalAdultRail: false,
        personalCodexGeneral: 0,
        personalCodexAdultOnly: 0,
        communityDictGeneral: 0,
        communityDictAdultOnly: 0,
      },
    );

    return {
      builtinDbPath: this.builtinDbPath,
      builtinConnected: builtin !== null,
      tagsGeneral,
      recipesGeneral,
      guidesGeneral,
      creditsTotal,
      ...localStats,
    };
  }

  public close(): void {
    if (this.builtinDb && this.builtinDb.open) {
      this.builtinDb.close();
    }
    this.builtinDb = null;
  }
}
