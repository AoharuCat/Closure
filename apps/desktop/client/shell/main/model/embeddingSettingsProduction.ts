import { app, utilityProcess } from 'electron';
import path from 'node:path';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import {
  setEmbeddingConfigurationChanged,
  updateModelConfigFromMain,
} from '../config/modelConfigWriters';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import { resolveRegistryStateRoot } from '@closure/storage-engine/db/registryStateRoot';
import { getDb } from '@closure/storage-engine/db';
import { listProjects } from '@closure/storage-engine/db/projectRepository';
import { listCraftMdFiles } from '@closure/storage-engine/db/craftKbPaths';
import {
  installVectorIntegration,
  pendingVectorGeneration,
  prepareTargetVectorGeneration,
  publishedVectorIntegrationOwner,
  retireVectorIntegration,
  runGlobalMaterialDerivedIndex,
} from '../db/vectorIntegration';
import type { DocumentParseIndexRead } from '../db/documentParseIndexConsumer';
import type {
  VectorGenerationAdmission,
  VectorGenerationGlobalMaterial,
} from '../db/vectorRebuild';
import type { TargetVectorGeneration, VectorIntegrationOwner } from '../db/vectorIntegration';
import { captureGlobalLaneSourceManifest } from '../fs/sourceObserver';
import { admitGlobalMaterialDerivedIndex } from '../db/materialIndexer';
import type { RunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import type {
  GlobalMaterialDerivedIndexAction,
  GlobalMaterialIndexInventory,
} from '../runtime/piDurable/globalMaterialOwner';
import { GlobalMaterialDerivedIndexAdmissionError } from '../runtime/piDurable/globalMaterialDerivedIndex';
import { ARTIFACT_ID } from '@closure/storage-engine/model/localEmbedding/catalog';
import { EmbeddingSettings } from './embeddingSettings';
import { productionRerankerRoots } from './rerankerResourcesProduction';
import { isPackagedRuntime } from '@closure/shell-core/bootstrap/runtimePackaging';
import { resolveRuntimeResourcesRoot } from '@closure/pi-runtime-host/model/devRuntimeResourcesRoot';

/** Fixed Main-only roots. Renderer DTOs carry catalog IDs, never URLs or filesystem paths. */
export function createProductionEmbeddingSettings(
  documentParseIndexRead?: DocumentParseIndexRead,
  indexDocumentParseArtifact?: VectorIntegrationOwner['indexDocumentParseArtifact'],
  globalPlans?: RunBudgetPlanStore,
  prepareGlobalRunPlan?: (assertExecutionCurrent: () => void) => () => void,
): EmbeddingSettings {
  const resourcesRoot = resolveRuntimeResourcesRoot();
  const base = path.join(resourcesRoot, 'local-embedding');
  const resources = createLocalResources();
  const rerankerRoots = productionRerankerRoots();
  const service = new EmbeddingSettings({
    packageRoot: path.join(base, 'model'),
    writableRoot: path.join(app.getPath('userData'), 'local-embedding', 'models', ARTIFACT_ID),
    userDataRoot: app.getPath('userData'),
    runtimeDirectory: path.join(base, 'runtime'),
    rerankerWritableRoot: rerankerRoots.writableRoot,
    workerEntry: isPackagedRuntime(app)
      ? path.join(app.getAppPath(), 'dist', 'main', 'embeddingUtilityEntry.cjs')
      : path.join(__dirname, 'embeddingUtilityEntry.cjs'),
    vectorDirectory: path.join(resolveRegistryStateRoot(), 'vectors'),
    documentParseIndexRead,
    indexDocumentParseArtifact,
    resources,
    utility: utilityProcess,
    readConfig: readModelConfigFromDisk,
    retireVector: retireVectorIntegration,
    publishedVectorOwner: publishedVectorIntegrationOwner,
    defaultLocalWhenUnconfigured: true,
    persistDefaultLocalBackend: () => {
      updateModelConfigFromMain((current) =>
        current.embeddingBackend === undefined && !current.embeddingModel
          ? { ...current, embeddingBackend: 'local' }
          : current,
      );
    },
    async prepareVector(owner, signal, purpose, capture) {
      const assertCurrent = () => {
        signal.throwIfAborted();
        owner.assertCurrent();
        capture?.assertCurrent();
      };
      assertCurrent();
      if (purpose === 'startup') {
        if (
          publishedVectorIntegrationOwner() !== undefined ||
          pendingVectorGeneration() !== undefined
        ) {
          throw Object.assign(new Error('Another owner already owns startup restoration'), {
            code: 'embedding-busy',
          });
        }
        // Cold residency restoration is not a new index generation. Root's
        // existing force:false reconcile reuses stored bindings and repairs gaps.
        installVectorIntegration(owner);
        return { kind: 'initial-provider', owner };
      }
      // These are explicit IDs from existing registry/file/card owners, not renderer
      // paths or a claim about the held global-material or unlisted scopes.
      const cards = getDb()
        .prepare('SELECT card_id FROM closure_craft_card ORDER BY card_id')
        .all() as Array<{ card_id: string }>;
      let inventory: GlobalMaterialIndexInventory | undefined;
      let globalMaterials: VectorGenerationGlobalMaterial[] = [];
      if (capture) {
        const captured = await capture.owner.readDerivedIndexInventory();
        inventory = captured;
        assertCurrent();
        captured.assertCurrent();
        globalMaterials = captured.materials.map(({ material, source }) => {
          if (!source?.globalMaterialOwner || !source.contentHash) {
            throw Object.assign(
              new Error(
                `Global material ${material.materialId} lacks current native source qualification`,
              ),
              { code: 'embedding-global-source-unadmitted' },
            );
          }
          const locators = captured.currentDocumentParseLocators.filter(
            (locator) => locator.sourceId === material.materialId,
          );
          if (locators.length > 1)
            throw Object.assign(
              new Error(
                `Global material ${material.materialId} has ambiguous current parser locators`,
              ),
              { code: 'embedding-global-current-locator-ambiguous' },
            );
          const locator = locators[0],
            scope = source.globalMaterialOwner.scope;
          if (
            locator &&
            (locator.sourceId !== source.sourceId ||
              locator.namespace.kind !== 'global-materials' ||
              locator.namespace.storeId !== scope.storeId ||
              locator.namespace.libraryId !== scope.libraryId ||
              locator.namespace.libraryGeneration !== scope.libraryGeneration ||
              locator.namespace.rootBindingRevision !== scope.rootBindingRevision)
          ) {
            throw Object.assign(
              new Error(
                `Global material ${material.materialId} has a mismatched current parser locator`,
              ),
              { code: 'embedding-global-current-locator-mismatch' },
            );
          }
          return { source, ...(locator ? { documentParse: locator } : {}) };
        });
      } else if (captureGlobalLaneSourceManifest().materials.length) {
        throw Object.assign(
          new Error("Global indexing requires this command's native author capture"),
          { code: 'embedding-global-capture-unavailable' },
        );
      }
      const admission: VectorGenerationAdmission = {
        projectIds: listProjects().map((project) => project.projectId),
        globalMaterials,
        craftDocumentIds: listCraftMdFiles().map((file) => file.craftId),
        craftCardIds: cards.map((card) => card.card_id),
        // Bound the private SQLite image and publications, never claim a whole-RSS bound.
        maxSnapshotBytes: 128 * 1024 * 1024,
        maxPayloads: 100_000,
      };
      const assertInventoryCurrent = () => {
        assertCurrent();
        inventory?.assertCurrent();
      };
      assertInventoryCurrent();
      if (
        !admission.projectIds.length &&
        !admission.craftDocumentIds.length &&
        !admission.craftCardIds.length &&
        !globalMaterials.length
      ) {
        if (
          publishedVectorIntegrationOwner() === undefined &&
          pendingVectorGeneration() === undefined
        ) {
          installVectorIntegration(owner);
          return { kind: 'initial-provider', owner };
        }
        throw Object.assign(new Error('No existing supported sources are admitted'), {
          code: 'embedding-source-scope-empty',
        });
      }
      if (!globalMaterials.length) {
        const handle = prepareTargetVectorGeneration(owner, admission, signal);
        if (!inventory) return { kind: 'generation', handle };
        // An empty native inventory is still a membership capture. A new global
        // source cannot silently appear during this project/craft generation.
        return {
          kind: 'generation',
          handle: {
            get receipt() {
              return handle.receipt;
            },
            ready: handle.ready.then((receipt) => {
              assertInventoryCurrent();
              return receipt;
            }),
            async activate() {
              assertInventoryCurrent();
              const receipt = await handle.activate();
              assertInventoryCurrent();
              return receipt;
            },
            dispose: () => handle.dispose(),
          },
        };
      }
      if (!capture) throw new Error('embedding-global-capture-unavailable');
      if (prepareGlobalRunPlan && owner.provider.descriptor.mode === 'remote') {
        throw new Error('global-material-derived-index-local-model-plan-required');
      }
      const assertBudgetCurrent = prepareGlobalRunPlan?.(assertInventoryCurrent);
      assertBudgetCurrent?.();
      const runPlan = globalPlans?.resolveDefaultPlanId();
      if (!globalPlans || !runPlan || !globalPlans.resolve(runPlan.planId)) {
        throw Object.assign(new Error('Configured global indexing run plan is unavailable'), {
          code: 'run-budget-plan-unresolvable',
        });
      }
      let action: GlobalMaterialDerivedIndexAction;
      try {
        action = await admitGlobalMaterialDerivedIndex({
          capture: capture.capture,
          sources: globalMaterials,
          modelOwner: owner,
          plans: globalPlans,
          runPlan,
          signal,
        });
      } catch (error) {
        if (error instanceof GlobalMaterialDerivedIndexAdmissionError) {
          return {
            kind: 'native-cleanup',
            cleanup: {
              error,
              conversationId: error.conversationId,
              reconcile: () => error.reconcile(),
            },
          };
        }
        throw error;
      }
      let target: TargetVectorGeneration | undefined;
      let bound: TargetVectorGeneration | undefined;
      let preparationFailure: { error: unknown } | undefined;
      try {
        assertCurrent();
        inventory?.assertCurrent();
        assertBudgetCurrent?.();
        action.assertCurrent();
        await runGlobalMaterialDerivedIndex(action, async () => {
          target = prepareTargetVectorGeneration(owner, admission, signal);
          bound = action.bindTarget(target);
        });
      } catch (error) {
        if (!target) {
          try {
            await action.close();
          } catch (cleanupError) {
            return {
              kind: 'native-cleanup',
              cleanup: {
                error: new AggregateError(
                  [error, cleanupError],
                  'Global indexing admission cleanup failed',
                  { cause: cleanupError },
                ),
                conversationId: action.conversationId,
                reconcile: () => action.close(),
              },
            };
          }
          throw error;
        }
        // The action's post-callback guard can reject after target creation.
        // Return its real handle so Core owns cleanup before observing refusal.
        preparationFailure = { error };
      }
      const handle = bound ?? target;
      if (!handle) throw new Error('Global indexing target was not constructed');
      void handle.ready.catch(() => {});
      const assertTargetCurrent = () => {
        assertCurrent();
        inventory?.assertCurrent();
        assertBudgetCurrent?.();
        action.assertCurrent();
      };
      let nativeClosed = false,
        unboundDisposed = false;
      let nativeCloseFailure: { error: unknown } | undefined;
      let unboundDisposeFailure: { error: unknown } | undefined;
      const closeNativeAction = async () => {
        if (nativeClosed) return;
        try {
          await action.close();
          nativeClosed = true;
          nativeCloseFailure = undefined;
        } catch (error) {
          nativeCloseFailure = { error };
          throw error;
        }
      };
      // The real target is returned before ready settles. Core now owns this
      // exact handle; failures and explicit cleanup go through the held action.
      return {
        kind: 'generation',
        closeNativeAction,
        handle: {
          get receipt(): TargetVectorGeneration['receipt'] {
            const receipt = handle.receipt;
            return nativeCloseFailure || unboundDisposeFailure
              ? {
                  ...receipt,
                  state: 'cleanup-failed',
                  cleanupError: nativeCloseFailure
                    ? 'embedding-native-action-close-failed'
                    : 'embedding-unbound-target-close-failed',
                }
              : receipt;
          },
          ready: preparationFailure
            ? Promise.reject(preparationFailure.error)
            : handle.ready.then((receipt) => {
                assertTargetCurrent();
                return receipt;
              }),
          async activate() {
            let receipt;
            try {
              receipt = await runGlobalMaterialDerivedIndex(action, async () => {
                assertTargetCurrent();
                const activated = await handle.activate();
                assertTargetCurrent();
                return activated;
              });
            } catch (error) {
              // Historical publication removes Core's target-disposal authority.
              // The real action still owns its postcommit cleanup on this path.
              if (handle.receipt.activationCommitted) {
                try {
                  await closeNativeAction();
                } catch (cleanupError) {
                  throw new AggregateError(
                    [error, cleanupError],
                    'Global indexing postcommit cleanup failed',
                    { cause: cleanupError },
                  );
                }
              }
              throw error;
            }
            await closeNativeAction();
            return receipt;
          },
          async dispose() {
            // A refused bind has not transferred this exact target to the action.
            if (!bound && !unboundDisposed) {
              try {
                await handle.dispose();
                unboundDisposed = true;
                unboundDisposeFailure = undefined;
              } catch (error) {
                unboundDisposeFailure = { error };
              }
            }
            try {
              await closeNativeAction();
            } catch (cleanupError) {
              if (unboundDisposeFailure)
                throw new AggregateError(
                  [unboundDisposeFailure.error, cleanupError],
                  'Global indexing target cleanup failed',
                  { cause: cleanupError },
                );
              throw cleanupError;
            }
            if (unboundDisposeFailure) throw unboundDisposeFailure.error;
          },
        },
      };
    },
  });
  setEmbeddingConfigurationChanged(() => service.configurationChanged());
  return service;
}
