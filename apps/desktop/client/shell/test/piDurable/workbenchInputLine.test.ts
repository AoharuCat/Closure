// Pure coordination only: no product, native DB, filesystem or carrier processes.
import { describe, expect, it } from 'vitest';
import { WorkbenchInputLine } from '../../main/runtime/piDurable/workbenchInputLine';
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
describe('native intake versus owner retirement', () => {
  it('keeps accepted inputs FIFO without aborting the current action and waits for their native settlement', async () => {
    const line = new WorkbenchInputLine();
    line.begin('A');
    const first = deferred();
    const second = deferred();
    const order: number[] = [];
    const a = line.intake('A', async () => {
      order.push(1);
      return { result: 1, settled: first.promise };
    });
    const b = line.intake('A', async () => {
      order.push(2);
      return { result: 2, settled: second.promise };
    });
    expect(await Promise.all([a, b])).toEqual([1, 2]);
    expect(order).toEqual([1, 2]);
    let retired = false;
    const ending = line.retire('A').then(() => {
      retired = true;
    });
    first.resolve();
    await Promise.resolve();
    expect(retired).toBe(false);
    second.resolve();
    await ending;
    expect(retired).toBe(true);
    await expect(
      line.intake('A', async () => ({ result: 3, settled: Promise.resolve() })),
    ).rejects.toThrow('explicit-continuation');
  });
  it('does not let one child intake or cancellation wait occupy a sibling line', async () => {
    const line = new WorkbenchInputLine();
    line.begin('A');
    line.begin('B');
    const current = deferred();
    await line.intake('A', async () => ({ result: 'A', settled: current.promise }));
    const ending = line.retire('A');
    expect(await line.intake('B', async () => ({ result: 'B', settled: Promise.resolve() }))).toBe(
      'B',
    );
    current.resolve();
    await ending;
  });
});

it('accepts a consecutive input while an earlier accepted successor is running after the original natural final', async () => {
  const line = new WorkbenchInputLine();
  line.begin('A');
  const first = deferred(),
    second = deferred();
  await line.intake('A', async () => ({ result: 1, settled: first.promise }));
  let retired = false;
  const retirement = line.retire('A').then(() => {
    retired = true;
  });
  expect(await line.intake('A', async () => ({ result: 2, settled: second.promise }))).toBe(2);
  first.resolve();
  await Promise.resolve();
  expect(retired).toBe(false);
  second.resolve();
  await retirement;
  await expect(
    line.intake('A', async () => ({ result: 3, settled: Promise.resolve() })),
  ).rejects.toThrow('explicit-continuation');
});
