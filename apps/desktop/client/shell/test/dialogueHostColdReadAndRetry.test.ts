import { existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const hoisted = vi.hoisted(() => ({
  workIdentityResult: { ok: false, errorKind: 'work-unregistered' } as
    | { ok: true; identity: { namespace: 'project'; workId: string; registryId: string } }
    | { ok: false; errorKind: 'work-unregistered' | 'identity-mismatch' | 'read-failed' },
  openClosureDialogueHostSpy: vi.fn(),
  closeHostSpy: vi.fn(async () => {}),
}));

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('@closure/shell-core/core/pathGuard', () => ({
  assertSafePath: vi.fn(),
  assertWithinProject: vi.fn(),
  normalizeProjectKey: (value: string) => path.resolve(value).toLowerCase(),
}));

vi.mock('@closure/storage-engine/fs/projectWriteLock', () => ({
  assertProjectRestoreAdmissionOpen: vi.fn(),
  projectWriteKey: (value: string) => path.resolve(value).toLowerCase(),
  registerShadowWorkspaceLockResolver: vi.fn(),
}));

vi.mock('../main/fs/sourceObserver', () => ({
  sourceLifecycleReadPort: {},
  resolveProjectWorkIdentity: () => hoisted.workIdentityResult,
}));

vi.mock('@closure/pi-runtime-host/runtime/piDurable/modelHardLimitsConfig', () => ({
  applyModelHardLimitsConfig: vi.fn(() => ({ present: true })),
}));

vi.mock('@closure/pi-runtime-host/runtime/piDurable/modelsGateway', () => ({
  createGatewayModels: () => ({ models: {}, setModelHardLimits: vi.fn() }),
}));

vi.mock('@closure/pi-runtime-host/runtime/piDurable/runPlanStore', () => ({
  createFileRunBudgetPlanStore: () => ({ resolve: vi.fn(), resolveDefaultPlanId: vi.fn() }),
}));

vi.mock('../main/runtime/piDurable/dialogueHost', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/runtime/piDurable/dialogueHost')>();
  return {
    ...actual,
    openClosureDialogueHost: (...args: Parameters<typeof actual.openClosureDialogueHost>) =>
      hoisted.openClosureDialogueHostSpy(...args),
  };
});

const TEST_ROOT = path.join(os.tmpdir(), 'closure-dialogue-host-cold-read-retry');

describe('dialogueHostRegistry cold readonly goals & pre-storage retry', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    rmBestEffort(TEST_ROOT);
    mkdirSync(TEST_ROOT, { recursive: true });
    hoisted.workIdentityResult = { ok: false, errorKind: 'work-unregistered' };
    hoisted.openClosureDialogueHostSpy.mockImplementation(
      async (options: { resolveWorkIdentity?: () => unknown }) => {
        // Mirror real createHostKernel synchronous identity gate before any storage opens.
        options.resolveWorkIdentity?.();
        return {
          mcp: { loadConfig: vi.fn(async () => ({ servers: [] })) },
          ports: {
            registerNativeEnhancedGoalRestorer: vi.fn(),
            resolveNativeEnhancedGoals: vi.fn(async () => ({
              status: 'available' as const,
              goals: [],
            })),
          },
          close: hoisted.closeHostSpy,
        };
      },
    );
  });

  afterEach(() => {
    rmBestEffort(TEST_ROOT);
  });

  it('0 章无 pi-durable.sqlite 项目走冷只读快径：sessionId="*" 返 goals:[]，具体 session/activity 返 mapping-unavailable，绝不建库或开宿主', async () => {
    const projectDir = path.join(TEST_ROOT, 'fresh-zero-chapter-book');
    mkdirSync(projectDir, { recursive: true });
    const dbPath = path.join(projectDir, '.closure', 'runtime', 'pi-durable.sqlite');

    const { nativeDialoguePorts } = await import('../main/runtime/piDurable/dialogueHostRegistry');

    const wildcard = await nativeDialoguePorts.resolveNativeEnhancedGoals!({
      projectPath: projectDir,
      sessionId: '*',
    });
    expect(wildcard).toEqual({ status: 'available', goals: [] });

    const concreteSession = await nativeDialoguePorts.resolveNativeEnhancedGoals!({
      projectPath: projectDir,
      sessionId: 'session-1',
    });
    expect(concreteSession).toEqual({ status: 'unavailable', reason: 'mapping-unavailable' });

    const concreteActivity = await nativeDialoguePorts.resolveNativeEnhancedGoals!({
      projectPath: projectDir,
      activityId: 'activity-1',
    });
    expect(concreteActivity).toEqual({ status: 'unavailable', reason: 'mapping-unavailable' });

    expect(hoisted.openClosureDialogueHostSpy).not.toHaveBeenCalled();
    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(path.join(projectDir, '.closure', 'runtime'))).toBe(false);
  });

  it('openClosureDialogueHost 前置 work-identity-* 失败不永久锁死 hosts Map，身份就绪后重试成功且可正常关闭', async () => {
    const projectDir = path.join(TEST_ROOT, 'retry-after-identity-miss');
    mkdirSync(projectDir, { recursive: true });

    const { ensureDialogueHost, closeDialogueHostsForProject, closeAllDialogueHosts } =
      await import('../main/runtime/piDurable/dialogueHostRegistry');

    // 首次：身份尚未登记 -> openClosureDialogueHost 在开库前抛 work-identity-work-unregistered
    await expect(ensureDialogueHost(projectDir)).rejects.toThrow('work-identity-work-unregistered');
    expect(hoisted.openClosureDialogueHostSpy).toHaveBeenCalledTimes(1);

    // 身份登记完成后点击重试：必须重新调用 factory 并成功打开（绝不命中旧 rejected Promise）
    hoisted.workIdentityResult = {
      ok: true,
      identity: { namespace: 'project', workId: 'work-1', registryId: '00001' },
    };
    const host = await ensureDialogueHost(projectDir);
    expect(host).toBeDefined();
    expect(hoisted.openClosureDialogueHostSpy).toHaveBeenCalledTimes(2);

    await closeDialogueHostsForProject(projectDir);
    await expect(closeAllDialogueHosts()).resolves.toBeUndefined();
    expect(hoisted.closeHostSpy).toHaveBeenCalledTimes(1);
  });
});
