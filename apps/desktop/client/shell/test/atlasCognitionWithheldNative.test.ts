import { expect, it } from 'vitest';
import { selection } from './atlasContextHost.fixture';
import { historicalReadFixture, historicalReadTrace } from './atlasHistoricalRead.fixture';

it('atlas Main character T2 withholds the bound field before accepted acquisition and disclosure', async () => {
  const trace = historicalReadTrace('character');
  try {
    const { f, host, signal, choices } = await historicalReadFixture('character', trace);
    trace.point('2');
    const selected = await trace.run('select', () =>
      host.select(selection(choices, '2', 'character'), { signal }),
    );
    const scene = await trace.run('sceneReadback', () => selected.sceneReadback());
    expect(scene.scene.items).toEqual([]);
    expect(scene.scene.evaluatedScope).toEqual(selected.scope);
    expect(scene.beliefFields).toEqual([]);
    expect(f.providerCalls()).toBe(10);
    trace.completed();
  } catch (error) {
    trace.caught(error);
    throw error;
  }
}, 90_000);
