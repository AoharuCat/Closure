import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const {
  ipcHandleSpy,
  ipcRemoveHandlerSpy,
  ipcOnSpy,
  ipcRemoveListenerSpy,
  appMock,
  shellOpenExternalSpy,
} = vi.hoisted(() => ({
  ipcHandleSpy: vi.fn(),
  ipcRemoveHandlerSpy: vi.fn(),
  ipcOnSpy: vi.fn(),
  ipcRemoveListenerSpy: vi.fn(),
  appMock: {
    getVersion: () => '0.5.0-test',
    isPackaged: false,
    getPath: () => '/tmp/closure-test',
  },
  shellOpenExternalSpy: vi.fn(),
}));

vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn(), isDbOpen: vi.fn(() => false) }));
vi.mock('electron', () => ({
  app: appMock,
  ipcMain: {
    handle: ipcHandleSpy,
    removeHandler: ipcRemoveHandlerSpy,
    on: ipcOnSpy,
    removeListener: ipcRemoveListenerSpy,
  },
  shell: { openExternal: shellOpenExternalSpy },
}));
vi.mock('electron-updater', () => ({
  default: { autoUpdater: { on: vi.fn(), downloadUpdate: vi.fn(), quitAndInstall: vi.fn() } },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }),
}));

import {
  GUARDED_IPC_SANDBOX_READONLY_ERROR,
  createMainProcessInternalEvent,
  defineGuardedIpcDomain,
  isMainProcessInternalEvent,
  registerGuardedIpc,
  registerGuardedIpcOn,
  requireCurrentMainFrame,
  setGuardedIpcSandboxEnforcer,
} from '../main/security/guardedIpc';
import { requireCurrentMainFrame as requireNativeMainFrame } from '../main/ipc/nativeMainFrame';
import {
  assertNotShowcaseSandboxWrite,
  registerShowcaseSenderProjectResolver,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { SecurityMiddlewareError } from '@closure/shell-core/security/securityAndScopeMiddleware';
import { _resetUpdateIpcRegistrationForTest, registerUpdateIpc } from '../main/ipc/updateIpc';
import { registerWritingRulesAndBatchIpc } from '../main/ipc/toolHandlers/writingRulesAndBatchHandlers';
import { getAppVersion } from '../main/appVersion';
import { registerTaskIpc } from '../main/ipc/taskIpc';

function makeMainFrameEvent(senderId = 1) {
  const mainFrame = { frameTreeNodeId: 1, isDestroyed: () => false };
  return {
    sender: {
      id: senderId,
      mainFrame,
      isDestroyed: () => false,
    },
    senderFrame: mainFrame,
  } as unknown as Electron.IpcMainInvokeEvent;
}

function makeSubframeEvent(senderId = 1) {
  const mainFrame = { frameTreeNodeId: 1, isDestroyed: () => false };
  const childIframe = { frameTreeNodeId: 2, isDestroyed: () => false };
  return {
    sender: {
      id: senderId,
      mainFrame,
      isDestroyed: () => false,
    },
    senderFrame: childIframe,
  } as unknown as Electron.IpcMainInvokeEvent;
}

describe('requireCurrentMainFrame & internal call tokens (M-P1-02)', () => {
  it('accepts live main-frame events and rejects subframes, destroyed senders/frames, and stub objects', () => {
    expect(() => requireCurrentMainFrame(makeMainFrameEvent())).not.toThrow();

    // Same-window child iframe (same sender.id, different senderFrame) MUST be rejected
    expect(() => requireCurrentMainFrame(makeSubframeEvent())).toThrow(
      'native IPC: untrusted-frame',
    );

    // Destroyed sender
    const destroyedSender = makeMainFrameEvent();
    (destroyedSender.sender as { isDestroyed: () => boolean }).isDestroyed = () => true;
    expect(() => requireCurrentMainFrame(destroyedSender)).toThrow('native IPC: untrusted-frame');

    // Destroyed senderFrame
    const destroyedFrame = makeMainFrameEvent();
    (destroyedFrame.senderFrame as unknown as { isDestroyed: () => boolean }).isDestroyed = () =>
      true;
    expect(() => requireCurrentMainFrame(destroyedFrame)).toThrow('native IPC: untrusted-frame');
    expect(() => requireNativeMainFrame(destroyedFrame)).toThrow('native IPC: untrusted-frame');
    expect(() => requireNativeMainFrame(makeMainFrameEvent())).not.toThrow();

    // Missing / forged events
    expect(() => requireCurrentMainFrame(undefined)).toThrow('native IPC: untrusted-frame');
    expect(() => requireCurrentMainFrame({} as never)).toThrow('native IPC: untrusted-frame');
    expect(() => requireCurrentMainFrame({ sender: { id: 1 } } as never)).toThrow(
      'native IPC: untrusted-frame',
    );
  });

  it('accepts Symbol-branded MainProcessInternalEvent only when allowInternalMainCall is enabled and rejects forged objects', () => {
    const internalToken = createMainProcessInternalEvent('test-orchestrator');
    expect(isMainProcessInternalEvent(internalToken)).toBe(true);
    expect(() => requireCurrentMainFrame(internalToken)).toThrow('native IPC: untrusted-frame');
    expect(() =>
      requireCurrentMainFrame(internalToken, { allowInternalMainCall: true }),
    ).not.toThrow();

    // Plain object trying to spoof internalSource without the private Symbol MUST fail
    const forged = { internalSource: 'test-orchestrator' };
    expect(isMainProcessInternalEvent(forged)).toBe(false);
    expect(() => requireCurrentMainFrame(forged as never, { allowInternalMainCall: true })).toThrow(
      'native IPC: untrusted-frame',
    );
  });
});

describe('registerGuardedIpc & registerGuardedIpcOn', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setGuardedIpcSandboxEnforcer(null);
  });

  afterEach(() => {
    setGuardedIpcSandboxEnforcer(null);
  });

  it('refuses to register channels missing from channelRegistry.ts by default', () => {
    expect(() =>
      registerGuardedIpc('rogue:unregistered-channel', {
        frame: 'main',
        handler: () => 'nope',
      }),
    ).toThrow(/Unregistered IPC channel/);
  });

  it('enforces main-frame origin, Zod schema validation, and channelRegistry 00000 sandbox policy', async () => {
    const handler = vi.fn(
      async (_e, payload: { projectPath: string; name: string }) => payload.name,
    );
    const schema = z.object({ projectPath: z.string().min(1), name: z.string().min(1) });

    const dispose = registerGuardedIpc('writing-rules:save', {
      frame: 'main',
      schema,
      handler,
    });

    const registeredFn = ipcHandleSpy.mock.calls.find(
      ([ch]) => ch === 'writing-rules:save',
    )?.[1] as (e: unknown, ...args: unknown[]) => Promise<unknown>;
    expect(registeredFn).toBeTypeOf('function');

    // 1. Subframe call rejected before schema or handler
    await expect(
      registeredFn(makeSubframeEvent(), { projectPath: '/work/book-1', name: 'ok' }),
    ).rejects.toThrow('native IPC: untrusted-frame');
    expect(handler).not.toHaveBeenCalled();

    // 2. Invalid payload rejected by Zod schema
    await expect(
      registeredFn(makeMainFrameEvent(), { projectPath: '', name: 123 }),
    ).rejects.toThrow(/validation-failed/);
    expect(handler).not.toHaveBeenCalled();

    // 3. 00000 showcase sandbox target blocked automatically by channelRegistry sandboxPolicy ('deny-showcase-write')
    await expect(
      registeredFn(makeMainFrameEvent(), {
        projectPath: '/tmp/userData/showcase-sandbox/magical-girl-rice-shower',
        name: 'mutated',
      }),
    ).rejects.toThrow(GUARDED_IPC_SANDBOX_READONLY_ERROR);
    expect(handler).not.toHaveBeenCalled();

    // 4. Pluggable sandbox enforcer is also invoked for dynamic ephemeral paths
    const customEnforcer = vi.fn(() => {
      throw new Error(GUARDED_IPC_SANDBOX_READONLY_ERROR);
    });
    setGuardedIpcSandboxEnforcer(customEnforcer);
    await expect(
      registeredFn(makeMainFrameEvent(), {
        projectPath: '/work/ephemeral-showcase',
        name: 'mutated',
      }),
    ).rejects.toThrow(GUARDED_IPC_SANDBOX_READONLY_ERROR);
    expect(customEnforcer).toHaveBeenCalledOnce();
    expect(handler).not.toHaveBeenCalled();

    // 5. Valid main-frame call on normal project succeeds
    setGuardedIpcSandboxEnforcer(null);
    await expect(
      registeredFn(makeMainFrameEvent(), { projectPath: '/work/book-1', name: 'saved' }),
    ).resolves.toBe('saved');
    expect(handler).toHaveBeenCalledOnce();

    dispose();
    expect(ipcRemoveHandlerSpy).toHaveBeenCalledWith('writing-rules:save');
  });

  it('supports frame: main-or-internal for trusted main-process internal callers', async () => {
    const handler = vi.fn(async () => 'ok');
    registerGuardedIpc('writing-rules:load', {
      frame: 'main-or-internal',
      handler,
    });
    const fn = ipcHandleSpy.mock.calls.find(([ch]) => ch === 'writing-rules:load')?.[1] as (
      e: unknown,
    ) => Promise<unknown>;

    await expect(fn(makeSubframeEvent())).rejects.toThrow('native IPC: untrusted-frame');
    await expect(fn(createMainProcessInternalEvent('startup-bootstrap'))).resolves.toBe('ok');
    expect(handler).toHaveBeenCalledOnce();
  });

  it('registerGuardedIpcOn enforces main-frame origin on one-way channels', () => {
    const handler = vi.fn();
    const dispose = registerGuardedIpcOn('window:minimize', {
      frame: 'main',
      handler,
    });
    const listener = ipcOnSpy.mock.calls.find(([ch]) => ch === 'window:minimize')?.[1] as (
      e: unknown,
    ) => void;
    expect(() => listener(makeSubframeEvent())).toThrow('native IPC: untrusted-frame');
    expect(handler).not.toHaveBeenCalled();

    listener(makeMainFrameEvent());
    expect(handler).toHaveBeenCalledOnce();

    dispose();
    expect(ipcRemoveListenerSpy).toHaveBeenCalledWith('window:minimize', listener);

    // Optional onGuardRejected allows one-way ipcMain.on handlers to audit-log and return safely without uncaughtException
    const rejected = vi.fn();
    const safeHandler = vi.fn();
    const disposeSafe = registerGuardedIpcOn('shell:open-external', {
      frame: 'main',
      onGuardRejected: rejected,
      handler: safeHandler,
    });
    const safeListener = ipcOnSpy.mock.calls.find(([ch]) => ch === 'shell:open-external')?.[1] as (
      e: unknown,
      url: string,
    ) => void;
    expect(() => safeListener(makeSubframeEvent(), 'https://example.com')).not.toThrow();
    expect(rejected).toHaveBeenCalledOnce();
    expect(safeHandler).not.toHaveBeenCalled();
    safeListener(makeMainFrameEvent(), 'https://example.com');
    expect(safeHandler).toHaveBeenCalledOnce();
    disposeSafe();
  });

  it('blocks bare string "00000" (and whitespace-padded) as first arg while allowing normal project IDs (CR-waves-acd-2)', async () => {
    const handler = vi.fn(async (_e, id: string) => `ok:${id}`);
    registerGuardedIpc('git:create-node', {
      frame: 'main',
      handler,
    });
    const fn = ipcHandleSpy.mock.calls.find(([ch]) => ch === 'git:create-node')?.[1] as (
      e: unknown,
      ...args: unknown[]
    ) => Promise<unknown>;

    await expect(fn(makeMainFrameEvent(), '00000', 'commit msg')).rejects.toThrow(
      GUARDED_IPC_SANDBOX_READONLY_ERROR,
    );
    await expect(fn(makeMainFrameEvent(), ' 00000 ', 'commit msg')).rejects.toThrow(
      GUARDED_IPC_SANDBOX_READONLY_ERROR,
    );
    expect(handler).not.toHaveBeenCalled();

    await expect(fn(makeMainFrameEvent(), '00001', 'commit msg')).resolves.toBe('ok:00001');
    expect(handler).toHaveBeenCalledOnce();
  });

  it('forwards event to registeredSandboxEnforcer even when payload has no explicit project target', async () => {
    const seenTargets: unknown[] = [];
    setGuardedIpcSandboxEnforcer((target) => {
      seenTargets.push(target);
      if ((target.event as { sender?: { id?: number } } | undefined)?.sender?.id === 42) {
        throw new Error(GUARDED_IPC_SANDBOX_READONLY_ERROR);
      }
    });
    const handler = vi.fn(async () => 'ran');
    registerGuardedIpc('model:generate-text', {
      frame: 'main',
      handler,
    });
    const fn = ipcHandleSpy.mock.calls.find(([ch]) => ch === 'model:generate-text')?.[1] as (
      e: unknown,
      ...args: unknown[]
    ) => Promise<unknown>;

    await expect(fn(makeMainFrameEvent(42), { runId: 'r-1' })).rejects.toThrow(
      GUARDED_IPC_SANDBOX_READONLY_ERROR,
    );
    expect(handler).not.toHaveBeenCalled();
    expect(seenTargets).toHaveLength(1);

    await expect(fn(makeMainFrameEvent(7), { runId: 'r-2' })).resolves.toBe('ran');
    expect(handler).toHaveBeenCalledOnce();
  });

  it('does not treat non-path first-arg strings (sessionId/UUID/short id) as non-showcase paths that bypass sender-bound 00000 fallback', async () => {
    registerShowcaseSenderProjectResolver((senderId) =>
      senderId === 99
        ? '/tmp/userData/showcase-sandbox/magical-girl-rice-shower'
        : '/work/normal-book',
    );
    setGuardedIpcSandboxEnforcer((target) => assertNotShowcaseSandboxWrite(target));
    try {
      const handler = vi.fn(async (_e, id: string) => `ok:${id}`);
      registerGuardedIpc('git:create-node', {
        frame: 'main',
        handler,
      });
      const fn = ipcHandleSpy.mock.calls.find(([ch]) => ch === 'git:create-node')?.[1] as (
        e: unknown,
        ...args: unknown[]
      ) => Promise<unknown>;

      // Non-path string args from a sender bound to 00000 showcase MUST still be blocked!
      for (const nonPathArg of ['sess-12345', '550e8400-e29b-41d4-a716-446655440000', 'draft-1']) {
        await expect(fn(makeMainFrameEvent(99), nonPathArg)).rejects.toThrow(
          GUARDED_IPC_SANDBOX_READONLY_ERROR,
        );
      }
      expect(handler).not.toHaveBeenCalled();

      // Same non-path string args from a normal-book sender succeed
      await expect(fn(makeMainFrameEvent(7), 'sess-12345')).resolves.toBe('ok:sess-12345');
      // Round 13 (Macro P1-2): a sender bound to 00000 MUST NOT bypass the sandbox by passing another project's path
      await expect(fn(makeMainFrameEvent(99), '/work/other-real-book')).rejects.toThrow(
        GUARDED_IPC_SANDBOX_READONLY_ERROR,
      );
      // Normal-book sender targeting another explicit filesystem path still succeeds
      await expect(fn(makeMainFrameEvent(7), '/work/other-real-book')).resolves.toBe(
        'ok:/work/other-real-book',
      );
    } finally {
      registerShowcaseSenderProjectResolver(null);
    }
  });

  it('syncPrecheck throws synchronously on untrusted frame or 00000 sandbox before handler invocation', () => {
    const handler = vi.fn(async () => 'ok');
    registerGuardedIpc('materials:import', {
      frame: 'main',
      syncPrecheck: true,
      handler,
    });
    const fn = ipcHandleSpy.mock.calls.find(([ch]) => ch === 'materials:import')?.[1] as (
      e: unknown,
      ...args: unknown[]
    ) => unknown;

    expect(() => fn(makeSubframeEvent(), { scope: 'global', absolutePaths: [] })).toThrow(
      'native IPC: untrusted-frame',
    );
    expect(() =>
      fn(makeMainFrameEvent(), { scope: 'project', projectId: '00000', absolutePaths: [] }),
    ).toThrow(GUARDED_IPC_SANDBOX_READONLY_ERROR);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('updateIpc & writingRulesAndBatchHandlers main-frame + sandbox hardening', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetUpdateIpcRegistrationForTest();
    setGuardedIpcSandboxEnforcer(null);
  });

  it('updateIpc rejects subframe calls across all 4 channels and allows main-frame calls', async () => {
    registerUpdateIpc(() => null);
    const channels = ['app:get-version', 'update:check', 'update:download', 'update:install'];

    for (const ch of channels) {
      const fn = ipcHandleSpy.mock.calls.find(([name]) => name === ch)?.[1] as (
        e: unknown,
      ) => Promise<unknown>;
      expect(fn, `missing handler for ${ch}`).toBeTypeOf('function');
      await expect(fn(makeSubframeEvent())).rejects.toThrow('native IPC: untrusted-frame');
    }

    const versionFn = ipcHandleSpy.mock.calls.find(([name]) => name === 'app:get-version')?.[1] as (
      e: unknown,
    ) => Promise<unknown>;
    await expect(versionFn(makeMainFrameEvent())).resolves.toBe(getAppVersion());
  });

  it('writingRulesAndBatchHandlers rejects subframe calls on all 14 channels and blocks 00000 showcase writes/billing', async () => {
    registerWritingRulesAndBatchIpc();
    const all14 = [
      'writing-rules:load',
      'writing-rules:save',
      'writing-rules:init-content-mode',
      'writing-presets:list',
      'writing-presets:load',
      'writing-presets:save',
      'writing-presets:delete',
      'leader-persona:load-global',
      'leader-persona:save-global',
      'leader-persona:load-project',
      'leader-persona:save-project',
      'leader-persona:resolve-effective',
      'episode-batch-review:run',
      'audit-rescue:run',
    ];

    for (const ch of all14) {
      const fn = ipcHandleSpy.mock.calls.find(([name]) => name === ch)?.[1] as (
        e: unknown,
        ...args: unknown[]
      ) => Promise<unknown>;
      expect(fn, `missing handler for ${ch}`).toBeTypeOf('function');
      await expect(fn(makeSubframeEvent(), '/tmp/proj')).rejects.toThrow(
        'native IPC: untrusted-frame',
      );
    }

    const showcaseBlocked = [
      'writing-rules:save',
      'writing-rules:init-content-mode',
      'leader-persona:save-project',
      'episode-batch-review:run',
      'audit-rescue:run',
    ];
    for (const ch of showcaseBlocked) {
      const fn = ipcHandleSpy.mock.calls.find(([name]) => name === ch)?.[1] as (
        e: unknown,
        ...args: unknown[]
      ) => Promise<unknown>;
      await expect(
        fn(makeMainFrameEvent(), '/tmp/userData/showcase-sandbox/magical-girl-rice-shower', {}),
      ).rejects.toThrow(GUARDED_IPC_SANDBOX_READONLY_ERROR);
    }
  });

  it('taskIpc rejects subframe calls across all 4 channels and blocks 00000 showcase writes', async () => {
    registerTaskIpc();
    for (const ch of ['task:list', 'task:upsert', 'task:update-status', 'task:delete']) {
      const fn = ipcHandleSpy.mock.calls.find(([name]) => name === ch)?.[1] as (
        e: unknown,
        ...args: unknown[]
      ) => Promise<unknown>;
      expect(fn, `missing handler for ${ch}`).toBeTypeOf('function');
      await expect(fn(makeSubframeEvent(), '00001')).rejects.toThrow('native IPC: untrusted-frame');
    }

    const upsertFn = ipcHandleSpy.mock.calls.find(([name]) => name === 'task:upsert')?.[1] as (
      e: unknown,
      payload: unknown,
    ) => Promise<unknown>;
    await expect(
      upsertFn(makeMainFrameEvent(), {
        taskId: 'task-showcase-1',
        projectId: '00000',
        taskType: 'test',
        name: 'blocked',
        status: 'queued',
      }),
    ).rejects.toThrow(GUARDED_IPC_SANDBOX_READONLY_ERROR);
  });
});

describe('defineGuardedIpcDomain & SecurityAndScopeMiddleware integration (W2B)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setGuardedIpcSandboxEnforcer(null);
  });

  afterEach(() => {
    setGuardedIpcSandboxEnforcer(null);
  });

  it('enforces domain assertSender + unconditional requireCurrentMainFrame and disposes all registered channels idempotently', async () => {
    const senderChecks: string[] = [];
    const domain = defineGuardedIpcDomain({
      domain: 'observability-logging',
      idempotent: false,
      syncPrecheck: true,
      assertSender: (_event, channel) => {
        senderChecks.push(channel);
      },
    });

    domain.handle('observability:read', () => ({ ok: true }));
    domain.handle('observability:command', async (_event, payload: unknown) => ({
      echoed: payload,
    }));

    expect(domain.channels()).toEqual(['observability:read', 'observability:command']);
    expect(ipcRemoveHandlerSpy).not.toHaveBeenCalled();

    const readFn = ipcHandleSpy.mock.calls.find(([ch]) => ch === 'observability:read')?.[1] as (
      e: unknown,
    ) => unknown;
    // Subframe MUST still be rejected by requireCurrentMainFrame even when domain assertSender passes
    expect(() => readFn(makeSubframeEvent())).toThrow('native IPC: untrusted-frame');
    expect(readFn(makeMainFrameEvent())).toEqual({ ok: true });
    expect(senderChecks).toEqual(['observability:read', 'observability:read']);

    domain.dispose();
    domain.dispose(); // idempotent second call
    expect(ipcRemoveHandlerSpy).toHaveBeenCalledTimes(2);
    expect(ipcRemoveHandlerSpy).toHaveBeenNthCalledWith(1, 'observability:read');
    expect(ipcRemoveHandlerSpy).toHaveBeenNthCalledWith(2, 'observability:command');
  });

  it('handleScoped executes the full 4-gate SecurityAndScopeMiddleware onion pipeline before invoking handler', async () => {
    const stages: string[] = [];
    const domain = defineGuardedIpcDomain({
      domain: 'writing-rules',
      middlewareOptions: {
        resolveRatingTrack: () => ({
          track: 'all_ages',
          allowAdult: false,
          ratingScope: 'general',
          source: 'book_profile',
          reason: 'test-general',
        }),
      },
    });

    const scopedSpy = vi.fn(
      async (
        _event,
        scope,
        payload: { projectPath: string; mode: 'discussion' | 'execution' },
      ) => ({
        track: scope.ratingTrack.track,
        mode: scope.effectivePermissionMode,
        projectPath: payload.projectPath,
      }),
    );

    domain.handleScoped<
      [{ projectPath: string; mode: 'discussion' | 'execution'; requireAdult?: boolean }],
      unknown
    >('writing-rules:save', {
      buildScopeRequest: (_event, payload) => ({
        operationName: 'writing-rules:save',
        operationKind: 'write',
        projectDir: payload.projectPath,
        sessionMode: payload.mode,
        requireAdultTrack: payload.requireAdult,
        onStageEvent: (ev) => stages.push(`${ev.stage}:${ev.outcome}`),
      }),
      handler: scopedSpy,
    });

    const fn = ipcHandleSpy.mock.calls.find(([ch]) => ch === 'writing-rules:save')?.[1] as (
      e: unknown,
      payload: unknown,
    ) => Promise<unknown>;

    // 1. Permission denied in discussion mode
    stages.length = 0;
    await expect(
      fn(makeMainFrameEvent(), { projectPath: '/work/book-1', mode: 'discussion' }),
    ).rejects.toThrow(SecurityMiddlewareError);
    expect(stages).toEqual(['sandbox:pass', 'permission:deny']);
    expect(scopedSpy).not.toHaveBeenCalled();

    // 2. Rating track denied when adult required on general-only track
    stages.length = 0;
    await expect(
      fn(makeMainFrameEvent(), {
        projectPath: '/work/book-1',
        mode: 'execution',
        requireAdult: true,
      }),
    ).rejects.toThrow(/requires adult rating track/);
    expect(stages).toEqual([
      'sandbox:pass',
      'permission:pass',
      'readContext:pass',
      'ratingTrack:deny',
    ]);
    expect(scopedSpy).not.toHaveBeenCalled();

    // 3. Full pass delivers resolved scope to handler
    stages.length = 0;
    await expect(
      fn(makeMainFrameEvent(), { projectPath: '/work/book-1', mode: 'execution' }),
    ).resolves.toEqual({
      track: 'all_ages',
      mode: 'execution',
      projectPath: '/work/book-1',
    });
    expect(stages).toEqual([
      'sandbox:pass',
      'permission:pass',
      'readContext:pass',
      'ratingTrack:pass',
      'handler:pass',
    ]);
    expect(scopedSpy).toHaveBeenCalledOnce();
    domain.dispose();
  });
});
