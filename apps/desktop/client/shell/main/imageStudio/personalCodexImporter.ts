/**
 * Personal Prompt Codex Local Directory & Multi-File One-Click Importer.
 *
 * Zero external CLI/binary dependency: uses `mammoth` (`.docx`) and `jszip` (`.xlsx` / `.zip`)
 * plus pure TS parsers for `.md` / `.txt` / `.csv` / `.json`.
 *
 * Isolation Guarantees:
 * - Strictly writes ONLY into the user's local `profile` private SQLite FTS5 database
 *   (`personal_codex_sources` + `personal_codex_entries` + `personal_codex_entries_fts`).
 * - NEVER writes into Closure source directories or bundled `resources/visual-kb/`.
 * - Shelves entries by `rating_scope = 'general' | 'adult_only'` (fail-closed: never exposed in
 *   default queries unless user explicitly opts into `includeLocalAdultRail = true` and authorized scope).
 */

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import {
  PERSONAL_CODEX_SUPPORTED_EXTENSIONS,
  detectConservativeRatingScope,
  foldPathForDenyOrKey,
  hasMacosSystemJunkSegment,
  isMacosSystemJunkName,
  personalCodexImportRequestSchema,
  personalCodexSourceSummarySchema,
  type PersonalCodexImportRequest,
  type PersonalCodexSourceSummary,
  type VisualContentRail,
} from '@closure/shared-contracts';
import { getDb, isDbOpen } from '../db';
import { listProjects } from '../db/projectRepository';
import {
  assertNotInternalProjectMetadataPath,
  consumeTransientFileGrant,
  consumeTransientFileGrantForPath,
  getProjectsRoot,
  isInternalProjectMetadataPath,
  issueTransientFileGrant,
  type TransientFileGrant,
} from '../ipc/pathGuard';
import { isInsideOtherProject, isSensitiveImportSource } from '../ipc/projectFileIpc';
import { isShowcaseSandboxTarget } from '../ipc/showcaseExecutionPolicy';
import {
  hasRestrictedFrontmatterDocument,
  isRestrictedAdultRelativePath,
} from '../ipc/toolHandlers/restrictedBlockSanitizer';
import { readZipEntryBounded } from '../tools/verifiedArtifactDownloader';
import { parsePromptCardsFromXlsxBuffer } from './promptCardEngine';
import {
  addEnabledCodexSourceToPrefs,
  buildCjkSearchTokens,
  detectRatingScopeFromText,
  openVisualProfileDb,
  openVisualProfileDbIfExists,
  setCodexSourceEnabledInPrefs,
} from './visualProfileDb';

const SUPPORTED_EXT_SET = new Set<string>(PERSONAL_CODEX_SUPPORTED_EXTENSIONS);
const MAX_SINGLE_FILE_BYTES = 50 * 1024 * 1024; // 50MB per file safety guard
const MAX_ZIP_ENTRIES = 1000;
const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 128 * 1024 * 1024; // 128MB ZIP bomb guard (P2-5)
const MAX_RECURSIVE_FILES = 2000;
const ADULT_HTML_MARKER_RE = /<!--\s*ADULT_ONLY\b/i;

function normalizeComparePath(rawPath: string): string {
  const folded = foldPathForDenyOrKey(path.resolve(rawPath.trim()));
  return /^[a-z]:/i.test(folded) ? folded.toLowerCase() : folded;
}

function collectPathVariants(targetPath: string): string[] {
  const resolved = path.resolve(targetPath);
  const out = [resolved];
  try {
    const real = fs.realpathSync.native(resolved);
    if (normalizeComparePath(real) !== normalizeComparePath(resolved)) out.push(real);
  } catch {
    try {
      const parentReal = fs.realpathSync.native(path.dirname(resolved));
      const joined = path.join(parentReal, path.basename(resolved));
      if (normalizeComparePath(joined) !== normalizeComparePath(resolved)) out.push(joined);
    } catch {
      /* ignore */
    }
  }
  return out;
}

/** Checks whether `targetPath` lies inside any other registered project, `00000` sandbox, `PROJECTS_ROOT` itself, or disk project dir. */
export function isInsideOtherRegisteredProject(
  targetPath: string,
  allowedProjectDir?: string,
): boolean {
  if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim()) return false;
  if (allowedProjectDir && allowedProjectDir.trim())
    return isInsideOtherProject(targetPath, allowedProjectDir);
  const rawVariants = collectPathVariants(targetPath);
  const targetNorms = rawVariants.map(normalizeComparePath);
  if (rawVariants.some((v) => isShowcaseSandboxTarget(v))) return true;
  const projectsRootNorms = collectPathVariants(getProjectsRoot()).map(normalizeComparePath);
  if (targetNorms.some((t) => projectsRootNorms.includes(t))) return true;
  if (typeof isDbOpen === 'function' && isDbOpen()) {
    try {
      const dbPaths: string[] = listProjects()
        .map((p) => p.path)
        .filter((p): p is string => Boolean(p));
      try {
        const rows = getDb()
          .prepare(
            `SELECT COALESCE(project_path, local_fingerprint) AS p FROM projects WHERE project_path IS NOT NULL OR local_fingerprint IS NOT NULL`,
          )
          .all() as Array<{ p?: string }>;
        for (const r of rows) if (r.p) dbPaths.push(r.p);
      } catch {
        /* ignore in partial mocks */
      }
      for (const projPath of dbPaths) {
        const projNorms = collectPathVariants(projPath).map(normalizeComparePath);
        if (targetNorms.some((t) => projNorms.some((p) => t === p || t.startsWith(`${p}/`))))
          return true;
      }
    } catch {
      /* fall through to filesystem marker checks */
    }
  }
  for (const variant of rawVariants) {
    let dir = variant;
    for (let hops = 0; hops < 40; hops++) {
      if (
        fs.existsSync(path.join(dir, 'project.yaml')) ||
        fs.existsSync(path.join(dir, 'project.json')) ||
        fs.existsSync(path.join(dir, '.closure', 'project.sqlite')) ||
        fs.existsSync(path.join(dir, '.orison', 'project.sqlite'))
      )
        return true;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return false;
}

export function hasAdultDocumentMarkers(text: string, virtualPath: string): boolean {
  return (
    isRestrictedAdultRelativePath(virtualPath) ||
    ADULT_HTML_MARKER_RE.test(text) ||
    hasRestrictedFrontmatterDocument(text, { stripAuthorOnly: false, stripAdultOnly: true })
  );
}

/** Issue a short-lived main-process dialog capability grant for personal codex local import (M-P1-03). */
export function authorizeLocalCodexPath(
  filePath: string,
  opts?: { senderId?: number; ttlMs?: number },
): TransientFileGrant {
  return issueTransientFileGrant(filePath, {
    senderId: opts?.senderId,
    ttlMs: opts?.ttlMs,
    maxUses: 1,
    purpose: 'personal-codex',
  });
}

export interface PersonalCodexServiceOptions {
  /** Override user-local profile directory (for tests or isolated profiles). */
  profileDir?: string;
  /** IPC sender ID for TransientFileGrant validation. */
  senderId?: number;
  /** When true (IPC entrypoints), paths MUST carry a valid TransientFileGrant (no assertSafePath fallback). */
  requireGrant?: boolean;
  /** Optional tighter total uncompressed byte cap across nested ZIP imports (clamped to <= MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES). */
  maxZipTotalUncompressedBytes?: number;
  /** Authoritative active project directory (used to block cross-project reads & sanitize paths). */
  allowedProjectDir?: string;
  /** Authoritative main-process adult-rail permission (`false` enforces strict anti-whitewashing & source filtering). */
  allowAdult?: boolean;
}

export interface PersonalCodexImportResult {
  readonly source: PersonalCodexSourceSummary;
  readonly importedFiles: string[];
  readonly skippedFiles: Array<{ path: string; reason: string }>;
  readonly totalEntries: number;
  readonly generalEntryCount: number;
  readonly adultOnlyEntryCount: number;
}

interface ParsedCodexDraftEntry {
  title: string;
  sectionPath: string[];
  kind:
    | 'style_recipe'
    | 'composition_pattern'
    | 'lighting_pattern'
    | 'multi_char_pattern'
    | 'comic_layout'
    | 'negative_guard'
    | 'tag_group'
    | 'nlu_template'
    | 'note';
  targetGeneration: 'nai_v4_5' | 'nai_v5' | 'hybrid' | 'natural_language';
  explicitRail?: VisualContentRail;
  positivePrompt: string;
  negativePrompt: string;
  tags: string[];
  notesZh: string;
  sourceFile: string;
  sourceFormat: string;
}

// ── File Discovery (Files & Recursive Directory Traversal) ──

function collectFilesRecursively(
  dirPath: string,
  recursive: boolean,
  out: string[],
  skipped: Array<{ path: string; reason: string }>,
  guardOpts: { allowedProjectDir?: string; allowAdult: boolean },
): void {
  if (out.length >= MAX_RECURSIVE_FILES) return;
  let dirEntries: fs.Dirent[];
  try {
    dirEntries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (err) {
    skipped.push({
      path: dirPath,
      reason: `Unable to read directory: ${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }
  for (const dirent of dirEntries) {
    if (out.length >= MAX_RECURSIVE_FILES) break;
    if (
      dirent.name.startsWith('.') ||
      dirent.name.startsWith('~$') ||
      isMacosSystemJunkName(dirent.name)
    )
      continue;
    const fullPath = path.join(dirPath, dirent.name);
    if (dirent.isSymbolicLink()) {
      skipped.push({ path: fullPath, reason: 'Symbolic links are skipped for safety' });
      continue;
    }
    if (isSensitiveImportSource(fullPath)) {
      skipped.push({ path: fullPath, reason: 'Sensitive system or credential path is blocked' });
      continue;
    }
    if (isInternalProjectMetadataPath(fullPath, guardOpts.allowedProjectDir)) {
      skipped.push({ path: fullPath, reason: 'Internal project metadata path is blocked' });
      continue;
    }
    if (isInsideOtherRegisteredProject(fullPath, guardOpts.allowedProjectDir)) {
      skipped.push({ path: fullPath, reason: 'Cross-project path is blocked' });
      continue;
    }
    let realChild: string;
    try {
      realChild = fs.realpathSync.native(fullPath);
    } catch {
      skipped.push({ path: fullPath, reason: 'Unable to resolve real path' });
      continue;
    }
    if (isSensitiveImportSource(realChild)) {
      skipped.push({ path: fullPath, reason: 'Sensitive system or credential path is blocked' });
      continue;
    }
    if (isInternalProjectMetadataPath(realChild, guardOpts.allowedProjectDir)) {
      skipped.push({ path: fullPath, reason: 'Internal project metadata path is blocked' });
      continue;
    }
    if (isInsideOtherRegisteredProject(realChild, guardOpts.allowedProjectDir)) {
      skipped.push({ path: fullPath, reason: 'Cross-project path is blocked' });
      continue;
    }
    if (
      !guardOpts.allowAdult &&
      (isRestrictedAdultRelativePath(fullPath) || isRestrictedAdultRelativePath(realChild))
    ) {
      throw new Error(
        'VISUAL_CODEX_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止导入受限成人路径词典。',
      );
    }
    if (dirent.isDirectory()) {
      if (recursive) collectFilesRecursively(realChild, recursive, out, skipped, guardOpts);
      continue;
    }
    if (!dirent.isFile()) continue;
    const ext = path.extname(realChild).toLowerCase();
    if (!SUPPORTED_EXT_SET.has(ext)) {
      skipped.push({ path: realChild, reason: `Unsupported extension "${ext || '(none)'}"` });
      continue;
    }
    out.push(realChild);
  }
}

// ── Format Parsers (Zero External CLI) ──

function inferEntryKind(title: string, content: string): ParsedCodexDraftEntry['kind'] {
  const combined = `${title} ${content}`.toLowerCase();
  if (/(画师|artist:|style|画风)/.test(combined)) return 'style_recipe';
  if (/(光影|lighting|moonlight|backlighting|打光|色调)/.test(combined)) return 'lighting_pattern';
  if (/(构图|视角|composition|camera|cowboy shot|wide shot|镜头)/.test(combined))
    return 'composition_pattern';
  if (/(多人|char_captions|source#|target#|mutual#|互动)/.test(combined))
    return 'multi_char_pattern';
  if (/(2koma|3koma|4koma|漫画|分格|speech bubble)/.test(combined)) return 'comic_layout';
  if (/(负向|negative|uc\b|防漂移|防串色)/.test(combined)) return 'negative_guard';
  if (/(自然语言|nlu|长句)/.test(combined)) return 'nlu_template';
  return 'tag_group';
}

function inferTargetGeneration(
  text: string,
  filePath: string,
): ParsedCodexDraftEntry['targetGeneration'] {
  const combined = `${filePath} ${text}`.toLowerCase();
  const hasV5 = /\b(n5|v5|nai\s*5|diffusion[- ]?5)\b/.test(combined);
  const hasV45 = /\b(n4\.5|v4\.5|nai\s*4\.5|diffusion[- ]?4[- ]?5)\b/.test(combined);
  if (hasV5 && !hasV45) return 'nai_v5';
  if (hasV45 && !hasV5) return 'nai_v4_5';
  return 'hybrid';
}

function extractInlineTags(prompt: string): string[] {
  const parts = prompt
    .split(/[,，;\n]+/)
    .map((p) =>
      p
        .trim()
        .replace(/^-?\d+(?:\.\d+)?::/, '')
        .replace(/::$/, '')
        .trim(),
    )
    .filter((p) => p.length > 0 && p.length <= 120);
  return Array.from(new Set(parts)).slice(0, 48);
}

/** Parses RFC-4180 CSV text (supporting quoted fields, escaped `""`, and multiline values). */
export function parseCsvRecords(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const cleaned = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          field += '"';
          i += 1;
        } else inQuotes = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && cleaned[i + 1] === '\n') i += 1;
      row.push(field.trim());
      field = '';
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field.trim());
  if (row.some((cell) => cell.length > 0)) rows.push(row);
  return rows;
}

function parseMarkdownOrTextContent(
  text: string,
  sourceFile: string,
  sourceFormat: 'md' | 'txt' | 'docx',
): ParsedCodexDraftEntry[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const baseName = path.basename(sourceFile, path.extname(sourceFile));
  const entries: ParsedCodexDraftEntry[] = [];

  const headingStack: string[] = [baseName];
  let currentTitle = baseName;
  let bodyLines: string[] = [];

  const flushSection = (): void => {
    const rawBody = bodyLines.join('\n').trim();
    bodyLines = [];
    if (!rawBody) return;

    const positiveLines: string[] = [];
    const negativeLines: string[] = [];
    const noteLines: string[] = [];

    for (const line of rawBody.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      const posMatch = /^(?:positive|prompt|正面|提示词|正词)\s*[:：]\s*(.+)$/i.exec(trimmed);
      if (posMatch) {
        positiveLines.push(posMatch[1].trim());
        continue;
      }
      const negMatch = /^(?:negative|uc|负面|反向|避坑)\s*[:：]\s*(.+)$/i.exec(trimmed);
      if (negMatch) {
        negativeLines.push(negMatch[1].trim());
        continue;
      }

      // Lines with clear English/Danbooru tag structure go to positivePrompt; pure Chinese prose to notesZh
      const asciiCount = (trimmed.match(/[a-zA-Z]/g) ?? []).length;
      const cjkCount = (trimmed.match(/[\u4e00-\u9fff]/g) ?? []).length;
      if (
        asciiCount >= 4 &&
        (trimmed.includes(',') || trimmed.includes('::') || asciiCount >= cjkCount)
      ) {
        positiveLines.push(trimmed);
      } else {
        noteLines.push(trimmed);
      }
    }

    const positivePrompt = (positiveLines.join(', ') || rawBody).slice(0, 12000);
    const negativePrompt = negativeLines.join(', ').slice(0, 6000);
    const notesZh = noteLines.join('\n').slice(0, 4000);

    entries.push({
      title: currentTitle.slice(0, 300) || baseName,
      sectionPath: headingStack.slice(0, 12),
      kind: inferEntryKind(currentTitle, `${positivePrompt} ${notesZh}`),
      targetGeneration: inferTargetGeneration(`${currentTitle} ${positivePrompt}`, sourceFile),
      positivePrompt,
      negativePrompt,
      tags: extractInlineTags(positivePrompt),
      notesZh,
      sourceFile,
      sourceFormat,
    });
  };

  for (const line of lines) {
    const mdHeading = /^(#{1,6})\s+(.+)$/.exec(line.trim());
    if (mdHeading) {
      flushSection();
      const level = mdHeading[1].length;
      const headingText = mdHeading[2].trim();
      headingStack.splice(level);
      headingStack[level] = headingText;
      currentTitle = headingText;
      continue;
    }

    // For docx/txt, split on explicit numbered/section headings like "【...】" or "一、" when buffer is large
    if (
      sourceFormat !== 'md' &&
      bodyLines.length >= 2 &&
      /^(?:【[^】]{2,60}】|第[一二三四五六七八九十\d]+[章卷节篇]\s*.+)$/.test(line.trim())
    ) {
      flushSection();
      currentTitle = line.trim().replace(/^【|】$/g, '');
      headingStack[1] = currentTitle;
      continue;
    }

    bodyLines.push(line);
  }
  flushSection();

  return entries;
}

function parseCsvCodexContent(text: string, sourceFile: string): ParsedCodexDraftEntry[] {
  const rows = parseCsvRecords(text);
  if (rows.length === 0) return [];

  const baseName = path.basename(sourceFile, path.extname(sourceFile));
  const firstRow = rows[0].map((c) => c.toLowerCase());
  const hasHeader = firstRow.some((h) =>
    /^(title|name|tag|prompt|positive|negative|uc|zh|notes?|rail|rating|nsfw|category|名称|提示词|正面|负面|分类)$/.test(
      h,
    ),
  );

  let colTitle = 0;
  let colPos = 1;
  let colNeg = -1;
  let colNotes = -1;
  let colCat = -1;
  let colRail = -1;

  if (hasHeader) {
    colTitle = firstRow.findIndex((h) => /^(title|name|名称|标题|tag)$/.test(h));
    colPos = firstRow.findIndex((h) =>
      /^(prompt|positive|positive_prompt|提示词|正面|tag)$/.test(h),
    );
    colNeg = firstRow.findIndex((h) => /^(negative|negative_prompt|uc|负面|反向)$/.test(h));
    colNotes = firstRow.findIndex((h) => /^(notes?|notes_zh|zh|description|说明|中文)$/.test(h));
    colCat = firstRow.findIndex((h) => /^(category|section|group|分类|分组)$/.test(h));
    colRail = firstRow.findIndex((h) => /^(rail|rating_scope|rating|nsfw)$/.test(h));
    if (colPos === -1 && colTitle !== -1) colPos = colTitle;
    if (colTitle === -1) colTitle = colPos !== -1 ? colPos : 0;
  }

  const startIdx = hasHeader ? 1 : 0;
  const entries: ParsedCodexDraftEntry[] = [];

  for (let i = startIdx; i < rows.length; i++) {
    const r = rows[i];
    const positivePrompt = (colPos >= 0 ? r[colPos] : r[0])?.trim() ?? '';
    if (!positivePrompt) continue;
    const title = (colTitle >= 0 ? r[colTitle] : '')?.trim() || `${baseName} #${i}`;
    const negativePrompt = (colNeg >= 0 ? r[colNeg] : '')?.trim() ?? '';
    const notesZh = (colNotes >= 0 ? r[colNotes] : '')?.trim() ?? '';
    const cat = (colCat >= 0 ? r[colCat] : '')?.trim();
    const rawRail = (colRail >= 0 ? r[colRail] : '')?.trim().toLowerCase() ?? '';

    let explicitRail: VisualContentRail | undefined;
    if (
      rawRail === 'adult_only' ||
      rawRail === 'adult' ||
      rawRail === 'nsfw' ||
      rawRail === '1' ||
      rawRail === 'true' ||
      rawRail === 'explicit'
    ) {
      explicitRail = 'adult_only';
    } else if (
      rawRail === 'general' ||
      rawRail === '0' ||
      rawRail === 'false' ||
      rawRail === 'sfw'
    ) {
      explicitRail = 'general';
    }

    entries.push({
      title: title.slice(0, 300),
      sectionPath: cat ? [baseName, cat] : [baseName],
      kind: inferEntryKind(title, `${positivePrompt} ${notesZh}`),
      targetGeneration: inferTargetGeneration(`${title} ${positivePrompt}`, sourceFile),
      explicitRail,
      positivePrompt: positivePrompt.slice(0, 12000),
      negativePrompt: negativePrompt.slice(0, 6000),
      tags: extractInlineTags(positivePrompt),
      notesZh: notesZh.slice(0, 4000),
      sourceFile,
      sourceFormat: 'csv',
    });
  }

  return entries;
}

function parseJsonCodexContent(text: string, sourceFile: string): ParsedCodexDraftEntry[] {
  const parsed = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
  const baseName = path.basename(sourceFile, path.extname(sourceFile));
  const entries: ParsedCodexDraftEntry[] = [];

  const rawItems: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as Record<string, unknown>).entries)
      ? ((parsed as Record<string, unknown>).entries as unknown[])
      : parsed &&
          typeof parsed === 'object' &&
          Array.isArray((parsed as Record<string, unknown>).cards)
        ? ((parsed as Record<string, unknown>).cards as unknown[])
        : [];

  if (rawItems.length > 0) {
    for (let i = 0; i < rawItems.length; i++) {
      const item = rawItems[i];
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const positivePrompt = String(
        obj.positivePrompt ?? obj.positive ?? obj.prompt ?? obj.tag ?? '',
      ).trim();
      if (!positivePrompt) continue;
      const title = String(obj.title ?? obj.name ?? `${baseName} #${i + 1}`).trim();
      const negativePrompt = String(obj.negativePrompt ?? obj.negative ?? obj.uc ?? '').trim();
      const notesZh = String(obj.notesZh ?? obj.notes ?? obj.zh ?? obj.description ?? '').trim();
      const category =
        typeof obj.category === 'string' && obj.category.trim() ? obj.category.trim() : undefined;
      const rawRail = String(obj.rail ?? obj.ratingScope ?? obj.rating_scope ?? '').toLowerCase();
      const explicitRail: VisualContentRail | undefined =
        rawRail === 'adult_only' || obj.nsfw === true || obj.nsfw === 1
          ? 'adult_only'
          : rawRail === 'general'
            ? 'general'
            : undefined;

      entries.push({
        title: title.slice(0, 300),
        sectionPath: Array.isArray(obj.sectionPath)
          ? obj.sectionPath
              .map((s) => String(s))
              .filter(Boolean)
              .slice(0, 12)
          : category
            ? [baseName, category]
            : [baseName],
        kind: inferEntryKind(title, `${positivePrompt} ${notesZh}`),
        targetGeneration: inferTargetGeneration(`${title} ${positivePrompt}`, sourceFile),
        explicitRail,
        positivePrompt: positivePrompt.slice(0, 12000),
        negativePrompt: negativePrompt.slice(0, 6000),
        tags: Array.isArray(obj.tags)
          ? obj.tags
              .map((t) => String(t))
              .filter(Boolean)
              .slice(0, 48)
          : extractInlineTags(positivePrompt),
        notesZh: notesZh.slice(0, 4000),
        sourceFile,
        sourceFormat: 'json',
      });
    }
    return entries;
  }

  // Key-value map (e.g. PromptCard tags.json `{ "1girl": "1个女孩,单人" }`)
  if (parsed && typeof parsed === 'object') {
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      const notesZh =
        typeof val === 'string'
          ? val
          : Array.isArray(val)
            ? val.map((x) => String(x)).join(', ')
            : '';
      if (!key.trim()) continue;
      entries.push({
        title: key.trim().slice(0, 300),
        sectionPath: [baseName],
        kind: 'tag_group',
        targetGeneration: 'hybrid',
        positivePrompt: key.trim(),
        negativePrompt: '',
        tags: [key.trim()],
        notesZh: notesZh.slice(0, 4000),
        sourceFile,
        sourceFormat: 'json',
      });
    }
  }

  return entries;
}

async function parseSingleBufferByExtension(
  buffer: Buffer,
  virtualFilePath: string,
  zipDepth = 0,
  zipBudget: { totalUncompressed: number; inspected: number; maxBytes?: number } = {
    totalUncompressed: 0,
    inspected: 0,
  },
): Promise<ParsedCodexDraftEntry[]> {
  const ext = path.extname(virtualFilePath).toLowerCase();
  const stampAdultIfMarked = (
    items: ParsedCodexDraftEntry[],
    rawText: string,
  ): ParsedCodexDraftEntry[] =>
    hasAdultDocumentMarkers(rawText, virtualFilePath)
      ? items.map((item) => ({ ...item, explicitRail: 'adult_only' }))
      : items;

  if (ext === '.docx') {
    const extracted = await mammoth.extractRawText({ buffer });
    const text = extracted.value || '';
    return stampAdultIfMarked(parseMarkdownOrTextContent(text, virtualFilePath, 'docx'), text);
  }
  if (ext === '.md' || ext === '.txt') {
    const text = buffer.toString('utf8');
    return stampAdultIfMarked(
      parseMarkdownOrTextContent(text, virtualFilePath, ext === '.md' ? 'md' : 'txt'),
      text,
    );
  }
  if (ext === '.csv') {
    const text = buffer.toString('utf8');
    return stampAdultIfMarked(parseCsvCodexContent(text, virtualFilePath), text);
  }
  if (ext === '.json') {
    const text = buffer.toString('utf8');
    return stampAdultIfMarked(parseJsonCodexContent(text, virtualFilePath), text);
  }
  if (ext === '.xlsx') {
    const cards = await parsePromptCardsFromXlsxBuffer(buffer);
    const baseName = path.basename(virtualFilePath, ext);
    const adultPath = isRestrictedAdultRelativePath(virtualFilePath);
    return cards.map((card) => ({
      title: card.name.slice(0, 300),
      sectionPath: [baseName, card.category].slice(0, 12),
      kind: inferEntryKind(card.name, card.prompt),
      targetGeneration: inferTargetGeneration(`${card.name} ${card.prompt}`, virtualFilePath),
      ...(adultPath ? { explicitRail: 'adult_only' as const } : {}),
      positivePrompt: card.prompt.slice(0, 12000),
      negativePrompt: (card.negativePrompt ?? '').slice(0, 6000),
      tags: extractInlineTags(card.prompt),
      notesZh: card.sourceMediaPath ? `含嵌图 ${card.sourceMediaPath}` : '',
      sourceFile: virtualFilePath,
      sourceFormat: 'xlsx',
    }));
  }
  if (ext === '.zip') {
    if (zipDepth >= 2) return [];
    const zip = await JSZip.loadAsync(buffer);
    const entries: ParsedCodexDraftEntry[] = [];
    const maxZipBytes = zipBudget.maxBytes ?? MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES;
    for (const [entryName, zipEntry] of Object.entries(zip.files)) {
      if (zipEntry.dir) continue;
      if (
        typeof zipEntry.unixPermissions === 'number' &&
        (zipEntry.unixPermissions & 0o170000) === 0o120000
      )
        continue;
      const normalized = entryName.replace(/\\/g, '/');
      if (hasMacosSystemJunkSegment(normalized)) continue;
      if (++zipBudget.inspected > MAX_ZIP_ENTRIES) break;
      if (normalized.includes('..') || path.isAbsolute(normalized)) continue;
      const base = path.basename(normalized);
      if (base.startsWith('.') || base.startsWith('~$')) continue;
      const innerExt = path.extname(base).toLowerCase();
      if (!SUPPORTED_EXT_SET.has(innerExt)) continue;
      const entryCap = Math.min(MAX_SINGLE_FILE_BYTES, maxZipBytes - zipBudget.totalUncompressed);
      if (entryCap <= 0) break;
      let innerBuf: Buffer;
      try {
        innerBuf = await readZipEntryBounded(zipEntry, entryCap);
      } catch {
        continue;
      }
      zipBudget.totalUncompressed += innerBuf.byteLength;
      entries.push(
        ...(await parseSingleBufferByExtension(
          innerBuf,
          `${virtualFilePath}!/${normalized}`,
          zipDepth + 1,
          zipBudget,
        )),
      );
    }
    return entries;
  }
  return [];
}

function resolveFinalEntryRatingScope(
  entry: ParsedCodexDraftEntry,
  request: PersonalCodexImportRequest,
  forceDetectAdult = false,
): VisualContentRail {
  if (request.defaultRatingScope === 'adult_only' || entry.explicitRail === 'adult_only')
    return 'adult_only';
  if (forceDetectAdult || request.autoDetectRatingScope) {
    if (
      detectRatingScopeFromText(
        `${entry.title} ${entry.positivePrompt} ${entry.negativePrompt} ${entry.notesZh}`,
        entry.sourceFile,
      ) === 'adult_only' ||
      detectConservativeRatingScope({
        name: entry.title,
        tags: entry.tags,
        text: `${entry.positivePrompt} ${entry.notesZh}`,
      }) === 'adult_only'
    ) {
      return 'adult_only';
    }
  }
  return 'general';
}

// ── Public API (Aligned with IPC channels `codex:import-local` / `list` / `toggle` / `remove`) ──

export async function importLocalCodex(
  rawRequest: PersonalCodexImportRequest,
  options: PersonalCodexServiceOptions = {},
): Promise<PersonalCodexImportResult> {
  const request = personalCodexImportRequestSchema.parse(rawRequest);
  const allowAdult = options.allowAdult === true;
  if (!allowAdult && request.defaultRatingScope === 'adult_only') {
    throw new Error(
      'VISUAL_CODEX_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止导入 adult_only 个人词典。',
    );
  }
  const recursive = request.mode === 'directory' ? request.recursive !== false : false;
  const targetFiles: string[] = [];
  const resolvedPaths: string[] = [];
  const skippedFiles: Array<{ path: string; reason: string }> = [];

  for (const rawInputPath of request.paths) {
    let inputPath = rawInputPath;
    let grantedByToken = false;
    if (typeof rawInputPath === 'string' && rawInputPath.startsWith('grant_')) {
      try {
        inputPath = consumeTransientFileGrant(rawInputPath, {
          senderId: options.senderId,
          purpose: 'personal-codex',
        });
        grantedByToken = true;
      } catch (err) {
        skippedFiles.push({
          path: rawInputPath,
          reason: err instanceof Error ? err.message : 'Invalid transient file grant',
        });
        continue;
      }
    }
    const resolved = path.resolve(inputPath);
    if (!grantedByToken) {
      const hasPathGrant = consumeTransientFileGrantForPath(resolved, {
        senderId: options.senderId,
        purpose: 'personal-codex',
      });
      if (!hasPathGrant && options.requireGrant === true) {
        skippedFiles.push({
          path: resolved,
          reason: 'Path requires main-process TransientFileGrant (outside allowed scope)',
        });
        continue;
      }
    }
    if (isSensitiveImportSource(resolved)) {
      skippedFiles.push({
        path: resolved,
        reason: 'Sensitive system or credential path is blocked',
      });
      continue;
    }
    if (isInternalProjectMetadataPath(resolved, options.allowedProjectDir)) {
      skippedFiles.push({ path: resolved, reason: 'Internal project metadata path is blocked' });
      continue;
    }
    if (isInsideOtherRegisteredProject(resolved, options.allowedProjectDir)) {
      skippedFiles.push({ path: resolved, reason: 'Cross-project path is blocked' });
      continue;
    }
    if (!allowAdult && isRestrictedAdultRelativePath(resolved)) {
      throw new Error(
        'VISUAL_CODEX_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止导入受限成人路径词典。',
      );
    }
    if (!fs.existsSync(resolved)) {
      skippedFiles.push({ path: resolved, reason: 'Path does not exist' });
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(resolved);
    } catch (err) {
      skippedFiles.push({
        path: resolved,
        reason: `Unable to stat path: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }
    if (stat.isSymbolicLink()) {
      skippedFiles.push({ path: resolved, reason: 'Symbolic links are skipped for safety' });
      continue;
    }
    let realResolved: string;
    try {
      realResolved = fs.realpathSync.native(resolved);
      assertNotInternalProjectMetadataPath(realResolved, options.allowedProjectDir);
    } catch {
      skippedFiles.push({
        path: resolved,
        reason: 'Internal project metadata or unresolvable real path is blocked',
      });
      continue;
    }
    if (isSensitiveImportSource(realResolved)) {
      skippedFiles.push({
        path: resolved,
        reason: 'Sensitive system or credential path is blocked',
      });
      continue;
    }
    if (isInsideOtherRegisteredProject(realResolved, options.allowedProjectDir)) {
      skippedFiles.push({ path: resolved, reason: 'Cross-project path is blocked' });
      continue;
    }
    if (!allowAdult && isRestrictedAdultRelativePath(realResolved)) {
      throw new Error(
        'VISUAL_CODEX_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止导入受限成人路径词典。',
      );
    }
    resolvedPaths.push(realResolved);
    if (stat.isDirectory()) {
      if (request.mode === 'directory') {
        collectFilesRecursively(realResolved, recursive, targetFiles, skippedFiles, {
          allowedProjectDir: options.allowedProjectDir,
          allowAdult,
        });
      } else {
        skippedFiles.push({ path: realResolved, reason: 'Directory skipped in files mode' });
      }
    } else if (stat.isFile()) {
      const ext = path.extname(realResolved).toLowerCase();
      if (!SUPPORTED_EXT_SET.has(ext))
        skippedFiles.push({
          path: realResolved,
          reason: `Unsupported extension "${ext || '(none)'}"`,
        });
      else targetFiles.push(realResolved);
    }
  }

  const importedFiles: string[] = [];
  const parsedEntries: Array<ParsedCodexDraftEntry & { ratingScope: VisualContentRail }> = [];
  for (const filePath of targetFiles) {
    try {
      const stat = fs.statSync(filePath);
      if (stat.size > MAX_SINGLE_FILE_BYTES) {
        skippedFiles.push({
          path: filePath,
          reason: `File exceeds ${MAX_SINGLE_FILE_BYTES} byte safety limit`,
        });
        continue;
      }
      const buf = fs.readFileSync(filePath);
      const maxZipBytes =
        typeof options.maxZipTotalUncompressedBytes === 'number' &&
        Number.isFinite(options.maxZipTotalUncompressedBytes) &&
        options.maxZipTotalUncompressedBytes > 0
          ? Math.min(
              MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES,
              Math.floor(options.maxZipTotalUncompressedBytes),
            )
          : MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES;
      const fileEntries = await parseSingleBufferByExtension(buf, filePath, 0, {
        totalUncompressed: 0,
        inspected: 0,
        maxBytes: maxZipBytes,
      });
      if (fileEntries.length === 0) {
        if (!allowAdult && hasAdultDocumentMarkers(buf.toString('utf8'), filePath)) {
          throw new Error(
            'VISUAL_CODEX_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止导入含 R18/成人标记的词典文件。',
          );
        }
        skippedFiles.push({ path: filePath, reason: 'No extractable prompt entries found' });
        continue;
      }
      const classified = fileEntries.map((entry) => ({
        ...entry,
        ratingScope: resolveFinalEntryRatingScope(entry, request, !allowAdult),
      }));
      if (!allowAdult && classified.some((e) => e.ratingScope === 'adult_only')) {
        throw new Error(
          'VISUAL_CODEX_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，检测到 R18/成人内容并已拒绝导入或洗白。',
        );
      }
      importedFiles.push(filePath);
      parsedEntries.push(...classified);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('VISUAL_CODEX_ADULT_RAIL_FORBIDDEN'))
        throw err;
      skippedFiles.push({
        path: filePath,
        reason: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  const nowIso = new Date().toISOString();
  const sourceId = `codex-${randomUUID().slice(0, 12)}`;
  const persistedRootPaths = resolvedPaths.length > 0 ? resolvedPaths : ['(unknown)'];
  const defaultLabel =
    resolvedPaths.length === 0
      ? 'Local Codex'
      : resolvedPaths.length === 1
        ? path.basename(resolvedPaths[0])
        : `${path.basename(resolvedPaths[0])} (+${resolvedPaths.length - 1})`;
  const label = (request.sourceLabel?.trim() || defaultLabel || 'Local Codex').slice(0, 200);
  if (
    !allowAdult &&
    (detectRatingScopeFromText(label) === 'adult_only' ||
      detectConservativeRatingScope({ name: label }) === 'adult_only')
  ) {
    throw new Error(
      'VISUAL_CODEX_ADULT_RAIL_FORBIDDEN: 当前项目或会话未授权成人轨，禁止以成人标记名称导入词典源。',
    );
  }
  if (resolvedPaths.length === 0) {
    const emptySource = personalCodexSourceSummarySchema.parse({
      sourceId,
      label,
      mode: request.mode,
      rootPaths: ['(unknown)'],
      enabled: false,
      generalEntryCount: 0,
      adultOnlyEntryCount: 0,
      importedAt: nowIso,
    });
    return {
      source: emptySource,
      importedFiles: [],
      skippedFiles,
      totalEntries: 0,
      generalEntryCount: 0,
      adultOnlyEntryCount: 0,
    };
  }

  let generalEntryCount = 0;
  let adultOnlyEntryCount = 0;
  for (const e of parsedEntries) {
    if (e.ratingScope === 'adult_only') adultOnlyEntryCount += 1;
    else generalEntryCount += 1;
  }

  const handle = openVisualProfileDb(options.profileDir);
  try {
    const insertSource = handle.db.prepare(
      `INSERT INTO personal_codex_sources (source_id, label, mode, root_paths_json, enabled, general_entry_count, adult_only_entry_count, imported_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
    );
    const insertEntry = handle.db.prepare(
      `INSERT INTO personal_codex_entries (entry_id, source_id, title, section_path_json, kind, target_generation, rating_scope, positive_prompt, negative_prompt, tags_json, notes_zh, source_file, source_format, search_tokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    handle.db.transaction(() => {
      insertSource.run(
        sourceId,
        label,
        request.mode,
        JSON.stringify(persistedRootPaths),
        generalEntryCount,
        adultOnlyEntryCount,
        nowIso,
      );
      for (let i = 0; i < parsedEntries.length; i++) {
        const entry = parsedEntries[i];
        const entryId = `ce-${createHash('sha256').update(`${sourceId}\0${i}\0${entry.sourceFile}\0${entry.title}`).digest('hex').slice(0, 16)}`;
        const searchTokens = buildCjkSearchTokens([
          entry.title,
          ...entry.sectionPath,
          entry.positivePrompt,
          entry.notesZh,
          ...entry.tags,
        ]);
        insertEntry.run(
          entryId,
          sourceId,
          entry.title,
          JSON.stringify(entry.sectionPath),
          entry.kind,
          entry.targetGeneration,
          entry.ratingScope,
          entry.positivePrompt,
          entry.negativePrompt,
          JSON.stringify(entry.tags),
          entry.notesZh,
          entry.sourceFile,
          entry.sourceFormat,
          searchTokens,
        );
      }
      addEnabledCodexSourceToPrefs(handle.db, sourceId);
    })();
  } finally {
    handle.close();
  }

  const source = personalCodexSourceSummarySchema.parse({
    sourceId,
    label,
    mode: request.mode,
    rootPaths: persistedRootPaths,
    enabled: true,
    generalEntryCount,
    adultOnlyEntryCount,
    importedAt: nowIso,
  });
  return {
    source,
    importedFiles,
    skippedFiles,
    totalEntries: parsedEntries.length,
    generalEntryCount,
    adultOnlyEntryCount,
  };
}

interface SourceRow {
  source_id: string;
  label: string;
  mode: string;
  root_paths_json: string;
  enabled: number;
  general_entry_count: number;
  adult_only_entry_count: number;
  imported_at: string;
}

function parseRootPaths(rawJson: string): string[] {
  try {
    const parsed = JSON.parse(rawJson);
    if (Array.isArray(parsed))
      return parsed.filter((x): x is string => typeof x === 'string' && x.length > 0);
  } catch {
    /* ignore */
  }
  return [];
}

function isSourceLabelMarkedAdult(label: string): boolean {
  return (
    detectRatingScopeFromText(label) === 'adult_only' ||
    detectConservativeRatingScope({ name: label }) === 'adult_only'
  );
}

function isPathMarkedAdultOrSensitive(candidate: string, allowedProjectDir?: string): boolean {
  return (
    isRestrictedAdultRelativePath(candidate) ||
    detectRatingScopeFromText('', candidate) === 'adult_only' ||
    isSensitiveImportSource(candidate) ||
    isInternalProjectMetadataPath(candidate, allowedProjectDir) ||
    isInsideOtherRegisteredProject(candidate, allowedProjectDir)
  );
}

function isSourceMarkedAdult(row: SourceRow, rootPaths: string[]): boolean {
  return (
    isSourceLabelMarkedAdult(row.label) ||
    rootPaths.some(
      (p) => isRestrictedAdultRelativePath(p) || detectRatingScopeFromText('', p) === 'adult_only',
    )
  );
}

function sourceHasAdultEntriesInDb(
  db: ReturnType<typeof openVisualProfileDb>['db'],
  sourceId: string,
  row: SourceRow,
): boolean {
  if (row.adult_only_entry_count > 0) return true;
  return (
    db
      .prepare(
        `SELECT 1 FROM personal_codex_entries WHERE source_id = ? AND rating_scope = 'adult_only' LIMIT 1`,
      )
      .get(sourceId) !== undefined
  );
}

function mapSourceRow(
  row: SourceRow,
  sanitize?: { allowedProjectDir?: string },
): PersonalCodexSourceSummary {
  const rawPaths = parseRootPaths(row.root_paths_json);
  const rootPaths = sanitize
    ? (() => {
        const clean = rawPaths.filter(
          (p) => !isPathMarkedAdultOrSensitive(p, sanitize.allowedProjectDir),
        );
        return clean.length > 0 ? clean : ['(redacted)'];
      })()
    : rawPaths.length > 0
      ? rawPaths
      : ['(unknown)'];
  return personalCodexSourceSummarySchema.parse({
    sourceId: row.source_id,
    label: row.label,
    mode: row.mode === 'directory' ? 'directory' : 'files',
    rootPaths,
    enabled: row.enabled === 1,
    generalEntryCount: row.general_entry_count,
    adultOnlyEntryCount: sanitize ? 0 : row.adult_only_entry_count,
    importedAt: row.imported_at,
  });
}

export function listCodexSources(
  options: PersonalCodexServiceOptions = {},
): PersonalCodexSourceSummary[] {
  const handle = openVisualProfileDbIfExists(options.profileDir);
  if (!handle) return [];
  const allowAdult = options.allowAdult === true;
  try {
    const rows = handle.db
      .prepare(
        `SELECT source_id, label, mode, root_paths_json, enabled, general_entry_count, adult_only_entry_count, imported_at FROM personal_codex_sources ORDER BY imported_at DESC`,
      )
      .all() as SourceRow[];
    if (allowAdult) return rows.map((r) => mapSourceRow(r));
    const out: PersonalCodexSourceSummary[] = [];
    for (const row of rows) {
      const rootPaths = parseRootPaths(row.root_paths_json);
      if (
        sourceHasAdultEntriesInDb(handle.db, row.source_id, row) ||
        isSourceMarkedAdult(row, rootPaths)
      )
        continue;
      out.push(mapSourceRow(row, { allowedProjectDir: options.allowedProjectDir }));
    }
    return out;
  } finally {
    handle.close();
  }
}

export function toggleCodexSource(
  sourceId: string,
  enabled: boolean,
  options: PersonalCodexServiceOptions = {},
): PersonalCodexSourceSummary | null {
  const handle = openVisualProfileDb(options.profileDir);
  const allowAdult = options.allowAdult === true;
  try {
    const existing = handle.db
      .prepare(
        `SELECT source_id, label, mode, root_paths_json, enabled, general_entry_count, adult_only_entry_count, imported_at FROM personal_codex_sources WHERE source_id = ?`,
      )
      .get(sourceId) as SourceRow | undefined;
    if (!existing) return null;
    if (
      !allowAdult &&
      (sourceHasAdultEntriesInDb(handle.db, sourceId, existing) ||
        isSourceMarkedAdult(existing, parseRootPaths(existing.root_paths_json)))
    ) {
      return null; // Zero existence oracle: indistinguishable from non-existent sourceId
    }
    handle.db.transaction(() => {
      handle.db
        .prepare(`UPDATE personal_codex_sources SET enabled = ? WHERE source_id = ?`)
        .run(enabled ? 1 : 0, sourceId);
      setCodexSourceEnabledInPrefs(handle.db, sourceId, enabled);
    })();
    return mapSourceRow(
      { ...existing, enabled: enabled ? 1 : 0 },
      allowAdult ? undefined : { allowedProjectDir: options.allowedProjectDir },
    );
  } finally {
    handle.close();
  }
}

export function removeCodexSource(
  sourceId: string,
  options: PersonalCodexServiceOptions = {},
): { removed: boolean; removedEntries: number } {
  const handle = openVisualProfileDb(options.profileDir);
  const allowAdult = options.allowAdult === true;
  try {
    const existing = handle.db
      .prepare(
        `SELECT source_id, label, mode, root_paths_json, enabled, general_entry_count, adult_only_entry_count, imported_at FROM personal_codex_sources WHERE source_id = ?`,
      )
      .get(sourceId) as SourceRow | undefined;
    if (!existing) return { removed: false, removedEntries: 0 };
    if (
      !allowAdult &&
      (sourceHasAdultEntriesInDb(handle.db, sourceId, existing) ||
        isSourceMarkedAdult(existing, parseRootPaths(existing.root_paths_json)))
    ) {
      return { removed: false, removedEntries: 0 }; // Zero existence oracle: indistinguishable from non-existent sourceId
    }
    const countRow = handle.db
      .prepare(`SELECT COUNT(*) AS c FROM personal_codex_entries WHERE source_id = ?`)
      .get(sourceId) as { c: number };
    const info = handle.db.transaction(() => {
      const res = handle.db
        .prepare(`DELETE FROM personal_codex_sources WHERE source_id = ?`)
        .run(sourceId);
      setCodexSourceEnabledInPrefs(handle.db, sourceId, false);
      return res;
    })();
    return { removed: info.changes > 0, removedEntries: info.changes > 0 ? countRow.c : 0 };
  } finally {
    handle.close();
  }
}
