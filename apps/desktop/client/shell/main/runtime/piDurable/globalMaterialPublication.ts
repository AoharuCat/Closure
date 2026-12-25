import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  materialSchema,
  type Material,
  type PiNativeGlobalMaterialParserOriginal,
  type PiNativeGlobalMaterialPublication,
} from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import { hashSourceFileBytes } from '../../db/materialIndexer';
import {
  derivedRelPathFor,
  materialIdFor,
  materialSourcePath,
} from '@closure/shell-core/core/materialPaths';
import { BYTE_LIMIT, readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { nativeConsumedFileStateSchema } from '../nativeChapterSourceReceipt';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  nativeCueArtifactIntentSchema,
  type NativeCueArtifactIntent,
} from '@closure/shared-contracts/contracts/native-cue-artifact';
import {
  derivedTranscriptMappingSchema,
  transcriptRevisionSchema,
} from '@closure/shared-contracts/contracts/media-evidence';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { readTranscriptEvidence } from '@closure/shell-core/research/media/transcriptEvidence';

export function validateCueArtifactIntent(value: unknown): NativeCueArtifactIntent {
  const intent = nativeCueArtifactIntentSchema.parse(value);
  const id = materialIdFor('global', materialSourcePath('global', intent.sourcePath), '');
  const pattern =
    /^\.derived\/\.media\/(mat-[0-9a-f]{12})\/([0-9a-f]{64})\/(transcript\.json|mapping-([0-9a-f]{64})\.json)$/;
  const match = pattern.exec(intent.relativePath);
  const digest = (text: string) =>
    'sha256:' + createHash('sha256').update(text, 'utf8').digest('hex');
  if (
    !match ||
    match[1] !== id ||
    intent.materialId !== id ||
    intent.sourcePath.includes('\\') ||
    !['.srt', '.ass', '.vtt'].includes(path.extname(intent.sourcePath).toLowerCase()) ||
    path.isAbsolute(intent.sourcePath) ||
    intent.sourcePath
      .split('/')
      .some((part) => !part || part === '.' || part === '..' || part.startsWith('.')) ||
    Buffer.byteLength(intent.content, 'utf8') > BYTE_LIMIT ||
    digest(intent.content) !== intent.contentHash ||
    (intent.beforeHash !== null && intent.beforeHash !== intent.contentHash)
  )
    throw new Error('global-material-cue-artifact-invalid');
  const parsed =
    match[3] === 'transcript.json'
      ? transcriptRevisionSchema.parse(JSON.parse(intent.content))
      : derivedTranscriptMappingSchema.parse(JSON.parse(intent.content));
  const { revisionId, ...basis } = parsed;
  if (
    digest(JSON.stringify(basis)) !== revisionId ||
    (match[3] === 'transcript.json'
      ? revisionId !== 'sha256:' + match[2] ||
        !('sourceByteHash' in parsed) ||
        parsed.sourceByteHash !== intent.sourceByteHash
      : revisionId !== 'sha256:' + match[4] ||
        !('transcriptRevisionId' in parsed) ||
        parsed.transcriptRevisionId !== 'sha256:' + match[2])
  ) {
    throw new Error('global-material-cue-artifact-identity-mismatch');
  }
  return intent;
}
export function cueArtifactProjection(root: string, intent: NativeCueArtifactIntent) {
  const file = path.resolve(root, intent.relativePath);
  assertWithinProject(root, file);
  const read = readNativeConsumedFile(file, root);
  return {
    contentHash: read.bytes
      ? 'sha256:' + createHash('sha256').update(read.bytes).digest('hex')
      : null,
    source: read.source,
  };
}
export type CueArtifactObservation = ReturnType<typeof cueArtifactProjection>;
export function assertCueArtifactSource(root: string, intent: NativeCueArtifactIntent): void {
  const file = path.resolve(root, intent.sourcePath);
  assertWithinProject(root, file);
  if (hashSourceFileBytes(file) !== intent.sourceByteHash)
    throw new Error('global-material-cue-artifact-source-changed');
}
export function validateCueArtifactObservation(
  intent: NativeCueArtifactIntent,
  value: unknown,
): asserts value is CueArtifactObservation {
  if (!isPlainObject(value) || value.contentHash !== intent.contentHash)
    throw new Error('global-material-cue-artifact-unqualified');
  const state = nativeConsumedFileStateSchema.parse(value.source);
  if (state.sha256 !== intent.contentHash.slice(7))
    throw new Error('global-material-cue-artifact-unqualified');
}
export function assertCueArtifactProjection(
  root: string,
  intent: NativeCueArtifactIntent,
  stage: 'intent' | 'complete',
  observed?: unknown,
): void {
  const current = cueArtifactProjection(root, intent);
  if (stage === 'intent') {
    if (current.contentHash !== intent.beforeHash)
      throw new Error('global-material-cue-artifact-projection-changed');
  } else {
    validateCueArtifactObservation(intent, observed);
    if (nativeSourceHash(current) !== nativeSourceHash(observed))
      throw new Error('global-material-cue-artifact-projection-changed');
  }
}

export type GlobalMaterialPublicationObservation = PiNativeGlobalMaterialPublication['before'];
export function readGlobalMaterialPublication(
  materialId: string,
  derivedFile: string,
  materialsRoot: string,
): GlobalMaterialPublicationObservation {
  const row = getDb().prepare('SELECT * FROM closure_material WHERE material_id=?').get(materialId);
  const read = readNativeConsumedFile(derivedFile, materialsRoot);
  return {
    registryRowJson: row === undefined ? null : JSON.stringify(row),
    derived: { text: read.bytes?.toString('utf8') ?? null, source: read.source },
  };
}
/** Match all published Material fields; indexer-owned chunk spans and SQL
 * bookkeeping are not intake output. The nullable request pointer has no authority. */
export function publicationRowIsAfter(
  original: PiNativeGlobalMaterialParserOriginal,
  json: string | null,
): boolean {
  const material = original.publication?.after.material;
  return (
    material !== undefined &&
    material.contentHash === original.registeredMaterialRevision &&
    material.sourceByteHash === original.rawSourceWitness &&
    material.provenance.sourcePath === original.sourcePath &&
    material.materialId ===
      materialIdFor('global', materialSourcePath('global', original.sourcePath), '') &&
    materialProjectionMatches(material, json)
  );
}
/** Shared row proof for successful intake and a distinct known local failure.
 * The failure marker is projection data, never a consumed/registered proof. */
export function materialProjectionMatches(material: Material, json: string | null): boolean {
  if (json === null) return false;
  const row = JSON.parse(json) as Record<string, unknown>;
  if (!row || Array.isArray(row) || typeof row !== 'object') return false;
  const same = (value: unknown, expected: unknown) =>
    nativeSourceHash(value) === nativeSourceHash(expected);
  return (
    row.material_id === material.materialId &&
    row.scope === 'global' &&
    row.project_id === null &&
    row.source_path === material.provenance.sourcePath &&
    row.kind === material.kind &&
    row.name === material.name &&
    row.format === material.format &&
    row.content_hash === material.contentHash &&
    row.source_byte_hash === (material.sourceByteHash ?? null) &&
    row.char_count === material.quality.charCount &&
    row.status === material.status &&
    row.status !== 'delete-pending' &&
    row.delete_proof_json == null &&
    typeof row.provenance_json === 'string' &&
    same(JSON.parse(row.provenance_json), material.provenance) &&
    typeof row.quality_json === 'string' &&
    same(JSON.parse(row.quality_json), material.quality) &&
    typeof row.chapters_json === 'string' &&
    same(JSON.parse(row.chapters_json), material.chapters)
  );
}
/** Maintenance may retain permitted user curation. Publication still uses the
 * exact matcher above; source, failure/quality, clock and ingestion facts stay exact. */
export function materialMaintenanceMatches(material: Material, json: string | null): boolean {
  if (json === null) return false;
  const row: unknown = JSON.parse(json);
  if (!isPlainObject(row) || typeof row.provenance_json !== 'string') return false;
  const provenance: unknown = JSON.parse(row.provenance_json);
  if (!isPlainObject(provenance)) return false;
  const curated = materialSchema.safeParse({
    ...material,
    name: row.name,
    provenance: {
      ...material.provenance,
      medium: provenance.medium,
      tier: provenance.tier,
      author: provenance.author,
      lang: provenance.lang,
      originDate: provenance.originDate,
      description: provenance.description,
    },
  });
  return curated.success && materialProjectionMatches(curated.data, json);
}
function immutableProvenance(provenance: Record<string, unknown>): Record<string, unknown> {
  const result = { ...provenance };
  for (const field of ['medium', 'tier', 'author', 'lang', 'originDate', 'description'])
    delete result[field];
  return result;
}
/** Candidate grouping only: the maintenance matcher and every retained native
 * receipt remain mandatory. This avoids re-parsing every equivalent pair. */
export function materialMaintenanceKey(material: Material): string {
  const value = materialSchema.parse(material);
  return nativeSourceHash([
    value.materialId,
    value.scope,
    value.projectId,
    value.provenance.sourcePath,
    value.kind,
    value.format,
    value.contentHash,
    value.sourceByteHash ?? null,
    value.quality.charCount,
    value.status,
    immutableProvenance(value.provenance),
    value.quality,
    value.chapters,
  ]);
}
export function materialMaintenanceRowKey(json: string | null): string | undefined {
  if (json === null) return undefined;
  const row: unknown = JSON.parse(json);
  if (
    !isPlainObject(row) ||
    typeof row.provenance_json !== 'string' ||
    typeof row.quality_json !== 'string' ||
    typeof row.chapters_json !== 'string'
  )
    return undefined;
  const provenance: unknown = JSON.parse(row.provenance_json);
  if (!isPlainObject(provenance)) return undefined;
  return nativeSourceHash([
    row.material_id,
    row.scope,
    row.project_id,
    row.source_path,
    row.kind,
    row.format,
    row.content_hash,
    row.source_byte_hash ?? null,
    row.char_count,
    row.status,
    immutableProvenance(provenance),
    JSON.parse(row.quality_json),
    JSON.parse(row.chapters_json),
  ]);
}
export function validateMaterialProjectionObservation(
  observed: unknown,
): asserts observed is GlobalMaterialPublicationObservation {
  if (
    !isPlainObject(observed) ||
    (observed.registryRowJson !== null && typeof observed.registryRowJson !== 'string') ||
    !isPlainObject(observed.derived) ||
    (observed.derived.text !== null && typeof observed.derived.text !== 'string')
  ) {
    throw new Error('global-material-publication-completion-unqualified');
  }
  nativeConsumedFileStateSchema.parse(observed.derived.source);
}

/** Historical evidence validation never requires the projection to still exist. */
export function validatePublicationObservation(
  original: PiNativeGlobalMaterialParserOriginal,
  observed: unknown,
): asserts observed is GlobalMaterialPublicationObservation {
  validateMaterialProjectionObservation(observed);
  const state = nativeConsumedFileStateSchema.parse(observed.derived.source);
  if (
    !original.publication ||
    !publicationRowIsAfter(original, observed.registryRowJson) ||
    observed.derived.text !== original.publication.after.derivedText ||
    state.sha256 === null ||
    state.sha256 !==
      createHash('sha256').update(original.publication.after.derivedText, 'utf8').digest('hex')
  ) {
    throw new Error('global-material-publication-completion-unqualified');
  }
}
/** Actual publication is reread at admission and at the native before-commit hook.
 * Nothing supplied by a registry pointer or a caller assertion substitutes for it. */
export function assertPublicationObserved(
  original: PiNativeGlobalMaterialParserOriginal,
  observed: unknown,
  materialsRoot: string,
): void {
  validatePublicationObservation(original, observed);
  const publication = original.publication;
  if (!publication) throw new Error('global-material-publication-evidence-required');
  const material = publication.after.material;
  if (material.quality.transcriptEvidence) {
    const temporal = readTranscriptEvidence(materialsRoot, material.quality.transcriptEvidence, {
      maxCues: 10_000,
      maxBytes: BYTE_LIMIT,
    });
    if (temporal.revision.sourceByteHash !== original.rawSourceWitness)
      throw new Error('global-material-cue-artifact-source-changed');
  }
  const current = readGlobalMaterialPublication(
    material.materialId,
    path.join(materialsRoot, derivedRelPathFor(original.sourcePath)),
    materialsRoot,
  );
  if (
    nativeSourceHash(current) !== nativeSourceHash(observed) ||
    hashSourceFileBytes(path.join(materialsRoot, original.sourcePath)) !== original.rawSourceWitness
  ) {
    throw new Error('global-material-publication-projection-changed');
  }
}

import { registerDbRuntimePorts } from '@closure/shell-core/core/dbRuntimePorts';
registerDbRuntimePorts({
  globalMaterialPublication: {
    readGlobalMaterialPublication: readGlobalMaterialPublication as never,
    publicationRowIsAfter: publicationRowIsAfter as never,
    materialMaintenanceKey: materialMaintenanceKey as never,
    materialMaintenanceRowKey: materialMaintenanceRowKey as never,
    materialMaintenanceMatches: materialMaintenanceMatches as never,
    materialProjectionMatches: materialProjectionMatches as never,
  },
});
