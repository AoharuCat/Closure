import { promiseRegistrySchema, type SourceRef } from '@closure/shared-contracts';
import type {
  PromiseWorkspaceDesktopApi,
  PromiseWorkspaceSnapshot,
} from '@closure/shared-contracts/contracts/promise-author-workspace';
import { createPromiseDraftController } from './promiseDraftState';
import { promiseAuthorActions } from './promiseAuthorActions';
import { promiseReadStamp, type PromiseRead } from './promiseUiModel';

export interface PromiseWorkspaceSessionSnapshot {
  projectKey: string | null;
  read: PromiseRead;
  commitState: 'idle' | 'saving' | 'failed' | 'unknown';
  error?: string;
}
/** Labels belong to the visible host. This adapter only joins Main's admitted snapshot. */
export function promiseWorkspaceRead(
  snapshot: PromiseWorkspaceSnapshot,
  labels: { source: (source: SourceRef) => string; scope: string },
): PromiseRead {
  return {
    status: 'available',
    registry: promiseRegistrySchema.parse(snapshot.promiseRegistry ?? {}),
    sourceLabel: labels.source(snapshot.source),
    scopeLabel: labels.scope,
    authorPlans: true,
    authorSource: snapshot.source,
    chapters: (snapshot.episodeOutlines ?? []).map((row) => ({
      id: row.id,
      title: row.title,
      index: row.index,
    })),
    scenes: (snapshot.graph?.nodes ?? []).map((row) => ({
      id: row.id,
      title: row.title ?? row.id,
      episodeIds: [
        ...new Set([
          ...(row.episodeId ? [row.episodeId] : []),
          ...(row.presentationSpans ?? []).map((span) => span.episodeId),
        ]),
      ],
    })),
    authorProgress: snapshot.progress,
  };
}

/** View-owned lifetime; no global store, persisted drafts, permission issuer or native execution. */
export function createPromiseWorkspaceSession(
  port: PromiseWorkspaceDesktopApi,
  labels: { source: (source: SourceRef) => string; scope: string },
  newActionKey: () => string = () => crypto.randomUUID(),
) {
  const controller = createPromiseDraftController(),
    listeners = new Set<() => void>();
  let state: PromiseWorkspaceSessionSnapshot = {
    projectKey: null,
    read: { status: 'loading' },
    commitState: 'idle',
  };
  let epoch = 0,
    readEpoch = 0,
    admitted: PromiseWorkspaceSnapshot | undefined;
  const publish = (patch: Partial<PromiseWorkspaceSessionSnapshot>) => {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  };
  controller.subscribe(() => publish({}));
  const enterRead = (snapshot: PromiseWorkspaceSnapshot) => {
    admitted = snapshot;
    const read = promiseWorkspaceRead(snapshot, labels);
    if (read.status !== 'available' || !state.projectKey) return;
    controller.enterProject(state.projectKey, read.registry, promiseReadStamp(read));
    publish({ read });
  };
  const session = {
    controller,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,
    canCommit() {
      const draft = controller.getSnapshot();
      return Boolean(
        state.projectKey &&
          admitted &&
          state.read.status === 'available' &&
          state.commitState !== 'saving' &&
          state.commitState !== 'unknown' &&
          draft.projectKey === state.projectKey &&
          draft.project &&
          !draft.project.sourceChanged &&
          promiseAuthorActions(draft.project).length,
      );
    },
    async enterProject(projectKey: string) {
      if (state.projectKey === projectKey) return;
      epoch++;
      readEpoch++;
      admitted = undefined;
      controller.leaveProject();
      publish({ projectKey, read: { status: 'loading' }, commitState: 'idle', error: undefined });
      await session.refresh();
    },
    leaveProject() {
      epoch++;
      readEpoch++;
      admitted = undefined;
      controller.leaveProject();
      publish({
        projectKey: null,
        read: { status: 'loading' },
        commitState: 'idle',
        error: undefined,
      });
    },
    forgetProject(projectKey: string) {
      if (state.projectKey === projectKey) session.leaveProject();
      controller.forgetProject(projectKey);
    },
    async refresh() {
      if (!state.projectKey || state.commitState === 'saving') return;
      const projectDir = state.projectKey,
        owner = epoch,
        ticket = ++readEpoch;
      try {
        const result = await port.read({ projectDir });
        if (epoch !== owner || state.projectKey !== projectDir || readEpoch !== ticket) return;
        if (!result.ok) {
          admitted = undefined;
          controller.leaveProject();
          publish({ read: { status: 'error', message: result.message } });
          return;
        }
        enterRead(result);
      } catch (error) {
        if (epoch !== owner || state.projectKey !== projectDir || readEpoch !== ticket) return;
        admitted = undefined;
        controller.leaveProject();
        publish({
          read: {
            status: 'error',
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    },
    async commit() {
      if (
        !state.projectKey ||
        !admitted ||
        state.read.status !== 'available' ||
        state.commitState === 'saving' ||
        state.commitState === 'unknown'
      )
        return;
      const draft = controller.getSnapshot(),
        project = draft.project;
      if (!project || draft.projectKey !== state.projectKey) return;
      const actions = promiseAuthorActions(project);
      if (!actions.length) return;
      const owner = epoch,
        projectDir = state.projectKey;
      const checkpoint = {
        projectKey: projectDir,
        epoch: draft.epoch,
        sourceStamp: project.sourceStamp,
        preview: structuredClone(project.preview),
      };
      readEpoch++;
      publish({ commitState: 'saving', error: undefined });
      try {
        const result = await port.commit({
          projectDir,
          expectedSource: admitted.source,
          actionKey: newActionKey(),
          actions,
        });
        if (epoch !== owner || state.projectKey !== projectDir) return result;
        if (!result.ok) {
          publish({
            commitState: result.effect === 'unknown' ? 'unknown' : 'failed',
            error: result.message,
          });
          return result;
        }
        const read = promiseWorkspaceRead(result, labels);
        if (read.status !== 'available')
          throw new Error('promise-workspace/committed-read-unavailable');
        controller.acceptCommitted(checkpoint, read.registry, promiseReadStamp(read));
        admitted = result;
        controller.enterProject(projectDir, read.registry, promiseReadStamp(read));
        publish({ read, commitState: 'idle', error: undefined });
        return result;
      } catch (error) {
        if (epoch === owner && state.projectKey === projectDir)
          publish({
            commitState: 'unknown',
            error: error instanceof Error ? error.message : String(error),
          });
      }
    },
  };
  return session;
}
export type PromiseWorkspaceSession = ReturnType<typeof createPromiseWorkspaceSession>;
