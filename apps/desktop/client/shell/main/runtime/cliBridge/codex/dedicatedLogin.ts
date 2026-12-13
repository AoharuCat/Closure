import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  CodexCliError,
  CodexRpcRejectedError,
  record,
  type CodexRpcConnection,
  type RpcMessage,
} from '@closure/model-protocols/codex-cli';
import type {
  CodexLoginView,
  CodexLoginFailure,
  CodexLoginStartInput,
  CodexLoginOperationInput,
} from '@closure/shared-contracts';
import { createCodexProfile, openCodexProfile, type CodexOwnedProfile } from './profile';
import { codexVersion, resolveCodexCommand, type CodexCommand } from './process';
import { secureCodexAuthenticationRoot, verifyCodexAuthenticationFiles } from './authentication';
import { readManagedDocument } from './managedAuthDocument';
import { codexDeviceLoginResponse, qualifyCodexLoginProtocol } from './loginProtocol';
import {
  CodexDedicatedSourceStore,
  type CodexDedicatedAuthResolver,
  type CodexDedicatedSourceOptions,
  type SavedCodexConnection,
} from './dedicatedSource';

export type {
  SavedCodexConnection,
  CodexLoginConnectionPort,
  CodexDedicatedAuthSnapshot,
} from './dedicatedSource';
export interface CodexDedicatedLoginService extends CodexDedicatedAuthResolver {
  publishConnectionChanges: CodexDedicatedSourceStore['publishConnectionChanges'];
  start(input: CodexLoginStartInput, owner: object, signal?: AbortSignal): Promise<CodexLoginView>;
  status(input: CodexLoginOperationInput, owner: object): Promise<CodexLoginView>;
  cancel(input: CodexLoginOperationInput, owner: object): Promise<CodexLoginView>;
  disconnect(providerId: string, signal?: AbortSignal): Promise<void>;
  closeOwner(owner: object): Promise<void>;
  close(): Promise<void>;
}
/** Main-only test seams; no renderer-configurable issuer, command, URL or home. */
export interface CodexDedicatedLoginTestPorts {
  resolveCommand?: typeof resolveCodexCommand;
  version?: typeof codexVersion;
  createProfile?: typeof createCodexProfile;
  openProfile?: (
    command: CodexCommand,
    profile: CodexOwnedProfile,
    signal: AbortSignal,
    version: string,
  ) => Promise<CodexRpcConnection & { close(): Promise<void> }>;
  qualifyLogin?: typeof qualifyCodexLoginProtocol;
  captureSource?: typeof captureLoginSource;
  snapshot?: typeof snapshotLogin;
  sourceStore?: CodexDedicatedSourceStore;
  actionLimitMs?: number;
}
export class CodexLoginError extends Error {
  constructor(readonly reason: CodexLoginFailure) {
    super(`codex-login-${reason}`);
  }
}
function failure(error: unknown): CodexLoginFailure {
  if (error instanceof CodexLoginError) return error.reason;
  if (error instanceof CodexRpcRejectedError && error.rpcCode === -32601)
    return 'device-authorization-unavailable';
  const code =
    error instanceof CodexCliError ? error.code : error instanceof Error ? error.message : '';
  const fixed: Record<string, CodexLoginFailure> = {
    'codex-login-provider-deleted': 'provider-deleted',
    'codex-login-stale-selection': 'stale-selection',
    'codex-login-cancelled': 'cancelled',
    'codex-login-incompatible-protocol': 'incompatible-protocol',
    'codex-login-source-changed': 'source-changed',
    'codex-login-device-authorization-unavailable': 'device-authorization-unavailable',
    'codex-login-policy-disabled': 'policy-disabled',
    'codex-dedicated-credential-invalid': 'credential-invalid',
  };
  if (fixed[code]) return fixed[code];
  if (
    code.startsWith('codex-managed-auth-store-') ||
    code.startsWith('codex-managed-auth-encryption-') ||
    code === 'codex-dedicated-storage-unavailable'
  )
    return 'storage-unavailable';
  if (
    code.startsWith('codex-dedicated-') ||
    code === 'codex-managed-auth-dedicated-current-missing'
  )
    return 'write-unconfirmed';
  if (code.startsWith('codex-authentication-') || code.startsWith('codex-managed-auth-document-'))
    return 'credential-invalid';
  return 'official-login-failed';
}
async function captureLoginSource(
  command: CodexCommand,
  signal: AbortSignal,
): Promise<(signal?: AbortSignal) => Promise<void>> {
  const paths = [
    ...new Set([
      command.executable,
      command.command,
      ...command.prefix.filter((item) => path.isAbsolute(item)),
    ]),
  ];
  if (paths.length > 8) throw new CodexLoginError('source-changed');
  const inspect = async (file: string, currentSignal: AbortSignal) => {
    currentSignal.throwIfAborted();
    const stat = await lstat(file, { bigint: true }),
      canonical = await realpath(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 512n * 1024n * 1024n)
      throw new CodexLoginError('source-changed');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file, { signal: currentSignal })) hash.update(chunk);
    const after = await lstat(file, { bigint: true });
    if (
      stat.dev !== after.dev ||
      stat.ino !== after.ino ||
      stat.size !== after.size ||
      stat.mtimeNs !== after.mtimeNs ||
      stat.ctimeNs !== after.ctimeNs
    )
      throw new CodexLoginError('source-changed');
    return [
      canonical,
      stat.dev.toString(),
      stat.ino.toString(),
      stat.size.toString(),
      stat.mtimeNs.toString(),
      stat.ctimeNs.toString(),
      hash.digest('hex'),
    ].join(':');
  };
  const known = await Promise.all(paths.map((file) => inspect(file, signal)));
  return async (extra = signal) => {
    for (let i = 0; i < paths.length; i++)
      if ((await inspect(paths[i], extra)) !== known[i])
        throw new CodexLoginError('source-changed');
  };
}
async function snapshotLogin(
  profile: CodexOwnedProfile,
  marker: Buffer,
  identity: { dev: bigint; ino: bigint },
  signal: AbortSignal,
): Promise<Buffer> {
  signal.throwIfAborted();
  const root = await lstat(profile.root, { bigint: true });
  if (
    root.dev !== identity.dev ||
    root.ino !== identity.ino ||
    !root.isDirectory() ||
    root.isSymbolicLink() ||
    (await realpath(profile.root)) !== profile.root ||
    (await realpath(profile.home)) !== profile.home
  )
    throw new CodexLoginError('credential-invalid');
  const markerPath = path.join(profile.root, '.closure-auth-root-owner'),
    file = path.join(profile.home, 'auth.json');
  await secureCodexAuthenticationRoot(profile.home, 'auth-initialize', signal);
  await verifyCodexAuthenticationFiles(profile.root, [markerPath, file], signal);
  if (!(await readFile(markerPath)).equals(marker)) throw new CodexLoginError('credential-invalid');
  const bytes = await readFile(file);
  if (!readManagedDocument(bytes) || bytes.length > 192 * 1024)
    throw new CodexLoginError('credential-invalid');
  signal.throwIfAborted();
  return bytes;
}
type LoginRpc = CodexRpcConnection & { close(): Promise<void> };
interface Operation {
  providerId: string;
  actionId: string;
  handle: string;
  owner: object;
  controller: AbortController;
  expiresAt: number;
  view: CodexLoginView;
  promise: Promise<CodexLoginView>;
  starting?: Promise<void>;
  snapshot?: SavedCodexConnection;
  profile?: CodexOwnedProfile;
  rpc?: LoginRpc;
  loginId?: string;
  version?: string;
  sourceCheck?: () => Promise<void>;
  marker?: Buffer;
  identity?: { dev: bigint; ino: bigint };
  early: Record<string, unknown>[];
  completing?: Promise<void>;
  shutdown?: Promise<void>;
  unsubscribe?: () => void;
  unclose?: () => void;
  removeSignal?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  terminal: boolean;
  loginRequested: boolean;
  loginSnapshot?: Buffer;
  processClosed?: boolean;
}
export function createCodexDedicatedLoginService(
  options: CodexDedicatedSourceOptions,
  tests: CodexDedicatedLoginTestPorts = {},
): CodexDedicatedLoginService {
  const sources = tests.sourceStore ?? new CodexDedicatedSourceStore(options);
  const operations = new Map<string, Operation>();
  let closed = false;
  const live = (op: Operation) => {
    op.controller.signal.throwIfAborted();
    if (op.terminal || Date.now() >= op.expiresAt) throw new CodexLoginError('expired');
  };
  const view = (op: Operation) => structuredClone(op.view);
  async function shutdown(op: Operation): Promise<void> {
    if (op.shutdown) return op.shutdown;
    return (op.shutdown = (async () => {
      clearTimeout(op.timer);
      op.removeSignal?.();
      op.unsubscribe?.();
      op.unclose?.();
      await op.rpc?.close();
      op.processClosed = true;
      if (!op.profile) return;
      // A requested login may have produced a grant even when completion was lost.
      // Retain it; never adopt/delete an uncertain or newly issued credential here.
      if (!op.loginRequested) await op.profile.cleanup();
      else if (op.view.state === 'connected' && op.loginSnapshot) {
        try {
          const current = await (tests.snapshot ?? snapshotLogin)(
            op.profile,
            op.marker!,
            op.identity!,
            op.controller.signal,
          );
          if (current.equals(op.loginSnapshot)) await op.profile.cleanup();
        } catch {
          /* Keep this exact newly issued root on cleanup uncertainty. */
        }
      }
      op.loginSnapshot?.fill(0);
      op.loginSnapshot = undefined;
    })());
  }
  async function fail(op: Operation, reason: CodexLoginFailure): Promise<void> {
    if (!op.terminal) {
      op.terminal = true;
      op.view =
        reason === 'cancelled' || reason === 'expired'
          ? { providerId: op.providerId, handle: op.handle, state: reason }
          : { providerId: op.providerId, handle: op.handle, state: 'failed', reason };
      op.controller.abort(new CodexLoginError(reason));
      op.promise = Promise.resolve(view(op));
    }
    try {
      await shutdown(op);
    } catch {
      op.view = {
        providerId: op.providerId,
        handle: op.handle,
        state: 'failed',
        reason: 'write-unconfirmed',
      };
    }
    op.promise = Promise.resolve(view(op));
  }
  async function finish(op: Operation, params: Record<string, unknown>): Promise<void> {
    if (op.terminal) return;
    try {
      live(op);
      if (params.loginId !== op.loginId || typeof params.success !== 'boolean')
        throw new CodexLoginError('incompatible-protocol');
      if (!params.success) throw new CodexLoginError('official-login-failed');
      op.view = { providerId: op.providerId, handle: op.handle, state: 'finishing' };
      const signal = op.controller.signal;
      await options.connections.assertCurrent(op.snapshot!, signal);
      await op.sourceCheck!();
      const account = record(
        await op.rpc!.request('account/read', { refreshToken: false }, signal),
      );
      if (record(account.account).type !== 'chatgpt')
        throw new CodexLoginError('credential-invalid');
      op.unclose?.();
      op.unclose = undefined;
      await op.rpc!.close();
      live(op);
      await op.sourceCheck!();
      const bytes = await (tests.snapshot ?? snapshotLogin)(
        op.profile!,
        op.marker!,
        op.identity!,
        signal,
      );
      op.loginSnapshot = bytes;
      await options.connections.assertCurrent(op.snapshot!, signal);
      live(op);
      await sources.enroll(op.snapshot!, bytes, op.version!, signal);
      live(op);
      op.terminal = true;
      op.view = { providerId: op.providerId, handle: op.handle, state: 'connected' };
      op.promise = Promise.resolve(view(op));
      await shutdown(op);
    } catch (error) {
      await fail(
        op,
        op.controller.signal.aborted ? failure(op.controller.signal.reason) : failure(error),
      );
    }
  }
  const notification = (op: Operation, message: RpcMessage) => {
    if (op.terminal || !('method' in message)) return;
    try {
      if ('id' in message) throw new CodexLoginError('incompatible-protocol');
      if (message.method === 'account/updated' || message.method === 'account/rateLimits/updated')
        return;
      if (message.method !== 'account/login/completed')
        throw new CodexLoginError('incompatible-protocol');
      const params = record(message.params);
      if (typeof params.loginId !== 'string' || typeof params.success !== 'boolean')
        throw new CodexLoginError('incompatible-protocol');
      if (!op.loginId) {
        if (op.early.length >= 2) throw new CodexLoginError('incompatible-protocol');
        op.early.push({ loginId: params.loginId, success: params.success });
        return;
      }
      if (params.loginId !== op.loginId || op.completing)
        throw new CodexLoginError('incompatible-protocol');
      op.completing = finish(op, params);
    } catch (error) {
      void fail(op, failure(error)).catch(() => undefined);
    }
  };
  async function begin(op: Operation): Promise<CodexLoginView> {
    try {
      let encrypted = false;
      try {
        encrypted = options.codec.available();
      } catch {
        /* Fixed refusal below. */
      }
      if (!encrypted) throw new CodexLoginError('storage-unavailable');
      const signal = op.controller.signal,
        startup = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
      op.snapshot = await options.connections.capture(op.providerId, startup);
      live(op);
      const command = (tests.resolveCommand ?? resolveCodexCommand)(op.snapshot.executable);
      const sourceCheck = await (tests.captureSource ?? captureLoginSource)(command, startup);
      op.sourceCheck = () => sourceCheck(signal);
      op.profile = await (tests.createProfile ?? createCodexProfile)(command, undefined, startup, {
        defaultAuthentication: false,
        protectedAuthentication: true,
      });
      op.shutdown = undefined;
      live(op);
      const root = await lstat(op.profile.root, { bigint: true });
      op.identity = { dev: root.dev, ino: root.ino };
      op.marker = await readFile(path.join(op.profile.root, '.closure-auth-root-owner'));
      try {
        await lstat(path.join(op.profile.home, 'auth.json'));
        throw new CodexLoginError('credential-invalid');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      op.version = await (tests.version ?? codexVersion)(command, op.profile.env, startup);
      if (!/^[0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.+-]*$/.test(op.version))
        throw new CodexLoginError('incompatible-protocol');
      op.rpc = await (tests.openProfile ?? openCodexProfile)(
        command,
        op.profile,
        startup,
        op.version,
      );
      op.shutdown = undefined;
      live(op);
      await (tests.qualifyLogin ?? qualifyCodexLoginProtocol)(op.profile.root, startup);
      await options.connections.assertCurrent(op.snapshot, startup);
      await op.sourceCheck();
      live(op);
      op.unsubscribe = op.rpc.subscribe((message) => notification(op, message));
      op.unclose = op.rpc.onClose((error) => {
        if (!op.terminal && !op.completing) void fail(op, failure(error)).catch(() => undefined);
      });
      op.loginRequested = true;
      const result = codexDeviceLoginResponse(
        await op.rpc.request('account/login/start', { type: 'chatgptDeviceCode' }, startup),
      );
      live(op);
      op.loginId = result.loginId;
      op.view = {
        providerId: op.providerId,
        handle: op.handle,
        state: 'authorizing',
        verificationUrl: result.verificationUrl,
        userCode: result.userCode,
        expiresAt: op.expiresAt,
      };
      const early = op.early.splice(0);
      for (const item of early)
        notification(op, { method: 'account/login/completed', params: item });
    } catch (error) {
      await fail(op, failure(error));
    }
    return view(op);
  }
  function owned(input: CodexLoginOperationInput, owner: object): Operation {
    const op = operations.get(input.handle);
    if (!op || op.owner !== owner || op.providerId !== input.providerId)
      throw new CodexLoginError('invalid-operation');
    return op;
  }
  async function cancelOperation(op: Operation, reason: 'cancelled' | 'expired'): Promise<void> {
    if (op.terminal) {
      await op.shutdown;
      await op.starting;
      await op.completing;
      return;
    }
    op.terminal = true;
    op.view = { providerId: op.providerId, handle: op.handle, state: reason };
    op.promise = Promise.resolve(view(op));
    // Mark terminal before awaiting a cancellation acknowledgement; late success
    // cannot attach. Only this owned login ID is ever cancelled.
    try {
      if (op.rpc && op.loginId) {
        const result = record(
          await op.rpc.request(
            'account/login/cancel',
            { loginId: op.loginId },
            AbortSignal.timeout(5000),
          ),
        );
        if (!['canceled', 'notFound'].includes(String(result.status)))
          throw new CodexLoginError('incompatible-protocol');
      }
    } finally {
      op.controller.abort(new CodexLoginError(reason));
      try {
        await shutdown(op);
      } catch {
        op.view = {
          providerId: op.providerId,
          handle: op.handle,
          state: 'failed',
          reason: 'write-unconfirmed',
        };
      }
      await op.starting;
      await op.completing;
      op.promise = Promise.resolve(view(op));
    }
  }
  return {
    async start(input, owner, signal) {
      if (
        closed ||
        !input.providerId ||
        input.providerId.length > 128 ||
        !/^[A-Za-z0-9_-]{16,128}$/.test(input.actionId)
      )
        throw new CodexLoginError('invalid-operation');
      for (const [handle, old] of operations)
        if (old.terminal && old.processClosed && Date.now() >= old.expiresAt)
          operations.delete(handle);
      const duplicate = [...operations.values()].find(
        (op) =>
          op.providerId === input.providerId &&
          op.owner === owner &&
          op.actionId === input.actionId,
      );
      if (duplicate) return duplicate.promise;
      const previous = [...operations.values()].find(
        (op) => op.providerId === input.providerId && !op.terminal,
      );
      if (previous) {
        throw new CodexLoginError('in-progress');
      }
      if (operations.size >= 128) throw new CodexLoginError('in-progress');
      const handle = randomUUID(),
        controller = new AbortController(),
        expiresAt = Date.now() + Math.min(15 * 60_000, tests.actionLimitMs ?? Infinity);
      const op: Operation = {
        providerId: input.providerId,
        actionId: input.actionId,
        handle,
        owner,
        controller,
        expiresAt,
        view: { state: 'finishing', providerId: input.providerId, handle },
        promise: Promise.resolve(undefined as never),
        early: [],
        terminal: false,
        loginRequested: false,
      };
      operations.set(handle, op);
      const stop = () => {
        void cancelOperation(op, 'cancelled').catch(() => undefined);
      };
      signal?.addEventListener('abort', stop, { once: true });
      op.removeSignal = () => signal?.removeEventListener('abort', stop);
      op.timer = setTimeout(
        () => {
          void cancelOperation(op, 'expired').catch(() => undefined);
        },
        Math.max(1, expiresAt - Date.now()),
      );
      op.timer.unref();
      if (signal?.aborted) await cancelOperation(op, 'cancelled');
      op.promise = op.terminal ? Promise.resolve(view(op)) : begin(op);
      op.starting = op.promise.then(
        () => undefined,
        () => undefined,
      );
      return op.promise;
    },
    async status(input, owner) {
      const op = owned(input, owner);
      if (!op.terminal && op.snapshot) {
        try {
          await options.connections.assertCurrent(op.snapshot, op.controller.signal);
        } catch (error) {
          await fail(op, failure(error));
        }
      }
      return view(op);
    },
    async cancel(input, owner) {
      const op = owned(input, owner);
      await cancelOperation(op, 'cancelled');
      return view(op);
    },
    resolveDedicatedAuth: sources.resolveDedicatedAuth.bind(sources),
    async publishConnectionChanges(proofs, publish, signal) {
      let published = false;
      const failures: unknown[] = [];
      try {
        await sources.publishConnectionChanges(
          proofs,
          () => {
            publish();
            published = true;
          },
          signal,
        );
      } catch (error) {
        failures.push(error);
      }
      if (published) {
        const providers = new Set(proofs.map((proof) => proof.providerId));
        for (const op of operations.values())
          if (providers.has(op.providerId) && !op.terminal) {
            try {
              await cancelOperation(op, 'cancelled');
            } catch (error) {
              failures.push(error);
            }
          }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, 'codex-login-publication-uncertain');
    },
    async disconnect(providerId, signal) {
      for (const op of operations.values())
        if (op.providerId === providerId && !op.terminal) await cancelOperation(op, 'cancelled');
      await sources.disconnect(providerId, signal);
    },
    async closeOwner(owner) {
      let uncertain = false;
      for (const op of operations.values())
        if (op.owner === owner) {
          try {
            if (!op.terminal) await cancelOperation(op, 'cancelled');
            else await op.shutdown;
          } catch {
            uncertain = true;
          }
        }
      if (uncertain) throw new CodexLoginError('write-unconfirmed');
    },
    async close() {
      if (closed) return;
      closed = true;
      let uncertain = false;
      for (const op of operations.values()) {
        try {
          if (!op.terminal) await cancelOperation(op, 'cancelled');
          else await op.shutdown;
        } catch {
          uncertain = true;
        }
      }
      if (uncertain) throw new CodexLoginError('write-unconfirmed');
    },
  };
}
