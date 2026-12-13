import type { ComponentType } from 'react';
import {
  ArrowRoutingRegular,
  ChartMultipleRegular,
  CheckmarkCircleRegular,
  ClockRegular,
  DocumentCheckmarkRegular,
  EmojiRegular,
  FlowchartRegular,
  GlobeRegular,
  NotebookRegular,
  ShieldRegular,
  TaskListLtrRegular,
  TextDescriptionRegular,
  TextProofingToolsRegular,
} from '@fluentui/react-icons';
import { FluentIcon, type FluentIconName } from '../../shared/components/fluent';

type NodeIconProps = { className?: string };

const NODE_ICON_BARREL: Record<string, FluentIconName> = {
  rate_review: 'review',
  tune: 'settings',
  edit_note: 'edit',
  auto_awesome: 'sparkle',
  sync: 'refresh',
  group: 'people',
  merge: 'merge',
};

const NODE_ICON_DIRECT: Record<string, ComponentType<NodeIconProps>> = {
  checklist: TaskListLtrRegular,
  fact_check: DocumentCheckmarkRegular,
  rule: CheckmarkCircleRegular,
  shield: ShieldRegular,
  mop: TextProofingToolsRegular,
  alt_route: ArrowRoutingRegular,
  travel_explore: GlobeRegular,
  mood: EmojiRegular,
  show_chart: ChartMultipleRegular,
  subject: TextDescriptionRegular,
  schedule: ClockRegular,
  history_edu: NotebookRegular,
};

/** 映射解析身份：供守卫测试锁「已知节点图标两两互异」。 */
export type ChainNodeIconResolution =
  | { tier: 'barrel'; name: FluentIconName }
  | { tier: 'direct'; icon: ComponentType<NodeIconProps> };

export function resolveChainNodeIcon(name: string): ChainNodeIconResolution | undefined {
  const barrel = NODE_ICON_BARREL[name];
  if (barrel !== undefined) return { tier: 'barrel', name: barrel };
  const direct = NODE_ICON_DIRECT[name];
  return direct !== undefined ? { tier: 'direct', icon: direct } : undefined;
}

/** 链节点行图标（catalog.icon 的 Material 名 → Fluent 组件；未登记回落 Flowchart）。 */
export function ChainNodeIcon({ name, className }: { name: string; className?: string }) {
  const resolution = resolveChainNodeIcon(name);
  if (resolution?.tier === 'barrel')
    return <FluentIcon name={resolution.name} className={className} />;
  const Comp = resolution !== undefined ? resolution.icon : FlowchartRegular;
  return <Comp aria-hidden="true" className={className} />;
}

/** 节点图标名是否有显式映射（false = 回落通用 Flowchart）。 */
export function hasChainNodeIconMapping(name: string): boolean {
  return NODE_ICON_BARREL[name] !== undefined || NODE_ICON_DIRECT[name] !== undefined;
}
