import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildUrlCacheKey,
  buildWikiCacheKey,
  ensureResearchCacheTables,
  getResearchCacheEntry,
  listResearchCacheEntries,
  promoteResearchCacheToMaterial,
  searchResearchCachePool,
  upsertResearchCacheEntry,
} from '../main/research/researchCachePool';
import { createPromoteResearchCacheHandler } from '../main/ipc/toolHandlers/researchCacheHandlers';
import { createWikiReadHandler } from '../main/ipc/toolHandlers/wikiHandlers';
import {
  createRenderPageHandler,
  createWebFetchHandler,
} from '../main/ipc/toolHandlers/fetchHandlers';
import { fetchOnlinePageAsMarkdown } from '../main/ipc/toolHandlers/onlineMaterial';
import { createParseDocumentHandler } from '../main/ipc/toolHandlers/parseDocumentHandlers';
import { PROJECT_SCOPED_SQLITE_TABLES } from '@closure/storage-engine/db/projectScopedTables';
import {
  closeProjectSqliteDatabase,
  openProjectSqliteDatabase,
  resolveProjectSqlitePath,
} from '@closure/storage-engine/db/projectDatabase';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { EngineGate } from '@closure/shell-core/research/netGuard';
import { SHOWCASE_SANDBOX_SUBDIR } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { rmBestEffort } from './rmBestEffort';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

describe.skipIf(!sqliteUsable)(
  'Wave 6B: Project SQLite FTS5 Research Cache Pool & Unblocked Read Tools',
  () => {
    let tmpRoot: string;
    let projectDir: string;

    beforeEach(() => {
      tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-w6b-cache-pool-'));
      projectDir = path.join(tmpRoot, 'book-alpha');
      mkdirSync(projectDir, { recursive: true });
      allowPath(projectDir);
    });

    afterEach(() => {
      try {
        closeProjectSqliteDatabase(projectDir);
      } catch {
        // ignore
      }
      revokePath(projectDir);
      rmBestEffort(tmpRoot);
    });

    it('registers closure_research_cache and closure_research_cache_fts in PROJECT_SCOPED_SQLITE_TABLES', () => {
      expect(
        PROJECT_SCOPED_SQLITE_TABLES.some(
          (spec) => spec.table === 'closure_research_cache' && spec.strategy === 'project_id',
        ),
      ).toBe(true);
      expect(
        PROJECT_SCOPED_SQLITE_TABLES.some(
          (spec) =>
            spec.table === 'closure_research_cache_fts' && spec.strategy === 'optional_project_id',
        ),
      ).toBe(true);
    });

    it('normalizes URL and Wiki cache keys deterministically', () => {
      expect(buildUrlCacheKey('http://Example.COM/wiki/Foo/?a=1#sec')).toBe(
        'url:https://example.com/wiki/Foo?a=1',
      );
      expect(buildUrlCacheKey('https://example.com/wiki/Foo?a=1')).toBe(
        'url:https://example.com/wiki/Foo?a=1',
      );
      expect(buildWikiCacheKey('Moegirl-CN', 'Special   Week')).toBe(
        'wiki:moegirl-cn:Special_Week',
      );
    });

    it('persists full un-truncated markdown across DB restart, supports FTS5 + short-term LIKE search, and guards readonly/sandbox', () => {
      // 1. Readonly lookup on fresh project NEVER lazily creates project.sqlite
      expect(
        getResearchCacheEntry({ projectPath: projectDir, cacheKey: 'wiki:moegirl-cn:Test' }),
      ).toBeNull();
      expect(existsSync(resolveProjectSqlitePath(projectDir))).toBe(false);

      // 2. 00000 showcase sandbox NEVER writes project.sqlite
      const showcaseDir = path.join(tmpRoot, SHOWCASE_SANDBOX_SUBDIR);
      mkdirSync(showcaseDir, { recursive: true });
      expect(
        upsertResearchCacheEntry({
          projectPath: showcaseDir,
          cacheKey: 'url:https://example.com/blocked',
          sourceKind: 'web',
          url: 'https://example.com/blocked',
          title: 'Blocked',
          contentMarkdown: 'Should not write',
        }),
      ).toBeNull();
      expect(existsSync(resolveProjectSqlitePath(showcaseDir))).toBe(false);

      // 3. Upsert full 110k-char content (zero truncation)
      const longBody = `# 泰拉世界观设定\n\n源石技艺与矿石病。\n\n${'长文本考据段落。'.repeat(14_000)}`;
      const wikiKey = buildWikiCacheKey('moegirl-cn', '阿米娅');
      const saved = upsertResearchCacheEntry({
        projectPath: projectDir,
        cacheKey: wikiKey,
        sourceKind: 'wiki',
        url: 'https://zh.moegirl.org.cn/阿米娅',
        siteId: 'moegirl-cn',
        title: '阿米娅（明日方舟）',
        contentMarkdown: longBody,
        fetchedAtMs: 1_700_000_000_000,
      });
      expect(saved).not.toBeNull();
      expect(saved!.charCount).toBe(longBody.length);
      expect(saved!.contentMarkdown.length).toBeGreaterThan(100_000);

      // 4. Simulate app restart by closing DB handle, then verify instant read & search
      closeProjectSqliteDatabase(projectDir);

      const expired = getResearchCacheEntry({
        projectPath: projectDir,
        cacheKey: wikiKey,
        maxAgeMs: 1_000,
      });
      expect(expired).toBeNull();

      const reloaded = getResearchCacheEntry({
        projectPath: projectDir,
        cacheKey: wikiKey,
        maxAgeMs: Number.POSITIVE_INFINITY,
      });
      expect(reloaded?.contentMarkdown.length).toBe(longBody.length);

      // FTS5 trigram query (>= 3 chars)
      const ftsHits = searchResearchCachePool({
        projectPath: projectDir,
        query: '泰拉世界观',
        sourceKind: 'wiki',
      });
      expect(ftsHits.length).toBe(1);
      expect(ftsHits[0]!.cacheKey).toBe(wikiKey);

      // Short 2-char CJK query falls back to LIKE without 0-hit trigram blindspot
      const shortHits = searchResearchCachePool({
        projectPath: projectDir,
        query: '源石',
      });
      expect(shortHits.length).toBe(1);
      expect(shortHits[0]!.title).toContain('阿米娅');

      const listed = listResearchCacheEntries({ projectPath: projectDir, sourceKind: 'wiki' });
      expect(listed.length).toBe(1);
      expect(listed[0]!.cacheKey).toBe(wikiKey);

      // ensureResearchCacheTables is idempotent on open DB
      const db = openProjectSqliteDatabase(projectDir);
      expect(() => ensureResearchCacheTables(db)).not.toThrow();
    });

    it('promotes cached entry to <project>/materials/online/ and backfills promotedMaterialId, rejecting 00000 sandbox', async () => {
      const cacheKey = buildUrlCacheKey('https://example.com/lore/rhodes-island');
      upsertResearchCacheEntry({
        projectPath: projectDir,
        cacheKey,
        sourceKind: 'web',
        url: 'https://example.com/lore/rhodes-island',
        finalUrl: 'https://example.com/lore/rhodes-island',
        title: '罗德岛舰船考据',
        contentMarkdown:
          '# 罗德岛\n\n罗德岛制药公司移动舰船结构与历史考据正文，长度充足用于材料入库。',
      });

      const promoteHandler = createPromoteResearchCacheHandler();

      // Missing project -> polite refusal
      const noProj = await promoteHandler({
        params: { cacheKey },
        projectDir: '',
        sessionId: 's1',
        abort: new AbortController().signal,
      });
      expect(noProj.metadata).toMatchObject({ ok: false, error: 'no-project' });

      // 00000 sandbox -> polite refusal
      const showcaseDir = path.join(tmpRoot, SHOWCASE_SANDBOX_SUBDIR);
      mkdirSync(showcaseDir, { recursive: true });
      const sandboxRefusal = await promoteHandler({
        params: { cacheKey },
        projectDir: showcaseDir,
        sessionId: 's1',
        abort: new AbortController().signal,
      });
      expect(sandboxRefusal.metadata).toMatchObject({
        ok: false,
        error: 'showcase-sandbox-readonly',
      });

      // Valid project promotion via URL lookup
      const promoted = await promoteHandler({
        params: { url: 'https://example.com/lore/rhodes-island', category: 'criticism' },
        projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
      });
      expect(promoted.metadata).toMatchObject({
        ok: true,
        cacheKey,
        title: '罗德岛舰船考据',
      });
      expect(promoted.effectEvidence?.applied).toBe(true);
      const relPath = String(promoted.metadata?.relPath);
      expect(relPath.startsWith('materials/online/')).toBe(true);
      const absPath = path.join(projectDir, relPath);
      expect(existsSync(absPath)).toBe(true);
      expect(readFileSync(absPath, 'utf-8')).toContain('罗德岛制药公司移动舰船结构与历史考据正文');

      // promotedMaterialId backfilled into cache table
      const updated = getResearchCacheEntry({ projectPath: projectDir, cacheKey });
      expect(updated?.promotedMaterialId).toBe(promoted.metadata?.materialId);

      // Direct function check on missing entry
      const missing = await promoteResearchCacheToMaterial({
        projectPath: projectDir,
        cacheKey: 'url:https://example.com/does-not-exist',
      });
      expect(missing.ok).toBe(false);
    });

    it('wiki_read hits project cache pool on second call (0 network), supports refresh:true, outline, offset & focus', async () => {
      const longWiki = [
        '== 简介 ==',
        '阿米娅是罗德岛公开领袖。',
        '== 剧情经历 ==',
        `${'主线剧情细节记录。'.repeat(200)}`,
        '== 能力设定 ==',
        '阿米娅拥有特殊的源石技艺与黑冠传承。',
      ].join('\n');

      let fetchCount = 0;
      const handler = createWikiReadHandler({
        sites: [
          {
            id: 'moegirl-cn',
            name: '萌娘百科',
            apiBaseUrl: 'https://zh.moegirl.org.cn',
            searchKind: 'opensearch',
          },
        ],
        gate: new EngineGate(0),
        guard: async () => {},
        fetchJson: async () => {
          fetchCount += 1;
          return {
            ok: true,
            status: 200,
            json: { title: '阿米娅', source: longWiki },
          };
        },
      });

      // 1st call: fetches network, writes FULL content to cache pool, returns paged window + outline
      const first = await handler({
        params: { title: '阿米娅', maxChars: 200 },
        projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
      });
      expect(fetchCount).toBe(1);
      expect(first.metadata?.truncated).toBe(true);
      expect(typeof first.metadata?.nextOffset).toBe('number');
      expect(Array.isArray(first.metadata?.outline)).toBe(true);
      expect(first.output).toContain('章节目录');

      // 2nd call with focus: hits cache pool with ZERO network calls!
      const second = await handler({
        params: { title: '阿米娅', focus: '黑冠传承' },
        projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
      });
      expect(fetchCount).toBe(1);
      expect(second.metadata?.cacheHit).toBe(true);
      expect(second.output).toContain('来自本项目考据缓存池');
      expect(second.output).toContain('黑冠传承');

      // 3rd call with refresh: true forces network re-fetch
      const third = await handler({
        params: { title: '阿米娅', refresh: true },
        projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
      });
      expect(fetchCount).toBe(2);
      expect(third.metadata?.cacheHit).toBe(false);
    });

    it('web_fetch hits project cache pool on second call and render_page allows readonlyTempCache screenshots in discussion mode', async () => {
      let readCalls = 0;
      const webFetch = createWebFetchHandler({
        guard: async () => {},
        loadConfig: () => ({ jinaFallbackEnabled: false }) as never,
        loadDocParserConfig: () => ({}),
        readPage: async (url) => {
          readCalls += 1;
          return {
            requestedUrl: url,
            finalUrl: url,
            via: 'origin',
            kind: 'html',
            contentType: 'text/html',
            content:
              '# 设定集网页\n\n完整考据正文内容，足够长以验证项目考据缓存池持久化与短路命中。',
            wordCount: 42,
            windowNote: null,
            sourceTotalChars: 42,
            totalChars: 42,
            offset: 0,
            nextOffset: null,
            truncated: false,
            filteredByFocus: false,
            focusMiss: false,
            cacheHit: false,
            compatibilityRetry: false,
            fetchedAt: new Date().toISOString(),
            tookMs: 5,
          };
        },
      });

      const first = await webFetch({
        params: { url: 'https://example.com/article' },
        projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
      });
      expect(readCalls).toBe(1);
      expect(first.output).toContain('完整考据正文内容');

      const second = await webFetch({
        params: { url: 'https://example.com/article' },
        projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
      });
      expect(readCalls).toBe(1);
      expect(second.metadata?.projectCacheHit).toBe(true);
      expect(second.output).toContain('来自本项目考据缓存池');

      const refreshed = await webFetch({
        params: { url: 'https://example.com/article', refresh: true },
        projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
      });
      expect(readCalls).toBe(2);
      expect(refreshed.metadata?.projectCacheHit).toBeUndefined();

      // render_page in discussion mode enables readonlyTempCache instead of disabling screenshots
      const capturedOpts: Array<Record<string, unknown>> = [];
      const renderPage = createRenderPageHandler({
        resolveSessionPermissionMode: () => 'discussion',
        loadConfig: () => ({}) as never,
        loadDocParserConfig: () => ({}),
        capture: async (_url, opts) => {
          capturedOpts.push(opts as unknown as Record<string, unknown>);
          return {
            ok: true,
            text: [
              '第一段无关内容。'.repeat(20),
              '第二段无关内容。'.repeat(20),
              '第三段无关内容。'.repeat(20),
              '关键设定段落：泰拉核心历史。',
              '尾段补充。'.repeat(20),
            ].join('\n\n'),
            images: [path.join(os.tmpdir(), 'closure-render-readonly-cache', 'shot-0.png')],
            notes: [],
          };
        },
      });

      const renderRes = await renderPage({
        params: { url: 'https://example.com/visual', includeText: false },
        projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
      });
      expect(renderRes.metadata?.blocked).toBeUndefined();
      expect(renderRes.metadata?.readonlyTempCache).toBe(true);
      expect(renderRes.metadata?.images).toHaveLength(1);
      expect(capturedOpts[0]).toMatchObject({ allowDiskWrite: false, readonlyTempCache: true });

      const renderPaged = await renderPage({
        params: { url: 'https://example.com/visual', focus: '关键设定', maxChars: 400 },
        projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
      });
      expect(renderPaged.output).toContain('关键设定段落');
    });

    it('onlineMaterial falls back to captureRenderedPage on SPA empty shell', async () => {
      const res = await fetchOnlinePageAsMarkdown('https://example.com/spa-app', {
        guard: async () => {},
        loadAllowlist: () => [],
        fetchPage: async () => ({
          status: 200,
          ok: true,
          finalUrl: 'https://example.com/spa-app',
          contentType: 'text/html',
          body: '<html><body><div id="root"></div><noscript>Please enable JavaScript</noscript></body></html>',
        }),
        isHeadless: () => false,
        capturePage: async () => ({
          ok: true,
          text: '# SPA 渲染后的完整正文\n\n这是一段通过内置沙箱浏览器动态渲染后由 L2 提取出的长篇考据内容，字数充足。',
          images: [],
          notes: [],
        }),
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.title).toBe('SPA 渲染后的完整正文');
        expect(res.content).toContain('通过内置沙箱浏览器动态渲染');
        expect(res.retrievalNotes?.[0]).toContain('L2');
      }
    });

    it('parse_document reuses materials/.derived/<stem>.md (EPUB), unblocks cold-start static refs, and supports offset/focus/pageRange', async () => {
      mkdirSync(path.join(projectDir, 'materials', '.derived'), { recursive: true });
      const epubPath = path.join(projectDir, 'materials', 'guide.epub');
      const derivedPath = path.join(projectDir, 'materials', '.derived', 'guide.md');
      writeFileSync(epubPath, 'fake-epub-binary', 'utf-8');
      const derivedText = [
        '--- Page 1 ---',
        '# 第一章 历史背景',
        '旧历纪元与帝国起源。',
        '--- Page 2 ---',
        '# 第二章 军事体系',
        '机动装甲团编制与战术细节。',
        '--- Page 3 ---',
        '# 第三章 尾声',
        '总结与附录说明。',
      ].join('\n');
      writeFileSync(derivedPath, derivedText, 'utf-8');
      const future = new Date(Date.now() + 5_000);
      utimesSync(derivedPath, future, future);

      const extractEpubSpy = vi.fn(async () => ({
        text: 'should-not-be-called',
        kind: 'text' as const,
        documents: 1,
        avgCharsPerDoc: 20,
        notes: [],
      }));
      const handler = createParseDocumentHandler({ extractEpub: extractEpubSpy });

      // Cold-start 0-chapter readContext (h.kind === 'unavailable') is allowed for materials/
      const coldStartRes = await handler({
        params: { filePath: 'materials/guide.epub', pageRange: '2' },
        projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
        readContext: {
          h: { kind: 'unavailable' },
          pov: { kind: 'author' },
          track: 'all_ages',
        } as never,
      });
      expect(extractEpubSpy).not.toHaveBeenCalled();
      expect(coldStartRes.metadata?.via).toBe('direct-read');
      expect(coldStartRes.output).toContain('机动装甲团编制与战术细节');
      expect(coldStartRes.output).not.toContain('旧历纪元与帝国起源');

      // Pagination via offset + maxChars + outline
      const pagedRes = await handler({
        params: { filePath: 'materials/guide.epub', maxChars: 60, offset: 0 },
        projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
      });
      expect(pagedRes.metadata?.truncated).toBe(true);
      expect(pagedRes.metadata?.nextOffset).toBe(60);
      expect(Array.isArray(pagedRes.metadata?.outline)).toBe(true);

      // Cold-start still blocks chapters/ to preserve spoiler guard
      mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
      writeFileSync(path.join(projectDir, 'chapters', 'ch01.md'), '# 第一章\n剧透内容', 'utf-8');
      const chapterBlocked = await handler({
        params: { filePath: 'chapters/ch01.md' },
        projectDir,
        sessionId: 's1',
        abort: new AbortController().signal,
        readContext: {
          h: { kind: 'unavailable' },
          pov: { kind: 'author' },
          track: 'all_ages',
        } as never,
      });
      expect(chapterBlocked.metadata?.reason).toBe('parse-document-access-denied');
    });
  },
);
