import {
  spawn,
  type ChildProcessWithoutNullStreams,
  type SpawnOptionsWithoutStdio,
} from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import type { DecisionPrepareOptions } from '@closure/model-protocols';
import { isDetachedProcessGroupSupported, terminateProcessTree } from '@closure/shared-contracts';
import type { LocalResources } from '@closure/shell-core/core/localResources';
import { activeChildGroups } from '@closure/shell-core/platform/activeChildGroups';
import { ResidencyOwner, type ResidencyBroker } from '../localEmbedding/owner/lifecycle';
import { LocalLlamaError } from '@closure/shell-core/model/localLlama/catalog';
import { buildMacosLlamaSpawnEnv } from './macosRuntimeSupport';
import { assertLocalLlamaResources, type LocalLlamaResources } from './resources';
import { removeLocalLlamaLeaseIfMatches, writeLocalLlamaLease } from './runtimeLease';
import { getHostPlatformAdapter } from '@closure/shell-core/platform/adapter';
import { attachWindowsProcessGuardian as attachWindowsJobGuardian } from '@closure/shell-core/platform/adapter/win32/processJob';
import type {
  AttachProcessGuardianOptions,
  InspectProcessIdentityOptions,
  LiveProcessIdentity,
  ProcessGuardianHandle as WindowsJobGuardianHandle,
} from '@closure/shell-core/platform/adapter/types';

const inspectLiveProcessIdentity = (pid: number, opts?: InspectProcessIdentityOptions) =>
  getHostPlatformAdapter().process.inspectProcessIdentity(pid, opts);

type AttachWindowsJobGuardianFn = (
  options: AttachProcessGuardianOptions,
) => WindowsJobGuardianHandle;
type InspectProcessIdentityFn = (
  pid: number,
  options?: InspectProcessIdentityOptions,
) => Promise<LiveProcessIdentity | null>;

export interface LocalLlamaRegistration {
  readonly endpoint: string;
  readonly modelRevision: string;
  readonly resourceIdentity: string;
  readonly epoch: number;
  readonly llama: NonNullable<DecisionPrepareOptions['llama']>;
}
export interface LocalLlamaDecisionBinding {
  readonly endpoint: string;
  readonly modelRevision?: string;
  readonly llama: NonNullable<DecisionPrepareOptions['llama']>;
}
export interface LocalLlamaDecisionRuntime {
  getRegistration?(): LocalLlamaRegistration | undefined;
  assertSelection(binding: LocalLlamaDecisionBinding): void;
  runDecision<T>(
    binding: LocalLlamaDecisionBinding,
    signal: AbortSignal,
    physical: (
      ownedSignal: AbortSignal,
      privateHeaders: Readonly<Record<string, string>>,
      liveEndpoint?: string,
    ) => Promise<T>,
  ): Promise<T>;
}
export interface LocalLlamaOwnerOptions {
  readonly resources: LocalResources;
  readonly release: LocalLlamaResources;
  readonly startupTimeoutMs?: number;
  readonly assertCurrent?: () => void;
  readonly onSettled?: () => void;
  /** Optional path to `runtime.lease.json` for 3-factor crash orphan recovery. */
  readonly leaseFilePath?: string;
  /** Bind managed Windows child to a `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object. */
  readonly enableWindowsJobObject?: boolean;
  /** Test seam for Job Object guardian attachment. */
  readonly attachJobGuardian?: AttachWindowsJobGuardianFn;
  /** Test seam for live process identity inspection. */
  readonly inspectProcessIdentity?: InspectProcessIdentityFn;
  /** Tests can substitute process creation, never resource admission/readiness. */
  readonly launch?: (
    executable: string,
    args: string[],
    options: SpawnOptionsWithoutStdio,
  ) => ChildProcessWithoutNullStreams;
}
interface Session {
  broker: ResidencyBroker;
  registration: LocalLlamaRegistration;
  signal: AbortSignal;
  headers: Readonly<Record<string, string>>;
  unload(): Promise<void>;
}

function environment(apiKey: string, runtimeRoot: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'SystemRoot',
    'WINDIR',
    'PATH',
    'TEMP',
    'TMP',
    'TMPDIR',
    'HOME',
    'USERPROFILE',
    'LANG',
    'LC_ALL',
    'XDG_CACHE_HOME',
    ...(process.platform === 'linux'
      ? ['VK_ICD_FILENAMES', 'VK_DRIVER_FILES', 'XDG_DATA_DIRS', 'XDG_RUNTIME_DIR']
      : []),
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (process.platform === 'linux' && runtimeRoot) {
    const existingLdPath = process.env.LD_LIBRARY_PATH;
    env.LD_LIBRARY_PATH = existingLdPath ? `${runtimeRoot}:${existingLdPath}` : runtimeRoot;
  }
  // No inherited LLAMA_ARG_* / HF configuration can select another model,
  // enable tools/router/downloads, bind another interface or replace this key.
  env.LLAMA_API_KEY = apiKey;
  return buildMacosLlamaSpawnEnv(env, runtimeRoot);
}
async function probe(
  endpoint: string,
  route: string,
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<{ status: number; body: unknown }> {
  const url = new URL(route, endpoint);
  const deadline = AbortSignal.timeout(2000);
  return new Promise((resolve, reject) => {
    const outgoing = request(
      url,
      { method: 'GET', agent: false, headers, signal: AbortSignal.any([signal, deadline]) },
      (incoming) => {
        if (incoming.statusCode! >= 300 && incoming.statusCode! < 400) {
          incoming.destroy();
          reject(new LocalLlamaError('probe-redirect-refused'));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        incoming.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 1024 * 1024) {
            incoming.destroy();
            reject(new LocalLlamaError('probe-size-limit'));
          } else chunks.push(chunk);
        });
        incoming.on('error', reject);
        incoming.on('aborted', () => reject(new LocalLlamaError('probe-incomplete')));
        incoming.on('end', () => {
          try {
            resolve({
              status: incoming.statusCode ?? 0,
              body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
            });
          } catch {
            reject(new LocalLlamaError('probe-invalid-json'));
          }
        });
      },
    );
    outgoing.on('error', reject);
    outgoing.end();
  });
}
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { name?: unknown; code?: unknown };
  return (
    record.name === 'AbortError' || record.name === 'CanceledError' || record.code === 'ABORT_ERR'
  );
}
async function tryBindLoopbackPort(port: number): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const probeServer = createServer();
    probeServer.unref();
    probeServer.once('error', (error: NodeJS.ErrnoException) => {
      if (port !== 0 && (error.code === 'EADDRINUSE' || error.code === 'EACCES')) {
        resolve(null);
      } else {
        reject(error);
      }
    });
    probeServer.listen(port, '127.0.0.1', () => {
      const address = probeServer.address() as AddressInfo | null;
      const resolvedPort = address && typeof address.port === 'number' ? address.port : null;
      probeServer.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(resolvedPort);
      });
    });
  });
}
async function resolveAvailableLoopbackPort(preferredPort: number): Promise<number> {
  const preferred = await tryBindLoopbackPort(preferredPort);
  if (preferred !== null) return preferred;
  const fallback = await tryBindLoopbackPort(0);
  if (fallback === null || fallback < 1) {
    throw new LocalLlamaError('loopback-port-unavailable');
  }
  return fallback;
}
async function delay(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 50);
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** One retained llama-server. ResidencyOwner owns replacement/epoch fences;
 * LocalResources remains the sole physical scheduler. No model-role qualification. */
export class LocalLlamaOwner implements LocalLlamaDecisionRuntime {
  private stopped = false;
  private opening?: Promise<LocalLlamaRegistration>;
  private closing?: Promise<void>;
  private readonly preferredEndpoint: string;
  private readonly lifecycle: ResidencyOwner<Session>;
  private readonly flights = new Set<Promise<unknown>>();
  private readonly settledListeners = new Set<() => void>();
  constructor(private readonly options: LocalLlamaOwnerOptions) {
    assertLocalLlamaResources(options.release);
    const timeout = options.startupTimeoutMs ?? 120_000;
    if (!Number.isSafeInteger(timeout) || timeout < 1)
      throw new LocalLlamaError('startup-timeout-invalid');
    this.preferredEndpoint = `http://127.0.0.1:${options.release.catalog.port}/v1/systemone`;
    this.lifecycle = new ResidencyOwner((epoch, retain, signal) =>
      this.start(epoch, retain, signal, timeout),
    );
  }
  isAlive(): boolean {
    const session = this.lifecycle.residency;
    return (
      !this.stopped &&
      Boolean(session && !session.broker.settled && session.broker.evidence.accepting)
    );
  }
  getRegistration(): LocalLlamaRegistration | undefined {
    if (!this.isAlive()) return undefined;
    return structuredClone(this.lifecycle.residency!.registration);
  }
  onSettled(listener: () => void): () => void {
    this.settledListeners.add(listener);
    return () => {
      this.settledListeners.delete(listener);
    };
  }
  private notifySettled(): void {
    try {
      this.options.onSettled?.();
    } catch {
      /* ignore listener failure */
    }
    for (const listener of [...this.settledListeners]) {
      try {
        listener();
      } catch {
        /* ignore listener failure */
      }
    }
  }
  open(signal?: AbortSignal): Promise<LocalLlamaRegistration> {
    if (this.stopped) return Promise.reject(new LocalLlamaError('admission-stopped'));
    if (this.opening || (this.lifecycle.residency && !this.lifecycle.residency.broker.settled))
      return Promise.reject(new LocalLlamaError('owner-busy'));
    this.opening = this.schedule('load', signal, async (owned) => {
      const abort = () => this.lifecycle.residency?.broker.stopAdmission();
      owned.addEventListener('abort', abort, { once: true });
      try {
        owned.throwIfAborted();
        const session = await this.lifecycle.open();
        if (this.stopped || owned.aborted) {
          await session.broker.retireFailed();
          throw new LocalLlamaError('opening-cancelled');
        }
        return structuredClone(session.registration);
      } finally {
        owned.removeEventListener('abort', abort);
      }
    }).finally(() => {
      this.opening = undefined;
    });
    return this.opening;
  }
  private active(): Session {
    this.options.assertCurrent?.();
    const session = this.lifecycle.residency;
    if (this.stopped || !session || session.broker.settled || !session.broker.evidence.accepting)
      throw new LocalLlamaError('runtime-unavailable');
    assertLocalLlamaResources(this.options.release);
    return session;
  }
  assertSelection(binding: LocalLlamaDecisionBinding): void {
    const actual = this.active().registration;
    const wanted = binding.llama;
    const endpointMatches =
      binding.endpoint === actual.endpoint || binding.endpoint === this.preferredEndpoint;
    if (
      !endpointMatches ||
      binding.modelRevision !== actual.modelRevision ||
      wanted.modelId !== actual.llama.modelId ||
      wanted.serverRevision !== actual.llama.serverRevision ||
      wanted.maxChoices > actual.llama.maxChoices ||
      wanted.questionTypes.some((type) => !actual.llama.questionTypes.includes(type)) ||
      wanted.imageMimeTypes?.some((type) => !actual.llama.imageMimeTypes?.includes(type))
    )
      throw new LocalLlamaError('selection-binding');
  }
  async runDecision<T>(
    binding: LocalLlamaDecisionBinding,
    signal: AbortSignal,
    physical: (
      ownedSignal: AbortSignal,
      privateHeaders: Readonly<Record<string, string>>,
      liveEndpoint?: string,
    ) => Promise<T>,
  ): Promise<T> {
    this.assertSelection(binding);
    const captured = this.active();
    return this.schedule('execute', signal, async (owned) => {
      this.assertSelection(binding);
      if (this.active() !== captured) throw new LocalLlamaError('residency-changed');
      const combined = AbortSignal.any([owned, captured.signal]);
      // Track the active execution promise so residency retirement waits for in-flight I/O.
      const flight: Promise<T> = (async () => {
        try {
          combined.throwIfAborted();
          return await physical(combined, captured.headers, captured.registration.endpoint);
        } catch (error) {
          const callerAborted = owned.aborted || isAbortError(error);
          if (callerAborted && !captured.signal.aborted && !captured.broker.settled) {
            // Single-request cancellation should NOT kill a healthy resident llama-server.
            // Probe /health to confirm the server is still responsive; only retireFailed()
            // when the process crashed, disconnected, or fails the health check.
            let healthy = false;
            try {
              const health = await probe(
                captured.registration.endpoint,
                '/health',
                {},
                captured.signal,
              );
              healthy = health.status === 200 && object(health.body) && health.body.status === 'ok';
            } catch {
              healthy = false;
            }
            if (healthy) {
              throw error;
            }
          }
          // Non-abort failure (timeout/crash) or failed health probe: observe exact process exit.
          await captured.broker.retireFailed();
          throw error;
        }
      })();
      this.flights.add(flight);
      try {
        return await flight;
      } finally {
        this.flights.delete(flight);
      }
    });
  }
  stopAdmission(): void {
    this.stopped = true;
    this.lifecycle.residency?.broker.stopAdmission();
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopAdmission();
    this.closing = (async () => {
      // An opening load has its retained process already; stop wakes its probes.
      try {
        await this.opening;
      } catch {
        /* opening already performs owned retirement */
      }
      const current = this.lifecycle.residency;
      if (current && !current.broker.settled)
        await this.schedule('load', undefined, () => this.lifecycle.shutdown());
      await Promise.allSettled([...this.flights]);
    })();
    return this.closing;
  }
  private async schedule<T>(
    resource: 'load' | 'execute',
    signal: AbortSignal | undefined,
    work: (owned: AbortSignal) => Promise<T>,
  ): Promise<T> {
    let physical: Promise<T> | undefined;
    try {
      return await this.options.resources.runPhysical(
        { resource, requestId: `local-llama:${randomUUID()}`, priority: 'foreground', signal },
        (owned) => {
          physical = work(owned);
          return physical;
        },
      );
    } catch (error) {
      // A complete physical receipt is retained even if logical cancellation
      // won the outer race. The executor accounts for it before checking signal.
      if (physical) {
        try {
          return await physical;
        } catch (failure) {
          if (!signal?.aborted) throw failure;
        }
      }
      throw error;
    }
  }
  private async start(
    epoch: number,
    retain: (session: Session) => void,
    opening: AbortSignal,
    timeout: number,
  ): Promise<Session> {
    if (this.stopped) throw new LocalLlamaError('admission-stopped');
    this.options.assertCurrent?.();
    const release = this.options.release;
    assertLocalLlamaResources(release);
    const { catalog } = release;
    const port = await resolveAvailableLoopbackPort(catalog.port);
    opening.throwIfAborted();
    const endpoint = `http://127.0.0.1:${port}/v1/systemone`;
    const key = randomBytes(32).toString('hex');
    const headers = Object.freeze({ Authorization: `Bearer ${key}` });
    const args = [
      '-m',
      release.modelPath,
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--alias',
      catalog.model.id,
      '--ctx-size',
      String(catalog.contextSize),
      '--threads',
      String(catalog.threads),
      '--n-gpu-layers',
      String(catalog.gpuLayers),
      '--parallel',
      '1',
      '--no-cont-batching',
      '--no-webui',
      '--offline',
      ...(release.projectorPath ? ['--mmproj', release.projectorPath] : []),
    ];
    const detached = isDetachedProcessGroupSupported();
    const child = (
      this.options.launch ??
      ((executable, values, opts) =>
        spawn(executable, values, { ...opts, stdio: ['pipe', 'pipe', 'pipe'] }))
    )(release.executable, args, {
      shell: false,
      windowsHide: true,
      detached,
      cwd: release.runtimeRoot,
      env: environment(key, release.runtimeRoot),
    });
    const untrackChildGroup = activeChildGroups.track(child.pid, 'local-llama');
    child.stdin.end();
    child.stdout.on('data', () => {});
    child.stderr.on('data', () => {});
    let closed = false,
      state: 'active' | 'stopping' | 'failed' | 'exited' = 'stopping',
      accepting = false;
    let exit: { code: number | null; signal: string | null } | null = null;
    const stopped = new AbortController();
    let stopping: Promise<void> | undefined;
    const childPid = child.pid;
    const leaseFilePath = this.options.leaseFilePath;
    let guardianHandle: WindowsJobGuardianHandle | undefined;
    if (
      childPid !== undefined &&
      (this.options.enableWindowsJobObject || this.options.attachJobGuardian)
    ) {
      const attach = this.options.attachJobGuardian ?? attachWindowsJobGuardian;
      guardianHandle = attach({
        childPid,
        parentPid: process.pid,
        expectedExecutablePath: release.executable,
      });
    }
    let leaseSync: Promise<void> = Promise.resolve();
    if (childPid !== undefined && (guardianHandle || leaseFilePath)) {
      const startedAt = new Date().toISOString();
      leaseSync = (async () => {
        let identity: { executablePath: string; createTime: string } | undefined;
        if (guardianHandle) {
          const attached = await guardianHandle.attached.catch(() => null);
          if (attached?.executablePath && attached.createTime) {
            identity = { executablePath: attached.executablePath, createTime: attached.createTime };
          }
        }
        if (!identity && leaseFilePath && !closed && !stopped.signal.aborted) {
          const inspect = this.options.inspectProcessIdentity ?? inspectLiveProcessIdentity;
          const live = await inspect(childPid, { signal: stopped.signal }).catch(() => null);
          if (live) {
            identity = { executablePath: live.executablePath, createTime: live.createTime };
          }
        }
        if (identity && leaseFilePath && !closed) {
          await writeLocalLlamaLease(leaseFilePath, {
            pid: childPid,
            executablePath: identity.executablePath,
            createTime: identity.createTime,
            startedAt,
          }).catch(() => {});
        }
      })();
    }
    let cleanupDone: Promise<void> | undefined;
    const cleanupGuardianAndLease = (): Promise<void> =>
      (cleanupDone ??= (async () => {
        // Dispose guardian first (child has already exited) so any still-compiling
        // PowerShell guardian terminates immediately and unblocks `guardianHandle.attached`
        // instead of stalling `leaseSync` up to 10s past `will-quit`'s 6s grace budget.
        if (guardianHandle) {
          await guardianHandle.dispose().catch(() => {});
        }
        await leaseSync.catch(() => {});
        if (leaseFilePath && childPid !== undefined) {
          await removeLocalLlamaLeaseIfMatches(leaseFilePath, childPid).catch(() => {});
        }
      })());
    const observed = new Promise<void>((resolve) => {
      child.once('error', () => {
        untrackChildGroup();
        state = 'failed';
        accepting = false;
        stopped.abort(new LocalLlamaError('process-failed'));
      });
      child.once('close', (code, signal) => {
        untrackChildGroup();
        closed = true;
        state = 'exited';
        accepting = false;
        exit = { code, signal };
        stopped.abort(new LocalLlamaError('process-exited'));
        this.notifySettled();
        void cleanupGuardianAndLease();
        resolve();
      });
    });
    const stopAdmission = () => {
      accepting = false;
      if (!closed) state = 'stopping';
      stopped.abort(new LocalLlamaError('admission-stopped'));
    };
    const stop = (force: boolean): Promise<void> => {
      stopAdmission();
      return (stopping ??= (async () => {
        if (!closed && !force) {
          if (
            process.platform !== 'win32' &&
            typeof child.pid === 'number' &&
            Number.isSafeInteger(child.pid) &&
            child.pid > 0
          ) {
            try {
              process.kill(-child.pid, 'SIGTERM');
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
                try {
                  child.kill('SIGTERM');
                } catch {
                  /* ignore */
                }
              } else if (!closed) {
                try {
                  child.kill('SIGTERM');
                } catch {
                  /* ignore */
                }
              }
            }
          } else {
            child.kill('SIGTERM');
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            observed,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 500);
            }),
          ]);
          if (timer) clearTimeout(timer);
        }
        if (!closed) {
          try {
            if (childPid !== undefined) {
              await terminateProcessTree(childPid, {
                graceSignal: force ? 'SIGKILL' : 'SIGTERM',
                graceMs: force ? 0 : 500,
                forceKillWaitMs: 300,
                detachedGroup: detached,
                unrefTimers: true,
                isExited: () => closed,
              });
            }
            if (!closed) {
              try {
                child.kill('SIGKILL');
              } catch {
                /* ignore */
              }
            }
          } catch {
            if (!closed) {
              try {
                child.kill('SIGKILL');
              } catch {
                state = 'failed';
              }
            }
          }
        }
        await observed;
        await cleanupGuardianAndLease();
      })());
    };
    const session: Session = {
      broker: {
        get settled() {
          return closed;
        },
        get evidence() {
          return { state, accepting, exit };
        },
        stopAdmission,
        normalShutdown: () => stop(false),
        retireFailed: () => stop(true),
      },
      registration: {
        endpoint,
        modelRevision: catalog.model.revision,
        resourceIdentity: release.identity,
        epoch,
        llama: {
          modelId: catalog.model.id,
          serverRevision: catalog.serverRevision,
          questionTypes: [...catalog.model.questionTypes],
          maxChoices: catalog.model.maxChoices,
          ...(catalog.model.imageMimeTypes
            ? { imageMimeTypes: [...catalog.model.imageMimeTypes] }
            : {}),
        },
      },
      signal: stopped.signal,
      headers,
      unload: async () => {
        stopAdmission();
        await Promise.allSettled([...this.flights]);
      },
    };
    retain(session);
    const deadline = AbortSignal.timeout(timeout);
    const signal = AbortSignal.any([opening, stopped.signal, deadline]);
    try {
      for (;;) {
        signal.throwIfAborted();
        let health;
        try {
          health = await probe(endpoint, '/health', {}, signal);
        } catch (error) {
          signal.throwIfAborted();
          if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw error;
          await delay(signal);
          continue;
        }
        if (health.status === 503) {
          await delay(signal);
          continue;
        }
        if (health.status !== 200 || !object(health.body) || health.body.status !== 'ok')
          throw new LocalLlamaError('health-invalid');
        break;
      }
      // Public /health alone cannot identify our process. The private key must
      // be required and accepted by the model endpoint of this exact residency.
      const unauthorized = await probe(endpoint, '/v1/models', {}, signal);
      if (unauthorized.status !== 401) throw new LocalLlamaError('private-endpoint-unverified');
      const models = await probe(endpoint, '/v1/models', headers, signal);
      const data = object(models.body) ? models.body.data : undefined;
      const model = Array.isArray(data) && data.length === 1 ? data[0] : undefined;
      const architecture =
        object(model) && object(model.architecture) ? model.architecture : undefined;
      if (
        models.status !== 200 ||
        !object(model) ||
        model.id !== catalog.model.id ||
        !Array.isArray(architecture?.output_modalities) ||
        !architecture.output_modalities.includes('decisions') ||
        !Array.isArray(architecture.input_modalities) ||
        !architecture.input_modalities.includes('text') ||
        (catalog.model.imageMimeTypes?.length && !architecture.input_modalities.includes('image'))
      )
        throw new LocalLlamaError('loaded-model-capability-mismatch');
      release.assertCurrent();
      signal.throwIfAborted();
      accepting = true;
      state = 'active';
      return session;
    } catch (error) {
      await stop(true);
      throw error;
    }
  }
}
