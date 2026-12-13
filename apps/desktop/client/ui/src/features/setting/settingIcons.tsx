import type { ComponentProps } from 'react';
import {
  bundleIcon,
  LockClosedFilled,
  LockClosedRegular,
  LockOpenFilled,
  LockOpenRegular,
} from '@fluentui/react-icons';
import { FluentIcon, type FluentIconName } from '../../shared/components/fluent';

/**
 * W11b（design §16.4–§16.5）：设定页的 Fluent 图标出口。
 *
 * F1 barrel（shared/components/fluent）已有的语义名直接复用；barrel 没有的锁定 / 解锁
 * 按 F1 README 契约从 @fluentui/react-icons 直取（Regular/Filled 成对 bundle，与
 * icons.tsx / fluentOutlineIcons.tsx 同款约定），aria-hidden 装饰语义一致。
 */

type ExtendedProps = Omit<ComponentProps<typeof LockClosedRegular>, 'name'> & { filled?: boolean };

const extendedIcons = {
  lock: bundleIcon(LockClosedFilled, LockClosedRegular),
  lockOpen: bundleIcon(LockOpenFilled, LockOpenRegular),
};

export type SettingFluentIconName = FluentIconName | keyof typeof extendedIcons;

export function SettingFluentIcon({
  name,
  filled = false,
  ...props
}: { name: SettingFluentIconName } & ExtendedProps) {
  if (name in extendedIcons) {
    const Icon = extendedIcons[name as keyof typeof extendedIcons];
    return <Icon aria-hidden="true" filled={filled} {...props} />;
  }
  return <FluentIcon name={name as FluentIconName} filled={filled} {...props} />;
}
