import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { mergeTextCharLevelThreeWay } from '@closure/native-core';
import {
  withChapterAuthorProvenance,
  type ChapterAuthorProvenance,
  type CharThreeWayMergeResult,
  type ClosureDesktopApi,
} from '@closure/shared-contracts';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import {
  ChapterCasConflictError,
  commitChapterWriteUnlocked,
  computeChapterContentHash,
  type ChapterPostWriteDeps,
} from '../fs/chapterCommitKernel';
import { loadProject } from '@closure/storage-engine/sync/localProjectRepository';
import {
  assertNotInternalProjectMetadataPath,
  assertStrictlyInside,
  assertWithinProject,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';
import {
  createDomainActionRegistrar,
  type DomainActionRegistrar,
  type DomainActionRegistrarDefaults,
} from '../security/domainAction';

const SET_PROVENANCE_LOCK_CHANNEL = 'chapter:set-provenance-lock' as const;
const WRITE_FILE_CAS_CHANNEL = 'project:write-file-cas' as const;

type SetProvenanceLockInput = Parameters<ClosureDesktopApi['chapter']['setProvenanceLock']>[0];
type SetProvenanceLockResult = Awaited<
  ReturnType<ClosureDesktopApi['chapter']['setProvenanceLock']>
>;
type WriteFileCasInput = Parameters<ClosureDesktopApi['project']['writeFileCas']>[0];
type WriteFileCasResult = Awaited<ReturnType<ClosureDesktopApi['project']['writeFileCas']>>;

const setProvenanceLockSchema = z
  .object({
    projectPath: z.string().trim().min(1),
    chapterId: z.string().trim().min(1).max(160).optional(),
    chapterPath: z.string().trim().min(1).optional(),
    locked: z.boolean(),
    expectedContentHash: z.string().trim().min(1).max(128).optional(),
    casBaseContent: z.string().optional(),
  })
  .strict();

const writeFileCasSchema = z
  .object({
    projectPath: z.string().trim().min(1),
    fullPath: z.string().trim().min(1),
    content: z.string(),
    expectedContentHash: z.string().trim().min(1).max(128).optional(),
    casBaseContent: z.string().nullable().optional(),
    chapterId: z.string().trim().min(1).max(160).optional(),
    forceOverwrite: z.boolean().optional(),
  })
  .strict();

export interface RegisterChapterProvenanceIpcOptions {
  readonly registrarDefaults?: DomainActionRegistrarDefaults;
  readonly deps?: ChapterPostWriteDeps;
}

function toCasMergePreviewDto(preview: CharThreeWayMergeResult) {
  return {
    ok: preview.ok,
    strategy: preview.strategy,
    hasConflict: !preview.ok || preview.conflicts.length > 0,
    conflictCount: preview.conflicts.length,
    autoMergedHunkCount: preview.autoMergedHunkCount,
    mergedText: preview.mergedText,
    hasLockedViolation: preview.hasLockedViolation,
    conflicts: preview.conflicts,
  };
}

function resolveChapterTarget(
  projectPath: string,
  chapterId?: string,
  chapterPath?: string,
): { chapterId: string; relPosix: string; absPath: string } {
  const root = path.resolve(projectPath);
  const chaptersDir = path.join(root, 'chapters');
  let relPosix = '';
  let resolvedId = chapterId?.trim() ?? '';

  if (chapterPath?.trim()) {
    const raw = chapterPath.trim();
    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw);
    relPosix = path.relative(root, abs).replace(/\\/g, '/').replace(/^\/+/, '');
  } else if (resolvedId) {
    try {
      const doc = loadProject(root) as {
        novel?: { chapters?: Array<{ id?: string; sections?: Array<{ content_file?: string }> }> };
      } | null;
      const contentFile = doc?.novel?.chapters
        ?.find((c) => c?.id === resolvedId)
        ?.sections?.[0]?.content_file?.trim();
      if (contentFile) relPosix = contentFile.replace(/\\/g, '/').replace(/^\/+/, '');
    } catch {
      /* fall through to canonical path */
    }
    if (!relPosix) relPosix = `chapters/${resolvedId}.md`;
  } else {
    throw new Error('chapter-provenance: chapterId or chapterPath is required');
  }

  const absPath = path.resolve(root, relPosix);
  assertWithinProject(root, absPath);
  assertStrictlyInside(chaptersDir, absPath);
  assertNotInternalProjectMetadataPath(absPath, root);
  assertWritableSafePath(absPath);

  if (!resolvedId) {
    resolvedId = path.basename(absPath, path.extname(absPath)) || 'chapter';
  }
  return { chapterId: resolvedId, relPosix, absPath };
}

function buildCasConflictResponse(
  err: ChapterCasConflictError,
  currentDiskContent: string,
  incomingContent: string,
  casBaseContent?: string | null,
) {
  const preview =
    err.mergePreview ??
    (typeof casBaseContent === 'string'
      ? mergeTextCharLevelThreeWay(casBaseContent, currentDiskContent, incomingContent)
      : undefined);
  return {
    ok: false as const,
    kind: 'cas-conflict' as const,
    chapterId: err.chapterId,
    expectedContentHash: err.expectedContentHash,
    actualContentHash: err.actualContentHash,
    currentDiskContent,
    ...(preview ? { mergePreview: toCasMergePreviewDto(preview) } : {}),
  };
}

export async function setChapterProvenanceLockUnlocked(
  input: SetProvenanceLockInput,
  deps?: ChapterPostWriteDeps,
): Promise<SetProvenanceLockResult> {
  const target = resolveChapterTarget(input.projectPath, input.chapterId, input.chapterPath);
  if (!existsSync(target.absPath)) {
    throw new Error(`chapter-provenance: chapter file not found (${target.relPosix})`);
  }
  const existingContent = decodeFileToUtf8(readFileSync(target.absPath));
  const nextProvenance: ChapterAuthorProvenance = input.locked ? 'human_locked' : 'human_edited';
  const nextContent = withChapterAuthorProvenance(existingContent, nextProvenance);
  const expectedContentHash =
    input.expectedContentHash?.trim() ||
    (typeof input.casBaseContent === 'string'
      ? computeChapterContentHash(input.casBaseContent)
      : undefined);

  try {
    const committed = await commitChapterWriteUnlocked({
      projectPath: input.projectPath,
      chapterId: target.chapterId,
      relativePath: target.relPosix,
      absPath: target.absPath,
      existingContent,
      incomingContent: nextContent,
      mode: 'draft_autosave',
      reason: input.locked ? 'chapter_provenance_lock' : 'chapter_provenance_unlock',
      preserveFrontmatter: false,
      expectedContentHash,
      casBaseContent: input.casBaseContent,
      allowLockedOverride: true,
      captureSwipes: false,
      deps,
    });
    return {
      ok: true,
      chapterId: target.chapterId,
      relativePath: committed.relativePath,
      provenance: nextProvenance,
      locked: input.locked,
      contentHash: committed.contentHash,
      writtenContent: committed.writtenContent,
    };
  } catch (err) {
    if (err instanceof ChapterCasConflictError) {
      return buildCasConflictResponse(err, existingContent, nextContent, input.casBaseContent);
    }
    throw err;
  }
}

export async function writeChapterFileCasUnlocked(
  input: WriteFileCasInput,
  deps?: ChapterPostWriteDeps,
): Promise<WriteFileCasResult> {
  const target = resolveChapterTarget(input.projectPath, input.chapterId, input.fullPath);
  const existingContent = existsSync(target.absPath)
    ? decodeFileToUtf8(readFileSync(target.absPath))
    : null;
  const expectedContentHash =
    input.forceOverwrite === true
      ? undefined
      : input.expectedContentHash?.trim() ||
        (typeof input.casBaseContent === 'string'
          ? computeChapterContentHash(input.casBaseContent)
          : undefined);

  try {
    const committed = await commitChapterWriteUnlocked({
      projectPath: input.projectPath,
      chapterId: target.chapterId,
      relativePath: target.relPosix,
      absPath: target.absPath,
      existingContent,
      incomingContent: input.content,
      mode: 'draft_autosave',
      reason: 'editor_write_file_cas',
      preserveFrontmatter: false,
      expectedContentHash,
      casBaseContent: input.casBaseContent,
      allowLockedOverride: true,
      captureSwipes: false,
      deps,
    });
    return {
      ok: true,
      chapterId: target.chapterId,
      relativePath: committed.relativePath,
      contentHash: committed.contentHash,
      writtenContent: committed.writtenContent,
    };
  } catch (err) {
    if (err instanceof ChapterCasConflictError) {
      return buildCasConflictResponse(
        err,
        existingContent ?? '',
        input.content,
        input.casBaseContent,
      );
    }
    throw err;
  }
}

function resolveScopedTargetPath(projectPath: string, rawPath: string): string {
  const trimmed = rawPath.trim();
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(projectPath, trimmed);
}

export function registerChapterProvenanceIpc(
  options: RegisterChapterProvenanceIpcOptions = {},
): DomainActionRegistrar {
  const registrar = createDomainActionRegistrar({
    frame: 'main',
    auth: 'project-bound',
    redactDto: true,
    ...options.registrarDefaults,
  });

  registrar.action<[SetProvenanceLockInput], SetProvenanceLockResult>({
    channel: SET_PROVENANCE_LOCK_CHANNEL,
    schema: setProvenanceLockSchema,
    sandboxWrite: 'write',
    pathScope: (_e, input) => ({
      mode: 'write',
      paths: input.chapterPath
        ? [input.projectPath, resolveScopedTargetPath(input.projectPath, input.chapterPath)]
        : [input.projectPath],
    }),
    projectLock: true,
    handler: (ctx, input) =>
      setChapterProvenanceLockUnlocked(
        { ...input, projectPath: ctx.projectPath ?? input.projectPath },
        options.deps,
      ),
  });

  registrar.action<[WriteFileCasInput], WriteFileCasResult>({
    channel: WRITE_FILE_CAS_CHANNEL,
    schema: writeFileCasSchema,
    sandboxWrite: 'write',
    pathScope: (_e, input) => ({
      mode: 'write',
      paths: [input.projectPath, resolveScopedTargetPath(input.projectPath, input.fullPath)],
    }),
    projectLock: true,
    handler: (ctx, input) =>
      writeChapterFileCasUnlocked(
        { ...input, projectPath: ctx.projectPath ?? input.projectPath },
        options.deps,
      ),
  });

  return registrar;
}
