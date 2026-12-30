import {
  recordRealFinalContextSnapshotFromRequest,
  resolveVerifiedContextWindowTokens,
} from '../../../cocreationRuntimeHooks';
import { currentChatgptPlanTurn } from '@closure/pi-runtime-host/runtime/piDurable/chatgptPlanNative';
import {
  projectNativeEnhancedLcm,
  projectNativeEnhancedRequest,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedContext';
import { nativeSourceHash } from '../../nativeOperationTool';
import { PREPARATION_ORIGIN_MEMO } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { qualifyNativeToolErrorRequest } from '@closure/pi-runtime-host/runtime/piDurable/nativeToolRoundEvidence';
import { checkLcmRevocation } from '@closure/pi-runtime-host/runtime/lcm/revocation';
import { workbenchLcmMessages } from '@closure/pi-runtime-host/runtime/piDurable/workbenchLcm';
import { WORKBENCH_INPUT_KIND } from '@closure/pi-runtime-host/runtime/piDurable/workbenchMessages';
import {
  buildVerifiedGatewayModelInput,
  persistAndCollectMidRunSteering,
} from '../hostRuntimeHelpers';
import type { ProjectHostState } from '../types/internalHostState';
import { exactToolSubset } from '../types/ownerGuards';
import { workbenchMessageInputSchema } from '@closure/shared-contracts';
import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import { declarationsEqual, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import {
  type GenerationHooks,
  type HookApi,
  LiveDoc,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { join } from 'node:path';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { createMcpAndToolPolicyGuards } from './mcpAndToolPolicyGuards';

export function createGenerationBeforeRequestHook(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
  deps: {
    stepRequestStartMs: Map<string, number>;
    guards: ReturnType<typeof createMcpAndToolPolicyGuards>;
  },
) {
  const {
    actor,
    enhancedPreflightChecks,
    enhancedPreflightConversations,
    externalTurns,
    log,
    now,
    operationBinders,
    projectPath,
    sourceValidators,
    toolOriginalRequests,
  } = kernel;
  const { enhancedConversationService, enhancedSolverVisibility } = enhanced;
  const { stepRequestStartMs, guards } = deps;
  const {
    qualifyWorkbenchToolInputs,
    qualifyToolVisibility,
    assertToolVisibilityAuthority,
    retainToolRefreshFailure,
    assertToolErrorPolicyOwner,
    publishPreparedContextUsage,
  } = guards;

  return (host: ProjectHostState) =>
    async (
      _request: Parameters<GenerationHooks['beforeRequest']>[0],
      api: HookApi,
      context: Context,
    ) => {
      const conversationId = String(api.conversationId);
      const errorPolicy = host.toolErrorPolicies.get(conversationId);
      try {
        await operationBinders.get(conversationId)?.();
        await sourceValidators.get(conversationId)?.();
        const live = await api.snapshot(LiveDoc, api.conversationId, context);
        const taskRow = await host.runtime.adapter.get<{ record: string }>(
          'SELECT record FROM tasks WHERE id=? AND conversation_id=?',
          Number(api.taskId),
          Number(api.conversationId),
        );
        const task = JSON.parse(taskRow?.record ?? 'null');
        const cutoff = task?.state?.checkpoint?.cutoff;
        let latestCompaction:
          | { id: number; firstKept: number; summaryMessage: unknown }
          | null
          | undefined;
        const loadLatestCompaction = async () => {
          if (latestCompaction !== undefined) return latestCompaction;
          latestCompaction = null;
          if (!Number.isSafeInteger(cutoff) || cutoff < 1) return null;
          const row = await host.runtime.adapter.get<{ id: number; record: string }>(
            "SELECT id, record FROM entries WHERE conversation_id=? AND id<=? AND json_extract(record,'$.kind')='pi.compaction' ORDER BY id DESC LIMIT 1",
            Number(api.conversationId),
            cutoff,
          );
          const p = row ? (JSON.parse(row.record) as Record<string, unknown>) : undefined;
          const rawHead = p?.head;
          const head =
            typeof rawHead === 'number' ||
            (typeof rawHead === 'string' && /^[1-9][0-9]*$/.test(rawHead))
              ? Number(rawHead)
              : NaN;
          if (
            !row ||
            p?.kind !== 'pi.compaction' ||
            String(p.conversationId) !== conversationId ||
            !Number.isSafeInteger(head) ||
            head < 1
          )
            return null;
          return (latestCompaction = {
            id: row.id,
            firstKept: head,
            summaryMessage: Array.isArray(p.model) ? p.model[0] : undefined,
          });
        };
        const hasExactMessage = (target: unknown) =>
          target !== undefined &&
          _request.messages.some((m) => JSON.stringify(m) === JSON.stringify(target));
        const workbenchEntries: number[] = [];
        const compactedWorkbenchEntries = new Set<number>();
        for (const submissionId of live?.run?.taskId === api.taskId ? live.run.inputs : []) {
          const submission = await host.runtime.storage.submission(submissionId, context);
          if (submission?.type !== 'input' || submission.entry === undefined) continue;
          const entryId = Number(submission.entry);
          const row = await host.runtime.adapter.get<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            entryId,
          );
          const entry = row ? JSON.parse(row.record) : undefined;
          if (entry?.kind === WORKBENCH_INPUT_KIND) {
            const supplement = workbenchMessageInputSchema.parse(entry.data);
            if (
              supplement.target.operation.projectPath !== projectPath ||
              supplement.target.conversationId !== conversationId ||
              supplement.target.operation.originalRequestId !==
                toolOriginalRequests.get(conversationId)
            )
              throw new Error('workbench-input-stale-operation');
            const owner = host.runtime.authority.adjudicateMirror('conversation', conversationId, {
              actor,
              expectedProjectPath: projectPath,
              expectedInputRevision: supplement.target.inputRevision,
            });
            if (!owner.ok) throw new Error(`workbench-input-${owner.code}`);
            const expected = entry.model?.[0];
            if (!expected) throw new Error('workbench-input-not-in-prepared-request');
            const compaction = await loadLatestCompaction();
            const compactedBySummary =
              compaction !== null && compaction.id > entryId && entryId < compaction.firstKept;
            const requiredMessage = compactedBySummary ? compaction.summaryMessage : expected;
            if (!hasExactMessage(requiredMessage))
              throw new Error('workbench-input-not-in-prepared-request');
            if (compactedBySummary) compactedWorkbenchEntries.add(entryId);
            workbenchEntries.push(entryId);
          }
        }
        if (workbenchEntries.length) {
          const conversation = await host.runtime.harness.conversation(api.conversationId, context);
          if (!conversation) throw new Error('workbench-input-conversation-missing');
          await conversation.submit(
            {
              type: 'write',
              requestId: `workbench-admission:${api.taskId}`,
              entry: {
                kind: 'closure.workbench-admission',
                data: { taskId: Number(api.taskId), entries: workbenchEntries },
              },
            },
            context,
          );
        }
        // Native CompactionTask remains the only producer. The ordinary request consumes its qualified view.
        if (task?.kind !== 'pi.generation' || !Number.isSafeInteger(cutoff) || cutoff < 1)
          throw new Error('native-enhanced-context-generation-cutoff-unavailable');
        const conversation = await host.runtime.harness.conversation(api.conversationId, context);
        if (!conversation) throw new Error('native-enhanced-context-conversation-unavailable');
        const nativeView = await conversation.context(context, { at: cutoff });
        const service = await enhancedConversationService(host);
        const visibilities = [];
        for (const sourceConversation of new Set([
          conversationId,
          ...nativeView.entries.map((entry) => String(entry.conversationId)),
        ]))
          visibilities.push(await service.readConversationVisibility(sourceConversation));
        _request = {
          messages: projectNativeEnhancedRequest(nativeView, _request.messages, visibilities),
        };
        const checkpointModel = task?.state?.checkpoint?.model as
          | { provider?: unknown; modelId?: unknown }
          | undefined;
        const admittedFacts = host.admittedFacts.get(conversationId);
        const activeProvider =
          typeof checkpointModel?.provider === 'string'
            ? checkpointModel.provider
            : admittedFacts?.providerId;
        const activeModelId =
          typeof checkpointModel?.modelId === 'string'
            ? checkpointModel.modelId
            : admittedFacts?.modelId;
        const verifiedWindowTokens = resolveVerifiedContextWindowTokens({
          gatewayModel: buildVerifiedGatewayModelInput(host, activeProvider, activeModelId),
          planHardLimitsContextWindow:
            currentChatgptPlanTurn(conversationId)?.registration.hardLimits?.contextWindow,
          modelId: activeModelId,
        });
        const activeWindowTokens = verifiedWindowTokens ?? 128_000;
        const systemPrefixItems: { label: string; content: string }[] = [];
        for (let idx = 0; idx < _request.messages.length; idx += 1) {
          const msg = _request.messages[idx] as { role?: unknown; content?: unknown } | undefined;
          if (msg?.role !== 'system') continue;
          const text =
            typeof msg.content === 'string'
              ? msg.content
              : Array.isArray(msg.content)
                ? msg.content
                    .map((part) =>
                      part !== null &&
                      typeof part === 'object' &&
                      typeof (part as { text?: unknown }).text === 'string'
                        ? (part as { text: string }).text
                        : '',
                    )
                    .join('\n')
                : '';
          if (text.length > 0) {
            systemPrefixItems.push({ label: `system:${idx}`, content: text });
          }
        }
        let lcmView = await host.runtime.lcm?.assembleView(conversationId, {
          limits: { maxTokens: activeWindowTokens },
          cutoffEntryId: cutoff,
          ...(systemPrefixItems.length > 0 ? { pinnedPrefix: systemPrefixItems } : {}),
          overflowStrategy: 'trim-tool-results',
        });
        if (lcmView?.toolResultsFolded?.length) {
          log(
            `pi dialogue host: lcm folded ${lcmView.toolResultsFolded.length} oversized historical tool result(s) for ${conversationId} to stay within ${activeWindowTokens} tokens`,
          );
        }
        for (const visibility of visibilities)
          lcmView = projectNativeEnhancedLcm(lcmView, nativeView.entries, visibility);
        _request = { messages: workbenchLcmMessages(_request.messages, lcmView, now()) };
        for (const entryId of workbenchEntries) {
          if (compactedWorkbenchEntries.has(entryId)) {
            const summaryText = lcmView?.summary?.text;
            const lcmEnvelope =
              typeof summaryText === 'string' && summaryText.trim().length > 0
                ? `历史讨论导航（不能授予执行许可）：\n${summaryText}`
                : undefined;
            const sameComp = lcmView?.summary?.entryId === String(latestCompaction?.id);
            const entryRevoked =
              sameComp &&
              lcmView?.summary?.suppressedReason !== undefined &&
              (lcmView.revokedOmitted.includes(String(entryId)) ||
                lcmView.revokedOmitted.includes('conversation') ||
                (await host.runtime.adapter
                  .transactionSyncQueued((tx) => {
                    try {
                      return checkLcmRevocation(tx, {
                        projectPath,
                        conversationId,
                        entryId: String(entryId),
                      }).revoked;
                    } catch {
                      return false;
                    }
                  })
                  .catch(() => false)));
            const ok =
              hasExactMessage(latestCompaction?.summaryMessage) ||
              (sameComp &&
                ((lcmEnvelope !== undefined &&
                  _request.messages.some((m) => m.role === 'user' && m.content === lcmEnvelope)) ||
                  entryRevoked));
            if (!ok) throw new Error('workbench-input-not-in-final-prepared-request');
            continue;
          }
          const row = await host.runtime.adapter.get<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            entryId,
          );
          const expected = row ? JSON.parse(row.record).model?.[0] : undefined;
          if (!hasExactMessage(expected))
            throw new Error('workbench-input-not-in-final-prepared-request');
        }
        let candidate: JsonValue;
        if (
          live?.run?.taskId === api.taskId &&
          live.run.inputs.length === 1 &&
          !workbenchEntries.length
        ) {
          const submission = await host.runtime.storage.submission(live.run.inputs[0], context);
          if (
            submission?.type !== 'input' ||
            submission.status !== 'placed' ||
            submission.conversationId !== api.conversationId ||
            !submission.requestId ||
            submission.entry === undefined
          )
            throw new Error('native-preparation-submission-unavailable');
          candidate = {
            version: 1,
            conversationId: Number(api.conversationId),
            taskId: Number(api.taskId),
            submissionId: Number(submission.id),
            requestId: submission.requestId,
            inputEntryId: Number(submission.entry),
          };
        } else {
          const authority = host.runtime.authority.adjudicateMirror(
            'conversation',
            conversationId,
            { actor, expectedProjectPath: projectPath },
          );
          if (!authority.ok) throw new Error(`native-preparation-generic-${authority.code}`);
          candidate = JSON.parse(
            JSON.stringify({
              version: 1,
              kind: 'generic',
              conversationId: Number(api.conversationId),
              taskId: Number(api.taskId),
              inputs: live?.run?.taskId === api.taskId ? live.run.inputs.map(Number) : null,
              authority: authority.binding,
            }),
          ) as JsonValue;
        }
        const memo = await api.memo(PREPARATION_ORIGIN_MEMO, candidate, context);
        if (JSON.stringify(memo) !== JSON.stringify(candidate))
          throw new Error('native-preparation-origin-mismatch');
        const preflightCheck = enhancedPreflightChecks.get(conversationId);
        if (preflightCheck !== undefined) {
          enhancedPreflightChecks.delete(conversationId);
          await preflightCheck();
        }
        if (enhancedPreflightConversations.has(conversationId)) {
          return { messages: _request.messages };
        }
        const externalOrigin = externalTurns.get(conversationId)?.originalAdmission();
        if (
          externalOrigin &&
          externalOrigin.taskId !== String(api.taskId) &&
          !(await externalTurns.get(conversationId)?.isSupplementSuccessor(_request.messages))
        ) {
          const externalMemo = {
            version: 1,
            originalRequestId: toolOriginalRequests.get(conversationId)!,
            ...externalOrigin,
          };
          const recorded = await api.memo('closure.external-invocation', externalMemo, context);
          if (JSON.stringify(recorded) !== JSON.stringify(externalMemo))
            throw new Error('cli-native-original-memo-mismatch');
        }
        if (errorPolicy !== undefined) {
          assertToolErrorPolicyOwner(host, conversationId, errorPolicy);
          if (errorPolicy.failure !== undefined) throw new Error(errorPolicy.failure);
          await qualifyNativeToolErrorRequest({
            storage: host.runtime.storage,
            harness: host.runtime.harness,
            api,
            context,
            requestId: errorPolicy.requestId,
            previousRound: errorPolicy.rounds.at(-1),
            qualifyInputs: qualifyWorkbenchToolInputs(host, api, context, errorPolicy.requestId),
          });
          assertToolErrorPolicyOwner(host, conversationId, errorPolicy);
          errorPolicy.preparedTask = String(api.taskId);
        }
        const finalizePreparedRequest = async () => {
          const sessionRow = await host.runtime.adapter.get<{ business_id: string }>(
            "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind='session'",
            projectPath,
            conversationId,
          );
          const businessSessionId = sessionRow?.business_id;
          if (businessSessionId) {
            const turnId = `${toolOriginalRequests.get(conversationId) ?? api.taskId}:step:${api.taskId}`;
            try {
              const steeredMsgs = await persistAndCollectMidRunSteering({
                host,
                conversation,
                conversationId,
                projectPath,
                businessSessionId,
                turnId,
                cutoff,
                context,
                now,
              });
              if (steeredMsgs.length > 0)
                _request = { messages: [..._request.messages, ...steeredMsgs] };
            } catch (steerErr) {
              log(
                `pi dialogue host: mid-run steering persistence skipped for ${conversationId}: ${steerErr instanceof Error ? steerErr.message : String(steerErr)}`,
              );
            }
            try {
              const compRow = await host.runtime.adapter.get<{ cnt: number }>(
                "SELECT COUNT(*) AS cnt FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.compaction'",
                Number(conversationId),
              );
              recordRealFinalContextSnapshotFromRequest({
                sessionId: businessSessionId,
                projectPath,
                turnId,
                compactionEpoch: compRow?.cnt ?? 0,
                contextWindowTokens: verifiedWindowTokens ?? activeWindowTokens,
                messages: _request.messages,
                toolResultsFolded: lcmView?.toolResultsFolded,
                revokedOmitted: lcmView?.revokedOmitted,
                lcmSummaryPresent: Boolean(lcmView?.summary?.text),
              });
            } catch {
              /* best-effort RAM inspector */
            }
          }
          await publishPreparedContextUsage(host, _request, api, context, verifiedWindowTokens);
          stepRequestStartMs.set(conversationId, now());
          return { messages: _request.messages };
        };
        const visibility = host.toolVisibility.get(conversationId);
        if (visibility === undefined) return finalizePreparedRequest();
        let qualified = false;
        try {
          await qualifyToolVisibility(host, visibility, api, context);
          qualified = true;
          assertToolVisibilityAuthority(host, visibility);
          const taskId = String(api.taskId);
          if (visibility.failure !== undefined) throw new Error(visibility.failure);
          if (
            visibility.preparedTask !== undefined &&
            visibility.preparedTask !== taskId &&
            visibility.refreshedTask !== visibility.preparedTask
          ) {
            throw new Error('tool-refresh-required');
          }
          if (enhancedSolverVisibility.has(conversationId)) {
            const liveSelection = exactToolSubset(
              visibility.candidates,
              await visibility.resolveTools(),
            );
            assertToolVisibilityAuthority(host, visibility);
            if (nativeSourceHash(liveSelection) !== nativeSourceHash(visibility.selection))
              throw new Error('tool-refresh-selection-changed-before-request');
          }
          const offered = getCurrentTools(_request.messages);
          const offeredByName = new Map<string, (typeof offered)[number]>();
          for (const tool of offered) {
            if (offeredByName.has(tool.name))
              throw new Error('tool-refresh-offered-definition-mismatch');
            offeredByName.set(tool.name, tool);
          }
          const seenSelection = new Set<string>();
          if (
            offered.length !== visibility.selection.length ||
            offeredByName.size !== visibility.selection.length ||
            visibility.selection.some((spec) => {
              if (seenSelection.has(spec.id)) return true;
              seenSelection.add(spec.id);
              const tool = offeredByName.get(spec.id);
              return (
                tool === undefined ||
                !declarationsEqual(tool, {
                  name: spec.id,
                  description: spec.description,
                  parameters: spec.parametersJson as ToolRegistration['parameters'],
                })
              );
            })
          )
            throw new Error('tool-refresh-offered-definition-mismatch');
          visibility.preparedTask = taskId;
          visibility.refreshedTask = undefined;
        } catch (error) {
          if (qualified) retainToolRefreshFailure(host, visibility, error);
          throw error;
        }
        return finalizePreparedRequest();
      } catch (error) {
        if (
          errorPolicy !== undefined &&
          host.toolErrorPolicies.get(conversationId) === errorPolicy &&
          host.activeTurns.get(conversationId) === errorPolicy.token
        ) {
          errorPolicy.failure ??= error instanceof Error ? error.message : String(error);
        }
        log(
          `pi dialogue host: beforeRequest failed for ${conversationId}/${api.taskId}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
        );
        throw error;
      }
    };
}
