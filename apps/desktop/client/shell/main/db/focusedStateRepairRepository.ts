import { createHash } from 'node:crypto';
import type {
  WorldPatch,
  WorldPatchAxis,
  WorldPatchInput,
  WorldPatchOp,
  WorldSlice,
  WorldSubject,
} from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import {
  decodeEpistemicMetaJson,
  encodeEpistemicMetaJson,
} from '@closure/storage-engine/db/worldPatchEpistemicCodec';
import {
  insertWorldSlice,
  listWorldSlices,
  listWorldSubjects,
  readWorldSourceProjection,
  type WorldSourceProjection,
} from './worldStateRepository';

export interface FocusedRepairChapterSlice extends WorldSlice {
  readonly patches: readonly WorldPatch[];
}

export interface FocusedRepairChapterSnapshot {
  readonly projectId: string;
  readonly episodeId: string;
  readonly worldSourceSha256: string;
  readonly chapterSlices: readonly FocusedRepairChapterSlice[];
  readonly subjects: readonly WorldSubject[];
  readonly historyPatchesBySubject: ReadonlyMap<string, readonly WorldPatch[]>;
}

export interface FocusedRepairSliceEdit {
  readonly slice: Omit<WorldSlice, 'projectId'>;
  readonly amendmentPatches: readonly WorldPatchInput[];
  readonly subjects?: readonly WorldSubject[];
}

export interface FocusedRepairStoredAmendmentPatch {
  readonly id: string;
  readonly patch: WorldPatchInput;
}

export interface FocusedRepairTouchedSliceSnapshot {
  readonly sliceId: string;
  readonly sliceExistedBefore: boolean;
  readonly slice: Omit<WorldSlice, 'projectId'>;
  readonly previousAmendmentPatches: readonly FocusedRepairStoredAmendmentPatch[];
}

export type FocusedRepairCommitTxResult =
  | {
      readonly ok: true;
      readonly beforeWorldSha256: string;
      readonly afterWorldSha256: string;
      readonly appliedCount: number;
      readonly affectedSubjectIds: readonly string[];
      readonly primarySliceT: number;
      readonly touchedSlicesSnapshot: readonly FocusedRepairTouchedSliceSnapshot[];
    }
  | {
      readonly ok: false;
      readonly code: 'cas_conflict';
      readonly currentWorldSha256: string;
    };

export type FocusedRepairUndoTxResult =
  | {
      readonly ok: true;
      readonly restoredWorldSha256: string;
    }
  | {
      readonly ok: false;
      readonly code: 'undo_cas_conflict';
      readonly currentWorldSha256: string;
    };

type AnyRow = Record<string, unknown>;

function serializeCanonical(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => serializeCanonical(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${serializeCanonical(v)}`).join(',')}}`;
}

/** Deterministic SHA-256 aligned with `nativeChapterWorldSource(readWorldSourceProjection(projectId)).valueSha256`. */
export function computeWorldSourceSha256(projection: WorldSourceProjection): string {
  const normalized = JSON.parse(JSON.stringify(projection)) as unknown;
  return createHash('sha256').update(serializeCanonical(normalized)).digest('hex');
}

export function readLiveWorldSourceSha256(projectId: string): string {
  return computeWorldSourceSha256(readWorldSourceProjection(projectId));
}

function amendmentKey(patch: Pick<WorldPatchInput, 'subjectId' | 'path' | 'axis'>): string {
  return `${patch.subjectId}\u0000${patch.path}\u0000${patch.axis}`;
}

function parsePatchValue(raw: string | null): unknown {
  if (raw == null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function rowToStoredAmendment(row: AnyRow): FocusedRepairStoredAmendmentPatch {
  const value = parsePatchValue(row.value as string | null);
  const epistemicMeta = decodeEpistemicMetaJson(row.epistemic_meta_json);
  return {
    id: row.id as string,
    patch: {
      subjectId: row.subject_id as string,
      path: row.path as string,
      op: row.op as WorldPatchOp,
      ...(value !== undefined ? { value } : {}),
      axis: row.axis as WorldPatchAxis,
      ...(row.summary != null ? { summary: row.summary as string } : {}),
      ...(row.evidence_scene_id != null
        ? { evidenceSceneId: row.evidence_scene_id as string }
        : {}),
      ...(epistemicMeta !== undefined ? { epistemicMeta } : {}),
    },
  };
}

function readExistingSliceRow(
  projectId: string,
  sliceId: string,
): Omit<WorldSlice, 'projectId'> | undefined {
  const db = getDb();
  const row = db
    .prepare(
      'SELECT id, story_time, kind, title, summary, episode_id FROM closure_world_slice WHERE project_id = ? AND id = ?',
    )
    .get(projectId, sliceId) as AnyRow | undefined;
  if (!row) return undefined;
  return {
    id: row.id as string,
    storyTime: row.story_time as number,
    kind: (row.kind as string | null) ?? undefined,
    title: row.title as string,
    summary: (row.summary as string | null) ?? undefined,
    episodeId: (row.episode_id as string | null) ?? undefined,
  };
}

function readExistingSliceAmendments(
  projectId: string,
  sliceId: string,
): FocusedRepairStoredAmendmentPatch[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, subject_id, path, op, value, axis, summary, evidence_scene_id, epistemic_meta_json
       FROM closure_world_patch
       WHERE project_id = ? AND slice_id = ? AND source = 'amendment'
       ORDER BY rowid ASC`,
    )
    .all(projectId, sliceId) as AnyRow[];
  return rows.map(rowToStoredAmendment);
}

/** Read a single-transaction chapter snapshot for in-memory dry-run and CAS anchoring. */
export function readFocusedRepairChapterSnapshot(
  projectId: string,
  episodeId: string,
  _targetAxes?: readonly WorldPatchAxis[],
): FocusedRepairChapterSnapshot {
  const db = getDb();
  return db.transaction(() => {
    const projection = readWorldSourceProjection(projectId);
    const worldSourceSha256 = computeWorldSourceSha256(projection);
    const rawSlices = listWorldSlices(projectId, { episodeId, withPatches: true });
    const chapterSlices: FocusedRepairChapterSlice[] = rawSlices.map((slice) => ({
      ...slice,
      patches: slice.patches ?? [],
    }));
    const subjects = listWorldSubjects(projectId);
    const historyMap = new Map<string, WorldPatch[]>();
    for (const patch of projection.patches) {
      let list = historyMap.get(patch.subjectId);
      if (!list) {
        list = [];
        historyMap.set(patch.subjectId, list);
      }
      list.push(patch);
    }
    return {
      projectId,
      episodeId,
      worldSourceSha256,
      chapterSlices,
      subjects,
      historyPatchesBySubject: historyMap,
    };
  })();
}

/** Atomically verify CAS world hash and write only the `amendment` overlay layer for touched slices. */
export function commitFocusedRepairAmendmentsTx(input: {
  readonly projectId: string;
  readonly episodeId: string;
  readonly expectedBaseWorldSha256: string;
  readonly sliceEdits: readonly FocusedRepairSliceEdit[];
}): FocusedRepairCommitTxResult {
  const db = getDb();
  return db.transaction((): FocusedRepairCommitTxResult => {
    const liveWorldSha256 = readLiveWorldSourceSha256(input.projectId);
    if (liveWorldSha256 !== input.expectedBaseWorldSha256) {
      return {
        ok: false,
        code: 'cas_conflict',
        currentWorldSha256: liveWorldSha256,
      };
    }

    const touchedSlicesSnapshot: FocusedRepairTouchedSliceSnapshot[] = [];
    const affectedSubjectSet = new Set<string>();
    let appliedCount = 0;
    let primarySliceT = 0;

    for (const edit of input.sliceEdits) {
      const existingSlice = readExistingSliceRow(input.projectId, edit.slice.id);
      const previousAmendmentPatches = readExistingSliceAmendments(input.projectId, edit.slice.id);
      const targetSlice: Omit<WorldSlice, 'projectId'> = existingSlice
        ? { ...existingSlice, episodeId: existingSlice.episodeId ?? input.episodeId }
        : { ...edit.slice, episodeId: edit.slice.episodeId ?? input.episodeId };

      touchedSlicesSnapshot.push({
        sliceId: edit.slice.id,
        sliceExistedBefore: existingSlice !== undefined,
        slice: existingSlice ?? targetSlice,
        previousAmendmentPatches,
      });

      const incomingKeys = new Set(edit.amendmentPatches.map((p) => amendmentKey(p)));
      const preserved = previousAmendmentPatches
        .filter((entry) => !incomingKeys.has(amendmentKey(entry.patch)))
        .map((entry) => entry.patch);
      const mergedAmendments: WorldPatchInput[] = [...preserved, ...edit.amendmentPatches];

      insertWorldSlice(
        input.projectId,
        targetSlice,
        mergedAmendments,
        [...(edit.subjects ?? [])],
        'amendment',
        false,
      );

      if (appliedCount === 0 || targetSlice.storyTime < primarySliceT) {
        primarySliceT = targetSlice.storyTime;
      }
      for (const patch of edit.amendmentPatches) {
        affectedSubjectSet.add(patch.subjectId);
        appliedCount += 1;
      }
    }

    const afterWorldSha256 = readLiveWorldSourceSha256(input.projectId);
    return {
      ok: true,
      beforeWorldSha256: liveWorldSha256,
      afterWorldSha256,
      appliedCount,
      affectedSubjectIds: [...affectedSubjectSet],
      primarySliceT,
      touchedSlicesSnapshot,
    };
  })();
}

/** Atomically verify post-commit CAS hash and restore prior `amendment` overlay without touching `derived` rows. */
export function undoFocusedRepairAmendmentsTx(input: {
  readonly projectId: string;
  readonly expectedAfterWorldSha256: string;
  readonly touchedSlicesSnapshot: readonly FocusedRepairTouchedSliceSnapshot[];
}): FocusedRepairUndoTxResult {
  const db = getDb();
  return db.transaction((): FocusedRepairUndoTxResult => {
    const liveWorldSha256 = readLiveWorldSourceSha256(input.projectId);
    if (liveWorldSha256 !== input.expectedAfterWorldSha256) {
      return {
        ok: false,
        code: 'undo_cas_conflict',
        currentWorldSha256: liveWorldSha256,
      };
    }

    const insertExactAmendment = db.prepare(
      `INSERT INTO closure_world_patch
         (id, slice_id, project_id, subject_id, path, op, value, axis, source, summary, evidence_scene_id, epistemic_meta_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'amendment', ?, ?, ?)`,
    );
    const countSlicePatches = db.prepare(
      'SELECT COUNT(*) AS cnt FROM closure_world_patch WHERE project_id = ? AND slice_id = ?',
    );
    const deleteEmptySlice = db.prepare(
      'DELETE FROM closure_world_slice WHERE project_id = ? AND id = ?',
    );

    for (const snap of input.touchedSlicesSnapshot) {
      // Clear current amendment rows and invalidate checkpoints, chapter summaries, and SDK-NWM.
      insertWorldSlice(input.projectId, snap.slice, [], [], 'amendment', false);

      for (const prev of snap.previousAmendmentPatches) {
        insertExactAmendment.run(
          prev.id,
          snap.sliceId,
          input.projectId,
          prev.patch.subjectId,
          prev.patch.path,
          prev.patch.op,
          prev.patch.value !== undefined ? JSON.stringify(prev.patch.value) : null,
          prev.patch.axis,
          prev.patch.summary ?? null,
          prev.patch.evidenceSceneId ?? null,
          encodeEpistemicMetaJson(prev.patch.epistemicMeta),
        );
      }

      if (!snap.sliceExistedBefore) {
        const remaining = countSlicePatches.get(input.projectId, snap.sliceId) as { cnt: number };
        if (remaining.cnt === 0) {
          deleteEmptySlice.run(input.projectId, snap.sliceId);
        }
      }
    }

    const restoredWorldSha256 = readLiveWorldSourceSha256(input.projectId);
    return {
      ok: true,
      restoredWorldSha256,
    };
  })();
}
