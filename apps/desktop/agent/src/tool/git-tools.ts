import { z } from 'zod';
import type { ToolClass } from '../runtime/toolPolicy';
import type { ToolDefinition } from '../types';
import { remoteToolProxy } from './remote';

export const milestoneCheckpointCategorySchema = z.enum([
  'chapter-settle',
  'safety-anchor',
  'deep-inquiry',
  'batch',
  'milestone',
]);

export const gitCreateCheckpointParamsSchema = z.object({
  label: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Short title for this milestone checkpoint (e.g. "Volume 1 finalized", "Pre-refactor backup")',
    ),
  message: z
    .string()
    .optional()
    .describe('Optional detailed checkpoint note (used as title if label is omitted)'),
  category: milestoneCheckpointCategorySchema
    .optional()
    .describe(
      'Checkpoint category (default milestone; chapter-settle, safety-anchor, deep-inquiry, or batch)',
    ),
  tag: z.string().optional().describe('Optional lightweight tag name (e.g. ch-012 or vol-1-end)'),
  episodeId: z.string().min(1).optional().describe('Optional associated episode ID'),
  chapterId: z.string().min(1).optional().describe('Optional associated chapter ID'),
  allowEmpty: z
    .boolean()
    .optional()
    .describe(
      'Create a checkpoint even when there are no new file changes (default false skips empty snapshots)',
    ),
});

export const proposeGitRestoreParamsSchema = z
  .object({
    targetOid: z
      .string()
      .min(4)
      .optional()
      .describe('Target historical revision hash to propose restoring (short or full hash)'),
    oid: z.string().min(4).optional().describe('Alias for targetOid'),
    reason: z
      .string()
      .optional()
      .describe(
        'Explanation of why restoring to this historical checkpoint is proposed and its expected impact',
      ),
  })
  .refine(
    (v) =>
      Boolean(
        (v.targetOid && v.targetOid.trim().length >= 4) || (v.oid && v.oid.trim().length >= 4),
      ),
    {
      message: '必须提供至少 4 位的目标节点哈希 targetOid（或 oid）',
    },
  );

export const gitCreateCheckpointTool = remoteToolProxy({
  id: 'git_create_checkpoint',
  description:
    'Create a semantic milestone checkpoint in the project local version history (automatically excludes runtime temp files, idempotently skips when unchanged by default, with optional lightweight tag). Ideal before major refactors, at volume endings, or after finalizing key chapters.',
  parameters: gitCreateCheckpointParamsSchema,
});

/**
 * CRITICAL INVARIANT: Proposal-only (`'read'`).
 * NEVER executes `git checkout` or mutates working tree / SQLite rows directly, even in `auto` mode.
 * Emits a `git_restore_proposal` confirmation card (`requiresAuthorConfirmation: true`, `executed: false`)
 * so the human author reviews affected files/chapters and confirms in the Timeline UI.
 */
export const proposeGitRestoreTool = remoteToolProxy({
  id: 'propose_git_restore',
  description:
    'Submit a confirmation proposal card to restore the project to a historical version checkpoint (read-only proposal; never executes git checkout or overwrites files directly, even in auto mode). Summarizes affected chapters, project metadata, and map diffs; after author confirmation, a protective snapshot is created before restoring.',
  parameters: proposeGitRestoreParamsSchema,
});

export const gitTimelineTools: ToolDefinition<any>[] = [
  gitCreateCheckpointTool,
  proposeGitRestoreTool,
];

/** Alias for Step 2B `builtin.ts` registration convenience. */
export const gitTools = gitTimelineTools;

export const GIT_TIMELINE_TOOL_IDS = ['git_create_checkpoint', 'propose_git_restore'] as const;

export const GIT_TIMELINE_WRITE_TOOL_IDS = ['git_create_checkpoint'] as const;

export const GIT_TIMELINE_READ_TOOL_IDS = ['propose_git_restore'] as const;

export const GIT_TIMELINE_TOOL_CLASSES: Readonly<
  Record<(typeof GIT_TIMELINE_TOOL_IDS)[number], ToolClass>
> = {
  git_create_checkpoint: 'write',
  propose_git_restore: 'read',
};
