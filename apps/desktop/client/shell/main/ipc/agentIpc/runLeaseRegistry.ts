import {
  MAX_BG_PER_PROJECT,
  cancelBgTasksForProject,
  drainPendingLeaderWakeupsForProject,
  type WorkflowRuntime,
} from '@closure/desktop-agent';
import {
  assertProjectRestoreAdmissionOpen,
  projectWriteKey,
} from '@closure/storage-engine/fs/projectWriteLock';
import { getLogger } from '@closure/shell-core/logger';
import type { NativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import { abortBridgeSession } from '../agyBridge';
import * as projectIpc from '../projectIpc';
import {
  clearDeferredChaptersMetaSync,
  flushDeferredChaptersMetaSync,
  setProjectMetaLeaderRunChecker,
} from '../projectMetaRunGate';

const logger = getLogger();

let runtime: WorkflowRuntime | undefined;

export function setAgentRuntimeInternal(next: WorkflowRuntime): void {
  runtime = next;
}

export function getAgentRuntime(): WorkflowRuntime {
  if (!runtime) {
    throw new Error('agent runtime not initialised — registerAgentIpc must run first');
  }
  return runtime;
}

export const streamAbortControllers = new Map<string, Set<AbortController>>();

const userStoppedSessionIds = new Set<string>();

export function markSessionUserStopped(sessionId: string): void {
  if (sessionId) userStoppedSessionIds.add(sessionId);
}

export function clearSessionUserStopped(sessionId: string): void {
  if (sessionId) userStoppedSessionIds.delete(sessionId);
}

export function isSessionUserStopped(sessionId: string): boolean {
  return Boolean(sessionId && userStoppedSessionIds.has(sessionId));
}

export function registerStreamAbortController(
  sessionId: string,
  controller: AbortController,
): void {
  const set = streamAbortControllers.get(sessionId);
  if (set) set.add(controller);
  else streamAbortControllers.set(sessionId, new Set([controller]));
}

export function unregisterStreamAbortController(
  sessionId: string,
  controller: AbortController,
): void {
  const set = streamAbortControllers.get(sessionId);
  if (!set) return;
  set.delete(controller);
  if (set.size === 0) streamAbortControllers.delete(sessionId);
}

export function hasActiveStreamAbortController(sessionId: string): boolean {
  return streamAbortControllers.has(sessionId);
}

export type ProjectRunLease = { sessionId: string; projectPath: string; stubSessionId?: string };

export type ProjectRunLeaseEntry = {
  lease: ProjectRunLease | null;
  refCount: number;
  bgSessions: Map<string, number>;
  restoreOwner?: NativeRestoreWriteOwner;
  restoreWaiters?: Array<() => void>;
};

export const projectActiveRuns = new Map<string, ProjectRunLeaseEntry>();

function settleRestoreRunWaiters(entry: ProjectRunLeaseEntry): void {
  if (entry.refCount > 0 || entry.bgSessions.size) return;
  const waiters = entry.restoreWaiters ?? [];
  entry.restoreWaiters = [];
  for (const done of waiters) done();
}

/** Completion is the existing leader/bg finally release, never a status reset. */
export function sealAgentRunsForRestore(owner: NativeRestoreWriteOwner): void {
  const key = projectWriteKey(owner.projectPath);
  const entry: ProjectRunLeaseEntry = projectActiveRuns.get(key) ?? {
    lease: null,
    refCount: 0,
    bgSessions: new Map(),
  };
  if (entry.restoreOwner) throw new Error('project-restore-busy');
  entry.restoreOwner = owner;
  projectActiveRuns.set(key, entry);
  clearDeferredChaptersMetaSync(owner.projectPath);
  owner.attach('agent', {
    assertSealed() {
      if (projectActiveRuns.get(key) !== entry || entry.restoreOwner !== owner)
        throw new Error('restore-run-owner-changed');
    },
    async drain() {
      try {
        if (typeof cancelBgTasksForProject === 'function')
          cancelBgTasksForProject(owner.projectPath);
      } catch {
        /* bg registry optional in partial mocks */
      }
      const sessions = new Set([
        ...entry.bgSessions.keys(),
        ...(entry.lease ? [entry.lease.stubSessionId ?? entry.lease.sessionId] : []),
      ]);
      for (const id of sessions) {
        for (const controller of streamAbortControllers.get(id) ?? []) controller.abort();
        abortBridgeSession(id);
        getAgentRuntime().abortRun(id);
      }
      if (entry.refCount > 0 || entry.bgSessions.size)
        await new Promise<void>((resolve) => {
          (entry.restoreWaiters ??= []).push(resolve);
        });
    },
    release() {
      if (entry.restoreOwner !== owner) throw new Error('restore-run-owner-changed');
      clearDeferredChaptersMetaSync(owner.projectPath);
      entry.restoreOwner = undefined;
      if (!entry.refCount && !entry.bgSessions.size) projectActiveRuns.delete(key);
    },
  });
}

export const CHAIN_RUN_LEASE_ID = 'chain-run:closure';

export const STUB_CHAIN_AGENT_NAMES = new Set(['chapter-chain-dogfood', 'chapter-reextract']);

export function isListableSession(s: { sessionRole?: string | null; agentName: string }): boolean {
  if (s.sessionRole === 'child') return false;
  return !STUB_CHAIN_AGENT_NAMES.has(s.agentName);
}

export type ProjectRunGateResult =
  { ok: true; release: () => void } | { ok: false; held: ProjectRunLease };

export type BgRunGateResult =
  | { ok: true; release: () => void }
  | { ok: false; code: 'bg_capacity'; runningCount: number; cap: number; projectPath: string };

function noopRelease(): void {
  /* no-op */
}

function onLeaderLeaseReleased(projectPath: string, restoreOwner: unknown): void {
  if (restoreOwner) return;
  if (typeof projectIpc.consumeDeferredUnwatchHostClose === 'function') {
    projectIpc.consumeDeferredUnwatchHostClose(projectPath);
  }
  void flushDeferredChaptersMetaSync(projectPath).catch((err) => {
    getLogger().warn(
      { projectPath, err: err instanceof Error ? err.message : String(err) },
      'flushDeferredChaptersMetaSync failed',
    );
  });
  if (typeof drainPendingLeaderWakeupsForProject === 'function') {
    drainPendingLeaderWakeupsForProject(projectPath);
  }
}

export function acquireProjectRun(
  projectPath: string | undefined,
  sessionId: string,
): ProjectRunGateResult {
  if (projectPath) assertProjectRestoreAdmissionOpen(projectPath);
  if (!projectPath) return { ok: true, release: noopRelease };
  const key = projectWriteKey(projectPath);
  const entry = projectActiveRuns.get(key);
  if (entry && entry.lease && entry.lease.sessionId !== sessionId) {
    return { ok: false, held: entry.lease };
  }
  if (entry && entry.lease) {
    entry.refCount += 1;
  } else if (entry) {
    entry.lease = { sessionId, projectPath };
    entry.refCount = 1;
  } else {
    projectActiveRuns.set(key, {
      lease: { sessionId, projectPath },
      refCount: 1,
      bgSessions: new Map(),
    });
  }
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      const current = projectActiveRuns.get(key);
      if (!current || current.lease?.sessionId !== sessionId) return;
      current.refCount -= 1;
      if (current.refCount <= 0) {
        current.lease = null;
        settleRestoreRunWaiters(current);
        if (current.bgSessions.size === 0 && !current.restoreOwner) projectActiveRuns.delete(key);
        onLeaderLeaseReleased(projectPath, current.restoreOwner);
      }
    },
  };
}

export function acquireBgRun(
  projectPath: string | undefined,
  childSessionId: string,
): BgRunGateResult {
  if (projectPath) assertProjectRestoreAdmissionOpen(projectPath);
  if (!projectPath) return { ok: true, release: noopRelease };
  const key = projectWriteKey(projectPath);
  let entry = projectActiveRuns.get(key);
  if (!entry) {
    entry = { lease: null, refCount: 0, bgSessions: new Map() };
    projectActiveRuns.set(key, entry);
  }
  const prev = entry.bgSessions.get(childSessionId) ?? 0;
  if (prev === 0 && entry.bgSessions.size >= MAX_BG_PER_PROJECT) {
    return {
      ok: false,
      code: 'bg_capacity',
      runningCount: entry.bgSessions.size,
      cap: MAX_BG_PER_PROJECT,
      projectPath,
    };
  }
  entry.bgSessions.set(childSessionId, prev + 1);
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      releaseBgRun(projectPath, childSessionId);
    },
  };
}

export function releaseBgRun(projectPath: string | undefined, childSessionId: string): void {
  if (!projectPath) return;
  const key = projectWriteKey(projectPath);
  const entry = projectActiveRuns.get(key);
  if (!entry) return;
  const count = (entry.bgSessions.get(childSessionId) ?? 0) - 1;
  if (count <= 0) entry.bgSessions.delete(childSessionId);
  else entry.bgSessions.set(childSessionId, count);
  settleRestoreRunWaiters(entry);
  if (entry.bgSessions.size === 0 && !entry.lease && !entry.restoreOwner)
    projectActiveRuns.delete(key);
}

export function releaseProjectRun(projectPath: string | undefined, sessionId: string): void {
  if (!projectPath) return;
  const key = projectWriteKey(projectPath);
  const entry = projectActiveRuns.get(key);
  if (entry && entry.lease?.sessionId === sessionId) {
    entry.lease = null;
    entry.refCount = 0;
    settleRestoreRunWaiters(entry);
    if (entry.bgSessions.size === 0 && !entry.restoreOwner) projectActiveRuns.delete(key);
    onLeaderLeaseReleased(projectPath, entry.restoreOwner);
  }
}

export function setChainRunStubSession(
  projectPath: string | undefined,
  leaseSessionId: string,
  stubSessionId: string,
): void {
  if (!projectPath) return;
  const entry = projectActiveRuns.get(projectWriteKey(projectPath));
  if (entry?.lease?.sessionId === leaseSessionId) entry.lease.stubSessionId = stubSessionId;
}

export function getProjectActiveRuns(): ReadonlyMap<string, ProjectRunLeaseEntry> {
  return projectActiveRuns;
}

export function isProjectLeaderRunActive(projectPath: string | undefined): boolean {
  if (!projectPath) return false;
  const entry = projectActiveRuns.get(projectWriteKey(projectPath));
  return entry?.lease != null;
}

if (typeof projectIpc.setUnwatchProjectRunChecker === 'function') {
  projectIpc.setUnwatchProjectRunChecker(isProjectLeaderRunActive);
}
setProjectMetaLeaderRunChecker(isProjectLeaderRunActive);

export function isChainStubSessionUnderActiveRun(projectPath: string, sessionId: string): boolean {
  const lease = projectActiveRuns.get(projectWriteKey(projectPath))?.lease;
  if (!lease) return false;
  if (lease.stubSessionId === sessionId) return true;
  if (lease.sessionId === sessionId) {
    const agentName = getAgentRuntime()
      .listSessions(projectPath)
      .sessions.find((s) => s.id === sessionId)?.agentName;
    if (agentName === undefined) {
      logger.warn(
        { sessionId, projectPath },
        'delete-session guard: lease.sessionId matches but session unresolvable — guard fail-open',
      );
    }
    return agentName !== undefined && STUB_CHAIN_AGENT_NAMES.has(agentName);
  }
  return false;
}
