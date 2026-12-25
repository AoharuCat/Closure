import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { registerActiveWorkProbe } from '@closure/shell-core/core/activeWorkRegistry';
import { defineMainFeatureModule, type MainFeatureModule } from './lazyFeatureRegistry';
import {
  initializeAndBindGlobalMaterialLibrary,
  openAndBindGlobalMaterialOwnerForAuthor,
} from './globalMaterialFirstRelease';
import { ordinaryGlobalMaterialStartup } from './ordinaryGlobalMaterialStartup';
import {
  captureAuthorizedNativeProject,
  getSenderWatchedProjectAssociation,
  getSenderWatchedProjectRegistrationIdentity,
  globalMaterialLegacyReaders,
  globalMaterialNative,
  withDocumentParseNativeOwnerOpening,
  type GlobalMaterialOwnerRuntime,
} from './wireCorePorts';

export interface CloudSyncWiringHandle {
  hasPendingWork(): boolean;
  flushWithBudget(ms: number): Promise<void>;
  dispose(): void;
}

export interface MainFeatureModulesDeps {
  readonly getMainWindow: () => BrowserWindow | null;
  readonly trustedRendererDocumentUrl: string;
  readonly coldStartAbortSignal: AbortSignal;
  readonly activateGlobalDocumentParser: (event: IpcMainInvokeEvent) => Promise<() => void>;
  readonly reinstallMainMineruRuntime: () => Promise<void>;
  readonly retireMainMineruRuntimeForMutation: () => Promise<void>;
  readonly bindMainGlobalMaterialOwner: (owner: GlobalMaterialOwnerRuntime) => void;
  readonly ensureSdkNwmWired: () => Promise<void>;
  readonly drainAndCloseAllDeepInquiry: (budgetMs: number) => Promise<void>;
  readonly setCloudSyncWiring: (wiring: CloudSyncWiringHandle | undefined) => void;
  readonly getCloudSyncWiring: () => CloudSyncWiringHandle | undefined;
  readonly scrubLegacyStudioPrefsOnce: () => Promise<void>;
  readonly reconcileDeconJobsOnce: () => Promise<void>;
  readonly reconcileCraftDistillsOnce: () => Promise<void>;
  readonly reconcileDeepInquiryOnce: () => Promise<void>;
}

const list = (s: string): readonly string[] => s.trim().split(/\s+/);

const COCREATION_NON_CRAFT_CHANNELS = list(`
  cocreation:zero-llm-recall-preview cocreation:final-context-snapshots-list
  cocreation:final-context-snapshots-clear cocreation:foreshadow-footer-reminder
  cocreation:foreshadow-gantt cocreation:foreshadow-upsert
  cocreation:volume-retrospective-build cocreation:volume-retrospective-get
  cocreation:volume-retrospective-update-notes cocreation:next-volume-opening-context
  cocreation:chapter-pov-audit cocreation:draw-variants-run
  cocreation:draw-variants-select cocreation:entity-rename-preview
  cocreation:entity-rename-execute cocreation:entity-rename-undo
  cocreation:turn-write-journals-list cocreation:turn-reverse-undo-execute
`);

const WORLD_EXCLUDED_CHANNELS = list(`
  deepInquiry:adoptSandboxToUndercurrent cocreation:foreshadow-footer-reminder
  cocreation:foreshadow-gantt cocreation:foreshadow-upsert
  cocreation:volume-retrospective-build cocreation:volume-retrospective-get
  cocreation:volume-retrospective-update-notes cocreation:next-volume-opening-context
  cocreation:chapter-pov-audit
`);

const CHAPTER_CHAIN_EXCLUDED_CHANNELS = list(`
  chapter:set-provenance-lock closure:index-status closure:rebuild-story-index
  chapter:list-swipes chapter:switch-swipe closure:focused-repair-preview
  closure:focused-repair-commit closure:focused-repair-undo author-profile:apply
  setting:get-card-schema setting:save-card-schema setting:apply-card-preset
`);

const WORKSPACE_AUX_CHANNELS = list(`
  scene-plan:read scene-plan:preview scene-plan:commit
  promise-workspace:read promise-workspace:commit promise-workspace:open-source
  task:list task:upsert task:update-status task:delete
  asset:list asset:upsert asset:update asset:delete asset:import-files
  mcp:servers mcp:discover-external-configs credits:read-electron-notice
  style-exemplars:load style-exemplars:mutate chapter:list-swipes
  chapter:switch-swipe chapter:set-provenance-lock closure:focused-repair-preview
  closure:focused-repair-commit closure:focused-repair-undo author-profile:apply
  setting:get-card-schema setting:save-card-schema setting:apply-card-preset
  setting:generate-cultural-names project:write-file-cas usage:drilldown
  models:list-capability-probes models:probe-capabilities writing-rules:dry-run
`);

/** Build the 15 lazy-on-invoke Partition B `MainFeatureModule` manifests (41 deferred registrars). */
export function buildMainFeatureModules(
  deps: MainFeatureModulesDeps,
): readonly MainFeatureModule[] {
  const { getMainWindow, trustedRendererDocumentUrl: rendererDocumentUrl } = deps;
  return [
    defineMainFeatureModule({
      id: 'decon',
      domains: ['decon'],
      activate: async (ctx) => {
        const [
          { installDeconLlmCoreProduction },
          { hasAnyInflightDeconPipeline },
          { registerDeconIpc },
        ] = await Promise.all([
          import('@closure/creative-domains/decon/deconLlmCore'),
          import('@closure/creative-domains/decon/deconInflight'),
          import('../ipc/deconIpc'),
        ]);
        installDeconLlmCoreProduction();
        await deps.reconcileDeconJobsOnce();
        ctx.registerDisposer(
          'begin-quit',
          registerActiveWorkProbe('decon', hasAnyInflightDeconPipeline),
        );
        registerDeconIpc();
      },
    }),
    defineMainFeatureModule({
      id: 'visual-studio',
      domains: ['image-studio', 'visual-studio'],
      activate: async (ctx) => {
        const [
          {
            createControlledVisualPipelineExecutor,
            createNovelAiAnlasBalanceReader,
            disposeSharedVisualPipelineService,
          },
          { registerImageStudioIpc },
          { registerVisualDirectorIpc },
        ] = await Promise.all([
          import('@closure/media-research/imageStudio/visualPipelineService'),
          import('../ipc/imageStudioIpc'),
          import('../ipc/visualDirectorIpc'),
        ]);
        await deps.scrubLegacyStudioPrefsOnce();
        registerImageStudioIpc();
        const off = registerVisualDirectorIpc({
          executeVisualPipelineItem: createControlledVisualPipelineExecutor(),
          readAnlasBalance: createNovelAiAnlasBalanceReader(),
        });
        ctx.registerDisposer('begin-quit', () => off?.());
        ctx.registerDisposer('global-drain', async () => {
          if (typeof disposeSharedVisualPipelineService === 'function') {
            await disposeSharedVisualPipelineService(1_500);
          }
        });
      },
    }),
    defineMainFeatureModule({
      id: 'tavern-compat',
      channelPrefixes: ['tavern-compat:'],
      activate: async (ctx) => {
        const [
          { registerTavernCompatIpc, shutdownTavernCompatRuntime },
          { createDefaultTavernDecisionRunner, createDefaultTavernNovelizeTextRunner },
        ] = await Promise.all([
          import('../ipc/tavernCompatIpc'),
          import('@closure/creative-domains/runtime/tavernCompat/store'),
        ]);
        registerTavernCompatIpc({
          getDecisionRunner: createDefaultTavernDecisionRunner,
          novelizeText: createDefaultTavernNovelizeTextRunner(),
        });
        ctx.registerDisposer('native-drain', () => shutdownTavernCompatRuntime());
      },
    }),
    defineMainFeatureModule({
      id: 'cloud-sync',
      channelPrefixes: ['cloud-sync:'],
      activate: async (ctx) => {
        const { registerCloudSyncMainWiring } = await import('../ipc/cloudSyncIpc');
        const wiring = registerCloudSyncMainWiring();
        deps.setCloudSyncWiring(wiring);
        ctx.registerDisposer('final-quit', () => {
          wiring.dispose();
          if (deps.getCloudSyncWiring() === wiring) deps.setCloudSyncWiring(undefined);
        });
      },
    }),
    defineMainFeatureModule({
      id: 'manuscript-export',
      channels: [
        'project:manuscript-export-snapshot',
        'project:manuscript-export-assert-current',
        'manuscript-export:pdf',
      ],
      activate: async () => {
        const { registerManuscriptExportIpc } = await import('../ipc/manuscriptExportIpc');
        registerManuscriptExportIpc();
      },
    }),
    defineMainFeatureModule({
      id: 'atlas',
      domains: ['atlas'],
      activate: async (ctx) => {
        const {
          registerAtlasEcosystemIpc,
          registerAtlasSyncConflictInboxIpc,
          registerAtlasWorkspaceIpc,
        } = await import('../atlas/registration');
        registerAtlasWorkspaceIpc({ getMainWindow, rendererDocumentUrl });
        const offInbox = registerAtlasSyncConflictInboxIpc({ getMainWindow, rendererDocumentUrl });
        const offEco = registerAtlasEcosystemIpc({ getMainWindow, rendererDocumentUrl });
        ctx.registerDisposer('begin-quit', () => {
          offInbox?.();
          offEco?.();
        });
      },
    }),
    defineMainFeatureModule({
      id: 'character-graph',
      domains: ['character-graph'],
      activate: async () => {
        const [{ registerCharacterGraphIpc }, { registerCharacterGraphExportIpc }] =
          await Promise.all([
            import('../characterGraph/registration'),
            import('../ipc/characterGraphExportIpc'),
          ]);
        registerCharacterGraphIpc({ getMainWindow, rendererDocumentUrl });
        registerCharacterGraphExportIpc();
      },
    }),
    defineMainFeatureModule({
      id: 'deep-inquiry',
      domains: ['deep-inquiry'],
      channels: ['deepInquiry:adoptSandboxToUndercurrent'],
      activate: async (ctx) => {
        const [{ registerDeepInquiryIpc }, { hasActiveDeepWork }] = await Promise.all([
          import('../ipc/deepInquiryIpc'),
          import('@closure/creative-domains/runtime/deepInquiry/multiOpenConcurrency'),
        ]);
        await deps.reconcileDeepInquiryOnce();
        ctx.registerDisposer(
          'begin-quit',
          registerActiveWorkProbe('deep-inquiry', hasActiveDeepWork),
        );
        ctx.registerDisposer('native-drain', () => deps.drainAndCloseAllDeepInquiry(1_500));
        registerDeepInquiryIpc();
      },
    }),
    defineMainFeatureModule({
      id: 'browser-research',
      domains: ['research'],
      channels: ['research:load-config', 'research:save-config'],
      activate: async (ctx) => {
        const [
          { registerBrowserResearchIpc },
          { registerResearchAuthorIpc },
          { registerResearchConfigIpc },
          { createProductionMineruResourceDownloader, registerMineruResourcesIpc },
          { browserResearchHost },
          { stopManagedResearchEngine },
        ] = await Promise.all([
          import('../ipc/browserResearchIpc'),
          import('../ipc/researchAuthorIpc'),
          import('../ipc/researchConfigIpc'),
          import('../research/mineruResourcesIpc'),
          import('../research/browserHost'),
          import('@closure/media-research/research/managedResearchEngine'),
        ]);
        registerBrowserResearchIpc();
        registerResearchAuthorIpc();
        registerResearchConfigIpc(deps.activateGlobalDocumentParser);
        const offMineru = registerMineruResourcesIpc(
          createProductionMineruResourceDownloader(
            deps.reinstallMainMineruRuntime,
            deps.retireMainMineruRuntimeForMutation,
          ),
          getMainWindow,
        );
        ctx.registerDisposer('begin-quit', () => offMineru?.());
        ctx.registerDisposer('native-drain', async () => {
          await Promise.allSettled([browserResearchHost.closeAll(), stopManagedResearchEngine()]);
        });
      },
    }),
    defineMainFeatureModule({
      id: 'craft-and-cocreation',
      domains: ['craft'],
      channelPrefixes: ['preset-hub:'],
      channels: [...COCREATION_NON_CRAFT_CHANNELS],
      frame: 'main-or-internal',
      activate: async (ctx) => {
        const [
          { installCraftDistillLlmCoreProduction },
          { registerClosureCraftIpc },
          { registerCraftKbAndPresetHubIpc },
          { registerCocreationKernelIpc },
          { registerCraftIpc },
        ] = await Promise.all([
          import('../ipc/toolHandlers/craftDistillLlmCore'),
          import('../ipc/closureCraftIpc'),
          import('../ipc/craftKbAndPresetHubIpc'),
          import('../ipc/cocreationKernelIpc'),
          import('../ipc/craftIpc'),
        ]);
        installCraftDistillLlmCoreProduction();
        await deps.reconcileCraftDistillsOnce();
        registerClosureCraftIpc({ signal: deps.coldStartAbortSignal });
        const offKb = registerCraftKbAndPresetHubIpc();
        const offCo = registerCocreationKernelIpc();
        ctx.registerDisposer('begin-quit', () => {
          offKb?.();
          offCo?.();
        });
        registerCraftIpc();
      },
    }),
    defineMainFeatureModule({
      id: 'world-and-sim',
      domains: ['world', 'world-sim'],
      excludeChannels: [...WORLD_EXCLUDED_CHANNELS],
      activate: async (ctx) => {
        const [{ registerWorldIpc }, { registerWorldSimV2Ipc }] = await Promise.all([
          import('../ipc/worldIpc'),
          import('../ipc/worldSimV2Ipc'),
        ]);
        registerWorldIpc();
        const offSim = registerWorldSimV2Ipc();
        ctx.registerDisposer('begin-quit', () => offSim?.());
      },
    }),
    defineMainFeatureModule({
      id: 'chapter-chain-and-lint',
      domains: ['chapter-chain', 'lint'],
      excludeChannels: [...CHAPTER_CHAIN_EXCLUDED_CHANNELS],
      activate: async () => {
        const [
          { registerEnhancedGenerationRuntimeIpc },
          { registerClosureChainIpc },
          { registerLintIpc },
        ] = await Promise.all([
          import('../ipc/enhancedGenerationRuntimeIpc'),
          import('../ipc/closureChainIpc'),
          import('../ipc/lintIpc'),
        ]);
        registerEnhancedGenerationRuntimeIpc();
        registerClosureChainIpc(getMainWindow, captureAuthorizedNativeProject);
        registerLintIpc();
      },
    }),
    defineMainFeatureModule({
      id: 'safe-delete',
      domains: ['safe-delete'],
      activate: async () => {
        const { registerSafeDeleteIpc } = await import('../ipc/safeDeleteCoordinator');
        registerSafeDeleteIpc();
      },
    }),
    defineMainFeatureModule({
      id: 'materials-and-inbox',
      domains: ['materials'],
      channels: [
        'project:parse-inbox-doc',
        'project:resolve-inbox-attachment',
        'project:store-attachment-description',
        'closure:index-status',
        'closure:rebuild-story-index',
        'sdk-nwm:read',
        'sdk-nwm:command',
        'sdk-nwm:build-index',
        'sdk-nwm:cancel-index',
      ],
      activate: async () => {
        const [
          { installMaterialLLMCoreProduction },
          { registerInboxAttachmentIpc },
          { registerClosureIndexIpc },
          { registerMaterialIpc },
        ] = await Promise.all([
          import('../ipc/toolHandlers/materialLLMCore'),
          import('../ipc/toolHandlers/parseDocumentHandlers'),
          import('../ipc/closureIndexIpc'),
          import('../ipc/materialIpc'),
        ]);
        installMaterialLLMCoreProduction();
        registerInboxAttachmentIpc();
        registerClosureIndexIpc({
          autoBackfillOnStatus: true,
          signal: deps.coldStartAbortSignal,
        });
        await deps.ensureSdkNwmWired();
        registerMaterialIpc({
          initializeGlobalOwner: (event) => {
            const sender = event.sender;
            const association = getSenderWatchedProjectAssociation(sender.id);
            const registration = getSenderWatchedProjectRegistrationIdentity(sender.id);
            return withDocumentParseNativeOwnerOpening(() =>
              openAndBindGlobalMaterialOwnerForAuthor(
                ordinaryGlobalMaterialStartup,
                event,
                globalMaterialNative,
                deps.bindMainGlobalMaterialOwner,
                () => {
                  if (
                    getSenderWatchedProjectAssociation(sender.id) !== association ||
                    getSenderWatchedProjectRegistrationIdentity(sender.id) !== registration
                  )
                    throw new Error('native IPC: project-association-changed');
                },
              ),
            );
          },
          getGlobalLibraryStatus: (event) => {
            const fn = ordinaryGlobalMaterialStartup.getGlobalLibraryStatus;
            if (!fn) throw new Error('global-material-status-unavailable');
            return fn(event, globalMaterialNative, globalMaterialLegacyReaders);
          },
          initializeLegacyGlobalLibrary: (event, snapshotKey, mode) => {
            const sender = event.sender;
            const association = getSenderWatchedProjectAssociation(sender.id);
            const registration = getSenderWatchedProjectRegistrationIdentity(sender.id);
            return withDocumentParseNativeOwnerOpening(() =>
              initializeAndBindGlobalMaterialLibrary(
                ordinaryGlobalMaterialStartup,
                event,
                snapshotKey,
                globalMaterialNative,
                deps.bindMainGlobalMaterialOwner,
                () => {
                  if (
                    getSenderWatchedProjectAssociation(sender.id) !== association ||
                    getSenderWatchedProjectRegistrationIdentity(sender.id) !== registration
                  )
                    throw new Error('native IPC: project-association-changed');
                },
                globalMaterialLegacyReaders,
                mode,
              ),
            );
          },
        });
      },
    }),
    defineMainFeatureModule({
      id: 'workspace-aux',
      channels: [...WORKSPACE_AUX_CHANNELS],
      activate: async () => {
        const [
          { registerScenePlanIpc },
          { registerPromiseWorkspaceIpc },
          { registerTaskIpc },
          { registerAssetIpc },
          { registerMcpEntryIpc },
          { registerCreditsIpc },
          { registerStyleExemplarIpc },
          { registerChapterSwipesIpc },
          { registerFocusedStateRepairIpc },
          { registerAuthorProfileIpc },
          { registerCardSchemaIpc },
          { register05xIpc },
        ] = await Promise.all([
          import('../ipc/scenePlanIpc'),
          import('../ipc/promiseWorkspaceIpc'),
          import('../ipc/taskIpc'),
          import('../ipc/assetIpc'),
          import('../ipc/mcpEntryIpc'),
          import('../ipc/creditsIpc'),
          import('../ipc/styleExemplarIpc'),
          import('../ipc/chapterSwipesIpc'),
          import('../ipc/focusedStateRepairIpc'),
          import('../ipc/authorProfileIpc'),
          import('../ipc/toolHandlers/cardSchemaAndGraphHandlers'),
          import('../ipc/register05xIpc'),
        ]);
        registerScenePlanIpc(getMainWindow, rendererDocumentUrl);
        registerPromiseWorkspaceIpc(getMainWindow, rendererDocumentUrl);
        registerTaskIpc();
        registerAssetIpc();
        registerMcpEntryIpc();
        registerCreditsIpc({ getMainWindow, rendererDocumentUrl });
        registerStyleExemplarIpc();
        registerChapterSwipesIpc();
        registerFocusedStateRepairIpc();
        registerAuthorProfileIpc();
        registerCardSchemaIpc();
        register05xIpc();
      },
    }),
  ];
}
