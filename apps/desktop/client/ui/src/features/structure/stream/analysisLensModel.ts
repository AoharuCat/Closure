import { useSyncExternalStore } from 'react';
import type {
  SceneGraphIssue,
  WorldSimDashboardState,
  WorldSimV2OverrideItemKind,
} from '@closure/shared-contracts/renderer';
import type {
  SpatialContinuityIssue,
  SpatialContinuityIssueCode,
} from '../../../shared/api/atlasEcosystem';
import { registerProjectReset } from '../../../shared/store/resetRegistry';

export type IssueTargetKind = 'node' | 'edge' | 'line';
export const TWIST_FAIRNESS_ISSUE_CODE = 'twist-insufficient-foreshadow';

export const SPATIAL_CONTINUITY_ISSUE_CODES: ReadonlySet<SpatialContinuityIssueCode> = new Set([
  'spatial-travel-conflict',
  'spatial-secret-leak',
]);

export function isSpatialContinuityIssueCode(code: string): code is SpatialContinuityIssueCode {
  return SPATIAL_CONTINUITY_ISSUE_CODES.has(code as SpatialContinuityIssueCode);
}

export function isTwistFairnessIssue(issue: SceneGraphIssue): boolean {
  return issue.code === TWIST_FAIRNESS_ISSUE_CODE;
}

export function spatialContinuityToSceneGraphIssue(issue: SpatialContinuityIssue): SceneGraphIssue {
  return {
    code: issue.issueCode,
    severity: issue.severity,
    message: issue.message,
    suggestion: issue.suggestion,
    targets: [{ kind: 'node', id: issue.sceneId }],
  };
}

let spatialValidationEnabled = false;
const spatialListeners = new Set<() => void>();

export function getSpatialValidationEnabled(): boolean {
  return spatialValidationEnabled;
}

export function setSpatialValidationEnabled(enabled: boolean): void {
  if (spatialValidationEnabled === enabled) return;
  spatialValidationEnabled = enabled;
  spatialListeners.forEach((fn) => fn());
}

export function resetSpatialValidationState(): void {
  setSpatialValidationEnabled(false);
}

export function useSpatialValidationEnabled(): boolean {
  return useSyncExternalStore(
    (fn) => {
      spatialListeners.add(fn);
      return () => spatialListeners.delete(fn);
    },
    getSpatialValidationEnabled,
    getSpatialValidationEnabled,
  );
}

let undercurrentOverlayEnabled = false;
const undercurrentListeners = new Set<() => void>();

export function getUndercurrentOverlayEnabled(): boolean {
  return undercurrentOverlayEnabled;
}

export function setUndercurrentOverlayEnabled(enabled: boolean): void {
  if (undercurrentOverlayEnabled === enabled) return;
  undercurrentOverlayEnabled = enabled;
  undercurrentListeners.forEach((fn) => fn());
}

export function resetUndercurrentOverlayState(): void {
  setUndercurrentOverlayEnabled(false);
}

export function useUndercurrentOverlayEnabled(): boolean {
  return useSyncExternalStore(
    (fn) => {
      undercurrentListeners.add(fn);
      return () => undercurrentListeners.delete(fn);
    },
    getUndercurrentOverlayEnabled,
    getUndercurrentOverlayEnabled,
  );
}

registerProjectReset(() => {
  setSpatialValidationEnabled(false);
  setUndercurrentOverlayEnabled(false);
});

export type IssueLookup = {
  node: Map<string, SceneGraphIssue[]>;
  edge: Map<string, SceneGraphIssue[]>;
  line: Map<string, SceneGraphIssue[]>;
};

export function indexIssuesByTarget(issues: readonly SceneGraphIssue[]): IssueLookup {
  const lookup: IssueLookup = { node: new Map(), edge: new Map(), line: new Map() };
  for (const issue of issues) {
    for (const target of issue.targets) {
      const bucket = lookup[target.kind];
      if (!bucket) continue;
      const list = bucket.get(target.id);
      if (list) list.push(issue);
      else bucket.set(target.id, [issue]);
    }
  }
  return lookup;
}

export type IssueSummary = {
  maxSeverity: 'error' | 'warning' | 'info';
  count: number;
  tooltip: string;
};

const SEVERITY_RANK: Record<'error' | 'warning' | 'info', number> = {
  error: 3,
  warning: 2,
  info: 1,
};

export function summarizeIssues(issues: readonly SceneGraphIssue[]): IssueSummary {
  let maxSeverity: 'error' | 'warning' | 'info' = 'info';
  for (const issue of issues) {
    if (SEVERITY_RANK[issue.severity] > SEVERITY_RANK[maxSeverity]) {
      maxSeverity = issue.severity;
    }
  }
  return {
    maxSeverity,
    count: issues.length,
    tooltip: issues.map((i) => i.message).join('\n'),
  };
}

export interface SceneUndercurrentMatch {
  itemKind: WorldSimV2OverrideItemKind;
  itemId: string;
  title: string;
  summary: string;
  etaChapter?: number;
  episodeId?: string;
}

function parseEpisodeOrdinalHint(episodeId: string | undefined): number | undefined {
  if (!episodeId) return undefined;
  const m = episodeId.match(/(\d+)/);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function matchesTargetEpisode(
  candidateEpisodeId: string | undefined,
  targetEpisodeId: string | undefined,
  targetChapterOrdinal: number | undefined,
): boolean {
  if (!candidateEpisodeId) return false;
  if (targetEpisodeId && candidateEpisodeId === targetEpisodeId) return true;
  if (targetChapterOrdinal !== undefined && targetChapterOrdinal > 0) {
    const parsed = parseEpisodeOrdinalHint(candidateEpisodeId);
    if (parsed !== undefined && parsed === targetChapterOrdinal) return true;
  }
  return false;
}

export function matchSceneUndercurrents(
  dashboard: WorldSimDashboardState | null | undefined,
  target: {
    episodeId?: string;
    chapterOrdinal?: number;
    locationId?: string;
    actorIds?: readonly string[];
  },
): SceneUndercurrentMatch[] {
  if (!dashboard) return [];
  const matches: SceneUndercurrentMatch[] = [];
  const actorSet = new Set(target.actorIds ?? []);
  const locationId = target.locationId?.trim() || undefined;

  for (const clock of dashboard.activeActorClocks) {
    if (clock.authorOverride === 'deferred' || clock.authorOverride === 'ignored') continue;
    const hitEpisode = matchesTargetEpisode(
      clock.nextCollisionEpisodeId,
      target.episodeId,
      target.chapterOrdinal,
    );
    const hitActor = actorSet.has(clock.actorId) && Boolean(clock.nextCollisionHint);
    if (!hitEpisode && !hitActor) continue;
    matches.push({
      itemKind: 'actor_agenda',
      itemId: clock.clockId,
      title: `${clock.actorName} · ${clock.agendaTitle}`,
      summary: clock.nextCollisionHint || clock.privateScheme || clock.unmannedOutcome,
      etaChapter: parseEpisodeOrdinalHint(clock.nextCollisionEpisodeId),
      episodeId: clock.nextCollisionEpisodeId,
    });
  }

  for (const fc of dashboard.factionClocks) {
    if (fc.status !== 'active' && fc.status !== 'triggered') continue;
    if (
      fc.authorOverride === 'deferred' ||
      fc.authorOverride === 'ignored' ||
      fc.authorOverride === 'paused'
    ) {
      continue;
    }
    const hitEpisode = matchesTargetEpisode(
      fc.estimatedImpactEpisodeId,
      target.episodeId,
      target.chapterOrdinal,
    );
    const hitLoc = Boolean(locationId && fc.affectedAtlasNodeIds?.includes(locationId));
    if (!hitEpisode && !hitLoc) continue;
    matches.push({
      itemKind: 'faction_clock',
      itemId: fc.clockId,
      title: `${fc.title} (${fc.segmentsFilled}/${fc.segmentsTotal})`,
      summary: fc.nextStageEffectSummary,
      etaChapter: parseEpisodeOrdinalHint(fc.estimatedImpactEpisodeId),
      episodeId: fc.estimatedImpactEpisodeId,
    });
  }

  for (const ripple of dashboard.ripples) {
    if (ripple.status !== 'in_transit' && ripple.status !== 'arrived') continue;
    const hitEpisode = matchesTargetEpisode(
      ripple.estimatedArrivalEpisodeId,
      target.episodeId,
      target.chapterOrdinal,
    );
    const hitLoc = Boolean(
      locationId && (ripple.targetNodeId === locationId || ripple.originNodeId === locationId),
    );
    const hitActor = Boolean(ripple.targetActorIds?.some((id) => actorSet.has(id)));
    if (!hitEpisode && !hitLoc && !hitActor) continue;
    matches.push({
      itemKind: 'causal_ripple',
      itemId: ripple.rippleId,
      title: ripple.originEventSummary,
      summary: ripple.consequenceSummary || ripple.originEventSummary,
      etaChapter: parseEpisodeOrdinalHint(ripple.estimatedArrivalEpisodeId),
      episodeId: ripple.estimatedArrivalEpisodeId,
    });
  }

  return matches;
}
