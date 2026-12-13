import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { selection } from './atlasContextHost.fixture';
import { historicalReadFixture, historicalReadTrace } from './atlasHistoricalRead.fixture';

it('atlas Main character T3 returns only the accepted field and evidence and refuses source changes on the same selection', async () => {
  const trace = historicalReadTrace('character');
  try {
    const { f, host, signal, choices } = await historicalReadFixture('character', trace);
    trace.point('3');
    const selected = await trace.run('select', () =>
      host.select(selection(choices, '3', 'character'), { signal }),
    );
    const scene = await trace.run('sceneReadback', () => selected.sceneReadback());
    expect(scene.scene.items).toEqual([]);
    expect(scene.scene.evaluatedScope).toEqual(selected.scope);
    expect(scene.beliefFields).toHaveLength(1);
    expect(scene.beliefFields[0]).toMatchObject({
      target: { collection: 'objects', id: 'castle', locationId: 'canonical-castle' },
      field: { kind: 'property', key: 'destroyed' },
      value: true,
      domain: 'character-belief',
    });
    expect(scene.beliefFields[0]).not.toHaveProperty('geometry');
    expect(scene.beliefFields[0]).not.toHaveProperty('title');
    expect(scene.beliefFields[0].sourceVersions.length).toBeGreaterThan(0);
    await trace.run('assertCurrent.positive', () => selected.assertCurrent());
    writeFileSync(
      path.join(f.projectPath, 'chapters/chapter-a.md'),
      'The actual accepted cognition source changed.',
    );
    await expect(
      trace.run('assertCurrent.changedSource', () => selected.assertCurrent()),
    ).rejects.toThrow();
    await expect(
      trace.run('reopen.changedSource', () => selected.reopen({ signal })),
    ).rejects.toThrow();
    expect(f.providerCalls()).toBe(10);
    trace.completed();
  } catch (error) {
    trace.caught(error);
    throw error;
  }
}, 90_000);
