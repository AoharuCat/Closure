import {
  JSON_COMPLETION_ALLOWANCE_REVISION,
  qualifyNativeJsonCompletionAllowance,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeJsonCompletion';
import {
  MARKDOWN_OUTPUT_ALLOCATION_REVISION,
  qualifyNativeMarkdownOutputAllocation,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeMarkdownOutputAllocation';
import { MODEL_RETRY_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeModelRetry';
import {
  type NativeOperationSnapshot,
  OPERATION_CALL_KEY_REVISION,
  OPERATION_LINEAGE_REVISION,
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
  VISION_ROLE_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { WRITER_READONLY_FALLBACK_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeWriterReadonlyFallback';
import type { ProjectHostState } from '../types/internalHostState';
import { type ConfiguredOrigin, sessionRefusal } from '../types/ownerGuards';
import type {
  PiNativeOneShotInput,
  PiNativeOperationOneShotInput,
  PiNativePreparationOneShotInput,
} from '@closure/shared-contracts';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { SupportState } from './supportState';
import type { createChapterWitnessAndCapture } from './chapterWitnessAndCapture';
import type { createConfiguredOriginReader } from './configuredOriginReader';
import type { createConfiguredRoleAndRetry } from './configuredRoleAndRetry';

export function createSelectedRoleCall(
  kernel: HostKernel,
  state: SupportState,
  deps: {
    captureChapterExecution: ReturnType<
      typeof createChapterWitnessAndCapture
    >['captureChapterExecution'];
    readConfiguredOriginInTx: ReturnType<
      typeof createConfiguredOriginReader
    >['readConfiguredOriginInTx'];
    configuredRoleCap: ReturnType<typeof createConfiguredRoleAndRetry>['configuredRoleCap'];
  },
) {
  const { actor, late, operationCalls, projectPath, sourceValidators } = kernel;
  const { chapterExecutionRevision, modelRetryCalls } = state;
  const { captureChapterExecution, readConfiguredOriginInTx, configuredRoleCap } = deps;
  const selectedRoleCall = async (
    host: ProjectHostState,
    input: PiNativeOperationOneShotInput | PiNativePreparationOneShotInput | PiNativeOneShotInput,
    origin: ConfiguredOrigin,
  ) => {
    const original = await host.runtime.adapter.transactionSyncQueued((tx) =>
      readConfiguredOriginInTx(host, tx, origin),
    );
    const selection = original.selection;
    const jsonCompletionAllowance = qualifyNativeJsonCompletionAllowance(
      input.jsonCompletionAllowance,
      {
        source: input.source,
        role: origin.role,
        callKey: `${modelRetryCalls.get(input)?.logicalInvocationKey ?? input.invocationKey}#${input.attempt}`,
      },
    );
    const markdownOutputAllocation = qualifyNativeMarkdownOutputAllocation(
      input.markdownOutputAllocation,
      {
        source: input.source,
        role: origin.role,
        callKey: `${modelRetryCalls.get(input)?.logicalInvocationKey ?? input.invocationKey}#${input.attempt}`,
        systemPrompt: input.systemPrompt,
        userContent: input.userContent,
        generation: selection.generation,
        jsonCompletionAllowance: input.jsonCompletionAllowance,
      },
    );
    if (
      jsonCompletionAllowance !== undefined &&
      (origin.kind !== 'operation' ||
        parseNativeOperationSnapshot(original.revisions[OPERATION_REVISION]).rootSource !==
          input.source)
    )
      return sessionRefusal('native-json-completion-operation-unqualified');
    if (
      markdownOutputAllocation !== undefined &&
      (origin.kind !== 'operation' ||
        parseNativeOperationSnapshot(original.revisions[OPERATION_REVISION]).rootSource !==
          input.source)
    )
      return sessionRefusal('native-markdown-output-allocation-operation-unqualified');
    const planPreparation = host.gateway.prepareChatgptPlan?.(
      selection.modelRef,
      input.abort ?? new AbortController().signal,
    );
    if (planPreparation) {
      try {
        await planPreparation;
      } catch (error) {
        if (input.abort?.aborted) throw new Error('pi one-shot: aborted', { cause: error });
        throw error;
      }
      if (input.abort?.aborted) throw new Error('pi one-shot: aborted');
    }
    const cap = configuredRoleCap(
      host,
      selection,
      input.maxOutputTokens,
      'apiDefaultMaxOutputTokens' in input ? input.apiDefaultMaxOutputTokens : undefined,
    );
    if (
      cap !== undefined &&
      (!Number.isSafeInteger(cap) ||
        cap < 1 ||
        (selection.maxOutputTokens !== undefined && cap > selection.maxOutputTokens))
    )
      return sessionRefusal('native-operation-output-cap-exceeded');
    const shot: PiNativeOneShotInput = {
      projectPath,
      source: input.source,
      invocationKey: input.invocationKey,
      attempt: input.attempt,
      systemPrompt: input.systemPrompt,
      userContent: structuredClone(input.userContent),
      ...(jsonCompletionAllowance === undefined ? {} : { jsonCompletionAllowance }),
      ...(markdownOutputAllocation === undefined ? {} : { markdownOutputAllocation }),
      ...('history' in input && input.history !== undefined
        ? { history: structuredClone(input.history) }
        : {}),
      modelRef: selection.modelRef,
      fallbacks: selection.fallbacks,
      thinkingLevel: selection.thinkingLevel,
      generation: selection.generation,
      ...(cap === undefined ? {} : { maxOutputTokens: cap }),
      abort: input.abort,
      onDelta: input.onDelta,
      onGenerationDelta: input.onGenerationDelta,
      onFallback: input.onFallback,
      onModelSelected: input.onModelSelected,
    };
    const apiOnlyOutputCap =
      cap !== undefined &&
      input.maxOutputTokens === undefined &&
      selection.maxOutputTokens === undefined
        ? true
        : undefined;
    const sourceRevisions = 'sourceRevisions' in input ? input.sourceRevisions : undefined;
    if (
      sourceRevisions !== undefined &&
      Object.entries(sourceRevisions).some(
        ([key, value]) =>
          key.startsWith('closure.') || key.startsWith('origin-') || typeof value !== 'string',
      )
    )
      return sessionRefusal('native-operation-source-revisions-invalid');
    const refs: Record<string, string> = {
      ...sourceRevisions,
      [OPERATION_ORIGIN_REVISION]: JSON.stringify(origin),
      'origin-parent-conversation': original.conversationId,
      [OPERATION_CALL_KEY_REVISION]: input.invocationKey,
      ...(('validateSource' in input && input.validateSource !== undefined) ||
      sourceRevisions?.native_chapter_source_basis !== undefined ||
      original.revisions['closure.operation-source-validation'] === 'required'
        ? { 'closure.operation-source-validation': 'required' }
        : {}),
      ...(original.lineage === undefined
        ? {}
        : { [OPERATION_LINEAGE_REVISION]: JSON.stringify(original.lineage) }),
      ...(origin.kind === 'operation' ? { 'origin-session': origin.operation.sessionId } : {}),
      ...(origin.kind === 'operation'
        ? parseNativeOperationSnapshot(original.revisions[OPERATION_REVISION]).roles.vision ===
          undefined
          ? {}
          : {
              [VISION_ROLE_REVISION]: JSON.stringify(
                parseNativeOperationSnapshot(original.revisions[OPERATION_REVISION]).roles.vision,
              ),
            }
        : { [VISION_ROLE_REVISION]: JSON.stringify(selection) }),
    };
    // The complete business goal was frozen at the original native intake.
    // A chapter's first reviewer/writer call is a member generation, not a new
    // goal. Keep its own physical prompt while retaining the original privately.
    if (
      origin.kind === 'operation' &&
      original.revisions['closure.enhanced-original-input'] !== undefined
    )
      refs['closure.enhanced-original-input'] =
        original.revisions['closure.enhanced-original-input'];
    let local: NativeOperationSnapshot | undefined;
    if (origin.kind === 'operation') {
      const root = parseNativeOperationSnapshot(original.revisions[OPERATION_REVISION]);
      const sessionId = `oneshot:${input.source}:${input.invocationKey}`;
      local = {
        version: 1,
        projectPath,
        planId: root.planId,
        ceilingTokens: root.ceilingTokens,
        roles: { ...root.roles, [origin.role]: selection },
        authorPermissionMode: root.authorPermissionMode,
        ...(root.modelBilling === undefined ? {} : { modelBilling: root.modelBilling }),
        ...(root.multiUnitLimits === undefined ? {} : { multiUnitLimits: root.multiUnitLimits }),
        ...(root.enhancedGeneration === undefined
          ? {}
          : { enhancedGeneration: root.enhancedGeneration }),
        ...(root.projectFiles === undefined ? {} : { projectFiles: root.projectFiles }),
        sessionId,
        originalRequestId: `${sessionId}#${input.attempt}`,
        rootRole: origin.role,
        rootCallKey: `${input.invocationKey}#${input.attempt}`,
        rootSource: input.source,
        rootInvocationKey: input.invocationKey,
        rootAttempt: input.attempt,
        parentOperation: {
          operation: origin.operation,
          role: origin.role,
          ...(origin.toolOccurrence === undefined ? {} : { toolOccurrence: origin.toolOccurrence }),
        },
        parentLineage: original.lineage,
      };
      refs[OPERATION_REVISION] = JSON.stringify(local);
    }
    delete refs[MODEL_RETRY_REVISION];
    const retryRevision = modelRetryCalls.get(input);
    if (retryRevision !== undefined) refs[MODEL_RETRY_REVISION] = retryRevision.revision;
    delete refs[JSON_COMPLETION_ALLOWANCE_REVISION];
    if (jsonCompletionAllowance !== undefined)
      refs[JSON_COMPLETION_ALLOWANCE_REVISION] = JSON.stringify(jsonCompletionAllowance);
    delete refs[MARKDOWN_OUTPUT_ALLOCATION_REVISION];
    if (markdownOutputAllocation !== undefined)
      refs[MARKDOWN_OUTPUT_ALLOCATION_REVISION] = JSON.stringify(markdownOutputAllocation);
    if (
      origin.kind === 'operation' &&
      local &&
      input.source === 'chapter-chain' &&
      origin.toolOccurrence !== undefined &&
      (origin.readonlyFallback !== undefined ||
        (sourceRevisions?.native_chapter_source_basis !== undefined &&
          'onOperationBound' in input &&
          input.onOperationBound !== undefined))
    ) {
      if (origin.readonlyFallback)
        refs[WRITER_READONLY_FALLBACK_REVISION] = JSON.stringify(origin.readonlyFallback);
      refs[chapterExecutionRevision] = await host.runtime.adapter.transactionSyncQueued((tx) =>
        captureChapterExecution(
          tx,
          origin.operation,
          origin.toolOccurrence!,
          original.conversationId,
          {
            sessionId: local!.sessionId,
            requestId: local!.originalRequestId,
            invocationKey: local!.rootInvocationKey,
            role: origin.role,
            attempt: local!.rootAttempt,
          },
          origin.readonlyFallback ? 'readonly-fallback' : 'initial',
        ),
      );
    }
    if (apiOnlyOutputCap) refs['closure.api-only-output-cap'] = String(cap);
    if (selection.apiOnlyGenerationKeys?.length)
      refs['closure.api-only-generation-keys'] = JSON.stringify(selection.apiOnlyGenerationKeys);
    operationCalls.set(shot, {
      ...(jsonCompletionAllowance === undefined ? {} : { jsonCompletionAllowance }),
      ...(markdownOutputAllocation === undefined ? {} : { markdownOutputAllocation }),
      ...(local === undefined ? {} : { snapshot: local }),
      origin,
      block: original.block,
      role: origin.role,
      sourceRevisions: refs,
      ...(apiOnlyOutputCap ? { apiOnlyOutputCap } : {}),
      ...(selection.apiOnlyGenerationKeys?.length
        ? { apiOnlyGenerationKeys: selection.apiOnlyGenerationKeys }
        : {}),
      ...(selection.maxRounds === undefined ? {} : { cliVisibleRoundsCap: selection.maxRounds }),
      parentConversationId: original.conversationId,
      ...('onOperationBound' in input && input.onOperationBound !== undefined
        ? { onOperationBound: input.onOperationBound }
        : {}),
      validateSource:
        'validateSource' in input && input.validateSource !== undefined
          ? input.validateSource
          : sourceValidators.get(original.conversationId),
    });
    const result = await late.ports.runNativeOneShot(shot);
    return local === undefined
      ? result
      : {
          ...result,
          operation: {
            projectPath,
            sessionId: local.sessionId,
            originalRequestId: local.originalRequestId,
          },
        };
  };
  return selectedRoleCall;
}
