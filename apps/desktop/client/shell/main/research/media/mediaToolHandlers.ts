import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  doesEffectiveRatingTrackAllowAdult,
  foldPathForDenyOrKey,
  type Material,
} from '@closure/shared-contracts';
import {
  DEFAULT_MEDIA_LIMITS,
  mediaObserveInputSchema,
  mediaSubtitlesInputSchema,
  type MediaLimits,
  type MediaObservation,
} from '@closure/shared-contracts/contracts/media-evidence';
import type {
  ToolHandler,
  ToolHandlerContext,
  ToolExecuteResponse,
} from '../../ipc/toolHandlers/types';
import { isRestrictedAdultRelativePath } from '@closure/shell-core/core/restrictedBlockSanitizer';
import { effectApplied } from '../../ipc/toolHandlers/effectEvidence';
import {
  assertNotInternalProjectMetadataPath,
  assertSafePath,
  assertWithinProject,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { getMaterialRow, listMaterialRows } from '../../db/materialIndexer';
import { runAsrTranscribe } from '@closure/media-research/research/media/asrTranscribe';
import { LocalMediaRuntime } from '@closure/media-research/research/media/localMediaRuntime';
import type { MediaExecutables } from '@closure/media-research/research/media/mediaProcess';
import { fetchPublicVideoEvidence } from './publicVideoIngest';
import { readTranscriptEvidence } from '@closure/shell-core/research/media/transcriptEvidence';

function tryRealpath(target: string): string {
  try {
    return typeof realpathSync.native === 'function'
      ? realpathSync.native(target)
      : realpathSync(target);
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

export const mediaTranscribeInputSchema = z
  .object({
    materialId: z.string().trim().min(1).optional(),
    filePath: z.string().trim().min(1).optional(),
    range: z
      .object({
        startMs: z.number().int().min(0),
        endMs: z.number().int().positive(),
      })
      .refine((r) => r.endMs > r.startMs, { message: 'endMs 必须大于 startMs' })
      .optional(),
    language: z.string().trim().min(1).max(32).optional(),
    mode: z.enum(['auto', 'api', 'local']).optional(),
    maxCues: z.number().int().min(1).max(1000).optional(),
    maxBytes: z.number().int().min(1024).max(256_000).optional(),
  })
  .refine((d) => Boolean(d.materialId || d.filePath), {
    message: 'materialId 或 filePath 必须提供其一',
  });

export const videoFetchEvidenceInputSchema = z.object({
  url: z.string().trim().min(1),
  mode: z.enum(['auto', 'subtitles', 'video']).optional(),
  subLangs: z.string().trim().min(1).max(120).optional(),
  maxCues: z.number().int().min(1).max(1000).optional(),
  maxBytes: z.number().int().min(1024).max(256_000).optional(),
});

/** All fields are supplied by the trusted main owner, never by tool parameters. */
export interface MediaToolBinding {
  projectPath: string;
  projectId: string;
  parentId: string;
  signal: AbortSignal;
  assertCurrent(): void;
  executables?: MediaExecutables;
  limits?: MediaLimits;
  getMaterial?: (materialId: string) => Material | null;
  globalSubtitles?: { materialsRoot: string; assertCurrent(): void };
  packageObservation(
    observation: MediaObservation,
    context: ToolHandlerContext,
  ): Promise<ToolExecuteResponse> | ToolExecuteResponse;
}

export function registerMediaToolHandlers(
  register: (toolId: string, handler: ToolHandler) => void,
  resolveBinding: (context: ToolHandlerContext) => MediaToolBinding,
): void {
  function bindingFor(context: ToolHandlerContext): MediaToolBinding {
    const binding = resolveBinding(context);
    binding.assertCurrent();
    binding.signal.throwIfAborted();
    context.abort.throwIfAborted();
    if (!binding.parentId || path.resolve(binding.projectPath) !== path.resolve(context.projectDir))
      throw new Error('media-tool-parent-scope-mismatch');
    return binding;
  }
  function isAdultAllowed(binding: MediaToolBinding, context: ToolHandlerContext): boolean {
    if (
      isShowcaseSandboxTarget({ projectId: binding.projectId, projectPath: binding.projectPath })
    ) {
      return false;
    }
    return doesEffectiveRatingTrackAllowAdult(
      resolveProjectEffectiveRatingTrack(binding.projectPath, { readContext: context.readContext })
        .track,
    );
  }
  function materialFor(
    binding: MediaToolBinding,
    materialId: string,
    context: ToolHandlerContext,
  ): Material {
    binding.assertCurrent();
    const material = (binding.getMaterial ?? getMaterialRow)(materialId);
    if (!material || material.status === 'delete-pending' || material.status === 'failed')
      throw new Error('media-material-not-available');
    const isAdultMaterial = material.ratingScope === 'adult_only';
    const isCrossProject =
      (material.scope === 'project' && material.projectId !== binding.projectId) ||
      (material.scope === 'global' &&
        typeof material.projectId === 'string' &&
        material.projectId.length > 0 &&
        material.projectId !== binding.projectId);
    if (isCrossProject) {
      throw new Error(
        isAdultMaterial ? 'media-material-dual-track-isolated' : 'media-material-project-mismatch',
      );
    }
    if (isAdultMaterial && !isAdultAllowed(binding, context)) {
      throw new Error('media-material-dual-track-isolated');
    }
    return material;
  }
  register('media_observe', async (context) => {
    const input = mediaObserveInputSchema.parse(context.params);
    const binding = bindingFor(context),
      material = materialFor(binding, input.materialId, context);
    if (material.scope !== 'project' || material.kind !== 'media')
      throw new Error('media-video-material-required');
    const media = new LocalMediaRuntime({
      ...binding,
      assertCurrent: () => {
        binding.assertCurrent();
        context.abort.throwIfAborted();
        binding.signal.throwIfAborted();
        materialFor(binding, input.materialId, context);
      },
    });
    try {
      const view = media.readMaterialView(material);
      const observation = await media.observe(
        view.source,
        input,
        binding.limits ?? DEFAULT_MEDIA_LIMITS,
        AbortSignal.any([context.abort, binding.signal]),
      );
      observation.transcripts = view.transcripts;
      observation.limitations.push(...view.notes);
      if (view.transcripts.length)
        observation.limitations.push('附带字幕版本仅供后续选择，本次未分析字幕轨。');
      const current = materialFor(binding, input.materialId, context);
      if (
        current.quality.mediaEvidence?.viewRevisionId !==
        material.quality.mediaEvidence?.viewRevisionId
      ) {
        observation.sourceStatus = 'stale';
        observation.limitations.push('登记视图在取证期间已更新，本次保留冻结来源版本。');
      }
      binding.assertCurrent();
      context.abort.throwIfAborted();
      binding.signal.throwIfAborted();
      const result = await binding.packageObservation(observation, context);
      binding.assertCurrent();
      context.abort.throwIfAborted();
      binding.signal.throwIfAborted();
      return result;
    } finally {
      await media.close();
    }
  });
  register('media_subtitles', async (context) => {
    const input = mediaSubtitlesInputSchema.parse(context.params);
    const binding = bindingFor(context),
      material = materialFor(binding, input.materialId, context);
    const global = material.scope === 'global' ? binding.globalSubtitles : undefined;
    if (material.scope === 'global' && !global) throw new Error('media-global-read-owner-required');
    global?.assertCurrent();
    const root = global?.materialsRoot ?? path.join(binding.projectPath, 'materials');
    const media = new LocalMediaRuntime({
      ...binding,
      assertCurrent: () => {
        binding.assertCurrent();
        global?.assertCurrent();
        context.abort.throwIfAborted();
        binding.signal.throwIfAborted();
        materialFor(binding, input.materialId, context);
      },
    });
    try {
      const view = material.kind === 'media' ? media.readMaterialView(material) : undefined;
      const references =
        view?.transcripts ??
        (material.quality.transcriptEvidence ? [material.quality.transcriptEvidence] : []);
      if (references.length === 0) {
        throw new Error(
          'media-temporal-evidence-unavailable（该材料暂无内嵌或外挂字幕轨，可调用 media_transcribe 进行语音转写生成字幕证据）',
        );
      }
      const availableTracks = references.map((reference) => ({
        transcriptRevisionId: reference.transcriptRevisionId,
        sourceByteHash: reference.sourceByteHash,
        transcriptHash: reference.transcriptHash,
      }));
      const limitations = [
        '字幕是来源文字证据；不证明模型看过画面或听过音频。',
        ...(view?.notes ?? []),
      ];
      const selected = input.transcriptRevisionId
        ? references.find(
            (reference) => reference.transcriptRevisionId === input.transcriptRevisionId,
          )
        : references.length === 1
          ? references[0]
          : undefined;
      if (!selected) {
        return {
          title: '需要选择字幕轨',
          output: JSON.stringify({
            materialId: material.materialId,
            requested: input.range,
            selectionRequired: true,
            reason: input.transcriptRevisionId
              ? 'transcript-revision-not-available'
              : 'multiple-transcript-tracks',
            availableTracks,
            tracks: [],
            limitations: [
              ...limitations,
              '未分析任何字幕轨；请用可用的精确 transcriptRevisionId 选择一轨。',
            ],
          }),
        };
      }
      const track = readTranscriptEvidence(root, selected, {
        range: input.range,
        maxCues: input.maxCues,
        maxBytes: input.maxBytes,
      });
      const unselectedTracks = availableTracks.filter(
        (reference) => reference.transcriptRevisionId !== selected.transcriptRevisionId,
      );
      if (unselectedTracks.length)
        limitations.push(
          '其余字幕轨未分析：' +
            unselectedTracks.map((reference) => reference.transcriptRevisionId).join('、'),
        );
      materialFor(binding, input.materialId, context);
      binding.assertCurrent();
      global?.assertCurrent();
      return {
        title: '媒体字幕证据',
        output: JSON.stringify({
          materialId: material.materialId,
          requested: input.range,
          selectionRequired: false,
          selectedTranscriptRevisionId: selected.transcriptRevisionId,
          availableTracks,
          unselectedTracks,
          tracks: [track],
          truncated: track.truncated,
          limitations,
        }),
      };
    } finally {
      await media.close();
    }
  });
  register('media_transcribe', async (context) => {
    const input = mediaTranscribeInputSchema.parse(context.params);
    const binding = bindingFor(context);
    const signal = AbortSignal.any([context.abort, binding.signal]);
    assertNotShowcaseSandboxWrite({
      projectId: binding.projectId,
      projectPath: binding.projectPath,
    });
    assertNotShowcaseSandboxBilling({
      projectId: binding.projectId,
      projectPath: binding.projectPath,
    });
    assertWritableSafePath(binding.projectPath);
    const allowAdult = isAdultAllowed(binding, context);
    let sourceAbsPath: string;
    let sourceLabel: string;

    if (input.materialId) {
      const material = materialFor(binding, input.materialId, context);
      if (material.scope !== 'project') {
        throw new Error('media-project-material-required');
      }
      if (material.kind === 'media' && material.quality.mediaEvidence) {
        const media = new LocalMediaRuntime(binding);
        try {
          const view = media.readMaterialView(material);
          const snapshotCandidate = path.join(
            binding.projectPath,
            'materials',
            '.derived',
            '.media',
            material.materialId,
            view.source.sourceByteHash.slice(7),
            `original.${material.format}`,
          );
          sourceAbsPath = existsSync(snapshotCandidate)
            ? snapshotCandidate
            : path.resolve(binding.projectPath, view.source.sourcePath);
          sourceLabel = material.name || path.basename(view.source.sourcePath);
        } finally {
          await media.close();
        }
      } else if (material.provenance?.sourcePath) {
        sourceAbsPath = path.resolve(binding.projectPath, material.provenance.sourcePath);
        sourceLabel = material.name || path.basename(material.provenance.sourcePath);
      } else {
        throw new Error('media-material-source-unavailable');
      }
    } else {
      sourceAbsPath = path.resolve(binding.projectPath, input.filePath!);
      sourceLabel = path.basename(sourceAbsPath);
      assertSafePath(sourceAbsPath);
      assertWithinProject(binding.projectPath, sourceAbsPath);
      const realProjectRoot = tryRealpath(binding.projectPath);
      const realSourceAbs = tryRealpath(sourceAbsPath);
      assertNotInternalProjectMetadataPath(sourceAbsPath, binding.projectPath);
      assertNotInternalProjectMetadataPath(realSourceAbs, realProjectRoot);
      if (!allowAdult) {
        const relCandidates = [
          path.relative(binding.projectPath, sourceAbsPath).replace(/\\/g, '/'),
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
              derivedMat = (binding.getMaterial ?? getMaterialRow)(derivedMatch[1]);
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
        if (!binding.getMaterial) {
          let rows: Material[] = [];
          try {
            rows = listMaterialRows('project', binding.projectId);
          } catch (err) {
            if (!isUninitializedMaterialDbError(err)) {
              throw new Error('media-material-dual-track-isolated');
            }
            rows = [];
          }
          const targetKeys = new Set([
            normalizeFsKey(sourceAbsPath),
            normalizeFsKey(realSourceAbs),
          ]);
          const matchedAdult = rows.some((row) => {
            if (row.ratingScope !== 'adult_only') return false;
            const rel = row.provenance?.sourcePath;
            if (typeof rel !== 'string' || !rel.trim()) return false;
            const candidates = [
              path.resolve(binding.projectPath, rel),
              path.resolve(binding.projectPath, 'materials', rel),
            ];
            return candidates.some(
              (abs) =>
                targetKeys.has(normalizeFsKey(abs)) ||
                targetKeys.has(normalizeFsKey(tryRealpath(abs))),
            );
          });
          if (matchedAdult) {
            throw new Error('media-material-dual-track-isolated');
          }
        }
      }
      sourceAbsPath = realSourceAbs;
    }

    assertSafePath(sourceAbsPath);
    assertWithinProject(binding.projectPath, sourceAbsPath);

    const result = await runAsrTranscribe(
      {
        projectPath: binding.projectPath,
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
        ...(binding.executables?.ffmpeg ? { ffmpegPath: binding.executables.ffmpeg } : {}),
        withWriteLock: (fn) => withProjectLock(binding.projectPath, fn),
      },
    );

    if (input.materialId) materialFor(binding, input.materialId, context);
    binding.assertCurrent();
    signal.throwIfAborted();
    return {
      title: '媒体语音转写字幕',
      output: JSON.stringify(result),
      metadata: { asr: result },
      ...effectApplied('media_transcribe'),
    };
  });
  register('video_fetch_evidence', async (context) => {
    const input = videoFetchEvidenceInputSchema.parse(context.params);
    const binding = bindingFor(context);
    const signal = AbortSignal.any([context.abort, binding.signal]);
    assertNotShowcaseSandboxWrite({
      projectId: binding.projectId,
      projectPath: binding.projectPath,
    });
    assertNotShowcaseSandboxBilling({
      projectId: binding.projectId,
      projectPath: binding.projectPath,
    });
    assertWritableSafePath(binding.projectPath);
    const result = await fetchPublicVideoEvidence(
      {
        projectPath: binding.projectPath,
        url: input.url,
        mode: input.mode,
        subLangs: input.subLangs,
        maxCues: input.maxCues,
        maxBytes: input.maxBytes,
        signal,
      },
      {
        withWriteLock: (fn) => withProjectLock(binding.projectPath, fn),
      },
    );
    binding.assertCurrent();
    signal.throwIfAborted();
    return {
      title: '公开视频字幕与参考取证',
      output: JSON.stringify(result),
      metadata: { videoEvidence: result },
      ...effectApplied('video_fetch_evidence'),
    };
  });
}
