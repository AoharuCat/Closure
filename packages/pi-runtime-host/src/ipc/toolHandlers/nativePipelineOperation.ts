import { createHash } from 'node:crypto';
import { ProtocolNotImplementedError } from '@closure/model-protocols';
import type {
  PiNativeOperationCapture,
  PiNativeOperationRef,
  PiNativeOperationRoleConfig,
  PiNativeHistoryMessage,
} from '@closure/shared-contracts';
import {
  cancelRoutedNativeOperation,
  captureRoutedNativeOperation,
  oneShotResultToTextResponse,
  readRoutedNativeOperation,
  runRoutedNativeOperationOneShot,
  runRoutedNativeOperationRoot,
} from '../../runtime/piDurable/nativeOneShotRouting';

export interface NativePipelineOperationOptions {
  projectPath: string;
  source:
    | 'decon'
    | 'craft-distill'
    | 'material-generate'
    | 'manual-compaction'
    | 'methodology-maintenance';
  /** A validated author-action locator. Native lookup proves whether it is an operation. */
  invocationKey: string;
  allowCreate: boolean;
  authorRetry?: import('@closure/shared-contracts').PiNativeModelRetryCapture;
  sourceRevisions?: Record<string, string>;
  validateSource?: () => void;
}

export interface NativePipelineCall {
  jsonCompletionAllowance?: import('@closure/shared-contracts').PiNativeJsonCompletionAllowance;
  markdownOutputAllocation?: import('@closure/shared-contracts').PiNativeMarkdownOutputAllocation;
  slot?: string;
  system?: string;
  user: string;
  history?: readonly PiNativeHistoryMessage[];
  maxTokens?: number;
  /** Explicit author control; unlike the pipeline's API tuning default, it applies to CLI too. */
  maxOutputTokens?: number;
  requestKey?: string;
  attempt?: number;
}

export interface NativePipelineOperation {
  generateText(input: NativePipelineCall): Promise<ReturnType<typeof oneShotResultToTextResponse>>;
  assertCurrent(): void;
  /** Positive native absence is the only no-effect cancellation outcome. */
  cancel(reason?: string): Promise<void>;
}

function unsupported(reason: string): never {
  throw new ProtocolNotImplementedError(`pi operation: ${reason}`);
}

/** Main-only adapter: its closures carry captured choices through existing domain queues. */
export function createNativePipelineOperation(
  options: NativePipelineOperationOptions,
  roles: Record<string, PiNativeOperationRoleConfig>,
  defaultMaxTokens: number,
): NativePipelineOperation {
  const controller = new AbortController();
  let capture: PiNativeOperationCapture | undefined;
  let captureError: unknown;
  if (options.allowCreate) {
    try {
      capture = captureRoutedNativeOperation({
        projectPath: options.projectPath,
        roles,
        authorIntake: true,
      });
    } catch (error) {
      // An existing exact operation can resume even after its current model settings change.
      captureError = error;
    }
  }
  const locator = {
    projectPath: options.projectPath,
    source: options.source,
    invocationKey: options.invocationKey,
    attempt: 1,
  };
  let operation: PiNativeOperationRef | undefined;
  let lookup: Promise<PiNativeOperationRef | undefined> | undefined;
  let rootAdmission: Promise<PiNativeOperationRef> | undefined;
  const read = (): Promise<PiNativeOperationRef | undefined> => {
    lookup ??= readRoutedNativeOperation(locator).then((found) => {
      operation = found;
      return found;
    });
    return lookup;
  };
  const validate = (): void => {
    if (controller.signal.aborted) unsupported('pipeline-cancelled');
    options.validateSource?.();
  };

  return {
    assertCurrent: validate,
    async generateText(input) {
      validate();
      const found = operation ?? (await read());
      validate();
      const role = input.slot ?? 'extraction';
      const requestKey =
        input.requestKey ??
        createHash('sha256')
          .update(
            JSON.stringify(
              input.history === undefined
                ? [input.system ?? '', input.user]
                : [input.system ?? '', input.history, input.user],
            ),
          )
          .digest('hex');
      const callKey = `${options.invocationKey}:${role}:${requestKey}`;
      const attempt = input.attempt ?? 1;
      const payload = {
        source: options.source,
        role,
        ...(input.jsonCompletionAllowance === undefined
          ? {}
          : { jsonCompletionAllowance: structuredClone(input.jsonCompletionAllowance) }),
        ...(input.markdownOutputAllocation === undefined
          ? {}
          : { markdownOutputAllocation: structuredClone(input.markdownOutputAllocation) }),
        systemPrompt: input.system,
        userContent: input.user,
        ...(input.history === undefined ? {} : { history: structuredClone(input.history) }),
        apiDefaultMaxOutputTokens: input.maxTokens ?? defaultMaxTokens,
        ...(input.maxOutputTokens === undefined ? {} : { maxOutputTokens: input.maxOutputTokens }),
        abort: controller.signal,
        ...(options.validateSource !== undefined ? { validateSource: options.validateSource } : {}),
      };
      if (found === undefined && rootAdmission === undefined) {
        if (!options.allowCreate) unsupported('original-operation-missing');
        if (captureError !== undefined) throw captureError;
        if (capture === undefined) unsupported('operation-capture-missing');
        const admitted = runRoutedNativeOperationRoot({
          ...locator,
          ...payload,
          capture,
          rootCallKey: `${callKey}#${attempt}`,
          ...(options.sourceRevisions !== undefined
            ? { sourceRevisions: options.sourceRevisions }
            : {}),
        });
        rootAdmission = admitted.then((result) => {
          operation = result.operation;
          return result.operation;
        });
        void rootAdmission.catch(() => undefined);
        return oneShotResultToTextResponse(await admitted);
      }
      const parent = found ?? (await rootAdmission);
      validate();
      if (parent === undefined) unsupported('original-operation-missing');
      return oneShotResultToTextResponse(
        await runRoutedNativeOperationOneShot({
          ...payload,
          operation: parent,
          ...(options.authorRetry === undefined ? {} : { modelRetryCapture: options.authorRetry }),
          invocationKey: callKey,
          attempt,
        }),
      );
    },
    async cancel(reason) {
      controller.abort();
      // A failed/aborted admission may already have committed holds; reread exact native facts.
      const found =
        operation ?? (await readRoutedNativeOperation({ ...locator, forCancellation: true }));
      if (found !== undefined) await cancelRoutedNativeOperation({ operation: found, reason });
    },
  };
}
