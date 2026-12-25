/**
 * On-Demand Community Dictionary Pack Downloader & Offline Local Archive Installer.
 *
 * Security & Packaging Invariants:
 * - Zero community adult dictionary datasets are bundled in Closure source or installer.
 * - Runtime catalog (`BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG`) holds metadata & official public URLs only:
 *     1. `a1111-danbooru-full` (DominikDoom, MIT)
 *     2. `dso-zh-full` (SuzumiyaAkizuki, GPL-3.0)
 *     3. `promptcard-synonyms-artists` (monineko, GPL-3.0)
 *     4. `custom-url` (user-supplied HTTPS URL or offline local archive)
 * - Strictly requires `explicitUserConfirmed: true`.
 * - Supports injectable `fetchImpl` (for 100% offline unit tests), progress callbacks, AbortSignal,
 *   and mandatory SHA-256 verification whenever `expectedSha256` is configured.
 * - Stores archives under `<profileDir>/visual-packs/` and indexes parsed tags into user-local
 *   SQLite FTS5 (`community_dict_entries`) partitioned by `rating_scope = 'general' | 'adult_only'`.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import {
  BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG,
  communityDictionaryInstallProgressSchema,
  communityDictionaryInstallRequestSchema,
  communityDictionaryPackDescriptorSchema,
  detectConservativeRatingScope,
  hasMacosSystemJunkSegment,
  type CommunityDictionaryInstallProgress,
  type CommunityDictionaryInstallRequest,
  type CommunityDictionaryPackDescriptor,
  type CommunityDictionaryPackFormat,
  type CommunityDictionaryPackId,
  type VisualContentRail,
  type VisualDictionaryScopePreferences,
} from '@closure/shared-contracts';
import {
  assertNotInternalProjectMetadataPath,
  consumeTransientFileGrant,
  consumeTransientFileGrantForPath,
  issueTransientFileGrant,
  type TransientFileGrant,
} from '@closure/shell-core/core/pathGuard';
import { isSensitiveImportSource } from '@closure/shell-core/security/linuxSensitiveImportPaths';
import { isRestrictedAdultRelativePath } from '@closure/shell-core/core/restrictedBlockSanitizer';
import { assertPublicHttpUrl } from '@closure/shell-core/research/netGuard';
import {
  downloadVerifiedArtifactToBuffer,
  readZipEntryBounded,
  type ArtifactUrlGuard,
} from '@closure/shell-core/tools/verifiedArtifactDownloader';
import {
  hasAdultDocumentMarkers,
  isInsideOtherRegisteredProject,
  parseCsvRecords,
} from './personalCodexImporter';
import {
  buildCjkSearchTokens,
  detectRatingScopeFromText,
  normalizeTagNorm,
  normalizeTagSpace,
  openVisualProfileDb,
  openVisualProfileDbIfExists,
  readScopePreferencesFromDb,
  setCommunityPackEnabledInPrefs,
  writeScopePreferencesToDb,
} from './visualProfileDb';

const MAX_PACK_ARCHIVE_BYTES = 200 * 1024 * 1024; // 200MB safety cap
const MAX_PACK_UNCOMPRESSED_BYTES = 256 * 1024 * 1024; // 256MB streaming ZIP cap (P2-5)
const MAX_ZIP_FILES_INSPECTED = 500;
const ALLOWED_LOCAL_PACK_EXTS = new Set(['.csv', '.json', '.zip', '.txt']);

/** Trusted HTTPS host allowlist for official community dictionary catalog downloads (M-P1-08). */
export const COMMUNITY_DICTIONARY_ALLOWED_DOMAINS: readonly string[] = Object.freeze([
  'github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'githubusercontent.com',
  'huggingface.co',
  'hf-mirror.com',
  'jsdelivr.net',
  'cdn.jsdelivr.net',
]);

/** Issue a short-lived main-process dialog capability grant for local dictionary archive import (M-P1-03). */
export function authorizeCommunityPackLocalArchive(
  filePath: string,
  opts?: { senderId?: number; ttlMs?: number },
): TransientFileGrant {
  return issueTransientFileGrant(filePath, {
    senderId: opts?.senderId,
    ttlMs: opts?.ttlMs,
    maxUses: 1,
    purpose: 'community-pack',
  });
}

export interface CommunityDictionaryServiceOptions {
  /** Override user-local profile directory (for tests or isolated profiles). */
  profileDir?: string;
  /** Authoritative main-process adult-rail permission (`false` hides/blocks adult packs). */
  allowAdult?: boolean;
}

export interface InstallCommunityPackOptions extends CommunityDictionaryServiceOptions {
  /** Injectable fetch implementation for offline testing (never touches network in tests). */
  fetchImpl?: typeof fetch;
  /** Optional custom SSRF URL guard (defaults to assertPublicHttpUrl). */
  urlGuard?: ArtifactUrlGuard;
  /** Progress listener emitted across queued -> downloading -> verifying_sha256 -> indexing_fts5 -> completed. */
  onProgress?: (progress: CommunityDictionaryInstallProgress) => void;
  /** Optional AbortSignal for cancellation. */
  signal?: AbortSignal;
  /** IPC sender ID for TransientFileGrant validation. */
  senderId?: number;
  /** When true (IPC entrypoints), localArchivePath MUST carry a valid TransientFileGrant (no assertSafePath fallback). */
  requireGrant?: boolean;
  /** Authoritative active project directory (used to block cross-project archive reads). */
  allowedProjectDir?: string;
  /** Authoritative main-process adult-rail permission (`false` blocks installing adult-tagged packs). */
  allowAdult?: boolean;
}

export interface CommunityDictionaryInstallResult {
  readonly pack: CommunityDictionaryPackDescriptor;
  readonly actualSha256: string;
  readonly localArchivePath: string;
  readonly indexedEntries: number;
  readonly generalCount: number;
  readonly adultOnlyCount: number;
}

interface ParsedCommunityTag {
  tagNorm: string;
  tagSpace: string;
  zhName: string;
  zhAliases: string;
  enAliases: string;
  category: string;
  danbooruCat: number;
  popularity: number;
  ratingScope: VisualContentRail;
}

const DANBOORU_CAT_TO_STUDIO_CATEGORY: Readonly<Record<number, string>> = {
  0: 'Unsorted',
  1: 'ArtistEra',
  3: 'Identity',
  4: 'Identity',
  5: 'StyleQuality',
  9: 'StyleQuality',
};

function emitProgress(
  onProgress: ((p: CommunityDictionaryInstallProgress) => void) | undefined,
  progress: CommunityDictionaryInstallProgress,
): void {
  if (!onProgress) return;
  onProgress(communityDictionaryInstallProgressSchema.parse(progress));
}

function validateRemoteHttpsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid community dictionary download URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(
      `Community dictionary remote download requires HTTPS protocol (got "${parsed.protocol}")`,
    );
  }
  return parsed;
}

function inferFormatFromPathOrUrl(
  target: string,
  fallback: CommunityDictionaryPackFormat,
): CommunityDictionaryPackFormat {
  const clean = target.split('?')[0].toLowerCase();
  if (clean.endsWith('.csv')) return 'csv';
  if (clean.endsWith('.json')) return 'json';
  if (clean.endsWith('.zip')) return 'zip';
  if (clean.endsWith('.txt')) return 'txt';
  return fallback;
}

function resolveTagRail(
  tagNorm: string,
  zhText: string,
  explicitNsfw?: string | number | boolean,
): VisualContentRail {
  if (
    explicitNsfw === true ||
    explicitNsfw === 1 ||
    explicitNsfw === '1' ||
    explicitNsfw === 'true' ||
    explicitNsfw === 'adult_only' ||
    explicitNsfw === 'nsfw' ||
    explicitNsfw === 'explicit'
  ) {
    return 'adult_only';
  }
  if (
    detectRatingScopeFromText(`${tagNorm} ${zhText}`) === 'adult_only' ||
    detectConservativeRatingScope({ name: tagNorm, text: zhText }) === 'adult_only'
  ) {
    return 'adult_only';
  }
  return 'general';
}

// ── Multi-Format Parsers (CSV / JSON / TXT / ZIP) ──

function parseCommunityCsv(text: string): ParsedCommunityTag[] {
  const rows = parseCsvRecords(text);
  if (rows.length === 0) return [];

  const firstLower = rows[0].map((c) => c.toLowerCase());
  const hasHeader = firstLower.some((h) =>
    /^(tag|tag_name|name|en|zh|zh_name|translation|category|type|post_count|count|popularity|nsfw|rail|aliases)$/.test(
      h,
    ),
  );

  const out: ParsedCommunityTag[] = [];

  if (hasHeader) {
    const idxTag = firstLower.findIndex((h) => /^(tag|tag_name|name|en)$/.test(h));
    const idxZh = firstLower.findIndex((h) => /^(zh|zh_name|translation|cn|中文)$/.test(h));
    const idxZhAliases = firstLower.findIndex((h) => /^(zh_aliases|synonyms|同义词)$/.test(h));
    const idxEnAliases = firstLower.findIndex((h) => /^(aliases|en_aliases)$/.test(h));
    const idxCat = firstLower.findIndex((h) => /^(category|type|danbooru_cat)$/.test(h));
    const idxPop = firstLower.findIndex((h) => /^(post_count|count|popularity)$/.test(h));
    const idxNsfw = firstLower.findIndex((h) => /^(nsfw|rail|rating|rating_scope)$/.test(h));

    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      const rawTag = (idxTag >= 0 ? r[idxTag] : r[0])?.trim() ?? '';
      if (!rawTag) continue;

      const rawCatVal = idxCat >= 0 ? (r[idxCat] ?? '').trim() : '';
      const catNum = /^\d+$/.test(rawCatVal) ? Number(rawCatVal) : 0;
      const category =
        rawCatVal && !/^\d+$/.test(rawCatVal)
          ? rawCatVal
          : (DANBOORU_CAT_TO_STUDIO_CATEGORY[catNum] ?? 'Unsorted');

      const tagNorm =
        catNum === 1 && !rawTag.toLowerCase().startsWith('artist:')
          ? `artist:${normalizeTagNorm(rawTag)}`
          : normalizeTagNorm(rawTag);
      const tagSpace = normalizeTagSpace(tagNorm);
      const zhName = (idxZh >= 0 ? r[idxZh] : '')?.trim() ?? '';
      const zhAliases = (idxZhAliases >= 0 ? r[idxZhAliases] : zhName)?.trim() ?? zhName;
      const enAliases = (idxEnAliases >= 0 ? r[idxEnAliases] : '')?.trim() ?? '';
      const popularity = Math.max(0, Number(idxPop >= 0 ? r[idxPop] : 0) || 0);
      const rawNsfw = idxNsfw >= 0 ? (r[idxNsfw] ?? '').trim().toLowerCase() : undefined;

      out.push({
        tagNorm,
        tagSpace,
        zhName,
        zhAliases,
        enAliases,
        category,
        danbooruCat: catNum,
        popularity: Math.trunc(popularity),
        ratingScope: resolveTagRail(tagNorm, `${zhName} ${zhAliases} ${enAliases}`, rawNsfw),
      });
    }
    return out;
  }

  // Headerless a1111-sd-webui-tagcomplete format: `tag,danbooru_cat,post_count,"alias1,alias2"`
  for (const r of rows) {
    const rawTag = r[0]?.trim() ?? '';
    if (!rawTag || rawTag.startsWith('#')) continue;
    const catNum = /^\d+$/.test(r[1] ?? '') ? Number(r[1]) : 0;
    const popularity = Math.max(0, Number(r[2] ?? 0) || 0);
    const enAliases = (r[3] ?? '').trim();
    const tagNorm =
      catNum === 1 && !rawTag.toLowerCase().startsWith('artist:')
        ? `artist:${normalizeTagNorm(rawTag)}`
        : normalizeTagNorm(rawTag);
    const tagSpace = normalizeTagSpace(tagNorm);

    out.push({
      tagNorm,
      tagSpace,
      zhName: '',
      zhAliases: '',
      enAliases,
      category: DANBOORU_CAT_TO_STUDIO_CATEGORY[catNum] ?? 'Unsorted',
      danbooruCat: catNum,
      popularity: Math.trunc(popularity),
      ratingScope: resolveTagRail(tagNorm, enAliases),
    });
  }
  return out;
}

function parseCommunityJson(text: string): ParsedCommunityTag[] {
  const parsed = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
  const out: ParsedCommunityTag[] = [];

  const list: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as Record<string, unknown>).tags)
      ? ((parsed as Record<string, unknown>).tags as unknown[])
      : parsed &&
          typeof parsed === 'object' &&
          Array.isArray((parsed as Record<string, unknown>).entries)
        ? ((parsed as Record<string, unknown>).entries as unknown[])
        : [];

  if (list.length > 0) {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const rawTag = String(obj.tag ?? obj.tagNorm ?? obj.name ?? '').trim();
      if (!rawTag) continue;
      const danbooruCat =
        typeof obj.danbooruCat === 'number'
          ? obj.danbooruCat
          : typeof obj.danbooru_cat === 'number'
            ? obj.danbooru_cat
            : 0;
      const tagNorm = normalizeTagNorm(rawTag);
      const zhName = String(obj.zh ?? obj.zhName ?? obj.zhPrimary ?? '').trim();
      const zhAliases = Array.isArray(obj.zhAliases)
        ? obj.zhAliases.map((s) => String(s)).join(', ')
        : String(obj.zhAliases ?? obj.zh_aliases ?? zhName).trim();
      const enAliases = Array.isArray(obj.enAliases)
        ? obj.enAliases.map((s) => String(s)).join(', ')
        : String(obj.enAliases ?? obj.aliases ?? '').trim();
      const category =
        typeof obj.category === 'string' && obj.category.trim()
          ? obj.category.trim()
          : (DANBOORU_CAT_TO_STUDIO_CATEGORY[danbooruCat] ?? 'Unsorted');
      const popularity = Math.max(0, Math.trunc(Number(obj.postCount ?? obj.popularity ?? 0) || 0));

      out.push({
        tagNorm,
        tagSpace: normalizeTagSpace(tagNorm),
        zhName,
        zhAliases,
        enAliases,
        category,
        danbooruCat,
        popularity,
        ratingScope: resolveTagRail(
          tagNorm,
          `${zhName} ${zhAliases} ${enAliases}`,
          (obj.rail ?? obj.ratingScope ?? obj.nsfw) as string | number | boolean | undefined,
        ),
      });
    }
    return out;
  }

  // PromptCard tags.json object map: `{ "1girl": "1个女孩,单人,女孩", ... }`
  if (parsed && typeof parsed === 'object') {
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      const rawTag = key.trim();
      if (!rawTag) continue;
      const tagNorm = normalizeTagNorm(rawTag);
      let zhName = '';
      let zhAliases = '';
      let explicitNsfw: boolean | number | string | undefined;

      if (typeof val === 'string') {
        zhAliases = val.trim();
        zhName = zhAliases.split(/[,，、;；]/)[0]?.trim() ?? '';
      } else if (Array.isArray(val)) {
        zhAliases = val
          .map((x) => String(x).trim())
          .filter(Boolean)
          .join(', ');
        zhName = String(val[0] ?? '').trim();
      } else if (val && typeof val === 'object') {
        const rec = val as Record<string, unknown>;
        zhAliases = String(rec.zhAliases ?? rec.zh ?? rec.cn ?? '').trim();
        zhName = String(rec.zhName ?? zhAliases.split(/[,，、;；]/)[0] ?? '').trim();
        explicitNsfw = (rec.rail ?? rec.ratingScope ?? rec.rating_scope ?? rec.nsfw) as
          | boolean
          | number
          | string
          | undefined;
      }

      out.push({
        tagNorm,
        tagSpace: normalizeTagSpace(tagNorm),
        zhName,
        zhAliases,
        enAliases: '',
        category: tagNorm.startsWith('artist:') ? 'ArtistEra' : 'Unsorted',
        danbooruCat: tagNorm.startsWith('artist:') ? 1 : 0,
        popularity: 100,
        ratingScope: resolveTagRail(tagNorm, `${zhName} ${zhAliases}`, explicitNsfw),
      });
    }
  }

  return out;
}

function parseCommunityTxt(text: string, hintFileName = ''): ParsedCommunityTag[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const isArtistPool = /artist/i.test(hintFileName);
  const out: ParsedCommunityTag[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;

    // Support `tag,zh` or bare artist/tag line
    const sepIdx = line.indexOf(',');
    const rawTag = (sepIdx >= 0 ? line.slice(0, sepIdx) : line).trim();
    const zh = sepIdx >= 0 ? line.slice(sepIdx + 1).trim() : '';
    if (!rawTag) continue;

    const isArtist = isArtistPool || rawTag.toLowerCase().startsWith('artist:');
    const tagNorm =
      isArtist && !rawTag.toLowerCase().startsWith('artist:')
        ? `artist:${normalizeTagNorm(rawTag)}`
        : normalizeTagNorm(rawTag);

    out.push({
      tagNorm,
      tagSpace: normalizeTagSpace(tagNorm),
      zhName: zh.split(/[,，、]/)[0]?.trim() ?? '',
      zhAliases: zh,
      enAliases: '',
      category: isArtist ? 'ArtistEra' : 'Unsorted',
      danbooruCat: isArtist ? 1 : 0,
      popularity: isArtist ? 500 : 100,
      ratingScope: resolveTagRail(tagNorm, zh),
    });
  }
  return out;
}

async function parseCommunityPackBytes(
  bytes: Buffer,
  format: CommunityDictionaryPackFormat,
  fileNameHint = '',
  allowAdult = true,
): Promise<ParsedCommunityTag[]> {
  if (format === 'csv') return parseCommunityCsv(bytes.toString('utf8'));
  if (format === 'json') return parseCommunityJson(bytes.toString('utf8'));
  if (format === 'txt') return parseCommunityTxt(bytes.toString('utf8'), fileNameHint);

  if (format === 'zip') {
    const zip = await JSZip.loadAsync(bytes);
    const merged = new Map<string, ParsedCommunityTag>();
    let inspected = 0;
    let totalUncompressed = 0;

    for (const [entryName, zipEntry] of Object.entries(zip.files)) {
      if (zipEntry.dir) continue;
      if (
        typeof zipEntry.unixPermissions === 'number' &&
        (zipEntry.unixPermissions & 0o170000) === 0o120000
      )
        continue;
      const normalized = entryName.replace(/\\/g, '/');
      if (hasMacosSystemJunkSegment(normalized)) continue;
      if (++inspected > MAX_ZIP_FILES_INSPECTED) break;
      if (normalized.includes('..') || path.isAbsolute(normalized)) continue;
      if (!allowAdult && isRestrictedAdultRelativePath(normalized)) {
        throw new Error(
          'VISUAL_DICT_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止导入含受限成人路径的词典压缩包。',
        );
      }
      const base = path.basename(normalized).toLowerCase();
      if (base.startsWith('.')) continue;

      const remainingBudget = MAX_PACK_UNCOMPRESSED_BYTES - totalUncompressed;
      if (remainingBudget <= 0)
        throw new Error(
          `Community dictionary ZIP exceeded ${MAX_PACK_UNCOMPRESSED_BYTES} byte uncompressed limit`,
        );

      const isCsv = base.endsWith('.csv');
      const isJson = base.endsWith('.json') && /tag|dict|synonym|artist/i.test(base);
      const isTxt = base.endsWith('.txt') && /artist|tag|dict/i.test(base);
      if (!isCsv && !isJson && !isTxt) continue;

      const entryBuf = await readZipEntryBounded(zipEntry, remainingBudget);
      totalUncompressed += entryBuf.byteLength;
      const entryText = entryBuf.toString('utf8');
      const entryMarkedAdult = hasAdultDocumentMarkers(entryText, normalized);
      if (!allowAdult && entryMarkedAdult) {
        throw new Error(
          'VISUAL_DICT_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止导入含成人隔离标记的词典压缩包。',
        );
      }
      let parsedList: ParsedCommunityTag[] = isCsv
        ? parseCommunityCsv(entryText)
        : isJson
          ? parseCommunityJson(entryText)
          : parseCommunityTxt(entryText, base);
      if (entryMarkedAdult)
        parsedList = parsedList.map((item) => ({ ...item, ratingScope: 'adult_only' }));

      for (const item of parsedList) {
        const prev = merged.get(item.tagNorm);
        if (!prev) {
          merged.set(item.tagNorm, item);
        } else {
          const mergedZh = Array.from(
            new Set(
              `${prev.zhAliases},${item.zhAliases}`
                .split(/[,，、]/)
                .map((s) => s.trim())
                .filter(Boolean),
            ),
          ).join(', ');
          merged.set(item.tagNorm, {
            ...prev,
            zhName: prev.zhName || item.zhName,
            zhAliases: mergedZh,
            enAliases: prev.enAliases || item.enAliases,
            popularity: Math.max(prev.popularity, item.popularity),
            ratingScope:
              prev.ratingScope === 'adult_only' || item.ratingScope === 'adult_only'
                ? 'adult_only'
                : 'general',
          });
        }
      }
    }
    return Array.from(merged.values());
  }

  return [];
}

// ── Public API (Aligned with IPC channels `visualDict:*`) ──

interface InstalledPackRow {
  pack_id: string;
  name: string;
  author: string;
  license: string;
  description: string;
  download_url: string;
  format: string;
  contains_adult_tagged_entries: number;
  expected_sha256: string | null;
  entry_count: number;
  adult_only_count: number;
  enabled: number;
  installed_at: string;
}

function isInstalledCommunityPackAdult(
  db: ReturnType<typeof openVisualProfileDb>['db'],
  row: Pick<InstalledPackRow, 'pack_id' | 'download_url' | 'adult_only_count'>,
): boolean {
  if (row.adult_only_count > 0) return true;
  if (
    db
      .prepare(
        `SELECT 1 FROM community_dict_entries WHERE pack_id = ? AND rating_scope = 'adult_only' LIMIT 1`,
      )
      .get(row.pack_id) !== undefined
  )
    return true;
  return Boolean(
    row.download_url &&
      (isRestrictedAdultRelativePath(row.download_url) ||
        detectRatingScopeFromText('', row.download_url) === 'adult_only'),
  );
}

/**
 * Lists all 4 catalog community dictionary packs merged with current local installation status.
 */
export function listCommunityPacks(
  options: CommunityDictionaryServiceOptions = {},
): CommunityDictionaryPackDescriptor[] {
  const allowAdult = options.allowAdult === true;
  const installedMap = new Map<string, InstalledPackRow>();
  const handle = openVisualProfileDbIfExists(options.profileDir);
  if (handle) {
    try {
      const rows = handle.db
        .prepare(
          `SELECT pack_id, name, author, license, description, download_url, format,
                  contains_adult_tagged_entries, expected_sha256, entry_count, adult_only_count, enabled, installed_at
           FROM community_dict_packs`,
        )
        .all() as InstalledPackRow[];
      for (const r of rows) {
        if (!allowAdult && isInstalledCommunityPackAdult(handle.db, r)) continue;
        installedMap.set(r.pack_id, r);
      }
    } finally {
      handle.close();
    }
  }

  return BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG.map((catalogPack) => {
    const installed = installedMap.get(catalogPack.id);
    return communityDictionaryPackDescriptorSchema.parse({
      ...catalogPack,
      installed: Boolean(installed),
      ...(installed
        ? {
            installedAt: installed.installed_at,
            entryCount: installed.entry_count,
            enabled: installed.enabled === 1,
            ...(installed.expected_sha256 ? { expectedSha256: installed.expected_sha256 } : {}),
          }
        : { entryCount: 0, enabled: false }),
    });
  });
}

/**
 * Downloads (via HTTPS / injectable `fetchImpl`) or reads a local archive (`localArchivePath`),
 * enforces SHA-256 verification when `expectedSha256` is configured, parses CSV/JSON/ZIP/TXT,
 * and indexes into the user's private `profile/visual-packs/` + SQLite FTS5.
 */
export async function installCommunityPack(
  rawRequest: CommunityDictionaryInstallRequest,
  options: InstallCommunityPackOptions = {},
): Promise<CommunityDictionaryInstallResult> {
  const request = communityDictionaryInstallRequestSchema.parse(rawRequest);
  const catalogEntry = BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG.find(
    (p) => p.id === request.packId,
  );
  if (!catalogEntry) {
    throw new Error(`Unknown community dictionary pack: ${request.packId}`);
  }

  emitProgress(options.onProgress, {
    packId: request.packId,
    stage: 'queued',
    bytesDownloaded: 0,
    indexedEntries: 0,
    generalCount: 0,
    adultOnlyCount: 0,
  });

  if (options.signal?.aborted) {
    emitProgress(options.onProgress, {
      packId: request.packId,
      stage: 'cancelled',
      bytesDownloaded: 0,
      indexedEntries: 0,
      generalCount: 0,
      adultOnlyCount: 0,
    });
    throw new Error('Community dictionary installation cancelled');
  }

  const allowAdult = options.allowAdult === true;
  let archiveBytes: Buffer;
  let resolvedSourceUrl = catalogEntry.downloadUrl;
  let format: CommunityDictionaryPackFormat = request.format ?? catalogEntry.format;
  let fileNameHint = `${request.packId}.${format}`;

  try {
    if (request.localArchivePath) {
      let rawLocalPath = request.localArchivePath;
      let grantedByToken = false;
      if (rawLocalPath.startsWith('grant_')) {
        rawLocalPath = consumeTransientFileGrant(rawLocalPath, {
          senderId: options.senderId,
          purpose: 'community-pack',
        });
        grantedByToken = true;
      }
      const resolvedLocal = path.resolve(rawLocalPath);
      if (!grantedByToken) {
        const hasPathGrant = consumeTransientFileGrantForPath(resolvedLocal, {
          senderId: options.senderId,
          purpose: 'community-pack',
        });
        if (!hasPathGrant && options.requireGrant === true) {
          throw new Error(
            `Local community pack archive requires main-process TransientFileGrant (path outside allowed scope): ${resolvedLocal}`,
          );
        }
      }
      if (isSensitiveImportSource(resolvedLocal))
        throw new Error(
          `Refused to read sensitive path as community pack archive: ${resolvedLocal}`,
        );
      assertNotInternalProjectMetadataPath(resolvedLocal, options.allowedProjectDir);
      if (isInsideOtherRegisteredProject(resolvedLocal, options.allowedProjectDir)) {
        throw new Error(
          `VISUAL_DICT_CROSS_PROJECT_FORBIDDEN: Refused to read another registered project path as community pack archive: ${resolvedLocal}`,
        );
      }
      if (!allowAdult && isRestrictedAdultRelativePath(resolvedLocal)) {
        throw new Error(
          'VISUAL_DICT_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止导入受限成人路径词典包。',
        );
      }
      if (!fs.existsSync(resolvedLocal))
        throw new Error(`Local community pack archive does not exist: ${resolvedLocal}`);
      const lstat = fs.lstatSync(resolvedLocal);
      if (lstat.isSymbolicLink() || !lstat.isFile())
        throw new Error(
          `Local community pack archive must be a regular non-symlink file: ${resolvedLocal}`,
        );
      const realLocal = fs.realpathSync.native(resolvedLocal);
      if (isSensitiveImportSource(realLocal))
        throw new Error(
          `Refused to read sensitive path as community pack archive: ${resolvedLocal}`,
        );
      assertNotInternalProjectMetadataPath(realLocal, options.allowedProjectDir);
      if (isInsideOtherRegisteredProject(realLocal, options.allowedProjectDir)) {
        throw new Error(
          `VISUAL_DICT_CROSS_PROJECT_FORBIDDEN: Refused to read another registered project path as community pack archive: ${resolvedLocal}`,
        );
      }
      if (!allowAdult && isRestrictedAdultRelativePath(realLocal)) {
        throw new Error(
          'VISUAL_DICT_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止导入受限成人路径词典包。',
        );
      }
      const localExt = path.extname(realLocal).toLowerCase();
      if (!ALLOWED_LOCAL_PACK_EXTS.has(localExt))
        throw new Error(`Unsupported local community pack extension "${localExt || '(none)'}"`);
      if (lstat.size > MAX_PACK_ARCHIVE_BYTES)
        throw new Error(`Local archive exceeds ${MAX_PACK_ARCHIVE_BYTES} byte safety limit`);
      format = request.format ?? inferFormatFromPathOrUrl(realLocal, catalogEntry.format);
      fileNameHint = path.basename(realLocal);
      resolvedSourceUrl = realLocal;
      emitProgress(options.onProgress, {
        packId: request.packId,
        stage: 'downloading',
        bytesDownloaded: 0,
        totalBytes: lstat.size > 0 ? lstat.size : null,
        indexedEntries: 0,
        generalCount: 0,
        adultOnlyCount: 0,
      });
      archiveBytes = fs.readFileSync(realLocal);
    } else {
      // Built-in catalog packs use their authoritative official URL & domain allowlist (M-P1-08);
      // only `custom-url` accepts a user-provided HTTPS URL (still guarded by netGuard SSRF + manual redirects).
      const isCustomPack = request.packId === 'custom-url';
      const targetUrl = isCustomPack
        ? request.customUrl?.trim() || catalogEntry.downloadUrl
        : catalogEntry.downloadUrl;
      validateRemoteHttpsUrl(targetUrl);
      resolvedSourceUrl = targetUrl;
      format = request.format ?? inferFormatFromPathOrUrl(targetUrl, catalogEntry.format);
      fileNameHint = path.basename(targetUrl.split('?')[0]) || `${request.packId}.${format}`;

      const explicitFetchFn = options.fetchImpl;
      if (explicitFetchFn !== undefined && typeof explicitFetchFn !== 'function') {
        throw new Error('No fetch implementation available for community dictionary download');
      }
      emitProgress(options.onProgress, {
        packId: request.packId,
        stage: 'downloading',
        bytesDownloaded: 0,
        totalBytes: null,
        indexedEntries: 0,
        generalCount: 0,
        adultOnlyCount: 0,
      });
      const syntheticTestDns = async () => ['93.184.216.34'];
      const effectiveGuard: ArtifactUrlGuard | undefined =
        options.urlGuard ??
        (explicitFetchFn
          ? (url, sig) => assertPublicHttpUrl(url, [], syntheticTestDns, sig)
          : undefined);

      const downloaded = await downloadVerifiedArtifactToBuffer({
        url: targetUrl,
        allowedDomains: isCustomPack ? undefined : COMMUNITY_DICTIONARY_ALLOWED_DOMAINS,
        redirectAllowedDomains: isCustomPack ? undefined : COMMUNITY_DICTIONARY_ALLOWED_DOMAINS,
        fetchFn: explicitFetchFn,
        guard: effectiveGuard,
        maxBytes: MAX_PACK_ARCHIVE_BYTES,
        requireSha256: false,
        signal: options.signal,
        onProgress: (bytesDownloaded, totalBytes) => {
          emitProgress(options.onProgress, {
            packId: request.packId,
            stage: 'downloading',
            bytesDownloaded,
            totalBytes,
            indexedEntries: 0,
            generalCount: 0,
            adultOnlyCount: 0,
          });
        },
      });
      archiveBytes = downloaded.bytes;
      resolvedSourceUrl = downloaded.finalUrl;
    }

    // Mandatory SHA-256 verification whenever catalog/authoritative expectedSha256 is configured
    emitProgress(options.onProgress, {
      packId: request.packId,
      stage: 'verifying_sha256',
      bytesDownloaded: archiveBytes.byteLength,
      totalBytes: archiveBytes.byteLength > 0 ? archiveBytes.byteLength : null,
      indexedEntries: 0,
      generalCount: 0,
      adultOnlyCount: 0,
    });

    const actualSha256 = createHash('sha256').update(archiveBytes).digest('hex');
    // Built-in catalog expectedSha256 takes precedence over any renderer-supplied expectedSha256.
    const expectedSha256 = (catalogEntry.expectedSha256 ?? request.expectedSha256)?.toLowerCase();
    if (expectedSha256 && actualSha256 !== expectedSha256) {
      throw new Error(
        `SHA-256 mismatch for pack "${request.packId}": expected ${expectedSha256}, got ${actualSha256}`,
      );
    }

    // Parse & index into user-local profile SQLite FTS5
    emitProgress(options.onProgress, {
      packId: request.packId,
      stage: 'indexing_fts5',
      bytesDownloaded: archiveBytes.byteLength,
      totalBytes: archiveBytes.byteLength > 0 ? archiveBytes.byteLength : null,
      indexedEntries: 0,
      generalCount: 0,
      adultOnlyCount: 0,
    });

    if (
      !allowAdult &&
      format !== 'zip' &&
      hasAdultDocumentMarkers(archiveBytes.toString('utf8'), fileNameHint)
    ) {
      throw new Error(
        'VISUAL_DICT_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止导入含成人隔离标记的词典包。',
      );
    }

    const parsedTags = await parseCommunityPackBytes(
      archiveBytes,
      format,
      fileNameHint,
      allowAdult,
    );

    let generalCount = 0;
    let adultOnlyCount = 0;
    for (const tag of parsedTags) {
      if (tag.ratingScope === 'adult_only') adultOnlyCount += 1;
      else generalCount += 1;
    }
    if (!allowAdult && adultOnlyCount > 0) {
      throw new Error(
        'VISUAL_DICT_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止将含 R18/成人词条的词典包写入全局词库。',
      );
    }

    const nowIso = new Date().toISOString();
    const handle = openVisualProfileDb(options.profileDir);
    const storedArchivePath = path.join(handle.packsDir, `${request.packId}.${format}`);

    try {
      fs.writeFileSync(storedArchivePath, archiveBytes);

      const upsertPack = handle.db.prepare(
        `INSERT INTO community_dict_packs (
           pack_id, name, author, license, description, download_url, format,
           contains_adult_tagged_entries, expected_sha256, actual_sha256, local_archive_path,
           entry_count, general_count, adult_only_count, enabled, installed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(pack_id) DO UPDATE SET
           download_url = excluded.download_url,
           format = excluded.format,
           expected_sha256 = excluded.expected_sha256,
           actual_sha256 = excluded.actual_sha256,
           local_archive_path = excluded.local_archive_path,
           entry_count = excluded.entry_count,
           general_count = excluded.general_count,
           adult_only_count = excluded.adult_only_count,
           enabled = 1,
           installed_at = excluded.installed_at`,
      );

      const deleteOldEntries = handle.db.prepare(
        `DELETE FROM community_dict_entries WHERE pack_id = ?`,
      );

      const insertEntry = handle.db.prepare(
        `INSERT OR REPLACE INTO community_dict_entries (
           pack_id, tag_norm, tag_space, zh_name, zh_aliases, en_aliases,
           category, danbooru_cat, popularity, rating_scope, search_tokens
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      handle.db.transaction(() => {
        upsertPack.run(
          request.packId,
          catalogEntry.name,
          catalogEntry.author,
          catalogEntry.license,
          catalogEntry.description,
          resolvedSourceUrl,
          format,
          adultOnlyCount > 0 || catalogEntry.containsAdultTaggedEntries ? 1 : 0,
          expectedSha256 ?? null,
          actualSha256,
          storedArchivePath,
          parsedTags.length,
          generalCount,
          adultOnlyCount,
          nowIso,
        );

        deleteOldEntries.run(request.packId);

        for (const tag of parsedTags) {
          const searchTokens = buildCjkSearchTokens([
            tag.tagNorm,
            tag.tagSpace,
            tag.zhName,
            tag.zhAliases,
            tag.enAliases,
          ]);
          insertEntry.run(
            request.packId,
            tag.tagNorm,
            tag.tagSpace,
            tag.zhName,
            tag.zhAliases,
            tag.enAliases,
            tag.category,
            tag.danbooruCat,
            tag.popularity,
            tag.ratingScope,
            searchTokens,
          );
        }

        setCommunityPackEnabledInPrefs(handle.db, request.packId, true);
      })();
    } finally {
      handle.close();
    }

    emitProgress(options.onProgress, {
      packId: request.packId,
      stage: 'completed',
      bytesDownloaded: archiveBytes.byteLength,
      totalBytes: archiveBytes.byteLength > 0 ? archiveBytes.byteLength : null,
      indexedEntries: parsedTags.length,
      generalCount,
      adultOnlyCount,
    });

    const pack = communityDictionaryPackDescriptorSchema.parse({
      ...catalogEntry,
      downloadUrl: request.packId === 'custom-url' ? resolvedSourceUrl : catalogEntry.downloadUrl,
      format,
      ...(expectedSha256 ? { expectedSha256 } : {}),
      installed: true,
      installedAt: nowIso,
      entryCount: parsedTags.length,
      enabled: true,
    });

    return {
      pack,
      actualSha256,
      localArchivePath: storedArchivePath,
      indexedEntries: parsedTags.length,
      generalCount,
      adultOnlyCount,
    };
  } catch (err) {
    const isAbort =
      options.signal?.aborted ||
      (err instanceof Error &&
        (err.name === 'AbortError' || /cancelled|aborted/i.test(err.message)));
    emitProgress(options.onProgress, {
      packId: request.packId,
      stage: isAbort ? 'cancelled' : 'error',
      bytesDownloaded: 0,
      indexedEntries: 0,
      generalCount: 0,
      adultOnlyCount: 0,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

export function removeCommunityPack(
  packId: CommunityDictionaryPackId,
  options: CommunityDictionaryServiceOptions = {},
): { removed: boolean; removedEntries: number } {
  const allowAdult = options.allowAdult === true;
  const handle = openVisualProfileDb(options.profileDir);
  try {
    const row = handle.db
      .prepare(
        `SELECT pack_id, download_url, local_archive_path, entry_count, adult_only_count FROM community_dict_packs WHERE pack_id = ?`,
      )
      .get(packId) as
      | {
          pack_id: string;
          download_url: string;
          local_archive_path: string | null;
          entry_count: number;
          adult_only_count: number;
        }
      | undefined;

    if (!row || (!allowAdult && isInstalledCommunityPackAdult(handle.db, row))) {
      return { removed: false, removedEntries: 0 };
    }

    handle.db.transaction(() => {
      handle.db.prepare(`DELETE FROM community_dict_packs WHERE pack_id = ?`).run(packId);
      setCommunityPackEnabledInPrefs(handle.db, packId, false);
    })();

    if (row.local_archive_path && fs.existsSync(row.local_archive_path)) {
      try {
        fs.unlinkSync(row.local_archive_path);
      } catch {
        // Non-fatal file cleanup failure; DB rows already removed cleanly
      }
    }

    return {
      removed: true,
      removedEntries: row.entry_count,
    };
  } finally {
    handle.close();
  }
}

export function getScopePrefs(
  options: CommunityDictionaryServiceOptions = {},
): VisualDictionaryScopePreferences {
  const handle = openVisualProfileDbIfExists(options.profileDir);
  if (!handle) {
    return {
      includeLocalAdultRail: false,
      linkSafeVisualBlurShield: false,
      enabledCommunityPackIds: [],
      enabledCodexSourceIds: [],
    };
  }
  try {
    return readScopePreferencesFromDb(handle.db);
  } finally {
    handle.close();
  }
}

export function setScopePrefs(
  patch: Partial<VisualDictionaryScopePreferences>,
  options: CommunityDictionaryServiceOptions = {},
): VisualDictionaryScopePreferences {
  const handle = openVisualProfileDb(options.profileDir);
  try {
    return writeScopePreferencesToDb(handle.db, patch);
  } finally {
    handle.close();
  }
}
