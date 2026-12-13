import { z } from 'zod';
import { LLAMA_DECISION_SOURCE_REVISION } from '@closure/model-protocols';

const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const relative = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !/^[\\/]|[:\\\0]/.test(value) &&
      value.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
  );
const file = z.strictObject({
  path: relative,
  bytes: positive,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

/** Application-owned release data, never a user-model directory's authority.
 * No catalog/default digests are shipped until real build/model bytes exist. */
export const localLlamaCatalogSchema = z
  .strictObject({
    version: z.literal(1),
    serverRevision: z.literal(LLAMA_DECISION_SOURCE_REVISION),
    buildId: z.string().min(1),
    target: z.strictObject({
      platform: z.enum(['win32', 'linux', 'darwin']),
      arch: z.enum(['x64', 'arm64']),
      backend: z.enum(['cpu', 'cuda', 'metal', 'vulkan']),
    }),
    executable: relative,
    runtimeFiles: z.array(file).min(2),
    runtimeLicense: relative,
    model: z.strictObject({
      id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
      revision: z.string().min(1),
      gguf: relative,
      projector: relative.optional(),
      license: relative,
      files: z.array(file).min(2),
      questionTypes: z.array(z.enum(['noul', 'choice', 'score'])).min(1),
      maxChoices: positive.max(255),
      imageMimeTypes: z.array(z.enum(['image/png', 'image/jpeg', 'image/webp'])).optional(),
      // This release line never enables cross-question KV reuse or continuous batching.
      noBatching: z.literal(true),
    }),
    port: positive.max(65535),
    contextSize: positive,
    threads: positive,
    gpuLayers: z.number().int().nonnegative().max(999),
  })
  .superRefine((value, context) => {
    const invalid = (message: string) => context.addIssue({ code: 'custom', message });
    for (const [files, required] of [
      [value.runtimeFiles, [value.executable, value.runtimeLicense]],
      [
        value.model.files,
        [
          value.model.gguf,
          value.model.license,
          ...(value.model.projector ? [value.model.projector] : []),
        ],
      ],
    ] as const) {
      if (
        new Set(files.map((row) => row.path.toLowerCase())).size !== files.length ||
        required.some((path) => !files.some((row) => row.path === path))
      )
        invalid('Missing or duplicate release inventory');
    }
    if (
      !value.model.gguf.endsWith('.gguf') ||
      (value.model.projector && !value.model.projector.endsWith('.gguf')) ||
      (value.model.imageMimeTypes?.length && !value.model.projector)
    )
      invalid('GGUF/projector inventory required');
    if (new Set(value.model.questionTypes).size !== value.model.questionTypes.length)
      invalid('Duplicate question type');
    if (
      (value.target.backend === 'cpu' && value.gpuLayers !== 0) ||
      (value.target.backend !== 'cpu' && value.gpuLayers === 0) ||
      (value.target.backend === 'metal' && value.target.platform !== 'darwin')
    )
      invalid('Build/backend configuration differs');
  });
export type LocalLlamaCatalog = z.infer<typeof localLlamaCatalogSchema>;

export class LocalLlamaError extends Error {
  constructor(
    readonly code: string,
    cause?: unknown,
  ) {
    super(`local-llama:${code}`, { cause });
    this.name = 'LocalLlamaError';
  }
}
