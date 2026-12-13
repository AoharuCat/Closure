import { LocalEmbeddingError } from '../types';

/** Lifecycle facts only. Transport-specific acknowledgements stay in each broker. */
export interface ResidencyBroker {
  readonly settled: boolean;
  readonly evidence: Readonly<{
    state: 'active' | 'stopping' | 'failed' | 'exited';
    accepting: boolean;
    exit: Readonly<{ code: number | null; signal: string | null }> | null;
  }>;
  stopAdmission(): void;
  normalShutdown(): Promise<void>;
  retireFailed(): Promise<unknown>;
}
export interface Residency {
  readonly broker: ResidencyBroker;
  /** Stop logical admission/unload; existing runtime retains its own physical promises. */
  unload(): Promise<void>;
  shutdown?(): Promise<void>;
}
interface Opening<T> {
  controller: AbortController;
  residency?: T;
  retirement?: Promise<void>;
  done: Promise<void>;
  finish(): void;
}
/** A replacement is created only after the previous exact worker has positively exited. */
export class ResidencyOwner<T extends Residency> {
  private epoch = 0;
  private current: T | undefined;
  private changing: 'opening' | 'shutdown' | 'retiring' | null = null;
  private opening: Opening<T> | undefined;
  private closing: { current: T; unloading: Promise<void>; retirement?: Promise<void> } | undefined;
  constructor(
    private readonly create: (
      epoch: number,
      retain: (residency: T) => void,
      signal: AbortSignal,
    ) => Promise<T>,
  ) {}
  get residency(): T | undefined {
    return this.current;
  }
  async open(): Promise<T> {
    if (this.changing || (this.current && !this.current.broker.settled)) {
      throw new LocalEmbeddingError('unavailable', 'Existing process ownership has not settled');
    }
    if (this.epoch === Number.MAX_SAFE_INTEGER)
      throw new LocalEmbeddingError('unavailable', 'Residency epochs exhausted');
    this.changing = 'opening';
    let finish!: () => void;
    const attempt: Opening<T> = {
      controller: new AbortController(),
      done: new Promise<void>((resolve) => {
        finish = resolve;
      }),
      finish: () => finish(),
    };
    this.opening = attempt;
    try {
      const next = await this.create(
        ++this.epoch,
        (residency) => {
          if (attempt.residency)
            throw new LocalEmbeddingError(
              'unavailable',
              'Opening already retained its owned handle',
            );
          attempt.residency = residency;
          this.current = residency;
          if (attempt.controller.signal.aborted) {
            attempt.retirement = this.retire(residency);
            attempt.controller.signal.throwIfAborted();
          }
        },
        attempt.controller.signal,
      );
      if (
        attempt.controller.signal.aborted ||
        attempt.residency !== next ||
        next.broker.evidence.exit ||
        !next.broker.evidence.accepting ||
        next.broker.evidence.state !== 'active'
      ) {
        if (attempt.residency) await (attempt.retirement ??= this.retire(attempt.residency));
        throw new LocalEmbeddingError('fresh-process-required', 'Opening lost its owned residency');
      }
      return next;
    } catch (error) {
      if (attempt.controller.signal.aborted && attempt.residency)
        await (attempt.retirement ??= this.retire(attempt.residency));
      throw error;
    } finally {
      this.opening = undefined;
      attempt.finish();
      if (this.changing === 'opening') this.changing = null;
    }
  }
  async shutdown(): Promise<void> {
    if (this.changing || !this.current)
      throw new LocalEmbeddingError('unavailable', 'No stable residency');
    this.changing = 'shutdown';
    const current = this.current;
    current.broker.stopAdmission();
    const operation = {
      current,
      unloading: Promise.resolve().then(() => current.unload()),
      retirement: undefined as Promise<void> | undefined,
    };
    this.closing = operation;
    try {
      await operation.unloading;
      await (current.shutdown?.() ?? current.broker.normalShutdown());
    } catch (error) {
      await (operation.retirement ??= this.retire(current, operation.unloading));
      throw error;
    } finally {
      if (operation.retirement) await operation.retirement;
      if (this.closing === operation) {
        this.closing = undefined;
        this.changing = null;
      }
    }
  }
  async retireFailed(): Promise<void> {
    if (this.closing) {
      const operation = this.closing;
      this.changing = 'retiring';
      await (operation.retirement ??= this.retire(operation.current, operation.unloading));
      return;
    }
    if (this.changing === 'opening' && this.opening) {
      const attempt = this.opening;
      this.changing = 'retiring';
      attempt.controller.abort(
        new LocalEmbeddingError('fresh-process-required', 'Opening was retired'),
      );
      if (attempt.residency) attempt.retirement ??= this.retire(attempt.residency);
      try {
        await attempt.done;
        await attempt.retirement;
      } finally {
        this.changing = null;
      }
      return;
    }
    if (this.changing || !this.current)
      throw new LocalEmbeddingError('unavailable', 'No owned residency');
    this.changing = 'retiring';
    try {
      await this.retire(this.current);
    } finally {
      this.changing = null;
    }
  }
  private async retire(
    current: T,
    unloading = Promise.resolve().then(() => current.unload()),
  ): Promise<void> {
    // unload may wait for a missing physical ack; retirement releases it only upon actual exit.
    const settlement = Promise.allSettled([unloading, current.broker.retireFailed()]);
    const outcomes = await settlement;
    if (outcomes[1].status !== 'fulfilled' || !current.broker.settled) {
      throw new LocalEmbeddingError(
        'fresh-process-required',
        'Owned retirement exit remains unobserved',
      );
    }
    // A latched old runtime is deliberately never reset or reused, even if unload rejects.
  }
}
