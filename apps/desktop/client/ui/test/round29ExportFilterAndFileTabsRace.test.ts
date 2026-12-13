// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import {
  buildDocxPackage,
  buildMarkdownManuscript,
  buildPdfHtmlManuscript,
  buildPlainTextManuscript,
  FRONTMATTER_BLOCK_RE,
  hasRestrictedFrontmatterDocument,
  inspectChapterFrontmatterRestrictions,
  markdownToSafeXhtml,
  prepareChapterBodyForExport,
  sanitizeManuscriptBodyForExport,
  type ChapterManuscript,
} from '../src/shared/export/exportBuilder';
import {
  buildChapterHintMap,
  inspectSnapshotChapter,
  shouldExcludeSnapshotChapter,
} from '../src/shared/export/exportTrackFilter';
import {
  MANUSCRIPT_EXPORT_LIMITS,
  createDefaultWritingRulesConfig,
  manuscriptExportSnapshotSchema,
} from '@closure/shared-contracts';
import { buildEpub3FallbackPackage, ExportDialog } from '../src/shared/components/ExportDialog';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import {
  clearCachedWritingRules,
  setCachedWritingRules,
} from '../src/features/writing-rules/writingRulesApi';
import { translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { createFileTabsSlice, type FileTabsSlice } from '../src/shared/store/fileTabsSlice';
import { runProjectResets } from '../src/shared/store/resetRegistry';
import { persistProjectSession } from '../src/shared/store/workspaceSession';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Round 29 Micro P1-3 (UI) — whole-chapter author_only & adult frontmatter filtering', () => {
  it('detects visibility: author_only and author_only: true (with BOM, leading blank lines, trailing delimiter whitespace) and excludes in BOTH public_only and full_archive', () => {
    const publicChapter: ChapterManuscript = {
      id: 'ch-pub',
      title: '第1章 公开正章',
      body: '\uFEFF\n\n---  \r\norder: 0\r\ndistribution_mode: public_platform\r\n--- \t \r\n# 第1章 公开正章\r\n\r\n公开正文内容。',
    };
    const authorVisChapter: ChapterManuscript = {
      id: 'ch-author-vis',
      title: '作者私密笔记一',
      body: '\uFEFF\n\n--- \t\norder: 1\nvisibility: author_only\ndistribution_mode: public_platform\n---  \n# 作者私密笔记一\n\n绝密作者设定草稿-VIS1。',
    };
    const authorBoolChapter: ChapterManuscript = {
      id: 'ch-author-bool',
      title: '作者私密笔记二',
      body: '---\r\norder: 2\r\nauthor_only: true\r\n---   \r\n绝密作者大纲草稿-BOOL2。',
    };
    const authorCamelChapter: ChapterManuscript = {
      id: 'ch-author-camel',
      title: '作者私密笔记三',
      body: '---\norder: 3\nauthorOnly: true\n---\n绝密作者复盘-CAMEL3。',
    };

    const emptyHints = new Map();
    const overridePublic = {
      'ch-author-vis': { decision: 'public' as const },
      'ch-author-bool': { decision: 'public' as const },
    };

    for (const ch of [authorVisChapter, authorBoolChapter, authorCamelChapter]) {
      const inspected = inspectSnapshotChapter(
        { id: ch.id!, title: ch.title, body: ch.body },
        emptyHints,
        overridePublic,
      );
      expect(inspected.isAuthorOnly).toBe(true);
      expect(inspected.isInternalUnlocked).toBe(true);
      expect(shouldExcludeSnapshotChapter(inspected, 'public_only')).toBe(true);
      expect(shouldExcludeSnapshotChapter(inspected, 'full_archive')).toBe(true);

      // prepareChapterBodyForExport / sanitizeManuscriptBodyForExport / markdownToSafeXhtml MUST inspect frontmatter BEFORE stripping it
      expect(prepareChapterBodyForExport(ch.body, ch.title, 'public_only')).toBe('');
      expect(prepareChapterBodyForExport(ch.body, ch.title, 'full_archive')).toBe('');
      expect(sanitizeManuscriptBodyForExport(ch.body, 'public_only')).toBe('');
      expect(sanitizeManuscriptBodyForExport(ch.body, 'full_archive')).toBe('');
      expect(markdownToSafeXhtml(ch.body, '', { exportScope: 'public_only' })).toBe('');
      expect(markdownToSafeXhtml(ch.body, '', { exportScope: 'full_archive' })).toBe('');
    }

    const allChapters = [publicChapter, authorVisChapter, authorBoolChapter, authorCamelChapter];
    for (const scope of ['public_only', 'full_archive'] as const) {
      const md = buildMarkdownManuscript(allChapters, { exportScope: scope });
      const txt = buildPlainTextManuscript(allChapters, { exportScope: scope });
      const pdf = buildPdfHtmlManuscript({
        title: '测试书',
        chapters: allChapters,
        exportScope: scope,
      });
      const docx = new TextDecoder().decode(buildDocxPackage(allChapters, { exportScope: scope }));

      for (const output of [md, txt, pdf, docx]) {
        expect(output).toContain('公开正文内容。');
        expect(output).not.toContain('绝密作者设定草稿-VIS1');
        expect(output).not.toContain('绝密作者大纲草稿-BOOL2');
        expect(output).not.toContain('绝密作者复盘-CAMEL3');
        expect(output).not.toContain('作者私密笔记一');
        expect(output).not.toContain('作者私密笔记二');
        expect(output).not.toContain('作者私密笔记三');
      }
    }

    // buildChapterHintMap propagates record-level visibility: author_only / author_only: true
    const hints = buildChapterHintMap(
      [{ id: 'ch-meta-author', title: '元数据私密章', visibility: 'author_only' }],
      undefined,
      {},
    );
    expect(hints.get('ch-meta-author')?.isAuthorOnly).toBe(true);
    expect(hints.get('ch-meta-author')?.isInternalUnlocked).toBe(true);
    const inspectedFromHint = inspectSnapshotChapter(
      { id: 'ch-meta-author', title: '元数据私密章', body: '无 frontmatter 正文' },
      hints,
      {},
    );
    expect(inspectedFromHint.isAuthorOnly).toBe(true);
    expect(shouldExcludeSnapshotChapter(inspectedFromHint, 'full_archive')).toBe(true);
  });

  it('detects all adult frontmatter variants (explicit_adult, r18, content_rating string/object, track: adult_only, tags: [R18]/adult_only, BOM/leading blank lines) when absent from trackMap', () => {
    const adultVariants: Array<{ id: string; frontmatter: string; secret: string }> = [
      { id: 'ch-ea', frontmatter: 'explicit_adult: true', secret: 'SECRET-EA' },
      { id: 'ch-ea-camel', frontmatter: 'explicitAdult: true', secret: 'SECRET-EAC' },
      { id: 'ch-r18', frontmatter: 'r18: true', secret: 'SECRET-R18' },
      { id: 'ch-cr-r18', frontmatter: 'content_rating: r18', secret: 'SECRET-CR-R18' },
      { id: 'ch-cr-adult', frontmatter: 'content_rating: adult_only', secret: 'SECRET-CR-ADULT' },
      {
        id: 'ch-cr-obj',
        frontmatter: 'content_rating: { r18: true, sex: S3 }',
        secret: 'SECRET-CR-OBJ',
      },
      { id: 'ch-track', frontmatter: 'track: adult_only', secret: 'SECRET-TRACK' },
      { id: 'ch-tags-r18', frontmatter: 'tags: [drama, R18]', secret: 'SECRET-TAGS-R18' },
      {
        id: 'ch-tags-adult',
        frontmatter: 'tags:\n  - urban\n  - adult_only',
        secret: 'SECRET-TAGS-ADULT',
      },
      { id: 'ch-malformed', frontmatter: 'title: [broken\nr18: true', secret: 'SECRET-MALFORMED' },
    ];

    const emptyHints = new Map();
    const publicChapter: ChapterManuscript = {
      id: 'ch-clean',
      title: '公开主线章',
      body: '---\norder: 0\n---\n\n安全公开正文。',
    };

    const chapters: ChapterManuscript[] = [publicChapter];

    for (const v of adultVariants) {
      const body = `\uFEFF\n---\t \r\norder: 9\r\n${v.frontmatter}\r\n---  \r\n# ${v.id}\r\n\r\n${v.secret}`;
      expect(FRONTMATTER_BLOCK_RE.test(body)).toBe(true);
      expect(
        hasRestrictedFrontmatterDocument(body, { stripAuthorOnly: true, stripAdultOnly: true }),
      ).toBe(true);
      expect(
        hasRestrictedFrontmatterDocument(body, { stripAuthorOnly: true, stripAdultOnly: false }),
      ).toBe(false);

      const inspected = inspectSnapshotChapter({ id: v.id, title: v.id, body }, emptyHints, {});
      expect(inspected.isAuthorOnly).toBe(false);
      expect(inspected.isInternalUnlocked).toBe(true);
      expect(shouldExcludeSnapshotChapter(inspected, 'public_only')).toBe(true);
      expect(shouldExcludeSnapshotChapter(inspected, 'full_archive')).toBe(false);

      // public_only suppresses whole chapter body BEFORE stripping frontmatter
      expect(prepareChapterBodyForExport(body, v.id, 'public_only')).toBe('');
      expect(sanitizeManuscriptBodyForExport(body, 'public_only')).toBe('');
      expect(markdownToSafeXhtml(body, '', { exportScope: 'public_only' })).toBe('');

      // full_archive retains adult prose while cleanly stripping frontmatter
      expect(prepareChapterBodyForExport(body, v.id, 'full_archive')).toBe(v.secret);

      chapters.push({ id: v.id, title: v.id, body });
    }

    const mdPublic = buildMarkdownManuscript(chapters, { exportScope: 'public_only' });
    const txtPublic = buildPlainTextManuscript(chapters, { exportScope: 'public_only' });
    const pdfPublic = buildPdfHtmlManuscript({
      title: '测试书',
      chapters,
      exportScope: 'public_only',
    });
    const docxPublic = new TextDecoder().decode(
      buildDocxPackage(chapters, { exportScope: 'public_only' }),
    );

    for (const out of [mdPublic, txtPublic, pdfPublic, docxPublic]) {
      expect(out).toContain('安全公开正文。');
      for (const v of adultVariants) {
        expect(out).not.toContain(v.secret);
      }
    }

    const mdArchive = buildMarkdownManuscript(chapters, { exportScope: 'full_archive' });
    expect(mdArchive).toContain('安全公开正文。');
    for (const v of adultVariants) {
      expect(mdArchive).toContain(v.secret);
    }
  });

  it('P1-2 (UI): empty frontmatter block (---\\n---\\n正文\\n---\\n后文) never swallows prose before a later horizontal rule', () => {
    const lfDoc = '---\n---\n第一段正文。\n---\n第二段后文。';
    const crlfBomDoc = '\uFEFF\r\n---  \r\n--- \t\r\n第一段正文。\r\n---\r\n第二段后文。';

    for (const doc of [lfDoc, crlfBomDoc]) {
      expect(FRONTMATTER_BLOCK_RE.test(doc)).toBe(true);
      const info = inspectChapterFrontmatterRestrictions(doc);
      expect(info.hasFrontmatter).toBe(true);
      expect(info.yamlBlock).toBe('');
      expect(info.isAuthorOnly).toBe(false);
      expect(info.isAdultRestricted).toBe(false);

      const prepared = prepareChapterBodyForExport(doc, '第1章', 'public_only');
      expect(prepared).toContain('第一段正文。');
      expect(prepared).toContain('第二段后文。');

      const ch: ChapterManuscript = { id: 'ch-empty-fm', title: '第1章 空头测试', body: doc };
      const md = buildMarkdownManuscript([ch], { exportScope: 'public_only' });
      const txt = buildPlainTextManuscript([ch], { exportScope: 'public_only' });
      const pdf = buildPdfHtmlManuscript({
        title: '空头书',
        chapters: [ch],
        exportScope: 'public_only',
      });
      const docx = new TextDecoder().decode(buildDocxPackage([ch], { exportScope: 'public_only' }));
      const epub = new TextDecoder().decode(
        buildEpub3FallbackPackage({ title: '空头书', chapters: [ch], exportScope: 'public_only' }),
      );
      for (const out of [md, txt, pdf, docx, epub]) {
        expect(out).toContain('第一段正文。');
        expect(out).toContain('第二段后文。');
      }
    }
  });

  it('P1-4 (UI): snake_case & camelCase alias pairs never shadow restricted adult values', () => {
    const shadowedCases: Array<{ id: string; fm: string }> = [
      { id: 's1', fm: 'rating_scope: general\nratingScope: adult_only' },
      { id: 's2', fm: 'ratingScope: general\nrating_scope: adult_only' },
      { id: 's3', fm: 'content_rating: general\ncontentRating: r18' },
      { id: 's4', fm: 'content_rating: general\ncontentRating:\n  r18: true' },
      { id: 's5', fm: 'distribution_mode: public_platform\ndistributionMode: internal_unlocked' },
      {
        id: 's6',
        fm: 'canon_memory_policy: full_canon_merge\ncanonMemoryPolicy: isolated_if_branch',
      },
      { id: 's7', fm: 'track: public\nratingTrack: adult_only' },
      { id: 's8', fm: 'rating_track: general\ntrack: dual_track_adult' },
    ];

    const emptyHints = new Map();
    for (const c of shadowedCases) {
      const body = `---\n${c.fm}\n---\n\nSHADOWED-SECRET-${c.id}`;
      const info = inspectChapterFrontmatterRestrictions(body);
      expect(info.isAdultRestricted).toBe(true);
      expect(info.explicitPublic).toBe(false);
      expect(
        inspectSnapshotChapter({ id: c.id, title: c.id, body }, emptyHints, {}).isInternalUnlocked,
      ).toBe(true);
      expect(prepareChapterBodyForExport(body, c.id, 'public_only')).toBe('');
      expect(prepareChapterBodyForExport(body, c.id, 'full_archive')).toBe(
        `SHADOWED-SECRET-${c.id}`,
      );
    }
  });

  it('P1-3 (UI): buildEpub3FallbackPackage & ExportDialog exclude frontmatter/project.yaml author_only chapters in full_archive and refuse all-author_only export', async () => {
    const publicCh: ChapterManuscript = {
      id: 'ch-1',
      title: '第一章 公开章',
      body: '---\norder: 0\n---\n\n第一章公开内容。',
    };
    const adultCh: ChapterManuscript = {
      id: 'ch-2',
      title: '第二章 成人章',
      body: '---\norder: 1\nr18: true\n---\n\n合法成人归档内容。',
    };
    const authorFmCh: ChapterManuscript = {
      id: 'ch-3',
      title: '作者私密笔记-FM',
      body: '---\norder: 2\nvisibility: author_only\n---\n\n作者私密FM正文。',
    };

    // 1. buildEpub3FallbackPackage filters author_only in BOTH scopes and adult in public_only
    const epubPublic = new TextDecoder().decode(
      buildEpub3FallbackPackage({
        title: '测试书',
        chapters: [publicCh, adultCh, authorFmCh],
        exportScope: 'public_only',
      }),
    );
    expect(epubPublic).toContain('第一章公开内容。');
    expect(epubPublic).not.toContain('合法成人归档内容。');
    expect(epubPublic).not.toContain('第二章 成人章');
    expect(epubPublic).not.toContain('作者私密笔记-FM');
    expect(epubPublic).not.toContain('作者私密FM正文。');

    const epubArchive = new TextDecoder().decode(
      buildEpub3FallbackPackage({
        title: '测试书',
        chapters: [publicCh, adultCh, authorFmCh],
        exportScope: 'full_archive',
      }),
    );
    expect(epubArchive).toContain('第一章公开内容。');
    expect(epubArchive).toContain('合法成人归档内容。');
    expect(epubArchive).not.toContain('作者私密笔记-FM');
    expect(epubArchive).not.toContain('作者私密FM正文。');

    // 2. Real ExportDialog in adult_native_r18 (full_archive): excludes both frontmatter author_only AND project.yaml-only author_only
    const projectPath = 'C:/fixture/r29-export-dialog';
    const registryId = '00429';
    const makeSnap = (chDefs: Array<{ id: string; title: string; body: string }>) => {
      const work = { namespace: 'project' as const, registryId, workId: 'work-r29' };
      const docHash = 'a'.repeat(64);
      const chapters = chDefs.map((c, idx) => {
        const hash = String(idx + 1).repeat(64);
        const rel = `chapters/${c.id}.md`;
        const abs = `${projectPath}/${rel}`;
        const bytes = new TextEncoder().encode(c.body).length;
        return {
          id: c.id,
          title: c.title,
          sortOrder: idx,
          body: c.body,
          sections: [
            {
              id: `${c.id}-sec`,
              sortOrder: 0,
              contentFile: rel,
              content: c.body,
              proof: {
                relativePath: rel,
                absolutePath: abs,
                realPath: abs,
                byteLength: bytes,
                sha256: hash,
                sourceRef: {
                  work,
                  domain: 'chapter-file' as const,
                  sourceId: c.id,
                  clock: 'chapter-file-sha' as const,
                  revision: hash,
                  contentHash: hash,
                  locator: { kind: 'chapter-file' as const, key: rel },
                },
              },
            },
          ],
        };
      });
      return manuscriptExportSnapshotSchema.parse({
        kind: 'manuscript-export-snapshot',
        version: 1,
        captureId: '00000000-0000-4000-8000-000000000429',
        capturedAtMs: 100,
        verifiedAtMs: 101,
        projectPath,
        realProjectPath: projectPath,
        work,
        project: { name: '全书归档测试', type: 'novel', version: 1 },
        document: {
          relativePath: 'project.yaml',
          absolutePath: `${projectPath}/project.yaml`,
          realPath: `${projectPath}/project.yaml`,
          byteLength: 100,
          sha256: docHash,
          sourceRef: {
            work,
            domain: 'project-document',
            sourceId: 'project.yaml',
            clock: 'project-document-version',
            revision: '1',
            contentHash: docHash,
            locator: { kind: 'project-document', key: 'project.yaml' },
          },
        },
        chapters,
        totalManuscriptBytes: chapters.reduce((s, c) => s + c.sections[0]!.proof.byteLength, 0),
        limits: MANUSCRIPT_EXPORT_LIMITS,
        snapshotSha256: 'f'.repeat(64),
      });
    };

    const authorMetaOnlyCh = {
      id: 'ch-4',
      title: '元数据私密章',
      body: '仅在project.yaml标author_only的正文。',
    };
    const snapMixed = makeSnap([
      { id: 'ch-1', title: publicCh.title, body: publicCh.body },
      { id: 'ch-2', title: adultCh.title, body: adultCh.body },
      { id: 'ch-3', title: authorFmCh.title, body: authorFmCh.body },
      authorMetaOnlyCh,
    ]);

    const downloadedBlobs: Blob[] = [];
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    document.documentElement.dataset.motion = 'reduced';
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      downloadedBlobs.push(blob as Blob);
      return 'blob:r29-test';
    });
    URL.revokeObjectURL = vi.fn();

    const captureMock = vi.fn(async () => snapMixed);
    const verifyMock = vi.fn(async () => undefined);
    const preflightMock = vi.fn(async () => ({
      checkedAtMs: Date.now(),
      readyToExport: true,
      hasCover: false,
      volumeCoverCoverage: { covered: 0, total: 0 },
      chapterIllustrationCount: 0,
      sceneIllustrationCount: 0,
      characterGalleryCount: 0,
      atlasInsertCount: 0,
      redactedHiddenCount: 0,
      estimatedMediaBytes: 0,
      issues: [],
    }));
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      fs: {
        captureManuscriptExportSnapshot: captureMock,
        assertManuscriptExportSnapshotCurrent: verifyMock,
        writeFile: vi.fn(async () => true),
      },
      project: {
        syncChaptersMeta: vi.fn(async () => ({ ok: true })),
        saveProjectMeta: vi.fn(async () => ({ ok: true })),
      },
      setting: {
        loadWritingRules: vi.fn(async () =>
          createDefaultWritingRulesConfig({ bookDistributionProfile: 'adult_native_r18' }),
        ),
      },
      visualStudio: {
        exportVisualPreflight: preflightMock,
      },
    };
    setCachedWritingRules(
      projectPath,
      createDefaultWritingRulesConfig({ bookDistributionProfile: 'adult_native_r18' }),
    );

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: registryId,
        name: '全书归档测试',
        path: projectPath,
        type: 'novel',
      } as never,
    } as never);
    useAppStore.setState({
      openFiles: [],
      chaptersMetaPending: false,
      projectDocumentHydrated: true,
      creativeFields: {
        outline: {
          phases: [
            { id: 'vol-pub', title: '第一卷', chapterIds: ['ch-1', 'ch-2'] },
            { id: 'vol-author', title: '作者私密卷', chapterIds: ['ch-4'] },
          ],
        },
      },
      visualAssets: [],
      visualProposals: [],
      novelChapters: [
        {
          id: 'ch-1',
          title: publicCh.title,
          sortOrder: 0,
          status: 'final',
          sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch-1.md' }],
        },
        {
          id: 'ch-2',
          title: adultCh.title,
          sortOrder: 1,
          status: 'final',
          sections: [{ id: 's2', sortOrder: 0, contentFile: 'chapters/ch-2.md' }],
        },
        {
          id: 'ch-3',
          title: authorFmCh.title,
          sortOrder: 2,
          status: 'final',
          sections: [{ id: 's3', sortOrder: 0, contentFile: 'chapters/ch-3.md' }],
        },
        {
          id: 'ch-4',
          title: authorMetaOnlyCh.title,
          sortOrder: 3,
          status: 'final',
          visibility: 'author_only',
          sections: [{ id: 's4', sortOrder: 0, contentFile: 'chapters/ch-4.md' }],
        },
      ] as never,
    } as never);

    try {
      const onClose1 = vi.fn();
      render(
        createElement(
          ClosureFluentProvider,
          null,
          createElement(ExportDialog, { onClose: onClose1 }),
        ),
      );
      // Toggle visuals switch briefly to verify previewSelectedChapters omits author_only chapter (and its volume) in full_archive
      fireEvent.click(screen.getByTestId('export-include-visuals-switch'));
      await waitFor(() => expect(preflightMock).toHaveBeenCalled());
      const preflightPayload = preflightMock.mock.calls.at(-1)?.[0] as {
        bindings?: { volumes?: Array<{ volumeId: string; chapterIds?: string[] }> };
      };
      const allBoundChapterIds = (preflightPayload?.bindings?.volumes ?? []).flatMap(
        (v) => v.chapterIds ?? [],
      );
      expect(allBoundChapterIds).toContain('ch-1');
      expect(allBoundChapterIds).toContain('ch-2');
      expect(allBoundChapterIds).not.toContain('ch-4');
      // Turn visuals off to test pure-text MD download flow
      fireEvent.click(screen.getByTestId('export-include-visuals-switch'));

      fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));
      await waitFor(() => expect(onClose1).toHaveBeenCalledTimes(1));

      expect(downloadedBlobs).toHaveLength(1);
      const blob = downloadedBlobs[0]!;
      const exportedMd =
        typeof blob.text === 'function'
          ? await blob.text()
          : await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result ?? ''));
              reader.onerror = () => reject(reader.error);
              reader.readAsText(blob);
            });
      expect(exportedMd).toContain('第一章公开内容。');
      expect(exportedMd).toContain('合法成人归档内容。');
      expect(exportedMd).not.toContain('作者私密FM正文。');
      expect(exportedMd).not.toContain('作者私密笔记-FM');
      expect(exportedMd).not.toContain('仅在project.yaml标author_only的正文。');
      expect(exportedMd).not.toContain('元数据私密章');

      cleanup();

      // 3. When ALL chapters are author_only in full_archive, ExportDialog shows export.empty and does NOT download
      document.documentElement.dataset.motion = 'reduced';
      captureMock.mockResolvedValueOnce(
        makeSnap([{ id: 'ch-3', title: authorFmCh.title, body: authorFmCh.body }]),
      );
      const onClose2 = vi.fn();
      render(
        createElement(
          ClosureFluentProvider,
          null,
          createElement(ExportDialog, { onClose: onClose2 }),
        ),
      );
      fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));
      await waitFor(() =>
        expect(screen.getByRole('alert')).toHaveTextContent(translate('zh-CN', 'export.empty')),
      );
      expect(onClose2).not.toHaveBeenCalled();
      expect(downloadedBlobs).toHaveLength(1);
    } finally {
      cleanup();
      anchorClick.mockRestore();
      delete document.documentElement.dataset.motion;
      clearCachedWritingRules(projectPath);
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });
});

type TabsRaceStore = FileTabsSlice & {
  currentProject: { name: string; path: string; type: 'novel' } | null;
  mainView: 'files' | 'page';
};

function createRaceStore(initialPath: string) {
  return create<TabsRaceStore>()((...a) => ({
    currentProject: { name: 'Proj', path: initialPath, type: 'novel' },
    mainView: 'page',
    ...createFileTabsSlice(...(a as unknown as Parameters<typeof createFileTabsSlice>)),
  }));
}

describe('Round 29 Micro P2-4 — fileTabsSlice restoreProjectTabs & reloadFile race guards', () => {
  beforeEach(() => {
    localStorage.clear();
    (globalThis.window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      fs: {
        writeFile: vi.fn(async () => true),
        readFile: vi.fn(async (p: string) => `disk:${p}`),
        docxToHtml: vi.fn(async (p: string) => `<p>${p}</p>`),
      },
    };
  });

  it('restoreProjectTabs drops stale A->B->A restore via projectEpoch and never clobbers tabs opened after returning to A', async () => {
    const store = createRaceStore('/projA');
    persistProjectSession('/projA', {
      version: 1,
      activeFilePath: '/projA/old.md',
      pinnedPaths: ['/projA/old.md'],
      openFiles: [{ path: '/projA/old.md', name: 'old.md', kind: 'text' }],
    });

    const staleRead = deferred<string>();
    (
      window as unknown as { closureDesktop: { fs: { readFile: ReturnType<typeof vi.fn> } } }
    ).closureDesktop.fs.readFile = vi.fn(() => staleRead.promise);

    const restoringA1 = store.getState().restoreProjectTabs('/projA');

    // Switch A -> B (resets slice + increments projectEpoch)
    store.setState({ currentProject: { name: 'ProjB', path: '/projB', type: 'novel' } });
    runProjectResets();

    // Switch B -> A (resets slice + increments projectEpoch again) and open fresh tab
    store.setState({ currentProject: { name: 'ProjA', path: '/projA', type: 'novel' } });
    runProjectResets();
    store.getState().openFile('/projA/fresh.md', 'fresh.md', 'fresh body');

    // Stale read from A-1 resolves now
    staleRead.resolve('stale A1 body');
    await restoringA1;

    const s = store.getState();
    expect(s.openFiles.map((f) => f.path)).toEqual(['/projA/fresh.md']);
    expect(s.openFiles[0]?.content).toBe('fresh body');
    expect(s.activeFilePath).toBe('/projA/fresh.md');
  });

  it('restoreProjectTabs supersedes older concurrent restore via restoreTabsReqSeq', async () => {
    const store = createRaceStore('/projA');
    persistProjectSession('/projA', {
      version: 1,
      activeFilePath: '/projA/ch1.md',
      pinnedPaths: [],
      openFiles: [{ path: '/projA/ch1.md', name: 'ch1.md', kind: 'text' }],
    });

    const firstRead = deferred<string>();
    const secondRead = deferred<string>();
    (
      window as unknown as { closureDesktop: { fs: { readFile: ReturnType<typeof vi.fn> } } }
    ).closureDesktop.fs.readFile = vi
      .fn()
      .mockImplementationOnce(() => firstRead.promise)
      .mockImplementationOnce(() => secondRead.promise);

    const p1 = store.getState().restoreProjectTabs('/projA');
    const p2 = store.getState().restoreProjectTabs('/projA');

    secondRead.resolve('newer-v2');
    await p2;
    expect(store.getState().openFiles[0]?.content).toBe('newer-v2');

    firstRead.resolve('stale-v1');
    await p1;
    expect(store.getState().openFiles).toHaveLength(1);
    expect(store.getState().openFiles[0]?.content).toBe('newer-v2');
  });

  it('restoreProjectTabs merges and preserves tabs manually opened during restore without overriding user activeFilePath or live edits', async () => {
    const store = createRaceStore('C:/ProjA');
    persistProjectSession('C:/ProjA', {
      version: 1,
      activeFilePath: 'C:/ProjA/b.md',
      pinnedPaths: ['C:/ProjA/b.md'],
      openFiles: [
        { path: 'C:/ProjA/a.md', name: 'a.md', kind: 'text' },
        { path: 'C:/ProjA/b.md', name: 'b.md', kind: 'text' },
      ],
    });

    const readB = deferred<string>();
    (
      window as unknown as { closureDesktop: { fs: { readFile: ReturnType<typeof vi.fn> } } }
    ).closureDesktop.fs.readFile = vi.fn(() => readB.promise);

    // Also verifies Windows slash/case-insensitive project path matching via sameProjectPath
    const restoring = store.getState().restoreProjectTabs('c:\\proja\\');

    // User manually opens a brand-new tab & edits an overlapping path while restore is in flight
    store.getState().openFile('C:/ProjA/b.md', 'b.md', 'live-b-initial');
    store.getState().updateFileContent('C:/ProjA/b.md', 'live-b-user-edit');
    store.getState().openFile('C:/ProjA/manual.md', 'manual.md', 'manual-body');
    store.getState().togglePinTab('C:/ProjA/manual.md');

    readB.resolve('disk-b-stale');
    await restoring;

    const s = store.getState();
    expect(s.openFiles.map((f) => f.path)).toEqual([
      'C:/ProjA/a.md',
      'C:/ProjA/b.md',
      'C:/ProjA/manual.md',
    ]);
    expect(s.openFiles.find((f) => f.path === 'C:/ProjA/b.md')?.content).toBe('live-b-user-edit');
    expect(s.openFiles.find((f) => f.path === 'C:/ProjA/manual.md')?.content).toBe('manual-body');
    expect(s.activeFilePath).toBe('C:/ProjA/manual.md');
    expect(s.pinnedPaths.has('C:/ProjA/manual.md')).toBe(true);
    expect(s.pinnedPaths.has('C:/ProjA/b.md')).toBe(true);
  });

  it('reloadFile ignores stale out-of-order reloads, closed/reopened tab.id mismatch, and A->B->A projectEpoch change, while resetting diskAbsent on valid reload', async () => {
    const store = createRaceStore('/projA');
    store.getState().openFile('/projA/a.md', 'a.md', '', { diskAbsent: true });

    // 1. Out-of-order concurrent reloads: seq 2 finishes first, stale seq 1 arrives later and is ignored
    const r1 = deferred<string>();
    const r2 = deferred<string>();
    const readFile = vi
      .fn()
      .mockImplementationOnce(() => r1.promise)
      .mockImplementationOnce(() => r2.promise);
    (
      window as unknown as { closureDesktop: { fs: { readFile: ReturnType<typeof vi.fn> } } }
    ).closureDesktop.fs.readFile = readFile;

    const p1 = store.getState().reloadFile('/projA/a.md');
    const p2 = store.getState().reloadFile('/projA/a.md');

    r2.resolve('fresh-disk-v2');
    await p2;
    expect(store.getState().openFiles[0]).toMatchObject({
      content: 'fresh-disk-v2',
      savedContent: 'fresh-disk-v2',
      diskAbsent: false,
    });

    r1.resolve('stale-disk-v1');
    await p1;
    expect(store.getState().openFiles[0]?.content).toBe('fresh-disk-v2');

    // 2. Close & reopen same path creates new tab.id -> in-flight reload for old tab.id is ignored
    const r3 = deferred<string>();
    readFile.mockImplementationOnce(() => r3.promise);
    const p3 = store.getState().reloadFile('/projA/a.md');
    store.getState().closeFile('/projA/a.md');
    store.getState().openFile('/projA/a.md', 'a.md', 'reopened-content');
    r3.resolve('old-tab-disk');
    await p3;
    expect(store.getState().openFiles[0]?.content).toBe('reopened-content');

    // 3. A -> B -> A project switch increments projectEpoch -> stale reload is ignored even if tab reopened
    const r4 = deferred<string>();
    readFile.mockImplementationOnce(() => r4.promise);
    const p4 = store.getState().reloadFile('/projA/a.md');
    store.setState({ currentProject: { name: 'ProjB', path: '/projB', type: 'novel' } });
    runProjectResets();
    store.setState({ currentProject: { name: 'ProjA', path: '/projA', type: 'novel' } });
    runProjectResets();
    store.getState().openFile('/projA/a.md', 'a.md', 'after-return-A');
    r4.resolve('stale-before-switch');
    await p4;
    expect(store.getState().openFiles[0]?.content).toBe('after-return-A');
  });
});
