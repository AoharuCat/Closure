import {
  marked,
  Marked,
  Renderer,
  type Token,
  type TokenizerAndRendererExtension,
  type Tokens,
} from 'marked';
import TurndownService from 'turndown';
import DOMPurify from 'dompurify';
import { stripFrontmatter } from './frontmatter';
import {
  parseSafeAgentMarkdownHref,
  type ClosureInquiryTab,
  type ParsedAgentMarkdownLink,
} from './agentMarkdownLinks';

export { parseSafeAgentMarkdownHref, type ClosureInquiryTab, type ParsedAgentMarkdownLink };

marked.setOptions({
  gfm: true,
  breaks: false,
});

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
  emDelimiter: '*',
  strongDelimiter: '**',
});

turndown.addRule('strikethrough', {
  filter: ['s', 'del'] as Array<keyof HTMLElementTagNameMap>,
  replacement: (content) => `~~${content}~~`,
});

// ── Serializer escape policy (dogfood R3 / R10) ───────────────────────────
// turndown's default text-node escape rewrites EVERY underscore
// (`book_id` → `book\_id`) and every text-node-start `=` run (`= 正文` →
// `\= 正文`). On the editor's save path that is pure byte drift — the R3
// dogfood derived .md accumulated this escape pollution on every in-app
// save. The defaults are load-bearing in general (escaped output must
// re-parse to the same literals), so only the two offending rules are
// replaced with boundary-aware versions; every other default escape stays:
//  - `_`: an underscore run flanked by letters/digits on BOTH sides can
//    never open or close emphasis (CommonMark intraword rule), so it stays
//    unescaped — `book_id=…` round-trips byte-exact. Word-boundary runs (a
//    space/punctuation/line edge on a side) are still escaped so a literal
//    `_x_` never turns into emphasis on re-parse.
//  - `=`: only an `=` run at a text-node start that forms a whole line can
//    act as a setext underline on re-parse; `= 正文` (content after the
//    run) cannot, and stays unescaped.
// `escape` is a public TurndownService method consulted for every non-code
// text node, so shadowing it on the shared instance retargets every
// serialization through htmlToMarkdown.
const EDITOR_ESCAPES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\\/g, '\\\\'],
  [/\*/g, '\\*'],
  [/^-/g, '\\-'],
  [/^\+ /g, '\\+ '],
  [/^(#{1,6}) /g, '\\$1 '],
  [/`/g, '\\`'],
  [/^~~~/g, '\\~~~'],
  [/\[/g, '\\['],
  [/\]/g, '\\]'],
  [/^>/g, '\\>'],
  [/^(\d+)\. /g, '$1\\. '],
];

const SETEXT_UNDERLINE_AT_START_RE = /^(=+)(?=[ \t]*(?:\n|$))/;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

function escapeUnderscoreRuns(text: string): string {
  if (!text.includes('_')) return text;
  let out = '';
  let runStart = -1;
  for (let i = 0; i <= text.length; i++) {
    if (i < text.length && text.charAt(i) === '_') {
      if (runStart === -1) runStart = i;
      continue;
    }
    if (runStart !== -1) {
      const run = text.slice(runStart, i);
      const before = runStart > 0 ? text.charAt(runStart - 1) : '';
      const after = i < text.length ? text.charAt(i) : '';
      const intraword =
        before !== '' &&
        after !== '' &&
        LETTER_OR_DIGIT.test(before) &&
        LETTER_OR_DIGIT.test(after);
      out += intraword ? run : run.replace(/_/g, '\\_');
      runStart = -1;
    }
    if (i < text.length) out += text.charAt(i);
  }
  return out;
}

/** Boundary-aware replacement for turndown's default text-node escape. */
function escapeEditorText(text: string): string {
  let out = text;
  for (const [re, replacement] of EDITOR_ESCAPES) out = out.replace(re, replacement);
  // `=` rule after the pipeline so its inserted backslash is not doubled by
  // the `\\` rule above.
  out = out.replace(SETEXT_UNDERLINE_AT_START_RE, '\\$1');
  return escapeUnderscoreRuns(out);
}

turndown.escape = escapeEditorText;

export function markdownToHtml(markdown: string): string {
  if (!markdown) return '';
  return (marked.parse(markdown, { async: false }) as string).trimEnd();
}

// ── Model-output rendering (dogfood R3 U1: promoted from features/agent-panel) ──

// Wave 10A (BUG-P2-01): Strip leaked internal protocol tags (such as
// `<tool_call_placeholder>` or `<call:mcp_...>`) outside fenced code blocks and
// inline code spans so historical or live assistant transcripts never expose
// raw internal placeholders while preserving normal novel prose like `<系统提示：...>`.
const CODE_SEGMENT_RE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g;
const LEAKED_PROTOCOL_PLACEHOLDER_RE =
  /<tool_call_placeholder(?:\s[^>]*)?>[\s\S]*?<\/tool_call_placeholder\s*>|<\/?tool_call_placeholder(?:\s[^>]*)?\/?>|<\/?call:mcp_[a-zA-Z0-9_.:-]+(?:\s[^>]*)?\/?>/gi;

/**
 * Strip leaked internal agent/MCP protocol placeholder tags from assistant
 * display text while preserving fenced code blocks, inline code spans, and
 * normal angle-bracket novel prose (e.g. `<系统提示：...>`).
 */
export function sanitizeAgentDisplayContent(content: string): string {
  if (!content) return content;
  if (!/tool_call_placeholder|call:mcp_/i.test(content)) return content;

  const cleaned = content
    .split(CODE_SEGMENT_RE)
    .map((segment, index) => {
      // Odd capture groups are fenced/inline code spans — leave verbatim (including internal whitespace).
      if (index % 2 === 1) return segment;
      return segment
        .replace(LEAKED_PROTOCOL_PLACEHOLDER_RE, '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n');
    })
    .join('');

  return cleaned.trimEnd();
}

const WHITESPACE_RE = /\s/;
const UNICODE_PUNCT_OR_SYMBOL_RE = /[\p{P}\p{S}]/u;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})[^\n]*$/;
const THEMATIC_BREAK_STAR_RE = /^\s*(?:\*[ \t]*){3,}$/;
const TABLE_ROW_OUTER_PIPES_RE = /^\s*\|.*\|\s*$/;

function firstCodePointChar(s: string): string {
  if (!s) return '';
  const cp = s.codePointAt(0);
  return cp === undefined ? '' : String.fromCodePoint(cp);
}

function lastCodePointChar(s: string): string {
  if (!s) return '';
  const last = s.charCodeAt(s.length - 1);
  if (last >= 0xdc00 && last <= 0xdfff && s.length >= 2) {
    const prev = s.charCodeAt(s.length - 2);
    if (prev >= 0xd800 && prev <= 0xdbff) return s.slice(-2);
  }
  return s[s.length - 1];
}

function isWhitespaceOrEmpty(ch: string): boolean {
  return ch === '' || WHITESPACE_RE.test(ch);
}

function isPunctOrSymbol(ch: string): boolean {
  return ch !== '' && UNICODE_PUNCT_OR_SYMBOL_RE.test(ch);
}

function findClosingBackticksOnLine(text: string, start: number, count: number): number {
  let i = start;
  while (i < text.length && text[i] !== '\n') {
    if (text[i] === '`') {
      let run = 0;
      while (i + run < text.length && text[i + run] === '`') run++;
      if (run === count) return i + run;
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

function findClosingAsteriskRunOnLine(
  text: string,
  start: number,
  delimLen: number,
  stopAtPipe: boolean,
): number {
  let i = start;
  while (i < text.length && text[i] !== '\n') {
    if (text[i] === '\\' && i + 1 < text.length && text[i + 1] !== '\n') {
      i += 2;
      continue;
    }
    if (text[i] === '`') {
      let cRun = 0;
      while (i + cRun < text.length && text[i + cRun] === '`') cRun++;
      const cEnd = findClosingBackticksOnLine(text, i + cRun, cRun);
      i = cEnd !== -1 ? cEnd : i + cRun;
      continue;
    }
    if (stopAtPipe && text[i] === '|') {
      return -1;
    }
    if (text[i] === '*') {
      let run = 0;
      while (i + run < text.length && text[i + run] === '*') run++;
      if (run === delimLen) return i;
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

function normalizeBoldInnerSpacesInLine(line: string): string {
  if (!line.includes('**') || THEMATIC_BREAK_STAR_RE.test(line)) return line;

  const stopAtPipe = TABLE_ROW_OUTER_PIPES_RE.test(line);
  let out = '';
  let i = 0;

  while (i < line.length) {
    if (line[i] === '\\' && i + 1 < line.length) {
      out += line.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (line[i] === '`') {
      let run = 0;
      while (i + run < line.length && line[i + run] === '`') run++;
      const closeEnd = findClosingBackticksOnLine(line, i + run, run);
      if (closeEnd !== -1) {
        out += line.slice(i, closeEnd);
        i = closeEnd;
      } else {
        out += line.slice(i, i + run);
        i += run;
      }
      continue;
    }
    if (line[i] === '*') {
      let run = 0;
      while (i + run < line.length && line[i + run] === '*') run++;
      if (run !== 2) {
        out += line.slice(i, i + run);
        i += run;
        continue;
      }

      const innerStart = i + 2;
      const closeStart = findClosingAsteriskRunOnLine(line, innerStart, 2, stopAtPipe);
      if (closeStart !== -1) {
        const inner = line.slice(innerStart, closeStart);
        const trimmed = inner.replace(/^[ \t]+|[ \t]+$/g, '');
        if (trimmed.length > 0) {
          out += `**${trimmed}**`;
          i = closeStart + 2;
          continue;
        }
      }

      out += '**';
      i += 2;
      continue;
    }

    out += line[i];
    i++;
  }

  return out;
}

/**
 * Display-only preprocessor for model-authored markdown (`renderMarkdown` and
 * `renderAgentMessageMarkdown`). Never runs on the TipTap editor round-trip
 * path (`markdownToHtml` / `htmlToMarkdown` / `isMarkdownRoundTripLossy`).
 *
 * Preserves fenced code blocks (including unclosed streaming fences) and inline
 * backtick code spans verbatim, while trimming stray inner spaces right inside
 * same-line `**...**` emphasis pairs (e.g. `**沙特内战 (Saudi Civil War) **`).
 */
export function normalizeCjkEmphasisForDisplay(markdown: string): string {
  if (!markdown || !markdown.includes('**')) return markdown;

  const lines = markdown.split('\n');
  let activeFenceChar: '`' | '~' | null = null;
  let activeFenceLen = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    const lineNoCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const cr = rawLine.endsWith('\r') ? '\r' : '';

    if (activeFenceChar !== null) {
      const trimmedEnd = lineNoCr.replace(/[ \t]+$/, '');
      const closeMatch = /^ {0,3}(`{3,}|~{3,})$/.exec(trimmedEnd);
      if (
        closeMatch &&
        closeMatch[1][0] === activeFenceChar &&
        closeMatch[1].length >= activeFenceLen
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      continue;
    }

    const openMatch = FENCE_OPEN_RE.exec(lineNoCr);
    if (openMatch) {
      const fence = openMatch[1];
      const fenceChar = fence[0] as '`' | '~';
      // Per CommonMark, backtick fence info strings cannot contain backticks.
      if (
        fenceChar === '~' ||
        !lineNoCr.slice(openMatch[0].indexOf(fence) + fence.length).includes('`')
      ) {
        activeFenceChar = fenceChar;
        activeFenceLen = fence.length;
        continue;
      }
    }

    if (lineNoCr.includes('**')) {
      lines[idx] = normalizeBoldInnerSpacesInLine(lineNoCr) + cr;
    }
  }

  return lines.join('\n');
}

function escapeHtmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

interface CjkEmphasisToken extends Tokens.Generic {
  type: 'cjkEmphasis';
  raw: string;
  text: string;
  delimLen: 2 | 3;
  tokens: Token[];
}

/**
 * CommonMark §6.2 flanking-delimiter fallback for CJK + punctuation adjacency
 * (e.g. `立下了**「反讨好」**的硬骨头` or `**沙特内战 (Saudi Civil War)**砸穿`).
 * Only intervenes when standard CommonMark left/right flanking rules would
 * reject the opener or closer; all standard emphasis passes through natively.
 * Inner text is lexed via `this.lexer.inlineTokens(inner)` so inline code,
 * links, italics, and literal angle-bracket prose (`<系统提示：...>`) remain
 * intact and safe.
 */
const cjkEmphasisExtension: TokenizerAndRendererExtension = {
  name: 'cjkEmphasis',
  level: 'inline',
  start(src: string) {
    return src.indexOf('**');
  },
  tokenizer(src: string, tokens: Token[]): CjkEmphasisToken | undefined {
    if (!src.startsWith('**') || src.startsWith('****')) return undefined;
    const delimLen: 2 | 3 = src.startsWith('***') ? 3 : 2;
    if (src.length < delimLen * 2 + 1) return undefined;
    if (WHITESPACE_RE.test(src[delimLen])) return undefined;

    const closeStart = findClosingAsteriskRunOnLine(src, delimLen, delimLen, false);
    if (closeStart === -1) return undefined;

    const inner = src.slice(delimLen, closeStart);
    if (!inner || WHITESPACE_RE.test(inner[inner.length - 1])) return undefined;

    const prevToken = tokens[tokens.length - 1];
    const prevRaw = prevToken?.raw ?? '';
    const beforeOpen = lastCodePointChar(prevRaw);
    const afterOpen = firstCodePointChar(inner);
    const beforeClose = lastCodePointChar(inner);
    const afterClose = firstCodePointChar(src.slice(closeStart + delimLen));

    const openerBlocked =
      isPunctOrSymbol(afterOpen) &&
      !isWhitespaceOrEmpty(beforeOpen) &&
      !isPunctOrSymbol(beforeOpen);
    const closerBlocked =
      isPunctOrSymbol(beforeClose) &&
      !isWhitespaceOrEmpty(afterClose) &&
      !isPunctOrSymbol(afterClose);

    if (!openerBlocked && !closerBlocked) return undefined;

    return {
      type: 'cjkEmphasis',
      raw: src.slice(0, closeStart + delimLen),
      text: inner,
      delimLen,
      tokens: this.lexer.inlineTokens(inner),
    };
  },
  renderer(token: Tokens.Generic) {
    const t = token as CjkEmphasisToken;
    const innerHtml = this.parser.parseInline(t.tokens);
    return t.delimLen === 3
      ? `<em><strong>${innerHtml}</strong></em>`
      : `<strong>${innerHtml}</strong>`;
  },
};

function createDisplayMarked(breaks: boolean): Marked {
  const defaultRenderer = new Renderer();
  const instance = new Marked({ gfm: true, breaks });
  instance.use({
    extensions: [cjkEmphasisExtension],
    renderer: {
      table(token: Tokens.Table) {
        const tableHtml = defaultRenderer.table.call(this, token).trimEnd();
        return `<div class="agent-md-table-wrap">${tableHtml}</div>\n`;
      },
      code(token: Tokens.Code) {
        const codeHtml = defaultRenderer.code.call(this, token);
        const rawLang = (token.lang ?? '').trim().split(/\s+/)[0] ?? '';
        const safeLang = rawLang.replace(/[^a-zA-Z0-9_+#.-]/g, '').slice(0, 24);
        if (!safeLang) return codeHtml;
        return `<div class="agent-md-code-block"><div class="agent-md-code-lang">${escapeHtmlText(safeLang)}</div>${codeHtml.trimEnd()}</div>\n`;
      },
    },
  });
  return instance;
}

const displayMarked = createDisplayMarked(false);
const agentMessageMarked = createDisplayMarked(true);

export interface StreamingMarkdownSplit {
  readonly settledBlocks: string[];
  readonly activeBlock: string;
}

/**
 * Split streaming markdown into stable completed top-level blocks (`settledBlocks`)
 * and the single trailing active block (`activeBlock`) using `agentMessageMarked.lexer`.
 *
 * - Keeps multi-line lists, blockquotes, fenced code blocks, and GFM tables intact.
 * - Preserves reference-style link definitions (`[id]: url`) by attaching them to
 *   blocks that reference links (`]`), while excluding empty `def`-only settled entries.
 */
export function splitStreamingMarkdownBlocks(markdown: string): StreamingMarkdownSplit {
  if (!markdown || !markdown.trim()) {
    return { settledBlocks: [], activeBlock: '' };
  }

  const tokens = agentMessageMarked.lexer(markdown);
  const nonSpaceIndices: number[] = [];
  const defRaws: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === 'space') continue;
    nonSpaceIndices.push(i);
    if (token.type === 'def' && token.raw.trim()) {
      defRaws.push(token.raw.replace(/(?:\r?\n)+$/, ''));
    }
  }

  if (nonSpaceIndices.length === 0) {
    return { settledBlocks: [], activeBlock: '' };
  }

  const lastNonSpaceIdx = nonSpaceIndices[nonSpaceIndices.length - 1];
  const defFooter = defRaws.length > 0 ? defRaws.join('\n') : '';
  const settledBlocks: string[] = [];

  for (const idx of nonSpaceIndices) {
    if (idx === lastNonSpaceIdx) break;
    const token = tokens[idx];
    if (token.type === 'def') continue;
    const blockRaw = token.raw.replace(/(?:\r?\n)+$/, '');
    if (!blockRaw.trim()) continue;
    if (defFooter && token.type !== 'code' && token.type !== 'hr' && blockRaw.includes(']')) {
      settledBlocks.push(`${blockRaw}\n\n${defFooter}`);
    } else {
      settledBlocks.push(blockRaw);
    }
  }

  const lastToken = tokens[lastNonSpaceIdx];
  const activeRaw = tokens
    .slice(lastNonSpaceIdx)
    .map((token) => token.raw)
    .join('')
    .replace(/(?:\r?\n)+$/, '');
  const activeBlock =
    defFooter &&
    lastToken.type !== 'def' &&
    lastToken.type !== 'code' &&
    lastToken.type !== 'hr' &&
    activeRaw.includes(']')
      ? `${activeRaw}\n\n${defFooter}`
      : activeRaw;

  return { settledBlocks, activeBlock };
}

const STREAM_THEMATIC_BREAK_RE = /^\s*(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const STREAM_TABLE_DELIM_LINE_RE = /^\s*\|?[\s:|-]+\|?\s*$/;

function findClosingInlineBackticks(text: string, start: number, count: number): number {
  let i = start;
  while (i < text.length) {
    if (text[i] === '\n' && text[i + 1] === '\n') return -1;
    if (text[i] === '`') {
      let run = 0;
      while (i + run < text.length && text[i + run] === '`') run += 1;
      if (run === count) return i + run;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

/**
 * Gently close incomplete markdown syntax in the trailing active streaming block
 * (unclosed fenced code blocks, inline code spans, bold `**` / `***`, strikethrough `~~`)
 * so partial tokens do not flash raw delimiters mid-stream.
 *
 * Strictly preserves already-closed markdown, GFM tables, `closure-ref://` links,
 * and angle-bracket novel prose (e.g. `<系统提示：...>`).
 */
export function closeIncompleteMarkdownForStream(fragment: string): string {
  if (!fragment) return fragment;

  // 1. Scan fenced code blocks across lines using CommonMark rules.
  const lines = fragment.split('\n');
  let activeFenceChar: '`' | '~' | null = null;
  let activeFenceLen = 0;
  let offset = 0;
  let afterLastClosedFenceOffset = 0;
  let hasTableDelimiter = false;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = lines[idx];
    const lineNoCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const nextOffset = offset + rawLine.length + (idx < lines.length - 1 ? 1 : 0);

    if (activeFenceChar !== null) {
      const trimmedEnd = lineNoCr.replace(/[ \t]+$/, '');
      const closeMatch = /^ {0,3}(`{3,}|~{3,})$/.exec(trimmedEnd);
      if (
        closeMatch &&
        closeMatch[1][0] === activeFenceChar &&
        closeMatch[1].length >= activeFenceLen
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
        afterLastClosedFenceOffset = nextOffset;
      }
      offset = nextOffset;
      continue;
    }

    const openMatch = FENCE_OPEN_RE.exec(lineNoCr);
    if (openMatch) {
      const fence = openMatch[1];
      const fenceChar = fence[0] as '`' | '~';
      if (
        fenceChar === '~' ||
        !lineNoCr.slice(openMatch[0].indexOf(fence) + fence.length).includes('`')
      ) {
        activeFenceChar = fenceChar;
        activeFenceLen = fence.length;
        offset = nextOffset;
        continue;
      }
    }

    if (
      lineNoCr.includes('|') &&
      lineNoCr.includes('-') &&
      STREAM_TABLE_DELIM_LINE_RE.test(lineNoCr)
    ) {
      hasTableDelimiter = true;
    }
    offset = nextOffset;
  }

  if (activeFenceChar !== null) {
    const lastLineRaw = lines[lines.length - 1] ?? '';
    const lastLineNoCr = lastLineRaw.endsWith('\r') ? lastLineRaw.slice(0, -1) : lastLineRaw;
    const partialCloseMatch = /^ {0,3}(`+|~+)[ \t]*$/.exec(lastLineNoCr);
    if (
      partialCloseMatch &&
      partialCloseMatch[1][0] === activeFenceChar &&
      partialCloseMatch[1].length < activeFenceLen &&
      lines.length > 1
    ) {
      const missing = activeFenceLen - partialCloseMatch[1].length;
      return fragment.replace(/[ \t]*$/, '') + activeFenceChar.repeat(missing);
    }
    const separator = fragment.endsWith('\n') ? '' : '\n';
    return `${fragment}${separator}${activeFenceChar.repeat(activeFenceLen)}`;
  }

  // 2. Inspect trailing non-fenced text for unclosed inline code / bold / strikethrough.
  let scanStart = afterLastClosedFenceOffset;
  const lastLineStart = fragment.lastIndexOf('\n') + 1;
  const lastLine = fragment.slice(lastLineStart).replace(/\r$/, '');

  if (
    STREAM_THEMATIC_BREAK_RE.test(lastLine) ||
    (lastLine.includes('-') && lastLine.includes('|') && STREAM_TABLE_DELIM_LINE_RE.test(lastLine))
  ) {
    return fragment;
  }

  // Inside a GFM table row, scope inline completion to the current trailing cell after the last unescaped `|`.
  if (lastLine.trimStart().startsWith('|') || (hasTableDelimiter && lastLine.includes('|'))) {
    let lastPipe = -1;
    for (let i = lastLineStart; i < fragment.length; i += 1) {
      if (fragment[i] === '\\') {
        i += 1;
        continue;
      }
      if (fragment[i] === '|') lastPipe = i;
    }
    if (lastPipe !== -1) {
      scanStart = Math.max(scanStart, lastPipe + 1);
    }
  }

  const tail = fragment.slice(scanStart);
  if (!tail) return fragment;

  type InlineDelim = '***' | '**' | '~~';
  const stack: InlineDelim[] = [];
  let i = 0;

  while (i < tail.length) {
    const ch = tail[i];

    // Escaped character: skip verbatim.
    if (ch === '\\' && i + 1 < tail.length) {
      i += 2;
      continue;
    }

    // Blank line resets paragraph-scoped emphasis.
    if (ch === '\n' && tail[i + 1] === '\n') {
      stack.length = 0;
      i += 2;
      continue;
    }

    // Inline code span: if unclosed with real content, close it and stop.
    if (ch === '`') {
      let run = 0;
      while (i + run < tail.length && tail[i + run] === '`') run += 1;
      const closeEnd = findClosingInlineBackticks(tail, i + run, run);
      if (closeEnd !== -1) {
        i = closeEnd;
        continue;
      }
      const rest = tail.slice(i + run);
      if (rest.length > 0 && /[^`\s]/.test(rest)) {
        let trailingTicks = 0;
        while (trailingTicks < rest.length && rest[rest.length - 1 - trailingTicks] === '`') {
          trailingTicks += 1;
        }
        const needed = Math.max(1, run - Math.min(trailingTicks, run - 1));
        return `${fragment}${'`'.repeat(needed)}`;
      }
      return fragment;
    }

    // Markdown link/image destination `[...](...)`: skip closed destinations intact;
    // stop scanning if inside an unclosed destination so URLs (e.g. `closure-ref://`) stay pristine.
    if (ch === ']' && tail[i + 1] === '(') {
      let j = i + 2;
      let parenDepth = 1;
      let closed = false;
      while (j < tail.length && tail[j] !== '\n') {
        if (tail[j] === '\\' && j + 1 < tail.length) {
          j += 2;
          continue;
        }
        if (tail[j] === '(') parenDepth += 1;
        else if (tail[j] === ')') {
          parenDepth -= 1;
          if (parenDepth === 0) {
            i = j + 1;
            closed = true;
            break;
          }
        }
        j += 1;
      }
      if (closed) continue;
      // Unclosed link destination at EOF — do not inject delimiters inside URL.
      return fragment;
    }

    // Emphasis (`**`, `***`) and strikethrough (`~~`).
    if (ch === '*' || ch === '~') {
      let run = 0;
      while (i + run < tail.length && tail[i + run] === ch) run += 1;
      const prevChar = i > 0 ? tail[i - 1] : '';
      const nextChar = i + run < tail.length ? tail[i + run] : '';
      const atEof = i + run === tail.length;

      // Partial closing delimiter right at EOF (e.g. `**bold*` -> append `*`).
      if (atEof && stack.length > 0) {
        const top = stack[stack.length - 1];
        if (top[0] === ch && run < top.length && prevChar !== '' && !WHITESPACE_RE.test(prevChar)) {
          const remaining = top.slice(run);
          stack.pop();
          const restClosers = [...stack].reverse().join('');
          return `${fragment}${remaining}${restClosers}`;
        }
      }

      const delim: InlineDelim | null =
        ch === '*' && run === 3
          ? '***'
          : ch === '*' && run === 2
            ? '**'
            : ch === '~' && run === 2
              ? '~~'
              : null;

      if (delim) {
        const topIdx = stack.lastIndexOf(delim);
        const canClose = topIdx !== -1 && prevChar !== '' && !WHITESPACE_RE.test(prevChar);
        const canOpen = topIdx === -1 && nextChar !== '' && !WHITESPACE_RE.test(nextChar);
        if (canClose) {
          stack.splice(topIdx);
        } else if (canOpen) {
          stack.push(delim);
        }
      }

      i += run;
      continue;
    }

    i += 1;
  }

  if (stack.length === 0) return fragment;

  const closingSuffix = [...stack].reverse().join('');
  // Trim trailing spaces/tabs before the closing delimiter so right-flanking emphasis parses cleanly.
  const trimmedBase = fragment.replace(/[ \t]+$/, '');
  return `${trimmedBase}${closingSuffix}`;
}

/**
 * Model-authored markdown → sanitized HTML (marked + DOMPurify). Single source
 * for every surface that renders model output as rich text: agent replies
 * (AgentMessageItem), subagent draft cards, and decon reports (DeconJobPanel).
 * The renderer holds fs/git write-tool IPC access, so raw model output must
 * never run as HTML un-sanitized. Not for editor save paths — those go through
 * htmlToMarkdown round-trips above.
 */
export function renderMarkdown(content: string): string {
  const normalized = normalizeCjkEmphasisForDisplay(content);
  const html = displayMarked.parse(normalized, { async: false }) as string;
  return DOMPurify.sanitize(html);
}

/**
 * R5-D D2（task 09-27-r5-d-dialogue-presentation / U-505，2026-09-27）：agent 对话消息专用
 * 渲染——per-call `breaks: true`（段内软断行 → `<br>`），配合 `.agent-msg-md` 容器关闭
 * pre-wrap 继承（`.agent-msg-content.agent-msg-md { white-space: normal }`）成对生效：
 * 段内换行经 `<br>` 保持，块间源码换行的幻影空行消除。
 *
 * **只限 agent 消息渲染路径**（AgentMessageItem 终态 + 流式快照两调用点）——
 * renderMarkdown 原入口（拆书报告/派发卡）保持 breaks:false，markdownToHtml（编辑器）
 * 保持独立全局 marked 实例零变化。
 */
// Strict DOMPurify URI allowlist for agent messages: only `https://` and in-app `closure-ref://`
// survive DOMPurify (never `file:`, `javascript:`, `data:`, `http:`, etc.). Every `<a>` then goes
// through `parseSafeAgentMarkdownHref` post-sanitization so malformed/disallowed links lose `href`.
const AGENT_MESSAGE_ALLOWED_URI_RE = /^(?:https:\/\/|closure-ref:\/\/)/i;
const DEAD_ANCHOR_ATTRS = [
  'href',
  'target',
  'rel',
  'download',
  'ping',
  'referrerpolicy',
  'data-closure-ref-kind',
] as const;

export function renderAgentMessageMarkdown(content: string): string {
  const sanitized = sanitizeAgentDisplayContent(content);
  const normalized = normalizeCjkEmphasisForDisplay(sanitized);
  const html = agentMessageMarked.parse(normalized, { async: false }) as string;
  const fragment = DOMPurify.sanitize(html, {
    ALLOWED_URI_REGEXP: AGENT_MESSAGE_ALLOWED_URI_RE,
    RETURN_DOM_FRAGMENT: true,
  });
  if (!fragment) return '';
  for (const el of Array.from(fragment.querySelectorAll('[src]'))) {
    const src = el.getAttribute('src');
    if (src && /^closure-ref:/i.test(src.trim())) {
      el.removeAttribute('src');
    }
  }

  for (const anchor of Array.from(fragment.querySelectorAll('a'))) {
    const rawHref = anchor.getAttribute('href');
    const parsed = parseSafeAgentMarkdownHref(rawHref);
    for (const attr of DEAD_ANCHOR_ATTRS) {
      anchor.removeAttribute(attr);
    }
    if (!parsed) continue;
    anchor.setAttribute('href', parsed.href);
    if (parsed.type === 'closure-inquiry') {
      anchor.setAttribute('data-closure-ref-kind', 'inquiry');
    } else if (parsed.type === 'closure-doc') {
      anchor.setAttribute('data-closure-ref-kind', 'doc');
    }
  }

  const host = document.createElement('div');
  host.appendChild(fragment);
  return host.innerHTML;
}

export function htmlToMarkdown(html: string): string {
  if (!html) return '';
  return turndown
    .turndown(html)
    .replace(/^([*+-]) {2,}/gm, '$1 ')
    .replace(/^(\d+\.) {2,}/gm, '$1 ')
    .trim();
}

// ── Round-trip loss detection ──────────────────────────────────────────────
// The TipTap editor only registers StarterKit (no table/image/html nodes). A
// markdown→HTML→TipTap→markdown round-trip silently drops any construct the
// schema doesn't know, so an unsuspecting edit + autosave permanently deletes
// tables, images and HTML blocks. We detect those specific high-value
// constructs and, when they wouldn't survive, fall back to a raw source editor
// rather than corrupting the manuscript. We count constructs before/after
// (rather than full-string equality) because marked+turndown reformats even
// lossless content (list markers, emphasis tokens, blank lines).
//
// Front-matter is exempt (dogfood #109): the editor strips it before the body
// reaches TipTap and re-attaches the captured block byte-exact on every
// write-back (see frontmatter.ts), so it never round-trips through the rich
// editor at all — only the body is judged here.

const IMAGE_RE = /!\[[^\]]*\]\([^)]*\)/g;
// A GFM table delimiter row (`---|---`, `| :-- | --: |`). It must contain a
// pipe — a bare `---` line is a horizontal rule / setext underline, which
// writers use as scene breaks and which the round-trip preserves (as `* * *`).
const TABLE_DELIM_RE = /^(?=[^\n]*\|)[\s:|-]*-[\s:|-]*$/gm;
// Raw block/inline HTML tags StarterKit won't round-trip (turndown keeps <a>,
// <strong>, <em>, <code> etc. via its rules, so scope to structural/table/media
// tags that get dropped).
const RAW_HTML_RE =
  /<\/?(?:table|thead|tbody|tr|td|th|div|span|section|article|figure|figcaption|img|iframe|video|audio|details|summary|mark|sub|sup|kbd)\b[^>]*>/gi;

function countMatches(text: string, re: RegExp): number {
  return (text.match(re) ?? []).length;
}

/** Remove fenced blocks and inline code, where markdown syntax is literal text. */
function stripCodeSpans(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, '')
    .replace(/~~~[\s\S]*?~~~/g, '')
    .replace(/`[^`\n]*`/g, '');
}

/**
 * True when opening `md` in the TipTap editor would lose content on the next
 * save. Callers should fall back to a raw source editor when this returns true.
 */
export function isMarkdownRoundTripLossy(md: string): boolean {
  if (!md) return false;
  // Front-matter is machine metadata the editor never round-trips (stripped on
  // load, re-attached byte-exact on save — see frontmatter.ts), so it no longer
  // forces source mode by itself. Judge the body only; any construct still
  // present in the body keeps triggering the fallback.
  const body = stripFrontmatter(md);
  // Images: the proxy round-trip below preserves them (turndown ships an <img>
  // rule), but the real editor schema has no image node and drops them — so
  // presence outside code spans is already lossy.
  if (countMatches(stripCodeSpans(body), IMAGE_RE) > 0) return true;

  const roundTripped = htmlToMarkdown(markdownToHtml(body));

  // Any structural HTML in the source that the round-trip strips out.
  if (countMatches(body, RAW_HTML_RE) > countMatches(roundTripped, RAW_HTML_RE)) return true;
  // GFM tables dropped (no table node) — compare delimiter-row counts.
  if (countMatches(body, TABLE_DELIM_RE) > countMatches(roundTripped, TABLE_DELIM_RE)) return true;

  return false;
}
