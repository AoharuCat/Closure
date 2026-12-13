import { describe, expect, it } from 'vitest';
import {
  applyPatches,
  parseWorldStatePointer,
  reduceSubject,
  worldPatchInputSchema,
  worldPatchSchema,
  type WorldPatch,
} from '../src';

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

describe('world-state prototype pollution defense (Micro P1-6)', () => {
  it('parseWorldStatePointer rejects any segment using __proto__, constructor, or prototype', () => {
    expect(parseWorldStatePointer('/__proto__/polluted')).toBeNull();
    expect(parseWorldStatePointer('/__proto__/toString')).toBeNull();
    expect(parseWorldStatePointer('/constructor/prototype/x')).toBeNull();
    expect(parseWorldStatePointer('/nested/__proto__/polluted')).toBeNull();
    expect(parseWorldStatePointer('/nested/constructor/x')).toBeNull();
    expect(parseWorldStatePointer('/nested/prototype/x')).toBeNull();
    expect(parseWorldStatePointer('/__proto__')).toBeNull();
    expect(parseWorldStatePointer('/constructor')).toBeNull();
    expect(parseWorldStatePointer('/prototype')).toBeNull();

    // Legitimate JSON Pointers continue to work.
    expect(parseWorldStatePointer('')).toEqual([]);
    expect(parseWorldStatePointer('/hp')).toEqual(['hp']);
    expect(parseWorldStatePointer('/equipment/weapon')).toEqual(['equipment', 'weapon']);
    expect(parseWorldStatePointer('/a~1b/c~0d')).toEqual(['a/b', 'c~d']);
  });

  it('worldPatchSchema and worldPatchInputSchema reject prototype key path segments', () => {
    for (const badPath of [
      '/__proto__/polluted',
      '/__proto__/toString',
      '/constructor/prototype/x',
      '/nested/__proto__/x',
      '/nested/prototype/y',
      '__proto__',
      'constructor',
      'prototype',
    ]) {
      expect(worldPatchSchema.safeParse(makePatch({ path: badPath })).success).toBe(false);
      expect(
        worldPatchInputSchema.safeParse({
          subjectId: 'character:hero',
          path: badPath,
          op: 'replace',
          value: 'evil',
          axis: 'physical',
        }).success,
      ).toBe(false);
    }

    expect(worldPatchSchema.safeParse(makePatch({ path: '/equipment/weapon' })).success).toBe(true);
    expect(
      worldPatchInputSchema.safeParse({
        subjectId: 'character:hero',
        path: '/equipment/weapon',
        op: 'replace',
        value: 'sword',
        axis: 'physical',
      }).success,
    ).toBe(true);
  });

  it('safely rejects /__proto__/polluted (replace & add), /__proto__/toString (remove), and /constructor/prototype/x without polluting Object.prototype', () => {
    const originalToString = Object.prototype.toString;
    const patches: WorldPatch[] = [
      makePatch({
        id: 'p-proto-replace',
        path: '/__proto__/polluted',
        op: 'replace',
        value: 'yes',
      }),
      makePatch({
        id: 'p-proto-add',
        path: '/__proto__/polluted',
        op: 'add' as WorldPatch['op'],
        value: 'yes',
      }),
      makePatch({
        id: 'p-proto-remove',
        path: '/__proto__/toString',
        op: 'remove',
        value: undefined,
      }),
      makePatch({
        id: 'p-ctor-replace',
        path: '/constructor/prototype/x',
        op: 'replace',
        value: 'polluted-ctor',
      }),
      makePatch({ id: 'p-legit', path: '/hp', op: 'replace', value: 85 }),
    ];

    const { state, issues } = reduceSubject(patches, 'character:hero');

    expect(state).toEqual({ hp: 85 });
    expect(issues).toHaveLength(4);
    expect(issues.every((i) => i.code === 'invalid-op')).toBe(true);
    expect(issues.map((i) => i.path)).toEqual([
      '/__proto__/polluted',
      '/__proto__/polluted',
      '/__proto__/toString',
      '/constructor/prototype/x',
    ]);

    const fresh = {} as Record<string, unknown>;
    expect(fresh.polluted).toBeUndefined();
    expect(fresh.x).toBeUndefined();
    expect(fresh.toString).toBe(originalToString);
    expect(Object.prototype.toString).toBe(originalToString);
    expect({}.toString()).toBe('[object Object]');
  });

  it('strips prototype keys during root-level replace and prevents prototype-chain reads/deletes via Object.hasOwn', () => {
    const originalToString = Object.prototype.toString;
    const maliciousPayload = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"leaked":1}},"hp":42}',
    ) as Record<string, unknown>;

    const { state, issues } = applyPatches({}, [
      makePatch({ id: 'p-root', path: '', op: 'replace', value: maliciousPayload }),
      // Accessing inherited Object.prototype.toString must treat it as absent (undefined -> broken-relative), not function.
      makePatch({ id: 'p-inc-tostring', path: '/toString', op: 'increment', value: 1 }),
      makePatch({ id: 'p-rm-tostring', path: '/toString', op: 'remove', value: undefined }),
    ]);

    expect(state).toEqual({ hp: 42 });
    expect(Object.hasOwn(state, '__proto__')).toBe(false);
    expect(Object.hasOwn(state, 'constructor')).toBe(false);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ code: 'broken-relative', path: '/toString' });

    const fresh = {} as Record<string, unknown>;
    expect(fresh.polluted).toBeUndefined();
    expect(fresh.leaked).toBeUndefined();
    expect(fresh.toString).toBe(originalToString);
    expect({}.toString()).toBe('[object Object]');
  });
});
