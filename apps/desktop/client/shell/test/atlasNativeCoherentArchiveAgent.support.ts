import './atlasNativeCoherentArchiveAgent.transport';
import { createHash } from 'node:crypto';
import { expect } from 'vitest';
import { applyAtlasCommand, makeAtlasCommand } from '@closure/shared-contracts/atlas';
import { encodeAtlasZip, decodeAtlasZip } from '@closure/creative-domains/atlas/archiveCodec';
import type { AtlasArchivePreview, AtlasArchiveRequest } from '../main/atlas/archiveAdoption';
import {
  ATLAS_ACTION_KIND,
  atlasInnerLeaf,
  readAtlasOriginalRecord,
  readAtlasBoundOccurrence,
} from '../main/atlas/agentOperationRecords';
import { nativeSourceHash } from '../main/runtime/piDurable/nativeOperationTool';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import {
  operationFixture,
  closeOperationFixture,
  type OperationFixture,
} from './atlasAgentOperation.support';

// Reuse the frozen registered-project / real author-answer / SDK fixture.
// The inherited cleanup restores mocks before its best-effort registry close.
// Join the raw physical owner first; on failure leave its files and mocks intact.
export { operationFixture };
export type { OperationFixture };
export async function closeCoherentFixture(f: OperationFixture | undefined) {
  if (!f) return;
  await f.host.close();
  await closeOperationFixture();
}
export async function coldCoherentFixture(f: OperationFixture) {
  await f.host.close();
  await f.cold();
}
export const digest = (value: Uint8Array | string) =>
  createHash('sha256').update(value).digest('hex');

/** Enter at Main's decoded-preview boundary using the actual ZIP codec.
 * File-picker UI and image decoding are outside these composition regressions;
 * this package has no image entries and needs no additional controlled seam. */
export async function archivePreview(f: OperationFixture, operationId: string) {
  const authored = await f.native.openAuthoredRead();
  const workspace = authored.workspace;
  const edited = applyAtlasCommand(
    workspace,
    makeAtlasCommand(
      workspace,
      {
        projectId: f.projectId,
        operationId: `package-${operationId}`,
        actor: { id: f.native.actorId, kind: 'author' },
      },
      [
        {
          op: 'put',
          collection: 'frames',
          id: 'archive-frame',
          value: {
            frameId: 'archive-frame',
            domainId: 'inn',
            version: 0,
            spaceKind: 'schematic',
            unit: null,
            precision: 'original decimal text',
          },
        },
        {
          op: 'put',
          collection: 'maps',
          id: 'archive-map',
          value: {
            mapId: 'archive-map',
            domainId: 'inn',
            frameId: 'archive-frame',
            title: '归档旅馆',
            version: 0,
            viewKind: 'region',
            submapLinks: [],
          },
        },
        {
          op: 'put',
          collection: 'objects',
          id: 'door',
          value: {
            ...workspace.objects.door,
            title: '归档后门',
            frameId: 'archive-frame',
            extensions: [
              {
                namespace: 'example:coherent-archive',
                schemaVersion: 1,
                payload: {
                  exact: '12345678901234567890.000000000000000001',
                  labels: ['后门', '楼梯'],
                },
              },
            ],
          },
        },
      ],
    ),
  );
  expect(edited.receipt.status).toBe('applied');
  const zip = await encodeAtlasZip(edited.workspace, {});
  const decoded = await decodeAtlasZip(zip, f.projectId);
  expect(decoded.status).toBe('ok');
  if (decoded.status !== 'ok') throw new Error('TEST actual coherent ZIP must decode successfully');
  const previewId = `preview-${operationId}`;
  const preview: AtlasArchivePreview = {
    previewId,
    capture: {
      projectPath: f.root,
      projectId: f.projectId,
      workId: authored.workId,
      assertCurrent() {
        f.capture.assertCurrent();
        authored.assertSourcesCurrent();
      },
    },
    archive: { status: 'validated', originalZip: zip, decoded },
  };
  const request: AtlasArchiveRequest = {
    operationId,
    previewId,
    baseRevision: workspace.revision,
    mapping: { kind: 'same-project', sourceRevision: decoded.workspace.revision },
  };
  return { preview, request, zip, source: decoded.workspace, workId: authored.workId };
}

/** Real original, binding, current authority, decision and receipt observations.
 * No row, proof, approval or authority is created by this reader. */
export function archiveRecord(f: OperationFixture, operationId: string, workId: string) {
  return withNativeReadonlySnapshot(f.root, (tx) => {
    const entries = tx.allSync<{ id: number; record: string }>(
      `SELECT id,record FROM entries WHERE json_extract(record,'$.kind')=?
       AND json_extract(record,'$.data.packet.operationId')=? ORDER BY id`,
      ATLAS_ACTION_KIND,
      operationId,
    );
    expect(entries).toHaveLength(1);
    const identity = {
      actor: f.native.actorId,
      projectPath: f.root,
      projectId: f.projectId,
      workId,
    };
    const original = readAtlasOriginalRecord(tx, identity, entries[0].id);
    const leaf = atlasInnerLeaf(original),
      occurrence = readAtlasBoundOccurrence(tx, original, identity);
    if (!occurrence) throw new Error('TEST actual Archive native receipt required');
    const bindings = tx.allSync<{
      binding_json: string;
      payload_hash: string;
      created_at_ms: number;
    }>(
      'SELECT binding_json,payload_hash,created_at_ms FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      original.conversationId,
      operationId,
    );
    const submissions = tx.allSync<{ record: string }>(
      'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(original.conversationId),
      operationId,
    );
    const authorities = tx.allSync<Record<string, unknown>>(
      `SELECT * FROM closure_pi_authority WHERE (scope='conversation' AND scope_id=?)
       OR (scope='session' AND scope_id=?) ORDER BY scope,scope_id`,
      original.conversationId,
      leaf.sessionId,
    );
    const decisions = tx.allSync<Record<string, unknown>>(
      "SELECT * FROM closure_pi_decisions WHERE scope='session' AND scope_id=? AND tool_id='atlas_author_command' ORDER BY decision_id",
      leaf.sessionId,
    );
    expect(bindings).toHaveLength(1);
    expect(submissions).toHaveLength(1);
    expect(authorities).toHaveLength(2);
    expect(decisions).toHaveLength(1);
    const binding = JSON.parse(bindings[0].binding_json) as {
      payloadHash: string;
      authority: unknown;
      createdAtMs: number;
    };
    const payloadHash = nativeSourceHash({
      type: 'write',
      requestId: operationId,
      entry: { kind: ATLAS_ACTION_KIND, data: original.action },
    });
    expect(bindings[0].payload_hash).toBe(payloadHash);
    expect(binding.payloadHash).toBe(payloadHash);
    expect(binding.createdAtMs).toBe(bindings[0].created_at_ms);
    expect(binding.authority).toEqual(original.authority);
    expect(original.authority.permissions).toEqual(['discussion']);
    expect(original.authority).not.toHaveProperty('runBudget');
    expect(occurrence.params_hash).toBe(nativeSourceHash(original.action));
    expect(occurrence.status).toBe('confirmed');
    return {
      entries,
      original,
      leaf,
      occurrence,
      bindings,
      submissions,
      authorities,
      decisions,
      bindingHash: nativeSourceHash(binding),
      actionHash: nativeSourceHash(original.action),
    };
  });
}
