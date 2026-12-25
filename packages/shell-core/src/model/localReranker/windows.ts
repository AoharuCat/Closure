import { createHash } from 'node:crypto';
import { GTE_RECIPE, type PairTokenizer, type RerankEvidence, type RerankWindow } from './types';

export const GTE_PAIR_LIMIT = 512;
export const RERANK_QUERY_LIMIT = 256;
export const RERANK_METADATA_LIMIT = 128;
export const RERANK_SOURCE_CHAR_LIMIT = 8192;
export const RERANK_QUERY_CHAR_LIMIT = 4096;
const METADATA_CHAR_LIMIT = 2048;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function boundaries(text: string): number[] {
  return [...Array.from(segmenter.segment(text), ({ index }) => index), text.length];
}
/** All cuts are real source character ranges; token IDs are never used as offsets. */
export async function buildEvidenceWindow(
  query: string,
  evidence: RerankEvidence,
  tokenizer: PairTokenizer,
  modelFingerprint: string,
  signal?: AbortSignal,
): Promise<RerankWindow | null> {
  if (
    (evidence.textKind !== 'text' && evidence.textKind !== 'reliable-ocr') ||
    !evidence.body.length ||
    query.length > RERANK_QUERY_CHAR_LIMIT
  )
    return null;
  signal?.throwIfAborted();
  const source = evidence.body;
  const primary = evidence.primarySpan;
  if (
    primary &&
    (!Number.isSafeInteger(primary.start) ||
      !Number.isSafeInteger(primary.end) ||
      primary.start < 0 ||
      primary.end <= primary.start ||
      primary.end > source.length)
  )
    return null;
  let base = 0,
    limit = source.length;
  if (source.length > RERANK_SOURCE_CHAR_LIMIT) {
    if (!primary || primary.end - primary.start > RERANK_SOURCE_CHAR_LIMIT / 2) return null;
    base = Math.max(
      0,
      primary.start - Math.floor((RERANK_SOURCE_CHAR_LIMIT - (primary.end - primary.start)) / 2),
    );
    limit = Math.min(source.length, base + RERANK_SOURCE_CHAR_LIMIT);
    base = Math.max(0, limit - RERANK_SOURCE_CHAR_LIMIT);
  }
  const body = source.slice(base, limit);
  if (!body.trim()) return null;
  let cuts = boundaries(body);
  if (base) {
    // RI parity can depend on an unbounded preceding run; do not guess it.
    if (
      /^\p{Regional_Indicator}/u.test(body) ||
      /\p{Regional_Indicator}$/u.test(source.slice(Math.max(0, base - 2), base))
    )
      return null;
    // Discard edge clusters whose context began outside the bounded source view.
    cuts = cuts.slice(2);
  }
  if (limit < source.length) cuts.pop();
  if (cuts.length < 2) return null;
  const rawHead = evidence.metadata ?? '';
  let head = rawHead.slice(0, METADATA_CHAR_LIMIT);
  if (rawHead.length > head.length) head = head.slice(0, boundaries(head).at(-2) ?? 0);
  const headCuts = boundaries(head);
  const pair = (metadata: string, text: string) => (metadata ? `${metadata}\n${text}` : text);
  const count = async (metadata: string, start: number, end: number) => {
    signal?.throwIfAborted();
    const n = await tokenizer.countPair(query, pair(metadata, body.slice(start, end)), signal);
    signal?.throwIfAborted();
    return n;
  };
  let metadata = '';
  let start = cuts[0],
    end = cuts.at(-1)!;
  if (primary && (primary.start - base < start || primary.end - base > end)) return null;
  let lo: number, hi: number;
  // Complete source evidence, then its bounded neighbourhood, wins optional metadata.
  if ((await count('', start, end)) > GTE_PAIR_LIMIT) {
    if (!primary) return null;
    start = primary.start - base;
    end = primary.end - base;
    if (
      !cuts.includes(start) ||
      !cuts.includes(end) ||
      (await count('', start, end)) > GTE_PAIR_LIMIT
    )
      return null;
    const left = cuts.indexOf(start),
      right = cuts.indexOf(end);
    const max = Math.max(left, cuts.length - 1 - right);
    // Expand equally in source graphemes; when one side ends the other receives the remainder.
    lo = 0;
    hi = max;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const a = cuts[Math.max(0, left - mid)],
        b = cuts[Math.min(cuts.length - 1, right + mid)];
      if ((await count('', a, b)) <= GTE_PAIR_LIMIT) {
        start = a;
        end = b;
        lo = mid + 1;
      } else hi = mid - 1;
    }
  }
  lo = 0;
  hi = headCuts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const candidate = head.slice(0, headCuts[mid]);
    if (
      (await tokenizer.count(candidate, signal)) <= RERANK_METADATA_LIMIT &&
      (await count(candidate, start, end)) <= GTE_PAIR_LIMIT
    ) {
      metadata = candidate;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const text = body.slice(start, end);
  const pairTokens = await count(metadata, start, end);
  if (pairTokens > GTE_PAIR_LIMIT) return null;
  const sourceStart = (evidence.sourceStart ?? 0) + base;
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        GTE_RECIPE,
        modelFingerprint,
        query,
        evidence.candidateId,
        evidence.sourceRevision,
        sourceStart + start,
        sourceStart + end,
        metadata,
        text,
      ]),
    )
    .digest('hex');
  return {
    candidateId: evidence.candidateId,
    sourceRevision: evidence.sourceRevision,
    start: sourceStart + start,
    end: sourceStart + end,
    text,
    metadata,
    pairTokens,
    fingerprint,
  };
}
