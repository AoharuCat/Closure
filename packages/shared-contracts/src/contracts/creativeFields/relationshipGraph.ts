import { z } from 'zod';
import { assetCardTypeSchema } from './assetCardDomainFields';
import { legacyFieldSchema } from './assetCardUnionSchema';

export const relationTypeSchema = z.enum([
  'family',
  'alliance',
  'romance',
  'rivalry',
  'mentor',
  'secret',
  'debt',
  'organization',
  'custom',
]);

export const relationshipNodeSchema = z.object({
  id: z.string().min(1),
  assetCardId: z.string().min(1),
  label: z.string(),
  type: assetCardTypeSchema,
  locked: z.boolean().default(false),
  legacyFields: z.array(legacyFieldSchema).optional(),
});

export const EMOTIONAL_OPENNESS_VALUES = ['open', 'guarded', 'ajar', 'closed'] as const;
export const emotionalOpennessSchema = z.enum(EMOTIONAL_OPENNESS_VALUES);
export type EmotionalOpenness = z.infer<typeof emotionalOpennessSchema>;

export const relationshipEdgeSchema = z.object({
  id: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  relationType: relationTypeSchema,
  label: z.string().optional(),
  strength: z.number().min(0).max(10).optional(),
  polarity: z.enum(['positive', 'negative', 'neutral', 'ambivalent']).optional(),
  visibility: z.enum(['public', 'secret', 'one_sided']).optional(),
  emotionalOpenness: emotionalOpennessSchema.optional(),
  actuality: z.enum(['established', 'planned', 'unknown']).optional(),
  direction: z.enum(['directed', 'symmetric', 'unknown']).optional(),
  assertionKind: z.enum(['objective', 'subjective', 'unknown']).optional(),
  perspectiveCardId: z.string().min(1).optional(),
  originalRelationType: z.string().optional(),
  // Provenance is author data, not a qualified SourceRef.
  origins: z.array(z.object({ path: z.string(), value: z.unknown() })).optional(),
  legacyFields: z.array(legacyFieldSchema).optional(),
  sourceRefs: z.array(z.string()).default([]),
  locked: z.boolean().default(false),
});

export const relationshipGraphSchema = z.object({
  nodes: z.array(relationshipNodeSchema).default([]),
  edges: z.array(relationshipEdgeSchema).default([]),
  layout: z.record(z.string(), z.unknown()).optional(),
  legacyFields: z.array(legacyFieldSchema).optional(),
  unresolvedRelations: z
    .array(z.object({ path: z.string(), value: z.unknown(), reason: z.string() }))
    .optional(),
  version: z.number().int().nonnegative().default(0),
  updatedBy: z.enum(['user', 'agent', 'sync']).default('agent'),
});

// Story 6.4 D2：relation 物化（relationIndexer）需 graph type（nodes + edges 结构）。
export type RelationshipGraph = z.infer<typeof relationshipGraphSchema>;
