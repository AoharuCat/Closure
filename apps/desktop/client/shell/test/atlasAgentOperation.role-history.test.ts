import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  operationFixture,
  closeOperationFixture,
  runOperation,
  operationParams,
  appliedOperation,
  lastOperation,
  type OperationFixture,
} from './atlasAgentOperation.support';
let f: OperationFixture;
beforeAll(async () => {
  f = await operationFixture();
});
afterEach(() => vi.restoreAllMocks());
afterAll(closeOperationFixture);

it('AC06-04 approved writer selectively undoes and redoes actual native design history', async () => {
  const initial = await f.native.read();
  await runOperation(f, 'history-original', await operationParams(f, 'Native AI O1'), {
    tool: 'atlas_edit',
  });
  const original = appliedOperation(f).delivery.receipt.operationId;
  await runOperation(f, 'history-undo', {
    kind: 'undo',
    baseRevision: (await f.native.read()).revision,
    targetOperationId: original,
  });
  const undo = appliedOperation(f).delivery.receipt.operationId,
    undone = await f.native.read();
  expect(undone.objects.door.title).toBe(initial.objects.door.title);
  expect(undone.history.at(-1)?.undoOf).toBe(original);
  await runOperation(f, 'history-redo', {
    kind: 'redo',
    baseRevision: undone.revision,
    targetOperationId: original,
  });
  appliedOperation(f);
  expect((await f.native.read()).objects.door.title).toBe('Native AI O1');
  const target = lastOperation(f).actual.original.action.event;
  expect(target).toMatchObject({
    agentOperation: {
      target: {
        kind: 'redo',
        original: { operationId: original },
        selectedUndo: { operationId: undo },
      },
    },
  });
  expect((await f.native.read()).history.at(-1)?.redoOf).toBe(original);
}, 180_000);
