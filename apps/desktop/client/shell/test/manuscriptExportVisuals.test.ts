import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import {
  buildExportVisualPreflightReport,
  buildManuscriptVisualExport,
  hasPrivatePromptMetadata,
  parseImageDimensions,
  stripMarkdownPreservingVisuals,
  wipeImagePrivateMetadata,
  type ExportChapterInput,
  type VisualExportProjectBindings,
} from '@closure/media-research/fs/manuscriptExportVisuals';
import { stripFrontmatter } from '@closure/media-research/fs/manuscriptExportSanitizer';
import { enforceAuthoritativeExportVisualBindings } from '@closure/media-research/imageStudio/visualDiskScanAuthority';
import {
  assertManuscriptExportSnapshotCurrent,
  captureManuscriptExportSnapshot,
} from '@closure/media-research/fs/manuscriptExportSnapshot';
import { buildSafePrintableHtml } from '../main/ipc/manuscriptExportIpc';
import { allowPath } from '@closure/shell-core/core/pathGuard';

// CRC32 helper so synthetic PNG chunks (IHDR, tEXt, IDAT, IEND) are 100% spec-valid.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makeSyntheticPng(
  width: number,
  height: number,
  privateTextChunk?: { key: string; value: string },
): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const chunks = [sig, makePngChunk('IHDR', ihdr)];
  if (privateTextChunk) {
    const textPayload = Buffer.concat([
      Buffer.from(privateTextChunk.key, 'latin1'),
      Buffer.from([0]),
      Buffer.from(privateTextChunk.value, 'latin1'),
    ]);
    chunks.push(makePngChunk('tEXt', textPayload));
  }
  chunks.push(
    makePngChunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01])),
  );
  chunks.push(makePngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function makeSyntheticJpeg(width: number, height: number, withComment = false): Buffer {
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8])];
  if (withComment) {
    const comment = Buffer.from('secret_prompt=masterpiece, seed=42', 'utf8');
    const comHdr = Buffer.alloc(4);
    comHdr[0] = 0xff;
    comHdr[1] = 0xfe;
    comHdr.writeUInt16BE(comment.length + 2, 2);
    parts.push(comHdr, comment);
  }
  // SOF0 segment: FF C0, length=11, precision=8, height(2), width(2), components=1, comp spec(3)
  const sof = Buffer.alloc(13);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(11, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 1;
  sof[10] = 1;
  sof[11] = 0x11;
  sof[12] = 0;
  parts.push(
    sof,
    Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00, 0xff, 0xd9]),
  );
  return Buffer.concat(parts);
}

const tempDirs: string[] = [];
function createTempProject(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-visual-export-test-'));
  allowPath(dir);
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'assets', 'images'), { recursive: true });
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Wave 9B: manuscript visual export & preflight', () => {
  it('parses PNG/JPEG dimensions and losslessly wipes private prompt metadata chunks', () => {
    const pngWithPrompt = makeSyntheticPng(832, 1216, {
      key: 'Comment',
      value: '{"prompt":"secret private tag","seed":123456}',
    });
    expect(parseImageDimensions(pngWithPrompt, 'image/png')).toEqual({ width: 832, height: 1216 });
    expect(hasPrivatePromptMetadata(pngWithPrompt, 'image/png')).toBe(true);
    const wipedPng = wipeImagePrivateMetadata(pngWithPrompt, 'image/png');
    expect(wipedPng.wiped).toBe(true);
    expect(hasPrivatePromptMetadata(wipedPng.bytes, 'image/png')).toBe(false);
    expect(parseImageDimensions(wipedPng.bytes, 'image/png')).toEqual({ width: 832, height: 1216 });
    expect(wipedPng.bytes.toString('latin1')).not.toContain('secret private tag');

    const jpgWithComment = makeSyntheticJpeg(1200, 800, true);
    expect(parseImageDimensions(jpgWithComment, 'image/jpeg')).toEqual({
      width: 1200,
      height: 800,
    });
    expect(hasPrivatePromptMetadata(jpgWithComment, 'image/jpeg')).toBe(true);
    const wipedJpg = wipeImagePrivateMetadata(jpgWithComment, 'image/jpeg');
    expect(wipedJpg.wiped).toBe(true);
    expect(hasPrivatePromptMetadata(wipedJpg.bytes, 'image/jpeg')).toBe(false);
    expect(parseImageDimensions(wipedJpg.bytes, 'image/jpeg')).toEqual({
      width: 1200,
      height: 800,
    });
  });

  it('preserves Markdown images when visual embedding is enabled and strips them in pure-text mode', () => {
    const md = [
      '---',
      'order: 1',
      '---',
      '# 第一章 雨夜来客',
      '',
      '雨丝敲打青石瓦檐。',
      '',
      '![雨夜茶楼单色线稿](assets/images/inline-sketch.png)',
      '',
      '她推开木门，檐下铜铃轻响。',
    ].join('\n');

    const preserved = stripMarkdownPreservingVisuals(md, {
      preserveImages: true,
      stripLeadingTitle: '第一章 雨夜来客',
    });
    expect(preserved.blocks.some((b) => b.kind === 'image')).toBe(true);
    const imgBlock = preserved.blocks.find((b) => b.kind === 'image');
    expect(imgBlock?.kind === 'image' && imgBlock.src).toBe('assets/images/inline-sketch.png');
    expect(imgBlock?.kind === 'image' && imgBlock.variant).toBe('mono_sketch_plate');

    const stripped = stripMarkdownPreservingVisuals(md, {
      preserveImages: false,
      stripLeadingTitle: '第一章 雨夜来客',
    });
    expect(stripped.blocks.some((b) => b.kind === 'image')).toBe(false);
    expect(stripped.plainText).toContain('雨丝敲打青石瓦檐。');
    expect(stripped.plainText).not.toContain('assets/images/inline-sketch.png');
  });

  it('builds a valid EPUB 3 ZIP with uncompressed mimetype, cover, volume cover, color_cg & mono_sketch_plate illustrations, and wiped image bytes', async () => {
    const projectDir = createTempProject();
    const coverBytes = makeSyntheticPng(832, 1216, {
      key: 'Description',
      value: 'private_nai_prompt_secret',
    });
    const vol1Bytes = makeSyntheticPng(832, 1216);
    const colorCgBytes = makeSyntheticJpeg(1280, 720, true);
    const monoPlateBytes = makeSyntheticPng(960, 640);
    const inlineImgBytes = makeSyntheticPng(640, 480);

    writeFileSync(path.join(projectDir, 'assets/images/book-cover.png'), coverBytes);
    writeFileSync(path.join(projectDir, 'assets/images/vol1-cover.png'), vol1Bytes);
    writeFileSync(path.join(projectDir, 'assets/images/ch1-cg.jpg'), colorCgBytes);
    writeFileSync(path.join(projectDir, 'assets/images/ch1-sketch.png'), monoPlateBytes);
    writeFileSync(path.join(projectDir, 'assets/images/inline-tea.png'), inlineImgBytes);

    const chapters: ExportChapterInput[] = [
      {
        id: 'ch-01',
        title: '第一章 雨夜茶楼',
        body: [
          '# 第一章 雨夜茶楼',
          '',
          '秋雨落满青云渡。',
          '',
          '![茶楼檐下](assets/images/inline-tea.png)',
          '',
          '---',
          '',
          '残灯摇曳，少年按剑而立。',
        ].join('\n'),
      },
      {
        id: 'ch-02',
        title: '第二章 渡口剑鸣',
        body: '晨雾散尽，长街空寂。',
      },
    ];

    const bindings: VisualExportProjectBindings = {
      cover: {
        assetId: 'book-cover',
        relativePath: 'assets/images/book-cover.png',
        caption: '《青云渡》第一版书封',
      },
      volumes: [
        {
          volumeId: 'vol-1',
          volumeTitle: '第一卷 寒江初雪',
          chapterIds: ['ch-01', 'ch-02'],
          cover: {
            assetId: 'vol1-cover',
            relativePath: 'assets/images/vol1-cover.png',
            caption: '第一卷扉页',
          },
        },
      ],
      chapterIllustrations: [
        {
          chapterId: 'ch-01',
          placement: 'chapter_header',
          variant: 'color_cg',
          asset: {
            assetId: 'ch1-cg',
            relativePath: 'assets/images/ch1-cg.jpg',
            caption: '雨夜茶楼彩插',
          },
        },
        {
          chapterId: 'ch-01',
          sceneId: 'scene-01-b',
          placement: 'scene_break',
          variant: 'mono_sketch_plate',
          asset: {
            assetId: 'ch1-sketch',
            relativePath: 'assets/images/ch1-sketch.png',
            caption: '按剑而立单色线稿',
          },
        },
      ],
    };

    const result = await buildManuscriptVisualExport({
      projectPath: projectDir,
      title: '青云渡',
      author: '测试作者',
      format: 'epub3',
      chapters,
      bindings,
      visualOptions: {
        includeCover: true,
        includeVolumeCovers: true,
        includeChapterIllustrations: true,
        includeSceneIllustrations: true,
        wipePrivatePromptMetadata: true,
      },
    });

    expect(result.ok).toBe(true);
    expect(result.format).toBe('epub3');
    expect(result.buffer).toBeInstanceOf(Buffer);
    // Cover + Vol1 + Color CG + Mono Sketch + Inline Tea = 5 unique images
    expect(result.embeddedAssetCount).toBe(5);
    expect(result.preflight.hasCover).toBe(true);
    expect(result.preflight.volumeCoverCoverage).toEqual({ covered: 1, total: 1 });
    expect(result.preflight.issues.some((i) => i.code === 'private_metadata_will_wipe')).toBe(true);

    // Verify EPUB 3 ZIP structure via JSZip
    const zip = await JSZip.loadAsync(result.buffer!);
    expect(await zip.file('mimetype')?.async('string')).toBe('application/epub+zip');
    const containerXml = await zip.file('META-INF/container.xml')?.async('string');
    expect(containerXml).toContain('OEBPS/content.opf');

    const opf = await zip.file('OEBPS/content.opf')?.async('string');
    expect(opf).toContain('version="3.0"');
    expect(opf).toContain('properties="cover-image"');
    expect(opf).toContain('properties="nav"');
    expect(opf).toContain('cover.xhtml');
    expect(opf).toContain('volume-1.xhtml');

    const nav = await zip.file('OEBPS/nav.xhtml')?.async('string');
    expect(nav).toContain('第一卷 寒江初雪');
    expect(nav).toContain('第一章 雨夜茶楼');

    const coverXhtml = await zip.file('OEBPS/cover.xhtml')?.async('string');
    expect(coverXhtml).toContain('images/book-cover-');

    const ch1Xhtml = await zip.file('OEBPS/chapter-0001.xhtml')?.async('string');
    expect(ch1Xhtml).toContain('data-variant="color_cg"');
    expect(ch1Xhtml).toContain('data-variant="mono_sketch_plate"');
    expect(ch1Xhtml).toContain('雨夜茶楼彩插');
    expect(ch1Xhtml).toContain('按剑而立单色线稿');
    expect(ch1Xhtml).toContain('茶楼檐下');

    // Verify embedded cover PNG bytes exist & private metadata chunk was wiped
    const coverZipPath = Object.keys(zip.files).find((k) =>
      k.startsWith('OEBPS/images/book-cover-'),
    );
    expect(coverZipPath).toBeDefined();
    const embeddedCoverBuf = await zip.file(coverZipPath!)!.async('nodebuffer');
    expect(parseImageDimensions(embeddedCoverBuf, 'image/png')).toEqual({
      width: 832,
      height: 1216,
    });
    expect(hasPrivatePromptMetadata(embeddedCoverBuf, 'image/png')).toBe(false);
    expect(embeddedCoverBuf.toString('latin1')).not.toContain('private_nai_prompt_secret');
  });

  it('embeds cover & illustrations into DOCX (OOXML DrawingML + word/media/*), Markdown ZIP bundle, and printable PDF HTML', async () => {
    const projectDir = createTempProject();
    writeFileSync(path.join(projectDir, 'assets/images/cover.png'), makeSyntheticPng(832, 1216));
    writeFileSync(path.join(projectDir, 'assets/images/plate.png'), makeSyntheticPng(1024, 768));

    const chapters: ExportChapterInput[] = [
      { id: 'ch-01', title: '第一章 破晓', body: '天边泛起鱼肚白。' },
    ];
    const bindings: VisualExportProjectBindings = {
      cover: { assetId: 'cover', relativePath: 'assets/images/cover.png', caption: '破晓主封' },
      chapterIllustrations: [
        {
          chapterId: 'ch-01',
          placement: 'chapter_footer',
          variant: 'mono_sketch_plate',
          asset: {
            assetId: 'plate',
            relativePath: 'assets/images/plate.png',
            caption: '破晓城楼线稿',
          },
        },
      ],
    };

    // 1. DOCX
    const docx = await buildManuscriptVisualExport({
      projectPath: projectDir,
      title: '破晓录',
      format: 'docx',
      chapters,
      bindings,
    });
    expect(docx.buffer).toBeInstanceOf(Buffer);
    expect(docx.embeddedAssetCount).toBe(2);
    const docxZip = await JSZip.loadAsync(docx.buffer!);
    const docXml = await docxZip.file('word/document.xml')!.async('string');
    const relsXml = await docxZip.file('word/_rels/document.xml.rels')!.async('string');
    expect(docXml).toContain('<w:drawing>');
    expect(docXml).toContain('单色线稿插图：破晓城楼线稿');
    expect(relsXml).toContain('media/cover-');
    expect(relsXml).toContain('media/plate-');
    const mediaFiles = Object.entries(docxZip.files)
      .filter(([k, entry]) => !entry.dir && k.startsWith('word/media/'))
      .map(([k]) => k);
    expect(mediaFiles).toHaveLength(2);

    // 2. Markdown bundle ZIP vs plain_text_no_images
    const mdBundle = await buildManuscriptVisualExport({
      projectPath: projectDir,
      title: '破晓录',
      format: 'md',
      chapters,
      bindings,
      visualOptions: { markdownImageMode: 'bundle_zip_with_images' },
    });
    expect(mdBundle.text).toContain('![破晓主封](assets/cover-');
    expect(mdBundle.text).toContain('![破晓城楼线稿（单色线稿）](assets/plate-');
    expect(mdBundle.buffer).toBeInstanceOf(Buffer);
    const mdZip = await JSZip.loadAsync(mdBundle.buffer!);
    expect(await mdZip.file('manuscript.md')!.async('string')).toContain('天边泛起鱼肚白');
    expect(
      Object.entries(mdZip.files).filter(([k, entry]) => !entry.dir && k.startsWith('assets/')),
    ).toHaveLength(2);

    const mdPlain = await buildManuscriptVisualExport({
      projectPath: projectDir,
      title: '破晓录',
      format: 'md',
      chapters,
      bindings,
      visualOptions: { markdownImageMode: 'plain_text_no_images' },
    });
    expect(mdPlain.buffer).toBeUndefined();
    expect(mdPlain.text).not.toContain('![');
    expect(mdPlain.text).toContain('天边泛起鱼肚白');

    // 3. Printable PDF HTML (CSP img-src data: compatible)
    const pdfView = await buildManuscriptVisualExport({
      projectPath: projectDir,
      title: '破晓录',
      format: 'pdf',
      chapters,
      bindings,
    });
    expect(pdfView.html).toContain('data:image/png;base64,');
    expect(pdfView.html).toContain('book-cover-page');
    expect(pdfView.html).toContain('mono-sketch-plate');
    const safeHtml = buildSafePrintableHtml('破晓录', pdfView.html!);
    expect(safeHtml).toContain('img-src data:');
    expect(safeHtml).toContain('.mono-sketch-plate');
  });

  it('produces accurate non-blocking visual preflight warnings without ever blocking plain-text export', async () => {
    const projectDir = createTempProject();
    // Low-res cover (< 800x1200)
    writeFileSync(
      path.join(projectDir, 'assets/images/lowres-cover.png'),
      makeSyntheticPng(400, 600),
    );
    // Oversized illustration (> 1600px)
    writeFileSync(path.join(projectDir, 'assets/images/huge-cg.png'), makeSyntheticPng(2400, 1600));
    // Secret masquerade & adult assets
    writeFileSync(
      path.join(projectDir, 'assets/images/secret-mask.png'),
      makeSyntheticPng(800, 800),
    );
    writeFileSync(path.join(projectDir, 'assets/images/adult-cg.png'), makeSyntheticPng(800, 800));

    const report = buildExportVisualPreflightReport({
      projectPath: projectDir,
      chapters: [
        { id: 'ch-01', title: '第一章 序幕', body: '序幕文本' },
        { id: 'ch-10', title: '第十章 决战', body: '高潮决战文本' },
      ],
      visualOptions: {
        includeCover: true,
        includeVolumeCovers: true,
        includeChapterIllustrations: true,
        includeSceneIllustrations: true,
        includeCharacterGallery: true,
        publicOnlyRedaction: true,
        maxImageLongEdgePx: 1600,
      },
      bindings: {
        cover: { assetId: 'cov-low', relativePath: 'assets/images/lowres-cover.png' },
        volumes: [{ volumeId: 'vol-1', volumeTitle: '第一卷', cover: null }],
        chapterIllustrations: [
          {
            chapterId: 'ch-01',
            asset: { assetId: 'huge-1', relativePath: 'assets/images/huge-cg.png' },
          },
          {
            chapterId: 'ch-01',
            asset: { assetId: 'missing-1', relativePath: 'assets/images/does-not-exist.png' },
          },
          {
            chapterId: 'ch-01',
            asset: {
              assetId: 'draft-1',
              relativePath: 'assets/images/huge-cg.png',
              adopted: false,
            },
          },
          {
            chapterId: 'ch-01',
            asset: {
              assetId: 'adult-1',
              relativePath: 'assets/images/adult-cg.png',
              adultOnly: true,
            },
          },
        ],
        characterGallery: [
          {
            cardId: 'char-spy',
            name: '暗影真容',
            asset: {
              assetId: 'mask-1',
              relativePath: 'assets/images/secret-mask.png',
              masqueradeSpoiler: true,
            },
          },
        ],
        climaxChapterIds: ['ch-10'],
        pendingDrafts: [
          {
            proposalId: 'prop-99',
            title: '第十章决战彩插草案',
            targetSubjectKind: 'chapter',
            targetSubjectId: 'ch-10',
          },
        ],
      },
    });

    // Never blocks export!
    expect(report.readyToExport).toBe(true);
    expect(report.issues.every((i) => i.blocking === false)).toBe(true);
    const codes = new Set(report.issues.map((i) => i.code));
    expect(codes.has('low_res_cover_recommend_upscale')).toBe(true);
    expect(codes.has('missing_volume_cover')).toBe(true);
    expect(codes.has('unresolved_asset_file')).toBe(true);
    expect(codes.has('oversized_image_will_downsample')).toBe(true);
    expect(codes.has('adult_rail_asset_blocked')).toBe(true);
    expect(codes.has('masquerade_spoiler_redacted')).toBe(true);
    expect(codes.has('setting_drift_detected')).toBe(true); // climax chapter ch-10 missing illustration
    expect(report.redactedHiddenCount).toBe(2);
    expect(report.volumeCoverCoverage).toEqual({ covered: 0, total: 1 });

    // Also verify missing book cover warning on empty project
    const emptyReport = buildExportVisualPreflightReport({
      projectPath: projectDir,
      visualOptions: { includeCover: true },
      bindings: {},
    });
    expect(emptyReport.readyToExport).toBe(true);
    expect(emptyReport.hasCover).toBe(false);
    expect(emptyReport.issues.some((i) => i.code === 'missing_book_cover')).toBe(true);
  });

  it('maintains 100% backward compatibility for zero-image projects and snapshots with/without visualOptions', async () => {
    const projectDir = createTempProject();
    const projectYaml = [
      'meta:',
      '  id: work-zero-img',
      '  project_id: "00042"',
      '  name: 纯文本长篇',
      '  type: novel',
      '  version: 1',
      '  created_at: "2026-11-20T00:00:00Z"',
      '  updated_at: "2026-11-20T00:00:00Z"',
      'storyboard:',
      '  shots: []',
      'novel:',
      '  chapters:',
      '    - id: ch-01',
      '      title: 第一章 无图开篇',
      '      sort_order: 0',
      '      sections:',
      '        - id: sec-01',
      '          sort_order: 0',
      '          content_file: chapters/ch-01.md',
    ].join('\n');
    writeFileSync(path.join(projectDir, 'project.yaml'), projectYaml, 'utf8');
    writeFileSync(
      path.join(projectDir, 'chapters', 'ch-01.md'),
      '# 第一章 无图开篇\n\n纯文字正文段落。',
      'utf8',
    );

    const ports = {
      readProjectRegistration: () => ({ projectId: '00042', path: projectDir }),
    };

    // 1. Legacy capture without visualOptions: visualBundle omitted
    const legacySnap = await captureManuscriptExportSnapshot(
      { projectPath: projectDir, registryId: '00042' },
      ports,
    );
    expect(legacySnap.visualBundle).toBeUndefined();
    await expect(assertManuscriptExportSnapshotCurrent(legacySnap, ports)).resolves.toBeUndefined();

    // 2. Capture with visualOptions on zero-image project: succeeds cleanly with visualBundle & preflight
    const visualSnap = await captureManuscriptExportSnapshot(
      {
        projectPath: projectDir,
        registryId: '00042',
        visualOptions: {
          includeCover: true,
          includeVolumeCovers: true,
          includeChapterIllustrations: true,
          includeSceneIllustrations: true,
          includeCharacterGallery: false,
          includeAtlasInserts: false,
          publicOnlyRedaction: true,
          wipePrivatePromptMetadata: true,
          maxImageLongEdgePx: 1600,
          markdownImageMode: 'bundle_zip_with_images',
        },
      },
      ports,
    );
    expect(visualSnap.visualBundle).toBeDefined();
    expect(visualSnap.visualBundle?.cover).toBeNull();
    expect(visualSnap.visualBundle?.preflight.readyToExport).toBe(true);
    await expect(assertManuscriptExportSnapshotCurrent(visualSnap, ports)).resolves.toBeUndefined();

    // 3. Zero-image EPUB 3 & Markdown export produce clean, valid outputs
    const epubZero = await buildManuscriptVisualExport({
      projectPath: projectDir,
      title: '纯文本长篇',
      format: 'epub3',
      chapters: legacySnap.chapters.map((c) => ({ id: c.id, title: c.title, body: c.body })),
      bindings: {},
    });
    expect(epubZero.embeddedAssetCount).toBe(0);
    expect(epubZero.buffer).toBeInstanceOf(Buffer);
    const z = await JSZip.loadAsync(epubZero.buffer!);
    expect(await z.file('mimetype')?.async('string')).toBe('application/epub+zip');
    expect(await z.file('OEBPS/chapter-0001.xhtml')?.async('string')).toContain('纯文字正文段落');
  });

  it('Fail-Closed skips embedding and never lies metadataWiped=true when private metadata wiping fails', async () => {
    const projectDir = createTempProject();
    // Construct a JPEG whose SOF0 dimensions are valid, has a COM private prompt segment,
    // AND has a truncated segment length before SOS so wipeImagePrivateMetadata returns { wiped: false }.
    const validJpg = makeSyntheticJpeg(800, 600, true);
    // Insert a truncated APP2 (FF E2) segment declaring length 0x0500 right before the final EOI/SOS.
    const sosIdx = validJpg.indexOf(Buffer.from([0xff, 0xda]));
    expect(sosIdx).toBeGreaterThan(0);
    const corruptJpg = Buffer.concat([
      validJpg.subarray(0, sosIdx),
      Buffer.from([0xff, 0xe2, 0x05, 0x00, 0x01, 0x02]),
      validJpg.subarray(sosIdx),
    ]);
    expect(parseImageDimensions(corruptJpg, 'image/jpeg')).toEqual({ width: 800, height: 600 });
    expect(hasPrivatePromptMetadata(corruptJpg, 'image/jpeg')).toBe(true);
    expect(wipeImagePrivateMetadata(corruptJpg, 'image/jpeg').wiped).toBe(false);

    writeFileSync(path.join(projectDir, 'assets/images/unwipeable-cover.jpg'), corruptJpg);

    const chapters: ExportChapterInput[] = [{ id: 'ch-01', title: '第一章', body: '干净正文。' }];
    const bindings: VisualExportProjectBindings = {
      cover: { assetId: 'cov-corrupt', relativePath: 'assets/images/unwipeable-cover.jpg' },
    };

    // Public safe export (default publicOnlyRedaction: true): Fail-Closed skips cover & emits error issue
    const publicRes = await buildManuscriptVisualExport({
      projectPath: projectDir,
      title: '隐私防泄漏测试',
      format: 'epub3',
      chapters,
      bindings,
      visualOptions: {
        includeCover: true,
        wipePrivatePromptMetadata: true,
        publicOnlyRedaction: true,
      },
    });
    expect(publicRes.visualBundle.cover).toBeNull();
    expect(publicRes.embeddedAssetCount).toBe(0);
    expect(publicRes.preflight.redactedHiddenCount).toBe(1);
    expect(
      publicRes.preflight.issues.some(
        (i) =>
          i.code === 'private_metadata_will_wipe' &&
          i.severity === 'error' &&
          i.subjectId === 'book_cover' &&
          i.messageZh.includes('cov-corrupt'),
      ),
    ).toBe(true);

    // Non-public mode (publicOnlyRedaction: false): never reports metadataWiped: true and emits warning issue
    const archiveRes = await buildManuscriptVisualExport({
      projectPath: projectDir,
      title: '档案模式测试',
      format: 'epub3',
      chapters,
      bindings,
      exportScope: 'full_archive',
      visualOptions: {
        includeCover: true,
        wipePrivatePromptMetadata: true,
        publicOnlyRedaction: false,
      },
    });
    expect(archiveRes.visualBundle.cover).not.toBeNull();
    expect(archiveRes.visualBundle.cover?.metadataWiped).toBe(false);
    expect(
      archiveRes.preflight.issues.some(
        (i) =>
          i.code === 'private_metadata_will_wipe' &&
          i.severity === 'warning' &&
          i.subjectId === 'book_cover' &&
          i.messageZh.includes('cov-corrupt'),
      ),
    ).toBe(true);
  });

  it('strips ADULT_ONLY/AUTHOR_ONLY blocks, internal HTML comments, and internal_unlocked chapters in public exports while preserving them in full_archive', async () => {
    const projectDir = createTempProject();
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'public_serialized' }),
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify({
        'ch-override-adult': { distributionMode: 'internal_unlocked' },
      }),
      'utf8',
    );

    const chapters: ExportChapterInput[] = [
      {
        id: 'ch-01',
        title: '第一章 公开章',
        body: [
          '---',
          'order: 1',
          '---',
          '# 第一章 公开章',
          '',
          '可见正文第一段。',
          '',
          '<!-- ADULT_ONLY -->',
          '绝密成人轨段落内容。',
          '<!-- /ADULT_ONLY -->',
          '',
          '<!-- AUTHOR_ONLY -->',
          '仅作者可见的大纲机密。',
          '<!-- /AUTHOR_ONLY -->',
          '',
          '<!-- TODO: 待作者润色的内部 HTML 注释 -->',
          '',
          '可见正文第二段。',
        ].join('\n'),
      },
      {
        id: 'ch-12-5',
        title: '第12.5章 隐藏解锁章',
        body: [
          '---',
          'order: 2',
          'distribution_mode: internal_unlocked',
          '---',
          '隐藏解锁章专属文本。',
        ].join('\n'),
      },
      {
        id: 'ch-override-adult',
        title: '第13章 规则覆盖成人章',
        body: '规则覆盖标记为内部解锁的章节内容。',
      },
    ];

    // 1. Public export (even if caller tries publicOnlyRedaction: false on a public_serialized book!)
    for (const format of ['md', 'txt', 'pdf', 'epub3', 'docx'] as const) {
      const res = await buildManuscriptVisualExport({
        projectPath: projectDir,
        title: '双轨清洗测试',
        format,
        chapters,
        bindings: {},
        visualOptions: {
          markdownImageMode: 'plain_text_no_images',
          publicOnlyRedaction: false,
        },
      });
      let rendered = res.text ?? res.html ?? '';
      if (format === 'epub3') {
        const zip = await JSZip.loadAsync(res.buffer!);
        rendered = (await zip.file('OEBPS/chapter-0001.xhtml')?.async('string')) ?? '';
        expect(zip.file('OEBPS/chapter-0002.xhtml')).toBeNull();
      } else if (format === 'docx') {
        const zip = await JSZip.loadAsync(res.buffer!);
        rendered = (await zip.file('word/document.xml')?.async('string')) ?? '';
      }
      expect(rendered).toContain('可见正文第一段');
      expect(rendered).toContain('可见正文第二段');
      expect(rendered).not.toContain('绝密成人轨段落内容');
      expect(rendered).not.toContain('仅作者可见的大纲机密');
      expect(rendered).not.toContain('待作者润色的内部 HTML 注释');
      expect(rendered).not.toContain('隐藏解锁章专属文本');
      expect(rendered).not.toContain('规则覆盖标记为内部解锁的章节内容');
    }

    // 2. All-ages public_serialized project MUST STILL enforce Fail-Closed even if renderer spoofs exportScope='full_archive' (P1 #2)
    const spoofedArchiveOnPublicBook = await buildManuscriptVisualExport({
      projectPath: projectDir,
      title: '全龄强拦测试',
      format: 'md',
      exportScope: 'full_archive',
      chapters,
      bindings: {},
      visualOptions: {
        markdownImageMode: 'plain_text_no_images',
        publicOnlyRedaction: false,
      },
    });
    expect(spoofedArchiveOnPublicBook.text).toContain('可见正文第一段');
    expect(spoofedArchiveOnPublicBook.text).not.toContain('绝密成人轨段落内容');
    expect(spoofedArchiveOnPublicBook.text).not.toContain('仅作者可见的大纲机密');
    expect(spoofedArchiveOnPublicBook.text).not.toContain('待作者润色的内部 HTML 注释');
    expect(spoofedArchiveOnPublicBook.text).not.toContain('隐藏解锁章专属文本');
    expect(spoofedArchiveOnPublicBook.text).not.toContain('规则覆盖标记为内部解锁的章节内容');

    // Also verify enforceAuthoritativeExportVisualBindings forces exportScope='public_only' when !allowAdult
    const enforced = enforceAuthoritativeExportVisualBindings({
      projectId: undefined,
      allowAdult: false,
      exportInput: {
        projectPath: projectDir,
        exportScope: 'full_archive',
        visualOptions: { publicOnlyRedaction: false },
      },
    });
    expect(enforced.exportScope).toBe('public_only');
    expect(enforced.visualOptions?.publicOnlyRedaction).toBe(true);

    // 3. Dual-track project: full_archive preserves adult chapters/blocks while STILL stripping AUTHOR_ONLY & HTML comments (P2 #3b)
    const hybridDir = createTempProject();
    mkdirSync(path.join(hybridDir, 'settings'), { recursive: true });
    writeFileSync(
      path.join(hybridDir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'dual_track_hybrid' }),
      'utf8',
    );
    writeFileSync(
      path.join(hybridDir, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify({ 'ch-override-adult': { distributionMode: 'internal_unlocked' } }),
      'utf8',
    );
    const fullArchive = await buildManuscriptVisualExport({
      projectPath: hybridDir,
      title: '完整档案测试',
      format: 'md',
      exportScope: 'full_archive',
      chapters,
      bindings: {},
      visualOptions: {
        markdownImageMode: 'plain_text_no_images',
        publicOnlyRedaction: false,
      },
    });
    expect(fullArchive.text).toContain('绝密成人轨段落内容');
    expect(fullArchive.text).toContain('隐藏解锁章专属文本');
    expect(fullArchive.text).toContain('规则覆盖标记为内部解锁的章节内容');
    expect(fullArchive.text).not.toContain('仅作者可见的大纲机密');
    expect(fullArchive.text).not.toContain('待作者润色的内部 HTML 注释');

    // 4. Filtered internal_unlocked chapter illustrations & climaxChapterIds must not leak into preflight/bundle (P2 #3a)
    writeFileSync(path.join(hybridDir, 'assets/images/ch1-ok.png'), makeSyntheticPng(800, 600));
    writeFileSync(
      path.join(hybridDir, 'assets/images/ch125-secret.png'),
      makeSyntheticPng(800, 600),
    );
    const publicHybrid = await buildManuscriptVisualExport({
      projectPath: hybridDir,
      title: '双轨插图隔离测试',
      format: 'epub3',
      exportScope: 'public_only',
      chapters,
      bindings: {
        chapterIllustrations: [
          {
            chapterId: 'ch-01',
            asset: { assetId: 'img-ch1', relativePath: 'assets/images/ch1-ok.png' },
          },
          {
            chapterId: 'ch-12-5',
            asset: { assetId: 'img-ch125', relativePath: 'assets/images/ch125-secret.png' },
          },
        ],
        climaxChapterIds: ['ch-12-5'],
      },
      visualOptions: {
        includeCover: false,
        includeChapterIllustrations: true,
        publicOnlyRedaction: true,
      },
    });
    expect(publicHybrid.visualBundle.chapterIllustrations.map((i) => i.chapterId)).toEqual([
      'ch-01',
    ]);
    expect(publicHybrid.preflight.chapterIllustrationCount).toBe(1);
    expect(publicHybrid.embeddedAssetCount).toBe(1);
    expect(publicHybrid.preflight.issues.some((i) => i.subjectId === 'ch-12-5')).toBe(false);
    expect(JSON.stringify(publicHybrid.preflight.issues)).not.toContain('第12.5章');

    // 5. Inline Markdown image metadata-wipe failure records explicit error issue & increments redactedHiddenCount (NIT #4)
    const validJpg = makeSyntheticJpeg(800, 600, true);
    const sosIdx = validJpg.indexOf(Buffer.from([0xff, 0xda]));
    const corruptInlineJpg = Buffer.concat([
      validJpg.subarray(0, sosIdx),
      Buffer.from([0xff, 0xe2, 0x05, 0x00, 0x01, 0x02]),
      validJpg.subarray(sosIdx),
    ]);
    writeFileSync(path.join(hybridDir, 'assets/images/bad-inline.jpg'), corruptInlineJpg);
    const inlineFailRes = await buildManuscriptVisualExport({
      projectPath: hybridDir,
      title: '行内图清洗失败测试',
      format: 'epub3',
      exportScope: 'public_only',
      chapters: [
        {
          id: 'ch-inline',
          title: '行内图章',
          body: '正文。\n\n![坏元数据行内图](assets/images/bad-inline.jpg)\n',
        },
      ],
      bindings: {},
      visualOptions: {
        includeCover: false,
        includeChapterIllustrations: true,
        wipePrivatePromptMetadata: true,
        publicOnlyRedaction: true,
      },
    });
    expect(inlineFailRes.embeddedAssetCount).toBe(0);
    expect(inlineFailRes.preflight.redactedHiddenCount).toBe(1);
    expect(
      inlineFailRes.preflight.issues.some(
        (i) =>
          i.code === 'private_metadata_will_wipe' &&
          i.severity === 'error' &&
          i.subjectId === 'ch-inline',
      ),
    ).toBe(true);

    // 6. stripFrontmatter handles UTF-8 BOM, trailing spaces, and EOF without trailing newline (P2 #3c)
    expect(stripFrontmatter('\uFEFF---  \norder: 1\n---  \n# 标题\n\n正文')).toBe('# 标题\n\n正文');
    expect(stripFrontmatter('---\norder: 1\n---')).toBe('');
  });
});
