export type LocalResource = 'download' | 'load' | 'execute';
export type LocalResourcePriority = 'foreground' | 'background';
export type LocalResourceAdmissionCode = 'sealed' | 'full' | 'duplicate';
export const LOCAL_EXECUTE_PENDING_LIMIT = 32;

export class LocalResourceAdmissionError extends Error {
  readonly retryable: boolean;

  constructor(readonly code: LocalResourceAdmissionCode) {
    super(`Local resource admission refused: ${code}`);
    this.name = 'LocalResourceAdmissionError';
    this.retryable = code === 'full';
  }
}

export interface LocalResourceRequest {
  requestId: string;
  resource: LocalResource;
  /** Supplied by trusted main callers, never taken directly from renderer input. */
  priority: LocalResourcePriority;
  signal?: AbortSignal;
}

export interface LocalResources {
  runPhysical<T>(
    request: LocalResourceRequest,
    physical: (ownedSignal: AbortSignal) => Promise<T> | T,
  ): Promise<T>;
  seal(): void;
  drain(): Promise<void>;
}

interface Item {
  priority: LocalResourcePriority;
  start(): void;
}

interface Lane {
  pending: Item[];
  running: boolean;
  foregroundStarts: number;
  cap: number;
}

/**
 * Process-local physical admission only; it grants no model/source permission.
 * Callers acquire verified artifacts -> load -> execute, and must never hold an
 * execution slot while waiting for load or another execution slot.
 *
 * The callback MUST settle only after actual physical completion/disposal/exit.
 * A promise already raced against a caller timeout cannot establish that fact.
 */
export function createLocalResources(): LocalResources {
  const lane = (cap: number): Lane => ({ pending: [], running: false, foregroundStarts: 0, cap });
  const lanes: Record<LocalResource, Lane> = {
    download: lane(4),
    load: lane(4),
    execute: lane(LOCAL_EXECUTE_PENDING_LIMIT),
  };
  // Includes queued identities; physically cancelled work remains here until settlement.
  const accepted = new Map<string, Item>();
  let sealed = false;
  let draining: Promise<void> | undefined;
  let resolveDrain: (() => void) | undefined;

  function notifyDrain(): void {
    if (accepted.size !== 0) return;
    const resolve = resolveDrain;
    draining = undefined;
    resolveDrain = undefined;
    resolve?.();
  }

  function pump(current: Lane): void {
    if (current.running || current.pending.length === 0) return;
    const foreground = current.pending.findIndex((item) => item.priority === 'foreground');
    const background = current.pending.findIndex((item) => item.priority === 'background');
    const takeBackground =
      background !== -1 && (foreground === -1 || current.foregroundStarts >= 4);
    const index = takeBackground ? background : foreground;
    const [item] = current.pending.splice(index, 1);
    current.foregroundStarts =
      takeBackground || background === -1 ? 0 : current.foregroundStarts + 1;
    current.running = true;
    item.start();
  }

  return {
    runPhysical<T>(
      { requestId, resource, priority, signal }: LocalResourceRequest,
      physical: (ownedSignal: AbortSignal) => Promise<T> | T,
    ): Promise<T> {
      if (sealed) return Promise.reject(new LocalResourceAdmissionError('sealed'));
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (accepted.has(requestId))
        return Promise.reject(new LocalResourceAdmissionError('duplicate'));
      const current = lanes[resource];
      if (current.pending.length >= current.cap)
        return Promise.reject(new LocalResourceAdmissionError('full'));

      return new Promise<T>((resolve, reject) => {
        const controller = new AbortController();
        let running = false;
        let listening = false;
        let callerSettled = false;

        function detach(): void {
          if (!listening) return;
          listening = false;
          signal?.removeEventListener('abort', onAbort);
        }

        function complete(succeeded: boolean, value: unknown): void {
          detach();
          accepted.delete(requestId);
          current.running = false;
          if (!callerSettled) {
            callerSettled = true;
            if (succeeded) resolve(value as T);
            else reject(value);
          }
          pump(current);
          notifyDrain();
        }

        function onAbort(): void {
          detach();
          callerSettled = true;
          reject(signal?.reason);
          if (running) {
            // Caller settlement is not physical settlement. Keep capacity/identity/drain.
            controller.abort(signal?.reason);
          } else {
            current.pending.splice(current.pending.indexOf(item), 1);
            accepted.delete(requestId);
            notifyDrain();
          }
        }

        const item: Item = {
          priority,
          start() {
            running = true;
            let work: Promise<T> | T;
            try {
              work = physical(controller.signal);
            } catch (error) {
              complete(false, error);
              return;
            }
            // Observe both branches even after the outer caller has cancelled.
            void Promise.resolve(work).then(
              (value) => complete(true, value),
              (error: unknown) => complete(false, error),
            );
          },
        };
        accepted.set(requestId, item);
        current.pending.push(item);
        if (signal) {
          listening = true;
          signal.addEventListener('abort', onAbort, { once: true });
        }
        pump(current);
      });
    },
    seal() {
      sealed = true;
    },
    drain() {
      if (accepted.size === 0) return Promise.resolve();
      draining ??= new Promise<void>((resolve) => {
        resolveDrain = resolve;
      });
      return draining;
    },
  };
}
