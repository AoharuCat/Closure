import { app, dialog, net, session, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import path from 'node:path';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  observabilityCommandSchema,
  type ObservabilityCommandResult,
  type ObservabilitySnapshot,
} from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import { isPackagedRuntime } from '@closure/shell-core/bootstrap/runtimePackaging';
import { getAppVersion } from '../appVersion';
import {
  getLogger,
  getDesktopLogStatus,
  flushDesktopLogs,
  readRecentSafeLogRecords,
  subscribeDesktopLogErrors,
} from '@closure/shell-core/logger';
import {
  allowReadableStaticRoot,
  assertExternalSaveDialogPath,
  assertSafePath,
  getRevealableRoots,
  issueTransientFileGrant,
  revokeReadableStaticRoot,
  revokeRevealableRoot,
  revokeTransientFileGrant,
} from '@closure/shell-core/core/pathGuard';
import {
  ensureSaveDialogExtension,
  expandLinuxCaseInsensitiveFilters,
} from '@closure/shell-core/ipc/linuxDialogFilters';
import { subscribeToolEventsInternal } from '@closure/shell-core/core/toolNotify';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { ObservationService } from './service';
import { ObservationFault } from './files';
import { resolveObservationConfiguration } from './configuration';
import { installObservationEvents } from './events';
import { classifyUnknownErrorFailureKind } from '@closure/shell-core/observability/incidentSink';
import { consumeStartupSummary } from './startup';

declare const __CLOSURE_OBSERVABILITY_BUILD_ORIGIN__: string | undefined;
declare const __CLOSURE_OBSERVABILITY_INGEST_KEY__: string | undefined;
declare const __CLOSURE_BUILD_ID__: string | undefined;

let active: ObservationService | undefined;
let stop: (() => void) | undefined;
export function currentObservability(): ObservationService | undefined {
  return active;
}
function documentUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    url.hash = '';
    if (
      process.platform === 'win32' &&
      url.protocol === 'file:' &&
      /^\/[a-z]:\//i.test(url.pathname)
    ) {
      url.pathname = `/${url.pathname[1]!.toUpperCase()}${url.pathname.slice(2)}`;
    }
    return url.href;
  } catch {
    return null;
  }
}

export function startObservability(
  getMainWindow: () => BrowserWindow | null,
  rendererDocumentUrl: string,
): void {
  if (active) return;
  const trusted = documentUrl(rendererDocumentUrl);
  const assertSender = (event: IpcMainInvokeEvent) => {
    const window = getMainWindow();
    if (
      !window ||
      window.isDestroyed() ||
      event.sender !== window.webContents ||
      event.sender.isDestroyed() ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      !trusted ||
      documentUrl(event.senderFrame.url) !== trusted ||
      documentUrl(event.sender.getURL()) !== trusted
    )
      throw new Error('observability/untrusted-sender');
  };
  const resolvedConfig = resolveObservationConfiguration(isPackagedRuntime(app), process.env, {
    origin:
      typeof __CLOSURE_OBSERVABILITY_BUILD_ORIGIN__ === 'string'
        ? __CLOSURE_OBSERVABILITY_BUILD_ORIGIN__
        : undefined,
    ingestKey:
      typeof __CLOSURE_OBSERVABILITY_INGEST_KEY__ === 'string'
        ? __CLOSURE_OBSERVABILITY_INGEST_KEY__
        : undefined,
    buildId: typeof __CLOSURE_BUILD_ID__ === 'string' ? __CLOSURE_BUILD_ID__ : undefined,
  });
  const service = (active = new ObservationService({
    db: getDb(),
    cacheDirectory: path.join(app.getPath('userData'), 'diagnostic-attachments'),
    environment: {
      schemaVersion: 1,
      release: getAppVersion(),
      buildId: resolvedConfig.buildId,
      platform:
        process.platform === 'win32'
          ? 'windows'
          : process.platform === 'darwin'
            ? 'macos'
            : process.platform === 'linux'
              ? 'linux'
              : 'unknown',
      arch: process.arch === 'x64' || process.arch === 'arm64' ? process.arch : 'unknown',
    },
    endpoint: resolvedConfig.endpoint,
    ingestKey: resolvedConfig.ingestKey,
    online: () => net.isOnline(),
    fetch: (url, init) => session.fromPartition('closure-observability').fetch(url, init),
    readSafeLogs: readRecentSafeLogRecords,
  }));
  if (consumeStartupSummary(app.getPath('userData'), service.repo.db) === 'retained') {
    getLogger().warn({ code: 'startup-summary-retained' }, 'diagnostic sender unavailable');
  }
  const broadcast = (snapshot: ObservabilitySnapshot) => {
    const window = getMainWindow();
    const wc = window?.webContents;
    if (
      window &&
      !window.isDestroyed() &&
      wc &&
      !wc.isDestroyed() &&
      wc.mainFrame &&
      !wc.mainFrame.isDestroyed?.() &&
      documentUrl(wc.getURL()) === trusted
    ) {
      wc.send('observability:changed', snapshot);
    }
  };
  const offChanged = service.subscribe(broadcast);
  const offOperations = installObservationEvents({
    operation: (...args) => service.recordOperation(...args),
    capture: (event) => service.capture(event),
  });
  const domain = defineGuardedIpcDomain({
    domain: 'observability-logging',
    idempotent: false,
    syncPrecheck: true,
    assertSender,
  });
  domain.handle('observability:read', () => service.read());
  domain.handle(
    'observability:command',
    async (event, raw: unknown): Promise<ObservabilityCommandResult> => {
      const parsed = observabilityCommandSchema.safeParse(raw);
      if (!parsed.success) return { ok: false, error: 'invalid-input' };
      const command = parsed.data;
      try {
        if (command.type === 'select-files') {
          if (
            command.kind === 'native_dump' &&
            (process.platform !== 'win32' || command.acknowledgeSensitive !== true)
          )
            return { ok: false, error: 'invalid-input' };
          const window = getMainWindow()!;
          const result = await dialog.showOpenDialog(window, {
            properties: ['openFile', 'multiSelections'],
            filters: expandLinuxCaseInsensitiveFilters([
              {
                name: 'Diagnostics',
                extensions:
                  command.kind === 'native_dump'
                    ? ['dmp']
                    : command.kind === 'screenshot'
                      ? ['png', 'jpg', 'jpeg']
                      : command.kind === 'text'
                        ? ['txt', 'log', 'json']
                        : ['png', 'jpg', 'jpeg', 'txt', 'log', 'json'],
              },
            ]),
          });
          assertSender(event);
          if (result.canceled) return { ok: false, error: 'cancelled', snapshot: service.read() };
          const addedReadable: string[] = [];
          const addedRevealable: string[] = [];
          const issuedGrantIds: string[] = [];
          const existingRevealable = new Set(getRevealableRoots());
          for (const target of new Set(result.filePaths)) {
            const grant = issueTransientFileGrant(target, {
              senderId: event.sender.id,
              purpose: 'observability-select',
              maxUses: 1,
            });
            issuedGrantIds.push(grant.grantId);
            let alreadyReadable = false;
            try {
              assertSafePath(target);
              alreadyReadable = true;
            } catch {
              alreadyReadable = false;
            }
            if (!alreadyReadable) {
              const resolved = path.resolve(target);
              const wasRevealable = existingRevealable.has(resolved);
              allowReadableStaticRoot(resolved);
              addedReadable.push(resolved);
              if (!wasRevealable) addedRevealable.push(resolved);
            }
          }
          try {
            return service.stageSelectedFiles(result.filePaths, command.kind);
          } finally {
            for (const id of issuedGrantIds) revokeTransientFileGrant(id);
            for (const target of addedReadable) revokeReadableStaticRoot(target);
            for (const target of addedRevealable) revokeRevealableRoot(target);
          }
        }
        if (command.type === 'export-draft') {
          const contents = service.exportContents(command.draftId);
          const result = await dialog.showSaveDialog(getMainWindow()!, {
            defaultPath: 'closure-diagnostics.json',
            filters: [{ name: 'JSON', extensions: ['json'] }],
          });
          assertSender(event);
          if (result.canceled || !result.filePath)
            return { ok: true, snapshot: service.read(), exported: false };
          const target = assertExternalSaveDialogPath(
            ensureSaveDialogExtension(result.filePath, 'json'),
            { allowedExtensions: ['.json'] },
          );
          atomicWriteFileSync(target, contents, 'utf8');
          return { ok: true, snapshot: service.read(), exported: true };
        }
        const result = await service.command(command);
        void service
          .pump()
          .catch(() =>
            getLogger().warn(
              { code: 'observability-pump-failed' },
              'diagnostic sender unavailable',
            ),
          );
        return result;
      } catch (error) {
        getLogger().warn(
          { code: 'observability-local-operation-failed' },
          'diagnostic local operation failed',
        );
        return {
          ok: false,
          error: error instanceof ObservationFault ? error.code : 'storage-failed',
          snapshot: service.read(),
        };
      }
    },
  );
  const onUncaught = () =>
    service.capture({
      code: 'unexpected_error',
      source: 'main',
      severity: 'fatal',
      outcome: 'unknown',
      failureKind: 'bug',
    });
  const onRejected = (reason: unknown) =>
    service.capture({
      code: 'unhandled_rejection',
      source: 'main',
      severity: 'error',
      outcome: 'unknown',
      failureKind: classifyUnknownErrorFailureKind(reason),
    });
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onRejected);
  const rendererGone = (
    _event: Electron.Event,
    contents: Electron.WebContents,
    details?: Electron.RenderProcessGoneDetails,
  ) => {
    if (details?.reason === 'clean-exit') return;
    if (getMainWindow()?.webContents === contents)
      service.capture({
        code: 'renderer_crash',
        source: 'renderer',
        severity: 'fatal',
        outcome: 'unknown',
        failureKind: 'bug',
      });
  };
  app.on('render-process-gone', rendererGone);
  const offBusiness = subscribeToolEventsInternal((event) => {
    switch (event.type) {
      case 'closure:indexed':
        service.recordOperation('index', event.status === 'success' ? 'succeeded' : 'failed');
        break;
      case 'project:quarantined':
        service.capture({
          code: 'storage_failed',
          source: 'storage',
          severity: 'error',
          outcome: event.recovered ? 'recovered' : 'failed',
          failureKind: 'storage',
        });
        break;
      case 'backup:auto':
        if (event.status === 'failed')
          service.capture({
            code: 'background_failed',
            source: 'background',
            severity: 'warning',
            outcome: 'failed',
            failureKind: 'storage',
          });
        break;
    }
  });
  let logFailure: string | undefined;
  const captureLogFailure = (at: string) => {
    if (at === logFailure) return;
    logFailure = at;
    service.capture({
      code: 'log_write_failed',
      source: 'storage',
      severity: 'warning',
      outcome: 'unknown',
      failureKind: 'storage',
    });
    void flushDesktopLogs();
    void service
      .pump()
      .catch(() =>
        getLogger().warn({ code: 'observability-pump-failed' }, 'diagnostic sender unavailable'),
      );
  };
  const initialLogError = getDesktopLogStatus()?.lastError;
  if (initialLogError) captureLogFailure(initialLogError.at);
  const offLogErrors = subscribeDesktopLogErrors((err) => captureLogFailure(err.at));
  void service
    .pump()
    .catch(() =>
      getLogger().warn(
        { code: 'observability-startup-pump-failed' },
        'diagnostic sender unavailable',
      ),
    );
  stop = () => {
    offLogErrors();
    service.dispose();
    offChanged();
    offBusiness();
    offOperations();
    process.removeListener('uncaughtException', onUncaught);
    process.removeListener('unhandledRejection', onRejected);
    app.removeListener('render-process-gone', rendererGone);
    domain.dispose();
    active = undefined;
    stop = undefined;
  };
}
export function stopObservability(): void {
  stop?.();
}
