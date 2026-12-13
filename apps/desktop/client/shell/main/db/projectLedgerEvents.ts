import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  doesEffectiveRatingTrackAllowAdult,
  type EffectiveRatingTrack,
  type RatingScope,
} from '@closure/shared-contracts';

export type LedgerActor = 'author' | 'ai' | 'system';

export type LedgerEntityKind =
  | 'chapter_archive'
  | 'temporal_fact'
  | 'knowledge_event'
  | 'foreshadow'
  | 'volume_retrospective';

export interface LedgerEventInput {
  readonly eventId?: string;
  readonly projectId: string;
  readonly entityKind: LedgerEntityKind;
  readonly entityId: string;
  readonly chapterId?: string | null;
  readonly chapterOrder?: number | null;
  readonly actor: LedgerActor;
  readonly opType: string;
  readonly ratingScope?: RatingScope;
  readonly payload: Record<string, unknown>;
  readonly createdAtMs?: number;
}

export interface LedgerEventRecord {
  readonly eventSeq: number;
  readonly eventId: string;
  readonly projectId: string;
  readonly entityKind: LedgerEntityKind;
  readonly entityId: string;
  readonly chapterId: string | null;
  readonly chapterOrder: number | null;
  readonly actor: LedgerActor;
  readonly opType: string;
  readonly ratingScope: RatingScope;
  readonly payload: Record<string, unknown>;
  readonly createdAtMs: number;
}

export const CHAPTER_ARCHIVE_LOCKABLE_FIELDS = [
  'title',
  'summaryText',
  'authorNotes',
  'volumeId',
  'wordCount',
] as const;

export type ChapterArchiveLockableField = (typeof CHAPTER_ARCHIVE_LOCKABLE_FIELDS)[number];

export interface ChapterArchiveAiSuggestion {
  readonly field: ChapterArchiveLockableField;
  readonly value: string | number | null;
  readonly proposedAtMs: number;
  readonly rationale?: string;
}

export interface ChapterArchiveRecord {
  readonly chapterId: string;
  readonly projectId: string;
  readonly chapterOrder: number;
  readonly volumeId: string | null;
  readonly ratingScope: RatingScope;
  readonly title: string;
  readonly summaryText: string;
  readonly authorNotes: string;
  readonly wordCount: number;
  readonly lockedFields: readonly ChapterArchiveLockableField[];
  readonly aiSuggestions: Readonly<
    Partial<Record<ChapterArchiveLockableField, ChapterArchiveAiSuggestion>>
  >;
  readonly revision: number;
  readonly updatedBy: LedgerActor;
  readonly updatedAtMs: number;
}

export interface UpsertChapterArchiveAuthorInput {
  readonly projectId: string;
  readonly chapterId: string;
  readonly chapterOrder: number;
  readonly volumeId?: string | null;
  readonly ratingScope?: RatingScope;
  readonly title?: string;
  readonly summaryText?: string;
  readonly authorNotes?: string;
  readonly wordCount?: number;
  readonly lockFields?: readonly ChapterArchiveLockableField[];
  readonly unlockFields?: readonly ChapterArchiveLockableField[];
  readonly nowMs?: number;
}

export interface ProposeChapterArchiveAiInput {
  readonly projectId: string;
  readonly chapterId: string;
  readonly chapterOrder?: number;
  readonly ratingScope?: RatingScope;
  readonly patch: Partial<{
    title: string;
    summaryText: string;
    authorNotes: string;
    volumeId: string | null;
    wordCount: number;
  }>;
  readonly rationale?: string;
  readonly nowMs?: number;
}

export interface ProposeChapterArchiveAiResult {
  readonly acceptedSuggestionFields: ChapterArchiveLockableField[];
  readonly blockedLockedFields: ChapterArchiveLockableField[];
  readonly archive: ChapterArchiveRecord;
}

export interface ReplayLedgerOptions {
  readonly projectId: string;
  readonly entityKind?: LedgerEntityKind;
  readonly entityId?: string;
  readonly chapterTimeHorizon?: number;
  readonly targetTrack?: EffectiveRatingTrack;
  readonly ratingScope?: RatingScope;
  readonly sinceSeq?: number;
}

function normalizeRatingScope(scope?: RatingScope): RatingScope {
  return scope === 'adult_only' ? 'adult_only' : 'general';
}

export function resolveAllowedRatingScopes(options?: {
  targetTrack?: EffectiveRatingTrack;
  ratingScope?: RatingScope;
}): readonly RatingScope[] {
  if (options?.targetTrack !== undefined) {
    return doesEffectiveRatingTrackAllowAdult(options.targetTrack)
      ? ['general', 'adult_only']
      : ['general'];
  }
  if (options?.ratingScope === 'adult_only') {
    return ['general', 'adult_only'];
  }
  return ['general'];
}

function parseJsonObject<T extends Record<string, unknown>>(
  raw: string | null | undefined,
  fallback: T,
): T {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as T)
      : fallback;
  } catch {
    return fallback;
  }
}

function parseLockedFields(raw: string | null | undefined): ChapterArchiveLockableField[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const allowed = new Set<string>(CHAPTER_ARCHIVE_LOCKABLE_FIELDS);
    return [
      ...new Set(
        parsed.filter(
          (v): v is ChapterArchiveLockableField => typeof v === 'string' && allowed.has(v),
        ),
      ),
    ];
  } catch {
    return [];
  }
}

function rowToArchive(row: Record<string, unknown>): ChapterArchiveRecord {
  return {
    chapterId: String(row.chapter_id),
    projectId: String(row.project_id),
    chapterOrder: Number(row.chapter_order),
    volumeId: row.volume_id == null ? null : String(row.volume_id),
    ratingScope: normalizeRatingScope(row.rating_scope as RatingScope),
    title: String(row.title ?? ''),
    summaryText: String(row.summary_text ?? ''),
    authorNotes: String(row.author_notes ?? ''),
    wordCount: Number(row.word_count ?? 0),
    lockedFields: parseLockedFields(row.locked_fields_json as string | undefined),
    aiSuggestions: parseJsonObject<
      Partial<Record<ChapterArchiveLockableField, ChapterArchiveAiSuggestion>>
    >(row.ai_suggestions_json as string | undefined, {}),
    revision: Number(row.revision ?? 1),
    updatedBy: (row.updated_by as LedgerActor) ?? 'author',
    updatedAtMs: Number(row.updated_at_ms ?? 0),
  };
}

/**
 * Append an immutable event to `.closure/project.sqlite` (`project_ledger_events`).
 */
export function appendLedgerEvent(
  db: Database.Database,
  input: LedgerEventInput,
): LedgerEventRecord {
  const eventId = input.eventId?.trim() || `evt_${randomUUID()}`;
  const createdAtMs = input.createdAtMs ?? Date.now();
  const ratingScope = normalizeRatingScope(input.ratingScope);
  const payloadJson = JSON.stringify(input.payload);
  const res = db
    .prepare(
      `INSERT INTO project_ledger_events (
         event_id, project_id, entity_kind, entity_id, chapter_id, chapter_order,
         actor, op_type, rating_scope, payload_json, created_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      eventId,
      input.projectId,
      input.entityKind,
      input.entityId,
      input.chapterId ?? null,
      input.chapterOrder ?? null,
      input.actor,
      input.opType,
      ratingScope,
      payloadJson,
      createdAtMs,
    );

  return {
    eventSeq: Number(res.lastInsertRowid),
    eventId,
    projectId: input.projectId,
    entityKind: input.entityKind,
    entityId: input.entityId,
    chapterId: input.chapterId ?? null,
    chapterOrder: input.chapterOrder ?? null,
    actor: input.actor,
    opType: input.opType,
    ratingScope,
    payload: input.payload,
    createdAtMs,
  };
}

/**
 * Read append-only ledger events in strict causal order (`event_seq ASC`) with
 * `chapterTimeHorizon` anti-spoiler filtering and dual-track `ratingScope` fail-closed isolation.
 */
export function replayLedgerEvents(
  db: Database.Database,
  options: ReplayLedgerOptions,
): LedgerEventRecord[] {
  const allowedScopes = resolveAllowedRatingScopes(options);
  const clauses: string[] = ['project_id = ?'];
  const params: unknown[] = [options.projectId];

  if (options.entityKind) {
    clauses.push('entity_kind = ?');
    params.push(options.entityKind);
  }
  if (options.entityId) {
    clauses.push('entity_id = ?');
    params.push(options.entityId);
  }
  if (options.sinceSeq !== undefined) {
    clauses.push('event_seq > ?');
    params.push(options.sinceSeq);
  }
  if (options.chapterTimeHorizon !== undefined) {
    clauses.push('(chapter_order IS NULL OR chapter_order <= ?)');
    params.push(options.chapterTimeHorizon);
  }
  if (allowedScopes.length === 1) {
    clauses.push('rating_scope = ?');
    params.push(allowedScopes[0]);
  }

  const rows = db
    .prepare(
      `SELECT event_seq, event_id, project_id, entity_kind, entity_id, chapter_id,
              chapter_order, actor, op_type, rating_scope, payload_json, created_at_ms
       FROM project_ledger_events
       WHERE ${clauses.join(' AND ')}
       ORDER BY event_seq ASC`,
    )
    .all(...params) as Array<Record<string, unknown>>;

  return rows.map((row) => ({
    eventSeq: Number(row.event_seq),
    eventId: String(row.event_id),
    projectId: String(row.project_id),
    entityKind: row.entity_kind as LedgerEntityKind,
    entityId: String(row.entity_id),
    chapterId: row.chapter_id == null ? null : String(row.chapter_id),
    chapterOrder: row.chapter_order == null ? null : Number(row.chapter_order),
    actor: row.actor as LedgerActor,
    opType: String(row.op_type),
    ratingScope: normalizeRatingScope(row.rating_scope as RatingScope),
    payload: parseJsonObject<Record<string, unknown>>(row.payload_json as string | undefined, {}),
    createdAtMs: Number(row.created_at_ms),
  }));
}

/**
 * Author-first chapter archive upsert:
 * - Author writes directly update authoritative archive fields and clear stale AI suggestions for written fields;
 * - Author may lock/unlock specific fields (`lockedFields`);
 * - Records an immutable event into `project_ledger_events` in the same SQLite transaction.
 */
export function upsertChapterArchiveByAuthor(
  db: Database.Database,
  input: UpsertChapterArchiveAuthorInput,
): ChapterArchiveRecord {
  const now = input.nowMs ?? Date.now();
  const tx = db.transaction((): ChapterArchiveRecord => {
    const existingRow = db
      .prepare('SELECT * FROM project_chapter_archives WHERE chapter_id = ?')
      .get(input.chapterId) as Record<string, unknown> | undefined;
    const prev = existingRow ? rowToArchive(existingRow) : null;

    const lockedSet = new Set<ChapterArchiveLockableField>(prev?.lockedFields ?? []);
    for (const f of input.lockFields ?? []) lockedSet.add(f);
    for (const f of input.unlockFields ?? []) lockedSet.delete(f);

    const nextSuggestions: Partial<
      Record<ChapterArchiveLockableField, ChapterArchiveAiSuggestion>
    > = {
      ...(prev?.aiSuggestions ?? {}),
    };
    const clearedFields: ChapterArchiveLockableField[] = [];
    if (input.title !== undefined) {
      delete nextSuggestions.title;
      clearedFields.push('title');
    }
    if (input.summaryText !== undefined) {
      delete nextSuggestions.summaryText;
      clearedFields.push('summaryText');
    }
    if (input.authorNotes !== undefined) {
      delete nextSuggestions.authorNotes;
      clearedFields.push('authorNotes');
    }
    if (input.volumeId !== undefined) {
      delete nextSuggestions.volumeId;
      clearedFields.push('volumeId');
    }
    if (input.wordCount !== undefined) {
      delete nextSuggestions.wordCount;
      clearedFields.push('wordCount');
    }

    const next: ChapterArchiveRecord = {
      chapterId: input.chapterId,
      projectId: input.projectId,
      chapterOrder: input.chapterOrder,
      volumeId: input.volumeId !== undefined ? input.volumeId : (prev?.volumeId ?? null),
      ratingScope: normalizeRatingScope(input.ratingScope ?? prev?.ratingScope),
      title: input.title !== undefined ? input.title : (prev?.title ?? ''),
      summaryText: input.summaryText !== undefined ? input.summaryText : (prev?.summaryText ?? ''),
      authorNotes: input.authorNotes !== undefined ? input.authorNotes : (prev?.authorNotes ?? ''),
      wordCount: input.wordCount !== undefined ? input.wordCount : (prev?.wordCount ?? 0),
      lockedFields: [...lockedSet].sort(),
      aiSuggestions: nextSuggestions,
      revision: (prev?.revision ?? 0) + 1,
      updatedBy: 'author',
      updatedAtMs: now,
    };

    db.prepare(
      `INSERT INTO project_chapter_archives (
         chapter_id, project_id, chapter_order, volume_id, rating_scope, title,
         summary_text, author_notes, word_count, locked_fields_json, ai_suggestions_json,
         revision, updated_by, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(chapter_id) DO UPDATE SET
         project_id = excluded.project_id,
         chapter_order = excluded.chapter_order,
         volume_id = excluded.volume_id,
         rating_scope = excluded.rating_scope,
         title = excluded.title,
         summary_text = excluded.summary_text,
         author_notes = excluded.author_notes,
         word_count = excluded.word_count,
         locked_fields_json = excluded.locked_fields_json,
         ai_suggestions_json = excluded.ai_suggestions_json,
         revision = excluded.revision,
         updated_by = excluded.updated_by,
         updated_at_ms = excluded.updated_at_ms`,
    ).run(
      next.chapterId,
      next.projectId,
      next.chapterOrder,
      next.volumeId,
      next.ratingScope,
      next.title,
      next.summaryText,
      next.authorNotes,
      next.wordCount,
      JSON.stringify(next.lockedFields),
      JSON.stringify(next.aiSuggestions),
      next.revision,
      next.updatedBy,
      next.updatedAtMs,
    );

    appendLedgerEvent(db, {
      projectId: next.projectId,
      entityKind: 'chapter_archive',
      entityId: next.chapterId,
      chapterId: next.chapterId,
      chapterOrder: next.chapterOrder,
      actor: 'author',
      opType: prev ? 'chapter_archive.author_update' : 'chapter_archive.author_create',
      ratingScope: next.ratingScope,
      payload: {
        chapterOrder: next.chapterOrder,
        volumeId: next.volumeId,
        title: next.title,
        summaryText: next.summaryText,
        authorNotes: next.authorNotes,
        wordCount: next.wordCount,
        lockedFields: next.lockedFields,
        clearedFields,
        revision: next.revision,
      },
      createdAtMs: now,
    });

    return next;
  });

  return tx();
}

/**
 * AI-suggest-only chapter archive path:
 * - AI NEVER overwrites authoritative author fields directly;
 * - AI NEVER queues or mutates any field listed in `lockedFields` (returned in `blockedLockedFields`);
 * - Unlocked fields are stored strictly in `aiSuggestions` pending author acceptance.
 */
export function proposeChapterArchiveByAi(
  db: Database.Database,
  input: ProposeChapterArchiveAiInput,
): ProposeChapterArchiveAiResult {
  const now = input.nowMs ?? Date.now();
  const tx = db.transaction((): ProposeChapterArchiveAiResult => {
    const existingRow = db
      .prepare('SELECT * FROM project_chapter_archives WHERE chapter_id = ?')
      .get(input.chapterId) as Record<string, unknown> | undefined;
    const prev: ChapterArchiveRecord = existingRow
      ? rowToArchive(existingRow)
      : {
          chapterId: input.chapterId,
          projectId: input.projectId,
          chapterOrder: input.chapterOrder ?? 0,
          volumeId: null,
          ratingScope: normalizeRatingScope(input.ratingScope),
          title: '',
          summaryText: '',
          authorNotes: '',
          wordCount: 0,
          lockedFields: [],
          aiSuggestions: {},
          revision: 0,
          updatedBy: 'ai',
          updatedAtMs: now,
        };

    const lockedSet = new Set<ChapterArchiveLockableField>(prev.lockedFields);
    const acceptedSuggestionFields: ChapterArchiveLockableField[] = [];
    const blockedLockedFields: ChapterArchiveLockableField[] = [];
    const nextSuggestions: Partial<
      Record<ChapterArchiveLockableField, ChapterArchiveAiSuggestion>
    > = {
      ...prev.aiSuggestions,
    };

    for (const field of CHAPTER_ARCHIVE_LOCKABLE_FIELDS) {
      if (!(field in input.patch) || input.patch[field] === undefined) continue;
      if (lockedSet.has(field)) {
        blockedLockedFields.push(field);
        continue;
      }
      nextSuggestions[field] = {
        field,
        value: input.patch[field] as string | number | null,
        proposedAtMs: now,
        ...(input.rationale ? { rationale: input.rationale } : {}),
      };
      acceptedSuggestionFields.push(field);
    }

    const next: ChapterArchiveRecord = {
      ...prev,
      aiSuggestions: nextSuggestions,
      revision: prev.revision + (acceptedSuggestionFields.length > 0 || !existingRow ? 1 : 0),
      updatedBy: acceptedSuggestionFields.length > 0 ? 'ai' : prev.updatedBy,
      updatedAtMs: acceptedSuggestionFields.length > 0 ? now : prev.updatedAtMs,
    };

    if (!existingRow || acceptedSuggestionFields.length > 0) {
      db.prepare(
        `INSERT INTO project_chapter_archives (
           chapter_id, project_id, chapter_order, volume_id, rating_scope, title,
           summary_text, author_notes, word_count, locked_fields_json, ai_suggestions_json,
           revision, updated_by, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chapter_id) DO UPDATE SET
           ai_suggestions_json = excluded.ai_suggestions_json,
           revision = excluded.revision,
           updated_by = excluded.updated_by,
           updated_at_ms = excluded.updated_at_ms`,
      ).run(
        next.chapterId,
        next.projectId,
        next.chapterOrder,
        next.volumeId,
        next.ratingScope,
        next.title,
        next.summaryText,
        next.authorNotes,
        next.wordCount,
        JSON.stringify(next.lockedFields),
        JSON.stringify(next.aiSuggestions),
        next.revision,
        next.updatedBy,
        next.updatedAtMs,
      );

      appendLedgerEvent(db, {
        projectId: next.projectId,
        entityKind: 'chapter_archive',
        entityId: next.chapterId,
        chapterId: next.chapterId,
        chapterOrder: next.chapterOrder,
        actor: 'ai',
        opType: 'chapter_archive.ai_suggest',
        ratingScope: next.ratingScope,
        payload: {
          acceptedSuggestionFields,
          blockedLockedFields,
          suggestions: acceptedSuggestionFields.map((f) => nextSuggestions[f]),
        },
        createdAtMs: now,
      });
    }

    return { acceptedSuggestionFields, blockedLockedFields, archive: next };
  });

  return tx();
}

export function getChapterArchive(
  db: Database.Database,
  chapterId: string,
  options?: { projectId?: string; targetTrack?: EffectiveRatingTrack; ratingScope?: RatingScope },
): ChapterArchiveRecord | null {
  const row = options?.projectId
    ? (db
        .prepare('SELECT * FROM project_chapter_archives WHERE chapter_id = ? AND project_id = ?')
        .get(chapterId, options.projectId) as Record<string, unknown> | undefined)
    : (db.prepare('SELECT * FROM project_chapter_archives WHERE chapter_id = ?').get(chapterId) as
        | Record<string, unknown>
        | undefined);
  if (!row) return null;
  const archive = rowToArchive(row);
  const allowed = resolveAllowedRatingScopes(options);
  if (!allowed.includes(archive.ratingScope)) return null;
  return archive;
}

export function listChapterArchives(
  db: Database.Database,
  options: {
    projectId: string;
    volumeId?: string;
    chapterTimeHorizon?: number;
    targetTrack?: EffectiveRatingTrack;
    ratingScope?: RatingScope;
  },
): ChapterArchiveRecord[] {
  const allowedScopes = resolveAllowedRatingScopes(options);
  const clauses = ['project_id = ?'];
  const params: unknown[] = [options.projectId];
  if (options.volumeId !== undefined) {
    clauses.push('volume_id = ?');
    params.push(options.volumeId);
  }
  if (options.chapterTimeHorizon !== undefined) {
    clauses.push('chapter_order <= ?');
    params.push(options.chapterTimeHorizon);
  }
  if (allowedScopes.length === 1) {
    clauses.push('rating_scope = ?');
    params.push(allowedScopes[0]);
  }
  const rows = db
    .prepare(
      `SELECT * FROM project_chapter_archives
       WHERE ${clauses.join(' AND ')}
       ORDER BY chapter_order ASC, chapter_id ASC`,
    )
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map(rowToArchive);
}

/**
 * Deterministic event replay: reconstructs chapter archive snapshots purely from
 * `project_ledger_events` up to optional `chapterTimeHorizon` & `ratingScope`.
 */
export function replayChapterArchivesFromEvents(
  db: Database.Database,
  options: ReplayLedgerOptions,
): Map<string, ChapterArchiveRecord> {
  const events = replayLedgerEvents(db, { ...options, entityKind: 'chapter_archive' });
  const state = new Map<string, ChapterArchiveRecord>();

  for (const ev of events) {
    const prev = state.get(ev.entityId);
    if (
      ev.opType === 'chapter_archive.author_create' ||
      ev.opType === 'chapter_archive.author_update'
    ) {
      const p = ev.payload;
      const locked = Array.isArray(p.lockedFields)
        ? p.lockedFields.filter(
            (f): f is ChapterArchiveLockableField =>
              typeof f === 'string' &&
              (CHAPTER_ARCHIVE_LOCKABLE_FIELDS as readonly string[]).includes(f),
          )
        : (prev?.lockedFields ?? []);
      const nextSuggestions: Partial<
        Record<ChapterArchiveLockableField, ChapterArchiveAiSuggestion>
      > = {
        ...(prev?.aiSuggestions ?? {}),
      };
      if (Array.isArray(p.clearedFields)) {
        for (const field of p.clearedFields) {
          if (
            typeof field === 'string' &&
            (CHAPTER_ARCHIVE_LOCKABLE_FIELDS as readonly string[]).includes(field)
          ) {
            delete nextSuggestions[field as ChapterArchiveLockableField];
          }
        }
      }
      state.set(ev.entityId, {
        chapterId: ev.entityId,
        projectId: ev.projectId,
        chapterOrder:
          typeof p.chapterOrder === 'number'
            ? p.chapterOrder
            : (ev.chapterOrder ?? prev?.chapterOrder ?? 0),
        volumeId:
          p.volumeId === undefined ? (prev?.volumeId ?? null) : (p.volumeId as string | null),
        ratingScope: ev.ratingScope,
        title: typeof p.title === 'string' ? p.title : (prev?.title ?? ''),
        summaryText: typeof p.summaryText === 'string' ? p.summaryText : (prev?.summaryText ?? ''),
        authorNotes: typeof p.authorNotes === 'string' ? p.authorNotes : (prev?.authorNotes ?? ''),
        wordCount: typeof p.wordCount === 'number' ? p.wordCount : (prev?.wordCount ?? 0),
        lockedFields: locked,
        aiSuggestions: nextSuggestions,
        revision: typeof p.revision === 'number' ? p.revision : (prev?.revision ?? 0) + 1,
        updatedBy: 'author',
        updatedAtMs: ev.createdAtMs,
      });
    } else if (ev.opType === 'chapter_archive.ai_suggest') {
      const base: ChapterArchiveRecord = prev ?? {
        chapterId: ev.entityId,
        projectId: ev.projectId,
        chapterOrder: ev.chapterOrder ?? 0,
        volumeId: null,
        ratingScope: ev.ratingScope,
        title: '',
        summaryText: '',
        authorNotes: '',
        wordCount: 0,
        lockedFields: [],
        aiSuggestions: {},
        revision: 0,
        updatedBy: 'ai',
        updatedAtMs: ev.createdAtMs,
      };
      const lockedSet = new Set(base.lockedFields);
      const nextSuggestions: Partial<
        Record<ChapterArchiveLockableField, ChapterArchiveAiSuggestion>
      > = {
        ...base.aiSuggestions,
      };
      const suggestions = Array.isArray(ev.payload.suggestions) ? ev.payload.suggestions : [];
      for (const raw of suggestions) {
        if (!raw || typeof raw !== 'object') continue;
        const item = raw as ChapterArchiveAiSuggestion;
        if (!lockedSet.has(item.field)) {
          nextSuggestions[item.field] = item;
        }
      }
      state.set(ev.entityId, {
        ...base,
        aiSuggestions: nextSuggestions,
        revision: base.revision + 1,
        updatedBy: 'ai',
        updatedAtMs: ev.createdAtMs,
      });
    }
  }

  return state;
}
