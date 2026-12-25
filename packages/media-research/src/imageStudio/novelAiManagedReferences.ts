import { z } from 'zod';
import type { ImageProject } from '@closure/novelai-core/types';
import { MODEL_CAPS, PRECISE_TYPES, type PreciseReferenceType } from '@closure/novelai-core/params';
import { buildPreciseReferenceParameters } from '@closure/novelai-core/preciseReference';
import type { StudioStorePorts } from './store';
import { readManagedStudioImage, type ManagedStudioImageLocator } from './imageStudioFiles';
import { createNovelAiManagedPixels, type NovelAiManagedPixels } from './novelAiManagedPixels';

const weight = z.number().min(0).max(1);
export interface NovelAiVibeOperand {
  referenceId: string;
  strength: number;
  information: number;
  /** Existing saved recipe encoding, not a fabricated provider receipt. */
  encoding?: string;
  /** Main's exact prepared pixels/model/information for a future admitted native encode. */
  encode?: { image: string; model: string; information_extracted: number };
}
export interface NovelAiManagedReferences {
  action: 'generate' | 'img2img';
  parameters: Record<string, unknown>;
  vibes: NovelAiVibeOperand[];
  inputs: {
    kind: 'base' | 'vibe' | 'precise' | 'mask';
    referenceId: string;
    assetId: string;
    version: number;
    contentHash: string;
    purpose?: PreciseReferenceType;
  }[];
}

/** Pixel preparation only. Raw Vibe descriptors cannot be sent as image placeholders. */
export async function prepareNovelAiManagedReferences(
  input: {
    projectPath: string;
    studio: StudioStorePorts;
    project: ImageProject;
    model: keyof typeof MODEL_CAPS;
    wireModel: string;
    width: number;
    height: number;
    parent?: ManagedStudioImageLocator;
  },
  pixels: NovelAiManagedPixels = createNovelAiManagedPixels(),
): Promise<NovelAiManagedReferences> {
  const refs = input.project.references ?? { vibes: [], precise: [] },
    caps = MODEL_CAPS[input.model];
  if (
    (refs.vibes.length && refs.precise.length) ||
    refs.vibes.length > 16 ||
    refs.precise.length > 16
  ) {
    throw new Error('novelai-incompatible-reference-set');
  }
  if (new Set(refs.vibes.map((reference) => reference.id)).size !== refs.vibes.length) {
    throw new Error('novelai-ambiguous-vibe-reference');
  }
  if (
    (refs.vibes.length && input.model.startsWith('nai-diffusion-5-')) ||
    (refs.precise.length && !caps.precise)
  ) {
    throw new Error('novelai-model-reference-unsupported');
  }
  const result: NovelAiManagedReferences = {
    action: 'generate',
    parameters: {},
    vibes: [],
    inputs: [],
  };
  const read = (
    kind: 'base' | 'vibe' | 'precise',
    referenceId: string | undefined,
    locator: ManagedStudioImageLocator,
    purpose?: PreciseReferenceType,
  ) => {
    const captured = readManagedStudioImage(input.projectPath, input.studio, locator);
    result.inputs.push({
      kind,
      referenceId: referenceId ?? captured.media.assetId,
      assetId: captured.media.assetId,
      version: captured.media.version,
      contentHash: captured.media.sha256,
      ...(purpose ? { purpose } : {}),
    });
    return captured.bytes;
  };
  if (input.parent || refs.base) {
    if (!caps.img2img) throw new Error('novelai-model-base-image-unsupported');
    const locator = input.parent ?? { relativePath: refs.base!.path };
    const bytes = read('base', input.parent ? undefined : refs.base!.id, locator);
    const base = await pixels.prepareBaseImage(bytes, input.width, input.height, input.wireModel);
    input.studio.assertCurrent();
    result.action = 'img2img';
    Object.assign(result.parameters, {
      image: base.b64Json,
      strength: weight
        .min(0.01)
        .max(0.99)
        .parse(refs.base?.strength ?? 0.7),
      noise: weight.max(0.99).parse(refs.base?.noise ?? 0),
    });
  }
  if (refs.precise.length) {
    const strengthMax = caps.precise?.strengthMax ?? 1;
    const resolvedB64: Array<string | null> = [];
    for (const reference of refs.precise) {
      const purpose = z.enum(PRECISE_TYPES).parse(reference.type);
      z.number().min(0).max(strengthMax).parse(reference.strength);
      weight.parse(reference.fidelity);
      if (!reference.thumbnail) {
        resolvedB64.push(null);
        continue;
      }
      const image = await pixels.preciseImage(
        read('precise', reference.id, { relativePath: reference.thumbnail }, purpose),
      );
      input.studio.assertCurrent();
      resolvedB64.push(image.b64Json);
    }
    const built = buildPreciseReferenceParameters(refs.precise, input.model, resolvedB64);
    if (built.activeCount > 0) {
      Object.assign(result.parameters, {
        director_reference_images: built.director_reference_images,
        director_reference_descriptions: built.director_reference_descriptions,
        director_reference_strength_values: built.director_reference_strength_values,
        director_reference_secondary_strength_values:
          built.director_reference_secondary_strength_values,
        director_reference_information_extracted: built.director_reference_information_extracted,
      });
    }
  }
  for (const reference of refs.vibes) {
    const operand: NovelAiVibeOperand = {
      referenceId: reference.id,
      strength: weight.parse(reference.strength ?? 0.6),
      information: weight.parse(reference.information ?? 1),
    };
    if (reference.encoding && reference.model === input.model && reference.encode === null)
      operand.encoding = reference.encoding;
    else {
      if (!reference.thumbnail) throw new Error('novelai-raw-vibe-managed-image-required');
      const image = await pixels.referenceImage(
        read('vibe', reference.id, { relativePath: reference.thumbnail }),
      );
      input.studio.assertCurrent();
      operand.encode = {
        image: image.b64Json,
        model: input.model,
        information_extracted: operand.information,
      };
    }
    result.vibes.push(operand);
  }
  input.studio.assertCurrent();
  return result;
}
