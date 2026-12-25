import { filterNativeEnhancedConversationHistory } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedConversation';
import { finishWorkbenchCheckpointSafely } from '@closure/pi-runtime-host/runtime/piDurable/workbenchCheckpoints';
import {
  type CardRunRow,
  type ProjectHostState,
  REPLAY_EVIDENCE_MAX_PAGES,
  type TurnOutcome,
} from '../types/internalHostState';
import type {
  PiNativeCardRunInput,
  PiNativeCardRunRecord,
  PiNativeUsage,
  ResearchActivityConversationEntry,
} from '@closure/shared-contracts';
import type { AssistantMessage, TextContent, ThinkingContent } from '@earendil-works/pi-ai';
import type { Conversation, ConversationId } from '@earendil-works/pi-durable';
import { createHash, randomUUID } from 'node:crypto';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { HostToolsAndProjection } from '../tools/createToolsAndProjection';
import type { createTurnHelpers } from './turnHelpersAndFollowUp';

export function createCardRunLedgerAndViews(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
  tools: HostToolsAndProjection,
  deps: {
    isHostClosingOrClosed: ReturnType<typeof createTurnHelpers>['isHostClosingOrClosed'];
  },
) {
  const { actor, log, mutable, now, projectPath, workbenchCheckpoints } = kernel;
  const { deferredTurnFinishes, enhancedConversationService } = enhanced;
  const { projectAssistantUsage } = tools;
  const { isHostClosingOrClosed } = deps;
  const finishNativeTurn = async (
    host: ProjectHostState,
    conversationId: string,
    requestId: string,
    status: TurnOutcome['status'],
  ): Promise<boolean> => {
    if (deferredTurnFinishes.get(conversationId) === requestId)
      deferredTurnFinishes.delete(conversationId);
    // 持久执行态轮末不再自动回收回 discussion，直到人类在盾牌下拉手动切回 discussion。
    return finishWorkbenchCheckpointSafely(
      workbenchCheckpoints,
      { conversationId, requestId, status, log },
      () => isHostClosingOrClosed(host),
      () => mutable.runtimeFailed,
    );
  };

  // ── card run 记录（typed command/inputRevision/attempt/ownerEpoch/budget lineage）──

  /** 请求身份的规范投影 → sha256（replay 幂等/冲突判定的 host 侧真值）。 */
  const cardPayloadHashOf = (input: PiNativeCardRunInput): string =>
    createHash('sha256')
      .update(
        JSON.stringify({
          cardId: input.cardId,
          commandId: input.commandId,
          content: input.content,
          inputRevision: input.inputRevision,
          ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
          ...(input.tools !== undefined ? { tools: input.tools } : {}),
          ...(input.modelRef !== undefined ? { modelRef: input.modelRef } : {}),
          ...(input.thinkingLevel !== undefined ? { thinkingLevel: input.thinkingLevel } : {}),
          ...(input.thinkingOverride !== undefined
            ? { thinkingOverride: input.thinkingOverride }
            : {}),
          permissionMode: input.permissionMode,
          ...(input.media !== undefined ? { media: [...input.media] } : {}),
          budgetLineage: input.budgetLineage,
          ...(input.fallbacks !== undefined ? { fallbacks: input.fallbacks } : {}),
        }),
      )
      .digest('hex');

  const loadCardRun = async (
    host: ProjectHostState,
    cardId: string,
    commandId: string,
  ): Promise<CardRunRow | undefined> =>
    host.runtime.adapter.get<CardRunRow>(
      `SELECT run_id, card_id, conversation_id, command_id, input_revision, attempt, owner_epoch, budget_lineage, payload_hash, status, sealed_result_json, native_task_id
       FROM closure_pi_card_runs WHERE card_id = ? AND command_id = ? AND project_path = ?`,
      cardId,
      commandId,
      projectPath,
    );

  const currentCardEpoch = async (host: ProjectHostState, cardId: string): Promise<number> =>
    (
      await host.runtime.adapter.get<{ epoch: number }>(
        `SELECT COALESCE(MAX(owner_epoch), 1) AS epoch FROM closure_pi_card_runs WHERE card_id = ? AND project_path = ?`,
        cardId,
        projectPath,
      )
    )?.epoch ?? 1;

  const recordCardRunRow = async (
    host: ProjectHostState,
    input: PiNativeCardRunInput,
    conversationId: string,
  ): Promise<CardRunRow> => {
    const runId = `pi-card-run-${randomUUID()}`;
    const payloadHash = cardPayloadHashOf(input);
    // epoch 读取与插行同短事务：并发 follow-up 不会双双读到同值；UNIQUE 兜底。
    // D2-I03：每 run/follow-up 单调 +1（首 run = 1，追问 = 2……）——stale owner 的
    // 取消/回执对不齐当前 epoch（cancelCardRuns epoch 门 + 行级 status 守卫）。
    const ownerEpoch = host.runtime.adapter.transactionSync((tx) => {
      const epochRow = tx.getSync<{ epoch: number }>(
        `SELECT COALESCE(MAX(owner_epoch), 0) + 1 AS epoch FROM closure_pi_card_runs WHERE card_id = ? AND project_path = ?`,
        input.cardId,
        projectPath,
      );
      const epoch = epochRow?.epoch ?? 1;
      tx.runSync(
        `INSERT INTO closure_pi_card_runs
           (run_id, card_id, project_path, conversation_id, command_id, request_id, input_revision, attempt, owner_epoch,
            budget_lineage, payload_hash, status, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'running', ?, ?)`,
        runId,
        input.cardId,
        projectPath,
        conversationId,
        input.commandId,
        `card:${input.cardId}:${input.commandId}`,
        input.inputRevision,
        epoch,
        input.budgetLineage,
        payloadHash,
        now(),
        now(),
      );
      return epoch;
    });
    return {
      run_id: runId,
      card_id: input.cardId,
      conversation_id: conversationId,
      command_id: input.commandId,
      input_revision: input.inputRevision,
      attempt: 1,
      owner_epoch: ownerEpoch,
      budget_lineage: input.budgetLineage,
      payload_hash: payloadHash,
      status: 'running',
      sealed_result_json: null,
      native_task_id: null,
    };
  };

  /** 同 command 接纳串行窗（判重/插行/建任务），任务终局等待在锁外。 */
  const withCardCommandLock = async <T>(
    host: ProjectHostState,
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const prior = host.cardRunCommandLocks.get(key) ?? Promise.resolve();
    const next = prior.then(fn, fn);
    host.cardRunCommandLocks.set(
      key,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  };

  /**
   * D2-I03：lineage 累计模型用量——直接汇总本卡 conversation 已 settle 物理请求的
   * attempts 台账（唯一预算权威，无第二账本）。follow-up 复用同 conversation =
   * 累计不重置。
   */
  const cumulativeCardUsage = (
    host: ProjectHostState,
    conversationId: string,
  ): PiNativeUsage | undefined => {
    const rows = host.runtime.adapter.transactionSync((tx) =>
      tx.allSync<{ usage_json: string | null }>(
        `SELECT usage_json FROM closure_pi_attempts
         WHERE conversation_id = ? AND status != 'denied'`,
        conversationId,
      ),
    );
    if (rows.length === 0) return undefined;
    const fields = {
      promptTokens: 'input',
      completionTokens: 'output',
      totalTokens: 'totalTokens',
      thinkingTokens: 'reasoning',
      cacheReadTokens: 'cacheRead',
      cacheWriteTokens: 'cacheWrite',
    } as const;
    const sum: PiNativeUsage = {};
    for (const [publicField, storedField] of Object.entries(fields)) {
      let total = 0;
      let complete = true;
      for (const row of rows) {
        try {
          const value = JSON.parse(row.usage_json ?? '')[storedField];
          if (!Number.isSafeInteger(value) || value < 0) {
            complete = false;
            break;
          }
          total += value;
        } catch {
          complete = false;
          break;
        }
      }
      if (complete) (sum as Record<string, number>)[publicField] = total;
    }
    return Object.keys(sum).length ? sum : undefined;
  };

  const cardRunRecordOf = (host: ProjectHostState, row: CardRunRow): PiNativeCardRunRecord => ({
    runId: row.run_id,
    cardId: row.card_id,
    commandId: row.command_id,
    conversationId: row.conversation_id,
    inputRevision: row.input_revision,
    attempt: row.attempt,
    ownerEpoch: row.owner_epoch,
    budgetLineage: row.budget_lineage,
    status: row.status,
    ...(row.native_task_id !== null ? { nativeTaskId: row.native_task_id } : {}),
    ...{
      cumulativeUsage:
        row.conversation_id !== '0' ? cumulativeCardUsage(host, row.conversation_id) : undefined,
    },
    ...(row.sealed_result_json !== null
      ? { sealedResult: JSON.parse(row.sealed_result_json) as Record<string, unknown> }
      : {}),
  });

  /**
   * replay/恢复窗的 durable 证据重构：从 native entry 原文提取 assistant 文本 +
   * stopReason + usage（派生只读）。D5 修正 A4：fresh-process 同 id 同载荷重放的
   * usage/finishReason 自已提交 entry 回读（native entry 是权威原文）；真不可得
   * 字段保持缺席（unknown，不虚构）。
   */
  const readAssistantEntryEvidence = async (
    host: ProjectHostState,
    conversationId: string,
    entryId: string,
  ): Promise<{
    text: string;
    reasoning?: string;
    reasoningSignature?: string;
    stopReason: string | undefined;
    usage: PiNativeUsage | undefined;
  }> => {
    const conversation = await host.runtime.harness.conversation(
      Number(conversationId) as ConversationId,
      host.context,
    );
    if (conversation === undefined) return { text: '', stopReason: undefined, usage: undefined };
    // CR-40（Closure review blind#4/edge#2）：单页 50 条窗口外的 answer entry 曾被静默
    // 读成空内容并按 replay 成功上报。改为 cursor 分页有界回读（新→旧），耗尽仍未见 =
    // typed throw（响亮失败，绝不静默空回放）；找不到 model 面（display/bookkeeping）
    // 仍按既有语义返回空文本。
    let cursor: Parameters<Conversation['entries']>[2] = undefined;
    for (let page = 0; page < REPLAY_EVIDENCE_MAX_PAGES; page++) {
      const result = await conversation.entries({}, 50, cursor, host.context);
      for (const entry of result.items) {
        if (String(entry.id) !== entryId) continue;
        const message = entry.model?.[0] as AssistantMessage | undefined;
        if (message === undefined) return { text: '', stopReason: undefined, usage: undefined };
        const thinking = message.content.filter(
          (part): part is ThinkingContent => part.type === 'thinking',
        );
        const signatures = new Set(
          thinking.flatMap((part) => (part.thinkingSignature ? [part.thinkingSignature] : [])),
        );
        return {
          text: message.content
            .map((part) => (part.type === 'text' ? (part as TextContent).text : ''))
            .join(''),
          ...(thinking.length > 0
            ? { reasoning: thinking.map((part) => part.thinking).join('\n\n') }
            : {}),
          ...(signatures.size === 1 ? { reasoningSignature: [...signatures][0] } : {}),
          stopReason: message.stopReason,
          usage: projectAssistantUsage(message),
        };
      }
      if (result.next === undefined) break;
      cursor = result.next;
    }
    throw new Error(
      `pi host: assistant entry ${entryId} not found within ${REPLAY_EVIDENCE_MAX_PAGES} pages of conversation ${conversationId} (replay evidence must resolve or fail loudly, never replay empty)`,
    );
  };

  /** replay/恢复窗的内容重构：从 native entry 原文提取 assistant 文本（派生只读）。 */
  const readAssistantEntryText = async (
    host: ProjectHostState,
    conversationId: string,
    entryId: string,
  ): Promise<string> => {
    const evidence = await readAssistantEntryEvidence(host, conversationId, entryId);
    return evidence.text;
  };

  /** 活动卡会话只读视图投影（升序、role 原值透传、atMs 恒 0、跳过无 model 条目）。 */
  const readConversationEntriesView = async (
    host: ProjectHostState,
    conversationId: string,
    limit: number,
  ): Promise<ResearchActivityConversationEntry[]> => {
    const conversation = await host.runtime.harness.conversation(
      Number(conversationId) as ConversationId,
      host.context,
    );
    if (conversation === undefined) return [];
    const page = await conversation.entries(
      {},
      Math.max(1, Math.min(limit, 50)),
      undefined,
      host.context,
    );
    const entries: ResearchActivityConversationEntry[] = [];
    const visibility = await (await enhancedConversationService(host)).readConversationVisibility(
      conversationId,
    );
    for (const entry of filterNativeEnhancedConversationHistory(
      [...page.items].reverse(),
      visibility,
    )) {
      const message = entry.model?.[0] as
        | { readonly role?: unknown; readonly content?: unknown }
        | undefined;
      if (message === undefined || typeof message.role !== 'string') continue;
      // content 两种真实形态：对话轮 = parts 数组；活动卡跑提示 = 纯文本 string
      // （runResearchCard 直接以文本提交）。string 整体即用户文本；其余形态空串
      // （不伪造历史）。投影对两者都机械处理，任一形态不得抛错逃逸只读视图。
      const content = message.content;
      const text =
        typeof content === 'string'
          ? content
          : (Array.isArray(content) ? content : [])
              .map((part) => {
                const typed = part as { readonly type?: unknown; readonly text?: unknown };
                return typed.type === 'text' && typeof typed.text === 'string' ? typed.text : '';
              })
              .join('');
      entries.push({ entryId: String(entry.id), role: message.role, text, atMs: 0 });
    }
    return entries;
  };

  const finishCardRun = (
    host: ProjectHostState,
    runId: string,
    status: 'completed' | 'aborted' | 'failed',
  ): void => {
    host.runtime.adapter.transactionSync((tx) => {
      tx.runSync(
        `UPDATE closure_pi_card_runs SET status = ?, updated_at_ms = ? WHERE run_id = ? AND status = 'running'`,
        status,
        now(),
        runId,
      );
    });
  };
  return {
    finishNativeTurn,
    cardPayloadHashOf,
    loadCardRun,
    currentCardEpoch,
    recordCardRunRow,
    withCardCommandLock,
    cardRunRecordOf,
    readAssistantEntryEvidence,
    readAssistantEntryText,
    readConversationEntriesView,
    finishCardRun,
  };
}
