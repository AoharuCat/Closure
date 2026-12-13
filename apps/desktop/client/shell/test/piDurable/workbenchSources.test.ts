// Pure consumer projections over the single canonical producer port; no filesystem/App/provider.
import { expect, it, vi } from 'vitest';
import type {
  SourceLifecycleReadPort,
  SourceRef,
} from '../../../../../../packages/shared-contracts/src/contracts/source-lifecycle';
import { workbenchDraftContentSchema, workbenchDraftSchema } from '@closure/shared-contracts';
import { createWorkbenchSourceProjection } from '../../main/runtime/piDurable/workbenchSources';
const ref: SourceRef = {
  work: { namespace: 'project', workId: 'work', registryId: '10000' },
  domain: 'chapter-file',
  sourceId: 'chapter',
  clock: 'chapter-file-sha',
  revision: 'exact-revision',
};
const draft = {
  id: 'draft',
  title: 'Owned candidate',
  body: 'Exact text',
  status: 'confirmed' as const,
  discussionRefs: [],
  sourceRefs: [ref],
  excluded: false,
  deleted: false,
};
function service(overrides: Partial<SourceLifecycleReadPort> = {}): SourceLifecycleReadPort {
  return {
    observeSource: async () => {
      throw new Error('not used');
    },
    validateExpectedSources: async () => {
      throw new Error('not used');
    },
    qualifySource: async ({ ref }) => ({
      status: 'current',
      expected: ref,
      observed: ref,
      checkedAtMs: 1,
    }),
    qualifyDerived: async () => {
      throw new Error('not used');
    },
    ...overrides,
  };
}
it('adds fresh output qualifications while preserving exact author status/content/refs, rejects them as write input', async () => {
  const project = createWorkbenchSourceProjection('owned', service(), () => 1);
  const output = await project(draft);
  expect(output).toMatchObject({
    status: 'confirmed',
    sourceRefs: [ref],
    sourceQualifications: [{ status: 'current', expected: ref }],
  });
  expect(output.body).toBe(draft.body);
  expect(draft).not.toHaveProperty('sourceQualifications');
  expect(
    workbenchDraftSchema.safeParse({
      ...output,
      workId: 'work',
      sessionId: 's',
      version: 1,
      updatedAtMs: 1,
    }).success,
  ).toBe(true);
  expect(workbenchDraftContentSchema.safeParse(output).success).toBe(false);
  expect(workbenchDraftContentSchema.safeParse(draft).success).toBe(true);
});
it('keeps unavailable qualification explicit and never manufactures current from a missing service or failed read', async () => {
  expect(
    (await createWorkbenchSourceProjection('p', undefined, () => 1)(draft)).sourceQualifications[0],
  ).toMatchObject({ status: 'unverified', reason: 'no-qualified-observation' });
  expect(
    (
      await createWorkbenchSourceProjection(
        'p',
        service({
          qualifySource: async () => {
            throw new Error('actual read failed');
          },
        }),
        () => 2,
      )(draft)
    ).sourceQualifications[0],
  ).toMatchObject({
    status: 'unavailable',
    reason: 'observation-failed',
    expected: ref,
    detail: 'actual read failed',
  });
});
it('refuses a foreign current receipt instead of promoting a same-hash source', async () => {
  const projected = await createWorkbenchSourceProjection(
    'p',
    service({
      qualifySource: async () => ({
        status: 'current',
        expected: { ...ref, sourceId: 'foreign' },
        observed: { ...ref, sourceId: 'foreign' },
        checkedAtMs: 1,
      }),
    }),
    () => 2,
  )(draft);
  expect(projected.sourceQualifications[0]).toMatchObject({
    status: 'unavailable',
    reason: 'observation-failed',
    expected: ref,
  });
});
it('preserves same-byte stale derived dependency qualification separately from author confirmation', async () => {
  const product: SourceRef = {
    work: ref.work,
    domain: 'world-generation',
    sourceId: 'episode',
    clock: 'source-generation',
    revision: '1',
  };
  const projected = await createWorkbenchSourceProjection(
    'p',
    service({
      qualifyDerived: async ({ product }) => ({
        product,
        status: 'stale',
        reason: 'dependency-not-current',
        expected: { ...product, clock: 'source-generation', revision: '1' },
        observed: { ...product, clock: 'source-generation', revision: '1' },
        checkedAtMs: 1,
        dependencies: [],
      }),
    }),
    () => 2,
  )({ ...draft, sourceRefs: [product] });
  expect(projected.status).toBe('confirmed');
  expect(projected.sourceQualifications[0]).toMatchObject({
    status: 'stale',
    reason: 'dependency-not-current',
    expected: product,
    observed: product,
  });
});
it('reuses each exact source once in one bounded page but freshly qualifies the next read', async () => {
  const read = vi.fn(service().qualifySource);
  const port = service({ qualifySource: read });
  const project = createWorkbenchSourceProjection('p', port, () => 1);
  await Promise.all([project(draft), project(draft)]);
  expect(read).toHaveBeenCalledTimes(1);
  await createWorkbenchSourceProjection('p', port, () => 2)(draft);
  expect(read).toHaveBeenCalledTimes(2);
});
it('marks over-budget page sources unverified rather than presenting unchecked current', async () => {
  const read = vi.fn(service().qualifySource);
  const project = createWorkbenchSourceProjection('p', service({ qualifySource: read }), () => 1);
  const values = await Promise.all(
    Array.from({ length: 201 }, (_, index) =>
      project({ ...draft, sourceRefs: [{ ...ref, sourceId: String(index) }] }),
    ),
  );
  expect(read).toHaveBeenCalledTimes(200);
  expect(values[200].sourceQualifications[0]).toMatchObject({
    status: 'unverified',
    reason: 'no-qualified-observation',
  });
});
