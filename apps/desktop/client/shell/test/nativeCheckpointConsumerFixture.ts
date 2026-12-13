import Database from 'better-sqlite3';
import { join } from 'node:path';
import type { RunSnapshot } from '../../../agent/src/contracts/run';

/** Read only the exact native pointer and immutable version. It never creates a grant or claim. */
export function nativeCheckpointFacts(projectPath: string, parentSessionId: string) {
  const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    const row = db
      .prepare(`SELECT c.run_id,c.status,c.revision,c.claim_id,v.snapshot_json,v.operation_json,v.binding_hash,v.actor
      FROM closure_pi_chapter_current c JOIN closure_pi_chapter_checkpoints v
      ON v.project_path=c.project_path AND v.parent_session_id=c.parent_session_id AND v.run_id=c.run_id AND v.revision=c.revision
      WHERE c.project_path=? AND c.parent_session_id=?`)
      .get(projectPath, parentSessionId) as
      | {
          run_id: string;
          status: string;
          revision: number;
          claim_id: string | null;
          snapshot_json: string;
          operation_json: string;
          binding_hash: string;
          actor: string;
        }
      | undefined;
    if (!row) throw new Error('fixture: exact native checkpoint unavailable');
    return {
      ...row,
      snapshot: JSON.parse(row.snapshot_json) as RunSnapshot,
      versionCount: (
        db
          .prepare(
            'SELECT COUNT(*) n FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=?',
          )
          .get(projectPath, parentSessionId, row.run_id) as { n: number }
      ).n,
    };
  } finally {
    db.close();
  }
}
