import type { StateCreator } from 'zustand';
import {
  sameWorkIdentity,
  WORKBENCH_SOURCE_UPDATE_STAGES,
  type SourceUpdateCatalogRow,
  type SourceUpdateCatalogWork,
  type WorkbenchSourceUpdateStage,
  type WorkbenchSourceUpdateView,
  type SourceUpdateReadView,
  type WorkbenchSourceUpdatePrepareInput,
  type WorkbenchSourceUpdateFindResult,
} from '@closure/shared-contracts';
import {
  inspectSourceUpdates,
  findSourceUpdates,
  prepareSourceUpdate,
  startSourceUpdate,
  readSourceUpdate,
  cancelSourceUpdate,
  reconcileSourceUpdate,
} from '../api/sourceUpdates';
import { createProjectEpochGuard } from '../hooks/createProjectResource';
import { flushPendingEditorContent } from './editorContentFlush';
import { normalizePath } from '../utils/paths';
import type { ProjectMeta } from './types';
import type { NovelChapterMeta } from './novelChapterTypes';

type TaskItem = WorkbenchSourceUpdateFindResult['items'][number];
type PendingAction = {
  input: WorkbenchSourceUpdatePrepareInput;
  operation?: WorkbenchSourceUpdateView['operation'];
  packetHash?: string;
};
type PendingResume = {
  operation: WorkbenchSourceUpdateView['operation'];
  packetHash: string;
  actionId: string;
};
type SourceUpdateUiError =
  | 'readFailed'
  | 'saveFailed'
  | 'sourceChanged'
  | 'existingAction'
  | 'unknown'
  | 'scopeChanged'
  | 'selectionLimit';
export type SourceUpdatesSlice = {
  sourceUpdatesMode: 'closed' | 'detail' | 'batch';
  sourceUpdatesChapterId: string | null;
  sourceUpdatesDetailOpen: boolean;
  sourceUpdatesRows: Record<string, SourceUpdateCatalogRow>;
  sourceUpdatesWork: SourceUpdateCatalogWork | null;
  sourceUpdatesCheckedAt: number | null;
  sourceUpdatesSelected: string[];
  sourceUpdatesStages: WorkbenchSourceUpdateStage[];
  sourceUpdatesTasks: TaskItem[];
  sourceUpdatesTasksCursor: string | null;
  sourceUpdatesTasksHasPrevious: boolean;
  sourceUpdatesTasksReadFailed: boolean;
  sourceUpdatesView: SourceUpdateReadView | null;
  sourceUpdatesPending: PendingAction | null;
  sourceUpdatesResume: PendingResume | null;
  sourceUpdatesBusy: boolean;
  sourceUpdatesControlBusy: boolean;
  sourceUpdatesLoading: boolean;
  sourceUpdatesError: SourceUpdateUiError | null;
  showSourceUpdates: (mode: 'detail' | 'batch', chapterId?: string) => void;
  closeSourceUpdates: () => void;
  closeSourceUpdatesDetail: () => void;
  clearSourceUpdatesSelection: () => void;
  selectSourceUpdates: (ids: readonly string[], selected: boolean) => void;
  setSourceUpdatesStages: (stages: WorkbenchSourceUpdateStage[]) => void;
  loadSourceUpdatesRows: (ids: readonly string[]) => Promise<void>;
  loadSourceUpdatesTasks: (next?: boolean) => Promise<void>;
  loadPreviousSourceUpdatesTasks: () => Promise<void>;
  viewSourceUpdate: (item: TaskItem) => Promise<void>;
  refreshSourceUpdate: (more?: boolean) => Promise<void>;
  beginSourceUpdate: (chapterIds?: readonly string[]) => Promise<void>;
  checkPendingSourceUpdate: () => Promise<void>;
  continueSourceUpdate: () => Promise<void>;
  resumeSourceUpdate: () => Promise<void>;
  resendSourceUpdate: () => Promise<void>;
  stopSourceUpdate: () => Promise<void>;
  reconcileSourceUpdate: () => Promise<void>;
};
type Deps = {
  currentProject: ProjectMeta | null;
  novelChapters: NovelChapterMeta[];
  openFiles: Array<{ path: string; kind: string; content?: string; savedContent?: string }>;
  saveFile(path: string): Promise<boolean>;
  chaptersMetaPending: boolean;
  flushChaptersMeta(): Promise<{ ok: boolean; error?: string }>;
  saveProject(): Promise<{ ok: boolean; error?: string }>;
};
const initial = () => ({
  sourceUpdatesMode: 'closed' as const,
  sourceUpdatesChapterId: null,
  sourceUpdatesDetailOpen: false,
  sourceUpdatesRows: {},
  sourceUpdatesWork: null,
  sourceUpdatesCheckedAt: null,
  sourceUpdatesSelected: [],
  sourceUpdatesStages: [...WORKBENCH_SOURCE_UPDATE_STAGES] as WorkbenchSourceUpdateStage[],
  sourceUpdatesTasks: [],
  sourceUpdatesTasksCursor: null,
  sourceUpdatesTasksHasPrevious: false,
  sourceUpdatesView: null,
  sourceUpdatesTasksReadFailed: false,
  sourceUpdatesPending: null,
  sourceUpdatesResume: null,
  sourceUpdatesBusy: false,
  sourceUpdatesControlBusy: false,
  sourceUpdatesLoading: false,
  sourceUpdatesError: null,
});
const operationKey = (operation: WorkbenchSourceUpdateView['operation']) =>
  JSON.stringify([operation.projectPath, operation.sessionId, operation.originalRequestId]);
const withoutAxisUsage = (view: SourceUpdateReadView | null) =>
  view ? { ...view, axisUsage: undefined } : null;

/** Maps all 9 WorkbenchSourceUpdateStage values to their catalog row property. */
export function getCatalogStageState(
  row: SourceUpdateCatalogRow | undefined,
  stage: WorkbenchSourceUpdateStage,
): SourceUpdateCatalogRow['world'] | undefined {
  if (!row) return undefined;
  switch (stage) {
    case 'world':
      return row.world;
    case 'summary':
      return row.summary;
    case 'index':
      return row.index;
    case 'promise':
      return row.promise;
    case 'arc':
      return row.arc;
    case 'mention':
      return row.mention;
    case 'story-sync':
      return row.storySync;
    case 'atlas':
      return row.atlas;
    case 'world-sim':
      return row.worldSim;
  }
}

/** Whether a stage is explicitly marked not-applicable or disabled (e.g. world-sim disabled). */
export function isNotApplicableStageState(
  stageState: { status?: string; reason?: string } | undefined,
): boolean {
  if (!stageState) return false;
  if (stageState.status === 'not-applicable') return true;
  return Boolean(
    stageState.status === 'unavailable' &&
      stageState.reason &&
      /(?:not[-_]?applicable|world[-_]?sim[-_]?disabled|stage[-_]?disabled|disabled)/i.test(
        stageState.reason,
      ),
  );
}

/** Whether a stage is already settled (up-to-date or not applicable) and needs no sync work. */
export function isStageSettled(
  stageState: { status?: string; reason?: string } | undefined,
): boolean {
  if (!stageState) return false;
  return stageState.status === 'current' || isNotApplicableStageState(stageState);
}

/** Only genuine source qualifications affect checkbox eligibility; never a row count. */
export function canUpdateSourceRow(
  row: SourceUpdateCatalogRow | undefined,
  stages: readonly WorkbenchSourceUpdateStage[],
): boolean {
  return (
    row !== undefined &&
    row.sourceState.status === 'current' &&
    row.episodeId !== undefined &&
    row.episodeIndex !== undefined &&
    stages.length > 0 &&
    stages.every((stage) => {
      const stageState = getCatalogStageState(row, stage);
      return stageState?.status !== 'unavailable' || isNotApplicableStageState(stageState);
    }) &&
    stages.some((stage) => {
      const stageState = getCatalogStageState(row, stage);
      return stageState !== undefined && !isStageSettled(stageState);
    })
  );
}

/** A/B presentation state and native response cache. Native storage owns every action/effect. */
export const createSourceUpdatesSlice: StateCreator<
  SourceUpdatesSlice,
  [],
  [],
  SourceUpdatesSlice
> = (set, readState) => {
  const get = () => readState() as SourceUpdatesSlice & Deps;
  let taskPageCursor: string | undefined;
  let taskCursorTrail: Array<string | undefined> = [];
  const guard = createProjectEpochGuard({
    getProject: () => get().currentProject,
    onReset: () => {
      taskPageCursor = undefined;
      taskCursorTrail = [];
      set(initial());
    },
  });
  const capture = (channel?: string) => {
    const project = get().currentProject;
    if (!project) return null;
    const req = guard.begin(channel);
    return {
      projectPath: project.path,
      projectId: project.projectId,
      current: () => req.isSameScope(),
      latest: () => req.isCurrent(),
    };
  };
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
    } catch {
      if (scope.latest()) set({ sourceUpdatesTasksReadFailed: true });
    }
  };
  const chaptersKey = (ids: readonly string[]) =>
    JSON.stringify(
      ids.map((id) => {
        const chapter = get().novelChapters.find((value) => value.id === id);
        return chapter
          ? [
              id,
              chapter.sortOrder,
              chapter.sections.map((section) => [
                section.id,
                section.contentFile,
                section.sortOrder,
              ]),
            ]
          : [id, null];
      }),
    );
  const pathsFor = (ids: readonly string[], projectPath: string): string[] | null => {
    const paths: string[] = [];
    for (const id of ids) {
      const chapter = get().novelChapters.find((value) => value.id === id);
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
    get().openFiles.some(
      (file) =>
        file.kind === 'text' &&
        paths.includes(normalizePath(file.path)) &&
        file.content !== file.savedContent,
    );
  const acceptView = (view: SourceUpdateReadView) => {
    const work = get().sourceUpdatesWork;
    if (work && !sameWorkIdentity(work, view.packet.work))
      throw new Error('source-update:work-changed');
    set({
      sourceUpdatesWork: view.packet.work,
      sourceUpdatesView: view,
      sourceUpdatesDetailOpen: true,
    });
    const resume = get().sourceUpdatesResume;
    if (
      resume &&
      operationKey(resume.operation) === operationKey(view.operation) &&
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
    const key = operationKey(view.operation);
    set({ sourceUpdatesControlBusy: true, sourceUpdatesError: null });
    try {
      const result = await (action === 'cancel' ? cancelSourceUpdate : reconcileSourceUpdate)({
        operation: view.operation,
        expectedPacketHash: view.packetHash,
      });
      const current = get().sourceUpdatesView;
      if (scope.current() && current && operationKey(current.operation) === key) {
        acceptView(result);
        const pending = get().sourceUpdatesPending;
        if (
          pending?.operation &&
          operationKey(pending.operation) === key &&
          ['completed', 'stopped', 'blocked'].includes(result.state)
        )
          set({ sourceUpdatesPending: null });
      }
    } catch {
      if (scope.current()) set({ sourceUpdatesError: 'unknown' });
    } finally {
      if (scope.current()) set({ sourceUpdatesControlBusy: false });
    }
  };
  return {
    ...initial(),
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
      set({ sourceUpdatesLoading: true, sourceUpdatesError: null });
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
            ...initial(),
            sourceUpdatesMode: get().sourceUpdatesMode,
            sourceUpdatesError: 'scopeChanged',
          });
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
                  chapterIds: result.packet.selections.map((selection) => selection.chapterId),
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
              operationKey(state.sourceUpdatesView.operation) === operationKey(item.operation)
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
      set({ sourceUpdatesError: null });
      try {
        const result = await readSourceUpdate({
          operation: view.operation,
          limit: 20,
          ...(more && view.nextCursor ? { cursor: view.nextCursor } : {}),
        });
        if (scope.latest()) acceptView(result);
      } catch {
        if (scope.latest())
          set((state) => ({
            sourceUpdatesError: 'readFailed',
            sourceUpdatesView: withoutAxisUsage(state.sourceUpdatesView),
          }));
      }
    },
    beginSourceUpdate: async (supplied) => {
      if (get().sourceUpdatesBusy || get().sourceUpdatesPending || get().sourceUpdatesResume)
        return;
      const scope = capture();
      if (!scope) return;
      const ids = [...new Set(supplied ?? get().sourceUpdatesSelected)];
      const requestedStages = [...get().sourceUpdatesStages];
      if (
        !ids.length ||
        ids.length > 128 ||
        !ids.every((id) => canUpdateSourceRow(get().sourceUpdatesRows[id], requestedStages))
      )
        return;
      const actionableStages = requestedStages.filter((stage) =>
        ids.some(
          (id) =>
            !isNotApplicableStageState(getCatalogStageState(get().sourceUpdatesRows[id], stage)),
        ),
      );
      const stages = actionableStages.length > 0 ? actionableStages : requestedStages;
      const paths = pathsFor(ids, scope.projectPath);
      if (!paths) {
        set({ sourceUpdatesError: 'sourceChanged' });
        return;
      }
      const manifest = chaptersKey(ids);
      const unchanged = () => scope.current() && chaptersKey(ids) === manifest;
      set({ sourceUpdatesBusy: true, sourceUpdatesError: null });
      try {
        flushPendingEditorContent();
        for (const path of paths) {
          if (!unchanged()) return;
          const file = get().openFiles.find((value) => normalizePath(value.path) === path);
          if (file?.kind === 'text' && file.content !== file.savedContent) {
            if (!(await get().saveFile(file.path))) {
              if (scope.current()) set({ sourceUpdatesError: 'saveFailed' });
              return;
            }
          }
        }
        if (!unchanged()) return;
        if (get().chaptersMetaPending && !(await get().flushChaptersMeta()).ok) {
          if (scope.current()) set({ sourceUpdatesError: 'saveFailed' });
          return;
        }
        if (!unchanged()) return;
        // Project metadata is part of the real consumed document. Other open text drafts are not saved.
        const saved = await get().saveProject();
        if (!unchanged()) return;
        flushPendingEditorContent();
        if (!saved.ok || dirty(paths) || get().chaptersMetaPending) {
          set({ sourceUpdatesError: 'saveFailed' });
          return;
        }
        const existing = await findSourceUpdates({
          projectPath: scope.projectPath,
          chapterIds: ids,
          limit: 20,
        });
        if (!unchanged()) return;
        const active = existing.items.find(
          (item) =>
            ['prepared', 'running', 'recovery'].includes(item.state) &&
            item.packet.selections.some((selection) => ids.includes(selection.chapterId)) &&
            item.packet.stages.some((stage) => stages.includes(stage)),
        );
        if (active) {
          await get().viewSourceUpdate(active);
          if (scope.current()) set({ sourceUpdatesError: 'existingAction' });
          return;
        }
        flushPendingEditorContent();
        if (dirty(paths)) {
          set({ sourceUpdatesError: 'saveFailed' });
          return;
        }
        const input = {
          projectPath: scope.projectPath,
          chapterIds: ids,
          stages,
          actionId: crypto.randomUUID(),
        };
        set({ sourceUpdatesPending: { input } });
        const prepared = await prepareSourceUpdate(input);
        if (!scope.current()) return;
        acceptView(prepared);
        set({
          sourceUpdatesPending: {
            input,
            operation: prepared.operation,
            packetHash: prepared.packetHash,
          },
        });
        flushPendingEditorContent();
        if (!unchanged() || dirty(paths)) {
          set({ sourceUpdatesError: 'sourceChanged' });
          return;
        }
        const result = await startSourceUpdate({
          operation: prepared.operation,
          expectedPacketHash: prepared.packetHash,
        });
        if (!scope.current()) return;
        acceptView(result);
        set({ sourceUpdatesPending: null });
        void get().loadSourceUpdatesTasks();
      } catch {
        if (scope.current())
          set({ sourceUpdatesError: get().sourceUpdatesPending ? 'unknown' : 'readFailed' });
      } finally {
        if (scope.current()) set({ sourceUpdatesBusy: false });
      }
    },
    checkPendingSourceUpdate: async () => {
      const resume = get().sourceUpdatesResume;
      if (resume) {
        if (get().sourceUpdatesControlBusy) return;
        const scope = capture('view');
        if (!scope) return;
        set({ sourceUpdatesControlBusy: true, sourceUpdatesError: null });
        try {
          const view = await readSourceUpdate({ operation: resume.operation, limit: 20 });
          if (scope.latest() && get().sourceUpdatesResume === resume) acceptView(view);
        } catch {
          if (scope.latest() && get().sourceUpdatesResume === resume)
            set((state) => ({
              sourceUpdatesError: 'unknown',
              sourceUpdatesView:
                state.sourceUpdatesView &&
                operationKey(state.sourceUpdatesView.operation) === operationKey(resume.operation)
                  ? withoutAxisUsage(state.sourceUpdatesView)
                  : state.sourceUpdatesView,
            }));
        } finally {
          if (scope.current()) set({ sourceUpdatesControlBusy: false });
        }
        return;
      }
      const pending = get().sourceUpdatesPending;
      if (!pending || get().sourceUpdatesControlBusy) return;
      const scope = capture('view');
      if (!scope) return;
      set({ sourceUpdatesControlBusy: true, sourceUpdatesError: null });
      let operation = pending.operation;
      try {
        if (!operation) {
          const found = await findSourceUpdates({
            projectPath: pending.input.projectPath,
            actionId: pending.input.actionId,
            limit: 20,
          });
          if (!scope.latest() || get().sourceUpdatesPending !== pending) return;
          if (found.items.length !== 1 || found.nextCursor) {
            set({ sourceUpdatesError: 'unknown' });
            return;
          }
          operation = found.items[0]!.operation;
        }
        const view = await readSourceUpdate({ operation, limit: 20 });
        if (!scope.latest() || get().sourceUpdatesPending !== pending) return;
        acceptView(view);
        set({
          sourceUpdatesPending:
            view.state === 'prepared'
              ? { input: pending.input, operation: view.operation, packetHash: view.packetHash }
              : null,
        });
      } catch {
        if (scope.latest() && get().sourceUpdatesPending === pending)
          set((state) => ({
            sourceUpdatesError: 'unknown',
            sourceUpdatesView:
              operation &&
              state.sourceUpdatesView &&
              operationKey(state.sourceUpdatesView.operation) === operationKey(operation)
                ? withoutAxisUsage(state.sourceUpdatesView)
                : state.sourceUpdatesView,
          }));
      } finally {
        if (scope.current()) set({ sourceUpdatesControlBusy: false });
      }
    },
    continueSourceUpdate: async () => {
      const pending = get().sourceUpdatesPending;
      const view = get().sourceUpdatesView;
      if (
        !pending?.operation ||
        !pending.packetHash ||
        view?.state !== 'prepared' ||
        get().sourceUpdatesBusy
      )
        return;
      if (
        operationKey(pending.operation) !== operationKey(view.operation) ||
        pending.packetHash !== view.packetHash
      )
        return;
      const scope = capture();
      if (!scope) return;
      const paths = pathsFor(pending.input.chapterIds, scope.projectPath);
      flushPendingEditorContent();
      if (!paths || dirty(paths) || get().chaptersMetaPending) {
        set({ sourceUpdatesError: 'sourceChanged' });
        return;
      }
      set({ sourceUpdatesBusy: true, sourceUpdatesError: null });
      try {
        const result = await startSourceUpdate({
          operation: pending.operation,
          expectedPacketHash: pending.packetHash,
        });
        if (scope.current()) {
          acceptView(result);
          set({ sourceUpdatesPending: null });
        }
      } catch {
        if (scope.current()) set({ sourceUpdatesError: 'unknown' });
      } finally {
        if (scope.current()) set({ sourceUpdatesBusy: false });
      }
    },
    resumeSourceUpdate: async () => {
      if (get().sourceUpdatesBusy || get().sourceUpdatesPending || get().sourceUpdatesResume)
        return;
      const view = get().sourceUpdatesView;
      if (
        !view ||
        !['blocked', 'recovery'].includes(view.state) ||
        view.latestResume?.state === 'unfinished'
      )
        return;
      const scope = capture();
      if (!scope) return;
      const paths = pathsFor(
        view.packet.selections.map((selection) => selection.chapterId),
        scope.projectPath,
      );
      flushPendingEditorContent();
      if (!paths || dirty(paths) || get().chaptersMetaPending) {
        set({ sourceUpdatesError: 'sourceChanged' });
        return;
      }
      set({
        sourceUpdatesResume: {
          operation: view.operation,
          packetHash: view.packetHash,
          actionId: crypto.randomUUID(),
        },
      });
      // Explicit author request, same original budget/family; no new preparation.
      await get().resendSourceUpdate();
    },
    resendSourceUpdate: async () => {
      if (get().sourceUpdatesBusy || get().sourceUpdatesControlBusy) return;
      const pending = get().sourceUpdatesPending;
      const resume = get().sourceUpdatesResume;
      if (!resume && (!pending || pending.operation)) return;
      const scope = capture();
      if (!scope) return;
      const view = get().sourceUpdatesView;
      const ids = resume
        ? view?.packet.selections.map((selection) => selection.chapterId)
        : pending!.input.chapterIds;
      if (resume && (!view || operationKey(view.operation) !== operationKey(resume.operation)))
        return;
      const paths = ids && pathsFor(ids, scope.projectPath);
      flushPendingEditorContent();
      if (!paths || dirty(paths) || get().chaptersMetaPending) {
        set({ sourceUpdatesError: 'sourceChanged' });
        return;
      }
      set({ sourceUpdatesBusy: true, sourceUpdatesError: null });
      try {
        if (resume) {
          const result = await startSourceUpdate({
            operation: resume.operation,
            expectedPacketHash: resume.packetHash,
            resumeActionId: resume.actionId,
          });
          if (scope.current() && get().sourceUpdatesResume === resume) acceptView(result);
        } else {
          const result = await prepareSourceUpdate(pending!.input);
          if (scope.current() && get().sourceUpdatesPending === pending) {
            acceptView(result);
            set({
              sourceUpdatesPending:
                result.state === 'prepared'
                  ? {
                      input: pending!.input,
                      operation: result.operation,
                      packetHash: result.packetHash,
                    }
                  : null,
            });
          }
        }
      } catch {
        if (scope.current()) set({ sourceUpdatesError: 'unknown' });
      } finally {
        if (scope.current()) set({ sourceUpdatesBusy: false });
      }
    },
    stopSourceUpdate: () => control('cancel'),
    reconcileSourceUpdate: () => control('reconcile'),
  };
};
