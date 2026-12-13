import { parentPort as workerThreadsParentPort } from 'node:worker_threads';
import {
  executeComputeTask,
  type ComputeTaskKind,
  type ComputeWorkerRequestMessage,
  type ComputeWorkerResponseMessage,
} from './computeWorkerProtocol';

export interface ComputeWorkerPortLike {
  postMessage(message: ComputeWorkerResponseMessage): void;
  onMessage(handler: (message: ComputeWorkerRequestMessage) => void): void;
  close?: () => void;
}

export interface AttachedComputeWorkerHandle {
  readonly activeTaskCount: () => number;
  readonly isShutdown: () => boolean;
}

/**
 * Attach the ClosureComputeWorker RPC message handler to any port implementation
 * (Electron `process.parentPort`, Node `worker_threads.parentPort`, or in-memory test port).
 *
 * Security boundary: this worker NEVER accesses `StrictSecretVault`, OS keyring, auth tokens,
 * or IPC guards — all security/auth checks stay 100% in the Electron Main process.
 */
export function attachComputeWorkerPort(port: ComputeWorkerPortLike): AttachedComputeWorkerHandle {
  const inflight = new Map<string, AbortController>();
  let shuttingDown = false;

  const handleMessage = (msg: ComputeWorkerRequestMessage): void => {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ping') {
      port.postMessage({ type: 'pong', id: msg.id, ts: Date.now() });
      return;
    }

    if (msg.type === 'cancel') {
      const controller = inflight.get(msg.id);
      if (controller) {
        controller.abort(new Error('compute-worker/cancelled'));
        inflight.delete(msg.id);
      }
      return;
    }

    if (msg.type === 'shutdown') {
      shuttingDown = true;
      for (const controller of inflight.values()) {
        controller.abort(new Error('compute-worker/shutdown'));
      }
      inflight.clear();
      port.postMessage({ type: 'shutdown-ack' });
      port.close?.();
      return;
    }

    if (msg.type === 'task') {
      if (shuttingDown) {
        port.postMessage({
          type: 'result',
          id: msg.id,
          ok: false,
          code: 'SHUTTING_DOWN',
          error: 'compute-worker/shutting-down',
        });
        return;
      }

      const controller = new AbortController();
      inflight.set(msg.id, controller);

      void executeComputeTask(
        msg.kind as ComputeTaskKind,
        msg.payload as never,
        controller.signal,
      ).then(
        (result) => {
          inflight.delete(msg.id);
          if (shuttingDown || controller.signal.aborted) {
            port.postMessage({
              type: 'result',
              id: msg.id,
              ok: false,
              code: 'ABORTED',
              error: 'compute-worker/aborted',
            });
            return;
          }
          port.postMessage({ type: 'result', id: msg.id, ok: true, result });
        },
        (error: unknown) => {
          inflight.delete(msg.id);
          const isAbort = (error as Error)?.name === 'AbortError' || controller.signal.aborted;
          port.postMessage({
            type: 'result',
            id: msg.id,
            ok: false,
            code: isAbort ? 'ABORTED' : 'TASK_ERROR',
            error: error instanceof Error ? error.message : String(error),
          });
        },
      );
    }
  };

  port.onMessage(handleMessage);
  port.postMessage({ type: 'ready' });

  return {
    activeTaskCount: () => inflight.size,
    isShutdown: () => shuttingDown,
  };
}

interface ElectronParentPortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

function bootstrapRuntimeWorkerIfHosted(): void {
  const electronParent = (process as { parentPort?: ElectronParentPortLike }).parentPort;
  if (electronParent && typeof electronParent.postMessage === 'function') {
    attachComputeWorkerPort({
      postMessage: (msg) => electronParent.postMessage(msg),
      onMessage: (handler) => {
        electronParent.on('message', (event) => {
          handler(event.data as ComputeWorkerRequestMessage);
        });
      },
      close: () => {
        process.exitCode = 0;
        process.exit(0);
      },
    });
    return;
  }

  if (workerThreadsParentPort) {
    const wtPort = workerThreadsParentPort;
    attachComputeWorkerPort({
      postMessage: (msg) => wtPort.postMessage(msg),
      onMessage: (handler) => {
        wtPort.on('message', (data) => {
          handler(data as ComputeWorkerRequestMessage);
        });
      },
      close: () => {
        wtPort.close();
      },
    });
  }
}

bootstrapRuntimeWorkerIfHosted();
