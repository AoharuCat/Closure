import { PiAdmissionAuthorityError } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { bindNativeEnhancedBudget } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedBudget';
import {
  JSON_COMPLETION_ALLOWANCE_REVISION,
  qualifyNativeJsonCompletionAllowance,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeJsonCompletion';
import {
  MARKDOWN_OUTPUT_ALLOCATION_REVISION,
  qualifyNativeMarkdownOutputAllocation,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeMarkdownOutputAllocation';
import {
  type NativeOperationSnapshot,
  OPERATION_CALL_KEY_REVISION,
  OPERATION_REVISION,
  parseNativeConfiguredRole,
  parseNativeOperationSnapshot,
  readNativeOperationCapture,
  serializeNativeOperationSnapshotWithBlobs,
  VISION_ROLE_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { stagePendingPiBlobs } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import { TURN_CONTROLS_REVISION } from '../types/internalHostState';
import { sessionRefusal } from '../types/ownerGuards';
import type {
  PiNativeOneShotInput,
  PiNativeOperationRef,
  PiNativeOperationRootInput,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';

export function createOperationRootPorts(
  deps: DomainPortsDeps,
): Pick<
  DialogueHostAllPorts,
  | 'readNativeOperationUsage'
  | 'readNativeOperationFamilyUsage'
  | 'runNativeOperationRoot'
  | 'readNativeOperation'
> {
  const {
    assertProject,
    ensureHost,
    exactOperationBindingInTx,
    late,
    operationCalls,
    projectOperationUsageInTx,
    projectPath,
    resolveConversation,
  } = deps.kernel;
  const { configuredRoleCap, discoverOperationFamilyInTx } = deps.enhanced;
  return {
    async readNativeOperationUsage(input) {
      assertProject(input.operation.projectPath);
      const operation = Object.freeze({ ...input.operation });
      const host = await ensureHost();
      try {
        return await host.runtime.adapter.transactionSyncQueued((tx) =>
          projectOperationUsageInTx(host, tx, [operation]),
        );
      } catch (error) {
        if (
          error instanceof PiAdmissionAuthorityError ||
          (error instanceof Error && error.message.startsWith('native-operation-'))
        )
          throw error;
        throw new Error('native-operation-usage-records-unsupported', { cause: error });
      }
    },
    async readNativeOperationFamilyUsage(input) {
      assertProject(input.projectPath);
      input = { ...input };
      const host = await ensureHost();
      try {
        return await host.runtime.adapter.transactionSyncQueued((tx) => {
          const operations = discoverOperationFamilyInTx(
            host,
            tx,
            input.source,
            input.invocationKeyPrefix,
          );
          return projectOperationUsageInTx(host, tx, operations, input.invocationKeyPrefix);
        });
      } catch (error) {
        if (
          error instanceof PiAdmissionAuthorityError ||
          (error instanceof Error && error.message.startsWith('native-operation-'))
        )
          throw error;
        throw new Error('native-operation-family-records-unsupported', { cause: error });
      }
    },
    async runNativeOperationRoot(input: PiNativeOperationRootInput) {
      assertProject(input.projectPath);
      const capture = readNativeOperationCapture(input.capture, projectPath);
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
        userContent: structuredClone(input.userContent),
        history: input.history === undefined ? undefined : structuredClone(input.history),
        sourceRevisions:
          input.sourceRevisions === undefined ? undefined : { ...input.sourceRevisions },
      };
      if (
        input.sourceRevisions?.native_chapter_source_basis !== undefined &&
        input.validateSource === undefined
      )
        return sessionRefusal('native-operation-source-validator-unavailable');
      if (!input.rootCallKey || !Number.isSafeInteger(input.attempt) || input.attempt < 1)
        throw new Error('native-operation-root-reference-invalid');
      const host = await ensureHost();
      const sessionId = `oneshot:${input.source}:${input.invocationKey}`;
      const requestId = `${sessionId}#${input.attempt}`;
      const conversation = await resolveConversation(host, 'oneshot', sessionId);
      const prior = await host.runtime.adapter.get<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
        String(conversation.id),
        requestId,
      );
      let snapshot: NativeOperationSnapshot;
      let block: PiRunBudgetBindingBlock;
      let revisions: Record<string, string>;
      if (prior !== undefined) {
        const original = await host.runtime.adapter.transactionSyncQueued((tx) =>
          exactOperationBindingInTx(
            host,
            tx,
            { projectPath, sessionId, originalRequestId: requestId },
            true,
          ),
        );
        snapshot = original.snapshot;
        block = original.rawBlock;
        revisions = { ...original.revisions };
        delete revisions['closure.assignment'];
        delete revisions[TURN_CONTROLS_REVISION];
        if (snapshot.rootRole !== input.role || snapshot.rootCallKey !== input.rootCallKey)
          throw new Error('native-operation-root-assignment-conflict');
      } else {
        const earlier = await host.runtime.adapter.get(
          'SELECT 1 FROM closure_pi_bindings WHERE conversation_id = ? LIMIT 1',
          String(conversation.id),
        );
        if (earlier !== undefined) throw new Error('native-operation-root-request-conflict');
        const nativeFacts = await host.runtime.adapter.transactionSyncQueued(
          (tx) =>
            tx.getSync(
              'SELECT 1 FROM submissions WHERE conversation_id = ? LIMIT 1',
              Number(conversation.id),
            ) ??
            tx.getSync(
              'SELECT 1 FROM closure_pi_attempts WHERE conversation_id = ? LIMIT 1',
              String(conversation.id),
            ),
        );
        if (nativeFacts !== undefined)
          throw new Error('native-operation-original-binding-unavailable');
        snapshot = {
          version: 1,
          ...capture,
          sessionId,
          originalRequestId: requestId,
          rootRole: input.role,
          rootCallKey: input.rootCallKey,
          rootSource: input.source,
          rootInvocationKey: input.invocationKey,
          rootAttempt: input.attempt,
        };
        block = {
          version: 1,
          unit: 'total-tokens',
          budgetRef: `run-budget:${String(conversation.id)}:${requestId}`,
          ceilingTokens: capture.ceilingTokens,
          source: 'ordinary-run-plan',
          sourceRef: capture.planId,
          boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
        };
        const multiUnit = await host.runtime.adapter.transactionSyncQueued((tx) => {
          const authority = tx.getSync<{ cancel_generation: number; cancelled: number }>(
            "SELECT cancel_generation,cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
            String(conversation.id),
          );
          if (authority?.cancelled) throw new Error('native-budget-original-cancelled');
          return bindNativeEnhancedBudget(capture.multiUnitLimits, {
            rootOperationId: block.budgetRef,
            operationId: block.budgetRef,
            cancelGeneration: authority?.cancel_generation ?? 0,
          });
        });
        if (multiUnit) block = { ...block, multiUnit };
        const serializedSnapshot = serializeNativeOperationSnapshotWithBlobs(snapshot);
        if (serializedSnapshot.blobs.length > 0)
          stagePendingPiBlobs(host.runtime.adapter, serializedSnapshot.blobs);
        revisions = {
          ...input.sourceRevisions,
          [OPERATION_REVISION]: serializedSnapshot.json,
          [OPERATION_CALL_KEY_REVISION]: input.rootCallKey.replace(/#[1-9][0-9]*$/, ''),
          ...(snapshot.enhancedGeneration
            ? {
                'closure.enhanced-original-input': JSON.stringify({
                  systemPrompt: input.systemPrompt ?? '',
                  content: input.userContent,
                  history: input.history ?? [],
                }),
              }
            : {}),
          ...(input.validateSource === undefined &&
          input.sourceRevisions?.native_chapter_source_basis === undefined
            ? {}
            : { 'closure.operation-source-validation': 'required' }),
          ...(snapshot.roles.vision === undefined
            ? {}
            : { [VISION_ROLE_REVISION]: JSON.stringify(snapshot.roles.vision) }),
        };
      }
      const selection = parseNativeConfiguredRole(snapshot.roles[input.role]);
      const jsonCompletionAllowance = qualifyNativeJsonCompletionAllowance(
        input.jsonCompletionAllowance,
        { source: input.source, role: input.role, callKey: input.rootCallKey },
      );
      const markdownOutputAllocation = qualifyNativeMarkdownOutputAllocation(
        input.markdownOutputAllocation,
        {
          source: input.source,
          role: input.role,
          callKey: input.rootCallKey,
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
      if (
        cap !== undefined &&
        (!Number.isSafeInteger(cap) ||
          cap < 1 ||
          (selection.maxOutputTokens !== undefined && cap > selection.maxOutputTokens))
      )
        throw new Error('native-operation-output-cap-exceeded');
      const shot: PiNativeOneShotInput = {
        ...input,
        modelRef: selection.modelRef,
        fallbacks: selection.fallbacks,
        thinkingLevel: selection.thinkingLevel,
        generation: selection.generation,
        ...(cap === undefined ? {} : { maxOutputTokens: cap }),
      };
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
      if (apiOnlyOutputCap) revisions['closure.api-only-output-cap'] = String(cap);
      if (selection.apiOnlyGenerationKeys?.length)
        revisions['closure.api-only-generation-keys'] = JSON.stringify(
          selection.apiOnlyGenerationKeys,
        );
      operationCalls.set(shot, {
        ...(jsonCompletionAllowance === undefined ? {} : { jsonCompletionAllowance }),
        ...(markdownOutputAllocation === undefined ? {} : { markdownOutputAllocation }),
        snapshot,
        block,
        role: input.role,
        sourceRevisions: revisions,
        ...(apiOnlyOutputCap ? { apiOnlyOutputCap } : {}),
        ...(selection.apiOnlyGenerationKeys?.length
          ? { apiOnlyGenerationKeys: selection.apiOnlyGenerationKeys }
          : {}),
        ...(selection.maxRounds === undefined ? {} : { cliVisibleRoundsCap: selection.maxRounds }),
        validateSource: input.validateSource,
        onOperationBound: input.onOperationBound,
      });
      const result = await late.ports.runNativeOneShot(shot);
      return { ...result, operation: { projectPath, sessionId, originalRequestId: requestId } };
    },
    async readNativeOperation(input) {
      assertProject(input.projectPath);
      const host = await ensureHost();
      if (
        !Number.isSafeInteger(input.attempt) ||
        input.attempt < 1 ||
        !input.source ||
        !input.invocationKey
      )
        throw new Error('native-operation-reference-invalid');
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        const matches: PiNativeOperationRef[] = [];
        let cursor = Number.MAX_SAFE_INTEGER;
        let complete = false;
        for (let page = 0; page < 64; page++) {
          const rows = tx.allSync<{
            rowid: number;
            conversation_id: string;
            request_id: string;
            binding_json: string;
          }>(
            'SELECT rowid,conversation_id,request_id,binding_json FROM closure_pi_bindings WHERE rowid<? ORDER BY rowid DESC LIMIT 512',
            cursor,
          );
          for (const row of rows) {
            const binding = JSON.parse(row.binding_json) as {
              authority?: { revisions?: Record<string, string> };
            };
            const text = binding.authority?.revisions?.[OPERATION_REVISION];
            if (text === undefined) continue;
            const snapshot = parseNativeOperationSnapshot(text);
            if (
              snapshot.rootSource !== input.source ||
              snapshot.rootInvocationKey !== input.invocationKey ||
              snapshot.rootAttempt !== input.attempt
            )
              continue;
            const operation = {
              projectPath,
              sessionId: snapshot.sessionId,
              originalRequestId: snapshot.originalRequestId,
            };
            const original = exactOperationBindingInTx(
              host,
              tx,
              operation,
              input.forCancellation === true,
            );
            if (
              original.conversationId !== row.conversation_id ||
              operation.originalRequestId !== row.request_id
            )
              return sessionRefusal('native-operation-locator-root-identity-mismatch');
            matches.push(operation);
          }
          if (rows.length < 512) {
            complete = true;
            break;
          }
          cursor = rows[rows.length - 1].rowid;
        }
        if (!complete) return sessionRefusal('native-operation-locator-scan-exhausted');
        if (matches.length > 1) return sessionRefusal('native-operation-locator-ambiguous');
        if (matches.length === 1) return matches[0];
        const authorities = tx.allSync<{ revisions_json: string }>(
          "SELECT revisions_json FROM closure_pi_authority WHERE scope='conversation' AND project_path=? LIMIT 32769",
          projectPath,
        );
        if (authorities.length > 32768)
          return sessionRefusal('native-operation-locator-authority-window-exhausted');
        for (const row of authorities) {
          const revisions = JSON.parse(row.revisions_json) as Record<string, string>;
          if (revisions[OPERATION_REVISION] === undefined) continue;
          const original = parseNativeOperationSnapshot(revisions[OPERATION_REVISION]);
          if (
            original.rootSource === input.source &&
            original.rootInvocationKey === input.invocationKey &&
            original.rootAttempt === input.attempt
          )
            return sessionRefusal('native-operation-locator-original-binding-unavailable');
        }
        const sessionId = `oneshot:${input.source}:${input.invocationKey}`;
        if (
          tx.getSync(
            "SELECT 1 FROM closure_pi_session_map WHERE project_path=? AND map_kind='oneshot' AND business_id=?",
            projectPath,
            sessionId,
          ) !== undefined
        )
          return sessionRefusal('native-operation-locator-original-unavailable');
        const retained = tx.getSync(
          'SELECT 1 FROM submissions WHERE request_id=?',
          `${sessionId}#${input.attempt}`,
        );
        if (retained !== undefined)
          return sessionRefusal('native-operation-locator-original-unmapped');
        return undefined;
      });
    },
  };
}
