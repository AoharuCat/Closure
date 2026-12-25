import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import { ENHANCED_GENERATION_RUNTIME_CHANNELS as channels } from '@closure/shared-contracts/contracts/channels';
const f = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>>(),
  association: undefined as undefined | { sender: object },
  path: '/work',
  ports: vi.fn(),
  loggerWarn: vi.fn(),
  native: {
    resolveNativeEnhancedGoals: vi.fn(),
    listNativeEnhancedGoals: vi.fn(),
    readNativeEnhancedGoal: vi.fn(),
    readNativeEnhancedContentRatings: vi.fn(),
    continueNativeEnhancedGoal: vi.fn(),
    cancelNativeEnhancedGoal: vi.fn(),
  },
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (
      name: string,
      handler: (event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>,
    ) => f.handlers.set(name, handler),
  },
}));
vi.mock('../main/logger', () => ({
  getLogger: () => ({ warn: f.loggerWarn, info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock('../main/ipc/projectIpc', () => ({
  getSenderWatchedProjectDir: () => (f.association ? f.path : undefined),
  getSenderWatchedProjectAssociation: () => f.association,
}));
vi.mock('../main/core/pathGuard', () => ({
  assertSafePath: vi.fn(),
  assertWithinProject: (a: string, b: string) => {
    if (a !== b) throw new Error('mismatch');
  },
}));
import { captureAuthorizedNativeProject } from '../main/core/nativeProjectAuthority';
import { assertNativeEnhancedAuthorAction } from '../main/runtime/piDurable/nativeEnhancedAuthorAction';
import { registerEnhancedGenerationRuntimeIpc } from '../main/ipc/enhancedGenerationRuntimeIpc';

const operation = { projectPath: '/work', sessionId: 'native', originalRequestId: 'original' };
const ref = { operation, goalKey: 'host-issued-chapter-key' };
const control = { ref, expectedRevision: 2, actionId: 'explicit-action' };
const view = () => ({
  ref,
  family: 'write',
  running: false,
  completed: false,
  stage: 'resource-paused',
  publication: 'pending',
  revision: 2,
  canContinue: true,
  reasonCode: 'budget-paused',
  processingReason: 'PRIVATE evaluator prompt',
  candidate: { id: 'PRIVATE', revision: 1, sha256: 'PRIVATE' },
});
let event: IpcMainInvokeEvent;
type Key = keyof typeof channels;
function input(key: Key) {
  return key === 'resolveGoals'
    ? { projectPath: '/work', sessionId: 'business-parent' }
    : key === 'listGoals'
      ? { operation }
      : key === 'continueGoal' || key === 'cancelGoal'
        ? control
        : { ref };
}
function invoke(key: Key, raw: unknown = input(key), e = event) {
  return f.handlers.get(channels[key])!(e, raw);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
beforeEach(() => {
  vi.resetAllMocks();
  f.handlers.clear();
  f.path = '/work';
  const frame = {},
    sender = { id: 3, mainFrame: frame, isDestroyed: () => false };
  event = { sender, senderFrame: frame } as IpcMainInvokeEvent;
  f.association = { sender };
  f.ports.mockReturnValue(f.native);
  f.native.resolveNativeEnhancedGoals.mockResolvedValue({ status: 'available', goals: [view()] });
  f.native.listNativeEnhancedGoals.mockResolvedValue([view()]);
  f.native.readNativeEnhancedGoal.mockResolvedValue(view());
  f.native.readNativeEnhancedContentRatings.mockResolvedValue([]);
  f.native.continueNativeEnhancedGoal.mockImplementation(async (value) => {
    assertNativeEnhancedAuthorAction('continue', value);
    return { ...view(), revision: 3 };
  });
  f.native.cancelNativeEnhancedGoal.mockImplementation(async (value) => {
    assertNativeEnhancedAuthorAction('cancel', value);
    return {
      ...view(),
      stage: 'cancelled',
      canContinue: false,
      revision: 3,
      reasonCode: 'cancelled',
    };
  });
  registerEnhancedGenerationRuntimeIpc({
    captureProject: captureAuthorizedNativeProject,
    ports: f.ports,
  });
});
describe('activity enhanced runtime resolution', () => {
  it('passes only the watched activity locator to the host and returns its private-field-free refs', async () => {
    const locator = { projectPath: '/work', activityId: 'activity-1' };
    await expect(invoke('resolveGoals', { ...locator, projectPath: '/other' })).rejects.toThrow(
      'project-mismatch',
    );
    await expect(invoke('resolveGoals', { ...locator, sessionId: 'invented' })).rejects.toThrow();
    expect(f.ports).not.toHaveBeenCalled();
    f.native.resolveNativeEnhancedGoals.mockResolvedValueOnce({
      status: 'available',
      goals: [{ ...view(), family: 'research' }],
    });
    const result = await invoke('resolveGoals', locator);
    expect(f.native.resolveNativeEnhancedGoals).toHaveBeenCalledExactlyOnceWith(locator);
    expect(result).toMatchObject({ status: 'available', goals: [{ ref, family: 'research' }] });
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(f.native.continueNativeEnhancedGoal).not.toHaveBeenCalled();
  });
  it('does not expose activity goals after the watched project association changes during resolution', async () => {
    const waiting = deferred<{ status: 'available'; goals: ReturnType<typeof view>[] }>();
    f.native.resolveNativeEnhancedGoals.mockReturnValueOnce(waiting.promise);
    const response = invoke('resolveGoals', { projectPath: '/work', activityId: 'activity-1' });
    await vi.waitFor(() => expect(f.native.resolveNativeEnhancedGoals).toHaveBeenCalled());
    f.association = { sender: event.sender };
    waiting.resolve({ status: 'available', goals: [view()] });
    await expect(response).rejects.toThrow('association-changed');
  });
});

describe('real enhanced runtime IPC authority and safe projections', () => {
  it('registers exactly six channels without loading a native host', () => {
    expect([...f.handlers.keys()].sort()).toEqual(Object.values(channels).sort());
    expect(f.ports).not.toHaveBeenCalled();
  });
  it.each(Object.keys(channels) as Key[])(
    '%s refuses subframes before loading native capabilities',
    async (key) => {
      await expect(
        invoke(key, input(key), { ...event, senderFrame: {} } as IpcMainInvokeEvent),
      ).rejects.toThrow('untrusted-frame');
      expect(f.ports).not.toHaveBeenCalled();
    },
  );
  it('requires the actual watched sender and matching project', async () => {
    await expect(
      invoke('resolveGoals', { projectPath: '/other', sessionId: 'business-parent' }),
    ).rejects.toThrow('project-mismatch');
    f.association = { sender: {} };
    await expect(invoke('readGoal')).rejects.toThrow('project-unassociated');
    expect(f.ports).not.toHaveBeenCalled();
  });
  it('rechecks the captured watch association even for A→B→A during capability loading', async () => {
    f.ports.mockImplementationOnce(async () => {
      f.association = { sender: event.sender };
      return f.native;
    });
    await expect(invoke('continueGoal')).rejects.toThrow('association-changed');
    expect(f.native.continueNativeEnhancedGoal).not.toHaveBeenCalled();
  });
  it('does not return data after the frame changes during a native await', async () => {
    const waiting = deferred<ReturnType<typeof view>>();
    f.native.readNativeEnhancedGoal.mockReturnValueOnce(waiting.promise);
    const response = invoke('readGoal');
    await vi.waitFor(() => expect(f.native.readNativeEnhancedGoal).toHaveBeenCalled());
    Object.assign(event.sender, { mainFrame: {} });
    waiting.resolve(view());
    await expect(response).rejects.toThrow('untrusted-frame');
  });
  it('uses the resolver for real business session mapping and strips private native fields', async () => {
    const result = await invoke('resolveGoals');
    expect(f.native.resolveNativeEnhancedGoals).toHaveBeenCalledExactlyOnceWith(
      input('resolveGoals'),
    );
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(result).toMatchObject({
      status: 'available',
      goals: [{ ref, family: 'write', running: false }],
    });
    await invoke('listGoals');
    await invoke('readGoal');
    expect(f.native.listNativeEnhancedGoals).toHaveBeenCalledExactlyOnceWith({ operation });
    expect(f.native.readNativeEnhancedGoal).toHaveBeenCalledExactlyOnceWith({ ref });
  });
  it('mints a non-serializable grant only for the exact explicit control and keeps the original TOTAL addition', async () => {
    const additionalBudget = { decisions: 3, moneyMicros: { USD: 15, CNY: 20 } };
    const response = await invoke('continueGoal', { ...control, additionalBudget });
    const native = f.native.continueNativeEnhancedGoal.mock.calls[0]![0];
    expect(native).toMatchObject({ ...control, additionalBudget });
    assertNativeEnhancedAuthorAction('continue', native);
    expect(() =>
      assertNativeEnhancedAuthorAction('continue', JSON.parse(JSON.stringify(native))),
    ).toThrow('untrusted');
    expect(JSON.stringify(response)).not.toContain('authorAction');
    const cancelled = await invoke('cancelGoal');
    expect(cancelled).toMatchObject({ goal: { stage: 'cancelled', canContinue: false } });
    expect(f.native.cancelNativeEnhancedGoal.mock.calls[0]![0]).not.toHaveProperty(
      'additionalBudget',
    );
  });
  it('rejects injected grants, budgets on Cancel, and zero additions before dispatch', async () => {
    for (const raw of [
      { ...control, authorAction: { kind: 'native-enhanced-author-action' } },
      { ...control, additionalBudget: { decisions: 0 } },
    ])
      await expect(invoke('continueGoal', raw)).rejects.toThrow();
    await expect(
      invoke('cancelGoal', { ...control, additionalBudget: { tokens: 1 } }),
    ).rejects.toThrow();
    expect(f.native.continueNativeEnhancedGoal).not.toHaveBeenCalled();
    expect(f.native.cancelNativeEnhancedGoal).not.toHaveBeenCalled();
  });
  it('refuses a foreign exact goal response and sanitizes native errors without retries', async () => {
    f.native.readNativeEnhancedGoal.mockResolvedValueOnce({
      ...view(),
      ref: { ...ref, goalKey: 'other' },
    });
    await expect(invoke('readGoal')).rejects.toThrow('enhanced-generation:operation-failed');
    f.loggerWarn.mockClear();
    f.native.continueNativeEnhancedGoal.mockRejectedValueOnce(
      new Error('PRIVATE provider body prompt secret'),
    );
    await expect(invoke('continueGoal')).rejects.toThrow(/^enhanced-generation:operation-failed$/);
    expect(f.native.continueNativeEnhancedGoal).toHaveBeenCalledTimes(1);
    expect(f.loggerWarn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.loggerWarn.mock.calls)).not.toContain('PRIVATE');
    expect(f.loggerWarn.mock.calls[0]![0]).toMatchObject({
      channel: channels.continueGoal,
      mappedCode: 'enhanced-generation:operation-failed',
      errorName: 'Error',
    });

    f.loggerWarn.mockClear();
    f.native.resolveNativeEnhancedGoals.mockRejectedValueOnce(
      new Error('work-identity-work-unregistered'),
    );
    await expect(invoke('resolveGoals')).rejects.toThrow(/^enhanced-generation:operation-failed$/);
    expect(f.loggerWarn).toHaveBeenCalledTimes(1);
    expect(f.loggerWarn.mock.calls[0]![0]).toMatchObject({
      channel: channels.resolveGoals,
      mappedCode: 'enhanced-generation:operation-failed',
      causeToken: 'work-identity-work-unregistered',
    });
  });
  it('reports missing native ports, goals and business mapping explicitly', async () => {
    f.ports.mockReturnValueOnce({});
    expect(await invoke('continueGoal')).toEqual({
      status: 'unavailable',
      reason: 'host-unavailable',
    });
    f.native.readNativeEnhancedGoal.mockResolvedValueOnce(undefined);
    expect(await invoke('readGoal')).toEqual({ status: 'unavailable', reason: 'goal-unavailable' });
    f.native.resolveNativeEnhancedGoals.mockResolvedValueOnce({
      status: 'unavailable',
      reason: 'not-armed',
    });
    expect(await invoke('resolveGoals')).toEqual({ status: 'unavailable', reason: 'not-armed' });
  });
  it('live source projections retain real scope/coverage and candidates have only processing summaries', async () => {
    const hash = 'a'.repeat(64);
    const source = {
      work: { namespace: 'project', workId: 'work', registryId: '00001' },
      domain: 'chapter-file',
      sourceId: 'chapter',
      clock: 'chapter-file-sha',
      revision: hash,
      contentHash: hash,
    };
    const coverage = {
      scopeId: 'whole',
      unit: 'characters',
      totalUnits: 3,
      ranges: [{ start: 0, end: 3 }],
      modalities: ['text'],
      method: 'whole-source',
      complete: true,
      gaps: [],
    };
    f.native.readNativeEnhancedContentRatings.mockResolvedValueOnce([
      {
        observationId: 'observation',
        targetKind: 'source',
        source,
        coverage,
        rubricVersion: 'v1',
        observedAt: '2026-11-13T00:00:00Z',
        status: 'stale',
        levels: { sex: 'S0', violence: 'V0' },
        complete: true,
        cache: 'hit',
      },
      {
        observationId: 'PRIVATE id',
        targetKind: 'candidate',
        status: 'unknown',
        complete: false,
        cache: 'miss',
        levels: { sex: 'S4', violence: 'V3' },
        source: 'PRIVATE',
      },
    ]);
    const result = await invoke('readContentRatings');
    expect(result).toMatchObject({
      status: 'available',
      sources: [{ source, coverage, status: 'stale' }],
      candidateSummaries: [{ status: 'unknown', complete: false, cache: 'miss' }],
    });
    expect(JSON.stringify(result)).not.toContain('levels');
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    f.native.readNativeEnhancedContentRatings.mockResolvedValueOnce([
      {
        observationId: 'old',
        targetKind: 'source',
        status: 'unknown',
        complete: false,
        cache: 'miss',
      },
    ]);
    expect(await invoke('readContentRatings')).toEqual({
      status: 'unavailable',
      reason: 'projection-unavailable',
    });
  });
});
