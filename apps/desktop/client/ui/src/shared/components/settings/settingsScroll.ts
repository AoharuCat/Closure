import { createContext, useContext } from 'react';

/**
 * Callback provided by `SettingsDialog` so sub-tabs and detail views inside a
 * settings page can reset the right-hand `.settings-dialog-page` scroll container
 * back to `scrollTop = 0` on tab/view changes.
 */
export const SettingsScrollResetContext = createContext<(() => void) | null>(null);

export function useSettingsScrollReset(): () => void {
  const resetFromDialog = useContext(SettingsScrollResetContext);
  return () => {
    if (resetFromDialog) {
      resetFromDialog();
      return;
    }
    if (typeof document !== 'undefined') {
      const container = document.querySelector<HTMLElement>('.settings-dialog-page');
      if (container) container.scrollTop = 0;
    }
  };
}
