import { useMemo, useRef, useState } from 'react';
import { MapRegular } from '@fluentui/react-icons';
import { reduceSubject } from '@closure/shared-contracts';
import type {
  AtlasSpatialWorldIssue,
  WorldAnchorRow,
  WorldIssue,
  WorldPatch,
  WorldPatchAxis,
  WorldSimPatch,
  WorldSubjectDetail,
} from '@closure/shared-contracts';
import { Button, FluentIcon, Tooltip } from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';
import { PanelBody, PanelEmpty, PanelError, PanelLoading } from '../../shared/components/panel';
import type { WorldAxisToggles } from '../../shared/store/worldStateSlice';
import { useVirtualWindow } from '../../shared/components/VirtualList';
import { WorldPatchValue, buildSnapshotEntries } from './worldPatchValue';
import {
  ANCHOR_HEAD_EST,
  PATCH_ROW_EST,
  WorldAxisChips,
  WorldErrorStrip,
  WorldPatchRow,
  ZERO_AXIS_COUNTS,
  simPatchToDisplayPatch,
  toggleInSet,
  type WorldValueContext,
} from './worldParts';
import { humanizeWorldPath, timePointLabel } from './worldLabels';

/** world→设定的显式链接载荷（[D-15]）：sourceCardId 在手 + 当前卡集可解析与否。 */
export type SettingCardLink = { cardId: string; exists: boolean };

/** 判断 WorldIssue 是否为 Atlas 空间同步提醒（spatial-sync）。 */
export function isAtlasSpatialWorldIssue(issue: WorldIssue): issue is AtlasSpatialWorldIssue {
  return issue.code === 'spatial-sync';
}

// 模块级空 patches：detail 未就绪时的稳定引用（派生 memo 的 dep 不逐渲染翻新）。
const EMPTY_PATCHES: readonly WorldPatch[] = [];
const EMPTY_SPATIAL_ISSUES: readonly AtlasSpatialWorldIssue[] = [];
const EMPTY_SIM_PATCHES: readonly WorldSimPatch[] = [];

/**
 * L3 主体脊柱（W11d 拆出，task 09-29 design §16.7）。
 *
 * 布局：整个视图一个滚动区（PanelBody）——缺卡说明 / 刷新失败细条 / 轴 chips / 回放切线行 /
 * 此刻快照 / 钻取条 / 更晚折叠随内容滚动，窗口化列表按 listRef 起点计算（不再固定 chrome，
 * 窄栏下快照默认展开 + 无上限会把列表裁掉）。快照块**默认收起**、展开后限高并自身滚动。
 * 「打开设定卡」在面板工具条（返回钮旁的小图标钮）；卡已删时这里给可见原因（CR-6）。
 *
 * 交互纪律不变：过滤 / 钻取 / 切线全本地零 IPC——切线快照 = reduceSubject（shared-contracts
 * 纯函数单源）对手上全史 patches 重折叠；未知轴 `!== false` 默认显示，本地计数 `?? 0` 容错。
 */
export function WorldSubjectView(props: {
  subjectId: string;
  detail: WorldSubjectDetail | null;
  ready: boolean;
  error: string | null;
  asOfT: number | null;
  pathFilter: string | null;
  axisOn: WorldAxisToggles;
  anchors: readonly WorldAnchorRow[];
  onToggleAxis: (axis: WorldPatchAxis) => void;
  /** 设定卡链接（[D-15]）：null = 主体无 sourceCardId；exists=false 时这里渲染缺卡原因。 */
  settingCardLink: SettingCardLink | null;
  /** 过滤空态恢复动作（§9 [D-14]）：重开全部轴 + 清路径钻取（全本地零 IPC）。 */
  onResetFilters: () => void;
  onEnterSlice: (t: number) => void;
  onRetry: () => void;
  onSetAsOf: (t: number | null) => void;
  onSetPathFilter: (path: string | null) => void;
  /** Wave 8B：可选外部投影传入的 spatial-sync 提醒（与 snapshot.issues 合并去重）。 */
  spatialSyncIssues?: readonly AtlasSpatialWorldIssue[];
  /** Wave 8B：点击「去图册一键同步」跳转回调。 */
  onOpenAtlasSync?: (issue: AtlasSpatialWorldIssue) => void;
  /** Wave 9A：该主体命中的只读活跃暗流补丁（严守 CR49，不进 reduceSubject）。 */
  undercurrentPatches?: readonly WorldSimPatch[];
  ctx: WorldValueContext;
}) {
  const {
    subjectId,
    detail,
    ready,
    error,
    asOfT,
    pathFilter,
    axisOn,
    anchors,
    onToggleAxis,
    settingCardLink,
    onResetFilters,
    onEnterSlice,
    onRetry,
    onSetAsOf,
    onSetPathFilter,
    spatialSyncIssues = EMPTY_SPATIAL_ISSUES,
    onOpenAtlasSync,
    undercurrentPatches = EMPTY_SIM_PATCHES,
    ctx,
  } = props;
  const { t } = ctx;
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [toggledIds, setToggledIds] = useState<ReadonlySet<string>>(() => new Set());
  // 快照块默认收起（design §16.7：窄栏下默认展开会把变更列表挤到首屏之外）。
  const [snapOpen, setSnapOpen] = useState(false);

  // 全史 patches 在手（契约注释：轴过滤/path 钻取/切线快照全部 UI 本地做）。
  const patches: readonly WorldPatch[] = useMemo(
    () => (ready && detail ? detail.patches : EMPTY_PATCHES),
    [ready, detail],
  );

  // 本地轴计数（#205 容错）：未知轴键 `?? 0` 起步；chips 只遍历五轴，未知轴不造 chip。
  const axisCounts = useMemo(() => {
    const counts: Record<string, number> = { ...ZERO_AXIS_COUNTS };
    for (const p of patches) counts[p.axis] = (counts[p.axis] ?? 0) + 1;
    return counts;
  }, [patches]);

  // `!== false`：未知轴默认显示（#10/#110——同 L2 过滤口径）。
  const axisFiltered = useMemo(
    () => patches.filter((p) => axisOn[p.axis] !== false),
    [patches, axisOn],
  );

  // 路径钻取：精确命中或子路径（mockup startsWith(path + '/') 同形）。
  const visiblePatches = useMemo(() => {
    if (pathFilter === null) return axisFiltered;
    return axisFiltered.filter((p) => p.path === pathFilter || p.path.startsWith(`${pathFilter}/`));
  }, [axisFiltered, pathFilter]);

  // 更晚折叠计数（mockup：轴过滤后口径，不含路径钻取——钻取是行内再过滤）。
  const laterCount = useMemo(
    () => (asOfT === null ? 0 : axisFiltered.filter((p) => p.storyTime > asOfT).length),
    [axisFiltered, asOfT],
  );

  // 切线快照 = 手上全史本地重折叠（交互不变式 1「切线纯本地零 IPC」的落点）。
  const snapshot = useMemo(
    () => reduceSubject(patches, subjectId, asOfT ?? undefined),
    [patches, subjectId, asOfT],
  );
  // 快照 kv 键 = 折叠窗内出现过的 patch path（与钻取过滤同一寻址空间）。
  const snapshotEntries = useMemo(
    () => buildSnapshotEntries(patches, asOfT, snapshot.state),
    [patches, asOfT, snapshot],
  );
  const issuesByPath = useMemo(() => {
    const map = new Map<string, WorldIssue>();
    for (const issue of snapshot.issues) map.set(issue.path, issue);
    return map;
  }, [snapshot]);

  // Wave 8B：归并 snapshot.issues 与外部传入的 AtlasSpatialWorldIssue（spatial-sync）并去重。
  const mergedSpatialSyncIssues = useMemo<AtlasSpatialWorldIssue[]>(() => {
    const list: AtlasSpatialWorldIssue[] = [];
    const seen = new Set<string>();
    const pushUnique = (issue: AtlasSpatialWorldIssue) => {
      const dedupeKey = `${issue.spatial.commandSha256}:${issue.path}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      list.push(issue);
    };
    for (const issue of snapshot.issues) {
      if (isAtlasSpatialWorldIssue(issue)) pushUnique(issue);
    }
    for (const issue of spatialSyncIssues) {
      pushUnique(issue);
    }
    return list;
  }, [snapshot.issues, spatialSyncIssues]);

  const visibleUndercurrent = useMemo(() => {
    if (undercurrentPatches.length === 0) return EMPTY_SIM_PATCHES;
    return undercurrentPatches.filter((p) => {
      if (p.status !== 'active') return false;
      if (axisOn[p.axis] === false) return false;
      if (asOfT !== null && p.storyTime !== undefined && p.storyTime > asOfT) return false;
      if (pathFilter !== null) {
        const normalized = p.fieldKey.startsWith('/') ? p.fieldKey : `/${p.fieldKey}`;
        if (normalized !== pathFilter && !normalized.startsWith(`${pathFilter}/`)) return false;
      }
      return true;
    });
  }, [undercurrentPatches, axisOn, asOfT, pathFilter]);

  const anchorInfoByT = useMemo(() => new Map(anchors.map((a) => [a.t, a])), [anchors]);

  const blocks = useMemo(() => {
    const byT = new Map<number, WorldPatch[]>();
    for (const p of visiblePatches) {
      if (asOfT !== null && p.storyTime > asOfT) continue;
      const list = byT.get(p.storyTime);
      if (list) list.push(p);
      else byT.set(p.storyTime, [p]);
    }
    // 现在在上（t 降序）；锚点 label/epRange 取 overview 在手行，缺失时裸时点行兜底。
    return [...byT.keys()]
      .sort((a, b) => b - a)
      .map((storyTime) => ({
        t: storyTime,
        anchor: anchorInfoByT.get(storyTime) ?? null,
        patches: byT.get(storyTime)!,
      }));
  }, [visiblePatches, asOfT, anchorInfoByT]);

  const rowEstimates = useMemo(
    () => blocks.map((b) => ANCHOR_HEAD_EST + b.patches.length * PATCH_ROW_EST),
    [blocks],
  );
  const win = useVirtualWindow({
    containerRef: bodyRef,
    listRef,
    count: blocks.length,
    estimateSize: rowEstimates,
    threshold: 0,
    minViewportMultiple: 1.5,
  });
  const windowedBlocks = blocks.slice(win.startIndex, win.endIndex + 1);

  const asOfAnchor = asOfT === null ? null : (anchorInfoByT.get(asOfT) ?? null);
  // 切线行目标文案（单键内插——冒号随 locale 文案走，不拼裸字面）。
  const asOfLabel =
    asOfT === null
      ? t('worldState.replayTargetNow')
      : t('worldState.replayTargetAt', {
          target: asOfAnchor?.label
            ? t('worldState.replayTargetLabel', { label: asOfAnchor.label, t: asOfT })
            : t('worldState.replayTargetBare', { t: asOfT }),
        });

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
    if (!ready) {
      return <PanelLoading className="world-loading" rows={4} label={t('worldState.loading')} />;
    }
    if (patches.length === 0) {
      return (
        <PanelEmpty
          iconName="dataUsage"
          decorated={false}
          title={t('worldState.subjectNoChanges')}
        />
      );
    }
    // 过滤空分支（#103）：主体有变更但全被本地过滤掉（轴全关 / 路径钻取无命中）——区别于
    // 上面的空库态，提示可解除。as-of 折叠不进此分支（更晚变更由折叠钮承载）。
    if (visiblePatches.length === 0) {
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
      <div className="world-list world-list--spine" ref={listRef}>
        {win.virtualized && (
          <div className="world-scroll-pad" style={{ height: win.padTop }} aria-hidden="true" />
        )}
        {windowedBlocks.map((b) => {
          const pointLabel = timePointLabel(b.t, t);
          const lineHeadButton = (
            <Button
              type="button"
              appearance="subtle"
              size="small"
              className="world-anchor-linehead"
              onClick={() => onEnterSlice(b.t)}
            >
              <span className="world-anchor-label">{b.anchor?.label || pointLabel}</span>
              {b.anchor?.label && <span className="world-anchor-t">{pointLabel}</span>}
            </Button>
          );
          return (
            <div className="world-anchor world-anchor--block" key={b.t} data-world-anchor-t={b.t}>
              {/* 圆点 = 鼠标的快捷切线点（重复入口：从可访问树隐藏、不进 Tab 序；键盘 / 读屏走右侧剪刀钮）。 */}
              <Tooltip label={t('worldState.cutHere')}>
                <button
                  type="button"
                  className="world-anchor-dot"
                  onClick={() => onSetAsOf(b.t)}
                  aria-hidden="true"
                  tabIndex={-1}
                />
              </Tooltip>
              <div className="world-anchor-line">
                {b.anchor?.epRange ? (
                  <Tooltip label={b.anchor.epRange}>{lineHeadButton}</Tooltip>
                ) : (
                  lineHeadButton
                )}
                <Tooltip label={t('worldState.cutHere')}>
                  <Button
                    appearance="subtle"
                    size="small"
                    className="world-anchor-scissor"
                    icon={<FluentIcon name="cut" />}
                    aria-label={t('worldState.cutHereAt', { t: b.t })}
                    onClick={() => onSetAsOf(b.t)}
                  />
                </Tooltip>
              </div>
              {b.patches.map((p, i) => {
                // 钻取态首条自动展开（mockup：pathFilter 下每组第一条 open）；再点可手动收起
                // ——autoOpen XOR 显式翻转，两方向都可逆。
                const autoOpen = pathFilter !== null && i === 0;
                const open = autoOpen !== toggledIds.has(p.id);
                return (
                  <WorldPatchRow
                    key={p.id}
                    patch={p}
                    open={open}
                    onToggle={() => setToggledIds((prev) => toggleInSet(prev, p.id))}
                    issue={issuesByPath.get(p.path)}
                    ctx={ctx}
                  />
                );
              })}
            </div>
          );
        })}
        {win.virtualized && (
          <div className="world-scroll-pad" style={{ height: win.padBottom }} aria-hidden="true" />
        )}
        {visibleUndercurrent.length > 0 && (
          <div className="world-sim-overlay-group" data-world-sim-overlay="subject">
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
      data-world-view="subject"
    >
      {settingCardLink !== null && !settingCardLink.exists && (
        // CR-6：缺卡原因是可见文本（title 单载对键盘 / 读屏不可达）。
        <p className="world-settingcard-missing">{t('worldState.openSettingCardMissing')}</p>
      )}
      {error !== null && ready && <WorldErrorStrip error={error} onRetry={onRetry} t={t} />}
      <div className="world-detail-chrome">
        <WorldAxisChips axisCounts={axisCounts} axisOn={axisOn} onToggle={onToggleAxis} t={t} />
        <Button
          type="button"
          appearance="subtle"
          size="small"
          className={`world-cut-row${asOfT !== null ? ' is-cut' : ''}`}
          onClick={() => onSetAsOf(null)}
        >
          <FluentIcon name="history" className="world-cut-icon" />
          <span className="world-cut-text">
            <span className="world-cut-label">{asOfLabel}</span>
            <span className="world-cut-hint">
              {asOfT === null ? t('worldState.replayHint') : t('worldState.replayBackHint')}
            </span>
          </span>
        </Button>
        <div className={`world-snapshot${snapOpen ? ' is-open' : ''}`}>
          <Button
            type="button"
            appearance="subtle"
            size="small"
            className="world-snapshot-head"
            onClick={() => setSnapOpen((v) => !v)}
            aria-expanded={snapOpen}
          >
            <FluentIcon name="chevronRight" className="world-caret" />
            <span className="world-snapshot-title">{t('worldState.snapshotTitle')}</span>
            <span className="world-snapshot-scope">
              {asOfT === null
                ? t('worldState.snapshotScopeLatest')
                : t('worldState.snapshotScopeAt', { t: asOfT })}
            </span>
            <span className="world-snapshot-count">
              {t('worldState.snapshotCount', { count: snapshotEntries.length })}
            </span>
          </Button>
          <CollapseMotion visible={snapOpen}>
            <div className="world-snapshot-panel">
              {snapshotEntries.length === 0 ? (
                <div className="world-snapshot-empty">{t('worldState.snapshotEmpty')}</div>
              ) : (
                <div className="world-snapshot-body">
                  <p className="world-snapshot-hint">{t('worldState.snapshotDrillHint')}</p>
                  {snapshotEntries.map((entry) => (
                    <div className="world-kv" key={entry.pointer}>
                      <Tooltip label={t('worldState.rawHint', { raw: entry.pointer })}>
                        <Button
                          type="button"
                          appearance="subtle"
                          size="small"
                          className="world-kv-key"
                          data-world-snapshot-key={entry.pointer}
                          onClick={() => onSetPathFilter(entry.pointer)}
                        >
                          {humanizeWorldPath(entry.pointer, t, ctx.resolveSubjectName)}
                        </Button>
                      </Tooltip>
                      <span className="world-kv-value">
                        <WorldPatchValue
                          value={entry.value}
                          layerLabel={ctx.layerLabel}
                          resolveSubjectName={ctx.resolveSubjectName}
                          onSubjectClick={ctx.onSubjectClick}
                        />
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </CollapseMotion>
        </div>
        {mergedSpatialSyncIssues.length > 0 && (
          <div
            className="world-spatial-sync-card"
            data-world-spatial-sync-card="true"
            role="region"
            aria-label={t('worldState.spatialSync.cardTitle')}
          >
            <div className="world-spatial-sync-head">
              <MapRegular className="world-spatial-sync-icon" aria-hidden="true" />
              <span className="world-spatial-sync-title">
                {t('worldState.spatialSync.cardTitle')}
              </span>
              <span className="world-spatial-sync-count">{mergedSpatialSyncIssues.length}</span>
            </div>
            <div className="world-spatial-sync-list">
              {mergedSpatialSyncIssues.map((issue) => (
                <div
                  key={`${issue.spatial.commandSha256}:${issue.path}`}
                  className={`world-spatial-sync-item is-${issue.spatial.disposition}`}
                  data-world-spatial-sync-item={issue.spatial.commandSha256}
                  data-spatial-disposition={issue.spatial.disposition}
                >
                  <div className="world-spatial-sync-meta">
                    <span
                      className={`world-spatial-sync-disposition is-${issue.spatial.disposition}`}
                    >
                      {t(`worldState.spatialSync.disposition.${issue.spatial.disposition}`)}
                    </span>
                    <span className="world-spatial-sync-path">
                      {humanizeWorldPath(issue.path, t, ctx.resolveSubjectName)}
                    </span>
                    <span className="world-spatial-sync-targets">
                      {t('worldState.spatialSync.targetsCount', {
                        count: issue.spatial.targets.length,
                      })}
                    </span>
                  </div>
                  <p className="world-spatial-sync-msg">{issue.message}</p>
                  {onOpenAtlasSync && (
                    <div className="world-spatial-sync-actions">
                      <Button
                        type="button"
                        appearance="outline"
                        size="small"
                        icon={<MapRegular />}
                        className="world-spatial-sync-btn"
                        data-world-spatial-sync-jump={issue.spatial.commandSha256}
                        onClick={() => onOpenAtlasSync(issue)}
                      >
                        {t('worldState.spatialSync.syncAction')}
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
        {pathFilter !== null && (
          <div className="world-pathfilter" data-world-path-filter={pathFilter}>
            <span className="world-pathfilter-label">{t('worldState.pathDrillLabel')}</span>
            <Tooltip label={t('worldState.rawHint', { raw: pathFilter })}>
              <span className="world-pathfilter-key">
                {humanizeWorldPath(pathFilter, t, ctx.resolveSubjectName)}
              </span>
            </Tooltip>
            <span className="world-pathfilter-hint">{t('worldState.pathDrillHint')}</span>
            <Button
              appearance="subtle"
              size="small"
              className="world-pathfilter-clear"
              icon={<FluentIcon name="close" />}
              onClick={() => onSetPathFilter(null)}
            >
              {t('worldState.clearPathFilter')}
            </Button>
          </div>
        )}
        {laterCount > 0 && (
          <Button
            appearance="subtle"
            size="small"
            className="world-later-folded"
            icon={<FluentIcon name="chevronUp" />}
            onClick={() => onSetAsOf(null)}
          >
            {t('worldState.laterFolded', { count: laterCount })}
          </Button>
        )}
      </div>
      {renderBody()}
    </PanelBody>
  );
}
