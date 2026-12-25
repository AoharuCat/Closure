import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import {
  WORKBENCH_EXECUTION_QUESTION_PREFIX,
  workbenchRequestSchemas,
  workbenchTaskViewInputSchema,
  workbenchChildRoundTargetInputSchema,
  workbenchChildRoundActionInputSchema,
} from '@closure/shared-contracts';
import type { WorkflowRuntime } from '@closure/desktop-agent';
import { WORKBENCH_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import { nativeDialoguePorts } from '../runtime/piDurable/dialogueHostRegistry';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { authorizedNativeProject } from '../core/nativeProjectAuthority';

function requireCapability<T>(operation: T | undefined): T {
  if (!operation) throw new Error('workbench:host-unavailable');
  return operation;
}

function assertNotReadonlyWorkbenchSession(
  runtime: Pick<WorkflowRuntime, 'refreshWorkbenchAuthority' | 'resolveQuestion'> &
    Partial<Pick<WorkflowRuntime, 'getSession'>>,
  sessionId: string,
  projectPath: string,
): void {
  const session = runtime.getSession?.(sessionId, projectPath);
  if (session && (session.permissionMode === 'readonly' || session.capabilityMode === 'readonly')) {
    throw new Error('workbench-readonly-session-cannot-escalate');
  }
}

function assertNotRestrictedWorkbenchEscalation(
  runtime: Pick<WorkflowRuntime, 'refreshWorkbenchAuthority' | 'resolveQuestion'> &
    Partial<Pick<WorkflowRuntime, 'getSession'>>,
  sessionId: string,
  projectPath: string,
): void {
  const session = runtime.getSession?.(sessionId, projectPath);
  if (session && (session.capabilityMode === 'discuss' || session.capabilityMode === 'plan')) {
    throw new Error('workbench-restricted-session-cannot-escalate');
  }
}

/** Registration is inert; project/session construction occurs only on a qualified invoke. */
export function registerWorkbenchIpc(deps: {
  runtime: () => Pick<WorkflowRuntime, 'refreshWorkbenchAuthority' | 'resolveQuestion'> &
    Partial<Pick<WorkflowRuntime, 'getSession'>>;
}): void {
  const domain = defineGuardedIpcDomain({
    domain: 'workbench',
    idempotent: false,
    assertSender: (event: IpcMainInvokeEvent) => {
      if (
        !event?.sender ||
        event.sender.isDestroyed?.() ||
        !event.senderFrame ||
        event.senderFrame !== event.sender.mainFrame
      ) {
        throw new Error('workbench:untrusted-frame');
      }
    },
  });
  function register<S extends z.ZodType, Result>(
    channel: string,
    schema: S,
    projectPath: (input: z.output<S>) => string,
    operation: (input: z.output<S>) => Promise<Result>,
  ): void {
    domain.handle<[unknown]>(channel, {
      extractSandboxTarget(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
        const rec = raw as Record<string, unknown>;
        const target =
          rec.target && typeof rec.target === 'object'
            ? (rec.target as Record<string, unknown>)
            : undefined;
        const op =
          target?.operation && typeof target.operation === 'object'
            ? (target.operation as Record<string, unknown>)
            : undefined;
        const p = rec.projectPath ?? op?.projectPath;
        return typeof p === 'string' ? { projectPath: p } : undefined;
      },
      handler: async (event: IpcMainInvokeEvent, raw: unknown) => {
        const input = schema.parse(raw);
        authorizedNativeProject(event, projectPath(input));
        // Preserve the exact native operation reference; authorization is a check,
        // not permission to rewrite an attempt's original project/session basis.
        return operation(input);
      },
    });
  }

  register(
    WORKBENCH_CHANNELS.read,
    workbenchRequestSchemas.read,
    (input) => input.projectPath,
    (input) => requireCapability(nativeDialoguePorts.readNativeWorkbench)(input),
  );
  register(
    WORKBENCH_CHANNELS.readTarget,
    workbenchRequestSchemas.read,
    (input) => input.projectPath,
    (input) => requireCapability(nativeDialoguePorts.readNativeWorkbenchTarget)(input),
  );
  register(
    WORKBENCH_CHANNELS.readTaskView,
    workbenchTaskViewInputSchema,
    (input) => input.projectPath,
    (input) => requireCapability(nativeDialoguePorts.readNativeWorkbenchTaskView)(input),
  );
  register(
    WORKBENCH_CHANNELS.readChildRoundTarget,
    workbenchChildRoundTargetInputSchema,
    (input) => input.projectPath,
    (input) => requireCapability(nativeDialoguePorts.readNativeWorkbenchChildRoundTarget)(input),
  );
  register(
    WORKBENCH_CHANNELS.readChildRoundAction,
    workbenchChildRoundActionInputSchema,
    (input) => input.projectPath,
    (input) => requireCapability(nativeDialoguePorts.readNativeWorkbenchChildRoundAction)(input),
  );
  register(
    WORKBENCH_CHANNELS.readDiscussion,
    workbenchRequestSchemas.readDiscussion,
    (input) => input.projectPath,
    (input) => requireCapability(nativeDialoguePorts.readNativeWorkbenchDiscussion)(input),
  );
  register(
    WORKBENCH_CHANNELS.readCheckpointHistory,
    workbenchRequestSchemas.readCheckpointHistory,
    (input) => input.projectPath,
    (input) => requireCapability(nativeDialoguePorts.readNativeWorkbenchCheckpointHistory)(input),
  );
  register(
    WORKBENCH_CHANNELS.requestExecution,
    workbenchRequestSchemas.requestExecution,
    (input) => input.projectPath,
    (input) => requireCapability(nativeDialoguePorts.requestNativeWorkbenchExecution)(input),
  );
  register(
    WORKBENCH_CHANNELS.answerExecution,
    workbenchRequestSchemas.answerExecution,
    (input) => input.projectPath,
    async (input) => {
      const runtime = deps.runtime();
      assertNotReadonlyWorkbenchSession(runtime, input.sessionId, input.projectPath);
      const persistSessionExecution =
        input.allow === true && input.persistSessionExecution === true;
      let setModePort: typeof nativeDialoguePorts.setNativeWorkbenchMode | undefined;
      if (persistSessionExecution) {
        assertNotRestrictedWorkbenchEscalation(runtime, input.sessionId, input.projectPath);
        setModePort = requireCapability(nativeDialoguePorts.setNativeWorkbenchMode);
      }
      await requireCapability(nativeDialoguePorts.answerNativeWorkbenchExecution)(input);
      let modeSwitchError: unknown;
      if (setModePort) {
        try {
          await setModePort({
            projectPath: input.projectPath,
            sessionId: input.sessionId,
            state: 'execution',
          });
        } catch (error) {
          modeSwitchError = error;
        }
      }
      // The host records the genuine author answer first. Re-read it into the
      // running session before waking its existing question-channel waiter.
      const authority = await runtime.refreshWorkbenchAuthority(input.sessionId);
      const resolved = runtime.resolveQuestion(
        input.sessionId,
        `${WORKBENCH_EXECUTION_QUESTION_PREFIX}${input.questionId}`,
        { kind: 'write', text: input.text },
        input.projectPath,
      );
      if (resolved.fallback === true) throw new Error('workbench:answer-continuation-recovery');
      if (modeSwitchError !== undefined) throw modeSwitchError;
      return authority;
    },
  );
  register(
    WORKBENCH_CHANNELS.revokeExecution,
    workbenchRequestSchemas.revokeExecution,
    (input) => input.projectPath,
    async (input) => {
      const runtime = deps.runtime();
      assertNotReadonlyWorkbenchSession(runtime, input.sessionId, input.projectPath);
      await requireCapability(nativeDialoguePorts.revokeNativeWorkbenchExecution)(input);
      return runtime.refreshWorkbenchAuthority(input.sessionId);
    },
  );
  register(
    WORKBENCH_CHANNELS.setMode,
    workbenchRequestSchemas.setMode,
    (input) => input.projectPath,
    async (input) => {
      if (input.state === 'execution') {
        const runtime = deps.runtime();
        assertNotReadonlyWorkbenchSession(runtime, input.sessionId, input.projectPath);
        assertNotRestrictedWorkbenchEscalation(runtime, input.sessionId, input.projectPath);
      }
      const authority = await requireCapability(nativeDialoguePorts.setNativeWorkbenchMode)(input);
      try {
        return await deps.runtime().refreshWorkbenchAuthority(input.sessionId);
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === 'workbench-authority-projection-unavailable'
        ) {
          return authority;
        }
        throw error;
      }
    },
  );
  register(
    WORKBENCH_CHANNELS.writeDraft,
    workbenchRequestSchemas.writeDraft,
    (input) => input.projectPath,
    (input) => requireCapability(nativeDialoguePorts.writeNativeWorkbenchDraft)(input),
  );
  register(
    WORKBENCH_CHANNELS.readDraft,
    workbenchRequestSchemas.readDraft,
    (input) => input.projectPath,
    (input) => requireCapability(nativeDialoguePorts.readNativeWorkbenchDraft)(input),
  );
  register(
    WORKBENCH_CHANNELS.discoverDrafts,
    workbenchRequestSchemas.discoverDrafts,
    (input) => input.projectPath,
    (input) => requireCapability(nativeDialoguePorts.discoverNativeWorkbenchDrafts)(input),
  );
  register(
    WORKBENCH_CHANNELS.browseDrafts,
    workbenchRequestSchemas.browseDrafts,
    (input) => input.projectPath,
    (input) => requireCapability(nativeDialoguePorts.browseNativeWorkbenchDrafts)(input),
  );
  register(
    WORKBENCH_CHANNELS.message,
    workbenchRequestSchemas.message,
    (input) => input.target.operation.projectPath,
    (input) => requireCapability(nativeDialoguePorts.sendNativeWorkbenchMessage)(input),
  );
  register(
    WORKBENCH_CHANNELS.readMessage,
    workbenchRequestSchemas.message,
    (input) => input.target.operation.projectPath,
    (input) => requireCapability(nativeDialoguePorts.readNativeWorkbenchMessage)(input),
  );
  register(
    WORKBENCH_CHANNELS.listMessages,
    workbenchRequestSchemas.listMessages,
    (input) => input.projectPath,
    (input) => requireCapability(nativeDialoguePorts.listNativeWorkbenchMessages)(input),
  );
  register(
    WORKBENCH_CHANNELS.cancelMessage,
    workbenchRequestSchemas.cancelMessage,
    (input) => input.projectPath,
    (input) => requireCapability(nativeDialoguePorts.cancelNativeWorkbenchMessage)(input),
  );
  register(
    WORKBENCH_CHANNELS.control,
    workbenchRequestSchemas.control,
    (input) => input.target.operation.projectPath,
    (input) => requireCapability(nativeDialoguePorts.controlNativeWorkbenchTask)(input),
  );
}
