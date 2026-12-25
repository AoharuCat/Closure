import { createHash } from 'node:crypto';
import path from 'node:path';
import { sameSourceIdentity, type SourceRef } from '@closure/shared-contracts';
import type {
  DocumentParseRetainedProvenance,
  DocumentParseRetainedReadState,
} from '../research/documentParseService';

export interface MaterialExtractionEvidence {
  state: DocumentParseRetainedReadState | 'unverified';
  reason?: string;
  /** Parser provenance describes the original, never offsets in the corrected material body. */
  provenance?: Omit<DocumentParseRetainedProvenance, 'requestedRecipe'>;
}

export interface MaterialReadEvidence {
  status: 'current' | 'stale' | 'unverified' | 'unavailable' | 'partial';
  reason: string;
  sourceRef?: SourceRef;
  sourceRevision?: string;
  bodyContentHash?: string;
  body?: string;
  extraction?: MaterialExtractionEvidence;
  assertCurrent?: () => void;
}

/** Read-only, request-local composition of the existing material and parser owners. */
export async function readMaterialEvidence(
  materialId: string,
  projectDir: string,
  projectId: string | null,
  signal: AbortSignal,
): Promise<MaterialReadEvidence> {
  signal.throwIfAborted();
  const indexer = await import('./materialIndexer');
  const {
    observeSourceLive,
    qualifySource,
    assertQualifiedSourceReadsCurrent,
    resolveProjectWorkIdentity,
  } = await import('../fs/sourceObserver');
  const { readNativeConsumedFile } = await import('@closure/storage-engine/fs/nativeConsumedFiles');
  const { normalizeMaterialText } = await import('@closure/shell-core/core/materialPaths');
  signal.throwIfAborted();
  const material = indexer.getMaterialRow(materialId);
  if (!material) return { status: 'unavailable', reason: 'material-row-unavailable' };
  if (
    material.projectId !== projectId ||
    material.scope !== (projectId === null ? 'global' : 'project')
  )
    return { status: 'unverified', reason: 'material-identity-mismatch' };
  if (material.status !== 'ready' && material.status !== 'low-confidence')
    return { status: 'unavailable', reason: `material-state-${material.status}` };
  const lane = indexer.resolveMaterialLane(
    projectId === null ? { scope: 'global' } : { scope: 'project', projectDir },
  );
  const relative = indexer.derivedRelPathForMaterial(material);
  if (!lane || lane.projectId !== projectId || relative === null)
    return { status: 'unavailable', reason: 'material-derived-path-unavailable' };
  const file = path.join(lane.materialsRoot, relative);
  signal.throwIfAborted();
  const read = readNativeConsumedFile(file, lane.materialsRoot);
  signal.throwIfAborted();
  if (read.bytes === null)
    return { status: 'unavailable', reason: 'material-derived-body-missing' };
  const body = normalizeMaterialText(read.bytes.toString('utf8'));
  const bodyContentHash = `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`;
  const project = projectId === null ? undefined : resolveProjectWorkIdentity(projectDir);
  if (project && (!project.ok || project.identity.registryId !== projectId))
    return { status: 'unavailable', reason: 'material-project-identity-unavailable' };
  const work = project?.ok
    ? { namespace: 'project' as const, registryId: projectId!, workId: project.identity.workId }
    : { namespace: 'global' as const };
  const observed = observeSourceLive(
    projectDir,
    { work, domain: 'material', sourceId: materialId },
    signal,
  );
  if (!observed.ok) return { status: 'unavailable', reason: 'material-source-unavailable' };
  const ref = observed.observation.ref;
  const fields = { sourceRef: ref, sourceRevision: material.contentHash, bodyContentHash };
  if (ref.revision !== material.contentHash || ref.contentHash !== bodyContentHash)
    return { ...fields, status: 'stale', reason: 'material-derived-body-changed' };
  const qualification = await qualifySource({ projectPath: projectDir, ref, signal });
  signal.throwIfAborted();
  if (qualification.status !== 'current')
    return {
      ...fields,
      status: qualification.status,
      reason:
        ('reason' in qualification ? qualification.reason : undefined) ??
        'material-source-not-current',
    };

  let extraction: MaterialExtractionEvidence = {
    state: 'unverified',
    reason: 'material-extraction-provenance-unavailable',
  };
  let assertParseCurrent: (() => void) | undefined;
  if (material.format === 'pdf') {
    const originalRelative = indexer.relInMaterialsOfSourcePath(material);
    if (originalRelative === null)
      return { ...fields, status: 'unavailable', reason: 'material-original-path-unavailable' };
    const { readDocumentParseSource } = await import('@closure/media-research/research/documentParseSource');
    const { readRetainedDocumentParse } = await import('../research/documentParseService');
    signal.throwIfAborted();
    let original: ReturnType<typeof readDocumentParseSource>;
    try {
      original = readDocumentParseSource(
        path.join(lane.materialsRoot, originalRelative),
        lane.materialsRoot,
      );
    } catch (error) {
      signal.throwIfAborted();
      return {
        ...fields,
        status: 'unavailable',
        reason: 'material-original-read-unavailable',
        extraction: {
          state: 'unavailable',
          reason: error instanceof Error ? error.message : String(error),
        },
      };
    }
    signal.throwIfAborted();
    const retained = await readRetainedDocumentParse(
      lane.materialsRoot,
      originalRelative,
      original.bytes,
    );
    signal.throwIfAborted();
    const provenance = retained.provenance;
    if (provenance) {
      const { requestedRecipe: _recipe, ...facts } = provenance;
      extraction = {
        state: retained.state,
        ...('reason' in retained ? { reason: retained.reason } : {}),
        provenance: facts,
      };
    } else
      extraction = {
        state: retained.state,
        ...('reason' in retained ? { reason: retained.reason } : {}),
      };
    if (retained.state !== 'retained')
      return {
        ...fields,
        extraction,
        status:
          retained.state === 'partial'
            ? 'partial'
            : retained.state === 'stale' || retained.state === 'mismatched'
              ? 'stale'
              : retained.state === 'unavailable'
                ? 'unavailable'
                : 'unverified',
        reason: retained.reason,
      };
    if (
      !sameSourceIdentity(retained.provenance.sourceRef, ref) ||
      retained.provenance.sourceId !== materialId ||
      retained.provenance.sourceByteHash !== `sha256:${original.source.sha256}` ||
      material.sourceByteHash !== retained.provenance.sourceByteHash ||
      retained.registeredMaterialBasis?.sourceByteHash !== material.sourceByteHash ||
      retained.registeredMaterialBasis.contentHash !== material.contentHash
    )
      return {
        ...fields,
        extraction,
        status: 'unverified',
        reason: 'material-retained-parser-basis-mismatch',
      };
    assertParseCurrent = retained.assertCurrent;
  }

  const rowSnapshot = JSON.stringify(material),
    sourceSnapshot = JSON.stringify(read.source);
  const assertCurrent = () => {
    signal.throwIfAborted();
    if (JSON.stringify(indexer.getMaterialRow(materialId)) !== rowSnapshot)
      throw new Error('material-row-changed-during-read');
    const current = readNativeConsumedFile(file, lane.materialsRoot);
    signal.throwIfAborted();
    if (JSON.stringify(current.source) !== sourceSnapshot)
      throw new Error('material-derived-body-changed');
    assertParseCurrent?.();
    signal.throwIfAborted();
    // This is the actual successful WeakMap-backed native qualification, not its serialized projection.
    assertQualifiedSourceReadsCurrent([qualification]);
  };
  assertCurrent();
  return {
    ...fields,
    status: 'current',
    reason: 'current-derived-body-matched',
    body,
    extraction,
    assertCurrent,
  };
}
