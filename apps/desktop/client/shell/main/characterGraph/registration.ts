import { app, type BrowserWindow, type IpcMainInvokeEvent, type WebContents } from 'electron';
import {
  characterGraphGetDualTrackSnapshotInputSchema,
  WORLD_SIM_V2_IPC_CHANNELS,
  type CharacterGraphGetDualTrackSnapshotResult,
} from '@closure/shared-contracts';
import { defineDomainAction } from '../security/domainAction';
import { resolveProjectWorkIdentity } from '../fs/sourceObserver';
import { assertProjectRestoreAdmissionOpen } from '@closure/storage-engine/fs/projectWriteLock';
import { runWithPathGuardFlightMemo } from '@closure/shell-core/core/pathGuard';
import { runWithNativeReadonlyScope } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { captureAuthorizedNativeProject } from '../core/nativeProjectAuthority';
import { createSceneAuthorCapture } from '../ipc/sceneAuthorContext';
import {
  assertSenderBoundToProject,
  isShowcaseSandboxTarget,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { installNativeCharacterGraph } from '../runtime/piDurable/dialogueHostRegistry';
import './nativeOwner';
import type {
  CharacterGraphNativeInstallation,
  installCharacterGraphNativeHost,
} from './nativeOwner';
import { createCharacterGraphNavigationDelivery } from './navigationDelivery';
import { readDualTrackCharacterGraphSnapshot } from './producer';
import { registerCharacterGraphReadIpc } from './readIpc';
import { registerCharacterGraphCommandIpc } from './ipc';
import { createShowcaseReadonlyNativeCharacterGraph } from './showcaseReadonlyGraph';
import { upgradeAuthorDomainBeforeEdit } from './authorDomainUpgrade';

type NativeGraph = ReturnType<typeof installCharacterGraphNativeHost>;
type Capture = ReturnType<ReturnType<typeof createSceneAuthorCapture>>;

export interface CharacterGraphRegistrationOptions {
  getMainWindow(): BrowserWindow | null;
  rendererDocumentUrl: string;
  openNavigation?: CharacterGraphNativeInstallation['openNavigation'];
  /** Main's actual selected original/question/source resolver, when one exists. */
  resolveHistoricalHost?: CharacterGraphNativeInstallation['resolveHistoricalHost'];
}

/** Seventeen fixed IPC callbacks share one producer per live document/project.
 * Slots retain installation lifetime only; native originals and receipts stay native.
 */
export function registerCharacterGraphIpc(options: CharacterGraphRegistrationOptions): () => void {
  const capture = createSceneAuthorCapture(options.getMainWindow, options.rendererDocumentUrl);
  type Slot = {
    projectPath: string;
    frame: IpcMainInvokeEvent['senderFrame'];
    graph: Promise<NativeGraph>;
    assertCurrent(): void;
    dispose(): void;
  };
  const slots = new Map<WebContents, Slot>();
  let closed = false;

  const captureNativeGraph = async (
    request: Capture,
    event: IpcMainInvokeEvent,
    forWrite = false,
  ): Promise<NativeGraph> =>
    runWithNativeReadonlyScope(request.projectPath, () =>
      runWithPathGuardFlightMemo(async () => {
        await request.assertCurrent();
        if (forWrite && !isShowcaseSandboxTarget({ projectDir: request.projectPath })) {
          await upgradeAuthorDomainBeforeEdit(request.projectPath, () => request.assertCurrent());
        }
        if (closed) throw new Error('character-graph:registration-closed');
        const { sender, senderFrame: frame } = event;
        let slot = slots.get(sender);
        if (slot && (slot.projectPath !== request.projectPath || slot.frame !== frame)) {
          slot.dispose();
          slot = undefined;
        }
        const createdSlot = !slot;
        if (!slot) {
          const window = options.getMainWindow();
          const authorization = captureAuthorizedNativeProject(event, request.projectPath);
          // This independent capture stays subscribed after the request capture is disposed.
          const document = capture(event, authorization.projectPath);
          const controller = new AbortController();
          const signal = AbortSignal.any([document.signal, controller.signal]);
          let disposed = false;
          let installed: NativeGraph | undefined;
          const dispose = (): void => {
            if (disposed) return;
            disposed = true;
            if (slots.get(sender) === slot) slots.delete(sender);
            signal.removeEventListener('abort', dispose);
            installed?.owner.signal?.removeEventListener('abort', dispose);
            controller.abort();
            document.dispose();
          };
          const assertCurrent = (): void => {
            signal.throwIfAborted();
            if (
              closed ||
              !window ||
              window.isDestroyed() ||
              options.getMainWindow() !== window ||
              window.webContents !== sender
            )
              throw new Error('character-graph:window-replaced');
            authorization.assertCurrent();
            assertProjectRestoreAdmissionOpen(authorization.projectPath);
          };
          const graph = Promise.resolve()
            .then(async () => {
              assertCurrent();
              await document.assertCurrent();
              const identity = resolveProjectWorkIdentity(authorization.projectPath);
              if (!identity.ok) throw new Error(`character-graph:${identity.errorKind}`);
              const openNavigation =
                options.openNavigation ??
                createCharacterGraphNavigationDelivery({
                  projectId: identity.identity.registryId,
                  projectPath: authorization.projectPath,
                  assertCurrent,
                });
              const result = isShowcaseSandboxTarget({
                projectId: identity.identity.registryId,
                projectDir: authorization.projectPath,
              })
                ? createShowcaseReadonlyNativeCharacterGraph({
                    projectId: identity.identity.registryId,
                    workId: identity.identity.workId,
                    projectPath: authorization.projectPath,
                    signal,
                    assertCurrent,
                    openNavigation,
                  })
                : await installNativeCharacterGraph({
                    projectId: identity.identity.registryId,
                    capture: { projectPath: authorization.projectPath, signal, assertCurrent },
                    openNavigation,
                    ...(options.resolveHistoricalHost
                      ? { resolveHistoricalHost: options.resolveHistoricalHost }
                      : {}),
                  });
              installed = result;
              result.owner.signal?.addEventListener('abort', dispose, { once: true });
              result.owner.signal?.throwIfAborted();
              assertCurrent();
              return result;
            })
            .catch((error: unknown) => {
              dispose();
              throw error;
            });
          slot = { projectPath: authorization.projectPath, frame, graph, assertCurrent, dispose };
          slots.set(sender, slot);
          signal.addEventListener('abort', dispose, { once: true });
        }
        try {
          if (!createdSlot) slot.assertCurrent();
          const graph = await slot.graph;
          if (!createdSlot) {
            await graph.refreshOwner();
          }
          await request.assertCurrent();
          return graph;
        } catch (error) {
          slot.dispose();
          throw error;
        }
      }),
    );

  registerCharacterGraphReadIpc({ ...options, captureNativeGraph });
  registerCharacterGraphCommandIpc({
    ...options,
    captureNativeOwner: async (captured, event, forWrite = true) =>
      (await captureNativeGraph(captured, event, forWrite)).owner,
  });

  const unregisterDualTrack = defineDomainAction<
    [unknown],
    CharacterGraphGetDualTrackSnapshotResult
  >({
    channel: WORLD_SIM_V2_IPC_CHANNELS.getDualTrackSnapshot,
    frame: 'main',
    auth: 'optional-project-bound',
    sandboxWrite: 'allow',
    idempotent: false,
    handler: async ({ event }, raw: unknown): Promise<CharacterGraphGetDualTrackSnapshotResult> => {
      if (closed) {
        return { ok: false, error: 'character-graph:registration-closed' };
      }
      const parsed = characterGraphGetDualTrackSnapshotInputSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          error: parsed.error.issues[0]?.message ?? 'invalid-dual-track-snapshot-input',
        };
      }
      assertSenderBoundToProject(event, {
        projectDir: parsed.data.projectPath,
        channel: WORLD_SIM_V2_IPC_CHANNELS.getDualTrackSnapshot,
      });
      return readDualTrackCharacterGraphSnapshot(parsed.data);
    },
  });

  const dispose = (): void => {
    if (closed) return;
    closed = true;
    app.removeListener('will-quit', dispose);
    unregisterDualTrack();
    for (const slot of slots.values()) slot.dispose();
  };
  app.once('will-quit', dispose);
  return dispose;
}
