import path from 'node:path';
import type { MineruLocalSettings } from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { getLogger } from '@closure/shell-core/logger';
import { mineruProtocolTransport, type MineruProtocolTransport } from './mineruProtocol';
import type {
  MineruPrivateResourceManifest,
  MineruPrivateRuntimeOwner,
} from './documentParserRuntime';

/** Main-only ports from Root's existing resource/process owner. stop seals any
 * pending launch; join proves the entire owned tree empty, not just one PID.
 * Allocation cancellation must release an unreturned reservation itself. */
export interface MineruManagedLease {
  endpoint: string;
  privateStateRoot: string;
  environment: Readonly<Record<string, string>>;
  assertCurrent(): void;
  isRunning(): boolean;
  start(input: {
    executable: string;
    args: readonly string[];
    cwd: string;
    environment: Readonly<Record<string, string>>;
    windowsHide: true;
    shell: false;
    stdio: 'ignore';
    offline: true;
    signal: AbortSignal;
  }): Promise<void>;
  stop(reason: 'startup-failed' | 'owner-close', timeoutMs: number): Promise<void>;
  join(timeoutMs: number): Promise<{ empty: boolean }>;
  release(): Promise<void>;
}
export interface MineruManagedRuntimePorts {
  manifest: MineruPrivateResourceManifest;
  assertCurrent(): void;
  /** Uses Root's existing admission; this adapter has no task/resource queue. */
  acquire(tier: MineruLocalSettings['tier'], signal: AbortSignal): Promise<MineruManagedLease>;
  transport?: MineruProtocolTransport;
  startupTimeoutMs?: number;
  closeTimeoutMs?: number;
  healthPollMs?: number;
}
function bound<T>(
  work: Promise<T>,
  signal: AbortSignal,
  abortMessage = 'mineru-worker-start-aborted',
): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    return Promise.reject(new Error(abortMessage));
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error(abortMessage));
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new Error('mineru-worker-start-aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}
/** Concrete bounded private worker orchestration. Root supplies physical owned
 * process/resource primitives, not an endpoint callback. Normal stop-waiting
 * keeps the server and its Tasks metadata for reconciliation. */
export function createManagedDocumentParserRuntime(
  ports: MineruManagedRuntimePorts,
): MineruPrivateRuntimeOwner & { seal(): void; close(): Promise<void> } {
  const startup = ports.startupTimeoutMs ?? 60000,
    closingMs = ports.closeTimeoutMs ?? 15000,
    poll = ports.healthPollMs ?? 250;
  if (
    ![startup, closingMs, poll].every((x) => Number.isSafeInteger(x) && x > 0) ||
    startup > 300000 ||
    closingMs > 60000 ||
    poll > 5000
  )
    throw new Error('mineru-worker-deadline-invalid');
  // --tier is a service ceiling, not the first job's frozen requested tier.
  const ranks = ['flash', 'basic', 'standard', 'advanced'] as const;
  const ceiling = [...ports.manifest.calibratedTiers].sort(
    (a, b) => ranks.indexOf(b) - ranks.indexOf(a),
  )[0];
  let worker:
    | { lease: MineruManagedLease; tier: MineruLocalSettings['tier']; endpoint: string }
    | undefined;
  let starting: Promise<void> | undefined,
    closeFlight: Promise<void> | undefined,
    sealed = false,
    active = 0;
  let startupAbort: AbortController | undefined;
  const current = () => {
    ports.assertCurrent();
    if (sealed) throw new Error('mineru-worker-owner-sealed');
  };
  async function dispose(lease: MineruManagedLease, reason: 'startup-failed' | 'owner-close') {
    const deadline = new AbortController(),
      timer = setTimeout(() => deadline.abort(), closingMs);
    try {
      await bound(lease.stop(reason, closingMs), deadline.signal);
      const joined = await bound(lease.join(closingMs), deadline.signal);
      if (!joined.empty) throw new Error('mineru-worker-tree-not-empty');
      await bound(lease.release(), deadline.signal);
    } finally {
      clearTimeout(timer);
    }
  }
  async function start(tier: MineruLocalSettings['tier']) {
    const abort = new AbortController();
    startupAbort = abort;
    const timer = setTimeout(() => abort.abort(), startup);
    const startedAt = Date.now();
    let phase = 'acquire',
      lastHealthStatus: number | undefined,
      lastHealthError: string | undefined;
    let lease: MineruManagedLease | undefined;
    try {
      current();
      if (abort.signal.aborted) throw new Error('mineru-worker-start-aborted');
      getLogger().info(
        { phase, state: 'begin', elapsedMs: Date.now() - startedAt, aborted: abort.signal.aborted },
        'mineru-managed-startup',
      );
      lease = await bound(ports.acquire(tier, abort.signal), abort.signal);
      current();
      lease.assertCurrent();
      getLogger().info(
        {
          phase,
          state: 'complete',
          elapsedMs: Date.now() - startedAt,
          aborted: abort.signal.aborted,
        },
        'mineru-managed-startup',
      );
      phase = 'lease-validation';
      const endpoint = new URL(lease.endpoint);
      if (
        endpoint.protocol !== 'http:' ||
        endpoint.hostname !== '127.0.0.1' ||
        !endpoint.port ||
        endpoint.href !== `http://${endpoint.host}/`
      )
        throw new Error('mineru-worker-endpoint-invalid');
      const executable = path.join(ports.manifest.privateRoot, ports.manifest.workerRelativePath);
      assertWithinProject(ports.manifest.privateRoot, executable);
      if (
        !ports.manifest.resources.some(
          (x) => x.relativePath === ports.manifest.workerRelativePath,
        ) ||
        !/^mineru-api(?:\.exe)?$/i.test(path.basename(executable))
      )
        throw new Error('mineru-private-worker-unverified');
      if (!path.isAbsolute(lease.privateStateRoot))
        throw new Error('mineru-worker-state-root-invalid');
      for (const key of ['HOME', 'USERPROFILE', 'TEMP', 'TMP']) {
        const value = lease.environment[key];
        if (!value || !path.isAbsolute(value)) throw new Error('mineru-worker-environment-invalid');
        assertWithinProject(lease.privateStateRoot, value);
      }
      const environment = {
        ...lease.environment,
        MINERU_TELEMETRY_DISABLED: '1',
        HF_HUB_OFFLINE: '1',
        TRANSFORMERS_OFFLINE: '1',
        HF_DATASETS_OFFLINE: '1',
      };
      phase = 'launch';
      getLogger().info(
        { phase, state: 'begin', elapsedMs: Date.now() - startedAt, aborted: abort.signal.aborted },
        'mineru-managed-startup',
      );
      await bound(
        lease.start({
          executable,
          args: [
            '--host',
            '127.0.0.1',
            '--port',
            endpoint.port,
            '--tier',
            tier,
            '--upload-dir',
            path.join(lease.privateStateRoot, 'uploads'),
          ],
          cwd: ports.manifest.privateRoot,
          environment,
          windowsHide: true,
          shell: false,
          stdio: 'ignore',
          offline: true,
          signal: abort.signal,
        }),
        abort.signal,
      );
      getLogger().info(
        {
          phase,
          state: 'complete',
          elapsedMs: Date.now() - startedAt,
          aborted: abort.signal.aborted,
        },
        'mineru-managed-startup',
      );
      phase = 'health';
      getLogger().info(
        { phase, state: 'begin', elapsedMs: Date.now() - startedAt, aborted: abort.signal.aborted },
        'mineru-managed-startup',
      );
      while (true) {
        current();
        lease.assertCurrent();
        if (!lease.isRunning()) throw new Error('mineru-worker-exited-before-ready');
        try {
          const result = await bound(
            (ports.transport ?? mineruProtocolTransport)({
              url: endpoint.origin + '/v1/health',
              method: 'GET',
              headers: {},
              publicTarget: false,
              maxBytes: 65536,
              timeoutMs: Math.min(startup, 2500),
              signal: abort.signal,
            }),
            abort.signal,
          );
          lastHealthStatus = result.status;
          if (result.status === 200) break;
        } catch (error) {
          if (abort.signal.aborted) throw error;
          lastHealthError = (error instanceof Error ? error.message : String(error)).slice(0, 512);
        }
        await pause(poll, abort.signal);
      }
      current();
      lease.assertCurrent();
      worker = { lease, tier, endpoint: endpoint.origin };
      getLogger().info(
        {
          phase,
          state: 'complete',
          elapsedMs: Date.now() - startedAt,
          aborted: abort.signal.aborted,
        },
        'mineru-managed-startup',
      );
    } catch (error) {
      getLogger().warn(
        {
          phase,
          elapsedMs: Date.now() - startedAt,
          aborted: abort.signal.aborted,
          lastHealthStatus,
          lastHealthError,
          err: error,
        },
        'mineru-managed-startup-failed',
      );
      if (lease) {
        try {
          await dispose(lease, 'startup-failed');
        } catch {
          worker = { lease, tier, endpoint: lease.endpoint };
          sealed = true;
          throw new Error('mineru-worker-cleanup-unconfirmed');
        }
      }
      throw new Error(
        abort.signal.aborted ? 'mineru-worker-start-aborted' : 'mineru-worker-start-unavailable',
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
      if (startupAbort === abort) startupAbort = undefined;
    }
  }
  async function closeOnce(): Promise<void> {
    if (starting)
      try {
        await starting;
      } catch {
        /* start retains any unconfirmed cleanup lease */
      }
    if (active) throw new Error('mineru-worker-active-intake');
    if (worker) {
      const retained = worker;
      await dispose(retained.lease, 'owner-close');
      if (worker === retained) worker = undefined;
    }
  }
  const owner: MineruPrivateRuntimeOwner & { seal(): void; close(): Promise<void> } = {
    manifest: ports.manifest,
    assertCurrent() {
      current();
      worker?.lease.assertCurrent();
    },
    async withEndpoint(options, work) {
      current();
      if (!ports.manifest.calibratedTiers.includes(options.tier))
        throw new Error('mineru-worker-tier-not-calibrated');
      if (options.signal?.aborted) throw new Error('mineru-worker-wait-stopped');
      if (!worker) {
        starting ??= start(ceiling).finally(() => {
          starting = undefined;
        });
        if (options.signal) await bound(starting, options.signal, 'mineru-worker-wait-stopped');
        else await starting;
      }
      current();
      if (!worker || ranks.indexOf(options.tier) > ranks.indexOf(worker.tier))
        throw new Error('mineru-worker-tier-not-supported');
      worker.lease.assertCurrent();
      if (!worker.lease.isRunning()) throw new Error('mineru-worker-exited');
      if (options.signal?.aborted) throw new Error('mineru-worker-wait-stopped');
      active++;
      try {
        return await work(worker.endpoint);
      } finally {
        active--;
      }
    },
    seal() {
      sealed = true;
      startupAbort?.abort();
    },
    close() {
      owner.seal();
      if (closeFlight) return closeFlight;
      const flight = closeOnce();
      closeFlight = flight;
      void flight.then(
        () => {
          if (closeFlight === flight) closeFlight = undefined;
        },
        () => {
          if (closeFlight === flight) closeFlight = undefined;
        },
      );
      return flight;
    },
  };
  return owner;
}
