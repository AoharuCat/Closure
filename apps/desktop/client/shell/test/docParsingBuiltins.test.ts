import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
vi.mock('../main/research/documentParseService', () => ({
  readRetainedDocumentPdf: vi.fn(async () => undefined),
}));
vi.mock('../main/research/docParserConfigV2', () => ({
  readDocParserV2View: () => ({ mode: 'local' }),
  readDocParserConfig: () => ({}),
}));
vi.mock('../main/research/documentParserRuntime', () => ({
  documentParserLocalCapability: () => ({
    available: false,
    reason: 'local-runtime-not-installed',
  }),
  captureDocumentParserRuntime: vi.fn(),
}));

import {
  classifyDocumentKind,
  extractCsvText,
  extractHtmlDocText,
  extractPdfText,
  extractPdfTextLayer,
  extractPptxText,
  extractXlsxText,
} from '../main/research/docParsing';
import {
  extractEmbeddedPdfImages,
  ocrPdfPagesWithWindowsNative,
  runWindowsNativeOcr,
} from '../main/research/windowsNativeOcr';
import {
  createParseDocumentHandler,
  parseDocumentToMarkdown,
} from '../main/ipc/toolHandlers/parseDocumentHandlers';
import { ingestMaterial } from '../main/ipc/toolHandlers/materialIngest';
import { buildPdfFixture } from './fixtures/documentFixtures';
import { rmBestEffort } from './rmBestEffort';

async function buildPptxBuffer(
  slides: Array<{ num: number; lines: string[]; notes?: string }>,
): Promise<Buffer> {
  const zip = new JSZip();
  for (const slide of slides) {
    const paras = slide.lines.map((line) => `<a:p><a:r><a:t>${line}</a:t></a:r></a:p>`).join('');
    zip.file(
      `ppt/slides/slide${slide.num}.xml`,
      `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody>${paras}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    );
    if (slide.notes) {
      zip.file(
        `ppt/notesSlides/notesSlide${slide.num}.xml`,
        `<?xml version="1.0" encoding="UTF-8"?><p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${slide.notes}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
      );
    }
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function buildXlsxBuffer(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    'xl/workbook.xml',
    `<?xml version="1.0" encoding="UTF-8"?><workbook><sheets><sheet name="角色属性" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  );
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<?xml version="1.0" encoding="UTF-8"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
  );
  zip.file(
    'xl/sharedStrings.xml',
    `<?xml version="1.0" encoding="UTF-8"?><sst count="3" uniqueCount="3"><si><t>姓名</t></si><si><t>阵营</t></si><si><t>罗德岛|干员</t></si></sst>`,
  );
  zip.file(
    'xl/worksheets/sheet1.xml',
    `<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData>` +
      `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>等级</t></is></c></row>` +
      `<row r="2"><c r="A2" t="inlineStr"><is><t>阿米娅</t></is></c><c r="B2" t="s"><v>2</v></c><c r="C2"><v>80</v></c></row>` +
      `</sheetData></worksheet>`,
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

function buildScannedJpegPdf(): Buffer {
  const fakeJpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    Buffer.from('JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00payload-image-bytes', 'latin1'),
    Buffer.from([0xff, 0xd9]),
  ]);
  const head = Buffer.from(
    `%PDF-1.4\n` +
      `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n` +
      `2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n` +
      `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 4 0 R >> >> >>\nendobj\n` +
      `4 0 obj\n<< /Type /XObject /Subtype /Image /Filter /DCTDecode /Width 100 /Height 100 /Length ${fakeJpeg.length} >>\nstream\n`,
    'latin1',
  );
  const tail = Buffer.from(`\nendstream\nendobj\n%%EOF`, 'latin1');
  return Buffer.concat([head, fakeJpeg, tail]);
}

describe('docParsing built-in kernels (PDF text layer + PPTX / XLSX / CSV / HTML)', () => {
  it('classifyDocumentKind covers pptx, xlsx, csv, tsv, html, htm, and local images', () => {
    expect(classifyDocumentKind('deck.pptx')).toBe('pptx');
    expect(classifyDocumentKind('sheet.xlsx')).toBe('xlsx');
    expect(classifyDocumentKind('table.csv')).toBe('csv');
    expect(classifyDocumentKind('table.tsv')).toBe('csv');
    expect(classifyDocumentKind('article.html')).toBe('html');
    expect(classifyDocumentKind('article.htm')).toBe('html');
    expect(classifyDocumentKind('scan.png')).toBe('image');
    expect(classifyDocumentKind('photo.webp')).toBe('image');
  });

  it('extractPdfTextLayer extracts multi-page born-digital PDF text without detaching caller Buffer', async () => {
    const page1 = 'Chapter 1: Born-digital PDF text layer extraction runs locally in milliseconds.';
    const page2 = 'Chapter 2: Second page keeps line breaks and accurate character totals.';
    const pdfBuf = buildPdfFixture([page1, page2]);

    const layer = await extractPdfTextLayer(pdfBuf);
    expect(layer.pages).toBe(2);
    expect(layer.isScannedCandidate).toBe(false);
    expect(layer.totalChars).toBeGreaterThanOrEqual(60);
    expect(layer.text).toContain('Chapter 1: Born-digital PDF text layer');
    expect(layer.text).toContain('Chapter 2: Second page keeps line breaks');
    // Caller Buffer must NOT be detached by pdfjs worker transfer
    expect(pdfBuf.subarray(0, 5).toString('latin1')).toBe('%PDF-');

    const compat = await extractPdfText(pdfBuf);
    expect(compat.isScannedCandidate).toBe(false);
  }, 30_000);

  it('extractPdfTextLayer flags image-only/blank PDFs as isScannedCandidate', async () => {
    const blankPdf = buildPdfFixture(['', '   ']);
    const layer = await extractPdfTextLayer(blankPdf);
    expect(layer.pages).toBe(2);
    expect(layer.totalChars).toBe(0);
    expect(layer.isScannedCandidate).toBe(true);
  }, 30_000);

  it('extractPptxText sorts slide1..slide10 naturally and includes speaker notes', async () => {
    const buf = await buildPptxBuffer([
      { num: 10, lines: ['第十页总结'] },
      { num: 1, lines: ['第一页标题', '副标题说明'], notes: '开场口播提示' },
      { num: 2, lines: ['第二页核心论点'] },
    ]);
    const extracted = await extractPptxText(buf);
    expect(extracted.slides).toBe(3);
    expect(extracted.text.indexOf('第一页标题')).toBeLessThan(
      extracted.text.indexOf('第二页核心论点'),
    );
    expect(extracted.text.indexOf('第二页核心论点')).toBeLessThan(
      extracted.text.indexOf('第十页总结'),
    );
    expect(extracted.text).toContain('## 第 1 页');
    expect(extracted.text).toContain('开场口播提示');
  });

  it('extractXlsxText resolves sharedStrings, inlineStr, numbers, and escapes pipes into Markdown tables', async () => {
    const buf = await buildXlsxBuffer();
    const extracted = await extractXlsxText(buf);
    expect(extracted.sheets).toBe(1);
    expect(extracted.text).toContain('## 角色属性');
    expect(extracted.text).toContain('| 姓名 | 阵营 | 等级 |');
    expect(extracted.text).toContain('| 阿米娅 | 罗德岛\\|干员 | 80 |');
  });

  it('extractCsvText parses RFC-4180 quoted commas, escaped quotes, and TSV tabs into Markdown tables', () => {
    const csv = Buffer.from(
      '角色,台词,备注\n阿米娅,"你好，""博士""",主线\n凯尔希,"第一行\n第二行",医疗\n',
      'utf-8',
    );
    const md = extractCsvText(csv, { delimiter: ',' });
    expect(md).toContain('| 角色 | 台词 | 备注 |');
    expect(md).toContain('你好，"博士"');
    expect(md).toContain('第一行<br>第二行');

    const tsv = Buffer.from('ID\t名称\n01\t罗德岛\n', 'utf-8');
    expect(extractCsvText(tsv, { delimiter: '\t' })).toContain('| ID | 名称 |');
  });

  it('extractHtmlDocText strips script/style noise and converts HTML + tables to clean Markdown', async () => {
    const html = Buffer.from(
      `<!doctype html><html><head><style>body{color:red}</style><script>window.evil=1;</script></head>` +
        `<body><h1>设定档案</h1><p>核心<strong>世界观</strong>说明。</p>` +
        `<table><tr><th>项目</th><th>数值</th></tr><tr><td>源石密度</td><td>0.32u/L</td></tr></table></body></html>`,
      'utf-8',
    );
    const md = await extractHtmlDocText(html);
    expect(md).toContain('# 设定档案');
    expect(md).toContain('**世界观**');
    expect(md).toContain('| 项目 | 数值 |');
    expect(md).toContain('0.32u/L');
    expect(md).not.toContain('window.evil');
    expect(md).not.toContain('color:red');
  });
});

describe('windowsNativeOcr security & graceful degradation', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), 'win-ocr-test-'));
  });

  afterEach(() => {
    rmBestEffort(tmpDir);
  });

  it('returns null cleanly on non-Windows platforms or unsupported extensions without spawning PowerShell', async () => {
    const imgPath = path.join(tmpDir, 'scan.png');
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const execSpy = vi.fn();

    expect(
      await runWindowsNativeOcr(imgPath, { platform: 'linux', execFileFn: execSpy }),
    ).toBeNull();
    expect(
      await runWindowsNativeOcr(path.join(tmpDir, 'notes.txt'), {
        platform: 'win32',
        execFileFn: execSpy,
      }),
    ).toBeNull();
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('spawns hidden PowerShell with fixed args and passes file path strictly via env.CLOSURE_OCR_IMAGE_PATH', async () => {
    const trickyName = "scan $(calc.exe) 'quote'.png";
    const imgPath = path.join(tmpDir, trickyName);
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    let capturedCmd = '';
    let capturedArgs: readonly string[] = [];
    let capturedEnvPath = '';
    let capturedWindowsHide: boolean | undefined;

    const text = await runWindowsNativeOcr(imgPath, {
      platform: 'win32',
      execFileFn: async (cmd, args, opts) => {
        capturedCmd = cmd;
        capturedArgs = args;
        capturedEnvPath = opts.env.CLOSURE_OCR_IMAGE_PATH ?? '';
        capturedWindowsHide = opts.windowsHide;
        return { stdout: '第一行识别文字\r\n第二行识别文字\r\n', stderr: '' };
      },
    });

    expect(capturedCmd).toBe('powershell.exe');
    expect(capturedWindowsHide).toBe(true);
    expect(capturedArgs.slice(0, 6)).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-Command',
      expect.any(String),
    ]);
    // Command string MUST NOT contain the filename (anti-injection invariant)
    expect(capturedArgs[5]).not.toContain('calc.exe');
    expect(capturedEnvPath).toBe(path.resolve(imgPath));
    expect(text).toBe('第一行识别文字\n第二行识别文字');
  });

  it('extracts embedded JPEG streams from scanned PDFs and OCRs them via Windows native OCR', async () => {
    const scannedPdf = buildScannedJpegPdf();
    expect(extractEmbeddedPdfImages(scannedPdf)).toHaveLength(1);

    const ocrResult = await ocrPdfPagesWithWindowsNative(scannedPdf, {
      platform: 'win32',
      execFileFn: async () => ({ stdout: '扫描件离线识别正文', stderr: '' }),
    });
    expect(ocrResult).toEqual({
      text: '扫描件离线识别正文',
      pagesRecognized: 1,
      imagesInspected: 1,
    });
  });
});

describe('End-to-end MinerU-first + built-in fallback across parse_document, inbox, and materialIngest', () => {
  let projectDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    getDb.mockReturnValue({ prepare: () => ({ all: () => [] }) });
    projectDir = mkdtempSync(path.join(os.tmpdir(), 'doc-builtins-e2e-'));
  });

  afterEach(() => {
    rmBestEffort(projectDir);
  });

  it('honors MinerU-first when MinerU succeeds, and seamlessly falls back to pdfjs-dist & built-in Office/HTML parsers when MinerU is unavailable', async () => {
    const relPdf = 'born-digital.pdf';
    const pdfBytes = buildPdfFixture([
      'Closure built-in PDF text layer fallback ensures chat attachments and material imports succeed immediately.',
    ]);
    writeFileSync(path.join(projectDir, relPdf), pdfBytes);

    // 1) MinerU ready → MinerU wins (#102 primary default)
    const mineruReadyHandler = createParseDocumentHandler({
      parseMineruPdf: async () => ({
        ok: true,
        kind: 'pdf',
        via: 'endpoint-mineru',
        pages: 1,
        content: '# MinerU 精修稿\n精修段落。',
        notes: [],
      }),
    });
    const mineruRes = await mineruReadyHandler({
      params: { filePath: relPdf },
      projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(mineruRes.metadata).toMatchObject({ via: 'endpoint-mineru', kind: 'pdf' });
    expect(mineruRes.output).toContain('MinerU 精修稿');

    // 2) Local MinerU unavailable → automatic pdfjs-dist fallback in parse_document
    const fallbackHandler = createParseDocumentHandler({
      parseMineruPdf: async () => ({
        ok: false,
        reason: 'parse-failed',
        kind: 'pdf',
        error: 'local-runtime-not-installed',
      }),
    });
    const pdfjsRes = await fallbackHandler({
      params: { filePath: relPdf },
      projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(pdfjsRes.metadata).toMatchObject({ via: 'builtin-pdfjs', kind: 'pdf', pages: 1 });
    expect(pdfjsRes.output).toContain('Closure built-in PDF text layer fallback');

    // 3) Chat box inbox attachment kernel (parseDocumentToMarkdown on .closure/inbox/) succeeds on born-digital PDF without MinerU
    const inboxDir = path.join(projectDir, '.closure', 'inbox');
    mkdirSync(inboxDir, { recursive: true });
    writeFileSync(path.join(inboxDir, 'chat.pdf'), pdfBytes);
    const inboxRes = await parseDocumentToMarkdown(projectDir, '.closure/inbox/chat.pdf');
    expect(inboxRes.ok).toBe(true);
    if (inboxRes.ok) {
      expect(inboxRes.via).toBe('builtin-pdfjs');
      expect(inboxRes.content).toContain('Closure built-in PDF text layer fallback');
    }

    // 4) Material library import (ingestMaterial) succeeds on born-digital PDF, XLSX, PPTX, CSV, and HTML without MinerU
    const materialsDir = path.join(projectDir, 'materials');
    mkdirSync(materialsDir, { recursive: true });
    writeFileSync(path.join(materialsDir, 'ref.pdf'), pdfBytes);
    writeFileSync(path.join(materialsDir, 'cast.xlsx'), await buildXlsxBuffer());
    writeFileSync(
      path.join(materialsDir, 'deck.pptx'),
      await buildPptxBuffer([{ num: 1, lines: ['世界观演示幻灯片正文'] }]),
    );
    writeFileSync(path.join(materialsDir, 'stats.csv'), '干员,职业\n银灰,近卫\n', 'utf-8');
    writeFileSync(
      path.join(materialsDir, 'lore.html'),
      '<html><body><h2>设定文献</h2><p>源石技艺概要</p></body></html>',
      'utf-8',
    );

    const scopeInput = {
      scope: 'project' as const,
      materialsRoot: materialsDir,
      projectId: 'proj-1',
    };
    const parseDeps = { parse: (root: string, rel: string) => parseDocumentToMarkdown(root, rel) };

    const matPdf = await ingestMaterial(scopeInput, 'ref.pdf', parseDeps);
    expect(matPdf.ok).toBe(true);
    if (matPdf.ok) expect(matPdf.material.provenance.via).toBe('builtin-pdfjs');

    const matXlsx = await ingestMaterial(scopeInput, 'cast.xlsx', parseDeps);
    expect(matXlsx.ok).toBe(true);
    if (matXlsx.ok) expect(matXlsx.material.provenance.via).toBe('builtin-xlsx');

    const matPptx = await ingestMaterial(scopeInput, 'deck.pptx', parseDeps);
    expect(matPptx.ok).toBe(true);
    if (matPptx.ok) expect(matPptx.material.provenance.via).toBe('builtin-pptx');

    const matCsv = await ingestMaterial(scopeInput, 'stats.csv', parseDeps);
    expect(matCsv.ok).toBe(true);
    if (matCsv.ok) expect(matCsv.material.provenance.via).toBe('builtin-csv');

    const matHtml = await ingestMaterial(scopeInput, 'lore.html', parseDeps);
    expect(matHtml.ok).toBe(true);
    if (matHtml.ok) expect(matHtml.material.provenance.via).toBe('builtin-html');
  }, 30_000);

  it('scanned PDF and local image attachments automatically fall back to Windows native offline OCR', async () => {
    const scannedRel = 'scanned.pdf';
    const imageRel = 'screenshot.png';
    writeFileSync(path.join(projectDir, scannedRel), buildScannedJpegPdf());
    writeFileSync(path.join(projectDir, imageRel), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const handler = createParseDocumentHandler({
      platform: 'win32',
      parseMineruPdf: async () => ({
        ok: false,
        reason: 'parse-failed',
        kind: 'pdf',
        error: 'local-runtime-not-installed',
      }),
      extractPdf: async () => ({
        text: '',
        pageTexts: [''],
        pages: 1,
        totalChars: 0,
        avgCharsPerPage: 0,
        scannedPages: [1],
        isScannedCandidate: true,
      }),
      ocrPdf: async () => ({
        text: '离线 WinRT OCR 识别出的扫描件文字',
        pagesRecognized: 1,
        imagesInspected: 1,
      }),
      ocrImage: async () => '图片截图离线识别文字',
    });

    const pdfRes = await handler({
      params: { filePath: scannedRel },
      projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(pdfRes.metadata).toMatchObject({ via: 'builtin-win-ocr', kind: 'pdf', pages: 1 });
    expect(pdfRes.output).toContain('离线 WinRT OCR 识别出的扫描件文字');

    const imgRes = await handler({
      params: { filePath: imageRel },
      projectDir,
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(imgRes.metadata).toMatchObject({ via: 'builtin-win-ocr', kind: 'image' });
    expect(imgRes.output).toContain('图片截图离线识别文字');
  });
});
