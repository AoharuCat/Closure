import path from 'node:path';
import {
  LocalResourceAdmissionError,
  LOCAL_EXECUTE_PENDING_LIMIT,
  type LocalResources,
} from '@closure/shell-core/core/localResources';
import type { RetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import { LocalEmbeddingRuntime } from '../runtime';
import { LocalEmbeddingProvider } from '../provider';
import {
  createRecipe,
  snapshotContext,
  prepareInputs,
  MAX_RETAINED_RGB_BYTES,
  MAX_RGB_PIXELS,
} from '../recipe';
import {
  LocalEmbeddingError,
  MAX_IMAGE_ASSET_BYTES,
  type DecodedImageLease,
  type EmbeddingBackend,
  type EmbeddingDimension,
  type EmbeddingInput,
  type EmbeddingRequestContext,
  type RuntimeBuild,
} from '../types';
import type {
  EmbeddingResult,
  EmbeddingScope,
  GlobalEmbeddingRequestContext,
  GlobalEmbeddingResult,
  ScopedEmbeddingRequestContext,
  ScopedEmbeddingResult,
} from '../types';
import { embeddingScopeKey, assertEmbeddingContextCurrent } from '../scope';
import { admitEmbeddingRuntime, admitOrtComponent } from './admission';
import { RuntimeBroker } from './broker';
import { createRerankProxy } from './rerankProxy';
import type { LocalRerankBackend } from '@closure/shell-core/model/localReranker/types';
import { ResidencyOwner } from './lifecycle';
import { record } from './protocol';
import { resolveEmbeddingRuntimeRoot } from './runtimeRootResolver';
import {
  createElectronEmbeddingTransport,
  createNodeComponentTransport,
  type InjectedWorkerResources,
  type UtilityLauncher,
} from './transports';

export interface EmbeddingResidency {
  readonly broker: RuntimeBroker;
  readonly runtime: Readonly<
    Pick<LocalEmbeddingRuntime, 'identity' | 'descriptor' | 'retainedInputBytes'>
  > & { readonly state: LocalEmbeddingRuntime['state'] | 'retiring' };
  readonly provider: Pick<LocalEmbeddingProvider, 'descriptor' | 'embed'>;
  readonly rerankBackend: LocalRerankBackend;
  load(context: ScopedEmbeddingRequestContext): Promise<void>;
  decodeImage(
    context: ScopedEmbeddingRequestContext,
    bytes: Uint8Array,
  ): Promise<DecodedImageLease>;
  cancelProject(projectId: string, reason?: unknown): void;
  cancelScope(scope: EmbeddingScope, reason?: unknown): void;
  unload(): Promise<void>;
  shutdown(): Promise<void>;
}
export interface TrustedEmbeddingOwnerOptions extends InjectedWorkerResources {
  utility: UtilityLauncher;
  resources: LocalResources;
  dimension: EmbeddingDimension;
  selectionRevision: string;
}
function backendProxy(broker: RuntimeBroker, modelDirectory: string): EmbeddingBackend {
  return {
    async load(directory, recipe, signal) {
      if (!path.isAbsolute(directory) || directory !== modelDirectory)
        throw new LocalEmbeddingError(
          'artifact-invalid',
          'Verified model root differs from trusted root',
        );
      const loaded = await broker.request('load', { directory, recipe }, signal);
      if (!record(loaded) || !record(loaded.runtimeBuild)) {
        const error = new LocalEmbeddingError(
          'fresh-process-required',
          'Malformed worker load settlement',
        );
        broker.invalidate(error);
        throw error;
      }
      return {
        runtimeBuild: Object.freeze({
          ...loaded.runtimeBuild,
        }) as unknown as Readonly<RuntimeBuild>,
        ...('qualificationError' in loaded
          ? {
              qualificationError: new LocalEmbeddingError(
                'unavailable',
                'Worker session qualification failed',
              ),
            }
          : {}),
        async infer(inputs, ownedSignal) {
          const bytes = inputs.reduce(
            (sum, input) => sum + ('rgb' in input ? input.rgb.byteLength : 0),
            0,
          );
          const rows = await broker.request('infer', inputs, ownedSignal, bytes);
          if (!Array.isArray(rows))
            throw new LocalEmbeddingError('invalid-vector', 'Malformed worker vectors');
          return rows as number[][];
        },
        async dispose() {
          await broker.request('dispose', null);
        },
      };
    },
  };
}
/** Trusted shell only: no renderer importer, digest, model resolver or runtime selection callback. */
export function createTrustedEmbeddingOwner(
  options: TrustedEmbeddingOwnerOptions,
): ResidencyOwner<EmbeddingResidency> {
  const resources = Object.freeze({
    runPhysical: options.resources.runPhysical.bind(options.resources),
    seal: options.resources.seal.bind(options.resources),
    drain: options.resources.drain.bind(options.resources),
  });
  const trusted = Object.freeze({ ...options, resources, ...canonicalPaths(options) });
  return new ResidencyOwner(async (epoch, retain, openingSignal) => {
    // Closed unavailable catalog refuses before process creation, import or partial model construction.
    let candidateRuntimeDirectory = trusted.runtimeDirectory;
    let runtimeRootSource = trusted.runtimeRootSource;
    if (trusted.userDataRoot) {
      const resolvedRoot = await resolveEmbeddingRuntimeRoot({
        bundledRoot: trusted.runtimeDirectory,
        userDataRoot: trusted.userDataRoot,
        mode: 'embedding',
      });
      if (resolvedRoot) {
        candidateRuntimeDirectory = resolvedRoot.directory;
        runtimeRootSource = resolvedRoot.source;
      }
    }
    const admission = await admitEmbeddingRuntime(candidateRuntimeDirectory, openingSignal);
    openingSignal.throwIfAborted();
    const selection = {
      mode: 'local' as const,
      dimension: trusted.dimension,
      selectionRevision: trusted.selectionRevision,
      build: admission.build,
    };
    createRecipe(selection); // Validate selection before creating any physical process.
    const broker = new RuntimeBroker(
      createElectronEmbeddingTransport(trusted.utility, {
        ...trusted,
        runtimeDirectory: admission.directory,
        ...(runtimeRootSource ? { runtimeRootSource } : {}),
      }),
      epoch,
    );
    const runtime = new LocalEmbeddingRuntime({
      directory: trusted.modelDirectory,
      resources: trusted.resources,
      selection,
      backend: backendProxy(broker, trusted.modelDirectory),
    });
    const base = new LocalEmbeddingProvider(runtime);
    const decodes = new Map<
      string,
      { scopeKey: string; controller: AbortController; settled: Promise<void>; finish(): void }
    >();
    let decodeBytes = 0,
      decodeReserved = 0;
    let initialized = false;
    const valid = () =>
      initialized && broker.evidence.state === 'active' && broker.evidence.accepting;
    const rerank = createRerankProxy(broker, valid);
    const inspection: EmbeddingResidency['runtime'] = Object.freeze({
      get identity() {
        return runtime.identity;
      },
      get state() {
        return valid()
          ? runtime.state
          : broker.evidence.failure || broker.evidence.exit
            ? ('failed' as const)
            : ('retiring' as const);
      },
      get retainedInputBytes() {
        return runtime.retainedInputBytes + decodeBytes;
      },
      get descriptor() {
        return Object.freeze({
          ...runtime.descriptor,
          observedRuntime:
            valid() && runtime.state === 'ready' ? runtime.descriptor.observedRuntime : null,
        });
      },
    });
    function embed(
      context: EmbeddingRequestContext,
      inputs: readonly EmbeddingInput[],
      querySession?: RetrievalQuerySession,
    ): Promise<EmbeddingResult>;
    function embed(
      context: GlobalEmbeddingRequestContext,
      inputs: readonly EmbeddingInput[],
      querySession?: RetrievalQuerySession,
    ): Promise<GlobalEmbeddingResult>;
    function embed(
      context: ScopedEmbeddingRequestContext,
      inputs: readonly EmbeddingInput[],
      querySession?: RetrievalQuerySession,
    ): Promise<ScopedEmbeddingResult>;
    async function embed(
      context: ScopedEmbeddingRequestContext,
      inputs: readonly EmbeddingInput[],
      querySession?: RetrievalQuerySession,
    ): Promise<ScopedEmbeddingResult> {
      const captured = snapshotContext(context);
      if (!valid())
        return Promise.reject(
          new LocalEmbeddingError(
            broker.evidence.failure ? 'fresh-process-required' : 'unavailable',
            'Owned residency stopped logical admission',
          ),
        );
      const rgbBytes = prepareInputs(inputs, captured).rgbBytes;
      if (runtime.retainedInputBytes + decodeReserved + rgbBytes > MAX_RETAINED_RGB_BYTES)
        throw new LocalResourceAdmissionError('full');
      const result = await base.embed(captured, inputs, querySession);
      assertEmbeddingContextCurrent(captured);
      if (!valid())
        throw new LocalEmbeddingError(
          broker.evidence.failure ? 'fresh-process-required' : 'unavailable',
          'Owned residency changed before result delivery',
        );
      return result;
    }
    const provider: Pick<LocalEmbeddingProvider, 'descriptor' | 'embed'> = {
      get descriptor() {
        return inspection.descriptor;
      },
      embed,
    };
    const residency: EmbeddingResidency = {
      broker,
      runtime: inspection,
      provider,
      rerankBackend: rerank.backend,
      async decodeImage(context, bytes) {
        const captured = snapshotContext(context);
        if (!valid())
          throw new LocalEmbeddingError(
            broker.evidence.failure ? 'fresh-process-required' : 'unavailable',
            'Owned residency stopped logical admission',
          );
        captured.signal?.throwIfAborted();
        if (captured.selectionRevision !== trusted.selectionRevision)
          throw new LocalEmbeddingError('selection-changed', 'Decoder selection changed');
        const scopeKey = embeddingScopeKey(captured);
        const key = JSON.stringify([scopeKey, captured.requestId]);
        if (
          !(bytes instanceof Uint8Array) ||
          bytes.byteLength < 1 ||
          bytes.byteLength > MAX_IMAGE_ASSET_BYTES ||
          decodes.has(key)
        ) {
          throw new LocalEmbeddingError(
            'invalid-input',
            'Invalid encoded bytes or duplicate decoder request',
          );
        }
        const byteLength = bytes.byteLength;
        let reserved = byteLength + MAX_RGB_PIXELS * 3;
        let retainedBytes = byteLength;
        if (
          decodes.size >= LOCAL_EXECUTE_PENDING_LIMIT ||
          runtime.retainedInputBytes + decodeReserved + reserved > MAX_RETAINED_RGB_BYTES
        )
          throw new LocalResourceAdmissionError('full');
        const controller = new AbortController();
        const signal = AbortSignal.any([
          controller.signal,
          ...(captured.signal ? [captured.signal] : []),
        ]);
        let finish!: () => void;
        const retained = {
          scopeKey,
          controller,
          settled: new Promise<void>((resolve) => {
            finish = resolve;
          }),
          finish: () => finish(),
        };
        decodeReserved += reserved;
        decodeBytes += byteLength;
        decodes.set(key, retained);
        let released = false,
          entered = false;
        let lease: DecodedImageLease | undefined;
        const release = () => {
          if (released) return;
          released = true;
          decodeReserved -= reserved;
          decodeBytes -= retainedBytes;
          decodes.delete(key);
          retained.finish();
        };
        try {
          const encoded = new Uint8Array(bytes);
          const decoded = await resources.runPhysical(
            {
              requestId: broker.session + ':decode:' + key,
              resource: 'execute',
              priority: captured.priority,
              signal,
            },
            (ownedSignal) => {
              entered = true;
              return (async () => {
                try {
                  ownedSignal.throwIfAborted();
                  assertEmbeddingContextCurrent(captured);
                  if (!valid())
                    throw new LocalEmbeddingError(
                      'unavailable',
                      'Decoder residency changed before dispatch',
                    );
                  // Reserve encoded plus maximum RGB reply bytes until the physical ack or exact owned exit.
                  const result = await broker.request(
                    'decode-image',
                    encoded,
                    ownedSignal,
                    reserved,
                  );
                  assertEmbeddingContextCurrent(captured);
                  ownedSignal.throwIfAborted();
                  if (!valid())
                    throw new LocalEmbeddingError(
                      broker.evidence.failure ? 'fresh-process-required' : 'unavailable',
                      'Decoder residency changed before delivery',
                    );
                  if (
                    !record(result) ||
                    !Number.isSafeInteger(result.width) ||
                    !Number.isSafeInteger(result.height) ||
                    (result.width as number) <= 0 ||
                    (result.height as number) <= 0 ||
                    (result.width as number) * (result.height as number) > MAX_RGB_PIXELS ||
                    !(result.rgb instanceof Uint8Array) ||
                    result.rgb.byteLength !==
                      (result.width as number) * (result.height as number) * 3
                  ) {
                    const error = new LocalEmbeddingError(
                      'fresh-process-required',
                      'Malformed worker decoded image settlement',
                    );
                    broker.invalidate(error);
                    throw error;
                  }
                  // Native work settled. Transfer the reservation to the delivered RGB;
                  // store/publication awaits still belong to this same residency budget.
                  decodeReserved += result.rgb.byteLength - reserved;
                  decodeBytes += result.rgb.byteLength - retainedBytes;
                  reserved = retainedBytes = result.rgb.byteLength;
                  lease = {
                    width: result.width as number,
                    height: result.height as number,
                    rgb: result.rgb,
                    assertCurrent() {
                      if (released)
                        throw new LocalEmbeddingError(
                          'unavailable',
                          'Decoded image lease was returned',
                        );
                      signal.throwIfAborted();
                      assertEmbeddingContextCurrent(captured);
                      if (!valid())
                        throw new LocalEmbeddingError(
                          broker.evidence.failure ? 'fresh-process-required' : 'unavailable',
                          'Decoded image owner changed',
                        );
                    },
                    release,
                  };
                  return lease;
                } finally {
                  if (!lease) release();
                }
              })();
            },
          );
          decoded.assertCurrent();
          return decoded;
        } catch (error) {
          // Cancellation can win after physical transfer but before logical delivery.
          // Such a lease has no consumer; a still-running decode retains its own finally.
          lease?.release();
          throw error;
        } finally {
          if (!entered) release();
        }
      },
      async load(context) {
        if (!valid())
          throw new LocalEmbeddingError(
            broker.evidence.failure ? 'fresh-process-required' : 'unavailable',
            'Owned residency stopped logical admission',
          );
        await runtime.prepareLoad(context);
        assertEmbeddingContextCurrent(context);
        if (!valid())
          throw new LocalEmbeddingError(
            broker.evidence.failure ? 'fresh-process-required' : 'unavailable',
            'Owned residency changed before load delivery',
          );
      },
      cancelProject(projectId: string, reason?: unknown) {
        for (const value of decodes.values())
          if (value.scopeKey === embeddingScopeKey({ projectId })) value.controller.abort(reason);
        runtime.cancelProject(projectId, reason);
      },
      cancelScope(scope, reason) {
        const key = embeddingScopeKey(scope);
        for (const value of decodes.values())
          if (value.scopeKey === key) value.controller.abort(reason);
        runtime.cancelScope(scope, reason);
      },
      async unload() {
        broker.stopAdmission();
        rerank.stop();
        const held = [...decodes.values()];
        for (const value of held)
          value.controller.abort(
            new LocalEmbeddingError('selection-changed', 'Decoder owner unloading'),
          );
        const [unloaded, , reranked] = await Promise.allSettled([
          runtime.unload(),
          Promise.all(held.map((value) => value.settled)),
          resources.runPhysical(
            {
              requestId: broker.session + ':rerank-close',
              resource: 'load',
              priority: 'foreground',
            },
            () => rerank.dispose(),
          ),
        ]);
        if (unloaded.status === 'rejected') throw unloaded.reason;
        if (reranked.status === 'rejected') throw reranked.reason;
      },
      shutdown: () =>
        resources.runPhysical(
          { requestId: broker.session + ':shutdown', resource: 'load', priority: 'foreground' },
          () => broker.normalShutdown(),
        ),
    };
    retain(residency);
    const observation = await resources.runPhysical(
      {
        requestId: broker.session + ':initialize',
        resource: 'load',
        priority: 'foreground',
        signal: openingSignal,
      },
      (signal) => {
        signal.throwIfAborted();
        return broker.request('initialize', null, signal);
      },
    );
    if (
      !record(observation) ||
      JSON.stringify(observation.build) !== JSON.stringify(admission.build)
    ) {
      const error = new LocalEmbeddingError(
        'fresh-process-required',
        'Independent worker admission differs from main admission',
      );
      broker.invalidate(error);
      throw error;
    }
    initialized = true;
    return residency;
  });
}
export interface ComponentResidency {
  readonly broker: RuntimeBroker;
  readonly observation: unknown;
  infer(values: readonly number[], signal?: AbortSignal): Promise<unknown>;
  release(): Promise<unknown>;
  unload(): Promise<void>;
  shutdown(): Promise<void>;
}
function canonicalPaths(resources: InjectedWorkerResources): InjectedWorkerResources {
  return Object.freeze({
    workerEntry: path.resolve(resources.workerEntry),
    runtimeDirectory: path.resolve(resources.runtimeDirectory),
    modelDirectory: path.resolve(resources.modelDirectory),
    ...(resources.userDataRoot ? { userDataRoot: path.resolve(resources.userDataRoot) } : {}),
    ...(resources.runtimeRootSource ? { runtimeRootSource: resources.runtimeRootSource } : {}),
    ...(resources.rerankerWritableRoot
      ? { rerankerWritableRoot: path.resolve(resources.rerankerWritableRoot) }
      : {}),
  });
}
export function createNodeComponentOwner(
  nodeExecutable: string,
  paths: InjectedWorkerResources,
  resources: LocalResources,
): ResidencyOwner<ComponentResidency> {
  const trusted = canonicalPaths(paths);
  const runPhysical = resources.runPhysical.bind(resources);
  return new ResidencyOwner(async (epoch, retain, openingSignal) => {
    let candidateRuntimeDirectory = trusted.runtimeDirectory;
    let runtimeRootSource = trusted.runtimeRootSource;
    if (trusted.userDataRoot) {
      const resolvedRoot = await resolveEmbeddingRuntimeRoot({
        bundledRoot: trusted.runtimeDirectory,
        userDataRoot: trusted.userDataRoot,
        mode: 'ort-component',
      });
      if (resolvedRoot) {
        candidateRuntimeDirectory = resolvedRoot.directory;
        runtimeRootSource = resolvedRoot.source;
      }
    }
    const admission = await admitOrtComponent(candidateRuntimeDirectory, openingSignal);
    openingSignal.throwIfAborted();
    const broker = new RuntimeBroker(
      createNodeComponentTransport(path.resolve(nodeExecutable), {
        ...trusted,
        runtimeDirectory: admission.directory,
        ...(runtimeRootSource ? { runtimeRootSource } : {}),
      }),
      epoch,
    );
    let observation: unknown = null;
    let sequence = 0;
    let release: Promise<unknown> | undefined;
    let releaseStarted = false;
    const physical = new Set<Promise<unknown>>();
    const run = (
      resource: 'load' | 'execute',
      operation: 'initialize' | 'component-infer' | 'dispose',
      payload: unknown,
      signal?: AbortSignal,
      entered?: () => void,
    ) =>
      runPhysical(
        { requestId: broker.session + ':' + ++sequence, resource, priority: 'foreground', signal },
        (ownedSignal) => {
          entered?.();
          ownedSignal.throwIfAborted();
          const pending = broker.request(operation, payload, ownedSignal);
          physical.add(pending);
          void pending.then(
            () => physical.delete(pending),
            () => physical.delete(pending),
          );
          return pending;
        },
      );
    const dispose = () => {
      if (release) return release;
      releaseStarted = true;
      broker.stopAdmission();
      let entered = false;
      const attempt = (async () => {
        await Promise.allSettled([...physical]);
        return run('load', 'dispose', null, undefined, () => {
          entered = true;
        });
      })();
      release = attempt;
      void attempt.catch((error) => {
        if (
          !entered &&
          error instanceof LocalResourceAdmissionError &&
          error.code === 'full' &&
          error.retryable &&
          release === attempt
        )
          release = undefined;
      });
      return attempt;
    };
    const residency: ComponentResidency = {
      broker,
      get observation() {
        return observation;
      },
      infer(values, signal) {
        if (releaseStarted)
          return Promise.reject(
            new LocalEmbeddingError('unavailable', 'Component release has started'),
          );
        if (
          !Array.isArray(values) ||
          values.length < 1 ||
          values.length > 2 ||
          !Array.from(values).every((value) => typeof value === 'number' && Number.isFinite(value))
        ) {
          return Promise.reject(
            new LocalEmbeddingError(
              'invalid-input',
              'Expected bounded controlled component samples',
            ),
          );
        }
        return run('execute', 'component-infer', [...values], signal);
      },
      release: dispose,
      async unload() {
        await dispose();
      },
      shutdown: () =>
        runPhysical(
          { requestId: broker.session + ':shutdown', resource: 'load', priority: 'foreground' },
          () => broker.normalShutdown(),
        ),
    };
    retain(residency);
    observation = await run('load', 'initialize', null, openingSignal);
    return residency;
  });
}
