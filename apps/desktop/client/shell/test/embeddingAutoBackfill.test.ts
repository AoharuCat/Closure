import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  isDbOpen: vi.fn(() => true),
  getDb: vi.fn(),
  vectorIntegrationAvailable: vi.fn(() => true),
  vectorIntegrationDescriptor: vi.fn((): { model: string; dimension: number } | undefined => ({
    model: 'onnx-community/embeddinggemma-2-ONNX',
    dimension: 768,
  })),
  reconcileVectorPayloads: vi.fn(async () => ({ removed: 0, unknown: 0, unpublished: 0 })),
  rebuildProjectVectorSources: vi.fn(async () => ({
    gaps: [],
    payloads: { current: 1, unpublished: 0, retired: 0, errors: 0 },
    originalUnits: 1,
  })),
  rebuildRegisteredVectorSources: vi.fn(async () => ({
    gaps: [],
    payloads: { current: 1, unpublished: 0, retired: 0, errors: 0 },
    originalUnits: 1,
  })),
  scanAndReindexCraftKb: vi.fn(async () => undefined),
  reindexAllCraft: vi.fn(
    async (): Promise<{
      reindexed: number;
      dimChanged: boolean;
      newDim: number | null;
      cardsReembedded: number;
    }> => ({ reindexed: 1, dimChanged: false, newDim: 768, cardsReembedded: 0 }),
  ),
  getProjectById: vi.fn(),
  isShowcaseSandboxTarget: vi.fn(() => false),
  handle: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: mocks.handle },
}));
vi.mock('../main/db/index', () => ({
  isDbOpen: mocks.isDbOpen,
  getDb: mocks.getDb,
}));
vi.mock('../main/db/vectorIntegration', () => ({
  vectorIntegrationAvailable: mocks.vectorIntegrationAvailable,
  vectorIntegrationDescriptor: mocks.vectorIntegrationDescriptor,
  reconcileVectorPayloads: mocks.reconcileVectorPayloads,
}));
vi.mock('../main/db/vectorRebuild', () => ({
  rebuildProjectVectorSources: mocks.rebuildProjectVectorSources,
  rebuildRegisteredVectorSources: mocks.rebuildRegisteredVectorSources,
}));
vi.mock('../main/db/closureCraftIndexer', () => ({
  scanAndReindexCraftKb: mocks.scanAndReindexCraftKb,
  reindexAllCraft: mocks.reindexAllCraft,
}));
vi.mock('../main/db/projectRepository', () => ({
  getProjectById: mocks.getProjectById,
  SHOWCASE_SANDBOX_PROJECT_ID: '00000',
}));
vi.mock('../main/core/showcaseExecutionPolicy', () => ({
  isShowcaseSandboxTarget: mocks.isShowcaseSandboxTarget,
}));
vi.mock('../main/logger', () => ({
  getLogger: () => ({ info: mocks.info, warn: mocks.warn }),
}));

import {
  isEmbeddingSweepInflight,
  startBackgroundEmbeddingSweep,
  waitForEmbeddingSweepIdle,
} from '../main/db/embeddingSweepGate';
import {
  resetAutoBackfillCooldown,
  scheduleAutoBackfillIfPendingOnProviderReady,
  schedulePendingIndexAutoBackfill,
} from '../main/db/embeddingAutoBackfill';
import { registerClosureCraftIpc } from '../main/ipc/closureCraftIpc';

function mockPendingCounts(counts: {
  craftTotal?: number;
  craftPending?: number;
  storyPending?: number;
}) {
  mocks.getDb.mockReturnValue({
    prepare: (sql: string) => ({
      get: () => {
        if (sql.includes('FROM closure_craft_entry WHERE content_hash IS NULL')) {
          return { n: counts.craftPending ?? 0 };
        }
        if (sql.includes('FROM closure_craft_entry')) {
          return { n: counts.craftTotal ?? 0 };
        }
        if (sql.includes('FROM closure_entry')) {
          return { n: counts.storyPending ?? 0 };
        }
        return { n: 0 };
      },
    }),
  });
}

describe('KB index non-blocking rebuild & background auto-backfill', () => {
  beforeEach(async () => {
    await waitForEmbeddingSweepIdle();
    vi.clearAllMocks();
    resetAutoBackfillCooldown();
    mocks.isDbOpen.mockReturnValue(true);
    mocks.vectorIntegrationAvailable.mockReturnValue(true);
    mocks.vectorIntegrationDescriptor.mockReturnValue({
      model: 'onnx-community/embeddinggemma-2-ONNX',
      dimension: 768,
    });
    mocks.isShowcaseSandboxTarget.mockReturnValue(false);
    mocks.getProjectById.mockReturnValue({ projectId: '00001', path: 'C:/works/demo' });
    mockPendingCounts({ craftTotal: 10, craftPending: 0, storyPending: 0 });
  });

  afterEach(async () => {
    await waitForEmbeddingSweepIdle();
  });

  it('closure:rebuild-craft-kb returns immediately non-blocking, marks sweepInflight synchronously, and runs on next macrotask', async () => {
    let finishCraft!: (res: {
      reindexed: number;
      dimChanged: boolean;
      newDim: number | null;
      cardsReembedded: number;
    }) => void;
    mocks.reindexAllCraft.mockReturnValue(
      new Promise((resolve) => {
        finishCraft = resolve;
      }),
    );

    registerClosureCraftIpc();
    const call = mocks.handle.mock.calls.find(([ch]) => ch === 'closure:rebuild-craft-kb');
    expect(call).toBeTruthy();
    const mainFrame = { isDestroyed: () => false };
    const mainEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    };
    const handler = call![1] as (
      event: unknown,
    ) => Promise<{ ok: boolean; reindexed?: number; error?: string }>;

    const result = await handler(mainEvent);
    expect(result).toEqual({ ok: true, reindexed: 0, dimChanged: false, newDim: 768 });
    // Sweep gate is acquired synchronously before IPC returns; heavy rebuild has NOT started yet.
    expect(isEmbeddingSweepInflight()).toBe(true);
    expect(mocks.reindexAllCraft).not.toHaveBeenCalled();

    // Yield to macrotask queue so background sweep begins.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mocks.reindexAllCraft).toHaveBeenCalledTimes(1);
    expect(mocks.reindexAllCraft).toHaveBeenCalledWith({ force: true, signal: undefined });
    expect(isEmbeddingSweepInflight()).toBe(true);

    // Concurrent click coalesces without spawning a second rebuild.
    const dup = await handler(mainEvent);
    expect(dup).toEqual({ ok: true, reindexed: 0, dimChanged: false, newDim: 768 });
    expect(mocks.reindexAllCraft).toHaveBeenCalledTimes(1);

    finishCraft({ reindexed: 34, dimChanged: false, newDim: 768, cardsReembedded: 2 });
    await waitForEmbeddingSweepIdle();
    expect(isEmbeddingSweepInflight()).toBe(false);
  });

  it('closure:rebuild-craft-kb returns no-embedding-model without starting sweep when provider is unavailable', async () => {
    mocks.vectorIntegrationAvailable.mockReturnValue(false);
    registerClosureCraftIpc();
    const mainFrame = { isDestroyed: () => false };
    const mainEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    };
    const handler = mocks.handle.mock.calls.find(
      ([ch]) => ch === 'closure:rebuild-craft-kb',
    )![1] as (event: unknown) => Promise<unknown>;
    expect(await handler(mainEvent)).toEqual({ ok: false, error: 'no-embedding-model' });
    expect(isEmbeddingSweepInflight()).toBe(false);
    expect(mocks.reindexAllCraft).not.toHaveBeenCalled();
  });

  it('startBackgroundEmbeddingSweep yields to event loop between batches so interleaved UI/timer work runs smoothly', async () => {
    const events: string[] = [];
    const started = startBackgroundEmbeddingSweep(async () => {
      for (let i = 0; i < 3; i += 1) {
        events.push(`batch-${i}`);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    });
    expect(started).toBe(true);
    expect(isEmbeddingSweepInflight()).toBe(true);
    // Immediate macrotask interleaves before/between batches.
    events.push('ipc-returned');
    setImmediate(() => {
      events.push('ui-tick');
    });
    await waitForEmbeddingSweepIdle();
    expect(events[0]).toBe('ipc-returned');
    expect(events).toContain('ui-tick');
    expect(events.indexOf('ui-tick')).toBeLessThan(events.indexOf('batch-2'));
    expect(isEmbeddingSweepInflight()).toBe(false);
  });

  it('auto-backfills pending craft + story entries when vector model is ready and prevents re-entry', async () => {
    let craftPending = 3;
    let storyPending = 2;
    mocks.getDb.mockReturnValue({
      prepare: (sql: string) => ({
        get: () => {
          if (sql.includes('FROM closure_craft_entry WHERE content_hash IS NULL'))
            return { n: craftPending };
          if (sql.includes('FROM closure_entry')) return { n: storyPending };
          return { n: 10 };
        },
      }),
    });
    mocks.scanAndReindexCraftKb.mockImplementation(async () => {
      craftPending = 0;
    });
    mocks.rebuildProjectVectorSources.mockImplementation(async () => {
      storyPending = 0;
      return {
        gaps: [],
        payloads: { current: 2, unpublished: 0, retired: 0, errors: 0 },
        originalUnits: 2,
      };
    });

    const first = schedulePendingIndexAutoBackfill({
      reason: 'index-status',
      craftPending: 3,
      projectId: '00001',
      storyPending: 2,
    });
    expect(first).toBe(true);
    expect(isEmbeddingSweepInflight()).toBe(true);

    // Re-entry while inflight is blocked.
    const second = schedulePendingIndexAutoBackfill({
      reason: 'index-status',
      craftPending: 3,
      projectId: '00001',
      storyPending: 2,
    });
    expect(second).toBe(false);

    await waitForEmbeddingSweepIdle();
    expect(mocks.scanAndReindexCraftKb).toHaveBeenCalledTimes(1);
    expect(mocks.reindexAllCraft).toHaveBeenCalledWith({ force: false, signal: undefined });
    expect(mocks.rebuildProjectVectorSources).toHaveBeenCalledWith('00001', {
      force: false,
      signal: undefined,
    });
    expect(isEmbeddingSweepInflight()).toBe(false);
  });

  it('anti-loop cooldown blocks immediate repeated retries when pending count fails to decrease, and model change resets it', async () => {
    mockPendingCounts({ craftTotal: 10, craftPending: 2, storyPending: 0 });
    const first = schedulePendingIndexAutoBackfill({
      reason: 'index-status',
      craftPending: 2,
    });
    expect(first).toBe(true);
    await waitForEmbeddingSweepIdle();
    expect(mocks.scanAndReindexCraftKb).toHaveBeenCalledTimes(1);

    // Pending stayed at 2 -> cooldown blocks immediate re-trigger (no infinite loop!).
    const retrySameModel = schedulePendingIndexAutoBackfill({
      reason: 'index-status',
      craftPending: 2,
    });
    expect(retrySameModel).toBe(false);
    expect(mocks.scanAndReindexCraftKb).toHaveBeenCalledTimes(1);

    // Switching to a new embedding model immediately clears cooldown and allows backfill.
    mocks.vectorIntegrationDescriptor.mockReturnValue({
      model: 'remote-embed-v2',
      dimension: 1024,
    });
    const retryNewModel = schedulePendingIndexAutoBackfill({
      reason: 'index-status',
      configuredModelId: 'remote-embed-v2',
      craftPending: 2,
    });
    expect(retryNewModel).toBe(true);
    await waitForEmbeddingSweepIdle();
    expect(mocks.scanAndReindexCraftKb).toHaveBeenCalledTimes(2);
  });

  it('never triggers or errors when no embedding model is configured or available', () => {
    mocks.vectorIntegrationAvailable.mockReturnValue(false);
    expect(
      schedulePendingIndexAutoBackfill({
        reason: 'index-status',
        craftPending: 5,
        projectId: '00001',
        storyPending: 4,
      }),
    ).toBe(false);
    expect(scheduleAutoBackfillIfPendingOnProviderReady()).toBe(false);

    mocks.vectorIntegrationAvailable.mockReturnValue(true);
    mocks.vectorIntegrationDescriptor.mockReturnValue(undefined);
    expect(
      schedulePendingIndexAutoBackfill({
        reason: 'index-status',
        craftPending: 5,
      }),
    ).toBe(false);
    expect(mocks.scanAndReindexCraftKb).not.toHaveBeenCalled();
    expect(mocks.rebuildProjectVectorSources).not.toHaveBeenCalled();
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('strictly enforces 00000 showcase sandbox read-only boundary during auto-backfill', async () => {
    mocks.getProjectById.mockReturnValue({ projectId: '00000', path: 'C:/sandbox/00000' });
    mocks.isShowcaseSandboxTarget.mockReturnValue(true);

    // Only 00000 story pending -> must refuse completely (never write sandbox!).
    expect(
      schedulePendingIndexAutoBackfill({
        reason: 'index-status',
        craftPending: 0,
        projectId: '00000',
        storyPending: 5,
      }),
    ).toBe(false);
    expect(mocks.rebuildProjectVectorSources).not.toHaveBeenCalled();

    // Global craft pending alongside open 00000 sandbox -> backfills global craft ONLY, never 00000 story!
    expect(
      schedulePendingIndexAutoBackfill({
        reason: 'index-status',
        craftPending: 2,
        projectId: '00000',
        storyPending: 5,
      }),
    ).toBe(true);
    await waitForEmbeddingSweepIdle();
    expect(mocks.scanAndReindexCraftKb).toHaveBeenCalledTimes(1);
    expect(mocks.rebuildProjectVectorSources).not.toHaveBeenCalled();
  });

  it('scheduleAutoBackfillIfPendingOnProviderReady triggers full registered backfill when pending SQL rows exist', async () => {
    mockPendingCounts({ craftTotal: 10, craftPending: 2, storyPending: 3 });
    expect(scheduleAutoBackfillIfPendingOnProviderReady()).toBe(true);
    expect(isEmbeddingSweepInflight()).toBe(true);
    await waitForEmbeddingSweepIdle();
    expect(mocks.reconcileVectorPayloads).toHaveBeenCalledTimes(1);
    expect(mocks.rebuildRegisteredVectorSources).toHaveBeenCalledWith({
      force: false,
      signal: undefined,
    });
  });
});
