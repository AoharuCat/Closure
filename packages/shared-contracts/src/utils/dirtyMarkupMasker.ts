export const DEFAULT_REASONING_MASK_TAGS = [
  'think',
  'thinking',
  'thought',
  'reasoning',
  'analysis',
  'cot',
  'scratchpad',
] as const;
export type DirtyMarkupSpanKind =
  | 'reasoning_tag'
  | 'orphan_reasoning_prefix'
  | 'unclosed_reasoning_tail'
  | 'json_string_literal'
  | 'yaml_block_scalar';
export interface MaskedSpan {
  readonly kind: DirtyMarkupSpanKind;
  readonly tag?: string;
  readonly start: number;
  readonly end: number;
  readonly unclosedFallback?: boolean;
}
export interface MaskReasoningOptions {
  readonly tags?: readonly string[];
  readonly extraTags?: readonly string[];
  readonly protectJsonStrings?: boolean;
  readonly protectYamlBlockScalars?: boolean;
}
export interface DirtyMarkupMaskOptions extends MaskReasoningOptions {
  readonly maskJsonStringBodies?: boolean;
  readonly maskYamlBlockBodies?: boolean;
}
export interface MaskedMarkupResult {
  readonly original: string;
  readonly masked: string;
  readonly strippedText: string;
  readonly hadReasoning: boolean;
  readonly maskedSpans: readonly MaskedSpan[];
}
interface ParsedTag {
  readonly kind: 'open' | 'close' | 'self';
  readonly tag: string;
  readonly start: number;
  readonly end: number;
}
const VALID_TAG_RE = /^[a-z][a-z0-9_-]*$/;
const TAG_CHAR_RE = /[A-Za-z0-9_-]/;
const YAML_BLOCK_HEADER_RE = /^\s*[^#\s][^:\n]*:\s*[|>][+-]?\d*(?:\s+#.*)?$/;
const isWs = (ch: string | undefined) => ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
const noopResult = (s: string): MaskedMarkupResult => ({
  original: s,
  masked: s,
  strippedText: s,
  hadReasoning: false,
  maskedSpans: [],
});

function resolveTagSet(options?: MaskReasoningOptions): ReadonlySet<string> {
  const set = new Set<string>();
  for (const list of [options?.tags ?? DEFAULT_REASONING_MASK_TAGS, options?.extraTags]) {
    for (const raw of list ?? []) {
      const t = raw.trim().toLowerCase();
      if (VALID_TAG_RE.test(t)) set.add(t);
    }
  }
  return set;
}

function tryParseTag(raw: string, start: number, tagSet: ReadonlySet<string>): ParsedTag | null {
  const len = raw.length;
  if (raw[start] !== '<' || start + 2 >= len) return null;
  let pos = start + 1;
  const isClose = raw[pos] === '/';
  if (isClose) pos += 1;
  const nameStart = pos;
  while (pos < len && TAG_CHAR_RE.test(raw[pos]!)) pos += 1;
  const tag = pos > nameStart ? raw.slice(nameStart, pos).toLowerCase() : '';
  if (!tag || !tagSet.has(tag)) return null;
  if (isClose) {
    while (pos < len && isWs(raw[pos])) pos += 1;
    return raw[pos] === '>' ? { kind: 'close', tag, start, end: pos + 1 } : null;
  }
  if (raw[pos] === '>') return { kind: 'open', tag, start, end: pos + 1 };
  if (raw[pos] === '/' && raw[pos + 1] === '>') return { kind: 'self', tag, start, end: pos + 2 };
  if (!isWs(raw[pos])) return null;
  for (let quote: string | null = null, limit = Math.min(len, pos + 512); pos < limit; pos += 1) {
    const ch = raw[pos]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '<') return null;
    else if (ch === '>') {
      let prev = pos - 1;
      while (prev > nameStart && (raw[prev] === ' ' || raw[prev] === '\t')) prev -= 1;
      return { kind: raw[prev] === '/' ? 'self' : 'open', tag, start, end: pos + 1 };
    }
  }
  return null;
}

function hasValidClosedJsonContainer(text: string, from: number, to: number): boolean {
  for (let search = from, attempts = 0; search < to && attempts < 16; attempts += 1) {
    const obj = text.indexOf('{', search);
    const arr = text.indexOf('[', search);
    const o = obj >= 0 && obj < to ? obj : -1;
    const a = arr >= 0 && arr < to ? arr : -1;
    const openIdx = o >= 0 && a >= 0 ? Math.min(o, a) : o >= 0 ? o : a;
    if (openIdx < 0) return false;
    const stack: string[] = [];
    let endIdx = -1;
    for (let i = openIdx, inStr = false, esc = false; i < to; i += 1) {
      const ch = text[i]!;
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        else if (ch === '\n' || ch === '\r') break;
      } else if (ch === '"') inStr = true;
      else if (ch === '{' || ch === '[') stack.push(ch);
      else if (ch === '}' || ch === ']') {
        if (stack.pop() !== (ch === '}' ? '{' : '[')) break;
        if (!stack.length) {
          endIdx = i + 1;
          break;
        }
      }
    }
    if (endIdx > openIdx) {
      try {
        const parsed: unknown = JSON.parse(text.slice(openIdx, endIdx));
        if (parsed !== null && typeof parsed === 'object') return true;
      } catch {}
    }
    search = openIdx + 1;
  }
  return false;
}

function readLineBounds(raw: string, start: number) {
  const nl = raw.indexOf('\n', start);
  const next = nl < 0 ? raw.length : nl + 1;
  const endPos = nl < 0 ? raw.length : nl;
  const end = endPos > start && raw[endPos - 1] === '\r' ? endPos - 1 : endPos;
  let i = start;
  while (i < end && (raw[i] === ' ' || raw[i] === '\t')) i += 1;
  return { end, next, indent: i - start };
}

function applySpans(raw: string, spans: readonly MaskedSpan[], spaceMask: boolean): string {
  let out = '';
  let cursor = 0;
  for (const sp of spans) {
    if (sp.start > cursor) out += raw.slice(cursor, sp.start);
    if (spaceMask) out += raw.slice(sp.start, sp.end).replace(/[^\r\n]/g, ' ');
    cursor = sp.end;
  }
  return cursor < raw.length ? out + raw.slice(cursor) : out;
}
function hasNonWsBefore(raw: string, limit: number, spans: readonly MaskedSpan[]): boolean {
  let cursor = 0;
  for (const sp of spans) {
    if (sp.start >= limit) break;
    if (sp.start > cursor && raw.slice(cursor, Math.min(sp.start, limit)).trim()) return true;
    if (sp.end > cursor) cursor = sp.end;
  }
  return cursor < limit && raw.slice(cursor, limit).trim().length > 0;
}
function scanYamlBlock(raw: string, lineStart: number) {
  const hdr = readLineBounds(raw, lineStart);
  if (!YAML_BLOCK_HEADER_RE.test(raw.slice(lineStart, hdr.end))) return null;
  let cursor = hdr.next;
  let bodyStart = -1;
  let bodyEnd = -1;
  while (cursor < raw.length) {
    const sub = readLineBounds(raw, cursor);
    const isBlank = cursor + sub.indent >= sub.end;
    if (!isBlank && sub.indent <= hdr.indent) break;
    if (!isBlank) {
      if (bodyStart < 0) bodyStart = cursor;
      bodyEnd = sub.end;
    }
    cursor = sub.next;
  }
  return { nextCursor: cursor, bodyStart, bodyEnd };
}

/** 完整等长掩蔽扫描器：屏蔽嵌套思考区 + 可选屏蔽 JSON 字符串体/YAML 块标量体，单趟 O(N) 零回溯。 */
export function maskDirtyMarkup(raw: string, options?: DirtyMarkupMaskOptions): MaskedMarkupResult {
  const safe = typeof raw === 'string' ? raw : '';
  const maskJson = options?.maskJsonStringBodies === true;
  const maskYaml = options?.maskYamlBlockBodies === true;
  if (!safe || (!safe.includes('<') && !maskJson && !maskYaml)) return noopResult(safe);
  const tagSet = resolveTagSet(options);
  const protectJson = options?.protectJsonStrings !== false;
  const protectYaml = options?.protectYamlBlockScalars !== false;
  const spans: MaskedSpan[] = [];
  const addSpan = (kind: DirtyMarkupSpanKind, start: number, end: number, tag?: string) =>
    spans.push(tag ? { kind, tag, start, end } : { kind, start, end });
  const tagStack: Array<{ tag: string; openStart: number; openEnd: number }> = [];
  const jsonStack: Array<'{' | '['> = [];
  let inJsonString = false;
  let strBodyStart = -1;
  let escaped = false;
  let atLineStart = true;

  for (let i = 0, len = safe.length; i < len; ) {
    const ch = safe[i]!;
    if (tagStack.length > 0) {
      const parsed = ch === '<' ? tryParseTag(safe, i, tagSet) : null;
      if (parsed) {
        if (parsed.kind === 'open')
          tagStack.push({ tag: parsed.tag, openStart: parsed.start, openEnd: parsed.end });
        else if (parsed.kind === 'close') {
          for (let k = tagStack.length - 1; k >= 0; k -= 1) {
            if (tagStack[k]!.tag !== parsed.tag) continue;
            const outer = tagStack[0]!;
            tagStack.length = k;
            if (!tagStack.length) addSpan('reasoning_tag', outer.openStart, parsed.end, outer.tag);
            break;
          }
        }
        atLineStart = false;
        i = parsed.end;
        continue;
      }
      atLineStart = ch === '\n';
      i += 1;
      continue;
    }

    if (inJsonString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') {
        if (maskJson && i > strBodyStart) addSpan('json_string_literal', strBodyStart, i);
        inJsonString = false;
      } else if (ch === '\n' || ch === '\r') {
        inJsonString = false;
        atLineStart = ch === '\n';
      }
      i += 1;
      continue;
    }

    if (atLineStart && !jsonStack.length && (protectYaml || maskYaml)) {
      const yaml = scanYamlBlock(safe, i);
      if (yaml) {
        if (maskYaml && yaml.bodyStart >= 0 && yaml.bodyEnd > yaml.bodyStart)
          addSpan('yaml_block_scalar', yaml.bodyStart, yaml.bodyEnd);
        i = yaml.nextCursor;
        atLineStart = true;
        continue;
      }
    }

    if (ch === '<') {
      const parsed = tryParseTag(safe, i, tagSet);
      if (parsed) {
        if (parsed.kind === 'self') addSpan('reasoning_tag', parsed.start, parsed.end, parsed.tag);
        else if (parsed.kind === 'open')
          tagStack.push({ tag: parsed.tag, openStart: parsed.start, openEnd: parsed.end });
        else {
          const hasJson = hasValidClosedJsonContainer(safe, 0, parsed.start);
          if (!jsonStack.length || !hasJson) {
            const lead = safe.slice(0, parsed.start).trimStart();
            const isJ = lead.startsWith('{') || lead.startsWith('[') || lead.startsWith('```');
            if (!hasJson || (!isJ && hasValidClosedJsonContainer(safe, parsed.end, len))) {
              spans.length = 0;
              jsonStack.length = 0;
              addSpan('orphan_reasoning_prefix', 0, parsed.end, parsed.tag);
            } else if (!jsonStack.length)
              addSpan('reasoning_tag', parsed.start, parsed.end, parsed.tag);
          }
        }
        atLineStart = false;
        i = parsed.end;
        continue;
      }
    }

    if (ch === '{' || ch === '[') jsonStack.push(ch);
    else if (ch === '}' && jsonStack[jsonStack.length - 1] === '{') jsonStack.pop();
    else if (ch === ']' && jsonStack[jsonStack.length - 1] === '[') jsonStack.pop();
    else if (ch === '"' && jsonStack.length > 0 && (protectJson || maskJson)) {
      inJsonString = true;
      escaped = false;
      strBodyStart = i + 1;
    }
    atLineStart = ch === '\n';
    i += 1;
  }

  if (tagStack.length > 0) {
    const o = tagStack[0]!;
    const tail = hasNonWsBefore(safe, o.openStart, spans);
    spans.push({
      kind: 'unclosed_reasoning_tail',
      tag: o.tag,
      start: o.openStart,
      end: tail ? safe.length : o.openEnd,
      ...(tail ? {} : { unclosedFallback: true }),
    });
  }
  if (!spans.length) return noopResult(safe);
  const reasoning = spans.filter(
    (s) => s.kind !== 'json_string_literal' && s.kind !== 'yaml_block_scalar',
  );
  return {
    original: safe,
    masked: applySpans(safe, spans, true),
    strippedText: reasoning.length ? applySpans(safe, reasoning, false) : safe,
    hadReasoning: reasoning.length > 0,
    maskedSpans: spans,
  };
}

/** 屏蔽嵌套思考块（保护 JSON 字符串与 YAML 块标量内的合法标签文本），单趟 O(N) 零回溯。 */
export const maskReasoningBlocks = (raw: string, options?: MaskReasoningOptions) =>
  maskDirtyMarkup(raw, options);
