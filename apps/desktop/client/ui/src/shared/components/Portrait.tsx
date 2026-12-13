import type { HTMLAttributes } from 'react';
import { useAppStore } from '../store/appStore';
import portraitE1Url from '../../assets/portraits/closure-e1.webp';
import portraitE2Url from '../../assets/portraits/closure-e2.webp';

/**
 * 可露希尔立绘（R12 / design §6.1）。纯装饰：`aria-hidden`、空 alt、不接收指针事件。
 *
 * - `hero`：清晰显示（项目页欢迎区 / 关于页），外侧与底部渐隐融入背景，尺寸由调用方容器决定。
 * - `backdrop`：低透明度贴容器侧边作背景（工作台展开态等）。调用方容器需 `position: relative`，
 *   且内容层级在其上；设了应用内壁纸或容器过窄时由 CSS 隐藏。
 *
 * 「显示立绘」关闭时返回 null。素材版权归上海鹰角网络（见 NOTICE / docs/assets/README.md）。
 */
export type PortraitVariant = 'e1' | 'e2';
export type PortraitMode = 'hero' | 'backdrop';

const PORTRAIT_SRC: Record<PortraitVariant, string> = {
  e1: portraitE1Url,
  e2: portraitE2Url,
};

export type PortraitProps = Omit<HTMLAttributes<HTMLImageElement>, 'children'> & {
  variant?: PortraitVariant;
  mode?: PortraitMode;
  /** 贴靠侧（渐隐方向朝向另一侧）。 */
  side?: 'left' | 'right';
};

/** 「显示立绘」是否开启（缺省键 / 旧快照视为开启）。宿主需要为关闭态准备退路时用它。 */
export function usePortraitsEnabled(): boolean {
  return useAppStore((s) => s.showPortraits !== false);
}

export function Portrait({
  variant = 'e1',
  mode = 'hero',
  side = 'right',
  className,
  ...rest
}: PortraitProps) {
  const showPortraits = usePortraitsEnabled();
  if (!showPortraits) return null;
  const classes = [
    'closure-portrait',
    `closure-portrait--${mode}`,
    `closure-portrait--${side}`,
    `closure-portrait--${variant}`,
    className,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <img
      {...rest}
      src={PORTRAIT_SRC[variant]}
      alt=""
      aria-hidden="true"
      draggable={false}
      decoding="async"
      className={classes}
      data-portrait={variant}
    />
  );
}
