import { forwardRef, type HTMLAttributes } from 'react';
import {
  Badge as FluentBadge,
  Button,
  Combobox as FluentCombobox,
  Dropdown as FluentDropdown,
  DialogSurface as FluentDialogSurface,
  Menu as FluentMenu,
  MenuPopover as FluentMenuPopover,
  Popover as FluentPopover,
  PopoverSurface as FluentPopoverSurface,
  makeStyles,
  mergeClasses,
  tokens,
  type BadgeProps,
  type ButtonProps,
  type ComboboxProps,
  type DialogSurfaceProps,
  type DropdownProps,
  type MenuProps,
  type MenuPopoverProps,
  type PopoverProps,
  type PopoverSurfaceProps,
} from '@fluentui/react-components';
export { Select } from './LazyFluentSelect';

const useStyles = makeStyles({
  // Fluent Portal creates a separate positioned provider at z-index 1000000.
  // Layer its mount node as well as its surface so independent portals obey
  // the app's dialog → notification → menu → tooltip ordering.
  announcementPortal: { zIndex: 'var(--z-announcement-dialog)' },
  dialogPortal: { zIndex: 'var(--z-confirm-dialog)' },
  confirmAlertPortal: { zIndex: 'var(--z-confirm-alert)' },
  palettePortal: { zIndex: 'var(--z-command-palette)' },
  menuPortal: { zIndex: 'var(--z-context-menu)' },
  announcementDialog: { zIndex: 'var(--z-announcement-dialog)', maxHeight: 'calc(100dvh - 32px)' },
  dialog: { zIndex: 'var(--z-confirm-dialog)', maxHeight: 'calc(100dvh - 32px)' },
  confirmAlertDialog: { zIndex: 'var(--z-confirm-alert)', maxHeight: 'calc(100dvh - 32px)' },
  paletteDialog: { zIndex: 'var(--z-command-palette)', maxHeight: 'calc(100dvh - 32px)' },
  announcementBackdrop: { zIndex: 'var(--z-announcement-dialog)' },
  backdrop: { zIndex: 'var(--z-confirm-dialog)' },
  confirmAlertBackdrop: { zIndex: 'var(--z-confirm-alert)' },
  paletteBackdrop: { zIndex: 'var(--z-command-palette)' },
  // Default max-height / max-width caps live in global.css under zero-specificity
  // `:where(.closure-overlay-surface)` so feature popover/menu rules override cleanly
  // without Griffel injection-order specificity clashes (M-P1-14).
  menu: { zIndex: 'var(--z-context-menu)', overflowY: 'auto' },
  badgeSmall: { fontSize: 'max(11px, var(--fontSizeBase100, 11px))', lineHeight: '14px' },
  listbox: { minWidth: 'max-content' },
  dropdownRoot: { minWidth: 0 },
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

/**
 * Shared in-app Acrylic (design §4.2): the menu / popover / listbox wrappers carry
 * `closure-acrylic` (materials.css) so every transient light-dismiss surface gets
 * tint + blur + grain from one place; `html[data-transparency="off"]` falls back
 * to opaque. Dialogs stay opaque on purpose — Win11 ContentDialog is a solid
 * surface over a smoke backdrop, and see-through text behind long settings /
 * form content hurts reading (W1 CU 实证).
 *
 * Menu / Option items inside the acrylic surface are transparent at rest and only get a
 * rounded fill on hover / keyboard focus / pressed / open submenu (Win11 menu);
 * the override lives next to `.closure-acrylic` in materials.css because Fluent's
 * MenuItem / Option reset style paints every item with an opaque background (W7b).
 */
const ACRYLIC_CLASS = 'closure-acrylic';
const OVERLAY_SURFACE_CLASS = 'closure-overlay-surface';

function withOverlayBoundaryPadding<
  T extends MenuProps['positioning'] | PopoverProps['positioning'],
>(positioning: T): T {
  if (!positioning) {
    return { overflowBoundaryPadding: 12 } as T;
  }
  if (typeof positioning === 'object' && !('overflowBoundaryPadding' in positioning)) {
    return { overflowBoundaryPadding: 12, ...positioning } as T;
  }
  return positioning;
}

/** All app dialogs/menus participate in the existing app-wide overlay ladder. */
export type DialogSurfaceLayer = 'announcement' | 'dialog' | 'confirm' | 'palette';
type SurfaceProps = Omit<DialogSurfaceProps, 'backdrop' | 'mountNode'> & {
  backdrop?: HTMLAttributes<HTMLDivElement> | null;
  /** Optional modal priority tier: announcement (WhatsNew) < dialog (default) < confirm (alert/consent) < palette. */
  layer?: DialogSurfaceLayer;
};
export const DialogSurface = forwardRef<HTMLDivElement, SurfaceProps>(function DialogSurface(
  { className, backdrop, layer = 'dialog', ...props },
  ref,
) {
  const styles = useStyles();
  const portalClass =
    layer === 'announcement'
      ? styles.announcementPortal
      : layer === 'confirm'
        ? styles.confirmAlertPortal
        : layer === 'palette'
          ? styles.palettePortal
          : styles.dialogPortal;
  const dialogClass =
    layer === 'announcement'
      ? styles.announcementDialog
      : layer === 'confirm'
        ? styles.confirmAlertDialog
        : layer === 'palette'
          ? styles.paletteDialog
          : styles.dialog;
  const backdropClass =
    layer === 'announcement'
      ? styles.announcementBackdrop
      : layer === 'confirm'
        ? styles.confirmAlertBackdrop
        : layer === 'palette'
          ? styles.paletteBackdrop
          : styles.backdrop;
  return (
    <FluentDialogSurface
      {...props}
      ref={ref}
      mountNode={{ className: portalClass }}
      className={mergeClasses(dialogClass, className)}
      backdrop={
        backdrop === null
          ? null
          : { ...backdrop, className: mergeClasses(backdropClass, backdrop?.className) }
      }
    />
  );
});

/*
 * Flyout motion (design §5 / R5.7): menus, popovers, comboboxes and dropdowns
 * keep Fluent's native surface motion (direction-aware slide + fade composed on
 * the positioning transform). Reduced motion is handled globally by root
 * `MotionProvider`'s `MotionBehaviourProvider value="skip"` without toggling
 * `surfaceMotion={null}` (which previously forced surface subtree remounts).
 */
export function Menu({ positioning, ...props }: Omit<MenuProps, 'mountNode'>) {
  const styles = useStyles();
  return (
    <FluentMenu
      {...props}
      positioning={withOverlayBoundaryPadding(positioning)}
      mountNode={{ className: styles.menuPortal }}
    />
  );
}

export function Popover({ positioning, ...props }: Omit<PopoverProps, 'mountNode'>) {
  const styles = useStyles();
  return (
    <FluentPopover
      {...props}
      positioning={withOverlayBoundaryPadding(positioning)}
      mountNode={{ className: styles.menuPortal }}
    />
  );
}

export const Combobox = forwardRef<HTMLInputElement, Omit<ComboboxProps, 'mountNode'>>(
  function Combobox({ listbox, ...props }, ref) {
    const styles = useStyles();
    const listboxSlot = typeof listbox === 'object' && listbox !== null ? listbox : {};
    const callerListboxOnClick = (
      listboxSlot as { onClick?: HTMLAttributes<HTMLDivElement>['onClick'] }
    ).onClick;
    return (
      <FluentCombobox
        {...props}
        ref={ref}
        mountNode={{ className: styles.menuPortal }}
        listbox={{
          ...listboxSlot,
          className: mergeClasses(
            styles.menu,
            styles.listbox,
            OVERLAY_SURFACE_CLASS,
            ACRYLIC_CLASS,
            (listboxSlot as { className?: string }).className,
          ),
          onClick: (ev) => {
            callerListboxOnClick?.(ev);
            ev.stopPropagation();
          },
        }}
      />
    );
  },
);

export const Dropdown = forwardRef<HTMLButtonElement, Omit<DropdownProps, 'mountNode'>>(
  function Dropdown({ className, listbox, ...props }, ref) {
    const styles = useStyles();
    const listboxSlot = typeof listbox === 'object' && listbox !== null ? listbox : {};
    const callerListboxOnClick = (
      listboxSlot as { onClick?: HTMLAttributes<HTMLDivElement>['onClick'] }
    ).onClick;
    return (
      <FluentDropdown
        {...props}
        ref={ref}
        className={mergeClasses(styles.dropdownRoot, className)}
        mountNode={{ className: styles.menuPortal }}
        listbox={{
          ...listboxSlot,
          className: mergeClasses(
            styles.menu,
            styles.listbox,
            OVERLAY_SURFACE_CLASS,
            ACRYLIC_CLASS,
            (listboxSlot as { className?: string }).className,
          ),
          onClick: (ev) => {
            callerListboxOnClick?.(ev);
            ev.stopPropagation();
          },
        }}
      />
    );
  },
);

export const MenuPopover = forwardRef<HTMLDivElement, MenuPopoverProps>(function MenuPopover(
  { className, ...props },
  ref,
) {
  const styles = useStyles();
  return (
    <FluentMenuPopover
      {...props}
      ref={ref}
      className={mergeClasses(styles.menu, OVERLAY_SURFACE_CLASS, ACRYLIC_CLASS, className)}
    />
  );
});

export const PopoverSurface = forwardRef<HTMLDivElement, PopoverSurfaceProps>(
  function PopoverSurface({ className, ...props }, ref) {
    const styles = useStyles();
    return (
      <FluentPopoverSurface
        {...props}
        ref={ref}
        className={mergeClasses(styles.menu, OVERLAY_SURFACE_CLASS, ACRYLIC_CLASS, className)}
      />
    );
  },
);

export const Badge = forwardRef<HTMLDivElement, BadgeProps>(function Badge(
  { size, shape = 'rounded', className, ...props },
  ref,
) {
  const styles = useStyles();
  return (
    <FluentBadge
      {...props}
      ref={ref}
      size={size}
      shape={shape}
      className={mergeClasses(size === 'small' && styles.badgeSmall, className)}
    />
  );
});

export const DangerButton = forwardRef<HTMLButtonElement, ButtonProps>(function DangerButton(
  { className, ...props },
  ref,
) {
  const styles = useStyles();
  return <Button {...props} ref={ref} className={mergeClasses(styles.danger, className)} />;
});
