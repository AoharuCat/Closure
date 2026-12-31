import { useCallback } from 'react';
import { useAppStore, type ProjectMeta } from '../store/appStore';
import { ensureProjectRegistration } from '../api/projects';
import { useConfirmStore } from '../store/confirmStore';
import { useToastStore } from '../store/toastStore';
import { useI18n } from '../i18n/useI18n';
import { callDesktop, callDesktopOptional } from '../api/callDesktop';

export function useOpenProject(): () => Promise<void> {
  const openProject = useAppStore((s) => s.openProject);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const requestConfirmWithChoice = useConfirmStore((s) => s.requestConfirmWithChoice);
  const showToast = useToastStore((s) => s.showToast);
  const { t } = useI18n(resolvedLocale);

  return useCallback(async () => {
    let dir: string | null | undefined;
    try {
      dir = await callDesktop('project', 'pickProjectDirectory');
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      showToast(t('projects.pickLocationFailed', { reason }), 'error');
      return;
    }
    if (!dir) return;

    const meta = await callDesktopOptional('project', 'loadProjectMeta', dir);
    let project: ProjectMeta;
    if (meta) {
      project = {
        projectId: typeof meta.projectId === 'string' ? meta.projectId : undefined,
        name: (meta.name as string) || dir.split(/[\\/]/).pop() || 'Project',
        path: dir,
        type: (meta.type as 'novel' | 'script') || 'novel',
        logline: (meta.logline as string) || undefined,
        synopsis: (meta.synopsis as string) || undefined,
        genre: (meta.genre as string) || undefined,
        theme: (meta.theme as string) || undefined,
        writingStyle: (meta.writing_style as string) || undefined,
        tone: (meta.tone as string) || undefined,
        coverImage: (meta.coverImage as string) || undefined,
      };
    } else {
      const folderName = dir.split(/[\\/]/).pop() || 'Project';
      const decision = await requestConfirmWithChoice({
        title: t('projects.initExternalDirTitle'),
        message: t('projects.initExternalDirMessage', { dir }),
        confirmLabel: t('projects.initExternalDirConfirm'),
        cancelLabel: t('projects.cancel'),
        choice: {
          label: t('projects.projectType'),
          defaultValue: 'novel',
          options: [
            { value: 'novel', label: t('projects.typeNovel') },
            { value: 'script', label: t('projects.typeScript') },
          ],
        },
      });
      if (!decision.confirmed) return;
      const chosenType: 'novel' | 'script' = decision.choice === 'script' ? 'script' : 'novel';
      project = {
        name: folderName,
        path: dir,
        type: chosenType,
      };
    }

    // Round 13 P1 #1 / Round 17 BLOCKER-2 & P1-1: Exit & unbind ANY active project
    // (ordinary or 00000 showcase sandbox) ONLY after the user picks and confirms the
    // external directory (never when cancelling), before registration / meta / document
    // write IPCs run.
    if (useAppStore.getState().currentProject) {
      const closed = await useAppStore.getState().closeProject();
      if (!closed.closed) {
        if (closed.error || closed.failed.length > 0) {
          console.warn('[project] switch blocked by failed save:', closed.error, closed.failed);
          showToast(t('topbar.saveFailed'), 'error');
        }
        return;
      }
    }

    try {
      // 每次从目录打开都重新校验注册：可恢复回收站还原的项目，也能为复制目录分配新身份。
      const rawProjectId = await ensureProjectRegistration({ project });
      const registeredId = typeof rawProjectId === 'string' ? rawProjectId.trim() : '';
      if (!registeredId) {
        throw new Error('Project registration did not return a valid project ID');
      }
      project.projectId = registeredId;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      showToast(t('projects.pickLocationFailed', { reason }), 'error');
      return;
    }

    const metaBase = {
      ...(meta ?? {}),
      name: project.name,
      type: project.type,
      coverImage: project.coverImage ?? null,
    };

    // Initialize the project config (project.yaml) on import, mirroring create.
    try {
      if (project.projectId && project.projectId !== meta?.projectId) {
        // Obtained/changed a projectId → persist it (also creates the file if absent).
        await callDesktopOptional('project', 'saveProjectMeta', dir, {
          ...metaBase,
          projectId: project.projectId,
        });
      } else {
        // Otherwise just guarantee the file exists, without rewriting or bumping
        // the version of an existing project.yaml.
        await callDesktopOptional('project', 'ensureProjectDocument', dir, metaBase);
      }
    } catch {
      // A failed write must not block opening the project.
    }

    const result = await openProject(project);
    if (!result.opened && (result.error || result.failed.length > 0)) {
      console.warn('[project] switch blocked by failed save:', result.error, result.failed);
      showToast(t('topbar.saveFailed'), 'error');
    }
  }, [openProject, requestConfirmWithChoice, showToast, t]);
}
