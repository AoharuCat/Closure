import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { FluentIcon } from '../fluent';
import { ContentTransition, SpringCollapse } from '../motion';

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === 'function') ref(value);
  else if (ref) (ref as { current: T | null }).current = value;
}

/* ── PanelToolbar ─────────────────────────────────────────────────────────── */

export type PanelToolbarProps = HTMLAttributes<HTMLDivElement>;
/** Optional 36px strip under the header for search / filter / view switches (Fluent small controls). */
export function PanelToolbar({ className, ...rest }: PanelToolbarProps) {
  return <div {...rest} className={cx('closure-panel__toolbar', className)} />;
}

/* ── PanelBody ────────────────────────────────────────────────────────────── */

export type ScrollEdges = { top: boolean; bottom: boolean };
/** Which fade masks to show: only when content overflows and is scrolled away from that edge. */
export function computeScrollEdges(
  el: Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'>,
): ScrollEdges {
  const overflow = el.scrollHeight - el.clientHeight;
  if (overflow <= 1) return { top: false, bottom: false };
  return { top: el.scrollTop > 1, bottom: el.scrollTop < overflow - 1 };
}

export type PanelBodyProps = HTMLAttributes<HTMLDivElement> & {
  /** Edge fade masks while scrollable (default true). */
  fadeEdges?: boolean;
  /** Remove the default 12px/8px padding (e.g. for full-bleed trees/lists). */
  flush?: boolean;
  /**
   * Optional state key (e.g. `'loading' | 'empty' | 'ready'`). When provided,
   * content transitions gently via `ContentTransition` (pure opacity, zero shift).
   */
  stateKey?: string;
};

/**
 * Scroll area. Shows top/bottom fade masks only while content actually overflows
 * (`data-scroll-top` / `data-scroll-bottom`), re-evaluated on scroll, resize and
 * content changes. Forwards its ref so callers can drive scrolling.
 */
export const PanelBody = forwardRef<HTMLDivElement, PanelBodyProps>(function PanelBody(
  { fadeEdges = true, flush = false, stateKey, className, onScroll, children, ...rest },
  ref,
) {
  const localRef = useRef<HTMLDivElement | null>(null);
  const [edges, setEdges] = useState<ScrollEdges>({ top: false, bottom: false });

  const update = useCallback(() => {
    const el = localRef.current;
    if (!el || !fadeEdges) return;
    const next = computeScrollEdges(el);
    setEdges((prev) => (prev.top === next.top && prev.bottom === next.bottom ? prev : next));
  }, [fadeEdges]);

  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      localRef.current = node;
      assignRef(ref, node);
    },
    [ref],
  );

  useEffect(() => {
    const el = localRef.current;
    if (!el || !fadeEdges) return;
    update();
    const cleanups: Array<() => void> = [];
    if (typeof ResizeObserver === 'function') {
      const resize = new ResizeObserver(update);
      const observeAll = () => {
        resize.disconnect();
        resize.observe(el);
        Array.from(el.children).forEach((child) => resize.observe(child));
      };
      observeAll();
      cleanups.push(() => resize.disconnect());
      if (typeof MutationObserver === 'function') {
        const mutation = new MutationObserver(() => {
          observeAll();
          update();
        });
        mutation.observe(el, { childList: true });
        cleanups.push(() => mutation.disconnect());
      }
    } else if (typeof MutationObserver === 'function') {
      const mutation = new MutationObserver(update);
      mutation.observe(el, { childList: true, subtree: true, characterData: true });
      cleanups.push(() => mutation.disconnect());
    }
    return () => cleanups.forEach((fn) => fn());
  }, [fadeEdges, update]);

  return (
    <div
      {...rest}
      ref={setRef}
      onScroll={(event) => {
        update();
        onScroll?.(event);
      }}
      data-scroll-top={fadeEdges && edges.top ? 'true' : undefined}
      data-scroll-bottom={fadeEdges && edges.bottom ? 'true' : undefined}
      className={cx('closure-panel__body', flush && 'closure-panel__body--flush', className)}
    >
      {stateKey !== undefined ? (
        <ContentTransition transitionKey={stateKey} distance={0} className="closure-panel__state">
          {children}
        </ContentTransition>
      ) : (
        children
      )}
    </div>
  );
});

/* ── PanelSection ─────────────────────────────────────────────────────────── */

export type PanelSectionProps = Omit<HTMLAttributes<HTMLDivElement>, 'title'> & {
  title: ReactNode;
  count?: ReactNode;
  /** Controls rendered on the header's trailing edge (outside the toggle button). */
  actions?: ReactNode;
  /** Uncontrolled initial state (default true). */
  defaultOpen?: boolean;
  /** Controlled state. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Non-collapsible section: plain heading, always open. */
  collapsible?: boolean;
};

/**
 * Collapsible section: 12px semibold secondary heading + rotating chevron; the
 * header is a native button (`aria-expanded`, Enter/Space), the body animates with
 * `CollapseMotion` and leaves the DOM when collapsed.
 */
export function PanelSection({
  title,
  count,
  actions,
  defaultOpen = true,
  open: openProp,
  onOpenChange,
  collapsible = true,
  className,
  children,
  ...rest
}: PanelSectionProps) {
  const [openState, setOpenState] = useState(defaultOpen);
  const controlled = openProp !== undefined;
  const open = !collapsible || (controlled ? openProp : openState);
  const baseId = useId();
  const headerId = `${baseId}-header`;
  const bodyId = `${baseId}-body`;
  const toggle = () => {
    const next = !open;
    if (!controlled) setOpenState(next);
    onOpenChange?.(next);
  };
  const label = (
    <>
      <span className="closure-panel-section__title">{title}</span>
      {count !== undefined && count !== null && count !== false && (
        <span className="closure-panel__count">{count}</span>
      )}
    </>
  );
  return (
    <div
      {...rest}
      className={cx('closure-panel-section', className)}
      data-open={open ? 'true' : 'false'}
    >
      <div className="closure-panel-section__header">
        {collapsible ? (
          <button
            type="button"
            id={headerId}
            className="closure-panel-section__toggle"
            aria-expanded={open}
            aria-controls={open ? bodyId : undefined}
            onClick={toggle}
          >
            <FluentIcon name="chevronRight" className="closure-panel-section__chevron" />
            {label}
          </button>
        ) : (
          <div
            id={headerId}
            className="closure-panel-section__toggle closure-panel-section__toggle--static"
          >
            {label}
          </div>
        )}
        {actions && <div className="closure-panel-section__actions">{actions}</div>}
      </div>
      <SpringCollapse
        open={open}
        id={bodyId}
        className="closure-panel-section__body"
        contentClassName="closure-panel-section__content"
        role="group"
        aria-labelledby={headerId}
      >
        {children}
      </SpringCollapse>
    </div>
  );
}

/* ── PanelRow ─────────────────────────────────────────────────────────────── */

export type PanelRowProps = HTMLAttributes<HTMLElement> & {
  /** Root element (default `div`). `button` renders a native button. */
  as?: 'div' | 'li' | 'button' | 'a';
  icon?: ReactNode;
  /** Secondary line (renders the two-line layout). */
  description?: ReactNode;
  /** Trailing metadata (count, time, badge). */
  meta?: ReactNode;
  /** Hover/focus-revealed trailing actions. */
  actions?: ReactNode;
  selected?: boolean;
  /** 28px instead of 32px. */
  compact?: boolean;
  disabled?: boolean;
  href?: string;
  children?: ReactNode;
};

/**
 * Standard row: 32px (compact 28px), 4px radius, hover fill, selected = fill +
 * left accent indicator, focus ring. Semantics (role / aria-selected /
 * aria-current) stay with the caller via passthrough; `selected` only styles.
 * With `onClick` on a non-button root it becomes keyboard operable (Enter/Space)
 * unless the caller supplies its own `role`/`tabIndex`/`onKeyDown`.
 */
export const PanelRow = forwardRef<HTMLElement, PanelRowProps>(function PanelRow(
  {
    as: Root = 'div',
    icon,
    description,
    meta,
    actions,
    selected,
    compact,
    disabled,
    href,
    className,
    children,
    onClick,
    onKeyDown,
    ...rest
  },
  ref,
) {
  const isNative = Root === 'button' || Root === 'a';
  const clickable = Boolean(onClick) && !disabled;
  const keyboardProps =
    clickable && !isNative
      ? {
          role: rest.role ?? 'button',
          tabIndex: rest.tabIndex ?? 0,
          onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
            onKeyDown?.(event);
            if (event.defaultPrevented || event.target !== event.currentTarget) return;
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              (event.currentTarget as HTMLElement).click();
            }
          },
        }
      : { onKeyDown };
  return (
    <Root
      {...rest}
      {...keyboardProps}
      {...(Root === 'button' ? { type: 'button' as const, disabled } : {})}
      {...(Root === 'a' && !disabled ? { href } : {})}
      ref={ref as never}
      onClick={disabled ? undefined : onClick}
      aria-disabled={disabled && Root !== 'button' ? true : undefined}
      data-selected={selected ? 'true' : undefined}
      data-compact={compact ? 'true' : undefined}
      className={cx(
        'closure-panel-row',
        description != null && 'closure-panel-row--two-line',
        className,
      )}
    >
      {icon && (
        <span className="closure-panel-row__icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <span className="closure-panel-row__text">
        <span className="closure-panel-row__label">{children}</span>
        {description != null && (
          <span className="closure-panel-row__description">{description}</span>
        )}
      </span>
      {meta != null && <span className="closure-panel-row__meta">{meta}</span>}
      {actions != null && <span className="closure-panel-row__actions">{actions}</span>}
    </Root>
  );
});

/* ── PanelFooter ──────────────────────────────────────────────────────────── */

export type PanelFooterProps = HTMLAttributes<HTMLDivElement>;
/** Optional footer: secondary stats on the leading edge, primary action trailing. */
export function PanelFooter({ className, ...rest }: PanelFooterProps) {
  return <div {...rest} className={cx('closure-panel__footer', className)} />;
}
