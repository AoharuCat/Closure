import { isClosurePiRuntimeAdapterClosed } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { bindNativeEnhancedBudget } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedBudget';
import type { NativeConfiguredRole } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  readRunBudgetFromBindingJson,
  RUN_BUDGET_DOMAIN_SCAN_LIMIT,
  scanConversationRunBudgetDomains,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { REFUSAL_ROLLBACK_OMIT_KIND } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/refusalTurnRollback';
import {
  type NativeTurnControls,
  type ProjectHostState,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import type { ConfiguredOrigin } from '../types/ownerGuards';
import type {
  GenerateFallbackEntry,
  ModelRef,
  PiNativeGenerationControls,
  PiNativeHistoryMessage,
  PiNativeLiveToolOccurrence,
  PiNativeOneShotInput,
  PiNativeThinkingLevel,
  PiNativeThinkingOverride,
  PiNativeToolExecute,
  PiNativeToolSpec,
  PiNativeTurnEvent,
  PiNativeTurnInput,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai';
import {
  type ContextEdit,
  type Conversation,
  type EntryId,
  InboxDoc,
  LiveDoc,
} from '@earendil-works/pi-durable';
import { createHash } from 'node:crypto';
import type { HostKernel } from '../kernel/kernelSessionMappings';

export type ExecuteTurnInput = {
  conversation: Conversation;
  lane: 'dialogue' | 'background';
  modelRef: ModelRef;
  systemPrompt: string | undefined;
  thinkingLevel: PiNativeThinkingLevel | undefined;
  thinkingOverride?: PiNativeThinkingOverride;
  tools: readonly PiNativeToolSpec[];
  toolCandidates?: readonly PiNativeToolSpec[];
  resolveTools?: PiNativeTurnInput['resolveTools'];
  permissionMode: string;
  role: string | undefined;
  media: readonly string[] | undefined;
  requestId: string;
  followUpOfRequestId?: string;
  content: UserMessage['content'];
  recoveredAuthorQuestion?: PiNativeTurnInput['recoveredAuthorQuestion'];
  history: readonly PiNativeHistoryMessage[] | undefined;
  sourceRevisions: Record<string, string> | undefined;
  fallbacks: readonly GenerateFallbackEntry[] | undefined;
  /** MR-3 D3：宿主侧 stop markers（循环适配车道；缺省无 markers = 现行语义）。 */
  stopMarkers: readonly string[] | undefined;
  /** MR-3 D3-B01：本轮轮数上限（缺省无——本提交不设宿主轮上限）。 */
  maxRounds: number | undefined;
  toolErrorPolicy?: PiNativeTurnInput['toolErrorPolicy'];
  /** MR-3 D5: per-call output token cap (enters canonical assignment + provider wire). */
  maxOutputTokens?: number | undefined;
  /** Minted only by main's operationCalls; an HTTP tuning default is not a CLI hard control. */
  apiOnlyOutputCap?: true;
  apiOnlyGenerationKeys?: NativeConfiguredRole['apiOnlyGenerationKeys'];
  cliVisibleRoundsCap?: number;
  jsonCompletionAllowance?: PiNativeOneShotInput['jsonCompletionAllowance'];
  markdownOutputAllocation?: PiNativeOneShotInput['markdownOutputAllocation'];
  generation?: PiNativeGenerationControls;
  /** child 车道：父 native conversation id（父权威行 cancelled = 本轮物理请求拒）。 */
  parentConversationId: string | undefined;
  exactOneShotOrigin?: {
    readonly sessionId: string;
    readonly originalRequestId: string;
    readonly conversationId: string;
    readonly toolOccurrence?: PiNativeLiveToolOccurrence;
    readonly configuredRoleWitness?: true;
  };
  operationBudget?: PiRunBudgetBindingBlock;
  configuredOrigin?: ConfiguredOrigin;
  validateSource?: () => void | Promise<void>;
  onOperationBound?: () => Promise<void>;
  /**
   * D5 run-budget：ordinary originating-run plan 引用（仅 planId；trusted host
   * runBudgetPlans store 解析 cap——renderer/caller 数值不是权威）。缺省无声明。
   */
  runPlan?: { readonly planId: string } | undefined;
  abort: AbortSignal;
  onEvent: (event: PiNativeTurnEvent) => void;
  executeTool: PiNativeToolExecute;
  externalMode?: PiNativeTurnInput['externalMode'];
  externalSessionId?: string;
  cliImplicitOneShotRounds?: true;
  /** Only the opaque-capture maintenance port selects the stock native producer. */
  compaction?: { instructions?: string };
};

export function createTurnHelpers(kernel: HostKernel) {
  const { actor, mutable, options, projectPath, readNativeParentsInTx } = kernel;
  const isHostClosingOrClosed = (host: ProjectHostState): boolean =>
    !mutable.runtimeFailed &&
    Boolean(mutable.closing || host.closed || isClosurePiRuntimeAdapterClosed(host.runtime));
  const turnAssignmentHash = (
    input: {
      lane: 'dialogue' | 'background';
      modelRef: ModelRef;
      systemPrompt: string | undefined;
      thinkingLevel: PiNativeThinkingLevel | undefined;
      thinkingOverride?: PiNativeThinkingOverride;
      tools: readonly PiNativeToolSpec[];
      toolCandidates?: readonly PiNativeToolSpec[];
      resolveTools?: PiNativeTurnInput['resolveTools'];
      permissionMode: string;
      role: string | undefined;
      media: readonly string[] | undefined;
      requestId: string;
      followUpOfRequestId?: string;
      content: UserMessage['content'];
      recoveredAuthorQuestion?: PiNativeTurnInput['recoveredAuthorQuestion'];
      history: readonly PiNativeHistoryMessage[] | undefined;
      sourceRevisions: Record<string, string> | undefined;
      fallbacks: readonly GenerateFallbackEntry[] | undefined;
      /** MR-3 D3-B01：本轮轮数上限——赋格一部分（同 requestId 异上限 = assignment conflict）。 */
      maxRounds: number | undefined;
      toolErrorPolicy?: PiNativeTurnInput['toolErrorPolicy'];
      /** MR-3 D5（root 修正 A5）：调用方输出 token 上限——赋格一部分（同 requestId 异上限 = conflict）。 */
      maxOutputTokens?: number | undefined;
      generation?: PiNativeGenerationControls;
      jsonCompletionAllowance?: PiNativeOneShotInput['jsonCompletionAllowance'];
      markdownOutputAllocation?: PiNativeOneShotInput['markdownOutputAllocation'];
      externalMode?: 'text-only' | 'closure-tools';
      /** D5 run-budget: frozen resolved block (assignment part; changed cap cannot reseed). */
      runBudget?: PiRunBudgetBindingBlock | undefined;
    },
    legacyAccounting = false,
  ): string =>
    createHash('sha256')
      .update(
        JSON.stringify({
          lane: input.lane,
          ...(input.externalMode === undefined ? {} : { externalMode: input.externalMode }),
          requestId: input.requestId,
          ...(input.followUpOfRequestId === undefined
            ? {}
            : { followUpOfRequestId: input.followUpOfRequestId }),
          content: input.content,
          ...(input.recoveredAuthorQuestion === undefined
            ? {}
            : { recoveredAuthorQuestion: input.recoveredAuthorQuestion }),
          modelRef: input.modelRef,
          ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
          ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
          ...(input.thinkingOverride !== undefined
            ? { thinkingOverride: input.thinkingOverride }
            : {}),
          tools: input.tools,
          ...(input.toolCandidates === undefined ? {} : { toolCandidates: input.toolCandidates }),
          ...(input.resolveTools === undefined ? {} : { dynamicTools: true }),
          permissionMode: input.permissionMode,
          ...(input.role !== undefined ? { role: input.role } : {}),
          ...(input.media !== undefined ? { media: [...input.media] } : {}),
          ...(input.history !== undefined ? { history: input.history } : {}),
          ...(input.sourceRevisions !== undefined
            ? { sourceRevisions: input.sourceRevisions }
            : {}),
          ...(input.fallbacks !== undefined ? { fallbacks: input.fallbacks } : {}),
          ...(legacyAccounting && input.maxRounds !== undefined
            ? { maxRounds: input.maxRounds }
            : {}),
          ...(input.toolErrorPolicy === undefined
            ? {}
            : { toolErrorPolicy: input.toolErrorPolicy }),
          ...(input.maxOutputTokens !== undefined
            ? { maxOutputTokens: input.maxOutputTokens }
            : {}),
          ...(input.generation !== undefined ? { generation: input.generation } : {}),
          ...(input.jsonCompletionAllowance === undefined
            ? {}
            : { jsonCompletionAllowance: input.jsonCompletionAllowance }),
          ...(input.markdownOutputAllocation === undefined
            ? {}
            : { markdownOutputAllocation: input.markdownOutputAllocation }),
          ...(legacyAccounting && input.runBudget !== undefined
            ? { runBudget: input.runBudget }
            : {}),
        }),
      )
      .digest('hex');
  const resolveTurnRunBudget = async (
    host: ProjectHostState,
    conversationId: string,
    requestId: string,
    parentConversationId: string | undefined,
    declaredPlan: { readonly planId: string } | undefined,
    maxOutputTokens: number | undefined,
  ): Promise<{
    block?: PiRunBudgetBindingBlock;
    error?: string;
    ownDurable?: PiRunBudgetBindingBlock;
  }> => {
    // Accounting follows the exact request/current parent, never arbitrary old
    // conversation holds. Missing/corrupt observations do not veto new work.
    const ownRow = await host.runtime.adapter.get<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      conversationId,
      requestId,
    );
    const own = readRunBudgetFromBindingJson(ownRow?.binding_json);
    if (own.kind === 'block') return { block: own.block, ownDurable: own.block };
    if (parentConversationId !== undefined) {
      const active = host.activeRunBudget.get(parentConversationId);
      if (active !== undefined) return active === null ? {} : { block: active };
      const parent = host.runtime.authority.adjudicateMirror('conversation', parentConversationId, {
        actor,
        expectedProjectPath: projectPath,
      });
      if (!parent.ok) return { error: `native-parent-${parent.code}` };
      const controls = JSON.parse(
        parent.binding.revisions[TURN_CONTROLS_REVISION] ?? 'null',
      ) as NativeTurnControls | null;
      const row = controls?.originRequestId
        ? await host.runtime.adapter.get<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            parentConversationId,
            controls.originRequestId,
          )
        : undefined;
      const read = readRunBudgetFromBindingJson(row?.binding_json);
      return read.kind === 'block' ? { block: read.block } : {};
    }
    const plan =
      declaredPlan === undefined ? undefined : options.runBudgetPlans?.resolve(declaredPlan.planId);
    const ceiling = plan?.ceilingTokens;
    if (ceiling === undefined || !Number.isSafeInteger(ceiling) || ceiling <= 0) {
      const rows = await host.runtime.adapter.all<{ binding_json: string }>(
        `SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? ORDER BY rowid DESC LIMIT ${RUN_BUDGET_DOMAIN_SCAN_LIMIT + 1}`,
        conversationId,
      );
      const history = scanConversationRunBudgetDomains(
        rows.map((row) => row.binding_json),
        RUN_BUDGET_DOMAIN_SCAN_LIMIT,
      );
      // Incomplete/ambiguous accounting stays unknown; it does not become a
      // guessed current domain or a reason to refuse generation.
      return history.kind === 'single' ? { block: history.block } : {};
    }
    const budgetRef = `run-budget:${conversationId}:${requestId}`;
    const multiUnit =
      plan?.multiUnitLimits === undefined
        ? undefined
        : await host.runtime.adapter.transactionSyncQueued((tx) => {
            const authority = tx.getSync<{ cancel_generation: number; cancelled: number }>(
              "SELECT cancel_generation,cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
              conversationId,
            );
            if (authority?.cancelled) throw new Error('native-budget-original-cancelled');
            return bindNativeEnhancedBudget(plan?.multiUnitLimits, {
              rootOperationId: budgetRef,
              operationId: budgetRef,
              cancelGeneration: authority?.cancel_generation ?? 0,
            });
          });
    return {
      block: {
        budgetRef,
        version: 1,
        unit: 'total-tokens',
        ceilingTokens: ceiling,
        source: 'ordinary-run-plan',
        sourceRef: declaredPlan!.planId,
        boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
        ...(multiUnit ? { multiUnit } : {}),
        ...(maxOutputTokens === undefined ? {} : { outputCapTokens: maxOutputTokens }),
      },
    };
  };
  const hasVisibleAssistantOutput = (message: AssistantMessage | undefined): boolean => {
    if (message === undefined || message.role !== 'assistant' || !Array.isArray(message.content))
      return false;
    return message.content.some((part) => {
      if (part.type === 'toolCall') return true;
      if (part.type === 'text') return part.text.trim().length > 0;
      if (part.type === 'thinking') return part.thinking.trim().length > 0;
      return false;
    });
  };

  /** Append-only ContextEdit omitting trailing zero-output unanswered pi.user entries. */
  const omitTrailingUnansweredUserInputs = async (
    host: ProjectHostState,
    conversation: Conversation,
    conversationId: string,
    supersededByRequestId: string,
  ): Promise<void> => {
    if (
      host.runtime.services.isLatched() ||
      host.runtime.services.isUnknownPresent(conversationId) ||
      host.runtime.services.isAuthorWaiting(conversationId) !== undefined
    ) {
      return;
    }
    // Fast-path synchronous read (zero async SQLite queue contention for parallel child turns):
    // only inspect context when this conversation's latest input submission actually ended unanswered.
    const latestInputSub = host.runtime.adapter.querySync<{ status: string | null }>(
      `SELECT json_extract(record, '$.status') AS status
       FROM submissions
       WHERE conversation_id = ? AND json_extract(record, '$.type') = 'input'
       ORDER BY id DESC LIMIT 1`,
      Number(conversationId),
    )[0];
    if (latestInputSub?.status !== 'unanswered') return;

    const [live, inbox] = await Promise.all([
      host.runtime.harness.snapshot(LiveDoc, conversation.id, host.context),
      host.runtime.harness.snapshot(InboxDoc, conversation.id, host.context),
    ]);
    if (live?.run !== undefined || (inbox?.items.length ?? 0) > 0) return;

    const view = await conversation.context(host.context);
    const trailingUsers: { id: EntryId }[] = [];
    for (let i = view.entries.length - 1; i >= 0; i -= 1) {
      const entry = view.entries[i]!;
      const contributed = view.contributions[i] ?? [];
      if (
        entry.kind === 'pi.system' ||
        entry.kind === 'closure.aborted-input-omit' ||
        entry.kind === REFUSAL_ROLLBACK_OMIT_KIND
      )
        continue;
      if (entry.kind === 'pi.assistant') {
        if (contributed.length > 0) break;
        const message = entry.model?.[0] as AssistantMessage | undefined;
        if (hasVisibleAssistantOutput(message)) break;
        continue;
      }
      if (entry.kind === 'pi.user') {
        if (contributed.length === 0) continue;
        if (String(entry.conversationId) !== conversationId) break;
        trailingUsers.push({ id: entry.id });
        continue;
      }
      if (
        contributed.length > 0 ||
        entry.kind === 'pi.tool-result' ||
        entry.kind === 'pi.compaction' ||
        entry.kind === 'pi.reset'
      ) {
        break;
      }
    }
    if (trailingUsers.length === 0) return;

    const targetIds = trailingUsers.map((entry) => Number(entry.id));
    const placeholders = targetIds.map(() => '?').join(', ');
    const subRows = await host.runtime.adapter.all<{ record: string }>(
      `SELECT record FROM submissions WHERE conversation_id = ? AND json_extract(record, '$.entry') IN (${placeholders})`,
      Number(conversationId),
      ...targetIds,
    );
    const byEntryId = new Map<number, Record<string, unknown>>();
    for (const row of subRows) {
      try {
        const parsed = JSON.parse(row.record) as Record<string, unknown>;
        if (typeof parsed.entry === 'number' && Number.isSafeInteger(parsed.entry)) {
          byEntryId.set(parsed.entry, parsed);
        }
      } catch {
        // Ignore malformed rows; fail closed (do not omit unverified entries).
      }
    }

    const edits: ContextEdit[] = [];
    const omitted: { entryId: number; submissionId: number; reason: string }[] = [];
    for (const entry of trailingUsers) {
      const numericId = Number(entry.id);
      const sub = byEntryId.get(numericId);
      if (
        !sub ||
        sub.type !== 'input' ||
        sub.status !== 'unanswered' ||
        Number(sub.entry) !== numericId ||
        typeof sub.id !== 'number'
      ) {
        break;
      }
      edits.push({ target: entry.id, action: 'omit' });
      omitted.push({
        entryId: numericId,
        submissionId: sub.id,
        reason: typeof sub.reason === 'string' ? sub.reason : 'unanswered',
      });
    }
    if (edits.length === 0) return;

    edits.reverse();
    omitted.reverse();
    await conversation.submit(
      {
        type: 'write',
        entry: {
          kind: 'closure.aborted-input-omit',
          data: {
            version: 1,
            omitted,
            supersededByRequestId,
          },
          edits,
        },
      },
      host.context,
    );
  };
  return {
    isHostClosingOrClosed,
    turnAssignmentHash,
    resolveTurnRunBudget,
    omitTrailingUnansweredUserInputs,
  };
}
