import type { ComponentType, CSSProperties } from 'react';
import {
  ArrowSplitRegular,
  ColumnRegular,
  LockClosedRegular,
  LockOpenRegular,
  MyLocationRegular,
  TextDensityRegular,
} from '@fluentui/react-icons';
import { AgentFluentIcon } from './fluentAgentIcons';

/**
 * F5（09-27-fluent2-writing-reviews §图标清零）：审阅/提问/批准卡的 Material → Fluent 图标解析。
 *
 * 分层（单解析序，不复制 F4 表）：
 * 1. 卡片专属名（F4 的 fluentAgentIcons 表未覆盖——call_split/compare/lock 等）→ 本表直取
 *    @fluentui/react-icons Regular 态（卡片域无 filled 切换面，不引半套配对）；
 * 2. 其余名（format_quote/edit_document/warning/close/chevron 族/rate_review/pending_actions/
 *    toolPresentation 全部工具名）→ 委托 `AgentFluentIcon`（F4 域翻译层，含扳手兜底）。
 *
 * 尺寸：Fluent SVG 以 1em 计——CSS 侧 `agent-panel.css` 的卡选择器已从
 * `.material-symbols-outlined` 后代选择器改为等价 svg 选择器（font-size 原值保留，零尺寸漂移）。
 */

/** 卡片专属名：F4 表无映射，直取 @fluentui/react-icons（Regular 态）。 */
type DirectIconProps = { className?: string; style?: CSSProperties; 'aria-hidden'?: boolean };
const CARD_MATERIAL_TO_DIRECT: Record<string, ComponentType<DirectIconProps>> = {
  // CandidateQuestionCard 头（方法论提问——分叉选择）
  call_split: ArrowSplitRegular,
  // AgentPassageResolveCard 头（选段定位）
  my_location: MyLocationRegular,
  // SideBySideDiff 视图切换（split ↔ unified）
  compare: ColumnRegular,
  collapse_all: TextDensityRegular,
  view_stream: TextDensityRegular,
  // PatchReviewPanel 字段锁定钮（locked 互斥二态）
  lock: LockClosedRegular,
  lock_open: LockOpenRegular,
};

/** Material 名 → Fluent 组件（未登记回落 F4 扳手兜底，未知名永不渲空）。 */
export function CardFluentIcon({
  name,
  className,
  style,
}: {
  /** Material Symbols 名（卡内联名——本模块 + AgentFluentIcon 两层翻译）。 */
  name: string;
  className?: string;
  style?: CSSProperties;
}) {
  const Comp = CARD_MATERIAL_TO_DIRECT[name];
  if (Comp !== undefined) {
    return <Comp aria-hidden={true} className={className} style={style} />;
  }
  return <AgentFluentIcon name={name} className={className} style={style} />;
}
