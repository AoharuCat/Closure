import { vi } from 'vitest';
import { createStore } from 'zustand/vanilla';
import { createProjectSlice, type ProjectSlice } from '../src/shared/store/projectSlice';
import type { ProjectMeta } from '../src/shared/store/types';

export const projectReadMeta = {
  id: 'canonical-project',
  name: 'Canonical title',
  type: 'novel',
  version: 1,
  created_at: '2026-10-15T00:00:00.000Z',
  updated_at: '2026-10-15T00:00:00.000Z',
  project_id: '12345',
} as const;

/** Real read epochs/edit guards; only unrelated external slice actions are mocked. */
export function makeProjectReadStore(projectPath: string | null = null) {
  const calls = {
    loadCreativeFields: vi.fn(),
    setNovelChapters: vi.fn(),
    restoreProjectTabs: vi.fn(async () => undefined),
    refreshWordCount: vi.fn(async () => undefined),
    addRecentProject: vi.fn(),
    loadBgTasks: vi.fn(),
  };
  const store = createStore<ProjectSlice & typeof calls>()((...args) => ({
    ...createProjectSlice(...args),
    ...calls,
  }));
  const currentProject: ProjectMeta | null = projectPath
    ? { projectId: '12345', name: 'Cached title', path: projectPath, type: 'novel' }
    : null;
  store.setState({ currentProject });
  return { store, calls, rawState: store.getState };
}
