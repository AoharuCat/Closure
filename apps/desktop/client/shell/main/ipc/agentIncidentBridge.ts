import {
  clearInjectedRuntimeIncidentIds,
  registerRuntimeIncidentAgentHooks,
  registerRuntimeIncidentsProvider,
  type RuntimeIncidentAgentHooks,
  type WorkflowRuntime,
} from '@closure/desktop-agent';
import {
  MAX_AUTO_RESUME_ATTEMPTS,
  type RuntimeIncidentCardPayload,
  type RuntimeIncidentCategory,
  type RuntimeIncidentRecord,
} from '@closure/shared-contracts';
import { registerProjectDbCloseHook } from '@closure/storage-engine/db/projectDatabase';
import { getLogger } from '@closure/shell-core/logger';
import {
  classifyProviderFailureCategory,
  emitRuntimeIncident,
  isLocalRuntimeFailureError,
} from '@closure/shell-core/observability/incidentSink';
import {
  createRuntimeIncidentCoordinator,
  getSharedRuntimeIncidentCoordinator,
  installRuntimeIncidentCoordinator,
  type RuntimeIncidentAutoResumeHandler,
  type RuntimeIncidentAutoResumeResult,
  type RuntimeIncidentCoordinator,
  type RuntimeIncidentPermissionMode,
  type RuntimeIncidentWakeLeaderRequest,
  type RuntimeIncidentWakeLeaderResult,
} from '../observability/runtimeIncidentCoordinator';
import {
  getRuntimeIncidentInbox,
  type RuntimeIncidentInbox,
} from '../observability/runtimeIncidentInbox';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';

const STUB_AGENT_NAMES = new Set(['chapter-chain-dogfood', 'chapter-reextract']);
const HARD_D_PROVIDER_CATEGORIES = new Set<string>([
  'auth',
  'quota',
  'credits-exhausted',
  'account-disabled',
  'verification-required',
  'network',
]);

export type ControlInquiryRunFn = (input: {
  projectPath: string;
  runId: string;
  action: 'resume';
  autoResume?: boolean;
}) => Promise<{ ok: boolean; error?: string }>;

export interface AgentIncidentBridgeDeps {
  readonly getRuntime: () => WorkflowRuntime | undefined;
  readonly isProjectLeaderRunActive: (projectPath: string | undefined) => boolean;
  readonly emitStreamEvent: (payload: Record<string, unknown>) => void;
  readonly inbox?: RuntimeIncidentInbox;
  readonly coordinator?: RuntimeIncidentCoordinator;
  readonly useIsolatedCoordinator?: boolean;
  readonly controlInquiryRun?: ControlInquiryRunFn;
}

export interface InstalledAgentIncidentBridge {
  readonly coordinator: RuntimeIncidentCoordinator;
  readonly inbox: RuntimeIncidentInbox;
  readonly agentHooks: RuntimeIncidentAgentHooks;
  readonly dispose: () => void;
}

type LeaderSessionLike = {
  id: string;
  projectPath?: string;
  status?: string;
  sessionRole?: 'primary' | 'child' | 'fork';
  agentName?: string;
  permissionMode?: string;
  behaviorMode?: string;
};

function safeResolveAllowAdult(projectPath?: string): boolean {
  if (!projectPath?.trim()) return false;
  try {
    return resolveProjectEffectiveRatingTrack(projectPath).allowAdult;
  } catch {
    return false;
  }
}

function safeIsShowcaseSandbox(projectPath?: string): boolean {
  if (!projectPath?.trim()) return false;
  try {
    return isShowcaseSandboxTarget({ projectPath });
  } catch {
    return false;
  }
}

function resolveTargetLeaderSession(
  runtime: WorkflowRuntime | undefined,
  projectPath: string | undefined,
  sessionId: string | undefined,
): LeaderSessionLike | undefined {
  if (!runtime) return undefined;
  if (sessionId?.trim()) {
    const direct = runtime.getSession(sessionId.trim(), projectPath) as
      | LeaderSessionLike
      | undefined;
    if (direct && direct.sessionRole !== 'child' && !STUB_AGENT_NAMES.has(direct.agentName ?? '')) {
      return direct;
    }
  }
  if (!projectPath?.trim()) return undefined;
  try {
    const listed = runtime.listSessions(projectPath)?.sessions ?? [];
    const sorted = [...listed]
      .filter((s) => s.id && s.sessionRole !== 'child' && !STUB_AGENT_NAMES.has(s.agentName))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    for (const candidate of sorted) {
      const live = runtime.getSession(candidate.id, projectPath) as LeaderSessionLike | undefined;
      if (live) return live;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function mapPermissionMode(
  session: LeaderSessionLike | undefined,
): RuntimeIncidentPermissionMode | undefined {
  if (!session) return undefined;
  if (session.behaviorMode === 'discuss') return 'discussion';
  const mode = session.permissionMode;
  if (
    mode === 'readonly' ||
    mode === 'discussion' ||
    mode === 'suggest' ||
    mode === 'execution' ||
    mode === 'auto'
  ) {
    return mode;
  }
  return undefined;
}

function createDeepInquiryAutoResumeHandler(
  controlOverride?: ControlInquiryRunFn,
): RuntimeIncidentAutoResumeHandler {
  return async (record: RuntimeIncidentRecord): Promise<RuntimeIncidentAutoResumeResult> => {
    if (!record.projectPath || !record.runId) {
      return { ok: false, error: 'missing-project-or-run-id' };
    }
    const controlFn: ControlInquiryRunFn =
      controlOverride ??
      (async (input) => {
        const mod = await import('../runtime/deepInquiry/inquiryGraphV20');
        return mod.controlInquiryRun(input);
      });
    let res: { ok: boolean; error?: string };
    try {
      res = await controlFn({
        projectPath: record.projectPath,
        runId: record.runId,
        action: 'resume',
        autoResume: true,
      });
    } catch (caught) {
      const err = caught instanceof Error ? caught.message : String(caught);
      const cat = classifyProviderFailureCategory(undefined, err);
      return {
        ok: false,
        error: err,
        ...(cat && cat !== 'provider' ? { errorCategory: cat } : {}),
      };
    }
    if (res.ok) return { ok: true, stillRunning: true };
    const err = res.error ?? 'deep-inquiry-auto-resume-failed';
    if (err.includes('auto-resume-limit')) return { ok: false, exhausted: true, error: err };
    if (/sandbox|readonly|forbidden|SHOWCASE_SANDBOX/i.test(err)) {
      return { ok: false, forbidden: true, error: err };
    }
    const cat = classifyProviderFailureCategory(undefined, err);
    return {
      ok: false,
      error: err,
      ...(cat && cat !== 'provider' ? { errorCategory: cat } : {}),
    };
  };
}

function createBgAgentAutoResumeHandler(
  getRuntime: () => WorkflowRuntime | undefined,
): RuntimeIncidentAutoResumeHandler {
  return async (record: RuntimeIncidentRecord): Promise<RuntimeIncidentAutoResumeResult> => {
    if (!record.taskId) return { ok: false, error: 'missing-task-id' };
    const runtime = getRuntime();
    if (!runtime || typeof runtime.resumeBgTask !== 'function') {
      return { ok: false, error: 'runtime-unavailable' };
    }
    const resumeFn = runtime.resumeBgTask as (
      taskId: string,
      opts?: { projectPath?: string; initiatedBy?: 'leader' | 'author'; autoResume?: boolean },
    ) => Promise<{ ok: boolean; code?: string; error?: string }>;
    const res = await resumeFn.call(runtime, record.taskId, {
      ...(record.projectPath ? { projectPath: record.projectPath } : {}),
      initiatedBy: 'leader',
      autoResume: true,
    });
    if (res.ok) return { ok: true, stillRunning: true };
    const err = res.error ?? res.code ?? 'bg-auto-resume-failed';
    if (res.code === 'auto-resume-limit') return { ok: false, exhausted: true, error: err };
    if (res.code === 'aborted-by-author') return { ok: false, forbidden: true, error: err };
    return { ok: false, error: err };
  };
}

/**
 * Installs the Shell <-> Agent runtime incident bridge:
 * - Passive `<session_state>` Incident Inbox provider + `completed`-only reported acknowledgement
 * - Idle Leader wake via `runtime.notifyLeaderEvent` (sandbox & readonly/discussion fail-closed)
 * - Tier-D zero-LLM local card push over `agent:stream-event` (`{ type: 'runtime_incident_card', card }`)
 * - Bounded Tier-A auto-resume handlers (`deep-inquiry`, `bg-agent`, hard cap <= 1)
 * - Project DB close cleanup to prevent cross-project incident bleed
 */
export function installAgentIncidentBridge(
  deps: AgentIncidentBridgeDeps,
): InstalledAgentIncidentBridge {
  const inbox = deps.inbox ?? getRuntimeIncidentInbox();

  const isLeaderBusy = (
    projectPath: string | undefined,
    sessionId: string | undefined,
  ): boolean => {
    if (deps.isProjectLeaderRunActive(projectPath)) return true;
    const target = resolveTargetLeaderSession(deps.getRuntime(), projectPath, sessionId);
    return target?.status === 'running';
  };

  const resolveSessionPermissionMode = (
    projectPath: string | undefined,
    sessionId: string | undefined,
  ): RuntimeIncidentPermissionMode | undefined =>
    mapPermissionMode(resolveTargetLeaderSession(deps.getRuntime(), projectPath, sessionId));

  const wakeLeader = async (
    req: RuntimeIncidentWakeLeaderRequest,
  ): Promise<RuntimeIncidentWakeLeaderResult> => {
    const runtime = deps.getRuntime();
    const target = resolveTargetLeaderSession(runtime, req.projectPath, req.sessionId);
    if (!runtime || !target) return { delivered: false, queued: true };
    const effectiveProjectPath = req.projectPath ?? target.projectPath;
    if (safeIsShowcaseSandbox(effectiveProjectPath)) {
      return { delivered: false };
    }
    const mode = mapPermissionMode(target);
    if (mode === 'readonly' || mode === 'discussion') {
      return { delivered: false };
    }
    if (deps.isProjectLeaderRunActive(effectiveProjectPath) || target.status === 'running') {
      return { delivered: false, busy: true };
    }
    if (typeof runtime.notifyLeaderEvent !== 'function') {
      return { delivered: false, queued: true };
    }
    const first = req.incidents[0];
    const incidentIds = req.incidents.map((item) => item.incidentId);
    try {
      const delivered = await runtime.notifyLeaderEvent(target.id, {
        kind: 'bg_completed_event',
        userContent: req.prompt,
        dedupeKey: `incident:${incidentIds.join(',')}`,
        bgInfo: {
          taskId: first?.incidentId ?? 'incident',
          role: first?.subsystem ?? 'runtime',
          childSessionId: '',
          digest: (first?.title ?? '运行时异常').slice(0, 120),
        },
        logMeta: { incidentIds, reason: req.reason },
      });
      return delivered ? { delivered: true } : { delivered: false, queued: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errCat = classifyProviderFailureCategory(undefined, msg) ?? 'provider';
      getLogger().warn(
        { sessionId: target.id, incidentIds, err: msg },
        'agentIncidentBridge: leader wake failed; degrading to local card',
      );
      return { delivered: false, failed: true, error: msg, errorCategory: errCat };
    }
  };

  const emitLocalIncidentCard = (card: RuntimeIncidentCardPayload): void => {
    deps.emitStreamEvent({
      type: 'runtime_incident_card',
      card,
      ...(card.sessionId ? { sessionId: card.sessionId } : {}),
      ...(card.projectPath ? { projectPath: card.projectPath } : {}),
    });
  };

  const hooks = {
    inbox,
    isShowcaseSandbox: safeIsShowcaseSandbox,
    resolveAllowAdult: safeResolveAllowAdult,
    resolveSessionPermissionMode,
    isLeaderBusy,
    wakeLeader,
    emitLocalIncidentCard,
    autoResumeHandlers: {
      'deep-inquiry': createDeepInquiryAutoResumeHandler(deps.controlInquiryRun),
      'bg-agent': createBgAgentAutoResumeHandler(deps.getRuntime),
    },
  };

  let coordinator: RuntimeIncidentCoordinator;
  let stopCoordinator: () => void;
  if (deps.coordinator) {
    coordinator = deps.coordinator;
    coordinator.setHooks(hooks);
    stopCoordinator = coordinator.start();
  } else if (deps.useIsolatedCoordinator) {
    coordinator = createRuntimeIncidentCoordinator(hooks);
    stopCoordinator = coordinator.start();
  } else {
    coordinator = getSharedRuntimeIncidentCoordinator();
    stopCoordinator = installRuntimeIncidentCoordinator(hooks);
  }

  registerRuntimeIncidentsProvider((projectPath, sessionId) => {
    const snap = inbox.getPendingSummaryForSession(projectPath, sessionId, {
      allowAdult: safeResolveAllowAdult(projectPath),
    });
    return snap.incidentIds.length > 0 && snap.markdown
      ? { incidentIds: snap.incidentIds, markdown: snap.markdown }
      : null;
  });

  const agentHooks: RuntimeIncidentAgentHooks = {
    markIncidentsReported: (projectPath, incidentIds) => {
      inbox.markIncidentsReported(projectPath, incidentIds);
    },
    onDialogueStreamError: (info) => {
      if (isLocalRuntimeFailureError(info.errorMessage)) return;
      const cat = classifyProviderFailureCategory(undefined, info.errorMessage);
      if (cat === null || !HARD_D_PROVIDER_CATEGORIES.has(cat)) return;
      inbox.recordProviderOutcome({
        success: false,
        errorKind: cat,
        errorMessage: info.errorMessage,
      });
    },
    onBgTaskFailed: (info) => {
      const rawCat = isLocalRuntimeFailureError(info.error)
        ? 'task_failed'
        : classifyProviderFailureCategory(undefined, info.error);
      if (rawCat === null) return false;
      const category: RuntimeIncidentCategory = rawCat === 'provider' ? 'task_failed' : rawCat;
      const exhausted = info.autoResumeCount >= MAX_AUTO_RESUME_ATTEMPTS;
      return emitRuntimeIncident({
        ...(info.projectPath ? { projectPath: info.projectPath } : {}),
        sessionId: info.parentSessionId,
        subsystem: 'bg-agent',
        category,
        taskId: info.taskId,
        title: `后台任务执行失败（${info.role}）`,
        summary: info.error,
        errorMessage: info.error,
        autoResumeCount: info.autoResumeCount,
        recoverable: !exhausted,
      });
    },
  };
  registerRuntimeIncidentAgentHooks(agentHooks);

  const unsubProjectClose = registerProjectDbCloseHook((projectDir) => {
    inbox.clearProjectIncidents(projectDir);
  });

  return {
    coordinator,
    inbox,
    agentHooks,
    dispose: () => {
      stopCoordinator();
      unsubProjectClose();
      registerRuntimeIncidentsProvider(null);
      registerRuntimeIncidentAgentHooks(null);
      clearInjectedRuntimeIncidentIds();
    },
  };
}

/** Cleans up per-session injected incident tracking when sessions are deleted. */
export function cleanupIncidentStateForDeletedSessions(sessionIds: readonly string[]): void {
  for (const sid of sessionIds) {
    clearInjectedRuntimeIncidentIds(sid);
  }
}
