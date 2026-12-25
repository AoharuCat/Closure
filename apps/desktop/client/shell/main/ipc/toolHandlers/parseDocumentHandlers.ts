/** Shared tool/inbox/material parser. PDF reads consume qualified MinerU artifacts; author dispatch lives in documentParseService. Other formats keep their local kernels. */
import type { IpcMainInvokeEvent } from 'electron';
import { defineGuardedIpcDomain } from '../../security/guardedIpc';
import { existsSync, realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  shouldExcludeChapterFromTrack,
  type DocParserConfig,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { sanitizeDiskName } from '@closure/shared-contracts/fs/naming';
import {
  assertNotInternalProjectMetadataPath,
  assertWithinProject,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';
import {
  assertSenderBoundToProject,
  buildProjectChapterTrackMap,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { isManagedProjectDocumentPath } from '@closure/storage-engine/ipc/managedProjectDocument';
import { chapterIdOfChapterFilePath } from '../../db/mentionLedgerDegrade';
import * as projectRepoMod from '@closure/storage-engine/db/projectRepository';
import { getDb } from '@closure/storage-engine/db';
import {
  collectProjectAdultMaterialRelKeys,
  collectProjectAdultVisualAssetRelKeys,
  hasRestrictedFrontmatterDocument,
  isProjectFileAdultRestricted,
  normalizeComparableRelPath,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { registerDbRuntimePorts } from '@closure/shell-core/core/dbRuntimePorts';
import { getLogger } from '@closure/shell-core/logger';
import {
  NON_UTF8_SUSPECT_RATIO,
  PDF_SCANNED_CHAR_THRESHOLD,
  SCANNED_PAGE_CHAR_THRESHOLD,
  classifyDocumentKind,
  decodeTextDocumentWithMeta,
  extractCsvText,
  extractDocxText,
  extractEpubText,
  extractHtmlDocText,
  extractPdfTextLayer,
  extractPptxText,
  extractXlsxText,
  type DocumentKind,
  type EpubTextExtraction,
} from '@closure/media-research/research/docParsing';
import {
  buildScannedPdfGuidanceLines,
  formatNativeOcrPdfMessages,
  ocrPdfPagesWithNativeOcr,
  resolveNativeOcrVia,
  runNativeOcr,
} from '@closure/media-research/research/nativeOcr';
import { autoParsePdfWithMineru, formatOcrTruncationWarning } from '../../research/mineruAutoRoute';
import { type DocParserProbeResult } from '@closure/media-research/research/docParserConfigV2';
import {
  ATTACHMENT_SAMPLE_MAX_CHARS,
  findExactEntry,
  findSimilarEntry,
  loadAttachmentMeta,
  saveAttachmentMeta,
  withAttachmentMetaLock,
} from '@closure/media-research/research/attachmentMeta';
import { focusFilter } from '@closure/media-research/research/searchBoostPageService';
import { capFetchedText } from './fetchHandlers';
import { extractWikiOutline } from './wikiHandlers';
import type { ToolHandler, ToolExecuteResponse } from './types';
// ── Constants ──
export const PARSE_DOC_DEFAULT_MAX_CHARS = 64_000;
export const PARSE_DOC_MAX_CHARS_LIMIT = 500_000;
/**
 * PDF size ceiling (P4, CR 2026-08-15): a >100MB PDF read into the main
 * process (then multipart-copied for the endpoint, or text-layer-paged by
 * pdfjs) is a friendly-reject — the user should split it or point the
 * docParser endpoint at it directly.
 */
export const PARSE_PDF_MAX_BYTES = 100 * 1024 * 1024;

/** Machine-readable provenance labels (design D11 + dispatch 6.4 + Story 10.1 Wave B). */
export type ParseDocVia =
  | 'endpoint-mineru'
  | 'endpoint-docling'
  | 'endpoint-custom'
  | 'builtin-pdfjs'
  | 'builtin-mammoth'
  | 'builtin-epub'
  | 'builtin-pptx'
  | 'builtin-xlsx'
  | 'builtin-csv'
  | 'builtin-html'
  | 'builtin-win-ocr'
  | 'builtin-macos-ocr'
  | 'builtin-linux-ocr'
  | 'direct-read';

export const PARSE_VIA_LABELS: Record<ParseDocVia, string> = {
  'endpoint-mineru': '端点 MinerU',
  'endpoint-docling': '端点 docling',
  'endpoint-custom': '端点 custom',
  'builtin-pdfjs': '内置 PDF 文本层',
  'builtin-mammoth': '内置 mammoth',
  'builtin-epub': '内置 EPUB 解包',
  'builtin-pptx': '内置 PPTX 解析',
  'builtin-xlsx': '内置 XLSX 表格解析',
  'builtin-csv': '内置 CSV/TSV 解析',
  'builtin-html': '内置 HTML 转 Markdown',
  'builtin-win-ocr': '系统原生离线 OCR',
  'builtin-macos-ocr': 'macOS Apple Vision 离线 OCR',
  'builtin-linux-ocr': 'Linux Tesseract 离线 OCR',
  'direct-read': '直读',
};

/** Mime defaults per kind (only used for the endpoint multipart upload). */

// ── Param coercion (no zod in this package — mirror wikiHandlers) ──

export function coerceParseDocParams(params: Record<string, unknown>): {
  filePath?: string;
  maxChars?: number;
  offset?: number;
  focus?: string;
  pageRange?: string;
} {
  const filePath =
    typeof params.filePath === 'string' && params.filePath.trim()
      ? params.filePath.trim()
      : undefined;
  let maxChars: number | undefined;
  if (typeof params.maxChars === 'number' && Number.isFinite(params.maxChars)) {
    maxChars = Math.min(Math.max(Math.round(params.maxChars), 1), PARSE_DOC_MAX_CHARS_LIMIT);
  }
  let offset: number | undefined;
  if (typeof params.offset === 'number' && Number.isFinite(params.offset) && params.offset >= 0) {
    offset = Math.trunc(params.offset);
  }
  const focusRaw = typeof params.focus === 'string' ? params.focus.trim() : '';
  const focus = focusRaw || undefined;
  let pageRange: string | undefined;
  if (typeof params.pageRange === 'string' && params.pageRange.trim()) {
    pageRange = params.pageRange.trim();
  } else if (
    params.pageRange &&
    typeof params.pageRange === 'object' &&
    !Array.isArray(params.pageRange)
  ) {
    const obj = params.pageRange as { start?: unknown; end?: unknown };
    if (typeof obj.start === 'number' && Number.isFinite(obj.start) && obj.start >= 1) {
      const s = Math.trunc(obj.start);
      const e =
        typeof obj.end === 'number' && Number.isFinite(obj.end) && obj.end >= s
          ? Math.trunc(obj.end)
          : s;
      pageRange = `${s}-${e}`;
    }
  }
  return {
    filePath,
    maxChars,
    ...(offset !== undefined ? { offset } : {}),
    ...(focus !== undefined ? { focus } : {}),
    ...(pageRange !== undefined ? { pageRange } : {}),
  };
}

const ESTIMATED_CHARS_PER_PAGE = 2_000;

/**
 * Extract a 1-based inclusive page range (e.g. `"1-5"` or `"3"`) from parsed
 * document text. Uses explicit page markers when present, falling back to
 * proportional/estimated page slices for unpaginated formats (MD/DOCX/EPUB).
 */
export function sliceDocumentByPageRange(
  content: string,
  pageRange: string,
  totalPages?: number,
): { text: string; note?: string } {
  const m = /^\s*(\d+)(?:\s*[-–—~:]\s*(\d+))?\s*$/.exec(pageRange);
  if (!m) {
    return {
      text: content,
      note: `pageRange「${pageRange}」格式无效（应为如 "1-5" 或 "3"），已返回完整正文。`,
    };
  }
  const startPage = Math.max(1, Number.parseInt(m[1]!, 10));
  const endPage = m[2] ? Math.max(startPage, Number.parseInt(m[2], 10)) : startPage;

  // 1) Explicit form-feed page breaks
  if (content.includes('\f')) {
    const pages = content.split('\f');
    const selected = pages
      .slice(startPage - 1, endPage)
      .join('\n\n---\n\n')
      .trim();
    return {
      text: selected,
      note: `已按显式分页符截取第 ${startPage}–${Math.min(endPage, pages.length)} 页（共 ${pages.length} 页）。`,
    };
  }

  // 2) Explicit heading/comment page markers (e.g. `--- Page 2 ---`, `## 第 2 页`, `<!-- page:2 -->`)
  const markerRe =
    /(?:^|\n)(?:---\s*Page\s+(\d+)\s*---|#{1,3}\s*(?:Page\s+(\d+)|第\s*(\d+)\s*页)\b[^\n]*|<!--\s*page\s*:\s*(\d+)\s*-->)/gi;
  const markers: Array<{ page: number; index: number }> = [];
  for (const hit of content.matchAll(markerRe)) {
    const numStr = hit[1] ?? hit[2] ?? hit[3] ?? hit[4];
    if (numStr && hit.index !== undefined) {
      markers.push({ page: Number.parseInt(numStr, 10), index: hit.index });
    }
  }
  if (markers.length > 0) {
    const chunks: string[] = [];
    for (let i = 0; i < markers.length; i += 1) {
      const cur = markers[i]!;
      if (cur.page >= startPage && cur.page <= endPage) {
        const nextIndex = i + 1 < markers.length ? markers[i + 1]!.index : content.length;
        chunks.push(content.slice(cur.index, nextIndex).trim());
      }
    }
    return {
      text: chunks.join('\n\n'),
      note: `已按页码标记截取第 ${startPage}–${endPage} 页（命中 ${chunks.length} 页）。`,
    };
  }

  // 3) Fallback proportional / estimated page slicing
  const charsPerPage =
    totalPages && totalPages > 0
      ? Math.max(200, Math.ceil(content.length / totalPages))
      : ESTIMATED_CHARS_PER_PAGE;
  const charStart = (startPage - 1) * charsPerPage;
  const charEnd = endPage * charsPerPage;
  return {
    text: content.slice(charStart, charEnd),
    note: `文档无显式页码标记，已按估算页宽（约 ${charsPerPage} 字符/页）截取第 ${startPage}–${endPage} 页范围。`,
  };
}

// ── Output builders (never a throw) ──

function buildSuccess(args: {
  filePath: string;
  via: ParseDocVia;
  content: string;
  maxChars: number;
  kind: DocumentKind;
  pages?: number;
  scannedPages?: number[];
  notes?: string[];
  ocrTruncated?: boolean;
  ocrPagesProcessed?: number;
  offset?: number;
  focus?: string;
  pageRange?: string;
}): ToolExecuteResponse {
  const allNotes = [...(args.notes ?? [])];
  const sourceTotalChars = args.content.length;

  let working = args.content;
  if (args.pageRange) {
    const ranged = sliceDocumentByPageRange(working, args.pageRange, args.pages);
    working = ranged.text;
    if (ranged.note) allNotes.push(ranged.note);
  }

  const focused = args.focus ? focusFilter(working, args.focus) : working;
  const focusMiss = Boolean(args.focus && !focused && working.trim().length > 0);
  const filteredByFocus = Boolean(args.focus && !focusMiss && focused.length < working.length);
  const viewText = focusMiss ? '' : focused;

  const offset = Math.min(args.offset ?? 0, viewText.length);
  const slice = viewText.slice(offset, offset + args.maxChars);
  const nextOffset = offset + slice.length < viewText.length ? offset + slice.length : null;
  const truncated = offset > 0 || nextOffset !== null;
  const outline = truncated ? extractWikiOutline(viewText) : [];

  const text =
    offset === 0 && !args.focus && !args.pageRange
      ? capFetchedText(viewText, args.maxChars).text
      : slice;

  const lines: string[] = [text];
  if (truncated) {
    lines.push(
      '',
      `[分页显示：第 ${offset}–${offset + slice.length} / 共 ${viewText.length} 字符${nextOffset !== null ? `；传 offset=${nextOffset} 可继续翻页续读` : '（已读至末尾）'}]`,
    );
  }
  if (outline.length > 0) {
    const tocLines: string[] = ['文档目录（可用 focus="关键词" 或传 offset 跳读目标章节）：'];
    let tocChars = tocLines[0]!.length;
    for (const item of outline.slice(0, 60)) {
      const indent = '  '.repeat(Math.max(0, item.level - 1));
      const row = `${indent}- [offset=${item.offset}] ${item.title}`;
      if (tocChars + row.length + 1 > 3_000) break;
      tocLines.push(row);
      tocChars += row.length + 1;
    }
    if (tocLines.length > 1) lines.push('', tocLines.join('\n'));
  }
  if (focusMiss) {
    lines.push('', '注：未找到匹配 focus 的段落（focusMiss）——清空 focus 重新调用可取全文。');
  } else if (filteredByFocus) {
    lines.push(
      '',
      `注：focus 已筛选文档正文（命中 ${viewText.length} / 原文 ${sourceTotalChars} 字符）；需要全文请清空 focus 重新调用。`,
    );
  }

  lines.push('', '---', `来源: ${args.filePath}（解析: ${PARSE_VIA_LABELS[args.via]}）`);
  if (args.pages !== undefined) lines.push(`页数: ${args.pages}`);
  for (const note of allNotes) lines.push(`备注: ${note}`);
  return {
    title: `parse_document: ${args.filePath.slice(0, 40)}`,
    output: lines.join('\n'),
    metadata: {
      via: args.via,
      kind: args.kind,
      chars: text.length,
      totalChars: viewText.length,
      sourceTotalChars,
      offset,
      nextOffset,
      truncated,
      pages: args.pages,
      scannedPages: args.scannedPages,
      filteredByFocus,
      focusMiss,
      ...(args.pageRange ? { pageRange: args.pageRange } : {}),
      ...(args.ocrTruncated
        ? { ocrTruncated: true, ocrPagesProcessed: args.ocrPagesProcessed }
        : {}),
      ...(outline.length > 0 ? { outline } : {}),
    },
  };
}

function buildScannedOutput(args: {
  filePath: string;
  pages: number;
  scannedPages: number[];
  avgCharsPerPage: number;
  notes: string[];
  platform?: NodeJS.Platform;
}): ToolExecuteResponse {
  const lines = buildScannedPdfGuidanceLines({
    pages: args.pages,
    avgCharsPerPage: args.avgCharsPerPage,
    threshold: PDF_SCANNED_CHAR_THRESHOLD,
    platform: args.platform,
  });
  for (const note of args.notes) lines.push(`备注: ${note}`);
  return {
    title: `parse_document: ${args.filePath.slice(0, 40)}`,
    output: lines.join('\n'),
    metadata: {
      via: 'builtin-pdfjs',
      kind: 'pdf',
      scanned: true,
      pages: args.pages,
      scannedPages: args.scannedPages,
      avgCharsPerPage: Math.round(args.avgCharsPerPage),
    },
  };
}

function buildFailureOutput(
  filePath: string,
  message: string,
  extra?: Record<string, unknown>,
): ToolExecuteResponse {
  return {
    title: `parse_document: ${filePath.slice(0, 40)}`,
    output: `${message}\n支持的格式：PDF / DOCX / TXT / MD / EPUB / PPTX / XLSX / CSV / TSV / HTML。请确认文件路径正确且文件未损坏。`,
    metadata: { error: message, ...extra },
  };
}

// ── Shared parse core (A2 内核抽取，design §1.2) ──

const MINERU_ENV_UNAVAILABLE_ERRORS: ReadonlySet<string> = new Set([
  'local-runtime-not-installed',
  'local-runtime-unavailable',
  'mineru-local-runtime-not-ready',
  'local-runtime-not-ready',
  'selected-tier-not-calibrated',
  'native-owner-unavailable',
  'mineru-native-owner-unavailable',
  'native-context-unavailable',
  'mineru-managed-endpoint-unavailable',
  'local-runtime-start-failed',
  'mineru-runtime-start-failed',
  'mineru-worker-start-failed',
  'poll-limit-reached',
  'online-key-missing',
  'online-key-unreadable',
  'self-hosted-url-missing',
  'self-hosted-token-unreadable',
  'mineru-self-hosted-url-missing',
  'adult-cloud-upload-blocked',
  'showcase-sandbox-cloud-blocked',
]);

export interface ParseDocumentHandlerDeps {
  /** Endpoint config loader (default: sidecar readDocParserConfig, never throws). */
  loadConfig?: () => DocParserConfig;
  /** Endpoint health probe (default: probeDocParser). */
  probe?: (opts?: { force?: boolean; signal?: AbortSignal }) => Promise<DocParserProbeResult>;
  /** Endpoint parser (legacy test DI hook; MinerU uses Tasks v1 / Hosted v4 via mineruAutoRoute). */
  parseEndpoint?: (...args: unknown[]) => Promise<unknown>;
  /** Already-authorized MinerU artifact consumer; no implicit remote dispatch. */
  parseMineruPdf?: (
    root: string,
    file: string,
    bytes: Buffer,
    abort?: AbortSignal,
  ) => Promise<ParseDocumentResult>;
  /** Built-in PDF text layer kernel (default: extractPdfTextLayer). */
  extractPdf?: typeof extractPdfTextLayer;
  /** Built-in scanned PDF native offline OCR fallback (default: ocrPdfPagesWithNativeOcr). */
  ocrPdf?: typeof ocrPdfPagesWithNativeOcr;
  /** Built-in local image native offline OCR kernel (default: runNativeOcr). */
  ocrImage?: typeof runNativeOcr;
  /** DOCX kernel (default: extractDocxText). */
  extractDocx?: typeof extractDocxText;
  /** EPUB kernel (default: extractEpubText; Story 10.1 Wave B). */
  extractEpub?: typeof extractEpubText;
  /** PPTX kernel (default: extractPptxText). */
  extractPptx?: typeof extractPptxText;
  /** XLSX kernel (default: extractXlsxText). */
  extractXlsx?: typeof extractXlsxText;
  /** CSV/TSV kernel (default: extractCsvText). */
  extractCsv?: typeof extractCsvText;
  /** HTML kernel (default: extractHtmlDocText). */
  extractHtml?: typeof extractHtmlDocText;
  /** Platform override for tests (default: process.platform). */
  platform?: NodeJS.Platform;
}

/**
 * 共享解析内核的结构化产出——`parse_document` tool handler（映射成带截断与
 * 来源行的 ToolExecuteResponse）与 inbox 附件 IPC（派生 .md / preview / 哈希
 * 身份）双消费。**纯函数形态，与 tool 响应零耦合**（Epic 10.1 摄取基座复用
 * 预期，L5）：content 为**全量**解析文本，截断策略由调用方各自决定。
 */
export type ParseDocumentResult =
  | {
      ok: true;
      content: string;
      assertCurrent?: () => void;
      parserBasis?: { sourceByteHash: string; contentHash: string };
      via: ParseDocVia;
      kind: DocumentKind;
      pages?: number;
      scannedPages?: number[];
      notes: string[];
      /** text kind only：U+FFFD 替换率超阈（转换提示已在 notes 里，机器位供附件 preview 抑制）。 */
      nonUtf8?: true;
      /** epub only（Story 10.1 Wave B）：扫描图 epub 降级标注——文本可提取但严重缺失，诚实返回非拒收。 */
      scanned?: true;
      /** pdf native OCR only：扫描件总页数超出离线 OCR 页数上限时显式告警标记。 */
      ocrTruncated?: true;
      ocrPagesProcessed?: number;
      /**
       * task2（2026-10-22 channel fix，blind4/auditor3）：实际被本分支消费的文件字节指纹
       * （`sha256:<64hex>`，单读 boundary 处计算）。读取前失败（missing/empty/unsupported/
       * too-large-pdf/read-failed）无此字段——绝不事后哈希当前盘上字节冒充消费证据。
       */
      sourceByteHash?: string;
    }
  | {
      ok: false;
      reason:
        | 'missing'
        | 'empty'
        | 'unsupported'
        | 'too-large-pdf'
        | 'read-failed'
        | 'parse-failed';
      /** 人话错误首行（与 tool 路径历史输出逐字一致）。 */
      error: string;
      kind?: DocumentKind;
      bytes?: number;
      /** 读后失败（parse-failed）：消费字节指纹（防「A 失败却登记 B 的替换指纹」）。 */
      sourceByteHash?: string;
    }
  | {
      ok: false;
      reason: 'scanned';
      /** 扫描件判定首行（IPC 侧续接指引文案；tool 侧由 buildScannedOutput 重建完整提示）。 */
      error: string;
      pages: number;
      scannedPages: number[];
      avgCharsPerPage: number;
      notes: string[];
      /** 读后失败（scanned）：消费字节指纹。 */
      sourceByteHash?: string;
    };

/**
 * Parse an in-project document to Markdown text (retained MinerU PDF → local
 * mammoth docx → utf-8 text). Path safety: `filePath` is project-relative;
 * escape throws (`assertWithinProject`, pattern B). Everything else degrades
 * to a structured `{ok:false}` result — never throws (R8).
 */
/** Existing local parser kernel. No remote parser or model permission is inferred from a library read. */
export const parseLocalMaterialToMarkdown: typeof parseDocumentToMarkdown = (
  root,
  file,
  _deps,
  options,
) => parseDocumentToMarkdown(root, file, {}, options);

export async function parseDocumentToMarkdown(
  projectDir: string,
  filePath: string,
  deps: ParseDocumentHandlerDeps = {},
  opts: { abort?: AbortSignal } = {},
): Promise<ParseDocumentResult> {
  const effectivePlatform = deps.platform ?? process.platform;
  const extractPdf = deps.extractPdf ?? extractPdfTextLayer;
  const ocrPdf = deps.ocrPdf ?? ocrPdfPagesWithNativeOcr;
  const ocrImage = deps.ocrImage ?? runNativeOcr;
  const extractDocx = deps.extractDocx ?? extractDocxText;
  const extractEpub = deps.extractEpub ?? extractEpubText;
  const extractPptx = deps.extractPptx ?? extractPptxText;
  const extractXlsx = deps.extractXlsx ?? extractXlsxText;
  const extractCsv = deps.extractCsv ?? extractCsvText;
  const extractHtml = deps.extractHtml ?? extractHtmlDocText;

  async function fallbackBuiltinPdf(
    input: { filePath: string; fullPath: string; buffer: Buffer; abort?: AbortSignal },
    fallbackNote?: string,
  ): Promise<ParseDocumentResult> {
    if (input.abort?.aborted) {
      return { ok: false, reason: 'parse-failed', kind: 'pdf', error: '已停止等待文档解析。' };
    }
    let pdfLayer: Awaited<ReturnType<typeof extractPdfTextLayer>>;
    try {
      pdfLayer = await extractPdf(input.buffer);
    } catch (err) {
      const prefix = fallbackNote
        ? '本地 MinerU 运行时未就绪，且内置 PDF 解析失败：'
        : 'PDF 解析失败：';
      return {
        ok: false,
        reason: 'parse-failed',
        kind: 'pdf',
        error: `${prefix}${errMsg(err)}（文件可能已损坏）`,
      };
    }

    const baseNotes = fallbackNote ? [fallbackNote] : [];
    if (!pdfLayer.isScannedCandidate && pdfLayer.text.trim().length > 0) {
      return {
        ok: true,
        kind: 'pdf',
        via: 'builtin-pdfjs',
        content: pdfLayer.text,
        pages: pdfLayer.pages,
        scannedPages: pdfLayer.scannedPages,
        notes: baseNotes,
      };
    }

    const ocrMessages = formatNativeOcrPdfMessages(effectivePlatform);
    const ocrRes = await ocrPdf(input.buffer, { signal: input.abort, platform: effectivePlatform });
    if (ocrRes && ocrRes.text.trim().length > 0) {
      const processedPages =
        (ocrRes as { pagesProcessed?: number }).pagesProcessed ?? ocrRes.imagesInspected;
      const totalPages = pdfLayer.pages || ocrRes.pagesRecognized;
      const truncated = pdfLayer.pages > processedPages;
      const truncWarning = truncated
        ? formatOcrTruncationWarning(processedPages, pdfLayer.pages)
        : undefined;
      const finalContent = truncWarning ? `${ocrRes.text}\n\n> ${truncWarning}` : ocrRes.text;
      return {
        ok: true,
        kind: 'pdf',
        via: resolveNativeOcrVia(effectivePlatform),
        content: finalContent,
        pages: totalPages,
        scannedPages: pdfLayer.scannedPages,
        notes: [...baseNotes, ocrMessages.ocrNote, ...(truncWarning ? [truncWarning] : [])],
        ...(truncated ? { ocrTruncated: true as const, ocrPagesProcessed: processedPages } : {}),
      };
    }

    return {
      ok: false,
      reason: 'scanned',
      pages: pdfLayer.pages,
      scannedPages: pdfLayer.scannedPages,
      avgCharsPerPage: pdfLayer.avgCharsPerPage,
      notes: baseNotes,
      error: ocrMessages.scannedError,
    };
  }

  async function isMineruEnvUnavailable(errorCode: string): Promise<boolean> {
    if (MINERU_ENV_UNAVAILABLE_ERRORS.has(errorCode)) return true;
    if (errorCode === 'mineru-protection') {
      try {
        const { readDocParserV2View } = await import('@closure/media-research/research/docParserConfigV2');
        const view = readDocParserV2View();
        return view.mode === 'online' && !view.onlineApiKeySet;
      } catch {
        return false;
      }
    }
    return false;
  }

  // MinerU is the default PDF engine; built-in pdfjs-dist + Windows offline OCR
  // seamlessly take over ONLY when MinerU is not ready / unavailable.
  async function parsePdfBranch(input: {
    filePath: string;
    fullPath: string;
    buffer: Buffer;
    abort?: AbortSignal;
  }): Promise<ParseDocumentResult> {
    if (input.abort?.aborted)
      return { ok: false, reason: 'parse-failed', kind: 'pdf', error: '已停止等待文档解析。' };

    if (deps.parseMineruPdf) {
      const mineruRes = await deps.parseMineruPdf(
        projectDir,
        input.filePath,
        input.buffer,
        input.abort,
      );
      if (mineruRes.ok) return mineruRes;
      if (
        input.abort?.aborted ||
        mineruRes.reason === 'scanned' ||
        mineruRes.error === 'waiting-stopped'
      ) {
        return mineruRes;
      }
      if (
        mineruRes.error === 'adult-cloud-upload-blocked' ||
        mineruRes.error === 'showcase-sandbox-cloud-blocked'
      ) {
        const isSandbox = mineruRes.error === 'showcase-sandbox-cloud-blocked';
        const localFallback = await autoParsePdfWithMineru({
          projectDir,
          filePath: input.filePath,
          fileName: path.basename(input.filePath),
          buffer: input.buffer,
          abort: input.abort,
          forceLocalOnly: true,
        });
        const prefix = isSandbox
          ? '00000 示范书沙盒禁止上传在线 MinerU'
          : '成人/R18 受限资料已拦截云端上传';
        if (localFallback.ok) {
          return {
            ...localFallback,
            kind: 'pdf',
            notes: [`${prefix}，已自动降级本地 MinerU 解析。`],
          };
        }
        return fallbackBuiltinPdf(input, `${prefix}，已自动降级内置本地解析。`);
      }
      if (await isMineruEnvUnavailable(mineruRes.error))
        return fallbackBuiltinPdf(input, 'MinerU 当前不可用或等待超时，已自动回退内置解析。');
      return mineruRes;
    }
    const autoRes = await autoParsePdfWithMineru({
      projectDir,
      filePath: input.filePath,
      fileName: path.basename(input.filePath),
      buffer: input.buffer,
      abort: input.abort,
    });
    if (autoRes.ok) return { ...autoRes, kind: 'pdf' };
    if (autoRes.aborted)
      return { ok: false, reason: 'parse-failed', kind: 'pdf', error: '已停止等待文档解析。' };
    return fallbackBuiltinPdf(input, autoRes.fallbackNote);
  }

  // Path safety: project-relative resolve + containment + internal metadata guard (lexical + realpath dual inbox check).
  const fullPath = path.resolve(projectDir, filePath);
  assertWithinProject(projectDir, fullPath);
  const projectRoot = existsSync(projectDir)
    ? realpathSync.native(path.resolve(projectDir))
    : path.resolve(projectDir);
  const resolvedFull = existsSync(fullPath) ? realpathSync.native(fullPath) : fullPath;
  const kernelRel = normalizeComparableRelPath(path.relative(path.resolve(projectDir), fullPath));
  const realKernelRel = normalizeComparableRelPath(path.relative(projectRoot, resolvedFull));
  const isInboxRel = (r: string) =>
    r.startsWith('.closure/inbox/') || r.startsWith('.orison/inbox/');
  if (!isInboxRel(kernelRel) || !isInboxRel(realKernelRel)) {
    assertNotInternalProjectMetadataPath(fullPath, projectDir);
  }

  let fileSize: number;
  try {
    fileSize = (await stat(fullPath)).size;
  } catch {
    return { ok: false, reason: 'missing', error: `文件不存在或无法访问：${filePath}` };
  }
  if (fileSize === 0) {
    return { ok: false, reason: 'empty', error: `文件为空：${filePath}` };
  }

  const kind = classifyDocumentKind(filePath);
  if (kind === 'unsupported') {
    return {
      ok: false,
      reason: 'unsupported',
      kind,
      error: `不支持的文档格式：${path.extname(filePath) || '(无扩展名)'}`,
    };
  }
  // P4: >100MB PDFs are a friendly reject BEFORE reading a single byte.
  if (kind === 'pdf' && fileSize > PARSE_PDF_MAX_BYTES) {
    return {
      ok: false,
      reason: 'too-large-pdf',
      kind,
      bytes: fileSize,
      error: `PDF 过大（${Math.round(fileSize / 1024 / 1024)}MB，超过 ${Math.round(PARSE_PDF_MAX_BYTES / 1024 / 1024)}MB 上限）。请拆分文档，或直接在 MinerU的界面中解析该文件。`,
    };
  }

  let buffer: Buffer;
  try {
    buffer = await readFile(fullPath);
  } catch (err) {
    return { ok: false, reason: 'read-failed', error: `读取文件失败：${errMsg(err)}` };
  }
  // task2（2026-10-22 channel fix，blind4/auditor3）：消费字节指纹在唯一读取 boundary 处计算——
  // 之后所有分支（ok / parse-failed / scanned）拿到的都是同一 buffer 的证明。读取前失败路径不携带
  // 指纹（当前盘上字节≠被消费字节，不得事后补哈希冒充）。
  const sourceByteHash = `sha256:${createHash('sha256').update(buffer).digest('hex')}`;

  try {
    switch (kind) {
      case 'pdf':
        return {
          ...(await parsePdfBranch({ filePath, fullPath, buffer, abort: opts.abort })),
          sourceByteHash,
        };
      case 'docx':
        // Local-first BY DESIGN (module doc): mammoth quality is enough for
        // research text extraction and costs zero network — the endpoint
        // tier stays reserved for PDF (OCR/layout), so it is not tried here.
        try {
          const text = await extractDocx(buffer);
          // CR-014（09-01 CR patch）：docx 空文本守卫——trim 后无内容按 parse-failed
          // 拒。防「空派生 .md 的 sha256('') 跨文件伪命中」：两份不同的空文本文档
          // 哈希相同，会误复用彼此的描述/派生身份。PDF 空文本层已有 scanned 判定
          // （<50 字/页），不动。
          if (!text.trim()) {
            return {
              ok: false,
              reason: 'parse-failed',
              kind,
              error: '文档无可提取文本',
              sourceByteHash,
            };
          }
          return {
            ok: true,
            content: text,
            via: 'builtin-mammoth',
            kind,
            notes: [],
            sourceByteHash,
          };
        } catch (err) {
          return {
            ok: false,
            reason: 'parse-failed',
            kind,
            error: `DOCX 解析失败：${errMsg(err)}（文件可能已损坏）`,
            sourceByteHash,
          };
        }
      case 'text': {
        const decoded = decodeTextDocumentWithMeta(buffer);
        const nonUtf8 =
          decoded.binarySuspect || decoded.replacementCharRatio > NON_UTF8_SUSPECT_RATIO;
        const notes = nonUtf8
          ? [
              '疑似非 UTF-8 或二进制内容——解码后存在大量替换/控制字符，正文可能乱码；建议检查文件或转存 UTF-8。',
            ]
          : decoded.encoding === 'gb18030'
            ? ['已自动按 GB18030/GBK 准确解码。']
            : [];
        return {
          ok: true,
          content: decoded.text,
          via: 'direct-read',
          kind,
          notes,
          sourceByteHash,
          ...(nonUtf8 ? { nonUtf8: true as const } : {}),
        };
      }
      case 'epub': {
        // Story 10.1 Wave B（design §4.1）：恒本地 jszip（端点档保留给 PDF——epub 无 OCR 面）。
        // 坏档/加密 → 结构化 parse-failed；扫描图 epub → ok + scanned 降级标注（诚实非拒收）；
        // 空文本守卫 mirror docx CR-014（防近空文本冒充成功 + sha256('') 跨文件伪命中）。
        let extraction: EpubTextExtraction;
        try {
          extraction = await extractEpub(buffer);
        } catch (err) {
          return {
            ok: false,
            reason: 'parse-failed',
            kind,
            error: `EPUB 解析失败：${errMsg(err)}（文件可能已损坏或加密）`,
            sourceByteHash,
          };
        }
        if (!extraction.text.trim()) {
          return {
            ok: false,
            reason: 'parse-failed',
            kind,
            error: 'EPUB 无可提取文本',
            sourceByteHash,
          };
        }
        const notes = [...extraction.notes];
        if (extraction.kind === 'scanned') {
          notes.push(
            `EPUB 疑似扫描图版本（${extraction.documents} 个文档平均 ${Math.round(extraction.avgCharsPerDoc)} 字符/个，低于 ${SCANNED_PAGE_CHAR_THRESHOLD} 判定阈值）——正文以图片为主，文本内容可能严重缺失。`,
          );
        }
        return {
          ok: true,
          content: extraction.text,
          via: 'builtin-epub',
          kind,
          notes,
          sourceByteHash,
          ...(extraction.kind === 'scanned' ? { scanned: true as const } : {}),
        };
      }
      case 'pptx': {
        try {
          const extraction = await extractPptx(buffer);
          if (!extraction.text.trim()) {
            return {
              ok: false,
              reason: 'parse-failed',
              kind,
              error: 'PPTX 无可提取文本',
              sourceByteHash,
            };
          }
          return {
            ok: true,
            content: extraction.text,
            via: 'builtin-pptx',
            kind,
            pages: extraction.slides,
            notes: extraction.notes,
            sourceByteHash,
          };
        } catch (err) {
          return {
            ok: false,
            reason: 'parse-failed',
            kind,
            error: `PPTX 解析失败：${errMsg(err)}（文件可能已损坏）`,
            sourceByteHash,
          };
        }
      }
      case 'xlsx': {
        try {
          const extraction = await extractXlsx(buffer);
          if (!extraction.text.trim()) {
            return {
              ok: false,
              reason: 'parse-failed',
              kind,
              error: 'XLSX 无可提取文本',
              sourceByteHash,
            };
          }
          return {
            ok: true,
            content: extraction.text,
            via: 'builtin-xlsx',
            kind,
            notes: extraction.notes,
            sourceByteHash,
          };
        } catch (err) {
          return {
            ok: false,
            reason: 'parse-failed',
            kind,
            error: `XLSX 解析失败：${errMsg(err)}（文件可能已损坏）`,
            sourceByteHash,
          };
        }
      }
      case 'csv': {
        const decoded = decodeTextDocumentWithMeta(buffer);
        const nonUtf8 =
          decoded.binarySuspect || decoded.replacementCharRatio > NON_UTF8_SUSPECT_RATIO;
        const notes = nonUtf8
          ? ['疑似非 UTF-8 或二进制内容——表格可能出现乱码；建议检查文件或转存 UTF-8。']
          : decoded.encoding === 'gb18030'
            ? ['已自动按 GB18030/GBK 准确解码。']
            : [];
        const content = extractCsv(buffer, { fileName: filePath });
        if (!content.trim())
          return {
            ok: false,
            reason: 'parse-failed',
            kind,
            error: 'CSV/TSV 无可提取文本',
            sourceByteHash,
          };
        return {
          ok: true,
          content,
          via: 'builtin-csv',
          kind,
          notes,
          sourceByteHash,
          ...(nonUtf8 ? { nonUtf8: true as const } : {}),
        };
      }
      case 'html': {
        const decoded = decodeTextDocumentWithMeta(buffer);
        const nonUtf8 =
          decoded.binarySuspect || decoded.replacementCharRatio > NON_UTF8_SUSPECT_RATIO;
        const notes = nonUtf8
          ? ['疑似非 UTF-8 或二进制内容——正文可能出现乱码；建议检查文件或转存 UTF-8。']
          : decoded.encoding === 'gb18030'
            ? ['已自动按 GB18030/GBK 准确解码。']
            : [];
        try {
          const content = await extractHtml(buffer);
          if (!content.trim())
            return {
              ok: false,
              reason: 'parse-failed',
              kind,
              error: 'HTML 无可提取文本',
              sourceByteHash,
            };
          return {
            ok: true,
            content,
            via: 'builtin-html',
            kind,
            notes,
            sourceByteHash,
            ...(nonUtf8 ? { nonUtf8: true as const } : {}),
          };
        } catch (err) {
          return {
            ok: false,
            reason: 'parse-failed',
            kind,
            error: `HTML 解析失败：${errMsg(err)}`,
            sourceByteHash,
          };
        }
      }
      case 'image': {
        const recognized = await ocrImage(fullPath, {
          signal: opts.abort,
          platform: effectivePlatform,
        });
        if (!recognized || !recognized.trim()) {
          return {
            ok: false,
            reason: 'parse-failed',
            kind,
            error: formatNativeOcrPdfMessages(effectivePlatform).emptyImageError,
            sourceByteHash,
          };
        }
        return {
          ok: true,
          content: recognized,
          via: resolveNativeOcrVia(effectivePlatform),
          kind,
          notes: [],
          sourceByteHash,
        };
      }
      default:
        return {
          ok: false,
          reason: 'parse-failed',
          kind,
          error: `不支持的文档格式：${kind}`,
          sourceByteHash,
        };
    }
  } catch (err) {
    // Belt-and-suspenders (R8): branch helpers never throw, but an
    // unforeseen failure must still degrade to a friendly result.
    getLogger().warn({ err: errMsg(err), filePath }, 'parse_document: unexpected failure');
    return {
      ok: false,
      reason: 'parse-failed',
      kind,
      error: `解析失败：${errMsg(err)}`,
      sourceByteHash,
    };
  }
}

// ── Tool handler（共享内核的首个消费者；叠加双轨、防剧透与内部元数据门禁）──

const PARSE_DOC_ACCESS_DENIED_OUTPUT =
  '当前阅读范围或分级轨道不允许解析该文档。请确认阅读范围与权限后重试。';

function buildAccessDeniedOutput(filePath: string): ToolExecuteResponse {
  return {
    title: `parse_document: ${filePath.slice(0, 40)}`,
    output: PARSE_DOC_ACCESS_DENIED_OUTPUT,
    metadata: {
      ok: false,
      reason: 'parse-document-access-denied',
      error: 'parse-document-access-denied',
      readContextStatus: 'unavailable',
    },
  };
}

async function evaluateParseDocScope(
  projectDir: string,
  fullPath: string,
  readContext: NativeReadContext | undefined,
) {
  const projectRoot = existsSync(projectDir)
    ? realpathSync.native(path.resolve(projectDir))
    : path.resolve(projectDir);
  const resolvedPath = existsSync(fullPath) ? realpathSync.native(fullPath) : fullPath;
  const chapterId = chapterIdOfChapterFilePath(resolvedPath, projectRoot);
  const managed = isManagedProjectDocumentPath(resolvedPath);
  const lexicalRel = normalizeComparableRelPath(path.relative(path.resolve(projectDir), fullPath));
  const realRel = normalizeComparableRelPath(path.relative(projectRoot, resolvedPath));
  const trackDecision = resolveProjectEffectiveRatingTrack(projectDir, { readContext });
  const allowAdult = trackDecision.allowAdult;
  const isBounded = readContext?.h.kind === 'chapter-bounded';
  let adultKeys: Set<string> | undefined;
  let adultVisualKeys: Set<string> | undefined;
  const getProjectFn = (() => {
    try {
      return typeof projectRepoMod.getProject === 'function'
        ? projectRepoMod.getProject
        : undefined;
    } catch {
      return undefined;
    }
  })();
  const listProjectsFn = (() => {
    try {
      return typeof projectRepoMod.listProjects === 'function'
        ? projectRepoMod.listProjects
        : undefined;
    } catch {
      return undefined;
    }
  })();
  const dbDeps = getProjectFn
    ? {
        getDb,
        getProject: getProjectFn,
        listProjects: listProjectsFn,
        warn: (m: Record<string, unknown>, msg: string) => getLogger().warn(m, msg),
      }
    : undefined;
  const isAdultRestricted = (): boolean => {
    if (allowAdult) return false;
    if (
      chapterId &&
      shouldExcludeChapterFromTrack(
        buildProjectChapterTrackMap(projectDir).get(chapterId),
        trackDecision.track,
      )
    )
      return true;
    return isProjectFileAdultRestricted({
      projectDir,
      projectRoot,
      fullPath,
      resolvedPath,
      getAdultMaterialKeys: () =>
        (adultKeys ??= dbDeps
          ? collectProjectAdultMaterialRelKeys(projectDir, projectRoot, dbDeps)
          : new Set()),
      getAdultVisualKeys: () =>
        (adultVisualKeys ??= dbDeps
          ? collectProjectAdultVisualAssetRelKeys(projectDir, projectRoot, dbDeps)
          : new Set()),
    });
  };
  const isChapterInHorizon = async (chId: string): Promise<boolean> => {
    const [
      { computeChapterGateFromReadContext },
      { enrichFactsWithEpisodeRefs },
      { readReadContextProjectFacts },
    ] = await Promise.all([
      import('./closureHandlers'),
      import('../../db/narrativeReadQualification'),
      import('@closure/storage-engine/fs/readContextProjectFacts'),
    ]);
    const gate = computeChapterGateFromReadContext(
      readContext!,
      enrichFactsWithEpisodeRefs(projectDir, readReadContextProjectFacts(projectDir)) ?? {
        episodeOutlines: undefined,
        novelChapters: undefined,
      },
      { projectDir },
    );
    return gate.allowedChapterIds === undefined || gate.allowedChapterIds.includes(chId);
  };
  // Static reference directories (`materials/`, `research/`, `references/`) carry
  // external/author reference docs with zero future-chapter spoiler risk, so cold-start
  // 0-chapter projects (`h.kind === 'unavailable'`) can read them (dual-track R18 still enforced).
  const isStaticReferenceDir =
    !chapterId &&
    !managed &&
    /^(?:materials|research|references)\//.test(lexicalRel) &&
    /^(?:materials|research|references)\//.test(realRel);
  if (readContext) {
    if (readContext.pov.kind === 'character')
      return { allowed: false, allowAdult, stripAuthorOnly: true, chapterId };
    if (readContext.h.kind === 'unavailable') {
      if (isStaticReferenceDir && readContext.pov.kind !== 'reader') {
        return { allowed: !isAdultRestricted(), allowAdult, stripAuthorOnly: false, chapterId };
      }
      return { allowed: false, allowAdult, stripAuthorOnly: true, chapterId };
    }
    if (readContext.pov.kind === 'reader')
      return {
        allowed: Boolean(
          isBounded && chapterId && !isAdultRestricted() && (await isChapterInHorizon(chapterId)),
        ),
        allowAdult,
        stripAuthorOnly: true,
        chapterId,
      };
    if (managed && (isBounded || !allowAdult))
      return { allowed: false, allowAdult, stripAuthorOnly: false, chapterId };
    if (chapterId)
      return {
        allowed: !isAdultRestricted() && (!isBounded || (await isChapterInHorizon(chapterId))),
        allowAdult,
        stripAuthorOnly: false,
        chapterId,
      };
    if (
      isBounded &&
      !/^(?:materials|research|references|inbox)\//.test(realRel) &&
      realRel !== 'settings/writing-rules.json'
    )
      return { allowed: false, allowAdult, stripAuthorOnly: false, chapterId };
    return { allowed: !isAdultRestricted(), allowAdult, stripAuthorOnly: false, chapterId };
  }
  return {
    allowed:
      !chapterId &&
      !managed &&
      !lexicalRel.startsWith('settings/') &&
      !realRel.startsWith('settings/') &&
      !isAdultRestricted(),
    allowAdult,
    stripAuthorOnly: false,
    chapterId,
  };
}

/**
 * Prefer already-derived Markdown under `materials/.derived/<stem>.md` (including
 * nested subpaths and EPUB/PDF/DOCX derived Markdown) whenever the derived file
 * exists and is at least as fresh as the source file.
 */
async function tryReadDerivedMaterialMarkdown(
  projectDir: string,
  filePath: string,
  fullPath: string,
): Promise<{ content: string; derivedRelPath: string; kind: DocumentKind } | null> {
  const relPosix = normalizeComparableRelPath(path.relative(path.resolve(projectDir), fullPath));
  if (!relPosix.startsWith('materials/') || relPosix.startsWith('materials/.derived/')) return null;

  const relInMaterials = relPosix.slice('materials/'.length);
  if (!relInMaterials) return null;
  const dir = path.posix.dirname(relInMaterials);
  const rawStem = path.posix.basename(relInMaterials, path.posix.extname(relInMaterials));
  const sanitizedStem = sanitizeDiskName(rawStem) || 'untitled';
  const candidates =
    dir === '.'
      ? [
          `materials/.derived/${sanitizedStem}.md`,
          ...(rawStem !== sanitizedStem ? [`materials/.derived/${rawStem}.md`] : []),
        ]
      : [
          `materials/.derived/${dir}/${sanitizedStem}.md`,
          `materials/.derived/${sanitizedStem}.md`,
          ...(rawStem !== sanitizedStem
            ? [`materials/.derived/${dir}/${rawStem}.md`, `materials/.derived/${rawStem}.md`]
            : []),
        ];

  let sourceMtimeMs: number | undefined;
  try {
    sourceMtimeMs = (await stat(fullPath)).mtimeMs;
  } catch {
    return null;
  }

  for (const candidateRel of candidates) {
    const derivedAbs = path.resolve(projectDir, candidateRel);
    try {
      assertWithinProject(projectDir, derivedAbs);
      if (!existsSync(derivedAbs)) continue;
      const derivedStat = await stat(derivedAbs);
      if (!derivedStat.isFile() || derivedStat.size === 0) continue;
      if (sourceMtimeMs !== undefined && derivedStat.mtimeMs + 1 < sourceMtimeMs) continue;
      const content = await readFile(derivedAbs, 'utf-8');
      if (!content.trim()) continue;
      const kind = classifyDocumentKind(filePath);
      return {
        content,
        derivedRelPath: candidateRel,
        kind: kind === 'unsupported' ? 'text' : kind,
      };
    } catch {
      // Ignore inaccessible candidate and continue checking.
    }
  }
  return null;
}

export function createParseDocumentHandler(deps: ParseDocumentHandlerDeps = {}): ToolHandler {
  return async ({ params, projectDir, abort, readContext }) => {
    const coerced = coerceParseDocParams(params);
    if (!coerced.filePath) {
      return {
        title: 'parse_document',
        output:
          '参数无效，请提供要解析的文档路径（filePath 字符串，项目内相对路径，如 research/设定集.pdf）。',
        metadata: { error: 'invalid-params' },
      };
    }
    const filePath = coerced.filePath;
    const maxChars = coerced.maxChars ?? PARSE_DOC_DEFAULT_MAX_CHARS;
    const fullPath = path.resolve(projectDir, filePath);
    assertWithinProject(projectDir, fullPath);
    assertNotInternalProjectMetadataPath(fullPath, projectDir);
    const scope = await evaluateParseDocScope(projectDir, fullPath, readContext);
    if (!scope.allowed) return buildAccessDeniedOutput(filePath);

    // Prefer fresh derived Markdown under `materials/.derived/` (incl. EPUB/DOCX/PDF)
    const derived = await tryReadDerivedMaterialMarkdown(projectDir, filePath, fullPath);
    if (derived) {
      const sanitizeOpts = {
        stripAuthorOnly: scope.stripAuthorOnly,
        stripAdultOnly: !scope.allowAdult,
      };
      if (hasRestrictedFrontmatterDocument(derived.content, sanitizeOpts))
        return buildAccessDeniedOutput(filePath);
      const safeContent =
        sanitizeOpts.stripAdultOnly || sanitizeOpts.stripAuthorOnly
          ? stripRestrictedTextBlocks(derived.content, sanitizeOpts)
          : derived.content;
      return buildSuccess({
        filePath,
        via: 'direct-read',
        content: safeContent,
        maxChars,
        kind: derived.kind,
        notes: [`已优先直读派生 Markdown（${derived.derivedRelPath}），跳过重复二进制解析。`],
        offset: coerced.offset,
        focus: coerced.focus,
        pageRange: coerced.pageRange,
      });
    }

    const result = await parseDocumentToMarkdown(projectDir, filePath, deps, { abort });
    if (result.ok) {
      let effectiveAllowAdult = scope.allowAdult;
      if (effectiveAllowAdult && scope.chapterId) {
        effectiveAllowAdult = resolveProjectEffectiveRatingTrack(projectDir, {
          targetChapterId: scope.chapterId,
        }).allowAdult;
      }
      const sanitizeOpts = {
        stripAuthorOnly: scope.stripAuthorOnly,
        stripAdultOnly: !effectiveAllowAdult,
      };
      if (hasRestrictedFrontmatterDocument(result.content, sanitizeOpts))
        return buildAccessDeniedOutput(filePath);
      const safeContent =
        sanitizeOpts.stripAdultOnly || sanitizeOpts.stripAuthorOnly
          ? stripRestrictedTextBlocks(result.content, sanitizeOpts)
          : result.content;
      return buildSuccess({
        filePath,
        via: result.via,
        content: safeContent,
        maxChars,
        kind: result.kind,
        pages: result.pages,
        scannedPages: result.scannedPages,
        notes: result.notes,
        ocrTruncated: result.ocrTruncated,
        ocrPagesProcessed: result.ocrPagesProcessed,
        offset: coerced.offset,
        focus: coerced.focus,
        pageRange: coerced.pageRange,
      });
    }
    if (result.reason === 'scanned') {
      return buildScannedOutput({
        filePath,
        pages: result.pages,
        scannedPages: result.scannedPages,
        avgCharsPerPage: result.avgCharsPerPage,
        notes: result.notes,
        platform: deps.platform,
      });
    }
    const extra: Record<string, unknown> | undefined =
      result.kind !== undefined || result.bytes !== undefined
        ? {
            ...(result.kind !== undefined ? { kind: result.kind } : {}),
            ...(result.bytes !== undefined ? { bytes: result.bytes } : {}),
          }
        : undefined;
    return buildFailureOutput(filePath, result.error, extra);
  };
}

// Default handler wired into toolExecution (id aligns with the agent-side
// remoteToolProxy registration in agent/src/tool/builtin.ts).
export const parseDocumentHandler: ToolHandler = createParseDocumentHandler();

// ═══════════════════════════════════════════════════════════════════
// A 波 09-01：inbox 附件 IPC（design §1.2 预解析 + §1.2c 哈希身份）
// ═══════════════════════════════════════════════════════════════════

/** 附件 preview 截取长度（单行化后开头 ~200 字，R1.2b）。 */
export const INBOX_PREVIEW_MAX_CHARS = 200;

// ── IPC 载荷契约（canonical 类型源 = shared-contracts `ipc.ts`；本段为 shell 侧
//    手动 keep-in-sync 镜像，preload/index.ts 直接 import canonical 类型（无本地镜像））──

export interface ParseInboxDocInput {
  projectPath: string;
  /** inbox/ 内项目相对路径（docx/pdf 预解析派生 .md；txt/md preview-only）。 */
  filePath: string;
}

export type ParseInboxDocResult =
  | { ok: true; markdownPath: string; preview: string; via: ParseDocVia; notes: string[] }
  | { ok: false; error: string; kind?: 'scanned' };

export interface ResolveInboxAttachmentInput {
  projectPath: string;
  filePath: string;
}

export interface ResolveInboxAttachmentOk {
  ok: true;
  /** `sha256:<hex>`——内容身份（派生 .md 优先，txt/md 原件）。 */
  contentHash: string;
  /** 原件 mtime（epoch ms）——附件携带 fileMtime 供 staleness 判定。 */
  mtime: number;
  preview: string;
  /** 命中缓存的描述；fresh 未生成时缺省。 */
  description?: string;
  /** 描述生成时间（epoch ms）＝sidecar 条目 generatedAt。 */
  describedAt?: number;
  /** 附件指针指向的材料路径（docx/pdf = 派生 .md；txt/md = 原件）。 */
  derivedPath: string;
  reused: 'exact' | 'similar' | false;
  /** 解析备注透传（CR-010）：非 UTF-8 转换提示等；无备注时省略。 */
  notes?: string[];
}

export type ResolveInboxAttachmentResult =
  ResolveInboxAttachmentOk | { ok: false; error: string; kind?: 'scanned' };

export interface StoreAttachmentDescriptionInput {
  projectPath: string;
  filePath: string;
  /** LLM 生成的一句话定性（UI 侧生成完毕后回写落缓存）。 */
  description: string;
  /** 描述生成时所见 mtime（= resolve 返回的 mtime）——TOCTOU 守卫（CR-013）；
   *  缺省 = 守卫不启用。 */
  capturedMtime?: number;
}

export type StoreAttachmentDescriptionResult =
  { ok: true; contentHash: string } | { ok: false; error: string };

export interface InboxAttachmentIpcHandlers {
  parseInboxDoc: (
    input: ParseInboxDocInput,
    event?: IpcMainInvokeEvent,
  ) => Promise<ParseInboxDocResult>;
  resolveInboxAttachment: (
    input: ResolveInboxAttachmentInput,
    event?: IpcMainInvokeEvent,
  ) => Promise<ResolveInboxAttachmentResult>;
  storeAttachmentDescription: (
    input: StoreAttachmentDescriptionInput,
    event?: IpcMainInvokeEvent,
  ) => Promise<StoreAttachmentDescriptionResult>;
}

export interface InboxAttachmentIpcDeps extends ParseDocumentHandlerDeps {
  /** 时钟注入（generatedAt 可测）。 */
  now?: () => number;
  /** file:changed 通知注入（默认 notifyUI；测试用 spy）。 */
  notify?: (event: { type: 'file:changed'; projectPath: string; path: string }) => void;
}

// ── 内部 helper ──

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sha256Content(content: string): string {
  return `sha256:${createHash('sha256').update(content, 'utf-8').digest('hex')}`;
}

/** 项目相对路径统一 posix 斜杠（IPC 出参/事件路径形态）。 */
function toRelPosix(rel: string): string {
  return rel.split(path.sep).join('/');
}

/** preview：内容开头 ~200 字单行化；非 UTF-8 高替率时抑制（''——不喂乱码，提示走 notes）。 */
function buildPreview(content: string, nonUtf8: boolean): string {
  if (nonUtf8) return '';
  return content.replace(/\s+/g, ' ').trim().slice(0, INBOX_PREVIEW_MAX_CHARS);
}

/** 附件材料（resolve / store / parse 三 IPC 的共同中间态）。 */
type InboxMaterial =
  | {
      ok: true;
      kind: 'pdf' | 'docx' | 'text' | 'pptx' | 'xlsx' | 'csv' | 'html' | 'image';
      via: ParseDocVia | undefined;
      content: string;
      preview: string;
      notes: string[];
      mtimeMs: number;
      /** 附件指针指向的材料路径（非直读格式 = 派生 .md；txt/md = 原件）。 */
      pointerRelPath: string;
      originalRelPath: string;
      derivedOf: string | null;
    }
  | { ok: false; error: string; kind?: 'scanned' };

/** 把内核结果映射成 IPC 失败形态（scanned 续接 UI 指引文案）。 */
function mapCoreFailure(
  result: Extract<ParseDocumentResult, { ok: false }>,
  platform: NodeJS.Platform = process.platform,
): { ok: false; error: string; kind?: 'scanned' } {
  if (result.reason === 'scanned') {
    const isWin32 = platform === 'win32';
    return {
      ok: false,
      kind: 'scanned',
      error: isWin32
        ? `${result.error}建议在「设置 → 联网研究」启用本地 MinerU 或配置在线 MinerU API，` +
          '或将 PDF 页面截图交给识图模型识别；原件已保留在项目中。'
        : `${result.error}建议在「设置 → 联网研究」配置在线 MinerU API，` +
          '或配置视觉模型将 PDF 页面截图交给识图工具识别；原件已保留在项目中。',
    };
  }
  return { ok: false, error: result.error };
}

/**
 * 派生附件材料：txt/md = preview-only 直读原件（不写派生 .md）；docx/pdf/pptx/xlsx/csv/html/image =
 * 解析全量文本写 `inbox 旁同名 .md`（atomicWrite）+ 写盘后 notifyUI
 * `file:changed`（复查 M4——树确定性刷新，不依赖平台 watcher 差异）。
 * 派生目标已存在时先过 CR-005 覆盖守卫（溯源在案 + 内容回声，见写盘段注释）。
 *
 * `reparseStaleOnly`：resolve/store 走「派生件新鲜即读盘」（原件 mtime ≤ 派生
 * .md mtime 时不重解析，纯代码廉价路径）；parse-inbox-doc 传 false（上传进件
 * 即时解析，总是走内核 + 写盘）。
 */
async function deriveInboxMaterial(
  projectDir: string,
  filePath: string,
  deps: ParseDocumentHandlerDeps,
  opts: {
    reparseStaleOnly: boolean;
    notify: (event: { type: 'file:changed'; projectPath: string; path: string }) => void;
  },
): Promise<InboxMaterial> {
  const kind = classifyDocumentKind(filePath);
  if (kind === 'unsupported') {
    return {
      ok: false,
      error: `不支持的附件格式：${path.extname(filePath) || '(无扩展名)'}（支持 TXT / MD / DOCX / PDF / PPTX / XLSX / CSV / TSV / HTML）`,
    };
  }
  if (kind === 'epub') {
    // Story 10.1 Wave B：解析内核已支持 epub，但 inbox 附件白名单维持 09-01 契约
    // ——epub 的消费面是材料管线（materials/ 车道），不在对话框附件。
    return {
      ok: false,
      error:
        '不支持的附件格式：.epub（支持 TXT / MD / DOCX / PDF / PPTX / XLSX / CSV / TSV / HTML；EPUB 请放入 materials/ 材料目录）',
    };
  }

  const fullPath = path.resolve(projectDir, filePath);
  assertWithinProject(projectDir, fullPath);

  let mtimeMs: number;
  try {
    mtimeMs = (await stat(fullPath)).mtimeMs;
  } catch {
    return { ok: false, error: `文件不存在或无法访问：${filePath}` };
  }

  const originalRel = toRelPosix(filePath);

  if (kind === 'text') {
    // preview-only：直挂原件指针，不写派生 .md、不发事件。
    const result = await parseDocumentToMarkdown(projectDir, filePath, deps);
    if (!result.ok) return mapCoreFailure(result, deps.platform);
    return {
      ok: true,
      kind,
      via: result.via,
      content: result.content,
      preview: buildPreview(result.content, result.nonUtf8 === true),
      notes: result.notes,
      mtimeMs,
      pointerRelPath: originalRel,
      originalRelPath: originalRel,
      derivedOf: null,
    };
  }

  // pdf/docx：派生 .md = 同目录同名（去扩展名 + .md）。
  const ext = path.extname(filePath);
  const derivedRel = toRelPosix(filePath.slice(0, filePath.length - ext.length) + '.md');
  const derivedFull = path.resolve(projectDir, derivedRel);
  assertWithinProject(projectDir, derivedFull);

  if (opts.reparseStaleOnly && kind !== 'pdf' && existsSync(derivedFull)) {
    let derivedMtimeMs: number | undefined;
    try {
      derivedMtimeMs = (await stat(derivedFull)).mtimeMs;
    } catch {
      derivedMtimeMs = undefined;
    }
    if (derivedMtimeMs !== undefined && mtimeMs <= derivedMtimeMs) {
      // 派生件新鲜：直接读盘（原件未动过，零解析成本；via 不再可知——resolve
      // 契约不含 via，只有总是走内核的 parse-inbox-doc 会回填它）。
      try {
        const content = await readFile(derivedFull, 'utf-8');
        return {
          ok: true,
          kind,
          via: undefined,
          content,
          preview: buildPreview(content, false),
          notes: [],
          mtimeMs,
          pointerRelPath: derivedRel,
          originalRelPath: originalRel,
          derivedOf: originalRel,
        };
      } catch {
        // 读盘失败（罕见）→ 落到重解析路径重建派生件。
      }
    }
  }

  const result = await parseDocumentToMarkdown(projectDir, filePath, deps);
  if (!result.ok) return mapCoreFailure(result, deps.platform);

  // CR-005：派生目标已存在仅可验证为本原件派生才允许覆写；写盘段纳入 withProjectLock 串行化。
  const writeOutcome = await withProjectLock(
    projectDir,
    async (): Promise<{ ok: true; written: boolean } | { ok: false; error: string }> => {
      if (existsSync(derivedFull)) {
        const existing = await readFile(derivedFull, 'utf-8').catch(() => null);
        if (existing === result.content) {
          result.assertCurrent?.();
          return { ok: true, written: false };
        }
        const existingHash = existing !== null ? sha256Content(existing) : null;
        const verified =
          existingHash !== null &&
          loadAttachmentMeta(projectDir).entries.some(
            (e) => e.derivedOf === originalRel && e.contentHash === existingHash,
          );
        if (!verified) {
          return {
            ok: false,
            error:
              `派生文件 ${derivedRel} 已存在，且无法确认它是本附件的解析产物` +
              '（描述缓存无该原件的派生记录，或该文件内容已被手动修改）。为防止覆盖已有文件已拒绝写入——' +
              '请先在文件树中删除或重命名该 .md 后重试。',
          };
        }
      }
      result.assertCurrent?.();
      atomicWriteFileSync(derivedFull, result.content, 'utf-8');
      return { ok: true, written: true };
    },
  );
  if (!writeOutcome.ok) return writeOutcome;
  if (writeOutcome.written)
    opts.notify({ type: 'file:changed', projectPath: projectDir, path: `/${derivedRel}` });
  return {
    ok: true,
    kind,
    via: result.via,
    content: result.content,
    preview: buildPreview(result.content, false),
    notes: result.notes,
    mtimeMs,
    pointerRelPath: derivedRel,
    originalRelPath: originalRel,
    derivedOf: originalRel,
  };
}

function coerceInboxInput(input: unknown): {
  projectPath?: string;
  filePath?: string;
  description?: string;
  capturedMtime?: number;
} {
  if (input === null || typeof input !== 'object') return {};
  const { projectPath, filePath, description, capturedMtime } = input as {
    projectPath?: unknown;
    filePath?: unknown;
    description?: unknown;
    capturedMtime?: unknown;
  };
  return {
    projectPath:
      typeof projectPath === 'string' && projectPath.trim() ? projectPath.trim() : undefined,
    filePath: typeof filePath === 'string' && filePath.trim() ? filePath.trim() : undefined,
    description: typeof description === 'string' ? description.trim() : undefined,
    capturedMtime:
      typeof capturedMtime === 'number' && Number.isFinite(capturedMtime)
        ? capturedMtime
        : undefined,
  };
}

/** inbox 前缀拒收统一错误（CR-005）。 */
const INBOX_ONLY_ERROR = '仅支持 inbox/ 内文件（filePath 需为 inbox/ 下的项目相对路径）。';

/**
 * inbox/ 前缀守卫（CR-005，09-01 CR patch）：剥前导斜杠、反斜杠归一后必须落在
 * inbox/ 内。词法归一（posix.normalize）后 `inbox/../x` 一类「带前缀的逃逸」不再
 * 以 inbox/ 开头——同样拒；renderer 传错路径是预期失败（模式 A：ok:false）而非
 * invariant 违反，挡在 assertWithinProject 之前（后者对 IPC 入口退居 belt）。返回
 * 归一后的 posix 相对路径；非 inbox 内返回 null。
 */
function normalizeInboxFilePath(filePath: string): string | null {
  const rel = filePath.replace(/^[\\/]+/, '').replace(/\\/g, '/');
  if (!rel.startsWith('inbox/')) return null;
  const normalized = path.posix.normalize(rel);
  if (!normalized.startsWith('inbox/') || normalized === 'inbox/') return null;
  return normalized;
}

// ── IPC 工厂（deps 注入，零网络可测）──

export function createInboxAttachmentIpc(
  deps: InboxAttachmentIpcDeps = {},
): InboxAttachmentIpcHandlers {
  const now = deps.now ?? (() => Date.now());
  const notify =
    deps.notify ??
    ((event: { type: 'file:changed'; projectPath: string; path: string }) => notifyUI(event));

  return {
    /**
     * `project:parse-inbox-doc`——上传进件即预解析（design D-B eager）：docx/pdf
     * 解析出派生 .md 落盘 + file:changed；txt/md preview-only。maxChars 不截断
     * （落盘材料非上下文，read_file 侧自有限额；端点 8MB 响应闸仍兜）。
     * filePath 强制 inbox/ 前缀（CR-005——renderer 传错路径是预期失败，ok:false）。
     */
    async parseInboxDoc(
      rawInput: ParseInboxDocInput,
      event?: IpcMainInvokeEvent,
    ): Promise<ParseInboxDocResult> {
      const input = coerceInboxInput(rawInput);
      if (!input.projectPath || !input.filePath) {
        return {
          ok: false,
          error: '参数无效：需要 projectPath 与 filePath（inbox 内项目相对路径）。',
        };
      }
      assertSenderBoundToProject(event, {
        projectDir: input.projectPath,
        channel: 'project:parse-inbox-doc',
      });
      assertWritableSafePath(input.projectPath);
      const inboxPath = normalizeInboxFilePath(input.filePath);
      if (!inboxPath) return { ok: false, error: INBOX_ONLY_ERROR };
      const material = await deriveInboxMaterial(input.projectPath, inboxPath, deps, {
        reparseStaleOnly: false,
        notify,
      });
      if (!material.ok) return material;
      return {
        ok: true,
        markdownPath: material.pointerRelPath,
        preview: material.preview,
        via: material.via ?? 'direct-read',
        notes: material.notes,
      };
    },

    /** `project:resolve-inbox-attachment`——挂附件协议（mtime 重解析 + exact/similar/fresh，全程过锁）。 */
    async resolveInboxAttachment(
      rawInput: ResolveInboxAttachmentInput,
      event?: IpcMainInvokeEvent,
    ): Promise<ResolveInboxAttachmentResult> {
      const input = coerceInboxInput(rawInput);
      if (!input.projectPath || !input.filePath) {
        return {
          ok: false,
          error: '参数无效：需要 projectPath 与 filePath（inbox 内项目相对路径）。',
        };
      }
      assertSenderBoundToProject(event, {
        projectDir: input.projectPath,
        channel: 'project:resolve-inbox-attachment',
      });
      assertWritableSafePath(input.projectPath);
      const inboxPath = normalizeInboxFilePath(input.filePath);
      if (!inboxPath) return { ok: false, error: INBOX_ONLY_ERROR };
      const projectPath = input.projectPath;
      const material = await deriveInboxMaterial(projectPath, inboxPath, deps, {
        reparseStaleOnly: true,
        notify,
      });
      if (!material.ok) return material;

      const contentHash = sha256Content(material.content);
      const sample = material.content.slice(0, ATTACHMENT_SAMPLE_MAX_CHARS);

      const hit = await withProjectLock(projectPath, () =>
        withAttachmentMetaLock(projectPath, () => {
          const meta = loadAttachmentMeta(projectPath);
          const exact = findExactEntry(meta.entries, contentHash);
          if (exact) {
            exact.lastSeenPath = material.originalRelPath;
            if (material.derivedOf !== null) exact.derivedOf = material.derivedOf;
            saveAttachmentMeta(projectPath, meta);
            return {
              reused: 'exact' as const,
              description: exact.description,
              describedAt: exact.generatedAt,
            };
          }
          const similar = findSimilarEntry(meta.entries, sample);
          if (similar) {
            similar.contentHash = contentHash;
            similar.sample = sample;
            similar.lastSeenPath = material.originalRelPath;
            if (material.derivedOf !== null) similar.derivedOf = material.derivedOf;
            saveAttachmentMeta(projectPath, meta);
            return {
              reused: 'similar' as const,
              description: similar.description,
              describedAt: similar.generatedAt,
            };
          }
          return { reused: false as const };
        }),
      );

      return {
        ok: true,
        contentHash,
        mtime: material.mtimeMs,
        preview: material.preview,
        ...(hit.reused !== false && hit.description ? { description: hit.description } : {}),
        ...(hit.reused !== false && hit.describedAt ? { describedAt: hit.describedAt } : {}),
        derivedPath: material.pointerRelPath,
        reused: hit.reused,
        ...(material.notes.length > 0 ? { notes: material.notes } : {}),
      };
    },

    /** `project:store-attachment-description`——fresh 描述回写（现算 hash + capturedMtime 守卫 + 全程过锁）。 */
    async storeAttachmentDescription(
      rawInput: StoreAttachmentDescriptionInput,
      event?: IpcMainInvokeEvent,
    ): Promise<StoreAttachmentDescriptionResult> {
      const input = coerceInboxInput(rawInput);
      if (!input.projectPath || !input.filePath || !input.description) {
        return { ok: false, error: '参数无效：需要 projectPath、filePath 与非空 description。' };
      }
      assertSenderBoundToProject(event, {
        projectDir: input.projectPath,
        channel: 'project:store-attachment-description',
      });
      assertWritableSafePath(input.projectPath);
      const inboxPath = normalizeInboxFilePath(input.filePath);
      if (!inboxPath) return { ok: false, error: INBOX_ONLY_ERROR };
      const projectPath = input.projectPath;
      const description = input.description;
      const material = await deriveInboxMaterial(projectPath, inboxPath, deps, {
        reparseStaleOnly: true,
        notify,
      });
      if (!material.ok) return { ok: false, error: material.error };

      if (input.capturedMtime !== undefined && material.mtimeMs > input.capturedMtime) {
        return { ok: false, error: '文件已变更，描述已过时' };
      }

      const contentHash = sha256Content(material.content);
      const saved = await withProjectLock(projectPath, () =>
        withAttachmentMetaLock(projectPath, () => {
          const meta = loadAttachmentMeta(projectPath);
          const existing = findExactEntry(meta.entries, contentHash);
          if (existing) {
            existing.description = description;
            existing.generatedAt = now();
            existing.lastSeenPath = material.originalRelPath;
            existing.sample = material.content.slice(0, ATTACHMENT_SAMPLE_MAX_CHARS);
          } else {
            meta.entries.push({
              contentHash,
              lastSeenPath: material.originalRelPath,
              derivedOf: material.derivedOf,
              description,
              generatedAt: now(),
              sample: material.content.slice(0, ATTACHMENT_SAMPLE_MAX_CHARS),
            });
          }
          return saveAttachmentMeta(projectPath, meta);
        }),
      );
      if (!saved) {
        return {
          ok: false,
          error: '附件描述缓存写入失败（缓存可再生，重新挂载附件时会重新生成描述）。',
        };
      }
      return { ok: true, contentHash };
    },
  };
}

/** 注册三只 inbox 附件 IPC（registerAllIpc 恰调一次）。 */
export function registerInboxAttachmentIpc(): void {
  const handlers = createInboxAttachmentIpc();
  const domain = defineGuardedIpcDomain({ domain: 'project-files', idempotent: false });
  domain.handle('project:parse-inbox-doc', (e, input: unknown) =>
    handlers.parseInboxDoc(input as ParseInboxDocInput, e),
  );
  domain.handle('project:resolve-inbox-attachment', (e, input: unknown) =>
    handlers.resolveInboxAttachment(input as ResolveInboxAttachmentInput, e),
  );
  domain.handle('project:store-attachment-description', (e, input: unknown) =>
    handlers.storeAttachmentDescription(input as StoreAttachmentDescriptionInput, e),
  );
}
registerDbRuntimePorts({
  localMaterialParser: { parseLocalMaterialToMarkdown: parseLocalMaterialToMarkdown as never },
});
