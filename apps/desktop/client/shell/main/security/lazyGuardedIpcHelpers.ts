import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import type { IpcSandboxPolicy } from '@closure/shared-contracts/ipc/channelRegistry';
import type { GuardedIpcEvent } from './guardedIpc';

const SHOWCASE_SANDBOX_PROJECT_ID = '00000';
const SHOWCASE_SANDBOX_SUBDIR_NORM = 'showcase-sandbox/magical-girl-rice-shower';
export const GUARDED_IPC_SANDBOX_READONLY_ERROR = 'showcase-sandbox-readonly';

export type GuardedIpcLiveHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;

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
  /** Require the channel to be declared in `channelRegistry.ts`. Defaults to `true`. */
  readonly requireRegisteredChannel?: boolean;
  /** Remove any previous handler before registering. Defaults to `true`. */
  readonly idempotent?: boolean;
  /** Dependency-injection seam for tests. Defaults to Electron's `ipcMain`. */
  readonly ipc?: {
    handle(channel: string, listener: GuardedIpcLiveHandler): unknown;
    removeHandler?(channel: string): unknown;
  };
}

const liveGuardedHandlers = new Map<string, GuardedIpcLiveHandler>();
const pendingLazyStubHandlers = new Map<
  string,
  { readonly stub: GuardedIpcLiveHandler; readonly ipc: object }
>();

export function setPendingLazyStub(
  channel: string,
  stub: GuardedIpcLiveHandler,
  ipc: object,
): void {
  pendingLazyStubHandlers.set(channel, { stub, ipc });
}

export function hasPendingLazyStub(channel: string, ipc: object): boolean {
  return pendingLazyStubHandlers.get(channel)?.ipc === ipc;
}

export function clearPendingLazyStubIfIpc(channel: string, ipc: object): void {
  if (pendingLazyStubHandlers.get(channel)?.ipc === ipc) {
    pendingLazyStubHandlers.delete(channel);
  }
}

export function deletePendingLazyStubIfCurrent(channel: string, stub: GuardedIpcLiveHandler): void {
  if (pendingLazyStubHandlers.get(channel)?.stub === stub) {
    pendingLazyStubHandlers.delete(channel);
  }
}

export function setLiveGuardedHandler(channel: string, handler: GuardedIpcLiveHandler): void {
  liveGuardedHandlers.set(channel, handler);
}

export function deleteLiveGuardedHandlerIfCurrent(
  channel: string,
  handler: GuardedIpcLiveHandler,
): void {
  if (liveGuardedHandlers.get(channel) === handler) {
    liveGuardedHandlers.delete(channel);
  }
}

export function getLiveGuardedHandler(channel: string): GuardedIpcLiveHandler | undefined {
  return liveGuardedHandlers.get(channel);
}

export function createLazyGuardedStub(
  channel: string,
  options: {
    readonly allowInternalMainCall: boolean;
    readonly activate: () => Promise<void>;
    readonly requireMainFrame: (
      event: GuardedIpcEvent | undefined,
      opts?: { readonly allowInternalMainCall?: boolean },
    ) => void;
  },
): GuardedIpcLiveHandler {
  const stub: GuardedIpcLiveHandler = async (
    event: IpcMainInvokeEvent,
    ...rawArgs: unknown[]
  ): Promise<unknown> => {
    options.requireMainFrame(event, { allowInternalMainCall: options.allowInternalMainCall });
    await options.activate();
    const liveHandler = getLiveGuardedHandler(channel);
    if (!liveHandler || liveHandler === stub) {
      throw new Error(`native IPC [${channel}]: lazy-handler-not-registered`);
    }
    return liveHandler(event, ...rawArgs);
  };
  return stub;
}

export function isSandboxRestrictedPolicy(policy: IpcSandboxPolicy): boolean {
  return policy === 'deny-showcase-write' || policy === 'deny-showcase-billing';
}

function normalizePathHint(candidate: string): string {
  return path.resolve(candidate).replace(/\\/g, '/').toLowerCase();
}

export function assertBaselineShowcaseSandboxTarget(target: GuardedIpcSandboxTarget): void {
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

export function inferSandboxTargetFromArgs(
  args: readonly unknown[],
): GuardedIpcSandboxTarget | undefined {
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
      return { projectId, projectDir, projectPath };
    }
  }
  return undefined;
}
