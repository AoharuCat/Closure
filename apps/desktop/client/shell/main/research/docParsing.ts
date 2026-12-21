/**
 * Local document kernels: built-in PDF text layer (`pdfjs-dist` fallback when
 * MinerU is unavailable), DOCX (`mammoth`), EPUB (`jszip` + `node-html-parser`),
 * PPTX/XLSX (`jszip` OOXML), CSV/TSV, HTML (`node-html-parser` + `turndown`),
 * and UTF-8 text.
 */
import { isUtf8 } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseHtml } from 'node-html-parser';
import {
  countReplacementCharRatio,
  decodeFileToUtf8WithMeta,
  isBinarySuspectText,
  type DecodedTextResult,
} from '@closure/shared-contracts/fs/decodeText';

// ── Document-kind dispatch (pure, exported for tests) ──

export type DocumentKind =
  | 'pdf'
  | 'docx'
  | 'text'
  | 'epub'
  | 'pptx'
  | 'xlsx'
  | 'csv'
  | 'html'
  | 'image'
  | 'unsupported';

export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const PPTX_MIME =
  'application/vnd.openxmlformats-officedocument.presentationml.presentation';
export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** EPUB mime（OPC 包；分类与端点无关——epub 恒走内置 jszip 路径，纯代码无网络）。 */
export const EPUB_MIME = 'application/epub+zip';

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp']);
const IMAGE_MIMES: ReadonlySet<string> = new Set(
  'image/png image/jpeg image/webp image/bmp image/x-ms-bmp'.split(' '),
);

/**
 * Map a file name (+ optional declared mime) to the parse dispatch kind.
 * Extension wins over a lying/absent content type — for a local file the name
 * is the more reliable signal; the mime only fills in when known.
 */
export function classifyDocumentKind(fileName: string, mime?: string): DocumentKind {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.pdf') return 'pdf';
  if (ext === '.docx') return 'docx';
  if (ext === '.txt' || ext === '.md' || ext === '.markdown') return 'text';
  if (ext === '.epub') return 'epub';
  if (ext === '.pptx') return 'pptx';
  if (ext === '.xlsx') return 'xlsx';
  if (ext === '.csv' || ext === '.tsv') return 'csv';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';

  const m = (mime ?? '').split(';')[0].trim().toLowerCase();
  if (m === 'application/pdf') return 'pdf';
  if (m === DOCX_MIME) return 'docx';
  if (m === 'text/plain' || m === 'text/markdown') return 'text';
  if (m === EPUB_MIME) return 'epub';
  if (m === PPTX_MIME) return 'pptx';
  if (m === XLSX_MIME) return 'xlsx';
  if (m === 'text/csv' || m === 'text/tab-separated-values') return 'csv';
  if (m === 'text/html' || m === 'application/xhtml+xml') return 'html';
  if (IMAGE_MIMES.has(m)) return 'image';
  return 'unsupported';
}

/** Decode txt/md/csv/html with encoding metadata and post-decode U+FFFD ratio. */
export function decodeTextDocumentWithMeta(buffer: Buffer): DecodedTextResult {
  if (buffer.length === 0)
    return { text: '', encoding: 'utf-8', replacementCharRatio: 0, binarySuspect: false };
  if (!buffer.includes(0x00) && isUtf8(buffer)) {
    const hasBom =
      buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
    const text = hasBom ? buffer.toString('utf-8', 3) : buffer.toString('utf-8');
    const encoding = hasBom ? 'utf-8-bom' : 'utf-8';
    return {
      text,
      encoding,
      replacementCharRatio: countReplacementCharRatio(text),
      binarySuspect: isBinarySuspectText(text, encoding),
    };
  }
  return decodeFileToUtf8WithMeta(buffer);
}

/** Decode txt/md/csv/html with UTF-8 fast path and UTF-16/GBK/GB18030 fallback via `decodeFileToUtf8WithMeta`. */
export function decodeTextDocument(buffer: Buffer): string {
  return decodeTextDocumentWithMeta(buffer).text;
}

/** Replacement-char (U+FFFD) ratio among utf-8-decoded characters. */
export const NON_UTF8_SUSPECT_RATIO = 0.03;

export function utf8ReplacementCharRatio(buffer: Buffer): number {
  const text = buffer.toString('utf-8');
  return text.length === 0 ? 0 : countReplacementCharRatio(text);
}

/** Per-page / whole-document scanned PDF threshold (non-whitespace chars). */
export const SCANNED_PAGE_CHAR_THRESHOLD = 50;
/** Built-in PDF text-layer scanned-document threshold (triggers OCR fallback). */
export const PDF_SCANNED_CHAR_THRESHOLD = 30;

export interface PdfTextLayerExtraction {
  /** Concatenated clean page texts separated by blank lines. */
  text: string;
  /** Total PDF page count. */
  pages: number;
  /** Per-page extracted text (1-to-1 with PDF pages). */
  pageTexts: string[];
  /** Total non-whitespace characters across all pages. */
  totalChars: number;
  /** Average non-whitespace characters per page. */
  avgCharsPerPage: number;
  /** 1-based page numbers whose non-whitespace char count < PDF_SCANNED_CHAR_THRESHOLD. */
  scannedPages: number[];
  /** True when pages === 0 or avgCharsPerPage < PDF_SCANNED_CHAR_THRESHOLD. */
  isScannedCandidate: boolean;
}

export async function readPdfPageCount(
  buffer: Buffer,
): Promise<{ pageCount: number } | { reason: 'pdf-metadata-unavailable' }> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: new Uint8Array(buffer), useSystemFonts: false });
  try {
    const doc = await task.promise;
    return Number.isSafeInteger(doc.numPages) && doc.numPages > 0
      ? { pageCount: doc.numPages }
      : { reason: 'pdf-metadata-unavailable' };
  } catch {
    return { reason: 'pdf-metadata-unavailable' };
  } finally {
    await task.destroy();
  }
}

/**
 * Built-in instant PDF text-layer extraction via `pdfjs-dist`.
 * Accepts a file path or raw bytes (`Buffer` / `Uint8Array`); copies bytes so
 * `pdfjs-dist` worker transfer never detaches the caller's underlying `ArrayBuffer`.
 */
export async function extractPdfTextLayer(
  input: string | Uint8Array | Buffer,
): Promise<PdfTextLayerExtraction> {
  const rawBytes = typeof input === 'string' ? await readFile(input) : input;
  const data = new Uint8Array(rawBytes.byteLength);
  data.set(new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength));

  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data, useSystemFonts: false });
  try {
    const doc = await task.promise;
    const pages = Number.isSafeInteger(doc.numPages) && doc.numPages > 0 ? doc.numPages : 0;
    const pageTexts: string[] = [];
    const scannedPages: number[] = [];
    let totalChars = 0;

    for (let pageNum = 1; pageNum <= pages; pageNum += 1) {
      const page = await doc.getPage(pageNum);
      try {
        const textContent = await page.getTextContent();
        const lines: string[] = [];
        let currentLine = '';
        let lastY: number | null = null;
        let lastEndX: number | null = null;

        for (const rawItem of textContent.items as Array<Record<string, unknown>>) {
          if (typeof rawItem.str !== 'string') continue;
          const str = rawItem.str;
          const transform = Array.isArray(rawItem.transform) ? rawItem.transform : null;
          const x = transform && typeof transform[4] === 'number' ? transform[4] : null;
          const y = transform && typeof transform[5] === 'number' ? transform[5] : null;
          const width = typeof rawItem.width === 'number' ? rawItem.width : 0;
          const fontHeight =
            transform && typeof transform[3] === 'number' && Math.abs(transform[3]) > 0
              ? Math.abs(transform[3])
              : 10;

          if (
            lastY !== null &&
            y !== null &&
            Math.abs(y - lastY) > Math.max(2, fontHeight * 0.45)
          ) {
            const trimmed = currentLine.replace(/[ \t]+$/g, '');
            if (trimmed) lines.push(trimmed);
            currentLine = '';
            lastEndX = null;
          } else if (
            currentLine.length > 0 &&
            str.length > 0 &&
            lastEndX !== null &&
            x !== null &&
            x - lastEndX > fontHeight * 0.35 &&
            !/\s$/.test(currentLine) &&
            !/^\s/.test(str) &&
            /[A-Za-z0-9]$/.test(currentLine) &&
            /^[A-Za-z0-9]/.test(str)
          ) {
            currentLine += ' ';
          }

          currentLine += str;
          if (rawItem.hasEOL === true) {
            const trimmed = currentLine.replace(/[ \t]+$/g, '');
            if (trimmed) lines.push(trimmed);
            currentLine = '';
            lastY = null;
            lastEndX = null;
          } else {
            if (y !== null) lastY = y;
            if (x !== null) lastEndX = x + Math.max(0, width);
          }
        }

        const trailing = currentLine.replace(/[ \t]+$/g, '');
        if (trailing) lines.push(trailing);

        const pageText = lines.join('\n').trim();
        pageTexts.push(pageText);
        const nonWs = pageText.replace(/\s+/g, '').length;
        totalChars += nonWs;
        if (nonWs < PDF_SCANNED_CHAR_THRESHOLD) {
          scannedPages.push(pageNum);
        }
      } finally {
        page.cleanup();
      }
    }

    const avgCharsPerPage = pages > 0 ? totalChars / pages : 0;
    const isScannedCandidate = pages === 0 || avgCharsPerPage < PDF_SCANNED_CHAR_THRESHOLD;
    const text = pageTexts
      .filter((t) => t.length > 0)
      .join('\n\n')
      .trim();

    return {
      text,
      pages,
      pageTexts,
      totalChars,
      avgCharsPerPage,
      scannedPages,
      isScannedCandidate,
    };
  } finally {
    await task.destroy();
  }
}

export const extractPdfText = extractPdfTextLayer;

// ── DOCX (mammoth, local-first — see module doc for the rationale) ──

/**
 * Extract raw text from a DOCX buffer via mammoth `extractRawText`. Dynamic
 * import + default interop mirrors projectMetaIpc.convertDocxToMarkdown
 * (mammoth is CJS; the shim survives both vitest ESM and the built bundle).
 * Throws on a corrupt docx — the handler degrades friendly.
 */
export async function extractDocxText(buffer: Buffer): Promise<string> {
  const mammothMod = await import('mammoth');
  const mammoth = (mammothMod as { default?: unknown }).default ?? mammothMod;
  const { value } = await (
    mammoth as {
      extractRawText: (input: { buffer: Buffer }) => Promise<{ value: string }>;
    }
  ).extractRawText({ buffer });
  return value;
}

// ── EPUB (jszip + node-html-parser, Story 10.1 Wave B / design §4.1) ──

const EPUB_TEXT_MEDIA_TYPES: ReadonlySet<string> = new Set(['application/xhtml+xml', 'text/html']);
const EPUB_KNOWN_NON_TEXT_MEDIA_TYPES: ReadonlySet<string> = new Set(
  'text/css application/x-dtbncx+xml application/oebps-page-map+xml application/smil+xml application/vnd.ms-opentype application/font-woff application/x-font-ttf application/x-font-otf application/x-font-woff font/woff font/woff2'.split(
    ' ',
  ),
);
const EPUB_KNOWN_NON_TEXT_MEDIA_PREFIXES = ['image/', 'audio/', 'video/'];
function isKnownNonTextMediaType(mediaType: string): boolean {
  return (
    EPUB_TEXT_MEDIA_TYPES.has(mediaType) ||
    EPUB_KNOWN_NON_TEXT_MEDIA_TYPES.has(mediaType) ||
    EPUB_KNOWN_NON_TEXT_MEDIA_PREFIXES.some((p) => mediaType.startsWith(p))
  );
}
const EPUB_SKIP_TAGS: ReadonlySet<string> = new Set(
  'script style head title svg noscript template'.split(' '),
);
const EPUB_BLOCK_TAGS: ReadonlySet<string> = new Set(
  'address article aside blockquote body details dd div dl dt figcaption figure footer h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table tbody td tfoot th thead tr ul'.split(
    ' ',
  ),
);
export const EPUB_MAX_TEXT_CHARS = 20_000_000;
const EPUB_UTF8_MAX_BYTES_PER_UNIT = 3;

/** node-html-parser 节点的最小结构面（避免依赖其内部类型导出形状）。 */
interface HtmlNodeLike {
  nodeType: number;
  tagName?: string;
  text?: string;
  childNodes: HtmlNodeLike[];
  getAttribute?(name: string): string | undefined;
}

/**
 * xhtml/html → 归一化文本：**块级标签**进出各段落边界（段间空行 \n\n——与 chunkChapter/
 * splitChapters 的「段落 = 空行分块」基面一致）；**`<br>` 是行内断行**（单 \n 收当前行——
 * 地址/诗句的密集折行属同一段，不额外段落化，CR-004）；行内文本空白折叠、实体已解码
 * （node-html-parser 的 `.text` 自带解码，实证）。注释节点不出现在 childNodes（实证），无需特判；
 * XML 声明/DOCTYPE 会以文本节点漏出（实证），入口先剥。
 */
function epubHtmlToText(html: string): string {
  const cleaned = html.replace(/<\?[\s\S]*?\?>/g, '').replace(/<!DOCTYPE[^>]*>/gi, '');
  const root = parseHtml(cleaned) as unknown as HtmlNodeLike;
  const paragraphs: string[][] = []; // 段落 = 行列表（行间 \n、段间 \n\n）。
  let lines: string[] = [];
  let current = '';
  const flushLine = () => {
    const collapsed = current.replace(/\s+/g, ' ').trim();
    if (collapsed) lines.push(collapsed);
    current = '';
  };
  const flushParagraph = () => {
    flushLine();
    if (lines.length > 0) paragraphs.push(lines);
    lines = [];
  };
  const visit = (node: HtmlNodeLike): void => {
    if (node.nodeType === 3) {
      current += node.text ?? '';
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = (node.tagName ?? '').toLowerCase();
    if (EPUB_SKIP_TAGS.has(tag)) return;
    if (tag === 'br') {
      flushLine();
      return;
    }
    const isBlock = EPUB_BLOCK_TAGS.has(tag);
    if (isBlock) flushParagraph();
    for (const child of node.childNodes) visit(child);
    if (isBlock) flushParagraph();
  };
  visit(root);
  flushParagraph();
  return paragraphs.map((ls) => ls.join('\n')).join('\n\n');
}

export interface EpubTextExtraction {
  kind: 'text' | 'scanned';
  text: string;
  documents: number;
  avgCharsPerDoc: number;
  notes: string[];
}
interface EpubManifestItem {
  zipPath: string;
  mediaType: string;
}

export const DOC_ZIP_MAX_ENTRIES = 4_000;
export const DOC_ZIP_MAX_METADATA_ENTRY_BYTES = 4 * 1024 * 1024;
export const DOC_ZIP_MAX_SINGLE_ENTRY_BYTES = 32 * 1024 * 1024;
export const DOC_ZIP_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
/** EPUB 专属防炸上限：覆盖 300–500 万字多章小说 EPUB，不放宽 PPTX/XLSX。 */
export const EPUB_ZIP_MAX_ENTRIES = 12_000;
export const EPUB_ZIP_MAX_TOTAL_BYTES = 150 * 1024 * 1024;
/** 压缩比防炸红线：解压 > 64 KiB 时校验 actual > max(1, compressed) * 100（防 0/伪造 header）。 */
export const DOC_ZIP_RATIO_MIN_ACTUAL_BYTES = 64 * 1024;
export const DOC_ZIP_MAX_COMPRESSION_RATIO = 100;

export interface DocZipLimitsOptions {
  maxTextChars?: number;
  maxZipEntries?: number;
  maxMetadataEntryBytes?: number;
  maxEntryBytes?: number;
  maxTotalUncompressedBytes?: number;
}

/** jszip 条目的最小结构面（避免依赖其类型导出形状——interop 形态跨 CJS/ESM 稳定）。 */
interface EpubZipEntryLike {
  dir?: boolean;
  name?: string;
  async(type: 'string'): Promise<string>;
  nodeStream?(type: 'nodebuffer'): NodeJS.ReadableStream;
}

/** jszip 实例的最小结构面。 */
interface EpubZipLike {
  files: Record<string, EpubZipEntryLike>;
  file(name: string): EpubZipEntryLike | null;
}

function checkZipEntryLimit(
  actual: number,
  maxBytes: number,
  label: string,
  compressed: number | null,
): Error | null {
  if (actual > maxBytes)
    return new Error(`ZIP_BOMB_LIMIT_EXCEEDED: 条目 "${label}" 超过防炸上限 (${maxBytes} B)`);
  if (
    actual > DOC_ZIP_RATIO_MIN_ACTUAL_BYTES &&
    compressed !== null &&
    actual > Math.max(1, compressed) * DOC_ZIP_MAX_COMPRESSION_RATIO
  ) {
    return new Error(
      `ZIP_BOMB_LIMIT_EXCEEDED: 条目 "${label}" 压缩比异常 (${actual}/${compressed} > ${DOC_ZIP_MAX_COMPRESSION_RATIO}x)`,
    );
  }
  return null;
}

function declaredCompressedSize(entry: EpubZipEntryLike): number | null {
  const data = (
    entry as { _data?: { compressedSize?: unknown; compressedContent?: { byteLength?: unknown } } }
  )._data;
  const h =
    typeof data?.compressedSize === 'number' &&
    Number.isFinite(data.compressedSize) &&
    data.compressedSize >= 0
      ? data.compressedSize
      : null;
  const b =
    typeof data?.compressedContent?.byteLength === 'number' &&
    Number.isFinite(data.compressedContent.byteLength) &&
    data.compressedContent.byteLength >= 0
      ? data.compressedContent.byteLength
      : null;
  if (h !== null && b !== null) return Math.min(h, b);
  return b ?? h;
}

function readZipEntryBoundedUtf8(
  entry: EpubZipEntryLike,
  maxBytes: number,
  label: string,
  compressedSize: number | null = null,
): Promise<Buffer> {
  if (typeof entry.nodeStream !== 'function') {
    return entry.async('string').then((text) => {
      const buf = Buffer.from(text, 'utf8');
      const err = checkZipEntryLimit(buf.byteLength, maxBytes, label, compressedSize);
      if (err) throw err;
      return buf;
    });
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const stream = entry.nodeStream!('nodebuffer');
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      try {
        stream.pause();
        (stream as { destroy?: () => void }).destroy?.();
      } catch {
        /* ignore */
      }
      reject(err);
    };
    stream.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      const err = checkZipEntryLimit(total, maxBytes, label, compressedSize);
      if (err) {
        fail(err);
        return;
      }
      chunks.push(chunk);
    });
    stream.on('error', (err: Error) => fail(err));
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
  });
}

interface BoundedDocZipReader {
  readText(entry: EpubZipEntryLike, kind: 'metadata' | 'content', label?: string): Promise<string>;
}

function createBoundedZipReader(zip: EpubZipLike, opts: DocZipLimitsOptions): BoundedDocZipReader {
  const maxEntries = opts.maxZipEntries ?? DOC_ZIP_MAX_ENTRIES;
  const maxMetaBytes = opts.maxMetadataEntryBytes ?? DOC_ZIP_MAX_METADATA_ENTRY_BYTES;
  const maxEntryBytes = opts.maxEntryBytes ?? DOC_ZIP_MAX_SINGLE_ENTRY_BYTES;
  const maxTotalBytes = opts.maxTotalUncompressedBytes ?? DOC_ZIP_MAX_TOTAL_BYTES;
  const entryCount = Object.keys(zip.files).length;
  if (entryCount > maxEntries) {
    throw new Error(
      `ZIP_BOMB_LIMIT_EXCEEDED: ZIP 条目总数 (${entryCount}) 超过防炸上限 (${maxEntries})`,
    );
  }
  let totalReadBytes = 0;
  return {
    async readText(entry, kind, label): Promise<string> {
      const remaining = maxTotalBytes - totalReadBytes;
      if (remaining <= 0) {
        throw new Error(
          `ZIP_BOMB_LIMIT_EXCEEDED: 累计实际解压字节超过防炸上限 (${maxTotalBytes} B)`,
        );
      }
      const cap = Math.min(kind === 'metadata' ? maxMetaBytes : maxEntryBytes, remaining);
      const buf = await readZipEntryBoundedUtf8(
        entry,
        cap,
        label ?? entry.name ?? 'zip-entry',
        declaredCompressedSize(entry),
      );
      totalReadBytes += buf.byteLength;
      return buf.toString('utf8');
    },
  };
}

function declaredUncompressedSize(entry: EpubZipEntryLike): number | null {
  const data = (entry as { _data?: unknown })._data;
  const size = (data as { uncompressedSize?: unknown } | null | undefined)?.uncompressedSize;
  return typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : null;
}

/** Extract EPUB text in spine order with streaming ZIP-bomb, ratio & entry-count guards. */
export async function extractEpubText(
  buffer: Buffer,
  opts: DocZipLimitsOptions = {},
): Promise<EpubTextExtraction> {
  const maxTextChars = opts.maxTextChars ?? EPUB_MAX_TEXT_CHARS;
  const zip = await loadZipArchive(buffer);
  const reader = createBoundedZipReader(zip, {
    ...opts,
    maxZipEntries: opts.maxZipEntries ?? EPUB_ZIP_MAX_ENTRIES,
    maxTotalUncompressedBytes: opts.maxTotalUncompressedBytes ?? EPUB_ZIP_MAX_TOTAL_BYTES,
  });

  if (zip.file('META-INF/encryption.xml')) {
    throw new Error('含加密清单（DRM 保护），无法本地解析');
  }
  const containerFile = zip.file('META-INF/container.xml');
  if (!containerFile) {
    throw new Error('缺少 META-INF/container.xml（EPUB 结构不完整）');
  }
  const container = await reader.readText(containerFile, 'metadata', 'META-INF/container.xml');
  const containerRoot = parseHtml(container) as unknown as HtmlNodeLike;
  const seekRootfile = (node: HtmlNodeLike): string | null => {
    if (node.nodeType === 1 && (node.tagName ?? '').toLowerCase() === 'rootfile') {
      const fp = node.getAttribute?.('full-path');
      const mt = node.getAttribute?.('media-type');
      if (fp && (!mt || mt === 'application/oebps-package+xml')) return fp;
    }
    for (const child of node.childNodes) {
      const found = seekRootfile(child);
      if (found !== null) return found;
    }
    return null;
  };
  const opfPath = seekRootfile(containerRoot);
  if (opfPath === null) {
    throw new Error('container.xml 未声明 OPF 包路径');
  }

  let resolvedOpfPath = opfPath;
  let opfFile = zip.file(opfPath);
  if (!opfFile) {
    try {
      const decodedOpfPath = decodeURIComponent(opfPath);
      if (decodedOpfPath !== opfPath) {
        resolvedOpfPath = decodedOpfPath;
        opfFile = zip.file(decodedOpfPath);
      }
    } catch {
      /* bad URI encoding falls through to missing OPF error */
    }
  }
  if (!opfFile) {
    throw new Error(`缺少 OPF 包文件（${opfPath}）`);
  }
  const opf = await reader.readText(opfFile, 'metadata', resolvedOpfPath);
  const opfRoot = parseHtml(opf) as unknown as HtmlNodeLike;
  const opfDir = path.posix.dirname(resolvedOpfPath);

  // manifest：id → zip 内绝对路径（href 相对 OPF 目录解析 + URI 解码）。
  const manifest = new Map<string, EpubManifestItem>();
  const collectItems = (node: HtmlNodeLike): void => {
    if (node.nodeType === 1 && (node.tagName ?? '').toLowerCase() === 'item') {
      const id = node.getAttribute?.('id');
      const href = node.getAttribute?.('href');
      const mediaType = node.getAttribute?.('media-type') ?? '';
      if (id && href) {
        let decoded = href;
        try {
          decoded = decodeURIComponent(href);
        } catch {
          // 坏 URI 编码按原样使用（宽容——OPF 罕见形态不整体拒收）。
        }
        manifest.set(id, {
          zipPath: path.posix.normalize(path.posix.join(opfDir === '.' ? '' : opfDir, decoded)),
          mediaType,
        });
      }
    }
    for (const child of node.childNodes) collectItems(child);
  };
  collectItems(opfRoot);

  // spine：按文档序收集 idref。
  const spineIdrefs: string[] = [];
  const collectSpine = (node: HtmlNodeLike): void => {
    if (node.nodeType === 1 && (node.tagName ?? '').toLowerCase() === 'itemref') {
      const idref = node.getAttribute?.('idref');
      if (idref) spineIdrefs.push(idref);
    }
    for (const child of node.childNodes) collectSpine(child);
  };
  collectSpine(opfRoot);
  if (spineIdrefs.length === 0) {
    throw new Error('OPF spine 为空（无可读文档）');
  }

  const notes: string[] = [];
  const docs: string[] = [];
  let totalChars = 0;
  let missingRefs = 0;
  let truncated = false;
  for (const idref of spineIdrefs) {
    const item = manifest.get(idref);
    if (!item) {
      missingRefs += 1;
      continue;
    }
    if (!EPUB_TEXT_MEDIA_TYPES.has(item.mediaType)) {
      // 图片/CSS/字体等已知非正文 = 合法跳过；未知/缺 media-type 可能是被静默丢掉的章
      // 内容——note 记档不静默（CR-022）。
      if (!isKnownNonTextMediaType(item.mediaType)) {
        notes.push(`spine item ${idref} media-type ${item.mediaType || 'none'} skipped`);
      }
      continue;
    }
    const docFile = zip.file(item.zipPath);
    if (!docFile) {
      missingRefs += 1;
      continue;
    }
    const declaredBytes = declaredUncompressedSize(docFile);
    const declaredBombLimit = maxTextChars * EPUB_UTF8_MAX_BYTES_PER_UNIT;
    if (declaredBytes !== null && declaredBytes > declaredBombLimit) {
      truncated = true;
      notes.push(
        `spine 文档 ${item.zipPath} 声明解压 ${declaredBytes} 字节超过 ${declaredBombLimit} 字节防炸上限，已跳过解压（防解压炸弹）。`,
      );
      break;
    }
    const docText = epubHtmlToText(await reader.readText(docFile, 'content', item.zipPath));
    docs.push(docText);
    totalChars += docText.replace(/\s+/g, '').length;
    if (totalChars > maxTextChars) {
      truncated = true;
      break; // 解压炸弹防线：超上限即停读（诚实截断，非静默）。
    }
  }
  if (missingRefs > 0) {
    notes.push(`spine 有 ${missingRefs} 项引用在 manifest 中缺失或文件不存在，已跳过。`);
  }
  if (truncated) {
    notes.push(`解压文本超过 ${maxTextChars} 字符上限，已截断至前 ${docs.length} 个文档。`);
  }
  if (docs.length === 0) {
    throw new Error(
      missingRefs > 0 ? 'spine 无可读文本文档（引用全部缺失）' : 'spine 无文本文档（xhtml/html）',
    );
  }

  const text = docs
    .filter((d) => d.trim() !== '')
    .join('\n\n')
    .trim();
  const avgCharsPerDoc = totalChars / docs.length;
  return {
    kind: avgCharsPerDoc < SCANNED_PAGE_CHAR_THRESHOLD ? 'scanned' : 'text',
    text,
    documents: docs.length,
    avgCharsPerDoc,
    notes,
  };
}

// ── Shared OOXML / Markdown table helpers (PPTX, XLSX, CSV/TSV) ──

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|quot|apos|lt|gt|amp);/g, (full, body: string) => {
    if (body === 'quot') return '"';
    if (body === 'apos') return "'";
    if (body === 'lt') return '<';
    if (body === 'gt') return '>';
    if (body === 'amp') return '&';
    if (body.startsWith('#')) {
      const isHex = body[1] === 'x' || body[1] === 'X';
      const cp = Number.parseInt(body.slice(isHex ? 2 : 1), isHex ? 16 : 10);
      if (Number.isFinite(cp) && cp > 0) {
        try {
          return String.fromCodePoint(cp);
        } catch {
          return full;
        }
      }
    }
    return full;
  });
}

function decodeOoxmlUnderscoreEscapes(text: string): string {
  // Excel/OOXML escapes control chars as _xHHHH_ (e.g. _x000D_).
  return text.replace(/_x([0-9A-Fa-f]{4})_/g, (full, hex: string) => {
    const code = Number.parseInt(hex, 16);
    if (!Number.isFinite(code) || code === 0) return '';
    if (code === 0x0d) return '';
    return String.fromCharCode(code);
  });
}

function xmlAttr(attrs: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const m = re.exec(attrs);
  if (!m) return undefined;
  return decodeXmlEntities(m[1] ?? m[2] ?? '');
}

function escapeMarkdownTableCell(cell: string): string {
  return cell.replace(/\r\n?/g, '\n').replace(/\|/g, '\\|').replace(/\n+/g, '<br>').trim();
}

function formatMarkdownTable(rows: readonly (readonly string[])[]): string {
  const trimmedRows = rows
    .map((row) => {
      const copy = [...row];
      while (copy.length > 0 && copy[copy.length - 1]!.trim() === '') copy.pop();
      return copy;
    })
    .filter((row) => row.some((c) => c.trim() !== ''));

  if (trimmedRows.length === 0) return '';
  const colCount = Math.max(1, ...trimmedRows.map((r) => r.length));
  const normalized = trimmedRows.map((row) =>
    Array.from({ length: colCount }, (_, idx) => escapeMarkdownTableCell(row[idx] ?? '')),
  );

  const header = `| ${normalized[0]!.join(' | ')} |`;
  const divider = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
  const body = normalized.slice(1).map((r) => `| ${r.join(' | ')} |`);
  return [header, divider, ...body].join('\n');
}

async function loadZipArchive(buffer: Buffer): Promise<EpubZipLike> {
  const jszipMod = await import('jszip');
  const JSZip = ((jszipMod as { default?: unknown }).default ?? jszipMod) as {
    loadAsync(data: Buffer): Promise<EpubZipLike>;
  };
  try {
    return await JSZip.loadAsync(buffer);
  } catch (err) {
    throw new Error(`zip 结构损坏（${err instanceof Error ? err.message : String(err)}）`);
  }
}

// ── PPTX (jszip OOXML, zero extra dependencies) ──

export interface PptxTextExtraction {
  text: string;
  slides: number;
  notes: string[];
}

function extractDrawingMlParagraphs(xmlFragment: string): string[] {
  const paragraphs: string[] = [];
  const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/gi;
  let pm: RegExpExecArray | null;
  while ((pm = pRe.exec(xmlFragment)) !== null) {
    const inner = pm[1] ?? '';
    let line = '';
    const tokenRe = /<a:br\b[^>]*\/?>|<a:tab\b[^>]*\/?>|<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/gi;
    let tm: RegExpExecArray | null;
    while ((tm = tokenRe.exec(inner)) !== null) {
      const tok = tm[0];
      if (/^<a:br\b/i.test(tok)) line += '\n';
      else if (/^<a:tab\b/i.test(tok)) line += '\t';
      else line += decodeXmlEntities(tm[1] ?? '');
    }
    const cleaned = line
      .split('\n')
      .map((l) => l.replace(/[ \t]+/g, ' ').trim())
      .filter((l) => l.length > 0)
      .join('\n');
    if (cleaned) paragraphs.push(cleaned);
  }
  return paragraphs;
}

function extractPptxSlideBody(slideXml: string): string {
  const blocks: string[] = [];
  let cursor = 0;
  const tblRe = /<a:tbl\b[^>]*>([\s\S]*?)<\/a:tbl>/gi;
  let m: RegExpExecArray | null;
  while ((m = tblRe.exec(slideXml)) !== null) {
    if (m.index > cursor) {
      blocks.push(...extractDrawingMlParagraphs(slideXml.slice(cursor, m.index)));
    }
    const tblXml = m[1] ?? '';
    const tableRows: string[][] = [];
    const trRe = /<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/gi;
    let trMatch: RegExpExecArray | null;
    while ((trMatch = trRe.exec(tblXml)) !== null) {
      const rowCells: string[] = [];
      const tcRe = /<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/gi;
      let tcMatch: RegExpExecArray | null;
      while ((tcMatch = tcRe.exec(trMatch[1] ?? '')) !== null) {
        const cellParas = extractDrawingMlParagraphs(tcMatch[1] ?? '');
        rowCells.push(cellParas.join('\n'));
      }
      if (rowCells.length > 0) tableRows.push(rowCells);
    }
    const mdTable = formatMarkdownTable(tableRows);
    if (mdTable) blocks.push(mdTable);
    cursor = m.index + m[0].length;
  }
  if (cursor < slideXml.length) {
    blocks.push(...extractDrawingMlParagraphs(slideXml.slice(cursor)));
  }
  return blocks.join('\n\n').trim();
}

async function resolveSlideNotesXml(
  zip: EpubZipLike,
  slideNumber: number,
  declaredBombLimit: number,
  reader: BoundedDocZipReader,
): Promise<string | null> {
  let notesTarget: string | null = null;
  const relsPath = `ppt/slides/_rels/slide${slideNumber}.xml.rels`;
  const relsEntry = zip.file(relsPath);
  if (relsEntry) {
    const relsXml = await reader.readText(relsEntry, 'metadata', relsPath);
    const relRe = /<Relationship\b([^>]*?)\/?>/gi;
    let rm: RegExpExecArray | null;
    while ((rm = relRe.exec(relsXml)) !== null) {
      const typeVal = xmlAttr(rm[1] ?? '', 'Type') ?? '';
      const targetVal = xmlAttr(rm[1] ?? '', 'Target') ?? '';
      if (typeVal.endsWith('/notesSlide') && targetVal) {
        notesTarget = path.posix.normalize(
          targetVal.startsWith('/') ? targetVal.slice(1) : path.posix.join('ppt/slides', targetVal),
        );
        break;
      }
    }
  }
  const candidatePath = notesTarget ?? `ppt/notesSlides/notesSlide${slideNumber}.xml`;
  const notesEntry = zip.file(candidatePath);
  if (!notesEntry) return null;
  const declared = declaredUncompressedSize(notesEntry);
  if (declared !== null && declared > declaredBombLimit) return null;
  return reader.readText(notesEntry, 'content', candidatePath);
}

export async function extractPptxText(
  buffer: Buffer,
  opts: DocZipLimitsOptions = {},
): Promise<PptxTextExtraction> {
  const maxTextChars = opts.maxTextChars ?? EPUB_MAX_TEXT_CHARS;
  const declaredBombLimit = maxTextChars * EPUB_UTF8_MAX_BYTES_PER_UNIT;
  const zip = await loadZipArchive(buffer);
  const reader = createBoundedZipReader(zip, opts);

  if (zip.file('EncryptionInfo') || zip.file('EncryptedPackage')) {
    throw new Error('PPTX 文档受密码加密保护，无法本地解析');
  }

  const slideEntries = Object.keys(zip.files)
    .map((name) => {
      const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name);
      return m ? { name, slideNumber: Number.parseInt(m[1]!, 10) } : null;
    })
    .filter((item): item is { name: string; slideNumber: number } => item !== null)
    .sort((a, b) => a.slideNumber - b.slideNumber);

  if (slideEntries.length === 0) {
    if (!zip.file('ppt/presentation.xml')) {
      throw new Error('缺少 ppt/presentation.xml（非有效 PPTX 结构）');
    }
    return { text: '', slides: 0, notes: [] };
  }

  const notes: string[] = [];
  const sections: string[] = [];
  let totalChars = 0;

  for (let i = 0; i < slideEntries.length; i += 1) {
    const { name, slideNumber } = slideEntries[i]!;
    const entry = zip.file(name);
    if (!entry) continue;
    const declared = declaredUncompressedSize(entry);
    if (declared !== null && declared > declaredBombLimit) {
      notes.push(`幻灯片 ${name} 声明解压 ${declared} 字节超过防炸上限，已截断。`);
      break;
    }
    const slideXml = await reader.readText(entry, 'content', name);
    const slideBody = extractPptxSlideBody(slideXml);

    let notesText = '';
    const notesXml = await resolveSlideNotesXml(zip, slideNumber, declaredBombLimit, reader);
    if (notesXml) {
      const rawParas = extractDrawingMlParagraphs(notesXml).filter(
        (p) => p !== String(slideNumber) && p !== String(i + 1),
      );
      if (rawParas.length > 0) {
        notesText = rawParas.map((p) => `> 备注：${p.replace(/\n/g, '\n> ')}`).join('\n');
      }
    }

    if (!slideBody && !notesText) continue;
    const parts = [`## 第 ${i + 1} 页`];
    if (slideBody) parts.push(slideBody);
    if (notesText) parts.push(notesText);
    const section = parts.join('\n\n');
    sections.push(section);
    totalChars += section.replace(/\s+/g, '').length;
    if (totalChars > maxTextChars) {
      notes.push(`PPTX 提取文本超过 ${maxTextChars} 字符上限，已截断至前 ${sections.length} 页。`);
      break;
    }
  }

  return {
    text: sections.join('\n\n').trim(),
    slides: slideEntries.length,
    notes,
  };
}

// ── XLSX (jszip OOXML, zero extra dependencies) ──

export interface XlsxTextExtraction {
  text: string;
  sheets: number;
  notes: string[];
}

function excelColIndex(cellRef: string | undefined, fallbackCol: number): number {
  if (!cellRef) return fallbackCol;
  const m = /^([A-Za-z]+)/.exec(cellRef.trim());
  if (!m) return fallbackCol;
  const letters = m[1]!.toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, col - 1);
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/gi;
  let m: RegExpExecArray | null;
  while ((m = siRe.exec(xml)) !== null) {
    // Strip phonetic ruby runs (<rPh>...</rPh>) so CJK furigana isn't duplicated.
    const cleaned = (m[1] ?? '').replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/gi, '');
    let acc = '';
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi;
    let tm: RegExpExecArray | null;
    while ((tm = tRe.exec(cleaned)) !== null) {
      acc += decodeOoxmlUnderscoreEscapes(decodeXmlEntities(tm[1] ?? ''));
    }
    strings.push(acc);
  }
  return strings;
}

function resolveWorkbookSheets(
  zip: EpubZipLike,
  workbookXml: string | null,
  relsXml: string | null,
): Array<{ name: string; zipPath: string }> {
  if (workbookXml && relsXml) {
    const relTargets = new Map<string, string>();
    const relRe = /<Relationship\b([^>]*?)\/?>/gi;
    let rm: RegExpExecArray | null;
    while ((rm = relRe.exec(relsXml)) !== null) {
      const id = xmlAttr(rm[1] ?? '', 'Id');
      const target = xmlAttr(rm[1] ?? '', 'Target');
      if (id && target) {
        const normalized = path.posix.normalize(
          target.startsWith('/') ? target.slice(1) : path.posix.join('xl', target),
        );
        relTargets.set(id, normalized);
      }
    }

    const sheets: Array<{ name: string; zipPath: string }> = [];
    const sheetRe = /<sheet\b([^>]*?)\/?>/gi;
    let sm: RegExpExecArray | null;
    while ((sm = sheetRe.exec(workbookXml)) !== null) {
      const attrs = sm[1] ?? '';
      const state = xmlAttr(attrs, 'state');
      if (state === 'veryHidden') continue;
      const name = xmlAttr(attrs, 'name') || `Sheet${sheets.length + 1}`;
      const rid = xmlAttr(attrs, 'r:id') ?? xmlAttr(attrs, 'id');
      const target = rid ? relTargets.get(rid) : undefined;
      if (target && zip.file(target)) {
        sheets.push({ name, zipPath: target });
      }
    }
    if (sheets.length > 0) return sheets;
  }

  return Object.keys(zip.files)
    .map((name) => {
      const m = /^xl\/worksheets\/sheet(\d+)\.xml$/i.exec(name);
      return m ? { name: `Sheet${m[1]}`, zipPath: name, order: Number.parseInt(m[1]!, 10) } : null;
    })
    .filter((item): item is { name: string; zipPath: string; order: number } => item !== null)
    .sort((a, b) => a.order - b.order)
    .map(({ name, zipPath }) => ({ name, zipPath }));
}

function extractXlsxWorksheetRows(sheetXml: string, sharedStrings: readonly string[]): string[][] {
  const rows: string[][] = [];
  const rowRe = /<row\b([^>]*)(?:\/>|>([\s\S]*?)<\/row>)/gi;
  let rm: RegExpExecArray | null;
  while ((rm = rowRe.exec(sheetXml)) !== null) {
    const rowInner = rm[2];
    if (!rowInner) continue;
    const cells: string[] = [];
    let nextCol = 0;
    const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/gi;
    let cm: RegExpExecArray | null;
    while ((cm = cellRe.exec(rowInner)) !== null) {
      const attrs = cm[1] ?? '';
      const cellInner = cm[2] ?? '';
      const col = Math.min(excelColIndex(xmlAttr(attrs, 'r'), nextCol), 1_024);
      nextCol = col + 1;
      if (!cellInner) continue;

      const cellType = xmlAttr(attrs, 't') ?? '';
      let val = '';
      if (cellType === 'inlineStr') {
        const cleaned = cellInner.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/gi, '');
        const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi;
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(cleaned)) !== null) {
          val += decodeOoxmlUnderscoreEscapes(decodeXmlEntities(tm[1] ?? ''));
        }
      } else {
        const vm = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/i.exec(cellInner);
        const rawV = vm ? decodeXmlEntities(vm[1] ?? '').trim() : '';
        if (cellType === 's') {
          const idx = Number.parseInt(rawV, 10);
          val = Number.isSafeInteger(idx) && idx >= 0 ? (sharedStrings[idx] ?? '') : '';
        } else if (cellType === 'b') {
          val =
            rawV === '1' || rawV.toLowerCase() === 'true' ? 'TRUE' : rawV === '0' ? 'FALSE' : rawV;
        } else {
          val = decodeOoxmlUnderscoreEscapes(rawV);
        }
      }

      while (cells.length <= col) cells.push('');
      cells[col] = val;
    }
    if (cells.some((c) => c.trim() !== '')) {
      rows.push(cells);
    }
  }
  return rows;
}

export async function extractXlsxText(
  buffer: Buffer,
  opts: DocZipLimitsOptions = {},
): Promise<XlsxTextExtraction> {
  const maxTextChars = opts.maxTextChars ?? EPUB_MAX_TEXT_CHARS;
  const declaredBombLimit = maxTextChars * EPUB_UTF8_MAX_BYTES_PER_UNIT;
  const zip = await loadZipArchive(buffer);
  const reader = createBoundedZipReader(zip, opts);

  if (zip.file('EncryptionInfo') || zip.file('EncryptedPackage')) {
    throw new Error('XLSX 工作簿受密码加密保护，无法本地解析');
  }

  let sharedStrings: string[] = [];
  const sstEntry = zip.file('xl/sharedStrings.xml');
  if (sstEntry) {
    const declared = declaredUncompressedSize(sstEntry);
    if (declared !== null && declared > declaredBombLimit) {
      throw new Error(`sharedStrings.xml 声明解压 ${declared} 字节超过防炸上限`);
    }
    sharedStrings = parseSharedStrings(
      await reader.readText(sstEntry, 'content', 'xl/sharedStrings.xml'),
    );
  }

  const workbookEntry = zip.file('xl/workbook.xml');
  const relsEntry = zip.file('xl/_rels/workbook.xml.rels');
  const workbookXml = workbookEntry
    ? await reader.readText(workbookEntry, 'metadata', 'xl/workbook.xml')
    : null;
  const relsXml = relsEntry
    ? await reader.readText(relsEntry, 'metadata', 'xl/_rels/workbook.xml.rels')
    : null;
  const sheets = resolveWorkbookSheets(zip, workbookXml, relsXml);

  if (sheets.length === 0) {
    throw new Error('缺少工作表结构（非有效 XLSX 工作簿）');
  }

  const notes: string[] = [];
  const sections: string[] = [];
  let totalChars = 0;

  for (const sheet of sheets) {
    const entry = zip.file(sheet.zipPath);
    if (!entry) continue;
    const declared = declaredUncompressedSize(entry);
    if (declared !== null && declared > declaredBombLimit) {
      notes.push(`工作表 ${sheet.name} 声明解压 ${declared} 字节超过防炸上限，已跳过。`);
      break;
    }
    const rows = extractXlsxWorksheetRows(
      await reader.readText(entry, 'content', sheet.zipPath),
      sharedStrings,
    );
    const mdTable = formatMarkdownTable(rows);
    if (!mdTable) continue;
    const section = sheets.length > 1 || sheet.name ? `## ${sheet.name}\n\n${mdTable}` : mdTable;
    sections.push(section);
    totalChars += section.replace(/\s+/g, '').length;
    if (totalChars > maxTextChars) {
      notes.push(
        `XLSX 提取文本超过 ${maxTextChars} 字符上限，已截断至前 ${sections.length} 张工作表。`,
      );
      break;
    }
  }

  return {
    text: sections.join('\n\n').trim(),
    sheets: sheets.length,
    notes,
  };
}

// ── CSV / TSV (RFC-4180 quote-aware parser → Markdown table) ──

export function parseDelimitedRows(text: string, delimiter: ',' | '\t'): string[][] {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

export function extractCsvText(
  buffer: Buffer,
  opts: { delimiter?: ',' | '\t'; fileName?: string } = {},
): string {
  const raw = decodeTextDocument(buffer);
  if (!raw.trim()) return '';
  let delimiter = opts.delimiter;
  if (!delimiter) {
    const ext = opts.fileName ? path.extname(opts.fileName).toLowerCase() : '';
    if (ext === '.tsv') {
      delimiter = '\t';
    } else {
      const firstLine = raw.split(/\r?\n/, 1)[0] ?? '';
      const tabs = (firstLine.match(/\t/g) ?? []).length;
      const commas = (firstLine.match(/,/g) ?? []).length;
      delimiter = tabs > commas ? '\t' : ',';
    }
  }
  const rows = parseDelimitedRows(raw, delimiter);
  return formatMarkdownTable(rows);
}

// ── HTML / HTM (node-html-parser + turndown → clean Markdown) ──

const HTML_DOC_STRIP_SELECTOR = 'script, style, noscript, template, svg, iframe';

export async function extractHtmlDocText(buffer: Buffer): Promise<string> {
  const rawHtml = decodeTextDocument(buffer)
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[^>]*>/gi, '');
  if (!rawHtml.trim()) return '';

  const root = parseHtml(rawHtml);
  for (const el of root.querySelectorAll(HTML_DOC_STRIP_SELECTOR)) {
    el.remove();
  }
  const bodyNode = root.querySelector('body') ?? root;
  const cleanHtml = bodyNode.innerHTML || bodyNode.toString();
  if (!cleanHtml.trim()) return '';

  const turndownMod = await import('turndown');
  const TurndownService = ((turndownMod as { default?: unknown }).default ??
    turndownMod) as typeof import('turndown');
  const service = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
  });
  service.addRule('gfmTable', {
    filter: 'table',
    replacement: (_content, node) => {
      const outer = (node as { outerHTML?: string }).outerHTML ?? '';
      if (!outer) return _content;
      const parsedTable = parseHtml(outer);
      const tableRows: string[][] = [];
      for (const tr of parsedTable.querySelectorAll('tr')) {
        const cells = tr.querySelectorAll('th, td').map((c) => c.text.replace(/\s+/g, ' ').trim());
        if (cells.some((c) => c.length > 0)) tableRows.push(cells);
      }
      const md = formatMarkdownTable(tableRows);
      return md ? `\n\n${md}\n\n` : _content;
    },
  });

  const md = service
    .turndown(cleanHtml)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return md;
}
