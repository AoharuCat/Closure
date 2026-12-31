import {
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { parseNativeLiveToolOccurrence } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { CHAIN_RUN_SENTINEL_NODE_ID } from '@closure/desktop-agent';
import { nativeSourceHash } from '../../nativeOperationTool';
import type { ChapterAuthor, ProjectHostState } from '../types/internalHostState';
import { sessionRefusal } from '../types/ownerGuards';
import type { DomainPortsDeps } from './domainPortsDeps';

const PRE_DRAFT_PLAN_LOOP_NODES = new Set(['brief-reviewer-node', 'brief-plan']);
const POST_PLAN_PROSE_NODES = new Set([
  'draft-writer-agent',
  'draft-write',
  'route-agent',
  'route-decide',
  'multi-review-agent',
  'quality-review',
  'revision-optimizer-node',
  'revision-guard-agent',
  'revision-guard',
  'lint-node',
  'deterministic-lint',
]);

function hasNonEmptyProseValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (!isPlainObject(value)) return false;
  return (
    (typeof value.text === 'string' && value.text.trim().length > 0) ||
    (typeof value.content === 'string' && value.content.trim().length > 0)
  );
}

function hasPostPlanDraftOrLandingArtifacts(artifacts: Record<string, unknown>): boolean {
  return (
    hasNonEmptyProseValue(artifacts['draft.initial']) ||
    hasNonEmptyProseValue(artifacts['draft.revised']) ||
    hasNonEmptyProseValue(artifacts.draft) ||
    artifacts.chapter_accept !== undefined ||
    artifacts.native_manual_pre_extraction_landing !== undefined ||
    artifacts.route_decision !== undefined ||
    artifacts.review_report !== undefined
  );
}

/**
 * Strictly distinguishes a pre-draft planning-loop ESCALATE pause (`brief-reviewer-node`
 * before any prose draft exists) from post-draft (`draft-writer` / `route-agent`) or
 * non-escalate checkpoints. Post-draft checkpoints always stay on the fail-closed path.
 */
export function isPreDraftPlanningLoopEscalateSnapshot(
  snapshot: unknown,
  options?: { readonly allowAborted?: boolean },
): boolean {
  if (!isPlainObject(snapshot)) return false;
  const expectedStatus = options?.allowAborted === true ? 'aborted' : 'paused';
  if (snapshot.status !== expectedStatus) return false;
  if (
    typeof snapshot.currentNodeId !== 'string' ||
    !PRE_DRAFT_PLAN_LOOP_NODES.has(snapshot.currentNodeId)
  )
    return false;
  if (snapshot.partialDraftSaved === true) return false;
  if (
    Array.isArray(snapshot.completedNodes) &&
    snapshot.completedNodes.some((n) => typeof n === 'string' && POST_PLAN_PROSE_NODES.has(n))
  )
    return false;
  const artifacts = isPlainObject(snapshot.artifacts) ? snapshot.artifacts : undefined;
  const hasPlanEscalate =
    snapshot.escalatePause === true ||
    (artifacts !== undefined &&
      isPlainObject(artifacts.plan_review) &&
      artifacts.plan_review.verdict === 'escalate');
  if (!hasPlanEscalate) return false;
  if (artifacts !== undefined && hasPostPlanDraftOrLandingArtifacts(artifacts)) return false;
  return true;
}

export function verifyFreshWriteChapterAuthorCallInTx(input: {
  readonly deps: DomainPortsDeps;
  readonly host: ProjectHostState;
  readonly tx: BetterSqliteTransactionContext;
  readonly projectPath: string;
  readonly parentSessionId: string;
  readonly author: ChapterAuthor;
  readonly priorParentOrigin: {
    readonly operation: { readonly sessionId: string; readonly originalRequestId: string };
    readonly toolOccurrence?: { readonly toolName: string; readonly sourceMessageId: string };
  };
  readonly priorOperationRequestId: string;
  readonly allowSameRequestId: boolean;
}): { readonly parentConversationId: string } {
  const {
    deps,
    host,
    tx,
    projectPath,
    parentSessionId,
    author,
    priorParentOrigin,
    priorOperationRequestId,
    allowSameRequestId,
  } = input;
  const { exactOperationBindingInTx } = deps.kernel;
  const { chapterRecord } = deps.enhanced;
  const occurrence = parseNativeLiveToolOccurrence(author.toolOccurrence);
  const prevOccurrence = priorParentOrigin.toolOccurrence;
  if (
    !prevOccurrence ||
    prevOccurrence.toolName !== 'write_chapter' ||
    priorParentOrigin.operation.sessionId !== parentSessionId ||
    occurrence.toolName !== 'write_chapter' ||
    author.originalRequestId === priorOperationRequestId ||
    (!allowSameRequestId &&
      author.originalRequestId === priorParentOrigin.operation.originalRequestId) ||
    Number(occurrence.sourceMessageId.slice(3)) <= Number(prevOccurrence.sourceMessageId.slice(3))
  ) {
    return sessionRefusal('native-chapter-author-fresh-source-invalid');
  }
  const bound = exactOperationBindingInTx(
    host,
    tx,
    {
      projectPath,
      sessionId: parentSessionId,
      originalRequestId: author.originalRequestId,
    },
    false,
    occurrence,
  );
  const assistant = chapterRecord(tx, 'entries', Number(occurrence.sourceMessageId.slice(3)));
  const message =
    isPlainObject(assistant) && Array.isArray(assistant.model) ? assistant.model[0] : undefined;
  const calls =
    isPlainObject(message) && Array.isArray(message.content)
      ? message.content.filter((part) => isPlainObject(part) && part.type === 'toolCall')
      : [];
  const call = calls[occurrence.callIndex];
  if (
    !isPlainObject(call) ||
    !isPlainObject(call.arguments) ||
    nativeSourceHash(call.arguments) !== nativeSourceHash(author.params)
  ) {
    return sessionRefusal('native-chapter-author-params-mismatch');
  }
  return { parentConversationId: bound.conversationId };
}

export interface SupersededPreDraftPlanPause {
  readonly key: string;
  readonly childConversationId: string;
  readonly runId: string;
}

/**
 * Atomically transitions a stalled pre-draft planning-loop `ESCALATE` checkpoint
 * (`brief-reviewer-node`, zero prose drafted) from `paused` -> `terminal` (`aborted`)
 * inside the caller's transaction once the incoming `write_chapter` call is proven
 * to be a strictly newer, currently admitted author call on the same parent session.
 */
export function trySupersedePreDraftPlanPauseInTx(input: {
  readonly deps: DomainPortsDeps;
  readonly host: ProjectHostState;
  readonly tx: BetterSqliteTransactionContext;
  readonly projectPath: string;
  readonly parentSessionId: string;
  readonly expectedRunId?: string;
  readonly author: ChapterAuthor;
}): SupersededPreDraftPlanPause | undefined {
  const { deps, host, tx, projectPath, parentSessionId, expectedRunId, author } = input;
  const { now } = deps.kernel;
  const { chapterAuthorBinding, chapterCheckpoints, chapterOperationKey } = deps.enhanced;
  const prior = chapterCheckpoints.read(tx, {
    projectPath,
    parentSessionId,
    ...(expectedRunId !== undefined ? { expectedRunId } : {}),
    forCancellation: true,
  });
  if (!prior || !isPreDraftPlanningLoopEscalateSnapshot(prior.snapshot)) return undefined;

  const oldLocal = chapterAuthorBinding(tx, prior.operation);
  const captured = parseNativeOperationSnapshot(oldLocal.revisions[OPERATION_REVISION]);
  if (captured.rootSource !== 'chapter-chain' || !captured.parentOperation) return undefined;

  const { parentConversationId } = verifyFreshWriteChapterAuthorCallInTx({
    deps,
    host,
    tx,
    projectPath,
    parentSessionId,
    author,
    priorParentOrigin: captured.parentOperation,
    priorOperationRequestId: prior.operation.originalRequestId,
    allowSameRequestId: true,
  });
  if (oldLocal.conversationId === parentConversationId) {
    return sessionRefusal('native-chapter-author-fresh-source-invalid');
  }

  tx.runSync(
    `UPDATE closure_pi_authority
     SET cancelled = 1, cancel_generation = cancel_generation + 1,
         input_revision = input_revision + 1, basis_epoch = basis_epoch + 1, updated_at_ms = ?
     WHERE scope = 'conversation' AND scope_id = ? AND cancelled = 0`,
    now(),
    oldLocal.conversationId,
  );
  const priorSnapshot = prior.snapshot as Record<string, unknown>;
  const abortedSnapshot =
    priorSnapshot.resumable === true
      ? { ...priorSnapshot, status: 'aborted', resumable: false }
      : { ...priorSnapshot, status: 'aborted' };
  chapterCheckpoints.persist(tx, {
    projectPath,
    parentSessionId,
    operation: prior.operation,
    previous: prior.ref,
    snapshot: abortedSnapshot,
  });
  return {
    key: chapterOperationKey(prior.operation),
    childConversationId: oldLocal.conversationId,
    runId: prior.ref.runId,
  };
}

/**
 * Best-effort renderer cleanup so no zombie planning-loop `ESCALATE` card survives
 * after the prior pre-draft checkpoint has been atomically superseded to `terminal`.
 */
export async function emitSupersededPlanPauseCleanup(input: {
  readonly projectPath: string;
  readonly parentSessionId: string;
  readonly runId: string;
}): Promise<void> {
  try {
    const { getAgentRuntime } = await import('../../../../ipc/agentIpc/runLeaseRegistry');
    getAgentRuntime().clearChainSnapshot(input.parentSessionId);
  } catch {
    // Runtime may not be initialized in standalone/headless unit tests.
  }
  try {
    const electronMod = await import('electron');
    const windows = electronMod.BrowserWindow?.getAllWindows?.() ?? [];
    for (const win of windows) {
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('agent:stream-event', {
          type: 'chain-node-done',
          data: {
            runId: input.runId,
            nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
            status: 'aborted',
          },
          sessionId: input.parentSessionId,
          projectPath: input.projectPath,
        });
      }
    }
  } catch {
    // Headless / test environment without Electron BrowserWindow.
  }
}
