import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { isNeverAdmittedOperationMap } from '@closure/pi-runtime-host/runtime/piDurable/nativeEmptyOperationMap';
import { consumeNativeEnhancedAttempt } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedAttempts';
import { readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import {
  JSON_COMPLETION_ALLOWANCE_REVISION,
  qualifyNativeJsonCompletionAllowance,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeJsonCompletion';
import {
  MARKDOWN_OUTPUT_ALLOCATION_REVISION,
  qualifyNativeMarkdownOutputAllocation,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeMarkdownOutputAllocation';
import { readNativeModelRetryCapture } from '@closure/pi-runtime-host/runtime/piDurable/nativeModelRetry';
import { parseNativeConfiguredRole } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { parseNativeLiveToolOccurrence } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { WRITER_READONLY_FALLBACK_LOCATOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeWriterReadonlyFallback';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { readNativeSourceUpdateInTx } from '../../sourceUpdateActions';
import { TURN_CONTROLS_REVISION } from '../types/internalHostState';
import { sessionRefusal } from '../types/ownerGuards';
import type {
  PiNativeOneShotInput,
  PiNativeOperationOneShotInput,
  PiNativePreparationOneShotInput,
} from '@closure/shared-contracts';
import { createHash } from 'node:crypto';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';

export function createOperationOneShotPorts(
  deps: DomainPortsDeps,
): Pick<
  DialogueHostAllPorts,
  'runNativeOperationOneShot' | 'runNativePreparationOneShot' | 'runNativeVisionOneShot'
> {
  const {
    actor,
    assertProject,
    ensureHost,
    exactOperationBindingInTx,
    late,
    log,
    operationCalls,
    projectPath,
    sourceUpdateClaimInTx,
    sourceUpdateExecutions,
  } = deps.kernel;
  const {
    configuredRoleCap,
    modelRetryCalls,
    readReadonlyFallbackInTx,
    resolveExplicitModelRetryInTx,
    retiredModelRetryCaptures,
    selectedRoleCall,
  } = deps.enhanced;
  const { sourceUpdateValidate } = deps.workflow;
  return {
    async runNativeOperationOneShot(input: PiNativeOperationOneShotInput) {
      assertProject(input.operation.projectPath);
      input = {
        ...input,
        jsonCompletionAllowance:
          input.jsonCompletionAllowance === undefined
            ? undefined
            : structuredClone(input.jsonCompletionAllowance),
        markdownOutputAllocation:
          input.markdownOutputAllocation === undefined
            ? undefined
            : structuredClone(input.markdownOutputAllocation),
        operation: Object.freeze({ ...input.operation }),
        userContent: structuredClone(input.userContent),
        history: input.history === undefined ? undefined : structuredClone(input.history),
      };
      const host = await ensureHost();
      if (input.abort?.aborted) throw new DOMException('native model retry aborted', 'AbortError');
      const fallbackLocator = input.sourceRevisions?.[WRITER_READONLY_FALLBACK_LOCATOR];
      if (fallbackLocator !== undefined) {
        let locator: unknown;
        try {
          locator = JSON.parse(fallbackLocator);
        } catch {
          return sessionRefusal('native-writer-readonly-fallback-locator-corrupt');
        }
        if (
          !isPlainObject(locator) ||
          Object.keys(locator).length !== 3 ||
          locator.version !== 1 ||
          locator.sessionId !== input.operation.sessionId ||
          locator.originalRequestId !== input.operation.originalRequestId ||
          input.source !== 'chapter-chain' ||
          input.role !== 'writer-draft' ||
          input.attempt !== 1 ||
          input.modelRetryCapture !== undefined ||
          input.toolOccurrence !== undefined
        )
          return sessionRefusal('native-writer-readonly-fallback-caller-unqualified');
        const target = {
          projectPath,
          sessionId: `oneshot:${input.source}:${input.invocationKey}`,
          originalRequestId: `oneshot:${input.source}:${input.invocationKey}#1`,
        };
        const proof = await host.runtime.adapter.transactionSyncQueued((tx) =>
          readReadonlyFallbackInTx(host, tx, input.operation, target),
        );
        await input.validateSource?.();
        const { parent, ...readonlyFallback } = proof;
        return selectedRoleCall(host, input, {
          kind: 'operation',
          operation: parent.operation,
          role: 'writer-draft',
          toolOccurrence: parent.toolOccurrence,
          readonlyFallback,
        });
      }
      const sourceOriginal = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const root = exactOperationBindingInTx(
          host,
          tx,
          input.operation,
          false,
          input.toolOccurrence,
        );
        return root.snapshot.rootKind === 'source-update'
          ? sourceUpdateClaimInTx(
              tx,
              input.operation,
              readNativeSourceUpdateInTx(tx, { operation: input.operation, actor }).packetHash,
              true,
            ).original
          : undefined;
      });
      if (sourceOriginal && input.enhancedAttempt) {
        const attempt = consumeNativeEnhancedAttempt(
          input.enhancedAttempt,
          input.operation,
          input.role,
        );
        const goal = await host.runtime.adapter.transactionSyncQueued(
          (tx) => readNativeEnhancedGoalState(tx, attempt.ref)?.state,
        );
        if (
          !goal ||
          goal.family !== 'world-extraction' ||
          goal.completed ||
          goal.stage === 'cancelled' ||
          !sourceOriginal.artifact.packet.selections.some(
            (item) => attempt.ref.goalKey === `world:${item.chapterId}`,
          )
        )
          return sessionRefusal('native-source-update-enhanced-role-unqualified');
      } else if (sourceOriginal) {
        const step = sourceOriginal.artifact.packet.steps.find(
          (item) => item.invocationKey === input.invocationKey,
        );
        if (
          !step ||
          input.source !== 'source-update' ||
          input.role !== step.role ||
          input.attempt !== 1 ||
          input.toolOccurrence !== undefined ||
          input.history !== undefined ||
          (input.modelRetryCapture !== undefined &&
            input.modelRetryCapture !==
              sourceUpdateExecutions.get(nativeSourceHash(input.operation))?.retryCapture) ||
          input.jsonCompletionAllowance !== undefined ||
          input.markdownOutputAllocation !== undefined ||
          typeof input.userContent !== 'string' ||
          createHash('sha256').update(input.userContent).digest('hex') !== step.inputSha256 ||
          typeof input.systemPrompt !== 'string' ||
          createHash('sha256').update(input.systemPrompt).digest('hex') !== step.systemSha256
        )
          return sessionRefusal('native-source-update-step-payload-mismatch');
        const frozen = (sourceOriginal.binding.authority as { revisions: Record<string, string> })
          .revisions;
        input = {
          ...input,
          validateSource: sourceUpdateValidate(sourceOriginal.artifact, input.operation),
          sourceRevisions: {
            native_chapter_source_basis: frozen.native_chapter_source_basis,
            native_chapter_source_basis_sha256: frozen.native_chapter_source_basis_sha256,
          },
        };
      }
      await input.validateSource?.();
      const { root, retry } = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const root = exactOperationBindingInTx(
          host,
          tx,
          input.operation,
          false,
          input.toolOccurrence,
        );
        return { root, retry: resolveExplicitModelRetryInTx(tx, root, input) };
      });
      const logicalInvocationKey = input.invocationKey;
      const retryToken = input.modelRetryCapture;
      const qualifiedRetry =
        retryToken !== undefined &&
        readNativeModelRetryCapture(retryToken, {
          projectPath,
          source: input.source,
          rootInvocationKey: root.snapshot.rootInvocationKey,
          role: input.role,
          callKey: logicalInvocationKey,
        }) !== undefined;
      input = {
        ...input,
        attempt: retry.attempt,
        ...(retry.revision === undefined
          ? {}
          : { invocationKey: `${logicalInvocationKey}:author-attempt:${retry.attempt}` }),
      };
      if (retry.revision !== undefined)
        modelRetryCalls.set(input, { revision: retry.revision, logicalInvocationKey });
      if (
        root.snapshot.rootKind !== 'session' &&
        root.snapshot.rootKind !== 'manual-chapter' &&
        `${input.invocationKey}#${input.attempt}` === root.snapshot.rootCallKey
      ) {
        if (input.role !== root.snapshot.rootRole)
          throw new Error('native-operation-root-assignment-conflict');
        const selection = parseNativeConfiguredRole(root.snapshot.roles[input.role]);
        const jsonCompletionAllowance = qualifyNativeJsonCompletionAllowance(
          input.jsonCompletionAllowance,
          {
            source: input.source,
            role: input.role,
            callKey: `${input.invocationKey}#${input.attempt}`,
          },
        );
        const markdownOutputAllocation = qualifyNativeMarkdownOutputAllocation(
          input.markdownOutputAllocation,
          {
            source: input.source,
            role: input.role,
            callKey: `${input.invocationKey}#${input.attempt}`,
            systemPrompt: input.systemPrompt,
            userContent: input.userContent,
            generation: selection.generation,
            jsonCompletionAllowance: input.jsonCompletionAllowance,
          },
        );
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
          input.apiDefaultMaxOutputTokens,
        );
        const shot: PiNativeOneShotInput = {
          ...input,
          projectPath,
          source: root.snapshot.rootSource,
          invocationKey: root.snapshot.rootInvocationKey,
          attempt: root.snapshot.rootAttempt,
          modelRef: selection.modelRef,
          fallbacks: selection.fallbacks,
          thinkingLevel: selection.thinkingLevel,
          generation: selection.generation,
          ...(cap === undefined ? {} : { maxOutputTokens: cap }),
        };
        // Reuse the first real native request, including its full immutable payload conflict check.
        const revisions = { ...root.revisions };
        delete revisions['closure.assignment'];
        delete revisions[TURN_CONTROLS_REVISION];
        const apiOnlyOutputCap =
          cap !== undefined &&
          input.maxOutputTokens === undefined &&
          selection.maxOutputTokens === undefined
            ? true
            : undefined;
        delete revisions[JSON_COMPLETION_ALLOWANCE_REVISION];
        if (jsonCompletionAllowance !== undefined)
          revisions[JSON_COMPLETION_ALLOWANCE_REVISION] = JSON.stringify(jsonCompletionAllowance);
        delete revisions[MARKDOWN_OUTPUT_ALLOCATION_REVISION];
        if (markdownOutputAllocation !== undefined)
          revisions[MARKDOWN_OUTPUT_ALLOCATION_REVISION] = JSON.stringify(markdownOutputAllocation);
        delete revisions['closure.api-only-output-cap'];
        delete revisions['closure.api-only-generation-keys'];
        if (apiOnlyOutputCap) revisions['closure.api-only-output-cap'] = String(cap);
        if (selection.apiOnlyGenerationKeys?.length)
          revisions['closure.api-only-generation-keys'] = JSON.stringify(
            selection.apiOnlyGenerationKeys,
          );
        operationCalls.set(shot, {
          ...(jsonCompletionAllowance === undefined ? {} : { jsonCompletionAllowance }),
          ...(markdownOutputAllocation === undefined ? {} : { markdownOutputAllocation }),
          snapshot: root.snapshot,
          block: root.rawBlock,
          role: input.role,
          sourceRevisions: revisions,
          ...(apiOnlyOutputCap ? { apiOnlyOutputCap } : {}),
          ...(selection.apiOnlyGenerationKeys?.length
            ? { apiOnlyGenerationKeys: selection.apiOnlyGenerationKeys }
            : {}),
          ...(selection.maxRounds === undefined
            ? {}
            : { cliVisibleRoundsCap: selection.maxRounds }),
          validateSource: input.validateSource,
          onOperationBound: input.onOperationBound,
        });
        return late.ports.runNativeOneShot(shot);
      }
      try {
        return await selectedRoleCall(host, input, {
          kind: 'operation',
          operation: input.operation,
          role: input.role,
          ...(input.enhancedAttempt === undefined
            ? {}
            : {
                enhanced: consumeNativeEnhancedAttempt(
                  input.enhancedAttempt,
                  input.operation,
                  input.role,
                ),
              }),
          ...(input.toolOccurrence === undefined
            ? {}
            : { toolOccurrence: parseNativeLiveToolOccurrence(input.toolOccurrence) }),
        });
      } catch (error) {
        if (qualifiedRetry && retryToken !== undefined) {
          try {
            const pristine = await host.runtime.adapter.transactionSyncQueued((tx) => {
              const maps = tx.allSync<{ conversation_id: string }>(
                "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND map_kind='oneshot' AND business_id=? LIMIT 2",
                projectPath,
                `oneshot:${input.source}:${input.invocationKey}`,
              );
              return (
                maps.length === 1 &&
                isNeverAdmittedOperationMap(tx, {
                  projectPath,
                  actor,
                  conversationId: maps[0].conversation_id,
                })
              );
            });
            if (pristine) retiredModelRetryCaptures.add(retryToken);
          } catch {
            log('pi dialogue host: failed retry intent retirement could not be proved');
          }
        }
        throw error;
      }
    },
    async runNativePreparationOneShot(input: PiNativePreparationOneShotInput) {
      assertProject(input.projectPath);
      input = {
        ...input,
        witness: Object.freeze({ ...input.witness }),
        userContent: structuredClone(input.userContent),
      };
      const host = await ensureHost();
      return selectedRoleCall(host, input, {
        kind: 'preparation',
        witness: input.witness,
        role: 'vision',
      });
    },
    async runNativeVisionOneShot(input: PiNativeOneShotInput) {
      assertProject(input.projectPath);
      if (!input.origin?.sessionId || !input.origin.originalRequestId)
        throw new Error('native-vision-original-reference-required');
      if (
        input.origin.toolOccurrence !== undefined &&
        input.origin.toolOccurrence.toolName !== 'analyze_image'
      )
        throw new Error('native-vision-tool-unsupported');
      input = {
        ...input,
        origin: {
          ...input.origin,
          ...(input.origin.toolOccurrence === undefined
            ? {}
            : { toolOccurrence: parseNativeLiveToolOccurrence(input.origin.toolOccurrence) }),
        },
        userContent: structuredClone(input.userContent),
      };
      const host = await ensureHost();
      return selectedRoleCall(host, input, {
        kind: 'vision',
        sessionId: input.origin!.sessionId!,
        originalRequestId: input.origin!.originalRequestId!,
        ...(input.origin!.toolOccurrence === undefined
          ? {}
          : { toolOccurrence: input.origin!.toolOccurrence }),
        role: 'vision',
      });
    },
  };
}
