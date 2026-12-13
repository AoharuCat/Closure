import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  operationFixture,
  closeOperationFixture,
  runOperation,
  seedGeneration,
  readyCandidate,
  appliedOperation,
  lastOperation,
  requireContext,
  type OperationFixture,
} from './atlasAgentOperation.support';
import { captureOriginal } from './atlasAgentPublicReplay.support';
let f: OperationFixture;
beforeAll(async () => {
  f = await operationFixture();
});
afterEach(() => vi.restoreAllMocks());
afterAll(closeOperationFixture);

it('AC06-02 real writer generates then finishes and later adopts the exact native candidate', async () => {
  await seedGeneration(f);
  const before = f.bytes();
  const generated = await readyCandidate(f, 'generate');
  expect(f.bytes()).toBe(before);
  expect(generated.run.session.status).toBe('completed');
  expect(() => captureOriginal(f, requireContext(generated.run.childContext))).toThrow();
  const adopt = await runOperation(f, 'adopt', {
    kind: 'adopt',
    baseRevision: (await f.native.read()).revision,
    candidateId: generated.actual.candidateId,
  });
  const result = appliedOperation(f),
    workspace = await f.native.read();
  expect(workspace.history.at(-1)?.generationAdoption?.candidateId).toBe(
    generated.actual.candidateId,
  );
  for (const delta of generated.actual.candidate.adoptionDeltas)
    if (delta.op === 'put')
      expect(workspace[delta.collection][delta.id]).toMatchObject({
        ...delta.value,
        version: expect.any(Number),
      });
  expect(result.delivery.receipt.changes.length).toBeGreaterThan(0);
  expect(lastOperation(f).actual.original.action.event).toMatchObject({
    agentOperation: { parent: { operationKind: 'adopt' } },
  });
  expect(adopt.parentWires.at(-1)).toContain(adopt.output);
}, 180_000);
