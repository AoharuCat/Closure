import { useState } from 'react';
import { useManagedTick } from '../../shared/hooks/useManagedTick';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { roleLabel } from './toolMeta';
import { renderAgentErrorMessage } from '../../shared/utils/agentErrorDisplay';
import { sameProjectPath, isChainStubSession } from '../../shared/store/projectRunBusy';
import type { AgentBgTaskStatus, AgentBgTaskView } from '../../shared/store/agentEvents';
// F4（fluent2 §5）：Material 字形 → Fluent SVG 的域内翻译层（图标单源）。
import { AgentFluentIcon } from './fluentAgentIcons';
import { Button } from '../../shared/components/fluent';

// ── W4（09-21-subagent-bg-decouple §6.2 U5/U7 + §6.1 检视态标注）──
//
// 后台任务呈现助手 + 子会话检视图头部——消费 bgTasksByChildSession / agentRunStates。
// 后台任务**不进消息流**（后台任务不是 leader 对话的一部分——ChildExecutionGroup 数据源假设 =
// child 事件冒泡进 leader sid，bg 车道天然不满足）；工作台 v2 起由页头「后台任务」胶囊
// （WorkbenchTaskCapsule）复用下列助手呈现：状态、耗时、running 取消（abort-run 既有通道，
// child sid 键控）+ 钻取（switchAgentSession / 子代理检视）。

/** 状态 → {i18nKey, icon}（未知 status 走兜底条目——wire 字符串不作封闭枚举假设）。 */
export function bgTaskStatusPresentation(status: AgentBgTaskStatus | string): {
  key: string;
  icon: string;
  tone: string;
} {
  switch (status) {
    case 'running':
      return { key: 'agent.bgTaskRunning', icon: 'progress_activity', tone: 'running' };
    case 'completed':
      return { key: 'agent.bgTaskCompleted', icon: 'check_circle', tone: 'completed' };
    case 'failed':
      return { key: 'agent.bgTaskFailed', icon: 'error', tone: 'failed' };
    case 'aborted':
      return { key: 'agent.bgTaskCancelled', icon: 'cancel', tone: 'aborted' };
    case 'interrupted':
      return { key: 'agent.bgTaskInterrupted', icon: 'power_off', tone: 'interrupted' };
    default:
      return { key: 'agent.bgTaskUnknown', icon: 'help', tone: 'unknown' };
  }
}

/** 耗时粗粒度（相位可见纪律：运行中至少给出量级；<1s 归 0s 防负数）。 */
export function formatElapsed(
  ms: number,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return t('agent.elapsedSeconds', { value: totalSec });
  const min = Math.floor(totalSec / 60);
  if (min < 60) return t('agent.elapsedMinutes', { value: min });
  return t('agent.elapsedHours', { value: Math.floor(min / 60), rest: min % 60 });
}

/** 当前项目可见的后台任务条目（projectPath 缺席 = 通配当前项目，mirror run 态 undefined 语义）。 */
export function bgTaskEntriesForProject(
  entries: Record<string, AgentBgTaskView>,
  projectPath: string | undefined,
): AgentBgTaskView[] {
  const out = Object.values(entries).filter(
    (e) =>
      projectPath === undefined ||
      e.projectPath === undefined ||
      sameProjectPath(e.projectPath, projectPath),
  );
  // running 优先（活跃任务扫读第一眼），组内按最近更新倒序。
  out.sort((a, b) => {
    if ((a.status === 'running') !== (b.status === 'running'))
      return a.status === 'running' ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });
  return out;
}

/**
 * CR-20：后台任务渲染帽——一次至多呈现 8 条（会话生命周期内终态条目会累积，无界堆积会吃满
 * 呈现面）；超出部分以溢出注记呈现（最新 8 + 「还有 N 条较早记录」）。agent 侧
 * registry 终态帽 10 是持久化面，本帽是呈现面（二者独立：UI 条目随项目/删除清理，registry
 * 随对账清理）。running 条目永不因帽隐藏（排序置顶保证）。
 */
export const BG_TASK_RENDER_CAP = 8;

/**
 * 子会话检视图头部（§6.1 标注条——相位可见纪律）：role / 状态 / 耗时 + 返回键（child →
 * parent；栈深 1，孙代 V1 不开）。仅在 agentViewReadonly（bg 子会话视图）挂载。
 */
export function ChildInspectHeader() {
  const {
    agentSessionId,
    agentViewSessionRole,
    runPhase,
    bgTask,
    agentSessions,
    returnToParentSession,
    resumeAgentBgTask,
    resumingBgTaskIds,
  } = useAppStore(
    useShallow((s) => ({
      agentSessionId: s.agentSessionId,
      agentViewSessionRole: s.agentViewSessionRole,
      // U-501（task 09-25 W3 / F9）：链 stub 检视图的角色标注——sessionRole 无从区分
      //（stub 归 child 式只读态），按列表行的 agentName 词表判「链桩」字样。
      agentSessions: s.agentSessions,
      // CR-11：返回导航统一走 slice 的 returnToParentSession（父已删 tombstone → 回落新会话草稿，
      // 不切进死会话）——本组件不再自行 switchAgentSession(parent)。
      runPhase: s.agentSessionId ? s.agentRunStates[s.agentSessionId]?.phase : undefined,
      bgTask: s.agentSessionId ? s.bgTasksByChildSession[s.agentSessionId] : undefined,
      returnToParentSession: s.returnToParentSession,
      resumeAgentBgTask: s.resumeAgentBgTask,
      resumingBgTaskIds: s.resumingBgTaskIds,
    })),
  );
  const { resolvedLocale } = useAppStore(useShallow((s) => ({ resolvedLocale: s.resolvedLocale })));
  const { t } = useI18n(resolvedLocale);

  // 状态优先取后台任务条目（五态全）；无条目（如同步子会话被钻入）回落 run 态相位。
  const status: AgentBgTaskStatus | undefined =
    bgTask?.status ??
    (runPhase === 'running' ? 'running' : runPhase === 'error' ? 'failed' : undefined);
  const meta = status ? bgTaskStatusPresentation(status) : null;
  const isRunning = status === 'running';
  const isResuming = Boolean(bgTask?.taskId && resumingBgTaskIds.includes(bgTask.taskId));
  const autoResumedByLeader = Boolean(
    bgTask && (bgTask.resumedBy === 'leader' || (bgTask.autoResumeCount ?? 0) > 0),
  );
  // hooks 须先于早返（rules of hooks）——非 child 视图时下方 return null 只裁 JSX。
  const [, tick] = useState(0);
  useManagedTick(30_000, isRunning, () => tick((v) => v + 1));

  if (!agentViewSessionRole || agentViewSessionRole !== 'child' || !agentSessionId) return null;

  // U-501（F9）：视图会话是链 stub（agentName 词表）→ 角色标「链桩」；无后台任务条目
  // 的同步子会话照旧「子代理」。
  const viewMeta = agentSessions.find((entry) => entry.id === agentSessionId);
  const resumeTaskId = bgTask?.taskId ?? null;
  const localizedError = bgTask?.error ? renderAgentErrorMessage(bgTask.error, t) : null;

  return (
    <div className="agent-child-inspect-header" role="status">
      <AgentFluentIcon name="smart_toy" />
      <span className="agent-child-inspect-label">{t('agent.childViewReadonlyBadge')}</span>
      <span className="agent-child-inspect-role">
        {bgTask
          ? roleLabel(bgTask.role, t)
          : viewMeta && isChainStubSession(viewMeta)
            ? t('agent.chainStub')
            : t('agent.subAgent')}
      </span>
      {meta && (
        <>
          <span className={`agent-child-inspect-status agent-bg-task-card--${meta.tone}`}>
            {t(meta.key)}
          </span>
          {autoResumedByLeader && (
            <span className="agent-child-inspect-auto-resumed">
              {t('agent.bgTaskAutoResumedBadge')}
            </span>
          )}
          {bgTask && (
            <span className="agent-child-inspect-elapsed">
              {formatElapsed(
                (status === 'running' ? Date.now() : bgTask.updatedAt) - bgTask.startedAt,
                t,
              )}
            </span>
          )}
          {localizedError && (status === 'failed' || status === 'interrupted') && (
            <span
              className="agent-child-inspect-error"
              data-testid="child-inspect-error"
              title={localizedError}
            >
              {localizedError}
            </span>
          )}
        </>
      )}
      {(status === 'interrupted' || status === 'failed') && resumeTaskId && (
        <Button
          appearance="transparent"
          size="small"
          type="button"
          className="agent-child-inspect-resume"
          disabled={isResuming}
          onClick={() => {
            void resumeAgentBgTask({ taskId: resumeTaskId, initiatedBy: 'author' });
          }}
        >
          <AgentFluentIcon name="play_arrow" />
          {isResuming ? t('agent.bgTaskResuming') : t('agent.bgTaskResume')}
        </Button>
      )}
      <Button
        appearance="transparent"
        size="small"
        type="button"
        className="agent-child-inspect-back"
        onClick={() => returnToParentSession()}
        title={t('agent.childViewBack')}
      >
        <AgentFluentIcon name="undo" />
        {t('agent.childViewBack')}
      </Button>
    </div>
  );
}
