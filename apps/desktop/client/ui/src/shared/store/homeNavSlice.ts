import type { StateCreator } from 'zustand';
import type { ActivePage } from './types';
import { registerProjectReset } from './resetRegistry';

export type HomeSection = 'projects' | 'materials' | 'decon' | 'craft';

export type GlobalHubPage = 'materials' | 'decon' | 'craft';

export type HomeNavSlice = {
  /** Active top-level view when no project is open (in-memory only, never persisted). */
  homeSection: HomeSection;
  setHomeSection: (section: HomeSection) => void;
  /** Route to a global hub page inside the open workspace or inside HomeShell. */
  navigateToGlobalOrWorkspacePage: (page: GlobalHubPage) => void;
};

type Deps = HomeNavSlice & {
  currentProject: { path: string } | null;
  setActivePage: (page: ActivePage) => void;
};

export const createHomeNavSlice: StateCreator<Deps, [], [], HomeNavSlice> = (set, get) => {
  registerProjectReset(() => {
    set({ homeSection: 'projects' });
  });

  return {
    homeSection: 'projects',
    setHomeSection: (section) => {
      if (get().homeSection === section) return;
      set({ homeSection: section });
    },
    navigateToGlobalOrWorkspacePage: (page) => {
      if (get().currentProject !== null) {
        get().setActivePage(page);
      } else {
        get().setHomeSection(page);
      }
    },
  };
};
