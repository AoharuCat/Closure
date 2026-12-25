import { describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import {
  GUARDED_IPC_SANDBOX_READONLY_ERROR,
  createMainProcessInternalEvent,
  registerGuardedIpc,
  registerLazyGuardedIpc,
} from '../../main/security/guardedIpc';
import {
  MainFeatureRegistry,
  defineMainFeatureModule,
} from '../../main/bootstrap/lazyFeatureRegistry';
import {
  hasActiveDeconWork,
  hasAnyMainProcessActiveWork,
  registerActiveWorkProbe,
} from '@closure/shell-core/core/activeWorkRegistry';

type InvokeHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

function createFakeIpc() {
  const handlers = new Map<string, InvokeHandler>();
  const ipc = {
    handle: vi.fn((channel: string, listener: InvokeHandler) => {
      handlers.set(channel, listener);
    }),
    removeHandler: vi.fn((channel: string) => {
      handlers.delete(channel);
    }),
  };
  return {
    ipc,
    handlers,
    async invoke(channel: string, event: IpcMainInvokeEvent, ...args: unknown[]) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`No handler registered for ${channel}`);
      return fn(event, ...args);
    },
  };
}

function makeMainFrameEvent(): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: 42, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function makeSubframeEvent(): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  const childFrame = { isDestroyed: () => false };
  return {
    sender: { id: 42, mainFrame, isDestroyed: () => false },
    senderFrame: childFrame,
  } as unknown as IpcMainInvokeEvent;
}

describe('registerLazyGuardedIpc', () => {
  it('synchronously rejects unregistered channels at registration time', () => {
    const fake = createFakeIpc();
    expect(() =>
      registerLazyGuardedIpc('unregistered:fake-channel', {
        ipc: fake.ipc,
        activate: async () => {},
      }),
    ).toThrow(/Unregistered IPC channel/);
    expect(fake.ipc.handle).not.toHaveBeenCalled();
  });

  it('rejects untrusted subframes BEFORE triggering dynamic import / activate()', async () => {
    const fake = createFakeIpc();
    const activate = vi.fn(async () => {});
    const channel = 'decon:list';

    registerLazyGuardedIpc(channel, {
      ipc: fake.ipc,
      activate,
    });

    await expect(fake.invoke(channel, makeSubframeEvent(), { projectId: '10001' })).rejects.toThrow(
      /untrusted-frame/,
    );
    expect(activate).not.toHaveBeenCalled();
  });

  it('accepts unforgeable internal main-process event only when frame is main-or-internal', async () => {
    const fake = createFakeIpc();
    const channel = 'craft:hindsight:list';
    const realHandler = vi.fn(async () => ({ items: ['ok'] }));

    registerLazyGuardedIpc(channel, {
      frame: 'main-or-internal',
      ipc: fake.ipc,
      activate: async () => {
        registerGuardedIpc(channel, {
          frame: 'main-or-internal',
          ipc: fake.ipc,
          handler: realHandler,
        });
      },
    });

    const internalEvent = createMainProcessInternalEvent(
      'test-internal',
    ) as unknown as IpcMainInvokeEvent;
    await expect(fake.invoke(channel, internalEvent)).resolves.toEqual({ items: ['ok'] });
    expect(realHandler).toHaveBeenCalledOnce();
  });

  it('preserves Mode-A onGuardRejected envelope and 00000 sandbox write denial on first lazy call', async () => {
    const fake = createFakeIpc();
    const channel = 'author-profile:apply';
    const businessHandler = vi.fn(
      async (): Promise<{ ok: boolean; applied?: boolean; error?: string }> => ({
        ok: true,
        applied: true,
      }),
    );
    const onGuardRejected = vi.fn(
      (err: Error): { ok: boolean; applied?: boolean; error?: string } => ({
        ok: false,
        error: err.message,
      }),
    );

    registerLazyGuardedIpc(channel, {
      ipc: fake.ipc,
      activate: async () => {
        registerGuardedIpc<unknown[], { ok: boolean; applied?: boolean; error?: string }>(channel, {
          ipc: fake.ipc,
          sandboxPolicy: 'deny-showcase-write',
          onGuardRejected,
          handler: businessHandler,
        });
      },
    });

    const denied = await fake.invoke(channel, makeMainFrameEvent(), { projectId: '00000' });
    expect(denied).toEqual({ ok: false, error: GUARDED_IPC_SANDBOX_READONLY_ERROR });
    expect(onGuardRejected).toHaveBeenCalledOnce();
    expect(businessHandler).not.toHaveBeenCalled();

    const allowed = await fake.invoke(channel, makeMainFrameEvent(), { projectId: '10001' });
    expect(allowed).toEqual({ ok: true, applied: true });
    expect(businessHandler).toHaveBeenCalledOnce();
  });

  it('throws loudly if activate() resolves without registering the real guarded handler', async () => {
    const fake = createFakeIpc();
    const channel = 'lint:scan-full';

    registerLazyGuardedIpc(channel, {
      ipc: fake.ipc,
      activate: async () => {},
    });

    await expect(fake.invoke(channel, makeMainFrameEvent())).rejects.toThrow(
      /lazy-handler-not-registered/,
    );
  });

  it('replaces a pending lazy stub even when idempotent is false, then still throws on duplicate real registration', async () => {
    const channel = 'closure:rebuild-craft-kb';
    const handlers = new Map<string, InvokeHandler>();
    const strictIpc = {
      handle: vi.fn((ch: string, listener: InvokeHandler) => {
        if (handlers.has(ch)) {
          throw new Error(`Attempted to register a second handler for '${ch}'`);
        }
        handlers.set(ch, listener);
      }),
      removeHandler: vi.fn((ch: string) => {
        handlers.delete(ch);
      }),
    };

    const disposeStub = registerLazyGuardedIpc(channel, {
      ipc: strictIpc,
      activate: async () => {
        registerGuardedIpc(channel, {
          ipc: strictIpc,
          idempotent: false,
          handler: async () => ({ ok: true }),
        });
      },
    });

    await expect(handlers.get(channel)!(makeMainFrameEvent())).resolves.toEqual({ ok: true });
    expect(strictIpc.removeHandler).toHaveBeenCalledTimes(2);

    expect(() =>
      registerGuardedIpc(channel, {
        ipc: strictIpc,
        idempotent: false,
        handler: async () => ({ ok: false }),
      }),
    ).toThrow(`Attempted to register a second handler for '${channel}'`);
    expect(strictIpc.removeHandler).toHaveBeenCalledTimes(2);

    disposeStub();
  });
});

describe('MainFeatureRegistry', () => {
  it('deduplicates concurrent invocations via single-flight activation and replaces stubs cleanly', async () => {
    const fake = createFakeIpc();
    let resolveGate!: () => void;
    const gate = new Promise<void>((res) => {
      resolveGate = res;
    });
    const activateSpy = vi.fn(async () => {
      await gate;
      registerGuardedIpc('lint:scan-full', {
        ipc: fake.ipc,
        handler: async () => ({ scan: 'ok' }),
      });
      registerGuardedIpc('lint:classify', {
        ipc: fake.ipc,
        handler: async () => ({ classify: 'ok' }),
      });
    });

    const registry = new MainFeatureRegistry({ ipc: fake.ipc });
    registry.register(
      defineMainFeatureModule({
        id: 'lint-test',
        channels: ['lint:scan-full', 'lint:classify'],
        activate: activateSpy,
      }),
    );

    expect(registry.isActivated('lint-test')).toBe(false);
    expect(registry.getRegisteredChannelCount()).toBe(2);

    const p1 = fake.invoke('lint:scan-full', makeMainFrameEvent());
    const p2 = fake.invoke('lint:classify', makeMainFrameEvent());
    expect(activateSpy).toHaveBeenCalledOnce();

    resolveGate();
    await expect(p1).resolves.toEqual({ scan: 'ok' });
    await expect(p2).resolves.toEqual({ classify: 'ok' });
    expect(registry.isActivated('lint-test')).toBe(true);

    // Subsequent call goes straight to the replaced live handler without reactivating.
    await expect(fake.invoke('lint:scan-full', makeMainFrameEvent())).resolves.toEqual({
      scan: 'ok',
    });
    expect(activateSpy).toHaveBeenCalledOnce();
  });

  it('rejects duplicate channel ownership across modules', () => {
    const fake = createFakeIpc();
    const registry = new MainFeatureRegistry({ ipc: fake.ipc });
    registry.register(
      defineMainFeatureModule({
        id: 'mod-a',
        channels: ['lint:scan-full'],
        activate: async () => {},
      }),
    );
    expect(() =>
      registry.register(
        defineMainFeatureModule({
          id: 'mod-b',
          channels: ['lint:scan-full'],
          activate: async () => {},
        }),
      ),
    ).toThrow(/already claimed by "mod-a"/);
  });

  it('treats unactivated modules as a 0ms no-op during shutdown disposal', async () => {
    const fake = createFakeIpc();
    const neverActivate = vi.fn(async () => {});
    const activeDispose = vi.fn();

    const registry = new MainFeatureRegistry({ ipc: fake.ipc });
    registry.registerAll([
      defineMainFeatureModule({
        id: 'unused-mod',
        channels: ['lint:scan-full'],
        activate: neverActivate,
      }),
      defineMainFeatureModule({
        id: 'used-mod',
        channels: ['lint:classify'],
        activate: async (ctx) => {
          ctx.registerDisposer('begin-quit', activeDispose);
          registerGuardedIpc('lint:classify', {
            ipc: fake.ipc,
            handler: async () => ({ ok: true }),
          });
        },
      }),
    ]);

    await fake.invoke('lint:classify', makeMainFrameEvent());
    await registry.disposeActivated('begin-quit');

    expect(neverActivate).not.toHaveBeenCalled();
    expect(activeDispose).toHaveBeenCalledOnce();
    expect(registry.isActivated('unused-mod')).toBe(false);
    expect(registry.isActivated('used-mod')).toBe(true);
  });

  it('derives craft channels cleanly from IPC_CHANNEL_REGISTRY without static feature imports', () => {
    const fake = createFakeIpc();
    const registry = new MainFeatureRegistry({ ipc: fake.ipc });
    registry.register(
      defineMainFeatureModule({
        id: 'craft-test',
        domains: ['craft'],
        frame: 'main-or-internal',
        activate: async () => {},
      }),
    );
    expect(registry.getRegisteredChannelCount()).toBeGreaterThanOrEqual(20);
    expect(fake.handlers.has('craft:hindsight:list')).toBe(true);
  });
});

describe('activeWorkRegistry', () => {
  it('tracks live probes without static feature imports and disposes cleanly', () => {
    expect(hasAnyMainProcessActiveWork()).toBe(false);
    expect(hasActiveDeconWork()).toBe(false);

    let deconBusy = true;
    const disposeDecon = registerActiveWorkProbe('decon', () => deconBusy);
    expect(hasActiveDeconWork()).toBe(true);
    expect(hasAnyMainProcessActiveWork()).toBe(true);

    deconBusy = false;
    expect(hasActiveDeconWork()).toBe(false);
    expect(hasAnyMainProcessActiveWork()).toBe(false);

    disposeDecon();
    deconBusy = true;
    expect(hasActiveDeconWork()).toBe(false);
  });
});
