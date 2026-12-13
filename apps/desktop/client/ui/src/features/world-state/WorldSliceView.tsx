import { useMemo, useRef, useState } from 'react';
import type {
  WorldAnchorRow,
  WorldPatchAxis,
  WorldSimPatch,
  WorldSliceDetail,
} from '@closure/shared-contracts';
import { Button, FluentIcon, Tooltip } from '../../shared/components/fluent';
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelLoading,
  PanelRow,
} from '../../shared/components/panel';
import type { WorldAxisToggles } from '../../shared/store/worldStateSlice';
import { useVirtualWindow } from '../../shared/components/VirtualList';
import {
  AxisDots,
  GROUP_HEAD_EST,
  PATCH_ROW_EST,
  WorldAxisChips,
  WorldErrorStrip,
  WorldPatchRow,
  ZERO_AXIS_COUNTS,
  simPatchToDisplayPatch,
  toggleInSet,
  type WorldValueContext,
} from './worldParts';
import { subjectDisplayName } from './worldLabels';

const EMPTY_SIM_PATCHES: readonly WorldSimPatch[] = [];

/**
 * L2 时点切片（W11d 拆出，task 09-29 design §16.7）。
 *
 * 布局：整个视图是一个滚动区（PanelBody）——刷新失败细条 / 场景摘要 / 轴 chips 随内容滚动，
 * 窗口化列表按 listRef 量出的起点计算（useWindowedRows 头注）。不再是「chrome 固定 + 内滚动
 * 列表」：220px 窄栏下固定 chrome 过高会把列表挤没 / 裁掉（W11 清单 §3.5 推断问题）。
 * 头部「← 返回 + 当前位置」由面板工具条承载（WorldStatePanel）。
 *
 * L2 chrome 纪律（#202）：摘要行 / chips 计数恒取 **overview 锚点行按 viewT 查**（`anchor`
 * prop）——detail 缓存 T 不匹配当前 viewT 时由面板传 null detail，正文走骨架 / 错误块。
 */
export function WorldSliceView(props: {
  anchor: WorldAnchorRow | null;
  detail: WorldSliceDetail | null;
  ready: boolean;
  error: string | null;
  axisOn: WorldAxisToggles;
  onToggleAxis: (axis: WorldPatchAxis) => void;
  /** 轴过滤空态恢复动作（§9 [D-14]）：重开全部轴（全本地零 IPC）。 */
  onResetFilters: () => void;
  onEnterSubject: (subjectId: string) => void;
  onRetry: () => void;
  /** Wave 9A：当前时点命中的只读活跃暗流补丁（独立叠加展示，严守 CR49 不修改 derived/amendment 通道）。 */
  undercurrentPatches?: readonly WorldSimPatch[];
  ctx: WorldValueContext;
}) {
  const {
    anchor,
    detail,
    ready,
    error,
    axisOn,
    onToggleAxis,
    onResetFilters,
    onEnterSubject,
    onRetry,
    undercurrentPatches = EMPTY_SIM_PATCHES,
    ctx,
  } = props;
  const { t } = ctx;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [toggledIds, setToggledIds] = useState<ReadonlySet<string>>(() => new Set());

  const visibleUndercurrent = useMemo(() => {
    if (undercurrentPatches.length === 0) return EMPTY_SIM_PATCHES;
    return undercurrentPatches.filter((p) => p.status === 'active' && axisOn[p.axis] !== false);
  }, [undercurrentPatches, axisOn]);

  // 轴过滤纯本地（mockup：分组从过滤后变更重建——全过滤空的组不渲染）。`!== false`：
  // 未知轴默认显示（#10/#205——axisOn 只登记五轴，契约外/未来扩展轴不静默滤掉）。
  const visibleGroups = useMemo(() => {
    if (!detail) return [];
    return detail.groups
      .map((g) => ({
        subject: g.subject,
        patches: g.patches.filter((p) => axisOn[p.axis] !== false),
      }))
      .filter((g) => g.patches.length > 0);
  }, [detail, axisOn]);

  const rowEstimates = useMemo(
    () => visibleGroups.map((g) => GROUP_HEAD_EST + g.patches.length * PATCH_ROW_EST),
    [visibleGroups],
  );
  const win = useVirtualWindow({
    containerRef: bodyRef,
    listRef,
    count: visibleGroups.length,
    estimateSize: rowEstimates,
    threshold: 0,
    minViewportMultiple: 1.5,
  });
  const windowedGroups = visibleGroups.slice(win.startIndex, win.endIndex + 1);

  const renderBody = () => {
    if (!ready && error) {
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
    if (!ready || detail === null) {
      return <PanelLoading className="world-loading" rows={4} label={t('worldState.loading')} />;
    }
    if (detail.groups.length === 0) {
      return (
        <PanelEmpty iconName="dataUsage" decorated={false} title={t('worldState.sliceNoChanges')} />
      );
    }
    if (visibleGroups.length === 0) {
      // 轴过滤空（#103）+ 显式恢复动作（F7 §9 [D-14]）：重开全部轴即恢复，不静默。
      return (
        <PanelEmpty
          iconName="dataUsage"
          decorated={false}
          title={t('worldState.axisFilteredEmpty')}
          actions={
            <Button size="small" data-world-reset-filters onClick={onResetFilters}>
              {t('worldState.resetFilters')}
            </Button>
          }
        />
      );
    }
    return (
      <div className="world-list" ref={listRef}>
        {win.virtualized && (
          <div className="world-scroll-pad" style={{ height: win.padTop }} aria-hidden="true" />
        )}
        {windowedGroups.map((g) => (
          <div className="world-sgrp" key={g.subject.id}>
            <Tooltip label={t('worldState.enterSubject')}>
              <PanelRow
                as="button"
                className="world-sgrp-head"
                icon={<AxisDots axes={g.subject.axes} t={t} />}
                meta={
                  <span className="world-sgrp-count">
                    {t('worldState.groupPatchesCount', { count: g.patches.length })}
                    <FluentIcon name="chevronRight" className="world-sgrp-chevron" />
                  </span>
                }
                onClick={() => onEnterSubject(g.subject.id)}
              >
                <span className="world-sgrp-name">{subjectDisplayName(g.subject)}</span>
              </PanelRow>
            </Tooltip>
            {g.patches.map((p) => (
              <WorldPatchRow
                key={p.id}
                patch={p}
                open={toggledIds.has(p.id)}
                onToggle={() => setToggledIds((prev) => toggleInSet(prev, p.id))}
                issue={undefined}
                ctx={ctx}
              />
            ))}
          </div>
        ))}
        {win.virtualized && (
          <div className="world-scroll-pad" style={{ height: win.padBottom }} aria-hidden="true" />
        )}
        {visibleUndercurrent.length > 0 && (
          <div className="world-sim-overlay-group" data-world-sim-overlay="slice">
            <div className="world-sim-overlay-head">
              {t('worldState.sim.undercurrentOverlayTitle')}
            </div>
            {visibleUndercurrent.map((simPatch) => {
              const projected = simPatchToDisplayPatch(simPatch);
              return (
                <WorldPatchRow
                  key={simPatch.simPatchId}
                  patch={projected}
                  displayOrigin="undercurrent"
                  open={toggledIds.has(simPatch.simPatchId)}
                  onToggle={() => setToggledIds((prev) => toggleInSet(prev, simPatch.simPatchId))}
                  issue={undefined}
                  ctx={ctx}
                />
              );
            })}
          </div>
        )}
      </div>
    );
  };

  return (
    <PanelBody
      flush
      ref={bodyRef}
      onScroll={win.onScroll}
      className="world-spine-scroll"
      data-world-view="slice"
    >
      {error !== null && ready && <WorldErrorStrip error={error} onRetry={onRetry} t={t} />}
      <div className="world-detail-chrome">
        {anchor !== null && (anchor.title || anchor.epRange) && (
          <div className="world-slice-summary">
            {anchor.title && (
              <span className="world-slice-scene">
                {t('worldState.sceneTitle', { title: anchor.title })}
              </span>
            )}
            {anchor.epRange && <span className="world-anchor-eps">{anchor.epRange}</span>}
          </div>
        )}
        {anchor !== null && (
          <div className="world-slice-counts">
            {t('worldState.sliceSummary', {
              subjects: anchor.subjectCount,
              patches: anchor.patchCount,
            })}
          </div>
        )}
        <WorldAxisChips
          axisCounts={anchor?.axisCounts ?? ZERO_AXIS_COUNTS}
          axisOn={axisOn}
          onToggle={onToggleAxis}
          t={t}
        />
      </div>
      {renderBody()}
    </PanelBody>
  );
}
