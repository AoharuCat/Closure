import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  detectConservativeRatingScope,
  foldPathForDenyOrKey,
  type DeepReadingDocCandidate,
  type DeepReadingDocSource,
} from '@closure/shared-contracts';
import { parseChapterMarkers } from '@closure/shared-contracts/server';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  hasAdultRestrictedTextContent,
  hasRestrictedFrontmatterFileSync,
  isRestrictedAdultRelativePath,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

export const INBOX_DIRECT_TEXT_EXTS = new Set(
  '.md .txt .markdown .json .srt .vtt .csv .tsv .html'.split(' '),
);
export const INBOX_BINARY_DERIVED_EXTS = new Set(['.pdf', '.docx', '.pptx', '.xlsx']);
const ALL_STRIPPABLE_INBOX_EXTS_RE =
  /\.(?:pdf|docx|pptx|xlsx|md|markdown|txt|json|srt|vtt|csv|tsv|html)$/i;
const SOURCE_SORT_RANK: Readonly<Record<DeepReadingDocSource, number>> = {
  project_material: 0,
  inbox: 1,
  mineru: 2,
  global_material: 3,
  research: 4,
  reference: 5,
};

export interface InboxScanDocRecord {
  readonly docId: string;
  readonly title: string;
  readonly relPath: string;
  readonly source: 'inbox';
  readonly hasMineruArtifact: false;
  readonly sourceByteHash: string;
  readonly updatedAtMs?: number;
  readonly rawText: string;
}

function safeRealpath(targetPath: string): string | undefined {
  try {
    // sync-fs-allow: sync-page-index-read
    return realpathSync.native(targetPath);
  } catch {
    return undefined;
  }
}

function isInsideRealRoot(realRoot: string, realTarget: string): boolean {
  const rootFold = foldPathForDenyOrKey(realRoot).replace(/\/+$/, '');
  const targetFold = foldPathForDenyOrKey(realTarget).replace(/\/+$/, '');
  return targetFold === rootFold || targetFold.startsWith(`${rootFold}/`);
}

export function safeFileMtimeMs(fullPath: string): number | undefined {
  try {
    // sync-fs-allow: sync-page-index-read
    const st = statSync(fullPath);
    return Number.isFinite(st.mtimeMs) ? Math.trunc(st.mtimeMs) : undefined;
  } catch {
    return undefined;
  }
}

export function isInboxFileAdultRestricted(
  allowAdult: boolean,
  projectRoot: string,
  projectRel: string,
  fullPath: string,
  rawText: string,
): boolean {
  if (allowAdult) return false;
  if (isRestrictedAdultRelativePath(projectRel)) return true;
  const realRoot = safeRealpath(projectRoot);
  const realFull = safeRealpath(fullPath);
  if (!realRoot || !realFull || !isInsideRealRoot(realRoot, realFull)) return true;
  const realRel = path.relative(realRoot, realFull).replace(/\\/g, '/');
  if (isRestrictedAdultRelativePath(realRel)) return true;
  if (hasRestrictedFrontmatterFileSync(realFull)) return true;
  if (hasAdultRestrictedTextContent(rawText)) return true;
  const sample = rawText.slice(0, 4000);
  return (
    detectConservativeRatingScope({
      name: path.basename(projectRel),
      filePath: projectRel,
      text: sample,
    }) === 'adult_only' ||
    detectConservativeRatingScope({
      name: path.basename(realRel),
      filePath: realRel,
      text: sample,
    }) === 'adult_only'
  );
}

/** Read-only scanner for `<project>/inbox/` direct text and derived `.md` outputs (Fail-Closed). */
export function scanInboxDocuments(input: {
  readonly projectRoot: string;
  readonly allowAdult: boolean;
  readonly walkFiles: (rootDir: string, maxFiles?: number, boundaryRoot?: string) => string[];
  readonly sha256Hex: (bytes: Uint8Array | string) => string;
}): InboxScanDocRecord[] {
  const { projectRoot, allowAdult, walkFiles, sha256Hex } = input;
  const inboxDir = path.join(projectRoot, 'inbox');
  // sync-fs-allow: sync-page-index-read
  if (!existsSync(inboxDir)) return [];

  const results = new Map<string, InboxScanDocRecord>();
  const seenKeysLower = new Set<string>();
  const binarySiblingByStem = new Map<string, string>();

  const allDirectFiles = walkFiles(inboxDir, 200, projectRoot).filter((full) => {
    const rel = path.relative(inboxDir, full).replace(/\\/g, '/');
    return !rel.startsWith('.derived/') && !rel.startsWith('.');
  });

  for (const full of allDirectFiles) {
    const ext = path.extname(full).toLowerCase();
    if (!INBOX_BINARY_DERIVED_EXTS.has(ext)) continue;
    const relFromInbox = path.relative(inboxDir, full).replace(/\\/g, '/');
    const stemKey = relFromInbox.slice(0, relFromInbox.length - ext.length).toLowerCase();
    binarySiblingByStem.set(stemKey, relFromInbox);
  }

  // Pass 1: Prefer `inbox/.derived/**/*.md`
  const derivedDir = path.join(inboxDir, '.derived');
  // sync-fs-allow: sync-page-index-read
  if (existsSync(derivedDir)) {
    for (const full of walkFiles(derivedDir, 200, projectRoot)) {
      if (!full.toLowerCase().endsWith('.md')) continue;
      try {
        assertWithinProject(projectRoot, full);
        const relFromInbox = path.relative(inboxDir, full).replace(/\\/g, '/');
        const projectRel = `inbox/${relFromInbox}`;
        const baseKey = relFromInbox.replace(/^\.derived\//, '').replace(/\.md$/i, '');
        const binarySibling = binarySiblingByStem.get(baseKey.toLowerCase());
        if (!allowAdult && binarySibling && isRestrictedAdultRelativePath(`inbox/${binarySibling}`))
          continue;
        // sync-fs-allow: sync-page-index-read
        const rawBytes = readFileSync(full);
        const rawText = rawBytes.toString('utf8');
        if (isInboxFileAdultRestricted(allowAdult, projectRoot, projectRel, full, rawText))
          continue;
        const docId = `inbox:${baseKey}`;
        const keyLower = docId.toLowerCase();
        if (seenKeysLower.has(keyLower)) continue;
        seenKeysLower.add(keyLower);
        results.set(docId, {
          docId,
          title: binarySibling ? path.basename(binarySibling) : path.basename(relFromInbox),
          relPath: projectRel,
          source: 'inbox',
          hasMineruArtifact: false,
          sourceByteHash: `sha256:${sha256Hex(rawBytes)}`,
          updatedAtMs: safeFileMtimeMs(full),
          rawText,
        });
      } catch {
        /* Skip unreadable derived inbox file */
      }
    }
  }

  // Pass 2: Direct files in `inbox/`, processing `.md` before other text formats so
  // sibling derived `<stem>.md` for binary uploads claims `inbox:<stem>` cleanly.
  const sortedDirect = [...allDirectFiles].sort((a, b) => {
    const aMd = a.toLowerCase().endsWith('.md') ? 0 : 1;
    const bMd = b.toLowerCase().endsWith('.md') ? 0 : 1;
    return aMd - bMd || a.localeCompare(b);
  });

  for (const full of sortedDirect) {
    const ext = path.extname(full).toLowerCase();
    if (!INBOX_DIRECT_TEXT_EXTS.has(ext)) continue;
    try {
      assertWithinProject(projectRoot, full);
      const relFromInbox = path.relative(inboxDir, full).replace(/\\/g, '/');
      const projectRel = `inbox/${relFromInbox}`;
      const baseKey = relFromInbox.slice(0, relFromInbox.length - ext.length);
      const binarySibling = binarySiblingByStem.get(baseKey.toLowerCase());
      if (!allowAdult && binarySibling && isRestrictedAdultRelativePath(`inbox/${binarySibling}`))
        continue;
      const primaryId = `inbox:${baseKey}`;
      const primaryTaken = seenKeysLower.has(primaryId.toLowerCase());
      const docId = primaryTaken ? (ext === '.md' ? null : `inbox:${relFromInbox}`) : primaryId;
      if (!docId || seenKeysLower.has(docId.toLowerCase())) continue;
      // sync-fs-allow: sync-page-index-read
      const rawBytes = readFileSync(full);
      const rawText = rawBytes.toString('utf8');
      if (isInboxFileAdultRestricted(allowAdult, projectRoot, projectRel, full, rawText)) continue;
      seenKeysLower.add(docId.toLowerCase());
      results.set(docId, {
        docId,
        title:
          ext === '.md' && binarySibling
            ? path.basename(binarySibling)
            : path.basename(relFromInbox),
        relPath: projectRel,
        source: 'inbox',
        hasMineruArtifact: false,
        sourceByteHash: `sha256:${sha256Hex(rawBytes)}`,
        updatedAtMs: safeFileMtimeMs(full),
        rawText,
      });
    } catch {
      /* Skip unreadable inbox file */
    }
  }

  return [...results.values()];
}

/**
 * Matches inbox-oriented queries like `"inbox/report.pdf"`, `"inbox/sub/notes.md"`,
 * `"inbox:report"`, `"report.pdf"`, or `"notes.txt"` against indexed inbox documents.
 * Basename fallback is restricted strictly to bare filename queries (never subpaths).
 */
export function matchInboxDocumentQuery<
  T extends { readonly docId: string; readonly relPath: string; readonly title: string },
>(docs: readonly T[], rawQuery: string): T | undefined {
  const cleaned = rawQuery.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned) return undefined;
  const low = cleaned.toLowerCase();

  const exactInbox = docs.find(
    (d) =>
      d.docId.toLowerCase() === low ||
      d.relPath.toLowerCase() === low ||
      d.title.toLowerCase() === low,
  );
  if (exactInbox) return exactInbox;

  const withoutPrefix = cleaned.replace(/^(?:inbox\/|inbox:)/i, '');
  const strippedStem = withoutPrefix.replace(ALL_STRIPPABLE_INBOX_EXTS_RE, '');
  const targetDocIdLow = `inbox:${strippedStem}`.toLowerCase();
  const byStem = docs.find((d) => d.docId.toLowerCase() === targetDocIdLow);
  if (byStem) return byStem;

  const byRelInInbox = docs.find(
    (d) =>
      d.docId.startsWith('inbox:') &&
      d.docId.slice('inbox:'.length).toLowerCase() === withoutPrefix.toLowerCase(),
  );
  if (byRelInInbox) return byRelInInbox;

  // Only allow basename fallback when caller passed a bare filename (no subpath slash).
  if (withoutPrefix.includes('/')) return undefined;
  const baseStemLow = path.posix.basename(strippedStem).toLowerCase();
  return docs.find(
    (d) =>
      d.docId.startsWith('inbox:') &&
      path.posix.basename(d.docId.slice('inbox:'.length)).toLowerCase() === baseStemLow,
  );
}

/**
 * Directly checks whether a document reference points to an adult-restricted disk file under
 * `inbox/`, `materials/.derived/`, `research/`, or `references/` — independent of book profile
 * clamping so `public_serialized` prechecks never suffer false negatives.
 */
export function isDirectDiskDocRefAdultRestricted(projectRoot: string, docRef: string): boolean {
  const cleaned = docRef.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned) return false;
  if (isRestrictedAdultRelativePath(cleaned)) return true;

  const root = path.resolve(projectRoot);
  const scanSpecs: ReadonlyArray<{
    readonly dir: string;
    readonly relPrefix: string;
    readonly idPrefix: string;
    readonly stripDerived: boolean;
  }> = [
    {
      dir: path.join(root, 'inbox', '.derived'),
      relPrefix: 'inbox/.derived/',
      idPrefix: 'inbox:',
      stripDerived: true,
    },
    { dir: path.join(root, 'inbox'), relPrefix: 'inbox/', idPrefix: 'inbox:', stripDerived: false },
    {
      dir: path.join(root, 'materials', '.derived'),
      relPrefix: 'materials/.derived/',
      idPrefix: 'mat:',
      stripDerived: true,
    },
    {
      dir: path.join(root, 'research'),
      relPrefix: 'research/',
      idPrefix: 'research:',
      stripDerived: false,
    },
    {
      dir: path.join(root, 'references'),
      relPrefix: 'references/',
      idPrefix: 'ref:',
      stripDerived: false,
    },
  ];

  const entries: Array<{
    readonly docId: string;
    readonly relPath: string;
    readonly title: string;
    readonly full: string;
  }> = [];

  for (const spec of scanSpecs) {
    // sync-fs-allow: sync-page-index-read
    if (!existsSync(spec.dir)) continue;
    for (const full of walkFilesRecursive(spec.dir, 200, root)) {
      const ext = path.extname(full).toLowerCase();
      if (!INBOX_DIRECT_TEXT_EXTS.has(ext)) continue;
      const rel = path.relative(spec.dir, full).replace(/\\/g, '/');
      if (!spec.stripDerived && (rel.startsWith('.derived/') || rel.startsWith('.'))) continue;
      const stem = rel.slice(0, rel.length - ext.length);
      entries.push({
        docId: `${spec.idPrefix}${stem}`,
        relPath: `${spec.relPrefix}${rel}`,
        title: path.basename(rel),
        full,
      });
    }
  }

  const matched = matchInboxDocumentQuery(entries, cleaned);
  if (!matched) return false;
  try {
    assertWithinProject(root, matched.full);
    // sync-fs-allow: sync-page-index-read
    const rawText = readFileSync(matched.full, 'utf8');
    return isInboxFileAdultRestricted(false, root, matched.relPath, matched.full, rawText);
  } catch {
    return true;
  }
}

export function sortDeepReadingCandidates(
  candidates: readonly DeepReadingDocCandidate[],
): DeepReadingDocCandidate[] {
  return [...candidates].sort((a, b) => {
    const rankDiff = SOURCE_SORT_RANK[a.source] - SOURCE_SORT_RANK[b.source];
    if (rankDiff !== 0) return rankDiff;
    const timeDiff = (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0);
    if (timeDiff !== 0) return timeDiff;
    return a.title.localeCompare(b.title) || a.docId.localeCompare(b.docId);
  });
}

const PSEUDO_PAGE_TARGET_CHARS = 1600;

export interface ScannedPageEntry {
  readonly physicalPage: number;
  readonly printedPage: string;
  readonly heading?: string;
  readonly text: string;
  readonly assetTokens: readonly string[];
}

export function paginatePlainMarkdown(markdown: string): ScannedPageEntry[] {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const markers = parseChapterMarkers(normalized);
  const lines = normalized.split('\n');
  const pages: ScannedPageEntry[] = [];

  if (normalized.includes('\f') || /<!--\s*page[:\s]/i.test(normalized)) {
    const rawPages = normalized.split(/\f|<!--\s*page[:\s][^-]*-->/i);
    rawPages.forEach((chunk, idx) => {
      const text = chunk.trim();
      if (!text && rawPages.length > 1) return;
      const headingMatch = /^#{1,3}\s+(.+)$/m.exec(text);
      const printedMatch = /\[印刷\s*p\.?\s*([^\]\s]+)\]/i.exec(text);
      pages.push({
        physicalPage: pages.length + 1,
        printedPage: printedMatch?.[1] ?? String(idx + 1),
        ...(headingMatch?.[1] ? { heading: headingMatch[1].trim() } : {}),
        text,
        assetTokens: [],
      });
    });
    if (pages.length > 0) return pages;
  }

  let buffer: string[] = [];
  let bufferChars = 0;
  let currentHeading: string | undefined;
  const flush = () => {
    const text = buffer.join('\n').trim();
    if (!text) return;
    const physicalPage = pages.length + 1;
    pages.push({
      physicalPage,
      printedPage: String(physicalPage),
      ...(currentHeading ? { heading: currentHeading } : {}),
      text,
      assetTokens: [],
    });
    buffer = [];
    bufferChars = 0;
  };

  for (const line of lines) {
    if (/^<!--\s*mat-chapter\b/.test(line)) {
      const titleMatch = /title="([^"]+)"/.exec(line);
      if (bufferChars >= 200) flush();
      if (titleMatch?.[1]) currentHeading = titleMatch[1];
      continue;
    }
    const mdHeading = /^(#{1,3})\s+(.+)$/.exec(line.trim());
    if (mdHeading?.[2]) {
      if (bufferChars >= 400 && mdHeading[1]!.length <= 2) flush();
      currentHeading = mdHeading[2].trim();
    }
    buffer.push(line);
    bufferChars += line.length + 1;
    if (bufferChars >= PSEUDO_PAGE_TARGET_CHARS && line.trim() === '') flush();
  }
  flush();

  if (pages.length === 0) {
    const fallbackTitle = markers[0]?.title;
    pages.push({
      physicalPage: 1,
      printedPage: '1',
      ...(fallbackTitle ? { heading: fallbackTitle } : {}),
      text: normalized.trim(),
      assetTokens: [],
    });
  }
  return pages;
}

export function walkFilesRecursive(
  rootDir: string,
  maxFiles = 200,
  boundaryRoot?: string,
): string[] {
  const out: string[] = [];
  // sync-fs-allow: sync-page-index-read
  if (!existsSync(rootDir)) return out;
  const resolvedRoot = path.resolve(rootDir);
  const realBoundary = safeRealpath(path.resolve(boundaryRoot ?? resolvedRoot));
  const realStart = safeRealpath(resolvedRoot);
  if (!realBoundary || !realStart || !isInsideRealRoot(realBoundary, realStart)) return out;

  const visitedDirs = new Set<string>([foldPathForDenyOrKey(realStart)]);
  const stack = [resolvedRoot];
  while (stack.length > 0 && out.length < maxFiles) {
    const current = stack.pop()!;
    let names: string[] = [];
    try {
      // sync-fs-allow: sync-page-index-read
      names = readdirSync(current);
    } catch {
      continue;
    }
    const isRootLevel = current === resolvedRoot;
    for (const name of names) {
      if (name.startsWith('.') && !(isRootLevel && name === '.derived')) continue;
      const full = path.join(current, name);
      try {
        // sync-fs-allow: sync-page-index-read
        const lst = lstatSync(full);
        const realFull = safeRealpath(full);
        if (!realFull || !isInsideRealRoot(realBoundary, realFull)) continue;
        // sync-fs-allow: sync-page-index-read
        const st = lst.isSymbolicLink() ? statSync(realFull) : lst;
        if (st.isDirectory()) {
          const dirKey = foldPathForDenyOrKey(realFull);
          if (visitedDirs.has(dirKey)) continue;
          visitedDirs.add(dirKey);
          stack.push(full);
        } else if (st.isFile()) {
          out.push(full);
        }
      } catch {
        /* Ignore broken symlinks or transient fs errors. */
      }
    }
  }
  return out;
}
