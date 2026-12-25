import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import { STUDIO_STATE_RELATIVE } from '@closure/media-research/imageStudio/store';
import type { MilestoneCheckpointResult } from './milestoneCheckpointService';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import type {
  TrashBackedUpFile,
  TrashBackedUpSqliteTableRows,
  TrashManifest,
} from './safeDelete/typesAndSchemas';

export interface TrashEntryRestoreRiskMeta {
  isNonLatest: boolean;
  newerEntriesCount: number;
  willOverwriteWholeFiles: string[];
  modifiedAfterArchiveFiles?: string[];
}

export interface LoadedTrashManifestRecord {
  manifest: TrashManifest;
  manifestFile: string;
}

function hasSqliteTable(db: Database.Database, tableName: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ? LIMIT 1")
      .get(tableName),
  );
}

function sha256Buffer(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

function isWholeProjectSharedFile(relPath: string): boolean {
  const norm = normalizeRelPath(relPath).toLowerCase();
  return (
    norm === 'project.yaml' ||
    norm === 'maps/atlas.json' ||
    norm === STUDIO_STATE_RELATIVE.toLowerCase() ||
    norm.startsWith('.closure/') ||
    norm.startsWith('.orison/') ||
    norm.startsWith('settings/')
  );
}

/**
 * Snapshot post-delete SHA-256 digests of affected files right after Phase B finishes so
 * `listTrashEntries` / `restoreTrashEntry` can deterministically detect any later author edits.
 */
export function capturePostDeleteFileHashes(
  projectPath: string,
  backedUpFiles: readonly TrashBackedUpFile[],
): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const fileEntry of backedUpFiles) {
    try {
      const absTarget = path.join(projectPath, fileEntry.relativePath);
      assertWithinProject(projectPath, absTarget);
      if (fs.existsSync(absTarget) && fs.statSync(absTarget).isFile()) {
        hashes[fileEntry.relativePath] = sha256Buffer(fs.readFileSync(absTarget));
      }
    } catch {
      // Ignore unreadable or non-file targets.
    }
  }
  return hashes;
}

/**
 * Load all valid `manifest.json` records across `.closure/trash` and legacy `.orison/trash`,
 * sorted newest-first by `createdAt` (with deterministic `opId` tie-breaking).
 */
export function readAllTrashManifestsSorted(projectPath: string): LoadedTrashManifestRecord[] {
  const records: LoadedTrashManifestRecord[] = [];
  for (const wsDir of [WORKSPACE_DIRECTORY_NAME, LEGACY_WORKSPACE_DIRECTORY_NAME]) {
    const trashRoot = path.join(projectPath, wsDir, 'trash');
    if (!fs.existsSync(trashRoot)) continue;
    try {
      for (const dirent of fs.readdirSync(trashRoot, { withFileTypes: true })) {
        if (!dirent.isDirectory()) continue;
        const manifestFile = path.join(trashRoot, dirent.name, 'manifest.json');
        if (!fs.existsSync(manifestFile)) continue;
        try {
          const parsedManifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as TrashManifest;
          if (
            parsedManifest &&
            parsedManifest.version === 1 &&
            typeof parsedManifest.opId === 'string'
          ) {
            records.push({ manifest: parsedManifest, manifestFile });
          }
        } catch {
          // Skip malformed manifest.
        }
      }
    } catch {
      // Skip unreadable trash dir.
    }
  }
  records.sort((a, b) => {
    const byTime = b.manifest.createdAt.localeCompare(a.manifest.createdAt);
    return byTime !== 0 ? byTime : b.manifest.opId.localeCompare(a.manifest.opId);
  });
  return records;
}

/**
 * Compute 9A non-latest / whole-file-overwrite warning metadata for a trash entry.
 */
export function computeTrashEntryRestoreRiskMeta(input: {
  projectPath: string;
  manifest: TrashManifest;
  manifestFile?: string;
  allSortedRecords: readonly LoadedTrashManifestRecord[];
}): TrashEntryRestoreRiskMeta {
  const { projectPath, manifest, manifestFile, allSortedRecords } = input;
  const idx = allSortedRecords.findIndex((rec) => rec.manifest.opId === manifest.opId);
  const newerEntriesCount =
    idx >= 0
      ? idx
      : allSortedRecords.filter(
          (rec) =>
            rec.manifest.opId !== manifest.opId && rec.manifest.createdAt > manifest.createdAt,
        ).length;

  let baselineMs = Date.parse(manifest.createdAt);
  if (!Number.isFinite(baselineMs)) baselineMs = 0;
  if (manifestFile) {
    try {
      const mStat = fs.statSync(manifestFile);
      if (Number.isFinite(mStat.mtimeMs) && mStat.mtimeMs > baselineMs) {
        baselineMs = mStat.mtimeMs;
      }
    } catch {
      // Ignore stat error.
    }
  }

  const willOverwriteWholeFiles: string[] = [];
  const modifiedAfterArchiveFiles: string[] = [];
  const seenWhole = new Set<string>();
  const seenModified = new Set<string>();
  const postHashes = manifest.postDeleteFileHashes;

  for (const fileEntry of manifest.backedUpFiles ?? []) {
    const rel = normalizeRelPath(fileEntry.relativePath);
    let absTarget: string;
    try {
      absTarget = path.join(projectPath, fileEntry.relativePath);
      assertWithinProject(projectPath, absTarget);
    } catch {
      continue;
    }

    const existsNow = fs.existsSync(absTarget);
    let currentHash: string | undefined;
    let currentMtimeMs: number | undefined;
    if (existsNow) {
      try {
        const st = fs.statSync(absTarget);
        if (st.isFile()) {
          currentMtimeMs = st.mtimeMs;
          currentHash = sha256Buffer(fs.readFileSync(absTarget));
        }
      } catch {
        // Ignore unreadable file.
      }
    }

    if (
      fileEntry.existed &&
      (isWholeProjectSharedFile(rel) ||
        (existsNow && (!fileEntry.sha256 || currentHash !== fileEntry.sha256)))
    ) {
      if (!seenWhole.has(rel)) {
        seenWhole.add(rel);
        willOverwriteWholeFiles.push(rel);
      }
    }

    if (postHashes) {
      const expectedAfterDelete = postHashes[fileEntry.relativePath] ?? postHashes[rel];
      const changed =
        expectedAfterDelete !== undefined
          ? !existsNow || currentHash !== expectedAfterDelete
          : existsNow;
      if (changed && !seenModified.has(rel)) {
        seenModified.add(rel);
        modifiedAfterArchiveFiles.push(rel);
      }
    } else if (
      existsNow &&
      currentMtimeMs !== undefined &&
      baselineMs > 0 &&
      currentMtimeMs > baselineMs + 1000
    ) {
      if (!seenModified.has(rel)) {
        seenModified.add(rel);
        modifiedAfterArchiveFiles.push(rel);
      }
    }
  }

  return {
    isNonLatest: newerEntriesCount > 0 || modifiedAfterArchiveFiles.length > 0,
    newerEntriesCount,
    willOverwriteWholeFiles,
    ...(modifiedAfterArchiveFiles.length > 0 ? { modifiedAfterArchiveFiles } : {}),
  };
}

/**
 * Inspect `createMilestoneCheckpoint` output before trash restore and expose either
 * `preRestoreGitCommitOid` or a clear failure/skip warning for frontend display.
 */
export function extractPreRestoreCheckpointMeta(preAnchor: MilestoneCheckpointResult | undefined): {
  preRestoreGitCommitOid?: string;
  preRestoreGitCheckpointWarning?: string;
} {
  if (!preAnchor) {
    return { preRestoreGitCheckpointWarning: 'checkpoint-result-missing' };
  }
  const oid = preAnchor.oid ?? preAnchor.headOid ?? undefined;
  if (oid && preAnchor.reason !== 'error') {
    return {
      preRestoreGitCommitOid: oid,
      ...(preAnchor.error ? { preRestoreGitCheckpointWarning: preAnchor.error } : {}),
    };
  }
  return {
    ...(oid ? { preRestoreGitCommitOid: oid } : {}),
    preRestoreGitCheckpointWarning: preAnchor.error ?? preAnchor.reason ?? 'checkpoint-not-created',
  };
}

/**
 * 10A: Snapshot `source='amendment'` world patches and their parent slices for a chapter being
 * deleted/rolled back, merging parent `closure_world_slice` rows BEFORE any child `closure_world_patch`
 * group in `backedUpSqliteRows` so `restoreBackedUpSqliteRowsInTx` remains 100% FK-safe and atomic.
 */
export function snapshotChapterAmendmentWorldRows(
  db: Database.Database,
  projectId: string,
  chapterId: string,
  episodeIds: readonly string[],
  backedUpSqliteRows: TrashBackedUpSqliteTableRows[],
): void {
  if (
    !projectId ||
    !hasSqliteTable(db, 'closure_world_slice') ||
    !hasSqliteTable(db, 'closure_world_patch')
  ) {
    return;
  }
  const epSet = new Set<string>([chapterId, ...episodeIds]);
  const epJson = JSON.stringify([...epSet]);
  const sliceMatchCond = `(episode_id IN (SELECT value FROM json_each(?)) OR (episode_id IS NULL AND (id IN (SELECT value FROM json_each(?)) OR (instr(id, ':') > 1 AND substr(id, 1, instr(id, ':') - 1) IN (SELECT value FROM json_each(?))))))`;

  const amendPatchRows = db
    .prepare(
      `SELECT * FROM closure_world_patch WHERE project_id = ? AND source = 'amendment' AND slice_id IN (SELECT id FROM closure_world_slice WHERE project_id = ? AND ${sliceMatchCond})`,
    )
    .all(projectId, projectId, epJson, epJson, epJson) as Array<Record<string, unknown>>;
  if (amendPatchRows.length === 0) return;

  const allMatchingSlices = db
    .prepare(`SELECT * FROM closure_world_slice WHERE project_id = ? AND ${sliceMatchCond}`)
    .all(projectId, epJson, epJson, epJson) as Array<Record<string, unknown>>;

  const mergeUniqueById = (
    target: Array<Record<string, unknown>>,
    incoming: readonly Record<string, unknown>[],
  ) => {
    const seen = new Set(target.map((r) => String(r.id ?? JSON.stringify(r))));
    for (const row of incoming) {
      const key = String(row.id ?? JSON.stringify(row));
      if (!seen.has(key)) {
        seen.add(key);
        target.push(row);
      }
    }
  };

  const existingSliceGroup = backedUpSqliteRows.find((g) => g.table === 'closure_world_slice');
  if (existingSliceGroup) {
    mergeUniqueById(existingSliceGroup.rows, allMatchingSlices);
  } else if (allMatchingSlices.length > 0) {
    const patchIdx = backedUpSqliteRows.findIndex((g) => g.table === 'closure_world_patch');
    if (patchIdx >= 0) {
      backedUpSqliteRows.splice(patchIdx, 0, {
        table: 'closure_world_slice',
        rows: [...allMatchingSlices],
      });
    } else {
      backedUpSqliteRows.push({ table: 'closure_world_slice', rows: [...allMatchingSlices] });
    }
  }

  const existingPatchGroup = backedUpSqliteRows.find((g) => g.table === 'closure_world_patch');
  if (existingPatchGroup) {
    mergeUniqueById(existingPatchGroup.rows, amendPatchRows);
  } else {
    backedUpSqliteRows.push({ table: 'closure_world_patch', rows: [...amendPatchRows] });
  }

  const hasCheckpointBackup = backedUpSqliteRows.some(
    (g) => g.table === 'closure_world_checkpoint',
  );
  if (!hasCheckpointBackup && hasSqliteTable(db, 'closure_world_checkpoint')) {
    const cpRows = db
      .prepare('SELECT * FROM closure_world_checkpoint WHERE project_id = ?')
      .all(projectId) as Array<Record<string, unknown>>;
    if (cpRows.length > 0) {
      backedUpSqliteRows.push({ table: 'closure_world_checkpoint', rows: cpRows });
    }
  }
}
