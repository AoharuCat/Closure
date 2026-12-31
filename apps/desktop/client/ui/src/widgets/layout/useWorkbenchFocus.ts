import { useCallback, useLayoutEffect, useRef } from 'react';

export type WorkbenchFocusTarget = 'rail' | 'pane' | null;

/**
 * Coordinates focus handoff between the workbench pane and its collapsed rail button,
 * blurring any focused descendant before `inert` / collapse hides the pane.
 */
export function useWorkbenchFocus(workbenchVisible: boolean) {
  const paneRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLButtonElement>(null);
  const targetRef = useRef<WorkbenchFocusTarget>(null);

  const blurPaneDescendant = useCallback(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && paneRef.current?.contains(active)) {
      active.blur();
      return true;
    }
    return false;
  }, []);

  const prepareCollapse = useCallback(() => {
    if (blurPaneDescendant() && targetRef.current === null) {
      targetRef.current = 'rail';
    }
  }, [blurPaneDescendant]);

  const foldFromButton = useCallback(
    (trigger: HTMLElement, toggle: () => void) => {
      trigger.blur();
      blurPaneDescendant();
      targetRef.current = 'rail';
      toggle();
    },
    [blurPaneDescendant],
  );

  useLayoutEffect(() => {
    const target = targetRef.current;
    if (!workbenchVisible) {
      const hadFocusInsidePane = blurPaneDescendant();
      if (target === 'rail' || hadFocusInsidePane) railRef.current?.focus();
    } else if (target === 'pane') {
      paneRef.current?.focus();
    }
    targetRef.current = null;
  }, [workbenchVisible, blurPaneDescendant]);

  return { paneRef, railRef, targetRef, prepareCollapse, foldFromButton };
}
