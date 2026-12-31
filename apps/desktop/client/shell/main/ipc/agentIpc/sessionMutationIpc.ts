import { withProjectPersistenceAdmission, type WorkflowRuntime } from '@closure/desktop-agent';
import { assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { getLogger } from '@closure/shell-core/logger';
import {
  cleanupWorkbenchDraftsForDeletedSessions,
  previewWorkbenchDraftsForSessions,
} from '../../runtime/piDurable/workbenchDrafts';
import type { DomainActionRegistrar } from '../../security/domainAction';
import { cleanupIncidentStateForDeletedSessions } from '../agentIncidentBridge';
import { assertAgentSenderBound } from './degradationFace';
import { isChainStubSessionUnderActiveRun } from './runLeaseRegistry';

const logger = getLogger();

export function registerSessionMutationIpc(
  reg: DomainActionRegistrar,
  runtime: WorkflowRuntime,
): void {
  reg.action<
    [string, string?, { cascade?: boolean }?],
    import('@closure/shared-contracts').SessionDeletePreviewResult
  >({
    channel: 'agent:session-delete-preview',
    auth: 'frame-only',
    resolveProjectTarget: (id, projectPath) => ({
      projectPath: projectPath ?? runtime.getSession(id)?.projectPath,
    }),
    handler: async (ctx, id, projectPath, opts) => {
      const sessionProjectPath = runtime.getSession(id)?.projectPath;
      assertAgentSenderBound(ctx.event, projectPath, 'agent:session-delete-preview');
      assertAgentSenderBound(ctx.event, sessionProjectPath, 'agent:session-delete-preview');
      if (typeof id !== 'string' || !id.trim()) return { ok: true, draftCount: 0, draftTitles: [] };
      const effectiveProjectPath =
        typeof projectPath === 'string' && projectPath.trim() ? projectPath : sessionProjectPath;
      if (!effectiveProjectPath) return { ok: true, draftCount: 0, draftTitles: [] };
      const targetSessionIds = opts?.cascade
        ? [id, ...runtime.listChildDescendants(id, effectiveProjectPath)]
        : [id];
      return previewWorkbenchDraftsForSessions(effectiveProjectPath, targetSessionIds);
    },
  });

  reg.action<[string, string?, { cascade?: boolean; deleteDrafts?: boolean }?]>({
    channel: 'agent:delete-session',
    auth: 'frame-only',
    resolveProjectTarget: (id, projectPath) => ({
      projectPath: projectPath ?? runtime.getSession(id)?.projectPath,
    }),
    handler: async (ctx, id, projectPath, opts) => {
      const sessionProjectPath = runtime.getSession(id)?.projectPath;
      assertNotShowcaseSandboxWrite({
        projectPath: projectPath ?? sessionProjectPath,
        event: ctx.event,
      });
      assertAgentSenderBound(ctx.event, projectPath, 'agent:delete-session');
      assertAgentSenderBound(ctx.event, sessionProjectPath, 'agent:delete-session');
      if (opts?.cascade && !projectPath) {
        logger.warn(
          { sessionId: id, cascade: true },
          'agent:delete-session: cascade requested without projectPath — degrading to single delete',
        );
      }
      if (projectPath) {
        const guardIds = opts?.cascade
          ? [id, ...runtime.listChildDescendants(id, projectPath)]
          : [id];
        if (guardIds.some((guardId) => isChainStubSessionUnderActiveRun(projectPath, guardId))) {
          logger.info(
            { sessionId: id, projectPath, cascade: opts?.cascade === true },
            'agent:delete-session rejected: chain run active on stub session',
          );
          return { ok: false, reason: 'chain-run-active' as const };
        }
      }
      const { deleted } = runtime.deleteSession(id, projectPath, {
        cascadeChildren: opts?.cascade,
      });
      const effectiveProjectPath =
        typeof projectPath === 'string' && projectPath.trim() ? projectPath : sessionProjectPath;
      if (deleted.length > 0) cleanupIncidentStateForDeletedSessions(deleted);
      if (effectiveProjectPath && deleted.length > 0) {
        try {
          cleanupWorkbenchDraftsForDeletedSessions(effectiveProjectPath, deleted, {
            deleteDrafts: opts?.deleteDrafts,
          });
        } catch (err) {
          logger.warn(
            {
              sessionId: id,
              projectPath: effectiveProjectPath,
              deleteDrafts: opts?.deleteDrafts !== false,
              err: err instanceof Error ? err.message : String(err),
            },
            'agent:delete-session: failed to reconcile workbench drafts for deleted sessions',
          );
        }
      }
      return { ok: true as const, deleted };
    },
  });

  reg.action<
    [string, string, string?],
    import('@closure/shared-contracts').RenameAgentSessionResult
  >({
    channel: 'agent:rename-session',
    auth: 'frame-only',
    resolveProjectTarget: (id, _title, projectPath) => ({
      projectPath: projectPath ?? runtime.getSession(id)?.projectPath,
    }),
    handler: async (ctx, id, title, projectPath) => {
      if (typeof id !== 'string' || !id.trim())
        return { ok: false as const, reason: 'not-found' as const };
      if (typeof title !== 'string' || !title.trim())
        return { ok: false as const, reason: 'invalid-title' as const };
      const sessionProjectPath = runtime.getSession(id)?.projectPath;
      const effectiveProjectPath =
        typeof projectPath === 'string' && projectPath.trim() ? projectPath : sessionProjectPath;
      assertNotShowcaseSandboxWrite({ projectPath: effectiveProjectPath, event: ctx.event });
      assertAgentSenderBound(ctx.event, projectPath, 'agent:rename-session');
      assertAgentSenderBound(ctx.event, sessionProjectPath, 'agent:rename-session');
      if (effectiveProjectPath) assertWritableSafePath(effectiveProjectPath);
      const exec = () => runtime.renameSession(id, title, effectiveProjectPath);
      return effectiveProjectPath
        ? await withProjectPersistenceAdmission(effectiveProjectPath, async () => exec())
        : exec();
    },
  });

  reg.action<[string, string]>({
    channel: 'agent:truncate-session',
    auth: 'frame-only',
    resolveProjectTarget: (sessionId) => ({
      projectPath: runtime.getSession(sessionId)?.projectPath,
    }),
    handler: async (ctx, sessionId, messageId) => {
      const sessionProjectPath = runtime.getSession(sessionId)?.projectPath;
      assertNotShowcaseSandboxWrite({ projectPath: sessionProjectPath, event: ctx.event });
      assertAgentSenderBound(ctx.event, sessionProjectPath, 'agent:truncate-session');
      return runtime.truncateSessionFromMessage(sessionId, messageId);
    },
  });

  reg.action<[string, string, boolean]>({
    channel: 'agent:resolve-confirmation',
    auth: 'frame-only',
    resolveProjectTarget: (sessionId) => ({
      projectPath: runtime.getSession(sessionId)?.projectPath,
    }),
    handler: async (ctx, sessionId, callId, approved) => {
      const sessionProjectPath = runtime.getSession(sessionId)?.projectPath;
      assertNotShowcaseSandboxWrite({ projectPath: sessionProjectPath, event: ctx.event });
      assertAgentSenderBound(ctx.event, sessionProjectPath, 'agent:resolve-confirmation');
      return runtime.resolveConfirmation(sessionId, callId, approved);
    },
  });
}
