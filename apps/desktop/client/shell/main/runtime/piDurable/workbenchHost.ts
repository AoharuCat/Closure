import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  isShowcaseSandboxTarget,
  ShowcaseSandboxReadonlyError,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { resolveWorkbenchDraftAllowAdult } from '../../ipc/dualTrackShellHelpers';
import { createWorkbenchSourceProjection } from '@closure/pi-runtime-host/runtime/piDurable/workbenchSources';
import { readNativeWorkbenchTaskOrigin } from './nativeWorkbenchTaskOrigin';
import { assertNativeManualChapterCurrentInTx } from './nativeManualChapterAction';
import type { SourceLifecycleReadPort } from '@closure/shared-contracts/contracts/source-lifecycle';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { Context } from '@earendil-works/chord/context';
import { LiveDoc } from '@earendil-works/pi-durable';
import type {
  Conversation,
  ConversationId,
  EntryDraft,
  SubmissionId,
} from '@earendil-works/pi-durable';
import { initialWorkbenchAuthority, workbenchRequestSchemas } from '@closure/shared-contracts';
import type {
  Json,
  NativeDialoguePorts,
  WorkbenchAuthority,
  WorkbenchMessageInput,
  WorkbenchMessageReceipt,
  WorkbenchMessageTarget,
} from '@closure/shared-contracts';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { withdrawStaleQueuedCompactions } from '@closure/pi-runtime-host/runtime/piDurable/compactionInboxHygiene';
import {
  assertWorkbenchInheritedEffect,
  readWorkbenchInheritedState,
} from './workbenchInheritance';
import {
  archiveWorkbenchLegacyReview,
  migrateWorkbenchHistory,
  readWorkbenchCheckpointHistory,
} from './workbenchHistory';
import { readWorkbenchDiscussion } from './workbenchDiscussion';
import { WorkbenchDraftStore } from './workbenchDrafts';
import { WorkbenchInputLine } from '@closure/pi-runtime-host/runtime/piDurable/workbenchInputLine';
import {
  recordWorkbenchAnswer,
  recordWorkbenchQuestion,
  WORKBENCH_ANSWER_KIND,
  WORKBENCH_QUESTION_KIND,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchAuthority';
import {
  WORKBENCH_INPUT_KIND,
  isWorkbenchMessageCancelled,
  recordWorkbenchMessageCancelled,
  readWorkbenchStoredMessages,
  readWorkbenchMessageTarget,
  qualifyWorkbenchMessageTarget,
  readWorkbenchMessageReceipt,
  workbenchMessageRequestId,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchMessages';

interface Host {
  runtime: ClosurePiDurableRuntime;
  context: Context;
  activeTurns: ReadonlyMap<string, unknown>;
}
interface Options {
  readContextQuestions?: Pick<
    ReturnType<typeof import('@closure/pi-runtime-host/runtime/piDurable/readContextQuestions').createReadContextQuestions>,
    'pending' | 'answer' | 'publishManual' | 'resolveManual'
  >;
  projectPath: string;
  actor: string;
  now: () => number;
  sources?: SourceLifecycleReadPort;
  bootstrapArchiveOwner: (sessionId: string) => Promise<void>;
  prepareEffect: (conversationId: string, requestId: string) => Promise<unknown>;
  qualifySupplement: (conversationId: string) => void;
  host: () => Promise<Host>;
  workId: () => string;
  inputs: WorkbenchInputLine;
}
export function createWorkbenchPorts(options: Options): Pick<
  NativeDialoguePorts,
  | 'archiveNativeWorkbenchLegacyReview'
  | 'readNativeWorkbenchCheckpointHistory'
  | 'listNativeWorkbenchMessages'
  | 'browseNativeWorkbenchDrafts'
  | 'readNativeWorkbenchPolicy'
  | 'migrateNativeWorkbenchHistory'
  | 'readNativeWorkbenchTarget'
  | 'readNativeWorkbench'
  | 'requestNativeWorkbenchExecution'
  | 'answerNativeWorkbenchExecution'
  | 'revokeNativeWorkbenchExecution'
  | 'readNativeWorkbenchDiscussion'
  | 'writeNativeWorkbenchDraft'
  | 'readNativeWorkbenchDraft'
  | 'discoverNativeWorkbenchDrafts'
  | 'sendNativeWorkbenchMessage'
  | 'readNativeWorkbenchMessage'
  | 'cancelNativeWorkbenchMessage'
  | 'controlNativeWorkbenchTask'
  | 'assertNativeWorkbenchEffect'
  | 'prepareNativeWorkbenchEffect'
> & {
  setNativeWorkbenchMode(input: {
    projectPath: string;
    sessionId: string;
    state: 'discussion' | 'execution';
  }): Promise<WorkbenchAuthority>;
} {
  const cancellingMessages = new Set<string>();
  const readOwner = async (projectPath: string, sessionId: string) => {
    if (projectPath !== options.projectPath) throw new Error('workbench-wrong-project');
    const host = await options.host();
    const rows = await host.runtime.adapter.all<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
      projectPath,
      sessionId,
    );
    if (rows.length === 0) {
      if (!options.workId()) throw new Error('workbench-work-identity-unavailable');
      return undefined;
    }
    if (rows.length !== 1) throw new Error('workbench-session-not-found');
    const conversationId = rows[0].conversation_id;
    const conversation = await host.runtime.harness.conversation(
      Number(conversationId) as ConversationId,
      host.context,
    );
    if (!conversation) throw new Error('workbench-conversation-not-found');
    const workId = options.workId();
    if (!workId) throw new Error('workbench-work-identity-unavailable');
    return { host, conversation, conversationId, workId, sessionId };
  };
  const owner = async (projectPath: string, sessionId: string) => {
    const selected = await readOwner(projectPath, sessionId);
    if (!selected) throw new Error('workbench-session-not-found');
    return selected;
  };
  const ownerDraft = async (projectPath: string, sessionId: string) => {
    const selected = await owner(projectPath, sessionId);
    const allowAdult = resolveWorkbenchDraftAllowAdult(options.projectPath, selected.sessionId);
    const store = new WorkbenchDraftStore(selected.workId, options.now, options.projectPath);
    return { selected, allowAdult, store };
  };
  const assertTaskScope = (
    tx: import('@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter').BetterSqliteTransactionContext,
    selected: { host: Host; conversationId: string },
    taskId: string,
  ): void => {
    const verdict = selected.host.runtime.authority.adjudicateInTx(
      tx,
      'conversation',
      selected.conversationId,
      { actor: options.actor, expectedProjectPath: options.projectPath },
    );
    if (
      !verdict.ok ||
      readNativeWorkbenchTaskOrigin(tx, selected.conversationId, verdict.binding) !== taskId
    )
      throw new Error('workbench-scope-stale-operation');
  };
  const clearStaleCompactions = (t: { host: Host; conversation: Conversation }) =>
    withdrawStaleQueuedCompactions(
      t.host.runtime,
      t.conversation.id,
      t.host.context,
      options.now(),
    );
  const passive = async (
    host: Host,
    conversation: Conversation,
    requestId: string,
    entry: EntryDraft,
  ): Promise<string> => {
    const submitted = await conversation.submit({ type: 'write', requestId, entry }, host.context);
    const status = await submitted.status(host.context);
    if (status.entry === undefined) throw new Error('workbench-evidence-not-committed');
    return String(status.entry);
  };
  const notifyParent = async (
    input: WorkbenchMessageInput,
    receipt: WorkbenchMessageReceipt,
    allowWrite = true,
  ): Promise<boolean> => {
    if (!input.target.parentSessionId) return true;
    try {
      const parent = await owner(input.target.operation.projectPath, input.target.parentSessionId);
      const requestId = `workbench-parent:${input.id}:${receipt.state}:${receipt.entryId ?? 'none'}:${receipt.admittedAttemptId ?? 'none'}:${receipt.answerEntryId ?? 'none'}`;
      const existing = await parent.host.runtime.adapter.get<{ record: string }>(
        'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(parent.conversationId),
        requestId,
      );
      if (existing) {
        const submission = JSON.parse(existing.record);
        const row =
          submission.entry === undefined
            ? undefined
            : await parent.host.runtime.adapter.get<{ record: string }>(
                'SELECT record FROM entries WHERE conversation_id=? AND id=?',
                Number(parent.conversationId),
                Number(submission.entry),
              );
        const entry = row ? JSON.parse(row.record) : undefined;
        return (
          entry?.kind === 'closure.workbench-child-notification' &&
          canonicalJsonHash(entry.data as Json) ===
            canonicalJsonHash({ input, receipt } as unknown as Json)
        );
      }
      if (!allowWrite) return false;
      const text = `作者给子任务 ${input.target.operation.sessionId} 的补充（${input.id}）：${input.text}\n状态：${receipt.state}${receipt.answerEntryId ? `；结果原文 entry ${receipt.answerEntryId}` : ''}`;
      await clearStaleCompactions(parent);
      await parent.conversation.submit(
        {
          type: 'write',
          requestId,
          entry: {
            kind: 'closure.workbench-child-notification',
            data: JSON.parse(JSON.stringify({ input, receipt })),
            model: [{ role: 'user', content: text, timestamp: options.now() }],
          },
        },
        parent.host.context,
      );
      return true;
    } catch {
      return false;
    }
  };
  const receipt = async (
    input: WorkbenchMessageInput,
    allowParentWrite = true,
  ): Promise<WorkbenchMessageReceipt> => {
    const selected = await owner(
      input.target.operation.projectPath,
      input.target.operation.sessionId,
    );
    const cancelKey = `${selected.conversationId}:${input.id}`;
    if (cancellingMessages.has(cancelKey)) {
      const existingRow = await selected.host.runtime.adapter.get<{ id: number }>(
        'SELECT id FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(selected.conversationId),
        workbenchMessageRequestId(input.id),
      );
      if (existingRow) {
        return {
          id: input.id,
          target: input.target,
          submissionId: String(existingRow.id),
          state: 'recovery',
          reason: 'cancelled',
          parentNotification: 'not-required',
        };
      }
    }
    const current = await selected.host.runtime.adapter.transactionSyncQueued((tx) => {
      qualifyWorkbenchMessageTarget(
        tx,
        selected.host.runtime.authority,
        options.actor,
        options.projectPath,
        input.target,
        false,
      );
      return readWorkbenchMessageReceipt(tx, input);
    });
    if (current.state === 'recovery' && current.reason === 'cancelled') {
      return { ...current, parentNotification: 'not-required' };
    }
    const delivery: WorkbenchMessageReceipt =
      !selected.host.activeTurns.has(selected.conversationId) &&
      ['queued', 'admitted'].includes(current.state)
        ? {
            ...current,
            state: 'recovery',
            reason: 'workbench-owner-unavailable-explicit-continuation-required',
          }
        : current;
    return {
      ...delivery,
      parentNotification: !input.target.parentSessionId
        ? 'not-required'
        : (await notifyParent(input, delivery, allowParentWrite))
          ? 'recorded'
          : 'recovery',
    };
  };
  return {
    async archiveNativeWorkbenchLegacyReview(input) {
      if (
        input.projectPath !== options.projectPath ||
        !input.runId ||
        !input.chapterId ||
        !input.originSessionId ||
        [input.runId, input.chapterId, input.originSessionId].some((value) => value.length > 256)
      )
        throw new Error('workbench-legacy-origin-invalid');
      const data = {
        producer: 'closure-chain:story-sync',
        originSessionId: input.originSessionId,
        runId: input.runId,
        chapterId: input.chapterId,
        content: input.content,
      };
      if (JSON.stringify(data).length > 1_000_000)
        throw new Error('workbench-legacy-content-too-large');
      const sessionId = `legacy-story-sync:${canonicalJsonHash({ runId: input.runId, chapterId: input.chapterId })}`;
      await options.bootstrapArchiveOwner(sessionId);
      const selected = await owner(input.projectPath, sessionId);
      const entryId = await passive(
        selected.host,
        selected.conversation,
        `legacy-review:${input.runId}:${input.chapterId}`,
        { kind: 'closure.workbench-legacy-review', data: JSON.parse(JSON.stringify(data)) },
      );
      return selected.host.runtime.adapter.transactionSyncQueued((tx) =>
        archiveWorkbenchLegacyReview(
          tx,
          { ...selected, projectPath: options.projectPath },
          Number(entryId),
          data,
          options.now,
        ),
      );
    },
    async migrateNativeWorkbenchHistory(raw) {
      const input = workbenchRequestSchemas.read.parse(raw);
      const selected = await owner(input.projectPath, input.sessionId);
      return selected.host.runtime.adapter.transactionSyncQueued((tx) =>
        migrateWorkbenchHistory(tx, { ...selected, projectPath: options.projectPath }, options.now),
      );
    },
    async readNativeWorkbenchTarget(raw) {
      const input = workbenchRequestSchemas.read.parse(raw);
      const selected = await owner(input.projectPath, input.sessionId);
      if (!selected.host.activeTurns.has(selected.conversationId)) return undefined;
      const live = await selected.host.runtime.harness.snapshot(
        LiveDoc,
        Number(selected.conversationId) as ConversationId,
        selected.host.context,
      );
      return selected.host.runtime.adapter.transactionSyncQueued((tx) =>
        readWorkbenchMessageTarget(
          tx,
          selected.host.runtime.authority,
          options.actor,
          options.projectPath,
          selected.sessionId,
          live?.run ? String(live.run.taskId) : undefined,
        ),
      );
    },
    async readNativeWorkbenchPolicy(raw) {
      const input = z
        .object({
          projectPath: z.string().min(1).max(32768),
          sessionId: z.string().trim().min(1).max(4096),
        })
        .strict()
        .parse(raw);
      const selected = await owner(input.projectPath, input.sessionId);
      return selected.host.runtime.adapter.transactionSyncQueued((tx) =>
        readWorkbenchInheritedState(tx, selected.host.runtime.authority, {
          projectPath: options.projectPath,
          sessionId: input.sessionId,
          workId: selected.workId,
          actor: options.actor,
        }),
      );
    },
    async readNativeWorkbench(raw) {
      const input = workbenchRequestSchemas.read.parse(raw);
      const selected = await readOwner(input.projectPath, input.sessionId);
      if (!selected) return undefined;
      return selected.host.runtime.adapter.transactionSyncQueued((tx) => {
        migrateWorkbenchHistory(tx, { ...selected, projectPath: options.projectPath }, options.now);
        const authority =
          selected.host.runtime.authority.readWorkbenchInTx(tx, selected.conversationId) ??
          initialWorkbenchAuthority(selected.workId, input.sessionId);
        if (authority.workId !== selected.workId || authority.sessionId !== input.sessionId)
          throw new Error('workbench-work-identity-changed');
        return authority;
      });
    },
    async requestNativeWorkbenchExecution(raw) {
      const input = workbenchRequestSchemas.requestExecution.parse(raw);
      const selected = await owner(input.projectPath, input.sessionId);
      const manual = input.sessionId.startsWith('manual-chapter-')
        ? await selected.host.runtime.adapter.transactionSyncQueued((tx) => {
            assertTaskScope(tx, selected, input.scope.taskId);
            return {
              authority: selected.host.runtime.authority.readWorkbenchInTx(
                tx,
                selected.conversationId,
              ),
              original: assertNativeManualChapterCurrentInTx(
                tx,
                {
                  projectPath: input.projectPath,
                  sessionId: input.sessionId,
                  originalRequestId: input.scope.taskId,
                },
                options.actor,
              ),
            };
          })
        : undefined;
      const subsequentManual = manual !== undefined && (manual.authority?.revision ?? 0) > 0;
      if (subsequentManual) {
        const current = await options.readContextQuestions?.resolveManual({
          author: manual.original.author,
        });
        if (current?.status !== 'qualified' || input.readContextChoice)
          throw new Error('read-context-manual-current-required');
      }
      const readContextQuestion =
        manual && !subsequentManual
          ? await options.readContextQuestions?.publishManual(
              manual.original.author.operation,
              `workbench-execution:${input.id}`,
            )
          : input.readContextChoice
            ? await options.readContextQuestions?.pending(
                input.sessionId,
                `workbench-execution:${input.id}`,
              )
            : undefined;
      if (manual && !subsequentManual && !readContextQuestion)
        throw new Error('read-context-manual-proposal-unavailable');
      if (
        input.readContextChoice &&
        (!readContextQuestion ||
          JSON.stringify(readContextQuestion.choices) !== JSON.stringify([input.readContextChoice]))
      )
        throw new Error('read-context-question-mismatch');
      await selected.host.runtime.adapter.transactionSyncQueued((tx) =>
        assertTaskScope(tx, selected, input.scope.taskId),
      );
      const entryId = await passive(
        selected.host,
        selected.conversation,
        `workbench-question:${input.id}`,
        {
          kind: WORKBENCH_QUESTION_KIND,
          data: JSON.parse(
            JSON.stringify({
              workId: selected.workId,
              sessionId: input.sessionId,
              requestId: input.id,
              text: input.text,
              scope: input.scope,
              readContextQuestion,
            }),
          ),
        },
      );
      return selected.host.runtime.adapter.transactionSyncQueued((tx) => {
        assertTaskScope(tx, selected, input.scope.taskId);
        return recordWorkbenchQuestion(tx, selected.host.runtime.authority, selected, {
          ...input,
          entryId,
          readContextQuestion,
        });
      });
    },
    async answerNativeWorkbenchExecution(raw) {
      const input = workbenchRequestSchemas.answerExecution.parse(raw);
      const selected = await owner(input.projectPath, input.sessionId);
      const current = await selected.host.runtime.adapter.transactionSyncQueued((tx) =>
        selected.host.runtime.authority.readWorkbenchInTx(tx, selected.conversationId),
      );
      if (
        !current?.question ||
        current.question.id !== input.questionId ||
        current.revision !== input.expectedRevision
      )
        throw new Error('workbench-question-required');
      if (input.allow) {
        if (!input.scope || input.scope.taskId !== current.question.proposedScope.taskId)
          throw new Error('workbench-answer-task-mismatch');
        await selected.host.runtime.adapter.transactionSyncQueued((tx) =>
          assertTaskScope(tx, selected, input.scope!.taskId),
        );
      }
      const readQuestion = current.question.readContextQuestion;
      if (input.allow && readQuestion) {
        if (!options.readContextQuestions) throw new Error('read-context-port-unavailable');
        if (
          input.readContext &&
          JSON.stringify(input.readContext) !== JSON.stringify(readQuestion.choices[0].selection)
        )
          throw new Error('read-context-choice-mismatch');
        await options.readContextQuestions.answer({
          projectPath: input.projectPath,
          sessionId: input.sessionId,
          ref: readQuestion.ref,
          answer: { kind: 'candidate', index: 0, text: readQuestion.candidates[0].headline },
        });
      } else if (input.readContext) throw new Error('read-context-question-required');
      const entryId = await passive(
        selected.host,
        selected.conversation,
        `workbench-answer:${input.id}`,
        {
          kind: WORKBENCH_ANSWER_KIND,
          data: JSON.parse(
            JSON.stringify({
              workId: selected.workId,
              sessionId: input.sessionId,
              requestId: input.id,
              questionId: input.questionId,
              text: input.text,
              allow: input.allow,
              scope: input.scope,
              readContext: input.readContext,
            }),
          ),
        },
      );
      return selected.host.runtime.adapter.transactionSyncQueued((tx) => {
        if (input.allow && input.scope) assertTaskScope(tx, selected, input.scope.taskId);
        return recordWorkbenchAnswer(
          tx,
          selected.host.runtime.authority,
          selected,
          { ...input, entryId },
          options.now(),
        );
      });
    },
    async revokeNativeWorkbenchExecution(raw) {
      const input = workbenchRequestSchemas.revokeExecution.parse(raw);
      const selected = await owner(input.projectPath, input.sessionId);
      return selected.host.runtime.adapter.transactionSyncQueued((tx) => {
        const previous = selected.host.runtime.authority.readWorkbenchInTx(
          tx,
          selected.conversationId,
        );
        const next: WorkbenchAuthority = {
          version: 1,
          revision: input.expectedRevision + 1,
          workId: selected.workId,
          sessionId: input.sessionId,
          state: 'discussion',
          ...(previous?.grant ? { grant: { ...previous.grant, revokedAtMs: options.now() } } : {}),
        };
        selected.host.runtime.authority.updateWorkbenchInTx(
          tx,
          selected.conversationId,
          input.expectedRevision,
          next,
        );
        return next;
      });
    },
    async setNativeWorkbenchMode(raw) {
      const input = workbenchRequestSchemas.setMode.parse(raw);
      if (input.projectPath !== options.projectPath) throw new Error('workbench-wrong-project');
      if (
        input.state === 'execution' &&
        isShowcaseSandboxTarget({ projectPath: input.projectPath })
      ) {
        throw new ShowcaseSandboxReadonlyError('write', input.projectPath);
      }
      let selected = await readOwner(input.projectPath, input.sessionId);
      if (!selected) {
        await options.bootstrapArchiveOwner(input.sessionId);
        selected = await owner(input.projectPath, input.sessionId);
      }
      const assertNotReadonlySession = (
        tx: import('@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter').BetterSqliteTransactionContext,
      ) => {
        const row = tx.getSync<{ permissions_json: string | null }>(
          "SELECT permissions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
          selected!.conversationId,
        );
        if (!row?.permissions_json) return;
        let perms: unknown;
        try {
          perms = JSON.parse(row.permissions_json);
        } catch {
          return;
        }
        if (Array.isArray(perms) && perms.includes('readonly')) {
          throw new Error('workbench-readonly-session-cannot-escalate');
        }
      };
      const ensureAuthorityRow = (tx: import('@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter').BetterSqliteTransactionContext) => {
        if (
          !tx.getSync(
            "SELECT 1 FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
            selected!.conversationId,
          )
        ) {
          selected!.host.runtime.authority.setAuthorityInTx(tx, {
            scope: 'conversation',
            scopeId: selected!.conversationId,
            actor: options.actor,
            projectPath: options.projectPath,
            permissions: [input.state],
          });
        }
      };
      if (input.state === 'discussion') {
        return selected.host.runtime.adapter.transactionSyncQueued((tx) => {
          ensureAuthorityRow(tx);
          const previous = selected!.host.runtime.authority.readWorkbenchInTx(
            tx,
            selected!.conversationId,
          );
          const expectedRevision = previous?.revision ?? 0;
          const next: WorkbenchAuthority = {
            version: 1,
            revision: expectedRevision + 1,
            workId: selected!.workId,
            sessionId: input.sessionId,
            state: 'discussion',
            ...(previous?.grant
              ? { grant: { ...previous.grant, revokedAtMs: options.now() } }
              : {}),
          };
          selected!.host.runtime.authority.updateWorkbenchInTx(
            tx,
            selected!.conversationId,
            expectedRevision,
            next,
          );
          return next;
        });
      }
      await selected.host.runtime.adapter.transactionSyncQueued((tx) =>
        assertNotReadonlySession(tx),
      );
      const switchId = randomUUID();
      const scope = {
        taskId: 'session-manual',
        goal: '会话级持久执行授权',
        targets: [{ domain: 'file' as const, id: '*' }],
        toolIds: ['*'],
        termination: {
          kind: 'manual' as const,
          condition: '会话级持久执行（可随时手动切回讨论模式）',
        },
      };
      const entryId = await passive(
        selected.host,
        selected.conversation,
        `workbench-mode:${switchId}`,
        {
          kind: 'closure.workbench-mode-switch',
          data: JSON.parse(
            JSON.stringify({
              workId: selected.workId,
              sessionId: input.sessionId,
              switchId,
              state: 'execution',
              scope,
            }),
          ),
        },
      );
      return selected.host.runtime.adapter.transactionSyncQueued((tx) => {
        assertNotReadonlySession(tx);
        ensureAuthorityRow(tx);
        const previous = selected!.host.runtime.authority.readWorkbenchInTx(
          tx,
          selected!.conversationId,
        );
        const expectedRevision = previous?.revision ?? 0;
        const next: WorkbenchAuthority = {
          version: 1,
          revision: expectedRevision + 1,
          workId: selected!.workId,
          sessionId: input.sessionId,
          state: 'execution',
          grant: {
            questionId: `manual-mode:${switchId}`,
            questionEntryId: entryId,
            answerEntryId: entryId,
            answerText: '人类切换至持久执行模式',
            scope,
            grantedAtMs: options.now(),
          },
        };
        selected!.host.runtime.authority.updateWorkbenchInTx(
          tx,
          selected!.conversationId,
          expectedRevision,
          next,
        );
        return next;
      });
    },
    async writeNativeWorkbenchDraft(raw) {
      const input = workbenchRequestSchemas.writeDraft.parse(raw);
      const { selected, allowAdult, store } = await ownerDraft(input.projectPath, input.sessionId);
      return selected.host.runtime.adapter.transactionSyncQueued((tx) => {
        for (const ref of input.draft.discussionRefs)
          readWorkbenchDiscussion(tx, options.projectPath, ref, { allowAdult });
        for (const ref of input.draft.checkpointRefs ?? [])
          readWorkbenchCheckpointHistory(tx, options.projectPath, ref);
        return store.write(tx, selected.sessionId, input, { allowAdult });
      });
    },
    async readNativeWorkbenchCheckpointHistory(raw) {
      const input = workbenchRequestSchemas.readCheckpointHistory.parse(raw);
      const selected = await owner(input.projectPath, input.sessionId);
      return selected.host.runtime.adapter.transactionSyncQueued((tx) =>
        readWorkbenchCheckpointHistory(tx, options.projectPath, input.ref),
      );
    },
    async readNativeWorkbenchDiscussion(raw) {
      const input = workbenchRequestSchemas.readDiscussion.parse(raw);
      const { selected, allowAdult } = await ownerDraft(input.projectPath, input.sessionId);
      return selected.host.runtime.adapter.transactionSyncQueued((tx) =>
        readWorkbenchDiscussion(tx, options.projectPath, input.ref, { allowAdult }),
      );
    },
    async readNativeWorkbenchDraft(raw) {
      const input = workbenchRequestSchemas.readDraft.parse(raw);
      const { selected, allowAdult, store } = await ownerDraft(input.projectPath, input.sessionId);
      const draft = await selected.host.runtime.adapter.transactionSyncQueued((tx) =>
        store.read(tx, input.ref, { allowAdult }),
      );
      return draft
        ? createWorkbenchSourceProjection(options.projectPath, options.sources, options.now)(draft)
        : undefined;
    },
    async browseNativeWorkbenchDrafts(raw) {
      const input = workbenchRequestSchemas.browseDrafts.parse(raw);
      const { selected, store } = await ownerDraft(input.projectPath, input.sessionId);
      const page = await selected.host.runtime.adapter.transactionSyncQueued((tx) => {
        const historyMigration = !input.offset
          ? migrateWorkbenchHistory(
              tx,
              { ...selected, projectPath: options.projectPath },
              options.now,
            )
          : undefined;
        return {
          ...store.browseAuthor(tx, input.query, input.offset, input.limit),
          ...(historyMigration ? { historyMigration } : {}),
        };
      });
      return {
        ...page,
        drafts: await Promise.all(
          page.drafts.map(
            createWorkbenchSourceProjection(options.projectPath, options.sources, options.now),
          ),
        ),
      };
    },
    async discoverNativeWorkbenchDrafts(raw) {
      const input = workbenchRequestSchemas.discoverDrafts.parse(raw);
      const { selected, allowAdult, store } = await ownerDraft(input.projectPath, input.sessionId);
      const page = await selected.host.runtime.adapter.transactionSyncQueued((tx) => {
        const historyMigration = !input.offset
          ? migrateWorkbenchHistory(
              tx,
              { ...selected, projectPath: options.projectPath },
              options.now,
            )
          : undefined;
        return {
          ...store.discover(tx, input.query, input.offset, input.limit, { allowAdult }),
          ...(historyMigration ? { historyMigration } : {}),
        };
      });
      return {
        ...page,
        drafts: await Promise.all(
          page.drafts.map(
            createWorkbenchSourceProjection(options.projectPath, options.sources, options.now),
          ),
        ),
      };
    },
    async sendNativeWorkbenchMessage(raw) {
      const input = workbenchRequestSchemas.message.parse(raw);
      const selected = await owner(
        input.target.operation.projectPath,
        input.target.operation.sessionId,
      );
      const existing = await selected.host.runtime.adapter.get(
        'SELECT id FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(selected.conversationId),
        workbenchMessageRequestId(input.id),
      );
      if (existing) {
        // Exact durable intake hash/entry proves identity; never resubmit after unanswered retirement.
        return receipt(input);
      }
      return options.inputs.intake(selected.conversationId, async () => {
        if (!selected.host.activeTurns.has(selected.conversationId))
          throw new Error('workbench-message-completed-explicit-continuation-required');
        options.qualifySupplement(selected.conversationId);
        await selected.host.runtime.adapter.transactionSyncQueued((tx) =>
          qualifyWorkbenchMessageTarget(
            tx,
            selected.host.runtime.authority,
            options.actor,
            options.projectPath,
            input.target,
            true,
          ),
        );
        await passive(selected.host, selected.conversation, `workbench-accepted:${input.id}`, {
          kind: 'closure.workbench-input-accepted',
          data: {
            id: input.id,
            inputHash: canonicalJsonHash(input as unknown as Json),
            input: JSON.parse(JSON.stringify(input)),
          },
        });
        await clearStaleCompactions(selected);
        const submitted = await selected.conversation.submit(
          {
            type: 'input',
            requestId: workbenchMessageRequestId(input.id),
            content: input.text,
            whenBusy: 'steer',
            entry: { kind: WORKBENCH_INPUT_KIND, data: JSON.parse(JSON.stringify(input)) },
          },
          selected.host.context,
        );
        const settled = submitted.wait(selected.host.context);
        void settled.then(() => receipt(input)).catch(() => {});
        return { result: await receipt(input), settled };
      });
    },
    async listNativeWorkbenchMessages(raw) {
      const input = workbenchRequestSchemas.listMessages.parse(raw);
      const selected = await readOwner(input.projectPath, input.sessionId);
      if (!selected) return { messages: [] };
      const page = await selected.host.runtime.adapter.transactionSyncQueued((tx) =>
        readWorkbenchStoredMessages(
          tx,
          {
            projectPath: options.projectPath,
            sessionId: input.sessionId,
            conversationId: selected.conversationId,
          },
          input.beforeEntryId,
          input.limit,
        ),
      );
      const messages = [];
      for (const record of page.messages) {
        try {
          messages.push({ ...record, receipt: await receipt(record.input, false) });
        } catch (error) {
          messages.push({
            ...record,
            recoveryReason: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return { ...page, messages };
    },
    async readNativeWorkbenchMessage(raw) {
      return receipt(workbenchRequestSchemas.message.parse(raw));
    },
    async cancelNativeWorkbenchMessage(raw) {
      const input = workbenchRequestSchemas.cancelMessage.parse(raw);
      if (input.projectPath !== options.projectPath) throw new Error('workbench-wrong-project');
      if (isShowcaseSandboxTarget({ projectPath: input.projectPath })) {
        throw new ShowcaseSandboxReadonlyError('write', input.projectPath);
      }
      const selected = await readOwner(input.projectPath, input.sessionId);
      if (!selected) {
        return {
          cancelled: false,
          messageId: input.messageId,
          ...(input.submissionId ? { submissionId: input.submissionId } : {}),
          reason: 'not-found',
        };
      }
      const lookup = await selected.host.runtime.adapter.transactionSyncQueued((tx) => {
        const row = tx.getSync<{ id: number; record: string }>(
          'SELECT id, record FROM submissions WHERE conversation_id=? AND request_id=?',
          Number(selected.conversationId),
          workbenchMessageRequestId(input.messageId),
        );
        if (!row) return { kind: 'not-found' as const };
        if (input.submissionId !== undefined && String(row.id) !== input.submissionId) {
          return { kind: 'not-found' as const };
        }
        const record = JSON.parse(row.record) as {
          type?: unknown;
          status?: unknown;
          entry?: unknown;
        };
        if (record.type !== 'input') return { kind: 'not-found' as const };
        const alreadyCancelled = isWorkbenchMessageCancelled(
          tx,
          selected.conversationId,
          input.messageId,
        );
        return {
          kind: 'found' as const,
          id: row.id,
          status: record.status,
          entry: record.entry,
          alreadyCancelled,
        };
      });
      if (lookup.kind === 'not-found') {
        return {
          cancelled: false,
          messageId: input.messageId,
          ...(input.submissionId ? { submissionId: input.submissionId } : {}),
          reason: 'not-found',
        };
      }
      const submissionId = String(lookup.id);
      if (lookup.alreadyCancelled) {
        return {
          cancelled: false,
          messageId: input.messageId,
          submissionId,
          reason: 'already-cancelled',
        };
      }
      if (lookup.status !== 'queued') {
        if (lookup.status === 'unanswered' && lookup.entry === undefined) {
          return {
            cancelled: false,
            messageId: input.messageId,
            submissionId,
            reason: 'already-cancelled',
          };
        }
        return {
          cancelled: false,
          messageId: input.messageId,
          submissionId,
          reason: 'already-consumed',
        };
      }
      const cancelKey = `${selected.conversationId}:${input.messageId}`;
      cancellingMessages.add(cancelKey);
      try {
        const outcome = await selected.host.runtime.harness.abortSubmission(
          lookup.id as SubmissionId,
          selected.host.context,
          Number(selected.conversationId) as ConversationId,
        );
        if (outcome === 'aborted') {
          await selected.host.runtime.adapter.transactionSyncQueued((tx) => {
            recordWorkbenchMessageCancelled(
              tx,
              selected.conversationId,
              input.messageId,
              submissionId,
              options.now(),
            );
          });
          return { cancelled: true, messageId: input.messageId, submissionId };
        }
        if (outcome === 'not_found') {
          return {
            cancelled: false,
            messageId: input.messageId,
            submissionId,
            reason: 'not-found',
          };
        }
        if (outcome === 'already_placed') {
          return {
            cancelled: false,
            messageId: input.messageId,
            submissionId,
            reason: 'already-consumed',
          };
        }
        const settledReason = await selected.host.runtime.adapter.transactionSyncQueued((tx) => {
          if (isWorkbenchMessageCancelled(tx, selected.conversationId, input.messageId))
            return 'already-cancelled' as const;
          const row = tx.getSync<{ record: string }>(
            'SELECT record FROM submissions WHERE id=?',
            lookup.id,
          );
          const rec = row
            ? (JSON.parse(row.record) as { status?: unknown; entry?: unknown })
            : undefined;
          if (rec?.status === 'unanswered' && rec.entry === undefined)
            return 'already-cancelled' as const;
          return 'already-consumed' as const;
        });
        return {
          cancelled: false,
          messageId: input.messageId,
          submissionId,
          reason: settledReason,
        };
      } finally {
        cancellingMessages.delete(cancelKey);
      }
    },
    async controlNativeWorkbenchTask(raw) {
      const input = workbenchRequestSchemas.control.parse(raw);
      const target: WorkbenchMessageTarget = input.target;
      const selected = await owner(target.operation.projectPath, target.operation.sessionId);
      await selected.host.runtime.adapter.transactionSyncQueued((tx) =>
        qualifyWorkbenchMessageTarget(
          tx,
          selected.host.runtime.authority,
          options.actor,
          options.projectPath,
          target,
          true,
        ),
      );
      const taskId = Number(target.taskId) as Parameters<
        typeof selected.host.runtime.harness.getTask
      >[0];
      await selected.host.runtime.harness.abortTask(taskId, selected.host.context);
      const task = await selected.host.runtime.harness.getTask(taskId, selected.host.context);
      return {
        target,
        status:
          task?.state.status === 'terminal' && task.state.outcome.status === 'aborted'
            ? 'cancelled'
            : 'requested',
      };
    },
    async prepareNativeWorkbenchEffect(input) {
      const selected = await owner(input.projectPath, input.sessionId);
      await options.prepareEffect(selected.conversationId, input.originalRequestId);
    },
    async assertNativeWorkbenchEffect(input) {
      const selected = await owner(input.projectPath, input.sessionId);
      await selected.host.runtime.adapter.transactionSyncQueued((tx) => {
        assertWorkbenchInheritedEffect(tx, selected.host.runtime.authority, {
          ...input,
          conversationId: selected.conversationId,
          workId: selected.workId,
          actor: options.actor,
        });
      });
    },
  };
}
