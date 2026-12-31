import type Database from 'better-sqlite3';
import type { SdkNwmActiveGenerationSummary } from '@closure/shared-contracts';

export function readActiveSdkNwmGenerationSummary(
  db: Database.Database,
  projectId: string,
): SdkNwmActiveGenerationSummary | null {
  const row = db
    .prepare(
      "SELECT id, scope_key, view_key, payload_json FROM closure_sdk_nwm_generation WHERE project_id=? AND state='active' ORDER BY created_at,id LIMIT 1",
    )
    .get(projectId) as
    | { id: string; scope_key: string; view_key: string; payload_json: string }
    | undefined;
  if (!row) return null;
  const parsed = JSON.parse(row.payload_json) as {
    projection?: {
      chunks?: readonly unknown[];
      entities?: ReadonlyArray<{ kind: string; name: string; chunkIds: readonly string[] }>;
      relations?: readonly unknown[];
    };
  };
  const chunks = parsed.projection?.chunks ?? [];
  const entities = parsed.projection?.entities ?? [];
  const relations = parsed.projection?.relations ?? [];
  const dedupEntityKeys = new Set(entities.map((e) => `${e.kind.trim()}\u0000${e.name.trim()}`));
  const mentionPairs = new Set<string>();
  for (const e of entities) {
    const eKey = `${e.kind.trim()}\u0000${e.name.trim()}`;
    for (const cid of e.chunkIds) mentionPairs.add(`${cid}\u0000${eKey}`);
  }
  return {
    generationId: row.id,
    scopeKey: row.scope_key,
    viewKey: row.view_key,
    counts: { chunks: chunks.length, entities: entities.length, relations: relations.length },
    nodeCount: chunks.length + dedupEntityKeys.size,
    edgeCount: mentionPairs.size + relations.length,
  };
}

export function pruneTerminalSdkNwmGenerations(
  db: Database.Database,
  projectId: string,
  keepLatestTerminal = 3,
): { prunedIds: string[]; prunedGraphNames: string[] } {
  const keep = Math.max(0, Math.floor(keepLatestTerminal));
  return db
    .transaction(() => {
      const terminalRows = db
        .prepare(
          `SELECT g.id, g.graph_name
             FROM closure_sdk_nwm_generation g
            WHERE g.project_id = ?
              AND g.state IN ('superseded', 'failed', 'cleanup')
              AND g.effect NOT IN ('building', 'dropping')
            ORDER BY g.updated_at DESC, g.created_at DESC, g.id DESC`,
        )
        .all(projectId) as Array<{ id: string; graph_name: string | null }>;
      const candidates = terminalRows.slice(keep);
      if (candidates.length === 0) return { prunedIds: [], prunedGraphNames: [] };
      const hasLease = db.prepare(
        'SELECT 1 FROM closure_sdk_nwm_lease WHERE generation_id = ? LIMIT 1',
      );
      const isScopeHead = db.prepare(
        'SELECT 1 FROM closure_sdk_nwm_scope WHERE project_id = ? AND (active_id = ? OR desired_id = ?) LIMIT 1',
      );
      const delDeps = db.prepare('DELETE FROM closure_sdk_nwm_dependency WHERE generation_id = ?');
      const delGen = db.prepare('DELETE FROM closure_sdk_nwm_generation WHERE id = ?');
      const prunedIds: string[] = [];
      const candidateGraphNames = new Set<string>();
      for (const item of candidates) {
        if (hasLease.get(item.id) || isScopeHead.get(projectId, item.id, item.id)) continue;
        delDeps.run(item.id);
        if (delGen.run(item.id).changes > 0) {
          prunedIds.push(item.id);
          if (item.graph_name) candidateGraphNames.add(item.graph_name);
        }
      }
      const stillReferenced = db.prepare(
        'SELECT 1 FROM closure_sdk_nwm_generation WHERE graph_name = ? LIMIT 1',
      );
      const prunedGraphNames = [...candidateGraphNames].filter(
        (name) => !stillReferenced.get(name),
      );
      return { prunedIds, prunedGraphNames };
    })
    .immediate();
}

export function pruneTerminalSdkNwmGenerationsAllProjects(
  db: Database.Database,
  keepLatestTerminal = 3,
): { prunedIds: string[]; prunedGraphNames: string[] } {
  const projects = db
    .prepare(
      "SELECT DISTINCT project_id FROM closure_sdk_nwm_generation WHERE state IN ('superseded', 'failed', 'cleanup')",
    )
    .all() as Array<{ project_id: string }>;
  const prunedIds: string[] = [];
  const graphNames = new Set<string>();
  for (const row of projects) {
    const res = pruneTerminalSdkNwmGenerations(db, row.project_id, keepLatestTerminal);
    prunedIds.push(...res.prunedIds);
    for (const name of res.prunedGraphNames) graphNames.add(name);
  }
  return { prunedIds, prunedGraphNames: [...graphNames] };
}
