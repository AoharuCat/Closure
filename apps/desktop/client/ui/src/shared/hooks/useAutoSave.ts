import { useEffect } from 'react';
import { useAppStore } from '../store/appStore';

/** Fallback idle window before an edit burst is flushed to disk, when the
 *  user's `autoSaveInterval` setting is unavailable. */
const AUTOSAVE_DEBOUNCE_FALLBACK_MS = 1500;

/** Dispatched by the status bar "retry" affordance to force an immediate save. */
export const AUTOSAVE_RETRY_EVENT = 'closure:autosave-retry';

/**
 * Background autosave for the workspace.
 *
 * Triggers:
 *  - debounced whenever a text, chapter-index, or project-meta edit appears
 *  - immediately on window blur (don't lose work when switching apps)
 *  - immediately on an explicit retry request from the status bar
 *
 * The hook subscribes to the store directly (cheap reference checks) rather than
 * re-rendering on every keystroke, and tears down its timer + listeners on unmount.
 */
export function useAutoSave(): void {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let saving = false;
    let rerun = false;
    let rerunForce = false;
    let disposed = false;

    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const runSave = async (force = false) => {
      if (saving) {
        rerun = true;
        rerunForce ||= force;
        return;
      }
      const state = useAppStore.getState();
      const projectPath = state.currentProject?.path;
      if ((!state.autoSaveEnabled && !force) || !projectPath) return;

      // Remember whether text changed so a successful flush can refresh the
      // overview word count. flushDirty owns the shared success/failure state.
      const dirtyPaths = state.openFiles
        .filter((f) => f.kind === 'text' && f.content !== f.savedContent)
        .map((f) => f.path);

      saving = true;
      try {
        const result = await state.flushDirty();
        const currentState = useAppStore.getState();
        if (currentState.currentProject?.path !== projectPath) return;
        const onlyPendingEdits = result.failed.length === 0 && result.error === 'new edits pending';
        if (result.failed.length > 0 || (result.error && !onlyPendingEdits)) return;
        if (dirtyPaths.length > 0 && (onlyPendingEdits || !currentState.hasDirtyFiles())) {
          // Content landed on disk; keep the overview word count in sync.
          void currentState.refreshWordCount();
        }
      } catch {
        const currentState = useAppStore.getState();
        if (currentState.currentProject?.path === projectPath) {
          currentState.setSaveStatus('error');
        }
      } finally {
        saving = false;
        if (rerun && !disposed) {
          const forceNext = rerunForce;
          rerun = false;
          rerunForce = false;
          void runSave(forceNext);
        }
      }
    };

    const schedule = () => {
      clearTimer();
      const interval = useAppStore.getState().autoSaveInterval || AUTOSAVE_DEBOUNCE_FALLBACK_MS;
      timer = setTimeout(() => {
        timer = null;
        void runSave();
      }, interval);
    };

    // Schedule text, chapter-index and project-meta edits through one flush.
    let prevFiles = useAppStore.getState().openFiles;
    let prevProject = useAppStore.getState().currentProject;
    let prevChaptersPending = useAppStore.getState().chaptersMetaPending;
    const unsubscribe = useAppStore.subscribe((s) => {
      if (
        s.openFiles !== prevFiles ||
        s.currentProject !== prevProject ||
        s.chaptersMetaPending !== prevChaptersPending
      ) {
        prevFiles = s.openFiles;
        prevProject = s.currentProject;
        prevChaptersPending = s.chaptersMetaPending;
        schedule();
      }
    });

    const flushNow = () => {
      clearTimer();
      void runSave();
    };

    const retryNow = () => {
      clearTimer();
      void runSave(true);
    };

    window.addEventListener('blur', flushNow);
    window.addEventListener(AUTOSAVE_RETRY_EVENT, retryNow);

    return () => {
      disposed = true;
      clearTimer();
      unsubscribe();
      window.removeEventListener('blur', flushNow);
      window.removeEventListener(AUTOSAVE_RETRY_EVENT, retryNow);
    };
  }, []);
}
