import { getSession, loadSession } from '../../agent/session';
import { logger } from '../../logger';
import { MAX_AUTO_RESUME_ATTEMPTS } from '@closure/shared-contracts';
import { type BgNotifyChannel, type ChildStreamEvent, type SessionState } from '../../types';
import { getBgTaskRegistry } from '../bgTasks';
import { persistSession, renderBgCompletedEventMessage } from './eventsAndGuards';
import { reportBgFailedIncident } from './childReadonlyGuards';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type { BgCompletedEventInfo } from './types/sessionInputTypes';
import type { WorkflowRuntime } from './types/workflowRuntimeContract';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export function createChildBgDispatchMethods(
  ctx: WorkflowRuntimeContext,
  bridge: Pick<NativeDialogueBridge, 'createResearchReportRunner'>,
  runChildAgent: (
    childSession: SessionState,
    role: string,
    taskPrompt: string,
    options: {
      abort: AbortSignal;
      spawnDepth: number;
      emitChildEvent?: (event: ChildStreamEvent) => void;
      source: 'subagent' | 'skill';
      persistChildMessages?: boolean;
      resume?: boolean;
      additionalPrompt?: string;
    },
  ) => Promise<{ content: string }>,
): Pick<WorkflowRuntime, 'runSubagentBackground' | 'resumeBgTask' | 'runResearchReport'> {
  const {
    ensureSubagents,
    runtimeEventPump,
    nativeDialogue,
    researchReportDispatch,
    notifiedBgTaskIds,
    runtime,
  } = ctx;
  const { createResearchReportRunner } = bridge;

  return {
    runSubagentBackground(parentSessionId, role, prompt, options) {
      const parentSession = getSession(parentSessionId);
      if (!parentSession) {
        throw new Error(`session "${parentSessionId}" not found`);
      }
      const spawnDepth = (options?.spawnDepth ?? 0) + 1;
      const notify: BgNotifyChannel = options?.notify ?? 'toast';
      const projectPath = parentSession.projectPath;
      return getBgTaskRegistry().dispatchBg({
        parentSessionId,
        projectPath,
        role,
        prompt,
        notify,
        start: ({ signal }) => {
          const handle = ensureSubagents().dispatchBackground({
            parentSessionId,
            role,
            prompt,
            signal,
            complete: async ({
              session: childSession,
              prompt: taskPrompt,
              role: childRole,
              signal: runSignal,
            }) => {
              return runChildAgent(childSession, childRole, taskPrompt, {
                abort: runSignal,
                spawnDepth,
                emitChildEvent: (event) =>
                  runtimeEventPump?.(childSession.id, { type: 'child', data: event }),
                persistChildMessages: true,
                source: 'subagent',
              });
            },
          });
          return { childSessionId: handle.childSessionId, outcome: handle.outcome };
        },
        onSettled: async ({ taskId, childSessionId, outcome }) => {
          const info: BgCompletedEventInfo = {
            taskId,
            role,
            childSessionId,
            digest: prompt.slice(0, 120),
            ...(outcome.status === 'failed' && outcome.error ? { error: outcome.error } : {}),
          };
          const rec = getBgTaskRegistry().get(taskId);
          const settledParentSessionId = rec?.parentSessionId ?? parentSessionId;
          const settledProjectPath = rec?.projectPath ?? projectPath;
          const startedAt = rec?.startedAt ?? Date.now();
          runtimeEventPump?.(settledParentSessionId, {
            type: 'bg-update',
            data: { ...info, status: outcome.status, notify, startedAt },
          });
          let handledByIncident = false;
          if (outcome.status === 'failed') {
            handledByIncident = reportBgFailedIncident({
              projectPath: settledProjectPath,
              parentSessionId: settledParentSessionId,
              taskId,
              role,
              error: outcome.error ?? '后台子代理执行失败',
              notify,
              autoResumeCount: rec?.autoResumeCount ?? 0,
            });
          }
          if (
            notify === 'wake' &&
            !handledByIncident &&
            (outcome.status === 'completed' || outcome.status === 'failed')
          ) {
            await runtime
              .notifyLeaderEvent(settledParentSessionId, {
                kind: 'bg_completed_event',
                userContent: renderBgCompletedEventMessage(info),
                dedupeKey: taskId,
                projectPath: settledProjectPath,
                bgInfo: info,
                logMeta: { taskId, role, projectPath: settledProjectPath },
              })
              .catch((err: unknown) => {
                logger.warn(
                  {
                    sessionId: settledParentSessionId,
                    taskId,
                    err: err instanceof Error ? err.message : String(err),
                  },
                  'bg wake notify failed (defensive)',
                );
                throw err;
              });
          }
        },
      });
    },

    async resumeBgTask(taskId, opts) {
      const registryRef = getBgTaskRegistry();
      if (opts?.projectPath) registryRef.hydrateProject(opts.projectPath);
      const existing = registryRef.get(taskId);
      if (!existing) {
        return { ok: false, code: 'not-found', error: `后台任务不存在（taskId: ${taskId}）` };
      }
      if (
        opts?.initiatedBy === 'leader' &&
        (opts as { autoResume?: boolean } | undefined)?.autoResume === true &&
        (existing.autoResumeCount ?? 0) >= MAX_AUTO_RESUME_ATTEMPTS
      ) {
        return {
          ok: false,
          code: 'auto-resume-limit',
          error: `后台任务自动恢复次数已达熔断上限（${existing.autoResumeCount ?? 0}/${MAX_AUTO_RESUME_ATTEMPTS}），请由作者手动检查或恢复`,
          task: existing,
        };
      }
      const childSession =
        getSession(existing.childSessionId) ??
        loadSession(existing.childSessionId, existing.projectPath);
      if (!childSession) {
        return {
          ok: false,
          code: 'session-missing',
          error: `后台任务对应的子会话记录不存在或无法读取（childSessionId: ${existing.childSessionId}）`,
          task: existing,
        };
      }
      const effectiveParentSessionId = opts?.newParentSessionId?.trim() || existing.parentSessionId;
      const parentSession =
        getSession(effectiveParentSessionId) ??
        loadSession(effectiveParentSessionId, existing.projectPath);
      const spawnDepth = 1;
      const notify: BgNotifyChannel = existing.notify ?? 'toast';

      const resumeResult = registryRef.resumeBg({
        taskId,
        projectPath: existing.projectPath,
        initiatedBy: opts?.initiatedBy ?? 'author',
        newParentSessionId: effectiveParentSessionId,
        start: ({ record, signal }) => {
          notifiedBgTaskIds.delete(taskId);
          const handle = ensureSubagents().resumeBackground({
            childSession,
            parentSession,
            role: record.role,
            prompt: record.prompt ?? record.promptDigest,
            signal,
            complete: async ({
              session: resumedChild,
              prompt: taskPrompt,
              role: childRole,
              signal: runSignal,
            }) => {
              return runChildAgent(resumedChild, childRole, taskPrompt, {
                abort: runSignal,
                spawnDepth,
                emitChildEvent: (event) =>
                  runtimeEventPump?.(resumedChild.id, { type: 'child', data: event }),
                persistChildMessages: true,
                resume: true,
                additionalPrompt: opts?.additionalPrompt,
                source: 'subagent',
              });
            },
          });
          return { childSessionId: handle.childSessionId, outcome: handle.outcome };
        },
        onSettled: async ({ taskId: settledTaskId, childSessionId, outcome }) => {
          const currentRecord = registryRef.get(settledTaskId);
          const settledParentSessionId = currentRecord?.parentSessionId ?? effectiveParentSessionId;
          const settledProjectPath = currentRecord?.projectPath ?? existing.projectPath;
          const digest = (currentRecord?.prompt ?? existing.prompt ?? existing.promptDigest).slice(
            0,
            120,
          );
          const info: BgCompletedEventInfo = {
            taskId: settledTaskId,
            role: existing.role,
            childSessionId,
            digest,
            ...(outcome.status === 'failed' && outcome.error ? { error: outcome.error } : {}),
          };
          const startedAt = currentRecord?.startedAt ?? existing.startedAt ?? Date.now();
          runtimeEventPump?.(settledParentSessionId, {
            type: 'bg-update',
            data: { ...info, status: outcome.status, notify, startedAt },
          });
          let handledByIncident = false;
          if (outcome.status === 'failed') {
            handledByIncident = reportBgFailedIncident({
              projectPath: settledProjectPath,
              parentSessionId: settledParentSessionId,
              taskId: settledTaskId,
              role: existing.role,
              error: outcome.error ?? '后台子代理续跑失败',
              notify,
              autoResumeCount: currentRecord?.autoResumeCount ?? existing.autoResumeCount ?? 0,
            });
          }
          if (
            notify === 'wake' &&
            !handledByIncident &&
            (outcome.status === 'completed' || outcome.status === 'failed')
          ) {
            await runtime
              .notifyLeaderEvent(settledParentSessionId, {
                kind: 'bg_completed_event',
                userContent: renderBgCompletedEventMessage(info),
                dedupeKey: settledTaskId,
                projectPath: settledProjectPath,
                bgInfo: info,
                logMeta: {
                  taskId: settledTaskId,
                  role: existing.role,
                  resumed: true,
                  projectPath: settledProjectPath,
                },
              })
              .catch((err: unknown) => {
                logger.warn(
                  {
                    sessionId: settledParentSessionId,
                    taskId: settledTaskId,
                    err: err instanceof Error ? err.message : String(err),
                  },
                  'bg wake notify after resume failed (defensive)',
                );
                throw err;
              });
          }
        },
      });
      if (resumeResult.ok && effectiveParentSessionId !== childSession.parentId) {
        childSession.parentId = effectiveParentSessionId;
        persistSession(childSession);
      }
      return resumeResult;
    },

    async runResearchReport(original, runNormal, options) {
      if (!nativeDialogue?.runNativeEnhancedResearchReport) return undefined;
      const dispatch = researchReportDispatch.getStore();
      if (!dispatch || dispatch.original !== original || dispatch.owner.abort !== options.abort)
        throw new Error('native-research-report-live-dispatch-required');
      dispatch.owner.assertCurrent();
      return nativeDialogue.runNativeEnhancedResearchReport(
        {
          operation: dispatch.owner.operation,
          toolOccurrence: dispatch.owner.toolOccurrence,
          abort: options.abort,
        },
        createResearchReportRunner(dispatch.owner, dispatch.tools, runNormal),
      );
    },
  };
}
