export const DEFAULT_WIDGET_TAGS: readonly string[] = [
  'think',
  'thinking',
  'thought',
  'cot',
  'think_nya',
  'report_nya',
  'os',
  'background',
  'scene_status',
  'mini_theater',
  'ta_choices',
  'ta_hub',
  'ta_plan',
  'ta_noise_pad',
  'wave_plan',
  'wave_mind',
  'wave_options',
  'wave_summary',
  'wave_review',
  'wave_comment',
  'wave_parallel',
  'details',
  'small',
  'options',
  'summary',
  'comment',
  '平行故事',
];

export interface WidgetStripOptions {
  /** Override the exact set of widget tag names (case-insensitive). */
  tags?: readonly string[];
  /** Additional tag names to include alongside `DEFAULT_WIDGET_TAGS`. */
  extraTags?: readonly string[];
  /** Keep leading/trailing whitespace untouched when false (default true). */
  trimEdges?: boolean;
}

export interface ExtractedWidget {
  tag: string;
  attributes: string;
  content: string;
  raw: string;
  startIndex: number;
  endIndex: number;
  unclosed: boolean;
  nestedTags: string[];
}

export interface WidgetStripResult {
  cleanProse: string;
  extractedWidgets: ExtractedWidget[];
  hadWidgets: boolean;
}

interface TagToken {
  kind: 'open' | 'close' | 'selfClosing';
  tag: string;
  attributes: string;
  start: number;
  end: number;
}

const TAG_TOKEN_REGEX = /<(\/?)([\p{L}_][\p{L}\p{N}_-]*)(\s[^<>]*?)?(\/?)>/gu;

function buildTagSet(options?: WidgetStripOptions): ReadonlySet<string> {
  const base = options?.tags ?? DEFAULT_WIDGET_TAGS;
  const set = new Set<string>();
  for (const t of base) {
    const normalized = t.trim().toLowerCase();
    if (normalized) set.add(normalized);
  }
  if (options?.extraTags) {
    for (const t of options.extraTags) {
      const normalized = t.trim().toLowerCase();
      if (normalized) set.add(normalized);
    }
  }
  return set;
}

function tokenizeWidgetTags(input: string, allowedTags: ReadonlySet<string>): TagToken[] {
  const tokens: TagToken[] = [];
  TAG_TOKEN_REGEX.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = TAG_TOKEN_REGEX.exec(input)) !== null) {
    const isCloseSlash = match[1] === '/';
    const rawTag = match[2] ?? '';
    const tag = rawTag.toLowerCase();
    if (!allowedTags.has(tag)) continue;

    const rawAttrs = (match[3] ?? '').trim();
    const isSelfCloseSlash = match[4] === '/';

    if (isCloseSlash && isSelfCloseSlash) {
      // Malformed `</tag/>`; treat as closing tag to avoid leaking markup.
      tokens.push({
        kind: 'close',
        tag,
        attributes: '',
        start: match.index,
        end: match.index + match[0].length,
      });
      continue;
    }

    tokens.push({
      kind: isCloseSlash ? 'close' : isSelfCloseSlash ? 'selfClosing' : 'open',
      tag,
      attributes: isCloseSlash ? '' : rawAttrs,
      start: match.index,
      end: match.index + match[0].length,
    });
  }

  return tokens;
}

interface OpenFrame {
  token: TagToken;
  nestedTags: Set<string>;
}

/**
 * Strip non-prose widget blocks (`<think>`, `<thinking>`, `<scene_status>`,
 * `<mini_theater>`, `<ta_choices>`, etc.) from Phase 2 direct-prose output.
 *
 * Fault-tolerance invariants:
 * - Supports arbitrarily nested widget blocks (both same-tag and cross-tag).
 * - Handles unclosed widget tags cleanly (e.g. stream truncation inside a
 *   trailing `<scene_status>` or `<think>` block) without swallowing prose
 *   before the widget.
 * - Handles stray orphan closing tags (e.g. `</think>` with no opener) by
 *   removing only the stray tag itself — never swallowing preceding prose.
 */
export function stripWidgets(input: string, options?: WidgetStripOptions): WidgetStripResult {
  if (!input || !input.includes('<')) {
    return { cleanProse: input, extractedWidgets: [], hadWidgets: false };
  }

  const allowedTags = buildTagSet(options);
  if (allowedTags.size === 0) {
    return { cleanProse: input, extractedWidgets: [], hadWidgets: false };
  }

  const tokens = tokenizeWidgetTags(input, allowedTags);
  if (tokens.length === 0) {
    return { cleanProse: input, extractedWidgets: [], hadWidgets: false };
  }

  const removeSpans: Array<{ start: number; end: number }> = [];
  const extracted: ExtractedWidget[] = [];
  const stack: OpenFrame[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;

    if (tok.kind === 'selfClosing') {
      if (stack.length === 0) {
        removeSpans.push({ start: tok.start, end: tok.end });
        extracted.push({
          tag: tok.tag,
          attributes: tok.attributes,
          content: '',
          raw: input.slice(tok.start, tok.end),
          startIndex: tok.start,
          endIndex: tok.end,
          unclosed: false,
          nestedTags: [],
        });
      } else {
        stack[0]!.nestedTags.add(tok.tag);
      }
      continue;
    }

    if (tok.kind === 'open') {
      if (stack.length > 0) {
        // If the outer open tag has no matching close tag anywhere later AND this
        // opener is a different top-level widget tag, check whether the outer tag
        // is actually unclosed so sibling widgets are extracted independently.
        const top = stack[stack.length - 1]!;
        if (top.token.tag !== tok.tag && !hasMatchingCloseAhead(tokens, i + 1, top.token.tag)) {
          // Close the unclosed outer tag right before this sibling widget.
          if (stack.length === 1) {
            const popped = stack.pop()!;
            const raw = input.slice(popped.token.start, tok.start);
            const content = input.slice(popped.token.end, tok.start).trim();
            removeSpans.push({ start: popped.token.start, end: tok.start });
            extracted.push({
              tag: popped.token.tag,
              attributes: popped.token.attributes,
              content,
              raw,
              startIndex: popped.token.start,
              endIndex: tok.start,
              unclosed: true,
              nestedTags: Array.from(popped.nestedTags),
            });
          } else {
            stack[0]!.nestedTags.add(tok.tag);
          }
        } else {
          stack[0]!.nestedTags.add(tok.tag);
        }
      }
      stack.push({ token: tok, nestedTags: new Set() });
      continue;
    }

    // tok.kind === 'close'
    let matchIdx = -1;
    for (let s = stack.length - 1; s >= 0; s--) {
      if (stack[s]!.token.tag === tok.tag) {
        matchIdx = s;
        break;
      }
    }

    if (matchIdx === -1) {
      // Orphan closing tag outside any open widget: strip only the tag markup,
      // preserving all surrounding prose verbatim.
      if (stack.length === 0) {
        removeSpans.push({ start: tok.start, end: tok.end });
      }
      continue;
    }

    // Pop down to the matched frame.
    const matched = stack[matchIdx]!;
    for (let s = stack.length - 1; s > matchIdx; s--) {
      matched.nestedTags.add(stack[s]!.token.tag);
    }
    stack.length = matchIdx;

    if (stack.length === 0) {
      const raw = input.slice(matched.token.start, tok.end);
      const content = input.slice(matched.token.end, tok.start).trim();
      removeSpans.push({ start: matched.token.start, end: tok.end });
      extracted.push({
        tag: matched.token.tag,
        attributes: matched.token.attributes,
        content,
        raw,
        startIndex: matched.token.start,
        endIndex: tok.end,
        unclosed: false,
        nestedTags: Array.from(matched.nestedTags),
      });
    }
  }

  // Handle any remaining unclosed outer block extending to EOF.
  if (stack.length > 0) {
    const outer = stack[0]!;
    for (let s = 1; s < stack.length; s++) {
      outer.nestedTags.add(stack[s]!.token.tag);
    }
    const raw = input.slice(outer.token.start);
    const content = input.slice(outer.token.end).trim();
    removeSpans.push({ start: outer.token.start, end: input.length });
    extracted.push({
      tag: outer.token.tag,
      attributes: outer.token.attributes,
      content,
      raw,
      startIndex: outer.token.start,
      endIndex: input.length,
      unclosed: true,
      nestedTags: Array.from(outer.nestedTags),
    });
  }

  if (removeSpans.length === 0) {
    return { cleanProse: input, extractedWidgets: [], hadWidgets: false };
  }

  // Stitch clean prose from complementary slices.
  removeSpans.sort((a, b) => a.start - b.start);
  const parts: string[] = [];
  let cursor = 0;
  for (const span of removeSpans) {
    if (span.start > cursor) {
      parts.push(input.slice(cursor, span.start));
    }
    cursor = Math.max(cursor, span.end);
  }
  if (cursor < input.length) {
    parts.push(input.slice(cursor));
  }

  let cleanProse = parts.join('');
  // Normalize excessive blank lines created solely by stripped blocks.
  cleanProse = cleanProse.replace(/\n{3,}/g, '\n\n');
  if (options?.trimEdges !== false) {
    cleanProse = cleanProse.trim();
  }

  return {
    cleanProse,
    extractedWidgets: extracted,
    hadWidgets: extracted.length > 0 || removeSpans.length > 0,
  };
}

function hasMatchingCloseAhead(tokens: readonly TagToken[], fromIdx: number, tag: string): boolean {
  for (let j = fromIdx; j < tokens.length; j++) {
    const t = tokens[j]!;
    if (t.kind === 'close' && t.tag === tag) {
      return true;
    }
  }
  return false;
}
