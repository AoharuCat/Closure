import path from 'node:path';
import { z } from 'zod';
import { doesEffectiveRatingTrackAllowAdult, type Material } from '@closure/shared-contracts';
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
import { effectApplied } from '../../ipc/toolHandlers/effectEvidence';
import { assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { getMaterialRow } from '../../db/materialIndexer';
import { LocalMediaRuntime } from '@closure/media-research/research/media/localMediaRuntime';
import type { MediaExecutables } from '@closure/media-research/research/media/mediaProcess';
import { fetchPublicVideoEvidence } from './publicVideoIngest';
import { readTranscriptEvidence } from '@closure/shell-core/research/media/transcriptEvidence';
import { executeMediaTranscribeCore } from './mediaTranscribeCore';

export {
  executeMediaTranscribeCore,
  type ExecuteMediaTranscribeCoreOptions,
} from './mediaTranscribeCore';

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
    const allowAdult = isAdultAllowed(binding, context);
    const result = await executeMediaTranscribeCore({
      input,
      projectPath: binding.projectPath,
      projectId: binding.projectId,
      allowAdult,
      signal,
      assertCurrent: () => binding.assertCurrent(),
      executables: binding.executables,
      getMaterial: binding.getMaterial,
    });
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
