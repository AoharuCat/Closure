import { z } from 'zod';
import { sourceRefSchema } from './source-lifecycle';
// Primitive locator transport lives here so WorldIssue never imports Atlas
// command validation, read-context, native ports or the world-state reducer.
const id = z.string().min(1).max(256);
export const atlasSyncShaSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const atlasSyncOperationSchema = z
  .object({ projectPath: z.string().min(1).max(4096), sessionId: id, originalRequestId: id })
  .strict();
export const atlasSyncOccurrenceSchema = z
  .object({
    kind: z.literal('live-tool'),
    sourceMessageId: z.string().regex(/^pi@[1-9][0-9]*$/),
    callId: z.string().min(1).max(4096),
    callIndex: z.number().int().nonnegative().max(127),
    toolName: z.enum(['atlas_sync_propose', 'atlas_sync_review', 'atlas_sync_apply']),
  })
  .strict();
export const atlasSyncToolResultLocatorSchema = z
  .object({
    operation: atlasSyncOperationSchema,
    conversationId: id,
    requestId: id,
    occurrence: atlasSyncOccurrenceSchema,
    occurrenceKey: z.string().min(1).max(4096),
    toolResultEntryId: id,
    paramsSha256: atlasSyncShaSchema,
    resultSha256: atlasSyncShaSchema,
  })
  .strict();
export type AtlasSyncToolResultLocator = z.infer<typeof atlasSyncToolResultLocatorSchema>;
export const atlasSyncProposalLocatorSchema = z
  .object({
    kind: z.literal('atlas-sync-proposal'),
    native: atlasSyncToolResultLocatorSchema,
    commandSha256: atlasSyncShaSchema,
    basisSha256: atlasSyncShaSchema,
  })
  .strict();
export type PiNativeAtlasSyncProposalLocator = z.infer<typeof atlasSyncProposalLocatorSchema>;
export const atlasSyncTargetSchema = z
  .object({ collection: z.enum(['objects', 'connections', 'features']), id })
  .strict();

export const spatialWorldIssueSchema = z
  .object({
    code: z.literal('spatial-sync'),
    path: z.string().min(1).max(4096),
    message: z.string().min(1).max(8192),
    spatial: z
      .object({
        disposition: z.enum(['impact', 'locked', 'stale', 'unknown']),
        commandSha256: atlasSyncShaSchema,
        basisSha256: atlasSyncShaSchema,
        mapRevision: z.number().int().nonnegative(),
        sourceRefs: z.array(sourceRefSchema).max(132),
        targets: z.array(atlasSyncTargetSchema).min(1).max(32),
        evidence: z
          .object({
            proposal: atlasSyncProposalLocatorSchema,
            review: atlasSyncToolResultLocatorSchema.optional(),
            receipt: atlasSyncToolResultLocatorSchema.optional(),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();
export type AtlasSpatialWorldIssue = z.infer<typeof spatialWorldIssueSchema>;
export const atlasSyncIssuePageSchema = z
  .object({
    sourceRevision: atlasSyncShaSchema,
    mapRevision: z.number().int().nonnegative(),
    items: z.array(spatialWorldIssueSchema).max(64),
    completeness: z.enum(['complete', 'incomplete']),
    diagnostics: z
      .array(
        z
          .object({ code: z.string().min(1).max(256), message: z.string().min(1).max(8192) })
          .strict(),
      )
      .max(64),
    nextCursor: z.string().max(8192).optional(),
  })
  .strict();
export type AtlasSyncIssuePage = z.infer<typeof atlasSyncIssuePageSchema>;
