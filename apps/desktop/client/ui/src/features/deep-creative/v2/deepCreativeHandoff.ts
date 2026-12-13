import type { EffectiveRatingTrack } from '@closure/shared-contracts';

export const DEEP_CREATIVE_HANDOFF_EVENT = 'closure:deep-inquiry-handoff';
export const DEEP_CREATIVE_HANDOFF_WINDOW_KEY = '__CLOSURE_DEEP_CREATIVE_HANDOFF__';
export const DEEP_CREATIVE_HANDOFF_QUEUE_KEY = '__CLOSURE_DEEP_CREATIVE_HANDOFF_QUEUE__';
const MAX_PENDING_HANDOFFS = 16;

export type DeepCreativeHandoffTarget = 'leader_chat' | 'living_gap_tree' | 'deep_read_dag';

export interface DeepCreativeHandoffPayload {
  target: DeepCreativeHandoffTarget;
  prompt?: string;
  sourceLabel?: string;
  materialId?: string;
  materialTitle?: string;
  runId?: string;
  effectiveRatingTrack?: EffectiveRatingTrack;
  targetChapterId?: string;
}

type HandoffWindow = Window & {
  [DEEP_CREATIVE_HANDOFF_WINDOW_KEY]?: DeepCreativeHandoffPayload;
  [DEEP_CREATIVE_HANDOFF_QUEUE_KEY]?: DeepCreativeHandoffPayload[];
};

function isValidTarget(value: unknown): value is DeepCreativeHandoffTarget {
  return value === 'leader_chat' || value === 'living_gap_tree' || value === 'deep_read_dag';
}

const VALID_RATING_TRACKS: ReadonlySet<string> = new Set([
  'public_all_ages',
  'adult_only',
  'dual_track_public',
  'dual_track_adult',
]);

export function isAdultDeepCreativeHandoffTrack(
  track: EffectiveRatingTrack | string | null | undefined,
): boolean {
  return track === 'adult_only' || track === 'dual_track_adult';
}

export function resolveRunHandoffTrackMeta(
  run: { ratingTrack?: EffectiveRatingTrack; targetChapterId?: string } | null | undefined,
): Pick<DeepCreativeHandoffPayload, 'effectiveRatingTrack' | 'targetChapterId'> {
  return {
    ...(run?.ratingTrack ? { effectiveRatingTrack: run.ratingTrack } : {}),
    ...(run?.targetChapterId ? { targetChapterId: run.targetChapterId } : {}),
  };
}

export function normalizeDeepCreativeHandoffPayload(
  raw: unknown,
): DeepCreativeHandoffPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (!isValidTarget(rec.target)) return null;
  return {
    target: rec.target,
    ...(typeof rec.prompt === 'string' && rec.prompt.trim().length > 0
      ? { prompt: rec.prompt.trim() }
      : {}),
    ...(typeof rec.sourceLabel === 'string' && rec.sourceLabel.trim().length > 0
      ? { sourceLabel: rec.sourceLabel.trim() }
      : {}),
    ...(typeof rec.materialId === 'string' && rec.materialId.trim().length > 0
      ? { materialId: rec.materialId.trim() }
      : {}),
    ...(typeof rec.materialTitle === 'string' && rec.materialTitle.trim().length > 0
      ? { materialTitle: rec.materialTitle.trim() }
      : {}),
    ...(typeof rec.runId === 'string' && rec.runId.trim().length > 0
      ? { runId: rec.runId.trim() }
      : {}),
    ...(typeof rec.effectiveRatingTrack === 'string' &&
    VALID_RATING_TRACKS.has(rec.effectiveRatingTrack)
      ? { effectiveRatingTrack: rec.effectiveRatingTrack as EffectiveRatingTrack }
      : {}),
    ...(typeof rec.targetChapterId === 'string' && rec.targetChapterId.trim().length > 0
      ? { targetChapterId: rec.targetChapterId.trim() }
      : {}),
  };
}

function readHandoffQueue(win: HandoffWindow): DeepCreativeHandoffPayload[] {
  const legacyRaw = win[DEEP_CREATIVE_HANDOFF_WINDOW_KEY];
  if (legacyRaw === undefined) {
    delete win[DEEP_CREATIVE_HANDOFF_QUEUE_KEY];
    return [];
  }
  const legacy = normalizeDeepCreativeHandoffPayload(legacyRaw);
  const rawQueue = win[DEEP_CREATIVE_HANDOFF_QUEUE_KEY];
  const normalizedQueue = Array.isArray(rawQueue)
    ? rawQueue
        .map((item) => normalizeDeepCreativeHandoffPayload(item))
        .filter((item): item is DeepCreativeHandoffPayload => item !== null)
    : [];
  if (normalizedQueue.length > 0) {
    const tail = normalizedQueue[normalizedQueue.length - 1];
    if (!legacy || JSON.stringify(tail) === JSON.stringify(legacy)) {
      return normalizedQueue;
    }
  }
  return legacy ? [legacy] : [];
}

function writeHandoffQueue(win: HandoffWindow, queue: DeepCreativeHandoffPayload[]): void {
  const bounded = queue.slice(-MAX_PENDING_HANDOFFS);
  if (bounded.length === 0) {
    delete win[DEEP_CREATIVE_HANDOFF_QUEUE_KEY];
    delete win[DEEP_CREATIVE_HANDOFF_WINDOW_KEY];
  } else {
    win[DEEP_CREATIVE_HANDOFF_QUEUE_KEY] = bounded;
    win[DEEP_CREATIVE_HANDOFF_WINDOW_KEY] = bounded[bounded.length - 1];
  }
}

export function peekDeepCreativeHandoff(
  allowedTargets?: readonly DeepCreativeHandoffTarget[],
): DeepCreativeHandoffPayload | null {
  if (typeof window === 'undefined') return null;
  const queue = readHandoffQueue(window as HandoffWindow);
  if (queue.length === 0) return null;
  if (!allowedTargets || allowedTargets.length === 0) return queue[queue.length - 1] ?? null;
  for (const item of queue) {
    if (allowedTargets.includes(item.target)) return item;
  }
  return null;
}

export function consumeDeepCreativeHandoff(
  allowedTargets?: readonly DeepCreativeHandoffTarget[],
): DeepCreativeHandoffPayload | null {
  if (typeof window === 'undefined') return null;
  const win = window as HandoffWindow;
  const queue = readHandoffQueue(win);
  if (queue.length === 0) return null;
  const idx =
    allowedTargets && allowedTargets.length > 0
      ? queue.findIndex((item) => allowedTargets.includes(item.target))
      : queue.length - 1;
  if (idx < 0) return null;
  const [matched] = queue.splice(idx, 1);
  writeHandoffQueue(win, queue);
  return matched ?? null;
}

export function dispatchDeepCreativeHandoff(payload: DeepCreativeHandoffPayload): void {
  if (typeof window === 'undefined') return;
  const normalized = normalizeDeepCreativeHandoffPayload(payload);
  if (!normalized) return;
  const win = window as HandoffWindow;
  const queue = readHandoffQueue(win);
  queue.push(normalized);
  writeHandoffQueue(win, queue);
  window.dispatchEvent(
    new CustomEvent<DeepCreativeHandoffPayload>(DEEP_CREATIVE_HANDOFF_EVENT, {
      detail: normalized,
    }),
  );
}

export function subscribeDeepCreativeHandoff(
  handler: (payload: DeepCreativeHandoffPayload) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    const normalized = normalizeDeepCreativeHandoffPayload(detail);
    if (normalized) {
      handler(normalized);
    }
  };
  window.addEventListener(DEEP_CREATIVE_HANDOFF_EVENT, listener);
  return () => {
    window.removeEventListener(DEEP_CREATIVE_HANDOFF_EVENT, listener);
  };
}
