import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import path from 'node:path';
import {
  assertChannelRegistered,
  getIpcChannelPolicy,
  type IpcChannelPolicy,
  type IpcSandboxPolicy,
} from '@closure/shared-contracts/ipc/channelRegistry';
import type {
  ResolvedSecurityScope,
  SecurityAndScopeRequest,
  SecurityMiddlewarePipelineOptions,
} from './securityAndScopeMiddleware';

const MAIN_PROCESS_INTERNAL_CALL_BRAND: unique symbol = Symbol(
  'closure.ipc.main-process-internal-call',
);
const SHOWCASE_SANDBOX_PROJECT_ID = '00000';
const SHOWCASE_SANDBOX_SUBDIR_NORM = 'showcase-sandbox/magical-girl-rice-shower';
export const GUARDED_IPC_SANDBOX_READONLY_ERROR = 'showcase-sandbox-readonly';

export interface MainProcessInternalEvent {
  readonly [MAIN_PROCESS_INTERNAL_CALL_BRAND]: true;
  readonly internalSource: string;
}

export type GuardedIpcEvent = IpcMainInvokeEvent | IpcMainEvent | MainProcessInternalEvent;

export interface GuardedIpcSandboxTarget {
  readonly projectId?: unknown;
  readonly projectDir?: unknown;
  readonly projectPath?: unknown;
  readonly event?:
    | Pick<IpcMainInvokeEvent, 'sender'>
    | { readonly sender?: { readonly id?: number } };
}

export type GuardedIpcSandboxEnforcer = (target: GuardedIpcSandboxTarget) => void;

export interface ZodLikeValidationIssue {
  readonly path?: readonly (string | number | symbol)[];
  readonly message?: string;
}

export interface ZodLikeSchema<T = unknown> {
  safeParse(input: unknown):
    | { readonly success: true; readonly data: T }
    | {
        readonly success: false;
        readonly error: {
          readonly message?: string;
          readonly issues?: readonly ZodLikeValidationIssue[];
        };
      };
}

export type GuardedIpcFramePolicy = 'main' | 'main-or-internal';

export interface GuardedIpcSecurityScopeConfig<TArgs extends unknown[] = unknown[]> {
  readonly buildRequest: (
    event: IpcMainInvokeEvent,
    ...args: TArgs
  ) => Omit<SecurityAndScopeRequest<TArgs>, 'input'>;
  readonly pipelineOptions?: SecurityMiddlewarePipelineOptions;
}

export interface RegisterGuardedIpcOptions<TArgs extends unknown[] = unknown[], TResult = unknown> {
  /**
   * Frame origin guard policy:
   * - `'main'` (default): requires a live Electron `sender` whose `senderFrame === sender.mainFrame`.
   * - `'main-or-internal'`: additionally accepts Symbol-branded `MainProcessInternalEvent` tokens
   *   created inside the main process (unforgeable from any renderer or iframe).
   */
  readonly frame?: GuardedIpcFramePolicy;
  /**
   * Optional stricter sender/document assertion run right before `requireCurrentMainFrame`.
   * Cannot weaken frame security: `requireCurrentMainFrame` always executes unconditionally afterward.
   */
  readonly assertSender?: (event: IpcMainInvokeEvent, channel: string) => void;
  /** Optional Zod-compatible schema validating `args[0]` (or full `args` tuple when `validateArgsTuple: true`). */
  readonly schema?: ZodLikeSchema;
  /** When true, passes the entire `args` array to `schema.safeParse(args)` instead of `args[0]`. */
  readonly validateArgsTuple?: boolean;
  /**
   * Explicit `00000` showcase sandbox policy override.
   * When omitted, inherits from `channelRegistry.ts` (or `'allow'` if `requireRegisteredChannel: false`).
   */
  readonly sandboxPolicy?: IpcSandboxPolicy;
  /** Extract `{ projectId, projectDir, projectPath }` from call arguments for `00000` sandbox enforcement. */
  readonly extractSandboxTarget?: (...args: TArgs) => GuardedIpcSandboxTarget | undefined;
  /**
   * Optional predicate for multiplexed channels (e.g. `image-studio:request`) that serve both
   * read-only and write/billing actions on one channel. Defaults to `true` (always enforce).
   */
  readonly shouldEnforceSandbox?: (...args: TArgs) => boolean;
  /**
   * Optional Mode-A typed wire-error mapper when a precheck guard (frame/schema/sandbox) rejects.
   * The business `handler` is NEVER invoked on rejection; return a typed denial envelope or rethrow.
   */
  readonly onGuardRejected?: (error: Error, event: IpcMainInvokeEvent, ...args: TArgs) => TResult;
  /**
   * Optional declarative mounting of the 4-gate `SecurityAndScopeMiddleware`
   * (`00000 Sandbox -> SessionPermissionMode -> NativeReadContext -> EffectiveRatingTrack -> Handler`).
   */
  readonly securityScope?: GuardedIpcSecurityScopeConfig<TArgs>;
  /**
   * Require the channel to be declared in `packages/shared-contracts/src/ipc/channelRegistry.ts`.
   * Defaults to `true` so new channels cannot silently bypass security review.
   */
  readonly requireRegisteredChannel?: boolean;
  /** Remove any previous handler before registering. Defaults to `true`. */
  readonly idempotent?: boolean;
  /**
   * When true, runs frame, schema, and `00000` sandbox guards synchronously inside the registered
   * handler before invoking `handler` (preserving synchronous throw semantics for callers/tests
   * that expect pre-await origin rejection). Defaults to `false` (async rejection).
   */
  readonly syncPrecheck?: boolean;
  /** Dependency-injection seam for tests. Defaults to Electron's `ipcMain`. */
  readonly ipc?: Pick<typeof ipcMain, 'handle'> & Partial<Pick<typeof ipcMain, 'removeHandler'>>;
  /** Optional per-handler sandbox enforcer override (for unit tests). */
  readonly sandboxEnforcer?: GuardedIpcSandboxEnforcer;
  readonly handler: (event: IpcMainInvokeEvent, ...args: TArgs) => TResult | Promise<TResult>;
}

export interface RegisterGuardedIpcOnOptions<TArgs extends unknown[] = unknown[]> {
  readonly frame?: GuardedIpcFramePolicy;
  readonly schema?: ZodLikeSchema;
  readonly validateArgsTuple?: boolean;
  readonly sandboxPolicy?: IpcSandboxPolicy;
  readonly extractSandboxTarget?: (...args: TArgs) => GuardedIpcSandboxTarget | undefined;
  readonly onGuardRejected?: (error: Error, event: IpcMainEvent, ...args: TArgs) => void;
  readonly requireRegisteredChannel?: boolean;
  readonly ipc?: Pick<typeof ipcMain, 'on' | 'removeListener'>;
  readonly sandboxEnforcer?: GuardedIpcSandboxEnforcer;
  readonly handler: (event: IpcMainEvent, ...args: TArgs) => void;
}

let registeredSandboxEnforcer: GuardedIpcSandboxEnforcer | null = null;
const liveGuardedHandlers = new Map<
  string,
  (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
>();

/**
 * Install the production `00000` showcase sandbox enforcer (e.g. `assertNotShowcaseSandboxWrite`)
 * at main-process startup without introducing circular imports into leaf IPC modules.
 */
export function setGuardedIpcSandboxEnforcer(enforcer: GuardedIpcSandboxEnforcer | null): void {
  registeredSandboxEnforcer = enforcer;
}

/**
 * Create an unforgeable Symbol-branded event token for legitimate main-process internal
 * invocations of guarded handlers. Renderer processes and iframes cannot construct or
 * structured-clone this Symbol across Electron IPC.
 */
export function createMainProcessInternalEvent(internalSource: string): MainProcessInternalEvent {
  if (!internalSource || typeof internalSource !== 'string') {
    throw new Error('native IPC: internal-source-required');
  }
  return Object.freeze({
    [MAIN_PROCESS_INTERNAL_CALL_BRAND]: true as const,
    internalSource,
  });
}

export function isMainProcessInternalEvent(event: unknown): event is MainProcessInternalEvent {
  return (
    typeof event === 'object' &&
    event !== null &&
    (event as Record<PropertyKey, unknown>)[MAIN_PROCESS_INTERNAL_CALL_BRAND] === true
  );
}

/**
 * Unified main-frame origin guard (Wave A1 · M-P1-02):
 * - Rejects missing events, destroyed WebContents, missing/destroyed senderFrame, and any
 *   same-window subframe (`<iframe>` such as `closure-studio://local`) where
 *   `event.senderFrame !== event.sender.mainFrame`.
 * - Optionally accepts unforgeable Symbol-branded `MainProcessInternalEvent` tokens when
 *   `options.allowInternalMainCall === true`.
 */
export function requireCurrentMainFrame(
  event: GuardedIpcEvent | undefined,
  options?: { readonly allowInternalMainCall?: boolean },
): asserts event is GuardedIpcEvent {
  if (options?.allowInternalMainCall && isMainProcessInternalEvent(event)) {
    return;
  }
  const ipcEvent = event as IpcMainInvokeEvent | IpcMainEvent | undefined;
  const sender = ipcEvent?.sender;
  const senderFrame = ipcEvent?.senderFrame;
  if (!sender || typeof sender.isDestroyed !== 'function' || sender.isDestroyed()) {
    throw new Error('native IPC: untrusted-frame');
  }
  if (!senderFrame || senderFrame !== sender.mainFrame) {
    throw new Error('native IPC: untrusted-frame');
  }
  if (
    typeof (senderFrame as { isDestroyed?: unknown }).isDestroyed === 'function' &&
    (senderFrame as { isDestroyed: () => boolean }).isDestroyed()
  ) {
    throw new Error('native IPC: untrusted-frame');
  }
}

function normalizePathHint(candidate: string): string {
  return path.resolve(candidate).replace(/\\/g, '/').toLowerCase();
}

function assertBaselineShowcaseSandboxTarget(target: GuardedIpcSandboxTarget): void {
  if (
    typeof target.projectId === 'string' &&
    target.projectId.trim() === SHOWCASE_SANDBOX_PROJECT_ID
  ) {
    throw new Error(GUARDED_IPC_SANDBOX_READONLY_ERROR);
  }
  for (const candidate of [target.projectDir, target.projectPath]) {
    if (typeof candidate !== 'string' || candidate.trim().length === 0) continue;
    const normalized = normalizePathHint(candidate);
    if (
      normalized === SHOWCASE_SANDBOX_SUBDIR_NORM ||
      normalized.endsWith(`/${SHOWCASE_SANDBOX_SUBDIR_NORM}`) ||
      normalized.includes(`/${SHOWCASE_SANDBOX_SUBDIR_NORM}/`)
    ) {
      throw new Error(GUARDED_IPC_SANDBOX_READONLY_ERROR);
    }
  }
}

function isExplicitFilesystemPathArg(trimmed: string): boolean {
  if (trimmed.startsWith('/') || trimmed.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return true;
  }
  if (/^\.\.?[\\/]/.test(trimmed)) {
    return true;
  }
  const normalized = trimmed.replace(/\\/g, '/').toLowerCase();
  return (
    normalized === SHOWCASE_SANDBOX_SUBDIR_NORM ||
    normalized.endsWith(`/${SHOWCASE_SANDBOX_SUBDIR_NORM}`) ||
    normalized.includes(`/${SHOWCASE_SANDBOX_SUBDIR_NORM}/`)
  );
}

function inferSandboxTargetFromArgs(args: readonly unknown[]): GuardedIpcSandboxTarget | undefined {
  const first = args[0];
  if (typeof first === 'string' && first.trim().length > 0) {
    const trimmed = first.trim();
    if (trimmed === SHOWCASE_SANDBOX_PROJECT_ID || /^\d{5}$/.test(trimmed)) {
      return { projectId: trimmed };
    }
    if (isExplicitFilesystemPathArg(trimmed)) {
      return { projectPath: first, projectDir: first };
    }
    return undefined;
  }
  if (first && typeof first === 'object' && !Array.isArray(first)) {
    const rec = first as Record<string, unknown>;
    const projectId = rec.projectId;
    const projectDir = rec.projectDir ?? rec.dir;
    const projectPath = rec.projectPath ?? rec.targetProjectPath;
    if (projectId !== undefined || projectDir !== undefined || projectPath !== undefined) {
      return {
        projectId,
        projectDir,
        projectPath,
      };
    }
  }
  return undefined;
}

function enforceSandboxPolicy(
  policy: IpcSandboxPolicy,
  event: GuardedIpcEvent,
  args: readonly unknown[],
  extract?: (...args: never[]) => GuardedIpcSandboxTarget | undefined,
  enforcerOverride?: GuardedIpcSandboxEnforcer,
): void {
  if (policy !== 'deny-showcase-write' && policy !== 'deny-showcase-billing') {
    return;
  }
  const target = extract
    ? (extract as (...a: readonly unknown[]) => GuardedIpcSandboxTarget | undefined)(...args)
    : inferSandboxTargetFromArgs(args);

  if (target) {
    assertBaselineShowcaseSandboxTarget(target);
  }
  const enforcer = enforcerOverride ?? registeredSandboxEnforcer;
  if (enforcer) {
    const ipcEvent = isMainProcessInternalEvent(event) ? undefined : event;
    const effectiveTarget: GuardedIpcSandboxTarget = target
      ? { ...target, ...(target.event === undefined && ipcEvent ? { event: ipcEvent } : {}) }
      : { ...(ipcEvent ? { event: ipcEvent } : {}) };
    if (target || ipcEvent) {
      enforcer(effectiveTarget);
    }
  }
}

function validateWithSchema(
  channel: string,
  schema: ZodLikeSchema,
  args: unknown[],
  validateArgsTuple: boolean,
): unknown[] {
  const input = validateArgsTuple ? args : args[0];
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const detail = parsed.error?.message ?? 'invalid IPC payload';
    throw new Error(`native IPC [${channel}]: validation-failed: ${detail}`);
  }
  if (validateArgsTuple) {
    return Array.isArray(parsed.data) ? (parsed.data as unknown[]) : args;
  }
  const next = [...args];
  next[0] = parsed.data;
  return next;
}

function resolveChannelSecurityPolicy(
  channel: string,
  explicitSandboxPolicy: IpcSandboxPolicy | undefined,
  requireRegisteredChannel: boolean,
): {
  readonly registryPolicy: IpcChannelPolicy | undefined;
  readonly sandboxPolicy: IpcSandboxPolicy;
} {
  const registryPolicy = requireRegisteredChannel
    ? assertChannelRegistered(channel)
    : getIpcChannelPolicy(channel);
  const sandboxPolicy = explicitSandboxPolicy ?? registryPolicy?.sandboxPolicy ?? 'allow';
  return { registryPolicy, sandboxPolicy };
}

/**
 * Register a hardened `ipcMain.handle` channel backed by:
 * 1. `channelRegistry.ts` single-source policy check
 * 2. Strict `requireCurrentMainFrame` origin validation (blocking subframes/iframes)
 * 3. Optional Zod-compatible runtime payload validation
 * 4. Optional `00000` showcase sandbox write/billing enforcement
 */
export function registerGuardedIpc<TArgs extends unknown[] = unknown[], TResult = unknown>(
  channel: string,
  options: RegisterGuardedIpcOptions<TArgs, TResult>,
): () => void {
  const requireRegistered = options.requireRegisteredChannel ?? true;
  const { sandboxPolicy } = resolveChannelSecurityPolicy(
    channel,
    options.sandboxPolicy,
    requireRegistered,
  );
  const framePolicy: GuardedIpcFramePolicy = options.frame ?? 'main';
  const allowInternalMainCall = framePolicy === 'main-or-internal';
  const ipc = options.ipc ?? ipcMain;

  if (options.idempotent !== false) {
    ipc.removeHandler?.(channel);
  }

  const runPrechecks = (event: IpcMainInvokeEvent, rawArgs: unknown[]): unknown[] => {
    options.assertSender?.(event, channel);
    requireCurrentMainFrame(event, { allowInternalMainCall });
    const validatedArgs = options.schema
      ? validateWithSchema(channel, options.schema, rawArgs, options.validateArgsTuple === true)
      : rawArgs;
    if (
      !options.shouldEnforceSandbox ||
      options.shouldEnforceSandbox(...(validatedArgs as TArgs))
    ) {
      enforceSandboxPolicy(
        sandboxPolicy,
        event,
        validatedArgs,
        options.extractSandboxTarget as
          | ((...args: never[]) => GuardedIpcSandboxTarget | undefined)
          | undefined,
        options.sandboxEnforcer,
      );
    }
    return validatedArgs;
  };

  const invokeHandler = (
    event: IpcMainInvokeEvent,
    validatedArgs: unknown[],
  ): TResult | Promise<TResult> => {
    if (options.securityScope) {
      const scopeCfg = options.securityScope;
      return import('./securityAndScopeMiddleware').then(({ runWithSecurityAndScopeMiddleware }) =>
        runWithSecurityAndScopeMiddleware(
          {
            ...scopeCfg.buildRequest(event, ...(validatedArgs as TArgs)),
            input: validatedArgs as TArgs,
          },
          () => options.handler(event, ...(validatedArgs as TArgs)),
          scopeCfg.pipelineOptions,
        ),
      );
    }
    return options.handler(event, ...(validatedArgs as TArgs));
  };

  const runWithGuardMapping = (
    event: IpcMainInvokeEvent,
    rawArgs: unknown[],
  ): TResult | Promise<TResult> => {
    let validatedArgs: unknown[];
    try {
      validatedArgs = runPrechecks(event, rawArgs);
    } catch (error) {
      if (options.onGuardRejected) {
        return options.onGuardRejected(
          error instanceof Error ? error : new Error(String(error)),
          event,
          ...(rawArgs as TArgs),
        );
      }
      throw error;
    }
    return invokeHandler(event, validatedArgs);
  };

  const invokeGuarded = (
    event: IpcMainInvokeEvent,
    ...rawArgs: unknown[]
  ): TResult | Promise<TResult> => runWithGuardMapping(event, rawArgs);

  liveGuardedHandlers.set(channel, invokeGuarded);

  if (options.syncPrecheck) {
    ipc.handle(channel, (event: IpcMainInvokeEvent, ...rawArgs: unknown[]) =>
      invokeGuarded(event, ...rawArgs),
    );
  } else {
    ipc.handle(channel, async (event: IpcMainInvokeEvent, ...rawArgs: unknown[]) =>
      invokeGuarded(event, ...rawArgs),
    );
  }

  return () => {
    if (liveGuardedHandlers.get(channel) === invokeGuarded) {
      liveGuardedHandlers.delete(channel);
    }
    ipc.removeHandler?.(channel);
  };
}

export interface RegisterLazyGuardedIpcOptions {
  /**
   * Frame origin guard policy checked synchronously BEFORE calling `activate()`:
   * - `'main'` (default): requires a live Electron main frame (`senderFrame === sender.mainFrame`).
   * - `'main-or-internal'`: additionally accepts unforgeable `MainProcessInternalEvent` tokens.
   */
  readonly frame?: GuardedIpcFramePolicy;
  /**
   * Single-flight lazy module activator expected to register the real guarded handler
   * for `channel` (via `registerGuardedIpc` / `defineGuardedIpcDomain` / `defineDomainAction`).
   */
  readonly activate: () => Promise<void>;
  /**
   * Require the channel to be declared in `channelRegistry.ts`. Defaults to `true`.
   */
  readonly requireRegisteredChannel?: boolean;
  /** Remove any previous handler before registering. Defaults to `true`. */
  readonly idempotent?: boolean;
  /** Dependency-injection seam for tests. Defaults to Electron's `ipcMain`. */
  readonly ipc?: Pick<typeof ipcMain, 'handle'> & Partial<Pick<typeof ipcMain, 'removeHandler'>>;
}

/**
 * Register a lazy `ipcMain.handle` proxy that:
 * 1. Synchronously enforces `channelRegistry.ts` parity at boot (`assertChannelRegistered`).
 * 2. Enforces `requireCurrentMainFrame` BEFORE triggering `activate()` so untrusted subframes
 *    never dynamically import lazy feature chunks.
 * 3. Delegates the first valid invocation directly into the real handler recorded in
 *    `liveGuardedHandlers`, preserving full Zod validation, `SecurityAndScopeMiddleware`,
 *    `00000` sandbox checks, and Mode-A `onGuardRejected` envelopes.
 *
 * Subsequent calls bypass this proxy completely because `registerGuardedIpc` (`idempotent: true`)
 * replaces the Electron `ipcMain.handle` slot with the real handler.
 */
export function registerLazyGuardedIpc(
  channel: string,
  options: RegisterLazyGuardedIpcOptions,
): () => void {
  const requireRegistered = options.requireRegisteredChannel ?? true;
  resolveChannelSecurityPolicy(channel, undefined, requireRegistered);
  const framePolicy: GuardedIpcFramePolicy = options.frame ?? 'main';
  const allowInternalMainCall = framePolicy === 'main-or-internal';
  const ipc = options.ipc ?? ipcMain;

  if (options.idempotent !== false) {
    ipc.removeHandler?.(channel);
  }

  let disposed = false;
  const stub = async (event: IpcMainInvokeEvent, ...rawArgs: unknown[]): Promise<unknown> => {
    requireCurrentMainFrame(event, { allowInternalMainCall });
    await options.activate();
    const liveHandler = liveGuardedHandlers.get(channel);
    if (!liveHandler || liveHandler === stub) {
      throw new Error(`native IPC [${channel}]: lazy-handler-not-registered`);
    }
    return liveHandler(event, ...rawArgs);
  };

  ipc.handle(channel, stub);

  return () => {
    if (disposed) return;
    disposed = true;
    if (liveGuardedHandlers.get(channel) === stub) {
      liveGuardedHandlers.delete(channel);
    }
    ipc.removeHandler?.(channel);
  };
}

export interface GuardedIpcDomainOptions {
  /** Functional domain name used for diagnostics and default middleware metadata. */
  readonly domain: string;
  /** Default frame guard policy for handlers in this domain. Defaults to `'main'`. */
  readonly frame?: GuardedIpcFramePolicy;
  /** Default synchronous precheck setting for handlers in this domain. */
  readonly syncPrecheck?: boolean;
  /** Default idempotent registration flag. Defaults to `true`. */
  readonly idempotent?: boolean;
  /** Default channelRegistry verification flag. Defaults to `true`. */
  readonly requireRegisteredChannel?: boolean;
  /** Optional DI seam for tests. Defaults to Electron's `ipcMain`. */
  readonly ipc?: Pick<typeof ipcMain, 'handle'> &
    Partial<Pick<typeof ipcMain, 'removeHandler' | 'on' | 'removeListener'>>;
  /** Optional shared sandbox enforcer override for tests. */
  readonly sandboxEnforcer?: GuardedIpcSandboxEnforcer;
  /** Optional shared `SecurityAndScopeMiddleware` pipeline options (e.g. test rating-track resolver). */
  readonly middlewareOptions?: SecurityMiddlewarePipelineOptions;
  /** Optional stricter domain-wide sender/document assertion run before `requireCurrentMainFrame`. */
  readonly assertSender?: (event: IpcMainInvokeEvent, channel: string) => void;
}

export interface ScopedGuardedIpcOptions<TArgs extends unknown[] = unknown[], TResult = unknown>
  extends Omit<RegisterGuardedIpcOptions<TArgs, TResult>, 'handler' | 'securityScope'> {
  readonly buildScopeRequest: (
    event: IpcMainInvokeEvent,
    ...args: TArgs
  ) => Omit<SecurityAndScopeRequest<TArgs>, 'input'>;
  readonly pipelineOptions?: SecurityMiddlewarePipelineOptions;
  readonly handler: (
    event: IpcMainInvokeEvent,
    scope: ResolvedSecurityScope,
    ...args: TArgs
  ) => TResult | Promise<TResult>;
}

export interface GuardedIpcDomainRegistrar {
  readonly domain: string;
  handle<TArgs extends unknown[] = unknown[], TResult = unknown>(
    channel: string,
    handlerOrOptions:
      | ((event: IpcMainInvokeEvent, ...args: TArgs) => TResult | Promise<TResult>)
      | RegisterGuardedIpcOptions<TArgs, TResult>,
  ): () => void;
  handleScoped<TArgs extends unknown[] = unknown[], TResult = unknown>(
    channel: string,
    options: ScopedGuardedIpcOptions<TArgs, TResult>,
  ): () => void;
  on<TArgs extends unknown[] = unknown[]>(
    channel: string,
    options: RegisterGuardedIpcOnOptions<TArgs>,
  ): () => void;
  channels(): readonly string[];
  dispose(): void;
}

/**
 * Declarative domain registrar unifying `registerGuardedIpc`, `channelRegistry` policy lookup,
 * `requireCurrentMainFrame`, optional domain-wide `assertSender`, and `SecurityAndScopeMiddleware`.
 * Tracks every registered channel and returns an idempotent `dispose()` for clean lifecycle teardown.
 */
export function defineGuardedIpcDomain(
  domainOptions: GuardedIpcDomainOptions,
): GuardedIpcDomainRegistrar {
  const registeredChannels: string[] = [];
  const disposers: Array<() => void> = [];
  let disposed = false;

  const trackDisposer = (channel: string, disposeChannel: () => void): (() => void) => {
    registeredChannels.push(channel);
    let removed = false;
    const once = () => {
      if (removed) return;
      removed = true;
      disposeChannel();
    };
    disposers.push(once);
    return once;
  };

  return {
    domain: domainOptions.domain,
    handle<TArgs extends unknown[] = unknown[], TResult = unknown>(
      channel: string,
      handlerOrOptions:
        | ((event: IpcMainInvokeEvent, ...args: TArgs) => TResult | Promise<TResult>)
        | RegisterGuardedIpcOptions<TArgs, TResult>,
    ): () => void {
      const opts: RegisterGuardedIpcOptions<TArgs, TResult> =
        typeof handlerOrOptions === 'function' ? { handler: handlerOrOptions } : handlerOrOptions;
      const mergedAssertSender =
        domainOptions.assertSender && opts.assertSender
          ? (event: IpcMainInvokeEvent, ch: string) => {
              domainOptions.assertSender!(event, ch);
              opts.assertSender!(event, ch);
            }
          : (opts.assertSender ?? domainOptions.assertSender);
      const mergedSecurityScope = opts.securityScope
        ? {
            buildRequest: opts.securityScope.buildRequest,
            pipelineOptions: opts.securityScope.pipelineOptions ?? domainOptions.middlewareOptions,
          }
        : undefined;
      const disposeChannel = registerGuardedIpc<TArgs, TResult>(channel, {
        ...(domainOptions.frame !== undefined ? { frame: domainOptions.frame } : {}),
        ...(domainOptions.syncPrecheck !== undefined
          ? { syncPrecheck: domainOptions.syncPrecheck }
          : {}),
        ...(domainOptions.idempotent !== undefined ? { idempotent: domainOptions.idempotent } : {}),
        ...(domainOptions.requireRegisteredChannel !== undefined
          ? { requireRegisteredChannel: domainOptions.requireRegisteredChannel }
          : {}),
        ...(domainOptions.ipc !== undefined ? { ipc: domainOptions.ipc } : {}),
        ...(domainOptions.sandboxEnforcer !== undefined
          ? { sandboxEnforcer: domainOptions.sandboxEnforcer }
          : {}),
        ...opts,
        ...(mergedAssertSender ? { assertSender: mergedAssertSender } : {}),
        ...(mergedSecurityScope ? { securityScope: mergedSecurityScope } : {}),
      });
      return trackDisposer(channel, disposeChannel);
    },
    handleScoped<TArgs extends unknown[] = unknown[], TResult = unknown>(
      channel: string,
      options: ScopedGuardedIpcOptions<TArgs, TResult>,
    ): () => void {
      const { buildScopeRequest, pipelineOptions, handler, ...rest } = options;
      const effectivePipelineOptions = pipelineOptions ?? domainOptions.middlewareOptions;
      return this.handle<TArgs, TResult>(channel, {
        ...rest,
        handler: async (event, ...args) => {
          const { runWithSecurityAndScopeMiddleware } = await import(
            './securityAndScopeMiddleware'
          );
          return runWithSecurityAndScopeMiddleware(
            { ...buildScopeRequest(event, ...args), input: args },
            (_input, scope) => handler(event, scope, ...args),
            effectivePipelineOptions,
          );
        },
      });
    },
    on<TArgs extends unknown[] = unknown[]>(
      channel: string,
      options: RegisterGuardedIpcOnOptions<TArgs>,
    ): () => void {
      const ipcOnSeam =
        options.ipc ??
        (domainOptions.ipc?.on && domainOptions.ipc?.removeListener
          ? { on: domainOptions.ipc.on, removeListener: domainOptions.ipc.removeListener }
          : undefined);
      const disposeChannel = registerGuardedIpcOn<TArgs>(channel, {
        ...(domainOptions.frame !== undefined ? { frame: domainOptions.frame } : {}),
        ...(domainOptions.requireRegisteredChannel !== undefined
          ? { requireRegisteredChannel: domainOptions.requireRegisteredChannel }
          : {}),
        ...(domainOptions.sandboxEnforcer !== undefined
          ? { sandboxEnforcer: domainOptions.sandboxEnforcer }
          : {}),
        ...(ipcOnSeam ? { ipc: ipcOnSeam } : {}),
        ...options,
      });
      return trackDisposer(channel, disposeChannel);
    },
    channels(): readonly string[] {
      return [...registeredChannels];
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const fn of disposers.splice(0)) {
        fn();
      }
    },
  };
}

/**
 * Register a hardened one-way `ipcMain.on` channel with identical frame, schema,
 * and `00000` showcase sandbox enforcement.
 */
export function registerGuardedIpcOn<TArgs extends unknown[] = unknown[]>(
  channel: string,
  options: RegisterGuardedIpcOnOptions<TArgs>,
): () => void {
  const requireRegistered = options.requireRegisteredChannel ?? true;
  const { sandboxPolicy } = resolveChannelSecurityPolicy(
    channel,
    options.sandboxPolicy,
    requireRegistered,
  );
  const framePolicy: GuardedIpcFramePolicy = options.frame ?? 'main';
  const allowInternalMainCall = framePolicy === 'main-or-internal';
  const ipc = options.ipc ?? ipcMain;

  const listener = (event: IpcMainEvent, ...rawArgs: unknown[]) => {
    let validatedArgs: unknown[];
    try {
      requireCurrentMainFrame(event, { allowInternalMainCall });
      validatedArgs = options.schema
        ? validateWithSchema(channel, options.schema, rawArgs, options.validateArgsTuple === true)
        : rawArgs;
      enforceSandboxPolicy(
        sandboxPolicy,
        event,
        validatedArgs,
        options.extractSandboxTarget as
          | ((...args: never[]) => GuardedIpcSandboxTarget | undefined)
          | undefined,
        options.sandboxEnforcer,
      );
    } catch (error) {
      if (options.onGuardRejected) {
        options.onGuardRejected(
          error instanceof Error ? error : new Error(String(error)),
          event,
          ...(rawArgs as TArgs),
        );
        return;
      }
      throw error;
    }
    options.handler(event, ...(validatedArgs as TArgs));
  };

  ipc.on(channel, listener);
  return () => {
    ipc.removeListener(channel, listener);
  };
}
