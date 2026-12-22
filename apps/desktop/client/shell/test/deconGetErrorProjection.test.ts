import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeconCost, DeconJob } from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({
  job: null as DeconJob | null,
  readCost: vi.fn<(job: DeconJob) => Promise<DeconCost | undefined>>(),
  writes: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  app: { isPackaged: false },
}));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn: fixture.warn }) }));
vi.mock('../main/db/index', () => ({
  isDbOpen: () => false,
  getDb: () => {
    throw new Error('This read-projection fixture must not open a database');
  },
}));
vi.mock('../main/ipc/configIpc', () => ({
  readTaskModelSlots: () => {
    throw new Error('No model configuration read permitted');
  },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  resolveModel: () => {
    throw new Error('No model dispatch permitted');
  },
}));
vi.mock('@closure/desktop-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/desktop-agent')>()),
  resolveTaskModel: vi.fn(),
  assignmentThinkingControl: vi.fn(),
}));
vi.mock('@closure/model-protocols', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/model-protocols')>()),
  generateText: vi.fn(),
  generateEmbeddings: vi.fn(),
}));
vi.mock('../main/decon/deconNativeOperation', () => ({
  readDeconNativeCost: fixture.readCost,
  prepareDeconNativeOperation: vi.fn(),
  cancelDeconNativeOperation: vi.fn(),
  registerDeconNativeOperation: vi.fn(),
}));
vi.mock('../main/db/closure-decon', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/db/closure-decon')>()),
  getDeconJob: () => structuredClone(fixture.job),
  upsertDeconJob: (job: DeconJob) => {
    fixture.writes(job);
    fixture.job = structuredClone(job);
  },
  updateDeconJobStatus: vi.fn(),
  listDeconReviews: () => [],
  listDeconPassStates: () => [],
  listDeconEntities: () => [],
  listDeconReportMetas: () => [],
  getDeconDictionary: () => null,
}));
vi.mock('../main/db/closure-canon', () => ({ listDeconCanonEntries: () => [] }));
vi.mock('../main/db/materialIndexer', () => ({ getMaterialRow: () => null }));

import { createDeconIpcHandlers } from '../main/ipc/deconIpc';

const primary = 'p1b 第 4 章提取调用失败：claude-cli-compatibility-sdk-restart-required';
const refusal =
  'admission-authority(policy-denied): native-operation-family-original-bindings-unavailable';
const previousCost: DeconCost = {
  totalTokens: 142909,
  calls: 12,
  byPass: { p1b: { tokens: 138473, calls: 10 }, p1a: { tokens: 4436, calls: 2 } },
  estimated: true,
  nativeAccounting: {
    complete: true,
    knownSettledTokens: 142909,
    heldTokens: 262144,
    hasUnknown: true,
    hasViolation: false,
    nativeOperations: [
      { sessionId: 'owned-original-operation', originalRequestId: 'owned-original-request#1' },
    ],
  },
};
function storedJob(extra: Partial<DeconJob> = {}): DeconJob {
  return {
    jobId: 'decon-000000000001',
    materialRef: 'global:mat-000000000001',
    tier: 'coarse',
    dimensions: [],
    status: 'failed',
    budget: { totalTokens: 2000000, perPass: {} },
    cost: structuredClone(previousCost),
    materialContentHash: 'sha256:' + 'a'.repeat(64),
    derivedHash: 'sha256:' + 'b'.repeat(64),
    error: primary,
    createdAt: '2026-10-16T00:00:00.000Z',
    updatedAt: '2026-10-16T16:50:24.550Z',
    ...extra,
  };
}
function handlers() {
  return createDeconIpcHandlers({
    readCurrentFingerprints: () => ({
      materialContentHash: fixture.job!.materialContentHash,
      derivedHash: fixture.job!.derivedHash,
    }),
    readMaterialDerivedText: () => null,
    now: () => new Date('2026-10-17T00:00:00.000Z'),
  });
}
beforeEach(() => {
  fixture.job = storedJob();
  fixture.writes.mockClear();
  fixture.warn.mockClear();
  fixture.readCost.mockReset().mockRejectedValue(new Error(refusal));
});

describe('decon:get primary failure and native accounting projection', () => {
  it('keeps the stored first failure clean, logs accounting refusal, and retains prior unknown/holds without writing either error', async () => {
    const before = structuredClone(fixture.job);
    const consumer = handlers();
    const detail = await consumer.getDecon({ jobId: fixture.job!.jobId });
    expect(detail?.job.error).toBe(primary);
    expect(detail?.job.error).not.toContain('原生用量尚未核实');
    expect(detail?.job.status).toBe('failed');
    expect(detail?.job.cost).toEqual(previousCost);
    expect(fixture.job).toEqual(before);
    expect(fixture.writes).not.toHaveBeenCalled();
    expect(fixture.warn).toHaveBeenCalledWith(
      { err: refusal, jobId: before!.jobId },
      expect.stringContaining('prior display retained'),
    );
    expect((await consumer.getDecon({ jobId: before!.jobId }))?.job.error).toBe(detail?.job.error);
    expect(fixture.job?.error).toBe(primary);
  });

  it.each([null, '', ' \t\n'])(
    'does not pollute job.error when stored primary is blank (%j) and accounting read is refused',
    async (error) => {
      fixture.job = storedJob({ error });
      const detail = await handlers().getDecon({ jobId: fixture.job.jobId });
      expect(detail?.job.error).toBe(error);
      expect(detail?.job.status).toBe('failed');
      expect(detail?.job.cost).toEqual(previousCost);
      expect(fixture.job.error).toBe(error);
      expect(fixture.writes).not.toHaveBeenCalled();
      expect(fixture.warn).toHaveBeenCalledWith(
        { err: refusal, jobId: fixture.job.jobId },
        expect.stringContaining('prior display retained'),
      );
    },
  );

  it.each(['stale', 'cancelled'] as const)(
    'retains stored error cleanly without reopening the %s product gate',
    async (status) => {
      fixture.job = storedJob({ status, error: '  ' + primary + '  ' });
      const detail = await handlers().getDecon({ jobId: fixture.job.jobId });
      expect(detail).toMatchObject({
        fresh: false,
        freshReason: status,
        canon: [],
        entities: [],
        reportCounts: {},
      });
      expect(detail?.job.error).toBe('  ' + primary + '  ');
      expect(detail?.job.status).toBe(status);
      expect(detail?.job.cost).toEqual(previousCost);
      expect(fixture.writes).not.toHaveBeenCalled();
      expect(fixture.warn).toHaveBeenCalledWith(
        { err: refusal, jobId: fixture.job.jobId },
        expect.stringContaining('prior display retained'),
      );
    },
  );

  it('does not manufacture an error when the cost reader succeeds without a new snapshot', async () => {
    fixture.job = storedJob({ status: 'done', error: null });
    fixture.readCost.mockResolvedValue(undefined);
    const detail = await handlers().getDecon({ jobId: fixture.job.jobId });
    expect(detail?.job).toEqual(fixture.job);
    expect(detail?.job.error).toBeNull();
    expect(fixture.warn).not.toHaveBeenCalled();
    expect(fixture.writes).not.toHaveBeenCalled();
  });

  it('keeps a genuine stored failure on successful native-cost refresh and retains reported held/unknown facts', async () => {
    const refreshed: DeconCost = {
      ...structuredClone(previousCost),
      totalTokens: 142959,
      calls: 13,
      nativeAccounting: {
        ...structuredClone(previousCost.nativeAccounting!),
        knownSettledTokens: 142959,
      },
    };
    fixture.readCost.mockResolvedValue(refreshed);
    const detail = await handlers().getDecon({ jobId: fixture.job!.jobId });
    expect(detail?.job.error).toBe(primary);
    expect(detail?.job.status).toBe('failed');
    expect(detail?.job.cost).toEqual(refreshed);
    expect(fixture.writes).toHaveBeenCalledTimes(1);
    expect(fixture.warn).not.toHaveBeenCalled();
  });

  it('uses the current stored error after awaiting accounting rather than an earlier job snapshot', async () => {
    fixture.readCost.mockImplementation(async (job) => {
      fixture.job = { ...job, error: 'newly stored first failure' };
      throw new Error(refusal);
    });
    const detail = await handlers().getDecon({ jobId: fixture.job!.jobId });
    expect(detail?.job.error).toBe('newly stored first failure');
    expect(fixture.job?.error).toBe('newly stored first failure');
    expect(fixture.writes).not.toHaveBeenCalled();
  });
});
