import { describe, expect, it } from 'vitest';
import { applyPatches, reduceSubject, type WorldPatch } from '../src';

function makePatch(overrides: Partial<WorldPatch> = {}): WorldPatch {
  return {
    id: 'p-1',
    sliceId: 'ep1:10',
    subjectId: 'character:hero',
    path: '/hp',
    op: 'replace',
    value: 100,
    axis: 'physical',
    source: 'derived',
    storyTime: 10,
    ...overrides,
  };
}

describe('Round 31 [Micro P2-1]: world-state reducer array JSON Pointer parity', () => {
  it('supports replace and increment through intermediate array segments without destroying the array', () => {
    const patches: WorldPatch[] = [
      makePatch({
        id: 'p1',
        path: '/items',
        op: 'replace',
        value: [
          { name: 'sword', hp: 10 },
          { name: 'shield', hp: 20 },
        ],
        storyTime: 10,
      }),
      makePatch({ id: 'p2', path: '/items/0/hp', op: 'replace', value: 5, storyTime: 20 }),
      makePatch({ id: 'p3', path: '/items/1/hp', op: 'increment', value: -3, storyTime: 30 }),
    ];

    const { state, issues } = reduceSubject(patches, 'character:hero');

    expect(issues).toEqual([]);
    expect(Array.isArray(state.items)).toBe(true);
    expect(state.items).toEqual([
      { name: 'sword', hp: 5 },
      { name: 'shield', hp: 17 },
    ]);
  });

  it('supports leaf element replace, increment, and nested matrix updates inside arrays', () => {
    const { state, issues } = applyPatches(
      {
        scores: [10, 20, 30],
        matrix: [
          [1, 2],
          [3, 4],
        ],
      },
      [
        makePatch({ id: 'p1', path: '/scores/1', op: 'replace', value: 25, storyTime: 10 }),
        makePatch({ id: 'p2', path: '/scores/2', op: 'increment', value: -5, storyTime: 20 }),
        makePatch({ id: 'p3', path: '/matrix/1/0', op: 'replace', value: 99, storyTime: 30 }),
      ],
    );

    expect(issues).toEqual([]);
    expect(state.scores).toEqual([10, 25, 25]);
    expect(state.matrix).toEqual([
      [1, 2],
      [99, 4],
    ]);
  });

  it('rejects non-canonical or out-of-bounds array indices with invalid-op and never corrupts the array into a plain object', () => {
    const seed = {
      items: [
        { name: 'sword', hp: 10 },
        { name: 'shield', hp: 20 },
      ],
    };
    const badPatches: WorldPatch[] = [
      makePatch({ id: 'b1', path: '/items/foo/hp', op: 'replace', value: 1, storyTime: 10 }),
      makePatch({ id: 'b2', path: '/items/5/hp', op: 'replace', value: 1, storyTime: 20 }),
      makePatch({ id: 'b3', path: '/items/-1/hp', op: 'replace', value: 1, storyTime: 30 }),
      makePatch({ id: 'b4', path: '/items/01/hp', op: 'replace', value: 1, storyTime: 40 }),
      makePatch({ id: 'b5', path: '/items//hp', op: 'replace', value: 1, storyTime: 50 }),
      makePatch({
        id: 'b6',
        path: '/items/2',
        op: 'replace',
        value: { name: 'bow', hp: 5 },
        storyTime: 60,
      }),
      makePatch({
        id: 'b7',
        path: '/items/bar',
        op: 'replace',
        value: { name: 'axe', hp: 5 },
        storyTime: 70,
      }),
    ];

    const { state, issues } = applyPatches(seed, badPatches);

    expect(Array.isArray(state.items)).toBe(true);
    expect(state.items).toEqual([
      { name: 'sword', hp: 10 },
      { name: 'shield', hp: 20 },
    ]);
    expect(issues).toHaveLength(badPatches.length);
    expect(issues.every((i) => i.code === 'invalid-op')).toBe(true);
  });

  it('supports remove through intermediate array segments and splicing array elements by canonical index', () => {
    const { state, issues } = applyPatches(
      {
        items: [
          { name: 'sword', hp: 10, enchant: 'fire' },
          { name: 'shield', hp: 20 },
          { name: 'potion', hp: 1 },
        ],
      },
      [
        makePatch({
          id: 'r1',
          path: '/items/0/enchant',
          op: 'remove',
          value: undefined,
          storyTime: 10,
        }),
        makePatch({ id: 'r2', path: '/items/1', op: 'remove', value: undefined, storyTime: 20 }),
        // Out-of-bounds and non-canonical indices remain idempotent no-ops
        makePatch({
          id: 'r3',
          path: '/items/99/hp',
          op: 'remove',
          value: undefined,
          storyTime: 30,
        }),
        makePatch({ id: 'r4', path: '/items/01', op: 'remove', value: undefined, storyTime: 40 }),
        makePatch({ id: 'r5', path: '/items/foo', op: 'remove', value: undefined, storyTime: 50 }),
      ],
    );

    expect(issues).toEqual([]);
    expect(Array.isArray(state.items)).toBe(true);
    expect(state.items).toEqual([
      { name: 'sword', hp: 10 },
      { name: 'potion', hp: 1 },
    ]);
  });

  it('preserves prototype pollution defense when traversing arrays', () => {
    const { state, issues } = applyPatches({ items: [{ hp: 10 }] }, [
      makePatch({
        id: 'p-proto-1',
        path: '/items/0/__proto__/polluted',
        op: 'replace',
        value: 'yes',
        storyTime: 10,
      }),
      makePatch({
        id: 'p-proto-2',
        path: '/items/0/constructor/prototype/x',
        op: 'replace',
        value: 'yes',
        storyTime: 20,
      }),
      makePatch({
        id: 'p-proto-3',
        path: '/items/0/__proto__/toString',
        op: 'remove',
        value: undefined,
        storyTime: 30,
      }),
    ]);

    expect(issues).toHaveLength(3);
    expect(issues.every((i) => i.code === 'invalid-op')).toBe(true);
    expect(state.items).toEqual([{ hp: 10 }]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});
