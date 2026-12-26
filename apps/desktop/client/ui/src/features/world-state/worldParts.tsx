/**
 * 世界面板共用部件（W11d 拆分，task 09-29 design §16.7）：轴点 / 轴过滤 chips / 变更行 /
 * 刷新失败细条 + 窗口化估高常量。纯受控展示件——零 store / 零 IPC，状态与动作全由视图传入。
 *
 * W11d 改法：
 * - 轴 chips 换 Fluent `ToggleButton`（aria-pressed 由 Fluent 承接；计数 0 灰显仍可点）。
 * - 变更行：路径 / op 人话化（worldLabels），原文进 title；caret 换 Fluent chevron 图标；
 *   「跳到场景」换 subtle 小图标钮（不可用时 disabledFocusable——保持可聚焦让提示能说明原因）。
 * - 刷新失败细条换 Fluent `MessageBar`（与 PanelError 同一套错误语言，不再自绘一条）。
 */
import { useId } from 'react';
import type { NovelChapterMeta } from '../../shared/store/novelChapterSlice';
import type {
  WorldDisplayOrigin,
  WorldIssue,
  WorldPatch,
  WorldPatchAxis,
  WorldSimPatch,
} from '@closure/shared-contracts';
import { Button, FluentIcon, ToggleButton, Tooltip } from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';
import { WORLD_AXES, type WorldAxisToggles } from '../../shared/store/worldStateStore';
import { WorldPatchValue } from './worldPatchValue';
import type { WorldSceneChapterTarget } from './worldSceneJump';
import { axisLabel, humanizeWorldPath, worldOpLabel, type Translate } from './worldLabels';
import { AlertBanner } from '../../shared/components/feedback';
import { EpistemicTierBadge, type EpistemicBadgeInfo } from './WorldEpistemicOverlay';

/**
 * 窗口化行高模型估计（px）——保守偏大吸收换行方差，配合 overscan 兜住可见区。**改行高 /
 * 内边距 / 字号必须同步这里**（world-state.css 对应规则头注标了常量名）。
 */
/** 主体列表：主体行（PanelRow 32px）/ 类型分组头（28px + 上间距）。 */
export const SUBJECT_ROW_EST = 32;
export const SUBJECT_GROUP_HEAD_EST = 32;
/** L1 时点行（双行 PanelRow 46px + 行距）。 */
export const L1_ANCHOR_ROW_EST = 48;
/** L2 主体组头（PanelRow 32px + 上间距）。 */
export const GROUP_HEAD_EST = 36;
/** L3 时点块头（32px 行 + 上内边距）。 */
export const ANCHOR_HEAD_EST = 38;
/** 变更行（路径行 18 + 摘要行 18 + 内边距；摘要换行由 overscan 吸收）。 */
export const PATCH_ROW_EST = 52;

/** 轴→计数全键 total record 的零值（契约：缺轴计 0——chips 灰显由数据承载）。 */
export const ZERO_AXIS_COUNTS: Record<WorldPatchAxis, number> = {
  physical: 0,
  cognitive: 0,
  emotional: 0,
  relational: 0,
  factional: 0,
};

/** 跳场景目标类型（面板面：章 = novelChapters 元数据，openWriting 直消费）。 */
export type SceneJumpTarget = WorldSceneChapterTarget<NovelChapterMeta>;
export type ResolveSceneChapter = (sceneId: string) => SceneJumpTarget | null;
export type JumpSceneHandler = (target: SceneJumpTarget) => void;

/** 变更值渲染所需的上下文（三视图共用，一次组装向下传）。 */
export type WorldValueContext = {
  t: Translate;
  tOr?: (key: string, fallback: string, vars?: Record<string, string | number>) => string;
  layerLabel: (key: string) => string;
  resolveSubjectName: (subjectId: string) => string | undefined;
  onSubjectClick: (subjectId: string) => void;
  resolveSceneChapter: ResolveSceneChapter;
  onJumpScene: JumpSceneHandler;
  resolveEpistemicTier?: (patch: WorldPatch) => EpistemicBadgeInfo | null;
};

/** 轴点组（至多三枚；轴身份不只靠颜色——每点带轴名提示，旁边有文字承载语义）。 */
export function AxisDots({ axes, t }: { axes: readonly string[]; t: Translate }) {
  return (
    <span className="world-axis-dots" aria-hidden="true">
      {axes.slice(0, 3).map((axis) => (
        <Tooltip key={axis} label={axisLabel(axis, t)}>
          <span className={`world-axis-dot world-axis-dot--${axis}`} />
        </Tooltip>
      ))}
    </span>
  );
}

/** 轴 chips 行（L2/L3 共用）：计数来自数据（L2 = anchor.axisCounts 服务端聚合 / L3 = 本地全史现算），缺轴 0 灰显仍可点。 */
export function WorldAxisChips({
  axisCounts,
  axisOn,
  onToggle,
  t,
}: {
  axisCounts: Record<WorldPatchAxis, number>;
  axisOn: WorldAxisToggles;
  onToggle: (axis: WorldPatchAxis) => void;
  t: Translate;
}) {
  return (
    <div className="world-chips-row" role="group" aria-label={t('worldState.axesFilterLabel')}>
      {WORLD_AXES.map((axis) => {
        const count = axisCounts[axis] ?? 0;
        const on = axisOn[axis] !== false;
        return (
          <ToggleButton
            key={axis}
            size="small"
            shape="circular"
            appearance="subtle"
            checked={on}
            className={`world-axis-chip${on ? ' is-on' : ''}${count === 0 ? ' is-empty' : ''}`}
            onClick={() => onToggle(axis)}
          >
            <span className={`world-axis-dot world-axis-dot--${axis}`} aria-hidden="true" />
            <span className="world-axis-chip-label">{axisLabel(axis, t)}</span>
            <span className="world-axis-chip-count">{count}</span>
          </ToggleButton>
        );
      })}
    </div>
  );
}

/** 将 V2 独立暗流补丁投影为只读变更行载荷（严守 CR49：绝不污染 `closure_world_patch` 与证据链）。 */
export function simPatchToDisplayPatch(simPatch: WorldSimPatch): WorldPatch {
  const path = simPatch.fieldKey.startsWith('/') ? simPatch.fieldKey : `/${simPatch.fieldKey}`;
  return {
    id: simPatch.simPatchId,
    sliceId: simPatch.simTickId,
    subjectId: simPatch.subjectId,
    axis: simPatch.axis,
    path,
    op: 'replace',
    value: simPatch.value,
    summary: simPatch.summary,
    storyTime: simPatch.storyTime ?? Math.round(simPatch.storyTimeDays ?? 0),
    source: 'derived',
  };
}

/**
 * 变更行（L2/L3 共用形态）：轴色点 + 人话路径 + 操作 + 摘要，点头部展开完整 value（三分支）；
 * 问题徽标 / 只读来源微标（暗流演化 / 作者修订，derived 保持简洁）/ 跳场景钮。
 */
export function WorldPatchRow({
  patch,
  open,
  onToggle,
  issue,
  displayOrigin,
  ctx,
}: {
  patch: WorldPatch;
  open: boolean;
  onToggle: () => void;
  issue: WorldIssue | undefined;
  displayOrigin?: WorldDisplayOrigin;
  ctx: WorldValueContext;
}) {
  const { t } = ctx;
  const valueId = useId();
  const resolvedOrigin: WorldDisplayOrigin =
    displayOrigin ?? (patch.source === 'amendment' ? 'amendment' : 'derived');
  const jumpTarget =
    patch.evidenceSceneId !== undefined ? ctx.resolveSceneChapter(patch.evidenceSceneId) : null;
  const epistemicBadge =
    patch.axis === 'cognitive' ? (ctx.resolveEpistemicTier?.(patch) ?? null) : null;
  const fallbackTOr = (key: string, fallback: string, vars?: Record<string, string | number>) => {
    const val = t(key, vars);
    return val === key
      ? fallback.replace(/\{(\w+)\}/g, (_, k) => String(vars?.[k] ?? `{${k}}`))
      : val;
  };
  const pathText = humanizeWorldPath(patch.path, t, ctx.resolveSubjectName);
  const opText = worldOpLabel(patch.op, patch.value, t);
  return (
    <div
      className={`world-patch${open ? ' is-open' : ''}${resolvedOrigin === 'undercurrent' ? ' is-undercurrent' : ''}`}
      data-world-patch-path={patch.path}
      data-world-origin={resolvedOrigin}
    >
      <div className="world-patch-line">
        <Tooltip label={axisLabel(patch.axis, t)}>
          <span className={`world-axis-dot world-axis-dot--${patch.axis}`} aria-hidden="true" />
        </Tooltip>
        <Tooltip label={t('worldState.rawHint', { raw: `${patch.path} · ${patch.op}` })}>
          <Button
            type="button"
            appearance="subtle"
            size="small"
            className="world-patch-head"
            onClick={onToggle}
            aria-expanded={open}
            aria-controls={open ? valueId : undefined}
          >
            <span className="world-patch-path">
              <FluentIcon name="chevronRight" className="world-patch-caret" />
              <span className="world-patch-key">{pathText}</span>
              <span className="world-patch-op">{opText}</span>
              {resolvedOrigin === 'undercurrent' && (
                <span className="world-origin-badge world-origin-badge--undercurrent">
                  {t('worldState.origins.undercurrent')}
                </span>
              )}
              {resolvedOrigin === 'amendment' && (
                <span className="world-origin-badge world-origin-badge--amendment">
                  {t('worldState.origins.amendment')}
                </span>
              )}
              {epistemicBadge && (
                <EpistemicTierBadge
                  tier={epistemicBadge.acquisitionTier}
                  isDefaultTier={epistemicBadge.isDefaultTier}
                  conflictRumorCount={epistemicBadge.conflictRumorCount}
                  tOr={ctx.tOr ?? fallbackTOr}
                />
              )}
              {issue && (
                <Tooltip label={issue.message}>
                  <span className="world-issue-badge">
                    {t(`worldState.issueLabels.${issue.code}`)}
                  </span>
                </Tooltip>
              )}
            </span>
            {patch.summary && <span className="world-patch-summary">{patch.summary}</span>}
          </Button>
        </Tooltip>
        {patch.evidenceSceneId !== undefined && (
          <Tooltip
            label={
              jumpTarget === null
                ? t('worldState.jumpToSceneNoChapter')
                : t('worldState.jumpToScene')
            }
          >
            <Button
              appearance="subtle"
              size="small"
              className="world-jump-btn"
              icon={<FluentIcon name="book" />}
              aria-label={t('worldState.jumpToScene')}
              disabledFocusable={jumpTarget === null}
              onClick={jumpTarget !== null ? () => ctx.onJumpScene(jumpTarget) : undefined}
            />
          </Tooltip>
        )}
      </div>
      <CollapseMotion visible={open}>
        <div id={valueId} className="world-collapse-motion">
          <div className="world-patch-value">
            <WorldPatchValue
              value={patch.value}
              layerLabel={ctx.layerLabel}
              resolveSubjectName={ctx.resolveSubjectName}
              onSubjectClick={ctx.onSubjectClick}
            />
          </div>
        </div>
      </CollapseMotion>
    </div>
  );
}

/** 有旧数据时的刷新失败细条（不遮数据——事件重拉失败兜底可见）：Fluent MessageBar 紧凑形态。 */
export function WorldErrorStrip({
  error,
  onRetry,
  t,
}: {
  error: string;
  onRetry: () => void;
  t: Translate;
}) {
  return (
    <AlertBanner
      intent="error"
      className="world-error-strip"
      extraActions={
        <Button
          size="small"
          appearance="subtle"
          icon={<FluentIcon name="refresh" />}
          onClick={onRetry}
        >
          {t('worldState.retry')}
        </Button>
      }
    >
      {error}
    </AlertBanner>
  );
}

/** 切换 Set 成员（局部展开态共用）。 */
export function toggleInSet<T>(prev: ReadonlySet<T>, item: T): ReadonlySet<T> {
  const next = new Set(prev);
  if (next.has(item)) next.delete(item);
  else next.add(item);
  return next;
}
