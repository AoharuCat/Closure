import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { BrowserOwner } from '@closure/shared-contracts/contracts/browser-research';
import type { BrowserLaunchOptions, OwnedChromium } from '@closure/media-research/research/browser/chromium';
vi.mock('@closure/storage-engine/db', () => ({ closeDb: vi.fn() }));
vi.mock('electron', () => ({ session: { fromPartition: vi.fn() } }));
import { BrowserResearchRuntime } from '@closure/media-research/research/browser/runtime';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
let owner: BrowserOwner, runtime: BrowserResearchRuntime | undefined;
beforeEach(async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'closure-browser-lifecycle-'));
  allowPath(directory);
  owner = { projectId: 'proj1', parentId: 'dialogue1', projectDir: directory };
});
afterEach(async () => {
  // The failure test has already asserted this rejection; its fake driver owns no process.
  if (runtime) await runtime.closeAll().catch(() => undefined);
  runtime = undefined;
  revokePath(owner.projectDir);
  await rm(owner.projectDir, { recursive: true, force: true });
});

it('quit joins an initial start without a returned sessionId and awaits a late driver close', async () => {
  const entered = deferred<BrowserLaunchOptions>(),
    releaseLaunch = deferred<void>(),
    releaseClose = deferred<void>();
  const close = vi.fn(async () => {
    await releaseClose.promise;
  });
  const launch = vi.fn(async (options: BrowserLaunchOptions) => {
    entered.resolve(options);
    await releaseLaunch.promise;
    return { close } as unknown as OwnedChromium;
  });
  runtime = new BrowserResearchRuntime({ launch, registerSnapshot: vi.fn() });
  const started = runtime.start(
    owner,
    { url: 'https://public.example/' },
    new AbortController().signal,
  );
  const outcome = started.catch((error) => error);
  const launchOptions = await entered.promise;
  const barrier = runtime.closeAll();
  expect(launchOptions.signal.aborted).toBe(true);
  let settled = false;
  void barrier.then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(close).not.toHaveBeenCalled();
  releaseLaunch.resolve();
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(settled).toBe(false);
  releaseClose.resolve();
  await barrier;
  expect(await outcome).toBeInstanceOf(Error);
  expect(runtime.list(owner)[0]).toMatchObject({ state: 'closed', memoryState: 'lost' });
  expect(runtime.closeAll()).toBe(barrier);
  await expect(
    runtime.start(owner, { url: 'https://public.example/' }, new AbortController().signal),
  ).rejects.toThrow('runtime-closed');
  expect(launch).toHaveBeenCalledOnce();
});

it('quit includes a start still suspended before session registration and does not launch later', async () => {
  const launch = vi.fn();
  runtime = new BrowserResearchRuntime({ launch, registerSnapshot: vi.fn() });
  const started = runtime.start(
    owner,
    { url: 'https://public.example/' },
    new AbortController().signal,
  );
  const outcome = started.catch((error) => error);
  await runtime.closeAll();
  expect(await outcome).toBeInstanceOf(Error);
  expect(launch).not.toHaveBeenCalled();
  expect(runtime.list(owner)[0]).toMatchObject({ state: 'closed', memoryState: 'lost' });
});

it('quit reports retained termination failure even if a parent-abort listener already consumed stop rejection', async () => {
  const entered = deferred<void>(),
    releaseLaunch = deferred<void>();
  const termination = new Error('owned-process-termination-failed');
  const close = vi.fn(async () => {
    throw termination;
  });
  runtime = new BrowserResearchRuntime({
    registerSnapshot: vi.fn(),
    launch: async () => {
      entered.resolve();
      await releaseLaunch.promise;
      return { close } as unknown as OwnedChromium;
    },
  });
  const parent = new AbortController();
  const started = runtime.start(owner, { url: 'https://public.example/' }, parent.signal);
  const outcome = started.catch((error) => error);
  await entered.promise;
  parent.abort();
  const barrier = runtime.closeAll();
  const failure = barrier.catch((error) => error);
  releaseLaunch.resolve();
  const error = await failure;
  expect(error).toBeInstanceOf(AggregateError);
  expect(error.errors[0].cause).toBe(termination);
  expect(await outcome).toBeInstanceOf(AggregateError);
  expect(close).toHaveBeenCalledOnce();
  // An unsuccessful termination never claims that owned memory/resources vanished.
  expect(runtime.list(owner)[0].memoryState).toBe('live');
  expect(await runtime.closeAll().catch((error) => error)).toBe(error);
});
