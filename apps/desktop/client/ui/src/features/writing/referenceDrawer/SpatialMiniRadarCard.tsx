import { useEffect, useId, useMemo, useState } from 'react';
import { LocationRegular, MapRegular, OpenRegular, WarningRegular } from '@fluentui/react-icons';
import { Button, FluentIcon } from '../../../shared/components/fluent';
import { CollapseMotion } from '../../../shared/components/motion';
import { useI18n } from '../../../shared/i18n/useI18n';
import { useAppStore } from '../../../shared/store/appStore';
import {
  selectScopedAtlasSnapshot,
  useAtlasEcosystemStore,
} from '../../../shared/store/atlasEcosystemStore';
import type {
  AtlasCharacterCollisionAlert,
  AtlasCharacterPlacement,
  AtlasSnapshotLocationBinding,
  AtlasSnapshotNeighborSummary,
} from '../../../shared/api/atlasEcosystem';
import type { ChapterAlignedReferenceResult } from './useChapterAlignedReference';
import { getDesktopNamespace } from '../../../shared/api/callDesktop';
import { InlineNotice } from '../../../shared/components/feedback';

export interface SpatialMiniRadarCardProps {
  chapterId?: string;
  chapterTitle?: string;
  reference: ChapterAlignedReferenceResult;
}

const SVG_W = 220;
const SVG_H = 136;
const CX = 110;
const CY = 68;
const ORBIT_RX = 74;
const ORBIT_RY = 44;

function truncateLabel(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function isDamagedStoryState(storyState?: string, damageSummary?: string): boolean {
  if (damageSummary && damageSummary.trim().length > 0) return true;
  if (!storyState) return false;
  return /destroy|damage|ruin|burn|fall|besieg|毁|损|废墟|陷落/i.test(storyState);
}

function neighborStrokeVar(status: AtlasSnapshotNeighborSummary['passableStatus']): string {
  switch (status) {
    case 'blocked':
      return 'var(--atlas-passage-blocked)';
    case 'secret':
      return 'var(--atlas-passage-secret)';
    default:
      return 'var(--atlas-passage-open)';
  }
}

function characterPawnVar(role: AtlasCharacterPlacement['role']): string {
  switch (role) {
    case 'protagonist':
      return 'var(--atlas-pawn-protagonist)';
    case 'ally':
      return 'var(--atlas-pawn-ally)';
    case 'rival':
      return 'var(--atlas-pawn-rival)';
    default:
      return 'var(--on-surface-variant)';
  }
}

export function SpatialMiniRadarCard({
  chapterId,
  chapterTitle,
  reference,
}: SpatialMiniRadarCardProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const projectPath = useAppStore((s) => s.currentProject?.path ?? null);
  const refreshAtlasSnapshot = useAtlasEcosystemStore((s) => s.refreshAtlasSnapshot);
  const focusWorldMap = useAppStore((s) => s.focusWorldMap);
  const setActivePage = useAppStore((s) => s.setActivePage);
  const { t } = useI18n(resolvedLocale);

  // Default strictly collapsed to 1 status capsule row so writing focus stays undisturbed.
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();

  const rawOrdinal =
    reference.horizonMode === 'pre_chapter_baseline'
      ? reference.maxChapterOrdinal
      : (reference.chapterInfo?.mainlineOrdinal ?? reference.maxChapterOrdinal);
  const asOfChapterOrdinal = Number.isFinite(rawOrdinal) ? rawOrdinal : 1;
  const desiredViewpoint = reference.horizonMode === 'pre_chapter_baseline' ? 'reader' : 'author';

  const atlasSnapshot = useAtlasEcosystemStore((s) =>
    selectScopedAtlasSnapshot(s, projectPath, {
      asOfChapterOrdinal,
      viewpoint: desiredViewpoint,
    }),
  );

  const chapterDisplay =
    reference.chapterInfo?.displayNumber ?? String(Math.max(1, asOfChapterOrdinal));

  useEffect(() => {
    if (!projectPath) return;
    if (typeof window === 'undefined' || !getDesktopNamespace('atlas')) return;
    if (atlasSnapshot !== null) return;
    void refreshAtlasSnapshot(projectPath, {
      asOfChapterOrdinal,
      viewpoint: desiredViewpoint,
    });
  }, [projectPath, asOfChapterOrdinal, desiredViewpoint, atlasSnapshot, refreshAtlasSnapshot]);

  const activeBinding = useMemo<AtlasSnapshotLocationBinding | null>(() => {
    if (!atlasSnapshot?.hasAtlas || atlasSnapshot.locationBindings.length === 0) return null;
    const bindings = atlasSnapshot.locationBindings;
    const byLocationId = new Map<string, AtlasSnapshotLocationBinding>();
    const byTitle = new Map<string, AtlasSnapshotLocationBinding>();
    for (const b of bindings) {
      if (b.locationId) byLocationId.set(b.locationId, b);
      byTitle.set(b.title.trim().toLowerCase(), b);
    }

    // 1. Prefer location explicitly mentioned in current chapter text or outline
    const prioritizedLocations = [...reference.alignedPropsAndLocations]
      .filter((item) => item.cardType === 'location')
      .sort((a, b) => Number(b.inText) - Number(a.inText));
    for (const loc of prioritizedLocations) {
      const hit = byLocationId.get(loc.id) ?? byTitle.get(loc.name.trim().toLowerCase());
      if (hit) return hit;
    }

    // 2. Fallback to protagonist placement
    const protagonist = atlasSnapshot.characterPlacements.find((p) => p.role === 'protagonist');
    if (protagonist) {
      const hit = bindings.find((b) => b.objectId === protagonist.objectId);
      if (hit) return hit;
    }

    // 3. Fallback to first mapped location binding
    return bindings[0] ?? null;
  }, [atlasSnapshot, reference.alignedPropsAndLocations]);

  const neighbors = useMemo<AtlasSnapshotNeighborSummary[]>(
    () => activeBinding?.neighbors ?? [],
    [activeBinding],
  );

  const neighborObjectIds = useMemo(() => new Set(neighbors.map((n) => n.objectId)), [neighbors]);

  const { hereCharacters, oneHopCharacters, relevantAlerts } = useMemo<{
    hereCharacters: AtlasCharacterPlacement[];
    oneHopCharacters: AtlasCharacterPlacement[];
    relevantAlerts: AtlasCharacterCollisionAlert[];
  }>(() => {
    if (!atlasSnapshot?.hasAtlas || !activeBinding) {
      return { hereCharacters: [], oneHopCharacters: [], relevantAlerts: [] };
    }
    const here: AtlasCharacterPlacement[] = [];
    const oneHop: AtlasCharacterPlacement[] = [];
    for (const placement of atlasSnapshot.characterPlacements) {
      if (placement.objectId === activeBinding.objectId) {
        here.push(placement);
      } else if (neighborObjectIds.has(placement.objectId)) {
        oneHop.push(placement);
      }
    }
    const alerts = atlasSnapshot.collisionAlerts.filter(
      (alert) =>
        alert.characterAObjectId === activeBinding.objectId ||
        alert.characterBObjectId === activeBinding.objectId ||
        neighborObjectIds.has(alert.characterAObjectId) ||
        neighborObjectIds.has(alert.characterBObjectId),
    );
    return { hereCharacters: here, oneHopCharacters: oneHop, relevantAlerts: alerts };
  }, [atlasSnapshot, activeBinding, neighborObjectIds]);

  const handleOpenInAtlas = () => {
    if (!projectPath) {
      setActivePage('world_map');
      return;
    }
    const returnLabel = chapterTitle?.trim() || t('writing.chip.chapter', { n: chapterDisplay });
    const openOpts = {
      asOfChapterOrdinal,
      horizonMode:
        reference.horizonMode === 'pre_chapter_baseline'
          ? ('reader' as const)
          : ('author' as const),
      returnOrigin: {
        page: 'writing' as const,
        label: returnLabel,
        ...(chapterId ? { contextId: chapterId } : {}),
      },
    };
    if (activeBinding) {
      focusWorldMap(
        projectPath,
        {
          kind: 'object',
          objectId: activeBinding.objectId,
          ...(activeBinding.mapId ? { mapId: activeBinding.mapId } : {}),
          ...(activeBinding.floorId ? { floorId: activeBinding.floorId } : {}),
        },
        openOpts,
      );
      return;
    }
    if (chapterId) {
      focusWorldMap(
        projectPath,
        {
          kind: 'chapter-sandbox',
          chapterId,
          chapterOrdinal: asOfChapterOrdinal,
        },
        openOpts,
      );
      return;
    }
    focusWorldMap(projectPath, { kind: 'time-slice' }, openOpts);
  };

  // Zero-map quiet 1-line guide (never error, never empty box clutter)
  if (!atlasSnapshot?.hasAtlas) {
    return (
      <section
        className="writing-spatial-radar writing-spatial-radar--empty"
        data-testid="spatial-mini-radar"
        data-radar-state="empty"
        aria-label={t('writingReferenceDrawer.spatialRadar.sectionTitle')}
      >
        <div className="writing-spatial-radar__empty-row">
          <MapRegular aria-hidden="true" className="writing-spatial-radar__icon" />
          <span className="writing-spatial-radar__empty-text">
            {t('writingReferenceDrawer.spatialRadar.emptyGuide')}
          </span>
          <Button
            appearance="subtle"
            size="small"
            data-testid="spatial-mini-radar-empty-open"
            onClick={handleOpenInAtlas}
          >
            {t('writingReferenceDrawer.spatialRadar.emptyGuideAction')}
          </Button>
        </div>
      </section>
    );
  }

  const damaged = activeBinding
    ? isDamagedStoryState(activeBinding.storyState, activeBinding.damageSummary)
    : false;
  const hasBlockedRoute = neighbors.some((n) => n.passableStatus === 'blocked');
  const isSecretStage = activeBinding?.fogVisibility === 'secret_author_only';
  const visibleNeighbors = neighbors.slice(0, 6);

  const collapsedLabel = activeBinding
    ? t('writingReferenceDrawer.spatialRadar.collapsedSummary', {
        chapter: chapterDisplay,
        location: activeBinding.title,
        neighbors: activeBinding.neighborCount ?? neighbors.length,
      })
    : t('writingReferenceDrawer.spatialRadar.collapsedSummaryNoLoc', {
        chapter: chapterDisplay,
      });

  const routeStatusLabel = (status: AtlasSnapshotNeighborSummary['passableStatus']): string => {
    switch (status) {
      case 'blocked':
        return t('writingReferenceDrawer.spatialRadar.routeBlocked');
      case 'secret':
        return t('writingReferenceDrawer.spatialRadar.routeSecret');
      case 'conditional':
        return t('writingReferenceDrawer.spatialRadar.routeConditional');
      default:
        return t('writingReferenceDrawer.spatialRadar.routeOpen');
    }
  };

  const roleLabel = (role: AtlasCharacterPlacement['role']): string => {
    switch (role) {
      case 'protagonist':
        return t('writingReferenceDrawer.spatialRadar.roleProtagonist');
      case 'ally':
        return t('writingReferenceDrawer.spatialRadar.roleAlly');
      case 'rival':
        return t('writingReferenceDrawer.spatialRadar.roleRival');
      default:
        return t('writingReferenceDrawer.spatialRadar.roleNeutral');
    }
  };

  return (
    <section
      className={`writing-spatial-radar${expanded ? ' is-expanded' : ''}`}
      data-testid="spatial-mini-radar"
      data-radar-state={expanded ? 'expanded' : 'collapsed'}
      aria-label={t('writingReferenceDrawer.spatialRadar.sectionTitle')}
    >
      <button
        type="button"
        className="writing-spatial-radar__capsule"
        aria-expanded={expanded}
        aria-controls={expanded ? bodyId : undefined}
        aria-label={
          expanded
            ? t('writingReferenceDrawer.spatialRadar.collapseAria')
            : t('writingReferenceDrawer.spatialRadar.expandAria')
        }
        data-testid="spatial-mini-radar-toggle"
        onClick={() => setExpanded((v) => !v)}
      >
        <LocationRegular aria-hidden="true" className="writing-spatial-radar__icon" />
        <span className="writing-spatial-radar__summary" title={collapsedLabel}>
          {collapsedLabel}
        </span>
        {damaged && (
          <span className="writing-spatial-radar__pill is-damage">
            {t('writingReferenceDrawer.spatialRadar.statusAlertDamaged')}
          </span>
        )}
        {!damaged && hasBlockedRoute && (
          <span className="writing-spatial-radar__pill is-damage">
            {t('writingReferenceDrawer.spatialRadar.statusAlertSealed')}
          </span>
        )}
        {!damaged && !hasBlockedRoute && isSecretStage && (
          <span className="writing-spatial-radar__pill is-secret">
            {t('writingReferenceDrawer.spatialRadar.statusAlertSecret')}
          </span>
        )}
        <FluentIcon
          name="chevronRight"
          className={`writing-spatial-radar__chevron writing-chevron--right${expanded ? ' is-open' : ''}`}
        />
      </button>

      <CollapseMotion visible={expanded}>
        <div id={bodyId} className="writing-collapse-host">
          <div className="writing-spatial-radar__body" data-testid="spatial-mini-radar-body">
            {/* Local 1-hop Topology Mini Radar SVG (220x136, pure CSS token colors) */}
            {activeBinding && (
              <div className="writing-spatial-radar__svg-wrap">
                <svg
                  className="writing-spatial-radar__svg"
                  viewBox={`0 0 ${SVG_W} ${SVG_H}`}
                  width={SVG_W}
                  height={SVG_H}
                  role="img"
                  data-testid="spatial-mini-radar-svg"
                  aria-label={t('writingReferenceDrawer.spatialRadar.svgAriaLabel', {
                    location: activeBinding.title,
                  })}
                >
                  <rect
                    x="1"
                    y="1"
                    width={SVG_W - 2}
                    height={SVG_H - 2}
                    rx="8"
                    fill="var(--atlas-canvas-bg)"
                    stroke="var(--atlas-node-card-stroke)"
                    strokeWidth="1"
                  />

                  {visibleNeighbors.map((nb, idx) => {
                    const angle =
                      (idx / Math.max(1, visibleNeighbors.length)) * Math.PI * 2 - Math.PI / 2;
                    const nx = Math.round(CX + Math.cos(angle) * ORBIT_RX);
                    const ny = Math.round(CY + Math.sin(angle) * ORBIT_RY);
                    const mx = Math.round((CX + nx) / 2);
                    const my = Math.round((CY + ny) / 2);
                    const strokeColor = neighborStrokeVar(nb.passableStatus);
                    const dash =
                      nb.passableStatus === 'secret'
                        ? '3 3'
                        : nb.passableStatus === 'blocked'
                          ? '5 3'
                          : nb.passableStatus === 'conditional'
                            ? '4 2'
                            : undefined;
                    const nbChars = oneHopCharacters.filter((c) => c.objectId === nb.objectId);
                    return (
                      <g key={nb.connectionId}>
                        <line
                          x1={CX}
                          y1={CY}
                          x2={nx}
                          y2={ny}
                          stroke={strokeColor}
                          strokeWidth={nb.passableStatus === 'blocked' ? 1.8 : 1.5}
                          strokeDasharray={dash}
                        />
                        {nb.passableStatus === 'blocked' && (
                          <g stroke="var(--atlas-passage-blocked)" strokeWidth="1.8">
                            <line x1={mx - 3.5} y1={my - 3.5} x2={mx + 3.5} y2={my + 3.5} />
                            <line x1={mx + 3.5} y1={my - 3.5} x2={mx - 3.5} y2={my + 3.5} />
                          </g>
                        )}
                        <circle
                          cx={nx}
                          cy={ny}
                          r={10}
                          fill="var(--atlas-node-card-bg)"
                          stroke={strokeColor}
                          strokeWidth="1.5"
                        />
                        {nbChars.slice(0, 2).map((ch, cIdx) => (
                          <circle
                            key={ch.characterId}
                            cx={nx + 8 + cIdx * 6}
                            cy={ny - 7}
                            r={3.5}
                            fill={characterPawnVar(ch.role)}
                          />
                        ))}
                        <text
                          x={nx}
                          y={ny > CY ? ny + 21 : ny - 13}
                          textAnchor="middle"
                          fill="var(--on-surface)"
                          fontSize="12"
                        >
                          {truncateLabel(nb.title, 5)}
                        </text>
                      </g>
                    );
                  })}

                  {/* Active Center Node */}
                  <circle
                    cx={CX}
                    cy={CY}
                    r={16}
                    fill={damaged ? 'var(--atlas-damage-bg)' : 'var(--atlas-node-card-bg)'}
                    stroke={damaged ? 'var(--atlas-damage-stroke)' : 'var(--accent)'}
                    strokeWidth="2"
                  />
                  {hereCharacters.slice(0, 3).map((ch, cIdx) => (
                    <circle
                      key={ch.characterId}
                      cx={CX - 8 + cIdx * 8}
                      cy={CY - 14}
                      r={3.5}
                      fill={characterPawnVar(ch.role)}
                    />
                  ))}
                  <text
                    x={CX}
                    y={CY + 4}
                    textAnchor="middle"
                    fill="var(--on-surface)"
                    fontSize="12"
                    fontWeight="600"
                  >
                    {truncateLabel(activeBinding.title, 4)}
                  </text>
                </svg>
              </div>
            )}

            {/* 1-Hop Retreat / Blocked Routes */}
            <div className="writing-spatial-radar__block" data-testid="spatial-mini-radar-routes">
              <h5 className="writing-ref-subheading">
                {t('writingReferenceDrawer.spatialRadar.retreatRoutesTitle')}
              </h5>
              {neighbors.length === 0 ? (
                <p className="writing-ref-card-empty">
                  {t('writingReferenceDrawer.spatialRadar.retreatRoutesEmpty')}
                </p>
              ) : (
                <ul className="writing-spatial-radar__list">
                  {neighbors.map((nb) => (
                    <li key={nb.connectionId} className="writing-spatial-radar__item">
                      <span className="writing-spatial-radar__item-name">{nb.title}</span>
                      <span
                        className={`writing-spatial-radar__status is-${nb.passableStatus}`}
                        data-route-status={nb.passableStatus}
                      >
                        {routeStatusLabel(nb.passableStatus)}
                      </span>
                      {(nb.durationLabel || nb.distanceLabel) && (
                        <span className="writing-spatial-radar__meta">
                          {nb.durationLabel || nb.distanceLabel}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {/* 1-Hop Friend / Foe Radar & Collision Alerts */}
            <div
              className="writing-spatial-radar__block"
              data-testid="spatial-mini-radar-characters"
            >
              <h5 className="writing-ref-subheading">
                {t('writingReferenceDrawer.spatialRadar.nearbyCharactersTitle')}
              </h5>
              {relevantAlerts.length > 0 && (
                <InlineNotice
                  intent="neutral"
                  compact
                  animated={false}
                  className="writing-spatial-radar__alerts"
                  role="status"
                >
                  {relevantAlerts.slice(0, 2).map((alert) => (
                    <p key={alert.id} className="writing-spatial-radar__alert-line">
                      <WarningRegular
                        aria-hidden="true"
                        className="writing-spatial-radar__alert-icon"
                      />
                      <span>
                        {t('writingReferenceDrawer.spatialRadar.collisionAlertPrefix')}
                        {alert.summary}
                      </span>
                    </p>
                  ))}
                </InlineNotice>
              )}
              {hereCharacters.length === 0 && oneHopCharacters.length === 0 ? (
                <p className="writing-ref-card-empty">
                  {t('writingReferenceDrawer.spatialRadar.nearbyCharactersEmpty')}
                </p>
              ) : (
                <ul className="writing-spatial-radar__list">
                  {hereCharacters.map((ch) => (
                    <li key={`here-${ch.characterId}`} className="writing-spatial-radar__item">
                      <span
                        className={`writing-spatial-radar__dot is-${ch.role}`}
                        aria-hidden="true"
                      />
                      <span className="writing-spatial-radar__item-name">{ch.name}</span>
                      <span className="writing-spatial-radar__meta">{roleLabel(ch.role)}</span>
                      <span className="writing-ref-tag is-accent">
                        {t('writingReferenceDrawer.spatialRadar.hereBadge')}
                      </span>
                    </li>
                  ))}
                  {oneHopCharacters.map((ch) => (
                    <li key={`hop-${ch.characterId}`} className="writing-spatial-radar__item">
                      <span
                        className={`writing-spatial-radar__dot is-${ch.role}`}
                        aria-hidden="true"
                      />
                      <span className="writing-spatial-radar__item-name">{ch.name}</span>
                      <span className="writing-spatial-radar__meta">
                        {ch.locationTitle} · {roleLabel(ch.role)}
                      </span>
                      <span className="writing-ref-tag">
                        {t('writingReferenceDrawer.spatialRadar.oneHopBadge')}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="writing-spatial-radar__footer">
              <Button
                size="small"
                appearance="subtle"
                icon={<OpenRegular />}
                iconPosition="after"
                data-testid="spatial-mini-radar-open-atlas"
                onClick={handleOpenInAtlas}
              >
                {t('writingReferenceDrawer.spatialRadar.openInAtlasBtn')}
              </Button>
            </div>
          </div>
        </div>
      </CollapseMotion>
    </section>
  );
}
