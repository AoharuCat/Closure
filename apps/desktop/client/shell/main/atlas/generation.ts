import type { AtlasAgentGenerationInput } from './agentOperationProof';
import { z } from 'zod';
import {
  cloneJson,
  collectionNames,
  generateGeography,
  terrainRebuildRequest,
  isAuthorityRefs,
  isId,
  isRecord,
  jsonDiagnostics,
  ownValue,
  stableStringify,
  type AtlasCommand,
  type CommandIdentity,
  type AtlasWorkspace,
  type AuthorityRef,
  type Diagnostic,
  type GenerationRequest,
  type GeographyCandidate,
} from '@closure/shared-contracts/atlas';

export type AtlasNativeGenerationInput =
  | { kind: 'generate'; operationId: string; request: GenerationRequest }
  | { kind: 'rebuild'; operationId: string; terrainObjectId: string };
export type AtlasNativeGenerationDelivery =
  | {
      status: 'settled';
      candidateId: string;
      candidate: GeographyCandidate;
      native: { conversationId: string; occurrenceKey: string };
    }
  | { status: 'unknown'; operationId: string; reason: string };

const key = z.string().refine(isId),
  point = z.object({ x: z.number(), y: z.number() }).strict();
const bounds = z
  .object({ minX: z.number(), minY: z.number(), maxX: z.number(), maxY: z.number() })
  .strict();
const strength = z.enum(['hard', 'preference']);
// Parse the process boundary here; geometric/space/constraint semantics remain
// exclusively in the actual shared engine, including its non-ready outcomes.
export const atlasGenerationRequestSchema: z.ZodType<GenerationRequest> = z
  .object({
    generatorVersion: z.string().min(1).max(256),
    seed: z.string().max(256),
    baseRevision: z.number().int().nonnegative(),
    mapId: key,
    layerId: key,
    domainId: key,
    frameId: key,
    idPrefix: z.string().max(256),
    width: z.number(),
    height: z.number(),
    cellSize: z.number(),
    origin: point,
    waterLevel: z.number().optional(),
    settlementCount: z.number().optional(),
    riverCount: z.number().optional(),
    regionCount: z.number().optional(),
    template: z.enum(['fantasy', 'modern', 'game']).optional(),
    constraints: z
      .array(
        z.discriminatedUnion('kind', [
          z
            .object({
              kind: z.literal('height'),
              cellX: z.number(),
              cellY: z.number(),
              min: z.number(),
              max: z.number(),
              strength,
            })
            .strict(),
          z
            .object({
              kind: z.literal('settlement'),
              objectId: key,
              at: point,
              title: z.string(),
              strength,
            })
            .strict(),
          z.object({ kind: z.literal('forbidden'), bounds, strength }).strict(),
          z
            .object({ kind: z.literal('road'), fromObjectId: key, toObjectId: key, strength })
            .strict(),
          z.object({ kind: z.literal('unknown'), description: z.string(), strength }).strict(),
        ]),
      )
      .max(128)
      .optional(),
    sourceRefs: z.custom<AuthorityRef[]>(isAuthorityRefs).optional(),
    inputTerrain: z
      .object({
        type: z.literal('terrain'),
        width: z.number(),
        height: z.number(),
        origin: point,
        cellSize: z.number(),
        values: z.array(z.number()).max(96 * 96),
        waterLevel: z.number().optional(),
      })
      .strict()
      .optional(),
    regeneration: z.object({ bounds }).strict().optional(),
    rebuild: z
      .object({ terrainObjectId: key, terrainVersion: z.number().int().nonnegative() })
      .strict()
      .optional(),
  })
  .strict();
export const atlasGenerationInputSchema: z.ZodType<AtlasNativeGenerationInput> = z
  .discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('generate'),
        operationId: key,
        request: atlasGenerationRequestSchema,
      })
      .strict(),
    z.object({ kind: z.literal('rebuild'), operationId: key, terrainObjectId: key }).strict(),
  ])
  .refine(
    (value) => jsonDiagnostics(value).length === 0 && stableStringify(value).length <= 1024 * 1024,
  );

// A native result is linked to a genuine confirmed occurrence and its digest by
// nativeActions. This parser prevents malformed persisted JSON from becoming a
// result. It does not confer adoption authority or reconstruct a candidate.
const delta = z.custom<GeographyCandidate['deltas'][number]>(
  (value) =>
    isRecord(value) &&
    (value.op === 'put' || value.op === 'remove') &&
    collectionNames.some((name) => name === value.collection) &&
    isId(value.id) &&
    (value.op === 'remove' || isRecord(value.value)),
);
export const atlasGenerationCandidateSchema: z.ZodType<GeographyCandidate> = z
  .object({
    status: z.enum(['ready', 'conflict', 'unknown', 'cancelled', 'unsupported']),
    generatorVersion: z.string(),
    seed: z.string(),
    baseRevision: z.number().int().nonnegative(),
    deltas: z.array(delta).max(16_384),
    adoptionDeltas: z.array(delta).max(16_384),
    preconditions: z
      .array(
        z
          .object({
            collection: z.enum(collectionNames),
            id: key,
            version: z.number().int().nonnegative().nullable(),
          })
          .strict(),
      )
      .max(16_384),
    diagnostics: z.array(
      z
        .object({
          code: z.string().min(1),
          message: z.string(),
          path: z.string().optional(),
          ids: z.array(key).optional(),
        })
        .strict(),
    ),
    stages: z.array(
      z.enum([
        'validate',
        'terrain',
        'water',
        'rivers',
        'settlements',
        'roads',
        'regions',
        'candidate',
      ]),
    ),
    coverage: z
      .object({
        terrain: z.boolean(),
        water: z.boolean(),
        rivers: z.boolean(),
        settlements: z.boolean(),
        roads: z.boolean(),
        regions: z.boolean(),
        physicalScale: z.enum(['known', 'unknown']),
      })
      .strict(),
  })
  .strict()
  .refine((value) => jsonDiagnostics(value).length === 0);

export function resolveAtlasAgentGeneration(
  workspace: AtlasWorkspace,
  input: AtlasAgentGenerationInput,
): GenerationRequest {
  if (input.kind === 'generate')
    return cloneJson(atlasGenerationRequestSchema.parse(input.request));
  if (workspace.revision !== input.baseRevision)
    throw new Error('atlas-agent-rebuild-base-changed');
  const terrain = ownValue(workspace.objects, input.terrainObjectId);
  if (terrain?.version !== input.terrainVersion)
    throw new Error('atlas-agent-rebuild-terrain-changed');
  const request = cloneJson(
    atlasGenerationRequestSchema.parse(terrainRebuildRequest(workspace, input.terrainObjectId)),
  );
  if (
    request.baseRevision !== input.baseRevision ||
    request.rebuild?.terrainVersion !== input.terrainVersion
  )
    throw new Error('atlas-agent-rebuild-guard-mismatch');
  return request;
}
export function resolveAtlasGeneration(
  workspace: AtlasWorkspace,
  input: AtlasNativeGenerationInput,
): GenerationRequest {
  return cloneJson(
    atlasGenerationRequestSchema.parse(
      input.kind === 'generate'
        ? input.request
        : cloneJson(terrainRebuildRequest(workspace, input.terrainObjectId)),
    ),
  );
}
export function computeAtlasGeneration(
  workspace: AtlasWorkspace,
  request: GenerationRequest,
  signal: AbortSignal,
): GeographyCandidate {
  return generateGeography(workspace, request, { cancelled: () => signal.aborted });
}
export function atlasAgentGenerationAdoptionCommand(
  identity: CommandIdentity,
  candidateId: string,
  candidate: GeographyCandidate,
): AtlasCommand {
  return {
    ...identity,
    intent: 'design_revision',
    generationAdoption: {
      candidateId,
      generatorVersion: candidate.generatorVersion,
      seed: candidate.seed,
    },
    preconditions: cloneJson(candidate.preconditions),
    deltas: cloneJson(candidate.adoptionDeltas),
  };
}
export function atlasGenerationAdoptionCommand(
  projectId: string,
  actorId: string,
  operationId: string,
  candidateId: string,
  candidate: GeographyCandidate,
): AtlasCommand {
  return {
    projectId,
    operationId,
    baseRevision: candidate.baseRevision,
    actor: { id: actorId, kind: 'author' },
    intent: 'design_revision',
    generationAdoption: {
      candidateId,
      generatorVersion: candidate.generatorVersion,
      seed: candidate.seed,
    },
    preconditions: cloneJson(candidate.preconditions),
    deltas: cloneJson(candidate.adoptionDeltas),
  };
}

/** Ordinary edits can author existing generated records. They cannot introduce
 * generator provenance or adopt its output by dropping generationAdoption. */
export function manualGenerationDiagnostics(
  workspace: AtlasWorkspace,
  command: AtlasCommand,
): Diagnostic[] {
  if (command.undoOf || command.redoOf) return []; // the shared core checks the exact selective history inverse
  for (const d of command.deltas) {
    if (d.op !== 'put' || (d.collection !== 'objects' && d.collection !== 'connections')) continue;
    const incoming = d.value;
    const previous =
      d.collection === 'objects'
        ? ownValue(workspace.objects, d.id)
        : ownValue(workspace.connections, d.id);
    if (incoming.sourceRefs !== undefined && !isAuthorityRefs(incoming.sourceRefs))
      return [
        {
          code: 'invalid-source-refs',
          message: 'Source references must be a bounded array of valid authority references.',
          ids: [d.id],
        },
      ];
    const generatorSources =
      incoming.sourceRefs?.filter((ref) => ref.authority === 'atlas-generator') ?? [];
    const properties = 'properties' in incoming ? incoming.properties : undefined;
    if (
      !generatorSources.length &&
      properties?.generatorFamily === undefined &&
      properties?.generatorVersion === undefined
    )
      continue;
    const previousSources = previous?.sourceRefs.filter(
      (ref) => ref.authority === 'atlas-generator',
    );
    const previousProperties =
      previous && 'properties' in previous ? previous.properties : undefined;
    if (
      !previous ||
      stableStringify(generatorSources) !== stableStringify(previousSources) ||
      properties?.generatorFamily !== previousProperties?.generatorFamily ||
      properties?.generatorVersion !== previousProperties?.generatorVersion
    )
      return [
        {
          code: 'generation-adoption-authority',
          message: 'New generator provenance requires its actual completed native candidate.',
        },
      ];
  }
  return [];
}
