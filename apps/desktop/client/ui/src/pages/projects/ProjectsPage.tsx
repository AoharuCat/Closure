import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { ProjectLifecycleError, RegisteredProject } from '@closure/shared-contracts';
import { deleteProject, duplicateProject, renameProject } from '../../shared/api/projects';
import { NewProjectDialog } from '../../shared/components/NewProjectDialog';
import { usePortraitsEnabled } from '../../shared/components/Portrait';
import { ContextMenu, type ContextMenuItem } from '../../shared/components/ContextMenu';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore, type ProjectMeta } from '../../shared/store/appStore';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { normalizeProjectPathForCompare, sameProjectPath } from '../../shared/store/projectRunBusy';
import { useToastStore } from '../../shared/store/toastStore';
import { clearLastProject, loadLastProject } from '../../shared/store/workspaceSession';
import { resolveProjectCoverPath } from '../../shared/utils/projectCoverUrl';
import { useOpenProject } from '../../shared/hooks/useOpenProject';
import { useFirstOpenMount, useRetainedOpenValue } from '../../shared/hooks/useDialogExitLifecycle';
import { ProjectCard } from '../../widgets/projects/ProjectCard';
import { ProjectNameDialog } from '../../widgets/projects/ProjectNameDialog';
import { ProjectsEmptyState } from '../../widgets/projects/ProjectsEmptyState';
import { ProjectsWelcome } from '../../widgets/projects/ProjectsWelcome';
import { Button, FluentIcon, Input, Select } from '../../shared/components/fluent';
import { AnimatedMetric, ContentTransition, StaggerGroup } from '../../shared/components/motion';
import { dispatchOnboardingAction } from '../../features/tour/tourStore';
import { greetingKey } from './greeting';
import './ProjectsPage.css';
import { callDesktop, callDesktopOptional, getDesktopNamespace } from '../../shared/api/callDesktop';

type ProjectContextMenu = { project: ProjectMeta; x: number; y: number };
type ProjectNameAction = { mode: 'duplicate' | 'rename'; project: ProjectMeta };
type ProjectSortMode = 'recent' | 'name';

export function ProjectsPage() {
  const {
    openProject,
    closeProject,
    resolvedLocale,
    recentProjects,
    addRecentProject,
    removeRecentProject,
    replaceRecentProjects,
  } = useAppStore(
    useShallow((s) => ({
      openProject: s.openProject,
      closeProject: s.closeProject,
      resolvedLocale: s.resolvedLocale,
      recentProjects: s.recentProjects,
      addRecentProject: s.addRecentProject,
      removeRecentProject: s.removeRecentProject,
      replaceRecentProjects: s.replaceRecentProjects,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const requestConfirm = useConfirmStore((state) => state.requestConfirm);
  const showToast = useToastStore((state) => state.showToast);
  const [showNew, setShowNew] = useState(false);
  const newDialogMounted = useFirstOpenMount(showNew);
  const [refreshing, setRefreshing] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortMode, setSortMode] = useState<ProjectSortMode>('recent');
  const [contextMenu, setContextMenu] = useState<ProjectContextMenu | null>(null);
  const [nameAction, setNameAction] = useState<ProjectNameAction | null>(null);
  const nameDialog = useRetainedOpenValue(nameAction);
  const [mutatingPath, setMutatingPath] = useState<string | null>(null);
  const refreshVersionRef = useRef(0);
  const handleOpen = useOpenProject();
  const hasRecent = recentProjects.length > 0;
  const showPortraits = usePortraitsEnabled();
  // 问候按进入项目页时的本地时段取一次（页面每次回到项目页都会重新挂载）。
  const [greetingHour] = useState(() => new Date().getHours());
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const showFilterToolbar = recentProjects.length >= 2 || normalizedQuery.length > 0;
  const visibleProjects = useMemo(() => {
    const deduped: ProjectMeta[] = [];
    const seen = new Set<string>();
    for (const project of recentProjects) {
      const key = normalizeProjectPathForCompare(project.path);
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(project);
    }
    const filtered = normalizedQuery
      ? deduped.filter(
          (project) =>
            project.name.toLowerCase().includes(normalizedQuery) ||
            project.path.toLowerCase().includes(normalizedQuery),
        )
      : deduped;
    if (sortMode === 'name') {
      const collatorLocale = resolvedLocale || 'zh-CN';
      return [...filtered].sort((a, b) => a.name.localeCompare(b.name, collatorLocale));
    }
    return filtered;
  }, [normalizedQuery, recentProjects, resolvedLocale, sortMode]);
  const refreshRecentProjects = useCallback(async () => {
    if (!getDesktopNamespace('fs')?.pathExists || refreshing || mutatingPath) return;
    const refreshVersion = ++refreshVersionRef.current;
    setRefreshing(true);
    try {
      // Source of truth = the ~/.orison SQLite registry (survives app version
      // changes / reinstalls). The localStorage list is only a first-paint
      // cache + a fallback for any rows missing from the registry.
      const registered = await listRegistered();
      const byPath = new Map<string, ProjectMeta & { fromRegistry?: boolean }>();
      // 注册表可用时直接消费主进程缓存附带的轻量摘要（零 N× loadProjectMeta 重复解析）；
      // 不可用时才回退到本地缓存。
      for (const r of registered.projects) {
        const key = normalizeProjectPathForCompare(r.path);
        if (!byPath.has(key)) {
          byPath.set(key, {
            projectId: r.projectId,
            name: r.name,
            path: r.path,
            type: r.type,
            coverImage: r.coverImage,
            ...(typeof r.logline === 'string' && r.logline ? { logline: r.logline } : {}),
            fromRegistry: true,
          });
        }
      }
      if (!registered.available) {
        for (const p of recentProjects) {
          const key = normalizeProjectPathForCompare(p.path);
          if (!byPath.has(key)) byPath.set(key, p);
        }
      }

      const resolvedEntries = await Promise.all(
        Array.from(byPath.values()).map(async (project): Promise<ProjectMeta | null> => {
          const { fromRegistry, ...cleanProject } = project;
          const exists = await checkPathExists(cleanProject.path);
          if (exists === null) {
            return cleanProject;
          }
          if (!exists) return null;
          if (fromRegistry) {
            let coverImage = cleanProject.coverImage;
            if (coverImage) {
              const resolvedCoverPath = resolveProjectCoverPath(cleanProject.path, coverImage);
              const coverExists = resolvedCoverPath
                ? await checkPathExists(resolvedCoverPath)
                : false;
              if (!coverExists) coverImage = undefined;
            }
            return {
              ...cleanProject,
              coverImage,
            };
          }

          const meta = await safeLoadProjectMeta(cleanProject.path);
          let coverImage =
            typeof meta?.coverImage === 'string' ? meta.coverImage : cleanProject.coverImage;
          if (coverImage) {
            const resolvedCoverPath = resolveProjectCoverPath(cleanProject.path, coverImage);
            const coverExists = resolvedCoverPath
              ? await checkPathExists(resolvedCoverPath)
              : false;
            if (!coverExists) coverImage = undefined;
          }

          return {
            ...cleanProject,
            projectId:
              typeof meta?.projectId === 'string' ? meta.projectId : cleanProject.projectId,
            name:
              typeof meta?.name === 'string' && meta.name.trim() ? meta.name : cleanProject.name,
            path: cleanProject.path,
            type: meta?.type === 'novel' || meta?.type === 'script' ? meta.type : cleanProject.type,
            ...(typeof meta?.logline === 'string' && meta.logline ? { logline: meta.logline } : {}),
            coverImage,
          };
        }),
      );
      const next = resolvedEntries.filter((item): item is ProjectMeta => item !== null);
      if (refreshVersion === refreshVersionRef.current) replaceRecentProjects(next);
    } finally {
      if (refreshVersion === refreshVersionRef.current) setRefreshing(false);
    }
  }, [mutatingPath, recentProjects, refreshing, replaceRecentProjects]);
  const invalidateRefresh = useCallback(() => {
    refreshVersionRef.current += 1;
    setRefreshing(false);
  }, []);
  const releaseActiveProjectForLifecycle = useCallback(
    async (targetPath: string, mode: 'delete' | 'rename'): Promise<boolean> => {
      if (sameProjectPath(useAppStore.getState().currentProject?.path, targetPath)) {
        let closeResult: { closed: boolean; failed: string[]; error?: string } | undefined;
        try {
          closeResult = await closeProject();
        } catch {
          showToast(t('projects.closeBlockedUnsaved'), 'warning');
          return false;
        }
        if (!closeResult?.closed) {
          showToast(t('projects.closeBlockedUnsaved'), 'warning');
          return false;
        }
        clearLastProject();
        try {
          await callDesktopOptional('project', 'unwatchProject');
        } catch {
          // Main-process lifecycle handler also tears down watchers/handles.
        }
        return true;
      } else if (mode === 'delete' && sameProjectPath(loadLastProject()?.path, targetPath)) {
        clearLastProject();
      }
      return true;
    },
    [closeProject, showToast, t],
  );

  const handleNameSubmit = useCallback(
    async (name: string): Promise<string | null> => {
      if (!nameAction) return t('projects.operationFailed');
      const { mode, project } = nameAction;
      setMutatingPath(project.path);
      try {
        if (mode === 'rename') {
          const released = await releaseActiveProjectForLifecycle(project.path, 'rename');
          if (!released) return t('projects.closeBlockedUnsaved');
        }
        const result =
          mode === 'duplicate'
            ? await duplicateProject(project.path, name)
            : await renameProject(project.path, name);
        if (!result.ok) return getProjectOperationError(result.error, mode, t);
        if (!result.project) return t('projects.operationFailed');

        invalidateRefresh();
        addRecentProject(toProjectMeta(result.project));
        showToast(
          mode === 'duplicate'
            ? t('projects.duplicateSuccess', { name: result.project.name })
            : t('projects.renameSuccess', { name: result.project.name }),
          'success',
        );
        return null;
      } catch {
        return t('projects.operationFailed');
      } finally {
        setMutatingPath(null);
      }
    },
    [
      addRecentProject,
      invalidateRefresh,
      nameAction,
      releaseActiveProjectForLifecycle,
      showToast,
      t,
    ],
  );

  const handleDelete = useCallback(
    async (project: ProjectMeta) => {
      const confirmed = await requestConfirm({
        title: t('projects.deleteProject'),
        message: t('projects.deleteConfirm', { name: project.name }),
        confirmLabel: t('projects.deleteProject'),
        cancelLabel: t('projects.cancel'),
        variant: 'danger',
      });
      if (!confirmed) return;

      setMutatingPath(project.path);
      try {
        const released = await releaseActiveProjectForLifecycle(project.path, 'delete');
        if (!released) return;
        const result = await deleteProject(project.path);
        if (!result.ok) {
          showToast(getProjectOperationError(result.error, 'delete', t), 'error');
          return;
        }
        invalidateRefresh();
        removeRecentProject(project.path);
        showToast(t('projects.deleteSuccess', { name: project.name }), 'success');
      } catch {
        showToast(t('projects.operationFailed'), 'error');
      } finally {
        setMutatingPath(null);
      }
    },
    [
      invalidateRefresh,
      releaseActiveProjectForLifecycle,
      removeRecentProject,
      requestConfirm,
      showToast,
      t,
    ],
  );

  const contextMenuItems: ContextMenuItem[] = contextMenu
    ? [
        {
          type: 'item',
          label: t('projects.duplicateProject'),
          icon: 'content_copy',
          disabled: Boolean(mutatingPath),
          onClick: () => setNameAction({ mode: 'duplicate', project: contextMenu.project }),
        },
        {
          type: 'item',
          label: t('projects.renameProject'),
          icon: 'edit',
          disabled: Boolean(mutatingPath),
          onClick: () => setNameAction({ mode: 'rename', project: contextMenu.project }),
        },
        { type: 'separator' },
        {
          type: 'item',
          label: t('projects.deleteProject'),
          icon: 'delete',
          danger: true,
          disabled: Boolean(mutatingPath),
          onClick: () => void handleDelete(contextMenu.project),
        },
      ]
    : [];

  useEffect(() => {
    void refreshRecentProjects();
    // Refresh once when the project page opens; the button handles explicit repeat scans.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="projects-page">
      <div className="projects-scroll">
        {/* 背景流动色块（design §7.3）：纯装饰，随滚动区一起滚走；受 data-motion / data-transparency 控制。 */}
        <div className="projects-ambient" aria-hidden="true">
          <span className="closure-projects-blob closure-projects-blob--a" />
          <span className="closure-projects-blob closure-projects-blob--b" />
          <span className="closure-projects-blob closure-projects-blob--c" />
        </div>
        <div className="projects-content">
          <ProjectsWelcome
            greeting={t(greetingKey(greetingHour))}
            subtitle={t('projects.welcomeSubtitle')}
            newLabel={t('projects.newProject')}
            openLabel={t('projects.openProject')}
            onNew={() => setShowNew(true)}
            onOpen={handleOpen}
            showShowcaseLink={hasRecent}
          />
          <div className="projects-recent">
            <ContentTransition transitionKey={hasRecent ? 'recent' : 'empty'} distance={0}>
              {hasRecent ? (
                <>
                  <div className="projects-section-header">
                    <div className="projects-section-heading">
                      <h2 className="projects-section-title">{t('projects.recentProjects')}</h2>
                      <span className="projects-section-count">
                        {normalizedQuery ? (
                          <>
                            <AnimatedMetric
                              value={visibleProjects.length}
                              locales={resolvedLocale}
                              format={{ useGrouping: false }}
                            />
                            {' / '}
                            <AnimatedMetric
                              value={recentProjects.length}
                              locales={resolvedLocale}
                              format={{ useGrouping: false }}
                            />
                          </>
                        ) : (
                          <AnimatedMetric
                            value={recentProjects.length}
                            locales={resolvedLocale}
                            format={{ useGrouping: false }}
                          />
                        )}
                      </span>
                    </div>
                    <div className="projects-section-toolbar">
                      {showFilterToolbar && (
                        <>
                          <Input
                            size="small"
                            type="search"
                            contentBefore={<FluentIcon name="search" />}
                            value={searchQuery}
                            onChange={(_, data) => setSearchQuery(data.value)}
                            placeholder={t('workspace.projectsSearchPlaceholder')}
                            aria-label={t('workspace.projectsSearchPlaceholder')}
                            className="projects-filter-input"
                            data-testid="projects-filter-input"
                          />
                          <Select
                            size="small"
                            aria-label={t('workspace.projectsSortLabel')}
                            value={sortMode}
                            onChange={(_, data) => setSortMode(data.value as ProjectSortMode)}
                            className="projects-sort-select"
                            data-testid="projects-sort-select"
                          >
                            <option value="recent">{t('workspace.projectsSortRecent')}</option>
                            <option value="name">{t('workspace.projectsSortName')}</option>
                          </Select>
                        </>
                      )}
                      <Button
                        appearance="subtle"
                        icon={<FluentIcon name="refresh" />}
                        className="projects-refresh-btn"
                        onClick={() => void refreshRecentProjects()}
                        disabled={refreshing || Boolean(mutatingPath)}
                      >
                        <span>{refreshing ? t('projects.refreshing') : t('projects.refresh')}</span>
                      </Button>
                    </div>
                  </div>
                  <ContentTransition
                    transitionKey={visibleProjects.length > 0 ? 'grid' : 'filter-empty'}
                    distance={0}
                  >
                    {visibleProjects.length > 0 ? (
                      <div className="projects-grid">
                        <StaggerGroup>
                          {visibleProjects.map((project) => (
                            <div key={project.path} className="projects-grid-cell">
                              <ProjectCard
                                project={project}
                                typeLabel={
                                  project.type === 'novel'
                                    ? t('projects.typeNovel')
                                    : t('projects.typeScript')
                                }
                                moreLabel={t('projects.projectActions')}
                                onOpen={openProject}
                                onMenuRequest={(selectedProject, x, y) =>
                                  setContextMenu({ project: selectedProject, x, y })
                                }
                                contextActive={contextMenu?.project.path === project.path}
                              />
                            </div>
                          ))}
                        </StaggerGroup>
                      </div>
                    ) : (
                      <div
                        className="projects-filter-empty"
                        role="status"
                        data-testid="projects-filter-empty"
                      >
                        <p className="projects-filter-empty__title">
                          {t('workspace.projectsNoMatchTitle')}
                        </p>
                        <p className="projects-filter-empty__desc">
                          {t('workspace.projectsNoMatchDesc')}
                        </p>
                        <Button
                          size="small"
                          appearance="secondary"
                          onClick={() => setSearchQuery('')}
                          data-testid="projects-clear-filter-btn"
                        >
                          {t('workspace.projectsClearSearch')}
                        </Button>
                      </div>
                    )}
                  </ContentTransition>
                </>
              ) : (
                <ProjectsEmptyState
                  title={t('projects.emptyTitle')}
                  hint={t('projects.emptyHint')}
                  showcaseLabel={t('projects.emptyShowcaseCta')}
                  onOpenShowcase={() => dispatchOnboardingAction({ type: 'start-showcase-tour' })}
                  // 立绘所在屏静态星芒 ≤2：欢迎区已占 1 处，空态线稿的 2 处星芒只在立绘关闭时保留。
                  decorated={!showPortraits}
                />
              )}
            </ContentTransition>
          </div>
        </div>
      </div>

      {newDialogMounted && <NewProjectDialog open={showNew} onClose={() => setShowNew(false)} />}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={contextMenuItems}
          onClose={() => setContextMenu(null)}
        />
      )}
      {nameDialog.mounted && nameDialog.value && (
        <ProjectNameDialog
          open={nameDialog.open}
          key={`${nameDialog.value.mode}:${nameDialog.value.project.path}`}
          title={
            nameDialog.value.mode === 'duplicate'
              ? t('projects.duplicateProject')
              : t('projects.renameProject')
          }
          label={
            nameDialog.value.mode === 'duplicate'
              ? t('projects.duplicateName')
              : t('projects.projectName')
          }
          initialName={
            nameDialog.value.mode === 'duplicate'
              ? t('projects.duplicateNameDefault', { name: nameDialog.value.project.name })
              : nameDialog.value.project.name
          }
          confirmLabel={
            nameDialog.value.mode === 'duplicate' ? t('projects.duplicate') : t('projects.rename')
          }
          busyLabel={
            nameDialog.value.mode === 'duplicate'
              ? t('projects.duplicating')
              : t('projects.renaming')
          }
          cancelLabel={t('projects.cancel')}
          onSubmit={handleNameSubmit}
          onClose={() => setNameAction(null)}
        />
      )}
    </div>
  );
}

function toProjectMeta(project: RegisteredProject): ProjectMeta {
  return {
    projectId: project.projectId,
    name: project.name,
    path: project.path,
    type: project.type,
    coverImage: project.coverImage,
  };
}

function getProjectOperationError(
  error: ProjectLifecycleError,
  action: 'duplicate' | 'rename' | 'delete',
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  if (error === 'invalid-name') return t('projects.invalidName');
  if (error === 'name-exists') return t('projects.nameExists');
  if (error === 'not-found') return t('projects.projectNotFound');
  if (error === 'protected-path') return t('projects.protectedPath');
  if (action === 'duplicate') return t('projects.duplicateFailed');
  if (action === 'rename') return t('projects.renameFailed');
  return t('projects.deleteFailed');
}

async function checkPathExists(path: string): Promise<boolean | null> {
  try {
    return await callDesktop('fs', 'pathExists', path);
  } catch {
    return null;
  }
}

async function listRegistered(): Promise<{
  available: boolean;
  projects: Array<{
    projectId: string;
    name: string;
    path: string;
    type: 'novel' | 'script';
    coverImage?: string;
    logline?: string;
    updatedAt?: string;
    chapterCount?: number;
  }>;
}> {
  try {
    if (!getDesktopNamespace('project')?.listRegisteredProjects)
      return { available: false, projects: [] };
    const rows = await callDesktop('project', 'listRegisteredProjects');
    return {
      available: true,
      projects: rows.map((r) => {
        const ext = r as RegisteredProject & {
          logline?: string;
          updatedAt?: string;
          chapterCount?: number;
        };
        return {
          projectId: ext.projectId,
          name: ext.name,
          path: ext.path,
          type: ext.type,
          coverImage: ext.coverImage,
          ...(typeof ext.logline === 'string' ? { logline: ext.logline } : {}),
          ...(typeof ext.updatedAt === 'string' ? { updatedAt: ext.updatedAt } : {}),
          ...(typeof ext.chapterCount === 'number' ? { chapterCount: ext.chapterCount } : {}),
        };
      }),
    };
  } catch {
    return { available: false, projects: [] };
  }
}

async function safeLoadProjectMeta(path: string): Promise<Record<string, unknown> | null> {
  try {
    return await callDesktop('project', 'loadProjectMeta', path);
  } catch {
    return null;
  }
}
