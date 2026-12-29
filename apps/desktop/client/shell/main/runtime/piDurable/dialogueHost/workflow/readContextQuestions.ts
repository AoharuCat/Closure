import {
  assertNativeChapterSourceReceiptsCurrent,
  createNativeChapterSourceValidator,
} from '../../../nativeChapterSourceReceipt';
import { assertNativeManualChapterCurrentInTx } from '../../nativeManualChapterAction';
import {
  currentNativeToolOccurrence,
  currentNativeToolSourceGuard,
  NATIVE_TOOL_PRODUCER_REVISION,
  nativeSourceHash,
  parseNativeToolProducer,
} from '../../nativeOperationTool';
import { PREPARATION_ORIGIN_MEMO } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import {
  readRecoveredAuthorQuestion,
  RECOVERED_QUESTION_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeRecoveredQuestion';
import { createReadContextQuestions } from '@closure/pi-runtime-host/runtime/piDurable/readContextQuestions';
import { readQualifiedReadContextFacts as readReadContextProjectFacts } from '@closure/pi-runtime-host/runtime/piDurable/readQualifiedReadContextFacts';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  type NativeTurnControls,
  originalThinkingControl,
  type ReadContextSourceValidationScope,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import { sessionRefusal } from '../types/ownerGuards';
import type { ConversationId } from '@earendil-works/pi-durable';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { createCompletedRootReadWitness } from './completedRootReadWitness';
import type { createQuestionOperationBinding } from './questionOperationBinding';
import {
  buildCharacterDisplayNameMap,
  formatAvailableCharacterCardsHint,
  loadCharacterCardDirectoryForQuestionInput,
  loadProjectCharacterCardDirectory,
  normalizeReadContextQuestionInput,
  resolveNormalizedCaptureParamsHash,
} from './readContextCharacterAlias';

export function createHostReadContextQuestions(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
  deps: {
    completedRootReadWitnessInTx: ReturnType<
      typeof createCompletedRootReadWitness
    >['completedRootReadWitnessInTx'];
    validateCompletedRootRead: ReturnType<
      typeof createCompletedRootReadWitness
    >['validateCompletedRootRead'];
    readQuestionOperationBindingInTx: ReturnType<
      typeof createQuestionOperationBinding
    >['readQuestionOperationBindingInTx'];
  },
) {
  const {
    actor,
    chapterParentSourceGuards,
    completedRootReadPurpose,
    ensureHost,
    exactOperationBindingInTx,
    late,
    mutable,
    options,
    projectPath,
    readContextSourceValidationScope,
    readNativeAuthorityChainInTx,
    readOneShotOriginInTx,
    readOperationSourceReceiptsInTx,
    sourceValidators,
  } = kernel;
  const { captureOriginalRequestBookend, chapterRecord } = enhanced;
  const {
    completedRootReadWitnessInTx,
    validateCompletedRootRead,
    readQuestionOperationBindingInTx,
  } = deps;
  const readContextQuestions = createReadContextQuestions({
    projectPath,
    facts: () => readReadContextProjectFacts(projectPath),
    characterDisplayNames: ({ sessionId, episodeIds, chapterId }) => {
      const uniqueEpisodes = [...new Set(episodeIds.filter(Boolean))];
      const cards = loadProjectCharacterCardDirectory(projectPath, {
        sessionId,
        ...(uniqueEpisodes.length === 1 ? { targetEpisodeId: uniqueEpisodes[0] } : {}),
        ...(chapterId ? { targetChapterId: chapterId } : {}),
      });
      return buildCharacterDisplayNameMap(cards);
    },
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
        nativeAuthorParamsHash: resolveNormalizedCaptureParamsHash(
          tx,
          chapterRecord,
          input,
          projectPath,
        ),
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
      const rootEntry =
        occurrence &&
        original.liveProducer?.workbenchInputs?.length &&
        entry.kind === 'closure.workbench-input' &&
        typeof submission?.entry === 'number' &&
        Number(inputId) !== submission.entry
          ? chapterRecord(tx, 'entries', submission.entry)
          : undefined;
      const workbenchSupplementRootEntryId =
        isPlainObject(rootEntry) && rootEntry.kind === 'pi.user'
          ? String(submission.entry)
          : undefined;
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
        ...(workbenchSupplementRootEntryId !== undefined ? { workbenchSupplementRootEntryId } : {}),
        ancestors: original.lineage,
        recovery,
        ancestorOccurrences: original.ancestorOccurrences,
      };
    },
  });
  return {
    ...readContextQuestions,
    async publish(input: Parameters<typeof readContextQuestions.publish>[0]) {
      const cards = loadCharacterCardDirectoryForQuestionInput(projectPath, input);
      const normalized = normalizeReadContextQuestionInput(input, cards);
      try {
        return await readContextQuestions.publish(normalized);
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.startsWith('read-context-character-subject-unstable:') &&
          !error.message.includes('available character cards:')
        ) {
          throw new Error(
            `${error.message}; available character cards: ${formatAvailableCharacterCardsHint(cards)}`,
            { cause: error },
          );
        }
        throw error;
      }
    },
  };
}
