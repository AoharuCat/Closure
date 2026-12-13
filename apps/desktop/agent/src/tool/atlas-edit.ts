import { z } from 'zod';
import { atlasStoryChangeDescriptorSchema } from '@closure/shared-contracts';
import { collectionNames, isId } from '@closure/shared-contracts/atlas';
import { remoteToolProxy } from './remote';

const id = z.string().refine(isId, 'Use an existing map identity.');
const collection = z.enum(collectionNames);

const preconditionSchema = z
  .object({
    collection,
    id,
    version: z.number().int().nonnegative().nullable(),
  })
  .strict();

const deltaSchema = z.discriminatedUnion('op', [
  z
    .object({ op: z.literal('put'), collection, id, value: z.record(z.string(), z.unknown()) })
    .strict(),
  z.object({ op: z.literal('remove'), collection, id }).strict(),
]);

const authorityRefSchema = z
  .object({
    authority: z.string().min(1),
    id: z.string().min(1),
    revision: z.string().optional(),
    payload: z.json().optional(),
  })
  .strict();

const storyFieldChangeSchema = z
  .object({
    before: z.json().optional(),
    after: z.json().optional(),
  })
  .strict()
  .refine((c) => c.before !== undefined || c.after !== undefined, {
    message: 'Story field change requires before or after value.',
  });

const storyPatchSchema = z
  .object({
    collection: z.enum(['objects', 'connections']),
    id,
    version: z.number().int().nonnegative(),
    fields: z.record(id, storyFieldChangeSchema),
    properties: z.record(id, storyFieldChangeSchema).optional(),
  })
  .strict();

const designRevisionEditParamsSchema = z
  .object({
    intent: z.literal('design_revision'),
    baseRevision: z
      .number()
      .int()
      .nonnegative()
      .describe('Latest map revision just read; re-read if changed.'),
    preconditions: z
      .array(preconditionSchema)
      .max(16_384)
      .describe('Current version of each target record, or null for newly created records.'),
    deltas: z
      .array(deltaSchema)
      .max(16_384)
      .describe(
        'Create, replace, or remove map records; preserve unchanged fields when replacing.',
      ),
  })
  .strict();

const storyChangeEditParamsSchema = z
  .object({
    intent: z.literal('story_change'),
    baseRevision: z
      .number()
      .int()
      .nonnegative()
      .describe('Latest map revision just read; re-read if changed.'),
    preconditions: z
      .array(preconditionSchema)
      .max(16_384)
      .optional()
      .describe(
        'Optional optimistic version preconditions (may be omitted for pure storyPatches/descriptors updates).',
      ),
    deltas: z
      .array(deltaSchema)
      .max(16_384)
      .optional()
      .describe(
        'Optional extra record deltas (usually omitted in favor of non-destructive storyPatches or descriptors).',
      ),
    storyPatches: z
      .array(storyPatchSchema)
      .min(1)
      .max(128)
      .optional()
      .describe(
        'Non-destructive story field overlays on existing objects or connections (provide storyPatches or descriptors).',
      ),
    descriptors: z
      .array(atlasStoryChangeDescriptorSchema)
      .min(1)
      .max(32)
      .optional()
      .describe(
        'High-level spatial story change descriptors: update_object_state, update_connection_condition, or destroy_or_seal.',
      ),
    eventRef: authorityRefSchema.describe(
      'Authoritative reference to the story event causing this spatial change.',
    ),
    qualificationRef: authorityRefSchema.describe(
      'Time and perspective qualification reference for this change.',
    ),
    sourceScope: z
      .array(authorityRefSchema)
      .max(1_000)
      .optional()
      .describe('Optional list of source scope references.'),
  })
  .strict();

/** Authority, actor and operation identity are supplied by the native host. */
export const atlasEditParamsSchema = z
  .discriminatedUnion('intent', [designRevisionEditParamsSchema, storyChangeEditParamsSchema])
  .refine(
    (v) =>
      v.intent !== 'story_change' ||
      (Array.isArray(v.storyPatches) && v.storyPatches.length > 0) ||
      (Array.isArray(v.descriptors) && v.descriptors.length > 0),
    { message: 'story_change requires non-empty storyPatches or descriptors.' },
  );

export const atlasEditTool = remoteToolProxy({
  id: 'atlas_edit',
  parameters: atlasEditParamsSchema,
  description:
    'Modify the project spatial map within the author-approved scope. Supports design revisions (intent="design_revision" with preconditions and deltas) and non-destructive story-driven spatial changes (intent="story_change" using descriptors or storyPatches with eventRef and qualificationRef to record state updates, passage changes, destruction, or sealing without overwriting base maps). Read the current map and revision first, always preserve locked author content, and re-read after applying. Use atlas_operation(kind="bootstrap_workspace") to initialize an empty workspace, atlas_operation to adopt generated candidates, and atlas_sync_* for prose-verified sync.',
});
