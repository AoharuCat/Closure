import { z } from 'zod';
import { buildProjectRequest } from './novelAiUpstream/parameterRequest.js';
import { loadStudioState, StudioError, type StudioStorePorts } from './store';

const parametersSchema = z
  .object({
    seed: z.number().int().min(0).max(0xffffffff),
    n_samples: z.number().int().min(1).max(3),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  })
  .passthrough();
export const novelAiImageRequestSchema = z
  .object({
    action: z.literal('generate'),
    input: z.string().min(1),
    model: z.string().min(1),
    parameters: parametersSchema,
  })
  .strict();
export type NovelAiImageRequest = z.infer<typeof novelAiImageRequestSchema>;

/** Compile the saved upstream recipe before native admission. This does no I/O beyond the Studio read. */
export async function prepareNovelAiImageRequest(input: {
  studio: StudioStorePorts;
  workVersionId: string;
  modelId: string;
  samples: number;
  seed: number;
}): Promise<NovelAiImageRequest> {
  const { studio, workVersionId, modelId, samples, seed } = input;
  z.number().int().min(1).max(3).parse(samples);
  z.number().int().min(0).max(0xffffffff).parse(seed);
  const version = loadStudioState(studio).state.versions.find((item) => item.id === workVersionId);
  if (!version) throw new StudioError('not_found', 'saved Studio version is required');
  // The original project remains the editable authority. Random expansion belongs only to this request.
  const compiled = await buildProjectRequest(structuredClone(version.project), { seed });
  studio.assertCurrent();
  if (compiled.request.model !== modelId) {
    throw new StudioError(
      'conflict',
      'saved Studio model differs from the selected NovelAI target',
    );
  }
  // Upstream 1.9.14 hardcodes one sample. Native batching is one request containing this explicit count.
  const request = novelAiImageRequestSchema.parse({
    ...compiled.request,
    parameters: { ...compiled.request.parameters, n_samples: samples },
  });
  if (request.parameters.width * request.parameters.height > 64_000_000) {
    throw new StudioError('invalid_input', 'image dimension bound');
  }
  return request;
}
