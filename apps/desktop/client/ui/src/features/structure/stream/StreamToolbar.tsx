import { memo } from 'react';
import {
  Badge,
  Button,
  Checkbox,
  FluentIcon,
  Input,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Select,
  ToggleButton,
} from '../../../shared/components/fluent';
import type { StreamFilterState, StreamViewMode } from '../../../shared/store/structureStore';
import type { StreamModel } from './streamModel';

export type StreamToolbarProps = {
  model: StreamModel;
  streamViewMode: StreamViewMode;
  activeVolumeId: string | null;
  filters: StreamFilterState;
  pendingCount: number;
  showValidation: boolean;
  showEmotion: boolean;
  showPacing: boolean;
  showSpatial: boolean;
  showUndercurrent: boolean;
  onChangeViewMode: (mode: StreamViewMode) => void;
  onSelectVolume: (volumeId: string | null) => void;
  onJumpToWrittenAnchor: () => void;
  onUpdateFilters: (patch: Partial<StreamFilterState>) => void;
  onResetFilters: () => void;
  onToggleLineHidden: (lineId: string) => void;
  onToggleOverlay: (key: 'validation' | 'emotion' | 'pacing' | 'spatial' | 'undercurrent') => void;
  onOpenPendingTray: () => void;
  tOr: (key: string, fallback: string, vars?: Record<string, string | number>) => string;
};

export const StreamToolbar = memo(function StreamToolbar({
  model,
  streamViewMode,
  activeVolumeId,
  filters,
  pendingCount,
  showValidation,
  showEmotion,
  showPacing,
  showSpatial,
  showUndercurrent,
  onChangeViewMode,
  onSelectVolume,
  onJumpToWrittenAnchor,
  onUpdateFilters,
  onResetFilters,
  onToggleLineHidden,
  onToggleOverlay,
  onOpenPendingTray,
  tOr,
}: StreamToolbarProps) {
  const activeFilterCount =
    (filters.characterId ? 1 : 0) +
    (filters.locationId ? 1 : 0) +
    (filters.promiseId ? 1 : 0) +
    (filters.obsession ? 1 : 0) +
    (filters.infoGap ? 1 : 0);

  const activeLensCount =
    (showValidation ? 1 : 0) +
    (showEmotion ? 1 : 0) +
    (showPacing ? 1 : 0) +
    (showSpatial ? 1 : 0) +
    (showUndercurrent ? 1 : 0) +
    model.hiddenLines.length;

  return (
    <div className="stream-subbar" data-testid="stream-subbar">
      {/* Sub-view switcher: Multi-Track Score vs Birds-Eye Ribbon */}
      <div
        className="stream-subbar__seg"
        role="group"
        aria-label={tOr('structure.v3.streamSubMode', '叙事流视图')}
      >
        <ToggleButton
          size="small"
          appearance="subtle"
          checked={streamViewMode === 'tracks'}
          data-stream-mode="tracks"
          onClick={() => onChangeViewMode('tracks')}
        >
          {tOr('structure.v3.modeTracks', '多轨乐谱')}
        </ToggleButton>
        <ToggleButton
          size="small"
          appearance="subtle"
          checked={streamViewMode === 'ribbon'}
          data-stream-mode="ribbon"
          onClick={() => onChangeViewMode('ribbon')}
        >
          {tOr('structure.v3.modeRibbon', '鸟瞰色带')}
        </ToggleButton>
      </div>

      {/* Volume Quick Tabs (always renders unfiltered allVolumes) */}
      {model.allVolumes.length > 0 && (
        <Select
          size="small"
          className="stream-subbar__volume-select"
          aria-label={tOr('structure.v3.volumeFilter', '分卷范围')}
          value={activeVolumeId ?? ''}
          onChange={(e) => onSelectVolume(e.target.value || null)}
        >
          <option value="">{tOr('structure.v3.allVolumes', '全部卷')}</option>
          {model.allVolumes.map((v) => (
            <option key={v.id} value={v.id}>
              {v.title}
            </option>
          ))}
        </Select>
      )}

      {/* Persistent Written Progress Anchor */}
      {model.writtenChapterIndex !== null && (
        <Button
          size="small"
          appearance="subtle"
          className="stream-subbar__btn"
          icon={<FluentIcon name="pin" width={12} height={12} />}
          data-action="stream-jump-written"
          onClick={onJumpToWrittenAnchor}
        >
          {tOr('structure.v3.writtenAnchor', '写至第 {n} 章', {
            n: model.writtenChapterIndex + 1,
          })}
        </Button>
      )}

      <span className="stream-subbar__spacer" />

      {/* Quick Search */}
      <Input
        size="small"
        className="stream-subbar__search"
        contentBefore={<FluentIcon name="search" width={12} height={12} />}
        value={filters.query}
        placeholder={tOr('structure.v3.searchPlaceholder', '搜场次…')}
        aria-label={tOr('structure.v3.searchPlaceholder', '搜场次…')}
        onChange={(_, data) => onUpdateFilters({ query: data.value })}
      />

      {/* Entity Quick Filters Popover */}
      <Popover positioning="below-end">
        <PopoverTrigger disableButtonEnhancement>
          <Button
            size="small"
            appearance={activeFilterCount > 0 ? 'secondary' : 'subtle'}
            className="stream-subbar__btn"
            icon={<FluentIcon name="settings" width={12} height={12} />}
            data-action="stream-entity-filter"
          >
            {tOr('structure.v3.filterBtn', '筛选')}
            {activeFilterCount > 0 && (
              <Badge size="small" appearance="filled" color="brand" className="stream-badge-xs">
                {activeFilterCount}
              </Badge>
            )}
          </Button>
        </PopoverTrigger>
        <PopoverSurface>
          <div className="stream-filter-popover">
            <Select
              size="small"
              aria-label={tOr('structure.v3.filterCharacter', '按角色')}
              value={filters.characterId}
              onChange={(e) => onUpdateFilters({ characterId: e.target.value })}
            >
              <option value="">{tOr('structure.v3.allCharacters', '全部角色')}</option>
              {model.filterOptions.characters.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
            <Select
              size="small"
              aria-label={tOr('structure.v3.filterLocation', '按地点')}
              value={filters.locationId}
              onChange={(e) => onUpdateFilters({ locationId: e.target.value })}
            >
              <option value="">{tOr('structure.v3.allLocations', '全部地点')}</option>
              {model.filterOptions.locations.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </Select>
            <Select
              size="small"
              aria-label={tOr('structure.v3.filterPromise', '按伏笔')}
              value={filters.promiseId}
              onChange={(e) => onUpdateFilters({ promiseId: e.target.value })}
            >
              <option value="">{tOr('structure.v3.allPromises', '全部伏笔')}</option>
              {model.filterOptions.promises.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </Select>
            <Select
              size="small"
              aria-label={tOr('structure.v3.filterObsession', '按执念热力')}
              value={filters.obsession}
              onChange={(e) => onUpdateFilters({ obsession: e.target.value })}
            >
              <option value="">{tOr('structure.v3.allObsessions', '全部热力')}</option>
              <option value="obsessed">{tOr('structure.v3.pulseObsessed', '倾注执念')}</option>
              <option value="fond">{tOr('structure.v3.pulseFond', '顺手偏爱')}</option>
              <option value="craft">{tOr('structure.v3.pulseCraft', '主干')}</option>
              <option value="skip">{tOr('structure.v3.pulseSkip', '略过过门')}</option>
            </Select>
            <Select
              size="small"
              aria-label={tOr('structure.v3.filterInfoGap', '按信息差')}
              value={filters.infoGap}
              onChange={(e) => onUpdateFilters({ infoGap: e.target.value })}
            >
              <option value="">{tOr('structure.v3.allInfoGaps', '全部信息差')}</option>
              <option value="has_gap">{tOr('structure.v3.onlyInfoGaps', '仅看含信息差')}</option>
            </Select>
            {activeFilterCount > 0 && (
              <Button size="small" appearance="subtle" onClick={onResetFilters}>
                {tOr('structure.v3.resetFilters', '清空筛选')}
              </Button>
            )}
          </div>
        </PopoverSurface>
      </Popover>

      {/* Analysis Lens & Plotline Visibility Popover */}
      <Popover positioning="below-end">
        <PopoverTrigger disableButtonEnhancement>
          <Button
            size="small"
            appearance={activeLensCount > 0 ? 'secondary' : 'subtle'}
            className="stream-subbar__btn"
            icon={<FluentIcon name="eye" width={12} height={12} />}
            data-action="stream-lens-menu"
          >
            {tOr('structure.v3.lensBtn', '分析透镜')}
            {activeLensCount > 0 && (
              <Badge size="small" appearance="filled" color="brand" className="stream-badge-xs">
                {activeLensCount}
              </Badge>
            )}
          </Button>
        </PopoverTrigger>
        <PopoverSurface>
          <div className="stream-filter-popover">
            <Checkbox
              label={tOr('structure.v3.lensValidation', '结构校验')}
              checked={showValidation}
              onChange={() => onToggleOverlay('validation')}
            />
            <Checkbox
              label={tOr('structure.v3.lensEmotion', '双极情绪节律轨')}
              checked={showEmotion}
              onChange={() => onToggleOverlay('emotion')}
            />
            <Checkbox
              label={tOr('structure.v3.lensPacing', '节奏热力')}
              checked={showPacing}
              onChange={() => onToggleOverlay('pacing')}
            />
            <Checkbox
              label={tOr('structure.v3.lensSpatial', '空间连续性（图册）')}
              checked={showSpatial}
              onChange={() => onToggleOverlay('spatial')}
            />
            <Checkbox
              label={tOr('structure.v3.lensUndercurrent', '暗流碰撞（WorldSim）')}
              checked={showUndercurrent}
              onChange={() => onToggleOverlay('undercurrent')}
            />
            {model.allLines.length > 0 && (
              <>
                <span className="stream-gutter-hdr__meta">
                  {tOr('structure.v3.visibleLinesLabel', '显示剧情线')}
                </span>
                {model.allLines.map((line) => (
                  <Checkbox
                    key={line.id}
                    label={line.name}
                    checked={!filters.hiddenLineIds.includes(line.id)}
                    onChange={() => onToggleLineHidden(line.id)}
                  />
                ))}
              </>
            )}
          </div>
        </PopoverSurface>
      </Popover>

      {/* Pending Staging Tray Button */}
      <Button
        size="small"
        appearance={pendingCount > 0 ? 'secondary' : 'subtle'}
        className="stream-subbar__btn"
        icon={<FluentIcon name="archive" width={12} height={12} />}
        data-action="stream-pending-tray"
        onClick={onOpenPendingTray}
      >
        {tOr('structure.v3.pendingTrayBtn', '待编排 ({n})', { n: pendingCount })}
      </Button>
    </div>
  );
});
