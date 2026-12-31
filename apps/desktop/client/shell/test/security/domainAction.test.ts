import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveEffectiveRatingTrack } from '@closure/shared-contracts';
import { z } from 'zod';
import {
  allowPath,
  allowWritableProjectRoot,
  revokePath,
  revokeWritableProjectRoot,
} from '@closure/shell-core/core/pathGuard';
import {
  isShowcaseSandboxReadonlyError,
  registerShowcaseSenderProjectResolver,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  createDomainActionRegistrar,
  defineDomainAction,
  DOMAIN_ACTION_GATE_ORDER,
  type DomainActionGateTraceEvent,
} from '../../main/security/domainAction';
import { createMainProcessInternalEvent } from '../../main/security/guardedIpc';
import { SecurityMiddlewareError } from '@closure/shell-core/security/securityAndScopeMiddleware';

vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn(), isDbOpen: () => false }));

type FakeHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

function createFakeIpc() {
  const handlers = new Map<string, FakeHandler>();
  return {
    handlers,
    ipc: {
      handle: (channel: string, fn: FakeHandler) => {
        handlers.set(channel, fn);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
    },
    invoke: (channel: string, event: IpcMainInvokeEvent, ...args: unknown[]) => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`No handler for ${channel}`);
      return fn(event, ...args);
    },
  };
}

function makeMainFrameEvent(senderId = 101): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: {
      id: senderId,
      isDestroyed: () => false,
      mainFrame,
    },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function makeSubframeEvent(senderId = 101): IpcMainInvokeEvent {
  return {
    sender: {
      id: senderId,
      isDestroyed: () => false,
      mainFrame: { isDestroyed: () => false },
    },
    senderFrame: { isDestroyed: () => false },
  } as unknown as IpcMainInvokeEvent;
}

describe('defineDomainAction 6-gate middleware', () => {
  let tmpRoot: string;
  let projectDir: string;
  let otherProjectDir: string;
  let senderDirs: Map<number, string>;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-domain-action-'));
    projectDir = path.join(tmpRoot, 'proj-a');
    otherProjectDir = path.join(tmpRoot, 'proj-b');
    allowPath(tmpRoot);
    allowWritableProjectRoot(projectDir);
    allowWritableProjectRoot(otherProjectDir);
    senderDirs = new Map([[101, projectDir]]);
    registerShowcaseSenderProjectResolver((id) => senderDirs.get(id));
  });

  afterEach(() => {
    registerShowcaseSenderProjectResolver(null);
    revokeWritableProjectRoot(projectDir);
    revokeWritableProjectRoot(otherProjectDir);
    revokePath(tmpRoot);
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('Gate 1 (frame & schema): rejects subframes, destroyed frames, and invalid payloads, and accepts main-or-internal tokens', async () => {
    const fake = createFakeIpc();
    const handler = vi.fn(({ projectPath }, input: { projectPath: string; count: number }) => ({
      projectPath,
      count: input.count,
    }));

    defineDomainAction({
      channel: 'test:domain-frame',
      requireRegisteredChannel: false,
      ipc: fake.ipc,
      frame: 'main-or-internal',
      schema: z.object({ projectPath: z.string().min(1), count: z.number().int().positive() }),
      pathScope: 'read',
      handler,
    });

    await expect(
      fake.invoke('test:domain-frame', makeSubframeEvent(101), {
        projectPath: projectDir,
        count: 1,
      }),
    ).rejects.toThrow('native IPC: untrusted-frame');

    await expect(
      fake.invoke('test:domain-frame', makeMainFrameEvent(101), {
        projectPath: projectDir,
        count: -5,
      }),
    ).rejects.toThrow('validation-failed');

    const internalEvent = createMainProcessInternalEvent(
      'unit-test',
    ) as unknown as IpcMainInvokeEvent;
    await expect(
      fake.invoke('test:domain-frame', internalEvent, { projectPath: projectDir, count: 3 }),
    ).resolves.toEqual({ projectPath: path.resolve(projectDir), count: 3 });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('Gate 2 (00000 sandbox): rejects showcase writes and billing calls Fail-Closed without invoking handler', async () => {
    const fake = createFakeIpc();
    const writeHandler = vi.fn(() => ({ ok: true }));
    const billingHandler = vi.fn(() => ({ ok: true }));

    defineDomainAction({
      channel: 'test:domain-sandbox-write',
      requireRegisteredChannel: false,
      ipc: fake.ipc,
      sandboxWrite: 'write',
      handler: writeHandler,
    });

    defineDomainAction({
      channel: 'test:domain-sandbox-billing',
      requireRegisteredChannel: false,
      ipc: fake.ipc,
      sandboxWrite: 'billing',
      handler: billingHandler,
    });

    const showcasePath = path.join(tmpRoot, 'showcase-sandbox', 'magical-girl-rice-shower');
    senderDirs.set(202, showcasePath);

    let writeErr: unknown;
    try {
      await fake.invoke('test:domain-sandbox-write', makeMainFrameEvent(202), {
        projectPath: showcasePath,
      });
    } catch (e) {
      writeErr = e;
    }
    expect(isShowcaseSandboxReadonlyError(writeErr)).toBe(true);
    expect(writeHandler).not.toHaveBeenCalled();

    let billingErr: unknown;
    try {
      await fake.invoke('test:domain-sandbox-billing', makeMainFrameEvent(202), {
        projectId: '00000',
      });
    } catch (e) {
      billingErr = e;
    }
    expect(isShowcaseSandboxReadonlyError(billingErr)).toBe(true);
    expect(billingHandler).not.toHaveBeenCalled();
  });

  it('Gate 3 & Gate 4 (auth & pathScope): rejects cross-project sender access and unallowed paths', async () => {
    const fake = createFakeIpc();
    const handler = vi.fn(() => ({ ok: true }));

    defineDomainAction({
      channel: 'test:domain-auth-path',
      requireRegisteredChannel: false,
      ipc: fake.ipc,
      auth: 'project-bound',
      pathScope: 'write',
      handler,
    });

    await expect(
      fake.invoke('test:domain-auth-path', makeMainFrameEvent(101), {
        projectPath: otherProjectDir,
      }),
    ).rejects.toThrow(/cross-project access denied/i);

    const outsideDir = path.join(os.tmpdir(), 'closure-unallowed-outside-dir');
    senderDirs.set(303, outsideDir);
    await expect(
      fake.invoke('test:domain-auth-path', makeMainFrameEvent(303), { projectPath: outsideDir }),
    ).rejects.toThrow();

    expect(handler).not.toHaveBeenCalled();
  });

  it('Gate 5 (dualTrack): resolves main-process EffectiveRatingTrack and blocks require-adult on all_ages', async () => {
    const fake = createFakeIpc();
    const adultHandler = vi.fn((ctx) => ({
      allowAdult: ctx.allowAdult,
      track: ctx.ratingTrack?.track,
    }));
    const resolveHandler = vi.fn((ctx) => ({
      allowAdult: ctx.allowAdult,
      track: ctx.ratingTrack?.track,
    }));

    defineDomainAction({
      channel: 'test:domain-dual-adult',
      requireRegisteredChannel: false,
      ipc: fake.ipc,
      dualTrack: 'require-adult',
      resolveRatingTrack: () =>
        resolveEffectiveRatingTrack({
          bookDistributionProfile: 'public_serialized',
          inProjectContext: true,
        }),
      handler: adultHandler,
    });

    defineDomainAction({
      channel: 'test:domain-dual-resolve',
      requireRegisteredChannel: false,
      ipc: fake.ipc,
      dualTrack: 'resolve',
      resolveRatingTrack: () =>
        resolveEffectiveRatingTrack({
          bookDistributionProfile: 'adult_native_r18',
          inProjectContext: true,
        }),
      handler: resolveHandler,
    });

    await expect(
      fake.invoke('test:domain-dual-adult', makeMainFrameEvent(101), { projectPath: projectDir }),
    ).rejects.toBeInstanceOf(SecurityMiddlewareError);
    expect(adultHandler).not.toHaveBeenCalled();

    await expect(
      fake.invoke('test:domain-dual-resolve', makeMainFrameEvent(101), { projectPath: projectDir }),
    ).resolves.toEqual({ allowAdult: true, track: 'adult_only' });
  });

  it('Gate 6 (projectLock & redactDto): serializes concurrent writes, enforces DTO redaction, and preserves exact gate order', async () => {
    const fake = createFakeIpc();
    const lockOrder: string[] = [];
    const gateTrace: DomainActionGateTraceEvent[] = [];

    let lockChain = Promise.resolve();
    const fakeWithLock = async <T>(_dir: string, fn: () => Promise<T> | T): Promise<T> => {
      const prev = lockChain;
      let release!: () => void;
      lockChain = new Promise<void>((r) => {
        release = r;
      });
      await prev;
      try {
        return await fn();
      } finally {
        release();
      }
    };

    const registrar = createDomainActionRegistrar({
      requireRegisteredChannel: false,
      ipc: fake.ipc,
      withLock: fakeWithLock,
      resolveRatingTrack: () =>
        resolveEffectiveRatingTrack({
          bookDistributionProfile: 'public_serialized',
          inProjectContext: true,
        }),
    });

    registrar.action({
      channel: 'test:domain-locked',
      sandboxWrite: 'write',
      pathScope: 'write',
      dualTrack: 'resolve',
      projectLock: true,
      redactDto: true,
      onGateEvent: (ev) => gateTrace.push(ev),
      handler: async (_ctx, input: { projectPath: string; id: string; leakSecret?: boolean }) => {
        lockOrder.push(`enter:${input.id}`);
        await new Promise((r) => setTimeout(r, input.id === 'first' ? 25 : 5));
        lockOrder.push(`exit:${input.id}`);
        if (input.leakSecret) {
          return { apiKey: 'sk-proj-supersecretvalue1234567890' };
        }
        return { ok: true, id: input.id };
      },
    });

    const singleTrace: DomainActionGateTraceEvent[] = [];
    registrar.action({
      channel: 'test:domain-order',
      sandboxWrite: 'write',
      pathScope: 'write',
      dualTrack: 'resolve',
      projectLock: true,
      redactDto: true,
      onGateEvent: (ev) => singleTrace.push(ev),
      handler: () => ({ ok: true }),
    });
    await expect(
      fake.invoke('test:domain-order', makeMainFrameEvent(101), { projectPath: projectDir }),
    ).resolves.toEqual({ ok: true });
    expect(singleTrace.map((g) => g.gate)).toEqual([...DOMAIN_ACTION_GATE_ORDER]);

    const [first, second] = await Promise.all([
      fake.invoke('test:domain-locked', makeMainFrameEvent(101), {
        projectPath: projectDir,
        id: 'first',
      }),
      fake.invoke('test:domain-locked', makeMainFrameEvent(101), {
        projectPath: projectDir,
        id: 'second',
      }),
    ]);

    expect(first).toEqual({ ok: true, id: 'first' });
    expect(second).toEqual({ ok: true, id: 'second' });
    expect(lockOrder).toEqual(['enter:first', 'exit:first', 'enter:second', 'exit:second']);
    expect(gateTrace.filter((g) => g.gate === 'handler')).toHaveLength(2);

    await expect(
      fake.invoke('test:domain-locked', makeMainFrameEvent(101), {
        projectPath: projectDir,
        id: 'leak',
        leakSecret: true,
      }),
    ).rejects.toThrow();

    expect(registrar.channels()).toEqual(['test:domain-locked', 'test:domain-order']);
    registrar.dispose();
    expect(fake.handlers.size).toBe(0);
  });

  it('Fail-Closed P0-3: rejects bare relative strings and missing project targets across auth, pathScope, and projectLock gates', async () => {
    const fake = createFakeIpc();
    const handler = vi.fn(() => ({ ok: true }));

    // 1. Default project-bound auth rejects bare relative string 'evil-dir' when no resolveProjectTarget extracts it
    defineDomainAction({
      channel: 'test:fail-closed-auth',
      requireRegisteredChannel: false,
      ipc: fake.ipc,
      pathScope: 'write',
      projectLock: true,
      handler,
    });
    await expect(
      fake.invoke('test:fail-closed-auth', makeMainFrameEvent(101), 'evil-dir'),
    ).rejects.toThrow(/missing-project-target/);
    await expect(fake.invoke('test:fail-closed-auth', makeMainFrameEvent(101), {})).rejects.toThrow(
      /missing-project-target/,
    );

    // 2. Explicit resolveProjectTarget routes bare relative string 'evil-dir' directly into sender binding & pathScope rejection
    defineDomainAction<[string], { ok: boolean }>({
      channel: 'test:fail-closed-bare-relative',
      requireRegisteredChannel: false,
      ipc: fake.ipc,
      sandboxWrite: 'write',
      pathScope: 'write',
      projectLock: true,
      resolveProjectTarget: (dir) => ({ projectDir: dir, projectPath: dir }),
      handler,
    });
    await expect(
      fake.invoke('test:fail-closed-bare-relative', makeMainFrameEvent(101), 'evil-dir'),
    ).rejects.toThrow(/cross-project access denied/i);

    // 3. Even with auth: 'frame-only', pathScope: 'write' refuses empty target list (never silently passes)
    defineDomainAction({
      channel: 'test:fail-closed-path',
      requireRegisteredChannel: false,
      ipc: fake.ipc,
      auth: 'frame-only',
      pathScope: 'write',
      handler,
    });
    await expect(
      fake.invoke('test:fail-closed-path', makeMainFrameEvent(101), 'evil-dir'),
    ).rejects.toThrow(/missing-path-scope-target/);

    // 4. Even with auth: 'frame-only' and pathScope: 'none', projectLock: true refuses missing lockTarget
    defineDomainAction({
      channel: 'test:fail-closed-lock',
      requireRegisteredChannel: false,
      ipc: fake.ipc,
      auth: 'frame-only',
      pathScope: 'none',
      projectLock: true,
      handler,
    });
    await expect(fake.invoke('test:fail-closed-lock', makeMainFrameEvent(101), {})).rejects.toThrow(
      /missing-project-lock-target/,
    );

    // 5. Explicit auth: 'optional-project-bound' allows absent target when route truly accepts optional project
    const optionalHandler = vi.fn(({ projectPath }) => ({ projectPath: projectPath ?? null }));
    defineDomainAction({
      channel: 'test:optional-project',
      requireRegisteredChannel: false,
      ipc: fake.ipc,
      auth: 'optional-project-bound',
      handler: optionalHandler,
    });
    await expect(
      fake.invoke('test:optional-project', makeMainFrameEvent(101), {}),
    ).resolves.toEqual({ projectPath: null });
    expect(handler).not.toHaveBeenCalled();
  });
});
