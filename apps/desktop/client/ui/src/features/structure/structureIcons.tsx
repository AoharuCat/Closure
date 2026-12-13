import {
  bundleIcon,
  DiagramFilled,
  DiagramRegular,
  MyLocationFilled,
  MyLocationRegular,
} from '@fluentui/react-icons';

/**
 * F6（2026-09-28 Fluent 2 迁移·结构片）：structure 域专用图标。
 *
 * F1 契约（fluent/README.md）：语义动作优先用 `shared/components/fluent` 白名单
 * （60+ 语义名）；白名单未覆盖的结构域专用语义**直接按名导入** @fluentui/react-icons
 * 并以 bundleIcon 保持 Regular/Filled 配对一致（F1 README「Specialized icon names
 * may be imported by name」路径）。不在此另造平行白名单——新增动作图标若语义已入
 * F1 白名单，消费侧直接用 `<FluentIcon name=…>`，勿加进本文件。
 *
 * Material ligature 清零（F6 目标 5）：本域退役的 ligature → 语义映射：
 *   account_tree → diagram（结构/骨架图——空态「尚无结构」的图形语义）
 *   my_location → locate（定位到时间线格）
 *   （close/delete/auto_awesome/smart_toy 走 F1 白名单 close/delete/sparkle/bot）
 */

/** 结构图（空态图形）。 */
const DiagramIcon = bundleIcon(DiagramFilled, DiagramRegular);
/** 定位当前选中（页面工具条「定位选中」/浮层定位钮）。 */
const LocateIcon = bundleIcon(MyLocationFilled, MyLocationRegular);

export type StructureIconName = 'diagram' | 'locate';

export function StructureIcon({
  name,
  filled = false,
}: {
  name: StructureIconName;
  filled?: boolean;
}) {
  const Icon = name === 'diagram' ? DiagramIcon : LocateIcon;
  return <Icon aria-hidden="true" filled={filled} />;
}
