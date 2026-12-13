import { z } from 'zod';
import { defineTool } from './define';
import { getBgTaskRegistry, isSameBgProjectPath, type BgTaskRecord } from '../runtime/bgTasks';
import { getSession, loadSession } from '../agent/session';
import { MAX_BG_AUTO_RESUME_ATTEMPTS, type ResumeBgTaskResult } from '../types';

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 时 ${minutes % 60} 分`;
}

const STATUS_LABELS: Record<BgTaskRecord['status'], string> = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  aborted: '已取消',
  interrupted: '已中断（应用重启）',
};

function shortSessionTag(sessionId: string): string {
  const trimmed = sessionId.trim();
  return trimmed.length <= 12 ? trimmed : trimmed.slice(0, 12);
}

function isChildCallerSession(sessionId: string): boolean {
  return getSession(sessionId)?.sessionRole === 'child';
}

function canAccessBgRecord(
  record: BgTaskRecord | undefined,
  ctx: { sessionId: string; projectPath?: string },
): record is BgTaskRecord {
  if (!record) return false;
  if (record.parentSessionId === ctx.sessionId) return true;
  if (isChildCallerSession(ctx.sessionId)) return false;
  return Boolean(ctx.projectPath) && isSameBgProjectPath(record.projectPath, ctx.projectPath!);
}

function describeRecord(record: BgTaskRecord, now: number, currentSessionId: string): string {
  const originLabel =
    record.parentSessionId !== currentSessionId
      ? ` [来自旧会话 ${shortSessionTag(record.parentSessionId)}]`
      : '';
  const parts = [
    `- [${STATUS_LABELS[record.status]}] ${record.role}（taskId: ${record.taskId}）${originLabel}`,
    `  任务: ${record.promptDigest}${record.promptDigest.length >= 120 ? '…' : ''}`,
  ];
  if (record.status === 'running') {
    parts.push(`  已运行 ${formatDuration(now - record.startedAt)}`);
  } else {
    parts.push(`  用时 ${formatDuration(record.updatedAt - record.startedAt)}`);
  }
  if (record.status === 'failed' && record.error) {
    parts.push(`  失败原因: ${record.error}`);
  }
  if (record.status === 'completed' && record.claimed) {
    parts.push('  （结果已领取）');
  }
  return parts.join('\n');
}

// ── bg_tasks_status：枚举本会话或同项目后台任务 ──

export const bgTasksStatusTool = defineTool({
  id: 'bg_tasks_status',
  description:
    'List background tasks (running, completed, failed, cancelled, or interrupted) for this session or across all sessions in the current project with taskId, owner session, role, elapsed time, and summary. Pass scope="project" to inspect all same-project tasks, or omit scope to list this session first and fall back to same-project tasks when this session has none.',
  parameters: z.object({
    scope: z
      .enum(['session', 'project'])
      .optional()
      .describe(
        'Scope of tasks to list: "session" for only the current session, or "project" for all sessions in the current project.',
      ),
  }),
  async execute(params, ctx) {
    const registry = getBgTaskRegistry();
    if (ctx.projectPath) registry.hydrateProject(ctx.projectPath);
    const isChild = isChildCallerSession(ctx.sessionId);
    const sessionRecords = registry.listByParent(ctx.sessionId);
    const projectRecords =
      !isChild && ctx.projectPath ? registry.listByProject(ctx.projectPath) : sessionRecords;
    const effectiveScope: 'session' | 'project' =
      !isChild &&
      (params.scope === 'project' ||
        (params.scope === undefined && sessionRecords.length === 0 && projectRecords.length > 0))
        ? 'project'
        : 'session';
    const records = effectiveScope === 'project' ? projectRecords : sessionRecords;
    if (records.length === 0) {
      return {
        title: 'bg_tasks_status',
        output: '当前没有后台任务。需要长活并行时用 spawn_agent_bg 派发（立即返回，不阻塞对话）。',
        metadata: { scope: effectiveScope, tasks: [] },
      };
    }
    const now = Date.now();
    const scopePrefix = effectiveScope === 'project' ? '当前项目' : '当前会话';
    const lines = [
      `${scopePrefix}共 ${records.length} 个后台任务（运行中 ${records.filter((r) => r.status === 'running').length} 个）：`,
      ...records.map((record) => describeRecord(record, now, ctx.sessionId)),
    ];
    if (effectiveScope === 'session' && projectRecords.length > sessionRecords.length) {
      const otherCount = projectRecords.length - sessionRecords.length;
      lines.push(`同项目其他会话另有 ${otherCount} 个后台任务——传 scope="project" 可查看全部。`);
    }
    const claimable = records.filter((r) => r.status === 'completed' && !r.claimed);
    if (claimable.length > 0) {
      lines.push(
        `有 ${claimable.length} 个已完成任务待领取结果——调 bg_task_result 传对应 taskId。`,
      );
    }
    return {
      title: 'bg_tasks_status',
      output: lines.join('\n'),
      metadata: {
        scope: effectiveScope,
        tasks: records.map((r) => ({
          taskId: r.taskId,
          parentSessionId: r.parentSessionId,
          fromOtherSession: r.parentSessionId !== ctx.sessionId,
          childSessionId: r.childSessionId,
          role: r.role,
          status: r.status,
          startedAt: r.startedAt,
          notify: r.notify,
          claimed: r.claimed ?? false,
        })),
      },
    };
  },
});

// ── bg_task_result：领取完整结果（支持同项目跨会话领取）──

export const bgTaskResultTool = defineTool({
  id: 'bg_task_result',
  description:
    'Retrieve the full output of a completed background task by taskId (supports claiming tasks created by peer sessions in the same project). Reports current status if still running, or failure/cancellation details otherwise; claimed results can be read again.',
  parameters: z.object({
    taskId: z.string().min(1).describe('Background task ID from spawn_agent_bg or bg_tasks_status'),
  }),
  async execute(params, ctx) {
    const registry = getBgTaskRegistry();
    if (ctx.projectPath) registry.hydrateProject(ctx.projectPath);
    const record = registry.get(params.taskId);
    if (!canAccessBgRecord(record, ctx)) {
      return {
        title: 'bg_task_result',
        output: '找不到这个后台任务。用 bg_tasks_status 查看当前项目任务的 taskId 后重试。',
        metadata: { ok: false, reason: 'not-found' },
      };
    }
    const fromOtherSession = record.parentSessionId !== ctx.sessionId;
    if (record.status === 'running') {
      return {
        title: 'bg_task_result',
        output: `后台任务（${record.role}）仍在运行，已运行 ${formatDuration(Date.now() - record.startedAt)}。等它完成后再来领取；期间你可以继续其他工作。`,
        metadata: {
          ok: false,
          reason: 'running',
          taskId: record.taskId,
          parentSessionId: record.parentSessionId,
          fromOtherSession,
        },
      };
    }
    if (record.status === 'failed') {
      return {
        title: 'bg_task_result',
        output: `后台任务（${record.role}）失败了：${record.error ?? '未知原因'}。可用 bg_task_resume 尝试从断点继续运行，或重新派发（spawn_agent_bg）。`,
        metadata: {
          ok: false,
          reason: 'failed',
          taskId: record.taskId,
          parentSessionId: record.parentSessionId,
          fromOtherSession,
        },
      };
    }
    if (record.status === 'aborted') {
      return {
        title: 'bg_task_result',
        output: `后台任务（${record.role}）已被取消，没有结果。需要的话重新派发。`,
        metadata: {
          ok: false,
          reason: 'aborted',
          taskId: record.taskId,
          parentSessionId: record.parentSessionId,
          fromOtherSession,
        },
      };
    }
    if (record.status === 'interrupted') {
      return {
        title: 'bg_task_result',
        output: `后台任务（${record.role}）因应用异常退出或重启尚未完成，可用 bg_task_resume 从断点继续运行，或请作者在界面点击「继续」。`,
        metadata: {
          ok: false,
          reason: 'interrupted',
          taskId: record.taskId,
          parentSessionId: record.parentSessionId,
          fromOtherSession,
        },
      };
    }
    const claim = registry.markClaimed(record.taskId);
    const already = claim.ok && claim.alreadyClaimed;
    const content = record.result?.content ?? '';
    const originNote = fromOtherSession
      ? `（来自同项目会话 ${shortSessionTag(record.parentSessionId)}）`
      : '';
    return {
      title: 'bg_task_result',
      output: [
        already
          ? `后台任务（${record.role}）${originNote}的结果（此前已领取过，再次给出）：`
          : `后台任务（${record.role}）${originNote}已完成，完整结果如下：`,
        '',
        content || '（子代理没有返回内容。）',
      ].join('\n'),
      metadata: {
        taskId: record.taskId,
        parentSessionId: record.parentSessionId,
        fromOtherSession,
        childSessionId: record.childSessionId,
        role: record.role,
        status: record.status,
        claimed: true,
      },
    };
  },
});

// ── bg_task_cancel：取消一个在跑的后台任务（支持同项目跨会话取消）──

export const bgTaskCancelTool = defineTool({
  id: 'bg_task_cancel',
  description:
    'Cancel a currently running background task by taskId (supports cancelling tasks created by peer sessions in the same project). Already completed or cancelled tasks report their current status without error.',
  parameters: z.object({
    taskId: z.string().min(1).describe('Background task ID to cancel'),
  }),
  async execute(params, ctx) {
    const registry = getBgTaskRegistry();
    if (ctx.projectPath) registry.hydrateProject(ctx.projectPath);
    const record = registry.get(params.taskId);
    if (!canAccessBgRecord(record, ctx)) {
      return {
        title: 'bg_task_cancel',
        output: '找不到这个后台任务。用 bg_tasks_status 查看当前项目任务的 taskId 后重试。',
        metadata: { ok: false, reason: 'not-found' },
      };
    }
    const result = registry.cancel(record.taskId);
    if (!result.ok) {
      return {
        title: 'bg_task_cancel',
        output: `后台任务（${record.role}）当前状态是「${STATUS_LABELS[record.status]}」，无需取消。`,
        metadata: {
          ok: false,
          reason: result.reason,
          taskId: record.taskId,
          parentSessionId: record.parentSessionId,
          status: record.status,
        },
      };
    }
    return {
      title: 'bg_task_cancel',
      output: `已发出取消指令，后台任务（${record.role}）正在停止。它已跑出的部分进度会保留在它的会话里，但不会有最终结果。`,
      metadata: {
        ok: true,
        taskId: record.taskId,
        parentSessionId: record.parentSessionId,
        role: record.role,
      },
    };
  },
});

// ── bg_task_resume：从已落盘子会话断点拉起异常中断/失败的后台任务 ──

export const bgTaskResumeTool = defineTool({
  id: 'bg_task_resume',
  description:
    'Resume one or more interrupted or failed background tasks from their saved checkpoint, preserving prior research and turn progress without restarting from scratch. Author-cancelled tasks cannot be auto-resumed (max 2 auto-resumes per task); in discussion or read-only modes, ask the author first.',
  parameters: z
    .object({
      taskId: z.string().min(1).optional().describe('Single background task ID to resume'),
      taskIds: z
        .array(z.string().min(1))
        .min(1)
        .max(10)
        .optional()
        .describe('List of background task IDs to resume'),
      additionalPrompt: z
        .string()
        .max(2000)
        .optional()
        .describe('Optional follow-up instruction appended for remaining steps'),
    })
    .refine((v) => Boolean(v.taskId || (v.taskIds && v.taskIds.length > 0)), {
      message: 'taskId 或 taskIds 至少提供一项',
    }),
  async execute(params, ctx) {
    const session =
      getSession(ctx.sessionId) ??
      (ctx.projectPath ? loadSession(ctx.sessionId, ctx.projectPath) : undefined);
    if (!session) {
      return {
        title: 'bg_task_resume',
        output:
          '当前会话上下文不可用，无法安全核验执行权限，请稍后重试或由作者直接在界面点击「继续」。',
        metadata: { ok: false, reason: 'session-unavailable' },
      };
    }
    if (isChildCallerSession(ctx.sessionId) || session.sessionRole === 'child') {
      return {
        title: 'bg_task_resume',
        output: '子代理会话不允许续跑或接管后台任务，请返回主对话会话操作。',
        metadata: { ok: false, reason: 'child-session-forbidden' },
      };
    }
    const permissionMode = session.permissionMode;
    const behaviorMode = session.behaviorMode;
    if (
      permissionMode === 'readonly' ||
      permissionMode === 'discussion' ||
      behaviorMode === 'discuss'
    ) {
      return {
        title: 'bg_task_resume',
        output:
          '当前处于只读/讨论模式，已拦截静默拉起后台任务。请先在回复中告知作者有哪些后台任务异常中断，征得作者同意并切换到常规/执行模式后再恢复，或请作者直接在界面点击「继续」。',
        metadata: { ok: false, reason: 'permission-denied-readonly' },
      };
    }

    if (!ctx.skillExecutor?.resumeBgTask) {
      return {
        title: 'bg_task_resume',
        output: '当前运行环境暂不支持后台任务断点续跑。请改用 spawn_agent_bg 重新派发。',
        metadata: { ok: false, reason: 'unsupported' },
      };
    }

    const ids = Array.from(
      new Set([...(params.taskId ? [params.taskId] : []), ...(params.taskIds ?? [])]),
    );
    const registry = getBgTaskRegistry();
    registry.hydrateProject(ctx.projectPath);

    const resumed: Array<{
      taskId: string;
      role: string;
      childSessionId: string;
      autoResumeCount: number;
    }> = [];
    const failed: Array<{ taskId: string; code: string; error: string }> = [];

    for (const id of ids) {
      const record = registry.get(id);
      if (!canAccessBgRecord(record, ctx)) {
        failed.push({
          taskId: id,
          code: 'not-found',
          error: '找不到该项目的对应后台任务',
        });
        continue;
      }
      const res: ResumeBgTaskResult = await ctx.skillExecutor.resumeBgTask(id, {
        projectPath: ctx.projectPath,
        initiatedBy: 'leader',
        newParentSessionId: ctx.sessionId,
        ...(params.additionalPrompt ? { additionalPrompt: params.additionalPrompt } : {}),
      });
      if (res.ok) {
        resumed.push({
          taskId: res.handle.taskId,
          role: res.handle.role,
          childSessionId: res.handle.childSessionId,
          autoResumeCount: res.task.autoResumeCount ?? 1,
        });
      } else {
        failed.push({
          taskId: id,
          code: res.code,
          error: res.error,
        });
      }
    }

    const lines: string[] = [];
    if (resumed.length > 0) {
      lines.push(
        `已从断点拉起 ${resumed.length} 个后台任务继续运行（保留此前已落盘进度，自动恢复熔断上限 ${MAX_BG_AUTO_RESUME_ATTEMPTS} 次）：`,
        ...resumed.map(
          (r) =>
            `- ${r.role}（taskId: ${r.taskId}，自动恢复次数 ${r.autoResumeCount}/${MAX_BG_AUTO_RESUME_ATTEMPTS}）`,
        ),
        '请在回复中顺带告知作者已帮其从断点恢复后台任务。',
      );
    }
    if (failed.length > 0) {
      lines.push(
        `有 ${failed.length} 个后台任务未能自动恢复：`,
        ...failed.map((f) => `- ${f.taskId}（${f.code}）：${f.error}`),
      );
    }

    return {
      title: 'bg_task_resume',
      output: lines.join('\n'),
      metadata: {
        ok: resumed.length > 0 && failed.length === 0,
        resumed,
        failed,
      },
    };
  },
});
