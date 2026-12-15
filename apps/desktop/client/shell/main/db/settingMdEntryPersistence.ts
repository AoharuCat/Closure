import type Database from 'better-sqlite3';

export interface SettingMdEntryPersistenceInput {
  readonly db: Database.Database;
  readonly projectId: string;
  readonly entryId: string;
  readonly sourceKind: string;
  readonly entryType: string;
  readonly name: string;
  readonly bodyText: string;
  readonly ratingScope: string;
  readonly hash: string;
  readonly modelId: string | null;
  readonly hasVectors: boolean;
  readonly dim: number | null;
  readonly summary: {
    readonly text: string | null;
    readonly source: string | null;
    readonly hash: string | null;
  };
  readonly existing?: {
    readonly content_hash: string | null;
    readonly summary_text: string | null;
    readonly summary_source: string | null;
    readonly summary_hash: string | null;
  };
}

export function persistSettingMdClosureEntry(input: SettingMdEntryPersistenceInput): void {
  const {
    db,
    projectId,
    entryId,
    sourceKind,
    entryType,
    name,
    bodyText,
    ratingScope,
    hash,
    modelId,
    hasVectors,
    dim,
    summary,
    existing,
  } = input;
  const summaryUnchanged =
    existing !== undefined &&
    existing.summary_text === summary.text &&
    existing.summary_source === summary.source &&
    existing.summary_hash === summary.hash;
  if (!hasVectors && existing?.content_hash === hash) {
    if (summaryUnchanged) {
      db.prepare(`UPDATE closure_entry SET entry_type=?,name=?,body_text=?,rating_scope=?
        WHERE project_id=? AND entry_id=? AND source_kind=?`).run(
        entryType,
        name,
        bodyText,
        ratingScope,
        projectId,
        entryId,
        sourceKind,
      );
    } else {
      db.prepare(`UPDATE closure_entry SET entry_type=?,name=?,body_text=?,summary_text=?,summary_source=?,summary_hash=?,rating_scope=?
        WHERE project_id=? AND entry_id=? AND source_kind=?`).run(
        entryType,
        name,
        bodyText,
        summary.text,
        summary.source,
        summary.hash,
        ratingScope,
        projectId,
        entryId,
        sourceKind,
      );
    }
    return;
  }

  if (summaryUnchanged) {
    db.prepare(
      `UPDATE closure_entry
       SET entry_type=?,name=?,body_text=?,content_hash=?,model=?,dim=?,rating_scope=?,updated_at=datetime('now')
       WHERE project_id=? AND entry_id=? AND source_kind=?`,
    ).run(
      entryType,
      name,
      bodyText,
      hasVectors ? hash : null,
      modelId,
      hasVectors ? dim : null,
      ratingScope,
      projectId,
      entryId,
      sourceKind,
    );
    return;
  }

  db.prepare(
    `INSERT INTO closure_entry
       (entry_id, project_id, entry_type, source_kind, name, body_text, visibility,
        summary_text, summary_source, summary_hash, content_hash, model, dim, rating_scope, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
     ON CONFLICT(entry_id) DO UPDATE SET
       entry_type=excluded.entry_type,
       source_kind=excluded.source_kind,
       name=excluded.name,
       body_text=excluded.body_text,
       summary_text=excluded.summary_text,
       summary_source=excluded.summary_source,
       summary_hash=excluded.summary_hash,
       content_hash=excluded.content_hash,
       model=excluded.model,
       dim=excluded.dim,
       rating_scope=excluded.rating_scope,
       updated_at=datetime('now')`,
  ).run(
    entryId,
    projectId,
    entryType,
    sourceKind,
    name,
    bodyText,
    'known',
    summary.text,
    summary.source,
    summary.hash,
    hasVectors ? hash : null,
    modelId,
    hasVectors ? dim : null,
    ratingScope,
  );
}
