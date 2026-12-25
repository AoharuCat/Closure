import type {
  AtlasAuthorRead,
  AtlasWorkspaceApi,
  AtlasWorkspaceSession,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { useAppStore } from '../../shared/store/appStore';
import { useSettingStore } from '../../shared/store/settingStore';
import type { AtlasEditorPort, AtlasFilePort, AtlasReadingPort } from './ports';
import type { ClosureDesktopApi } from '@closure/shared-contracts';

export interface AtlasWorkspaceHost {
  port: AtlasEditorPort;
  readingPort?: AtlasReadingPort;
  filePort?: AtlasFilePort;
  projectEpoch?: string;
  open?: (signal: AbortSignal) => Promise<AtlasAuthorRead>;
  close?: () => Promise<void>;
}

export interface LiveAtlasWorkspaceHost extends AtlasWorkspaceHost {
  readingPort: AtlasReadingPort;
  filePort: AtlasFilePort;
  projectEpoch: string;
  open(signal: AbortSignal): Promise<AtlasAuthorRead>;
  close(): Promise<void>;
}

/** A renderer lifetime and the actual Main session locator, never write authority. */
export function createAtlasWorkspaceHost(
  projectPath: string,
  api: AtlasWorkspaceApi,
  unavailable: (error: unknown) => void,
  onToolEvent?: ClosureDesktopApi['agent']['onToolEvent'],
): LiveAtlasWorkspaceHost {
  const lifetime = new AbortController();
  const projectEpoch = crypto.randomUUID();
  let session: AtlasWorkspaceSession | undefined;
  let imagePreviewId: string | undefined;
  let archivePreviewId: string | undefined;
  const call = async <T>(
    signal: AbortSignal,
    invoke: (requestId: string) => Promise<T>,
  ): Promise<T> => {
    const ownedSignal = AbortSignal.any([signal, lifetime.signal]);
    ownedSignal.throwIfAborted();
    const requestId = crypto.randomUUID();
    const cancel = () => {
      void api
        .cancel({ projectPath, requestId: crypto.randomUUID(), targetRequestId: requestId })
        .catch((error) => {
          if (!lifetime.signal.aborted) unavailable(error);
          else console.warn('atlas:cancel', error);
        });
    };
    ownedSignal.addEventListener('abort', cancel, { once: true });
    try {
      const result = await invoke(requestId);
      ownedSignal.throwIfAborted();
      return result;
    } catch (error) {
      if (!ownedSignal.aborted) unavailable(error);
      throw error;
    } finally {
      ownedSignal.removeEventListener('abort', cancel);
    }
  };
  const current = () => {
    if (!session) throw new Error('atlas:session-unavailable');
    return session;
  };
  const checkRead = (read: AtlasAuthorRead, expectedSession?: string) => {
    if (
      !sameProjectPath(read.session.projectPath, projectPath) ||
      read.workspace.projectId !== read.session.projectId ||
      (session && read.session.projectId !== session.projectId) ||
      (expectedSession && read.session.sessionId !== expectedSession)
    )
      throw new Error('atlas:read-identity-mismatch');
    return read;
  };
  const port: AtlasEditorPort = {
    subscribe: (projectId, listener) => {
      let listening = true;
      const off = onToolEvent?.((event) => {
        if (
          !listening ||
          lifetime.signal.aborted ||
          session?.projectId !== projectId ||
          typeof event.projectPath !== 'string' ||
          !sameProjectPath(event.projectPath, projectPath)
        )
          return;
        if (
          event.type === 'file:changed' ||
          event.type === 'outline:changed' ||
          event.type === 'chapter:changed' ||
          event.type === 'git:changed'
        ) {
          imagePreviewId = undefined;
          archivePreviewId = undefined;
          listener({ projectId });
        }
      });
      return () => {
        listening = false;
        off?.();
      };
    },
    read: async (projectId, signal) => {
      const captured = current();
      if (projectId !== captured.projectId) throw new Error('atlas:project-mismatch');
      const read = await call(signal, async (requestId) =>
        checkRead(
          await api.read({ projectPath, requestId, sessionId: captured.sessionId }),
          captured.sessionId,
        ),
      );
      return read.workspace;
    },
    edit: (command, signal) =>
      call(signal, (requestId) =>
        api.execute({
          projectPath,
          requestId,
          sessionId: current().sessionId,
          request: { kind: 'edit', command },
        }),
      ),
    undo: (targetOperationId, identity, signal) =>
      call(signal, (requestId) =>
        api.execute({
          projectPath,
          requestId,
          sessionId: current().sessionId,
          request: { kind: 'undo', targetOperationId, identity },
        }),
      ),
    redo: (targetOperationId, identity, signal) =>
      call(signal, (requestId) =>
        api.execute({
          projectPath,
          requestId,
          sessionId: current().sessionId,
          request: { kind: 'redo', targetOperationId, identity },
        }),
      ),
    reconcile: (operationId, signal) =>
      call(signal, async (requestId) => {
        const result = await api.reconcile({
          projectPath,
          requestId,
          sessionId: current().sessionId,
          operationId,
        });
        if (result.status === 'location-lifecycle')
          throw new Error('atlas:location-reconcile-requires-card-consumer');
        return result;
      }),
    generate: (request, signal) =>
      call(signal, (requestId) =>
        api.generate({ projectPath, requestId, sessionId: current().sessionId, request }),
      ),
    adoptGeneration: (input, signal) =>
      call(signal, (requestId) =>
        api.adoptGeneration({ projectPath, requestId, sessionId: current().sessionId, ...input }),
      ),
    adoptManagedImage: async (adoption, signal) => {
      const result = await call(signal, (requestId) =>
        api.adoptManagedImage({ projectPath, requestId, sessionId: current().sessionId, adoption }),
      );
      if (
        result.status === 'settled' &&
        (result.delivery.receipt.status === 'applied' ||
          result.delivery.receipt.status === 'no-op') &&
        imagePreviewId === adoption.previewId
      )
        imagePreviewId = undefined;
      return result;
    },
    canRetryManagedImage: (adoption) =>
      !lifetime.signal.aborted && imagePreviewId === adoption.previewId,
    archiveMapping: (discovery, signal) =>
      call(signal, (requestId) =>
        api.archiveMapping({ projectPath, requestId, sessionId: current().sessionId, discovery }),
      ),
    adoptArchive: async (adoption, signal) => {
      const result = await call(signal, (requestId) =>
        api.adoptArchive({ projectPath, requestId, sessionId: current().sessionId, adoption }),
      );
      if (
        result.status === 'settled' &&
        (result.delivery.receipt.status === 'applied' ||
          result.delivery.receipt.status === 'no-op') &&
        archivePreviewId === adoption.previewId
      )
        archivePreviewId = undefined;
      return result;
    },
    canRetryArchive: (adoption) =>
      !lifetime.signal.aborted && archivePreviewId === adoption.previewId,
    storyEvents: (input, signal) =>
      call(signal, (requestId) =>
        api.storyEvents({ projectPath, requestId, sessionId: current().sessionId, ...input }),
      ),
    executeStory: (request, signal) =>
      call(signal, (requestId) =>
        api.executeStory({
          projectPath,
          requestId,
          sessionId: current().sessionId,
          command: request.command,
          selection: request.selection,
        }),
      ),
    bindingTargets: (input, signal) =>
      call(signal, (requestId) =>
        api.bindingTargets({ projectPath, requestId, sessionId: current().sessionId, ...input }),
      ),
    resolveEntry: (target, signal) =>
      call(signal, (requestId) =>
        api.resolveEntry({ projectPath, requestId, sessionId: current().sessionId, target }),
      ),
    sourceNavigation: async (target, signal) => {
      const captured = current();
      const project = useAppStore.getState().currentProject;
      let departed =
        !project ||
        project.projectId !== captured.projectId ||
        !sameProjectPath(project.path, projectPath);
      const off = useAppStore.subscribe((state) => {
        const next = state.currentProject;
        if (next?.projectId !== project?.projectId || !sameProjectPath(next?.path, project?.path))
          departed = true;
      });
      try {
        const result = await call(signal, (requestId) =>
          api.sourceNavigation({ projectPath, requestId, sessionId: captured.sessionId, target }),
        );
        signal.throwIfAborted();
        if (departed) return { status: 'not-opened', reason: 'project-changed' };
        if (result.status !== 'ready') return result;
        const chapter = result.target;
        if (
          chapter.projectId !== captured.projectId ||
          chapter.chapterId !== chapter.source.sourceId
        )
          return { status: 'not-opened', reason: 'route-unavailable' };
        const state = useAppStore.getState();
        const existing = state.openFiles.find((file) =>
          sameProjectPath(file.path, chapter.filePath),
        );
        if (existing && (existing.kind !== 'text' || existing.content !== chapter.content))
          return { status: 'not-opened', reason: 'open-manuscript-differs' };
        // Route into the Writing page via navigateFromAtlas rather than forcing a raw file tab.
        state.selectChapter(chapter.chapterId);
        state.navigateFromAtlas(
          projectPath,
          {
            host: 'writing',
            chapterId: chapter.chapterId,
            ...(target.collection === 'objects' ? { objectId: target.entityId } : {}),
          },
          target.collection === 'objects' ? { sourceObjectId: target.entityId } : undefined,
        );
        const next = useAppStore.getState();
        return !departed &&
          next.mainView === 'page' &&
          next.activePage === 'writing' &&
          next.atlasHostTarget?.target.host === 'writing' &&
          next.atlasHostTarget.target.chapterId === chapter.chapterId
          ? { status: 'opened' }
          : { status: 'not-opened', reason: 'route-unavailable' };
      } finally {
        off();
      }
    },
    openDetail: async (object, context, signal) => {
      const ownedSignal = AbortSignal.any([signal, lifetime.signal]);
      ownedSignal.throwIfAborted();
      const captured = current();
      if (context.projectId !== captured.projectId) return;
      const state = useAppStore.getState();
      if (
        !state.currentProject ||
        state.currentProject.projectId !== captured.projectId ||
        !sameProjectPath(state.currentProject.path, projectPath)
      )
        return;
      const cardId = object.locationId?.trim() || undefined;
      if (cardId) {
        const setting = useSettingStore.getState();
        setting.setSettingTab('cards');
        setting.selectSettingCard(cardId);
        setting.requestSettingDetailOpen();
      }
      state.navigateFromAtlas(
        projectPath,
        {
          host: 'setting',
          ...(cardId ? { assetCardId: cardId } : {}),
          cardType: 'location',
          objectId: object.objectId,
        },
        { sourceObjectId: object.objectId },
      );
    },
    query: (kind, scope, input, signal) =>
      call(signal ?? new AbortController().signal, (requestId) =>
        api.query({ projectPath, requestId, sessionId: current().sessionId, kind, scope, input }),
      ),
  };
  const readingPort: AtlasReadingPort = {
    contextOptions: (input, signal) =>
      call(signal, (requestId) =>
        api.contextOptions({ projectPath, requestId, sessionId: current().sessionId, ...input }),
      ),
    selectContext: (selection, signal) =>
      call(signal, (requestId) =>
        api.selectContext({ projectPath, requestId, sessionId: current().sessionId, selection }),
      ),
    readQualified: (selectionId, collection, options, signal) =>
      call(signal, (requestId) =>
        api.readQualified({
          projectPath,
          requestId,
          sessionId: current().sessionId,
          selectionId,
          collection,
          ...options,
        }),
      ),
    queryQualified: (selectionId, kind, input, signal) =>
      call(signal, (requestId) =>
        api.queryQualified({
          projectPath,
          requestId,
          sessionId: current().sessionId,
          selectionId,
          kind,
          input,
        }),
      ),
    sceneQualified: (selectionId, options, signal) =>
      call(signal, (requestId) =>
        api.sceneQualified({
          projectPath,
          requestId,
          sessionId: current().sessionId,
          selectionId,
          ...options,
        }),
      ),
  };
  const filePort: AtlasFilePort = {
    saveArchive: (signal) =>
      call(signal, (requestId) =>
        api.saveArchive({ projectPath, requestId, sessionId: current().sessionId }),
      ),
    savePng: (image, signal) =>
      call(signal, (requestId) =>
        api.savePng({ projectPath, requestId, sessionId: current().sessionId, image }),
      ),
    openArchive: async (signal) => {
      imagePreviewId = undefined;
      archivePreviewId = undefined;
      const result = await call(signal, (requestId) =>
        api.openArchive({ projectPath, requestId, sessionId: current().sessionId }),
      );
      if (
        (result.status === 'ready' || result.status === 'needs-mapping') &&
        result.kind === 'archive'
      )
        archivePreviewId = result.previewId;
      return result;
    },
    chooseBaseImage: async (signal) => {
      imagePreviewId = undefined;
      archivePreviewId = undefined;
      const result = await call(signal, (requestId) =>
        api.chooseBaseImage({ projectPath, requestId, sessionId: current().sessionId }),
      );
      if (result.status === 'ready' && result.kind === 'base-image')
        imagePreviewId = result.previewId;
      return result;
    },
    readPreviewImage: (previewId, signal) =>
      call(signal, (requestId) =>
        api.readPreviewImage({ projectPath, requestId, sessionId: current().sessionId, previewId }),
      ),
    readManagedImage: (input, signal) =>
      call(signal, (requestId) =>
        api.readManagedImage({ projectPath, requestId, sessionId: current().sessionId, ...input }),
      ),
    discardPreview: (previewId, signal) => {
      if (imagePreviewId === previewId) imagePreviewId = undefined;
      if (archivePreviewId === previewId) archivePreviewId = undefined;
      return call(signal, (requestId) =>
        api.discardPreview({ projectPath, requestId, sessionId: current().sessionId, previewId }),
      );
    },
  };
  return {
    port,
    readingPort,
    filePort,
    projectEpoch,
    async open(signal: AbortSignal): Promise<AtlasAuthorRead> {
      const read = checkRead(
        await call(signal, (requestId) => api.open({ projectPath, requestId })),
      );
      if (session?.sessionId !== read.session.sessionId) {
        imagePreviewId = undefined;
        archivePreviewId = undefined;
      }
      session = read.session;
      return read;
    },
    async close(): Promise<void> {
      lifetime.abort();
      if (session)
        await api.close({
          projectPath,
          requestId: crypto.randomUUID(),
          sessionId: session.sessionId,
        });
    },
  };
}
