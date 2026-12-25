import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from '../rmBestEffort';

const harness = vi.hoisted(() => ({
  errors: [] as Array<{ fields: Record<string, unknown>; msg?: string }>,
  warnings: [] as Array<{ fields: Record<string, unknown>; msg?: string }>,
  runtimes: [] as Array<import('@closure/pi-runtime-host/runtime/piDurable/factory').ClosurePiDurableRuntime>,
}));

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn((fields: Record<string, unknown>, msg?: string) => {
      harness.warnings.push({ fields, msg });
    }),
    error: vi.fn((fields: Record<string, unknown>, msg?: string) => {
      harness.errors.push({ fields, msg });
    }),
    fatal: vi.fn(),
  }),
}));

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  encrypt: (v: string) => v,
  decrypt: (v: string) => v,
}));

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: () => {
      throw new Error('unexpected HTTP in zombie host recovery test');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected HTTP in zombie host recovery test');
    },
    resolveModel: (ref: { keyId: string; modelId: string }) => ({
      ...ref,
      protocol: 'openai-compatible',
    }),
  })),
);

vi.mock('../../main/fs/sourceObserver', () => ({
  sourceLifecycleReadPort: {},
  resolveProjectWorkIdentity: () => ({
    ok: true,
    identity: { namespace: 'project' as const, workId: 'work-zombie-test', registryId: '00099' },
  }),
}));

vi.mock('@closure/pi-runtime-host/runtime/piDurable/factory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/pi-runtime-host/runtime/piDurable/factory')>();
  return {
    ...actual,
    openClosurePiDurableRuntime: async (
      options: Parameters<typeof actual.openClosurePiDurableRuntime>[0],
    ) => {
      const runtime = await actual.openClosurePiDurableRuntime(options);
      harness.runtimes.push(runtime);
      return runtime;
    },
  };
});

describe('pi-durable zombie host recovery, onReport logging, and fail-closed latch conservation', () => {
  const dirs: string[] = [];
  let allowPath!: typeof import('@closure/shell-core/core/pathGuard').allowPath;
  let revokePath!: typeof import('@closure/shell-core/core/pathGuard').revokePath;
  let registry!: typeof import('../../main/runtime/piDurable/dialogueHostRegistry');

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    harness.errors.length = 0;
    harness.warnings.length = 0;
    harness.runtimes.length = 0;
    const pathGuard = await import('@closure/shell-core/core/pathGuard');
    allowPath = pathGuard.allowPath;
    revokePath = pathGuard.revokePath;
    registry = await import('../../main/runtime/piDurable/dialogueHostRegistry');
  });

  afterEach(async () => {
    await registry.closeAllDialogueHosts().catch(() => undefined);
    for (const dir of dirs) {
      revokePath(dir);
      rmBestEffort(dir);
    }
    dirs.length = 0;
  });

  function makeProjectDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    allowPath(dir);
    return dir;
  }

  it('logs storage_failed via onReport, evicts zombie host, recovers readonly queries, and preserves fail-closed latch', async () => {
    const projectPath = makeProjectDir('zombie-host-recovery-');
    const host1 = await registry.ensureDialogueHost(projectPath);

    // Lazily initialize the underlying runtime & create a session mapping via real host port.
    const initialRead = await registry.nativeDialoguePorts.readNativeWorkbench!({
      projectPath,
      sessionId: 'sess-zombie-1',
    });
    expect(initialRead).toBeUndefined();
    expect(harness.runtimes).toHaveLength(1);
    const rt1 = harness.runtimes[0]!;

    // Inject a one-shot beforeCommit hook failure to trigger Session.fail() -> BetterSqliteAdapter.close().
    const hookCause = 'simulated-before-commit-unique-blob-boom';
    let fired = false;
    const disposeHook = rt1.adapter.appendBeforeCommitHook(() => {
      if (fired) return;
      fired = true;
      throw new Error(hookCause);
    });

    await expect(
      rt1.harness.commit(async (tx) => {
        await tx.createConversation({ ownership: { kind: 'ownerless' } });
      }, BACKGROUND_CONTEXT),
    ).rejects.toThrow();
    disposeHook();

    // 1. onReport logged storage_failed with the real root cause (no silent swallow).
    const storageReport = harness.errors.find(
      (entry) =>
        entry.fields.component === 'pi-durable' &&
        entry.fields.kind === 'storage_failed' &&
        typeof entry.fields.errorSummary === 'string' &&
        entry.fields.errorSummary.includes(hookCause),
    );
    expect(storageReport).toBeDefined();

    // Wait for harness.closed & automatic zombie eviction to settle.
    const end = await rt1.harness.closed;
    expect(end.kind).toBe('failed');
    await expect(rt1.adapter.get('SELECT 1')).rejects.toThrow('BetterSqliteAdapter is closed');

    // 2 & 3. Subsequent ensureDialogueHost + readonly queries recover cleanly on a fresh host.
    const host2 = await registry.ensureDialogueHost(projectPath);
    expect(host2).not.toBe(host1);

    const recoveredWorkbench = await registry.nativeDialoguePorts.readNativeWorkbench!({
      projectPath,
      sessionId: 'sess-zombie-1',
    });
    expect(recoveredWorkbench).toBeUndefined();

    const recoveredGoals = await registry.nativeDialoguePorts.resolveNativeEnhancedGoals!({
      projectPath,
      sessionId: '*',
    });
    expect(recoveredGoals).toEqual({ status: 'available', goals: [] });

    expect(harness.runtimes).toHaveLength(2);
    const rt2 = harness.runtimes[1]!;

    // Verify old physical DB handle was released and disk latch remains persisted.
    const dbPath = join(projectPath, '.closure', 'runtime', 'pi-durable.sqlite');
    const disk = new Database(dbPath, { readonly: true });
    try {
      const latchRow = disk
        .prepare('SELECT latched, reason FROM closure_pi_admission_latch WHERE singleton = 1')
        .get() as { latched: number; reason: string } | undefined;
      expect(latchRow?.latched).toBe(1);
      expect(latchRow?.reason).toContain('critical-save-failed(hook)');
      expect(latchRow?.reason).toContain(hookCause);
    } finally {
      disk.close();
    }

    // 4. Fail-closed conservation: reopened host still strictly rejects new model admission!
    expect(rt2.services.isLatched()).toBe(true);
    expect(rt2.services.latchReason()).toContain(hookCause);
    expect(() =>
      rt2.services.beginModelAttempt({
        conversationId: '1',
        task: 'task-after-reopen',
        phase: 'generation',
        attempt: 1,
        model: { provider: 'test-key', modelId: 'test-model' },
      }),
    ).toThrow(/admission-latch/);

    // Clean shutdown succeeds without being poisoned by the evicted zombie host.
    await expect(registry.closeAllDialogueHosts()).resolves.toBeUndefined();
  });

  it('coalesces 0-microtask concurrent retries racing harness.closed onto one fresh host without double close', async () => {
    const projectPath = makeProjectDir('zombie-host-race-');
    const host1 = await registry.ensureDialogueHost(projectPath);
    await registry.nativeDialoguePorts.readNativeWorkbench!({
      projectPath,
      sessionId: 'sess-race',
    });
    expect(harness.runtimes).toHaveLength(1);
    const rt1 = harness.runtimes[0]!;

    let fired = false;
    rt1.adapter.appendBeforeCommitHook(() => {
      if (fired) return;
      fired = true;
      throw new Error('race-hook-failure');
    });

    await expect(
      rt1.harness.commit(async (tx) => {
        await tx.createConversation({ ownership: { kind: 'ownerless' } });
      }, BACKGROUND_CONTEXT),
    ).rejects.toThrow();

    // Immediately fire two concurrent retries BEFORE awaiting rt1.harness.closed (0-microtask race).
    const retryA = registry.ensureDialogueHost(projectPath);
    const retryB = registry.ensureDialogueHost(projectPath);
    expect(retryA).toBe(retryB);

    const [host2A, host2B] = await Promise.all([retryA, retryB]);
    expect(host2A).toBe(host2B);
    expect(host2A).not.toBe(host1);

    // Readonly query immediately succeeds on the new host, and only 2 runtimes were ever opened.
    const goals = await registry.nativeDialoguePorts.resolveNativeEnhancedGoals!({
      projectPath,
      sessionId: '*',
    });
    expect(goals).toEqual({ status: 'available', goals: [] });
    expect(harness.runtimes).toHaveLength(2);

    await expect(registry.closeAllDialogueHosts()).resolves.toBeUndefined();
  });

  it('remains idempotent and non-reentrant when external close precedes teardown', async () => {
    const projectPath = makeProjectDir('zombie-host-external-close-');
    const host1 = await registry.ensureDialogueHost(projectPath);
    await registry.nativeDialoguePorts.readNativeWorkbench!({
      projectPath,
      sessionId: 'sess-ext',
    });
    expect(harness.runtimes).toHaveLength(1);

    await registry.closeDialogueHostsForProject(projectPath);
    await registry.closeDialogueHostsForProject(projectPath);

    const host2 = await registry.ensureDialogueHost(projectPath);
    expect(host2).not.toBe(host1);
    await expect(registry.closeAllDialogueHosts()).resolves.toBeUndefined();
  });

  it('releases documentParserRegistration on zombie eviction and recovers ensureDocumentParserOwnerForProject in 0-microtask window', async () => {
    const projectPath = makeProjectDir('zombie-doc-parser-');
    await registry.ensureDocumentParserOwnerForProject(projectPath);
    expect(harness.runtimes).toHaveLength(1);
    const rt1 = harness.runtimes[0]!;

    let fired = false;
    rt1.adapter.appendBeforeCommitHook(() => {
      if (fired) return;
      fired = true;
      throw new Error('doc-parser-storage-fault');
    });

    await expect(
      rt1.harness.commit(async (tx) => {
        await tx.createConversation({ ownership: { kind: 'ownerless' } });
      }, BACKGROUND_CONTEXT),
    ).rejects.toThrow();

    // Immediately re-acquire document parser owner in the 0-microtask window before harness.closed settles.
    await expect(
      registry.ensureDocumentParserOwnerForProject(projectPath),
    ).resolves.toBeUndefined();
    expect(harness.runtimes).toHaveLength(2);

    // Subsequent registration on the fresh host stays idempotent and clean shutdown succeeds.
    await expect(
      registry.ensureDocumentParserOwnerForProject(projectPath),
    ).resolves.toBeUndefined();
    await expect(registry.closeAllDialogueHosts()).resolves.toBeUndefined();
  });

  it('closeDialogueHostForIdentityMigration waits for active pendingZombieDrains and propagates strict close failures', async () => {
    const { withProjectIdentityMaintenance } = await import(
      '@closure/storage-engine/fs/projectWriteLock'
    );

    // Part A: waits for an in-flight zombie drain after hosts.delete(key) before migration proceeds.
    const projectPathA = makeProjectDir('zombie-migration-drain-');
    await registry.ensureDialogueHost(projectPathA);
    await registry.nativeDialoguePorts.readNativeWorkbench!({
      projectPath: projectPathA,
      sessionId: 'sess-mig-a',
    });
    const rtA = harness.runtimes[0]!;

    let releaseDrain!: () => void;
    const drainGate = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    let closeEntered!: () => void;
    const closeEnteredPromise = new Promise<void>((resolve) => {
      closeEntered = resolve;
    });
    const origCloseA = rtA.close;
    (rtA as { close: typeof origCloseA }).close = async (...args) => {
      closeEntered();
      await drainGate;
      return origCloseA(...args);
    };

    let firedA = false;
    rtA.adapter.appendBeforeCommitHook(() => {
      if (firedA) return;
      firedA = true;
      throw new Error('migration-drain-fault');
    });

    await expect(
      rtA.harness.commit(async (tx) => {
        await tx.createConversation({ ownership: { kind: 'ownerless' } });
      }, BACKGROUND_CONTEXT),
    ).rejects.toThrow();
    await rtA.harness.closed;
    await closeEnteredPromise;

    let migrationDone = false;
    const migrationPromise = withProjectIdentityMaintenance(projectPathA, async () => {
      await registry.closeDialogueHostForIdentityMigration(projectPathA);
      migrationDone = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(migrationDone).toBe(false);

    releaseDrain();
    await expect(migrationPromise).resolves.toBeUndefined();
    expect(migrationDone).toBe(true);

    // Part B: propagates a genuine physical close failure retained in pendingZombieDrains.
    const projectPathB = makeProjectDir('zombie-migration-fail-');
    await registry.ensureDialogueHost(projectPathB);
    await registry.nativeDialoguePorts.readNativeWorkbench!({
      projectPath: projectPathB,
      sessionId: 'sess-mig-b',
    });
    const rtB = harness.runtimes[1]!;
    const origCloseB = rtB.close;
    (rtB as { close: typeof origCloseB }).close = async (...args) => {
      await origCloseB(...args).catch(() => undefined);
      throw new Error('physical-close-failed-for-migration');
    };

    let firedB = false;
    rtB.adapter.appendBeforeCommitHook(() => {
      if (firedB) return;
      firedB = true;
      throw new Error('migration-fail-hook');
    });

    await expect(
      rtB.harness.commit(async (tx) => {
        await tx.createConversation({ ownership: { kind: 'ownerless' } });
      }, BACKGROUND_CONTEXT),
    ).rejects.toThrow();
    await rtB.harness.closed;
    await new Promise((resolve) => setTimeout(resolve, 25));

    await expect(
      withProjectIdentityMaintenance(projectPathB, async () => {
        await registry.closeDialogueHostForIdentityMigration(projectPathB);
      }),
    ).rejects.toThrow(/physical-close-failed-for-migration|native runtime strict close failed/);
  });
});
