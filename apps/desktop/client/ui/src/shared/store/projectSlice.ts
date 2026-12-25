import type { StateCreator } from 'zustand';
import type { ProjectMeta } from './types';
import { clearLastProject, loadLastProject, persistLastProject } from './workspaceSession';
import { projectMetaSchema } from '@closure/shared-contracts';
import { sameProjectPath } from './projectRunBusy';
import { runProjectResets } from './resetRegistry';
import { notifySandboxReadonly } from '../../features/tour/sandboxGuard';
import { gitIsRepo, gitStatusCount } from '../api/git';
import type { ProjectHydrationProgressEvent } from './chapterDiskDerivation';
import { callDesktop, callDesktopOptional, getDesktopBridge, getDesktopNamespace } from '../api/callDesktop';

let worktreeReloadHandler: ((projectPath: string) => Promise<void>) | null = null;

export function registerWorktreeReloadHandler(
  handler: (projectPath: string) => Promise<void>,
): void {
  worktreeReloadHandler = handler;
}

type ProjectWatchReleaseHandler = (
  expectedProjectPath?: string,
  options?: { forceUnwatch?: boolean },
) => Promise<void>;

const projectWatchReleaseHandlers = new WeakMap<object, ProjectWatchReleaseHandler>();

export function registerProjectWatchReleaseHandler(
  storeKey: object,
  handler: ProjectWatchReleaseHandler,
): void {
  projectWatchReleaseHandlers.set(storeKey, handler);
}

type SilentEpochSyncWrapper = (fn: () => void) => void;
const silentEpochSyncWrappers = new WeakMap<object, SilentEpochSyncWrapper>();
export function registerSilentEpochSyncWrapper(
  storeKey: object,
  wrapper: SilentEpochSyncWrapper,
): void {
  silentEpochSyncWrappers.set(storeKey, wrapper);
}

export type GitRepoStatusSnapshot = {
  projectPath: string | null;
  isRepo: boolean | null;
  dirtyCount: number;
  error: boolean;
};

type SandboxCapableProject = ProjectMeta & { isSandboxShowcase?: boolean };

export function isShowcaseSandboxProject(project: ProjectMeta | null | undefined): boolean {
  if (!project) return false;
  return (
    Boolean((project as SandboxCapableProject).isSandboxShowcase) || project.projectId === '00000'
  );
}

function invokeCloseShowcaseSandbox(): Promise<unknown> | undefined {
  const desktop = getDesktopBridge() as
    | (typeof window.closureDesktop & {
        closeShowcaseSandbox?: () => Promise<unknown>;
      })
    | undefined;
  return desktop?.system?.closeShowcaseSandbox?.();
}

async function releaseProjectWatch(
  storeKey: object,
  projectPath: string | null,
  forceUnwatch = false,
): Promise<void> {
  const releaseWatch = projectWatchReleaseHandlers.get(storeKey);
  if (releaseWatch) {
    await releaseWatch(projectPath ?? undefined, { forceUnwatch });
  } else if (forceUnwatch) {
    try {
      await callDesktopOptional('project', 'unwatchProject');
    } catch {
      /* Best-effort unwatch */
    }
  }
}

async function teardownShowcaseSandboxForExit(
  storeKey: object,
  projectPath: string | null,
): Promise<void> {
  await releaseProjectWatch(storeKey, projectPath, true);
  try {
    await invokeCloseShowcaseSandbox();
  } catch {
    /* Best-effort sandbox cleanup; never block exiting showcase. */
  }
}

export type ProjectMetaRead = {
  isCurrent: () => boolean;
  hydrate: (meta: unknown) => boolean;
};

export type ProjectSlice = {
  currentProject: ProjectMeta | null;
  projectDocumentHydrated: boolean;
  projectWordCount: number;
  projectOpenEpoch: number;
  activeHydrationEpoch: number | null;
  hydrationProgress: ProjectHydrationProgressEvent | null;
  projectWorktreeRevision: number;
  gitRepoStatus: GitRepoStatusSnapshot;
  openProject: (
    project: ProjectMeta,
  ) => Promise<{ opened: boolean; failed: string[]; error?: string }>;
  restoreLastProject: () => void;
  /** Update meta fields of the *current* project in place (name/logline/…)
   *  WITHOUT resetting projectDocumentHydrated or re-running the project-switch
   *  subscription. Used by the Overview editor so saving a rename can't be
   *  mistaken for a project switch (which would wipe creativeFields + reload
   *  the document and clobber in-flight Outline edits). */
  updateProjectMeta: (patch: Partial<ProjectMeta>) => void;
  /** Capture before reading canonical metadata; hydration is a clean cache update. */
  beginProjectMetaRead: (projectPath: string) => ProjectMetaRead | null;
  closeProject: () => Promise<{ closed: boolean; failed: string[]; error?: string }>;
  saveProject: () => Promise<{ ok: boolean; error?: string }>;
  /** Flush in-memory dirty edits to disk (open text tabs + chapter meta) so a
   *  subsequent on-disk read sees the latest content. */
  flushDirty: () => Promise<{ failed: string[]; error?: string }>;
  /** Read existing file/chapter/meta dirtiness after an async snapshot operation. */
  hasUnsavedProjectChanges: () => boolean;
  refreshWordCount: () => Promise<void>;
  setProjectOpenEpoch: (epoch: number) => void;
  setActiveHydrationEpoch: (epoch: number | null) => void;
  applyHydrationProgress: (evt: ProjectHydrationProgressEvent | null) => void;
  scheduleGitStatusRefresh: (delayMs?: number) => void;
  setGitDirtyCount: (count: number) => void;
  discardUnsavedChangesForGitCheckout: (projectPath: string) => void;
  reloadProjectAfterGitCheckout: (projectPath: string) => Promise<void>;
};

export const createProjectSlice: StateCreator<ProjectSlice, [], [], ProjectSlice> = (
  set,
  get,
  store,
) => {
  let openRequestToken = 0;
  let projectMetaPath: string | null = null;
  let projectMetaVersion = 0;
  let savedProjectMetaVersion = 0;
  let projectMetaScopeVersion = 0;
  let projectMetaReadVersion = 0;
  const dirtyMetaKeyVersions = new Map<keyof ProjectMeta, number>();
  // Single-flight flushDirty per project scope; savingOwner prevents stale aborts from clearing a newer project's status.
  let flushInFlight: Promise<{ failed: string[]; error?: string }> | null = null;
  let flushScopePath: string | null = null;
  let flushScopeVersion = 0;
  let savingOwner = 0;
  let gitStatusTimer: ReturnType<typeof setTimeout> | null = null;
  let gitStatusTargetPath: string | null = null;
  let gitStatusReadSeq = 0;
  let gitCheckoutReloadFlight: Promise<void> | null = null;
  let gitCheckoutReloadPath: string | null = null;
  const EMPTY_GIT_STATUS: GitRepoStatusSnapshot = {
    projectPath: null,
    isRepo: null,
    dirtyCount: 0,
    error: false,
  };
  const syncProjectMetaScope = (path: string | null, forceReset = false) => {
    if (!forceReset && sameProjectPath(projectMetaPath, path)) return;
    projectMetaPath = path;
    projectMetaScopeVersion += 1;
    projectMetaVersion = 0;
    savedProjectMetaVersion = 0;
    dirtyMetaKeyVersions.clear();
    gitStatusReadSeq += 1;
    if (gitStatusTimer !== null) {
      clearTimeout(gitStatusTimer);
      gitStatusTimer = null;
      gitStatusTargetPath = null;
    }
  };
  // Observe actual transitions, including A -> B -> A between read boundaries.
  store.subscribe((state) => syncProjectMetaScope(state.currentProject?.path ?? null));

  return {
    currentProject: null,
    projectDocumentHydrated: false,
    projectWordCount: 0,
    projectOpenEpoch: 0,
    activeHydrationEpoch: null,
    hydrationProgress: null,
    projectWorktreeRevision: 0,
    gitRepoStatus: EMPTY_GIT_STATUS,
    openProject: async (project) => {
      const requestToken = ++openRequestToken;
      const previousProject = get().currentProject;
      const previousPath = previousProject?.path ?? null;
      const previousWasSandbox = isShowcaseSandboxProject(previousProject);
      const nextIsSandbox = isShowcaseSandboxProject(project);
      syncProjectMetaScope(previousPath);
      const previousScope = projectMetaScopeVersion;
      const isSwitch = previousPath !== null && !sameProjectPath(previousPath, project.path);
      const isSamePathReopen = previousPath !== null && sameProjectPath(previousPath, project.path);
      const state = get() as any;
      const hasPendingMeta = projectMetaVersion > savedProjectMetaVersion;
      if (
        previousPath !== null &&
        !previousWasSandbox &&
        (isSwitch || isSamePathReopen) &&
        (state.hasDirtyFiles?.() ||
          hasPendingMeta ||
          state.chaptersMetaPending ||
          state.hasPendingSceneGraph?.())
      ) {
        const result = await get().flushDirty();
        if (result.failed.length > 0 || result.error) {
          return { opened: false, ...result };
        }
        if (
          requestToken !== openRequestToken ||
          projectMetaScopeVersion !== previousScope ||
          (get().currentProject?.path ?? null) !== previousPath
        ) {
          return { opened: false, failed: [] };
        }
      }
      if (isSwitch) {
        if (previousWasSandbox && !nextIsSandbox) {
          await teardownShowcaseSandboxForExit(store.getState, previousPath);
        } else {
          await releaseProjectWatch(store.getState, previousPath, previousWasSandbox);
        }
        if (
          requestToken !== openRequestToken ||
          projectMetaScopeVersion !== previousScope ||
          (get().currentProject?.path ?? null) !== previousPath
        ) {
          return { opened: false, failed: [] };
        }
      }
      if (isSamePathReopen) {
        syncProjectMetaScope(project.path ?? null, true);
        if (previousWasSandbox) state.discardUnsavedTabEdits?.();
        state.renewSceneGraphScope?.();
      }
      set((prev) => ({
        currentProject: project,
        projectDocumentHydrated: false,
        projectWordCount: 0,
        projectOpenEpoch: prev.projectOpenEpoch + 1,
        ...(isSamePathReopen ? { projectWorktreeRevision: prev.projectWorktreeRevision + 1 } : {}),
        hydrationProgress: null,
        activeHydrationEpoch: null,
        gitRepoStatus: EMPTY_GIT_STATUS,
      }));
      if (isSamePathReopen) {
        const projectApi = getDesktopNamespace('project');
        if (!projectApi?.openProjectShell && !projectApi?.loadProjectDocument)
          void (get() as { refreshSceneGraph?: () => unknown }).refreshSceneGraph?.();
      }
      syncProjectMetaScope(project.path ?? null);
      if (!nextIsSandbox) {
        persistLastProject(project);
        if (project.path) {
          void callDesktopOptional('project', 'touchProjectRegistration', {
              localFingerprint: project.path,
              coverImage: project.coverImage,
            })
            .catch(() => {});
        }
      }
      return { opened: true, failed: [] };
    },
    restoreLastProject: () => {
      if (get().currentProject) return;
      const project = loadLastProject();
      if (!project) return;
      // Tri-state reachability probe: explicit false or out-of-scope clears record; missing bridge/transient error preserves it.
      void (async () => {
        let reachable: boolean | undefined;
        try {
          reachable = await callDesktopOptional('fs', 'pathExists', project.path);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/Path outside allowed scope/i.test(msg)) {
            clearLastProject();
            return;
          }
          console.warn('[restoreLastProject] probe rejected (record kept):', msg);
          return;
        }
        if (reachable !== true) {
          if (reachable === false) clearLastProject();
          else console.warn('[restoreLastProject] pathExists bridge missing (record kept)');
          return;
        }
        if (get().currentProject) return;
        try {
          await get().openProject(project);
        } catch (err) {
          console.warn(
            '[restoreLastProject] openProject rejected:',
            err instanceof Error ? err.message : String(err),
          );
        }
      })();
    },
    updateProjectMeta: (patch) => {
      const current = get().currentProject;
      if (!current) return;
      if (isShowcaseSandboxProject(current)) {
        notifySandboxReadonly((get() as { resolvedLocale?: string }).resolvedLocale);
        return;
      }
      const next: SandboxCapableProject = {
        ...current,
        ...patch,
        ...(isShowcaseSandboxProject(current) ? { isSandboxShowcase: true } : {}),
      };
      if (JSON.stringify(next) === JSON.stringify(current)) return;
      syncProjectMetaScope(current.path ?? null);
      projectMetaVersion += 1;
      for (const key of Object.keys(patch) as Array<keyof ProjectMeta>) {
        if (!Object.is(current[key], next[key])) {
          dirtyMetaKeyVersions.set(key, projectMetaVersion);
        }
      }
      set({ currentProject: next });
      if (!isShowcaseSandboxProject(next)) {
        persistLastProject(next);
      }
    },
    beginProjectMetaRead: (projectPath) => {
      const current = get().currentProject;
      if (!sameProjectPath(current?.path, projectPath)) return null;
      syncProjectMetaScope(current?.path ?? null);
      const scopeVersion = projectMetaScopeVersion;
      const readVersion = ++projectMetaReadVersion;
      const editVersion = projectMetaVersion;
      const startedClean = editVersion <= savedProjectMetaVersion;
      const isCurrent = () =>
        projectMetaScopeVersion === scopeVersion &&
        projectMetaReadVersion === readVersion &&
        sameProjectPath(get().currentProject?.path, projectPath);
      return {
        isCurrent,
        hydrate(meta) {
          if (!isCurrent() || projectMetaVersion !== editVersion) return false;
          const parsed = projectMetaSchema.safeParse(meta);
          if (!parsed.success) return false;
          const canonical = parsed.data;
          const latest = get().currentProject!;
          const hasPendingLocal = !startedClean || projectMetaVersion > savedProjectMetaVersion;
          const canonicalMapped: Pick<
            ProjectMeta,
            | 'name'
            | 'logline'
            | 'synopsis'
            | 'genre'
            | 'theme'
            | 'tone'
            | 'writingStyle'
            | 'coverImage'
            | 'projectId'
          > = {
            name: canonical.name,
            logline: canonical.logline,
            synopsis: canonical.synopsis,
            genre: canonical.genre,
            theme: canonical.theme,
            tone: canonical.tone,
            writingStyle: canonical.writing_style,
            coverImage:
              canonical.cover_image ??
              (isShowcaseSandboxProject(latest) ? latest.coverImage : undefined),
            projectId: canonical.project_id,
          };
          const next: ProjectMeta = { ...latest };
          for (const [k, val] of Object.entries(canonicalMapped) as Array<
            [keyof typeof canonicalMapped, (typeof canonicalMapped)[keyof typeof canonicalMapped]]
          >) {
            if (hasPendingLocal && dirtyMetaKeyVersions.has(k)) continue;
            (next as Record<string, unknown>)[k] = val;
          }
          if (JSON.stringify(next) !== JSON.stringify(latest)) set({ currentProject: next });
          if (!isShowcaseSandboxProject(next)) {
            persistLastProject(next);
            const recents = get() as ProjectSlice & {
              recentProjects?: ProjectMeta[];
              replaceRecentProjects?: (projects: ProjectMeta[]) => void;
            };
            if (
              recents.recentProjects?.some((project) => sameProjectPath(project.path, projectPath))
            ) {
              recents.replaceRecentProjects?.(
                recents.recentProjects.map((project) =>
                  sameProjectPath(project.path, projectPath)
                    ? { ...project, ...next, path: project.path }
                    : project,
                ),
              );
            }
          }
          return !hasPendingLocal;
        },
      };
    },
    closeProject: async () => {
      const closeToken = ++openRequestToken;
      const closingProject = get().currentProject;
      const projectPath = closingProject?.path ?? null;
      const closingSandbox = isShowcaseSandboxProject(closingProject);
      const closingScope = projectMetaScopeVersion;
      if (!closingSandbox) {
        const result = await get().flushDirty();
        if (result.failed.length > 0 || result.error) return { closed: false, ...result };
        if (
          closeToken !== openRequestToken ||
          projectMetaScopeVersion !== closingScope ||
          (get().currentProject?.path ?? null) !== projectPath
        ) {
          return { closed: false, failed: [] };
        }
      }
      if (closingSandbox) {
        await teardownShowcaseSandboxForExit(store.getState, projectPath);
      } else if (projectPath !== null) {
        await releaseProjectWatch(store.getState, projectPath);
      }
      if (
        projectPath !== null &&
        (closeToken !== openRequestToken ||
          projectMetaScopeVersion !== closingScope ||
          (get().currentProject?.path ?? null) !== projectPath)
      ) {
        return { closed: false, failed: [] };
      }
      set((prev) => ({
        currentProject: null,
        projectDocumentHydrated: false,
        projectWordCount: 0,
        projectOpenEpoch: prev.projectOpenEpoch + 1,
        hydrationProgress: null,
        activeHydrationEpoch: null,
        gitRepoStatus: EMPTY_GIT_STATUS,
      }));
      syncProjectMetaScope(null);
      if (
        !closingSandbox ||
        (projectPath && sameProjectPath(loadLastProject()?.path ?? null, projectPath))
      ) {
        clearLastProject();
      }
      return { closed: true, failed: [] };
    },
    async saveProject() {
      const project = get().currentProject;
      if (!project?.path || isShowcaseSandboxProject(project)) return { ok: true };
      syncProjectMetaScope(project.path);
      const savingVersion = projectMetaVersion;
      if (savingVersion <= savedProjectMetaVersion) return { ok: true };
      const meta: Record<string, unknown> = {};
      const wireMap: Partial<
        Record<keyof ProjectMeta, { wireKey: string; emptyAsBlank?: boolean }>
      > = {
        name: { wireKey: 'name' },
        type: { wireKey: 'type' },
        logline: { wireKey: 'logline', emptyAsBlank: true },
        synopsis: { wireKey: 'synopsis', emptyAsBlank: true },
        genre: { wireKey: 'genre', emptyAsBlank: true },
        theme: { wireKey: 'theme', emptyAsBlank: true },
        writingStyle: { wireKey: 'writing_style', emptyAsBlank: true },
        tone: { wireKey: 'tone', emptyAsBlank: true },
        coverImage: { wireKey: 'coverImage', emptyAsBlank: true },
        projectId: { wireKey: 'projectId', emptyAsBlank: true },
      };
      const keysBeingSaved: Array<keyof ProjectMeta> = [];
      for (const [key, ver] of dirtyMetaKeyVersions.entries()) {
        if (ver > savingVersion) continue;
        const spec = wireMap[key];
        if (!spec) continue;
        keysBeingSaved.push(key);
        const val = project[key];
        meta[spec.wireKey] =
          val === undefined || val === null ? (spec.emptyAsBlank ? '' : null) : val;
      }
      if (keysBeingSaved.length === 0) {
        savedProjectMetaVersion = Math.max(savedProjectMetaVersion, savingVersion);
        return { ok: true };
      }
      if (!getDesktopNamespace('project')?.saveProjectMeta) {
        (get() as any).setSaveStatus?.('error');
        return { ok: false, error: 'project metadata bridge unavailable' };
      }
      try {
        const result = await callDesktop('project', 'saveProjectMeta', project.path, meta);
        if (!result?.ok) {
          console.warn('[project] metadata save failed:', result?.error);
          if (get().currentProject?.path === project.path) (get() as any).setSaveStatus?.('error');
          return { ok: false, error: result?.error ?? 'project metadata save failed' };
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn('[project] metadata save failed:', message);
        if (get().currentProject?.path === project.path) (get() as any).setSaveStatus?.('error');
        return { ok: false, error: message };
      }
      if (get().currentProject?.path === project.path && projectMetaPath === project.path) {
        savedProjectMetaVersion = Math.max(savedProjectMetaVersion, savingVersion);
        for (const key of keysBeingSaved) {
          if ((dirtyMetaKeyVersions.get(key) ?? 0) <= savingVersion) {
            dirtyMetaKeyVersions.delete(key);
          }
        }
        const state = get() as any;
        if (
          projectMetaVersion <= savedProjectMetaVersion &&
          !state.chaptersMetaPending &&
          !state.hasDirtyFiles?.() &&
          !state.hasPendingSceneGraph?.()
        ) {
          state.setLastSavedAt?.(Date.now());
          state.setSaveStatus?.('saved');
        }
      }
      return { ok: true };
    },
    hasUnsavedProjectChanges() {
      if (isShowcaseSandboxProject(get().currentProject)) return false;
      const state = get() as any;
      return (
        !!state.hasDirtyFiles?.() ||
        !!state.chaptersMetaPending ||
        !!state.hasPendingSceneGraph?.() ||
        (projectMetaPath === state.currentProject?.path &&
          projectMetaVersion > savedProjectMetaVersion)
      );
    },
    async flushDirty() {
      if (isShowcaseSandboxProject(get().currentProject)) return { failed: [] };
      const state = get() as any;
      const projectPath = state.currentProject?.path ?? null;
      syncProjectMetaScope(projectPath);
      const scopeVersion = projectMetaScopeVersion;
      // Persist dirty edits before disk reads (e.g. word count); share one in-flight attempt per scope.
      const hasDirtyFiles = !!state.hasDirtyFiles?.();
      const hasDirtyMeta =
        projectMetaPath === projectPath && projectMetaVersion > savedProjectMetaVersion;
      const hasDirtyChapters = !!state.chaptersMetaPending;
      const hasDirtyGraph = !!state.hasPendingSceneGraph?.();
      if (!hasDirtyFiles && !hasDirtyMeta && !hasDirtyChapters && !hasDirtyGraph)
        return { failed: [] };
      if (flushInFlight && flushScopePath === projectPath && flushScopeVersion === scopeVersion)
        return flushInFlight;

      const attempt = ++savingOwner;
      const isCurrent = () =>
        projectMetaScopeVersion === scopeVersion &&
        ((get() as any).currentProject?.path ?? null) === projectPath;
      const metaPending = () =>
        projectMetaPath === projectPath && projectMetaVersion > savedProjectMetaVersion;
      const settled = () => {
        const s = get() as any;
        return (
          !s.hasDirtyFiles?.() &&
          !s.chaptersMetaPending &&
          !metaPending() &&
          !s.hasPendingSceneGraph?.()
        );
      };

      type FlushOutcome =
        | { kind: 'saved' }
        | { kind: 'pending' }
        | { kind: 'switched' }
        | { kind: 'failed'; failed: string[]; error?: string };

      // One pass: text tabs → chapter meta → project meta, each step path-guarded.
      const flushOnce = async (): Promise<FlushOutcome> => {
        const s = get() as any;
        if (s.hasPendingSceneGraph?.()) {
          const saved = await s.flushSceneGraph?.();
          if (!isCurrent()) return { kind: 'switched' };
          if (!saved) {
            s.setSaveStatus?.('error');
            return {
              kind: 'failed',
              failed: ['scene_graph'],
              error: (get() as any).sceneGraphSaveError ?? 'scene-graph-save-failed',
            };
          }
        }
        if (s.hasDirtyFiles?.()) {
          const result = (await s.saveAllOpenFiles?.()) ?? { failed: [] };
          if (!isCurrent()) return { kind: 'switched' };
          if (result.failed.length > 0) {
            if (isCurrent()) s.setSaveStatus?.('error');
            return { kind: 'failed', failed: result.failed };
          }
        }
        if (!isCurrent()) return { kind: 'switched' };
        if ((get() as any).chaptersMetaPending) {
          const result = (await (get() as any).flushChaptersMeta?.()) ?? {
            ok: false,
            error: 'chapter metadata save unavailable',
          };
          if (!isCurrent()) return { kind: 'switched' };
          if (!result.ok) {
            if (isCurrent()) s.setSaveStatus?.('error');
            return {
              kind: 'failed',
              failed: [],
              error: result.error ?? 'chapter metadata save failed',
            };
          }
        }
        while (
          projectPath !== null &&
          isCurrent() &&
          projectMetaPath === projectPath &&
          projectMetaVersion > savedProjectMetaVersion
        ) {
          const result = await get().saveProject();
          if (!isCurrent()) return { kind: 'switched' };
          if (!result.ok) {
            if (isCurrent()) s.setSaveStatus?.('error');
            return {
              kind: 'failed',
              failed: [],
              error: result.error ?? 'project metadata save failed',
            };
          }
        }
        return { kind: 'saved' };
      };

      const run = async (): Promise<{ failed: string[]; error?: string }> => {
        (get() as any).setSaveStatus?.('saving');
        try {
          // Bounded catch-up passes for edits made mid-flush.
          let outcome: FlushOutcome = { kind: 'saved' };
          for (let round = 0; round < 4; round++) {
            if (settled()) break;
            outcome = await flushOnce();
            if (outcome.kind !== 'saved') break;
          }
          if (outcome.kind === 'saved' && !settled()) outcome = { kind: 'pending' };
          switch (outcome.kind) {
            case 'switched':
              if (
                savingOwner === attempt &&
                (get() as any).saveStatus === 'saving' &&
                !(flushInFlight && flushScopePath === ((get() as any).currentProject?.path ?? null))
              ) {
                savingOwner = 0;
                (get() as any).setSaveStatus?.('idle');
              }
              return { failed: [], error: 'project changed during save' };
            case 'failed':
              return { failed: outcome.failed, error: outcome.error };
            case 'pending':
              // Writes succeeded without I/O failure; continuous typing simply left newer dirty edits
              // for the next autosave cycle. Return idle instead of a false red 'error' banner.
              if (isCurrent()) (get() as any).setSaveStatus?.('idle');
              return { failed: [], error: 'new edits pending' };
            case 'saved':
            default:
              if (isCurrent()) {
                const s = get() as any;
                s.setLastSavedAt?.(Date.now());
                s.setSaveStatus?.('saved');
              }
              return { failed: [] };
          }
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          if (isCurrent()) (get() as any).setSaveStatus?.('error');
          return { failed: [], error };
        }
      };

      flushScopePath = projectPath;
      flushScopeVersion = scopeVersion;
      const flight = run().finally(() => {
        if (flushInFlight === flight) {
          flushInFlight = null;
          flushScopePath = null;
        }
      });
      flushInFlight = flight;
      return flight;
    },
    async refreshWordCount() {
      const project = get().currentProject;
      if (!project?.path) return;
      const capturedScope = projectMetaScopeVersion;
      // Flush in-memory edits first: word count reads md/txt from disk, so an
      // unsaved buffer would otherwise be counted one edit stale (the bug).
      const result = await get().flushDirty();
      if (result.failed.length > 0 || result.error) return;
      const count = (await callDesktopOptional('fs', 'wordCount', project.path)) ?? 0;
      if (
        projectMetaScopeVersion === capturedScope &&
        sameProjectPath(get().currentProject?.path, project.path)
      ) {
        set({ projectWordCount: count });
      }
    },
    setProjectOpenEpoch(epoch) {
      if (typeof epoch === 'number' && Number.isFinite(epoch)) {
        set((prev) => (epoch > prev.projectOpenEpoch ? { projectOpenEpoch: epoch } : prev));
      }
    },
    setActiveHydrationEpoch(epoch) {
      if (epoch === null) {
        if (get().activeHydrationEpoch !== null) set({ activeHydrationEpoch: null });
        return;
      }
      if (typeof epoch !== 'number' || !Number.isFinite(epoch) || epoch <= 0) return;
      set((prev) => {
        const nextEpoch =
          prev.activeHydrationEpoch !== null ? Math.max(prev.activeHydrationEpoch, epoch) : epoch;
        const nextProgress =
          prev.hydrationProgress && prev.hydrationProgress.epoch < nextEpoch
            ? null
            : prev.hydrationProgress;
        if (nextEpoch === prev.activeHydrationEpoch && nextProgress === prev.hydrationProgress) {
          return prev;
        }
        return { activeHydrationEpoch: nextEpoch, hydrationProgress: nextProgress };
      });
    },
    applyHydrationProgress(evt) {
      if (!evt) {
        if (get().hydrationProgress !== null) set({ hydrationProgress: null });
        return;
      }
      const currentPath = get().currentProject?.path ?? null;
      if (!currentPath || !sameProjectPath(currentPath, evt.projectPath)) return;
      const activeHydrationEpoch = get().activeHydrationEpoch;
      const prev = get().hydrationProgress;
      // Compare strictly within the main-process hydration epoch domain (never against renderer projectOpenEpoch).
      if (prev && sameProjectPath(prev.projectPath, evt.projectPath) && evt.epoch < prev.epoch) {
        return;
      }
      if (activeHydrationEpoch !== null && evt.epoch > 0 && evt.epoch < activeHydrationEpoch) {
        return;
      }
      if (evt.phase === 'ready') {
        if (prev !== null) set({ hydrationProgress: null });
        return;
      }
      set({ hydrationProgress: evt });
    },
    scheduleGitStatusRefresh(delayMs = 500) {
      const project = get().currentProject;
      const projectPath = project?.path ?? null;
      if (!projectPath || isShowcaseSandboxProject(project)) {
        if (gitStatusTimer !== null) {
          clearTimeout(gitStatusTimer);
          gitStatusTimer = null;
          gitStatusTargetPath = null;
        }
        if (get().gitRepoStatus.projectPath !== null || get().gitRepoStatus.dirtyCount !== 0) {
          set({ gitRepoStatus: EMPTY_GIT_STATUS });
        }
        return;
      }
      // Coalesce concurrent mount requests (e.g. OverviewPage + StatusBar) into one debounced scan.
      if (
        delayMs > 0 &&
        gitStatusTimer !== null &&
        sameProjectPath(gitStatusTargetPath, projectPath)
      ) {
        return;
      }
      if (gitStatusTimer !== null) {
        clearTimeout(gitStatusTimer);
        gitStatusTimer = null;
      }
      gitStatusTargetPath = projectPath;
      const capturedScope = projectMetaScopeVersion;
      const execute = () => {
        gitStatusTimer = null;
        gitStatusTargetPath = null;
        const latestPath = get().currentProject?.path ?? null;
        if (
          !latestPath ||
          !sameProjectPath(latestPath, projectPath) ||
          projectMetaScopeVersion !== capturedScope
        ) {
          return;
        }
        const seq = ++gitStatusReadSeq;
        void (async () => {
          try {
            const isRepo = await gitIsRepo(projectPath);
            if (
              seq !== gitStatusReadSeq ||
              !sameProjectPath(get().currentProject?.path, projectPath)
            )
              return;
            if (!isRepo) {
              set({ gitRepoStatus: { projectPath, isRepo: false, dirtyCount: 0, error: false } });
              return;
            }
            const dirtyCount = await gitStatusCount(projectPath);
            if (
              seq !== gitStatusReadSeq ||
              !sameProjectPath(get().currentProject?.path, projectPath)
            )
              return;
            set({ gitRepoStatus: { projectPath, isRepo: true, dirtyCount, error: false } });
          } catch {
            if (
              seq !== gitStatusReadSeq ||
              !sameProjectPath(get().currentProject?.path, projectPath)
            )
              return;
            set({
              gitRepoStatus: {
                projectPath,
                isRepo: get().gitRepoStatus.isRepo,
                dirtyCount: 0,
                error: true,
              },
            });
          }
        })();
      };

      if (delayMs <= 0) {
        execute();
      } else {
        gitStatusTimer = setTimeout(execute, delayMs);
      }
    },
    setGitDirtyCount(count) {
      const projectPath = get().currentProject?.path ?? null;
      if (!projectPath) return;
      set((prev) => ({
        gitRepoStatus: {
          projectPath,
          isRepo: prev.gitRepoStatus.isRepo ?? true,
          dirtyCount: Math.max(0, count),
          error: false,
        },
      }));
    },
    discardUnsavedChangesForGitCheckout(projectPath) {
      if (!sameProjectPath(get().currentProject?.path, projectPath)) return;
      savedProjectMetaVersion = projectMetaVersion;
      dirtyMetaKeyVersions.clear();
      const s = get() as any;
      s.discardUnsavedTabEdits?.();
      (set as any)({
        chaptersMetaPending: false,
        sceneGraphDraft: null,
        scenePlanDraft: null,
        sceneGraphUnqualifiedProposal: null,
        sceneGraphChapterDraft: null,
        sceneGraphSaveError: null,
      });
      s.renewSceneGraphScope?.();
    },
    async reloadProjectAfterGitCheckout(projectPath) {
      if (!sameProjectPath(get().currentProject?.path, projectPath)) return;
      if (gitCheckoutReloadFlight && sameProjectPath(gitCheckoutReloadPath, projectPath)) {
        return gitCheckoutReloadFlight;
      }
      const capturedScope = projectMetaScopeVersion;
      const isStillCurrent = () =>
        projectMetaScopeVersion === capturedScope &&
        sameProjectPath(get().currentProject?.path, projectPath);

      const flight = (async () => {
        savedProjectMetaVersion = projectMetaVersion;
        dirtyMetaKeyVersions.clear();
        (get() as any).discardUnsavedTabEdits?.();
        const snap = get() as any;
        const preserved: Record<string, unknown> = {};
        if (Array.isArray(snap.openFiles)) preserved.openFiles = snap.openFiles;
        if (snap.pinnedPaths instanceof Set) preserved.pinnedPaths = new Set(snap.pinnedPaths);
        if (Array.isArray(snap.recentlyClosed)) preserved.recentlyClosed = snap.recentlyClosed;
        for (const k of [
          'activeFilePath',
          'mainView',
          'activeSidebarPanel',
          'splitDirection',
          'splitFilePath',
        ] as const) {
          if (k in snap) preserved[k] = snap[k];
        }
        runProjectResets();
        const applyCheckoutState = () => {
          (set as any)((prev: any) => ({
            ...preserved,
            projectOpenEpoch: (prev.projectOpenEpoch ?? 0) + 1,
            projectWorktreeRevision: (prev.projectWorktreeRevision ?? 0) + 1,
            hydrationProgress: null,
            activeHydrationEpoch: null,
            chaptersMetaPending: false,
            fieldUndoStack: [],
            fieldRedoStack: [],
            sceneGraphDraft: null,
            scenePlanDraft: null,
            sceneGraphUnqualifiedProposal: null,
            sceneGraphChapterDraft: null,
            sceneGraphSaveError: null,
          }));
        };
        (silentEpochSyncWrappers.get(store.getState) ?? ((fn: () => void) => fn()))(
          applyCheckoutState,
        );
        (get() as any).renewSceneGraphScope?.();

        await (get() as any).reloadAllOpenFilesForWorktree?.(projectPath);
        if (!isStillCurrent()) return;

        if (worktreeReloadHandler) {
          await worktreeReloadHandler(projectPath);
        }
        if (!isStillCurrent()) return;

        await (get() as any).loadProjectWritingRulesConfig?.(projectPath);
        if (!isStillCurrent()) return;

        const count = await callDesktopOptional('fs', 'wordCount', projectPath);
        if (isStillCurrent() && typeof count === 'number') {
          set({ projectWordCount: count });
        }
        get().scheduleGitStatusRefresh(50);
      })().finally(() => {
        if (gitCheckoutReloadFlight === flight) {
          gitCheckoutReloadFlight = null;
          gitCheckoutReloadPath = null;
        }
      });

      gitCheckoutReloadPath = projectPath;
      gitCheckoutReloadFlight = flight;
      return flight;
    },
  };
};
