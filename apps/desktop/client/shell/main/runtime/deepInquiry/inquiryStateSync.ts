import type {
  DeepInquirySteerInput,
  DeepInquirySteerResult,
  ModelRetryStatusEvent,
} from '@closure/shared-contracts';
import { emitDeepInquiryEvent } from './eventBus';
import type { DeepInquirySqliteStore } from './sqliteStore';

/**
 * Synchronizes a DAG node row in `inquiry_nodes` with the real-time lifecycle of its child
 * sister cards (`running` / `retrying` / `completed` / `error` / `interrupted`) and emits
 * `node-updated` so DAG views never remain stale (`pending`) while cards are running, retrying,
 * or failed.
 */
export function syncNodeStatusFromCards(
  store: DeepInquirySqliteStore,
  projectRoot: string,
  runId: string,
  nodeId: string,
  options?: { readonly isLiveRun?: boolean },
): void {
  const node = store.getNode(nodeId);
  if (!node) return;
  const nodeCards = store.listCards(runId).filter((c) => c.nodeId === nodeId);
  if (nodeCards.length === 0) return;

  const isLiveRun = options?.isLiveRun !== false;
  const runningCard = nodeCards.find((c) => c.status === 'running');
  const retryingCard = nodeCards.find((c) => c.status === 'retrying');
  const completedCards = nodeCards.filter((c) => c.status === 'completed');
  const errorCards = nodeCards.filter((c) => c.status === 'error');
  const pendingCards = nodeCards.filter((c) => c.status === 'pending');

  let nextStatus = node.status;
  let nextLifecycleState = node.lifecycleState;
  let nextRetryState: ModelRetryStatusEvent | undefined;
  let nextErrorReason: string | undefined;
  let nextSummaryExcerpt = node.summaryExcerpt;

  if (runningCard) {
    nextStatus = node.lifecycleState === 'awaiting_author' ? 'blocked' : 'running';
    nextRetryState = retryingCard?.retryState;
    nextErrorReason = undefined;
  } else if (retryingCard) {
    nextStatus = node.lifecycleState === 'awaiting_author' ? 'blocked' : 'retrying';
    nextRetryState = retryingCard.retryState;
    nextErrorReason = undefined;
  } else if (completedCards.length > 0 && pendingCards.length === 0) {
    if (!node.lifecycleState || node.lifecycleState === 'completed') {
      nextStatus = 'completed';
    } else if (node.lifecycleState === 'awaiting_author') {
      nextStatus = 'blocked';
    } else if (node.lifecycleState === 'cancelled') {
      nextStatus = node.status;
    } else if (isLiveRun) {
      // Multi-state live DAG nodes must NOT flip to `completed` prematurely before red-team/divergence/deciding.
      nextStatus = 'running';
    } else if (node.lifecycleState === 'partial') {
      nextStatus = 'blocked';
    } else {
      if (node.lifecycleState === 'failed' && errorCards.length === 0) {
        nextLifecycleState = 'synthesizing';
      }
      nextStatus = 'pending';
    }
    nextRetryState = undefined;
    nextErrorReason = errorCards.length > 0 ? errorCards[0]?.errorReason : undefined;
    nextSummaryExcerpt = completedCards[0]?.summaryExcerpt ?? node.summaryExcerpt;
  } else if (errorCards.length > 0 && pendingCards.length === 0 && completedCards.length === 0) {
    nextStatus = node.lifecycleState === 'awaiting_author' ? 'blocked' : 'error';
    nextRetryState = undefined;
    nextErrorReason = errorCards[0]?.errorReason;
    nextSummaryExcerpt = errorCards[0]?.errorReason?.slice(0, 180) ?? node.summaryExcerpt;
  } else if (pendingCards.length > 0) {
    if (node.lifecycleState === 'awaiting_author') {
      nextStatus = 'blocked';
    } else if (!isLiveRun) {
      nextStatus = 'pending';
    }
    nextRetryState = undefined;
    nextErrorReason = errorCards.length > 0 ? errorCards[0]?.errorReason : undefined;
  } else if (pendingCards.length === 0 && completedCards.length === 0 && errorCards.length === 0) {
    nextStatus = node.lifecycleState === 'awaiting_author' ? 'blocked' : 'pending';
    nextRetryState = undefined;
    nextErrorReason = undefined;
  }

  store.upsertNode({
    ...node,
    ...(nextLifecycleState ? { lifecycleState: nextLifecycleState } : {}),
    status: nextStatus,
    coveredByCardIds: completedCards.map((c) => c.cardId),
    ...(completedCards.length > 0 ? { coverageStatus: 'verified' as const } : {}),
    summaryExcerpt: nextSummaryExcerpt,
    errorReason: nextErrorReason,
    retryState: nextRetryState,
    updatedAtMs: Date.now(),
  });
  emitDeepInquiryEvent({
    projectPath: projectRoot,
    runId,
    nodeId,
    kind: 'node-updated',
    ...(nextRetryState ? { retryState: nextRetryState } : {}),
  });
}

/**
 * Validates that the target run, sister card, and DAG node are still active before
 * allowing a steer message to be queued/injected.
 */
export function validateSteerTargetActive(
  store: DeepInquirySqliteStore,
  input: DeepInquirySteerInput,
): DeepInquirySteerResult | null {
  const summary = store.getRunSummary(input.runId);
  if (!summary) {
    return { ok: false, errorCode: 'run-not-found', error: `未找到推演运行：${input.runId}` };
  }
  if (
    summary.status === 'completed' ||
    summary.status === 'stopped' ||
    summary.status === 'error'
  ) {
    return {
      ok: false,
      errorCode: 'run-already-terminated',
      error: '该深度推演已结束或失败，无法继续追加补充指令。',
    };
  }
  if (input.targetCardId) {
    const targetCard = store.getCard(input.targetCardId);
    if (!targetCard || targetCard.runId !== input.runId) {
      return {
        ok: false,
        errorCode: 'card-not-found',
        error: `未找到目标专家卡片：${input.targetCardId}`,
      };
    }
    if (
      targetCard.status === 'error' ||
      targetCard.status === 'completed' ||
      targetCard.status === 'interrupted'
    ) {
      return {
        ok: false,
        errorCode: 'card-already-terminated',
        error: '该专家卡片已终止或失败，无法继续追加补充消息。',
      };
    }
  }
  if (input.targetNodeId) {
    const targetNode = store.getNode(input.targetNodeId);
    if (
      targetNode &&
      targetNode.runId === input.runId &&
      (targetNode.status === 'error' || targetNode.status === 'completed')
    ) {
      return {
        ok: false,
        errorCode: 'card-already-terminated',
        error: '该推演节点已终止或失败，无法继续追加补充消息。',
      };
    }
  }
  return null;
}
