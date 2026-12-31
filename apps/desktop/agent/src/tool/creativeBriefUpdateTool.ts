import {
  authorTasteProfileSchema,
  commitmentRevisionEntrySchema,
  creativePhilosophySchema,
  narrativePerspectiveSchema,
  plotRulerProfileSchema,
  structurePatternSchema,
  structureStrictnessSchema,
} from '@closure/shared-contracts';
import { z } from 'zod';
import { remoteToolProxy } from './remote';

const COMMITMENT_TYPE_DESC =
  'Short natural-language commitment category in the story language (e.g., zh: "基调与节奏", "结局底线", "情感线", "爽点兑现", "时间线与正史"; en: "Pacing & Tone", "Ending"). Never use English snake_case or *_contract internal keys (e.g., tone_pacing_contract).';

export const CREATIVE_BRIEF_UPDATE_TOOL_FIELDS = [
  'genre',
  'genre_tags',
  'theme',
  'tone',
  'audience',
  'length',
  'structure_pattern',
  'narrative_perspective',
  'rawRequirement',
  'taboos',
  'userConstraints',
  'commitments',
  'emotion_arc_template',
  'shuangdian_preferences',
  'power_system_type',
  'core_selling_point',
  'reader_desire_substitute',
  'primary_plot_modes',
  'plot_ruler_profile',
  'structure_strictness',
  'selling_point_keywords',
  'creative_philosophy',
  'author_taste_profile',
  'commitment_revisions',
] as const;

export function createCreativeBriefUpdateTool() {
  return remoteToolProxy({
    id: 'creative_brief_update',
    description:
      'Record or update the project creative brief and positioning: rawRequirement (verbatim author inspiration), genre, genre_tags, theme, tone, audience, length, structure_pattern, narrative_perspective, emotion_arc_template, shuangdian_preferences, power_system_type, core_selling_point, reader_desire_substitute, primary_plot_modes (1-3 core progression modes), selling_point_keywords, structure_strictness (commercial_tight, balanced_organic, or literary_freeform), plot_ruler_profile, creative_philosophy, author_taste_profile, taboos, userConstraints, commitments, and commitment_revisions. Updates only provided fields while preserving others; use genre_contract_update for world_constitution or full contract refactors. Changes are presented for author approval by default and apply directly under authorized execution.',
    parameters: z.object({
      updates: z
        .object({
          genre: z.string().optional().describe('Primary genre'),
          genre_tags: z
            .array(z.string().min(1))
            .optional()
            .describe('Complete list of genre tags (replaces existing tags; pass [] to clear)'),
          theme: z.string().optional().describe('Central theme of the story'),
          tone: z.string().optional().describe('Overall narrative tone'),
          audience: z.string().optional().describe('Target readership'),
          length: z.string().optional().describe('Planned story length'),
          structure_pattern: structurePatternSchema
            .optional()
            .describe(
              'Story structure skeleton: anchor-single, lotus-converging, main-sub-dual, progressive-jigsaw, parallel-weak, triple-interactive, webnovel-prerequisite-ladder, webnovel-dual-interleave, webnovel-mystery-foreshadow-web, webnovel-ensemble-faction-weave, or blank. Omit if undecided.',
            ),
          narrative_perspective: narrativePerspectiveSchema
            .nullish()
            .describe('Primary narrative perspective / POV anchor (or null to clear)'),
          rawRequirement: z
            .string()
            .optional()
            .describe('Verbatim initial author inspiration preserved without rewriting'),
          emotion_arc_template: z
            .string()
            .optional()
            .describe('Genre emotion arc template selection'),
          shuangdian_preferences: z
            .array(z.string().min(1))
            .optional()
            .describe('Preferred payoff / gratification beat types'),
          power_system_type: z
            .string()
            .optional()
            .describe('Power or progression system paradigm (e.g., cultivation, system, sci-fi)'),
          core_selling_point: z
            .string()
            .optional()
            .describe('One-sentence core selling point and hook'),
          reader_desire_substitute: z
            .string()
            .optional()
            .describe('Core emotional wish or fantasy readers experience through the protagonist'),
          primary_plot_modes: z
            .array(z.string().min(1))
            .optional()
            .describe('1-3 primary plot progression modes'),
          selling_point_keywords: z
            .array(z.string().min(1))
            .optional()
            .describe('Optional reminder keywords for core selling points'),
          structure_strictness: structureStrictnessSchema
            .optional()
            .describe(
              'Structural pacing strictness: commercial_tight, balanced_organic (default), or literary_freeform',
            ),
          plot_ruler_profile: plotRulerProfileSchema
            .optional()
            .describe(
              'Optional flexible pacing distribution profile (min/p25/p75/max and variance_note)',
            ),
          creative_philosophy: creativePhilosophySchema
            .optional()
            .describe(
              'Book-level creative philosophy archetypes, opening mode, and emotional redline',
            ),
          author_taste_profile: authorTasteProfileSchema
            .optional()
            .describe(
              'Author taste profile (writingOrientation, originDrive, bridgePreference, dualClimaxDefaultStrategy, obsessions, structuredTaboos)',
            ),
          taboos: z
            .array(z.string())
            .optional()
            .describe('Content explicitly forbidden in this story'),
          userConstraints: z.array(z.string()).optional().describe('Special author constraints'),
          commitments: z
            .array(
              z.object({
                type: z.string().min(1).describe(COMMITMENT_TYPE_DESC),
                content: z.string().min(1).describe('One-sentence promise to readers'),
              }),
            )
            .optional()
            .describe('Full replacement list of core reader commitments'),
          commitment_revisions: z
            .array(commitmentRevisionEntrySchema)
            .optional()
            .describe('Revision entries that supersede or refine earlier reader commitments'),
        })
        .describe('Fields to update; omitted fields remain unchanged'),
      autoApply: z
        .boolean()
        .optional()
        .describe(
          'Controlled by active execution authorization; cannot grant permission on its own.',
        ),
    }),
  });
}
