import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import {
  relationshipGraphSchema,
  sourceLifecycleRefSchema,
  type RelationshipGraph,
} from '@closure/shared-contracts';
import { observeSourceLive, resolveProjectWorkIdentity } from '../fs/sourceObserver';
import {
  readNativeChapterProjectDocumentWithSha,
  readNativeChapterProjectDocumentWithShaReadonly,
} from '@closure/storage-engine/fs/nativeProjectDocument';
import { nativeConsumedFileStateSchema } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';

/** This proof describes only deterministic author-graph materialization, never historical events or write permission. */
export const RELATION_GRAPH_RECIPE = 'relationship-graph-node-card-v1';
export const relationIndexBasisSchema = z.strictObject({
  version: z.literal(1),
  recipe: z.string(),
  sourceRef: sourceLifecycleRefSchema,
  file: nativeConsumedFileStateSchema,
  graphHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type RelationIndexBasis = z.infer<typeof relationIndexBasisSchema>;
export const relationGraphHash = (graph: RelationshipGraph | undefined) =>
  createHash('sha256')
    .update(JSON.stringify(graph === undefined ? null : relationshipGraphSchema.parse(graph)))
    .digest('hex');

/** Capture from the registered original writer's actual disk input. An unregistered legacy writer gets no proof. */
export function captureRelationIndexBasis(
  projectId: string,
  graph: RelationshipGraph | undefined,
): RelationIndexBasis | null {
  const project = getProjectById(projectId);
  if (!project) return null;
  if (!project.path || project.deletedAt || project.identityBackfillPending)
    throw new Error('relation-source-project-unavailable');
  const identity = resolveProjectWorkIdentity(project.path);
  if (!identity.ok || identity.identity.registryId !== projectId)
    throw new Error('relation-source-identity-mismatch');
  const read = readNativeChapterProjectDocumentWithSha(project.path);
  const actual =
    read.doc.relationship_graph === undefined
      ? undefined
      : relationshipGraphSchema.parse(read.doc.relationship_graph);
  if (relationGraphHash(actual) !== relationGraphHash(graph))
    throw new Error('relation-source-input-changed');
  const source = observeSourceLive(project.path, {
    work: identity.identity,
    domain: 'project-document',
    sourceId: 'project.yaml',
  });
  if (!source.ok || source.observation.ref.contentHash !== read.sha256)
    throw new Error('relation-source-observation-changed');
  return relationIndexBasisSchema.parse({
    version: 1,
    recipe: RELATION_GRAPH_RECIPE,
    sourceRef: source.observation.ref,
    file: read.source,
    graphHash: relationGraphHash(actual),
  });
}

/** Full fingerprint comparison detects same-byte replacement/ABA; hash alone cannot certify the producer's original input. */
export function assertRelationIndexBasisCurrent(
  projectDir: string,
  projectId: string,
  basis: RelationIndexBasis,
): void {
  const identity = resolveProjectWorkIdentity(projectDir);
  const registered = getProjectById(projectId);
  if (
    !identity.ok ||
    identity.identity.registryId !== projectId ||
    !registered?.path ||
    registered.deletedAt ||
    registered.identityBackfillPending ||
    path.resolve(registered.path) !== path.resolve(projectDir) ||
    basis.sourceRef.work.namespace !== 'project' ||
    basis.sourceRef.work.registryId !== projectId ||
    basis.sourceRef.work.workId !== identity.identity.workId
  )
    throw new Error('relation-source-identity-mismatch');
  if (
    basis.sourceRef.domain !== 'project-document' ||
    basis.sourceRef.sourceId !== 'project.yaml' ||
    basis.file.sha256 === null ||
    basis.sourceRef.contentHash !== basis.file.sha256
  )
    throw new Error('relation-source-proof-invalid');
  if (basis.recipe !== RELATION_GRAPH_RECIPE) throw new Error('relation-recipe-changed');
  const read = readNativeChapterProjectDocumentWithShaReadonly(projectDir);
  if (JSON.stringify(read.source) !== JSON.stringify(basis.file))
    throw new Error('relation-source-file-changed');
  const graph =
    read.doc.relationship_graph === undefined
      ? undefined
      : relationshipGraphSchema.parse(read.doc.relationship_graph);
  if (relationGraphHash(graph) !== basis.graphHash)
    throw new Error('relation-source-input-changed');
}
