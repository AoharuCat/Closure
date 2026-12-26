import { useMemo } from 'react';
import {
  ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD,
  type ActorAgendaClock,
  type DualTrackCharacterGraphSnapshot,
} from '@closure/shared-contracts';
import {
  Badge,
  FluentIcon,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
} from '../../shared/components/fluent';
import { PanelBody, PanelEmpty, PanelHeaderAction, PanelRow } from '../../shared/components/panel';
import type { GraphNode } from './domain/types';
import {
  GraphAvatar,
  type PolymorphicAvatarCardLike,
  type ResolvedPolymorphicGraphAvatar,
} from './GraphAvatar';
import { formatCharacterActionLabel } from './characterDisplayLabels';
import { extractInitialChar, getInitialsAvatarToneIndex } from './engine/nodeCardSvg';
import { tOr, type GraphTranslator } from './uiTypes';

export interface RosterActorMeta {
  tier?: 'S' | 'A' | 'B' | 'C';
  locked?: boolean;
  subtitle?: string;
}

export interface CharacterRosterSidebarProps {
  nodes: readonly GraphNode[];
  edgeCountByNodeId: ReadonlyMap<string, number>;
  focusNodeId: string;
  selectedActorId: string | null;
  dualActive: boolean;
  dualSnapshot: DualTrackCharacterGraphSnapshot | null;
  actorClockById: ReadonlyMap<string, ActorAgendaClock>;
  actorMetaById?: ReadonlyMap<string, RosterActorMeta>;
  characterCardById: ReadonlyMap<string, PolymorphicAvatarCardLike>;
  avatarResolutions: ReadonlyMap<string, ResolvedPolymorphicGraphAvatar>;
  nodeActionLabels: ReadonlyMap<string, string>;
  buildSubtitle: (rawCard: Record<string, unknown> | null | undefined) => string | undefined;
  expandedIds: readonly string[];
  hiddenIds: readonly string[];
  collapsedIds: readonly string[];
  search: string;
  onSelectNode: (nodeId: string) => void;
  onOpenActorChess: (actorId: string) => void;
  onOpenCard: (actorId: string) => void;
  onToggleExpand: (nodeId: string) => void;
  onToggleHidden: (nodeId: string, currentlyHidden: boolean) => void;
  onToggleFold: (nodeId: string, currentlyCollapsed: boolean) => void;
  t: GraphTranslator;
}

type TierGroupKey = 'S' | 'A' | 'other';

function resolveGroupKey(tier?: 'S' | 'A' | 'B' | 'C'): TierGroupKey {
  if (tier === 'S') return 'S';
  if (tier === 'A') return 'A';
  return 'other';
}

export function CharacterRosterSidebar(props: CharacterRosterSidebarProps) {
  const { t, nodes, edgeCountByNodeId } = props;

  const grouped = useMemo(() => {
    const groups: Record<TierGroupKey, GraphNode[]> = { S: [], A: [], other: [] };
    for (const node of nodes) {
      const clock = props.actorClockById.get(node.assetCardId);
      const dualNode = props.dualSnapshot?.nodes.find((n) => n.actorId === node.assetCardId);
      const meta = props.actorMetaById?.get(node.assetCardId);
      const tier = clock?.tier ?? dualNode?.tier ?? meta?.tier;
      groups[resolveGroupKey(tier)].push(node);
    }
    return [
      { key: 'S' as const, label: tOr(t, 'v2.tierGroupS', '核心主角 · S'), items: groups.S },
      { key: 'A' as const, label: tOr(t, 'v2.tierGroupA', '主要角色 · A'), items: groups.A },
      {
        key: 'other' as const,
        label: tOr(t, 'v2.tierGroupOther', '次要与待连线'),
        items: groups.other,
      },
    ].filter((g) => g.items.length > 0);
  }, [nodes, props.actorClockById, props.dualSnapshot, props.actorMetaById, t]);

  return (
    <nav className="closure-character-graph__people char-graph-roster" aria-label={t('people')}>
      <PanelBody>
        {props.search && <p className="closure-character-graph__hint">{t('searchScope')}</p>}
        {nodes.length === 0 ? (
          <PanelEmpty title={t(props.search ? 'noMatches' : 'emptyPeople')} decorated={false} />
        ) : (
          grouped.map((group) => (
            <section key={group.key} className="char-graph-roster-group">
              <div className="char-graph-roster-group__head">
                <span>{group.label}</span>
                <span className="char-graph-roster-group__count">{group.items.length}</span>
              </div>
              {group.items.map((node) => {
                const isFocused =
                  props.focusNodeId === node.id ||
                  (props.dualActive && props.selectedActorId === node.assetCardId);
                const isExpanded = props.expandedIds.includes(node.id);
                const isHidden = props.hiddenIds.includes(node.id);
                const isCollapsed = props.collapsedIds.includes(node.id);
                const actorClock = props.actorClockById.get(node.assetCardId);
                const actorMeta = props.actorMetaById?.get(node.assetCardId);
                const rawCard = props.characterCardById.get(node.assetCardId) as
                  | Record<string, unknown>
                  | undefined;
                const characterSubtitle = actorMeta?.subtitle ?? props.buildSubtitle(rawCard);
                const dualNode = props.dualSnapshot?.nodes.find(
                  (n) => n.actorId === node.assetCardId,
                );
                const tier = actorClock?.tier ?? dualNode?.tier ?? actorMeta?.tier;
                const isCoreActor = tier === 'S' || tier === 'A' || Boolean(actorClock);
                const pressure =
                  actorClock?.flipThreshold.currentPressure ?? dualNode?.flipPressure;
                const nearFlip =
                  pressure !== undefined && pressure >= ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD;
                const discCount = props.dualSnapshot
                  ? props.dualSnapshot.dramaticDiscrepancies.filter(
                      (d) => d.fromActorId === node.assetCardId || d.toActorId === node.assetCardId,
                    ).length
                  : 0;
                const relCount = edgeCountByNodeId.get(node.id) ?? 0;

                // Strictly zero "可用" (node.available) filler text!
                const rowDesc =
                  node.status !== 'available'
                    ? t(`node.${node.status}`)
                    : props.dualActive
                      ? [
                          discCount > 0
                            ? t('chessDetail.discrepancyCount', { count: discCount })
                            : null,
                          pressure !== undefined
                            ? t('chessDetail.agendaProgressShort', { pct: Math.round(pressure) })
                            : null,
                          !discCount && pressure === undefined ? characterSubtitle : null,
                        ]
                          .filter(Boolean)
                          .join(' · ') || undefined
                      : characterSubtitle;

                const avatarRes = props.avatarResolutions.get(node.id);
                const hasRealAvatar = Boolean(
                  avatarRes && (avatarRes.url || avatarRes.sourceKind === 'suppressed_spoiler'),
                );
                const toneIdx = getInitialsAvatarToneIndex(node.id);
                const initialChar = extractInitialChar(node.label);
                const actionTargetLabel = props.nodeActionLabels.get(node.id) ?? node.label;

                return (
                  <div
                    key={node.id}
                    className="closure-character-graph__person"
                    data-selected={isFocused ? 'true' : undefined}
                  >
                    <PanelRow
                      as="button"
                      className="closure-character-graph__person-row"
                      selected={isFocused}
                      aria-pressed={isFocused}
                      icon={
                        hasRealAvatar ? (
                          <GraphAvatar
                            key={`${avatarRes?.assetId ?? node.avatar?.assetId ?? 'suppressed'}:${avatarRes?.sourceKind}:${node.avatar?.version ?? 0}:${node.avatar?.useRevision ?? 0}`}
                            src={avatarRes?.url}
                            maskedForPov={avatarRes?.maskedForPov}
                            maskLabel={avatarRes?.maskLabel}
                            suppressedSpoiler={avatarRes?.sourceKind === 'suppressed_spoiler'}
                          />
                        ) : (
                          <span
                            className={`char-graph-initials-avatar tone-${toneIdx}`}
                            aria-hidden="true"
                          >
                            {initialChar}
                          </span>
                        )
                      }
                      description={rowDesc}
                      meta={
                        <span className="char-graph-roster-meta">
                          {(nearFlip || discCount > 0 || actorClock) && (
                            <span
                              className={`closure-character-graph__static-dot${nearFlip ? ' is-flip' : ' is-tension'}`}
                              aria-hidden="true"
                            />
                          )}
                          <Badge appearance="tint" color={relCount > 0 ? 'informative' : 'subtle'}>
                            {relCount}
                          </Badge>
                        </span>
                      }
                      onClick={() => props.onSelectNode(node.id)}
                    >
                      <span className="closure-character-graph__person-name-wrap">
                        <span className="closure-character-graph__person-name">{node.label}</span>
                      </span>
                    </PanelRow>
                    <div className="closure-character-graph__person-tools">
                      {isCoreActor && (
                        <PanelHeaderAction
                          icon={<FluentIcon name="history" />}
                          label={t('chessDetail.openActorDetail')}
                          data-open-actor-chess={node.assetCardId}
                          onClick={() => props.onOpenActorChess(node.assetCardId)}
                        />
                      )}
                      <PanelHeaderAction
                        icon={<FluentIcon name="openInNew" />}
                        disabled={node.status !== 'available'}
                        label={formatCharacterActionLabel(t('openCharacter'), actionTargetLabel, t)}
                        onClick={() => props.onOpenCard(node.assetCardId)}
                      />
                      <Menu positioning="below-end">
                        <MenuTrigger disableButtonEnhancement>
                          <PanelHeaderAction
                            icon={<FluentIcon name="more" />}
                            label={formatCharacterActionLabel(
                              t('moreActions'),
                              actionTargetLabel,
                              t,
                            )}
                          />
                        </MenuTrigger>
                        <MenuPopover>
                          <MenuList>
                            {!props.dualActive && (
                              <MenuItem
                                disabled={isFocused}
                                onClick={() => props.onToggleExpand(node.id)}
                              >
                                {t(isExpanded ? 'collapse' : 'expand')}
                              </MenuItem>
                            )}
                            <MenuItem onClick={() => props.onToggleHidden(node.id, isHidden)}>
                              {t(isHidden ? 'showInCanvas' : 'hideInCanvas')}
                            </MenuItem>
                            <MenuItem onClick={() => props.onToggleFold(node.id, isCollapsed)}>
                              {t(isCollapsed ? 'unfoldInCanvas' : 'foldInCanvas')}
                            </MenuItem>
                          </MenuList>
                        </MenuPopover>
                      </Menu>
                    </div>
                  </div>
                );
              })}
            </section>
          ))
        )}
      </PanelBody>
    </nav>
  );
}
