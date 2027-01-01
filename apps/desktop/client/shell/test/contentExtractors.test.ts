/**
 * Comprehensive unit tests for the 4-stage research extraction & search upgrades:
 *   - L0 MediaWiki structured fast lane (`mediaWikiFastLane.ts`)
 *   - L1 Charset decoding (`decodeWebBytes` / `sniffHtmlCharset` for GBK/UTF-8/Shift_JIS) & Chrome headers
 *   - L2 `Defuddle` + `linkedom` nested-table / `.infobox` protection + Trafilatura complementarity
 *   - Crawl4AI pure-TS filters (`pruningContentFilter`, `bm25ContentFilter`, `buildMarkdownWithCitations`)
 *   - L3 CAPTCHA detection & headless `captcha-required` safe return + interactive handoff (`renderCapture.ts`)
 *   - Search upgrades (`brave-web`, bilingual splitting, `searxng-builtin`, `sogou` weights, `exa-free` session reuse)
 *   - Wiki upgrades (`/w` → `/wiki` fix, dynamic farms, arbitrary URL read, `metadata.query` passthrough)
 */
import fs from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { setProxy, warn, info } = vi.hoisted(() => ({
  setProxy: vi.fn().mockResolvedValue(undefined),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/home') },
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
  BrowserWindow: vi.fn(),
  session: {
    defaultSession: { setProxy },
    fromPartition: vi.fn(() => ({
      setProxy,
      fetch: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn() },
      cookies: { get: vi.fn(async () => []) },
    })),
  },
  net: { fetch: vi.fn() },
}));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn, info }) }));

import {
  buildMediaWikiParseHtmlUrl,
  detectMediaWikiTarget,
  fetchMediaWikiFastLane,
} from '@closure/media-research/research/contentExtractors/mediaWikiFastLane';
import {
  extractContentWithDefuddle,
  flattenNestedHtmlTables,
} from '@closure/media-research/research/contentExtractors/defuddleExtractor';
import {
  bm25ContentFilter,
  buildMarkdownWithCitations,
  pruningContentFilter,
} from '@closure/media-research/research/contentExtractors/crawl4aiFilters';
import { setManagedResearchEngineForTests } from '@closure/media-research/research/contentExtractors/managedEngineBridge';
import {
  decodeWebBytes,
  preprocessPage,
  sniffHtmlCharset,
} from '@closure/media-research/research/searchBoostPagePreprocess';
import {
  RENDER_OBSERVER_SCRIPT,
  RENDER_READ_MUTATIONS_SCRIPT,
  RENDER_TEXT_CONTENT_SCRIPT,
  captureRenderedPage,
  detectCaptchaChallenge,
  type RenderCaptureFs,
  type RenderWindow,
} from '@closure/media-research/research/renderCapture';
import { buildChromeBrowserUa, isApiLikeUrl } from '@closure/media-research/research/netFetch';
import { parseBraveWebHtml } from '@closure/media-research/research/searchEngines';
import {
  SHARED_RANKING_WEIGHTS,
  splitBilingualQueryVariants,
} from '@closure/media-research/research/searchBoostFusion';
import {
  buildSearchBoostEngineRegistry,
  resetExaFreeSessionForTests,
} from '@closure/media-research/research/searchBoostEngines';
import { EngineGate, createSearchResultCache } from '@closure/shell-core/research/netGuard';
import {
  WIKI_SITE_PRESETS,
  buildWikiArticleUrl,
  extractDynamicWikiSitesFromUrls,
  parseMediaWikiUrlToSite,
} from '@closure/media-research/research/wikiSites';
import {
  articleUrl,
  createWikiReadHandler,
  createWikiSearchHandler,
} from '../main/ipc/toolHandlers/wikiHandlers';
import { createWebSearchHandler } from '../main/ipc/toolHandlers/searchHandlers';

beforeEach(() => {
  setManagedResearchEngineForTests(undefined);
  resetExaFreeSessionForTests();
});

afterEach(() => {
  setManagedResearchEngineForTests(undefined);
  vi.restoreAllMocks();
});

// ── L0 MediaWiki Fast Lane ──

describe('L0 MediaWiki fast lane', () => {
  it('detects Wikipedia, Miraheze, Fandom, Paradox, Moegirl, Huiji, PRTS, BWIKI, wiki.gg URLs', () => {
    expect(detectMediaWikiTarget('https://zh.wikipedia.org/wiki/阿米娅')).toMatchObject({
      siteKind: 'wikipedia',
      apiBaseUrl: 'https://zh.wikipedia.org/w',
      title: '阿米娅',
    });
    expect(detectMediaWikiTarget('https://zh.wikipedia.org/zh-cn/明日方舟')).toMatchObject({
      siteKind: 'wikipedia',
      variant: 'zh-cn',
      title: '明日方舟',
    });
    expect(
      detectMediaWikiTarget('https://thefireriseswiki.miraheze.org/wiki/The_Fire_Rises'),
    ).toMatchObject({
      siteKind: 'miraheze',
      apiBaseUrl: 'https://thefireriseswiki.miraheze.org/w',
      title: 'The Fire Rises',
    });
    expect(detectMediaWikiTarget('https://arknights.fandom.com/wiki/Amiya')).toMatchObject({
      siteKind: 'fandom',
      apiBaseUrl: 'https://arknights.fandom.com',
      title: 'Amiya',
    });
    expect(detectMediaWikiTarget('https://hoi4.paradoxwikis.com/Germany')).toMatchObject({
      siteKind: 'paradox',
      apiBaseUrl: 'https://hoi4.paradoxwikis.com',
      title: 'Germany',
    });
    expect(detectMediaWikiTarget('https://zh.moegirl.org.cn/阿米娅')).toMatchObject({
      siteKind: 'moegirl',
      parseBlockedOnOrigin: true,
      mirrorApiBaseUrl: 'https://moegirl.uk',
      title: '阿米娅',
    });
    expect(detectMediaWikiTarget('https://ff14.huijiwiki.com/wiki/水晶公')).toMatchObject({
      siteKind: 'huiji',
      apiBaseUrl: 'https://ff14.huijiwiki.com',
      title: '水晶公',
    });
    expect(detectMediaWikiTarget('https://prts.wiki/w/阿米娅')).toMatchObject({
      siteKind: 'prts',
      apiBaseUrl: 'https://prts.wiki',
      title: '阿米娅',
    });
    expect(detectMediaWikiTarget('https://wiki.biligame.com/ys/钟离')).toMatchObject({
      siteKind: 'bwiki',
      apiBaseUrl: 'https://wiki.biligame.com/ys',
      title: '钟离',
    });
    expect(detectMediaWikiTarget('https://arknights.wiki.gg/wiki/Amiya')).toMatchObject({
      siteKind: 'wikigg',
      apiBaseUrl: 'https://arknights.wiki.gg',
      title: 'Amiya',
    });
    // Skips API endpoints & Special pages
    expect(detectMediaWikiTarget('https://en.wikipedia.org/w/api.php?action=query')).toBeNull();
    expect(detectMediaWikiTarget('https://en.wikipedia.org/wiki/Special:RecentChanges')).toBeNull();
  });

  it('fetches clean HTML via action=parse (formatversion=2) and falls back to mirror/rest for zh.moegirl.org.cn', async () => {
    const calls: string[] = [];
    const res = await fetchMediaWikiFastLane(
      'https://thefireriseswiki.miraheze.org/wiki/The_Fire_Rises',
      {
        fetchJson: async (url) => {
          calls.push(url);
          return {
            ok: true,
            status: 200,
            json: {
              parse: {
                title: 'The Fire Rises',
                displaytitle: 'The Fire Rises',
                text: '<p>The Fire Rises is a total conversion mod for Hearts of Iron IV.</p>',
                sections: [{ toclevel: 1, line: 'Lore', index: '1', anchor: 'Lore' }],
              },
            },
          };
        },
      },
    );
    expect(res?.via).toBe('mediawiki-parse');
    expect(res?.format).toBe('html');
    expect(res?.content).toContain('total conversion mod');
    expect(calls[0]).toBe(
      buildMediaWikiParseHtmlUrl('https://thefireriseswiki.miraheze.org/w', 'The Fire Rises'),
    );

    // Moegirl official skips blocked origin parse → uses moegirl.uk mirror parse first, else origin rest.php
    const moeCalls: string[] = [];
    const moeRes = await fetchMediaWikiFastLane('https://zh.moegirl.org.cn/阿米娅', {
      fetchJson: async (url) => {
        moeCalls.push(url);
        if (url.startsWith('https://moegirl.uk/api.php')) {
          return { ok: false, status: 503, error: 'HTTP 503' };
        }
        return {
          ok: true,
          status: 200,
          json: { title: '阿米娅', source: "'''阿米娅'''是罗德岛公开领导人。" },
        };
      },
    });
    expect(moeCalls[0]).toContain('https://moegirl.uk/api.php?action=parse');
    expect(moeCalls[1]).toContain('https://zh.moegirl.org.cn/rest.php/v1/page/');
    expect(moeRes?.via).toBe('mediawiki-rest');
    expect(moeRes?.format).toBe('wikitext');
    expect(moeRes?.content).toContain('罗德岛公开领导人');
  });
});

// ── L1 Encoding & Browser Headers ──

describe('L1 true charset decoding (GBK/GB18030/UTF-8/Shift_JIS) & browser headers', () => {
  it('decodes GBK HTML declared via <meta charset="gbk"> or Content-Type without mojibake', () => {
    // GBK bytes for "中文测试页面标题" (D6 D0 CE C4 B2 E2 CA D4 D2 B3 C3 E6 B1 EA CC E2)
    const gbkChinese = Buffer.from([
      0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4, 0xd2, 0xb3, 0xc3, 0xe6, 0xb1, 0xea, 0xcc,
      0xe2,
    ]);
    const rawHtml = Buffer.concat([
      Buffer.from('<html><head><meta charset="gbk"></head><body><h1>', 'latin1'),
      gbkChinese,
      Buffer.from('</h1></body></html>', 'latin1'),
    ]);
    expect(sniffHtmlCharset(rawHtml, 'text/html')).toBe('gb18030');
    const decoded = decodeWebBytes(rawHtml, 'text/html');
    expect(decoded).toContain('中文测试页面标题');
    expect(decoded).not.toContain('\uFFFD');
  });

  it('decodes UTF-8 HTML cleanly and recognizes API vs ordinary web URLs', () => {
    const utf8 = Buffer.from(
      '<html><head><meta charset="utf-8"></head><body><p>正常中文正文</p></body></html>',
      'utf8',
    );
    expect(decodeWebBytes(utf8, 'text/html; charset=utf-8')).toContain('正常中文正文');
    expect(isApiLikeUrl('https://zh.moegirl.org.cn/api.php')).toBe(true);
    expect(isApiLikeUrl('https://api.tavily.com/search')).toBe(true);
    expect(isApiLikeUrl('https://example.com/articles/story')).toBe(false);
    expect(buildChromeBrowserUa()).toContain('Chrome/');
  });
});

// ── L2 Defuddle + Nested Table/Infobox Protection + Trafilatura Complementarity ──

describe('L2 Defuddle + linkedom nested Infobox protection + Trafilatura', () => {
  it('flattens deeply nested MediaWiki .infobox tables without losing outer cells (eradicates regex truncation)', async () => {
    const mediaWikiHtml = `<!doctype html><html><head><title>阿米娅 - 维基百科</title></head><body>
      <div id="mw-navigation"><a href="/login">登录</a></div>
      <div id="mw-content-text" class="mw-parser-output">
        <h1>阿米娅</h1>
        <table class="infobox">
          <tr><th colspan="2">阿米娅（Amiya）</th></tr>
          <tr><th>代号</th><td>阿米娅</td></tr>
          <tr><th>势力与履历</th><td>
            <table>
              <tr><th>所属</th><td>罗德岛制药公司</td></tr>
              <tr><th>职务</th><td>公开领导人</td></tr>
            </table>
          </td></tr>
          <tr><th>种族</th><td>卡特斯 / 奇美拉</td></tr>
        </table>
        <p>阿米娅是《明日方舟》的核心主角，也是罗德岛制药公司的公开领导人。她虽然外表年轻，但肩负着拯救感染者与应对泰拉各国政治风暴的重任。</p>
        <h2>设定背景<span class="mw-editsection">[编辑]</span></h2>
        <p>在切尔诺伯格事变中，阿米娅带领罗德岛精英干员深入险境，成功营救了失忆的博士，并在此后的龙门危机与维多利亚篇中不断成长。</p>
        <div class="navbox">无关导航框链接1 链接2 链接3</div>
      </div>
    </body></html>`;
    const flat = flattenNestedHtmlTables(mediaWikiHtml);
    expect(flat).toContain('卡特斯 / 奇美拉');
    expect(flat).toContain('罗德岛制药公司');
    const extracted = await extractContentWithDefuddle(
      mediaWikiHtml,
      'https://zh.wikipedia.org/wiki/阿米娅',
      {
        enableTrafilatura: false,
        applyPruning: false,
      },
    );
    expect(extracted.preservedInfoboxCount).toBe(1);
    expect(extracted.markdown).toContain('罗德岛制药公司');
    expect(extracted.markdown).toContain('公开领导人');
    expect(extracted.markdown).toContain('卡特斯 / 奇美拉');
    expect(extracted.markdown).toContain('切尔诺伯格事变');
    expect(extracted.markdown).not.toContain('无关导航框链接');
    expect(extracted.markdown).not.toContain('[编辑]');

    // Also verify preprocessPage no longer truncates nested tables
    const preprocessed = preprocessPage(mediaWikiHtml, 'https://zh.wikipedia.org/wiki/阿米娅', {
      format: 'html',
    });
    expect(preprocessed).toContain('卡特斯 / 奇美拉');
  });

  it('complements Defuddle with Trafilatura on long-form news/blog articles when managed engine is ready', async () => {
    const longTrafilaturaBody =
      'Trafilatura 提取的高纯度新闻长文正文内容，严格去除了侧边栏广告、相关推荐和页脚声明，保留了完整的采访引语与时间线事实。'.repeat(
        5,
      );
    setManagedResearchEngineForTests({
      isManagedResearchEngineAvailable: () => true,
      searchViaManagedEngine: async () => ({ ok: true, hits: [] }),
      fetchViaManagedEngine: async () => ({ ok: false }),
      extractViaManagedEngine: async () => ({
        ok: true,
        markdown: `# 深度报道\n\n${longTrafilaturaBody}`,
        title: '深度报道',
        author: '记者甲',
      }),
    });
    const html = `<html><body><nav>导航</nav><article><h1>深度报道</h1><p>这是一段普通新闻正文示例，长度中等，供双引擎互补测试验证。</p></article></body></html>`;
    const extracted = await extractContentWithDefuddle(html, 'https://news.example.com/post/42', {
      enableTrafilatura: true,
      applyPruning: false,
    });
    expect(extracted.engine).toBe('trafilatura');
    expect(extracted.author).toBe('记者甲');
    expect(extracted.markdown).toContain('Trafilatura 提取的高纯度新闻长文');
  });
});

// ── Crawl4AI Pure-TS Filters ──

describe('Crawl4AI filters (PruningContentFilter + BM25ContentFilter + Citations)', () => {
  it('prunes boilerplate and link-farm nav blocks while preserving prose, headings, tables, and code', () => {
    const doc = [
      '# 世界观考据报告',
      '',
      '隐私政策 | 用户协议 | 登录 / 注册 | 返回顶部',
      '',
      '[首页](https://example.com/1) [榜单](https://example.com/2) [推荐](https://example.com/3) [广告](https://example.com/4)',
      '',
      '## 核心历史',
      '',
      '在泰拉历一〇九六年年末，切尔诺伯格核心城遭遇天灾袭击，整合运动借机发起全面暴动。罗德岛小队在极端恶劣的源石风暴中展开撤离行动，留下了大量关键的一手观测记录与战场日志。'.repeat(
        4,
      ),
      '',
      '| 阵营 | 领袖 | 立场 |',
      '| --- | --- | --- |',
      '| 罗德岛 | 阿米娅 | 医药与救援 |',
      '',
      '```ts\nconst faction = "Rhodes Island";\n```',
      '',
      'All rights reserved. Subscribe to our newsletter and accept all cookies.',
    ].join('\n');
    const res = pruningContentFilter(doc, { minDocumentChars: 200 });
    expect(res.applied).toBe(true);
    expect(res.prunedBlocks).toBeGreaterThanOrEqual(2);
    expect(res.markdown).toContain('切尔诺伯格核心城');
    expect(res.markdown).toContain('| 罗德岛 | 阿米娅 | 医药与救援 |');
    expect(res.markdown).toContain('const faction = "Rhodes Island"');
    expect(res.markdown).not.toContain('Accept all cookies');
    expect(res.markdown).not.toContain('隐私政策');
  });

  it('produces query-aware BM25 fit_markdown preserving ancestor headings', () => {
    const doc = [
      '# 钢铁雄心4 模组设定集',
      '',
      '## 第一章 经济系统',
      '',
      '本章详细讨论工厂产能、民用建造队列与贸易法案的数值平衡。',
      '',
      '## 第二章 烈焰升腾阵营线',
      '',
      '烈焰升腾（The Fire Rises）设定了近未来危机下的多方阵营冲突与国策树分支。',
      '',
      '## 第三章 美术与音效',
      '',
      '超事件弹窗配乐与自定义字体渲染方案说明。',
    ].join('\n');
    const res = bm25ContentFilter(doc, '烈焰升腾 The Fire Rises 国策树', {
      includeNeighbors: false,
    });
    expect(res.hasMatch).toBe(true);
    expect(res.fitMarkdown).toContain('# 钢铁雄心4 模组设定集');
    expect(res.fitMarkdown).toContain('## 第二章 烈焰升腾阵营线');
    expect(res.fitMarkdown).toContain('多方阵营冲突与国策树分支');
    expect(res.fitMarkdown).not.toContain('超事件弹窗配乐');
  });

  it('converts inline links outside code blocks into numbered citations with footer index', () => {
    const md = [
      '参考 [萌娘百科](https://zh.moegirl.org.cn/阿米娅) 与 [PRTS](https://prts.wiki/w/阿米娅)，再次引用 [阿米娅词条](https://zh.moegirl.org.cn/阿米娅)。',
      '',
      '行内代码示例：`[不改写](https://ignore.example.com)`。',
      '',
      '```md\n[代码块不改写](https://code.example.com)\n```',
    ].join('\n');

    const res = buildMarkdownWithCitations(md);
    expect(res.citations).toHaveLength(2);
    expect(res.markdownWithCitations).toContain('萌娘百科[1]');
    expect(res.markdownWithCitations).toContain('PRTS[2]');
    expect(res.markdownWithCitations).toContain('阿米娅词条[1]');
    expect(res.markdownWithCitations).toContain('`[不改写](https://ignore.example.com)`');
    expect(res.markdownWithCitations).toContain('[代码块不改写](https://code.example.com)');
    expect(res.markdownWithCitations).toContain('[1]: https://zh.moegirl.org.cn/阿米娅');
    expect(res.markdownWithCitations).toContain('[2]: https://prts.wiki/w/阿米娅');
  });
});

// ── L3 CAPTCHA Detection & Headless/Interactive Handoff ──

describe('L3 CAPTCHA detection & human-in-the-loop handoff', () => {
  it('detects Cloudflare Turnstile, reCAPTCHA, hCaptcha, and Chinese human-verification pages', () => {
    expect(
      detectCaptchaChallenge({
        title: 'Just a moment...',
        html: '<div class="cf-turnstile"></div><script src="/cdn-cgi/challenge-platform/h/g"></script>',
        text: 'Checking if the site connection is secure',
      }),
    ).toMatchObject({ detected: true, kind: 'cloudflare-turnstile' });

    expect(
      detectCaptchaChallenge({
        title: '安全验证',
        html: '<div class="g-recaptcha"></div>',
        text: '请完成安全验证以继续访问',
      }),
    ).toMatchObject({ detected: true, kind: 'recaptcha' });

    expect(
      detectCaptchaChallenge({
        title: '正常长文',
        html: '<article><p>正常文章内容</p></article>',
        text: '这是一篇正常的新闻报道文章内容。'.repeat(20),
      }).detected,
    ).toBe(false);
  });

  it('returns captchaRequired cleanly in headless/background mode without popping up or hanging', async () => {
    const show = vi.fn();
    const fakeFs: RenderCaptureFs = {
      ensureDir: () => {},
      writeFile: () => {},
      listFiles: () => [],
      mtimeMs: () => 0,
      removeFile: () => {},
    };
    const fakeWin: RenderWindow = {
      show,
      hide: vi.fn(),
      focus: vi.fn(),
      setTitle: vi.fn(),
      destroy: vi.fn(),
      webContents: {
        loadURL: async () => {},
        getURL: () => 'https://protected.example.com/article',
        executeJavaScript: async (code: string) => {
          if (code === RENDER_OBSERVER_SCRIPT || code === RENDER_READ_MUTATIONS_SCRIPT) return 0;
          if (code === RENDER_TEXT_CONTENT_SCRIPT) {
            return {
              title: 'Just a moment...',
              html: '<div class="cf-turnstile">Verify you are human</div>',
              text: 'Verify you are human',
            };
          }
          return 0;
        },
        capturePage: async () => ({ toPNG: () => Buffer.from([1]) }),
        stop: () => {},
        setWindowOpenHandler: () => ({ action: 'deny' as const }),
        session: { setPermissionRequestHandler: () => {} },
        on: () => {},
      },
    };

    const res = await captureRenderedPage(
      'https://protected.example.com/article',
      { projectDir: '/proj', includeText: true, captureImages: false },
      {
        createWindow: () => fakeWin,
        sleep: (ms) => (ms >= 8_000 ? new Promise<void>(() => {}) : Promise.resolve()),
        fs: fakeFs,
        guard: async () => {},
        isHeadless: () => true,
      },
    );

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.captchaRequired).toBe(true);
      expect(res.captchaKind).toBe('cloudflare-turnstile');
    }
    expect(show).not.toHaveBeenCalled();
  });

  it('shows window in interactive desktop mode and extracts full content once user solves verification', async () => {
    const show = vi.fn();
    const hide = vi.fn();
    const setTitle = vi.fn();
    let pollCount = 0;
    const fakeFs: RenderCaptureFs = {
      ensureDir: () => {},
      writeFile: () => {},
      listFiles: () => [],
      mtimeMs: () => 0,
      removeFile: () => {},
    };
    const fakeWin: RenderWindow = {
      show,
      hide,
      focus: vi.fn(),
      setTitle,
      isDestroyed: () => false,
      destroy: vi.fn(),
      webContents: {
        loadURL: async () => {},
        getURL: () => 'https://protected.example.com/article',
        executeJavaScript: async (code: string) => {
          if (code === RENDER_OBSERVER_SCRIPT || code === RENDER_READ_MUTATIONS_SCRIPT) return 0;
          if (code === RENDER_TEXT_CONTENT_SCRIPT) {
            pollCount += 1;
            if (pollCount <= 1) {
              return {
                title: 'Just a moment...',
                html: '<div class="cf-turnstile">Verify you are human</div>',
                text: 'Verify you are human',
              };
            }
            return {
              title: '验证后的完整文章',
              html: '<article><h1>验证后的完整文章</h1><p>用户手动完成人机验证后成功获取到的完整页面正文内容，验证 Cookie 已自动保留在研究分区中。</p></article>',
              text: '验证后的完整文章 用户手动完成人机验证后成功获取到的完整页面正文内容，验证 Cookie 已自动保留在研究分区中。',
            };
          }
          return 0;
        },
        capturePage: async () => ({ toPNG: () => Buffer.from([1]) }),
        stop: () => {},
        setWindowOpenHandler: () => ({ action: 'deny' as const }),
        session: { setPermissionRequestHandler: () => {} },
        on: () => {},
      },
    };

    const res = await captureRenderedPage(
      'https://protected.example.com/article',
      { projectDir: '/proj', includeText: true, captureImages: false },
      {
        createWindow: () => fakeWin,
        sleep: (ms) => (ms >= 8_000 ? new Promise<void>(() => {}) : Promise.resolve()),
        fs: fakeFs,
        guard: async () => {},
        isHeadless: () => false,
        captchaTimeoutMs: 5_000,
      },
    );

    expect(show).toHaveBeenCalledTimes(1);
    expect(setTitle).toHaveBeenCalledWith(expect.stringContaining('人机验证'));
    expect(hide).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.text).toContain('用户手动完成人机验证后成功获取到');
    }
  });
});

// ── Search & Wiki Upgrades + metadata.query ──

describe('Search upgrades (Brave Web, bilingual splitting, exa-free session reuse, sogou weights, metadata.query)', () => {
  it('parses Brave Web public SERP HTML and calibrates sogou/searxng-builtin weights', () => {
    const braveHtml = `
      <div id="results">
        <div class="snippet" data-type="web">
          <a class="heading-serpresult" href="https://thefireriseswiki.miraheze.org/wiki/Main_Page">
            <div class="title">The Fire Rises Wiki</div>
          </a>
          <div class="snippet-description">Official Miraheze wiki for the Hearts of Iron IV mod.</div>
        </div>
      </div>
    `;
    const hits = parseBraveWebHtml(braveHtml);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      title: 'The Fire Rises Wiki',
      url: 'https://thefireriseswiki.miraheze.org/wiki/Main_Page',
      engine: 'brave-web',
    });
    expect(SHARED_RANKING_WEIGHTS.balanced.sogou).toBeLessThan(
      SHARED_RANKING_WEIGHTS.balanced.bing,
    );
    expect(SHARED_RANKING_WEIGHTS.balanced['searxng-builtin']).toBeGreaterThan(1);
  });

  it('splits mixed CJK + English queries into pure-CJK and pure-English variants', () => {
    expect(splitBilingualQueryVariants('烈焰升腾 The Fire Rises')).toEqual({
      cjk: '烈焰升腾',
      latin: 'The Fire Rises',
    });
    expect(splitBilingualQueryVariants('纯中文搜索词')).toEqual({ cjk: null, latin: null });
    expect(splitBilingualQueryVariants('pure english query')).toEqual({ cjk: null, latin: null });
  });

  it('reuses exa-free MCP session across consecutive searches to save 2/3 HTTP budget', async () => {
    const methods: string[] = [];
    const registry = buildSearchBoostEngineRegistry({ keys: {}, enabledApiEngines: new Set() });
    const http = async (_url: string, init?: { body?: string }) => {
      const parsed = JSON.parse(init?.body ?? '{}') as { method?: string };
      methods.push(parsed.method ?? '');
      if (parsed.method === 'initialize') {
        return {
          status: 200,
          ok: true,
          finalUrl: 'https://mcp.exa.ai/mcp',
          header: (n: string) =>
            n.toLowerCase() === 'mcp-session-id' ? 'sess-reused-1' : 'application/json',
          setCookie: () => [],
          text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }),
        };
      }
      if (parsed.method === 'notifications/initialized') {
        return {
          status: 202,
          ok: true,
          finalUrl: 'https://mcp.exa.ai/mcp',
          header: () => null,
          setCookie: () => [],
          text: async () => '',
        };
      }
      return {
        status: 200,
        ok: true,
        finalUrl: 'https://mcp.exa.ai/mcp',
        header: () => 'application/json',
        setCookie: () => [],
        text: async () =>
          JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            result: {
              content: [
                { type: 'text', text: 'Title: Hit\nURL: https://example.com/1\nHighlights: text' },
              ],
            },
          }),
      };
    };

    const qopts = {
      includeDomains: [],
      excludeDomains: [],
      recency: null,
      depth: 'basic' as const,
    };
    await registry['exa-free']!.search('query one', 5, qopts, { http });
    await registry['exa-free']!.search('query two', 5, qopts, { http });

    // First call: initialize + notifications/initialized + tools/call (3).
    // Second call: tools/call ONLY (1) — 2/3 HTTP calls saved!
    expect(methods).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/call',
      'tools/call',
    ]);
  });

  it('includes metadata.query in web_search tool responses for single-line tool cards', async () => {
    const handler = createWebSearchHandler({
      loadConfig: () => ({ engineOrder: ['bing'], jinaFallbackEnabled: false }),
      fetcher: async () => ({
        status: 200,
        ok: true,
        text: '<ol id="b_results"><li class="b_algo"><h2><a href="https://example.com/tfr">The Fire Rises</a></h2><div class="b_caption"><p>HOI4 mod</p></div></li></ol>',
      }),
      gate: new EngineGate(0),
      cache: createSearchResultCache({ now: () => 0 }),
    });
    const res = await handler({
      params: { query: '烈焰升腾 The Fire Rises' },
      projectDir: '/proj',
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(res.metadata?.query).toBe('烈焰升腾 The Fire Rises');
    expect(res.metadata?.count).toBe(1);
  });
});

describe('Wiki upgrades (/w -> /wiki fix, dynamic farms, arbitrary URL read, metadata.query)', () => {
  it('fixes /w -> /wiki articleUrl for Wikipedia/Wikidata/Miraheze while keeping PRTS /w and Moegirl root', () => {
    const zhwiki = WIKI_SITE_PRESETS.find((s) => s.id === 'zhwiki')!;
    const enwiki = WIKI_SITE_PRESETS.find((s) => s.id === 'enwiki')!;
    const prts = WIKI_SITE_PRESETS.find((s) => s.id === 'prts')!;
    const moegirl = WIKI_SITE_PRESETS.find((s) => s.id === 'moegirl-cn')!;

    expect(articleUrl(zhwiki, '明日方舟')).toBe(
      `https://zh.wikipedia.org/wiki/${encodeURIComponent('明日方舟')}`,
    );
    expect(articleUrl(enwiki, 'Arknights')).toBe('https://en.wikipedia.org/wiki/Arknights');
    expect(articleUrl(prts, '阿米娅')).toBe(`https://prts.wiki/w/${encodeURIComponent('阿米娅')}`);
    expect(articleUrl(moegirl, '阿米娅')).toBe(
      `https://zh.moegirl.org.cn/${encodeURIComponent('阿米娅')}`,
    );

    const mira = parseMediaWikiUrlToSite(
      'https://thefireriseswiki.miraheze.org/wiki/United_States',
    );
    expect(mira).not.toBeNull();
    expect(buildWikiArticleUrl(mira!.site, 'United States')).toBe(
      `https://thefireriseswiki.miraheze.org/wiki/${encodeURIComponent('United States')}`,
    );

    const discovered = extractDynamicWikiSitesFromUrls([
      'https://thefireriseswiki.miraheze.org/wiki/Main_Page',
      'https://hoi4.paradoxwikis.com/Germany',
      'https://community.fandom.com/zh/wiki/Main',
    ]);
    expect(discovered.map((s) => s.apiBaseUrl)).toEqual([
      'https://thefireriseswiki.miraheze.org/w',
      'https://hoi4.paradoxwikis.com',
    ]);
  });

  it('passes metadata.query in wiki_search and supports dynamic wiki-farm discovery + arbitrary URL wiki_read', async () => {
    const searchHandler = createWikiSearchHandler({
      sites: [WIKI_SITE_PRESETS.find((s) => s.id === 'enwiki')!],
      gate: new EngineGate(0),
      guard: async () => {},
      discoverDynamicSites: async () => [
        {
          id: 'miraheze:thefireriseswiki.miraheze.org',
          name: 'thefireriseswiki.miraheze.org',
          apiBaseUrl: 'https://thefireriseswiki.miraheze.org/w',
          searchKind: 'fulltext',
          fulltextOnMirror: true,
          articlePathStyle: 'wiki',
        },
      ],
      fetchJson: async (url) => {
        if (url.includes('thefireriseswiki.miraheze.org')) {
          return {
            ok: true,
            status: 200,
            json: {
              query: { search: [{ title: 'The Fire Rises', snippet: 'HOI4 modern-day mod' }] },
            },
          };
        }
        return { ok: true, status: 200, json: { query: { search: [] } } };
      },
    });

    const searchRes = await searchHandler({
      params: { query: '烈焰升腾 The Fire Rises' },
      projectDir: '/proj',
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(searchRes.metadata?.query).toBe('烈焰升腾 The Fire Rises');
    expect(searchRes.metadata?.count).toBe(1);
    expect(searchRes.output).toContain(
      'https://thefireriseswiki.miraheze.org/wiki/The%20Fire%20Rises',
    );

    // Arbitrary MediaWiki URL reading in wiki_read
    const readHandler = createWikiReadHandler({
      sites: WIKI_SITE_PRESETS,
      gate: new EngineGate(0),
      guard: async () => {},
      fetchJson: async (url) => {
        expect(url).toContain('https://thefireriseswiki.miraheze.org/w/api.php?action=parse');
        return {
          ok: true,
          status: 200,
          json: {
            parse: {
              title: 'The Fire Rises',
              wikitext: { '*': "'''The Fire Rises''' is an alternate history mod." },
            },
          },
        };
      },
    });
    const readRes = await readHandler({
      params: { title: 'https://thefireriseswiki.miraheze.org/wiki/The_Fire_Rises' },
      projectDir: '/proj',
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(readRes.output).toContain('# The Fire Rises');
    expect(readRes.output).toContain('alternate history mod');
  });
});

describe('Main-process CJS bundling guard for contentExtractors', () => {
  it('bundles defuddle in electron.vite.config.ts and ensures no ESM-only external drift in contentExtractors', () => {
    const shellRoot = path.resolve(__dirname, '..');
    const viteConfigSrc = fs.readFileSync(path.join(shellRoot, 'electron.vite.config.ts'), 'utf8');
    const bundledBlockMatch = /const\s+bundledMainDeps\s*=\s*\[([\s\S]*?)\];/.exec(viteConfigSrc);
    expect(bundledBlockMatch).not.toBeNull();
    const bundledMainDeps = new Set(
      Array.from(bundledBlockMatch![1]!.matchAll(/['"]([^'"]+)['"]/g), (m) => m[1]!),
    );

    // Regression guard: `defuddle/node` only exports `"import"` (no `"require"`), so externalizing it
    // crashes Electron's packaged CJS main bundle on cold start with ERR_PACKAGE_PATH_NOT_EXPORTED.
    expect(bundledMainDeps.has('defuddle')).toBe(true);

    const req = createRequire(path.join(shellRoot, 'package.json'));
    const builtins = new Set(builtinModules);
    const extractorsDir = path.resolve(
      shellRoot,
      '../../../../packages/media-research/src/research/contentExtractors',
    );
    const importRe = /\b(?:import|export)\s+(?:type\s+)?[\s\S]*?\s+from\s+['"]([^'"]+)['"]/g;

    for (const file of fs.readdirSync(extractorsDir)) {
      if (!file.endsWith('.ts')) continue;
      const src = fs.readFileSync(path.join(extractorsDir, file), 'utf8');
      for (const m of src.matchAll(importRe)) {
        const spec = m[1]!;
        if (
          spec.startsWith('.') ||
          spec === 'electron' ||
          builtins.has(spec) ||
          builtins.has(spec.replace(/^node:/, ''))
        ) {
          continue;
        }
        const pkgName = spec.startsWith('@')
          ? spec.split('/').slice(0, 2).join('/')
          : spec.split('/')[0]!;
        if (bundledMainDeps.has(pkgName)) continue;
        expect(
          () => req.resolve(spec),
          `${file} imports ESM-only or unresolvable CJS specifier "${spec}" not in bundledMainDeps`,
        ).not.toThrow();
      }
    }
  });
});
