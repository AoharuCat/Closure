/**
 * Zero-dependency precision token estimator & UTF-8 lead-byte aligned safe text chunker.
 *
 * Boundary invariants:
 * - Zero `node:*` built-ins, zero `electron`, zero `zod`.
 * - Safe to import from `@closure/shared-contracts/utils/text`, renderer, shell, agent, and local-bff.
 */

export type TokenModelFamily =
  | 'deepseek'
  | 'qwen'
  | 'glm'
  | 'kimi'
  | 'gpt'
  | 'gemini'
  | 'claude'
  | 'unknown';

/**
 * Calibrated tokens-per-CJK-character ratios by LLM tokenizer family:
 * - DeepSeek / Qwen: 0.75
 * - GLM / Kimi:      0.80
 * - GPT / Gemini:    1.00
 * - Claude:          1.50
 * - Unknown default: 1.00
 */
export const MODEL_CJK_TOKENS_PER_CHAR: Readonly<Record<TokenModelFamily, number>> = Object.freeze({
  deepseek: 0.75,
  qwen: 0.75,
  glm: 0.8,
  kimi: 0.8,
  gpt: 1.0,
  gemini: 1.0,
  claude: 1.5,
  unknown: 1.0,
});

export const TOKEN_ESTIMATE_LRU_CAPACITY = 4096;
export const TOKEN_FINGERPRINT_SAMPLE_THRESHOLD = 65_536;

export interface AccurateTokenEstimateOptions {
  readonly model?: string;
  readonly family?: TokenModelFamily;
  readonly bypassCache?: boolean;
}

export interface TokenEstimateCacheStats {
  readonly size: number;
  readonly capacity: number;
  readonly hits: number;
  readonly misses: number;
}

export interface Utf8SafeChunkOptions {
  /** Max UTF-8 bytes per chunk. Default: 4096 (when neither maxTokens nor maxChars is set). */
  readonly maxBytes?: number;
  /** Optional model-calibrated max tokens per chunk. */
  readonly maxTokens?: number;
  /** Optional max UTF-16 code units per chunk. */
  readonly maxChars?: number;
  /** Optional model or family hint for `maxTokens` budgeting. */
  readonly model?: string;
  /** Optional overlap in characters between adjacent chunks (UTF-16 & UTF-8 safe). Default: 0. */
  readonly overlapChars?: number;
  /** Prefer paragraph/sentence/clause boundaries when splitting. Default: true. */
  readonly preferBoundary?: boolean;
}

export interface Utf8SafeChunk {
  readonly index: number;
  readonly text: string;
  readonly charStart: number;
  readonly charEnd: number;
  readonly byteLength: number;
  readonly estimatedTokens: number;
}

export interface Utf8SafeTruncateOptions {
  readonly maxBytes?: number;
  readonly maxTokens?: number;
  readonly maxChars?: number;
  readonly model?: string;
  readonly ellipsis?: string;
  readonly preferBoundary?: boolean;
}

const tokenEstimateLru = new Map<string, number>();
let cacheHits = 0;
let cacheMisses = 0;

/** Resolve a model ID or family name into a calibrated tokenizer family. */
export function resolveTokenModelFamily(modelOrFamily?: string): TokenModelFamily {
  if (!modelOrFamily) return 'unknown';
  const norm = modelOrFamily.trim().toLowerCase();
  if (!norm) return 'unknown';
  if (norm === 'deepseek' || norm.includes('deepseek') || norm.startsWith('ds-')) return 'deepseek';
  if (norm === 'qwen' || norm.includes('qwen') || norm.includes('qwq')) return 'qwen';
  if (norm === 'glm' || norm.includes('glm') || norm.includes('zhipu')) return 'glm';
  if (norm === 'kimi' || norm.includes('kimi') || norm.includes('moonshot')) return 'kimi';
  if (
    norm === 'claude' ||
    norm.includes('claude') ||
    norm.includes('anthropic') ||
    norm.includes('sonnet') ||
    norm.includes('opus') ||
    norm.includes('haiku')
  ) {
    return 'claude';
  }
  if (
    norm === 'gemini' ||
    norm.includes('gemini') ||
    norm.includes('gemma') ||
    norm.includes('neon') ||
    norm.includes('hydrogen')
  ) {
    return 'gemini';
  }
  if (
    norm === 'gpt' ||
    norm.includes('gpt') ||
    norm.includes('openai') ||
    /^o[134](?:[-_.]|$)/.test(norm)
  ) {
    return 'gpt';
  }
  return 'unknown';
}

/** Exact UTF-8 byte length of a JS string without `node:buffer` or allocations. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
        continue;
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Sound UTF-8 byte-length upper bound for token count across all calibrated families.
 * Guaranteed `>= estimateTokensAccurate(text, model)` for every non-empty string.
 */
export function estimateTokensUpperBound(text: string, modelOrFamily?: string): number {
  if (!text) return 0;
  const family = resolveTokenModelFamily(modelOrFamily);
  const cjkRatio = MODEL_CJK_TOKENS_PER_CHAR[family];
  // Max token density per UTF-8 byte:
  // - 1-byte ASCII <= 0.5 tok/byte (actual ~0.25)
  // - 2-byte script <= 0.5 tok/byte (actual ~0.25)
  // - 3-byte CJK = cjkRatio / 3 (<= 0.5 even for Claude 1.5)
  // - 4-byte emoji <= 0.5 tok/byte (actual ~0.375)
  const maxPerByte = Math.max(0.5, cjkRatio / 3);
  return Math.max(1, Math.ceil(utf8ByteLength(text) * maxPerByte));
}

/**
 * Fast-path budget check: uses O(1) length bound and UTF-8 byte upper bound
 * before falling back to full cached token estimation.
 */
export function fitsTokenBudgetFast(
  text: string,
  maxTokens: number,
  modelOrFamily?: string,
): boolean {
  if (maxTokens < 0) return false;
  if (!text) return true;
  // O(1) worst-case UTF-16 code unit upper bound (every unit is <= 1.5 tokens)
  if (text.length * 1.5 <= maxTokens) return true;
  if (estimateTokensUpperBound(text, modelOrFamily) <= maxTokens) return true;
  return estimateTokensAccurate(text, modelOrFamily) <= maxTokens;
}

/**
 * Double 32-bit FNV-1a fingerprint with O(1) sampling for strings > 64KB.
 */
export function doubleFnv1aFingerprint(text: string): string {
  const len = text.length;
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;

  const mix = (code: number, idx: number): void => {
    h1 ^= code & 0xff;
    h1 = Math.imul(h1, 0x01000193);
    h1 ^= (code >>> 8) & 0xff;
    h1 = Math.imul(h1, 0x01000193);

    h2 ^= (code ^ (idx & 0xffff)) & 0xff;
    h2 = Math.imul(h2, 0x01000193);
    h2 ^= ((code >>> 8) ^ ((idx >>> 8) & 0xff)) & 0xff;
    h2 = Math.imul(h2, 0x01000193);
  };

  if (len <= TOKEN_FINGERPRINT_SAMPLE_THRESHOLD) {
    for (let i = 0; i < len; i++) {
      mix(text.charCodeAt(i), i);
    }
  } else {
    // Sample head (8K) + middle (8K) + tail (8K) + 1024 evenly strided points + exact length
    const sliceLen = 8192;
    for (let i = 0; i < sliceLen; i++) {
      mix(text.charCodeAt(i), i);
    }
    const midStart = Math.floor((len - sliceLen) / 2);
    for (let i = 0; i < sliceLen; i++) {
      const idx = midStart + i;
      mix(text.charCodeAt(idx), idx);
    }
    const tailStart = len - sliceLen;
    for (let i = 0; i < sliceLen; i++) {
      const idx = tailStart + i;
      mix(text.charCodeAt(idx), idx);
    }
    const stride = Math.max(1, Math.floor(len / 1024));
    for (let i = 0; i < len; i += stride) {
      mix(text.charCodeAt(i), i);
    }
  }

  return `${len}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function isCjkIdeographOrKana(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified Ideographs
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Extension A
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0x3040 && cp <= 0x30ff) || // Hiragana & Katakana
    (cp >= 0xac00 && cp <= 0xd7af) || // Hangul Syllables
    (cp >= 0x20000 && cp <= 0x2fa1f) // CJK Extensions B-F
  );
}

function isCjkPunctuationOrFullwidth(cp: number): boolean {
  return (cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff00 && cp <= 0xffef);
}

function computeCalibratedTokens(text: string, family: TokenModelFamily): number {
  const cjkRatio = MODEL_CJK_TOKENS_PER_CHAR[family];
  const cjkPunctRatio = Math.max(0.5, Math.min(1.0, cjkRatio * 0.75));
  let total = 0;
  const len = text.length;

  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    let cp = code;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }

    if (cp < 0x80) {
      if (cp === 0x20 || cp === 0x0a || cp === 0x0d || cp === 0x09) {
        total += 0.2;
      } else {
        total += 0.25;
      }
    } else if (isCjkIdeographOrKana(cp)) {
      total += cjkRatio;
    } else if (isCjkPunctuationOrFullwidth(cp)) {
      total += cjkPunctRatio;
    } else if (cp > 0xffff) {
      // Astral symbols / emoji (4 UTF-8 bytes)
      total += 1.5;
    } else {
      // Other non-ASCII BMP scripts (Cyrillic, accented Latin, Greek, etc.)
      total += 0.5;
    }
  }

  return Math.max(1, Math.ceil(total));
}

/**
 * Precision model-family calibrated token estimator backed by a 4,096-entry
 * double FNV-1a bounded LRU cache (with > 64KB sampled fingerprinting).
 */
export function estimateTokensAccurate(
  text: string,
  modelOrOptions?: string | AccurateTokenEstimateOptions,
): number {
  if (!text) return 0;
  const opts: AccurateTokenEstimateOptions =
    typeof modelOrOptions === 'string' ? { model: modelOrOptions } : (modelOrOptions ?? {});
  const family = opts.family ?? resolveTokenModelFamily(opts.model);

  if (opts.bypassCache) {
    return computeCalibratedTokens(text, family);
  }

  const key = `${family}:${doubleFnv1aFingerprint(text)}`;
  const cached = tokenEstimateLru.get(key);
  if (cached !== undefined) {
    // O(1) LRU promotion
    tokenEstimateLru.delete(key);
    tokenEstimateLru.set(key, cached);
    cacheHits += 1;
    return cached;
  }

  cacheMisses += 1;
  const computed = computeCalibratedTokens(text, family);
  if (tokenEstimateLru.size >= TOKEN_ESTIMATE_LRU_CAPACITY) {
    const oldestKey = tokenEstimateLru.keys().next().value;
    if (oldestKey !== undefined) {
      tokenEstimateLru.delete(oldestKey);
    }
  }
  tokenEstimateLru.set(key, computed);
  return computed;
}

export function clearTokenEstimateCache(): void {
  tokenEstimateLru.clear();
  cacheHits = 0;
  cacheMisses = 0;
}

export function getTokenEstimateCacheStats(): TokenEstimateCacheStats {
  return {
    size: tokenEstimateLru.size,
    capacity: TOKEN_ESTIMATE_LRU_CAPACITY,
    hits: cacheHits,
    misses: cacheMisses,
  };
}

/**
 * Align a byte offset within a UTF-8 `Uint8Array` backward to a UTF-8 lead byte
 * so slicing `[0, aligned)` never splits a multi-byte character or emoji.
 */
export function alignUtf8ByteBoundary(bytes: Uint8Array, byteOffset: number): number {
  if (byteOffset <= 0) return 0;
  if (byteOffset >= bytes.length) return bytes.length;
  let pos = Math.floor(byteOffset);
  // UTF-8 continuation bytes always match 0b10xxxxxx (0x80..0xBF)
  let steps = 0;
  while (pos > 0 && steps < 4 && (bytes[pos]! & 0xc0) === 0x80) {
    pos -= 1;
    steps += 1;
  }
  return pos;
}

/**
 * Align a UTF-16 string index so it never splits a high/low surrogate pair (Emoji / CJK Ext-B).
 */
export function alignUtf16SafeBoundary(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  const pos = Math.floor(index);
  const prev = text.charCodeAt(pos - 1);
  const curr = text.charCodeAt(pos);
  if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
    return pos - 1;
  }
  return pos;
}

/** Return the UTF-8 byte length of the code point starting at `text[index]` and its UTF-16 step (1 or 2). */
function utf8CharMetricsAt(text: string, index: number): { bytes: number; step: number } {
  const code = text.charCodeAt(index);
  if (code < 0x80) return { bytes: 1, step: 1 };
  if (code < 0x800) return { bytes: 2, step: 1 };
  if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
    const next = text.charCodeAt(index + 1);
    if (next >= 0xdc00 && next <= 0xdfff) {
      return { bytes: 4, step: 2 };
    }
  }
  return { bytes: 3, step: 1 };
}

/**
 * Find the largest UTF-16 end index `<= maxEnd` starting from `start` whose UTF-8 byte length
 * does not exceed `maxBytes` (always advancing at least 1 complete code point when `start < text.length`).
 */
function findMaxUtf8SafeEnd(
  text: string,
  start: number,
  maxEnd: number,
  maxBytes?: number,
): number {
  const limit = alignUtf16SafeBoundary(text, Math.min(text.length, maxEnd));
  if (maxBytes === undefined || maxBytes <= 0) return limit;

  let pos = start;
  let bytes = 0;
  while (pos < limit) {
    const { bytes: cpBytes, step } = utf8CharMetricsAt(text, pos);
    if (pos + step > limit) break;
    if (bytes + cpBytes > maxBytes) {
      // Guarantee progress: never return empty slice if a single code point exceeds tiny maxBytes
      if (pos === start) {
        return pos + step;
      }
      break;
    }
    bytes += cpBytes;
    pos += step;
  }
  return pos;
}

function findPreferredBoundary(text: string, start: number, hardEnd: number): number {
  if (hardEnd >= text.length) return text.length;
  const span = hardEnd - start;
  if (span < 16) return hardEnd;
  const minAccepted = start + Math.floor(span * 0.5);

  // Tier 1: Paragraph break `\n\n`
  const paraIdx = text.lastIndexOf('\n\n', hardEnd - 2);
  if (paraIdx >= minAccepted) {
    return alignUtf16SafeBoundary(text, paraIdx + 2);
  }
  // Tier 2: Line break `\n`
  const lineIdx = text.lastIndexOf('\n', hardEnd - 1);
  if (lineIdx >= minAccepted) {
    return alignUtf16SafeBoundary(text, lineIdx + 1);
  }
  // Tier 3: Sentence-ending punctuation (CJK + Latin)
  for (let i = hardEnd - 1; i >= minAccepted; i--) {
    const ch = text[i]!;
    if (ch === '。' || ch === '！' || ch === '？' || ch === '.' || ch === '!' || ch === '?') {
      return alignUtf16SafeBoundary(text, i + 1);
    }
  }
  // Tier 4: Clause punctuation or whitespace
  for (let i = hardEnd - 1; i >= minAccepted; i--) {
    const ch = text[i]!;
    if (ch === '；' || ch === ';' || ch === '，' || ch === ',' || ch === ' ' || ch === '\t') {
      return alignUtf16SafeBoundary(text, i + 1);
    }
  }
  return alignUtf16SafeBoundary(text, hardEnd);
}

function shrinkEndToTokenBudget(
  text: string,
  start: number,
  candidateEnd: number,
  maxTokens: number,
  model?: string,
): number {
  if (candidateEnd <= start) return start;
  if (estimateTokensAccurate(text.slice(start, candidateEnd), model) <= maxTokens) {
    return candidateEnd;
  }
  // Binary search for the largest UTF-16-safe end index within token budget
  let lo = start;
  let hi = candidateEnd;
  while (lo + 1 < hi) {
    const mid = alignUtf16SafeBoundary(text, Math.floor((lo + hi) / 2));
    if (mid <= lo) break;
    if (estimateTokensAccurate(text.slice(start, mid), model) <= maxTokens) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  if (lo === start && start < candidateEnd) {
    // Advance at least 1 complete code point to guarantee forward progress
    const { step } = utf8CharMetricsAt(text, start);
    return Math.min(candidateEnd, start + step);
  }
  return alignUtf16SafeBoundary(text, lo);
}

/**
 * Truncate text safely within UTF-8 byte / token / char budgets without ever
 * splitting a Han character, Emoji, or UTF-16 surrogate pair.
 */
export function truncateTextUtf8Safe(text: string, options: Utf8SafeTruncateOptions): string {
  if (!text) return '';
  const ellipsis = options.ellipsis ?? '';
  const ellipsisBytes = ellipsis ? utf8ByteLength(ellipsis) : 0;
  const ellipsisTokens = ellipsis ? estimateTokensAccurate(ellipsis, options.model) : 0;

  const fitsAll = (candidate: string): boolean => {
    if (options.maxChars !== undefined && candidate.length > options.maxChars) return false;
    if (options.maxBytes !== undefined && utf8ByteLength(candidate) > options.maxBytes)
      return false;
    if (
      options.maxTokens !== undefined &&
      estimateTokensAccurate(candidate, options.model) > options.maxTokens
    ) {
      return false;
    }
    return true;
  };

  if (fitsAll(text)) return text;

  const targetMaxChars =
    options.maxChars !== undefined ? Math.max(0, options.maxChars - ellipsis.length) : text.length;
  const targetMaxBytes =
    options.maxBytes !== undefined ? Math.max(0, options.maxBytes - ellipsisBytes) : undefined;
  const targetMaxTokens =
    options.maxTokens !== undefined ? Math.max(0, options.maxTokens - ellipsisTokens) : undefined;

  if (
    (options.maxChars !== undefined && targetMaxChars === 0) ||
    (targetMaxBytes !== undefined && targetMaxBytes === 0) ||
    (targetMaxTokens !== undefined && targetMaxTokens === 0)
  ) {
    return fitsAll(ellipsis) ? ellipsis : '';
  }

  let end = findMaxUtf8SafeEnd(text, 0, targetMaxChars, targetMaxBytes);
  if (targetMaxTokens !== undefined) {
    end = shrinkEndToTokenBudget(text, 0, end, targetMaxTokens, options.model);
  }
  if (options.preferBoundary !== false && end < text.length) {
    const boundary = findPreferredBoundary(text, 0, end);
    if (boundary > 0) end = boundary;
  }
  end = alignUtf16SafeBoundary(text, end);

  const sliced = text.slice(0, end).trimEnd();
  if (!ellipsis) return sliced;
  const withEllipsis = `${sliced}${ellipsis}`;
  return fitsAll(withEllipsis) ? withEllipsis : sliced;
}

/**
 * Split text into UTF-8 lead-byte & UTF-16 surrogate-pair aligned chunks with
 * paragraph/sentence boundary preference and optional byte/token/char budgets.
 */
export function chunkTextUtf8Safe(
  text: string,
  options: Utf8SafeChunkOptions = {},
): Utf8SafeChunk[] {
  if (!text) return [];
  const hasExplicitLimit =
    options.maxBytes !== undefined ||
    options.maxTokens !== undefined ||
    options.maxChars !== undefined;
  const maxBytes = options.maxBytes ?? (hasExplicitLimit ? undefined : 4096);
  const maxChars = options.maxChars;
  const maxTokens = options.maxTokens;
  const overlapChars = Math.max(0, Math.floor(options.overlapChars ?? 0));
  const preferBoundary = options.preferBoundary !== false;

  const chunks: Utf8SafeChunk[] = [];
  let start = 0;
  let index = 0;
  const len = text.length;

  while (start < len) {
    const charCap = maxChars !== undefined ? Math.min(len, start + Math.max(1, maxChars)) : len;
    let hardEnd = findMaxUtf8SafeEnd(text, start, charCap, maxBytes);
    if (maxTokens !== undefined && maxTokens > 0) {
      hardEnd = shrinkEndToTokenBudget(text, start, hardEnd, maxTokens, options.model);
    }

    let end = hardEnd;
    if (preferBoundary && end < len) {
      const preferred = findPreferredBoundary(text, start, end);
      if (preferred > start) {
        end = preferred;
      }
    }
    end = alignUtf16SafeBoundary(text, end);
    if (end <= start) {
      const { step } = utf8CharMetricsAt(text, start);
      end = Math.min(len, start + step);
    }

    const slice = text.slice(start, end);
    chunks.push({
      index,
      text: slice,
      charStart: start,
      charEnd: end,
      byteLength: utf8ByteLength(slice),
      estimatedTokens: estimateTokensAccurate(slice, options.model),
    });
    index += 1;

    if (end >= len) break;
    if (overlapChars > 0) {
      const nextStart = alignUtf16SafeBoundary(text, Math.max(start + 1, end - overlapChars));
      start = nextStart > start ? nextStart : end;
    } else {
      start = end;
    }
  }

  return chunks;
}
