import { resolveWorkbenchDraftAllowAdult as allowAdult } from '../../../../ipc/dualTrackShellHelpers';
import { resolveModelForProject } from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import type { NativeConfiguredRole } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  assertNativeOperationToolsSettledInTx,
  captureNativeToolManifest as captureToolManifest,
  nativeSourceHash,
} from '../../nativeOperationTool';
import { readTurnControls } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import { readQualifiedReadContextFacts as readReadContextProjectFacts } from '@closure/pi-runtime-host/runtime/piDurable/readQualifiedReadContextFacts';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { WORKBENCH_CHILD_ROUND_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/workbenchChildRounds';
import {
  createWorkbenchDiscussionPlans,
  type DiscussionExecutionBudget,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchDiscussionPlans';
import { WorkbenchDraftStore } from '../../workbenchDrafts';
import {
  type NativeTurnControls,
  originalThinkingControl,
  type ProjectHostState,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import { nativeId, sessionRefusal } from '../types/ownerGuards';
import {
  isCliProtocol,
  type PiNativeSessionForkInput,
  type PiNativeSessionForkResult,
  workbenchChildRoundTargetSchema,
  type WorkbenchDiscussionMaterial,
  type WorkbenchDraftRef,
  workbenchDraftRefSchema,
  WORKSPACE_DIRECTORY_NAME,
} from '@closure/shared-contracts';
import type { Conversation, ConversationId, EntryId } from '@earendil-works/pi-durable';
import { join, resolve } from 'node:path';
import { access } from 'node:fs/promises';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';

export function readWorkbenchDiscussionMaterials(
  tx: BetterSqliteTransactionContext,
  scope: { projectPath: string; workId: string; callerSessionId: string; now: () => number },
  refs: readonly WorkbenchDraftRef[],
): readonly WorkbenchDiscussionMaterial[] {
  const store = new WorkbenchDraftStore(scope.workId, scope.now, scope.projectPath);
  const callerAllow = allowAdult(scope.projectPath, scope.callerSessionId);
  return refs.map((ref) => {
    const canRead = callerAllow && allowAdult(scope.projectPath, ref.sessionId);
    const r = store.read(tx, ref, { allowAdult: canRead });
    if (!r || r.workId !== scope.workId || r.sessionId !== ref.sessionId)
      return sessionRefusal('workbench-discussion-draft-unavailable');
    if (r.id !== ref.draftId || r.version !== ref.version || r.deleted || r.excluded)
      return sessionRefusal('workbench-discussion-draft-unavailable');
    const sha256 = nativeSourceHash({ workId: scope.workId, ref, title: r.title, body: r.body });
    return { ref: structuredClone(ref), title: r.title, body: r.body, sha256 };
  });
}

export function createSessionForkAndPlans(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
) {
  const {
    activeNativeForkTargets,
    actor,
    assertProject,
    ensureHost,
    exactOperationBindingInTx,
    mapKey,
    mutable,
    nativeOwnerContext,
    nativeOwnerReaders,
    now,
    options,
    pendingNativeForks,
    projectPath,
    readMappedConversationId,
    readNativeAuthorityChainInTx,
    readNativeBranchBudgetInTx,
    readOneShotOriginInTx,
  } = kernel;
  const { assertSessionWitness, chapterRecord, readSessionWitness } = enhanced;
  const forkNativeSession = async (
    input: PiNativeSessionForkInput,
    targetKind: 'session' | 'child',
  ): Promise<PiNativeSessionForkResult> => {
    if (input.abort?.aborted) return { status: 'aborted' };
    let targetClaimed = false;
    try {
      assertProject(input.projectPath);
      if (
        !input.sourceSessionId ||
        !input.targetSessionId ||
        input.sourceSessionId === input.targetSessionId
      ) {
        return { status: 'error', error: 'native-session-fork-identity-invalid' };
      }
      const at = nativeId(input.entryId) as EntryId;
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
      if (activeNativeForkTargets.has(input.targetSessionId))
        return { status: 'error', error: 'native-session-fork-target-busy' };
      activeNativeForkTargets.add(input.targetSessionId);
      targetClaimed = true;
      const host = await ensureHost();
      const witness = await readSessionWitness(host, input.sourceSessionId, input.sourceRevisions);
      const assertFork = (tx: BetterSqliteTransactionContext): void => {
        if (input.abort?.aborted) return sessionRefusal('native-session-aborted');
        assertSessionWitness(host, tx, input.sourceSessionId, witness);
        readNativeBranchBudgetInTx(tx, {
          conversationId: witness.conversationId,
          entryId: input.entryId,
        });
        if (
          tx.getSync(
            `SELECT 1 FROM closure_pi_session_map WHERE project_path = ? AND map_kind IN ('session', 'child') AND business_id = ?`,
            projectPath,
            input.targetSessionId,
          )
        ) {
          return sessionRefusal('native-session-fork-target-exists');
        }
        for (const binding of witness.chain) {
          if (
            host.activeTurns.has(binding.scopeId) ||
            tx.getSync(
              `SELECT 1 FROM tasks WHERE conversation_id = ? AND status IN ('pending', 'running', 'waiting', 'completing') LIMIT 1`,
              nativeId(binding.scopeId),
            )
          )
            return sessionRefusal('native-session-conversation-busy');
        }
      };
      await host.runtime.adapter.transactionSyncQueued(assertFork);
      const conversation = await host.runtime.harness.conversation(
        nativeId(witness.conversationId) as ConversationId,
        host.context,
      );
      if (conversation === undefined)
        return { status: 'error', error: 'native-session-conversation-missing' };
      const point = await conversation.entries(
        { minEntryId: at, maxEntryId: at },
        1,
        undefined,
        host.context,
      );
      if (point.items.length !== 1 || point.items[0].id !== at)
        return { status: 'error', error: 'native-session-fork-entry-invalid' };
      if (input.abort?.aborted) return { status: 'aborted' };
      if (!mutable.nativeForkMappingHookInstalled) {
        host.runtime.adapter.appendBeforeCommitHook((tx) => {
          for (const [id, pending] of pendingNativeForks) {
            if (
              pending.applied ||
              tx.getSync('SELECT 1 FROM conversations WHERE id = ?', nativeId(id)) === undefined
            )
              continue;
            pending.apply(tx);
            pending.applied = true;
          }
        });
        mutable.nativeForkMappingHookInstalled = true;
      }
      let pendingId: string | undefined;
      let fork: Conversation;
      try {
        fork = await conversation.fork(
          at,
          {
            ownership: { kind: 'ownerless' },
            init: (_tx, conversationId) => {
              pendingId = String(conversationId);
              pendingNativeForks.set(pendingId, {
                applied: false,
                apply: (tx) => {
                  const stored = tx.getSync<{ record: string }>(
                    'SELECT record FROM conversations WHERE id = ?',
                    conversationId,
                  );
                  const record =
                    stored === undefined
                      ? undefined
                      : (JSON.parse(stored.record) as {
                          parent?: { conversationId: number; at: number };
                        });
                  if (
                    record?.parent?.conversationId !== nativeId(witness.conversationId) ||
                    record.parent.at !== at
                  ) {
                    return sessionRefusal('native-session-fork-commit-witness-invalid');
                  }
                  assertFork(tx);
                  tx.runSync(
                    `INSERT INTO closure_pi_session_map (project_path, map_kind, business_id, conversation_id, parent_business_id, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)`,
                    projectPath,
                    targetKind,
                    input.targetSessionId,
                    String(conversationId),
                    input.sourceSessionId,
                    now(),
                  );
                },
              });
            },
          },
          host.context,
        );
      } finally {
        if (pendingId !== undefined) pendingNativeForks.delete(pendingId);
      }
      host.conversations.set(mapKey(targetKind, input.targetSessionId), fork);
      return {
        status: 'ok',
        sessionId: input.targetSessionId,
        conversationId: String(fork.id),
        sourceConversationId: witness.conversationId,
        entryId: input.entryId,
      };
    } catch (error) {
      if (input.abort?.aborted) return { status: 'aborted' };
      return { status: 'error', error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (targetClaimed) activeNativeForkTargets.delete(input.targetSessionId);
    }
  };
  const assertDiscussionBudgetReadyInTx = (
    _host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    budget: DiscussionExecutionBudget,
    _current?: { conversationId: string; taskId: string },
  ) => {
    assertNativeOperationToolsSettledInTx(tx, budget.lineage);
  };
  const discussionPlans = createWorkbenchDiscussionPlans({
    projectPath,
    now,
    readTools: (tools) => {
      const facts = readReadContextProjectFacts(projectPath);
      // The chapter-scoped contract cannot be constructed before a real outline.
      // These remaining reads do not acquire NativeReadContext in toolExecution.
      return facts?.episodeOutlines?.length
        ? tools
        : tools.filter((tool) =>
            ['query_app_help', 'query_craft', 'search_craft', 'project_meta'].includes(tool.id),
          );
    },
    materials: (tx, operation, root, requested) => {
      const workId =
        options.resolveWorkbenchIdentity?.().workId ??
        readReadContextProjectFacts(projectPath)?.workId;
      if (!workId) return sessionRefusal('workbench-discussion-work-unavailable');
      let refs = requested;
      if (refs === undefined) {
        // Auto-attach only a draft actually returned by the current parent's read
        // tool. Never choose a latest draft by title or trust a model-supplied body.
        const rows = tx.allSync<{ record: string }>(
          "SELECT record FROM entries WHERE conversation_id=? AND id>? AND json_extract(record,'$.kind')='pi.tool-result' ORDER BY id DESC",
          Number(root.conversationId),
          Number(root.input.entryId),
        );
        for (const row of rows) {
          const result = JSON.parse(row.record);
          const message = result.model?.find(
            (item: { role?: string; toolName?: string; isError?: boolean }) =>
              item.role === 'toolResult' &&
              item.toolName === 'workbench_read_draft' &&
              item.isError !== true,
          );
          if (!message) continue;
          const tool = chapterRecord(tx, 'tasks', Number(result.byTaskId));
          if (
            !isPlainObject(tool) ||
            tool.kind !== 'pi.tool' ||
            !isPlainObject(tool.state) ||
            tool.state.status !== 'terminal' ||
            !isPlainObject(tool.state.outcome) ||
            tool.state.outcome.status !== 'completed' ||
            !isPlainObject(tool.state.outcome.result) ||
            tool.state.outcome.result.entryId !== result.id
          )
            continue;
          const content = message.content
            ?.filter((part: { type?: string }) => part.type === 'text')
            .map((part: { text: string }) => part.text)
            .join('');
          let draft: unknown;
          try {
            draft = JSON.parse(content ?? 'null');
          } catch {
            continue;
          }
          if (!isPlainObject(draft) || draft.workId !== workId) continue;
          const raw = { sessionId: draft.sessionId, draftId: draft.id, version: draft.version };
          const ref = workbenchDraftRefSchema.safeParse(raw);
          if (ref.success) {
            refs = [ref.data];
            break;
          }
        }
      }
      const scope = { projectPath, workId, callerSessionId: operation.sessionId, now };
      return readWorkbenchDiscussionMaterials(tx, scope, refs ?? []);
    },
    continuation: (tx, target) => {
      const host = mutable.state;
      if (!host || host.closed) return sessionRefusal('workbench-discussion-owner-unavailable');
      return nativeOwnerReaders.readDiscussionContinuationInTx(
        nativeOwnerContext(host),
        tx,
        target,
      );
    },
    assertBudgetReady: (tx, budget) => {
      const host = mutable.state;
      if (!host || host.closed) return sessionRefusal('workbench-discussion-owner-unavailable');
      assertDiscussionBudgetReadyInTx(host, tx, budget);
    },
    transaction: async (fn) => (await ensureHost()).runtime.adapter.transactionSyncQueued(fn),
    write: async (sessionId, requestId, entry) => {
      const host = await ensureHost();
      const id = await readMappedConversationId(host, 'session', sessionId);
      if (!id) return sessionRefusal('workbench-discussion-owner-unavailable');
      const convId = Number(id) as ConversationId;
      const conversation = await host.runtime.harness.conversation(convId, host.context);
      if (!conversation) return sessionRefusal('workbench-discussion-owner-unavailable');
      const writeReq = { type: 'write' as const, requestId, entry };
      const submitted = await conversation.submit(writeReq, host.context);
      const result = await submitted.status(host.context);
      if (result.entry === undefined) return sessionRefusal('workbench-discussion-uncommitted');
      return String(result.entry);
    },
    root: (tx, operation, occurrence, params) => {
      const host = mutable.state;
      if (!host || host.closed) return sessionRefusal('workbench-discussion-owner-unavailable');
      const original = exactOperationBindingInTx(host, tx, operation, false, occurrence);
      if (
        original.snapshot.rootKind !== 'session' ||
        original.snapshot.parentOperation !== undefined
      )
        return sessionRefusal('workbench-discussion-ordinary-author-required');
      const rawControls = original.revisions[TURN_CONTROLS_REVISION];
      const controls = readTurnControls<NativeTurnControls>(rawControls, { projectPath })!;
      if (
        !controls.toolManifest?.some((tool) => tool.id === occurrence.toolName) ||
        !['workbench_plan_discussion', 'dispatch_council_member'].includes(occurrence.toolName)
      )
        return sessionRefusal('workbench-discussion-tool-unavailable');
      const witness = readOneShotOriginInTx(host, tx, {
        ...operation,
        toolOccurrence: occurrence,
        modelRef: controls.modelRef,
        fallbacks: controls.fallbacks,
        thinkingLevel: originalThinkingControl(controls),
        generation: controls.generation ?? undefined,
        maxOutputTokens: controls.outputCapTokens,
        nativeAuthorParamsHash: nativeSourceHash(params),
      });
      if (!witness.liveProducer) return sessionRefusal('workbench-discussion-live-tool-required');
      const submission = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
          Number(original.conversationId),
          operation.originalRequestId,
        )?.record ?? 'null',
      );
      const inputId = witness.liveProducer.workbenchInputs?.at(-1)?.entryId ?? submission?.entry;
      const entry = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM entries WHERE conversation_id=? AND id=?',
          Number(original.conversationId),
          inputId,
        )?.record ?? 'null',
      );
      if (
        !entry ||
        !['pi.user', 'closure.workbench-input'].includes(entry.kind) ||
        entry.model?.length !== 1 ||
        entry.model[0].role !== 'user' ||
        typeof entry.model[0].content !== 'string'
      )
        return sessionRefusal('workbench-discussion-current-author-unavailable');
      const binding = tx.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        original.conversationId,
        operation.originalRequestId,
      );
      const turnAuthorRows = tx.allSync<{ record: string }>(
        'SELECT record FROM entries WHERE conversation_id=? AND id>? ORDER BY id ASC',
        Number(original.conversationId),
        Number(inputId),
      );
      const turnAuthorTexts: string[] = [];
      for (const row of turnAuthorRows) {
        const r = JSON.parse(row.record ?? 'null');
        if (!r) continue;
        if (
          ['pi.user', 'closure.workbench-input'].includes(r.kind) &&
          typeof r.model?.[0]?.content === 'string'
        ) {
          turnAuthorTexts.push(r.model[0].content);
        } else if (
          r.kind === 'pi.tool-result' &&
          r.model?.[0]?.toolName === 'ask_author' &&
          r.model?.[0]?.isError !== true
        ) {
          const contentText = r.model[0].content?.[0]?.text;
          const answerText = r.model[0].details?.authorAnswer?.text;
          if (typeof contentText === 'string' && contentText.trim())
            turnAuthorTexts.push(contentText);
          if (typeof answerText === 'string' && answerText.trim()) turnAuthorTexts.push(answerText);
        }
      }
      return {
        ...original,
        bindingHash: nativeSourceHash(JSON.parse(binding?.binding_json ?? 'null')),
        ...(original.revisions[WORKBENCH_CHILD_ROUND_REVISION]
          ? {
              childRoundTarget: workbenchChildRoundTargetSchema.parse(
                JSON.parse(original.revisions[WORKBENCH_CHILD_ROUND_REVISION]),
              ),
            }
          : {}),
        tools: controls.toolManifest ?? [],
        producer: witness.liveProducer,
        input: {
          entryId: String(inputId),
          sha256: nativeSourceHash(entry),
          text: entry.model[0].content,
        },
        ...(turnAuthorTexts.length > 0 ? { turnAuthorTexts } : {}),
      };
    },
    selection: (ref, tools, maxRounds) => {
      const resolve = options.resolveExternalModel ?? resolveModel;
      const opts = { projectPath, slot: 'discussion-member', resolve };
      const resolved = resolveModelForProject(ref, opts);
      if (resolved.capability === 'image')
        return sessionRefusal('workbench-discussion-text-model-required');
      const modelRef = { keyId: resolved.keyId, modelId: resolved.modelId };
      const selection: NativeConfiguredRole = {
        modelRef,
        thinkingLevel: 'off',
        fallbacks: [],
        generation: isCliProtocol(resolved.protocol) ? { thinking: { level: 'auto' } } : {},
        toolCandidates: captureToolManifest(tools),
        permissionMode: 'discussion',
        maxRounds,
        ...(isCliProtocol(resolved.protocol) && resolved.configuredMaxOutputTokens !== undefined
          ? { maxOutputTokens: resolved.configuredMaxOutputTokens }
          : {}),
      };
      // Store a digest, never credentials. A later config/default/pool change cannot silently alter this selection.
      return { selection, sourceHash: nativeSourceHash(JSON.parse(JSON.stringify(resolved))) };
    },
  });
  return { forkNativeSession, assertDiscussionBudgetReadyInTx, discussionPlans };
}
