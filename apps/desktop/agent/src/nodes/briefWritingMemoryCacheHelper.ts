import { createHash } from 'node:crypto';
import type { ChapterBrief } from '@closure/shared-contracts';
import { nativeChapterSourceRevision } from './researchArchiveReuseHelper';
import type { WritingMemoryPacket } from './writing-memory';

const DEGRADED_GAP_RE =
  /^(?:writing-memory-(?:evidence-timeout|world-unavailable|evidence-unavailable|native-scope-unavailable|actual-time-mismatch))|(?:timeout|unavailable|mismatch)/i;
const ACTUAL_KEYS = ['state', 'evidence', 'domain', 'cognition', 'support'] as const;
const RC_KEYS = ['contextSha256', 'h', 't', 'pov', 'target'] as const;
const BRIEF_KEYS =
  'goal,ending,mustHide,hintOnly,doNotWrite,promiseTasks,characterProgressions'.split(',');

export interface BuildWritingMemoryCacheKeyInput {
  runId: string | undefined;
  episodeId: string | undefined;
  targetChapterId?: string;
  artifacts: Readonly<Record<string, unknown>>;
  allowAdult: boolean;
  rulesConfig?: { bookDistributionProfile?: string } | null;
  chapterOverrides?: { distributionPolicy?: unknown; pinnedCardIds?: readonly string[] } | null;
  pinnedCardIds?: readonly string[];
  briefData: Partial<ChapterBrief>;
  nativeOp?: {
    operation?: { projectPath?: string; sessionId?: string; originalRequestId?: string } | null;
  } | null;
}

const asPlain = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
const trimStr = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const hasVal = (v: unknown): boolean =>
  v != null &&
  (typeof v === 'string'
    ? v.trim().length > 0
    : Array.isArray(v)
      ? v.length > 0
      : typeof v === 'object'
        ? Object.keys(v as Record<string, unknown>).length > 0
        : true);
const pick = (o: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(keys.map((k) => [k, o[k] ?? null]));

function canonicalize(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalize);
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([, x]) => x !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, canonicalize(x)]),
    );
  }
  return v ?? null;
}

export function isSubstantiveHealthyWritingMemory(wm: unknown): boolean {
  const actual = asPlain(asPlain(wm)?.actual);
  if (!actual || !ACTUAL_KEYS.some((k) => hasVal(actual[k]))) return false;
  if (actual.gaps === undefined) return true;
  if (!Array.isArray(actual.gaps)) return false;
  return actual.gaps.every((g) => typeof g === 'string' && !DEGRADED_GAP_RE.test(g));
}

export function buildWritingMemoryCacheKey(input: BuildWritingMemoryCacheKeyInput): string {
  const runId = trimStr(input.runId);
  const episodeId = trimStr(input.episodeId);
  if (!runId || !episodeId) return '';
  const a = input.artifacts;
  const rawNativeArt = asPlain(a['native_chapter_operation']);
  const stampedRev = trimStr(a['native_chapter_source_revision']);
  let nativeOp: { projectPath: string; sessionId: string; originalRequestId: string } | null = null;
  if (input.nativeOp || rawNativeArt) {
    const src = asPlain(input.nativeOp?.operation) ?? asPlain(rawNativeArt?.operation);
    const projectPath = trimStr(src?.projectPath);
    const sessionId = trimStr(src?.sessionId);
    const originalRequestId = trimStr(src?.originalRequestId);
    if (!stampedRev || !projectPath || !sessionId || !originalRequestId) return '';
    nativeOp = { projectPath, sessionId, originalRequestId };
  }
  const rc = asPlain(asPlain(a['read_context'])?.context);
  const pinnedCardIds = [
    ...new Set(
      [input.pinnedCardIds, input.chapterOverrides?.pinnedCardIds, a['pinned_card_ids']]
        .flatMap((l) => (Array.isArray(l) ? l : []))
        .map(trimStr)
        .filter(Boolean),
    ),
  ];
  const payload = {
    runId,
    episodeId,
    targetChapterId: input.targetChapterId ?? null,
    nativeOp,
    computedRev: nativeChapterSourceRevision(a as Record<string, unknown>, episodeId),
    stampedRev,
    allowAdult: Boolean(input.allowAdult),
    profile:
      trimStr(a['book_distribution_profile']) ||
      trimStr(input.rulesConfig?.bookDistributionProfile),
    distributionPolicy: input.chapterOverrides?.distributionPolicy ?? null,
    pinnedCardIds,
    readContext: rc ? pick(rc, RC_KEYS) : null,
    chapterActualInputs: a['chapter_actual_inputs'] ?? null,
    prefetchedWorld: [
      a['world_state_snapshot'] ?? null,
      a['cognition_snapshot'] ?? null,
      a['presence_signal'] ?? null,
    ],
    brief: pick(input.briefData as Record<string, unknown>, BRIEF_KEYS),
  };
  return createHash('sha256')
    .update(JSON.stringify(canonicalize(payload)))
    .digest('hex');
}

export function canReuseCachedWritingMemory(
  artifacts: Readonly<Record<string, unknown>>,
  expectedKey: string,
  expectedRunId?: string,
  expectedEpisodeId?: string,
): boolean {
  if (!expectedKey) return false;
  const meta = asPlain(artifacts['writing_memory_meta']);
  const mRun = trimStr(meta?.runId);
  const mEp = trimStr(meta?.episodeId);
  const runOk = expectedRunId === undefined || mRun === expectedRunId;
  const epOk = expectedEpisodeId === undefined || mEp === expectedEpisodeId;
  if (!meta || meta.key !== expectedKey || !mRun || !mEp || !runOk || !epOk) return false;
  return isSubstantiveHealthyWritingMemory(artifacts['writing_memory']);
}

export function mergeCompiledWritingMemoryFallback(
  compiled: WritingMemoryPacket,
  existing: Record<string, unknown> | undefined,
  hadPriorMeta: boolean,
): WritingMemoryPacket {
  if (!existing || hadPriorMeta) return compiled;
  const a = compiled.actual;
  const hasA = ACTUAL_KEYS.some((k) => a[k] !== undefined);
  const pf = (compiled.prefetchedWorld ??
    asPlain(existing.prefetchedWorld)) as WritingMemoryPacket['prefetchedWorld'];
  const prevActual = asPlain(existing.actual) as WritingMemoryPacket['actual'] | undefined;
  const prevGaps =
    !hasA && Array.isArray(existing.gaps)
      ? existing.gaps.filter((g): g is string => typeof g === 'string')
      : [];
  return {
    ...compiled,
    actual: !hasA && prevActual ? prevActual : a,
    gaps: prevGaps.length > 0 ? [...new Set([...prevGaps, ...compiled.gaps])] : compiled.gaps,
    ...(pf ? { prefetchedWorld: pf } : {}),
  };
}
