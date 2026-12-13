import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { CardSchemaSpec, EffectiveRatingTrack, RatingScope } from '@closure/shared-contracts';
import {
  doesEffectiveRatingTrackAllowAdult,
  foldPathForDenyOrKey,
} from '@closure/shared-contracts';

/**
 * Single-Turn Immutable `ProjectSnapshot` & Turn-Scoped Single-Flight Embedding Context
 * backed by Node.js `AsyncLocalStorage` (Closure 0.5.0+ W3A, 100% clean-room TS).
 *
 * Eliminates redundant `loadProject` / `project.yaml` / `card-schema.yaml` disk reads within
 * a single creation or retrieval turn while guaranteeing snapshot immutability and
 * ref-counted AbortController Single-Flight coalescing of concurrent identical embedding requests.
 */

export type TurnEmbeddingComputeFn = (
  texts: readonly string[],
  signal?: AbortSignal,
) => Promise<readonly (readonly number[] | Float32Array)[]>;

export interface ProjectSnapshotTelemetry {
  diskYamlReads: number;
  yamlCacheHits: number;
  diskCardSchemaReads: number;
  cardSchemaCacheHits: number;
  embeddingCacheHits: number;
  embeddingSingleFlightHits: number;
  embeddingComputed: number;
}

export interface ProjectSnapshotData {
  readonly turnId: string;
  readonly projectPath: string;
  readonly normalizedProjectKey: string;
  readonly createdAtMs: number;
  readonly ratingScope: RatingScope;
  readonly targetTrack?: EffectiveRatingTrack;
  readonly chapterTimeHorizon?: number;
  readonly chapterOrder?: readonly string[];
  readonly volumeRetrospectiveHandoff?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

interface SnapshotFlightControl {
  readonly controller: AbortController;
  activeWaiters: number;
  settled: boolean;
}

interface SnapshotInFlightEntry {
  readonly promise: Promise<Float32Array>;
  readonly control: SnapshotFlightControl;
}

interface InternalSnapshotStore {
  readonly data: ProjectSnapshotData;
  yamlLoaded: boolean;
  projectDoc: Readonly<Record<string, unknown>> | undefined;
  cardSchemaLoaded: boolean;
  cardSchema: Readonly<CardSchemaSpec> | undefined;
  readonly resolvedEmbeddings: Map<string, Float32Array>;
  readonly inFlightEmbeddings: Map<string, SnapshotInFlightEntry>;
  readonly defaultEmbedder?: TurnEmbeddingComputeFn;
  readonly defaultModelSig: string;
  readonly telemetry: ProjectSnapshotTelemetry;
}

export interface RunWithProjectSnapshotInput {
  readonly turnId?: string;
  readonly projectPath: string;
  readonly projectDoc?: Record<string, unknown>;
  readonly cardSchema?: CardSchemaSpec;
  readonly targetTrack?: EffectiveRatingTrack;
  readonly ratingScope?: RatingScope;
  readonly chapterTimeHorizon?: number;
  readonly chapterOrder?: readonly string[];
  readonly volumeRetrospectiveHandoff?: string | null;
  readonly metadata?: Record<string, unknown>;
  readonly embedder?: TurnEmbeddingComputeFn;
  readonly modelSig?: string;
}

const snapshotStorage = new AsyncLocalStorage<InternalSnapshotStore>();

function normalizeProjectKey(projectPath: string): string {
  return foldPathForDenyOrKey(path.resolve(projectPath.trim()));
}

function deepFreezeShallowSafe<T>(value: T, seen = new WeakSet<object>()): Readonly<T> {
  if (!value || typeof value !== 'object') return value;
  // Never freeze TypedArrays / DataView (ArrayBufferView throws TypeError on Object.freeze in V8).
  if (ArrayBuffer.isView(value)) return value;
  if (seen.has(value as object)) return value;
  seen.add(value as object);
  if (Array.isArray(value)) {
    for (const item of value) deepFreezeShallowSafe(item, seen);
  } else {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreezeShallowSafe((value as Record<string, unknown>)[key], seen);
    }
  }
  return Object.freeze(value);
}

function resolveSnapshotScope(input: {
  targetTrack?: EffectiveRatingTrack;
  ratingScope?: RatingScope;
}): RatingScope {
  if (input.targetTrack !== undefined) {
    return doesEffectiveRatingTrackAllowAdult(input.targetTrack) ? 'adult_only' : 'general';
  }
  return input.ratingScope === 'adult_only' ? 'adult_only' : 'general';
}

function hashText(raw: string): string {
  return createHash('sha256').update(raw.replace(/\r\n?/g, '\n').trim(), 'utf8').digest('hex');
}

function toFloat32(vec: readonly number[] | Float32Array): Float32Array {
  return vec instanceof Float32Array ? new Float32Array(vec) : Float32Array.from(vec);
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error(signal?.reason ? String(signal.reason) : 'project-snapshot/aborted');
  err.name = 'AbortError';
  return err;
}

function raceWithCallerSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Run an async or sync turn inside an isolated immutable `ProjectSnapshot` AsyncLocalStorage scope.
 */
export function runWithProjectSnapshot<T>(input: RunWithProjectSnapshotInput, fn: () => T): T {
  if (typeof input.projectPath !== 'string' || !input.projectPath.trim()) {
    throw new Error('project-snapshot/empty-project-path');
  }
  const normalizedProjectKey = normalizeProjectKey(input.projectPath);
  const ratingScope = resolveSnapshotScope(input);
  const data: ProjectSnapshotData = Object.freeze({
    turnId: input.turnId?.trim() || `turn_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    projectPath: path.resolve(input.projectPath.trim()),
    normalizedProjectKey,
    createdAtMs: Date.now(),
    ratingScope,
    targetTrack: input.targetTrack,
    chapterTimeHorizon: input.chapterTimeHorizon,
    chapterOrder: input.chapterOrder ? Object.freeze([...input.chapterOrder]) : undefined,
    volumeRetrospectiveHandoff: input.volumeRetrospectiveHandoff ?? null,
    metadata: input.metadata ? deepFreezeShallowSafe({ ...input.metadata }) : undefined,
  });

  const store: InternalSnapshotStore = {
    data,
    yamlLoaded: input.projectDoc !== undefined,
    projectDoc:
      input.projectDoc !== undefined
        ? deepFreezeShallowSafe(structuredClone(input.projectDoc))
        : undefined,
    cardSchemaLoaded: input.cardSchema !== undefined,
    cardSchema:
      input.cardSchema !== undefined
        ? deepFreezeShallowSafe(structuredClone(input.cardSchema))
        : undefined,
    resolvedEmbeddings: new Map(),
    inFlightEmbeddings: new Map(),
    defaultEmbedder: input.embedder,
    defaultModelSig: input.modelSig?.trim() || 'default-embed:v1',
    telemetry: {
      diskYamlReads: 0,
      yamlCacheHits: 0,
      diskCardSchemaReads: 0,
      cardSchemaCacheHits: 0,
      embeddingCacheHits: 0,
      embeddingSingleFlightHits: 0,
      embeddingComputed: 0,
    },
  };

  return snapshotStorage.run(store, fn);
}

/**
 * Inspect the currently active `ProjectSnapshot` metadata (optionally verifying `projectPath` matches).
 */
export function getCurrentProjectSnapshot(projectPath?: string): ProjectSnapshotData | null {
  const store = snapshotStorage.getStore();
  if (!store) return null;
  if (projectPath && normalizeProjectKey(projectPath) !== store.data.normalizedProjectKey) {
    return null;
  }
  return store.data;
}

/**
 * Read telemetry counters for the active `ProjectSnapshot` turn (for observability & tests).
 */
export function getCurrentProjectSnapshotTelemetry(): Readonly<ProjectSnapshotTelemetry> | null {
  const store = snapshotStorage.getStore();
  if (!store) return null;
  return { ...store.telemetry };
}

/**
 * Single-turn cached loader for `project.yaml`.
 */
export function getOrLoadProjectYamlInSnapshot(
  projectPath: string,
  diskLoader: (projectPath: string) => Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const store = snapshotStorage.getStore();
  if (!store || !projectPath.trim()) {
    return diskLoader(projectPath);
  }
  if (normalizeProjectKey(projectPath) !== store.data.normalizedProjectKey) {
    return diskLoader(projectPath);
  }
  if (store.yamlLoaded) {
    store.telemetry.yamlCacheHits += 1;
    return store.projectDoc as Record<string, unknown> | undefined;
  }
  store.telemetry.diskYamlReads += 1;
  const loaded = diskLoader(projectPath);
  store.projectDoc = loaded ? deepFreezeShallowSafe(loaded) : undefined;
  store.yamlLoaded = true;
  return store.projectDoc as Record<string, unknown> | undefined;
}

/**
 * Single-turn cached loader for `card-schema.yaml`.
 */
export function getOrLoadCardSchemaInSnapshot(
  projectPath: string,
  diskLoader: (projectPath: string) => CardSchemaSpec | undefined,
): CardSchemaSpec | undefined {
  const store = snapshotStorage.getStore();
  if (!store || !projectPath.trim()) {
    return diskLoader(projectPath);
  }
  if (normalizeProjectKey(projectPath) !== store.data.normalizedProjectKey) {
    return diskLoader(projectPath);
  }
  if (store.cardSchemaLoaded) {
    store.telemetry.cardSchemaCacheHits += 1;
    return store.cardSchema as CardSchemaSpec | undefined;
  }
  store.telemetry.diskCardSchemaReads += 1;
  const loaded = diskLoader(projectPath);
  store.cardSchema = loaded ? deepFreezeShallowSafe(loaded) : undefined;
  store.cardSchemaLoaded = true;
  return store.cardSchema as CardSchemaSpec | undefined;
}

/**
 * Turn-scoped Single-Flight embedding resolver with ref-counted `AbortController` isolation:
 * - Aborting one caller rejects only that caller and leaves surviving waiters untouched;
 * - Aborts underlying `computeBatch` ONLY when all joined waiters have cancelled;
 * - Zero `UnhandledPromiseRejection` when `computeBatch` fails or callers cancel.
 */
export async function embedTextsInProjectSnapshot(input: {
  readonly texts: readonly string[];
  readonly modelSig?: string;
  readonly ratingScope?: RatingScope;
  readonly computeBatch?: TurnEmbeddingComputeFn;
  readonly signal?: AbortSignal;
}): Promise<Float32Array[]> {
  if (input.signal?.aborted) throw createAbortError(input.signal);
  if (input.texts.length === 0) return [];

  const store = snapshotStorage.getStore();
  const compute = input.computeBatch ?? store?.defaultEmbedder;
  if (!compute) {
    throw new Error('project-snapshot/no-embedder-configured');
  }

  if (!store) {
    const raw = await compute(input.texts, input.signal);
    return raw.map(toFloat32);
  }

  const modelSig = input.modelSig?.trim() || store.defaultModelSig;
  const ratingScope: RatingScope = input.ratingScope ?? store.data.ratingScope;
  const results: Array<Float32Array | undefined> = new Array(input.texts.length);
  const awaitingInFlight: Array<{ index: number; promise: Promise<Float32Array> }> = [];
  const joinedControls = new Set<SnapshotFlightControl>();

  const uniqueMisses: Array<{
    key: string;
    text: string;
    indices: number[];
    promise: Promise<Float32Array>;
    resolve: (v: Float32Array) => void;
    reject: (e: unknown) => void;
  }> = [];
  const missByKey = new Map<string, (typeof uniqueMisses)[number]>();

  let ownControl: SnapshotFlightControl | null = null;
  const ensureOwnControl = (): SnapshotFlightControl => {
    if (!ownControl) {
      ownControl = { controller: new AbortController(), activeWaiters: 0, settled: false };
    }
    return ownControl;
  };

  for (let i = 0; i < input.texts.length; i++) {
    const text = input.texts[i]!;
    const key = `${modelSig}\0${ratingScope}\0${hashText(text)}`;

    const cached = store.resolvedEmbeddings.get(key);
    if (cached) {
      results[i] = new Float32Array(cached);
      store.telemetry.embeddingCacheHits += 1;
      continue;
    }

    const inFlight = store.inFlightEmbeddings.get(key);
    if (inFlight) {
      store.telemetry.embeddingSingleFlightHits += 1;
      awaitingInFlight.push({ index: i, promise: inFlight.promise });
      joinedControls.add(inFlight.control);
      continue;
    }

    const sameBatch = missByKey.get(key);
    if (sameBatch) {
      sameBatch.indices.push(i);
      store.telemetry.embeddingSingleFlightHits += 1;
      continue;
    }

    let resolveFn!: (v: Float32Array) => void;
    let rejectFn!: (e: unknown) => void;
    const promise = new Promise<Float32Array>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    // Suppress unhandled rejection noise if computeBatch fails while all callers already aborted.
    promise.catch(() => undefined);

    const control = ensureOwnControl();
    store.inFlightEmbeddings.set(key, { promise, control });
    const record = { key, text, indices: [i], promise, resolve: resolveFn, reject: rejectFn };
    missByKey.set(key, record);
    uniqueMisses.push(record);
  }

  if (ownControl) {
    joinedControls.add(ownControl);
  }

  for (const ctrl of joinedControls) {
    ctrl.activeWaiters += 1;
  }

  let released = false;
  const releaseWaiters = (abortedByCaller: boolean): void => {
    if (released) return;
    released = true;
    for (const ctrl of joinedControls) {
      ctrl.activeWaiters = Math.max(0, ctrl.activeWaiters - 1);
      if (abortedByCaller && !ctrl.settled && ctrl.activeWaiters === 0) {
        ctrl.controller.abort(createAbortError(input.signal));
      }
    }
  };

  const onCallerAbort = () => releaseWaiters(true);
  input.signal?.addEventListener('abort', onCallerAbort, { once: true });

  const ownWorkPromise: Promise<void> | null =
    uniqueMisses.length > 0 && ownControl
      ? (async (ctrl: SnapshotFlightControl) => {
          try {
            const computed = await compute(
              uniqueMisses.map((m) => m.text),
              ctrl.controller.signal,
            );
            if (computed.length !== uniqueMisses.length) {
              throw new Error(
                `project-snapshot/embed-length-mismatch:${computed.length}!=${uniqueMisses.length}`,
              );
            }
            for (let k = 0; k < uniqueMisses.length; k++) {
              const miss = uniqueMisses[k]!;
              const f32 = toFloat32(computed[k]!);
              store.resolvedEmbeddings.set(miss.key, f32);
              store.telemetry.embeddingComputed += 1;
              miss.resolve(f32);
            }
          } catch (error) {
            for (const miss of uniqueMisses) {
              miss.reject(error);
            }
          } finally {
            ctrl.settled = true;
            for (const miss of uniqueMisses) {
              store.inFlightEmbeddings.delete(miss.key);
            }
          }
        })(ownControl)
      : null;
  ownWorkPromise?.catch(() => undefined);

  try {
    const waitTasks: Promise<void>[] = [];
    for (const miss of uniqueMisses) {
      waitTasks.push(
        raceWithCallerSignal(miss.promise, input.signal).then((vec) => {
          for (const idx of miss.indices) results[idx] = new Float32Array(vec);
        }),
      );
    }
    for (const item of awaitingInFlight) {
      waitTasks.push(
        raceWithCallerSignal(item.promise, input.signal).then((vec) => {
          results[item.index] = new Float32Array(vec);
        }),
      );
    }

    if (waitTasks.length > 0) {
      await Promise.all(waitTasks);
    }
    if (ownWorkPromise && !input.signal?.aborted) {
      await ownWorkPromise;
    }
    return results as Float32Array[];
  } finally {
    input.signal?.removeEventListener('abort', onCallerAbort);
    releaseWaiters(Boolean(input.signal?.aborted));
  }
}
