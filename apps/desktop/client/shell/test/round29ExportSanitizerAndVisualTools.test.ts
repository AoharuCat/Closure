/**
 * Round 29 (Convergence #25) Shell Export Sanitizer, Restricted JSON Record Parity &
 * Optional Local Visual Tools Concurrency/Cancel Regression Tests:
 * - Micro P1-3: `manuscriptExportSanitizer.ts` whole-doc frontmatter order + `author_only` & adult variants
 * - Micro P2-2: `restrictedBlockSanitizer.ts` `isRestrictedJsonRecord` full parity with `hasRestrictedFrontmatterDocument`
 * - Micro P2-3: `optionalLocalVisualTools.ts` re-entrant download isolation & `cancelDownload` state preservation
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  filterAndSanitizeExportChapters,
  sanitizeArchiveManuscriptText,
  sanitizePublicManuscriptText,
  stripFrontmatter,
  stripMarkdownPreservingVisuals,
  type ExportChapterSanitizeInput,
} from '../main/fs/manuscriptExportSanitizer';
import {
  hasRestrictedFrontmatterDocument,
  hasRestrictedFrontmatterFileSync,
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
  stripRestrictedTextBlocks,
} from '../main/ipc/toolHandlers/restrictedBlockSanitizer';
import {
  OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG,
  OptionalLocalVisualToolManager,
  VisualPipelineError,
  type OptionalLocalToolDownloadProgress,
} from '../main/imageStudio/optionalLocalVisualTools';
import { rmBestEffort } from './rmBestEffort';

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Round 29 Micro P1-3: manuscriptExportSanitizer frontmatter order, author_only & adult variants', () => {
  it('suppresses whole-document restricted frontmatter BEFORE stripping frontmatter in sanitizePublicManuscriptText', () => {
    const cases: Array<[string, string]> = [
      ['visibility: author_only', '---\nvisibility: author_only\n---\n作者私密正文_LEAK'],
      ['author_only: true', '---\nauthor_only: true\n---\n作者私密正文_LEAK'],
      [
        'authorOnly: true + BOM + CRLF',
        '\uFEFF---\r\nauthorOnly: true\r\n---\r\n作者私密正文_LEAK',
      ],
      ['explicit_adult: true', '---\nexplicit_adult: true\n---\n成人正文_LEAK'],
      ['r18: true', '---\nr18: true\n---\n成人正文_LEAK'],
      ['content_rating: r18', '---\ncontent_rating: r18\n---\n成人正文_LEAK'],
      ['content_rating: adult_only', '---\ncontent_rating: adult_only\n---\n成人正文_LEAK'],
      [
        'content_rating object { r18: true }',
        '---\ncontent_rating:\n  r18: true\n---\n成人正文_LEAK',
      ],
      ['content_rating object { sex: S3 }', '---\ncontent_rating:\n  sex: S3\n---\n成人正文_LEAK'],
      ['track: adult_only', '---\ntrack: adult_only\n---\n成人正文_LEAK'],
      ['track: dual_track_adult', '---\ntrack: dual_track_adult\n---\n成人正文_LEAK'],
      ['tags: [R18]', '---\ntags:\n  - R18\n---\n成人正文_LEAK'],
      ['tags: [adult_only]', '---\ntags: [adult_only]\n---\n成人正文_LEAK'],
    ];

    for (const [label, md] of cases) {
      expect(sanitizePublicManuscriptText(md), label).toBe('');
      const stripped = stripMarkdownPreservingVisuals(md, { sanitizePublicText: true });
      expect(stripped.plainText, `stripMarkdownPreservingVisuals:${label}`).toBe('');
      expect(stripped.blocks, `stripMarkdownPreservingVisuals.blocks:${label}`).toHaveLength(0);
    }

    const benign =
      '---\norder: 1\nrating_scope: general\n---\n公开正文。\n<!-- ADULT_ONLY -->隐藏成人<!-- /ADULT_ONLY -->\n<!-- AUTHOR_ONLY -->作者笔记<!-- /AUTHOR_ONLY -->\n<!-- 普通注释 -->\n结尾段落。';
    const cleaned = sanitizePublicManuscriptText(benign);
    expect(cleaned).toContain('公开正文。');
    expect(cleaned).toContain('结尾段落。');
    expect(cleaned).not.toContain('隐藏成人');
    expect(cleaned).not.toContain('作者笔记');
    expect(cleaned).not.toContain('普通注释');
  });

  it('suppresses whole-document author_only frontmatter in sanitizeArchiveManuscriptText while preserving authorized adult chapters', () => {
    expect(sanitizeArchiveManuscriptText('---\nvisibility: author_only\n---\n作者密文')).toBe('');
    expect(sanitizeArchiveManuscriptText('---\nauthor_only: true\n---\n作者密文')).toBe('');
    expect(sanitizeArchiveManuscriptText('\uFEFF---\r\nauthorOnly: true\r\n---\r\n作者密文')).toBe(
      '',
    );

    const adultArchiveDoc = [
      '---',
      'distribution_mode: internal_unlocked',
      'r18: true',
      'tags: [R18]',
      '---',
      '授权成人正文。',
      '<!-- ADULT_ONLY -->',
      '保留成人段。',
      '<!-- /ADULT_ONLY -->',
      '<!-- AUTHOR_ONLY -->',
      '剔除作者私密段。',
      '<!-- /AUTHOR_ONLY -->',
    ].join('\n');
    const out = sanitizeArchiveManuscriptText(adultArchiveDoc);
    expect(out).toContain('授权成人正文。');
    expect(out).toContain('保留成人段。');
    expect(out).not.toContain('剔除作者私密段。');
    expect(out).not.toContain('distribution_mode');
  });

  it('filters author_only chapters in BOTH public_only & full_archive and excludes all unmapped adult variants in public_only', () => {
    const chapters: ExportChapterSanitizeInput[] = [
      { id: 'ch-pub', title: '第一章 公开', body: '---\norder: 1\n---\n公开正文。' },
      {
        id: 'ch-author-vis',
        title: '作者设定备忘',
        body: '---\nvisibility: author_only\n---\n不可见作者章',
      },
      { id: 'ch-author-flag', title: '作者草稿', body: '---\nauthor_only: true\n---\n不可见草稿' },
      { id: 'ch-author-prop', title: '作者属性标记', authorOnly: true, body: '属性标记作者章' },
      {
        id: 'ch-both-adult-author',
        title: '作者私密R18草稿',
        body: '---\ndistribution_mode: internal_unlocked\nvisibility: author_only\n---\n绝不导出的私密草稿',
      },
      {
        id: 'ch-explicit-adult',
        title: '成人章1',
        body: '---\nexplicit_adult: true\n---\n成人正文1',
      },
      { id: 'ch-r18-flag', title: '成人章2', body: '---\nr18: true\n---\n成人正文2' },
      { id: 'ch-cr-str', title: '成人章3', body: '---\ncontent_rating: r18\n---\n成人正文3' },
      {
        id: 'ch-cr-obj',
        title: '成人章4',
        body: '---\ncontent_rating:\n  r18: true\n---\n成人正文4',
      },
      { id: 'ch-track-adult', title: '成人章5', body: '---\ntrack: adult_only\n---\n成人正文5' },
      { id: 'ch-tags-r18', title: '成人章6', body: '---\ntags: [R18]\n---\n成人正文6' },
      {
        id: 'ch-tags-adult-only',
        title: '成人章7',
        body: '---\ntags: [adult_only]\n---\n成人正文7',
      },
    ];

    const publicResult = filterAndSanitizeExportChapters(chapters, {
      exportScope: 'public_only',
      bookDistributionProfile: 'dual_track_hybrid',
    });
    expect(publicResult.map((c) => c.id)).toEqual(['ch-pub']);

    const archiveResult = filterAndSanitizeExportChapters(chapters, {
      exportScope: 'full_archive',
      bookDistributionProfile: 'dual_track_hybrid',
    });
    expect(archiveResult.map((c) => c.id)).toEqual([
      'ch-pub',
      'ch-explicit-adult',
      'ch-r18-flag',
      'ch-cr-str',
      'ch-cr-obj',
      'ch-track-adult',
      'ch-tags-r18',
      'ch-tags-adult-only',
    ]);
    expect(
      archiveResult.every((c) => !c.body.includes('不可见') && !c.body.includes('绝不导出')),
    ).toBe(true);
    expect(archiveResult.find((c) => c.id === 'ch-r18-flag')?.body).toBe('成人正文2');
  });

  it('R1 P1-2: intercepts BOM + leading blank lines across doc/file/export helpers and never swallows prose after empty frontmatter', () => {
    const bomBlankAuthor =
      '\uFEFF\n\n---\nvisibility: author_only\n---   \n作者私密正文_BLANK_LEAK';
    const bomBlankAdult = '\uFEFF  \r\n---\r\nr18: true\r\n---  \r\n成人正文_BLANK_LEAK';

    expect(
      hasRestrictedFrontmatterDocument(bomBlankAuthor, {
        stripAuthorOnly: true,
        stripAdultOnly: false,
      }),
    ).toBe(true);
    expect(
      hasRestrictedFrontmatterDocument(bomBlankAdult, {
        stripAuthorOnly: false,
        stripAdultOnly: true,
      }),
    ).toBe(true);
    expect(sanitizePublicManuscriptText(bomBlankAuthor)).toBe('');
    expect(sanitizeArchiveManuscriptText(bomBlankAuthor)).toBe('');
    expect(sanitizePublicManuscriptText(bomBlankAdult)).toBe('');

    const filteredPublic = filterAndSanitizeExportChapters(
      [
        { id: 'ch-a', title: '作者章', body: bomBlankAuthor },
        { id: 'ch-r', title: '成人章', body: bomBlankAdult },
      ],
      { exportScope: 'public_only', bookDistributionProfile: 'dual_track_hybrid' },
    );
    expect(filteredPublic).toHaveLength(0);

    const filteredArchive = filterAndSanitizeExportChapters(
      [
        { id: 'ch-a', title: '作者章', body: bomBlankAuthor },
        { id: 'ch-r', title: '成人章', body: bomBlankAdult },
      ],
      { exportScope: 'full_archive', bookDistributionProfile: 'dual_track_hybrid' },
    );
    expect(filteredArchive.map((c) => c.id)).toEqual(['ch-r']);
    expect(filteredArchive[0]?.body).toBe('成人正文_BLANK_LEAK');

    // Disk file head-check (hasRestrictedFrontmatterFileSync) must also skip BOM + leading blank lines
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-r29-fm-file-'));
    try {
      const authorFile = path.join(tmpDir, 'author.md');
      const adultFile = path.join(tmpDir, 'adult.md');
      fs.writeFileSync(authorFile, bomBlankAuthor, 'utf8');
      fs.writeFileSync(adultFile, bomBlankAdult, 'utf8');
      expect(
        hasRestrictedFrontmatterFileSync(authorFile, {
          stripAuthorOnly: true,
          stripAdultOnly: false,
        }),
      ).toBe(true);
      expect(
        hasRestrictedFrontmatterFileSync(adultFile, {
          stripAuthorOnly: false,
          stripAdultOnly: true,
        }),
      ).toBe(true);
    } finally {
      rmBestEffort(tmpDir);
    }

    // Empty frontmatter block MUST NOT swallow opening prose up to a later Markdown horizontal rule `---`
    const emptyFmWithHr = '---\n---\n第一章开头正文\n---\n后文内容';
    const emptyFmBomBlank = '\uFEFF\n\n---\n---   \n第一章开头正文\n---\n后文内容';
    for (const sample of [emptyFmWithHr, emptyFmBomBlank]) {
      expect(
        hasRestrictedFrontmatterDocument(sample, { stripAuthorOnly: true, stripAdultOnly: true }),
      ).toBe(false);
      expect(stripFrontmatter(sample)).toBe('第一章开头正文\n---\n后文内容');
      expect(sanitizePublicManuscriptText(sample)).toBe('第一章开头正文\n---\n后文内容');
      expect(sanitizeArchiveManuscriptText(sample)).toBe('第一章开头正文\n---\n后文内容');
    }
  });
});

describe('Round 29 Micro P2-2: isRestrictedJsonRecord full parity with hasRestrictedFrontmatterDocument', () => {
  const authorOpts = { stripAuthorOnly: true, stripAdultOnly: false };
  const adultOpts = { stripAuthorOnly: false, stripAdultOnly: true };

  it('respects stripAuthorOnly for visibility/author_only/authorOnly without leaking into stripAdultOnly', () => {
    const authorRecords: Record<string, unknown>[] = [
      { visibility: 'author_only' },
      { visibility: 'AUTHOR_ONLY' },
      { author_only: true },
      { author_only: 'true' },
      { authorOnly: true },
    ];
    for (const rec of authorRecords) {
      expect(isRestrictedJsonRecord(rec, authorOpts)).toBe(true);
      expect(isRestrictedJsonRecord(rec, adultOpts)).toBe(false);
    }
  });

  it('covers explicit_adult, r18, content_rating/contentRating, track/rating_track/ratingTrack, tags, and snake/camel shadowing', () => {
    const adultRecords: Record<string, unknown>[] = [
      { explicit_adult: true },
      { explicitAdult: true },
      { r18: true },
      { r18: 'true' },
      { content_rating: 'r18' },
      { content_rating: 'adult_only' },
      { contentRating: 'NSFW' },
      { content_rating: { r18: true } },
      { contentRating: { sex: 'S3' } },
      { content_rating: { sex: 'S4' } },
      { contentRating: { rating: 'r18' } },
      { track: 'adult_only' },
      { track: 'dual_track_adult' },
      { rating_track: 'r18' },
      { ratingTrack: 'internal_unlocked' },
      { tags: ['R18'] },
      { tags: ['fantasy', 'adult_only'] },
      // Shadowing: benign snake_case must not mask restricted camelCase
      { rating_scope: 'general', ratingScope: 'adult_only' },
      { content_rating: 'general', contentRating: 'r18' },
      { track: 'all_ages', ratingTrack: 'adult_only' },
    ];
    for (const rec of adultRecords) {
      expect(isRestrictedJsonRecord(rec, adultOpts), JSON.stringify(rec)).toBe(true);
      expect(isRestrictedJsonRecord(rec, authorOpts), JSON.stringify(rec)).toBe(false);
    }

    const benignRecords: Record<string, unknown>[] = [
      { visibility: 'public', author_only: false, adult_only: false, r18: false },
      { content_rating: 'general', track: 'all_ages', tags: ['fantasy', 'mystery'] },
      { content_rating: { r18: false, sex: 'S0', rating: 'general' } },
    ];
    for (const rec of benignRecords) {
      expect(
        isRestrictedJsonRecord(rec, { stripAuthorOnly: true, stripAdultOnly: true }),
        JSON.stringify(rec),
      ).toBe(false);
    }
  });

  it('prunes matching nested JSON records in pruneRestrictedJsonValue & stripRestrictedTextBlocks and stays aligned with frontmatter', () => {
    const payload = {
      items: [
        { id: 'ok', title: '公开设定', tags: ['magic'] },
        { id: 'bad-r18', r18: true, title: 'R18设定' },
        { id: 'bad-cr', content_rating: { sex: 'S4' }, title: 'S4设定' },
        { id: 'bad-track', rating_track: 'adult_only', title: '成人轨设定' },
        { id: 'bad-tag', tags: ['R18'], title: '标签R18' },
        { id: 'bad-author', author_only: true, title: '作者私密' },
      ],
    };

    const prunedAdult = pruneRestrictedJsonValue(payload, adultOpts);
    expect(prunedAdult.items.map((x) => x.id)).toEqual(['ok', 'bad-author']);

    const prunedBothJson = stripRestrictedTextBlocks(JSON.stringify(payload), {
      stripAuthorOnly: true,
      stripAdultOnly: true,
    });
    const parsed = JSON.parse(prunedBothJson) as { items: Array<{ id: string }> };
    expect(parsed.items.map((x) => x.id)).toEqual(['ok']);

    // Frontmatter parity check
    expect(hasRestrictedFrontmatterDocument('---\ntrack: dual_track_adult\n---\nbody')).toBe(true);
    expect(
      hasRestrictedFrontmatterDocument('---\nauthor_only: true\n---\nbody', {
        stripAuthorOnly: true,
        stripAdultOnly: false,
      }),
    ).toBe(true);
  });
});

describe('Round 29 Micro P2-3: OptionalLocalVisualToolManager re-entrant download & cancelDownload semantics', () => {
  const tempDirs: string[] = [];
  function createToolsRoot(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `closure-r29-${prefix}-`));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmBestEffort(tempDirs.pop()!);
    }
  });

  it('keeps state at not_installed (never error) when cancelled via cancelDownload or outer AbortSignal', async () => {
    const manager = new OptionalLocalVisualToolManager();
    const toolsRoot = createToolsRoot('cancel');
    const payload = Buffer.from('onnx-model-bytes-cancel-test');
    const url = OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG.joytag.pinnedDownloadUrl;
    const progressEvents: OptionalLocalToolDownloadProgress[] = [];
    const fetchStarted = makeDeferred<void>();

    const downloadPromise = manager.downloadToolById('joytag', {
      toolsRootDir: toolsRoot,
      explicitUserConfirmed: true,
      trustedManifestOverride: {
        joytag: { version: 'v1.0', downloadUrl: url, sha256: sha256(payload) },
      },
      onProgress: (ev) => progressEvents.push(ev),
      fetchImpl: async (_url, init) => {
        fetchStarted.resolve();
        await new Promise<void>((_res, rej) => {
          const onAbort = () => rej(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          if (init?.signal?.aborted) onAbort();
          else init?.signal?.addEventListener('abort', onAbort, { once: true });
        });
        return new Response(payload, { status: 200 });
      },
    });

    await fetchStarted.promise;
    expect(manager.cancelDownload('joytag')).toBe(true);
    expect(manager.cancelDownload('joytag')).toBe(false);

    await expect(downloadPromise).rejects.toMatchObject({
      name: 'VisualPipelineError',
      code: 'VISUAL_TOOL_DOWNLOAD_ABORTED',
    });

    const status = manager.getToolStatus(toolsRoot, 'joytag');
    expect(status.installed).toBe(false);
    expect(status.state).toBe('not_installed');
    expect(status.errorMessage).toBeNull();
    expect(progressEvents.some((e) => e.state === 'error')).toBe(false);

    // Outer pre-aborted AbortSignal also preserves not_installed without error state
    const outerAc = new AbortController();
    outerAc.abort(new Error('outer-cancel'));
    await expect(
      manager.downloadToolById('joytag', {
        toolsRootDir: toolsRoot,
        explicitUserConfirmed: true,
        signal: outerAc.signal,
        trustedManifestOverride: {
          joytag: { version: 'v1.0', downloadUrl: url, sha256: sha256(payload) },
        },
        fetchImpl: async () => new Response(payload, { status: 200 }),
      }),
    ).rejects.toMatchObject({
      name: 'VisualPipelineError',
      code: 'VISUAL_TOOL_DOWNLOAD_ABORTED',
    });
    expect(manager.getToolStatus(toolsRoot, 'joytag')).toMatchObject({
      installed: false,
      state: 'not_installed',
      errorMessage: null,
    });
    manager.dispose();
  });

  it('aborts superseded re-entrant download, isolates activeDownloads/state/staging, and lets the new download complete cleanly', async () => {
    const manager = new OptionalLocalVisualToolManager();
    const toolsRoot = createToolsRoot('reentrant-ok');
    const url = OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG.joytag.pinnedDownloadUrl;
    const payloadV1 = Buffer.from('older-download-v1-bytes');
    const payloadV2 = Buffer.from('newer-download-v2-bytes-authentic');
    const shaV1 = sha256(payloadV1);
    const shaV2 = sha256(payloadV2);

    const firstStarted = makeDeferred<void>();
    const firstAborted = makeDeferred<void>();
    const releaseSecond = makeDeferred<void>();
    const secondStarted = makeDeferred<void>();
    const firstProgress: OptionalLocalToolDownloadProgress[] = [];

    const firstPromise = manager.downloadToolById('joytag', {
      toolsRootDir: toolsRoot,
      explicitUserConfirmed: true,
      trustedManifestOverride: {
        joytag: { version: 'v1.0', downloadUrl: url, sha256: shaV1 },
      },
      onProgress: (ev) => firstProgress.push(ev),
      fetchImpl: async (_url, init) => {
        firstStarted.resolve();
        await new Promise<void>((_res, rej) => {
          const onAbort = () => {
            firstAborted.resolve();
            rej(Object.assign(new Error('superseded'), { name: 'AbortError' }));
          };
          if (init?.signal?.aborted) onAbort();
          else init?.signal?.addEventListener('abort', onAbort, { once: true });
        });
        return new Response(payloadV1, { status: 200 });
      },
    });

    await firstStarted.promise;

    // Re-entrant download #2 for the same toolId
    const secondPromise = manager.downloadToolById('joytag', {
      toolsRootDir: toolsRoot,
      explicitUserConfirmed: true,
      trustedManifestOverride: {
        joytag: { version: 'v1.0', downloadUrl: url, sha256: shaV2 },
      },
      fetchImpl: async (_url, init) => {
        secondStarted.resolve();
        await releaseSecond.promise;
        init?.signal?.throwIfAborted();
        return new Response(payloadV2, { status: 200 });
      },
    });

    // Download #1 MUST be aborted and finish its catch/finally while Download #2 is still in flight
    await firstAborted.promise;
    await expect(firstPromise).rejects.toMatchObject({
      name: 'VisualPipelineError',
      code: 'VISUAL_TOOL_DOWNLOAD_ABORTED',
    });
    await secondStarted.promise;

    // Download #1's catch/finally must NOT clobber Download #2's active state
    expect(manager.getToolStatus(toolsRoot, 'joytag').state).toBe('downloading');
    expect(firstProgress.some((e) => e.state === 'error' || e.state === 'not_installed')).toBe(
      false,
    );

    releaseSecond.resolve();
    const installed = await secondPromise;
    expect(installed.installed).toBe(true);
    expect(installed.state).toBe('ready');
    expect(installed.verifiedSha256).toBe(shaV2);

    const toolDir = path.join(toolsRoot, 'joytag');
    const diskBytes = fs.readFileSync(path.join(toolDir, 'joytag-v1.0.onnx'));
    expect(sha256(diskBytes)).toBe(shaV2);
    expect(
      fs.readdirSync(toolDir).filter((n) => n.endsWith('.download') || n.endsWith('.part')),
    ).toHaveLength(0);
    manager.dispose();
  });

  it('keeps Download #2 cancellable even after superseded Download #1 completes its finally block', async () => {
    const manager = new OptionalLocalVisualToolManager();
    const toolsRoot = createToolsRoot('reentrant-cancel-2nd');
    const url = OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG.joytag.pinnedDownloadUrl;
    const payload = Buffer.from('reentrant-cancel-second-payload');
    const sha = sha256(payload);

    const firstStarted = makeDeferred<void>();
    const secondStarted = makeDeferred<void>();

    const makeHangingFetch = (onStart: () => void) => async (_url: string, init?: RequestInit) => {
      onStart();
      await new Promise<void>((_res, rej) => {
        const onAbort = () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (init?.signal?.aborted) onAbort();
        else init?.signal?.addEventListener('abort', onAbort, { once: true });
      });
      return new Response(payload, { status: 200 });
    };

    const firstPromise = manager.downloadToolById('joytag', {
      toolsRootDir: toolsRoot,
      explicitUserConfirmed: true,
      trustedManifestOverride: { joytag: { version: 'v1.0', downloadUrl: url, sha256: sha } },
      fetchImpl: makeHangingFetch(() => firstStarted.resolve()),
    });
    await firstStarted.promise;

    const secondPromise = manager.downloadToolById('joytag', {
      toolsRootDir: toolsRoot,
      explicitUserConfirmed: true,
      trustedManifestOverride: { joytag: { version: 'v1.0', downloadUrl: url, sha256: sha } },
      fetchImpl: makeHangingFetch(() => secondStarted.resolve()),
    });

    // Wait for Download #1's catch + finally to complete completely
    await expect(firstPromise).rejects.toBeInstanceOf(VisualPipelineError);
    await secondStarted.promise;

    // Download #2's handle MUST still be present in activeDownloads so cancelDownload succeeds!
    expect(manager.cancelDownload('joytag')).toBe(true);
    await expect(secondPromise).rejects.toMatchObject({
      name: 'VisualPipelineError',
      code: 'VISUAL_TOOL_DOWNLOAD_ABORTED',
    });
    expect(manager.getToolStatus(toolsRoot, 'joytag')).toMatchObject({
      installed: false,
      state: 'not_installed',
      errorMessage: null,
    });
    manager.dispose();
  });

  it('R1 P2-1: cancelling a re-download of an already-installed tool falls back to state=ready (never installed:true + state:not_installed)', async () => {
    const manager = new OptionalLocalVisualToolManager();
    const toolsRoot = createToolsRoot('reinstall-cancel-ready');
    const url = OPTIONAL_LOCAL_VISUAL_TOOL_CATALOG.joytag.pinnedDownloadUrl;
    const payloadV1 = Buffer.from('installed-joytag-v1-bytes');
    const shaV1 = sha256(payloadV1);

    // 1. Install tool cleanly first
    const installed = await manager.downloadToolById('joytag', {
      toolsRootDir: toolsRoot,
      explicitUserConfirmed: true,
      trustedManifestOverride: { joytag: { version: 'v1.0', downloadUrl: url, sha256: shaV1 } },
      fetchImpl: async () => new Response(payloadV1, { status: 200 }),
    });
    expect(installed).toMatchObject({ installed: true, state: 'ready', errorMessage: null });

    // 2. Trigger re-download and cancel via cancelDownload
    const started = makeDeferred<void>();
    const progressEvents: OptionalLocalToolDownloadProgress[] = [];
    const redownloadPromise = manager.downloadToolById('joytag', {
      toolsRootDir: toolsRoot,
      explicitUserConfirmed: true,
      trustedManifestOverride: { joytag: { version: 'v1.0', downloadUrl: url, sha256: shaV1 } },
      onProgress: (ev) => progressEvents.push(ev),
      fetchImpl: async (_u, init) => {
        started.resolve();
        await new Promise<void>((_res, rej) => {
          const onAbort = () => rej(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
          if (init?.signal?.aborted) onAbort();
          else init?.signal?.addEventListener('abort', onAbort, { once: true });
        });
        return new Response(payloadV1, { status: 200 });
      },
    });

    await started.promise;
    expect(manager.getToolStatus(toolsRoot, 'joytag').state).toBe('downloading');
    expect(manager.cancelDownload('joytag')).toBe(true);
    // Immediately after cancelDownload (even before catch settles), status falls back to ready
    expect(manager.getToolStatus(toolsRoot, 'joytag')).toMatchObject({
      installed: true,
      state: 'ready',
      errorMessage: null,
    });

    await expect(redownloadPromise).rejects.toMatchObject({
      name: 'VisualPipelineError',
      code: 'VISUAL_TOOL_DOWNLOAD_ABORTED',
    });

    // After catch/finally settle, status stays ready (never contradictory installed:true + state:not_installed or error)
    expect(manager.getToolStatus(toolsRoot, 'joytag')).toMatchObject({
      installed: true,
      state: 'ready',
      errorMessage: null,
    });
    expect(progressEvents.some((e) => e.state === 'error' || e.state === 'not_installed')).toBe(
      false,
    );
    expect(progressEvents[progressEvents.length - 1]?.state).toBe('ready');
    manager.dispose();
  });
});
