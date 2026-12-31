import { sanitizeProfileNoteLines } from '@closure/shell-core/core/authorProfilePure';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  captureAuthorProfileTarget,
  qualifyAuthorProfileTarget,
} from '@closure/pi-runtime-host/runtime/researchAuthor/authorProfileScope';
import {
  captureNativeToolManifest as captureToolManifest,
  executeNativeOperationTool,
  NATIVE_TOOL_PRODUCER_REVISION,
  nativeProfileAutoOperand,
  nativeSourceHash,
  type NativeToolProducer,
  nativeToolSessionId,
  parseNativeToolProducer,
} from '../../nativeOperationTool';
import { readTurnControls } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { assertWorkbenchInheritedEffect } from '../../workbenchInheritance';
import {
  type NativeTurnControls,
  originalThinkingControl,
  type ProjectHostState,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import { sessionRefusal } from '../types/ownerGuards';
import type {
  Json,
  PiNativeLiveToolOccurrence,
  PiNativeOccurrenceContext,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import type { HostKernel } from '../kernel/kernelSessionMappings';

export function createOperationToolAutoProfile(kernel: HostKernel) {
  const {
    actor,
    now,
    options,
    projectPath,
    readNativeAuthorityChainInTx,
    readOneShotOriginInTx,
    sourceValidators,
    toolOriginalRequests,
    toolSelections,
  } = kernel;
  const readProfileAutoSourceInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    input: {
      sessionId: string;
      originalRequestId: string;
      toolOccurrence: PiNativeLiveToolOccurrence;
      params: unknown;
    },
  ) => {
    const maps = tx.allSync<{ conversation_id: string }>(
      `SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')`,
      projectPath,
      input.sessionId,
    );
    if (maps.length !== 1) return sessionRefusal('native-profile-original-map-unsupported');
    const row = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      maps[0].conversation_id,
      input.originalRequestId,
    );
    const binding = JSON.parse(row?.binding_json ?? '') as {
      authority?: { revisions?: Record<string, string> };
    };
    const controls = readTurnControls<NativeTurnControls>(
      binding.authority?.revisions?.[TURN_CONTROLS_REVISION],
      { projectPath },
    )!;
    if (
      !isPlainObject(input.params) ||
      !['discussion', 'execution'].includes(controls.permissionMode ?? '') ||
      input.toolOccurrence.toolName !== 'author_profile_update'
    )
      return sessionRefusal('native-profile-auto-permission-denied');
    // The shell may normalize only the retired transport flag. Recover the exact
    // original model arguments before qualifying the live tool witness/hash.
    const assistant = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM entries WHERE id=?',
        Number(input.toolOccurrence.sourceMessageId.slice(3)),
      )?.record ?? 'null',
    );
    const calls = assistant?.model?.[0]?.content?.filter(
      (part: unknown) => isPlainObject(part) && part.type === 'toolCall',
    );
    const call = Array.isArray(calls) ? calls[input.toolOccurrence.callIndex] : undefined;
    const params =
      isPlainObject(call) && isPlainObject(call.arguments) ? call.arguments : undefined;
    if (
      !params ||
      call.id !== input.toolOccurrence.callId ||
      call.name !== 'author_profile_update' ||
      (nativeSourceHash(params) !== nativeSourceHash(input.params) &&
        nativeSourceHash({ ...params, autoApply: true }) !== nativeSourceHash(input.params)) ||
      (params.autoApply !== undefined && typeof params.autoApply !== 'boolean') ||
      typeof params.note !== 'string'
    )
      return sessionRefusal('native-profile-auto-original-payload-mismatch');
    const note = sanitizeProfileNoteLines(params.note.trim());
    if (!note || note.length > 4000) return sessionRefusal('native-profile-auto-note-unsupported');
    const spec = captureToolManifest(controls.toolManifest ?? []).find(
      (tool) => tool.id === 'author_profile_update',
    );
    const selected =
      host.toolVisibility.get(maps[0].conversation_id)?.selection ??
      toolSelections.get(maps[0].conversation_id);
    if (
      !spec ||
      toolOriginalRequests.get(maps[0].conversation_id) !== input.originalRequestId ||
      !selected?.some((candidate) => JSON.stringify(candidate) === JSON.stringify(spec))
    )
      return sessionRefusal('native-profile-auto-manifest-unavailable');
    const witness = readOneShotOriginInTx(host, tx, {
      sessionId: input.sessionId,
      originalRequestId: input.originalRequestId,
      modelRef: controls.modelRef,
      fallbacks: controls.fallbacks,
      thinkingLevel: originalThinkingControl(controls),
      generation: controls.generation ?? undefined,
      toolOccurrence: input.toolOccurrence,
      configuredRoleWitness: true,
      nativeAuthorParamsHash: canonicalJsonHash(params as Json),
    });
    const withinWorkbenchCap = (permissions: readonly string[]) =>
      permissions.some((mode) => mode === 'discussion' || mode === 'execution');
    if (!withinWorkbenchCap(witness.authority.permissions) || !witness.liveProducer)
      return sessionRefusal('native-profile-auto-original-permission-denied');
    for (const ancestor of readNativeAuthorityChainInTx(host, tx, witness.conversationId))
      if (!withinWorkbenchCap(ancestor.permissions))
        return sessionRefusal('native-profile-auto-ancestor-permission-denied');
    const workId = options.resolveWorkbenchIdentity?.().workId;
    if (!workId) return sessionRefusal('native-profile-work-identity-unavailable');
    assertWorkbenchInheritedEffect(tx, host.runtime.authority, {
      projectPath,
      sessionId: input.sessionId,
      conversationId: witness.conversationId,
      workId,
      actor,
      originalRequestId: input.originalRequestId,
      effect: {
        taskId: input.originalRequestId,
        toolId: 'author_profile_update',
        targets: [{ domain: 'profile', id: 'author' }],
      },
    });
    return { witness, spec, note, bindingHash: nativeSourceHash(binding) };
  };

  const runAuthorProfileAutoOperationTool = async <T>(
    host: ProjectHostState,
    input: {
      operation: PiNativeOperationRef;
      role: string;
      toolId: string;
      params: unknown;
      toolOccurrence?: PiNativeLiveToolOccurrence;
    },
    execute: (context: PiNativeOccurrenceContext) => Promise<T>,
  ): Promise<T> => {
    if (input.toolId !== 'author_profile_update' || !input.toolOccurrence)
      return sessionRefusal('native-profile-original-live-source-required');
    const originalInput = {
      sessionId: input.operation.sessionId,
      originalRequestId: input.operation.originalRequestId,
      toolOccurrence: structuredClone(input.toolOccurrence),
      params: structuredClone(input.params),
    };
    const operation = Object.freeze({ ...input.operation });
    const read = (tx: BetterSqliteTransactionContext) => {
      const source = readProfileAutoSourceInTx(host, tx, originalInput);
      const live = source.witness.liveProducer!;
      const producer: NativeToolProducer = {
        version: 1,
        operation,
        role: 'author-profile-auto',
        conversationId: source.witness.conversationId,
        requestId: operation.originalRequestId,
        invocationKey: `pi.tool:${live.toolTaskId}`,
        toolId: 'author_profile_update',
        paramsHash: '',
        params: null,
        manifestRevision: source.spec.manifestRevision ?? nativeSourceHash(source.spec),
        lineage: [operation],
        toolOccurrence: originalInput.toolOccurrence,
        toolTaskId: live.toolTaskId,
        generationTaskId: live.taskId,
        submissionId: live.submissionId,
        profileAutoSource: JSON.parse(
          JSON.stringify({ bindingHash: source.bindingHash, witness: source.witness }),
        ) as Json,
      };
      return { producer, note: source.note };
    };
    const producer = await host.runtime.adapter.transactionSyncQueued((tx) => {
      const current = read(tx);
      const sessionId = nativeToolSessionId(current.producer);
      const row = tx.getSync<{ revisions_json: string }>(
        "SELECT revisions_json FROM closure_pi_authority WHERE scope='session' AND scope_id=?",
        sessionId,
      );
      const target = captureAuthorProfileTarget();
      if (row) {
        const saved = parseNativeToolProducer(
          (JSON.parse(row.revisions_json) as Record<string, string>)[NATIVE_TOOL_PRODUCER_REVISION],
        );
        const operand = nativeProfileAutoOperand(saved);
        qualifyAuthorProfileTarget(operand.target);
        if (
          operand.note !== current.note ||
          nativeSourceHash({ ...saved, params: null, paramsHash: '' }) !==
            nativeSourceHash(current.producer)
        )
          return sessionRefusal('native-profile-auto-original-marker-conflict');
        return saved;
      }
      if (
        tx.getSync(
          'SELECT 1 FROM closure_pi_occurrences WHERE occurrence_key=?',
          `${sessionId}:leaf`,
        )
      )
        return sessionRefusal('native-profile-auto-original-marker-unavailable');
      const params = JSON.parse(
        JSON.stringify({ version: 1, note: current.note, target, atMs: now() }),
      ) as Json;
      return { ...current.producer, params, paramsHash: nativeSourceHash(params) };
    });
    const operand = nativeProfileAutoOperand(producer);
    return executeNativeOperationTool({
      adapter: host.runtime.adapter,
      authority: host.runtime.authority,
      services: host.runtime.services,
      actor,
      projectPath,
      producer,
      params: producer.params,
      execute,
      validateSource: sourceValidators.get(producer.conversationId),
      ...(options.onAuthorApplyPreSettle
        ? {
            beforeSettle: (occurrenceKey: string) =>
              options.onAuthorApplyPreSettle!({
                occurrenceKey,
                targetId: 'author_profile',
                targetKind: 'author-profile-note',
              }),
          }
        : {}),
      qualify: (tx) => {
        const current = read(tx);
        qualifyAuthorProfileTarget(operand.target);
        if (
          current.note !== operand.note ||
          nativeSourceHash({
            ...current.producer,
            params: producer.params,
            paramsHash: producer.paramsHash,
          }) !== nativeSourceHash(producer)
        )
          return sessionRefusal('native-profile-auto-source-drift');
      },
    });
  };

  return { readProfileAutoSourceInTx, runAuthorProfileAutoOperationTool };
}
