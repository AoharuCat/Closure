import { z } from 'zod';

/** Target local MinerU release version supported by Closure. */
export const MINERU_LOCAL_VERSION = '4.4.6' as const;

/** Local MinerU manifest versions honestly supported without digest fabrication. */
export const MINERU_SUPPORTED_LOCAL_VERSIONS = ['4.1.3', '4.2.3', '4.4.6'] as const;
export type MineruSupportedLocalVersion = (typeof MINERU_SUPPORTED_LOCAL_VERSIONS)[number];

/** Pinned official upstream Hugging Face ONNX weights repository & revision for MinerU 4.4.6. */
export const MINERU_ONNX_WEIGHTS_REPO = 'opendatalab/MinerU-4_models_onnx' as const;
export const MINERU_ONNX_WEIGHTS_REVISION = 'de70e917d417d8bdee7b985f9431d52b35efcd23' as const;

export const mineruResourceStateSchema = z.enum([
  'not_installed',
  'downloading',
  'verifying',
  'extracting',
  'ready',
  'uncalibrated',
  'unsupported',
  'error',
]);
export type MineruResourceState = z.infer<typeof mineruResourceStateSchema>;

export const mineruResourceSourceSchema = z.enum(['none', 'bundled', 'user_installed']);
export type MineruResourceSource = z.infer<typeof mineruResourceSourceSchema>;

export const mineruResourceTierSchema = z.enum(['flash', 'basic', 'standard', 'advanced']);
export type MineruResourceTier = z.infer<typeof mineruResourceTierSchema>;

export const mineruResourceStatusSchema = z.strictObject({
  platform: z.string().min(1).max(64),
  arch: z.string().min(1).max(64),
  targetVersion: z.literal(MINERU_LOCAL_VERSION),
  installedVersion: z.string().min(1).max(32).nullable(),
  state: mineruResourceStateSchema,
  source: mineruResourceSourceSchema,
  calibratedTiers: z.array(mineruResourceTierSchema),
  runtimeCalibrated: z.boolean(),
  weightsReady: z.boolean(),
  runtimeReady: z.boolean(),
  canDownload: z.boolean(),
  canImportArchive: z.boolean(),
  activeOperationId: z.string().min(1).max(128).nullable(),
  errorCode: z.string().min(1).max(128).nullable(),
  errorMessage: z.string().max(1024).nullable(),
  totalBytesExpected: z.number().int().nonnegative().nullable(),
  installedPathSummary: z.string().max(512).nullable(),
});
export type MineruResourceStatus = z.infer<typeof mineruResourceStatusSchema>;

/**
 * Security boundary: renderer never supplies arbitrary filesystem paths.
 * Archive import uses `pick_and_import_archive` so the main process opens the native OS picker.
 */
export const mineruResourceActionRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('download') }),
  z.strictObject({
    action: z.literal('cancel'),
    operationId: z.string().min(1).max(128).optional(),
  }),
  z.strictObject({ action: z.literal('remove') }),
  z.strictObject({ action: z.literal('pick_and_import_archive') }),
]);
export type MineruResourceActionRequest = z.infer<typeof mineruResourceActionRequestSchema>;

export const mineruResourceProgressPhaseSchema = z.enum([
  'runtime',
  'extracting',
  'weights',
  'verifying',
  'activating',
  'completed',
  'cancelled',
  'error',
]);
export type MineruResourceProgressPhase = z.infer<typeof mineruResourceProgressPhaseSchema>;

export const mineruResourceProgressEventSchema = z.strictObject({
  operationId: z.string().min(1).max(128),
  phase: mineruResourceProgressPhaseSchema,
  fileIndex: z.number().int().nonnegative(),
  totalFiles: z.number().int().nonnegative(),
  fileName: z.string().max(512).nullable(),
  receivedBytes: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative().nullable(),
  overallReceivedBytes: z.number().int().nonnegative(),
  overallTotalBytes: z.number().int().nonnegative().nullable(),
  speedBytesPerSec: z.number().nonnegative().finite().nullable(),
  message: z.string().max(1024).nullable(),
});
export type MineruResourceProgressEvent = z.infer<typeof mineruResourceProgressEventSchema>;

/** Preload surface methods mounted under `window.closureDesktop.research`. */
export interface MineruResourcesDesktopApi {
  getMineruResourcesStatus(): Promise<MineruResourceStatus>;
  runMineruResourcesAction(input: MineruResourceActionRequest): Promise<MineruResourceStatus>;
  onMineruResourcesProgress(cb: (event: MineruResourceProgressEvent) => void): () => void;
}
