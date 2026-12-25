import { existsSync } from 'node:fs';
import path from 'node:path';
import type {
  InterruptedWorkItem,
  RecoverInterruptedWorkAction,
  RecoverInterruptedWorkFailure,
  RecoverInterruptedWorkResult,
} from '@closure/shared-contracts';
import { listProjects } from '@closure/storage-engine/db/projectRepository';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { sanitizeIncidentText } from '../../observability/runtimeIncidentInbox';
import {
  rehydrateShadowWorkspaceRegistration,
  resolveShadowWorkspaceContext,
} from '@closure/creative-domains/runtime/deepInquiry/branchShadowWorkspace';
import { controlInquiryRun } from './inquiryGraphV20';
import {
  isNonRecoverableInterruptedCardReason,
  rehydrateProjectShadowWorkspacesFromStore,
} from '@closure/creative-domains/runtime/deepInquiry/inquiryRecoveryHelpers';
import {
  closeDeepInquiryStore,
  getDeepInquiryStore,
  hasInquiryDbOnDisk,
  isDeepInquiryStoreOpen,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

/**
 * Startup Crash Reconciliation across all registered projects that already
 * contain `.closure/inquiry/inquiry.sqlite` on disk. Never creates empty DBs
 * on projects that haven't used Deep Inquiry, and releases transient handles
 * on unopened projects so Windows never holds unused WAL file locks!
 */
export function reconcileAllStaleDeepInquiryWorkOnStartup(): {
  reconciledRuns: number;
  reconciledReadingSessions: number;
} {
  let reconciledRuns = 0;
  let reconciledReadingSessions = 0;
  let projects: Array<{ path?: string; deletedAt?: string }> = [];
  try {
    projects = listProjects();
  } catch {
    return { reconciledRuns: 0, reconciledReadingSessions: 0 };
  }
  for (const proj of projects) {
    if (!proj.path || proj.deletedAt || !hasInquiryDbOnDisk(proj.path)) continue;
    const wasOpen = isDeepInquiryStoreOpen(proj.path);
    try {
      const store = getDeepInquiryStore(proj.path, { reconcileOrphansOnOpen: false });
      const res = store.reconcileOrphanedWork(Date.now());
      reconciledRuns += res.reconciledRuns;
      reconciledReadingSessions += res.reconciledReadingSessions;
      const resolvedProjectRoot = path.resolve(proj.path);
      if (!isShowcaseSandboxTarget({ projectDir: resolvedProjectRoot })) {
        rehydrateProjectShadowWorkspacesFromStore({
          projectRoot: resolvedProjectRoot,
          store,
          resolveEffectiveRatingTrack: (root) => resolveProjectEffectiveRatingTrack(root).track,
          resolveShadowWorkspaceContext,
          rehydrateShadowWorkspaceRegistration,
        });
      }
    } catch {
      // Ignore inaccessible project path during startup scan.
    } finally {
      if (!wasOpen) {
        try {
          closeDeepInquiryStore(proj.path);
        } catch {
          // Ignore close error on broken handle.
        }
      }
    }
  }
  return { reconciledRuns, reconciledReadingSessions };
}

/**
 * L5 Resumability Center Listing: surfaces `'interrupted'` Deep Inquiry runs (`'deep-inquiry'`)
 * and Deep Reading sessions (`'deep-read'`) for `agent:list-interrupted-work`.
 */
export function listInterruptedDeepWorkForProject(projectPath: string): InterruptedWorkItem[] {
  const root = path.resolve(projectPath);
  if (!hasInquiryDbOnDisk(root)) return [];

  const store = getDeepInquiryStore(root);
  const items: InterruptedWorkItem[] = [];

  for (const run of store.listRuns()) {
    if (run.archivedAtMs) continue;
    if (run.status !== 'interrupted' && run.status !== 'error' && run.status !== 'partial')
      continue;
    const nodes = store.listNodes(run.runId);
    const cards = store.listCards(run.runId);
    const hasPlanOnDisk = existsSync(path.join(root, run.artifactDirRelPath, '01-plan.md'));
    if (run.status === 'error' && nodes.length === 0 && cards.length === 0 && !hasPlanOnDisk) {
      continue;
    }
    const completedCards = cards.filter((c) => c.status === 'completed').length;
    const totalCards = Math.max(cards.length, nodes.length, 1);
    const completedNodes = nodes.filter((n) => n.status === 'completed').length;
    const failedNode = nodes.find((n) => n.status === 'error' || n.lifecycleState === 'failed');
    const failedCard = cards.find(
      (c) =>
        c.status === 'error' ||
        (c.status === 'interrupted' &&
          Boolean(c.errorReason) &&
          !isNonRecoverableInterruptedCardReason(c.errorReason)),
    );
    const branchMeta = store.getRunBranchMetadata(run.runId);
    const hasPausedShadowBranch =
      branchMeta?.workspaceMode === 'branch_workspace' &&
      ((branchMeta.mergeStatus === 'active' &&
        Boolean(branchMeta.shadowWorkspacePath || branchMeta.branchName)) ||
        (branchMeta.mergeStatus === 'failed' && Boolean(branchMeta.shadowWorkspacePath)));
    if (run.status === 'partial' && !failedNode && !failedCard && !hasPausedShadowBranch) {
      continue;
    }
    const rawReason = failedNode?.errorReason ?? failedCard?.errorReason;
    const reasonText = rawReason
      ? sanitizeIncidentText(rawReason, { stripAdultOnly: true, maxChars: 120 })
      : '';
    const autoResumeCount = store.getRunConfig(run.runId)?.autoResumeCount ?? 0;

    items.push({
      id: run.runId,
      kind: 'deep-inquiry',
      projectPath: root,
      title: run.title,
      status: run.status,
      updatedAt: run.updatedAtMs,
      completedNodeCount: Math.max(completedCards, completedNodes),
      totalNodeCount: totalCards,
      ...(failedNode ? { failedNodeId: failedNode.nodeId } : {}),
      autoResumeCount,
      resumable: true,
      detail:
        run.status === 'error'
          ? `深度推演在「${run.currentPhase}」阶段失败${reasonText ? `（${reasonText}）` : ''}（已封存 ${completedCards}/${cards.length} 张卡片，可无损断点续跑）`
          : run.status === 'partial'
            ? !failedNode && !failedCard && hasPausedShadowBranch
              ? `深度推演影子分支写入暂停（${branchMeta?.branchName ? `分支 ${branchMeta.branchName}，` : ''}已封存 ${completedCards}/${cards.length} 张卡片，可无损续跑分支落盘）`
              : `深度推演部分节点失败${reasonText ? `（${reasonText}）` : ''}（已封存 ${completedCards}/${cards.length} 张卡片，可无损续跑失败节点）`
            : `深度推演在「${run.currentPhase}」阶段中断（已封存 ${completedCards}/${cards.length} 张卡片，可无损断点续跑）`,
    });
  }

  for (const session of store.listReadingSessions()) {
    if (session.status !== 'interrupted') continue;
    items.push({
      id: session.sessionId,
      kind: 'deep-read',
      projectPath: root,
      title: session.title,
      status: 'interrupted',
      updatedAt: session.updatedAtMs,
      completedNodeCount: session.turnCount,
      totalNodeCount: Math.max(session.turnCount + 1, 1),
      resumable: true,
      detail: `深度共读在「${session.currentAction ?? 'overview'}」阶段中断（已完成 ${session.turnCount} 轮笔记）`,
    });
  }

  return items.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * L5 Resumability Center Recovery: resumes (`'resume'`) or dismisses (`'dismiss'`)
 * interrupted `'deep-inquiry'` and `'deep-read'` items!
 */
export async function recoverInterruptedDeepWork(input: {
  projectPath: string;
  itemIds: string[];
  kind?: 'deep-inquiry' | 'deep-read';
  action?: RecoverInterruptedWorkAction;
}): Promise<RecoverInterruptedWorkResult> {
  const root = path.resolve(input.projectPath);
  const action = input.action ?? 'resume';
  const resumedIds: string[] = [];
  const dismissedIds: string[] = [];
  const failed: RecoverInterruptedWorkFailure[] = [];

  if (!hasInquiryDbOnDisk(root)) {
    for (const id of input.itemIds) {
      failed.push({
        id,
        ...(input.kind ? { kind: input.kind } : {}),
        error: '当前项目不存在深度推演断点数据库',
      });
    }
    return { ok: failed.length === 0, resumedIds, dismissedIds, failed };
  }

  const store = getDeepInquiryStore(root);

  for (const itemId of input.itemIds) {
    const run =
      input.kind === undefined || input.kind === 'deep-inquiry'
        ? store.getRunSummary(itemId)
        : undefined;

    if (run) {
      if (action === 'dismiss') {
        if (run.status === 'stopped' || run.status === 'completed') {
          dismissedIds.push(itemId);
          continue;
        }
        const stopped = await controlInquiryRun({
          projectPath: root,
          runId: itemId,
          action: 'stop',
        });
        if (stopped.ok) {
          dismissedIds.push(itemId);
        } else {
          failed.push({
            id: itemId,
            kind: 'deep-inquiry',
            error: stopped.error ?? '忽略深度推演失败',
          });
        }
        continue;
      }

      if (
        run.status === 'running' ||
        run.status === 'completed' ||
        run.status === 'awaiting-author'
      ) {
        resumedIds.push(itemId);
        continue;
      }

      const resumed = await controlInquiryRun({
        projectPath: root,
        runId: itemId,
        action: 'resume',
      });
      if (resumed.ok) {
        resumedIds.push(itemId);
      } else {
        failed.push({
          id: itemId,
          kind: 'deep-inquiry',
          error: resumed.error ?? '恢复深度推演失败',
        });
      }
      continue;
    }

    const session =
      input.kind === undefined || input.kind === 'deep-read'
        ? store.getReadingSession(itemId)
        : undefined;

    if (session) {
      if (action === 'dismiss') {
        if (session.status !== 'completed' && session.status !== 'paused') {
          store.updateReadingSession(itemId, { status: 'paused' });
        }
        dismissedIds.push(itemId);
        continue;
      }
      if (session.status !== 'completed' && session.status !== 'active') {
        store.updateReadingSession(itemId, { status: 'active' });
      }
      resumedIds.push(itemId);
      continue;
    }

    failed.push({
      id: itemId,
      ...(input.kind ? { kind: input.kind } : {}),
      error: `未找到深度推演或共读记录：${itemId}`,
    });
  }

  return {
    ok: failed.length === 0,
    resumedIds,
    dismissedIds,
    failed,
  };
}
