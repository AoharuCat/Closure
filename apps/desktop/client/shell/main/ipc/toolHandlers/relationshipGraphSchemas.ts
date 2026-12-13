import { z } from 'zod';
import { assetCardTypeSchema, relationshipEdgeSchema } from '@closure/shared-contracts';

const graphNodePatchSchema = z
  .object({
    label: z.string().min(1).optional(),
    type: assetCardTypeSchema.optional(),
    locked: z.boolean().optional(),
  })
  .strict();

const graphEdgePatchSchema = z
  .object({
    relationType: relationshipEdgeSchema.shape.relationType.optional(),
    label: z.string().nullable().optional(),
    strength: relationshipEdgeSchema.shape.strength.nullable().optional(),
    polarity: relationshipEdgeSchema.shape.polarity.nullable().optional(),
    visibility: relationshipEdgeSchema.shape.visibility.nullable().optional(),
    sourceRefs: z.array(z.string()).optional(),
    originalRelationType: z.string().nullable().optional(),
    direction: relationshipEdgeSchema.shape.direction.nullable().optional(),
    assertionKind: relationshipEdgeSchema.shape.assertionKind.nullable().optional(),
    perspectiveCardId: z.string().min(1).nullable().optional(),
  })
  .strict();

const graphAddEdgePayloadSchema = z
  .object({
    id: z.string().min(1).optional(),
    from: z.string().min(1).optional(),
    to: z.string().min(1).optional(),
    fromCardId: z.string().min(1).optional(),
    toCardId: z.string().min(1).optional(),
    relationType: relationshipEdgeSchema.shape.relationType,
    label: z.string().optional(),
    strength: relationshipEdgeSchema.shape.strength.optional(),
    polarity: relationshipEdgeSchema.shape.polarity.optional(),
    visibility: relationshipEdgeSchema.shape.visibility.optional(),
    sourceRefs: z.array(z.string()).optional(),
    originalRelationType: z.string().optional(),
    direction: relationshipEdgeSchema.shape.direction.optional(),
    assertionKind: relationshipEdgeSchema.shape.assertionKind.optional(),
    perspectiveCardId: z.string().min(1).optional(),
  })
  .strict()
  .refine((v) => Boolean((v.from || v.fromCardId) && (v.to || v.toCardId)), {
    message: 'add_edge requires from/fromCardId and to/toCardId',
  });

const graphAddNodePayloadSchema = z
  .object({
    id: z.string().min(1).optional(),
    assetCardId: z.string().min(1),
    label: z.string().min(1).optional(),
    type: assetCardTypeSchema.optional(),
    locked: z.boolean().optional(),
  })
  .strict();

const graphActionSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add_node'), node: graphAddNodePayloadSchema }).strict(),
  z
    .object({
      op: z.literal('update_node'),
      nodeId: z.string().min(1),
      patch: graphNodePatchSchema,
    })
    .strict(),
  z.object({ op: z.literal('remove_node'), nodeId: z.string().min(1) }).strict(),
  z.object({ op: z.literal('add_edge'), edge: graphAddEdgePayloadSchema }).strict(),
  z
    .object({
      op: z.literal('update_edge'),
      edgeId: z.string().min(1),
      patch: graphEdgePatchSchema,
    })
    .strict(),
  z.object({ op: z.literal('remove_edge'), edgeId: z.string().min(1) }).strict(),
]);

export const relationshipGraphUpdateInputSchema = z
  .object({
    actions: z.array(graphActionSchema).min(1).max(64),
    reason: z.string().min(1).max(400).optional(),
  })
  .strict();
