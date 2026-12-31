import { resolveEffectiveRatingTrack, type EffectiveRatingTrack } from '@closure/shared-contracts';
import {
  resolveAllowedSessionTrackScopes,
  type SessionTrackScope,
} from '@closure/shared-contracts/renderer';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { resolveProjectBookDistributionProfile } from '../agent-panel/SessionTrackControls';

export type BatchWritingGateState = {
  currentProject?: { projectId?: string; path?: string; isSandboxShowcase?: boolean } | null;
  agentViewReadonly?: boolean;
  agentMode?: string;
  agentSessionId?: string | null;
  agentSessions?: ReadonlyArray<{
    id: string;
    trackScope?: SessionTrackScope;
    permissionMode?: string;
  }>;
  agentSessionTrackScope?: SessionTrackScope;
  projectWritingRulesByPath?: Readonly<Record<string, { bookDistributionProfile?: string }>>;
};

export function isBatchWritingBlocked(state: BatchWritingGateState): boolean {
  if (!state.currentProject?.path) return true;
  if (isSandboxShowcaseMeta(state.currentProject)) return true;
  if (state.agentViewReadonly) return true;
  if (state.agentMode === 'readonly') return true;
  const activeMeta = state.agentSessions?.find((sess) => sess.id === state.agentSessionId);
  return activeMeta?.permissionMode === 'readonly';
}

export function resolveBatchWritingTrackState(state: BatchWritingGateState): {
  allowedScopes: readonly SessionTrackScope[];
  requestedScope: SessionTrackScope;
  resolvedTrack: EffectiveRatingTrack;
  allowAdult: boolean;
  trackMismatch: boolean;
  isDualTrack: boolean;
} {
  const isSandbox = isSandboxShowcaseMeta(state.currentProject);
  const bookProfile = resolveProjectBookDistributionProfile(
    state.currentProject?.path,
    state.projectWritingRulesByPath,
  );
  const allowedScopes = resolveAllowedSessionTrackScopes(bookProfile, isSandbox);
  const activeMeta = state.agentSessions?.find((sess) => sess.id === state.agentSessionId);
  const rawRequested = activeMeta?.trackScope ?? state.agentSessionTrackScope ?? 'public';
  const requestedScope: SessionTrackScope = rawRequested === 'adult' ? 'adult' : 'public';
  const decision = resolveEffectiveRatingTrack({
    bookDistributionProfile: bookProfile,
    sessionTrackScope: requestedScope,
    inProjectContext: true,
  });
  const scopeAllowed = allowedScopes.includes(requestedScope);
  const trackMismatch =
    !scopeAllowed ||
    (decision.allowAdult && requestedScope !== 'adult') ||
    (!decision.allowAdult && requestedScope === 'adult');
  return {
    allowedScopes,
    requestedScope,
    resolvedTrack: decision.track,
    allowAdult: decision.allowAdult,
    trackMismatch,
    isDualTrack: allowedScopes.length > 1,
  };
}
