// A successful canonical write must replace cached Overview metadata through
// shared document reads, without becoming a renderer edit or overwriting one.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { createProjectSlice, type ProjectSlice } from '../src/shared/store/projectSlice';
import {
  createRecentProjectsSlice,
  type RecentProjectsSlice,
} from '../src/shared/store/recentProjectsSlice';
import {
  installProjectSubscription,
  refreshProjectDocument,
} from '../src/shared/store/projectSubscription';
import { registerProjectReset } from '../src/shared/store/resetRegistry';
import { loadLastProject, persistLastProject } from '../src/shared/store/workspaceSession';
import type { ProjectMeta } from '../src/shared/store/types';

const canonicalMeta = {
  id: 'native-document',
  name: 'Canonical title',
  type: 'novel',
  version: 7,
  created_at: '2026-10-09T00:00:00.000Z',
  updated_at: '2026-10-09T01:00:00.000Z',
  logline: 'Canonical logline',
  synopsis: 'A complete canonical synopsis. '.repeat(20),
  genre: 'Mystery',
  theme: 'Trust',
  tone: 'Quiet',
  writing_style: 'Close third person',
  cover_image: 'cover.png',
  project_id: '12345',
} as const;
const cachedProject: ProjectMeta = {
  name: 'Cached title',
  path: 'C:\\Projects\\Novel',
  type: 'novel',
  projectId: '12345',
};
const doc = (meta: Record<string, unknown> = canonicalMeta) => ({ meta, novel: { chapters: [] } });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeStore() {
  const loadCreativeFields = vi.fn();
  const setNovelChapters = vi.fn();
  const restoreProjectTabs = vi.fn(async () => undefined);
  const setSaveStatus = vi.fn();
  const setLastSavedAt = vi.fn();
  const reset = vi.fn();
  registerProjectReset(reset);
  const store = create<ProjectSlice & RecentProjectsSlice>()((...args) => ({
    ...createProjectSlice(...args),
    ...createRecentProjectsSlice(...args),
    loadCreativeFields,
    setNovelChapters,
    restoreProjectTabs,
    setSaveStatus,
    setLastSavedAt,
    loadBgTasks: vi.fn(),
    hasDirtyFiles: () => false,
    chaptersMetaPending: false,
  }));
  installProjectSubscription(store);
  return {
    store,
    reset,
    loadCreativeFields,
    setNovelChapters,
    restoreProjectTabs,
    setSaveStatus,
    setLastSavedAt,
  };
}

const desktop = () => window.closureDesktop as any;
async function opened(store: ReturnType<typeof makeStore>['store'], project = cachedProject) {
  await store.getState().openProject(project);
  await vi.waitFor(() => expect(store.getState().projectDocumentHydrated).toBe(true));
}

describe('canonical project metadata hydration', () => {
  beforeEach(() => {
    localStorage.clear();
    Object.assign(window, {
      closureDesktop: {
        project: {
          loadProjectDocument: vi.fn(async () => doc()),
          saveProjectMeta: vi.fn(async () => ({ ok: true })),
        },
        fs: {
          pathExists: vi.fn(async () => true),
          readDirectory: vi.fn(async () => []),
          readFile: vi.fn(async () => null),
          wordCount: vi.fn(async () => 0),
        },
      },
    });
  });

  it('startup restore replaces the cached six fields and naming projections without a save', async () => {
    persistLastProject(cachedProject);
    const { store, reset, setSaveStatus, setLastSavedAt } = makeStore();
    store.getState().restoreLastProject();
    await vi.waitFor(() => expect(store.getState().projectDocumentHydrated).toBe(true));
    const expected = {
      path: cachedProject.path,
      type: 'novel',
      name: canonicalMeta.name,
      logline: canonicalMeta.logline,
      synopsis: canonicalMeta.synopsis,
      genre: canonicalMeta.genre,
      theme: canonicalMeta.theme,
      tone: canonicalMeta.tone,
      writingStyle: canonicalMeta.writing_style,
      coverImage: canonicalMeta.cover_image,
      projectId: '12345',
    };
    expect(store.getState().currentProject).toEqual(expected);
    expect(loadLastProject()).toEqual(expected);
    expect(store.getState().recentProjects).toEqual([expected]);
    expect(reset).toHaveBeenCalledTimes(1);
    await expect(store.getState().saveProject()).resolves.toEqual({ ok: true });
    await expect(store.getState().flushDirty()).resolves.toEqual({ failed: [] });
    expect(desktop().project.saveProjectMeta).not.toHaveBeenCalled();
    expect(setSaveStatus).not.toHaveBeenCalled();
    expect(setLastSavedAt).not.toHaveBeenCalled();
  });

  it('opening a partial recent card converges and updates its cache without reordering recents on refresh', async () => {
    const { store } = makeStore();
    store
      .getState()
      .replaceRecentProjects([
        { ...cachedProject, path: 'C:\\Other', name: 'Other' },
        cachedProject,
      ]);
    await opened(store, store.getState().recentProjects[1]);
    const before = store.getState().recentProjects.map((project) => project.path);
    desktop().project.loadProjectDocument.mockResolvedValue(
      doc({ ...canonicalMeta, name: 'Renamed canon' }),
    );
    await refreshProjectDocument(store, cachedProject.path, { hydrate: false });
    expect(store.getState().recentProjects.map((project) => project.path)).toEqual(before);
    expect(store.getState().recentProjects[0]).toMatchObject({
      name: 'Renamed canon',
      synopsis: canonicalMeta.synopsis,
    });
    expect(JSON.parse(localStorage.getItem('closure_recent_projects')!)[0].name).toBe(
      'Renamed canon',
    );
  });

  it('live refresh updates metadata without resetting the workspace or restoring tabs', async () => {
    const { store, reset, restoreProjectTabs } = makeStore();
    await opened(store);
    desktop().project.loadProjectDocument.mockResolvedValue(
      doc({ ...canonicalMeta, name: 'Applied live', logline: 'New logline' }),
    );
    await refreshProjectDocument(store, cachedProject.path, { hydrate: false });
    expect(store.getState().currentProject).toMatchObject({
      name: 'Applied live',
      logline: 'New logline',
    });
    expect(reset).toHaveBeenCalledTimes(1);
    expect(restoreProjectTabs).toHaveBeenCalledTimes(1);
    expect(desktop().project.saveProjectMeta).not.toHaveBeenCalled();
  });

  it('canonical absence clears optional content and cover instead of retaining cached values', async () => {
    const { store } = makeStore();
    await opened(store);
    const {
      logline: _l,
      synopsis: _s,
      genre: _g,
      theme: _h,
      tone: _t,
      writing_style: _w,
      cover_image: _c,
      project_id: _p,
      ...minimal
    } = canonicalMeta;
    desktop().project.loadProjectDocument.mockResolvedValue(doc(minimal));
    await refreshProjectDocument(store, cachedProject.path, { hydrate: false });
    expect(store.getState().currentProject).toMatchObject({
      name: minimal.name,
      path: cachedProject.path,
      type: cachedProject.type,
    });
    for (const key of [
      'logline',
      'synopsis',
      'genre',
      'theme',
      'tone',
      'writingStyle',
      'coverImage',
      'projectId',
    ]) {
      expect((store.getState().currentProject as any)[key]).toBeUndefined();
      expect((loadLastProject() as any)[key]).toBeUndefined();
    }
    store.getState().updateProjectMeta({ name: 'Author title without a registry ID' });
    await expect(store.getState().saveProject()).resolves.toEqual({ ok: true });
    expect(desktop().project.saveProjectMeta).toHaveBeenCalledWith(cachedProject.path, {
      name: 'Author title without a registry ID',
    });
    expect(desktop().project.saveProjectMeta.mock.calls.at(-1)?.[1]).not.toHaveProperty(
      'projectId',
    );
    await expect(store.getState().closeProject()).resolves.toEqual({ closed: true, failed: [] });
    await opened(store);
    expect(store.getState().currentProject?.path).toBe(cachedProject.path);
    expect(store.getState().currentProject?.projectId).toBeUndefined();
  });

  it('pending local metadata edits remain pending through a canonical refresh', async () => {
    const { store } = makeStore();
    await opened(store);
    store.getState().updateProjectMeta({ name: 'Unsaved title', logline: 'Unsaved logline' });
    await refreshProjectDocument(store, cachedProject.path, { hydrate: false });
    expect(store.getState().currentProject).toMatchObject({
      name: 'Unsaved title',
      logline: 'Unsaved logline',
    });
    expect(loadLastProject()).toMatchObject({ name: 'Unsaved title' });
    await store.getState().saveProject();
    expect(desktop().project.saveProjectMeta).toHaveBeenCalledTimes(1);
    expect(desktop().project.saveProjectMeta).toHaveBeenCalledWith(
      cachedProject.path,
      expect.objectContaining({ name: 'Unsaved title' }),
    );
  });

  it('an edit saved while a read is in flight still invalidates that old metadata snapshot', async () => {
    const { store } = makeStore();
    await opened(store);
    const read = deferred<ReturnType<typeof doc>>();
    desktop().project.loadProjectDocument.mockImplementationOnce(() => read.promise);
    const refreshing = refreshProjectDocument(store, cachedProject.path, { hydrate: false });
    store.getState().updateProjectMeta({ name: 'Newly saved title' });
    await store.getState().saveProject();
    read.resolve(doc({ ...canonicalMeta, name: 'Old read' }));
    await refreshing;
    expect(store.getState().currentProject?.name).toBe('Newly saved title');
    await store.getState().saveProject();
    expect(desktop().project.saveProjectMeta).toHaveBeenCalledTimes(1);
  });

  it('A to B to A rejects the first A read even though its path matches again', async () => {
    const { store, loadCreativeFields } = makeStore();
    const oldA = deferred<ReturnType<typeof doc>>();
    desktop().project.loadProjectDocument.mockImplementationOnce(() => oldA.promise);
    await store.getState().openProject(cachedProject);
    await opened(store, { ...cachedProject, path: 'C:\\Projects\\B', name: 'B' });
    desktop().project.loadProjectDocument.mockResolvedValue(
      doc({ ...canonicalMeta, name: 'Current A' }),
    );
    await opened(store);
    const loadsBeforeOldA = loadCreativeFields.mock.calls.length;
    oldA.resolve(doc({ ...canonicalMeta, name: 'Obsolete A' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getState().currentProject?.name).toBe('Current A');
    expect(loadCreativeFields).toHaveBeenCalledTimes(loadsBeforeOldA);
    expect(loadLastProject()?.name).toBe('Current A');
  });

  it('the newest same-project read wins over a slower earlier read', async () => {
    const { store, loadCreativeFields } = makeStore();
    await opened(store);
    const old = deferred<ReturnType<typeof doc>>();
    desktop().project.loadProjectDocument.mockImplementationOnce(() => old.promise);
    const first = refreshProjectDocument(store, cachedProject.path, { hydrate: false });
    desktop().project.loadProjectDocument.mockResolvedValue(
      doc({ ...canonicalMeta, name: 'Newest' }),
    );
    await refreshProjectDocument(store, cachedProject.path, { hydrate: false });
    const currentLoads = loadCreativeFields.mock.calls.length;
    old.resolve(doc({ ...canonicalMeta, name: 'Older' }));
    await first;
    expect(store.getState().currentProject?.name).toBe('Newest');
    expect(loadCreativeFields).toHaveBeenCalledTimes(currentLoads);
  });

  it('normalized same-path metadata refresh remains an update with the local path intact', async () => {
    const { store, reset } = makeStore();
    await opened(store);
    desktop().project.loadProjectDocument.mockResolvedValue(
      doc({ ...canonicalMeta, name: 'Normalized read' }),
    );
    await refreshProjectDocument(store, 'c:/projects/novel/', { hydrate: false });
    expect(store.getState().currentProject).toMatchObject({
      name: 'Normalized read',
      path: cachedProject.path,
    });
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('invalid or absent canonical metadata does not destroy a usable cached projection', async () => {
    const { store } = makeStore();
    await opened(store);
    const before = store.getState().currentProject;
    desktop().project.loadProjectDocument.mockResolvedValue(
      doc({ name: 'Partial malformed meta' }),
    );
    await refreshProjectDocument(store, cachedProject.path, { hydrate: false });
    expect(store.getState().currentProject).toBe(before);
    desktop().project.loadProjectDocument.mockResolvedValue(null);
    await refreshProjectDocument(store, cachedProject.path, { hydrate: false });
    expect(store.getState().currentProject).toBe(before);
    expect(desktop().project.saveProjectMeta).not.toHaveBeenCalled();
  });

  it('a superseded chapter read cannot publish over a newer document refresh', async () => {
    const { store, setNovelChapters } = makeStore();
    await opened(store);
    const oldDirectory = deferred<any[]>();
    desktop().fs.readDirectory.mockImplementationOnce(() => oldDirectory.promise);
    const first = refreshProjectDocument(store, cachedProject.path, { hydrate: false });
    await vi.waitFor(() => expect(desktop().fs.readDirectory).toHaveBeenCalledTimes(2));
    await refreshProjectDocument(store, cachedProject.path, { hydrate: false });
    const currentCalls = setNovelChapters.mock.calls.length;
    oldDirectory.resolve([]);
    await first;
    expect(setNovelChapters).toHaveBeenCalledTimes(currentCalls);
  });

  it('a superseded startup read lets the newer live refresh finish workspace hydration', async () => {
    const { store, restoreProjectTabs } = makeStore();
    const startup = deferred<ReturnType<typeof doc>>();
    desktop().project.loadProjectDocument.mockImplementationOnce(() => startup.promise);
    await store.getState().openProject(cachedProject);
    desktop().project.loadProjectDocument.mockResolvedValue(
      doc({ ...canonicalMeta, name: 'Latest startup state' }),
    );
    await refreshProjectDocument(store, cachedProject.path, { hydrate: false });
    const hydratedByNewest = store.getState().projectDocumentHydrated;
    startup.resolve(doc({ ...canonicalMeta, name: 'Old startup state' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(hydratedByNewest).toBe(true);
    expect(restoreProjectTabs).toHaveBeenCalledTimes(1);
    expect(store.getState().currentProject?.name).toBe('Latest startup state');
  });
});
