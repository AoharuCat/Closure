import type {
  PiNativeChapterSourceMutationReceipt,
  PiNativeChapterSourceReceipt,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import {
  nativeChapterSourceMutationReceiptSchema,
  type NativeChapterSourceOccurrenceRow,
  readNativeChapterSourceReceiptsInTx,
} from '../../../nativeChapterSourceReceipt';
import {
  isAtlasNativeProducer,
  readAtlasInnerTerminalInTx,
  readAtlasLink,
} from '../../atlasHostProxy';
import type { NativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import {
  isChapterReadToolId,
  parseNativeConfiguredRole,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  isActiveBackgroundCompactionOccurrenceRow,
  isActiveDispatchingOccurrence,
} from '@closure/pi-runtime-host/runtime/piDurable/derivedSummaryRegistry';
import {
  captureNativeToolManifest as captureToolManifest,
  currentNativeToolSourceGuard,
  NATIVE_TOOL_PRODUCER_REVISION,
  nativeProfileAutoOperand,
  nativeSourceHash,
  nativeToolSessionId,
  qualifyNativeMentionReceipt,
} from '../../nativeOperationTool';
import {
  SOURCE_UPDATE_EXTENDED_MANIFEST,
  SOURCE_UPDATE_EXTENDED_ROLE,
} from '../../sourceUpdateExtendedReceipt';
import {
  currentActiveSyncChapterStateParent,
  currentLiveDispatchingConversationId,
  isActiveSyncChapterStateParentOccurrence,
} from '../../syncChapterStateParentScope';
import { parseNativeLiveToolOccurrence } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { readNativeProfileSourceReceiptInTx } from '../../nativeProfileSourceReceipt';
import { readTurnControls } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import {
  isPlainObject,
  readRunBudgetFromBindingJson,
  sameRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type {
  DiscussionClaimOrigin,
  DiscussionExecutionBudget,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchDiscussionPlans';
import { type NativeTurnControls, TURN_CONTROLS_REVISION } from '../types/internalHostState';
import { type NativeOwnerReadContext, sessionRefusal } from '../types/ownerGuards';
import type { ExactOperationBinding } from './operationBindingSelectors';
import {
  parseCachedOccurrenceProducer,
  readCachedHistoryOperationBinding,
  readSqliteMutationStamp,
  type VerifiedHistoryOperationBinding,
} from './historyBindingCache';
import type { createSourceUpdateSelectors } from './sourceUpdateSelectors';

export function createOperationSourceReceiptsSelector(deps: {
  projectPath: string;
  actor: string;
  exactOperationBindingInTx: (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    ref: PiNativeOperationRef,
    forCancellation?: boolean | 'history',
  ) => ExactOperationBinding;
  qualifySourceUpdateProducerInTx: ReturnType<
    typeof createSourceUpdateSelectors
  >['qualifySourceUpdateProducerInTx'];
}) {
  const { projectPath, actor, exactOperationBindingInTx, qualifySourceUpdateProducerInTx } = deps;

  return function readOperationSourceReceiptsInTx(
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    expectedSourceRevisions?: Readonly<Record<string, string>>,
    confirmedAccept?: { paramsHash: string },
  ) {
    const dbStamp = readSqliteMutationStamp(tx);
    const historyMemo = new Map<string, VerifiedHistoryOperationBinding>();
    const resolveHistoryBinding = (ref: PiNativeOperationRef): VerifiedHistoryOperationBinding => {
      const memoKey = `${ref.projectPath}\0${ref.sessionId}\0${ref.originalRequestId}`;
      const existing = historyMemo.get(memoKey);
      if (existing !== undefined) return existing;
      const verified = readCachedHistoryOperationBinding(
        tx,
        projectPath,
        actor,
        ref,
        () => exactOperationBindingInTx(host, tx, ref, 'history'),
        dbStamp,
      );
      historyMemo.set(memoKey, verified);
      return verified;
    };
    const root = resolveHistoryBinding(operation).binding;
    const receiptScope = host.receiptScope(operation);
    const receiptScopeHash = nativeSourceHash(receiptScope);
    for (const [key, value] of Object.entries(expectedSourceRevisions ?? {}))
      if (typeof value !== 'string' || root.revisions[key] !== value)
        return sessionRefusal('native-operation-source-basis-mismatch');
    const scanRows = confirmedAccept
      ? tx.allSync<Omit<NativeChapterSourceOccurrenceRow, 'evidence_json' | 'result_json'>>(
          "SELECT occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,authority_json FROM closure_pi_occurrences WHERE origin=? AND status!='failed-no-effect' AND tool_id=? AND params_hash=? ORDER BY rowid LIMIT 32769",
          'native-operation-tool',
          'accept_chapter_candidate',
          confirmedAccept.paramsHash,
        )
      : tx.allSync<Omit<NativeChapterSourceOccurrenceRow, 'evidence_json' | 'result_json'>>(
          "SELECT occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,authority_json FROM closure_pi_occurrences WHERE origin IN (?,?) AND status!='failed-no-effect' ORDER BY rowid LIMIT 32769",
          'native-operation-tool',
          'native-author-profile-auto',
        );
    if (scanRows.length > 32768)
      return sessionRefusal('native-operation-source-occurrence-window-exhausted');
    const groups = new Map<
      string,
      { ref: PiNativeOperationRef; sessionIds: Set<string>; rows: Set<string> }
    >();
    const liveProgress: PiNativeChapterSourceReceipt[] = [];
    const profileReceipts: PiNativeChapterSourceReceipt[] = [];
    const self = currentNativeToolSourceGuard();
    const activeSyncParent = currentActiveSyncChapterStateParent();
    const liveDispatchingConversationId = currentLiveDispatchingConversationId();
    for (const scanRow of scanRows) {
      const {
        authority,
        producer,
        producerOperationHash,
        producerLineageHash,
        producerLineageRefHashes,
      } = parseCachedOccurrenceProducer(scanRow.authority_json);
      if (
        authority.projectPath !== projectPath &&
        producer.operation.projectPath !== projectPath &&
        !producer.lineage.some((ref) => ref.projectPath === projectPath)
      )
        continue;
      if (
        scanRow.origin === 'native-operation-tool' &&
        producer.role === 'character-graph' &&
        producer.invocationKey === 'fixed-author-action' &&
        producer.operation.sessionId === `character-graph:${producer.conversationId}` &&
        producerOperationHash !== receiptScopeHash &&
        !producerLineageRefHashes.has(receiptScopeHash)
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
      if (
        scanRow.origin === 'native-author-profile-auto' &&
        producerOperationHash !== receiptScopeHash &&
        !producerLineageRefHashes.has(receiptScopeHash)
      )
        continue;
      const verifiedOriginal = resolveHistoryBinding(producer.operation);
      if (verifiedOriginal.lineageHash !== producerLineageHash)
        return sessionRefusal('native-operation-source-lineage-mismatch');
      if (!verifiedOriginal.lineageRefHashes.has(receiptScopeHash)) continue;
      const original = verifiedOriginal.binding;
      const payload = tx.getSync<{ evidence_json: string | null; result_json: string | null }>(
        'SELECT evidence_json,result_json FROM closure_pi_occurrences WHERE occurrence_key=?',
        scanRow.occurrence_key,
      );
      const row: NativeChapterSourceOccurrenceRow = {
        ...scanRow,
        evidence_json: payload?.evidence_json ?? null,
        result_json: payload?.result_json ?? null,
      };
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
      const spec = sourceUpdate
        ? producer.role === SOURCE_UPDATE_EXTENDED_ROLE
          ? SOURCE_UPDATE_EXTENDED_MANIFEST
          : (sourceUpdate.artifact.worldManifest ?? undefined)
        : captureToolManifest(role?.toolCandidates ?? []).find(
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
      if (isActiveBackgroundCompactionOccurrenceRow(row, authority, nativeSourceHash)) {
        continue;
      }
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
        } else {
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
            readAtlasInnerTerminalInTx(tx, producer, readAtlasLink(JSON.parse(row.evidence_json)));
          }
        } else {
          const evidence = JSON.parse(
            row.evidence_json ?? '',
          ) as PiNativeChapterSourceMutationReceipt;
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
      if (
        row.tool_id === 'sync_chapter_state' &&
        ['prepared', 'dispatching'].includes(row.status) &&
        ((activeSyncParent !== undefined &&
          row.occurrence_key === activeSyncParent.occurrenceKey &&
          nativeSourceHash(activeSyncParent.operation) === nativeSourceHash(producer.operation)) ||
          (typeof authority.projectPath === 'string' &&
            authority.projectPath.length > 0 &&
            isActiveSyncChapterStateParentOccurrence({
              projectPath: authority.projectPath,
              occurrenceKey: row.occurrence_key,
              operation: producer.operation,
              hashFn: nativeSourceHash,
            })))
      ) {
        if (row.evidence_json !== null)
          return sessionRefusal('native-operation-source-live-effect-unproved');
        continue;
      }
      if (
        liveDispatchingConversationId !== undefined &&
        producer.conversationId === liveDispatchingConversationId &&
        ['prepared', 'dispatching'].includes(row.status) &&
        row.evidence_json === null &&
        typeof authority.projectPath === 'string' &&
        authority.projectPath.length > 0 &&
        isActiveDispatchingOccurrence(
          producer,
          authority.projectPath,
          row.occurrence_key,
          nativeSourceHash,
        )
      ) {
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
    const postTagReceipts: PiNativeChapterSourceReceipt[] = [];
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
        const goalOriginal = resolveHistoryBinding(state.ref.operation);
        if (!goalOriginal.lineageRefHashes.has(receiptScopeHash)) continue;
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
}
