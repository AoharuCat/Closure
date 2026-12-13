import { z } from 'zod';
import { sourceRefSchema } from '../source-lifecycle';
import { idSchema, withinEnvelope } from './value';
import { changeRequestEnvelope, documentCollectionLimits, wholeWorkCapacity } from './limits';
import { sceneNarrativeTimeSchema } from './scene-plan';
import {
  authorCalendarMigrationSchema,
  authorCalendarRollbackSchema,
} from './scene-plan-operations';

/** Exact bytes as well as version are required; calendar revisions are unrelated to this clock. */
export const scenePlanSourceBasisSchema = sourceRefSchema.refine(
  (ref) =>
    ref.work.namespace === 'project' &&
    ref.domain === 'project-document' &&
    ref.sourceId === 'project.yaml' &&
    ref.clock === 'project-document-version' &&
    ref.revision !== undefined &&
    /^[a-f0-9]{64}$/.test(ref.contentHash ?? ''),
  'Expected content-proven project document SourceRef',
);
export const scenePlanOperationSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('replace'),
      next: sceneNarrativeTimeSchema,
      bindings: z
        .array(z.object({ sceneId: idSchema, planId: idSchema.nullable() }).strict())
        .max(wholeWorkCapacity.bindings),
    })
    .strict(),
  z
    .object({ kind: z.literal('migrate-calendar'), migration: authorCalendarMigrationSchema })
    .strict(),
  z
    .object({ kind: z.literal('rollback-calendar'), receipt: authorCalendarRollbackSchema })
    .strict(),
]);
export const scenePlanChangeRequestSchema = z.preprocess((input, ctx) => {
  // The wrapper must dominate the payload its own schemas already admit: a rollback-calendar
  // request embeds a whole receipt; replace/migrate-calendar wrap a document-scale payload.
  const kind = (input as { operation?: { kind?: unknown } } | null | undefined)?.operation?.kind;
  const budget =
    kind === 'rollback-calendar' ? changeRequestEnvelope.rollback : changeRequestEnvelope.replace;
  if (!withinEnvelope(input, budget.maxNodes, budget.maxCharacters, documentCollectionLimits)) {
    ctx.addIssue({ code: 'custom', message: 'Scene plan operation exceeds input envelope' });
    return z.NEVER;
  }
  return input;
}, z
  .object({ expectedSource: scenePlanSourceBasisSchema, operation: scenePlanOperationSchema })
  .strict());
export type ScenePlanChangeRequest = z.infer<typeof scenePlanChangeRequestSchema>;
