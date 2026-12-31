import {
  createNativeChapterSourceValidator,
  nativeConsumedFileStateSchema,
} from '../../../nativeChapterSourceReceipt';
import { nativeSourceHash } from '../../nativeOperationTool';
import { qualifyNativeOriginalAnswer } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { ProjectHostState } from '../types/internalHostState';
import { sessionRefusal } from '../types/ownerGuards';
import type { PiNativeOperationRef } from '@closure/shared-contracts';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';

export function createCompletedRootReadWitness(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
) {
  const {
    completedRootReadPurpose,
    exactOperationBindingInTx,
    projectPath,
    readNativeAuthorityChainInTx,
    readOperationSourceReceiptsInTx,
  } = kernel;
  const { chapterRecord } = enhanced;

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

  return { completedRootReadWitnessInTx, validateCompletedRootRead };
}
