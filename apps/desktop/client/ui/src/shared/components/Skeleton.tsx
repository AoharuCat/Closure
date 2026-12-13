import { SkeletonItem } from './fluent';

/**
 * F10（09-27-fluent2-integration）：loading 骨架改用 Fluent `SkeletonItem`（官方薄导出，
 * wave shimmer），`.skeleton` 类保留为 DOM/测试钩（outlineEditor 未水合回归谱以它当探针），
 * 视觉由 Fluent 组件自持——旧 `.skeleton` 背景与 pulse 规则已随迁移删除。
 * prop 契约不变：width/height/borderRadius 字符串 + ariaLabel（有则 role=status，
 * 无则 aria-hidden）——消费者（PageSkeleton / OutlineEditor / WorldStatePanel）零改动。
 * 尺寸走 inline style：本版 SkeletonItem 的 `size` prop 只有固定像素档，无任意字符串
 * width/height 面；inline 声明优先级高于 Griffel 类，零维度漂移。
 */
type Props = {
  width?: string;
  height?: string;
  borderRadius?: string;
  ariaLabel?: string;
};

export function Skeleton({
  width = '100%',
  height = '1rem',
  borderRadius = '4px',
  ariaLabel,
}: Props) {
  return (
    <SkeletonItem
      className="skeleton"
      shape="rectangle"
      style={{ width, height, borderRadius }}
      {...(ariaLabel
        ? { role: 'status', 'aria-label': ariaLabel, 'aria-busy': true }
        : { 'aria-hidden': true })}
    />
  );
}
