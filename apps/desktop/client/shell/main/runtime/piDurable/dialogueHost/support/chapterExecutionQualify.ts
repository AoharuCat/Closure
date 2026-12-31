import {
  OPERATION_CALL_KEY_REVISION,
  OPERATION_ORIGIN_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '../../nativeOperationTool';
import {
  isValidChapterPreparedOrigin,
  qualifyNativeChapterToolProducer,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterPreparedOrigin';
import {
  LIVE_TOOL_ORIGIN_SCAN_LIMIT,
  qualifyNativeAcceptedToolProducer,
  qualifyNativeUncancelledChapterToolProducer,
  readNativeCancelledChapterOwner,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { type ConfiguredOrigin, sessionRefusal } from '../types/ownerGuards';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { ChapterExecutionOrigin, SupportState } from './supportState';
import type { createChapterReadonlyFallback } from './chapterReadonlyFallback';

export function createChapterExecutionQualify(
  kernel: HostKernel,
  state: SupportState,
  getReadReadonlyFallbackInTx: () => ReturnType<typeof createChapterReadonlyFallback>,
) {
  const { exactOperationBindingInTx, mutable, projectPath } = kernel;
  const {
    chapterCancellationWrites,
    chapterOperationKey,
    chapterExecutionRevision,
    chapterRecord,
  } = state;
  const readReadonlyFallbackInTx: ReturnType<typeof createChapterReadonlyFallback> = (...args) =>
    getReadReadonlyFallbackInTx()(...args);
  const qualifyChapterExecution = (
    tx: BetterSqliteTransactionContext,
    original: ReturnType<typeof exactOperationBindingInTx>,
    parentSessionId: string,
    cancellationOnly = false,
  ) => {
    const snapshot = original.snapshot;
    if (snapshot.rootKind !== 'child' && original.revisions[chapterExecutionRevision] === undefined)
      return { invocationKey: snapshot.rootInvocationKey };
    const parent = snapshot.parentOperation;
    const text = original.revisions[chapterExecutionRevision];
    if (
      !parent?.toolOccurrence ||
      parent.operation.sessionId !== parentSessionId ||
      typeof text !== 'string'
    )
      return sessionRefusal('native-chapter-checkpoint-origin-unavailable');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return sessionRefusal('native-chapter-checkpoint-origin-corrupt');
    }
    const positiveId = (id: unknown) =>
      typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
    const hash = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
    if (
      !isPlainObject(parsed) ||
      parsed.version !== 1 ||
      !isPlainObject(parsed.parent) ||
      !isPlainObject(parsed.occurrence) ||
      !isPlainObject(parsed.child) ||
      !isPlainObject(parsed.preparedOrigin) ||
      typeof parsed.executionKey !== 'string' ||
      !/^[1-9][0-9]*$/.test(String(parsed.conversationId)) ||
      !hash(parsed.parentBindingHash) ||
      !hash(parsed.paramsHash) ||
      !hash(parsed.callArgumentsHash) ||
      ![parsed.submissionId, parsed.inputEntryId, parsed.taskId, parsed.toolTaskId].every(
        positiveId,
      ) ||
      !positiveId(parsed.child.attempt) ||
      typeof parsed.child.invocationKey !== 'string' ||
      (parsed.child.nodeId === undefined) !== (parsed.child.nodeAttempt === undefined) ||
      (parsed.child.nodeId !== undefined &&
        (typeof parsed.child.nodeId !== 'string' ||
          !parsed.child.nodeId ||
          !positiveId(parsed.child.nodeAttempt))) ||
      typeof parsed.parent.originalRequestId !== 'string' ||
      !isValidChapterPreparedOrigin(parsed.preparedOrigin, {
        conversationId: Number(parsed.conversationId),
        submissionId: parsed.submissionId as number,
        requestId: parsed.parent.originalRequestId,
        inputEntryId: parsed.inputEntryId as number,
        taskId: parsed.taskId as number,
      })
    ) {
      return sessionRefusal('native-chapter-checkpoint-origin-corrupt');
    }
    const proof = parsed as unknown as ChapterExecutionOrigin;
    const storedOrigin = JSON.parse(
      original.revisions[OPERATION_ORIGIN_REVISION] ?? 'null',
    ) as ConfiguredOrigin;
    if (!isPlainObject(storedOrigin) || storedOrigin.kind !== 'operation')
      return sessionRefusal('native-chapter-checkpoint-origin-corrupt');
    const ordinaryOrigin = { ...storedOrigin };
    delete ordinaryOrigin.readonlyFallback;
    if (
      proof?.version !== 1 ||
      !proof.child ||
      proof.child.sessionId !== snapshot.sessionId ||
      proof.child.requestId !== snapshot.originalRequestId ||
      proof.child.invocationKey !== snapshot.rootInvocationKey ||
      proof.child.role !== snapshot.rootRole ||
      proof.child.attempt !== snapshot.rootAttempt ||
      snapshot.rootCallKey !== `${proof.child.invocationKey}#${proof.child.attempt}` ||
      original.revisions[OPERATION_CALL_KEY_REVISION] !== proof.child.invocationKey ||
      nativeSourceHash(proof.parent) !== nativeSourceHash(parent.operation) ||
      nativeSourceHash(proof.occurrence) !== nativeSourceHash(parent.toolOccurrence) ||
      nativeSourceHash(ordinaryOrigin) !== nativeSourceHash({ kind: 'operation', ...parent })
    )
      return sessionRefusal('native-chapter-checkpoint-origin-child-mismatch');
    const maps = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
      projectPath,
      proof.parent.sessionId,
    );
    const childMap = tx.getSync<{ parent_business_id: string }>(
      'SELECT parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind=?',
      projectPath,
      snapshot.sessionId,
      snapshot.rootKind === 'child' ? 'child' : 'oneshot',
    );
    const parentBinding =
      maps.length === 1
        ? tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            maps[0].conversation_id,
            proof.parent.originalRequestId,
          )
        : undefined;
    if (
      !parentBinding ||
      maps[0].conversation_id !== proof.conversationId ||
      childMap?.parent_business_id !== proof.parent.sessionId ||
      nativeSourceHash(JSON.parse(parentBinding.binding_json)) !== proof.parentBindingHash
    )
      return sessionRefusal('native-chapter-checkpoint-origin-parent-mismatch');
    const derived = `chapter:${proof.parent.sessionId}:leaf:${parent.toolOccurrence.sourceMessageId}:${parent.toolOccurrence.callIndex}:${parent.toolOccurrence.callId}`;
    if (proof.executionKey !== derived)
      return sessionRefusal('native-chapter-checkpoint-origin-execution-mismatch');
    const submission = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE id=?',
        proof.submissionId,
      )?.record ?? 'null',
    );
    const assistant = chapterRecord(
      tx,
      'entries',
      Number(parent.toolOccurrence.sourceMessageId.slice(3)),
    );
    const generation = chapterRecord(tx, 'tasks', proof.taskId);
    const tool = chapterRecord(tx, 'tasks', proof.toolTaskId);
    let cancelledOwner: true | undefined;
    let acceptedOwner: true | undefined;
    if (
      cancellationOnly &&
      isPlainObject(tool) &&
      isPlainObject(tool.state) &&
      tool.state.status === 'terminal' &&
      isPlainObject(tool.state.outcome) &&
      tool.state.outcome.status === 'aborted'
    ) {
      readNativeCancelledChapterOwner(
        {
          ...proof,
          originalRequestId: proof.parent.originalRequestId,
          occurrence: proof.occurrence,
          submission,
          inputEntry: chapterRecord(tx, 'entries', proof.inputEntryId),
          assistant,
          generation,
          tool,
          result: undefined,
        },
        false,
        { tx, projectPath, allowCancelled: true },
      );
      cancelledOwner = true;
    } else if (
      cancellationOnly &&
      chapterCancellationWrites.get(
        chapterOperationKey({
          projectPath,
          sessionId: original.snapshot.sessionId,
          originalRequestId: original.snapshot.originalRequestId,
        }),
      ) !== undefined &&
      isPlainObject(tool) &&
      tool.abortRequested === true &&
      isPlainObject(tool.state) &&
      tool.state.status === 'running'
    ) {
      readNativeCancelledChapterOwner(
        {
          ...proof,
          originalRequestId: proof.parent.originalRequestId,
          occurrence: proof.occurrence,
          submission,
          inputEntry: chapterRecord(tx, 'entries', proof.inputEntryId),
          assistant,
          generation,
          tool,
          result: undefined,
        },
        true,
        { tx, projectPath, allowCancelled: true },
      );
    } else if (
      isPlainObject(tool) &&
      isPlainObject(tool.state) &&
      tool.state.status === 'running'
    ) {
      const checkpoint =
        isPlainObject(generation) && isPlainObject(generation.state)
          ? generation.state.checkpoint
          : undefined;
      const ids =
        isPlainObject(checkpoint) && Array.isArray(checkpoint.tools) ? checkpoint.tools : [];
      if (ids.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT)
        return sessionRefusal('native-chapter-checkpoint-origin-window-unsupported');
      const live = qualifyNativeChapterToolProducer(
        tx,
        {
          conversationId: proof.conversationId,
          originalRequestId: proof.parent.originalRequestId,
          occurrence: proof.occurrence,
          submission,
          inputEntry: chapterRecord(tx, 'entries', proof.inputEntryId),
          assistant,
          generation,
          tools: ids.map((id) => chapterRecord(tx, 'tasks', Number(id))),
        },
        projectPath,
      );
      if (
        live.submissionId !== proof.submissionId ||
        live.taskId !== proof.taskId ||
        live.toolTaskId !== proof.toolTaskId ||
        live.paramsHash !== proof.paramsHash ||
        live.paramsHash !== proof.callArgumentsHash
      )
        return sessionRefusal('native-chapter-checkpoint-origin-live-mismatch');
    } else {
      const outcome =
        isPlainObject(tool) && isPlainObject(tool.state) ? tool.state.outcome : undefined;
      const result =
        isPlainObject(outcome) && isPlainObject(outcome.result)
          ? chapterRecord(tx, 'entries', Number(outcome.result.entryId))
          : undefined;
      const isCompletedSuccess =
        isPlainObject(outcome) &&
        outcome.status === 'completed' &&
        isPlainObject(result) &&
        Array.isArray(result.model) &&
        isPlainObject(result.model[0]) &&
        result.model[0].isError === false;
      if (cancellationOnly || isCompletedSuccess) {
        qualifyNativeAcceptedToolProducer(
          {
            ...proof,
            originalRequestId: proof.parent.originalRequestId,
            occurrence: proof.occurrence,
            submission,
            inputEntry: chapterRecord(tx, 'entries', proof.inputEntryId),
            assistant,
            generation,
            tool,
            result,
          },
          {
            tx,
            projectPath,
            ...(cancellationOnly ? { cancelling: true, allowCancelled: true } : {}),
          },
        );
        if (
          isPlainObject(generation) &&
          isPlainObject(generation.state) &&
          generation.state.status === 'terminal'
        )
          acceptedOwner = true;
      } else {
        qualifyNativeUncancelledChapterToolProducer(
          {
            ...proof,
            originalRequestId: proof.parent.originalRequestId,
            occurrence: proof.occurrence,
            submission,
            inputEntry: chapterRecord(tx, 'entries', proof.inputEntryId),
            assistant,
            generation,
            tool,
            result,
          },
          { tx, projectPath },
        );
      }
    }
    if (storedOrigin.readonlyFallback) {
      if (!mutable.state || mutable.state.closed)
        return sessionRefusal('native-writer-readonly-fallback-host-unavailable');
      const source = storedOrigin.readonlyFallback;
      const captured = readReadonlyFallbackInTx(
        mutable.state,
        tx,
        source.failed,
        source.target,
        snapshot,
        true,
      );
      if (nativeSourceHash(captured.facts) !== nativeSourceHash(source.facts))
        return sessionRefusal('native-writer-readonly-fallback-proof-changed');
    }
    return {
      invocationKey: proof.executionKey,
      ...(cancelledOwner ? { cancelledOwner } : {}),
      ...(acceptedOwner ? { acceptedOwner } : {}),
      ...(proof.child.nodeId === undefined
        ? {}
        : { node: { id: proof.child.nodeId, attempt: proof.child.nodeAttempt! } }),
    };
  };
  return qualifyChapterExecution;
}
