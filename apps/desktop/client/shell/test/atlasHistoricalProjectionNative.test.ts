import { expect, it } from 'vitest';
import { selection } from './atlasContextHost.fixture';
import { historicalReadFixture, historicalReadTrace } from './atlasHistoricalRead.fixture';

it('atlas Main author actual T2 T3 projects the original building from accepted physical events', async () => {
  const trace = historicalReadTrace('author');
  try {
    const { f, host, signal, choices } = await historicalReadFixture('author', trace);
    for (const point of ['2', '3']) {
      trace.point(point);
      const selected = await trace.run('select', () =>
        host.select(selection(choices, point, 'author'), { signal }),
      );
      const scene = await trace.run('sceneReadback', () => selected.sceneReadback());
      expect(scene.scene.items[0].objectId).toBe('castle');
      expect(scene.scene.items[0].properties!.destroyed).toBe(point === '3');
      expect(scene.scene.evaluatedScope).toEqual(selected.scope);
    }
    expect(f.providerCalls()).toBe(10);
    trace.completed();
  } catch (error) {
    trace.caught(error);
    throw error;
  }
}, 90_000);
