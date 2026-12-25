import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { NativeToolSourceFact } from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import { nativeEnvelopeHash } from '@closure/pi-runtime-host/runtime/researchAuthor/nativeToolProposal';
import { LIVE_TOOL_ORIGIN_SCAN_LIMIT } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { PREPARATION_ORIGIN_MEMO } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  type NativeTurnControls,
  originalThinkingControl,
  type ProjectHostState,
} from '../types/internalHostState';
import type { Json, NativeAuthorToolSourceRef } from '@closure/shared-contracts';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { HostKernel } from '../kernel/kernelSessionMappings';

export function createAuthorSourceQualification(kernel: HostKernel) {
  const { actor, projectPath, readOneShotOriginInTx, toolOriginalRequests } = kernel;
  const resolveSourceOccurrence = async (
    host: ProjectHostState,
    conversationId: string,
    toolTaskId: string,
    callId: string,
    toolName: string,
  ): Promise<{
    sourceMessageId: string;
    callIndex: number;
    hasVisibleText: boolean;
    fact: NativeToolSourceFact;
  }> => {
    return host.runtime.adapter.transactionSyncQueued((tx) => {
      const task = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id = ?', Number(toolTaskId))
          ?.record ?? '',
      );
      if (
        task.kind !== 'pi.tool' ||
        String(task.conversationId) !== conversationId ||
        task.input?.callId !== callId ||
        !Number.isSafeInteger(task.input?.assistant)
      )
        throw new Error('native-tool-source-task-mismatch');
      const entry = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM entries WHERE id = ?',
          task.input.assistant,
        )?.record ?? '',
      );
      const message = entry.model?.[0] as AssistantMessage | undefined;
      if (
        entry.kind !== 'pi.assistant' ||
        String(entry.conversationId) !== conversationId ||
        entry.byTaskId !== task.owner ||
        message?.role !== 'assistant'
      )
        throw new Error('native-tool-source-assistant-mismatch');
      const calls = message.content.filter((part) => part.type === 'toolCall');
      const index = calls.findIndex((call) => call.id === callId && call.name === toolName);
      if (index < 0 || calls.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT)
        throw new Error('native-tool-source-call-mismatch');
      const hasVisibleText = message.content.some(
        (part) =>
          part.type === 'text' && typeof part.text === 'string' && part.text.trim().length > 0,
      );
      const resolved = {
        sourceMessageId: `pi@${entry.id}`,
        callIndex: index,
        hasVisibleText,
        fact: Object.freeze({
          toolTaskId,
          assistantEntryId: String(entry.id),
          generationTaskId: String(task.owner),
        }),
      };
      let perConversation = host.occurrenceByCall.get(conversationId);
      if (perConversation === undefined) {
        perConversation = new Map();
        host.occurrenceByCall.set(conversationId, perConversation);
      }
      perConversation.set(toolTaskId, resolved);
      return resolved;
    });
  };

  // ── 工具注册（closure.agent-tools 并集；per-conversation 精确选择）──

  const nativeAuthorMappingInTx = (tx: BetterSqliteTransactionContext, conversationId: string) => {
    const rows = tx.allSync<{ business_id: string; parent_business_id: string | null }>(
      `SELECT business_id, parent_business_id FROM closure_pi_session_map WHERE project_path = ? AND conversation_id = ? AND map_kind IN ('session', 'child', 'oneshot')`,
      projectPath,
      conversationId,
    );
    if (rows.length !== 1) throw new Error('native-author-producer-map-unavailable');
    const producerSessionId = rows[0].business_id;
    let row = rows[0];
    const seen = new Set<string>();
    while (row.parent_business_id !== null) {
      if (seen.has(row.business_id) || seen.size >= 64)
        throw new Error('native-author-owner-lineage-unsupported');
      seen.add(row.business_id);
      const parents = tx.allSync<typeof row>(
        `SELECT business_id, parent_business_id FROM closure_pi_session_map WHERE project_path = ? AND business_id = ? AND map_kind IN ('session', 'child', 'oneshot')`,
        projectPath,
        row.parent_business_id,
      );
      if (parents.length !== 1) throw new Error('native-author-owner-map-unavailable');
      row = parents[0];
    }
    return { producerSessionId, ownerSessionId: row.business_id };
  };

  const qualifyNativeAuthorSourceInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    source: NativeAuthorToolSourceRef,
    publication?: { proposalId: string; version: number; manifestHash: string },
  ): void => {
    if (source.projectPath !== projectPath) throw new Error('native-author-cross-project');
    const mapping = nativeAuthorMappingInTx(tx, source.conversationId);
    if (
      mapping.producerSessionId !== source.producerSessionId ||
      mapping.ownerSessionId !== source.ownerSessionId
    )
      throw new Error('native-author-owner-producer-mismatch');
    const row = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
      source.conversationId,
      source.originalRequestId,
    );
    const binding = JSON.parse(row?.binding_json ?? '') as {
      authority?: { revisions?: Record<string, string> };
    };
    if (canonicalJsonHash(binding as Json) !== source.originalBindingHash)
      throw new Error('native-author-original-binding-mismatch');
    const controls = JSON.parse(
      binding.authority?.revisions?.['closure.turn-controls'] ?? '',
    ) as NativeTurnControls;
    const witness = readOneShotOriginInTx(host, tx, {
      sessionId: source.producerSessionId,
      originalRequestId: source.originalRequestId,
      expectedConversationId: source.conversationId,
      modelRef: controls.modelRef,
      fallbacks: controls.fallbacks,
      thinkingLevel: originalThinkingControl(controls),
      generation: controls.generation ?? undefined,
      configuredRoleWitness: true,
      ...(source.planId === undefined ? {} : { planId: source.planId }),
      ...(publication === undefined
        ? { toolOccurrence: source.occurrence, nativeAuthorParamsHash: source.paramsHash }
        : { acceptedToolSource: source }),
    });
    const producer = witness.liveProducer;
    if (
      !producer ||
      producer.taskId !== source.taskId ||
      producer.toolTaskId !== source.toolTaskId ||
      producer.submissionId !== source.submissionId ||
      producer.paramsHash !== source.paramsHash ||
      producer.callArgumentsHash !== source.callArgumentsHash
    )
      throw new Error('native-author-producer-identity-mismatch');
    if (publication === undefined) {
      const task = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id = ?', source.taskId)
          ?.record ?? '',
      );
      if (
        canonicalJsonHash(task.memos?.[PREPARATION_ORIGIN_MEMO] as Json) !==
        canonicalJsonHash(source.preparedOrigin as unknown as Json)
      )
        throw new Error('native-author-prepared-origin-mismatch');
    }
    const submission = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE id = ?',
        source.submissionId,
      )?.record ?? '',
    );
    if (submission.entry !== source.inputEntryId)
      throw new Error('native-author-original-input-mismatch');
    if (publication !== undefined) {
      const tool = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id = ?', source.toolTaskId)
          ?.record ?? '',
      );
      const result = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM entries WHERE id = ?',
          tool.state.outcome.result.entryId,
        )?.record ?? '',
      );
      const details = result.model[0].details;
      if (
        !isPlainObject(details) ||
        nativeEnvelopeHash(details) !== source.resultHash ||
        !isPlainObject(details.authorProposal) ||
        details.authorProposal.proposalId !== publication.proposalId ||
        details.authorProposal.version !== publication.version ||
        details.authorProposal.manifestHash !== publication.manifestHash
      )
        throw new Error('native-author-publication-mismatch');
    }
  };
  return { resolveSourceOccurrence, nativeAuthorMappingInTx, qualifyNativeAuthorSourceInTx };
}
