import { expect, it } from 'vitest';
import { worldFieldClaimSchema } from '../src/contracts/world-field-evidence';
import { worldPatchSchema, type WorldPatch } from '../src/contracts/world-state';
import {
  applyPatches,
  compareWorldPatchOrder,
  parseWorldStatePointer,
} from '../src/contracts/world-state-reduce';

function claim() {
  return {
    patch: {
      id: 'increment',
      sliceId: 'episode-2:2',
      subjectId: 'hero',
      path: '/health',
      op: 'increment',
      value: -3,
      storyTime: 2,
      source: 'derived',
      axis: 'physical',
    },
    generationWitness: {
      episodeId: 'episode-2',
      generation: 1,
      sourceRef: {
        work: { namespace: 'project', workId: 'work', registryId: '00001' },
        domain: 'world-generation',
        sourceId: 'episode-2',
        clock: 'source-generation',
        revision: '1:published',
      },
      basis: { sourceRefs: [] },
    },
    outcome: 'applied',
    relation: 'temporal-successor',
    issues: [],
    semanticVerification: 'unverified',
    derivation: {
      kind: 'increment',
      baseValue: 10,
      delta: -3,
      resultValue: 7,
      basePatchId: 'base',
    },
  };
}

it('CR48 rejects false finite arithmetic including overflow and preserves exact canonical floating point sums', () => {
  const schema = worldFieldClaimSchema.shape.derivation;
  for (const derivation of [
    { kind: 'increment', baseValue: 10, delta: -3, resultValue: 999, basePatchId: 'base' },
    {
      kind: 'increment',
      baseValue: Number.MAX_VALUE,
      delta: Number.MAX_VALUE,
      resultValue: Number.MAX_VALUE,
      basePatchId: 'base',
    },
    { kind: 'increment', baseValue: 0.1, delta: 0.2, resultValue: 0.3, basePatchId: 'base' },
  ])
    expect(schema.safeParse(derivation).success).toBe(false);
  expect(
    schema.safeParse({
      kind: 'increment',
      baseValue: 0.1,
      delta: 0.2,
      resultValue: 0.1 + 0.2,
      basePatchId: 'base',
    }).success,
  ).toBe(true);
});

it('CR48 rejects within claim outcome op delta and self reference contradictions without rejecting legacy claims', () => {
  const valid = claim();
  expect(worldFieldClaimSchema.safeParse(valid).success).toBe(true);
  for (const value of [
    { ...valid, outcome: 'unresolved' },
    { ...valid, outcome: 'removed' },
    { ...valid, patch: { ...valid.patch, op: 'replace' } },
    { ...valid, patch: { ...valid.patch, value: -2 } },
    { ...valid, patch: { ...valid.patch, value: '-3' } },
    { ...valid, derivation: { ...valid.derivation, basePatchId: valid.patch.id } },
  ])
    expect(worldFieldClaimSchema.safeParse(value).success).toBe(false);
  const { derivation: _derivation, ...legacy } = valid;
  expect(worldFieldClaimSchema.safeParse(legacy).success).toBe(true);
  expect(worldFieldClaimSchema.safeParse({ ...legacy, outcome: 'unresolved' }).success).toBe(true);
});

it('CR48 validates absolute operation and prior ID while preserving root field and optional historical semantics', () => {
  const original = claim();
  const valid = {
    ...original,
    patch: { ...original.patch, op: 'replace', value: 30 },
    derivation: { kind: 'absolute-reset', previousPatchId: 'earlier', numericValue: 30 },
  };
  expect(worldFieldClaimSchema.safeParse(valid).success).toBe(true);
  for (const value of [
    { ...valid, outcome: 'removed' },
    { ...valid, outcome: 'unresolved' },
    { ...valid, patch: { ...valid.patch, op: 'increment' } },
    { ...valid, derivation: { ...valid.derivation, numericValue: 31 } },
    { ...valid, derivation: { ...valid.derivation, previousPatchId: valid.patch.id } },
    { ...valid, patch: { ...valid.patch, value: { nested: 30 } } },
  ])
    expect(worldFieldClaimSchema.safeParse(value).success).toBe(false);
  expect(
    worldFieldClaimSchema.safeParse({
      ...valid,
      patch: { ...valid.patch, path: '', value: { health: 30, other: 9 } },
    }).success,
  ).toBe(true);
  expect(
    worldFieldClaimSchema.safeParse({ ...valid, derivation: { kind: 'absolute-reset' } }).success,
  ).toBe(true);
});

it('optional derivation preserves legacy absence and accepts the exact flat numeric union', () => {
  const schema = worldFieldClaimSchema.shape.derivation;
  expect(schema.parse(undefined)).toBeUndefined();
  expect(
    schema.parse({
      kind: 'increment',
      baseValue: 10,
      delta: -3,
      resultValue: 7,
      basePatchId: 'base',
    }),
  ).toEqual({
    kind: 'increment',
    baseValue: 10,
    delta: -3,
    resultValue: 7,
    basePatchId: 'base',
  });
  for (const value of [
    { kind: 'absolute-reset' },
    { kind: 'absolute-reset', previousPatchId: 'prior' },
    { kind: 'absolute-reset', numericValue: 30, previousPatchId: 'prior' },
  ])
    expect(schema.parse(value)).toEqual(value);
});
it('numeric derivations reject nonfinite values unknown members and missing required increment proof', () => {
  const schema = worldFieldClaimSchema.shape.derivation;
  const valid = {
    kind: 'increment',
    baseValue: 10,
    delta: -3,
    resultValue: 7,
    basePatchId: 'base',
  };
  for (const value of [
    { ...valid, baseValue: Number.NaN },
    { ...valid, delta: Number.POSITIVE_INFINITY },
    { ...valid, resultValue: Number.NEGATIVE_INFINITY },
    { ...valid, basePatchId: '' },
    { ...valid, ancestors: ['hidden'] },
    { kind: 'increment', baseValue: 10, delta: -3, resultValue: 7 },
    { kind: 'absolute-reset', numericValue: {} },
    { kind: 'absolute-reset', numericValue: Number.NaN },
    { kind: 'absolute-reset', previousPatchId: '' },
    { kind: 'absolute-reset', payload: { secret: 10 } },
  ])
    expect(schema.safeParse(value).success).toBe(false);
});
it('derivation references reuse the existing patch ID schema without a parallel ID rule', () => {
  const schema = worldFieldClaimSchema.shape.derivation;
  for (const id of ['', 'current-patch', '长'.repeat(1000)]) {
    const expected = worldPatchSchema.shape.id.safeParse(id).success;
    expect(
      schema.safeParse({
        kind: 'increment',
        baseValue: 1,
        delta: 2,
        resultValue: 3,
        basePatchId: id,
      }).success,
    ).toBe(expected);
    expect(
      schema.safeParse({ kind: 'absolute-reset', previousPatchId: id, numericValue: 3 }).success,
    ).toBe(expected);
  }
});
it('canonical ordering remains story time then source with stable input ties in sequential traces', () => {
  const patch = (
    id: string,
    time: number,
    value: number,
    source: WorldPatch['source'],
    op: WorldPatch['op'],
  ): WorldPatch => ({
    id,
    sliceId: 'slice',
    subjectId: 'hero',
    storyTime: time,
    value,
    source,
    op,
    path: '/health',
    axis: 'physical',
  });
  const input = [
    patch('amendment', 1, 3, 'amendment', 'increment'),
    patch('base', 0, 10, 'derived', 'replace'),
    patch('z-first', 1, 1, 'derived', 'increment'),
    patch('a-second', 1, 2, 'derived', 'increment'),
  ];
  const before = structuredClone(input);
  const ordered = input.slice().sort(compareWorldPatchOrder);
  expect(ordered.map((p) => p.id)).toEqual(['base', 'z-first', 'a-second', 'amendment']);
  let state = {};
  for (const p of ordered) state = applyPatches(state, [p]).state;
  expect(state).toEqual({ health: 16 });
  expect(applyPatches({}, input).state).toEqual(state);
  expect(input).toEqual(before);
});
it('canonical root and escaped pointer access matches actual reducer values and rejects invalid pointers', () => {
  expect(parseWorldStatePointer('')).toEqual([]);
  expect(parseWorldStatePointer('/hp~1alt~0key')).toEqual(['hp/alt~key']);
  expect(parseWorldStatePointer('/~01')).toEqual(['~1']);
  expect(parseWorldStatePointer('bad')).toBeNull();
  const patches: WorldPatch[] = [
    {
      id: 'root',
      sliceId: 's',
      subjectId: 'hero',
      path: '',
      op: 'replace',
      value: { 'hp/alt~key': 20 },
      storyTime: 0,
      source: 'derived',
      axis: 'physical',
    },
    {
      id: 'relative',
      sliceId: 's',
      subjectId: 'hero',
      path: '/hp~1alt~0key',
      op: 'increment',
      value: 2,
      storyTime: 1,
      source: 'derived',
      axis: 'physical',
    },
  ];
  expect(applyPatches({}, patches)).toEqual({ state: { 'hp/alt~key': 22 }, issues: [] });
});
