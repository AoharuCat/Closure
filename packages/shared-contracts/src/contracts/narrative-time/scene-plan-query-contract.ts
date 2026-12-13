import { z } from 'zod';
import { calendarDateSchema } from './calendar-definition';
import { constraintProblemSchema, MAX_SOLVER_VARIABLES, MAX_SOLVER_WORK } from './constraints';
import { domainMappingSchema } from './mapping';
import { authorAnchorRefSchema, narrativeWorkDomainSchema } from './scene-plan';
import { scenePlanSourceBasisSchema } from './scene-plan-contract';
import { calendarRefSchema, idSchema, integerSchema, withinEnvelope } from './value';

/** A mapping supplied for this query is an explicit author hypothesis, never a saved rule. */
export const authorQueryMappingSchema = domainMappingSchema
  .omit({ from: true, to: true })
  .extend({
    from: narrativeWorkDomainSchema,
    to: narrativeWorkDomainSchema,
  })
  .strict();
export type AuthorQueryMapping = z.infer<typeof authorQueryMappingSchema>;
const queryMappingsSchema = z.array(authorQueryMappingSchema).max(256);

export const scenePlanTimeTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('scene'), sceneId: idSchema }).strict(),
  z.object({ kind: z.literal('plan'), planId: idSchema }).strict(),
]);
const endpointSelectionSchema = z.enum(['at', 'start', 'end']);
export const scenePlanTimeEndpointSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('anchor'), anchor: authorAnchorRefSchema }).strict(),
  z
    .object({
      kind: z.literal('scene'),
      sceneId: idSchema,
      endpoint: endpointSelectionSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('plan'),
      planId: idSchema,
      endpoint: endpointSelectionSchema.optional(),
    })
    .strict(),
]);
export type ScenePlanTimeTarget = z.infer<typeof scenePlanTimeTargetSchema>;
export type ScenePlanTimeEndpoint = z.infer<typeof scenePlanTimeEndpointSchema>;

export const scenePlanTimeQuestionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('resolve'),
      target: scenePlanTimeTargetSchema,
      projection: z.enum(['full', 'compact']).optional(),
    })
    .strict(),
  // to - from, in the explicitly versioned anchors' ticks; never scene.storyTime.
  z
    .object({
      kind: z.literal('difference'),
      from: authorAnchorRefSchema,
      to: authorAnchorRefSchema,
      mappings: queryMappingsSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('endpoint-difference'),
      from: scenePlanTimeEndpointSchema,
      to: scenePlanTimeEndpointSchema,
      mappings: queryMappingsSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('solve'),
      variables: z
        .array(
          z
            .object({
              variableId: idSchema,
              anchor: authorAnchorRefSchema,
            })
            .strict(),
        )
        .min(1)
        .max(MAX_SOLVER_VARIABLES),
      constraints: constraintProblemSchema.shape.constraints,
      maxWork: z.number().int().min(0).max(MAX_SOLVER_WORK).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('calendar-date'),
      calendar: calendarRefSchema,
      date: calendarDateSchema,
    })
    .strict(),
  z
    .object({ kind: z.literal('calendar-tick'), calendar: calendarRefSchema, tick: integerSchema })
    .strict(),
  z
    .object({
      kind: z.literal('convert'),
      anchor: authorAnchorRefSchema,
      target: calendarRefSchema,
      mappings: queryMappingsSchema,
    })
    .strict(),
  z.object({ kind: z.literal('actual-world'), subjectId: idSchema }).strict(),
  z.object({ kind: z.literal('character-knowledge'), characterSubjectId: idSchema }).strict(),
]);

/** JSON-schema representable tool surface; the shell also preflights the existing engine
 * envelope before parsing. workId is a consistency check, never an authority grant. */
export const scenePlanTimeQuerySchema = z
  .object({
    workId: idSchema,
    expectedSource: scenePlanSourceBasisSchema.optional(),
    query: scenePlanTimeQuestionSchema,
  })
  .strict();
export type ScenePlanTimeQuery = z.infer<typeof scenePlanTimeQuerySchema>;
export type ScenePlanTimeQuestion = z.infer<typeof scenePlanTimeQuestionSchema>;

/** The unchanged solver/mapping aggregate budget also bounds this request wrapper. */
export function parseScenePlanTimeQuery(input: unknown) {
  if (!withinEnvelope(input, 12000))
    return {
      ok: false as const,
      code: 'range' as const,
      message: 'Time query exceeds the existing engine input envelope',
    };
  const parsed = scenePlanTimeQuerySchema.safeParse(input);
  return parsed.success
    ? { ok: true as const, value: parsed.data }
    : {
        ok: false as const,
        code: 'invalid-input' as const,
        message: 'Malformed author time query',
      };
}
