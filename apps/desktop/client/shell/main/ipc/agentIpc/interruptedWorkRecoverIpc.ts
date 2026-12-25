import { resolve as resolvePath } from 'node:path';
import type { BrowserWindow } from 'electron';
import {
  getBgTaskRegistry,
  updateSessionStatus,
  withProjectPersistenceAdmission,
  type WorkflowRuntime,
} from '@closure/desktop-agent';
import {
  recoverInterruptedWorkInputSchema,
  type InterruptedWorkItem,
  type RecoverInterruptedWorkFailure,
  type RecoverInterruptedWorkResult,
} from '@closure/shared-contracts';
import { AGENT_RESUMABILITY_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import { assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxBilling,
  isShowcaseSandboxReadonlyError,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { getLogger } from '@closure/shell-core/logger';
import type { DomainActionRegistrar } from '../../security/domainAction';
import { assertAgentSenderBound, sendStreamEventIfAlive } from './degradationFace';
import {
  collectInterruptedEntriesForProject,
  enqueueForegroundRecovery,
  foregroundRecoveryItemKey,
  hasProjectForegroundRecoveryChain,
  isSameInterruptedProjectPath,
  queuedForegroundRecoveryKeys,
  resolveInterruptedTargetProjects,
  type CollectedInterruptedEntry,
} from './interruptedWorkCollect';
import { isProjectLeaderRunActive } from './runLeaseRegistry';
import type { StreamMessageFn } from './streamMessageIpc';

const logger = getLogger();

export function registerRecoverInterruptedWorkIpc(
  reg: DomainActionRegistrar,
  runtime: WorkflowRuntime,
  getWin: () => BrowserWindow | null,
  streamMessage: StreamMessageFn,
): void {
  reg.action<[unknown], RecoverInterruptedWorkResult>({
    channel: AGENT_RESUMABILITY_CHANNELS.recoverInterruptedWork,
    auth: 'frame-only',
    resolveProjectTarget: (raw) => ({
      projectPath:
        raw && typeof raw === 'object'
          ? ((raw as { projectPath?: unknown }).projectPath as string)
          : undefined,
    }),
    handler: async (ctx, raw) => {
      const event = ctx.event;
      const rawObj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      assertNotShowcaseSandboxBilling({ projectPath: rawObj.projectPath, event });
      const explicitlyBlank =
        typeof rawObj.projectPath === 'string' && rawObj.projectPath.trim().length === 0;
      const sanitizedRaw = explicitlyBlank ? { ...rawObj, projectPath: undefined } : rawObj;
      const parsed = recoverInterruptedWorkInputSchema.parse(sanitizedRaw);
      const action = parsed.action ?? 'resume';
      const targetProjects = await resolveInterruptedTargetProjects(
        event,
        parsed.projectPath,
        explicitlyBlank,
        AGENT_RESUMABILITY_CHANNELS.recoverInterruptedWork,
      );
      const discovered: CollectedInterruptedEntry[] = [];
      for (const projPath of targetProjects) {
        discovered.push(
          ...(await collectInterruptedEntriesForProject(runtime, projPath, {
            includeAdultRestricted: action === 'dismiss',
          })),
        );
      }

      const byId = new Map<string, CollectedInterruptedEntry>();
      for (const entry of discovered) if (!byId.has(entry.item.id)) byId.set(entry.item.id, entry);

      const resumedIds: string[] = [];
      const dismissedIds: string[] = [];
      const failed: RecoverInterruptedWorkFailure[] = [];
      const selectedEntries: CollectedInterruptedEntry[] = [];
      if (parsed.itemIds && parsed.itemIds.length > 0) {
        for (const requestedId of parsed.itemIds) {
          const found = byId.get(requestedId);
          if (!found) {
            const alreadyQueued = targetProjects.some(
              (projPath) =>
                queuedForegroundRecoveryKeys.has(
                  foregroundRecoveryItemKey(projPath, 'chapter-chain', requestedId),
                ) ||
                queuedForegroundRecoveryKeys.has(
                  foregroundRecoveryItemKey(projPath, 'dialogue-turn', requestedId),
                ),
            );
            failed.push({
              id: requestedId,
              error: alreadyQueued ? 'already-recovering' : 'interrupted-item-not-found',
            });
          } else {
            selectedEntries.push(found);
          }
        }
      } else {
        selectedEntries.push(...discovered);
      }

      const kindPriority: Record<InterruptedWorkItem['kind'], number> = {
        'bg-task': 0,
        decon: 1,
        'craft-distill': 2,
        'deep-inquiry': 3,
        'deep-read': 4,
        'chapter-chain': 5,
        'dialogue-turn': 6,
      };
      selectedEntries.sort((a, b) => kindPriority[a.item.kind] - kindPriority[b.item.kind]);

      for (const entry of selectedEntries) {
        const { item, runId } = entry;
        const projPath =
          item.projectPath ?? (parsed.projectPath ? resolvePath(parsed.projectPath) : undefined);
        if (projPath) {
          assertNotShowcaseSandboxBilling({ projectPath: projPath, event });
          assertAgentSenderBound(
            event,
            projPath,
            AGENT_RESUMABILITY_CHANNELS.recoverInterruptedWork,
          );
          assertWritableSafePath(projPath);
        }
        try {
          if (action === 'dismiss') {
            await dismissInterruptedItem(
              runtime,
              event,
              item,
              runId,
              projPath,
              dismissedIds,
              failed,
            );
          } else {
            await resumeInterruptedItem(
              runtime,
              getWin,
              streamMessage,
              event,
              item,
              runId,
              projPath,
              resumedIds,
              failed,
            );
          }
        } catch (err) {
          if (isShowcaseSandboxReadonlyError(err)) throw err;
          failed.push({
            id: item.id,
            kind: item.kind,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      return { ok: failed.length === 0, resumedIds, dismissedIds, failed };
    },
  });
}

async function dismissInterruptedItem(
  runtime: WorkflowRuntime,
  event: unknown,
  item: InterruptedWorkItem,
  runId: string | undefined,
  projPath: string | undefined,
  dismissedIds: string[],
  failed: RecoverInterruptedWorkFailure[],
): Promise<void> {
  if (item.kind === 'bg-task') {
    const rec = getBgTaskRegistry().get(item.id);
    if (!rec) {
      failed.push({ id: item.id, kind: item.kind, error: 'bg-task-not-found' });
      return;
    }
    if (projPath && !isSameInterruptedProjectPath(rec.projectPath, projPath)) {
      failed.push({ id: item.id, kind: item.kind, error: 'project-scope-mismatch' });
      return;
    }
    const dismissRes = await withProjectPersistenceAdmission(
      resolvePath(rec.projectPath),
      async () => getBgTaskRegistry().dismissInterrupted(item.id),
    );
    if (!dismissRes.ok) {
      failed.push({ id: item.id, kind: item.kind, error: dismissRes.error });
      return;
    }
    dismissedIds.push(item.id);
    return;
  }
  if (item.kind === 'dialogue-turn') {
    const sid = item.sessionId ?? item.id;
    if (projPath) runtime.getSession(sid, projPath);
    updateSessionStatus(sid, 'idle');
    dismissedIds.push(item.id);
    return;
  }
  if (item.kind === 'chapter-chain') {
    if (!projPath) {
      failed.push({ id: item.id, kind: item.kind, error: 'project-path-missing' });
      return;
    }
    const sid = item.sessionId ?? item.id;
    const { invokeResumeChapterChain } = await import('../closureChainIpc');
    const abortRes = await invokeResumeChapterChain(event as never, {
      projectPath: projPath,
      sessionId: sid,
      ...(runId ? { expectedRunId: runId } : {}),
      ...(item.chapterId ? { chapterId: item.chapterId } : {}),
      action: 'abort',
    });
    if (
      abortRes.status === 'error' &&
      abortRes.errors.includes('closure-chain-ipc-not-registered')
    ) {
      await runtime.cancelChapterOperation(sid, projPath, runId);
      runtime.clearChainSnapshot(sid);
    } else if (abortRes.status === 'error') {
      failed.push({
        id: item.id,
        kind: item.kind,
        error: abortRes.errors.join('; ') || 'abort-failed',
      });
      return;
    }
    const live = runtime.getSession(sid, projPath);
    if (live && live.status === 'interrupted') updateSessionStatus(sid, 'idle');
    dismissedIds.push(item.id);
    return;
  }
  if (!projPath) {
    failed.push({ id: item.id, kind: item.kind, error: 'project-path-missing' });
    return;
  }
  if (item.kind === 'decon') {
    const { recoverInterruptedDeconJobs } = await import('../deconIpc');
    const res = await recoverInterruptedDeconJobs({
      projectPath: projPath,
      itemIds: [item.id],
      action: 'dismiss',
    });
    dismissedIds.push(...res.dismissedIds);
    failed.push(...res.failed);
  } else if (item.kind === 'craft-distill') {
    const { recoverInterruptedCraftDistills } = await import('../craftIpc');
    const res = await recoverInterruptedCraftDistills({
      projectPath: projPath,
      itemIds: [item.id],
      action: 'dismiss',
    });
    dismissedIds.push(...res.dismissedIds);
    failed.push(...res.failed);
  } else {
    const { recoverInterruptedDeepWork } = await import(
      '../../runtime/deepInquiry/resumabilityBridge'
    );
    const res = await recoverInterruptedDeepWork({
      projectPath: projPath,
      itemIds: [item.id],
      kind: item.kind,
      action: 'dismiss',
    });
    dismissedIds.push(...res.dismissedIds);
    failed.push(...res.failed);
  }
}

async function resumeInterruptedItem(
  runtime: WorkflowRuntime,
  getWin: () => BrowserWindow | null,
  streamMessage: StreamMessageFn,
  event: unknown,
  item: InterruptedWorkItem,
  runId: string | undefined,
  projPath: string | undefined,
  resumedIds: string[],
  failed: RecoverInterruptedWorkFailure[],
): Promise<void> {
  if (item.kind === 'bg-task') {
    const rec = getBgTaskRegistry().get(item.id);
    if (rec && projPath && !isSameInterruptedProjectPath(rec.projectPath, projPath)) {
      failed.push({ id: item.id, kind: item.kind, error: 'project-path-mismatch' });
      return;
    }
    const res = await (projPath
      ? withProjectPersistenceAdmission(projPath, () =>
          runtime.resumeBgTask(item.id, { projectPath: projPath, initiatedBy: 'author' }),
        )
      : runtime.resumeBgTask(item.id, { initiatedBy: 'author' }));
    if (res.ok) resumedIds.push(item.id);
    else failed.push({ id: item.id, kind: item.kind, error: res.error });
    return;
  }
  if (!projPath) {
    failed.push({ id: item.id, kind: item.kind, error: 'project-path-missing' });
    return;
  }
  if (item.kind === 'decon') {
    const { recoverInterruptedDeconJobs } = await import('../deconIpc');
    const res = await recoverInterruptedDeconJobs({
      projectPath: projPath,
      itemIds: [item.id],
      action: 'resume',
    });
    resumedIds.push(...res.resumedIds);
    failed.push(...res.failed);
    return;
  }
  if (item.kind === 'craft-distill') {
    const { recoverInterruptedCraftDistills } = await import('../craftIpc');
    const res = await recoverInterruptedCraftDistills({
      projectPath: projPath,
      itemIds: [item.id],
      action: 'resume',
    });
    resumedIds.push(...res.resumedIds);
    failed.push(...res.failed);
    return;
  }
  if (item.kind === 'deep-inquiry' || item.kind === 'deep-read') {
    const { recoverInterruptedDeepWork } = await import(
      '../../runtime/deepInquiry/resumabilityBridge'
    );
    const res = await recoverInterruptedDeepWork({
      projectPath: projPath,
      itemIds: [item.id],
      kind: item.kind,
      action: 'resume',
    });
    resumedIds.push(...res.resumedIds);
    failed.push(...res.failed);
    return;
  }
  const emitRecoveryError = (targetSid: string, msg: string) => {
    sendStreamEventIfAlive(getWin, {
      type: 'error',
      sessionId: targetSid,
      projectPath: projPath,
      data: { message: msg },
    });
  };
  if (item.kind === 'chapter-chain') {
    const recoveryKey = foregroundRecoveryItemKey(projPath, 'chapter-chain', item.id);
    if (queuedForegroundRecoveryKeys.has(recoveryKey)) {
      failed.push({ id: item.id, kind: item.kind, error: 'already-recovering' });
      return;
    }
    if (isProjectLeaderRunActive(projPath) && !hasProjectForegroundRecoveryChain(projPath)) {
      failed.push({ id: item.id, kind: item.kind, error: 'project_run_active' });
      return;
    }
    const sid = item.sessionId ?? item.id;
    const closureChainMod = await import('../closureChainIpc');
    const checkAuthorityFn =
      typeof closureChainMod.checkResumeChapterChainAuthority === 'function'
        ? closureChainMod.checkResumeChapterChainAuthority
        : undefined;
    const authCheck = checkAuthorityFn
      ? await checkAuthorityFn(projPath, sid)
      : (() => {
          const mode = runtime.getSession(sid, projPath)?.permissionMode;
          if (mode !== undefined && mode !== 'execution' && mode !== 'auto') {
            return {
              ok: false as const,
              error:
                mode === 'discussion'
                  ? 'authority-revoked:discussion-mode'
                  : `authority-revoked:${mode}-mode`,
            };
          }
          return { ok: true as const };
        })();
    if (!authCheck.ok) {
      failed.push({ id: item.id, kind: item.kind, error: authCheck.error });
      return;
    }
    resumedIds.push(item.id);
    enqueueForegroundRecovery(projPath, recoveryKey, async () => {
      try {
        const res = await closureChainMod.invokeResumeChapterChain(event as never, {
          projectPath: projPath,
          sessionId: sid,
          ...(runId ? { expectedRunId: runId } : {}),
          ...(item.chapterId ? { chapterId: item.chapterId } : {}),
          action: 'continue',
        });
        if (res && res.status === 'error') {
          logger.error(
            { projectPath: projPath, sessionId: sid, itemId: item.id, errors: res.errors },
            'recover-interrupted-work: chapter-chain continuation returned error',
          );
          emitRecoveryError(sid, res.errors?.join('; ') || 'chapter-chain-resume-failed');
        }
        return res;
      } catch (err) {
        emitRecoveryError(sid, err instanceof Error ? err.message : String(err));
        throw err;
      }
    });
    return;
  }
  const recoveryKey = foregroundRecoveryItemKey(projPath, 'dialogue-turn', item.id);
  if (queuedForegroundRecoveryKeys.has(recoveryKey)) {
    failed.push({ id: item.id, kind: item.kind, error: 'already-recovering' });
    return;
  }
  if (isProjectLeaderRunActive(projPath) && !hasProjectForegroundRecoveryChain(projPath)) {
    failed.push({ id: item.id, kind: item.kind, error: 'project_run_active' });
    return;
  }
  const sid = item.sessionId ?? item.id;
  if (!runtime.getSession(sid, projPath)) {
    failed.push({ id: item.id, kind: item.kind, error: 'session-not-found' });
    return;
  }
  resumedIds.push(item.id);
  enqueueForegroundRecovery(projPath, recoveryKey, async () => {
    try {
      const res = await streamMessage(event, {
        sessionId: sid,
        content: '',
        resumeTurn: { mode: 'continue' },
      });
      if (res && typeof res === 'object' && (res as { status?: unknown }).status === 'rejected') {
        const rej = res as { code?: unknown; reason?: unknown };
        emitRecoveryError(
          sid,
          typeof rej.reason === 'string' && rej.reason.trim()
            ? rej.reason
            : typeof rej.code === 'string' && rej.code.trim()
              ? rej.code
              : 'dialogue-recovery-rejected',
        );
      }
      return res;
    } catch (err) {
      emitRecoveryError(sid, err instanceof Error ? err.message : String(err));
      throw err;
    }
  });
}
