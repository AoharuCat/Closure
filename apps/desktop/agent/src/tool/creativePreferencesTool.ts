import {
  arcTimingAxisSchema,
  characterDepthAxisSchema,
  outlineDepthAxisSchema,
  postWriteDepthAxisSchema,
  worldDepthAxisSchema,
} from '@closure/shared-contracts';
import { z } from 'zod';
import { remoteToolProxy } from './remote';

export function createCreativePreferencesUpdateTool() {
  return remoteToolProxy({
    id: 'creative_preferences_update',
    description:
      'Record or update how detailed the author wants planning and post-write sync across five independent axes: outline_depth (skeleton, volume, or chapter), arc_timing (upfront or as_you_go), world_depth (shell or upfront), character_depth (framework or full), and post_write_depth (full to lock full 5-axis post-write sync, or adaptive to default to full 5-axis while allowing budgeted compact sync on light slice-of-life transition chapters), plus an optional verbatim note. Record only axes the author explicitly answered; changes are presented for author approval by default and apply directly under authorized execution.',
    parameters: z.object({
      updates: z
        .object({
          outline_depth: outlineDepthAxisSchema
            .optional()
            .describe('Outline detail level: skeleton, volume, or chapter'),
          arc_timing: arcTimingAxisSchema
            .optional()
            .describe('When to design character arcs: upfront or as_you_go'),
          world_depth: worldDepthAxisSchema
            .optional()
            .describe('Worldbuilding depth: shell or upfront'),
          character_depth: characterDepthAxisSchema
            .optional()
            .describe('Character card detail: framework or full'),
          post_write_depth: postWriteDepthAxisSchema
            .optional()
            .describe(
              'Post-write sync depth: full (lock full 5-axis) or adaptive (default full 5-axis, allow compact_budgeted on light transition chapters)',
            ),
          note: z
            .string()
            .max(4000)
            .optional()
            .describe('Verbatim author note on workflow preferences'),
        })
        .describe('Preference axes explicitly answered by the author; omit unanswered axes'),
      autoApply: z
        .boolean()
        .optional()
        .describe(
          'Controlled by active execution authorization; cannot grant permission on its own.',
        ),
    }),
  });
}
