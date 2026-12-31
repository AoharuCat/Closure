import './atlasNativeCoherentArchiveAgent.transport';
import { beforeAll, afterAll, expect, it } from 'vitest';
// Enter through Proof first to cover its Records/nativeOperationTool import cycle.
import { atlasAgentOperationProofSchema } from '../main/atlas/agentOperationProof';
import { decodeAtlasZip, encodeAtlasZip } from '@closure/creative-domains/atlas/archiveCodec';
import { actionSchema, readAtlasInnerTerminalInTx } from '../main/atlas/agentOperationRecords';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { nativeSourceHash } from '../main/runtime/piDurable/nativeOperationTool';
import {
  runOperation,
  operationParams,
  appliedOperation,
  lastOperation,
} from './atlasAgentOperation.support';
import {
  operationFixture,
  closeCoherentFixture,
  coldCoherentFixture,
  archivePreview,
  archiveRecord,
  digest,
  type OperationFixture,
} from './atlasNativeCoherentArchiveAgent.support';

let f: OperationFixture | undefined;
beforeAll(async () => {
  f = await operationFixture();
});
afterAll(() => closeCoherentFixture(f));

it('COHERENT-01 real Archive original survives retained and cold Records reads without borrowing the later AI operation authority', async () => {
  if (!f) throw new Error('TEST registered coherent fixture required');
  const p = await archivePreview(f, 'coherent-import');
  const delivery = await f.native.adoptArchive(p.request, () => p.preview);
  expect(delivery).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
  if (delivery.status !== 'settled')
    throw new Error('TEST actual settled Archive delivery required');
  const stored = archiveRecord(f, p.request.operationId, p.workId),
    event = stored.original.action.event;
  if (event.kind !== 'command' || !event.archive || event.request.kind !== 'edit')
    throw new Error('TEST actual import command original required');
  expect(event.effectProtocol).toBe('native-atlas-archive/1');
  expect(event.request.command.actor).toEqual({ id: f.native.actorId, kind: 'import' });
  expect(event.agent).toBeUndefined();
  expect(event.agentOperation).toBeUndefined();
  expect(event.archive.zipSha256).toBe(digest(p.zip));
  expect(Buffer.from(event.archive.zipBase64, 'base64')).toEqual(Buffer.from(p.zip));
  expect(event.archive.source).toEqual(p.source);
  expect(JSON.parse(stored.occurrence.result_json!)).toEqual(delivery.delivery);
  expect(stored.occurrence.evidence_json).not.toBeNull();
  const evidence = JSON.parse(stored.occurrence.evidence_json!);
  expect(evidence).toEqual({
    kind: 'native-atlas-snapshot',
    version: 1,
    actionHash: stored.actionHash,
    occurrenceKey: stored.leaf.occurrenceKey,
    nextSha256: event.nextSha256,
    receipt: delivery.delivery.receipt,
  });
  const installed = await f.native.read(),
    installedBytes = f.bytes();
  expect(installed.objects.door.extensions).toEqual(p.source.objects.door.extensions);
  expect(installed.maps['archive-map']).toEqual(p.source.maps['archive-map']);
  expect(installed.history.at(-1)?.operationId).toBe(p.request.operationId);

  const expiredPreview = () => {
    throw new Error('TEST retained Archive must not reenter an expired preview');
  };
  expect(await f.native.adoptArchive(p.request, expiredPreview)).toEqual(delivery);
  expect(f.bytes()).toBe(installedBytes);
  expect(archiveRecord(f, p.request.operationId, p.workId)).toEqual(stored);

  await coldCoherentFixture(f);
  expect(archiveRecord(f, p.request.operationId, p.workId)).toEqual(stored);
  expect(await f.native.adoptArchive(p.request, expiredPreview)).toEqual(delivery);
  expect(f.bytes()).toBe(installedBytes);
  expect(archiveRecord(f, p.request.operationId, p.workId)).toEqual(stored);
  const roundtrip = await decodeAtlasZip(
    await encodeAtlasZip(await f.native.read(), {}),
    f.projectId,
  );
  expect(roundtrip.status).toBe('ok');
  if (roundtrip.status !== 'ok')
    throw new Error('TEST actual imported package must remain exportable');
  expect(roundtrip.workspace.objects.door.extensions).toEqual(p.source.objects.door.extensions);

  // Obtain the other lane's real producer, accepted SDK call, grant and terminal.
  // Only the attempted link is changed; no native record/authority is written.
  const ai = await runOperation(
    f,
    'coherent-after-archive',
    await operationParams(f, 'New separately approved AI title'),
    { tool: 'atlas_edit' },
  );
  appliedOperation(f);
  const current = lastOperation(f),
    aiEvent = current.actual.original.action.event;
  if (aiEvent.kind !== 'command' || !aiEvent.agentOperation)
    throw new Error('TEST genuine separately approved AI proof required');
  expect(atlasAgentOperationProofSchema.parse(aiEvent.agentOperation)).toEqual(
    aiEvent.agentOperation,
  );
  expect(current.actual.original.entryId).not.toBe(stored.original.entryId);
  expect(ai.parentWires.at(-1)).toContain(ai.output);
  expect(
    actionSchema.safeParse({
      ...stored.original.action,
      event: { ...event, agentOperation: aiEvent.agentOperation },
    }).success,
  ).toBe(false);
  const borrowed = {
    ...current.link,
    inner: {
      conversationId: stored.original.conversationId,
      actionEntryId: stored.original.entryId,
      innerOccurrenceKey: stored.leaf.occurrenceKey,
    },
    actionHash: nativeSourceHash(stored.original.action),
  };
  withNativeReadonlySnapshot(f.root, (tx) => {
    expect(() => readAtlasInnerTerminalInTx(tx, current.producer, borrowed)).toThrow(
      new Error('native-atlas-link-mismatch'),
    );
  });
  expect(archiveRecord(f, p.request.operationId, p.workId)).toEqual(stored);
  expect((await f.native.read()).objects.door.title).toBe('New separately approved AI title');
}, 120_000);
