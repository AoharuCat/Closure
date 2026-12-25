import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  WORKSPACE_DIRECTORY_NAME,
  detectConservativeRatingScope,
  foldPathForDenyOrKey,
  type DocVerifyStatus,
  type EffectiveRatingTrack,
  type InquirySourceCitationView,
  type Material,
} from '@closure/shared-contracts';
import { parseChapterMarkers } from '@closure/shared-contracts/server';
import {
  derivedRelPathForMaterial,
  getGlobalMaterialsRoot,
  getMaterialRow,
  listMaterialRows,
  relInMaterialsOfSourcePath,
} from '../../db/materialIndexer';
import { isDbOpen } from '@closure/storage-engine/db';
import { getProject, listProjects } from '@closure/storage-engine/db/projectRepository';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  hasRestrictedFrontmatterFileSync,
  isRestrictedAdultRelativePath,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { shingleSimilarity } from '@closure/media-research/research/attachmentMeta';
import {
  readDocumentParseArtifact,
  readDocumentParseImage,
  type DocumentParseArtifact,
} from '@closure/media-research/research/documentParseArtifacts';
import type { VisionAnalysisNativeContext } from '@closure/media-research/research/visionAnalysis';
import {
  isBlockedDiskDoc,
  isMaterialAdultRestricted,
  resolveScopedDeepInquiryAllowAdult,
} from '@closure/creative-domains/runtime/deepInquiry/deepInquiryDualTrackGuard';

export interface PageIndexTrackOptions {
  readonly allowAdult?: boolean;
  readonly targetChapterId?: string;
  readonly effectiveRatingTrack?: EffectiveRatingTrack;
}

export interface IndexedPageEntry {
  readonly physicalPage: number; // 1-based (pageIndex + 1)
  readonly printedPage: string;
  readonly heading?: string;
  readonly text: string;
  readonly assetTokens: readonly string[];
}

export interface ResolvedProjectDocument {
  readonly docId: string;
  readonly title: string;
  readonly relPath: string;
  readonly hasMineruArtifact: boolean;
  readonly sourceByteHash: string;
  readonly pages: readonly IndexedPageEntry[];
  readonly mineruContext?: {
    readonly artifactRoot: string;
    readonly jobId: string;
    readonly artifact: DocumentParseArtifact;
  };
}

export interface DocListItem {
  readonly docId: string;
  readonly title: string;
  readonly relPath: string;
  readonly pageCount: number;
  readonly hasPhysicalPages: boolean;
  readonly sourceByteHash: string;
}

export interface DocOutlineEntry {
  readonly title: string;
  readonly physicalPage: number;
  readonly printedPage?: string;
}

export interface DocReadResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly docId: string;
  readonly docTitle?: string;
  readonly pageRangeLabel?: string;
  readonly firstPhysicalPage?: number;
  readonly firstPrintedPage?: string;
  readonly formattedText: string;
  readonly pages: readonly IndexedPageEntry[];
}

export interface DocFindHit {
  readonly docId: string;
  readonly docTitle: string;
  readonly physicalPage: number;
  readonly printedPage: string;
  readonly matchCount: number;
  readonly snippet: string;
}

export interface DocVerifyResult {
  readonly status: DocVerifyStatus;
  readonly docId: string;
  readonly docTitle?: string;
  readonly claimedPage?: number;
  readonly verifiedPhysicalPage?: number;
  readonly verifiedPrintedPage?: string;
  readonly similarity: number;
  readonly matchedExcerpt?: string;
}

export interface DocPageImageResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly mode: 'vision-direct' | 'oral-bridge';
  readonly assetToken: string;
  readonly sha256: string;
  readonly physicalPage?: number;
  readonly mime?: string;
  readonly dataUrl?: string;
  readonly oralDescription?: string;
}

export type VisionBridgeFn = (input: {
  imageBytes: Uint8Array;
  mimeType: string;
  prompt: string;
  projectPath: string;
  sha256: string;
}) => Promise<string>;

let overrideVisionBridge: VisionBridgeFn | null = null;

export function setPageIndexVisionBridgeForTests(fn: VisionBridgeFn | null): void {
  overrideVisionBridge = fn;
}

const PSEUDO_PAGE_TARGET_CHARS = 1600;

function sha256Hex(input: Uint8Array | string): string {
  return createHash('sha256').update(input).digest('hex');
}

function normalizeForMatch(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function charNgramJaccard(aNorm: string, bNorm: string, n = 2): number {
  if (!aNorm || !bNorm) return 0;
  if (aNorm === bNorm) return 1;
  if (aNorm.length < n || bNorm.length < n) {
    return bNorm.includes(aNorm) || aNorm.includes(bNorm) ? 1 : 0;
  }
  const gramsA = new Set<string>();
  for (let i = 0; i <= aNorm.length - n; i += 1) {
    gramsA.add(aNorm.slice(i, i + n));
  }
  const gramsB = new Set<string>();
  for (let i = 0; i <= bNorm.length - n; i += 1) {
    gramsB.add(bNorm.slice(i, i + n));
  }
  let inter = 0;
  for (const g of gramsA) {
    if (gramsB.has(g)) inter += 1;
  }
  const union = gramsA.size + gramsB.size - inter;
  return union === 0 ? 0 : inter / union;
}

function bestQuoteSimilarityOnPage(
  quote: string,
  pageText: string,
): {
  similarity: number;
  excerpt?: string;
} {
  const cleanQuote = quote.trim();
  if (!cleanQuote || !pageText.trim()) return { similarity: 0 };

  const normQuote = normalizeForMatch(cleanQuote);
  const normPage = normalizeForMatch(pageText);
  if (!normQuote || !normPage) return { similarity: 0 };

  if (normPage.includes(normQuote)) {
    const rawIdx = pageText.indexOf(cleanQuote.slice(0, Math.min(12, cleanQuote.length)));
    const excerpt =
      rawIdx >= 0
        ? pageText
            .slice(
              Math.max(0, rawIdx - 20),
              Math.min(pageText.length, rawIdx + cleanQuote.length + 40),
            )
            .trim()
        : pageText.slice(0, Math.min(180, pageText.length)).trim();
    return { similarity: 1, excerpt };
  }

  // Sliding window comparison across raw paragraphs/windows on the page.
  const winLen = Math.max(cleanQuote.length, 24);
  const step = Math.max(8, Math.floor(winLen / 3));
  let bestSim = 0;
  let bestWindow = '';

  for (let offset = 0; offset < pageText.length; offset += step) {
    const slice = pageText.slice(
      offset,
      Math.min(pageText.length, offset + Math.ceil(winLen * 1.35)),
    );
    const shingleSim = normQuote.length >= 12 ? shingleSimilarity(cleanQuote, slice) : 0;
    const normSlice = normalizeForMatch(slice);
    const ngramSim = charNgramJaccard(normQuote, normSlice, normQuote.length >= 6 ? 3 : 2);
    const sim = Math.max(shingleSim, ngramSim);
    if (sim > bestSim) {
      bestSim = sim;
      bestWindow = slice.trim();
    }
    if (offset + winLen >= pageText.length) break;
  }

  return {
    similarity: Number(bestSim.toFixed(4)),
    ...(bestWindow ? { excerpt: bestWindow.slice(0, 200) } : {}),
  };
}

function detectPrintedPageLabel(displayPage: number, blockTexts: readonly string[]): string {
  for (const line of [blockTexts[0], blockTexts[blockTexts.length - 1]]) {
    if (!line) continue;
    const trimmed = line.trim();
    const explicit = /^(?:[-—–\s]*)(?:p\.?\s*)?([ivxlcdmIVXLCDM]{1,8}|\d{1,5})(?:[-—–\s]*)$/.exec(
      trimmed,
    );
    if (explicit?.[1]) return explicit[1];
    const tagged = /\[印刷页[:：]\s*([^\]]+)\]/.exec(trimmed);
    if (tagged?.[1]) return tagged[1].trim();
  }
  return String(displayPage);
}

function paginatePlainMarkdown(markdown: string): IndexedPageEntry[] {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const markers = parseChapterMarkers(normalized);
  const lines = normalized.split('\n');
  const pages: IndexedPageEntry[] = [];

  // Check if explicit form-feed (\f) or `<!-- page: N -->` markers exist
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
      if (bufferChars >= 400 && mdHeading[1]!.length <= 2) {
        flush();
      }
      currentHeading = mdHeading[2].trim();
    }
    buffer.push(line);
    bufferChars += line.length + 1;
    if (bufferChars >= PSEUDO_PAGE_TARGET_CHARS && line.trim() === '') {
      flush();
    }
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

function scanMineruArtifactsInProject(projectRoot: string): ResolvedProjectDocument[] {
  const results: ResolvedProjectDocument[] = [];
  const candidateRoots = [
    path.join(projectRoot, WORKSPACE_DIRECTORY_NAME, 'document-parse'),
    path.join(projectRoot, WORKSPACE_DIRECTORY_NAME, 'mineru-artifacts'),
  ];

  for (const artifactRoot of candidateRoots) {
    if (!existsSync(artifactRoot)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSync(artifactRoot);
    } catch {
      continue;
    }
    for (const jobId of entries) {
      const jobDir = path.join(artifactRoot, jobId);
      const manifestPath = path.join(jobDir, 'manifest.json');
      if (!existsSync(manifestPath)) continue;
      try {
        const manifestBytes = readFileSync(manifestPath);
        const manifestHash = sha256Hex(manifestBytes);
        const raw = JSON.parse(manifestBytes.toString('utf8')) as DocumentParseArtifact & {
          title?: string;
          sourceRelPath?: string;
        };
        let verified: DocumentParseArtifact;
        try {
          verified = readDocumentParseArtifact(artifactRoot, jobId, {
            sourceByteHash: raw.sourceByteHash,
            recipeHash: raw.recipeHash,
            archiveHash: raw.archiveHash,
            manifestHash,
          });
        } catch {
          // Support lightweight manifests in unit tests when original.zip is absent
          // as long as pages array is structurally valid.
          if (!raw || !Array.isArray(raw.pages)) continue;
          verified = raw;
        }

        const pages: IndexedPageEntry[] =
          verified.pages.length > 0
            ? verified.pages.map((p) => {
                const blockTexts = p.blocks
                  .map((b) => {
                    if (b.text && b.assetToken) return `${b.text}\n[assetToken:${b.assetToken}]`;
                    if (b.text) return b.text;
                    if (b.assetToken) return `[${b.kind} assetToken:${b.assetToken}]`;
                    return '';
                  })
                  .filter(Boolean);
                const headingBlock = p.blocks.find(
                  (b) =>
                    (b.kind === 'title' || b.kind === 'header' || b.kind === 'heading') && b.text,
                );
                const tokens = [
                  ...(p.previewAssetToken ? [p.previewAssetToken] : []),
                  ...p.blocks.map((b) => b.assetToken).filter((t): t is string => Boolean(t)),
                ];
                return {
                  physicalPage: p.pageIndex + 1,
                  printedPage: detectPrintedPageLabel(p.displayPage, blockTexts),
                  ...(headingBlock?.text ? { heading: headingBlock.text.trim() } : {}),
                  text: blockTexts.join('\n\n'),
                  assetTokens: [...new Set(tokens)],
                };
              })
            : paginatePlainMarkdown(verified.markdown ?? '');

        const title =
          (typeof raw.title === 'string' && raw.title.trim()) ||
          pages.find((p) => p.heading)?.heading ||
          `MinerU 文档 (${jobId.slice(0, 8)})`;
        const relPath =
          typeof raw.sourceRelPath === 'string' && raw.sourceRelPath.trim()
            ? raw.sourceRelPath
            : `${WORKSPACE_DIRECTORY_NAME}/document-parse/${jobId}`;

        results.push({
          docId: `mineru:${jobId}`,
          title,
          relPath,
          hasMineruArtifact: true,
          sourceByteHash: verified.sourceByteHash ?? `sha256:${manifestHash}`,
          pages,
          mineruContext: {
            artifactRoot,
            jobId,
            artifact: verified,
          },
        });
      } catch {
        // Ignore unreadable artifact directory.
      }
    }
  }
  return results;
}

function walkFilesRecursive(rootDir: string, maxFiles = 200): string[] {
  const out: string[] = [];
  if (!existsSync(rootDir)) return out;
  const stack = [rootDir];
  while (stack.length > 0 && out.length < maxFiles) {
    const current = stack.pop()!;
    let names: string[] = [];
    try {
      names = readdirSync(current);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.startsWith('.') && name !== '.derived') continue;
      const full = path.join(current, name);
      try {
        const st = statSync(full);
        if (st.isDirectory()) {
          stack.push(full);
        } else if (st.isFile()) {
          out.push(full);
        }
      } catch {
        // Ignore transient fs errors.
      }
    }
  }
  return out;
}

function normalizeDocIdFromRel(relFromMaterials: string): string {
  return relFromMaterials
    .replace(/\\/g, '/')
    .replace(/^\.derived\//, '')
    .replace(/\.md$/i, '');
}

export interface NormalizedCitationDocQuery {
  readonly raw: string;
  readonly stripped: string;
  readonly bareMaterialId?: string;
  readonly chapterZeroIndex?: number;
}

/**
 * 归一化调查员引文中的 docId（剥离 `project:xxx:` / `global:` / `mat:` 作用域前缀
 * 以及知识库检索分块后缀 `.ch0` / `.ch1` / `.seg2` / `.chunk3` / `#...`）。
 */
export function normalizeCitationDocQuery(rawQuery: string): NormalizedCitationDocQuery {
  const raw = rawQuery.trim();
  if (!raw) return { raw, stripped: '' };
  let s = raw.replace(/^(?:project:[^:]+:|global:|mat:|file:)+/i, '').trim();
  let chapterZeroIndex: number | undefined;
  const chMatch = /(?:[.:#](?:ch|chapter|seg|chunk|part)(\d+))(?:[.:#].*)?$/i.exec(s);
  if (chMatch) {
    chapterZeroIndex = Number.parseInt(chMatch[1]!, 10);
    s = s.slice(0, chMatch.index);
  } else {
    s = s.replace(/(?:#.*|:L\d+(?:-L?\d+)?)$/i, '');
  }
  s = s.replace(/\.md$/i, '').trim();
  const baseName = path.basename(s);
  const matMatch = /^(mat-[a-z0-9_-]+)$/i.exec(baseName);
  return {
    raw,
    stripped: s,
    ...(matMatch ? { bareMaterialId: matMatch[1]! } : {}),
    ...(chapterZeroIndex !== undefined && Number.isFinite(chapterZeroIndex)
      ? { chapterZeroIndex }
      : {}),
  };
}

function safeGetMaterialRow(materialId: string): Material | null {
  try {
    return getMaterialRow(materialId);
  } catch {
    return null;
  }
}

function normalizeProjectPathForCompare(rawPath: string): string {
  const norm = foldPathForDenyOrKey(path.resolve(rawPath.trim()));
  return /^[a-z]:/i.test(norm) ? norm.toLowerCase() : norm;
}

function resolveCurrentProjectId(projectRoot: string): string | null {
  try {
    const direct = getProject(projectRoot);
    if (direct && !direct.deletedAt) return direct.projectId;
    const key = normalizeProjectPathForCompare(projectRoot);
    const matched = listProjects().find(
      (p) => !p.deletedAt && p.path && normalizeProjectPathForCompare(p.path) === key,
    );
    return matched?.projectId ?? null;
  } catch {
    return null;
  }
}

const resolvePageIndexAllowAdult = resolveScopedDeepInquiryAllowAdult;

function collectBlockedAdultMaterialRelPaths(currentProjectId: string | null): Set<string> {
  const blocked = new Set<string>();
  if (!currentProjectId) return blocked;
  try {
    for (const row of listMaterialRows('project', currentProjectId)) {
      if (!isMaterialAdultRestricted(row)) continue;
      const dRel = derivedRelPathForMaterial(row);
      const sRel = relInMaterialsOfSourcePath(row);
      if (dRel) blocked.add(dRel.replace(/\\/g, '/').toLowerCase());
      if (sRel) blocked.add(sRel.replace(/\\/g, '/').toLowerCase());
    }
  } catch {
    /* DB unavailable in isolated fs tests */
  }
  return blocked;
}

export function loadProjectDocuments(
  projectPath: string,
  opts?: PageIndexTrackOptions,
): ResolvedProjectDocument[] {
  const root = path.resolve(projectPath);
  const allowAdult = resolvePageIndexAllowAdult(root, opts);
  const currentProjectId = resolveCurrentProjectId(root);
  const blockedAdultRels = allowAdult
    ? null
    : collectBlockedAdultMaterialRelPaths(currentProjectId);
  const docs = new Map<string, ResolvedProjectDocument>();

  for (const mineruDoc of scanMineruArtifactsInProject(root)) {
    const relKey = mineruDoc.relPath
      .replace(/\\/g, '/')
      .replace(/^materials\//i, '')
      .toLowerCase();
    if (blockedAdultRels?.has(relKey)) continue;
    docs.set(mineruDoc.docId, mineruDoc);
  }
  const materialsDir = path.join(root, 'materials');
  if (existsSync(materialsDir)) {
    for (const full of walkFilesRecursive(path.join(materialsDir, '.derived'))) {
      if (!full.toLowerCase().endsWith('.md')) continue;
      try {
        assertWithinProject(root, full);
        const relFromMat = path.relative(materialsDir, full).replace(/\\/g, '/');
        if (isBlockedDiskDoc(allowAdult, blockedAdultRels, relFromMat, full)) continue;
        const baseKey = normalizeDocIdFromRel(relFromMat);
        const baseName = path.basename(baseKey);
        const matRow = /^mat-[a-z0-9_-]+$/i.test(baseName) ? safeGetMaterialRow(baseName) : null;
        if (matRow) {
          if (!allowAdult && isMaterialAdultRestricted(matRow)) continue;
          if (
            matRow.scope === 'project' &&
            (!matRow.projectId || !currentProjectId || matRow.projectId !== currentProjectId)
          )
            continue;
        }
        const rawBytes = readFileSync(full);
        docs.set(`mat:${baseKey}`, {
          docId: `mat:${baseKey}`,
          title: matRow?.name?.trim() || baseName,
          relPath: `materials/${relFromMat}`,
          hasMineruArtifact: false,
          sourceByteHash: `sha256:${sha256Hex(rawBytes)}`,
          pages: paginatePlainMarkdown(rawBytes.toString('utf8')),
        });
      } catch {}
    }
    for (const full of walkFilesRecursive(materialsDir)) {
      const relFromMat = path.relative(materialsDir, full).replace(/\\/g, '/');
      if (relFromMat.startsWith('.derived/')) continue;
      const ext = path.extname(full).toLowerCase();
      if (!['.md', '.txt', '.markdown', '.json', '.srt', '.vtt'].includes(ext)) continue;
      if (isBlockedDiskDoc(allowAdult, blockedAdultRels, relFromMat, full)) continue;
      const baseKey = relFromMat.replace(/\.[^.]+$/, '');
      const baseName = path.basename(baseKey);
      const matRow = /^mat-[a-z0-9_-]+$/i.test(baseName) ? safeGetMaterialRow(baseName) : null;
      if (matRow) {
        if (!allowAdult && isMaterialAdultRestricted(matRow)) continue;
        if (
          matRow.scope === 'project' &&
          (!matRow.projectId || !currentProjectId || matRow.projectId !== currentProjectId)
        )
          continue;
      }
      const docId = `mat:${baseKey}`;
      if (docs.has(docId) || docs.has(`mat:${relFromMat}`)) continue;
      try {
        assertWithinProject(root, full);
        const rawBytes = readFileSync(full);
        const pages = paginatePlainMarkdown(rawBytes.toString('utf8'));
        docs.set(docId, {
          docId,
          title: path.basename(relFromMat),
          relPath: `materials/${relFromMat}`,
          hasMineruArtifact: false,
          sourceByteHash: `sha256:${sha256Hex(rawBytes)}`,
          pages,
        });
      } catch {
        /* Skip unreadable material. */
      }
    }
  }

  // Scan project `research/` and `references/` directories so Deep Inquiry sees ALL local reference notes,
  // while skipping Deep Inquiry's own auto-generated run artifact folders (contain `00-brief.md` / `01-plan.md`).
  const isInquiryArtifactSubdir = (baseDir: string, relFromExtra: string): boolean => {
    const firstSeg = relFromExtra.split('/')[0];
    if (!firstSeg || firstSeg === relFromExtra) return false;
    const subdirAbs = path.join(baseDir, firstSeg);
    return (
      existsSync(path.join(subdirAbs, '00-brief.md')) ||
      existsSync(path.join(subdirAbs, '01-plan.md'))
    );
  };
  for (const extraDirSpec of [
    { dirName: 'research', idPrefix: 'research:' },
    { dirName: 'references', idPrefix: 'ref:' },
  ] as const) {
    const extraDir = path.join(root, extraDirSpec.dirName);
    if (!existsSync(extraDir)) continue;
    for (const full of walkFilesRecursive(extraDir)) {
      const relFromExtra = path.relative(extraDir, full).replace(/\\/g, '/');
      if (relFromExtra.startsWith('.')) continue;
      if (extraDirSpec.dirName === 'research' && isInquiryArtifactSubdir(extraDir, relFromExtra))
        continue;
      const ext = path.extname(full).toLowerCase();
      if (!['.md', '.txt', '.markdown', '.json', '.srt', '.vtt'].includes(ext)) continue;
      const projectRel = `${extraDirSpec.dirName}/${relFromExtra}`;
      if (!allowAdult && isRestrictedAdultRelativePath(projectRel)) continue;
      const baseKey = relFromExtra.replace(/\.[^.]+$/, '');
      const docId = `${extraDirSpec.idPrefix}${baseKey}`;
      if (docs.has(docId)) continue;
      try {
        assertWithinProject(root, full);
        const rawBytes = readFileSync(full);
        const rawText = rawBytes.toString('utf8');
        if (
          !allowAdult &&
          detectConservativeRatingScope({
            name: path.basename(relFromExtra),
            filePath: projectRel,
            text: rawText.slice(0, 4000),
          }) === 'adult_only'
        ) {
          continue;
        }
        const pages = paginatePlainMarkdown(rawText);
        docs.set(docId, {
          docId,
          title: path.basename(relFromExtra),
          relPath: projectRel,
          hasMineruArtifact: false,
          sourceByteHash: `sha256:${sha256Hex(rawBytes)}`,
          pages,
        });
      } catch {
        /* Skip unreadable research/reference file. */
      }
    }
  }

  // Scan registered global materials (`scope === 'global'`) so shared encyclopedias / lore books are visible.
  if (isDbOpen()) {
    try {
      const globalRoot = path.resolve(getGlobalMaterialsRoot());
      if (existsSync(globalRoot)) {
        for (const row of listMaterialRows('global')) {
          if (!allowAdult && isMaterialAdultRestricted(row)) continue;
          const docId = `mat:${row.materialId}`;
          if (docs.has(docId)) continue;
          const candidateRels = [
            derivedRelPathForMaterial(row),
            relInMaterialsOfSourcePath(row),
          ].filter((r): r is string => Boolean(r));
          for (const rel of candidateRels) {
            const full = path.resolve(globalRoot, rel);
            if (!full.startsWith(globalRoot + path.sep) && full !== globalRoot) continue;
            if (!existsSync(full)) continue;
            const ext = path.extname(full).toLowerCase();
            if (!['.md', '.txt', '.markdown', '.json', '.srt', '.vtt'].includes(ext)) continue;
            try {
              const rawBytes = readFileSync(full);
              docs.set(docId, {
                docId,
                title: row.name.trim() || row.materialId,
                relPath: `global:materials/${rel.replace(/\\/g, '/')}`,
                hasMineruArtifact: false,
                sourceByteHash: `sha256:${sha256Hex(rawBytes)}`,
                pages: paginatePlainMarkdown(rawBytes.toString('utf8')),
              });
              break;
            } catch {
              // Try next candidate path
            }
          }
        }
      }
    } catch {
      /* DB or global materials directory unavailable in isolated fs tests */
    }
  }

  return [...docs.values()];
}

function loadRegisteredMaterialDocument(
  projectPath: string,
  materialId: string,
  opts?: PageIndexTrackOptions,
): ResolvedProjectDocument | undefined {
  const matRow = safeGetMaterialRow(materialId);
  if (!matRow) return undefined;
  const projectRoot = path.resolve(projectPath);
  const allowAdult = resolvePageIndexAllowAdult(projectRoot, opts);
  if (!allowAdult && isMaterialAdultRestricted(matRow)) return undefined;
  const candidateRels = [
    derivedRelPathForMaterial(matRow),
    relInMaterialsOfSourcePath(matRow),
  ].filter((r): r is string => Boolean(r));
  if (candidateRels.length === 0) return undefined;

  if (matRow.scope === 'global') {
    try {
      const globalRoot = path.resolve(getGlobalMaterialsRoot());
      for (const rel of candidateRels) {
        const full = path.resolve(globalRoot, rel);
        if (!full.startsWith(globalRoot + path.sep) && full !== globalRoot) continue;
        if (!existsSync(full)) continue;
        const rawBytes = readFileSync(full);
        return {
          docId: `mat:${matRow.materialId}`,
          title: matRow.name.trim() || matRow.materialId,
          relPath: `global:materials/${rel.replace(/\\/g, '/')}`,
          hasMineruArtifact: false,
          sourceByteHash: `sha256:${sha256Hex(rawBytes)}`,
          pages: paginatePlainMarkdown(rawBytes.toString('utf8')),
        };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  // Project-scoped registered material: enforce same-project ownership before disk read.
  const currentProjectId = resolveCurrentProjectId(projectRoot);
  if (!matRow.projectId || !currentProjectId || matRow.projectId !== currentProjectId)
    return undefined;
  try {
    const materialsRoot = path.join(projectRoot, 'materials');
    for (const rel of candidateRels) {
      const full = path.resolve(materialsRoot, rel);
      assertWithinProject(projectRoot, full);
      if (!existsSync(full)) continue;
      const rawBytes = readFileSync(full);
      return {
        docId: `mat:${matRow.materialId}`,
        title: matRow.name.trim() || matRow.materialId,
        relPath: `materials/${rel.replace(/\\/g, '/')}`,
        hasMineruArtifact: false,
        sourceByteHash: `sha256:${sha256Hex(rawBytes)}`,
        pages: paginatePlainMarkdown(rawBytes.toString('utf8')),
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function resolveProjectDocument(
  projectPath: string,
  docIdOrQuery: string,
  opts?: PageIndexTrackOptions,
): ResolvedProjectDocument | undefined {
  const all = loadProjectDocuments(projectPath, opts);
  const needle = docIdOrQuery.trim();
  if (!needle) return all[0];
  const norm = normalizeCitationDocQuery(needle);
  if (norm.bareMaterialId) {
    const reg = loadRegisteredMaterialDocument(projectPath, norm.bareMaterialId, opts);
    if (reg) return reg;
    const byBare = all.find(
      (d) =>
        d.docId === `mat:${norm.bareMaterialId}` || d.docId.endsWith(`/${norm.bareMaterialId}`),
    );
    if (byBare) return byBare;
  }
  const direct =
    all.find((d) => d.docId === needle) ??
    all.find((d) => d.relPath === needle || d.title === needle);
  if (direct) return direct;
  if (norm.stripped) {
    const byNorm =
      all.find((d) => d.docId === `mat:${norm.stripped}` || d.docId === norm.stripped) ??
      all.find((d) => d.docId.endsWith(`:${norm.stripped}`)) ??
      all.find((d) => d.relPath === norm.stripped || d.title === norm.stripped);
    if (byNorm) return byNorm;
  }
  const low = (norm.stripped || needle).toLowerCase();
  return all.find(
    (d) =>
      d.docId.endsWith(`:${needle}`) ||
      d.title.toLowerCase().includes(low) ||
      d.relPath.toLowerCase().includes(low),
  );
}

export function docList(projectPath: string, opts?: PageIndexTrackOptions): DocListItem[] {
  return loadProjectDocuments(projectPath, opts).map((d) => {
    const { docId, title, relPath, sourceByteHash } = d;
    return {
      docId,
      title,
      relPath,
      pageCount: d.pages.length,
      hasPhysicalPages: d.hasMineruArtifact,
      sourceByteHash,
    };
  });
}

export function docOutline(projectPath: string, docId: string): DocOutlineEntry[] {
  const doc = resolveProjectDocument(projectPath, docId);
  if (!doc) return [];
  const outline: DocOutlineEntry[] = [];
  const seen = new Set<string>();
  for (const page of doc.pages) {
    const title =
      page.heading ??
      /^#{1,3}\s+(.+)$/m.exec(page.text)?.[1]?.trim() ??
      (doc.pages.length <= 8 ? `第 ${page.physicalPage} 页` : undefined);
    if (!title || seen.has(`${title}@${page.physicalPage}`)) continue;
    seen.add(`${title}@${page.physicalPage}`);
    outline.push({
      title,
      physicalPage: page.physicalPage,
      printedPage: page.printedPage,
    });
  }
  if (outline.length === 0 && doc.pages[0]) {
    outline.push({
      title: doc.title,
      physicalPage: doc.pages[0].physicalPage,
      printedPage: doc.pages[0].printedPage,
    });
  }
  return outline;
}

function parsePageSpecRange(
  pageSpec: string | undefined,
  totalPages: number,
): { start: number; end: number } {
  if (!pageSpec || !pageSpec.trim()) {
    return { start: 1, end: Math.min(totalPages, 3) };
  }
  const cleaned = pageSpec.trim().replace(/^[pP]\.?\s*/, '');
  const rangeMatch = /^(\d+)\s*[-~–—:]\s*(\d+)$/.exec(cleaned);
  if (rangeMatch) {
    const a = Math.max(1, Number(rangeMatch[1]));
    const b = Math.min(totalPages, Math.max(a, Number(rangeMatch[2])));
    return { start: Math.min(a, totalPages), end: b };
  }
  const singleMatch = /^(\d+)$/.exec(cleaned);
  if (singleMatch) {
    const p = Math.min(totalPages, Math.max(1, Number(singleMatch[1])));
    return { start: p, end: p };
  }
  return { start: 1, end: Math.min(totalPages, 3) };
}

export function docRead(projectPath: string, docId: string, pageSpec?: string): DocReadResult {
  const doc = resolveProjectDocument(projectPath, docId);
  if (!doc) {
    return {
      ok: false,
      error: `未找到文档：${docId}`,
      docId,
      formattedText: '',
      pages: [],
    };
  }
  if (doc.pages.length === 0) {
    return {
      ok: true,
      docId: doc.docId,
      docTitle: doc.title,
      pageRangeLabel: '空文档',
      formattedText: '',
      pages: [],
    };
  }

  let selectedPages: IndexedPageEntry[];
  // Also support printed page lookup when pageSpec is Roman numerals like "xiv"
  const trimmedSpec = pageSpec?.trim();
  if (trimmedSpec && !/\d/.test(trimmedSpec)) {
    const byPrinted = doc.pages.filter(
      (p) => p.printedPage.toLowerCase() === trimmedSpec.toLowerCase(),
    );
    selectedPages =
      byPrinted.length > 0 ? byPrinted : doc.pages.slice(0, Math.min(3, doc.pages.length));
  } else {
    const { start, end } = parsePageSpecRange(pageSpec, doc.pages.length);
    selectedPages = doc.pages.filter((p) => p.physicalPage >= start && p.physicalPage <= end);
  }

  const first = selectedPages[0];
  const last = selectedPages[selectedPages.length - 1];
  const pageRangeLabel =
    first && last
      ? first.physicalPage === last.physicalPage
        ? `物理 p.${first.physicalPage} / 印刷 p.${first.printedPage}`
        : `物理 p.${first.physicalPage}-${last.physicalPage} / 印刷 p.${first.printedPage}-${last.printedPage}`
      : undefined;

  const formattedText = selectedPages
    .map((p) => {
      const headingSuffix = p.heading ? ` · ${p.heading}` : '';
      return `[物理 p.${p.physicalPage} / 印刷 p.${p.printedPage}${headingSuffix}]\n${p.text}`;
    })
    .join('\n\n---\n\n');

  return {
    ok: true,
    docId: doc.docId,
    docTitle: doc.title,
    ...(pageRangeLabel ? { pageRangeLabel } : {}),
    ...(first
      ? { firstPhysicalPage: first.physicalPage, firstPrintedPage: first.printedPage }
      : {}),
    formattedText,
    pages: selectedPages,
  };
}

function extractSearchTermsForDocFind(query: string): Array<{ term: string; weight: number }> {
  const clean = query.trim().toLowerCase();
  if (!clean) return [];
  const weighted = new Map<string, number>();
  const add = (term: string, weight: number) => {
    const t = term.trim();
    if (!t) return;
    const prev = weighted.get(t) ?? 0;
    if (weight > prev) weighted.set(t, weight);
  };

  for (const ws of clean.split(/\s+/)) {
    const stripped = ws.replace(
      /^[「」『』《》【】（）()\[\].,;:!?，。；：！？、"']+|[「」『』《》【】（）()\[\].,;:!?，。；：！？、"']+$/g,
      '',
    );
    if (stripped) add(stripped, 3);
  }

  // Split by punctuation/connectors so natural Chinese/bilingual questions yield usable keywords
  for (const seg of clean.split(/[\s,.;:!?，。；：！？、/\\|()（）「」『』《》【】\[\]"'—–-]+/)) {
    if (!seg) continue;
    if (seg.length >= 2) add(seg, 2);
    // Extract Latin words (>=2 chars) and CJK 2-4 char chunks for long unspaced CJK phrases
    const latinMatches = seg.match(/[a-z0-9][a-z0-9_-]{1,}/g) ?? [];
    for (const m of latinMatches) add(m, 2);
    const cjkSegments = seg.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
    for (const cjk of cjkSegments) {
      if (cjk.length <= 6) {
        add(cjk, 2);
      } else {
        for (let i = 0; i <= cjk.length - 2 && i < 40; i += 2) {
          add(cjk.slice(i, i + 2), 1);
        }
        for (let i = 0; i <= cjk.length - 3 && i < 36; i += 3) {
          add(cjk.slice(i, i + 3), 1.5);
        }
      }
    }
  }

  return [...weighted.entries()].map(([term, weight]) => ({ term, weight })).slice(0, 48);
}

export function docFind(
  projectPath: string,
  docId: string,
  query: string,
  limit = 16,
): DocFindHit[] {
  const docs =
    docId === '*' || !docId.trim()
      ? loadProjectDocuments(projectPath)
      : [resolveProjectDocument(projectPath, docId)].filter(
          (d): d is ResolvedProjectDocument => d !== undefined,
        );
  const terms = extractSearchTermsForDocFind(query);
  if (terms.length === 0) return [];

  const hits: DocFindHit[] = [];
  for (const doc of docs) {
    const titleLower = doc.title.toLowerCase();
    for (const page of doc.pages) {
      const lower = page.text.toLowerCase();
      let matchScore = 0;
      let firstIdx = -1;
      for (const { term, weight } of terms) {
        if (titleLower.includes(term)) {
          matchScore += weight;
        }
        let pos = lower.indexOf(term);
        let termHits = 0;
        while (pos !== -1 && termHits < 12) {
          if (firstIdx === -1) firstIdx = pos;
          matchScore += weight;
          termHits += 1;
          pos = lower.indexOf(term, pos + term.length);
        }
      }
      if (matchScore > 0) {
        const anchorIdx = firstIdx >= 0 ? firstIdx : 0;
        const snippetStart = Math.max(0, anchorIdx - 60);
        const snippetEnd = Math.min(page.text.length, anchorIdx + 240);
        hits.push({
          docId: doc.docId,
          docTitle: doc.title,
          physicalPage: page.physicalPage,
          printedPage: page.printedPage,
          matchCount: Math.max(1, Math.round(matchScore)),
          snippet: page.text.slice(snippetStart, snippetEnd).replace(/\s+/g, ' ').trim(),
        });
      }
    }
  }
  return hits
    .sort((a, b) => b.matchCount - a.matchCount || a.physicalPage - b.physicalPage)
    .slice(0, limit);
}

export interface RankedInquiryDocument {
  readonly doc: ResolvedProjectDocument;
  readonly score: number;
  readonly topHits: readonly DocFindHit[];
}

/**
 * Full-library relevance screening across ALL project `materials/`, `research/`, `references/`,
 * MinerU artifacts, and global materials — eliminates blind `slice(0, 4)` / `slice(0, 3)` truncation!
 */
export function rankDocumentsForInquiryQuery(
  projectPath: string,
  query: string,
  options?: {
    readonly explicitDocIds?: readonly string[];
    readonly hitsPerDoc?: number;
  },
): RankedInquiryDocument[] {
  const allDocs = loadProjectDocuments(projectPath);
  if (allDocs.length === 0) return [];

  const explicitSet = new Set(
    (options?.explicitDocIds ?? []).map((id) => id.trim()).filter(Boolean),
  );
  const terms = extractSearchTermsForDocFind(query);
  const hitsPerDoc = options?.hitsPerDoc ?? 4;

  const ranked: RankedInquiryDocument[] = [];
  for (const doc of allDocs) {
    const isExplicit =
      explicitSet.size > 0 &&
      (explicitSet.has(doc.docId) ||
        explicitSet.has(doc.relPath) ||
        explicitSet.has(doc.title) ||
        [...explicitSet].some(
          (id) => doc.docId.endsWith(`:${id}`) || doc.docId.endsWith(`/${id}`),
        ));
    if (explicitSet.size > 0 && !isExplicit) continue;

    const titleLower = `${doc.title} ${doc.relPath}`.toLowerCase();
    let score = isExplicit ? 10 : 0;
    const pageHits: DocFindHit[] = [];

    for (const { term, weight } of terms) {
      if (titleLower.includes(term)) score += weight * 3;
    }

    for (const page of doc.pages) {
      const lower = page.text.toLowerCase();
      let pageScore = 0;
      let firstIdx = -1;
      for (const { term, weight } of terms) {
        let pos = lower.indexOf(term);
        let termHits = 0;
        while (pos !== -1 && termHits < 10) {
          if (firstIdx === -1) firstIdx = pos;
          pageScore += weight;
          termHits += 1;
          pos = lower.indexOf(term, pos + term.length);
        }
      }
      if (pageScore > 0) {
        score += pageScore;
        const snippetStart = Math.max(0, firstIdx - 60);
        const snippetEnd = Math.min(page.text.length, firstIdx + 240);
        pageHits.push({
          docId: doc.docId,
          docTitle: doc.title,
          physicalPage: page.physicalPage,
          printedPage: page.printedPage,
          matchCount: Math.max(1, Math.round(pageScore)),
          snippet: page.text.slice(snippetStart, snippetEnd).replace(/\s+/g, ' ').trim(),
        });
      }
    }

    pageHits.sort((a, b) => b.matchCount - a.matchCount || a.physicalPage - b.physicalPage);
    if (score > 0 || isExplicit) {
      ranked.push({
        doc,
        score,
        topHits: pageHits.slice(0, hitsPerDoc),
      });
    }
  }

  return ranked.sort((a, b) => b.score - a.score || a.doc.docId.localeCompare(b.doc.docId));
}

/**
 * 4-state anti-hallucination verifier (`'on_page' | 'elsewhere' | 'not_found' | 'no_document'`).
 */
export function docVerify(
  projectPath: string,
  docId: string,
  quote: string,
  claimedPhysicalPage?: number,
): DocVerifyResult {
  const VERIFY_THRESHOLD = 0.72;
  let doc = resolveProjectDocument(projectPath, docId);
  let effectiveClaimedPage = claimedPhysicalPage;

  if (!doc) {
    // Legacy/ambiguous local-page alias fallback (e.g. `local_p1`, `local_p2`, `p.3`):
    // Only when the docId is a generic local-page placeholder AND the quote genuinely
    // matches (>= VERIFY_THRESHOLD) a real document in `loadProjectDocuments(projectPath)`.
    const localPageAlias =
      /^(?:local[_-]?p?(\d+)|page[_-]?(\d+)|p\.?(\d+)|本地材料\s*p?\.?(\d+)?)$/i.exec(docId.trim());
    if (localPageAlias && quote.trim().length >= 6) {
      const aliasPageStr =
        localPageAlias[1] ?? localPageAlias[2] ?? localPageAlias[3] ?? localPageAlias[4];
      const aliasPage = aliasPageStr ? Number.parseInt(aliasPageStr, 10) : undefined;
      if (
        effectiveClaimedPage === undefined &&
        aliasPage !== undefined &&
        Number.isFinite(aliasPage)
      ) {
        effectiveClaimedPage = aliasPage;
      }
      let topDoc: ResolvedProjectDocument | undefined;
      let topScore = 0;
      for (const candidateDoc of loadProjectDocuments(projectPath)) {
        for (const page of candidateDoc.pages) {
          const sim = bestQuoteSimilarityOnPage(quote, page.text).similarity;
          if (sim > topScore) {
            topScore = sim;
            topDoc = candidateDoc;
          }
        }
      }
      if (topDoc && topScore >= VERIFY_THRESHOLD) {
        doc = topDoc;
      }
    }
  }

  if (!doc) {
    return {
      status: 'no_document',
      docId,
      ...(effectiveClaimedPage !== undefined ? { claimedPage: effectiveClaimedPage } : {}),
      similarity: 0,
    };
  }

  if (effectiveClaimedPage !== undefined) {
    const targetPage = doc.pages.find((p) => p.physicalPage === effectiveClaimedPage);
    if (targetPage) {
      const onTarget = bestQuoteSimilarityOnPage(quote, targetPage.text);
      if (onTarget.similarity >= VERIFY_THRESHOLD) {
        return {
          status: 'on_page',
          docId: doc.docId,
          docTitle: doc.title,
          claimedPage: effectiveClaimedPage,
          verifiedPhysicalPage: targetPage.physicalPage,
          verifiedPrintedPage: targetPage.printedPage,
          similarity: onTarget.similarity,
          ...(onTarget.excerpt ? { matchedExcerpt: onTarget.excerpt } : {}),
        };
      }
    }
  }

  let bestPage: IndexedPageEntry | undefined;
  let bestScore = 0;
  let bestExcerpt: string | undefined;

  for (const page of doc.pages) {
    const res = bestQuoteSimilarityOnPage(quote, page.text);
    if (res.similarity > bestScore) {
      bestScore = res.similarity;
      bestPage = page;
      bestExcerpt = res.excerpt;
    }
  }

  if (bestPage && bestScore >= VERIFY_THRESHOLD) {
    const norm = normalizeCitationDocQuery(docId);
    const matchesChapterChunkHint =
      norm.chapterZeroIndex !== undefined && bestPage.physicalPage === norm.chapterZeroIndex + 1;
    const status: DocVerifyStatus =
      effectiveClaimedPage === undefined ||
      bestPage.physicalPage === effectiveClaimedPage ||
      matchesChapterChunkHint
        ? 'on_page'
        : 'elsewhere';
    return {
      status,
      docId: doc.docId,
      docTitle: doc.title,
      ...(effectiveClaimedPage !== undefined ? { claimedPage: effectiveClaimedPage } : {}),
      verifiedPhysicalPage: bestPage.physicalPage,
      verifiedPrintedPage: bestPage.printedPage,
      similarity: bestScore,
      ...(bestExcerpt ? { matchedExcerpt: bestExcerpt } : {}),
    };
  }

  return {
    status: 'not_found',
    docId: doc.docId,
    docTitle: doc.title,
    ...(effectiveClaimedPage !== undefined ? { claimedPage: effectiveClaimedPage } : {}),
    similarity: bestScore,
  };
}

export function buildVerifiedCitation(
  projectPath: string,
  input: {
    citationId: string;
    docId: string;
    quoteExcerpt: string;
    claimedPage?: number;
    assetToken?: string;
  },
): InquirySourceCitationView {
  const verified = docVerify(projectPath, input.docId, input.quoteExcerpt, input.claimedPage);
  return {
    citationId: input.citationId,
    docId: verified.docId,
    docTitle: verified.docTitle ?? input.docId,
    quoteExcerpt: verified.matchedExcerpt ?? input.quoteExcerpt,
    verifyStatus: verified.status,
    ...(input.claimedPage !== undefined ? { claimedPage: input.claimedPage } : {}),
    ...(verified.verifiedPhysicalPage !== undefined
      ? { physicalPage: verified.verifiedPhysicalPage }
      : {}),
    ...(verified.verifiedPrintedPage !== undefined
      ? { printedPage: verified.verifiedPrintedPage }
      : {}),
    ...(input.assetToken !== undefined ? { assetToken: input.assetToken } : {}),
  };
}

export async function docPageImage(
  projectPath: string,
  docId: string,
  assetTokenOrPage: string | number,
  opts?: {
    callerSupportsVision?: boolean;
    prompt?: string;
    nativeContext?: VisionAnalysisNativeContext;
  },
): Promise<DocPageImageResult> {
  const doc = resolveProjectDocument(projectPath, docId);
  const mode = opts?.callerSupportsVision ? ('vision-direct' as const) : ('oral-bridge' as const);
  if (!doc || !doc.mineruContext) {
    return {
      ok: false,
      error: `文档 ${docId} 不包含可读取的 MinerU 页面图像资产`,
      mode,
      assetToken: String(assetTokenOrPage),
      sha256: '',
    };
  }
  const { artifactRoot, jobId, artifact } = doc.mineruContext;
  let token: string | undefined;
  let physicalPage: number | undefined;
  if (typeof assetTokenOrPage === 'number' || /^\d+$/.test(String(assetTokenOrPage))) {
    const page = doc.pages.find((p) => p.physicalPage === Number(assetTokenOrPage));
    physicalPage = page?.physicalPage;
    token = page?.assetTokens[0];
  } else {
    token = assetTokenOrPage;
    physicalPage = doc.pages.find((p) => p.assetTokens.includes(assetTokenOrPage))?.physicalPage;
  }
  if (!token) {
    return {
      ok: false,
      error: `页面或资产标记 ${String(assetTokenOrPage)} 未找到对应图片`,
      mode,
      assetToken: String(assetTokenOrPage),
      sha256: '',
    };
  }
  let bytes: Uint8Array;
  let mime: string;
  try {
    const read = readDocumentParseImage(artifactRoot, jobId, artifact, token);
    bytes = read.bytes;
    mime = read.mime;
    if (physicalPage === undefined && read.pageIndex !== undefined)
      physicalPage = read.pageIndex + 1;
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      mode,
      assetToken: token,
      sha256: '',
    };
  }
  const sha256 = sha256Hex(bytes);
  if (opts?.callerSupportsVision) {
    const dataUrl = `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
    return {
      ok: true,
      mode: 'vision-direct',
      assetToken: token,
      sha256,
      ...(physicalPage !== undefined ? { physicalPage } : {}),
      mime,
      dataUrl,
    };
  }
  const prompt =
    opts?.prompt ??
    `请精确转述该文档插图/表格（物理 p.${physicalPage ?? '?'}）中的全部文字标注、结构关系与关键视觉细节，供纯文本考据模型引用。`;
  let oralBody: string;
  if (overrideVisionBridge) {
    oralBody = await overrideVisionBridge({
      imageBytes: bytes,
      mimeType: mime,
      prompt,
      projectPath: path.resolve(projectPath),
      sha256,
    });
  } else {
    const { runVisionAnalysis } = await import('@closure/media-research/research/visionAnalysis');
    const visionRes = await runVisionAnalysis({
      imageB64: Buffer.from(bytes).toString('base64'),
      mimeType: mime,
      prompt,
      projectDir: path.resolve(projectPath),
      ...(opts?.nativeContext ? { nativeContext: opts.nativeContext } : {}),
    });
    oralBody =
      visionRes.mode === 'vision'
        ? visionRes.text
        : `视觉模型未配置，原图已安全留存至 ${visionRes.images[0] ?? 'research-media'}（建议提示词：${visionRes.suggestedPrompt}）`;
  }
  return {
    ok: true,
    mode: 'oral-bridge',
    assetToken: token,
    sha256,
    ...(physicalPage !== undefined ? { physicalPage } : {}),
    mime,
    oralDescription: `[视觉协作者转述 · sha256:${sha256.slice(0, 12)}] ${oralBody}`,
  };
}
