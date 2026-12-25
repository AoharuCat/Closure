import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@closure/media-research/research/visionAnalysis', () => ({
  runVisionAnalysis: vi.fn(),
}));

import {
  buildVerifiedCitation,
  docFind,
  docList,
  docOutline,
  docPageImage,
  docRead,
  docVerify,
  normalizeCitationDocQuery,
  setPageIndexVisionBridgeForTests,
} from '../../main/runtime/deepInquiry/pageIndexTools';

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-pageindex-test-'));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(buf: Uint8Array | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

// Valid 1x1 transparent PNG bytes (starts with 8-byte PNG signature [137, 80, 78, 71, 13, 10, 26, 10])
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

afterEach(() => {
  setPageIndexVisionBridgeForTests(null);
});

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp file cleanup race.
    }
  }
});

describe('Stage 2 Foundation 1: PageIndex Tools, Dual Page Labels, 4-State doc_verify & Vision Bridge', () => {
  it('lists MinerU and .derived/*.md documents, reads dual [物理 p.X / 印刷 p.Y] pages, and verifies quotes across all 4 states', async () => {
    const projectRoot = makeTempProject();
    const jobId = randomUUID();
    const jobDir = path.join(projectRoot, WORKSPACE_DIRECTORY_NAME, 'document-parse', jobId);
    const membersDir = path.join(jobDir, 'members', 'images');
    mkdirSync(membersDir, { recursive: true });

    const imgName = 'images/fig-harbor.png';
    const imgSha = sha256Hex(TINY_PNG_BYTES);
    writeFileSync(path.join(jobDir, 'members', imgName), TINY_PNG_BYTES);

    const manifest = {
      schema: 'closure.mineru-artifacts.v1',
      jobId,
      title: '北境海权编年史',
      sourceRelPath: 'materials/northern-sea-chronicle.pdf',
      sourceByteHash: `sha256:${'a'.repeat(64)}`,
      recipeHash: 'b'.repeat(64),
      archiveHash: 'c'.repeat(64),
      markdown: '',
      coverage: 'complete',
      pages: [
        {
          pageIndex: 0,
          displayPage: 1,
          blocks: [
            { id: '0:0', kind: 'header', pageIndex: 0, text: '导论：潮汐与王冠' },
            {
              id: '0:1',
              kind: 'text',
              pageIndex: 0,
              text: '序言综述了七海峡航道的季节性洋流规律。',
            },
            { id: '0:2', kind: 'footer', pageIndex: 0, text: 'iv' },
          ],
        },
        {
          pageIndex: 1,
          displayPage: 2,
          blocks: [
            { id: '1:0', kind: 'title', pageIndex: 1, text: '第一章 银港关税盟约' },
            {
              id: '1:1',
              kind: 'text',
              pageIndex: 1,
              text: '帝国历三百二十年冬，白鲸商会在银港签署了免除盐铁过境税的《霜锚盟约》，彻底改写了北境财政格局。',
            },
            {
              id: '1:2',
              kind: 'image',
              pageIndex: 1,
              text: '图 1-1：银港防波堤与灯塔海图',
              assetToken: 'asset-harbor-map-1',
            },
            { id: '1:3', kind: 'footer', pageIndex: 1, text: '[印刷页: 19]' },
          ],
        },
        {
          pageIndex: 2,
          displayPage: 3,
          blocks: [
            { id: '2:0', kind: 'title', pageIndex: 2, text: '第二章 灰烬舰队哗变' },
            {
              id: '2:1',
              kind: 'text',
              pageIndex: 2,
              text: '由于军饷折算银币成色不足七成，第三巡洋分舰队于雾月十七日封锁了内港船坞。',
            },
            { id: '2:2', kind: 'footer', pageIndex: 2, text: '20' },
          ],
        },
      ],
      files: [
        {
          name: imgName,
          sha256: imgSha,
          bytes: TINY_PNG_BYTES.byteLength,
          assetToken: 'asset-harbor-map-1',
        },
      ],
    };
    writeFileSync(path.join(jobDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    // Also add an EPUB/plain-text `.derived/*.md` fallback material:
    const derivedDir = path.join(projectRoot, 'materials', '.derived');
    mkdirSync(derivedDir, { recursive: true });
    writeFileSync(
      path.join(derivedDir, 'herbal-codex.md'),
      [
        '# 灰塔药典札记',
        '',
        '月见草蒸馏液须在满月前夜以冷铜盘凝露收集，忌用铁器搅拌。',
        '\f',
        '# 第二卷 禁忌配伍',
        '[印刷 p.88]',
        '夜影花根粉与龙涎香同煎会导致记忆短暂倒错三个时辰。',
      ].join('\n'),
      'utf8',
    );

    const docs = docList(projectRoot);
    expect(docs.length).toBeGreaterThanOrEqual(2);
    const mineruDoc = docs.find((d) => d.docId === `mineru:${jobId}`);
    const derivedDoc = docs.find((d) => d.relPath.includes('herbal-codex.md'));
    expect(mineruDoc).toBeDefined();
    expect(mineruDoc?.hasPhysicalPages).toBe(true);
    expect(mineruDoc?.pageCount).toBe(3);
    expect(derivedDoc).toBeDefined();

    // Outline extraction
    const outline = docOutline(projectRoot, mineruDoc!.docId);
    expect(
      outline.some(
        (o) =>
          o.title.includes('第一章 银港关税盟约') && o.physicalPage === 2 && o.printedPage === '19',
      ),
    ).toBe(true);

    // Dual page label formatting (`[物理 p.2 / 印刷 p.19]`)
    const page2Read = docRead(projectRoot, mineruDoc!.docId, '2');
    expect(page2Read.ok).toBe(true);
    expect(page2Read.firstPhysicalPage).toBe(2);
    expect(page2Read.firstPrintedPage).toBe('19');
    expect(page2Read.formattedText).toContain('物理 p.2');
    expect(page2Read.formattedText).toContain('印刷 p.19');
    expect(page2Read.formattedText).toContain('《霜锚盟约》');

    // `.derived/*.md` fallback reading
    const derivedRead = docRead(projectRoot, derivedDoc!.docId, '2');
    expect(derivedRead.ok).toBe(true);
    expect(derivedRead.formattedText).toContain('夜影花根粉');

    // `docFind`
    const hits = docFind(projectRoot, mineruDoc!.docId, '霜锚盟约');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.physicalPage).toBe(2);
    expect(hits[0]?.printedPage).toBe('19');

    // 4-State `docVerify` Anti-Hallucination Check:
    // State 1: `'on_page'` (exact/near-exact quote on claimed physical page 2)
    const vOnPage = docVerify(
      projectRoot,
      mineruDoc!.docId,
      '白鲸商会在银港签署了免除盐铁过境税的《霜锚盟约》',
      2,
    );
    expect(vOnPage.status).toBe('on_page');
    expect(vOnPage.verifiedPhysicalPage).toBe(2);
    expect(vOnPage.verifiedPrintedPage).toBe('19');
    expect(vOnPage.similarity).toBeGreaterThanOrEqual(0.8);

    // State 2: `'elsewhere'` (quote actually lives on physical page 3, but LLM hallucinated page 1!)
    const vElsewhere = docVerify(
      projectRoot,
      mineruDoc!.docId,
      '第三巡洋分舰队于雾月十七日封锁了内港船坞',
      1,
    );
    expect(vElsewhere.status).toBe('elsewhere');
    expect(vElsewhere.claimedPage).toBe(1);
    expect(vElsewhere.verifiedPhysicalPage).toBe(3);
    expect(vElsewhere.verifiedPrintedPage).toBe('20');

    // State 3: `'not_found'` (fabricated quote absent from all pages)
    const vNotFound = docVerify(
      projectRoot,
      mineruDoc!.docId,
      '蒸汽飞艇舰队轰炸了黄金王座钟楼并焚毁皇家图书馆',
      2,
    );
    expect(vNotFound.status).toBe('not_found');

    // State 4: `'no_document'` (non-existent document ID)
    const vNoDoc = docVerify(projectRoot, 'mineru:non-existent-doc-999', '任何引文', 1);
    expect(vNoDoc.status).toBe('no_document');

    // `docPageImage`: vision-direct vs oral-bridge
    const directImg = await docPageImage(projectRoot, mineruDoc!.docId, 2, {
      callerSupportsVision: true,
    });
    expect(directImg.ok).toBe(true);
    expect(directImg.mode).toBe('vision-direct');
    expect(directImg.mime).toBe('image/png');
    expect(directImg.dataUrl?.startsWith('data:image/png;base64,')).toBe(true);
    expect(directImg.sha256).toBe(imgSha);

    setPageIndexVisionBridgeForTests(async ({ sha256, mimeType }) => {
      return `海图左上角标有银港双灯塔坐标（${mimeType}，核验指纹 ${sha256.slice(0, 8)}）`;
    });

    const oralImg = await docPageImage(projectRoot, mineruDoc!.docId, 'asset-harbor-map-1', {
      callerSupportsVision: false,
    });
    expect(oralImg.ok).toBe(true);
    expect(oralImg.mode).toBe('oral-bridge');
    expect(oralImg.oralDescription).toContain('[视觉协作者转述');
    expect(oralImg.oralDescription).toContain('银港双灯塔坐标');
  });

  it('normalizes KB chunk suffixes (.ch0 / .ch1 / project:xxx:) so material citations verify as on_page (#S4-26)', () => {
    const projectRoot = makeTempProject();
    const derivedDir = path.join(projectRoot, 'materials', '.derived');
    mkdirSync(derivedDir, { recursive: true });
    writeFileSync(
      path.join(derivedDir, 'mat-d5d2606b3409.md'),
      [
        '<!-- mat-chapter index="0" title="第一章 契约代价" -->',
        '# 第一章 契约代价',
        '所有缔结苍蓝玫瑰契约的少女，每释放一次逆转因果的结界，都会在灵魂宝石深处沉淀不可逆的浊垢。'.repeat(
          5,
        ),
        '<!-- mat-chapter index="1" title="第二章 终末魔女化" -->',
        '# 第二章 终末魔女化',
        '当悲叹阈值突破临界刻度时，昔日守护赛场的祝福之翼将坍缩为吞噬回音的旧钟楼迷宫。'.repeat(4),
      ].join('\n\n'),
      'utf8',
    );

    expect(normalizeCitationDocQuery('mat-d5d2606b3409.ch1')).toEqual({
      raw: 'mat-d5d2606b3409.ch1',
      stripped: 'mat-d5d2606b3409',
      bareMaterialId: 'mat-d5d2606b3409',
      chapterZeroIndex: 1,
    });
    expect(normalizeCitationDocQuery('project:00001:mat-d5d2606b3409.ch0')).toEqual({
      raw: 'project:00001:mat-d5d2606b3409.ch0',
      stripped: 'mat-d5d2606b3409',
      bareMaterialId: 'mat-d5d2606b3409',
      chapterZeroIndex: 0,
    });

    const verified = buildVerifiedCitation(projectRoot, {
      citationId: 'cit-mat-ch1',
      docId: 'mat-d5d2606b3409.ch1',
      quoteExcerpt:
        '当悲叹阈值突破临界刻度时，昔日守护赛场的祝福之翼将坍缩为吞噬回音的旧钟楼迷宫。',
      claimedPage: 1,
    });
    expect(verified.docId).toBe('mat:mat-d5d2606b3409');
    expect(verified.verifyStatus).toBe('on_page');
    expect(verified.physicalPage).toBe(2);

    const localAliasVerified = buildVerifiedCitation(projectRoot, {
      citationId: 'cit-local-p2',
      docId: 'local_p2',
      quoteExcerpt:
        '当悲叹阈值突破临界刻度时，昔日守护赛场的祝福之翼将坍缩为吞噬回音的旧钟楼迷宫。',
    });
    expect(localAliasVerified.docId).toBe('mat:mat-d5d2606b3409');
    expect(localAliasVerified.verifyStatus).toBe('on_page');
    expect(localAliasVerified.physicalPage).toBe(2);
  });
});
