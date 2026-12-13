/**
 * Pure TypeScript port of Crawl4AI's core content-filtering algorithms (~250 lines):
 *
 *   1. 5-dimensional `pruningContentFilter` (PruningContentFilter): scores each
 *      Markdown block across text density, link density, word-count saturation,
 *      boilerplate signals, and neighborhood coherence; prunes low-signal residual
 *      chrome while keeping headings, tables, and fenced code intact.
 *   2. Query-aware `bm25ContentFilter` (BM25ContentFilter → `fit_markdown`):
 *      Okapi BM25 (`k1=1.2`, `b=0.75`) with CJK unigram/bigram + Latin tokenization,
 *      preserving heading hierarchy and document order.
 *   3. `buildMarkdownWithCitations` (`markdown_with_citations`): converts inline
 *      links outside code blocks/spans into numbered footnote citations `[1]` with
 *      a deduplicated reference index table at the bottom.
 *
 * Pure transforms — zero network/electron/DOM dependencies.
 */

export interface MarkdownBlock {
  kind: 'heading' | 'code' | 'table' | 'prose';
  text: string;
  /** Heading level (1-6) when `kind === 'heading'`. */
  level?: number;
}

const FENCE_OPEN_RE = /^([ \t]{0,3})(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^[ \t]{0,3}(#{1,6})[ \t]+(.+)$/;
const CJK_RUN_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g;
const LATIN_TOKEN_RE = /[a-z0-9][a-z0-9_-]{1,}/g;
const INLINE_LINK_RE = /(?<!!)\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)(?:\s+"[^"]*")?\)/g;

const BOILERPLATE_RE =
  /\b(?:cookie\s+policy|accept\s+all\s+cookies|privacy\s+policy|terms\s+of\s+(?:service|use)|all\s+rights\s+reserved|subscribe\s+to\s+our|sign\s+in|log\s+in|create\s+account|share\s+this\s+article|follow\s+us\s+on|advertisement|sponsored\s+content|back\s+to\s+top|jump\s+to\s+(?:navigation|search))\b|隐私政策|用户协议|版权所有|关注我们|登录\s*[/|｜]\s*注册|分享到|免责声明|广告推广|返回顶部|跳到导航|跳到搜索|编辑源代码|查看历史/i;

function isFenceClose(line: string, char: string, len: number): boolean {
  const escaped = char === '~' ? '~' : '`';
  return new RegExp(`^[ \\t]{0,3}${escaped}{${len},}[ \\t]*$`).test(line);
}

/** Split Markdown into fence-aware semantic blocks (headings, code, tables, prose). */
export function splitMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const lines = String(markdown ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const blocks: MarkdownBlock[] = [];
  let buf: string[] = [];
  let fence: { char: string; len: number } | null = null;

  const classifyAndFlush = (): void => {
    const raw = buf.join('\n').trim();
    buf = [];
    if (!raw) return;
    const rawLines = raw.split('\n');
    const pipeLines = rawLines.filter((l) => l.includes('|')).length;
    const isTable = rawLines.length >= 2 && pipeLines >= Math.ceil(rawLines.length * 0.7);
    blocks.push({ kind: isTable ? 'table' : 'prose', text: raw });
  };

  for (const line of lines) {
    if (fence) {
      buf.push(line);
      if (isFenceClose(line, fence.char, fence.len)) {
        blocks.push({ kind: 'code', text: buf.join('\n') });
        buf = [];
        fence = null;
      }
      continue;
    }
    const open = FENCE_OPEN_RE.exec(line);
    if (open && !(open[2]?.[0] === '`' && (open[3] ?? '').includes('`'))) {
      classifyAndFlush();
      fence = { char: open[2]![0]!, len: open[2]!.length };
      buf.push(line);
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      classifyAndFlush();
      blocks.push({ kind: 'heading', level: heading[1]!.length, text: line.trim() });
      continue;
    }
    if (!line.trim()) {
      classifyAndFlush();
      continue;
    }
    buf.push(line);
  }

  if (fence && buf.length > 0) {
    blocks.push({ kind: 'code', text: buf.join('\n') });
  } else {
    classifyAndFlush();
  }
  return blocks;
}

/** CJK unigram/bigram + Latin alphanumeric tokenizer for BM25 and word scoring. */
export function tokenizeTextForBm25(text: string): string[] {
  const lower = String(text ?? '').toLowerCase();
  const tokens: string[] = [];
  for (const m of lower.match(LATIN_TOKEN_RE) ?? []) {
    tokens.push(m);
  }
  for (const run of lower.match(CJK_RUN_RE) ?? []) {
    if (run.length === 1) {
      tokens.push(run);
      continue;
    }
    for (let i = 0; i < run.length; i += 1) {
      tokens.push(run[i]!);
      if (i + 1 < run.length) tokens.push(run.slice(i, i + 2));
    }
  }
  return tokens;
}

// ── 1. 5-Dimensional PruningContentFilter ──

export interface PruningFilterOptions {
  /** Base retention threshold in [0, 1]. Default 0.42. */
  threshold?: number;
  /** 'dynamic' adjusts slightly upward on very noisy long pages; 'fixed' uses threshold verbatim. */
  thresholdType?: 'dynamic' | 'fixed';
  /** Minimum character length before pruning activates (short pages stay untouched). Default 1200. */
  minDocumentChars?: number;
  /** Minimum share of prose chars to keep (anti-over-prune floor). Default 0.35. */
  minKeepRatio?: number;
}

export interface PruningFilterResult {
  markdown: string;
  keptBlocks: number;
  prunedBlocks: number;
  applied: boolean;
}

function scoreBlockBase(block: MarkdownBlock): {
  score: number;
  linkRatio: number;
  wordUnits: number;
  isBoilerplate: boolean;
} {
  if (block.kind === 'code' || block.kind === 'table') {
    return { score: 0.92, linkRatio: 0, wordUnits: 40, isBoilerplate: false };
  }
  if (block.kind === 'heading') {
    return { score: 0.85, linkRatio: 0, wordUnits: 6, isBoilerplate: false };
  }
  const raw = block.text;
  const rawLen = Math.max(1, raw.length);

  // Dimension 1: Link density (markdown links + bare URLs)
  let linkChars = 0;
  let linkLabelChars = 0;
  for (const m of raw.matchAll(INLINE_LINK_RE)) {
    linkChars += m[0].length;
    linkLabelChars += m[1]?.length ?? 0;
  }
  for (const m of raw.matchAll(/(?<!\()https?:\/\/\S+/g)) {
    linkChars += m[0].length;
  }
  const stripped = raw
    .replace(INLINE_LINK_RE, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/[*_~`#>|[\]()-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const textLen = stripped.length;
  const linkRatio = Math.min(
    1,
    textLen > 0 ? linkLabelChars / Math.max(1, textLen) : linkChars / rawLen,
  );
  const linkQuality = 1 - Math.min(1, linkRatio * 0.95);

  // Dimension 2: Text density (meaningful visible chars vs raw markup overhead)
  const textDensity = Math.min(1, textLen / rawLen);

  // Dimension 3: Word-count saturation (CJK chars / 1.5 + Latin words)
  const cjkChars = (stripped.match(/[\u3040-\u9fff\uac00-\ud7af]/g) ?? []).length;
  const latinWords = stripped
    .replace(/[\u3040-\u9fff\uac00-\ud7af]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  const wordUnits = latinWords + cjkChars / 1.5;
  const wordScore = Math.min(1, Math.log1p(wordUnits) / Math.log1p(28));

  // Dimension 4: Boilerplate / chrome penalty
  const isBoilerplate = BOILERPLATE_RE.test(raw) && wordUnits < 45;
  const boilerplateScore = isBoilerplate ? 0.05 : 1.0;

  // Weighted 4-dim base score (5th dim = neighborhood coherence added in pass 2)
  const base = textDensity * 0.25 + linkQuality * 0.3 + wordScore * 0.3 + boilerplateScore * 0.15;

  return {
    score: isBoilerplate ? Math.min(base, 0.22) : base,
    linkRatio,
    wordUnits,
    isBoilerplate,
  };
}

/**
 * 5-dimensional PruningContentFilter (Crawl4AI algorithm port).
 * Removes low-signal nav lists, link farms, and boilerplate strips while keeping
 * substantive paragraphs, headings attached to kept sections, tables, and code.
 */
export function pruningContentFilter(
  markdown: string,
  opts: PruningFilterOptions = {},
): PruningFilterResult {
  const input = String(markdown ?? '').trim();
  const minDocChars = opts.minDocumentChars ?? 1200;
  if (!input || input.length < minDocChars) {
    return { markdown: input, keptBlocks: 1, prunedBlocks: 0, applied: false };
  }

  const blocks = splitMarkdownBlocks(input);
  if (blocks.length <= 3) {
    return { markdown: input, keptBlocks: blocks.length, prunedBlocks: 0, applied: false };
  }

  const baseMetrics = blocks.map(scoreBlockBase);
  // Dimension 5: Position / neighborhood coherence (blocks sitting between
  // high-scoring prose blocks get a coherence lift; isolated short stubs do not).
  const finalScores = baseMetrics.map((m, i) => {
    const prev = i > 0 ? baseMetrics[i - 1]!.score : 0;
    const next = i + 1 < baseMetrics.length ? baseMetrics[i + 1]!.score : 0;
    const neighborAvg = (prev + next) / 2;
    const coherence = m.isBoilerplate ? 0 : neighborAvg * 0.12;
    return Math.min(1, m.score * 0.88 + coherence);
  });

  const baseThreshold = opts.threshold ?? 0.42;
  let threshold = baseThreshold;
  if (opts.thresholdType !== 'fixed') {
    const proseScores = finalScores.filter((_, i) => blocks[i]!.kind === 'prose');
    if (proseScores.length >= 6) {
      const avg = proseScores.reduce((a, b) => a + b, 0) / proseScores.length;
      threshold = Math.max(baseThreshold * 0.85, Math.min(baseThreshold + 0.1, avg * 0.72));
    }
  }

  const keepFlags = blocks.map((b, i) => {
    if (b.kind === 'code' || b.kind === 'table') return true;
    if (b.kind === 'heading') return false; // resolved after children
    return finalScores[i]! >= threshold;
  });

  // Preserve headings that introduce at least one kept non-heading block before the next heading of <= level
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i]!;
    if (b.kind !== 'heading') continue;
    const myLevel = b.level ?? 2;
    for (let j = i + 1; j < blocks.length; j += 1) {
      const child = blocks[j]!;
      if (child.kind === 'heading' && (child.level ?? 2) <= myLevel) break;
      if (child.kind !== 'heading' && keepFlags[j]) {
        keepFlags[i] = true;
        break;
      }
    }
  }

  const kept = blocks.filter((_, i) => keepFlags[i]);
  const output = kept
    .map((b) => b.text)
    .join('\n\n')
    .trim();
  const minKeepRatio = opts.minKeepRatio ?? 0.35;
  if (!output || output.length < input.length * minKeepRatio) {
    return { markdown: input, keptBlocks: blocks.length, prunedBlocks: 0, applied: false };
  }

  return {
    markdown: output,
    keptBlocks: kept.length,
    prunedBlocks: blocks.length - kept.length,
    applied: kept.length < blocks.length,
  };
}

// ── 2. Query-Aware BM25ContentFilter (`fit_markdown`) ──

export interface Bm25FilterOptions {
  /** Okapi BM25 k1 saturation parameter. Default 1.2. */
  k1?: number;
  /** Okapi BM25 length normalization parameter. Default 0.75. */
  b?: number;
  /** Minimum BM25 score for a block to be kept. Default 0.5. */
  threshold?: number;
  /** Include ±1 neighboring prose block around matched blocks for context. Default true. */
  includeNeighbors?: boolean;
  /** Maximum output characters (optional cap). */
  maxChars?: number;
}

export interface Bm25FilterResult {
  fitMarkdown: string;
  matchedBlocks: number;
  totalBlocks: number;
  topScore: number;
  hasMatch: boolean;
}

/**
 * Query-aware Okapi BM25 content filter producing high-SNR `fit_markdown`.
 * Preserves parent section headings and original document ordering.
 */
export function bm25ContentFilter(
  markdown: string,
  query: string,
  opts: Bm25FilterOptions = {},
): Bm25FilterResult {
  const input = String(markdown ?? '').trim();
  const rawQuery = String(query ?? '').trim();
  if (!input || !rawQuery) {
    return { fitMarkdown: input, matchedBlocks: 0, totalBlocks: 0, topScore: 0, hasMatch: false };
  }

  const queryTokens = [...new Set(tokenizeTextForBm25(rawQuery))];
  if (queryTokens.length === 0) {
    return { fitMarkdown: input, matchedBlocks: 0, totalBlocks: 0, topScore: 0, hasMatch: false };
  }

  const blocks = splitMarkdownBlocks(input);
  if (blocks.length === 0) {
    return { fitMarkdown: '', matchedBlocks: 0, totalBlocks: 0, topScore: 0, hasMatch: false };
  }

  const k1 = opts.k1 ?? 1.2;
  const b = opts.b ?? 0.75;
  const threshold = opts.threshold ?? 0.5;
  const includeNeighbors = opts.includeNeighbors !== false;

  // Build per-block token frequencies
  const docTokens = blocks.map((blk) => tokenizeTextForBm25(blk.text));
  const docFreq = new Map<string, number>();
  let totalLen = 0;
  const tfMaps: Array<Map<string, number>> = [];

  for (const tokens of docTokens) {
    totalLen += tokens.length;
    const tf = new Map<string, number>();
    for (const tok of tokens) tf.set(tok, (tf.get(tok) ?? 0) + 1);
    tfMaps.push(tf);
    for (const tok of tf.keys()) {
      docFreq.set(tok, (docFreq.get(tok) ?? 0) + 1);
    }
  }

  const N = blocks.length;
  const avgdl = Math.max(1, totalLen / N);
  const queryLower = rawQuery.toLowerCase();

  const scores = blocks.map((blk, i) => {
    const tf = tfMaps[i]!;
    const dl = docTokens[i]!.length;
    if (dl === 0) return 0;
    let score = 0;
    for (const term of queryTokens) {
      const f = tf.get(term) ?? 0;
      if (f === 0) continue;
      const df = docFreq.get(term) ?? 0;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const num = f * (k1 + 1);
      const den = f + k1 * (1 - b + b * (dl / avgdl));
      score += idf * (num / den);
    }
    // Exact phrase bonus
    if (queryLower.length >= 2 && blk.text.toLowerCase().includes(queryLower)) {
      score += 1.5;
    }
    return score;
  });

  const topScore = Math.max(0, ...scores);
  if (topScore < threshold) {
    return {
      fitMarkdown: '',
      matchedBlocks: 0,
      totalBlocks: blocks.length,
      topScore,
      hasMatch: false,
    };
  }

  const effectiveThreshold = Math.max(threshold, topScore * 0.25);
  const selected = new Set<number>();
  let matchedBlocks = 0;

  for (let i = 0; i < blocks.length; i += 1) {
    if (scores[i]! >= effectiveThreshold) {
      matchedBlocks += 1;
      selected.add(i);
      if (includeNeighbors) {
        if (i - 1 >= 0) selected.add(i - 1);
        if (i + 1 < blocks.length) selected.add(i + 1);
      }
      // Attach nearest ancestor heading chain so extracted chunks stay grounded
      let neededLevel = blocks[i]!.kind === 'heading' ? (blocks[i]!.level ?? 6) - 1 : 6;
      for (let h = i - 1; h >= 0 && neededLevel >= 1; h -= 1) {
        const cand = blocks[h]!;
        if (cand.kind === 'heading' && (cand.level ?? 6) <= neededLevel) {
          selected.add(h);
          neededLevel = (cand.level ?? 1) - 1;
        }
      }
    }
  }

  const orderedIndices = [...selected].sort((a, bIdx) => a - bIdx);
  const chosen: string[] = [];
  let charCount = 0;
  for (const idx of orderedIndices) {
    const piece = blocks[idx]!.text;
    if (opts.maxChars && charCount > 0 && charCount + piece.length + 2 > opts.maxChars) break;
    chosen.push(piece);
    charCount += piece.length + 2;
  }

  return {
    fitMarkdown: chosen.join('\n\n').trim(),
    matchedBlocks,
    totalBlocks: blocks.length,
    topScore,
    hasMatch: chosen.length > 0,
  };
}

// ── 3. Citations Extraction (`markdown_with_citations`) ──

export interface MarkdownCitationEntry {
  index: number;
  url: string;
  label: string;
}

export interface MarkdownWithCitationsResult {
  markdownWithCitations: string;
  citations: MarkdownCitationEntry[];
}

/**
 * Convert inline Markdown links `[label](https://...)` (outside fenced code and
 * inline code spans) into compact numbered citations `label[1]` plus a
 * deduplicated footer reference table.
 */
export function buildMarkdownWithCitations(
  markdown: string,
  opts: { heading?: string } = {},
): MarkdownWithCitationsResult {
  const blocks = splitMarkdownBlocks(markdown);
  const urlToIndex = new Map<string, number>();
  const citations: MarkdownCitationEntry[] = [];

  const registerUrl = (url: string, label: string): number => {
    const existing = urlToIndex.get(url);
    if (existing !== undefined) return existing;
    const index = citations.length + 1;
    urlToIndex.set(url, index);
    citations.push({ index, url, label: label.trim() || url });
    return index;
  };

  const rewriteTextOutsideInlineCode = (text: string): string => {
    // Split on inline code spans (`...`) so code examples are never rewritten
    const parts = text.split(/(`+[^`]+`+)/g);
    return parts
      .map((part, idx) => {
        if (idx % 2 === 1) return part; // inline code span
        return part.replace(INLINE_LINK_RE, (_full, label: string, url: string) => {
          const n = registerUrl(url, label);
          return `${label}[${n}]`;
        });
      })
      .join('');
  };

  const rewrittenBlocks = blocks.map((blk) =>
    blk.kind === 'code' ? blk.text : rewriteTextOutsideInlineCode(blk.text),
  );

  const body = rewrittenBlocks.join('\n\n').trim();
  if (citations.length === 0) {
    return { markdownWithCitations: body, citations: [] };
  }

  const heading = opts.heading ?? '### 引用链接';
  const refLines = citations.map((c) => `[${c.index}]: ${c.url} (${c.label})`);
  return {
    markdownWithCitations: `${body}\n\n${heading}\n${refLines.join('\n')}`,
    citations,
  };
}
