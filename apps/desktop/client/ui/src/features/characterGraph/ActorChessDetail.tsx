import { useState } from 'react';
import {
  ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD,
  type ActorAgendaClock,
  type ActorOffstageMove,
  type DramaticDiscrepancy,
  type DualTrackGraphEdge,
  type WorldSimV2OverrideAction,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Tooltip,
} from '../../shared/components/fluent';
import { DetailPane } from '../../shared/components/detail-pane';
import { PanelHeaderAction, PanelRow, PanelSection } from '../../shared/components/panel';
import { resolveDiscrepancyBadge } from './GraphViewState';
import { tOr, type GraphTranslator } from './uiTypes';

export interface ActorChessDetailNpcBlueprint {
  independentAgenda?: string;
  localSuperiority?: string;
  resourceCeiling?: string;
  flipPrerequisites?: string;
}

export interface ActorChessDetailProps {
  actorId: string;
  actorName: string;
  tier?: 'S' | 'A' | 'B' | 'C';
  clock?: ActorAgendaClock;
  recentMoves?: readonly ActorOffstageMove[];
  blueprint?: ActorChessDetailNpcBlueprint;
  discrepancies: readonly DramaticDiscrepancy[];
  relatedEdges: readonly DualTrackGraphEdge[];
  resolveActorName: (actorId: string) => string;
  resolveEpisodeLabel: (episodeId?: string) => string | null;
  isLocked?: boolean;
  onOpenCard?: (actorId: string) => void;
  onSelectEdge?: (edgeId: string) => void;
  onOverrideClock?: (action: WorldSimV2OverrideAction) => void;
  onClose: () => void;
  t: GraphTranslator;
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

/**
 * 选中 S/A 活棋手节点时的右侧详情面板。
 * 严格遵循零嵌套红线：外层由 DetailPane 提供唯一 PanelShell(surface="layer")，
 * 内部严禁再包裹 PanelShell，全部分区使用 PanelSection 或原生 section。
 */
export function ActorChessDetail(props: ActorChessDetailProps) {
  const {
    actorId,
    actorName,
    tier,
    clock,
    recentMoves,
    blueprint,
    discrepancies,
    relatedEdges,
    resolveActorName,
    resolveEpisodeLabel,
    isLocked = false,
    onOpenCard,
    onSelectEdge,
    onOverrideClock,
    onClose,
    t,
  } = props;

  const [width, setWidth] = useState(360);
  // 合并 clock.recentMoves 与节点投影 recentMoves，按时间倒序去重
  const mergedMoves = (() => {
    const map = new Map<string, ActorOffstageMove>();
    for (const m of clock?.recentMoves ?? []) map.set(m.moveId, m);
    for (const m of recentMoves ?? []) map.set(m.moveId, m);
    return [...map.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  })();
  const hasAgendaContent = Boolean(clock || blueprint?.independentAgenda || mergedMoves.length > 0);
  const [tab, setTab] = useState<'moves' | 'relations'>(
    !hasAgendaContent && relatedEdges.length > 0 ? 'relations' : 'moves',
  );

  const resolvedTier = clock?.tier ?? tier;
  const pressurePct = clampPct(clock?.flipThreshold.currentPressure ?? 0);
  const isFlipped = Boolean(clock?.flipThreshold.triggered);
  const isNearFlip = !isFlipped && pressurePct >= ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD;
  const collisionLabel = clock?.nextCollisionEpisodeId
    ? (resolveEpisodeLabel(clock.nextCollisionEpisodeId) ?? clock.nextCollisionEpisodeId)
    : null;

  const superiorityChips = clock?.activeSuperiorityChips?.length
    ? clock.activeSuperiorityChips
    : blueprint?.localSuperiority
      ? [blueprint.localSuperiority]
      : [];
  const flipRule = clock?.flipThreshold.ruleSummary || blueprint?.flipPrerequisites;
  const resourceCeiling = blueprint?.resourceCeiling;
  const hasChipsSection = Boolean(superiorityChips.length > 0 || flipRule || resourceCeiling);

  const discrepancyPairKeys = new Set(
    discrepancies.map((d) => `${d.fromActorId}\u0000${d.toActorId}`),
  );
  const regularEdges = relatedEdges.filter(
    (e) => !discrepancyPairKeys.has(`${e.fromActorId}\u0000${e.toActorId}`),
  );

  return (
    <DetailPane
      open
      onClose={onClose}
      label={t('chessDetail.paneLabel')}
      closeLabel={t('close')}
      resizeLabel={t('resize')}
      width={width}
      onResize={(delta) => setWidth((current) => Math.max(320, Math.min(520, current + delta)))}
      title={
        <div
          className="closure-character-graph__actor-pane-title"
          data-actor-chess-detail={actorId}
        >
          <h2>{actorName}</h2>
          {(resolvedTier === 'S' || resolvedTier === 'A') && (
            <span className={`closure-character-graph__tier-badge is-${resolvedTier}`}>
              {t('chessDetail.tierBadge', { tier: resolvedTier })}
            </span>
          )}
          {isLocked && (
            <Tooltip label={t('locked')}>
              <span
                className="closure-character-graph__lock-pill"
                aria-label={t('locked')}
                title={t('locked')}
              >
                <FluentIcon name="shield" />
              </span>
            </Tooltip>
          )}
        </div>
      }
      meta={clock?.agendaTitle || blueprint?.independentAgenda}
      actions={
        onOpenCard ? (
          <PanelHeaderAction
            icon={<FluentIcon name="openInNew" />}
            label={t('openCharacter')}
            onClick={() => onOpenCard(actorId)}
          />
        ) : undefined
      }
      tabs={[
        { value: 'moves', label: t('chessDetail.tabMoves') },
        { value: 'relations', label: t('chessDetail.tabRelations') },
      ]}
      selectedTab={tab}
      onTabSelect={setTab}
      tabsLabel={t('chessDetail.paneLabel')}
    >
      {tab === 'moves' ? (
        <div className="closure-character-graph__chess-body">
          {/* 1. 当前议程卡 */}
          <PanelSection title={t('chessDetail.agendaSection')} defaultOpen>
            <div className="closure-character-graph__chess-card">
              {(clock?.publicStance || clock?.privateScheme) && (
                <dl className="closure-character-graph__chess-kv">
                  {clock?.publicStance && (
                    <>
                      <dt>{t('chessDetail.publicStance')}</dt>
                      <dd>{clock.publicStance}</dd>
                    </>
                  )}
                  {clock?.privateScheme && (
                    <>
                      <dt>{t('chessDetail.privateScheme')}</dt>
                      <dd>{clock.privateScheme}</dd>
                    </>
                  )}
                </dl>
              )}

              {!clock && !blueprint?.independentAgenda && (
                <p className="closure-character-graph__chess-meta">
                  {tOr(t, 'v2.noActiveAgenda', '暂无独立议程')}
                </p>
              )}

              {clock && (
                <div className="closure-character-graph__flip-meter">
                  <div className="closure-character-graph__flip-meter-head">
                    <span>
                      {t('chessDetail.flipProgress', {
                        pct: pressurePct,
                        threshold: ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD,
                      })}
                    </span>
                    {(isFlipped || isNearFlip) && (
                      <span className="closure-character-graph__flip-alert-pill">
                        {isFlipped ? t('chessDetail.flipped') : t('chessDetail.nearFlip')}
                      </span>
                    )}
                  </div>
                  <div
                    className="closure-character-graph__flip-track"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={pressurePct}
                  >
                    <div
                      className={`closure-character-graph__flip-fill${
                        isFlipped || isNearFlip ? ' is-alert' : ''
                      }`}
                      style={{ width: `${pressurePct}%` }}
                    />
                    <span
                      className="closure-character-graph__flip-threshold"
                      style={{ left: `${ACTOR_FLIP_WARNING_PRESSURE_THRESHOLD}%` }}
                      aria-hidden="true"
                    />
                  </div>
                </div>
              )}

              {collisionLabel && (
                <p className="closure-character-graph__chess-meta">
                  {t('chessDetail.nextCollision', { episode: collisionLabel })}
                </p>
              )}

              {clock && onOverrideClock && (
                <div className="closure-character-graph__chess-override">
                  <Menu>
                    <MenuTrigger disableButtonEnhancement>
                      <Button size="small" appearance="subtle" icon={<FluentIcon name="history" />}>
                        {t('divergence.deferRelated')}
                      </Button>
                    </MenuTrigger>
                    <MenuPopover>
                      <MenuList>
                        <MenuItem
                          icon={<FluentIcon name="history" />}
                          onClick={() => onOverrideClock('defer')}
                        >
                          {t('divergence.deferRelated')}
                        </MenuItem>
                        <MenuDivider />
                        <MenuItem onClick={() => onOverrideClock('ignore')}>{t('cancel')}</MenuItem>
                      </MenuList>
                    </MenuPopover>
                  </Menu>
                </div>
              )}
            </div>
          </PanelSection>

          {/* 2. 幕后走子记录 */}
          <PanelSection
            title={t('chessDetail.movesSection')}
            count={mergedMoves.length}
            defaultOpen
          >
            {mergedMoves.length === 0 ? (
              <p className="closure-character-graph__hint">{t('chessDetail.movesEmpty')}</p>
            ) : (
              <ol className="closure-character-graph__moves-list" data-actor-moves-list="true">
                {mergedMoves.map((move) => {
                  const epLabel = move.asOfEpisodeId
                    ? (resolveEpisodeLabel(move.asOfEpisodeId) ?? move.asOfEpisodeId)
                    : null;
                  return (
                    <li key={move.moveId} className="closure-character-graph__move-item">
                      <div className="closure-character-graph__move-head">
                        <span className="closure-character-graph__origin-pill is-undercurrent">
                          {t(`chessDetail.moveKind.${move.interactionKind}`)}
                        </span>
                        {epLabel && (
                          <span className="closure-character-graph__move-ep">{epLabel}</span>
                        )}
                      </div>
                      <p className="closure-character-graph__move-summary">{move.summary}</p>
                    </li>
                  );
                })}
              </ol>
            )}
          </PanelSection>

          {/* 3. 翻脸筹码与底线 */}
          <PanelSection title={t('chessDetail.chipsSection')} defaultOpen>
            {!hasChipsSection ? (
              <p className="closure-character-graph__hint">{t('chessDetail.chipsEmpty')}</p>
            ) : (
              <div className="closure-character-graph__chess-card">
                {superiorityChips.length > 0 && (
                  <div className="closure-character-graph__chip-block">
                    <div className="closure-character-graph__chip-label">
                      {t('chessDetail.localSuperiority')}
                    </div>
                    <ul className="closure-character-graph__chip-list">
                      {superiorityChips.map((chip, idx) => (
                        <li key={idx} className="closure-character-graph__chip-item">
                          {chip}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {resourceCeiling && (
                  <div className="closure-character-graph__chip-block">
                    <div className="closure-character-graph__chip-label">
                      {t('chessDetail.resourceCeiling')}
                    </div>
                    <p className="closure-character-graph__chip-text">{resourceCeiling}</p>
                  </div>
                )}
                {flipRule && (
                  <div className="closure-character-graph__chip-block is-flip-line">
                    <div className="closure-character-graph__chip-label">
                      <span>{t('chessDetail.flipPrerequisites')}</span>
                      <span
                        className={`closure-character-graph__flip-state${
                          isFlipped ? ' is-triggered' : ''
                        }`}
                      >
                        {isFlipped
                          ? t('chessDetail.flipStatusTriggered')
                          : t('chessDetail.flipStatusHolding')}
                      </span>
                    </div>
                    <p className="closure-character-graph__chip-text">{flipRule}</p>
                  </div>
                )}
              </div>
            )}
          </PanelSection>
        </div>
      ) : (
        <div className="closure-character-graph__chess-body">
          {discrepancies.length > 0 && (
            <PanelSection
              title={t('chessDetail.divergentRelationsTitle')}
              count={discrepancies.length}
              defaultOpen
            >
              <ul className="closure-character-graph__actor-rel-list">
                {discrepancies.map((disc) => {
                  const badge = resolveDiscrepancyBadge(disc.kind, t);
                  const matchedEdge = relatedEdges.find(
                    (e) =>
                      e.discrepancyId === disc.discrepancyId ||
                      (e.fromActorId === disc.fromActorId && e.toActorId === disc.toActorId),
                  );
                  return (
                    <li key={disc.discrepancyId}>
                      <PanelRow
                        as="button"
                        className="closure-character-graph__actor-rel-row"
                        onClick={
                          matchedEdge && onSelectEdge
                            ? () => onSelectEdge(matchedEdge.edgeId)
                            : undefined
                        }
                        description={`${t('divergence.actualPrefix')}${disc.actualRelationSummary} · ${t('divergence.beliefPrefix')}${disc.perceivedRelationSummary}`}
                      >
                        <span className="closure-character-graph__rel-title-row">
                          <span>
                            {t('endpoint', {
                              from: resolveActorName(disc.fromActorId),
                              to: resolveActorName(disc.toActorId),
                            })}
                          </span>
                          <Badge
                            appearance="tint"
                            color={disc.kind === 'offstage_undercurrent' ? 'brand' : 'danger'}
                            className={`closure-character-graph__discrepancy-badge is-${disc.kind}`}
                          >
                            {badge}
                          </Badge>
                        </span>
                      </PanelRow>
                    </li>
                  );
                })}
              </ul>
            </PanelSection>
          )}

          <PanelSection
            title={t('chessDetail.regularRelationsTitle')}
            count={regularEdges.length}
            defaultOpen
          >
            {regularEdges.length === 0 ? (
              <p className="closure-character-graph__hint">{t('chessDetail.noRelations')}</p>
            ) : (
              <ul className="closure-character-graph__actor-rel-list">
                {regularEdges.map((edge) => (
                  <li key={edge.edgeId}>
                    <PanelRow
                      as="button"
                      className="closure-character-graph__actor-rel-row"
                      onClick={onSelectEdge ? () => onSelectEdge(edge.edgeId) : undefined}
                      description={edge.summary || t(`relation.${edge.relationType}`)}
                    >
                      <span className="closure-character-graph__rel-title-row">
                        <span>
                          {t('endpoint', {
                            from: resolveActorName(edge.fromActorId),
                            to: resolveActorName(edge.toActorId),
                          })}
                        </span>
                        {edge.displayOrigin === 'undercurrent' && (
                          <Badge appearance="ghost" color="brand">
                            {t('divergence.undercurrentOrigin')}
                          </Badge>
                        )}
                      </span>
                    </PanelRow>
                  </li>
                ))}
              </ul>
            )}
          </PanelSection>
        </div>
      )}
    </DetailPane>
  );
}
