import { z } from 'zod';

/** Current resource lifecycle reported by the fixed Main-owned reranker catalog. */
export type RerankerResourceState =
  | 'missing'
  | 'checking'
  | 'ready'
  | 'downloading'
  | 'loading'
  | 'loaded'
  | 'error';

/** Explicit user actions accepted by the Main-owned reranker resource service. */
export type RerankerResourceAction =
  | 'inspect'
  | 'download'
  | 'cancel-download'
  | 'load'
  | 'unload'
  | 'retry';

export interface RerankerResourceSnapshot {
  readonly state: RerankerResourceState;
  /** Catalog model identity when known; null does not select or infer a model. */
  readonly model: string | null;
  /** Catalog revision identity when known; null does not select or infer a revision. */
  readonly revision: string | null;
  /** Runtime availability observed by the resource owner; null means not yet determined. */
  readonly runtimeAvailable: boolean | null;
  /** Actual runtime-unavailable explanation supplied by the owner, when recorded. */
  readonly runtimeReason?: string;
  /** Artifact-file observation used by the resource owner. */
  readonly files: 'missing' | 'retained' | 'unknown';
  /** Explicit network-download policy; this is not a connectivity probe or a local-model inference. */
  readonly offline: boolean;
  /** Manifest total bytes when known; null or absence means unknown. */
  readonly totalBytes?: number | null;
  /** Manifest file count when known; null or absence means unknown. */
  readonly fileCount?: number | null;
  /** Current download operation used to correlate cancellation; null means no current operation is known. */
  readonly operationId: string | null;
  /** Verified file count when available; null or absence means unknown. */
  readonly verifiedFiles?: number | null;
  /** Actual observed transfer bytes when available; null or absence means unknown. */
  readonly receivedBytes?: number | null;
  /** Live transfer speed in bytes/sec during active downloads; null or absence outside downloads. */
  readonly speedBytesPerSec?: number | null;
  /** Actual user-facing failure supplied by the owner, when known. */
  readonly error?: string;
}

const operationIdSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => value.trim().length > 0, 'operationId must not be blank');

const actionOnly = <Action extends Exclude<RerankerResourceAction, 'cancel-download'>>(
  action: Action,
) => z.object({ action: z.literal(action) }).strict();

/** Strict wire contract: ordinary actions contain only `action`; cancellation also requires its operation identity. */
export const rerankerResourceCommandSchema = z.discriminatedUnion('action', [
  actionOnly('inspect'),
  actionOnly('download'),
  z.object({ action: z.literal('cancel-download'), operationId: operationIdSchema }).strict(),
  actionOnly('load'),
  actionOnly('unload'),
  actionOnly('retry'),
]);

export type RerankerResourceCommand = z.infer<typeof rerankerResourceCommandSchema>;

export type RerankerResourceResult =
  | { ok: true; status: RerankerResourceSnapshot }
  | { ok: false; error: string; status: RerankerResourceSnapshot };

export interface RerankerResourcesDesktopApi {
  read(): Promise<RerankerResourceSnapshot>;
  command(input: RerankerResourceCommand): Promise<RerankerResourceResult>;
  onChanged(listener: (status: RerankerResourceSnapshot) => void): () => void;
}

export const RERANKER_RESOURCES_CHANNELS = Object.freeze({
  read: 'reranker-resources:read',
  command: 'reranker-resources:command',
  changed: 'reranker-resources:changed',
});
