import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { type SdkNwmIndexResult, type SdkNwmSettingsStatus } from '@closure/shared-contracts';
import {
  SDK_NWM_SETTINGS_CHANNELS,
  sdkNwmSettingsCommandSchema,
  sdkNwmIndexRequestSchema,
  sdkNwmIndexLocatorSchema,
} from '@closure/shared-contracts/server';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { getProject, getProjectById } from '@closure/storage-engine/db/projectRepository';
import type { SdkNwmApplication } from '../graphRag/application';
import { SdkNwmApplicationError } from '@closure/storage-engine/graphRag/configuration';
import { getSenderWatchedProjectAssociation } from '@closure/shell-core/core/watchedProjectRegistry';
import { normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import { captureAuthorizedNativeProject } from '../core/nativeProjectAuthority';
import { canonicalDocumentUrl as documentUrl } from './rendererDocumentUrl';
import {
  assertNotShowcaseSandboxWrite,
  assertSenderBoundToProject,
  isShowcaseSandboxTarget,
  resolveSenderActiveProjectScope,
} from '@closure/shell-core/core/showcaseExecutionPolicy';

function extractRequestedProjectId(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const candidate = (raw as { projectId?: unknown }).projectId;
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim();
  }
  return undefined;
}

function scopeSdkNwmStatus(
  status: SdkNwmSettingsStatus,
  opts: { isShowcase: boolean; allowedProjectId?: string; hasBoundScope: boolean },
): SdkNwmSettingsStatus {
  if (!status || !Array.isArray(status.projects)) return status;
  if (opts.isShowcase) return { ...status, projects: [] };
  if (opts.allowedProjectId) {
    return {
      ...status,
      projects: status.projects.filter(
        (p) =>
          p.projectId === opts.allowedProjectId &&
          !isShowcaseSandboxTarget({ projectId: p.projectId }),
      ),
    };
  }
  if (opts.hasBoundScope) return { ...status, projects: [] };
  return {
    ...status,
    projects: status.projects.filter((p) => !isShowcaseSandboxTarget({ projectId: p.projectId })),
  };
}

/** Fixed settings and explicit author indexing only. Raw graph commands, native
 * callback authority and source payloads stay in Main. */
export function registerSdkNwmIpc(
  service: SdkNwmApplication,
  getMainWindow: () => BrowserWindow | null,
  rendererDocumentUrl: string,
): () => void {
  const trustedDocument = documentUrl(rendererDocumentUrl);
  const builds = new Map<
    string,
    { sender: IpcMainInvokeEvent['sender']; controller: AbortController }
  >();
  const key = (projectId: string, actionId: string) => JSON.stringify([projectId, actionId]);
  const assertSender = (event: IpcMainInvokeEvent) => {
    const window = getMainWindow();
    if (
      !window ||
      window.isDestroyed() ||
      event.sender !== window.webContents ||
      event.sender.isDestroyed() ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      !trustedDocument ||
      documentUrl(event.senderFrame.url) !== trustedDocument ||
      documentUrl(event.sender.getURL()) !== trustedDocument
    ) {
      throw new Error('sdk-nwm/untrusted-sender');
    }
  };

  const domain = defineGuardedIpcDomain({
    domain: 'local-ml',
    idempotent: false,
    syncPrecheck: true,
    assertSender,
  });

  domain.handle(SDK_NWM_SETTINGS_CHANNELS.read, (event, raw?: unknown) => {
    const requestedProjectId = extractRequestedProjectId(raw);
    const requestedRecord =
      requestedProjectId && typeof getProjectById === 'function'
        ? getProjectById(requestedProjectId)
        : undefined;
    const association = getSenderWatchedProjectAssociation(event.sender.id);
    const matchedAssociation =
      association && association.sender === event.sender ? association : undefined;
    const watchedProject =
      matchedAssociation && typeof getProject === 'function'
        ? getProject(matchedAssociation.projectDir)
        : undefined;

    if (requestedProjectId) {
      assertSenderBoundToProject(event, {
        projectId: requestedProjectId,
        ...(requestedRecord?.path ? { projectDir: requestedRecord.path } : {}),
        channel: SDK_NWM_SETTINGS_CHANNELS.read,
      });
      if (
        matchedAssociation &&
        (!requestedRecord?.path ||
          requestedRecord.deletedAt ||
          normalizeProjectKey(requestedRecord.path) !==
            normalizeProjectKey(matchedAssociation.projectDir))
      ) {
        throw new Error(`${SDK_NWM_SETTINGS_CHANNELS.read}: cross-project access denied`);
      }
    } else if (matchedAssociation) {
      assertSenderBoundToProject(event, {
        projectDir: matchedAssociation.projectDir,
        ...(watchedProject?.projectId ? { projectId: watchedProject.projectId } : {}),
        channel: SDK_NWM_SETTINGS_CHANNELS.read,
      });
    }

    const effectiveProjectId =
      requestedProjectId ??
      (watchedProject && !watchedProject.deletedAt ? watchedProject.projectId : undefined);
    const isShowcase = isShowcaseSandboxTarget({
      event,
      ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
      ...(requestedRecord?.path ? { projectDir: requestedRecord.path } : {}),
      ...(matchedAssociation?.projectDir
        ? { watchedProjectDir: matchedAssociation.projectDir }
        : {}),
    });
    const activeScope = resolveSenderActiveProjectScope(event);
    const readScoped = () =>
      scopeSdkNwmStatus(service.read(), {
        isShowcase,
        allowedProjectId: effectiveProjectId ?? activeScope?.projectId ?? undefined,
        hasBoundScope: Boolean(matchedAssociation || activeScope),
      });

    if (isShowcase) {
      return readScoped();
    }

    if (
      typeof service.ensureProjectReady === 'function' &&
      matchedAssociation &&
      effectiveProjectId
    ) {
      try {
        return service.ensureProjectReady(effectiveProjectId).then(
          () => readScoped(),
          () => readScoped(),
        );
      } catch {
        // Best-effort auto-ready when project is open; service.read() remains authoritative.
      }
    }
    return readScoped();
  });

  domain.handle(SDK_NWM_SETTINGS_CHANNELS.command, (event, raw: unknown) => {
    const parsed = sdkNwmSettingsCommandSchema.safeParse(raw);
    if (!parsed.success) return { ok: false as const, errorCode: 'invalid-input' as const };
    const command = parsed.data;
    const association =
      'projectId' in command ? getSenderWatchedProjectAssociation(event.sender.id) : undefined;
    if ('projectId' in command) {
      const initialRecord = getProjectById(command.projectId);
      assertNotShowcaseSandboxWrite({
        event,
        projectId: command.projectId,
        ...(initialRecord?.path ? { projectDir: initialRecord.path } : {}),
        ...(association?.projectDir ? { watchedProjectDir: association.projectDir } : {}),
      });
      assertSenderBoundToProject(event, {
        projectId: command.projectId,
        ...(initialRecord?.path ? { projectDir: initialRecord.path } : {}),
        channel: SDK_NWM_SETTINGS_CHANNELS.command,
      });
    }
    const assertCurrent = () => {
      assertSender(event);
      if ('projectId' in command) {
        const record = getProjectById(command.projectId);
        assertNotShowcaseSandboxWrite({
          event,
          projectId: command.projectId,
          ...(record?.path ? { projectDir: record.path } : {}),
          ...(association?.projectDir ? { watchedProjectDir: association.projectDir } : {}),
        });
        assertSenderBoundToProject(event, {
          projectId: command.projectId,
          ...(record?.path ? { projectDir: record.path } : {}),
          channel: SDK_NWM_SETTINGS_CHANNELS.command,
        });
        if (
          !association ||
          association.sender !== event.sender ||
          getSenderWatchedProjectAssociation(event.sender.id) !== association ||
          !record?.path ||
          record.deletedAt ||
          normalizeProjectKey(record.path) !== normalizeProjectKey(association.projectDir)
        ) {
          throw new SdkNwmApplicationError('project-not-found');
        }
      }
    };
    const result = service.command(command, assertCurrent);
    const scopeResult = (res: Awaited<ReturnType<SdkNwmApplication['command']>>) => {
      if (!res || typeof res !== 'object' || !res.ok || !('status' in res) || !res.status)
        return res;
      const assoc = getSenderWatchedProjectAssociation(event.sender.id);
      const matched = assoc && assoc.sender === event.sender ? assoc : undefined;
      const proj =
        matched && typeof getProject === 'function' ? getProject(matched.projectDir) : undefined;
      const activeScope = resolveSenderActiveProjectScope(event);
      const isShowcase = isShowcaseSandboxTarget({
        event,
        ...(proj?.projectId ? { projectId: proj.projectId } : {}),
        ...(matched?.projectDir ? { watchedProjectDir: matched.projectDir } : {}),
      });
      return {
        ...res,
        status: scopeSdkNwmStatus(res.status, {
          isShowcase,
          allowedProjectId:
            (proj && !proj.deletedAt ? proj.projectId : undefined) ??
            activeScope?.projectId ??
            undefined,
          hasBoundScope: Boolean(matched || activeScope),
        }),
      };
    };
    return Promise.resolve(result).then(scopeResult);
  });

  domain.handle(
    SDK_NWM_SETTINGS_CHANNELS.buildIndex,
    async (event, raw: unknown): Promise<SdkNwmIndexResult> => {
      const parsed = sdkNwmIndexRequestSchema.safeParse(raw);
      if (!parsed.success) return { ok: false, errorCode: 'invalid-input' };
      const input = parsed.data;
      const project = getProjectById(input.projectId);
      assertNotShowcaseSandboxWrite({
        event,
        projectId: input.projectId,
        ...(project?.path ? { projectDir: project.path } : {}),
      });
      assertSenderBoundToProject(event, {
        projectId: input.projectId,
        ...(project?.path ? { projectDir: project.path } : {}),
        channel: SDK_NWM_SETTINGS_CHANNELS.buildIndex,
      });
      if (!project?.path || project.deletedAt || project.identityBackfillPending) {
        throw new SdkNwmApplicationError('project-not-found');
      }
      const authorization = captureAuthorizedNativeProject(event, project.path);
      const id = key(input.projectId, input.actionId);
      if (builds.has(id)) return { ok: false, errorCode: 'index-in-progress' };
      const controller = new AbortController();
      const sender = event.sender;
      const assertCurrent = () => {
        controller.signal.throwIfAborted();
        assertSender(event);
        authorization.assertCurrent();
        const current = getProjectById(input.projectId);
        if (!current || current.deletedAt || current.path !== project.path) {
          throw new SdkNwmApplicationError('project-not-found');
        }
      };
      const abort = () => controller.abort();
      const navigation = (
        _event: Electron.Event,
        _url: string,
        inPlace: boolean,
        mainFrame: boolean,
      ) => {
        if (mainFrame && !inPlace) abort();
      };
      builds.set(id, { sender, controller });
      sender.on('destroyed', abort);
      sender.on('did-start-navigation', navigation);
      try {
        const { buildSdkNwmIndex } = await import('../graphRag/nativeAuthority');
        assertCurrent();
        const record = await buildSdkNwmIndex({
          ...input,
          projectPath: authorization.projectPath,
          signal: controller.signal,
          assertCurrent,
        });
        assertCurrent();
        return {
          ok: true,
          generationId: record.id,
          scopeKey: record.payload.scopeKey,
          viewKey: record.payload.viewKey,
          counts: {
            chunks: record.payload.projection.chunks.length,
            entities: record.payload.projection.entities.length,
            relations: record.payload.projection.relations.length,
          },
        };
      } catch {
        return {
          ok: false,
          errorCode: controller.signal.aborted ? 'cancelled' : 'index-operation-unconfirmed',
        };
      } finally {
        builds.delete(id);
        sender.removeListener('destroyed', abort);
        sender.removeListener('did-start-navigation', navigation);
      }
    },
  );

  domain.handle(SDK_NWM_SETTINGS_CHANNELS.cancelIndex, (event, raw: unknown) => {
    const input = sdkNwmIndexLocatorSchema.parse(raw);
    const pending = builds.get(key(input.projectId, input.actionId));
    if (!pending || pending.sender !== event.sender) return { cancelled: false };
    pending.controller.abort();
    return { cancelled: true };
  });

  const unsubscribe = service.subscribe((status) => {
    const window = getMainWindow();
    if (
      window &&
      !window.isDestroyed() &&
      !window.webContents.isDestroyed() &&
      trustedDocument &&
      documentUrl(window.webContents.getURL()) === trustedDocument
    ) {
      const assoc = getSenderWatchedProjectAssociation(window.webContents.id);
      const matched = assoc && assoc.sender === window.webContents ? assoc : undefined;
      const proj =
        matched && typeof getProject === 'function' ? getProject(matched.projectDir) : undefined;
      const activeScope = resolveSenderActiveProjectScope(window.webContents.id);
      const isShowcase = isShowcaseSandboxTarget({
        senderId: window.webContents.id,
        ...(proj?.projectId ? { projectId: proj.projectId } : {}),
        ...(matched?.projectDir ? { watchedProjectDir: matched.projectDir } : {}),
      });
      const scoped = scopeSdkNwmStatus(status, {
        isShowcase,
        allowedProjectId:
          (proj && !proj.deletedAt ? proj.projectId : undefined) ??
          activeScope?.projectId ??
          undefined,
        hasBoundScope: Boolean(matched || activeScope),
      });
      window.webContents.send(SDK_NWM_SETTINGS_CHANNELS.changed, scoped);
    }
  });

  return () => {
    for (const build of builds.values()) build.controller.abort();
    unsubscribe();
    domain.dispose();
  };
}
