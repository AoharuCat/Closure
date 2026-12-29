import { createHash } from 'node:crypto';
import type { EffectiveRatingTrack } from '@closure/shared-contracts';
import type { ToolContext } from '../types';

/**
 * Phase 1 (W3A): Unified read range slicing (`head`/`tail`/`offsetChar`/`limitChar`),
 * SHA-256 duplicate-read short-circuiting, and compaction-epoch revocation.
 *
 * When context pruning (50%) or summarization (80%) runs, `bumpCompactionEpoch(sessionId)`
 * increments the session epoch and immediately revokes all earlier read receipts so the
 * model is never handed a "still in context" pointer for content that has been pruned.
 */

export const DEFAULT_DEDUP_MIN_CHARS = 320;
const MAX_TRACKED_SESSIONS = 64;
const MAX_RECEIPTS_PER_SESSION = 256;

const RANGE_AND_CACHE_CONTROL_KEYS = new Set<string>([
  'head',
  'tail',
  'headChars',
  'tailChars',
  'headLines',
  'tailLines',
  'offsetChar',
  'limitChar',
  'forceFullRead',
  'bypassCache',
  'dedupMinChars',
]);

const VALID_RATING_TRACKS = new Set<EffectiveRatingTrack>([
  'all_ages',
  'adult_only',
  'dual_track_public',
  'dual_track_adult',
]);

export interface RangeReadRequest {
  readonly head?: number;
  readonly tail?: number;
  readonly headChars?: number;
  readonly tailChars?: number;
  readonly headLines?: number;
  readonly tailLines?: number;
  readonly offsetChar?: number;
  readonly limitChar?: number;
}

export type RangeReadKind = 'full' | 'head' | 'tail' | 'head_tail' | 'offset_limit';

export interface RangeReadResult {
  readonly text: string;
  readonly ranged: boolean;
  readonly rangeKind: RangeReadKind;
  readonly totalChars: number;
  readonly totalLines: number;
  readonly returnedChars: number;
  readonly start: number;
  readonly end: number;
}

export interface ReadReceipt {
  readonly resourceKey: string;
  readonly rangeSignature: string;
  readonly contentSha256: string;
  readonly compactionEpoch: number;
  readonly charCount: number;
  readonly recordedAt: number;
}

export interface DuplicateReadEvaluation {
  readonly shortCircuited: boolean;
  readonly output: string;
  readonly contentSha256: string;
  readonly shortSha256: string;
  readonly compactionEpoch: number;
  readonly savedChars: number;
  readonly originalChars: number;
  readonly revokedPriorEpoch?: number;
}

interface SessionCacheBucket {
  compactionEpoch: number;
  receipts: Map<string, ReadReceipt>;
  lastAccessedAt: number;
}

const sessionBuckets = new Map<string, SessionCacheBucket>();

export function computeContentSha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function getOrCreateBucket(sessionId: string): SessionCacheBucket {
  const key = sessionId.trim() || '__global__';
  let bucket = sessionBuckets.get(key);
  if (bucket) {
    bucket.lastAccessedAt = Date.now();
    return bucket;
  }
  if (sessionBuckets.size >= MAX_TRACKED_SESSIONS) {
    let oldestKey: string | undefined;
    let oldestTs = Infinity;
    for (const [k, v] of sessionBuckets.entries()) {
      if (v.lastAccessedAt < oldestTs) {
        oldestTs = v.lastAccessedAt;
        oldestKey = k;
      }
    }
    if (oldestKey) sessionBuckets.delete(oldestKey);
  }
  bucket = {
    compactionEpoch: 0,
    receipts: new Map(),
    lastAccessedAt: Date.now(),
  };
  sessionBuckets.set(key, bucket);
  return bucket;
}

export function getCompactionEpoch(sessionId: string): number {
  const key = sessionId.trim() || '__global__';
  return sessionBuckets.get(key)?.compactionEpoch ?? 0;
}

/** Increment compaction epoch for `sessionId` and revoke earlier cached read receipts. */
export function bumpCompactionEpoch(sessionId: string): {
  readonly compactionEpoch: number;
  readonly revokedCount: number;
} {
  const bucket = getOrCreateBucket(sessionId);
  bucket.compactionEpoch += 1;
  const nextEpoch = bucket.compactionEpoch;
  let revokedCount = 0;
  for (const [key, receipt] of bucket.receipts.entries()) {
    if (receipt.compactionEpoch < nextEpoch) {
      bucket.receipts.delete(key);
      revokedCount += 1;
    }
  }
  return { compactionEpoch: nextEpoch, revokedCount };
}
export const invalidateSessionReadCacheOnCompaction = bumpCompactionEpoch;

export function invalidateSessionReadCache(sessionId: string): void {
  const key = sessionId.trim() || '__global__';
  sessionBuckets.delete(key);
}

export function __clearAllReadCachesForTest(): void {
  sessionBuckets.clear();
}

export function getActiveReadReceipts(sessionId: string): readonly ReadReceipt[] {
  const key = sessionId.trim() || '__global__';
  const bucket = sessionBuckets.get(key);
  if (!bucket) return [];
  return [...bucket.receipts.values()].filter((r) => r.compactionEpoch === bucket.compactionEpoch);
}

function positiveIntOrUndefined(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const n = Math.floor(value);
  return n > 0 ? n : undefined;
}

function nonNegativeIntOrUndefined(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const n = Math.floor(value);
  return n >= 0 ? n : undefined;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Adjust a slice start index forward by 1 if it lands on a trailing low surrogate. */
function alignSliceStart(text: string, rawStart: number): number {
  let start = Math.max(0, Math.min(text.length, rawStart));
  if (
    start > 0 &&
    start < text.length &&
    isLowSurrogate(text.charCodeAt(start)) &&
    isHighSurrogate(text.charCodeAt(start - 1))
  ) {
    start += 1;
  }
  return start;
}

/** Adjust a slice end index backward by 1 if it splits a leading high surrogate from its low surrogate. */
function alignSliceEnd(text: string, rawEnd: number, minStart = 0): number {
  let end = Math.max(minStart, Math.min(text.length, rawEnd));
  if (
    end > minStart &&
    end < text.length &&
    isHighSurrogate(text.charCodeAt(end - 1)) &&
    isLowSurrogate(text.charCodeAt(end))
  ) {
    end -= 1;
  }
  return end;
}

export function extractRangeReadRequest(
  primary: Partial<RangeReadRequest> | undefined,
  extra?: Record<string, unknown>,
): RangeReadRequest {
  const head = positiveIntOrUndefined(primary?.head ?? extra?.head);
  const tail = positiveIntOrUndefined(primary?.tail ?? extra?.tail);
  const headChars = positiveIntOrUndefined(primary?.headChars ?? extra?.headChars);
  const tailChars = positiveIntOrUndefined(primary?.tailChars ?? extra?.tailChars);
  const headLines = positiveIntOrUndefined(primary?.headLines ?? extra?.headLines);
  const tailLines = positiveIntOrUndefined(primary?.tailLines ?? extra?.tailLines);
  const offsetChar = nonNegativeIntOrUndefined(primary?.offsetChar ?? extra?.offsetChar);
  const limitChar = positiveIntOrUndefined(primary?.limitChar ?? extra?.limitChar);
  return {
    ...(head !== undefined ? { head } : {}),
    ...(tail !== undefined ? { tail } : {}),
    ...(headChars !== undefined ? { headChars } : {}),
    ...(tailChars !== undefined ? { tailChars } : {}),
    ...(headLines !== undefined ? { headLines } : {}),
    ...(tailLines !== undefined ? { tailLines } : {}),
    ...(offsetChar !== undefined ? { offsetChar } : {}),
    ...(limitChar !== undefined ? { limitChar } : {}),
  };
}

export function rangeRequestSignature(req: RangeReadRequest): string {
  const entries = Object.entries(req)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return entries.length === 0 ? 'full' : entries.map(([k, v]) => `${k}=${v}`).join('&');
}

/**
 * Apply bounded range slicing (`headLines`/`tailLines`, `head`/`headChars`/`tail`/`tailChars`,
 * or `offsetChar`/`limitChar`) deterministically without splitting UTF-16 surrogate pairs
 * and safely guarding NaN/negative bounds.
 */
export function applyRangeRead(text: string, req: RangeReadRequest): RangeReadResult {
  const totalChars = text.length;
  const lines = text.split('\n');
  const totalLines = lines.length;

  // 1. Line-based head/tail range read
  const hLines = positiveIntOrUndefined(req.headLines);
  const tLines = positiveIntOrUndefined(req.tailLines);
  if (hLines !== undefined || tLines !== undefined) {
    if (hLines !== undefined && tLines !== undefined) {
      if (hLines + tLines >= totalLines) {
        return {
          text,
          ranged: false,
          rangeKind: 'full',
          totalChars,
          totalLines,
          returnedChars: totalChars,
          start: 0,
          end: totalChars,
        };
      }
      const headPart = lines.slice(0, hLines).join('\n');
      const tailPart = lines.slice(totalLines - tLines).join('\n');
      const omitted = totalLines - hLines - tLines;
      const out = `${headPart}\n\n[范围读 headLines=${hLines} + tailLines=${tLines}：已省略中间 ${omitted} 行 / 共 ${totalLines} 行]\n\n${tailPart}`;
      return {
        text: out,
        ranged: true,
        rangeKind: 'head_tail',
        totalChars,
        totalLines,
        returnedChars: out.length,
        start: 0,
        end: totalChars,
      };
    }
    if (hLines !== undefined) {
      if (hLines >= totalLines) {
        return {
          text,
          ranged: false,
          rangeKind: 'full',
          totalChars,
          totalLines,
          returnedChars: totalChars,
          start: 0,
          end: totalChars,
        };
      }
      const headPart = lines.slice(0, hLines).join('\n');
      const out = `${headPart}\n\n[范围读 headLines=${hLines} / 共 ${totalLines} 行；传 tailLines 或 offsetChar 可读后续]`;
      return {
        text: out,
        ranged: true,
        rangeKind: 'head',
        totalChars,
        totalLines,
        returnedChars: out.length,
        start: 0,
        end: headPart.length,
      };
    }
    if (tLines !== undefined) {
      if (tLines >= totalLines) {
        return {
          text,
          ranged: false,
          rangeKind: 'full',
          totalChars,
          totalLines,
          returnedChars: totalChars,
          start: 0,
          end: totalChars,
        };
      }
      const tailPart = lines.slice(totalLines - tLines).join('\n');
      const out = `[范围读 tailLines=${tLines} / 共 ${totalLines} 行；已省略前 ${totalLines - tLines} 行]\n\n${tailPart}`;
      return {
        text: out,
        ranged: true,
        rangeKind: 'tail',
        totalChars,
        totalLines,
        returnedChars: out.length,
        start: totalChars - tailPart.length,
        end: totalChars,
      };
    }
  }

  // 2. Character-based head/tail range read (UTF-16 surrogate-pair safe)
  const hChars = positiveIntOrUndefined(req.headChars ?? req.head);
  const tChars = positiveIntOrUndefined(req.tailChars ?? req.tail);
  if (hChars !== undefined || tChars !== undefined) {
    if (hChars !== undefined && tChars !== undefined) {
      if (hChars + tChars >= totalChars) {
        return {
          text,
          ranged: false,
          rangeKind: 'full',
          totalChars,
          totalLines,
          returnedChars: totalChars,
          start: 0,
          end: totalChars,
        };
      }
      const headEnd = alignSliceEnd(text, hChars, 0);
      const tailStart = alignSliceStart(text, totalChars - tChars);
      if (headEnd >= tailStart) {
        return {
          text,
          ranged: false,
          rangeKind: 'full',
          totalChars,
          totalLines,
          returnedChars: totalChars,
          start: 0,
          end: totalChars,
        };
      }
      const headPart = text.slice(0, headEnd);
      const tailPart = text.slice(tailStart);
      const omitted = Math.max(0, tailStart - headEnd);
      const out = `${headPart}\n\n[范围读 head=${headEnd} + tail=${totalChars - tailStart}：已省略中间 ${omitted} 字符 / 共 ${totalChars} 字符]\n\n${tailPart}`;
      return {
        text: out,
        ranged: true,
        rangeKind: 'head_tail',
        totalChars,
        totalLines,
        returnedChars: out.length,
        start: 0,
        end: totalChars,
      };
    }
    if (hChars !== undefined) {
      if (hChars >= totalChars) {
        return {
          text,
          ranged: false,
          rangeKind: 'full',
          totalChars,
          totalLines,
          returnedChars: totalChars,
          start: 0,
          end: totalChars,
        };
      }
      const headEnd = alignSliceEnd(text, hChars, 0);
      const headPart = text.slice(0, headEnd);
      const out = `${headPart}\n\n[范围读 head=${headEnd} / 共 ${totalChars} 字符；传 offsetChar=${headEnd} 或 tail 可读后续]`;
      return {
        text: out,
        ranged: true,
        rangeKind: 'head',
        totalChars,
        totalLines,
        returnedChars: out.length,
        start: 0,
        end: headEnd,
      };
    }
    if (tChars !== undefined) {
      if (tChars >= totalChars) {
        return {
          text,
          ranged: false,
          rangeKind: 'full',
          totalChars,
          totalLines,
          returnedChars: totalChars,
          start: 0,
          end: totalChars,
        };
      }
      const start = alignSliceStart(text, totalChars - tChars);
      const tailPart = text.slice(start);
      const out = `[范围读 tail=${totalChars - start} / 共 ${totalChars} 字符；已省略前 ${start} 字符]\n\n${tailPart}`;
      return {
        text: out,
        ranged: true,
        rangeKind: 'tail',
        totalChars,
        totalLines,
        returnedChars: out.length,
        start,
        end: totalChars,
      };
    }
  }

  // 3. Offset/limit char slicing (strictly guarded against NaN/negative values & surrogate splits)
  const safeOffset = nonNegativeIntOrUndefined(req.offsetChar);
  const safeLimit = positiveIntOrUndefined(req.limitChar);
  if (safeOffset !== undefined || safeLimit !== undefined) {
    const start = alignSliceStart(text, Math.min(totalChars, safeOffset ?? 0));
    const rawEnd = safeLimit !== undefined ? Math.min(totalChars, start + safeLimit) : totalChars;
    const end = alignSliceEnd(text, rawEnd, start);
    const sliced = start > 0 || end < totalChars;
    if (!sliced) {
      return {
        text,
        ranged: false,
        rangeKind: 'full',
        totalChars,
        totalLines,
        returnedChars: totalChars,
        start: 0,
        end: totalChars,
      };
    }
    const slice = text.slice(start, end);
    const out = `${slice}\n\n[字符分段 ${start}..${end} / 共 ${totalChars} 字符；传 offsetChar=${end} 可续读]`;
    return {
      text: out,
      ranged: true,
      rangeKind: 'offset_limit',
      totalChars,
      totalLines,
      returnedChars: out.length,
      start,
      end,
    };
  }

  return {
    text,
    ranged: false,
    rangeKind: 'full',
    totalChars,
    totalLines,
    returnedChars: totalChars,
    start: 0,
    end: totalChars,
  };
}

function resolveCanonicalRatingTrackForScope(
  readContext: ToolContext['readContext'],
): EffectiveRatingTrack {
  if (!readContext || typeof readContext !== 'object') return 'all_ages';
  const rec = readContext as { effectiveRatingTrack?: unknown; allowAdult?: unknown };
  if (
    typeof rec.effectiveRatingTrack === 'string' &&
    VALID_RATING_TRACKS.has(rec.effectiveRatingTrack as EffectiveRatingTrack)
  ) {
    return rec.effectiveRatingTrack as EffectiveRatingTrack;
  }
  return rec.allowAdult === true ? 'adult_only' : 'all_ages';
}

export function buildReadScopeKey(readContext?: ToolContext['readContext']): string {
  if (!readContext) return 'rc:none|t:none|track:all_ages';
  const h = readContext.h ? JSON.stringify(readContext.h) : 'none';
  const t = readContext.t ? JSON.stringify(readContext.t) : 'none';
  const pov = readContext.pov ? JSON.stringify(readContext.pov) : 'none';
  const track = resolveCanonicalRatingTrackForScope(readContext);
  return `${h}|${t}|${pov}|${track}`;
}

function canonicalizeObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeObject);
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) sorted[k] = canonicalizeObject(v);
    }
    return sorted;
  }
  return value;
}

/**
 * Build a collision-free cache key preserving ALL distinguishing arguments (including those
 * inside `params.params`) while stripping only range-slicing and cache-bypass control flags.
 */
export function buildFacadeResourceKey(params: Record<string, unknown> | undefined): string {
  if (!params || typeof params !== 'object') return '{}';
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(params)) {
    if (RANGE_AND_CACHE_CONTROL_KEYS.has(k) || v === undefined) continue;
    if (k === 'params' && v && typeof v === 'object' && !Array.isArray(v)) {
      const inner: Record<string, unknown> = {};
      for (const [ik, iv] of Object.entries(v as Record<string, unknown>)) {
        if (RANGE_AND_CACHE_CONTROL_KEYS.has(ik) || iv === undefined) continue;
        inner[ik] = iv;
      }
      if (Object.keys(inner).length > 0) {
        cleaned.params = inner;
      }
      continue;
    }
    cleaned[k] = v;
  }
  return JSON.stringify(canonicalizeObject(cleaned));
}

export function evaluateDuplicateReadShortCircuit(input: {
  readonly sessionId: string;
  readonly resourceKey: string;
  readonly label: string;
  readonly content: string;
  readonly rangeSignature?: string;
  readonly readContext?: ToolContext['readContext'];
  readonly forceFullRead?: boolean;
  readonly minChars?: number;
}): DuplicateReadEvaluation {
  const bucket = getOrCreateBucket(input.sessionId);
  const epoch = bucket.compactionEpoch;
  const contentSha256 = computeContentSha256(input.content);
  const shortSha256 = contentSha256.slice(0, 12);
  const rangeSig = input.rangeSignature ?? 'full';
  const scopeKey = buildReadScopeKey(input.readContext);
  const cacheKey = `${input.resourceKey}::${rangeSig}::${scopeKey}`;
  const minChars = input.minChars ?? DEFAULT_DEDUP_MIN_CHARS;

  const existing = bucket.receipts.get(cacheKey);
  if (
    !input.forceFullRead &&
    input.content.length >= minChars &&
    existing &&
    existing.compactionEpoch === epoch &&
    existing.contentSha256 === contentSha256
  ) {
    const pointer =
      `[UNCHANGED_READ_POINTER] ${input.label} 内容未变更（sha256:${shortSha256}，共 ${input.content.length} 字符，纪元 epoch=${epoch}），` +
      '当前上下文中已保留本次完整读取内容，已短路跳过重复正文回传以节省 Token。如需强制重读原文，请传 params: { forceFullRead: true }。';
    return {
      shortCircuited: true,
      output: pointer,
      contentSha256,
      shortSha256,
      compactionEpoch: epoch,
      savedChars: Math.max(0, input.content.length - pointer.length),
      originalChars: input.content.length,
    };
  }

  const revokedPriorEpoch =
    existing && existing.compactionEpoch < epoch ? existing.compactionEpoch : undefined;

  if (bucket.receipts.size >= MAX_RECEIPTS_PER_SESSION && !bucket.receipts.has(cacheKey)) {
    const firstKey = bucket.receipts.keys().next().value;
    if (firstKey !== undefined) bucket.receipts.delete(firstKey);
  }
  bucket.receipts.set(cacheKey, {
    resourceKey: input.resourceKey,
    rangeSignature: rangeSig,
    contentSha256,
    compactionEpoch: epoch,
    charCount: input.content.length,
    recordedAt: Date.now(),
  });

  return {
    shortCircuited: false,
    output: input.content,
    contentSha256,
    shortSha256,
    compactionEpoch: epoch,
    savedChars: 0,
    originalChars: input.content.length,
    ...(revokedPriorEpoch !== undefined ? { revokedPriorEpoch } : {}),
  };
}

function resolveCacheRangeSignature(
  req: RangeReadRequest,
  rangeHint: { readonly startLine?: unknown; readonly endLine?: unknown } | undefined,
  extra: Record<string, unknown> | undefined,
  metadata: Record<string, unknown> | undefined,
  skipSlicing: boolean,
): string {
  const entries: Array<[string, number]> = [];
  for (const [k, v] of Object.entries(req)) {
    if (v !== undefined) entries.push([k, v]);
  }
  const hasKey = (key: string) => entries.some(([k]) => k === key);
  if (skipSlicing && metadata) {
    if (!hasKey('offsetChar')) {
      const metaOffset = nonNegativeIntOrUndefined(metadata.offsetChar);
      if (metaOffset !== undefined) entries.push(['offsetChar', metaOffset]);
    }
    if (!hasKey('limitChar')) {
      const metaLimit = positiveIntOrUndefined(metadata.limitChar);
      if (metaLimit !== undefined) entries.push(['limitChar', metaLimit]);
    }
  }
  const startLine = positiveIntOrUndefined(
    rangeHint?.startLine ?? extra?.startLine ?? (skipSlicing ? metadata?.startLine : undefined),
  );
  const endLine = positiveIntOrUndefined(
    rangeHint?.endLine ?? extra?.endLine ?? (skipSlicing ? metadata?.endLine : undefined),
  );
  if (startLine !== undefined) entries.push(['startLine', startLine]);
  if (endLine !== undefined) entries.push(['endLine', endLine]);

  if (entries.length === 0) {
    return skipSlicing ? 'sliced' : 'full';
  }
  entries.sort(([a], [b]) => a.localeCompare(b));
  return entries.map(([k, v]) => `${k}=${v}`).join('&');
}

/**
 * Post-process a successful unified-retrieval facade ToolResult with:
 *   1. Deterministic range reading (`head`/`tail`/`headLines`/`tailLines`/`offsetChar`/`limitChar`), and
 *   2. Session-scoped SHA-256 duplicate-read short-circuiting linked to `compactionEpoch`.
 */
export function applyFacadeRangeAndReadCache(input: {
  readonly facadeId: string;
  readonly mode: string;
  readonly resourceKey: string;
  readonly label: string;
  readonly result: {
    readonly title: string;
    readonly output: string;
    readonly metadata?: Record<string, unknown>;
  };
  readonly rangeRequest?: Partial<RangeReadRequest> & {
    readonly startLine?: number;
    readonly endLine?: number;
  };
  readonly extra?: Record<string, unknown>;
  readonly skipRangeSlicing?: boolean;
  readonly ctx: Pick<ToolContext, 'sessionId' | 'readContext' | 'nativeOccurrence'>;
}): { title: string; output: string; metadata?: Record<string, unknown> } {
  const { result, extra } = input;
  if (result.metadata?.ok === false || result.output.startsWith('Error:')) return { ...result };
  const skipSlicing = input.skipRangeSlicing ?? result.metadata?.sliced === true;
  const req = extractRangeReadRequest(input.rangeRequest, extra);
  const rangeSig = resolveCacheRangeSignature(
    req,
    input.rangeRequest,
    extra,
    result.metadata,
    skipSlicing,
  );
  const ranged = skipSlicing ? null : applyRangeRead(result.output, req);
  const effectiveContent = ranged ? ranged.text : result.output;
  const forceFullRead = Boolean(
    extra?.forceFullRead === true || extra?.bypassCache === true || input.ctx.nativeOccurrence,
  );
  const minChars =
    typeof extra?.dedupMinChars === 'number' &&
    Number.isFinite(extra.dedupMinChars) &&
    extra.dedupMinChars >= 0
      ? extra.dedupMinChars
      : DEFAULT_DEDUP_MIN_CHARS;

  const dedup = evaluateDuplicateReadShortCircuit({
    sessionId: input.ctx.sessionId,
    resourceKey: `${input.facadeId}:${input.mode}:${input.resourceKey}`,
    label: input.label,
    content: effectiveContent,
    rangeSignature: rangeSig,
    readContext: input.ctx.readContext,
    forceFullRead,
    minChars,
  });

  const existingMeta = result.metadata ?? {};
  return {
    ...result,
    output: dedup.output,
    metadata: {
      ...existingMeta,
      ...(ranged?.ranged
        ? {
            sliced: true,
            rangeKind: ranged.rangeKind,
            totalChars: ranged.totalChars,
            totalLines: ranged.totalLines,
            offsetChar: ranged.start,
            ...(req.limitChar !== undefined ? { limitChar: req.limitChar } : {}),
          }
        : {}),
      contentSha256: dedup.contentSha256,
      shortSha256: dedup.shortSha256,
      compactionEpoch: dedup.compactionEpoch,
      deduplicatedRead: dedup.shortCircuited,
      ...(dedup.shortCircuited
        ? { savedChars: dedup.savedChars, originalChars: dedup.originalChars }
        : {}),
      ...(dedup.revokedPriorEpoch !== undefined
        ? { revokedPriorEpoch: dedup.revokedPriorEpoch }
        : {}),
    },
  };
}

export function wrapFacadeWithRangeAndCache<
  TParams extends Partial<RangeReadRequest> & {
    mode?: string;
    startLine?: number;
    endLine?: number;
    params?: Record<string, unknown>;
  },
>(tool: import('../types').ToolDefinition<TParams>): import('../types').ToolDefinition<TParams> {
  return {
    ...tool,
    async execute(params, ctx) {
      const raw = await tool.execute(params, ctx);
      if (raw.metadata?.ok === false || raw.output.startsWith('Error:')) return raw;
      const extra = params?.params;
      const mode =
        typeof params?.mode === 'string' ? params.mode : String(raw.metadata?.mode ?? 'default');
      const resourceKey = buildFacadeResourceKey(params as Record<string, unknown> | undefined);
      const alreadySliced = raw.metadata?.sliced === true;
      return applyFacadeRangeAndReadCache({
        facadeId: tool.id,
        mode,
        resourceKey,
        label: raw.title || `${tool.id}(${mode})`,
        result: raw,
        // Preserve real pagination/range params for cache-key discrimination even when the
        // underlying facade already sliced the payload; `skipRangeSlicing` prevents double slicing.
        rangeRequest: {
          head: params?.head,
          tail: params?.tail,
          headChars: params?.headChars,
          tailChars: params?.tailChars,
          headLines: params?.headLines,
          tailLines: params?.tailLines,
          offsetChar: params?.offsetChar,
          limitChar: params?.limitChar,
          startLine: params?.startLine,
          endLine: params?.endLine,
        },
        extra,
        skipRangeSlicing: alreadySliced,
        ctx,
      });
    },
  };
}
