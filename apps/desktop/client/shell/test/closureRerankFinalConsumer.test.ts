import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalRerankerProvider } from '@closure/pi-runtime-host/model/localReranker/provider';
import type {
  LocalRerankSession,
  RerankEvidence,
  RerankTrace,
} from '@closure/shell-core/model/localReranker/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/closure-rerank-final-consumer', isPackaged: false },
  ipcMain: { handle: () => undefined },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => {
    throw new Error('remote rerank must not resolve for an admitted local target');
  },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn() }),
}));

import { rerankCandidates, setLocalRerankResolver } from '../main/db/closureRerank';

const evidence: RerankEvidence[] = [
  { candidateId: 'a', sourceRevision: 'r1', textKind: 'text', body: 'first', sourceStart: 0 },
  { candidateId: 'b', sourceRevision: 'r1', textKind: 'text', body: 'second', sourceStart: 6 },
];

function localSelection() {
  const session: LocalRerankSession = {
    fingerprint: 'fixture-gte',
    tokenizer: {
      count: async () => 1,
      countPair: async () => 1,
    },
    score: async (_query, documents, signal, observation) => {
      signal.throwIfAborted();
      observation?.onDispatch?.();
      const scores = documents.map((_, index) => (index === 0 ? 0.25 : 0.75));
      observation?.onReturned?.(scores.length);
      return scores;
    },
    dispose: async () => undefined,
  };
  const provider = {
    selectionRevision: 'local-selection',
    withSession: async (
      context: Parameters<LocalRerankerProvider['withSession']>[0],
      work: Parameters<LocalRerankerProvider['withSession']>[1],
    ) => work(session, context.signal ?? new AbortController().signal),
    score: async (
      _context: Parameters<LocalRerankerProvider['score']>[0],
      _query: string,
      documents: readonly string[],
      onDispatch?: () => void,
      onReturned?: (count: number) => void,
    ) => {
      onDispatch?.();
      const scores = documents.map((_, index) => (index === 0 ? 0.25 : 0.75));
      onReturned?.(scores.length);
      return scores;
    },
  } as LocalRerankerProvider;
  return { provider, session };
}

afterEach(() => setLocalRerankResolver(() => null));

describe('final local rerank consumer seams', () => {
  it('captures the selected local target synchronously and publishes dispatch/return observations', async () => {
    const { provider } = localSelection();
    let captured: Parameters<Parameters<typeof setLocalRerankResolver>[0]>[0] | undefined;
    setLocalRerankResolver((identity) => {
      captured = identity;
      return { provider, context: { ...identity, selectionRevision: provider.selectionRevision } };
    });
    const resolveModel = vi.fn(() => {
      throw new Error('remote model must not be resolved');
    });
    const statuses: string[] = [];
    const traces: RerankTrace[] = [];

    const pending = rerankCandidates(
      'needle',
      [
        { bodyText: 'first', id: 'A' },
        { bodyText: 'second', id: 'B' },
      ],
      2,
      {
        identity: {
          projectId: 'project',
          requestId: 'request',
          logicalQueryId: 'logical',
          priority: 'foreground',
        },
        evidence,
        resolveModel,
        onStatus: (status) => statuses.push(status),
        onTrace: (trace) => traces.push(trace),
      },
    );

    expect(captured).toMatchObject({
      projectId: 'project',
      requestId: 'request',
      logicalQueryId: 'logical',
    });
    const result = await pending;
    expect(result.map((hit) => hit.id)).toEqual(['B', 'A']);
    expect(resolveModel).not.toHaveBeenCalled();
    expect(statuses).toEqual(['called', 'succeeded']);
    expect(traces.at(-1)).toMatchObject({
      model: 'fixture-gte',
      selectionRevision: 'local-selection',
      state: 'succeeded',
      submittedPairs: 2,
      returnedScores: 2,
    });
  });

  it('passes the composed signal to revalidation and rethrows its exact cancellation reason', async () => {
    const { provider } = localSelection();
    setLocalRerankResolver((identity) => ({
      provider,
      context: { ...identity, selectionRevision: provider.selectionRevision },
    }));
    const controller = new AbortController();
    const reason = new Error('revalidate-cancelled');
    const traces: RerankTrace[] = [];

    await expect(
      rerankCandidates(
        'needle',
        [
          { bodyText: 'first', id: 'A' },
          { bodyText: 'second', id: 'B' },
        ],
        2,
        {
          identity: {
            projectId: 'project',
            requestId: 'request-cancel',
            logicalQueryId: 'logical',
            priority: 'foreground',
            signal: controller.signal,
          },
          evidence,
          signal: controller.signal,
          revalidate: async (signal) => {
            expect(signal).toBeDefined();
            expect(signal?.aborted).toBe(false);
            controller.abort(reason);
            return true;
          },
          onTrace: (trace) => traces.push(trace),
        },
      ),
    ).rejects.toBe(reason);

    expect(traces.at(-1)).toMatchObject({ state: 'cancelled', reason: 'cancelled' });
  });
});
