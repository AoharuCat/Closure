import '../styles/layout/toast.css';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Button,
  Portal,
  Toast as FluentToast,
  ToastFooter,
  ToastTitle,
  Toaster,
  makeStyles,
  mergeClasses,
  useId,
  useToastController,
  useThemeClassName,
  useFluent,
  useFocusVisible,
  useModalAttributes,
} from '@fluentui/react-components';
import { useToastStore } from '../store/toastStore';
import { useAppStore } from '../store/appStore';
import { useI18n } from '../i18n/useI18n';
import { isPrimaryMod, matchesKeyCode } from '../platform/macosShortcuts';
import { FluentIcon } from './fluent/icons';
import { Sparkle } from './motion/Sparkle';

const useStyles = makeStyles({
  toaster: {
    zIndex: 'var(--z-notification)',
    pointerEvents: 'none',
    maxWidth: 'calc(100vw - 32px)',
  },
  toast: { pointerEvents: 'auto', overflowWrap: 'anywhere' },
});

/**
 * W7b（R5.7 / design §7.5）：Toast 卡片 = 共享亚克力（materials.css 统一 8px 圆角 + 细描边）+
 * `closure-toast` 右侧滑入（notifications.css 浮层段，复用 motion.css 的 closure-slide-in-right；
 * Fluent ToastContainer 自带的高度展开/收起不动）；成功级别带一颗静态星芒（design §6 点缀
 * 预算允许位，aria-hidden，不进播报文本）。减少动态下即时。
 */
const TOAST_SURFACE_CLASS = 'closure-toast closure-acrylic';

/** The existing store remains the sole queue/timer; Fluent owns announcement and presentation. */
export function Toast() {
  const toasts = useToastStore((s) => s.toasts);
  const dismiss = useToastStore((s) => s.dismissToast);
  const locale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale);
  const styles = useStyles();
  const toasterId = useId('closure-toaster');
  const { dispatchToast, dismissToast } = useToastController(toasterId);
  const shown = useRef(new Set<string>());
  const toastNodes = useRef(new Map<string, HTMLElement>());
  const returnFocus = useRef<HTMLElement | null>(null);
  const themeClassName = useThemeClassName();
  const { dir } = useFluent();
  const focusVisibleRef = useFocusVisible<HTMLDivElement>();
  const { modalAttributes } = useModalAttributes({ trapFocus: true, alwaysFocusable: true });
  const [mountNode] = useState(() => document.createElement('div'));

  useLayoutEffect(() => {
    // Tabster's never-hide contract is deliberately limited to this top-level
    // feedback portal: modal validation/action notifications must stay accessible.
    // Ordinary application content remains hidden/trapped by the active dialog.
    mountNode.setAttribute('data-tabster-never-hide', '');
    mountNode.setAttribute('data-portal-node', 'true');
    mountNode.setAttribute('data-closure-toast-portal', '');
    for (const [name, value] of Object.entries(modalAttributes))
      mountNode.setAttribute(name, value);
    // Fluent's inline Toaster is absolutely positioned. Its own z-index is
    // insufficient when a later dialog portal paints a modal backdrop above
    // this portal; make the entire feedback portal the viewport layer.
    mountNode.style.position = 'fixed';
    mountNode.style.inset = '0';
    mountNode.style.zIndex = 'var(--z-notification)';
    mountNode.style.pointerEvents = 'none';
    // useThemeClassName carries FluentProvider's opaque background rule. This
    // full-viewport layer must paint nothing outside actual toast cards.
    mountNode.style.backgroundColor = 'transparent';
    document.body.appendChild(mountNode);
    focusVisibleRef.current = mountNode;
    return () => {
      focusVisibleRef.current = null;
      mountNode.remove();
    };
  }, [mountNode, focusVisibleRef, modalAttributes]);
  useLayoutEffect(() => {
    mountNode.className = themeClassName;
    mountNode.dir = dir;
  }, [mountNode, themeClassName, dir]);

  useEffect(() => {
    const current = new Set(toasts.map((item) => item.id));
    for (const id of shown.current) {
      if (!current.has(id)) {
        // Store expiry/actions dismiss through the controller, outside Fluent's
        // ToastTrigger. Restore only when the removed toast still owns focus;
        // an action that opened another dialog keeps that dialog's focus.
        if (
          toastNodes.current
            .get(id)
            ?.closest('[role="listitem"]')
            ?.contains(document.activeElement) &&
          returnFocus.current?.isConnected
        ) {
          returnFocus.current.focus();
        }
        dismissToast(id);
        shown.current.delete(id);
      }
    }
    for (const item of toasts) {
      if (shown.current.has(item.id)) continue;
      shown.current.add(item.id);
      dispatchToast(
        <FluentToast
          className={mergeClasses(styles.toast, TOAST_SURFACE_CLASS)}
          onClick={() => dismiss(item.id)}
          ref={(node) => {
            if (node) toastNodes.current.set(item.id, node);
            else toastNodes.current.delete(item.id);
          }}
        >
          <ToastTitle
            action={
              <Button
                appearance="transparent"
                size="small"
                icon={<FluentIcon name="close" />}
                aria-label={t('fluent.close')}
                onClick={(event) => {
                  event.stopPropagation();
                  dismiss(item.id);
                }}
              />
            }
          >
            {item.message}
            {item.level === 'success' && (
              <Sparkle className="closure-toast-sparkle" variant="filled" size="xs" />
            )}
          </ToastTitle>
          {(item.action || item.secondaryAction) && (
            <ToastFooter className="closure-toast-actions">
              {item.action && (
                <Button
                  appearance="primary"
                  size="small"
                  onClick={(event) => {
                    event.stopPropagation();
                    dismiss(item.id);
                    item.action!.onClick();
                  }}
                >
                  {item.action.label}
                </Button>
              )}
              {item.secondaryAction && (
                <Button
                  appearance="secondary"
                  size="small"
                  onClick={(event) => {
                    event.stopPropagation();
                    dismiss(item.id);
                    item.secondaryAction!.onClick();
                  }}
                >
                  {item.secondaryAction.label}
                </Button>
              )}
            </ToastFooter>
          )}
        </FluentToast>,
        // The legacy status region announced every level politely. Keep that
        // contract while Fluent owns the single live region and presentation.
        {
          toastId: item.id,
          intent: item.level,
          politeness: 'polite',
          timeout: -1,
          onStatusChange: (_, data) => {
            if (data.status === 'dismissed') dismiss(item.id);
          },
        },
      );
    }
  }, [toasts, dismiss, dispatchToast, dismissToast, styles.toast, t]);

  // Toaster's default portal only moves its cards; its live announcer stays inline.
  // Portal the entire inline Toaster so both remain accessible during a modal.
  return (
    <Portal mountNode={mountNode}>
      <Toaster
        inline
        toasterId={toasterId}
        position="bottom-end"
        className={styles.toaster}
        onFocusCapture={(event) => {
          if (
            event.relatedTarget instanceof HTMLElement &&
            !mountNode.contains(event.relatedTarget)
          ) {
            returnFocus.current = event.relatedTarget;
          }
        }}
        shortcuts={{
          focus: (event) =>
            isPrimaryMod(event) && event.shiftKey && !event.altKey && matchesKeyCode(event, 'M'),
        }}
      />
    </Portal>
  );
}
