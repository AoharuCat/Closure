import { create } from 'zustand';
import { sameWorkIdentity, type SourceUpdateReadView } from '@closure/shared-contracts';
import {
  cancelSourceUpdate,
  findSourceUpdates,
  inspectSourceUpdates,
  readSourceUpdate,
  reconcileSourceUpdate,
} from '../api/sourceUpdates';
import { createProjectEpochGuard } from '../hooks/createProjectResource';
import { flushPendingEditorContent } from './editorContentFlush';
import {
  registerSourceUpdatesCloser,
  setActiveSourceUpdateCount,
  setSourceUpdatesMode,
} from './domainActiveRunRegistry';
import { normalizePath } from '../utils/paths';
import { useAppStore } from './appStore';
import {
  canUpdateSourceRow,
  initialSourceUpdatesState,
  sourceUpdateOperationKey,
  withoutAxisUsage,
  type SourceUpdatesState,
} from './sourceUpdatesHelpers';
import { createSourceUpdatesWorkflowActions } from './sourceUpdatesWorkflowActions';

export {
  canUpdateSourceRow,
  getCatalogStageState,
  isNotApplicableStageState,
  isStageSettled,
  type SourceUpdatesState,
  type SourceUpdateUiError,
} from './sourceUpdatesHelpers';

function syncSourceUpdateActiveCount(
  tasks: SourceUpdatesState['sourceUpdatesTasks'],
  view: SourceUpdateReadView | null,
): void {
  const activeTaskCount = tasks.filter(
    (t) => t.state === 'prepared' || t.state === 'running' || t.state === 'recovery',
  ).length;
  const activeView =
    view && (view.state === 'prepared' || view.state === 'running' || view.state === 'recovery')
      ? 1
      : 0;
  setActiveSourceUpdateCount(Math.max(activeTaskCount, activeView));
}

let taskPageCursor: string | undefined;
let taskCursorTrail: Array<string | undefined> = [];

const guard = createProjectEpochGuard({
  domainId: 'source-updates',
  getProject: () => useAppStore.getState().currentProject,
  onReset: () => {
    taskPageCursor = undefined;
    taskCursorTrail = [];
    useSourceUpdatesStore.setState(initialSourceUpdatesState());
    setActiveSourceUpdateCount(0);
    setSourceUpdatesMode('closed');
  },
});

const capture = (channel?: string) => {
  const app = useAppStore.getState();
  const project = app.currentProject;
  if (!project) return null;
  const openEpoch = app.projectOpenEpoch;
  const req = guard.begin(channel);
  return {
    projectPath: project.path,
    projectId: project.projectId,
    current: () => req.isSameScope() && useAppStore.getState().projectOpenEpoch === openEpoch,
    latest: () => req.isCurrent() && useAppStore.getState().projectOpenEpoch === openEpoch,
  };
};

const chaptersKey = (ids: readonly string[]) => {
  const chapters = useAppStore.getState().novelChapters;
  return JSON.stringify(
    ids.map((id) => {
      const chapter = chapters.find((value) => value.id === id);
      return chapter
        ? [
            id,
            chapter.sortOrder,
            chapter.sections.map((section) => [section.id, section.contentFile, section.sortOrder]),
          ]
        : [id, null];
    }),
  );
};

const pathsFor = (ids: readonly string[], projectPath: string): string[] | null => {
  const chapters = useAppStore.getState().novelChapters;
  const paths: string[] = [];
  for (const id of ids) {
    const chapter = chapters.find((value) => value.id === id);
    if (!chapter || chapter.sections.length !== 1) return null;
    const rel = chapter.sections[0]?.contentFile.replaceAll('\\', '/');
    if (
      !rel ||
      !rel.startsWith('chapters/') ||
      rel.split('/').some((part) => part === '..' || part === '.' || part === '') ||
      rel.includes(':') ||
      !rel.endsWith('.md')
    )
      return null;
    paths.push(normalizePath(`${projectPath}/${rel}`));
  }
  return paths;
};

const dirty = (paths: readonly string[]) =>
  useAppStore
    .getState()
    .openFiles.some(
      (file) =>
        file.kind === 'text' &&
        paths.includes(normalizePath(file.path)) &&
        file.content !== file.savedContent,
    );

export const useSourceUpdatesStore = create<SourceUpdatesState>()((set, get) => {
  const loadTasks = async (direction: 'first' | 'next' | 'previous') => {
    const scope = capture('task');
    if (!scope) return;
    if (
      direction === 'previous' &&
      (!get().sourceUpdatesTasksHasPrevious || !taskCursorTrail.length)
    )
      return;
    const cursor =
      direction === 'next'
        ? (get().sourceUpdatesTasksCursor ?? undefined)
        : direction === 'previous'
          ? taskCursorTrail.at(-1)
          : undefined;
    if (direction === 'next' && !cursor) return;
    const previousCursor = taskPageCursor;
    const previousTrail = [...taskCursorTrail];
    try {
      if (direction === 'next' && (cursor === previousCursor || previousTrail.includes(cursor))) {
        throw new Error('source-update:repeated-history-cursor');
      }
      const result = await findSourceUpdates({
        projectPath: scope.projectPath,
        limit: 20,
        ...(cursor ? { cursor } : {}),
      });
      if (!scope.latest()) return;
      const work = get().sourceUpdatesWork;
      if (work && result.items.some((item) => !sameWorkIdentity(work, item.packet.work)))
        throw new Error('source-update:work-changed');
      taskCursorTrail =
        direction === 'first'
          ? []
          : direction === 'next'
            ? [...previousTrail, previousCursor]
            : previousTrail.slice(0, -1);
      taskPageCursor = cursor;
      set({
        sourceUpdatesTasks: result.items,
        sourceUpdatesTasksCursor: result.nextCursor ?? null,
        sourceUpdatesTasksHasPrevious: taskCursorTrail.length > 0,
        sourceUpdatesTasksReadFailed: false,
      });
      syncSourceUpdateActiveCount(result.items, get().sourceUpdatesView);
    } catch {
      if (scope.latest()) set({ sourceUpdatesTasksReadFailed: true });
    }
  };

  const acceptView = (view: SourceUpdateReadView) => {
    const work = get().sourceUpdatesWork;
    if (work && !sameWorkIdentity(work, view.packet.work))
      throw new Error('source-update:work-changed');
    set({
      sourceUpdatesWork: view.packet.work,
      sourceUpdatesView: view,
      sourceUpdatesDetailOpen: true,
    });
    syncSourceUpdateActiveCount(get().sourceUpdatesTasks, view);
    const resume = get().sourceUpdatesResume;
    if (
      resume &&
      sourceUpdateOperationKey(resume.operation) === sourceUpdateOperationKey(view.operation) &&
      view.latestResume?.actionId === resume.actionId &&
      view.latestResume.state !== 'unfinished'
    ) {
      set({ sourceUpdatesResume: null });
    }
  };

  const control = async (action: 'cancel' | 'reconcile') => {
    if (get().sourceUpdatesControlBusy) return;
    const view = get().sourceUpdatesView;
    if (!view) return;
    const scope = capture();
    if (!scope) return;
    const key = sourceUpdateOperationKey(view.operation);
    set({ sourceUpdatesControlBusy: true, sourceUpdatesError: null });
    try {
      const result = await (action === 'cancel' ? cancelSourceUpdate : reconcileSourceUpdate)({
        operation: view.operation,
        expectedPacketHash: view.packetHash,
      });
      const current = get().sourceUpdatesView;
      if (scope.current() && current && sourceUpdateOperationKey(current.operation) === key) {
        acceptView(result);
        const pending = get().sourceUpdatesPending;
        if (
          pending?.operation &&
          sourceUpdateOperationKey(pending.operation) === key &&
          ['completed', 'stopped', 'blocked'].includes(result.state)
        )
          set({ sourceUpdatesPending: null });
      }
    } catch (err) {
      if (scope.current()) {
        const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
        if (action === 'reconcile' && /reconcile-in-progress/i.test(message)) {
          set({ sourceUpdatesError: 'reconcileInProgress' });
        } else {
          set({ sourceUpdatesError: 'unknown' });
        }
      }
    } finally {
      if (scope.current()) set({ sourceUpdatesControlBusy: false });
    }
  };

  return {
    ...initialSourceUpdatesState(),
    showSourceUpdates: (mode, chapterId) => {
      flushPendingEditorContent();
      set({
        sourceUpdatesMode: mode,
        sourceUpdatesDetailOpen: mode === 'detail' || chapterId !== undefined,
        ...(chapterId !== undefined ? { sourceUpdatesChapterId: chapterId } : {}),
      });
    },
    closeSourceUpdates: () => set({ sourceUpdatesMode: 'closed' }),
    closeSourceUpdatesDetail: () =>
      set((state) => ({
        sourceUpdatesDetailOpen: false,
        ...(state.sourceUpdatesMode === 'detail' ? { sourceUpdatesMode: 'closed' as const } : {}),
      })),
    clearSourceUpdatesSelection: () => set({ sourceUpdatesSelected: [] }),
    selectSourceUpdates: (ids, selected) => {
      const next = new Set(get().sourceUpdatesSelected);
      for (const id of ids) {
        if (!selected) next.delete(id);
        else if (canUpdateSourceRow(get().sourceUpdatesRows[id], get().sourceUpdatesStages))
          next.add(id);
      }
      if (next.size > 128) {
        set({ sourceUpdatesError: 'selectionLimit' });
        return;
      }
      set({ sourceUpdatesSelected: [...next], sourceUpdatesError: null });
    },
    setSourceUpdatesStages: (stages) =>
      set({ sourceUpdatesStages: [...new Set(stages)], sourceUpdatesSelected: [] }),
    loadSourceUpdatesRows: async (ids) => {
      const scope = capture('row');
      if (!scope) return;
      const unique = [...new Set(ids)];
      if (unique.length === 0 || unique.length > 32) return;
      const manifest = chaptersKey(unique);
      set((state) => ({
        sourceUpdatesLoading: true,
        sourceUpdatesError:
          state.sourceUpdatesError === 'reconcileInProgress' ? 'reconcileInProgress' : null,
      }));
      try {
        const result = await inspectSourceUpdates({
          projectPath: scope.projectPath,
          chapterIds: unique,
        });
        if (!scope.latest() || manifest !== chaptersKey(unique)) return;
        const old = get().sourceUpdatesWork;
        if (old && !sameWorkIdentity(old, result.work)) {
          guard.invalidate();
          set({
            ...initialSourceUpdatesState(),
            sourceUpdatesMode: get().sourceUpdatesMode,
            sourceUpdatesError: 'scopeChanged',
          });
          setActiveSourceUpdateCount(0);
          return;
        }
        set((state) => ({
          sourceUpdatesRows: {
            ...state.sourceUpdatesRows,
            ...Object.fromEntries(result.items.map((row) => [row.chapterId, row])),
          },
          sourceUpdatesWork: result.work,
          sourceUpdatesCheckedAt: result.checkedAtMs,
        }));
      } catch {
        if (scope.latest()) set({ sourceUpdatesError: 'readFailed' });
      } finally {
        if (scope.latest()) set({ sourceUpdatesLoading: false });
      }
    },
    loadSourceUpdatesTasks: (next) => loadTasks(next ? 'next' : 'first'),
    loadPreviousSourceUpdatesTasks: () => loadTasks('previous'),
    viewSourceUpdate: async (item) => {
      const scope = capture('view');
      if (!scope) return;
      set({ sourceUpdatesError: null });
      try {
        const result = await readSourceUpdate({ operation: item.operation, limit: 20 });
        if (scope.latest()) {
          acceptView(result);
          if (result.state === 'prepared' && !get().sourceUpdatesPending) {
            set({
              sourceUpdatesPending: {
                input: {
                  projectPath: result.packet.projectPath,
                  actionId: result.packet.actionId,
                  chapterIds: result.packet.selections.map((s) => s.chapterId),
                  stages: result.packet.stages,
                },
                operation: result.operation,
                packetHash: result.packetHash,
              },
            });
          }
        }
      } catch {
        if (scope.latest())
          set((state) => ({
            sourceUpdatesError: 'readFailed',
            sourceUpdatesView:
              state.sourceUpdatesView &&
              sourceUpdateOperationKey(state.sourceUpdatesView.operation) ===
                sourceUpdateOperationKey(item.operation)
                ? withoutAxisUsage(state.sourceUpdatesView)
                : state.sourceUpdatesView,
          }));
      }
    },
    refreshSourceUpdate: async (more) => {
      const view = get().sourceUpdatesView;
      if (!view || (more && !view.nextCursor)) return;
      const scope = capture('view');
      if (!scope) return;
      const preserveReconcile = get().sourceUpdatesError === 'reconcileInProgress';
      if (!preserveReconcile) set({ sourceUpdatesError: null });
      try {
        const result = await readSourceUpdate({
          operation: view.operation,
          limit: 20,
          ...(more && view.nextCursor ? { cursor: view.nextCursor } : {}),
        });
        if (scope.latest()) {
          acceptView(result);
          if (
            preserveReconcile &&
            ['completed', 'stopped', 'blocked'].includes(result.state) &&
            get().sourceUpdatesError === 'reconcileInProgress'
          ) {
            set({ sourceUpdatesError: null });
          }
        }
      } catch {
        if (scope.latest())
          set((state) => ({
            sourceUpdatesError: 'readFailed',
            sourceUpdatesView: withoutAxisUsage(state.sourceUpdatesView),
          }));
      }
    },
    ...createSourceUpdatesWorkflowActions({
      set,
      get,
      capture,
      chaptersKey,
      pathsFor,
      dirty,
      acceptView,
    }),
    stopSourceUpdate: () => control('cancel'),
    reconcileSourceUpdate: () => control('reconcile'),
  };
});

registerSourceUpdatesCloser(() => {
  const su = useSourceUpdatesStore.getState();
  if (su.sourceUpdatesMode !== 'closed') su.closeSourceUpdates();
});

setSourceUpdatesMode(useSourceUpdatesStore.getState().sourceUpdatesMode);
useSourceUpdatesStore.subscribe((state) => {
  setSourceUpdatesMode(state.sourceUpdatesMode);
});
