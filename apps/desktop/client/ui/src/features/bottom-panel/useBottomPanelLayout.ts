import { useEffect } from 'react';
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useBottomPanelResize } from '../../shared/hooks/usePanelResize';

interface BottomPanelMaximizedState {
  maximized: boolean;
  setMaximized: (next: boolean) => void;
  toggleMaximized: () => void;
}

export const useBottomPanelMaximizedStore = create<BottomPanelMaximizedState>((set) => ({
  maximized: false,
  setMaximized: (next) => set((s) => (s.maximized === next ? s : { maximized: next })),
  toggleMaximized: () => set((s) => ({ maximized: !s.maximized })),
}));

/**
 * Coordinates docked bottom panel height (persisted in panelsSlice), resize callback,
 * and session-only maximized state without touching panelsSlice.
 */
export function useBottomPanelLayout() {
  const { bottomPanelHeight, bottomPanelOpen, projectPath } = useAppStore(
    useShallow((s) => ({
      bottomPanelHeight: s.bottomPanelHeight,
      bottomPanelOpen: s.bottomPanelOpen,
      projectPath: s.currentProject?.path ?? null,
    })),
  );
  const handleResize = useBottomPanelResize();
  const maximized = useBottomPanelMaximizedStore((s) => s.maximized);
  const setMaximized = useBottomPanelMaximizedStore((s) => s.setMaximized);
  const toggleMaximized = useBottomPanelMaximizedStore((s) => s.toggleMaximized);

  useEffect(() => {
    if (!bottomPanelOpen) {
      setMaximized(false);
    }
  }, [bottomPanelOpen, setMaximized]);

  useEffect(() => {
    setMaximized(false);
  }, [projectPath, setMaximized]);

  return {
    bottomPanelHeight,
    handleResize,
    maximized,
    setMaximized,
    toggleMaximized,
  };
}
