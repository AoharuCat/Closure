import { useCallback, useEffect, useId, useRef, type ReactNode } from 'react';
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  type FluentIconName,
} from '../fluent';
import type { DialogSurfaceLayer } from '../fluent/overlays';
import { useDialogMotion } from '../settings/useDialogMotion';
import { useAppStore } from '../../store/appStore';
import { useI18n } from '../../i18n/useI18n';
import {
  useModalStackRegistration,
  useModalStackStore,
  type ModalPriority,
} from '../../store/modalStackStore';
import './shells.css';

export type AppDialogSize = 'sm' | 'md' | 'lg' | 'xl' | 'wide';
export type AppDialogSurface = 'opaque' | 'acrylic';
export type AppDialogTone = 'default' | 'warning' | 'danger';

export interface AppDialogProps {
  /** Unique modal stack ID; defaults to a stable generated id if omitted. */
  modalId?: string;
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  iconName?: FluentIconName;
  tone?: AppDialogTone;
  size?: AppDialogSize;
  /** Win11 ContentDialog uses opaque by default; use acrylic only for transient floating dialogs. */
  surface?: AppDialogSurface;
  priority?: ModalPriority;
  layer?: DialogSurfaceLayer;
  /** Alert modals require explicit action and block backdrop clicks. */
  modalType?: 'modal' | 'alert';
  closeOnBackdropClick?: boolean;
  closeOnEscape?: boolean;
  showCloseButton?: boolean;
  closeLabel?: string;
  /** Restore invoking element focus when closing (default true). */
  restoreFocus?: boolean;
  headerActions?: ReactNode;
  footer?: ReactNode;
  className?: string;
  contentClassName?: string;
  footerClassName?: string;
  'data-testid'?: string;
  children: ReactNode;
}

const PRIORITY_TO_LAYER: Record<ModalPriority, DialogSurfaceLayer> = {
  announcement: 'announcement',
  onboarding: 'dialog',
  dialog: 'dialog',
  palette: 'palette',
  confirm: 'confirm',
};

function isJsdomEnv(): boolean {
  return typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);
}

/**
 * Unified modal dialog shell (W4A):
 * - Automatically registers in centralized `modalStackStore` (yields announcements)
 * - Top-of-stack Escape guard so nested dialogs/menus never dismiss lower layers
 * - Zero-specificity `:where(.closure-app-dialog)` sizing defaults
 * - Fluent v9 semantic tokens + `useDialogMotion(open)` + focus restoration
 */
export function AppDialog({
  modalId,
  open,
  onClose,
  title,
  subtitle,
  iconName,
  tone = 'default',
  size = 'md',
  surface = 'opaque',
  priority = 'dialog',
  layer,
  modalType = 'modal',
  closeOnBackdropClick = modalType !== 'alert',
  closeOnEscape = true,
  showCloseButton = modalType !== 'alert',
  closeLabel,
  restoreFocus = true,
  headerActions,
  footer,
  className,
  contentClassName,
  footerClassName,
  'data-testid': testId,
  children,
}: AppDialogProps) {
  const autoId = useId();
  const resolvedModalId = modalId ?? `app-dialog-${autoId}`;
  const titleId = `${autoId}-title`;
  const descriptionId = `${autoId}-description`;
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const motion = useDialogMotion(open);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const restoreFocusRef = useRef(restoreFocus);
  restoreFocusRef.current = restoreFocus;
  const wasOpenRef = useRef(false);

  const requestClose = useCallback(() => {
    onCloseRef.current();
  }, []);

  useModalStackRegistration(resolvedModalId, open, priority, requestClose);

  // Capture invoking focus on open and restore it on close if focus stayed inside or dropped to body.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const active = document.activeElement;
      previousFocusRef.current = active instanceof HTMLElement ? active : null;
    } else if (!open && wasOpenRef.current && restoreFocus) {
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        const active = document.activeElement;
        if (!active || active === document.body) {
          prev.focus();
        }
      }
    }
    wasOpenRef.current = open;
  }, [open, restoreFocus]);

  // Also restore invoking focus when a conditionally rendered `<AppDialog open />` unmounts directly.
  useEffect(() => {
    return () => {
      if (!wasOpenRef.current || !restoreFocusRef.current) return;
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        const active = document.activeElement;
        if (!active || active === document.body) {
          prev.focus();
        }
      }
    };
  }, []);

  // Top-of-stack Escape listener: ignores Escape when another modal, alertdialog, menu, or listbox sits above.
  useEffect(() => {
    if (!open || !closeOnEscape || typeof window === 'undefined') return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (!useModalStackStore.getState().isTopModal(resolvedModalId)) return;
      if (
        priority !== 'confirm' &&
        document.querySelector('[role="alertdialog"], [role="listbox"], [role="menu"]')
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      requestClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [closeOnEscape, open, priority, requestClose, resolvedModalId]);

  const resolvedLayer = layer ?? PRIORITY_TO_LAYER[priority];
  const resolvedCloseLabel = closeLabel ?? t('fluent.close');
  const dialogMotionProps = isJsdomEnv() ? { surfaceMotion: null as null } : motion.dialog;
  const surfaceMotionProps = isJsdomEnv() ? { backdropMotion: null as null } : motion.surface;
  const surfaceClasses = [
    'closure-global-dialog',
    'closure-app-dialog',
    `closure-app-dialog--${size}`,
    surface === 'acrylic' ? 'closure-acrylic' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Dialog
      open={open}
      modalType={modalType}
      onOpenChange={(_, data) => {
        if (data.open) return;
        if (data.type === 'backdropClick' && !closeOnBackdropClick) return;
        if (data.type === 'escapeKeyDown') {
          if (!closeOnEscape) return;
          if (!useModalStackStore.getState().isTopModal(resolvedModalId)) return;
          if (
            priority !== 'confirm' &&
            document.querySelector('[role="alertdialog"], [role="listbox"], [role="menu"]')
          ) {
            return;
          }
        }
        requestClose();
      }}
      {...dialogMotionProps}
    >
      <DialogSurface
        layer={resolvedLayer}
        className={surfaceClasses}
        aria-labelledby={titleId}
        aria-describedby={subtitle ? descriptionId : undefined}
        data-testid={testId}
        {...surfaceMotionProps}
      >
        <DialogBody>
          <DialogTitle
            id={titleId}
            action={
              headerActions || showCloseButton ? (
                <div className="closure-app-dialog__header-actions">
                  {headerActions}
                  {showCloseButton && (
                    <Button
                      appearance="subtle"
                      size="small"
                      icon={<FluentIcon name="close" />}
                      aria-label={resolvedCloseLabel}
                      onClick={requestClose}
                    />
                  )}
                </div>
              ) : undefined
            }
          >
            <span className="closure-app-dialog__title-row">
              {iconName && (
                <span
                  className={[
                    'closure-app-dialog__icon',
                    tone !== 'default' ? `closure-app-dialog__icon--${tone}` : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  aria-hidden="true"
                >
                  <FluentIcon name={iconName} />
                </span>
              )}
              <span>{title}</span>
            </span>
          </DialogTitle>

          <DialogContent
            className={['closure-app-dialog__content', contentClassName].filter(Boolean).join(' ')}
          >
            {subtitle && (
              <p id={descriptionId} className="closure-app-dialog__subtitle">
                {subtitle}
              </p>
            )}
            {children}
          </DialogContent>

          {footer && <DialogActions className={footerClassName}>{footer}</DialogActions>}
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
