import type { PiNativeOperationRef, PiNativeOperationUsage } from '@closure/shared-contracts';
import type { AtlasReadWork } from '../../../../atlas/nativeRead';
import { registerDbRuntimePorts } from '@closure/shell-core/core/dbRuntimePorts';
import { registerNativeDialoguePorts } from '@closure/shell-core/core/nativeDialoguePorts';
import { assertSafePath } from '@closure/shell-core/core/pathGuard';
import { assertNativeChapterSourceReceiptsCurrent } from '../../../nativeChapterSourceReceipt';
import { PiAdmissionAuthorityError } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { readNativeChapterAcceptedInputInTx } from '../../nativeChapterAcceptedInput';
import {
  isBoundedReadonlyToolId,
  isChapterReadToolId,
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import { isPlainObject, sameRunBudgetBindingBlock } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { readNativeSourceUpdateInTx, SOURCE_UPDATE_REVISION } from '../../sourceUpdateActions';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  type NativeTurnControls,
  originalThinkingControl,
  TURN_CONTROLS_REVISION,
} from '../types/internalHostState';
import { sessionRefusal } from '../types/ownerGuards';
import {
  createDetachedOwnerReadContext,
  createNativeOwnerReadSelectors,
} from './createOwnerReadSelectors';
import { readNativeSourceUpdateAxisCompletionsDetached } from './detachedAxisCompletionsReader';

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
