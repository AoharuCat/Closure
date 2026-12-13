import type { ComponentProps } from 'react';
import {
  bundleIcon,
  GridDotsFilled,
  GridDotsRegular,
  LockClosedFilled,
  LockClosedRegular,
  LockOpenFilled,
  LockOpenRegular,
  MoviesAndTvFilled,
  MoviesAndTvRegular,
} from '@fluentui/react-icons';
import { FluentIcon, type FluentIconName } from '../../shared/components/fluent';

/**
 * F6-sliceA（09-27-fluent2-outline-structure）：outline 域的 Fluent 图标统一出口。
 *
 * F1 barrel（shared/components/fluent）已有语义名直接复用；barrel 没有的专用图标
 * （锁定/拖拽把手/场景徽章）按 F1 README 契约从 @fluentui/react-icons 直取，
 * Regular/Filled 成对 bundle（icons.tsx 同款约定），aria-hidden 装饰语义一致。
 * 统一出口保证 outline 面内不再出现 Material ligature（§5 图标统一）。
 */

type ExtendedProps = Omit<ComponentProps<typeof GridDotsRegular>, 'name'> & { filled?: boolean };

const extendedIcons = {
  dragHandle: bundleIcon(GridDotsFilled, GridDotsRegular),
  lock: bundleIcon(LockClosedFilled, LockClosedRegular),
  lockOpen: bundleIcon(LockOpenFilled, LockOpenRegular),
  scene: bundleIcon(MoviesAndTvFilled, MoviesAndTvRegular),
};

export type OutlineFluentIconName = FluentIconName | keyof typeof extendedIcons;

export function OutlineFluentIcon({
  name,
  filled = false,
  ...props
}: { name: OutlineFluentIconName } & ExtendedProps) {
  if (name in extendedIcons) {
    const Icon = extendedIcons[name as keyof typeof extendedIcons];
    return <Icon aria-hidden="true" filled={filled} {...props} />;
  }
  return <FluentIcon name={name as FluentIconName} filled={filled} {...props} />;
}
