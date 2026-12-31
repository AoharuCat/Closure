import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { onFieldEdited, saveProject } from '../main/sync';
import { assetCardsSchema, projectDocumentSchema } from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  applyAtlasCommand,
  makeAtlasCommand,
  readAtlasDocument,
  serializeAtlasDocument,
  type AtlasDelta,
  type AtlasWorkspace,
  type SpatialObject,
} from '@closure/shared-contracts/atlas';
import { fixture, domain } from './atlasLocationLifecycleCold.fixture';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { readNativeChapterProjectDocumentWithSha } from '../main/runtime/nativeChapterSourceReceipt';
import { nativeSourceHash } from '../main/runtime/piDurable/nativeOperationTool';
import { readAtlasBindingCatalog } from '../main/atlas/bindingTargets';
import {
  inspectAtlasLocationReferences,
  type AtlasLocationLifecycleRequest,
} from '../main/atlas/locationLifecycle';
import {
  installAtlasNativeHost,
  type AtlasLocationLifecycleDelivery,
} from '../main/atlas/nativeActions';
import { resolveProjectWorkIdentity } from '../main/fs/sourceObserver';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { PiAdmissionAuthorityError } from '@closure/pi-runtime-host/runtime/piDurable/authority';

type Fixture = Awaited<ReturnType<typeof fixture>>;
const card = (id: string, name = id) =>
  assetCardsSchema.parse([
    { id, name, type: 'location', status: 'active', basics: { aliases: ['Harbor'] } },
  ])[0];
const signal = () => new AbortController().signal;
const doc = (f: Fixture) => readNativeChapterProjectDocumentWithSha(f.root);
const cards = (f: Fixture) => assetCardsSchema.parse(doc(f).doc.asset_cards ?? []);
function workspace(f: Fixture): AtlasWorkspace {
  const read = readAtlasDocument(f.bytes(), f.projectId);
  if (read.status !== 'ok') throw new Error('fixture Atlas unreadable');
  return read.workspace;
}
const object = (id: string, locationId?: string): SpatialObject => ({
  objectId: id,
  version: 0,
  title: id,
  kind: 'landmark',
  domainId: 'world',
  frameId: 'frame',
  geometry: { type: 'point', point: { x: 1, y: 2 } },
  sourceRefs: [],
  adoption: 'adopted',
  authored: true,
  ...(locationId ? { locationId } : {}),
});
async function seed(
  f: Fixture,
  deltas: AtlasDelta[] = [
    { op: 'put', collection: 'objects', id: 'place', value: object('place') },
  ],
) {
  const read = await f.host.read();
  const command = makeAtlasCommand(
    read,
    {
      operationId: randomUUID(),
      projectId: f.projectId,
      actor: { id: f.authorId, kind: 'author' },
    },
    [
      { op: 'put', collection: 'domains', id: 'world', value: domain() },
      {
        op: 'put',
        collection: 'frames',
        id: 'frame',
        value: {
          frameId: 'frame',
          domainId: 'world',
          version: 0,
          spaceKind: 'schematic',
          unit: null,
          precision: 'schematic',
        },
      },
      ...deltas,
    ],
  );
  const result = await f.host.execute({ kind: 'edit', command });
  expect(result.status).toBe('settled');
  if (result.status !== 'settled') throw new Error(result.reason);
  expect(result.delivery.receipt.status).toBe('applied');
}
async function authorCards(f: Fixture, values: unknown[]) {
  await withProjectLock(f.root, () =>
    onFieldEdited(f.root, 'asset_cards', assetCardsSchema.parse(values), { source: 'user' }),
  );
}
async function basis(f: Fixture, operationId: string = randomUUID()) {
  const read = await f.host.openAuthoredRead();
  return { operationId, source: read.source, baseRevision: read.workspace.revision };
}
async function createInput(
  f: Fixture,
  operationId: string = randomUUID(),
): Promise<AtlasLocationLifecycleRequest> {
  return {
    ...(await basis(f, operationId)),
    kind: 'create-bind',
    card: card('created'),
    objectId: 'place',
    bindingId: 'created-binding',
    relationKind: 'located-at',
  };
}
function confirmed(result: AtlasLocationLifecycleDelivery) {
  expect(result.status).toBe('settled');
  expect(result.card).toBeTruthy();
  if (result.status !== 'settled' || !result.card) throw new Error(JSON.stringify(result));
  return result.card;
}
function nativeRows(f: Fixture, toolId: string) {
  return f.runtime.adapter.transactionSync((tx) =>
    tx.allSync<{
      status: string;
      evidence_json: string;
      result_json: string;
      params_hash: string;
      manifest_revision: string;
      authority_json: string;
    }>(
      'SELECT status,evidence_json,result_json,params_hash,manifest_revision,authority_json FROM closure_pi_occurrences WHERE tool_id=?',
      toolId,
    ),
  );
}
function onceCardConfirmed(f: Fixture, effect: () => void) {
  let done = false;
  f.runtime.adapter.appendBeforeCommitHook((tx) => {
    if (
      done ||
      !tx.getSync(
        "SELECT 1 FROM closure_pi_occurrences WHERE tool_id='atlas_location_card' AND status='confirmed' LIMIT 1",
      )
    )
      return;
    done = true;
    effect();
  });
  return () => done;
}
/** An external file writer is deliberately outside the application's FIFO. Its
 * valid Atlas edit is not presented as a native application receipt. */
function externalMapEdit(f: Fixture, title = 'external map edit') {
  const current = workspace(f),
    before = current.objects.place;
  const command = makeAtlasCommand(
    current,
    {
      operationId: randomUUID(),
      projectId: f.projectId,
      actor: { id: f.authorId, kind: 'author' },
    },
    [{ op: 'put', collection: 'objects', id: 'place', value: { ...before, title } }],
  );
  const result = applyAtlasCommand(current, command);
  expect(result.receipt.status).toBe('applied');
  atomicWriteFileSync(f.atlasPath, serializeAtlasDocument(result.workspace), 'utf8');
}
function genericAuthorEdit(f: Fixture, operationId: string, title = operationId) {
  const current = workspace(f);
  return {
    kind: 'edit' as const,
    command: makeAtlasCommand(
      current,
      { operationId, projectId: f.projectId, actor: { id: f.authorId, kind: 'author' } },
      [
        {
          op: 'put',
          collection: 'objects',
          id: 'place',
          value: { ...current.objects.place, title },
        },
      ],
    ),
  };
}
/** Roll back one exact native stage write as a typed domain refusal.
 * Generic hook errors intentionally latch admission and are a different fault. */
function throwOnceAtStatus(
  f: Fixture,
  toolId: string,
  status: string,
  evidenceKind?: string,
  operationId?: string,
) {
  let thrown = false;
  f.runtime.adapter.appendBeforeCommitHook((tx: BetterSqliteTransactionContext) => {
    if (thrown) return;
    const row = tx.getSync<{ evidence_json: string }>(
      `SELECT evidence_json FROM closure_pi_occurrences WHERE tool_id=? AND status=?
      AND (? IS NULL OR json_extract(result_json,'$.receipt.operationId')=?)`,
      toolId,
      status,
      operationId ?? null,
      operationId ?? null,
    );
    if (!row || (evidenceKind && JSON.parse(row.evidence_json ?? 'null')?.kind !== evidenceKind))
      return;
    thrown = true;
    throw new PiAdmissionAuthorityError(
      'policy-denied',
      `injected rollback-only location stage refusal:${toolId}:${status}`,
    );
  });
  return () => thrown;
}

it('LOCATION-NATIVE-01 create bind retains one genuine original two approved leaves source transition and cold replay without duplicate card', async () => {
  const f = await fixture();
  await seed(f);
  const oldRead = await f.host.openAuthoredRead(),
    request = await createInput(f, 'native-create-bind');
  const result = await f.host.locationLifecycle(request),
    receipt = confirmed(result);
  expect(receipt.beforeSource).toEqual(request.source);
  expect(receipt.afterSource).toEqual(doc(f).source);
  expect(nativeSourceHash(receipt.beforeSource)).not.toBe(nativeSourceHash(receipt.afterSource));
  expect(receipt.mutation.targets.map((target) => target.kind)).toContain('project-document');
  expect(cards(f).map((card) => card.id)).toEqual(['created']);
  expect(workspace(f).objects.place.locationId).toBe('created');
  const choice = (
    await readAtlasBindingCatalog(await f.host.openAuthoredRead(), signal())
  ).items.find((item) => item.id === 'created')!;
  expect(workspace(f).bindings['created-binding'].target).toEqual(choice.ref);
  await expect(oldRead.assertCurrent()).rejects.toThrow('project-source-changed');
  for (const tool of ['atlas_location_card', 'atlas_location_map']) {
    const rows = nativeRows(f, tool);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('confirmed');
    expect(JSON.parse(rows[0].authority_json).permissions).toEqual([`tool:${tool}`]);
  }
  const original = f.runtime.adapter.transactionSync((tx) =>
    tx.allSync<{ id: number; record: string }>(
      "SELECT id,record FROM entries WHERE json_extract(record,'$.data.event.kind')='location-lifecycle'",
    ),
  );
  expect(original).toHaveLength(1);
  expect(JSON.parse(original[0].record).data.event.card.actions).toEqual([
    { op: 'add_card', card: card('created') },
  ]);
  const yaml = readFileSync(path.join(f.root, 'project.yaml')),
    atlas = f.bytes();
  await f.cold();
  expect(await f.host.locationLifecycle(request)).toEqual(result);
  expect(await f.host.reconcileLocationLifecycle(request.operationId)).toEqual(result);
  expect(readFileSync(path.join(f.root, 'project.yaml'))).toEqual(yaml);
  expect(f.bytes()).toBe(atlas);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-02 confirmed card stale map resumes only through new author input with same correlation and receipt and preserves later usage', async () => {
  const f = await fixture();
  await seed(f);
  const changed = onceCardConfirmed(f, () => externalMapEdit(f));
  const request = await createInput(f, 'pending-create'),
    result = await f.host.locationLifecycle(request);
  expect(changed()).toBe(true);
  expect(result.status).toBe('pending_external');
  expect(result.card).toBeTruthy();
  expect(workspace(f).objects.place.locationId).toBeUndefined();
  const before = doc(f).source;
  await f.cold();
  expect((await f.host.locationLifecycle(request)).status).toBe('pending_external');
  const selected = await f.host.openAuthoredRead();
  const use = makeAtlasCommand(
    selected.workspace,
    {
      operationId: randomUUID(),
      projectId: f.projectId,
      actor: { id: f.authorId, kind: 'author' },
    },
    [{ op: 'put', collection: 'objects', id: 'later-use', value: object('later-use', 'created') }],
  );
  expect((await f.host.execute({ kind: 'edit', command: use })).status).toBe('settled');
  const resumed = await f.host.locationLifecycle({
    ...(await basis(f, 'explicit-resume')),
    kind: 'resume',
    previousOperationId: request.operationId,
    cardReceiptId: result.card!.receiptId,
  });
  confirmed(resumed);
  expect(resumed.correlationId).toBe(request.operationId);
  expect(resumed.card).toEqual(result.card);
  expect(cards(f)).toHaveLength(1);
  expect(doc(f).source).toEqual(before);
  expect(nativeRows(f, 'atlas_location_card')).toHaveLength(1);
  expect(workspace(f).objects.place.title).toBe('external map edit');
  expect(workspace(f).objects['later-use'].locationId).toBe('created');
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-03 unknown card attempt never uses card equality as receipt and blocks replay map and cold resume', async () => {
  const f = await fixture();
  await seed(f);
  const gap = throwOnceAtStatus(
    f,
    'atlas_location_card',
    'dispatching',
    'native-atlas-location-card-observed',
  );
  const request = await createInput(f),
    result = await f.host.locationLifecycle(request);
  expect(gap()).toBe(true);
  expect(result.status).toBe('unknown');
  expect(result.card).toBeNull();
  expect(cards(f).map((card) => card.id)).toEqual(['created']);
  expect(nativeRows(f, 'atlas_location_map')).toHaveLength(0);
  const actual = doc(f).source;
  await f.cold();
  expect((await f.host.locationLifecycle(request)).status).toBe('unknown');
  expect((await f.host.reconcileLocationLifecycle(request.operationId)).status).toBe('unknown');
  await expect(
    f.host.locationLifecycle({
      ...(await basis(f)),
      kind: 'resume',
      previousOperationId: request.operationId,
      cardReceiptId: 'invented',
    }),
  ).rejects.toThrow('location-confirmed-card-required');
  expect(doc(f).source).toEqual(actual);
  expect(cards(f)).toHaveLength(1);
  expect(nativeRows(f, 'atlas_location_map')).toHaveLength(0);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-04 actual observed card evidence survives confirmation commit failure and cold reconciliation permits explicit resume', async () => {
  const f = await fixture();
  await seed(f);
  const gap = throwOnceAtStatus(f, 'atlas_location_card', 'confirmed');
  const request = await createInput(f),
    result = await f.host.locationLifecycle(request);
  expect(gap()).toBe(true);
  expect(result.status).toBe('unknown');
  const actual = doc(f).source;
  await f.cold();
  const reconciled = await f.host.reconcileLocationLifecycle(request.operationId);
  expect(reconciled.status).toBe('pending_external');
  if (reconciled.status === 'not-found' || !reconciled.card)
    throw new Error('genuine card receipt missing');
  expect(reconciled.card.afterSource).toEqual(actual);
  const resumed = await f.host.locationLifecycle({
    ...(await basis(f)),
    kind: 'resume',
    previousOperationId: request.operationId,
    cardReceiptId: reconciled.card.receiptId,
  });
  confirmed(resumed);
  expect(doc(f).source).toEqual(actual);
  expect(cards(f)).toHaveLength(1);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-05 installed map receipt survives native settlement gap and cold reconciliation confirms only the exact retained plan', async () => {
  const f = await fixture();
  await seed(f);
  const gap = throwOnceAtStatus(f, 'atlas_location_map', 'confirmed');
  const request = await createInput(f),
    result = await f.host.locationLifecycle(request);
  expect(gap()).toBe(true);
  expect(result.status).toBe('unknown');
  expect(result.card).toBeTruthy();
  expect(workspace(f).objects.place.locationId).toBe('created');
  const yaml = doc(f).source,
    atlas = f.bytes();
  await f.cold();
  const reconciled = await f.host.reconcileLocationLifecycle(request.operationId);
  expect(reconciled.status).toBe('settled');
  expect(doc(f).source).toEqual(yaml);
  expect(f.bytes()).toBe(atlas);
  expect((await f.host.locationLifecycle(request)).status).toBe('settled');
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-06 explicit canonical merge changes both local representations and preserves survivor unrelated relationships and foreign work refs', async () => {
  const f = await fixture();
  const survivor = { ...card('survivor'), details: { body: 'keep survivor body' } },
    other = card('other');
  await authorCards(f, [card('old'), survivor, other]);
  const originalCatalog = await readAtlasBindingCatalog(await f.host.openAuthoredRead(), signal());
  const target = originalCatalog.items.find((item) => item.id === 'old')!.ref,
    foreign = structuredClone(target);
  const payload = foreign.payload as { source: { work: { registryId: string; workId: string } } };
  payload.source.work.registryId = '99999';
  payload.source.work.workId = 'foreign-work';
  await seed(f, [
    { op: 'put', collection: 'objects', id: 'place', value: object('place', 'old') },
    { op: 'put', collection: 'objects', id: 'other-place', value: object('other-place', 'other') },
    {
      op: 'put',
      collection: 'bindings',
      id: 'local',
      value: {
        bindingId: 'local',
        version: 0,
        objectId: 'place',
        targetKind: 'location',
        target,
        relationKind: 'origin',
      },
    },
    {
      op: 'put',
      collection: 'bindings',
      id: 'foreign',
      value: {
        bindingId: 'foreign',
        version: 0,
        objectId: 'place',
        targetKind: 'location',
        target: foreign,
        relationKind: 'visited',
      },
    },
  ]);
  const previous = workspace(f),
    unrelated = doc(f).doc.creative_brief;
  const request: AtlasLocationLifecycleRequest = {
    ...(await basis(f)),
    kind: 'merge',
    oldId: 'old',
    survivorId: 'survivor',
  };
  const result = await f.host.locationLifecycle(request);
  confirmed(result);
  expect(cards(f)).toEqual([survivor, other]);
  expect(doc(f).doc.creative_brief).toEqual(unrelated);
  const after = workspace(f),
    current = (await readAtlasBindingCatalog(await f.host.openAuthoredRead(), signal())).items.find(
      (item) => item.id === 'survivor',
    )!;
  expect(after.objects.place.locationId).toBe('survivor');
  expect(after.bindings.local.target).toEqual(current.ref);
  expect(after.bindings.local.relationKind).toBe('origin');
  expect(after.bindings.foreign).toEqual(previous.bindings.foreign);
  expect(after.objects['other-place']).toEqual(previous.objects['other-place']);
  await f.cold();
  expect((await f.host.locationLifecycle(request)).status).toBe('settled');
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-07 merge card phase with map conflict retains old map relationships until explicitly selected resume', async () => {
  const f = await fixture();
  await authorCards(f, [card('old'), card('survivor')]);
  await seed(f, [{ op: 'put', collection: 'objects', id: 'place', value: object('place', 'old') }]);
  onceCardConfirmed(f, () => externalMapEdit(f, 'keep concurrent title'));
  const request: AtlasLocationLifecycleRequest = {
    ...(await basis(f)),
    kind: 'merge',
    oldId: 'old',
    survivorId: 'survivor',
  };
  const result = await f.host.locationLifecycle(request);
  expect(result.status).toBe('pending_external');
  expect(cards(f).map((card) => card.id)).toEqual(['survivor']);
  expect(workspace(f).objects.place.locationId).toBe('old');
  const source = doc(f).source;
  const resumed = await f.host.locationLifecycle({
    ...(await basis(f)),
    kind: 'resume',
    previousOperationId: request.operationId,
    cardReceiptId: result.card!.receiptId,
  });
  confirmed(resumed);
  expect(workspace(f).objects.place.locationId).toBe('survivor');
  expect(workspace(f).objects.place.title).toBe('keep concurrent title');
  expect(doc(f).source).toEqual(source);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-08 delete preserves dangling map identities and exact native receipt restore requalifies original ID rather than same name', async () => {
  const f = await fixture(),
    original = { ...card('original', 'Twin Harbor'), details: { body: 'exact original card' } };
  await authorCards(f, [original]);
  const ref = (await readAtlasBindingCatalog(await f.host.openAuthoredRead(), signal())).items[0]
    .ref;
  await seed(f, [
    { op: 'put', collection: 'objects', id: 'place', value: object('place', original.id) },
    {
      op: 'put',
      collection: 'bindings',
      id: 'original-binding',
      value: {
        bindingId: 'original-binding',
        version: 0,
        objectId: 'place',
        targetKind: 'location',
        target: ref,
        relationKind: 'located-at',
      },
    },
  ]);
  const beforeMap = f.bytes(),
    deletion: AtlasLocationLifecycleRequest = {
      ...(await basis(f)),
      kind: 'delete',
      locationId: original.id,
    };
  const deleted = await f.host.locationLifecycle(deletion),
    receipt = confirmed(deleted);
  expect(f.bytes()).toBe(beforeMap);
  expect(cards(f)).toEqual([]);
  const dangling = await inspectAtlasLocationReferences(await f.host.openAuthoredRead(), signal());
  expect(dangling.references).toMatchObject([
    {
      locationId: original.id,
      status: 'unavailable',
      objectIds: ['place'],
      bindingIds: ['original-binding'],
    },
  ]);
  const sameName = card('different-id', 'Twin Harbor');
  await authorCards(f, [sameName]);
  await f.cold();
  const restored = await f.host.locationLifecycle({
    ...(await basis(f)),
    kind: 'restore',
    deleteOperationId: deletion.operationId,
    deleteReceiptId: receipt.receiptId,
  });
  confirmed(restored);
  expect(cards(f)).toEqual([sameName, original]);
  const available = await inspectAtlasLocationReferences(await f.host.openAuthoredRead(), signal());
  expect(available.references[0].status).toBe('available');
  expect(workspace(f).objects.place.locationId).toBe(original.id);
  const current = (
    await readAtlasBindingCatalog(await f.host.openAuthoredRead(), signal())
  ).items.find((item) => item.id === original.id)!;
  expect(workspace(f).bindings['original-binding'].target).toEqual(current.ref);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-09 restore rejects original ID reuse and invented delete receipt without modifying current card or unrelated data', async () => {
  const f = await fixture();
  await authorCards(f, [card('original')]);
  await seed(f);
  const deletion: AtlasLocationLifecycleRequest = {
    ...(await basis(f)),
    kind: 'delete',
    locationId: 'original',
  };
  const receipt = confirmed(await f.host.locationLifecycle(deletion));
  await authorCards(f, [{ ...card('original'), details: { body: 'later owner content' } }]);
  const before = readFileSync(path.join(f.root, 'project.yaml')),
    atlas = f.bytes();
  await expect(
    f.host.locationLifecycle({
      ...(await basis(f)),
      kind: 'restore',
      deleteOperationId: deletion.operationId,
      deleteReceiptId: receipt.receiptId,
    }),
  ).rejects.toThrow('location-id-in-use');
  await expect(
    f.host.locationLifecycle({
      ...(await basis(f)),
      kind: 'restore',
      deleteOperationId: deletion.operationId,
      deleteReceiptId: 'invented',
    }),
  ).rejects.toThrow('location-delete-receipt-required');
  expect(readFileSync(path.join(f.root, 'project.yaml'))).toEqual(before);
  expect(f.bytes()).toBe(atlas);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-10 actual unrelated source transition after confirmed card requires explicit resume and never weakens ordinary exact source guard', async () => {
  const f = await fixture();
  await seed(f);
  const read = await f.host.openAuthoredRead();
  onceCardConfirmed(f, () =>
    onFieldEdited(f.root, 'asset_cards', [...cards(f), card('unrelated')], {
      source: 'user',
      reason: 'independent author input',
    }),
  );
  const request = await createInput(f),
    result = await f.host.locationLifecycle(request);
  expect(result.status).toBe('pending_external');
  expect(result.card).toBeTruthy();
  expect(nativeSourceHash(doc(f).source)).not.toBe(nativeSourceHash(result.card!.afterSource));
  await expect(read.assertCurrent()).rejects.toThrow('project-source-changed');
  const before = doc(f).source;
  const resumed = await f.host.locationLifecycle({
    ...(await basis(f)),
    kind: 'resume',
    previousOperationId: request.operationId,
    cardReceiptId: result.card!.receiptId,
  });
  confirmed(resumed);
  expect(doc(f).source).toEqual(before);
  expect(cards(f).map((card) => card.id)).toEqual(['created', 'unrelated']);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-11 late cancel retains confirmed card and selected native map resume never repeats canonical write', async () => {
  const f = await fixture();
  await seed(f);
  const cancel = new AbortController();
  onceCardConfirmed(f, () => cancel.abort(new Error('author cancelled after real card effect')));
  const request = await createInput(f),
    result = await f.host.locationLifecycle(request, { signal: cancel.signal });
  expect(result.status).toBe('pending_external');
  expect(result.card).toBeTruthy();
  expect(nativeRows(f, 'atlas_location_card')[0].status).toBe('confirmed');
  const before = doc(f).source;
  const resumed = await f.host.locationLifecycle({
    ...(await basis(f)),
    kind: 'resume',
    previousOperationId: request.operationId,
    cardReceiptId: result.card!.receiptId,
  });
  confirmed(resumed);
  expect(doc(f).source).toEqual(before);
  expect(cards(f)).toHaveLength(1);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-12 actual canonical writer lock and stale author basis refuse before any new card effect', async () => {
  const f = await fixture();
  await seed(f);
  const stale = await createInput(f);
  await authorCards(f, [card('unrelated')]);
  await expect(f.host.locationLifecycle(stale)).rejects.toThrow('project-source-changed');
  await withProjectLock(f.root, () => {
    const current = projectDocumentSchema.parse(doc(f).doc);
    current.field_metadata!.asset_cards!.locked = true;
    saveProject(f.root, current);
  });
  const before = doc(f).source;
  await expect(f.host.locationLifecycle(await createInput(f))).rejects.toThrow(
    'location-field-locked',
  );
  expect(doc(f).source).toEqual(before);
  expect(cards(f).map((card) => card.id)).toEqual(['unrelated']);
  expect(nativeRows(f, 'atlas_location_card')).toHaveLength(0);
  expect(nativeRows(f, 'atlas_location_map')).toHaveLength(0);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-13 late cancel after actual native map confirmation preserves both confirmed stage outcomes', async () => {
  const f = await fixture();
  await seed(f);
  const cancel = new AbortController();
  let cancelled = false;
  f.runtime.adapter.appendBeforeCommitHook((tx) => {
    if (
      cancelled ||
      !tx.getSync(
        "SELECT 1 FROM closure_pi_occurrences WHERE tool_id='atlas_location_map' AND status='confirmed' LIMIT 1",
      )
    )
      return;
    cancelled = true;
    cancel.abort(new Error('late cancellation after actual map confirmation'));
  });
  const request = await createInput(f),
    result = await f.host.locationLifecycle(request, { signal: cancel.signal });
  expect(cancelled).toBe(true);
  confirmed(result);
  expect(result.map?.receipt.status).toBe('applied');
  expect(nativeRows(f, 'atlas_location_card')[0].status).toBe('confirmed');
  expect(nativeRows(f, 'atlas_location_map')[0].status).toBe('confirmed');
  expect((await f.host.locationLifecycle(request, { signal: cancel.signal })).status).toBe(
    'settled',
  );
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-14 confirmed card continuation refuses invented receipt stale selected map and caller approval flags', async () => {
  const f = await fixture();
  await seed(f);
  onceCardConfirmed(f, () => externalMapEdit(f));
  const request = await createInput(f),
    result = await f.host.locationLifecycle(request);
  expect(result.status).toBe('pending_external');
  expect(result.card).toBeTruthy();
  const before = doc(f).source,
    selected = await basis(f);
  await expect(
    f.host.locationLifecycle({
      ...selected,
      kind: 'resume',
      previousOperationId: request.operationId,
      cardReceiptId: `${result.card!.receiptId}-forged`,
    }),
  ).rejects.toThrow('location-confirmed-card-required');
  await expect(
    f.host.locationLifecycle({
      ...selected,
      kind: 'resume',
      previousOperationId: request.operationId,
      cardReceiptId: result.card!.receiptId,
      baseRevision: request.baseRevision,
    }),
  ).rejects.toThrow('location-map-base-changed');
  const untrusted = {
    ...selected,
    kind: 'resume',
    previousOperationId: request.operationId,
    cardReceiptId: result.card!.receiptId,
    approved: true,
  };
  await expect(
    f.host.locationLifecycle(untrusted as AtlasLocationLifecycleRequest),
  ).rejects.toThrow();
  expect(doc(f).source).toEqual(before);
  expect(nativeRows(f, 'atlas_location_card')).toHaveLength(1);
  expect(nativeRows(f, 'atlas_location_map')).toHaveLength(0);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-15 genuine unknown card blocks new generic author writes while retained receipts and compound identity stay isolated', async () => {
  const f = await fixture();
  await seed(f);
  const known = genericAuthorEdit(f, 'known-ordinary-before-unknown');
  expect((await f.host.execute(known)).status).toBe('settled');
  throwOnceAtStatus(f, 'atlas_location_card', 'dispatching', 'native-atlas-location-card-observed');
  const request = await createInput(f),
    result = await f.host.locationLifecycle(request);
  expect(result.status).toBe('unknown');
  expect(cards(f)).toHaveLength(1);
  const yaml = doc(f).source,
    atlas = f.bytes();
  await expect(
    f.host.execute(genericAuthorEdit(f, 'blocked-by-real-card-unknown')),
  ).rejects.toThrow('prior-native-outcome-unknown');
  await expect(f.host.execute(genericAuthorEdit(f, request.operationId))).rejects.toThrow(
    'operation-id-conflict',
  );
  expect((await f.host.execute(known)).status).toBe('settled');
  const reconciled = await f.host.reconcile(request.operationId);
  expect(reconciled).toMatchObject({
    status: 'location-lifecycle',
    outcome: { status: 'unknown', operationId: request.operationId, card: null },
  });
  expect((await f.host.locationLifecycle(request)).status).toBe('unknown');
  expect(doc(f).source).toEqual(yaml);
  expect(f.bytes()).toBe(atlas);
  expect(nativeRows(f, 'atlas_location_map')).toHaveLength(0);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-16 genuine unknown map blocks generic writes until generic reconciliation confirms its real installed native receipt', async () => {
  const f = await fixture();
  await seed(f);
  throwOnceAtStatus(f, 'atlas_location_map', 'confirmed');
  const request = await createInput(f),
    result = await f.host.locationLifecycle(request);
  expect(result.status).toBe('unknown');
  expect(result.card).toBeTruthy();
  expect(workspace(f).objects.place.locationId).toBe('created');
  const installed = f.bytes(),
    yaml = doc(f).source;
  await expect(f.host.execute(genericAuthorEdit(f, 'blocked-by-real-map-unknown'))).rejects.toThrow(
    'prior-native-outcome-unknown',
  );
  expect(f.bytes()).toBe(installed);
  await f.cold();
  const reconciled = await f.host.reconcile(request.operationId);
  expect(reconciled).toMatchObject({
    status: 'location-lifecycle',
    outcome: {
      status: 'settled',
      card: { receiptId: result.card!.receiptId },
      map: { receipt: { status: 'applied' } },
    },
  });
  expect(f.bytes()).toBe(installed);
  expect((await f.host.reconcileLocationLifecycle(request.operationId)).status).toBe('settled');
  const next = await f.host.execute(genericAuthorEdit(f, 'allowed-after-real-map-confirmation'));
  expect(next).toMatchObject({ status: 'settled', delivery: { receipt: { status: 'applied' } } });
  expect(doc(f).source).toEqual(yaml);
  expect(nativeRows(f, 'atlas_location_card')).toHaveLength(1);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-17 completed compound and unrelated genuine read originals never create a false single leaf unknown fence', async () => {
  const f = await fixture();
  await seed(f);
  const request = await createInput(f),
    completed = await f.host.locationLifecycle(request);
  confirmed(completed);
  await f.host.openAuthoredRead();
  await f.host.openAuthoredRead();
  const root = f.runtime.adapter.transactionSync((tx) =>
    tx.getSync<{ conversationId: number }>(
      "SELECT json_extract(record,'$.conversationId') conversationId FROM entries WHERE json_extract(record,'$.data.packet.operationId')=? AND json_extract(record,'$.data.event.kind')='location-lifecycle'",
      request.operationId,
    ),
  );
  expect(root).toBeTruthy();
  expect(
    f.runtime.adapter.transactionSync((tx) =>
      tx.getSync(
        'SELECT 1 FROM closure_pi_occurrences WHERE occurrence_key=?',
        `atlas:${root!.conversationId}:${request.operationId}:leaf`,
      ),
    ),
  ).toBeUndefined();
  const yaml = doc(f).source;
  await f.cold();
  const edit = genericAuthorEdit(f, 'ordinary-after-compound-complete');
  const delivery = await f.host.execute(edit);
  expect(delivery).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
  expect(await f.host.execute(edit)).toEqual(delivery);
  expect(await f.host.reconcile(request.operationId)).toEqual({
    status: 'location-lifecycle',
    outcome: completed,
  });
  expect(doc(f).source).toEqual(yaml);
  expect(nativeRows(f, 'atlas_location_card')).toHaveLength(1);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-18 confirmed card unattempted stale map remains pending external across generic writes and explicit current base resume', async () => {
  const f = await fixture();
  await seed(f);
  onceCardConfirmed(f, () => externalMapEdit(f));
  const request = await createInput(f),
    pending = await f.host.locationLifecycle(request);
  expect(pending.status).toBe('pending_external');
  expect(pending.card).toBeTruthy();
  const originalRecord = () =>
    f.runtime.adapter.transactionSync(
      (tx) =>
        tx.getSync<{ record: string }>(
          "SELECT record FROM entries WHERE json_extract(record,'$.data.packet.operationId')=? AND json_extract(record,'$.data.event.kind')='location-lifecycle'",
          request.operationId,
        )!.record,
    );
  const original = originalRecord(),
    approvedBase = JSON.parse(original).data.event.atlas;
  expect(approvedBase.revision).toBe(request.baseRevision);
  expect(nativeRows(f, 'atlas_location_map')).toHaveLength(0);
  expect(await f.host.reconcile(request.operationId)).toMatchObject({
    status: 'location-lifecycle',
    outcome: { status: 'pending_external', card: { receiptId: pending.card!.receiptId } },
  });
  const written = await f.host.execute(
    genericAuthorEdit(f, 'generic-during-known-pending', 'preserve generic author title'),
  );
  expect(written).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
  expect(originalRecord()).toBe(original);
  expect((await f.host.locationLifecycle(request)).status).toBe('pending_external');
  const selected = await basis(f);
  expect(selected.baseRevision).toBeGreaterThan(request.baseRevision);
  const resumed = await f.host.locationLifecycle({
    ...selected,
    kind: 'resume',
    previousOperationId: request.operationId,
    cardReceiptId: pending.card!.receiptId,
  });
  confirmed(resumed);
  expect(resumed.correlationId).toBe(request.operationId);
  expect(resumed.card).toEqual(pending.card);
  expect(workspace(f).objects.place.title).toBe('preserve generic author title');
  expect(originalRecord()).toBe(original);
  expect(nativeRows(f, 'atlas_location_card')).toHaveLength(1);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-19 actual other work originals remain isolated in common fencing lookup and operation identity', async () => {
  const f = await fixture();
  await seed(f);
  throwOnceAtStatus(f, 'atlas_location_card', 'dispatching', 'native-atlas-location-card-observed');
  const request = await createInput(f, 'same-operation-different-work');
  expect((await f.host.locationLifecycle(request)).status).toBe('unknown');
  const oldWork = resolveProjectWorkIdentity(f.root);
  expect(oldWork.ok).toBe(true);
  const newWorkId = randomUUID();
  // Arrange an actual new work in the same registered project/native store.
  // The old genuine native rows are retained; no row/authority is fabricated.
  await withProjectLock(f.root, () => {
    const document = projectDocumentSchema.parse(doc(f).doc);
    document.meta.id = newWorkId;
    saveProject(f.root, document);
  });
  const work = resolveProjectWorkIdentity(f.root);
  expect(work).toMatchObject({
    ok: true,
    identity: { registryId: f.projectId, workId: newWorkId },
  });
  const current = installAtlasNativeHost({
    runtime: f.runtime,
    actor: f.authorId,
    projectId: f.projectId,
    capture: f.capture,
  });
  expect(await current.reconcile(request.operationId)).toEqual({ status: 'not-found' });
  const edit = genericAuthorEdit(f, request.operationId, 'new work author edit');
  expect(await current.execute(edit)).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
  expect(await current.reconcile(request.operationId)).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
  const originals = f.runtime.adapter.transactionSync((tx) =>
    tx.allSync<{ workId: string; kind: string }>(
      "SELECT json_extract(record,'$.data.packet.workId') workId,json_extract(record,'$.data.event.kind') kind FROM entries WHERE json_extract(record,'$.data.packet.operationId')=? ORDER BY id",
      request.operationId,
    ),
  );
  expect(originals).toHaveLength(2);
  expect(originals[0].kind).toBe('location-lifecycle');
  expect(originals[1]).toEqual({ workId: newWorkId, kind: 'command' });
  if (!oldWork.ok) throw new Error('actual old work missing');
  expect(originals[0].workId).toBe(oldWork.identity.workId);
  expect(nativeRows(f, 'atlas_location_card')[0].status).toBe('unknown');
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-20 common legacy command unknown also blocks new compound writes until its genuine native reconciliation', async () => {
  const f = await fixture();
  await seed(f);
  throwOnceAtStatus(f, 'atlas_author_command', 'confirmed', undefined, 'legacy-native-unknown');
  const legacy = genericAuthorEdit(f, 'legacy-native-unknown');
  expect((await f.host.execute(legacy)).status).toBe('unknown');
  const request = await createInput(f),
    yaml = doc(f).source,
    atlas = f.bytes();
  await expect(f.host.locationLifecycle(request)).rejects.toThrow('prior-native-outcome-unknown');
  expect(doc(f).source).toEqual(yaml);
  expect(f.bytes()).toBe(atlas);
  expect(nativeRows(f, 'atlas_location_card')).toHaveLength(0);
  expect(await f.host.reconcile(legacy.command.operationId)).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
  confirmed(await f.host.locationLifecycle(request));
  expect(nativeRows(f, 'atlas_location_card')).toHaveLength(1);
  expect(nativeRows(f, 'atlas_location_map')).toHaveLength(1);
  expect(f.providerCalls).toBe(0);
});

type LocationStageRow = {
  status: string;
  evidence_json: string | null;
  result_json: string | null;
  claim_json: string | null;
  params_hash: string;
  manifest_revision: string;
  authority_json: string;
  session_id: string;
  occurrence_key: string;
  original_record: string;
};
function exactStageAt(
  tx: BetterSqliteTransactionContext,
  operationId: string,
  stage: 'card' | 'map',
) {
  return tx.getSync<LocationStageRow>(
    `SELECT o.status,o.evidence_json,o.result_json,o.claim_json,
    o.params_hash,o.manifest_revision,o.authority_json,o.session_id,o.occurrence_key,e.record original_record
    FROM entries e JOIN closure_pi_occurrences o ON o.occurrence_key=
      ('atlas:'||json_extract(e.record,'$.conversationId')||':'||json_extract(e.record,'$.data.packet.operationId')||':location-'||?||':leaf')
    WHERE json_extract(e.record,'$.kind')='closure.atlas-action'
      AND json_extract(e.record,'$.data.event.kind')='location-lifecycle'
      AND json_extract(e.record,'$.data.packet.operationId')=?`,
    stage,
    operationId,
  );
}
function coldStage(f: Fixture, operationId: string, stage: 'card' | 'map') {
  return withNativeReadonlySnapshot(f.root, (tx) => exactStageAt(tx, operationId, stage));
}
/** Test-local scheduling fault only. Every callback, guard, factory hook, SQL
 * write, physical COMMIT and post-commit sequence runs through the real adapter.
 * The held promise prevents warm author catch cleanup before runtime close. */
function holdRealMapCommit(f: Fixture, operationId: string, status: 'prepared' | 'dispatching') {
  const adapter = f.runtime.adapter;
  const realQueued = adapter.transactionSyncQueued.bind(adapter);
  let reserved = false;
  let reached!: () => void, release!: () => void;
  const committed = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const continuation = new Promise<void>((resolve) => {
    release = resolve;
  });
  const passthrough = <T>(fn: (tx: BetterSqliteTransactionContext) => T): Promise<T> =>
    realQueued((tx) => {
      const value = fn(tx);
      const row = exactStageAt(tx, operationId, 'map');
      const hold = !reserved && row?.status === status;
      if (hold) reserved = true;
      return { value, hold };
    }).then(async ({ value, hold }) => {
      // Reached only after the original queued operation returned from COMMIT.
      if (hold) {
        reached();
        await continuation;
      }
      return value;
    });
  const spy = vi.spyOn(adapter, 'transactionSyncQueued').mockImplementation(passthrough);
  return { committed, release, restore: () => spy.mockRestore() };
}
async function recoverRealUnattemptedMap(status: 'prepared' | 'dispatching', operationId: string) {
  const startedAt = Date.now();
  const phase = (name: string) =>
    console.info(
      'LOCATION-COLD-PHASE',
      JSON.stringify({
        operationId,
        cutStatus: status,
        phase: name,
        elapsedMs: Date.now() - startedAt,
      }),
    );
  phase('fixture.enter');
  const f = await fixture();
  phase('fixture.returned');
  phase('seed.enter');
  await seed(f);
  phase('seed.returned');
  phase('basis.enter');
  const request = await createInput(f, operationId),
    atlas = f.bytes();
  phase('basis.returned');
  const cut = holdRealMapCommit(f, operationId, status);
  phase('lifecycle.enter');
  const inFlight = f.host.locationLifecycle(request);
  // Observe the genuine result before any cold/cleanup continuation can hide it.
  const retired = inFlight.then(
    (value) => {
      phase('lifecycle.returned');
      console.info('LOCATION-COLD-NATIVE-OUTCOME', JSON.stringify(value));
      return { kind: 'returned' as const, value };
    },
    (error) => {
      phase('lifecycle.rejected');
      console.info(
        'LOCATION-COLD-NATIVE-ERROR',
        error instanceof Error ? error.stack : String(error),
      );
      return { kind: 'rejected' as const, error };
    },
  );
  let closed = false;
  try {
    phase('cut.await');
    const first = await Promise.race([
      cut.committed.then(() => ({ kind: 'cut' as const })),
      retired.then((outcome) => ({ kind: 'retired' as const, outcome })),
    ]);
    if (first.kind === 'retired') {
      if (first.outcome.kind === 'rejected') throw first.outcome.error;
      throw new Error(
        `location-cold-original-ended-before-cut:${JSON.stringify(first.outcome.value)}`,
      );
    }
    phase('cut.real.commit.resolved');
    const retained = coldStage(f, operationId, 'map'),
      cardRow = coldStage(f, operationId, 'card');
    const yaml = doc(f).source;
    // Reopen while the former author continuation is still suspended. The real
    // fixture closes the old adapter and opens existing-only; no warm cleanup.
    phase('cold.enter');
    await f.cold(phase);
    closed = true;
    phase('cold.returned');
    cut.release();
    phase('old.continuation.released');
    phase('old.call.join.enter');
    const former = await retired;
    phase('old.call.join.returned');
    if (former.kind === 'returned') expect(former.value.status).toBe('unknown');
    expect(coldStage(f, operationId, 'map')).toEqual(retained);
    expect(coldStage(f, operationId, 'card')).toEqual(cardRow);
    phase('postdrain.actual.rows.equal');
    expect(retained?.status).toBe(status);
    expect(cardRow?.status).toBe('confirmed');
    const evidence = JSON.parse(retained?.evidence_json ?? 'null');
    expect(evidence?.kind).toBe('native-atlas-location-map-prepared');
    expect(JSON.parse(retained?.result_json ?? 'null')).toEqual({ status: 'pending_external' });
    expect(retained?.claim_json).toBeNull();
    const original = JSON.parse(retained!.original_record).data;
    expect(retained!.params_hash).toBe(
      nativeSourceHash({ original, stage: 'map', plan: evidence.plan }),
    );
    const actualCard = JSON.parse(cardRow!.result_json!);
    expect(evidence.plan.cardReceiptId).toBe(actualCard.receiptId);
    expect(original.event.atlas.revision).toBe(request.baseRevision);
    expect(original.event.atlasRaw).toBe(atlas);
    expect(doc(f).source).toEqual(yaml);
    expect(f.bytes()).toBe(atlas);
    // Until native reconciliation records no-attempt evidence, this real leaf
    // is still unresolved. The common selector must not silently skip it.
    await expect(
      f.host.execute(genericAuthorEdit(f, `${operationId}-before-reconcile`)),
    ).rejects.toThrow('prior-native-outcome-unknown');
    const recovered = await f.host.reconcileLocationLifecycle(operationId);
    expect(recovered).toMatchObject({
      status: 'pending_external',
      correlationId: operationId,
      card: { receiptId: actualCard.receiptId },
      map: null,
    });
    const noEffect = coldStage(f, operationId, 'map');
    expect(noEffect?.status).toBe('failed-no-effect');
    expect(JSON.parse(noEffect!.evidence_json!)).toMatchObject({
      kind: 'native-atlas-location-no-effect',
      basis: 'not-attempted',
      plan: evidence.plan,
    });
    expect(noEffect?.original_record).toBe(retained!.original_record);
    expect(await f.host.reconcile(operationId)).toMatchObject({
      status: 'location-lifecycle',
      outcome: recovered,
    });
    expect((await f.host.locationLifecycle(request)).status).toBe('pending_external');
    const generic = await f.host.execute(
      genericAuthorEdit(f, `${operationId}-after-reconcile`, 'preserve current author title'),
    );
    expect(generic).toMatchObject({
      status: 'settled',
      delivery: { receipt: { status: 'applied' } },
    });
    expect(coldStage(f, operationId, 'map')?.original_record).toBe(retained!.original_record);
    const selected = await basis(f);
    expect(selected.baseRevision).toBeGreaterThan(request.baseRevision);
    const resumed = await f.host.locationLifecycle({
      ...selected,
      kind: 'resume',
      previousOperationId: operationId,
      cardReceiptId: actualCard.receiptId,
    });
    const receipt = confirmed(resumed);
    expect(receipt).toEqual(actualCard);
    expect(resumed.correlationId).toBe(operationId);
    expect(workspace(f).objects.place).toMatchObject({
      locationId: 'created',
      title: 'preserve current author title',
    });
    expect(workspace(f).bindings['created-binding']).toBeTruthy();
    expect(doc(f).source).toEqual(yaml);
    expect(cards(f)).toHaveLength(1);
    expect(nativeRows(f, 'atlas_location_card')).toHaveLength(1);
    expect(coldStage(f, operationId, 'map')?.original_record).toBe(retained!.original_record);
    expect(f.providerCalls).toBe(0);
  } finally {
    // Even an assertion failure must not release a live old writer to finish.
    try {
      if (!closed) {
        phase('cleanup.runtime.close.enter');
        await f.runtime.close();
        phase('cleanup.runtime.close.returned');
      }
    } finally {
      cut.release();
      phase('cleanup.old.continuation.released');
      await retired;
      phase('cleanup.old.call.joined');
      cut.restore();
    }
  }
}

it('LOCATION-NATIVE-21 first prepared map commit retains exact plan and cold recovery permits only explicit current base receipt resume', async () => {
  await recoverRealUnattemptedMap('prepared', 'cold-map-first-prepared');
});

it('LOCATION-NATIVE-22 dispatching map before attempt survives true runtime cold reopen without warm cleanup or false generic write fence', async () => {
  await recoverRealUnattemptedMap('dispatching', 'cold-map-first-dispatching');
});

it('LOCATION-NATIVE-23 abort in actual final card beforeCommit prevents canonical field effect after successful physical commit', async () => {
  const f = await fixture();
  await seed(f);
  const request = await createInput(f),
    yaml = doc(f).source,
    atlas = f.bytes();
  const cancel = new AbortController();
  let attemptCommits = 0,
    injected = false;
  f.runtime.adapter.appendBeforeCommitHook((tx) => {
    const row = exactStageAt(tx, request.operationId, 'card');
    if (
      row?.status !== 'dispatching' ||
      JSON.parse(row.evidence_json ?? 'null')?.kind !== 'native-atlas-location-card-attempt'
    )
      return;
    // Durable attempt progress, queued final guard, synchronous final guard.
    if (++attemptCommits !== 3) return;
    injected = true;
    cancel.abort(new Error('abort after final callback before actual COMMIT'));
    // Do not throw: the real final native transaction must commit successfully.
  });
  const result = await f.host.locationLifecycle(request, { signal: cancel.signal });
  expect(injected).toBe(true);
  expect(cancel.signal.aborted).toBe(true);
  expect(result).toMatchObject({ status: 'unknown', card: null, map: null });
  expect(doc(f).source).toEqual(yaml);
  expect(f.bytes()).toBe(atlas);
  expect(cards(f)).toHaveLength(0);
  const row = coldStage(f, request.operationId, 'card');
  expect(row?.status).toBe('unknown');
  expect(JSON.parse(row!.evidence_json!)).toMatchObject({
    kind: 'native-atlas-location-card-attempt',
  });
  expect(coldStage(f, request.operationId, 'map')).toBeUndefined();
  await f.cold();
  expect(await f.host.reconcileLocationLifecycle(request.operationId)).toMatchObject({
    status: 'unknown',
    card: null,
    map: null,
  });
  expect((await f.host.locationLifecycle(request)).status).toBe('unknown');
  expect(doc(f).source).toEqual(yaml);
  expect(f.bytes()).toBe(atlas);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-NATIVE-24 exact decision revocation in final card beforeCommit is read from real native rows before canonical field effect', async () => {
  const f = await fixture();
  await seed(f);
  const request = await createInput(f),
    yaml = doc(f).source,
    atlas = f.bytes();
  let attemptCommits = 0,
    removed = 0;
  let revoked: { sessionId: string; paramsHash: string } | undefined;
  f.runtime.adapter.appendBeforeCommitHook((tx) => {
    const row = exactStageAt(tx, request.operationId, 'card');
    if (
      row?.status !== 'dispatching' ||
      JSON.parse(row.evidence_json ?? 'null')?.kind !== 'native-atlas-location-card-attempt'
    )
      return;
    if (++attemptCommits !== 3) return;
    // Revoke exactly the existing derived leaf decision in the real host
    // transaction. No authority/mirror replacement, regrant or table reset.
    removed = Number(
      tx.runSync(
        `DELETE FROM closure_pi_decisions
      WHERE scope='session' AND scope_id=? AND tool_id='atlas_location_card' AND payload_hash=?`,
        row.session_id,
        row.params_hash,
      ).changes,
    );
    revoked = { sessionId: row.session_id, paramsHash: row.params_hash };
    // Permit physical COMMIT; the callback's earlier adjudication has passed.
  });
  const result = await f.host.locationLifecycle(request);
  expect(removed).toBe(1);
  expect(revoked).toBeTruthy();
  expect(result).toMatchObject({
    status: 'unknown',
    card: null,
    map: null,
    reason: expect.stringContaining('location-native-decision-refused'),
  });
  expect(
    withNativeReadonlySnapshot(f.root, (tx) =>
      tx.getSync(
        `SELECT 1 FROM closure_pi_decisions
    WHERE scope='session' AND scope_id=? AND tool_id='atlas_location_card' AND payload_hash=?`,
        revoked!.sessionId,
        revoked!.paramsHash,
      ),
    ),
  ).toBeUndefined();
  expect(doc(f).source).toEqual(yaml);
  expect(f.bytes()).toBe(atlas);
  expect(cards(f)).toHaveLength(0);
  const row = coldStage(f, request.operationId, 'card');
  expect(row?.status).toBe('unknown');
  expect(JSON.parse(row!.evidence_json!)).toMatchObject({
    kind: 'native-atlas-location-card-attempt',
  });
  expect(coldStage(f, request.operationId, 'map')).toBeUndefined();
  await f.cold();
  expect(await f.host.reconcileLocationLifecycle(request.operationId)).toMatchObject({
    status: 'unknown',
    card: null,
    map: null,
  });
  expect((await f.host.locationLifecycle(request)).status).toBe('unknown');
  expect(doc(f).source).toEqual(yaml);
  expect(f.bytes()).toBe(atlas);
  expect(f.providerCalls).toBe(0);
});
