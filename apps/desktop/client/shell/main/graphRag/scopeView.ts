import type Database from 'better-sqlite3';
import {
  canonicalSourceRefJson,
  sameSourceRevision,
  type Json,
  type SdkNwmChunk,
  type SdkNwmProjection,
  type SourceRef,
} from '@closure/shared-contracts';
import { sdkNwmProjectionSchema } from '@closure/shared-contracts/server';
import type { NarrativeReadScope } from '../db/narrativeReadQualification';
import { normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import {
  assertQualifiedSourceReadsCurrent,
  observeSourceLive,
  qualifySource,
} from '../fs/sourceObserver';
import { canonicalJsonHash, canonicalJsonString } from '@closure/shell-core/core/storeRuntimeCore';
import {
  sdkNwmSourceIdentity,
  type SdkNwmGenerationPayload,
} from '@closure/storage-engine/graphRag/generationRepository';

export type SdkNwmRecipes = { extraction: string; embedding: string };
export interface SdkNwmScopeGap {
  entryId: string;
  reason:
    | 'source-unverified'
    | 'source-reference-unavailable'
    | 'entry-unavailable'
    | 'generation-unqualified'
    | 'assertion-evidence-unavailable'
    | 'assertion-pov-unqualified';
}
export interface SdkNwmScopeCapture {
  projectId: string;
  workId: string;
  branchId: string;
  scopeKey: string;
  sourceSetSha256: string;
  basis: Json;
  sources: SourceRef[];
  chunks: SdkNwmChunk[];
  gaps: SdkNwmScopeGap[];
  /** Process-local witness; never serialized into the persistent payload/IPC. */
  assertCurrent(): void;
}
type ReadScope = Pick<
  NarrativeReadScope,
  | 'projectId'
  | 'context'
  | 'proofs'
  | 'coveredEntries'
  | 'prepareEntries'
  | 'referenceBody'
  | 'archiveReadBasis'
  | 'revalidate'
  | 'assertSourcesCurrent'
>;

function json(value: unknown): Json {
  return JSON.parse(JSON.stringify(value)) as Json;
}
function sortedSources(sources: readonly SourceRef[]): SourceRef[] {
  const byIdentity = new Map<string, SourceRef>();
  const unique = new Map<string, SourceRef>();
  for (const source of sources) {
    const identity = sdkNwmSourceIdentity(source),
      previous = byIdentity.get(identity);
    if (previous && !sameSourceRevision(previous, source))
      throw new Error('sdk-nwm/conflicting-source-revisions');
    byIdentity.set(identity, source);
    unique.set(canonicalSourceRefJson(source), source);
  }
  return [...unique].sort(([a], [b]) => a.localeCompare(b)).map(([, source]) => source);
}

/** Read all actually eligible entries before any graph/vector ranking. In a
 * character view the covered excerpt replaces its parent row in its entirety.
 * Unverified author navigation entries never become SDK source material. */
export async function captureSdkNwmScopeView(input: {
  db: Database.Database;
  scope: ReadScope;
  branchId: string;
}): Promise<SdkNwmScopeCapture> {
  const { db, scope, branchId } = input;
  if (!branchId) throw new Error('sdk-nwm/host-branch-required');
  await scope.prepareEntries();
  await scope.revalidate();
  scope.assertSourcesCurrent();
  // This is a structural cache dependency, not setting/card source text.
  const observed = observeSourceLive(scope.context.projectPath, {
    work: { namespace: 'project', registryId: scope.projectId, workId: scope.context.workId },
    domain: 'project-document',
    sourceId: 'project.yaml',
  });
  if (!observed.ok) throw new Error('sdk-nwm/context-source-unavailable');
  const contextSource = observed.observation.ref;
  const contextQualification = await qualifySource({
    projectPath: scope.context.projectPath,
    ref: contextSource,
  });
  await scope.revalidate();
  scope.assertSourcesCurrent();
  if (contextQualification.status !== 'current')
    throw new Error('sdk-nwm/context-source-not-current');
  const assertCurrent = () => {
    scope.assertSourcesCurrent();
    assertQualifiedSourceReadsCurrent([contextQualification]);
    const current = observeSourceLive(scope.context.projectPath, contextSource);
    if (!current.ok || !sameSourceRevision(contextSource, current.observation.ref))
      throw new Error('sdk-nwm/context-source-changed');
  };
  assertCurrent();
  const chunks: SdkNwmChunk[] = [],
    gaps: SdkNwmScopeGap[] = [];
  const proofBasis: unknown[] = [];
  const entry = db.prepare('SELECT body_text FROM closure_entry WHERE project_id=? AND entry_id=?');
  for (const [entryId, proof] of [...scope.proofs].sort(([a], [b]) => a.localeCompare(b))) {
    if (proof.byteStatus !== 'verified-current') {
      gaps.push({ entryId, reason: 'source-unverified' });
      continue;
    }
    // Existing setting proofs retain sourceInput separately. The domain owner
    // must supply a legitimate source reference; no new clock/domain is minted.
    if (!proof.sourceRef) {
      gaps.push({ entryId, reason: 'source-reference-unavailable' });
      continue;
    }
    const source = proof.sourceRef;
    if (
      source.work.namespace === 'project' &&
      (source.work.registryId !== scope.projectId || source.work.workId !== scope.context.workId)
    ) {
      throw new Error('sdk-nwm/source-work-mismatch');
    }
    if (
      proof.charStart === undefined ||
      proof.charEnd === undefined ||
      proof.charStart < 0 ||
      proof.charEnd <= proof.charStart
    ) {
      throw new Error('sdk-nwm/qualified-entry-span-missing');
    }
    const covered = scope.coveredEntries.get(entryId);
    let text: string | undefined;
    if (covered) {
      covered.assertCurrent();
      if (
        covered.basis.start !== proof.charStart ||
        covered.basis.end !== proof.charEnd ||
        !sameSourceRevision(covered.basis.sourceRef, source)
      )
        throw new Error('sdk-nwm/disclosure-proof-mismatch');
      text = covered.hit.bodyText;
    } else {
      if (scope.context.pov.kind === 'character')
        throw new Error('sdk-nwm/character-parent-text-refused');
      const reference = scope.referenceBody(entryId);
      const row = entry.get(scope.projectId, entryId) as { body_text: string } | undefined;
      if (!row) {
        gaps.push({ entryId, reason: 'entry-unavailable' });
        continue;
      }
      text =
        reference === undefined ? row.body_text : reference.slice(proof.charStart, proof.charEnd);
      if (text !== row.body_text) throw new Error('sdk-nwm/reference-span-changed');
    }
    if (text.length !== proof.charEnd - proof.charStart)
      throw new Error('sdk-nwm/qualified-entry-text-length-mismatch');
    chunks.push({
      id: entryId,
      text,
      source,
      span: { start: proof.charStart, end: proof.charEnd },
    });
    proofBasis.push({ entryId, proof, ...(covered ? { disclosure: covered.basis } : {}) });
  }
  await scope.revalidate();
  scope.assertSourcesCurrent();
  const archived = scope.archiveReadBasis();
  // Normalize unordered proof collections; preserve canonical chapter order.
  const publications = [...scope.coveredEntries.values()].flatMap((entry) =>
    entry.basis.supportingFacts.map((fact) => fact.publication),
  );
  const sources = sortedSources([
    contextSource,
    ...archived.sources,
    ...archived.products,
    ...publications,
    ...chunks.map((chunk) => chunk.source),
  ]);
  const context = {
    ...archived.context,
    projectPath: normalizeProjectKey(archived.context.projectPath),
  };
  const basis = json({
    version: 1,
    context,
    sources,
    generations: [...archived.generations].sort(([a], [b]) => a.localeCompare(b)),
    summaries: [...archived.summaries].sort((a, b) => a.id.localeCompare(b.id)),
    entries: [...archived.entries].sort((a, b) => a.id.localeCompare(b.id)),
    proofs: proofBasis,
    gaps,
  });
  return {
    projectId: scope.projectId,
    workId: scope.context.workId,
    branchId,
    scopeKey: canonicalJsonHash(json({ version: 1, branchId, context })),
    sourceSetSha256: canonicalJsonHash(basis),
    basis,
    sources,
    chunks,
    gaps,
    assertCurrent,
  };
}

/** The domain producer can add semantic records, never replace the qualified
 * chunk inventory with a full-card description or a parent POV chapter. */
export function sdkNwmGenerationPayload(input: {
  capture: SdkNwmScopeCapture;
  recipes: SdkNwmRecipes;
  generationId: string;
  projection: SdkNwmProjection;
}): SdkNwmGenerationPayload {
  const { capture, recipes } = input;
  if (!recipes.extraction || !recipes.embedding)
    throw new Error('sdk-nwm/explicit-recipes-required');
  const projection = sdkNwmProjectionSchema.parse(input.projection);
  const expected = new Map(
    capture.chunks.map((chunk) => [chunk.id, canonicalJsonString(json(chunk))]),
  );
  if (
    projection.chunks.length !== expected.size ||
    new Set(projection.chunks.map((chunk) => chunk.id)).size !== expected.size
  ) {
    throw new Error('sdk-nwm/projection-chunk-inventory-mismatch');
  }
  for (const chunk of projection.chunks)
    if (expected.get(chunk.id) !== canonicalJsonString(json(chunk))) {
      throw new Error('sdk-nwm/projection-unqualified-text');
    }
  const entityIds = new Set(projection.entities.map((entity) => entity.id));
  if (
    entityIds.size !== projection.entities.length ||
    new Set(projection.relations.map((relation) => relation.id)).size !==
      projection.relations.length
  ) {
    throw new Error('sdk-nwm/duplicate-projection-identity');
  }
  for (const record of [...projection.entities, ...projection.relations]) {
    if (!record.chunkIds.length || record.chunkIds.some((id) => !expected.has(id)))
      throw new Error('sdk-nwm/projection-evidence-missing');
  }
  for (const relation of projection.relations)
    if (!entityIds.has(relation.from) || !entityIds.has(relation.to)) {
      throw new Error('sdk-nwm/projection-endpoint-missing');
    }
  const projectionSha256 = canonicalJsonHash(json(projection));
  const viewKey = canonicalJsonHash(
    json({
      version: 1,
      scopeKey: capture.scopeKey,
      sourceSetSha256: capture.sourceSetSha256,
      recipes,
      projectionSha256,
    }),
  );
  return {
    version: 1,
    projectId: capture.projectId,
    workId: capture.workId,
    branchId: capture.branchId,
    scopeKey: capture.scopeKey,
    viewKey,
    basis: capture.basis,
    sources: capture.sources,
    recipes: { ...recipes },
    projection,
    projectionSha256,
    binding: {
      projectId: capture.projectId,
      viewId: viewKey,
      generationId: input.generationId,
      sourceSetSha256: capture.sourceSetSha256,
      extractionRecipeId: recipes.extraction,
      embeddingRecipeId: recipes.embedding,
    },
  };
}
