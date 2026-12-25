import path from 'node:path';
import {
  extractAtlasHistoryEpisodeIds,
  findActiveAtlasStoryChangeEntriesForTargets,
  planAtlasCascadeDeleteDeltas,
} from '@closure/shared-contracts/server';
import {
  applyAtlasCommand,
  makeAtlasCommand,
  serializeAtlasDocument,
  undoAtlasCommand,
  type AtlasDelta,
} from '@closure/shared-contracts/atlas';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import {
  atomicWriteFileAsync,
  ensureDirAsync,
  readBufferOrNullAsync,
  readTextOrNullAsync,
  removeIfExistsAsync,
  statOrNullAsync,
} from '@closure/storage-engine/fs/asyncAtomicFs';
import { snapshotToLocalHistory } from '@closure/storage-engine/fs/localHistory';
import { registerSelfWrite } from '../../fs/projectWatcher';
import { getLogger } from '@closure/shell-core/logger';
import { updateFrontmatterOrderIfPresent } from '../chapterFrontmatterOrderSync';
import {
  readAtlasWorkspaceFromDiskAsync,
  sha256Hex,
  type AtlasSelectiveRollbackSummary,
  type TrashBackedUpFile,
} from './typesAndSchemas';

export function bindExplicitEpisodeRefsBeforeShift(doc: Record<string, any>): void {
  const chapters = Array.isArray(doc.novel?.chapters) ? doc.novel.chapters : [];
  const outlines = Array.isArray(doc.episode_outlines) ? doc.episode_outlines : [];
  if (chapters.length === 0 || outlines.length === 0) return;
  for (const ch of chapters) {
    if (Array.isArray(ch.episodeRefs) && ch.episodeRefs.length > 0) continue;
    const matched = outlines.find((ep: any) => ep && ep.index === ch.sort_order);
    if (matched && typeof matched.id === 'string') {
      ch.episodeRefs = [matched.id];
    }
  }
}

export async function backupFileIntoTrashAsync(
  projectPath: string,
  trashOpDir: string,
  relativePath: string,
  backedUpFiles: TrashBackedUpFile[],
): Promise<void> {
  const normalizedRel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalizedRel || backedUpFiles.some((f) => f.relativePath === normalizedRel)) return;
  const absTarget = path.join(projectPath, normalizedRel);
  assertWithinProject(projectPath, absTarget);
  const backupRel = `files/${normalizedRel}`;
  const absBackup = path.join(trashOpDir, backupRel);
  const st = await statOrNullAsync(absTarget);
  if (!st || !st.isFile()) {
    backedUpFiles.push({
      relativePath: normalizedRel,
      backupFile: backupRel,
      existed: false,
    });
    return;
  }
  const bytes = await readBufferOrNullAsync(absTarget);
  if (bytes === null) {
    backedUpFiles.push({
      relativePath: normalizedRel,
      backupFile: backupRel,
      existed: false,
    });
    return;
  }
  await ensureDirAsync(path.dirname(absBackup));
  await atomicWriteFileAsync(absBackup, bytes);
  backedUpFiles.push({
    relativePath: normalizedRel,
    backupFile: backupRel,
    existed: true,
    sha256: sha256Hex(bytes),
  });
}

export async function updateChapterFrontmatterOrderIfPresentAsync(
  projectPath: string,
  chapter: Record<string, any>,
  trashOpDir?: string,
  backedUpFiles?: TrashBackedUpFile[],
): Promise<void> {
  const sections = Array.isArray(chapter.sections) ? chapter.sections : [];
  const relFiles =
    sections.length > 0
      ? sections.map((s: any) =>
          String(s.content_file ?? s.contentFile ?? `chapters/${chapter.id}.md`),
        )
      : [`chapters/${chapter.id}.md`];
  for (const rel of relFiles) {
    try {
      const abs = path.join(projectPath, rel);
      assertWithinProject(projectPath, abs);
      const content = await readTextOrNullAsync(abs);
      if (content === null) continue;
      if (typeof chapter.sort_order !== 'number' || !Number.isInteger(chapter.sort_order)) continue;
      const nextContent = updateFrontmatterOrderIfPresent(content, chapter.sort_order);
      if (nextContent !== content) {
        if (trashOpDir && backedUpFiles) {
          await backupFileIntoTrashAsync(projectPath, trashOpDir, rel, backedUpFiles);
        }
        registerSelfWrite(abs);
        await atomicWriteFileAsync(abs, nextContent);
      }
    } catch {
      // ignore optional frontmatter sync failures
    }
  }
}

export async function applyAtlasDeltasOnDiskAsync(
  projectPath: string,
  projectId: string,
  opId: string,
  deltas: AtlasDelta[],
): Promise<boolean> {
  if (!projectId || deltas.length === 0) return false;
  const { workspace } = await readAtlasWorkspaceFromDiskAsync(projectPath, projectId);
  if (!workspace) return false;
  const command = makeAtlasCommand(
    workspace,
    {
      operationId: `del_${opId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)}`,
      projectId,
      actor: { kind: 'author', id: 'author-safe-delete' },
    },
    deltas,
    'design_revision',
  );
  const applied = applyAtlasCommand(workspace, command);
  if (applied.receipt.status !== 'applied') return false;
  const atlasPath = path.join(projectPath, 'maps', 'atlas.json');
  assertWithinProject(projectPath, atlasPath);
  await ensureDirAsync(path.dirname(atlasPath));
  snapshotToLocalHistory(projectPath, atlasPath, undefined, { force: true });
  registerSelfWrite(atlasPath);
  await atomicWriteFileAsync(atlasPath, serializeAtlasDocument(applied.workspace));
  notifyUI({
    type: 'file:changed',
    projectPath,
    path: 'maps/atlas.json',
    paths: ['maps/atlas.json'],
  });
  return true;
}

/**
 * Selective history rollback of `intent === 'story_change'` entries in `maps/atlas.json`
 * whose `eventRef.payload.episodeId` (or `chapterId`) matches the rolled-back/deleted set,
 * using pure `undoAtlasCommand` so subsequent chapters and author hand-drawn edits are NEVER clobbered.
 */
export async function rollbackAtlasStoryChangesOnDiskAsync(input: {
  projectPath: string;
  projectId: string;
  opId: string;
  targetIds: ReadonlySet<string>;
  chapterId?: string;
  removedRefs: string[];
  updatedRefs: string[];
}): Promise<AtlasSelectiveRollbackSummary> {
  const empty: AtlasSelectiveRollbackSummary = {
    undoneOperationIds: [],
    skippedConflictOperationIds: [],
    removedCandidateObjectIds: [],
  };
  if (!input.projectId || input.targetIds.size === 0) return empty;
  const { workspace: initialWorkspace } = await readAtlasWorkspaceFromDiskAsync(
    input.projectPath,
    input.projectId,
  );
  if (!initialWorkspace) return empty;

  let currentWorkspace = initialWorkspace;
  const safeOpId = input.opId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
  const undoneOperationIds: string[] = [];
  const skippedConflictOperationIds: string[] = [];
  const removedCandidateObjectIds: string[] = [];

  // Pass 1: Selective reverse-chronological undo of active `story_change` history entries.
  const matchedEntries = findActiveAtlasStoryChangeEntriesForTargets(
    currentWorkspace,
    input.targetIds,
  );
  for (let idx = 0; idx < matchedEntries.length; idx += 1) {
    const entry = matchedEntries[idx]!;
    const undoRes = undoAtlasCommand(
      currentWorkspace,
      entry.operationId,
      {
        operationId: `rb_undo_${safeOpId}_${idx}`,
        projectId: input.projectId,
        baseRevision: currentWorkspace.revision,
        actor: { kind: 'author', id: 'author-safe-delete' },
      },
      { check: () => [] },
    );
    if (undoRes.receipt.status === 'applied') {
      currentWorkspace = undoRes.workspace;
      undoneOperationIds.push(entry.operationId);
      input.updatedRefs.push(`atlas.history.undo:${entry.operationId}`);
    } else {
      skippedConflictOperationIds.push(entry.operationId);
      getLogger().warn(
        {
          projectPath: input.projectPath,
          opId: input.opId,
          targetOperationId: entry.operationId,
          status: undoRes.receipt.status,
          diagnostics: undoRes.receipt.diagnostics,
        },
        'safeDelete: selective undoAtlasCommand skipped to preserve subsequent chapter or hand-drawn edits',
      );
    }
  }

  // Pass 2: Clean remaining candidate objects tied directly to the rolled-back chapter/episode
  // via bottom-up FK-safe cascade (skipping author-locked or layer-locked items).
  let candidateIdx = 0;
  for (const objId of Object.keys(currentWorkspace.objects)) {
    const obj = currentWorkspace.objects[objId];
    if (!obj || obj.adoption !== 'candidate') continue;
    const anyObj = obj as unknown as Record<string, unknown>;
    const matchesLegacySource =
      (input.chapterId !== undefined && anyObj.sourceChapterId === input.chapterId) ||
      (typeof anyObj.sourceEpisodeId === 'string' && input.targetIds.has(anyObj.sourceEpisodeId));
    const matchesCandidateEvent =
      obj.eventRef !== undefined &&
      extractAtlasHistoryEpisodeIds({
        historyId: obj.objectId,
        operationId: obj.objectId,
        revision: 0,
        actor: { id: 'author', kind: 'author' },
        intent: 'candidate',
        deltas: [],
        eventRef: obj.eventRef,
      }).some((id) => input.targetIds.has(id));
    if (!matchesLegacySource && !matchesCandidateEvent) continue;

    const plan = planAtlasCascadeDeleteDeltas(currentWorkspace, {
      kind: 'atlas_entity',
      collection: 'objects',
      id: objId,
    });
    if (plan.blockedByLocks.length > 0 || plan.deltas.length === 0) continue;
    const cmd = makeAtlasCommand(
      currentWorkspace,
      {
        operationId: `rb_cand_${safeOpId}_${candidateIdx++}`,
        projectId: input.projectId,
        actor: { kind: 'author', id: 'author-safe-delete' },
      },
      plan.deltas,
      'design_revision',
    );
    const applied = applyAtlasCommand(currentWorkspace, cmd);
    if (applied.receipt.status === 'applied') {
      currentWorkspace = applied.workspace;
      removedCandidateObjectIds.push(objId);
      input.removedRefs.push(`atlas.objects.${objId}`);
    }
  }

  if (currentWorkspace.revision !== initialWorkspace.revision) {
    const atlasPath = path.join(input.projectPath, 'maps', 'atlas.json');
    assertWithinProject(input.projectPath, atlasPath);
    await ensureDirAsync(path.dirname(atlasPath));
    snapshotToLocalHistory(input.projectPath, atlasPath, undefined, { force: true });
    registerSelfWrite(atlasPath);
    await atomicWriteFileAsync(atlasPath, serializeAtlasDocument(currentWorkspace));
    notifyUI({
      type: 'file:changed',
      projectPath: input.projectPath,
      path: 'maps/atlas.json',
      paths: ['maps/atlas.json'],
    });
  }

  return {
    undoneOperationIds,
    skippedConflictOperationIds,
    removedCandidateObjectIds,
  };
}

export async function removeBackedUpRelFilesAsync(
  projectPath: string,
  relPaths: readonly string[],
): Promise<void> {
  for (const rel of relPaths) {
    try {
      const absFile = path.join(projectPath, rel);
      assertWithinProject(projectPath, absFile);
      await removeIfExistsAsync(absFile);
    } catch {
      // ignore optional file cleanup errors
    }
  }
}
