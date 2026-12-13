import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { LocationRegular, MapRegular } from '@fluentui/react-icons';
import {
  auditGoldenOpeningNamedCast,
  normalizeUnitPhase,
  type EpisodeOutline,
  type GoldenOpeningCharacterCardInput,
  type OutlinePhase,
  type ResolvedStoryUnit,
  type SceneGraph,
  type WorldSimV2OverrideAction,
} from '@closure/shared-contracts';
import {
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  Input,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Tooltip,
  useRestoreFocusTarget,
} from '../../shared/components/fluent';
import { EmptyState } from '../../shared/components/EmptyState';
import {
  ContentTransition,
  GlidingTextareaOverlay,
  SpringCollapse,
} from '../../shared/components/motion';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { hasWorldSimV2Bridge } from '../../shared/api/worldSim';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { OutlineFluentIcon } from '../editor/fluentOutlineIcons';
import {
  computeEpisodeReadiness,
  cycleEpisodeUnitPhase,
  groupPhaseEpisodesByUnit,
  inspectStoryUnitSignals,
  UNIT_PHASE_ORDER,
  type EpisodeUpdatePatch,
} from '../editor/outlinePanelModel';
import { findChapterForEpisode, openOrCreateChapterForEpisode } from './episodeWritingBridge';
import {
  EpisodeLocationChip,
  getEffectiveEpisodeLocationRef,
  subscribeEpisodeLocationDrafts,
} from './PhaseEpisodes';
import { PhaseMapReliefBar } from './PhaseMapReliefBar';
import { PhaseStrip } from './PhaseStrip';
import {
  matchUnitUndercurrents,
  resolveStoryUnitRoute,
  type OutlineUnitUndercurrentMatch,
} from './StoryUnitsSection';
import {
  OutlineVisualDirectorStrip,
  matchUnitVisualDirectorCandidate,
  matchVolumeCoverDirectorCandidate,
} from './OutlineVisualDirectorStrip';
import './outlineMirrorPrecheck.css';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

interface AssetCardLite {
  id: string;
  type?: string;
  name?: string;
  characterTier?: string;
  basics?: { functionalRole?: string; aliases?: readonly string[] } | null;
  isUnnamedExtra?: boolean;
  unnamed?: boolean;
  tags?: readonly string[];
}

export interface OutlineSandboxViewProps {
  phases: readonly OutlinePhase[];
  activePhase: OutlinePhase | null;
  activePhaseIndex: number;
  phaseUnits: readonly ResolvedStoryUnit[];
  allStoryUnits: readonly ResolvedStoryUnit[];
  phaseEpisodes: readonly EpisodeOutline[];
  allEpisodes: readonly EpisodeOutline[];
  episodeCountByPhase: ReadonlyMap<string, number>;
  sceneGraph: unknown;
  pulseTarget: string | null;
  activeInspectorUnitId: string | null;
  activeInspectorEpisodeId: string | null;
  /** 跨页跳转要求自动展开的单元请求（带递增序号，确保重复跳转同一单元时也能重新展开）。 */
  forceExpandRequest: { unitId: string; seq: number } | null;
  outlineLocked: boolean;
  episodesLocked: boolean;
  aiDisabled: boolean;
  canFocusAtlas: boolean;
  onSelectPhase: (phaseId: string) => void;
  onOpenPhaseSettings: (phaseId: string) => void;
  onAddPhase: () => void;
  onUpdatePhase: (phaseId: string, patch: Partial<OutlinePhase>) => void;
  onSwitchToGrid: () => void;
  onFocusAtlasPhase: (phase: OutlinePhase) => void;
  onFocusAtlasUnitRoute: (unit: ResolvedStoryUnit) => void;
  onAddUnit: (phaseId: string, initialTitle?: string) => string | null;
  onMoveUnit: (unit: ResolvedStoryUnit, direction: -1 | 1) => void;
  onRemoveUnit: (unit: ResolvedStoryUnit) => void;
  onOpenUnitInspector: (phaseId: string, unitId: string) => void;
  onJumpStructureUnit: (unit: ResolvedStoryUnit) => void;
  onAddEpisode: (phaseId: string, unitId?: string) => string | null;
  onUpdateEpisode: (episodeId: string, patch: EpisodeUpdatePatch) => void;
  onRemoveEpisode: (ep: EpisodeOutline) => void;
  onReorderEpisodes: (
    scopedEpisodes: readonly EpisodeOutline[],
    fromIndex: number,
    toIndex: number,
  ) => void;
  onAssignEpisodesToUnit: (episodeIds: readonly string[], unitId: string | null) => void;
  onDiscussEpisode: (ep: EpisodeOutline) => void;
  onOpenEpisodeInspector: (phaseId: string, episodeId: string) => void;
  onJumpStructureEpisode: (ep: EpisodeOutline) => void;
  t: Translate;
}

/**
 * Wave 8A V3：大纲页默认直入的「当前卷 · 小故事单元与章纲中观沙盘」。
 *
 * 三层渐进披露：
 * - Tier 0（列表常显）：单行直写章纲（拖拽/序号/点击循环四拍/无边框标题与看点/Enter 新建/就绪点/写正文/结构/战术卡）
 * - Tier 1（泳道头静默信号）：4 拍微格、供能箭头、阻碍↔解法配对、续命钩、刻意破格、六步推演与结构泳道入口
 * - Tier 2（右侧单层 DetailPane）：仅点 `[卷设置]` / `[六步推演 ▸]` / `[战术卡 ▸]` 时按需滑出
 */
export function OutlineSandboxView({
  phases,
  activePhase,
  activePhaseIndex,
  phaseUnits,
  allStoryUnits,
  phaseEpisodes,
  allEpisodes,
  episodeCountByPhase,
  sceneGraph,
  pulseTarget,
  activeInspectorUnitId,
  activeInspectorEpisodeId,
  forceExpandRequest,
  outlineLocked,
  episodesLocked,
  aiDisabled,
  canFocusAtlas,
  onSelectPhase,
  onOpenPhaseSettings,
  onAddPhase,
  onUpdatePhase,
  onSwitchToGrid,
  onFocusAtlasPhase,
  onFocusAtlasUnitRoute,
  onAddUnit,
  onMoveUnit,
  onRemoveUnit,
  onOpenUnitInspector,
  onJumpStructureUnit,
  onAddEpisode,
  onUpdateEpisode,
  onRemoveEpisode,
  onReorderEpisodes,
  onAssignEpisodesToUnit,
  onDiscussEpisode,
  onOpenEpisodeInspector,
  onJumpStructureEpisode,
  t,
}: OutlineSandboxViewProps) {
  const projectPath = useAppStore((s) => s.currentProject?.path ?? null);
  const collapseBaseId = useId();
  const novelChapters = useAppStore((s) => s.novelChapters);
  const atlasSnapshot = useAppStore((s) => s.atlasSnapshot);
  const atlasSnapshotProjectPath = useAppStore((s) => s.atlasSnapshotProjectPath);
  const refreshAtlasSnapshot = useAppStore((s) => s.refreshAtlasSnapshot);
  const focusWorldMap = useAppStore((s) => s.focusWorldMap);
  const worldSimDashboard = useAppStore((s) => s.worldSimDashboard);
  const worldSimDashboardProjectPath = useAppStore((s) => s.worldSimDashboardProjectPath);
  const loadWorldSimDashboard = useAppStore((s) => s.loadWorldSimDashboard);
  const overrideUndercurrentItem = useAppStore((s) => s.overrideUndercurrentItem);
  const setProjectTreeOpen = useAppStore((s) => s.setProjectTreeOpen);
  const setActiveSidebarPanel = useAppStore((s) => s.setActiveSidebarPanel);
  const setWorldActiveTab = useAppStore((s) => s.setWorldActiveTab);
  const assetCards = useAppStore(
    (s) => s.creativeFields.asset_cards as readonly AssetCardLite[] | undefined,
  );

  const [collapsedUnits, setCollapsedUnits] = useState<Record<string, boolean>>({});
  const visualDirectorPlan = useAppStore((s) => s.visualDirectorPlan);
  const [consumedForceSeq, setConsumedForceSeq] = useState<number>(0);
  const [openingCastDismissed, setOpeningCastDismissed] = useState(false);
  const [focusEpisodeId, setFocusEpisodeId] = useState<string | null>(null);
  const [overridingItemId, setOverridingItemId] = useState<string | null>(null);
  const [, setEpLocationDraftTick] = useState(0);

  useEffect(() => subscribeEpisodeLocationDrafts(() => setEpLocationDraftTick((n) => n + 1)), []);

  useEffect(() => {
    if (!projectPath) return;
    if (typeof window === 'undefined' || !window.closureDesktop?.atlas) return;
    if (atlasSnapshotProjectPath === projectPath && atlasSnapshot !== null) return;
    void refreshAtlasSnapshot(projectPath);
  }, [projectPath, atlasSnapshotProjectPath, atlasSnapshot, refreshAtlasSnapshot]);

  useEffect(() => {
    if (!projectPath || !hasWorldSimV2Bridge()) return;
    if (
      worldSimDashboard !== null &&
      (!worldSimDashboardProjectPath || worldSimDashboardProjectPath === projectPath)
    ) {
      return;
    }
    void loadWorldSimDashboard();
  }, [projectPath, worldSimDashboardProjectPath, worldSimDashboard, loadWorldSimDashboard]);

  const handleOverrideUnitUndercurrent = async (
    item: OutlineUnitUndercurrentMatch,
    action: Extract<WorldSimV2OverrideAction, 'defer' | 'ignore'>,
  ) => {
    if (outlineLocked || overridingItemId === item.itemId) return;
    setOverridingItemId(item.itemId);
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
              ? t('outlinePage.undercurrent.overrideDeferredToast', { title: item.title })
              : t('outlinePage.undercurrent.overrideIgnoredToast', { title: item.title }),
            'info',
          );
      } else {
        useToastStore
          .getState()
          .showToast(t('outlinePage.undercurrent.overrideFailedToast'), 'warning');
      }
    } finally {
      setOverridingItemId(null);
    }
  };

  const handleOpenUndercurrentClock = () => {
    setProjectTreeOpen(true);
    setActiveSidebarPanel('world');
    setWorldActiveTab('undercurrent');
    void loadWorldSimDashboard();
  };

  const renderUndercurrentStrip = (
    laneKey: string,
    matches: readonly OutlineUnitUndercurrentMatch[],
  ) => {
    const primary = matches[0];
    if (!primary) return null;
    return (
      <div
        className="outline-unit-undercurrent-strip outline-sandbox-unit-undercurrent"
        data-testid={`sandbox-unit-undercurrent-${laneKey}`}
        data-undercurrent-item-id={primary.itemId}
      >
        <div className="outline-unit-undercurrent-strip__copy">
          <span className="outline-unit-undercurrent-strip__badge">
            {t('outlinePage.undercurrent.stripLabel')}
          </span>
          <span className="outline-unit-undercurrent-strip__text">
            {t('outlinePage.undercurrent.collisionSummary', {
              title: primary.title,
              detail: primary.summary,
            })}
          </span>
          {primary.etaChapter !== undefined && (
            <span className="outline-unit-undercurrent-strip__eta">
              {t('outlinePage.undercurrent.rippleEta', {
                chapter: primary.etaChapter,
              })}
            </span>
          )}
          {matches.length > 1 && (
            <span className="outline-unit-undercurrent-strip__eta">
              {t('outlinePage.undercurrent.moreCount', {
                count: matches.length - 1,
              })}
            </span>
          )}
        </div>
        <div className="outline-unit-undercurrent-strip__actions">
          <Button
            size="small"
            appearance="subtle"
            data-testid={`sandbox-unit-undercurrent-clock-${laneKey}`}
            onClick={handleOpenUndercurrentClock}
          >
            {t('outlinePage.undercurrent.openClockBtn')}
          </Button>
          <Menu positioning="below-end">
            <MenuTrigger disableButtonEnhancement>
              <Button
                size="small"
                appearance="subtle"
                disabled={outlineLocked || overridingItemId === primary.itemId}
                data-testid={`sandbox-unit-undercurrent-override-${laneKey}`}
                aria-label={t('outlinePage.undercurrent.overrideMenuAria')}
              >
                {t('outlinePage.undercurrent.overrideTrigger')}
              </Button>
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                <MenuItem
                  data-testid={`sandbox-unit-undercurrent-defer-${laneKey}`}
                  onClick={() => {
                    void handleOverrideUnitUndercurrent(primary, 'defer');
                  }}
                >
                  {t('outlinePage.undercurrent.overrideDefer')}
                </MenuItem>
                <MenuItem
                  data-testid={`sandbox-unit-undercurrent-ignore-${laneKey}`}
                  onClick={() => {
                    void handleOverrideUnitUndercurrent(primary, 'ignore');
                  }}
                >
                  {t('outlinePage.undercurrent.overrideIgnore')}
                </MenuItem>
              </MenuList>
            </MenuPopover>
          </Menu>
        </div>
      </div>
    );
  };

  // 打包成新单元 Dialog 状态
  const [packDialogOpen, setPackDialogOpen] = useState(false);
  const [packTitle, setPackTitle] = useState('');
  const [packSelectedIds, setPackSelectedIds] = useState<string[]>([]);
  const packMotion = useDialogMotion(packDialogOpen);
  useModalStackRegistration('outline-sandbox-pack-dialog', packDialogOpen, 'dialog', () => {
    setPackDialogOpen(false);
  });

  useEffect(() => {
    if (!forceExpandRequest) return;
    setCollapsedUnits((prev) =>
      prev[forceExpandRequest.unitId] ? { ...prev, [forceExpandRequest.unitId]: false } : prev,
    );
  }, [forceExpandRequest]);

  useEffect(() => {
    if (!focusEpisodeId) return;
    const input = document.querySelector<HTMLInputElement>(
      `[data-sandbox-episode-title="${focusEpisodeId}"]`,
    );
    if (input) {
      input.focus();
      input.select();
      setFocusEpisodeId(null);
    }
  }, [focusEpisodeId, phaseEpisodes]);

  const { byUnitId, unassigned } = useMemo(
    () => groupPhaseEpisodesByUnit(phaseUnits, phaseEpisodes),
    [phaseUnits, phaseEpisodes],
  );

  // 黄金前三章具名人物预算审计（仅当当前卷含开篇前 3 章或为首卷，且超出 5 人预算时展示温和建议胶囊）
  const openingCastAudit = useMemo(() => {
    if (!activePhase) return null;
    const coversOpening =
      activePhaseIndex === 0 ||
      phaseEpisodes.some((ep) => typeof ep.index === 'number' && ep.index <= 2);
    if (!coversOpening) return null;
    return auditGoldenOpeningNamedCast({
      episodes: allEpisodes,
      sceneGraph:
        sceneGraph && typeof sceneGraph === 'object' ? (sceneGraph as SceneGraph) : undefined,
      storyUnits: allStoryUnits,
      assetCards: (assetCards ?? []) as readonly GoldenOpeningCharacterCardInput[],
    });
  }, [
    activePhase,
    activePhaseIndex,
    phaseEpisodes,
    allEpisodes,
    sceneGraph,
    allStoryUnits,
    assetCards,
  ]);

  const handleOpenPackDialog = () => {
    if (!activePhase || outlineLocked || episodesLocked || unassigned.length === 0) return;
    setPackTitle(t('outlinePage.storyUnits.defaultUnitTitle', { index: phaseUnits.length + 1 }));
    setPackSelectedIds(unassigned.map((ep) => ep.id));
    setPackDialogOpen(true);
  };

  const handleConfirmPack = () => {
    if (!activePhase || packSelectedIds.length === 0) return;
    const title =
      packTitle.trim() ||
      t('outlinePage.storyUnits.defaultUnitTitle', { index: phaseUnits.length + 1 });
    const createdUnitId = onAddUnit(activePhase.id, title);
    if (createdUnitId) {
      onAssignEpisodesToUnit(packSelectedIds, createdUnitId);
    }
    setPackDialogOpen(false);
  };

  const handleAddAndFocusEpisode = (unitId?: string) => {
    if (!activePhase || episodesLocked) return;
    const createdId = onAddEpisode(activePhase.id, unitId);
    if (createdId) setFocusEpisodeId(createdId);
  };

  const renderEpisodeRow = (
    ep: EpisodeOutline,
    rowIndex: number,
    scopedList: readonly EpisodeOutline[],
    unitId: string | undefined,
  ) => {
    const phaseId = activePhase?.id ?? ep.phase_ref ?? '';
    const matchedChapter = findChapterForEpisode(novelChapters, ep);
    const beat = normalizeUnitPhase(ep.unit_phase);
    const readiness = computeEpisodeReadiness(ep);
    const isSelected = activeInspectorEpisodeId === ep.id;
    const pulsed = pulseTarget === `episode-${ep.id}`;

    return (
      <SandboxEpisodeRow
        key={ep.id}
        episode={ep}
        projectPath={projectPath}
        rowIndex={rowIndex}
        scopedList={scopedList}
        unitId={unitId}
        phaseUnits={phaseUnits}
        beat={beat}
        readiness={readiness}
        hasExistingChapter={Boolean(matchedChapter)}
        selected={isSelected}
        pulsed={pulsed}
        locked={episodesLocked}
        aiDisabled={aiDisabled}
        onCycleBeat={() => {
          if (episodesLocked) return;
          onUpdateEpisode(ep.id, { unit_phase: cycleEpisodeUnitPhase(ep.unit_phase) });
        }}
        onUpdateEpisode={(patch) => onUpdateEpisode(ep.id, patch)}
        onEnterNext={() => handleAddAndFocusEpisode(unitId)}
        onReorder={(from, to) => onReorderEpisodes(scopedList, from, to)}
        onAssignUnit={(targetUnitId) => onAssignEpisodesToUnit([ep.id], targetUnitId)}
        onWrite={() => {
          void openOrCreateChapterForEpisode({
            episode: ep,
            action: matchedChapter ? 'open' : 'create',
            t,
          });
        }}
        onJumpStructure={() => onJumpStructureEpisode(ep)}
        onOpenTactical={() => onOpenEpisodeInspector(phaseId, ep.id)}
        onDiscuss={() => onDiscussEpisode(ep)}
        onRemove={() => onRemoveEpisode(ep)}
        t={t}
      />
    );
  };

  return (
    <div className="outline-sandbox" data-testid="outline-sandbox-view">
      {phases.length === 0 ? (
        <section className="outline-section outline-sandbox-empty">
          <EmptyState
            className="outline-phases-empty"
            size="compact"
            iconName="book"
            decorated={false}
            title={t('outline.emptyPhasesTitle')}
            description={t('outline.emptyPhasesBody')}
          />
          <div className="outline-sandbox-empty__actions">
            <Button
              appearance="primary"
              size="small"
              icon={<FluentIcon name="add" />}
              disabled={outlineLocked}
              data-testid="sandbox-empty-add-phase-btn"
              onClick={onAddPhase}
            >
              {t('outline.addPhase')}
            </Button>
            <Button
              appearance="subtle"
              size="small"
              icon={<FluentIcon name="table" />}
              onClick={onSwitchToGrid}
            >
              {t('outlinePage.v3.modeGrid')}
            </Button>
          </div>
        </section>
      ) : (
        <>
          <PhaseStrip
            phases={phases}
            activePhaseId={activePhase?.id ?? null}
            episodeCountByPhase={episodeCountByPhase}
            pulseTarget={pulseTarget}
            locked={outlineLocked}
            onSelectPhase={onSelectPhase}
            onOpenPhaseSettings={onOpenPhaseSettings}
            onAddPhase={onAddPhase}
            t={t}
          />

          {activePhase && (
            <>
              <ContentTransition transitionKey={activePhase.id}>
                <PhaseMapReliefBar
                  phase={activePhase}
                  assetCards={assetCards}
                  locked={outlineLocked}
                  canFocusAtlas={canFocusAtlas}
                  onUpdatePhase={onUpdatePhase}
                  onFocusAtlas={onFocusAtlasPhase}
                  t={t}
                />

                {openingCastAudit?.overloaded && !openingCastDismissed && (
                  <div
                    className="outline-opening-cast-advisory"
                    role="status"
                    data-testid="golden-opening-cast-advisory"
                  >
                    <div className="outline-opening-cast-advisory__body">
                      <strong className="outline-opening-cast-advisory__title">
                        {t('outlinePage.v3.openingCastTitle', {
                          named: openingCastAudit.namedCount,
                          max: openingCastAudit.maxAllowed,
                        })}
                      </strong>
                      <span className="outline-opening-cast-advisory__detail">
                        {t('outlinePage.v3.openingCastSummary', {
                          max: openingCastAudit.maxAllowed,
                          excess: openingCastAudit.excessCount,
                          candidates:
                            openingCastAudit.demoteCandidates.length > 0
                              ? openingCastAudit.demoteCandidates.map((c) => c.name).join('、')
                              : t('outlinePage.v3.openingCastFallbackHint'),
                        })}
                      </span>
                    </div>
                    <Button
                      size="small"
                      appearance="subtle"
                      data-testid="golden-opening-cast-dismiss"
                      onClick={() => setOpeningCastDismissed(true)}
                    >
                      {t('outlinePage.v3.dismissHint')}
                    </Button>
                  </div>
                )}

                {/* 当前卷中观沙盘主工具条 */}
                <div className="outline-sandbox-toolbar">
                  <div className="outline-sandbox-toolbar__title-group">
                    <h2 className="outline-sandbox-toolbar__title">
                      {activePhase.title?.trim() || t('outlinePage.untitled')}
                    </h2>
                    <span className="outline-section-count">
                      {t('outlinePage.v3.sandboxStats', {
                        units: phaseUnits.length,
                        episodes: phaseEpisodes.length,
                      })}
                    </span>
                  </div>

                  <div className="outline-sandbox-toolbar__actions">
                    <Button
                      size="small"
                      appearance="secondary"
                      icon={<FluentIcon name="add" />}
                      disabled={outlineLocked}
                      data-testid="sandbox-add-unit-btn"
                      onClick={() => {
                        onAddUnit(activePhase.id);
                      }}
                    >
                      {t('outlinePage.v3.addUnitShort')}
                    </Button>
                    <Button
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="add" />}
                      disabled={episodesLocked}
                      data-testid="sandbox-add-episode-btn"
                      onClick={() => handleAddAndFocusEpisode(undefined)}
                    >
                      {t('outlinePage.v3.addEpisodeShort')}
                    </Button>
                  </div>
                </div>

                <OutlineVisualDirectorStrip
                  candidate={matchVolumeCoverDirectorCandidate(visualDirectorPlan, activePhase.id)}
                  testId={`phase-visual-director-${activePhase.id}`}
                  className="outline-sandbox-phase-visual-director"
                />

                {/* StoryUnit 可折叠泳道组 */}
                <div className="outline-sandbox-lanes" data-testid="outline-sandbox-lanes">
                  {phaseUnits.map((unit, uIdx) => {
                    const unitEps = byUnitId.get(unit.id) ?? [];
                    const isForcedOpen = Boolean(
                      forceExpandRequest &&
                        forceExpandRequest.unitId === unit.id &&
                        consumedForceSeq !== forceExpandRequest.seq,
                    );
                    const collapsed = isForcedOpen ? false : Boolean(collapsedUnits[unit.id]);
                    const signals = inspectStoryUnitSignals(unit, unitEps, allStoryUnits);
                    const isUnitSelected = activeInspectorUnitId === unit.id;
                    const isUnitPulsed = pulseTarget === `unit-${unit.id}`;
                    const unitEpisodeLocationRefs = unitEps
                      .map((ep) => getEffectiveEpisodeLocationRef(ep, sceneGraph, projectPath))
                      .filter((ref): ref is string => Boolean(ref));
                    const routeSummary = resolveStoryUnitRoute(unit, {
                      episodeLocationRefs: unitEpisodeLocationRefs,
                      phaseLocationRefs: activePhase.map_location_refs,
                      assetCards,
                      atlasSnapshot,
                    });
                    const unitEpisodeIds = new Set(unitEps.map((ep) => ep.id));
                    let unitMinOrd: number | undefined;
                    let unitMaxOrd: number | undefined;
                    for (let eIdx = 0; eIdx < unitEps.length; eIdx++) {
                      const ep = unitEps[eIdx]!;
                      const ord =
                        typeof ep.index === 'number' && Number.isFinite(ep.index)
                          ? ep.index + 1
                          : eIdx + 1;
                      unitMinOrd = unitMinOrd === undefined ? ord : Math.min(unitMinOrd, ord);
                      unitMaxOrd = unitMaxOrd === undefined ? ord : Math.max(unitMaxOrd, ord);
                    }
                    const unitUndercurrents = matchUnitUndercurrents(worldSimDashboard, {
                      unitEpisodeIds,
                      chapterRange:
                        unitMinOrd !== undefined && unitMaxOrd !== undefined
                          ? { from: unitMinOrd, to: unitMaxOrd }
                          : null,
                      locationRefs: routeSummary.stopRefs,
                    });
                    const handleFocusUnitRoute = () => {
                      if (projectPath) {
                        focusWorldMap(
                          projectPath,
                          {
                            kind: 'story-unit-route',
                            phaseId: activePhase.id,
                            unitId: unit.id,
                            ...(routeSummary.stopRefs.length > 0
                              ? { locationRefs: routeSummary.stopRefs }
                              : {}),
                          },
                          {
                            returnOrigin: {
                              page: 'outline',
                              label: unit.title || unit.id,
                              contextId: unit.id,
                            },
                          },
                        );
                        return;
                      }
                      onFocusAtlasUnitRoute(unit);
                    };

                    return (
                      <section
                        key={unit.id}
                        id={`outline-anchor-unit-${unit.id}`}
                        data-sandbox-unit-id={unit.id}
                        data-story-unit-source={unit.source}
                        className={[
                          'outline-sandbox-unit',
                          isUnitSelected && 'is-selected',
                          isUnitPulsed && 'outline-pulse closure-outline-pulse',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      >
                        <div className="outline-sandbox-unit-head">
                          <button
                            type="button"
                            className="outline-sandbox-unit-collapse"
                            aria-expanded={!collapsed}
                            aria-controls={
                              !collapsed ? `${collapseBaseId}-unit-${unit.id}` : undefined
                            }
                            aria-label={t('outlinePage.v3.unitCollapseAria', { title: unit.title })}
                            data-testid={`sandbox-unit-collapse-${unit.id}`}
                            onClick={() => {
                              if (forceExpandRequest && forceExpandRequest.unitId === unit.id) {
                                setConsumedForceSeq(forceExpandRequest.seq);
                              }
                              setCollapsedUnits((prev) => ({ ...prev, [unit.id]: !collapsed }));
                            }}
                          >
                            <FluentIcon
                              name="chevronRight"
                              className={`outline-collapse-chevron-right${!collapsed ? ' is-open' : ''}`}
                            />
                          </button>

                          <span className="outline-story-unit-index">U{uIdx + 1}</span>
                          <span className="outline-sandbox-unit-title" title={unit.title}>
                            {unit.title}
                          </span>
                          <span className="outline-sandbox-unit-count">
                            {unit.estimated_episodes
                              ? t('outlinePage.v3.unitEpPlanned', {
                                  count: unitEps.length,
                                  planned: unit.estimated_episodes,
                                })
                              : t('outlinePage.v3.unitEpCount', { count: unitEps.length })}
                          </span>

                          {/* 4 拍微进度格（起·承·转·合覆盖） */}
                          <div
                            className="outline-beat-grid"
                            aria-label={t('outlinePage.v3.beatCoverageAria')}
                            data-testid={`unit-beat-grid-${unit.id}`}
                          >
                            {UNIT_PHASE_ORDER.map((beatKey) => (
                              <span
                                key={beatKey}
                                className={`outline-beat-cell${signals.beats[beatKey] ? ' is-covered' : ''}`}
                                data-beat={beatKey}
                                data-covered={signals.beats[beatKey] ? 'true' : 'false'}
                                title={t(`outlinePage.storyUnits.unitPhase_${beatKey}`)}
                              >
                                {t(`outlinePage.storyUnits.unitPhaseShort_${beatKey}`)}
                              </span>
                            ))}
                          </div>

                          {/* Tier 1 静默信号胶囊（统一 Fluent 单色图标 + 内层 span ellipsis 防硬裁） */}
                          <div className="outline-unit-signals">
                            {signals.supplyTargets.length > 0 &&
                              (() => {
                                const supplyText = t('outlinePage.v3.unitSignalSupply', {
                                  targets: signals.supplyTargets.map((s) => s.label).join('、'),
                                });
                                return (
                                  <span
                                    className="outline-signal-pill outline-signal-pill--supply"
                                    data-testid={`unit-signal-supply-${unit.id}`}
                                    title={supplyText}
                                  >
                                    <FluentIcon name="key" width={12} height={12} />
                                    <span className="outline-signal-pill__text">{supplyText}</span>
                                  </span>
                                );
                              })()}
                            {signals.obstacleSolutionStatus === 'paired' && (
                              <span
                                className="outline-signal-pill outline-signal-pill--paired"
                                data-testid={`unit-signal-paired-${unit.id}`}
                                title={t('outlinePage.v3.unitSignalPaired')}
                              >
                                <FluentIcon name="shield" width={12} height={12} />
                                <span className="outline-signal-pill__text">
                                  {t('outlinePage.v3.unitSignalPaired')}
                                </span>
                              </span>
                            )}
                            {signals.obstacleSolutionStatus === 'missing_solution' && (
                              <button
                                type="button"
                                className="outline-signal-pill outline-signal-pill--alert"
                                data-testid={`unit-signal-missing-solution-${unit.id}`}
                                title={t('outlinePage.v3.unitSignalMissingSolution')}
                                onClick={() => onOpenUnitInspector(activePhase.id, unit.id)}
                              >
                                <FluentIcon name="warning" width={12} height={12} />
                                <span className="outline-signal-pill__text">
                                  {t('outlinePage.v3.unitSignalMissingSolution')}
                                </span>
                              </button>
                            )}
                            {signals.hasRenewalHook && (
                              <span
                                className="outline-signal-pill outline-signal-pill--renewal"
                                data-testid={`unit-signal-renewal-${unit.id}`}
                                title={t('outlinePage.v3.unitSignalRenewal')}
                              >
                                <FluentIcon name="link" width={12} height={12} />
                                <span className="outline-signal-pill__text">
                                  {t('outlinePage.v3.unitSignalRenewal')}
                                </span>
                              </span>
                            )}
                            {signals.isFreeformOverride && (
                              <span
                                className="outline-signal-pill outline-signal-pill--override"
                                data-testid={`unit-signal-override-${unit.id}`}
                                title={
                                  unit.intentional_variance_reason ||
                                  t('outlinePage.v3.unitSignalFreeform')
                                }
                              >
                                <FluentIcon name="sparkle" width={12} height={12} />
                                <span className="outline-signal-pill__text">
                                  {t('outlinePage.v3.unitSignalFreeform')}
                                </span>
                              </span>
                            )}
                            {routeSummary.spanText && (
                              <span
                                className="outline-signal-pill outline-signal-pill--route"
                                data-testid={`sandbox-unit-route-capsule-${unit.id}`}
                                title={`${t('outlinePage.spatial.unitRoutePrefix')}：${routeSummary.stopLabels.join(' → ')}`}
                              >
                                <LocationRegular aria-hidden="true" />
                                <span className="outline-signal-pill__text">
                                  {routeSummary.spanText}
                                </span>
                              </span>
                            )}
                          </div>

                          {/* 泳道头动作区 */}
                          <div className="outline-sandbox-unit-actions">
                            <Button
                              size="small"
                              appearance={isUnitSelected ? 'primary' : 'subtle'}
                              icon={<FluentIcon name="chevronRight" />}
                              iconPosition="after"
                              data-testid={`unit-open-six-steps-${unit.id}`}
                              onClick={() => onOpenUnitInspector(activePhase.id, unit.id)}
                            >
                              {t('outlinePage.v3.unitSixStepsBtn')}
                            </Button>
                            <Button
                              size="small"
                              appearance="subtle"
                              icon={<FluentIcon name="openInNew" />}
                              data-testid={`unit-jump-structure-${unit.id}`}
                              onClick={() => onJumpStructureUnit(unit)}
                            >
                              {t('outlinePage.v3.unitStructureBtn')}
                            </Button>
                            <Button
                              size="small"
                              appearance="subtle"
                              icon={<MapRegular />}
                              disabled={!canFocusAtlas}
                              data-testid={`sandbox-unit-atlas-route-btn-${unit.id}`}
                              onClick={handleFocusUnitRoute}
                            >
                              {t('outlinePage.spatial.unitRouteViewAtlasBtn')}
                            </Button>
                            <UnitHeaderOverflowMenu
                              unit={unit}
                              index={uIdx}
                              total={phaseUnits.length}
                              locked={outlineLocked}
                              canFocusAtlas={canFocusAtlas}
                              onMove={(dir) => onMoveUnit(unit, dir)}
                              onFocusAtlas={handleFocusUnitRoute}
                              onRemove={() => onRemoveUnit(unit)}
                              t={t}
                            />
                          </div>
                        </div>

                        {renderUndercurrentStrip(unit.id, unitUndercurrents)}

                        <OutlineVisualDirectorStrip
                          candidate={matchUnitVisualDirectorCandidate(visualDirectorPlan, {
                            unitId: unit.id,
                            unitEpisodeIds,
                          })}
                          testId={`sandbox-unit-visual-director-${unit.id}`}
                          className="outline-sandbox-unit-undercurrent"
                        />

                        <SpringCollapse
                          open={!collapsed}
                          id={`${collapseBaseId}-unit-${unit.id}`}
                          className="outline-collapse-motion"
                        >
                          <div className="outline-sandbox-unit-body">
                            {unitEps.length === 0 ? (
                              <p className="outline-sandbox-unit-empty">
                                {t('outlinePage.v3.unitEmptyEpisodes')}
                              </p>
                            ) : (
                              <ul className="outline-sandbox-ep-list">
                                {unitEps.map((ep, idx) =>
                                  renderEpisodeRow(ep, idx, unitEps, unit.id),
                                )}
                              </ul>
                            )}
                            {!episodesLocked && (
                              <div className="outline-sandbox-unit-footer">
                                <Button
                                  size="small"
                                  appearance="subtle"
                                  icon={<FluentIcon name="add" />}
                                  data-testid={`unit-add-ep-${unit.id}`}
                                  onClick={() => handleAddAndFocusEpisode(unit.id)}
                                >
                                  {t('outlinePage.v3.addEpisodeInUnit')}
                                </Button>
                              </div>
                            )}
                          </div>
                        </SpringCollapse>
                      </section>
                    );
                  })}

                  {/* 未归入单元章节区 */}
                  {(unassigned.length > 0 || phaseUnits.length === 0) &&
                    (() => {
                      const unassignedIds = new Set(unassigned.map((ep) => ep.id));
                      let unassignedMinOrd: number | undefined;
                      let unassignedMaxOrd: number | undefined;
                      const unassignedLocRefs: string[] = [];
                      for (let eIdx = 0; eIdx < unassigned.length; eIdx++) {
                        const ep = unassigned[eIdx]!;
                        const ord =
                          typeof ep.index === 'number' && Number.isFinite(ep.index)
                            ? ep.index + 1
                            : eIdx + 1;
                        unassignedMinOrd =
                          unassignedMinOrd === undefined ? ord : Math.min(unassignedMinOrd, ord);
                        unassignedMaxOrd =
                          unassignedMaxOrd === undefined ? ord : Math.max(unassignedMaxOrd, ord);
                        const locRef = getEffectiveEpisodeLocationRef(ep, sceneGraph, projectPath);
                        if (locRef) unassignedLocRefs.push(locRef);
                      }
                      const unassignedUndercurrents =
                        unassigned.length > 0
                          ? matchUnitUndercurrents(worldSimDashboard, {
                              unitEpisodeIds: unassignedIds,
                              chapterRange:
                                unassignedMinOrd !== undefined && unassignedMaxOrd !== undefined
                                  ? { from: unassignedMinOrd, to: unassignedMaxOrd }
                                  : null,
                              locationRefs: unassignedLocRefs,
                            })
                          : [];
                      return (
                        <section
                          className="outline-sandbox-unit outline-sandbox-unit--unassigned"
                          data-testid="sandbox-unassigned-group"
                        >
                          <div className="outline-sandbox-unit-head">
                            <span className="outline-sandbox-unit-title">
                              {t('outlinePage.v3.unassignedGroupTitle')}
                            </span>
                            <span className="outline-sandbox-unit-count">
                              {t('outlinePage.v3.unitEpCount', { count: unassigned.length })}
                            </span>
                            <div className="outline-sandbox-unit-actions">
                              {unassigned.length > 0 && (
                                <Button
                                  size="small"
                                  appearance="secondary"
                                  disabled={outlineLocked || episodesLocked}
                                  data-testid="sandbox-pack-unassigned-btn"
                                  onClick={handleOpenPackDialog}
                                >
                                  {t('outlinePage.v3.packIntoUnitBtn')}
                                </Button>
                              )}
                            </div>
                          </div>
                          {renderUndercurrentStrip('unassigned', unassignedUndercurrents)}
                          <div className="outline-sandbox-unit-body">
                            {unassigned.length === 0 ? (
                              <p className="outline-sandbox-unit-empty">
                                {t('outline.episodesEmpty')}
                              </p>
                            ) : (
                              <ul className="outline-sandbox-ep-list">
                                {unassigned.map((ep, idx) =>
                                  renderEpisodeRow(ep, idx, unassigned, undefined),
                                )}
                              </ul>
                            )}
                          </div>
                        </section>
                      );
                    })()}
                </div>
              </ContentTransition>

              {/* 打包未归组章节为新故事单元 Dialog（useDialogMotion） */}
              <Dialog
                open={packDialogOpen}
                {...packMotion.dialog}
                onOpenChange={(_, data) => {
                  if (!data.open) setPackDialogOpen(false);
                }}
              >
                <DialogSurface
                  {...packMotion.surface}
                  className="outline-pack-dialog"
                  data-testid="sandbox-pack-unit-dialog"
                >
                  <DialogBody>
                    <DialogTitle>{t('outlinePage.v3.packDialogTitle')}</DialogTitle>
                    <DialogContent className="outline-pack-dialog__content">
                      <div className="outline-pane-field">
                        <label className="outline-pane-label" htmlFor="outline-pack-unit-title">
                          {t('outlinePage.v3.packDialogNameLabel')}
                        </label>
                        <Input
                          id="outline-pack-unit-title"
                          size="small"
                          data-testid="pack-unit-title-input"
                          value={packTitle}
                          placeholder={t('outlinePage.v3.packDialogNamePlaceholder')}
                          onChange={(e) => setPackTitle(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && packSelectedIds.length > 0) {
                              e.preventDefault();
                              handleConfirmPack();
                            }
                          }}
                        />
                      </div>

                      <div className="outline-pane-field">
                        <span className="outline-pane-label">
                          {t('outlinePage.v3.packDialogSelectHint', {
                            count: packSelectedIds.length,
                          })}
                        </span>
                        <div className="outline-pack-dialog__list">
                          {unassigned.map((ep) => {
                            const checked = packSelectedIds.includes(ep.id);
                            return (
                              <Checkbox
                                key={ep.id}
                                checked={checked}
                                label={`E${(ep.index ?? 0) + 1} · ${ep.title}`}
                                onChange={(_, data) => {
                                  setPackSelectedIds((prev) =>
                                    data.checked
                                      ? [...prev, ep.id]
                                      : prev.filter((id) => id !== ep.id),
                                  );
                                }}
                              />
                            );
                          })}
                        </div>
                      </div>
                    </DialogContent>
                    <DialogActions>
                      <Button appearance="subtle" onClick={() => setPackDialogOpen(false)}>
                        {t('outlinePage.v3.packDialogCancel')}
                      </Button>
                      <Button
                        appearance="primary"
                        disabled={packSelectedIds.length === 0}
                        data-testid="pack-unit-confirm-btn"
                        onClick={handleConfirmPack}
                      >
                        {t('outlinePage.v3.packDialogConfirm')}
                      </Button>
                    </DialogActions>
                  </DialogBody>
                </DialogSurface>
              </Dialog>
            </>
          )}
        </>
      )}
    </div>
  );
}

/** 泳道头更多菜单（上移 / 下移 / Atlas 单元路线 / 删除）。 */
function UnitHeaderOverflowMenu({
  unit,
  index,
  total,
  locked,
  canFocusAtlas,
  onMove,
  onFocusAtlas,
  onRemove,
  t,
}: {
  unit: ResolvedStoryUnit;
  index: number;
  total: number;
  locked: boolean;
  canFocusAtlas: boolean;
  onMove: (direction: -1 | 1) => void;
  onFocusAtlas: () => void;
  onRemove: () => void;
  t: Translate;
}) {
  const restoreFocusTarget = useRestoreFocusTarget();
  return (
    <Menu positioning="below-end">
      <MenuTrigger disableButtonEnhancement>
        <Button
          {...restoreFocusTarget}
          className="outline-move-btn"
          appearance="subtle"
          size="small"
          icon={<FluentIcon name="more" />}
          aria-label={t('outlinePage.rowActionsAria', { title: unit.title })}
        />
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          <MenuItem
            icon={<FluentIcon name="openInNew" />}
            disabled={!canFocusAtlas}
            data-testid={`unit-atlas-route-${unit.id}`}
            onClick={onFocusAtlas}
          >
            {t('outlinePage.v3.unitAtlasRouteBtn')}
          </MenuItem>
          <MenuDivider />
          <MenuItem
            icon={<FluentIcon name="chevronUp" />}
            disabled={locked || index <= 0}
            onClick={() => onMove(-1)}
          >
            {t('outlinePage.storyUnits.moveUpAria')}
          </MenuItem>
          <MenuItem
            icon={<FluentIcon name="chevronDown" />}
            disabled={locked || index >= total - 1}
            onClick={() => onMove(1)}
          >
            {t('outlinePage.storyUnits.moveDownAria')}
          </MenuItem>
          <MenuDivider />
          <MenuItem
            icon={<FluentIcon name="delete" />}
            className="closure-menu-item--danger"
            disabled={locked}
            onClick={onRemove}
          >
            {t('outlinePage.remove')}
          </MenuItem>
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}

/**
 * Tier 0 单行直写章纲行：
 * 严禁在行内默认展开重型表单墙；拖拽/上下移动 + 序号 + 点击循环拍点 + 无边框标题/看点 + Enter 新建
 * + 静默就绪圆点 + `[写正文]` + `[↗ 结构]`（永远可点）+ `[战术卡 ▸]`。
 */
function SandboxEpisodeRow({
  episode,
  projectPath,
  rowIndex,
  scopedList,
  unitId,
  phaseUnits,
  beat,
  readiness,
  hasExistingChapter,
  selected,
  pulsed,
  locked,
  aiDisabled,
  onCycleBeat,
  onUpdateEpisode,
  onEnterNext,
  onReorder,
  onAssignUnit,
  onWrite,
  onJumpStructure,
  onOpenTactical,
  onDiscuss,
  onRemove,
  t,
}: {
  episode: EpisodeOutline;
  projectPath: string | null;
  rowIndex: number;
  scopedList: readonly EpisodeOutline[];
  unitId: string | undefined;
  phaseUnits: readonly ResolvedStoryUnit[];
  beat: ReturnType<typeof normalizeUnitPhase>;
  readiness: 'ready' | 'partial' | 'draft';
  hasExistingChapter: boolean;
  selected: boolean;
  pulsed: boolean;
  locked: boolean;
  aiDisabled: boolean;
  onCycleBeat: () => void;
  onUpdateEpisode: (patch: EpisodeUpdatePatch) => void;
  onEnterNext: () => void;
  onReorder: (from: number, to: number) => void;
  onAssignUnit: (targetUnitId: string | null) => void;
  onWrite: () => void;
  onJumpStructure: () => void;
  onOpenTactical: () => void;
  onDiscuss: () => void;
  onRemove: () => void;
  t: Translate;
}) {
  const restoreFocusTarget = useRestoreFocusTarget();
  const [titleVal, setTitleVal] = useState(episode.title ?? '');
  const [purposeVal, setPurposeVal] = useState(episode.purpose ?? '');
  const titleDirtyRef = useRef(false);
  const purposeDirtyRef = useRef(false);

  useEffect(() => {
    if (!titleDirtyRef.current) setTitleVal(episode.title ?? '');
  }, [episode.title]);

  useEffect(() => {
    if (!purposeDirtyRef.current) setPurposeVal(episode.purpose ?? '');
  }, [episode.purpose]);

  const commitTitle = (val: string) => {
    titleDirtyRef.current = false;
    const trimmed = val.trim();
    if (trimmed && val !== episode.title) {
      onUpdateEpisode({ title: val });
    } else if (!trimmed) {
      setTitleVal(episode.title ?? '');
    }
  };

  const commitPurpose = (val: string) => {
    purposeDirtyRef.current = false;
    if (val !== (episode.purpose ?? '')) {
      onUpdateEpisode({ purpose: val });
    }
  };

  const purposeRef = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const el = purposeRef.current;
    if (!el) return;
    el.style.height = 'auto';
    if (el.scrollHeight > 0) {
      el.style.height = `${el.scrollHeight}px`;
    }
  }, [purposeVal]);

  const beatShort = beat
    ? t(`outlinePage.storyUnits.unitPhaseShort_${beat}`)
    : t('outlinePage.v3.epBeatUnsetShort');
  const beatFull = beat
    ? t(`outlinePage.storyUnits.unitPhase_${beat}`)
    : t('outlinePage.storyUnits.epUnitPhaseNone');

  return (
    <li
      id={`outline-anchor-episode-${episode.id}`}
      data-sandbox-episode-id={episode.id}
      data-episode-id={episode.id}
      className={[
        'outline-sandbox-ep-row',
        selected && 'is-selected',
        pulsed && 'outline-pulse closure-outline-pulse',
      ]
        .filter(Boolean)
        .join(' ')}
      onDragOver={(e) => {
        if (locked) return;
        e.preventDefault();
      }}
      onDrop={(e) => {
        if (locked) return;
        e.preventDefault();
        const rawFrom = e.dataTransfer.getData('text/closure-ep-idx');
        const fromIdx = Number(rawFrom);
        if (
          Number.isInteger(fromIdx) &&
          fromIdx >= 0 &&
          fromIdx < scopedList.length &&
          fromIdx !== rowIndex
        ) {
          onReorder(fromIdx, rowIndex);
        }
      }}
    >
      {!locked && (
        <span
          className="outline-drag-handle"
          aria-hidden="true"
          draggable
          onDragStart={(e) => {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/closure-ep-idx', String(rowIndex));
          }}
        >
          <OutlineFluentIcon name="dragHandle" />
        </span>
      )}

      <span className="outline-ep-id">E{(episode.index ?? 0) + 1}</span>

      <button
        type="button"
        disabled={locked}
        data-testid={`sandbox-ep-beat-${episode.id}`}
        data-unit-phase={beat ?? 'none'}
        className={`outline-sandbox-beat-pill${beat ? ` is-${beat}` : ''}`}
        title={t('outlinePage.v3.epBeatCycleAria', { beat: beatFull })}
        aria-label={t('outlinePage.v3.epBeatCycleAria', { beat: beatFull })}
        onClick={onCycleBeat}
      >
        {beatShort}
      </button>

      <input
        type="text"
        className="outline-sandbox-ep-input outline-sandbox-ep-input--title"
        data-sandbox-episode-title={episode.id}
        data-testid={`sandbox-ep-title-${episode.id}`}
        value={titleVal}
        title={titleVal || undefined}
        readOnly={locked}
        placeholder={t('outlinePage.v3.epTitlePlaceholder')}
        aria-label={t('outline.episodeTitle')}
        onChange={(e) => {
          titleDirtyRef.current = true;
          setTitleVal(e.target.value);
        }}
        onBlur={(e) => commitTitle(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            commitTitle(titleVal);
            onEnterNext();
          }
        }}
      />

      <textarea
        ref={purposeRef}
        rows={1}
        className="outline-sandbox-ep-input outline-sandbox-ep-input--hook"
        data-testid={`sandbox-ep-purpose-${episode.id}`}
        value={purposeVal}
        title={purposeVal || undefined}
        readOnly={locked}
        placeholder={t('outlinePage.v3.epHookPlaceholder')}
        aria-label={t('outline.episodePurpose')}
        onChange={(e) => {
          purposeDirtyRef.current = true;
          setPurposeVal(e.target.value);
        }}
        onBlur={(e) => commitPurpose(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            commitPurpose(purposeVal);
            onEnterNext();
          }
        }}
      />
      <GlidingTextareaOverlay textareaRef={purposeRef} value={purposeVal} readOnly={locked} />

      {/* Wave 8B: 单章轻量地点微锚点 */}
      <EpisodeLocationChip
        episode={episode}
        projectPath={projectPath}
        locked={locked}
        testId={`sandbox-ep-location-chip-${episode.id}`}
        t={t}
      />

      {/* 静默状态/就绪圆点与微标记 */}
      <span className="outline-sandbox-ep-indicators">
        {episode.selling_point_beat && (
          <span
            className="outline-sandbox-ep-micro-flag"
            title={t('outlinePage.v3.sellingPointBeatLabel')}
            aria-label={t('outlinePage.v3.sellingPointBeatLabel')}
          >
            <FluentIcon name="sparkle" width={12} height={12} />
          </span>
        )}
        {episode.freeform_override && (
          <span
            className="outline-sandbox-ep-micro-flag"
            title={episode.intentional_variance_reason || t('outlinePage.v3.unitSignalFreeform')}
            aria-label={t('outlinePage.v3.unitSignalFreeform')}
          >
            <FluentIcon name="branch" width={12} height={12} />
          </span>
        )}
        <Tooltip label={t(`outlinePage.v3.epReadiness_${readiness}`)}>
          <span
            className="outline-sandbox-readiness-dot"
            data-readiness={readiness}
            data-status={episode.status ?? 'planned'}
            aria-label={t(`outlinePage.v3.epReadiness_${readiness}`)}
          />
        </Tooltip>
      </span>

      <div className="outline-sandbox-ep-actions">
        <Button
          size="small"
          appearance="subtle"
          className="outline-ep-write-btn"
          data-testid={`sandbox-ep-write-${episode.id}`}
          title={t(
            hasExistingChapter
              ? 'outlinePage.episodeBridge.openChapter'
              : 'outlinePage.episodeBridge.createAndWrite',
          )}
          onClick={onWrite}
        >
          {t('outlinePage.v3.epWriteBtn')}
        </Button>

        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="openInNew" />}
          data-testid={`sandbox-ep-structure-${episode.id}`}
          onClick={onJumpStructure}
        >
          {t('outlinePage.v3.epStructureBtn')}
        </Button>

        <Button
          size="small"
          appearance={selected ? 'primary' : 'subtle'}
          icon={<FluentIcon name="chevronRight" />}
          iconPosition="after"
          data-testid={`sandbox-ep-tactical-${episode.id}`}
          onClick={onOpenTactical}
        >
          {t('outlinePage.v3.epTacticalBtn')}
        </Button>

        <Menu positioning="below-end">
          <MenuTrigger disableButtonEnhancement>
            <Button
              {...restoreFocusTarget}
              className="outline-ep-context"
              appearance="subtle"
              size="small"
              icon={<FluentIcon name="more" />}
              aria-label={t('outline.epContextAria', { title: episode.title })}
            />
          </MenuTrigger>
          <MenuPopover>
            <MenuList>
              <MenuItem
                icon={<FluentIcon name="chevronUp" />}
                disabled={locked || rowIndex <= 0}
                onClick={() => onReorder(rowIndex, rowIndex - 1)}
              >
                {t('outlinePage.v3.epMoveUp')}
              </MenuItem>
              <MenuItem
                icon={<FluentIcon name="chevronDown" />}
                disabled={locked || rowIndex >= scopedList.length - 1}
                onClick={() => onReorder(rowIndex, rowIndex + 1)}
              >
                {t('outlinePage.v3.epMoveDown')}
              </MenuItem>
              {phaseUnits.length > 0 && (
                <>
                  <MenuDivider />
                  {phaseUnits
                    .filter((u) => u.id !== unitId)
                    .map((u, idx) => (
                      <MenuItem key={u.id} disabled={locked} onClick={() => onAssignUnit(u.id)}>
                        {t('outlinePage.v3.assignToUnitMenu')} · U{idx + 1} {u.title}
                      </MenuItem>
                    ))}
                  {unitId && (
                    <MenuItem disabled={locked} onClick={() => onAssignUnit(null)}>
                      {t('outlinePage.v3.unassignFromUnit')}
                    </MenuItem>
                  )}
                </>
              )}
              <MenuDivider />
              <MenuItem
                icon={<FluentIcon name="chat" />}
                disabled={aiDisabled || locked}
                onClick={onDiscuss}
              >
                {t('outline.epDiscuss')}
              </MenuItem>
              <MenuItem
                icon={<FluentIcon name="delete" />}
                className="closure-menu-item--danger"
                disabled={locked}
                onClick={onRemove}
              >
                {t('outline.removeEpisode')}
              </MenuItem>
            </MenuList>
          </MenuPopover>
        </Menu>
      </div>
    </li>
  );
}
