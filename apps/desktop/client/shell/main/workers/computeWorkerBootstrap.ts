import { existsSync } from 'node:fs';
import path from 'node:path';
import { Worker as NodeWorker } from 'node:worker_threads';
import { isPackagedRuntime } from '../bootstrap/runtimePackaging';
import type {
  ComputeWorkerRequestMessage,
  ComputeWorkerResponseMessage,
} from './computeWorkerProtocol';

export type ComputeWorkerTransportMode = 'utility-process' | 'worker-thread' | 'in-process';

export interface UtilityProcessChildLike {
  readonly pid?: number;
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
  kill(): boolean;
}

export type UtilityProcessForkFn = (
  modulePath: string,
  args?: string[],
  options?: { serviceName?: string; stdio?: 'inherit' | 'pipe' | 'ignore' },
) => UtilityProcessChildLike;

export interface ActiveWorkerBackend {
  readonly mode: 'utility-process' | 'worker-thread';
  postMessage(msg: ComputeWorkerRequestMessage): void;
  forceTerminate(): Promise<void>;
}

export function isRunnableJsWorkerPath(filePath: string | undefined): filePath is string {
  if (!filePath) return false;
  return /\.(?:cjs|mjs|js)$/i.test(filePath) && existsSync(filePath);
}

export function resolveDefaultWorkerEntryPath(
  baseDir = __dirname,
  packagedAppPath?: string,
): string | undefined {
  const candidates: string[] = [];
  if (packagedAppPath) {
    candidates.push(path.join(packagedAppPath, 'dist', 'main', 'closureComputeWorker.cjs'));
  } else if (process.versions?.electron) {
    try {
      const req = typeof require === 'function' ? require : undefined;
      const electronMod = req?.('electron') as
        | { app?: { isPackaged?: boolean; getAppPath?: () => string } }
        | undefined;
      if (
        isPackagedRuntime(electronMod?.app) &&
        typeof electronMod?.app?.getAppPath === 'function'
      ) {
        candidates.push(
          path.join(electronMod.app.getAppPath(), 'dist', 'main', 'closureComputeWorker.cjs'),
        );
      }
    } catch {
      // Ignore outside Electron main runtime.
    }
  }
  candidates.push(
    path.resolve(baseDir, 'closureComputeWorker.cjs'),
    path.resolve(baseDir, '../closureComputeWorker.cjs'),
    path.resolve(baseDir, 'closureComputeWorker.mjs'),
    path.resolve(baseDir, 'closureComputeWorker.js'),
  );
  return candidates.find((p) => existsSync(p));
}

export function tryResolveElectronUtilityProcessFork(): UtilityProcessForkFn | undefined {
  if (!process.versions?.electron) return undefined;
  try {
    const req = typeof require === 'function' ? require : undefined;
    const electronMod = req?.('electron') as
      | { utilityProcess?: { fork?: UtilityProcessForkFn } }
      | undefined;
    if (typeof electronMod?.utilityProcess?.fork === 'function') {
      return electronMod.utilityProcess.fork.bind(electronMod.utilityProcess);
    }
  } catch {
    // Not in Electron main runtime.
  }
  return undefined;
}

export async function awaitFlightWithAbort(
  flight: Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) {
    await flight;
    return;
  }
  if (signal.aborted) throw new Error('compute-worker/aborted');
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(new Error('compute-worker/aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    flight.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export function spawnUtilityProcessBackend(
  utilityFork: UtilityProcessForkFn,
  entry: string,
  onMessage: (backend: ActiveWorkerBackend, msg: ComputeWorkerResponseMessage) => void,
  onExit: (backend: ActiveWorkerBackend, code: number) => void,
): ActiveWorkerBackend {
  const child = utilityFork(entry, [], {
    serviceName: 'closure-compute-worker',
    stdio: 'ignore',
  });
  const backend: ActiveWorkerBackend = {
    mode: 'utility-process',
    postMessage: (msg) => child.postMessage(msg),
    forceTerminate: async () => {
      try {
        child.kill();
      } catch {
        /* noop */
      }
    },
  };
  child.on('message', (msg) => onMessage(backend, msg as ComputeWorkerResponseMessage));
  child.on('exit', (code) => onExit(backend, code));
  return backend;
}

export async function shutdownWorkerBackendGracefully(
  backend: ActiveWorkerBackend,
  graceMs: number,
  retiringBackends: WeakSet<ActiveWorkerBackend>,
  shutdownAckResolvers: WeakMap<ActiveWorkerBackend, () => void>,
): Promise<void> {
  retiringBackends.add(backend);
  const ackPromise = new Promise<void>((resolve) => {
    shutdownAckResolvers.set(backend, resolve);
  });
  try {
    backend.postMessage({ type: 'shutdown' });
  } catch {
    shutdownAckResolvers.get(backend)?.();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), Math.max(20, graceMs));
    timer.unref?.();
  });
  const outcome = await Promise.race([ackPromise.then(() => 'ack' as const), timeoutPromise]);
  if (timer !== undefined) clearTimeout(timer);
  shutdownAckResolvers.delete(backend);
  if (outcome === 'timeout') {
    await backend.forceTerminate().catch(() => {});
  }
}

export function spawnWorkerThreadBackend(
  entry: string,
  onMessage: (backend: ActiveWorkerBackend, msg: ComputeWorkerResponseMessage) => void,
  onExit: (backend: ActiveWorkerBackend, code: number) => void,
): ActiveWorkerBackend {
  const worker = new NodeWorker(entry);
  worker.unref();
  const backend: ActiveWorkerBackend = {
    mode: 'worker-thread',
    postMessage: (msg) => worker.postMessage(msg),
    forceTerminate: async () => {
      try {
        await worker.terminate();
      } catch {
        /* noop */
      }
    },
  };
  worker.on('message', (msg) => onMessage(backend, msg as ComputeWorkerResponseMessage));
  worker.on('error', () => {
    /* exit event follows */
  });
  worker.on('exit', (code) => onExit(backend, code));
  return backend;
}
