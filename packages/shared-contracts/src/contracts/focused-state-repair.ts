import { z } from 'zod';
import { worldPatchAxisSchema, worldPatchOpSchema } from './world-state';

export const FOCUSED_REPAIR_INSTRUCTION_MAX_CHARS = 400 as const;
export const FOCUSED_REPAIR_MAX_RETRIES = 1 as const;
export const FOCUSED_REPAIR_MAX_CANDIDATE_OPS = 24 as const;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const focusedRepairErrorCodeSchema = z.enum([
  'sandbox_blocked',
  'rating_track_blocked',
  'chapter_not_found',
  'episode_unmapped',
  'no_world_state_baseline',
  'model_unavailable',
  'model_failed',
  'dry_run_rejected',
  'zero_effective_change',
  'proposal_not_found',
  'proposal_expired',
  'cas_conflict',
  'undo_not_found',
  'undo_cas_conflict',
]);
export type FocusedRepairErrorCode = z.infer<typeof focusedRepairErrorCodeSchema>;

export const focusedRepairPreviewInputSchema = z
  .object({
    projectPath: z.string().min(1),
    chapterId: z.string().min(1).max(128),
    instruction: z.string().trim().min(1).max(FOCUSED_REPAIR_INSTRUCTION_MAX_CHARS),
    targetAxes: z.array(worldPatchAxisSchema).min(1).max(5).optional(),
  })
  .strict();
export type FocusedRepairPreviewInput = z.infer<typeof focusedRepairPreviewInputSchema>;

export const focusedRepairDiffEntrySchema = z
  .object({
    id: z.string().min(1),
    subjectId: z.string().min(1),
    subjectName: z.string().optional(),
    axis: worldPatchAxisSchema,
    sliceId: z.string().min(1),
    storyTime: z.number().int(),
    path: z.string().min(1),
    op: worldPatchOpSchema,
    beforeValue: z.unknown().optional(),
    afterValue: z.unknown().optional(),
    rationale: z.string().min(1).max(300),
  })
  .strict();
export type FocusedRepairDiffEntry = z.infer<typeof focusedRepairDiffEntrySchema>;

export type FocusedRepairPreviewResult =
  | {
      readonly ok: true;
      readonly proposalId: string;
      readonly chapterId: string;
      readonly episodeId: string;
      readonly baseWorldSha256: string;
      readonly attempts: 1 | 2;
      readonly summary: string;
      readonly diffs: readonly FocusedRepairDiffEntry[];
      readonly expiresAtMs: number;
    }
  | {
      readonly ok: false;
      readonly code: FocusedRepairErrorCode;
      readonly reason: string;
      readonly attempts?: number;
      readonly diagnostics?: readonly string[];
    };

/** Zero-trust commit input: accepts only main-issued proposalId, CAS baseline hash, and optional diff subset IDs. */
export const focusedRepairCommitInputSchema = z
  .object({
    projectPath: z.string().min(1),
    proposalId: z.string().min(1).max(128),
    expectedBaseWorldSha256: z.string().regex(SHA256_HEX_RE),
    selectedDiffIds: z
      .array(z.string().min(1))
      .min(1)
      .max(FOCUSED_REPAIR_MAX_CANDIDATE_OPS)
      .optional(),
  })
  .strict();
export type FocusedRepairCommitInput = z.infer<typeof focusedRepairCommitInputSchema>;

export type FocusedRepairCommitResult =
  | {
      readonly ok: true;
      readonly undoToken: string;
      readonly chapterId: string;
      readonly appliedCount: number;
      readonly beforeWorldSha256: string;
      readonly afterWorldSha256: string;
      readonly affectedSubjectIds: readonly string[];
      readonly undoExpiresAtMs: number;
    }
  | {
      readonly ok: false;
      readonly code: FocusedRepairErrorCode;
      readonly reason: string;
      readonly currentWorldSha256?: string;
    };

/** Zero-trust undo input: accepts only main-issued undoToken and post-commit CAS hash. */
export const focusedRepairUndoInputSchema = z
  .object({
    projectPath: z.string().min(1),
    undoToken: z.string().min(1).max(128),
    expectedAfterWorldSha256: z.string().regex(SHA256_HEX_RE),
  })
  .strict();
export type FocusedRepairUndoInput = z.infer<typeof focusedRepairUndoInputSchema>;

export type FocusedRepairUndoResult =
  | {
      readonly ok: true;
      readonly chapterId: string;
      readonly restoredWorldSha256: string;
    }
  | {
      readonly ok: false;
      readonly code: FocusedRepairErrorCode;
      readonly reason: string;
      readonly currentWorldSha256?: string;
    };

export interface FocusedStateRepairDesktopApi {
  previewFocusedRepair(input: FocusedRepairPreviewInput): Promise<FocusedRepairPreviewResult>;
  commitFocusedRepair(input: FocusedRepairCommitInput): Promise<FocusedRepairCommitResult>;
  undoFocusedRepair(input: FocusedRepairUndoInput): Promise<FocusedRepairUndoResult>;
}
