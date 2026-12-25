import path from 'node:path';
import type {
  DeepInquiryControlResult,
  DeepInquiryRunSummary,
  InquirySisterCardView,
  SessionTrackScope,
} from '@closure/shared-contracts';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  formatQuestionWithInstructions,
  resolveLiveNodeInstructions,
} from '@closure/creative-domains/runtime/deepInquiry/authorDecisionHelpers';
import { resolveInquiryRunTrackExecutionContext } from '@closure/creative-domains/runtime/deepInquiry/deepInquiryDualTrackGuard';
import { emitDeepInquiryEvent } from '@closure/creative-domains/runtime/deepInquiry/eventBus';
import { resolveInquiryGenrePreset } from '@closure/creative-domains/runtime/deepInquiry/genreSisterTemplates';
import { isNonRecoverableInterruptedCardReason } from '@closure/creative-domains/runtime/deepInquiry/inquiryRecoveryHelpers';
import { syncNodeStatusFromCards } from '@closure/creative-domains/runtime/deepInquiry/inquiryStateSync';
import { verifySealedCardOnDisk } from '@closure/creative-domains/runtime/deepInquiry/markdownProjector';
import type { DynamicRequestLeaseTracker } from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import {
  canonicalInquiryProjectKey,
  canonicalInquiryRunKey,
  getActiveSisterCardCount,
  registerActiveDeepWork,
  unregisterActiveDeepWork,
} from '@closure/creative-domains/runtime/deepInquiry/multiOpenConcurrency';
import type { RunSisterCardsBatchInput, RunSisterCardsBatchResult } from './sisterNetwork';
import {
  getDeepInquiryStore,
  hasInquiryDbOnDisk,
  isDeepInquiryStoreOpen,
  type DeepInquirySqliteStore,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

interface ActiveCardRetryTask {
  readonly lockKey: string;
  readonly runKey: string;
  readonly projectPath: string;
  readonly runId: string;
  readonly cardId: string;
  readonly nodeId: string;
  readonly workToken: string;
  readonly abortController: AbortController;
  promise: Promise<void>;
}

const activeCardRetryTasks = new Map<string, ActiveCardRetryTask>();
const drainingCardRetryPromises = new Map<string, Promise<void>>();
let retryTaskSeq = 0;

function cardRetryLockKey(projectPath: string, runId: string, cardId: string): string {
  return `${canonicalInquiryRunKey(projectPath, runId)}::${cardId}`;
}

function detachAndTrackDrainingCardRetry(task: ActiveCardRetryTask, reason: string): Promise<void> {
  if (activeCardRetryTasks.get(task.lockKey) === task) {
    activeCardRetryTasks.delete(task.lockKey);
  }
  const draining = task.promise.finally(() => {
    if (drainingCardRetryPromises.get(task.lockKey) === draining) {
      drainingCardRetryPromises.delete(task.lockKey);
    }
  });
  drainingCardRetryPromises.set(task.lockKey, draining);
  if (!task.abortController.signal.aborted) {
    task.abortController.abort(new Error(reason));
  }
  return draining;
}

export function isCardRetryActive(projectPath: string, runId: string, cardId: string): boolean {
  return activeCardRetryTasks.has(cardRetryLockKey(projectPath, runId, cardId));
}

export function hasActiveCardRetryTasks(projectPath?: string, runId?: string): boolean {
  if (!projectPath) return activeCardRetryTasks.size > 0;
  if (runId) {
    const targetRunKey = canonicalInquiryRunKey(projectPath, runId);
    for (const task of activeCardRetryTasks.values()) {
      if (task.runKey === targetRunKey) return true;
    }
    return false;
  }
  const rootKey = canonicalInquiryProjectKey(projectPath);
  const prefix = rootKey.endsWith('/') ? rootKey : `${rootKey}/`;
  for (const task of activeCardRetryTasks.values()) {
    const taskProjKey = canonicalInquiryProjectKey(task.projectPath);
    if (taskProjKey === rootKey || taskProjKey.startsWith(prefix)) return true;
  }
  return false;
}

export async function drainCardRetryTasksForRun(projectPath: string, runId: string): Promise<void> {
  const targetRunKey = canonicalInquiryRunKey(projectPath, runId);
  const pending: Promise<void>[] = [];
  for (const task of activeCardRetryTasks.values()) {
    if (task.runKey === targetRunKey) pending.push(task.promise);
  }
  for (const [lockKey, draining] of drainingCardRetryPromises.entries()) {
    if (lockKey.startsWith(`${targetRunKey}::`)) pending.push(draining);
  }
  if (pending.length > 0) await Promise.allSettled(pending);
}

export function abortCardRetryTasksForRun(
  projectPath: string,
  runId: string,
  reason: string,
): Promise<void> {
  const targetRunKey = canonicalInquiryRunKey(projectPath, runId);
  const pending: Promise<void>[] = [];
  for (const task of [...activeCardRetryTasks.values()]) {
    if (task.runKey === targetRunKey) {
      pending.push(detachAndTrackDrainingCardRetry(task, reason));
    }
  }
  for (const [lockKey, draining] of [...drainingCardRetryPromises.entries()]) {
    if (lockKey.startsWith(`${targetRunKey}::`)) pending.push(draining);
  }
  return pending.length > 0 ? Promise.allSettled(pending).then(() => undefined) : Promise.resolve();
}

export async function abortAndDrainMatchingCardRetryTasks(
  matchProject: (projectPath: string) => boolean,
  timeoutMs: number,
): Promise<void> {
  const pending: Promise<void>[] = [];
  for (const task of [...activeCardRetryTasks.values()]) {
    if (!matchProject(task.projectPath)) continue;
    pending.push(detachAndTrackDrainingCardRetry(task, 'project-teardown'));
  }
  for (const [lockKey, draining] of [...drainingCardRetryPromises.entries()]) {
    const firstSep = lockKey.indexOf('::');
    if (firstSep > 0 && matchProject(lockKey.slice(0, firstSep))) pending.push(draining);
  }
  if (pending.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function resetNodeAndCardsForRetryNode(
  store: DeepInquirySqliteStore,
  runId: string,
  nodeId: string,
  nowMs = Date.now(),
): { ok: true } | { ok: false; error: string } {
  const node = store.getNode(nodeId);
  if (!node || node.runId !== runId) return { ok: false, error: `未找到节点：${nodeId}` };
  store.upsertNode({
    ...node,
    status: 'pending',
    lifecycleState: 'planning',
    errorReason: undefined,
    summaryExcerpt: undefined,
    updatedAtMs: nowMs,
  });
  for (const card of store.listCards(runId)) {
    if (
      card.nodeId === node.nodeId &&
      card.status !== 'completed' &&
      !(card.status === 'interrupted' && isNonRecoverableInterruptedCardReason(card.errorReason))
    ) {
      store.upsertCard({ ...card, status: 'pending', errorReason: undefined, updatedAtMs: nowMs });
    }
  }
  return { ok: true };
}

export interface LiveRunRetryBinding {
  readonly abortSignal: AbortSignal;
  readonly leaseTracker: DynamicRequestLeaseTracker;
  readonly isPauseRequested: () => boolean;
}

export interface RetryInquiryCardsDeps {
  readonly runSisterCardsBatch: (
    input: RunSisterCardsBatchInput,
  ) => Promise<RunSisterCardsBatchResult>;
  readonly createLeaseTracker: (opts: {
    unlimitedCeiling: boolean;
    softCeilingTokens?: number;
    initialSettledTokens: number;
  }) => DynamicRequestLeaseTracker;
  readonly runWithoutObserver: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly logError: (meta: Record<string, unknown>, msg: string) => void;
}

export interface RetryInquiryCardsParams {
  readonly projectPath: string;
  readonly runId: string;
  readonly cardId?: string;
  readonly requestedTrack?: SessionTrackScope;
  readonly targetChapterId?: string;
  readonly liveBinding?: LiveRunRetryBinding;
  readonly isRunLive: () => boolean;
  readonly awaitStoppingDrain: () => Promise<void>;
  readonly isRunAdultRestricted: (
    store: DeepInquirySqliteStore,
    summary: DeepInquiryRunSummary,
  ) => boolean;
  readonly deps: RetryInquiryCardsDeps;
}

export function retryInquiryCards(params: RetryInquiryCardsParams): DeepInquiryControlResult {
  const projectRoot = path.resolve(params.projectPath);
  assertNotShowcaseSandboxWrite({ projectPath: projectRoot });
  assertNotShowcaseSandboxBilling({ projectPath: projectRoot });

  if (!isDeepInquiryStoreOpen(projectRoot) && !hasInquiryDbOnDisk(projectRoot)) {
    return { ok: false, error: `未找到推演运行：${params.runId}` };
  }

  const store = getDeepInquiryStore(projectRoot);
  const summary = store.getRunSummary(params.runId);
  const config = store.getRunConfig(params.runId);
  if (!summary || !config) return { ok: false, error: `未找到推演运行：${params.runId}` };

  const trackCtx = resolveInquiryRunTrackExecutionContext({
    projectRoot,
    storedRatingTrack: summary.ratingTrack ?? config.ratingTrack,
    targetChapterId: summary.targetChapterId ?? config.targetChapterId ?? params.targetChapterId,
    asOfEpisodeId: config.asOfEpisodeId,
    sourceSessionId: summary.sourceSessionId ?? config.sourceSessionId,
    requestedTrack: params.requestedTrack,
  });
  if (!trackCtx.allowAdult && params.isRunAdultRestricted(store, summary)) {
    return { ok: false, error: `未找到推演运行：${params.runId}` };
  }

  const cancelledNodeIds = new Set(
    store
      .listNodes(params.runId)
      .filter((n) => n.lifecycleState === 'cancelled')
      .map((n) => n.nodeId),
  );

  const targets: InquirySisterCardView[] = [];
  const requestedCardId = params.cardId?.trim();
  if (requestedCardId) {
    const card = store.getCard(requestedCardId);
    if (!card || card.runId !== params.runId) {
      return { ok: false, error: `card-not-found:${requestedCardId}`, run: summary };
    }
    if (card.status === 'completed' || verifySealedCardOnDisk(projectRoot, card).verified) {
      return { ok: false, error: 'card-not-retryable:completed', run: summary };
    }
    const lockKey = cardRetryLockKey(projectRoot, params.runId, card.cardId);
    if (activeCardRetryTasks.has(lockKey)) return { ok: true, run: summary };
    if (cancelledNodeIds.has(card.nodeId)) {
      return { ok: false, error: 'card-not-retryable:cancelled-node', run: summary };
    }
    if (card.status === 'interrupted' && isNonRecoverableInterruptedCardReason(card.errorReason)) {
      return { ok: false, error: 'card-not-retryable:discarded', run: summary };
    }
    const isEligible =
      card.status === 'error' ||
      (card.status === 'interrupted' && !isNonRecoverableInterruptedCardReason(card.errorReason));
    if (!isEligible) return { ok: false, error: `card-not-retryable:${card.status}`, run: summary };
    targets.push(card);
  } else {
    for (const card of store.listCards(params.runId)) {
      if (cancelledNodeIds.has(card.nodeId) || card.status !== 'error') continue;
      if (verifySealedCardOnDisk(projectRoot, card).verified) continue;
      if (activeCardRetryTasks.has(cardRetryLockKey(projectRoot, params.runId, card.cardId)))
        continue;
      targets.push(card);
    }
    if (targets.length === 0) {
      return hasActiveCardRetryTasks(projectRoot, params.runId)
        ? { ok: true, run: summary }
        : { ok: false, error: 'no-retryable-error-cards', run: summary };
    }
  }

  const nowMs = Date.now();
  const runKey = canonicalInquiryRunKey(projectRoot, params.runId);
  const liveBinding = params.liveBinding;
  const abortController = new AbortController();
  const onParentAbort = () => {
    if (!abortController.signal.aborted) {
      abortController.abort(liveBinding?.abortSignal.reason ?? new Error('parent-run-aborted'));
    }
  };
  if (liveBinding) {
    if (liveBinding.abortSignal.aborted) onParentAbort();
    else liveBinding.abortSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  const affectedNodeIds = new Set<string>();
  const queuedCards: InquirySisterCardView[] = [];
  for (const card of targets) {
    queuedCards.push(
      store.upsertCard({
        ...card,
        status: 'pending',
        streamingText: undefined,
        errorReason: undefined,
        retryState: undefined,
        updatedAtMs: nowMs,
      }),
    );
    affectedNodeIds.add(card.nodeId);
  }

  const workToken = `card-retry:${params.runId}#${++retryTaskSeq}`;
  const tasks: ActiveCardRetryTask[] = queuedCards.map((card) => ({
    lockKey: cardRetryLockKey(projectRoot, params.runId, card.cardId),
    runKey,
    projectPath: projectRoot,
    runId: params.runId,
    cardId: card.cardId,
    nodeId: card.nodeId,
    workToken,
    abortController,
    promise: Promise.resolve(),
  }));
  for (const task of tasks) activeCardRetryTasks.set(task.lockKey, task);
  registerActiveDeepWork('inquiry', projectRoot, workToken);
  for (const nodeId of affectedNodeIds) {
    syncNodeStatusFromCards(store, projectRoot, params.runId, nodeId, {
      isLiveRun: Boolean(liveBinding),
    });
  }
  emitDeepInquiryEvent({ projectPath: projectRoot, runId: params.runId, kind: 'run-updated' });

  const batchPromise = params.deps.runWithoutObserver(async () => {
    try {
      if (!liveBinding) await params.awaitStoppingDrain();
      if (abortController.signal.aborted || !store.isOpen() || !isDeepInquiryStoreOpen(projectRoot))
        return;

      const latestSummary = store.getRunSummary(params.runId);
      const latestConfig = store.getRunConfig(params.runId);
      if (!latestSummary || !latestConfig) return;

      const leaseTracker =
        liveBinding?.leaseTracker ??
        params.deps.createLeaseTracker({
          unlimitedCeiling: latestSummary.unlimitedCeiling,
          softCeilingTokens: latestSummary.softCeilingTokens,
          initialSettledTokens: latestSummary.tokensSettled,
        });
      const resolvedGenre = resolveInquiryGenrePreset({
        rootQuestion: latestSummary.rootQuestion,
        scenarioId: latestConfig.scenarioId,
        requestedPreset: latestSummary.genrePreset,
        projectPath: projectRoot,
      });
      const liveLimits = store.getRunLimits(params.runId);
      const cardsByNode = new Map<string, InquirySisterCardView[]>();
      for (const card of queuedCards) {
        const list = cardsByNode.get(card.nodeId) ?? [];
        list.push(card);
        cardsByNode.set(card.nodeId, list);
      }

      for (const [nodeId, nodeCards] of cardsByNode.entries()) {
        if (
          abortController.signal.aborted ||
          !store.isOpen() ||
          !isDeepInquiryStoreOpen(projectRoot)
        )
          break;
        const node = store.getNode(nodeId);
        const scopedQuestion = formatQuestionWithInstructions(
          node?.question ?? latestSummary.rootQuestion,
          resolveLiveNodeInstructions(
            store,
            params.runId,
            nodeId,
            store.getRunUserInstructions(params.runId),
            node?.userInstructions,
          ),
        );
        await params.deps.runSisterCardsBatch({
          projectPath: projectRoot,
          runId: params.runId,
          artifactDirRelPath: latestSummary.artifactDirRelPath,
          rootQuestion: scopedQuestion,
          genrePreset: resolvedGenre,
          cards: nodeCards,
          sisterParallel: liveLimits.sisterParallel,
          materialDocIds: latestConfig.materialDocIds,
          asOfEpisodeId: latestConfig.asOfEpisodeId,
          povCharacterId: latestConfig.povCharacterId,
          enableWebResearch: latestConfig.enableWebResearch,
          roleModels: latestConfig.roleModels,
          allowAdult: trackCtx.allowAdult,
          effectiveRatingTrack: trackCtx.effectiveRatingTrack,
          sessionTrackScope: trackCtx.sessionTrackScope,
          ...(trackCtx.targetChapterId ? { targetChapterId: trackCtx.targetChapterId } : {}),
          ...(trackCtx.canonMemoryPolicy ? { canonMemoryPolicy: trackCtx.canonMemoryPolicy } : {}),
          leaseTracker,
          leaseCategory: 'sister',
          signal: abortController.signal,
          shouldPause: () =>
            abortController.signal.aborted || Boolean(liveBinding?.isPauseRequested()),
          isLiveRun: params.isRunLive(),
        });
      }
    } catch (err) {
      if (!abortController.signal.aborted) {
        params.deps.logError(
          { runId: params.runId, err: err instanceof Error ? err.message : String(err) },
          'deep-inquiry: retry-card background task failed',
        );
      }
    } finally {
      if (liveBinding) liveBinding.abortSignal.removeEventListener('abort', onParentAbort);
      for (const task of tasks) {
        if (activeCardRetryTasks.get(task.lockKey) === task)
          activeCardRetryTasks.delete(task.lockKey);
      }
      if (store.isOpen() && isDeepInquiryStoreOpen(projectRoot)) {
        try {
          if (abortController.signal.aborted) {
            for (const card of queuedCards) {
              const cur = store.getCard(card.cardId);
              if (
                cur &&
                (cur.status === 'pending' || cur.status === 'running' || cur.status === 'retrying')
              ) {
                store.upsertCard({
                  ...cur,
                  status: 'interrupted',
                  retryState: undefined,
                  updatedAtMs: Date.now(),
                });
              }
            }
          }
          const stillLive = params.isRunLive();
          for (const nodeId of affectedNodeIds) {
            syncNodeStatusFromCards(store, projectRoot, params.runId, nodeId, {
              isLiveRun: stillLive,
            });
          }
          if (!stillLive && !hasActiveCardRetryTasks(projectRoot, params.runId)) {
            store.updateRun(params.runId, {
              activeSistersCount: getActiveSisterCardCount(projectRoot, params.runId),
            });
          }
          emitDeepInquiryEvent({
            projectPath: projectRoot,
            runId: params.runId,
            kind: 'gap-tree-updated',
          });
          emitDeepInquiryEvent({
            projectPath: projectRoot,
            runId: params.runId,
            kind: 'run-updated',
          });
        } catch {
          /* store closed during teardown — never reopen inquiry.sqlite */
        }
      }
      unregisterActiveDeepWork('inquiry', projectRoot, workToken);
    }
  });

  for (const task of tasks) task.promise = batchPromise;
  return { ok: true, run: store.getRunSummary(params.runId) };
}
