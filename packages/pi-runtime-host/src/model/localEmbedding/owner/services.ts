import { createHash } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import { createRecipe, EMBEDDING_POLICY, MAX_RGB_PIXELS } from '../recipe';
import { createTransformersBackend } from '../transformersBackend';
import {
  LocalEmbeddingError,
  MAX_IMAGE_ASSET_BYTES,
  type DecodedImage,
  type BackendSession,
  type EmbeddingBackend,
  type EmbeddingInput,
  type EmbeddingRecipe,
} from '../types';
import {
  admitEmbeddingRuntime,
  importEmbeddingModule,
  importEmbeddingSharp,
  admitOrtComponent,
  importOrtComponent,
  type EmbeddingRuntimeAdmission,
} from './admission';
import { record, type ObservationPayload } from './protocol';
import {
  isLinkFreeRuntimeDirectory,
  resolveEmbeddingRuntimeRoot,
  type EmbeddingRuntimeRootSource,
} from './runtimeRootResolver';
import type { WorkerService } from './worker';
import { createVerifiedGteBackend } from '../../localReranker/backend';
import {
  LocalRerankCleanupError,
  type LocalRerankSession,
  type RerankScoreObservation,
} from '@closure/shell-core/model/localReranker/types';
import type { GteOrtModule, GteTokenizerModule } from '../../localReranker/gteBackend';
import { importEmbeddingOrt } from './admission';
import { rerankCount, rerankScore } from './rerankProxy';

export interface WorkerConfiguration {
  kind: 'embedding' | 'ort-component';
  runtimeDirectory: string;
  modelDirectory: string;
  userDataRoot?: string;
  runtimeRootSource?: EmbeddingRuntimeRootSource;
  rerankerWritableRoot?: string;
}
/** Requests termination of this exact worker; it cannot prove the worker's own physical exit. */
export type WorkerInterrupt = (reason: unknown) => Promise<void>;
export function parseWorkerConfiguration(raw: string | undefined): WorkerConfiguration {
  const value: unknown = JSON.parse(raw ?? 'null');
  if (
    !record(value) ||
    !['embedding', 'ort-component'].includes(value.kind as string) ||
    typeof value.runtimeDirectory !== 'string' ||
    !path.isAbsolute(value.runtimeDirectory) ||
    typeof value.modelDirectory !== 'string' ||
    !path.isAbsolute(value.modelDirectory) ||
    (value.userDataRoot !== undefined &&
      (typeof value.userDataRoot !== 'string' || !path.isAbsolute(value.userDataRoot))) ||
    (value.runtimeRootSource !== undefined &&
      value.runtimeRootSource !== 'bundled' &&
      value.runtimeRootSource !== 'userData') ||
    (value.rerankerWritableRoot !== undefined &&
      (value.kind !== 'embedding' ||
        typeof value.rerankerWritableRoot !== 'string' ||
        !path.isAbsolute(value.rerankerWritableRoot)))
  ) {
    throw new Error('Expected trusted shell resource injection');
  }
  const expectedKeys =
    3 +
    (value.userDataRoot !== undefined ? 1 : 0) +
    (value.runtimeRootSource !== undefined ? 1 : 0) +
    (value.rerankerWritableRoot !== undefined ? 1 : 0);
  if (Object.keys(value).length !== expectedKeys) {
    throw new Error('Expected trusted shell resource injection');
  }
  return value as unknown as WorkerConfiguration;
}

export function createEmbeddingWorkerService(
  configuration: WorkerConfiguration,
  interrupt: WorkerInterrupt = async (reason) => {
    throw reason;
  },
): WorkerService {
  let admission: EmbeddingRuntimeAdmission | undefined;
  let backend: EmbeddingBackend | undefined;
  let session: BackendSession | undefined;
  let sharp: SharpFactory | undefined;
  let tokenizerModule: GteTokenizerModule | undefined;
  let reranker: { id: string; session: LocalRerankSession } | undefined;
  let rerankGeneration = 0,
    rerankLoading = false;
  let rerankNativeEntered = false;
  return {
    async initialize(signal) {
      // Independent admission occurs in the actual worker before native import/model construction.
      let runtimeDir = configuration.runtimeDirectory;
      if (configuration.userDataRoot && !configuration.runtimeRootSource) {
        const resolved = await resolveEmbeddingRuntimeRoot({
          bundledRoot: configuration.runtimeDirectory,
          userDataRoot: configuration.userDataRoot,
          mode: 'embedding',
        });
        if (resolved) runtimeDir = resolved.directory;
      }
      admission = await admitEmbeddingRuntime(runtimeDir, signal);
      const module = await importEmbeddingModule(admission, signal);
      backend = createTransformersBackend(async () => module);
      tokenizerModule = module as unknown as GteTokenizerModule;
      return { build: admission.build };
    },
    async perform(
      operation,
      payload,
      request,
      signal,
      observe: (value: ObservationPayload) => void,
    ) {
      if (!admission || !backend)
        throw new LocalEmbeddingError('unavailable', 'Worker runtime was not admitted');
      if (operation === 'rerank-load') {
        if (
          payload !== null ||
          reranker ||
          rerankLoading ||
          rerankGeneration === Number.MAX_SAFE_INTEGER
        )
          throw new LocalEmbeddingError('invalid-input', 'Previous GTE session requires disposal');
        rerankLoading = true;
        const id = `${request.session}:${request.epoch}:gte:${++rerankGeneration}`;
        rerankNativeEntered = false;
        try {
          const ort = (await importEmbeddingOrt(admission, signal)) as GteOrtModule;
          const guarded: GteOrtModule = {
            Tensor: new Proxy(ort.Tensor, {
              construct(target, args) {
                rerankNativeEntered = true;
                return Reflect.construct(target, args);
              },
            }),
            InferenceSession: {
              create(bytes, options) {
                rerankNativeEntered = true;
                return ort.InferenceSession.create(bytes, {
                  ...options,
                  enableCpuMemArena: false,
                  enableMemPattern: false,
                });
              },
            },
          };
          const roots = [
            path.join(path.dirname(configuration.runtimeDirectory), 'reranker'),
            ...(configuration.rerankerWritableRoot ? [configuration.rerankerWritableRoot] : []),
          ];
          let refused: unknown;
          for (const directory of [...new Set(roots)]) {
            signal.throwIfAborted();
            let info;
            try {
              info = await lstat(directory);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                refused = error;
                continue;
              }
              throw error;
            }
            const linkFree = await isLinkFreeRuntimeDirectory(directory, process.platform);
            if (!info.isDirectory() || info.isSymbolicLink() || !linkFree) {
              throw new LocalEmbeddingError(
                'artifact-invalid',
                'Fixed GTE root is not an ordinary trusted directory',
              );
            }
            try {
              const value = await createVerifiedGteBackend({
                directory,
                transformers: tokenizerModule!,
                ort: guarded,
                interrupt: async (reason) => interrupt(reason),
              }).load(signal);
              reranker = { id, session: value };
              return { sessionId: id, fingerprint: value.fingerprint };
            } catch (error) {
              signal.throwIfAborted();
              if (rerankNativeEntered) throw error;
              refused = error;
            }
          }
          throw new LocalEmbeddingError(
            'artifact-invalid',
            'Fixed GTE artifacts unavailable or invalid',
            { cause: refused },
          );
        } catch (error) {
          if (error instanceof LocalRerankCleanupError) {
            throw new LocalEmbeddingError(
              'disposal-failed',
              'GTE unpublished-load cleanup remains owned',
              { cause: error },
            );
          }
          if (error instanceof LocalEmbeddingError && error.code === 'fresh-process-required')
            throw error;
          throw new LocalEmbeddingError(
            rerankNativeEntered ? 'fresh-process-required' : 'artifact-invalid',
            rerankNativeEntered
              ? 'GTE native construction outcome requires owned retirement'
              : 'Fixed GTE artifacts/tokenizer unavailable or invalid',
            { cause: error },
          );
        } finally {
          rerankLoading = false;
        }
      }
      if (
        operation === 'rerank-count' ||
        operation === 'rerank-score' ||
        operation === 'rerank-dispose'
      ) {
        if (!reranker || !record(payload) || payload.sessionId !== reranker.id)
          throw new LocalEmbeddingError('invalid-input', 'Stale or unavailable GTE session');
        signal.throwIfAborted();
        if (operation === 'rerank-count') {
          const value = rerankCount(payload);
          return value.kind === 'text'
            ? reranker.session.tokenizer.count(value.text, signal)
            : reranker.session.tokenizer.countPair(value.query, value.document, signal);
        }
        if (operation === 'rerank-score') {
          const value = rerankScore(payload);
          rerankNativeEntered = false;
          const observed: RerankScoreObservation = {
            onDispatch() {
              observe({ observation: 'rerank-score-dispatch' });
            },
            onReturned(count) {
              observe({ observation: 'rerank-score-returned', count });
            },
          };
          try {
            return await reranker.session.score(value.query, value.documents, signal, observed);
          } catch (error) {
            if (error instanceof LocalRerankCleanupError) {
              throw new LocalEmbeddingError('disposal-failed', 'GTE score cleanup remains owned', {
                cause: error,
              });
            }
            throw new LocalEmbeddingError(
              rerankNativeEntered ? 'fresh-process-required' : 'invalid-input',
              rerankNativeEntered
                ? 'GTE score outcome requires owned retirement'
                : 'GTE pair refused before native execution',
              { cause: error },
            );
          }
        }
        if (Object.keys(payload).length !== 1)
          throw new LocalEmbeddingError('invalid-input', 'Invalid GTE disposal payload');
        try {
          await reranker.session.dispose(signal);
          reranker = undefined;
          return null;
        } catch (error) {
          throw new LocalEmbeddingError('disposal-failed', 'GTE disposal outcome remains owned', {
            cause: error,
          });
        }
      }
      if (operation === 'decode-image') {
        signal.throwIfAborted();
        if (
          !(payload instanceof Uint8Array) ||
          payload.byteLength < 1 ||
          payload.byteLength > MAX_IMAGE_ASSET_BYTES
        ) {
          throw new LocalEmbeddingError(
            'invalid-input',
            'Expected bounded encoded image bytes, without a path',
          );
        }
        if (!sharp) {
          const imported = await importEmbeddingSharp(admission, signal);
          const candidate = record(imported) ? imported.default : undefined;
          if (
            typeof candidate !== 'function' ||
            (candidate as unknown as SharpFactory).versions?.sharp !== '0.35.4'
          ) {
            throw new LocalEmbeddingError(
              'fresh-process-required',
              'Admitted Sharp observable version/surface differs',
            );
          }
          sharp = candidate as unknown as SharpFactory;
        }
        signal.throwIfAborted();
        return decodeImage(sharp, payload, signal);
      }
      if (operation === 'load') {
        if (
          session ||
          !record(payload) ||
          !record(payload.recipe) ||
          typeof payload.directory !== 'string' ||
          !path.isAbsolute(payload.directory) ||
          payload.directory !== configuration.modelDirectory
        )
          throw new LocalEmbeddingError('invalid-input', 'Invalid load/session/model root');
        const recipe = payload.recipe as unknown as EmbeddingRecipe;
        const expected = createRecipe({
          mode: 'local',
          dimension: recipe.dimension,
          selectionRevision: recipe.revision,
          build: admission.build,
        });
        if (JSON.stringify(recipe) !== JSON.stringify(expected))
          throw new LocalEmbeddingError('artifact-invalid', 'Unadmitted worker recipe');
        session = await backend.load(payload.directory, expected, signal);
        return {
          runtimeBuild: session.runtimeBuild,
          ...('qualificationError' in session ? { qualificationError: true } : {}),
        };
      }
      if (operation === 'infer') {
        if (
          !session ||
          !Array.isArray(payload) ||
          payload.length < 1 ||
          payload.length > EMBEDDING_POLICY.maxBatch
        ) {
          throw new LocalEmbeddingError(
            'unavailable',
            'No loaded session or invalid private model batch',
          );
        }
        // Original runtime validates/snapshots caller identity, scopes and RGB data before this private physical call.
        return session.infer(payload as EmbeddingInput[], signal);
      }
      if (operation === 'dispose') {
        if (session) {
          try {
            await session.dispose();
            session = undefined;
          } catch (error) {
            throw new LocalEmbeddingError(
              'disposal-failed',
              'Worker model disposal failed; handle retained',
              { cause: error },
            );
          }
        }
        return null;
      }
      throw new LocalEmbeddingError(
        'invalid-input',
        'Component operation cannot use embedding service',
      );
    },
    async dispose() {
      if (reranker) {
        try {
          await reranker.session.dispose();
          reranker = undefined;
        } catch (error) {
          throw new LocalEmbeddingError('disposal-failed', 'GTE shutdown disposal failed', {
            cause: error,
          });
        }
      }
      if (session) {
        try {
          await session.dispose();
          session = undefined;
        } catch (error) {
          throw new LocalEmbeddingError(
            'disposal-failed',
            'Shutdown disposal failed; handle retained',
            { cause: error },
          );
        }
      }
    },
  };
}

interface SharpPipeline {
  metadata(): Promise<{ format?: string; width?: number; height?: number }>;
  autoOrient(): SharpPipeline;
  toColourspace(value: string): SharpPipeline;
  flatten(value: { background: string }): SharpPipeline;
  removeAlpha(): SharpPipeline;
  raw(value: { depth: 'uchar' }): SharpPipeline;
  toBuffer(value: {
    resolveWithObject: true;
  }): Promise<{ data: Uint8Array; info: { width: number; height: number; channels: number } }>;
  destroy(): void;
}
interface SharpFactory {
  (bytes: Uint8Array, options: Record<string, unknown>): SharpPipeline;
  versions: { sharp: string };
}
async function decodeImage(
  sharp: SharpFactory,
  bytes: Uint8Array,
  signal: AbortSignal,
): Promise<DecodedImage> {
  // Header inspection precedes pixel decompression. Both native promises are awaited even after cancellation.
  const image = sharp(bytes, {
    limitInputPixels: MAX_RGB_PIXELS,
    page: 0,
    pages: 1,
    animated: false,
    unlimited: false,
    failOn: 'error',
    sequentialRead: true,
  });
  try {
    const metadata = await image.metadata();
    signal.throwIfAborted();
    if (
      !['png', 'jpeg', 'webp', 'gif', 'svg'].includes(metadata.format ?? '') ||
      !Number.isSafeInteger(metadata.width) ||
      !Number.isSafeInteger(metadata.height) ||
      metadata.width! <= 0 ||
      metadata.height! <= 0 ||
      metadata.width! * metadata.height! > MAX_RGB_PIXELS
    ) {
      throw new LocalEmbeddingError(
        'invalid-input',
        'Image source pixels exceed the admitted decode policy',
      );
    }
    const { data, info } = await image
      .autoOrient()
      .toColourspace('srgb')
      .flatten({ background: '#ffffff' })
      .removeAlpha()
      .raw({ depth: 'uchar' })
      .toBuffer({ resolveWithObject: true });
    signal.throwIfAborted();
    if (
      !(data instanceof Uint8Array) ||
      !Number.isSafeInteger(info.width) ||
      !Number.isSafeInteger(info.height) ||
      info.width <= 0 ||
      info.height <= 0 ||
      info.width * info.height > MAX_RGB_PIXELS ||
      info.channels !== 3 ||
      data.byteLength !== info.width * info.height * 3
    )
      throw new LocalEmbeddingError('invalid-input', 'Invalid decoded RGB image');
    return { width: info.width, height: info.height, rgb: data };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof LocalEmbeddingError) throw error;
    throw new LocalEmbeddingError('invalid-input', 'Image decode failed', { cause: error });
  } finally {
    image.destroy();
  }
}

interface OrtTensor {
  dims: readonly number[];
  data: ArrayLike<number>;
  dispose(): void;
}
interface OrtSession {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
  release(): Promise<void>;
}
interface OrtModule {
  env: { versions: { node: '1.31.1'; common: '1.31.1' } };
  Tensor: new (type: 'float32', data: Float32Array, dims: number[]) => OrtTensor;
  InferenceSession: {
    create(bytes: Uint8Array, options: Record<string, unknown>): Promise<OrtSession>;
  };
}
function ortSurface(namespace: unknown): OrtModule {
  const candidate = record(namespace) && record(namespace.default) ? namespace.default : namespace;
  if (
    !record(candidate) ||
    !record(candidate.env) ||
    !record(candidate.env.versions) ||
    candidate.env.versions.node !== '1.31.1' ||
    candidate.env.versions.common !== '1.31.1' ||
    typeof candidate.Tensor !== 'function' ||
    (!record(candidate.InferenceSession) && typeof candidate.InferenceSession !== 'function') ||
    typeof (candidate.InferenceSession as Record<string, unknown>)?.create !== 'function'
  ) {
    throw new LocalEmbeddingError(
      'fresh-process-required',
      'Admitted ORT observable surface/version mismatch',
    );
  }
  return candidate as unknown as OrtModule;
}
async function readIdentity(filename: string, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  const before = await lstat(filename, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.size !== 135n)
    throw new LocalEmbeddingError('artifact-invalid', 'Identity must be an ordinary135-byte file');
  const file = await open(filename, 'r');
  const identity = (value: typeof before) =>
    [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(':');
  try {
    const opened = await file.stat({ bigint: true });
    if (!opened.isFile() || identity(opened) !== identity(before))
      throw new LocalEmbeddingError('artifact-invalid', 'Identity changed before bounded read');
    const bounded = Buffer.alloc(136);
    let length = 0;
    while (length < bounded.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(bounded, length, bounded.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    const named = await lstat(filename, { bigint: true });
    if (
      length !== 135 ||
      !named.isFile() ||
      named.isSymbolicLink() ||
      identity(after) !== identity(before) ||
      identity(named) !== identity(before) ||
      createHash('sha256').update(bounded.subarray(0, length)).digest('hex') !==
        '44cef4d69f3bad4895bb037957f1b20a563a7697837f41b6f4cd9c37ab34db45'
    ) {
      throw new LocalEmbeddingError(
        'artifact-invalid',
        'Unadmitted controlled Identity bytes/bookends',
      );
    }
    return bounded.subarray(0, length);
  } finally {
    await file.close();
  }
}
/** Controlled Identity capability only. No embedding result or provider is exposed here. */
export function createOrtComponentService(configuration: WorkerConfiguration): WorkerService {
  let ort: OrtModule | undefined;
  let session: OrtSession | undefined;
  let releases = 0;
  const retainedTensors = new Set<OrtTensor>();
  let cleanupFailure: LocalEmbeddingError | undefined;
  return {
    async initialize(signal) {
      let runtimeDir = configuration.runtimeDirectory;
      if (configuration.userDataRoot && !configuration.runtimeRootSource) {
        const resolved = await resolveEmbeddingRuntimeRoot({
          bundledRoot: configuration.runtimeDirectory,
          userDataRoot: configuration.userDataRoot,
          mode: 'ort-component',
        });
        if (resolved) runtimeDir = resolved.directory;
      }
      const admission = await admitOrtComponent(runtimeDir, signal);
      const bytes = await readIdentity(configuration.modelDirectory, signal);
      ort = ortSurface(await importOrtComponent(admission, signal));
      signal.throwIfAborted();
      try {
        session = await ort.InferenceSession.create(bytes, {
          executionProviders: ['cpu'],
          ...EMBEDDING_POLICY.sessionOptions,
        });
      } catch (error) {
        throw new LocalEmbeddingError(
          'fresh-process-required',
          'Native component construction failed',
          { cause: error },
        );
      }
      if (
        JSON.stringify(session.inputNames) !== '["x"]' ||
        JSON.stringify(session.outputNames) !== '["y"]'
      ) {
        throw new LocalEmbeddingError(
          'fresh-process-required',
          'Unexpected Identity component names',
        );
      }
      return {
        kind: 'ort-component',
        node: process.version,
        processId: process.pid,
        versions: ort.env.versions,
        nativePayloadSha256: admission.nativePayloadSha256,
        embedding: false,
      };
    },
    async perform(operation, payload, _request, signal) {
      if (cleanupFailure) throw cleanupFailure;
      if (operation === 'dispose') {
        if (session) {
          try {
            await session.release();
            session = undefined;
            ++releases;
          } catch (error) {
            cleanupFailure = new LocalEmbeddingError(
              'disposal-failed',
              'ORT release failed; handle retained',
              { cause: error },
            );
            throw cleanupFailure;
          }
        }
        return { releases };
      }
      if (
        operation !== 'component-infer' ||
        !session ||
        !ort ||
        !Array.isArray(payload) ||
        payload.length < 1 ||
        payload.length > 2 ||
        !payload.every((item) => typeof item === 'number' && Number.isFinite(item))
      ) {
        throw new LocalEmbeddingError(
          'invalid-input',
          'Expected bounded controlled component samples',
        );
      }
      signal.throwIfAborted();
      const samples = Float32Array.from(payload as number[]);
      if (!samples.every(Number.isFinite))
        throw new LocalEmbeddingError('invalid-input', 'Component samples overflow float32');
      let tensor: OrtTensor;
      try {
        tensor = new ort.Tensor('float32', samples, [payload.length]);
      } catch (error) {
        throw new LocalEmbeddingError(
          'fresh-process-required',
          'Component tensor construction failed',
          { cause: error },
        );
      }
      retainedTensors.add(tensor);
      let output: Record<string, OrtTensor> | undefined;
      let result: unknown = null;
      let operationFailure: { cause: unknown } | undefined;
      try {
        output = await session.run({ x: tensor });
        for (const value of Object.values(output)) retainedTensors.add(value);
        if (
          !output.y ||
          output.y.dims.length !== 1 ||
          output.y.dims[0] !== 1 ||
          output.y.data.length !== 1 ||
          typeof output.y.data[0] !== 'number' ||
          !Number.isFinite(output.y.data[0])
        )
          throw new LocalEmbeddingError(
            'invalid-vector',
            'Identity output shape/count/value mismatch',
          );
        result = { kind: 'ort-component', values: [output.y.data[0]], embedding: false };
      } catch (error) {
        operationFailure = { cause: error };
      }
      const errors: unknown[] = [];
      for (const value of retainedTensors) {
        try {
          value.dispose();
          retainedTensors.delete(value);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) {
        cleanupFailure = new LocalEmbeddingError(
          'disposal-failed',
          'Component tensor cleanup failed; owned tensors retained',
          { cause: new AggregateError(errors) },
        );
        throw cleanupFailure;
      }
      if (operationFailure) throw operationFailure.cause;
      return result;
    },
    async dispose() {
      if (cleanupFailure) throw cleanupFailure;
      if (session) {
        try {
          await session.release();
          session = undefined;
          ++releases;
        } catch (error) {
          cleanupFailure = new LocalEmbeddingError(
            'disposal-failed',
            'ORT shutdown release failed; handle retained',
            { cause: error },
          );
          throw cleanupFailure;
        }
      }
    },
  };
}
export function createWorkerService(
  configuration: WorkerConfiguration,
  interrupt: WorkerInterrupt = async (reason) => {
    throw reason;
  },
): WorkerService {
  return configuration.kind === 'embedding'
    ? createEmbeddingWorkerService(configuration, interrupt)
    : createOrtComponentService(configuration);
}
