import { z } from 'zod';
import { sourceRefSchema } from './source-lifecycle';
import { publishedSourceSpanSchema } from './grounded-beat';

export const SDK_NWM_PROTOCOL_VERSION = 2 as const;
export const SDK_NWM_ENGINE_VERSION = 'embedded-sqlite-v1' as const;
export const SDK_NWM_SDK_VERSION = SDK_NWM_ENGINE_VERSION;

const id = z.string().min(1);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);

/** A source/view locator, never an authorization grant. The host retains the
 * actual native request/index action, full dependency closure and live guards. */
export const sdkNwmViewBindingSchema = z.strictObject({
  projectId: id,
  viewId: id,
  generationId: id,
  sourceSetSha256: sha256,
  extractionRecipeId: id,
  embeddingRecipeId: id,
});
export type SdkNwmViewBinding = z.infer<typeof sdkNwmViewBindingSchema>;

export const sdkNwmChunkSchema = z.strictObject({
  id,
  text: z.string().min(1),
  source: sourceRefSchema,
  /** Half-open UTF-16 range in the host's normalized source text. */
  span: z
    .strictObject({ start: z.number().int().nonnegative(), end: z.number().int().positive() })
    .refine((s) => s.end > s.start),
  publishedSpan: publishedSourceSpanSchema.optional(),
});
/** IDs address individual qualified projections/claims. subjectId may link
 * several projections to one stable entity; it does not merge their text. */
export const sdkNwmEntitySchema = z.strictObject({
  id,
  subjectId: id,
  kind: id,
  name: id,
  description: z.string(),
  chunkIds: z.array(id).min(1),
});
export const sdkNwmRelationSchema = z.strictObject({
  id,
  from: id,
  to: id,
  predicate: id,
  description: z.string(),
  chunkIds: z.array(id).min(1),
});
/** S2/S3 supply only prequalified text. No directory paths or extraction
 * prompts are accepted by the runtime. S3 owns publication/CAS and invalidation. */
export const sdkNwmProjectionSchema = z.strictObject({
  chunks: z.array(sdkNwmChunkSchema),
  entities: z.array(sdkNwmEntitySchema),
  relations: z.array(sdkNwmRelationSchema),
});
export type SdkNwmChunk = z.infer<typeof sdkNwmChunkSchema>;
export type SdkNwmEntity = z.infer<typeof sdkNwmEntitySchema>;
export type SdkNwmRelation = z.infer<typeof sdkNwmRelationSchema>;
export type SdkNwmProjection = z.infer<typeof sdkNwmProjectionSchema>;

export const sdkNwmCommandSchema = z.discriminatedUnion('method', [
  z.strictObject({
    method: z.literal('build'),
    binding: sdkNwmViewBindingSchema,
    projection: sdkNwmProjectionSchema,
  }),
  z.strictObject({
    method: z.literal('retrieve'),
    binding: sdkNwmViewBindingSchema,
    query: z.string().min(1),
    topK: z.number().int().min(1).max(100),
  }),
  z.strictObject({
    method: z.literal('read'),
    binding: sdkNwmViewBindingSchema,
    template: z.enum(['chunks', 'neighbors']),
    ids: z.array(id),
    limit: z.number().int().min(1).max(1000),
  }),
  z.strictObject({ method: z.literal('inspect'), binding: sdkNwmViewBindingSchema }),
  z.strictObject({ method: z.literal('drop'), binding: sdkNwmViewBindingSchema }),
]);
export type SdkNwmCommand = z.infer<typeof sdkNwmCommandSchema>;

export const sdkNwmRuntimeConfigSchema = z.strictObject({
  /** Host-owned namespace (normally the registered project ID), not a graph name. */
  ownerId: id,
  embedding: z.strictObject({
    modelName: id,
    recipeId: id,
    dimension: z.number().int().min(1).max(8192),
  }),
});
export type SdkNwmRuntimeConfig = z.infer<typeof sdkNwmRuntimeConfigSchema>;
export const sdkNwmWorkerConfigSchema = sdkNwmRuntimeConfigSchema;
export type SdkNwmWorkerConfig = SdkNwmRuntimeConfig;

export const sdkNwmCallbackRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('llm'),
    prompt: z.string(),
    systemPrompt: z.string().optional(),
  }),
  z.strictObject({
    kind: z.literal('embed'),
    role: z.enum(['query', 'document']),
    texts: z.array(z.string().min(1)).min(1),
  }),
]);
export type SdkNwmCallbackRequest = z.infer<typeof sdkNwmCallbackRequestSchema>;
export const sdkNwmCallbackResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('llm'), content: z.string() }),
  z.strictObject({
    kind: z.literal('embed'),
    vectors: z.array(z.array(z.number().finite()).min(1)).min(1),
    recipeId: id,
  }),
]);
export type SdkNwmCallbackResult = z.infer<typeof sdkNwmCallbackResultSchema>;

export const sdkNwmErrorSchema = z.strictObject({
  code: id,
  message: z.string(),
  effect: z.enum(['none', 'unknown']),
});
export type SdkNwmError = z.infer<typeof sdkNwmErrorSchema>;
export const sdkNwmOperationResultSchema = z.strictObject({
  binding: sdkNwmViewBindingSchema,
  graphName: id,
  /** Graph chunk IDs map to host IDs, exact source revisions and UTF-16 spans. */
  chunks: z.array(z.strictObject({ sdkId: id, chunk: sdkNwmChunkSchema })),
  data: z.json(),
});
export type SdkNwmOperationResult = z.infer<typeof sdkNwmOperationResultSchema>;

export type SdkNwmRuntimeStatus =
  | { state: 'stopped' }
  | { state: 'starting' }
  | { state: 'ready' | 'closing'; sdkVersion: typeof SDK_NWM_SDK_VERSION; vecAccelerated: boolean }
  | { state: 'failed'; error: string };
