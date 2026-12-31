import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { CodexCliError } from '@closure/model-protocols/codex-cli';
import {
  applyManagedRefresh,
  exactManagedTransform,
  managedBundle,
  readManagedDocument,
  readManagedRefresh,
  sameManagedIdentity,
  type ManagedAuthDocument,
  type ManagedRefreshResponse,
} from './managedAuthDocument';
import {
  CodexManagedAuthStore,
  managedReferenceKey,
  type CodexManagedSecretCodec,
  type StoredManagedAuth,
} from './managedAuthStore';
import { resolveDarwinSystemProxy as resolveMacosSystemProxy } from '@closure/shell-core/platform/adapter/darwin/shellAndProxy';
import { AntigravityProxiedHttpsAgent } from '../antigravityProxy';

const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
// Windows 8.3 短路径（如 TEMP=C:\Users\USERNA~1\...）：fs.promises.realpath 会展开为
// 长路径，而生产/夹具存下的 sourceRealPath 可能仍是短路径原串。键派生与
// assertSource 比较必须先规范化到同一实路径形态，否则恒判 source-changed。
// 文件已被移除时 realpath 抛错——退回原串（键仍是确定性的）。
export const canonicalRealPath = async (value: string): Promise<string> => {
  try {
    return await realpath(value);
  } catch {
    return value;
  }
};
function fail(code: string): never {
  throw new CodexCliError(`codex-managed-auth-${code}`);
}
export interface CodexManagedSource {
  source: string;
  sourceRealPath: string;
  sourceBytes: Buffer;
  ownedBytes: Buffer;
  dedicatedEpoch?: string;
}
export interface CodexManagedAuthOptions {
  directory: string;
  codec: CodexManagedSecretCodec;
}
/** Main-only controlled-test port. Production always uses the fixed TLS issuer. */
export interface CodexManagedAuthTestPorts {
  exchange?: (
    grant: Readonly<{ client_id: string; grant_type: 'refresh_token'; refresh_token: string }>,
    signal: AbortSignal,
  ) => Promise<unknown>;
  store?: Pick<CodexManagedAuthStore, 'read' | 'commit'>;
  onWaiterRegistered?: () => void;
  onBrokerEvent?: (
    event: Readonly<{
      phase:
        | 'registered'
        | 'aborted'
        | 'response-closed'
        | 'exchange-started'
        | 'issuer-returned'
        | 'generation-committed'
        | 'response-sent'
        | 'removed';
      waiter: number;
      requestDestroyed: boolean;
      responseDestroyed: boolean;
      responseEnded: boolean;
      signalAborted: boolean;
      exchangeAborted: boolean;
    }>,
  ) => void;
}
interface Owner {
  key: string;
  stored: StoredManagedAuth;
  doc: ManagedAuthDocument;
  controller: AbortController;
  source: CodexManagedSource;
  leases: Set<CodexManagedAuthLease>;
  queue: Promise<unknown>;
  committing?: Promise<void>;
  waiters: Set<{ signal: AbortSignal }>;
  exchange?: { controller: AbortController; deadline: number };
}
interface Transition {
  expected: ManagedAuthDocument;
  began: number;
  deadline: number;
}
const alive = (signal: AbortSignal | undefined, deadline?: number) => {
  if (signal?.aborted) throw signal.reason;
  if (deadline !== undefined && Date.now() >= deadline) fail('deadline-exceeded');
};
async function fixedIssuer(
  grant: Readonly<{ client_id: string; grant_type: 'refresh_token'; refresh_token: string }>,
  signal: AbortSignal,
): Promise<unknown> {
  const systemProxy = !process.env.VITEST
    ? await resolveMacosSystemProxy('https://auth.openai.com/oauth/token', { skipEnv: true }).catch(
        () => undefined,
      )
    : undefined;
  const issuerAgent =
    systemProxy && systemProxy.protocol === 'http:'
      ? new AntigravityProxiedHttpsAgent(systemProxy.host, systemProxy.port, signal)
      : false;
  return new Promise((resolve, reject) => {
    // No env-selected proxy, redirect handler, arbitrary origin or retry.
    const request = https.request(
      {
        protocol: 'https:',
        hostname: 'auth.openai.com',
        port: 443,
        path: '/oauth/token',
        method: 'POST',
        agent: issuerAgent,
        signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 256 * 1024) {
            request.destroy();
            reject(new CodexCliError('codex-managed-auth-issuer-response-limit'));
          } else chunks.push(chunk);
        });
        response.on('error', () =>
          reject(new CodexCliError('codex-managed-auth-issuer-transport-failed')),
        );
        response.on('end', () => {
          if (response.statusCode !== 200) {
            reject(new CodexCliError('codex-managed-auth-issuer-rejected'));
            return;
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            reject(new CodexCliError('codex-managed-auth-issuer-response-invalid'));
          }
        });
      },
    );
    request.on('error', () =>
      reject(
        new CodexCliError(
          signal.aborted
            ? 'codex-managed-auth-issuer-cancelled'
            : 'codex-managed-auth-issuer-transport-failed',
        ),
      ),
    );
    request.end(JSON.stringify(grant));
  });
}

export class CodexManagedAuthLease {
  readonly controller = new AbortController();
  readonly allowed = new Set<string>();
  readonly seed: Buffer;
  private readonly transitions: Transition[] = [];
  private document: ManagedAuthDocument;
  private running = false;
  private queryActive = true;
  private closed = false;
  private querySignal?: AbortSignal;
  private readonly queryController = new AbortController();
  private queryDeadline?: number;
  private removeCancel?: () => void;
  private readonly pendingWriteListeners = new Set<(deadline: number) => void>();
  endpoint = '';
  constructor(
    private readonly service: CodexManagedAuthService,
    readonly owner: Owner,
    private readonly source: CodexManagedSource,
    signal: AbortSignal | undefined,
    deadline: number,
  ) {
    this.document = structuredClone(owner.doc);
    this.seed = Buffer.from(JSON.stringify(this.document));
    this.allowed.add(this.document.tokens.refresh_token);
    this.queryDeadline = deadline;
    this.listen(signal);
  }
  private listen(signal?: AbortSignal): void {
    this.removeCancel?.();
    this.querySignal = signal;
    const cancelled = () => this.service.cancelWaiters(this.owner);
    signal?.addEventListener('abort', cancelled, { once: true });
    this.removeCancel = () => signal?.removeEventListener('abort', cancelled);
  }
  bindRun(signal: AbortSignal): void {
    if (this.closed || this.running || !this.queryActive) fail('lease-consumed');
    alive(signal);
    this.running = true;
    this.queryDeadline = undefined;
    this.listen(signal);
  }
  requestSignal(): AbortSignal {
    if (this.closed || !this.queryActive)
      return AbortSignal.abort(new CodexCliError('codex-managed-auth-lease-closed'));
    return AbortSignal.any([
      this.controller.signal,
      this.queryController.signal,
      this.owner.controller.signal,
      ...(this.querySignal ? [this.querySignal] : []),
      ...(this.queryDeadline === undefined
        ? []
        : [AbortSignal.timeout(Math.max(1, this.queryDeadline - Date.now()))]),
    ]);
  }
  deadline(): number | undefined {
    return this.queryDeadline;
  }
  hasPendingWrite(): boolean {
    return this.transitions.length !== 0;
  }
  pendingWriteDeadline(): number | undefined {
    return this.transitions[0]?.deadline;
  }
  onPendingWrite(listener: (deadline: number) => void): () => void {
    this.pendingWriteListeners.add(listener);
    return () => {
      this.pendingWriteListeners.delete(listener);
    };
  }
  observationSignal(extra?: AbortSignal, includeQuery = true): AbortSignal {
    return AbortSignal.any([
      ...(this.queryActive && includeQuery
        ? [this.requestSignal()]
        : [this.controller.signal, this.owner.controller.signal]),
      ...(extra ? [extra] : []),
    ]);
  }
  async assertCurrent(signal?: AbortSignal): Promise<void> {
    if (this.closed) fail('lease-closed');
    if (signal?.aborted) throw signal.reason;
    if (this.controller.signal.aborted) throw this.controller.signal.reason;
    await this.service.assertSource(this.owner, this.source, signal);
  }
  /** Only a recorded broker response permits the CLI's exact managed write. */
  record(bundle: ManagedRefreshResponse): void {
    if (this.transitions.length >= 8) fail('pending-write-limit');
    const now = Date.now();
    const deadline = Math.min(this.queryDeadline ?? now + 10_000, now + 10_000);
    this.transitions.push({
      expected: applyManagedRefresh(
        this.transitions.at(-1)?.expected ?? this.document,
        bundle,
        now,
      ),
      began: now,
      deadline,
    });
    for (const listener of this.pendingWriteListeners) listener(deadline);
    if (bundle.refresh_token) this.allowed.add(bundle.refresh_token);
    if (this.allowed.size > 64) fail('lineage-limit');
  }
  async observe(
    bytes: Buffer,
    signal?: AbortSignal,
    wait = true,
  ): Promise<'accepted' | 'pending' | 'refused'> {
    await this.assertCurrent(signal);
    const transition = this.transitions[0];
    if (!transition) return 'refused';
    const matched = this.transitions.findIndex((item) =>
      exactManagedTransform(bytes, item.expected, item.began, Date.now()),
    );
    if (matched >= 0) {
      if (!wait) return 'pending';
      this.document = readManagedDocument(bytes)!;
      this.transitions.splice(0, matched + 1);
      return 'accepted';
    }
    try {
      // Complete unrelated JSON is an unknown mutation, not a partial write.
      if (JSON.stringify(JSON.parse(bytes.toString('utf8'))) !== JSON.stringify(this.document))
        return 'refused';
    } catch {
      /* Only an actual pending transform may wait through truncated JSON. */
    }
    if (Date.now() >= transition.deadline || this.requestSignal().aborted) return 'refused';
    if (!wait) return 'pending';
    // The lifecycle owns rereading the exact file; no time-based resealing occurs here.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(done, 25);
      function done() {
        signal?.removeEventListener('abort', cancelled);
        resolve();
      }
      function cancelled() {
        clearTimeout(timer);
        reject(signal?.reason);
      }
      signal?.addEventListener('abort', cancelled, { once: true });
    });
    return 'pending';
  }
  async stopQuery(): Promise<void> {
    if (!this.queryActive) return;
    this.queryActive = false;
    this.removeCancel?.();
    this.removeCancel = undefined;
    this.queryController.abort(new CodexCliError('codex-managed-auth-query-closed'));
    this.service.unregister(this);
    this.service.cancelWaiters(this.owner);
  }
  async close(): Promise<void> {
    if (this.closed) return;
    await this.stopQuery();
    this.closed = true;
    this.owner.leases.delete(this);
    this.allowed.clear();
    this.pendingWriteListeners.clear();
    this.service.release(this);
    this.controller.abort(new CodexCliError('codex-managed-auth-lease-closed'));
  }
}

export class CodexManagedAuthService {
  private readonly store: Pick<CodexManagedAuthStore, 'read' | 'commit'>;
  private readonly exchange: NonNullable<CodexManagedAuthTestPorts['exchange']>;
  private readonly owners = new Map<string, Owner>();
  private readonly preparing = new Map<string, Promise<unknown>>();
  private readonly routes = new Map<string, CodexManagedAuthLease>();
  private readonly leases = new Set<CodexManagedAuthLease>();
  private server?: http.Server;
  private opening?: Promise<string>;
  private origin = '';
  private closed = false;
  private readonly onWaiterRegistered?: () => void;
  private readonly onBrokerEvent?: CodexManagedAuthTestPorts['onBrokerEvent'];
  private waiterSequence = 0;
  constructor(options: CodexManagedAuthOptions, tests: CodexManagedAuthTestPorts = {}) {
    this.store = tests.store ?? new CodexManagedAuthStore(options.directory, options.codec);
    this.exchange = tests.exchange ?? fixedIssuer;
    this.onWaiterRegistered = tests.onWaiterRegistered;
    this.onBrokerEvent = tests.onBrokerEvent;
  }
  async acquire(
    source: CodexManagedSource,
    signal?: AbortSignal,
    absoluteDeadline = Date.now() + 60_000,
  ): Promise<CodexManagedAuthLease | undefined> {
    const doc = readManagedDocument(source.ownedBytes);
    if (!doc) return undefined;
    if (this.closed) fail('service-closed');
    alive(signal, absoluteDeadline);
    const key = managedReferenceKey(await canonicalRealPath(source.sourceRealPath)),
      witness = hash(source.sourceBytes);
    const work = async () => {
      // CR 复审 2026-10-21：key 侧已 canonical（8.3 短/长拼写等价），等值核验按同
      // 一 canonical 语义对齐——否则同一源换拼写会被误判 source-changed（abort 活跃
      // owner 并重写 epoch/generation=0），dedicatedEpoch 源更会硬败
      // dedicated-current-missing。canonicalRealPath 对已不存在的路径退回原串，行为确定。
      let owner = this.owners.get(key);
      if (
        !owner ||
        owner.stored.sourceWitness !== witness ||
        (await canonicalRealPath(owner.stored.sourceRealPath)) !==
          (await canonicalRealPath(source.sourceRealPath))
      ) {
        owner?.controller.abort(new CodexCliError('codex-managed-auth-source-changed'));
        const previous = await this.store.read(key, signal);
        let stored = previous;
        if (
          source.dedicatedEpoch &&
          (!stored ||
            stored.epoch !== source.dedicatedEpoch ||
            stored.sourceWitness !== witness ||
            (await canonicalRealPath(stored.sourceRealPath)) !==
              (await canonicalRealPath(source.sourceRealPath)))
        )
          fail('dedicated-current-missing');
        if (
          !stored ||
          stored.sourceWitness !== witness ||
          (await canonicalRealPath(stored.sourceRealPath)) !==
            (await canonicalRealPath(source.sourceRealPath))
        ) {
          stored = {
            v: 1,
            epoch: randomUUID(),
            source: source.source,
            sourceRealPath: source.sourceRealPath,
            sourceWitness: witness,
            generation: 0,
            pending: null,
            document: doc,
          };
          await this.store.commit(key, stored, previous, signal);
        }
        const current = readManagedDocument(Buffer.from(JSON.stringify(stored.document)));
        if (!current || !sameManagedIdentity(doc, current)) fail('account-changed');
        if (stored.pending !== null) fail('rotation-uncertain');
        owner = {
          key,
          stored,
          doc: current,
          source,
          controller: new AbortController(),
          leases: new Set(),
          queue: Promise.resolve(),
          waiters: new Set(),
        };
        this.owners.set(key, owner);
      }
      if (source.dedicatedEpoch && owner.stored.epoch !== source.dedicatedEpoch)
        fail('dedicated-current-missing');
      if (owner.controller.signal.aborted) throw owner.controller.signal.reason;
      if (owner.leases.size >= 128) fail('lease-limit');
      const lease = new CodexManagedAuthLease(this, owner, source, signal, absoluteDeadline);
      owner.leases.add(lease);
      this.leases.add(lease);
      try {
        const origin = await this.listen();
        alive(signal, absoluteDeadline);
        const route = `/${randomBytes(32).toString('hex')}/oauth/token`;
        this.routes.set(route, lease);
        lease.endpoint = origin + route;
        await lease.assertCurrent(signal);
        return lease;
      } catch (error) {
        await lease.close();
        throw error;
      }
    };
    const prior = this.preparing.get(key) ?? Promise.resolve();
    const current = prior.then(work, work);
    this.preparing.set(
      key,
      current.catch(() => undefined),
    );
    return current;
  }
  /** Only a fresh official login enrollment may create a dedicated G0. */
  async enrollDedicated(
    source: CodexManagedSource & { dedicatedEpoch: string },
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.closed) fail('service-closed');
    if (signal?.aborted) throw signal.reason;
    const doc = readManagedDocument(source.ownedBytes);
    if (!doc) fail('document-invalid');
    const key = managedReferenceKey(await canonicalRealPath(source.sourceRealPath));
    await this.retireSource(source.sourceRealPath, signal);
    const previous = await this.store.read(key, signal);
    const next: StoredManagedAuth = {
      v: 1,
      epoch: source.dedicatedEpoch,
      source: source.source,
      sourceRealPath: source.sourceRealPath,
      sourceWitness: hash(source.sourceBytes),
      generation: 0,
      pending: null,
      document: doc,
    };
    if (signal?.aborted) throw signal.reason;
    await this.store.commit(key, next, previous, signal);
  }
  /** Retire only refresh/commit work, never wait for a parent's model/tool turn. */
  async retireSource(sourceRealPath: string, signal?: AbortSignal): Promise<void> {
    const key = managedReferenceKey(await canonicalRealPath(sourceRealPath));
    const preparing = this.preparing.get(key);
    if (preparing) await preparing;
    const owner = this.owners.get(key);
    if (owner) {
      owner.controller.abort(new CodexCliError('codex-managed-auth-source-changed'));
      this.cancelWaiters(owner);
      const drained = owner.queue;
      if (signal) {
        let cancelled!: () => void;
        try {
          await Promise.race([
            drained,
            new Promise<never>((_resolve, reject) => {
              cancelled = () => reject(signal.reason);
              if (signal.aborted) cancelled();
              else signal.addEventListener('abort', cancelled, { once: true });
            }),
          ]);
        } finally {
          signal.removeEventListener('abort', cancelled);
        }
      } else await drained;
      if (this.owners.get(key) === owner) this.owners.delete(key);
    }
    if (signal?.aborted) throw signal.reason;
  }
  async assertSource(
    owner: Owner,
    source: CodexManagedSource,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) throw signal.reason;
    if (owner.controller.signal.aborted) throw owner.controller.signal.reason;
    let unchanged = false;
    try {
      const stat = await lstat(source.source);
      unchanged =
        stat.isFile() &&
        !stat.isSymbolicLink() &&
        stat.size <= 256 * 1024 &&
        (await realpath(source.source)) === (await canonicalRealPath(source.sourceRealPath)) &&
        hash(await readFile(source.source)) === owner.stored.sourceWitness;
    } catch {
      /* Fixed refusal below; never expose source data. */
    }
    if (!unchanged || this.owners.get(owner.key) !== owner) {
      owner.controller.abort(new CodexCliError('codex-managed-auth-source-changed'));
      this.cancelWaiters(owner);
      fail('source-changed');
    }
    await owner.committing;
    const stored = await this.store.read(owner.key, signal);
    if (
      !stored ||
      stored.epoch !== owner.stored.epoch ||
      stored.generation !== owner.stored.generation ||
      stored.pending !== owner.stored.pending
    )
      fail('store-source-changed');
    if (owner.stored.pending && !owner.exchange) fail('rotation-uncertain');
  }
  cancelWaiters(owner: Owner): void {
    if (
      owner.controller.signal.aborted ||
      [...owner.waiters].every((waiter) => waiter.signal.aborted)
    )
      owner.exchange?.controller.abort(new CodexCliError('codex-managed-auth-no-live-waiter'));
  }
  unregister(lease: CodexManagedAuthLease): void {
    for (const [route, current] of this.routes) if (current === lease) this.routes.delete(route);
    if (this.routes.size === 0 && this.server) {
      this.server.close();
      this.server.closeAllConnections();
      this.server = undefined;
      this.opening = undefined;
      this.origin = '';
    }
  }
  release(lease: CodexManagedAuthLease): void {
    this.leases.delete(lease);
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const owner of this.owners.values())
      owner.controller.abort(new CodexCliError('codex-managed-auth-service-closed'));
    for (const lease of [...this.leases]) await lease.close();
    this.owners.clear();
  }
  private listen(): Promise<string> {
    return (this.opening ??= new Promise((resolve, reject) => {
      const server = http.createServer((request, response) => {
        void this.handle(request, response);
      });
      this.server = server;
      server.headersTimeout = 5000;
      server.requestTimeout = 45_000;
      server.maxHeadersCount = 16;
      server.on('connect', (_request, socket) => socket.destroy());
      server.once('error', () =>
        reject(new CodexCliError('codex-managed-auth-broker-start-failed')),
      );
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          reject(new CodexCliError('codex-managed-auth-broker-start-failed'));
          return;
        }
        this.origin = `http://127.0.0.1:${address.port}`;
        resolve(this.origin);
      });
    }));
  }
  private async handle(
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> {
    let waiter: { signal: AbortSignal } | undefined, owner: Owner | undefined;
    const refuseResponse = () => {
      if (!response.destroyed && !response.headersSent) {
        response.writeHead(403, { 'Content-Type': 'application/json' });
        response.end('{"error":"closure-managed-auth-refused"}');
      } else if (!response.writableEnded) response.destroy();
    };
    const ordinal = ++this.waiterSequence;
    const observe = (
      phase: Parameters<NonNullable<CodexManagedAuthTestPorts['onBrokerEvent']>>[0]['phase'],
    ) => {
      this.onBrokerEvent?.({
        phase,
        waiter: ordinal,
        requestDestroyed: request.destroyed,
        responseDestroyed: response.destroyed,
        responseEnded: response.writableEnded,
        signalAborted: waiter?.signal.aborted ?? false,
        exchangeAborted: owner?.exchange?.controller.signal.aborted ?? false,
      });
    };
    try {
      const lease = this.routes.get(request.url ?? '');
      if (
        !lease ||
        request.method !== 'POST' ||
        request.socket.remoteAddress !== '127.0.0.1' ||
        request.headers.host !== new URL(this.origin).host ||
        request.headers['content-type']?.split(';')[0] !== 'application/json'
      )
        fail('broker-request-refused');
      const disconnect = new AbortController();
      request.once('aborted', () => disconnect.abort());
      response.once('close', () => {
        observe('response-closed');
        if (!response.writableEnded) disconnect.abort();
      });
      const signal = AbortSignal.any([lease.requestSignal(), disconnect.signal]);
      alive(signal, lease.deadline());
      owner = lease.owner;
      waiter = { signal };
      owner.waiters.add(waiter);
      observe('registered');
      this.onWaiterRegistered?.();
      const cancelled = () => {
        this.cancelWaiters(owner!);
        request.destroy();
        // Body consumption can already have destroyed IncomingMessage without
        // closing this pending response. Refuse only this subscriber's response;
        // another live waiter still owns the shared bounded issuer exchange.
        refuseResponse();
        observe('aborted');
      };
      signal.addEventListener('abort', cancelled, { once: true });
      try {
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of request) {
          bytes += chunk.length;
          if (bytes > 32 * 1024) fail('broker-body-limit');
          alive(signal, lease.deadline());
          chunks.push(Buffer.from(chunk));
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        if (
          !body ||
          Array.isArray(body) ||
          Object.keys(body).sort().join(',') !== 'client_id,grant_type,refresh_token' ||
          body.client_id !== CLIENT_ID ||
          body.grant_type !== 'refresh_token' ||
          typeof body.refresh_token !== 'string' ||
          !lease.allowed.has(body.refresh_token)
        )
          fail('broker-grant-refused');
        const work = async () => {
          alive(signal, lease.deadline());
          await lease.assertCurrent(signal);
          if (body.refresh_token === owner!.doc.tokens.refresh_token) {
            const operation = new AbortController();
            // This exchange belongs to all registered live waiters, not its
            // first subscriber. Each HTTP response still uses its own original
            // lease deadline; losing every waiter aborts the shared operation.
            const deadline = Date.now() + 45_000;
            owner!.exchange = { controller: operation, deadline };
            observe('exchange-started');
            const operationSignal = AbortSignal.any([
              operation.signal,
              owner!.controller.signal,
              AbortSignal.timeout(Math.max(1, deadline - Date.now())),
            ]);
            try {
              const pending = { ...owner!.stored, pending: randomUUID() };
              await this.commitOwner(owner!, pending, owner!.stored, operationSignal);
              const result = await this.exchange(
                {
                  client_id: CLIENT_ID,
                  grant_type: 'refresh_token',
                  refresh_token: body.refresh_token as string,
                },
                operationSignal,
              );
              observe('issuer-returned');
              const nextDoc = applyManagedRefresh(
                owner!.doc,
                readManagedRefresh(result),
                Date.now(),
              );
              await this.assertSource(owner!, owner!.source, operationSignal);
              const next = {
                ...pending,
                document: nextDoc,
                generation: pending.generation + 1,
                pending: null,
              };
              await this.commitOwner(owner!, next, pending, operationSignal);
              owner!.stored = next;
              owner!.doc = nextDoc;
              observe('generation-committed');
            } catch (error) {
              // The persisted pending journal prevents restart/old-token retry.
              throw error instanceof CodexCliError
                ? error
                : new CodexCliError('codex-managed-auth-rotation-uncertain');
            } finally {
              owner!.exchange = undefined;
            }
          }
          alive(signal, lease.deadline());
          await lease.assertCurrent(signal);
          const bundle = managedBundle(owner!.doc);
          lease.record(bundle);
          return bundle;
        };
        const result = owner.queue.then(work, work);
        owner.queue = result.catch(() => undefined);
        const bundle = await result;
        alive(signal, lease.deadline());
        response.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        response.end(JSON.stringify({ ...bundle, token_type: 'Bearer' }));
        observe('response-sent');
      } finally {
        signal.removeEventListener('abort', cancelled);
      }
    } catch {
      refuseResponse();
    } finally {
      if (owner && waiter) {
        owner.waiters.delete(waiter);
        this.cancelWaiters(owner);
        observe('removed');
      }
    }
  }
  private async commitOwner(
    owner: Owner,
    next: StoredManagedAuth,
    expected: StoredManagedAuth,
    signal: AbortSignal,
  ): Promise<void> {
    const work = this.store.commit(owner.key, next, expected, signal).then(() => {
      owner.stored = next;
    });
    owner.committing = work;
    try {
      await work;
    } catch {
      owner.controller.abort(new CodexCliError('codex-managed-auth-store-commit-uncertain'));
      fail('store-commit-uncertain');
    } finally {
      if (owner.committing === work) owner.committing = undefined;
    }
  }
}
export const createCodexManagedAuthService = (
  options: CodexManagedAuthOptions,
): CodexManagedAuthService => new CodexManagedAuthService(options);
