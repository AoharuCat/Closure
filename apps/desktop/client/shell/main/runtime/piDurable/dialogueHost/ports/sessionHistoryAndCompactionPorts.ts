import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { isProjectNativeActive } from '@closure/pi-runtime-host/runtime/piDurable/nativeActivation';
import { filterNativeEnhancedConversationHistory } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedConversation';
import { assertNativeEnhancedHistoryVisible } from '../../nativeEnhancedVisibility';
import {
  OPERATION_ORIGIN_REVISION,
  parseNativeConfiguredRole,
  readNativeOperationCapture,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { readRunBudgetFromBindingJson, sameRunBudgetBindingBlock } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { computePostCompactionContextUsage } from '../hostRuntimeHelpers';
import { readFilteredNativeHistoryPage } from '../preWriteCheckpoint';
import { filterRefusalRollbackEntries } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/refusalTurnRollback';
import type { TurnOutcome } from '../types/internalHostState';
import { type ConfiguredOrigin, nativeId, sessionRefusal } from '../types/ownerGuards';
import {
  type Json,
  type PiNativeSessionHistoryInput,
  type PiNativeSessionHistoryResult,
  type PiRunBudgetBindingBlock,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import type { Conversation, ConversationId } from '@earendil-works/pi-durable';
import { join } from 'node:path';
import { access } from 'node:fs/promises';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';
import {
  buildNativeCompactionMethodologyInstructions,
  resolveNativeActiveMethodologyKeepAlive,
} from './methodologyKeepAlive';

export function createSessionHistoryAndCompactionPorts(
  deps: DomainPortsDeps,
): Pick<
  DialogueHostAllPorts,
  | 'cancelNativeOperation'
  | 'readNativeSessionHistory'
  | 'forkNativeSession'
  | 'isProjectNativeActive'
  | 'runNativeSessionCompaction'
> {
  const { actor, assertProject, ensureHost, exactOperationBindingInTx, mutable, now, projectPath } =
    deps.kernel;
  const {
    assertSessionWitness,
    configuredRoleCap,
    enhancedConversationService,
    readSessionWitness,
  } = deps.enhanced;
  const { executeTurn } = deps.turnEngine;
  const { forkNativeSession } = deps.workflow;
  return {
    async cancelNativeOperation(input) {
      assertProject(input.operation.projectPath);
      const operation = Object.freeze({ ...input.operation });
      const host = await ensureHost();
      const root = await host.runtime.adapter.transactionSyncQueued((tx) =>
        exactOperationBindingInTx(host, tx, operation, true),
      );
      // Revoke the proven root before any abort await; every descendant's physical recheck consumes it.
      await host.runtime.authority.cancelAuthorityQueued(
        'conversation',
        root.conversationId,
        (tx) => {
          const current = exactOperationBindingInTx(host, tx, operation, true);
          if (current.conversationId !== root.conversationId)
            return sessionRefusal('native-operation-cancel-map-drift');
        },
      );
      const cancelled = [root.conversationId];
      const rows = await host.runtime.adapter.all<{
        conversation_id: string;
        revisions_json: string;
      }>(
        "SELECT scope_id AS conversation_id,revisions_json FROM closure_pi_authority WHERE scope='conversation' AND project_path=?",
        projectPath,
      );
      let advanced = true;
      while (advanced) {
        advanced = false;
        for (const row of rows) {
          if (cancelled.includes(row.conversation_id)) continue;
          if (row.conversation_id === root.conversationId) continue;
          const revisions = JSON.parse(row.revisions_json) as Record<string, string>;
          if (revisions[OPERATION_ORIGIN_REVISION] === undefined) continue;
          const origin = JSON.parse(revisions[OPERATION_ORIGIN_REVISION]) as ConfiguredOrigin;
          let belongs =
            (origin.kind === 'operation' || origin.kind === 'discussion') &&
            origin.operation.projectPath === operation.projectPath &&
            origin.operation.sessionId === operation.sessionId &&
            origin.operation.originalRequestId === operation.originalRequestId;
          if ((origin.kind === 'operation' || origin.kind === 'discussion') && !belongs) {
            const parents = await host.runtime.adapter.all<{ conversation_id: string }>(
              "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
              projectPath,
              origin.operation.sessionId,
            );
            if (parents.length !== 1)
              return sessionRefusal('native-operation-cancel-member-parent-unsupported');
            belongs = cancelled.includes(parents[0].conversation_id);
          }
          if (origin.kind === 'preparation') {
            belongs =
              origin.witness.conversationId === root.conversationId ||
              cancelled.includes(origin.witness.conversationId);
          }
          if (!belongs) continue;
          await host.runtime.authority.cancelAuthorityQueued(
            'conversation',
            row.conversation_id,
            (tx) => {
              exactOperationBindingInTx(host, tx, operation, true);
              const current = tx.getSync<{
                revisions_json: string;
                actor: string;
                project_path: string;
              }>(
                "SELECT revisions_json,actor,project_path FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
                row.conversation_id,
              );
              if (
                current?.actor !== actor ||
                current.project_path !== projectPath ||
                current.revisions_json !== row.revisions_json
              )
                return sessionRefusal('native-operation-cancel-descendant-drift');
              const bindings = tx.allSync<{ binding_json: string }>(
                'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? ORDER BY rowid DESC LIMIT 129',
                row.conversation_id,
              );
              if (!bindings.length || bindings.length > 128)
                return sessionRefusal('native-operation-cancel-descendant-window-unsupported');
              for (const binding of bindings) {
                const budget = readRunBudgetFromBindingJson(binding.binding_json);
                if (budget.kind !== 'block' || !sameRunBudgetBindingBlock(budget.block, root.block))
                  return sessionRefusal('native-operation-cancel-descendant-domain-mismatch');
              }
            },
          );
          cancelled.push(row.conversation_id);
          advanced = true;
        }
      }
      for (const id of cancelled) {
        const conversation = await host.runtime.harness.conversation(
          nativeId(id) as ConversationId,
          host.context,
        );
        if (conversation !== undefined)
          await conversation.abort(host.context, { background: true });
      }
      return { cancelledConversations: cancelled };
    },
    async readNativeSessionHistory(
      input: PiNativeSessionHistoryInput,
    ): Promise<PiNativeSessionHistoryResult> {
      assertNativeEnhancedHistoryVisible();
      if (input.abort?.aborted) return { status: 'aborted' };
      try {
        assertProject(input.projectPath);
        const limit = input.limit ?? 50;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
          return { status: 'error', error: 'native-session-history-limit-invalid' };
        if (
          mutable.state === undefined &&
          !(await access(
            join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
          ).then(
            () => true,
            () => false,
          ))
        ) {
          return { status: 'error', error: 'native-session-missing' };
        }
        const host = await ensureHost();
        const witness = await readSessionWitness(host, input.sessionId, input.sourceRevisions);
        const conversation = await host.runtime.harness.conversation(
          nativeId(witness.conversationId) as ConversationId,
          host.context,
        );
        if (conversation === undefined)
          return { status: 'error', error: 'native-session-conversation-missing' };
        let cursor: Parameters<Conversation['entries']>[2];
        if (input.cursor !== undefined) {
          let parsed: { conversationId?: unknown; after?: unknown };
          try {
            parsed = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'));
          } catch {
            return { status: 'error', error: 'native-session-history-cursor-invalid' };
          }
          if (
            parsed === null ||
            typeof parsed !== 'object' ||
            parsed.conversationId !== witness.conversationId ||
            typeof parsed.after !== 'number' ||
            !Number.isSafeInteger(parsed.after) ||
            parsed.after < 0
          ) {
            return { status: 'error', error: 'native-session-history-cursor-invalid' };
          }
          cursor = { after: parsed.after };
        }
        const visibility = await (
          await enhancedConversationService(host)
        ).readConversationVisibility(witness.conversationId);
        const filtered = await readFilteredNativeHistoryPage({
          host,
          conversation,
          conversationId: witness.conversationId,
          limit,
          initialCursor: cursor,
          abort: input.abort,
          filterVisibility: (chronological) =>
            filterNativeEnhancedConversationHistory(chronological, visibility),
          filterOmitted: (entries, omittedIds) => filterRefusalRollbackEntries(entries, omittedIds),
        });
        if (filtered.aborted) return { status: 'aborted' };
        await host.runtime.adapter.transactionSyncQueued((tx) =>
          assertSessionWitness(host, tx, input.sessionId, witness),
        );
        const visibleHistory = filtered.entries;
        return {
          status: 'ok',
          sessionId: input.sessionId,
          conversationId: witness.conversationId,
          entries: visibleHistory.map((entry) => ({
            entryId: String(entry.id),
            raw: { ...structuredClone(entry) },
          })),
          ...(filtered.next === undefined
            ? {}
            : {
                nextCursor: Buffer.from(
                  JSON.stringify({
                    conversationId: witness.conversationId,
                    after: filtered.next.after,
                  }),
                ).toString('base64url'),
              }),
        };
      } catch (error) {
        return { status: 'error', error: error instanceof Error ? error.message : String(error) };
      }
    },
    async forkNativeSession(input) {
      return forkNativeSession(input, 'session');
    },
    // MR-3 D5：per-project 激活问询直通 nativeActivation 单源（不依赖 host 执行状态；
    // registry facade / agentIpc 包装 / 测试桩共享同一语义）。
    async isProjectNativeActive(projectPath: string): Promise<boolean> {
      return isProjectNativeActive(projectPath);
    },
    async runNativeSessionCompaction(input) {
      assertProject(input.projectPath);
      if (input.abort.aborted) return { status: 'aborted' };
      if (!input.requestId || input.requestId.length > 4096)
        return { status: 'error', error: 'native-compaction-request-id-invalid' };
      const captured = readNativeOperationCapture(input.capture, projectPath);
      const role = parseNativeConfiguredRole(captured.roles.contextSummary);
      const sourceValidation: unknown = input.validateSource();
      if (sourceValidation instanceof Promise) {
        await sourceValidation;
        return { status: 'error', error: 'native-compaction-source-validator-async-unsupported' };
      }
      const host = await ensureHost();
      // Use the frozen HTTP tuning default through the same trusted bound check as other operation roles.
      const planPreparation = host.gateway.prepareChatgptPlan?.(role.modelRef, input.abort);
      if (planPreparation) {
        try {
          await planPreparation;
        } catch (error) {
          if (input.abort.aborted) return { status: 'aborted' };
          throw error;
        }
        if (input.abort.aborted) return { status: 'aborted' };
      }
      const outputCap = configuredRoleCap(host, role);
      const maps = await host.runtime.adapter.all<{ conversation_id: string }>(
        "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
        projectPath,
        input.sessionId,
      );
      if (maps.length !== 1)
        return { status: 'error', error: 'native-compaction-conversation-unavailable' };
      const conversation = await host.runtime.harness.conversation(
        nativeId(maps[0].conversation_id) as ConversationId,
        host.context,
      );
      if (!conversation)
        return { status: 'error', error: 'native-compaction-conversation-unavailable' };
      const conversationId = String(conversation.id);
      if (host.activeTurns.has(conversationId))
        return { status: 'error', error: 'conversation-busy' };
      const payloadHash = canonicalJsonHash({
        captured,
        instructions: input.instructions ?? null,
        sourceRevisions: input.sourceRevisions ?? {},
      } as unknown as Json);
      const replay = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const prior = tx.getSync<{
          payload_hash: string;
          status: string;
          entry_id: string | null;
          error: string | null;
        }>(
          'SELECT payload_hash,status,entry_id,error FROM closure_pi_manual_compactions WHERE project_path=? AND conversation_id=? AND request_id=?',
          projectPath,
          conversationId,
          input.requestId,
        );
        if (prior) return prior;
        tx.runSync(
          "INSERT INTO closure_pi_manual_compactions (project_path,conversation_id,request_id,payload_hash,status) VALUES (?,?,?,?,'running')",
          projectPath,
          conversationId,
          input.requestId,
          payloadHash,
        );
        return undefined;
      });
      if (replay && replay.payload_hash !== payloadHash)
        return { status: 'error', error: 'native-compaction-request-conflict' };
      if (replay && replay.status !== 'completed')
        return {
          status: 'error',
          error: replay.error ?? 'native-compaction-prior-action-unresolved',
        };
      const budget: PiRunBudgetBindingBlock = {
        version: 1,
        unit: 'total-tokens',
        budgetRef: `run-budget:${conversationId}:${input.requestId}`,
        ceilingTokens: captured.ceilingTokens,
        source: 'ordinary-run-plan',
        sourceRef: captured.planId,
        boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
      };
      const activeMethodologyForCompaction = replay
        ? undefined
        : await resolveNativeActiveMethodologyKeepAlive(host, conversationId, input.sessionId);
      const effectiveCompactionInstructions = activeMethodologyForCompaction
        ? buildNativeCompactionMethodologyInstructions(
            input.instructions,
            activeMethodologyForCompaction,
          )
        : input.instructions;
      const outcome: TurnOutcome = replay
        ? {
            status: 'completed',
            ...(replay.entry_id === null ? {} : { answerEntryId: replay.entry_id }),
          }
        : await executeTurn(host, {
            conversation,
            requestId: input.requestId,
            content: '',
            compaction: { instructions: effectiveCompactionInstructions },
            lane: 'background',
            modelRef: role.modelRef,
            systemPrompt: undefined,
            thinkingLevel: undefined,
            media: undefined,
            history: undefined,
            fallbacks: role.fallbacks,
            stopMarkers: undefined,
            parentConversationId: undefined,
            generation: role.generation,
            maxOutputTokens: outputCap,
            maxRounds: 1,
            ...(role.maxOutputTokens === undefined && role.apiDefaultMaxOutputTokens !== undefined
              ? { apiOnlyOutputCap: true as const }
              : {}),
            permissionMode: 'readonly',
            role: 'contextSummary',
            tools: [],
            executeTool: async () => {
              throw new Error('native-compaction-tool-refused');
            },
            abort: input.abort,
            onEvent: () => undefined,
            operationBudget: budget,
            validateSource: input.validateSource,
            sourceRevisions: {
              ...input.sourceRevisions,
              'closure.maintenance-kind': 'manual-compaction',
              'closure.operation-source-validation': 'required',
            },
          });
      if (!replay)
        await host.runtime.adapter.transactionSyncQueued((tx) =>
          tx.runSync(
            'UPDATE closure_pi_manual_compactions SET status=?,entry_id=?,error=? WHERE project_path=? AND conversation_id=? AND request_id=?',
            outcome.status,
            outcome.answerEntryId ?? null,
            outcome.error ?? null,
            projectPath,
            conversationId,
            input.requestId,
          ),
        );
      if (outcome.status !== 'completed')
        return outcome.status === 'aborted'
          ? { status: 'aborted' }
          : { status: 'error', error: outcome.error ?? 'native-compaction-failed' };
      if (outcome.answerEntryId === undefined)
        return { status: 'completed', changed: false, compactedCount: 0 };
      const provenance = await host.runtime.adapter.get<{ source_entry_ids_json: string }>(
        'SELECT source_entry_ids_json FROM closure_pi_compaction WHERE conversation_id=? AND summary_entry_id=?',
        conversationId,
        outcome.answerEntryId,
      );
      if (!provenance)
        return { status: 'error', error: 'native-compaction-provenance-unavailable' };
      const postUsage = await computePostCompactionContextUsage({
        host,
        conversation,
        conversationId,
        fallbackModelId: role.modelRef.modelId,
        now,
      });
      return {
        status: 'completed',
        changed: true,
        entryId: outcome.answerEntryId,
        compactedCount: (JSON.parse(provenance.source_entry_ids_json) as unknown[]).length,
        ...postUsage,
      } as import('@closure/shared-contracts').PiNativeSessionCompactionResult;
    },
  };
}
