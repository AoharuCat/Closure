/** Proposed shared DTO. Main qualifies all sources; renderer requests confer no authority. */
import { z } from 'zod';
import { sourceRefSchema } from './source-lifecycle';
import { promiseLifecycleActionSchema } from './promise-projection';
import type { SourceRef } from './source-lifecycle';
import type { EpisodeOutline } from './creativeFields/outlineV2SchemaAndHelpers';
import type {
  PromiseBeatKind,
  PromiseEntry,
  PromiseMilestone,
  PromiseMilestoneBeat,
  PromiseOccurrence,
  PromiseRegistry,
} from './creativeFields/promiseRegistry';
import type { PromiseLifecycleAction } from './promise-projection';
import { resolvePromiseLockedFields } from './promiseUnified';
import type { SceneGraph } from './creativeFields/sceneGraph';
import type { PromiseProjectedEntry } from './promise-projection';
import type { PublishedSourceSpan } from './grounded-beat';

export const promiseWorkspaceReadInputSchema = z
  .object({ projectDir: z.string().min(1), expectedSource: sourceRefSchema.optional() })
  .strict();
export const promiseAuthorCommitInputSchema = z
  .object({
    projectDir: z.string().min(1),
    expectedSource: sourceRefSchema,
    actionKey: z.string().min(1).max(256),
    actions: z
      .array(promiseLifecycleActionSchema)
      .min(1)
      .max(128)
      .refine(
        (rows) =>
          rows.every(
            (row) =>
              (row.type === 'add_promise' &&
                !(row.promise.milestones ?? []).some((m) => m.track === 'manuscript_verified')) ||
              row.type === 'set_arrangement' ||
              row.type === 'author_control',
          ),
        'Author workspace cannot create accepted occurrences, verified milestones, or legacy beats',
      ),
  })
  .strict();
export type PromiseWorkspaceReadInput = z.infer<typeof promiseWorkspaceReadInputSchema>;
export type PromiseAuthorCommitInput = z.infer<typeof promiseAuthorCommitInputSchema>;
/** IDs select an actual current accepted occurrence. They carry no path or source grant. */
export const promiseWorkspaceOpenSourceInputSchema = z
  .object({
    projectDir: z.string().min(1),
    expectedSource: sourceRefSchema,
    promiseId: z.string().min(1).max(256),
    occurrenceId: z.string().min(1).max(1024),
  })
  .strict();
export type PromiseWorkspaceOpenSourceInput = z.infer<typeof promiseWorkspaceOpenSourceInputSchema>;
export interface PromiseWorkspaceSourceTarget {
  projectDir: string;
  path: string;
  name: string;
  content: string;
  source: SourceRef;
  span: PublishedSourceSpan['span'];
  reveal: {
    line: number;
    column: number;
    text: string;
    sourceRange: { start: number; end: number };
  };
}
export type PromiseWorkspaceOpenSourceResult =
  { ok: true; target: PromiseWorkspaceSourceTarget } | PromiseWorkspaceFailure;
export interface PromiseAuthorProgress {
  /** Fixed author overview; never a native model H/T/POV grant or whole-line fulfillment certificate. */
  status: 'planning' | 'partial' | 'verified' | 'unknown';
  basisRefs: SourceRef[];
  entries: PromiseProjectedEntry[];
  /** Unified track-separated milestones per visible promise (planned / manuscript_claimed / manuscript_verified). */
  milestonesByPromise?: Record<string, PromiseMilestone[]>;
  gaps: string[];
}
export interface PromiseWorkspaceSnapshot {
  source: SourceRef;
  graph?: SceneGraph;
  episodeOutlines?: EpisodeOutline[];
  promiseRegistry?: PromiseRegistry;
  progress: PromiseAuthorProgress;
}
export interface PromiseWorkspaceFailure {
  ok: false;
  code: string;
  message: string;
  effect: 'none' | 'unknown';
}
export type PromiseWorkspaceReadResult =
  ({ ok: true } & PromiseWorkspaceSnapshot) | PromiseWorkspaceFailure;
export type PromiseAuthorCommitResult =
  | ({
      ok: true;
      status: 'committed';
      receipt: { actionKey: string; proposalId: string; version: number; occurrenceKey: string };
    } & PromiseWorkspaceSnapshot)
  | PromiseWorkspaceFailure;
export interface PromiseWorkspaceDesktopApi {
  read(input: PromiseWorkspaceReadInput): Promise<PromiseWorkspaceReadResult>;
  commit(input: PromiseAuthorCommitInput): Promise<PromiseAuthorCommitResult>;
  openSource?(input: PromiseWorkspaceOpenSourceInput): Promise<PromiseWorkspaceOpenSourceResult>;
}

const LOCKABLE_PROMISE_SCALAR_KEYS = [
  'title',
  'summary',
  'payoffExpectation',
  'importance',
  'notes',
  'volumeId',
  'customTag',
] as const;

const optStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;

function mapMilestoneBeatKind(kind: unknown): PromiseMilestoneBeat {
  if (
    kind === 'plant' ||
    kind === 'hint' ||
    kind === 'advance' ||
    kind === 'payoff' ||
    kind === 'twist'
  ) {
    return kind;
  }
  return kind === 'setback' ? 'twist' : 'advance';
}

function buildEpisodeIndexMap(
  doc: Record<string, unknown> | null | undefined,
): Map<string, number> {
  const map = new Map<string, number>();
  for (const raw of Array.isArray(doc?.episode_outlines) ? doc.episode_outlines : []) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const ep = raw as { id?: unknown; index?: unknown };
    const id = optStr(ep.id);
    if (id && typeof ep.index === 'number' && Number.isInteger(ep.index) && ep.index >= 0) {
      map.set(id, ep.index);
    }
  }
  return map;
}

function upsertMilestones(
  existing: readonly PromiseMilestone[],
  incoming: readonly PromiseMilestone[],
  removedIds: ReadonlySet<string>,
): PromiseMilestone[] {
  const next = existing.filter((m) => !removedIds.has(m.id)).map((m) => ({ ...m }));
  for (const item of incoming) {
    const idx = next.findIndex(
      (m) =>
        m.id === item.id ||
        (m.track === item.track &&
          m.beat === item.beat &&
          (m.episodeId ?? '') === (item.episodeId ?? '') &&
          (m.sceneId ?? '') === (item.sceneId ?? '')),
    );
    if (idx >= 0) next[idx] = { ...next[idx], ...item, id: next[idx].id };
    else next.push(item);
  }
  return next;
}

/**
 * Pure projection syncing unified `PromiseEntry.milestones` from lifecycle actions and
 * post-write `occurrences` across both `full_5axis` and `compact_budgeted` paths.
 */
export function syncPromiseRegistryMilestones(
  registry: PromiseRegistry,
  actions: readonly PromiseLifecycleAction[],
  rawOccurrences: unknown,
  doc: Record<string, unknown> | null | undefined,
  options: { isAutoApply: boolean; nowIso: string },
): PromiseRegistry {
  const epIndex = buildEpisodeIndexMap(doc);
  const incomingByPromise = new Map<string, PromiseMilestone[]>();
  const removedIds = new Set<string>();
  const push = (pid: string, ms: PromiseMilestone) => {
    const list = incomingByPromise.get(pid) ?? [];
    list.push(ms);
    incomingByPromise.set(pid, list);
  };
  const pushBeat = (beat: PromiseRegistry['beats'][number] | undefined) => {
    if (!beat) return;
    const grounding = beat.grounding?.trim();
    const track = beat.groundingRef
      ? 'manuscript_verified'
      : options.isAutoApply || grounding
        ? 'manuscript_claimed'
        : 'planned';
    const chapterIndex = beat.episodeId ? epIndex.get(beat.episodeId) : undefined;
    const summary = beat.note?.trim() || grounding;
    const sourceRef = beat.groundingRef?.sourceRef?.sourceId ?? beat.episodeId;
    push(beat.promiseId, {
      id: beat.id,
      track,
      beat: mapMilestoneBeatKind(beat.kind),
      ...(beat.episodeId ? { episodeId: beat.episodeId } : {}),
      ...(beat.sceneRef ? { sceneId: beat.sceneRef } : {}),
      ...(chapterIndex !== undefined ? { chapterIndex } : {}),
      ...(summary ? { summary } : {}),
      ...(sourceRef ? { sourceRef } : {}),
      recordedAt: beat.created_at ?? options.nowIso,
    });
  };
  for (const action of actions) {
    if (action.type === 'add_promise' && action.firstBeat) {
      const id = action.firstBeat.id ?? `${action.promise.id}::${action.firstBeat.sceneRef}`;
      pushBeat(
        registry.beats.find(
          (b) =>
            b.id === id ||
            (b.promiseId === action.promise.id && b.sceneRef === action.firstBeat!.sceneRef),
        ),
      );
    } else if (action.type === 'add_beat') {
      const id = action.beat.id ?? `${action.beat.promiseId}::${action.beat.sceneRef}`;
      pushBeat(
        registry.beats.find(
          (b) =>
            b.id === id ||
            (b.promiseId === action.beat.promiseId && b.sceneRef === action.beat.sceneRef),
        ),
      );
    } else if (action.type === 'update_beat') {
      pushBeat(registry.beats.find((b) => b.id === action.beatId));
    } else if (action.type === 'remove_beat') {
      removedIds.add(action.beatId);
    } else if (action.type === 'set_arrangement') {
      if (action.next) {
        const chapterIndex = epIndex.get(action.next.episodeId);
        push(action.next.promiseId, {
          id: action.next.id,
          track: 'planned',
          beat: mapMilestoneBeatKind(action.next.kind),
          episodeId: action.next.episodeId,
          ...(action.next.sceneRef ? { sceneId: action.next.sceneRef } : {}),
          ...(chapterIndex !== undefined ? { chapterIndex } : {}),
          ...(action.next.note ? { summary: action.next.note } : {}),
          recordedAt: action.next.created_at ?? options.nowIso,
        });
      } else {
        removedIds.add(action.arrangementId);
      }
    }
  }
  if (Array.isArray(rawOccurrences)) {
    const validIds = new Set(registry.promises.map((p) => p.id));
    for (const raw of rawOccurrences) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const rec = raw as Record<string, unknown>;
      const promiseId = optStr(rec.promiseId);
      if (!promiseId || !validIds.has(promiseId)) continue;
      const beat = mapMilestoneBeatKind(rec.beat ?? rec.kind ?? 'payoff');
      const episodeId = optStr(rec.episodeId);
      const sceneId = optStr(rec.sceneId) ?? optStr(rec.sceneRef);
      const explicitIdx =
        typeof rec.chapterIndex === 'number' &&
        Number.isInteger(rec.chapterIndex) &&
        rec.chapterIndex >= 0
          ? rec.chapterIndex
          : undefined;
      const chapterIndex = explicitIdx ?? (episodeId ? epIndex.get(episodeId) : undefined);
      const verified = registry.beats.find(
        (b) =>
          b.promiseId === promiseId &&
          Boolean(b.groundingRef) &&
          mapMilestoneBeatKind(b.kind) === beat &&
          (!episodeId || b.episodeId === episodeId) &&
          (!sceneId || b.sceneRef === sceneId),
      );
      const summary = optStr(rec.summary) ?? optStr(rec.note) ?? optStr(rec.grounding);
      const sourceRef =
        verified?.groundingRef?.sourceRef?.sourceId ?? optStr(rec.sourceRef) ?? episodeId;
      push(promiseId, {
        id: optStr(rec.id) ?? `occ:${promiseId}:${episodeId ?? sceneId ?? 'unknown'}:${beat}`,
        track: verified ? 'manuscript_verified' : 'manuscript_claimed',
        beat,
        ...(episodeId ? { episodeId } : {}),
        ...(sceneId ? { sceneId } : {}),
        ...(chapterIndex !== undefined ? { chapterIndex } : {}),
        ...(summary ? { summary } : {}),
        ...(sourceRef ? { sourceRef } : {}),
        recordedAt: optStr(rec.recordedAt) ?? options.nowIso,
      });
    }
  }
  if (incomingByPromise.size === 0 && removedIds.size === 0) return registry;
  return {
    ...registry,
    promises: registry.promises.map((entry) => {
      const incoming = incomingByPromise.get(entry.id) ?? [];
      const hasRemoval =
        removedIds.size > 0 && (entry.milestones ?? []).some((m) => removedIds.has(m.id));
      if (incoming.length === 0 && !hasRemoval) return entry;
      return {
        ...entry,
        milestones: upsertMilestones(entry.milestones ?? [], incoming, removedIds),
      };
    }),
  };
}

/**
 * Enforce author-owned `PromiseEntry.lockedFields` during automatic agent writes.
 */
export function enforcePromiseLockedFields(
  prev: PromiseRegistry,
  next: PromiseRegistry,
): PromiseRegistry {
  const prevById = new Map(prev.promises.map((p) => [p.id, p]));
  const nextById = new Map(next.promises.map((p) => [p.id, p]));
  const lockedBeatKinds = new Map<string, Set<PromiseBeatKind>>();
  const lockKind = (pid: string, kind: PromiseBeatKind) => {
    const s = lockedBeatKinds.get(pid) ?? new Set<PromiseBeatKind>();
    s.add(kind);
    lockedBeatKinds.set(pid, s);
  };
  const promises: PromiseEntry[] = next.promises.map((nextEntry) => {
    const prevEntry = prevById.get(nextEntry.id);
    if (!prevEntry) return nextEntry;
    const locked = new Set(resolvePromiseLockedFields(prevEntry));
    if (locked.size === 0) return nextEntry;
    const out: PromiseEntry = { ...nextEntry };
    if (prevEntry.lockedFields !== undefined) out.lockedFields = [...prevEntry.lockedFields];
    for (const k of LOCKABLE_PROMISE_SCALAR_KEYS) {
      if (locked.has(k)) (out as Record<string, unknown>)[k] = prevEntry[k];
    }
    if (locked.has('category') || locked.has('kind')) out.category = prevEntry.category;
    if (locked.has('tags') || locked.has('ratingScope')) out.tags = [...prevEntry.tags];
    if (locked.has('ratingScope')) out.ratingScope = prevEntry.ratingScope;
    if (locked.has('deadlineEpisodeId') || locked.has('deadlineChapterOrder')) {
      out.deadlineEpisodeId = prevEntry.deadlineEpisodeId;
    }
    if (locked.has('status')) {
      out.status = prevEntry.status;
      out.paused = prevEntry.paused;
      out.statusOrigin = prevEntry.statusOrigin;
      if (prevEntry.status !== 'fulfilled') {
        out.resolvedChapter = prevEntry.resolvedChapter;
      }
    }
    if (locked.has('resolvedChapter') || locked.has('resolvedChapterOrder')) {
      out.resolvedChapter = prevEntry.resolvedChapter;
      lockKind(prevEntry.id, 'payoff');
    }
    if (locked.has('plantedChapter') || locked.has('plantedChapterOrder')) {
      lockKind(prevEntry.id, 'plant');
    }
    if (locked.has('milestones')) {
      out.milestones = prevEntry.milestones ? [...prevEntry.milestones] : undefined;
    } else if (lockedBeatKinds.has(prevEntry.id)) {
      const kinds = lockedBeatKinds.get(prevEntry.id)!;
      if (prevEntry.milestones !== undefined || out.milestones !== undefined) {
        out.milestones = [
          ...(prevEntry.milestones ?? []).filter((m) => kinds.has(m.beat as PromiseBeatKind)),
          ...(out.milestones ?? []).filter((m) => !kinds.has(m.beat as PromiseBeatKind)),
        ];
      }
    }
    return out;
  });
  const reinstated = new Set<string>();
  for (const prevEntry of prev.promises) {
    if (!nextById.has(prevEntry.id) && resolvePromiseLockedFields(prevEntry).length > 0) {
      promises.push(prevEntry);
      reinstated.add(prevEntry.id);
    }
  }
  let beats = next.beats;
  if (lockedBeatKinds.size > 0 || reinstated.size > 0) {
    beats = next.beats.filter((b) => !lockedBeatKinds.get(b.promiseId)?.has(b.kind));
    for (const pb of prev.beats) {
      if (reinstated.has(pb.promiseId) || lockedBeatKinds.get(pb.promiseId)?.has(pb.kind)) {
        beats.push(pb);
      }
    }
  }
  return { ...next, promises, beats };
}

/** Merge accepted published occurrences into unified milestones as `manuscript_verified` (deduplicated). */
export function mergeAcceptedOccurrencesIntoMilestones(
  base: readonly PromiseMilestone[],
  accepted: readonly PromiseOccurrence[],
  episodeIndexById: ReadonlyMap<string, number>,
): PromiseMilestone[] {
  const out = base.map((m) => ({ ...m }));
  const seenIds = new Set(out.map((m) => m.id));
  const seenComposite = new Set(
    out.map((m) => `${m.track}|${m.beat}|${m.episodeId ?? ''}|${m.sceneId ?? ''}`),
  );
  for (const occ of accepted) {
    const beat = mapMilestoneBeatKind(occ.kind);
    const compKey = `manuscript_verified|${beat}|${occ.episodeId}|${occ.sceneRef ?? ''}`;
    if (seenIds.has(occ.id) || seenComposite.has(compKey)) continue;
    seenIds.add(occ.id);
    seenComposite.add(compKey);
    const chapterIndex = episodeIndexById.get(occ.episodeId);
    out.push({
      id: occ.id,
      track: 'manuscript_verified',
      beat,
      episodeId: occ.episodeId,
      ...(occ.sceneRef ? { sceneId: occ.sceneRef } : {}),
      ...(chapterIndex !== undefined ? { chapterIndex } : {}),
      ...(occ.note ? { summary: occ.note } : {}),
      ...(occ.groundingRef?.sourceRef?.sourceId
        ? { sourceRef: occ.groundingRef.sourceRef.sourceId }
        : {}),
      ...(occ.created_at ? { recordedAt: occ.created_at } : {}),
    });
  }
  return out;
}
