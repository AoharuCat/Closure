import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type Key,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type RefObject,
} from 'react';
import { observeElementOffset, useVirtualizer, type Virtualizer } from '@tanstack/react-virtual';

export const DEFAULT_VIRTUAL_THRESHOLD = 40;
const FALLBACK_ROW_ESTIMATE = 36;
const DEFAULT_JSDOM_FALLBACK_COUNT = 60;

export interface VirtualListHandle {
  scrollToIndex: (
    index: number,
    options?: { align?: 'auto' | 'start' | 'center' | 'end'; behavior?: 'auto' | 'smooth' },
  ) => void;
  getRange: () => { startIndex: number; endIndex: number; virtualized: boolean };
}

export interface UseVirtualWindowOptions {
  containerRef: RefObject<HTMLElement | null>;
  count: number;
  estimateSize: number | readonly number[] | ((index: number) => number);
  overscan?: number;
  threshold?: number;
  minViewportMultiple?: number;
  listRef?: RefObject<HTMLElement | null>;
  measureDynamic?: boolean;
  jsdomFallbackCount?: number;
}

export interface VirtualWindowState {
  startIndex: number;
  endIndex: number;
  padTop: number;
  padBottom: number;
  totalSize: number;
  virtualized: boolean;
  onScroll: () => void;
  measureElement: (el: HTMLElement | null) => void;
  scrollToIndex: VirtualListHandle['scrollToIndex'];
}

function measureListOffset(container: HTMLElement, list: HTMLElement | null | undefined): number {
  if (!list || list === container) return 0;
  let y = 0;
  let node: HTMLElement | null = list;
  while (node && node !== container) {
    y += node.offsetTop;
    node = node.offsetParent as HTMLElement | null;
  }
  return node === container ? y : 0;
}

function readViewportRect(el: HTMLElement): { width: number; height: number } {
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  return {
    width: Math.max(el.clientWidth || 0, rect ? Math.round(rect.width) : 0),
    height: Math.max(el.clientHeight || 0, rect ? Math.round(rect.height) : 0),
  };
}

function findScrollAncestor(el: HTMLElement | null): HTMLElement | null {
  let cur = el?.parentElement ?? null;
  while (cur) {
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const oy = window.getComputedStyle(cur).overflowY;
      if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

function resolveEstimate(
  estimateSize: UseVirtualWindowOptions['estimateSize'],
  index: number,
): number {
  const raw =
    typeof estimateSize === 'number'
      ? estimateSize
      : typeof estimateSize === 'function'
        ? estimateSize(index)
        : estimateSize[index];
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : FALLBACK_ROW_ESTIMATE;
}

/**
 * Canonical windowing hook backed by `@tanstack/react-virtual`.
 * Supports fixed & dynamic estimates, chrome offset (`listRef`), `scrollToIndex`,
 * and zero-layout jsdom fallback (`clientHeight === 0` renders cleanly instead of empty).
 */
export function useVirtualWindow(options: UseVirtualWindowOptions): VirtualWindowState {
  const {
    containerRef,
    count,
    estimateSize,
    overscan = 6,
    threshold = DEFAULT_VIRTUAL_THRESHOLD,
    minViewportMultiple = 1,
    listRef,
    measureDynamic = false,
    jsdomFallbackCount = Number.POSITIVE_INFINITY,
  } = options;

  const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [listOffset, setListOffset] = useState(0);
  const rectCbRef = useRef<((rect: { width: number; height: number }) => void) | null>(null);
  const offsetCbRef = useRef<((offset: number, isScrolling: boolean) => void) | null>(null);

  const totalEstimate = useMemo(() => {
    if (count <= 0) return 0;
    if (typeof estimateSize === 'number')
      return count * (estimateSize > 0 ? estimateSize : FALLBACK_ROW_ESTIMATE);
    let sum = 0;
    for (let i = 0; i < count; i += 1) sum += resolveEstimate(estimateSize, i);
    return sum;
  }, [count, estimateSize]);

  const syncMeasurements = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const rect = readViewportRect(el);
    setViewportHeight((prev) => (prev === rect.height ? prev : rect.height));
    const nextOffset = measureListOffset(el, listRef?.current);
    setListOffset((prev) => (prev === nextOffset ? prev : nextOffset));
    rectCbRef.current?.(rect);
    offsetCbRef.current?.(el.scrollTop, false);
  }, [containerRef, listRef]);

  useLayoutEffect(() => {
    syncMeasurements();
  }, [syncMeasurements, count, totalEstimate]);

  // Post-layout effect catches external parent refs attached/swapped after child layout effects (React 19).
  useEffect(() => {
    const el = containerRef.current;
    setScrollEl((prev) => (prev === el ? prev : el));
    if (!el) return;
    syncMeasurements();
    const onNativeScroll = () => syncMeasurements();
    el.addEventListener('scroll', onNativeScroll, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(syncMeasurements);
      ro.observe(el);
    }
    return () => {
      el.removeEventListener('scroll', onNativeScroll);
      ro?.disconnect();
    };
  }, [syncMeasurements, containerRef, count, totalEstimate, scrollEl]);

  const virtualized =
    count > 0 &&
    count >= threshold &&
    viewportHeight > 0 &&
    totalEstimate > viewportHeight * minViewportMultiple;

  const estimateFn = useCallback((i: number) => resolveEstimate(estimateSize, i), [estimateSize]);

  const observeRect = useCallback(
    (
      instance: Virtualizer<HTMLElement, Element>,
      cb: (rect: { width: number; height: number }) => void,
    ) => {
      rectCbRef.current = cb;
      const el = instance.scrollElement;
      if (!el) return;
      cb(readViewportRect(el));
      if (typeof ResizeObserver === 'undefined')
        return () => {
          rectCbRef.current = null;
        };
      const ro = new ResizeObserver(() => cb(readViewportRect(el)));
      ro.observe(el);
      return () => {
        ro.disconnect();
        if (rectCbRef.current === cb) rectCbRef.current = null;
      };
    },
    [],
  );

  const observeOffset = useCallback(
    (
      instance: Virtualizer<HTMLElement, Element>,
      cb: (offset: number, isScrolling: boolean) => void,
    ) => {
      const safeCb = (offset: number, isScrolling: boolean) => {
        // In jsdom scrollHeight is 0; pass isScrolling=false so virtual-core skips elementMax=0 overscroll clamping.
        const hasLayoutHeight = (instance.scrollElement?.scrollHeight ?? 0) > 0;
        cb(offset, isScrolling && hasLayoutHeight);
      };
      offsetCbRef.current = safeCb;
      const cleanup = observeElementOffset(instance, safeCb);
      return () => {
        if (offsetCbRef.current === safeCb) offsetCbRef.current = null;
        if (typeof cleanup === 'function') cleanup();
      };
    },
    [],
  );

  const virtualizer = useVirtualizer({
    count: virtualized ? count : 0,
    getScrollElement: () => containerRef.current ?? scrollEl,
    estimateSize: estimateFn,
    overscan,
    scrollMargin: listOffset,
    enabled: virtualized,
    useFlushSync: false,
    initialRect: { width: 0, height: viewportHeight },
    observeElementRect: observeRect,
    observeElementOffset: observeOffset,
    scrollToFn: (offset, { adjustments = 0, behavior }, instance) => {
      const el = instance.scrollElement;
      if (!el) return;
      const target = Math.max(0, offset + adjustments);
      if (typeof el.scrollTo === 'function') {
        el.scrollTo({ top: target, behavior });
      } else {
        try {
          el.scrollTop = target;
        } catch {
          /* read-only in mocked jsdom */
        }
      }
    },
  });

  useLayoutEffect(() => {
    if (virtualized && !measureDynamic) virtualizer.measure();
  }, [virtualized, measureDynamic, estimateFn, count, listOffset, virtualizer]);

  const measureElement = useCallback(
    (el: HTMLElement | null) => {
      if (!el || !virtualized || !measureDynamic) return;
      if (typeof el.getBoundingClientRect === 'function' && el.getBoundingClientRect().height <= 0)
        return;
      virtualizer.measureElement(el);
    },
    [virtualized, measureDynamic, virtualizer],
  );

  const scrollToIndex = useCallback<VirtualListHandle['scrollToIndex']>(
    (index, opts) => {
      if (count <= 0) return;
      const clamped = Math.max(0, Math.min(count - 1, index));
      if (virtualized) {
        const el = containerRef.current ?? scrollEl;
        if (el && el.scrollHeight <= 0) {
          const cached = virtualizer.measurementsCache[clamped];
          let start = cached?.start ?? 0;
          const size = cached?.size ?? resolveEstimate(estimateSize, clamped);
          if (!cached) {
            for (let i = 0; i < clamped; i += 1) start += resolveEstimate(estimateSize, i);
          }
          const align = opts?.align ?? 'auto';
          const maxOffset = Math.max(0, virtualizer.getTotalSize() - viewportHeight);
          const target = Math.max(
            0,
            Math.min(
              maxOffset,
              align === 'end'
                ? start + size - viewportHeight
                : align === 'center'
                  ? start - (viewportHeight - size) / 2
                  : start,
            ),
          );
          if (typeof el.scrollTo === 'function')
            el.scrollTo({ top: target, behavior: opts?.behavior });
          else {
            try {
              el.scrollTop = target;
            } catch {
              /* read-only in jsdom */
            }
          }
          return;
        }
        virtualizer.scrollToIndex(clamped, opts);
        return;
      }
      const root = listRef?.current ?? containerRef.current;
      root
        ?.querySelector<HTMLElement>(`[data-vlist-index="${clamped}"]`)
        ?.scrollIntoView?.({ block: opts?.align === 'center' ? 'center' : 'nearest' });
    },
    [count, virtualized, virtualizer, listRef, containerRef, scrollEl, viewportHeight],
  );

  if (count <= 0) {
    return {
      startIndex: 0,
      endIndex: -1,
      padTop: 0,
      padBottom: 0,
      totalSize: 0,
      virtualized: false,
      onScroll: syncMeasurements,
      measureElement,
      scrollToIndex,
    };
  }
  if (!virtualized) {
    const capped =
      viewportHeight <= 0 && count >= threshold && Number.isFinite(jsdomFallbackCount)
        ? Math.min(count, Math.max(1, jsdomFallbackCount))
        : count;
    return {
      startIndex: 0,
      endIndex: capped - 1,
      padTop: 0,
      padBottom: 0,
      totalSize: totalEstimate,
      virtualized: false,
      onScroll: syncMeasurements,
      measureElement,
      scrollToIndex,
    };
  }

  const vItems = virtualizer.getVirtualItems();
  if (vItems.length === 0) {
    const fallbackEnd = Math.min(count - 1, Math.max(overscan * 2, 16));
    return {
      startIndex: 0,
      endIndex: fallbackEnd,
      padTop: 0,
      padBottom: Math.max(0, totalEstimate - (fallbackEnd + 1) * resolveEstimate(estimateSize, 0)),
      totalSize: virtualizer.getTotalSize() || totalEstimate,
      virtualized: true,
      onScroll: syncMeasurements,
      measureElement,
      scrollToIndex,
    };
  }
  const first = vItems[0]!;
  const last = vItems[vItems.length - 1]!;
  const totalSize = virtualizer.getTotalSize();
  return {
    startIndex: first.index,
    endIndex: Math.min(count - 1, last.index),
    padTop: Math.max(0, Math.round(first.start - listOffset)),
    padBottom: Math.max(0, Math.round(totalSize - (last.end - listOffset))),
    totalSize,
    virtualized: true,
    onScroll: syncMeasurements,
    measureElement,
    scrollToIndex,
  };
}

export interface VirtualListProps<T> extends Omit<HTMLAttributes<HTMLElement>, 'children'> {
  items: readonly T[];
  renderItem: (
    item: T,
    index: number,
    meta: { measureRef?: (el: HTMLElement | null) => void; virtualized: boolean },
  ) => ReactNode;
  getItemKey?: (item: T, index: number) => Key;
  estimateSize: number | readonly number[] | ((index: number) => number);
  overscan?: number;
  threshold?: number;
  scrollElementRef?: RefObject<HTMLElement | null>;
  scrollMode?: 'self' | 'ancestor';
  as?: 'div' | 'ul' | 'none';
  /** Wrap each item in a measuring/focus host (default true for 'div', false for 'ul'/'none'). */
  wrapItems?: boolean;
  measureDynamic?: boolean;
  jsdomFallbackCount?: number;
  enableKeyboardNav?: boolean;
  onActiveIndexChange?: (index: number) => void;
  header?: ReactNode;
  footer?: ReactNode;
}

function VirtualListInner<T>(
  {
    items,
    renderItem,
    getItemKey,
    estimateSize,
    overscan = 6,
    threshold = DEFAULT_VIRTUAL_THRESHOLD,
    scrollElementRef,
    scrollMode = 'self',
    as = 'div',
    wrapItems,
    measureDynamic = false,
    jsdomFallbackCount = DEFAULT_JSDOM_FALLBACK_COUNT,
    enableKeyboardNav = false,
    onActiveIndexChange,
    header,
    footer,
    className,
    style,
    onKeyDown,
    ...rest
  }: VirtualListProps<T>,
  ref: Ref<VirtualListHandle>,
) {
  const ownRef = useRef<HTMLElement | null>(null);
  const ancestorRef = useRef<HTMLElement | null>(null);
  const [, setAncestorTick] = useState(0);
  useEffect(() => {
    if (scrollElementRef || scrollMode !== 'ancestor') return;
    const found = findScrollAncestor(ownRef.current);
    if (ancestorRef.current !== found) {
      ancestorRef.current = found;
      setAncestorTick((n) => n + 1);
    }
  }, [scrollElementRef, scrollMode, items.length]);

  const effectiveScrollRef = scrollElementRef ?? (scrollMode === 'ancestor' ? ancestorRef : ownRef);
  const effectiveListRef = scrollElementRef || scrollMode === 'ancestor' ? ownRef : undefined;

  const win = useVirtualWindow({
    containerRef: effectiveScrollRef,
    listRef: effectiveListRef,
    count: items.length,
    estimateSize,
    overscan,
    threshold,
    measureDynamic,
    jsdomFallbackCount,
  });

  useImperativeHandle(
    ref,
    () => ({
      scrollToIndex: win.scrollToIndex,
      getRange: () => ({
        startIndex: win.startIndex,
        endIndex: win.endIndex,
        virtualized: win.virtualized,
      }),
    }),
    [win.scrollToIndex, win.startIndex, win.endIndex, win.virtualized],
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLElement>) => {
      onKeyDown?.(e);
      if (!enableKeyboardNav || e.defaultPrevented || items.length === 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      const root = ownRef.current ?? effectiveScrollRef.current;
      const currentEl = target?.closest<HTMLElement>('[data-vlist-index]');
      const currentIdx = currentEl ? Number(currentEl.dataset.vlistIndex) : -1;
      const pageStep = Math.max(1, win.endIndex - win.startIndex - 2);
      let nextIdx: number | null = null;
      if (e.key === 'ArrowDown') nextIdx = Math.min(items.length - 1, currentIdx + 1);
      else if (e.key === 'ArrowUp') nextIdx = Math.max(0, currentIdx <= 0 ? 0 : currentIdx - 1);
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = items.length - 1;
      else if (e.key === 'PageDown')
        nextIdx = Math.min(items.length - 1, Math.max(0, currentIdx) + pageStep);
      else if (e.key === 'PageUp') nextIdx = Math.max(0, Math.max(0, currentIdx) - pageStep);
      if (nextIdx === null || nextIdx === currentIdx) return;
      e.preventDefault();
      win.scrollToIndex(nextIdx, { align: 'auto' });
      onActiveIndexChange?.(nextIdx);
      const focusTarget = () => {
        const el = root?.querySelector<HTMLElement>(`[data-vlist-index="${nextIdx}"]`);
        const focusable = el?.matches('button, [tabindex]')
          ? el
          : (el?.querySelector<HTMLElement>('button, [tabindex="0"], a[href]') ?? el);
        focusable?.focus?.();
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focusTarget);
      else focusTarget();
    },
    [onKeyDown, enableKeyboardNav, items.length, win, onActiveIndexChange, effectiveScrollRef],
  );

  const shouldWrap =
    wrapItems ?? (as === 'div' && (enableKeyboardNav || (win.virtualized && measureDynamic)));
  const SpacerTag = as === 'ul' ? 'li' : 'div';
  const spacerStyle = (height: number) => ({
    height,
    flexShrink: 0,
    ...(as === 'ul' ? { listStyle: 'none', padding: 0, margin: 0, border: 0 } : undefined),
  });

  const visibleNodes: ReactNode[] = [];
  if (items.length > 0 && win.endIndex >= win.startIndex) {
    for (let i = win.startIndex; i <= win.endIndex; i += 1) {
      const item = items[i]!;
      const key = getItemKey ? getItemKey(item, i) : i;
      const measureRef = win.virtualized && measureDynamic ? win.measureElement : undefined;
      const content = renderItem(item, i, { measureRef, virtualized: win.virtualized });
      visibleNodes.push(
        shouldWrap ? (
          <div
            key={key}
            data-index={i}
            data-vlist-index={i}
            tabIndex={enableKeyboardNav ? -1 : undefined}
            ref={measureRef}
          >
            {content}
          </div>
        ) : (
          content
        ),
      );
    }
  }

  const inner = (
    <>
      {header}
      {win.virtualized && win.padTop > 0 && (
        <SpacerTag aria-hidden="true" data-vlist-spacer="top" style={spacerStyle(win.padTop)} />
      )}
      {visibleNodes}
      {win.virtualized && win.padBottom > 0 && (
        <SpacerTag
          aria-hidden="true"
          data-vlist-spacer="bottom"
          style={spacerStyle(win.padBottom)}
        />
      )}
      {footer}
    </>
  );

  if (as === 'none') return inner;
  const isOwnScroll = !scrollElementRef && scrollMode === 'self';
  const Root = as;
  return (
    <Root
      {...rest}
      ref={ownRef as never}
      className={className}
      data-virtualized={win.virtualized ? 'true' : 'false'}
      style={isOwnScroll ? { overflowY: 'auto', ...style } : style}
      onScroll={isOwnScroll ? win.onScroll : rest.onScroll}
      onKeyDown={handleKeyDown}
    >
      {inner}
    </Root>
  );
}

export const VirtualList = forwardRef(VirtualListInner) as <T>(
  props: VirtualListProps<T> & { ref?: Ref<VirtualListHandle> },
) => ReactElement | null;
