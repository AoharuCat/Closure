import type { ReactNode } from 'react';
import {
  Button,
  Field,
  FluentIcon,
  Input,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Select,
  Tab,
  TabList,
  ToggleButton,
  Tooltip,
} from '../../shared/components/fluent';
import { StatusIndicator } from '../../shared/components/feedback';
import type { GraphCommandController } from './domain/types';
import { GraphHistoryPopover } from './GraphRecovery';
import { tOr, type GraphTranslator } from './uiTypes';

export type GraphStageViewMode = 'graph' | 'table';

export interface CharacterGraphTopBarProps {
  title: string;
  viewMode: GraphStageViewMode;
  onViewModeChange: (mode: GraphStageViewMode) => void;
  lensControl?: ReactNode;
  contextControls?: ReactNode;
  focusControl?: ReactNode;
  timelineOpen: boolean;
  hasTimelineControl: boolean;
  onToggleTimeline: () => void;
  timelineBar?: ReactNode;
  search: string;
  searchDisabled: boolean;
  onSearchChange: (value: string) => void;
  canAddRelationship: boolean;
  addDisabled: boolean;
  addLabel: string;
  onAddRelationship: () => void;
  canUndo: boolean;
  undoDisabled: boolean;
  onUndo: () => void;
  canSaveView: boolean;
  saveViewDisabled: boolean;
  onSaveView: () => void;
  saveFlashState: 'idle' | 'saving' | 'saved' | 'dirty';
  refreshDisabled: boolean;
  onRefresh: () => void;
  exportDisabled: boolean;
  onExportJson: () => void;
  posterDisabled: boolean;
  posterExporting: boolean;
  onExportPoster: () => void;
  commands?: GraphCommandController;
  projectId: string;
  headerExtraEnd?: ReactNode;
  t: GraphTranslator;
}

export function CharacterGraphTopBar(props: CharacterGraphTopBarProps) {
  const { t } = props;
  return (
    <div className="char-graph-chrome">
      <header className="char-graph-topbar" aria-label={props.title}>
        <div className="char-graph-topbar__primary">
          <h1 className="char-graph-topbar__title">{props.title}</h1>
          {props.lensControl}
        </div>

        <div className="char-graph-topbar__filters">
          {props.contextControls}
          {props.focusControl}
          {props.hasTimelineControl && (
            <ToggleButton
              size="small"
              appearance="subtle"
              className="char-graph-timeline-toggle"
              icon={<FluentIcon name="history" />}
              checked={props.timelineOpen}
              data-cg-timeline-toggle="true"
              onClick={props.onToggleTimeline}
            >
              {tOr(t, 'v2.timelineToggle', '按章时间轴')}
            </ToggleButton>
          )}
          <Input
            className="char-graph-topbar__search"
            size="small"
            contentBefore={<FluentIcon name="search" />}
            value={props.search}
            maxLength={2048}
            disabled={props.searchDisabled}
            aria-label={t('search')}
            placeholder={tOr(t, 'v2.searchPlaceholder', '搜索人物或关系…')}
            onChange={(_, data) => props.onSearchChange(data.value.slice(0, 2048))}
          />
        </div>

        <div className="char-graph-topbar__right">
          {props.saveFlashState === 'saving' && (
            <StatusIndicator status="running" label={t('saving')} className="char-graph-save-dot" />
          )}
          {props.saveFlashState === 'saved' && (
            <StatusIndicator
              status="success"
              label={tOr(t, 'v2.savedDot', '已保存')}
              className="char-graph-save-dot"
            />
          )}
          {props.saveFlashState === 'dirty' && (
            <span className="char-graph-dirty-sr">{t('layoutDirty')}</span>
          )}

          <TabList
            className="char-graph-view-tabs"
            size="small"
            selectedValue={props.viewMode}
            onTabSelect={(_, data) => props.onViewModeChange(data.value as GraphStageViewMode)}
          >
            <Tab value="graph">{t('graph')}</Tab>
            <Tab value="table">{tOr(t, 'v2.tableView', '表格')}</Tab>
          </TabList>

          {props.canAddRelationship && (
            <Button
              size="small"
              appearance="primary"
              icon={<FluentIcon name="add" />}
              disabled={props.addDisabled}
              onClick={props.onAddRelationship}
            >
              {props.addLabel}
            </Button>
          )}

          {props.commands && (
            <GraphHistoryPopover commands={props.commands} projectId={props.projectId} t={t} />
          )}

          {props.headerExtraEnd}

          <Menu positioning="below-end">
            <Tooltip label={t('export')}>
              <MenuTrigger disableButtonEnhancement>
                <Button
                  size="small"
                  appearance="subtle"
                  className="char-graph-export-btn"
                  icon={<FluentIcon name="download" />}
                  aria-label={t('export')}
                  data-cg-export-menu="true"
                >
                  <span className="char-graph-export-btn__label">{t('export')}</span>
                </Button>
              </MenuTrigger>
            </Tooltip>
            <MenuPopover>
              <MenuList>
                <MenuItem
                  icon={<FluentIcon name="download" />}
                  disabled={props.exportDisabled}
                  onClick={props.onExportJson}
                >
                  {tOr(t, 'v2.exportJson', '导出关系数据 (JSON)')}
                </MenuItem>
                <MenuItem
                  icon={<FluentIcon name="image" />}
                  disabled={props.posterDisabled || props.posterExporting}
                  data-testid="export-character-poster-btn"
                  onClick={props.onExportPoster}
                >
                  {props.posterExporting ? t('poster.exportingBtn') : t('poster.exportBtn')}
                </MenuItem>
              </MenuList>
            </MenuPopover>
          </Menu>

          <Menu positioning="below-end">
            <Tooltip label={t('moreActions')}>
              <MenuTrigger disableButtonEnhancement>
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<FluentIcon name="more" />}
                  aria-label={t('moreActions')}
                />
              </MenuTrigger>
            </Tooltip>
            <MenuPopover>
              <MenuList>
                {props.canUndo && (
                  <MenuItem
                    icon={<FluentIcon name="undo" />}
                    disabled={props.undoDisabled}
                    onClick={props.onUndo}
                  >
                    {t('undo')}
                  </MenuItem>
                )}
                {props.canSaveView && (
                  <MenuItem
                    icon={<FluentIcon name="save" />}
                    disabled={props.saveViewDisabled}
                    onClick={props.onSaveView}
                  >
                    {t('layoutSave')}
                  </MenuItem>
                )}
                <MenuItem
                  icon={<FluentIcon name="refresh" />}
                  disabled={props.refreshDisabled}
                  onClick={props.onRefresh}
                >
                  {t('refresh')}
                </MenuItem>
              </MenuList>
            </MenuPopover>
          </Menu>
        </div>
      </header>

      {props.timelineOpen && props.timelineBar && (
        <div className="char-graph-timeline-strip" data-cg-timeline-strip="true">
          {props.timelineBar}
        </div>
      )}
    </div>
  );
}

export interface CharacterGraphFocusSelectProps {
  className?: string;
  ariaLabel?: string;
  value: string;
  disabled: boolean;
  chooseLabel: string;
  fallbackLabel?: string;
  fallbackValue?: string;
  characters: readonly { nodeId: string; cardId: string; label: string }[];
  onChange: (value: string) => void;
}

export function CharacterGraphFocusSelect(props: CharacterGraphFocusSelectProps) {
  return (
    <Select
      className={props.className}
      size="small"
      aria-label={props.ariaLabel}
      value={props.value}
      disabled={props.disabled}
      onChange={(_, data) => props.onChange(data.value)}
    >
      <option value="">{props.chooseLabel}</option>
      {props.fallbackValue && props.fallbackLabel && (
        <option value={props.fallbackValue}>{props.fallbackLabel}</option>
      )}
      {props.characters.map((item) => (
        <option key={item.nodeId} value={item.cardId}>
          {item.label}
        </option>
      ))}
    </Select>
  );
}

export interface CharacterGraphLegacyControlsProps {
  mode: 'authored' | 'history' | 'belief';
  horizonRef: string;
  storyTimeRef: string;
  povRef: string;
  horizons: readonly { value: string; label: string }[];
  times: readonly { value: string; label: string }[];
  viewpoints: readonly { value: string; label: string }[];
  disabled: boolean;
  onChange: (patch: {
    mode?: 'authored' | 'history' | 'belief';
    horizonRef?: string;
    storyTimeRef?: string;
    povRef?: string;
  }) => void;
  focusSelectProps: CharacterGraphFocusSelectProps;
  t: GraphTranslator;
}

export function CharacterGraphLegacyControls(props: CharacterGraphLegacyControlsProps) {
  const { t } = props;
  const renderRefSelect = (
    key: 'horizonRef' | 'storyTimeRef' | 'povRef',
    label: string,
    choices: readonly { value: string; label: string }[],
  ) => (
    <Field className="closure-character-graph__field" size="small" label={t(label)}>
      <Select
        size="small"
        value={props[key]}
        disabled={props.disabled}
        onChange={(_, data) => {
          if (choices.some((o) => o.value === data.value)) props.onChange({ [key]: data.value });
        }}
      >
        {!choices.some((o) => o.value === props[key]) && (
          <option value={props[key]}>{t('unknown')}</option>
        )}
        {choices.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </Select>
    </Field>
  );
  return (
    <div className="char-graph-legacy-controls">
      <Field className="closure-character-graph__field" size="small" label={t('mode')}>
        <Select
          size="small"
          value={props.mode}
          disabled={props.disabled}
          onChange={(_, data) => {
            if (data.value === 'authored' || data.value === 'history' || data.value === 'belief')
              props.onChange({ mode: data.value });
          }}
        >
          {(['authored', 'history', 'belief'] as const).map((m) => (
            <option key={m} value={m}>
              {t(`modes.${m}`)}
            </option>
          ))}
        </Select>
      </Field>
      {renderRefSelect('horizonRef', 'horizon', props.horizons)}
      {renderRefSelect('storyTimeRef', 'time', props.times)}
      {renderRefSelect('povRef', 'viewpoint', props.viewpoints)}
      <Field className="closure-character-graph__field" size="small" label={t('focus')}>
        <CharacterGraphFocusSelect {...props.focusSelectProps} />
      </Field>
    </div>
  );
}
