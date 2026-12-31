import {
  createSharedFlight,
  type SharedFlight,
} from '@closure/shell-core/research/searchBoostFlight';
import { randomUUID } from 'node:crypto';
import type { RetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import {
  LOCAL_EXECUTE_PENDING_LIMIT,
  LocalResourceAdmissionError,
  type LocalResources,
} from '@closure/shell-core/core/localResources';
import { verifyArtifactsForLoad } from './artifacts';
import {
  createRecipe,
  describeEmbeddingRecipe,
  normalizeVectors,
  prepareInputs,
  snapshotPreparedInputs,
  snapshotContext,
  inputFingerprint,
  MAX_RETAINED_RGB_BYTES,
  EMBEDDING_POLICY,
} from './recipe';
import {
  LocalEmbeddingError,
  type BackendSession,
  type EmbeddingBackend,
  type EmbeddingInput,
  type EmbeddingRecipe,
  type EmbeddingRequestContext,
  type EmbeddingResult,
  type LocalEmbeddingSelection,
} from './types';
import type {
  EmbeddingScope,
  GlobalEmbeddingRequestContext,
  GlobalEmbeddingResult,
  ScopedEmbeddingRequestContext,
  ScopedEmbeddingResult,
} from './types';
import { embeddingScope, embeddingScopeKey, assertEmbeddingContextCurrent } from './scope';

async function waitFor<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  release: () => void = () => {},
): Promise<T> {
  let listener: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    const result = await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        listener = () => {
          release();
          reject(signal.reason);
        };
        signal.addEventListener('abort', listener, { once: true });
        if (signal.aborted) listener();
      }),
    ]);
    signal.throwIfAborted();
    return result;
  } finally {
    if (listener) signal.removeEventListener('abort', listener);
    release();
  }
}
interface Loading {
  flight: SharedFlight<BackendSession>;
  signal: AbortSignal;
}
export interface LocalEmbeddingRuntimeOptions {
  directory: string;
  selection: LocalEmbeddingSelection;
  backend: EmbeddingBackend;
  resources: LocalResources;
  /** Tests may replace disk verification with a controlled fixture; real release uses the default. */
  verify?: typeof verifyArtifactsForLoad;
}
/** Main/utility-local lifetime owner. Inject the one existing resource owner; never create a queue here. */
export class LocalEmbeddingRuntime {
  private recipeValue: EmbeddingRecipe;
  private selectionRevision: string;
  private epoch = 1;
  private accepting = true;
  private epochController = new AbortController();
  private session?: BackendSession;
  private pendingSession?: BackendSession;
  private loading?: Loading;
  private failure?: LocalEmbeddingError;
  private processFailure?: LocalEmbeddingError;
  private readonly physical = new Set<Promise<unknown>>();
  private readonly requests = new Map<string, { scopeKey: string; controller: AbortController }>();
  private lifecycle: Promise<void> = Promise.resolve();
  private sequence = 0;
  private readonly runtimeId = randomUUID();
  private retainedRgbBytes = 0;
  private readonly options: Readonly<Required<Omit<LocalEmbeddingRuntimeOptions, 'selection'>>>;

  constructor(options: LocalEmbeddingRuntimeOptions) {
    this.recipeValue = createRecipe(options.selection);
    this.selectionRevision = options.selection.selectionRevision;
    this.options = Object.freeze({
      directory: options.directory,
      backend: Object.freeze({ load: options.backend.load.bind(options.backend) }),
      resources: Object.freeze({
        runPhysical: options.resources.runPhysical.bind(options.resources),
        seal: options.resources.seal.bind(options.resources),
        drain: options.resources.drain.bind(options.resources),
      }),
      verify: options.verify ?? verifyArtifactsForLoad,
    });
  }
  get recipe(): EmbeddingRecipe {
    return this.recipeValue;
  }
  get selection(): string {
    return this.selectionRevision;
  }
  get retainedInputBytes(): number {
    return this.retainedRgbBytes;
  }
  get descriptor() {
    return Object.freeze({
      ...describeEmbeddingRecipe(this.recipeValue),
      observedRuntime: this.session?.runtimeBuild ?? null,
    });
  }
  get identity(): {
    runtimeId: string;
    epoch: number;
    selectionRevision: string;
    recipe: EmbeddingRecipe;
  } {
    return {
      runtimeId: this.runtimeId,
      epoch: this.epoch,
      selectionRevision: this.selectionRevision,
      recipe: this.recipeValue,
    };
  }
  assertCurrent(epoch: number, selectionRevision: string): void {
    this.assertEpoch(epoch, selectionRevision);
    if (this.failure)
      throw new LocalEmbeddingError('unavailable', 'Local runtime requires explicit recovery', {
        cause: this.failure,
      });
  }
  get state(): 'unloaded' | 'loading' | 'ready' | 'failed' {
    return this.failure ? 'failed' : this.loading ? 'loading' : this.session ? 'ready' : 'unloaded';
  }
  private track<T>(work: Promise<T>): Promise<T> {
    this.physical.add(work);
    void work.then(
      () => this.physical.delete(work),
      () => this.physical.delete(work),
    );
    return work;
  }
  private recordProcessFailure(error: unknown): void {
    if (error instanceof LocalEmbeddingError && error.code === 'fresh-process-required') {
      this.processFailure = error;
      this.failure = error;
    }
  }
  private markFailure(error: unknown): void {
    this.failure =
      error instanceof LocalEmbeddingError
        ? error
        : new LocalEmbeddingError(
            'runtime-failed',
            error instanceof Error
              ? error.message
              : 'Local runtime failed with a non-Error rejection',
            { cause: error },
          );
  }
  private assertEpoch(epoch: number, revision: string): void {
    if (this.processFailure) throw this.processFailure;
    if (!this.accepting || epoch !== this.epoch || revision !== this.selectionRevision) {
      throw new LocalEmbeddingError('selection-changed', 'Local embedding selection/epoch changed');
    }
  }
  private async load(
    context: ScopedEmbeddingRequestContext,
    epoch: number,
    signal: AbortSignal,
  ): Promise<BackendSession> {
    this.assertEpoch(epoch, context.selectionRevision);
    signal.throwIfAborted();
    if (this.failure)
      throw new LocalEmbeddingError(
        'unavailable',
        'Local runtime failed; explicit reload required',
        { cause: this.failure },
      );
    if (this.session) return this.session;
    let operation = this.loading;
    if (operation?.signal.aborted) operation = undefined;
    if (!operation) {
      let sharedSignal!: AbortSignal;
      const flight = createSharedFlight<BackendSession>((controller) => {
        sharedSignal = controller.signal;
        return Promise.resolve()
          .then(() =>
            this.options.resources.runPhysical(
              {
                requestId: this.runtimeId + ':load:' + epoch + ':' + ++this.sequence,
                resource: 'load',
                priority: context.priority,
                signal: controller.signal,
              },
              (ownedSignal) =>
                this.track(
                  (async () => {
                    this.assertEpoch(epoch, context.selectionRevision);
                    if (this.failure)
                      throw new LocalEmbeddingError(
                        'unavailable',
                        'Previous local session requires recovery',
                        { cause: this.failure },
                      );
                    const verified = await this.options.verify(this.options.directory, ownedSignal);
                    await verified.assertUnchanged(ownedSignal);
                    let loaded: BackendSession;
                    try {
                      loaded = await this.options.backend.load(
                        verified.directory,
                        this.recipeValue,
                        ownedSignal,
                      );
                    } catch (error) {
                      // Record actual physical settlement, even if every caller already cancelled.
                      this.recordProcessFailure(error);
                      throw error;
                    }
                    // Keep a complete handle reachable until post-load artifacts are checked.
                    this.pendingSession = loaded;
                    try {
                      await verified.assertUnchanged(ownedSignal);
                    } catch (error) {
                      try {
                        await loaded.dispose();
                        this.pendingSession = undefined;
                      } catch (disposalError) {
                        this.markFailure(disposalError);
                        throw new LocalEmbeddingError(
                          'disposal-failed',
                          'Changed-artifact session disposal failed; handle retained',
                          { cause: disposalError },
                        );
                      }
                      throw error;
                    }
                    if (ownedSignal.aborted || epoch !== this.epoch || !this.accepting) {
                      try {
                        await loaded.dispose();
                        this.pendingSession = undefined;
                      } catch (error) {
                        this.pendingSession = loaded;
                        this.markFailure(error);
                        throw new LocalEmbeddingError(
                          'disposal-failed',
                          'Abandoned model disposal failed; retained for recovery',
                          { cause: error },
                        );
                      }
                      ownedSignal.throwIfAborted();
                      this.assertEpoch(epoch, context.selectionRevision);
                    }
                    if ('qualificationError' in loaded) throw loaded.qualificationError;
                    this.assertEpoch(epoch, context.selectionRevision);
                    ownedSignal.throwIfAborted();
                    this.session = loaded;
                    this.pendingSession = undefined;
                    return loaded;
                  })(),
                ),
            ),
          )
          .catch((error) => {
            if (
              !controller.signal.aborted &&
              epoch === this.epoch &&
              !(error instanceof LocalResourceAdmissionError)
            )
              this.markFailure(error);
            throw error;
          })
          .finally(() => {
            if (this.loading?.flight === flight) this.loading = undefined;
          });
      });
      operation = { flight, signal: sharedSignal };
      this.loading = operation;
    }
    const ticket = operation.flight.join();
    return waitFor(ticket.promise, signal, ticket.release);
  }
  private async infer(
    captured: ScopedEmbeddingRequestContext,
    epoch: number,
    recipe: EmbeddingRecipe,
    inputs: EmbeddingInput[],
    signal: AbortSignal,
    retain: () => () => void,
  ): Promise<number[][]> {
    assertEmbeddingContextCurrent(captured);
    const session = await this.load(captured, epoch, signal);
    assertEmbeddingContextCurrent(captured);
    signal.throwIfAborted();
    this.assertCurrent(epoch, captured.selectionRevision);
    return this.options.resources.runPhysical(
      {
        requestId: this.runtimeId + ':execute:' + epoch + ':' + ++this.sequence,
        resource: 'execute',
        priority: captured.priority,
        signal,
      },
      (ownedSignal) => {
        assertEmbeddingContextCurrent(captured);
        const release = retain();
        return this.track(
          (async () => {
            try {
              this.assertCurrent(epoch, captured.selectionRevision);
              const rows = await session.infer(inputs, ownedSignal);
              ownedSignal.throwIfAborted();
              this.assertCurrent(epoch, captured.selectionRevision);
              const normalized = normalizeVectors(rows, inputs.length, recipe.dimension);
              return normalized;
            } catch (error) {
              this.recordProcessFailure(error);
              const cancelled =
                ownedSignal.aborted &&
                (error === ownedSignal.reason ||
                  (error instanceof LocalEmbeddingError && error.code === 'selection-changed'));
              if (
                epoch === this.epoch &&
                !cancelled &&
                !(error instanceof LocalEmbeddingError && error.code === 'invalid-input')
              )
                this.markFailure(error);
              throw error;
            } finally {
              release();
            }
          })(),
        );
      },
    );
  }
  /** Explicit preparation uses the same verified load flight as inference, with no synthetic input. */
  async prepareLoad(context: ScopedEmbeddingRequestContext): Promise<void> {
    context.signal?.throwIfAborted();
    const captured = snapshotContext(context);
    const epoch = this.epoch;
    this.assertCurrent(epoch, captured.selectionRevision);
    const scopeKey = embeddingScopeKey(captured);
    const key = JSON.stringify([scopeKey, captured.requestId]);
    if (this.requests.has(key))
      throw new LocalEmbeddingError('invalid-input', 'Duplicate in-flight request identity');
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      this.epochController.signal,
      ...(captured.signal ? [captured.signal] : []),
    ]);
    this.requests.set(key, { scopeKey, controller });
    try {
      await this.load(captured, epoch, signal);
      assertEmbeddingContextCurrent(captured);
      signal.throwIfAborted();
      this.assertCurrent(epoch, captured.selectionRevision);
    } finally {
      if (this.requests.get(key)?.controller === controller) this.requests.delete(key);
    }
  }
  embed(
    context: EmbeddingRequestContext,
    input: readonly EmbeddingInput[],
    querySession?: RetrievalQuerySession,
  ): Promise<EmbeddingResult>;
  embed(
    context: GlobalEmbeddingRequestContext,
    input: readonly EmbeddingInput[],
    querySession?: RetrievalQuerySession,
  ): Promise<GlobalEmbeddingResult>;
  embed(
    context: ScopedEmbeddingRequestContext,
    input: readonly EmbeddingInput[],
    querySession?: RetrievalQuerySession,
  ): Promise<ScopedEmbeddingResult>;
  async embed(
    context: ScopedEmbeddingRequestContext,
    input: readonly EmbeddingInput[],
    querySession?: RetrievalQuerySession,
  ): Promise<ScopedEmbeddingResult> {
    context.signal?.throwIfAborted();
    const captured = snapshotContext(context);
    const epoch = this.epoch;
    this.assertCurrent(epoch, captured.selectionRevision);
    const recipe = this.recipeValue;
    const scope = embeddingScope(captured),
      scopeKey = embeddingScopeKey(scope);
    if (scope.namespace && querySession)
      throw new LocalEmbeddingError(
        'invalid-input',
        'Project query-session reuse cannot qualify global numeric work',
      );
    const key = JSON.stringify([scopeKey, captured.requestId]);
    if (this.requests.has(key))
      throw new LocalEmbeddingError('invalid-input', 'Duplicate active embedding request');
    // Bound interests before copying RGB batches or joining a pending load. This
    // uses the owner's existing refusal semantics without reserving an execute slot.
    if (this.requests.size >= LOCAL_EXECUTE_PENDING_LIMIT)
      throw new LocalResourceAdmissionError('full');
    const prepared = prepareInputs(input, captured);
    const rgbBytes = prepared.rgbBytes;
    if (this.retainedRgbBytes + rgbBytes > MAX_RETAINED_RGB_BYTES)
      throw new LocalResourceAdmissionError('full');
    this.retainedRgbBytes += rgbBytes;
    let references = 1;
    const releaseBytes = () => {
      if (--references === 0) this.retainedRgbBytes -= rgbBytes;
    };
    const retain = () => {
      ++references;
      return releaseBytes;
    };
    let inputs: EmbeddingInput[];
    try {
      inputs = snapshotPreparedInputs(prepared.inputs);
    } catch (error) {
      releaseBytes();
      throw error;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      this.epochController.signal,
      ...(captured.signal ? [captured.signal] : []),
    ]);
    this.requests.set(key, { scopeKey, controller });
    const operation = (async () => {
      try {
        let vectors: number[][];
        if (
          querySession &&
          scope.projectId !== undefined &&
          inputs.length === 1 &&
          inputs[0].kind === 'query'
        ) {
          const vector = await querySession.embedLocal(
            {
              projectId: scope.projectId,
              logicalQueryId: captured.logicalQueryId,
              inputFingerprint: inputFingerprint(inputs),
              modelFingerprint: JSON.stringify([this.runtimeId, recipe.id, epoch]),
              modelRevision: recipe.revision,
              recipe: recipe.id,
              modality: inputs[0].kind,
              preprocessing: EMBEDDING_POLICY.queryPrefix,
            },
            async (sharedSignal) => {
              const rows = await this.infer(
                captured,
                epoch,
                recipe,
                inputs,
                AbortSignal.any([sharedSignal, this.epochController.signal]),
                retain,
              );
              return rows[0];
            },
            signal,
          );
          vectors = [vector];
        } else vectors = await this.infer(captured, epoch, recipe, inputs, signal, retain);
        signal.throwIfAborted();
        assertEmbeddingContextCurrent(captured);
        this.assertCurrent(epoch, captured.selectionRevision);
        return {
          ...scope,
          requestId: captured.requestId,
          indexGeneration: captured.indexGeneration,
          selectionRevision: captured.selectionRevision,
          epoch,
          recipe,
          inputs: inputs.map((item) =>
            item.kind === 'query' || item.kind === 'document'
              ? { kind: item.kind }
              : { kind: item.kind, source: item.source },
          ),
          vectors,
          usage: { kind: 'local' as const, providerTokens: 'unknown' as const },
        };
      } finally {
        if (this.requests.get(key)?.controller === controller) this.requests.delete(key);
        releaseBytes();
      }
    })();
    return waitFor(operation, signal, () => {
      if (this.requests.get(key)?.controller === controller) this.requests.delete(key);
    });
  }
  cancelProject(projectId: string, reason: unknown = new Error('project-closed')): void {
    this.cancelScope({ projectId }, reason);
  }
  cancelScope(scope: EmbeddingScope, reason: unknown = new Error('embedding-scope-closed')): void {
    const key = embeddingScopeKey(scope);
    for (const request of this.requests.values())
      if (request.scopeKey === key) request.controller.abort(reason);
  }
  unload(): Promise<void> {
    return this.transition();
  }
  select(selection: LocalEmbeddingSelection): Promise<void> {
    const recipe = createRecipe(selection);
    return this.transition({ recipe, revision: selection.selectionRevision });
  }
  private transition(next?: { recipe: EmbeddingRecipe; revision: string }): Promise<void> {
    const change = this.lifecycle.then(async () => {
      this.accepting = false;
      ++this.epoch;
      this.epochController.abort(
        new LocalEmbeddingError('selection-changed', 'Local model unloaded/reselected'),
      );
      for (const request of this.requests.values())
        request.controller.abort(this.epochController.signal.reason);
      // Physical callbacks, including aborted outer waits, stay tracked until actual settlement.
      while (this.physical.size) await Promise.allSettled([...this.physical]);
      const retiring = this.session ?? this.pendingSession;
      if (retiring) {
        try {
          await this.options.resources.runPhysical(
            {
              requestId: this.runtimeId + ':dispose:' + this.epoch + ':' + ++this.sequence,
              resource: 'load',
              priority: 'foreground',
            },
            () => this.track(retiring.dispose()),
          );
          this.session = undefined;
          this.pendingSession = undefined;
        } catch (error) {
          this.markFailure(error);
          throw new LocalEmbeddingError(
            'disposal-failed',
            'Disposal failed; session retained for explicit retry',
            { cause: error },
          );
        }
      }
      this.loading = undefined;
      if (this.processFailure) throw this.processFailure;
      this.failure = undefined;
      if (next) {
        this.recipeValue = next.recipe;
        this.selectionRevision = next.revision;
        this.epochController = new AbortController();
        this.accepting = true;
      }
    });
    this.lifecycle = change.catch(() => {});
    return change;
  }
}
