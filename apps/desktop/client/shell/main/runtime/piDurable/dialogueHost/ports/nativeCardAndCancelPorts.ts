import { runWithoutRunPhaseObserver } from '@closure/shell-core/model/runPhaseContext';
import * as localOnlyAdapters from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyAdapters';
import type { CardRunRow, TurnOutcome } from '../types/internalHostState';
import type {
  ModelRef,
  PiNativeCardCancelInput,
  PiNativeCardCancelResult,
  PiNativeCardRunInput,
  PiNativeCardRunResult,
  PiNativeToolExecute,
  PiNativeTurnEvent,
} from '@closure/shared-contracts';
import type { ConversationId, SettledTask, TaskId } from '@earendil-works/pi-durable';
import { randomUUID } from 'node:crypto';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';

export function createNativeCardAndCancelPorts(
  deps: DomainPortsDeps,
): Pick<
  DialogueHostAllPorts,
  'runNativeCard' | 'sealCardRun' | 'cancelCardRuns' | 'cancelNativeRun'
> {
  const { assertProject, cardRunTask, ensureHost, now, projectPath, resolveConversation } =
    deps.kernel;
  const {
    cardPayloadHashOf,
    cardRunRecordOf,
    currentCardEpoch,
    executeTurn,
    finishCardRun,
    loadCardRun,
    readAssistantEntryText,
    recordCardRunRow,
    withCardCommandLock,
  } = deps.turnEngine;
  return {
    async runNativeCard(
      input: PiNativeCardRunInput,
      executeTool: PiNativeToolExecute,
    ): Promise<PiNativeCardRunResult> {
      input = localOnlyAdapters.nativeInputForProject(input, 'native-card');
      assertProject(input.projectPath);
      const host = await ensureHost();
      if (input.modelRef === undefined) {
        const failed = await loadCardRun(host, input.cardId, input.commandId);
        return {
          status: 'error',
          run:
            failed !== undefined
              ? cardRunRecordOf(host, failed)
              : cardRunRecordOf(host, {
                  run_id: `pi-card-run-${randomUUID()}`,
                  card_id: input.cardId,
                  conversation_id: '0',
                  command_id: input.commandId,
                  input_revision: input.inputRevision,
                  attempt: 1,
                  owner_epoch: 1,
                  budget_lineage: input.budgetLineage,
                  payload_hash: cardPayloadHashOf(input),
                  status: 'failed',
                  sealed_result_json: null,
                  native_task_id: null,
                }),
          error: 'model-unconfigured',
        };
      }
      const conversation = await resolveConversation(host, 'card', input.cardId);
      const conversationId = String(conversation.id);
      const modelRef: ModelRef = input.modelRef;
      // 内容投影：注册执行器的首个调用累积；锁内排队后的重放调用为空数组 →
      // 终稿内容从 native entry 原文重构（readAssistantEntryText）。
      const events: PiNativeTurnEvent[] = [];

      // 同 command 重放语义：host 行 UNIQUE (card_id, command_id) 回答“哪个 run”；
      // 全载荷幂等/冲突在行侧 payload_hash 判定（running 与终态一致——D2-I02/D-E04），
      // 输入内容的 native D-PORT-02 admission 同事务兜底。追问必须新
      // commandId/inputRevision（E-D04/D-FR-06）。接纳全程按 command 串行
      //（D2-I03 command lock）：行写入→任务创建→id 回填窗内的并发同 command 重放
      // 排队后按已落真值判定，不产生第二枚任务。
      type CardAdmission =
        | { kind: 'task'; taskId: string; run: CardRunRow; registeredExecutor: boolean }
        | { kind: 'result'; result: PiNativeCardRunResult };
      const admitted = await withCardCommandLock(
        host,
        `${input.cardId}\u0000${input.commandId}`,
        async (): Promise<CardAdmission> => {
          const existing = await loadCardRun(host, input.cardId, input.commandId);
          if (existing !== undefined && existing.status !== 'running') {
            if (existing.payload_hash !== cardPayloadHashOf(input)) {
              return {
                kind: 'result',
                result: {
                  status: 'error',
                  run: cardRunRecordOf(host, existing),
                  error: `card command ${input.commandId} payload conflict with recorded run; use a new commandId/inputRevision`,
                },
              };
            }
            // 同 command 同载荷重放（completed + sealed）：幂等返回封存内容，零新 generation
            //（E-D04 same-key-same-payload 复用——sealed 不可变即重放真值）。未 seal /
            // aborted / failed 的重放 = 类型化错误（追问走新 commandId/inputRevision——E-D18
            // serial follow-up 域合同；重试诉求由调用方显式新 command 表达）。
            if (existing.status === 'completed' && existing.sealed_result_json !== null) {
              try {
                const sealed = JSON.parse(existing.sealed_result_json) as Record<string, unknown>;
                if (typeof sealed.content === 'string') {
                  return {
                    kind: 'result',
                    result: {
                      status: 'completed',
                      run: cardRunRecordOf(host, existing),
                      content: sealed.content,
                    },
                  };
                }
              } catch {
                // sealed JSON 损坏 → 落类型化错误路径（不伪造内容）。
              }
            }
            return {
              kind: 'result',
              result: {
                status: 'error',
                run: cardRunRecordOf(host, existing),
                error: `card command ${input.commandId} already ${existing.status}; follow-ups need a new commandId/inputRevision`,
              },
            };
          }
          if (existing !== undefined && existing.payload_hash !== cardPayloadHashOf(input)) {
            // 在途行的异载荷重放：同样 typed conflict（不进任务、不触碰在途执行）。
            return {
              kind: 'result',
              result: {
                status: 'error',
                run: cardRunRecordOf(host, existing),
                error: `card command ${input.commandId} payload conflict with recorded run; use a new commandId/inputRevision`,
              },
            };
          }
          const run = existing ?? (await recordCardRunRow(host, input, conversationId));

          // ── D2-I03：真实 native coordinator task 绑定（conversation 保持 ownerless）──
          if (run.native_task_id !== null) {
            return { kind: 'task', taskId: run.native_task_id, run, registeredExecutor: false };
          }
          host.cardRunExecutors.set(
            `run:${run.run_id}`,
            async (): Promise<TurnOutcome> =>
              runWithoutRunPhaseObserver(() =>
                executeTurn(host, {
                  conversation,
                  lane: 'background',
                  modelRef,
                  systemPrompt: input.systemPrompt,
                  thinkingLevel: input.thinkingLevel,
                  ...(input.thinkingOverride === undefined
                    ? {}
                    : { thinkingOverride: input.thinkingOverride }),
                  tools: input.tools,
                  permissionMode: input.permissionMode,
                  role: undefined,
                  media: input.media,
                  requestId: `card:${input.cardId}:${input.commandId}`,
                  content: input.content,
                  externalSessionId: input.cardId,
                  history: undefined,
                  sourceRevisions: input.sourceRevisions,
                  fallbacks: input.fallbacks,
                  stopMarkers: undefined,
                  maxRounds: undefined,
                  parentConversationId: undefined,
                  abort: input.abort,
                  onEvent: (event) => {
                    events.push(event);
                    if (event.kind === 'assistant' && input.onEvent !== undefined)
                      input.onEvent(event);
                  },
                  executeTool,
                }),
              ),
          );
          const taskId = await conversation.commit(
            (tx) =>
              tx.createTask(
                cardRunTask,
                {
                  runId: run.run_id,
                  cardId: input.cardId,
                  commandId: input.commandId,
                  conversationId,
                },
                {
                  ownership: { kind: 'conversation' },
                  conversationId: conversation.id,
                  background: true,
                },
              ),
            host.context,
          );
          host.runtime.adapter.transactionSync((tx) => {
            tx.runSync(
              `UPDATE closure_pi_card_runs SET native_task_id = ?, updated_at_ms = ?
               WHERE run_id = ? AND native_task_id IS NULL`,
              String(taskId),
              now(),
              run.run_id,
            );
          });
          return {
            kind: 'task',
            taskId: String(taskId),
            run: { ...run, native_task_id: String(taskId) },
            registeredExecutor: true,
          };
        },
      );
      if (admitted.kind === 'result') return admitted.result;
      const { taskId: admittedTaskId, run, registeredExecutor } = admitted;
      const executorKey = `run:${run.run_id}`;
      try {
        let settledTask: SettledTask<TurnOutcome>;
        try {
          settledTask = await host.runtime.harness.waitForTask(
            Number(admittedTaskId) as unknown as TaskId<TurnOutcome>,
            host.context,
          );
        } catch (error) {
          // 等待失败（context 取消/close 窗）：行保持 running（在途真相未知），由
          // 重开 sweep / 任务恢复收口——不在此伪造终态。
          return {
            status: 'error',
            run: cardRunRecordOf(host, { ...run, native_task_id: admittedTaskId }),
            error: `card run wait failed: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
        const outcome = settledTask.state.outcome;
        if (outcome.status === 'completed') {
          finishCardRun(host, run.run_id, 'completed');
          // 内容优先取本轮事件投影；replay/恢复窗调用从 native entry 原文重构。
          const finalEvent = [...events].reverse().find((event) => event.kind === 'assistant');
          const content =
            finalEvent !== undefined && finalEvent.kind === 'assistant'
              ? finalEvent.text
              : outcome.result.answerEntryId !== undefined
                ? await readAssistantEntryText(host, conversationId, outcome.result.answerEntryId)
                : '';
          const fresh = await loadCardRun(host, input.cardId, input.commandId);
          return {
            status: 'completed',
            run: cardRunRecordOf(
              host,
              fresh ?? { ...run, status: 'completed', native_task_id: admittedTaskId },
            ),
            content,
          };
        }
        if (outcome.status === 'aborted') {
          finishCardRun(host, run.run_id, 'aborted');
          // 返回记录读 durable 真值：cancelCardRuns 可能已先把行标 'aborted'（finish
          // 的 running 守卫让本地 failed/aborted 落 0 行）——陈旧本地标签不得回传
          //（D2 card leaf 证据：cancel 窗 in-flight 返回 'failed' vs 行 'aborted'）。
          const fresh = await loadCardRun(host, input.cardId, input.commandId);
          return {
            status: 'aborted',
            run: cardRunRecordOf(
              host,
              fresh ?? { ...run, status: 'aborted', native_task_id: admittedTaskId },
            ),
          };
        }
        finishCardRun(host, run.run_id, 'failed');
        const fresh = await loadCardRun(host, input.cardId, input.commandId);
        return {
          status: 'error',
          run: cardRunRecordOf(
            host,
            fresh ?? { ...run, status: 'failed', native_task_id: admittedTaskId },
          ),
          error:
            outcome.status === 'failed' || outcome.status === 'faulted'
              ? (outcome.error.message ?? `card run ${outcome.status}`)
              : `card run ${outcome.status}${outcome.reason !== undefined ? `: ${outcome.reason}` : ''}`,
        };
      } finally {
        if (registeredExecutor) host.cardRunExecutors.delete(executorKey);
      }
    },

    async sealCardRun(
      projectPathArg: string,
      runId: string,
      sealed: Record<string, unknown>,
    ): Promise<boolean> {
      assertProject(projectPathArg);
      const host = await ensureHost();
      // sealed 结果不可变：只在 completed 且未 seal 时写入一次（幂等重放返回 false）。
      const result = host.runtime.adapter.transactionSync((tx) =>
        tx.runSync(
          `UPDATE closure_pi_card_runs
           SET sealed_result_json = ?, updated_at_ms = ?
           WHERE run_id = ? AND project_path = ? AND status = 'completed' AND sealed_result_json IS NULL`,
          JSON.stringify(sealed),
          now(),
          runId,
          projectPath,
        ),
      );
      return result.changes === 1;
    },

    async cancelCardRuns(input: PiNativeCardCancelInput): Promise<PiNativeCardCancelResult> {
      assertProject(input.projectPath);
      const host = await ensureHost();
      const current = await currentCardEpoch(host, input.cardId);
      if (input.ownerEpoch !== current) {
        // stale owner：不取消，仅返回当前 epoch（迟 owner 的回执由当前 owner 登记
        // 为 observation，不取得执行 lease——E-D02/E-D18）。
        return { status: 'stale-owner', currentOwnerEpoch: current };
      }
      const running = await host.runtime.adapter.all<{
        run_id: string;
        conversation_id: string;
        native_task_id: string | null;
      }>(
        `SELECT run_id, conversation_id, native_task_id FROM closure_pi_card_runs
         WHERE card_id = ? AND project_path = ? AND status = 'running'`,
        input.cardId,
        projectPath,
      );
      const cancelled: string[] = [];
      for (const row of running) {
        host.activeTurns
          .get(row.conversation_id)
          ?.lifetime.abort(new Error('native-original-request-cancelled'));
        const conversation = await host.runtime.harness.conversation(
          Number(row.conversation_id) as ConversationId,
          host.context,
        );
        if (conversation !== undefined) {
          // background:true：card run task 是 conversation-owned background——普通
          // conversation abort 不级联 background 边界，必须显式跨边（spec §5）。
          await conversation.abort(host.context, { background: true });
          cancelled.push(row.conversation_id);
        }
        if (row.native_task_id !== null) {
          // coordinator task 显式 abort 标记：在途 run invocation 的 commit 拒绝 →
          // abort handler 终局 aborted；pending 任务同样走 abort 终局（不是等
          // generation 自然结束）。
          await host.runtime.harness.abortTask(
            Number(row.native_task_id) as unknown as TaskId,
            host.context,
          );
        }
        finishCardRun(host, row.run_id, 'aborted');
      }
      return { status: 'cancelled', cancelledConversations: cancelled };
    },

    /**
     * D5 run-budget（root 2026-10-06）：按 originating session 取消其全部 native
     * conversation——现有 authority 系统的公共端口扩展（G2 资格面补齐），非新
     * authority。经 closure_pi_session_map 解析 session 行 + parent_business_id 指向
     * 该 session 的 child/oneshot 行 → 既有 authority.cancelAuthority('conversation')
     * 逐会话取消（§5h.1：cancel_generation/input_revision/basis_epoch 单调 +1，
     * cancelled=当前代 live 态）+ 在途轮 abort（background 跨边，同 cancelCardRuns
     * 形）。held 预留保留在账（cancel ≠ 零花费证明）；card 行不在此面（既有
     * cancelCardRuns epoch 门独占）。无对应行 = no-op 空列表。
     *
     * CR-48（§5h.1，root disposition 2026-10-07）：durable 取消 + abort 只作用于
     * **有在途轮**的 conversation（host.activeTurns）——idle/detached/completed/
     * other-run 家族不被常规 stop 一刀切（不推进其修订、不写其行）。跨实例在途
     * 工作保留既有 R1 limitation。
     */
    async cancelNativeRun(input: {
      readonly projectPath: string;
      readonly sessionId: string;
      readonly reason?: string;
    }): Promise<{ readonly cancelledConversations: readonly string[] }> {
      assertProject(input.projectPath);
      const host = await ensureHost();
      const rows = await host.runtime.adapter.all<{ conversation_id: string }>(
        `SELECT DISTINCT conversation_id FROM closure_pi_session_map
         WHERE project_path = ?
           AND (
             (map_kind IN ('session', 'child', 'oneshot') AND business_id = ?)
             OR ((map_kind = 'child' OR map_kind = 'oneshot') AND parent_business_id = ?)
           )`,
        projectPath,
        input.sessionId,
        input.sessionId,
      );
      const cancelled: string[] = [];
      for (const row of rows) {
        if (!host.activeTurns.has(row.conversation_id)) continue;
        host.activeTurns
          .get(row.conversation_id)!
          .lifetime.abort(new Error('native-original-request-cancelled'));
        host.runtime.authority.cancelAuthority('conversation', row.conversation_id);
        const conversation = await host.runtime.harness.conversation(
          Number(row.conversation_id) as ConversationId,
          host.context,
        );
        if (conversation !== undefined) {
          await conversation.abort(host.context, { background: true });
          cancelled.push(row.conversation_id);
        }
      }
      return { cancelledConversations: cancelled };
    },
  };
}
