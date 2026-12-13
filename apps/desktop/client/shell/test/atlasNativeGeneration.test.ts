import { writeFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { domain, fixture } from './atlasNative.fixture';
import { saveProject } from '../main/sync';
import {
  applyTerrainBrush,
  cloneJson,
  GEOGRAPHY_GENERATOR_VERSION,
  isRecord,
  type AtlasCommand,
  type GenerationRequest,
} from '@closure/shared-contracts/atlas';
import { atlasGenerationAdoptionCommand } from '../main/atlas/generation';
import { nativeSourceHash } from '../main/runtime/piDurable/nativeOperationTool';

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function setup() {
  const f = await fixture();
  const command: AtlasCommand = {
    ...f.command('generation-setup'),
    preconditions: [
      { collection: 'domains', id: 'world', version: null },
      { collection: 'frames', id: 'frame', version: null },
      { collection: 'maps', id: 'map', version: null },
      { collection: 'layers', id: 'layer', version: null },
    ],
    deltas: [
      { op: 'put', collection: 'domains', id: 'world', value: domain() },
      {
        op: 'put',
        collection: 'frames',
        id: 'frame',
        value: {
          frameId: 'frame',
          domainId: 'world',
          version: 0,
          spaceKind: 'metric',
          unit: 'km',
          precision: '1',
        },
      },
      {
        op: 'put',
        collection: 'maps',
        id: 'map',
        value: {
          mapId: 'map',
          domainId: 'world',
          frameId: 'frame',
          title: '世界',
          viewKind: 'region',
          version: 0,
          submapLinks: [],
        },
      },
      {
        op: 'put',
        collection: 'layers',
        id: 'layer',
        value: {
          layerId: 'layer',
          mapId: 'map',
          title: '地理',
          version: 0,
          order: 0,
          visible: true,
          locked: false,
        },
      },
    ],
  };
  expect(await f.host.execute({ kind: 'edit', command })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied', revision: 1 } },
  });
  return f;
}
const request = (baseRevision = 1): GenerationRequest => ({
  generatorVersion: GEOGRAPHY_GENERATOR_VERSION,
  seed: 'native-local-seed',
  baseRevision,
  mapId: 'map',
  layerId: 'layer',
  domainId: 'world',
  frameId: 'frame',
  idPrefix: 'local',
  width: 8,
  height: 8,
  origin: { x: 0, y: 0 },
  cellSize: 1,
  waterLevel: 0.25,
  settlementCount: 2,
  riverCount: 1,
  regionCount: 1,
  template: 'fantasy',
});
async function ready(f: Fixture, operationId = 'generate', parameters = request()) {
  const result = await f.host.generate({ kind: 'generate', operationId, request: parameters });
  expect(result).toMatchObject({
    status: 'settled',
    candidate: { status: 'ready', seed: parameters.seed, baseRevision: parameters.baseRevision },
  });
  if (result.status !== 'settled' || result.candidate.status !== 'ready')
    throw new Error('Actual ready native outcome required.');
  return result;
}
const adoption = (candidateId: string, operationId = 'adopt', baseRevision = 1) => ({
  operationId,
  candidateId,
  baseRevision,
});
async function zeroModels(f: Fixture) {
  expect(await f.runtime.adapter.all('SELECT * FROM closure_pi_attempts')).toEqual([]);
  expect(f.providerCalls).toBe(0);
}

it('native local generation confirms an exact seeded ready candidate without changing Atlas bytes or creating model attempts', async () => {
  const f = await setup(),
    before = f.bytes();
  for (const template of ['fantasy', 'modern', 'game'] as const) {
    const result = await ready(f, `generate-${template}`, { ...request(), template });
    expect(result.candidate.generatorVersion).toBe(GEOGRAPHY_GENERATOR_VERSION);
    expect(result.candidate.adoptionDeltas.length).toBeGreaterThan(0);
    expect(result.candidate.stages).toContain('candidate');
    expect(result.candidate.coverage).toMatchObject({ terrain: true, physicalScale: 'known' });
    expect(
      await f.runtime.adapter.all(
        'SELECT status FROM closure_pi_occurrences WHERE occurrence_key=?',
        result.native.occurrenceKey,
      ),
    ).toEqual([{ status: 'confirmed' }]);
    expect(f.bytes()).toBe(before);
  }
  await zeroModels(f);
});

it('completed native candidate adoption uses exact native deltas and a real conditional Atlas receipt', async () => {
  const f = await setup(),
    generated = await ready(f);
  const input = adoption(generated.candidateId);
  const result = await f.host.adoptGeneration(input);
  expect(result).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied', revision: 2 }, warnings: [] },
  });
  const bytes = f.bytes(),
    saved = await f.host.read(),
    history = saved.history.at(-1);
  expect(history?.generationAdoption).toEqual({
    candidateId: generated.candidateId,
    generatorVersion: GEOGRAPHY_GENERATOR_VERSION,
    seed: generated.candidate.seed,
  });
  expect(saved.objects['local:terrain'].adoption).toBe('adopted');
  expect(saved.objects['local:terrain'].authored).not.toBe(true);
  for (const d of generated.candidate.adoptionDeltas)
    if (d.op === 'put') {
      expect(saved[d.collection][d.id]).toMatchObject({ ...d.value, version: expect.any(Number) });
    }
  if (result.status !== 'settled') throw new Error('Actual native adoption receipt required.');
  expect(
    await f.runtime.adapter.all(
      'SELECT status FROM closure_pi_occurrences WHERE occurrence_key=?',
      result.native.occurrenceKey,
    ),
  ).toEqual([{ status: 'confirmed' }]);
  await f.cold();
  expect(await f.host.adoptGeneration(input)).toEqual(result);
  expect(f.bytes()).toBe(bytes);
  expect(await f.host.reconcile('adopt')).toMatchObject({
    status: 'settled',
    delivery: { receipt: result.delivery.receipt },
  });
  const identity = { projectId: f.projectId, actor: { id: f.authorId, kind: 'author' as const } };
  expect(
    await f.host.execute({
      kind: 'undo',
      targetOperationId: 'adopt',
      identity: { ...identity, operationId: 'undo-adopt', baseRevision: 2 },
    }),
  ).toMatchObject({ status: 'settled', delivery: { receipt: { status: 'applied', revision: 3 } } });
  expect((await f.host.read()).objects).toEqual({});
  expect(
    await f.host.execute({
      kind: 'redo',
      targetOperationId: 'adopt',
      identity: { ...identity, operationId: 'redo-adopt', baseRevision: 3 },
    }),
  ).toMatchObject({ status: 'settled', delivery: { receipt: { status: 'applied', revision: 4 } } });
  expect((await f.host.read()).objects['local:terrain'].adoption).toBe('adopted');
  await zeroModels(f);
});

it('renderer candidate metadata and changed adoption deltas cannot authorize generated geometry', async () => {
  const f = await setup(),
    generated = await ready(f),
    before = f.bytes();
  const command = atlasGenerationAdoptionCommand(
    f.projectId,
    f.authorId,
    'forged-metadata',
    generated.candidateId,
    generated.candidate,
  );
  expect(await f.host.execute({ kind: 'edit', command })).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'rejected' } },
  });
  expect(
    await f.host.execute({
      kind: 'edit',
      command: { ...command, operationId: 'changed-deltas', deltas: [] },
    }),
  ).toMatchObject({ status: 'settled', delivery: { receipt: { status: 'rejected' } } });
  const { generationAdoption: _metadata, ...withoutMetadata } = command;
  expect(
    await f.host.execute({
      kind: 'edit',
      command: { ...withoutMetadata, operationId: 'omitted-metadata' },
    }),
  ).toMatchObject({
    status: 'settled',
    delivery: {
      receipt: { status: 'rejected', diagnostics: [{ code: 'generation-adoption-authority' }] },
    },
  });
  await expect(f.host.adoptGeneration(adoption('renderer-only'))).rejects.toThrow(
    'generation-candidate-id-invalid',
  );
  const extras = { ...adoption(generated.candidateId), deltas: generated.candidate.adoptionDeltas };
  await expect(f.host.adoptGeneration(extras)).rejects.toThrow();
  expect(f.bytes()).toBe(before);
  await zeroModels(f);
});

it('native generation replay preserves the completed candidate and rejects operation identity collisions', async () => {
  const f = await setup(),
    generated = await ready(f),
    expected = cloneJson(generated),
    bytes = f.bytes();
  generated.candidate.adoptionDeltas.splice(0);
  await f.cold();
  expect(
    await f.host.generate({ kind: 'generate', operationId: 'generate', request: request() }),
  ).toEqual(expected);
  await expect(
    f.host.generate({
      kind: 'generate',
      operationId: 'generate',
      request: { ...request(), seed: 'collision' },
    }),
  ).rejects.toThrow('operation-id-conflict');
  await expect(
    f.host.execute({ kind: 'edit', command: f.command('generate', 1, 'collision', 1) }),
  ).rejects.toThrow('operation-id-conflict');
  const settle = f.runtime.services.settleLeafOccurrence.bind(f.runtime.services);
  vi.spyOn(f.runtime.services, 'settleLeafOccurrence').mockImplementation((key, result, tx) => {
    if (
      result.status === 'confirmed' &&
      isRecord(result.evidence) &&
      result.evidence.kind === 'native-atlas-generation'
    )
      throw new Error('actual compute settlement failure');
    return settle(key, result, tx);
  });
  expect(
    await f.host.generate({ kind: 'generate', operationId: 'unknown-compute', request: request() }),
  ).toMatchObject({ status: 'unknown' });
  vi.restoreAllMocks();
  await f.cold();
  expect(
    await f.host.generate({ kind: 'generate', operationId: 'unknown-compute', request: request() }),
  ).toMatchObject({ status: 'unknown' });
  const rows = await f.runtime.adapter.all<{ id: number; record: string }>(
    "SELECT id,record FROM entries WHERE json_extract(record,'$.data.packet.operationId')=?",
    'unknown-compute',
  );
  expect(rows).toHaveLength(1);
  const id = `atlas-gen:${rows[0].id}:${nativeSourceHash(JSON.parse(rows[0].record).data)}`;
  await expect(f.host.adoptGeneration(adoption(id))).rejects.toThrow(
    'generation-candidate-not-ready',
  );
  expect(f.bytes()).toBe(bytes);
  const settleCommand = f.runtime.services.settleLeafOccurrenceQueued.bind(f.runtime.services);
  vi.spyOn(f.runtime.services, 'settleLeafOccurrenceQueued').mockImplementation(
    async (key, result) => {
      if (result.status === 'confirmed') throw new Error('actual adoption settlement failure');
      return settleCommand(key, result);
    },
  );
  expect(await f.host.adoptGeneration(adoption(expected.candidateId))).toMatchObject({
    status: 'unknown',
  });
  const installed = f.bytes();
  expect(installed).not.toBe(bytes);
  await expect(
    f.host.execute({ kind: 'edit', command: f.command('stop-overwrite', 2, 'refused', 1) }),
  ).rejects.toThrow('prior-native-outcome-unknown');
  await f.cold();
  const reconciled = await f.host.reconcile('adopt');
  expect(reconciled).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' }, warnings: [{ code: 'native-reconciled' }] },
  });
  expect(await f.host.adoptGeneration(adoption(expected.candidateId))).toEqual(reconciled);
  expect(f.bytes()).toBe(installed);
  await zeroModels(f);
});

it('changed Atlas base or project source refuses completed-candidate adoption and preserves current bytes', async () => {
  const f = await setup(),
    generated = await ready(f),
    original = f.bytes();
  writeFileSync(f.atlasPath, `${original}\n`);
  await expect(f.host.adoptGeneration(adoption(generated.candidateId))).rejects.toThrow(
    'generation-base-changed',
  );
  expect(f.bytes()).toBe(`${original}\n`);
  writeFileSync(f.atlasPath, original);
  expect(
    await f.host.execute({
      kind: 'edit',
      command: f.command(
        'actual-manual-edit',
        1,
        '已改世界',
        (await f.host.read()).domains.world.version,
      ),
    }),
  ).toMatchObject({ status: 'settled', delivery: { receipt: { status: 'applied', revision: 2 } } });
  const edited = f.bytes();
  await expect(
    f.host.adoptGeneration(adoption(generated.candidateId, 'stale-adopt', 2)),
  ).rejects.toThrow('generation-base-changed');
  const fresh = await ready(f, 'fresh-compute', request(2));
  f.document.meta.name = 'Actual changed project source';
  saveProject(f.root, f.document);
  await expect(
    f.host.adoptGeneration(adoption(fresh.candidateId, 'changed-source', 2)),
  ).rejects.toThrow('project-source-changed');
  expect(f.bytes()).toBe(edited);
  await zeroModels(f);
});

it('admitted generation cancellation settles a real cancelled outcome and cannot be adopted', async () => {
  const f = await setup(),
    before = f.bytes(),
    abort = new AbortController(),
    pre = new AbortController();
  pre.abort();
  await expect(
    f.host.generate(
      { kind: 'generate', operationId: 'pre-abort', request: request() },
      { signal: pre.signal },
    ),
  ).rejects.toThrow();
  const dispatch = f.runtime.services.markLeafDispatchingQueued.bind(f.runtime.services);
  vi.spyOn(f.runtime.services, 'markLeafDispatchingQueued').mockImplementation(
    async (leaf, guard) => {
      await dispatch(leaf, guard);
      if (
        isRecord(leaf.params) &&
        isRecord(leaf.params.event) &&
        leaf.params.event.kind === 'generation'
      )
        abort.abort();
    },
  );
  const result = await f.host.generate(
    { kind: 'generate', operationId: 'cancelled-compute', request: request() },
    { signal: abort.signal },
  );
  expect(result).toMatchObject({
    status: 'settled',
    candidate: {
      status: 'cancelled',
      deltas: [],
      adoptionDeltas: [],
      diagnostics: [{ code: 'generation-cancelled' }],
    },
  });
  if (result.status !== 'settled') throw new Error('Actual cancelled local outcome required.');
  expect(
    await f.runtime.adapter.all(
      'SELECT status FROM closure_pi_occurrences WHERE occurrence_key=?',
      result.native.occurrenceKey,
    ),
  ).toEqual([{ status: 'confirmed' }]);
  await expect(f.host.adoptGeneration(adoption(result.candidateId))).rejects.toThrow(
    'generation-candidate-not-ready',
  );
  expect(f.bytes()).toBe(before);
  await zeroModels(f);
});

it('unknown hard constraints and unsupported generator versions never become adoption permission', async () => {
  const f = await setup(),
    bytes = f.bytes();
  const parameters: GenerationRequest[] = [
    {
      ...request(),
      constraints: [
        { kind: 'unknown', description: 'unverified source geography', strength: 'hard' },
      ],
    },
    { ...request(), generatorVersion: 'future-generator/2' },
  ];
  for (const [index, input] of parameters.entries()) {
    const result = await f.host.generate({
      kind: 'generate',
      operationId: `non-ready-${index}`,
      request: input,
    });
    expect(result).toMatchObject({
      status: 'settled',
      candidate: { status: index === 0 ? 'unknown' : 'unsupported', adoptionDeltas: [] },
    });
    if (result.status !== 'settled') throw new Error('Actual non-ready local outcome required.');
    await expect(
      f.host.adoptGeneration(adoption(result.candidateId, `refused-${index}`)),
    ).rejects.toThrow('generation-candidate-not-ready');
  }
  expect(f.bytes()).toBe(bytes);
  await zeroModels(f);
});

it('actual saved-field rebuild retains locked authored content and uses its exact terrain version', async () => {
  const f = await setup(),
    initial = await ready(f);
  expect(await f.host.adoptGeneration(adoption(initial.candidateId))).toMatchObject({
    status: 'settled',
    delivery: { receipt: { status: 'applied' } },
  });
  const workspace = await f.host.read(),
    terrain = workspace.objects['local:terrain'];
  if (terrain.geometry?.type !== 'terrain') throw new Error('Actual saved terrain required.');
  const authored = {
    ...terrain,
    geometry: applyTerrainBrush(terrain.geometry, {
      center: { x: 4, y: 4 },
      radius: 2,
      strength: 0.05,
      mode: 'raise',
    }),
    authored: true,
    locks: [{ ownerId: f.authorId, reason: 'Keep authored height field' }],
  };
  expect(
    await f.host.execute({
      kind: 'edit',
      command: {
        ...f.command('author-terrain', workspace.revision),
        preconditions: [{ collection: 'objects', id: terrain.objectId, version: terrain.version }],
        deltas: [{ op: 'put', collection: 'objects', id: terrain.objectId, value: authored }],
      },
    }),
  ).toMatchObject({ status: 'settled', delivery: { receipt: { status: 'applied' } } });
  const saved = await f.host.read(),
    bytes = f.bytes();
  const result = await f.host.generate({
    kind: 'rebuild',
    operationId: 'rebuild',
    terrainObjectId: terrain.objectId,
  });
  expect(result).toMatchObject({
    status: 'settled',
    candidate: { status: 'ready', seed: request().seed, baseRevision: saved.revision },
  });
  if (result.status !== 'settled' || result.candidate.status !== 'ready')
    throw new Error('Actual ready rebuild required.');
  const rows = await f.runtime.adapter.all<{ record: string }>(
    "SELECT record FROM entries WHERE json_extract(record,'$.data.packet.operationId')=?",
    'rebuild',
  );
  expect(rows).toHaveLength(1);
  const original = JSON.parse(rows[0].record).data.event.request;
  expect(original.rebuild).toEqual({
    terrainObjectId: terrain.objectId,
    terrainVersion: saved.objects[terrain.objectId].version,
  });
  expect(original.inputTerrain).toEqual(saved.objects[terrain.objectId].geometry);
  expect(f.bytes()).toBe(bytes);
  expect(
    await f.host.adoptGeneration(adoption(result.candidateId, 'adopt-rebuild', saved.revision)),
  ).toMatchObject({ status: 'settled', delivery: { receipt: { status: 'applied' } } });
  const rebuilt = await f.host.read();
  expect(rebuilt.objects[terrain.objectId]).toEqual(saved.objects[terrain.objectId]);
  for (const object of Object.values(saved.objects).filter((o) => o.kind === 'settlement'))
    expect(rebuilt.objects[object.objectId]).toEqual(object);
  await zeroModels(f);
});
