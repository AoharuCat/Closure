import type { Json, NativeAuthorToolSourceRef } from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from '../piDurable/sqliteAdapter';
import {
  hasReadableNativeSessionPermission,
  type NativeSessionPresentationWitness,
} from '../piDurable/nativeSessionPresentationWitness';
import { isPlainObject } from '../piDurable/runBudget';
import { parseNativeLiveToolOccurrence } from '../piDurable/nativeOriginalRequestWitness';
import { OPERATION_ORIGIN_REVISION, OPERATION_REVISION } from '../piDurable/nativeOperation';
import { PREPARATION_ORIGIN_MEMO } from '../piDurable/nativePreparationWitness';
import { canonicalJsonHash } from '../../core/storeRuntimeCore';
import { nativeEnvelopeHash } from './nativeToolProposal';

export type AuthorPresentationReader = Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>;
type ObjectRecord = Record<string, unknown>;
type Range = Extract<NativeSessionPresentationWitness, { status: 'accepted' }>;
const fail = (reason: string): never => {
  throw new Error(`native-author-presentation-${reason}`);
};
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const object = (value: unknown, reason: string): ObjectRecord =>
  isPlainObject(value) ? value : fail(reason);
export function parsePresentationJson<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fail('record-corrupt');
  }
}
function record(
  tx: AuthorPresentationReader,
  table: 'entries' | 'tasks' | 'submissions',
  id: number,
  conversationId: string,
): ObjectRecord {
  if (!positive(id)) return fail('locator-invalid');
  const row = tx.getSync<{ record: string; conversation_id: number }>(
    `SELECT record,conversation_id FROM ${table} WHERE id=?`,
    id,
  );
  const value = object(row ? parsePresentationJson(row.record) : undefined, 'record-unavailable');
  if (
    value.id !== id ||
    String(value.conversationId) !== conversationId ||
    String(row?.conversation_id) !== conversationId
  )
    return fail('record-identity-mismatch');
  return value;
}
function binding(
  tx: AuthorPresentationReader,
  input: { projectPath: string; actor: string },
  conversationId: string,
  requestId: string,
): ObjectRecord {
  const row = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    conversationId,
    requestId,
  );
  const value = object(
    row ? parsePresentationJson(row.binding_json) : undefined,
    'original-binding-unavailable',
  );
  const authority = object(value.authority, 'original-authority-invalid');
  if (
    String(value.conversationId) !== conversationId ||
    value.requestId !== requestId ||
    authority.actor !== input.actor ||
    authority.projectPath !== input.projectPath ||
    !positive(authority.inputRevision) ||
    !Number.isSafeInteger(authority.cancelGeneration) ||
    (authority.cancelGeneration as number) < 0 ||
    !Array.isArray(authority.permissions) ||
    !authority.permissions.every((permission) => typeof permission === 'string') ||
    !hasReadableNativeSessionPermission(authority.permissions) ||
    !isPlainObject(authority.revisions)
  )
    return fail('original-identity-mismatch');
  return value;
}
function mapping(tx: AuthorPresentationReader, projectPath: string, conversationId: string) {
  const rows = tx.allSync<{ business_id: string; parent_business_id: string | null }>(
    "SELECT business_id,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('session','child','oneshot') LIMIT 2",
    projectPath,
    conversationId,
  );
  if (rows.length !== 1) return fail('producer-map-unavailable');
  return rows[0];
}
function originalInput(tx: AuthorPresentationReader, conversationId: string, requestId: string) {
  const rows = tx.allSync<{ id: number }>(
    'SELECT id FROM submissions WHERE conversation_id=? AND request_id=? LIMIT 2',
    Number(conversationId),
    requestId,
  );
  if (rows.length !== 1) return fail('original-submission-unavailable');
  const submission = record(tx, 'submissions', rows[0].id, conversationId);
  if (
    submission.type !== 'input' ||
    submission.requestId !== requestId ||
    !positive(submission.entry)
  )
    return fail('original-submission-invalid');
  const entry = record(tx, 'entries', submission.entry, conversationId);
  const message = Array.isArray(entry.model) ? entry.model[0] : undefined;
  if (entry.kind !== 'pi.user' || !isPlainObject(message) || message.role !== 'user')
    return fail('original-input-invalid');
  return { submission, entry };
}
function checkCall(assistant: ObjectRecord, occurrence: NativeAuthorToolSourceRef['occurrence']) {
  const message =
    Array.isArray(assistant.model) && assistant.model.length === 1 ? assistant.model[0] : undefined;
  if (
    assistant.kind !== 'pi.assistant' ||
    !positive(assistant.byTaskId) ||
    !isPlainObject(message) ||
    message.role !== 'assistant' ||
    !Array.isArray(message.content) ||
    message.content.length > 256
  )
    return fail('assistant-invalid');
  const calls = message.content.filter((part) => isPlainObject(part) && part.type === 'toolCall');
  const call = calls[occurrence.callIndex];
  if (
    !calls.length ||
    calls.length > 128 ||
    new Set(calls.map((part) => (isPlainObject(part) ? part.id : undefined))).size !==
      calls.length ||
    !isPlainObject(call) ||
    call.id !== occurrence.callId ||
    call.name !== occurrence.toolName ||
    !isPlainObject(call.arguments)
  )
    return fail('call-mismatch');
  return call;
}
function currentSourceFinding(
  tx: AuthorPresentationReader,
  input: { actor: string; projectPath: string },
  conversationId: string,
  frozen: ObjectRecord,
): string | undefined {
  const row = tx.getSync<{
    actor: string;
    project_path: string;
    input_revision: number;
    cancel_generation: number;
    permissions_json: string;
    role: string | null;
    model_json: string | null;
  }>(
    "SELECT actor,project_path,input_revision,cancel_generation,permissions_json,role,model_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
    conversationId,
  );
  if (!row || row.actor !== input.actor || row.project_path !== input.projectPath)
    return fail('source-identity-unavailable');
  const permissions = parsePresentationJson<unknown>(row.permissions_json);
  if (
    !Array.isArray(permissions) ||
    !permissions.every((permission) => typeof permission === 'string') ||
    !hasReadableNativeSessionPermission(permissions)
  )
    return fail('source-read-denied');
  const authority = object(frozen.authority, 'original-authority-invalid');
  if (
    (authority.role !== undefined && typeof authority.role !== 'string') ||
    (row.role !== null && typeof row.role !== 'string')
  )
    return fail('source-role-invalid');
  const currentRole = row.role === null ? undefined : row.role;
  if (row.cancel_generation !== authority.cancelGeneration) return 'native-author-source-cancelled';
  const model = object(authority.model, 'original-model-invalid');
  const current =
    row.model_json === null ? undefined : parsePresentationJson<unknown>(row.model_json);
  const assignment = (provider: string) =>
    provider.replace(/::bg(?=::|$)/g, '').replace(/::cap[0-9a-f]{8}(?=::|$)/g, '');
  if (typeof model.provider !== 'string' || typeof model.modelId !== 'string')
    return fail('original-model-invalid');
  if (
    currentRole !== authority.role ||
    !isPlainObject(current) ||
    current.modelId !== model.modelId ||
    typeof current.provider !== 'string' ||
    assignment(current.provider) !== assignment(model.provider)
  )
    return 'native-author-current-assignment-mismatch';
  return row.input_revision !== authority.inputRevision
    ? 'native-author-source-input-stale'
    : undefined;
}

/** Exact immutable publication proof only. Cancellation is a display finding, never restored authority. */
export function readAuthorPresentationSource(
  tx: AuthorPresentationReader,
  input: { projectPath: string; actor: string; sessionId: string },
  witness: Range,
  source: NativeAuthorToolSourceRef,
  publication: { proposalId: string; version: number; manifestHash: string },
): { visible: boolean; uncommitted?: true; findings: string[] } {
  if (
    source.projectPath !== input.projectPath ||
    !/^[1-9][0-9]*$/.test(source.conversationId) ||
    ['originalBindingHash', 'paramsHash', 'callArgumentsHash', 'resultHash'].some(
      (key) => !/^[0-9a-f]{64}$/.test(source[key as 'resultHash']),
    )
  )
    return fail('source-invalid');
  const ownMap = mapping(tx, input.projectPath, source.conversationId);
  if (ownMap.business_id !== source.producerSessionId) return fail('producer-identity-mismatch');
  const frozen = binding(tx, input, source.conversationId, source.originalRequestId);
  if (canonicalJsonHash(frozen as Json) !== source.originalBindingHash)
    return fail('original-binding-mismatch');
  const { submission, entry } = originalInput(tx, source.conversationId, source.originalRequestId);
  if (submission.id !== source.submissionId || entry.id !== source.inputEntryId)
    return fail('original-input-mismatch');
  const occurrence = parseNativeLiveToolOccurrence(source.occurrence);
  const assistant = record(
    tx,
    'entries',
    Number(occurrence.sourceMessageId.slice(3)),
    source.conversationId,
  );
  const call = checkCall(assistant, occurrence);
  if (
    assistant.byTaskId !== source.taskId ||
    canonicalJsonHash(call.arguments as Json) !== source.callArgumentsHash
  )
    return fail('call-arguments-mismatch');
  const generation = record(tx, 'tasks', source.taskId, source.conversationId);
  if (generation.kind !== 'pi.generation' || !isPlainObject(generation.state))
    return fail('generation-invalid');
  if (Number(assistant.id) <= source.inputEntryId) return fail('original-order-invalid');
  if (generation.state.status === 'terminal') {
    const outcome = object(generation.state.outcome, 'generation-outcome-invalid');
    if (!['completed', 'failed', 'aborted'].includes(String(outcome.status)))
      return fail('generation-outcome-invalid');
    if (
      outcome.status === 'completed' &&
      object(outcome.result, 'generation-result-invalid').entryId !== assistant.id
    )
      return fail('generation-result-mismatch');
  } else {
    // The scheduler reserves a satisfied tools join as running before afterTools
    // finishes. Its already committed publication keeps the same exact round.
    // This is display proof only; accepted-tool execution admission stays separate.
    const checkpoint = generation.state.checkpoint;
    if (
      !['waiting', 'running'].includes(String(generation.state.status)) ||
      !isPlainObject(checkpoint) ||
      checkpoint.phase !== 'tools' ||
      checkpoint.assistant !== assistant.id ||
      !Array.isArray(checkpoint.tools) ||
      !checkpoint.tools.length ||
      checkpoint.tools.length > 128 ||
      !checkpoint.tools.every(positive) ||
      new Set(checkpoint.tools).size !== checkpoint.tools.length ||
      !checkpoint.tools.includes(source.toolTaskId)
    )
      return fail('generation-tool-unavailable');
  }
  const memo = source.preparedOrigin;
  if (
    !isPlainObject(memo) ||
    Object.keys(memo).length !== 6 ||
    memo.version !== 1 ||
    memo.conversationId !== Number(source.conversationId) ||
    memo.taskId !== source.taskId ||
    memo.submissionId !== source.submissionId ||
    memo.inputEntryId !== source.inputEntryId ||
    memo.requestId !== source.originalRequestId
  )
    return fail('prepared-origin-mismatch');
  const liveMemo = isPlainObject(generation.memos)
    ? generation.memos[PREPARATION_ORIGIN_MEMO]
    : undefined;
  if (
    liveMemo !== undefined
      ? canonicalJsonHash(liveMemo as Json) !== canonicalJsonHash(memo as unknown as Json)
      : generation.state.status !== 'terminal'
  )
    return fail('prepared-origin-unavailable');
  const tool = record(tx, 'tasks', source.toolTaskId, source.conversationId);
  const toolInput = object(tool.input, 'tool-input-invalid');
  const toolState = object(tool.state, 'tool-state-invalid');
  if (
    tool.kind !== 'pi.tool' ||
    tool.owner !== source.taskId ||
    toolInput.assistant !== assistant.id ||
    toolInput.callId !== occurrence.callId
  )
    return fail('tool-owner-mismatch');
  if (toolState.status !== 'terminal') return { visible: false, uncommitted: true, findings: [] };
  const toolOutcome = object(toolState.outcome, 'tool-outcome-invalid');
  if (toolOutcome.status === 'failed' || toolOutcome.status === 'aborted') {
    if (
      tx.getSync(
        "SELECT id FROM entries WHERE conversation_id=? AND json_extract(record,'$.byTaskId')=? AND json_type(record,'$.model[0].details.authorProposal') IS NOT NULL LIMIT 1",
        Number(source.conversationId),
        source.toolTaskId,
      )
    )
      return fail('publication-task-not-completed');
    return { visible: false, uncommitted: true, findings: [] };
  }
  if (toolOutcome.status !== 'completed') return fail('publication-task-not-completed');
  const resultId = object(toolOutcome.result, 'publication-result-invalid').entryId;
  if (!positive(resultId) || resultId <= Number(assistant.id))
    return fail('publication-result-invalid');
  const result = record(tx, 'entries', resultId, source.conversationId);
  const message =
    Array.isArray(result.model) && result.model.length === 1 ? result.model[0] : undefined;
  if (
    result.kind !== 'pi.tool-result' ||
    result.byTaskId !== source.toolTaskId ||
    !isPlainObject(message) ||
    message.role !== 'toolResult' ||
    message.toolCallId !== occurrence.callId ||
    message.toolName !== occurrence.toolName ||
    typeof message.isError !== 'boolean'
  )
    return fail('publication-record-invalid');
  if (message.isError) {
    if (isPlainObject(message.details) && message.details.authorProposal !== undefined)
      return fail('publication-record-invalid');
    return { visible: false, uncommitted: true, findings: [] };
  }
  const details = object(message.details, 'publication-details-invalid');
  const published = object(details.authorProposal, 'publication-unavailable');
  if (
    nativeEnvelopeHash(details) !== source.resultHash ||
    published.proposalId !== publication.proposalId ||
    published.version !== publication.version ||
    published.manifestHash !== publication.manifestHash
  )
    return fail('publication-mismatch');
  const findings: string[] = [];
  const issue = currentSourceFinding(tx, input, source.conversationId, frozen);
  if (issue) findings.push(issue);
  if (generation.abortRequested === true || tool.abortRequested === true)
    findings.push('native-author-source-cancelled');
  if (
    generation.state.status === 'terminal' &&
    isPlainObject(generation.state.outcome) &&
    generation.state.outcome.status !== 'completed'
  )
    findings.push('native-author-source-producer-interrupted');
  const attempts = tx.allSync<{ outcome_json: string | null }>(
    `SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id=? LIMIT 32769`,
    source.conversationId,
  );
  if (attempts.length > 32768) return fail('original-attempt-window-exhausted');
  const budget = isPlainObject(frozen.runBudget) ? frozen.runBudget.budgetRef : undefined;
  if (
    !attempts.some((row) => {
      const outcome =
        row.outcome_json === null ? undefined : parsePresentationJson<unknown>(row.outcome_json);
      return (
        isPlainObject(outcome) &&
        ((isPlainObject(outcome.runBudget) &&
          budget !== undefined &&
          outcome.runBudget.budgetRef === budget) ||
          (isPlainObject(outcome.cliInvocation) &&
            outcome.cliInvocation.originalRequestId === source.originalRequestId))
      );
    })
  )
    findings.push('native-author-original-attempt-unavailable');
  let current = source.conversationId,
    currentMap = ownMap,
    currentBinding = frozen;
  const visited = new Set<string>();
  let covered = witness.ancestry.some((node) => node.conversationId === current);
  // Follow only the original captured child operation/call; an ownership name alone cannot admit history.
  while (currentMap.parent_business_id !== null) {
    if (visited.has(current) || visited.size >= 64) return fail('descendant-ancestry-invalid');
    visited.add(current);
    const revisions = object(
      object(currentBinding.authority, 'original-authority-invalid').revisions,
      'original-revisions-invalid',
    );
    let parentSession: unknown = revisions['origin-session'],
      parentRequest: unknown = revisions['origin-original-request'];
    let parentConversation: unknown = revisions['origin-parent-conversation'];
    let parentOccurrence: unknown =
      revisions['origin-tool-occurrence'] === undefined
        ? undefined
        : parsePresentationJson(String(revisions['origin-tool-occurrence']));
    if (parentRequest === undefined) {
      const origin =
        revisions[OPERATION_ORIGIN_REVISION] === undefined
          ? undefined
          : parsePresentationJson<unknown>(String(revisions[OPERATION_ORIGIN_REVISION]));
      const snapshot =
        revisions[OPERATION_REVISION] === undefined
          ? undefined
          : parsePresentationJson<unknown>(String(revisions[OPERATION_REVISION]));
      const parent = isPlainObject(origin)
        ? origin
        : isPlainObject(snapshot)
          ? snapshot.parentOperation
          : undefined;
      const operation = isPlainObject(parent) ? parent.operation : undefined;
      if (!isPlainObject(parent) || !isPlainObject(operation))
        return fail('descendant-origin-unavailable');
      parentSession = operation.sessionId;
      parentRequest = operation.originalRequestId;
      parentOccurrence = parent.toolOccurrence;
      if (operation.projectPath !== input.projectPath)
        return fail('descendant-origin-project-mismatch');
    }
    if (
      typeof parentSession !== 'string' ||
      parentSession !== currentMap.parent_business_id ||
      typeof parentRequest !== 'string' ||
      !parentRequest
    )
      return fail('descendant-origin-mismatch');
    const parentMaps = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot') LIMIT 2",
      input.projectPath,
      parentSession,
    );
    if (
      parentMaps.length !== 1 ||
      (parentConversation !== undefined && parentConversation !== parentMaps[0].conversation_id)
    )
      return fail('descendant-parent-map-mismatch');
    parentConversation = parentMaps[0].conversation_id;
    const parentBinding = binding(tx, input, String(parentConversation), parentRequest);
    const capturedParentHash = revisions['origin-original-binding-hash'];
    if (
      capturedParentHash !== undefined &&
      capturedParentHash !== canonicalJsonHash(parentBinding as Json)
    )
      return fail('descendant-parent-binding-mismatch');
    const parentIssue = currentSourceFinding(tx, input, String(parentConversation), parentBinding);
    if (parentIssue) findings.push(parentIssue);
    const original = originalInput(tx, String(parentConversation), parentRequest);
    let anchor = Number(original.entry.id);
    if (parentOccurrence !== undefined) {
      const exact = parseNativeLiveToolOccurrence(parentOccurrence);
      const parentAssistant = record(
        tx,
        'entries',
        Number(exact.sourceMessageId.slice(3)),
        String(parentConversation),
      );
      checkCall(parentAssistant, exact);
      const owner = record(
        tx,
        'tasks',
        Number(parentAssistant.byTaskId),
        String(parentConversation),
      );
      if (owner.kind !== 'pi.generation') return fail('descendant-parent-generation-invalid');
      anchor = Number(parentAssistant.id);
      if (
        anchor <= Number(original.entry.id) ||
        tx.getSync(
          "SELECT id FROM entries WHERE conversation_id=? AND id>? AND id<=? AND json_extract(record,'$.kind')=? LIMIT 1",
          Number(parentConversation),
          Number(original.entry.id),
          anchor,
          'pi.user',
        )
      )
        return fail('descendant-parent-input-mismatch');
    }
    const range = witness.ancestry.find((node) => node.conversationId === parentConversation);
    if (
      range?.cutoffEntryId !== undefined &&
      (anchor > Number(range.cutoffEntryId) || resultId > Number(range.cutoffEntryId))
    )
      return { visible: false, findings };
    covered ||= range !== undefined;
    current = String(parentConversation);
    currentMap = mapping(tx, input.projectPath, current);
    currentBinding = parentBinding;
  }
  let rootMap = ownMap;
  const owners = new Set<string>();
  while (rootMap.parent_business_id !== null) {
    if (owners.has(rootMap.business_id) || owners.size >= 64) return fail('owner-ancestry-invalid');
    owners.add(rootMap.business_id);
    const parents = tx.allSync<typeof rootMap>(
      "SELECT business_id,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot') LIMIT 2",
      input.projectPath,
      rootMap.parent_business_id,
    );
    if (parents.length !== 1) return fail('owner-map-unavailable');
    rootMap = parents[0];
  }
  if (rootMap.business_id !== source.ownerSessionId) return fail('owner-identity-mismatch');
  if (!covered) return { visible: false, findings };
  // An inherited publication is historical display. Its source decision cannot
  // become a new branch's action merely because that branch may read the range.
  if (
    witness.ancestry.some((node) => node.cutoffEntryId !== undefined) &&
    source.conversationId !== witness.conversationId
  )
    findings.push('native-author-inherited-publication-readonly');
  const range = witness.ancestry.find((node) => node.conversationId === source.conversationId);
  if (
    range?.cutoffEntryId !== undefined &&
    [source.inputEntryId, Number(assistant.id), resultId].some(
      (id) => id > Number(range.cutoffEntryId),
    )
  )
    return { visible: false, findings };
  return { visible: true, findings };
}
