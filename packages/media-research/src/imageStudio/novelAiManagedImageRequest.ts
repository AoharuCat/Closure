import { z } from 'zod';
import { MODEL_ORDER } from '@closure/novelai-core/params';
import { loadStudioState, StudioError, type StudioStorePorts } from './store';
import { syncProjectPromptMetadata } from '@closure/novelai-core/promptStructure';
import { buildProjectRequest } from './novelAiUpstream/parameterRequest.js';
import { hydrateParameters, normalizeSettings } from './novelAiUpstream/params.js';
import { validateGenerationRequest } from './novelAiUpstream/generation.js';
import { novelAiImageRequestSchema } from './novelAiImageRequest';
import {
  prepareNovelAiManagedReferences,
  type NovelAiManagedReferences,
} from './novelAiManagedReferences';
import {
  createNovelAiManagedPixels,
  type NovelAiPixelRect,
  type NovelAiPixelSize,
} from './novelAiManagedPixels';
import { readManagedStudioImage, type ManagedStudioImageLocator } from './imageStudioFiles';
import {
  prepareNovelAiManagedInpaint,
  type PreparedNovelAiManagedInpaint,
} from './novelAiManagedInpaint';
import { resolveFailClosedVisualRatingScope } from './visualDualTrackGuard';

const requestSchema = novelAiImageRequestSchema.extend({
  action: z.enum(['generate', 'img2img', 'infill']),
});
export interface PreparedNovelAiManagedImage {
  request: z.infer<typeof requestSchema>;
  references: NovelAiManagedReferences;
  /** Full qualified operands are frozen for the local derivative after raw receipt persistence. */
  inpaint?: Omit<PreparedNovelAiManagedInpaint, 'request'> & {
    sourceImage: string;
    maskImage: string;
  };
}
export interface NativeNovelAiVibeEncoding {
  referenceId: string;
  model: string;
  information: number;
  encoding: string;
  contentHash: string;
  attemptId: string;
}

/** Freeze the saved recipe, managed operands and exact raw-Vibe encode bodies.
 * No model request occurs here. Pending encodes stay outside the wire request. */
export async function prepareNovelAiManagedImageRequest(input: {
  projectPath: string;
  studio: StudioStorePorts;
  workVersionId: string;
  modelId: string;
  samples: number;
  seed: number;
  refinement?: {
    parent: ManagedStudioImageLocator;
    instruction: string;
    keep: readonly string[];
    inpaint?: {
      mask: ManagedStudioImageLocator;
      rect: NovelAiPixelRect;
      strength?: number;
      fullSize?: boolean;
      size?: NovelAiPixelSize;
    };
  };
  /** Main-only supplied packaged-resource root; never part of renderer request JSON. */
  resourcesPath?: string;
}): Promise<PreparedNovelAiManagedImage> {
  z.number().int().min(1).max(3).parse(input.samples);
  z.number().int().min(0).max(0xffffffff).parse(input.seed);
  input.studio.assertCurrent();
  const version = loadStudioState(input.studio).state.versions.find(
    (item) => item.id === input.workVersionId,
  );
  if (!version) throw new StudioError('not_found', 'saved Studio version is required');
  let project = hydrateParameters(structuredClone(version.project));
  const settings = z
    .object({ model: z.enum(MODEL_ORDER) })
    .parse(normalizeSettings(project.params));
  const refs = structuredClone(project.references);
  if (input.refinement) {
    project.prompt_structure.base_prompt_raw = `${project.prompt_structure.base_prompt_raw}\n${
      input.refinement.keep.length ? `Keep: ${input.refinement.keep.join('; ')}\n` : ''
    }${input.refinement.instruction}`;
    project = syncProjectPromptMetadata(project);
  }
  // The admitted pure upstream compiler owns prompt/parameter expansion. Main
  // restores every qualified reference below; none is silently sent or dropped.
  project.references = { vibes: [], precise: [] };
  const compiled = await buildProjectRequest(project, { seed: input.seed });
  input.studio.assertCurrent();
  const v4Caps = (
    compiled.request.parameters as {
      v4_prompt?: { caption?: { char_captions?: Array<{ char_caption?: string }> } };
    }
  )?.v4_prompt?.caption?.char_captions;
  const ratingCheck = resolveFailClosedVisualRatingScope({
    projectPath: input.projectPath,
    promptCheck: {
      compiledPrompt: compiled.request.input,
      charCaptions: Array.isArray(v4Caps) ? v4Caps : undefined,
      extraTexts: input.refinement ? [input.refinement.instruction] : undefined,
    },
  });
  if (!ratingCheck.ok) throw new StudioError('invalid_input', ratingCheck.reason);
  if (compiled.request.model !== input.modelId)
    throw new StudioError(
      'conflict',
      'saved Studio model differs from the selected NovelAI target',
    );
  const request = requestSchema.parse({
    ...compiled.request,
    parameters: { ...compiled.request.parameters, n_samples: input.samples },
  });
  if (request.parameters.width * request.parameters.height > 64_000_000)
    throw new StudioError('invalid_input', 'image dimension bound');
  if (input.refinement?.inpaint) {
    const options = input.refinement.inpaint;
    const source = readManagedStudioImage(input.projectPath, input.studio, input.refinement.parent);
    const mask = readManagedStudioImage(input.projectPath, input.studio, options.mask);
    if (mask.media.width !== options.rect.width || mask.media.height !== options.rect.height) {
      throw new StudioError(
        'invalid_input',
        'managed mask dimensions must match the inpaint rectangle',
      );
    }
    const prepared = await prepareNovelAiManagedInpaint(
      {
        request: { ...request, action: 'generate' },
        source: source.bytes,
        mask: mask.bytes,
        rect: options.rect,
        strength: options.strength,
        fullSize: options.fullSize,
        size: options.size,
      },
      input.resourcesPath,
    );
    input.studio.assertCurrent();
    return {
      request: requestSchema.parse(prepared.request),
      references: {
        action: 'generate',
        parameters: {},
        vibes: [],
        inputs: [
          {
            kind: 'base',
            referenceId: source.media.assetId,
            assetId: source.media.assetId,
            version: source.media.version,
            contentHash: source.media.sha256,
          },
          {
            kind: 'mask',
            referenceId: mask.media.assetId,
            assetId: mask.media.assetId,
            version: mask.media.version,
            contentHash: mask.media.sha256,
          },
        ],
      },
      inpaint: {
        rect: prepared.rect,
        source: prepared.source,
        generated: prepared.generated,
        sourceImage: source.bytes.toString('base64'),
        maskImage: mask.bytes.toString('base64'),
      },
    };
  }
  const hasReferences = input.refinement || refs.base || refs.vibes.length || refs.precise.length;
  const references: NovelAiManagedReferences = hasReferences
    ? await prepareNovelAiManagedReferences(
        {
          projectPath: input.projectPath,
          studio: input.studio,
          project: { ...project, references: refs },
          model: settings.model,
          wireModel: request.model,
          width: request.parameters.width,
          height: request.parameters.height,
          ...(input.refinement ? { parent: input.refinement.parent } : {}),
        },
        createNovelAiManagedPixels(input.resourcesPath),
      )
    : { action: 'generate', parameters: {}, vibes: [], inputs: [] };
  request.action = references.action;
  Object.assign(request.parameters, references.parameters);
  validateGenerationRequest(request);
  input.studio.assertCurrent();
  return { request, references };
}

/** Core supplies only actual persisted native encode results keyed by reference.
 * Missing or mismatched results are a refusal, never a placeholder or resend. */
export function materializeNovelAiManagedRequest(
  prepared: PreparedNovelAiManagedImage,
  encodings: readonly {
    referenceId: string;
    model: string;
    information: number;
    encoding: string;
  }[],
) {
  const request = structuredClone(prepared.request),
    vibes = prepared.references.vibes;
  if (vibes.length) {
    request.parameters.reference_image_multiple = vibes.map((vibe) => {
      const native = encodings.find((item) => item.referenceId === vibe.referenceId);
      const encoding =
        vibe.encoding ??
        (native &&
        vibe.encode &&
        native.model === vibe.encode.model &&
        native.information === vibe.information
          ? native.encoding
          : undefined);
      if (
        !encoding ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoding)
      ) {
        throw new Error('novelai-native-vibe-encoding-unavailable');
      }
      return encoding;
    });
    request.parameters.reference_strength_multiple = vibes.map((vibe) => vibe.strength);
    request.parameters.reference_information_extracted_multiple = vibes.map(
      (vibe) => vibe.information,
    );
  }
  return requestSchema.parse(request);
}
