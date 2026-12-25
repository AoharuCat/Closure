import type { DocumentParseArtifact } from './documentParseArtifacts';
import type { DocumentParseJob } from './documentParseJob';

/** Minimal handoff to Root's existing index owner; this module never writes an index. */
export function documentParseIndexInput(job: DocumentParseJob, artifact: DocumentParseArtifact) {
  const recipe = job.actualRecipeHash ?? job.recipeHash;
  if (
    job.original.sourceByteHash !== artifact.sourceByteHash ||
    artifact.coverage !== 'complete' ||
    job.stages.persist !== 'done' ||
    job.sourceId !== job.original.sourceRef.sourceId ||
    artifact.jobId !== job.jobId ||
    artifact.recipeHash !== recipe ||
    artifact.archiveHash !== job.archiveHash
  )
    throw new Error('mineru-index-source-unqualified');
  return artifact.pages.flatMap((page) =>
    page.blocks.map((block) => ({
      namespace: structuredClone(job.original.namespace),
      sourceRef: structuredClone(job.original.sourceRef),
      sourceId: job.sourceId,
      sourceRevision: job.original.sourceRef.revision,
      sourceByteHash: job.original.sourceByteHash,
      jobId: job.jobId,
      recipeHash: artifact.recipeHash,
      originalPageIndex: page.pageIndex,
      blockId: block.id,
      kind: block.kind,
      ...(block.text === undefined ? {} : { text: block.text }),
      ...(block.bbox === undefined ? {} : { bbox: block.bbox }),
      ...(block.coordinateSpace === undefined ? {} : { coordinateSpace: block.coordinateSpace }),
      ...(block.sourceBlockIndex === undefined ? {} : { sourceBlockIndex: block.sourceBlockIndex }),
      ...(block.confidence === undefined ? {} : { confidence: block.confidence }),
      ...(block.assetToken === undefined
        ? {}
        : { image: { assetToken: block.assetToken, kind: 'extracted-region' as const } }),
    })),
  );
}
