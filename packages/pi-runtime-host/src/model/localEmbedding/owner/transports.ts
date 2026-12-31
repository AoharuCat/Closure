import { fork } from 'node:child_process';
import { isDetachedProcessGroupSupported, terminateProcessTree } from '@closure/shared-contracts';
import { activeChildGroups } from '@closure/shell-core/platform/activeChildGroups';
import type { OwnedTransport, TransportEvent } from './protocol';
import type { EmbeddingRuntimeRootSource } from './runtimeRootResolver';
import type { WorkerConfiguration } from './services';

export interface UtilityProcessHandleLike {
  postMessage(message: unknown): void;
  kill(): boolean;
  on(event: 'message', listener: (value: unknown) => void): unknown;
  on(event: 'error', listener: (type: string, location: string, report: string) => void): unknown;
  on(event: 'exit', listener: (code: number) => void): unknown;
}

export interface UtilityLauncher {
  fork(
    modulePath: string,
    args?: string[],
    options?: {
      readonly serviceName?: string;
      readonly stdio?: 'inherit' | 'pipe' | 'ignore';
      readonly [key: string]: unknown;
    },
  ): UtilityProcessHandleLike;
}
interface HandleBinding {
  publish(event: TransportEvent): void;
  listen(listener: (event: TransportEvent) => void): () => void;
}
function binding(): HandleBinding {
  let sink: ((event: TransportEvent) => void) | undefined;
  let subscribed = false;
  const early: TransportEvent[] = [];
  return {
    publish(event) {
      if (sink) sink(event);
      else if (!subscribed && early.length < 2) early.push(event);
    },
    listen(listener) {
      if (subscribed) throw new Error('An owned handle has exactly one broker');
      subscribed = true;
      sink = listener;
      for (const event of early.splice(0)) listener(event);
      return () => {
        sink = undefined;
      };
    },
  };
}
export interface InjectedWorkerResources {
  workerEntry: string;
  runtimeDirectory: string;
  modelDirectory: string;
  /** Optional managed userData root for `bundled -> userData/local-embedding/runtime/<platform>-<arch>` fallback. */
  userDataRoot?: string;
  /** Provenance chosen by Main when dual-root resolution ran (`bundled` or `userData`). */
  runtimeRootSource?: EmbeddingRuntimeRootSource;
  /** Fixed trusted Main writable GTE catalog root, not a request/renderer field. */
  rerankerWritableRoot?: string;
}
/** Controlled Node component transport; App production uses Electron's owned utility handle. */
export function createNodeComponentTransport(
  nodeExecutable: string,
  resources: InjectedWorkerResources,
): OwnedTransport {
  const events = binding();
  const configuration: WorkerConfiguration = {
    kind: 'ort-component',
    runtimeDirectory: resources.runtimeDirectory,
    modelDirectory: resources.modelDirectory,
    ...(resources.runtimeRootSource
      ? { runtimeRootSource: resources.runtimeRootSource }
      : resources.userDataRoot
        ? { userDataRoot: resources.userDataRoot }
        : {}),
  };
  const detached = isDetachedProcessGroupSupported();
  const child = fork(resources.workerEntry, [JSON.stringify(configuration)], {
    execPath: nodeExecutable,
    execArgv: ['--no-global-search-paths'],
    serialization: 'advanced',
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    windowsHide: true,
    detached,
  });
  const untrack = activeChildGroups.track(child.pid, 'local-embedding-node-worker');
  let spawned = false;
  let exited = false;
  let failedSpawn: string | undefined;
  child.on('spawn', () => {
    spawned = true;
  });
  child.on('message', (value) => events.publish({ kind: 'message', value }));
  child.on('error', (error: NodeJS.ErrnoException) => {
    if (
      !spawned &&
      error.syscall === 'spawn ' + nodeExecutable &&
      ['ENOENT', 'EACCES', 'ENOEXEC', 'EINVAL', 'EPERM'].includes(error.code ?? '')
    )
      failedSpawn = error.code;
    events.publish({ kind: 'error', error });
  });
  child.on('disconnect', () => events.publish({ kind: 'disconnect' }));
  child.on('exit', (code, signal) => {
    exited = true;
    untrack();
    events.publish({ kind: 'exit', evidence: { code, signal } });
  });
  child.on('close', () => {
    untrack();
    if (!spawned && !exited && failedSpawn)
      events.publish({
        kind: 'never-started',
        evidence: {
          kind: 'never-started',
          handleClosed: true,
          spawnError: failedSpawn,
        },
      });
  });
  return {
    listen: events.listen,
    send(message) {
      if (!child.connected) throw new Error('Owned Node IPC is disconnected');
      child.send(message, (error) => {
        if (error) events.publish({ kind: 'error', error });
      });
    },
    retire() {
      if (exited) return;
      const pid = child.pid;
      if (pid !== undefined) {
        void terminateProcessTree(pid, {
          graceSignal: 'SIGTERM',
          graceMs: 1000,
          forceKillWaitMs: 300,
          detachedGroup: detached,
          unrefTimers: true,
          isExited: () => exited,
        }).catch(() => {
          if (!exited) {
            try {
              child.kill('SIGKILL');
            } catch {
              /* ignore */
            }
          }
        });
      } else {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      }
    },
  };
}
/** Shell injects its actual utilityProcess object and main-owned bundled resource paths. */
export function createElectronEmbeddingTransport(
  utility: UtilityLauncher,
  resources: InjectedWorkerResources,
): OwnedTransport {
  const events = binding();
  const configuration: WorkerConfiguration = {
    kind: 'embedding',
    runtimeDirectory: resources.runtimeDirectory,
    modelDirectory: resources.modelDirectory,
    ...(resources.runtimeRootSource
      ? { runtimeRootSource: resources.runtimeRootSource }
      : resources.userDataRoot
        ? { userDataRoot: resources.userDataRoot }
        : {}),
    ...(resources.rerankerWritableRoot
      ? { rerankerWritableRoot: resources.rerankerWritableRoot }
      : {}),
  };
  const child = utility.fork(resources.workerEntry, [JSON.stringify(configuration)], {
    serviceName: 'Closure local embedding runtime',
    stdio: 'inherit',
  });
  child.on('message', (value) => events.publish({ kind: 'message', value }));
  child.on('error', (type, _location, _report) =>
    events.publish({ kind: 'error', error: new Error('Owned utility ' + type) }),
  );
  child.on('exit', (code) => events.publish({ kind: 'exit', evidence: { code, signal: null } }));
  return {
    listen: events.listen,
    send(message) {
      child.postMessage(message);
    },
    retire() {
      child.kill();
    },
  };
}
