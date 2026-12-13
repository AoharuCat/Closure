/**
 * SearchBoost page preprocessing — faithful TypeScript port of the vendored
 * upstream `page-preprocess.js` (search-boost v0.2.4 @ a218d8a5; original in
 * `vendor/search-boost/upstream/page-preprocess.js`), plus the byte/body
 * detection helpers adopted from `upstream/pdf.js` and `upstream/fetch.js`,
 * and Closure's MoeSkin template pre-unpack (moved verbatim from
 * onlineMaterial.ts — re-exported there for back-compat).
 *
 * Upstream invariant (page-preprocess.js header): "may reduce noise, must not
 * reduce semantic evidence" — drop chrome that can never be evidence (CSS,
 * JS, ad slots, 1×1 pixels) while keeping every heading, paragraph, list,
 * table, code block, link and alt text. Nav/sidebar/footer stay — docs often
 * put API facts there. Never summarize; never guess "the main article".
 *
 * Documented Closure patches over the byte-identical original (all recorded
 * in vendor/search-boost/README.md):
 *   P1 `<pre><code class="language-x">` fences keep their language hint
 *      (upstream preToFence emits a bare fence — research 2026-10-11).
 *   P2 `<strong>`/`<em>` keep `**`/`*` Markdown marks (upstream strips them
 *      like any tag — research 2026-10-11).
 * Not adopted: upstream pdf.js text extraction (Closure keeps its existing
 * PDF route via parse_document) — only the byte/type DETECTION helpers are
 * ported here.
 *
 * Pure text transforms — zero network/config/electron imports.
 */

import { parse as parseHtmlDom, type HTMLElement as ParsedHtmlElement } from 'node-html-parser';
import { decodeTextDocument } from './docParsing';

// ════════ page-preprocess.js port ════════

const MAIN_CONTENT_MIN_CHARS = 200;
const MAIN_CONTENT_MIN_SHARE = 0.25;

const AD_HOST =
  /doubleclick|googlesyndication|adservice\.google|googletagservices|adnxs\.com|adsystem|taboola\.com|outbrain\.com|carbonads|amazon-adsystem|criteo\.com/i;

const DROP_TAGS = ['script', 'style', 'noscript', 'template'] as const;
const NESTABLE_DROP = new Set<string>(['template']);

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  sbquo: '‚',
  bdquo: '„',
  times: '×',
  divide: '÷',
  minus: '−',
  plusmn: '±',
  deg: '°',
  micro: 'µ',
  para: '¶',
  sect: '§',
  bull: '•',
  middot: '·',
  laquo: '«',
  raquo: '»',
  iexcl: '¡',
  iquest: '¿',
  cent: '¢',
  pound: '£',
  yen: '¥',
  euro: '€',
};

const SLOT = (i: number): string => `SBCODE_${i}`;
const SLOT_RE = /SBCODE_(\d+)/g;

function escapeRegExp(s: string): string {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function decodeHtml(s: string): string {
  return String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (full, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = hex ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0) return full;
      try {
        return String.fromCodePoint(code);
      } catch {
        return full;
      }
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? full;
  });
}

function collapseSpace(s: string): string {
  return String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

function meaningfulLen(s: string): number {
  return collapseSpace(s).length;
}

function stripTags(s: string): string {
  return String(s ?? '').replace(/<\/?[a-zA-Z][^>]*>/g, ' ');
}

/** Attribute value; requires a real attr boundary so data-href ≠ href. */
function attr(tag: string, name: string): string {
  const re = new RegExp(
    `(?:^|\\s)${escapeRegExp(name)}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    'i',
  );
  const m = re.exec(tag);
  if (!m) return '';
  return m[1] ?? m[2] ?? m[3] ?? '';
}

function isSelfClosing(s: string, start: number, gt: number): boolean {
  return s[gt - 1] === '/' || /\/\s*>$/.test(s.slice(start, gt + 1));
}

/** Resolve href/src against the fetched page. Keep relatives if no base. */
function resolveUrl(href: string, baseUrl: string): string {
  const raw = String(href ?? '').trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('vbscript:')
  ) {
    return '';
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    if (/^https?:/i.test(raw) || /^mailto:/i.test(raw) || /^ftp:/i.test(raw)) return raw;
    return '';
  }
  if (!baseUrl) return raw;
  try {
    return new URL(raw, baseUrl).href;
  } catch {
    return raw;
  }
}

function findFirstClose(s: string, tag: string, from: number): number {
  const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
  const m = closeRe.exec(s.slice(from));
  return m ? from + m.index + m[0].length : -1;
}

function findNestedClose(s: string, tag: string, from: number): number {
  const tokenRe = new RegExp(`<${tag}\\b|</${tag}\\s*>`, 'gi');
  tokenRe.lastIndex = from;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(s)) !== null) {
    if (m[0][1] === '/') {
      depth -= 1;
      if (depth === 0) return m.index + m[0].length;
      continue;
    }
    const gt = s.indexOf('>', m.index);
    if (gt < 0) return -1;
    if (isSelfClosing(s, m.index, gt)) continue;
    depth += 1;
    tokenRe.lastIndex = gt + 1;
  }
  return -1;
}

/** Drop a named element and its inner HTML without a greedy regex. */
function removeElementsByName(html: string, tag: string, nestable = false): string {
  let s = String(html ?? '');
  let from = 0;
  const openRe = new RegExp(`<${tag}\\b`, 'i');
  for (let n = 0; n < 10_000; n++) {
    const m = openRe.exec(s.slice(from));
    if (!m) break;
    const start = from + m.index;
    const gt = s.indexOf('>', start);
    if (gt < 0) {
      s = s.slice(0, start);
      break;
    }
    const openEnd = gt + 1;
    if (isSelfClosing(s, start, gt)) {
      s = `${s.slice(0, start)}\n${s.slice(openEnd)}`;
      from = start;
      continue;
    }
    const closeAt = nestable ? findNestedClose(s, tag, openEnd) : findFirstClose(s, tag, openEnd);
    if (closeAt < 0) {
      s = s.slice(0, start) + s.slice(openEnd);
      from = start;
      continue;
    }
    s = `${s.slice(0, start)}\n${s.slice(closeAt)}`;
    from = start;
  }
  return s;
}

function dropComments(html: string): string {
  return String(html ?? '').replace(/<!--[\s\S]*?-->/g, '\n');
}

function dropNonContent(html: string): string {
  let s = dropComments(html);
  for (const tag of DROP_TAGS) s = removeElementsByName(s, tag, NESTABLE_DROP.has(tag));
  s = s.replace(/<link\b[^>]*>/gi, '\n');
  s = s.replace(/<meta\b[^>]*>/gi, '\n');
  return s;
}

/**
 * Main-content denoising: when `<article>`, `<main>`, or `[role="main"]` is
 * present AND carries substantial prose (`>= 200` non-whitespace chars and
 * `>= 25%` of total body text), strip outer `<nav>`, `<footer>`, and `<aside>`
 * chrome. Short posts or pages without an explicit main landmark keep the full
 * body untouched so short facts/API sidebars are never cropped by mistake.
 */
function stripOuterChromeWhenMainSubstantial(html: string): string {
  if (!/<(?:article|main)\b|role\s*=\s*["']?main["'\s>]/i.test(html)) {
    return html;
  }
  try {
    const root = parseHtmlDom(html);
    const mainCandidates = root.querySelectorAll('article, main, [role="main"]');
    if (mainCandidates.length === 0) return html;
    const mainSet = new Set<ParsedHtmlElement>(mainCandidates);
    const hasMainAncestor = (el: ParsedHtmlElement): boolean => {
      let cur = el.parentNode as ParsedHtmlElement | null;
      while (cur) {
        if (mainSet.has(cur)) return true;
        cur = cur.parentNode as ParsedHtmlElement | null;
      }
      return false;
    };
    const topMains = mainCandidates.filter((el) => !hasMainAncestor(el));
    const mainChars = meaningfulLen(topMains.map((el) => decodeHtml(el.text)).join(' '));
    if (mainChars < MAIN_CONTENT_MIN_CHARS) return html;
    const totalChars = meaningfulLen(decodeHtml(root.text));
    if (totalChars > 0 && mainChars < totalChars * MAIN_CONTENT_MIN_SHARE) return html;

    let removed = false;
    for (const chrome of root.querySelectorAll('nav, footer, aside')) {
      if (hasMainAncestor(chrome)) continue;
      if (chrome.querySelector('article, main, [role="main"]')) continue;
      chrome.remove();
      removed = true;
    }
    return removed ? root.toString() : html;
  } catch {
    return html;
  }
}

function replaceIframes(html: string, baseUrl: string): string {
  return html.replace(/<iframe\b[^>]*\/>|<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, (block: string) => {
    if (AD_HOST.test(block)) return '\n';
    const open = /^<iframe\b[^>]*\/?>/i.exec(block)?.[0] ?? block;
    const title = (attr(open, 'title') || attr(open, 'aria-label')).trim();
    const src = resolveUrl(attr(open, 'src'), baseUrl);
    if (src) {
      const label = title ? `Embedded: ${title}` : 'Embedded';
      return `\n[${label}](${src})\n`;
    }
    return title ? `\n${title}\n` : '\n';
  });
}

function dropTrackingPixels(html: string): string {
  return html.replace(/<img\b[^>]*>/gi, (tag: string) => {
    const w = /width\s*=\s*["']?(\d+)/i.exec(tag);
    const h = /height\s*=\s*["']?(\d+)/i.exec(tag);
    if (w && h && Number(w[1]) <= 1 && Number(h[1]) <= 1) return '';
    return tag;
  });
}

function rewriteImages(html: string, baseUrl: string): string {
  return html.replace(/<img\b[^>]*>/gi, (tag: string) => {
    const alt = attr(tag, 'alt').trim();
    const src = resolveUrl(attr(tag, 'src'), baseUrl);
    if (alt && src) return `![${alt}](${src})`;
    if (alt) return `[${alt}]`;
    return src || '';
  });
}

function rewriteLinks(html: string, baseUrl: string): string {
  return html.replace(
    /<a\b([^>]*)>([\s\S]*?)<\/a>/gi,
    (_full: string, attrs: string, inner: string) => {
      const href = resolveUrl(attr(attrs, 'href'), baseUrl);
      const text = collapseSpace(stripTags(inner));
      if (!href) return text;
      if (!text) return href;
      return `[${text}](${href})`;
    },
  );
}

/**
 * Flatten nested `<table>` elements bottom-up via DOM parsing so regex
 * `tableToText` never truncates at an inner `</table>` closing tag (common in
 * MediaWiki `.infobox` and complex layout tables).
 */
function flattenNestedTablesDom(html: string): string {
  if (!/<table\b/i.test(html)) return html;
  try {
    const root = parseHtmlDom(html);
    const tables = root.querySelectorAll('table');
    if (tables.length < 2) return html;
    let mutated = false;
    // Deepest tables first (reverse document order visits descendants before ancestors)
    for (let i = tables.length - 1; i >= 0; i -= 1) {
      const tbl = tables[i]!;
      let parent = tbl.parentNode as ParsedHtmlElement | null;
      let isNested = false;
      while (parent) {
        if ((parent.tagName ?? '').toLowerCase() === 'table') {
          isNested = true;
          break;
        }
        parent = parent.parentNode as ParsedHtmlElement | null;
      }
      if (!isNested) continue;
      const rows: string[] = [];
      for (const tr of tbl.querySelectorAll('tr')) {
        const cells = tr.childNodes
          .filter(
            (n): n is ParsedHtmlElement =>
              n.nodeType === 1 && /^(?:td|th)$/i.test((n as ParsedHtmlElement).tagName ?? ''),
          )
          .map((c) => collapseSpace(decodeHtml(c.text)))
          .filter(Boolean);
        if (cells.length === 2) rows.push(`${cells[0]}: ${cells[1]}`);
        else if (cells.length > 0) rows.push(cells.join(' / '));
      }
      tbl.replaceWith(`<span>${rows.join('; ')}</span>`);
      mutated = true;
    }
    return mutated ? root.toString() : html;
  } catch {
    return html;
  }
}

function tableToText(tableHtml: string): string {
  const rows: string[] = [];
  for (const row of tableHtml.match(/<tr[\s\S]*?<\/tr>/gi) ?? []) {
    const cells = [...row.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((m) =>
      collapseSpace(stripTags(m[1] ?? '')),
    );
    if (cells.some(Boolean)) rows.push(cells.join(' | '));
  }
  return rows.length ? `\n\n${rows.join('\n')}\n\n` : '\n';
}

function extractDirectLis(html: string): string[] {
  const items: string[] = [];
  let from = 0;
  const openRe = /<li\b/i;
  for (let n = 0; n < 10_000; n++) {
    const m = openRe.exec(html.slice(from));
    if (!m) break;
    const start = from + m.index;
    const gt = html.indexOf('>', start);
    if (gt < 0) break;
    const after = findNestedClose(html, 'li', gt + 1);
    if (after < 0) {
      items.push(html.slice(gt + 1));
      break;
    }
    const close = /<\/li\s*>/i.exec(html.slice(gt + 1, after));
    const contentEnd = close ? gt + 1 + close.index : after;
    items.push(html.slice(gt + 1, contentEnd));
    from = after;
  }
  return items;
}

function formatListItem(inner: string, marker: string): string {
  let s = String(inner ?? '');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/p>/gi, '\n');
  s = stripTags(s);
  const prose: string[] = [];
  const nested: string[] = [];
  for (const line of s.split('\n')) {
    const trimmedEnd = line.replace(/[ \t]+$/g, '');
    if (nested.length) {
      if (trimmedEnd.trim()) nested.push(trimmedEnd);
      continue;
    }
    if (/^[ \t]*(?:[-*+]|\d+\.)[ \t]/.test(trimmedEnd)) {
      nested.push(trimmedEnd);
      continue;
    }
    if (trimmedEnd.trim()) prose.push(trimmedEnd);
  }
  const head = collapseSpace(prose.join(' '));
  const out = [head ? `${marker} ${head}` : marker];
  for (const line of nested) out.push(`  ${line}`);
  return out.join('\n');
}

function renderListBlock(block: string): string {
  const gt = block.indexOf('>');
  if (gt < 0) return block;
  const openTag = block.slice(0, gt + 1);
  const ordered = /^<ol\b/i.test(openTag);
  let index = Number.parseInt(attr(openTag, 'start') || '1', 10);
  if (!Number.isFinite(index) || index < 1) index = 1;
  const inner = block.slice(gt + 1).replace(/<\/(?:ul|ol)\s*>\s*$/i, '');
  const lines: string[] = [];
  for (const item of extractDirectLis(inner)) {
    const marker = ordered ? `${index}.` : '-';
    index += 1;
    const rendered = formatListItem(item, marker);
    if (rendered.trim()) lines.push(rendered);
  }
  return lines.length ? `\n\n${lines.join('\n')}\n\n` : '\n';
}

function findInnermostList(html: string): { start: number; end: number } | null {
  const openRe = /<(ul|ol)\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(html)) !== null) {
    const start = m.index;
    const afterOpen = start + m[0].length;
    const end = findNestedClose(html, m[1] ?? '', afterOpen);
    if (end < 0) continue;
    const interior = html.slice(afterOpen, end).replace(/<\/(?:ul|ol)\s*>\s*$/i, '');
    if (/<(?:ul|ol)\b/i.test(interior)) continue;
    return { start, end };
  }
  return null;
}

/** Innermost-first so nested <li> is not closed by the first inner </li>. */
function rewriteLists(html: string): string {
  let s = String(html ?? '');
  for (let n = 0; n < 10_000; n++) {
    const found = findInnermostList(s);
    if (!found) break;
    s =
      s.slice(0, found.start) +
      renderListBlock(s.slice(found.start, found.end)) +
      s.slice(found.end);
  }
  return s;
}

function fenceFor(code: string, char = '`'): string {
  const re = char === '`' ? /`+/g : /~+/g;
  let max = 2;
  for (const m of String(code).matchAll(re)) {
    if (m[0].length > max) max = m[0].length;
  }
  return char.repeat(max + 1);
}

/**
 * Closure patch P1: keep the language hint from
 * `<pre><code class="language-x">` (upstream emits a bare fence).
 */
function preLanguageHint(inner: string): string {
  const codeOpen = /<code\b([^>]*)>/i.exec(inner)?.[1] ?? '';
  const cls = attr(codeOpen, 'class');
  const hint = /(?:^|\s)(?:language|lang)-([A-Za-z0-9_+#.-]+)/i.exec(cls)?.[1];
  return hint ? hint.toLowerCase() : '';
}

/** Turn one <pre> block into fenced markdown so chrome-stripping cannot touch it. */
function preToFence(inner: string): string {
  const code = decodeHtml(inner.replace(/<\/?[a-zA-Z][^>]*>/g, ''));
  const body = code.replace(/^\n+|\n+$/g, '');
  const fence = fenceFor(body);
  const lang = preLanguageHint(inner);
  return `\n\n${fence}${lang}\n${body}\n${fence}\n\n`;
}

function matchOpenFence(line: string): { char: string; len: number } | null {
  const m = /^([ \t]{0,3})(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const fence = m[2] ?? '';
  const char = fence[0] ?? '';
  if (char === '`' && (m[3] ?? '').includes('`')) return null;
  return { char, len: fence.length };
}

function isCloseFence(line: string, char: string, len: number): boolean {
  const re = new RegExp(`^[ \\t]{0,3}${escapeRegExp(char)}{${len},}[ \\t]*$`);
  return re.test(line);
}

function protectFences(text: string, stash: (chunk: string) => string): string {
  const lines = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = matchOpenFence(lines[i] ?? '');
    if (!open) {
      out.push(lines[i] ?? '');
      continue;
    }
    let closeAt = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (isCloseFence(lines[j] ?? '', open.char, open.len)) {
        closeAt = j;
        break;
      }
    }
    if (closeAt < 0) {
      out.push(stash(lines.slice(i).join('\n')));
      break;
    }
    out.push(stash(lines.slice(i, closeAt + 1).join('\n')));
    i = closeAt;
  }
  return out.join('\n');
}

/** CommonMark indented code block (≥4 spaces or a tab), outside stashed fences. */
function protectIndentedBlocks(text: string, stash: (chunk: string) => string): string {
  const out: string[] = [];
  let block: string[] = [];
  const flush = (): void => {
    if (!block.length) return;
    out.push(stash(block.join('\n')));
    block = [];
  };
  for (const line of String(text ?? '').split('\n')) {
    if (line.trim() && /^(?: {4,}|\t)/.test(line)) block.push(line);
    else {
      flush();
      out.push(line);
    }
  }
  flush();
  return out.join('\n');
}

/**
 * Isolate literal code BEFORE chrome-stripping or format detection, so an
 * example can never be rewritten or deleted.
 */
function protectCode(
  s: string,
  opts: { indented?: boolean; pre?: boolean } = {},
): { text: string; slots: string[] } {
  const slots: string[] = [];
  const stash = (chunk: string): string => {
    const i = slots.length;
    slots.push(restoreCode(chunk, slots));
    return SLOT(i);
  };
  let text = protectFences(s, stash);
  if (opts.indented) text = protectIndentedBlocks(text, stash);
  if (opts.pre) {
    text = text.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_full: string, inner: string) =>
      stash(preToFence(inner)),
    );
  }
  text = text.replace(/(`+)((?:(?!\1).)+)\1/g, (full: string) => stash(full));
  return { text, slots };
}

function restoreCode(s: string, slots: readonly string[]): string {
  return String(s ?? '').replace(SLOT_RE, (full: string, n: string) => slots[Number(n)] ?? full);
}

/** HTML-derived prose: collapse mid-line junk spaces, keep leading indent (lists). */
function normalizeHtmlText(s: string): string {
  return String(s ?? '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/(\S)[ \t]{2,}/g, '$1 ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Jina markdown is already clean — never strip leading whitespace. */
function normalizeMarkdown(s: string): string {
  return String(s ?? '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function rewriteBlockquotes(html: string): string {
  return html.replace(
    /<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi,
    (_full: string, inner: string) => {
      const body = stripTags(inner)
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      if (!body) return '\n';
      const quoted = body
        .split('\n')
        .map((line) => `> ${line}`.replace(/> $/, '>'))
        .join('\n');
      return `\n\n${quoted}\n\n`;
    },
  );
}

/**
 * Closure patch P2: `<strong>`/`<em>` keep `**`/`*` Markdown marks (upstream
 * strips them like any generic tag — emphasis is semantic evidence).
 */
function rewriteEmphasis(html: string): string {
  let s = html.replace(/<strong\b[^>]*>([\s\S]*?)<\/strong>/gi, (_f: string, inner: string) => {
    const text = collapseSpace(stripTags(inner));
    return text ? `**${text}**` : '';
  });
  s = s.replace(/<b\b[^>]*>([\s\S]*?)<\/b>/gi, (_f: string, inner: string) => {
    const text = collapseSpace(stripTags(inner));
    return text ? `**${text}**` : '';
  });
  s = s.replace(/<em\b[^>]*>([\s\S]*?)<\/em>/gi, (_f: string, inner: string) => {
    const text = collapseSpace(stripTags(inner));
    return text ? `*${text}*` : '';
  });
  s = s.replace(/<i\b[^>]*>([\s\S]*?)<\/i>/gi, (_f: string, inner: string) => {
    const text = collapseSpace(stripTags(inner));
    return text ? `*${text}*` : '';
  });
  return s;
}

function htmlToReadable(html: string, baseUrl: string): string {
  // Code first: dropComments must never see inside a fenced example.
  const guarded = protectCode(html, { pre: true });
  let s = dropComments(guarded.text);
  s = dropNonContent(s);
  s = stripOuterChromeWhenMainSubstantial(s);
  s = replaceIframes(s, baseUrl);
  s = dropTrackingPixels(s);
  s = rewriteImages(s, baseUrl);
  s = rewriteLinks(s, baseUrl);
  s = rewriteEmphasis(s);
  s = s.replace(
    /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi,
    (_full: string, n: string, inner: string) =>
      `\n\n${'#'.repeat(Number(n))} ${collapseSpace(stripTags(inner))}\n\n`,
  );
  s = flattenNestedTablesDom(s);
  s = s.replace(/<table\b[^>]*>[\s\S]*?<\/table>/gi, (table: string) => tableToText(table));
  s = rewriteLists(s);
  s = rewriteBlockquotes(s);
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|section|article|header|footer|main|ul|ol|tr)>/gi, '\n\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeHtml(s);
  return restoreCode(normalizeHtmlText(s), guarded.slots);
}

function htmlToPlainKeepBreaks(html: string, baseUrl: string): string {
  const guarded = protectCode(html, { pre: true });
  let s = dropComments(guarded.text);
  s = dropNonContent(s);
  s = stripOuterChromeWhenMainSubstantial(s);
  s = replaceIframes(s, baseUrl);
  s = dropTrackingPixels(s);
  s = rewriteImages(s, baseUrl);
  s = rewriteLinks(s, baseUrl);
  s = rewriteLists(s);
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|h[1-6]|li|tr|section|article|blockquote|header|footer|main)>/gi, '\n\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeHtml(s);
  return restoreCode(normalizeHtmlText(s), guarded.slots);
}

function preprocessMarkdown(s: string, baseUrl: string): string {
  const guarded = protectCode(s, { indented: true });
  let out = dropNonContent(guarded.text);
  out = replaceIframes(out, baseUrl);
  out = dropTrackingPixels(out);
  out = rewriteImages(out, baseUrl);
  out = rewriteLinks(out, baseUrl);
  return restoreCode(normalizeMarkdown(out), guarded.slots);
}

export function looksLikeHtml(raw: string): boolean {
  const s = String(raw ?? '');
  // Isolation first: a fenced HTML example must not decide the whole document's format.
  const { text } = protectCode(s);
  const looksMarkdown =
    /^#{1,6}\s/m.test(text) ||
    /^\s*(?:[-*]|\d+\.)\s/m.test(text) ||
    /^[ \t]{0,3}(?:`{3,}|~{3,})/m.test(text);
  const markerSource = looksMarkdown
    ? text
        .split('\n')
        .filter((line) => !/^(?: {4,}|\t)/.test(line))
        .join('\n')
    : text;
  const head = markerSource.slice(0, 4000).toLowerCase();
  if (/<!doctype html|<html[\s>]|<body[\s>]/.test(head)) return true;
  const tags = (
    text.match(/<\/?(div|span|section|article|p|table|tr|td|ul|ol|li|h[1-6])[\s>]/gi) || []
  ).length;
  const mdMarks =
    (text.match(/^#{1,6}\s/gm) || []).length + (text.match(/^\s*[-*]\s/gm) || []).length;
  return tags >= 8 && tags > mdMarks * 2;
}

export interface PreprocessPageOpts {
  /** Caller-known format; omit to auto-detect. */
  format?: 'html' | 'markdown';
}

/**
 * Strip style/script/ad chrome. Never a summarizer — if the structured HTML
 * path would drop most of the plain-stripped text, keep that plain strip so
 * agents still see the page (upstream fallback contract).
 */
export function preprocessPage(
  raw: string,
  baseUrl: string,
  opts: PreprocessPageOpts = {},
): string {
  const input = String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  if (!input.trim()) return '';
  if (opts.format === 'html' || (opts.format !== 'markdown' && looksLikeHtml(input))) {
    const plain = htmlToPlainKeepBreaks(input, baseUrl);
    const readable = htmlToReadable(input, baseUrl);
    if (meaningfulLen(plain) >= 80 && meaningfulLen(readable) < meaningfulLen(plain) * 0.5) {
      return plain;
    }
    return readable;
  }
  return preprocessMarkdown(input, baseUrl);
}

// ════════ pdf.js / fetch.js detection-helper ports ════════

const PDF_MAGIC_HEAD_BYTES = 1024;

/** Content types that are never page text. PDF is handled before this list. */
const BINARY_CONTENT_TYPE =
  /^(?:image|video|audio|font)\/|^application\/(?:octet-stream|zip|gzip|x-gzip|x-7z-compressed|x-rar-compressed|x-tar|x-bzip2|wasm|java-archive|epub\+zip|vnd\.ms-|vnd\.openxmlformats|vnd\.mozilla\.pdf|x-shockwave-flash|x-msdownload|x-msdos-program|x-apple-diskimage)/i;

/**
 * Is this body a PDF? A response that claims PDF is trusted; otherwise the
 * magic must be in the head, so a mislabeled file is still recognized.
 */
export function looksLikePdf(bytes: Uint8Array, contentType = ''): boolean {
  if (typeof contentType === 'string' && /application\/(?:x-)?pdf\b/i.test(contentType))
    return true;
  if (!bytes?.length) return false;
  const head = Buffer.from(bytes.subarray(0, PDF_MAGIC_HEAD_BYTES)).toString('latin1');
  return /^(?:\xEF\xBB\xBF)?\s*%PDF-\d\.\d/.test(head);
}

/** The response declares a format that can never be delivered as page text. */
export function looksBinaryType(contentType = ''): boolean {
  return BINARY_CONTENT_TYPE.test(String(contentType).trim());
}

/**
 * Byte-level text check: NUL is decisive; otherwise density of control
 * characters separates binary from text.
 */
export function binaryBodyReason(bytes: Uint8Array): string | null {
  if (!bytes?.length) return null;
  let control = 0;
  for (const byte of bytes) {
    if (byte === 0) return 'nul_byte';
    if (byte < 9 || (byte > 13 && byte < 32)) control += 1;
  }
  return control / bytes.length > 0.1 ? 'control_byte_density' : null;
}

export function looksBinary(bytes: Uint8Array): boolean {
  return binaryBodyReason(bytes) !== null;
}

/** Text that survives extraction must still look like text, not replacement noise. */
export function isPlausibleText(text = ''): boolean {
  const value = String(text);
  if (!value.trim()) return false;
  if (value.includes('\u0000')) return false;
  const broken = (value.match(/�/g) ?? []).length;
  return broken / value.length <= 0.02;
}

/** Share over the bounded decoded body, including non-UTF-8 tails (fetch.js). */
export function undecodableShare(text: string): number {
  const sample = String(text ?? '');
  if (!sample.length) return 0;
  return (sample.match(/�/g) ?? []).length / sample.length;
}

// ════════ text.js countWords port ════════

const CJK_CHAR = /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]/;
const CJK_CHAR_G = new RegExp(CJK_CHAR.source, 'g');

/** CJK-aware word count (fetch.js result field; latin words + CJK/1.6). */
export function countWords(text: string): number {
  if (!text || !String(text).trim()) return 0;
  const s = String(text);
  const cjk = (s.match(CJK_CHAR_G) ?? []).length;
  const latin = s.replace(CJK_CHAR_G, ' ').trim().split(/\s+/).filter(Boolean).length;
  return latin + Math.ceil(cjk / 1.6);
}

// ════════ True charset sniffing + full-ICU decoding (GBK/GB18030/Big5/Shift_JIS/UTF-8) ════════

const CHARSET_ALIASES: Readonly<Record<string, string>> = {
  utf8: 'utf-8',
  'utf-8': 'utf-8',
  gb2312: 'gb18030',
  gbk: 'gb18030',
  'x-gbk': 'gb18030',
  gb18030: 'gb18030',
  'gb_2312-80': 'gb18030',
  big5: 'big5',
  csbig5: 'big5',
  'big5-hkscs': 'big5',
  shift_jis: 'shift_jis',
  sjis: 'shift_jis',
  'x-sjis': 'shift_jis',
  ms932: 'shift_jis',
  windows_31j: 'shift_jis',
  'windows-31j': 'shift_jis',
  'euc-jp': 'euc-jp',
  'euc-kr': 'euc-kr',
  'windows-1252': 'windows-1252',
  'iso-8859-1': 'windows-1252',
  latin1: 'windows-1252',
};

function normalizeCharsetLabel(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .replace(/^["']|["']$/g, '')
    .toLowerCase();
  if (!cleaned) return null;
  return CHARSET_ALIASES[cleaned] ?? cleaned;
}

/** Extract declared charset from Content-Type header or HTML head `<meta charset>` (first 4 KiB). */
export function sniffHtmlCharset(bytes: Uint8Array, contentType = ''): string | null {
  const headerMatch = /charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;]+))/i.exec(contentType);
  const fromHeader = normalizeCharsetLabel(
    headerMatch?.[1] ?? headerMatch?.[2] ?? headerMatch?.[3],
  );
  if (fromHeader) return fromHeader;

  const head = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 4096))).toString('latin1');
  const metaCharset = /<meta\b[^>]*\bcharset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'/>;]+))/i.exec(
    head,
  );
  const fromMeta = normalizeCharsetLabel(metaCharset?.[1] ?? metaCharset?.[2] ?? metaCharset?.[3]);
  if (fromMeta) return fromMeta;

  const metaHttpEquiv =
    /<meta\b[^>]*http-equiv\s*=\s*["']?content-type["']?[^>]*content\s*=\s*["'][^"']*charset\s*=\s*([^"';\s]+)/i.exec(
      head,
    );
  return normalizeCharsetLabel(metaHttpEquiv?.[1]);
}

/**
 * Decode raw HTTP response bytes with true charset awareness:
 *   1. Parse `Content-Type` header and first 4 KiB HTML `<meta charset>`;
 *   2. Decode explicit non-UTF-8 charsets via native full-ICU `TextDecoder`
 *      (GBK/GB18030/Big5/Shift_JIS/EUC-JP/EUC-KR/Windows-1252);
 *   3. Fall back to `decodeTextDocument(buffer)` (BOM → UTF-16 → strict UTF-8 → GBK/GB18030).
 */
export function decodeWebBytes(bytes: Uint8Array, contentType = ''): string {
  if (!bytes || bytes.length === 0) return '';
  const buffer = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const declared = sniffHtmlCharset(bytes, contentType);
  if (declared && declared !== 'utf-8') {
    try {
      const decoded = new TextDecoder(declared, { fatal: false }).decode(bytes);
      if (undecodableShare(decoded) <= 0.05) {
        return decoded.replace(/^\uFEFF/, '');
      }
    } catch {
      // Unsupported charset label — fall through to decodeTextDocument
    }
  }
  return decodeTextDocument(buffer);
}

// ════════ MoeSkin template pre-unpack (moved verbatim from onlineMaterial.ts) ════════

export const MOE_SKIN_TEMPLATE_BODYCONTENT_ID = 'MOE_SKIN_TEMPLATE_BODYCONTENT';

const TEMPLATE_OPEN = '<template';
const TEMPLATE_CLOSE = '</template';

/** 标签名边界（CR-6①）：token 后随字母/数字/-/_ → 是更长的标签名（如 `<templates`），不算本标签。 */
const TAG_NAME_TAIL_RE = /[A-Za-z0-9_-]/;

interface CommentRange {
  start: number;
  end: number;
}

/** HTML 注释区间表（`<!-- … -->` 非重叠递增；未闭合注释吞到文末）。 */
function commentRangesOf(html: string): CommentRange[] {
  const ranges: CommentRange[] = [];
  const re = /<!--[\s\S]*?(?:-->|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    ranges.push({ start: m.index, end: m.index + m[0].length });
  }
  return ranges;
}

/** ASCII-only 小写副本（长度恒等——JS `toLowerCase` 对个别 Unicode 大写有长度变化，会错位索引）。 */
function asciiLower(html: string): string {
  return html.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function findTemplateToken(
  html: string,
  lowerHtml: string,
  token: string,
  from: number,
  comments: CommentRange[],
): number {
  let cursor = from;
  while (cursor <= html.length) {
    const idx = lowerHtml.indexOf(token, cursor);
    if (idx === -1) return -1;
    const range = comments.find((r) => idx >= r.start && idx < r.end);
    if (range !== undefined) {
      cursor = range.end;
      continue;
    }
    const tail = lowerHtml.charAt(idx + token.length);
    if (tail !== '' && TAG_NAME_TAIL_RE.test(tail)) {
      cursor = idx + token.length;
      continue;
    }
    return idx;
  }
  return -1;
}

function expandTemplateAt(
  html: string,
  lowerHtml: string,
  comments: CommentRange[],
  openStart: number,
): string | null {
  const openEnd = html.indexOf('>', openStart);
  if (openEnd === -1) return null;
  let depth = 1;
  let cursor = openEnd + 1;
  let closeStart = -1;
  while (cursor <= html.length) {
    const nextOpen = findTemplateToken(html, lowerHtml, TEMPLATE_OPEN, cursor, comments);
    const nextClose = findTemplateToken(html, lowerHtml, TEMPLATE_CLOSE, cursor, comments);
    if (nextClose === -1) return null;
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth += 1;
      cursor = nextOpen + TEMPLATE_OPEN.length;
      continue;
    }
    depth -= 1;
    if (depth === 0) {
      closeStart = nextClose;
      break;
    }
    cursor = nextClose + TEMPLATE_CLOSE.length;
  }
  if (closeStart === -1) return null;
  const closeEnd = html.indexOf('>', closeStart);
  if (closeEnd === -1) return null;
  return html.slice(0, openStart) + html.slice(openEnd + 1, closeStart) + html.slice(closeEnd + 1);
}

/**
 * 前置展开 MoeSkin 正文模板（spec/shell/research-network.md 站点皮肤预解包纪律）：
 * 包裹层剥除、innerHTML 原位还原为文档直挂节点（本模块的 preprocess 沿承上游
 * page-preprocess 对 template 的 DROP——不预展开则正文子树被整段移除）。
 */
export function unpackMoeSkinTemplate(html: string): string {
  const marker = `id="${MOE_SKIN_TEMPLATE_BODYCONTENT_ID}"`;
  const markerIdx = html.indexOf(marker);
  if (markerIdx === -1) return html;
  const lowerHtml = asciiLower(html);
  const comments = commentRangesOf(html);
  let openStart = -1;
  let scan = 0;
  while (scan <= markerIdx) {
    const found = findTemplateToken(html, lowerHtml, TEMPLATE_OPEN, scan, comments);
    if (found === -1 || found > markerIdx) break;
    openStart = found;
    scan = found + TEMPLATE_OPEN.length;
  }
  if (openStart === -1) return html;
  const openTagGt = html.indexOf('>', openStart);
  if (openTagGt !== -1 && openTagGt < markerIdx) return html;
  const openEnd = html.indexOf('>', markerIdx);
  if (openEnd === -1) return html;
  let depth = 1;
  let cursor = openEnd + 1;
  let closeStart = -1;
  while (cursor <= html.length) {
    const nextOpen = findTemplateToken(html, lowerHtml, TEMPLATE_OPEN, cursor, comments);
    const nextClose = findTemplateToken(html, lowerHtml, TEMPLATE_CLOSE, cursor, comments);
    if (nextClose === -1) return html;
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth += 1;
      cursor = nextOpen + TEMPLATE_OPEN.length;
      continue;
    }
    depth -= 1;
    if (depth === 0) {
      closeStart = nextClose;
      break;
    }
    cursor = nextClose + TEMPLATE_CLOSE.length;
  }
  if (closeStart === -1) return html;
  const closeEnd = html.indexOf('>', closeStart);
  if (closeEnd === -1) return html;
  let inner = html.slice(openEnd + 1, closeStart);
  for (let guard = 0; guard < 32; guard += 1) {
    const nested = findTemplateToken(
      inner,
      asciiLower(inner),
      TEMPLATE_OPEN,
      0,
      commentRangesOf(inner),
    );
    if (nested === -1) break;
    const expanded = expandTemplateAt(inner, asciiLower(inner), commentRangesOf(inner), nested);
    if (expanded === null) break;
    inner = expanded;
  }
  return html.slice(0, openStart) + inner + html.slice(closeEnd + 1);
}
