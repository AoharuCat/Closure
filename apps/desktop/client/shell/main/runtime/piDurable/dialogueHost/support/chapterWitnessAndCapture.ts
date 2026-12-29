import { captureNativeChapterContinuationWitness } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterAuthorContinuation';
import {
  isAdmittedM2ReadonlyLoopRole,
  isStrictOneShotRole,
  isZeroToolIsolatedRole,
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '../../nativeOperationTool';
import {
  captureChapterPreparedOrigin,
  qualifyNativeChapterToolProducer,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterPreparedOrigin';
import {
  LIVE_TOOL_ORIGIN_SCAN_LIMIT,
  parseNativeLiveToolOccurrence,
  qualifyNativeAcceptedToolProducer,
  readNativeWorkbenchToolInputOrigin,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { ProjectHostState } from '../types/internalHostState';
import { sessionRefusal } from '../types/ownerGuards';
import type {
  PiAuthorityBinding,
  PiNativeLiveToolOccurrence,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { ChapterExecutionOrigin, SupportState } from './supportState';

function hasWorkbenchGenerationAttemptInTx(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  taskId: string,
  assistant: unknown,
): boolean {
  const rows = tx.allSync<{ outcome_json: string | null }>(
    "SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND task_id=? AND phase='generation' LIMIT 129",
    conversationId,
    taskId,
  );
  if (rows.length > 128) return sessionRefusal('native-chapter-author-attempt-window');
  const message =
    isPlainObject(assistant) && Array.isArray(assistant.model) && isPlainObject(assistant.model[0])
      ? assistant.model[0]
      : undefined;
  const externalDiagnostics = Array.isArray(message?.diagnostics)
    ? message.diagnostics.filter(
        (value) => isPlainObject(value) && value.type === 'closure.external-usage',
      )
    : [];
  const allRows = [...rows];
  for (const diagnostic of externalDiagnostics) {
    const details = isPlainObject(diagnostic.details) ? diagnostic.details : undefined;
    const externalAttemptId =
      typeof details?.invocationAttemptId === 'string'
        ? details.invocationAttemptId
        : typeof details?.externalAttemptId === 'string'
          ? details.externalAttemptId
          : undefined;
    if (externalAttemptId) {
      const extRow = tx.getSync<{ outcome_json: string | null }>(
        "SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND attempt_id=? AND phase='generation'",
        conversationId,
        externalAttemptId,
      );
      if (extRow) allRows.push(extRow);
    }
  }
  return allRows.some((row) => {
    const facts: unknown = JSON.parse(row.outcome_json ?? 'null');
    return isPlainObject(facts) && facts.workbenchInputOrigin !== undefined;
  });
}

export function createChapterWitnessAndCapture(kernel: HostKernel, state: SupportState) {
  const {
    actor,
    exactOperationBindingInTx,
    projectPath,
    readNativeAuthorityChainInTx,
    readOneShotOriginInTx,
  } = kernel;
  const { chapterAuthorScopes, chapterRecord } = state;
  const chapterAuthorBinding = (tx: BetterSqliteTransactionContext, ref: PiNativeOperationRef) => {
    if (ref.projectPath !== projectPath || !ref.sessionId || !ref.originalRequestId)
      return sessionRefusal('native-chapter-author-scope-mismatch');
    const maps = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
      projectPath,
      ref.sessionId,
    );
    const row =
      maps.length === 1
        ? tx.getSync<{ binding_json: string }>(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
            maps[0].conversation_id,
            ref.originalRequestId,
          )
        : undefined;
    const binding = JSON.parse(row?.binding_json ?? 'null') as unknown;
    if (
      !isPlainObject(binding) ||
      binding.requestId !== ref.originalRequestId ||
      String(binding.conversationId) !== maps[0]?.conversation_id ||
      !isPlainObject(binding.authority) ||
      binding.authority.actor !== actor ||
      binding.authority.projectPath !== projectPath ||
      !isPlainObject(binding.authority.revisions)
    )
      return sessionRefusal('native-chapter-author-binding-unavailable');
    return {
      conversationId: maps[0].conversation_id,
      binding,
      authority: binding.authority,
      revisions: binding.authority.revisions,
    };
  };
  function chapterAuthorWitnessInTx(
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    sessionId: string,
    requestId: string,
  ) {
    const proof = [...chapterAuthorScopes]
      .reverse()
      .find(
        (value) =>
          value.parent.sessionId === sessionId && value.parent.originalRequestId === requestId,
      );
    if (!proof) return undefined;
    const old = chapterAuthorBinding(tx, proof.parent);
    const authorRef = { ...proof.parent, originalRequestId: proof.author.originalRequestId };
    const author = chapterAuthorBinding(tx, authorRef);
    if (
      author.conversationId !== proof.conversationId ||
      old.conversationId !== proof.conversationId ||
      proof.author.originalRequestId === requestId ||
      nativeSourceHash(old.binding) !== proof.originalBindingHash ||
      nativeSourceHash(author.binding) !== proof.authorBindingHash
    )
      return sessionRefusal('native-chapter-author-binding-mismatch');
    const occurrence = parseNativeLiveToolOccurrence(proof.author.toolOccurrence);
    if (
      occurrence.toolName !== 'write_chapter' ||
      !isPlainObject(proof.author.params) ||
      proof.author.params.episodeId !== proof.episodeId ||
      nativeSourceHash(proof.author.params) !== proof.paramsHash
    )
      return sessionRefusal('native-chapter-author-params-mismatch');
    const submission = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE id=?',
        proof.submissionId,
      )?.record ?? 'null',
    );
    const assistant = chapterRecord(tx, 'entries', Number(occurrence.sourceMessageId.slice(3)));
    const generation = chapterRecord(tx, 'tasks', proof.taskId);
    const tool = chapterRecord(tx, 'tasks', proof.toolTaskId);
    const base = {
      conversationId: proof.conversationId,
      originalRequestId: authorRef.originalRequestId,
      occurrence,
      submission,
      inputEntry: chapterRecord(tx, 'entries', proof.inputEntryId),
      assistant,
      generation,
    };
    const isLive =
      isPlainObject(tool) && isPlainObject(tool.state) && tool.state.status === 'running';
    if (isLive) {
      const checkpoint =
        isPlainObject(generation) && isPlainObject(generation.state)
          ? generation.state.checkpoint
          : undefined;
      const tools =
        isPlainObject(checkpoint) && Array.isArray(checkpoint.tools) ? checkpoint.tools : [];
      if (tools.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT)
        return sessionRefusal('native-chapter-author-tool-window');
      const producer = qualifyNativeChapterToolProducer(
        tx,
        {
          ...base,
          tools: tools.map((id) => chapterRecord(tx, 'tasks', Number(id))),
        },
        projectPath,
      );
      if (
        producer.taskId !== proof.taskId ||
        producer.toolTaskId !== proof.toolTaskId ||
        producer.submissionId !== proof.submissionId ||
        producer.paramsHash !== proof.paramsHash
      )
        return sessionRefusal('native-chapter-author-producer-mismatch');
    } else {
      const outcome =
        isPlainObject(tool) && isPlainObject(tool.state) ? tool.state.outcome : undefined;
      const result =
        isPlainObject(outcome) && isPlainObject(outcome.result)
          ? chapterRecord(tx, 'entries', Number(outcome.result.entryId))
          : undefined;
      const fallbackSixKey = {
        version: 1 as const,
        conversationId: Number(proof.conversationId),
        requestId: authorRef.originalRequestId,
        submissionId: proof.submissionId,
        inputEntryId: proof.inputEntryId,
        taskId: proof.taskId,
      };
      let preparedOrigin: unknown = captureChapterPreparedOrigin(generation, fallbackSixKey);
      if (
        preparedOrigin === fallbackSixKey &&
        hasWorkbenchGenerationAttemptInTx(tx, proof.conversationId, String(proof.taskId), assistant)
      ) {
        const wb = readNativeWorkbenchToolInputOrigin(tx, base, projectPath);
        preparedOrigin = {
          version: 1,
          kind: 'generic',
          conversationId: Number(proof.conversationId),
          taskId: proof.taskId,
          inputs: wb.inputs.map((item) => item.submissionId),
        };
      }
      qualifyNativeAcceptedToolProducer(
        {
          ...base,
          submissionId: proof.submissionId,
          inputEntryId: proof.inputEntryId,
          taskId: proof.taskId,
          toolTaskId: proof.toolTaskId,
          paramsHash: proof.paramsHash,
          callArgumentsHash: proof.paramsHash,
          tool,
          result,
          preparedOrigin,
        },
        { tx, projectPath },
      );
    }
    // This reads the new source independently. It cannot recurse into the old-source exception.
    const currentAuthor = exactOperationBindingInTx(
      host,
      tx,
      authorRef,
      false,
      isLive ? occurrence : undefined,
    );
    const original = parseNativeOperationSnapshot(old.revisions[OPERATION_REVISION]);
    if (
      nativeSourceHash(currentAuthor.snapshot.roles) !== nativeSourceHash(original.roles) ||
      currentAuthor.snapshot.authorPermissionMode !== original.authorPermissionMode
    )
      return sessionRefusal('native-chapter-author-assignment-changed');
    const current = readNativeAuthorityChainInTx(host, tx, old.conversationId, ['readonly'])[0];
    return captureNativeChapterContinuationWitness({
      conversationId: old.conversationId,
      requestId,
      frozen: old.authority as unknown as Omit<
        PiAuthorityBinding,
        'scope' | 'scopeId' | 'basisEpoch'
      >,
      current,
    });
  }
  const captureChapterExecution = (
    tx: BetterSqliteTransactionContext,
    parent: PiNativeOperationRef,
    occurrence: PiNativeLiveToolOccurrence,
    conversationId: string,
    child: ChapterExecutionOrigin['child'],
    oneShot: false | 'initial' | 'readonly-fallback' = false,
  ): string => {
    if (occurrence.toolName !== 'write_chapter')
      return sessionRefusal('native-chapter-checkpoint-origin-tool-unsupported');
    const submission = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(conversationId),
        parent.originalRequestId,
      )?.record ?? 'null',
    );
    const assistant = chapterRecord(tx, 'entries', Number(occurrence.sourceMessageId.slice(3)));
    if (!isPlainObject(submission) || !isPlainObject(assistant))
      return sessionRefusal('native-chapter-checkpoint-origin-records-unavailable');
    const generation = chapterRecord(tx, 'tasks', Number(assistant.byTaskId));
    const checkpoint =
      isPlainObject(generation) && isPlainObject(generation.state)
        ? generation.state.checkpoint
        : undefined;
    const tools =
      isPlainObject(checkpoint) && Array.isArray(checkpoint.tools) ? checkpoint.tools : [];
    if (tools.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT)
      return sessionRefusal('native-chapter-checkpoint-origin-window-unsupported');
    const producer = qualifyNativeChapterToolProducer(
      tx,
      {
        conversationId,
        originalRequestId: parent.originalRequestId,
        occurrence,
        submission,
        inputEntry: chapterRecord(tx, 'entries', Number(submission.entry)),
        assistant,
        generation,
        tools: tools.map((id) => chapterRecord(tx, 'tasks', Number(id))),
      },
      projectPath,
    );
    const parentBinding = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      conversationId,
      parent.originalRequestId,
    );
    if (!parentBinding || !producer.paramsHash)
      return sessionRefusal('native-chapter-checkpoint-origin-binding-unavailable');
    const executionKey = `chapter:${parent.sessionId}:leaf:${occurrence.sourceMessageId}:${occurrence.callIndex}:${occurrence.callId}`;
    if (child.invocationKey === executionKey) {
      if (child.role !== 'director' || child.attempt !== 1)
        return sessionRefusal('native-chapter-checkpoint-origin-director-mismatch');
    } else {
      // Parse the complete physical locator, then bind every component to the admitted producer.
      const shot = oneShot
        ? /^chain:(.+):node:([^:]+):revision:([1-9][0-9]*):node:([^:]+):([^:]+):revision:(0|[1-9][0-9]*)(?::arbitration)?$/.exec(
            child.invocationKey,
          )
        : null;
      if (shot) {
        // These are the actual model nodes and slots in createChapterChainNodes,
        // not a caller-provided node prefix. The live producer above remains required.
        const roles: Record<string, { agent: string; slot: string }> = {
          'brief-reviewer-node': { agent: 'brief-reviewer-agent', slot: 'plan-review' },
          'revision-optimizer-node': { agent: 'revision-optimizer-agent', slot: 'review-judge' },
          'draft-writer-agent': { agent: 'draft-writer-agent', slot: 'writer-draft' },
          'revision-guard-agent': { agent: 'revision-guard-agent', slot: 'revision-guard' },
          'multi-review-agent': { agent: 'multi-review-agent', slot: 'multi-review' },
          'completeness-verify-node': { agent: 'completeness-verify-agent', slot: 'multi-review' },
          'route-agent': { agent: 'route-agent', slot: 'route-judge' },
        };
        const role = roles[shot[2]];
        if (
          shot[1] !== executionKey ||
          shot[2] !== shot[4] ||
          !role ||
          role.agent !== shot[5] ||
          role.slot !== child.role ||
          child.attempt !== 1 ||
          !Number.isSafeInteger(Number(shot[3])) ||
          !Number.isSafeInteger(Number(shot[6])) ||
          (oneShot === 'initial' && (shot[3] !== '1' || shot[6] !== '0'))
        )
          return sessionRefusal('native-chapter-checkpoint-origin-oneshot-locator-mismatch');
        child = { ...child, nodeId: shot[2], nodeAttempt: Number(shot[3]) };
      } else {
        if (oneShot)
          return sessionRefusal('native-chapter-checkpoint-origin-oneshot-locator-mismatch');
        if (isStrictOneShotRole(child.role) || isZeroToolIsolatedRole(child.role))
          return sessionRefusal('native-chapter-checkpoint-origin-child-locator-mismatch');
        const physical =
          /^chain:(.+):node:([^:]+):revision:([1-9][0-9]*):(writer-draft|writer-selfcheck):child:([1-9][0-9]*)(?::turn:1)?$/.exec(
            child.invocationKey,
          );
        const consultation = physical
          ? null
          : /^chain:(.+):consultation:(chain-researcher|chain-council-member):([1-9][0-9]*)$/.exec(
              child.invocationKey,
            );
        const m2NodeLoop =
          physical || consultation
            ? null
            : /^chain:(.+):node:(brief-reviewer-node|revision-optimizer-node|multi-review-agent|completeness-verify-node):revision:([1-9][0-9]*):([^:]+):child:([1-9][0-9]*)(?::turn:1)?$/.exec(
                child.invocationKey,
              );
        const m2Dispatch =
          physical || consultation || m2NodeLoop
            ? null
            : /^dispatch:([^\s:][^:]{0,255})$/.exec(child.invocationKey);
        if (physical) {
          if (
            physical[1] !== executionKey ||
            !(
              physical[4] === 'writer-draft'
                ? ['writer-draft', 'writer-selfcheck']
                : ['writer-selfcheck']
            ).includes(child.role) ||
            child.attempt !== 1 ||
            !Number.isSafeInteger(Number(physical[3])) ||
            !Number.isSafeInteger(Number(physical[5]))
          )
            return sessionRefusal('native-chapter-checkpoint-origin-child-locator-mismatch');
          child = { ...child, nodeId: physical[2], nodeAttempt: Number(physical[3]) };
        } else if (consultation) {
          if (
            consultation[1] !== executionKey ||
            consultation[2] !== child.role ||
            child.attempt !== 1 ||
            !Number.isSafeInteger(Number(consultation[3]))
          )
            return sessionRefusal('native-chapter-checkpoint-origin-consultation-locator-mismatch');
        } else if (m2NodeLoop) {
          const nodeAllowedRoles: Readonly<Record<string, readonly string[]>> = {
            'brief-reviewer-node': ['plan-review', 'brief-reviewer-node', 'brief-reviewer-agent'],
            'revision-optimizer-node': [
              'review-judge',
              'dispatch',
              'revision-optimizer-node',
              'revision-optimizer-agent',
            ],
            'multi-review-agent': ['multi-review', 'multi-review-agent'],
            'completeness-verify-node': [
              'multi-review',
              'completeness-verify-node',
              'completeness-verify-agent',
            ],
          };
          const allowedForNode = nodeAllowedRoles[m2NodeLoop[2]];
          if (
            m2NodeLoop[1] !== executionKey ||
            !allowedForNode?.includes(m2NodeLoop[4]) ||
            child.role !== m2NodeLoop[4] ||
            child.attempt !== 1 ||
            !Number.isSafeInteger(Number(m2NodeLoop[3])) ||
            !Number.isSafeInteger(Number(m2NodeLoop[5]))
          ) {
            return sessionRefusal('native-chapter-checkpoint-origin-child-locator-mismatch');
          }
          child = { ...child, nodeId: m2NodeLoop[2], nodeAttempt: Number(m2NodeLoop[3]) };
        } else if (m2Dispatch) {
          const dispatchAllowed =
            isAdmittedM2ReadonlyLoopRole(child.role) || child.role === 'route-judge';
          if (!dispatchAllowed || child.attempt !== 1)
            return sessionRefusal('native-chapter-checkpoint-origin-child-locator-mismatch');
        } else {
          return sessionRefusal('native-chapter-checkpoint-origin-child-locator-mismatch');
        }
      }
    }
    const origin: ChapterExecutionOrigin = {
      version: 1,
      executionKey,
      parent: { ...parent },
      parentBindingHash: nativeSourceHash(JSON.parse(parentBinding.binding_json)),
      conversationId,
      occurrence: { ...occurrence },
      submissionId: producer.submissionId,
      inputEntryId: Number(submission.entry),
      taskId: producer.taskId,
      toolTaskId: producer.toolTaskId,
      paramsHash: producer.paramsHash,
      callArgumentsHash: producer.paramsHash,
      preparedOrigin: captureChapterPreparedOrigin(generation, {
        version: 1,
        conversationId: Number(conversationId),
        submissionId: producer.submissionId,
        requestId: parent.originalRequestId,
        inputEntryId: Number(submission.entry),
        taskId: producer.taskId,
      }),
      child,
    };
    return JSON.stringify(origin);
  };
  return { chapterAuthorBinding, chapterAuthorWitnessInTx, captureChapterExecution };
}
