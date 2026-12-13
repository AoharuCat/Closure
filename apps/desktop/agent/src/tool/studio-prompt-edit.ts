import { z } from 'zod';
import {
  visualProviderEngineSchema,
  visualStudioLiveCharPointPatchSchema,
} from '@closure/shared-contracts';
import { remoteToolProxy } from './remote';

/**
 * Level-2 progressive tool (`visual_media` domain, `threshold = 1`) for real-time
 * collaborative reading and editing of Visual Studio prompt drafts.
 *
 * Design invariants:
 * - Pure top-level `z.object(...)` (zero `allOf`) for Draft-7 JSON Schema compatibility.
 * - Never occupies Level-1 `< 18 KiB` resident schema budget (discovered via `discover_tools`).
 * - Pure draft co-editing only — NEVER triggers image generation or Anlas billing.
 * - Shell handler enforces `00000` sandbox Fail-Closed, `execution`/`auto` write parity,
 *   and main-process `EffectiveRatingTrack` R18/NSFW blocking on all-ages projects.
 */
export const STUDIO_PROMPT_EDIT_TOOL_ID = 'studio_prompt_edit' as const;

export const studioPromptEditInputSchema = z.object({
  action: z
    .enum(['read', 'patch', 'create_tab', 'switch_tab'])
    .default('read')
    .describe(
      'Operation: read (read-only view of all studio draft tabs, prompts, character slots, parameters, locked style pack, and recent drafts; available in all modes), patch (update prompt, tags, negative prompt, characters, size, steps, or engine), create_tab (open a new comparison draft tab), or switch_tab (switch active tab). Edits drafts only and never triggers paid image generation.',
    ),
  targetTabId: z
    .string()
    .min(1)
    .max(120)
    .optional()
    .describe(
      'Target tab ID (defaults to active tab for patch; required for switch_tab; optional custom ID for create_tab)',
    ),
  title: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .optional()
    .describe('Display title when creating or renaming a tab'),
  summary: z
    .string()
    .trim()
    .min(1)
    .max(400)
    .optional()
    .describe('Short summary of the edit shown in the studio banner for quick review and undo'),
  positive: z
    .string()
    .max(24000)
    .optional()
    .describe('Replace the entire positive prompt (prefer addTags/removeTags for small tag edits)'),
  addTags: z
    .array(z.string().trim().min(1).max(300))
    .max(64)
    .optional()
    .describe('Deduplicated tags to append to the positive prompt'),
  removeTags: z
    .array(z.string().trim().min(1).max(300))
    .max(64)
    .optional()
    .describe('Tags to remove from the positive prompt (case- and weight-syntax-insensitive)'),
  negative: z
    .string()
    .max(12000)
    .optional()
    .describe('Replace the negative/undesired-content prompt'),
  sceneAtmosphere: z
    .string()
    .max(4000)
    .optional()
    .describe('Replace the scene atmosphere description'),
  sizeKey: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Canvas size key (e.g. 832x1216, 1216x832, 1024x1024)'),
  steps: z.number().int().min(1).max(50).optional().describe('Sampling step count (1-50)'),
  engine: visualProviderEngineSchema.optional().describe('Image generation engine identifier'),
  charPointsPatch: z
    .array(visualStudioLiveCharPointPatchSchema)
    .max(12)
    .optional()
    .describe(
      'Incremental character slot updates merged by id (label, genderTag, dna, outfit, x, y)',
    ),
  parentAssetId: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe(
      'Optional lineage field: parent draft asset ID when iterating from an existing image',
    ),
  branchId: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('Optional lineage field: evolution branch ID'),
  sourceProposalId: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('Optional lineage field: source visual proposal ID'),
});

export type StudioPromptEditInput = z.infer<typeof studioPromptEditInputSchema>;

export const studioPromptEditTool = remoteToolProxy<StudioPromptEditInput>({
  id: STUDIO_PROMPT_EDIT_TOOL_ID,
  description:
    'Collaboratively read and edit live Visual Studio prompt drafts with zero billing and no automatic image generation. ' +
    'Use action="read" (available in all modes) to inspect open tabs, active prompts, locked book style pack summary, and recent draft asset metadata; ' +
    'use action="patch", "create_tab", or "switch_tab" (requires execution authorization) to update prompts, tags, character slots, parameters, or lineage (parentAssetId, branchId, sourceProposalId) in real time. Respects read-only demo sandboxes and content rating guardrails.',
  parameters: studioPromptEditInputSchema,
});
