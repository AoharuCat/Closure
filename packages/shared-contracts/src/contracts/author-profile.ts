// Native author profile notes live in trusted HOME, separately from creative fields.
// Auto effects require the original live native source and full-control policy.
// Suggested notes require native publication and an exact host author decision.
// Both append a frozen note/date to current content, preserving intervening author edits.
// Confirmed replay returns the saved receipt; unresolved effects cannot append again.
import { z } from 'zod';
import type { AuthorApplyResult } from './researchAuthorApplication';

/** Exact published proposal and host decision identity; no renderer note/path/date authority. */
export const applyAuthorProfileNoteInputSchema = z
  .object({
    projectPath: z.string().min(1).max(4096),
    proposalId: z.string().min(1).max(4096),
    proposalVersion: z.number().int().positive(),
    manifestHash: z.string().regex(/^[0-9a-f]{64}$/),
    actionKey: z.string().min(1).max(4096),
  })
  .strict();
export type ApplyAuthorProfileNoteInput = z.infer<typeof applyAuthorProfileNoteInputSchema>;

/**
 * Native author Apply result. The receipt carries the authoritative outcome.
 * `ok:false.reason` is user-facing and should explain the refused or uncertain action.
 */
export type ApplyAuthorProfileNoteResult =
  | { ok: true; filePath: string; receipt: AuthorApplyResult }
  | { ok: false; reason: string; receipt?: AuthorApplyResult };

/**
 * Suggested note projection. The native proposal supplies the approved operand;
 * preview content and paths are display data. An absent publication ref is unsupported.
 */
export interface AuthorProfilePatchMetadata {
  type: 'author_profile_patch';
  /** Displayed observation, also frozen in the native proposal. */
  note: string;
  /** Proposal-time tail preview, empty for an absent profile. */
  before: string;
  /** Proposal-time appended preview; never a write payload. */
  after: string;
  /** 档案文件路径（展示用）。 */
  filePath: string;
  authorProposal?: { proposalId: string; version: number; manifestHash: string };
}
