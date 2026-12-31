import {
  assignmentContextWindowTokens,
  listSkillPackages,
  setPackageEnabled,
  setSkillEnabled,
  updateSessionStatus,
  withProjectPersistenceAdmission,
  type ManualCompactionOptions,
  type WorkflowRuntime,
} from '@closure/desktop-agent';
import { readTaskModelSlots } from '@closure/shell-core/config/taskModelSlots';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { getLogger } from '@closure/shell-core/logger';
import { enrichSlotAssignment } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { nativeDialoguePorts } from '../../runtime/piDurable/dialogueHostRegistry';
import type { DomainActionRegistrar } from '../../security/domainAction';
import { abortBridgeSession } from '../agyBridge';
import { createManualCompactionGeneration } from '../manualCompactionGeneration';
import { assertAgentSenderBound } from './degradationFace';
import {
  acquireProjectRun,
  markSessionUserStopped,
  registerStreamAbortController,
  streamAbortControllers,
  unregisterStreamAbortController,
} from './runLeaseRegistry';

const logger = getLogger();

export function registerSkillAndCompactIpc(
  reg: DomainActionRegistrar,
  runtime: WorkflowRuntime,
): void {
  reg.action<[string]>({
    channel: 'agent:compact-session',
    auth: 'frame-only',
    resolveProjectTarget: (sessionId) => ({
      projectPath: runtime.getSession(sessionId)?.projectPath,
    }),
    handler: async (ctx, sessionId) => {
      const session = runtime.getSession(sessionId);
      assertNotShowcaseSandboxBilling({ projectPath: session?.projectPath, event: ctx.event });
      assertAgentSenderBound(ctx.event, session?.projectPath, 'agent:compact-session');
      const COMPACT_REASONS = new Set([
        'session-not-found',
        'session-running',
        'project-busy',
        'no-compactable-messages',
        'native-compaction-refused',
        'error',
      ]);
      const rt = runtime as {
        manualCompactSessionWithOutcome?: (sid: string, opts?: ManualCompactionOptions) => unknown;
        manualCompactSession?: (sid: string, opts?: ManualCompactionOptions) => unknown;
      };
      const compactFn = rt.manualCompactSessionWithOutcome ?? rt.manualCompactSession;
      if (typeof compactFn !== 'function') {
        logger.warn(
          { sessionId },
          'agent compact-session: runtime manualCompactSession not wired up — returning false',
        );
        return { ok: false, reason: 'error' as const, detail: 'manual-compaction-not-wired' };
      }
      if (session?.status === 'running') return { ok: false, reason: 'session-running' as const };
      const gate = session
        ? acquireProjectRun(session.projectPath, sessionId)
        : { ok: true as const, release: () => {} };
      if (!gate.ok) {
        logger.warn(
          { projectPath: session?.projectPath, sessionId, heldBy: gate.held.sessionId },
          'agent compact-session rejected: another run active in this project — returning false',
        );
        return {
          ok: false,
          reason: gate.held.sessionId === sessionId ? 'session-running' : 'project-busy',
        };
      }
      const controller = new AbortController();
      let maintenance: ReturnType<typeof createManualCompactionGeneration> | undefined;
      registerStreamAbortController(sessionId, controller);
      try {
        const execute = async () => {
          try {
            const windowTokens = assignmentContextWindowTokens(
              enrichSlotAssignment(readTaskModelSlots()?.dialogue),
            );
            if (session)
              maintenance = createManualCompactionGeneration(runtime, sessionId, controller.signal);
            const compactOpts = maintenance
              ? { ...maintenance.options, ...(windowTokens === undefined ? {} : { windowTokens }) }
              : windowTokens !== undefined
                ? { windowTokens }
                : undefined;
            const res = await compactFn.call(runtime, sessionId, compactOpts);
            if (typeof res === 'boolean') return { ok: res };
            if (
              res &&
              typeof res === 'object' &&
              typeof (res as { ok?: unknown }).ok === 'boolean'
            ) {
              const r = res as Record<string, unknown>;
              const out: {
                ok: boolean;
                compactedCount?: number;
                reason?: string;
                detail?: string;
              } = { ok: r.ok as boolean };
              if (typeof r.compactedCount === 'number' && Number.isFinite(r.compactedCount))
                out.compactedCount = r.compactedCount;
              if (typeof r.reason === 'string' && COMPACT_REASONS.has(r.reason))
                out.reason = r.reason;
              if (typeof r.detail === 'string' && r.detail.trim()) out.detail = r.detail;
              return out;
            }
            logger.warn(
              { sessionId },
              'agent compact-session: runtime manualCompactSession returned a non-boolean — treating as not wired',
            );
            return { ok: false, reason: 'error', detail: 'invalid-compaction-outcome' };
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            logger.warn(
              { sessionId, err: detail },
              'agent compact-session: runtime manualCompactSession threw — returning false',
            );
            return { ok: false, reason: 'error', ...(detail ? { detail } : {}) };
          } finally {
            await maintenance?.finish().catch((error) => {
              logger.warn(
                { sessionId, err: error instanceof Error ? error.message : String(error) },
                'agent compact-session: owned maintenance cleanup failed',
              );
            });
          }
        };
        return await (session?.projectPath
          ? withProjectPersistenceAdmission(session.projectPath, execute)
          : execute());
      } finally {
        unregisterStreamAbortController(sessionId, controller);
        gate.release();
      }
    },
  });

  reg.action<[string?]>({
    channel: 'agent:list-skill-packages',
    auth: 'frame-only',
    handler: async (_ctx, projectPath) => listSkillPackages(projectPath),
  });

  reg.action<[string, boolean]>({
    channel: 'agent:set-package-enabled',
    auth: 'frame-only',
    handler: async (_ctx, packageName, enabled) => {
      await setPackageEnabled(packageName, enabled);
      return { ok: true };
    },
  });

  reg.action<[string, string, boolean]>({
    channel: 'agent:set-skill-enabled',
    auth: 'frame-only',
    handler: async (_ctx, packageName, skillName, enabled) => {
      await setSkillEnabled(packageName, skillName, enabled);
      return { ok: true };
    },
  });

  reg.action<[string, { cursor?: string; limit?: number }?]>({
    channel: 'agent:native-history',
    auth: 'frame-only',
    handler: async (ctx, sessionId, options) => {
      if (typeof sessionId !== 'string' || !sessionId.trim())
        throw new Error('native-session-history:invalid-session');
      assertAgentSenderBound(
        ctx.event,
        runtime.getSession(sessionId)?.projectPath,
        'agent:native-history',
      );
      if (
        options !== undefined &&
        (!options ||
          typeof options !== 'object' ||
          (options.cursor !== undefined && typeof options.cursor !== 'string') ||
          (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1)))
      ) {
        throw new Error('native-session-history:invalid-options');
      }
      return runtime.readNativeSessionHistory(sessionId, options);
    },
  });

  reg.action<[string, string]>({
    channel: 'agent:native-fork',
    auth: 'frame-only',
    resolveProjectTarget: (sessionId) => ({
      projectPath: runtime.getSession(sessionId)?.projectPath,
    }),
    handler: async (ctx, sessionId, nativeEntryId) => {
      if (
        typeof sessionId !== 'string' ||
        !sessionId.trim() ||
        typeof nativeEntryId !== 'string' ||
        !nativeEntryId.trim()
      ) {
        throw new Error('native-session-fork:invalid-input');
      }
      const session = runtime.getSession(sessionId);
      assertNotShowcaseSandboxWrite({ projectPath: session?.projectPath, event: ctx.event });
      assertAgentSenderBound(ctx.event, session?.projectPath, 'agent:native-fork');
      if (!session) throw new Error('session not found');
      const gate = acquireProjectRun(session.projectPath, sessionId);
      if (!gate.ok) throw new Error(`project_run_active|heldBy=${gate.held.sessionId}`);
      try {
        const fork = () => runtime.forkNativeSession(sessionId, nativeEntryId);
        return await (session.projectPath
          ? withProjectPersistenceAdmission(session.projectPath, fork)
          : fork());
      } finally {
        gate.release();
      }
    },
  });

  reg.action<[string]>({
    channel: 'agent:list-continuations',
    auth: 'frame-only',
    handler: async (ctx, sessionId) => {
      assertAgentSenderBound(
        ctx.event,
        runtime.getSession(sessionId)?.projectPath,
        'agent:list-continuations',
      );
      return runtime.listContinuations(sessionId);
    },
  });

  reg.action<[string, string]>({
    channel: 'agent:restore-continuation',
    auth: 'frame-only',
    resolveProjectTarget: (sessionId) => ({
      projectPath: runtime.getSession(sessionId)?.projectPath,
    }),
    handler: async (ctx, sessionId, continuationId) => {
      const sessionProjectPath = runtime.getSession(sessionId)?.projectPath;
      assertNotShowcaseSandboxWrite({ projectPath: sessionProjectPath, event: ctx.event });
      assertAgentSenderBound(ctx.event, sessionProjectPath, 'agent:restore-continuation');
      return runtime.restoreContinuation(sessionId, continuationId);
    },
  });

  reg.action<[string]>({
    channel: 'agent:abort-run',
    auth: 'frame-only',
    resolveProjectTarget: (sessionId) => ({
      projectPath: runtime.getSession(sessionId)?.projectPath,
    }),
    handler: async (ctx, sessionId) => {
      const abortProjectPath = runtime.getSession(sessionId)?.projectPath;
      assertNotShowcaseSandboxWrite({ projectPath: abortProjectPath, event: ctx.event });
      assertAgentSenderBound(ctx.event, abortProjectPath, 'agent:abort-run');
      logger.info({ sessionId }, 'agent:abort-run requested (UI stop)');
      markSessionUserStopped(sessionId);
      for (const controller of streamAbortControllers.get(sessionId) ?? []) controller.abort();
      if (abortBridgeSession(sessionId)) {
        logger.info(
          { sessionId },
          'agent:abort-run: aborted in-flight agy bridge session (local tool execution)',
        );
      }
      try {
        const sessionProjectPath = runtime.getSession(sessionId)?.projectPath;
        if (
          sessionProjectPath !== undefined &&
          (await nativeDialoguePorts.isProjectNativeActive(sessionProjectPath))
        ) {
          const cancelled = await nativeDialoguePorts.cancelNativeRun({
            projectPath: sessionProjectPath,
            sessionId,
            reason: 'ui-stop',
          });
          if (cancelled.cancelledConversations.length > 0) {
            logger.info(
              { sessionId, conversations: cancelled.cancelledConversations.length },
              'agent:abort-run: durable native cancel-basis revoked (held reservations retained)',
            );
          }
        }
      } catch (err) {
        logger.warn(
          { sessionId, err: err instanceof Error ? err.message : String(err) },
          'agent:abort-run: durable native cancel-basis consumption failed (live abort unchanged)',
        );
      }
      const aborted = runtime.abortRun(sessionId);
      try {
        if (abortProjectPath !== undefined) {
          updateSessionStatus(sessionId, 'aborted');
        }
      } catch {
        /* ignore if session db is unavailable */
      }
      return aborted;
    },
  });
}
