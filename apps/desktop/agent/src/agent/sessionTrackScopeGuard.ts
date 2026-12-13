import type { SessionTrackScope } from '@closure/shared-contracts';
import type { PendingQuestionState } from '../types';

/**
 * Normalize a persisted or requested session track scope (Fail-Closed).
 * Legacy / missing / malformed values always coerce to `'public'`.
 */
export function normalizeSessionTrackScope(value: unknown): SessionTrackScope {
  if (typeof value === 'string' && value.trim() === 'adult') {
    return 'adult';
  }
  return 'public';
}

export function normalizeBoundChapterId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Immutable child/fork trackScope inheritance.
 * Widening `'public' -> 'adult'` is unconditionally forbidden.
 */
export function inheritSessionTrackScope(
  parentScope: unknown,
  requestedScope?: unknown,
): SessionTrackScope {
  const effectiveParent = normalizeSessionTrackScope(parentScope);
  if (effectiveParent === 'public') return 'public';
  if (typeof requestedScope === 'string' && requestedScope.trim() === 'public') {
    return 'public';
  }
  return 'adult';
}

export function ensureSessionTableSchema(db: any): void {
  const columns = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
  const existing = new Set(columns.map((column) => column.name));

  const migrations = [
    { column: 'title_source', sql: 'ALTER TABLE sessions ADD COLUMN title_source TEXT' },
    { column: 'parent_id', sql: 'ALTER TABLE sessions ADD COLUMN parent_id TEXT' },
    { column: 'session_role', sql: 'ALTER TABLE sessions ADD COLUMN session_role TEXT' },
    {
      column: 'branch_from_message_id',
      sql: 'ALTER TABLE sessions ADD COLUMN branch_from_message_id TEXT',
    },
    {
      column: 'children_json',
      sql: `ALTER TABLE sessions ADD COLUMN children_json TEXT NOT NULL DEFAULT '[]'`,
    },
    {
      column: 'track_scope',
      sql: `ALTER TABLE sessions ADD COLUMN track_scope TEXT NOT NULL DEFAULT 'public'`,
    },
    {
      column: 'bound_chapter_id',
      sql: 'ALTER TABLE sessions ADD COLUMN bound_chapter_id TEXT',
    },
  ];

  for (const migration of migrations) {
    if (!existing.has(migration.column)) {
      db.exec(migration.sql);
    }
  }
}

export function normalizePendingQuestions(value: unknown): PendingQuestionState[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const cleaned = value.filter((item): item is PendingQuestionState => {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof (item as PendingQuestionState).sessionId !== 'string' ||
      typeof (item as PendingQuestionState).questionId !== 'string' ||
      typeof (item as PendingQuestionState).question !== 'string' ||
      typeof (item as PendingQuestionState).projectPath !== 'string'
    ) {
      return false;
    }
    const candidates = (item as PendingQuestionState).candidates;
    if (candidates === undefined) return true;
    if (!Array.isArray(candidates) || candidates.length === 0) return false;
    return candidates.every(
      (c): c is { headline: string } =>
        Boolean(c) &&
        typeof c === 'object' &&
        typeof (c as { headline?: unknown }).headline === 'string' &&
        (c as { headline: string }).headline.trim().length > 0,
    );
  });
  return cleaned.length > 0 ? cleaned : undefined;
}
