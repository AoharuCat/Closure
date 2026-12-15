import { AnimatePresence, m } from 'motion/react';
import { useState, type HTMLAttributes, type ReactNode } from 'react';
import { useMotionFeaturesReady } from './MotionProvider';
import { EASE_ENTER, EASE_EXIT, SHORT_LIST_LAYOUT_MAX, SPRING_GENTLE } from './presets';
import { useReducedMotion } from './reducedMotion';

export interface AnimatedShortListProps<T>
  extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
  /** Non-virtualized short list items. Never use on virtualized lists. */
  items: readonly T[];
  /** Stable key extractor for each item. */
  getKey: (item: T, index: number) => string | number;
  /** Item renderer. */
  renderItem: (item: T, index: number) => ReactNode;
  className?: string;
  /** Optional class applied to each item wrapper. */
  itemClassName?: string;
  /** Optional ARIA role applied to each item wrapper (e.g. `'listitem'` when root has `role="list"`). */
  itemRole?: string;
  /** Maximum item count eligible for `layout="position"` reflow (default `20`). */
  maxAnimatedItems?: number;
}

const ITEM_TRANSITION = {
  layout: SPRING_GENTLE,
  opacity: EASE_ENTER,
  y: EASE_ENTER,
} as const;

/**
 * Safe layout-reflow primitive for non-virtualized short lists (`<= 20` items).
 *
 * When `items.length <= maxAnimatedItems && !reduced`, animates item insert/remove
 * and sibling reflow via `AnimatePresence initial={false}` + `m.div layout="position"`
 * (`SPRING_GENTLE`). Automatically degrades to plain zero-`layout` rendering when
 * the item count exceeds `maxAnimatedItems` or reduced motion is active.
 */
export function AnimatedShortList<T>({
  items,
  getKey,
  renderItem,
  className,
  itemClassName,
  itemRole,
  maxAnimatedItems = SHORT_LIST_LAYOUT_MAX,
  ...rest
}: AnimatedShortListProps<T>) {
  const reduced = useReducedMotion();
  const motionReady = useMotionFeaturesReady();
  const [animateOnMount] = useState(motionReady);
  const shouldAnimate = !reduced && animateOnMount && items.length <= maxAnimatedItems;
  const rootClass = ['closure-animated-short-list', className].filter(Boolean).join(' ');
  const rowClass = ['closure-animated-short-list__item', itemClassName].filter(Boolean).join(' ');

  if (!shouldAnimate) {
    return (
      <div {...rest} className={rootClass} data-animated-short-list="static">
        {items.map((item, index) => (
          <div key={getKey(item, index)} role={itemRole} className={rowClass}>
            {renderItem(item, index)}
          </div>
        ))}
      </div>
    );
  }

  return (
    <div {...rest} className={rootClass} data-animated-short-list="animated">
      <AnimatePresence initial={false}>
        {items.map((item, index) => (
          <m.div
            key={getKey(item, index)}
            role={itemRole}
            className={rowClass}
            layout="position"
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4, transition: EASE_EXIT }}
            transition={ITEM_TRANSITION}
          >
            {renderItem(item, index)}
          </m.div>
        ))}
      </AnimatePresence>
    </div>
  );
}
