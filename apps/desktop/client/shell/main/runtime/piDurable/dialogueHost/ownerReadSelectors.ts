import { nativeDecisionIdentity } from '../nativeDecisionIdentity';
import {
  type NativeEnhancedGoalState,
  readNativeEnhancedGoalState,
} from '../nativeEnhancedGoalStore';
import type { AtlasReadWork } from '../../../atlas/nativeRead';
import {
  ARC_RECIPE_REVISION,
  ATLAS_SYNC_RECIPE_REVISION,
  MANUAL_CHAPTER_RESULT_KIND,
} from '../nativeRecipeConstants';
import { registerDbRuntimePorts } from '../../../core/dbRuntimePorts';
import { registerNativeDialoguePorts } from '../../../core/nativeDialoguePorts';
import {
  isAtlasNativeProducer,
  readAtlasInnerTerminalInTx,
  readAtlasLink,
} from '../atlasHostProxy';
import {
  resolveProjectWorkIdentity,
  qualifySource,
  assertQualifiedSourceReadsCurrent,
} from '../../../fs/sourceObserver';
import type { DerivedAxisUsageNativePorts } from '../../../db/derivedAxisUsage';
import type { SourceQualification } from '@closure/shared-contracts';
import {
  readSourceUpdateActionHistoryInTx,
  assertSourceUpdateFamilyRetiredInTx,
} from '../sourceUpdateResumeFacts';
import { worldPatchAxisSchema } from '@closure/shared-contracts';
import {
  WORKBENCH_CHILD_ROUND_BUDGET_REVISION,
  readWorkbenchChildRound,
} from '../workbenchChildRounds';
import {
  readNativeSourceUpdateInTx,
  assertNativeSourceUpdateCurrentInTx,
  type NativeSourceUpdateArtifact,
  sourceUpdateModelConfigSha256,
  validateNativeSourceUpdateArtifact,
  SOURCE_UPDATE_REVISION,
  sourceUpdatePromptVariables,
} from '../sourceUpdateActions';
import {
  type NativeSourceUpdateAnswer,
  reconstructNativeEnhancedSourceUpdateWorld,
  reconstructNativeSourceUpdateWorld,
} from '../sourceUpdateWorld';
import { loadAgentPrompt, renderTemplate, parseAxisExtraction } from '@closure/desktop-agent';
import { readNativeChapterAcceptedInputInTx } from '../nativeChapterAcceptedInput';
import { resolveEpisodeMetaForChapter, readChapterSource } from '../../../db/chapterChunkIndexer';
import { readNativeConsumedFile } from '../../../fs/nativeConsumedFiles';
import { workbenchSourceUpdateActionInputSchema } from '@closure/shared-contracts';
import {
  type DiscussionExecutionBudget,
  type DiscussionClaimOrigin,
  createWorkbenchDiscussionReadSelectors,
} from '../workbenchDiscussionPlans';
import { readWorkbenchInputOrigin } from '../workbenchInputOrigin';
import { MODEL_RETRY_REVISION } from '../nativeModelRetry';
import { readExternalNativeCompletion } from '../nativeCompletionFacts';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '../nativeSessionPresentationWitness';
import { externalTargetMatchesSelection } from '../externalInvocationFacts';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type {
  ModelRef,
  ResolvedModel,
  PiAuthorityBinding,
  Json,
  PiNativeOperationRef,
  PiNativeLiveToolOccurrence,
  PiNativeOperationUsage,
} from '@closure/shared-contracts';
import { resolveModel } from '../../modelGateway/modelResolution';
import { readNativeBranchOrigin } from '../nativeBranchOrigin';
import { assertSafePath } from '../../../core/pathGuard';
import {
  type NativeLiveToolProducer,
  qualifyNativeAcceptedToolProducer,
  LIVE_TOOL_ORIGIN_SCAN_LIMIT,
  qualifyNativeWorkbenchToolProducer,
  qualifyNativeConfiguredRoleToolProducer,
  qualifyNativeLiveToolProducer,
  qualifyNativeAuthorToolProducer,
  qualifyNativeOriginalAnswer,
  type NativeReadContextIdentity,
  parseNativeLiveToolOccurrence,
  type NativeOriginalRequestWitness,
  readNativeOriginalRequestWitness,
  readNativeReadContextIdentity,
  qualifyNativeOriginalConsumedSystem,
} from '../nativeOriginalRequestWitness';
import {
  isPlainObject,
  parseAttemptRunBudgetHold,
  RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
  sameRunBudgetBindingBlock,
  readRunBudgetFromBindingJson,
} from '../runBudget';
type CachedBindingJsonEntry = {
  parsed: unknown;
  canonicalSha256?: string;
  budget?: ReturnType<typeof readRunBudgetFromBindingJson>;
};
const bindingJsonCache = new Map<string, CachedBindingJsonEntry>();
function readCachedBindingJson(raw: string): CachedBindingJsonEntry {
  const key = `${raw.length}:${createHash('sha256').update(raw, 'utf8').digest('hex')}`;
  let entry = bindingJsonCache.get(key);
  if (entry === undefined) {
    entry = { parsed: JSON.parse(raw) };
    if (bindingJsonCache.size >= 64) bindingJsonCache.delete(bindingJsonCache.keys().next().value!);
    bindingJsonCache.set(key, entry);
  }
  return entry;
}
function cachedBindingCanonicalSha256(raw: string): string {
  const entry = readCachedBindingJson(raw);
  return (entry.canonicalSha256 ??= canonicalJsonHash(entry.parsed as Json));
}
function cachedBindingRunBudget(raw: string): ReturnType<typeof readRunBudgetFromBindingJson> {
  const entry = readCachedBindingJson(raw);
  return (entry.budget ??= readRunBudgetFromBindingJson(raw));
}
import { adjudicateNativeAuthorityInTx, PiAdmissionAuthorityError } from '../authority';
import {
  isBoundedReadonlyToolId,
  isChapterReadToolId,
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
  type NativeOperationSnapshot,
  OPERATION_CALL_KEY_REVISION,
  parseNativeConfiguredRole,
} from '../nativeOperation';
import { readNativeProfileSourceReceiptInTx } from '../nativeProfileSourceReceipt';
import {
  nativeSourceHash,
  currentNativeToolSourceGuard,
  parseNativeToolProducer,
  NATIVE_TOOL_PRODUCER_REVISION,
  nativeToolSessionId,
  nativeProfileAutoOperand,
  qualifyNativeMentionReceipt,
  type NativeToolProducer,
} from '../nativeOperationTool';
import {
  type NativeChapterSourceOccurrenceRow,
  nativeChapterSourceMutationReceiptSchema,
  readNativeChapterSourceReceiptsInTx,
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocumentWithSha,
  assertNativeChapterSourceReceiptsCurrent,
} from '../../nativeChapterSourceReceipt';
import { PREPARATION_ORIGIN_MEMO } from '../nativePreparationWitness';
import {
  type NativeOperationAttemptRow,
  readNativeOperationUsageInTx,
} from '../nativeOperationUsage';
import { canonicalJsonHash } from '../../../core/storeRuntimeCore';
import type { BetterSqliteTransactionContext } from '../sqliteAdapter';
import type { PiRunBudgetBindingBlock } from '@closure/shared-contracts';
import { realKeyIdOf } from '../modelsGateway';
import { classifyNativeOperationProjectionAmbiguousInTx } from '../gatewayServices';
import { withNativeReadonlySnapshot } from '../nativeReadonlySnapshot';
import { captureNativeToolManifest as captureToolManifest } from '../nativeOperationTool';
import { readNativeManualChapterOperationInTx } from '../nativeManualChapterLanding';
import {
  assertConfiguredRoleControls,
  type ConfiguredOrigin,
  nativeId,
  type NativeOriginalOriginInput,
  type NativeOwnerReadContext,
  type NativeTurnControls,
  originalThinkingControl,
  permitsNativeMode,
  sessionRefusal,
  TURN_CONTROLS_REVISION,
} from './typesAndGuards';
import { readTurnControls } from '../piBlobStore';
const UNANSWERED_CHAPTER_LOCAL_ROOT_ROLES = new Set([
  'director',
  'plan-review',
  'brief-reviewer-node',
  'brief-reviewer-agent',
]);
const UNANSWERED_CHAPTER_LOCAL_ROOT_TASK_SCAN_LIMIT = 256;
export function createNativeOwnerReadSelectors(
  projectPath: string,
  actor: string,
  resolveExternalModel: (ref: ModelRef) => ResolvedModel = resolveModel,
) {
  const readNativeAuthorityChainInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    conversationId: string,
    permissions?: readonly string[],
    skipCurrent = false,
  ): PiAuthorityBinding[] => {
    const chain: PiAuthorityBinding[] = [];
    const seen = new Set<string>();
    let current: string | undefined = conversationId;
    while (current !== undefined) {
      if (seen.has(current) || seen.size >= 64)
        return sessionRefusal('native-session-ancestry-unsupported');
      seen.add(current);
      const stored = tx.getSync<{ record: string }>(
        'SELECT record FROM conversations WHERE id = ?',
        nativeId(current),
      );
      if (stored === undefined) return sessionRefusal('native-session-conversation-missing');
      let record: { id?: unknown; parent?: { conversationId?: unknown; at?: unknown } };
      try {
        record = JSON.parse(stored.record);
      } catch {
        return sessionRefusal('native-session-ancestry-corrupt');
      }
      if (record === null || typeof record !== 'object' || String(record.id) !== current) {
        return sessionRefusal('native-session-ancestry-corrupt');
      }
      if (!skipCurrent || current !== conversationId) {
        const verdict = host.authority.adjudicateInTx(tx, 'conversation', current, {
          actor,
          expectedProjectPath: projectPath,
        });
        if (!verdict.ok) return sessionRefusal(`native-session-${verdict.code}`);
        if (
          permissions?.some(
            (permission) => !permitsNativeMode(verdict.binding.permissions, permission),
          )
        ) {
          return sessionRefusal('native-session-policy-denied');
        }
        const binding = verdict.binding;
        if (
          ![binding.inputRevision, binding.basisEpoch, binding.cancelGeneration].every(
            Number.isSafeInteger,
          ) ||
          binding.inputRevision < 1 ||
          binding.basisEpoch < 1 ||
          binding.cancelGeneration < 0
        ) {
          return sessionRefusal('native-session-authority-unsupported');
        }
        chain.push(binding);
      }
      if (record.parent === undefined) break;
      if (
        record.parent === null ||
        typeof record.parent !== 'object' ||
        typeof record.parent.conversationId !== 'number' ||
        typeof record.parent.at !== 'number' ||
        !Number.isSafeInteger(record.parent.at) ||
        record.parent.at < 0
      ) {
        return sessionRefusal('native-session-ancestry-corrupt');
      }
      current = String(record.parent.conversationId);
      nativeId(current);
    }
    return chain;
  };
  const readNativeParentsInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    conversationId: string,
    explicitParent?: string,
    arcInput = false,
    atlasInput = false,
  ): NativeTurnControls['nativeParents'] => {
    const chain = readNativeAuthorityChainInTx(host, tx, conversationId, undefined, true);
    if (
      explicitParent !== undefined &&
      !chain.some((binding) => binding.scopeId === explicitParent)
    ) {
      chain.push(...readNativeAuthorityChainInTx(host, tx, explicitParent));
    }
    const current = host.authority.adjudicateInTx(tx, 'conversation', conversationId, {
      actor,
      expectedProjectPath: projectPath,
    });
    const operationOrigin =
      current.ok && current.binding.revisions[OPERATION_ORIGIN_REVISION] !== undefined
        ? (JSON.parse(current.binding.revisions[OPERATION_ORIGIN_REVISION]) as ConfiguredOrigin)
        : undefined;
    const enhancedSolver =
      operationOrigin?.kind === 'operation' && operationOrigin.enhanced?.phase === 'tvd';
    if (
      arcInput ||
      atlasInput ||
      enhancedSolver ||
      (current.ok &&
        (current.binding.revisions[ARC_RECIPE_REVISION] !== undefined ||
          current.binding.revisions[ATLAS_SYNC_RECIPE_REVISION] !== undefined))
    ) {
      // The original configured native parent and the business parent are distinct
      // for a chapter oneshot. Retain both current cancellation fences.
      const mapped = tx.allSync<{ parent_business_id: string | null }>(
        "SELECT parent_business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind='child'",
        projectPath,
        conversationId,
      );
      if (mapped.length > 1) return sessionRefusal('native-session-parent-map-ambiguous');
      const parents = new Set<string>();
      if (mapped[0]?.parent_business_id) {
        const rows = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
          projectPath,
          mapped[0].parent_business_id,
        );
        if (rows.length !== 1) return sessionRefusal('native-session-parent-map-unavailable');
        parents.add(rows[0].conversation_id);
      }
      const originParent = current.ok
        ? current.binding.revisions['origin-parent-conversation']
        : undefined;
      if (originParent !== undefined) {
        nativeId(originParent);
        parents.add(originParent);
      }
      for (const parent of parents)
        if (!chain.some((binding) => binding.scopeId === parent))
          chain.push(...readNativeAuthorityChainInTx(host, tx, parent));
    }
    const unique = new Map(chain.map((binding) => [binding.scopeId, binding.cancelGeneration]));
    return [...unique].map(([id, cancelGeneration]) => ({ conversationId: id, cancelGeneration }));
  };
  const parseNativeParents = (value: unknown): NativeTurnControls['nativeParents'] => {
    if (!Array.isArray(value) || value.length > 64)
      return sessionRefusal('native-session-parent-witness-unsupported');
    const seen = new Set<string>();
    for (const parent of value as NativeTurnControls['nativeParents']) {
      if (
        parent === null ||
        typeof parent !== 'object' ||
        typeof parent.conversationId !== 'string' ||
        !Number.isSafeInteger(parent.cancelGeneration) ||
        parent.cancelGeneration < 0 ||
        seen.has(parent.conversationId)
      ) {
        return sessionRefusal('native-session-parent-witness-unsupported');
      }
      nativeId(parent.conversationId);
      seen.add(parent.conversationId);
    }
    return value as NativeTurnControls['nativeParents'];
  };
  const assertFrozenNativeParents = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    conversationId: string,
    explicitParent: string | undefined,
    controlsText: unknown,
  ): NativeTurnControls['nativeParents'] => {
    const current = readNativeParentsInTx(host, tx, conversationId, explicitParent);
    // Parentless old records need no invented ancestor. Current branches require a positive frozen witness.
    if (controlsText === undefined && current.length === 0) return [];
    let controls: { nativeParents?: unknown };
    try {
      controls = JSON.parse(typeof controlsText === 'string' ? controlsText : '');
    } catch {
      return sessionRefusal('native-session-parent-witness-unsupported');
    }
    const frozen = parseNativeParents(controls?.nativeParents);
    if (
      current.length !== frozen.length ||
      frozen.some(
        (parent) =>
          !current.some(
            (binding) =>
              binding.conversationId === parent.conversationId &&
              binding.cancelGeneration === parent.cancelGeneration,
          ),
      )
    ) {
      return sessionRefusal('native-session-parent-cancel-generation-mismatch');
    }
    return frozen;
  };
  const readOriginalProducerInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    input: NativeOriginalOriginInput,
    visited: Set<string>,
  ) => {
    const key = input.sessionId + '\0' + input.originalRequestId;
    if (visited.has(key) || visited.size >= 64)
      return sessionRefusal('native-one-shot-original-nested-chain-unsupported');
    visited.add(key);
    const mappings = tx.allSync<{
      conversation_id: string;
      parent_business_id: string | null;
      map_kind: string;
    }>(
      `SELECT conversation_id, parent_business_id, map_kind FROM closure_pi_session_map
       WHERE project_path = ? AND business_id = ? AND map_kind IN ('session', 'child', 'oneshot', 'card')`,
      projectPath,
      input.sessionId,
    );
    if (mappings.length !== 1)
      return sessionRefusal(
        mappings.length
          ? 'native-one-shot-original-map-ambiguous'
          : 'native-one-shot-original-map-unavailable',
      );
    const mapping = mappings[0];
    const conversationId = mapping.conversation_id;
    nativeId(conversationId);
    if (
      input.expectedConversationId !== undefined &&
      conversationId !== input.expectedConversationId
    )
      return sessionRefusal('native-one-shot-original-map-mismatch');
    const submissionRow = tx.getSync<{ record: string; status: string }>(
      'SELECT record, status FROM submissions WHERE conversation_id = ? AND request_id = ?',
      Number(conversationId),
      input.originalRequestId,
    );
    const binding = tx.getSync<{ binding_json: string | null }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
      conversationId,
      input.originalRequestId,
    );
    const allowEnhancedUnansweredRoot =
      input.acceptedToolSource === undefined &&
      input.toolOccurrence === undefined &&
      submissionRow?.status === 'unanswered' &&
      (() => {
        try {
          const parsed = (
            typeof binding?.binding_json === 'string'
              ? readCachedBindingJson(binding.binding_json).parsed
              : null
          ) as { authority?: { revisions?: Record<string, string> } } | null;
          const op = parsed?.authority?.revisions?.[OPERATION_REVISION];
          return (
            typeof op === 'string' && Boolean(parseNativeOperationSnapshot(op).enhancedGeneration)
          );
        } catch {
          return false;
        }
      })();
    const allowUnansweredChapterLocalRoot =
      input.acceptedToolSource === undefined &&
      input.toolOccurrence === undefined &&
      input.configuredRoleWitness === true &&
      input.nativeAuthorParamsHash === undefined &&
      submissionRow?.status === 'unanswered' &&
      (() => {
        try {
          if (typeof binding?.binding_json !== 'string') return false;
          const parsed = readCachedBindingJson(binding.binding_json).parsed as {
            authority?: { revisions?: Record<string, string> };
          } | null;
          const revisions = parsed?.authority?.revisions;
          const opText = revisions?.[OPERATION_REVISION];
          const execText = revisions?.['closure.chapter-execution'];
          if (typeof opText !== 'string' || typeof execText !== 'string') return false;
          const snapshot = parseNativeOperationSnapshot(opText);
          if (
            snapshot.projectPath !== projectPath ||
            snapshot.sessionId !== input.sessionId ||
            snapshot.originalRequestId !== input.originalRequestId ||
            snapshot.rootSource !== 'chapter-chain' ||
            (snapshot.rootKind !== 'child' && snapshot.rootKind !== undefined) ||
            !UNANSWERED_CHAPTER_LOCAL_ROOT_ROLES.has(snapshot.rootRole) ||
            !snapshot.parentOperation ||
            snapshot.parentOperation.role !== snapshot.rootRole ||
            snapshot.parentOperation.toolOccurrence?.toolName !== 'write_chapter'
          ) {
            return false;
          }
          const exec = JSON.parse(execText) as unknown;
          if (
            !isPlainObject(exec) ||
            exec.version !== 1 ||
            !isPlainObject(exec.parent) ||
            exec.parent.projectPath !== projectPath ||
            exec.parent.sessionId !== snapshot.parentOperation.operation.sessionId ||
            exec.parent.originalRequestId !==
              snapshot.parentOperation.operation.originalRequestId ||
            !isPlainObject(exec.occurrence) ||
            exec.occurrence.toolName !== 'write_chapter' ||
            exec.occurrence.callId !== snapshot.parentOperation.toolOccurrence.callId ||
            exec.occurrence.sourceMessageId !==
              snapshot.parentOperation.toolOccurrence.sourceMessageId ||
            exec.occurrence.callIndex !== snapshot.parentOperation.toolOccurrence.callIndex ||
            !isPlainObject(exec.child) ||
            exec.child.sessionId !== snapshot.sessionId ||
            exec.child.requestId !== snapshot.originalRequestId ||
            exec.child.role !== snapshot.rootRole ||
            exec.child.invocationKey !== snapshot.rootInvocationKey ||
            exec.child.attempt !== snapshot.rootAttempt
          ) {
            return false;
          }
          const taskRows = tx.allSync<{ record: string }>(
            `SELECT record FROM tasks WHERE conversation_id = ? LIMIT ${UNANSWERED_CHAPTER_LOCAL_ROOT_TASK_SCAN_LIMIT + 1}`,
            Number(conversationId),
          );
          if (taskRows.length > UNANSWERED_CHAPTER_LOCAL_ROOT_TASK_SCAN_LIMIT) return false;
          for (const taskRow of taskRows) {
            const task = JSON.parse(taskRow.record) as unknown;
            if (
              !isPlainObject(task) ||
              String(task.conversationId) !== conversationId ||
              task.abortRequested !== false ||
              !isPlainObject(task.state) ||
              task.state.status !== 'terminal'
            ) {
              return false;
            }
          }
          return true;
        } catch {
          return false;
        }
      })();
    const allowCrashedWriteChapterParent =
      input.toolOccurrence?.toolName === 'write_chapter' &&
      input.configuredRoleWitness === true &&
      input.nativeAuthorParamsHash === undefined;
    const summaryContinuation = host.summaryContinuation(tx, input);
    const allowCrashedConfiguredParent = allowCrashedWriteChapterParent || summaryContinuation;
    if (
      input.acceptedToolSource !== undefined
        ? !submissionRow || !['placed', 'done'].includes(submissionRow.status)
        : input.toolOccurrence === undefined
          ? submissionRow?.status !== 'done' &&
            !allowEnhancedUnansweredRoot &&
            !allowUnansweredChapterLocalRoot
          : !submissionRow ||
            !(
              allowCrashedConfiguredParent ? ['placed', 'done', 'unanswered'] : ['placed', 'done']
            ).includes(submissionRow.status)
    )
      return sessionRefusal('native-one-shot-original-submission-unavailable');
    if (!submissionRow) return sessionRefusal('native-one-shot-original-submission-unavailable');
    let producer: { taskId: number };
    let liveProducer: NativeLiveToolProducer | undefined;
    if (input.acceptedToolSource !== undefined) {
      const source = input.acceptedToolSource;
      const read = (table: 'entries' | 'tasks', id: number) =>
        JSON.parse(
          tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id = ?`, id)?.record ??
            '',
        );
      const submission = JSON.parse(submissionRow!.record);
      const tool = read('tasks', source.toolTaskId);
      if (
        isPlainObject(tool) &&
        isPlainObject(tool.state) &&
        (tool.state.status !== 'terminal' ||
          !isPlainObject(tool.state.outcome) ||
          tool.state.outcome.status !== 'completed')
      )
        return sessionRefusal('native-author-publication-uncommitted');
      const resultId = tool?.state?.outcome?.result?.entryId;
      if (!Number.isSafeInteger(resultId) || resultId < 1)
        return sessionRefusal('native-author-publication-result-missing');
      const result = read('entries', resultId);
      const message = result?.model?.[0];
      if (
        isPlainObject(message) &&
        (message.isError !== false ||
          !isPlainObject(message.details) ||
          !isPlainObject(message.details.authorProposal))
      )
        return sessionRefusal('native-author-publication-uncommitted');
      liveProducer = qualifyNativeAcceptedToolProducer(
        {
          ...source,
          ...input,
          occurrence: source.occurrence,
          conversationId,
          submission,
          inputEntry: read('entries', source.inputEntryId),
          assistant: read('entries', Number(source.occurrence.sourceMessageId.slice(3))),
          generation: read('tasks', source.taskId),
          tool,
          result,
        },
        { tx, projectPath },
      );
      producer = liveProducer;
    } else if (input.toolOccurrence !== undefined) {
      try {
        const submission = JSON.parse(submissionRow.record);
        const inputEntry = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id = ?',
            submission?.entry,
          )?.record ?? '',
        );
        const assistant = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id = ?',
            Number(input.toolOccurrence.sourceMessageId.slice(3)),
          )?.record ?? '',
        );
        const generation = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM tasks WHERE id = ?',
            assistant?.byTaskId,
          )?.record ?? '',
        );
        if (submissionRow.status === 'unanswered' && allowCrashedConfiguredParent) {
          const entryId = Number(input.toolOccurrence.sourceMessageId.slice(3));
          const calls =
            isPlainObject(assistant) &&
            assistant.id === entryId &&
            assistant.kind === 'pi.assistant' &&
            String(assistant.conversationId) === conversationId &&
            Array.isArray(assistant.model) &&
            isPlainObject(assistant.model[0]) &&
            Array.isArray(assistant.model[0].content)
              ? assistant.model[0].content.filter(
                  (part: unknown) => isPlainObject(part) && part.type === 'toolCall',
                )
              : [];
          const call = calls[input.toolOccurrence.callIndex];
          if (
            !isPlainObject(submission) ||
            submission.type !== 'input' ||
            String(submission.conversationId) === '' ||
            String(submission.conversationId) !== conversationId ||
            submission.requestId !== input.originalRequestId ||
            !isPlainObject(inputEntry) ||
            inputEntry.kind !== 'pi.user' ||
            inputEntry.id !== submission.entry ||
            !isPlainObject(call) ||
            call.id !== input.toolOccurrence.callId ||
            call.name !== input.toolOccurrence.toolName ||
            !isPlainObject(call.arguments) ||
            !isPlainObject(generation) ||
            generation.id !== assistant?.byTaskId ||
            generation.kind !== 'pi.generation' ||
            String(generation.conversationId) !== conversationId ||
            generation.abortRequested !== false ||
            !isPlainObject(generation.state) ||
            generation.state.status !== 'terminal'
          ) {
            return sessionRefusal('native-one-shot-original-live-generation-unavailable');
          }
          producer = { taskId: Number(generation.id) };
        } else {
          const ids: unknown = generation?.state?.checkpoint?.tools;
          if (
            !Array.isArray(ids) ||
            ids.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT ||
            !ids.every((id) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
          )
            return sessionRefusal('native-one-shot-original-live-task-window-unsupported');
          const tools = ids.map((id) =>
            JSON.parse(
              tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id = ?', id)?.record ??
                '',
            ),
          );
          const facts = {
            ...input,
            conversationId,
            occurrence: input.toolOccurrence,
            submission,
            inputEntry,
            assistant,
            generation,
            tools,
          };
          liveProducer =
            generation?.memos?.[PREPARATION_ORIGIN_MEMO]?.kind === 'generic'
              ? qualifyNativeWorkbenchToolProducer(
                  tx,
                  facts,
                  projectPath,
                  input.nativeAuthorParamsHash,
                )
              : input.nativeAuthorParamsHash === undefined
                ? (input.configuredRoleWitness === true || host.hasExternal(conversationId)
                    ? qualifyNativeConfiguredRoleToolProducer
                    : qualifyNativeLiveToolProducer)(facts)
                : qualifyNativeAuthorToolProducer({
                    ...facts,
                    acceptedParamsHash: input.nativeAuthorParamsHash,
                  });
          producer = liveProducer;
        }
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('native-one-shot-original-'))
          throw error;
        return sessionRefusal('native-one-shot-original-live-record-corrupt');
      }
    } else if (allowEnhancedUnansweredRoot || allowUnansweredChapterLocalRoot) {
      let submission: Record<string, unknown> | null = null;
      let inputEntry: Record<string, unknown> | null = null;
      try {
        submission = JSON.parse(submissionRow.record) as Record<string, unknown>;
        inputEntry =
          typeof submission?.entry === 'number'
            ? (JSON.parse(
                tx.getSync<{ record: string }>(
                  'SELECT record FROM entries WHERE id = ?',
                  submission.entry,
                )?.record ?? 'null',
              ) as Record<string, unknown>)
            : null;
      } catch {
        return sessionRefusal('native-one-shot-original-producer-corrupt');
      }
      if (
        !isPlainObject(submission) ||
        submission.type !== 'input' ||
        String(submission.conversationId) !== conversationId ||
        submission.requestId !== input.originalRequestId ||
        !isPlainObject(inputEntry) ||
        inputEntry.kind !== 'pi.user' ||
        inputEntry.id !== submission.entry ||
        String(inputEntry.conversationId) !== conversationId
      ) {
        return sessionRefusal('native-one-shot-original-answer-unavailable');
      }
      producer = { taskId: 0 };
    } else {
      let submission: { answer?: unknown };
      let answer: { byTaskId?: unknown };
      let task: unknown;
      try {
        submission = JSON.parse(submissionRow.record);
        if (
          typeof submission?.answer !== 'number' ||
          !Number.isSafeInteger(submission.answer) ||
          submission.answer < 1
        )
          return sessionRefusal('native-one-shot-original-answer-unavailable');
        const answerRow = tx.getSync<{ record: string }>(
          'SELECT record FROM entries WHERE id = ?',
          submission.answer,
        );
        answer = JSON.parse(answerRow?.record ?? '');
        if (
          typeof answer?.byTaskId !== 'number' ||
          !Number.isSafeInteger(answer.byTaskId) ||
          answer.byTaskId < 1
        )
          return sessionRefusal('native-one-shot-original-producer-unavailable');
        const taskRow = tx.getSync<{ record: string }>(
          'SELECT record FROM tasks WHERE id = ?',
          answer.byTaskId,
        );
        task = JSON.parse(taskRow?.record ?? '');
      } catch {
        return sessionRefusal('native-one-shot-original-producer-corrupt');
      }
      producer = qualifyNativeOriginalAnswer({
        conversationId,
        originalRequestId: input.originalRequestId,
        submission,
        answer,
        task,
      });
    }
    const current = host.authority.adjudicateInTx(tx, 'conversation', conversationId, {
      actor,
      expectedProjectPath: projectPath,
    });
    if (!current.ok) return sessionRefusal(`native-one-shot-original-${current.code}`);
    let costTaskId = producer.taskId;
    const producingTask =
      producer.taskId === 0
        ? undefined
        : JSON.parse(
            tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id = ?', producer.taskId)
              ?.record ?? '',
          );
    const producerEntryId = input.toolOccurrence
      ? Number(input.toolOccurrence.sourceMessageId.slice(3))
      : producingTask?.state?.outcome?.result?.entryId;
    const producerEntry =
      producerEntryId === undefined
        ? undefined
        : JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM entries WHERE id = ?',
              producerEntryId,
            )?.record ?? '',
          );
    const invocationDiagnostics = producerEntry?.model?.[0]?.diagnostics?.filter(
      (diagnostic: { type?: string }) => diagnostic.type === 'closure.external-usage',
    );
    if (invocationDiagnostics?.length) {
      if (invocationDiagnostics.length !== 1 || producerEntry.byTaskId !== producer.taskId)
        return sessionRefusal('cli-native-original-alias-invalid');
      const attemptId = invocationDiagnostics[0].details?.invocationAttemptId;
      const attempt =
        typeof attemptId === 'string'
          ? tx.getSync<{ task_id: string; conversation_id: string; outcome_json: string }>(
              'SELECT task_id, conversation_id, outcome_json FROM closure_pi_attempts WHERE attempt_id = ?',
              attemptId,
            )
          : undefined;
      const invocation = attempt && JSON.parse(attempt.outcome_json).cliInvocation;
      if (
        !attempt ||
        attempt.conversation_id !== conversationId ||
        !/^[1-9][0-9]*$/.test(attempt.task_id) ||
        invocation?.version !== 1 ||
        invocation.originalRequestId !== input.originalRequestId ||
        invocation.taskId !== attempt.task_id
      ) {
        return sessionRefusal('cli-native-original-alias-unavailable');
      }
      costTaskId = Number(attempt.task_id);
    }
    return {
      mapping,
      conversationId,
      liveProducer,
      binding,
      current,
      costTaskId,
      invocationDiagnostics,
      ...(allowEnhancedUnansweredRoot ? { enhancedPreflight: true as const } : {}),
      ...(allowUnansweredChapterLocalRoot ? { unansweredChapterLocalRoot: true as const } : {}),
      ...(submissionRow.status === 'unanswered' && allowCrashedWriteChapterParent
        ? { crashedWriteChapterParent: true as const }
        : {}),
    };
  };
  const readOriginalAncestryInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    input: NativeOriginalOriginInput,
    facts: ReturnType<typeof readOriginalProducerInTx>,
    witness: NativeReadContextIdentity,
  ) => {
    const { mapping, conversationId, current } = facts;
    if (input.toolOccurrence !== undefined || input.acceptedToolSource !== undefined) {
      if (JSON.stringify(witness.authority.media) !== JSON.stringify(current.binding.media))
        return sessionRefusal('native-one-shot-original-live-media-mismatch');
    }
    if (
      !permitsNativeMode(witness.authority.permissions, 'readonly') ||
      !permitsNativeMode(current.binding.permissions, 'readonly')
    ) {
      return sessionRefusal('native-one-shot-original-policy-denied');
    }
    let explicitParent: string | undefined;
    if (mapping.parent_business_id !== null) {
      const parents = tx.allSync<{ conversation_id: string }>(
        `SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND business_id = ? AND map_kind IN ('session', 'child', 'oneshot', 'card')`,
        projectPath,
        mapping.parent_business_id,
      );
      if (parents.length !== 1)
        return sessionRefusal('native-one-shot-original-parent-map-unsupported');
      explicitParent = parents[0].conversation_id;
    }
    assertFrozenNativeParents(host, tx, conversationId, explicitParent, witness.controlsText);
    readNativeAuthorityChainInTx(host, tx, conversationId, ['readonly']);
    if (explicitParent !== undefined)
      readNativeAuthorityChainInTx(host, tx, explicitParent, ['readonly']);
    if (witness.sourceRevisions['origin-original-request'] !== undefined) {
      const refs = witness.sourceRevisions;
      const parentSession = refs['origin-session'],
        parentRequest = refs['origin-original-request'],
        parentConversation = refs['origin-parent-conversation'];
      const hash = refs['origin-original-binding-hash'];
      if (
        !parentSession ||
        !parentRequest ||
        !parentConversation ||
        !/^[0-9a-f]{64}$/.test(hash ?? '') ||
        parentConversation === conversationId
      )
        return sessionRefusal('native-one-shot-original-nested-reference-unsupported');
      const parentRow = tx.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        parentConversation,
        parentRequest,
      );
      if (!parentRow || cachedBindingCanonicalSha256(parentRow.binding_json) !== hash)
        return sessionRefusal('native-one-shot-original-parent-binding-mismatch');
      const parentBinding = readCachedBindingJson(parentRow.binding_json).parsed as {
        authority?: { revisions?: Record<string, string> };
      };
      const controls = JSON.parse(
        parentBinding.authority?.revisions?.[TURN_CONTROLS_REVISION] ?? '',
      ) as NativeTurnControls;
      const occurrence =
        refs['origin-tool-occurrence'] === undefined
          ? undefined
          : parseNativeLiveToolOccurrence(JSON.parse(refs['origin-tool-occurrence']));
      if (occurrence) {
        const entry: unknown = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            Number(occurrence.sourceMessageId.slice(3)),
          )?.record ?? 'null',
        );
        const assistant =
          isPlainObject(entry) && Array.isArray(entry.model) ? entry.model[0] : undefined;
        const calls =
          isPlainObject(assistant) && Array.isArray(assistant.content)
            ? assistant.content.filter((value) => isPlainObject(value) && value.type === 'toolCall')
            : [];
        const call = calls[occurrence.callIndex];
        if (
          !isPlainObject(entry) ||
          entry.kind !== 'pi.assistant' ||
          String(entry.conversationId) !== parentConversation ||
          !isPlainObject(call) ||
          call.id !== occurrence.callId ||
          call.name !== occurrence.toolName
        )
          return sessionRefusal('native-one-shot-original-parent-occurrence-unavailable');
      }
      const parentSubmission = tx.getSync<{ status: string }>(
        'SELECT status FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(parentConversation),
        parentRequest,
      );
      const parentInput: NativeOriginalOriginInput = {
        sessionId: parentSession,
        originalRequestId: parentRequest,
        expectedConversationId: parentConversation,
        modelRef: controls.modelRef,
        fallbacks: controls.fallbacks,
        thinkingLevel: originalThinkingControl(controls),
        generation: controls.generation ?? undefined,
        configuredRoleWitness: true,
        ...(parentSubmission?.status === 'done' || occurrence === undefined
          ? {}
          : { toolOccurrence: occurrence }),
      };
      return { input: parentInput, explicitParent };
    }
    return undefined;
  };
  const readOneShotOriginInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    input: NativeOriginalOriginInput,
    visited = new Set<string>(),
  ): NativeOriginalRequestWitness & {
    conversationId: string;
    liveProducer?: NativeLiveToolProducer;
  } => {
    const facts = readOriginalProducerInTx(host, tx, input, visited);
    const { conversationId, liveProducer, binding, current, costTaskId, invocationDiagnostics } =
      facts;
    const activeExternal = host.activeExternal(conversationId);
    // Judge attempts share this original task, but are not unfinished normal
    // generation. Their own admission/dispatch guards retain all budget holds.
    const rows = facts.unansweredChapterLocalRoot
      ? tx.allSync<{ attempt_id: string; outcome_json: string | null; status: string }>(
          `SELECT attempt_id, outcome_json, status FROM closure_pi_attempts WHERE conversation_id = ? AND status != 'denied'
           AND phase NOT LIKE 'enhanced-decision:%'
           LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT + 1}`,
          conversationId,
        )
      : tx.allSync<{ attempt_id: string; outcome_json: string | null; status: string }>(
          `SELECT attempt_id, outcome_json, status FROM closure_pi_attempts WHERE conversation_id = ? AND task_id = ? AND status != 'denied'
           AND phase NOT LIKE 'enhanced-decision:%'
           LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT + 1}`,
          conversationId,
          String(costTaskId),
        );
    const holds = rows.map((row) => ({
      ...row,
      nativeCompletionQualified:
        readExternalNativeCompletion(tx, {
          attemptId: row.attempt_id,
          conversationId,
          originalRequestId: input.originalRequestId,
          outcome: JSON.parse(row.outcome_json ?? 'null'),
        }) !== undefined,
    }));
    if (holds.length > RUN_BUDGET_TASK_HOLD_SCAN_LIMIT)
      return sessionRefusal('native-one-shot-original-hold-window-exhausted');
    const chapterContinuation = host.chapterContinuation(
      tx,
      input.sessionId,
      input.originalRequestId,
    );
    const witness = readNativeOriginalRequestWitness({
      ...input,
      conversationId,
      bindingJson: binding?.binding_json,
      ...(chapterContinuation === undefined ? {} : { chapterContinuation }),
      current: current.binding,
      actor,
      projectPath,
      holds,
      fallbacks: input.fallbacks,
      maxOutputTokens: input.maxOutputTokens,
      planId: input.planId,
      ...(facts.enhancedPreflight ? { enhancedPreflight: true } : {}),
      ...(facts.unansweredChapterLocalRoot ? { unansweredChapterLocalRoot: true } : {}),
      ...(facts.crashedWriteChapterParent ? { crashedWriteChapterParent: true } : {}),
      ...(activeExternal &&
      activeExternal.taskId === String(costTaskId) &&
      (!invocationDiagnostics?.length ||
        invocationDiagnostics[0].details?.invocationAttemptId === activeExternal.attemptId)
        ? { cliInFlight: true }
        : {}),
      ...(input.acceptedToolSource === undefined ? {} : { acceptedToolRead: true }),
    });
    const nested = readOriginalAncestryInTx(host, tx, input, facts, witness);
    if (nested) {
      const parent = readOneShotOriginInTx(host, tx, nested.input, visited);
      if (
        nested.explicitParent !== parent.conversationId ||
        !sameRunBudgetBindingBlock(parent.block, witness.block)
      )
        return sessionRefusal('native-one-shot-original-parent-domain-mismatch');
    }
    return { ...witness, conversationId, ...(liveProducer !== undefined ? { liveProducer } : {}) };
  };
  /** Local read identity only. Paid readers continue through readOneShotOriginInTx. */
  const readReadContextOriginInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    input: NativeOriginalOriginInput,
    visited = new Set<string>(),
  ): NativeReadContextIdentity & {
    conversationId: string;
    liveProducer?: NativeLiveToolProducer;
  } => {
    const facts = readOriginalProducerInTx(host, tx, input, visited);
    const { conversationId, liveProducer, binding, current } = facts;
    const chapterContinuation = host.chapterContinuation(
      tx,
      input.sessionId,
      input.originalRequestId,
    );
    const witness = readNativeReadContextIdentity({
      ...input,
      conversationId,
      bindingJson: binding?.binding_json,
      ...(chapterContinuation === undefined ? {} : { chapterContinuation }),
      current: current.binding,
      actor,
      projectPath,
      fallbacks: input.fallbacks,
      maxOutputTokens: input.maxOutputTokens,
      planId: input.planId,
    });
    const nested = readOriginalAncestryInTx(host, tx, input, facts, witness);
    if (nested) {
      const parent = readReadContextOriginInTx(host, tx, nested.input, visited);
      if (
        nested.explicitParent !== parent.conversationId ||
        !sameRunBudgetBindingBlock(parent.block, witness.block)
      )
        return sessionRefusal('native-one-shot-original-parent-domain-mismatch');
    }
    return { ...witness, conversationId, ...(liveProducer !== undefined ? { liveProducer } : {}) };
  };
  type ExactOperationBinding = {
    snapshot: NativeOperationSnapshot;
    block: PiRunBudgetBindingBlock;
    rawBlock: PiRunBudgetBindingBlock;
    conversationId: string;
    revisions: Record<string, string>;
    lineage: readonly PiNativeOperationRef[];
  };
  const readOperationBindingRecordInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    ref: PiNativeOperationRef,
    forCancellation: boolean | 'history',
    visited: Set<string>,
  ) => {
    const lineage: readonly PiNativeOperationRef[] = [{ ...ref }];
    const key = `${ref.sessionId}\u0000${ref.originalRequestId}`;
    if (visited.has(key) || visited.size >= 64)
      return sessionRefusal('native-operation-parent-window-unsupported');
    visited.add(key);
    if (ref.projectPath !== projectPath || !ref.sessionId || !ref.originalRequestId)
      return sessionRefusal('native-operation-reference-invalid');
    const mappings = tx.allSync<{ conversation_id: string; map_kind: string }>(
      "SELECT conversation_id,map_kind FROM closure_pi_session_map WHERE project_path = ? AND map_kind IN ('session','child','oneshot','card') AND business_id = ?",
      projectPath,
      ref.sessionId,
    );
    if (mappings.length !== 1)
      return sessionRefusal('native-operation-map-unavailable-or-ambiguous');
    const conversationId = mappings[0].conversation_id;
    const row = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
      conversationId,
      ref.originalRequestId,
    );
    let binding: Record<string, unknown>;
    let budget: ReturnType<typeof readRunBudgetFromBindingJson>;
    try {
      const cached = readCachedBindingJson(row?.binding_json ?? '');
      binding = cached.parsed as Record<string, unknown>;
      budget = cached.budget ??= readRunBudgetFromBindingJson(row?.binding_json);
    } catch {
      return sessionRefusal('native-operation-binding-corrupt');
    }
    if (
      !isPlainObject(binding) ||
      String(binding.conversationId) !== conversationId ||
      binding.requestId !== ref.originalRequestId ||
      !isPlainObject(binding.authority) ||
      !isPlainObject(binding.authority.revisions)
    )
      return sessionRefusal('native-operation-binding-unsupported');
    const snapshot = parseNativeOperationSnapshot(binding.authority.revisions[OPERATION_REVISION]);
    if (snapshot.rootKind === 'research-card') {
      return sessionRefusal('native-enhanced-activity-retired');
    }
    if (snapshot.rootKind === 'manual-chapter') {
      const original = readNativeManualChapterOperationInTx(tx, ref, actor, !forCancellation);
      if (!forCancellation) {
        if (
          tx.getSync(
            "SELECT 1 FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')=? LIMIT 1",
            Number(conversationId),
            MANUAL_CHAPTER_RESULT_KIND,
          )
        )
          return sessionRefusal('native-manual-chapter-operation-completed');
      }
      return {
        special: {
          snapshot,
          block: original.block,
          rawBlock: original.rawBlock,
          conversationId,
          revisions: binding.authority.revisions as Record<string, string>,
          lineage,
        },
      };
    }
    if (snapshot.rootKind === 'source-update') {
      const original = readNativeSourceUpdateInTx(tx, { operation: ref, actor });
      if (
        !original.artifact.modelCapture ||
        budget.kind !== 'block' ||
        mappings[0].map_kind !== 'oneshot' ||
        nativeSourceHash(snapshot.roles) !==
          nativeSourceHash(original.artifact.modelCapture.roles) ||
        snapshot.projectPath !== projectPath ||
        snapshot.sessionId !== ref.sessionId ||
        snapshot.originalRequestId !== ref.originalRequestId ||
        budget.block.sourceRef !== original.artifact.modelCapture.planId ||
        budget.block.source !== 'ordinary-run-plan' ||
        budget.block.outputCapTokens !== undefined
      )
        return sessionRefusal('native-source-update-model-domain-mismatch');
      if (!forCancellation)
        assertNativeSourceUpdateCurrentInTx(tx, {
          operation: ref,
          actor,
          expectedPacketHash: original.packetHash,
        });
      return {
        special: {
          snapshot,
          block: budget.block,
          rawBlock: binding.runBudget as PiRunBudgetBindingBlock,
          conversationId,
          revisions: binding.authority.revisions as Record<string, string>,
          lineage,
        },
      };
    }
    if (
      snapshot.projectPath !== projectPath ||
      snapshot.sessionId !== ref.sessionId ||
      snapshot.originalRequestId !== ref.originalRequestId ||
      (snapshot.rootKind !== undefined
        ? mappings[0].map_kind !== snapshot.rootKind
        : snapshot.sessionId !== `oneshot:${snapshot.rootSource}:${snapshot.rootInvocationKey}` ||
          snapshot.originalRequestId !== `${snapshot.sessionId}#${snapshot.rootAttempt}`) ||
      budget.kind !== 'block' ||
      (budget.block.source !== 'ordinary-run-plan' &&
        !(
          snapshot.parentOperation !== undefined &&
          budget.block.source === 'research-maxTotalTokens'
        )) ||
      budget.block.sourceRef !== snapshot.planId ||
      budget.block.outputCapTokens !== undefined
    )
      return sessionRefusal('native-operation-domain-unsupported');
    return {
      special: undefined,
      snapshot,
      budget,
      binding,
      conversationId,
      lineage,
      frozenAuthority: binding.authority,
      frozenRevisions: binding.authority.revisions,
    };
  };
  const exactOperationBindingInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    ref: PiNativeOperationRef,
    forCancellation: boolean | 'history' = false,
    toolOccurrence?: PiNativeLiveToolOccurrence,
    visited = new Set<string>(),
  ): ReturnType<typeof exactOperationBindingCoreInTx> =>
    host.withChapterScope(ref, () =>
      exactOperationBindingCoreInTx(host, tx, ref, forCancellation, toolOccurrence, visited),
    );
  const exactOperationBindingCoreInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    ref: PiNativeOperationRef,
    forCancellation: boolean | 'history' = false,
    toolOccurrence?: PiNativeLiveToolOccurrence,
    visited = new Set<string>(),
  ): {
    snapshot: NativeOperationSnapshot;
    block: PiRunBudgetBindingBlock;
    rawBlock: PiRunBudgetBindingBlock;
    conversationId: string;
    revisions: Record<string, string>;
    lineage: readonly PiNativeOperationRef[];
  } => {
    const record = readOperationBindingRecordInTx(host, tx, ref, forCancellation, visited);
    if (record.special !== undefined) return record.special;
    const { snapshot, budget, binding, conversationId, frozenAuthority, frozenRevisions } = record;
    let lineage = record.lineage;
    if (forCancellation) {
      const current = tx.getSync<{
        actor: string;
        project_path: string;
        revisions_json: string;
        permissions_json: string;
      }>(
        "SELECT actor,project_path,revisions_json,permissions_json FROM closure_pi_authority WHERE scope = 'conversation' AND scope_id = ?",
        conversationId,
      );
      if (
        !current ||
        current.actor !== actor ||
        current.project_path !== projectPath ||
        frozenAuthority.actor !== actor ||
        frozenAuthority.projectPath !== projectPath
      )
        return sessionRefusal('native-operation-cancel-authority-unsupported');
      let revisions: unknown;
      try {
        revisions = JSON.parse(current.revisions_json);
      } catch {
        return sessionRefusal('native-operation-cancel-revisions-corrupt');
      }
      if (!isPlainObject(revisions))
        return sessionRefusal('native-operation-cancel-revisions-corrupt');
      if (forCancellation === 'history') {
        const permissions = JSON.parse(current.permissions_json) as unknown;
        if (
          !Array.isArray(permissions) ||
          !permissions.every((permission) => typeof permission === 'string') ||
          !permitsNativeMode(permissions, 'readonly')
        )
          return sessionRefusal('native-operation-history-read-denied');
        const originalInput = tx.getSync<{ record: string }>(
          'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
          Number(conversationId),
          ref.originalRequestId,
        );
        const inputRecord = JSON.parse(originalInput?.record ?? '') as unknown;
        if (
          !isPlainObject(inputRecord) ||
          inputRecord.type !== 'input' ||
          String(inputRecord.conversationId) !== conversationId ||
          inputRecord.requestId !== ref.originalRequestId
        )
          return sessionRefusal('native-operation-history-input-unavailable');
      } else
        for (const [key, revision] of Object.entries(frozenRevisions))
          if (revisions[key] !== revision) return sessionRefusal('native-operation-source-drift');
    } else {
      const controls = JSON.parse(
        String(frozenRevisions[TURN_CONTROLS_REVISION]),
      ) as NativeTurnControls;
      readOneShotOriginInTx(host, tx, {
        sessionId: ref.sessionId,
        originalRequestId: ref.originalRequestId,
        toolOccurrence,
        configuredRoleWitness: true,
        expectedConversationId: conversationId,
        modelRef: controls.modelRef,
        fallbacks: controls.fallbacks,
        thinkingLevel: originalThinkingControl(controls),
        generation: controls.generation ?? undefined,
        maxOutputTokens: controls.outputCapTokens,
      });
    }
    if (snapshot.parentOperation !== undefined) {
      const parent = snapshot.parentOperation;
      if (
        !isPlainObject(parent) ||
        !isPlainObject(parent.operation) ||
        typeof parent.role !== 'string'
      )
        return sessionRefusal('native-operation-parent-snapshot-corrupt');
      const parentMap = tx.allSync<{ conversation_id: string }>(
        "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot','card')",
        projectPath,
        parent.operation.sessionId,
      );
      if (parentMap.length !== 1) return sessionRefusal('native-operation-parent-map-unsupported');
      const parentSubmission = tx.getSync<{ status: string }>(
        'SELECT status FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(parentMap[0].conversation_id),
        parent.operation.originalRequestId,
      );
      const useParentOccurrence =
        parentSubmission?.status === 'placed' ||
        (parentSubmission?.status === 'unanswered' &&
          parent.toolOccurrence !== undefined &&
          ['write_chapter', 'setting_md_update', 'save_craft_doc'].includes(
            parent.toolOccurrence.toolName,
          ));
      const original = exactOperationBindingInTx(
        host,
        tx,
        parent.operation,
        forCancellation === true ? 'history' : forCancellation,
        useParentOccurrence ? parent.toolOccurrence : undefined,
        visited,
      );
      lineage = [...lineage, ...original.lineage];
      if (
        !sameRunBudgetBindingBlock(original.block, budget.block) ||
        !Object.hasOwn(original.snapshot.roles, parent.role)
      )
        return sessionRefusal('native-operation-parent-domain-mismatch');
    }
    if (frozenRevisions[WORKBENCH_CHILD_ROUND_BUDGET_REVISION] !== undefined) {
      const ref = JSON.parse(
        String(frozenRevisions[WORKBENCH_CHILD_ROUND_BUDGET_REVISION]),
      ) as PiNativeOperationRef;
      const prior = exactOperationBindingInTx(host, tx, ref, 'history', undefined, visited);
      if (!sameRunBudgetBindingBlock(prior.block, budget.block))
        return sessionRefusal('workbench-child-round-accounting-domain-mismatch');
      lineage = [...lineage, ...prior.lineage];
    }
    // The original assignment hash included the exact validated block serialization.
    // Readers may normalize object key order; replay must keep the committed operand.
    const rawBlock = binding.runBudget as PiRunBudgetBindingBlock;
    return {
      snapshot,
      block: budget.block,
      rawBlock,
      conversationId,
      revisions: frozenRevisions as Record<string, string>,
      lineage,
    };
  };
  /** Qualify the current operation and ancestors for a local read, without paid-cost proof. */
  const readReadContextOperationBindingInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    ref: PiNativeOperationRef,
    toolOccurrence?: PiNativeLiveToolOccurrence,
    visited = new Set<string>(),
  ): ExactOperationBinding & { liveProducer?: NativeLiveToolProducer } =>
    host.withChapterScope(ref, () => {
      const record = readOperationBindingRecordInTx(host, tx, ref, false, visited);
      if (record.special !== undefined) return record.special;
      const { snapshot, budget, binding, conversationId, frozenRevisions } = record;
      let lineage = record.lineage;
      const controls = JSON.parse(
        String(frozenRevisions[TURN_CONTROLS_REVISION]),
      ) as NativeTurnControls;
      const origin = readReadContextOriginInTx(host, tx, {
        sessionId: ref.sessionId,
        originalRequestId: ref.originalRequestId,
        toolOccurrence,
        configuredRoleWitness: true,
        expectedConversationId: conversationId,
        modelRef: controls.modelRef,
        fallbacks: controls.fallbacks,
        thinkingLevel: originalThinkingControl(controls),
        generation: controls.generation ?? undefined,
        maxOutputTokens: controls.outputCapTokens,
      });
      if (snapshot.parentOperation !== undefined) {
        const parent = snapshot.parentOperation;
        if (
          !isPlainObject(parent) ||
          !isPlainObject(parent.operation) ||
          typeof parent.role !== 'string'
        )
          return sessionRefusal('native-operation-parent-snapshot-corrupt');
        const parentMap = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot','card')",
          projectPath,
          parent.operation.sessionId,
        );
        if (parentMap.length !== 1)
          return sessionRefusal('native-operation-parent-map-unsupported');
        const parentSubmission = tx.getSync<{ status: string }>(
          'SELECT status FROM submissions WHERE conversation_id=? AND request_id=?',
          Number(parentMap[0].conversation_id),
          parent.operation.originalRequestId,
        );
        const useParentOccurrence =
          parentSubmission?.status === 'placed' ||
          (parentSubmission?.status === 'unanswered' &&
            parent.toolOccurrence !== undefined &&
            ['write_chapter', 'setting_md_update', 'save_craft_doc'].includes(
              parent.toolOccurrence.toolName,
            ));
        const original = readReadContextOperationBindingInTx(
          host,
          tx,
          parent.operation,
          useParentOccurrence ? parent.toolOccurrence : undefined,
          visited,
        );
        lineage = [...lineage, ...original.lineage];
        if (
          !sameRunBudgetBindingBlock(original.block, budget.block) ||
          !Object.hasOwn(original.snapshot.roles, parent.role)
        )
          return sessionRefusal('native-operation-parent-domain-mismatch');
      }
      if (frozenRevisions[WORKBENCH_CHILD_ROUND_BUDGET_REVISION] !== undefined) {
        // Retain the existing historical accounting link; current operation and live ancestors above are independently qualified.
        const priorRef = JSON.parse(
          String(frozenRevisions[WORKBENCH_CHILD_ROUND_BUDGET_REVISION]),
        ) as PiNativeOperationRef;
        const prior = exactOperationBindingInTx(host, tx, priorRef, 'history', undefined, visited);
        if (!sameRunBudgetBindingBlock(prior.block, budget.block))
          return sessionRefusal('workbench-child-round-accounting-domain-mismatch');
        lineage = [...lineage, ...prior.lineage];
      }
      return {
        snapshot,
        block: budget.block,
        rawBlock: binding.runBudget as PiRunBudgetBindingBlock,
        conversationId,
        revisions: frozenRevisions as Record<string, string>,
        lineage,
        ...(origin.liveProducer ? { liveProducer: origin.liveProducer } : {}),
      };
    });
  const projectOperationUsageInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    operations: readonly PiNativeOperationRef[],
    familyPrefix?: string,
  ) => {
    const roots = operations.map((operation) => ({
      operation,
      ...exactOperationBindingInTx(host, tx, operation, 'history'),
    }));
    const domains = new Map(roots.map((root) => [root.block.budgetRef, root.block]));
    const inputBinding = (conversationId: string, requestId: string) => {
      const row = tx.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        conversationId,
        requestId,
      );
      const binding =
        typeof row?.binding_json === 'string'
          ? readCachedBindingJson(row.binding_json).parsed
          : JSON.parse('');
      const budget =
        typeof row?.binding_json === 'string'
          ? cachedBindingRunBudget(row.binding_json)
          : readRunBudgetFromBindingJson(row?.binding_json);
      if (
        !isPlainObject(binding) ||
        String(binding.conversationId) !== conversationId ||
        binding.requestId !== requestId ||
        !isPlainObject(binding.authority) ||
        binding.authority.actor !== actor ||
        binding.authority.projectPath !== projectPath ||
        !isPlainObject(binding.authority.revisions) ||
        budget.kind !== 'block'
      )
        return sessionRefusal('native-operation-usage-original-binding-unavailable');
      const current = tx.getSync<{ actor: string; project_path: string; permissions_json: string }>(
        "SELECT actor,project_path,permissions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
        conversationId,
      );
      if (current?.actor !== actor || current.project_path !== projectPath)
        return sessionRefusal('native-operation-usage-read-authority-unavailable');
      const permissions = JSON.parse(current.permissions_json) as unknown;
      if (
        !Array.isArray(permissions) ||
        !permissions.every((permission) => typeof permission === 'string') ||
        !permitsNativeMode(permissions, 'readonly')
      )
        return sessionRefusal('native-operation-usage-read-denied');
      return {
        binding,
        authority: binding.authority,
        revisions: binding.authority.revisions as Record<string, string>,
        block: budget.block,
      };
    };
    const taskOrigin = (conversationId: string, taskId: string) => {
      let currentTaskId = taskId;
      const visited = new Set<string>();
      for (let depth = 0; depth < 128; depth++) {
        if (!/^[1-9][0-9]*$/.test(currentTaskId) || visited.has(currentTaskId))
          return sessionRefusal('native-operation-usage-task-origin-unsupported');
        visited.add(currentTaskId);
        const task = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM tasks WHERE id=?',
            Number(currentTaskId),
          )?.record ?? '',
        ) as unknown;
        if (
          !isPlainObject(task) ||
          String(task.id) !== currentTaskId ||
          String(task.conversationId) !== conversationId
        )
          return sessionRefusal('native-operation-usage-task-unavailable');
        const memo = isPlainObject(task.memos) ? task.memos[PREPARATION_ORIGIN_MEMO] : undefined;
        if (memo !== undefined) {
          if (
            !isPlainObject(memo) ||
            memo.version !== 1 ||
            String(memo.conversationId) !== conversationId ||
            String(memo.taskId) !== currentTaskId ||
            typeof memo.requestId !== 'string' ||
            typeof memo.submissionId !== 'number' ||
            typeof memo.inputEntryId !== 'number'
          )
            return sessionRefusal('native-operation-usage-memo-corrupt');
          const submission = JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM submissions WHERE id=?',
              memo.submissionId,
            )?.record ?? '',
          ) as unknown;
          const entry = JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM entries WHERE id=?',
              memo.inputEntryId,
            )?.record ?? '',
          ) as unknown;
          if (
            !isPlainObject(submission) ||
            submission.type !== 'input' ||
            String(submission.conversationId) !== conversationId ||
            submission.requestId !== memo.requestId ||
            submission.entry !== memo.inputEntryId ||
            !isPlainObject(entry) ||
            entry.kind !== 'pi.user' ||
            String(entry.conversationId) !== conversationId
          )
            return sessionRefusal('native-operation-usage-input-unavailable');
          return { requestId: memo.requestId, ...inputBinding(conversationId, memo.requestId) };
        }
        // Native terminal receipts do not retain invocation memos. Follow the exact
        // result entry to its unique answered submission, the existing J4 witness.
        if (
          isPlainObject(task.state) &&
          task.state.status === 'terminal' &&
          isPlainObject(task.state.outcome) &&
          task.state.outcome.status === 'completed' &&
          isPlainObject(task.state.outcome.result) &&
          typeof task.state.outcome.result.entryId === 'number' &&
          Number.isSafeInteger(task.state.outcome.result.entryId)
        ) {
          const resultEntry = task.state.outcome.result.entryId;
          const matches: Record<string, unknown>[] = [];
          let cursor = Number.MAX_SAFE_INTEGER,
            complete = false;
          for (let page = 0; page < 64; page++) {
            const rows = tx.allSync<{ id: number; record: string }>(
              "SELECT id,record FROM submissions WHERE conversation_id=? AND status='done' AND id<? ORDER BY id DESC LIMIT 512",
              Number(conversationId),
              cursor,
            );
            for (const row of rows) {
              const submission = JSON.parse(row.record) as unknown;
              if (
                !isPlainObject(submission) ||
                String(submission.conversationId) !== conversationId
              )
                return sessionRefusal('native-operation-usage-terminal-submission-corrupt');
              if (submission.type === 'input' && submission.answer === resultEntry)
                matches.push(submission);
            }
            if (rows.length < 512) {
              complete = true;
              break;
            }
            cursor = rows[rows.length - 1].id;
          }
          if (!complete) return sessionRefusal('native-operation-usage-terminal-origin-exhausted');
          if (
            matches.length === 1 &&
            typeof matches[0].requestId === 'string' &&
            typeof matches[0].entry === 'number'
          ) {
            const entry = JSON.parse(
              tx.getSync<{ record: string }>(
                'SELECT record FROM entries WHERE id=?',
                matches[0].entry,
              )?.record ?? '',
            ) as unknown;
            if (
              !isPlainObject(entry) ||
              entry.kind !== 'pi.user' ||
              String(entry.conversationId) !== conversationId
            )
              return sessionRefusal('native-operation-usage-terminal-input-unavailable');
            return {
              requestId: matches[0].requestId,
              ...inputBinding(conversationId, matches[0].requestId),
            };
          }
        }
        if (typeof task.owner !== 'number' || !Number.isSafeInteger(task.owner) || task.owner < 1)
          return sessionRefusal('native-operation-usage-original-task-unmappable');
        currentTaskId = String(task.owner);
      }
      return sessionRefusal('native-operation-usage-owner-scan-exhausted');
    };
    const attemptOrigin = (row: NativeOperationAttemptRow) => {
      const outcome: unknown = JSON.parse(row.outcome_json ?? 'null');
      // Accounting only: physical admission persisted this exact input before I/O.
      // Failed/aborted native tasks retire their live memo without a final answer.
      // This must never become a producer/grant qualification path.
      if (isPlainObject(outcome) && outcome.workbenchInputOrigin !== undefined) {
        const invocation = outcome.cliInvocation;
        const requestId = isPlainObject(invocation)
          ? invocation.originalRequestId
          : isPlainObject(outcome.workbenchInputOrigin)
            ? outcome.workbenchInputOrigin.originalRequestId
            : undefined;
        const origin =
          typeof requestId === 'string'
            ? readWorkbenchInputOrigin(tx, {
                conversationId: row.conversation_id,
                taskId: row.task_id!,
                originalRequestId: requestId,
                candidate: outcome.workbenchInputOrigin,
                projectPath,
              })
            : undefined;
        if (!origin || row.phase !== 'generation' || row.actor !== actor)
          return sessionRefusal('native-operation-usage-workbench-origin-mismatch');
        const own = inputBinding(row.conversation_id, origin.originalRequestId);
        if (
          !isPlainObject(own.authority.model) ||
          own.authority.model.provider !== row.model_provider ||
          own.authority.model.modelId !== row.model_id
        )
          return sessionRefusal('native-operation-usage-workbench-model-mismatch');
        return { requestId: origin.originalRequestId, ...own };
      }
      if (isPlainObject(outcome) && outcome.nativeInputOrigin !== undefined) {
        const origin = outcome.nativeInputOrigin;
        const positive = (value: unknown): value is number =>
          typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
        if (
          !isPlainObject(origin) ||
          origin.version !== 1 ||
          origin.conversationId !== row.conversation_id ||
          origin.taskId !== row.task_id ||
          row.phase !== 'generation' ||
          !positive(row.carrier_attempt) ||
          row.actor !== actor ||
          typeof origin.requestId !== 'string' ||
          !origin.requestId ||
          !positive(origin.submissionId) ||
          !positive(origin.inputEntryId) ||
          typeof origin.bindingHash !== 'string' ||
          !/^[0-9a-f]{64}$/.test(origin.bindingHash) ||
          typeof origin.inputEntryHash !== 'string' ||
          !/^[0-9a-f]{64}$/.test(origin.inputEntryHash)
        )
          return sessionRefusal('native-operation-usage-physical-origin-corrupt');
        const task = JSON.parse(
          tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(row.task_id))
            ?.record ?? 'null',
        );
        const submission = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM submissions WHERE id=?',
            origin.submissionId,
          )?.record ?? 'null',
        );
        const entry = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            origin.inputEntryId,
          )?.record ?? 'null',
        );
        const own = inputBinding(row.conversation_id, origin.requestId);
        if (
          !isPlainObject(task) ||
          task.id !== Number(row.task_id) ||
          String(task.conversationId) !== row.conversation_id ||
          task.kind !== 'pi.generation' ||
          !isPlainObject(submission) ||
          submission.id !== origin.submissionId ||
          submission.type !== 'input' ||
          String(submission.conversationId) !== row.conversation_id ||
          submission.requestId !== origin.requestId ||
          submission.entry !== origin.inputEntryId ||
          !isPlainObject(entry) ||
          entry.id !== origin.inputEntryId ||
          entry.kind !== 'pi.user' ||
          String(entry.conversationId) !== row.conversation_id ||
          nativeSourceHash(entry) !== origin.inputEntryHash ||
          nativeSourceHash(own.binding) !== origin.bindingHash ||
          !isPlainObject(own.authority.model) ||
          own.authority.model.provider !== row.model_provider ||
          own.authority.model.modelId !== row.model_id
        )
          return sessionRefusal('native-operation-usage-physical-origin-mismatch');
        return { requestId: origin.requestId, ...own };
      }
      if (isPlainObject(outcome) && outcome.cliInvocation !== undefined) {
        const invocation = outcome.cliInvocation;
        if (
          !isPlainObject(invocation) ||
          invocation.version !== 1 ||
          invocation.taskId !== row.task_id ||
          typeof invocation.originalRequestId !== 'string'
        )
          return sessionRefusal('native-operation-usage-invocation-corrupt');
        const task: unknown = JSON.parse(
          tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(row.task_id))
            ?.record ?? 'null',
        );
        const submission: unknown = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
            Number(row.conversation_id),
            invocation.originalRequestId,
          )?.record ?? 'null',
        );
        if (
          !isPlainObject(task) ||
          String(task.id) !== row.task_id ||
          String(task.conversationId) !== row.conversation_id ||
          !['pi.generation', 'pi.compaction'].includes(String(task.kind)) ||
          !isPlainObject(submission) ||
          submission.type !== 'input' ||
          String(submission.conversationId) !== row.conversation_id ||
          submission.requestId !== invocation.originalRequestId ||
          typeof submission.entry !== 'number' ||
          !Number.isSafeInteger(submission.entry)
        )
          return sessionRefusal('native-operation-usage-invocation-input-unavailable');
        const entry: unknown = JSON.parse(
          tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', submission.entry)
            ?.record ?? 'null',
        );
        if (
          !isPlainObject(entry) ||
          entry.id !== submission.entry ||
          entry.kind !== 'pi.user' ||
          String(entry.conversationId) !== row.conversation_id
        )
          return sessionRefusal('native-operation-usage-invocation-input-unavailable');
        return {
          requestId: invocation.originalRequestId,
          ...inputBinding(row.conversation_id, invocation.originalRequestId),
        };
      }
      return taskOrigin(row.conversation_id, row.task_id!);
    };
    const belongs = (
      own: ReturnType<typeof inputBinding>,
      block: PiRunBudgetBindingBlock,
      visited = new Set<string>(),
    ): boolean => {
      if (!sameRunBudgetBindingBlock(own.block, block)) return false;
      const key = String(own.binding.conversationId) + '\0' + String(own.binding.requestId);
      if (visited.has(key) || visited.size >= 128)
        return sessionRefusal('native-operation-usage-origin-scan-unsupported');
      visited.add(key);
      const same = (ref: PiNativeOperationRef) =>
        roots.some(
          (root) =>
            root.block.budgetRef === block.budgetRef &&
            ref.projectPath === root.operation.projectPath &&
            ref.sessionId === root.operation.sessionId &&
            ref.originalRequestId === root.operation.originalRequestId,
        );
      if (own.revisions[WORKBENCH_CHILD_ROUND_BUDGET_REVISION] !== undefined) {
        const ref = JSON.parse(
          own.revisions[WORKBENCH_CHILD_ROUND_BUDGET_REVISION],
        ) as PiNativeOperationRef;
        const prior = exactOperationBindingInTx(host, tx, ref, 'history');
        if (!sameRunBudgetBindingBlock(prior.block, own.block))
          return sessionRefusal('workbench-child-round-accounting-domain-mismatch');
        if (same(ref)) return true;
        const maps = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
          projectPath,
          ref.sessionId,
        );
        if (maps.length !== 1)
          return sessionRefusal('workbench-child-round-accounting-root-unavailable');
        return belongs(
          inputBinding(maps[0].conversation_id, ref.originalRequestId),
          block,
          visited,
        );
      }
      if (own.revisions[OPERATION_REVISION] !== undefined) {
        const snapshot = parseNativeOperationSnapshot(own.revisions[OPERATION_REVISION]);
        if (snapshot.parentOperation === undefined)
          return same({
            projectPath: snapshot.projectPath,
            sessionId: snapshot.sessionId,
            originalRequestId: snapshot.originalRequestId,
          });
        const ref = snapshot.parentOperation.operation;
        const maps = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
          projectPath,
          ref.sessionId,
        );
        if (maps.length !== 1)
          return sessionRefusal('native-operation-usage-member-parent-unavailable');
        return belongs(
          inputBinding(maps[0].conversation_id, ref.originalRequestId),
          block,
          visited,
        );
      }
      const origin = JSON.parse(
        own.revisions[OPERATION_ORIGIN_REVISION] ?? 'null',
      ) as ConfiguredOrigin | null;
      if (origin?.kind === 'operation' || origin?.kind === 'discussion') {
        let accounting = origin.operation;
        if (origin.kind === 'discussion') {
          const history = host.discussionHistory(tx, origin);
          if (origin.childRequestId !== own.binding.requestId)
            return sessionRefusal('workbench-discussion-usage-claim-mismatch');
          if (history.executionBudget) {
            if (!sameRunBudgetBindingBlock(history.executionBudget.block, own.block))
              return sessionRefusal('workbench-discussion-accounting-domain-mismatch');
            accounting = history.executionBudget.operation;
          }
        }
        if (same(accounting)) return true;
        const maps = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
          projectPath,
          accounting.sessionId,
        );
        if (maps.length !== 1)
          return sessionRefusal('native-operation-usage-role-parent-unavailable');
        return belongs(
          inputBinding(maps[0].conversation_id, accounting.originalRequestId),
          block,
          visited,
        );
      }
      if (origin?.kind === 'preparation') {
        const witness = origin.witness;
        const original = tx.getSync<{
          conversation_id: string;
          task_id: string;
          phase: string;
          carrier_attempt: number;
        }>(
          'SELECT conversation_id,task_id,phase,carrier_attempt FROM closure_pi_attempts WHERE attempt_id=?',
          witness.attemptId,
        );
        if (
          original?.conversation_id !== witness.conversationId ||
          original.task_id !== witness.taskId ||
          original.phase !== witness.phase ||
          original.carrier_attempt !== witness.ordinal
        )
          return sessionRefusal('native-operation-usage-preparation-original-unavailable');
        return belongs(taskOrigin(witness.conversationId, witness.taskId), block, visited);
      }
      if (origin?.kind === 'vision') {
        const mappings = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
          projectPath,
          origin.sessionId,
        );
        if (mappings.length !== 1)
          return sessionRefusal('native-operation-usage-vision-original-unavailable');
        return belongs(
          inputBinding(mappings[0].conversation_id, origin.originalRequestId),
          block,
          visited,
        );
      }
      return sessionRefusal('native-operation-usage-original-unmappable');
    };
    return readNativeOperationUsageInTx(tx, {
      operations: roots.map((root) => root.operation),
      domains,
      ...(familyPrefix === undefined
        ? {}
        : {
            isFamilyBudgetRef: (ref: string) => ref.includes(`oneshot:decon:${familyPrefix}`),
            isFamilyAttempt: (row: NativeOperationAttemptRow) => {
              if (row.task_id === null)
                return sessionRefusal('native-operation-family-attempt-identity-unprovable');
              const task = JSON.parse(
                tx.getSync<{ record: string }>(
                  'SELECT record FROM tasks WHERE id=?',
                  Number(row.task_id),
                )?.record ?? '',
              ) as unknown;
              if (
                !isPlainObject(task) ||
                String(task.id) !== row.task_id ||
                String(task.conversationId) !== row.conversation_id
              )
                return sessionRefusal('native-operation-family-attempt-identity-unprovable');
              const memo = isPlainObject(task.memos)
                ? (task.memos[PREPARATION_ORIGIN_MEMO] ?? task.memos['closure.tool-error-origin'])
                : undefined;
              let requestId: string;
              if (
                isPlainObject(memo) &&
                typeof memo.requestId === 'string' &&
                String(memo.conversationId) === row.conversation_id &&
                String(memo.taskId) === row.task_id
              )
                requestId = memo.requestId;
              else {
                if (
                  !isPlainObject(task.state) ||
                  task.state.status !== 'terminal' ||
                  !isPlainObject(task.state.outcome)
                )
                  return sessionRefusal('native-operation-family-attempt-identity-unprovable');
                if (task.state.outcome.status !== 'completed') {
                  // Failed terminal tasks discard their invocation memo. They cannot prove
                  // a completed answer, but a complete set of committed inputs and immutable
                  // bindings can positively exclude this conversation from this job family.
                  const inputs = tx.allSync<{ id: number; record: string }>(
                    "SELECT id,record FROM submissions WHERE conversation_id=? AND json_extract(record,'$.type')='input' LIMIT 129",
                    Number(row.conversation_id),
                  );
                  const originals = tx.allSync<{ request_id: string; binding_json: string }>(
                    'SELECT request_id,binding_json FROM closure_pi_bindings WHERE conversation_id=? LIMIT 129',
                    row.conversation_id,
                  );
                  if (inputs.length === 0 || inputs.length > 128 || originals.length > 128)
                    return sessionRefusal('native-operation-family-attempt-origin-exhausted');
                  const requests = new Set<string>();
                  for (const input of inputs) {
                    const submission = JSON.parse(input.record) as unknown;
                    if (
                      !isPlainObject(submission) ||
                      submission.id !== input.id ||
                      submission.type !== 'input' ||
                      String(submission.conversationId) !== row.conversation_id ||
                      typeof submission.requestId !== 'string' ||
                      typeof submission.entry !== 'number' ||
                      !Number.isSafeInteger(submission.entry)
                    )
                      return sessionRefusal('native-operation-family-attempt-input-unavailable');
                    const entry = JSON.parse(
                      tx.getSync<{ record: string }>(
                        'SELECT record FROM entries WHERE id=?',
                        submission.entry,
                      )?.record ?? 'null',
                    ) as unknown;
                    if (
                      !isPlainObject(entry) ||
                      entry.id !== submission.entry ||
                      entry.kind !== 'pi.user' ||
                      String(entry.conversationId) !== row.conversation_id
                    )
                      return sessionRefusal('native-operation-family-attempt-input-unavailable');
                    if (submission.requestId.startsWith(`oneshot:decon:${familyPrefix}`))
                      return true;
                    requests.add(submission.requestId);
                  }
                  if (originals.length !== requests.size)
                    return sessionRefusal('native-operation-family-attempt-original-unavailable');
                  for (const original of originals) {
                    const binding = JSON.parse(original.binding_json) as unknown;
                    const budget = readRunBudgetFromBindingJson(original.binding_json);
                    if (
                      !requests.has(original.request_id) ||
                      !isPlainObject(binding) ||
                      binding.requestId !== original.request_id ||
                      String(binding.conversationId) !== row.conversation_id ||
                      !isPlainObject(binding.authority) ||
                      binding.authority.actor !== actor ||
                      binding.authority.projectPath !== projectPath ||
                      budget.kind === 'corrupt'
                    )
                      return sessionRefusal('native-operation-family-attempt-original-unavailable');
                    if (
                      budget.kind === 'block' &&
                      budget.block.budgetRef.includes(`oneshot:decon:${familyPrefix}`)
                    )
                      return true;
                  }
                  return false;
                }
                if (
                  !isPlainObject(task.state.outcome.result) ||
                  typeof task.state.outcome.result.entryId !== 'number'
                )
                  return sessionRefusal('native-operation-family-attempt-identity-unprovable');
                const submissions = tx.allSync<{ record: string }>(
                  "SELECT record FROM submissions WHERE conversation_id=? AND status='done' LIMIT 129",
                  Number(row.conversation_id),
                );
                if (submissions.length > 128)
                  return sessionRefusal('native-operation-family-attempt-origin-exhausted');
                const matches = submissions
                  .map((submission) => JSON.parse(submission.record) as Record<string, unknown>)
                  .filter(
                    (submission) =>
                      submission.answer ===
                      (task.state as { outcome: { result: { entryId: number } } }).outcome.result
                        .entryId,
                  );
                if (matches.length !== 1 || typeof matches[0].requestId !== 'string')
                  return sessionRefusal('native-operation-family-attempt-identity-unprovable');
                requestId = matches[0].requestId;
              }
              if (requestId.startsWith(`oneshot:decon:${familyPrefix}`)) return true;
              const original = tx.getSync<{ binding_json: string }>(
                'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                row.conversation_id,
                requestId,
              );
              const budget = readRunBudgetFromBindingJson(original?.binding_json);
              if (original === undefined || budget.kind === 'corrupt')
                return sessionRefusal('native-operation-family-attempt-original-unavailable');
              return (
                budget.kind === 'block' &&
                budget.block.budgetRef.includes(`oneshot:decon:${familyPrefix}`)
              );
            },
          }),
      classifyAmbiguous: (row, block) => host.classifyAmbiguous(tx, row, block),
      qualify: (row: NativeOperationAttemptRow, block) => {
        if (
          row.actor !== actor ||
          (row.task_id === null && !row.phase.startsWith('enhanced-decision:'))
        )
          return sessionRefusal('native-operation-usage-attempt-actor-or-task-unsupported');
        if (row.phase.startsWith('enhanced-decision:')) {
          const outcome: unknown = JSON.parse(row.outcome_json ?? 'null');
          const proof = isPlainObject(outcome) ? outcome.nativeDecision : undefined;
          if (
            !isPlainObject(proof) ||
            proof.version !== 1 ||
            typeof proof.originalRequestId !== 'string' ||
            !isPlainObject(proof.operation) ||
            typeof proof.requestId !== 'string' ||
            row.phase !== `enhanced-decision:${proof.purpose}`
          )
            return sessionRefusal('native-operation-usage-decision-origin-corrupt');
          const operation = proof.operation as unknown as PiNativeOperationRef;
          const root = exactOperationBindingInTx(host, tx, operation, 'history');
          const own = inputBinding(row.conversation_id, proof.originalRequestId);
          const enhanced = root.snapshot.enhancedGeneration;
          const selection =
            proof.purpose === 'content-rating' ? enhanced?.classifier : enhanced?.evaluator;
          const taskValid =
            row.task_id === null
              ? isPlainObject(proof.producer) &&
                typeof proof.producer.inputEntryId === 'number' &&
                (() => {
                  const submission = JSON.parse(
                    tx.getSync<{ record: string }>(
                      'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
                      Number(row.conversation_id),
                      proof.originalRequestId,
                    )?.record ?? 'null',
                  );
                  return (
                    isPlainObject(submission) &&
                    submission.type === 'input' &&
                    submission.entry === proof.producer.inputEntryId
                  );
                })()
              : (() => {
                  const task = JSON.parse(
                    tx.getSync<{ record: string }>(
                      'SELECT record FROM tasks WHERE id=?',
                      Number(row.task_id),
                    )?.record ?? 'null',
                  );
                  return (
                    isPlainObject(task) &&
                    task.kind === 'pi.generation' &&
                    String(task.conversationId) === row.conversation_id
                  );
                })();
          if (
            !selection ||
            nativeDecisionIdentity(selection) !== proof.selectionIdentity ||
            selection.modelRef.keyId !== row.model_provider ||
            selection.modelRef.modelId !== row.model_id ||
            !belongs(own, block) ||
            root.conversationId !== row.conversation_id ||
            nativeDecisionIdentity(own.authority) !== proof.originalAuthoritySha256 ||
            proof.budgetRef !== block.budgetRef ||
            !taskValid
          )
            return sessionRefusal('native-operation-usage-decision-origin-mismatch');
          return { callKey: `enhanced-decision:${proof.requestId}`, modelRef: selection.modelRef };
        }
        if (row.phase === 'sdk-nwm-embedding') {
          const outcome: unknown = JSON.parse(row.outcome_json ?? 'null');
          const proof = isPlainObject(outcome) ? outcome.sdkNwmEmbedding : undefined;
          if (
            !isPlainObject(proof) ||
            proof.version !== 1 ||
            proof.kind !== 'query' ||
            typeof proof.originalRequestId !== 'string' ||
            !isPlainObject(proof.operation) ||
            typeof proof.role !== 'string' ||
            typeof proof.requestId !== 'string' ||
            !isPlainObject(proof.modelRef) ||
            proof.modelRef.keyId !== row.model_provider ||
            proof.modelRef.modelId !== row.model_id
          ) {
            return sessionRefusal('native-operation-usage-embedding-origin-corrupt');
          }
          const own = inputBinding(row.conversation_id, proof.originalRequestId);
          const root = exactOperationBindingInTx(
            host,
            tx,
            proof.operation as unknown as PiNativeOperationRef,
            'history',
          );
          const task = JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM tasks WHERE id=?',
              Number(row.task_id),
            )?.record ?? 'null',
          );
          const submission = JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
              Number(row.conversation_id),
              proof.originalRequestId,
            )?.record ?? 'null',
          );
          if (
            nativeSourceHash(own.binding) !== proof.originalBindingSha256 ||
            !belongs(own, block) ||
            !sameRunBudgetBindingBlock(root.block, block) ||
            !Object.hasOwn(root.snapshot.roles, proof.role) ||
            !isPlainObject(task) ||
            String(task.id) !== row.task_id ||
            String(task.conversationId) !== row.conversation_id ||
            !isPlainObject(submission) ||
            String(submission.entry) !== proof.inputEntryId
          ) {
            return sessionRefusal('native-operation-usage-embedding-origin-mismatch');
          }
          return {
            callKey: `sdk-embedding:${proof.requestId}`,
            modelRef: { keyId: row.model_provider, modelId: row.model_id },
          };
        }
        const own = attemptOrigin(row);
        if (!belongs(own, block))
          return sessionRefusal('native-operation-usage-domain-original-mismatch');
        const controls = JSON.parse(own.revisions[TURN_CONTROLS_REVISION]) as NativeTurnControls;
        const model = own.authority.model;
        if (
          !isPlainObject(model) ||
          model.provider !== row.model_provider ||
          model.modelId !== row.model_id ||
          controls.version !== 1 ||
          controls.budgetRef !== block.budgetRef ||
          !controls.modelRef ||
          typeof controls.modelRef.keyId !== 'string' ||
          typeof controls.modelRef.modelId !== 'string' ||
          realKeyIdOf(row.model_provider) !== controls.modelRef.keyId ||
          row.model_id !== controls.modelRef.modelId ||
          typeof own.revisions[OPERATION_CALL_KEY_REVISION] !== 'string' ||
          !own.revisions[OPERATION_CALL_KEY_REVISION]
        )
          return sessionRefusal('native-operation-usage-assignment-or-call-key-unsupported');
        const outcome: unknown = JSON.parse(row.outcome_json ?? 'null');
        let physicalTarget: import('@closure/shared-contracts').PiNativeOperationUsageAttempt['physicalTarget'];
        if (isPlainObject(outcome) && outcome.cliInvocation !== undefined) {
          const invocation = outcome.cliInvocation;
          if (
            !isPlainObject(invocation) ||
            !externalTargetMatchesSelection(invocation.target, controls)
          )
            return sessionRefusal('native-operation-usage-target-unqualified');
          const target = invocation.target;
          physicalTarget = {
            protocol: target.protocol,
            modelRef: { ...target.modelRef },
            fallbackIndex: target.fallbackIndex,
          };
        }
        return {
          callKey: own.revisions[OPERATION_CALL_KEY_REVISION],
          modelRef: controls.modelRef,
          ...(physicalTarget === undefined ? {} : { physicalTarget }),
        };
      },
    });
  };
  const readOperationSourceReceiptsInTx = (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    expectedSourceRevisions?: Readonly<Record<string, string>>,
    confirmedAccept?: { paramsHash: string },
  ) => {
    const root = exactOperationBindingInTx(host, tx, operation, 'history');
    const receiptScope = host.receiptScope(operation);
    for (const [key, value] of Object.entries(expectedSourceRevisions ?? {}))
      if (typeof value !== 'string' || root.revisions[key] !== value)
        return sessionRefusal('native-operation-source-basis-mismatch');
    const rows = tx.allSync<NativeChapterSourceOccurrenceRow>(
      'SELECT occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,authority_json,evidence_json,result_json FROM closure_pi_occurrences WHERE origin IN (?,?) ORDER BY rowid LIMIT 32769',
      'native-operation-tool',
      'native-author-profile-auto',
    );
    if (rows.length > 32768)
      return sessionRefusal('native-operation-source-occurrence-window-exhausted');
    const groups = new Map<
      string,
      { ref: PiNativeOperationRef; sessionIds: Set<string>; rows: Set<string> }
    >();
    const liveProgress: import('@closure/shared-contracts').PiNativeChapterSourceReceipt[] = [];
    const profileReceipts: import('@closure/shared-contracts').PiNativeChapterSourceReceipt[] = [];
    const self = currentNativeToolSourceGuard();
    for (const row of rows) {
      // Readonly body evidence must remain visible if a later, different leaf is unknown.
      // The source validator never supplies this exact-accept selector.
      if (
        confirmedAccept &&
        (row.origin !== 'native-operation-tool' ||
          row.tool_id !== 'accept_chapter_candidate' ||
          row.params_hash !== confirmedAccept.paramsHash)
      )
        continue;
      const authority = JSON.parse(row.authority_json ?? '') as {
        actor?: string;
        projectPath?: string;
        revisions?: Record<string, string>;
      };
      const producer = parseNativeToolProducer(
        authority.revisions?.[NATIVE_TOOL_PRODUCER_REVISION],
      );
      // Cross-project isolation: pi-durable.sqlite is profile-wide; occurrences belonging strictly
      // to another projectPath must not trigger exactOperationBindingInTx projectPath refusals.
      if (
        authority.projectPath !== projectPath &&
        producer.operation.projectPath !== projectPath &&
        !producer.lineage.some((ref) => ref.projectPath === projectPath)
      )
        continue;
      // Fixed author actions from CharacterGraph (`characterGraph/nativeOwner.ts`) record
      // `origin='native-operation-tool'` for their own reconciliation (`characterGraph/commands.ts`),
      // using an ownerless conversation (`authority.role='character-graph'`, no `runBudget`, no
      // `closure_pi_session_map` row). Skip genuine CharacterGraph author-action rows that do not
      // reference `receiptScope`, while preserving tamper detection for any AI operation rows.
      if (
        row.origin === 'native-operation-tool' &&
        producer.role === 'character-graph' &&
        producer.invocationKey === 'fixed-author-action' &&
        producer.operation.sessionId === `character-graph:${producer.conversationId}` &&
        nativeSourceHash(producer.operation) !== nativeSourceHash(receiptScope) &&
        !producer.lineage.some((ref) => nativeSourceHash(ref) === nativeSourceHash(receiptScope))
      ) {
        const graphRow = tx.getSync<{ binding_json: string }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          producer.conversationId,
          producer.requestId,
        );
        const graphBinding: unknown = graphRow ? JSON.parse(graphRow.binding_json) : undefined;
        if (
          isPlainObject(graphBinding) &&
          !('runBudget' in graphBinding) &&
          isPlainObject(graphBinding.authority) &&
          graphBinding.authority.role === 'character-graph'
        )
          continue;
      }
      // Historical profile appends may predate operation snapshots. They do not
      // become transitions of an unrelated new original merely by sharing HOME.
      if (
        row.origin === 'native-author-profile-auto' &&
        nativeSourceHash(producer.operation) !== nativeSourceHash(receiptScope) &&
        !producer.lineage.some((ref) => nativeSourceHash(ref) === nativeSourceHash(receiptScope))
      )
        continue;
      const original = exactOperationBindingInTx(host, tx, producer.operation, 'history');
      if (nativeSourceHash(original.lineage) !== nativeSourceHash(producer.lineage))
        return sessionRefusal('native-operation-source-lineage-mismatch');
      if (!original.lineage.some((ref) => nativeSourceHash(ref) === nativeSourceHash(receiptScope)))
        continue;
      if (
        authority.actor !== actor ||
        authority.projectPath !== projectPath ||
        nativeToolSessionId(producer) !== row.session_id ||
        row.occurrence_key !== `${row.session_id}:leaf` ||
        row.tool_id !== producer.toolId ||
        row.params_hash !== producer.paramsHash ||
        row.manifest_revision !== producer.manifestRevision
      )
        return sessionRefusal('native-operation-source-occurrence-identity-mismatch');
      const current = tx.getSync<{ actor: string; project_path: string; revisions_json: string }>(
        "SELECT actor,project_path,revisions_json FROM closure_pi_authority WHERE scope='session' AND scope_id=?",
        row.session_id,
      );
      if (
        current?.actor !== actor ||
        current.project_path !== projectPath ||
        (JSON.parse(current.revisions_json) as Record<string, string>)[
          NATIVE_TOOL_PRODUCER_REVISION
        ] !== authority.revisions?.[NATIVE_TOOL_PRODUCER_REVISION]
      )
        return sessionRefusal('native-operation-source-occurrence-authority-unavailable');
      if (row.origin === 'native-author-profile-auto') {
        const operand = nativeProfileAutoOperand(producer);
        if (
          producer.conversationId !== original.conversationId ||
          producer.requestId !== producer.operation.originalRequestId
        )
          return sessionRefusal('native-profile-source-original-mismatch');
        const binding = JSON.parse(
          tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            producer.conversationId,
            producer.requestId,
          )?.binding_json ?? 'null',
        );
        const controls = readTurnControls<NativeTurnControls>(
          original.revisions[TURN_CONTROLS_REVISION],
          { projectPath },
        )!;
        const spec = captureToolManifest(controls.toolManifest ?? []).find(
          (candidate) => candidate.id === 'author_profile_update',
        );
        if (
          !spec ||
          (spec.manifestRevision ?? nativeSourceHash(spec)) !== producer.manifestRevision
        )
          return sessionRefusal('native-profile-source-manifest-mismatch');
        if (
          self?.occurrenceKey === row.occurrence_key &&
          nativeSourceHash(self.operation) === nativeSourceHash(producer.operation) &&
          ['prepared', 'dispatching'].includes(row.status)
        ) {
          if (self.progress !== undefined || row.evidence_json !== null)
            return sessionRefusal('native-profile-source-live-effect-unproved');
          continue;
        }
        if (row.status === 'failed-no-effect') continue;
        profileReceipts.push(
          readNativeProfileSourceReceiptInTx(tx, { producer, operand, binding, occurrence: row }),
        );
        continue;
      }
      const sourceUpdate =
        producer.sourceUpdateSource !== undefined
          ? qualifySourceUpdateProducerInTx(tx, producer)
          : undefined;
      let discussionBudget: DiscussionExecutionBudget | undefined;
      const role = sourceUpdate
        ? undefined
        : producer.discussionSource !== undefined
          ? (() => {
              if (!isChapterReadToolId(producer.toolId) || producer.role !== 'council-member')
                return sessionRefusal('workbench-discussion-readonly-source-required');
              const source = producer.discussionSource as unknown as DiscussionClaimOrigin;
              const history = host.discussionHistory(tx, source);
              if (
                nativeSourceHash(source.operation) !== nativeSourceHash(producer.operation) ||
                source.childRequestId !== producer.requestId
              )
                return sessionRefusal('workbench-discussion-read-source-mismatch');
              discussionBudget = history.executionBudget;
              return history.selection;
            })()
          : parseNativeConfiguredRole(original.snapshot.roles[producer.role]);
      const spec =
        sourceUpdate?.artifact.worldManifest ??
        captureToolManifest(role?.toolCandidates ?? []).find(
          (candidate) => candidate.id === producer.toolId,
        );
      if (
        spec === undefined ||
        (spec.manifestRevision ?? nativeSourceHash(JSON.parse(JSON.stringify(spec)))) !==
          producer.manifestRevision
      )
        return sessionRefusal('native-operation-source-manifest-mismatch');
      const own = tx.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        producer.conversationId,
        producer.requestId,
      );
      const ownBudget = readRunBudgetFromBindingJson(own?.binding_json);
      const ownBinding = JSON.parse(own?.binding_json ?? '') as {
        authority?: { actor?: string; projectPath?: string; revisions?: Record<string, string> };
      };
      if (
        ownBudget.kind !== 'block' ||
        !sameRunBudgetBindingBlock(ownBudget.block, discussionBudget?.block ?? root.block) ||
        ownBinding.authority?.actor !== actor ||
        ownBinding.authority.projectPath !== projectPath
      )
        return sessionRefusal('native-operation-source-original-binding-unavailable');
      if (producer.toolOccurrence !== undefined) {
        const occurrence = parseNativeLiveToolOccurrence(producer.toolOccurrence);
        const entry = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            Number(occurrence.sourceMessageId.slice(3)),
          )?.record ?? '',
        ) as { conversationId?: number; byTaskId?: number; model?: [{ content?: unknown[] }] };
        const calls = (entry.model?.[0]?.content ?? []).filter(
          (part) => isPlainObject(part) && part.type === 'toolCall',
        );
        const call = calls[occurrence.callIndex];
        if (producer.toolTaskId === undefined)
          return sessionRefusal('native-operation-source-tool-task-unavailable');
        const tool = JSON.parse(
          tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', producer.toolTaskId)
            ?.record ?? '',
        ) as { kind?: string; owner?: number; conversationId?: number };
        if (
          String(entry.conversationId) !== producer.conversationId ||
          entry.byTaskId !== producer.generationTaskId ||
          !isPlainObject(call) ||
          call.id !== occurrence.callId ||
          call.name !== producer.toolId ||
          nativeSourceHash(call.arguments) !== producer.paramsHash ||
          tool.kind !== 'pi.tool' ||
          tool.owner !== producer.generationTaskId ||
          String(tool.conversationId) !== producer.conversationId
        )
          return sessionRefusal('native-operation-source-native-tool-witness-unavailable');
      } else if (
        producer.conversationId !== original.conversationId ||
        producer.requestId !== producer.operation.originalRequestId ||
        (!sourceUpdate && producer.role !== 'chain-mutation')
      )
        return sessionRefusal('native-operation-source-programmatic-witness-unavailable');
      if (producer.toolId === 'record_episode_mentions') {
        if (
          self?.occurrenceKey === row.occurrence_key &&
          nativeSourceHash(self.operation) === nativeSourceHash(producer.operation) &&
          ['prepared', 'dispatching'].includes(row.status)
        ) {
          if (
            self.mention === undefined
              ? row.evidence_json !== null
              : nativeSourceHash(JSON.parse(row.evidence_json ?? 'null')) !==
                nativeSourceHash(self.mention)
          )
            return sessionRefusal('native-mention-live-progress-mismatch');
        } else if (row.status !== 'failed-no-effect') {
          if (row.status !== 'confirmed')
            return sessionRefusal('native-operation-tool-effect-unknown');
          qualifyNativeMentionReceipt(
            producer,
            JSON.parse(row.evidence_json ?? 'null'),
            JSON.parse(row.result_json ?? 'null'),
          );
        }
        continue;
      }
      if (
        self?.occurrenceKey === row.occurrence_key &&
        nativeSourceHash(self.operation) === nativeSourceHash(producer.operation) &&
        ['prepared', 'dispatching'].includes(row.status)
      ) {
        if (self.progress === undefined) {
          if (row.evidence_json !== null) {
            if (!isAtlasNativeProducer(producer))
              return sessionRefusal('native-operation-source-live-effect-unproved');
            // Atlas associations prove this same live map operation, not a
            // chapter-source mutation or an exemption from source checking.
            readAtlasInnerTerminalInTx(tx, producer, readAtlasLink(JSON.parse(row.evidence_json)));
          }
        } else {
          const evidence = JSON.parse(
            row.evidence_json ?? '',
          ) as import('@closure/shared-contracts').PiNativeChapterSourceMutationReceipt;
          if (
            evidence.kind !== 'native-chapter-source-mutation' ||
            nativeSourceHash(evidence.mutation) !== nativeSourceHash(self.progress) ||
            evidence.occurrenceKey !== row.occurrence_key ||
            evidence.paramsHash !== row.params_hash ||
            nativeSourceHash(evidence.operation) !== nativeSourceHash(producer.operation)
          )
            return sessionRefusal('native-operation-source-live-progress-mismatch');
          liveProgress.push(evidence);
        }
        continue;
      }
      const key = nativeSourceHash(producer.operation);
      let group = groups.get(key);
      if (group === undefined) {
        group = { ref: producer.operation, sessionIds: new Set(), rows: new Set() };
        groups.set(key, group);
      }
      group.sessionIds.add(row.session_id);
      group.rows.add(row.occurrence_key);
    }
    const postTagReceipts: import('@closure/shared-contracts').PiNativeChapterSourceReceipt[] = [];
    if (
      !confirmedAccept &&
      tx.getSync(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_pi_enhanced_goals'",
      )
    ) {
      const goalRows = tx.allSync<{ state_json: string }>(
        "SELECT state_json FROM closure_pi_enhanced_goals WHERE json_extract(operation_json,'$.projectPath')=? ORDER BY updated_at_ms",
        projectPath,
      );
      for (const goalRow of goalRows) {
        const state = JSON.parse(goalRow.state_json) as NativeEnhancedGoalState;
        if (!state?.postGenerationSourceReceipt) continue;
        const goalOriginal = exactOperationBindingInTx(host, tx, state.ref.operation, 'history');
        if (
          !goalOriginal.lineage.some(
            (ref) => nativeSourceHash(ref) === nativeSourceHash(receiptScope),
          )
        )
          continue;
        postTagReceipts.push(
          nativeChapterSourceMutationReceiptSchema.parse(state.postGenerationSourceReceipt),
        );
      }
    }
    return [
      ...liveProgress,
      ...profileReceipts,
      ...[...groups.values()].flatMap((group) =>
        readNativeChapterSourceReceiptsInTx(tx, {
          operation: group.ref,
          actor,
          projectPath,
          sessionIds: [...group.sessionIds],
          qualifyOccurrence: (row) => group.rows.has(row.occurrence_key),
        }),
      ),
      ...postTagReceipts,
    ];
  };

  const sourceUpdateClaimFactsInTx = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    packetHash: string,
    nonce?: string,
  ) => {
    const history = readSourceUpdateActionHistoryInTx(tx, operation, actor);
    const original = history.original;
    if (original.packetHash !== packetHash)
      return sessionRefusal('native-source-update-packet-conflict');
    // Cold confirmed receipts retain their historical producer's exact claim.
    const fact = nonce
      ? [history.initial, ...history.resumes].find((item) => item?.data.nonce === nonce)
      : history.latest;
    if (!fact) return sessionRefusal('native-source-update-claim-unavailable');
    return { original, claim: { data: fact.data } };
  };
  const sourceUpdateAnswerAtInTx = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    artifact: NativeSourceUpdateArtifact,
    step: NativeSourceUpdateArtifact['packet']['steps'][number],
    ordinal: number,
  ): NativeSourceUpdateAnswer | undefined => {
    const callKey =
      ordinal === 1 ? step.invocationKey : `${step.invocationKey}:author-attempt:${ordinal}`;
    const sessionId = `oneshot:source-update:${callKey}`,
      requestId = `${sessionId}#${ordinal}`;
    const maps = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND map_kind='oneshot' AND business_id=? LIMIT 2",
      projectPath,
      sessionId,
    );
    if (!maps.length) return undefined;
    if (maps.length !== 1) return sessionRefusal('native-source-update-step-map-ambiguous');
    const conversationId = maps[0].conversation_id;
    const row = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      conversationId,
      requestId,
    );
    const binding: unknown = JSON.parse(row?.binding_json ?? 'null');
    const submission: unknown = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(conversationId),
        requestId,
      )?.record ?? 'null',
    );
    if (
      !isPlainObject(binding) ||
      !isPlainObject(binding.authority) ||
      !isPlainObject(binding.authority.revisions) ||
      binding.authority.actor !== actor ||
      binding.authority.projectPath !== projectPath ||
      !isPlainObject(submission) ||
      submission.type !== 'input' ||
      !['done', 'unanswered'].includes(String(submission.status)) ||
      typeof submission.entry !== 'number'
    )
      return sessionRefusal('native-source-update-step-unsettled');
    const snapshot = parseNativeOperationSnapshot(binding.authority.revisions[OPERATION_REVISION]);
    if (
      snapshot.rootSource !== 'source-update' ||
      snapshot.rootInvocationKey !== callKey ||
      snapshot.rootAttempt !== ordinal ||
      snapshot.rootRole !== step.role ||
      nativeSourceHash(snapshot.parentOperation) !==
        nativeSourceHash({ operation, role: step.role }) ||
      !artifact.modelCapture ||
      nativeSourceHash(snapshot.roles) !== nativeSourceHash(artifact.modelCapture.roles)
    )
      return sessionRefusal('native-source-update-step-origin-mismatch');
    if (ordinal > 1) {
      const retry: unknown = JSON.parse(String(binding.authority.revisions[MODEL_RETRY_REVISION]));
      const history = readSourceUpdateActionHistoryInTx(tx, operation, actor);
      if (
        !isPlainObject(retry) ||
        retry.version !== 1 ||
        retry.logicalInvocationKey !== step.invocationKey ||
        retry.baseAttempt !== ordinal ||
        retry.relativeAttempt !== 1 ||
        !history.resumes.some(
          (item) =>
            item.data.resumeActionId === retry.actionId &&
            isPlainObject(item.data.plan) &&
            Array.isArray(item.data.plan.steps) &&
            item.data.plan.steps.some(
              (value) => isPlainObject(value) && value.stepId === step.id && value.retry === true,
            ),
        )
      )
        return sessionRefusal('native-source-update-step-retry-mismatch');
    }
    const selection = parseNativeConfiguredRole(artifact.modelCapture.roles[step.role]);
    const controls = readTurnControls<NativeTurnControls>(
      binding.authority.revisions[TURN_CONTROLS_REVISION],
      { projectPath },
    )!;
    assertConfiguredRoleControls(selection, controls);
    if (controls.permissionMode !== 'readonly' || (controls.toolManifest?.length ?? 0) !== 0)
      return sessionRefusal('native-source-update-step-cap-mismatch');
    const user: unknown = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', submission.entry)
        ?.record ?? 'null',
    );
    if (submission.status === 'unanswered' && submission.answer === undefined) return undefined;
    if (typeof submission.answer !== 'number')
      return sessionRefusal('native-source-update-step-answer-unavailable');
    const answer: unknown = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', submission.answer)
        ?.record ?? 'null',
    );
    const userModel =
      isPlainObject(user) && Array.isArray(user.model) && user.model.length === 1
        ? user.model[0]
        : undefined;
    const model =
      isPlainObject(answer) && Array.isArray(answer.model) && answer.model.length === 1
        ? answer.model[0]
        : undefined;
    if (
      submission.requestId !== requestId ||
      String(submission.conversationId) !== conversationId ||
      !isPlainObject(user) ||
      user.id !== submission.entry ||
      user.kind !== 'pi.user' ||
      String(user.conversationId) !== conversationId ||
      !isPlainObject(userModel) ||
      userModel.role !== 'user' ||
      typeof userModel.content !== 'string' ||
      createHash('sha256').update(userModel.content).digest('hex') !== step.inputSha256 ||
      !isPlainObject(answer) ||
      answer.kind !== 'pi.assistant' ||
      String(answer.conversationId) !== conversationId ||
      typeof answer.byTaskId !== 'number' ||
      !isPlainObject(model) ||
      model.role !== 'assistant' ||
      !Array.isArray(model.content) ||
      model.content.some(
        (part) =>
          !isPlainObject(part) ||
          !['text', 'thinking'].includes(String(part.type)) ||
          (part.type === 'text' && typeof part.text !== 'string'),
      )
    )
      return sessionRefusal('native-source-update-step-answer-mismatch');
    const origin = readNativeBranchOrigin(tx, {
      projectPath,
      actor,
      conversationId,
      entryId: String(answer.id),
    });
    const root = readNativeSourceUpdateInTx(tx, { operation, actor });
    const block = readRunBudgetFromBindingJson(JSON.stringify(root.binding));
    if (
      !origin.block ||
      block.kind !== 'block' ||
      !sameRunBudgetBindingBlock(origin.block, block.block)
    )
      return sessionRefusal('native-source-update-step-budget-mismatch');
    const attempts = tx.allSync<{
      status: string;
      outcome_json: string | null;
      task_id: string;
      phase: string;
      cutoff: string | null;
    }>(
      "SELECT status,outcome_json,task_id,phase,cutoff FROM closure_pi_attempts WHERE conversation_id=? AND status!='denied' LIMIT 129",
      conversationId,
    );
    if (
      !attempts.length ||
      attempts.length > 128 ||
      attempts.some((attempt) => {
        const facts = JSON.parse(attempt.outcome_json ?? 'null');
        const hold = parseAttemptRunBudgetHold(facts?.runBudget);
        return (
          attempt.status !== 'settled' ||
          !hold ||
          hold.settledTokens === undefined ||
          hold.violation !== undefined
        );
      })
    )
      return sessionRefusal('native-source-update-step-usage-unsettled');
    const task: unknown = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', answer.byTaskId)
        ?.record ?? 'null',
    );
    qualifyNativeOriginalAnswer({
      conversationId,
      originalRequestId: requestId,
      submission,
      answer,
      task,
    });
    qualifyNativeOriginalConsumedSystem(tx, {
      conversationId,
      submission: { entry: submission.entry },
      answer: { id: Number(answer.id), byTaskId: answer.byTaskId },
      attempts,
      systemSha256: step.systemSha256,
      toolContext: false,
    });
    const raw = model.content
      .filter((part) => isPlainObject(part) && part.type === 'text')
      .map((part) => (part as { text: unknown }).text)
      .join('');
    if (!raw || Buffer.byteLength(raw, 'utf8') > 4 * 1024 * 1024)
      return sessionRefusal('native-source-update-step-output-unavailable');
    return { stepId: step.id, entryId: String(answer.id), raw };
  };
  const sourceUpdateStepFamilyInTx = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    artifact: NativeSourceUpdateArtifact,
    step: NativeSourceUpdateArtifact['packet']['steps'][number],
  ) => {
    const base = `oneshot:source-update:${step.invocationKey}`,
      prefix = base + ':author-attempt:';
    const maps = tx.allSync<{ business_id: string }>(
      "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND map_kind='oneshot' AND (business_id=? OR substr(business_id,1,?)=?) LIMIT 129",
      projectPath,
      base,
      prefix.length,
      prefix,
    );
    if (maps.length > 128) return sessionRefusal('native-source-update-step-window-exhausted');
    const ordinals = maps
      .map((row) => (row.business_id === base ? 1 : Number(row.business_id.slice(prefix.length))))
      .sort((a, b) => a - b);
    if (
      ordinals.some((n) => !Number.isSafeInteger(n) || n < 1) ||
      new Set(ordinals).size !== ordinals.length
    )
      return sessionRefusal('native-source-update-step-map-mismatch');
    let answer: NativeSourceUpdateAnswer | undefined;
    for (const ordinal of ordinals)
      answer = sourceUpdateAnswerAtInTx(tx, operation, artifact, step, ordinal);
    return { answer, admitted: ordinals.length > 0 };
  };
  const sourceUpdateAnswerInTx = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    artifact: NativeSourceUpdateArtifact,
    step: NativeSourceUpdateArtifact['packet']['steps'][number],
  ) => sourceUpdateStepFamilyInTx(tx, operation, artifact, step).answer;
  const sourceUpdatePublicationInTx = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    artifact: NativeSourceUpdateArtifact,
    chapterId: string,
    enhanced?: { goalKey: string; candidateSha256: string },
  ) => {
    if (enhanced) {
      const saved = readNativeEnhancedGoalState(tx, { operation, goalKey: enhanced.goalKey });
      const candidate =
        saved?.state.candidate?.hash === enhanced.candidateSha256
          ? saved.state.candidate
          : saved?.state.publicationHistory?.find(
              (item) => item.candidate.hash === enhanced.candidateSha256,
            )?.candidate;
      if (
        !saved ||
        saved.state.family !== 'world-extraction' ||
        saved.state.stage === 'cancelled' ||
        !candidate ||
        enhanced.goalKey !== `world:${chapterId}` ||
        (saved.state.publication.status === 'pending' &&
          !saved.state.publicationHistory?.some(
            (item) => item.candidate.hash === enhanced.candidateSha256,
          ))
      )
        return sessionRefusal('native-source-update-enhanced-candidate-unavailable');
      return reconstructNativeEnhancedSourceUpdateWorld(
        artifact,
        chapterId,
        candidate.data,
        enhanced,
      );
    }
    const answers = artifact.packet.steps
      .filter((step) => step.chapterId === chapterId)
      .map((step) => sourceUpdateAnswerInTx(tx, operation, artifact, step));
    if (answers.some((answer) => answer === undefined))
      return sessionRefusal('native-source-update-publication-input-missing');
    return reconstructNativeSourceUpdateWorld(
      artifact,
      chapterId,
      answers as NativeSourceUpdateAnswer[],
    );
  };
  const sourceUpdateRecoveryHistoryHash = (
    history: ReturnType<typeof readSourceUpdateActionHistoryInTx>,
  ) =>
    nativeSourceHash({
      original: history.original,
      initial: history.initial,
      latest: history.latest,
      resumes: history.resumes,
    });
  const sourceUpdateRecoveryConfigHash = (artifact: NativeSourceUpdateArtifact) => {
    if (!artifact.modelCapture) return nativeSourceHash(null);
    if (artifact.modelConfigSha256 === undefined)
      return sessionRefusal('native-source-update-reconcile-config-proof-unavailable');
    let current: string;
    try {
      current = sourceUpdateModelConfigSha256(artifact.modelCapture, resolveExternalModel);
    } catch {
      return sessionRefusal('native-source-update-reconcile-config-changed');
    }
    if (current !== artifact.modelConfigSha256)
      return sessionRefusal('native-source-update-reconcile-config-changed');
    return current;
  };
  const qualifySourceUpdateProducerInTx = (
    tx: BetterSqliteTransactionContext,
    producer: NativeToolProducer,
  ) => {
    const original = readNativeSourceUpdateInTx(tx, { operation: producer.operation, actor });
    const proof = producer.sourceUpdateSource;
    const claim = sourceUpdateClaimFactsInTx(
      tx,
      producer.operation,
      original.packetHash,
      isPlainObject(proof) && typeof proof.nonce === 'string' ? proof.nonce : undefined,
    );
    if (
      !isPlainObject(proof) ||
      Object.keys(proof).some(
        (key) => !['chapterId', 'nonce', 'packetHash', 'version', 'enhanced'].includes(key),
      ) ||
      proof.version !== 1 ||
      proof.packetHash !== original.packetHash ||
      proof.nonce !== (claim.claim.data as Record<string, unknown>).nonce ||
      typeof proof.chapterId !== 'string' ||
      producer.role !== 'source-update-world-generation' ||
      producer.toolId !== 'write_world_events' ||
      producer.conversationId !== original.conversationId ||
      producer.requestId !== producer.operation.originalRequestId ||
      nativeSourceHash(producer.lineage) !== nativeSourceHash([producer.operation]) ||
      producer.toolOccurrence !== undefined ||
      producer.invocationKey !==
        (proof.enhanced && isPlainObject(proof.enhanced)
          ? `world:${proof.chapterId}:${proof.enhanced.candidateSha256}`
          : `world:${proof.chapterId}`) ||
      !original.artifact.worldManifest
    )
      return sessionRefusal('native-source-update-publication-purpose-mismatch');
    const enhanced =
      proof.enhanced === undefined
        ? undefined
        : isPlainObject(proof.enhanced) &&
            typeof proof.enhanced.goalKey === 'string' &&
            typeof proof.enhanced.candidateSha256 === 'string'
          ? { goalKey: proof.enhanced.goalKey, candidateSha256: proof.enhanced.candidateSha256 }
          : sessionRefusal('native-source-update-enhanced-candidate-binding-invalid');
    const params = sourceUpdatePublicationInTx(
      tx,
      producer.operation,
      original.artifact,
      proof.chapterId,
      enhanced,
    );
    const spec = original.artifact.worldManifest;
    if (
      producer.paramsHash !== nativeSourceHash(params) ||
      nativeSourceHash(producer.params) !== nativeSourceHash(params) ||
      producer.manifestRevision !== (spec.manifestRevision ?? nativeSourceHash(spec))
    )
      return sessionRefusal('native-source-update-publication-payload-mismatch');
    return original;
  };
  const readDiscussionContinuationInTx = (
    context: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    target: import('../../../../../../../../packages/shared-contracts/src/contracts/workbench-discussion').WorkbenchChildRoundTarget,
  ): ReturnType<Parameters<typeof createWorkbenchDiscussionReadSelectors>[0]['continuation']> => {
    const prior = readWorkbenchChildRound(tx, projectPath, actor, {
      parentSessionId: target.leaderSessionId,
      sessionId: target.sessionId,
      requestId: target.requestId,
      target,
    });
    const root = exactOperationBindingInTx(context, tx, prior.budgetOrigin, 'history');
    if (!sameRunBudgetBindingBlock(root.block, prior.block))
      return sessionRefusal('workbench-child-round-accounting-domain-mismatch');
    const binding = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      root.conversationId,
      prior.budgetOrigin.originalRequestId,
    );
    const source = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      target.conversationId,
      target.requestId,
    );
    const controls = readTurnControls<NativeTurnControls>(
      JSON.parse(source?.binding_json ?? 'null')?.authority?.revisions?.[TURN_CONTROLS_REVISION],
      { projectPath },
    );
    return {
      ...prior,
      tools: captureToolManifest(controls?.toolManifest ?? []),
      executionBudget: {
        version: 1,
        operation: prior.budgetOrigin,
        block: root.block,
        bindingHash: nativeSourceHash(JSON.parse(binding?.binding_json ?? 'null')),
        lineage: root.lineage,
      },
    };
  };
  return {
    parseNativeParents,
    readDiscussionContinuationInTx,
    readNativeAuthorityChainInTx,
    readNativeParentsInTx,
    assertFrozenNativeParents,
    readOneShotOriginInTx,
    readReadContextOriginInTx,
    exactOperationBindingInTx,
    readReadContextOperationBindingInTx,
    projectOperationUsageInTx,
    readOperationSourceReceiptsInTx,
    sourceUpdateAnswerAtInTx,
    sourceUpdateStepFamilyInTx,
    sourceUpdateAnswerInTx,
    sourceUpdatePublicationInTx,
    sourceUpdateRecoveryHistoryHash,
    sourceUpdateRecoveryConfigHash,
    qualifySourceUpdateProducerInTx,
    sourceUpdateClaimFactsInTx,
  };
}

export function createDetachedOwnerReadContext(
  projectPath: string,
  actor: string,
  readers: ReturnType<typeof createNativeOwnerReadSelectors>,
): NativeOwnerReadContext {
  const current = resolveProjectWorkIdentity(projectPath);
  if (!current.ok) return sessionRefusal('native-source-update-work-unavailable');
  const ownerScope = {
    kind: 'project' as const,
    projectPath,
    workId: current.identity.workId,
    registryId: current.identity.registryId,
  };
  const discussion = createWorkbenchDiscussionReadSelectors({
    projectPath,
    continuation: (tx, target) => readers.readDiscussionContinuationInTx(context, tx, target),
  });
  const context: NativeOwnerReadContext = {
    authority: {
      adjudicateInTx: (tx, scope, scopeId, check) =>
        adjudicateNativeAuthorityInTx(tx, scope, scopeId, check, { defaultOwnerScope: ownerScope }),
    },
    classifyAmbiguous: (tx, row, block) =>
      classifyNativeOperationProjectionAmbiguousInTx(tx, row, block, new Map()),
    activeExternal: () => undefined,
    hasExternal: () => false,
    chapterContinuation: () => undefined,
    summaryContinuation: () => false,
    withChapterScope: (_ref, run) => run(),
    receiptScope: (operation) => operation,
    discussionHistory: discussion.history,
  };
  return context;
}

/** Exact original/body projection only. Readonly SQLite and original native selectors; no host admission. */
export function readNativeChapterAcceptedInputFromSnapshot(
  tx: BetterSqliteTransactionContext,
  operation: PiNativeOperationRef,
  actor: string,
) {
  const readers = createNativeOwnerReadSelectors(operation.projectPath, actor);
  const context = createDetachedOwnerReadContext(operation.projectPath, actor, readers);
  return readNativeChapterAcceptedInputInTx(tx, {
    operation,
    actor,
    readOriginal: () => readers.exactOperationBindingInTx(context, tx, operation, 'history'),
    readAcceptReceipts: (paramsHash) =>
      readers.readOperationSourceReceiptsInTx(context, tx, operation, undefined, { paramsHash }),
  });
}
export function readNativeChapterAcceptedInputDetached(
  operation: PiNativeOperationRef,
  actor = DEFAULT_NATIVE_DIALOGUE_ACTOR,
) {
  return withNativeReadonlySnapshot(operation.projectPath, (tx) =>
    readNativeChapterAcceptedInputFromSnapshot(tx, operation, actor),
  );
}
export function validateSourceUpdateRead(
  artifact: NativeSourceUpdateArtifact,
  operation: PiNativeOperationRef,
  readReceipts: Parameters<typeof createNativeChapterSourceValidator>[0]['readReceipts'],
  resolveExternalModel: (ref: ModelRef) => ResolvedModel,
): Promise<void> {
  return validateNativeSourceUpdateArtifact(
    artifact,
    artifact.modelCapture ? { operation, readReceipts } : undefined,
    resolveExternalModel,
  );
}

export type NativeSourceUpdateUsageRead =
  { kind: 'other' } | { kind: 'source-update'; usage: PiNativeOperationUsage };

/** Only an exact stored source-update root takes the detached read route.
 * Unrelated operations retain their pre-existing live host accounting context. */
export async function readNativeSourceUpdateOperationUsageDetached(
  input: { operation: PiNativeOperationRef },
  actor = DEFAULT_NATIVE_DIALOGUE_ACTOR,
): Promise<NativeSourceUpdateUsageRead> {
  const operation = Object.freeze({ ...input.operation });
  assertSafePath(operation.projectPath);
  try {
    return withNativeReadonlySnapshot<NativeSourceUpdateUsageRead>(operation.projectPath, (tx) => {
      // No source-update original exists before these native owner tables. Leave
      // unrelated bootstrap/migration behavior with its pre-existing live host.
      if (
        !tx.getSync(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_pi_session_map'",
        ) ||
        !tx.getSync("SELECT 1 FROM sqlite_master WHERE type='table' AND name='closure_pi_bindings'")
      )
        return { kind: 'other' };
      const maps = tx.allSync<{ conversation_id: string }>(
        'SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? LIMIT 2',
        operation.projectPath,
        operation.sessionId,
      );
      if (!maps.length) return { kind: 'other' };
      if (maps.length !== 1) return sessionRefusal('native-operation-map-unavailable-or-ambiguous');
      const row = tx.getSync<{ binding_json: string }>(
        'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        maps[0].conversation_id,
        operation.originalRequestId,
      );
      if (!row) return { kind: 'other' };
      const binding: unknown = JSON.parse(row.binding_json);
      const revisions =
        isPlainObject(binding) &&
        isPlainObject(binding.authority) &&
        isPlainObject(binding.authority.revisions)
          ? binding.authority.revisions
          : undefined;
      const text = revisions?.[OPERATION_REVISION];
      const snapshot: unknown = typeof text === 'string' ? JSON.parse(text) : undefined;
      const marked =
        revisions?.[SOURCE_UPDATE_REVISION] !== undefined ||
        (isPlainObject(snapshot) && snapshot.rootKind === 'source-update');
      if (!marked) return { kind: 'other' };
      if (parseNativeOperationSnapshot(text).rootKind !== 'source-update')
        return sessionRefusal('native-source-update-usage-root-kind-mismatch');
      readNativeSourceUpdateInTx(tx, { operation, actor });
      const readers = createNativeOwnerReadSelectors(operation.projectPath, actor);
      const context = createDetachedOwnerReadContext(operation.projectPath, actor, readers);
      return {
        kind: 'source-update',
        usage: readers.projectOperationUsageInTx(context, tx, [operation]),
      };
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'native-read-storage-unavailable')
      return { kind: 'other' };
    if (
      error instanceof PiAdmissionAuthorityError ||
      (error instanceof Error &&
        (error.message.startsWith('native-operation-') ||
          error.message.startsWith('native-source-update-') ||
          error.message.startsWith('native-read-')))
    )
      throw error;
    throw new Error('native-operation-usage-records-unsupported', { cause: error });
  }
}

/** Detached original native completion with an idempotent, handle-free final read.
 * Every assertion reopens a fresh readonly snapshot and the same owner selectors. */
export async function readNativeSourceUpdateAxisCompletionsDetached(
  input: Parameters<
    NonNullable<DerivedAxisUsageNativePorts['readNativeSourceUpdateAxisCompletions']>
  >[0],
  actor = DEFAULT_NATIVE_DIALOGUE_ACTOR,
  captureFinalRead?: (assertCurrent: () => void, usage: PiNativeOperationUsage) => void,
  resolveExternalModel: (ref: ModelRef) => ResolvedModel = resolveModel,
  assertLive?: (tx: BetterSqliteTransactionContext) => void,
  liveReadContext?: NativeOwnerReadContext,
): Promise<
  Awaited<
    ReturnType<NonNullable<DerivedAxisUsageNativePorts['readNativeSourceUpdateAxisCompletions']>>
  >
> {
  const { operation, expectedPacketHash } = workbenchSourceUpdateActionInputSchema.parse({
    operation: input.operation,
    expectedPacketHash: input.expectedPacketHash,
  });
  const chapterId = input.chapterId;
  assertSafePath(operation.projectPath);
  const projectPath = operation.projectPath;
  const readers = createNativeOwnerReadSelectors(projectPath, actor, resolveExternalModel);
  const context = liveReadContext ?? createDetachedOwnerReadContext(projectPath, actor, readers);
  const {
    sourceUpdateRecoveryHistoryHash,
    sourceUpdateRecoveryConfigHash,
    sourceUpdateAnswerInTx,
    readOperationSourceReceiptsInTx,
    exactOperationBindingInTx,
  } = readers;
  const original = withNativeReadonlySnapshot(projectPath, (tx) => {
    assertLive?.(tx);
    const latch = tx.getSync<{ latched: number }>(
      'SELECT latched FROM closure_pi_admission_latch WHERE singleton=1',
    );
    if (!latch || latch.latched) return sessionRefusal('native-source-update-axis-read-latched');
    const current = assertNativeSourceUpdateCurrentInTx(tx, {
      operation,
      expectedPacketHash,
      actor,
    });
    const history = readSourceUpdateActionHistoryInTx(tx, operation, actor);
    if (history.terminal?.data.state !== 'completed')
      return sessionRefusal('native-source-update-axis-operation-uncompleted');
    assertSourceUpdateFamilyRetiredInTx(tx, operation, actor);
    return {
      ...current,
      historyHash: nativeSourceHash({
        history: sourceUpdateRecoveryHistoryHash(history),
        terminal: history.terminal,
      }),
      configHash: sourceUpdateRecoveryConfigHash(current.artifact),
    };
  });
  const { artifact } = original;
  const selected = artifact.packet.selections.find((item) => item.chapterId === chapterId);
  const steps = artifact.packet.steps.filter((item) => item.chapterId === chapterId);
  if (!selected || !artifact.modelCapture || steps.length !== worldPatchAxisSchema.options.length)
    return sessionRefusal('native-source-update-axis-selection-unavailable');
  await validateSourceUpdateRead(
    artifact,
    operation,
    async (input) =>
      withNativeReadonlySnapshot(projectPath, (tx) =>
        readOperationSourceReceiptsInTx(
          context,
          tx,
          input.operation,
          input.expectedSourceRevisions,
        ),
      ),
    resolveExternalModel,
  );
  const qualifications: SourceQualification[] = [];
  const refs = new Map(
    artifact.packet.selections
      .flatMap((item) => item.sourceRefs)
      .map((ref) => [nativeSourceHash(ref), ref]),
  );
  for (const ref of refs.values()) {
    const qualification = await qualifySource({ projectPath, ref });
    if (qualification.status !== 'current')
      return sessionRefusal('native-source-update-axis-source-not-current');
    qualifications.push(qualification);
  }
  const projectDocumentWitness = readNativeChapterProjectDocumentWithSha(projectPath).source;
  const mapping = await resolveEpisodeMetaForChapter(projectPath, chapterId);
  if (mapping.episodeId !== selected.episodeId || mapping.episodeIndex !== selected.episodeIndex)
    return sessionRefusal('native-source-update-axis-mapping-changed');
  const prose = readChapterSource(projectPath, chapterId);
  if (prose === undefined) return sessionRefusal('native-source-update-chapter-unavailable');
  const recipes: Record<string, { system: string; userTemplate: string }> = {};
  for (const axis of worldPatchAxisSchema.options) {
    const prompt = await loadAgentPrompt(`event-extractor-${axis}`);
    const step = steps.find((item) => item.axis === axis);
    if (!prompt.system || !prompt.userTemplate || !step)
      return sessionRefusal('native-source-update-recipe-unavailable');
    recipes[axis] = prompt;
    const user = renderTemplate(
      prompt.userTemplate,
      sourceUpdatePromptVariables(
        prose,
        selected.episodeId,
        artifact.basis,
        artifact.annotationIdentities,
      ),
    );
    if (
      createHash('sha256').update(prompt.system).digest('hex') !== step.systemSha256 ||
      createHash('sha256').update(user).digest('hex') !== step.inputSha256
    )
      return sessionRefusal('native-source-update-axis-current-input-mismatch');
  }
  if (nativeSourceHash(recipes) !== artifact.packet.recipe.sha256)
    return sessionRefusal('native-source-update-recipe-changed');
  // This final queued transaction is entirely synchronous. Reopen original
  // answers, current ancestry and descriptor-bound source guards after all awaits.
  const takeFinalSnapshot = () =>
    withNativeReadonlySnapshot(projectPath, (tx, storage) => {
      assertLive?.(tx);
      const latch = tx.getSync<{ latched: number }>(
        'SELECT latched FROM closure_pi_admission_latch WHERE singleton=1',
      );
      if (!latch || latch.latched) return sessionRefusal('native-source-update-axis-read-latched');
      const fresh = assertNativeSourceUpdateCurrentInTx(tx, {
        operation,
        expectedPacketHash,
        actor,
      });
      const history = readSourceUpdateActionHistoryInTx(tx, operation, actor);
      if (
        history.terminal?.data.state !== 'completed' ||
        nativeSourceHash({
          history: sourceUpdateRecoveryHistoryHash(history),
          terminal: history.terminal,
        }) !== original.historyHash
      )
        return sessionRefusal('native-source-update-axis-history-changed');
      assertSourceUpdateFamilyRetiredInTx(tx, operation, actor);
      if (sourceUpdateRecoveryConfigHash(fresh.artifact) !== original.configHash)
        return sessionRefusal('native-source-update-axis-config-changed');
      if (nativeSourceHash(recipes) !== fresh.artifact.packet.recipe.sha256)
        return sessionRefusal('native-source-update-recipe-changed');
      const identity = resolveProjectWorkIdentity(projectPath);
      if (
        !identity.ok ||
        nativeSourceHash(identity.identity) !== nativeSourceHash(artifact.packet.work)
      )
        return sessionRefusal('native-source-update-work-drift');
      const authority = fresh.binding.authority;
      if (!isPlainObject(authority) || !isPlainObject(authority.revisions))
        return sessionRefusal('native-source-update-axis-source-unavailable');
      const revisions = authority.revisions as Record<string, string>;
      assertNativeChapterSourceReceiptsCurrent(
        projectPath,
        revisions,
        readOperationSourceReceiptsInTx(context, tx, operation, revisions),
      );
      assertQualifiedSourceReadsCurrent(qualifications);
      if (
        nativeSourceHash(readNativeChapterProjectDocumentWithSha(projectPath).source) !==
        nativeSourceHash(projectDocumentWitness)
      )
        return sessionRefusal('native-source-update-axis-mapping-document-changed');
      for (const file of artifact.files) {
        if (
          nativeSourceHash(
            readNativeConsumedFile(
              join(projectPath, 'chapters', `${file.chapterId}.md`),
              projectPath,
            ).source,
          ) !== nativeSourceHash(file.source)
        )
          return sessionRefusal('native-source-update-chapter-drift');
      }
      const completion = {
        operation,
        packetHash: fresh.packetHash,
        chapterId,
        steps: steps.map((step) => {
          // This existing private family validator retains every settled failed
          // parser attempt but selects the exact latest explicit author answer.
          const answer = sourceUpdateAnswerInTx(tx, operation, fresh.artifact, step);
          if (!answer) return sessionRefusal('native-source-update-axis-answer-unavailable');
          parseAxisExtraction(answer.raw, step.axis);
          const entry: unknown = JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM entries WHERE id=?',
              Number(answer.entryId),
            )?.record ?? 'null',
          );
          if (
            !isPlainObject(entry) ||
            typeof entry.id !== 'number' ||
            !Number.isSafeInteger(entry.id) ||
            entry.id < 1 ||
            String(entry.id) !== answer.entryId ||
            typeof entry.conversationId !== 'number' ||
            !Number.isSafeInteger(entry.conversationId) ||
            entry.conversationId < 1 ||
            typeof entry.byTaskId !== 'number'
          )
            return sessionRefusal('native-source-update-axis-answer-owner-unavailable');
          const conversationId = String(entry.conversationId);
          const submissions = tx.allSync<{ record: string }>(
            "SELECT record FROM submissions WHERE conversation_id=? AND status='done' AND json_extract(record,'$.type')='input' AND json_extract(record,'$.answer')=? LIMIT 2",
            entry.conversationId,
            entry.id,
          );
          const maps = tx.allSync<{ business_id: string }>(
            "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND map_kind='oneshot' AND conversation_id=? LIMIT 2",
            projectPath,
            conversationId,
          );
          if (submissions.length !== 1 || maps.length !== 1)
            return sessionRefusal('native-source-update-axis-answer-origin-ambiguous');
          const submission: unknown = JSON.parse(submissions[0].record);
          if (!isPlainObject(submission) || typeof submission.requestId !== 'string')
            return sessionRefusal('native-source-update-axis-input-unavailable');
          const task: unknown = JSON.parse(
            tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', entry.byTaskId)
              ?.record ?? 'null',
          );
          qualifyNativeOriginalAnswer({
            conversationId,
            originalRequestId: submission.requestId,
            submission,
            answer: entry,
            task,
          });
          const child = exactOperationBindingInTx(
            context,
            tx,
            {
              projectPath,
              sessionId: maps[0].business_id,
              originalRequestId: submission.requestId,
            },
            false,
          );
          if (child.conversationId !== conversationId)
            return sessionRefusal('native-source-update-axis-answer-origin-mismatch');
          const message =
            Array.isArray(entry.model) && entry.model.length === 1 ? entry.model[0] : undefined;
          if (!isPlainObject(message) || message.stopReason !== 'stop')
            return sessionRefusal('native-source-update-axis-answer-incomplete');
          return {
            stepId: step.id,
            invocationKey: step.invocationKey,
            conversationId,
            nativeEntryId: answer.entryId,
            inputSha256: step.inputSha256,
            systemSha256: step.systemSha256,
            outputSha256: createHash('sha256').update(answer.raw).digest('hex'),
          };
        }),
      };
      const usage = readers.projectOperationUsageInTx(context, tx, [operation]);
      return { completion, usage, storage };
    });
  const snapshot = takeFinalSnapshot();
  const expected = nativeSourceHash(snapshot);
  const assertCurrent = () => {
    if (
      nativeSourceHash(snapshot) !== expected ||
      nativeSourceHash(takeFinalSnapshot()) !== expected
    )
      return sessionRefusal('native-source-update-axis-native-facts-changed');
  };
  captureFinalRead?.(assertCurrent, snapshot.usage);
  return snapshot.completion;
}

export function readNativeArcOwnerSourcesInTx(
  tx: BetterSqliteTransactionContext,
  input: {
    operation: PiNativeOperationRef;
    conversationId: string;
    requestId: string;
    sessionId: string;
  },
  actor: string,
) {
  const readers = createNativeOwnerReadSelectors(input.operation.projectPath, actor);
  const context = createDetachedOwnerReadContext(input.operation.projectPath, actor, readers);
  const row = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    input.conversationId,
    input.requestId,
  );
  const controls = JSON.parse(
    JSON.parse(row?.binding_json ?? 'null')?.authority?.revisions?.[TURN_CONTROLS_REVISION] ??
      'null',
  ) as NativeTurnControls;
  const child = readers.readOneShotOriginInTx(context, tx, {
    sessionId: input.sessionId,
    originalRequestId: input.requestId,
    expectedConversationId: input.conversationId,
    modelRef: controls.modelRef,
    fallbacks: controls.fallbacks,
    thinkingLevel: originalThinkingControl(controls),
    generation: controls.generation ?? undefined,
    maxOutputTokens: controls.outputCapTokens,
  });
  const original = readers.exactOperationBindingInTx(context, tx, input.operation, 'history');
  if (!sameRunBudgetBindingBlock(original.block, child.block))
    return sessionRefusal('native-arc-original-domain-mismatch');
  const receipts = readers.readOperationSourceReceiptsInTx(
    context,
    tx,
    input.operation,
    original.revisions,
  );
  assertNativeChapterSourceReceiptsCurrent(
    input.operation.projectPath,
    original.revisions,
    receipts,
  );
  return original;
}

/** Same genuine configured operation, owner, ancestry and source readers as the
 * Host itself; the dedicated Atlas origin is required before any result use. */
export function readNativeAtlasOwnerSourcesInTx(
  tx: BetterSqliteTransactionContext,
  input: {
    operation: PiNativeOperationRef;
    conversationId: string;
    requestId: string;
    sessionId: string;
  },
  actor: string,
  work: AtlasReadWork,
) {
  const readers = createNativeOwnerReadSelectors(input.operation.projectPath, actor),
    context = createDetachedOwnerReadContext(input.operation.projectPath, actor, readers);
  const row = work.read(() =>
    tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      input.conversationId,
      input.requestId,
    ),
  );
  const binding = JSON.parse(row?.binding_json ?? 'null'),
    controls = JSON.parse(
      binding?.authority?.revisions?.[TURN_CONTROLS_REVISION] ?? 'null',
    ) as NativeTurnControls;
  if (binding?.authority?.role !== 'atlas-sync-review-agent')
    return sessionRefusal('native-atlas-sync-owner-role');
  work.charge('sourceReads');
  const child = readers.readOneShotOriginInTx(context, tx, {
    sessionId: input.sessionId,
    originalRequestId: input.requestId,
    expectedConversationId: input.conversationId,
    modelRef: controls.modelRef,
    fallbacks: controls.fallbacks,
    thinkingLevel: originalThinkingControl(controls),
    generation: controls.generation ?? undefined,
    maxOutputTokens: controls.outputCapTokens,
  });
  work.charge('sourceReads');
  const original = readers.exactOperationBindingInTx(context, tx, input.operation, 'history');
  const role = original.snapshot.roles['atlas-sync-review-agent'];
  if (
    !role ||
    role.enabledByTool !== 'atlas_sync_review' ||
    role.permissionMode !== 'readonly' ||
    !role.toolCandidates?.some((tool) => isChapterReadToolId(tool.id)) ||
    !role.toolCandidates.every((tool) => isBoundedReadonlyToolId(tool.id)) ||
    !sameRunBudgetBindingBlock(original.block, child.block)
  )
    return sessionRefusal('native-atlas-sync-original-domain-or-role');
  work.charge('sourceReads');
  const receipts = readers.readOperationSourceReceiptsInTx(
    context,
    tx,
    input.operation,
    original.revisions,
  );
  for (const _receipt of receipts) work.charge('sourceReads');
  assertNativeChapterSourceReceiptsCurrent(
    input.operation.projectPath,
    original.revisions,
    receipts,
  );
  return original;
}
registerDbRuntimePorts({
  mentionQualificationNative: {
    readNativeChapterAcceptedInputDetached: readNativeChapterAcceptedInputDetached as never,
  },
});
registerNativeDialoguePorts({
  readNativeChapterAcceptedInputDetached: readNativeChapterAcceptedInputDetached as never,
  readNativeSourceUpdateOperationUsageDetached:
    readNativeSourceUpdateOperationUsageDetached as never,
  readNativeSourceUpdateAxisCompletionsDetached:
    readNativeSourceUpdateAxisCompletionsDetached as never,
});
