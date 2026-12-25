import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import {
  cliDiscoveryResultSchema,
  cliCapabilitySchema,
  cliExecutionSourceSchema,
  isCliProtocol,
  type CliDiscoveryInput,
  type CliDiscoveryResult,
  type CliProtocol,
  type CliProviderAdapter,
  type CliExecutionSource,
  type ResolvedModel,
  type CliPreparedTurn,
} from '@closure/shared-contracts';
import {
  bindPreparedReleaseValidation,
  retirePreparedReleaseValidations,
} from './nativeReleaseGuard';

const adapters = new Map<CliProtocol, CliProviderAdapter>();
const CLI_DISCOVERY_CACHE_TTL_MS = 90_000;
const CLI_DISCOVERY_CACHE_MAX_ENTRIES = 32;
const cliDiscoveryCache = new Map<string, { expiresAt: number; result: CliDiscoveryResult }>();
const inFlightCliDiscoveries = new Map<string, Promise<CliDiscoveryResult>>();
let cliDiscoveryCacheEpoch = 0;

function cliDiscoveryCacheKey(input: CliDiscoveryInput): string {
  return `${input.protocol}::${input.executable ?? ''}::${input.configRef ?? ''}`;
}

export function invalidateCliDiscoveryCache(protocol?: CliProtocol): void {
  cliDiscoveryCacheEpoch += 1;
  if (!protocol) {
    cliDiscoveryCache.clear();
    inFlightCliDiscoveries.clear();
    return;
  }
  const prefix = `${protocol}::`;
  for (const key of cliDiscoveryCache.keys()) {
    if (key.startsWith(prefix)) cliDiscoveryCache.delete(key);
  }
  for (const key of inFlightCliDiscoveries.keys()) {
    if (key.startsWith(prefix)) inFlightCliDiscoveries.delete(key);
  }
}
const MAX_LAUNCH_FILE_BYTES = 512 * 1024 * 1024;
const activeTurns = new Set<{ protocol: CliProtocol; cancel: () => Promise<void> }>();
export function registerActiveCliTurn(
  protocol: CliProtocol,
  cancel: () => Promise<void>,
): () => void {
  const turn = { protocol, cancel };
  activeTurns.add(turn);
  return () => {
    activeTurns.delete(turn);
  };
}
export async function cancelCliProviderTurns(protocol: CliProtocol): Promise<void> {
  await Promise.all(
    [...activeTurns].filter((turn) => turn.protocol === protocol).map((turn) => turn.cancel()),
  );
}

export function registerCliProviderAdapter(adapter: CliProviderAdapter): () => void {
  if (adapter.protocol === 'codex-cli') throw new Error('codex-cli-retired-manual-reselect');
  if (adapters.has(adapter.protocol))
    throw new Error(`cli-provider-already-registered:${adapter.protocol}`);
  adapters.set(adapter.protocol, adapter);
  invalidateCliDiscoveryCache(adapter.protocol);
  return () => {
    if (adapters.get(adapter.protocol) === adapter) {
      adapters.delete(adapter.protocol);
      invalidateCliDiscoveryCache(adapter.protocol);
    }
  };
}
export function getCliProviderAdapter(protocol: CliProtocol): CliProviderAdapter | undefined {
  return protocol === 'codex-cli' ? undefined : adapters.get(protocol);
}
export async function discoverCliProvider(
  input: CliDiscoveryInput,
  signal?: AbortSignal,
  options?: { readonly forceRefresh?: boolean },
): Promise<CliDiscoveryResult> {
  if (signal?.aborted)
    throw signal.reason ?? new DOMException('CLI discovery aborted', 'AbortError');
  if (input.protocol === 'codex-cli')
    return {
      protocol: input.protocol,
      status: 'unavailable',
      checkedAt: Date.now(),
      models: [],
      detail: 'codex-cli-retired-manual-reselect',
    };
  const adapter = adapters.get(input.protocol);
  if (!adapter)
    return {
      protocol: input.protocol,
      status: 'unavailable',
      checkedAt: Date.now(),
      models: [],
      detail: `cli-provider-not-installed:${input.protocol}`,
    };

  const cacheKey = cliDiscoveryCacheKey(input);
  const now = Date.now();
  if (!options?.forceRefresh) {
    const cached = cliDiscoveryCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return structuredClone(cached.result);
    if (cached) cliDiscoveryCache.delete(cacheKey);
  }

  let pending = options?.forceRefresh ? undefined : inFlightCliDiscoveries.get(cacheKey);
  if (!pending) {
    const capturedEpoch = cliDiscoveryCacheEpoch;
    const sharedPromise = (async (): Promise<CliDiscoveryResult> => {
      const result = cliDiscoveryResultSchema.parse(await adapter.discover(input, undefined));
      if (result.protocol !== input.protocol) throw new Error('cli-discovery-provider-mismatch');
      if (
        result.status !== 'ready' &&
        result.models.some((model) => model.availability === 'available')
      ) {
        throw new Error('cli-discovery-availability-without-readiness');
      }
      if (capturedEpoch === cliDiscoveryCacheEpoch) {
        if (cliDiscoveryCache.size >= CLI_DISCOVERY_CACHE_MAX_ENTRIES) {
          const oldest = cliDiscoveryCache.keys().next().value;
          if (oldest !== undefined) cliDiscoveryCache.delete(oldest);
        }
        cliDiscoveryCache.set(cacheKey, {
          expiresAt: Date.now() + CLI_DISCOVERY_CACHE_TTL_MS,
          result: structuredClone(result),
        });
      }
      return result;
    })();
    pending = sharedPromise;
    inFlightCliDiscoveries.set(cacheKey, sharedPromise);
    void sharedPromise
      .finally(() => {
        if (inFlightCliDiscoveries.get(cacheKey) === sharedPromise) {
          inFlightCliDiscoveries.delete(cacheKey);
        }
      })
      .catch(() => undefined);
  }

  const settled = signal
    ? await new Promise<CliDiscoveryResult>((resolve, reject) => {
        const onAbort = () =>
          reject(signal.reason ?? new DOMException('CLI discovery aborted', 'AbortError'));
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        pending!.then(
          (val) => {
            signal.removeEventListener('abort', onAbort);
            resolve(val);
          },
          (err) => {
            signal.removeEventListener('abort', onAbort);
            reject(err);
          },
        );
      })
    : await pending;
  return structuredClone(settled);
}

export async function qualifyCliProviderTurn(
  adapter: CliProviderAdapter,
  input: CliDiscoveryInput & { readonly modelId: string },
  signal?: AbortSignal,
) {
  if (input.protocol !== adapter.protocol || signal?.aborted)
    throw new Error('cli-native-qualification-identity-invalid');
  return cliCapabilitySchema.parse(
    adapter.qualifyTurn ? await adapter.qualifyTurn(input, signal) : adapter.capabilities,
  );
}

function assertResolutionActive(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw signal.reason ?? new DOMException('CLI resolution aborted', 'AbortError');
}
async function launchFileHash(file: string, signal?: AbortSignal): Promise<string> {
  assertResolutionActive(signal);
  if (!isAbsolute(file)) throw new Error('cli-native-launch-file-invalid');
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile() || info.size > MAX_LAUNCH_FILE_BYTES)
    throw new Error('cli-native-executable-unavailable');
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file, { signal, highWaterMark: 1024 * 1024 })) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > MAX_LAUNCH_FILE_BYTES) throw new Error('cli-native-launch-file-unbounded');
    hash.update(chunk);
  }
  assertResolutionActive(signal);
  return hash.digest('hex');
}
/** Source configuration can change only on a fresh invocation, never mid turn. */
export function assertCliExecutionSelection(
  source: CliExecutionSource,
  model: ResolvedModel,
): void {
  const actual = cliExecutionSourceSchema.parse(source);
  if (
    model.protocol !== actual.protocol ||
    model.cliConfigRef !== actual.configRef ||
    model.cliExecutable !== actual.configuredExecutable ||
    (model.cliExecutable === undefined ? 'auto' : 'explicit') !== actual.selection
  ) {
    throw new Error('cli-native-execution-configuration-changed');
  }
}
/** Detect changes to the known launch files; this is not an OS execution lock. */
export async function assertCliExecutionFiles(
  source: CliExecutionSource,
  signal?: AbortSignal,
): Promise<void> {
  cliExecutionSourceSchema.parse(source);
  for (const file of source.artifacts) {
    if ((await launchFileHash(file.path, signal)) !== file.sha256)
      throw new Error('cli-native-executable-source-changed');
  }
  assertResolutionActive(signal);
}
export interface CliExecutionScope {
  readonly projectPath: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly conversationId: string;
}
const claimedPreparedTurns = new WeakSet<CliPreparedTurn>();
const configurationCheckFailures = new WeakSet<object>();
export function isCliConfigurationCheckFailure(error: unknown): boolean {
  return error !== null && typeof error === 'object' && configurationCheckFailures.has(error);
}
function ownPreparedTurn(
  raw: CliPreparedTurn,
  model: ResolvedModel,
  executable: string,
  scope: CliExecutionScope,
  signal?: AbortSignal,
): CliPreparedTurn {
  const expected = Object.freeze({
    ...scope,
    protocol: model.protocol,
    keyId: model.keyId,
    modelId: model.modelId,
    configRef: model.cliConfigRef,
  });
  let consumed = false,
    closed = false;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (!closing) {
      closed = true;
      retirePreparedReleaseValidations(owned);
      signal?.removeEventListener('abort', aborted);
      closing = Promise.resolve().then(() => raw.close());
    }
    return closing;
  };
  // The rejection remains in closing and is observed by the owning finally.
  const aborted = () => {
    void close().catch(() => undefined);
  };
  const assertCurrent = async (current: AbortSignal): Promise<void> => {
    try {
      assertResolutionActive(signal);
      assertResolutionActive(current);
      if (closed) throw new Error('cli-native-configuration-witness-unavailable');
      await raw.assertCurrent(signal ? AbortSignal.any([signal, current]) : current);
      assertResolutionActive(signal);
      assertResolutionActive(current);
      if (closed) throw new Error('cli-native-configuration-witness-unavailable');
    } catch (error) {
      if (error !== null && typeof error === 'object') configurationCheckFailures.add(error);
      throw error;
    }
  };
  signal?.addEventListener('abort', aborted, { once: true });
  const owned: CliPreparedTurn = {
    qualification: raw.qualification,
    assertCurrent,
    async run(input, callbacks) {
      if (
        input.protocol !== expected.protocol ||
        input.keyId !== expected.keyId ||
        input.modelId !== expected.modelId ||
        input.executable !== executable ||
        input.configRef !== expected.configRef ||
        input.projectPath !== expected.projectPath ||
        input.sessionId !== expected.sessionId ||
        input.requestId !== expected.requestId ||
        input.nativeReference.conversationId !== expected.conversationId ||
        input.nativeReference.originalRequestId !== expected.requestId
      ) {
        throw new Error('cli-native-configuration-lease-scope-mismatch');
      }
      if (closed || consumed) throw new Error('cli-native-configuration-lease-consumed');
      consumed = true;
      const release = bindPreparedReleaseValidation(raw, owned, input, callbacks);
      try {
        await assertCurrent(input.signal);
        return await raw.run(input, callbacks);
      } finally {
        release();
      }
    },
    close,
  };
  return owned;
}

/** Claims and wraps a fresh `CliPreparedTurn` with scope + release-validation binding. */
export async function reprepareOwnedCliTurn(params: {
  readonly adapter: Pick<CliProviderAdapter, 'protocol' | 'prepareTurn'>;
  readonly model: ResolvedModel;
  readonly executable: string;
  readonly scope: CliExecutionScope;
  readonly signal?: AbortSignal;
}): Promise<CliPreparedTurn> {
  const { adapter, model, executable, scope, signal } = params;
  assertResolutionActive(signal);
  if (!isCliProtocol(adapter.protocol) || !adapter.prepareTurn)
    throw new Error('cli-native-configuration-preparation-required');
  const raw = await adapter.prepareTurn(
    {
      protocol: adapter.protocol,
      executable,
      ...(model.cliConfigRef === undefined ? {} : { configRef: model.cliConfigRef }),
      modelId: model.modelId,
      ...(model.vision === undefined ? {} : { modelVision: model.vision }),
    },
    signal,
  );
  if (claimedPreparedTurns.has(raw))
    throw new Error('cli-native-configuration-lease-already-owned');
  claimedPreparedTurns.add(raw);
  return ownPreparedTurn(raw, model, executable, scope, signal);
}
export interface QualifiedCliExecution {
  readonly resolved: ResolvedModel & { cliExecutable: string };
  readonly capabilities: import('@closure/shared-contracts').CliCapabilities;
  readonly source: CliExecutionSource;
  /** Process-local only; never spread this object into controls or invocation facts. */
  readonly prepared?: CliPreparedTurn;
}
/** Resolve auto exactly once. Qualification and dispatch receive that same pin. */
export async function qualifyCliExecution(
  adapter: CliProviderAdapter,
  model: ResolvedModel,
  signal?: AbortSignal,
  frozenSource?: CliExecutionSource,
  options: { captureArtifacts?: false; scope?: CliExecutionScope } = {},
): Promise<QualifiedCliExecution> {
  assertResolutionActive(signal);
  if (!isCliProtocol(model.protocol) || adapter.protocol !== model.protocol)
    throw new Error('cli-native-qualification-identity-invalid');
  if (frozenSource) assertCliExecutionSelection(frozenSource, model);
  // Completed replay returns before this seam. An unfinished original cannot
  // recreate its former credential material from a same-path reference.
  if (options.captureArtifacts !== false && frozenSource && adapter.resolveExecutable)
    throw new Error('cli-native-configuration-witness-unavailable');
  if (options.captureArtifacts !== false && adapter.resolveExecutable && !adapter.prepareTurn)
    throw new Error('cli-native-configuration-preparation-required');
  if (options.captureArtifacts !== false && adapter.prepareTurn && !options.scope)
    throw new Error('cli-native-configuration-lease-scope-unavailable');
  const configured = {
    protocol: model.protocol,
    ...(model.cliExecutable === undefined ? {} : { executable: model.cliExecutable }),
    ...(model.cliConfigRef === undefined ? {} : { configRef: model.cliConfigRef }),
  };
  // Explicit legacy injected carriers remain supported; production automatic
  // installation selection must come from the provider's actual resolver.
  let executable =
    frozenSource?.executable ??
    (adapter.resolveExecutable
      ? await adapter.resolveExecutable(configured, signal)
      : model.cliExecutable);
  if (!executable?.trim()) throw new Error('cli-native-executable-resolution-unavailable');
  if (adapter.resolveExecutable && !isAbsolute(executable))
    throw new Error('cli-native-executable-resolution-invalid');
  if (!frozenSource && adapter.resolveExecutable) executable = await realpath(executable);
  assertResolutionActive(signal);
  if (frozenSource) await assertCliExecutionFiles(frozenSource, signal);
  const before =
    adapter.resolveExecutable && options.captureArtifacts !== false
      ? await launchFileHash(executable, signal)
      : undefined;
  let prepared: CliPreparedTurn | undefined;
  try {
    if (options.captureArtifacts !== false && adapter.prepareTurn) {
      prepared = await reprepareOwnedCliTurn({
        adapter,
        model,
        executable,
        scope: options.scope!,
        signal,
      });
    }
    const qualification =
      prepared?.qualification ??
      (adapter.qualifyTurn
        ? await adapter.qualifyTurn(
            {
              ...configured,
              executable,
              modelId: model.modelId,
              ...(model.vision === undefined ? {} : { modelVision: model.vision }),
            },
            signal,
          )
        : adapter.capabilities);
    assertResolutionActive(signal);
    const capabilities = cliCapabilitySchema.parse(qualification);
    const version =
      'executableVersion' in qualification ? qualification.executableVersion : undefined;
    const extraFiles =
      'executableArtifacts' in qualification ? qualification.executableArtifacts : undefined;
    if (version !== undefined && (typeof version !== 'string' || !version.trim()))
      throw new Error('cli-native-executable-version-invalid');
    if (adapter.resolveExecutable && version === undefined)
      throw new Error('cli-native-executable-version-unqualified');
    if (
      extraFiles !== undefined &&
      (!Array.isArray(extraFiles) ||
        extraFiles.some((file) => typeof file !== 'string' || !isAbsolute(file)))
    )
      throw new Error('cli-native-launch-file-invalid');
    const files =
      before === undefined ? [] : [...new Set([executable, ...(extraFiles ?? [])])].sort();
    if (files.length > 8) throw new Error('cli-native-launch-files-unbounded');
    const artifacts: CliExecutionSource['artifacts'] = [];
    for (const file of files)
      artifacts.push({ path: file, sha256: await launchFileHash(file, signal) });
    if (
      before !== undefined &&
      artifacts.find((file) => file.path === executable)?.sha256 !== before
    )
      throw new Error('cli-native-executable-source-changed');
    const source = cliExecutionSourceSchema.parse({
      version: 1,
      protocol: model.protocol,
      selection: model.cliExecutable === undefined ? 'auto' : 'explicit',
      executable,
      ...(model.cliExecutable === undefined ? {} : { configuredExecutable: model.cliExecutable }),
      ...(model.cliConfigRef === undefined ? {} : { configRef: model.cliConfigRef }),
      ...(version === undefined ? {} : { executableVersion: version }),
      artifacts,
    });
    if (
      frozenSource &&
      JSON.stringify(source) !== JSON.stringify(cliExecutionSourceSchema.parse(frozenSource))
    )
      throw new Error('cli-native-executable-source-changed');
    for (const file of source.artifacts) Object.freeze(file);
    Object.freeze(source.artifacts);
    if (prepared) await prepared.assertCurrent(signal ?? new AbortController().signal);
    return {
      resolved: { ...model, cliExecutable: executable },
      capabilities,
      source: Object.freeze(source),
      ...(prepared ? { prepared } : {}),
    };
  } catch (error) {
    try {
      await prepared?.close();
    } catch {
      if (error instanceof Error) Object.assign(error, { configurationCleanupFailed: true });
    }
    throw error;
  }
}
