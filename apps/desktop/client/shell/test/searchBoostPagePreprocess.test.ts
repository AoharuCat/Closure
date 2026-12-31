/**
 * SearchBoost page preprocess tests (10-11 fetch child).
 *
 * Deterministic HTML fixtures — the SAME fixture set the 2026-10-11 research
 * used against Turndown 7.2.4 — locking the ported upstream cleanup
 * (page-preprocess.js) plus the Closure patches (language hint, emphasis,
 * MoeSkin pre-unpack, raw MIME family helpers). Where the research measured
 * upstream vs the previous Turndown behavior, both engines run on the same
 * fixture and the comparison is asserted (adoption evidence, not just output
 * shape).
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ net: { fetch: vi.fn() } }));

import {
  binaryBodyReason,
  countWords,
  isPlausibleText,
  looksBinaryType,
  looksLikeHtml,
  looksLikePdf,
  preprocessPage,
  undecodableShare,
  unpackMoeSkinTemplate,
} from '@closure/media-research/research/searchBoostPagePreprocess';
import { htmlToMarkdown } from '../main/ipc/toolHandlers/fetchHandlers';

const BASE = 'https://example.com/docs/page';

// ── Fixtures (2026-10-11 research set, same inputs for both engines) ──

const ARTICLE = `<html><head><title>明日方舟</title><style>body{color:red}</style></head><body>
<h1>明日方舟世界观</h1>
<p>罗德岛是泰拉世界的医药公司。</p>
<p>源石技艺贯穿整个泰拉文明。</p>
</body></html>`;

const NOISE = `<html><body>
<nav><a href="/api">API 文档</a></nav>
<script>tracking()</script>
<style>.ad{display:none}</style>
<img src="https://pixel.example/t.gif" width="1" height="1" alt="track">
<iframe src="https://ad.doubleclick.net/x" width="300" height="250"></iframe>
<iframe src="https://docs.example/embed" title="演示"></iframe>
<div class="ad">促销促销促销</div>
<p>正文事实段落。</p>
</body></html>`;

const CODE_LINK_TABLE = `<html><body>
<p>见 <a href="../guide/intro.html">入门指南</a> 与 <img src="/img/a.png" alt="示意图">。</p>
<pre><code class="language-ts">const x: number = 1;</code></pre>
<table><tr><th>引擎</th><th>类型</th></tr><tr><td>bing</td><td>HTML</td></tr></table>
<p><strong>重要</strong>与<em>次要</em>标注。</p>
</body></html>`;

const LONG_PAGE = `<html><body>${Array.from({ length: 1600 }, (_, i) => `<p>第 ${i} 段：内容行。</p>`).join('\n')}</body></html>`;

const MOE_SKIN = `<html><body><div><template id="MOE_SKIN_TEMPLATE_BODYCONTENT"><p>阿米娅是罗德岛的领袖。</p><template id="inner"><p>嵌套正文也保留。</p></template></template></div></body></html>`;

// ── Ordinary article: both engines keep the facts ──

describe('preprocessPage — ordinary article (adoption comparison vs Turndown)', () => {
  it('keeps heading + every fact paragraph (upstream)', () => {
    const out = preprocessPage(ARTICLE, BASE, { format: 'html' });
    expect(out).toContain('# 明日方舟世界观');
    expect(out).toContain('罗德岛是泰拉世界的医药公司。');
    expect(out).toContain('源石技艺贯穿整个泰拉文明。');
  });

  it('same fixture under the previous Turndown path keeps the same facts (parity evidence)', () => {
    const turndown = htmlToMarkdown(ARTICLE);
    expect(turndown).toContain('明日方舟世界观');
    expect(turndown).toContain('罗德岛是泰拉世界的医药公司。');
    // Both engines retain the facts — the adoption choice is NOT a fact loss.
  });
});

// ── Noise: script/style/pixels/ad-iframes dropped; nav API fact KEPT ──

describe('preprocessPage — noise handling (upstream vs Turndown comparison)', () => {
  const up = preprocessPage(NOISE, BASE, { format: 'html' });
  const td = htmlToMarkdown(NOISE);

  it('drops script/style/1×1 pixel; known ad-host iframe becomes nothing', () => {
    expect(up).not.toContain('tracking()');
    expect(up).not.toContain('.ad{');
    expect(up).not.toContain('track');
    expect(up.toLowerCase()).not.toContain('doubleclick');
  });

  it('non-ad iframe keeps its title as evidence (upstream keeps embed label)', () => {
    expect(up).toContain('演示');
  });

  it('NAV API FACT SURVIVES upstream but Turndown drops nav — the documented adoption reason', () => {
    expect(up).toContain('API 文档');
    expect(td).not.toContain('API 文档'); // Turndown removed nav entirely
  });

  it('generic ad-div text is NOT removed (documented limitation — no generic ad detector)', () => {
    expect(up).toContain('促销促销促销');
  });
});

// ── Code/link/table/emphasis — Closure patches over upstream ──

describe('preprocessPage — code/link/table + Closure language/emphasis patches', () => {
  const out = preprocessPage(CODE_LINK_TABLE, BASE, { format: 'html' });

  it('resolves relative links/images to absolute URLs (upstream behavior; Turndown did not)', () => {
    // ../guide/intro.html against https://example.com/docs/page → /guide/intro.html
    expect(out).toContain('(https://example.com/guide/intro.html)');
    expect(out).toContain('![示意图](https://example.com/img/a.png)');
    const td = htmlToMarkdown(CODE_LINK_TABLE);
    expect(td).not.toContain('https://example.com/guide/intro.html');
  });

  it('code fence keeps the literal and the language hint (Closure patch P1)', () => {
    expect(out).toMatch(/```ts\nconst x: number = 1;\n```/);
  });

  it('table rows keep cell relations via pipes (upstream behavior)', () => {
    expect(out).toContain('引擎 | 类型');
    expect(out).toContain('bing | HTML');
  });

  it('strong/em keep Markdown marks (Closure patch P2 — upstream dropped them)', () => {
    expect(out).toContain('**重要**');
    expect(out).toContain('*次要*');
  });
});

// ── Long page: cleanup keeps the TAIL (window continuation is the service's job) ──

describe('preprocessPage — long page tail', () => {
  it('keeps the final paragraph after 1600 paragraphs (upstream + Turndown both do)', () => {
    const out = preprocessPage(LONG_PAGE, BASE, { format: 'html' });
    expect(out).toContain('第 0 段：内容行。');
    expect(out).toContain('第 1599 段：内容行。');
    expect(htmlToMarkdown(LONG_PAGE)).toContain('第 1599 段：内容行。');
  });
});

// ── MoeSkin: pre-unpack is mandatory before cleanup ──

describe('preprocessPage — MoeSkin template pre-unpack', () => {
  it('without pre-unpack the body is lost (both engines) — the unpack is load-bearing', () => {
    expect(preprocessPage(MOE_SKIN, BASE, { format: 'html' })).not.toContain(
      '阿米娅是罗德岛的领袖。',
    );
    expect(htmlToMarkdown(MOE_SKIN)).not.toContain('阿米娅是罗德岛的领袖。');
  });

  it('with pre-unpack the nested body survives', () => {
    const out = preprocessPage(unpackMoeSkinTemplate(MOE_SKIN), BASE, { format: 'html' });
    expect(out).toContain('阿米娅是罗德岛的领袖。');
    expect(out).toContain('嵌套正文也保留。');
  });

  it('unpack is idempotent on pages without the marker (原文直过)', () => {
    expect(unpackMoeSkinTemplate('<p>普通页</p>')).toBe('<p>普通页</p>');
  });
});

// ── Format detection + markdown input ──

describe('preprocessPage — format detection', () => {
  it('auto-detects markdown docs and keeps their structure verbatim-ish', () => {
    const md = '# 标题\n\n- 甲项\n- 乙项\n\n```\ncode line\n```\n';
    const out = preprocessPage(md, BASE);
    expect(out).toContain('# 标题');
    expect(out).toContain('- 甲项');
    expect(out).toContain('code line');
  });

  it('looksLikeHtml rejects a plain prose document', () => {
    expect(looksLikeHtml('只是普通文本，没有任何标记。')).toBe(false);
  });
});

// ── Detection helpers (pdf.js/fetch.js ports) ──

describe('byte/type detection helpers', () => {
  it('looksLikePdf trusts the content type, else the head magic', () => {
    expect(looksLikePdf(new Uint8Array([0x3c, 0x68]), 'application/pdf')).toBe(true);
    expect(looksLikePdf(Buffer.from('%PDF-1.7\n...'), '')).toBe(true);
    expect(looksLikePdf(Buffer.from('<html>'), 'text/html')).toBe(false);
  });

  it('looksBinaryType / binaryBodyReason refuse non-text bodies', () => {
    expect(looksBinaryType('image/png')).toBe(true);
    expect(looksBinaryType('application/zip')).toBe(true);
    expect(looksBinaryType('text/html')).toBe(false);
    expect(binaryBodyReason(new Uint8Array([0x61, 0x00, 0x62]))).toBe('nul_byte');
    expect(binaryBodyReason(Buffer.from('plain text\n'))).toBeNull();
  });

  it('isPlausibleText / undecodableShare gate replacement-noise bodies', () => {
    expect(isPlausibleText('正常文本')).toBe(true);
    expect(isPlausibleText('�'.repeat(50))).toBe(false);
    expect(undecodableShare('ab�cd')).toBeCloseTo(0.2, 5);
  });

  it('countWords is CJK-aware', () => {
    expect(countWords('hello world')).toBe(2);
    expect(countWords('明日方舟')).toBeGreaterThan(0);
    expect(countWords('')).toBe(0);
  });
});
