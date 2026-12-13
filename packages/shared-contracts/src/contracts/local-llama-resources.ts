import { z } from 'zod';

export const RECOMMENDED_LOCAL_DECISION_MODEL_ID = 'H2O-Lightning-4B-Q4_K_M';
export const RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME = 'H2O-Lightning-4B (Q4_K_M)';
export const RECOMMENDED_LOCAL_DECISION_QUANT = 'Q4_K_M';
export const MANAGED_LOCAL_DECISION_KEY_ID = 'local-h2o-lightning-4b';

export const localLlamaResourceStateSchema = z.enum([
  'missing',
  'checking',
  'downloading',
  'downloaded',
  'ready',
  'loading',
  'loaded',
  'unloading',
  'error',
]);
export type LocalLlamaResourceState = z.infer<typeof localLlamaResourceStateSchema>;

export const localLlamaDownloadKindSchema = z.enum(['weights', 'runtime']);
export type LocalLlamaDownloadKind = z.infer<typeof localLlamaDownloadKindSchema>;

export const localLlamaResourceStatusSchema = z.object({
  state: localLlamaResourceStateSchema,
  modelId: z.string().min(1).default(RECOMMENDED_LOCAL_DECISION_MODEL_ID),
  displayName: z.string().min(1).default(RECOMMENDED_LOCAL_DECISION_DISPLAY_NAME),
  quantization: z.string().min(1).default(RECOMMENDED_LOCAL_DECISION_QUANT),
  keyId: z.string().min(1).default(MANAGED_LOCAL_DECISION_KEY_ID),
  serverAvailable: z.boolean().nullable().default(null),
  serverRevision: z.string().min(1).nullable().optional(),
  weightsPresent: z.boolean().default(false),
  weightsPath: z.string().min(1).nullable().optional(),
  endpoint: z.string().url().nullable().optional(),
  port: z.number().int().positive().nullable().optional(),
  totalBytes: z.number().int().nonnegative().nullable().optional(),
  receivedBytes: z.number().int().nonnegative().nullable().optional(),
  operationId: z.string().min(1).nullable().default(null),
  downloadKind: localLlamaDownloadKindSchema.optional(),
  boundAsDefaultDecision: z.boolean().default(false),
  boundAsClassifier: z.boolean().default(false),
  boundAsEvaluator: z.boolean().default(false),
  error: z.string().optional(),
});
export type LocalLlamaResourceStatus = z.infer<typeof localLlamaResourceStatusSchema>;

export const localLlamaDownloadProgressSchema = z.object({
  operationId: z.string().min(1),
  modelId: z.string().min(1).default(RECOMMENDED_LOCAL_DECISION_MODEL_ID),
  downloadKind: localLlamaDownloadKindSchema.optional(),
  state: localLlamaResourceStateSchema,
  receivedBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().positive().nullable().optional(),
  percent: z.number().min(0).max(100).nullable().optional(),
  speedBytesPerSec: z.number().min(0).finite().nullable().optional(),
  error: z.string().optional(),
});
export type LocalLlamaDownloadProgress = z.infer<typeof localLlamaDownloadProgressSchema>;

export const localLlamaBindOptionsSchema = z.object({
  bindDefaultDecision: z.boolean().default(true),
  bindClassifier: z.boolean().default(true),
  bindEvaluator: z.boolean().default(false),
  enableOptionalStages: z.boolean().default(true),
});
export type LocalLlamaBindOptions = z.infer<typeof localLlamaBindOptionsSchema>;

export const localLlamaActionResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    status: localLlamaResourceStatusSchema,
  }),
  z.object({
    ok: z.literal(false),
    error: z.string().min(1),
    status: localLlamaResourceStatusSchema.optional(),
  }),
]);
export type LocalLlamaActionResult = z.infer<typeof localLlamaActionResultSchema>;

/** Preload surface for managing the local llama.cpp H2O-Lightning-4B (Q4_K_M) decision runtime. */
export interface LocalLlamaResourcesDesktopApi {
  getStatus(): Promise<LocalLlamaResourceStatus>;
  download(): Promise<LocalLlamaActionResult>;
  downloadRuntime(): Promise<LocalLlamaActionResult>;
  cancelDownload(input?: { operationId?: string }): Promise<LocalLlamaActionResult>;
  load(): Promise<LocalLlamaActionResult>;
  unload(): Promise<LocalLlamaActionResult>;
  bindDefault(options?: Partial<LocalLlamaBindOptions>): Promise<LocalLlamaActionResult>;
  onProgress(listener: (progress: LocalLlamaDownloadProgress) => void): () => void;
}
