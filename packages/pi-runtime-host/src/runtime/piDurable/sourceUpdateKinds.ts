/**
 * Pure source-update kind constants, artifact parser, and detached transaction reader
 * extracted from `runtime/piDurable/sourceUpdateActions.ts` (blueprint §2.2 G6 #50)
 * to eliminate the `sourceUpdateActions <-> sourceUpdateResumeFacts` 2-cycle.
 */
import { createHash } from 'node:crypto';
import {
  workbenchSourceUpdatePacketSchema,
  worldSubjectSchema,
  type PiNativeChapterSourceBasis,
  type PiNativeOperationRef,
  type PiNativeToolSpec,
  type WorkbenchSourceUpdatePacket,
} from '@closure/shared-contracts';
import type { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { nativeSourceHash, nativeSourceJson } from '@closure/shell-core/core/storeRuntimeCore';
import { isPlainObject } from '@closure/shell-core/core/piDurableLeafErrors';
import { parseNativeConfiguredRole, type NativeOperationCapture } from './nativeOperation';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';

export const SOURCE_UPDATE_ACTION_KIND = 'closure.source-update-action';
export const SOURCE_UPDATE_CLAIM_KIND = 'closure.source-update-claim';
export const SOURCE_UPDATE_RESULT_KIND = 'closure.source-update-result';
export const SOURCE_UPDATE_REVISION = 'closure.source-update-action';

const fail = (reason: string): never => {
  throw new Error(`native-source-update-${reason}`);
};
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export interface SourceUpdateAnnotationIdentities {
  worldSourceSha256: string;
  subjects: { id: string; type: string; name?: string; sourceCardId?: string }[];
}

const annotationSubjectSchema = worldSubjectSchema
  .pick({ id: true, type: true, name: true, sourceCardId: true })
  .strict();

export interface NativeSourceUpdateArtifact {
  version: 1;
  packet: WorkbenchSourceUpdatePacket;
  basis: PiNativeChapterSourceBasis;
  files: { chapterId: string; source: ReturnType<typeof readNativeConsumedFile>['source'] }[];
  modelCapture: NativeOperationCapture | null;
  worldManifest: PiNativeToolSpec | null;
  modelConfigSha256?: string;
  annotationIdentities?: SourceUpdateAnnotationIdentities;
}

export function parseNativeSourceUpdateArtifact(value: unknown): NativeSourceUpdateArtifact {
  if (
    !isPlainObject(value) ||
    Object.keys(value)
      .filter((key) => key !== 'modelConfigSha256' && key !== 'annotationIdentities')
      .sort()
      .join(',') !== 'basis,files,modelCapture,packet,version,worldManifest' ||
    value.version !== 1
  )
    return fail('artifact-corrupt');
  if (
    'modelConfigSha256' in value &&
    (typeof value.modelConfigSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.modelConfigSha256))
  )
    return fail('artifact-config-proof-corrupt');
  const packet = workbenchSourceUpdatePacketSchema.parse(value.packet);
  if (
    !isPlainObject(value.basis) ||
    value.basis.version !== 1 ||
    !isPlainObject(value.basis.project)
  )
    return fail('artifact-source-mismatch');
  const basis = value.basis as unknown as PiNativeChapterSourceBasis;
  if ('annotationIdentities' in value) {
    const identities = value.annotationIdentities;
    if (
      !isPlainObject(identities) ||
      Object.keys(identities).sort().join(',') !== 'subjects,worldSourceSha256' ||
      !isPlainObject(value.basis.world) ||
      basis.world.state !== 'present' ||
      typeof identities.worldSourceSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(identities.worldSourceSha256) ||
      identities.worldSourceSha256 !== basis.world.valueSha256 ||
      !Array.isArray(identities.subjects)
    )
      return fail('artifact-annotation-identities-corrupt');
    const subjects = identities.subjects.map((subject) => annotationSubjectSchema.parse(subject));
    if (new Set(subjects.map((subject) => subject.id)).size !== subjects.length)
      return fail('artifact-annotation-identities-corrupt');
  }
  if (
    nativeSourceHash(basis) !== packet.sourceBasisSha256 ||
    !Array.isArray(value.files) ||
    value.files.length !== packet.selections.length
  )
    return fail('artifact-source-mismatch');
  for (let index = 0; index < value.files.length; index++) {
    const file = value.files[index];
    if (
      !isPlainObject(file) ||
      file.chapterId !== packet.selections[index].chapterId ||
      !isPlainObject(file.source) ||
      file.source.sha256 !== packet.selections[index].rawChapterSha256 ||
      !isPlainObject(file.source.fingerprint)
    )
      return fail('artifact-file-mismatch');
  }
  if (packet.budget === null) {
    if (
      value.modelCapture !== null ||
      value.worldManifest !== null ||
      value.modelConfigSha256 !== undefined
    )
      return fail('artifact-model-mismatch');
  } else {
    const capture = value.modelCapture;
    if (
      !isPlainObject(capture) ||
      capture.projectPath !== packet.projectPath ||
      capture.planId !== packet.budget.planId ||
      capture.ceilingTokens !== packet.budget.ceilingTokens ||
      !isPlainObject(capture.roles) ||
      Object.keys(capture.roles).length !== 1
    )
      return fail('artifact-model-mismatch');
    for (const model of packet.models) {
      const selection = parseNativeConfiguredRole(capture.roles[model.role]);
      if (
        selection.permissionMode !== 'readonly' ||
        (selection.toolCandidates?.length ?? 0) !== 0 ||
        nativeSourceHash(selection) !== model.selectionSha256 ||
        nativeSourceHash(selection.modelRef) !== nativeSourceHash(model.modelRef) ||
        nativeSourceHash(selection.fallbacks) !== nativeSourceHash(model.fallbacks)
      )
        return fail('artifact-model-mismatch');
    }
    if (
      !isPlainObject(value.worldManifest) ||
      value.worldManifest.id !== 'write_world_events' ||
      typeof value.worldManifest.description !== 'string' ||
      !isPlainObject(value.worldManifest.parametersJson)
    )
      return fail('artifact-publication-manifest-mismatch');
  }
  return structuredClone(value) as unknown as NativeSourceUpdateArtifact;
}

/** Exact original native write, binding and map. Safe for a detached read transaction. */
export function readNativeSourceUpdateInTx(
  tx: Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>,
  input: { operation: PiNativeOperationRef; actor: string },
) {
  const { operation } = input;
  const rows = tx.allSync<{ conversation_id: string }>(
    "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND map_kind='oneshot' AND business_id=? LIMIT 2",
    operation.projectPath,
    operation.sessionId,
  );
  if (rows.length !== 1) return fail('map-unavailable');
  const conversationId = rows[0].conversation_id;
  const binding: unknown = JSON.parse(
    tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      conversationId,
      operation.originalRequestId,
    )?.binding_json ?? 'null',
  );
  const submission: unknown = JSON.parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(conversationId),
      operation.originalRequestId,
    )?.record ?? 'null',
  );
  if (
    !isPlainObject(binding) ||
    binding.conversationId !== conversationId ||
    binding.requestId !== operation.originalRequestId ||
    !isPlainObject(binding.authority) ||
    binding.authority.actor !== input.actor ||
    binding.authority.projectPath !== operation.projectPath ||
    !isPlainObject(binding.authority.revisions) ||
    !isPlainObject(submission) ||
    submission.type !== 'write' ||
    !positive(submission.id) ||
    !positive(submission.entry) ||
    submission.requestId !== operation.originalRequestId ||
    String(submission.conversationId) !== conversationId
  )
    return fail('original-unavailable');
  const entry: unknown = JSON.parse(
    tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', submission.entry)
      ?.record ?? 'null',
  );
  if (
    !isPlainObject(entry) ||
    entry.kind !== SOURCE_UPDATE_ACTION_KIND ||
    entry.id !== submission.entry ||
    String(entry.conversationId) !== conversationId
  )
    return fail('original-entry-mismatch');
  const artifact = parseNativeSourceUpdateArtifact(entry.data);
  const packetHash = nativeSourceHash(artifact);
  if (
    artifact.packet.projectPath !== operation.projectPath ||
    binding.authority.revisions[SOURCE_UPDATE_REVISION] !== packetHash ||
    operation.sessionId !== `source-update:${sha(artifact.packet.actionId)}` ||
    operation.originalRequestId !== `${operation.sessionId}:original` ||
    binding.payloadHash !==
      nativeSourceHash({
        type: 'write',
        requestId: operation.originalRequestId,
        entry: { kind: SOURCE_UPDATE_ACTION_KIND, data: nativeSourceJson(artifact) },
      })
  )
    return fail('original-packet-mismatch');
  if (artifact.modelCapture === null && binding.runBudget !== undefined)
    return fail('no-model-budget-forged');
  return { artifact, packetHash, conversationId, binding, entry, submission };
}
