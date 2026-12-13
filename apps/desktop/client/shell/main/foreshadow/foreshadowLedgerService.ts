import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { EffectiveRatingTrack, RatingScope } from '@closure/shared-contracts';
import {
  appendLedgerEvent,
  resolveAllowedRatingScopes,
  type LedgerActor,
} from '../db/projectLedgerEvents';

export const FORESHADOW_KINDS = ['foreshadow', 'promise', 'info_gap', 'mystery'] as const;
export type ForeshadowKind = (typeof FORESHADOW_KINDS)[number];

export const FORESHADOW_STATUSES = [
  'planted',
  'echoed',
  'overdue',
  'resolved',
  'abandoned',
] as const;
export type ForeshadowStatus = (typeof FORESHADOW_STATUSES)[number];

export const FORESHADOW_LOCKABLE_FIELDS = [
  'kind',
  'title',
  'summary',
  'plantedChapter',
  'plantedChapterOrder',
  'resolvedChapter',
  'resolvedChapterOrder',
  'deadlineChapterOrder',
  'holderCharacter',
  'secretFromCharacters',
  'status',
  'importance',
  'volumeId',
  'ratingScope',
] as const;

export type ForeshadowLockableField = (typeof FORESHADOW_LOCKABLE_FIELDS)[number];

export interface ForeshadowItemRecord {
  readonly itemId: string;
  readonly projectId: string;
  readonly kind: ForeshadowKind;
  readonly title: string;
  readonly summary: string;
  /** First-class planting chapter reference (`plantedChapter`). */
  readonly plantedChapter: string | null;
  readonly plantedChapterOrder: number;
  /** First-class resolution chapter reference (`resolvedChapter`). */
  readonly resolvedChapter: string | null;
  readonly resolvedChapterOrder: number | null;
  readonly deadlineChapterOrder: number | null;
  /** First-class `info_gap` holder character (who knows the secret / holds the asymmetry). */
  readonly holderCharacter: string | null;
  /** Characters kept in the dark for `info_gap` tracking. */
  readonly secretFromCharacters: readonly string[];
  readonly status: ForeshadowStatus;
  readonly importance: number;
  readonly volumeId: string | null;
  readonly lockedFields: readonly ForeshadowLockableField[];
  readonly ratingScope: RatingScope;
  readonly updatedAtMs: number;
}

export interface UpsertForeshadowItemInput {
  readonly itemId?: string;
  readonly projectId: string;
  readonly kind: ForeshadowKind;
  readonly title: string;
  readonly summary?: string;
  readonly plantedChapter?: string | null;
  readonly plantedChapterOrder: number;
  readonly resolvedChapter?: string | null;
  readonly resolvedChapterOrder?: number | null;
  readonly deadlineChapterOrder?: number | null;
  readonly holderCharacter?: string | null;
  readonly secretFromCharacters?: readonly string[];
  readonly status?: ForeshadowStatus;
  readonly importance?: number;
  readonly volumeId?: string | null;
  readonly lockedFields?: readonly ForeshadowLockableField[];
  readonly ratingScope?: RatingScope;
  readonly actor?: LedgerActor;
  readonly nowMs?: number;
}

export interface UpsertForeshadowResult {
  readonly record: ForeshadowItemRecord;
  readonly blockedLockedFields: ForeshadowLockableField[];
}

export interface FooterForeshadowReminder {
  /** Structured language-neutral i18n message key for UI rendering (multilingual-contract §2.1). */
  readonly messageKey: 'foreshadow.footer.reminder' | null;
  /** Structured i18n interpolation parameters matching `messageKey`. */
  readonly messageParams: Readonly<{
    overdueCount: number;
    dueSoonCount: number;
    activeInfoGapCount: number;
    topItemTitle: string | null;
    topItemKind: ForeshadowKind | null;
    holderCharacter: string | null;
  }>;
  /** Concise language-neutral 1-line machine/prompt summary (zero hardcoded Chinese UI copy). */
  readonly line: string;
  readonly overdueCount: number;
  readonly dueSoonCount: number;
  readonly activeInfoGapCount: number;
  readonly topItemId: string | null;
  readonly topItemTitle: string | null;
  readonly topItemKind: ForeshadowKind | null;
}

/**
 * Pure-data row model powering the 100-line pure CSS Suspense Gantt chart in W3B/W4 UI.
 */
export interface ForeshadowGanttRow {
  readonly itemId: string;
  readonly title: string;
  readonly kind: ForeshadowKind;
  readonly status: ForeshadowStatus;
  readonly startChapter: number;
  readonly endChapter: number;
  readonly deadlineChapter: number | null;
  readonly holderCharacter: string | null;
  readonly isOverdue: boolean;
  readonly spanChapters: number;
  readonly startPercent: number;
  readonly widthPercent: number;
  readonly trackSlot: number;
}

export interface ForeshadowGanttProjection {
  readonly minChapter: number;
  readonly maxChapter: number;
  readonly currentChapterOrder: number;
  readonly totalTracks: number;
  readonly rows: ForeshadowGanttRow[];
}

function normalizeScope(scope?: RatingScope): RatingScope {
  return scope === 'adult_only' ? 'adult_only' : 'general';
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function parseLockedFields(raw: string | null | undefined): ForeshadowLockableField[] {
  const allowed = new Set<string>(FORESHADOW_LOCKABLE_FIELDS);
  return [
    ...new Set(parseStringArray(raw).filter((v): v is ForeshadowLockableField => allowed.has(v))),
  ];
}

function rowToForeshadow(row: Record<string, unknown>): ForeshadowItemRecord {
  return {
    itemId: String(row.item_id),
    projectId: String(row.project_id),
    kind: row.kind as ForeshadowKind,
    title: String(row.title),
    summary: String(row.summary ?? ''),
    plantedChapter: row.planted_chapter_id == null ? null : String(row.planted_chapter_id),
    plantedChapterOrder: Number(row.planted_chapter_order ?? 0),
    resolvedChapter: row.resolved_chapter_id == null ? null : String(row.resolved_chapter_id),
    resolvedChapterOrder:
      row.resolved_chapter_order == null ? null : Number(row.resolved_chapter_order),
    deadlineChapterOrder:
      row.deadline_chapter_order == null ? null : Number(row.deadline_chapter_order),
    holderCharacter: row.holder_character == null ? null : String(row.holder_character),
    secretFromCharacters: parseStringArray(row.secret_from_characters_json as string | undefined),
    status: row.status as ForeshadowStatus,
    importance: Number(row.importance ?? 50),
    volumeId: row.volume_id == null ? null : String(row.volume_id),
    lockedFields: parseLockedFields(row.locked_fields_json as string | undefined),
    ratingScope: normalizeScope(row.rating_scope as RatingScope),
    updatedAtMs: Number(row.updated_at_ms ?? 0),
  };
}

/**
 * Upsert a foreshadow / `info_gap` item into `.closure/project.sqlite`.
 * Enforces field-level author locks when `actor === 'ai'` (locked fields are preserved and
 * reported in `blockedLockedFields`).
 */
export function upsertForeshadowItem(
  db: Database.Database,
  input: UpsertForeshadowItemInput,
): UpsertForeshadowResult {
  const now = input.nowMs ?? Date.now();
  const actor: LedgerActor = input.actor ?? 'author';
  const itemId = input.itemId?.trim() || `fs_${randomUUID()}`;

  const tx = db.transaction((): UpsertForeshadowResult => {
    const existingRow = db
      .prepare('SELECT * FROM project_foreshadow_items WHERE item_id = ?')
      .get(itemId) as Record<string, unknown> | undefined;
    const prev = existingRow ? rowToForeshadow(existingRow) : null;

    const lockedSet = new Set<ForeshadowLockableField>(prev?.lockedFields ?? []);
    const blockedLockedFields: ForeshadowLockableField[] = [];

    const resolveField = <T>(
      field: ForeshadowLockableField,
      incoming: T | undefined,
      fallback: T,
      aliasLocks: readonly ForeshadowLockableField[] = [],
    ): T => {
      if (incoming === undefined) return fallback;
      const isLocked = lockedSet.has(field) || aliasLocks.some((alias) => lockedSet.has(alias));
      const changed =
        Array.isArray(incoming) && Array.isArray(fallback)
          ? JSON.stringify(incoming) !== JSON.stringify(fallback)
          : incoming !== fallback;
      if (actor === 'ai' && prev && isLocked && changed) {
        blockedLockedFields.push(field);
        return fallback;
      }
      return incoming;
    };

    const nextLockedFields: readonly ForeshadowLockableField[] =
      actor === 'author' && input.lockedFields !== undefined
        ? [...new Set(input.lockedFields)].sort()
        : (prev?.lockedFields ?? []);

    const nextRecord: ForeshadowItemRecord = {
      itemId,
      projectId: input.projectId,
      kind: resolveField('kind', input.kind, prev?.kind ?? input.kind),
      title: resolveField('title', input.title, prev?.title ?? input.title),
      summary: resolveField('summary', input.summary, prev?.summary ?? ''),
      plantedChapter: resolveField(
        'plantedChapter',
        input.plantedChapter,
        prev?.plantedChapter ?? null,
      ),
      plantedChapterOrder: resolveField(
        'plantedChapterOrder',
        input.plantedChapterOrder,
        prev?.plantedChapterOrder ?? input.plantedChapterOrder,
        ['plantedChapter'],
      ),
      resolvedChapter: resolveField(
        'resolvedChapter',
        input.resolvedChapter,
        prev?.resolvedChapter ?? null,
      ),
      resolvedChapterOrder: resolveField(
        'resolvedChapterOrder',
        input.resolvedChapterOrder,
        prev?.resolvedChapterOrder ?? null,
        ['resolvedChapter'],
      ),
      deadlineChapterOrder: resolveField(
        'deadlineChapterOrder',
        input.deadlineChapterOrder,
        prev?.deadlineChapterOrder ?? null,
      ),
      holderCharacter: resolveField(
        'holderCharacter',
        input.holderCharacter,
        prev?.holderCharacter ?? null,
      ),
      secretFromCharacters: resolveField(
        'secretFromCharacters',
        input.secretFromCharacters !== undefined ? [...input.secretFromCharacters] : undefined,
        prev?.secretFromCharacters ?? [],
        ['holderCharacter'],
      ),
      status: resolveField('status', input.status, prev?.status ?? 'planted'),
      importance: resolveField('importance', input.importance, prev?.importance ?? 50),
      volumeId: resolveField('volumeId', input.volumeId, prev?.volumeId ?? null),
      lockedFields: nextLockedFields,
      ratingScope: normalizeScope(
        resolveField('ratingScope', input.ratingScope, prev?.ratingScope ?? 'general'),
      ),
      updatedAtMs: now,
    };

    db.prepare(
      `INSERT INTO project_foreshadow_items (
         item_id, project_id, kind, title, summary, planted_chapter_id, planted_chapter_order,
         resolved_chapter_id, resolved_chapter_order, deadline_chapter_order, holder_character,
         secret_from_characters_json, status, importance, volume_id, locked_fields_json,
         rating_scope, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(item_id) DO UPDATE SET
         project_id = excluded.project_id,
         kind = excluded.kind,
         title = excluded.title,
         summary = excluded.summary,
         planted_chapter_id = excluded.planted_chapter_id,
         planted_chapter_order = excluded.planted_chapter_order,
         resolved_chapter_id = excluded.resolved_chapter_id,
         resolved_chapter_order = excluded.resolved_chapter_order,
         deadline_chapter_order = excluded.deadline_chapter_order,
         holder_character = excluded.holder_character,
         secret_from_characters_json = excluded.secret_from_characters_json,
         status = excluded.status,
         importance = excluded.importance,
         volume_id = excluded.volume_id,
         locked_fields_json = excluded.locked_fields_json,
         rating_scope = excluded.rating_scope,
         updated_at_ms = excluded.updated_at_ms`,
    ).run(
      nextRecord.itemId,
      nextRecord.projectId,
      nextRecord.kind,
      nextRecord.title,
      nextRecord.summary,
      nextRecord.plantedChapter,
      nextRecord.plantedChapterOrder,
      nextRecord.resolvedChapter,
      nextRecord.resolvedChapterOrder,
      nextRecord.deadlineChapterOrder,
      nextRecord.holderCharacter,
      JSON.stringify(nextRecord.secretFromCharacters),
      nextRecord.status,
      nextRecord.importance,
      nextRecord.volumeId,
      JSON.stringify(nextRecord.lockedFields),
      nextRecord.ratingScope,
      nextRecord.updatedAtMs,
    );

    appendLedgerEvent(db, {
      projectId: nextRecord.projectId,
      entityKind: 'foreshadow',
      entityId: nextRecord.itemId,
      chapterId: nextRecord.resolvedChapter ?? nextRecord.plantedChapter,
      chapterOrder: nextRecord.resolvedChapterOrder ?? nextRecord.plantedChapterOrder,
      actor,
      opType: prev ? 'foreshadow.update' : 'foreshadow.create',
      ratingScope: nextRecord.ratingScope,
      payload: {
        kind: nextRecord.kind,
        status: nextRecord.status,
        holderCharacter: nextRecord.holderCharacter,
        blockedLockedFields,
      },
      createdAtMs: now,
    });

    return { record: nextRecord, blockedLockedFields };
  });

  return tx();
}

export function resolveForeshadowItem(
  db: Database.Database,
  input: {
    readonly itemId: string;
    readonly projectId?: string;
    readonly resolvedChapter: string;
    readonly resolvedChapterOrder: number;
    readonly actor?: LedgerActor;
    readonly nowMs?: number;
  },
): UpsertForeshadowResult | null {
  const row = input.projectId
    ? (db
        .prepare('SELECT * FROM project_foreshadow_items WHERE item_id = ? AND project_id = ?')
        .get(input.itemId, input.projectId) as Record<string, unknown> | undefined)
    : (db.prepare('SELECT * FROM project_foreshadow_items WHERE item_id = ?').get(input.itemId) as
        | Record<string, unknown>
        | undefined);
  if (!row) return null;
  const existing = rowToForeshadow(row);
  return upsertForeshadowItem(db, {
    ...existing,
    resolvedChapter: input.resolvedChapter,
    resolvedChapterOrder: input.resolvedChapterOrder,
    status: 'resolved',
    actor: input.actor ?? 'author',
    nowMs: input.nowMs,
  });
}

export function listForeshadowItems(
  db: Database.Database,
  options: {
    readonly projectId: string;
    readonly kind?: ForeshadowKind;
    readonly statuses?: readonly ForeshadowStatus[];
    readonly volumeId?: string;
    readonly chapterTimeHorizon?: number;
    readonly targetTrack?: EffectiveRatingTrack;
    readonly ratingScope?: RatingScope;
  },
): ForeshadowItemRecord[] {
  const allowedScopes = resolveAllowedRatingScopes(options);
  const clauses = ['project_id = ?'];
  const params: unknown[] = [options.projectId];

  if (options.kind) {
    clauses.push('kind = ?');
    params.push(options.kind);
  }
  if (options.volumeId) {
    clauses.push('volume_id = ?');
    params.push(options.volumeId);
  }
  if (options.chapterTimeHorizon !== undefined) {
    clauses.push('planted_chapter_order <= ?');
    params.push(options.chapterTimeHorizon);
  }
  // When no chapterTimeHorizon is set, filter statuses directly in SQL; when a horizon IS set,
  // apply anti-spoiler status masking FIRST and then filter by options.statuses so items resolved
  // after the horizon are still returned when querying open statuses (e.g. ['planted']).
  if (options.chapterTimeHorizon === undefined && options.statuses && options.statuses.length > 0) {
    clauses.push(`status IN (${options.statuses.map(() => '?').join(',')})`);
    params.push(...options.statuses);
  }
  if (allowedScopes.length === 1) {
    clauses.push('rating_scope = ?');
    params.push(allowedScopes[0]);
  }

  const rows = db
    .prepare(
      `SELECT * FROM project_foreshadow_items
       WHERE ${clauses.join(' AND ')}
       ORDER BY importance DESC, planted_chapter_order ASC, item_id ASC`,
    )
    .all(...params) as Array<Record<string, unknown>>;

  const masked = rows.map((raw) => {
    const rec = rowToForeshadow(raw);
    // Anti-spoiler masking: if item was resolved AFTER the caller's chapterTimeHorizon, project it as open.
    if (
      options.chapterTimeHorizon !== undefined &&
      rec.status === 'resolved' &&
      rec.resolvedChapterOrder !== null &&
      rec.resolvedChapterOrder > options.chapterTimeHorizon
    ) {
      return {
        ...rec,
        status: 'planted' as const,
        resolvedChapter: null,
        resolvedChapterOrder: null,
      };
    }
    return rec;
  });

  if (options.chapterTimeHorizon !== undefined && options.statuses && options.statuses.length > 0) {
    const statusSet = new Set<ForeshadowStatus>(options.statuses);
    return masked.filter((item) => statusSet.has(item.status));
  }
  return masked;
}

function isEffectiveOpen(item: ForeshadowItemRecord): boolean {
  return item.status !== 'resolved' && item.status !== 'abandoned';
}

export function filterAndMaskForeshadowRecords(
  records: readonly ForeshadowItemRecord[],
  options: {
    readonly kind?: ForeshadowKind;
    readonly statuses?: readonly ForeshadowStatus[];
    readonly volumeId?: string;
    readonly chapterTimeHorizon?: number;
    readonly targetTrack?: EffectiveRatingTrack;
    readonly ratingScope?: RatingScope;
  },
): ForeshadowItemRecord[] {
  const allowed = new Set<RatingScope>(resolveAllowedRatingScopes(options));
  const statusSet =
    options.statuses && options.statuses.length > 0
      ? new Set<ForeshadowStatus>(options.statuses)
      : null;
  const filtered: ForeshadowItemRecord[] = [];
  for (const rec of records) {
    if (!allowed.has(rec.ratingScope)) continue;
    if (options.kind && rec.kind !== options.kind) continue;
    if (options.volumeId && rec.volumeId !== options.volumeId) continue;
    if (
      options.chapterTimeHorizon !== undefined &&
      rec.plantedChapterOrder > options.chapterTimeHorizon
    )
      continue;
    const masked: ForeshadowItemRecord =
      options.chapterTimeHorizon !== undefined &&
      rec.status === 'resolved' &&
      rec.resolvedChapterOrder !== null &&
      rec.resolvedChapterOrder > options.chapterTimeHorizon
        ? { ...rec, status: 'planted', resolvedChapter: null, resolvedChapterOrder: null }
        : rec;
    if (statusSet && !statusSet.has(masked.status)) continue;
    filtered.push(masked);
  }
  return filtered.sort(
    (a, b) =>
      b.importance - a.importance ||
      a.plantedChapterOrder - b.plantedChapterOrder ||
      a.itemId.localeCompare(b.itemId),
  );
}

/**
 * Replace a project's derived `project_foreshadow_items` rows in one transaction from
 * authoritative `project.yaml:promise_registry` records (unidirectional projection).
 */
export function syncForeshadowProjectionFromRecords(
  db: Database.Database,
  projectId: string,
  records: readonly ForeshadowItemRecord[],
): number {
  const tx = db.transaction((): number => {
    db.prepare('DELETE FROM project_foreshadow_items WHERE project_id = ?').run(projectId);
    const stmt = db.prepare(
      `INSERT INTO project_foreshadow_items (
         item_id, project_id, kind, title, summary, planted_chapter_id, planted_chapter_order,
         resolved_chapter_id, resolved_chapter_order, deadline_chapter_order, holder_character,
         secret_from_characters_json, status, importance, volume_id, locked_fields_json,
         rating_scope, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(item_id) DO UPDATE SET
         project_id = excluded.project_id, kind = excluded.kind, title = excluded.title, summary = excluded.summary,
         planted_chapter_id = excluded.planted_chapter_id, planted_chapter_order = excluded.planted_chapter_order,
         resolved_chapter_id = excluded.resolved_chapter_id, resolved_chapter_order = excluded.resolved_chapter_order,
         deadline_chapter_order = excluded.deadline_chapter_order, holder_character = excluded.holder_character,
         secret_from_characters_json = excluded.secret_from_characters_json, status = excluded.status,
         importance = excluded.importance, volume_id = excluded.volume_id, locked_fields_json = excluded.locked_fields_json,
         rating_scope = excluded.rating_scope, updated_at_ms = excluded.updated_at_ms`,
    );
    for (const r of records) {
      stmt.run(
        r.itemId,
        projectId,
        r.kind,
        r.title,
        r.summary,
        r.plantedChapter,
        r.plantedChapterOrder,
        r.resolvedChapter,
        r.resolvedChapterOrder,
        r.deadlineChapterOrder,
        r.holderCharacter,
        JSON.stringify(r.secretFromCharacters),
        r.status,
        r.importance,
        r.volumeId,
        JSON.stringify(r.lockedFields),
        normalizeScope(r.ratingScope),
        r.updatedAtMs,
      );
    }
    return records.length;
  });
  return tx();
}

export function projectFooterForeshadowReminderFromRecords(
  records: readonly ForeshadowItemRecord[],
  options: {
    readonly currentChapterOrder: number;
    readonly lookaheadChapters?: number;
    readonly targetTrack?: EffectiveRatingTrack;
    readonly ratingScope?: RatingScope;
  },
): FooterForeshadowReminder {
  const lookahead = Math.max(0, options.lookaheadChapters ?? 3);
  const items = filterAndMaskForeshadowRecords(records, {
    chapterTimeHorizon: options.currentChapterOrder,
    targetTrack: options.targetTrack,
    ratingScope: options.ratingScope,
  }).filter(isEffectiveOpen);

  const overdue: ForeshadowItemRecord[] = [];
  const dueSoon: ForeshadowItemRecord[] = [];
  const activeInfoGaps: ForeshadowItemRecord[] = [];

  for (const item of items) {
    if (item.kind === 'info_gap') activeInfoGaps.push(item);
    const isOverdue =
      item.status === 'overdue' ||
      (item.deadlineChapterOrder !== null &&
        item.deadlineChapterOrder < options.currentChapterOrder);
    if (isOverdue) {
      overdue.push(item);
    } else if (
      item.deadlineChapterOrder !== null &&
      item.deadlineChapterOrder <= options.currentChapterOrder + lookahead
    ) {
      dueSoon.push(item);
    }
  }

  const prioritized = [...overdue, ...dueSoon, ...activeInfoGaps];
  const top = prioritized[0] ?? null;

  if (!top) {
    return {
      messageKey: null,
      messageParams: {
        overdueCount: 0,
        dueSoonCount: 0,
        activeInfoGapCount: 0,
        topItemTitle: null,
        topItemKind: null,
        holderCharacter: null,
      },
      line: '',
      overdueCount: 0,
      dueSoonCount: 0,
      activeInfoGapCount: 0,
      topItemId: null,
      topItemTitle: null,
      topItemKind: null,
    };
  }

  const segments: string[] = [];
  if (overdue.length > 0) segments.push(`overdue=${overdue.length}`);
  if (dueSoon.length > 0) segments.push(`dueSoon=${dueSoon.length}`);
  if (activeInfoGaps.length > 0) segments.push(`infoGap=${activeInfoGaps.length}`);
  const holderSuffix =
    top.kind === 'info_gap' && top.holderCharacter ? ` (holder:${top.holderCharacter})` : '';
  const line = `[foreshadow] ${segments.join(', ')} | top=${top.title}${holderSuffix}`
    .replace(/\s+/g, ' ')
    .trim();

  return {
    messageKey: 'foreshadow.footer.reminder',
    messageParams: {
      overdueCount: overdue.length,
      dueSoonCount: dueSoon.length,
      activeInfoGapCount: activeInfoGaps.length,
      topItemTitle: top.title,
      topItemKind: top.kind,
      holderCharacter: top.holderCharacter,
    },
    line,
    overdueCount: overdue.length,
    dueSoonCount: dueSoon.length,
    activeInfoGapCount: activeInfoGaps.length,
    topItemId: top.itemId,
    topItemTitle: top.title,
    topItemKind: top.kind,
  };
}

/**
 * Project a 1-line writing footer reminder summarizing overdue/due-soon foreshadows
 * and open `info_gap` tensions at `currentChapterOrder`.
 */
export function projectFooterForeshadowReminder(
  db: Database.Database,
  options: {
    readonly projectId: string;
    readonly currentChapterOrder: number;
    readonly lookaheadChapters?: number;
    readonly targetTrack?: EffectiveRatingTrack;
    readonly ratingScope?: RatingScope;
  },
): FooterForeshadowReminder {
  const items = listForeshadowItems(db, {
    projectId: options.projectId,
    chapterTimeHorizon: options.currentChapterOrder,
    targetTrack: options.targetTrack,
    ratingScope: options.ratingScope,
  });
  return projectFooterForeshadowReminderFromRecords(items, options);
}

export function projectForeshadowGanttRowsFromRecords(
  records: readonly ForeshadowItemRecord[],
  options: {
    readonly currentChapterOrder: number;
    readonly totalChapters?: number;
    readonly chapterTimeHorizon?: number;
    readonly targetTrack?: EffectiveRatingTrack;
    readonly ratingScope?: RatingScope;
  },
): ForeshadowGanttProjection {
  const items = filterAndMaskForeshadowRecords(records, {
    chapterTimeHorizon: options.chapterTimeHorizon,
    targetTrack: options.targetTrack,
    ratingScope: options.ratingScope,
  });

  if (items.length === 0) {
    return {
      minChapter: 1,
      maxChapter: Math.max(1, options.totalChapters ?? options.currentChapterOrder),
      currentChapterOrder: options.currentChapterOrder,
      totalTracks: 0,
      rows: [],
    };
  }

  let minChapter = Number.POSITIVE_INFINITY;
  let maxChapter = Math.max(options.currentChapterOrder, options.totalChapters ?? 1);

  const normalized = items.map((item) => {
    const startChapter = Math.max(1, item.plantedChapterOrder);
    const open = isEffectiveOpen(item);
    const endChapter = Math.max(
      startChapter,
      item.resolvedChapterOrder ??
        (open
          ? Math.max(
              options.currentChapterOrder,
              item.deadlineChapterOrder ?? options.currentChapterOrder,
            )
          : startChapter),
    );
    const isOverdue =
      open &&
      (item.status === 'overdue' ||
        (item.deadlineChapterOrder !== null &&
          item.deadlineChapterOrder < options.currentChapterOrder));
    minChapter = Math.min(minChapter, startChapter);
    maxChapter = Math.max(maxChapter, endChapter, item.deadlineChapterOrder ?? endChapter);
    return { item, startChapter, endChapter, isOverdue };
  });

  const spanTotal = Math.max(1, maxChapter - minChapter + 1);
  normalized.sort(
    (a, b) => a.startChapter - b.startChapter || b.item.importance - a.item.importance,
  );

  // Greedy interval lane packing for compact pure-CSS Gantt layout.
  const laneEndChapters: number[] = [];
  const rows: ForeshadowGanttRow[] = [];

  for (const entry of normalized) {
    let slot = laneEndChapters.findIndex((laneEnd) => laneEnd < entry.startChapter);
    if (slot === -1) {
      slot = laneEndChapters.length;
      laneEndChapters.push(entry.endChapter);
    } else {
      laneEndChapters[slot] = entry.endChapter;
    }

    const spanChapters = entry.endChapter - entry.startChapter + 1;
    const startPercent = Number((((entry.startChapter - minChapter) / spanTotal) * 100).toFixed(2));
    const widthPercent = Number(((spanChapters / spanTotal) * 100).toFixed(2));

    rows.push({
      itemId: entry.item.itemId,
      title: entry.item.title,
      kind: entry.item.kind,
      status: entry.isOverdue ? 'overdue' : entry.item.status,
      startChapter: entry.startChapter,
      endChapter: entry.endChapter,
      deadlineChapter: entry.item.deadlineChapterOrder,
      holderCharacter: entry.item.holderCharacter,
      isOverdue: entry.isOverdue,
      spanChapters,
      startPercent,
      widthPercent,
      trackSlot: slot,
    });
  }

  return {
    minChapter,
    maxChapter,
    currentChapterOrder: options.currentChapterOrder,
    totalTracks: laneEndChapters.length,
    rows,
  };
}

/**
 * Pure-data Suspense Gantt chart row projection for the 100-line pure CSS Gantt renderer.
 * Packs non-overlapping intervals into compact horizontal `trackSlot` lanes.
 */
export function projectForeshadowGanttRows(
  db: Database.Database,
  options: {
    readonly projectId: string;
    readonly currentChapterOrder: number;
    readonly totalChapters?: number;
    readonly chapterTimeHorizon?: number;
    readonly targetTrack?: EffectiveRatingTrack;
    readonly ratingScope?: RatingScope;
  },
): ForeshadowGanttProjection {
  const items = listForeshadowItems(db, {
    projectId: options.projectId,
    chapterTimeHorizon: options.chapterTimeHorizon,
    targetTrack: options.targetTrack,
    ratingScope: options.ratingScope,
  });
  return projectForeshadowGanttRowsFromRecords(items, options);
}
