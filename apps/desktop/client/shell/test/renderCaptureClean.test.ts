import { parse as parseHtmlDom } from 'node-html-parser';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { setProxy, warn, info } = vi.hoisted(() => ({
  setProxy: vi.fn().mockResolvedValue(undefined),
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/home') },
  dialog: {},
  BrowserWindow: vi.fn(),
  session: {
    defaultSession: { setProxy },
    fromPartition: vi.fn(() => ({
      setProxy,
      webRequest: { onBeforeRequest: vi.fn() },
      cookies: { get: vi.fn(async () => []) },
    })),
  },
  net: { fetch: vi.fn() },
}));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn, info }) }));

import {
  RENDER_OBSERVER_SCRIPT,
  RENDER_READ_MUTATIONS_SCRIPT,
  RENDER_TEXT_CONTENT_SCRIPT,
  captureRenderedPage,
  extractCleanRenderedText,
  type RenderCaptureFs,
  type RenderWindow,
} from '@closure/media-research/research/renderCapture';
import { preprocessPage } from '@closure/media-research/research/searchBoostPagePreprocess';
import {
  SearchBoostPageError,
  createSearchBoostPageCache,
  windowPageResult,
} from '@closure/media-research/research/searchBoostPageService';
import { createWebFetchHandler, looksLikeSpaShell } from '../main/ipc/toolHandlers/fetchHandlers';
import {
  createSogouHtmlAdapter,
  looksLikeSogouCaptcha,
  parseSogouHtml,
  unwrapSogouUrl,
} from '@closure/media-research/research/searchEngines';
import { buildSearchBoostEngineRegistry } from '@closure/media-research/research/searchBoostEngines';
import type { SearchBoostHttpFn } from '@closure/media-research/research/searchBoostEngines';

describe('renderCapture <script>/<style> pollution fix + Markdown extraction', () => {
  it('RENDER_TEXT_CONTENT_SCRIPT clones body and removes script/style/noscript/template/svg/iframe while keeping display:none text', () => {
    const rawBodyHtml = `
      <script>window.__SECRET_TOKEN = "DO_NOT_LEAK_JS_SOURCE";</script>
      <style>.hero { background: #123456; content: "DO_NOT_LEAK_CSS"; }</style>
      <noscript>DO_NOT_LEAK_NOSCRIPT</noscript>
      <template><p>DO_NOT_LEAK_TEMPLATE</p></template>
      <svg><text>DO_NOT_LEAK_SVG</text></svg>
      <iframe src="https://ads.example.com">DO_NOT_LEAK_IFRAME</iframe>
      <article>
        <h1>动态渲染标题</h1>
        <p>这是客户端渲染后的<strong>真实正文</strong>段落。</p>
        <div style="display:none">折叠块内的隐藏设定补充。</div>
      </article>
    `;

    // Build a minimal DOM tree backing document.body.cloneNode(true) so the exact
    // injected RENDER_TEXT_CONTENT_SCRIPT IIFE executes verbatim in Node.
    const makeDomElement = (html: string) => {
      const root = parseHtmlDom(`<body>${html}</body>`);
      const body = root.querySelector('body')!;
      return {
        cloneNode: () => {
          const clonedRoot = parseHtmlDom(`<body>${body.innerHTML}</body>`);
          const clonedBody = clonedRoot.querySelector('body')!;
          return {
            querySelectorAll: (selector: string) =>
              clonedBody.querySelectorAll(selector).map((el) => ({ remove: () => el.remove() })),
            get innerHTML() {
              return clonedBody.innerHTML;
            },
            get textContent() {
              return clonedBody.text;
            },
          };
        },
      };
    };

    const runScript = new Function('document', `return ${RENDER_TEXT_CONTENT_SCRIPT};`) as (doc: {
      body: ReturnType<typeof makeDomElement>;
    }) => { html: string; text: string };
    const payload = runScript({ body: makeDomElement(rawBodyHtml) });

    expect(payload.html).not.toContain('DO_NOT_LEAK');
    expect(payload.text).not.toContain('DO_NOT_LEAK');
    expect(payload.text).toContain('折叠块内的隐藏设定补充');

    const cleaned = extractCleanRenderedText(payload, 'https://example.com/post');
    expect(cleaned).toContain('# 动态渲染标题');
    expect(cleaned).toContain('**真实正文**');
    expect(cleaned).toContain('折叠块内的隐藏设定补充');
    expect(cleaned).not.toContain('DO_NOT_LEAK');
  });

  it('captureRenderedPage supports captureImages:false without touching research-media disk', async () => {
    const ensureDir = vi.fn();
    const writeFile = vi.fn();
    const fakeFs: RenderCaptureFs = {
      ensureDir,
      writeFile,
      listFiles: () => [],
      mtimeMs: () => 0,
      removeFile: () => {},
    };
    const fakeWin: RenderWindow = {
      webContents: {
        loadURL: async () => {},
        getURL: () => 'https://example.com/spa',
        executeJavaScript: async (code: string) => {
          if (code === RENDER_OBSERVER_SCRIPT || code === RENDER_READ_MUTATIONS_SCRIPT) return 0;
          if (code === RENDER_TEXT_CONTENT_SCRIPT) {
            return {
              html: '<main><h1>SPA 页面标题</h1><p>渲染完成后的正文内容。</p></main>',
              text: 'SPA 页面标题 渲染完成后的正文内容。',
            };
          }
          throw new Error(`unexpected script: ${code}`);
        },
        capturePage: async () => {
          throw new Error('capturePage must not run when captureImages === false');
        },
        stop: () => {},
        setWindowOpenHandler: () => {},
        session: { setPermissionRequestHandler: () => {} },
        on: () => {},
      },
      destroy: () => {},
    };

    const res = await captureRenderedPage(
      'https://example.com/spa',
      { projectDir: '/proj', includeText: true, captureImages: false },
      {
        createWindow: () => fakeWin,
        sleep: (ms) => (ms >= 8_000 ? new Promise<void>(() => {}) : Promise.resolve()),
        fs: fakeFs,
        guard: async () => {},
      },
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.images).toEqual([]);
      expect(res.text).toContain('# SPA 页面标题');
      expect(res.text).toContain('渲染完成后的正文内容');
    }
    expect(ensureDir).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });
});

describe('searchBoostPagePreprocess main-content denoising', () => {
  it('strips outer <nav>/<footer>/<aside> when <article>/<main> has >= 200 chars, while keeping short posts intact', () => {
    const longArticleBody =
      '这是一段充实的深度调查正文，包含超过两百个有效字符的详细世界观设定与考据事实。'.repeat(8);
    const noisyPage = `
      <html><body>
        <nav><a href="/login">顶部导航登录入口垃圾噪音</a></nav>
        <aside>侧边栏热门榜单推荐噪音</aside>
        <article>
          <h1>核心设定考据</h1>
          <p>${longArticleBody}</p>
          <aside>文章内部的补充注释应当保留</aside>
        </article>
        <footer>底部版权备案与友情链接噪音</footer>
      </body></html>
    `;
    const cleaned = preprocessPage(noisyPage, 'https://example.com/article', { format: 'html' });
    expect(cleaned).toContain('# 核心设定考据');
    expect(cleaned).toContain('深度调查正文');
    expect(cleaned).toContain('文章内部的补充注释应当保留');
    expect(cleaned).not.toContain('顶部导航登录入口垃圾噪音');
    expect(cleaned).not.toContain('侧边栏热门榜单推荐噪音');
    expect(cleaned).not.toContain('底部版权备案与友情链接噪音');

    // Short post (< 200 chars in <article>) must NOT drop surrounding context
    const shortPost = `
      <html><body>
        <nav><a href="/docs/api">关键短页导航</a></nav>
        <article><p>简短公告：明日停机维护两小时。</p></article>
      </body></html>
    `;
    const shortCleaned = preprocessPage(shortPost, 'https://example.com/short', { format: 'html' });
    expect(shortCleaned).toContain('关键短页导航');
    expect(shortCleaned).toContain('简短公告：明日停机维护两小时');
  });
});

describe('web_fetch automatic hidden BrowserWindow SPA fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('looksLikeSpaShell distinguishes empty/JS-gate shells from focusMiss on rich pages', () => {
    expect(looksLikeSpaShell({ sourceTotalChars: 12, content: 'Loading...' })).toBe(true);
    expect(
      looksLikeSpaShell({
        sourceTotalChars: 120,
        content: 'You need to enable JavaScript to run this app.',
      }),
    ).toBe(true);
    expect(
      looksLikeSpaShell({
        sourceTotalChars: 1_200,
        content: '',
        focusMiss: true,
      }),
    ).toBe(false);
  });

  it('automatically falls back to capturePage when static HTML is an SPA shell or throws empty, and NEVER on SSRF block', async () => {
    const captureCalls: string[] = [];
    const captureStub = vi.fn(async (targetUrl: string) => {
      captureCalls.push(targetUrl);
      return {
        ok: true as const,
        text: '# 动态加载完成\n\n这是由隐藏 BrowserWindow 渲染出的完整 SPA 正文内容，包含充足的段落细节与设定资料。',
        images: [],
        notes: [],
      };
    });

    // Case 1: static HTML returns a tiny "<div id=app>Loading...</div>" shell (< 80 chars)
    const spaShellRead = windowPageResult(
      {
        requestedUrl: 'https://spa.example.com/doc',
        finalUrl: 'https://spa.example.com/doc',
        via: 'origin',
        kind: 'html',
        contentType: 'text/html',
        content: 'Loading...',
        sourceTotalChars: 10,
        filteredByFocus: false,
        focusMiss: false,
        cacheHit: false,
        compatibilityRetry: false,
        fetchedAt: '2026-11-15T00:00:00.000Z',
        tookMs: 5,
        rawBody: '<html><body><div id="app">Loading...</div></body></html>',
      },
      0,
      16_000,
    );

    const handler = createWebFetchHandler({
      loadConfig: () => ({ searxngLocalhostProbe: false, jinaFallbackEnabled: false }),
      guard: async () => {},
      readPage: async () => spaShellRead,
      capturePage: captureStub,
      pageDeps: {
        cache: createSearchBoostPageCache(),
        hasSessionCookies: async () => false,
        guard: async () => {},
      },
    });

    const spaResult = await handler({
      params: { url: 'https://spa.example.com/doc' },
      projectDir: '/proj',
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(captureCalls).toEqual(['https://spa.example.com/doc']);
    expect(spaResult.metadata).toMatchObject({ via: 'render-fallback', kind: 'html' });
    expect(spaResult.output).toContain('# 动态加载完成');
    expect(spaResult.output).toContain('完整 SPA 正文内容');

    // Case 2: static HTML throws SearchBoostPageError('empty') -> still recovers via capturePage
    const emptyErrHandler = createWebFetchHandler({
      loadConfig: () => ({}),
      guard: async () => {},
      readPage: async () => {
        throw new SearchBoostPageError('empty', '无可提取正文', false);
      },
      capturePage: captureStub,
      pageDeps: {
        cache: createSearchBoostPageCache(),
        hasSessionCookies: async () => false,
        guard: async () => {},
      },
    });
    const recovered = await emptyErrHandler({
      params: { url: 'https://spa.example.com/empty-shell' },
      projectDir: '/proj',
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(recovered.metadata).toMatchObject({ via: 'render-fallback' });
    expect(recovered.output).toContain('完整 SPA 正文内容');

    // Case 3: SSRF blocked error MUST NEVER invoke capturePage
    captureStub.mockClear();
    const blockedHandler = createWebFetchHandler({
      loadConfig: () => ({}),
      readPage: async () => {
        throw new SearchBoostPageError('blocked', '目标内网地址已被拦截', true);
      },
      capturePage: captureStub,
    });
    const blockedRes = await blockedHandler({
      params: { url: 'http://127.0.0.1:9999/secret' },
      projectDir: '/proj',
      sessionId: 's1',
      abort: new AbortController().signal,
    });
    expect(blockedRes.metadata).toMatchObject({ blocked: true });
    expect(blockedRes.output).toContain('「设置 → 联网研究」');
    expect(captureStub).not.toHaveBeenCalled();
  });
});

describe('Domestic search resilience: Bing cn.bing.com fallback + Sogou free engine', () => {
  it('bing provider automatically falls back to cn.bing.com when www.bing.com is blocked or empty', async () => {
    const registry = buildSearchBoostEngineRegistry({
      keys: {},
      enabledApiEngines: new Set(),
    });
    const requestedUrls: string[] = [];
    const http: SearchBoostHttpFn = async (url) => {
      requestedUrls.push(url);
      if (url.includes('www.bing.com')) {
        return {
          status: 503,
          ok: false,
          finalUrl: url,
          headers: new Headers(),
          header: () => null,
          setCookie: () => [],
          text: async () => '',
        };
      }
      return {
        status: 200,
        ok: true,
        finalUrl: url,
        headers: new Headers({ 'content-type': 'text/html' }),
        header: () => 'text/html',
        setCookie: () => [],
        text: async () =>
          `<html><body><ol id="b_results"><li class="b_algo"><h2><a href="https://cn.example.com/ark">明日方舟设定集</a></h2><div class="b_caption"><p>国内必应回退命中</p></div></li></ol></body></html>`,
      };
    };

    const hits = await registry.bing.search(
      '明日方舟',
      5,
      { includeDomains: [], excludeDomains: [], recency: null, depth: 'basic' },
      { http },
    );
    expect(requestedUrls).toHaveLength(2);
    expect(requestedUrls[0]).toContain('https://www.bing.com/search');
    expect(requestedUrls[1]).toContain('https://cn.bing.com/search');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      title: '明日方舟设定集',
      url: 'https://cn.example.com/ark',
      snippet: '国内必应回退命中',
    });
  });

  it('Sogou parser & adapter extract vrwrap/rb hits, skip sponsored ads, unwrap redirect URLs, and detect antispider captcha', async () => {
    expect(unwrapSogouUrl('/link?url=hedJjaC291')).toBe(
      'https://www.sogou.com/link?url=hedJjaC291',
    );
    expect(
      unwrapSogouUrl(
        'https://www.sogou.com/link?url=https%3A%2F%2Fbaike.baidu.com%2Fitem%2FClosure',
      ),
    ).toBe('https://baike.baidu.com/item/Closure');
    expect(
      looksLikeSogouCaptcha('<html><div class="verify-page"><img id="seccodeImage"/></div></html>'),
    ).toBe(true);

    const sogouSerp = `
      <html><body><div class="results">
        <div class="vrwrap sponsored"><h3 class="vr-title"><a href="https://www.sogou.com/bill_ad">广告推广</a></h3></div>
        <div class="vrwrap">
          <h3 class="vr-title"><a href="/link?url=https%3A%2F%2Fbaike.baidu.com%2Fitem%2F%E7%BD%97%E5%BE%B7%E5%B2%9B">罗德岛 - 百度百科</a></h3>
          <div class="str-text-info">罗德岛制药公司是游戏中的核心组织。</div>
        </div>
        <div class="rb">
          <h3 class="pt"><a href="/link?url=abc123token">泰拉世界编年史</a></h3>
          <div class="ft">详尽的时间线考据。</div>
        </div>
      </div></body></html>
    `;
    const parsed = parseSogouHtml(sogouSerp);
    expect(parsed).toEqual([
      {
        title: '罗德岛 - 百度百科',
        url: 'https://baike.baidu.com/item/罗德岛',
        snippet: '罗德岛制药公司是游戏中的核心组织。',
        engine: 'sogou',
      },
      {
        title: '泰拉世界编年史',
        url: 'https://www.sogou.com/link?url=abc123token',
        snippet: '详尽的时间线考据。',
        engine: 'sogou',
      },
    ]);

    const adapter = createSogouHtmlAdapter(async (url) => ({
      status: 200,
      ok: true,
      finalUrl: url,
      text: sogouSerp,
    }));
    const adapterHits = await adapter.search('罗德岛', new AbortController().signal);
    expect(adapterHits).toHaveLength(2);
  });
});
