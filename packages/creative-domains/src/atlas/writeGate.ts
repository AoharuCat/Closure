/**
 * Pure Atlas Git-transition write-gate & session-revision epoch state.
 * Extracted from `ipc/gitRestoreCoordinator.ts` (blueprint §2.2 G4 #26) so
 * `atlas/syncAutoReflow.ts` has zero upward imports on `ipc/`.
 */
import type { NativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import { projectWriteKey } from '@closure/storage-engine/fs/projectWriteLock';

export interface AtlasGitTransitionGateState {
  writesSuspended: boolean;
  activeActionId: string | null;
  sessionRevisionEpoch: number;
  lastInvalidatedAt: string | null;
  lastTransitionReason: 'git-restore' | 'git-branch-switch' | 'reconcile' | null;
}

export interface AtlasRestoreGateListener {
  onSeal?(owner: NativeRestoreWriteOwner, reason: 'git-restore' | 'git-branch-switch'): void;
  onInvalidate?(
    projectPath: string,
    epoch: number,
    reason: 'git-restore' | 'git-branch-switch' | 'reconcile',
  ): void;
  onRelease?(projectPath: string): void;
}

export interface AtlasDanglingStoryChangeDiagnostic {
  operationId: string;
  historyId: string;
  revision: number;
  episodeId: string;
  code: 'atlas-story-change-dangling-episode';
  message: string;
  suggestedAction: 'undo_story_change';
}

export interface AtlasGitTransitionReconcileSummary {
  present: boolean;
  valid: boolean;
  revision: number | null;
  sessionEpoch: number;
  validationDiagnostics: string[];
  danglingStoryChanges: AtlasDanglingStoryChangeDiagnostic[];
  clearedStaleSyncConflicts: number;
  notifiedUi: boolean;
}

const atlasTransitionGates = new Map<string, AtlasGitTransitionGateState>();
const atlasGateListeners = new Set<AtlasRestoreGateListener>();
const lastAtlasTransitionSummaries = new Map<string, AtlasGitTransitionReconcileSummary>();

function getOrCreateAtlasGate(projectPath: string): AtlasGitTransitionGateState {
  const key = projectWriteKey(projectPath);
  let state = atlasTransitionGates.get(key);
  if (!state) {
    state = {
      writesSuspended: false,
      activeActionId: null,
      sessionRevisionEpoch: 0,
      lastInvalidatedAt: null,
      lastTransitionReason: null,
    };
    atlasTransitionGates.set(key, state);
  }
  return state;
}

/** Registers a Main-process Atlas session host listener for Git restore/branch-switch quiesce & invalidation. */
export function registerAtlasRestoreGateListener(listener: AtlasRestoreGateListener): () => void {
  atlasGateListeners.add(listener);
  return () => {
    atlasGateListeners.delete(listener);
  };
}

export function isAtlasWritesSuspendedForGitTransition(projectPath: string): boolean {
  return atlasTransitionGates.get(projectWriteKey(projectPath))?.writesSuspended === true;
}

export function assertAtlasWriteGateOpen(projectPath: string): void {
  if (isAtlasWritesSuspendedForGitTransition(projectPath)) {
    throw new Error('atlas-writes-suspended-for-git-transition');
  }
}

export function getAtlasSessionRevisionEpoch(projectPath: string): number {
  return atlasTransitionGates.get(projectWriteKey(projectPath))?.sessionRevisionEpoch ?? 0;
}

export function assertAtlasSessionRevisionCurrent(
  projectPath: string,
  capturedEpoch: number,
): void {
  const current = getAtlasSessionRevisionEpoch(projectPath);
  if (current !== capturedEpoch) {
    throw new Error('atlas-session-revision-invalidated');
  }
}

export function getAtlasGitTransitionGateState(
  projectPath: string,
): Readonly<AtlasGitTransitionGateState> {
  return { ...getOrCreateAtlasGate(projectPath) };
}

export function getLastAtlasGitTransitionSummary(
  projectPath: string,
): AtlasGitTransitionReconcileSummary | null {
  return lastAtlasTransitionSummaries.get(projectWriteKey(projectPath)) ?? null;
}

export function setLastAtlasGitTransitionSummary(
  projectPath: string,
  summary: AtlasGitTransitionReconcileSummary,
): void {
  lastAtlasTransitionSummaries.set(projectWriteKey(projectPath), summary);
}

export function bumpAtlasSessionRevisionEpoch(
  projectPath: string,
  reason: 'git-restore' | 'git-branch-switch' | 'reconcile',
): number {
  const gate = getOrCreateAtlasGate(projectPath);
  gate.sessionRevisionEpoch += 1;
  gate.lastInvalidatedAt = new Date().toISOString();
  gate.lastTransitionReason = reason;
  for (const listener of atlasGateListeners) {
    try {
      listener.onInvalidate?.(projectPath, gate.sessionRevisionEpoch, reason);
    } catch {
      // Best-effort session invalidation hook.
    }
  }
  return gate.sessionRevisionEpoch;
}

/**
 * Suspends Atlas writes for a Git restore or parallel branch switch and provides
 * deterministic session-revision invalidation and release handles.
 */
export function sealAtlasForGitTransition(
  owner: NativeRestoreWriteOwner,
  reason: 'git-restore' | 'git-branch-switch',
): { invalidateSessionRevision(): number; release(): void } {
  const gate = getOrCreateAtlasGate(owner.projectPath);
  gate.writesSuspended = true;
  gate.activeActionId = owner.request.actionId;
  for (const listener of atlasGateListeners) {
    try {
      listener.onSeal?.(owner, reason);
    } catch {
      // Best-effort seal hook; project lock fence remains authoritative.
    }
  }
  let released = false;
  let invalidated = false;
  return {
    invalidateSessionRevision(): number {
      if (invalidated) return gate.sessionRevisionEpoch;
      invalidated = true;
      return bumpAtlasSessionRevisionEpoch(owner.projectPath, reason);
    },
    release(): void {
      if (released) return;
      released = true;
      if (gate.activeActionId === owner.request.actionId) {
        gate.writesSuspended = false;
        gate.activeActionId = null;
      }
      for (const listener of atlasGateListeners) {
        try {
          listener.onRelease?.(owner.projectPath);
        } catch {
          // Best-effort release hook.
        }
      }
    },
  };
}
