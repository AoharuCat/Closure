import { fixture } from './atlasLocationLifecycleCold.fixture';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  assetCardSchema,
  assetCardsSchema,
  projectDocumentSchema,
  type ProjectFieldPatch,
} from '@closure/shared-contracts';
import { serializeAtlasDocument } from '@closure/shared-contracts/atlas';
import {
  onFieldEdited,
  applyFieldPatchesWithSkipped,
  toggleFieldLock,
  upgradeNarrativeDomainProject,
} from '../main/sync';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { readNativeChapterProjectDocumentWithSha } from '../main/runtime/nativeChapterSourceReceipt';
import { PiAdmissionAuthorityError } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { nativeSourceHash } from '../main/runtime/piDurable/nativeOperationTool';
import type {
  AtlasLocationLifecycleRequest,
  AtlasLocationCardAuthorRequest,
} from '../main/atlas/locationLifecycle';

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Delivery = Awaited<ReturnType<Fixture['host']['locationLifecycle']>>;
const card = (id: string, name = id) =>
  assetCardSchema.parse({ id, name, type: 'location', status: 'active' });
const document = (f: Fixture) => readNativeChapterProjectDocumentWithSha(f.root);
const cards = (f: Fixture) => assetCardsSchema.parse(document(f).doc.asset_cards ?? []);
const rows = (f: Fixture, toolId: string) =>
  f.runtime.adapter.transactionSync((tx) =>
    tx.allSync<{
      status: string;
      occurrence_key: string;
      result_json: string | null;
      evidence_json: string | null;
    }>(
      'SELECT status,occurrence_key,result_json,evidence_json FROM closure_pi_occurrences WHERE tool_id=?',
      toolId,
    ),
  );
async function authorCards(f: Fixture, values: unknown[]) {
  await withProjectLock(f.root, () =>
    onFieldEdited(f.root, 'asset_cards', assetCardsSchema.parse(values), { source: 'user' }),
  );
}
async function basis(f: Fixture, operationId: string = randomUUID()) {
  const read = await f.host.openAuthoredRead();
  return { operationId, baseRevision: read.workspace.revision, source: read.source };
}
async function authorBasis(f: Fixture, operationId: string = randomUUID()) {
  const read = await f.host.openAuthoredRead();
  await read.assertCurrent();
  return {
    operationId,
    baseRevision: read.workspace.revision,
    sourceRevision: nativeSourceHash({
      source: read.source,
      atlas: serializeAtlasDocument(read.workspace),
    }),
  };
}
function settled(result: Delivery) {
  expect(result).toMatchObject({ status: 'settled', map: null });
  expect(result.card).toBeTruthy();
  if (result.status !== 'settled' || !result.card) throw new Error(JSON.stringify(result));
  return result.card;
}
/** Known typed host-transaction rollback, never a generic SDK commit failure. */
function refuseStageOnce(f: Fixture, status: 'dispatching' | 'confirmed', evidenceKind?: string) {
  let refused = false;
  f.runtime.adapter.appendBeforeCommitHook((tx) => {
    const row = tx.getSync<{ evidence_json: string | null }>(
      "SELECT evidence_json FROM closure_pi_occurrences WHERE tool_id='atlas_location_card' AND status=?",
      status,
    );
    if (
      refused ||
      !row ||
      (evidenceKind && JSON.parse(row.evidence_json ?? 'null')?.kind !== evidenceKind)
    )
      return;
    refused = true;
    throw new PiAdmissionAuthorityError('policy-denied', 'human-location-domain-refusal-rollback');
  });
  return () => refused;
}

it('LOCATION-HUMAN-01 full same ID replacement clears optional details and aliases while preserving unrelated cards and no map stage', async () => {
  const f = await fixture();
  const old = assetCardSchema.parse({
    ...card('old'),
    details: { body: 'remove' },
    basics: { aliases: ['remove'] },
    tier: 'core',
  });
  const other = assetCardSchema.parse({
    id: 'other',
    name: 'Other',
    type: 'character',
    details: { keep: ['one', 'two'] },
  });
  await authorCards(f, [old, other]);
  const before = document(f).doc;
  const next = card('old', 'Renamed');
  const request: AtlasLocationCardAuthorRequest = {
    ...(await authorBasis(f)),
    kind: 'replace-card',
    locationId: 'old',
    card: next,
  };
  const result = await f.host.locationCardAuthor(request),
    receipt = settled(result);
  expect(cards(f)).toEqual([next, other]);
  expect(cards(f)[0]).not.toHaveProperty('details');
  expect(cards(f)[0]).not.toHaveProperty('basics');
  expect(cards(f)[0]).not.toHaveProperty('tier');
  const after = document(f).doc;
  for (const key of Object.keys(before).filter(
    (key) => !['meta', 'field_metadata', 'asset_cards'].includes(key),
  ))
    expect(after[key]).toEqual(before[key]);
  expect(existsSync(f.atlasPath)).toBe(false);
  expect(rows(f, 'atlas_location_map')).toHaveLength(0);
  expect(rows(f, 'atlas_location_card')).toMatchObject([{ status: 'confirmed' }]);
  expect(await f.host.locationCardReadback(request.operationId)).toMatchObject({
    status: 'read',
    card: { receiptId: receipt.receiptId },
    document: { asset_cards: [next, other] },
  });
  const yaml = document(f).source;
  await f.cold();
  expect(await f.host.locationCardAuthor(request)).toEqual(result);
  await expect(
    f.host.locationCardAuthor({ ...request, card: card('old', 'different intent') }),
  ).rejects.toThrow('operation-id-conflict');
  expect(document(f).source).toEqual(yaml);
  expect(rows(f, 'atlas_location_card')).toHaveLength(1);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-HUMAN-02 standalone create has one genuine card receipt no fake map and cold replay never appends twice', async () => {
  const f = await fixture();
  const request: AtlasLocationCardAuthorRequest = {
    ...(await authorBasis(f)),
    kind: 'create-card',
    card: card('new'),
  };
  const result = await f.host.locationCardAuthor(request);
  settled(result);
  expect(cards(f).map((card) => card.id)).toEqual(['new']);
  expect(existsSync(f.atlasPath)).toBe(false);
  expect(rows(f, 'atlas_location_map')).toHaveLength(0);
  const yaml = document(f).source;
  await f.cold();
  expect(await f.host.reconcileLocationLifecycle(request.operationId)).toEqual(result);
  expect(await f.host.reconcile(request.operationId)).toEqual({
    status: 'location-lifecycle',
    outcome: result,
  });
  expect(await f.host.locationCardAuthor(request)).toEqual(result);
  expect(rows(f, 'atlas_location_card')).toHaveLength(1);
  expect(document(f).source).toEqual(yaml);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-HUMAN-03 deliberate copy binds actual source card and explicit new ID without changing old identity or content', async () => {
  const f = await fixture();
  const source = assetCardSchema.parse({
    ...card('source', 'Same name'),
    details: { body: 'keep' },
    basics: { aliases: ['Harbor'] },
  });
  const unrelated = card('unrelated');
  await authorCards(f, [source, unrelated]);
  const request: AtlasLocationCardAuthorRequest = {
    ...(await authorBasis(f)),
    kind: 'copy-card',
    sourceLocationId: source.id,
    newLocationId: 'copy',
  };
  settled(await f.host.locationCardAuthor(request));
  expect(cards(f)).toEqual([source, unrelated, { ...source, id: 'copy' }]);
  const before = document(f).source;
  await expect(
    f.host.locationCardAuthor({
      ...(await authorBasis(f)),
      kind: 'copy-card',
      sourceLocationId: 'source',
      newLocationId: 'copy',
    }),
  ).rejects.toThrow('location-id-in-use');
  expect(document(f).source).toEqual(before);
  expect(rows(f, 'atlas_location_card')).toHaveLength(1);
  expect(existsSync(f.atlasPath)).toBe(false);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-HUMAN-04 missing replacement and changed identity refuse before effect and never become standalone append', async () => {
  const f = await fixture();
  await authorCards(f, [card('present')]);
  const stale: AtlasLocationCardAuthorRequest = {
    ...(await authorBasis(f)),
    kind: 'replace-card',
    locationId: 'present',
    card: card('present', 'stale'),
  };
  await authorCards(f, [card('present')]);
  const before = document(f).source;
  await expect(f.host.locationCardAuthor(stale)).rejects.toThrow('location-author-basis-changed');
  await expect(
    f.host.locationCardAuthor({
      ...(await authorBasis(f)),
      kind: 'replace-card',
      locationId: 'missing',
      card: card('missing'),
    }),
  ).rejects.toThrow('location-unavailable');
  await expect(
    f.host.locationCardAuthor({
      ...(await authorBasis(f)),
      kind: 'replace-card',
      locationId: 'present',
      card: card('different'),
    }),
  ).rejects.toThrow('location-replacement-identity-mismatch');
  await expect(
    f.host.locationCardAuthor({
      ...(await authorBasis(f)),
      kind: 'replace-card',
      locationId: 'present',
      card: assetCardSchema.parse({
        id: 'present',
        name: 'present',
        type: 'character',
        status: 'active',
      }),
    }),
  ).rejects.toThrow('canonical location card');
  expect(document(f).source).toEqual(before);
  expect(cards(f).map((card) => card.id)).toEqual(['present']);
  expect(rows(f, 'atlas_location_card')).toHaveLength(0);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-HUMAN-05 actual unknown card blocks raw Main guard and map writes then cold same original replay remains unknown', async () => {
  const f = await fixture();
  const gap = refuseStageOnce(f, 'dispatching', 'native-atlas-location-card-observed');
  const request: AtlasLocationLifecycleRequest = {
    ...(await basis(f)),
    kind: 'create-card',
    card: card('unknown'),
  };
  const result = await f.host.locationLifecycle(request);
  expect(gap()).toBe(true);
  expect(result).toMatchObject({ status: 'unknown', card: null, map: null });
  // A real later field lock must not turn the unresolved native outcome into a
  // skip-based escape from the common admission fence.
  await withProjectLock(f.root, () => toggleFieldLock(f.root, 'asset_cards'));
  const yaml = document(f).source;
  await expect(
    withProjectLock(f.root, () =>
      f.host.assertLocationCardWriteAllowed(cards(f), new AbortController().signal),
    ),
  ).rejects.toThrow('prior-native-outcome-unknown');
  const patch: ProjectFieldPatch = {
    runId: 'unknown',
    createdAt: new Date().toISOString(),
    patches: [
      {
        field: 'asset_cards',
        action: 'set',
        data: cards(f),
        fieldVersion: 99,
        generatedBy: 'author-selected',
      },
    ],
  };
  await expect(
    withProjectLock(f.root, () =>
      f.host.assertLocationCardPatchAllowed(patch, new AbortController().signal),
    ),
  ).rejects.toThrow('prior-native-outcome-unknown');
  await expect(f.host.execute({ kind: 'edit', command: f.command('blocked-map') })).rejects.toThrow(
    'prior-native-outcome-unknown',
  );
  await f.cold();
  expect((await f.host.locationLifecycle(request)).status).toBe('unknown');
  expect((await f.host.reconcileLocationLifecycle(request.operationId)).status).toBe('unknown');
  expect(await f.host.locationCardReadback(request.operationId)).toMatchObject({
    status: 'unconfirmed',
    outcome: { status: 'unknown', card: null },
  });
  expect(cards(f)).toHaveLength(1);
  expect(document(f).source).toEqual(yaml);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-HUMAN-06 retained observed evidence cold reconciles a card only confirmation rollback without duplicate create', async () => {
  const f = await fixture();
  const gap = refuseStageOnce(f, 'confirmed');
  const request: AtlasLocationLifecycleRequest = {
    ...(await basis(f)),
    kind: 'create-card',
    card: card('observed'),
  };
  expect((await f.host.locationLifecycle(request)).status).toBe('unknown');
  expect(gap()).toBe(true);
  const yaml = document(f).source;
  await f.cold();
  const result = await f.host.reconcileLocationLifecycle(request.operationId);
  expect(result.status).toBe('settled');
  if (result.status === 'not-found') throw new Error('actual original missing');
  const receipt = settled(result);
  expect(await f.host.locationCardReadback(request.operationId)).toMatchObject({
    status: 'read',
    card: { receiptId: receipt.receiptId },
  });
  expect(await f.host.locationLifecycle(request)).toEqual(result);
  expect(cards(f)).toHaveLength(1);
  expect(rows(f, 'atlas_location_card')).toHaveLength(1);
  expect(document(f).source).toEqual(yaml);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-HUMAN-07 genuine completion permits synchronous nonlocation raw write and readback truthfully reports later source', async () => {
  const f = await fixture();
  const request: AtlasLocationLifecycleRequest = {
    ...(await basis(f)),
    kind: 'create-card',
    card: card('complete'),
  };
  const receipt = settled(await f.host.locationLifecycle(request));
  const other = assetCardSchema.parse({ id: 'other', name: 'Other', type: 'character' });
  const next = [...cards(f), other];
  await withProjectLock(f.root, () => {
    f.host.assertLocationCardWriteAllowed(next, new AbortController().signal);
    onFieldEdited(f.root, 'asset_cards', next, { source: 'user' });
  });
  expect(await f.host.locationCardReadback(request.operationId)).toMatchObject({
    status: 'changed',
    card: { receiptId: receipt.receiptId },
    document: { asset_cards: next },
  });
  expect((await f.host.execute({ kind: 'edit', command: f.command('allowed-map') })).status).toBe(
    'settled',
  );
  expect(rows(f, 'atlas_location_card')).toHaveLength(1);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-HUMAN-08 raw location mutation local history payload and aborted Main admission refuse before canonical effect', async () => {
  const f = await fixture();
  await authorCards(f, [card('present')]);
  await basis(f);
  const yaml = document(f).source;
  await expect(
    withProjectLock(f.root, () =>
      f.host.assertLocationCardWriteAllowed(
        [card('present', 'raw rename')],
        new AbortController().signal,
      ),
    ),
  ).rejects.toThrow('location-native-author-required');
  await expect(
    withProjectLock(f.root, () =>
      f.host.assertLocationCardWriteAllowed([], new AbortController().signal),
    ),
  ).rejects.toThrow('location-native-author-required');
  const controller = new AbortController();
  controller.abort(new Error('actual caller cancelled'));
  await expect(
    withProjectLock(f.root, () =>
      f.host.assertLocationCardWriteAllowed(cards(f), controller.signal),
    ),
  ).rejects.toThrow('actual caller cancelled');
  expect(document(f).source).toEqual(yaml);
  expect(rows(f, 'atlas_location_card')).toHaveLength(0);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-HUMAN-09 actual unreadable document returns read failure while confirmed card receipt and original are retained', async () => {
  const f = await fixture();
  const request: AtlasLocationLifecycleRequest = {
    ...(await basis(f)),
    kind: 'create-card',
    card: card('readback'),
  };
  const receipt = settled(await f.host.locationLifecycle(request));
  const file = path.join(f.root, 'project.yaml'),
    bytes = readFileSync(file),
    native = rows(f, 'atlas_location_card');
  try {
    writeFileSync(file, 'not a project object\n', 'utf8');
    expect(await f.host.locationCardReadback(request.operationId)).toMatchObject({
      status: 'failed',
      reason: expect.any(String),
    });
    expect(rows(f, 'atlas_location_card')).toEqual(native);
  } finally {
    writeFileSync(file, bytes);
  }
  // Restored bytes have a new real filesystem fingerprint. Keep the historical
  // receipt and report that source transition instead of equating card bytes.
  expect(await f.host.locationCardReadback(request.operationId)).toMatchObject({
    status: 'changed',
    source: document(f).source,
    card: { receiptId: receipt.receiptId },
  });
  expect(rows(f, 'atlas_location_card')).toHaveLength(1);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-HUMAN-10 unsupported legacy raw normalization refuses before any card attempt without changing the document', async () => {
  const f = await fixture();
  await authorCards(f, [card('legacy'), card('other')]);
  const file = path.join(f.root, 'project.yaml'),
    original = readFileSync(file);
  const raw = document(f).doc;
  raw.asset_cards = [{ ...card('legacy'), aliases: ['legacy-only'] }, card('other')];
  // A real external document edit; the writer itself is never mocked or made tolerant.
  writeFileSync(file, JSON.stringify(raw), 'utf8');
  try {
    const source = document(f).source;
    const request: AtlasLocationLifecycleRequest = {
      operationId: randomUUID(),
      baseRevision: 0,
      source,
      kind: 'replace-card',
      locationId: 'legacy',
      card: card('legacy', 'rename'),
    };
    await expect(f.host.locationLifecycle(request)).rejects.toThrow(
      'location-project-normalization-required',
    );
    expect(document(f).source).toEqual(source);
    expect(rows(f, 'atlas_location_card')).toHaveLength(0);
    expect(f.providerCalls).toBe(0);
  } finally {
    writeFileSync(file, original);
  }
});

it('LOCATION-HUMAN-11 synchronous admission requires the real project FIFO and respects disposed native lifetime', async () => {
  const f = await fixture();
  await authorCards(f, [card('present')]);
  await basis(f);
  const yaml = document(f).source;
  expect(() =>
    f.host.assertLocationCardWriteAllowed(cards(f), new AbortController().signal),
  ).toThrow('location-lock-required');
  f.host.dispose();
  await expect(
    withProjectLock(f.root, () =>
      f.host.assertLocationCardWriteAllowed(cards(f), new AbortController().signal),
    ),
  ).rejects.toThrow('installation-disposed');
  expect(document(f).source).toEqual(yaml);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-HUMAN-12 accepted patch admission mirrors ordered merge stale and locked skips while refusing location set and delete', async () => {
  const f = await fixture();
  await authorCards(f, [card('present')]);
  await basis(f);
  const version =
    projectDocumentSchema.parse(document(f).doc).field_metadata?.asset_cards?.version ?? 0;
  const other = assetCardSchema.parse({ id: 'other', name: 'Other', type: 'character' });
  const patch: ProjectFieldPatch = {
    runId: 'accepted',
    createdAt: new Date().toISOString(),
    patches: [
      {
        field: 'asset_cards',
        action: 'merge',
        data: [other],
        fieldVersion: version + 1,
        generatedBy: 'author-selected',
      },
      {
        field: 'asset_cards',
        action: 'set',
        data: [],
        fieldVersion: version,
        generatedBy: 'author-selected',
      },
    ],
  };
  await withProjectLock(f.root, () => {
    f.host.assertLocationCardPatchAllowed(patch, new AbortController().signal);
    applyFieldPatchesWithSkipped(f.root, patch);
  });
  expect(cards(f)).toEqual([card('present'), other]);
  const yaml = document(f).source;
  for (const entry of [
    {
      field: 'asset_cards',
      action: 'set',
      data: [card('present', 'raw rename'), other],
      fieldVersion: version + 2,
      generatedBy: 'author-selected',
    },
    {
      field: 'asset_cards',
      action: 'delete',
      data: null,
      fieldVersion: version + 2,
      generatedBy: 'author-selected',
    },
  ]) {
    await expect(
      withProjectLock(f.root, () =>
        f.host.assertLocationCardPatchAllowed(
          { ...patch, patches: [entry] },
          new AbortController().signal,
        ),
      ),
    ).rejects.toThrow('location-native-author-required');
  }
  expect(document(f).source).toEqual(yaml);
  expect(rows(f, 'atlas_location_card')).toHaveLength(0);
  expect(f.providerCalls).toBe(0);
  await withProjectLock(f.root, () => toggleFieldLock(f.root, 'asset_cards'));
  const lockedPatch: ProjectFieldPatch = {
    ...patch,
    patches: [
      {
        field: 'asset_cards',
        action: 'set',
        data: [card('present', 'must stay skipped')],
        fieldVersion: version + 2,
        generatedBy: 'author-selected',
      },
    ],
  };
  await withProjectLock(f.root, () => {
    f.host.assertLocationCardPatchAllowed(lockedPatch, new AbortController().signal);
    expect(applyFieldPatchesWithSkipped(f.root, lockedPatch).skipped).toEqual([
      { field: 'asset_cards', reason: 'locked' },
    ]);
  });
  expect(cards(f)).toEqual([card('present'), other]);
  expect(rows(f, 'atlas_location_card')).toHaveLength(0);
  expect(f.providerCalls).toBe(0);
});

it('LOCATION-HUMAN-13 narrative domain v1 upgrade default metadata stays compatible with pre-upgrade snapshots while mutations and non-default omissions remain refused', async () => {
  const f = await fixture();
  const preUpgradeDefault = card('harbor', 'Harbor');
  const preUpgradeCustom = assetCardSchema.parse({
    ...card('citadel', 'Citadel'),
    identity: { aliases: ['Keep'] },
    authorProfile: { domain: 'planned' },
    details: { body: 'immutable-via-raw' },
  });
  await authorCards(f, [preUpgradeDefault, preUpgradeCustom]);
  await basis(f);

  // Before narrative_domain v1 upgrade, raw write cannot inject identity defaults onto location cards.
  await expect(
    withProjectLock(f.root, () =>
      f.host.assertLocationCardWriteAllowed(
        [
          assetCardSchema.parse({ ...preUpgradeDefault, identity: { aliases: [] } }),
          preUpgradeCustom,
        ],
        new AbortController().signal,
      ),
    ),
  ).rejects.toThrow('location-native-author-required');

  // Upgrade to narrative_domain v1 (backfills default identity/authorProfile on harbor only).
  await withProjectLock(f.root, () => upgradeNarrativeDomainProject(f.root, () => undefined));
  const upgradedBefore = cards(f);
  expect(upgradedBefore[0]).toMatchObject({
    id: 'harbor',
    identity: { aliases: [] },
    authorProfile: { domain: 'unspecified' },
  });

  // Pre-upgrade caller snapshot for harbor (omitting only backfilled defaults) + new character card is admitted,
  // and onFieldEdited preserves upgraded harbor verbatim.
  const other = assetCardSchema.parse({ id: 'other', name: 'Other', type: 'character' });
  await withProjectLock(f.root, () => {
    f.host.assertLocationCardWriteAllowed(
      [preUpgradeDefault, preUpgradeCustom, other],
      new AbortController().signal,
    );
    onFieldEdited(f.root, 'asset_cards', [preUpgradeDefault, preUpgradeCustom, other], {
      source: 'user',
    });
  });
  expect(cards(f).slice(0, 2)).toEqual(upgradedBefore);

  // Real mutations or omitting non-default metadata / details still fail closed.
  const tamperedCases = [
    [card('harbor', 'Tampered'), preUpgradeCustom, other],
    [
      assetCardSchema.parse({ ...preUpgradeDefault, identity: { aliases: ['injected'] } }),
      preUpgradeCustom,
      other,
    ],
    [
      assetCardSchema.parse({ ...preUpgradeDefault, authorProfile: { domain: 'planned' } }),
      preUpgradeCustom,
      other,
    ],
    [
      preUpgradeDefault,
      assetCardSchema.parse({
        ...card('citadel', 'Citadel'),
        authorProfile: { domain: 'planned' },
        details: { body: 'immutable-via-raw' },
      }),
      other,
    ],
    [
      preUpgradeDefault,
      assetCardSchema.parse({
        ...card('citadel', 'Citadel'),
        identity: { aliases: ['Keep'] },
        details: { body: 'immutable-via-raw' },
      }),
      other,
    ],
    [
      preUpgradeDefault,
      assetCardSchema.parse({
        ...card('citadel', 'Citadel'),
        identity: { aliases: ['Keep'] },
        authorProfile: { domain: 'planned' },
      }),
      other,
    ],
  ];
  for (const candidate of tamperedCases) {
    await expect(
      withProjectLock(f.root, () =>
        f.host.assertLocationCardWriteAllowed(candidate, new AbortController().signal),
      ),
    ).rejects.toThrow('location-native-author-required');
  }
});
