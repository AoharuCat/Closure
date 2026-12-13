import { maskReasoningBlocks, type MaskReasoningOptions } from './dirtyMarkupMasker';

export type JsonRootKind = 'object' | 'array' | 'any';

export interface ExtractJsonOptions {
  readonly root?: JsonRootKind;
  readonly stripTrailingCommas?: boolean;
  readonly allowSafeRepair?: boolean;
  readonly customRepair?: (candidate: string) => string | null;
  readonly accept?: (parsed: unknown) => boolean;
  readonly maskOptions?: MaskReasoningOptions;
}

type MaskedPair = { readonly masked: string; readonly original: string };
type ParsedHit = { readonly text: string; readonly value: unknown };

const FENCE_RE = /```([A-Za-z0-9_+-]*)[ \t]*(?:[^\r\n`{\[]*\r?\n)?([\s\S]*?)```/g;
const MAX_SCAN_ATTEMPTS = 64;

function nextNonWs(text: string, from: number): number {
  let i = from;
  while (i < text.length && /\s/.test(text[i]!)) i += 1;
  return i;
}
function findNextOpen(text: string, from: number, allowObj: boolean, allowArr: boolean): number {
  const o = allowObj ? text.indexOf('{', from) : -1;
  const a = allowArr ? text.indexOf('[', from) : -1;
  return o !== -1 && a !== -1 ? Math.min(o, a) : o !== -1 ? o : a;
}
function tryParseMatched(raw: string, opts: ExtractJsonOptions): ParsedHit | null {
  try {
    const val: unknown = JSON.parse(raw);
    const root = opts.root ?? 'any';
    const isObj = val !== null && typeof val === 'object';
    const ok =
      root === 'array'
        ? Array.isArray(val)
        : root === 'object'
          ? isObj && !Array.isArray(val)
          : isObj;
    return ok && (!opts.accept || opts.accept(val)) ? { text: raw, value: val } : null;
  } catch {
    return null;
  }
}

/** String- and escape-aware balanced JSON container end index (exclusive), or `-1`. */
export function findBalancedJsonEnd(text: string, startIndex: number): number {
  const open = text[startIndex];
  if (open !== '{' && open !== '[') return -1;
  const stack: string[] = [];
  for (let i = startIndex, inStr = false, esc = false; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') {
      if (stack.pop() !== (ch === '}' ? '{' : '[')) return -1;
      if (stack.length === 0) return i + 1;
    }
  }
  return -1;
}

/** Return the first syntactically balanced JSON container matching `root`, or `null`. */
export function extractFirstBalancedJson(text: string, root: JsonRootKind = 'any'): string | null {
  const start = findNextOpen(text, 0, root !== 'array', root !== 'object');
  if (start < 0) return null;
  const end = findBalancedJsonEnd(text, start);
  return end > start ? text.slice(start, end) : null;
}

/** Remove trailing commas before `}` or `]` outside JSON string literals. */
export function stripTrailingCommasOutsideStrings(text: string): string {
  let out = '';
  for (let i = 0, inStr = false, esc = false; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === ',') {
      const next = text[nextNonWs(text, i + 1)];
      if (next === '}' || next === ']') continue;
    }
    out += ch;
  }
  return out;
}

/** Insert missing commas between adjacent string literals inside JSON arrays. */
export function insertMissingArrayStringCommas(text: string): string | null {
  const stack: string[] = [];
  let changed = false;
  let out = '';
  for (let i = 0, inStr = false, esc = false; i < text.length; i += 1) {
    const ch = text[i]!;
    out += ch;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') {
        inStr = false;
        if (stack[stack.length - 1] === '[' && text[nextNonWs(text, i + 1)] === '"') {
          out += ',';
          changed = true;
        }
      }
    } else if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') stack.pop();
  }
  return changed ? out : null;
}

/** Escape quotes unmistakably inside JSON strings when next non-ws token cannot follow a delimiter. */
export function escapeObviouslyInternalJsonQuotes(text: string): string | null {
  let out = '';
  let changed = false;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (esc || ch === '\\' || ch !== '"' || !inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = inStr;
      else if (ch === '"') inStr = true;
      continue;
    }
    const la = text[nextNonWs(text, i + 1)] ?? '';
    if (la === '"') return null;
    if (la && !':,}]'.includes(la)) {
      out += '\\"';
      changed = true;
    } else {
      out += ch;
      inStr = false;
    }
  }
  if (!changed || inStr || esc) return null;
  try {
    JSON.parse(out);
    return out;
  } catch {
    return null;
  }
}
function sliceTrimmedPair(masked: string, original: string): MaskedPair {
  const s = nextNonWs(masked, 0);
  let e = masked.length;
  while (e > s && /\s/.test(masked[e - 1]!)) e -= 1;
  return { masked: masked.slice(s, e), original: original.slice(s, e) };
}
function collectOrderedFencedBlocks(pair: MaskedPair): MaskedPair[] {
  const jsonFences: MaskedPair[] = [];
  const otherFences: MaskedPair[] = [];
  FENCE_RE.lastIndex = 0;
  for (let m = FENCE_RE.exec(pair.masked); m !== null; m = FENCE_RE.exec(pair.masked)) {
    const lang = (m[1] ?? '').trim().toLowerCase();
    const body = m[2] ?? '';
    const end = m.index + m[0].length - 3;
    const block = sliceTrimmedPair(body, pair.original.slice(end - body.length, end));
    if (block.masked) (lang === 'json' || lang === 'jsonc' ? jsonFences : otherFences).push(block);
  }
  return [...jsonFences, ...otherFences];
}
const canRepairOpts = (o: ExtractJsonOptions) =>
  o.stripTrailingCommas !== false || o.allowSafeRepair !== false || o.customRepair !== undefined;
function tryRepairSlice(slice: string, opts: ExtractJsonOptions): ParsedHit | null {
  const nt = opts.stripTrailingCommas !== false ? stripTrailingCommasOutsideStrings(slice) : slice;
  if (nt !== slice) {
    const h = tryParseMatched(nt, opts);
    if (h) return h;
  }
  const safe = opts.allowSafeRepair !== false;
  for (const b of nt !== slice ? [nt, slice] : [slice]) {
    const c = safe ? insertMissingArrayStringCommas(b) : null;
    for (const cand of [
      c,
      safe ? escapeObviouslyInternalJsonQuotes(b) : null,
      c ? escapeObviouslyInternalJsonQuotes(c) : null,
      opts.customRepair?.(b),
    ]) {
      const h = cand ? tryParseMatched(cand, opts) : null;
      if (h) return h;
    }
  }
  return null;
}

function findInPair(pair: MaskedPair, opts: ExtractJsonOptions, repair: boolean): ParsedHit | null {
  const trimmed = sliceTrimmedPair(pair.masked, pair.original);
  if (!trimmed.masked) return null;
  const parse = repair ? tryRepairSlice : tryParseMatched;
  const trySpan = (s: number, e: number): ParsedHit | null => {
    const raw = trimmed.original.slice(s, e);
    const masked = trimmed.masked.slice(s, e);
    return parse(raw, opts) ?? (masked === raw ? null : parse(masked, opts));
  };
  const whole = trySpan(0, trimmed.masked.length);
  if (whole) return whole;
  const allowObj = (opts.root ?? 'any') !== 'array';
  const allowArr = (opts.root ?? 'any') !== 'object';
  const repairable = !repair && canRepairOpts(opts);
  let emptyFallback: ParsedHit | null = null;
  for (let from = 0, tries = 0; from < trimmed.masked.length && tries < MAX_SCAN_ATTEMPTS; ) {
    const start = findNextOpen(trimmed.masked, from, allowObj, allowArr);
    if (start === -1) break;
    tries += 1;
    const endIdx = findBalancedJsonEnd(trimmed.masked, start);
    const hit = endIdx > start ? trySpan(start, endIdx) : null;
    if (hit) {
      // DashScope "{}{...}" double-object prefix guard: prefer non-empty following container.
      const after = hit.text === '{}' ? trimmed.masked.slice(endIdx).trimStart() : '';
      if (after.startsWith('{') || after.startsWith('[')) {
        emptyFallback ??= hit;
        from = endIdx;
        continue;
      }
      return hit;
    }
    // Skip nested children when the outer balanced container itself succeeds under repair.
    if (
      repairable &&
      endIdx > start &&
      tryRepairSlice(trimmed.original.slice(start, endIdx), opts)
    ) {
      from = endIdx;
      continue;
    }
    from = start + 1;
  }
  if (repair) {
    for (const [o, c] of [allowObj && '{}', allowArr && '[]'].filter(Boolean) as string[]) {
      const f = trimmed.masked.indexOf(o!);
      const l = trimmed.masked.lastIndexOf(c!);
      if (f === -1 || l <= f) continue;
      const lastOpen = o === '{' ? trimmed.masked.lastIndexOf('{') : -1;
      const hit = trySpan(f, l + 1) ?? (lastOpen > f ? trySpan(lastOpen, l + 1) : null);
      if (hit) return hit;
    }
  }
  return emptyFallback;
}

function extractJsonInternal(raw: string, opts: ExtractJsonOptions = {}): ParsedHit | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const masked = maskReasoningBlocks(raw, opts.maskOptions);
  const fullPair = sliceTrimmedPair(masked.masked, masked.original);
  if (!fullPair.masked) return null;
  const fences = collectOrderedFencedBlocks(fullPair);
  const canRepair = canRepairOpts(opts);
  for (const repair of canRepair ? [false, true] : [false]) {
    for (const fenced of fences) {
      const hit = findInPair(fenced, opts, repair);
      if (hit) return hit;
    }
  }
  return findInPair(fullPair, opts, false) ?? (canRepair ? findInPair(fullPair, opts, true) : null);
}

/** Extract a validated JSON substring from raw LLM output (masks reasoning blocks, prioritizes fences). */
export const extractJsonCandidate = (raw: string, opts?: ExtractJsonOptions): string | null =>
  extractJsonInternal(raw, opts)?.text ?? null;

/** Parse a JSON value from raw LLM output with reasoning masking, fence preference, and safe repair. */
export const parseJsonLoose = <T = unknown>(
  raw: string,
  opts?: ExtractJsonOptions,
): T | undefined => extractJsonInternal(raw, opts)?.value as T | undefined;
