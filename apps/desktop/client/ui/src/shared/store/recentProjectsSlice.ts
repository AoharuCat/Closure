import type { StateCreator } from 'zustand';
import type { ProjectMeta } from './types';
import { storage } from './storage';
import { normalizeProjectPathForCompare, sameProjectPath } from './projectRunBusy';

const STORAGE_KEY = 'recent_projects';
const MAX_RECENT = 12;

function dedupeProjectsByPath(projects: readonly ProjectMeta[]): ProjectMeta[] {
  const seen = new Set<string>();
  const next: ProjectMeta[] = [];
  for (const project of projects) {
    const key = normalizeProjectPathForCompare(project.path);
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(project);
    if (next.length >= MAX_RECENT) break;
  }
  return next;
}

type SandboxCapableProject = ProjectMeta & { isSandboxShowcase?: boolean };

function isShowcaseRecentEntry(project: ProjectMeta | null | undefined): boolean {
  if (!project) return false;
  return (
    project.projectId === '00000' || Boolean((project as SandboxCapableProject).isSandboxShowcase)
  );
}

function loadInitial(): ProjectMeta[] {
  const raw = storage.get<ProjectMeta[]>(STORAGE_KEY, []);
  if (!Array.isArray(raw)) return [];
  const cleaned = dedupeProjectsByPath(
    raw.filter(
      (item): item is ProjectMeta =>
        Boolean(item) &&
        typeof item.name === 'string' &&
        typeof item.path === 'string' &&
        !isShowcaseRecentEntry(item),
    ),
  );
  if (cleaned.length !== raw.length) {
    persist(cleaned);
  }
  return cleaned;
}

function persist(projects: ProjectMeta[]): void {
  storage.set(STORAGE_KEY, projects);
}

export type RecentProjectsSlice = {
  recentProjects: ProjectMeta[];
  addRecentProject: (project: ProjectMeta) => void;
  removeRecentProject: (path: string) => void;
  replaceRecentProjects: (projects: ProjectMeta[]) => void;
  clearRecentProjects: () => void;
};

export const createRecentProjectsSlice: StateCreator<
  RecentProjectsSlice,
  [],
  [],
  RecentProjectsSlice
> = (set, get) => ({
  recentProjects: loadInitial(),

  addRecentProject(project) {
    if (isShowcaseRecentEntry(project)) return;
    const current = get().recentProjects;
    const filtered = current.filter((item) => !sameProjectPath(item.path, project.path));
    const next = dedupeProjectsByPath([project, ...filtered]);
    persist(next);
    set({ recentProjects: next });
  },

  removeRecentProject(path) {
    const next = get().recentProjects.filter((item) => !sameProjectPath(item.path, path));
    persist(next);
    set({ recentProjects: next });
  },

  replaceRecentProjects(projects) {
    const next = dedupeProjectsByPath(projects.filter((item) => !isShowcaseRecentEntry(item)));
    persist(next);
    set({ recentProjects: next });
  },

  clearRecentProjects() {
    persist([]);
    set({ recentProjects: [] });
  },
});
