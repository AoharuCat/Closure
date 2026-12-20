import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStore } from 'zustand/vanilla';
import {
  createRecentProjectsSlice,
  type RecentProjectsSlice,
} from '../src/shared/store/recentProjectsSlice';
import { storage } from '../src/shared/store/storage';
import type { ProjectMeta } from '../src/shared/store/types';

type SandboxProjectMeta = ProjectMeta & { isSandboxShowcase?: boolean };

const STORAGE_KEY = 'recent_projects';

function makeProject(overrides: Partial<SandboxProjectMeta> = {}): SandboxProjectMeta {
  return {
    name: 'Normal Novel',
    path: 'C:/novels/normal-novel',
    projectId: 'proj-10001',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function createSliceStore() {
  return createStore<RecentProjectsSlice>()((set, get, api) =>
    createRecentProjectsSlice(set, get, api),
  );
}

describe('G4b: 00000 sandbox showcase never enters recentProjects or localStorage', () => {
  beforeEach(() => {
    storage.remove(STORAGE_KEY);
  });

  afterEach(() => {
    storage.remove(STORAGE_KEY);
  });

  it('loadInitial auto-cleans dirty localStorage containing projectId 00000 or isSandboxShowcase=true', () => {
    const valid = makeProject({
      name: 'Real Book',
      path: 'C:/novels/real-book',
      projectId: 'bk-1',
    });
    const sandboxById = makeProject({
      name: 'Showcase Demo',
      path: 'C:/app/resources/showcase-project',
      projectId: '00000',
    });
    const sandboxByFlag = makeProject({
      name: 'Flagged Sandbox',
      path: 'C:/app/resources/flagged-demo',
      projectId: 'bk-flag',
      isSandboxShowcase: true,
    });

    storage.set(STORAGE_KEY, [sandboxById, valid, sandboxByFlag]);

    const store = createSliceStore();
    expect(store.getState().recentProjects).toEqual([valid]);

    const persisted = storage.get<SandboxProjectMeta[]>(STORAGE_KEY, []);
    expect(persisted).toEqual([valid]);
    expect(persisted.some((p) => p.projectId === '00000' || p.isSandboxShowcase)).toBe(false);
  });

  it('addRecentProject blocks projectId 00000 and isSandboxShowcase=true while accepting regular projects', () => {
    const store = createSliceStore();
    const regular = makeProject({ name: 'Book A', path: 'C:/novels/book-a', projectId: 'bk-a' });
    const sandboxById = makeProject({
      name: 'Demo 00000',
      path: 'C:/novels/demo-00000',
      projectId: '00000',
    });
    const sandboxByFlag = makeProject({
      name: 'Demo Flag',
      path: 'C:/novels/demo-flag',
      projectId: 'bk-999',
      isSandboxShowcase: true,
    });

    store.getState().addRecentProject(sandboxById);
    expect(store.getState().recentProjects).toEqual([]);
    expect(storage.get<SandboxProjectMeta[]>(STORAGE_KEY, [])).toEqual([]);

    store.getState().addRecentProject(regular);
    store.getState().addRecentProject(sandboxByFlag);
    expect(store.getState().recentProjects).toEqual([regular]);
    expect(storage.get<SandboxProjectMeta[]>(STORAGE_KEY, [])).toEqual([regular]);

    // Re-hydrating a fresh store confirms 00000 never leaked into storage
    const rehydrated = createSliceStore();
    expect(rehydrated.getState().recentProjects).toEqual([regular]);
  });

  it('replaceRecentProjects strips 00000 and isSandboxShowcase=true before persisting', () => {
    const store = createSliceStore();
    const bookA = makeProject({ name: 'Book A', path: 'C:/novels/a', projectId: 'bk-a' });
    const bookB = makeProject({ name: 'Book B', path: 'C:/novels/b', projectId: 'bk-b' });
    const sandbox = makeProject({ name: 'Showcase', path: 'C:/novels/00000', projectId: '00000' });
    const flagged = makeProject({
      name: 'Showcase Flag',
      path: 'C:/novels/flagged',
      projectId: 'bk-f',
      isSandboxShowcase: true,
    });

    store.getState().replaceRecentProjects([sandbox, bookA, flagged, bookB]);

    expect(store.getState().recentProjects).toEqual([bookA, bookB]);
    const persisted = storage.get<SandboxProjectMeta[]>(STORAGE_KEY, []);
    expect(persisted).toEqual([bookA, bookB]);
  });
});
