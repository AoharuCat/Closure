import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { coerceParseDocParams } from '../../../../ipc/toolHandlers/parseDocumentHandlers';
import { qualifyToolImageReferences } from '../../../../ipc/toolImageReferences';
import { resolvePdfToolTargetArg } from '@closure/media-research/research/mineruCloudEgressPolicy';
import { loadProject } from '../../../../sync';
import { NATIVE_CHAPTER_SOURCE_TOOL_IDS } from '../../../nativeChapterSourceReceipt';
import {
  nativeFieldEnvelopes,
  nativeProfileEnvelope,
  nativeSettingEnvelope,
} from '@closure/pi-runtime-host/runtime/researchAuthor/nativeToolProposal';
import { isAtlasBootstrapOperationInput } from '../../atlasHostProxy';
import { assertPlanTurnCurrent, currentChatgptPlanTurn } from '@closure/pi-runtime-host/runtime/piDurable/chatgptPlanNative';
import { ATLAS_SYNC_RECIPE_REVISION } from '../../nativeAtlasSyncReview';
import { readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import {
  type NativeEnhancedSummaryIntake,
  readNativeEnhancedSummaryIntake,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedSummary';
import { encodeNativeImageReference } from '@closure/pi-runtime-host/runtime/piDurable/nativeGenerationTransport';
import { withNativeInboxDocumentContext } from '@closure/pi-runtime-host/runtime/piDurable/nativeInboxDocumentContext';
import {
  isChapterReadToolId,
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { parseNativeLiveToolOccurrence } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { observeNativeResearchQuery } from '@closure/pi-runtime-host/runtime/piDurable/nativeResearchManifest';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  isSingleChapterFullTextReadCall,
  isValidAtlasSyncChapterReadCall,
} from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/hostTurnHelpers';
import type { ProjectHostState } from '../types/internalHostState';
import { type ConfiguredOrigin, sessionRefusal } from '../types/ownerGuards';
import type {
  PiNativeToolCall,
  PiNativeToolExecutionResult,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
import type { ToolRegistration } from '@earendil-works/pi-durable';
import { relative, resolve } from 'node:path';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { createAtlasStepAndSettlement } from './atlasStepAndSettlement';
import type { createAtlasOperationExecution } from './atlasOperationExecution';
import type { createDocParserAndImageAuth } from './docParserAndImageAuth';
import type { createAuthorSourceQualification } from './authorSourceQualification';
import type { createToolProposalStaging } from './toolProposalStaging';

export function createToolRegistrationBuilder(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
  deps: {
    atlasStep: ReturnType<typeof createAtlasStepAndSettlement>;
    atlasExec: ReturnType<typeof createAtlasOperationExecution>;
    docAuth: ReturnType<typeof createDocParserAndImageAuth>;
    resolveSourceOccurrence: ReturnType<
      typeof createAuthorSourceQualification
    >['resolveSourceOccurrence'];
    stageNativeToolProposal: ReturnType<typeof createToolProposalStaging>;
  },
) {
  const {
    actor,
    characterGraphLifetime,
    documentToolDeliveries,
    externalTurns,
    late,
    log,
    mutable,
    now,
    options,
    projectPath,
    toolOriginalRequests,
    workbenchCheckpoints,
  } = kernel;
  const { captureOriginalRequestBookend, runOperationTool } = enhanced;
  const { hasCurrentAtlasStep, recoverAtlasPublicToolFailure } = deps.atlasStep;
  const { runAtlasOperationTool, runAtlasAuthoringStep, runResearchWriter } = deps.atlasExec;
  const { documentWorkIdentity, assertDocumentOwnerCurrent, assertDocumentIntakeOpen } =
    deps.docAuth;
  const { resolveSourceOccurrence, stageNativeToolProposal } = deps;
  const buildToolRegistration = (
    host: ProjectHostState,
    spec: PiNativeToolSpec,
  ): ToolRegistration => ({
    name: spec.id,
    description: spec.description,
    // typebox TSchema 是空接口形状：plain JSON Schema 对象直接可赋值（D1 先例）。
    parameters: spec.parametersJson as ToolRegistration['parameters'],
    // agent 管线内自有 occurrence/receipt/unknown 语义：native 重放不得自动重执行
    // 真实效果（MR-1 gateway 才是 effect 权威），保守 unsafe。
    replay: 'unsafe',
    execute: async (args, api) => {
      const conversationId = String(api.conversationId);
      const taskRow = await host.runtime.adapter.get<{ record: string }>(
        'SELECT record FROM tasks WHERE id=?',
        Number(api.taskId),
      );
      const toolTask = taskRow ? JSON.parse(taskRow.record) : undefined;
      const parentRow =
        toolTask?.owner === undefined
          ? undefined
          : await host.runtime.adapter.get<{ record: string }>(
              'SELECT record FROM tasks WHERE id=?',
              Number(toolTask.owner),
            );
      const replan = parentRow
        ? JSON.parse(parentRow.record).memos?.['closure.workbench-replan']
        : undefined;
      if (replan?.version === 1 && Array.isArray(replan.inputs) && replan.inputs.length > 0) {
        return {
          output: [
            {
              type: 'text',
              text: 'Error: new author input arrived before this tool batch was issued; no tool executed. Replan with the queued input.',
            },
          ],
          isError: true,
        };
      }
      const execute = host.toolExecute.get(conversationId);
      if (execute === undefined) {
        // pi-durable 1.3.0：ToolExecutionResult 的模型通道字段由 content 改名
        // output（appendToolResult 读 result.output）——1.0.0 形状的 content 键被
        // 静默丢弃，tool 事件投影出空串。
        return {
          output: [{ type: 'text', text: 'pi host: no tool executor bound for this conversation' }],
          isError: true,
        };
      }
      const occurrence = await resolveSourceOccurrence(
        host,
        conversationId,
        String(api.taskId),
        api.callId,
        spec.id,
      );
      const call: PiNativeToolCall = {
        ...(externalTurns.get(conversationId)
          ? { abort: externalTurns.get(conversationId)!.signal }
          : {}),
        callId: api.callId,
        sourceMessageId: occurrence.sourceMessageId,
        callIndex: occurrence.callIndex,
        toolName: spec.id,
        args,
      };
      let result: PiNativeToolExecutionResult;
      let modelImages: ReturnType<typeof encodeNativeImageReference>[] = [];
      const isAtlasBootstrapCall =
        spec.id === 'atlas_operation' && isAtlasBootstrapOperationInput(args);
      try {
        const external = externalTurns.get(conversationId);
        if (external) await external.assertToolConsent(call, spec, occurrence.fact);
        // The accepted document basis is captured before the producer runs, then compared under the same project lock.
        const basis =
          options.authorApplication === undefined
            ? undefined
            : await withProjectLock(projectPath, async () => {
                const doc = loadProject(projectPath);
                return doc === null
                  ? undefined
                  : (JSON.parse(JSON.stringify(doc)) as Record<string, unknown>);
              });
        const isDualModeProposalTool =
          options.authorApplication !== undefined &&
          'genre_contract_update asset_cards_update setting_md_update story_decisions_update outline_update scene_graph_update overview_update creative_brief_update creative_preferences_update growth_curve_update pacing_curve_update episode_outlines_update promise_ledger_update arc_ledger_update info_release_map_update emotion_curve_update story_sync_apply'
            .split(' ')
            .includes(spec.id) &&
          !(isPlainObject(args) && args.autoApply === true);
        const shouldUseOperationTool =
          (NATIVE_CHAPTER_SOURCE_TOOL_IDS.includes(spec.id) ||
            spec.id === 'chapter_read' ||
            isSingleChapterFullTextReadCall(spec.id, args)) &&
          (!isDualModeProposalTool ||
            (await host.runtime.adapter.transactionSyncQueued((tx) => {
              const wb = host.runtime.authority.readWorkbenchInTx(tx, conversationId);
              if (wb?.state === 'execution' && wb.grant && wb.grant.revokedAtMs === undefined)
                return true;
              const reqId = toolOriginalRequests.get(conversationId);
              if (reqId === undefined) return false;
              const row = tx.getSync<{ binding_json: string }>(
                'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                conversationId,
                reqId,
              );
              const revisions = row
                ? (
                    JSON.parse(row.binding_json) as {
                      authority?: { revisions?: Record<string, string> };
                    }
                  ).authority?.revisions
                : undefined;
              return revisions?.[OPERATION_ORIGIN_REVISION] !== undefined;
            })));
        if ((spec.id === 'atlas_edit' || spec.id === 'atlas_operation') && !isAtlasBootstrapCall) {
          result = await ((await hasCurrentAtlasStep(host, conversationId, call))
            ? runAtlasOperationTool(host, conversationId, call, spec)
            : runAtlasAuthoringStep(host, conversationId, call, spec));
        } else if (shouldUseOperationTool) {
          const requestId = toolOriginalRequests.get(conversationId);
          if (requestId === undefined)
            return sessionRefusal('native-operation-tool-original-request-unavailable');
          const occurrence = parseNativeLiveToolOccurrence({
            kind: 'live-tool',
            sourceMessageId: call.sourceMessageId,
            callId: call.callId,
            callIndex: call.callIndex,
            toolName: call.toolName,
          });
          const grant = await host.runtime.adapter.transactionSyncQueued((tx) => {
            const row = tx.getSync<{ binding_json: string }>(
              'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
              conversationId,
              requestId,
            );
            const binding = JSON.parse(row?.binding_json ?? '') as {
              authority?: { revisions?: Record<string, string> };
            };
            const revisions = binding.authority?.revisions;
            if (revisions === undefined)
              return sessionRefusal('native-operation-tool-original-binding-unavailable');
            if (revisions[ATLAS_SYNC_RECIPE_REVISION] !== undefined) {
              const recipe = JSON.parse(revisions[ATLAS_SYNC_RECIPE_REVISION]);
              if (!isValidAtlasSyncChapterReadCall(spec.id, args, recipe.coverage.members))
                return sessionRefusal('native-atlas-sync-read-member-required');
            }
            if (revisions[OPERATION_REVISION] !== undefined) {
              const snapshot = parseNativeOperationSnapshot(revisions[OPERATION_REVISION]);
              if (snapshot.originalRequestId !== requestId)
                return sessionRefusal('native-operation-tool-local-original-mismatch');
              return {
                operation: {
                  projectPath,
                  sessionId: snapshot.sessionId,
                  originalRequestId: snapshot.originalRequestId,
                },
                role: snapshot.rootRole,
                rootToolOccurrence: occurrence,
              };
            }
            if (revisions[OPERATION_ORIGIN_REVISION] !== undefined) {
              const origin = JSON.parse(revisions[OPERATION_ORIGIN_REVISION]) as ConfiguredOrigin;
              if (origin.kind === 'discussion') {
                if (!isChapterReadToolId(spec.id))
                  return sessionRefusal('workbench-discussion-readonly-source-required');
                late.discussionPlans.qualify(tx, origin);
                return {
                  operation: origin.operation,
                  role: origin.role,
                  rootToolOccurrence: origin.toolOccurrence,
                  discussionOrigin: origin,
                };
              }
              if (origin.kind !== 'operation')
                return sessionRefusal('native-operation-tool-original-role-unsupported');
              return {
                operation: origin.operation,
                role: origin.role,
                rootToolOccurrence: origin.toolOccurrence,
              };
            }
            return sessionRefusal('native-operation-tool-original-operation-unavailable');
          });
          result = await runOperationTool(
            host,
            {
              ...grant,
              conversationId,
              requestId,
              toolOccurrence: occurrence,
              invocationKey: `${call.sourceMessageId}:${call.callIndex}:${call.callId}`,
              toolId: spec.id,
              params: args,
            },
            async (nativeOccurrence) =>
              execute({ ...call, args: structuredClone(args), nativeOccurrence }),
          );
        } else {
          assertPlanTurnCurrent(
            host.runtime.services.chatgptPlanTurnFor(conversationId) ??
              currentChatgptPlanTurn(conversationId),
          );
          const file = isPlainObject(args)
            ? resolvePdfToolTargetArg(spec.id, args, coerceParseDocParams)
            : undefined;
          const relativePath =
            file === undefined
              ? undefined
              : relative(projectPath, resolve(projectPath, file)).replace(/\\/g, '/');
          if (relativePath?.toLowerCase().endsWith('.pdf')) {
            assertDocumentIntakeOpen();
            assertWithinProject(projectPath, resolve(projectPath, relativePath));
            const identity = documentWorkIdentity();
            const requestId = toolOriginalRequests.get(conversationId);
            const mapping = await host.runtime.adapter.transactionSyncQueued((tx) =>
              tx.allSync<{ business_id: string }>(
                "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('session','child','oneshot')",
                projectPath,
                conversationId,
              ),
            );
            if (!requestId || mapping.length !== 1)
              throw new Error('native-inbox-context-unavailable');
            const original = captureOriginalRequestBookend({
              projectPath,
              sessionId: mapping[0].business_id,
              originalRequestId: requestId,
              actor,
              toolOccurrence: {
                kind: 'live-tool',
                sourceMessageId: call.sourceMessageId,
                callId: call.callId,
                callIndex: call.callIndex,
                toolName: call.toolName,
              },
            });
            const document = await withNativeInboxDocumentContext(
              {
                kind: 'native-inbox',
                projectPath,
                work: identity,
                original: original.original,
                assertCurrent: () => {
                  assertDocumentOwnerCurrent(host, identity);
                  original.assertCurrent();
                },
              },
              () => execute({ ...call, args: structuredClone(args) }),
            );
            result = document.result;
            documentToolDeliveries.set(String(api.taskId), document.delivery);
          } else if (spec.id === 'write_chapter')
            result = await runResearchWriter(host, call, () =>
              execute({ ...call, args: structuredClone(args) }),
            );
          else if (spec.id === 'present_result' && !external && !occurrence.hasVisibleText) {
            result = {
              output:
                'Error: present_result 调用被拒绝——本条消息未包含任何呈现给用户的回复正文（消息文本为空，思考过程对用户不可见）。请直接将你要呈现给用户的完整回复文字作为消息正文输出，并在同一条消息中调用 present_result 收尾。',
              isError: true,
            };
          } else
            result = await observeNativeResearchQuery(
              spec.id,
              args,
              () => execute({ ...call, args: structuredClone(args) }),
              call,
            );
          assertPlanTurnCurrent(
            host.runtime.services.chatgptPlanTurnFor(conversationId) ??
              currentChatgptPlanTurn(conversationId),
          );
        }
        if (
          result.isError !== true &&
          (nativeFieldEnvelopes(result.metadata).length > 0 ||
            nativeSettingEnvelope(result.metadata) ||
            nativeProfileEnvelope(result.metadata))
        ) {
          if (!basis) throw new Error('native-author-producer-baseline-unavailable');
          result = await stageNativeToolProposal(host, conversationId, call, result, basis);
        }
        if (result.modelImages !== undefined) {
          const originalRequestId = toolOriginalRequests.get(conversationId);
          const mappings = await host.runtime.adapter.all<{ business_id: string }>(
            'SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=?',
            projectPath,
            conversationId,
          );
          if (!originalRequestId || mappings.length !== 1)
            throw new Error('tool-image: original native binding unavailable');
          const references = qualifyToolImageReferences(
            projectPath,
            {
              sessionId: mappings[0].business_id,
              originalRequestId,
              toolOccurrence: {
                kind: 'live-tool',
                sourceMessageId: call.sourceMessageId,
                callId: call.callId,
                callIndex: call.callIndex,
                toolName: call.toolName,
              },
            },
            result.modelImages,
          );
          modelImages = references.map((reference) =>
            encodeNativeImageReference(reference, projectPath, mappings[0].business_id, {
              originalRequestId,
              toolOccurrence: result.modelImages!.toolOccurrence,
            }),
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result =
          (spec.id === 'atlas_edit' || spec.id === 'atlas_operation') && !isAtlasBootstrapCall
            ? await recoverAtlasPublicToolFailure(host, conversationId, call, error)
            : { output: `tool execution failed: ${message}`, isError: true };
      }
      if (spec.id === 'setting_md_update' || spec.id === 'save_craft_doc') {
        const pending = await host.runtime.adapter.transactionSyncQueued((tx) => {
          const operation = tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            conversationId,
            toolOriginalRequests.get(conversationId) ?? '',
          );
          const frozen =
            operation &&
            JSON.parse(operation.binding_json)?.authority?.revisions?.[OPERATION_REVISION];
          const snapshot =
            typeof frozen === 'string' ? parseNativeOperationSnapshot(frozen) : undefined;
          if (!snapshot?.enhancedGeneration) return false;
          const original = {
            projectPath,
            sessionId: snapshot.sessionId,
            originalRequestId: snapshot.originalRequestId,
          };
          const occurrence = {
            kind: 'live-tool' as const,
            sourceMessageId: call.sourceMessageId,
            callId: call.callId,
            callIndex: call.callIndex,
            toolName: call.toolName,
          };
          return tx
            .allSync<{ capture_json: string }>(
              'SELECT capture_json FROM closure_pi_enhanced_summary_inputs WHERE operation_json=? AND occurrence_json=?',
              JSON.stringify(original),
              JSON.stringify(occurrence),
            )
            .some((row) => {
              const locator = JSON.parse(row.capture_json) as NativeEnhancedSummaryIntake;
              const capture = readNativeEnhancedSummaryIntake(tx, locator.ref),
                goal = readNativeEnhancedGoalState(tx, locator.ref)?.state;
              return !!capture && !!goal && !goal.completed;
            });
        });
        // The original file effect may already be confirmed. Stop the parent
        // at its existing author barrier while the same summary goal is paused.
        if (pending) result = { ...result, authorWaiting: true };
      }
      const external = externalTurns.get(conversationId);
      // No await separates this guard from the current synchronous external
      // reply staging. The native commit guard remains live after its promise.
      try {
        documentToolDeliveries.get(String(api.taskId))?.assertCurrent();
        if (external) await external.acceptToolResult(call, result, spec);
      } catch (error) {
        if ((spec.id !== 'atlas_edit' && spec.id !== 'atlas_operation') || isAtlasBootstrapCall)
          throw error;
        result = await recoverAtlasPublicToolFailure(host, conversationId, call, error);
      }
      if (result.authorWaiting === true) {
        host.runtime.services.markAuthorWaiting(conversationId, `tool:${spec.id}`);
      }
      if (result.terminal === true) {
        host.anyTerminalRound.set(conversationId, true);
      }
      return {
        output: [{ type: 'text', text: result.output }, ...modelImages],
        ...(result.isError === true ? { isError: true } : {}),
        ...(result.metadata !== undefined ? { details: result.metadata as never } : {}),
        ...(result.terminal === true ? { control: { terminate: true } } : {}),
      };
    },
  });
  return buildToolRegistration;
}
