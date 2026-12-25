import { beforeEach, expect, it, vi } from 'vitest';
const observed = vi.hoisted(() => ({ bind: vi.fn(), record: vi.fn(), incomplete: vi.fn() }));
vi.mock('@closure/desktop-agent', () => ({
  currentNativeChapterOperation: () => ({
    recordResearchArchiveRead: observed.record,
    recordUnqualifiedResearchArchiveInput: observed.incomplete,
  }),
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/nativeResearchManifest', () => ({
  bindNativeResearchQueryResult: observed.bind,
}));
import { researchArchiveRead } from '../main/ipc/toolHandlers/researchArchiveRead';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
beforeEach(() => {
  observed.bind.mockClear();
  observed.record.mockClear();
  observed.incomplete.mockClear();
});
// Observe the final-response event seam only; this supplies no native evidence or grant.
it('ACQ5 final returned response is bound only after its actual delivery budget accepts it', () => {
  const ctx: ToolHandlerContext = {
    params: { query: 'source' },
    projectDir: process.cwd(),
    sessionId: 'unit',
    abort: new AbortController().signal,
  };
  const raw = { title: 'query', output: 'actual producer output', metadata: { count: 1 } };
  const guard = vi.fn();
  const refused = researchArchiveRead(
    ctx,
    'query_story',
    raw,
    'qualified-story-evidence:v2',
    { source: 'unit input' },
    guard,
    () => false,
  );
  expect(refused).toBe(raw);
  expect(observed.bind).not.toHaveBeenCalled();
  expect(observed.record).not.toHaveBeenCalled();
  expect(observed.incomplete).toHaveBeenCalledOnce();
  expect(ctx.assertSourceOccurrenceDelivery).toBeTypeOf('function');
  const accepted = researchArchiveRead(
    ctx,
    'query_story',
    raw,
    'qualified-story-evidence:v2',
    { source: 'unit input' },
    guard,
    () => true,
  );
  expect(accepted).not.toBe(raw);
  expect(accepted.output).toBe(raw.output);
  expect(observed.bind).toHaveBeenCalledExactlyOnceWith('query_story', ctx.params, accepted, guard);
  expect(observed.record).toHaveBeenCalledExactlyOnceWith(
    { toolId: 'query_story', params: ctx.params, proof: accepted.metadata?.researchArchiveRead },
    guard,
    accepted,
  );
});
it('ACQ5 optional proof budgeting cannot mutate the underlying read, and its real final guard survives', () => {
  const ctx: ToolHandlerContext = {
    params: { query: 'source' },
    projectDir: process.cwd(),
    sessionId: 'unit',
    abort: new AbortController().signal,
  };
  const raw = {
    title: 'query',
    output: 'unchanged qualified evidence',
    metadata: { budget: { estimatedInputTokens: 128 } },
  };
  let current = true;
  const guard = () => {
    if (!current) throw new Error('actual source changed');
  };
  const result = researchArchiveRead(
    ctx,
    'query_story',
    raw,
    'qualified-story-evidence:v2',
    {},
    guard,
    (candidate) => {
      const budget = candidate.metadata?.budget;
      if (!budget || typeof budget !== 'object' || !('estimatedInputTokens' in budget))
        throw new Error('missing real budget');
      budget.estimatedInputTokens = 256;
      return false;
    },
  );
  expect(result).toBe(raw);
  expect(raw.metadata.budget.estimatedInputTokens).toBe(128);
  expect(result).not.toHaveProperty('metadata.researchArchiveRead');
  expect(observed.incomplete).toHaveBeenCalledOnce();
  current = false;
  expect(ctx.assertSourceOccurrenceDelivery).toThrow('actual source changed');
});
it('ACQ5 final returned response cannot bind after its actual source guard refuses', () => {
  const ctx: ToolHandlerContext = {
    params: {},
    projectDir: process.cwd(),
    sessionId: 'unit',
    abort: new AbortController().signal,
  };
  expect(() =>
    researchArchiveRead(
      ctx,
      'query_story',
      { title: 'query', output: 'unqualified' },
      'qualified-story-evidence:v2',
      {},
      () => {
        throw new Error('actual source revoked');
      },
      () => true,
    ),
  ).toThrow('actual source revoked');
  expect(observed.bind).not.toHaveBeenCalled();
  expect(observed.record).not.toHaveBeenCalled();
});
