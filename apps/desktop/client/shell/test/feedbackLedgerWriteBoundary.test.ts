import { beforeEach, describe, expect, it, vi } from 'vitest';

// Handler unit boundary: repository/lock doubles do not grant native author permission.
// Real Main admission and writer FIFO/SQLite persistence remain separate acceptance paths.
const seams = vi.hoisted(() => ({
  getProject: vi.fn(),
  upsert: vi.fn(),
  trace: [] as string[],
  held: false,
}));
vi.mock('@closure/storage-engine/db/projectRepository', () => ({ getProject: seams.getProject }));
vi.mock('@closure/storage-engine/db/feedbackLedgerRepository', () => ({
  upsertFeedbackLedger: seams.upsert,
  readEpisodeFeedback: vi.fn(),
  readFeedbackLedger: vi.fn(),
}));
vi.mock('@closure/storage-engine/fs/projectWriteLock', () => ({
  withProjectLock: async (_projectDir: string, action: () => Promise<unknown>) => {
    seams.trace.push('lock');
    seams.held = true;
    try {
      return await action();
    } finally {
      seams.held = false;
      seams.trace.push('unlock');
    }
  },
}));
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn: vi.fn() }) }));
import { feedbackLedgerWriteHandler } from '../main/ipc/toolHandlers/feedbackLedgerHandlers';
import { withWorkbenchWriteGuard } from '@closure/shell-core/core/workbenchWriteGuard';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';

function context(controller = new AbortController()): ToolHandlerContext {
  return {
    projectDir: '/unit-no-io-project',
    sessionId: 'unit-carrier',
    abort: controller.signal,
    params: {
      episodeId: 'unit-episode',
      artifactKey: 'review.latest',
      payload: { verdict: 'pass' },
    },
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  seams.trace.length = 0;
  seams.held = false;
  seams.getProject.mockReturnValue({ projectId: 'unit-project-id' });
  seams.upsert.mockImplementation(() => {
    expect(seams.held).toBe(true);
    seams.trace.push('upsert');
  });
});

describe('feedback ledger final writer boundary', () => {
  it('awaits the current Workbench guard inside the writer lock and attaches evidence after upsert', async () => {
    const input = context();
    const result = await withWorkbenchWriteGuard(
      input.projectDir,
      async () => {
        expect(seams.held).toBe(true);
        seams.trace.push('qualify');
      },
      () => feedbackLedgerWriteHandler(input),
    );
    expect(seams.trace).toEqual(['lock', 'qualify', 'upsert', 'unlock']);
    expect(seams.upsert).toHaveBeenCalledWith('unit-project-id', 'unit-episode', 'review.latest', {
      verdict: 'pass',
    });
    expect(result.metadata).toMatchObject({ ok: true });
    expect(result.effectEvidence).toMatchObject({
      applied: true,
      verifiedBy: 'feedback_ledger_write',
    });
  });

  it('does not write when final qualification refuses after awaited work', async () => {
    const input = context();
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let entered!: () => void;
    const atGuard = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = withWorkbenchWriteGuard(
      input.projectDir,
      async () => {
        entered();
        await gate;
        throw new Error('unit-current-payload-changed');
      },
      () => feedbackLedgerWriteHandler(input),
    );
    await atGuard;
    expect(seams.upsert).not.toHaveBeenCalled();
    resume();
    const result = await pending;
    expect(result.metadata).toMatchObject({
      ok: false,
      reason: 'write_failed',
      error: 'unit-current-payload-changed',
    });
    expect(result.effectEvidence).toBeUndefined();
    expect(seams.upsert).not.toHaveBeenCalled();
  });

  it('preserves the original abort after the awaited guard and performs no upsert', async () => {
    const controller = new AbortController();
    const input = context(controller);
    const reason = new Error('unit-origin-cancelled');
    const pending = withWorkbenchWriteGuard(
      input.projectDir,
      async () => {
        await Promise.resolve();
        controller.abort(reason);
      },
      () => feedbackLedgerWriteHandler(input),
    );
    await expect(pending).rejects.toBe(reason);
    expect(seams.upsert).not.toHaveBeenCalled();
  });

  it('never emits application evidence when the actual repository call throws', async () => {
    const input = context();
    seams.upsert.mockImplementation(() => {
      throw new Error('unit-repository-unavailable');
    });
    const result = await withWorkbenchWriteGuard(
      input.projectDir,
      async () => {},
      () => feedbackLedgerWriteHandler(input),
    );
    expect(seams.upsert).toHaveBeenCalledTimes(1);
    expect(result.metadata).toMatchObject({ ok: false, reason: 'write_failed' });
    expect(result.effectEvidence).toBeUndefined();
  });

  it('returns invalid input and unregistered project failures without writing or evidence', async () => {
    const input = context();
    const invalid = await feedbackLedgerWriteHandler({ ...input, params: {} });
    expect(invalid.metadata).toMatchObject({ ok: false, reason: 'invalid_params' });
    expect(invalid.effectEvidence).toBeUndefined();
    seams.getProject.mockReturnValue(undefined);
    const unregistered = await feedbackLedgerWriteHandler(input);
    expect(unregistered.metadata).toMatchObject({ ok: false, reason: 'project_not_registered' });
    expect(unregistered.effectEvidence).toBeUndefined();
    expect(seams.upsert).not.toHaveBeenCalled();
    expect(seams.trace).toEqual([]);
  });
});
