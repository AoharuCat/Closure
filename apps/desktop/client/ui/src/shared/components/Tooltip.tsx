import { isValidElement, type ReactNode } from 'react';
import { Tooltip as FluentTooltip, makeStyles, mergeClasses } from '@fluentui/react-components';

type TooltipProps = {
  label: string;
  placement?: 'top' | 'right' | 'bottom' | 'left';
  delay?: number;
  multiline?: boolean;
  children: ReactNode;
};

const useStyles = makeStyles({
  portal: { zIndex: 'var(--z-tooltip)' },
  content: {
    zIndex: 'var(--z-tooltip)',
    overflowWrap: 'anywhere',
    maxWidth: 'min(360px, calc(100vw - 16px))',
  },
  multiline: { whiteSpace: 'pre-line' },
});

const TOOLTIP_SURFACE_CLASS = 'closure-tooltip closure-acrylic';

/**
 * Compatibility props; Fluent owns hover, focus, dismissal and viewport positioning.
 *
 * W7b（R5.7）：内容面挂共享亚克力 `closure-acrylic`（materials.css 统一 8px 圆角 + 细描边），
 * 进场由 `closure-tooltip` 做 100ms 纯淡入（notifications.css 浮层段——只动 opacity，
 * 因为 Fluent 定位把 transform 写在同一元素上）；减少动态下即时。
 */
export function Tooltip({
  label,
  placement = 'top',
  delay = 400,
  multiline,
  children,
}: TooltipProps) {
  const styles = useStyles();
  const position = { top: 'above', bottom: 'below', left: 'before', right: 'after' } as const;
  if (!isValidElement(children)) return <>{children}</>;
  return (
    <FluentTooltip
      relationship="description"
      positioning={{
        position: position[placement],
        overflowBoundaryPadding: { top: 44, end: 8, bottom: 8, start: 8 },
        ...(placement === 'top' ? { fallbackPositions: ['below', 'before', 'after'] } : {}),
      }}
      showDelay={delay}
      mountNode={{ className: styles.portal }}
      content={{
        children: label,
        className: mergeClasses(
          styles.content,
          TOOLTIP_SURFACE_CLASS,
          multiline && styles.multiline,
        ),
      }}
    >
      {children}
    </FluentTooltip>
  );
}
