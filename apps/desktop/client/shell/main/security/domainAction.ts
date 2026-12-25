import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import {
  doesEffectiveRatingTrackAllowAdult,
  type EffectiveRatingTrackDecision,
} from '@closure/shared-contracts';
import type { IpcSandboxPolicy } from '@closure/shared-contracts/ipc/channelRegistry';
import {
  assertSafePath,
  assertStrictlyInside,
  assertWritableSafePath,
} from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  assertSenderBoundToProject,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
  type ResolveMainProjectRatingTrackOptions,
  type ShowcaseTargetObject,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  isMainProcessInternalEvent,
  registerGuardedIpc,
  requireCurrentMainFrame,
  type GuardedIpcFramePolicy,
  type GuardedIpcSandboxEnforcer,
  type GuardedIpcSandboxTarget,
  type RegisterGuardedIpcOptions,
  type ZodLikeSchema,
} from './guardedIpc';
import {
  SecurityMiddlewareError,
  type MainRatingTrackResolver,
} from '@closure/shell-core/security/securityAndScopeMiddleware';
import {
  assertNoSecretLeakInDto,
  type DtoLeakCheckOptions,
} from '@closure/shell-core/security/strictSecretVault';

export const DOMAIN_ACTION_GATE_ORDER = Object.freeze([
  'frame',
  'sandbox',
  'auth',
  'pathScope',
  'dualTrack',
  'projectLock',
  'handler',
  'redactDto',
] as const);

export type DomainActionGate = (typeof DOMAIN_ACTION_GATE_ORDER)[number];
export interface DomainActionGateTraceEvent {
  readonly gate: DomainActionGate;
  readonly outcome: 'pass' | 'skip' | 'deny';
  readonly detail?: string;
}

export type DomainActionAuthPolicy = 'project-bound' | 'optional-project-bound' | 'frame-only';
export type DomainActionSandboxWriteMode = 'allow' | 'write' | 'billing';
export type DomainActionSandboxWritePolicy<TArgs extends unknown[] = unknown[]> =
  | boolean
  | DomainActionSandboxWriteMode
  | ((...args: TArgs) => boolean | DomainActionSandboxWriteMode);

export type DomainActionPathScopeMode = 'none' | 'read' | 'write';
export interface DomainActionPathScopeConfig {
  readonly mode: DomainActionPathScopeMode;
  readonly paths?: readonly string[];
  readonly strictInsideBase?: string;
  readonly strictInsideTargets?: readonly string[];
}
export type DomainActionPathScopePolicy<TArgs extends unknown[] = unknown[]> =
  | DomainActionPathScopeMode
  | DomainActionPathScopeConfig
  | ((
      event: IpcMainInvokeEvent,
      ...args: TArgs
    ) => DomainActionPathScopeMode | DomainActionPathScopeConfig);

export interface DomainActionDualTrackOptions extends ResolveMainProjectRatingTrackOptions {
  readonly requireAdultTrack?: boolean;
}
export type DomainActionDualTrackPolicy<TArgs extends unknown[] = unknown[]> =
  | false
  | true
  | 'resolve'
  | 'require-adult'
  | DomainActionDualTrackOptions
  | ((
      event: IpcMainInvokeEvent,
      projectPath: string | undefined,
      ...args: TArgs
    ) => false | true | 'resolve' | 'require-adult' | DomainActionDualTrackOptions);

export type DomainActionProjectLockPolicy<TArgs extends unknown[] = unknown[]> =
  | boolean
  | ((
      event: IpcMainInvokeEvent,
      projectPath: string | undefined,
      ...args: TArgs
    ) => string | null | undefined | false);

export type DomainActionRedactDtoPolicy = boolean | DtoLeakCheckOptions;

export interface DomainActionProjectTarget {
  readonly projectId?: string | null;
  readonly projectDir?: string | null;
  readonly projectPath?: string | null;
}

export interface DomainActionContext {
  readonly channel: string;
  readonly event: IpcMainInvokeEvent;
  readonly projectPath: string | undefined;
  readonly projectId: string | undefined;
  readonly isShowcaseSandbox: boolean;
  readonly ratingTrack: EffectiveRatingTrackDecision | undefined;
  readonly allowAdult: boolean;
}

export type DomainActionLockRunner = <T>(
  projectDir: string,
  fn: () => Promise<T> | T,
) => Promise<T>;

export interface DefineDomainActionOptions<TArgs extends unknown[] = unknown[], TResult = unknown> {
  readonly channel: string;
  readonly frame?: GuardedIpcFramePolicy;
  readonly assertSender?: (event: IpcMainInvokeEvent, channel: string) => void;
  readonly schema?: ZodLikeSchema;
  readonly validateArgsTuple?: boolean;
  readonly auth?: DomainActionAuthPolicy;
  readonly sandboxWrite?: DomainActionSandboxWritePolicy<TArgs>;
  readonly sandboxPolicy?: IpcSandboxPolicy;
  readonly pathScope?: DomainActionPathScopePolicy<TArgs>;
  readonly dualTrack?: DomainActionDualTrackPolicy<TArgs>;
  readonly projectLock?: DomainActionProjectLockPolicy<TArgs>;
  readonly redactDto?: DomainActionRedactDtoPolicy;
  readonly resolveProjectTarget?: (...args: TArgs) => DomainActionProjectTarget | undefined;
  readonly onGuardRejected?: RegisterGuardedIpcOptions<TArgs, TResult>['onGuardRejected'];
  readonly requireRegisteredChannel?: boolean;
  readonly idempotent?: boolean;
  readonly syncPrecheck?: boolean;
  readonly ipc?: RegisterGuardedIpcOptions<TArgs, TResult>['ipc'];
  readonly sandboxEnforcer?: GuardedIpcSandboxEnforcer;
  readonly resolveRatingTrack?: MainRatingTrackResolver;
  readonly withLock?: DomainActionLockRunner;
  readonly onGateEvent?: (event: DomainActionGateTraceEvent) => void;
  readonly handler: (ctx: DomainActionContext, ...args: TArgs) => TResult | Promise<TResult>;
}

const nonEmpty = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;

function defaultExtractProjectTarget(
  args: readonly unknown[],
): DomainActionProjectTarget | undefined {
  const first = args[0];
  if (typeof first === 'string' && first.trim().length > 0) {
    const trimmed = first.trim();
    if (/^\d{5}$/.test(trimmed)) return { projectId: trimmed };
    if (
      trimmed.startsWith('/') ||
      trimmed.startsWith('\\\\') ||
      /^[A-Za-z]:[\\/]/.test(trimmed) ||
      /^\.\.?[\\/]/.test(trimmed)
    ) {
      return { projectPath: trimmed, projectDir: trimmed };
    }
    return undefined;
  }
  if (first && typeof first === 'object' && !Array.isArray(first)) {
    const rec = first as Record<string, unknown>;
    const projectId = nonEmpty(rec.projectId);
    const projectDir = nonEmpty(rec.projectDir) ?? nonEmpty(rec.dir);
    const projectPath = nonEmpty(rec.projectPath) ?? nonEmpty(rec.targetProjectPath);
    if (projectId || projectDir || projectPath) return { projectId, projectDir, projectPath };
  }
  return undefined;
}

function normalizeSandboxMode(
  raw: boolean | DomainActionSandboxWriteMode | undefined,
): DomainActionSandboxWriteMode {
  if (raw === true || raw === 'write') return 'write';
  if (raw === 'billing') return 'billing';
  return 'allow';
}

function toShowcaseTarget(
  target: DomainActionProjectTarget | undefined,
  event: IpcMainInvokeEvent | undefined,
): ShowcaseTargetObject {
  const projectPath = nonEmpty(target?.projectPath);
  const projectDir = nonEmpty(target?.projectDir) ?? projectPath;
  const projectId = nonEmpty(target?.projectId);
  const ipcEvent = event && !isMainProcessInternalEvent(event) ? event : undefined;
  return {
    ...(projectId ? { projectId } : {}),
    ...(projectDir ? { projectDir } : {}),
    ...(projectPath ? { projectPath } : {}),
    ...(ipcEvent ? { event: ipcEvent } : {}),
  };
}

/**
 * Single-source 6-gate domain action executor:
 * `frame -> sandbox (00000) -> auth (sender project binding) -> pathScope -> dualTrack (R18) -> projectLock -> handler -> redactDto`.
 */
export async function executeDomainAction<TArgs extends unknown[], TResult>(
  options: Omit<
    DefineDomainActionOptions<TArgs, TResult>,
    | 'ipc'
    | 'idempotent'
    | 'syncPrecheck'
    | 'onGuardRejected'
    | 'requireRegisteredChannel'
    | 'sandboxPolicy'
    | 'sandboxEnforcer'
    | 'schema'
    | 'validateArgsTuple'
  >,
  event: IpcMainInvokeEvent,
  args: TArgs,
  precheckedFrame = false,
): Promise<TResult> {
  const emit = (gate: DomainActionGate, outcome: 'pass' | 'skip' | 'deny', detail?: string) => {
    options.onGateEvent?.({ gate, outcome, ...(detail !== undefined ? { detail } : {}) });
  };
  const runGate = <T>(gate: DomainActionGate, fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      emit(gate, 'deny', err instanceof Error ? err.message : String(err));
      throw err;
    }
  };

  // Gate 1: Main-frame origin check
  runGate('frame', () => {
    if (!precheckedFrame) {
      options.assertSender?.(event, options.channel);
      requireCurrentMainFrame(event, {
        allowInternalMainCall: options.frame === 'main-or-internal',
      });
    }
    emit('frame', 'pass', options.frame ?? 'main');
  });

  const target = options.resolveProjectTarget
    ? options.resolveProjectTarget(...args)
    : defaultExtractProjectTarget(args);
  const rawPath = nonEmpty(target?.projectPath) ?? nonEmpty(target?.projectDir);
  const projectPath = rawPath ? path.resolve(rawPath) : undefined;
  const projectId = nonEmpty(target?.projectId);
  const showcaseTarget = toShowcaseTarget(target, event);

  // Gate 2: 00000 Showcase Sandbox write/billing enforcement
  const sandboxMode = normalizeSandboxMode(
    typeof options.sandboxWrite === 'function'
      ? options.sandboxWrite(...args)
      : options.sandboxWrite,
  );
  runGate('sandbox', () => {
    if (sandboxMode === 'billing') {
      assertNotShowcaseSandboxBilling(showcaseTarget);
      emit('sandbox', 'pass', 'billing');
    } else if (sandboxMode === 'write') {
      assertNotShowcaseSandboxWrite(showcaseTarget);
      emit('sandbox', 'pass', 'write');
    } else {
      emit('sandbox', 'skip', 'allow');
    }
  });
  const isShowcaseSandbox = isShowcaseSandboxTarget(showcaseTarget);

  // Gate 3: Sender <-> active project scope binding (Fail-Closed for 'project-bound')
  const authPolicy: DomainActionAuthPolicy = options.auth ?? 'project-bound';
  runGate('auth', () => {
    if (authPolicy === 'frame-only' || isMainProcessInternalEvent(event)) {
      emit('auth', 'skip', authPolicy);
      return;
    }
    if (!projectPath && !projectId) {
      if (authPolicy === 'optional-project-bound') {
        emit('auth', 'skip', 'optional-project-bound:absent');
        return;
      }
      throw new Error(`native IPC [${options.channel}]: missing-project-target`);
    }
    assertSenderBoundToProject(event, {
      ...(projectPath ? { projectDir: projectPath } : {}),
      ...(projectId ? { projectId } : {}),
      channel: options.channel,
    });
    emit('auth', 'pass', authPolicy);
  });

  // Gate 4: Path containment & writability (Fail-Closed when mode is 'read' | 'write')
  const rawPathScope =
    typeof options.pathScope === 'function'
      ? options.pathScope(event, ...args)
      : (options.pathScope ?? 'none');
  const pathConfig: DomainActionPathScopeConfig =
    typeof rawPathScope === 'string' ? { mode: rawPathScope } : rawPathScope;
  runGate('pathScope', () => {
    const pathsToCheck = pathConfig.paths ?? (projectPath ? [projectPath] : []);
    if (pathConfig.mode === 'read' || pathConfig.mode === 'write') {
      if (pathsToCheck.length === 0) {
        throw new Error(`native IPC [${options.channel}]: missing-path-scope-target`);
      }
      for (const p of pathsToCheck) {
        if (typeof p !== 'string' || !p.trim()) {
          throw new Error(`native IPC [${options.channel}]: invalid-path-scope-target`);
        }
        if (pathConfig.mode === 'write') assertWritableSafePath(p);
        else assertSafePath(p);
      }
      if (pathConfig.strictInsideBase && pathConfig.strictInsideTargets) {
        for (const p of pathConfig.strictInsideTargets)
          assertStrictlyInside(pathConfig.strictInsideBase, p);
      }
      emit('pathScope', 'pass', pathConfig.mode);
    } else {
      emit('pathScope', 'skip', 'none');
    }
  });

  // Gate 5: Authoritative EffectiveRatingTrack (Fail-Closed dual-track gate)
  const rawDualTrack =
    typeof options.dualTrack === 'function'
      ? options.dualTrack(event, projectPath, ...args)
      : (options.dualTrack ?? false);
  let ratingTrack: EffectiveRatingTrackDecision | undefined;
  let allowAdult = false;
  runGate('dualTrack', () => {
    if (!rawDualTrack) {
      emit('dualTrack', 'skip', 'disabled');
      return;
    }
    const dualOpts: DomainActionDualTrackOptions =
      rawDualTrack === true || rawDualTrack === 'resolve'
        ? {}
        : rawDualTrack === 'require-adult'
          ? { requireAdultTrack: true }
          : rawDualTrack;
    ratingTrack = (options.resolveRatingTrack ?? resolveProjectEffectiveRatingTrack)(
      projectPath ?? null,
      dualOpts,
    );
    allowAdult = !isShowcaseSandbox && doesEffectiveRatingTrackAllowAdult(ratingTrack.track);
    if (dualOpts.requireAdultTrack === true && !allowAdult) {
      throw new SecurityMiddlewareError(
        'rating-track-blocked',
        'ratingTrack',
        `Domain action "${options.channel}" requires adult rating track, but effective track is "${ratingTrack.track}"`,
        ratingTrack.reason ?? ratingTrack.track,
      );
    }
    emit('dualTrack', 'pass', ratingTrack.track);
  });

  // Gate 6: Optional project lock serialization + handler execution + DTO secret redaction
  const ctx: DomainActionContext = Object.freeze({
    channel: options.channel,
    event,
    projectPath,
    projectId,
    isShowcaseSandbox,
    ratingTrack,
    allowAdult,
  });
  const lockTarget =
    typeof options.projectLock === 'function'
      ? options.projectLock(event, projectPath, ...args)
      : options.projectLock === true
        ? projectPath
        : undefined;
  const runHandler = async (): Promise<TResult> => {
    emit('handler', 'pass', options.channel);
    return await options.handler(ctx, ...args);
  };
  let result: TResult;
  if (typeof lockTarget === 'string' && lockTarget.trim().length > 0) {
    emit('projectLock', 'pass', lockTarget);
    const lockRunner =
      options.withLock ??
      (await import('@closure/storage-engine/fs/projectWriteLock')).withProjectLock;
    result = await lockRunner(lockTarget, runHandler);
  } else if (options.projectLock === true) {
    emit('projectLock', 'deny', 'missing-project-lock-target');
    throw new Error(`native IPC [${options.channel}]: missing-project-lock-target`);
  } else {
    emit('projectLock', 'skip', 'unlocked');
    result = await runHandler();
  }

  runGate('redactDto', () => {
    if (!options.redactDto) {
      emit('redactDto', 'skip', 'disabled');
      return;
    }
    assertNoSecretLeakInDto(result, options.redactDto === true ? {} : options.redactDto);
    emit('redactDto', 'pass', 'clean');
  });

  return result;
}

/** Declarative single-source IPC domain action helper wrapping `registerGuardedIpc` + 6-gate middleware. */
export function defineDomainAction<TArgs extends unknown[] = unknown[], TResult = unknown>(
  options: DefineDomainActionOptions<TArgs, TResult>,
): () => void {
  const staticSandboxPolicy: IpcSandboxPolicy | undefined =
    options.sandboxPolicy ??
    (options.sandboxWrite === 'billing'
      ? 'deny-showcase-billing'
      : options.sandboxWrite === true || options.sandboxWrite === 'write'
        ? 'deny-showcase-write'
        : undefined);

  const shouldEnforceSandbox =
    typeof options.sandboxWrite === 'function'
      ? (...args: TArgs) =>
          normalizeSandboxMode(
            (options.sandboxWrite as (...a: TArgs) => boolean | DomainActionSandboxWriteMode)(
              ...args,
            ),
          ) !== 'allow'
      : undefined;

  const extractSandboxTarget = (...args: TArgs): GuardedIpcSandboxTarget | undefined => {
    const target = options.resolveProjectTarget
      ? options.resolveProjectTarget(...args)
      : defaultExtractProjectTarget(args);
    if (!target) return undefined;
    return {
      ...(target.projectId ? { projectId: target.projectId } : {}),
      ...(target.projectDir ? { projectDir: target.projectDir } : {}),
      ...(target.projectPath ? { projectPath: target.projectPath } : {}),
    };
  };

  return registerGuardedIpc<TArgs, TResult>(options.channel, {
    frame: options.frame ?? 'main',
    ...(options.assertSender ? { assertSender: options.assertSender } : {}),
    ...(options.schema ? { schema: options.schema } : {}),
    ...(options.validateArgsTuple !== undefined
      ? { validateArgsTuple: options.validateArgsTuple }
      : {}),
    ...(staticSandboxPolicy ? { sandboxPolicy: staticSandboxPolicy } : {}),
    extractSandboxTarget,
    ...(shouldEnforceSandbox ? { shouldEnforceSandbox } : {}),
    ...(options.onGuardRejected ? { onGuardRejected: options.onGuardRejected } : {}),
    ...(options.requireRegisteredChannel !== undefined
      ? { requireRegisteredChannel: options.requireRegisteredChannel }
      : {}),
    ...(options.idempotent !== undefined ? { idempotent: options.idempotent } : {}),
    ...(options.syncPrecheck !== undefined ? { syncPrecheck: options.syncPrecheck } : {}),
    ...(options.ipc ? { ipc: options.ipc } : {}),
    ...(options.sandboxEnforcer ? { sandboxEnforcer: options.sandboxEnforcer } : {}),
    handler: (event, ...args) => executeDomainAction(options, event, args, true),
  });
}

export interface DomainActionRegistrarDefaults {
  readonly frame?: GuardedIpcFramePolicy;
  readonly assertSender?: (event: IpcMainInvokeEvent, channel: string) => void;
  readonly auth?: DomainActionAuthPolicy;
  readonly redactDto?: DomainActionRedactDtoPolicy;
  readonly requireRegisteredChannel?: boolean;
  readonly idempotent?: boolean;
  readonly syncPrecheck?: boolean;
  readonly ipc?: RegisterGuardedIpcOptions['ipc'];
  readonly sandboxEnforcer?: GuardedIpcSandboxEnforcer;
  readonly resolveRatingTrack?: MainRatingTrackResolver;
  readonly withLock?: DomainActionLockRunner;
  readonly onGateEvent?: (event: DomainActionGateTraceEvent) => void;
}

export interface DomainActionRegistrar {
  action<TArgs extends unknown[] = unknown[], TResult = unknown>(
    options: DefineDomainActionOptions<TArgs, TResult>,
  ): () => void;
  channels(): readonly string[];
  dispose(): void;
}

export function createDomainActionRegistrar(
  defaults: DomainActionRegistrarDefaults = {},
): DomainActionRegistrar {
  const registered: string[] = [];
  const disposers: Array<() => void> = [];
  let disposed = false;
  return {
    action<TArgs extends unknown[] = unknown[], TResult = unknown>(
      options: DefineDomainActionOptions<TArgs, TResult>,
    ): () => void {
      const disposeChannel = defineDomainAction<TArgs, TResult>({
        ...defaults,
        ...options,
        ...(defaults.assertSender && options.assertSender
          ? {
              assertSender: (event, ch) => {
                defaults.assertSender!(event, ch);
                options.assertSender!(event, ch);
              },
            }
          : {}),
      });
      registered.push(options.channel);
      let done = false;
      const once = () => {
        if (!done) {
          done = true;
          disposeChannel();
        }
      };
      disposers.push(once);
      return once;
    },
    channels: () => [...registered],
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const fn of disposers.splice(0)) fn();
    },
  };
}
