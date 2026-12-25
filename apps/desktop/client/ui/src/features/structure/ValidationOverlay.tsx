import { useId, useState, useSyncExternalStore } from 'react';
import type { MouseEvent } from 'react';
import type {
  IssueSeverity,
  SceneArtOverride,
  SceneGraphIssue,
  WorldSimDashboardState,
  WorldSimV2OverrideAction,
  WorldSimV2OverrideItemKind,
} from '@closure/shared-contracts';
import type {
  SpatialContinuityIssue,
  SpatialContinuityIssueCode,
} from '../../shared/api/atlasEcosystem';
import {
  Button,
  FluentIcon,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Popover,
  PopoverSurface,
  PopoverTrigger,
} from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useWorldStateStore } from '../../shared/store/worldStateStore';
import { registerProjectReset } from '../../shared/store/resetRegistry';
import { useToastStore } from '../../shared/store/toastStore';
import {
  SpatialOverridePopover,
  resolveSpatialIssueOverrideState,
  sanitizeSpatialUserText,
} from './SpatialOverridePopover';
import { TwistFairnessCard } from './TwistFairnessCard';
import type { TwistFairnessAudit } from './twistFairnessModel';

/**
 * Story 1.5 Phase D-overlay (design §1.1 / §2.1 / D4) + Wave 8B spatial continuity overlay:
 * surfaces `validateSceneGraph` issues and Atlas `computeSpatialContinuityIssues` notices
 * (`spatial-travel-conflict` / `spatial-secret-leak`) with literary-freedom override controls.
 */

export type IssueTargetKind = 'node' | 'edge' | 'line';

/**
 * The overlay toggle keys owned by `structureSlice.overlayToggles`.
 * Mirrors `keyof StructureOverlayToggles` without importing the store type —
 * keeps this pure-render module decoupled from the store slice.
 */
export type StructureOverlayKey =
  'validation' | 'displacement' | 'visibility' | 'emotion' | 'pacing';

// ── Wave 8B: Project-scoped reactive toggle for the Spatial Validation overlay ──
// Lives here (mirroring sceneDetailPaneState.ts + registerProjectReset) so StructureToolbar,
// SceneCard, ValidationBadges and SceneDetailPane stay synced without mutating shared/store/structureSlice.ts.
let spatialValidationEnabled = false;
const spatialValidationListeners = new Set<() => void>();

function emitSpatialValidation(next: boolean): void {
  if (spatialValidationEnabled === next) return;
  spatialValidationEnabled = next;
  spatialValidationListeners.forEach((fn) => fn());
}

registerProjectReset(() => {
  emitSpatialValidation(false);
});

export function getSpatialValidationEnabled(): boolean {
  return spatialValidationEnabled;
}

export function setSpatialValidationEnabled(enabled: boolean): void {
  emitSpatialValidation(enabled);
}

export function resetSpatialValidationState(): void {
  emitSpatialValidation(false);
}

function subscribeSpatialValidation(fn: () => void): () => void {
  spatialValidationListeners.add(fn);
  return () => {
    spatialValidationListeners.delete(fn);
  };
}

export function useSpatialValidationEnabled(): boolean {
  return useSyncExternalStore(
    subscribeSpatialValidation,
    getSpatialValidationEnabled,
    getSpatialValidationEnabled,
  );
}

export const SPATIAL_CONTINUITY_ISSUE_CODES: ReadonlySet<SpatialContinuityIssueCode> = new Set([
  'spatial-travel-conflict',
  'spatial-secret-leak',
]);

export function isSpatialContinuityIssueCode(code: string): code is SpatialContinuityIssueCode {
  return code === 'spatial-travel-conflict' || code === 'spatial-secret-leak';
}

export function spatialContinuityToSceneGraphIssue(
  issue: SpatialContinuityIssue,
  artOverrides?: readonly SceneArtOverride[],
): SceneGraphIssue {
  const state = resolveSpatialIssueOverrideState(issue, artOverrides);
  return {
    code: issue.issueCode,
    severity: state.exempted ? 'info' : issue.severity,
    targets: [{ kind: 'node', id: issue.sceneId }],
    message: state.exempted && state.reason ? `${issue.message}（${state.reason}）` : issue.message,
    ...(issue.suggestion ? { suggestion: issue.suggestion } : {}),
  };
}

export type IssueLookup = {
  node: Map<string, SceneGraphIssue[]>;
  edge: Map<string, SceneGraphIssue[]>;
  line: Map<string, SceneGraphIssue[]>;
};

export function indexIssuesByTarget(issues: SceneGraphIssue[]): IssueLookup {
  const lookup: IssueLookup = {
    node: new Map(),
    edge: new Map(),
    line: new Map(),
  };
  for (const issue of issues) {
    for (const target of issue.targets) {
      const bucket = lookup[target.kind].get(target.id);
      if (bucket) bucket.push(issue);
      else lookup[target.kind].set(target.id, [issue]);
    }
  }
  return lookup;
}

/** Severity iteration order for the HTML badge cluster (worst → mildest). */
const SEVERITY_ORDER: ReadonlyArray<IssueSeverity> = ['error', 'warning', 'info'];

type SeverityCounts = Record<IssueSeverity, number>;

function countBySeverity(issues: SceneGraphIssue[]): SeverityCounts {
  const counts: SeverityCounts = { error: 0, warning: 0, info: 0 };
  for (const i of issues) {
    if (i.severity in counts) counts[i.severity]++;
    else counts.error++;
  }
  return counts;
}

function composeBadgeTitle(issues: SceneGraphIssue[]): string | undefined {
  if (issues.length === 0) return undefined;
  return issues
    .map((i) => (i.suggestion ? `${i.message}\n→ ${i.suggestion}` : i.message))
    .join('\n');
}

export type IssueSummary = {
  counts: SeverityCounts;
  /** worst severity present (error > warning > info), or null when empty */
  worst: IssueSeverity | null;
  /** total issue count (sum across severities) */
  count: number;
  /** aggregated tooltip (verbatim messages + suggestions), undefined when empty */
  title: string | undefined;
};

export function summarizeIssues(issues: SceneGraphIssue[]): IssueSummary {
  const counts = countBySeverity(issues);
  const worst = SEVERITY_ORDER.find((s) => counts[s] > 0) ?? null;
  return {
    counts,
    worst,
    count: issues.length,
    title: composeBadgeTitle(issues),
  };
}

type ValidationBadgesProps = {
  /** issues whose targets include this element. Empty/undefined → render nothing. */
  issues?: SceneGraphIssue[];
  /** Wave 8B: spatial continuity issues targeting this scene card (interactive Popover with literary override). */
  spatialIssues?: SpatialContinuityIssue[];
  /** Active scene_graph art_overrides for live literary-freedom downgrade feedback. */
  artOverrides?: readonly SceneArtOverride[];
  /** Read-only guard (e.g. sandbox showcase). */
  readOnly?: boolean;
};

function SpatialValidationBadgePopover({
  spatialIssues,
  artOverrides,
  readOnly,
}: {
  spatialIssues: SpatialContinuityIssue[];
  artOverrides?: readonly SceneArtOverride[];
  readOnly?: boolean;
}) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const [open, setOpen] = useState(false);
  const popoverId = useId();

  const states = spatialIssues.map((item) => ({
    issue: item,
    override: resolveSpatialIssueOverrideState(item, artOverrides),
  }));
  const allExempted = states.every((entry) => entry.override.exempted);
  const summaryTitle = states
    .map((entry) => {
      const cleanMessage = sanitizeSpatialUserText(entry.issue.message, resolvedLocale);
      return entry.override.exempted
        ? `${t('structure.spatial.overrideApplied')}：${cleanMessage}`
        : cleanMessage;
    })
    .join('\n');

  const handleStop = (e: MouseEvent) => e.stopPropagation();

  return (
    <Popover open={open} onOpenChange={(_, data) => setOpen(data.open)} positioning="below-end">
      <PopoverTrigger disableButtonEnhancement>
        <button
          type="button"
          className={
            allExempted
              ? 'validation-badge validation-badge--spatial validation-badge--spatial-override'
              : 'validation-badge validation-badge--warning validation-badge--spatial'
          }
          data-validation-severity={allExempted ? 'info' : 'warning'}
          data-validation-spatial-badge={allExempted ? 'override' : 'warning'}
          aria-expanded={open}
          aria-controls={open ? popoverId : undefined}
          aria-label={t('structure.spatial.badgeButtonAria', { count: spatialIssues.length })}
          title={summaryTitle}
          onClick={handleStop}
        >
          {allExempted ? (
            <FluentIcon name="sparkle" width={12} height={12} />
          ) : (
            spatialIssues.length
          )}
        </button>
      </PopoverTrigger>
      <PopoverSurface
        id={popoverId}
        className="structure-spatial-popover"
        data-spatial-validation-popover="true"
        onClick={handleStop}
      >
        <div className="structure-spatial-popover__header">
          {t('structure.spatial.popoverTitle')}
        </div>
        <ul className="structure-spatial-popover__list">
          {states.map(({ issue, override }) => {
            const heading =
              issue.issueCode === 'spatial-secret-leak'
                ? t('structure.spatial.secretLeakTitle')
                : t('structure.spatial.travelConflictTitle');
            return (
              <li
                key={issue.id}
                className={
                  override.exempted
                    ? 'structure-spatial-popover__item structure-spatial-popover__item--override'
                    : 'structure-spatial-popover__item'
                }
                data-spatial-issue-code={issue.issueCode}
                data-spatial-issue-exempted={override.exempted ? 'true' : 'false'}
              >
                <p className="structure-spatial-popover__item-title">{heading}</p>
                <p className="structure-spatial-popover__item-msg">
                  {sanitizeSpatialUserText(issue.message, resolvedLocale)}
                </p>
                {issue.suggestion && !override.exempted && (
                  <p className="structure-spatial-popover__item-suggestion">
                    {sanitizeSpatialUserText(issue.suggestion, resolvedLocale)}
                  </p>
                )}
                <SpatialOverridePopover
                  issue={issue}
                  artOverrides={artOverrides}
                  readOnly={readOnly}
                  inline
                />
              </li>
            );
          })}
        </ul>
      </PopoverSurface>
    </Popover>
  );
}

/**
 * Inline severity badge cluster for HTML targets (SceneCard, LaneRow).
 * Renders null when there are no issues and no spatial issues.
 */
export function ValidationBadges({
  issues,
  spatialIssues,
  artOverrides,
  readOnly,
}: ValidationBadgesProps) {
  const hasBase = Boolean(issues && issues.length > 0);
  const hasSpatial = Boolean(spatialIssues && spatialIssues.length > 0);
  if (!hasBase && !hasSpatial) return null;

  const baseSummary = hasBase ? summarizeIssues(issues!) : null;

  return (
    <span className="validation-badges closure-structure-overlay-in" title={baseSummary?.title}>
      {baseSummary &&
        SEVERITY_ORDER.map((sev) => {
          const n = baseSummary.counts[sev];
          if (n === 0) return null;
          return (
            <span
              key={sev}
              className={`validation-badge validation-badge--${sev}`}
              data-validation-severity={sev}
            >
              {n}
            </span>
          );
        })}
      {hasSpatial && (
        <SpatialValidationBadgePopover
          spatialIssues={spatialIssues!}
          artOverrides={artOverrides}
          readOnly={readOnly}
        />
      )}
    </span>
  );
}

export const TWIST_FAIRNESS_ISSUE_CODE = 'twist-insufficient-foreshadow';

export function isTwistFairnessIssue(issue: SceneGraphIssue): boolean {
  return issue.code === TWIST_FAIRNESS_ISSUE_CODE;
}

/**
 * Validation overlay companion rendering the `🎭 反转公平性三件套` directly
 * inside validation / inspection contexts whenever a twist node is audited.
 */
export function ValidationTwistFairnessSection({
  audit,
  onBindDisguiser,
  readOnly,
}: {
  audit: TwistFairnessAudit;
  onBindDisguiser?: (characterId: string) => void;
  readOnly?: boolean;
}) {
  if (!audit.isTwist) return null;
  return (
    <div className="validation-twist-fairness" data-validation-twist-fairness="true">
      <TwistFairnessCard audit={audit} onBindDisguiser={onBindDisguiser} readOnly={readOnly} />
    </div>
  );
}

// ── Wave 9A Batch 9A.3: Project-scoped reactive toggle & popover for Undercurrent Collisions ──

let undercurrentOverlayEnabled = false;
const undercurrentOverlayListeners = new Set<() => void>();

function emitUndercurrentOverlay(next: boolean): void {
  if (undercurrentOverlayEnabled === next) return;
  undercurrentOverlayEnabled = next;
  undercurrentOverlayListeners.forEach((fn) => fn());
}

registerProjectReset(() => {
  emitUndercurrentOverlay(false);
});

export function getUndercurrentOverlayEnabled(): boolean {
  return undercurrentOverlayEnabled;
}

export function setUndercurrentOverlayEnabled(enabled: boolean): void {
  emitUndercurrentOverlay(enabled);
}

export function resetUndercurrentOverlayState(): void {
  emitUndercurrentOverlay(false);
}

function subscribeUndercurrentOverlay(fn: () => void): () => void {
  undercurrentOverlayListeners.add(fn);
  return () => {
    undercurrentOverlayListeners.delete(fn);
  };
}

export function useUndercurrentOverlayEnabled(): boolean {
  return useSyncExternalStore(
    subscribeUndercurrentOverlay,
    getUndercurrentOverlayEnabled,
    getUndercurrentOverlayEnabled,
  );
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

export function UndercurrentOverrideMenu({
  item,
  readOnly,
  onAfterOverride,
}: {
  item: SceneUndercurrentMatch;
  readOnly?: boolean;
  onAfterOverride?: (action: WorldSimV2OverrideAction) => void;
}) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const overrideUndercurrentItem = useWorldStateStore((s) => s.overrideUndercurrentItem);
  const { t } = useI18n(resolvedLocale);
  const [busy, setBusy] = useState(false);

  const handleAction = async (action: 'defer' | 'ignore') => {
    if (readOnly || busy) return;
    setBusy(true);
    try {
      const res = await overrideUndercurrentItem({
        itemKind: item.itemKind,
        itemId: item.itemId,
        action,
      });
      if (res.ok) {
        useToastStore
          .getState()
          .showToast(
            action === 'defer'
              ? t('structure.undercurrent.overrideDeferredToast', { title: item.title })
              : t('structure.undercurrent.overrideIgnoredToast', { title: item.title }),
            'info',
          );
        onAfterOverride?.(action);
      } else {
        useToastStore
          .getState()
          .showToast(t('structure.undercurrent.overrideFailedToast'), 'warning');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Menu positioning="below-end">
      <MenuTrigger disableButtonEnhancement>
        <Button
          size="small"
          appearance="subtle"
          disabled={readOnly || busy}
          icon={<FluentIcon name="history" />}
          data-undercurrent-override-trigger={item.itemId}
          aria-label={t('structure.undercurrent.overrideMenuAria')}
          onClick={(e: MouseEvent) => e.stopPropagation()}
        >
          {t('structure.undercurrent.overrideTrigger')}
        </Button>
      </MenuTrigger>
      <MenuPopover onClick={(e: MouseEvent) => e.stopPropagation()}>
        <MenuList>
          <MenuItem
            data-undercurrent-override-action="defer"
            onClick={() => void handleAction('defer')}
          >
            {t('structure.undercurrent.overrideDefer')}
          </MenuItem>
          <MenuItem
            data-undercurrent-override-action="ignore"
            onClick={() => void handleAction('ignore')}
          >
            {t('structure.undercurrent.overrideIgnore')}
          </MenuItem>
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}

export function SceneUndercurrentBadgePopover({
  matches,
  readOnly,
}: {
  matches: readonly SceneUndercurrentMatch[];
  readOnly?: boolean;
}) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const setProjectTreeOpen = useAppStore((s) => s.setProjectTreeOpen);
  const setActiveSidebarPanel = useAppStore((s) => s.setActiveSidebarPanel);
  const setWorldActiveTab = useWorldStateStore((s) => s.setWorldActiveTab);
  const loadWorldSimDashboard = useWorldStateStore((s) => s.loadWorldSimDashboard);
  const { t } = useI18n(resolvedLocale);
  const [open, setOpen] = useState(false);
  const popoverId = useId();

  if (matches.length === 0) return null;

  const handleStop = (e: MouseEvent) => e.stopPropagation();

  const handleOpenClock = () => {
    setProjectTreeOpen(true);
    setActiveSidebarPanel('world');
    setWorldActiveTab('undercurrent');
    void loadWorldSimDashboard();
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={(_, data) => setOpen(data.open)} positioning="below-end">
      <PopoverTrigger disableButtonEnhancement>
        <button
          type="button"
          className="scene-undercurrent-badge closure-structure-overlay-in"
          data-scene-undercurrent-badge={matches.length}
          aria-expanded={open}
          aria-controls={open ? popoverId : undefined}
          aria-label={t('structure.undercurrent.badgeAria', { count: matches.length })}
          title={matches.map((m) => `${m.title}: ${m.summary}`).join('\n')}
          onClick={handleStop}
        >
          <FluentIcon name="history" width={12} height={12} />
          <span>{matches.length}</span>
        </button>
      </PopoverTrigger>
      <PopoverSurface
        id={popoverId}
        className="structure-undercurrent-popover"
        data-undercurrent-popover="true"
        onClick={handleStop}
      >
        <div className="structure-undercurrent-popover__head">
          <h4 className="structure-undercurrent-popover__title">
            {t('structure.undercurrent.popoverTitle')}
          </h4>
          <p className="structure-undercurrent-popover__hint">
            {t('structure.undercurrent.popoverHint')}
          </p>
        </div>
        <ul className="structure-undercurrent-popover__list">
          {matches.map((item) => (
            <li
              key={`${item.itemKind}:${item.itemId}`}
              className="structure-undercurrent-popover__item"
              data-undercurrent-item-id={item.itemId}
            >
              <span className="structure-undercurrent-popover__item-title">{item.title}</span>
              <p className="structure-undercurrent-popover__item-summary">{item.summary}</p>
              <div className="structure-undercurrent-popover__item-actions">
                <UndercurrentOverrideMenu
                  item={item}
                  readOnly={readOnly}
                  onAfterOverride={() => {
                    if (matches.length <= 1) setOpen(false);
                  }}
                />
                <Button
                  size="small"
                  appearance="subtle"
                  data-undercurrent-open-clock
                  onClick={handleOpenClock}
                >
                  {t('structure.undercurrent.openClockBtn')}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      </PopoverSurface>
    </Popover>
  );
}
