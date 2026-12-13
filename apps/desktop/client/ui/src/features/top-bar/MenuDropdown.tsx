import {
  MenuDivider,
  MenuItem as FluentMenuItem,
  MenuList,
  MenuPopover,
} from '../../shared/components/fluent';

export type MenuItem =
  | { type: 'action'; label: string; shortcut?: string; handler: () => void; disabled?: boolean }
  | { type: 'separator' };

type Props = {
  items: MenuItem[];
  onClose: () => void;
  onPrevMenu?: () => void;
  onNextMenu?: () => void;
};

export function MenuDropdown({ items, onClose, onPrevMenu, onNextMenu }: Props) {
  return (
    <MenuPopover className="topbar-fluent-menu">
      <MenuList
        onKeyDown={(event) => {
          if (event.key === 'ArrowLeft') {
            event.preventDefault();
            onPrevMenu?.();
          }
          if (event.key === 'ArrowRight') {
            event.preventDefault();
            onNextMenu?.();
          }
        }}
      >
        {items.map((item, index) =>
          item.type === 'separator' ? (
            <MenuDivider key={`separator:${index}`} />
          ) : (
            <FluentMenuItem
              key={`${item.label}:${index}`}
              disabled={item.disabled}
              onClick={() => {
                // Let Fluent release the menu's modal layer before an action opens a dialog.
                onClose();
                requestAnimationFrame(item.handler);
              }}
            >
              <span className="topbar-menu-item-label">{item.label}</span>
              {item.shortcut && <span className="topbar-menu-shortcut">{item.shortcut}</span>}
            </FluentMenuItem>
          ),
        )}
      </MenuList>
    </MenuPopover>
  );
}
