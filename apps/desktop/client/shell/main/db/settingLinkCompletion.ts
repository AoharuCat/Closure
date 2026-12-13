import type Database from 'better-sqlite3';
import {
  MAX_SETTING_LINK_PROOF_BYTES,
  type SettingLinkBasis,
  type SettingLinkSource,
  serializeSettingLinkBasis,
} from './settingLinkSource';
import { resolveSettingLinkTargets } from './settingLinks';

export type SettingLinkDocumentRow = {
  project_id: string;
  entry_id: string;
  basis_json: string | null;
  updated_at: string;
};

export function settingLinkCompletionIssue(source: SettingLinkSource): string | undefined {
  if (source.parsed.linkMetadataIssue) return source.parsed.linkMetadataIssue;
  let unresolved = false;
  resolveSettingLinkTargets(source.parsed.frontmatter.linked_entities, source.lookup, () => {
    unresolved = true;
  });
  return unresolved ? 'setting-link-target-unresolved' : undefined;
}

/** Missing schema is an old unprocessed database, never a reason to initialize on read. */
export function readSettingLinkDocuments(
  db: Database.Database,
  projectId: string,
  entryId?: string,
) {
  return db
    .transaction(() => {
      const available = !!db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_setting_link_document'",
        )
        .get();
      if (!available) return { available, proofBytes: 0, rows: [] as SettingLinkDocumentRow[] };
      const where = 'WHERE project_id=?' + (entryId === undefined ? '' : ' AND entry_id=?');
      const args = entryId === undefined ? [projectId] : [projectId, entryId];
      const proofBytes = (
        db
          .prepare(`SELECT COALESCE(SUM(bytes),0) bytes FROM
      (SELECT octet_length(basis_json) bytes FROM closure_setting_link_document ${where} ORDER BY entry_id LIMIT 4097)`)
          .get(...args) as { bytes: number }
      ).bytes;
      const rows = db
        .prepare(`SELECT project_id,entry_id,${proofBytes > MAX_SETTING_LINK_PROOF_BYTES ? 'NULL AS basis_json' : 'basis_json'},updated_at
      FROM closure_setting_link_document ${where} ORDER BY entry_id LIMIT 4097`)
        .all(...args) as SettingLinkDocumentRow[];
      return { available, proofBytes, rows };
    })
    .deferred();
}

export function settingLinkDocumentMatches(
  db: Database.Database,
  basis: SettingLinkBasis,
  serialized = serializeSettingLinkBasis(basis),
): boolean {
  const snapshot = readSettingLinkDocuments(db, basis.input.projectId, basis.input.entryId);
  return (
    snapshot.rows.length === 1 &&
    snapshot.proofBytes <= MAX_SETTING_LINK_PROOF_BYTES &&
    snapshot.rows[0].basis_json === serialized
  );
}

/** Called only within the original producer's entry/vector/relation transaction. */
export function publishSettingLinkDocument(
  db: Database.Database,
  basis: SettingLinkBasis,
  complete: boolean,
  serialized: string,
): void {
  db.prepare('DELETE FROM closure_setting_link_document WHERE project_id=? AND entry_id=?').run(
    basis.input.projectId,
    basis.input.entryId,
  );
  if (complete)
    db.prepare(`INSERT INTO closure_setting_link_document(project_id,entry_id,basis_json,updated_at)
    VALUES(?,?,?,datetime('now'))`).run(basis.input.projectId, basis.input.entryId, serialized);
}
