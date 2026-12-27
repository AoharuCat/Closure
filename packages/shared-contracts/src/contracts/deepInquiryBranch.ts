import { z } from 'zod';
import { effectiveRatingTrackSchema, type EffectiveRatingTrack } from './effective-rating-track';

/**
 * Wave 20A: DeepInquiry Shadow Git Branch Workspace & Hybrid Merge Contracts.
 *
 * Canonical shared constants, Zod schemas, and TypeScript types consumed by:
 * - `w20a-contracts-db` (`sqliteStore.ts` v22 + `branchRunStoreHelpers.ts`)
 * - `w20a-shadow-git` (`branchGitPlumbing.ts` + `branchShadowWorkspace.ts`)
 * - `w20a-hybrid-merge` (`branchStructuredMerge.ts` + `branchJournalReplay.ts` + `branchMergeCoordinator.ts`)
 */

// ── Pinned Constants ──

export const BRANCH_JOURNAL_FILENAME = '.closure-branch-journal.json';
export const DEEP_INQUIRY_BRANCH_PREFIX = 'di/';
export const MAX_ACTIVE_BRANCH_WORKSPACES_PER_PROJECT = 3;

/**
 * Tools strictly forbidden inside an isolated DeepInquiry shadow branch workspace.
 * Covers direct manuscript/batch/variant writers, interactive author prompts, visual/destructive
 * proposals, global craft writes, image generation, and all recursive/orchestration dispatchers.
 */
export const SHADOW_BRANCH_FORBIDDEN_TOOLS: readonly string[] = Object.freeze([
  // Direct manuscript / batch / variant / interactive / UI-prompt / visual / destructive / global / materials-escaping tools
  'write_chapter',
  'chapter_write',
  'rewrite_passage',
  'run_audit_rescue',
  'start_batch',
  'batch_status',
  'end_batch',
  'draw_variants',
  'ask_author',
  'present_result',
  'end_methodology',
  'workbench_request_execution',
  'workbench_write_draft',
  'request_style_input',
  'set_participation_gear',
  'studio_prompt_edit',
  'propose_visual_generation',
  'propose_safe_delete',
  'propose_chapter_rollback',
  'propose_git_restore',
  'git_commit',
  'git_create_checkpoint',
  'safe_entity_rename',
  'save_craft_doc',
  'author_profile_update',
  'promote_research_cache',
  'media_transcribe',
  'video_fetch_evidence',
  'generate_image',
  'edit_image',
  // Chapter acceptance / review / ledger / card-schema mutators (P0 #5 Wave 20B)
  'accept_chapter_candidate',
  'sync_chapter_state',
  'review_existing_chapter',
  'review_episode_batch',
  'materialize_chapter_summary',
  'record_episode_mentions',
  'degrade_episode_mentions',
  'card_schema_update',
  // Recursive DeepInquiry & orchestration / subagent dispatch tools
  'deep_inquiry_start',
  'deep_inquiry_read',
  'deep_inquiry_apply',
  'deep_inquiry_steer',
  'deep_inquiry_plan_change',
  'deep_inquiry_decide',
  'deep_inquiry_control',
  'deep_inquiry_merge',
  'deep_inquiry_discard_branch',
  'deep_reading_start',
  'deep_reading_read',
  'card_board_dispatch',
  'card_board_consult',
  'spawn_agent',
  'spawn_agent_bg',
  'bg_tasks_status',
  'bg_task_result',
  'bg_task_cancel',
  'bg_task_resume',
  'dispatch_researcher',
  'dispatch_story_planner',
  'dispatch_episode_planner',
  'dispatch_council_member',
  'workbench_plan_discussion',
  'dispatch_style_analyzer',
  'request_deep_research',
  'consult_plot_council',
]);

export const SHADOW_BRANCH_FORBIDDEN_TOOL_SET: ReadonlySet<string> = new Set(
  SHADOW_BRANCH_FORBIDDEN_TOOLS,
);

/**
 * Fail-closed check for whether a tool may be invoked inside a DeepInquiry shadow branch workspace.
 */
export function isToolAllowedInShadowBranch(toolName: string): boolean {
  const normalized = typeof toolName === 'string' ? toolName.trim() : '';
  if (!normalized) return false;
  if (normalized.toLowerCase().startsWith('browser_')) return false;
  return !SHADOW_BRANCH_FORBIDDEN_TOOL_SET.has(normalized);
}

// ── Workspace Mode & Merge Status Enums ──

export const DEEP_INQUIRY_WORKSPACE_MODES = ['branch_workspace', 'readonly_research'] as const;
export const deepInquiryWorkspaceModeSchema = z.enum(DEEP_INQUIRY_WORKSPACE_MODES);
export type DeepInquiryWorkspaceMode = z.infer<typeof deepInquiryWorkspaceModeSchema>;

export const DEEP_INQUIRY_BRANCH_MERGE_STATUSES = [
  'none',
  'active',
  'ready_clean',
  'ready_conflict',
  'merged',
  'discarded',
  'failed',
] as const;
export const deepInquiryBranchMergeStatusSchema = z.enum(DEEP_INQUIRY_BRANCH_MERGE_STATUSES);
export type DeepInquiryBranchMergeStatus = z.infer<typeof deepInquiryBranchMergeStatusSchema>;

// ── Branch SQLite / Hindsight Replay Journal ──

export const BRANCH_JOURNAL_OP_KINDS = [
  'world_table_define',
  'world_table_mutate',
  'write_world_events',
  'amend_world_state',
  'feedback_ledger_write',
  'hindsight_retain_project',
  'global_proposal_note',
] as const;
export const branchJournalOpKindSchema = z.enum(BRANCH_JOURNAL_OP_KINDS);
export type BranchJournalOpKind = z.infer<typeof branchJournalOpKindSchema>;

export const branchJournalOpSchema = z.object({
  opId: z.string().min(1),
  kind: branchJournalOpKindSchema,
  createdAt: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
  ratingTrack: effectiveRatingTrackSchema.optional(),
  summary: z.string().optional(),
});
export interface BranchJournalOp {
  opId: string;
  kind: BranchJournalOpKind;
  createdAt: string;
  payload: Record<string, unknown>;
  ratingTrack?: EffectiveRatingTrack;
  summary?: string;
}

export const branchJournalFileSchema = z.object({
  version: z.literal(1),
  runId: z.string().min(1),
  branchName: z.string().min(1),
  baseCommitOid: z.string().min(1),
  ops: z.array(branchJournalOpSchema),
});
export interface BranchJournalFile {
  version: 1;
  runId: string;
  branchName: string;
  baseCommitOid: string;
  ops: BranchJournalOp[];
}

export const branchJournalOpSummarySchema = z.object({
  opId: z.string().min(1),
  kind: branchJournalOpKindSchema,
  summary: z.string().optional(),
  ratingTrack: effectiveRatingTrackSchema.optional(),
});
export interface BranchJournalOpSummary {
  opId: string;
  kind: BranchJournalOpKind;
  summary?: string;
  ratingTrack?: EffectiveRatingTrack;
}

// ── Structured 3-Way Merge Conflicts, Diffs & Dry-Run Report ──

export const STRUCTURED_MERGE_CONFLICT_REASONS = [
  'both_modified',
  'locked_field_protected',
  'deleted_vs_modified',
  'binary_conflict',
] as const;
export const structuredMergeConflictReasonSchema = z.enum(STRUCTURED_MERGE_CONFLICT_REASONS);
export type StructuredMergeConflictReason = z.infer<typeof structuredMergeConflictReasonSchema>;

export const structuredMergeConflictMinimalWindowSchema = z.object({
  prefixContext: z.string(),
  suffixContext: z.string(),
  baseExcerpt: z.string(),
  mainExcerpt: z.string(),
  branchExcerpt: z.string(),
  windowBaseStart: z.number().int().nonnegative(),
  windowBaseEnd: z.number().int().nonnegative(),
});
export interface StructuredMergeConflictMinimalWindow {
  prefixContext: string;
  suffixContext: string;
  baseExcerpt: string;
  mainExcerpt: string;
  branchExcerpt: string;
  windowBaseStart: number;
  windowBaseEnd: number;
}

export const structuredMergeConflictSchema = z.object({
  id: z.string().min(1),
  filePath: z.string().min(1),
  domain: z.string().min(1),
  entityId: z.string().min(1).optional(),
  fieldPath: z.string().min(1).optional(),
  reason: structuredMergeConflictReasonSchema,
  baseSummary: z.string().optional(),
  mainSummary: z.string().optional(),
  branchSummary: z.string().optional(),
  recommendedResolution: z.enum(['keep_main', 'take_branch']).optional(),
  locked: z.boolean().optional(),
  minimalWindow: structuredMergeConflictMinimalWindowSchema.optional(),
});
export interface StructuredMergeConflict {
  id: string;
  filePath: string;
  domain: string;
  entityId?: string;
  fieldPath?: string;
  reason: StructuredMergeConflictReason;
  baseSummary?: string;
  mainSummary?: string;
  branchSummary?: string;
  recommendedResolution?: 'keep_main' | 'take_branch';
  locked?: boolean;
  minimalWindow?: StructuredMergeConflictMinimalWindow;
}

export const branchFileDiffSummarySchema = z.object({
  filePath: z.string().min(1),
  status: z.enum(['added', 'modified', 'deleted']),
  domain: z.string().min(1),
  addedLines: z.number().int().nonnegative(),
  removedLines: z.number().int().nonnegative(),
  previewUnifiedDiff: z.string().optional(),
});
export interface BranchFileDiffSummary {
  filePath: string;
  status: 'added' | 'modified' | 'deleted';
  domain: string;
  addedLines: number;
  removedLines: number;
  previewUnifiedDiff?: string;
}

export const branchDomainChangeSummarySchema = z.object({
  domain: z.string().min(1),
  added: z.number().int().nonnegative(),
  modified: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative(),
  entityIds: z.array(z.string()).optional(),
  summary: z.string().optional(),
});
export interface BranchDomainChangeSummary {
  domain: string;
  added: number;
  modified: number;
  deleted: number;
  entityIds?: string[];
  summary?: string;
}

export const branchDryRunMergeReportSchema = z.object({
  runId: z.string().min(1),
  branchName: z.string().min(1),
  baseCommitOid: z.string().min(1),
  mainHeadOid: z.string().min(1),
  branchHeadOid: z.string().min(1),
  status: z.enum(['clean', 'conflict', 'empty']),
  canDirectMerge: z.boolean(),
  changedFiles: z.array(branchFileDiffSummarySchema),
  domainChanges: z.array(branchDomainChangeSummarySchema),
  journalOpCount: z.number().int().nonnegative(),
  journalOpsSummary: z.array(branchJournalOpSummarySchema),
  conflicts: z.array(structuredMergeConflictSchema),
  lockedConflictCount: z.number().int().nonnegative(),
  generatedAt: z.string().min(1),
});
export interface BranchDryRunMergeReport {
  runId: string;
  branchName: string;
  baseCommitOid: string;
  mainHeadOid: string;
  branchHeadOid: string;
  status: 'clean' | 'conflict' | 'empty';
  canDirectMerge: boolean;
  changedFiles: BranchFileDiffSummary[];
  domainChanges: BranchDomainChangeSummary[];
  journalOpCount: number;
  journalOpsSummary: BranchJournalOpSummary[];
  conflicts: StructuredMergeConflict[];
  lockedConflictCount: number;
  generatedAt: string;
}

// ── Merge Resolution & Partial Selection ──

export const branchMergeResolutionEntrySchema = z.object({
  conflictId: z.string().min(1),
  action: z.enum(['keep_main', 'take_branch', 'custom_value']),
  customValue: z.unknown().optional(),
});
export interface BranchMergeResolutionEntry {
  conflictId: string;
  action: 'keep_main' | 'take_branch' | 'custom_value';
  customValue?: unknown;
}

export const branchMergeSelectionSchema = z.object({
  includeFiles: z.array(z.string().min(1)).optional(),
  includeDomains: z.array(z.string().min(1)).optional(),
  excludeFiles: z.array(z.string().min(1)).optional(),
  excludeDomains: z.array(z.string().min(1)).optional(),
  resolutions: z.array(branchMergeResolutionEntrySchema).optional(),
  allowLockedOverride: z.boolean().optional(),
  includeJournalOps: z.boolean().optional(),
});
export interface BranchMergeSelection {
  includeFiles?: string[];
  includeDomains?: string[];
  excludeFiles?: string[];
  excludeDomains?: string[];
  resolutions?: BranchMergeResolutionEntry[];
  allowLockedOverride?: boolean;
  includeJournalOps?: boolean;
}

// ── Persisted Run Branch Metadata ──

export const deepInquiryBranchMetadataSchema = z.object({
  workspaceMode: deepInquiryWorkspaceModeSchema,
  branchName: z.string().min(1).optional(),
  baseCommitOid: z.string().min(1).optional(),
  headCommitOid: z.string().min(1).optional(),
  shadowWorkspacePath: z.string().min(1).optional(),
  mergeStatus: deepInquiryBranchMergeStatusSchema,
  commitCount: z.number().int().nonnegative(),
  journalOpCount: z.number().int().nonnegative(),
  mergeCommitOid: z.string().min(1).optional(),
  preMergeSnapshotOid: z.string().min(1).optional(),
  lastDryRunAt: z.string().min(1).optional(),
  mergeReport: branchDryRunMergeReportSchema.optional(),
});
export interface DeepInquiryBranchMetadata {
  workspaceMode: DeepInquiryWorkspaceMode;
  branchName?: string;
  baseCommitOid?: string;
  headCommitOid?: string;
  shadowWorkspacePath?: string;
  mergeStatus: DeepInquiryBranchMergeStatus;
  commitCount: number;
  journalOpCount: number;
  mergeCommitOid?: string;
  preMergeSnapshotOid?: string;
  lastDryRunAt?: string;
  mergeReport?: BranchDryRunMergeReport;
}
