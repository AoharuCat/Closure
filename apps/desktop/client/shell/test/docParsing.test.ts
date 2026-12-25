/** Real non-PDF kernels and PDF metadata only. No PDF text extraction or network. */
import { describe, expect, it } from 'vitest';
import {
  EPUB_MAX_TEXT_CHARS,
  EPUB_ZIP_MAX_ENTRIES,
  NON_UTF8_SUSPECT_RATIO,
  SCANNED_PAGE_CHAR_THRESHOLD,
  classifyDocumentKind,
  decodeTextDocument,
  decodeTextDocumentWithMeta,
  extractDocxText,
  extractEpubText,
  readPdfPageCount,
  utf8ReplacementCharRatio,
} from '@closure/media-research/research/docParsing';
import { buildDocxFixture, buildEpubFixture, buildPdfFixture } from './fixtures/documentFixtures';

// ── classifyDocumentKind ──

describe('classifyDocumentKind', () => {
  it('maps extensions first', () => {
    expect(classifyDocumentKind('a/b/设定集.pdf')).toBe('pdf');
    expect(classifyDocumentKind('角色卡.docx')).toBe('docx');
    expect(classifyDocumentKind('notes.txt')).toBe('text');
    expect(classifyDocumentKind('设定.md')).toBe('text');
    expect(classifyDocumentKind('readme.markdown')).toBe('text');
  });

  it('extension wins over a lying mime; mime fills in when informative', () => {
    expect(classifyDocumentKind('scan.pdf', 'text/plain')).toBe('pdf');
    expect(classifyDocumentKind('noext', 'application/pdf')).toBe('pdf');
    expect(
      classifyDocumentKind(
        'noext',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ),
    ).toBe('docx');
    expect(classifyDocumentKind('noext', 'text/plain')).toBe('text');
    // Story 10.1 Wave B：epub 进分类（jszip 内置路径；端点档恒不涉）。
    expect(classifyDocumentKind('noext', 'application/epub+zip')).toBe('epub');
  });

  it('uppercase extensions + newly supported office/web formats + unsupported kinds', () => {
    expect(classifyDocumentKind('DOC.PDF')).toBe('pdf');
    expect(classifyDocumentKind('book.epub')).toBe('epub');
    expect(classifyDocumentKind('BOOK.EPUB')).toBe('epub');
    expect(classifyDocumentKind('slides.PPTX')).toBe('pptx');
    expect(classifyDocumentKind('data.xlsx')).toBe('xlsx');
    expect(classifyDocumentKind('table.CSV')).toBe('csv');
    expect(classifyDocumentKind('table.tsv')).toBe('csv');
    expect(classifyDocumentKind('page.html')).toBe('html');
    expect(classifyDocumentKind('page.HTM')).toBe('html');
    expect(classifyDocumentKind('scan.png')).toBe('image');
    expect(classifyDocumentKind('archive.zip')).toBe('unsupported');
  });
});

// ── decodeTextDocument ──

describe('decodeTextDocument', () => {
  it('utf-8 decode + leading BOM strip', () => {
    expect(decodeTextDocument(Buffer.from('设定文档', 'utf-8'))).toBe('设定文档');
    expect(
      decodeTextDocument(
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('BOM 后正文', 'utf-8')]),
      ),
    ).toBe('BOM 后正文');
  });

  it('decodes GBK, GB18030 4-byte, UTF-16LE/BE with BOM, and BOM-less UTF-16 Chinese novels without mojibake', () => {
    // GBK bytes for "中文正文标题"
    const gbk = Buffer.from([
      0xd6, 0xd0, 0xce, 0xc4, 0xd5, 0xfd, 0xce, 0xc4, 0xb1, 0xea, 0xcc, 0xe2,
    ]);
    expect(decodeTextDocument(gbk)).toBe('中文正文标题');

    // GB18030 4-byte CJK Extension A sequence (0x81 0x39 0xEE 0x39 -> '㐀' U+3400) mixed with GBK Chinese
    const gb18030 = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x81, 0x39, 0xee, 0x39]);
    expect(decodeTextDocument(gb18030)).toBe('中文㐀');

    // UTF-16LE with BOM (FF FE)
    const utf16le = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('第一章 青云山\r\n风起云涌', 'utf16le'),
    ]);
    expect(decodeTextDocument(utf16le)).toBe('第一章 青云山\n风起云涌');

    // UTF-16BE with BOM (FE FF)
    const beBody = Buffer.from('第二章', 'utf16le').swap16();
    const utf16be = Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]);
    expect(decodeTextDocument(utf16be)).toBe('第二章');

    // BOM-less UTF-16LE (ASCII-heavy NUL parity sniff)
    const bomlessUtf16Le = Buffer.from('Chapter 1: Hello World', 'utf16le');
    expect(decodeTextDocument(bomlessUtf16Le)).toBe('Chapter 1: Hello World');
  });

  it('decodeTextDocumentWithMeta returns encoding and post-decode replacement ratio', () => {
    const gbk = Buffer.from([
      0xd6, 0xd0, 0xce, 0xc4, 0xd5, 0xfd, 0xce, 0xc4, 0xb1, 0xea, 0xcc, 0xe2,
    ]);
    const metaGbk = decodeTextDocumentWithMeta(gbk);
    expect(metaGbk.encoding).toBe('gb18030');
    expect(metaGbk.text).toBe('中文正文标题');
    expect(metaGbk.replacementCharRatio).toBe(0);

    const corruptedUtf8 = Buffer.from('\uFFFD'.repeat(10) + '正常文本', 'utf-8');
    const metaBad = decodeTextDocumentWithMeta(corruptedUtf8);
    expect(metaBad.encoding).toBe('utf-8');
    expect(metaBad.replacementCharRatio).toBeGreaterThan(NON_UTF8_SUSPECT_RATIO);

    // P1-4: binary / JPEG header / all 0xFE must set binarySuspect=true (never silent GB18030).
    const randBuf = Buffer.alloc(2048);
    for (let i = 0; i < randBuf.length; i += 1) randBuf[i] = (i * 197 + 13) & 0xff;
    expect(decodeTextDocumentWithMeta(randBuf).binarySuspect).toBe(true);
    const jpegLike = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), randBuf]);
    expect(decodeTextDocumentWithMeta(jpegLike).binarySuspect).toBe(true);
    expect(decodeTextDocumentWithMeta(Buffer.alloc(512, 0xfe)).binarySuspect).toBe(true);
  });
});

// ── P20 (CR 2026-08-15): non-UTF-8 detection via replacement-char ratio ──

describe('utf8ReplacementCharRatio (P20 mojibake detector)', () => {
  it('clean utf-8 (incl. CJK) → ratio 0; empty buffer → 0', () => {
    expect(utf8ReplacementCharRatio(Buffer.from('设定文档正文', 'utf-8'))).toBe(0);
    expect(utf8ReplacementCharRatio(Buffer.alloc(0))).toBe(0);
  });

  it('a GBK-style body read as utf-8 decodes to heavy U+FFFD → ratio above the 3% suspect line', () => {
    // GBK 编码的中文（每汉字 2 字节，多数非合法 utf-8 序列）。
    const gbk = Buffer.from([
      0xd6, 0xd0, 0xce, 0xc4, 0xd5, 0xfd, 0xce, 0xc4, 0xb1, 0xea, 0xcc, 0xe2,
    ]);
    const ratio = utf8ReplacementCharRatio(gbk);
    expect(ratio).toBeGreaterThan(NON_UTF8_SUSPECT_RATIO);
  });

  it('a single stray byte among healthy text stays BELOW the line (no false alarm)', () => {
    const buf = Buffer.concat([
      Buffer.from('正常的长文本内容，包含足量的合法 UTF-8 字符。'.repeat(4), 'utf-8'),
      Buffer.from([0xff]),
    ]);
    expect(utf8ReplacementCharRatio(buf)).toBeLessThanOrEqual(NON_UTF8_SUSPECT_RATIO);
  });
});

// ── extractPdfTextLayer (REAL pdfjs on hand-built fixtures) ──

// Real-kernel tests get a raised timeout (mirror parseDocumentHandlers.test.ts):
// the first call pays pdfjs module + worker init, which exceeds the 5s default
// under turbo's parallel package load (observed flaking under `pnpm test`);
// passes in isolation. 30s leaves ample headroom without masking a hang.
describe('readPdfPageCount metadata only', () => {
  it.each([['text'], [''], ['text', '']])(
    'counts original pages without extracting their content: %j',
    async (...pages) => {
      expect(await readPdfPageCount(buildPdfFixture(pages))).toEqual({ pageCount: pages.length });
    },
    30000,
  );
  it('does not invent a count for malformed input', async () => {
    expect(await readPdfPageCount(Buffer.from('not pdf'))).toEqual({
      reason: 'pdf-metadata-unavailable',
    });
  }, 30000);
});

// ── extractDocxText (REAL mammoth on a hand-built docx) ──

describe('extractDocxText', () => {
  it('extracts the paragraph text from a minimal docx package', async () => {
    const text = await extractDocxText(buildDocxFixture('Hello Closure 设定文档正文'));
    expect(text).toContain('Hello Closure 设定文档正文');
  });

  it('corrupt docx throws (handler degrades friendly)', async () => {
    await expect(extractDocxText(Buffer.from('not a zip'))).rejects.toThrow();
  });
});

// ── extractEpubText（Story 10.1 Wave B，REAL jszip + node-html-parser on hand-built epubs）──
//
// fixtures 自制（AC11 版权红线）：STORE-method zip（documentFixtures.buildEpubFixture），
// zip 条目逆序落盘——提取必须按 OPF spine 阅读序而非 zip 存储序。

describe('extractEpubText', () => {
  const LONG_BODY = (heading: string, filler: string) =>
    `<h1>${heading}</h1><p>${filler}</p><p>第二段正文与实体：A &amp; B &#x4e2d;文。</p><p>末段收尾。</p>`;

  it('好档：多文档按 spine 顺序拼接 + 块级断行 + 实体解码 + kind=text', async () => {
    const extraction = await extractEpubText(
      buildEpubFixture({
        documents: [
          { href: 'c1.xhtml', body: LONG_BODY('第一章', '墨'.repeat(80)) },
          { href: 'c2.xhtml', body: LONG_BODY('第二章', '雨'.repeat(80)) },
          { href: 'c3.xhtml', body: LONG_BODY('第三章', '风'.repeat(80)) },
        ],
      }),
    );
    expect(extraction.kind).toBe('text');
    expect(extraction.documents).toBe(3);
    expect(extraction.notes).toEqual([]);
    // spine 顺序：第一章在第二章前（zip 逆序落盘，非按 spine 会反序）。
    const lines = extraction.text.split('\n\n');
    expect(lines[0]).toBe('第一章');
    expect(extraction.text.indexOf('第一章')).toBeLessThan(extraction.text.indexOf('第二章'));
    expect(extraction.text.indexOf('第二章')).toBeLessThan(extraction.text.indexOf('第三章'));
    // 实体解码 + 块级断行：h1/p 各自成段。
    expect(lines).toContain('第二段正文与实体：A & B 中文。');
    // head/title 跳过（正文只来自 body）。
    expect(extraction.text).not.toContain('fixture');
  }, 30_000);

  it('坏 zip：typed throw（handler 降级结构化 parse-failed）', async () => {
    await expect(
      extractEpubText(Buffer.from('this is not an epub at all', 'utf-8')),
    ).rejects.toThrow(/zip 结构损坏/);
  });

  it('加密 epub（META-INF/encryption.xml）：typed throw（DRM 不硬读）', async () => {
    await expect(
      extractEpubText(
        buildEpubFixture({
          documents: [{ href: 'c1.xhtml', body: LONG_BODY('第一章', '墨'.repeat(80)) }],
          encrypted: true,
        }),
      ),
    ).rejects.toThrow(/加密/);
  });

  it('扫描图 epub：每文档平均非空白字符低于阈值 → kind=scanned（文本仍返回——降级标注非拒收）', async () => {
    const extraction = await extractEpubText(
      buildEpubFixture({
        documents: [
          { href: 'p1.xhtml', body: '<p>图</p><img src="a.png"/>' },
          { href: 'p2.xhtml', body: '<p>注</p><img src="b.png"/>' },
        ],
      }),
    );
    expect(extraction.documents).toBe(2);
    expect(extraction.avgCharsPerDoc).toBeLessThan(SCANNED_PAGE_CHAR_THRESHOLD);
    expect(extraction.kind).toBe('scanned');
    // 文本仍返回（诚实降级——材料侧标 scanned 质量信号，AC8）。
    expect(extraction.text).toContain('图');
    expect(extraction.text).toContain('注');
  }, 30_000);

  it('缺 container.xml：typed throw（结构坏档）', async () => {
    await expect(
      extractEpubText(
        buildEpubFixture({
          documents: [{ href: 'c1.xhtml', body: LONG_BODY('第一章', '墨'.repeat(80)) }],
          omitContainer: true,
        }),
      ),
    ).rejects.toThrow(/container\.xml/);
  }, 30_000);

  it('spine 引用缺失（manifest 外 idref）：跳过 + note（不整体拒收）', async () => {
    const extraction = await extractEpubText(
      buildEpubFixture({
        documents: [{ href: 'c1.xhtml', body: LONG_BODY('第一章', '墨'.repeat(80)) }],
        danglingSpineIdrefs: ['ghost-ref'],
      }),
    );
    expect(extraction.kind).toBe('text');
    expect(extraction.documents).toBe(1); // 幽灵引用不计文档数
    expect(extraction.notes.join('\n')).toContain('1 项引用');
    expect(extraction.text).toContain('第一章');
  }, 30_000);

  // ── CR 修复批（2026-09-02 BMad CR）──

  it('`<br>` = 行内断行（单 \\n）不额外段落化；块级标签才 \\n\\n 段落分隔（CR-004）', async () => {
    const extraction = await extractEpubText(
      buildEpubFixture({
        documents: [
          {
            href: 'addr.xhtml',
            body: '<p>上海市徐汇区<br/>某路 100 弄<br/>3 号楼 502 室</p><p>下一处地址</p>',
          },
        ],
      }),
    );
    const paras = extraction.text.split('\n\n');
    expect(paras).toEqual([
      '上海市徐汇区\n某路 100 弄\n3 号楼 502 室', // br 密集折行 = 同段三行（地址/诗句形态）
      '下一处地址', // 块级 <p> 边界 = 段落空行分隔
    ]);
  }, 30_000);

  it('fixture 形态（CR-016）：mimetype 固定首位未压缩条目（EPUB 规范）；其余逆序落盘仍按 spine 提取', async () => {
    const buf = buildEpubFixture({
      documents: [
        { href: 'c1.xhtml', body: LONG_BODY('第一章', '墨'.repeat(80)) },
        { href: 'c2.xhtml', body: LONG_BODY('第二章', '雨'.repeat(80)) },
      ],
    });
    // 首个本地文件头（30 字节固定段）：名字段 = mimetype、method=STORE（未压缩）、
    // 数据体紧跟（'application/epub+zip' 未压缩可直读）。
    expect(buf.readUInt16LE(26)).toBe('mimetype'.length);
    expect(buf.slice(30, 30 + 'mimetype'.length).toString('latin1')).toBe('mimetype');
    expect(buf.readUInt16LE(8)).toBe(0); // method: store
    expect(buf.slice(38, 38 + 'application/epub+zip'.length).toString('latin1')).toBe(
      'application/epub+zip',
    );
    // mimetype 之后的条目仍逆序：spine 序提取不受存储序影响的证明保持成立。
    const extraction = await extractEpubText(buf);
    expect(extraction.text.indexOf('第一章')).toBeLessThan(extraction.text.indexOf('第二章'));
  }, 30_000);

  it('单条目声明解压尺寸超上限（CR-020）：inflate 前预检跳过——不物化解压炸弹，诚实 note', async () => {
    const extraction = await extractEpubText(
      buildEpubFixture({
        documents: [
          { href: 'c1.xhtml', body: LONG_BODY('第一章', '墨'.repeat(80)) },
          {
            href: 'bomb.xhtml',
            body: '<p>小体量但谎报巨解压尺寸</p>',
            declaredUncompressedSize: EPUB_MAX_TEXT_CHARS * 3 + 1, // 声明字节 > cap×3 防炸阈（真实常量）
          },
        ],
      }),
    );
    expect(extraction.documents).toBe(1); // 炸弹条目未解压、不计文档
    expect(extraction.text).toContain('第一章');
    expect(extraction.text).not.toContain('谎报');
    expect(extraction.notes.join('\n')).toContain('跳过解压');
  }, 30_000);

  it('实际累计超上限（CR-020）：逐文档累计即停——截断于超限文档、后续不读（诚实 note）', async () => {
    const extraction = await extractEpubText(
      buildEpubFixture({
        documents: [
          { href: 'a.xhtml', body: `<p>${'墨'.repeat(80)}</p>` },
          { href: 'b.xhtml', body: `<p>${'雨'.repeat(80)}</p>` },
          { href: 'c.xhtml', body: `<p>${'风'.repeat(80)}</p>` },
          { href: 'd.xhtml', body: `<p>${'雪'.repeat(80)}</p>` },
        ],
      }),
      { maxTextChars: 200 }, // 测试缝注入小上限：a(80)+b(80)≤200；+c(80)=240>200 → 截断于 c
    );
    expect(extraction.documents).toBe(3);
    expect(extraction.text).toContain('风'); // 超限文档本身已物化（先物化后累计）……
    expect(extraction.text).not.toContain('雪'); // ……但其后的 d 不再读
    expect(extraction.notes.join('\n')).toContain('已截断');
  }, 30_000);

  it('container.xml full-path URI 编码（%20）：decode 后命中 OPF（CR-021）', async () => {
    const extraction = await extractEpubText(
      buildEpubFixture({
        opfZipPath: 'OEBPS/My Book/content.opf', // zip 内实际条目（含空格）
        containerFullPath: 'OEBPS/My%20Book/content.opf', // container 声明（URI 编码形态）
        documents: [{ href: 'c1.xhtml', body: LONG_BODY('第一章', '墨'.repeat(80)) }],
      }),
    );
    expect(extraction.kind).toBe('text');
    expect(extraction.text).toContain('第一章');
  }, 30_000);

  it('spine 未知/缺 media-type：不静默丢——note 记 skipped；已知非正文（图片）静默跳过（CR-022）', async () => {
    const extraction = await extractEpubText(
      buildEpubFixture({
        documents: [
          { href: 'c1.xhtml', body: LONG_BODY('第一章', '墨'.repeat(80)) },
          {
            href: 'weird.xhtml',
            body: '<p>神秘格式内容</p>',
            mediaType: 'application/octet-stream',
          },
          { href: 'nomt.xhtml', body: '<p>未声明类型</p>', mediaType: '' },
          { href: 'cover.png', body: '', mediaType: 'image/png' },
        ],
      }),
    );
    expect(extraction.documents).toBe(1); // 只有 c1 是可读文本文档
    const notes = extraction.notes.join('\n');
    expect(notes).toContain('spine item doc1 media-type application/octet-stream skipped');
    expect(notes).toContain('spine item doc2 media-type none skipped');
    expect(notes).not.toContain('image/png'); // 已知非正文 = 合法跳过，不 note
    expect(extraction.text).toContain('第一章');
  }, 30_000);

  it('Wave 1.4：EPUB 5,000 条目合法通过（EPUB_ZIP_MAX_ENTRIES=12,000）', async () => {
    expect(EPUB_ZIP_MAX_ENTRIES).toBe(12_000);
    const JSZip = (await import('jszip')).default;
    const zip = new JSZip();
    zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
    zip.file(
      'META-INF/container.xml',
      '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    );
    zip.file(
      'OEBPS/content.opf',
      '<package xmlns="http://www.idpf.org/2007/opf" version="2.0"><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>',
    );
    zip.file('OEBPS/c1.xhtml', `<html><body>${LONG_BODY('第一章', '墨'.repeat(80))}</body></html>`);
    for (let i = 0; i < 4_998; i += 1) {
      zip.file(`OEBPS/res/r${i}.txt`, 'x', { compression: 'STORE' });
    }
    const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
    const extraction = await extractEpubText(buf);
    expect(extraction.kind).toBe('text');
    expect(extraction.text).toContain('第一章');
  }, 30_000);

  it('Wave 1.4 / P0-2：< 4 KiB 压缩炸弹（~3 KiB -> 3 MB）及 compressedSize=0 均触发 ZIP_BOMB_LIMIT_EXCEEDED', async () => {
    const JSZip = (await import('jszip')).default;
    const makeZip = async (body: string): Promise<Buffer> => {
      const zip = new JSZip();
      zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
      zip.file(
        'META-INF/container.xml',
        '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      );
      zip.file(
        'OEBPS/content.opf',
        '<package xmlns="http://www.idpf.org/2007/opf" version="2.0"><manifest><item id="b" href="bomb.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="b"/></spine></package>',
      );
      zip.file('OEBPS/bomb.xhtml', body, {
        compression: 'DEFLATE',
        compressionOptions: { level: 9 },
      });
      return zip.generateAsync({ type: 'nodebuffer' });
    };

    const smallBomb = await makeZip(`<html><body><p>${'A'.repeat(3_000_000)}</p></body></html>`);
    const loaded = await JSZip.loadAsync(smallBomb);
    const meta = (
      loaded.file('OEBPS/bomb.xhtml') as unknown as { _data?: { compressedSize?: number } }
    )._data;
    expect(meta?.compressedSize ?? 0).toBeLessThan(4 * 1024);
    await expect(extractEpubText(smallBomb)).rejects.toThrow(/ZIP_BOMB_LIMIT_EXCEEDED/);

    // Verify compressedSize === 0 is also rejected directly by the ratio guard (never bypassed).
    const origLoad = JSZip.loadAsync;
    const loadSpy = (await import('vitest')).vi
      .spyOn(JSZip, 'loadAsync')
      .mockImplementationOnce(async (data) => {
        const archive = await origLoad.call(JSZip, data);
        const bomb = archive.file('OEBPS/bomb.xhtml') as unknown as {
          _data?: { compressedSize?: number };
        };
        if (bomb?._data) bomb._data.compressedSize = 0;
        return archive;
      });
    try {
      const zeroCase = await makeZip(`<html><body><p>${'B'.repeat(120_000)}</p></body></html>`);
      await expect(extractEpubText(zeroCase)).rejects.toThrow(/ZIP_BOMB_LIMIT_EXCEEDED/);
    } finally {
      loadSpy.mockRestore();
    }
  }, 30_000);
});
