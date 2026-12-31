import { sceneGraphStructureSchema } from './scene-graph-structure';
import { receiptEnvelope, documentCollectionLimits } from './narrative-time/limits';
import { withinEnvelope } from './narrative-time/value';
import { z } from 'zod';
import { sceneGraphSchema } from './creativeFields/sceneGraph';
import { episodeOutlinesSchema } from './creativeFields/outlineV2SchemaAndHelpers';
import { promiseRegistrySchema } from './creativeFields/promiseRegistry';
import {
  scenePlanChangeRequestSchema,
  scenePlanSourceBasisSchema,
} from './narrative-time/scene-plan-contract';
import { authorCalendarRollbackSchema } from './narrative-time/scene-plan-operations';

// Author renderer ports only. These inputs never confer native tool authority.
export const readScenePlanDocumentInputSchema = z
  .object({ projectDir: z.string().min(1).max(4096) })
  .strict();
export const scenePlanChangeInputSchema = readScenePlanDocumentInputSchema
  .extend({ change: scenePlanChangeRequestSchema })
  .strict();
export const scenePlanUiFailureSchema = z
  .object({
    ok: z.literal(false),
    status: z.enum(['failed', 'conflict', 'cancelled']),
    code: z.string().min(1),
    message: z.string(),
    effect: z.enum(['none', 'unknown']),
  })
  .strict();
export const readScenePlanDocumentResultSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      status: z.literal('read'),
      source: scenePlanSourceBasisSchema,
      graph: sceneGraphSchema.optional(),
      episodeOutlines: episodeOutlinesSchema.optional(),
      promiseRegistry: promiseRegistrySchema.optional(),
    })
    .strict(),
  scenePlanUiFailureSchema,
]);
export const scenePlanChangeResultSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      status: z.enum(['preview', 'unchanged', 'committed']),
      source: scenePlanSourceBasisSchema,
      graph: sceneGraphSchema,
      episodeOutlines: episodeOutlinesSchema.optional(),
      promiseRegistry: promiseRegistrySchema.optional(),
      receipt: authorCalendarRollbackSchema.optional(),
    })
    .strict(),
  scenePlanUiFailureSchema,
]);
export type ReadScenePlanDocumentInput = z.infer<typeof readScenePlanDocumentInputSchema>;
export type ScenePlanChangeInput = z.infer<typeof scenePlanChangeInputSchema>;
export type ScenePlanUiFailure = z.infer<typeof scenePlanUiFailureSchema>;
export type ReadScenePlanDocumentResult = z.infer<typeof readScenePlanDocumentResultSchema>;
export type ScenePlanChangeResult = z.infer<typeof scenePlanChangeResultSchema>;

// Existing field:sync transport. This source basis is comparison data, never a grant.
export const sceneGraphStructureOptionsSchema = z
  .object({ expectedSource: scenePlanSourceBasisSchema })
  .strict();
// Derivation (keep in lockstep with the payload arm in commitSceneGraphStructureInputSchema, which
// re-checks `next` against the bare receiptEnvelope): the payload itself must fit receiptEnvelope;
// this outer budget adds slack for the request wrapper around it — +4096 chars for projectDir
// (its schema cap, reached via path extension), +1024 chars for the expectedSource basis
// serialization, +64 nodes for envelope headroom. Grow any of those caps without growing the
// slack here and legal payloads start being refused at the IPC boundary. The structural schema
// below is spread-constructed ({ ...sceneGraphSchema.shape }) and therefore silently drops any
// graph-level .refine/.superRefine on the base — its own .superRefine duplicates the structural
// invariants instead; if sceneGraphSchema ever gains graph-level refinements, mirror them here.
const structureBudget = {
  maxNodes: receiptEnvelope.maxNodes + 64,
  maxCharacters: receiptEnvelope.maxCharacters + 1024 + 4096,
} as const;
const structuralCollections = Object.freeze({
  ...documentCollectionLimits,
  nodes: receiptEnvelope.maxNodes,
  edges: receiptEnvelope.maxNodes,
  lines: receiptEnvelope.maxNodes,
  art_overrides: receiptEnvelope.maxNodes,
});
export function withinSceneGraphStructureEnvelope(input: unknown): boolean {
  return withinEnvelope(
    input,
    structureBudget.maxNodes,
    structureBudget.maxCharacters,
    structuralCollections,
  );
}
export const commitSceneGraphStructureInputSchema = z.preprocess((input, ctx) => {
  const payload = (input as { next?: unknown } | null)?.next;
  if (
    !withinSceneGraphStructureEnvelope(input) ||
    !withinEnvelope(
      payload,
      receiptEnvelope.maxNodes,
      receiptEnvelope.maxCharacters,
      structuralCollections,
    )
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'range: Structural scene graph exceeds transport envelope',
    });
    return z.NEVER;
  }
  return input;
}, readScenePlanDocumentInputSchema
  .extend({ expectedSource: scenePlanSourceBasisSchema, next: sceneGraphStructureSchema })
  .strict());
export const commitSceneGraphStructureResultSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      status: z.enum(['unchanged', 'committed']),
      source: scenePlanSourceBasisSchema,
      graph: sceneGraphSchema,
      episodeOutlines: episodeOutlinesSchema.optional(),
      promiseRegistry: promiseRegistrySchema.optional(),
    })
    .strict(),
  scenePlanUiFailureSchema,
]);
export type CommitSceneGraphStructureInput = z.infer<typeof commitSceneGraphStructureInputSchema>;
export type CommitSceneGraphStructureResult = z.infer<typeof commitSceneGraphStructureResultSchema>;
