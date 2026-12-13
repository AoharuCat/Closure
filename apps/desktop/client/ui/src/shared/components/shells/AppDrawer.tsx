import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { Portal } from '@fluentui/react-components';
import { Button, FluentIcon, type FluentIconName } from '../fluent';
import { SlideIn } from '../motion';
import { useAppStore } from '../../store/appStore';
import { useI18n } from '../../i18n/useI18n';
import {
  useModalStackRegistration,
  useModalStackStore,
  type ModalPriority,
} from '../../store/modalStackStore';
import './shells.css';

export type AppDrawerSide = 'left' | 'right';
export type AppDrawerSize = 'sm' | 'md' | 'lg' | 'xl';
export type AppDrawerSurface = 'opaque' | 'acrylic';

export interface AppDrawerProps {
  /** Unique modal stack ID; defaults to a stable generated id if omitted. */
  modalId?: string;
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  iconName?: FluentIconName;
  side?: AppDrawerSide;
  size?: AppDrawerSize;
  surface?: AppDrawerSurface;
  priority?: ModalPriority;
  closeOnBackdropClick?: boolean;
  closeOnEscape?: boolean;
  showCloseButton?: boolean;
  closeLabel?: string;
  restoreFocus?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  headerActions?: ReactNode;
  footer?: ReactNode;
  className?: string;
  bodyClassName?: string;
  'data-testid'?: string;
  children: ReactNode;
}

/**
 * Unified slide-out drawer shell (W4A):
 * - Left / right docking with `:where(.closure-app-drawer)` zero-specificity widths
 * - Registers in centralized `modalStackStore` with top-of-stack Escape handling
 * - Backdrop dismissal, focus entry + restoration, reduced-motion coverage
 */
export function AppDrawer({
  modalId,
  open,
  onClose,
  title,
  subtitle,
  iconName,
  side = 'right',
  size = 'md',
  surface = 'opaque',
  priority = 'dialog',
  closeOnBackdropClick = true,
  closeOnEscape = true,
  showCloseButton = true,
  closeLabel,
  restoreFocus = true,
  initialFocusRef,
  headerActions,
  footer,
  className,
  bodyClassName,
  'data-testid': testId,
  children,
}: AppDrawerProps) {
  const autoId = useId();
  const resolvedModalId = modalId ?? `app-drawer-${autoId}`;
  const titleId = `${autoId}-title`;
  const descriptionId = `${autoId}-description`;
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);

  const drawerRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) {
    setMounted(true);
  }

  const requestClose = useCallback(() => {
    onCloseRef.current();
  }, []);

  useModalStackRegistration(resolvedModalId, open, priority, requestClose);

  // Focus entry on open + focus restoration on close.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const active = document.activeElement;
      previousFocusRef.current = active instanceof HTMLElement ? active : null;
      const focusTarget = initialFocusRef?.current ?? drawerRef.current;
      focusTarget?.focus();
    } else if (!open && wasOpenRef.current && restoreFocus) {
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        const active = document.activeElement;
        if (!active || active === document.body || drawerRef.current?.contains(active)) {
          prev.focus();
        }
      }
    }
    wasOpenRef.current = open;
  }, [initialFocusRef, open, restoreFocus]);

  // Top-of-stack Escape listener.
  useEffect(() => {
    if (!open || !closeOnEscape || typeof window === 'undefined') return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (!useModalStackStore.getState().isTopModal(resolvedModalId)) return;
      if (document.querySelector('[role="alertdialog"], [role="listbox"], [role="menu"]')) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      requestClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [closeOnEscape, open, requestClose, resolvedModalId]);

  if (!mounted) return null;

  const resolvedCloseLabel = closeLabel ?? t('fluent.close');
  const drawerClasses = [
    'closure-app-drawer',
    `closure-app-drawer--${side}`,
    `closure-app-drawer--${size}`,
    surface === 'acrylic' ? 'closure-acrylic' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Portal>
      <div
        className={`closure-app-drawer-root closure-app-drawer-root--${side}`}
        data-closure-drawer-root={resolvedModalId}
        data-closing={open ? undefined : 'true'}
        inert={!open || undefined}
      >
        <div
          className="closure-app-drawer-backdrop"
          aria-hidden="true"
          data-testid={testId ? `${testId}-backdrop` : undefined}
          onClick={() => {
            if (open && closeOnBackdropClick) requestClose();
          }}
        />
        <SlideIn
          visible={open}
          unmountOnExit
          from={side}
          distance={24}
          onMotionFinish={(_, data) => {
            if (data.direction === 'exit') setMounted(false);
          }}
        >
          <div
            ref={drawerRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            aria-describedby={subtitle ? descriptionId : undefined}
            tabIndex={-1}
            className={drawerClasses}
            data-side={side}
            data-closing={open ? undefined : 'true'}
            data-testid={testId}
          >
            <header className="closure-app-drawer__header">
              <div className="closure-app-drawer__heading">
                <div className="closure-app-dialog__title-row">
                  {iconName && (
                    <span className="closure-app-dialog__icon" aria-hidden="true">
                      <FluentIcon name={iconName} />
                    </span>
                  )}
                  <h2 id={titleId} className="closure-app-drawer__title">
                    {title}
                  </h2>
                </div>
                {subtitle && (
                  <p id={descriptionId} className="closure-app-drawer__subtitle">
                    {subtitle}
                  </p>
                )}
              </div>
              {(headerActions || showCloseButton) && (
                <div className="closure-app-drawer__header-actions">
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
              )}
            </header>

            <div className={['closure-app-drawer__body', bodyClassName].filter(Boolean).join(' ')}>
              {children}
            </div>

            {footer && <footer className="closure-app-drawer__footer">{footer}</footer>}
          </div>
        </SlideIn>
      </div>
    </Portal>
  );
}
