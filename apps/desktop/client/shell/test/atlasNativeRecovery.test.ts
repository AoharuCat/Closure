import { existsSync, writeFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { saveProject } from '../main/sync';
import { createEmptyAtlas, serializeAtlasDocument } from '@closure/shared-contracts/atlas';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { fixture } from './atlasNative.fixture';

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function rows(f: Fixture, operationId: string) {
  return f.runtime.adapter.all<{
    status: string;
    authority_json: string;
    evidence_json: string | null;
  }>(
    `SELECT o.status,o.authority_json,o.evidence_json FROM entries e LEFT JOIN closure_pi_occurrences o
      ON o.occurrence_key=('atlas:'||json_extract(e.record,'$.conversationId')||':'||json_extract(e.record,'$.data.packet.operationId')||':leaf')
      WHERE json_extract(e.record,'$.kind')='closure.atlas-action' AND json_extract(e.record,'$.data.packet.operationId')=?`,
    operationId,
  );
}
async function zeroModels(f: Fixture) {
  expect(await f.runtime.adapter.all('SELECT * FROM closure_pi_attempts')).toEqual([]);
  expect(f.providerCalls).toBe(0);
}

it('post-append cancellation before leaf admission records native no-effect without approval and permits the next real command', async () => {
  const f = await fixture(),
    abort = new AbortController();
  const register = f.runtime.authority.registerToolManifestQueued.bind(f.runtime.authority);
  vi.spyOn(f.runtime.authority, 'registerToolManifestQueued').mockImplementation(
    async (manifest, guard) => {
      abort.abort();
      return register(manifest, guard);
    },
  );
  const request = { kind: 'edit' as const, command: f.command('cancel-before-leaf') };
  expect(await f.host.execute(request, { signal: abort.signal })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'cancelled', changes: [] } },
  });
  expect(existsSync(f.atlasPath)).toBe(false);
  const actual = await rows(f, 'cancel-before-leaf');
  expect(actual).toHaveLength(1);
  expect(actual[0].status).toBe('failed-no-effect');
  expect(JSON.parse(actual[0].authority_json).permissions).toEqual(['discussion']);
  expect(JSON.parse(actual[0].evidence_json!)).toMatchObject({
    kind: 'native-atlas-no-effect',
    basis: 'never-dispatched',
  });
  expect(
    await f.runtime.adapter.all(
      'SELECT * FROM closure_pi_decisions WHERE tool_id=?',
      'atlas_author_command',
    ),
  ).toEqual([]);
  vi.restoreAllMocks();
  expect(
    await f.host.execute({ kind: 'edit', command: f.command('next-real-command') }),
  ).toMatchObject({ status: 'settled', delivery: { receipt: { status: 'applied', revision: 1 } } });
  const bytes = f.bytes();
  await f.cold();
  expect(await f.host.execute(request)).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'cancelled' } },
  });
  expect(f.bytes()).toBe(bytes);
  await zeroModels(f);
});

it('cancellation at the prepared-to-dispatch guard settles no-effect and permits another command', async () => {
  const f = await fixture(),
    abort = new AbortController();
  const dispatch = f.runtime.services.markLeafDispatchingQueued.bind(f.runtime.services);
  vi.spyOn(f.runtime.services, 'markLeafDispatchingQueued').mockImplementation(
    async (leaf, guard) => {
      abort.abort();
      return dispatch(leaf, guard);
    },
  );
  expect(
    await f.host.execute(
      { kind: 'edit', command: f.command('cancel-prepared') },
      { signal: abort.signal },
    ),
  ).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'cancelled', changes: [] } },
  });
  expect((await rows(f, 'cancel-prepared'))[0].status).toBe('failed-no-effect');
  expect(existsSync(f.atlasPath)).toBe(false);
  vi.restoreAllMocks();
  expect(
    await f.host.execute({ kind: 'edit', command: f.command('after-prepared-cancel') }),
  ).toMatchObject({ status: 'settled', delivery: { receipt: { status: 'applied', revision: 1 } } });
  await zeroModels(f);
});

async function coldAdmissionRecovery(phase: 'absent' | 'prepared') {
  const f = await fixture();
  expect(await f.host.execute({ kind: 'edit', command: f.command('baseline') })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
  const before = f.bytes(),
    version = (await f.host.read()).domains.world.version,
    queue = f.runtime.adapter.transactionSyncQueued.bind(f.runtime.adapter);
  let unavailable = false;
  vi.spyOn(f.runtime.adapter, 'transactionSyncQueued').mockImplementation(
    <T>(action: (tx: BetterSqliteTransactionContext) => T): Promise<T> =>
      unavailable
        ? Promise.reject(new Error('actual queued persistence unavailable'))
        : queue(action),
  );
  if (phase === 'absent') {
    const register = f.runtime.authority.registerToolManifestQueued.bind(f.runtime.authority);
    vi.spyOn(f.runtime.authority, 'registerToolManifestQueued').mockImplementation((...args) => {
      unavailable = true;
      return register(...args);
    });
  } else {
    const dispatch = f.runtime.services.markLeafDispatchingQueued.bind(f.runtime.services);
    vi.spyOn(f.runtime.services, 'markLeafDispatchingQueued').mockImplementation((...args) => {
      unavailable = true;
      return dispatch(...args);
    });
  }
  const result = await f.host.execute({
    kind: 'edit',
    command: f.command(`interrupted-${phase}`, 1, 'not installed', version),
  });
  expect(result).toMatchObject({ status: 'unknown' });
  if (result.status !== 'unknown')
    throw new Error('Actual unavailable native persistence must remain unknown.');
  expect(result.reason).toContain('no-effect-persistence');
  expect(result.reason).toContain('unknown-persistence');
  expect(f.bytes()).toBe(before);
  vi.restoreAllMocks();
  expect((await rows(f, `interrupted-${phase}`))[0].status).toBe(
    phase === 'absent' ? null : 'prepared',
  );
  await f.cold();
  const recovered = await f.host.reconcile(`interrupted-${phase}`);
  expect(recovered).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'failed', changes: [] } },
  });
  expect((await rows(f, `interrupted-${phase}`))[0].status).toBe('failed-no-effect');
  expect(f.bytes()).toBe(before);
  expect(
    await f.host.execute({
      kind: 'edit',
      command: f.command(`next-${phase}`, 1, 'next actual author', version),
    }),
  ).toMatchObject({ status: 'settled', delivery: { receipt: { status: 'applied', revision: 2 } } });
  await zeroModels(f);
}
it('cold absent admission recovery proves no dispatch and preserves the actual prior Atlas snapshot', () =>
  coldAdmissionRecovery('absent'));
it('cold prepared admission recovery proves no dispatch and preserves the actual prior Atlas snapshot', () =>
  coldAdmissionRecovery('prepared'));

it('captured frame refusal before repository CAS records native no-effect and preserves the entire file', async () => {
  const f = await fixture();
  expect(await f.host.execute({ kind: 'edit', command: f.command('baseline') })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
  const before = f.bytes(),
    version = (await f.host.read()).domains.world.version,
    dispatch = f.runtime.services.markLeafDispatchingQueued.bind(f.runtime.services);
  vi.spyOn(f.runtime.services, 'markLeafDispatchingQueued').mockImplementation(async (...args) => {
    await dispatch(...args);
    f.sender.mainFrame = { url: f.sender.mainFrame.url };
  });
  expect(
    await f.host.execute({
      kind: 'edit',
      command: f.command('frame-before-cas', 1, 'not installed', version),
    }),
  ).toMatchObject({ status: 'settled', delivery: { receipt: { status: 'failed', changes: [] } } });
  expect((await rows(f, 'frame-before-cas'))[0].status).toBe('failed-no-effect');
  expect(f.bytes()).toBe(before);
  await zeroModels(f);
});

it('actual project source refusal before replacement records no-effect and leaves the next fresh author command usable', async () => {
  const f = await fixture();
  expect(await f.host.execute({ kind: 'edit', command: f.command('baseline') })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
  const before = f.bytes(),
    version = (await f.host.read()).domains.world.version,
    dispatch = f.runtime.services.markLeafDispatchingQueued.bind(f.runtime.services);
  vi.spyOn(f.runtime.services, 'markLeafDispatchingQueued').mockImplementation(async (...args) => {
    await dispatch(...args);
    f.document.meta.name = 'Actual new source';
    saveProject(f.root, f.document);
  });
  expect(
    await f.host.execute({
      kind: 'edit',
      command: f.command('source-before-cas', 1, 'not installed', version),
    }),
  ).toMatchObject({ status: 'settled', delivery: { receipt: { status: 'failed', changes: [] } } });
  expect((await rows(f, 'source-before-cas'))[0].status).toBe('failed-no-effect');
  expect(f.bytes()).toBe(before);
  vi.restoreAllMocks();
  expect(
    await f.host.execute({
      kind: 'edit',
      command: f.command('after-source-refusal', 1, 'fresh source admitted', version),
    }),
  ).toMatchObject({ status: 'settled', delivery: { receipt: { status: 'applied', revision: 2 } } });
  await zeroModels(f);
});

async function installedWithSettlementFailure() {
  const f = await fixture();
  vi.spyOn(f.runtime.services, 'settleLeafOccurrence').mockImplementation((_key, result) => {
    throw new Error(`actual native settlement unavailable:${result.status}`);
  });
  const result = await f.host.execute({ kind: 'edit', command: f.command('installed-unsettled') });
  expect(result).toMatchObject({ status: 'unknown' });
  if (result.status !== 'unknown')
    throw new Error('An installed but unsettled file must stay unknown.');
  expect(result.reason).toContain(
    'operation: Error: actual native settlement unavailable:confirmed',
  );
  expect(result.reason).toContain(
    'unknown-persistence: Error: actual native settlement unavailable:unknown',
  );
  const actual = await rows(f, 'installed-unsettled');
  expect(actual[0].status).toBe('dispatching');
  expect(JSON.parse(actual[0].evidence_json!)).toMatchObject({
    kind: 'native-atlas-replacement-attempt',
  });
  expect(JSON.parse(f.bytes()).domains.world.title).toBe('常规世界');
  return f;
}
it('persistent settlement failure after a real install returns typed unknown with both errors then cold exact reconciliation confirms once', async () => {
  const f = await installedWithSettlementFailure(),
    installed = f.bytes();
  await expect(
    f.host.execute({ kind: 'edit', command: f.command('stop-overwrite', 1, 'not installed', 1) }),
  ).rejects.toThrow('prior-native-outcome-unknown');
  const retry = await f.host.reconcile('installed-unsettled');
  expect(retry).toMatchObject({ status: 'unknown' });
  if (retry.status !== 'unknown') throw new Error('Unavailable confirmation must remain unknown.');
  expect(retry.reason).toContain('reconcile-confirmation');
  expect(retry.reason).toContain('unknown-persistence');
  expect(f.bytes()).toBe(installed);
  vi.restoreAllMocks();
  await f.cold();
  expect(await f.host.reconcile('installed-unsettled')).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' }, warnings: [{ code: 'native-reconciled' }] },
  });
  expect(f.bytes()).toBe(installed);
  expect(
    await f.host.execute({ kind: 'edit', command: f.command('installed-unsettled') }),
  ).toMatchObject({ status: 'settled', delivery: { receipt: { status: 'applied' } } });
  expect(f.bytes()).toBe(installed);
  await zeroModels(f);
});
it('a durable replacement-attempt marker keeps a different valid snapshot unknown and forbids a new overwrite', async () => {
  const f = await installedWithSettlementFailure();
  const different = serializeAtlasDocument(createEmptyAtlas(f.projectId));
  writeFileSync(f.atlasPath, different);
  vi.restoreAllMocks();
  await f.cold();
  expect(await f.host.reconcile('installed-unsettled')).toMatchObject({ status: 'unknown' });
  await expect(
    f.host.execute({ kind: 'edit', command: f.command('cannot-clear-attempt') }),
  ).rejects.toThrow('prior-native-outcome-unknown');
  expect(f.bytes()).toBe(different);
  await zeroModels(f);
});
