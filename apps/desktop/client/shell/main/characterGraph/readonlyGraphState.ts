import { z } from 'zod';
import {
  readContextSelectionSchema,
  readOrdinalDomainRefSchema,
  relationshipGraphSchema,
  sourceLifecycleRefSchema,
  type RelationshipGraph,
} from '@closure/shared-contracts';
import { integerSchema } from '@closure/shared-contracts/server';
import { getDb } from '@closure/storage-engine/db';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';
import { assertSafePath } from '@closure/shell-core/core/pathGuard';
import {
  readNativeProjectDocumentCached,
  type CachedNativeProjectDocResult,
} from '@closure/storage-engine/fs/nativeProjectDocumentCache';

/** Narrow schema for `openCharacterGraphContext` (avoids full 140万字 `projectDocumentSchema.parse`). */
export const narrowGraphContextDocSchema = z
  .object({
    meta: z.object({ id: z.string().min(1) }).passthrough(),
    field_metadata: z
      .object({
        relationship_graph: z
          .object({ version: z.number().int().nonnegative().optional() })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

/** Narrow schema for `openDualTrackGraphContext` (validates `meta`; graph/cards/episodes are parsed individually). */
export const narrowDualTrackDocSchema = z
  .object({
    meta: z
      .object({
        id: z.string().optional(),
        project_id: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough();

type WorkIdentityLookup = (projectPath: string) =>
  | {
      readonly ok: true;
      readonly identity: { readonly registryId: string; readonly workId: string };
    }
  | { readonly ok: false };

export interface CharacterGraphIdentityState {
  readonly projectId: string;
  readonly projectPath: string;
  readonly raw: CachedNativeProjectDocResult;
}

export interface CharacterGraphLayoutReadState extends CharacterGraphIdentityState {
  readonly graph: RelationshipGraph;
}

/** Narrow readonly identity verification without parsing unrelated project fields. */
export function readCharacterGraphIdentityState(
  projectId: string,
  resolveWorkIdentity: WorkIdentityLookup,
): CharacterGraphIdentityState {
  const registered = getProjectById(projectId);
  if (!registered?.path || registered.deletedAt || registered.identityBackfillPending) {
    throw new Error('character-graph:registered-project-unavailable');
  }
  const projectPath = registered.path;
  assertSafePath(projectPath);
  const identity = resolveWorkIdentity(projectPath);
  if (!identity.ok || identity.identity.registryId !== projectId) {
    throw new Error('character-graph:registered-work-unavailable');
  }
  const raw = readNativeProjectDocumentCached(projectPath);
  const meta = z
    .object({ id: z.string().min(1) })
    .passthrough()
    .parse(raw.doc.meta);
  if (meta.id !== identity.identity.workId) {
    throw new Error('character-graph:registered-work-changed');
  }
  return { projectId, projectPath, raw };
}

/** Narrow readonly layout state for `readLayout`: validates `meta.id` + `relationship_graph` only. */
export function readCharacterGraphLayoutState(
  projectId: string,
  resolveWorkIdentity: WorkIdentityLookup,
): CharacterGraphLayoutReadState {
  const base = readCharacterGraphIdentityState(projectId, resolveWorkIdentity);
  const graph =
    base.raw.doc.relationship_graph === undefined
      ? relationshipGraphSchema.parse({})
      : relationshipGraphSchema.parse(base.raw.doc.relationship_graph);
  if (new Set(graph.edges.map((edge) => edge.id)).size !== graph.edges.length) {
    throw new Error('character-graph:ambiguous-edge-id');
  }
  if (new Set(graph.nodes.map((node) => node.id)).size !== graph.nodes.length) {
    throw new Error('character-graph:ambiguous-node-id');
  }
  return { ...base, graph };
}

/** Lock-free check of whether `closure_relation` needs catch-up reindexing for `projectId`. */
export function checkRelationGraphNeedsReindex(
  projectPath: string,
  projectId: string,
  hasEdges: boolean,
  assertBasisJsonCurrent: (projectPath: string, projectId: string, rawBasisJson: string) => void,
): boolean {
  const rows = getDb()
    .prepare(
      "SELECT DISTINCT basis_json FROM closure_relation WHERE project_id=? AND source='graph' LIMIT 2",
    )
    .all(projectId) as Array<{ basis_json: string | null }>;
  if (rows.length === 0) return hasEdges;
  if (rows.length > 1) return true;
  const firstBasis = rows[0]?.basis_json;
  if (!firstBasis) return true;
  try {
    assertBasisJsonCurrent(projectPath, projectId, firstBasis);
    return false;
  } catch {
    return true;
  }
}

export function createDefaultGraphLayout(projectId: string) {
  return {
    version: 1 as const,
    projectId,
    revision: 0,
    positions: {},
    collapsedNodeIds: [] as string[],
    hiddenNodeIds: [] as string[],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

export const CHARACTER_GRAPH_ACTION_KIND = 'closure.character-graph-action';
const actionKeySchema = z.string().min(1).max(256);
export const graphOwnerSelectionSchema = z
  .object({
    version: z.literal(1),
    hBoundary: z.literal('whole-book-author-plan'),
    pov: z.literal('author'),
  })
  .strict();
const selectedReadBaseSchema = z
  .object({
    mode: z.enum(['history', 'belief']),
    selection: readContextSelectionSchema,
    targetEpisodeId: actionKeySchema,
    factsHash: actionKeySchema,
    horizonId: actionKeySchema,
  })
  .strict();
const selectionTimeWitnessSchema = z.union([
  z
    .object({
      row: z
        .object({ id: actionKeySchema, episodeId: actionKeySchema, storyTime: z.number().int() })
        .strict(),
      generation: sourceLifecycleRefSchema.refine((ref) => ref.domain === 'world-generation'),
    })
    .strict(),
  z
    .object({
      kind: z.literal('actual-ordinal'),
      ordinalDomainRef: readOrdinalDomainRefSchema,
      point: integerSchema,
      witness: z
        .object({
          episodeId: actionKeySchema,
          generation: z.number().int().positive(),
          annotationId: actionKeySchema,
          patchId: actionKeySchema,
        })
        .strict(),
    })
    .strict(),
]);
export const graphOwnerSelectedReadEventSchema = z
  .object({
    kind: z.literal('selected-read'),
    choice: z.discriminatedUnion('phase', [
      selectedReadBaseSchema.extend({ phase: z.literal('options') }),
      selectedReadBaseSchema.extend({
        phase: z.literal('query'),
        optionsRevision: actionKeySchema,
        timeId: actionKeySchema,
        viewpointId: actionKeySchema,
        time: selectionTimeWitnessSchema,
      }),
    ]),
  })
  .strict();
export const graphOwnerSelectionRequestSchema = z
  .object({
    projectId: actionKeySchema,
    requestId: actionKeySchema,
    mode: z.enum(['history', 'belief']),
    sourceRevision: actionKeySchema,
    optionsRevision: actionKeySchema,
    horizonId: actionKeySchema,
    timeId: actionKeySchema,
    viewpointId: actionKeySchema,
  })
  .strict();
export const graphOwnerSubmissionSchema = z
  .object({
    id: z.number().int().positive(),
    conversationId: z.number().int().positive(),
    type: z.literal('write'),
    status: z.literal('done'),
    requestId: z.string(),
    entry: z.number().int().positive(),
  })
  .passthrough();
export const graphOwnerBindingSchema = z
  .object({
    conversationId: z.string(),
    requestId: z.string(),
    payloadHash: z.string(),
    authority: z
      .object({
        actor: z.string(),
        projectPath: z.string(),
        role: z.literal('character-graph'),
        permissions: z.array(z.string()),
        revisions: z.record(z.string(), z.string()),
      })
      .passthrough(),
    createdAtMs: z.number().finite(),
  })
  .passthrough();
