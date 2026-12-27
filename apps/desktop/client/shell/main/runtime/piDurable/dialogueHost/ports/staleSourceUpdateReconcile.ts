import path from 'node:path';
import type { PiNativeOperationRef, WorkbenchSourceUpdateView } from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { openNativeReadonlyStorage } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import type { ConversationId } from '@earendil-works/pi-durable';
import {
  assertSourceUpdateFamilyRetiredInTx,
  readSourceUpdateActionHistoryInTx,
  SOURCE_UPDATE_RESUME_RESULT_KIND,
  sourceUpdateResumeRequestId,
} from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateResumeFacts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { validateExpectedSources } from '../../../../fs/sourceObserver';
import { nativeSourceHash, nativeSourceJson } from '../../nativeOperationTool';
import { captureNativeSourceBasis } from '../../nativeOrdinarySource';
import {
  assertNativeSourceUpdateCurrentInTx,
  readNativeSourceUpdateInTx,
  SOURCE_UPDATE_RESULT_KIND,
} from '../../sourceUpdateActions';
import { projectNativeSourceUpdateInTx } from '../../sourceUpdateRead';
import type { ProjectHostState } from '../types/internalHostState';
import { sessionRefusal } from '../types/ownerGuards';
import type { DialogueHostAllPorts } from '../types/publicContracts';

const STALE_SOURCE_UPDATE_DRIFT_ERRORS = new Set([
  'native-source-update-source-drift',
  'native-source-update-chapter-drift',
  'native-source-update-source-qualification-changed',
  'native-source-project-document-drift',
  'native-chapter-source-project-drift',
  'native-chapter-source-style-drift',
  'native-setting-source-drift',
  'native-profile-source-drift',
  'native-chapter-source-world-drift',
  'native-chapter-source-prior-chapter-drift',
  'native-chapter-source-prior-file-identity-drift',
  'source-annotation-source-changed',
  'source-annotation-registration-source-changed',
]);

export function isSettledRecoveryView(view: WorkbenchSourceUpdateView): boolean {
  return (
    Boolean(view.lastResult) &&
    view.latestResume?.state !== 'unfinished' &&
    view.lastResult!.actionId === (view.latestResume?.actionId ?? view.packet.actionId)
  );
}

export function isTerminalOrPreparedSourceUpdateView(view: WorkbenchSourceUpdateView): boolean {
  return (
    view.state === 'prepared' ||
    view.state === 'completed' ||
    view.state === 'stopped' ||
    view.state === 'blocked'
  );
}

export function isStaleSourceUpdateDriftError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return STALE_SOURCE_UPDATE_DRIFT_ERRORS.has(message);
}

/**
 * Pure read-only staleness check for an already-reconciled `recovery` task.
 * Never opens a SQLite writer, never fails on an action's own prior world publication,
 * and returns `true` only when the underlying source files/basis/qualification drifted.
 */
export async function isSettledRecoverySourceDriftedReadonly(input: {
  operation: PiNativeOperationRef;
  actor: string;
}): Promise<boolean> {
  const opened = openNativeReadonlyStorage(input.operation.projectPath);
  let artifact: ReturnType<typeof readNativeSourceUpdateInTx>['artifact'];
  try {
    const tx = {
      getSync: (sql: string, ...args: unknown[]) => opened.db.prepare(sql).get(...args),
      allSync: (sql: string, ...args: unknown[]) => opened.db.prepare(sql).all(...args),
    } as Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>;
    artifact = readNativeSourceUpdateInTx(tx, {
      operation: input.operation,
      actor: input.actor,
    }).artifact;
  } finally {
    opened.close();
  }
  const { packet } = artifact;
  const current = captureNativeSourceBasis(packet.projectPath);
  if (nativeSourceHash({ ...current, world: artifact.basis.world }) !== packet.sourceBasisSha256) {
    return true;
  }
  for (const file of artifact.files) {
    const absolute = path.join(packet.projectPath, 'chapters', `${file.chapterId}.md`);
    assertWithinProject(packet.projectPath, absolute);
    if (nativeSourceHash(readNativeConsumedFile(absolute).source) !== nativeSourceHash(file.source))
      return true;
  }
  const validated = await validateExpectedSources({
    projectPath: packet.projectPath,
    expected: packet.selections.flatMap((item) => item.sourceRefs),
  });
  return validated.some((item) => !item.ok);
}

/**
 * Truthfully retire a stale/drifted `recovery` source-update action to `stopped`
 * by revoking its authority once owner, in-progress, and retirement invariants
 * (no live child job, no unknown paid usage, no unknown publication) are proven.
 * Preserves 100% of historical entries, attempts, usage, occurrences, and world rows.
 */
export async function retireStaleSourceUpdate(deps: {
  host: ProjectHostState;
  operation: PiNativeOperationRef;
  expectedPacketHash: string;
  actor: string;
  sourceUpdateExecutions: ReadonlyMap<string, unknown>;
  sourceUpdateAdmissions: ReadonlyMap<string, unknown>;
  cancelNativeOperation?: DialogueHostAllPorts['cancelNativeOperation'];
}): Promise<WorkbenchSourceUpdateView> {
  const {
    host,
    operation,
    expectedPacketHash,
    actor,
    sourceUpdateExecutions,
    sourceUpdateAdmissions,
    cancelNativeOperation,
  } = deps;
  const { original, history } = await host.runtime.adapter.transactionSyncQueued((tx) => {
    if (host.closed || host.runtime.services.isLatched())
      return sessionRefusal('native-source-update-reconcile-owner-unavailable');
    host.runtime.owner.guard(tx);
    if (
      sourceUpdateExecutions.has(nativeSourceHash(operation)) ||
      sourceUpdateAdmissions.has(operation.sessionId) ||
      host.activeTurns.size
    )
      return sessionRefusal('native-source-update-reconcile-in-progress');
    const bound = assertNativeSourceUpdateCurrentInTx(tx, {
      operation,
      actor,
      expectedPacketHash,
    });
    assertSourceUpdateFamilyRetiredInTx(tx, operation, actor);
    const actionHistory = readSourceUpdateActionHistoryInTx(tx, operation, actor);
    return { original: bound, history: actionHistory };
  });
  if (!history.terminal && history.latest) {
    const claim = history.latest;
    const resumeActionId = claim.data.resumeActionId;
    const requestId =
      resumeActionId === undefined
        ? `source-update-result:${operation.originalRequestId}`
        : `${sourceUpdateResumeRequestId(String(resumeActionId))}:result`;
    const kind =
      resumeActionId === undefined ? SOURCE_UPDATE_RESULT_KIND : SOURCE_UPDATE_RESUME_RESULT_KIND;
    const conversation = await host.runtime.harness.conversation(
      Number(original.conversationId) as ConversationId,
      host.context,
    );
    if (!conversation) return sessionRefusal('native-source-update-owner-unavailable');
    const submitted = await conversation.submit(
      {
        type: 'write',
        requestId,
        entry: {
          kind,
          data: nativeSourceJson({
            version: 1,
            operation,
            packetHash: expectedPacketHash,
            nonce: claim.data.nonce,
            ...(resumeActionId === undefined ? {} : { resumeActionId }),
            state: 'stopped',
            results: null,
            reason: 'native-source-update-stale-source-reconciled',
          }),
        },
      },
      host.context,
    );
    await submitted.status(host.context);
  }
  if (original.artifact.modelCapture) {
    if (!cancelNativeOperation) return sessionRefusal('native-source-update-cancel-unavailable');
    await cancelNativeOperation({ operation });
  } else {
    await host.runtime.authority.cancelAuthorityQueued(
      'conversation',
      original.conversationId,
      (tx) => {
        assertNativeSourceUpdateCurrentInTx(tx, {
          operation,
          actor,
          expectedPacketHash,
        });
        assertSourceUpdateFamilyRetiredInTx(tx, operation, actor);
      },
    );
  }
  return host.runtime.adapter.transactionSyncQueued((tx) =>
    projectNativeSourceUpdateInTx(tx, { operation }, actor),
  );
}
