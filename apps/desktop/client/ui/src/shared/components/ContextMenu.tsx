import { useEffect, useMemo, useRef } from 'react';
import {
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  makeStyles,
  mergeClasses,
  tokens,
} from './fluent';
import { LegacyMenuIcon } from './fluent/icons';

export type ContextMenuItem =
  | {
      type: 'item';
      label: string;
      icon?: string;
      disabled?: boolean;
      danger?: boolean;
      onClick: () => void;
    }
  | { type: 'separator' };

type ContextMenuProps = { x: number; y: number; items: ContextMenuItem[]; onClose: () => void };
/**
 * W7b：菜单表面是共享 MenuPopover 的整块亚克力，菜单项静止透明、hover/焦点才有圆角填充
 * （materials.css `.closure-acrylic .fui-MenuItem`）。危险项的悬停填充同样由那里按
 * `closure-menu-item--danger` 给出（错误色 12%，压过中性悬停）；文字色仍由下方 Griffel 规则负责。
 */
const DANGER_ITEM_CLASS = 'closure-menu-item--danger';
const useStyles = makeStyles({
  danger: {
    color: tokens.colorStatusDangerForeground1,
    ':hover': {
      color: tokens.colorStatusDangerForeground1,
      backgroundColor: tokens.colorStatusDangerBackground1,
    },
    ':active': {
      color: tokens.colorStatusDangerForeground1,
      backgroundColor: tokens.colorStatusDangerBackground1,
    },
  },
});

export function ContextMenu({ x, y, items, onClose }: ContextMenuProps) {
  const styles = useStyles();
  const previousFocus = useRef(
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const popoverRef = useRef<HTMLDivElement>(null);
  const target = useMemo(
    () => ({ getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }) }),
    [x, y],
  );
  useEffect(() => {
    const popover = popoverRef.current;
    const previousFocusElement = previousFocus.current;
    return () => {
      const active = document.activeElement;
      // An action can open another dialog. Restore only when focus is still in
      // the dismissed menu (or fell back to body), not over the new dialog.
      if (
        previousFocusElement?.isConnected &&
        (active === document.body || popover?.contains(active))
      ) {
        previousFocusElement.focus();
      }
    };
  }, []);
  return (
    <Menu
      open
      positioning={{
        target,
        position: 'below',
        align: 'start',
        fallbackPositions: ['above', 'before', 'after'],
      }}
      onOpenChange={(_, data) => {
        if (!data.open) onClose();
      }}
    >
      <MenuPopover ref={popoverRef}>
        <MenuList>
          {items.map((item, index) =>
            item.type === 'separator' ? (
              <MenuDivider key={index} />
            ) : (
              <MenuItem
                key={index}
                disabled={item.disabled}
                className={item.danger ? mergeClasses(styles.danger, DANGER_ITEM_CLASS) : undefined}
                icon={item.icon ? <LegacyMenuIcon name={item.icon} /> : undefined}
                onClick={() => {
                  if (!item.disabled) {
                    item.onClick();
                    onClose();
                  }
                }}
              >
                {item.label}
              </MenuItem>
            ),
          )}
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}
