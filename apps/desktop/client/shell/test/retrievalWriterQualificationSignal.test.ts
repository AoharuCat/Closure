import { beforeEach, describe, expect, it, vi } from 'vitest';

const { qualifyWriterEntries, searchWriterVectors } = vi.hoisted(() => ({
  qualifyWriterEntries: vi.fn(),
  searchWriterVectors: vi.fn(),
}));

vi.mock('../main/db/vectorIntegration', () => ({
  qualifyWriterEntries,
  searchWriterVectors,
  vectorIntegrationAvailable: () => true,
}));
vi.mock('@closure/storage-engine/db', () => ({
  getDb: () => ({
    prepare: () => ({
      all: () => [],
      get: () => undefined,
    }),
  }),
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn() }),
}));
vi.mock('../main/db/closureRerank', () => ({
  rerankCandidates: vi.fn(async (_query, candidates) => candidates),
}));

import { searchClosure } from '../main/db/closureRetrieval';
import { searchCraft } from '../main/db/closureCraftRetrieval';
import { rerankCandidates } from '../main/db/closureRerank';

describe('writer qualification cancellation consumer', () => {
  beforeEach(() => {
    qualifyWriterEntries.mockReset().mockResolvedValue([]);
    searchWriterVectors.mockReset().mockResolvedValue([]);
    vi.mocked(rerankCandidates)
      .mockReset()
      .mockImplementation(async (_query, candidates) => candidates);
  });

  it('passes the exact caller signal to every entry/craft qualification and search read', async () => {
    const controller = new AbortController();
    await searchClosure('00001', 'needle', {
      signal: controller.signal,
      revalidate: async () => undefined,
    });
    await searchCraft('needle', { signal: controller.signal, revalidate: async () => undefined });

    const entryCalls = qualifyWriterEntries.mock.calls.filter(([lane]) => lane === 'entry');
    const craftCalls = qualifyWriterEntries.mock.calls.filter(([lane]) => lane === 'craft');
    expect(entryCalls.length).toBeGreaterThan(0);
    expect(craftCalls.length).toBeGreaterThan(0);
    for (const call of [...entryCalls, ...craftCalls]) expect(call[2]).toBe(controller.signal);
    for (const call of searchWriterVectors.mock.calls)
      expect(call[4]).toMatchObject({ signal: controller.signal });
  });

  it.each(
    (['entry', 'craft'] as const).flatMap((lane) =>
      [false, true].map((cancel) => ({ lane, cancel })),
    ),
  )(
    'uses the reranker-composed signal during $lane source revalidation, cancel=$cancel',
    async ({ lane, cancel }) => {
      const caller = new AbortController(),
        operation = new AbortController();
      const reason = new Error('composed-rerank-revalidation-abort');
      let revalidating = false;
      vi.mocked(rerankCandidates).mockImplementation(async (_query, candidates, _k, options) => {
        revalidating = true;
        await options!.revalidate!(operation.signal);
        revalidating = false;
        return candidates;
      });
      const options = {
        signal: caller.signal,
        revalidate: async () => {
          if (revalidating && cancel) operation.abort(reason);
        },
      };
      const pending =
        lane === 'entry'
          ? searchClosure('00001', 'needle', options)
          : searchCraft('needle', options);
      if (cancel) await expect(pending).rejects.toBe(reason);
      else {
        await pending;
        expect(qualifyWriterEntries).toHaveBeenCalledWith(lane, [], operation.signal);
      }
      expect(caller.signal.aborted).toBe(false);
    },
  );
});
