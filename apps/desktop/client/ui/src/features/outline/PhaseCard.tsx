import { useMemo, type DragEvent } from 'react';
import { LocationRegular } from '@fluentui/react-icons';
import type { z } from 'zod';
import type { outlinePhaseSchema, EpisodeOutline } from '@closure/shared-contracts';
import { useAppStore } from '../../shared/store/appStore';
import { useAtlasEcosystemStore } from '../../shared/store/atlasEcosystemStore';
import { OutlineFluentIcon } from '../editor/fluentOutlineIcons';
import { RowMoveMenu } from '../editor/RowMoveMenu';
import { episodeStatusCounts } from '../editor/outlinePanelModel';
import { resolveOutlineLocationInfo, type OutlineAssetCardLite } from './StoryUnitsSection';
import { Button } from '../../shared/components/fluent';

type OutlinePhase = z.infer<typeof outlinePhaseSchema>;
type Translate = (key: string, vars?: Record<string, string | number>) => string;

const STATUS_ORDER = ['planned', 'drafted', 'revised', 'locked'] as const;
const STATUS_LABEL_KEYS = {
  planned: 'outline.episodeStatusPlanned',
  drafted: 'outline.episodeStatusDrafted',
  revised: 'outline.episodeStatusRevised',
  locked: 'outline.episodeStatusLocked',
} as const;

/**
 * W11c（design §16.6）：阶段概览卡。序号 + 标题 + 目标一句（2 行截断）+「预估 N 章 · 实际 N 场」
 * + 集纲状态汇总；卡头常显拖拽把手与「⋯」（上移 / 下移 / 删除）。点卡片 = 选中并打开详情栏，
 * 选中卡有强调描边（只改 box-shadow，不动布局）。
 *
 * 卡内没有输入框（编辑都在详情栏），整卡 `draggable` 不再与文本选择打架。根元素保留
 * `id=outline-anchor-phase-{id}`（OutlineFocusTarget 定位）与 `.outline-phase` 测试锚。
 */
export function PhaseCard({
  phase,
  index,
  selected,
  sceneCount,
  episodes,
  pulse,
  locked,
  onSelect,
  onRemove,
  onDragStart,
  onDragOver,
  onDragEnd,
  moveMenu,
  t,
}: {
  phase: OutlinePhase;
  index: number;
  selected: boolean;
  sceneCount: number;
  episodes: EpisodeOutline[];
  pulse: boolean;
  /** 大纲字段锁定：不可拖、不可移动 / 删除（只读）。 */
  locked: boolean;
  onSelect: (id: string) => void;
  onRemove: (phase: OutlinePhase) => void;
  onDragStart: (e: DragEvent) => void;
  onDragOver: (e: DragEvent) => void;
  onDragEnd: () => void;
  moveMenu: {
    prevTitle: string | null;
    nextTitle: string | null;
    onMoveTo: (target: number) => void;
  };
  t: Translate;
}) {
  const assetCards = useAppStore(
    (s) => s.creativeFields.asset_cards as ReadonlyArray<OutlineAssetCardLite> | undefined,
  );
  const atlasSnapshot = useAtlasEcosystemStore((s) => s.atlasSnapshot);

  const locationLabels = useMemo(() => {
    const rawRefs: string[] = [];
    for (const r of phase.map_location_refs ?? []) rawRefs.push(r);
    if (phase.spatial_anchor?.primaryRegionObjectId) {
      rawRefs.push(phase.spatial_anchor.primaryRegionObjectId);
    }
    for (const unit of phase.story_units ?? []) {
      const traj = unit.spatial_trajectory;
      if (traj?.originObjectId) rawRefs.push(traj.originObjectId);
      for (const wp of traj?.waypointObjectIds ?? []) rawRefs.push(wp);
      if (traj?.destinationObjectId) rawRefs.push(traj.destinationObjectId);
    }
    const labels: string[] = [];
    const seen = new Set<string>();
    for (const ref of rawRefs) {
      const trimmed = ref.trim();
      if (!trimmed) continue;
      const label = resolveOutlineLocationInfo(trimmed, assetCards, atlasSnapshot).label;
      if (!seen.has(label)) {
        seen.add(label);
        labels.push(label);
      }
    }
    return labels;
  }, [phase.map_location_refs, phase.spatial_anchor, phase.story_units, assetCards, atlasSnapshot]);

  const title = phase.title?.trim() ? phase.title : t('outlinePage.untitled');
  const goal = phase.goal?.trim() ?? '';
  const chapters = phase.estimated_chapters ?? 0;
  const counts = episodeStatusCounts(episodes);

  return (
    <div
      id={`outline-anchor-phase-${phase.id}`}
      className={[
        'outline-phase',
        'closure-card',
        selected && 'is-selected',
        pulse && 'outline-pulse closure-outline-pulse',
      ]
        .filter(Boolean)
        .join(' ')}
      data-phase-id={phase.id}
      role="listitem"
      tabIndex={0}
      draggable={!locked}
      onDragStart={locked ? undefined : onDragStart}
      onDragOver={onDragOver}
      onDragEnd={onDragEnd}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect(phase.id);
        }
      }}
      onClick={(e) => {
        // 「⋯」菜单项在 portal 里，React 合成事件仍会沿组件树冒泡到这里——只认 DOM 上落在
        // 卡片内的点击，否则点「上移 / 删除」会顺带选中并打开这张卡。
        if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
        onSelect(phase.id);
      }}
    >
      <div className="outline-phase-head">
        {!locked && (
          <span className="outline-drag-handle" aria-hidden="true">
            <OutlineFluentIcon name="dragHandle" />
          </span>
        )}
        <span className="outline-phase-index" aria-hidden="true">
          {index + 1}
        </span>
        {/* 键盘入口：卡片本身不是按钮（卡内还有「⋯」），选中走这个原生按钮——点击冒泡到卡片 onClick。 */}
        <Button
          appearance="transparent"
          size="small"
          type="button"
          className="outline-phase-select"
          aria-current={selected ? 'true' : undefined}
        >
          <span className="outline-phase-title" title={title}>
            {title}
          </span>
        </Button>
        <RowMoveMenu
          index={index}
          ariaLabel={t('outlinePage.rowActionsAria', { title })}
          prevText={moveMenu.prevTitle}
          nextText={moveMenu.nextTitle}
          onMoveTo={moveMenu.onMoveTo}
          onRemove={() => onRemove(phase)}
          removeLabel={t('outline.removePhase')}
          disabled={locked}
          t={t}
        />
      </div>
      <p className={`outline-phase-goal${goal ? '' : ' is-empty'}`} title={goal || undefined}>
        {goal || t('outlinePage.goalEmpty')}
      </p>
      <p className="outline-phase-meta">
        {chapters > 0 && (
          <span className="outline-phase-chapters">
            {t('outlinePage.estimatedChapters', { count: chapters })}
          </span>
        )}
        <span className="outline-phase-scenes">
          {t('outline.actualScenes', { count: sceneCount })}
        </span>
        {(phase.story_units?.length ?? 0) > 0 && (
          <span className="outline-phase-units" data-testid={`phase-card-units-${phase.id}`}>
            {t('outlinePage.storyUnits.unitCountBadge', { count: phase.story_units!.length })}
          </span>
        )}
        {phase.plot_mode && <span className="outline-phase-plot-mode">{phase.plot_mode}</span>}
        {locationLabels.length > 0 && (
          <span
            className="outline-phase-locations-pill"
            data-testid={`phase-card-locations-${phase.id}`}
            title={locationLabels.join(' · ')}
          >
            <LocationRegular aria-hidden="true" />
            <span>
              {locationLabels.length === 1
                ? t('outlinePage.spatial.phaseCardLocationsSingle', { name: locationLabels[0] })
                : t('outlinePage.spatial.phaseCardLocationsMulti', {
                    first: locationLabels[0],
                    count: locationLabels.length,
                  })}
            </span>
          </span>
        )}
      </p>
      <p className="outline-phase-ep-summary">
        {episodes.length === 0 ? (
          <span className="outline-phase-ep-count">{t('outlinePage.noEpisodes')}</span>
        ) : (
          <>
            <span className="outline-phase-ep-count">
              {t('outlinePage.episodesSummary', { count: episodes.length })}
            </span>
            {STATUS_ORDER.filter((s) => counts[s] > 0).map((s) => (
              <span key={s} className="outline-phase-ep-status" data-status={s}>
                {t('outlinePage.statusCount', { label: t(STATUS_LABEL_KEYS[s]), count: counts[s] })}
              </span>
            ))}
          </>
        )}
      </p>
    </div>
  );
}
