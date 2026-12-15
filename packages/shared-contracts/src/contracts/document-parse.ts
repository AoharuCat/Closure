import { z } from 'zod';

/** A locator only. Main resolves the registered source and native namespace. */
export const documentParseTargetSchema = z.discriminatedUnion('scope', [
  z.strictObject({
    scope: z.literal('project'),
    projectPath: z.string().min(1),
    materialId: z.string().min(1).max(256),
  }),
  z.strictObject({ scope: z.literal('global'), materialId: z.string().min(1).max(256) }),
]);
export type DocumentParseTarget = z.infer<typeof documentParseTargetSchema>;
export const documentParseActionSchema = z
  .strictObject({
    target: documentParseTargetSchema,
    action: z.enum(['start', 'retry', 'stop-waiting']),
    jobId: z.string().uuid().optional(),
    expectedConfigRevision: z.string().min(1).max(71).optional(),
    /** Explicit per-click confirmation allowing adult-track upload when global allowAdultCloudUpload is false. */
    confirmAdultCloudUpload: z.boolean().optional(),
  })
  .refine((value) =>
    value.action === 'start'
      ? value.expectedConfigRevision !== undefined
      : value.jobId !== undefined,
  );
export type DocumentParseAction = z.infer<typeof documentParseActionSchema>;
export const DOCUMENT_PARSE_STAGES = [
  'execution',
  'fetch',
  'persist',
  'import',
  'index',
  'notify',
] as const;
export type DocumentParseStage = (typeof DOCUMENT_PARSE_STAGES)[number];
export type DocumentParseStageState = 'pending' | 'running' | 'done' | 'failed' | 'unknown';
export interface DocumentParseBlock {
  id: string;
  kind: string;
  /** Original document index, zero-based; absent means unknown. */
  pageIndex?: number;
  text?: string;
  bbox?: readonly [number, number, number, number];
  /** DocVortex normalized coordinates already follow visible-page rotation. */
  coordinateSpace?: 'pdf-points' | 'normalized';
  sourceBlockIndex?: number;
  confidence?: number;
  assetToken?: string;
}
export interface DocumentParsePage {
  pageIndex: number;
  displayPage: number;
  widthPt?: number;
  heightPt?: number;
  rotation?: number;
  /** Only an explicitly produced whole-page raster, never a figure/table crop. */
  previewAssetToken?: string;
  blocks: DocumentParseBlock[];
}
export interface DocumentParseJobView {
  jobId: string;
  materialId: string;
  sourceRevision: string;
  sourceByteHash: string;
  mode: 'local' | 'online' | 'self_hosted';
  configRevision: string;
  recipeHash: string;
  parserVersion?: string;
  status:
    | 'pending'
    | 'running'
    | 'completed'
    | 'failed'
    | 'partial'
    | 'unknown'
    | 'stopped'
    | 'stale';
  stages: Record<DocumentParseStage, DocumentParseStageState>;
  coverage: 'complete' | 'partial' | 'unknown';
  pages: DocumentParsePage[];
  /** DTO page/block budget can omit details without changing extraction coverage. */
  detailsTruncated: boolean;
  reason?: string;
  canRetry: boolean;
  canStopWaiting: boolean;
  createdAt: number;
  updatedAt: number;
}
export interface DocumentParseState {
  jobs: DocumentParseJobView[];
  configuration?: { revision: string; mode: 'local' | 'online' | 'self_hosted'; readiness: string };
  unavailableReason?: string;
}
export interface DocumentParseAssetView {
  mime: 'image/png' | 'image/jpeg' | 'image/webp';
  dataUrl: string;
  sourceByteHash: string;
  pageIndex?: number;
}
