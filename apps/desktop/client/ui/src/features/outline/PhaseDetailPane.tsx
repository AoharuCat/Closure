import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { LocationRegular, MapRegular } from '@fluentui/react-icons';
import type { z } from 'zod';
import type {
  EpisodeOutline,
  MajorTurningPointType,
  StoryUnit,
  outlinePhaseSchema,
} from '@closure/shared-contracts';
import { PLOT_MODE_VOCAB } from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  Input,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Select,
  useRestoreFocusTarget,
} from '../../shared/components/fluent';
import { PanelHeaderAction } from '../../shared/components/panel';
import { SpringCollapse } from '../../shared/components/motion';
import {
  DETAIL_PANE_NON_BLANK_BASE,
  DetailPane,
  isBlankWithin,
} from '../../shared/components/detail-pane';
import { useAppStore } from '../../shared/store/appStore';
import { useOutlineViewStore } from '../../shared/store/outlineViewStore';
import { useAtlasEcosystemStore } from '../../shared/store/atlasEcosystemStore';
import {
  scenesByLineForPhase,
  turningPointIndexesForPhase,
  type TurningPointAnchor,
} from '../editor/outlinePanelModel';
import { ensureSafeDeletePortalMounted, useSafeDeleteStore } from '../safe-delete';
import { AutoGrowTextarea } from './AutoGrowTextarea';
import { OutlineHint } from './OutlineSectionHeading';
import { PhaseEpisodes, type PhaseEpisodesProps } from './PhaseEpisodes';
import { PhaseBoxScriptBudgetSection } from './PhaseBoxScriptBudgetSection';
import {
  PHASE_DETAIL_TABS,
  phaseDetailPaneStore,
  type PhaseDetailTab,
} from './phaseDetailPaneState';
import {
  resolveOutlineLocationInfo,
  StoryUnitsSection,
  type OutlineAssetCardLite,
} from './StoryUnitsSection';
import './outlineMirrorPrecheck.css';

type OutlinePhase = z.infer<typeof outlinePhaseSchema>;
type Translate = (key: string, vars?: Record<string, string | number>) => string;

/**
 * 「大纲画布空白处」：点击落在页面滚动区 `.outline-scroll` 内，且不在阶段卡 / 列表行 /
 * 草稿编辑器 / 任何可交互元素上。分区标题、卡片网格间隙、页边留白算空白。
 */
const OUTLINE_NON_BLANK_SELECTOR = [
  '[data-phase-id]',
  '[data-story-unit-id]',
  '[data-sandbox-episode-id]',
  '.outline-phase-strip',
  '.outline-ch13-strip',
  '.outline-map-relief-bar',
  '.outline-sandbox-unit-head',
  '.outline-sandbox-ep-row',
  '.outline-ep-location-chip',
  '.outline-ep-location-popover',
  '.outline-list-item',
  '.outline-toggle',
  '.outline-core',
  '.ProseMirror',
  '.fui-MessageBar',
  ...DETAIL_PANE_NON_BLANK_BASE,
].join(', ');

export function isOutlineBlankTarget(target: Element | null): boolean {
  return isBlankWithin(target, '.outline-scroll', OUTLINE_NON_BLANK_SELECTOR);
}

/** 概要页四个语义字段（各带「让 AI 打磨」）。 */
const SUMMARY_FIELDS = [
  { key: 'goal', labelKey: 'outline.phaseGoal' },
  { key: 'antagonist', labelKey: 'outline.phaseAntagonist' },
  { key: 'climax', labelKey: 'outline.phaseClimax' },
  { key: 'hook', labelKey: 'outline.phaseHook' },
] as const;

const TURNING_POINT_TYPE_KEYS: Record<MajorTurningPointType, string> = {
  'core-anchor': 'outline.turningPointTypeCore',
  'secondary-anchor': 'outline.turningPointTypeSecondary',
  'fork-point': 'outline.turningPointTypeFork',
};

export type PhaseDetailPaneProps = {
  phase: OutlinePhase;
  /** 当前序号（-1 = 已被删除、正在退场）。 */
  index: number;
  open: boolean;
  onExited: () => void;
  onClose: () => void;
  /** 相邻阶段标题（移动菜单目标文案；null = 边界）。 */
  prevTitle: string | null;
  nextTitle: string | null;
  onMoveTo: (from: number, to: number) => void;
  onRemove?: (phase: OutlinePhase) => void;
  onUpdate: (id: string, patch: Partial<OutlinePhase>) => void;
  onPolishField: (fieldLabel: string, value: string) => void;
  sceneGraph: unknown;
  sceneCount: number;
  episodes: EpisodeOutline[];
  /** 归一化后的本卷小故事单元（兼容分卷级 + 根级兼容槽）；缺省回退 phase.story_units。 */
  storyUnits?: readonly StoryUnit[];
  onChangeStoryUnits?: (nextUnits: StoryUnit[]) => void;
  turningPoints: ReadonlyArray<{ type: MajorTurningPointType; label: string }>;
  turningPointAnchors: ReadonlyArray<TurningPointAnchor | null>;
  onJumpToScene: (sceneId: string) => void;
  onGoStructure: () => void;
  outlineLocked: boolean;
  episodesLocked: boolean;
  aiDisabled: boolean;
  /** 一次性请求：聚焦并全选标题（新建阶段后）；消费后调 onTitleFocused 清掉。 */
  focusTitleRequest: boolean;
  onTitleFocused: () => void;
  episodeHandlers: Pick<
    PhaseEpisodesProps,
    | 'onUpdateEpisode'
    | 'onAddEpisode'
    | 'onRemoveEpisode'
    | 'onRefineEpisodes'
    | 'episodeStructure'
    | 'onDiscussEpisode'
  >;
  t: Translate;
};

/**
 * W11c（design §16.6）：大纲页右侧阶段详情栏——共享 `DetailPane` 外壳（layer 面、左缘调宽
 * 320–560、SlideIn 进出、✕ / Esc / 空白处关闭、宿主 < 900px 改浮层）。
 *
 * 头部：大字号标题输入 +「⋯」（上移 / 下移 / 删除阶段〔确认〕）+ ✕；身份行「第 N 阶段 ·
 * 预估 N 章 · 实际 N 场」。标签页（记住上次所在页）：
 * - 概要：目标 / 对手 / 高潮 / 钩子（自增高，各带 AI 打磨）+ 预估章节；
 * - 集纲：本卷集纲列表 + 行内表单 + 增删 / 查看结构 / 讨论 / AI 细化（PhaseEpisodes）；
 * - 关联：按叙事线列出本阶段场景（点击到结构页定位）+ 本阶段相关转折点。
 *
 * 写入全部经父层（OutlineEditor 本地态 + 500ms 防抖整字段落盘；集纲走 applyEpisodeActions）。
 * 大纲锁定 = 本栏输入只读、移动 / 删除禁用。
 */
export function PhaseDetailPane({
  phase,
  index,
  open,
  onExited,
  onClose,
  prevTitle,
  nextTitle,
  onMoveTo,
  onRemove: _onRemove,
  onUpdate,
  onPolishField,
  sceneGraph,
  sceneCount,
  episodes,
  storyUnits,
  onChangeStoryUnits,
  turningPoints,
  turningPointAnchors,
  onJumpToScene,
  onGoStructure,
  outlineLocked,
  episodesLocked,
  aiDisabled,
  focusTitleRequest,
  onTitleFocused,
  episodeHandlers,
  t,
}: PhaseDetailPaneProps) {
  const { width, tab } = phaseDetailPaneStore.useState();
  const projectPath = useAppStore((s) => s.currentProject?.path ?? null);
  const focusWorldMap = useAppStore((s) => s.focusWorldMap);
  const atlasSnapshot = useAtlasEcosystemStore((s) => s.atlasSnapshot);
  const assetCards = useAppStore(
    (s) => s.creativeFields.asset_cards as ReadonlyArray<OutlineAssetCardLite> | undefined,
  );
  const outlineDepth = useAppStore(
    (s) =>
      (s.creativeFields.creative_preferences as { outline_depth?: string } | undefined)
        ?.outline_depth,
  );
  const isSkeletonMode = outlineDepth === 'skeleton';
  const [spatialExpanded, setSpatialExpanded] = useState(false);
  const baseId = useId();
  const titleRef = useRef<HTMLInputElement>(null);
  const restoreFocusTarget = useRestoreFocusTarget();

  const locationCards = useMemo(
    () => (assetCards ?? []).filter((c) => c.type === 'location' && typeof c.id === 'string'),
    [assetCards],
  );
  const mapLocations = phase.map_location_refs ?? [];
  const hasAtlas = Boolean(atlasSnapshot?.hasAtlas);
  const hasPhaseSpatialData = Boolean(
    mapLocations.length > 0 ||
      phase.spatial_anchor?.primaryDomainId?.trim() ||
      phase.spatial_anchor?.primaryMapId?.trim() ||
      phase.spatial_anchor?.primaryRegionObjectId?.trim() ||
      phase.spatial_anchor?.mapTierRank !== undefined ||
      (phase.spatial_anchor?.transitionPrecursors?.length ?? 0) > 0 ||
      phase.spatial_anchor?.freeformOverride?.enabled ||
      phase.protagonist_tier_identity?.trim() ||
      phase.map_transition_trigger?.trim() ||
      phase.map_power_ceiling?.trim() ||
      phase.map_change_precursors?.next_map_hint?.trim() ||
      phase.map_change_precursors?.current_map_exhausted?.trim() ||
      phase.map_change_precursors?.protagonist_ready?.trim(),
  );
  const showSpatialSection = hasAtlas || hasPhaseSpatialData;

  const handleAddPhaseLocation = (ref: string) => {
    if (outlineLocked) return;
    const clean = ref.trim();
    if (!clean || mapLocations.includes(clean)) return;
    onUpdate(phase.id, { map_location_refs: [...mapLocations, clean] });
  };

  const handleRemovePhaseLocation = (ref: string) => {
    if (outlineLocked) return;
    const next = mapLocations.filter((r) => r !== ref);
    onUpdate(phase.id, { map_location_refs: next.length > 0 ? next : undefined });
  };

  useEffect(() => {
    if (!focusTitleRequest || !open) return;
    onTitleFocused();
    titleRef.current?.focus();
    titleRef.current?.select();
  }, [focusTitleRequest, open, onTitleFocused]);

  const chapters = phase.estimated_chapters ?? 0;
  const ordinal = index >= 0 ? index + 1 : '—';
  const identity =
    chapters > 0
      ? t('outlinePage.pane.identity', { n: ordinal, chapters, scenes: sceneCount })
      : t('outlinePage.pane.identityNoEstimate', { n: ordinal, scenes: sceneCount });
  const lines = useMemo(() => scenesByLineForPhase(sceneGraph, phase.id), [sceneGraph, phase.id]);
  const phaseSceneOptions = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<{ id: string; title: string }> = [];
    for (const line of lines) {
      for (const scene of line.scenes) {
        if (seen.has(scene.id)) continue;
        seen.add(scene.id);
        out.push({ id: scene.id, title: scene.title ?? scene.id });
      }
    }
    return out;
  }, [lines]);
  const relatedTurningPoints = useMemo(
    () => turningPointIndexesForPhase(turningPointAnchors, sceneGraph, phase.id),
    [turningPointAnchors, sceneGraph, phase.id],
  );

  const fieldId = (name: string) => `${baseId}-field-${name}`;
  const polishTitle = outlineLocked ? t('outline.lockedAiHint') : t('outline.aiPolish');

  const summaryTab = (
    <section className="outline-pane-section" data-section="summary">
      {SUMMARY_FIELDS.map(({ key, labelKey }) => {
        const label = t(labelKey);
        const value = phase[key] ?? '';
        return (
          <div key={key} className="outline-pane-field" data-field={key}>
            <div className="outline-pane-label-row">
              <label className="outline-pane-label" htmlFor={fieldId(key)}>
                {label}
              </label>
              <Button
                className={`outline-ai-polish${outlineLocked ? ' is-locked' : ''}`}
                appearance="subtle"
                size="small"
                icon={<FluentIcon name="sparkle" />}
                disabled={aiDisabled || outlineLocked}
                title={polishTitle}
                aria-label={`${t('outline.aiPolish')}: ${label}`}
                onClick={() => onPolishField(label, value)}
              />
            </div>
            <AutoGrowTextarea
              id={fieldId(key)}
              rows={2}
              textareaClassName="outline-pane-textarea"
              value={value}
              readOnly={outlineLocked}
              placeholder="—"
              onChange={(e) => onUpdate(phase.id, { [key]: e.target.value })}
            />
          </div>
        );
      })}
      <div
        className="outline-pane-field outline-pane-field--narrow"
        data-field="estimated_chapters"
      >
        <label className="outline-pane-label" htmlFor={fieldId('chapters')}>
          {t('outline.estimatedChapters')}
        </label>
        <Input
          id={fieldId('chapters')}
          type="number"
          min={0}
          step={1}
          value={phase.estimated_chapters === undefined ? '' : String(phase.estimated_chapters)}
          readOnly={outlineLocked}
          placeholder="—"
          onChange={(e) => {
            const raw = e.target.value;
            if (raw === '') {
              onUpdate(phase.id, { estimated_chapters: undefined });
              return;
            }
            const n = Math.max(0, Math.floor(Number(raw)));
            onUpdate(phase.id, { estimated_chapters: Number.isFinite(n) ? n : undefined });
          }}
        />
      </div>
      <div className="outline-pane-field" data-field="plot_mode">
        <label className="outline-pane-label" htmlFor={fieldId('plot_mode')}>
          {t('outlinePage.storyUnits.phasePlotModeLabel')}
        </label>
        <Select
          id={fieldId('plot_mode')}
          size="small"
          disabled={outlineLocked}
          data-testid="phase-plot-mode-select"
          aria-label={t('outlinePage.storyUnits.phasePlotModeLabel')}
          value={phase.plot_mode?.trim() ?? ''}
          onChange={(e) => onUpdate(phase.id, { plot_mode: e.target.value || undefined })}
        >
          <option value="">{t('outlinePage.storyUnits.plotModeUnset')}</option>
          {phase.plot_mode?.trim() &&
            !PLOT_MODE_VOCAB.some((entry) => entry.value === phase.plot_mode?.trim()) && (
              <option value={phase.plot_mode.trim()}>
                {t('outlinePage.storyUnits.customCurrentValueOption', {
                  value: phase.plot_mode.trim(),
                })}
              </option>
            )}
          {PLOT_MODE_VOCAB.map((entry) => (
            <option key={entry.value} value={entry.value}>
              {entry.value}
            </option>
          ))}
        </Select>
      </div>
      {/* Wave 8B: 可折叠「本卷舞台与换图三前兆」微锚点（0 地图且当前分卷无空间锚点/前兆数据时静默隐藏） */}
      {showSpatialSection && (
        <div className="outline-phase-spatial-block" data-testid="phase-pane-spatial-section">
          <div className="outline-phase-spatial-head">
            <span className="outline-phase-spatial-title">
              <LocationRegular aria-hidden="true" />
              <span>{t('outlinePage.spatial.phasePaneTitle')}</span>
            </span>
            <div className="outline-unit-route-actions">
              <Button
                size="small"
                appearance="subtle"
                icon={
                  <FluentIcon
                    name="chevronDown"
                    className={`outline-collapse-chevron-down${spatialExpanded ? ' is-open' : ''}`}
                  />
                }
                iconPosition="after"
                aria-expanded={spatialExpanded}
                aria-controls={spatialExpanded ? fieldId('spatial-body') : undefined}
                data-testid="phase-pane-spatial-toggle"
                onClick={() => setSpatialExpanded((prev) => !prev)}
              >
                {spatialExpanded
                  ? t('outlinePage.spatial.phasePaneCollapse')
                  : t('outlinePage.spatial.phasePaneExpand')}
              </Button>
              <Button
                size="small"
                appearance="subtle"
                icon={<MapRegular />}
                disabled={!projectPath}
                data-testid="phase-pane-open-atlas-btn"
                onClick={() => {
                  if (!projectPath) return;
                  focusWorldMap(
                    projectPath,
                    {
                      kind: 'phase-stage',
                      phaseId: phase.id,
                      ...(mapLocations.length > 0 ? { locationRefs: mapLocations } : {}),
                    },
                    {
                      returnOrigin: {
                        page: 'outline',
                        label: phase.title || phase.id,
                        contextId: phase.id,
                      },
                    },
                  );
                }}
              >
                {t('outlinePage.spatial.phasePaneOpenAtlasBtn')}
              </Button>
            </div>
          </div>
          <SpringCollapse
            open={spatialExpanded}
            id={fieldId('spatial-body')}
            className="outline-collapse-motion"
          >
            <div className="outline-phase-spatial-body" data-testid="phase-pane-spatial-body">
              <div className="outline-pane-field">
                <label className="outline-pane-label" htmlFor={fieldId('map_locations')}>
                  {t('outlinePage.spatial.phasePaneLocationsLabel')}
                </label>
                {mapLocations.length > 0 ? (
                  <div className="outline-story-unit-cast-chips">
                    {mapLocations.map((ref) => {
                      const info = resolveOutlineLocationInfo(ref, assetCards, atlasSnapshot);
                      return (
                        <span
                          key={ref}
                          className="outline-story-unit-cast-chip"
                          data-testid={`phase-pane-location-chip-${ref}`}
                        >
                          <span className="outline-story-unit-cast-chip__name">{info.label}</span>
                          {!outlineLocked && (
                            <Button
                              appearance="transparent"
                              size="small"
                              type="button"
                              className="outline-story-unit-cast-chip__remove"
                              aria-label={`${t('outlinePage.remove')}: ${info.label}`}
                              onClick={() => handleRemovePhaseLocation(ref)}
                            >
                              ×
                            </Button>
                          )}
                        </span>
                      );
                    })}
                  </div>
                ) : (
                  <span className="outline-story-unit-cast-empty">
                    {t('outlinePage.spatial.phasePaneLocationsEmpty')}
                  </span>
                )}
                {!outlineLocked && locationCards.length > 0 && (
                  <Select
                    id={fieldId('map_locations')}
                    size="small"
                    aria-label={t('outlinePage.spatial.phasePaneAddLocationPlaceholder')}
                    data-testid="phase-pane-add-location-select"
                    value=""
                    onChange={(e) => {
                      if (e.target.value) handleAddPhaseLocation(e.target.value);
                    }}
                  >
                    <option value="">
                      {t('outlinePage.spatial.phasePaneAddLocationPlaceholder')}
                    </option>
                    {locationCards
                      .filter((card) => !mapLocations.includes(card.id))
                      .map((card) => (
                        <option key={card.id} value={card.id}>
                          {card.name?.trim() || card.id}
                        </option>
                      ))}
                  </Select>
                )}
              </div>
              <div className="outline-pane-field">
                <label
                  className="outline-pane-label"
                  htmlFor={fieldId('protagonist_tier_identity')}
                >
                  {t('outlinePage.v3.protagonistTierLabel')}
                </label>
                <Input
                  id={fieldId('protagonist_tier_identity')}
                  size="small"
                  readOnly={outlineLocked}
                  data-testid="phase-pane-protagonist-tier"
                  value={phase.protagonist_tier_identity ?? ''}
                  placeholder={t('outlinePage.v3.protagonistTierPlaceholder')}
                  onChange={(e) =>
                    onUpdate(phase.id, {
                      protagonist_tier_identity: e.target.value || undefined,
                    })
                  }
                />
              </div>
              <div className="outline-pane-field">
                <label className="outline-pane-label" htmlFor={fieldId('map_transition_trigger')}>
                  {t('outlinePage.v3.mapTransitionTriggerLabel')}
                </label>
                <AutoGrowTextarea
                  id={fieldId('map_transition_trigger')}
                  size="small"
                  rows={2}
                  readOnly={outlineLocked}
                  textareaClassName="outline-pane-textarea"
                  data-testid="phase-pane-transition-trigger"
                  value={phase.map_transition_trigger ?? ''}
                  placeholder={t('outlinePage.v3.mapTransitionTriggerPlaceholder')}
                  onChange={(e) =>
                    onUpdate(phase.id, {
                      map_transition_trigger: e.target.value || undefined,
                    })
                  }
                />
              </div>
            </div>
          </SpringCollapse>
        </div>
      )}
      <PhaseBoxScriptBudgetSection
        scope="phase"
        budget={phase.boxScriptBudget}
        estimatedChapters={phase.estimated_chapters}
        sceneOptions={phaseSceneOptions}
        locked={outlineLocked}
        onChangeBudget={(next) => onUpdate(phase.id, { boxScriptBudget: next })}
        t={t}
      />
      <StoryUnitsSection
        phaseId={phase.id}
        units={storyUnits ?? phase.story_units ?? []}
        phaseLocationRefs={phase.map_location_refs}
        locked={outlineLocked}
        isSkeletonMode={isSkeletonMode}
        onChangeUnits={(nextUnits) => {
          if (onChangeStoryUnits) {
            onChangeStoryUnits(nextUnits);
          } else {
            onUpdate(phase.id, {
              story_units: nextUnits.length > 0 ? nextUnits : undefined,
            });
          }
        }}
        t={t}
      />
    </section>
  );

  const episodesTab = (
    // key = 阶段 id：切到别的阶段时旧表单卸载（卸载即冲刷挂起输入），新阶段从干净态开始。
    <PhaseEpisodes
      key={phase.id}
      phaseId={phase.id}
      phaseTitle={phase.title}
      episodes={episodes}
      storyUnits={storyUnits ?? phase.story_units ?? []}
      isSkeletonMode={isSkeletonMode}
      outlineLocked={outlineLocked}
      onChangeStoryUnits={(nextUnits) => {
        if (onChangeStoryUnits) {
          onChangeStoryUnits(nextUnits);
        } else {
          onUpdate(phase.id, {
            story_units: nextUnits.length > 0 ? nextUnits : undefined,
          });
        }
      }}
      closing={!open}
      aiDisabled={aiDisabled}
      episodesLocked={episodesLocked}
      t={t}
      {...episodeHandlers}
    />
  );

  const linksTab = (
    <>
      <section className="outline-pane-section" data-section="lines">
        <div className="outline-pane-section-head">
          <h3 className="outline-pane-section-title">{t('outlinePage.pane.linesTitle')}</h3>
          <span className="outline-ep-count">
            {t('outline.actualScenes', { count: sceneCount })}
          </span>
          <OutlineHint text={t('outlinePage.pane.linesHint')} />
        </div>
        {lines.length === 0 ? (
          <div className="outline-pane-empty-block">
            <p className="outline-pane-empty">{t('outlinePage.pane.noLines')}</p>
            <Button size="small" icon={<FluentIcon name="openInNew" />} onClick={onGoStructure}>
              {t('outlinePage.pane.goStructure')}
            </Button>
          </div>
        ) : (
          <ul className="outline-pane-lines">
            {lines.map((line) => (
              <li key={line.lineId} className="outline-pane-line" data-line-id={line.lineId}>
                <p className="outline-pane-line-head">
                  <span className="outline-pane-line-name">{line.lineName}</span>
                  <span className="outline-pane-muted">
                    {t('outlinePage.pane.lineSceneCount', { count: line.scenes.length })}
                  </span>
                </p>
                {line.scenes.length === 0 ? (
                  <p className="outline-pane-empty">{t('outlinePage.pane.noScenesOnLine')}</p>
                ) : (
                  <div className="outline-pane-scene-chips">
                    {line.scenes.map((scene) => (
                      <Button
                        key={scene.id}
                        className="outline-pane-scene"
                        appearance="subtle"
                        size="small"
                        data-scene-id={scene.id}
                        title={t('outline.tpAnchorChipTitle', { id: scene.title ?? scene.id })}
                        onClick={() => onJumpToScene(scene.id)}
                      >
                        {scene.title ?? scene.id}
                      </Button>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="outline-pane-section" data-section="turning-points">
        <div className="outline-pane-section-head">
          <h3 className="outline-pane-section-title">{t('outlinePage.pane.turningPointsTitle')}</h3>
          <OutlineHint text={t('outlinePage.pane.turningPointsHint')} />
        </div>
        {relatedTurningPoints.length === 0 ? (
          <p className="outline-pane-empty">{t('outlinePage.pane.noTurningPoints')}</p>
        ) : (
          <ul className="outline-pane-tp-list">
            {relatedTurningPoints.map((i) => {
              const tp = turningPoints[i];
              const anchor = turningPointAnchors[i];
              if (!tp || !anchor) return null;
              return (
                <li key={i} className="outline-pane-tp" data-tp-index={i}>
                  <span className="outline-pane-tp-label">
                    {tp.label || t('outlinePage.untitled')}
                  </span>
                  <span className="outline-pane-muted">{t(TURNING_POINT_TYPE_KEYS[tp.type])}</span>
                  <Button
                    className="outline-tp-anchor-chip"
                    appearance="subtle"
                    size="small"
                    icon={<FluentIcon name="openInNew" />}
                    title={t('outline.tpAnchorChipTitle', { id: anchor.id })}
                    onClick={() => onJumpToScene(anchor.id)}
                  >
                    {anchor.title ?? anchor.id}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </>
  );

  const tabs = PHASE_DETAIL_TABS.map((value) => ({
    value,
    label: t(`outlinePage.pane.tabs.${value}`),
  }));
  const tabContent: Record<PhaseDetailTab, ReactNode> = {
    summary: summaryTab,
    episodes: episodesTab,
    links: linksTab,
  };

  return (
    <DetailPane<PhaseDetailTab>
      className="outline-phase-pane"
      data-phase-detail="pane"
      data-phase-pane-id={phase.id}
      open={open}
      onExited={onExited}
      onClose={onClose}
      label={t('outlinePage.pane.label')}
      closeLabel={t('outlinePage.pane.close')}
      resizeLabel={t('outlinePage.pane.resize')}
      width={width}
      onResize={phaseDetailPaneStore.resizeBy}
      isBlankTarget={isOutlineBlankTarget}
      meta={identity}
      tabs={tabs}
      selectedTab={tab}
      onTabSelect={phaseDetailPaneStore.setTab}
      tabsLabel={t('outlinePage.pane.tabsLabel')}
      title={
        <Input
          ref={titleRef}
          className="closure-detail-pane__title-input outline-phase-pane__title"
          appearance="filled-lighter"
          input={{ className: 'outline-phase-title-input' }}
          value={phase.title ?? ''}
          readOnly={outlineLocked}
          placeholder={t('outline.phaseTitle')}
          aria-label={t('outline.phaseTitle')}
          onChange={(e) => onUpdate(phase.id, { title: e.target.value })}
        />
      }
      actions={
        <Menu positioning="below-end">
          <MenuTrigger disableButtonEnhancement>
            <PanelHeaderAction
              {...restoreFocusTarget}
              icon={<FluentIcon name="more" />}
              label={t('outlinePage.pane.more')}
              data-action="more"
            />
          </MenuTrigger>
          <MenuPopover>
            <MenuList>
              <MenuItem
                icon={<FluentIcon name="chevronUp" />}
                disabled={outlineLocked || prevTitle === null || index < 0}
                onClick={() => onMoveTo(index, index - 1)}
              >
                {prevTitle === null
                  ? t('outline.moveAtTop')
                  : prevTitle === ''
                    ? t('outline.moveUpOne')
                    : t('outline.moveAbove', { target: prevTitle })}
              </MenuItem>
              <MenuItem
                icon={<FluentIcon name="chevronDown" />}
                disabled={outlineLocked || nextTitle === null || index < 0}
                onClick={() => onMoveTo(index, index + 1)}
              >
                {nextTitle === null
                  ? t('outline.moveAtEnd')
                  : nextTitle === ''
                    ? t('outline.moveDownOne')
                    : t('outline.moveBelow', { target: nextTitle })}
              </MenuItem>
              <MenuDivider />
              {projectPath && (
                <MenuItem
                  icon={<FluentIcon name="shield" />}
                  className="closure-menu-item--danger"
                  data-action="safe-delete-phase"
                  disabled={outlineLocked || index < 0}
                  onClick={() => {
                    ensureSafeDeletePortalMounted();
                    useSafeDeleteStore.getState().openSafeDelete({
                      projectPath,
                      target: {
                        kind: 'volume',
                        id: phase.id,
                        label: phase.title || phase.id,
                      },
                      onCompleted: () => {
                        if (
                          useOutlineViewStore.getState().outlineView.selectedPhaseId === phase.id
                        ) {
                          useOutlineViewStore.getState().selectOutlinePhase(null);
                        }
                      },
                    });
                  }}
                >
                  {t('overviewSetup.safeDelete_phaseSafeDeleteMenu')}
                </MenuItem>
              )}
            </MenuList>
          </MenuPopover>
        </Menu>
      }
    >
      {tabContent[tab]}
    </DetailPane>
  );
}
