import { useLayoutEffect, useRef } from 'react';

/** Reserve the sticky dock's actual height in the settings scrollport, including errors and wrapped actions. */
export function useProviderActionClearance() {
  const dockRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const dock = dockRef.current;
    const scrollport = dock?.closest<HTMLElement>('.settings-dialog-page');
    if (!dock || !scrollport) return;
    const property = '--provider-action-dock-height';
    const previous = scrollport.style.getPropertyValue(property);
    const previousPriority = scrollport.style.getPropertyPriority(property);
    let ownedValue: string | undefined;
    let active = true;
    const measure = () => {
      if (!active) return;
      const height = dock.getBoundingClientRect().height;
      if (!Number.isFinite(height) || height < 0) return;
      const next = `${Math.ceil(height)}px`;
      if (next === ownedValue) return;
      scrollport.style.setProperty(property, next);
      ownedValue = next;
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(dock);
    window.addEventListener('resize', measure);
    return () => {
      active = false;
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      if (ownedValue !== undefined && scrollport.style.getPropertyValue(property) === ownedValue) {
        if (previous) scrollport.style.setProperty(property, previous, previousPriority);
        else scrollport.style.removeProperty(property);
      }
    };
  }, []);
  return dockRef;
}
