/**
 * L2 Dual-Engine Elite Content Extractor (`linkedom` + `Defuddle` + Trafilatura
 * complementarity + Crawl4AI Pruning/BM25/Citations + anti-over-strip fallback).
 *
 * Key responsibilities:
 *   1. Preserves MoeSkin `<template id="MOE_SKIN_TEMPLATE_BODYCONTENT">` via
 *      `unpackMoeSkinTemplate` before DOM parsing.
 *   2. Uses `linkedom` DOM traversal (NOT regex!) to protect MediaWiki
 *      `.infobox` / `.portable-infobox` / `.wikitable` / nested `<table>`
 *      structures — eradicating the regex `tableToText` nested-table truncation bug.
 *   3. Strips MediaWiki/wiki noise chrome (`.mw-editsection`, `.navbox`, `#toc`,
 *      `.catlinks`, `.noprint`, etc.) and promotes lazy-loaded `data-src` images.
 *   4. Runs `Defuddle` (`useAsync: false`, strictly local, zero network!) AND,
 *      when the built-in research sidecar is ready, complements it with
 *      `extractViaManagedEngine` (Trafilatura — academic F1 #1):
 *        - MediaWiki / heavy-table / heavy-math pages preserve Defuddle +
 *          protected Infobox/tables;
 *        - News / essays / blogs prefer Trafilatura high-purity prose when healthy.
 *   5. Enforces a character-count safety fallback to `preprocessPage` so main
 *      content is NEVER silently lost to over-aggressive stripping.
 *   6. Applies Crawl4AI 5-dim `pruningContentFilter` on long articles, optional
 *      query-aware `bm25ContentFilter` (`fit_markdown`), and optional
 *      `buildMarkdownWithCitations`.
 */
import { parseHTML } from 'linkedom';
import { Defuddle } from 'defuddle/node';
import { preprocessPage, unpackMoeSkinTemplate } from '../searchBoostPagePreprocess';
import { isManagedEngineReady, managedExtract } from './managedEngineBridge';
import {
  bm25ContentFilter,
  buildMarkdownWithCitations,
  pruningContentFilter,
  type MarkdownCitationEntry,
} from './crawl4aiFilters';

export interface DefuddleExtractOptions {
  /** Allow complementing with built-in Trafilatura sidecar when ready. Default true. */
  enableTrafilatura?: boolean;
  /** Apply 5-dim Crawl4AI PruningContentFilter on long outputs. Default true. */
  applyPruning?: boolean;
  /** Optional focus/query for BM25 `fit_markdown` extraction. */
  focusQuery?: string;
  /** Optional citation footnote table generation (`markdown_with_citations`). */
  withCitations?: boolean;
  /** External abort signal (forwarded to optional Trafilatura call). */
  signal?: AbortSignal;
}

export interface DefuddleExtractResult {
  markdown: string;
  /** High-SNR query-focused markdown when `focusQuery` matched. */
  fitMarkdown?: string;
  /** Markdown with numbered footnote citations when `withCitations: true`. */
  markdownWithCitations?: string;
  citations?: MarkdownCitationEntry[];
  title?: string;
  author?: string;
  published?: string;
  site?: string;
  engine: 'defuddle' | 'trafilatura' | 'defuddle+trafilatura' | 'preprocess-fallback';
  preservedInfoboxCount: number;
  prunedBlocks: number;
}

const WIKI_NOISE_SELECTORS = [
  '.mw-editsection',
  '.mw-jump-link',
  '.mw-indicators',
  '.navbox',
  '.navbox-inner',
  '.vertical-navbox',
  '.sistersitebox',
  '#toc',
  '.toc',
  '.noprint',
  '.printfooter',
  '.catlinks',
  '#mw-navigation',
  '#mw-panel',
  '#mw-head',
  '.mw-authority-control',
  '.ambox',
  '.mbox-small',
  '.mw-empty-elt',
  '.reference-accessdate',
  '.vector-header-container',
  '.vector-column-start',
  '.vector-column-end',
  '.page-header__actions',
  '.fandom-community-header',
  '.global-navigation',
  '.WikiaBarWrapper',
].join(', ');

const MEDIAWIKI_URL_HINT_RE =
  /wikipedia\.org|wikidata\.org|miraheze\.org|fandom\.com|paradoxwikis\.com|moegirl\.(?:org\.cn|uk|icu)|huijiwiki\.com|prts\.wiki|wiki\.biligame\.com|wiki\.gg/i;

function collapseInline(text: string): string {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeTableCell(text: string): string {
  return collapseInline(text).replace(/\|/g, '\\|');
}

function meaningfulLength(text: string): number {
  return String(text ?? '').replace(/\s+/g, '').length;
}

/**
 * Extract structured text from a DOM `<table>` cell, recursively flattening
 * any nested `<table>` into compact `; `-separated rows so nested HTML tables
 * NEVER get truncated or corrupted.
 */
function flattenCellContent(cell: Element): string {
  const nestedTables = Array.from(cell.querySelectorAll('table'));
  if (nestedTables.length === 0) {
    return collapseInline(cell.textContent ?? '');
  }
  const clone = cell.cloneNode(true) as Element;
  // Flatten innermost tables first
  const innerTables = Array.from(clone.querySelectorAll('table')).reverse();
  for (const inner of innerTables) {
    const rows: string[] = [];
    for (const tr of Array.from(inner.querySelectorAll('tr'))) {
      if (tr.closest('table') !== inner) continue;
      const cells = Array.from(tr.children)
        .filter((el) => el.tagName === 'TH' || el.tagName === 'TD')
        .map((el) => collapseInline(el.textContent ?? ''))
        .filter(Boolean);
      if (cells.length === 2) {
        rows.push(`${cells[0]}: ${cells[1]}`);
      } else if (cells.length > 0) {
        rows.push(cells.join(' / '));
      }
    }
    const replacement = clone.ownerDocument.createTextNode(
      rows.length > 0 ? ` ${rows.join('; ')} ` : ' ',
    );
    inner.replaceWith(replacement);
  }
  return collapseInline(clone.textContent ?? '');
}

/**
 * Convert a MediaWiki `.infobox` / `.portable-infobox` DOM element into a clean
 * structured Markdown summary block (`### 信息栏` + key-value bullet list).
 */
function infoboxElementToMarkdown(el: Element): string {
  const lines: string[] = [];

  // Fandom portable-infobox layout (`<aside class="portable-infobox">`)
  if (el.classList?.contains('portable-infobox')) {
    const titleEl = el.querySelector('.pi-title, h2');
    const title = titleEl ? collapseInline(titleEl.textContent ?? '') : '';
    if (title) lines.push(`### ${title}`);
    for (const item of Array.from(el.querySelectorAll('.pi-data'))) {
      const label = collapseInline(item.querySelector('.pi-data-label')?.textContent ?? '');
      const value = collapseInline(item.querySelector('.pi-data-value')?.textContent ?? '');
      if (label && value) lines.push(`- **${label}**: ${value}`);
      else if (value) lines.push(`- ${value}`);
    }
    return lines.join('\n').trim();
  }

  // Standard MediaWiki `table.infobox` (including deeply nested inner tables!)
  const rows = Array.from(el.querySelectorAll('tr')).filter((tr) => tr.closest('table') === el);
  let headerAdded = false;
  for (const tr of rows) {
    const cells = Array.from(tr.children).filter((c) => c.tagName === 'TH' || c.tagName === 'TD');
    if (cells.length === 0) continue;
    if (cells.length === 1) {
      const text = flattenCellContent(cells[0]!);
      if (!text) continue;
      if (!headerAdded && cells[0]!.tagName === 'TH') {
        lines.push(`### ${text}`);
        headerAdded = true;
      } else if (cells[0]!.tagName === 'TH') {
        lines.push(`#### ${text}`);
      } else {
        lines.push(`- ${text}`);
      }
      continue;
    }
    if (cells.length === 2) {
      const k = flattenCellContent(cells[0]!);
      const v = flattenCellContent(cells[1]!);
      if (k && v) lines.push(`- **${k}**: ${v}`);
      else if (k || v) lines.push(`- ${k || v}`);
      continue;
    }
    const joined = cells.map(flattenCellContent).filter(Boolean).join(' | ');
    if (joined) lines.push(`- ${joined}`);
  }
  return lines.join('\n').trim();
}

/**
 * Flatten nested HTML `<table>` elements in-place inside a `linkedom` document
 * so every remaining `<table>` is strictly 1-level deep (safe for Defuddle,
 * Turndown, and GFM Markdown tables).
 */
export function flattenNestedTablesInDocument(document: Document): void {
  // Walk all tables bottom-up (deepest nested tables first)
  const allTables = Array.from(document.querySelectorAll('table'));
  const nested = allTables.filter((tbl) => tbl.parentElement?.closest('table') !== null).reverse();
  for (const inner of nested) {
    const rows: string[] = [];
    for (const tr of Array.from(inner.querySelectorAll('tr'))) {
      if (tr.closest('table') !== inner) continue;
      const cells = Array.from(tr.children)
        .filter((el) => el.tagName === 'TH' || el.tagName === 'TD')
        .map((el) => collapseInline(el.textContent ?? ''))
        .filter(Boolean);
      if (cells.length === 2) rows.push(`${cells[0]}: ${cells[1]}`);
      else if (cells.length > 0) rows.push(cells.join(' / '));
    }
    const span = document.createElement('span');
    span.textContent = rows.length > 0 ? rows.join('; ') : '';
    inner.replaceWith(span);
  }
}

/**
 * Standalone DOM-safe HTML table flattener (used by `searchBoostPagePreprocess.ts`
 * so legacy/direct `preprocessPage` calls never truncate nested `<table>` HTML!).
 */
export function flattenNestedHtmlTables(html: string): string {
  if (!/<table\b/i.test(html)) return html;
  try {
    const { document } = parseHTML(html);
    const hasNested = document.querySelector('table table') !== null;
    if (!hasNested) return html;
    flattenNestedTablesInDocument(document as unknown as Document);
    return document.toString();
  } catch {
    return html;
  }
}

/** Convert a flat DOM table into a clean GFM Markdown table string. */
export function domTableToMarkdown(table: Element): string {
  const rows: string[][] = [];
  for (const tr of Array.from(table.querySelectorAll('tr'))) {
    if (tr.closest('table') !== table) continue;
    const cells = Array.from(tr.children)
      .filter((el) => el.tagName === 'TH' || el.tagName === 'TD')
      .map((el) => escapeTableCell(flattenCellContent(el)));
    if (cells.some(Boolean)) rows.push(cells);
  }
  if (rows.length === 0) return '';
  const colCount = Math.max(1, ...rows.map((r) => r.length));
  const padded = rows.map((r) => Array.from({ length: colCount }, (_, i) => r[i] ?? ''));
  const head = `| ${padded[0]!.join(' | ')} |`;
  const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
  const body = padded.slice(1).map((r) => `| ${r.join(' | ')} |`);
  return [head, sep, ...body].join('\n');
}

interface PreparedDomResult {
  document: Document;
  cleanedHtml: string;
  preservedInfoboxes: string[];
  isMediaWikiOrStructured: boolean;
}

function prepareLinkedomDocument(rawHtml: string, pageUrl: string): PreparedDomResult {
  const unpacked = unpackMoeSkinTemplate(rawHtml);
  const { document } = parseHTML(unpacked);
  const doc = document as unknown as Document;

  const isMediaWikiDom =
    MEDIAWIKI_URL_HINT_RE.test(pageUrl) ||
    doc.querySelector(
      '#mw-content-text, .mw-parser-output, .infobox, .portable-infobox, .wikitable',
    ) !== null;

  // Promote lazy-loaded images before extraction
  for (const img of Array.from(doc.querySelectorAll('img'))) {
    const src = (img.getAttribute('src') ?? '').trim();
    const lazy = (
      img.getAttribute('data-src') ||
      img.getAttribute('data-original') ||
      img.getAttribute('data-lazy-src') ||
      ''
    ).trim();
    if (lazy && (!src || src.startsWith('data:image/'))) {
      img.setAttribute('src', lazy);
    }
    const lazySrcset = (img.getAttribute('data-srcset') ?? '').trim();
    if (lazySrcset && !img.getAttribute('srcset')) {
      img.setAttribute('srcset', lazySrcset);
    }
  }

  // Strip pure wiki chrome noise
  if (isMediaWikiDom) {
    for (const noise of Array.from(doc.querySelectorAll(WIKI_NOISE_SELECTORS))) {
      noise.remove();
    }
  }

  // Capture & protect MediaWiki infoboxes BEFORE Defuddle runs (Defuddle's aside/scoring
  // heuristics often drop floating right-hand infobox tables!)
  const preservedInfoboxes: string[] = [];
  const infoboxNodes = Array.from(
    doc.querySelectorAll('table.infobox, aside.portable-infobox, table[class*="infobox"]'),
  );
  for (const box of infoboxNodes) {
    // Skip nested infobox tables already covered by an outer infobox
    if (
      box.parentElement?.closest('table.infobox, aside.portable-infobox, table[class*="infobox"]')
    )
      continue;
    const md = infoboxElementToMarkdown(box);
    if (md && meaningfulLength(md) >= 12) {
      preservedInfoboxes.push(md);
      // Replace the complex table in DOM with a clean semantic section so Defuddle keeps or
      // lets us re-attach cleanly without duplicate garbled table output.
      const marker = doc.createElement('div');
      marker.setAttribute('data-closure-infobox-extracted', '1');
      box.replaceWith(marker);
    }
  }

  // Flatten any remaining nested tables (e.g. inside .wikitable or layout tables)
  flattenNestedTablesInDocument(doc);

  const tableCount = doc.querySelectorAll('table').length;
  const hasMath = doc.querySelector('math, .mwe-math-element, .katex, .MathJax') !== null;
  const isMediaWikiOrStructured =
    isMediaWikiDom || preservedInfoboxes.length > 0 || tableCount >= 2 || hasMath;

  return {
    document: doc,
    cleanedHtml: document.toString(),
    preservedInfoboxes,
    isMediaWikiOrStructured,
  };
}

function attachPreservedInfoboxes(markdown: string, infoboxes: readonly string[]): string {
  if (infoboxes.length === 0) return markdown;
  const missing = infoboxes.filter((box) => {
    const sample = box
      .split('\n')
      .map((l) => l.replace(/^[#*\-\s]+/, '').trim())
      .filter((l) => l.length >= 6)
      .slice(0, 3);
    if (sample.length === 0) return false;
    const hits = sample.filter((s) => markdown.includes(s.slice(0, 20))).length;
    return hits < Math.ceil(sample.length * 0.6);
  });
  if (missing.length === 0) return markdown;

  const boxBlock = missing.join('\n\n');
  const trimmed = markdown.trim();
  // Insert right after the leading H1 if present, else at top
  const h1Match = /^(# .+\n+)/.exec(trimmed);
  if (h1Match) {
    return `${h1Match[1]}${boxBlock}\n\n${trimmed.slice(h1Match[1].length)}`.trim();
  }
  return `${boxBlock}\n\n${trimmed}`.trim();
}

function normalizeExtractedMarkdown(md: string): string {
  return String(md ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * L2 Dual-Engine HTML → Markdown extractor (`linkedom` + `Defuddle` + optional
 * Trafilatura sidecar complementarity + Crawl4AI Pruning/BM25/Citations).
 */
export async function extractContentWithDefuddle(
  rawHtml: string,
  pageUrl: string,
  opts: DefuddleExtractOptions = {},
): Promise<DefuddleExtractResult> {
  const input = String(rawHtml ?? '');
  if (!input.trim()) {
    return {
      markdown: '',
      engine: 'preprocess-fallback',
      preservedInfoboxCount: 0,
      prunedBlocks: 0,
    };
  }

  const prepared = prepareLinkedomDocument(input, pageUrl);
  const unpackedForBaseline = unpackMoeSkinTemplate(input);

  // Run Defuddle (strictly local, useAsync: false) AND optional Trafilatura in parallel
  const trafilaturaEnabled = opts.enableTrafilatura !== false;
  const trafilaturaPromise = trafilaturaEnabled
    ? isManagedEngineReady().then((ready) =>
        ready && !opts.signal?.aborted
          ? managedExtract({
              html: prepared.cleanedHtml,
              url: pageUrl,
              includeTables: true,
              includeLinks: true,
              favorRecall: true,
            })
          : null,
      )
    : Promise.resolve(null);

  let defuddleMd = '';
  let title: string | undefined;
  let author: string | undefined;
  let published: string | undefined;
  let site: string | undefined;

  try {
    const res = await Defuddle(prepared.document, pageUrl, {
      url: pageUrl,
      markdown: true,
      separateMarkdown: true,
      useAsync: false,
      removeHiddenElements: false,
    });
    defuddleMd = normalizeExtractedMarkdown(res.contentMarkdown || res.content || '');
    if (res.title?.trim()) title = res.title.trim();
    if (res.author?.trim()) author = res.author.trim();
    if (res.published?.trim()) published = res.published.trim();
    if (res.site?.trim()) site = res.site.trim();
  } catch {
    defuddleMd = '';
  }

  // Ensure Defuddle output carries H1 title when missing
  if (title && defuddleMd && !/^#\s+/m.test(defuddleMd.slice(0, 200))) {
    defuddleMd = `# ${title}\n\n${defuddleMd}`;
  }

  const traf = await trafilaturaPromise;
  const trafMd =
    traf?.ok && typeof traf.markdown === 'string' ? normalizeExtractedMarkdown(traf.markdown) : '';
  if (!title && traf?.title?.trim()) title = traf.title.trim();
  if (!author && traf?.author?.trim()) author = traf.author.trim();
  if (!published && traf?.date?.trim()) published = traf.date.trim();
  if (!site && traf?.siteName?.trim()) site = traf.siteName.trim();

  // Dual-engine complementarity selection
  let chosen = defuddleMd;
  let engine: DefuddleExtractResult['engine'] = 'defuddle';
  const defLen = meaningfulLength(defuddleMd);
  const trafLen = meaningfulLength(trafMd);

  if (trafLen >= 160) {
    if (prepared.isMediaWikiOrStructured) {
      // MediaWiki / table-rich / math-rich: prefer Defuddle for table & math fidelity,
      // unless Defuddle returned too little and Trafilatura recovered substantially more.
      if (defLen < 120 || trafLen > defLen * 1.45) {
        chosen = trafMd;
        engine = defLen > 0 ? 'defuddle+trafilatura' : 'trafilatura';
      }
    } else {
      // News / essays / blogs: prefer Trafilatura's higher-precision prose when healthy.
      if (defLen === 0 || trafLen >= defLen * 0.55) {
        chosen = trafMd;
        engine = 'trafilatura';
      }
    }
  }

  // Re-attach any protected MediaWiki infoboxes stripped by content scorers
  chosen = attachPreservedInfoboxes(chosen, prepared.preservedInfoboxes);

  // Anti-over-strip safety fallback: never lose main body prose
  const baseline = preprocessPage(unpackedForBaseline, pageUrl, { format: 'html' });
  const chosenLen = meaningfulLength(chosen);
  const baselineLen = meaningfulLength(baseline);
  if (
    baselineLen >= 80 &&
    (chosenLen < 100 || (baselineLen >= 400 && chosenLen < baselineLen * 0.25))
  ) {
    chosen = attachPreservedInfoboxes(baseline, prepared.preservedInfoboxes);
    engine = 'preprocess-fallback';
  }

  // Crawl4AI 5-dimensional PruningContentFilter on long articles
  let prunedBlocks = 0;
  if (opts.applyPruning !== false && chosen.length >= 1600) {
    const pruned = pruningContentFilter(chosen, { minDocumentChars: 1600 });
    chosen = pruned.markdown;
    prunedBlocks = pruned.prunedBlocks;
  }

  // Optional Crawl4AI BM25 query-aware fit_markdown
  let fitMarkdown: string | undefined;
  if (opts.focusQuery?.trim()) {
    const bm25 = bm25ContentFilter(chosen, opts.focusQuery);
    if (bm25.hasMatch) fitMarkdown = bm25.fitMarkdown;
  }

  // Optional Crawl4AI markdown_with_citations
  let markdownWithCitations: string | undefined;
  let citations: MarkdownCitationEntry[] | undefined;
  if (opts.withCitations) {
    const cited = buildMarkdownWithCitations(chosen);
    markdownWithCitations = cited.markdownWithCitations;
    citations = cited.citations;
  }

  return {
    markdown: normalizeExtractedMarkdown(chosen),
    ...(fitMarkdown !== undefined ? { fitMarkdown } : {}),
    ...(markdownWithCitations !== undefined ? { markdownWithCitations, citations } : {}),
    ...(title ? { title } : {}),
    ...(author ? { author } : {}),
    ...(published ? { published } : {}),
    ...(site ? { site } : {}),
    engine,
    preservedInfoboxCount: prepared.preservedInfoboxes.length,
    prunedBlocks,
  };
}
