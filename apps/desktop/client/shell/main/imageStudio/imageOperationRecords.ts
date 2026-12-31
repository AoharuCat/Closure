import { existsSync } from 'node:fs';
import path from 'node:path';
import { type ImageOperationHandle } from '@closure/shared-contracts';
import {
  IMAGE_OPERATION_KIND,
  imageOperationHandleSchema,
  imageOperationStartSchema,
} from '@closure/shared-contracts/server';
import type { StudioImageOperationHistory } from '@closure/shared-contracts/contracts/image-studio';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { assertProjectRestoreAdmissionOpen } from '@closure/storage-engine/fs/projectWriteLock';
import type { ImageOperationCaller } from './imageOperation';
import type { ImageActionArtifact } from '@closure/media-research/imageStudio/imageOperationProjection';
import { loadStudioState } from '@closure/media-research/imageStudio/store';

interface ImageRecordOwner {
  actor: string;
  projectPath: string;
  novelId: string;
  registryId: string;
}

/** The same original/binding proof is used by live operations and readonly discovery. */
export function readImageActionRecord(
  tx: BetterSqliteTransactionContext,
  record: string,
  handle: ImageOperationHandle,
  owner: ImageRecordOwner,
): ImageActionArtifact {
  const entry = JSON.parse(record) as { kind: string; data: ImageActionArtifact };
  const artifact = entry.data;
  if (
    entry.kind !== IMAGE_OPERATION_KIND ||
    artifact.version !== 1 ||
    artifact.packet.purpose !== 'image-operation' ||
    artifact.packet.projectPath !== owner.projectPath ||
    artifact.packet.projectId !== owner.novelId ||
    artifact.packet.registryId !== owner.registryId ||
    artifact.packet.operationId !== handle.operationId
  ) {
    throw new Error('image-operation-native-owner-mismatch');
  }
  const requestId = `${handle.operationId}:${artifact.packet.actionId}`;
  const row = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    handle.conversationId,
    requestId,
  );
  const binding = row
    ? (JSON.parse(row.binding_json) as {
        payloadHash: string;
        authority: {
          actor: string;
          projectPath: string;
          role: string;
          revisions: Record<string, string>;
        };
      })
    : undefined;
  if (
    !binding ||
    binding.authority.actor !== owner.actor ||
    binding.authority.projectPath !== owner.projectPath ||
    binding.authority.role !== 'image-operation' ||
    binding.authority.revisions[IMAGE_OPERATION_KIND] !== nativeSourceHash(artifact) ||
    binding.payloadHash !==
      nativeSourceHash({
        type: 'write',
        requestId,
        entry: { kind: IMAGE_OPERATION_KIND, data: artifact },
      })
  ) {
    throw new Error('image-operation-native-binding-mismatch');
  }
  return artifact;
}

/** Existing native records only. Opening this readonly snapshot creates no runtime, lease or task. */
export function readStudioImageOperationHistory(
  caller: ImageOperationCaller,
): StudioImageOperationHistory {
  const { capture, studio } = caller,
    projectPath = capture.projectPath;
  const assertCurrent = () => {
    capture.assertCurrent();
    studio.assertCurrent();
    assertProjectRestoreAdmissionOpen(projectPath);
  };
  assertCurrent();
  if (
    !existsSync(path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'))
  ) {
    return { entries: [], hasMore: false };
  }
  const state = loadStudioState(studio).state;
  const owner = {
    actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
    projectPath,
    novelId: studio.novelId,
    registryId: studio.registryId,
  };
  const result = withNativeReadonlySnapshot(projectPath, (tx) => {
    const rows = tx.allSync<{ record: string; conversation_id: number }>(
      `SELECT record,conversation_id FROM entries WHERE json_extract(record,'$.kind')=?
       AND json_extract(record,'$.data.event.kind')='start'
       AND json_extract(record,'$.data.packet.actionId')=json_extract(record,'$.data.packet.operationId')
       AND json_extract(record,'$.data.packet.projectId')=? AND json_extract(record,'$.data.packet.registryId')=?
       AND json_extract(record,'$.data.packet.projectPath')=? ORDER BY id DESC LIMIT 51`,
      IMAGE_OPERATION_KIND,
      studio.novelId,
      studio.registryId,
      projectPath,
    );
    return {
      entries: rows.slice(0, 50).map((row) => {
        const parsed = JSON.parse(row.record) as { data: ImageActionArtifact };
        const handle = imageOperationHandleSchema.parse({
          conversationId: String(row.conversation_id),
          operationId: parsed.data.packet.operationId,
        });
        const original = readImageActionRecord(tx, row.record, handle, owner);
        if (original.event.kind !== 'start')
          throw new Error('image-operation-original-unavailable');
        const start = imageOperationStartSchema.parse(original.event.input);
        const context = state.versionContexts?.[start.workVersionId];
        return { handle, start, contextSourceId: context?.sourceId ?? null };
      }),
      hasMore: rows.length > 50,
    };
  });
  assertCurrent();
  return result;
}
