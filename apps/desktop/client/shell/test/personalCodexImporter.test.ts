import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CommunityDictionaryInstallProgress } from '@closure/shared-contracts';
import {
  getScopePrefs,
  installCommunityPack,
  listCommunityPacks,
  removeCommunityPack,
  setScopePrefs,
} from '@closure/media-research/imageStudio/communityDictionaryDownloader';
import {
  importLocalCodex,
  listCodexSources,
  removeCodexSource,
  toggleCodexSource,
} from '@closure/media-research/imageStudio/personalCodexImporter';
import { exportPromptCardsToXlsxBuffer } from '@closure/media-research/imageStudio/promptCardEngine';
import { VisualDictionaryService } from '@closure/media-research/imageStudio/visualDictionaryService';

/** Creates a minimal valid OOXML `.docx` buffer in memory using `jszip` (parsed offline by `mammoth`). */
async function buildMinimalDocxBuffer(paragraphs: readonly string[]): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
  );
  const body = paragraphs
    .map(
      (p) =>
        `<w:p><w:r><w:t>${p
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')}</w:t></w:r></w:p>`,
    )
    .join('');
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

function makeMockFetchResponse(bytes: Buffer): Response {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'content-length': String(bytes.byteLength) }),
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as Response;
}

describe('PersonalCodexImporter + CommunityDictionaryDownloader + VisualDictionaryService Fail-Closed Dual-Rail', () => {
  let tempRoot: string;
  let profileDir: string;
  let codexDir: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-visual-codex-test-'));
    profileDir = path.join(tempRoot, 'profile');
    codexDir = path.join(tempRoot, 'user-codex-folder');
    fs.mkdirSync(path.join(codexDir, 'nested', 'styles'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('connects read-only to built-in visual-dictionary.sqlite with 20 credits and 0 adult leak by default', () => {
    const manifestPath = path.resolve(__dirname, '..', 'resources', 'visual-kb', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      sources?: { n45GeneralDocxPresent?: boolean; n5GeneralDocxPresent?: boolean };
    };
    const hasExternalCodex = Boolean(
      manifest.sources?.n45GeneralDocxPresent || manifest.sources?.n5GeneralDocxPresent,
    );
    const dict = new VisualDictionaryService({ profileDir });
    try {
      const stats = dict.getStats();
      expect(stats.builtinConnected).toBe(true);
      expect(stats.tagsGeneral).toBeGreaterThan(40000);
      expect(stats.recipesGeneral).toBeGreaterThanOrEqual(15);
      if (hasExternalCodex) {
        expect(stats.recipesGeneral).toBeGreaterThan(3000);
      }
      expect(stats.guidesGeneral).toBeGreaterThanOrEqual(10);
      expect(stats.creditsTotal).toBe(20);
      expect(stats.includeLocalAdultRail).toBe(false);

      const credits = dict.listCreditsAttributions();
      expect(credits).toHaveLength(20);

      const hanfuHits = dict.searchTags('汉服', { limit: 10 });
      expect(hanfuHits.some((h) => h.tagNorm === 'hanfu')).toBe(true);
      expect(hanfuHits.every((h) => h.rail === 'general')).toBe(true);

      // Fail-closed: built-in adult tags never leak into searchTags
      const adultProbe = dict.searchTags('hentai', { limit: 20 });
      expect(adultProbe.every((h) => h.rail === 'general')).toBe(true);
      expect(adultProbe.some((h) => h.tagNorm === 'hentai')).toBe(false);
    } finally {
      dict.close();
    }
  });

  it('imports a whole recursive directory (.md/.txt/.csv/.json/.xlsx/.docx/.zip), enforces fail-closed adult_only toggle, and supports toggle/remove', async () => {
    // 1. Markdown file (general)
    fs.writeFileSync(
      path.join(codexDir, 'rain-night.md'),
      `# 宋风竹林雨夜配方\nPositive: hanfu, bamboo forest, cold moonlight, paper lantern\nNegative: kimono, obi\n适合古风悬疑雨夜氛围。\n`,
      'utf8',
    );

    // 2. Nested TXT file with adult cue (auto-routed to adult_only!)
    fs.writeFileSync(
      path.join(codexDir, 'nested', 'styles', 'nsfw-custom.txt'),
      `【自定义成人轨试样】\nPositive: nsfw, lingerie, custom_adult_codex_marker\n仅本机私人测试词条\n`,
      'utf8',
    );

    // 3. CSV file with explicit rail column
    fs.writeFileSync(
      path.join(codexDir, 'nested', 'presets.csv'),
      `title,prompt,negative,notes,rail\n云海剑宗,"sea of clouds, floating sword, chinese architecture","modern clothes","修仙御剑风",general\n私藏成人样例,"custom_csv_adult_tag, bikini","lowres","成人轨隔离测试",adult_only\n`,
      'utf8',
    );

    // 4. JSON file
    fs.writeFileSync(
      path.join(codexDir, 'palette.json'),
      JSON.stringify([
        {
          title: '青瓷冷色调',
          positivePrompt: 'celadon palette, soft mist, watercolor (medium)',
          notesZh: '淡雅青瓷水彩配方',
        },
      ]),
      'utf8',
    );

    // 5. XLSX file (generated with jszip + WPS DISPIMG)
    const xlsxBuf = await exportPromptCardsToXlsxBuffer([
      {
        id: 'x1',
        category: '场景',
        name: '红线线索板',
        prompt: 'bulletin board, red string, desk lamp, venetian blinds',
      },
    ]);
    fs.writeFileSync(path.join(codexDir, 'cards.xlsx'), xlsxBuf);

    // 6. Real OOXML .docx file (parsed by mammoth)
    const docxBuf = await buildMinimalDocxBuffer([
      '【自制法典星河画风】',
      'Positive: starry sky, silver moonlight, 0.7::artist:wlop ::',
      '星河夜空画风说明',
    ]);
    fs.writeFileSync(path.join(codexDir, 'nested', 'starlight.docx'), docxBuf);

    // 7. Nested .zip archive containing a markdown prompt
    const nestedZip = new JSZip();
    nestedZip.file(
      'inner/zip-recipe.md',
      '# 压缩包内墨竹\nPositive: ink wash, bamboo, misty peaks\n',
    );
    fs.writeFileSync(
      path.join(codexDir, 'bundle.zip'),
      await nestedZip.generateAsync({ type: 'nodebuffer' }),
    );

    // 8. Unsupported extension should be cleanly skipped
    fs.writeFileSync(path.join(codexDir, 'ignore-me.bin'), Buffer.from([1, 2, 3]));

    // Fail-closed: importing adult entries without explicit allowAdult authorization is rejected
    await expect(
      importLocalCodex(
        {
          mode: 'directory',
          recursive: true,
          paths: [codexDir],
          defaultRatingScope: 'general',
          autoDetectRatingScope: true,
          sourceLabel: '我的测试法典合集',
        },
        { profileDir },
      ),
    ).rejects.toThrow(/VISUAL_CODEX_ADULT_RAIL_FORBIDDEN/);

    const result = await importLocalCodex(
      {
        mode: 'directory',
        recursive: true,
        paths: [codexDir],
        defaultRatingScope: 'general',
        autoDetectRatingScope: true,
        sourceLabel: '我的测试法典合集',
      },
      { profileDir, allowAdult: true },
    );

    expect(result.importedFiles).toHaveLength(7);
    expect(result.skippedFiles.some((s) => s.path.endsWith('ignore-me.bin'))).toBe(true);
    expect(result.generalEntryCount).toBeGreaterThanOrEqual(6);
    expect(result.adultOnlyEntryCount).toBe(2); // nsfw-custom.txt + adult_only CSV row

    // Verify stored strictly in profileDir (never touching repo)
    expect(fs.existsSync(path.join(profileDir, 'visual-user-dictionary.sqlite'))).toBe(true);

    const sources = listCodexSources({ profileDir, allowAdult: true });
    expect(sources).toHaveLength(1);
    expect(sources[0].label).toBe('我的测试法典合集');
    expect(sources[0].generalEntryCount).toBe(result.generalEntryCount);
    expect(sources[0].adultOnlyEntryCount).toBe(2);

    const dict = new VisualDictionaryService({ profileDir });
    try {
      // General entries are immediately searchable via FTS5 (including docx, xlsx, zip, md!)
      expect(dict.searchPersonalCodex('星河画风').length).toBeGreaterThan(0);
      expect(dict.searchPersonalCodex('红线线索板').length).toBeGreaterThan(0);
      expect(dict.searchPersonalCodex('墨竹').length).toBeGreaterThan(0);

      // FAIL-CLOSED CHECK 1: Default query returns 0 adult_only entries
      expect(dict.searchPersonalCodex('custom_adult_codex_marker')).toEqual([]);
      expect(dict.searchPersonalCodex('custom_csv_adult_tag')).toEqual([]);

      // FAIL-CLOSED CHECK 2: Requesting adult_only with projectAdultRailEnabled=false MUST throw
      expect(() =>
        dict.searchPersonalCodex('custom_adult_codex_marker', {
          scope: { requestedRail: 'adult_only', projectAdultRailEnabled: false },
        }),
      ).toThrow(/denied/i);

      // FAIL-CLOSED CHECK 3: Even with projectAdultRailEnabled=true, prefs.includeLocalAdultRail=false still returns 0 adult entries!
      expect(getScopePrefs({ profileDir }).includeLocalAdultRail).toBe(false);
      expect(
        dict.searchPersonalCodex('custom_adult_codex_marker', {
          scope: { requestedRail: 'adult_only', projectAdultRailEnabled: true },
        }),
      ).toEqual([]);

      // OPT-IN UNLOCK: Enabling BOTH local pref includeLocalAdultRail=true AND explicit authorized scope unlocks local adult entries!
      const updatedPrefs = setScopePrefs({ includeLocalAdultRail: true }, { profileDir });
      expect(updatedPrefs.includeLocalAdultRail).toBe(true);
      expect(updatedPrefs.linkSafeVisualBlurShield).toBe(false);

      const unlocked = dict.searchPersonalCodex('custom_adult_codex_marker', {
        scope: { requestedRail: 'adult_only', projectAdultRailEnabled: true },
      });
      expect(unlocked).toHaveLength(1);
      expect(unlocked[0].rail).toBe('adult_only');

      // Disabling/re-enabling/removing a source with adult entries requires allowAdult authorization
      expect(toggleCodexSource(result.source.sourceId, false, { profileDir })).toBeNull();
      const toggled = toggleCodexSource(result.source.sourceId, false, {
        profileDir,
        allowAdult: true,
      });
      expect(toggled?.enabled).toBe(false);
      expect(dict.searchPersonalCodex('星河画风')).toEqual([]);

      // Re-enabling restores visibility
      toggleCodexSource(result.source.sourceId, true, { profileDir, allowAdult: true });
      expect(dict.searchPersonalCodex('星河画风').length).toBeGreaterThan(0);

      // Removing source deletes entries cleanly
      const removed = removeCodexSource(result.source.sourceId, { profileDir, allowAdult: true });
      expect(removed.removed).toBe(true);
      expect(removed.removedEntries).toBe(result.totalEntries);
      expect(listCodexSources({ profileDir, allowAdult: true })).toEqual([]);
    } finally {
      dict.close();
    }
  });

  it('downloads community dictionary packs via injected mock fetchImpl with SHA-256 verification, offline zip install, and fail-closed adult isolation', async () => {
    const initialPacks = listCommunityPacks({ profileDir });
    expect(initialPacks.map((p) => p.id)).toEqual([
      'a1111-danbooru-full',
      'dso-zh-full',
      'promptcard-synonyms-artists',
      'custom-url',
    ]);
    expect(initialPacks.every((p) => p.bundledInInstaller === false && p.installed === false)).toBe(
      true,
    );

    // 1. Mock HTTPS CSV download for `a1111-danbooru-full` with exact SHA-256 verification
    const csvPayload = Buffer.from(
      [
        'tag,zh,category,post_count,nsfw',
        'celestial_lantern_test,天灯古风测试,Environment,5000,0',
        'mock_adult_comm_tag,成人社区词测试,Unsorted,4200,1',
      ].join('\n'),
      'utf8',
    );
    const validSha = createHash('sha256').update(csvPayload).digest('hex');
    const progressStages: CommunityDictionaryInstallProgress['stage'][] = [];

    const mockFetch = (async () => makeMockFetchResponse(csvPayload)) as unknown as typeof fetch;

    // 1a. Mismatched SHA-256 MUST fail closed and write 0 entries
    await expect(
      installCommunityPack(
        {
          packId: 'a1111-danbooru-full',
          expectedSha256: '0'.repeat(64),
          explicitUserConfirmed: true,
        },
        { profileDir, fetchImpl: mockFetch },
      ),
    ).rejects.toThrow(/SHA-256 mismatch/i);
    expect(
      listCommunityPacks({ profileDir }).find((p) => p.id === 'a1111-danbooru-full')?.installed,
    ).toBe(false);

    // 1b. Matching SHA-256 without allowAdult MUST fail closed when pack contains adult rows
    await expect(
      installCommunityPack(
        {
          packId: 'a1111-danbooru-full',
          expectedSha256: validSha,
          explicitUserConfirmed: true,
        },
        { profileDir, fetchImpl: mockFetch },
      ),
    ).rejects.toThrow(/VISUAL_DICT_ADULT_RAIL_FORBIDDEN/);

    // 1c. With explicit allowAdult authorization, matching SHA-256 succeeds and saves archive into `<profileDir>/visual-packs/`
    const installRes = await installCommunityPack(
      {
        packId: 'a1111-danbooru-full',
        expectedSha256: validSha,
        explicitUserConfirmed: true,
      },
      {
        profileDir,
        allowAdult: true,
        fetchImpl: mockFetch,
        onProgress: (p) => progressStages.push(p.stage),
      },
    );

    expect(installRes.actualSha256).toBe(validSha);
    expect(installRes.indexedEntries).toBe(2);
    expect(installRes.generalCount).toBe(1);
    expect(installRes.adultOnlyCount).toBe(1);
    expect(fs.existsSync(installRes.localArchivePath)).toBe(true);
    expect(installRes.localArchivePath.startsWith(path.join(profileDir, 'visual-packs'))).toBe(
      true,
    );
    expect(progressStages).toContain('queued');
    expect(progressStages).toContain('downloading');
    expect(progressStages).toContain('verifying_sha256');
    expect(progressStages).toContain('indexing_fts5');
    expect(progressStages[progressStages.length - 1]).toBe('completed');

    // Verify fail-closed federated search via VisualDictionaryService
    const dict = new VisualDictionaryService({ profileDir });
    try {
      // General community entry is searchable immediately
      const genHit = dict.searchTags('celestial_lantern_test', { limit: 10 });
      expect(
        genHit.some((h) => h.tagNorm === 'celestial_lantern_test' && h.source === 'community_pack'),
      ).toBe(true);

      // Adult community entry is strictly hidden under default scope & when includeLocalAdultRail=false
      expect(dict.searchTags('mock_adult_comm_tag', { limit: 10 })).toEqual([]);
      expect(
        dict.searchTags('mock_adult_comm_tag', {
          limit: 10,
          scope: { requestedRail: 'adult_only', projectAdultRailEnabled: true },
        }),
      ).toEqual([]);

      // Turning on includeLocalAdultRail=true + explicit authorized scope unlocks local community adult entry
      setScopePrefs({ includeLocalAdultRail: true }, { profileDir });
      const adultHits = dict.searchTags('mock_adult_comm_tag', {
        limit: 10,
        scope: { requestedRail: 'adult_only', projectAdultRailEnabled: true },
      });
      expect(
        adultHits.some((h) => h.tagNorm === 'mock_adult_comm_tag' && h.rail === 'adult_only'),
      ).toBe(true);

      // 2. Local offline ZIP pack installation (`custom-url` + `localArchivePath`)
      const localZipPath = path.join(tempRoot, 'offline-promptcard-pack.zip');
      const zip = new JSZip();
      zip.file(
        'tags.json',
        JSON.stringify({
          jade_hairpin_test: '白玉发簪,古风头饰',
        }),
      );
      zip.file('artists_backup.txt', 'custom_offline_artist_99\n');
      fs.writeFileSync(localZipPath, await zip.generateAsync({ type: 'nodebuffer' }));

      const offlineRes = await installCommunityPack(
        {
          packId: 'custom-url',
          localArchivePath: localZipPath,
          format: 'zip',
          explicitUserConfirmed: true,
        },
        { profileDir },
      );
      expect(offlineRes.indexedEntries).toBe(2);
      expect(
        dict.searchTags('白玉发簪', { limit: 10 }).some((h) => h.tagNorm === 'jade_hairpin_test'),
      ).toBe(true);
      expect(dict.lookupTag('artist:custom_offline_artist_99')?.source).toBe('community_pack');

      // 3. Removal of a pack with adult entries fails closed without allowAdult, and cleans up DB + cached archive when authorized
      expect(removeCommunityPack('a1111-danbooru-full', { profileDir }).removed).toBe(false);
      const rm = removeCommunityPack('a1111-danbooru-full', { profileDir, allowAdult: true });
      expect(rm.removed).toBe(true);
      expect(rm.removedEntries).toBe(2);
      expect(fs.existsSync(installRes.localArchivePath)).toBe(false);
    } finally {
      dict.close();
    }
  });
});
