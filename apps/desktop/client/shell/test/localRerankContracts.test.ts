import { expect, it, vi } from 'vitest';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { LocalRerankerProvider } from '@closure/pi-runtime-host/model/localReranker/provider';
import { LocalEmbeddingError } from '@closure/pi-runtime-host/model/localEmbedding/types';
import {
  buildEvidenceWindow,
  RERANK_SOURCE_CHAR_LIMIT,
} from '@closure/shell-core/model/localReranker/windows';
import {
  waitForRerank,
  type PairTokenizer,
  type RerankEvidence,
  type RerankIdentity,
  type RerankTrace,
  type RerankScoreObservation,
} from '@closure/shell-core/model/localReranker/types';
vi.mock('../main/ipc/modelGatewayIpc', () => ({ resolveRerankModel: () => null }));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn: () => {} }) }));
import { rerankCandidates, setLocalRerankResolver } from '../main/db/closureRerank';

const tokenizer: PairTokenizer = {
  count: async (text) => Array.from(text).length,
  countPair: async (q, d) => Array.from(q).length + Array.from(d).length + 8,
};
const identity: RerankIdentity = {
  projectId: 'project-A',
  requestId: 'request-A',
  logicalQueryId: 'query-A',
  selectionRevision: 'gte-q8-r1',
  priority: 'foreground',
};
const evidence = (
  id: string,
  kind: RerankEvidence['textKind'] = 'text',
  body = id,
): RerankEvidence => ({ candidateId: id, sourceRevision: 'r4', textKind: kind, body });
const inputs = [
  evidence('A'),
  evidence('B', 'image'),
  evidence('C', 'reliable-ocr'),
  evidence('D'),
  evidence('E'),
];
const hits = (items: RerankEvidence[]) =>
  items.map((item) => ({ id: item.candidateId, bodyText: item.body }));
function fixture(
  score: (query: string, docs: readonly string[], signal: AbortSignal) => Promise<number[]>,
) {
  const resources = createLocalResources();
  const dispose = vi.fn(async () => {});
  const call = vi.fn(
    async (
      q: string,
      docs: readonly string[],
      signal: AbortSignal,
      observation?: RerankScoreObservation,
    ) => {
      observation?.onDispatch?.();
      const values = await score(q, docs, signal);
      observation?.onReturned?.(values.length);
      return values;
    },
  );
  const provider = new LocalRerankerProvider(
    { load: async () => ({ tokenizer, fingerprint: 'gte-pinned-q8', score: call, dispose }) },
    resources,
    identity.selectionRevision,
  );
  const traces: RerankTrace[] = [];
  return {
    provider,
    resources,
    call,
    dispose,
    traces,
    deps: {
      local: { provider, context: identity },
      identity,
      evidence: inputs,
      windowSize: 4,
      onTrace: (trace: RerankTrace) => traces.push(trace),
      revalidate: async () => true,
    },
  };
}
it('RM01 reorders text slots while retaining image and outside-window provenance', async () => {
  const f = fixture(async () => [0.4, 0.2, 0.9]);
  const result = await rerankCandidates('查詢', hits(inputs), 5, f.deps);
  expect(result.map((h) => h.id)).toEqual(['D', 'B', 'A', 'C', 'E']);
  expect(f.call.mock.calls[0][1]).toEqual(['A', 'C', 'D']);
  expect(result[1]).not.toHaveProperty('rerankScore');
  expect(f.traces[0]).toMatchObject({
    candidateCount: 5,
    windowSlots: 4,
    eligibleCount: 3,
    submittedPairs: 3,
    returnedScores: 3,
    state: 'succeeded',
  });
  await f.provider.unload();
});
it('RM02 keeps original relative order for equal logits', async () => {
  const f = fixture(async () => [0.5, 0.5, 0.5]);
  expect((await rerankCandidates('q', hits(inputs), 5, f.deps)).map((h) => h.id)).toEqual([
    'A',
    'B',
    'C',
    'D',
    'E',
  ]);
  await f.provider.unload();
});
it('RM03 and RM04 skip image-only and single-text windows without model calls', async () => {
  const f = fixture(async () => {
    throw new Error('must not call');
  });
  const images = [evidence('P', 'image'), evidence('Q', 'unreliable-ocr'), evidence('R', 'image')];
  await rerankCandidates('q', hits(images), 3, { ...f.deps, evidence: images });
  const one = [images[0], evidence('A'), images[1]];
  await rerankCandidates('q', hits(one), 3, { ...f.deps, evidence: one });
  expect(f.call).not.toHaveBeenCalled();
  expect(f.traces.map((t) => t.reason)).toEqual(['no-eligible-text', 'single-eligible']);
  expect(f.traces.every((t) => t.submittedPairs === 0 && t.returnedScores === 0)).toBe(true);
  await f.provider.unload();
});
it('RM05 rejects count mismatch and every non-finite score without partial sorting', async () => {
  for (const scores of [
    [1, 2],
    [1, NaN, 3],
    [1, Infinity, 3],
  ]) {
    const f = fixture(async () => scores);
    expect(await rerankCandidates('q', hits(inputs), 5, f.deps)).toEqual(hits(inputs));
    expect(f.traces[0].reason).toBe('invalid-scores');
    await f.provider.unload();
  }
  const f = fixture(async () => {
    throw new LocalEmbeddingError('invalid-vector', 'Non-finite GTE logits');
  });
  expect(await rerankCandidates('q', hits(inputs), 5, f.deps)).toEqual(hits(inputs));
  expect(f.traces[0].reason).toBe('invalid-scores');
  await f.provider.unload();
});
it('RM06 second-batch failure retains original order and actual first-batch counts', async () => {
  const items = Array.from({ length: 6 }, (_, i) => evidence(String(i)));
  let n = 0;
  const f = fixture(async (_q, docs) => {
    if (++n === 2) throw new Error('bad graph');
    return docs.map((_, i) => i);
  });
  expect(
    await rerankCandidates('q', hits(items), 6, { ...f.deps, evidence: items, windowSize: 6 }),
  ).toEqual(hits(items));
  expect(f.traces[0]).toMatchObject({ state: 'fallback', submittedPairs: 6, returnedScores: 4 });
  await f.provider.unload();
});
it('RM07 running cancellation reaches physical work and never publishes a late result', async () => {
  const controller = new AbortController();
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  let physicallyCancelled = false;
  const f = fixture(
    async (_q, _d, signal) =>
      new Promise<number[]>((_, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            physicallyCancelled = true;
            reject(signal.reason);
          },
          { once: true },
        );
        started();
      }),
  );
  const pending = rerankCandidates('q', hits(inputs), 5, { ...f.deps, signal: controller.signal });
  await entered;
  controller.abort(new Error('author-cancelled'));
  await expect(pending).rejects.toThrow('author-cancelled');
  expect(physicallyCancelled).toBe(true);
  expect(f.traces[0].state).toBe('cancelled');
  await f.provider.unload();
});
it('queued cancellation removes its work without dispatching or charging pairs', async () => {
  const f = fixture(async () => [1, 2, 3]);
  let release!: () => void;
  const hold = f.resources.runPhysical(
    { requestId: 'hold', resource: 'execute', priority: 'foreground' },
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  const controller = new AbortController();
  const pending = rerankCandidates('q', hits(inputs), 5, { ...f.deps, signal: controller.signal });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  controller.abort(new Error('queued-cancel'));
  await expect(pending).rejects.toThrow('queued-cancel');
  release();
  await hold;
  await f.provider.unload();
  expect(f.call).not.toHaveBeenCalled();
  expect(f.traces[0]).toMatchObject({ state: 'cancelled', submittedPairs: 0, returnedScores: 0 });
});
it('RM08 counts total RRF slots and does not pull later text into the window', async () => {
  const f = fixture(async () => [1]);
  const items = [evidence('P', 'image'), evidence('Q', 'image'), evidence('A'), evidence('B')];
  expect(
    await rerankCandidates('q', hits(items), 4, { ...f.deps, evidence: items, windowSize: 3 }),
  ).toEqual(hits(items));
  expect(f.call).not.toHaveBeenCalled();
  expect(f.traces[0].reason).toBe('single-eligible');
  await f.provider.unload();
});
it('RM09 rejects scores after final source qualification changes', async () => {
  const f = fixture(async () => [0.4, 0.2, 0.9]);
  expect(
    await rerankCandidates('q', hits(inputs), 5, { ...f.deps, revalidate: async () => false }),
  ).toEqual(hits(inputs));
  expect(f.traces[0].reason).toBe('source-changed');
  await f.provider.unload();
});
it('RM10 preserves identical text from separate PDF pages as separate score inputs', async () => {
  const f = fixture(async () => [1, 2]);
  const items = [
    evidence('pdf:p2', 'reliable-ocr', '相同'),
    evidence('pdf:p20', 'reliable-ocr', '相同'),
  ];
  const result = await rerankCandidates('繁體專名', hits(items), 2, { ...f.deps, evidence: items });
  expect(f.call.mock.calls[0][1]).toEqual(['相同', '相同']);
  expect(result.map((h) => h.id)).toEqual(['pdf:p20', 'pdf:p2']);
  expect(new Set(f.traces[0].windows.map((w) => w.fingerprint)).size).toBe(2);
  await f.provider.unload();
});
it('empty query returns original RRF without loading or scoring', async () => {
  const f = fixture(async () => [1, 2, 3]);
  expect(await rerankCandidates(' \n', hits(inputs), 5, f.deps)).toEqual(hits(inputs));
  expect(f.call).not.toHaveBeenCalled();
  expect(f.traces[0].reason).toBe('empty-query');
  await f.provider.unload();
});
it('RW01 takes the complete tail evidence and records its actual source range', async () => {
  const body = '前'.repeat(5900) + '末段關鍵'.repeat(20);
  const item = {
    ...evidence('tail', 'text', body),
    primarySpan: { start: 5900, end: body.length },
    sourceStart: 200,
  };
  const window = await buildEvidenceWindow('關鍵', item, tokenizer, 'gte-r1');
  expect(window?.text).toContain(body.slice(5900));
  expect(window!.start).toBeGreaterThan(5000);
  expect(window!.end).toBe(body.length + 200);
  expect(window!.text).toBe(body.slice(window!.start - 200, window!.end - 200));
  expect(window!.pairTokens).toBeLessThanOrEqual(512);
});
it('RW03 preserves an over-budget query and performs zero scoring calls', async () => {
  const f = fixture(async () => [1, 2, 3]);
  await rerankCandidates('繁'.repeat(300), hits(inputs), 5, f.deps);
  expect(f.call).not.toHaveBeenCalled();
  expect(f.traces[0].reason).toBe('query-over-budget');
  await f.provider.unload();
});
it('RW04 reduces metadata before removing complete primary evidence', async () => {
  const item = {
    ...evidence('long', 'text', '證'.repeat(300)),
    metadata: '標'.repeat(1500),
    primarySpan: { start: 0, end: 300 },
  };
  const w = await buildEvidenceWindow('查'.repeat(200), item, tokenizer, 'gte-r1');
  expect(w?.text).toBe(item.body);
  expect(w!.metadata.length).toBeLessThanOrEqual(3);
  expect(w!.pairTokens).toBeLessThanOrEqual(512);
});
it('RW05 and RW06 use one main window and refuse an oversized primary span', async () => {
  const item = {
    ...evidence('two', 'text', '主'.repeat(100) + '空'.repeat(1000) + '次'.repeat(100)),
    primarySpan: { start: 0, end: 100 },
  };
  const w = await buildEvidenceWindow('q', item, tokenizer, 'gte-r1');
  expect(w?.text).not.toContain('次');
  expect(
    await buildEvidenceWindow(
      'q',
      { ...item, primarySpan: { start: 0, end: 1000 } },
      tokenizer,
      'gte-r1',
    ),
  ).toBeNull();
});
it('RW07 and RW11 retain unreliable OCR and refuse unanchored long documents', async () => {
  expect(
    await buildEvidenceWindow('q', evidence('p20', 'unreliable-ocr', '文字'), tokenizer, 'gte-r1'),
  ).toBeNull();
  expect(
    await buildEvidenceWindow(
      'q',
      evidence('dense', 'text', '字'.repeat(6000)),
      tokenizer,
      'gte-r1',
    ),
  ).toBeNull();
  expect(
    (
      await buildEvidenceWindow(
        'q',
        evidence('chunk', 'text', '字'.repeat(400)),
        tokenizer,
        'gte-r1',
      )
    )?.text,
  ).toHaveLength(400);
});
it('RW08 uses exact grapheme-safe source offsets across CRLF and combining characters', async () => {
  const body = '中\r\ne\u0301🙂'.repeat(200);
  const item = { ...evidence('unicode', 'text', body), primarySpan: { start: 700, end: 707 } };
  const w = await buildEvidenceWindow('q', item, tokenizer, 'gte-r1');
  expect(w).not.toBeNull();
  expect(body.slice(w!.start, w!.end)).toBe(w!.text);
  expect(w!.text).not.toMatch(/^\n|^\u0301|\r$|e$/u);
});
it('RW09 and RW10 fingerprint revision model tokenizer and original query independently', async () => {
  const item = evidence('x', 'text', '繁簡體專名');
  const a = await buildEvidenceWindow('q', item, tokenizer, 'gte-r1');
  for (const [query, e, model] of [
    ['q', { ...item, sourceRevision: 'r5' }, 'gte-r1'],
    ['q', item, 'gte-r2'],
    ['new', item, 'gte-r1'],
  ] as const) {
    expect((await buildEvidenceWindow(query, e, tokenizer, model))!.fingerprint).not.toBe(
      a!.fingerprint,
    );
  }
});
it('RW12 counts the final pair template and refuses evidence that cannot fit intact', async () => {
  const extra: PairTokenizer = {
    ...tokenizer,
    countPair: async (q, d) => Array.from(q).length + Array.from(d).length + 24,
  };
  const item = {
    ...evidence('template', 'text', '字'.repeat(490)),
    primarySpan: { start: 0, end: 490 },
  };
  expect(await buildEvidenceWindow('q', item, extra, 'gte-r1')).toBeNull();
});
it('unload holds physical resource ownership until the actual operation settles', async () => {
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const f = fixture(async () => {
    started();
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return [1, 2, 3];
  });
  const result = f.provider.score(identity, 'q', ['A', 'C', 'D']);
  await entered;
  const rejected = expect(result).rejects.toThrow('Reranker unloaded');
  const unloading = f.provider.unload();
  const sameRetirement = f.provider.unload();
  expect(sameRetirement).toBe(unloading);
  expect(f.dispose).not.toHaveBeenCalled();
  release();
  await rejected;
  await unloading;
  expect(f.dispose).toHaveBeenCalledTimes(1);
});
it('RM03 singleton and unscored windows skip target resolution even when the selected local model is unavailable', async () => {
  const resolver = vi.fn(() => {
    throw new Error('selected local unavailable');
  });
  const remote = vi.fn(() => null);
  const traces: RerankTrace[] = [];
  setLocalRerankResolver(resolver);
  try {
    for (const items of [
      [evidence('image', 'image')],
      [evidence('ocr', 'unreliable-ocr')],
      [evidence('P', 'image'), evidence('Q', 'image')],
      [evidence('A')],
      [evidence('P', 'image'), evidence('A'), evidence('B')],
    ]) {
      await rerankCandidates('q', hits(items), items.length, {
        identity,
        evidence: items,
        windowSize: 2,
        resolveModel: remote,
        onTrace: (trace) => traces.push(trace),
      });
    }
    expect(resolver).not.toHaveBeenCalled();
    expect(remote).not.toHaveBeenCalled();
    expect(
      traces.map((t) => [t.state, t.reason, t.eligibleCount, t.submittedPairs, t.returnedScores]),
    ).toEqual([
      ['not-run', 'no-eligible-text', 0, 0, 0],
      ['not-run', 'no-eligible-text', 0, 0, 0],
      ['not-run', 'no-eligible-text', 0, 0, 0],
      ['not-run', 'single-eligible', 1, 0, 0],
      ['not-run', 'single-eligible', 1, 0, 0],
    ]);
  } finally {
    setLocalRerankResolver(() => null);
  }
});
it('captures one local assignment synchronously and never resolves remote after selected-local failure', async () => {
  const f = fixture(async () => [1, 2, 3]);
  const resolver = vi.fn(() => ({ provider: f.provider, context: identity }));
  const remote = vi.fn(() => null);
  setLocalRerankResolver(resolver);
  try {
    const { local: _local, ...deps } = f.deps;
    const result = rerankCandidates('q', hits(inputs), 5, { ...deps, resolveModel: remote });
    expect(resolver).toHaveBeenCalledTimes(1);
    expect((await result).map((item) => item.id)).toEqual(['D', 'B', 'C', 'A', 'E']);
    resolver.mockImplementation(() => {
      throw new Error('selected local unavailable');
    });
    expect(await rerankCandidates('q', hits(inputs), 5, { ...deps, resolveModel: remote })).toEqual(
      hits(inputs),
    );
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(remote).not.toHaveBeenCalled();
    expect(f.traces[1]).toMatchObject({
      reason: 'model-resolution-failed',
      state: 'fallback',
      submittedPairs: 0,
    });
  } finally {
    setLocalRerankResolver(() => null);
    await f.provider.unload();
  }
});
it('an abandoned physical load stays single-flight through late handle disposal and unload', async () => {
  const controller = new AbortController();
  const resources = createLocalResources();
  let complete!: () => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  let finishDispose!: () => void;
  let disposing!: () => void;
  const disposalEntered = new Promise<void>((resolve) => {
    disposing = resolve;
  });
  const dispose = vi.fn(async () => {
    disposing();
    await new Promise<void>((resolve) => {
      finishDispose = resolve;
    });
  });
  const load = vi.fn(async () => {
    started();
    await new Promise<void>((resolve) => {
      complete = resolve;
    });
    return { tokenizer, fingerprint: 'late-session', score: async () => [1], dispose };
  });
  const provider = new LocalRerankerProvider({ load }, resources, identity.selectionRevision);
  const first = provider.prepare({ ...identity, signal: controller.signal });
  await entered;
  controller.abort(new Error('cancel-load'));
  await expect(first).rejects.toThrow('cancel-load');
  const second = provider.prepare(identity);
  const secondFailure = expect(second).rejects.toBeInstanceOf(DOMException);
  // The first logical caller has settled; another request must still join its physical load.
  await Promise.resolve();
  expect(load).toHaveBeenCalledTimes(1);
  complete();
  await disposalEntered;
  const third = provider.prepare(identity);
  const thirdFailure = expect(third).rejects.toBeInstanceOf(DOMException);
  expect(load).toHaveBeenCalledTimes(1);
  finishDispose();
  await secondFailure;
  await thirdFailure;
  await provider.unload();
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledTimes(1);
});
it('local request cancellation during final source revalidation cannot publish scores', async () => {
  const controller = new AbortController();
  const f = fixture(async () => [1, 2, 3]);
  const failure = new Error('cancel-during-revalidation');
  await expect(
    rerankCandidates('q', hits(inputs), 5, {
      ...f.deps,
      local: { provider: f.provider, context: { ...identity, signal: controller.signal } },
      revalidate: async () => {
        controller.abort(failure);
        return true;
      },
    }),
  ).rejects.toBe(failure);
  expect(f.traces[0]).toMatchObject({
    state: 'cancelled',
    reason: 'cancelled',
    submittedPairs: 3,
    returnedScores: 3,
  });
  expect(f.traces[0].scores).toBeUndefined();
  await f.provider.unload();
});
it('a failed physical disposal retains the same retirement and is never retried by unload', async () => {
  const f = fixture(async () => [1, 2, 3]);
  await f.provider.prepare(identity);
  const failure = new Error('uncertain physical disposal');
  f.dispose.mockRejectedValueOnce(failure);
  const retirement = f.provider.unload();
  await expect(retirement).rejects.toBe(failure);
  expect(f.provider.unload()).toBe(retirement);
  await expect(f.provider.unload()).rejects.toBe(failure);
  expect(f.dispose).toHaveBeenCalledTimes(1);
  await expect(f.provider.prepare(identity)).rejects.toThrow('Reranker selection changed');
});
it('identified requests without qualified evidence never score raw legacy body text', async () => {
  const resolve = vi.fn(() => null);
  const traces: RerankTrace[] = [];
  expect(
    await rerankCandidates('q', hits(inputs), 5, {
      identity,
      resolveModel: resolve,
      onTrace: (trace) => traces.push(trace),
    }),
  ).toEqual(hits(inputs));
  expect(resolve).not.toHaveBeenCalled();
  expect(traces[0]).toMatchObject({
    state: 'fallback',
    reason: 'evidence-window-unavailable',
    submittedPairs: 0,
    returnedScores: 0,
  });
});
it('cancelling the first project does not cancel another projects joined model load', async () => {
  const controller = new AbortController();
  const resources = createLocalResources();
  let complete!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let physicalSignal!: AbortSignal;
  const dispose = vi.fn(async () => {});
  const load = vi.fn(async (signal: AbortSignal) => {
    physicalSignal = signal;
    entered();
    await new Promise<void>((resolve) => {
      complete = resolve;
    });
    return { tokenizer, fingerprint: 'joined-session', score: async () => [1], dispose };
  });
  const provider = new LocalRerankerProvider({ load }, resources, identity.selectionRevision);
  const first = provider.prepare({ ...identity, signal: controller.signal });
  await started;
  const second = provider.prepare({
    ...identity,
    projectId: 'project-B',
    requestId: 'request-B',
    logicalQueryId: 'query-B',
  });
  controller.abort(new Error('cancel-project-A'));
  await expect(first).rejects.toThrow('cancel-project-A');
  expect(physicalSignal.aborted).toBe(false);
  expect(load).toHaveBeenCalledTimes(1);
  complete();
  expect((await second).fingerprint).toBe('joined-session');
  expect(dispose).not.toHaveBeenCalled();
  await provider.unload();
  expect(dispose).toHaveBeenCalledTimes(1);
});
it('D4 cancellation precedes a false source revalidation result', async () => {
  const controller = new AbortController();
  const failure = new Error('cancel-before-false');
  const f = fixture(async () => [1, 2, 3]);
  await expect(
    rerankCandidates('q', hits(inputs), 5, {
      ...f.deps,
      signal: controller.signal,
      revalidate: async (signal) => {
        expect(signal?.aborted).toBe(false);
        controller.abort(failure);
        return false;
      },
    }),
  ).rejects.toBe(failure);
  expect(f.traces[0]).toMatchObject({ state: 'cancelled', reason: 'cancelled' });
  await f.provider.unload();
});
it('D4 pending revalidation obeys cancellation and observes a late rejection', async () => {
  const controller = new AbortController();
  let entered!: () => void;
  const started = new Promise<void>((r) => {
    entered = r;
  });
  let reject!: (error: unknown) => void;
  const work = new Promise<boolean>((_, r) => {
    reject = r;
  });
  const failure = new Error('cancel-pending-revalidation');
  const f = fixture(async () => [1, 2, 3]);
  const result = rerankCandidates('q', hits(inputs), 5, {
    ...f.deps,
    signal: controller.signal,
    revalidate: (signal) => {
      expect(signal?.aborted).toBe(false);
      entered();
      return work;
    },
  });
  await started;
  controller.abort(failure);
  await expect(result).rejects.toBe(failure);
  reject(new Error('late revalidation failure'));
  await f.provider.unload();
  expect(f.traces[0].state).toBe('cancelled');
});
it('D4 the existing deadline bounds revalidation without swallowing timeout', async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  let entered!: () => void;
  const started = new Promise<void>((r) => {
    entered = r;
  });
  const f = fixture(async () => [1, 2, 3]);
  try {
    const result = rerankCandidates('q', hits(inputs), 5, {
      ...f.deps,
      revalidate: () => {
        entered();
        return new Promise<boolean>(() => {});
      },
    });
    await started;
    deadline.abort(new DOMException('test deadline', 'TimeoutError'));
    expect(await result).toEqual(hits(inputs));
    expect(timeout).toHaveBeenCalledWith(30000);
    expect(f.traces[0]).toMatchObject({ state: 'fallback', reason: 'timeout' });
  } finally {
    timeout.mockRestore();
    await f.provider.unload();
  }
});
it('D4 pre-aborted logical waiting observes created rejection and actual admission rejection', async () => {
  const controller = new AbortController();
  const failure = new Error('already-aborted');
  controller.abort(failure);
  await expect(
    waitForRerank(Promise.reject(new Error('observed-work')), controller.signal),
  ).rejects.toBe(failure);
  const f = fixture(async () => [1, 2, 3]);
  await f.provider.prepare(identity);
  const running = new AbortController();
  await expect(
    f.provider.withSession({ ...identity, signal: running.signal }, async () => {
      running.abort(failure);
      throw new Error('late physical callback rejection');
    }),
  ).rejects.toBe(failure);
  await f.provider.unload();
});
it('D4 whole source text takes priority over optional metadata despite a partial primary span', async () => {
  const item = {
    ...evidence('source', 'text', '證'.repeat(300)),
    metadata: '標'.repeat(500),
    primarySpan: { start: 100, end: 150 },
  };
  const result = await buildEvidenceWindow('q'.repeat(100), item, tokenizer, 'gte');
  expect(result?.text).toBe(item.body);
  expect(result?.start).toBe(0);
  expect(result?.end).toBe(300);
  expect(result!.metadata.length).toBeLessThan(128);
  expect(result!.pairTokens).toBeLessThanOrEqual(512);
});
it('D4 oversized source and metadata never reach whole-source tokenizer preprocessing', async () => {
  const count = vi.fn(tokenizer.count);
  const countPair = vi.fn(tokenizer.countPair);
  const body = '前'.repeat(50000) + '末尾';
  const item = {
    ...evidence('tail', 'text', body),
    metadata: '標'.repeat(50000),
    primarySpan: { start: 50000, end: 50002 },
  };
  const result = await buildEvidenceWindow('q', item, { count, countPair }, 'gte');
  expect(result?.text).toContain('末尾');
  expect(result?.end).toBe(body.length);
  expect(
    countPair.mock.calls.every(([q, d]) => q.length + d.length <= RERANK_SOURCE_CHAR_LIMIT + 2049),
  ).toBe(true);
  expect(count.mock.calls.every(([text]) => text.length <= 2048)).toBe(true);
  expect(countPair.mock.calls.length).toBeLessThan(40);
  const before = countPair.mock.calls.length;
  expect(
    await buildEvidenceWindow(
      'q',
      evidence('unanchored', 'text', body),
      { count, countPair },
      'gte',
    ),
  ).toBeNull();
  expect(countPair).toHaveBeenCalledTimes(before);
});
it('D4 trace records every outside and undispatched slot but never submitted slots as skipped', async () => {
  const f = fixture(async () => [1, 2, 3]);
  await rerankCandidates('q', hits(inputs), 5, f.deps);
  expect(f.traces[0].skipped).toEqual([
    { index: 1, reason: 'no-reliable-text' },
    { index: 4, reason: 'outside-window' },
  ]);
  await f.provider.unload();
  const items = Array.from({ length: 10 }, (_, i) => evidence(String(i)));
  let calls = 0;
  const bad = fixture(async (_q, docs) => {
    if (++calls === 2) throw new Error('batch failure');
    return docs.map(() => 1);
  });
  await rerankCandidates('q', hits(items), 10, { ...bad.deps, evidence: items, windowSize: 9 });
  expect(bad.traces[0].skipped).toEqual([
    { index: 8, reason: 'not-dispatched' },
    { index: 9, reason: 'outside-window' },
  ]);
  await bad.provider.unload();
});
it('D4 remote qualified inputs retain real source ranges without fabricated local measurements', async () => {
  const items = [
    { ...evidence('A', 'text', 'source A'), sourceStart: 300, metadata: ' Title ' },
    evidence('B', 'reliable-ocr', 'source B'),
  ];
  const traces: RerankTrace[] = [];
  await rerankCandidates('q', hits(items), 2, {
    identity,
    evidence: items,
    resolveModel: () => ({
      keyId: 'k',
      modelId: 'remote',
      protocol: 'openai-compatible',
      baseUrl: 'https://example.invalid',
      apiKey: 'test',
      capability: 'rerank',
    }),
    rerank: async (_m, _q, docs) => {
      expect(docs).toEqual(['Title\nsource A', 'source B']);
      return [1, 2];
    },
    onTrace: (t) => traces.push(t),
  });
  expect(traces[0].windows[0]).toEqual({
    candidateId: 'A',
    sourceRevision: 'r4',
    start: 300,
    end: 308,
    text: 'source A',
    metadata: 'Title',
  });
  expect(traces[0].windows.every((w) => !('pairTokens' in w) && !('fingerprint' in w))).toBe(true);
});
it('D4 local preparation failure keeps actual model unknown rather than using assignment revision', async () => {
  const resources = createLocalResources();
  const provider = new LocalRerankerProvider(
    {
      load: async () => {
        throw new Error('unavailable');
      },
    },
    resources,
    'v1',
  );
  const traces: RerankTrace[] = [];
  await rerankCandidates('q', hits(inputs), 5, {
    identity,
    evidence: inputs,
    local: { provider, context: { ...identity, selectionRevision: 'v1' } },
    onTrace: (t) => traces.push(t),
  });
  expect(traces[0]).toMatchObject({
    model: null,
    selectionRevision: 'v1',
    submittedPairs: 0,
    returnedScores: 0,
  });
  await provider.unload();
});
