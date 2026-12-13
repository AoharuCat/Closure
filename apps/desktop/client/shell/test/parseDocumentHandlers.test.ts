/** Shared parse core: retained MinerU PDF only; non-PDF kernels stay local. */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocParserConfig } from '@closure/shared-contracts';

const {
  handle,
  safeStorage,
  setProxy,
  reindexAll,
  reindexAllCraft,
  reindexAllAssetCards,
  reindexAllSettingMd,
  getProjectById,
  getProject,
  getDb,
  warn,
  info,
} = vi.hoisted(() => ({
  handle: vi.fn(),
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
  setProxy: vi.fn().mockResolvedValue(undefined),
  reindexAll: vi.fn(),
  reindexAllCraft: vi.fn(),
  reindexAllAssetCards: vi.fn(),
  reindexAllSettingMd: vi.fn(),
  getProjectById: vi.fn(),
  getProject: vi.fn(),
  getDb: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle },
  safeStorage,
  session: { defaultSession: { setProxy } },
  net: { fetch: vi.fn() },
}));
vi.mock('../main/db/closureIndexer', () => ({ reindexAll }));
vi.mock('../main/db/closureCraftIndexer', () => ({ reindexAllCraft }));
vi.mock('../main/db/assetCardsIndexer', () => ({
  reindexAllAssetCards,
  reindexAssetCards: vi.fn(),
}));
vi.mock('../main/db/settingMdIndexer', () => ({ reindexAllSettingMd }));
vi.mock('../main/db/projectRepository', () => ({ getProjectById, getProject }));
vi.mock('../main/db/index', () => ({ getDb }));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn, info }) }));

import type { EndpointParseResult } from '../main/research/docParserAdapters';
import type { DocParserProbeResult } from '../main/research/docParserConfigV2';
import type { ParseDocumentResult } from '../main/ipc/toolHandlers/parseDocumentHandlers';
import {
  PARSE_DOC_DEFAULT_MAX_CHARS,
  PARSE_DOC_MAX_CHARS_LIMIT,
  PARSE_VIA_LABELS,
  coerceParseDocParams,
  createParseDocumentHandler,
  parseDocumentHandler,
  type ParseDocumentHandlerDeps,
} from '../main/ipc/toolHandlers/parseDocumentHandlers';
vi.mock('../main/research/documentParseService', () => ({
  readRetainedDocumentPdf: vi.fn(async () => undefined),
}));
vi.mock('../main/research/docParserConfigV2', () => ({
  readDocParserV2View: () => ({ mode: 'local' }),
  readDocParserConfig: () => ({}),
}));

// ── Fixtures / helpers ──

const UNCONFIGURED: DocParserConfig = {};
const CONFIGURED_MINERU: DocParserConfig = { type: 'mineru', baseUrl: 'http://127.0.0.1:8000' };

const PROBE_OK: DocParserProbeResult = { ok: true, kind: 'mineru' };

const TEXT_PDF: ParseDocumentResult = {
  ok: true,
  kind: 'pdf',
  via: 'endpoint-mineru',
  pages: 3,
  content: '# 第一章\n正文内容。',
  notes: [],
};
let projectDir: string;

beforeEach(() => {
  vi.clearAllMocks();
  setProxy.mockReset().mockResolvedValue(undefined);
  getDb.mockReturnValue({ prepare: () => ({ all: () => [] }) });
  projectDir = mkdtempSync(path.join(os.tmpdir(), 'parse-doc-handler-'));
});

afterEach(() => {
  rmBestEffort(projectDir);
});

function ctx(params: Record<string, unknown>) {
  return { params, projectDir, sessionId: 's1', abort: new AbortController().signal };
}

function writeFile(name: string, content: string | Buffer): string {
  writeFileSync(path.join(projectDir, name), content);
  return name;
}

interface HandlerOverrides {
  config?: DocParserConfig;
  probe?: DocParserProbeResult;
  endpoint?: EndpointParseResult;
  pdf?: ParseDocumentResult;
  /** Omit to keep the default (stubbed) pdf extractor; pass 'real' for the real kernel. */
  realPdf?: boolean;
}

function handler(overrides: HandlerOverrides = {}) {
  const deps: ParseDocumentHandlerDeps = {
    loadConfig: () => overrides.config ?? UNCONFIGURED,
    probe: vi.fn(async () => overrides.probe ?? PROBE_OK),
    parseEndpoint: vi.fn(
      async (): Promise<EndpointParseResult> =>
        overrides.endpoint ?? { ok: false, error: 'unused' },
    ),
    parseMineruPdf: overrides.realPdf ? undefined : vi.fn(async () => overrides.pdf ?? TEXT_PDF),
    extractDocx: vi.fn(async () => '角色卡正文（mammoth 提取）'),
  };
  const h = createParseDocumentHandler(deps);
  return {
    h,
    deps: deps as Required<ParseDocumentHandlerDeps> & {
      probe: ReturnType<typeof vi.fn>;
      parseEndpoint: ReturnType<typeof vi.fn>;
      parseMineruPdf?: ReturnType<typeof vi.fn>;
      extractDocx: ReturnType<typeof vi.fn>;
    },
  };
}

// ── Param coercion ──

describe('coerceParseDocParams', () => {
  it('trims filePath, rejects blanks/non-strings, clamps maxChars into [1, 500000]', () => {
    expect(coerceParseDocParams({ filePath: ' a.pdf ' })).toEqual({
      filePath: 'a.pdf',
      maxChars: undefined,
    });
    expect(coerceParseDocParams({ filePath: '   ' }).filePath).toBeUndefined();
    expect(coerceParseDocParams({ filePath: 9 }).filePath).toBeUndefined();
    expect(coerceParseDocParams({ filePath: 'a.pdf', maxChars: 999_999 }).maxChars).toBe(
      PARSE_DOC_MAX_CHARS_LIMIT,
    );
    expect(coerceParseDocParams({ filePath: 'a.pdf', maxChars: 0 }).maxChars).toBe(1);
    expect(PARSE_DOC_DEFAULT_MAX_CHARS).toBe(64_000);
    expect(PARSE_DOC_MAX_CHARS_LIMIT).toBe(500_000);
  });
});

// ── txt/md (direct read) ──

describe('parse_document — txt/md direct read', () => {
  it('reads utf-8 content with via=direct-read + provenance line', async () => {
    const { h } = handler();
    const result = await h(ctx({ filePath: writeFile('设定.md', '# 设定标题\n正文') }));
    expect(result.output).toContain('# 设定标题');
    expect(result.output).toContain('来源: 设定.md');
    expect(result.output).toContain(PARSE_VIA_LABELS['direct-read']);
    expect(result.metadata).toMatchObject({ via: 'direct-read', kind: 'text', truncated: false });
  });

  it('strips a leading BOM', async () => {
    const { h } = handler();
    const result = await h(
      ctx({
        filePath: writeFile(
          'bom.txt',
          Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('正文', 'utf-8')]),
        ),
      }),
    );
    expect(result.output.startsWith('正文')).toBe(true);
  });
});

// ── PDF dispatch matrix ──

describe('parse_document — MinerU only PDF', () => {
  it('uses only the qualified MinerU result, including born-digital PDF', async () => {
    const { h, deps } = handler({ config: CONFIGURED_MINERU });
    const result = await h(ctx({ filePath: writeFile('doc.pdf', '%PDF-fixture') }));
    expect(result.metadata).toMatchObject({ via: 'endpoint-mineru', kind: 'pdf', pages: 3 });
    expect(result.output).toContain('# 第一章');
    expect(deps.probe).not.toHaveBeenCalled();
    expect(deps.parseEndpoint).not.toHaveBeenCalled();
  });
  it('returns an explicit unavailable result without a PDF.js fallback or upload', async () => {
    const { h, deps } = handler({
      pdf: {
        ok: false,
        reason: 'parse-failed',
        kind: 'pdf',
        error: '本地 MinerU 不可用；请明确选择在线解析。',
      },
    });
    const result = await h(ctx({ filePath: writeFile('doc.pdf', '%PDF-fixture') }));
    expect(result.metadata).toMatchObject({
      kind: 'pdf',
      error: expect.stringContaining('MinerU'),
    });
    expect(deps.probe).not.toHaveBeenCalled();
    expect(deps.parseEndpoint).not.toHaveBeenCalled();
  });
  it('recommends online MinerU API or visual model on non-win32 scanned PDF instead of Windows-only local runtime', async () => {
    const nonWinHandler = createParseDocumentHandler({
      platform: 'darwin',
      loadConfig: () => UNCONFIGURED,
      parseMineruPdf: async () => ({
        ok: false,
        reason: 'scanned',
        pages: 2,
        scannedPages: [1, 2],
        avgCharsPerPage: 0,
        notes: [],
        error:
          '该 PDF 为纯图片扫描件或空白页（无内置文本层，且当前未启用在线 MinerU API 提取文字）。',
      }),
    });
    const result = await nonWinHandler(ctx({ filePath: writeFile('scan.pdf', '%PDF-scan') }));
    expect(result.metadata).toMatchObject({ scanned: true, pages: 2 });
    expect(result.output).toContain('配置在线 MinerU API');
    expect(result.output).not.toContain('启用本地 MinerU 运行时');
    expect(result.output).not.toContain('系统离线 OCR');
  });
});

// ── DOCX (local-first) ──

describe('parse_document — docx local-first', () => {
  it('parses via builtin mammoth; endpoint NEVER tried even when configured', async () => {
    const { h, deps } = handler({
      config: CONFIGURED_MINERU,
      probe: PROBE_OK,
      endpoint: { ok: true, markdown: 'endpoint result', via: 'endpoint-mineru' },
    });
    const result = await h(ctx({ filePath: writeFile('角色.docx', Buffer.from('docx-bytes')) }));

    expect(result.metadata).toMatchObject({ via: 'builtin-mammoth', kind: 'docx' });
    expect(result.output).toContain('角色卡正文（mammoth 提取）');
    expect(result.output).toContain(PARSE_VIA_LABELS['builtin-mammoth']);
    expect(deps.probe).not.toHaveBeenCalled();
    expect(deps.parseEndpoint).not.toHaveBeenCalled();
  });

  it('corrupt docx → friendly failure', async () => {
    const failing = createParseDocumentHandler({
      loadConfig: () => UNCONFIGURED,
      parseMineruPdf: async () => TEXT_PDF,
      extractDocx: async () => {
        throw new Error('bad zip');
      },
    });
    const result = await failing(ctx({ filePath: writeFile('bad.docx', Buffer.from('garbage')) }));
    expect(result.output).toContain('DOCX 解析失败');
  });

  it('docx 空文本（trim 后无内容）→ parse-failed 拒（CR-014：不产空文本派生）', async () => {
    // 防 sha256('') 跨文件伪命中：两份不同的空文本文档哈希相同，会误复用彼此的
    // 描述/派生身份（09-01 inbox 附件 CR patch）。
    const empty = createParseDocumentHandler({
      loadConfig: () => UNCONFIGURED,
      parseMineruPdf: async () => TEXT_PDF,
      extractDocx: async () => '  \n\t ',
    });
    const result = await empty(
      ctx({ filePath: writeFile('blank.docx', Buffer.from('docx-bytes')) }),
    );
    expect(result.output).toContain('文档无可提取文本');
    expect(result.metadata).toMatchObject({ error: '文档无可提取文本', kind: 'docx' });
  });
});

// ── Capping ──

describe('parse_document — capping', () => {
  it('caps at maxChars with the truncation tail', async () => {
    const { h } = handler({});
    const long = 'x'.repeat(1_000);
    const result = await h(ctx({ filePath: writeFile('long.txt', long), maxChars: 100 }));
    expect(result.metadata).toMatchObject({ truncated: true, chars: expect.any(Number) });
    expect(result.output).toContain('已截断');
    expect(result.output).toContain('仅保留前 100]');
  });
});

// ── Failure paths ──

describe('parse_document — failure paths', () => {
  it('missing/blank filePath → friendly invalid-params (never a throw)', async () => {
    const { h } = handler();
    expect((await h(ctx({}))).output).toContain('参数无效');
    expect((await h(ctx({ filePath: '  ' }))).output).toContain('参数无效');
  });

  it('missing file → friendly', async () => {
    const { h } = handler();
    const result = await h(ctx({ filePath: 'nope.pdf' }));
    expect(result.output).toContain('文件不存在');
  });

  it('unsupported extension → friendly with the supported list', async () => {
    const { h } = handler();
    const result = await h(ctx({ filePath: writeFile('legacy.rtf', Buffer.from('rtf')) }));
    expect(result.output).toContain('不支持的文档格式');
    expect(result.output).toContain(
      'PDF / DOCX / TXT / MD / EPUB / PPTX / XLSX / CSV / TSV / HTML',
    );
  });

  it('corrupt epub → structured parse-failed degrade（Story 10.1 Wave B：epub 已支持，坏档不冒充成功）', async () => {
    const { h } = handler();
    const result = await h(ctx({ filePath: writeFile('bad.epub', Buffer.from('not a zip')) }));
    expect(result.output).toContain('EPUB 解析失败');
    expect(result.output).toContain('已损坏或加密');
  });

  it('path escape THROWS (mirror imageHandlers pattern B — not a graceful case)', async () => {
    const { h } = handler();
    await expect(h(ctx({ filePath: '../outside.pdf' }))).rejects.toThrow(
      /escapes project directory/,
    );
    await expect(h(ctx({ filePath: path.resolve(os.tmpdir(), 'evil.pdf') }))).rejects.toThrow(
      /escapes project directory/,
    );
  });
});

// ── REAL kernel pass (handler + real pdfjs on a hand-built PDF) ──

describe('parse_document default PDF entry', () => {
  it('a read with no authorized artifact cannot dispatch or fall back', async () => {
    const { h } = handler({ realPdf: true });
    const result = await h(ctx({ filePath: writeFile('read.pdf', '%PDF-fixture') }));
    expect(result.metadata).toMatchObject({
      kind: 'pdf',
      error: expect.stringContaining('本地 MinerU'),
    });
    expect(result.output).not.toContain('builtin-pdfjs');
  });
});

// ── Default export sanity ──

describe('parseDocumentHandler default export', () => {
  it('is a function (registered by toolExecution as parse_document)', async () => {
    expect(typeof parseDocumentHandler).toBe('function');
  });
});
