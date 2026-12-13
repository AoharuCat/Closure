import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';

export type TavernDropSide = 'before' | 'after';

export interface TavernDropTarget {
  index: number;
  side: TavernDropSide;
}

export interface UseTavernListDragReorderOptions {
  itemCount: number;
  disabled?: boolean;
  scrollContainerRef?: RefObject<HTMLElement | null>;
  onReorder: (fromIndex: number, toIndex: number) => void;
  onAnnounce?: (fromIndex: number, toIndex: number) => void;
}

const AUTO_SCROLL_EDGE_PX = 44;
const AUTO_SCROLL_STEP_PX = 12;

export function arrayMove<T>(list: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= list.length ||
    toIndex >= list.length ||
    fromIndex === toIndex
  ) {
    return [...list];
  }
  const next = [...list];
  const [moved] = next.splice(fromIndex, 1);
  if (moved !== undefined) {
    next.splice(toIndex, 0, moved);
  }
  return next;
}

/**
 * Zero-dependency handle-initiated drag & keyboard reorder hook tailored for VirtualList:
 * - Handle-only `draggable` prevents hijacking text selection or inner buttons.
 * - `onDragOver` only updates lightweight before/after drop indicator (no array churn).
 * - Atomic `onDrop` commit + smooth edge auto-scroll + `Alt+ArrowUp/Down` keyboard parity.
 */
export function useTavernListDragReorder({
  itemCount,
  disabled = false,
  scrollContainerRef,
  onReorder,
  onAnnounce,
}: UseTavernListDragReorderOptions) {
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropTarget, setDropTarget] = useState<TavernDropTarget | null>(null);
  const dragIndexRef = useRef<number | null>(null);
  const dropTargetRef = useRef<TavernDropTarget | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const scrollVelocityRef = useRef(0);

  const stopAutoScroll = useCallback(() => {
    scrollVelocityRef.current = 0;
    if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollRafRef.current);
    }
    scrollRafRef.current = null;
  }, []);

  const stepAutoScroll = useCallback(() => {
    const container = scrollContainerRef?.current;
    const velocity = scrollVelocityRef.current;
    if (!container || velocity === 0) {
      scrollRafRef.current = null;
      return;
    }
    container.scrollTop += velocity;
    if (typeof requestAnimationFrame === 'function') {
      scrollRafRef.current = requestAnimationFrame(stepAutoScroll);
    }
  }, [scrollContainerRef]);

  const updateEdgeAutoScroll = useCallback(
    (clientY: number) => {
      const container = scrollContainerRef?.current;
      if (!container) {
        stopAutoScroll();
        return;
      }
      const rect = container.getBoundingClientRect();
      let velocity = 0;
      if (clientY < rect.top + AUTO_SCROLL_EDGE_PX) {
        velocity = -AUTO_SCROLL_STEP_PX;
      } else if (clientY > rect.bottom - AUTO_SCROLL_EDGE_PX) {
        velocity = AUTO_SCROLL_STEP_PX;
      }
      scrollVelocityRef.current = velocity;
      if (velocity === 0) {
        stopAutoScroll();
      } else if (scrollRafRef.current === null && typeof requestAnimationFrame === 'function') {
        scrollRafRef.current = requestAnimationFrame(stepAutoScroll);
      }
    },
    [scrollContainerRef, stepAutoScroll, stopAutoScroll],
  );

  const clearDrag = useCallback(() => {
    stopAutoScroll();
    dragIndexRef.current = null;
    dropTargetRef.current = null;
    setDragIndex(null);
    setDropTarget(null);
  }, [stopAutoScroll]);

  useEffect(() => {
    if (disabled) clearDrag();
    return stopAutoScroll;
  }, [clearDrag, disabled, stopAutoScroll]);

  const commitMove = useCallback(
    (fromIndex: number, toIndex: number) => {
      if (disabled || itemCount <= 1) return;
      const clampedTo = Math.max(0, Math.min(itemCount - 1, toIndex));
      if (!Number.isInteger(fromIndex) || fromIndex < 0 || fromIndex >= itemCount) return;
      if (fromIndex === clampedTo) return;
      onReorder(fromIndex, clampedTo);
      onAnnounce?.(fromIndex, clampedTo);
    },
    [disabled, itemCount, onAnnounce, onReorder],
  );

  const getHandleProps = useCallback(
    (index: number) => ({
      draggable: !disabled && itemCount > 1,
      'aria-disabled': disabled || itemCount <= 1 ? true : undefined,
      onDragStart: (event: DragEvent<HTMLElement>) => {
        if (disabled || itemCount <= 1) {
          event.preventDefault();
          return;
        }
        event.stopPropagation();
        dragIndexRef.current = index;
        setDragIndex(index);
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', String(index));
        }
      },
      onDragEnd: clearDrag,
    }),
    [clearDrag, disabled, itemCount],
  );

  const getRowProps = useCallback(
    (index: number) => ({
      'data-reorder-index': index,
      'data-dragging': dragIndex === index ? 'true' : undefined,
      'data-drop-side': dropTarget?.index === index ? dropTarget.side : undefined,
      onDragOver: (event: DragEvent<HTMLElement>) => {
        if (disabled || dragIndexRef.current === null) return;
        event.preventDefault();
        if (event.dataTransfer) {
          event.dataTransfer.dropEffect = 'move';
        }
        const rect = event.currentTarget.getBoundingClientRect();
        const side: TavernDropSide =
          event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
        const prev = dropTargetRef.current;
        if (!prev || prev.index !== index || prev.side !== side) {
          const nextTarget: TavernDropTarget = { index, side };
          dropTargetRef.current = nextTarget;
          setDropTarget(nextTarget);
        }
        updateEdgeAutoScroll(event.clientY);
      },
      onDrop: (event: DragEvent<HTMLElement>) => {
        if (disabled) return;
        event.preventDefault();
        const rawTransfer = event.dataTransfer?.getData('text/plain') ?? '';
        const source =
          dragIndexRef.current ?? (rawTransfer !== '' ? Number(rawTransfer) : Number.NaN);
        const side = dropTargetRef.current?.index === index ? dropTargetRef.current.side : 'before';
        clearDrag();
        if (!Number.isInteger(source) || source < 0 || source >= itemCount) return;
        let destination = side === 'after' ? index + 1 : index;
        if (source < destination) destination -= 1;
        commitMove(source, destination);
      },
      onDragEnd: clearDrag,
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
        if (disabled || !event.altKey) return;
        const target = event.target as HTMLElement | null;
        if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        const delta = event.key === 'ArrowUp' ? -1 : 1;
        const nextIndex = index + delta;
        if (nextIndex < 0 || nextIndex >= itemCount) return;
        event.preventDefault();
        event.stopPropagation();
        const root = event.currentTarget.parentElement;
        commitMove(index, nextIndex);
        const refocus = () => {
          const el = (scrollContainerRef?.current ?? root)?.querySelector<HTMLElement>(
            `[data-reorder-index="${nextIndex}"]`,
          );
          el?.focus?.();
        };
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(refocus);
        } else {
          refocus();
        }
      },
    }),
    [
      clearDrag,
      commitMove,
      disabled,
      dragIndex,
      dropTarget,
      itemCount,
      scrollContainerRef,
      updateEdgeAutoScroll,
    ],
  );

  return {
    dragIndex,
    dropTarget,
    moveItem: commitMove,
    getHandleProps,
    getRowProps,
  };
}
