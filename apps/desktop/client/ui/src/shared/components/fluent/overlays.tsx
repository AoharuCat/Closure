import { forwardRef, useCallback, useEffect, useRef, type HTMLAttributes } from 'react';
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
  confirmAlertBackdrop: {
    zIndex: 'var(--z-confirm-alert)',
    backgroundColor: 'var(--overlay-backdrop)',
  },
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
const DIALOG_CHILD_FOCUS_SELECTOR = [
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'a[href]',
  '[tabindex]:not([tabindex="-1"]):not([disabled]):not([data-tabster-dummy])',
].join(', ');

interface TabsterModalizerPart {
  dispose?: () => void;
}
interface TabsterStorageEntry {
  tabster?: {
    modalizer?: TabsterModalizerPart;
  };
}
interface TabsterModalizerApi {
  _hiddenUpdateTimer?: number;
  _hiddenUpdate?: () => void;
}
interface TabsterCoreLike {
  _win?: Window;
  storageEntry?: (element: HTMLElement) => TabsterStorageEntry | undefined;
  modalizer?: TabsterModalizerApi;
}

/**
 * Synchronously disposes an unmounting DialogSurface's Tabster modalizer and flushes
 * Tabster's `_hiddenUpdate()` instead of leaving background content (or a lower
 * stacked modal) stamped with `aria-hidden="true"` for Tabster's 250ms debounce window.
 * Keeps Tabster's internal `_aug` / `_augMap` / `_activationHistory` 100% in sync and
 * preserves `aria-hidden="true"` on the background while any modal remains open.
 */
function flushTabsterModalizerOnDialogUnmount(surface: HTMLDivElement | null): void {
  if (typeof window === 'undefined' || !surface || surface.isConnected) return;
  const tabsterCore = (window as unknown as { __tabsterInstance?: TabsterCoreLike })
    .__tabsterInstance;
  const modalizerApi = tabsterCore?.modalizer;
  if (!tabsterCore?._win || !modalizerApi) return;

  const entry = tabsterCore.storageEntry?.(surface);
  const part = entry?.tabster?.modalizer;
  if (part) {
    part.dispose?.();
    if (entry?.tabster) {
      delete entry.tabster.modalizer;
    }
  }

  if (typeof modalizerApi._hiddenUpdateTimer !== 'undefined') {
    window.clearTimeout(modalizerApi._hiddenUpdateTimer);
    delete modalizerApi._hiddenUpdateTimer;
  }
  modalizerApi._hiddenUpdate?.();
}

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
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const lastSurfaceRef = useRef<HTMLDivElement | null>(null);
  const setSurfaceRef = useCallback(
    (node: HTMLDivElement | null) => {
      surfaceRef.current = node;
      if (node) {
        lastSurfaceRef.current = node;
      }
      if (typeof ref === 'function') {
        ref(node);
      } else if (ref) {
        ref.current = node;
      }
    },
    [ref],
  );

  // When Fluent's `useFocusFirstElement` falls back to focusing the DialogSurface
  // container itself (e.g. zero-rect layout frame / jsdom), Tabster's `createModalizer`
  // skips activating this modalizer because `element !== focusedElement` is false —
  // leaving `activeId` unset or stuck on another modalizer so its 250ms `_hiddenUpdate`
  // timer stamps `aria-hidden="true"` onto this open dialog. Focusing a descendant
  // control activates this modalizer cleanly; when Fluent already focused a child
  // (`activeElement !== surface`), this microtask is a no-op.
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled || typeof document === 'undefined') return;
      const surface = surfaceRef.current;
      if (!surface || !surface.isConnected || document.activeElement !== surface) return;
      surface.querySelector<HTMLElement>(DIALOG_CHILD_FOCUS_SELECTOR)?.focus();
    });
    return () => {
      cancelled = true;
      const surface = lastSurfaceRef.current;
      if (surface && !surface.isConnected) {
        lastSurfaceRef.current = null;
        flushTabsterModalizerOnDialogUnmount(surface);
      }
    };
  }, []);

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
      ref={setSurfaceRef}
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
