import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildManuscriptVisualExport,
  resolveManuscriptVisualBundle,
  type ExportChapterInput,
  type VisualExportProjectBindings,
} from '../main/fs/manuscriptExportVisuals';
import type { InlineVisualPathAuthorityEntry } from '../main/fs/manuscriptExportSanitizer';
import { allowPath } from '../main/core/pathGuard';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeSyntheticPng(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01])),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const tempDirs: string[] = [];
function createTempProject(
  profile?: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-r15-vol-cover-'));
  allowPath(dir);
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'assets', 'images'), { recursive: true });
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  if (profile) {
    mkdirSync(path.join(dir, 'settings'), { recursive: true });
    writeFileSync(
      path.join(dir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: profile }),
      'utf8',
    );
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function extractEpubSpineIds(opfXml: string): string[] {
  const ids: string[] = [];
  const re = /<itemref\s+idref="([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(opfXml)) !== null) ids.push(m[1]!);
  return ids;
}

async function exportAllFourFormats(params: {
  projectPath: string;
  title: string;
  chapters: readonly ExportChapterInput[];
  bindings: VisualExportProjectBindings;
  exportScope?: 'public_only' | 'full_archive';
  bookDistributionProfile?: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18';
  visualPathAuthority?: ReadonlyMap<string, InlineVisualPathAuthorityEntry>;
  authoritativeAllowAdult?: boolean;
  publicOnlyRedaction?: boolean;
}) {
  const common = {
    projectPath: params.projectPath,
    title: params.title,
    chapters: params.chapters,
    bindings: params.bindings,
    exportScope: params.exportScope,
    bookDistributionProfile: params.bookDistributionProfile,
    visualPathAuthority: params.visualPathAuthority,
    authoritativeAllowAdult: params.authoritativeAllowAdult,
    visualOptions: {
      includeCover: false,
      includeVolumeCovers: true,
      includeChapterIllustrations: true,
      includeSceneIllustrations: true,
      publicOnlyRedaction: params.publicOnlyRedaction ?? true,
      markdownImageMode: 'bundle_zip_with_images' as const,
    },
  };
  const [docx, pdf, md, epub3] = await Promise.all([
    buildManuscriptVisualExport({ ...common, format: 'docx' }),
    buildManuscriptVisualExport({ ...common, format: 'pdf' }),
    buildManuscriptVisualExport({ ...common, format: 'md' }),
    buildManuscriptVisualExport({ ...common, format: 'epub3' }),
  ]);
  return { docx, pdf, md, epub3 };
}

describe('Round 15 [Micro P1-2] Shell manuscript visual export — volume covers across DOCX/PDF/MD/EPUB3', () => {
  it('places 2 volume covers strictly before each volume first chapter across DOCX, PDF-HTML, Markdown ZIP, and EPUB 3', async () => {
    const projectDir = createTempProject('public_serialized');
    writeFileSync(
      path.join(projectDir, 'assets/images/vol-1-cover.png'),
      makeSyntheticPng(832, 1216),
    );
    writeFileSync(
      path.join(projectDir, 'assets/images/vol-2-cover.png'),
      makeSyntheticPng(840, 1220),
    );

    const chapters: ExportChapterInput[] = [
      { id: 'ch-1', title: '第一章 雪落青云渡', body: '第一卷第一章正文。' },
      { id: 'ch-2', title: '第二章 孤灯剑影', body: '第一卷第二章正文。' },
      { id: 'ch-3', title: '第三章 暗潮将至', body: '第二卷首章正文。' },
      { id: 'ch-4', title: '第四章 破晓长街', body: '第二卷末章正文。' },
    ];
    const bindings: VisualExportProjectBindings = {
      volumes: [
        {
          volumeId: 'vol-1',
          volumeTitle: '第一卷 寒江初雪',
          chapterIds: ['ch-1', 'ch-2'],
          cover: {
            assetId: 'vol-1-cover',
            relativePath: 'assets/images/vol-1-cover.png',
            caption: '第一卷扉页彩图',
          },
        },
        {
          volumeId: 'vol-2',
          volumeTitle: '第二卷 暗潮涌动',
          chapterIds: ['ch-3', 'ch-4'],
          cover: {
            assetId: 'vol-2-cover',
            relativePath: 'assets/images/vol-2-cover.png',
            caption: '第二卷扉页彩图',
          },
        },
      ],
    };

    const { docx, pdf, md, epub3 } = await exportAllFourFormats({
      projectPath: projectDir,
      title: '双卷长篇',
      chapters,
      bindings,
    });

    // Preflight coverage matches across all 4 formats
    for (const res of [docx, pdf, md, epub3]) {
      expect(res.preflight.volumeCoverCoverage).toEqual({ covered: 2, total: 2 });
      expect(res.embeddedAssetCount).toBe(2);
    }

    // 1. DOCX: vol-1 cover < ch-1 < ch-2 < vol-2 cover < ch-3 < ch-4
    const docxZip = await JSZip.loadAsync(docx.buffer!);
    const docXml = await docxZip.file('word/document.xml')!.async('string');
    const relsXml = await docxZip.file('word/_rels/document.xml.rels')!.async('string');
    expect(relsXml).toContain('media/vol-1-cover-');
    expect(relsXml).toContain('media/vol-2-cover-');
    const docxOrder = [
      docXml.indexOf('第一卷 寒江初雪'),
      docXml.indexOf('第一卷扉页彩图'),
      docXml.indexOf('第一章 雪落青云渡'),
      docXml.indexOf('第二章 孤灯剑影'),
      docXml.indexOf('第二卷 暗潮涌动'),
      docXml.indexOf('第二卷扉页彩图'),
      docXml.indexOf('第三章 暗潮将至'),
      docXml.indexOf('第四章 破晓长街'),
    ];
    expect(docxOrder.every((pos) => pos > 0)).toBe(true);
    for (let i = 1; i < docxOrder.length; i += 1) {
      expect(docxOrder[i]).toBeGreaterThan(docxOrder[i - 1]!);
    }

    // 2. PDF-HTML: volume-cover-page sections before each volume's first chapter
    const html = pdf.html!;
    const pdfOrder = [
      html.indexOf('第一卷扉页彩图'),
      html.indexOf('第一章 雪落青云渡'),
      html.indexOf('第二章 孤灯剑影'),
      html.indexOf('第二卷扉页彩图'),
      html.indexOf('第三章 暗潮将至'),
      html.indexOf('第四章 破晓长街'),
    ];
    expect(pdfOrder.every((pos) => pos > 0)).toBe(true);
    for (let i = 1; i < pdfOrder.length; i += 1) {
      expect(pdfOrder[i]).toBeGreaterThan(pdfOrder[i - 1]!);
    }

    // 3. Markdown ZIP: assets embedded & exact ordering in manuscript.md
    expect(md.buffer).toBeInstanceOf(Buffer);
    const mdZip = await JSZip.loadAsync(md.buffer!);
    const mdContent = await mdZip.file('manuscript.md')!.async('string');
    const mdMedia = Object.keys(mdZip.files).filter((k) => k.startsWith('assets/vol-'));
    expect(mdMedia).toHaveLength(2);
    const mdOrder = [
      mdContent.indexOf('## 第一卷 寒江初雪'),
      mdContent.indexOf('![第一卷扉页彩图](assets/vol-1-cover-'),
      mdContent.indexOf('## 第一章 雪落青云渡'),
      mdContent.indexOf('## 第二章 孤灯剑影'),
      mdContent.indexOf('## 第二卷 暗潮涌动'),
      mdContent.indexOf('![第二卷扉页彩图](assets/vol-2-cover-'),
      mdContent.indexOf('## 第三章 暗潮将至'),
      mdContent.indexOf('## 第四章 破晓长街'),
    ];
    expect(mdOrder.every((pos) => pos >= 0)).toBe(true);
    for (let i = 1; i < mdOrder.length; i += 1) {
      expect(mdOrder[i]).toBeGreaterThan(mdOrder[i - 1]!);
    }

    // 4. EPUB 3: spine strictly interleaves volume-1 before chapter-1 and volume-2 before chapter-3 (NEVER piled at book end!)
    const epubZip = await JSZip.loadAsync(epub3.buffer!);
    const opf = await epubZip.file('OEBPS/content.opf')!.async('string');
    const nav = await epubZip.file('OEBPS/nav.xhtml')!.async('string');
    expect(extractEpubSpineIds(opf)).toEqual([
      'volume-1',
      'chapter-1',
      'chapter-2',
      'volume-2',
      'chapter-3',
      'chapter-4',
    ]);
    const navOrder = [
      nav.indexOf('第一卷 寒江初雪'),
      nav.indexOf('第一章 雪落青云渡'),
      nav.indexOf('第二卷 暗潮涌动'),
      nav.indexOf('第三章 暗潮将至'),
    ];
    for (let i = 1; i < navOrder.length; i += 1) {
      expect(navOrder[i]).toBeGreaterThan(navOrder[i - 1]!);
    }
  });

  it('anchors volume cover to the next surviving chapter when chapter 1 is deselected or filtered out by dual-track', async () => {
    const projectDir = createTempProject('dual_track_hybrid');
    writeFileSync(
      path.join(projectDir, 'assets/images/vol-1-cover.png'),
      makeSyntheticPng(832, 1216),
    );
    writeFileSync(
      path.join(projectDir, 'assets/images/vol-2-cover.png'),
      makeSyntheticPng(832, 1216),
    );

    // ch-1 is internal_unlocked (filtered out in public_only), while vol-1.chapterIds still lists ['ch-1', 'ch-2']
    const chapters: ExportChapterInput[] = [
      {
        id: 'ch-1',
        title: '第一章 内部序幕',
        distributionMode: 'internal_unlocked',
        body: '内部解限正文不可泄露。',
      },
      { id: 'ch-2', title: '第二章 雪夜客栈', body: '第一卷下一入选章正文。' },
      { id: 'ch-3', title: '第三章 风起长堤', body: '第二卷首章正文。' },
    ];
    const bindings: VisualExportProjectBindings = {
      volumes: [
        {
          volumeId: 'vol-1',
          volumeTitle: '第一卷 初雪',
          chapterIds: ['ch-1', 'ch-2'],
          cover: {
            assetId: 'vol-1-cover',
            relativePath: 'assets/images/vol-1-cover.png',
            caption: '卷一封面',
          },
        },
        {
          volumeId: 'vol-2',
          volumeTitle: '第二卷 长风',
          chapterIds: ['ch-3'],
          cover: {
            assetId: 'vol-2-cover',
            relativePath: 'assets/images/vol-2-cover.png',
            caption: '卷二封面',
          },
        },
      ],
    };

    const resolved = resolveManuscriptVisualBundle({
      projectPath: projectDir,
      chapters,
      bindings,
      exportScope: 'public_only',
      visualOptions: { includeCover: false, includeVolumeCovers: true, publicOnlyRedaction: true },
    });
    expect(resolved.volumeChapterStarts.get('ch-2')?.volumeId).toBe('vol-1');
    expect(resolved.volumeChapterStarts.get('ch-3')?.volumeId).toBe('vol-2');
    expect(resolved.volumeChapterStarts.has('ch-1')).toBe(false);

    const { docx, pdf, md, epub3 } = await exportAllFourFormats({
      projectPath: projectDir,
      title: '双轨缺首章测试',
      chapters,
      bindings,
      exportScope: 'public_only',
    });

    // DOCX
    const docxXml = await (await JSZip.loadAsync(docx.buffer!))
      .file('word/document.xml')!
      .async('string');
    expect(docxXml).not.toContain('内部解限正文不可泄露');
    expect(docxXml.indexOf('卷一封面')).toBeGreaterThan(0);
    expect(docxXml.indexOf('卷一封面')).toBeLessThan(docxXml.indexOf('第二章 雪夜客栈'));
    expect(docxXml.indexOf('第二章 雪夜客栈')).toBeLessThan(docxXml.indexOf('卷二封面'));
    expect(docxXml.indexOf('卷二封面')).toBeLessThan(docxXml.indexOf('第三章 风起长堤'));

    // PDF-HTML
    expect(pdf.html).not.toContain('内部解限正文不可泄露');
    expect(pdf.html!.indexOf('卷一封面')).toBeGreaterThan(0);
    expect(pdf.html!.indexOf('卷一封面')).toBeLessThan(pdf.html!.indexOf('第二章 雪夜客栈'));
    expect(pdf.html!.indexOf('第二章 雪夜客栈')).toBeLessThan(pdf.html!.indexOf('卷二封面'));
    expect(pdf.html!.indexOf('卷二封面')).toBeLessThan(pdf.html!.indexOf('第三章 风起长堤'));

    // Markdown ZIP
    const mdText = await (await JSZip.loadAsync(md.buffer!)).file('manuscript.md')!.async('string');
    expect(mdText).not.toContain('内部解限正文不可泄露');
    expect(mdText.indexOf('![卷一封面](assets/vol-1-cover-')).toBeGreaterThan(0);
    expect(mdText.indexOf('![卷一封面](assets/vol-1-cover-')).toBeLessThan(
      mdText.indexOf('## 第二章 雪夜客栈'),
    );
    expect(mdText.indexOf('## 第二章 雪夜客栈')).toBeLessThan(
      mdText.indexOf('![卷二封面](assets/vol-2-cover-'),
    );
    expect(mdText.indexOf('![卷二封面](assets/vol-2-cover-')).toBeLessThan(
      mdText.indexOf('## 第三章 风起长堤'),
    );

    // EPUB 3
    const epubOpf = await (await JSZip.loadAsync(epub3.buffer!))
      .file('OEBPS/content.opf')!
      .async('string');
    expect(extractEpubSpineIds(epubOpf)).toEqual([
      'volume-1',
      'chapter-1',
      'volume-2',
      'chapter-2',
    ]);
  });

  it('infers volumeChapterStarts from chapter volumeId/phaseId when vol.chapterIds is omitted, and keeps legacy unanchored covers consistent across all 4 formats', async () => {
    const projectDir = createTempProject('public_serialized');
    writeFileSync(path.join(projectDir, 'assets/images/vol-a.png'), makeSyntheticPng(832, 1216));
    writeFileSync(path.join(projectDir, 'assets/images/vol-b.png'), makeSyntheticPng(832, 1216));

    // Case A: vol.chapterIds omitted, chapters carry volumeId / phaseId
    const chaptersWithMeta: ExportChapterInput[] = [
      { id: 'c1', title: '第一章', volumeId: 'vol-a', body: '卷A正文。' },
      { id: 'c2', title: '第二章', phaseId: 'vol-b', body: '卷B正文。' },
    ];
    const bindingsWithoutChapterIds: VisualExportProjectBindings = {
      volumes: [
        {
          volumeId: 'vol-a',
          volumeTitle: '上卷',
          cover: { assetId: 'cov-a', relativePath: 'assets/images/vol-a.png', caption: '上卷封面' },
        },
        {
          volumeId: 'vol-b',
          volumeTitle: '下卷',
          cover: { assetId: 'cov-b', relativePath: 'assets/images/vol-b.png', caption: '下卷封面' },
        },
      ],
    };

    const metaRes = await exportAllFourFormats({
      projectPath: projectDir,
      title: '兜底反推测试',
      chapters: chaptersWithMeta,
      bindings: bindingsWithoutChapterIds,
    });
    const docxXml = await (await JSZip.loadAsync(metaRes.docx.buffer!))
      .file('word/document.xml')!
      .async('string');
    expect(docxXml.indexOf('上卷封面')).toBeLessThan(docxXml.indexOf('第一章'));
    expect(docxXml.indexOf('第一章')).toBeLessThan(docxXml.indexOf('下卷封面'));
    expect(docxXml.indexOf('下卷封面')).toBeLessThan(docxXml.indexOf('第二章'));
    expect(metaRes.pdf.html!.indexOf('上卷封面')).toBeLessThan(metaRes.pdf.html!.indexOf('第一章'));
    expect(metaRes.pdf.html!.indexOf('下卷封面')).toBeLessThan(metaRes.pdf.html!.indexOf('第二章'));
    expect(metaRes.md.text!.indexOf('![上卷封面]')).toBeLessThan(
      metaRes.md.text!.indexOf('## 第一章'),
    );
    expect(metaRes.md.text!.indexOf('![下卷封面]')).toBeLessThan(
      metaRes.md.text!.indexOf('## 第二章'),
    );
    const epubOpf = await (await JSZip.loadAsync(metaRes.epub3.buffer!))
      .file('OEBPS/content.opf')!
      .async('string');
    expect(extractEpubSpineIds(epubOpf)).toEqual([
      'volume-1',
      'chapter-1',
      'volume-2',
      'chapter-2',
    ]);

    // Case B: Legacy caller omits chapterIds AND chapters have no volumeId/phaseId/volumeTitle
    // All 4 formats must consistently emit the resolved cover without contradicting preflight coverage.
    const legacyChapters: ExportChapterInput[] = [
      { id: 'only-1', title: '唯一章', body: '纯正文。' },
    ];
    const legacyBindings: VisualExportProjectBindings = {
      volumes: [
        {
          volumeId: 'vol-legacy',
          volumeTitle: '典藏卷',
          cover: {
            assetId: 'cov-legacy',
            relativePath: 'assets/images/vol-a.png',
            caption: '典藏卷封',
          },
        },
      ],
    };
    const legacyRes = await exportAllFourFormats({
      projectPath: projectDir,
      title: '旧调用兼容测试',
      chapters: legacyChapters,
      bindings: legacyBindings,
    });
    for (const res of [legacyRes.docx, legacyRes.pdf, legacyRes.md, legacyRes.epub3]) {
      expect(res.preflight.volumeCoverCoverage).toEqual({ covered: 1, total: 1 });
      expect(res.embeddedAssetCount).toBe(1);
    }
    const legacyDocxXml = await (await JSZip.loadAsync(legacyRes.docx.buffer!))
      .file('word/document.xml')!
      .async('string');
    expect(legacyDocxXml).toContain('典藏卷封');
    expect(legacyRes.pdf.html).toContain('典藏卷封');
    expect(legacyRes.md.text).toContain('![典藏卷封](assets/cov-legacy-');
    expect(legacyRes.md.buffer).toBeInstanceOf(Buffer);
    const legacyEpubOpf = await (await JSZip.loadAsync(legacyRes.epub3.buffer!))
      .file('OEBPS/content.opf')!
      .async('string');
    expect(extractEpubSpineIds(legacyEpubOpf)).toEqual(['chapter-1', 'volume-1']);
  });

  it('Fail-Closed blocks adult_only volume covers in all-ages exports across DOCX, PDF-HTML, Markdown ZIP, and EPUB 3 (including SQLite authority override)', async () => {
    const projectDir = createTempProject('public_serialized');
    writeFileSync(
      path.join(projectDir, 'assets/images/vol-1-public.png'),
      makeSyntheticPng(832, 1216),
    );
    writeFileSync(
      path.join(projectDir, 'assets/images/vol-2-r18-secret.png'),
      makeSyntheticPng(832, 1216),
    );

    // Even if renderer lies adultOnly: false, main-process visualPathAuthority marks vol-2 as adult_only!
    const authority = new Map<string, InlineVisualPathAuthorityEntry>([
      [
        'assets/images/vol-2-r18-secret.png',
        {
          assetId: 'vol-2-r18',
          relativePath: 'assets/images/vol-2-r18-secret.png',
          deletedAt: null,
          rail: 'adult_only',
        },
      ],
    ]);

    const chapters: ExportChapterInput[] = [
      { id: 'ch-1', title: '第一章 公开启程', body: '第一卷公开正文。' },
      { id: 'ch-2', title: '第二章 公开续篇', body: '第二卷公开正文。' },
    ];
    const bindings: VisualExportProjectBindings = {
      volumes: [
        {
          volumeId: 'vol-1',
          volumeTitle: '第一卷 阳光卷',
          chapterIds: ['ch-1'],
          cover: {
            assetId: 'vol-1-pub',
            relativePath: 'assets/images/vol-1-public.png',
            caption: '第一卷公开封',
          },
        },
        {
          volumeId: 'vol-2',
          volumeTitle: '第二卷 暗夜卷',
          chapterIds: ['ch-2'],
          cover: {
            assetId: 'vol-2-r18',
            relativePath: 'assets/images/vol-2-r18-secret.png',
            caption: '绝密R18卷封',
            adultOnly: false,
          },
        },
      ],
    };

    // Even with spoofed exportScope: 'full_archive' & publicOnlyRedaction: false on a public_serialized book!
    const { docx, pdf, md, epub3 } = await exportAllFourFormats({
      projectPath: projectDir,
      title: '全龄禁泄成人卷封测试',
      chapters,
      bindings,
      exportScope: 'full_archive',
      visualPathAuthority: authority,
      authoritativeAllowAdult: false,
      publicOnlyRedaction: false,
    });

    for (const res of [docx, pdf, md, epub3]) {
      expect(res.embeddedAssetCount).toBe(1);
      expect(res.preflight.volumeCoverCoverage).toEqual({ covered: 1, total: 2 });
      expect(res.preflight.redactedHiddenCount).toBeGreaterThanOrEqual(1);
      expect(
        res.preflight.issues.some(
          (i) => i.code === 'adult_rail_asset_blocked' && i.subjectId === 'vol-2',
        ),
      ).toBe(true);
    }

    // DOCX: vol-1 embedded, vol-2-r18 absent
    const docxZip = await JSZip.loadAsync(docx.buffer!);
    const docXml = await docxZip.file('word/document.xml')!.async('string');
    expect(docXml).toContain('第一卷公开封');
    expect(docXml).not.toContain('绝密R18卷封');
    expect(Object.keys(docxZip.files).some((k) => k.includes('vol-2-r18'))).toBe(false);

    // PDF-HTML: vol-1 embedded, vol-2-r18 absent
    expect(pdf.html).toContain('第一卷公开封');
    expect(pdf.html).not.toContain('绝密R18卷封');
    expect(pdf.html).not.toContain('vol-2-r18');

    // Markdown ZIP: vol-1 embedded, vol-2-r18 absent
    const mdZip = await JSZip.loadAsync(md.buffer!);
    const mdText = await mdZip.file('manuscript.md')!.async('string');
    expect(mdText).toContain('第一卷公开封');
    expect(mdText).not.toContain('绝密R18卷封');
    expect(Object.keys(mdZip.files).some((k) => k.includes('vol-2-r18'))).toBe(false);

    // EPUB 3: vol-1 embedded before chapter-1, no volume-2.xhtml, no vol-2-r18 image
    const epubZip = await JSZip.loadAsync(epub3.buffer!);
    const opf = await epubZip.file('OEBPS/content.opf')!.async('string');
    expect(extractEpubSpineIds(opf)).toEqual(['volume-1', 'chapter-1', 'chapter-2']);
    expect(epubZip.file('OEBPS/volume-2.xhtml')).toBeNull();
    expect(Object.keys(epubZip.files).some((k) => k.includes('vol-2-r18'))).toBe(false);
  });

  it('[P2-5] tolerates malformed disk visual-export-bindings.json volumes and excludes invisible volumes without chapterIds when all their chapters are filtered by dual-track', async () => {
    const projectDir = createTempProject('dual_track_hybrid');
    writeFileSync(
      path.join(projectDir, 'assets/images/vol-1-pub.png'),
      makeSyntheticPng(832, 1216),
    );
    writeFileSync(
      path.join(projectDir, 'assets/images/vol-2-hidden-cover.png'),
      makeSyntheticPng(832, 1216),
    );

    // Part A: Malformed disk visual-export-bindings.json with non-string/missing volumeId & volumeTitle must never throw TypeError
    mkdirSync(path.join(projectDir, '.closure'), { recursive: true });
    writeFileSync(
      path.join(projectDir, '.closure', 'visual-export-bindings.json'),
      JSON.stringify({
        volumes: [
          {},
          { volumeId: 123, volumeTitle: null, cover: null },
          {
            volumeId: null,
            volumeTitle: 456,
            cover: { assetId: 'malformed-vol', relativePath: 'assets/images/vol-1-pub.png' },
          },
          ['not-an-object'],
        ],
      }),
      'utf8',
    );
    const malformedRes = await buildManuscriptVisualExport({
      projectPath: projectDir,
      title: '畸形磁盘绑定容错测试',
      format: 'pdf',
      chapters: [{ id: 'ch-1', title: '第一章', body: '正文。' }],
      visualOptions: { includeCover: false, includeVolumeCovers: true, publicOnlyRedaction: true },
    });
    expect(malformedRes.ok).toBe(true);
    expect(malformedRes.preflight.volumeCoverCoverage).toEqual({ covered: 1, total: 3 });

    // Part B: Volumes WITHOUT vol.chapterIds whose raw chapters (matched by volumeId/phaseId or volumeTitle)
    // are ALL filtered out by dual-track public_only MUST be excluded across all 4 formats (never dumped at book end!)
    const chapters: ExportChapterInput[] = [
      { id: 'ch-1', title: '第一章 公开章', volumeId: 'vol-1', body: '公开正文。' },
      {
        id: 'ch-2',
        title: '第二章 隐藏卷章',
        phaseId: 'vol-hidden-id',
        distributionMode: 'internal_unlocked',
        body: '隐藏卷一正文。',
      },
      {
        id: 'ch-3',
        title: '第三章 隐藏卷二章',
        volumeTitle: '第三卷 隐身标题卷',
        distributionMode: 'internal_unlocked',
        body: '隐藏卷二正文。',
      },
    ];
    const bindingsWithoutChapterIds: VisualExportProjectBindings = {
      volumes: [
        {
          volumeId: 'vol-1',
          volumeTitle: '第一卷 公开卷',
          cover: {
            assetId: 'vol-1-pub',
            relativePath: 'assets/images/vol-1-pub.png',
            caption: '公开卷封',
          },
        },
        {
          volumeId: 'vol-hidden-id',
          volumeTitle: '第二卷 隐身ID卷',
          cover: {
            assetId: 'vol-hidden-1',
            relativePath: 'assets/images/vol-2-hidden-cover.png',
            caption: '隐身ID卷封',
          },
        },
        {
          volumeId: 'vol-hidden-title',
          volumeTitle: '第三卷 隐身标题卷',
          cover: {
            assetId: 'vol-hidden-2',
            relativePath: 'assets/images/vol-2-hidden-cover.png',
            caption: '隐身标题卷封',
          },
        },
      ],
    };

    const { docx, pdf, md, epub3 } = await exportAllFourFormats({
      projectPath: projectDir,
      title: '无chapterIds隐身卷过滤测试',
      chapters,
      bindings: bindingsWithoutChapterIds,
      exportScope: 'public_only',
    });

    for (const res of [docx, pdf, md, epub3]) {
      expect(res.preflight.volumeCoverCoverage).toEqual({ covered: 1, total: 1 });
      expect(res.embeddedAssetCount).toBe(1);
    }

    const docxXml = await (await JSZip.loadAsync(docx.buffer!))
      .file('word/document.xml')!
      .async('string');
    expect(docxXml).toContain('公开卷封');
    expect(docxXml).not.toContain('隐身ID卷封');
    expect(docxXml).not.toContain('隐身标题卷封');
    expect(docxXml).not.toContain('第二卷 隐身ID卷');
    expect(docxXml).not.toContain('第三卷 隐身标题卷');

    expect(pdf.html).toContain('公开卷封');
    expect(pdf.html).not.toContain('隐身ID卷封');
    expect(pdf.html).not.toContain('隐身标题卷封');

    const mdText = await (await JSZip.loadAsync(md.buffer!)).file('manuscript.md')!.async('string');
    expect(mdText).toContain('公开卷封');
    expect(mdText).not.toContain('隐身ID卷封');
    expect(mdText).not.toContain('隐身标题卷封');

    const epubZip2 = await JSZip.loadAsync(epub3.buffer!);
    const opf2 = await epubZip2.file('OEBPS/content.opf')!.async('string');
    expect(extractEpubSpineIds(opf2)).toEqual(['volume-1', 'chapter-1']);
    expect(epubZip2.file('OEBPS/volume-2.xhtml')).toBeNull();
  });
});
