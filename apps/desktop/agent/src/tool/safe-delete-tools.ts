import { z } from 'zod';
import {
  atlasCollectionNameSchema,
  deleteTargetKindSchema,
  deleteTargetSchema,
} from '@closure/shared-contracts/server';
import type { ToolClass } from '../runtime/toolPolicy';
import type { ToolDefinition } from '../types';
import { remoteToolProxy } from './remote';

export const extendedChapterDeletePolicySchema = z.enum([
  'renumber_shift',
  'preserve_gap_freeze',
  'intermediate_remove_shift_numbering',
  'intermediate_clear_keep_numbering',
  'rollback_latest_keep_episode',
  'rollback_latest_with_episode',
]);

export const deleteImpactPreviewParamsSchema = z
  .object({
    target: deleteTargetSchema
      .optional()
      .describe(
        'Target descriptor { kind, id, collection?, label? } to preview deletion impact for',
      ),
    kind: deleteTargetKindSchema
      .optional()
      .describe('Flat alternative: target entity kind (paired with id)'),
    id: z.string().min(1).optional().describe('Flat alternative: target entity ID'),
    collection: atlasCollectionNameSchema
      .optional()
      .describe('Optional atlas collection when kind === "atlas_entity"'),
    label: z.string().optional().describe('Optional display label'),
    confirmUnlockLocked: z
      .boolean()
      .optional()
      .describe('Preview impact assuming locked entities are unlocked (still strictly read-only)'),
    allowNonLatestChapterRemove: z
      .boolean()
      .optional()
      .describe(
        'Preview impact of removing a non-latest chapter under renumber or gap-preserving policies',
      ),
  })
  .refine((v) => Boolean(v.target || (v.kind && v.id)), {
    message: '必须提供 target: { kind, id } 或顶层 kind + id',
  });

export const proposeSafeDeleteParamsSchema = z
  .object({
    target: deleteTargetSchema
      .optional()
      .describe('Target descriptor { kind, id, collection?, label? } to propose deleting'),
    kind: deleteTargetKindSchema
      .optional()
      .describe('Flat alternative: target entity kind (paired with id)'),
    id: z.string().min(1).optional().describe('Flat alternative: target entity ID'),
    collection: atlasCollectionNameSchema
      .optional()
      .describe('Optional atlas collection when kind === "atlas_entity"'),
    label: z.string().optional().describe('Optional display label'),
    chapterPolicy: extendedChapterDeletePolicySchema
      .optional()
      .describe('Suggested chapter numbering and episode handling policy when deleting a chapter'),
    confirmUnlockLocked: z
      .boolean()
      .optional()
      .describe('Include an explicit unlock confirmation request if the target is locked'),
    reassignments: z
      .record(z.string(), z.string())
      .optional()
      .describe('Optional reference reassignment map from old entity IDs to replacement IDs'),
    reason: z
      .string()
      .optional()
      .describe('Explanation of why deletion is proposed and any safer alternatives'),
  })
  .refine((v) => Boolean(v.target || (v.kind && v.id)), {
    message: '必须提供 target: { kind, id } 或顶层 kind + id',
  });

export const proposeChapterRollbackParamsSchema = z.object({
  chapterId: z
    .string()
    .min(1)
    .optional()
    .describe('Optional latest chapter ID (defaults to the most recent chapter if omitted)'),
  policy: z
    .enum(['rollback_latest_keep_episode', 'rollback_latest_with_episode'])
    .optional()
    .describe(
      'Rollback policy: rollback_latest_keep_episode (clear prose and derived state but keep episode outline) or rollback_latest_with_episode (also remove the episode outline)',
    ),
  reason: z
    .string()
    .optional()
    .describe('Explanation of why rolling back the latest chapter is proposed'),
});

export const deleteImpactPreviewTool = remoteToolProxy({
  id: 'delete_impact_preview',
  description:
    'Read-only impact scan for deleting any project entity (setting card, chapter, volume, episode, scene, storyline, map object, promise, arc, draft, inquiry record, or material). Identifies auto-cleanable links, references needing reassignment, prose conflicts, and softer retirement alternatives without modifying any files.',
  parameters: deleteImpactPreviewParamsSchema,
});

/**
 * CRITICAL INVARIANT: Proposal-only (`'read'`).
 * NEVER executes destructive deletion directly, even in `auto` mode — always emits a confirmation
 * card (`requiresAuthorConfirmation: true`, `executed: false`) requiring explicit human UI approval.
 */
export const proposeSafeDeleteTool = remoteToolProxy({
  id: 'propose_safe_delete',
  description:
    'Submit a safe-deletion confirmation proposal card to the author (read-only proposal; never deletes directly, even in auto mode). Includes full impact scan, trash-recoverable protection, and softer retirement suggestions, executing only after the author confirms in the UI.',
  parameters: proposeSafeDeleteParamsSchema,
});

/**
 * CRITICAL INVARIANT: Proposal-only (`'read'`).
 * NEVER executes chapter rollback directly, even in `auto` mode — always emits a confirmation
 * card (`requiresAuthorConfirmation: true`, `executed: false`) requiring explicit human UI approval.
 */
export const proposeChapterRollbackTool = remoteToolProxy({
  id: 'propose_chapter_rollback',
  description:
    'Submit a confirmation proposal card to roll back the latest chapter (read-only proposal; never deletes chapters or rewinds world state directly). Previews linked world slices, mention records, summary caches, and episode retention options, executing only after explicit author confirmation.',
  parameters: proposeChapterRollbackParamsSchema,
});

export const safeDeleteTools: ToolDefinition<any>[] = [
  deleteImpactPreviewTool,
  proposeSafeDeleteTool,
  proposeChapterRollbackTool,
];

export const SAFE_DELETE_TOOL_IDS = [
  'delete_impact_preview',
  'propose_safe_delete',
  'propose_chapter_rollback',
] as const;

export const SAFE_DELETE_READ_TOOL_IDS = SAFE_DELETE_TOOL_IDS;

export const SAFE_DELETE_TOOL_CLASSES: Readonly<
  Record<(typeof SAFE_DELETE_TOOL_IDS)[number], ToolClass>
> = {
  delete_impact_preview: 'read',
  propose_safe_delete: 'read',
  propose_chapter_rollback: 'read',
};
