import type { WorldSimPatch } from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import { listWorldSimPatches } from '../db/worldSimV2Repository';

function normalizeAmendmentKey(subjectId: string, axis: string, rawPath: string): string {
  const trimmed = rawPath.trim();
  const normPath = !trimmed ? '/' : trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return `${subjectId}\u0000${axis}\u0000${normPath}`;
}

/**
 * Pure-read in-memory amendment supersession overlay for `worldSimV2:getDashboardState`.
 * Performs SELECT only (0 SQLite writes) so dashboard reads stay strictly side-effect free
 * while accurately surfacing `superseded_by_amendment` for active undercurrent patches.
 */
export function overlayDashboardAmendmentSupersession(
  projectId: string,
  patches: WorldSimPatch[],
): WorldSimPatch[] {
  if (!patches.some((p) => p.status === 'active')) return patches;
  const rows = getDb()
    .prepare(
      `SELECT id, subject_id AS subjectId, axis, path
       FROM closure_world_patch
       WHERE project_id = ? AND source = 'amendment'
       ORDER BY rowid ASC`,
    )
    .all(projectId) as Array<{ id: string; subjectId: string; axis: string; path: string }>;
  if (rows.length === 0) return patches;
  const amendByKey = new Map<string, string>();
  for (const r of rows) {
    amendByKey.set(normalizeAmendmentKey(r.subjectId, r.axis, r.path), r.id);
  }
  return patches.map((p) => {
    if (p.status !== 'active') return p;
    const hit = amendByKey.get(normalizeAmendmentKey(p.subjectId, p.axis, p.fieldKey));
    return hit ? { ...p, status: 'superseded_by_amendment', supersededByPatchId: hit } : p;
  });
}

export function loadDashboardRecentPatches(
  projectId: string,
  alreadySynced: boolean,
): WorldSimPatch[] {
  const raw = listWorldSimPatches(projectId, {
    status: ['active', 'manifested_in_prose', 'superseded_by_amendment'],
    limit: 100,
  });
  return alreadySynced ? raw : overlayDashboardAmendmentSupersession(projectId, raw);
}
