import type { SourceUpdateReadView } from '@closure/shared-contracts';
import {
  findSourceUpdates,
  prepareSourceUpdate,
  readSourceUpdate,
  startSourceUpdate,
} from '../api/sourceUpdates';
import { flushPendingEditorContent } from './editorContentFlush';
import { normalizePath } from '../utils/paths';
import { useAppStore } from './appStore';
import {
  canUpdateSourceRow,
  getCatalogStageState,
  isNotApplicableStageState,
  sourceUpdateOperationKey,
  withoutAxisUsage,
  type SourceUpdatesState,
} from './sourceUpdatesHelpers';

export interface SourceUpdateScope {
  projectPath: string;
  projectId: string | undefined;
  current: () => boolean;
  latest: () => boolean;
}

const SOURCE_DRIFT_ERROR_RE =
  /(?:^|[\s:(])(?:native-(?:source-update-|chapter-source-|source-)?|source-annotation-(?:registration-)?)?(?:(?:source|chapter|project|project-document|style|world|setting-source|profile-source|prior-chapter|prior-file-identity)-drift|source-qualification-changed|source-changed)(?=$|[\s:),;.])/i;
const isSourceDriftError = (err: unknown): boolean =>
  SOURCE_DRIFT_ERROR_RE.test(
    err instanceof Error ? err.message : typeof err === 'string' ? err : '',
  );

export function createSourceUpdatesWorkflowActions(deps: {
  set: (
    partial:
      | Partial<SourceUpdatesState>
      | ((state: SourceUpdatesState) => Partial<SourceUpdatesState>),
  ) => void;
  get: () => SourceUpdatesState;
  capture: (channel?: string) => SourceUpdateScope | null;
  chaptersKey: (ids: readonly string[]) => string;
  pathsFor: (ids: readonly string[], projectPath: string) => string[] | null;
  dirty: (paths: readonly string[]) => boolean;
  acceptView: (view: SourceUpdateReadView) => void;
}): Pick<
  SourceUpdatesState,
  | 'beginSourceUpdate'
  | 'checkPendingSourceUpdate'
  | 'continueSourceUpdate'
  | 'resumeSourceUpdate'
  | 'resendSourceUpdate'
> {
  const { set, get, capture, chaptersKey, pathsFor, dirty, acceptView } = deps;

  const handleSourceDrift = async (
    scope: SourceUpdateScope,
    ids: readonly string[] | undefined,
    clearResume = false,
  ) => {
    set(
      clearResume
        ? { sourceUpdatesResume: null, sourceUpdatesError: 'sourceChanged' }
        : { sourceUpdatesPending: null, sourceUpdatesError: 'sourceChanged' },
    );
    await get().loadSourceUpdatesTasks();
    if (ids?.length) await get().loadSourceUpdatesRows(ids);
    if (scope.current() && get().sourceUpdatesError === null) {
      set({ sourceUpdatesError: 'sourceChanged' });
    }
  };

  return {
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
        for (const p of paths) {
          if (!unchanged()) return;
          const file = useAppStore.getState().openFiles.find((v) => normalizePath(v.path) === p);
          if (file?.kind === 'text' && file.content !== file.savedContent) {
            if (!(await useAppStore.getState().saveFile(file.path))) {
              if (scope.current()) set({ sourceUpdatesError: 'saveFailed' });
              return;
            }
          }
        }
        if (!unchanged()) return;
        if (
          useAppStore.getState().chaptersMetaPending &&
          !(await useAppStore.getState().flushChaptersMeta()).ok
        ) {
          if (scope.current()) set({ sourceUpdatesError: 'saveFailed' });
          return;
        }
        if (!unchanged()) return;
        const saved = await useAppStore.getState().saveProject();
        if (!unchanged()) return;
        flushPendingEditorContent();
        if (!saved.ok || dirty(paths) || useAppStore.getState().chaptersMetaPending) {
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
            item.packet.selections.some((sel) => ids.includes(sel.chapterId)) &&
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
      } catch (err) {
        if (scope.current()) {
          if (isSourceDriftError(err)) await handleSourceDrift(scope, ids);
          else set({ sourceUpdatesError: get().sourceUpdatesPending ? 'unknown' : 'readFailed' });
        }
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
                sourceUpdateOperationKey(state.sourceUpdatesView.operation) ===
                  sourceUpdateOperationKey(resume.operation)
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
              sourceUpdateOperationKey(state.sourceUpdatesView.operation) ===
                sourceUpdateOperationKey(operation)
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
        sourceUpdateOperationKey(pending.operation) !== sourceUpdateOperationKey(view.operation) ||
        pending.packetHash !== view.packetHash
      )
        return;
      const scope = capture();
      if (!scope) return;
      const paths = pathsFor(pending.input.chapterIds, scope.projectPath);
      flushPendingEditorContent();
      if (!paths || dirty(paths) || useAppStore.getState().chaptersMetaPending) {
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
      } catch (err) {
        if (scope.current()) {
          if (isSourceDriftError(err)) await handleSourceDrift(scope, pending.input.chapterIds);
          else set({ sourceUpdatesError: 'unknown' });
        }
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
        view.packet.selections.map((s) => s.chapterId),
        scope.projectPath,
      );
      flushPendingEditorContent();
      if (!paths || dirty(paths) || useAppStore.getState().chaptersMetaPending) {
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
        ? view?.packet.selections.map((s) => s.chapterId)
        : pending!.input.chapterIds;
      if (
        resume &&
        (!view ||
          sourceUpdateOperationKey(view.operation) !== sourceUpdateOperationKey(resume.operation))
      )
        return;
      const paths = ids && pathsFor(ids, scope.projectPath);
      flushPendingEditorContent();
      if (!paths || dirty(paths) || useAppStore.getState().chaptersMetaPending) {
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
      } catch (err) {
        if (scope.current()) {
          if (isSourceDriftError(err)) await handleSourceDrift(scope, ids, Boolean(resume));
          else {
            set({ sourceUpdatesError: 'unknown' });
          }
        }
      } finally {
        if (scope.current()) set({ sourceUpdatesBusy: false });
      }
    },
  };
}
