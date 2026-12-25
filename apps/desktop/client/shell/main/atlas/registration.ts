import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { app, type BrowserWindow, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { z } from 'zod';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { canonicalDocumentUrl } from '../ipc/rendererDocumentUrl';
import {
  AtlasService,
  FiniteAtlasQueryAdapter,
  collectionNames,
  createEmptyAtlas,
  isUint8ArrayBytes,
  jsonDiagnostics,
  ownValue,
  readAtlasDocument,
  serializeAtlasDocument,
  stableStringify,
  validateReadScope,
  type AtlasCommand,
  type CommandPolicy,
  type JsonValue,
  type QualificationPort,
  type ReadScope,
} from '@closure/shared-contracts/atlas';
import type {
  AtlasLocationAuthorInput,
  AtlasAuthorRead,
  AtlasAuthorRequest,
  AtlasGenerationRequest,
  AtlasSourceNavigationSelector,
  AtlasWorkspaceSession,
  AtlasContextSelection,
  AtlasSelectedRead,
  AtlasFilePreview,
  AtlasStoryEventSelection,
  AtlasStoryTargetLocator,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import {
  assertProjectRestoreAdmissionOpen,
  projectWriteKey,
  withProjectLock,
} from '@closure/storage-engine/fs/projectWriteLock';
import { resolveProjectWorkIdentity } from '../fs/sourceObserver';
import {
  assertAtlasSessionRevisionCurrent,
  assertAtlasWriteGateOpen,
  getAtlasSessionRevisionEpoch,
  registerAtlasRestoreGateListener,
} from '../ipc/gitRestoreCoordinator';
import { captureAuthorizedNativeProject } from '../core/nativeProjectAuthority';
import { createSceneAuthorCapture } from '../ipc/sceneAuthorContext';
import {
  isShowcaseSandboxTarget,
  SHOWCASE_SANDBOX_READONLY_ERROR,
  ShowcaseSandboxReadonlyError,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { AcceptedPatchTimeUnavailable } from '../narrativeTime/acceptedPatchTimes';
import { ensureDialogueHost } from '../runtime/piDurable/dialogueHostRegistry';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import {
  projectReadContextFacts,
  readReadContextProjectFacts,
} from '@closure/storage-engine/fs/readContextProjectFacts';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { readNativeChapterProjectDocumentWithSha } from '../runtime/nativeChapterSourceReceipt';
import './nativeActions';
import type { installAtlasNativeHost } from './nativeActions';
import { createAtlasProjectStorageHost } from '@closure/creative-domains/atlas/projectStorageHost';
import { createAtlasAuthoredQualification } from './qualification';
import { readAtlasBindingPage, resolveAtlasEntry } from './bindingTargets';
import {
  atlasLocationCardAuthorRequestSchema,
  atlasLocationLifecycleRequestSchema,
  inspectAtlasLocationReferences,
} from './locationLifecycle';
import { createAtlasContextHost, type AtlasSelectedContext } from './contextHost';
import {
  chooseBaseImage,
  openAtlasArchive,
  saveAtlasArchive,
  saveAtlasPng,
  type AtlasArchiveOpenResult,
  type AtlasBaseImageResult,
} from '@closure/creative-domains/atlas/fileIo';
import { ATLAS_IMAGE_LIMITS, readManagedAtlasAsset, type AtlasFileCapture } from '@closure/creative-domains/atlas/managedAssets';
import { resolveAtlasAuthorSourceNavigation } from './sourceNavigation';
import { atlasArchiveRequestSchema, atlasArchiveDiscoverySchema } from './archiveAdoption';
import { atlasManagedImageRequestSchema } from '@closure/creative-domains/atlas/managedImageAdoption';
import {
  listAtlasStoryEvents,
  qualifyAtlasStoryCommand,
  type AtlasStorySourceInput,
} from './storyAuthoring';
import {
  setPostAcceptAtlasAutoReflowHandler,
  type PostAcceptAtlasAutoReflowHandler,
} from '@closure/desktop-agent';
import {
  getAtlasSyncSemanticReviewer,
  runAtlasPostWriteCandidateBatchAutoReflow,
} from './syncAutoReflow';
export { registerAtlasSyncConflictInboxIpc } from './syncConflictInboxIpc';
export { registerAtlasEcosystemIpc } from './atlasEcosystemIpc';
type NativeAtlas = ReturnType<typeof installAtlasNativeHost>;
type Capture = ReturnType<ReturnType<typeof createSceneAuthorCapture>>;

/** Pure-read Atlas host for the 00000 showcase sandbox: reads maps/atlas.json & managed assets without opening dialogueHost or pi-durable.sqlite. */
function createShowcaseReadonlyNativeAtlas(input: {
  projectId: string;
  workId: string;
  projectPath: string;
  signal: AbortSignal;
  assertCurrent(): void;
}): NativeAtlas {
  const { projectId, workId, projectPath, signal, assertCurrent } = input;
  let disposed = false;
  const checkLive = (): void => {
    if (disposed) throw new Error('atlas:installation-disposed');
    signal.throwIfAborted();
    assertCurrent();
  };
  const denyWrite = (): never => {
    throw new ShowcaseSandboxReadonlyError('write', projectPath);
  };
  const storageHost = createAtlasProjectStorageHost({
    projectId,
    workId,
    authorization: { projectPath, assertCurrent: checkLive },
    nativeWriter: { replace: async () => denyWrite() },
  });
  const readonlyPolicy: CommandPolicy = {
    check: () => [{ code: 'showcase-sandbox-readonly', message: SHOWCASE_SANDBOX_READONLY_ERROR }],
  };
  const openAuthoredRead = async () => {
    checkLive();
    return withProjectLock(projectPath, async () => {
      checkLive();
      const project = readNativeChapterProjectDocumentWithSha(projectPath);
      const raw = await storageHost.storage.readRaw(projectId);
      checkLive();
      const workspace =
        raw === null
          ? createEmptyAtlas(projectId)
          : (() => {
              const parsed = readAtlasDocument(raw, projectId);
              if (parsed.status !== 'ok') throw new Error(`atlas:${parsed.status}`);
              return parsed.workspace;
            })();
      const facts = readReadContextProjectFacts(projectPath);
      if (!facts || facts.workId !== workId)
        throw new Error('atlas:authored-project-facts-unavailable');
      const factsHash = nativeSourceHash(facts),
        sourceHash = nativeSourceHash(project.source);
      const assertSourcesCurrent = (): void => {
        checkLive();
        const curProj = readNativeChapterProjectDocumentWithSha(projectPath);
        const curAtlas = readNativeConsumedFile(
          path.join(projectPath, 'maps', 'atlas.json'),
          projectPath,
        );
        let curFacts: ReturnType<typeof readReadContextProjectFacts>;
        try {
          curFacts = projectReadContextFacts(curProj.doc);
        } catch {
          curFacts = undefined;
        }
        if (
          nativeSourceHash(curProj.source) !== sourceHash ||
          (curAtlas.bytes === null ? null : curAtlas.bytes.toString('utf8')) !== raw ||
          nativeSourceHash(curFacts) !== factsHash
        )
          throw new Error('atlas:authored-read-changed');
      };
      const validate = async (): Promise<void> => {
        signal.throwIfAborted();
        await withProjectLock(projectPath, async () => {
          assertSourcesCurrent();
          if ((await storageHost.storage.readRaw(projectId)) !== raw)
            throw new Error('atlas:authored-read-changed');
        });
      };
      return {
        workspace,
        projectPath,
        workId,
        facts,
        source: project.source,
        original: { conversationId: '0', actionEntryId: '0', operationId: 'showcase-readonly' },
        assertCurrent: validate,
        assertSourcesCurrent,
      };
    });
  };
  return {
    projectId,
    projectPath,
    actorId: DEFAULT_NATIVE_DIALOGUE_ACTOR,
    dispose() {
      disposed = true;
    },
    openAuthoredRead,
    refreshOwner() {
      checkLive();
    },
    readService(qualification: QualificationPort) {
      const service = new AtlasService(
        storageHost.repository,
        qualification,
        readonlyPolicy,
        new FiniteAtlasQueryAdapter(),
      );
      return {
        read: service.read.bind(service),
        query: service.query.bind(service),
        sceneReadback: service.describeScene.bind(service),
      };
    },
    async read() {
      return (await openAuthoredRead()).workspace;
    },
    execute: async () => denyWrite(),
    reconcile: async () => denyWrite(),
    generate: async () => denyWrite(),
    adoptGeneration: async () => denyWrite(),
    adoptArchive: async () => denyWrite(),
    archiveMapping: async () => denyWrite(),
    adoptManagedImage: async () => denyWrite(),
    executeStory: async () => denyWrite(),
    executeStoryRedo: async () => denyWrite(),
    executeAgentChange: async () => denyWrite(),
    readRetainedAgentChange: async () => undefined,
    locationLifecycle: async () => denyWrite(),
    locationCardAuthor: async () => denyWrite(),
    reconcileLocationLifecycle: async () => denyWrite(),
    locationCardReadback: async (operationId: string) => {
      checkLive();
      return { status: 'not-found' as const, operationId };
    },
    assertLocationCardWriteAllowed: () => denyWrite(),
    assertLocationCardPatchAllowed: () => denyWrite(),
    executeAgentAtlasTool: async () => denyWrite(),
    readRetainedAgentAtlasTool: async () => undefined,
    readAtlasOperationSettlement: async () => undefined,
    executeSyncChange: async () => denyWrite(),
    readSyncOutcome: async () => undefined,
  };
}
export interface AtlasMainFeaturePortLease {
  native: NativeAtlas;
  signal: AbortSignal;
  assertCurrent(): void;
  dispose(): void;
}
type AcquireFeaturePort = (
  event: IpcMainInvokeEvent,
  projectPath: string,
) => Promise<AtlasMainFeaturePortLease>;
let acquireFeaturePort: AcquireFeaturePort | undefined;
/** Internal lease on the existing captured Main feature, never a second installation. */
export function acquireAtlasMainFeaturePort(
  event: IpcMainInvokeEvent,
  projectPath: string,
): Promise<AtlasMainFeaturePortLease> {
  if (!acquireFeaturePort) throw new Error('atlas:main-feature-unavailable');
  return acquireFeaturePort(event, projectPath);
}
const id = z.string().min(1).max(256);
const call = z.object({ projectPath: z.string().min(1).max(32768), requestId: id }).strict();
const sessionCall = call.extend({ sessionId: id });
const boundedJson = (value: unknown) =>
  jsonDiagnostics(value).length === 0 && stableStringify(value).length <= 1024 * 1024;
const authorRequest = z.custom<AtlasAuthorRequest>(
  (value) => boundedJson(value) && value !== null && typeof value === 'object',
);
const generationRequest = z.custom<AtlasGenerationRequest>(
  (value) => boundedJson(value) && value !== null && typeof value === 'object',
);
const readScope = z.custom<ReadScope>(
  (value) => boundedJson(value) && validateReadScope(value).length === 0,
);
const queryCall = sessionCall.extend({
  kind: z.enum(['route', 'check']),
  scope: readScope,
  input: z.custom<JsonValue>(boundedJson),
});

/** Slots retain only a live Main installation and in-flight cancellation.
 * Originals, receipts, file effects and unknown outcomes remain in the native host. */
export function registerAtlasWorkspaceIpc(options: {
  getMainWindow(): BrowserWindow | null;
  rendererDocumentUrl: string;
}): () => void {
  const capture = createSceneAuthorCapture(options.getMainWindow, options.rendererDocumentUrl);
  const trustedDocument =
    canonicalDocumentUrl(options.rendererDocumentUrl) ??
    'file:///scene-author-capture-unavailable/index.html';
  const domain = defineGuardedIpcDomain({
    domain: 'atlas',
    idempotent: false,
    assertSender(event) {
      const win = options.getMainWindow();
      const sender = event?.sender;
      const frame = event?.senderFrame;
      if (
        !win ||
        win.isDestroyed() ||
        options.getMainWindow() !== win ||
        win.webContents !== sender ||
        !sender ||
        sender.isDestroyed() ||
        !frame ||
        frame !== sender.mainFrame ||
        canonicalDocumentUrl(frame.url) !== trustedDocument ||
        canonicalDocumentUrl(sender.getURL()) !== trustedDocument
      ) {
        throw new Error('scene-plan: untrusted-renderer');
      }
    },
  });
  type Slot = {
    projectPath: string;
    frame: IpcMainInvokeEvent['senderFrame'];
    sessionId: string;
    native: Promise<NativeAtlas>;
    assertCurrent(): void;
    assertAuthorityCurrent(): void;
    retainCall(): () => void;
    dispose(): void;
    contextHost?: ReturnType<typeof createAtlasContextHost>;
    storyPublication?: AtlasStorySourceInput['readAcceptedPublication'];
    selected?: { id: string; context: AtlasSelectedContext };
    selectionRequest?: string;
    previewRequest?: string;
    preview?: {
      id: string;
      capture: AtlasFileCapture;
      value:
        | Extract<
            AtlasArchiveOpenResult,
            { status: 'validated' | 'needs-mapping' | 'rejected'; decoded: unknown }
          >
        | Extract<AtlasBaseImageResult, { status: 'validated' }>;
    };
  };
  const slots = new Map<WebContents, Slot>();
  const active = new Map<
    WebContents,
    Map<
      string,
      { frame: IpcMainInvokeEvent['senderFrame']; projectPath: string; controller: AbortController }
    >
  >();
  let closed = false;
  const disposeSlotsForProject = (targetProjectPath: string): void => {
    const targetKey = projectWriteKey(targetProjectPath);
    for (const existing of [...slots.values()]) {
      if (projectWriteKey(existing.projectPath) === targetKey) {
        existing.dispose();
      }
    }
  };
  const unregisterAtlasRestoreGate = registerAtlasRestoreGateListener({
    onSeal(owner) {
      disposeSlotsForProject(owner.projectPath);
    },
    onInvalidate(targetProjectPath) {
      disposeSlotsForProject(targetProjectPath);
    },
  });

  function slotFor(event: IpcMainInvokeEvent, request: Capture, sessionId?: string): Slot {
    const { sender, senderFrame: frame } = event;
    let slot = slots.get(sender);
    if (slot && (slot.projectPath !== request.projectPath || slot.frame !== frame)) {
      slot.dispose();
      slot = undefined;
    }
    if (slot) {
      try {
        slot.assertCurrent();
      } catch {
        slot.dispose();
        slot = undefined;
      }
    }
    if (sessionId !== undefined) {
      if (!slot || slot.sessionId !== sessionId) throw new Error('atlas:session-unavailable');
      return slot;
    }
    if (slot) return slot;
    const window = options.getMainWindow();
    const authorization = captureAuthorizedNativeProject(event, request.projectPath);
    assertProjectRestoreAdmissionOpen(authorization.projectPath);
    assertAtlasWriteGateOpen(authorization.projectPath);
    const capturedSessionEpoch = getAtlasSessionRevisionEpoch(authorization.projectPath);
    const document = capture(event, authorization.projectPath);
    const controller = new AbortController();
    const signal = AbortSignal.any([document.signal, controller.signal]);
    let disposed = false;
    let activeCalls = 0;
    let installedNative: NativeAtlas | undefined;
    // Retiring a feature slot does not revoke an already-admitted author's
    // actual document/project/owner/source qualification.
    const assertAuthorityCurrent = (): void => {
      signal.throwIfAborted();
      if (
        closed ||
        !window ||
        window.isDestroyed() ||
        options.getMainWindow() !== window ||
        window.webContents !== sender
      )
        throw new Error('atlas:window-replaced');
      authorization.assertCurrent();
      assertProjectRestoreAdmissionOpen(authorization.projectPath);
      assertAtlasWriteGateOpen(authorization.projectPath);
      assertAtlasSessionRevisionCurrent(authorization.projectPath, capturedSessionEpoch);
    };
    const assertCurrent = (): void => {
      if (disposed) throw new Error('atlas:session-unavailable');
      assertAuthorityCurrent();
    };
    const releaseCaptureIfIdle = (): void => {
      if (!disposed || activeCalls > 0) return;
      installedNative?.dispose();
      document.dispose();
    };
    const retainCall = (): (() => void) => {
      assertCurrent();
      activeCalls++;
      return () => {
        activeCalls--;
        releaseCaptureIfIdle();
      };
    };
    const dispose = (): void => {
      if (disposed) return;
      disposed = true;
      if (slot) {
        slot.selected = undefined;
        slot.preview = undefined;
      }
      if (slots.get(sender) === slot) slots.delete(sender);
      signal.removeEventListener('abort', dispose);
      // Abort initialization, but let retained Main calls finish their existing
      // native workflow, including its genuine nested qualification reads.
      if (!installedNative) {
        controller.abort();
        for (const item of active.get(sender)?.values() ?? []) {
          if (item.frame === frame && item.projectPath === authorization.projectPath)
            item.controller.abort();
        }
      }
      releaseCaptureIfIdle();
    };
    const native = Promise.resolve()
      .then(async () => {
        assertCurrent();
        await document.assertCurrent();
        const identity = resolveProjectWorkIdentity(authorization.projectPath);
        if (!identity.ok) throw new Error(`atlas:${identity.errorKind}`);
        if (isShowcaseSandboxTarget({ projectDir: authorization.projectPath })) {
          const installed = createShowcaseReadonlyNativeAtlas({
            projectId: identity.identity.registryId,
            workId: identity.identity.workId,
            projectPath: authorization.projectPath,
            signal,
            assertCurrent: assertAuthorityCurrent,
          });
          installedNative = installed;
          if (disposed) installed.dispose();
          assertCurrent();
          const current = slots.get(sender);
          if (!current || current.native !== native) throw new Error('atlas:installation-replaced');
          const noPublication: AtlasStorySourceInput['readAcceptedPublication'] = async () => {
            throw new AcceptedPatchTimeUnavailable(SHOWCASE_SANDBOX_READONLY_ERROR);
          };
          current.storyPublication = noPublication;
          current.contextHost = createAtlasContextHost({
            installation: installed,
            readAcceptedPublication: noPublication,
          });
          return installed;
        }
        const host = await ensureDialogueHost(authorization.projectPath);
        assertCurrent();
        await document.assertCurrent();
        const installed = await host.installAtlas({
          projectId: identity.identity.registryId,
          capture: {
            projectPath: authorization.projectPath,
            signal,
            assertCurrent: assertAuthorityCurrent,
          },
        });
        installedNative = installed;
        if (disposed) installed.dispose();
        assertCurrent();
        const current = slots.get(sender);
        if (!current || current.native !== native) throw new Error('atlas:installation-replaced');
        current.storyPublication = host.readAtlasSourceUpdatePublication.bind(host);
        current.contextHost = createAtlasContextHost({
          installation: installed,
          readAcceptedPublication: host.readAtlasSourceUpdatePublication.bind(host),
        });
        return installed;
      })
      .catch((error: unknown) => {
        dispose();
        throw error;
      });
    slot = {
      projectPath: authorization.projectPath,
      frame,
      sessionId: randomUUID(),
      native,
      assertCurrent,
      assertAuthorityCurrent,
      retainCall,
      dispose,
    };
    slots.set(sender, slot);
    signal.addEventListener('abort', dispose, { once: true });
    return slot;
  }

  const acquire: AcquireFeaturePort = async (event, projectPath) => {
    const request = capture(event, projectPath);
    let release: (() => void) | undefined;
    try {
      const slot = slotFor(event, request);
      await request.assertCurrent();
      slot.assertCurrent();
      const native = await slot.native;
      await request.assertCurrent();
      slot.assertCurrent();
      native.refreshOwner();
      release = slot.retainCall();
      const assertCurrent = (): void => {
        request.signal.throwIfAborted();
        slot.assertAuthorityCurrent();
      };
      assertCurrent();
      let disposed = false;
      return {
        native,
        signal: request.signal,
        assertCurrent,
        dispose() {
          if (disposed) return;
          disposed = true;
          release?.();
          request.dispose();
        },
      };
    } catch (error) {
      release?.();
      request.dispose();
      throw error;
    }
  };
  acquireFeaturePort = acquire;

  function register<T extends { projectPath: string; requestId: string; sessionId?: string }, R>(
    channel: string,
    schema: z.ZodType<T>,
    invoke: (native: NativeAtlas, slot: Slot, input: T, signal: AbortSignal) => Promise<R>,
    preserveOutcome = false,
  ): void {
    domain.handle(channel, async (event, raw: unknown): Promise<R> => {
      const routing = call.passthrough().parse(raw);
      // Main document/watch/work capture is synchronous, before the first await.
      const request = capture(event, routing.projectPath);
      let input: T;
      try {
        input = schema.parse(raw);
      } catch (error) {
        request.dispose();
        throw error;
      }
      const controller = new AbortController();
      let requests = active.get(event.sender);
      if (!requests) {
        requests = new Map();
        active.set(event.sender, requests);
      }
      if (requests.has(input.requestId)) {
        request.dispose();
        throw new Error('atlas:duplicate-active-request');
      }
      requests.set(input.requestId, {
        frame: event.senderFrame,
        projectPath: request.projectPath,
        controller,
      });
      let slot: Slot | undefined;
      let admitted = false;
      try {
        slot = slotFor(event, request, input.sessionId);
        const signal = AbortSignal.any([request.signal, controller.signal]);
        await request.assertCurrent();
        slot.assertCurrent();
        signal.throwIfAborted();
        const native = await slot.native;
        await request.assertCurrent();
        slot.assertCurrent();
        signal.throwIfAborted();
        native.refreshOwner();
        slot.assertCurrent();
        signal.throwIfAborted();
        const releaseCall = slot.retainCall();
        admitted = true;
        try {
          const result = await invoke(native, slot, input, signal);
          // An operation's settled outcome includes effects already committed.
          // Read results still require this Main lifetime bookend.
          if (!preserveOutcome) {
            slot.assertCurrent();
            signal.throwIfAborted();
          }
          return result;
        } finally {
          releaseCall();
        }
      } catch (error) {
        if (!admitted && !controller.signal.aborted) slot?.dispose();
        throw error;
      } finally {
        requests.delete(input.requestId);
        if (!requests.size) active.delete(event.sender);
        request.dispose();
      }
    });
  }
  const session = (native: NativeAtlas, slot: Slot): AtlasWorkspaceSession => ({
    sessionId: slot.sessionId,
    projectId: native.projectId,
    projectPath: native.projectPath,
    actorId: native.actorId,
  });
  const authoredRead = async (
    native: NativeAtlas,
    slot: Slot,
    signal: AbortSignal,
  ): Promise<AtlasAuthorRead> => {
    signal.throwIfAborted();
    const read = await native.openAuthoredRead();
    await read.assertCurrent();
    signal.throwIfAborted();
    return {
      session: session(native, slot),
      workspace: read.workspace,
      sourceRevision: nativeSourceHash({
        source: read.source,
        atlas: serializeAtlasDocument(read.workspace),
      }),
    };
  };
  const fileSnapshot = async (native: NativeAtlas, slot: Slot, signal: AbortSignal) => {
    const workspace = await native.read();
    slot.assertCurrent();
    signal.throwIfAborted();
    const identity = resolveProjectWorkIdentity(native.projectPath);
    if (!identity.ok || identity.identity.registryId !== native.projectId)
      throw new Error('atlas:file-work-unavailable');
    const project = readNativeChapterProjectDocumentWithSha(native.projectPath);
    const file = path.join(native.projectPath, 'maps', 'atlas.json');
    const atlas = readNativeConsumedFile(file, native.projectPath);
    const stored =
      atlas.bytes === null
        ? { status: 'ok' as const, workspace: createEmptyAtlas(native.projectId) }
        : readAtlasDocument(atlas.bytes.toString('utf8'));
    if (
      stored.status !== 'ok' ||
      serializeAtlasDocument(stored.workspace) !== serializeAtlasDocument(workspace)
    )
      throw new Error('atlas:file-snapshot-changed');
    const atlasStamp = nativeSourceHash(atlas.source);
    const capture: AtlasFileCapture = {
      projectId: native.projectId,
      workId: identity.identity.workId,
      projectPath: native.projectPath,
      assertCurrent() {
        // Retained work uses the original live authority witness. Future RPCs
        // must still pass the slot's separate admission/delivery check.
        slot.assertAuthorityCurrent();
        const current = resolveProjectWorkIdentity(native.projectPath);
        if (
          !current.ok ||
          current.identity.registryId !== native.projectId ||
          current.identity.workId !== identity.identity.workId
        )
          throw new Error('atlas:file-work-changed');
        if (
          readNativeChapterProjectDocumentWithSha(native.projectPath).sha256 !== project.sha256 ||
          nativeSourceHash(readNativeConsumedFile(file, native.projectPath).source) !== atlasStamp
        )
          throw new Error('atlas:file-source-changed');
      },
    };
    capture.assertCurrent();
    return { workspace, capture };
  };
  const locationDelivery = (outcome: Awaited<ReturnType<NativeAtlas['locationLifecycle']>>) => ({
    operationId: outcome.operationId,
    correlationId: outcome.correlationId,
    status: outcome.status,
    ...(outcome.status === 'settled' ? {} : { reason: outcome.reason }),
    card: outcome.card
      ? {
          receiptId: outcome.card.receiptId,
          occurrenceKey: outcome.card.occurrenceKey,
          afterCardsHash: outcome.card.afterCardsHash,
        }
      : null,
    map: outcome.map,
  });
  const locationReadback = (result: Awaited<ReturnType<NativeAtlas['locationCardReadback']>>) => {
    if (result.status === 'not-found') return result;
    if (result.status === 'unconfirmed')
      return { ...result, outcome: locationDelivery(result.outcome) };
    if (result.status === 'failed')
      return {
        status: result.status,
        operationId: result.operationId,
        ...(result.correlationId ? { correlationId: result.correlationId } : {}),
        cardReceiptId: result.card?.receiptId ?? null,
        reason: result.reason,
      };
    return {
      status: result.status,
      operationId: result.operationId,
      correlationId: result.correlationId,
      projectId: result.projectId,
      workId: result.workId,
      cardReceiptId: result.card.receiptId,
      projectSourceRevision: nativeSourceHash(result.source),
      document: result.document,
    };
  };
  const locationInput = z.custom<AtlasLocationAuthorInput>((value) => {
    if (!boundedJson(value) || !value || typeof value !== 'object' || Array.isArray(value))
      return false;
    const record = value as Record<string, unknown>;
    return (
      ['create-bind', 'merge', 'delete', 'restore', 'resume'].includes(record.kind as string) &&
      !Object.hasOwn(record, 'source') &&
      typeof record.expectedSourceRevision === 'string' &&
      /^[a-f0-9]{64}$/.test(record.expectedSourceRevision)
    );
  });
  register('atlas:location-card-source', call, async (native, slot, _input, signal) => {
    const read = await native.openAuthoredRead();
    await read.assertCurrent();
    signal.throwIfAborted();
    const project = readNativeChapterProjectDocumentWithSha(native.projectPath);
    if (nativeSourceHash(project.source) !== nativeSourceHash(read.source))
      throw new Error('atlas:location-source-changed');
    await read.assertCurrent();
    signal.throwIfAborted();
    return {
      session: session(native, slot),
      workspace: read.workspace,
      workId: read.workId,
      document: project.doc,
      sourceRevision: nativeSourceHash({
        source: read.source,
        atlas: serializeAtlasDocument(read.workspace),
      }),
    };
  });
  register(
    'atlas:location-lifecycle',
    sessionCall.extend({ operation: locationInput }),
    async (native, _slot, input, signal) => {
      const recorded = await native.reconcileLocationLifecycle(input.operation.operationId);
      if (recorded.status !== 'not-found')
        throw new Error('atlas:location-operation-already-recorded-use-reconcile');
      const { expectedSourceRevision, ...operation } = input.operation;
      const read = await native.openAuthoredRead();
      await read.assertCurrent();
      signal.throwIfAborted();
      if (
        nativeSourceHash({ source: read.source, atlas: serializeAtlasDocument(read.workspace) }) !==
          expectedSourceRevision ||
        read.workspace.revision !== operation.baseRevision
      )
        throw new Error('atlas:location-author-basis-changed');
      const request = atlasLocationLifecycleRequestSchema.parse({
        ...operation,
        source: read.source,
      });
      await read.assertCurrent();
      signal.throwIfAborted();
      return locationDelivery(await native.locationLifecycle(request, { signal }));
    },
    true,
  );
  register(
    'atlas:location-lifecycle-reconcile',
    sessionCall.extend({ operationId: id }),
    async (native, _slot, input) => {
      const outcome = await native.reconcileLocationLifecycle(input.operationId);
      return outcome.status === 'not-found' ? outcome : locationDelivery(outcome);
    },
    true,
  );
  register('atlas:location-references', sessionCall, async (native, _slot, _input, signal) => {
    const read = await native.openAuthoredRead();
    const page = await inspectAtlasLocationReferences(read, signal);
    await read.assertCurrent();
    signal.throwIfAborted();
    return {
      ...page,
      authorSourceRevision: nativeSourceHash({
        source: read.source,
        atlas: serializeAtlasDocument(read.workspace),
      }),
    };
  });
  register(
    'atlas:location-card-author',
    sessionCall.extend({ intent: atlasLocationCardAuthorRequestSchema }),
    async (native, _slot, input, signal) =>
      locationDelivery(await native.locationCardAuthor(input.intent, { signal })),
    true,
  );
  register(
    'atlas:location-card-readback',
    sessionCall.extend({ operationId: id }),
    async (native, _slot, input) =>
      locationReadback(await native.locationCardReadback(input.operationId)),
  );
  register('atlas:open', call, (native, slot, _input, signal) =>
    authoredRead(native, slot, signal),
  );
  register('atlas:read', sessionCall, (native, slot, _input, signal) =>
    authoredRead(native, slot, signal),
  );
  register(
    'atlas:execute',
    sessionCall.extend({ request: authorRequest }),
    (native, _slot, input, signal) => native.execute(input.request, { signal }),
    true,
  );
  const storySource = (
    native: NativeAtlas,
    slot: Slot,
    signal: AbortSignal,
  ): AtlasStorySourceInput => {
    if (!slot.storyPublication) throw new Error('atlas:story-unavailable');
    return { installation: native, readAcceptedPublication: slot.storyPublication, signal };
  };
  register(
    'atlas:story-events',
    sessionCall.extend({
      targets: z.custom<AtlasStoryTargetLocator[]>(boundedJson),
      horizon: z.object({ kind: z.literal('whole-book-author-plan') }).strict(),
      limit: z.number().int().min(1).max(32),
      cursor: z.string().max(4096).optional(),
    }),
    (native, slot, input, signal) =>
      listAtlasStoryEvents({
        ...storySource(native, slot, signal),
        targets: input.targets,
        horizon: input.horizon,
        limit: input.limit,
        cursor: input.cursor,
      }),
  );
  register(
    'atlas:execute-story',
    sessionCall.extend({
      command: z.custom<AtlasCommand>(boundedJson),
      selection: z.custom<AtlasStoryEventSelection>(boundedJson),
    }),
    (native, slot, input, signal) =>
      native.executeStory(
        { kind: 'edit', command: input.command },
        (value) =>
          qualifyAtlasStoryCommand({
            ...storySource(native, slot, value.signal),
            selection: input.selection,
            command: value.command,
          }),
        { signal },
      ),
    true,
  );
  register(
    'atlas:execute-story-redo',
    sessionCall.extend({
      request: z.custom<AtlasAuthorRequest & { kind: 'redo' }>(
        (value) =>
          boundedJson(value) &&
          value !== null &&
          typeof value === 'object' &&
          'kind' in value &&
          value.kind === 'redo',
      ),
      selection: z.custom<AtlasStoryEventSelection>(boundedJson),
    }),
    (native, slot, input, signal) =>
      native.executeStoryRedo(
        input.request,
        input.selection,
        (value) =>
          qualifyAtlasStoryCommand({
            ...storySource(native, slot, value.signal),
            selection: value.selection,
            command: value.directProofCommand,
          }),
        { signal },
      ),
    true,
  );
  register(
    'atlas:reconcile',
    sessionCall.extend({ operationId: id }),
    async (native, _slot, input) => {
      const result = await native.reconcile(input.operationId);
      return result.status === 'location-lifecycle'
        ? { status: result.status, outcome: locationDelivery(result.outcome) }
        : result;
    },
    true,
  );
  register(
    'atlas:generate',
    sessionCall.extend({ request: generationRequest }),
    (native, _slot, input, signal) => native.generate(input.request, { signal }),
    true,
  );
  register(
    'atlas:adopt-generation',
    sessionCall.extend({
      operationId: id,
      candidateId: id,
      baseRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    }),
    (native, _slot, input, signal) =>
      native.adoptGeneration(
        {
          operationId: input.operationId,
          candidateId: input.candidateId,
          baseRevision: input.baseRevision,
        },
        { signal },
      ),
    true,
  );
  register(
    'atlas:source-navigation',
    sessionCall.extend({ target: z.custom<AtlasSourceNavigationSelector>(boundedJson) }),
    (native, _slot, input, signal) =>
      resolveAtlasAuthorSourceNavigation(native, input.target, { signal }),
  );
  register('atlas:query', queryCall, async (native, _slot, input, signal) => {
    if (input.scope.projectId !== native.projectId) throw new Error('atlas:query-project-mismatch');
    if (input.scope.chapterCut || input.scope.storyCut || input.scope.viewpoint)
      throw new Error('atlas:selected-read-required');
    const read = await native.openAuthoredRead();
    const result = await native
      .readService(createAtlasAuthoredQualification(read))
      .query(input.kind, input.scope, input.input, signal);
    await read.assertCurrent();
    signal.throwIfAborted();
    return result;
  });
  register(
    'atlas:scene-readback',
    sessionCall.extend({ scope: readScope }),
    async (native, _slot, input, signal) => {
      if (input.scope.projectId !== native.projectId)
        throw new Error('atlas:scene-project-mismatch');
      if (input.scope.chapterCut || input.scope.storyCut || input.scope.viewpoint)
        throw new Error('atlas:selected-read-required');
      const read = await native.openAuthoredRead();
      const result = await native
        .readService(createAtlasAuthoredQualification(read))
        .sceneReadback(input.scope);
      await read.assertCurrent();
      signal.throwIfAborted();
      return result;
    },
  );
  register(
    'atlas:binding-targets',
    sessionCall.extend({
      search: z.string().max(256).optional(),
      cursor: z.string().max(4096).optional(),
    }),
    async (native, _slot, input, signal) =>
      readAtlasBindingPage(await native.openAuthoredRead(), input, signal),
  );
  register(
    'atlas:resolve-entry',
    sessionCall.extend({
      target: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('location-card'), assetCardId: id }).strict(),
        z.object({ kind: z.literal('scene'), actualsceneId: id }).strict(),
      ]),
    }),
    async (native, _slot, input, signal) =>
      resolveAtlasEntry(await native.openAuthoredRead(), input, signal),
  );
  const contextHost = (slot: Slot) => {
    if (!slot.contextHost) throw new Error('atlas:context-host-unavailable');
    return slot.contextHost;
  };
  const selectedData = (selectionId: string, read: AtlasSelectedContext): AtlasSelectedRead => ({
    selectionId,
    contextRevision: read.contextRevision,
    scope: read.scope,
  });
  const selectedCall = sessionCall.extend({ selectionId: id });
  const pageOptions = {
    limit: z.number().int().min(1).max(500).optional(),
    cursor: z.string().max(262144).optional(),
  };
  const reopenSelected = async (slot: Slot, selectionId: string, signal: AbortSignal) => {
    const captured = slot.selected;
    if (!captured || captured.id !== selectionId) throw new Error('atlas:selection-unavailable');
    // Reopen the same genuine original with fresh work and proof. Selecting a
    // new original here would invalidate the scope bound to a page cursor.
    const read = await captured.context.reopen({ signal });
    const assertCurrent = () => {
      // Native reopening and selected operations finish their own source bookend.
      // Main rechecks its selection and window lifetime after the awaited work.
      if (slot.selected !== captured) throw new Error('atlas:selection-replaced');
      slot.assertCurrent();
      signal.throwIfAborted();
    };
    assertCurrent();
    return { read, assertCurrent };
  };
  register(
    'atlas:context-options',
    sessionCall.extend({ horizonId: id.optional() }),
    (_native, slot, input, signal) =>
      contextHost(slot).options(
        input.horizonId === undefined ? {} : { horizonId: input.horizonId },
        { signal },
      ),
  );
  register(
    'atlas:select-context',
    sessionCall.extend({ selection: z.custom<AtlasContextSelection>(boundedJson) }),
    async (_native, slot, input, signal) => {
      slot.selectionRequest = input.requestId;
      const read = await contextHost(slot).select(input.selection, { signal });
      slot.assertCurrent();
      signal.throwIfAborted();
      if (slot.selectionRequest !== input.requestId) throw new Error('atlas:selection-replaced');
      const selectionId = randomUUID();
      slot.selected = { id: selectionId, context: read };
      return selectedData(selectionId, read);
    },
  );
  register(
    'atlas:read-qualified',
    selectedCall.extend({ collection: z.enum(collectionNames), ...pageOptions }),
    async (_native, slot, input, signal) => {
      const selected = await reopenSelected(slot, input.selectionId, signal);
      const page = await selected.read.read(input.collection, {
        limit: input.limit,
        cursor: input.cursor,
      });
      selected.assertCurrent();
      return { selected: selectedData(input.selectionId, selected.read), page };
    },
  );
  register(
    'atlas:query-qualified',
    selectedCall.extend({
      kind: z.enum(['route', 'check']),
      input: z.custom<JsonValue>(boundedJson),
    }),
    async (_native, slot, input, signal) => {
      const selected = await reopenSelected(slot, input.selectionId, signal);
      const value = await selected.read.query(input.kind, input.input, signal);
      selected.assertCurrent();
      return { selected: selectedData(input.selectionId, selected.read), value };
    },
  );
  register(
    'atlas:scene-qualified',
    selectedCall.extend(pageOptions),
    async (_native, slot, input, signal) => {
      const selected = await reopenSelected(slot, input.selectionId, signal);
      const value = await selected.read.sceneReadback({ limit: input.limit, cursor: input.cursor });
      selected.assertCurrent();
      return { selected: selectedData(input.selectionId, selected.read), ...value };
    },
  );
  register(
    'atlas:save-archive',
    sessionCall,
    async (native, slot, _input, signal) => {
      const window = options.getMainWindow();
      if (!window) throw new Error('atlas:window-unavailable');
      const { workspace, capture } = await fileSnapshot(native, slot, signal);
      const result = await saveAtlasArchive(
        window,
        capture,
        async () => workspace,
        undefined,
        signal,
      );
      if (result.status !== 'rejected') return result;
      return {
        status: 'rejected' as const,
        message: result.error instanceof Error ? result.error.message : String(result.error),
        ...(result.writeCompleted ? { writeCompleted: true as const } : {}),
      };
    },
    true,
  );
  register(
    'atlas:save-png',
    sessionCall.extend({
      image: z
        .object({
          mapId: id,
          revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
          bytes: z.custom<Uint8Array>(
            (value) =>
              isUint8ArrayBytes(value) &&
              value.byteLength > 0 &&
              value.byteLength <= ATLAS_IMAGE_LIMITS.bytes,
          ),
        })
        .strict(),
    }),
    async (native, slot, input, signal) => {
      const window = options.getMainWindow();
      if (!window) throw new Error('atlas:window-unavailable');
      const { capture } = await fileSnapshot(native, slot, signal);
      const result = await saveAtlasPng(
        window,
        capture,
        () => native.read(),
        input.image,
        undefined,
        signal,
      );
      if (result.status !== 'rejected') return result;
      return {
        status: 'rejected' as const,
        message: result.error instanceof Error ? result.error.message : String(result.error),
        ...(result.writeCompleted ? { writeCompleted: true as const } : {}),
      };
    },
    true,
  );
  const chooseFile = async (
    kind: 'archive' | 'base-image',
    native: NativeAtlas,
    slot: Slot,
    input: { requestId: string },
    signal: AbortSignal,
  ): Promise<AtlasFilePreview> => {
    const window = options.getMainWindow();
    if (!window) throw new Error('atlas:window-unavailable');
    slot.previewRequest = input.requestId;
    slot.preview = undefined;
    const { capture } = await fileSnapshot(native, slot, signal);
    const result =
      kind === 'archive'
        ? await openAtlasArchive(window, capture, undefined, signal)
        : await chooseBaseImage(window, capture, undefined, signal);
    capture.assertCurrent();
    if (slot.previewRequest !== input.requestId) throw new Error('atlas:file-preview-replaced');
    if (result.status === 'cancelled') return result;
    if (result.status === 'rejected')
      return {
        status: 'rejected',
        message:
          'error' in result
            ? String(result.error instanceof Error ? result.error.message : result.error)
            : 'Atlas archive rejected',
        ...('decoded' in result ? { diagnostics: result.decoded.diagnostics } : {}),
      };
    const previewId = randomUUID();
    slot.preview = { id: previewId, capture, value: result };
    if ('decoded' in result) {
      if (result.decoded.status !== 'ok')
        return {
          status: 'needs-mapping',
          kind: 'archive',
          previewId,
          diagnostics: result.decoded.diagnostics,
        };
      const workspace = result.decoded.workspace;
      return {
        status: 'ready',
        kind: 'archive',
        previewId,
        projectId: workspace.projectId,
        revision: workspace.revision,
        mapCount: Object.keys(workspace.maps).length,
        assetCount: Object.keys(workspace.assets).length,
        diagnostics: result.decoded.diagnostics,
      };
    }
    return {
      status: 'ready',
      kind: 'base-image',
      previewId,
      mediaType: result.mediaType,
      width: result.width,
      height: result.height,
      byteSize: result.byteSize,
      contentDigest: result.contentDigest,
    };
  };
  register('atlas:open-archive', sessionCall, (native, slot, input, signal) =>
    chooseFile('archive', native, slot, input, signal),
  );
  register('atlas:choose-base-image', sessionCall, (native, slot, input, signal) =>
    chooseFile('base-image', native, slot, input, signal),
  );
  register(
    'atlas:adopt-managed-image',
    sessionCall.extend({ adoption: atlasManagedImageRequestSchema }),
    async (native, slot, input, signal) => {
      let consumed: Slot['preview'];
      const outcome = await native.adoptManagedImage(
        input.adoption,
        () => {
          // Lazy: genuine retained native receipts are read before a fresh preview.
          const preview = slot.preview;
          if (!preview || preview.id !== input.adoption.previewId || !('bytes' in preview.value))
            throw new Error('atlas:image-preview-unavailable');
          consumed = preview;
          return {
            image: preview.value,
            capture: {
              ...preview.capture,
              assertCurrent() {
                slot.assertAuthorityCurrent();
                if (slot.preview !== preview) throw new Error('atlas:file-preview-replaced');
                preview.capture.assertCurrent();
              },
            },
          };
        },
        { signal },
      );
      if (
        outcome.status === 'settled' &&
        ['applied', 'no-op'].includes(outcome.delivery.receipt.status) &&
        slot.preview === consumed
      )
        slot.preview = undefined;
      return outcome;
    },
    true,
  );
  register(
    'atlas:adopt-archive',
    sessionCall.extend({ adoption: atlasArchiveRequestSchema }),
    async (native, slot, input, signal) => {
      let consumed: Slot['preview'];
      const outcome = await native.adoptArchive(
        input.adoption,
        () => {
          const preview = slot.preview;
          if (!preview || preview.id !== input.adoption.previewId || !('decoded' in preview.value))
            throw new Error('atlas:archive-preview-unavailable');
          consumed = preview;
          return {
            previewId: preview.id,
            archive: preview.value,
            capture: {
              ...preview.capture,
              assertCurrent() {
                slot.assertAuthorityCurrent();
                if (slot.preview !== preview) throw new Error('atlas:file-preview-replaced');
                preview.capture.assertCurrent();
              },
            },
          };
        },
        { signal },
      );
      if (
        outcome.status === 'settled' &&
        ['applied', 'no-op'].includes(outcome.delivery.receipt.status) &&
        slot.preview === consumed
      )
        slot.preview = undefined;
      return outcome;
    },
    true,
  );
  register(
    'atlas:archive-mapping',
    sessionCall.extend({ discovery: atlasArchiveDiscoverySchema }),
    (native, slot, input, signal) =>
      native.archiveMapping(
        input.discovery,
        () => {
          const preview = slot.preview;
          if (!preview || preview.id !== input.discovery.previewId || !('decoded' in preview.value))
            throw new Error('atlas:archive-preview-unavailable');
          return {
            previewId: preview.id,
            archive: preview.value,
            capture: {
              ...preview.capture,
              assertCurrent() {
                slot.assertCurrent();
                if (slot.preview !== preview) throw new Error('atlas:file-preview-replaced');
                preview.capture.assertCurrent();
              },
            },
          };
        },
        { signal },
      ),
  );
  register(
    'atlas:read-preview-image',
    sessionCall.extend({ previewId: id }),
    async (_native, slot, input, signal) => {
      const preview = slot.preview;
      if (!preview || preview.id !== input.previewId || !('bytes' in preview.value))
        throw new Error('atlas:image-preview-unavailable');
      preview.capture.assertCurrent();
      signal.throwIfAborted();
      const bytes = preview.value.bytes.slice();
      preview.capture.assertCurrent();
      return { mediaType: preview.value.mediaType, bytes };
    },
  );
  register(
    'atlas:read-managed-image',
    sessionCall.extend({
      mapId: id,
      assetId: id,
      revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    }),
    async (native, slot, input, signal) => {
      const { workspace, capture } = await fileSnapshot(native, slot, signal);
      const map = ownValue(workspace.maps, input.mapId);
      if (workspace.revision !== input.revision || !map || map.baseImageRef !== input.assetId)
        throw new Error('atlas:managed-image-snapshot-mismatch');
      const asset = await readManagedAtlasAsset(
        workspace,
        capture,
        input.assetId,
        undefined,
        signal,
      );
      asset.assertCurrent();
      capture.assertCurrent();
      signal.throwIfAborted();
      return {
        mapId: input.mapId,
        revision: workspace.revision,
        assetId: asset.locator.assetId,
        assetVersion: asset.locator.version,
        contentDigest: asset.locator.contentDigest,
        mediaType: asset.locator.mediaType,
        width: asset.locator.width,
        height: asset.locator.height,
        bytes: asset.bytes,
      };
    },
  );
  register(
    'atlas:discard-preview',
    sessionCall.extend({ previewId: id }),
    async (_native, slot, input) => {
      if (slot.preview?.id !== input.previewId) throw new Error('atlas:file-preview-unavailable');
      slot.preview = undefined;
    },
  );
  domain.handle('atlas:cancel', async (event, raw: unknown) => {
    const input = call.extend({ targetRequestId: id }).parse(raw),
      request = capture(event, input.projectPath);
    try {
      await request.assertCurrent();
      const pending = active.get(event.sender)?.get(input.targetRequestId);
      if (pending?.frame === event.senderFrame && pending.projectPath === request.projectPath)
        pending.controller.abort();
    } finally {
      request.dispose();
    }
  });
  domain.handle('atlas:close', async (event, raw: unknown) => {
    const input = sessionCall.parse(raw);
    let request: Capture;
    try {
      request = capture(event, input.projectPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('project-unassociated')) {
        // BUG-W9B-P2-07: Project switch / unwatch may clear association before renderer unmount invokes `atlas:close`.
        // `assertSender()` inside `capture()` already verified the trusted main frame; dispose any matching slot idempotently.
        const existingSlot = slots.get(event.sender);
        if (existingSlot && existingSlot.sessionId === input.sessionId) {
          existingSlot.dispose();
        }
        return;
      }
      throw err;
    }
    try {
      await request.assertCurrent();
      const slot = slotFor(event, request, input.sessionId);
      slot.assertCurrent();
      slot.dispose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('project-unassociated') || msg.includes('atlas:session-unavailable')) {
        const existingSlot = slots.get(event.sender);
        if (existingSlot && existingSlot.sessionId === input.sessionId) {
          existingSlot.dispose();
        }
        return;
      }
      throw err;
    } finally {
      request.dispose();
    }
  });
  const postAcceptReflowBridge: PostAcceptAtlasAutoReflowHandler = (input) => {
    const effectiveReview = input.review ?? getAtlasSyncSemanticReviewer();
    return runAtlasPostWriteCandidateBatchAutoReflow({
      ...input,
      ...(effectiveReview !== undefined ? { review: effectiveReview } : {}),
    });
  };
  setPostAcceptAtlasAutoReflowHandler(postAcceptReflowBridge);
  const dispose = (): void => {
    if (closed) return;
    closed = true;
    unregisterAtlasRestoreGate();
    setPostAcceptAtlasAutoReflowHandler(undefined);
    if (acquireFeaturePort === acquire) acquireFeaturePort = undefined;
    app.removeListener('will-quit', dispose);
    for (const slot of [...slots.values()]) slot.dispose();
    domain.dispose();
  };
  app.once('will-quit', dispose);
  return dispose;
}
