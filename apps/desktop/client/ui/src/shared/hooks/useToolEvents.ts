/**
 * useToolEvents — listens for tool execution events pushed from Shell
 * and dispatches a custom DOM event so components can react.
 * Also handles file:changed events by reloading affected open tabs,
 * surfaces a conflict when a file changes on disk under unsaved edits,
 * and reloads project memory state on Git branch switches / version restores.
 */
import { useEffect } from 'react';
import { useAppStore } from '../store/appStore';
import { useToastStore } from '../store/toastStore';
import { translate } from '../i18n/useI18n';
import { normalizePath } from '../utils/paths';
import {
  canonicalProjectPath,
  normalizeRelativePathForCompare,
} from '../store/canonicalProjectPath';
import { flushPendingEditorContent } from '../store/editorContentFlush';
import { sameProjectPath } from '../store/projectRunBusy';
import { deriveChaptersFromDisk } from '../store/chapterDiskDerivation';
import { refreshProjectDocument } from '../store/projectSubscription';
import { removeTypedStorage, STORAGE_KEYS } from '../store/storage';
import { gitCurrentBranch } from '../api/git';
import { clearCachedStyleExemplars } from '../api/styleExemplarsApi';
import { getDesktopBridge } from '../api/callDesktop';

const lazyClearCachedWritingRules = (projectPath: string) => {
  void import('../../features/writing-rules/writingRulesApi').then((m) =>
    m.clearCachedWritingRules(projectPath),
  );
};

const MARKDOWN_EXT = /\.md$/i;
const WRITING_RULES_REL_PATH = 'settings/writing-rules.json';
const STYLE_EXEMPLARS_REL_PATH = 'settings/style-exemplars.json';
const LEADER_PERSONA_REL_PATH = 'settings/leader-persona.json';
const CHAPTER_RULE_OVERRIDES_REL_PATH = 'settings/chapter-rule-overrides.json';
const CHAPTER_CONSULTATION_MODES_REL_PATH = 'settings/chapter-consultation-modes.json';
const CLI_TEXT_AGENT_FALLBACK_TOAST_MS = 15_000;
const WINDOWS_DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/;

export const CHAPTER_SETTINGS_CHANGED_EVENT = 'closure:chapter-settings-changed';
export type ChapterSettingsChangedKind = 'rule-overrides' | 'consultation-modes' | 'all';

function invalidateChapterSettingsStorage(
  targetProjectPath: string,
  kind: ChapterSettingsChangedKind,
): void {
  if (kind === 'rule-overrides' || kind === 'all') {
    removeTypedStorage(STORAGE_KEYS.writingChapterOverrides(targetProjectPath));
  }
  if (kind === 'consultation-modes' || kind === 'all') {
    removeTypedStorage(STORAGE_KEYS.writingConsultationModes(targetProjectPath));
  }
}

function dispatchChapterSettingsChanged(
  projectPath: string,
  kind: ChapterSettingsChangedKind,
): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent(CHAPTER_SETTINGS_CHANGED_EVENT, {
      detail: { projectPath, kind },
    }),
  );
}

function collapseNormalizedPath(raw: string): string {
  const isUnc = raw.startsWith('\\\\') || raw.startsWith('//');
  const normalized = normalizePath(raw);
  if (isUnc) {
    return `//${normalized.replace(/^\/+/, '').replace(/\/{2,}/g, '/')}`;
  }
  return normalized.replace(/\/{2,}/g, '/');
}

/**
 * Resolve a `file:changed` payload path against `projectPath`:
 * - Absolute paths (Windows drive `C:\...`, UNC `\\server\...`, or POSIX paths rooted under `projectPath`)
 *   are normalized with duplicate slashes collapsed without double-prefixing `projectPath`.
 * - Relative paths (with or without leading `/`, e.g. `'/chapters/ch01.md'` or `'/settings/style.md'`)
 *   strip trailing slashes from `projectPath` and leading slashes from `rawPath` before joining.
 */
export function resolveToolEventFilePath(
  projectPath: string | null | undefined,
  rawPath: string,
): string {
  if (!rawPath) return '';
  const collapsedRaw = collapseNormalizedPath(rawPath);
  if (!projectPath) return collapsedRaw;

  const isUncAbs = rawPath.startsWith('\\\\') || rawPath.startsWith('//');
  if (WINDOWS_DRIVE_ABS_RE.test(rawPath) || isUncAbs) {
    return collapsedRaw;
  }

  const collapsedProject = collapseNormalizedPath(projectPath);
  const strippedProject =
    collapsedProject === '/'
      ? '/'
      : /^[a-zA-Z]:\/$/.test(collapsedProject)
        ? collapsedProject.slice(0, 2)
        : collapsedProject.replace(/\/+$/, '');

  if (
    strippedProject.startsWith('/') &&
    !strippedProject.startsWith('//') &&
    (collapsedRaw === strippedProject ||
      collapsedRaw.startsWith(strippedProject === '/' ? '/' : `${strippedProject}/`))
  ) {
    return collapsedRaw;
  }

  const rel = collapsedRaw.replace(/^\/+/, '');
  if (!rel) return strippedProject;
  if (strippedProject === '/') return `/${rel}`;
  return `${strippedProject}/${rel}`;
}

export function useToolEvents() {
  useEffect(() => {
    const api = getDesktopBridge();
    if (!api?.agent?.onToolEvent) return;

    let wordCountTimer: ReturnType<typeof setTimeout> | null = null;
    let chapterRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    let outlineRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    let reconcileSeq = 0;
    const latestReconcileSeqByPath = new Map<string, number>();
    const knownBranchByProject = new Map<string, string>();

    const syncKnownBranch = (projectPath: string) => {
      if (typeof api.git?.gitCurrentBranch !== 'function') return;
      const norm = canonicalProjectPath(projectPath);
      void gitCurrentBranch(projectPath)
        .then((branch) => {
          if (branch) knownBranchByProject.set(norm, branch);
        })
        .catch(() => {});
    };

    const initialPath = useAppStore.getState().currentProject?.path;
    if (initialPath) syncKnownBranch(initialPath);

    const unsubscribeStoreProject = useAppStore.subscribe((state) => {
      const p = state.currentProject?.path;
      if (!p) return;
      const norm = canonicalProjectPath(p);
      if (!knownBranchByProject.has(norm)) {
        syncKnownBranch(p);
      }
    });

    const scheduleWordCountRefresh = () => {
      if (wordCountTimer !== null) clearTimeout(wordCountTimer);
      wordCountTimer = setTimeout(() => {
        wordCountTimer = null;
        void useAppStore.getState().refreshWordCount();
      }, 400);
    };
    const scheduleChapterRefresh = () => {
      if (chapterRefreshTimer !== null) clearTimeout(chapterRefreshTimer);
      chapterRefreshTimer = setTimeout(() => {
        chapterRefreshTimer = null;
        const state = useAppStore.getState();
        const projectPath = state.currentProject?.path;
        if (!projectPath) return;
        void deriveChaptersFromDisk(projectPath, state.novelChapters)
          .then((chapters) => {
            const latest = useAppStore.getState();
            if (!sameProjectPath(latest.currentProject?.path, projectPath)) return;
            if (latest.chaptersMetaPending) return;
            latest.setNovelChapters(chapters, { persist: false });
          })
          .catch(() => {});
      }, 300);
    };

    const scheduleOutlineRefresh = () => {
      if (outlineRefreshTimer !== null) clearTimeout(outlineRefreshTimer);
      outlineRefreshTimer = setTimeout(() => {
        outlineRefreshTimer = null;
        const projectPath = useAppStore.getState().currentProject?.path;
        if (!projectPath) return;
        void refreshProjectDocument(useAppStore, projectPath, { hydrate: false });
      }, 300);
    };

    const reconcileTab = async (fullPath: string) => {
      if (typeof api.fs?.readFile !== 'function') return;
      flushPendingEditorContent();
      const state = useAppStore.getState();
      const originProjectPath = state.currentProject?.path ?? null;
      if (!originProjectPath) return;
      const originOpenEpoch = state.projectOpenEpoch;
      const tab = state.openFiles.find((f) => f.path === fullPath);
      if (!tab || tab.kind !== 'text') return;
      const capturedTabId = tab.id;
      const expectedSavedContent = tab.savedContent;
      const pathKey = canonicalProjectPath(fullPath) || normalizePath(fullPath);
      const reqSeq = ++reconcileSeq;
      latestReconcileSeqByPath.set(pathKey, reqSeq);
      let disk: string | null | undefined;
      try {
        disk = await api.fs.readFile(fullPath);
      } catch {
        if (latestReconcileSeqByPath.get(pathKey) === reqSeq) {
          latestReconcileSeqByPath.delete(pathKey);
        }
        return;
      }
      if (disposed || latestReconcileSeqByPath.get(pathKey) !== reqSeq) {
        return;
      }
      latestReconcileSeqByPath.delete(pathKey);
      flushPendingEditorContent();
      const latest = useAppStore.getState();
      if (
        !sameProjectPath(latest.currentProject?.path, originProjectPath) ||
        latest.projectOpenEpoch !== originOpenEpoch
      ) {
        return;
      }
      const latestTab = latest.openFiles.find(
        (file) => file.id === capturedTabId && file.path === fullPath && file.kind === 'text',
      );
      if (!latestTab) return;
      if (typeof disk !== 'string') {
        if (disk !== null) return;
        latest.reconcileExternalFile(fullPath, null, expectedSavedContent);
        return;
      }
      latest.reconcileExternalFile(fullPath, disk, expectedSavedContent);
    };

    const reloadWorktreeAfterGit = async (targetProjectPath: string) => {
      lazyClearCachedWritingRules(targetProjectPath);
      clearCachedStyleExemplars(targetProjectPath);
      invalidateChapterSettingsStorage(targetProjectPath, 'all');
      await useAppStore.getState().reloadProjectAfterGitCheckout?.(targetProjectPath);
      if (
        disposed ||
        !sameProjectPath(useAppStore.getState().currentProject?.path, targetProjectPath)
      ) {
        return;
      }
      void useAppStore.getState().loadLeaderPersonaSettings?.(targetProjectPath);
      dispatchChapterSettingsChanged(targetProjectPath, 'all');
    };

    const handleGitChanged = async (event: { [key: string]: unknown }, projectPath: string) => {
      const state = useAppStore.getState();
      state.scheduleGitStatusRefresh?.(150);

      const reason = typeof event.reason === 'string' ? event.reason : '';
      const norm = canonicalProjectPath(projectPath);

      if (reason === 'checkout' || reason === 'restore') {
        syncKnownBranch(projectPath);
        await reloadWorktreeAfterGit(projectPath);
        return;
      }

      if (typeof api.git?.gitCurrentBranch === 'function') {
        try {
          const nextBranch = await gitCurrentBranch(projectPath);
          const prevBranch = knownBranchByProject.get(norm);
          if (nextBranch) knownBranchByProject.set(norm, nextBranch);
          if (prevBranch && nextBranch && prevBranch !== nextBranch) {
            await reloadWorktreeAfterGit(projectPath);
            return;
          }
        } catch {
          // Proceed to clean-buffer reconciliation below
        }
      }

      // Check whether external git operations (e.g. CLI checkout/restore) changed disk files.
      const latest = useAppStore.getState();
      if (
        latest.currentProject?.path &&
        sameProjectPath(latest.currentProject.path, projectPath) &&
        !latest.hasUnsavedProjectChanges?.()
      ) {
        let openTabDrifted = false;
        for (const tab of latest.openFiles) {
          if (tab.kind !== 'text' || tab.unloaded) continue;
          try {
            const disk = await api.fs?.readFile?.(tab.path);
            if (typeof disk !== 'string' || disk !== tab.savedContent) {
              openTabDrifted = true;
              break;
            }
          } catch {
            // Ignore read failure
          }
        }
        if (openTabDrifted) {
          await reloadWorktreeAfterGit(projectPath);
        } else if (typeof api.project?.loadProjectDocument === 'function') {
          scheduleOutlineRefresh();
        }
      }
    };

    const unsubscribe = api.agent.onToolEvent((event: { type: string; [key: string]: unknown }) => {
      if (
        event.type === 'cli:text-agent-fallback' ||
        event.type === 'cli:text-agent-workspace-write-failed'
      ) {
        const locale = useAppStore.getState().resolvedLocale ?? 'en-US';
        const key =
          event.type === 'cli:text-agent-fallback'
            ? 'notifications.cliTextAgentFallback'
            : 'notifications.cliTextAgentWorkspaceWriteFailed';
        useToastStore
          .getState()
          .showToast(translate(locale, key), 'warning', CLI_TEXT_AGENT_FALLBACK_TOAST_MS);
        return;
      }

      const eventProjectPath =
        typeof event.projectPath === 'string' ? normalizePath(event.projectPath) : null;
      if (!eventProjectPath) return;

      if (event.type === 'project:quarantined') {
        pushQuarantineNotification(event, eventProjectPath);
        return;
      }

      const currentProjectPath = useAppStore.getState().currentProject?.path;
      if (!currentProjectPath || !sameProjectPath(currentProjectPath, eventProjectPath)) {
        return;
      }
      window.dispatchEvent(new CustomEvent('closure:tool-event', { detail: event }));

      if (event.type === 'git:changed') {
        void handleGitChanged(event, currentProjectPath);
        return;
      }

      if (event.type === 'style_input_requested') {
        const prompt =
          typeof event.prompt === 'string' && event.prompt.length > 0 ? event.prompt : undefined;
        useAppStore.getState().requestStyleInput(prompt);
        return;
      }

      if (event.type === 'file:changed') {
        const state = useAppStore.getState();
        const projectPath = state.currentProject?.path;
        const rels: string[] =
          Array.isArray(event.paths) && event.paths.length > 0
            ? (event.paths as string[])
            : typeof event.path === 'string' && event.path
              ? [event.path as string]
              : [];
        for (const rel of rels) {
          const fullPath = resolveToolEventFilePath(projectPath, rel);
          if (!fullPath) continue;
          const matchedTab = state.openFiles.find((f) => sameProjectPath(f.path, fullPath));
          if (matchedTab) {
            void reconcileTab(matchedTab.path);
          }
        }
        if (projectPath && rels.some((rel) => isChapterMarkdownPath(rel, projectPath))) {
          scheduleChapterRefresh();
          void useAppStore.getState().refreshStaleChapters?.(projectPath);
        }
        if (projectPath && rels.some((rel) => isWritingRulesPath(rel, projectPath))) {
          lazyClearCachedWritingRules(projectPath);
          clearCachedStyleExemplars(projectPath);
          void useAppStore.getState().loadProjectWritingRulesConfig?.(projectPath);
        }
        if (projectPath && rels.some((rel) => isLeaderPersonaPath(rel, projectPath))) {
          void useAppStore.getState().loadLeaderPersonaSettings?.(projectPath);
        }
        if (projectPath) {
          const hasOverridesChange = rels.some((rel) =>
            isChapterRuleOverridesPath(rel, projectPath),
          );
          const hasConsultationModesChange = rels.some((rel) =>
            isChapterConsultationModesPath(rel, projectPath),
          );
          if (hasOverridesChange || hasConsultationModesChange) {
            const kind: ChapterSettingsChangedKind =
              hasOverridesChange && hasConsultationModesChange
                ? 'all'
                : hasOverridesChange
                  ? 'rule-overrides'
                  : 'consultation-modes';
            invalidateChapterSettingsStorage(projectPath, kind);
            dispatchChapterSettingsChanged(projectPath, kind);
          }
        }
      }

      if (event.type === 'file:changed' || event.type === 'chapter:changed') {
        scheduleWordCountRefresh();
      }
      if (event.type === 'chapter:changed') {
        scheduleChapterRefresh();
        void useAppStore.getState().refreshStaleChapters?.(currentProjectPath);
      }

      if (event.type === 'outline:changed') {
        scheduleOutlineRefresh();
      }

      if (event.type === 'closure:indexed') {
        const locale = useAppStore.getState().resolvedLocale ?? 'en-US';
        const count = typeof event.count === 'number' ? event.count : 0;
        if (event.status === 'error') {
          const reason = typeof event.message === 'string' ? event.message : '';
          useToastStore
            .getState()
            .showToast(translate(locale, 'kbIndex.indexedError', { reason }), 'error');
        } else if (count > 0) {
          useToastStore
            .getState()
            .showToast(translate(locale, 'kbIndex.indexedSuccess', { n: count }), 'success');
        }
      }
    });

    return () => {
      disposed = true;
      latestReconcileSeqByPath.clear();
      if (wordCountTimer !== null) clearTimeout(wordCountTimer);
      if (chapterRefreshTimer !== null) clearTimeout(chapterRefreshTimer);
      if (outlineRefreshTimer !== null) clearTimeout(outlineRefreshTimer);
      unsubscribeStoreProject();
      unsubscribe();
    };
  }, []);
}

function isChapterMarkdownPath(path: string, projectPath: string): boolean {
  const resolved = canonicalProjectPath(resolveToolEventFilePath(projectPath, path));
  const project = canonicalProjectPath(projectPath);
  if (!resolved || !project) return false;
  const prefix = project === '/' ? '/' : `${project}/`;
  if (!resolved.startsWith(prefix)) return false;
  const relative = resolved.slice(prefix.length);
  return relative.startsWith('chapters/') && MARKDOWN_EXT.test(relative);
}

function isProjectRelativePath(
  path: string,
  projectPath: string,
  expectedRelPath: string,
): boolean {
  const resolved = canonicalProjectPath(resolveToolEventFilePath(projectPath, path));
  const project = canonicalProjectPath(projectPath);
  if (!resolved || !project) return false;
  const prefix = project === '/' ? '/' : `${project}/`;
  if (!resolved.startsWith(prefix)) return false;
  const relative = normalizeRelativePathForCompare(resolved.slice(prefix.length), {
    basePath: projectPath,
  });
  return relative === expectedRelPath;
}

export function isWritingRulesPath(path: string, projectPath: string): boolean {
  return (
    isProjectRelativePath(path, projectPath, WRITING_RULES_REL_PATH) ||
    isProjectRelativePath(path, projectPath, STYLE_EXEMPLARS_REL_PATH)
  );
}

export function isLeaderPersonaPath(path: string, projectPath: string): boolean {
  return isProjectRelativePath(path, projectPath, LEADER_PERSONA_REL_PATH);
}

export function isChapterRuleOverridesPath(path: string, projectPath: string): boolean {
  return isProjectRelativePath(path, projectPath, CHAPTER_RULE_OVERRIDES_REL_PATH);
}

export function isChapterConsultationModesPath(path: string, projectPath: string): boolean {
  return isProjectRelativePath(path, projectPath, CHAPTER_CONSULTATION_MODES_REL_PATH);
}

function pushQuarantineNotification(event: { [key: string]: unknown }, projectPath: string): void {
  const state = useAppStore.getState();
  const locale = state.resolvedLocale ?? 'en-US';
  const backupPath = typeof event.backupPath === 'string' ? event.backupPath : null;
  const reason = typeof event.reason === 'string' ? event.reason : '';
  const recovered = event.recovered === true;
  const backupName = backupPath ? backupPath.split(/[\\/]/).pop() : null;
  const bodyKey =
    backupName == null
      ? 'notifications.quarantineBodyNoBackup'
      : recovered
        ? 'notifications.quarantineBodyRecovered'
        : 'notifications.quarantineBodyEmpty';
  state.pushNotification(
    translate(locale, 'notifications.quarantineTitle'),
    translate(locale, bodyKey, backupName != null ? { backup: backupName } : { reason }),
    'warning',
    `project-quarantine:${projectPath}`,
    'project',
  );
}
