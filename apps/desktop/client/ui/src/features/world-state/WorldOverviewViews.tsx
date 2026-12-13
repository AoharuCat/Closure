import { type ReactNode, useId, useMemo, useRef } from 'react';
import type { WorldAnchorRow, WorldOverview, WorldSubjectRow } from '@closure/shared-contracts';
import { Button, FluentIcon, Tooltip } from '../../shared/components/fluent';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelLoading,
  PanelRow,
} from '../../shared/components/panel';
import { WORLD_AXES } from '../../shared/store/worldStateSlice';
import { useVirtualWindow } from '../../shared/components/VirtualList';
import {
  AxisDots,
  L1_ANCHOR_ROW_EST,
  SUBJECT_GROUP_HEAD_EST,
  SUBJECT_ROW_EST,
  WorldErrorStrip,
} from './worldParts';
import {
  axisLabel,
  subjectDisplayName,
  timePointLabel,
  type SubjectGroup,
  type Translate,
} from './worldLabels';

/**
 * 「时点」/「主体」两个分段的总览列表（W11d，task 09-29 design §16.7）。
 *
 * 两段各自一个全高滚动区（PanelBody），窗口化按 listRef 量出的列表起点计算（活跃主体条 /
 * 刷新失败细条在列表之上随内容滚动）。去掉旧形态常驻 34% 的「主体选择区」——主体列表
 * 现在是独立分段、整栏全高。行统一 PanelRow（选中 = 左侧指示条）：时点行选中 = 上次进入的
 * 时点（viewT），主体行选中 = 上次查看的主体（selectedSubjectId）——返回列表时一眼看到
 * 「刚才在哪」。
 */

/** 无匹配提示（两段共用；data-world-no-match / data-world-clear-search 是自动化锚）。 */
function WorldNoMatch({ text, onClear, t }: { text: string; onClear?: () => void; t: Translate }) {
  return (
    <div className="world-no-match" data-world-no-match>
      <span>{text}</span>
      {onClear && (
        <Button size="small" data-world-clear-search onClick={onClear}>
          {t('worldState.clearSearch')}
        </Button>
      )}
    </div>
  );
}

// ── 「时点」分段（L1 世界总览）──

export function WorldTimeList(props: {
  overview: WorldOverview | null;
  loading: boolean;
  error: string | null;
  /** 已按搜索词过滤的锚点（降序 = 现在在上）。 */
  anchors: readonly WorldAnchorRow[];
  search: string;
  activeSubjects: readonly WorldSubjectRow[];
  freshT: number | null;
  selectedT: number | null;
  onEnterSlice: (t: number) => void;
  onEnterSubject: (subjectId: string) => void;
  onRetry: () => void;
  onClearSearch: () => void;
  t: Translate;
  /** tabpanel 关联（分段 tab 的 aria-controls 指向）。 */
  panelId: string;
  labelledBy: string;
  emptyActions?: ReactNode;
}) {
  const {
    overview,
    loading,
    error,
    anchors,
    search,
    activeSubjects,
    freshT,
    selectedT,
    onEnterSlice,
    onEnterSubject,
    onRetry,
    onClearSearch,
    t,
    panelId,
    labelledBy,
    emptyActions,
  } = props;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const win = useVirtualWindow({
    containerRef: bodyRef,
    listRef,
    count: anchors.length,
    estimateSize: L1_ANCHOR_ROW_EST,
    threshold: 0,
    minViewportMultiple: 1.5,
  });
  const windowed = anchors.slice(win.startIndex, win.endIndex + 1);
  const query = search.trim();

  const renderContent = () => {
    // 三态（只对总览生效——L2/L3 有各自三态）：加载骨架 / 错误重试 / 空库（latestT null
    // = 尚无任何提取数据——空库判定键在契约，非 UI 各自约定）。
    if (loading && !overview) {
      return <PanelLoading className="world-loading" rows={4} label={t('worldState.loading')} />;
    }
    if (error && !overview) {
      return (
        <PanelError
          className="world-state-error"
          title={t('worldState.errorTitle')}
          message={error}
          onRetry={onRetry}
          retryLabel={t('worldState.retry')}
        />
      );
    }
    if (!overview || overview.latestT === null) {
      return (
        <PanelEmpty
          iconName="dataUsage"
          title={t('worldState.emptyTitle')}
          description={t('worldState.emptyDescription')}
          actions={emptyActions}
        />
      );
    }
    return (
      <>
        {error && <WorldErrorStrip error={error} onRetry={onRetry} t={t} />}
        {/* 活跃主体条只在未搜索时出现（搜索作用于时点，避免两种结果混排）。 */}
        {!query && activeSubjects.length > 0 && (
          <div className="world-active-strip">
            <span className="world-active-label">{t('worldState.activeStripLabel')}</span>
            {activeSubjects.map((s) => (
              <Button
                key={s.id}
                size="small"
                shape="circular"
                appearance="outline"
                className="world-chip"
                onClick={() => onEnterSubject(s.id)}
              >
                {subjectDisplayName(s)}
              </Button>
            ))}
          </div>
        )}
        {query && anchors.length === 0 && (
          <WorldNoMatch
            text={t('worldState.noMatchTimeQuery', { query })}
            onClear={onClearSearch}
            t={t}
          />
        )}
        {anchors.length > 0 && (
          <div className="world-list world-list--spine" ref={listRef}>
            {win.virtualized && (
              <div className="world-scroll-pad" style={{ height: win.padTop }} aria-hidden="true" />
            )}
            {windowed.map((anchor) => {
              const presentAxes = WORLD_AXES.filter((axis) => (anchor.axisCounts[axis] ?? 0) > 0);
              const pointLabel = timePointLabel(anchor.t, t);
              return (
                <div
                  key={anchor.t}
                  className={`world-anchor${anchor.t === freshT ? ' closure-world-fresh' : ''}`}
                  data-world-anchor-t={anchor.t}
                >
                  <Tooltip
                    label={t('worldState.anchorActivity', {
                      subjects: anchor.subjectCount,
                      patches: anchor.patchCount,
                    })}
                  >
                    <PanelRow
                      as="button"
                      className="world-anchor-row"
                      selected={anchor.t === selectedT}
                      onClick={() => onEnterSlice(anchor.t)}
                      meta={
                        <span className="world-anchor-activity">
                          {t('worldState.groupPatchesCount', { count: anchor.patchCount })}
                        </span>
                      }
                      description={
                        <span className="world-anchor-meta">
                          {presentAxes.map((axis) => (
                            <Tooltip
                              key={axis}
                              label={`${axisLabel(axis, t)} ${anchor.axisCounts[axis]}`}
                            >
                              <span className={`world-axis-dot world-axis-dot--${axis}`} />
                            </Tooltip>
                          ))}
                          {anchor.label && <span className="world-anchor-t">{pointLabel}</span>}
                          {anchor.title && (
                            <span className="world-anchor-title">
                              {t('worldState.anchorSceneTitle', { title: anchor.title })}
                            </span>
                          )}
                          {anchor.epRange && (
                            <span className="world-anchor-eps">{anchor.epRange}</span>
                          )}
                        </span>
                      }
                    >
                      <span className="world-anchor-label">{anchor.label || pointLabel}</span>
                    </PanelRow>
                  </Tooltip>
                </div>
              );
            })}
            {win.virtualized && (
              <div
                className="world-scroll-pad"
                style={{ height: win.padBottom }}
                aria-hidden="true"
              />
            )}
          </div>
        )}
      </>
    );
  };

  const bodyStateKey =
    loading && !overview
      ? 'loading'
      : error && !overview
        ? 'error'
        : !overview || overview.latestT === null
          ? 'empty'
          : 'ready';

  return (
    <PanelBody
      flush
      ref={bodyRef}
      onScroll={win.onScroll}
      stateKey={bodyStateKey}
      className="world-spine-scroll"
      data-world-view="time"
      id={panelId}
      role="tabpanel"
      aria-labelledby={labelledBy}
    >
      {renderContent()}
    </PanelBody>
  );
}

// ── 「主体」分段（全高分组主体列表）──

type SubjectListRow =
  | { kind: 'head'; group: SubjectGroup }
  | { kind: 'subject'; subject: WorldSubjectRow };

export function WorldSubjectList(props: {
  overview: WorldOverview | null;
  loading: boolean;
  error: string | null;
  groups: readonly SubjectGroup[];
  collapsedTypes: readonly string[];
  search: string;
  selectedSubjectId: string | null;
  onToggleGroup: (type: string) => void;
  onEnterSubject: (subjectId: string) => void;
  onRetry: () => void;
  onClearSearch: () => void;
  t: Translate;
  panelId: string;
  labelledBy: string;
  emptyActions?: ReactNode;
}) {
  const {
    overview,
    loading,
    error,
    groups,
    collapsedTypes,
    search,
    selectedSubjectId,
    onToggleGroup,
    onEnterSubject,
    onRetry,
    onClearSearch,
    t,
    panelId,
    labelledBy,
    emptyActions,
  } = props;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const listId = useId();
  const query = search.trim();
  const subjectsTotal = overview?.subjects.length ?? 0;

  // 窗口化行（组头 + 主体行拍平；收起组的行直接不进列表）。
  const rows = useMemo<SubjectListRow[]>(() => {
    const out: SubjectListRow[] = [];
    for (const group of groups) {
      out.push({ kind: 'head', group });
      if (!collapsedTypes.includes(group.type)) {
        for (const subject of group.rows) out.push({ kind: 'subject', subject });
      }
    }
    return out;
  }, [groups, collapsedTypes]);
  const rowEstimates = useMemo(
    () => rows.map((r) => (r.kind === 'head' ? SUBJECT_GROUP_HEAD_EST : SUBJECT_ROW_EST)),
    [rows],
  );
  const win = useVirtualWindow({
    containerRef: bodyRef,
    listRef,
    count: rows.length,
    estimateSize: rowEstimates,
    threshold: 0,
    minViewportMultiple: 1.5,
  });
  const windowed = rows.slice(win.startIndex, win.endIndex + 1);

  const renderContent = () => {
    if (loading && !overview) {
      return <PanelLoading className="world-loading" rows={4} label={t('worldState.loading')} />;
    }
    if (error && !overview) {
      return (
        <PanelError
          className="world-state-error"
          title={t('worldState.errorTitle')}
          message={error}
          onRetry={onRetry}
          retryLabel={t('worldState.retry')}
        />
      );
    }
    if (subjectsTotal === 0 && !query) {
      // 一个主体都没有：单一空态（不叠「无匹配」）；安静表面不加星芒。
      return (
        <PanelEmpty
          iconName="people"
          decorated={false}
          title={t('worldState.subjectsEmpty')}
          description={t('worldState.emptyDescription')}
          actions={emptyActions}
        />
      );
    }
    return (
      <>
        {error && <WorldErrorStrip error={error} onRetry={onRetry} t={t} />}
        {groups.length === 0 && (
          // 搜索无命中（§9 [D-16]）：提示插值当前搜索词（CR-8）+ 显式清除动作。
          <WorldNoMatch
            text={query ? t('worldState.noMatchQuery', { query }) : t('worldState.noMatch')}
            onClear={query ? onClearSearch : undefined}
            t={t}
          />
        )}
        {rows.length > 0 && (
          <div id={listId} className="world-list" ref={listRef}>
            {win.virtualized && (
              <div className="world-scroll-pad" style={{ height: win.padTop }} aria-hidden="true" />
            )}
            {windowed.map((row) => {
              if (row.kind === 'head') {
                const collapsed = collapsedTypes.includes(row.group.type);
                return (
                  <Button
                    key={`head-${row.group.type}`}
                    type="button"
                    appearance="subtle"
                    size="small"
                    className={`world-group-head${collapsed ? ' is-collapsed' : ''}`}
                    onClick={() => onToggleGroup(row.group.type)}
                    aria-expanded={!collapsed}
                    aria-controls={listId}
                  >
                    <FluentIcon name="chevronDown" className="world-caret" />
                    <span className="world-group-label">{row.group.label}</span>
                    <span className="world-group-count">{row.group.rows.length}</span>
                  </Button>
                );
              }
              const s = row.subject;
              const subjectHint =
                s.lastStoryTime !== null
                  ? `${s.id} · ${t('worldState.lastChangeAt', { t: s.lastStoryTime })}`
                  : s.id;
              return (
                <Tooltip key={s.id} label={subjectHint}>
                  <PanelRow
                    as="button"
                    className="world-subject-row"
                    selected={selectedSubjectId === s.id}
                    icon={<AxisDots axes={s.axes} t={t} />}
                    meta={
                      <span className="world-subject-last">
                        {s.lastStoryTime !== null
                          ? timePointLabel(s.lastStoryTime, t)
                          : t('worldState.neverWritten')}
                      </span>
                    }
                    onClick={() => onEnterSubject(s.id)}
                  >
                    <span className="world-subject-name">{subjectDisplayName(s)}</span>
                  </PanelRow>
                </Tooltip>
              );
            })}
            {win.virtualized && (
              <div
                className="world-scroll-pad"
                style={{ height: win.padBottom }}
                aria-hidden="true"
              />
            )}
          </div>
        )}
      </>
    );
  };

  const bodyStateKey =
    loading && !overview
      ? 'loading'
      : error && !overview
        ? 'error'
        : !overview || overview.latestT === null
          ? 'empty'
          : 'ready';

  return (
    <PanelBody
      flush
      ref={bodyRef}
      onScroll={win.onScroll}
      stateKey={bodyStateKey}
      className="world-spine-scroll"
      data-world-view="subjects"
      id={panelId}
      role="tabpanel"
      aria-labelledby={labelledBy}
    >
      {renderContent()}
    </PanelBody>
  );
}
