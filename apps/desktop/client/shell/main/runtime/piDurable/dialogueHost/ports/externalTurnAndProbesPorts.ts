import { EXTERNAL_USAGE } from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import { getCliProviderAdapter, qualifyCliExecution } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { PI_USAGE_UNKNOWN_DIAGNOSTIC_TYPE } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { reportedModelIdentityOf } from '@closure/pi-runtime-host/runtime/piDurable/providerIdentity';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { BRIDGE_API } from '../types/internalHostState';
import { isGoogleNativeModel } from '@closure/desktop-agent';
import { isCliProtocol, type PiNativeBridgeTurnInput } from '@closure/shared-contracts';
import type { ConversationId, EntryDraft } from '@earendil-works/pi-durable';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';

export function createExternalTurnAndProbesPorts(
  deps: DomainPortsDeps,
): Pick<
  DialogueHostAllPorts,
  | 'recordExternalTurn'
  | 'supportsExternalModel'
  | 'supportsNativeModel'
  | 'dispatchDeepCardBoard'
  | 'consultCompletedCard'
> {
  const { assertProject, ensureHost, now, options, projectPath, resolveConversation } = deps.kernel;
  const { ZERO_COST, nativeUserContent } = deps.tools;
  return {
    async recordExternalTurn(
      input: PiNativeBridgeTurnInput & { readonly errorMessage?: string },
    ): Promise<{ readonly nativeEntryId: string }> {
      assertProject(input.projectPath);
      const host = await ensureHost();
      const mappings = await host.runtime.adapter.all<{ conversation_id: string }>(
        "SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND business_id = ? AND map_kind IN ('session','child','oneshot','card')",
        projectPath,
        input.sessionId,
      );
      if (mappings.length > 1) throw new Error('external-turn-conversation-map-ambiguous');
      const conversation =
        mappings.length === 0
          ? await resolveConversation(host, 'session', input.sessionId)
          : await host.runtime.harness.conversation(
              Number(mappings[0].conversation_id) as ConversationId,
              host.context,
            );
      if (!conversation) throw new Error('external-turn-conversation-unavailable');
      const data = { externalProjection: JSON.parse(JSON.stringify(input)) };
      const modelIdentity = reportedModelIdentityOf({
        model: input.modelRef?.modelId,
        diagnostics: [
          {
            type: EXTERNAL_USAGE,
            details: {
              modelIdentity: isPlainObject(input.metadata)
                ? input.metadata.modelIdentity
                : undefined,
            },
          },
        ],
      });
      let entry: EntryDraft;
      if (input.role === 'user')
        entry = {
          kind: 'pi.user',
          data,
          model: [
            {
              role: 'user',
              content: nativeUserContent(input.userContent ?? input.content, input.sessionId),
              timestamp: now(),
            },
          ],
        };
      else if (input.role === 'assistant')
        entry = {
          kind: 'pi.assistant',
          data,
          model: [
            {
              role: 'assistant',
              content: [
                ...(input.reasoning
                  ? [
                      {
                        type: 'thinking' as const,
                        thinking: input.reasoning,
                        ...(input.reasoningSignature
                          ? { thinkingSignature: input.reasoningSignature }
                          : {}),
                      },
                    ]
                  : []),
                { type: 'text', text: input.content },
                ...(input.toolCalls ?? []).map((call) => ({
                  type: 'toolCall' as const,
                  id: call.id,
                  name: call.name,
                  arguments: JSON.parse(call.arguments),
                })),
              ],
              api: BRIDGE_API,
              provider: input.modelRef?.keyId ?? 'external-provider-unknown',
              model: input.modelRef?.modelId ?? 'external-model-unknown',
              ...(modelIdentity?.reportedModelIds.length === 1
                ? { responseModel: modelIdentity.reportedModelIds[0] }
                : {}),
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: ZERO_COST,
              },
              diagnostics: [
                {
                  type: EXTERNAL_USAGE,
                  timestamp: now(),
                  details: JSON.parse(
                    JSON.stringify({
                      usage: input.usage,
                      reference: input.providerReference,
                      boundary: 'passive-projection',
                      ...(modelIdentity === undefined ? {} : { modelIdentity }),
                    }),
                  ),
                },
                ...(input.usage === undefined
                  ? [
                      {
                        type: PI_USAGE_UNKNOWN_DIAGNOSTIC_TYPE,
                        timestamp: now(),
                        details: { reason: 'external-provider-did-not-report-usage' },
                      },
                    ]
                  : []),
              ],
              stopReason:
                input.stopReason ??
                (input.isError ? 'error' : input.toolCalls?.length ? 'toolUse' : 'stop'),
              ...(input.isError
                ? {
                    errorMessage:
                      (typeof input.errorMessage === 'string' &&
                      input.errorMessage.trim().length > 0
                        ? input.errorMessage.trim()
                        : undefined) ??
                      (input.stopReason === 'aborted'
                        ? 'turn-aborted'
                        : input.content.slice(0, 240)),
                  }
                : {}),
              timestamp: now(),
            },
          ],
        };
      else {
        if (!input.callId || !input.toolName) throw new Error('external-tool-reference-required');
        entry = {
          kind: 'pi.tool-result',
          data,
          model: [
            {
              role: 'toolResult',
              toolCallId: input.callId,
              toolName: input.toolName,
              content: [{ type: 'text', text: input.content }],
              isError: input.isError === true,
              ...(input.metadata ? { details: JSON.parse(JSON.stringify(input.metadata)) } : {}),
              timestamp: now(),
            },
          ],
        };
      }
      // Factual history is a native Session commit. A cancelled input run cannot
      // drain a queued write submission; it must not strand the partial record.
      const committed = await host.runtime.harness.commit(
        (tx) => tx.appendEntry(conversation.id, entry),
        host.context,
      );
      return { nativeEntryId: String(committed.id) };
    },
    async supportsExternalModel(ref) {
      if (ref && (await ensureHost()).gateway.chatgptPlan(ref)) return false;
      const resolved = (options.resolveExternalModel ?? resolveModel)(
        ref ?? { keyId: 'default', modelId: 'default' },
      );
      if (!isCliProtocol(resolved.protocol)) return false;
      const adapter = getCliProviderAdapter(resolved.protocol);
      if (!adapter) return false;
      const { capabilities } = await qualifyCliExecution(adapter, resolved, undefined, undefined, {
        captureArtifacts: false,
      });
      return capabilities.text && capabilities.toolIsolation === 'verified';
    },
    supportsNativeModel:
      options.supportsNativeModel ??
      (async (ref) => {
        const host = await ensureHost();
        if (ref && host.gateway.chatgptPlan(ref)) return true;
        const resolved = (options.resolveExternalModel ?? resolveModel)(
          ref ?? { keyId: 'default', modelId: 'default' },
        );
        // Carrier support is not account/catalog/bound admission; Main prepares those at the request boundary.
        if (resolved.protocol === 'openai-chatgpt') {
          return (
            typeof host.gateway.prepareChatgptPlan === 'function' &&
            resolved.baseUrl === '' &&
            resolved.apiKey === ''
          );
        }
        return (
          resolved.protocol === 'openai-compatible' ||
          resolved.protocol === 'anthropic-compatible' ||
          isGoogleNativeModel(resolved)
        );
      }),
    async dispatchDeepCardBoard(input) {
      assertProject(input.projectPath);
      const { dispatchParallelCardBoard } = await import('../../../deepInquiry/sisterNetwork');
      return dispatchParallelCardBoard(input);
    },
    async consultCompletedCard(input) {
      assertProject(input.projectPath);
      const { consultCompletedSisterCard } = await import('../../../deepInquiry/sisterNetwork');
      return consultCompletedSisterCard(input);
    },
  };
}
