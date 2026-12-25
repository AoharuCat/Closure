import { randomUUID } from 'node:crypto';
import { LOCAL_EXECUTE_PENDING_LIMIT } from '@closure/shell-core/core/localResources';
import { MAX_RETAINED_RGB_BYTES } from '../recipe';
import { LocalEmbeddingError } from '../types';
import { GTE_GRAPH_BYTES } from './rerankProxy';
import {
  PROTOCOL,
  observation,
  record,
  route,
  routeOf,
  sameRoute,
  type ExitEvidence,
  type NeverStartedEvidence,
  type OwnedTermination,
  type Operation,
  type OwnedTransport,
  type ReplyMessage,
  type TransportEvent,
  type WorkMessage,
} from './protocol';

export interface PhysicalObservation {
  onDispatch?(): void;
  onReturned?(count: number): void;
}

interface Pending {
  message: WorkMessage;
  bytes: number;
  exitRequired?: boolean;
  observation?: { dispatched: boolean; returned?: number; callbacks?: PhysicalObservation };
  resolve(value: unknown): void;
  reject(error: unknown): void;
  detach(): void;
}
const ERROR_CODES = [
  'unavailable',
  'selection-changed',
  'invalid-input',
  'invalid-vector',
  'artifact-invalid',
  'runtime-failed',
  'disposal-failed',
  'fresh-process-required',
] as const;
export interface OwnerEvidence {
  session: string;
  epoch: number;
  state: 'active' | 'stopping' | 'failed' | 'exited';
  accepting: boolean;
  inflight: number;
  retainedBytes: number;
  retirement: 'normal-shutdown' | 'owned-failure-retirement' | null;
  exit: Readonly<ExitEvidence> | null;
  neverStarted: Readonly<NeverStartedEvidence> | null;
  failure: string | null;
}
/** No queue: callers already hold the existing LocalResources physical callback. */
export class RuntimeBroker {
  readonly session = randomUUID();
  private sequence = 0;
  private state: OwnerEvidence['state'] = 'active';
  private accepting = true;
  private readonly pending = new Map<number, Pending>();
  private retainedBytes = 0;
  // The frozen GTE backend can retain its graph buffer for the session lifetime.
  // This single fixed model lease is separate from the unchanged RGB/input budget.
  private rerankGraphBytes = 0;
  private failure: LocalEmbeddingError | undefined;
  private retirement: OwnerEvidence['retirement'] = null;
  private exit: Readonly<ExitEvidence> | null = null;
  private neverStarted: Readonly<NeverStartedEvidence> | null = null;
  private readonly exited: Promise<OwnedTermination>;
  private resolveInvalidated!: () => void;
  private readonly invalidated = new Promise<void>((resolve) => {
    this.resolveInvalidated = resolve;
  });
  private resolveExit!: (value: OwnedTermination) => void;
  private shutdown: Promise<void> | undefined;
  private shutdownMessage: WorkMessage | undefined;
  private committedExit = false;
  private detach: () => void = () => {};

  constructor(
    private readonly transport: OwnedTransport,
    readonly epoch: number,
  ) {
    if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error('Invalid owner epoch');
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
    this.detach = transport.listen((event) => this.receive(event));
  }
  get evidence(): Readonly<OwnerEvidence> {
    return Object.freeze({
      session: this.session,
      epoch: this.epoch,
      state: this.state,
      accepting: this.accepting,
      inflight: this.pending.size,
      retainedBytes: this.retainedBytes,
      retirement: this.retirement,
      exit: this.exit,
      neverStarted: this.neverStarted,
      failure: this.failure?.message ?? null,
    });
  }
  get settled(): boolean {
    return this.exit !== null || this.neverStarted !== null;
  }
  /** Logical facade invalidation only. This is deliberately NOT native settlement/exit evidence. */
  get whenInvalidated(): Promise<void> {
    return this.invalidated;
  }
  private fail(error: unknown): void {
    if (this.settled) return;
    this.failure ??=
      error instanceof LocalEmbeddingError
        ? error
        : new LocalEmbeddingError('fresh-process-required', 'Owned worker IPC is uncertain', {
            cause: error,
          });
    this.state = 'failed';
    this.accepting = false;
    this.resolveInvalidated();
    // Unknown physical outcomes stay registered until a valid settlement or actual exit.
    if (
      [...this.pending.values()].some((p) => p.message.operation.startsWith('rerank-')) &&
      this.retirement !== 'owned-failure-retirement'
    ) {
      this.retirement = 'owned-failure-retirement';
      for (const pending of this.pending.values())
        if (pending.message.operation.startsWith('rerank-')) pending.exitRequired = true;
      try {
        this.transport.retire();
      } catch (error) {
        this.fail(error);
      }
    }
  }
  private receive(event: TransportEvent): void {
    if (this.settled) return;
    if (event.kind === 'never-started') {
      this.fail(
        new LocalEmbeddingError(
          'fresh-process-required',
          'Owned process creation failed; handle positively closed without spawn',
        ),
      );
      this.neverStarted = Object.freeze({ ...event.evidence });
      for (const pending of this.pending.values()) {
        pending.detach();
        pending.reject(this.failure);
      }
      this.pending.clear();
      this.retainedBytes = 0;
      this.rerankGraphBytes = 0;
      this.detach();
      this.resolveExit(this.neverStarted);
      return;
    }
    if (event.kind === 'exit') {
      if (this.exit) return;
      if (
        this.retirement !== 'normal-shutdown' ||
        !this.committedExit ||
        this.pending.size !== 0 ||
        event.evidence.code !== 0 ||
        event.evidence.signal !== null
      ) {
        this.fail(
          new LocalEmbeddingError(
            'fresh-process-required',
            'Owned worker exited outside acknowledged clean shutdown',
          ),
        );
      }
      this.exit = Object.freeze({ ...event.evidence });
      this.state = 'exited';
      this.accepting = false;
      for (const pending of this.pending.values()) {
        pending.detach();
        pending.reject(
          pending.exitRequired
            ? this.failure
            : new LocalEmbeddingError(
                'fresh-process-required',
                'Owned worker exited before physical acknowledgment',
                { cause: this.failure },
              ),
        );
      }
      this.pending.clear();
      this.retainedBytes = 0;
      this.rerankGraphBytes = 0;
      this.detach();
      this.resolveExit(this.exit);
      return;
    }
    if (this.exit) return;
    if (event.kind === 'disconnect') {
      if (this.state !== 'stopping' || this.pending.size !== 0)
        this.fail(new Error('IPC disconnected before normal shutdown settlement'));
      return;
    }
    if (event.kind === 'error') {
      this.fail(event.error);
      return;
    }
    const value = event.value;
    if (observation(value)) {
      const pending = this.pending.get(value.physical);
      if (!pending || !sameRoute(pending.message, value) || !pending.observation) {
        this.fail(new Error('Old, unknown or misrouted worker observation'));
        return;
      }
      if (value.observation === 'rerank-score-dispatch') {
        if (pending.observation.dispatched || pending.observation.returned !== undefined) {
          this.fail(new Error('Duplicate or out-of-order native dispatch observation'));
          return;
        }
        pending.observation.dispatched = true;
        try {
          pending.observation.callbacks?.onDispatch?.();
        } catch (error) {
          this.fail(error);
        }
        return;
      }
      if (!pending.observation.dispatched || pending.observation.returned !== undefined) {
        this.fail(new Error('Duplicate or out-of-order native return observation'));
        return;
      }
      pending.observation.returned = value.count;
      try {
        pending.observation.callbacks?.onReturned?.(value.count);
      } catch (error) {
        this.fail(error);
      }
      return;
    }
    if (
      !route(value) ||
      value.kind !== 'settled' ||
      !record(value.outcome) ||
      typeof value.outcome.ok !== 'boolean' ||
      (value.outcome.ok
        ? !Object.hasOwn(value.outcome, 'value')
        : typeof value.outcome.message !== 'string' ||
          !ERROR_CODES.includes(value.outcome.code as (typeof ERROR_CODES)[number]))
    ) {
      this.fail(new Error('Malformed worker acknowledgment'));
      return;
    }
    const pending = this.pending.get(value.physical);
    if (!pending || !sameRoute(pending.message, value)) {
      this.fail(new Error('Old, duplicate, unknown or misrouted worker acknowledgment'));
      return;
    }
    const outcome = (value as unknown as ReplyMessage).outcome;
    if (pending.exitRequired) {
      this.fail(new Error('Uncertain native construction requires actual exit'));
      return;
    }
    if (
      outcome.ok &&
      pending.message.operation === 'rerank-score' &&
      (!pending.observation?.dispatched ||
        pending.observation.returned === undefined ||
        !Array.isArray(outcome.value) ||
        pending.observation.returned !== outcome.value.length)
    ) {
      this.fail(new Error('Rerank score lacks correlated dispatch/return observations'));
      return;
    }
    if (
      !outcome.ok &&
      (outcome.code === 'fresh-process-required' ||
        outcome.code === 'disposal-failed' ||
        pending.message.operation === 'initialize')
    ) {
      // A rejected composite/native import may still be constructing unreachable resources.
      // Its physical slot, promise and bytes remain held until this exact handle exits.
      const code = ERROR_CODES.find((item) => item === outcome.code) ?? 'fresh-process-required';
      this.fail(new LocalEmbeddingError(code, outcome.message));
      pending.exitRequired = true;
      void this.retireFailed();
      return;
    }
    this.pending.delete(value.physical);
    this.retainedBytes -= pending.bytes;
    pending.detach();
    if (
      (!outcome.ok && pending.message.operation === 'rerank-load') ||
      (outcome.ok && ['rerank-dispose', 'shutdown'].includes(pending.message.operation))
    ) {
      this.retainedBytes -= this.rerankGraphBytes;
      this.rerankGraphBytes = 0;
    }
    if (this.failure) pending.reject(this.failure);
    else if (outcome.ok) pending.resolve(outcome.value);
    else {
      const code = ERROR_CODES.find((item) => item === outcome.code) ?? 'fresh-process-required';
      const error = new LocalEmbeddingError(code, outcome.message);
      if (code === 'fresh-process-required' || code === 'disposal-failed') this.fail(error);
      pending.reject(error);
    }
  }
  invalidate(error: unknown): void {
    this.fail(error);
  }
  stopAdmission(): void {
    this.accepting = false;
    this.resolveInvalidated();
  }
  request(
    operation: Operation,
    payload: unknown,
    signal?: AbortSignal,
    bytes = 0,
    observed?: PhysicalObservation,
  ): Promise<unknown> {
    return this.dispatch(operation, payload, signal, bytes, false, observed);
  }
  private dispatch(
    operation: Operation,
    payload: unknown,
    signal: AbortSignal | undefined,
    bytes: number,
    stopping: boolean,
    observed?: PhysicalObservation,
  ): Promise<unknown> {
    if (
      (!stopping &&
        (this.state !== 'active' ||
          (!this.accepting && operation !== 'dispose' && operation !== 'rerank-dispose'))) ||
      (stopping && this.state !== 'stopping')
    ) {
      return Promise.reject(
        this.failure ?? new LocalEmbeddingError('unavailable', 'Owner no longer admits work'),
      );
    }
    if (signal?.aborted) return Promise.reject(signal.reason);
    const graph = operation === 'rerank-load';
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      this.pending.size >= LOCAL_EXECUTE_PENDING_LIMIT ||
      (graph
        ? bytes !== GTE_GRAPH_BYTES || this.rerankGraphBytes !== 0
        : bytes > MAX_RETAINED_RGB_BYTES - (this.retainedBytes - this.rerankGraphBytes)) ||
      this.sequence === Number.MAX_SAFE_INTEGER
    ) {
      return Promise.reject(
        new LocalEmbeddingError('invalid-input', 'Bounded physical operation admission refused'),
      );
    }
    const message: WorkMessage = {
      protocol: PROTOCOL,
      kind: 'request',
      session: this.session,
      epoch: this.epoch,
      physical: ++this.sequence,
      operation,
      payload,
    };
    if (operation === 'shutdown') this.shutdownMessage = message;
    return new Promise((resolve, reject) => {
      const cancel = () => {
        if (operation.startsWith('rerank-')) {
          pending.exitRequired = true;
          void this.retireFailed(); // A kill return or late ack cannot settle uncertain GTE work.
        }
        try {
          this.transport.send({ ...routeOf(message), kind: 'cancel' });
        } catch (error) {
          this.fail(error);
        }
      };
      const pending: Pending = {
        message,
        resolve,
        reject,
        bytes: graph ? 0 : bytes,
        ...(operation === 'rerank-score'
          ? { observation: { dispatched: false, callbacks: observed } }
          : {}),
        detach: () => signal?.removeEventListener('abort', cancel),
      };
      this.pending.set(message.physical, pending);
      this.retainedBytes += bytes;
      if (graph) this.rerankGraphBytes = bytes;
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        this.transport.send(message);
      } catch (error) {
        this.fail(error);
      }
      if (signal?.aborted) cancel();
    });
  }
  normalShutdown(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    if (this.state !== 'active' || this.pending.size !== 0) {
      return Promise.reject(
        new LocalEmbeddingError(
          'unavailable',
          'Shutdown requires settled work and a healthy owner',
        ),
      );
    }
    this.state = 'stopping';
    this.accepting = false;
    this.retirement = 'normal-shutdown';
    this.resolveInvalidated();
    this.shutdown = (async () => {
      await this.dispatch('shutdown', null, undefined, 0, true);
      if (!this.failure && !this.exit && this.shutdownMessage) {
        this.committedExit = true;
        try {
          this.transport.send({ ...routeOf(this.shutdownMessage), kind: 'commit-exit' });
        } catch (error) {
          this.fail(error);
          void this.retireFailed();
        }
      }
      const exit = await this.exited;
      if (!('code' in exit) || exit.code !== 0 || exit.signal !== null || this.failure) {
        throw (
          this.failure ??
          new LocalEmbeddingError('fresh-process-required', 'Normal shutdown did not exit cleanly')
        );
      }
    })();
    return this.shutdown;
  }
  /** Product-declared failure retirement acts only on this instance's created handle. */
  retireFailed(): Promise<OwnedTermination> {
    if (this.settled) return this.exited;
    this.fail(
      new LocalEmbeddingError('fresh-process-required', 'Explicit owned failure retirement'),
    );
    if (this.retirement !== 'owned-failure-retirement') {
      this.retirement = 'owned-failure-retirement';
      try {
        this.transport.retire();
      } catch (error) {
        this.fail(error);
      }
    }
    return this.exited;
  }
}
