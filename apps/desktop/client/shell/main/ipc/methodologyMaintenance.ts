import { createHash, randomUUID } from 'node:crypto';
import { hashProjectDocumentOnDiskSync } from '@closure/storage-engine/sync/projectShardedReader';
import {
  assignmentModelRef,
  type MethodologyRecommendationReadOptions,
  type WorkflowRuntime,
} from '@closure/desktop-agent';
import type { NativeDialoguePorts } from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { readTaskModelSlots } from '@closure/shell-core/config/taskModelSlots';
import {
  enrichSlotAssignment,
  resolveDefaultNativeModelRef,
  resolveModel,
} from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { assertWithinProject, normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import {
  isShowcaseSandboxTarget,
  ShowcaseSandboxReadonlyError,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  createNativePipelineOperation,
  type NativePipelineOperation,
} from '@closure/pi-runtime-host/ipc/toolHandlers/nativePipelineOperation';

export function createMethodologyMaintenanceRead(input: {
  runtime: WorkflowRuntime;
  projectPath: string;
  sessionId: string;
  assertRequestCurrent: () => void;
  isBusy: () => boolean;
  registerAbort: (controller: AbortController) => void;
  unregisterAbort: (controller: AbortController) => void;
  resolveExternalTurnMode?: NativeDialoguePorts['resolveExternalTurnMode'];
}): MethodologyRecommendationReadOptions {
  return {
    sessionId: input.sessionId,
    begin: (exam) => {
      if (isShowcaseSandboxTarget({ projectPath: input.projectPath })) {
        throw new ShowcaseSandboxReadonlyError('billing', input.projectPath);
      }
      const controller = new AbortController();
      const sourceHash = () => {
        controller.signal.throwIfAborted();
        input.assertRequestCurrent();
        const session = input.runtime.getSession(input.sessionId, input.projectPath);
        if (
          !session ||
          normalizeProjectKey(session.projectPath) !== normalizeProjectKey(input.projectPath) ||
          session.parentId ||
          session.sessionRole === 'child' ||
          session.status === 'running' ||
          input.isBusy()
        ) {
          throw new Error('native-methodology-maintenance-source-unavailable');
        }
        const projectDigest = hashProjectDocumentOnDiskSync(input.projectPath, {
          assertPath: (filePath) => assertWithinProject(input.projectPath, filePath),
        });
        return createHash('sha256')
          .update(
            JSON.stringify([
              session.id,
              session.projectPath,
              session.messages,
              session.contextState,
              projectDigest,
              readTaskModelSlots(),
              readModelConfigFromDisk(),
            ]),
          )
          .digest('hex');
      };
      const basis = sourceHash();
      const selected = resolveModel(
        assignmentModelRef(enrichSlotAssignment(readTaskModelSlots()?.['review-judge'])) ??
          resolveDefaultNativeModelRef(),
      );
      const modelRef = { keyId: selected.keyId, modelId: selected.modelId };
      const validateSource = () => {
        if (sourceHash() !== basis) throw new Error('native-methodology-maintenance-source-stale');
      };
      const invocationKey = `methodology:${input.sessionId}:${randomUUID()}:${exam.fingerprint}:${basis}`;
      let operation: NativePipelineOperation | undefined,
        attempt = 0;
      const cancel = () => {
        void operation
          ?.cancel('methodology-maintenance-stopped')
          .catch((error) =>
            getLogger().warn(
              { err: error instanceof Error ? error.message : String(error) },
              'methodology maintenance cancellation failed',
            ),
          );
      };
      controller.signal.addEventListener('abort', cancel, { once: true });
      input.registerAbort(controller);
      return {
        modelRef,
        signal: controller.signal,
        validateSource,
        resolveExternalTurnMode: input.resolveExternalTurnMode,
        generate: async (messages, system, tools, signal) => {
          validateSource();
          signal?.throwIfAborted();
          const last = messages.at(-1);
          if (
            tools.length ||
            !last ||
            last.role !== 'user' ||
            messages.some((message) => !['user', 'assistant'].includes(message.role))
          ) {
            throw new Error('native-methodology-maintenance-request-unsupported');
          }
          operation ??= createNativePipelineOperation(
            {
              projectPath: input.projectPath,
              source: 'methodology-maintenance',
              invocationKey,
              allowCreate: true,
              sourceRevisions: { methodology_input: exam.fingerprint, methodology_source: basis },
              validateSource,
            },
            {
              reviewJudge: {
                slot: 'review-judge',
                permissionMode: 'readonly',
                maxRounds: 1,
                toolCandidates: [],
                apiDefaults: { maxOutputTokens: 4096 },
              },
            },
            4096,
          );
          const onAbort = () => {
            void operation!
              .cancel('methodology-maintenance-deadline-or-stop')
              .catch((error) =>
                getLogger().warn(
                  { err: error instanceof Error ? error.message : String(error) },
                  'methodology maintenance deadline cancellation failed',
                ),
              );
          };
          signal?.addEventListener('abort', onAbort, { once: true });
          try {
            const result = await operation.generateText({
              slot: 'reviewJudge',
              system,
              user: last.content,
              history: messages.slice(0, -1).map((message) => ({
                role: message.role as 'user' | 'assistant',
                content: message.content,
              })),
              requestKey: exam.fingerprint,
              attempt: ++attempt,
            });
            signal?.throwIfAborted();
            validateSource();
            return {
              content: result.text,
              finishReason: result.finishReason ?? 'stop',
              usage: result.usage,
              modelRef,
            };
          } finally {
            signal?.removeEventListener('abort', onAbort);
          }
        },
        finish: async () => {
          controller.signal.removeEventListener('abort', cancel);
          input.unregisterAbort(controller);
          if (operation) {
            try {
              await operation.cancel('methodology-maintenance-finished');
            } catch (error) {
              getLogger().warn(
                { err: error instanceof Error ? error.message : String(error) },
                'methodology maintenance cleanup failed',
              );
            }
          }
        },
      };
    },
  };
}
