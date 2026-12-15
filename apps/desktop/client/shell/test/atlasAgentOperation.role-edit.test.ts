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
import * as atomic from '@closure/shared-contracts/fs/atomicWrite';
let f: OperationFixture;
beforeAll(async () => {
  f = await operationFixture();
});
afterEach(() => vi.restoreAllMocks());
afterAll(closeOperationFixture);

it('AC06-01 actual configured Atlas writer step performs registered Main design edit and next-model qualified readback', async () => {
  const before = await f.native.read(),
    writes = vi.spyOn(atomic, 'atomicWriteFileSync');
  const run = await runOperation(
    f,
    'writer-edit',
    await operationParams(f, 'Real configured writer'),
    { tool: 'atlas_edit', scene: true },
  );
  const result = appliedOperation(f),
    observed = lastOperation(f);
  expect(result.delivery.receipt.revision).toBe(before.revision + 1);
  expect((await f.native.read()).objects.door.title).toBe('Real configured writer');
  expect(observed.actual.original.action.event).toMatchObject({
    agentOperation: {
      parent: {
        toolId: 'atlas_edit',
        operationKind: 'edit',
        step: { role: 'atlas-design', attempt: 1 },
        acceptedInputHash: observed.producer.paramsHash,
      },
    },
  });
  expect(run.parentWires.at(-1)).toContain(run.output);
  const scene = run.session.messages
    .flatMap((m) => m.toolResults ?? [])
    .find((r) => r.toolName === 'inspect_atlas' || r.toolName === 'atlas_scene_readback');
  expect(scene).toBeDefined();
  expect(scene?.metadata?.readContextStatus).not.toBe('unavailable');
  expect(scene?.output).toContain('Real configured writer');
  expect(
    writes.mock.calls.filter((a) => String(a[0]).replace(/\\/g, '/').endsWith('/maps/atlas.json')),
  ).toHaveLength(1);
  expect(observed.actual.original.action.event.kind).toBe('command');
}, 120_000);
