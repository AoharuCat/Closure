import type { CreateSessionInput, WorkflowRuntime } from '@closure/desktop-agent';
import type { WorkbenchAuthority } from '@closure/shared-contracts';
import {
  isShowcaseSandboxReadonlyError,
  isShowcaseSandboxTarget,
} from '@closure/shell-core/core/showcaseExecutionPolicy';

type BootstrapSession = {
  id: string;
  projectPath?: string;
  permissionMode?: string;
  capabilityMode?: string;
};

type BootstrapLogger = {
  debug(fields: Record<string, unknown>, message: string): void;
};

type SetNativeWorkbenchModePort = (input: {
  projectPath: string;
  sessionId: string;
  state: 'discussion' | 'execution';
}) => Promise<WorkbenchAuthority>;

export async function bootstrapWorkbenchModeOnCreateSession<T extends BootstrapSession>(params: {
  coerced: CreateSessionInput & { permissionMode?: unknown };
  session: T;
  runtime: Pick<WorkflowRuntime, 'getSession'> &
    Partial<Pick<WorkflowRuntime, 'refreshWorkbenchAuthority' | 'setSessionPermissionMode'>>;
  setNativeWorkbenchMode?: SetNativeWorkbenchModePort;
  logger: BootstrapLogger;
}): Promise<T> {
  const { coerced, session, runtime, setNativeWorkbenchMode, logger } = params;
  const rawPermissionMode = coerced.permissionMode;
  const rawMode =
    coerced.mode ??
    (rawPermissionMode === 'execution' ||
    rawPermissionMode === 'discussion' ||
    rawPermissionMode === 'readonly'
      ? rawPermissionMode
      : undefined);
  const requestedState =
    rawMode ??
    (session.permissionMode === 'execution' || session.permissionMode === 'discussion'
      ? session.permissionMode
      : undefined);
  const isRestrictedCapability =
    rawMode === 'readonly' ||
    rawPermissionMode === 'readonly' ||
    coerced.behaviorMode === 'discuss' ||
    coerced.behaviorMode === 'plan' ||
    session.permissionMode === 'readonly' ||
    session.capabilityMode === 'readonly' ||
    session.capabilityMode === 'discuss' ||
    session.capabilityMode === 'plan';
  const bootstrapState =
    requestedState === 'execution' && !isRestrictedCapability
      ? 'execution'
      : requestedState === 'discussion' &&
          session.permissionMode !== 'readonly' &&
          session.capabilityMode !== 'readonly' &&
          session.capabilityMode !== 'discuss' &&
          session.capabilityMode !== 'plan'
        ? 'discussion'
        : undefined;
  if (
    !session.projectPath ||
    bootstrapState === undefined ||
    isShowcaseSandboxTarget({ projectPath: session.projectPath }) ||
    !setNativeWorkbenchMode
  ) {
    return session;
  }
  try {
    const authority = await setNativeWorkbenchMode({
      projectPath: session.projectPath,
      sessionId: session.id,
      state: bootstrapState,
    });
    let authorityRefreshed = false;
    if (typeof runtime.refreshWorkbenchAuthority === 'function') {
      try {
        await runtime.refreshWorkbenchAuthority(session.id);
        authorityRefreshed = true;
      } catch (refreshErr) {
        if (
          !(
            refreshErr instanceof Error &&
            refreshErr.message === 'workbench-authority-projection-unavailable'
          )
        ) {
          logger.debug(
            { err: refreshErr, sessionId: session.id },
            'best-effort workbench authority refresh skipped on create-session',
          );
        }
      }
    }
    if (
      !authorityRefreshed &&
      authority?.state &&
      (authority.state === 'execution' || authority.state === 'discussion') &&
      typeof runtime.setSessionPermissionMode === 'function'
    ) {
      runtime.setSessionPermissionMode(session.id, authority.state);
    }
    return (runtime.getSession?.(session.id, session.projectPath) as T | undefined) ?? session;
  } catch (err) {
    if (isShowcaseSandboxReadonlyError(err)) throw err;
    logger.debug(
      { err, sessionId: session.id },
      'best-effort native workbench mode bootstrap skipped on create-session',
    );
    return session;
  }
}
