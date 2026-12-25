import { readNativeEnhancedChapterMaterial } from '../nativeEnhancedChapter';
import {
  WORKSPACE_DIRECTORY_NAME,
  chapterReadEligibility,
  isCliProtocol,
  narrowReadContext,
  nativeReadContextSchema,
  orderedChapterEpisodes,
  workbenchChildRoundTargetSchema,
  workbenchDraftRefSchema,
  workbenchRecallBasisSchema,
  worldPatchAxisSchema,
  type Json,
  type NativeReadContext,
  type PiNativeEnhancedGoalConsumer,
  type PiNativeEnhancedGoalRunInput,
  type PiNativeLiveToolOccurrence,
  type PiNativeOperationRef,
  type PiNativeResearchManifestCapture,
  type PiNativeResearchManifestCaptureInput,
  type PiNativeResearchManifestLocator,
  type PiNativeSessionForkInput,
  type PiNativeSessionForkResult,
  type PiNativeToolCall,
  type PiNativeToolExecutionResult,
  type SourceQualification,
  type WorkbenchDiscussionMaterial,
  type WorkbenchDraftRef,
} from '@closure/shared-contracts';
import { readNativeEnhancedGoalState, nativeEnhancedGoalId } from '../nativeEnhancedGoalStore';
import { consumeNativeEnhancedAttempt } from '../nativeEnhancedAttempts';
import { AtlasReadWork } from '../atlasHostProxy';
import { qualifyAtlasSyncSource } from '../atlasHostProxy';
import { atlasSyncMeteredTx, resolveAtlasSyncProposalInTx } from '../nativeAtlasSyncReview';
import { installAtlasNativeHost } from '../atlasHostProxy';
import type { AcceptedPublicationReader } from '../../../narrativeTime/acceptedPatchTimes';
import { readPromiseAuthorDocument } from '../../../foreshadow/promiseAuthorTarget';
import { isAsyncFunction } from 'node:util/types';
import {
  resolveProjectWorkIdentity,
  qualifyDerived,
  qualifySource,
  assertQualifiedSourceReadsCurrent,
} from '../../../fs/sourceObserver';
import type { DerivedAxisUsageNativeCompletions } from '../../../db/derivedAxisUsage';
import { currentCommitSeq } from '../hostFacts';
import { preparePiTextOperands } from '../piTextCarrier';
import {
  NativeResearchManifestCapture,
  readNativeResearchManifest as reopenNativeResearchManifest,
} from '../nativeResearchManifest';
import {
  type SourceUpdateResumePlan,
  assertSourceUpdateFamilyRetiredInTx,
  SOURCE_UPDATE_RESUME_KIND,
  readSourceUpdateActionHistoryInTx,
  SOURCE_UPDATE_RESUME_RESULT_KIND,
} from '../sourceUpdateResumeFacts';
import { WORKBENCH_CHILD_ROUND_REVISION } from '../workbenchChildRounds';
import { assertNativeManualChapterCurrentInTx } from '../nativeManualChapterAction';
import { readQualifiedReadContextFacts as readReadContextProjectFacts } from '../readQualifiedReadContextFacts';
import {
  assertNativeSourceUpdateCurrentInTx,
  readNativeSourceUpdateInTx,
  type NativeSourceUpdateArtifact,
  sourceUpdateOperation,
  SOURCE_UPDATE_RESULT_KIND,
  sourceUpdatePromptVariables,
} from '../sourceUpdateActions';
import { createSourceUpdateEnhancedConsumer } from '../../sourceUpdates/sourceUpdateEnhancedConsumer';
import type {
  DocSummaryNativeContext,
  DocSummaryIndexPublication,
  DocSummaryNativeRouter,
} from '../../../db/docSummaryNativeRoute';
import { DOC_SUMMARY_PROMPT } from '../../../db/docSummary';
import { getCraftKbUserDir } from '../../../db/craftKbPaths';
import { isSafePath } from '../../../core/pathGuard';
import {
  type NativeEnhancedSummaryIntake,
  readNativeEnhancedSummaryIntake,
  nativeSummaryBodyHash,
} from '../nativeEnhancedSummary';
import {
  extractJson,
  parseAxisExtraction,
  loadAgentPrompt,
  renderTemplate,
} from '@closure/desktop-agent';
import { resolveEpisodeMetaForChapter, readChapterSource } from '../../../db/chapterChunkIndexer';
import { readNativeConsumedFile } from '../../../fs/nativeConsumedFiles';
import { latestWorldGeneration } from '../../../db/worldStateRepository';
import { getPiDurableHostPorts } from '../../../core/piDurableHostPorts';
import {
  type DiscussionExecutionBudget,
  createWorkbenchDiscussionPlans,
  type DiscussionClaimOrigin,
} from '../workbenchDiscussionPlans';
import { WorkbenchDraftStore } from '../workbenchDrafts';
import { resolveWorkbenchDraftAllowAdult as allowAdult } from '../../../ipc/dualTrackShellHelpers';
import { createReadContextQuestions } from '../readContextQuestions';
import { readWorkbenchRecallIdentityFactsInTx } from '../workbenchRecallRead';
import {
  readRecoveredAuthorQuestion,
  RECOVERED_QUESTION_REVISION,
} from '../nativeRecoveredQuestion';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assertProjectRestoreAdmissionOpen } from '../../../fs/projectWriteLock';
import type { EntryId, ConversationId, Conversation } from '@earendil-works/pi-durable';
import { resolveModel } from '../../modelGateway/modelResolution';
import { resolveModelForProject } from '../../modelGateway/localOnlyPolicy';
import {
  type NativeOriginalRequestBookend,
  captureNativeOriginalRequestRecord,
} from '../nativeOriginalRequestBookend';
import {
  parseNativeLiveToolOccurrence,
  qualifyNativeOriginalAnswer,
  type NativeLiveToolProducer,
} from '../nativeOriginalRequestWitness';
import {
  isPlainObject,
  readRunBudgetFromBindingJson,
  sameRunBudgetBindingBlock,
} from '../runBudget';
import {
  type NativeConfiguredRole,
  parseNativeConfiguredRole,
  type NativeOperationSnapshot,
  OPERATION_REVISION,
  OPERATION_ORIGIN_REVISION,
  OPERATION_CALL_KEY_REVISION,
  OPERATION_LINEAGE_REVISION,
} from '../nativeOperation';
import {
  assertNativeOperationToolsSettledInTx,
  captureNativeToolManifest as captureToolManifest,
  nativeSourceHash,
  NATIVE_TOOL_PRODUCER_REVISION,
  parseNativeToolProducer,
  nativeToolSessionId,
  nativeSourceJson,
  executeNativeOperationTool,
  currentNativeToolSourceGuard,
  currentNativeToolOccurrence,
} from '../nativeOperationTool';
import {
  type NativeChapterSourceOccurrenceRow,
  readNativeChapterSourceReceiptsInTx,
  assertNativeChapterSourceReceiptsCurrent,
  nativeConsumedFileStateSchema,
  createNativeChapterSourceValidator,
} from '../../nativeChapterSourceReceipt';
import { PREPARATION_ORIGIN_MEMO } from '../nativePreparationWitness';
import { canonicalJsonHash } from '../../../core/storeRuntimeCore';
import type { BetterSqliteTransactionContext } from '../sqliteAdapter';
import {
  withNativeReadonlySnapshot,
  withNativeReadonlyConnection,
} from '../nativeReadonlySnapshot';
import {
  assertConfiguredRoleControls,
  type ClosureDialogueHost,
  exactToolSubset,
  type NativeAxisCompletionPorts,
  nativeId,
  type NativeTurnControls,
  originalThinkingControl,
  permitsNativeMode,
  type PiNativeSourceUpdatePublication,
  type PiNativeSourceUpdatePublicationInput,
  type ProjectHostState,
  type ReadContextSourceValidationScope,
  type RecallReadSetItem,
  sessionRefusal,
  type SourceUpdateRecoveryIntent,
  type SynchronousRecallConsumer,
  TURN_CONTROLS_REVISION,
} from './typesAndGuards';
import { readTurnControls } from '../piBlobStore';
import {
  readNativeSourceUpdateAxisCompletionsDetached,
  validateSourceUpdateRead,
} from './ownerReadSelectors';
import type { HostKernel } from './hostKernel';
import type { HostEnhancedAndChapterSupport } from './hostEnhancedAndChapterSupport';
import type { HostToolsAndProjection } from './hostToolsAndProjection';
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
export function createHostWorkflowSupport(deps: {
  kernel: HostKernel;
  enhanced: HostEnhancedAndChapterSupport;
  tools: HostToolsAndProjection;
}) {
  const {
    activeNativeForkTargets,
    actor,
    assertProject,
    chapterParentSourceGuards,
    completedRootReadPurpose,
    ensureHost,
    exactOperationBindingInTx,
    late,
    mapKey,
    mutable,
    nativeOwnerContext,
    nativeOwnerReaders,
    now,
    options,
    pendingNativeForks,
    projectPath,
    qualifySourceUpdateProducerInTx,
    readContextSourceValidationScope,
    readMappedConversationId,
    readNativeAuthorityChainInTx,
    readNativeBranchBudgetInTx,
    readOneShotOriginInTx,
    readOperationSourceReceiptsInTx,
    researchWriterScope,
    sourceUpdateAdmissions,
    sourceUpdateAnswerInTx,
    sourceUpdateClaimInTx,
    sourceUpdateExecutions,
    sourceUpdatePublicationInTx,
    sourceUpdateRecoveryConfigHash,
    sourceUpdateRecoveryHistoryHash,
    sourceUpdateStepFamilyInTx,
    sourceValidators,
  } = deps.kernel;
  const {
    assertSessionWitness,
    captureOriginalRequestBookend,
    chapterRecord,
    configuredRoleCap,
    enhancedSolverVisibility,
    readConfiguredOriginInTx,
    readSessionWitness,
    selectedRoleCall,
  } = deps.enhanced;
  const { assertDocumentOwnerCurrent, documentWorkIdentity } = deps.tools;
  // ── 端口实现 ──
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
        !existsSync(join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'))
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
  const sourceUpdateResumePlanInTx = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    packetHash: string,
  ): SourceUpdateResumePlan => {
    const original = assertNativeSourceUpdateCurrentInTx(tx, {
      operation,
      expectedPacketHash: packetHash,
      actor,
    });
    assertSourceUpdateFamilyRetiredInTx(tx, operation, actor);
    sourceUpdateRecoveryConfigHash(original.artifact);
    return {
      steps: original.artifact.packet.steps.map((step) => {
        const found = sourceUpdateStepFamilyInTx(tx, operation, original.artifact, step);
        let usable = false;
        if (found.answer) {
          try {
            parseAxisExtraction(found.answer.raw, step.axis);
            usable = true;
          } catch {
            /* A known settled but invalid response needs a distinct author attempt. */
          }
        }
        return {
          stepId: step.id,
          answerEntryId: usable ? found.answer!.entryId : null,
          retry: found.admitted && !usable,
        };
      }),
    };
  };
  // Arm only this closed native resume write. Its native submission/entry and
  // exact still-current plan are checked in the SDK's real commit transaction.
  const sourceUpdateResumeWriters = new WeakSet<object>();
  const sourceUpdateResumeIntents = new Map<
    string,
    { operation: PiNativeOperationRef; data: Record<string, unknown> }
  >();
  const installSourceUpdateResumeWriter = (host: ProjectHostState) => {
    if (sourceUpdateResumeWriters.has(host.runtime.adapter)) return;
    sourceUpdateResumeWriters.add(host.runtime.adapter);
    host.runtime.adapter.appendBeforeCommitHook((tx) => {
      for (const [requestId, intent] of sourceUpdateResumeIntents) {
        const original = readNativeSourceUpdateInTx(tx, { operation: intent.operation, actor });
        const row = tx.getSync<{ record: string; commit_seq: number }>(
          "SELECT e.record,e.commit_seq FROM entries e JOIN submissions s ON json_extract(s.record,'$.entry')=e.id WHERE s.conversation_id=? AND s.request_id=?",
          Number(original.conversationId),
          requestId,
        );
        if (!row) continue;
        if (host.runtime.services.isLatched())
          return sessionRefusal('native-source-update-resume-admission-latched');
        const entry: unknown = JSON.parse(row.record);
        if (
          !isPlainObject(entry) ||
          entry.kind !== SOURCE_UPDATE_RESUME_KIND ||
          nativeSourceHash(entry.data) !== nativeSourceHash(intent.data) ||
          row.commit_seq !== currentCommitSeq(tx)
        )
          return sessionRefusal('native-source-update-resume-write-conflict');
        const history = readSourceUpdateActionHistoryInTx(tx, intent.operation, actor);
        if (
          !history.latest ||
          history.latest.id !== entry.id ||
          history.latest.data.nonce !== intent.data.nonce ||
          history.terminal
        )
          return sessionRefusal('native-source-update-resume-write-not-owner');
        if (
          nativeSourceHash(
            sourceUpdateResumePlanInTx(tx, intent.operation, original.packetHash),
          ) !== nativeSourceHash(intent.data.plan)
        )
          return sessionRefusal('native-source-update-resume-plan-changed');
      }
    });
  };
  const sourceUpdateValidate =
    (artifact: NativeSourceUpdateArtifact, operation: PiNativeOperationRef) => async () =>
      validateSourceUpdateRead(
        artifact,
        operation,
        async (input) => {
          const host = await ensureHost();
          return host.runtime.adapter.transactionSyncQueued((tx) =>
            readOperationSourceReceiptsInTx(
              host,
              tx,
              input.operation,
              input.expectedSourceRevisions,
            ),
          );
        },
        options.resolveExternalModel ?? resolveModel,
      );
  const readSourceUpdateAxisCompletions: NativeAxisCompletionPorts['readNativeSourceUpdateAxisCompletions'] =
    async (input, captureFinalRead) => {
      assertProject(input.operation.projectPath);
      const host = await ensureHost();
      return readNativeSourceUpdateAxisCompletionsDetached(
        input,
        actor,
        captureFinalRead,
        options.resolveExternalModel ?? resolveModel,
        (tx) => {
          if (
            host.closed ||
            host.runtime.services.isLatched() ||
            sourceUpdateExecutions.has(nativeSourceHash(input.operation)) ||
            sourceUpdateAdmissions.has(input.operation.sessionId)
          )
            return sessionRefusal('native-source-update-axis-read-in-progress');
          host.runtime.owner.guard(tx);
        },
        nativeOwnerContext(host),
      );
    };
  const readSourceUpdatePublication = async (
    supplied:
      | PiNativeSourceUpdatePublicationInput
      | {
          expectedSource: import('@closure/shared-contracts').SourceRef;
          episodeId: string;
          generation: number;
        },
    captureFinalRead?: (assertCurrent: () => void, assertSourcesCurrent: () => void) => void,
    authorContext?: import('../../../narrativeTime/scenePlanService').ScenePlanHostContext,
    work?: import('../../../db/narrativeReadQualification').NarrativeReadWork,
  ): Promise<PiNativeSourceUpdatePublication> => {
    const input = structuredClone(supplied);
    const authorInput = 'expectedSource' in input ? input : undefined;
    const modelInput = 'operation' in input ? input : undefined;
    const expectedGeneration = modelInput?.expectedGeneration ?? {
      episodeId: authorInput!.episodeId,
      generation: authorInput!.generation,
    };
    assertProject(modelInput?.operation.projectPath ?? projectPath);
    const modelOccurrence = modelInput
      ? parseNativeLiveToolOccurrence(modelInput.toolOccurrence)
      : undefined;
    const allowedPublicationTool =
      modelOccurrence?.toolName === 'query_promise' ||
      modelOccurrence?.toolName === 'query_story' ||
      modelOccurrence?.toolName === 'recall_story' ||
      modelOccurrence?.toolName === 'inspect_plot';
    if (
      modelInput &&
      (!allowedPublicationTool || !/^[0-9a-f]{64}$/.test(modelInput.expectedContextSha256))
    )
      return sessionRefusal('native-publication-read-selector-invalid');
    if (
      !expectedGeneration.episodeId ||
      !Number.isSafeInteger(expectedGeneration.generation) ||
      expectedGeneration.generation < 1
    )
      return sessionRefusal('native-publication-read-selector-invalid');
    if (authorInput) {
      if (!authorContext || authorContext.source !== 'user')
        return sessionRefusal('native-publication-read-author-capture-required');
      await authorContext.assertCurrent();
      authorContext.signal?.throwIfAborted();
      work?.charge('sourceReads');
      readPromiseAuthorDocument(projectPath, authorInput.expectedSource);
    }
    const host = modelInput || work ? mutable.state : await ensureHost();
    if (!host || host.closed) return sessionRefusal('native-publication-read-live-owner-required');
    const nativeRead = modelInput
      ? await (async () => {
          const { operation } = modelInput;
          const occurrence = modelOccurrence!;
          const originalRead = captureOriginalRequestBookend({
            ...operation,
            toolOccurrence: occurrence,
          });
          const resolved = await readContextQuestions.resolve({
            operation,
            toolOccurrence: occurrence,
            expectedContextSha256: modelInput.expectedContextSha256,
          });
          if (resolved.status !== 'qualified')
            return sessionRefusal('native-publication-read-context-unavailable');
          return {
            operation,
            occurrence,
            originalRead,
            resolved,
            expectedContext: nativeSourceHash(resolved.context),
          };
        })()
      : undefined;
    const authorBasis = () => {
      if (!authorInput || !authorContext)
        return sessionRefusal('native-publication-read-author-capture-required');
      authorContext.signal?.throwIfAborted();
      work?.charge('sourceReads');
      const { document } = readPromiseAuthorDocument(projectPath, authorInput.expectedSource);
      const episodes = orderedChapterEpisodes(document.episode_outlines);
      if (!episodes) return sessionRefusal('native-publication-read-author-structure-unavailable');
      // A fixed author view needs only actual episode membership. This is deliberately
      // NOT a NativeReadContext: no original/answer/POV/T grant is constructed.
      return {
        workId: document.meta.id,
        h: { kind: 'whole-book-author-plan' as const },
        presentationOrder: { orderedEpisodeIds: episodes.map((row) => row.id) },
      };
    };
    const readers = nativeOwnerReaders,
      context = nativeOwnerContext(host);
    const readPublicationInTx = (
      tx: BetterSqliteTransactionContext,
      currentContext: {
        workId: string;
        h: NativeReadContext['h'];
        presentationOrder: { orderedEpisodeIds: readonly string[] };
      },
    ) => {
      work?.charge('sourceReads');
      const identity = resolveProjectWorkIdentity(projectPath);
      if (!identity.ok || currentContext.workId !== identity.identity.workId)
        return sessionRefusal('native-publication-read-work-mismatch');
      work?.charge('sourceReads');
      const generation = latestWorldGeneration(
        identity.identity.registryId,
        expectedGeneration.episodeId,
      );
      if (
        !generation ||
        generation.status !== 'published' ||
        generation.generation !== expectedGeneration.generation
      )
        return sessionRefusal('native-publication-read-generation-changed');
      const detail = generation.recipe?.detail;
      if (
        generation.recipe?.taskType !== 'extraction' ||
        !isPlainObject(detail) ||
        detail.purpose !== 'source-update' ||
        typeof detail.actionId !== 'string'
      )
        return sessionRefusal('native-publication-read-publisher-unavailable');
      const publisher = sourceUpdateOperation(projectPath, detail.actionId);
      if (nativeRead && nativeSourceHash(publisher) === nativeSourceHash(nativeRead.operation))
        return sessionRefusal('native-publication-read-distinct-query-required');
      work?.charge('sourceReads');
      const source = readNativeSourceUpdateInTx(tx, { operation: publisher, actor });
      const current = source;
      // A supplies historical accepted evidence. Its present read policy still
      // applies; its old execution input/model/cancel clocks are not renewed.
      work?.charge('sourceReads');
      const readPolicy = tx.getSync<{
        actor: string;
        project_path: string;
        permissions_json: string;
      }>(
        "SELECT actor,project_path,permissions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
        source.conversationId,
      );
      const permissions: unknown = readPolicy && JSON.parse(readPolicy.permissions_json);
      if (
        !readPolicy ||
        readPolicy.actor !== actor ||
        readPolicy.project_path !== projectPath ||
        !Array.isArray(permissions) ||
        !permissions.every((item) => typeof item === 'string') ||
        !permitsNativeMode(permissions, 'readonly')
      )
        return sessionRefusal('native-publication-read-publisher-read-denied');
      work?.charge('sourceReads');
      readers.exactOperationBindingInTx(context, tx, publisher, 'history');
      work?.charge('sourceReads');
      const history = readSourceUpdateActionHistoryInTx(tx, publisher, actor);
      if (history.terminal?.data.state !== 'completed')
        return sessionRefusal('native-publication-read-publisher-uncompleted');
      work?.charge('sourceReads');
      assertSourceUpdateFamilyRetiredInTx(tx, publisher, actor);
      const selections = current.artifact.packet.selections.filter(
        (item) => item.episodeId === expectedGeneration.episodeId,
      );
      if (
        selections.length !== 1 ||
        nativeSourceHash(current.artifact.packet.work) !== nativeSourceHash(identity.identity)
      )
        return sessionRefusal('native-publication-read-selection-mismatch');
      const selected = selections[0],
        chapterId = selected.chapterId;
      const ordinal = currentContext.presentationOrder.orderedEpisodeIds.indexOf(
        selected.episodeId,
      );
      if (!chapterReadEligibility(currentContext.h, ordinal).eligible)
        return sessionRefusal('native-publication-read-outside-scope');
      const steps = current.artifact.packet.steps.filter((step) => step.chapterId === chapterId);
      if (!current.artifact.modelCapture || steps.length !== worldPatchAxisSchema.options.length)
        return sessionRefusal('native-publication-read-answer-family-unavailable');
      const enhancedProof =
        detail.enhancedCandidate === undefined
          ? undefined
          : isPlainObject(detail.enhancedCandidate) &&
              detail.enhancedCandidate.goalKey === `world:${chapterId}` &&
              typeof detail.enhancedCandidate.candidateSha256 === 'string'
            ? {
                goalKey: detail.enhancedCandidate.goalKey as string,
                candidateSha256: detail.enhancedCandidate.candidateSha256,
              }
            : sessionRefusal('native-publication-read-enhanced-provenance-invalid');
      if (enhancedProof) {
        const goal = readNativeEnhancedGoalState(tx, {
          operation: publisher,
          goalKey: enhancedProof.goalKey,
        })?.state;
        if (
          !goal?.completed ||
          goal.publication.status !== 'confirmed' ||
          goal.candidate?.hash !== enhancedProof.candidateSha256
        )
          return sessionRefusal('native-publication-read-enhanced-goal-uncompleted');
      }
      const answers = steps.flatMap((step) => {
        work?.charge('sourceReads');
        const answer = readers.sourceUpdateAnswerInTx(tx, publisher, current.artifact, step);
        if (!answer)
          return enhancedProof ? [] : sessionRefusal('native-publication-read-answer-unavailable');
        work?.charge('sourceReads');
        const entry = chapterRecord(tx, 'entries', Number(answer.entryId));
        const model =
          isPlainObject(entry) && Array.isArray(entry.model) && entry.model.length === 1
            ? entry.model[0]
            : undefined;
        if (!isPlainObject(entry) || !isPlainObject(model) || model.stopReason !== 'stop')
          return sessionRefusal('native-publication-read-answer-incomplete');
        return [{ answer, conversationId: String(entry!.conversationId), step }];
      });
      work?.charge('sourceReads');
      const publicationParams = readers.sourceUpdatePublicationInTx(
        tx,
        publisher,
        current.artifact,
        chapterId,
        enhancedProof,
      );
      if (
        nativeSourceHash(generation.recipe) !==
          nativeSourceHash(publicationParams.generation.recipe) ||
        nativeSourceHash(generation.axisOutcomes) !==
          nativeSourceHash(publicationParams.generation.axisOutcomes) ||
        generation.basis?.draftSha256 !== publicationParams.generation.basis?.draftSha256 ||
        !selected.sourceRefs.every((ref) =>
          generation.basis?.sourceRefs?.some(
            (value) => nativeSourceHash(value) === nativeSourceHash(ref),
          ),
        )
      )
        return sessionRefusal('native-publication-read-generation-payload-mismatch');
      const invocationKey = enhancedProof
        ? `world:${chapterId}:${enhancedProof.candidateSha256}`
        : `world:${chapterId}`;
      const sessionId = `native-operation-tool:${source.conversationId}:${publisher.originalRequestId}:source-update-world-generation:write_world_events:${invocationKey}`;
      const occurrenceKey = `${sessionId}:leaf`;
      work?.charge('sourceReads');
      const row = tx.getSync<NativeChapterSourceOccurrenceRow>(
        'SELECT occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,authority_json,evidence_json,result_json FROM closure_pi_occurrences WHERE occurrence_key=?',
        occurrenceKey,
      );
      if (
        !row ||
        row.status !== 'confirmed' ||
        row.origin !== 'native-operation-tool' ||
        row.tool_id !== 'write_world_events' ||
        row.session_id !== sessionId
      )
        return sessionRefusal('native-publication-read-occurrence-unavailable');
      const authority = JSON.parse(row.authority_json ?? 'null');
      if (
        !isPlainObject(authority) ||
        authority.actor !== actor ||
        authority.projectPath !== projectPath ||
        !isPlainObject(authority.revisions)
      )
        return sessionRefusal('native-publication-read-occurrence-authority-mismatch');
      work?.charge('sourceReads');
      const own = tx.getSync<{ actor: string; project_path: string; revisions_json: string }>(
        "SELECT actor,project_path,revisions_json FROM closure_pi_authority WHERE scope='session' AND scope_id=?",
        sessionId,
      );
      if (
        !own ||
        own.actor !== actor ||
        own.project_path !== projectPath ||
        JSON.parse(own.revisions_json)[NATIVE_TOOL_PRODUCER_REVISION] !==
          authority.revisions[NATIVE_TOOL_PRODUCER_REVISION]
      )
        return sessionRefusal('native-publication-read-occurrence-authority-unavailable');
      const nativeProducer = parseNativeToolProducer(
        authority.revisions[NATIVE_TOOL_PRODUCER_REVISION],
      );
      work?.charge('sourceReads');
      const qualified = readers.qualifySourceUpdateProducerInTx(tx, nativeProducer);
      if (
        qualified.packetHash !== current.packetHash ||
        nativeSourceHash(nativeProducer.operation) !== nativeSourceHash(publisher) ||
        nativeToolSessionId(nativeProducer) !== sessionId ||
        nativeProducer.toolId !== row.tool_id ||
        nativeProducer.paramsHash !== row.params_hash ||
        nativeProducer.manifestRevision !== row.manifest_revision
      )
        return sessionRefusal('native-publication-read-producer-mismatch');
      work?.charge('sourceReads');
      const receipts = readNativeChapterSourceReceiptsInTx(tx, {
        operation: publisher,
        actor,
        projectPath,
        sessionIds: [sessionId],
        qualifyOccurrence: (value) => value.occurrence_key === occurrenceKey,
      });
      const receipt = receipts[0];
      if (receipts.length !== 1 || receipt.kind !== 'native-chapter-source-mutation')
        return sessionRefusal('native-publication-read-mutation-unavailable');
      const result = JSON.parse(row.result_json ?? 'null'),
        metadata = isPlainObject(result) ? result.metadata : undefined;
      if (
        !isPlainObject(metadata) ||
        metadata.ok !== true ||
        metadata.published !== true ||
        metadata.generationStatus !== 'published' ||
        metadata.episodeId !== generation.episodeId ||
        metadata.generation !== generation.generation
      )
        return sessionRefusal('native-publication-read-result-generation-mismatch');
      const completion: DerivedAxisUsageNativeCompletions = {
        operation: publisher,
        packetHash: current.packetHash,
        chapterId,
        steps: answers.map(({ answer, conversationId, step }) => ({
          stepId: step.id,
          invocationKey: step.invocationKey,
          conversationId,
          nativeEntryId: answer.entryId,
          inputSha256: step.inputSha256,
          systemSha256: step.systemSha256,
          outputSha256: createHash('sha256').update(answer.raw).digest('hex'),
        })),
      };
      return {
        artifact: current.artifact,
        generation,
        selected,
        completion,
        original: {
          entry: current.entry,
          submission: current.submission,
          binding: current.binding,
          readPolicy,
          history: readers.sourceUpdateRecoveryHistoryHash(history),
          terminal: history.terminal,
        },
        params: publicationParams,
        publication: {
          invocationKey,
          occurrenceKey,
          paramsHash: row.params_hash,
          manifestRevision: row.manifest_revision,
          receipt,
        },
        row,
        producer: nativeProducer,
      };
    };
    const takeAuthorInTx = (tx: BetterSqliteTransactionContext) => {
      if (
        mutable.state !== host ||
        mutable.closing ||
        mutable.restoreOwner ||
        host.closed ||
        host.runtime.services.isLatched()
      )
        return sessionRefusal('native-publication-read-author-owner-unavailable');
      assertProjectRestoreAdmissionOpen(projectPath);
      host.runtime.owner.guard(tx);
      return readPublicationInTx(tx, authorBasis());
    };
    const take = () =>
      withNativeReadonlySnapshot(projectPath, (tx) => {
        if (authorInput) return takeAuthorInTx(tx);
        if (!nativeRead || !modelInput)
          return sessionRefusal('native-publication-read-live-query-required');
        const { originalRead, operation, occurrence, expectedContext } = nativeRead;
        originalRead.assertCurrent();
        const read = readQuestionOperationBindingInTx(host, tx, operation, occurrence);
        const producer = read.liveProducer;
        if (!producer) return sessionRefusal('native-publication-read-live-query-required');
        const task = chapterRecord(tx, 'tasks', producer.toolTaskId);
        const params =
          isPlainObject(task) && isPlainObject(task.state) && isPlainObject(task.state.checkpoint)
            ? task.state.checkpoint.arguments
            : undefined;
        const validPublicationQuery =
          isPlainObject(params) &&
          (occurrence.toolName === 'query_story' ||
            (occurrence.toolName === 'query_promise' && params.projection === 'actual-progress') ||
            (occurrence.toolName === 'recall_story' &&
              (params.mode === undefined ||
                params.mode === 'search' ||
                params.mode === 'expand')) ||
            (occurrence.toolName === 'inspect_plot' &&
              (params.mode === 'promise' || params.mode === 'bundle') &&
              (params.promiseProjection === 'actual-progress' ||
                (isPlainObject(params.params) && params.params.projection === 'actual-progress'))));
        if (!validPublicationQuery) return sessionRefusal('native-publication-read-query-mismatch');
        const currentContext = readContextQuestions.resolveInTx(tx, {
          operation,
          toolOccurrence: occurrence,
          expectedContextSha256: modelInput.expectedContextSha256,
        });
        if (
          currentContext.status !== 'qualified' ||
          nativeSourceHash(currentContext.context) !== expectedContext
        )
          return sessionRefusal('native-publication-read-context-changed');
        return readPublicationInTx(tx, currentContext.context);
      });
    const takeSources = () =>
      withNativeReadonlySnapshot(projectPath, (tx) => {
        if (authorInput) return takeAuthorInTx(tx);
        if (!nativeRead || !modelInput)
          return sessionRefusal('native-publication-read-live-query-required');
        const { resolved, expectedContext } = nativeRead;
        // The selected author's context remains source provenance. The live caller
        // above and the archive's completed-child/query proof keep their own identity.
        const currentContext = readContextQuestions.resolveInTx(tx, {
          operation: {
            projectPath,
            sessionId: resolved.context.sessionId,
            originalRequestId: resolved.context.originalRequestId,
          },
          expectedContextSha256: modelInput.expectedContextSha256,
        });
        if (
          currentContext.status !== 'qualified' ||
          nativeSourceHash(currentContext.context) !== expectedContext
        )
          return sessionRefusal('native-publication-read-context-changed');
        return readPublicationInTx(tx, currentContext.context);
      });
    const captured = take(),
      pinned = nativeSourceHash(captured);
    const product: import('@closure/shared-contracts').SourceRef = {
      work: captured.artifact.packet.work,
      domain: 'world-generation',
      sourceId: expectedGeneration.episodeId,
      clock: 'source-generation',
      revision: `${expectedGeneration.generation}:published`,
      locator: {
        kind: 'world-generation',
        key: `${expectedGeneration.episodeId}#${expectedGeneration.generation}`,
      },
    };
    work?.charge('sourceReads');
    const qualification = await qualifyDerived({ projectPath, product });
    if (authorContext) {
      await authorContext.assertCurrent();
      authorContext.signal?.throwIfAborted();
    }
    if (
      qualification.status !== 'current' ||
      nativeSourceHash(qualification.product) !== nativeSourceHash(product)
    )
      return sessionRefusal('native-publication-read-derived-not-current');
    const qualifications: SourceQualification[] = qualification.dependencies.map(
      (item) => item.qualification,
    );
    const refs = new Map(
      captured.artifact.packet.selections
        .flatMap((item) => item.sourceRefs)
        .map((ref) => [nativeSourceHash(ref), ref]),
    );
    for (const ref of refs.values()) {
      work?.charge('sourceReads');
      const qualified = await qualifySource({ projectPath, ref });
      if (authorContext) {
        await authorContext.assertCurrent();
        authorContext.signal?.throwIfAborted();
      }
      if (qualified.status !== 'current')
        return sessionRefusal('native-publication-read-source-not-current');
      qualifications.push(qualified);
    }
    work?.charge('sourceReads');
    const mapping = await resolveEpisodeMetaForChapter(projectPath, captured.selected.chapterId);
    if (
      mapping.episodeId !== captured.selected.episodeId ||
      mapping.episodeIndex !== captured.selected.episodeIndex
    )
      return sessionRefusal('native-publication-read-mapping-changed');
    const assertSourcesCurrent = () => {
      for (const _qualification of qualifications) work?.charge('sourceReads');
      assertQualifiedSourceReadsCurrent(qualifications);
      for (const file of captured.artifact.files) {
        work?.charge('sourceReads');
        if (
          nativeSourceHash(
            readNativeConsumedFile(
              join(projectPath, 'chapters', `${file.chapterId}.md`),
              projectPath,
            ).source,
          ) !== nativeSourceHash(file.source)
        )
          return sessionRefusal('native-publication-read-chapter-drift');
      }
      if (nativeSourceHash(takeSources()) !== pinned)
        return sessionRefusal('native-publication-read-native-facts-changed');
    };
    const assertCurrent = () => {
      assertSourcesCurrent();
      if (!authorInput && nativeSourceHash(take()) !== pinned)
        return sessionRefusal('native-publication-read-native-facts-changed');
    };
    if (authorContext) {
      await authorContext.assertCurrent();
      authorContext.signal?.throwIfAborted();
    }
    assertCurrent();
    captureFinalRead?.(assertCurrent, assertSourcesCurrent);
    return {
      operation: captured.completion.operation,
      packetHash: captured.completion.packetHash,
      originalEntryId: String(captured.original.entry.id),
      chapterId: captured.selected.chapterId,
      episodeId: captured.generation.episodeId,
      generation: captured.generation.generation,
      product,
      qualification,
      answers: captured.completion,
      publication: captured.publication,
      ...(captured.params.sourceAnnotations === undefined
        ? {}
        : { sourceAnnotations: captured.params.sourceAnnotations }),
    };
  };

  const assertSourceUpdateRecoveryInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    packetHash: string,
  ) => {
    if (host.closed || host.runtime.services.isLatched())
      return sessionRefusal('native-source-update-reconcile-owner-unavailable');
    host.runtime.owner.guard(tx);
    if (
      sourceUpdateExecutions.has(nativeSourceHash(operation)) ||
      sourceUpdateAdmissions.has(operation.sessionId) ||
      host.activeTurns.size
    )
      return sessionRefusal('native-source-update-reconcile-in-progress');
    const plan = sourceUpdateResumePlanInTx(tx, operation, packetHash);
    const history = readSourceUpdateActionHistoryInTx(tx, operation, actor);
    const authority = history.original.binding.authority;
    if (!isPlainObject(authority) || !isPlainObject(authority.revisions))
      return sessionRefusal('native-source-update-reconcile-authority-unavailable');
    const revisions = authority.revisions as Record<string, string>;
    assertNativeChapterSourceReceiptsCurrent(
      projectPath,
      revisions,
      history.original.artifact.modelCapture
        ? readOperationSourceReceiptsInTx(host, tx, operation, revisions)
        : [],
    );
    return { history, plan, configHash: sourceUpdateRecoveryConfigHash(history.original.artifact) };
  };

  const sourceUpdateRecoveryIntents = new Map<string, SourceUpdateRecoveryIntent>();
  const sourceUpdateRecoveryWriters = new WeakSet<object>();
  const installSourceUpdateRecoveryWriter = (host: ProjectHostState) => {
    if (sourceUpdateRecoveryWriters.has(host.runtime.adapter)) return;
    sourceUpdateRecoveryWriters.add(host.runtime.adapter);
    host.runtime.adapter.appendBeforeCommitHook((tx) => {
      for (const intent of sourceUpdateRecoveryIntents.values()) {
        const row = tx.getSync<{ record: string; commit_seq: number }>(
          "SELECT e.record,e.commit_seq FROM entries e JOIN submissions s ON json_extract(s.record,'$.entry')=e.id WHERE s.conversation_id=? AND s.request_id=?",
          Number(intent.conversationId),
          intent.requestId,
        );
        if (!row || row.commit_seq !== currentCommitSeq(tx)) continue;
        const history = readSourceUpdateActionHistoryInTx(tx, intent.operation, actor);
        const entry: unknown = JSON.parse(row.record);
        if (
          !isPlainObject(entry) ||
          entry.kind !==
            (intent.data.resumeActionId === undefined
              ? SOURCE_UPDATE_RESULT_KIND
              : SOURCE_UPDATE_RESUME_RESULT_KIND) ||
          nativeSourceHash(entry.data) !== nativeSourceHash(intent.data) ||
          history.terminal?.id !== entry.id ||
          sourceUpdateRecoveryHistoryHash(history) !== intent.historyHash
        )
          return sessionRefusal('native-source-update-reconcile-write-conflict');
        const current = assertSourceUpdateRecoveryInTx(
          host,
          tx,
          intent.operation,
          history.original.packetHash,
        );
        if (
          current.configHash !== intent.configHash ||
          nativeSourceHash(current.plan) !== nativeSourceHash(intent.plan)
        )
          return sessionRefusal('native-source-update-reconcile-facts-changed');
        assertQualifiedSourceReadsCurrent(intent.qualifications);
      }
    });
  };
  const sourceUpdatePublish = async (
    host: ProjectHostState,
    operation: PiNativeOperationRef,
    artifact: NativeSourceUpdateArtifact,
    chapterId: string,
    enhanced?: { goalKey: string; candidateSha256: string },
  ) => {
    const producer = await host.runtime.adapter.transactionSyncQueued((tx) => {
      const current = sourceUpdateClaimInTx(tx, operation, nativeSourceHash(artifact), true);
      assertNativeSourceUpdateCurrentInTx(tx, {
        operation,
        actor,
        expectedPacketHash: current.original.packetHash,
      });
      if (enhanced) {
        const goal = readNativeEnhancedGoalState(tx, {
          operation,
          goalKey: enhanced.goalKey,
        })?.state;
        if (
          !goal ||
          goal.completed ||
          goal.stage === 'cancelled' ||
          goal.publication.status !== 'dispatching' ||
          goal.candidate?.hash !== enhanced.candidateSha256
        )
          return sessionRefusal('native-source-update-enhanced-candidate-not-dispatching');
      }
      const params = nativeSourceJson(
        sourceUpdatePublicationInTx(tx, operation, artifact, chapterId, enhanced),
      );
      const spec = artifact.worldManifest!;
      return {
        version: 1 as const,
        operation,
        conversationId: current.original.conversationId,
        requestId: operation.originalRequestId,
        role: 'source-update-world-generation',
        toolId: 'write_world_events',
        invocationKey: enhanced
          ? `world:${chapterId}:${enhanced.candidateSha256}`
          : `world:${chapterId}`,
        lineage: [operation],
        params,
        paramsHash: nativeSourceHash(params),
        manifestRevision: spec.manifestRevision ?? nativeSourceHash(spec),
        sourceUpdateSource: {
          version: 1,
          packetHash: current.original.packetHash,
          nonce: (current.claim.data as Record<string, unknown>).nonce,
          chapterId,
          ...(enhanced ? { enhanced } : {}),
        } as Json,
      };
    });
    const validateSource = sourceUpdateValidate(artifact, operation);
    return executeNativeOperationTool({
      adapter: host.runtime.adapter,
      authority: host.runtime.authority,
      services: host.runtime.services,
      actor,
      projectPath,
      producer,
      params: producer.params,
      validateSource,
      qualify: (tx) => {
        qualifySourceUpdateProducerInTx(tx, producer);
        sourceUpdateClaimInTx(tx, operation, nativeSourceHash(artifact), true);
        assertNativeSourceUpdateCurrentInTx(tx, {
          operation,
          actor,
          expectedPacketHash: nativeSourceHash(artifact),
        });
      },
      execute: async (occurrence) => {
        const writeWorldEvents = getPiDurableHostPorts().worldEventsWrite?.writeWorldEventsHandler;
        if (typeof writeWorldEvents !== 'function')
          throw new Error(
            'core-port-unregistered:piDurableHostPorts.worldEventsWrite.writeWorldEventsHandler',
          );
        const result = (await writeWorldEvents({
          params: producer.params as Record<string, unknown>,
          projectDir: projectPath,
          sessionId: operation.sessionId,
          abort: new AbortController().signal,
        })) as { output?: string; metadata?: Record<string, unknown> };
        const mutation = result.metadata?.nativeChapterSourceMutation;
        if (
          result.metadata?.ok !== true ||
          result.metadata.published !== true ||
          mutation === undefined
        )
          throw new Error(`native-source-update-publication-unconfirmed:${result.output}`);
        // The actual producer records progress before returning. The existing leaf
        // settles only when this receipt exactly equals that committed progress.
        return {
          ...result,
          metadata: {
            ...result.metadata,
            nativeLeafDisposition: {
              status: 'confirmed',
              evidence: {
                kind: 'native-chapter-source-mutation',
                version: 1,
                operation,
                occurrenceKey: occurrence.occurrenceKey,
                toolId: producer.toolId,
                paramsHash: producer.paramsHash,
                manifestRevision: producer.manifestRevision,
                mutation,
              },
            },
          },
        };
      },
    });
  };

  const summaryContexts = new WeakMap<
    DocSummaryNativeContext['origin'],
    {
      operation: PiNativeOperationRef;
      toolId: 'setting_md_update' | 'save_craft_doc';
      filePath: string;
      producer: NativeEnhancedSummaryIntake['producer'];
      bindingSha256: string;
      cancelGeneration: number;
      signal: AbortSignal;
    }
  >();
  const summaryBindingHash = (root: ReturnType<typeof exactOperationBindingInTx>) =>
    nativeSourceHash({
      snapshot: root.snapshot,
      block: root.rawBlock,
      revisions: root.revisions,
      conversationId: root.conversationId,
    });
  const summaryOccurrenceInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    intake: NativeEnhancedSummaryIntake,
  ) => {
    const root = exactOperationBindingInTx(host, tx, intake.ref.operation, 'history');
    if (summaryBindingHash(root) !== intake.bindingSha256)
      throw new Error('native-summary-original-binding-changed');
    const authority = host.runtime.authority.adjudicateInTx(
      tx,
      'conversation',
      root.conversationId,
      { actor, expectedProjectPath: projectPath },
    );
    if (!authority.ok || authority.binding.cancelGeneration !== intake.cancelGeneration)
      throw new Error('native-summary-original-authority-changed');
    const row = tx.getSync<{ record: string; status: string }>(
      'SELECT record,status FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(root.conversationId),
      intake.ref.operation.originalRequestId,
    );
    const assistant = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM entries WHERE id=?',
        Number(intake.occurrence.sourceMessageId.slice(3)),
      )?.record ?? 'null',
    );
    const generation = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', intake.producer.taskId)
        ?.record ?? 'null',
    );
    const call = assistant?.model?.[0]?.content?.filter(
      (part: { type?: string }) => part.type === 'toolCall',
    )[intake.occurrence.callIndex];
    if (
      !row ||
      assistant?.byTaskId !== intake.producer.taskId ||
      String(assistant.conversationId) !== root.conversationId ||
      generation?.kind !== 'pi.generation' ||
      generation.abortRequested !== false ||
      String(generation.conversationId) !== root.conversationId ||
      call?.id !== intake.occurrence.callId ||
      call?.name !== intake.toolId ||
      nativeSourceHash(call.arguments) !== intake.producer.paramsHash
    )
      throw new Error('native-summary-original-producer-changed');
    return { root, occurrence: row.status === 'done' ? undefined : intake.occurrence };
  };
  const prepareNativeDocSummaryContext: ClosureDialogueHost['prepareNativeDocSummaryContext'] =
    async ({ context: ctx, toolId, filePath }) => {
      assertProject(ctx.projectDir);
      ctx.abort.throwIfAborted();
      const ref = ctx.nativeTurnReference;
      if (!ref) return undefined;
      if (ref.sessionId !== ctx.sessionId || ref.toolOccurrence?.toolName !== toolId)
        throw new Error('native-summary-original-tool-required');
      const target = resolve(filePath);
      if (toolId === 'setting_md_update') {
        if (!isSafePath(resolve(projectPath, 'settings'), target))
          throw new Error('native-summary-setting-path-denied');
      } else if (!isSafePath(getCraftKbUserDir(), target))
        throw new Error('native-summary-craft-path-denied');
      await ctx.validateReadContext?.();
      const host = await ensureHost();
      const operation = {
        projectPath,
        sessionId: ref.sessionId,
        originalRequestId: ref.originalRequestId,
      };
      const captured = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const root = exactOperationBindingInTx(host, tx, operation, false, ref.toolOccurrence);
        const witness = nativeOwnerReaders.readReadContextOperationBindingInTx(
            nativeOwnerContext(host),
            tx,
            operation,
            ref.toolOccurrence,
          ),
          producer = witness.liveProducer;
        if (!producer?.paramsHash) throw new Error('native-summary-original-producer-required');
        const controls = readTurnControls<NativeTurnControls>(
          root.revisions[TURN_CONTROLS_REVISION],
          { projectPath },
        )!;
        if (!controls.toolManifest?.some((tool) => tool.id === toolId))
          throw new Error('native-summary-original-tool-not-enabled');
        const assistant = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            Number(ref.toolOccurrence!.sourceMessageId.slice(3)),
          )?.record ?? 'null',
        );
        const call = assistant?.model?.[0]?.content?.filter(
          (part: { type?: string }) => part.type === 'toolCall',
        )[ref.toolOccurrence!.callIndex];
        const params = { ...ctx.params };
        if (toolId === 'setting_md_update') {
          if (Object.hasOwn(call?.arguments ?? {}, 'autoApply'))
            params.autoApply = call.arguments.autoApply;
          else delete params.autoApply;
        }
        if (nativeSourceHash(params) !== producer.paramsHash)
          throw new Error('native-summary-original-params-mismatch');
        const selection = root.snapshot.roles['setting-summary'];
        if (!selection) return undefined;
        const planId = root.snapshot.planId;
        if (!planId || (ref.runPlan && ref.runPlan.planId !== planId))
          throw new Error('native-summary-original-plan-mismatch');
        const current = host.runtime.authority.adjudicateInTx(
          tx,
          'conversation',
          root.conversationId,
          { actor, expectedProjectPath: projectPath },
        );
        if (!current.ok) throw new Error('native-summary-original-authority-unavailable');
        return {
          root,
          planId,
          producer: {
            taskId: producer.taskId,
            toolTaskId: producer.toolTaskId,
            paramsHash: producer.paramsHash,
          },
          cancelGeneration: current.binding.cancelGeneration,
        };
      });
      if (!captured) return undefined;
      const context: DocSummaryNativeContext = {
        projectPath,
        originalRequestId: ref.originalRequestId,
        origin: Object.freeze({
          sessionId: ref.sessionId,
          originalRequestId: ref.originalRequestId,
          requireNativeParent: true,
          toolOccurrence: Object.freeze(structuredClone(ref.toolOccurrence)),
        }),
        runPlan: { planId: captured.planId },
        abortSignal: ctx.abort,
        enhancedArmed: false,
      };
      summaryContexts.set(context.origin, {
        operation,
        toolId,
        filePath: target,
        producer: captured.producer,
        bindingSha256: summaryBindingHash(captured.root),
        cancelGeneration: captured.cancelGeneration,
        signal: ctx.abort,
      });
      return context;
    };
  const buildEnhancedSummaryConsumer = async (
    host: ProjectHostState,
    intake: NativeEnhancedSummaryIntake,
    publication: DocSummaryIndexPublication,
    signal: AbortSignal,
  ) => {
    const qualify = async () => {
      signal.throwIfAborted();
      const saved = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const value = readNativeEnhancedSummaryIntake(tx, intake.ref);
        if (!value || nativeSourceHash(value) !== nativeSourceHash(intake))
          throw new Error('native-summary-capture-unavailable');
        summaryOccurrenceInTx(host, tx, value);
        return readNativeEnhancedGoalState(tx, intake.ref)?.state;
      });
      if (saved?.publication.status === 'confirmed' && saved.candidate) {
        if (
          !(await publication.validatePublished({
            data: saved.candidate.data as Readonly<Record<string, Json>>,
            receipt: saved.publication.receipt as Json,
          }))
        )
          throw new Error('native-summary-publication-changed');
      } else if (saved?.publicationHistory?.length) {
        const prior = saved.publicationHistory.at(-1)!;
        if (
          !(await publication.preparePublishedRevision?.({
            data: prior.candidate.data as Readonly<Record<string, Json>>,
            candidateSha256: prior.candidate.hash,
            receipt: prior.receipt,
          }))
        )
          throw new Error('native-summary-revision-source-changed');
      } else await publication.assertCurrent();
    };
    const consumer: PiNativeEnhancedGoalConsumer = {
      ...publication,
      executeTool: async () => {
        throw new Error('native-summary-original-tool-manifest-empty');
      },
      normal: async (attempt) => {
        await qualify();
        const state = await host.runtime.adapter.transactionSyncQueued(
          (tx) => readNativeEnhancedGoalState(tx, intake.ref)?.state,
        );
        if (
          state?.normalAttempts === 1 &&
          attempt.strategy === 'normal' &&
          intake.cachedText !== undefined
        )
          return { kind: 'candidate', data: { summary: intake.cachedText } };
        const current = await host.runtime.adapter.transactionSyncQueued((tx) =>
          summaryOccurrenceInTx(host, tx, intake),
        );
        const answer = await selectedRoleCall(
          host,
          {
            operation: intake.ref.operation,
            source: 'doc-summary',
            role: 'setting-summary',
            invocationKey: `${nativeEnhancedGoalId(intake.ref)}:${state?.normalAttempts ?? 0}`,
            attempt: 1,
            systemPrompt: DOC_SUMMARY_PROMPT,
            userContent: intake.body,
            abort: signal,
            validateSource: qualify,
            ...(current.occurrence ? { toolOccurrence: current.occurrence } : {}),
          },
          {
            kind: 'operation',
            operation: intake.ref.operation,
            role: 'setting-summary',
            ...(current.occurrence ? { toolOccurrence: current.occurrence } : {}),
            ...(attempt.attempt
              ? {
                  enhanced: consumeNativeEnhancedAttempt(
                    attempt.attempt,
                    intake.ref.operation,
                    'setting-summary',
                  ),
                }
              : {}),
          },
        );
        const text = answer.content.replace(/\s*\n+\s*/g, ' ').trim();
        return text
          ? {
              kind: 'candidate',
              data: { summary: text },
              ...(answer.operation ? { operation: answer.operation } : {}),
            }
          : { kind: 'failed' };
      },
    };
    return { consumer, validateSource: qualify };
  };
  const routeNativeDocSummary: DocSummaryNativeRouter = async (input) => {
    assertProject(input.projectPath);
    input.abortSignal.throwIfAborted();
    const captured = summaryContexts.get(input.origin);
    if (
      !captured ||
      captured.signal.aborted ||
      input.originalRequestId !== captured.operation.originalRequestId ||
      input.origin.sessionId !== captured.operation.sessionId ||
      input.origin.originalRequestId !== captured.operation.originalRequestId ||
      resolve(input.target.filePath) !== captured.filePath ||
      input.target.kind !== (captured.toolId === 'setting_md_update' ? 'setting-md' : 'craft-md') ||
      nativeSummaryBodyHash(input.body) !== input.target.bodySha256
    )
      throw new Error('native-summary-original-context-unqualified');
    const host = await ensureHost();
    const root = await host.runtime.adapter.transactionSyncQueued((tx) =>
      exactOperationBindingInTx(host, tx, captured.operation, false, input.origin.toolOccurrence),
    );
    if (summaryBindingHash(root) !== captured.bindingSha256)
      throw new Error('native-summary-original-binding-changed');
    if (input.runPlan.planId !== root.snapshot.planId)
      throw new Error('native-summary-original-context-changed');
    const selection = parseNativeConfiguredRole(root.snapshot.roles['setting-summary']);
    if (
      selection.modelRef.keyId !== input.model.keyId ||
      selection.modelRef.modelId !== input.model.modelId
    )
      throw new Error('native-summary-frozen-model-changed');
    // Background best-effort document summaries stay decoupled from closure_pi_enhanced_goals
    // even when enhancedGeneration / safetyRefusalFallback is enabled on the session.
    const answer = await selectedRoleCall(
      host,
      {
        operation: captured.operation,
        role: 'setting-summary',
        source: 'doc-summary',
        invocationKey: nativeSourceHash(input.target),
        attempt: 1,
        systemPrompt: DOC_SUMMARY_PROMPT,
        userContent: input.body,
        abort: input.abortSignal,
        validateSource: () => input.indexPublication.assertCurrent(),
        toolOccurrence: input.origin.toolOccurrence,
      },
      {
        kind: 'operation',
        operation: captured.operation,
        role: 'setting-summary',
        toolOccurrence: input.origin.toolOccurrence,
      },
    );
    return { kind: 'candidate', text: answer.content };
  };

  const buildEnhancedWorldConsumer = async (
    host: ProjectHostState,
    operation: PiNativeOperationRef,
    chapterId: string,
    signal: AbortSignal,
  ) => {
    const original = await host.runtime.adapter.transactionSyncQueued((tx) =>
      readNativeSourceUpdateInTx(tx, { operation, actor }),
    );
    const artifact = original.artifact,
      ref = { operation, goalKey: `world:${chapterId}` };
    const parseCompleteAxis = (text: string, axis: Parameters<typeof parseAxisExtraction>[1]) => {
      const raw = JSON.parse(extractJson(text));
      if (
        !isPlainObject(raw) ||
        !Number.isInteger(raw.storyTime) ||
        typeof raw.title !== 'string' ||
        !raw.title.length ||
        !Array.isArray(raw.subjects) ||
        !Array.isArray(raw.patches)
      )
        throw new Error('native-source-update-enhanced-axis-incomplete');
      return nativeSourceJson(parseAxisExtraction(text, axis));
    };
    const selected = artifact.packet.selections.find((item) => item.chapterId === chapterId);
    if (!selected || !artifact.modelCapture?.enhancedGeneration)
      throw new Error('native-source-update-enhanced-original-unavailable');
    const validateSource = sourceUpdateValidate(artifact, operation);
    const readMaterial = async (
      source: PiNativeEnhancedGoalRunInput['materials'][number]['source'],
    ) => {
      signal.throwIfAborted();
      await validateSource();
      if (!selected.sourceRefs.some((ref) => nativeSourceHash(ref) === nativeSourceHash(source)))
        throw new Error('native-source-update-material-outside-selection');
      const material = await readNativeEnhancedChapterMaterial({ ref, source });
      await validateSource();
      return material;
    };
    const readPublication = async (
      data: Readonly<Record<string, Json>>,
      candidateSha256: string,
      receipt?: Json,
    ) => {
      signal.throwIfAborted();
      const observed = await host.runtime.adapter.transactionSyncQueued((tx) => {
        exactOperationBindingInTx(host, tx, operation, 'history');
        const spec = artifact.worldManifest!;
        const invocationKey = `world:${chapterId}:${candidateSha256}`;
        const sessionId = `native-operation-tool:${original.conversationId}:${operation.originalRequestId}:source-update-world-generation:write_world_events:${invocationKey}`;
        const row = tx.getSync<NativeChapterSourceOccurrenceRow>(
          'SELECT occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,authority_json,evidence_json,result_json FROM closure_pi_occurrences WHERE occurrence_key=?',
          `${sessionId}:leaf`,
        );
        if (!row || row.status !== 'confirmed' || !row.result_json || row.session_id !== sessionId)
          return undefined;
        const authority = JSON.parse(row.authority_json ?? 'null');
        const producer = parseNativeToolProducer(
          authority?.revisions?.[NATIVE_TOOL_PRODUCER_REVISION],
        );
        qualifySourceUpdateProducerInTx(tx, producer);
        if (
          nativeToolSessionId(producer) !== sessionId ||
          nativeSourceHash(producer.operation) !== nativeSourceHash(operation) ||
          producer.paramsHash !== row.params_hash ||
          producer.manifestRevision !== (spec.manifestRevision ?? nativeSourceHash(spec))
        )
          throw new Error('native-source-update-enhanced-receipt-mismatch');
        const result = JSON.parse(row.result_json) as Json;
        if (receipt !== undefined && nativeSourceHash(receipt) !== nativeSourceHash(result))
          return undefined;
        const params = sourceUpdatePublicationInTx(tx, operation, artifact, chapterId, {
          goalKey: ref.goalKey,
          candidateSha256,
        });
        if (
          nativeSourceHash(producer.params) !== nativeSourceHash(params) ||
          nativeSourceHash(data) !== candidateSha256
        )
          return undefined;
        return { result, params };
      });
      if (!observed) return { status: 'unknown' as const };
      const metadata = isPlainObject(observed.result) ? observed.result.metadata : undefined;
      const actual = latestWorldGeneration(artifact.packet.work.registryId, selected.episodeId);
      if (
        !isPlainObject(metadata) ||
        metadata.ok !== true ||
        metadata.published !== true ||
        metadata.generationStatus !== 'published' ||
        !actual ||
        actual.status !== 'published' ||
        metadata.generation !== actual.generation ||
        metadata.episodeId !== selected.episodeId ||
        nativeSourceHash(actual.recipe) !== nativeSourceHash(observed.params.generation.recipe) ||
        nativeSourceHash(actual.axisOutcomes) !==
          nativeSourceHash(observed.params.generation.axisOutcomes)
      )
        return { status: 'unknown' as const };
      await validateSource();
      return { status: 'confirmed' as const, receipt: observed.result };
    };
    const consumer = createSourceUpdateEnhancedConsumer({
      readMaterial,
      executeTool: async () => {
        throw new Error('native-source-update-original-tool-manifest-empty');
      },
      runAxisNormal: async (attempt) => {
        signal.throwIfAborted();
        await validateSource();
        const state = await host.runtime.adapter.transactionSyncQueued(
          (tx) => readNativeEnhancedGoalState(tx, ref)?.state,
        );
        if (!state) throw new Error('native-source-update-enhanced-goal-unavailable');
        const data: Record<string, Json> = {};
        let member: PiNativeOperationRef | undefined;
        for (const step of artifact.packet.steps.filter((item) => item.chapterId === chapterId)) {
          const prompt = await loadAgentPrompt(`event-extractor-${step.axis}`),
            prose = readChapterSource(projectPath, chapterId);
          if (prose === undefined) throw new Error('native-source-update-chapter-unavailable');
          const user = renderTemplate(
            prompt.userTemplate,
            sourceUpdatePromptVariables(
              prose,
              selected.episodeId,
              artifact.basis,
              artifact.annotationIdentities,
            ),
          );
          const initial = state.normalAttempts === 1 && attempt.strategy === 'normal';
          const planned = initial
            ? sourceUpdateExecutions
                .get(nativeSourceHash(operation))
                ?.plan?.steps.find((item) => item.stepId === step.id)
            : undefined;
          if (planned?.answerEntryId) {
            const answer = await host.runtime.adapter.transactionSyncQueued((tx) =>
              sourceUpdateAnswerInTx(tx, operation, artifact, step),
            );
            if (!answer || answer.entryId !== planned.answerEntryId)
              throw new Error('native-source-update-retained-answer-changed');
            try {
              data[step.axis] = parseCompleteAxis(answer.raw, step.axis);
            } catch {
              return { kind: 'failed' };
            }
            const mapping = await host.runtime.adapter.transactionSyncQueued((tx) =>
              tx.getSync<{ business_id: string; request_id: string }>(
                `SELECT m.business_id,b.request_id FROM entries e JOIN closure_pi_session_map m ON m.conversation_id=CAST(e.conversation_id AS TEXT) JOIN closure_pi_bindings b ON b.conversation_id=m.conversation_id WHERE e.id=? AND m.project_path=? LIMIT 1`,
                Number(answer.entryId),
                projectPath,
              ),
            );
            if (!mapping) throw new Error('native-source-update-retained-operation-unavailable');
            member = {
              projectPath,
              sessionId: mapping.business_id,
              originalRequestId: mapping.request_id,
            };
            continue;
          }
          const answer = initial
            ? await late.ports.runNativeOperationOneShot!({
                operation,
                source: 'source-update',
                invocationKey: step.invocationKey,
                attempt: 1,
                role: step.role,
                systemPrompt: prompt.system,
                userContent: user,
                abort: signal,
                ...(planned?.retry
                  ? {
                      modelRetryCapture: sourceUpdateExecutions.get(nativeSourceHash(operation))
                        ?.retryCapture,
                    }
                  : {}),
              })
            : await selectedRoleCall(
                host,
                {
                  operation,
                  source: 'source-update-enhanced-normal',
                  invocationKey: `${nativeEnhancedGoalId(ref)}:${state.normalAttempts}:${step.axis}`,
                  attempt: 1,
                  role: step.role,
                  systemPrompt: prompt.system,
                  userContent: user,
                  abort: signal,
                  validateSource,
                },
                {
                  kind: 'operation',
                  operation,
                  role: step.role,
                  ...(attempt.attempt
                    ? {
                        enhanced: consumeNativeEnhancedAttempt(
                          attempt.attempt,
                          operation,
                          step.role,
                        ),
                      }
                    : {}),
                },
              );
          signal.throwIfAborted();
          try {
            data[step.axis] = parseCompleteAxis(answer.content, step.axis);
          } catch {
            return { kind: 'failed' };
          }
          member = answer.operation;
        }
        return { kind: 'candidate', data, ...(member ? { operation: member } : {}) };
      },
      publish: async ({ candidateSha256 }) =>
        nativeSourceJson(
          await sourceUpdatePublish(host, operation, artifact, chapterId, {
            goalKey: ref.goalKey,
            candidateSha256,
          }),
        ),
      validatePublished: async ({ data, receipt }) =>
        (await readPublication(data, nativeSourceHash(data), receipt)).status === 'confirmed',
      reconcilePublication: ({ data, candidateSha256 }) => readPublication(data, candidateSha256),
      preparePublishedRevision: async ({ data, candidateSha256, receipt }) =>
        (await readPublication(data, candidateSha256, receipt)).status === 'confirmed',
    });
    consumer.continueAfterCompleted = async () => {
      const state = await host.runtime.adapter.transactionSyncQueued(
        (tx) => readNativeEnhancedGoalState(tx, ref)?.state,
      );
      const history = await host.runtime.adapter.transactionSyncQueued((tx) =>
        readSourceUpdateActionHistoryInTx(tx, operation, actor),
      );
      if (state?.completed && history.terminal?.data.state === 'recovery')
        await late.ports.startNativeSourceUpdate!({
          operation,
          expectedPacketHash: original.packetHash,
          resumeActionId: `enhanced:${nativeEnhancedGoalId(ref)}:${state.continueActionIds.at(-1)}`,
        });
    };
    return { ref, consumer, validateSource, readMaterial, selected };
  };

  const completedRootReadWitnessInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
  ) => {
    const original = exactOperationBindingInTx(host, tx, operation, 'history');
    if (
      original.snapshot.rootKind !== 'session' ||
      original.snapshot.parentOperation !== undefined ||
      original.lineage.length !== 1 ||
      host.activeTurns.get(original.conversationId)?.requestId === operation.originalRequestId
    )
      return sessionRefusal('read-context-completed-root-required');
    // History qualification already checks the actual actor/project/read policy.
    // This root has no ancestors; a later turn's live cancellation/input/model
    // authority is not the completed original's producer or source witness.
    const ancestors = readNativeAuthorityChainInTx(
      host,
      tx,
      original.conversationId,
      ['readonly'],
      true,
    );
    if (ancestors.length !== 0)
      return sessionRefusal('read-context-completed-root-ancestry-unsupported');
    const row = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      original.conversationId,
      operation.originalRequestId,
    );
    const readPolicy = tx.getSync<{
      actor: string;
      project_path: string;
      permissions_json: string;
    }>(
      "SELECT actor,project_path,permissions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
      original.conversationId,
    );
    const sourceRevisions = {
      native_chapter_source_basis: original.revisions.native_chapter_source_basis,
      native_chapter_source_basis_sha256: original.revisions.native_chapter_source_basis_sha256,
    };
    if (
      original.revisions['closure.operation-source-validation'] !== 'required' ||
      Object.values(sourceRevisions).some((value) => typeof value !== 'string')
    )
      return sessionRefusal('read-context-completed-root-basis-unavailable');
    const submission = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(original.conversationId),
        operation.originalRequestId,
      )?.record ?? 'null',
    );
    if (
      !isPlainObject(submission) ||
      typeof submission.answer !== 'number' ||
      !Number.isSafeInteger(submission.answer) ||
      submission.answer < 1 ||
      typeof submission.entry !== 'number' ||
      !Number.isSafeInteger(submission.entry) ||
      submission.entry < 1
    )
      return sessionRefusal('read-context-completed-root-input-unavailable');
    const answer = chapterRecord(tx, 'entries', submission.answer);
    if (
      !isPlainObject(answer) ||
      typeof answer.byTaskId !== 'number' ||
      !Number.isSafeInteger(answer.byTaskId) ||
      answer.byTaskId < 1
    )
      return sessionRefusal('read-context-completed-root-answer-unavailable');
    const task = chapterRecord(tx, 'tasks', answer.byTaskId);
    qualifyNativeOriginalAnswer({
      conversationId: original.conversationId,
      originalRequestId: operation.originalRequestId,
      submission,
      answer,
      task,
    });
    const input = chapterRecord(tx, 'entries', submission.entry);
    if (
      !isPlainObject(input) ||
      input.id !== submission.entry ||
      String(input.conversationId) !== original.conversationId ||
      input.kind !== 'pi.user'
    )
      return sessionRefusal('read-context-completed-root-input-unavailable');
    const receipts = readOperationSourceReceiptsInTx(host, tx, operation, sourceRevisions);
    const projection: unknown = JSON.parse(sourceRevisions.native_chapter_source_basis);
    if (
      !isPlainObject(projection) ||
      !Array.isArray(projection.priorChapters) ||
      projection.priorChapters.length > 4096 ||
      !Array.isArray(projection.settings) ||
      !nativeConsumedFileStateSchema.safeParse(projection.document).success
    )
      return sessionRefusal('read-context-completed-root-file-witness-unavailable');
    const knownFiles = new Set<string>();
    for (const chapter of projection.priorChapters) {
      if (
        !isPlainObject(chapter) ||
        typeof chapter.relativePath !== 'string' ||
        !nativeConsumedFileStateSchema.safeParse(chapter.fileSource).success ||
        !isPlainObject(chapter.fileSource) ||
        chapter.fileSource.sha256 !== chapter.sha256 ||
        chapter.fileSource.fingerprint === null
      )
        return sessionRefusal('read-context-completed-root-file-witness-unavailable');
      knownFiles.add(chapter.relativePath);
    }
    // Admit new paths only from factual absent-before creation, independently of receipt order.
    // Existing replay still proves the complete, unambiguous transition closure.
    for (const receipt of receipts)
      if (receipt.kind === 'native-chapter-source-mutation')
        for (const target of receipt.mutation.targets)
          if (target.kind === 'chapter-source') {
            if (!target.before.fileSource || !target.after.fileSource)
              return sessionRefusal('read-context-completed-root-receipt-file-witness-unavailable');
            if (
              target.before.fileSha256 === null &&
              target.before.fileSource.sha256 === null &&
              target.before.fileSource.fingerprint === null &&
              target.after.fileSha256 !== null &&
              target.after.fileSource.sha256 === target.after.fileSha256 &&
              target.after.fileSource.fingerprint !== null
            )
              knownFiles.add(target.relativePath);
          }
    for (const receipt of receipts) {
      if (
        receipt.kind === 'native-chapter-source-mutation' &&
        receipt.mutation.targets.some(
          (target) => target.kind === 'chapter-source' && !knownFiles.has(target.relativePath),
        )
      )
        return sessionRefusal('read-context-completed-root-mutation-file-witness-unavailable');
      if (
        receipt.kind === 'native-chapter-source-read' &&
        !knownFiles.has(receipt.read.relativePath)
      )
        return sessionRefusal('read-context-completed-root-read-file-witness-unavailable');
    }

    return {
      bindingSha256: nativeSourceHash(row!.binding_json),
      readPolicySha256: nativeSourceHash(readPolicy),
      originalSha256: nativeSourceHash({ submission, input, answer, task }),
      receiptSha256: nativeSourceHash(receipts),
      sourceRevisions,
    };
  };
  const validateCompletedRootRead = async (
    host: ProjectHostState,
    operation: PiNativeOperationRef,
    bindingSha256: string,
  ) => {
    const purpose = completedRootReadPurpose.getStore();
    const operationKey = nativeSourceHash({
      projectPath: operation.projectPath,
      sessionId: operation.sessionId,
      originalRequestId: operation.originalRequestId,
    });
    if (!purpose?.active || purpose.operationKey !== operationKey)
      return sessionRefusal('read-context-source-validator-unavailable');
    const initial = await host.runtime.adapter.transactionSyncQueued((tx) =>
      completedRootReadWitnessInTx(host, tx, operation),
    );
    if (!purpose.active || initial.bindingSha256 !== bindingSha256)
      return sessionRefusal('read-context-completed-root-binding-changed');
    const assertWitness = (current: ReturnType<typeof completedRootReadWitnessInTx>) => {
      if (!purpose.active || nativeSourceHash(current) !== nativeSourceHash(initial))
        return sessionRefusal('read-context-completed-root-proof-changed');
    };
    const validator = await createNativeChapterSourceValidator({
      projectPath,
      operation,
      readOriginalSourceRevisions: async () =>
        host.runtime.adapter.transactionSyncQueued((tx) => {
          const current = completedRootReadWitnessInTx(host, tx, operation);
          assertWitness(current);
          return current.sourceRevisions;
        }),
      readReceipts: async (input) =>
        host.runtime.adapter.transactionSyncQueued((tx) => {
          assertWitness(completedRootReadWitnessInTx(host, tx, operation));
          return readOperationSourceReceiptsInTx(
            host,
            tx,
            input.operation,
            input.expectedSourceRevisions,
          );
        }),
    });
    await validator.validateSource();
    await host.runtime.adapter.transactionSyncQueued((tx) =>
      assertWitness(completedRootReadWitnessInTx(host, tx, operation)),
    );
  };

  type QuestionReadBinding = Pick<
    ReturnType<typeof nativeOwnerReaders.readReadContextOperationBindingInTx>,
    'conversationId' | 'revisions' | 'lineage'
  > & {
    rootKind: NativeOperationSnapshot['rootKind'] | 'configured-child';
    liveProducer?: NativeLiveToolProducer;
    ancestorOccurrences?: readonly {
      operation: PiNativeOperationRef;
      occurrence: PiNativeLiveToolOccurrence;
    }[];
  };
  const readQuestionOperationBindingInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    occurrence?: PiNativeLiveToolOccurrence,
    visited = new Set<string>(),
  ): QuestionReadBinding => {
    if (operation.projectPath !== projectPath) return sessionRefusal('read-context-wrong-project');
    const operationKey = nativeSourceHash(operation);
    if (visited.has(operationKey) || visited.size >= 64)
      return sessionRefusal('read-context-parent-window-unsupported');
    visited.add(operationKey);
    const maps = tx.allSync<{ conversation_id: string; map_kind: string }>(
      "SELECT conversation_id,map_kind FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
      projectPath,
      operation.sessionId,
    );
    if (maps.length !== 1) return sessionRefusal('read-context-session-unavailable');
    const row = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      maps[0].conversation_id,
      operation.originalRequestId,
    );
    const binding: unknown = JSON.parse(row?.binding_json ?? 'null');
    if (
      !isPlainObject(binding) ||
      !isPlainObject(binding.authority) ||
      !isPlainObject(binding.authority.revisions)
    )
      return sessionRefusal('read-context-source-binding-unavailable');
    const revisions = binding.authority.revisions;
    const solver = enhancedSolverVisibility.get(maps[0].conversation_id);
    const solverDescendant = solver && revisions['origin-live-producer'] === 'configured-role';
    if (revisions[OPERATION_REVISION] !== undefined && !solverDescendant) {
      const original = occurrence
        ? nativeOwnerReaders.readReadContextOperationBindingInTx(
            nativeOwnerContext(host),
            tx,
            operation,
            occurrence,
          )
        : exactOperationBindingInTx(host, tx, operation, 'history');
      return { ...original, rootKind: original.snapshot.rootKind };
    }
    // A member is not another operation root. Its live producer stays in its
    // own conversation; the retained configured origin supplies reading ancestry.
    if (maps[0].map_kind !== 'child' || !occurrence)
      return sessionRefusal('read-context-child-live-occurrence-required');
    if (solverDescendant) {
      const parentSession = revisions['origin-session'],
        parentRequest = revisions['origin-original-request'];
      const parentConversation = revisions['origin-parent-conversation'];
      if (
        typeof parentSession !== 'string' ||
        typeof parentRequest !== 'string' ||
        typeof parentConversation !== 'string' ||
        enhancedSolverVisibility.get(parentConversation) !== solver
      )
        return sessionRefusal('read-context-solver-parent-unavailable');
      const parentRef = { projectPath, sessionId: parentSession, originalRequestId: parentRequest };
      const parentOccurrence = parseNativeLiveToolOccurrence(
        JSON.parse(String(revisions['origin-tool-occurrence'] ?? 'null')),
      );
      const controls = JSON.parse(String(revisions[TURN_CONTROLS_REVISION])) as NativeTurnControls;
      // The original reader proves the exact sealed parent binding/hash, actual
      // running producer, frozen controls and cancellation chain before scope inheritance.
      const own = nativeOwnerReaders.readReadContextOriginInTx(nativeOwnerContext(host), tx, {
        ...operation,
        expectedConversationId: maps[0].conversation_id,
        toolOccurrence: occurrence,
        configuredRoleWitness: true,
        modelRef: controls.modelRef,
        fallbacks: controls.fallbacks,
        thinkingLevel: originalThinkingControl(controls),
        generation: controls.generation ?? undefined,
        maxOutputTokens: controls.outputCapTokens,
      });
      const parent = readQuestionOperationBindingInTx(
        host,
        tx,
        parentRef,
        parentOccurrence,
        visited,
      );
      const parentBudget = readRunBudgetFromBindingJson(
        tx.getSync<{ binding_json: string }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          parentConversation,
          parentRequest,
        )?.binding_json,
      );
      if (
        parentBudget.kind !== 'block' ||
        !sameRunBudgetBindingBlock(own.block, parentBudget.block)
      )
        return sessionRefusal('read-context-solver-domain-mismatch');
      return {
        conversationId: own.conversationId,
        rootKind: 'configured-child',
        revisions: { ...own.sourceRevisions, [TURN_CONTROLS_REVISION]: own.controlsText },
        lineage: [operation, ...parent.lineage],
        liveProducer: own.liveProducer,
        ancestorOccurrences: [
          { operation: parentRef, occurrence: parentOccurrence },
          ...(parent.ancestorOccurrences ?? []),
        ],
      };
    }
    const origin: unknown = JSON.parse(String(revisions[OPERATION_ORIGIN_REVISION] ?? 'null'));
    if (
      !isPlainObject(origin) ||
      !['operation', 'discussion'].includes(String(origin.kind)) ||
      typeof origin.role !== 'string' ||
      !isPlainObject(origin.operation) ||
      origin.operation.projectPath !== projectPath ||
      typeof origin.operation.sessionId !== 'string' ||
      typeof origin.operation.originalRequestId !== 'string' ||
      typeof revisions[OPERATION_CALL_KEY_REVISION] !== 'string' ||
      !revisions[OPERATION_CALL_KEY_REVISION]
    )
      return sessionRefusal('read-context-child-origin-unavailable');
    const parentRef = {
      projectPath,
      sessionId: origin.operation.sessionId,
      originalRequestId: origin.operation.originalRequestId,
    };
    const parents = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
      projectPath,
      parentRef.sessionId,
    );
    if (
      parents.length !== 1 ||
      revisions['origin-parent-conversation'] !== parents[0].conversation_id ||
      revisions['origin-session'] !== parentRef.sessionId
    )
      return sessionRefusal('read-context-child-parent-mismatch');
    // A supplementary input may continue after the original submission is done.
    // The actual host owner and producing occurrence determine the live parent.
    const parentLive =
      host.activeTurns.get(parents[0].conversation_id)?.requestId === parentRef.originalRequestId;
    const parentOccurrence =
      origin.toolOccurrence === undefined
        ? undefined
        : parseNativeLiveToolOccurrence(origin.toolOccurrence);
    const parent = nativeOwnerReaders.readReadContextOperationBindingInTx(
      nativeOwnerContext(host),
      tx,
      parentRef,
      parentLive ? parentOccurrence : undefined,
    );
    const controls = JSON.parse(String(revisions[TURN_CONTROLS_REVISION])) as NativeTurnControls;
    const own = nativeOwnerReaders.readReadContextOriginInTx(nativeOwnerContext(host), tx, {
      sessionId: operation.sessionId,
      originalRequestId: operation.originalRequestId,
      expectedConversationId: maps[0].conversation_id,
      toolOccurrence: occurrence,
      configuredRoleWitness: true,
      modelRef: controls.modelRef,
      fallbacks: controls.fallbacks,
      thinkingLevel: originalThinkingControl(controls),
      generation: controls.generation ?? undefined,
      maxOutputTokens: controls.outputCapTokens,
    });
    const discussion =
      origin.kind === 'discussion'
        ? discussionPlans.history(tx, origin as unknown as DiscussionClaimOrigin)
        : undefined;
    if (
      discussion &&
      (origin.childSessionId !== operation.sessionId ||
        origin.childRequestId !== operation.originalRequestId ||
        discussion.bindingHash !==
          nativeSourceHash(
            JSON.parse(
              tx.getSync<{ binding_json: string }>(
                'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                parents[0].conversation_id,
                parentRef.originalRequestId,
              )?.binding_json ?? 'null',
            ),
          ))
    )
      return sessionRefusal('read-context-child-claim-mismatch');
    const ancestry = discussion?.executionBudget?.lineage ?? parent.lineage;
    const sourceBlock = discussion?.executionBudget?.block ?? parent.block;
    if (
      !sameRunBudgetBindingBlock(own.block, sourceBlock) ||
      nativeSourceHash(JSON.parse(String(revisions[OPERATION_LINEAGE_REVISION] ?? 'null'))) !==
        nativeSourceHash(ancestry)
    )
      return sessionRefusal('read-context-child-ancestry-mismatch');
    const selection =
      discussion?.selection ?? parseNativeConfiguredRole(parent.snapshot.roles[origin.role]);
    assertConfiguredRoleControls(selection, controls);
    // Current planning scope and the exact prior round both participate. A new
    // author choice may narrow the inherited scope, never silently widen it.
    const lineage = [operation, ...parent.lineage, ...ancestry].filter(
      (ref, index, all) =>
        all.findIndex((candidate) => nativeSourceHash(candidate) === nativeSourceHash(ref)) ===
        index,
    );
    return {
      conversationId: own.conversationId,
      rootKind: 'configured-child',
      revisions: { ...own.sourceRevisions, [TURN_CONTROLS_REVISION]: own.controlsText },
      lineage,
      liveProducer: own.liveProducer,
      ...(parentLive && parentOccurrence
        ? { ancestorOccurrences: [{ operation: parentRef, occurrence: parentOccurrence }] }
        : {}),
    };
  };
  const readContextQuestions = createReadContextQuestions({
    projectPath,
    facts: () => readReadContextProjectFacts(projectPath),
    readWorkbenchInTx: (tx, conversationId) => {
      const host = mutable.state;
      return host && !host.closed
        ? host.runtime.authority.readWorkbenchInTx(tx, conversationId)
        : undefined;
    },
    matchesConfirmedCreatedChapter: (tx, operation, storedFactsHash, currentFacts) => {
      if (!currentFacts.novelChapters?.length) return false;
      const opHash = nativeSourceHash(operation);
      const liveGuardKey = currentNativeToolSourceGuard()?.occurrenceKey;
      const rows = tx.allSync<{
        occurrence_key: string;
        status: string;
        authority_json: string | null;
        evidence_json: string | null;
      }>(
        "SELECT occurrence_key,status,authority_json,evidence_json FROM closure_pi_occurrences WHERE tool_id='accept_chapter_candidate' AND status IN ('confirmed','dispatching') LIMIT 128",
      );
      const createdIds = new Set<string>();
      for (const row of rows) {
        if (row.status === 'dispatching' && row.occurrence_key !== liveGuardKey) continue;
        try {
          const authority = JSON.parse(row.authority_json ?? 'null');
          const producer = parseNativeToolProducer(
            authority?.revisions?.[NATIVE_TOOL_PRODUCER_REVISION],
          );
          if (!producer.lineage.some((ref) => nativeSourceHash(ref) === opHash)) continue;
          const createPlan =
            isPlainObject(producer.params) && isPlainObject(producer.params.createPlan)
              ? producer.params.createPlan
              : undefined;
          const plannedStem = typeof createPlan?.stem === 'string' ? createPlan.stem : undefined;
          const evidence = JSON.parse(row.evidence_json ?? 'null');
          if (
            !isPlainObject(evidence) ||
            evidence.kind !== 'native-chapter-source-mutation' ||
            !isPlainObject(evidence.mutation) ||
            !Array.isArray(evidence.mutation.targets)
          )
            continue;
          for (const target of evidence.mutation.targets) {
            if (
              isPlainObject(target) &&
              target.kind === 'chapter-source' &&
              typeof target.chapterId === 'string' &&
              isPlainObject(target.before) &&
              isPlainObject(target.after) &&
              typeof target.after.fileSha256 === 'string' &&
              (target.before.fileSha256 === null ||
                (plannedStem === target.chapterId &&
                  target.before.chaptersSha256 !== target.after.chaptersSha256))
            )
              createdIds.add(target.chapterId);
          }
        } catch {
          continue;
        }
      }
      if (!createdIds.size) return false;
      const withoutCreated = currentFacts.novelChapters.filter((ch) => !createdIds.has(ch.id));
      if (withoutCreated.length === currentFacts.novelChapters.length) return false;
      if (nativeSourceHash({ ...currentFacts, novelChapters: withoutCreated }) === storedFactsHash)
        return true;
      return (
        withoutCreated.length === 0 &&
        nativeSourceHash({ ...currentFacts, novelChapters: undefined }) === storedFactsHash
      );
    },
    transaction: async (fn) => (await ensureHost()).runtime.adapter.transactionSyncQueued(fn),
    write: async (sessionId, requestId, entry) => {
      const host = await ensureHost();
      const maps = await host.runtime.adapter.all<{ conversation_id: string }>(
        "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
        projectPath,
        sessionId,
      );
      if (maps.length !== 1) return sessionRefusal('read-context-session-unavailable');
      const id = maps[0].conversation_id;
      const conversation = await host.runtime.harness.conversation(
        Number(id) as ConversationId,
        host.context,
      );
      if (!conversation) return sessionRefusal('read-context-session-unavailable');
      const submitted = await conversation.submit(
        { type: 'write', requestId, entry },
        host.context,
      );
      const result = await submitted.status(host.context);
      if (result.entry === undefined) return sessionRefusal('read-context-uncommitted');
      return String(result.entry);
    },
    validateSource: async (operation, occurrence) => {
      const host = await ensureHost();
      const source = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const current = readQuestionOperationBindingInTx(host, tx, operation, occurrence);
        if (current.rootKind === 'manual-chapter') return { current, bindingSha256: undefined };
        const binding = tx.getSync<{ binding_json: string | null }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          current.conversationId,
          operation.originalRequestId,
        );
        if (!binding?.binding_json)
          return sessionRefusal('read-context-source-binding-unavailable');
        return { current, bindingSha256: nativeSourceHash(binding.binding_json) };
      });
      const current = source.current;
      // A chapter leaf re-enters its parent's read-context while validating a
      // body/metadata segment. Replay the already persisted progress against the
      // child's frozen source basis, rather than recursively calling the same
      // chain validator with the pre-write file witness.
      const progress = currentNativeToolSourceGuard();
      const parentGuard = chapterParentSourceGuards.get(current.conversationId);
      if (
        progress &&
        parentGuard &&
        parentGuard.requestId === operation.originalRequestId &&
        nativeSourceHash(parentGuard.family) === nativeSourceHash(operation) &&
        nativeSourceHash(parentGuard.anchor) === nativeSourceHash(progress.operation)
      ) {
        await host.runtime.adapter.transactionSyncQueued((tx) => {
          readQuestionOperationBindingInTx(host, tx, operation, occurrence);
          const anchor = exactOperationBindingInTx(host, tx, parentGuard.anchor, 'history');
          const receipts = readOperationSourceReceiptsInTx(host, tx, parentGuard.anchor);
          assertNativeChapterSourceReceiptsCurrent(projectPath, anchor.revisions, receipts);
        });
        return;
      }
      if (current.rootKind === 'manual-chapter') {
        const validator = await createNativeChapterSourceValidator({
          projectPath,
          operation,
          readOriginalSourceRevisions: late.ports.readNativeOperationSourceRevisions!,
          readReceipts: late.ports.readNativeOperationSourceReceipts!,
        });
        await validator.validateSource();
        return;
      }
      const childOriginal =
        current.rootKind === 'configured-child'
          ? captureOriginalRequestBookend({ ...operation, toolOccurrence: occurrence })
          : undefined;
      const validate =
        current.rootKind === 'session' &&
        host.activeTurns.get(current.conversationId)?.requestId !== operation.originalRequestId
          ? undefined
          : sourceValidators.get(current.conversationId);
      // Exact live native tool occurrence (native-ownership release 2026-10-23, granted hunk): when
      // the consumer IS the currently executing native operation occurrence of this very operation,
      // the ordinary leg below would replay the armed turn validator unprotected — and that replay
      // reads the occurrence's own unsettled live row as drift, so a genuine mid-occurrence resolve
      // could never qualify. Route it through the occurrence's own assertCurrent() instead: the real
      // armed validator runs under the occurrence's sourceGuard (expected-current for exactly its
      // own live rows and progress) plus the occurrence/producer drift check. No skip, no borrowed
      // validator, no scope beyond this awaited call; a stale or foreign occurrence still fails.
      const liveOccurrence = currentNativeToolOccurrence();
      if (
        liveOccurrence &&
        source.bindingSha256 !== undefined &&
        liveOccurrence.operation.projectPath === operation.projectPath &&
        liveOccurrence.operation.sessionId === operation.sessionId &&
        liveOccurrence.operation.originalRequestId === operation.originalRequestId
      ) {
        await liveOccurrence.assertCurrent();
        return;
      }
      if (current.revisions['closure.operation-source-validation'] === 'required' && !validate) {
        if (source.bindingSha256 === undefined)
          return sessionRefusal('read-context-source-binding-unavailable');
        await validateCompletedRootRead(host, operation, source.bindingSha256);
        return;
      }
      if (!validate) return;
      if (source.bindingSha256 === undefined)
        return sessionRefusal('read-context-source-binding-unavailable');
      const operationKey = nativeSourceHash({
        projectPath: operation.projectPath,
        sessionId: operation.sessionId,
        originalRequestId: operation.originalRequestId,
      });
      const parent = readContextSourceValidationScope.getStore();
      for (let scope = parent; scope; scope = scope.parent) {
        // A detached callback cannot cross an ended child to borrow an active ancestor.
        if (!scope.active) break;
        if (
          scope.active &&
          scope.operationKey === operationKey &&
          scope.conversationId === current.conversationId &&
          scope.bindingSha256 === source.bindingSha256 &&
          scope.validator === validate
        )
          return;
      }
      const scope: ReadContextSourceValidationScope = {
        operationKey,
        conversationId: current.conversationId,
        bindingSha256: source.bindingSha256,
        validator: validate,
        parent,
        active: true,
      };
      try {
        await readContextSourceValidationScope.run(scope, () => validate());
        childOriginal?.assertCurrent();
      } finally {
        scope.active = false;
      }
    },
    manual: (tx, operation) => {
      const actual = assertNativeManualChapterCurrentInTx(tx, operation, actor);
      return {
        author: actual.author,
        request: actual.artifact.packet.request,
        chapterId: actual.artifact.packet.chapterId,
        createPlan: actual.artifact.packet.createPlan,
        root: {
          conversationId: actual.conversationId,
          workId: actual.artifact.packet.work.workId,
          bindingHash: nativeSourceHash(actual.binding),
          input: { entryId: String(actual.entry.id), sha256: nativeSourceHash(actual.entry) },
          originalInputEntryId: Number(actual.entry.id),
        },
      };
    },
    capture: (tx, input) => {
      const host = mutable.state;
      if (!host || host.closed) return sessionRefusal('read-context-owner-unavailable');
      const original = exactOperationBindingInTx(
        host,
        tx,
        input.operation,
        false,
        input.toolOccurrence,
      );
      const controls = JSON.parse(original.revisions[TURN_CONTROLS_REVISION]) as NativeTurnControls;
      const witness = readOneShotOriginInTx(host, tx, {
        ...input.operation,
        toolOccurrence: input.toolOccurrence,
        configuredRoleWitness: true,
        modelRef: controls.modelRef,
        fallbacks: controls.fallbacks,
        thinkingLevel: originalThinkingControl(controls),
        generation: controls.generation ?? undefined,
        maxOutputTokens: controls.outputCapTokens,
        nativeAuthorParamsHash: nativeSourceHash(input.params),
      });
      const producer = witness.liveProducer;
      if (!producer) return sessionRefusal('read-context-live-question-required');
      const submission = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM submissions WHERE id=?',
          producer.submissionId,
        )?.record ?? 'null',
      );
      const inputId = producer.workbenchInputs?.at(-1)?.entryId ?? submission?.entry;
      const entry = chapterRecord(tx, 'entries', Number(inputId));
      if (
        !isPlainObject(entry) ||
        !['pi.user', 'closure.workbench-input'].includes(String(entry.kind))
      )
        return sessionRefusal('read-context-input-unavailable');
      const generation = chapterRecord(tx, 'tasks', producer.taskId);
      const memo =
        isPlainObject(generation) && isPlainObject(generation.memos)
          ? generation.memos[PREPARATION_ORIGIN_MEMO]
          : undefined;
      if (!memo) return sessionRefusal('read-context-live-memo-required');
      const binding = tx.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        original.conversationId,
        input.operation.originalRequestId,
      );
      const workId =
        options.resolveWorkbenchIdentity?.().workId ??
        readReadContextProjectFacts(projectPath)?.workId;
      if (!workId) return sessionRefusal('read-context-work-unavailable');
      return {
        conversationId: original.conversationId,
        workId,
        bindingHash: nativeSourceHash(JSON.parse(binding?.binding_json ?? 'null')),
        input: { entryId: String(inputId), sha256: nativeSourceHash(entry) },
        originalInputEntryId: Number(submission.entry),
        producer,
        preparedOrigin: structuredClone(memo),
      };
    },
    current: (tx, operation, occurrence) => {
      const host = mutable.state;
      if (!host || host.closed) return sessionRefusal('read-context-owner-unavailable');
      const original = readQuestionOperationBindingInTx(host, tx, operation, occurrence);
      if (occurrence) {
        const owner = host.activeTurns.get(original.conversationId);
        if (!owner || owner.requestId !== operation.originalRequestId || owner.abort.aborted)
          return sessionRefusal('read-context-owner-unavailable');
      }
      const bindingRow = tx.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        original.conversationId,
        operation.originalRequestId,
      );
      const binding = JSON.parse(bindingRow?.binding_json ?? 'null');
      const submission = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
          Number(original.conversationId),
          operation.originalRequestId,
        )?.record ?? 'null',
      );
      if (!occurrence && original.rootKind === 'session' && submission?.status === 'done') {
        // Only an exactly qualified completed root can use retained question
        // provenance across later inputs. Accepted question/answer/source guards
        // still run in readContextQuestions; live tools retain their own fence.
        completedRootReadWitnessInTx(host, tx, operation);
      } else {
        const authority = readNativeAuthorityChainInTx(host, tx, original.conversationId, [
          'readonly',
        ])[0];
        if (
          !binding?.authority ||
          authority.cancelGeneration !== binding.authority.cancelGeneration ||
          Object.entries(binding.authority.revisions as Record<string, string>).some(
            ([key, value]) => authority.revisions[key] !== value,
          )
        )
          return sessionRefusal('read-context-source-changed');
        if (!occurrence && authority.inputRevision !== binding.authority.inputRevision)
          return sessionRefusal('read-context-original-input-changed');
      }
      let inputId = submission?.entry;
      if (occurrence) {
        inputId = original.liveProducer?.workbenchInputs?.at(-1)?.entryId ?? inputId;
      }
      const entry = chapterRecord(tx, 'entries', Number(inputId));
      if (!isPlainObject(entry)) return sessionRefusal('read-context-input-unavailable');
      const controls = JSON.parse(original.revisions[TURN_CONTROLS_REVISION]) as NativeTurnControls;
      const recovery =
        controls.recoveredAuthorQuestion === undefined
          ? undefined
          : readRecoveredAuthorQuestion(tx, {
              projectPath,
              sessionId: operation.sessionId,
              conversationId: original.conversationId,
              requestId: operation.originalRequestId,
              reference: controls.recoveredAuthorQuestion,
              expectedRevision: original.revisions[RECOVERED_QUESTION_REVISION],
            }).readContext;
      const workId =
        options.resolveWorkbenchIdentity?.().workId ??
        readReadContextProjectFacts(projectPath)?.workId;
      if (!workId) return sessionRefusal('read-context-work-unavailable');
      return {
        conversationId: original.conversationId,
        workId,
        bindingHash: nativeSourceHash(binding),
        input: { entryId: String(inputId), sha256: nativeSourceHash(entry) },
        ancestors: original.lineage,
        recovery,
        ancestorOccurrences: original.ancestorOccurrences,
      };
    },
  });
  const assertResearchContextCurrent = (context: NativeReadContext) => {
    assertProject(context.projectPath);
    const current = withNativeReadonlySnapshot(projectPath, (tx) =>
      readContextQuestions.resolveInTx(tx, {
        operation: {
          projectPath,
          sessionId: context.sessionId,
          originalRequestId: context.originalRequestId,
        },
        episodeId: context.target.episodeId,
        expectedContextSha256: context.contextSha256,
      }),
    );
    if (current.status !== 'qualified')
      throw new Error(`native-research-context-${current.reason}`);
  };
  const researchReadGuards = {
    captureOriginal: captureOriginalRequestBookend,
    assertContextCurrent: assertResearchContextCurrent,
  };
  async function captureResearchManifest(
    input: PiNativeResearchManifestCaptureInput,
  ): Promise<PiNativeResearchManifestCapture> {
    assertProject(input.operation.projectPath);
    const writer = researchWriterScope.getStore(),
      host = mutable.state;
    if (!writer?.active || !host || host.closed)
      throw new Error('native-research-writer-unavailable');
    writer.original.assertCurrent();
    await host.runtime.adapter.transactionSyncQueued((tx) => {
      const actual = exactOperationBindingInTx(host, tx, input.operation, 'history');
      if (
        !actual.lineage.some(
          (operation) => nativeSourceHash(operation) === nativeSourceHash(writer.operation),
        )
      )
        throw new Error('native-research-writer-original-mismatch');
    });
    const read = {
      operation: writer.operation,
      toolOccurrence: writer.occurrence,
      ...(writer.episodeId ? { episodeId: writer.episodeId } : {}),
      expectedContextSha256: input.expectedContextSha256,
    };
    const selected = await readContextQuestions.resolve(read);
    if (selected.status !== 'qualified')
      throw new Error(`native-research-context-${selected.reason}`);
    const sameOriginal = nativeSourceHash(input.operation) === nativeSourceHash(writer.operation);
    const original = captureOriginalRequestBookend({
      ...input.operation,
      ...(sameOriginal ? { toolOccurrence: writer.occurrence } : {}),
    });
    const assertCurrent = () => {
      if (!writer.active || mutable.state !== host || host.closed)
        throw new Error('native-research-writer-unavailable');
      writer.original.assertCurrent();
      const current = withNativeReadonlySnapshot(projectPath, (tx) =>
        readContextQuestions.resolveInTx(tx, read),
      );
      if (current.status !== 'qualified')
        throw new Error(`native-research-context-${current.reason}`);
    };
    const capture = new NativeResearchManifestCapture(original, selected.context, assertCurrent);
    const preparedModels = new WeakMap<
      import('@closure/shared-contracts').PiNativeResearchPreparedOperands,
      import('@closure/shared-contracts').PiNativePhysicalModelOperands
    >();
    const handle: PiNativeResearchManifestCapture = {
      run: <T>(execute: () => Promise<T>) => capture.run(execute),
      reset: () => capture.reset(),
      async prepareModelOperands(suppliedTools) {
        const tools = captureToolManifest(suppliedTools);
        const read = () => {
          assertCurrent();
          const selection = withNativeReadonlySnapshot(
            projectPath,
            (tx) =>
              readConfiguredOriginInTx(host, tx, {
                kind: 'operation',
                operation: input.operation,
                role: 'writer-selfcheck',
              }).selection,
          );
          exactToolSubset(captureToolManifest(selection.toolCandidates ?? []), tools);
          const resolved = (options.resolveExternalModel ?? resolveModel)(selection.modelRef);
          const cap = configuredRoleCap(host, selection);
          const generation = selection.generation;
          const request: import('@closure/shared-contracts').TextGenerationRequest = {
            model: resolved.modelId,
            messages: [],
            ...(generation.temperature === undefined
              ? {}
              : { temperature: generation.temperature }),
            ...(cap === undefined ? {} : { maxTokens: cap }),
            ...(generation.thinking === undefined
              ? selection.thinkingLevel === 'off'
                ? {}
                : { thinking: { level: selection.thinkingLevel } }
              : { thinking: generation.thinking }),
            ...(generation.cacheControl === undefined
              ? {}
              : { cacheControl: generation.cacheControl }),
          };
          const operands = preparePiTextOperands(
            resolved,
            request,
            {
              messages: [],
              tools: tools.map((tool) => ({
                name: tool.id,
                description: tool.description,
                parameters: tool.parametersJson as never,
              })),
            },
            generation.responseMode ?? 'stream',
          );
          if (!operands) throw new Error('native-research-physical-operands-unsupported');
          return { operands, selection };
        };
        const pinned = read();
        const publicOperands = structuredClone(pinned.operands);
        const preparedModel = Object.freeze({
          operands: publicOperands,
          assertCurrent() {
            if (nativeSourceHash(publicOperands) !== nativeSourceHash(pinned.operands))
              throw new Error('native-research-current-model-projection-changed');
            if (nativeSourceHash(read()) !== nativeSourceHash(pinned))
              throw new Error('native-research-current-model-operands-changed');
          },
        });
        preparedModels.set(preparedModel, pinned.operands);
        return preparedModel;
      },
      query: <T extends PiNativeToolExecutionResult>(
        toolId: string,
        params: unknown,
        execute: () => Promise<T>,
        call?: Pick<PiNativeToolCall, 'sourceMessageId' | 'callIndex' | 'callId'>,
      ) => capture.query(toolId, params, execute, call),
      prepare: <T>(input: unknown, execute: () => Promise<T>) => capture.prepare(input, execute),
      bindPreparedPrefix: (ammo: object, prefix: readonly { content: string }[]) =>
        capture.bindPreparedPrefix(ammo, prefix),
      resumeResearch: (
        locator: PiNativeResearchManifestLocator,
        preparations?: readonly import('@closure/shared-contracts').PiNativeResearchPreparedOperands[],
      ) => {
        const prior = reopenNativeResearchManifest(locator, researchReadGuards);
        if (
          !narrowReadContext(prior.context, selected.context).ok ||
          !narrowReadContext(selected.context, prior.context).ok ||
          nativeSourceHash(prior.context.target) !== nativeSourceHash(selected.context.target)
        )
          throw new Error('native-research-context-incompatible');
        if (!preparations?.length || preparations.some((prepared) => !preparedModels.has(prepared)))
          throw new Error('native-research-current-model-preparation-required');
        for (const prepared of preparations) prepared.assertCurrent();
        const retained = prior.modelInputs.flatMap((input) => {
          if (!input.physicalOperands?.length)
            throw new Error('native-research-model-operands-incompatible');
          return input.physicalOperands;
        });
        const matches = (
          operands: import('@closure/shared-contracts').PiNativePhysicalModelOperands,
        ) =>
          preparations.some(
            (prepared) =>
              nativeSourceHash(operands) === nativeSourceHash(preparedModels.get(prepared)),
          );
        if (!retained.length || retained.some((operands) => !matches(operands)))
          throw new Error('native-research-model-operands-incompatible');
        capture.resumeResearch(locator, researchReadGuards);
      },
      sealResearch: (brief) =>
        host.runtime.adapter.transactionSyncQueued((tx) => capture.sealResearchInTx(tx, brief)),
      sealVerification: (outcome) =>
        host.runtime.adapter.transactionSyncQueued((tx) =>
          capture.sealVerificationInTx(tx, outcome),
        ),
    };
    return Object.freeze(handle);
  }
  /** Main-only whole-set recall admission (2026-10-24 collective host macro):
   * ONE queued native transaction re-derives every item's committed reply proof
   * (the same extractor the retained snapshot uses) and re-runs the exact
   * Questions resolve guards for the whole set — ancestor chain, scope narrowing,
   * context hash pinning — then runs the caller's consume synchronously inside
   * that transaction. The callback is trusted main synchronous code. Known async
   * functions are refused before invocation; returned thenables are also refused.
   * These guards cannot prove arbitrary callback purity. Physical source and owner
   * witnesses are rechecked for the whole set immediately before consume. */
  async function withCurrentRecallReadSet<T>(
    items: readonly RecallReadSetItem[],
    consume: SynchronousRecallConsumer<T>,
  ): Promise<T> {
    if (isAsyncFunction(consume)) throw new Error('recall-collective-consume-async-refused');
    if (!items.length) throw new Error('recall-collective-read-set-empty');
    if (items.length > 200) throw new Error('recall-collective-read-set-budget');
    const projectPathOf = items[0].identity.projectPath;
    if (items.some((item) => item.identity.projectPath !== projectPathOf))
      throw new Error('recall-collective-project-mismatch');
    assertProject(projectPathOf);
    const host = await ensureHost();
    return host.runtime.adapter.transactionSyncQueued((tx) => {
      for (const item of items) {
        const basis = workbenchRecallBasisSchema.parse({
          projectPath: item.identity.projectPath,
          sessionId: item.identity.sessionId,
          entryId: item.identity.entryId,
        });
        const derived = readWorkbenchRecallIdentityFactsInTx(tx, basis);
        if (
          derived.status !== 'ok' ||
          canonicalJsonHash(derived.identity as Json) !== canonicalJsonHash(item.identity as Json)
        )
          throw new Error('recall-collective-identity-drift');
        let resolved: ReturnType<typeof readContextQuestions.resolveInTx>;
        try {
          resolved = readContextQuestions.resolveInTx(tx, {
            operation: item.identity.operation,
            expectedContextSha256: item.context.contextSha256,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(
            `recall-collective-context-${message.includes('source-changed') ? 'source-changed' : message.includes('original-input-changed') ? 'original-input-changed' : message.includes('scope-widened') ? 'scope-widened' : 'producer-unavailable'}`,
            { cause: error },
          );
        }
        if (resolved.status !== 'qualified')
          throw new Error(`recall-collective-context-${resolved.reason}`);
        const current = nativeReadContextSchema.parse(resolved.context);
        if (current.projectPath !== item.identity.operation.projectPath)
          throw new Error('recall-collective-context-foreign');
        // Own-context items re-check the committed input binding; inherited ancestor
        // contexts keep their own chain proof (the resolve walk above) — a sibling or
        // foreign reply identity cannot appear here because the identity extractor
        // already re-derived this basis's own committed reply in the same transaction.
        const own =
          current.sessionId === item.identity.operation.sessionId &&
          current.originalRequestId === item.identity.operation.originalRequestId;
        if (own) {
          const binding = current.binding;
          if (
            !binding ||
            binding.inputEntryId !== derived.identity.inputEntryId ||
            binding.inputSha256 !== derived.identity.inputSha256
          )
            throw new Error('recall-collective-original-input-mismatch');
        }
        if (!narrowReadContext(current, item.context).ok)
          throw new Error('recall-collective-context-changed');
      }
      for (const item of items) {
        const original = exactOperationBindingInTx(host, tx, item.identity.operation, 'history');
        for (const operation of original.lineage) {
          const source = exactOperationBindingInTx(host, tx, operation, 'history');
          if (source.revisions.native_chapter_source_basis !== undefined) {
            const receipts = readOperationSourceReceiptsInTx(host, tx, operation, source.revisions);
            assertNativeChapterSourceReceiptsCurrent(projectPathOf, source.revisions, receipts);
          } else if (source.revisions['closure.operation-source-validation'] === 'required') {
            throw new Error('recall-collective-synchronous-source-validator-unavailable');
          }
        }
      }
      for (const item of items) assertQualifiedSourceReadsCurrent(item.sourceQualifications);
      const outcome = consume();
      if (
        outcome !== null &&
        (typeof outcome === 'object' || typeof outcome === 'function') &&
        typeof (outcome as { then?: unknown }).then === 'function'
      ) {
        // Refuse the thenable — object or callable — without awaiting it; attach a no-op continuation so
        // the caller's already-created (possibly rejected) promise cannot surface
        // as a process-level unhandled rejection after our typed refusal.
        void (
          outcome as unknown as { then(onFulfilled: () => void, onRejected: () => void): unknown }
        ).then(
          () => {},
          () => {},
        );
        throw new Error('recall-collective-consume-async-refused');
      }
      return outcome;
    });
  }
  /** Main-only collective-seam owner derivation (2026-10-24): the ROOT ancestor
   * operation whose ordinary completed-root resolve validates this basis's source
   * basis. Own root bases are their own owner (lineage of one); child-consumer
   * bases reuse the exact binding lineage walk — the ordinary post-hoc resolve
   * cannot validate a completed child conversation directly. Read-only: no grant,
   * no second authority; the final whole-set transaction still re-derives the
   * consumer chain from the actual basis. */
  async function currentRecallReadSetOwner(
    rawBasis: import('@closure/shared-contracts').WorkbenchRecallBasis,
  ): Promise<PiNativeOperationRef> {
    const basis = workbenchRecallBasisSchema.parse(rawBasis);
    assertProject(basis.projectPath);
    const host = await ensureHost();
    return host.runtime.adapter.transactionSyncQueued((tx) => {
      const derived = readWorkbenchRecallIdentityFactsInTx(tx, basis);
      if (derived.status !== 'ok') throw new Error(`recall-collective-owner-${derived.reason}`);
      const original = exactOperationBindingInTx(
        host,
        tx,
        derived.identity.operation,
        'history',
        undefined,
      );
      const owner = original.lineage.at(-1);
      if (owner === undefined || owner.projectPath !== basis.projectPath)
        throw new Error('recall-collective-owner-unavailable');
      return owner;
    });
  }
  // Atlas reads and child preparation keep the existing held owner. No ensure,
  // activation, renewal or detached original is allowed on this readonly path.
  const atlasSyncHeld = (signal: AbortSignal) => {
    const held = mutable.state,
      identity = documentWorkIdentity();
    if (!held || held.closed || mutable.closing || mutable.restoreOwner)
      throw new Error('native-atlas-sync-held-owner-required');
    const assertHeld = () => {
      signal.throwIfAborted();
      if (mutable.state !== held || held.closed || mutable.closing || mutable.restoreOwner)
        throw new Error('native-atlas-sync-held-owner-changed');
      assertProjectRestoreAdmissionOpen(projectPath);
      assertDocumentOwnerCurrent(held, identity);
    };
    assertHeld();
    // Delay the actual installation (including its project read) until the
    // genuine parent guard exists. Its native writer keeps this same capture.
    const installNative = (assertParentCurrent: () => void) =>
      installAtlasNativeHost({
        runtime: held.runtime,
        actor,
        context: held.context,
        projectId: identity.registryId,
        capture: {
          projectPath,
          signal,
          assertCurrent: () => {
            assertHeld();
            assertParentCurrent();
          },
        },
      });
    const publication: AcceptedPublicationReader = (selector, original, finalRead) =>
      readSourceUpdatePublication(
        selector,
        finalRead,
        {
          source: 'user',
          signal: original.signal,
          assertCurrent: async () => {
            assertHeld();
            await original.assertCurrent();
            assertHeld();
          },
        },
        original.work,
      );
    return { held, installNative, publication, assertHeld };
  };
  // Readonly is a write-policy mode, not author H/POV authority. Reopen the
  // actual native question/answer and ancestors before any authored Atlas read.
  const captureAtlasSyncParentRead = async (
    held: ReturnType<typeof atlasSyncHeld>,
    operation: PiNativeOperationRef,
    toolOccurrence: import('@closure/shared-contracts').PiNativeLiveToolOccurrence | undefined,
    work: AtlasReadWork,
    original: NativeOriginalRequestBookend,
  ) => {
    const historical = <T>(read: () => T): T => {
      const purpose = { operationKey: nativeSourceHash(operation), active: true };
      try {
        return completedRootReadPurpose.run(purpose, read);
      } finally {
        purpose.active = false;
      }
    };
    const assertOwnerOriginal = (currentWork = work) => {
      currentWork.charge('sourceReads');
      held.assertHeld();
      original.assertCurrent();
      withNativeReadonlySnapshot(projectPath, (tx) => held.held.runtime.owner.guard(tx));
    };
    const unavailable = (
      phase: 'async' | 'sync',
      resolution: Extract<
        import('@closure/shared-contracts').NativeReadContextResolution,
        { status: 'unavailable' }
      >,
    ): never => {
      // The generic resolver has already classified this evidence. Preserve it;
      // unavailable is never evidence of a qualified but insufficient H/POV/T.
      const error = new Error(
        'native-atlas-sync-parent-read-unavailable:' + phase + ':' + resolution.reason,
      );
      error.cause = resolution;
      throw error;
    };
    assertOwnerOriginal();
    const initial =
      toolOccurrence !== undefined
        ? await readContextQuestions.resolve({ operation, toolOccurrence })
        : await (async () => {
            const purpose = { operationKey: nativeSourceHash(operation), active: true };
            try {
              return await completedRootReadPurpose.run(purpose, () =>
                readContextQuestions.resolve({ operation }),
              );
            } finally {
              purpose.active = false;
            }
          })();
    // Recheck outside the resolver catch before classifying any result.
    assertOwnerOriginal();
    if (initial.status !== 'qualified') return unavailable('async', initial);
    const take = (currentWork = work) =>
      withNativeReadonlyConnection(projectPath, () => {
        assertOwnerOriginal(currentWork);
        const resolved = withNativeReadonlySnapshot(projectPath, (tx) => {
          held.assertHeld();
          held.held.runtime.owner.guard(tx);
          const resolve = () =>
            readContextQuestions.resolveInTx(atlasSyncMeteredTx(tx, currentWork), {
              operation,
              toolOccurrence,
            });
          return toolOccurrence !== undefined ? resolve() : historical(resolve);
        });
        // Re-throw exhausted/aborted work and actual owner/original failures
        // outside resolveInTx's existing generic unavailable catch.
        assertOwnerOriginal(currentWork);
        if (resolved.status !== 'qualified') return unavailable('sync', resolved);
        if (
          resolved.context.h.kind !== 'whole-book-author-plan' ||
          resolved.context.pov.kind !== 'author' ||
          resolved.context.provenance.source !== 'native-question' ||
          !resolved.context.binding ||
          resolved.context.t.kind !== 'unknown' ||
          resolved.context.t.reason !== 'author-story-time-unspecified'
        )
          throw new Error('native-atlas-sync-author-whole-parent-required');
        return resolved.context;
      });
    const expected = nativeSourceHash(take());
    if (expected !== nativeSourceHash(initial.context))
      throw new Error('native-atlas-sync-parent-read-changed');
    return (currentWork = work) => {
      if (nativeSourceHash(take(currentWork)) !== expected)
        throw new Error('native-atlas-sync-parent-read-changed');
    };
  };
  const atlasSyncLive = async (
    input: {
      operation: PiNativeOperationRef;
      toolOccurrence: import('@closure/shared-contracts').PiNativeLiveToolOccurrence;
      signal: AbortSignal;
    },
    tool: string,
    work: AtlasReadWork,
  ) => {
    assertProject(input.operation.projectPath);
    if (input.toolOccurrence.toolName !== tool) throw new Error('native-atlas-sync-live-purpose');
    const held = atlasSyncHeld(input.signal),
      original = captureOriginalRequestBookend({
        ...input.operation,
        toolOccurrence: input.toolOccurrence,
      });
    const assertParentRead = await captureAtlasSyncParentRead(
      held,
      input.operation,
      input.toolOccurrence,
      work,
      original,
    );
    const nativeOriginal = original;
    const scopedOriginal: NativeOriginalRequestBookend = {
      original: nativeOriginal.original,
      assertCurrent: assertParentRead,
    };
    // installNative rechecks this original/parent before its first actual read.
    return {
      ...held,
      native: held.installNative(scopedOriginal.assertCurrent),
      original: scopedOriginal,
      // A later validation request gets its own bound; zero-argument source guards keep work.
      validateParentRequest: () => assertParentRead(new AtlasReadWork(input.signal)),
    };
  };
  const atlasSyncSource = async (
    input: {
      proposal: import('@closure/shared-contracts').PiNativeAtlasSyncProposalLocator;
      signal: AbortSignal;
      parentOccurrence?: import('@closure/shared-contracts').PiNativeLiveToolOccurrence;
      parentOriginal?: NativeOriginalRequestBookend;
    },
    work = new AtlasReadWork(input.signal),
  ) => {
    const held = atlasSyncHeld(input.signal);
    if (input.parentOccurrence && !input.parentOriginal)
      throw new Error('native-atlas-sync-live-parent-bookend-required');
    const original =
      input.parentOriginal ??
      captureNativeOriginalRequestRecord({ ...input.proposal.native.operation, actor });
    // Live child preparation already owns this freshly reading parent guard and
    // the same work. Historical reads capture their actual persisted parent here.
    const assertParentRead =
      input.parentOriginal?.assertCurrent ??
      (await captureAtlasSyncParentRead(
        held,
        input.proposal.native.operation,
        input.parentOccurrence,
        work,
        original,
      ));
    const native = held.installNative(assertParentRead);
    const resolved = withNativeReadonlySnapshot(projectPath, (tx) =>
      resolveAtlasSyncProposalInTx(
        tx,
        {
          operation: input.proposal.native.operation,
          occurrence: input.proposal.native.occurrence,
          commandSha256: input.proposal.commandSha256,
          basisSha256: input.proposal.basisSha256,
        },
        work,
      ),
    );
    if (nativeSourceHash(resolved.locator) !== nativeSourceHash(input.proposal))
      throw new Error('native-atlas-sync-proposal-locator-changed');
    // Qualification now retains the actual scoped read original itself. Reuse its
    // real guards rather than adding another post-qualification scope wrapper.
    const source = await qualifyAtlasSyncSource({
      installation: native,
      command: resolved.proposal.command,
      selection: resolved.proposal.selection,
      readAcceptedPublication: held.publication,
      work,
    });
    held.assertHeld();
    source.assertSourcesCurrent();
    held.assertHeld();
    if (nativeSourceHash(source.proposal) !== nativeSourceHash(resolved.proposal))
      throw new Error('native-atlas-sync-source-cut-changed');
    return { ...held, native, source, resolved, work };
  };

  late.assertDiscussionBudgetReadyInTx = assertDiscussionBudgetReadyInTx;
  late.discussionPlans = discussionPlans;
  late.summaryOccurrenceInTx = summaryOccurrenceInTx;

  return {
    assertSourceUpdateRecoveryInTx,
    atlasSyncHeld,
    atlasSyncLive,
    atlasSyncSource,
    buildEnhancedSummaryConsumer,
    buildEnhancedWorldConsumer,
    captureResearchManifest,
    currentRecallReadSetOwner,
    discussionPlans,
    forkNativeSession,
    installSourceUpdateRecoveryWriter,
    installSourceUpdateResumeWriter,
    prepareNativeDocSummaryContext,
    readContextQuestions,
    readQuestionOperationBindingInTx,
    readSourceUpdateAxisCompletions,
    readSourceUpdatePublication,
    researchReadGuards,
    routeNativeDocSummary,
    sourceUpdatePublish,
    sourceUpdateRecoveryIntents,
    sourceUpdateResumeIntents,
    sourceUpdateResumePlanInTx,
    sourceUpdateValidate,
    summaryBindingHash,
    summaryOccurrenceInTx,
    withCurrentRecallReadSet,
  };
}

export type HostWorkflowSupport = ReturnType<typeof createHostWorkflowSupport>;
