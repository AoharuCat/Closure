import { z } from 'zod';
import {
  ALL_DEEP_INQUIRY_TOOL_IDS,
  DEEP_INQUIRY_COMMAND_TOOL_IDS,
  DEEP_INQUIRY_TOOL_IDS,
  DEEP_READING_TOOL_IDS,
  branchMergeSelectionSchema,
  deepInquiryApplyToolInputSchema,
  deepInquiryControlToolInputSchema,
  deepInquiryDecideToolInputSchema,
  deepInquiryPlanChangeToolInputSchema,
  deepInquiryReadToolInputSchema,
  deepInquiryStartToolInputSchema,
  deepInquirySteerToolInputSchema,
  deepReadingReadToolInputSchema,
  deepReadingStartToolInputSchema,
  type AnyDeepInquiryToolId,
  type DeepInquiryCommandToolId,
  type DeepInquiryToolId,
  type DeepReadingToolId,
} from '@closure/shared-contracts';
import type { ToolDefinition } from '../types';
import { remoteToolProxy } from './remote';

export const DEEP_INQUIRY_BRANCH_TOOL_IDS = [
  'deep_inquiry_merge',
  'deep_inquiry_discard_branch',
] as const;
export type DeepInquiryBranchToolId = (typeof DEEP_INQUIRY_BRANCH_TOOL_IDS)[number];

export const deepInquiryMergeToolInputSchema = z.object({
  runId: z
    .string()
    .min(1)
    .describe(
      'Target deep inquiry run ID whose shadow branch should be merged into the main project',
    ),
  selection: branchMergeSelectionSchema
    .optional()
    .describe(
      'Optional partial merge selection and conflict resolutions (includeDomains, excludeDomains, includeFiles, excludeFiles, resolutions, allowLockedOverride, includeJournalOps)',
    ),
  requireCleanDirectMerge: z
    .boolean()
    .optional()
    .describe(
      'When true, refuse to merge unless the branch is completely clean with zero conflicts and zero locked-field conflicts',
    ),
  commitMessage: z
    .string()
    .max(400)
    .optional()
    .describe('Optional merge commit message for the main project timeline'),
  deleteBranchAfter: z
    .boolean()
    .optional()
    .describe(
      'Whether to delete the temporary di/<runId> branch ref after merge succeeds (default true)',
    ),
});

export const deepInquiryDiscardBranchToolInputSchema = z.object({
  runId: z
    .string()
    .min(1)
    .describe('Target deep inquiry run ID whose shadow branch workspace should be discarded'),
});

export {
  ALL_DEEP_INQUIRY_TOOL_IDS,
  DEEP_INQUIRY_COMMAND_TOOL_IDS,
  DEEP_INQUIRY_TOOL_IDS,
  DEEP_READING_TOOL_IDS,
  type AnyDeepInquiryToolId,
  type DeepInquiryCommandToolId,
  type DeepInquiryToolId,
  type DeepReadingToolId,
};

export const deepInquiryStartTool = remoteToolProxy({
  id: 'deep_inquiry_start',
  description:
    'Start a background multi-perspective deep inquiry and continuity audit run bound to the current session so completion notifies the main conversation. Supports optional workspaceMode ("branch_workspace" default for isolated shadow branch edits when non-00000 and non-readonly, or "readonly_research"). Main conversation only; not available inside chapter drafting sub-runs.',
  parameters: deepInquiryStartToolInputSchema,
});

export const deepInquiryReadParamsSchema = deepInquiryReadToolInputSchema.extend({
  runId: z
    .string()
    .optional()
    .describe(
      'Optional deep inquiry run ID. Omit runId (or pass empty string) to list all deep inquiry runs in the current project with runId, title, status, and pending branches; pass runId to read a specific run.',
    ),
  section: deepInquiryReadToolInputSchema.shape.section.describe(
    'Optional focused report section ("summary" | "candidates" | "contradictions" | "options" | "narrative" | "audit" | "branch"). Use section + offsetChar/maxChars to read large reports incrementally without guessing .closure/ paths.',
  ),
  offsetChar: deepInquiryReadToolInputSchema.shape.offsetChar.describe(
    'Optional zero-based character offset for paginating large deep inquiry sections or narrative/audit reports.',
  ),
  maxChars: deepInquiryReadToolInputSchema.shape.maxChars.describe(
    'Optional maximum characters to return (500..24000) when paginating large deep inquiry reports.',
  ),
  branchId: deepInquiryReadToolInputSchema.shape.branchId.describe(
    'Optional branch ID when inspecting a specific deep inquiry branch or node section.',
  ),
});

export const deepInquiryReadTool = remoteToolProxy({
  id: 'deep_inquiry_read',
  description:
    'List all deep inquiry runs in the current project (with runId, title, status, and pending shadow branches) when runId is omitted, or read details of a specific runId. For large reports, pass section ("summary" | "candidates" | "contradictions" | "options" | "narrative" | "audit" | "branch") with offsetChar and maxChars (and optional branchId) to paginate cleanly instead of guessing .closure/ file paths.',
  parameters: deepInquiryReadParamsSchema,
});

export const deepInquiryApplyTool = remoteToolProxy({
  id: 'deep_inquiry_apply',
  description:
    'Atomically apply approved deep inquiry proposals across project domains (outline, episodes, scene graph, setting cards, relationships, promises, story decisions, chapter brief, and setting docs) with lock policy support (skip_locked or override_with_audit), full rollback on error, and archived reports. Main conversation only.',
  parameters: deepInquiryApplyToolInputSchema,
});

export const deepInquirySteerTool = remoteToolProxy({
  id: 'deep_inquiry_steer',
  description:
    'Inject live author direction constraints or course corrections (tell) into a running deep inquiry tree, a specific node, or an active sister card without stopping sibling branches. Main conversation only; forbidden in readonly mode and 00000 sandbox.',
  parameters: deepInquirySteerToolInputSchema,
});

export const deepInquiryPlanChangeTool = remoteToolProxy({
  id: 'deep_inquiry_plan_change',
  description:
    'Mutate a live deep inquiry plan on the fly: add_card, reassign_card, cancel_card, add_child_node, prune_branch, consult a completed card (with optional promote=true to upgrade into a formal DAG node), or promote_consultation. Main conversation only; forbidden in readonly mode.',
  parameters: deepInquiryPlanChangeToolInputSchema,
});

export const deepInquiryDecideTool = remoteToolProxy({
  id: 'deep_inquiry_decide',
  description:
    'Persist an authoritative author decision (approve, reject with reason & authorConstraint, override, reframe, defer, reopen with rebuttalToReason, or intentionally_blank) as canonical ruling on a node/path and automatically cascade constraints downstream. Main conversation only; forbidden in readonly mode.',
  parameters: deepInquiryDecideToolInputSchema,
});

export const deepInquiryControlTool = remoteToolProxy({
  id: 'deep_inquiry_control',
  description:
    'Control or inspect a deep inquiry run: hot-adjust DAG limits (maxDepth 1..12, maxNodes 1..500, cardsPerNode 1..12, maxFollowups 0..8, maxRevisions 0..8, parallelNodes 1..6, sisterParallel 1..8, executionMode), pause, resume, update-budget, cancel, force-finalize, or fetch a live living_tree_snapshot. Main conversation only.',
  parameters: deepInquiryControlToolInputSchema,
});

export const deepInquiryMergeTool = remoteToolProxy({
  id: 'deep_inquiry_merge',
  description:
    'Merge a DeepInquiry shadow branch (di/<runId>) back into the main project via serialized 3-way structured merge and project database/Hindsight journal replay. When clean (zero conflicts), merges directly with a pre-merge safety snapshot; when unresolved or locked-field conflicts exist, refuses without mutating the main project and returns structured conflict details so Leader can consult the author and pass selection.resolutions / allowLockedOverride. Main conversation only; requires execution/auto mode; forbidden in readonly, child/chapter-chain, and 00000 sandbox.',
  parameters: deepInquiryMergeToolInputSchema,
});

export const deepInquiryDiscardBranchTool = remoteToolProxy({
  id: 'deep_inquiry_discard_branch',
  description:
    'Discard a DeepInquiry shadow branch ref (di/<runId>) and remove its isolated shadow workspace directory without touching any files in the main project. Main conversation only; requires execution/auto mode; forbidden in readonly, child/chapter-chain, and 00000 sandbox.',
  parameters: deepInquiryDiscardBranchToolInputSchema,
});

export const deepReadingStartTool = remoteToolProxy({
  id: 'deep_reading_start',
  description:
    'Start a structured Deep Reading session (/read) on one or more project documents (materials/, inbox/ attachments including derived PDF/DOCX/PPTX/XLSX markdown, research/, references/, or MinerU artifacts), bound to the current conversation, returning Turn-1 structured analysis and verified dual-page citations directly. Main conversation only; forbidden in readonly mode, child/chapter-chain runs, and 00000 sandbox.',
  parameters: deepReadingStartToolInputSchema,
});

export const deepReadingReadTool = remoteToolProxy({
  id: 'deep_reading_read',
  description:
    'List readable deep reading sessions in the current project when sessionId is omitted, or read session overview and paginated turn notes/citations for a specific sessionId (with optional turnId, offsetChar, and maxChars). Main conversation only.',
  parameters: deepReadingReadToolInputSchema,
});

export const deepInquiryTools: readonly ToolDefinition<any>[] = [
  deepInquiryStartTool,
  deepInquiryReadTool,
  deepInquiryApplyTool,
  deepInquirySteerTool,
  deepInquiryPlanChangeTool,
  deepInquiryDecideTool,
  deepInquiryControlTool,
  deepInquiryMergeTool,
  deepInquiryDiscardBranchTool,
  deepReadingStartTool,
  deepReadingReadTool,
];
