/**
 * Depth-aware reasoning-block stripper state machine (100% clean-room TS).
 *
 * Guarantees:
 * 1. At `depth === 0`, Markdown fenced code blocks (``` / ~~~) and inline code spans
 *    (`...` / ``...``) are tracked accurately so `<think>` / `</think>` examples inside
 *    code are NEVER stripped or corrupted.
 * 2. Supports nested reasoning tags (`<think>`, `<thinking>`, `<reasoning>`, `<thought>`),
 *    tracking depth cleanly until the matching outermost closing tag.
 * 3. Eliminates Headless Reasoning Leaks: when a model omits the opening `<think>` tag
 *    (e.g. prompt-template injected `<think>` on the server) and emits raw reasoning text
 *    followed by a stray `</think>` at `depth === 0` outside code, all leaked prefix text
 *    before and including that stray closing tag is discarded.
 */

export const DEFAULT_REASONING_TAG_NAMES = ['think', 'thinking', 'reasoning', 'thought'] as const;

export interface StripReasoningOptions {
  /** Custom lowercase tag names to strip (defaults to think/thinking/reasoning/thought). */
  readonly tagNames?: readonly string[];
  /** Trim leading whitespace left directly after a stripped leading reasoning block. Default: true. */
  readonly trimLeadingAfterStrip?: boolean;
  /** Strip headless reasoning leaks (leading prose before an unmatched closing tag). Default: true. */
  readonly stripHeadlessLeaks?: boolean;
}

export interface StripReasoningResult {
  /** Visible text with all reasoning blocks and headless leaks removed. */
  readonly text: string;
  /** Extracted reasoning segments (in appearance order). */
  readonly reasoning: string;
  /** True if at least one reasoning block or headless leak was stripped. */
  readonly stripped: boolean;
  /** True if a headless reasoning leak (`...</think>` with no opening tag) was eliminated. */
  readonly hadHeadlessLeak: boolean;
}

interface ParsedTag {
  readonly kind: 'open' | 'close';
  readonly name: string;
  readonly endIndex: number;
}

function tryParseReasoningTag(
  input: string,
  startIndex: number,
  tagSet: ReadonlySet<string>,
): ParsedTag | null {
  if (input.charCodeAt(startIndex) !== 60 /* '<' */) return null;
  let pos = startIndex + 1;
  while (pos < input.length && (input[pos] === ' ' || input[pos] === '\t')) pos += 1;

  let kind: 'open' | 'close' = 'open';
  if (pos < input.length && input[pos] === '/') {
    kind = 'close';
    pos += 1;
    while (pos < input.length && (input[pos] === ' ' || input[pos] === '\t')) pos += 1;
  }

  const nameStart = pos;
  while (pos < input.length && /[a-zA-Z0-9_-]/.test(input[pos]!)) {
    pos += 1;
  }
  if (pos === nameStart) return null;
  const name = input.slice(nameStart, pos).toLowerCase();
  if (!tagSet.has(name)) return null;

  // Reject tags immediately followed by identifier chars (already handled above) and scan to '>'.
  // Allow optional whitespace or simple attributes on open tags, only whitespace on close tags.
  if (kind === 'close') {
    while (pos < input.length && (input[pos] === ' ' || input[pos] === '\t')) pos += 1;
    if (pos >= input.length || input[pos] !== '>') return null;
    return { kind, name, endIndex: pos + 1 };
  }

  // Opening tag: must be followed by '>', whitespace, or '/' (self-closing ignored as empty block)
  if (pos >= input.length) return null;
  const nextChar = input[pos]!;
  if (
    nextChar !== '>' &&
    nextChar !== ' ' &&
    nextChar !== '\t' &&
    nextChar !== '\r' &&
    nextChar !== '\n'
  ) {
    return null;
  }

  let quote: '"' | "'" | null = null;
  while (pos < input.length) {
    const ch = input[pos]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      // Self-closing <think/> should not increment depth; treat as non-opening
      if (input[pos - 1] === '/') return null;
      return { kind: 'open', name, endIndex: pos + 1 };
    } else if (ch === '<') {
      // Malformed unclosed '<' before '>'
      return null;
    }
    pos += 1;
  }
  return null;
}

interface FenceMatch {
  readonly char: '`' | '~';
  readonly length: number;
  readonly lineEnd: number;
}

function matchFenceAtLineStart(input: string, lineStart: number): FenceMatch | null {
  let pos = lineStart;
  let spaces = 0;
  while (pos < input.length && input[pos] === ' ' && spaces < 3) {
    pos += 1;
    spaces += 1;
  }
  if (pos >= input.length) return null;
  const ch = input[pos];
  if (ch !== '`' && ch !== '~') return null;

  let count = 0;
  while (pos + count < input.length && input[pos + count] === ch) {
    count += 1;
  }
  if (count < 3) return null;

  let lineEnd = pos + count;
  while (lineEnd < input.length && input[lineEnd] !== '\n') {
    // Per CommonMark, backtick fence info strings cannot contain backticks.
    if (ch === '`' && input[lineEnd] === '`') return null;
    lineEnd += 1;
  }
  if (lineEnd < input.length && input[lineEnd] === '\n') {
    lineEnd += 1;
  }
  return { char: ch, length: count, lineEnd };
}

function matchClosingFenceAtLineStart(
  input: string,
  lineStart: number,
  fenceChar: '`' | '~',
  minLength: number,
): number | null {
  let pos = lineStart;
  let spaces = 0;
  while (pos < input.length && input[pos] === ' ' && spaces < 3) {
    pos += 1;
    spaces += 1;
  }
  let count = 0;
  while (pos + count < input.length && input[pos + count] === fenceChar) {
    count += 1;
  }
  if (count < minLength) return null;
  let end = pos + count;
  while (end < input.length && (input[end] === ' ' || input[end] === '\t' || input[end] === '\r')) {
    end += 1;
  }
  if (end < input.length && input[end] !== '\n') return null;
  if (end < input.length && input[end] === '\n') end += 1;
  return end;
}

/**
 * Strip reasoning blocks and headless reasoning leaks while strictly protecting
 * Markdown fenced code blocks and inline code spans at `depth === 0`.
 */
export function stripReasoningBlocksWithDetails(
  input: string,
  options: StripReasoningOptions = {},
): StripReasoningResult {
  if (!input) {
    return { text: '', reasoning: '', stripped: false, hadHeadlessLeak: false };
  }

  const tagSet = new Set(
    (options.tagNames ?? DEFAULT_REASONING_TAG_NAMES).map((t) => t.toLowerCase()),
  );
  const trimLeading = options.trimLeadingAfterStrip !== false;
  const stripHeadless = options.stripHeadlessLeaks !== false;

  let out = '';
  const reasoningParts: string[] = [];
  let currentReasoning = '';

  let depth = 0;
  let activeTagName: string | null = null;
  let hasClosedValidBlock = false;
  let stripped = false;
  let strippedAtLeadingEdge = false;
  let hadHeadlessLeak = false;

  // Code protection state (active strictly when depth === 0)
  let inFence: { char: '`' | '~'; length: number } | null = null;
  let inlineCodeTickLen = 0;
  let atLineStart = true;

  let i = 0;
  while (i < input.length) {
    // Inside reasoning block (depth > 0): match ONLY the active opening tag name for nesting/closing
    // so heterogeneous tags like `<think>...<thought>...</think>body` never swallow visible body text.
    if (depth > 0) {
      if (input[i] === '<') {
        const tag = tryParseReasoningTag(input, i, tagSet);
        if (tag && tag.name === activeTagName) {
          if (tag.kind === 'open') {
            depth += 1;
            currentReasoning += input.slice(i, tag.endIndex);
          } else {
            depth -= 1;
            if (depth === 0) {
              activeTagName = null;
              hasClosedValidBlock = true;
              if (currentReasoning.length > 0) {
                reasoningParts.push(currentReasoning);
                currentReasoning = '';
              }
              // Reset line-start heuristic based on what precedes output
              atLineStart = out.length === 0 || out.endsWith('\n');
            } else {
              currentReasoning += input.slice(i, tag.endIndex);
            }
          }
          i = tag.endIndex;
          continue;
        }
      }
      currentReasoning += input[i]!;
      i += 1;
      continue;
    }

    // depth === 0: Inside fenced code block — preserve verbatim until closing fence
    if (inFence !== null) {
      if (atLineStart) {
        const closeEnd = matchClosingFenceAtLineStart(input, i, inFence.char, inFence.length);
        if (closeEnd !== null) {
          out += input.slice(i, closeEnd);
          inFence = null;
          atLineStart = true;
          i = closeEnd;
          continue;
        }
      }
      const ch = input[i]!;
      out += ch;
      atLineStart = ch === '\n';
      i += 1;
      continue;
    }

    // depth === 0: Inside inline code span — preserve verbatim until matching backtick run
    if (inlineCodeTickLen > 0) {
      if (input[i] === '`') {
        let count = 0;
        while (i + count < input.length && input[i + count] === '`') count += 1;
        out += input.slice(i, i + count);
        if (count === inlineCodeTickLen) {
          inlineCodeTickLen = 0;
        }
        atLineStart = false;
        i += count;
        continue;
      }
      const ch = input[i]!;
      out += ch;
      atLineStart = ch === '\n';
      i += 1;
      continue;
    }

    // depth === 0, outside code: check for fenced code block start at line start
    if (atLineStart) {
      const fence = matchFenceAtLineStart(input, i);
      if (fence !== null) {
        out += input.slice(i, fence.lineEnd);
        inFence = { char: fence.char, length: fence.length };
        atLineStart = true;
        i = fence.lineEnd;
        continue;
      }
    }

    // depth === 0, outside code: check for inline code span start
    if (input[i] === '`') {
      let count = 0;
      while (i + count < input.length && input[i + count] === '`') count += 1;
      // Only enter inline code span if a matching closing backtick run exists later in the string
      // (prevents an unmatched stray backtick from disabling reasoning stripping for the rest of the text).
      const closingSearch = findMatchingBacktickRun(input, i + count, count);
      if (closingSearch !== -1) {
        inlineCodeTickLen = count;
      }
      out += input.slice(i, i + count);
      atLineStart = false;
      i += count;
      continue;
    }

    // depth === 0, outside code: check for reasoning open or stray close tag
    if (input[i] === '<') {
      const tag = tryParseReasoningTag(input, i, tagSet);
      if (tag) {
        if (tag.kind === 'open') {
          if (out.trim().length === 0) {
            strippedAtLeadingEdge = true;
          }
          activeTagName = tag.name;
          depth = 1;
          stripped = true;
          i = tag.endIndex;
          continue;
        }
        // Stray closing tag at depth === 0 outside code!
        if (stripHeadless && !hasClosedValidBlock) {
          // Headless reasoning leak: discard everything accumulated before this closing tag.
          if (out.length > 0) {
            reasoningParts.push(out);
          }
          out = '';
          stripped = true;
          strippedAtLeadingEdge = true;
          hadHeadlessLeak = true;
          hasClosedValidBlock = true;
          atLineStart = true;
          i = tag.endIndex;
          continue;
        }
        // Stray orphan closing tag after a prior block — strip the orphan tag itself.
        if (out.trim().length === 0) {
          strippedAtLeadingEdge = true;
        }
        stripped = true;
        i = tag.endIndex;
        continue;
      }
    }

    const ch = input[i]!;
    out += ch;
    atLineStart = ch === '\n';
    i += 1;
  }

  // Unclosed reasoning block at EOF: capture its text in reasoningParts without leaking into visible out.
  if (depth > 0 && currentReasoning.length > 0) {
    reasoningParts.push(currentReasoning);
  }

  const finalText =
    strippedAtLeadingEdge && trimLeading ? out.replace(/^[ \t]*\r?\n+/, '').trimStart() : out;
  return {
    text: finalText,
    reasoning: reasoningParts.join('\n').trim(),
    stripped,
    hadHeadlessLeak,
  };
}

function findMatchingBacktickRun(input: string, fromIndex: number, targetLen: number): number {
  let pos = fromIndex;
  while (pos < input.length) {
    if (input[pos] === '`') {
      let run = 0;
      while (pos + run < input.length && input[pos + run] === '`') run += 1;
      if (run === targetLen) return pos;
      pos += run;
    } else {
      pos += 1;
    }
  }
  return -1;
}

/**
 * Convenience wrapper returning only the visible cleaned text.
 */
export function stripReasoningBlocks(input: string, options?: StripReasoningOptions): string {
  return stripReasoningBlocksWithDetails(input, options).text;
}
