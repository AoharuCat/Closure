import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
  type DeleteImpactReport,
  type DeleteTarget,
  type ExternalCleanupHint,
} from '@closure/shared-contracts';
import { deleteImpactRefSchema, deleteTargetSchema } from '@closure/shared-contracts/server';
import { readAtlasDocument, type AtlasWorkspace } from '@closure/shared-contracts/atlas';
import type { StudioMediaUse } from '@closure/shared-contracts/contracts/image-studio';
import {
  deleteReassignmentsSchema,
  extendedChapterDeletePolicySchema,
  type ExtendedChapterDeletePolicy,
} from '../safeDeleteSchemas';
import { getDb } from '@closure/storage-engine/db';
import { getProject, getProjectById } from '@closure/storage-engine/db/projectRepository';
import { existsAsync, readTextOrNullAsync } from '@closure/storage-engine/fs/asyncAtomicFs';
import { STUDIO_STATE_RELATIVE, type StudioState } from '@closure/media-research/imageStudio/store';

export const SAFE_DELETE_IPC_CHANNELS = {
  previewImpact: 'delete:preview-impact',
  executeSafe: 'delete:execute-safe',
  rollbackChapter: 'delete:rollback-chapter',
  listTrash: 'delete:list-trash',
  restoreTrash: 'delete:restore-trash',
} as const;

export {
  deleteImpactRefSchema,
  deleteReassignmentsSchema,
  extendedChapterDeletePolicySchema,
  type ExtendedChapterDeletePolicy,
};

export const previewDeleteImpactInputSchema = z.object({
  projectPath: z.string().min(1),
  target: deleteTargetSchema,
  confirmUnlockLocked: z.boolean().optional(),
  allowNonLatestChapterRemove: z.boolean().optional(),
});
export type PreviewDeleteImpactInput = z.infer<typeof previewDeleteImpactInputSchema> & {
  allowAdult?: boolean;
};

export type TrashProjectDirPort = (projectPath: string) => Promise<void>;

export const executeSafeDeleteInputSchema = z.object({
  projectPath: z.string().min(1),
  target: deleteTargetSchema,
  operationId: z.string().min(1).optional(),
  chapterPolicy: extendedChapterDeletePolicySchema.optional(),
  confirmUnlockLocked: z.boolean().optional(),
  forceHardConflicts: z.boolean().optional(),
  dryRun: z.boolean().optional(),
  /**
   * 显式二次确认物理永久删除契约（仅当用户明确要求绕过系统回收站永久删除时为 true）。
   * 回收站失败时绝不静默降级为物理 rm -rf（M-P0-01）。
   */
  permanentDeleteConfirmed: z.boolean().optional(),
  reassignments: deleteReassignmentsSchema.optional(),
});
export type ExecuteSafeDeleteInput = z.infer<typeof executeSafeDeleteInputSchema> & {
  trashProjectDir?: TrashProjectDirPort;
  allowAdult?: boolean;
};

export const executeChapterRollbackInputSchema = z.object({
  projectPath: z.string().min(1),
  chapterId: z.string().min(1).optional(),
  policy: z.enum(['rollback_latest_keep_episode', 'rollback_latest_with_episode']).optional(),
  operationId: z.string().min(1).optional(),
  dryRun: z.boolean().optional(),
});
export type ExecuteChapterRollbackInput = z.infer<typeof executeChapterRollbackInputSchema> & {
  allowAdult?: boolean;
};

export const listTrashEntriesInputSchema = z.object({
  projectPath: z.string().min(1),
  limit: z.number().int().positive().max(200).optional(),
});
export type ListTrashEntriesInput = z.infer<typeof listTrashEntriesInputSchema> & {
  allowAdult?: boolean;
};

export const restoreTrashEntryInputSchema = z.object({
  projectPath: z.string().min(1),
  opId: z.string().min(1),
});
export type RestoreTrashEntryInput = z.infer<typeof restoreTrashEntryInputSchema> & {
  allowAdult?: boolean;
};

export interface TrashBackedUpFile {
  relativePath: string;
  backupFile: string;
  existed: boolean;
  sha256?: string;
}

export interface TrashBackedUpSqliteTableRows {
  table: string;
  rows: Array<Record<string, unknown>>;
}

export interface TrashManifest {
  version: 1;
  opId: string;
  createdAt: string;
  restoredAt?: string;
  restorable?: boolean;
  operationKind: 'safe_delete' | 'chapter_rollback';
  projectId: string;
  workId?: string;
  ratingScope?: 'general' | 'adult_only';
  target: DeleteTarget;
  chapterPolicy?: ExtendedChapterDeletePolicy;
  summaryZh: string;
  preDeleteGitCommitOid?: string;
  backedUpFiles: TrashBackedUpFile[];
  backedUpSqliteRows: TrashBackedUpSqliteTableRows[];
  studioTrashAssetIds?: string[];
  studioDetachedUses?: StudioMediaUse[];
  removedRefs: string[];
  updatedRefs: string[];
  postDeleteFileHashes?: Record<string, string>;
  isNonLatest?: boolean;
  newerEntriesCount?: number;
  willOverwriteWholeFiles?: string[];
  modifiedAfterArchiveFiles?: string[];
}

export interface ExecuteSafeDeleteResult {
  ok: boolean;
  applied: boolean;
  dryRun: boolean;
  opId: string;
  report: DeleteImpactReport;
  removedRefs: string[];
  updatedRefs: string[];
  externalCleanupHints: ExternalCleanupHint[];
  trashManifestPath?: string;
  preDeleteGitCommitOid?: string;
  sqliteCleanedRows: number;
  error?: string;
}

export interface AtlasSelectiveRollbackSummary {
  undoneOperationIds: string[];
  skippedConflictOperationIds: string[];
  removedCandidateObjectIds: string[];
}

export interface ExecuteChapterRollbackResult {
  ok: boolean;
  rolledBack: boolean;
  dryRun: boolean;
  opId: string;
  chapterId: string;
  episodeIds: string[];
  policy: 'rollback_latest_keep_episode' | 'rollback_latest_with_episode';
  trashManifestPath?: string;
  preRollbackGitCommitOid?: string;
  removedRefs: string[];
  updatedRefs: string[];
  atlasRollbackSummary?: AtlasSelectiveRollbackSummary;
  sqliteSummary: {
    removedChunkAndSummaryEntries: number;
    removedChapterSummaries: number;
    removedWorldPatches: number;
    removedWorldSlices: number;
    removedWorldGenerations: number;
    rolledBackCustomDeltas: number;
    removedMentions: number;
    removedFeedbackRows: number;
  };
  error?: string;
}

export interface RestoreTrashEntryResult {
  ok: boolean;
  restored: boolean;
  opId: string;
  restoredFiles: string[];
  restoredSqliteRows: number;
  isNonLatest?: boolean;
  newerEntriesCount?: number;
  willOverwriteWholeFiles?: string[];
  modifiedAfterArchiveFiles?: string[];
  preRestoreGitCommitOid?: string;
  preRestoreGitCheckpointWarning?: string;
  error?: string;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function hasSqliteTable(db: ReturnType<typeof getDb>, tableName: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ? LIMIT 1")
      .get(tableName),
  );
}

export function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function sanitizeOpIdSegment(rawOpId: string): string {
  const cleaned = rawOpId
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 96);
  return cleaned || randomUUID();
}

export function resolveProjectIdentity(
  projectPath: string,
  doc: Record<string, any> | null,
): {
  projectId: string;
  workId: string;
} {
  const reg =
    getProject(projectPath) ??
    (typeof doc?.meta?.project_id === 'string' ? getProjectById(doc.meta.project_id) : undefined);
  const projectId =
    reg?.projectId ?? (typeof doc?.meta?.project_id === 'string' ? doc.meta.project_id : '');
  const workId = typeof doc?.meta?.id === 'string' ? doc.meta.id : '';
  return { projectId, workId };
}

export async function readAtlasWorkspaceFromDiskAsync(
  projectPath: string,
  projectId: string,
): Promise<{
  workspace: AtlasWorkspace | null;
  raw: string | null;
}> {
  const atlasPath = path.join(projectPath, 'maps', 'atlas.json');
  try {
    const raw = await readTextOrNullAsync(atlasPath);
    if (raw === null) return { workspace: null, raw: null };
    if (!projectId) return { workspace: null, raw };
    const parsed = readAtlasDocument(raw, projectId);
    return { workspace: parsed.status === 'ok' ? parsed.workspace : null, raw };
  } catch {
    return { workspace: null, raw: null };
  }
}

export async function readStudioStateRawAsync(projectPath: string): Promise<{
  state: StudioState | null;
  raw: string | null;
}> {
  const studioPath = path.join(projectPath, STUDIO_STATE_RELATIVE);
  try {
    const raw = await readTextOrNullAsync(studioPath);
    if (raw === null) return { state: null, raw: null };
    const parsed = JSON.parse(raw) as StudioState;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.media)) {
      return { state: null, raw };
    }
    return { state: parsed, raw };
  } catch {
    return { state: null, raw: null };
  }
}

/**
 * Checks whether consolidated `.closure/workspace.sqlite` (or legacy `.closure`/`.orison`
 * `inquiry/inquiry.sqlite`) exists on disk without creating any database files.
 */
export async function hasDeepInquirySqliteAsync(projectPath: string): Promise<boolean> {
  const workspaceDb = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'workspace.sqlite');
  const inquiryDb = path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'inquiry', 'inquiry.sqlite');
  const legacyInquiryDb = path.join(
    projectPath,
    LEGACY_WORKSPACE_DIRECTORY_NAME,
    'inquiry',
    'inquiry.sqlite',
  );
  return (
    (await existsAsync(workspaceDb)) ||
    (await existsAsync(inquiryDb)) ||
    (await existsAsync(legacyInquiryDb))
  );
}
