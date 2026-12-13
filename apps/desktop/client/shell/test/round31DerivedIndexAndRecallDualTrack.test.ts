import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as yaml from 'yaml';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { projectDocumentSchema } from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  closeVectorIntegration,
  installSyntheticVectorOwner,
} from './helpers/syntheticVectorOwner';
import { rmBestEffort } from './rmBestEffort';

const fixture = vi.hoisted(() => ({ home: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const patched = {
    ...actual,
    homedir: () => fixture.home || actual.homedir(),
  };
  return { ...patched, default: patched };
});

vi.mock('electron', async () => {
  const { EventEmitter: EE } = await import('node:events');
  return {
    app: Object.assign(new EE(), {
      isPackaged: false,
      getPath: () => fixture.home || os.tmpdir(),
      getVersion: () => '0.5.0',
    }),
    ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
    BrowserWindow: { getAllWindows: () => [] },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    shell: {},
  };
});

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('resolveModel should not be called');
  },
}));

import { closeAllDbs, closeDb, getDb, openManagedSqliteDatabase } from '../main/db/index';
import { openProjectSqliteDatabase } from '../main/db/projectDatabase';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { DerivedIndexBus } from '../main/db/derivedIndexBus';
import { SharedEmbeddingCache } from '../main/db/sharedEmbeddingCache';
import {
  hasDocumentAdultFrontmatter,
  hasDocumentAuthorOnlyFrontmatter,
  isSettingAuthorOnly,
  parseSettingMd,
  resolveSettingMdRatingScope,
} from '../main/db/settingMd';
import { reindexSettingMd, settingEntryId } from '../main/db/settingMdIndexer';
import { reindexChapter } from '../main/db/chapterChunkIndexer';
import { loadPrunedStoryGraphFromDb } from '../main/graphRag/storyGraph';
import { executeThreeWayRetrieval } from '../main/graphRag/threeWayRetrieval';
import {
  loadAssetCardEntitiesSafe,
  materializeStoryGraphFromProjectDb,
} from '../main/graphRag/threeWayProductionBridge';
import { previewZeroLlmRecallOp } from '../main/runtime/cocreationKernelLedgerService';
import type { ResolvedSecurityScope } from '../main/security/securityAndScopeMiddleware';

let sqliteUsable = true;
try {
  const probe = openManagedSqliteDatabase(':memory:', { trackForShutdown: false });
  probe.close();
} catch {
  sqliteUsable = false;
}

const createdDirs: string[] = [];

function setupProjectFixture(slug: string): {
  homeDir: string;
  projectDir: string;
  projectId: string;
} {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), `closure-r31-${slug}-`));
  fixture.home = homeDir;
  createdDirs.push(homeDir);
  mkdirSync(path.join(homeDir, '.closure', 'data'), { recursive: true });

  const projectDir = path.join(homeDir, slug);
  mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  mkdirSync(path.join(projectDir, 'settings'), { recursive: true });

  const doc = projectDocumentSchema.parse({
    ...createEmptyProjectDocument(`Round31 ${slug}`, 'novel'),
    episode_outlines: [
      { id: 'ep-1', index: 0, title: '第一章' },
      { id: 'ep-2', index: 1, title: '第二章' },
      { id: 'ep-3', index: 2, title: '第三章' },
    ],
    novel: {
      chapters: [
        {
          id: 'ch_001',
          title: '第一章',
          sort_order: 0,
          sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch_001.md' }],
        },
        {
          id: 'ch_002',
          title: '第二章',
          sort_order: 1,
          sections: [{ id: 's2', sort_order: 0, content_file: 'chapters/ch_002.md' }],
        },
        {
          id: 'ch_003',
          title: '第三章',
          sort_order: 2,
          sections: [{ id: 's3', sort_order: 0, content_file: 'chapters/ch_003.md' }],
        },
      ],
    },
  });
  saveProject(projectDir, doc);
  const ensured = ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(projectDir),
    path: path.resolve(projectDir),
  });
  const projectId = getProject(path.resolve(projectDir))?.projectId ?? ensured.projectId;
  return { homeDir, projectDir, projectId };
}

function makeSecurityScope(
  track: 'all_ages' | 'dual_track_public' | 'dual_track_adult' | 'adult_only',
): ResolvedSecurityScope {
  const allowAdult = track === 'adult_only' || track === 'dual_track_adult';
  return {
    sandbox: { isShowcaseSandbox: false, projectId: '00001' },
    permission: {
      requestedMode: 'readonly',
      effectiveMode: 'readonly',
      allowDirectWrite: false,
    },
    readContext: { required: false, validated: false },
    ratingTrack: {
      track,
      allowAdult,
      ratingScope: allowAdult ? 'adult_only' : 'general',
      source: 'book_profile',
    },
  } as unknown as ResolvedSecurityScope;
}

afterEach(async () => {
  await closeVectorIntegration();
  closeAllDbs();
  closeDb();
  resetSqliteVecState();
});

afterAll(() => {
  closeAllDbs();
  closeDb();
  for (const dir of createdDirs) {
    rmBestEffort(dir);
  }
});

describe('Round 31 Macro P1-1 (Pure): Unified frontmatter adult & author_only detection (valid + malformed YAML)', () => {
  it('recognizes all valid adult frontmatter variants and comma-separated tags', () => {
    const adultDocs = [
      '---\nid: a1\ntrack: dual_track_adult\n---\n# 标题\n正文',
      '---\nid: a2\nrating_track: dual_adult\n---\n# 标题\n正文',
      '---\nid: a3\nratingTrack: adult_native_r18\n---\n# 标题\n正文',
      '---\nid: a4\nrating_scope: dual_track_adult\n---\n# 标题\n正文',
      '---\nid: a5\nr18: true\n---\n# 标题\n正文',
      '---\nid: a6\nexplicit_adult: true\n---\n# 标题\n正文',
      '---\nid: a7\ncontent_rating: r18\n---\n# 标题\n正文',
      '---\nid: a8\ncontent_rating:\n  r18: true\n---\n# 标题\n正文',
      '---\nid: a9\ntags: [lore, dual_track_adult]\n---\n# 标题\n正文',
      '---\nid: a10\ntags: 设定, adult_only\n---\n# 标题\n正文',
      '---\nid: a11\ndistribution_mode: internal_unlocked\n---\n# 标题\n正文',
    ];
    for (const raw of adultDocs) {
      expect(hasDocumentAdultFrontmatter(raw)).toBe(true);
      const parsed = parseSettingMd(raw);
      expect(resolveSettingMdRatingScope(parsed.frontmatter, parsed.body, 'settings/doc.md')).toBe(
        'adult_only',
      );
    }
  });

  it('fails closed to adult_only / author_only on malformed YAML frontmatter carrying restricted signals', () => {
    const malformedAdultDocs = [
      '---\nid: broken1\n  bad: : :\nrating_scope: adult_only\n---\n# 正常标题\n普通文字',
      '---\nid: broken2\n  bad: [unclosed\ndistribution_mode: internal_unlocked\n---\n# 正常标题\n普通文字',
      '---\nid: broken3\n  bad: : :\ntrack: dual_track_adult\n---\n# 正常标题\n普通文字',
      '---\nid: broken4\n  bad: : :\nrating_track: adult_native_r18\n---\n# 正常标题\n普通文字',
      '---\nid: broken5\n  bad: : :\nr18: true\n---\n# 正常标题\n普通文字',
      '---\nid: broken6\n  bad: : :\ncontent_rating: 18+\n---\n# 正常标题\n普通文字',
      '---\nid: broken7\n  bad: : :\ntags: [magic, dual_adult\n---\n# 正常标题\n普通文字',
    ];
    for (const raw of malformedAdultDocs) {
      expect(hasDocumentAdultFrontmatter(raw)).toBe(true);
      const parsed = parseSettingMd(raw);
      expect(parsed.frontmatter.rating_scope).toBe('adult_only');
      expect(
        resolveSettingMdRatingScope(parsed.frontmatter, parsed.body, 'settings/broken.md'),
      ).toBe('adult_only');
    }

    const malformedAuthorOnly =
      '---\nid: note\n  bad: : :\nvisibility: author_only\n---\n# 作者私有笔记\nSECRET_AUTHOR_DOC';
    expect(hasDocumentAuthorOnlyFrontmatter(malformedAuthorOnly)).toBe(true);
    const parsedAuthor = parseSettingMd(malformedAuthorOnly);
    expect(isSettingAuthorOnly(parsedAuthor.frontmatter)).toBe(true);

    const benignMalformed = '---\nid: ok\n  bad: : :\n---\n# 普通设定\n纯公开正文';
    expect(hasDocumentAdultFrontmatter(benignMalformed)).toBe(false);
    expect(hasDocumentAuthorOnlyFrontmatter(benignMalformed)).toBe(false);
    const parsedBenign = parseSettingMd(benignMalformed);
    expect(
      resolveSettingMdRatingScope(parsedBenign.frontmatter, parsedBenign.body, 'settings/ok.md'),
    ).toBe('general');
  });

  it('fails closed on unclosed YAML frontmatter (missing closing ---) and avoids false positives on valid YAML block scalars', () => {
    const unclosedAuthor = '---\nvisibility: author_only\n\nSECRET_UNCLOSED_AUTHOR_BODY';
    expect(hasDocumentAuthorOnlyFrontmatter(unclosedAuthor)).toBe(true);
    expect(isSettingAuthorOnly(parseSettingMd(unclosedAuthor).frontmatter)).toBe(true);

    const unclosedAdult = '---\nrating_scope: dual_track_adult\n\nSECRET_UNCLOSED_ADULT_BODY';
    expect(hasDocumentAdultFrontmatter(unclosedAdult)).toBe(true);
    expect(parseSettingMd(unclosedAdult).frontmatter.rating_scope).toBe('adult_only');

    // Valid YAML block scalar mentioning literal `visibility: author_only` or `rating_scope: dual_track_adult` must NOT false-positive
    const blockScalarDoc = [
      '---',
      'id: doc-guide',
      'summary: |',
      '  示例说明：若需隐藏私有笔记，可在顶层写',
      '  visibility: author_only',
      '  或者成人轨写',
      '  rating_scope: dual_track_adult',
      '---',
      '# 公开使用指南',
      '这是普通公开说明文档。',
    ].join('\n');
    expect(hasDocumentAuthorOnlyFrontmatter(blockScalarDoc)).toBe(false);
    expect(hasDocumentAdultFrontmatter(blockScalarDoc)).toBe(false);
    const parsedGuide = parseSettingMd(blockScalarDoc);
    expect(isSettingAuthorOnly(parsedGuide.frontmatter)).toBe(false);
    expect(
      resolveSettingMdRatingScope(
        parsedGuide.frontmatter,
        parsedGuide.body,
        'settings/doc-guide.md',
      ),
    ).toBe('general');
  });
});

describe.skipIf(!sqliteUsable)(
  'Round 31 Macro P1-1 (SQLite): Write-time stripping, StoryGraph isolation & Read-time recall defense-in-depth',
  () => {
    it('DerivedIndexBus fails closed on malformed adult frontmatter, excludes author_only docs, and strips inline blocks before chunk/FTS/embedding', async () => {
      const { projectDir, projectId } = setupProjectFixture('bus-dual');
      const embeddedPayloads: Array<{ ratingScope: string; texts: string[] }> = [];

      // 1. General chapter with all 6 inline restricted block syntaxes
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch_001.md'),
        [
          '---',
          'id: ch_001',
          'rating_scope: general',
          '---',
          '公开正文首段：青铜钟声在古镇回荡。',
          '',
          '<!-- adult_only -->',
          'SECRET_HTML_ADULT_BUS',
          '<!-- /adult_only -->',
          '',
          '<adult_only>SECRET_XML_ADULT_BUS</adult_only>',
          '',
          '[adult_only]SECRET_BRACKET_ADULT_BUS[/adult_only]',
          '',
          '<!-- author_only -->',
          'SECRET_HTML_AUTHOR_BUS',
          '<!-- /author_only -->',
          '',
          '<author_only>SECRET_XML_AUTHOR_BUS</author_only>',
          '',
          '[author_only]SECRET_BRACKET_AUTHOR_BUS[/author_only]',
          '',
          '公开正文尾段：主角踏上石桥。',
        ].join('\n'),
        'utf8',
      );

      // 2. Malformed YAML adult chapter -> must classify as adult_only, keep adult prose, strip author_only
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch_002.md'),
        [
          '---',
          'id: ch_002',
          '  broken_yaml: : :',
          'track: dual_track_adult',
          '---',
          '合法成人轨正文字段 ADULT_LEGIT_BUS_TOKEN。',
          '',
          '<!-- author_only -->',
          'SECRET_AUTHOR_IN_ADULT_CH',
          '<!-- /author_only -->',
        ].join('\n'),
        'utf8',
      );

      // 3. Whole-document visibility: author_only chapter & setting (incl. unclosed frontmatter) -> never indexed into general
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch_003.md'),
        '---\nid: ch_003\nvisibility: author_only\n---\nSECRET_WHOLE_AUTHOR_CH\n',
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch_unclosed_author.md'),
        '---\nvisibility: author_only\n\nSECRET_UNCLOSED_AUTHOR_CH\n',
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch_unclosed_adult.md'),
        '---\nrating_scope: dual_track_adult\n\nUNCLOSED_ADULT_BODY_TOKEN\n',
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'settings', 'author-secret.md'),
        '---\nid: author-secret\nauthor_only: true\n---\n# 作者私有\nSECRET_WHOLE_AUTHOR_SETTING\n',
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'settings', 'block-scalar-guide.md'),
        '---\nid: block-scalar-guide\nsummary: |\n  示例：\n  visibility: author_only\n---\n# 公开指南\nBLOCK_SCALAR_PUBLIC_TOKEN\n',
        'utf8',
      );
      writeFileSync(
        path.join(projectDir, 'settings', 'public-lore.md'),
        [
          '---',
          'id: public-lore',
          'type: lore',
          '---',
          '# 公开世界观',
          '星辉学院创立于三百年前。',
          '',
          '<!-- adult_only -->',
          'SECRET_SETTING_INLINE_ADULT_BUS',
          '<!-- /adult_only -->',
        ].join('\n'),
        'utf8',
      );

      const bus = new DerivedIndexBus({
        batchWindowMs: 5,
        embeddingCache: new SharedEmbeddingCache(),
        embedTexts: async ({ ratingScope, texts }) => {
          embeddedPayloads.push({ ratingScope, texts: [...texts] });
          return texts.map(() => [1, 0, 0, 0]);
        },
      });

      try {
        bus.publish({ projectDir, projectId, scope: 'all', revision: 1, modelSig: 'r31-test:4' });
        const snap = await bus.waitForIdle(projectDir, { includeGraph: true });
        expect(snap).not.toBeNull();

        const db = openProjectSqliteDatabase(projectDir);
        const files = db
          .prepare(
            'SELECT file_rel_path, rating_scope FROM derived_index_files ORDER BY file_rel_path',
          )
          .all() as Array<{ file_rel_path: string; rating_scope: string }>;
        const fileMap = Object.fromEntries(files.map((f) => [f.file_rel_path, f.rating_scope]));

        expect(fileMap['chapters/ch_001.md']).toBe('general');
        expect(fileMap['chapters/ch_002.md']).toBe('adult_only');
        expect(fileMap['chapters/ch_unclosed_adult.md']).toBe('adult_only');
        expect(fileMap['settings/public-lore.md']).toBe('general');
        expect(fileMap['settings/block-scalar-guide.md']).toBe('general');
        expect(fileMap['chapters/ch_003.md']).toBeUndefined();
        expect(fileMap['chapters/ch_unclosed_author.md']).toBeUndefined();
        expect(fileMap['settings/author-secret.md']).toBeUndefined();

        const allChunks = db
          .prepare(
            'SELECT file_rel_path, rating_scope, text_content FROM derived_index_chunks WHERE generation_id = ?',
          )
          .all(snap!.generationId) as Array<{
          file_rel_path: string;
          rating_scope: string;
          text_content: string;
        }>;
        const allText = allChunks.map((c) => c.text_content).join('\n');

        for (const forbidden of [
          'SECRET_HTML_ADULT_BUS',
          'SECRET_XML_ADULT_BUS',
          'SECRET_BRACKET_ADULT_BUS',
          'SECRET_HTML_AUTHOR_BUS',
          'SECRET_XML_AUTHOR_BUS',
          'SECRET_BRACKET_AUTHOR_BUS',
          'SECRET_AUTHOR_IN_ADULT_CH',
          'SECRET_WHOLE_AUTHOR_CH',
          'SECRET_UNCLOSED_AUTHOR_CH',
          'SECRET_WHOLE_AUTHOR_SETTING',
          'SECRET_SETTING_INLINE_ADULT_BUS',
        ]) {
          expect(allText).not.toContain(forbidden);
        }
        expect(allText).toContain('BLOCK_SCALAR_PUBLIC_TOKEN');

        const ch1Text = allChunks
          .filter((c) => c.file_rel_path === 'chapters/ch_001.md')
          .map((c) => c.text_content)
          .join('\n');
        expect(ch1Text).toContain('青铜钟声在古镇回荡');
        expect(ch1Text).toContain('主角踏上石桥');

        const ch2Chunks = allChunks.filter((c) => c.file_rel_path === 'chapters/ch_002.md');
        expect(ch2Chunks.every((c) => c.rating_scope === 'adult_only')).toBe(true);
        expect(ch2Chunks.map((c) => c.text_content).join('\n')).toContain('ADULT_LEGIT_BUS_TOKEN');

        // Embedding callback also NEVER received any stripped restricted block text
        const allEmbeddedText = embeddedPayloads.flatMap((p) => p.texts).join('\n');
        expect(allEmbeddedText).not.toContain('SECRET_HTML_ADULT_BUS');
        expect(allEmbeddedText).not.toContain('SECRET_AUTHOR_IN_ADULT_CH');
        expect(allEmbeddedText).not.toContain('SECRET_WHOLE_AUTHOR_CH');
      } finally {
        await bus.dispose();
      }
    });

    it('chapterChunkIndexer & settingMdIndexer strip inline blocks, classify malformed adult YAML Fail-Closed, and exclude author_only docs from closure_entry/FTS/vectors', async () => {
      const { homeDir, projectDir, projectId } = setupProjectFixture('indexers');
      const vecOwner = installSyntheticVectorOwner(path.join(homeDir, `vec-${randomUUID()}`), {
        dimension: 128,
      });
      const db = getDb();

      // Chapter 1: general with inline adult_only + author_only blocks
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch_001.md'),
        [
          '# 第一章',
          '公开剧情段落：林晚推开木门。',
          '',
          '<!-- adult_only -->SECRET_CH_HTML_ADULT<!-- /adult_only -->',
          '<adult_only>SECRET_CH_XML_ADULT</adult_only>',
          '[adult_only]SECRET_CH_BRACKET_ADULT[/adult_only]',
          '<!-- author_only -->SECRET_CH_HTML_AUTHOR<!-- /author_only -->',
          '<author_only>SECRET_CH_XML_AUTHOR</author_only>',
          '[author_only]SECRET_CH_BRACKET_AUTHOR[/author_only]',
          '',
          '公开剧情尾段：雨幕渐渐停歇。',
        ].join('\n'),
        'utf8',
      );

      // Chapter 2: malformed adult YAML frontmatter + inline author_only
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch_002.md'),
        [
          '---',
          'id: ch_002',
          '  malformed: : :',
          'rating_track: adult_native_r18',
          '---',
          '成人正文保留 CH2_ADULT_KEPT。',
          '',
          '<!-- author_only -->SECRET_CH2_AUTHOR<!-- /author_only -->',
        ].join('\n'),
        'utf8',
      );

      // Chapter 3: whole-chapter author_only
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch_003.md'),
        '---\nid: ch_003\nvisibility: author_only\n---\nSECRET_CH3_WHOLE_AUTHOR\n',
        'utf8',
      );

      const r1 = await reindexChapter(projectId, projectDir, 'ch_001');
      const r2 = await reindexChapter(projectId, projectDir, 'ch_002');
      const r3 = await reindexChapter(projectId, projectDir, 'ch_003');
      expect(r1.outcome).toBe('written');
      expect(r2.outcome).toBe('written');
      expect(r3.outcome).toBe('empty');

      const chRows = db
        .prepare(
          "SELECT chapter_id, rating_scope, body_text, index_text FROM closure_entry WHERE project_id=? AND source_kind='chapter'",
        )
        .all(projectId) as Array<{
        chapter_id: string;
        rating_scope: string;
        body_text: string;
        index_text: string | null;
      }>;

      const ch1Rows = chRows.filter((r) => r.chapter_id === 'ch_001');
      expect(ch1Rows.length).toBeGreaterThan(0);
      expect(ch1Rows.every((r) => r.rating_scope === 'general')).toBe(true);
      const ch1Blob = ch1Rows.map((r) => `${r.body_text}\n${r.index_text ?? ''}`).join('\n');
      expect(ch1Blob).toContain('林晚推开木门');
      expect(ch1Blob).not.toContain('SECRET_CH_HTML_ADULT');
      expect(ch1Blob).not.toContain('SECRET_CH_XML_ADULT');
      expect(ch1Blob).not.toContain('SECRET_CH_BRACKET_ADULT');
      expect(ch1Blob).not.toContain('SECRET_CH_HTML_AUTHOR');
      expect(ch1Blob).not.toContain('SECRET_CH_XML_AUTHOR');
      expect(ch1Blob).not.toContain('SECRET_CH_BRACKET_AUTHOR');

      const ch2Rows = chRows.filter((r) => r.chapter_id === 'ch_002');
      expect(ch2Rows.length).toBeGreaterThan(0);
      expect(ch2Rows.every((r) => r.rating_scope === 'adult_only')).toBe(true);
      const ch2Blob = ch2Rows.map((r) => `${r.body_text}\n${r.index_text ?? ''}`).join('\n');
      expect(ch2Blob).toContain('CH2_ADULT_KEPT');
      expect(ch2Blob).not.toContain('SECRET_CH2_AUTHOR');

      expect(chRows.filter((r) => r.chapter_id === 'ch_003')).toHaveLength(0);

      // Setting MD indexer tests
      const genSetting = path.join(projectDir, 'settings', 'magic.md');
      writeFileSync(
        genSetting,
        [
          '---',
          'id: magic',
          'type: lore',
          'summary: 公开简述 <!-- adult_only -->SECRET_SUM_ADULT<!-- /adult_only -->',
          '---',
          '# 魔法设定',
          '公开设定正文。',
          '',
          '<!-- adult_only -->SECRET_SET_HTML_ADULT<!-- /adult_only -->',
          '<author_only>SECRET_SET_XML_AUTHOR</author_only>',
        ].join('\n'),
        'utf8',
      );
      const adultSetting = path.join(projectDir, 'settings', 'secret-adult.md');
      writeFileSync(
        adultSetting,
        [
          '---',
          'id: secret-adult',
          '  broken: : :',
          'r18: true',
          '---',
          '# 暗夜设定',
          '成人设定正文 SET_ADULT_KEPT。',
          '[author_only]SECRET_SET_ADULT_AUTHOR[/author_only]',
        ].join('\n'),
        'utf8',
      );
      const authorSetting = path.join(projectDir, 'settings', 'author-only.md');
      writeFileSync(
        authorSetting,
        '---\nid: author-only\nvisibility: author_only\n---\n# 作者私有设定\nSECRET_SET_WHOLE_AUTHOR\n',
        'utf8',
      );

      expect(await reindexSettingMd(projectDir, genSetting)).toBe(true);
      expect(await reindexSettingMd(projectDir, adultSetting)).toBe(true);
      expect(await reindexSettingMd(projectDir, authorSetting)).toBe(false);

      const genRow = db
        .prepare('SELECT rating_scope, body_text, summary_text FROM closure_entry WHERE entry_id=?')
        .get(settingEntryId(projectId, 'magic')) as {
        rating_scope: string;
        body_text: string;
        summary_text: string | null;
      };
      expect(genRow.rating_scope).toBe('general');
      expect(genRow.body_text).toContain('公开设定正文');
      expect(genRow.body_text).not.toContain('SECRET_SET_HTML_ADULT');
      expect(genRow.body_text).not.toContain('SECRET_SET_XML_AUTHOR');
      expect(genRow.summary_text ?? '').not.toContain('SECRET_SUM_ADULT');

      const adultRow = db
        .prepare('SELECT rating_scope, body_text FROM closure_entry WHERE entry_id=?')
        .get(settingEntryId(projectId, 'secret-adult')) as {
        rating_scope: string;
        body_text: string;
      };
      expect(adultRow.rating_scope).toBe('adult_only');
      expect(adultRow.body_text).toContain('SET_ADULT_KEPT');
      expect(adultRow.body_text).not.toContain('SECRET_SET_ADULT_AUTHOR');

      const authorRow = db
        .prepare('SELECT entry_id FROM closure_entry WHERE entry_id=?')
        .get(settingEntryId(projectId, 'author-only'));
      expect(authorRow).toBeUndefined();

      // Converting an already-indexed public chapter & setting to visibility: author_only purges their old rows
      writeFileSync(
        path.join(projectDir, 'chapters', 'ch_001.md'),
        '---\nid: ch_001\nvisibility: author_only\n---\nPURGED_AUTHOR_CH1\n',
        'utf8',
      );
      expect((await reindexChapter(projectId, projectDir, 'ch_001')).outcome).toBe('empty');
      expect(
        db
          .prepare(
            "SELECT 1 FROM closure_entry WHERE project_id=? AND source_kind='chapter' AND chapter_id='ch_001'",
          )
          .all(projectId),
      ).toHaveLength(0);

      writeFileSync(
        genSetting,
        '---\nid: magic\nvisibility: author_only\n---\n# 魔法设定\nPURGED_AUTHOR_SETTING\n',
        'utf8',
      );
      expect(await reindexSettingMd(projectDir, genSetting)).toBe(false);
      expect(
        db
          .prepare('SELECT entry_id FROM closure_entry WHERE entry_id=?')
          .get(settingEntryId(projectId, 'magic')),
      ).toBeUndefined();

      // Verify FTS and vector embedder inputs never saw stripped restricted tokens
      const vecEmbeddedAll = vecOwner.calls.flatMap((c) => c.texts).join('\n');
      for (const forbidden of [
        'SECRET_CH_HTML_ADULT',
        'SECRET_CH_XML_AUTHOR',
        'SECRET_CH2_AUTHOR',
        'SECRET_CH3_WHOLE_AUTHOR',
        'SECRET_SET_HTML_ADULT',
        'SECRET_SET_ADULT_AUTHOR',
        'SECRET_SET_WHOLE_AUTHOR',
      ]) {
        expect(vecEmbeddedAll).not.toContain(forbidden);
        const ftsHits = db
          .prepare('SELECT entry_id FROM entry_fts WHERE entry_fts MATCH ?')
          .all(forbidden);
        expect(ftsHits).toHaveLength(0);
      }
    });

    it('StoryGraph materialization strips inline restricted blocks from legacy dirty general chunks and skips author_only asset cards', () => {
      const { projectDir, projectId } = setupProjectFixture('storygraph');
      writeFileSync(
        path.join(projectDir, 'project.yaml'),
        yaml.stringify({
          meta: { id: 'r31-sg', name: 'StoryGraph Inline Guard' },
          chapters: [
            { id: 'ch_001', sort_order: 0 },
            { id: 'ch_002', sort_order: 1 },
          ],
          asset_cards: [
            { id: 'c-hero', type: 'character', name: '林夜', tags: [] },
            { id: 'c-ally', type: 'character', name: '苏晴', tags: [] },
            { id: 'c-inline-adult', type: 'character', name: '红影刺客', tags: [] },
            { id: 'c-inline-author', type: 'character', name: '灰衣线人', tags: [] },
            {
              id: 'c-author-card',
              type: 'character',
              name: '幕后策划',
              visibility: 'author_only',
              tags: [],
            },
          ],
        }),
        'utf8',
      );

      const loadedEntities = loadAssetCardEntitiesSafe(projectDir);
      expect(loadedEntities.some((e) => e.id === 'c-author-card')).toBe(false);

      const db = openProjectSqliteDatabase(projectDir);
      const now = Date.now();
      db.prepare(
        `INSERT INTO derived_index_files (project_id, generation_id, file_rel_path, chapter_id, rating_scope, content_hash, size_bytes, mtime_ms, updated_at_ms)
       VALUES (?, 1, 'chapters/ch_001.md', 'ch_001', 'general', 'h1', 100, ?, ?),
              (?, 1, 'chapters/ch_002.md', 'ch_002', 'adult_only', 'h2', 100, ?, ?)`,
      ).run(projectId, now, now, projectId, now, now);

      // Seed legacy dirty unstripped chunks directly into SQLite
      db.prepare(
        `INSERT INTO derived_index_chunks (
         chunk_key, project_id, generation_id, file_rel_path, chapter_id, chunk_index,
         char_start, char_end, normalized_chunk_hash, model_sig, rating_scope,
         text_content, embedding_blob, embedding_dim, updated_at_ms
       ) VALUES (?, ?, 1, 'chapters/ch_001.md', 'ch_001', 0, 0, 120, 'ch1', 'none', 'general', ?, NULL, 0, ?),
                (?, ?, 1, 'chapters/ch_002.md', 'ch_002', 0, 0, 120, 'ch2', 'none', 'adult_only', ?, NULL, 0, ?)`,
      ).run(
        'ch_001#0',
        projectId,
        '林夜与苏晴在广场汇合。<!-- adult_only -->林夜密会红影刺客<!-- /adult_only --><author_only>林夜联络灰衣线人</author_only>',
        now,
        'ch_002#0',
        projectId,
        '林夜在成人间章遇见红影刺客。[author_only]林夜提到灰衣线人[/author_only]',
        now,
      );

      materializeStoryGraphFromProjectDb({
        db,
        projectDir,
        projectId,
        generationId: 1,
        nextGraphGeneration: 1,
        dirtyUnits: 2,
        totalUnits: 2,
        signal: new AbortController().signal,
      });

      const generalGraph = loadPrunedStoryGraphFromDb(db, {
        projectId,
        graphGeneration: 1,
        chapterTimeHorizon: 2,
        targetTrack: 'all_ages',
      });
      const generalEdgePairs = generalGraph.edges.map((e) => `${e.srcNodeId}->${e.tgtNodeId}`);
      expect(generalEdgePairs).toContain('entity:c-hero->entity:c-ally');
      expect(generalEdgePairs.some((p) => p.includes('c-inline-adult'))).toBe(false);
      expect(generalEdgePairs.some((p) => p.includes('c-inline-author'))).toBe(false);
      expect(generalGraph.nodes.some((n) => n.nodeId === 'entity:c-author-card')).toBe(false);

      const adultGraph = loadPrunedStoryGraphFromDb(db, {
        projectId,
        graphGeneration: 1,
        chapterTimeHorizon: 2,
        targetTrack: 'adult_only',
      });
      const adultEdgePairs = adultGraph.edges.map((e) => `${e.srcNodeId}->${e.tgtNodeId}`);
      expect(adultEdgePairs).toContain('entity:c-hero->entity:c-inline-adult');
      expect(adultEdgePairs.some((p) => p.includes('c-inline-author'))).toBe(false);
    });

    it('threeWayRetrieval & previewZeroLlmRecallOp sanitize legacy unstripped SQLite chunks and extraCandidates on read', async () => {
      const { projectDir, projectId } = setupProjectFixture('recall-defense');
      const db = openProjectSqliteDatabase(projectDir);
      const now = Date.now();
      db.prepare(
        'UPDATE project_meta SET active_generation = 1, project_id = ? WHERE singleton = 1',
      ).run(projectId);

      // Seed legacy dirty SQLite chunks (simulating an old unstripped index DB)
      db.prepare(
        `INSERT INTO derived_index_chunks (
         chunk_key, project_id, generation_id, file_rel_path, chapter_id, chunk_index,
         char_start, char_end, normalized_chunk_hash, model_sig, rating_scope,
         text_content, embedding_blob, embedding_dim, updated_at_ms
       ) VALUES
         ('legacy_mixed', ?, 1, 'chapters/ch_001.md', 'ch_001', 0, 0, 200, 'h1', 'none', 'general', ?, NULL, 0, ?),
         ('legacy_pure_adult_inline', ?, 1, 'chapters/ch_001.md', 'ch_001', 1, 201, 300, 'h2', 'none', 'general', ?, NULL, 0, ?),
         ('legacy_adult_row', ?, 1, 'chapters/ch_002.md', 'ch_002', 0, 0, 200, 'h3', 'none', 'adult_only', ?, NULL, 0, ?)`,
      ).run(
        projectId,
        '星图罗盘指向北塔。<!-- adult_only -->LEGACY_INLINE_ADULT_LEAK<!-- /adult_only --><author_only>LEGACY_INLINE_AUTHOR_LEAK</author_only>',
        now,
        projectId,
        '[adult_only]星图罗盘 LEGACY_PURE_ADULT_BLOCK[/adult_only]',
        now,
        projectId,
        '星图罗盘成人轨正文 ADULT_ROW_KEEP。[author_only]ADULT_ROW_AUTHOR_SECRET[/author_only]',
        now,
      );

      // 1. Direct executeThreeWayRetrieval under all_ages (!allowAdult)
      const allAgesThreeWay = await executeThreeWayRetrieval({
        db,
        projectDir,
        projectId,
        query: '星图罗盘',
        chapterOrder: ['ch_001', 'ch_002', 'ch_003'],
        chapterTimeHorizon: 2,
        recentWindowChapters: 0,
        targetTrack: 'all_ages',
        extraCandidates: [
          {
            id: 'ext_mixed',
            text: '公开额外线索。<adult_only>EXT_INLINE_ADULT_LEAK</adult_only><!-- author_only -->EXT_INLINE_AUTHOR_LEAK<!-- /author_only -->',
            score: 0.9,
            channels: ['fts5'],
            ratingScope: 'general',
          },
          {
            id: 'ext_only_author',
            text: '[author_only]EXT_PURE_AUTHOR_ONLY[/author_only]',
            score: 0.8,
            channels: ['fts5'],
            ratingScope: 'general',
          },
        ],
      });

      expect(allAgesThreeWay.hits.some((h) => h.chunkKey === 'legacy_pure_adult_inline')).toBe(
        false,
      );
      expect(allAgesThreeWay.hits.some((h) => h.id === 'ext_only_author')).toBe(false);
      const allAgesText = allAgesThreeWay.hits.map((h) => h.text).join('\n');
      expect(allAgesText).toContain('星图罗盘指向北塔');
      expect(allAgesText).toContain('公开额外线索');
      expect(allAgesText).not.toContain('LEGACY_INLINE_ADULT_LEAK');
      expect(allAgesText).not.toContain('LEGACY_INLINE_AUTHOR_LEAK');
      expect(allAgesText).not.toContain('LEGACY_PURE_ADULT_BLOCK');
      expect(allAgesText).not.toContain('EXT_INLINE_ADULT_LEAK');
      expect(allAgesText).not.toContain('EXT_INLINE_AUTHOR_LEAK');
      expect(allAgesText).not.toContain('ADULT_ROW_KEEP');

      // 2. previewZeroLlmRecallOp under all_ages (with DB)
      const recallAllAges = await previewZeroLlmRecallOp(
        {
          projectPath: projectDir,
          projectId,
          query: '星图罗盘',
          chapterOrder: ['ch_001', 'ch_002', 'ch_003'],
          chapterTimeHorizon: 2,
          recentWindowChapters: 0,
          extraCandidates: [
            {
              id: 'extra_1',
              text: '设定提示。<!-- adult_only -->PREVIEW_EXTRA_ADULT<!-- /adult_only --><author_only>PREVIEW_EXTRA_AUTHOR</author_only>',
              score: 0.8,
              ratingScope: 'general',
            },
          ],
        },
        makeSecurityScope('all_ages'),
      );
      const allAgesRecallSerialized = JSON.stringify(recallAllAges);
      expect(allAgesRecallSerialized).toContain('星图罗盘指向北塔');
      expect(allAgesRecallSerialized).not.toContain('LEGACY_INLINE_ADULT_LEAK');
      expect(allAgesRecallSerialized).not.toContain('LEGACY_INLINE_AUTHOR_LEAK');
      expect(allAgesRecallSerialized).not.toContain('LEGACY_PURE_ADULT_BLOCK');
      expect(allAgesRecallSerialized).not.toContain('PREVIEW_EXTRA_ADULT');
      expect(allAgesRecallSerialized).not.toContain('PREVIEW_EXTRA_AUTHOR');

      // 3. previewZeroLlmRecallOp under adult_only (allowAdult === true): keeps adult text, still strips author_only!
      const recallAdult = await previewZeroLlmRecallOp(
        {
          projectPath: projectDir,
          projectId,
          query: '星图罗盘',
          chapterOrder: ['ch_001', 'ch_002', 'ch_003'],
          chapterTimeHorizon: 2,
          recentWindowChapters: 0,
        },
        makeSecurityScope('adult_only'),
      );
      const adultRecallSerialized = JSON.stringify(recallAdult);
      expect(adultRecallSerialized).toContain('ADULT_ROW_KEEP');
      expect(adultRecallSerialized).not.toContain('ADULT_ROW_AUTHOR_SECRET');
      expect(adultRecallSerialized).not.toContain('LEGACY_INLINE_AUTHOR_LEAK');

      // 4. Fallback path (no project.sqlite): extraCandidates are still sanitized in previewZeroLlmRecallOp
      const emptyProjDir = mkdtempSync(path.join(os.tmpdir(), 'closure-r31-nodb-'));
      createdDirs.push(emptyProjDir);
      const recallNoDb = await previewZeroLlmRecallOp(
        {
          projectPath: emptyProjDir,
          query: '北塔',
          chapterOrder: ['ch_001'],
          chapterTimeHorizon: 0,
          extraCandidates: [
            {
              id: 'nodb_mixed',
              text: '无库公开内容。[adult_only]NODB_ADULT_SECRET[/adult_only][author_only]NODB_AUTHOR_SECRET[/author_only]',
              score: 0.9,
              ratingScope: 'general',
            },
            {
              id: 'nodb_pure_adult',
              text: '<!-- adult_only -->NODB_PURE_ADULT<!-- /adult_only -->',
              score: 0.8,
              ratingScope: 'general',
            },
          ],
        },
        makeSecurityScope('dual_track_public'),
      );
      expect(recallNoDb.retrievalHits.map((h) => h.id)).toEqual(['nodb_mixed']);
      expect(recallNoDb.retrievalHits[0]?.snippet).toContain('无库公开内容');
      expect(JSON.stringify(recallNoDb)).not.toContain('NODB_ADULT_SECRET');
      expect(JSON.stringify(recallNoDb)).not.toContain('NODB_AUTHOR_SECRET');
      expect(JSON.stringify(recallNoDb)).not.toContain('NODB_PURE_ADULT');
    });
  },
);
