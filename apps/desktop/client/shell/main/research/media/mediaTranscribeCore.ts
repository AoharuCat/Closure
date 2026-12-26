import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';
import { foldPathForDenyOrKey, type Material } from '@closure/shared-contracts';
import { existsAsync } from '@closure/storage-engine/fs/asyncAtomicFs';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  assertNotInternalProjectMetadataPath,
  assertSafePath,
  assertWithinProject,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';
import { isRestrictedAdultRelativePath } from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  runAsrTranscribe,
  type AsrTranscribeResult,
} from '@closure/media-research/research/media/asrTranscribe';
import { LocalMediaRuntime } from '@closure/media-research/research/media/localMediaRuntime';
import type { MediaExecutables } from '@closure/media-research/research/media/mediaProcess';
import { getMaterialRow, listMaterialRows } from '../../db/materialIndexer';
import type { mediaTranscribeInputSchema } from './mediaToolHandlers';

async function tryRealpath(target: string): Promise<string> {
  try {
    return typeof fsPromises.realpath === 'function'
      ? await fsPromises.realpath(target)
      : path.resolve(target);
  } catch {
    return path.resolve(target);
  }
}

function normalizeFsKey(p: string): string {
  return foldPathForDenyOrKey(p);
}

function isUninitializedMaterialDbError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; message?: unknown };
  const code = typeof rec.code === 'string' ? rec.code : '';
  const msg = typeof rec.message === 'string' ? rec.message.toLowerCase() : '';
  return code === 'ENOENT' || msg.includes('no such table');
}

export interface ExecuteMediaTranscribeCoreOptions {
  readonly input: z.infer<typeof mediaTranscribeInputSchema>;
  readonly projectPath: string;
  readonly projectId: string;
  readonly allowAdult: boolean;
  readonly signal: AbortSignal;
  readonly assertCurrent?: () => void;
  readonly executables?: MediaExecutables;
  readonly getMaterial?: (materialId: string) => Material | null;
}

function resolveAuthorizedProjectMaterial(options: {
  readonly projectId: string;
  readonly allowAdult: boolean;
  readonly materialId: string;
  readonly assertCurrent?: () => void;
  readonly getMaterial?: (materialId: string) => Material | null;
}): Material {
  options.assertCurrent?.();
  const material = (options.getMaterial ?? getMaterialRow)(options.materialId);
  if (!material || material.status === 'delete-pending' || material.status === 'failed')
    throw new Error('media-material-not-available');
  const isAdultMaterial = material.ratingScope === 'adult_only';
  const isCrossProject =
    (material.scope === 'project' && material.projectId !== options.projectId) ||
    (material.scope === 'global' &&
      typeof material.projectId === 'string' &&
      material.projectId.length > 0 &&
      material.projectId !== options.projectId);
  if (isCrossProject) {
    throw new Error(
      isAdultMaterial ? 'media-material-dual-track-isolated' : 'media-material-project-mismatch',
    );
  }
  if (isAdultMaterial && !options.allowAdult) {
    throw new Error('media-material-dual-track-isolated');
  }
  return material;
}

/** Single-source ASR transcription core shared by `media_transcribe` tool and `materials:transcribe-media` IPC. */
export async function executeMediaTranscribeCore(
  options: ExecuteMediaTranscribeCoreOptions,
): Promise<AsrTranscribeResult> {
  const {
    input,
    projectPath,
    projectId,
    allowAdult,
    signal,
    assertCurrent,
    executables,
    getMaterial,
  } = options;
  assertCurrent?.();
  signal.throwIfAborted();
  assertNotShowcaseSandboxWrite({ projectId, projectPath });
  assertNotShowcaseSandboxBilling({ projectId, projectPath });
  assertWritableSafePath(projectPath);

  let sourceAbsPath: string;
  let sourceLabel: string;

  if (input.materialId) {
    const material = resolveAuthorizedProjectMaterial({
      projectId,
      allowAdult,
      materialId: input.materialId,
      assertCurrent,
      getMaterial,
    });
    if (material.scope !== 'project') throw new Error('media-project-material-required');
    if (material.kind === 'media' && material.quality.mediaEvidence) {
      const media = new LocalMediaRuntime({
        projectPath,
        projectId,
        parentId: projectId,
        assertCurrent: assertCurrent ?? (() => {}),
        executables,
      });
      try {
        const view = media.readMaterialView(material);
        const snapshotCandidate = path.join(
          projectPath,
          'materials',
          '.derived',
          '.media',
          material.materialId,
          view.source.sourceByteHash.slice(7),
          `original.${material.format}`,
        );
        sourceAbsPath = (await existsAsync(snapshotCandidate))
          ? snapshotCandidate
          : path.resolve(projectPath, view.source.sourcePath);
        sourceLabel = material.name || path.basename(view.source.sourcePath);
      } finally {
        await media.close();
      }
    } else if (material.provenance?.sourcePath) {
      sourceAbsPath = path.resolve(projectPath, material.provenance.sourcePath);
      sourceLabel = material.name || path.basename(material.provenance.sourcePath);
    } else {
      throw new Error('media-material-source-unavailable');
    }
  } else {
    sourceAbsPath = path.resolve(projectPath, input.filePath!);
    sourceLabel = path.basename(sourceAbsPath);
    assertSafePath(sourceAbsPath);
    assertWithinProject(projectPath, sourceAbsPath);
    const realProjectRoot = await tryRealpath(projectPath);
    const realSourceAbs = await tryRealpath(sourceAbsPath);
    assertNotInternalProjectMetadataPath(sourceAbsPath, projectPath);
    assertNotInternalProjectMetadataPath(realSourceAbs, realProjectRoot);
    if (!allowAdult) {
      const relCandidates = [
        path.relative(projectPath, sourceAbsPath).replace(/\\/g, '/'),
        path.relative(realProjectRoot, realSourceAbs).replace(/\\/g, '/'),
      ];
      for (const relPath of relCandidates) {
        if (isRestrictedAdultRelativePath(relPath)) {
          throw new Error('media-material-dual-track-isolated');
        }
        const derivedMatch = /^materials\/\.derived\/\.media\/([^/]+)\//i.exec(relPath);
        if (derivedMatch?.[1]) {
          let derivedMat: Material | null = null;
          try {
            derivedMat = (getMaterial ?? getMaterialRow)(derivedMatch[1]);
          } catch (err) {
            if (!isUninitializedMaterialDbError(err)) {
              throw new Error('media-material-dual-track-isolated');
            }
          }
          if (derivedMat?.ratingScope === 'adult_only') {
            throw new Error('media-material-dual-track-isolated');
          }
        }
      }
      if (!getMaterial) {
        let rows: Material[] = [];
        try {
          rows = listMaterialRows('project', projectId);
        } catch (err) {
          if (!isUninitializedMaterialDbError(err)) {
            throw new Error('media-material-dual-track-isolated');
          }
          rows = [];
        }
        const targetKeys = new Set([normalizeFsKey(sourceAbsPath), normalizeFsKey(realSourceAbs)]);
        let matchedAdult = false;
        for (const row of rows) {
          if (row.ratingScope !== 'adult_only') continue;
          const rel = row.provenance?.sourcePath;
          if (typeof rel !== 'string' || !rel.trim()) continue;
          const candidates = [
            path.resolve(projectPath, rel),
            path.resolve(projectPath, 'materials', rel),
          ];
          for (const abs of candidates) {
            if (
              targetKeys.has(normalizeFsKey(abs)) ||
              targetKeys.has(normalizeFsKey(await tryRealpath(abs)))
            ) {
              matchedAdult = true;
              break;
            }
          }
          if (matchedAdult) break;
        }
        if (matchedAdult) throw new Error('media-material-dual-track-isolated');
      }
    }
    sourceAbsPath = realSourceAbs;
  }

  assertSafePath(sourceAbsPath);
  assertWithinProject(projectPath, sourceAbsPath);

  const result = await runAsrTranscribe(
    {
      projectPath,
      sourceAbsPath,
      sourceLabel,
      range: input.range,
      language: input.language,
      mode: input.mode,
      maxCues: input.maxCues,
      maxBytes: input.maxBytes,
      signal,
    },
    {
      ...(executables?.ffmpeg ? { ffmpegPath: executables.ffmpeg } : {}),
      withWriteLock: (fn) => withProjectLock(projectPath, fn),
    },
  );

  if (input.materialId) {
    resolveAuthorizedProjectMaterial({
      projectId,
      allowAdult,
      materialId: input.materialId,
      assertCurrent,
      getMaterial,
    });
  }
  assertCurrent?.();
  signal.throwIfAborted();
  return result;
}
