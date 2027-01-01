/**
 * Dynamic Layer-6 domain-port registration helper for Vitest `integration` / `heavy` suites.
 * Called in `test/setup.ts` `beforeAll` (after hoisted `vi.mock` and `setupPorts.ts`).
 * Zero top-level `'electron'` or `main/*` imports; guards partial mocks & Vitest 5 proxy reads.
 */

import { getDbRuntimePorts, registerDbRuntimePorts } from '@closure/shell-core/core/dbRuntimePorts';
import {
  registerResearchSessionProvider,
  type HostElectronSessionProxyLike,
} from '@closure/shell-core/core/hostNetPort';
import {
  getL3RuntimePorts,
  registerL3RuntimePorts,
  type L3RuntimePorts,
} from '@closure/shell-core/core/l3RuntimePorts';
import {
  getL4MediaPorts,
  registerL4MediaPorts,
  type L4MediaPorts,
} from '@closure/shell-core/core/l4MediaPorts';
import {
  getL5CreativePorts,
  registerL5CreativePorts,
  type L5TavernSandboxManagerPort,
} from '@closure/shell-core/core/l5CreativePorts';
import {
  getModelResolutionPorts,
  registerModelResolutionPorts,
} from '@closure/shell-core/core/modelResolutionPort';
import {
  getPiDurableHostPorts,
  registerPiDurableHostPorts,
} from '@closure/shell-core/core/piDurableHostPorts';
import {
  createTavernCompatPortBridge,
  safeExport,
  safeFn,
  safeImport,
  wireExtraShellDomainPorts,
  type AnyMod,
  type Loader,
} from './registerShellExtraPorts';

const SYMS = {
  l3: Symbol.for('closure.l3RuntimePorts'),
  l4: Symbol.for('closure.l4MediaPorts'),
  l5: Symbol.for('closure.l5CreativePorts'),
  mr: Symbol.for('closure.modelResolutionPorts'),
  db: Symbol.for('closure.dbRuntimePorts'),
  pi: Symbol.for('closure.piDurableHostPorts'),
  checkpoint: Symbol.for('closure.checkpointPorts'),
} as const;
function lazyAsync(
  loader: Loader,
  exportName: string,
  missingError: string,
): (...args: unknown[]) => Promise<unknown> {
  return async (...args: unknown[]) => {
    const fn = safeFn<(...a: unknown[]) => Promise<unknown>>(await safeImport(loader), exportName);
    if (!fn) throw new Error(missingError);
    return fn(...args);
  };
}

export async function registerShellDomainPortsForTest(): Promise<() => void> {
  const cleanups: Array<() => void> = [];
  const g = globalThis as Record<symbol, unknown>;
  const trackTop = (sym: symbol, key: string) =>
    cleanups.push(() => {
      const store = g[sym] as Record<string, unknown> | undefined;
      if (store) delete store[key];
    });
  const trackNested = (sym: symbol, group: string, key: string) =>
    cleanups.push(() => {
      const store = g[sym] as Record<string, Record<string, unknown>> | undefined;
      if (store?.[group]) delete store[group][key];
    });

  // 1. Lazy async bridges (0ms eager cost; honor hoisted vi.mock factories).
  const gw = () => import('../../main/ipc/modelGatewayIpc');
  const l3 = getL3RuntimePorts();
  if (!l3.handleGenerateText) {
    registerL3RuntimePorts({
      handleGenerateText: lazyAsync(
        gw,
        'handleGenerateText',
        'core-port-unregistered:l3RuntimePorts.handleGenerateText',
      ) as L3RuntimePorts['handleGenerateText'],
    });
    trackTop(SYMS.l3, 'handleGenerateText');
  }
  if (!l3.tavernCompat) {
    registerL3RuntimePorts({ tavernCompat: createTavernCompatPortBridge() });
    trackTop(SYMS.l3, 'tavernCompat');
  }

  const l4 = getL4MediaPorts();
  if (!l4.tryAutoParseWebPdf) {
    registerL4MediaPorts({
      tryAutoParseWebPdf: async (...args) =>
        (await safeFn<(...a: unknown[]) => Promise<string | null>>(
          await safeImport(() => import('../../main/research/mineruAutoRoute')),
          'tryAutoParseWebPdf',
        )?.(...args)) ?? null,
    });
    trackTop(SYMS.l4, 'tryAutoParseWebPdf');
  }

  const l5 = getL5CreativePorts() ?? {};
  for (const [portKey, gwExport] of [
    ['generateText', 'handleGenerateText'],
    ['generateTextStream', 'handleGenerateTextStream'],
  ] as const) {
    if (!l5[portKey]) {
      registerL5CreativePorts({
        [portKey]: lazyAsync(gw, gwExport, `l5-port-unregistered:${portKey}`) as never,
      });
      trackTop(SYMS.l5, portKey);
    }
  }
  if (!l5.cancelAndDrainDerivedIndexProject) {
    registerL5CreativePorts({
      cancelAndDrainDerivedIndexProject: async (dir) => {
        await safeFn<(p: string) => Promise<void>>(
          await safeImport(() => import('../../main/db/derivedIndexBus')),
          'cancelAndDrainProject',
        )?.(dir);
      },
    });
    trackTop(SYMS.l5, 'cancelAndDrainDerivedIndexProject');
  }

  const mr = getModelResolutionPorts();
  for (const key of ['handleGenerateText', 'handleGenerateTextStream'] as const) {
    if (!mr[key]) {
      registerModelResolutionPorts({
        [key]: lazyAsync(gw, key, `core-port-unregistered:modelResolutionPort.${key}`),
      });
      trackTop(SYMS.mr, key);
    }
  }

  const db = getDbRuntimePorts();
  if (!db.assertNativeChapterSourceCurrent) {
    registerDbRuntimePorts({
      assertNativeChapterSourceCurrent: lazyAsync(
        () => import('../../main/runtime/nativeChapterSourceReceipt'),
        'assertNativeChapterSourceCurrent',
        'core-port-unregistered:dbRuntimePorts.assertNativeChapterSourceCurrent',
      ),
    });
    trackTop(SYMS.db, 'assertNativeChapterSourceCurrent');
  }
  for (const [group, key, loader] of [
    [
      'materialIngest',
      'ingestMaterial',
      () => import('../../main/ipc/toolHandlers/materialIngest'),
    ],
    [
      'localMaterialParser',
      'parseLocalMaterialToMarkdown',
      () => import('../../main/ipc/toolHandlers/parseDocumentHandlers'),
    ],
  ] as const) {
    if (!(db[group] as Record<string, unknown> | undefined)?.[key]) {
      registerDbRuntimePorts({
        [group]: {
          [key]: lazyAsync(loader, key, `core-port-unregistered:dbRuntimePorts.${group}.${key}`),
        },
      });
      trackNested(SYMS.db, group, key);
    }
  }

  const pi = getPiDurableHostPorts();
  for (const [group, key, loader] of [
    [
      'worldEventsWrite',
      'writeWorldEventsHandler',
      () => import('../../main/ipc/toolHandlers/worldStateHandlers'),
    ],
    [
      'settingMdApply',
      'applyAndPersistSettingMd',
      () => import('../../main/ipc/toolHandlers/settingMdHandlers'),
    ],
    [
      'mediaCraftAnalysis',
      'stageMediaCraftCandidatesForReview',
      () => import('../../main/ipc/toolHandlers/craftDistillPipeline'),
    ],
  ] as const) {
    if (!(pi[group] as Record<string, unknown> | undefined)?.[key]) {
      registerPiDurableHostPorts({
        [group]: {
          [key]: lazyAsync(
            loader,
            key,
            `core-port-unregistered:piDurableHostPorts.${group}.${key}`,
          ),
        },
      });
      trackNested(SYMS.pi, group, key);
    }
  }

  // 2. Synchronous L6/L3 providers (parallel safeImport, never overwriting existing registrations).
  const tasks: Array<Promise<void>> = [];
  const load = (needed: boolean, loader: Loader, apply?: (mod: AnyMod) => void) => {
    if (!needed) return;
    tasks.push(
      safeImport(loader).then((mod) => {
        if (mod && apply) apply(mod);
      }),
    );
  };

  load(
    !l5.canManageAuthorDualTrackProject ||
      !l5.resolveSessionTrackScope ||
      !l5.resolveCanonMemoryPolicyForTarget,
    () => import('../../main/ipc/dualTrackShellHelpers'),
    (mod) => {
      const cur = getL5CreativePorts() ?? {};
      for (const k of [
        'canManageAuthorDualTrackProject',
        'resolveSessionTrackScope',
        'resolveCanonMemoryPolicyForTarget',
      ] as const) {
        const fn = safeFn(mod, k);
        if (!cur[k] && fn) {
          registerL5CreativePorts({ [k]: fn as never });
          trackTop(SYMS.l5, k);
        }
      }
    },
  );
  load(
    !l3.readPackageBOrdinalDomainRegistrations || !db.packageBOrdinalDomains,
    () => import('../../main/narrativeTime/packageBOrdinalDomains'),
    (mod) => {
      const fn = safeFn<(...a: unknown[]) => unknown>(
        mod,
        'readPackageBOrdinalDomainRegistrations',
      );
      if (fn && !getL3RuntimePorts().readPackageBOrdinalDomainRegistrations) {
        registerL3RuntimePorts({
          readPackageBOrdinalDomainRegistrations: (p, s) => fn(p, s) as never,
        });
        trackTop(SYMS.l3, 'readPackageBOrdinalDomainRegistrations');
      }
    },
  );
  const hostNetStore = g[Symbol.for('closure.hostNetPort')] as
    | { researchSessionProvider?: unknown }
    | undefined;
  const hadResearchSessionProvider = typeof hostNetStore?.researchSessionProvider === 'function';
  load(
    !l4.evaluateResearchUrlSync || !hadResearchSessionProvider,
    () => import('../../main/research/researchSession'),
    (mod) => {
      const evalUrl = safeFn<(...a: unknown[]) => unknown>(mod, 'evaluateResearchUrlSync');
      if (evalUrl && !getL4MediaPorts().evaluateResearchUrlSync) {
        registerL4MediaPorts({ evaluateResearchUrlSync: (u, o) => evalUrl(u, o) as never });
        trackTop(SYMS.l4, 'evaluateResearchUrlSync');
      }
      const getSes = safeFn<() => unknown>(mod, 'getResearchSession');
      if (getSes && !hadResearchSessionProvider) {
        registerResearchSessionProvider(() => getSes() as HostElectronSessionProxyLike | null);
        cleanups.push(() => registerResearchSessionProvider(null));
      }
    },
  );
  load(
    !l4.registerSelfWrite || !l5.registerSelfWrite,
    () => import('../../main/fs/projectWatcher'),
    (mod) => {
      if (!safeFn(mod, 'registerSelfWrite')) return;
      const callSelfWrite = (p: string) => {
        safeFn<(path: string) => void>(mod, 'registerSelfWrite')?.(p);
      };
      if (!getL4MediaPorts().registerSelfWrite) {
        registerL4MediaPorts({ registerSelfWrite: callSelfWrite });
        trackTop(SYMS.l4, 'registerSelfWrite');
      }
      if (!(getL5CreativePorts() ?? {}).registerSelfWrite) {
        registerL5CreativePorts({ registerSelfWrite: callSelfWrite });
        trackTop(SYMS.l5, 'registerSelfWrite');
      }
    },
  );
  load(
    !l5.getTavernSandboxManager,
    () => import('../../main/ipc/tavernCompatIpc'),
    (mod) => {
      const fn = safeFn<() => { sandboxManager?: unknown } | null>(
        mod,
        'getActiveTavernCompatRuntime',
      );
      if (fn && !(getL5CreativePorts() ?? {}).getTavernSandboxManager) {
        registerL5CreativePorts({
          getTavernSandboxManager: () =>
            (fn()?.sandboxManager as L5TavernSandboxManagerPort | null) ?? null,
        });
        trackTop(SYMS.l5, 'getTavernSandboxManager');
      }
    },
  );
  load(
    !l3.captureNativeOperationForAuthor || !l3.nativeDialoguePorts,
    () => import('../../main/runtime/piDurable/dialogueHostRegistry'),
    (mod) => {
      const cur = getL3RuntimePorts();
      const cap = safeFn<(...a: unknown[]) => unknown>(mod, 'captureNativeOperationForAuthor');
      if (!cur.captureNativeOperationForAuthor && cap) {
        registerL3RuntimePorts({ captureNativeOperationForAuthor: (i) => cap(i) as never });
        trackTop(SYMS.l3, 'captureNativeOperationForAuthor');
      }
      const dlg = safeExport<L3RuntimePorts['nativeDialoguePorts']>(mod, 'nativeDialoguePorts');
      if (!cur.nativeDialoguePorts && dlg) {
        registerL3RuntimePorts({ nativeDialoguePorts: dlg });
        trackTop(SYMS.l3, 'nativeDialoguePorts');
      }
    },
  );
  load(
    !l3.piDurableHttpInputObservers?.recordAtlasSyncHttpInputInTx,
    () => import('../../main/runtime/piDurable/nativeAtlasSyncReview'),
    (mod) => {
      const fn = safeFn<(...a: unknown[]) => unknown>(mod, 'recordAtlasSyncHttpInputInTx');
      if (fn && !getL3RuntimePorts().piDurableHttpInputObservers?.recordAtlasSyncHttpInputInTx) {
        registerL3RuntimePorts({
          piDurableHttpInputObservers: {
            recordAtlasSyncHttpInputInTx: (tx, w, proto, b, p) => fn(tx, w, proto, b, p) as never,
          },
        });
        trackTop(SYMS.l3, 'piDurableHttpInputObservers');
      }
    },
  );
  load(
    !l3.computeClientUserAgent,
    () => import('../../main/ipc/clientIdentity'),
    (mod) => {
      const fn = safeFn<NonNullable<L3RuntimePorts['computeClientUserAgent']>>(
        mod,
        'computeClientUserAgent',
      );
      if (fn && !getL3RuntimePorts().computeClientUserAgent) {
        registerL3RuntimePorts({ computeClientUserAgent: fn });
        trackTop(SYMS.l3, 'computeClientUserAgent');
      }
    },
  );
  load(
    !l3.imageParts?.assertImageTargetKnown,
    () => import('../../main/ipc/agentImageParts'),
    (mod) => {
      const a = safeFn<(...a: unknown[]) => unknown>(mod, 'assertImageTargetKnown');
      const r = safeFn<(...a: unknown[]) => Promise<unknown[]>>(mod, 'resolveImageParts');
      if (a && r && !getL3RuntimePorts().imageParts) {
        registerL3RuntimePorts({
          imageParts: {
            assertImageTargetKnown: (m, d) => a(m, d) as never,
            resolveImageParts: (msgs, rm, deps) => r(msgs, rm, deps),
          },
        });
        trackTop(SYMS.l3, 'imageParts');
      }
    },
  );
  load(
    !l3.publishedVectorIntegrationDescriptor,
    () => import('../../main/db/vectorIntegration'),
    (mod) => {
      const fn = safeFn<() => { provider?: { descriptor?: unknown } } | undefined>(
        mod,
        'publishedVectorIntegrationOwner',
      );
      if (fn && !getL3RuntimePorts().publishedVectorIntegrationDescriptor) {
        registerL3RuntimePorts({
          publishedVectorIntegrationDescriptor: () => fn()?.provider?.descriptor as never,
        });
        trackTop(SYMS.l3, 'publishedVectorIntegrationDescriptor');
      }
    },
  );
  load(
    !l4.extractEmbeddedPdfImages,
    () => import('../../main/platform/electronPdfRenderer'),
    (mod) => {
      const fn = safeFn<NonNullable<L4MediaPorts['extractEmbeddedPdfImages']>>(
        mod,
        'extractEmbeddedPdfImages',
      );
      if (fn && !getL4MediaPorts().extractEmbeddedPdfImages) {
        registerL4MediaPorts({ extractEmbeddedPdfImages: fn });
        trackTop(SYMS.l4, 'extractEmbeddedPdfImages');
      }
    },
  );

  // Self-registering ModelResolution / DbRuntime / PiDurableHost providers:
  const existingMr = { ...mr };
  load(
    !mr.resolveSummaryModel || !mr.resolveModel,
    () => import('@closure/pi-runtime-host/runtime/modelGateway/modelResolution'),
    () => {
      const restore: Partial<typeof existingMr> = {};
      for (const k of [
        'resolveModel',
        'resolveSummaryModel',
        'resolveRerankModel',
        'resolveEmbeddingModel',
        'handleGenerateText',
        'handleGenerateTextStream',
      ] as const) {
        if (existingMr[k]) restore[k] = existingMr[k] as never;
      }
      if (Object.keys(restore).length > 0) registerModelResolutionPorts(restore);
    },
  );
  const selfRegSpecs: ReadonlyArray<readonly [boolean, Loader]> = [
    [
      !pi.isReadonlyToolCall,
      () => import('../../main/runtime/piDurable/dialogueHost/preWriteCheckpoint'),
    ],
    [
      !pi.authorProfileScope,
      () => import('@closure/pi-runtime-host/runtime/researchAuthor/authorProfileScope'),
    ],
    [
      !pi.sdkNwmHostCallbacks?.createSdkNwmHostCallbacks,
      () => import('../../main/graphRag/hostCallbacks'),
    ],
    [
      !db.globalMaterialPublication,
      () => import('../../main/runtime/piDurable/globalMaterialPublication'),
    ],
    [
      !db.globalMaterialLocalOutcome,
      () => import('../../main/runtime/piDurable/globalMaterialLocalOutcome'),
    ],
    [!db.craftMediaEvidence, () => import('../../main/ipc/toolHandlers/craftMediaEvidence')],
    [
      !db.mentionQualificationNative,
      () => import('../../main/runtime/piDurable/dialogueHost/readSelectors/detachedOwnerReaders'),
    ],
    [
      !db.mentionQualificationNative,
      () => import('../../main/runtime/piDurable/nativeManualChapterRead'),
    ],
    [
      !db.localMediaRuntime,
      () => import('@closure/media-research/research/media/localMediaRuntime'),
    ],
    [!pi.atlas?.installAtlasNativeHost, () => import('../../main/atlas/nativeActions')],
    [!pi.atlas?.isAtlasNativeProducer, () => import('../../main/atlas/agentOperationRecords')],
    [!pi.atlas?.requireAtlasOperation, () => import('../../main/atlas/agentOperationProof')],
    [!pi.atlas?.AtlasReadWork, () => import('../../main/atlas/nativeRead')],
    [!pi.atlas?.createAtlasSyncReview, () => import('../../main/atlas/syncReview')],
    [
      !(g[SYMS.checkpoint] as Record<string, unknown> | undefined)?.createMilestoneCheckpoint,
      () => import('../../main/ipc/milestoneCheckpointService'),
    ],
    [
      !pi.characterGraph?.installCharacterGraphNativeHost,
      () => import('../../main/characterGraph/nativeOwner'),
    ],
    [
      !pi.imageOperation?.installImageOperationProject,
      () => import('../../main/imageStudio/imageOperation'),
    ],
  ];
  for (const [needed, loader] of selfRegSpecs) load(needed, loader);
  wireExtraShellDomainPorts(SYMS, trackTop, tasks);

  await Promise.all(tasks);
  return () => {
    for (const fn of cleanups) fn();
  };
}
