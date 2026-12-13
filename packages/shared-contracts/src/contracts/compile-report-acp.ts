import type { ChapterBrief } from './chapter-brief';
import type { CompileReportDegraded } from './research-brief';

/**
 * Built-in Antigravity ACP UTF-8 byte budget thresholds for the chapter-writing chain.
 * Only activated when the active slot/provider targets Antigravity ACP or opts in explicitly;
 * direct HTTP 1M-window providers remain on token-based `DEFAULT_COMPILE_THRESHOLDS`.
 */
export interface AcpCompileByteThresholds {
  /** L1 trigger line (UTF-8 bytes): trim stateAtT snapshots and optional preloads. */
  warnBytes: number;
  /** L2 trigger line (UTF-8 bytes): demote code-assembled segments to retrieval pointers. */
  moveToRetrievalBytes: number;
  /** L3 overload marker line (UTF-8 bytes): still above safe budget after L2 demotion. */
  hardBytes: number;
}

export const DEFAULT_ACP_COMPILE_BYTE_THRESHOLDS: Readonly<AcpCompileByteThresholds> = {
  warnBytes: 110_000,
  moveToRetrievalBytes: 140_000,
  hardBytes: 165_000,
};

export interface AcpModelHint {
  keyId?: string;
  modelId?: string;
  protocol?: string;
  acpByteBudget?: boolean;
}

export type AcpCompileByteTier = 'L0' | 'L1' | 'L2';

const ACP_KEY_ID_RE = /^(?:antigravity(?:[-_:]cli)?|agy(?:[-_:]|$))/i;
const ACP_MODEL_PREFIX_RE = /^(?:antigravity-cli:|agy:)/i;

/**
 * Determine whether a model reference / slot hint targets built-in Antigravity ACP
 * (or explicitly enables ACP UTF-8 byte budgeting). Direct HTTP providers return false.
 */
export function isAntigravityAcpModelRef(hint?: AcpModelHint | null): boolean {
  if (!hint) return false;
  if (hint.acpByteBudget === true) return true;
  if (hint.acpByteBudget === false) return false;
  // When protocol is explicitly known, trust it authoritatively; never fall through
  // to keyId/modelId substring heuristics that could misclassify HTTP proxy keys.
  if (typeof hint.protocol === 'string' && hint.protocol.trim().length > 0) {
    return hint.protocol.trim() === 'antigravity-cli';
  }
  if (typeof hint.keyId === 'string') {
    const k = hint.keyId.trim();
    if (ACP_KEY_ID_RE.test(k) || k.toLowerCase().includes('antigravity')) return true;
  }
  if (typeof hint.modelId === 'string' && ACP_MODEL_PREFIX_RE.test(hint.modelId.trim())) {
    return true;
  }
  return false;
}

/** Browser- and Node-safe exact UTF-8 byte length (respects UTF-16 surrogate pairs). */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** Slice a UTF-8 prefix strictly `<= maxBytes`, never splitting a UTF-16 surrogate pair. */
export function sliceUtf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const code = text.charCodeAt(end);
    let step = 1;
    let charBytes = 3;
    if (code <= 0x7f) {
      charBytes = 1;
    } else if (code <= 0x7ff) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && end + 1 < text.length) {
      const next = text.charCodeAt(end + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        charBytes = 4;
        step = 2;
      }
    }
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    end += step;
  }
  return text.slice(0, end);
}

/** Slice a UTF-8 suffix strictly `<= maxBytes`, never splitting a UTF-16 surrogate pair. */
export function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  let bytes = 0;
  let start = text.length;
  while (start > 0) {
    const idx = start - 1;
    const code = text.charCodeAt(idx);
    let step = 1;
    let charBytes = 3;
    if (code <= 0x7f) {
      charBytes = 1;
    } else if (code <= 0x7ff) {
      charBytes = 2;
    } else if (code >= 0xdc00 && code <= 0xdfff && idx - 1 >= 0) {
      const prev = text.charCodeAt(idx - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        charBytes = 4;
        step = 2;
      }
    }
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    start -= step;
  }
  return text.slice(start);
}

export interface Utf8HeadTailTrimResult {
  text: string;
  truncated: boolean;
  originalBytes: number;
  finalBytes: number;
}

/**
 * Deterministically cap text to `<= maxBytes` UTF-8 while keeping head (~70%) and tail (~25%)
 * separated by an explicit truncation notice. Guaranteed `utf8ByteLength(result.text) <= maxBytes`.
 */
export function truncateUtf8HeadTail(
  text: string,
  maxBytes: number,
  marker: string,
  headRatio = 0.7,
  tailRatio = 0.25,
): Utf8HeadTailTrimResult {
  const originalBytes = utf8ByteLength(text);
  const safeMax = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
  if (originalBytes <= safeMax) {
    return { text, truncated: false, originalBytes, finalBytes: originalBytes };
  }
  if (safeMax === 0) {
    return { text: '', truncated: originalBytes > 0, originalBytes, finalBytes: 0 };
  }
  const markerBytes = utf8ByteLength(marker);
  if (safeMax <= markerBytes) {
    const sliced = sliceUtf8Head(text, safeMax);
    return { text: sliced, truncated: true, originalBytes, finalBytes: utf8ByteLength(sliced) };
  }
  const available = safeMax - markerBytes;
  const safeHead = Number.isFinite(headRatio) && headRatio >= 0 ? headRatio : 0.7;
  const safeTail = Number.isFinite(tailRatio) && tailRatio >= 0 ? tailRatio : 0.25;
  const totalRatio = safeHead + safeTail;
  const headBudget = totalRatio > 0 ? Math.floor(available * (safeHead / totalRatio)) : available;
  const tailBudget = Math.max(0, available - headBudget);
  const head = sliceUtf8Head(text, headBudget);
  const tail = tailBudget > 0 ? sliceUtf8Tail(text, tailBudget) : '';
  const combined = `${head}${marker}${tail}`;
  return {
    text: combined,
    truncated: true,
    originalBytes,
    finalBytes: utf8ByteLength(combined),
  };
}

export function judgeAcpCompileByteTier(
  totalBytes: number,
  th: Readonly<AcpCompileByteThresholds> = DEFAULT_ACP_COMPILE_BYTE_THRESHOLDS,
): AcpCompileByteTier {
  if (totalBytes >= th.moveToRetrievalBytes) return 'L2';
  if (totalBytes >= th.warnBytes) return 'L1';
  return 'L0';
}

type AcpPreloadSegmentName =
  | 'preload_feedback_memory'
  | 'preload_canon_terms'
  | 'preload_curves'
  | 'preload_atlas'
  | 'preload_time_horizon'
  | 'preload_episode_anchors';

const ACP_PRELOAD_KEYS: Readonly<
  Record<AcpPreloadSegmentName, keyof NonNullable<ChapterBrief['preloadedSections']>>
> = {
  preload_feedback_memory: 'feedbackAndMemory',
  preload_canon_terms: 'canonAndTerms',
  preload_curves: 'curves',
  preload_atlas: 'atlas',
  preload_time_horizon: 'timeHorizon',
  preload_episode_anchors: 'episodeAnchors',
};

const ACP_PRELOAD_ORDER: readonly AcpPreloadSegmentName[] = [
  'preload_feedback_memory',
  'preload_canon_terms',
  'preload_curves',
  'preload_atlas',
  'preload_time_horizon',
  'preload_episode_anchors',
];

type AcpMoveSegmentName =
  | AcpPreloadSegmentName
  | 'plot_points_state'
  | 'promise_tasks'
  | 'open_decisions'
  | 'manipulation_directives'
  | 'character_progressions'
  | 'plot_points';

const ACP_MOVE_ORDER: readonly AcpMoveSegmentName[] = [
  ...ACP_PRELOAD_ORDER,
  'plot_points_state',
  'promise_tasks',
  'open_decisions',
  'manipulation_directives',
  'character_progressions',
  'plot_points',
];

function measureBriefUtf8Bytes(brief: ChapterBrief): number {
  return utf8ByteLength(JSON.stringify(brief));
}

function trimStateAtTSubjectsForAcp(
  brief: ChapterBrief,
  cap: number,
): { brief: ChapterBrief; trimmed: boolean } {
  if (!brief.plotPoints || brief.plotPoints.length === 0) return { brief, trimmed: false };
  let trimmed = false;
  const points = brief.plotPoints.map((p) => {
    const state = p.stateAtT;
    if (
      !state ||
      typeof state !== 'object' ||
      !Array.isArray((state as { subjects?: unknown }).subjects)
    ) {
      return p;
    }
    const subjects = (state as { subjects: unknown[] }).subjects;
    if (subjects.length <= cap) return p;
    trimmed = true;
    return { ...p, stateAtT: { ...(state as object), subjects: subjects.slice(0, cap) } };
  });
  return trimmed ? { brief: { ...brief, plotPoints: points }, trimmed } : { brief, trimmed: false };
}

function demoteAcpSegment(brief: ChapterBrief, name: AcpMoveSegmentName): ChapterBrief | null {
  if (name in ACP_PRELOAD_KEYS) {
    const key = ACP_PRELOAD_KEYS[name as AcpPreloadSegmentName];
    const current = brief.preloadedSections;
    if (!current || current[key] === undefined) return null;
    const nextPreloaded = { ...current };
    delete nextPreloaded[key];
    if (Object.values(nextPreloaded).some((v) => v !== undefined)) {
      return { ...brief, preloadedSections: nextPreloaded };
    }
    const { preloadedSections: _drop, ...rest } = brief;
    void _drop;
    return rest;
  }
  switch (name) {
    case 'plot_points_state': {
      if (!brief.plotPoints || !brief.plotPoints.some((p) => p.stateAtT !== undefined)) return null;
      const { plotPoints, ...rest } = brief;
      return {
        ...rest,
        plotPoints: plotPoints.map((p) => {
          if (p.stateAtT === undefined) return p;
          const { stateAtT: _s, ...point } = p;
          void _s;
          return point;
        }),
      };
    }
    case 'promise_tasks': {
      if (brief.promiseTasks === undefined) return null;
      const { promiseTasks: _d, ...rest } = brief;
      void _d;
      return rest;
    }
    case 'open_decisions': {
      if (brief.openDecisions === undefined) return null;
      const { openDecisions: _d, ...rest } = brief;
      void _d;
      return rest;
    }
    case 'manipulation_directives': {
      if (brief.manipulationDirectives === undefined) return null;
      const { manipulationDirectives: _d, ...rest } = brief;
      void _d;
      return rest;
    }
    case 'character_progressions': {
      if (brief.characterProgressions === undefined) return null;
      const { characterProgressions: _d, ...rest } = brief;
      void _d;
      return rest;
    }
    case 'plot_points': {
      if (brief.plotPoints === undefined) return null;
      const { plotPoints: _d, ...rest } = brief;
      void _d;
      return rest;
    }
    default:
      return null;
  }
}

export interface ApplyAcpByteBudgetInput {
  brief: ChapterBrief;
  /** UTF-8 bytes of non-brief stable prefix payloads (settings, storyPlan, writingMemory, etc.). */
  baseBytes: number;
  thresholds?: Readonly<AcpCompileByteThresholds>;
  l1SubjectCap?: number;
}

export interface ApplyAcpByteBudgetResult {
  brief: ChapterBrief;
  tier: AcpCompileByteTier;
  totalBytesBefore: number;
  totalBytesAfter: number;
  degraded: CompileReportDegraded[];
  overloaded: boolean;
}

/**
 * Apply the Antigravity ACP UTF-8 byte budget ladder to `ChapterBrief`, demoting non-iron-law
 * code-assembled segments to retrieval references while keeping goal/info/forbidden/emotion intact.
 */
export function applyAcpByteBudgetToBrief(
  input: ApplyAcpByteBudgetInput,
): ApplyAcpByteBudgetResult {
  const th = input.thresholds ?? DEFAULT_ACP_COMPILE_BYTE_THRESHOLDS;
  const baseBytes = Math.max(0, input.baseBytes);
  const totalBytesBefore = baseBytes + measureBriefUtf8Bytes(input.brief);
  const tier = judgeAcpCompileByteTier(totalBytesBefore, th);

  if (tier === 'L0') {
    return {
      brief: input.brief,
      tier,
      totalBytesBefore,
      totalBytesAfter: totalBytesBefore,
      degraded: [],
      overloaded: false,
    };
  }

  let working = input.brief;
  const degraded: CompileReportDegraded[] = [];
  const cap = input.l1SubjectCap ?? 6;

  if (tier === 'L1') {
    const trimmed = trimStateAtTSubjectsForAcp(working, cap);
    if (trimmed.trimmed) {
      working = trimmed.brief;
      degraded.push({
        segment: 'plot_points_state',
        action: `ACP UTF-8 L1 压缩：状态快照主体数收窄至 ${cap}`,
      });
    }
    for (const name of ACP_PRELOAD_ORDER) {
      if (baseBytes + measureBriefUtf8Bytes(working) < th.warnBytes) break;
      const moved = demoteAcpSegment(working, name);
      if (!moved) continue;
      working = moved;
      degraded.push({
        segment: name,
        action: `ACP UTF-8 L1 降级为按需检索引用（${name}）——请用 recall_story/inspect_world/inspect_plot/inspect_atlas/search_craft 查阅`,
      });
    }
  } else {
    // Under L2, trim stateAtT subjects first before deciding whether to drop plot_points_state whole.
    const trimmed = trimStateAtTSubjectsForAcp(working, cap);
    if (trimmed.trimmed) {
      working = trimmed.brief;
      degraded.push({
        segment: 'plot_points_state',
        action: `ACP UTF-8 L2 预压缩：状态快照主体数收窄至 ${cap}`,
      });
    }
    for (const name of ACP_MOVE_ORDER) {
      if (baseBytes + measureBriefUtf8Bytes(working) < th.moveToRetrievalBytes) break;
      const moved = demoteAcpSegment(working, name);
      if (!moved) continue;
      working = moved;
      degraded.push({
        segment: name,
        action: `ACP UTF-8 L2 移出热层转为按需检索引用（${name}）——请用 recall_story/inspect_world/inspect_plot/inspect_atlas/search_craft 查阅`,
      });
    }
  }

  const totalBytesAfter = baseBytes + measureBriefUtf8Bytes(working);
  return {
    brief: working,
    tier,
    totalBytesBefore,
    totalBytesAfter,
    degraded,
    overloaded: totalBytesAfter > th.hardBytes,
  };
}
