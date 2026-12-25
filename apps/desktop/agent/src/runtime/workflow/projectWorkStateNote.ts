import type { BatchRunState } from '@closure/shared-contracts';
import { findActiveBatchRunForProject } from '../../tool/batch-state';
import { MAX_BG_AUTO_RESUME_ATTEMPTS, type SessionState } from '../../types';
import { renderBgDigestLine } from './eventsAndGuards';
import type {
  BgPendingResultInfo,
  InterruptedTaskLeaderInfo,
} from './types/runtimeOptionsAndLeaderTypes';

export type ProjectWorkStateSummaryProvider = (
  projectPath: string,
  currentSessionId: string,
) => Promise<string | null>;

const PROJECT_WORK_STATE_MAX_CHARS = 2600;

let registeredProjectWorkStateSummaryProvider: ProjectWorkStateSummaryProvider | null = null;

export function registerProjectWorkStateSummaryProvider(
  provider: ProjectWorkStateSummaryProvider | null,
): void {
  registeredProjectWorkStateSummaryProvider = provider;
}

export function getProjectWorkStateSummaryProvider(): ProjectWorkStateSummaryProvider | null {
  return registeredProjectWorkStateSummaryProvider;
}

export function resolveForeignActiveBatchForSession(
  projectPath: string | undefined,
  sessionId: string,
  activeBatch: BatchRunState | undefined,
): BatchRunState | undefined {
  if (activeBatch || !projectPath) return undefined;
  const projectBatch = findActiveBatchRunForProject(projectPath);
  return projectBatch && projectBatch.sessionId && projectBatch.sessionId !== sessionId
    ? projectBatch
    : undefined;
}

export async function loadProjectWorkStateSummaryForNote(input: {
  projectPath?: string;
  sessionId: string;
  preloaded?: string | null;
  provider?: ProjectWorkStateSummaryProvider;
}): Promise<string> {
  if (input.preloaded !== undefined) return clampProjectWorkStateSummary(input.preloaded);
  const provider = input.provider ?? registeredProjectWorkStateSummaryProvider;
  if (!provider || !input.projectPath) return '';
  try {
    return clampProjectWorkStateSummary(await provider(input.projectPath, input.sessionId));
  } catch {
    return '';
  }
}

export function formatShortSessionId(sessionId: string | undefined): string {
  const trimmed = sessionId?.trim() ?? '';
  if (!trimmed) return 'unknown';
  return trimmed.length <= 12 ? trimmed : trimmed.slice(0, 12);
}

export function clampProjectWorkStateSummary(
  raw: string | null | undefined,
  maxChars = PROJECT_WORK_STATE_MAX_CHARS,
): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return '';
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function renderForeignActiveBatchNotice(batch: BatchRunState): string {
  const doneCount = batch.doneSceneIds.length;
  const totalCount = batch.orderedSceneIds.length;
  const owner = formatShortSessionId(batch.sessionId);
  return (
    `【其他会话活跃批量（只读提示）】batchId=${batch.batchId}（原会话 ${batch.sessionId ?? owner}，状态=${batch.status}，进度 ${doneCount}/${totalCount} 场）` +
    '——可调 batch_status 只读查看详情；若需由本会话显式接管继续或收口，可传 takeover: true。'
  );
}

export function renderBgPendingResultsBlock(bgPendingResults: {
  top: readonly BgPendingResultInfo[];
  total: number;
}): string[] {
  const itemLines = bgPendingResults.top.map((task) => {
    const originTag = task.fromOtherSession
      ? ` [来自旧会话 ${formatShortSessionId(task.parentSessionId)}]`
      : '';
    const statusTag = task.status === 'running' ? '（运行中）' : '';
    return `  · ${task.role}${statusTag}（taskId: ${task.taskId}）${originTag}：${renderBgDigestLine(task.digest)}`;
  });
  const countLabel =
    bgPendingResults.total > bgPendingResults.top.length
      ? `（此处列前 ${bgPendingResults.top.length} 条 / 共 ${bgPendingResults.total} 条；其余用 bg_tasks_status 查）`
      : '';
  return [
    `后台任务待领取（spawn_agent_bg 的已完成结果或运行中任务，纯代码盘点）${countLabel}。需要查看或转述给作者时可直接用 bg_task_result(taskId=...) / bg_tasks_status 跨会话查看领取；领取后不再重复列出：`,
    itemLines.join('\n'),
  ];
}

export function renderInterruptedTasksBlock(
  session: SessionState,
  interruptedTasks: { top: readonly InterruptedTaskLeaderInfo[]; total: number },
): string[] {
  const isReadonlyOrDiscuss =
    session.permissionMode === 'readonly' ||
    session.permissionMode === 'discussion' ||
    session.behaviorMode === 'discuss';
  const itemLines = interruptedTasks.top.map((item) => {
    const originTag =
      item.fromOtherSession && item.parentSessionId
        ? ` [来自旧会话 ${formatShortSessionId(item.parentSessionId)}]`
        : '';
    return item.kind === 'chapter-chain'
      ? `  · [写章链] runId: ${item.taskId}（status: ${item.status}）${originTag}：${renderBgDigestLine(item.digest)}`
      : `  · [后台任务] ${item.role}（taskId: ${item.taskId}，status: ${item.status}，已自动续跑 ${item.autoResumeCount}/${MAX_BG_AUTO_RESUME_ATTEMPTS} 次）${originTag}：${renderBgDigestLine(item.digest)}`;
  });
  const countLabel =
    interruptedTasks.total > interruptedTasks.top.length
      ? `（此处列前 ${interruptedTasks.top.length} 条 / 共 ${interruptedTasks.total} 条）`
      : '';
  const guidance = isReadonlyOrDiscuss
    ? '当前处于讨论/只读模式：请勿静默拉起后台任务，应在回复中告知作者这些任务处于中断可恢复状态，询问是否需要继续执行（或由作者在顶部恢复横幅点击「一键复原继续跑」）。'
    : '当前处于执行许可模式：对异常中断的后台任务（kind=后台任务），若与当前上下文衔接或无需作者改方向，你可直接调用 bg_task_resume(taskIds=[...]) 从原断点拉起继续运行（续跑将自动改绑到当前会话），并在回复中简要告知作者已为其续跑；人为取消（aborted）任务切勿擅自恢复。';
  return [`异常中断可恢复工作（纯代码盘点）${countLabel}。${guidance}`, itemLines.join('\n')];
}
