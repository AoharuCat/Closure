import { beforeEach, describe, expect, it, vi } from 'vitest';

const { reconcileVectorPayloads, rebuildRegisteredVectorSources, info, warn } = vi.hoisted(() => ({
  reconcileVectorPayloads: vi.fn(),
  rebuildRegisteredVectorSources: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('../main/db/vectorIntegration', () => ({ reconcileVectorPayloads }));
vi.mock('../main/db/vectorRebuild', () => ({ rebuildRegisteredVectorSources }));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ info, warn }) }));

import {
  reconcileEmbeddingIndexOnStartup,
  isEmbeddingSweepInflight,
} from '../main/db/embeddingIndexReconcile';

describe('reconcileEmbeddingIndexOnStartup', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    reconcileVectorPayloads.mockResolvedValue({ removed: 0, unknown: 0, unpublished: 0 });
    rebuildRegisteredVectorSources.mockResolvedValue({ gaps: [], rebuilt: 0 });
  });

  it('reconciles retired payloads then rebuilds registered vector sources with force:false and logs observations', async () => {
    const deletion = { removed: 2, unknown: 0, unpublished: 1 };
    const report = { gaps: [], rebuilt: 5 };
    reconcileVectorPayloads.mockResolvedValue(deletion);
    rebuildRegisteredVectorSources.mockResolvedValue(report);

    const ac = new AbortController();
    await reconcileEmbeddingIndexOnStartup(ac.signal);

    expect(reconcileVectorPayloads).toHaveBeenCalledTimes(1);
    expect(rebuildRegisteredVectorSources).toHaveBeenCalledWith({
      force: false,
      signal: ac.signal,
    });
    expect(info).toHaveBeenCalledWith(
      { report, deletion },
      'embedding reconcile completed its observations; gaps remain pending',
    );
    expect(isEmbeddingSweepInflight()).toBe(false);
  });

  it('skips work immediately when signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort(new Error('shutdown'));

    await reconcileEmbeddingIndexOnStartup(ac.signal);

    expect(reconcileVectorPayloads).not.toHaveBeenCalled();
    expect(rebuildRegisteredVectorSources).not.toHaveBeenCalled();
    expect(isEmbeddingSweepInflight()).toBe(false);
  });

  it('stops before rebuild when signal aborts during payload reconciliation', async () => {
    const ac = new AbortController();
    reconcileVectorPayloads.mockImplementation(async () => {
      ac.abort(new Error('mid-flight'));
      return { removed: 1, unknown: 0, unpublished: 0 };
    });

    await reconcileEmbeddingIndexOnStartup(ac.signal);

    expect(reconcileVectorPayloads).toHaveBeenCalledTimes(1);
    expect(rebuildRegisteredVectorSources).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(isEmbeddingSweepInflight()).toBe(false);
  });

  it('prevents concurrent sweeps via isEmbeddingSweepInflight gate and releases on completion', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    reconcileVectorPayloads.mockImplementation(async () => {
      expect(isEmbeddingSweepInflight()).toBe(true);
      await gate;
      return { removed: 0, unknown: 0, unpublished: 0 };
    });

    const first = reconcileEmbeddingIndexOnStartup();
    expect(isEmbeddingSweepInflight()).toBe(true);

    // Concurrent call returns immediately without double-running.
    await reconcileEmbeddingIndexOnStartup();
    expect(reconcileVectorPayloads).toHaveBeenCalledTimes(1);

    release();
    await first;
    expect(isEmbeddingSweepInflight()).toBe(false);
    expect(rebuildRegisteredVectorSources).toHaveBeenCalledTimes(1);
  });

  it('releases inflight gate when rebuild throws', async () => {
    rebuildRegisteredVectorSources.mockRejectedValue(new Error('disk full'));

    await expect(reconcileEmbeddingIndexOnStartup()).rejects.toThrow('disk full');
    expect(isEmbeddingSweepInflight()).toBe(false);
  });
});
