import {
  WORKSPACE_DIRECTORY_NAME,
  workbenchSourceUpdatePrepareInputSchema,
  isCliProtocol,
  resolveModelInfoWithDefaults,
  isEnhancedGenerationArmed,
  resolveChapterIdForEpisode,
  shouldExcludeChapterFromTrack,
  stripCardSecretFields,
  UNIFIED_RETRIEVAL_TOOL_IDS,
  DEEP_INQUIRY_TOOL_IDS,
  type ImageOperationApi,
  type NativeDialoguePorts,
  type PiNativeOperationRoleConfig,
  type PiNativeAuthorOperationInput,
} from '@closure/shared-contracts';
import type { DocumentParseIndexResources } from '../../research/documentParseService';
import type {
  CharacterGraphNativeInstallation,
  installCharacterGraphNativeHost,
} from '../../characterGraph/nativeOwner';
import type { ImageOperationCaller } from '../../imageStudio/imageOperation';
import type { DocumentParseOriginal } from '@closure/media-research/research/documentParseJob';
import { withDocumentParseNativeOwnerOpening } from '../../research/documentParseService';
import {
  readPreparedNativeSourceUpdateDetached,
  readNativeSourceUpdateDetached,
  findNativeSourceUpdatesDetached,
} from './sourceUpdateRead';
import type { DerivedAxisUsageNativePorts } from '../../db/derivedAxisUsage';
import { invalidateDormantWorkbenchRestoreOwners } from './workbenchRestore';
import {
  assertProjectRestoreAdmissionOpen,
  projectWriteKey,
} from '@closure/storage-engine/fs/projectWriteLock';
import type { NativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import { assertNativeRestoreStoreQuiescent } from './nativeRestoreMaintenance';
import {
  captureNativeManualChapterAction,
  manualChapterOperation,
} from './nativeManualChapterAction';
import {
  readNativeMentionByteAssemblyDetached,
  readNativeManualChapterDetached,
  readNativeManualChapterLandingDetached,
} from './nativeManualChapterRead';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { captureNativeSourceUpdateAction } from './sourceUpdateActions';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../../fs/sourceObserver';
import { getDialogueHostLifecycleControl } from './dialogueHost/kernel/kernelState';
const DEEP_INQUIRY_TOOL_SET = new Set<string>(DEEP_INQUIRY_TOOL_IDS);
import { existsSync } from 'node:fs';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { isEnhancedGenerationCapturedOrArmed } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedCapture';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { isGoogleNativeModel } from '@closure/desktop-agent';
import { getCliProviderAdapter, qualifyCliExecution } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { readFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { getDb } from '@closure/storage-engine/db';
import {
  currentGlobalMaterialOwnerBinding,
  getGlobalMaterialsRoot,
} from '../../db/globalMaterialOwnerRef';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { searchClosure } from '../../db/closureRetrieval';
import { rerankCandidates } from '../../db/closureRerank';
import { currentRetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import { readReadContextProjectFacts } from '@closure/storage-engine/fs/readContextProjectFacts';
import { withDelegatedReadChaptersOccurrence } from '@closure/pi-runtime-host/runtime/piDurable/nativeResearchManifest';
import {
  readSdkNwmGeneration,
  assertSdkNwmGenerationActive,
} from '@closure/storage-engine/graphRag/generationRepository';
import { isCompatibleSupersetBasisContext } from '../../graphRag/generation';
import { captureSdkNwmProjectBasis } from '../../graphRag/nativeAuthorityBasis';
import { createSdkNwmNativeAuthority } from './sdkNwmNative';
import { DEFAULT_HOST_MAX_VIEW_TOKENS } from '@closure/pi-runtime-host/runtime/lcm';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  assertSafePath,
  assertWithinProject,
  normalizeProjectKey,
  realResolve,
} from '@closure/shell-core/core/pathGuard';
import { globalMaterialsWorkIdentity, noLinks } from './globalMaterialRelocation';
import {
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxTarget,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  readNativeSourceUpdateOperationUsageDetached,
  readNativeSourceUpdateAxisCompletionsDetached,
  openClosureDialogueHost,
  type ClosureDialogueHost,
  type RecallReadSetItem,
  type NativeSourceUpdatePublicationPorts,
} from './dialogueHost';
import { isProjectNativeActive } from '@closure/pi-runtime-host/runtime/piDurable/nativeActivation';
import { applyModelHardLimitsConfig } from '@closure/pi-runtime-host/runtime/piDurable/modelHardLimitsConfig';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { prepareProductionChatgptPlan } from '@closure/pi-runtime-host/runtime/chatgptPlan/production';
import {
  captureNativeOriginalRequestBookend,
  type NativeOriginalRequestBookend,
  type NativeOriginalRequestBookendInput,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestBookend';
import type { ToolHandlerContext } from '../../ipc/toolHandlers/types';
import {
  readNativeToolImageDeliveryInTx,
  type NativeToolImageDeliveryWitness,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeToolImageDelivery';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import type { AtlasAgentToolContext, AtlasNativeAgentResult } from '../../atlas/agentActions';
import { registerNativeDialoguePorts } from '@closure/shell-core/core/nativeDialoguePorts';
import {
  createFileRunBudgetPlanStore,
  prepareNativeAuthorRunPlan,
  type RunBudgetPlanStore,
} from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import {
  captureNativeOperation,
  captureNativeVisionIntake,
  captureNativeAuthorOperation,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from './nativeOrdinarySource';
import { getLogger } from '@closure/shell-core/logger';
import {
  NATIVE_CHAPTER_SOURCE_TOOL_IDS,
  NATIVE_CHAPTER_SOURCE_READ_TOOL_IDS,
} from '../nativeChapterSourceReceipt';
import type { SdkNwmNativeIndexInput, SdkNwmNativeIndexAction } from './sdkNwmIndexAction';
import type { SdkNwmNativeQueryInput } from './sdkNwmNative';
import type { SdkNwmOperationAuthority } from '@closure/storage-engine/graphRag/embeddedSqliteRuntime';
import { closeAllDeepInquiryStores, closeDeepInquiryStore } from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';
/** Sanitize LCM `projectKbSearch` hits: strip `setting_card` author secrets and (on non-adult tracks) `adultOnly` fields/cards. */
export function sanitizeLcmKbSearchHits(
  hits: ReadonlyArray<{ entryId: string; sourceKind?: string; bodyText: string; score: number }>,
  opts: {
    allowAdult: boolean;
    cardSchema?: import('@closure/shared-contracts').CardSchemaSpec | null;
    stripAdult: (
      card: Record<string, unknown>,
      schema?: import('@closure/shared-contracts').CardSchemaSpec | null,
    ) => Record<string, unknown> | null;
  },
): Array<{ id: string; excerpt: string; score: number }> {
  const out: Array<{ id: string; excerpt: string; score: number }> = [];
  for (const hit of hits) {
    let excerpt = hit.bodyText;
    if (hit.sourceKind === 'setting_card' && excerpt.trimStart().startsWith('{')) {
      try {
        const parsed = JSON.parse(excerpt) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const noSecrets = stripCardSecretFields(
            parsed as Record<string, unknown>,
            opts.cardSchema,
          );
          const clean = opts.allowAdult ? noSecrets : opts.stripAdult(noSecrets, opts.cardSchema);
          if (!clean) continue;
          excerpt = JSON.stringify(clean);
        }
      } catch {
        /* non-JSON body left untouched */
      }
    }
    out.push({ id: hit.entryId, excerpt, score: hit.score });
  }
  return out;
}
const hosts = new Map<string, Promise<ClosureDialogueHost>>();
/** Only an existing real tool owner can mint a summary context. No watcher starts a run. */
export async function prepareNativeDocSummaryContextForProject(
  input: Parameters<ClosureDialogueHost['prepareNativeDocSummaryContext']>[0],
) {
  if (!input.context.nativeTurnReference) return undefined;
  const projectPath = input.context.projectDir;
  input.context.abort.throwIfAborted();
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  const opening = hosts.get(projectWriteKey(projectPath));
  if (!opening) throw new Error('native-summary-held-owner-unavailable');
  assertHostAdmissionOpen(opening);
  const host = await opening;
  input.context.abort.throwIfAborted();
  assertHostAdmissionOpen(opening);
  return host.prepareNativeDocSummaryContext(input);
}
export const routeNativeDocSummaryForProject: import('@closure/storage-engine/db/docSummaryNativeRoute').DocSummaryNativeRouter =
  async (input) => {
    input.abortSignal.throwIfAborted();
    guardProjectPath(input.projectPath);
    assertProjectRestoreAdmissionOpen(input.projectPath);
    const opening = hosts.get(projectWriteKey(input.projectPath));
    if (!opening) throw new Error('native-summary-held-owner-unavailable');
    assertHostAdmissionOpen(opening);
    const host = await opening;
    input.abortSignal.throwIfAborted();
    assertHostAdmissionOpen(opening);
    return host.routeNativeDocSummary(input);
  };
let localDecisionRuntimeResolver:
  | (() => import('@closure/pi-runtime-host/model/localLlama/owner').LocalLlamaDecisionRuntime | undefined)
  | undefined;
/** Main owns startup/quit; existing hosts resolve the current physical owner per call. */
export function setNativeLocalDecisionRuntimeResolver(
  resolve: () => import('@closure/pi-runtime-host/model/localLlama/owner').LocalLlamaDecisionRuntime | undefined,
): void {
  assertNativeHostAdmissionOpen();
  localDecisionRuntimeResolver = resolve;
}
const enhancedGoalRestorers = new Map<
  import('@closure/shared-contracts').PiNativeEnhancedGoalRunInput['family'],
  import('@closure/shared-contracts').PiNativeEnhancedGoalRestorer
>();
const hostGateways = new WeakMap<
  Promise<ClosureDialogueHost>,
  Pick<import('@closure/pi-runtime-host/runtime/piDurable/modelsGateway').GatewayModelsHandle, 'setModelHardLimits'>
>();
function syncConfiguredModelHardLimits(
  gateway: Pick<import('@closure/pi-runtime-host/runtime/piDurable/modelsGateway').GatewayModelsHandle, 'setModelHardLimits'>,
): void {
  let config: ReturnType<typeof readModelConfigFromDisk> | undefined;
  try {
    if (typeof readModelConfigFromDisk !== 'function') return;
    config = readModelConfigFromDisk();
  } catch {
    return;
  }
  if (!config || !Array.isArray(config.keys)) return;
  for (const key of config.keys) {
    if (
      !key ||
      typeof key.id !== 'string' ||
      !key.id ||
      isCliProtocol(key.protocol) ||
      key.protocol === 'openai-chatgpt'
    ) {
      continue;
    }
    gateway.setModelHardLimits(key.id, '*', {
      version: 1,
      provenance: 'configured-model-settings-v1',
      contextWindow: 200_000,
      maxOutputTokens: 65_536,
    });
    if (!Array.isArray(key.models)) continue;
    for (const model of key.models) {
      if (!model || typeof model.id !== 'string' || !model.id || model.enabled === false) continue;
      const info = resolveModelInfoWithDefaults(model.id, model.defaults);
      const contextWindow =
        typeof info.limits?.contextWindow === 'number' &&
        Number.isSafeInteger(info.limits.contextWindow) &&
        info.limits.contextWindow > 0
          ? info.limits.contextWindow
          : 200_000;
      const maxOutputTokens =
        typeof info.limits?.maxOutputTokens === 'number' &&
        Number.isSafeInteger(info.limits.maxOutputTokens) &&
        info.limits.maxOutputTokens > 0
          ? info.limits.maxOutputTokens
          : 65_536;
      gateway.setModelHardLimits(key.id, model.id, {
        version: 1,
        provenance: 'configured-model-settings-v1',
        contextWindow,
        maxOutputTokens,
      });
    }
  }
}
// Preserve the original opening/close identities even after project unwatch.
const hostCloses = new WeakMap<Promise<ClosureDialogueHost>, Promise<void>>();
const resolvedHosts = new WeakMap<Promise<ClosureDialogueHost>, ClosureDialogueHost>();
const failedHostCleanups = new WeakMap<Promise<ClosureDialogueHost>, Promise<void>>();
const pendingZombieDrains = new Map<string, Promise<void>>();
const retainedCloses = new Set<Promise<void>>();
const unwatchCloses = new WeakMap<Promise<void>, Promise<void>>();
// This stage is private and set at the actual original factory callsite. A
// rejected/absent returned host alone never establishes that nothing was owned.
const openingOwners = new WeakMap<
  Promise<ClosureDialogueHost>,
  {
    readonly projectPath: string;
    stage: 'pre-factory' | 'factory-invoked' | 'no-owner';
  }
>();
let nativeHostAdmissionClosed = false;
let quitClose: Promise<void> | undefined;
function assertNativeHostAdmissionOpen(): void {
  if (nativeHostAdmissionClosed) throw new Error('pi-dialogue-host-shutdown');
}
function assertHostAdmissionOpen(opening: Promise<ClosureDialogueHost>): void {
  assertNativeHostAdmissionOpen();
  if (hostCloses.has(opening)) throw new Error('pi-dialogue-host-closing');
}
function closeOwnedHost(opening: Promise<ClosureDialogueHost>): Promise<void> {
  const existing = hostCloses.get(opening);
  if (existing !== undefined) return existing;
  // Publish ownership before the original close can synchronously reenter quit.
  const closing = Promise.resolve().then(async () => {
    let host: ClosureDialogueHost;
    try {
      host = await opening;
    } catch (error) {
      if (openingOwners.get(opening)?.stage === 'no-owner') return;
      throw error;
    }
    await host.close();
  });
  hostCloses.set(opening, closing);
  retainedCloses.add(closing);
  void closing.then(
    () => {
      retainedCloses.delete(closing);
      for (const [key, current] of hosts) if (current === opening) hosts.delete(key);
    },
    (error: unknown) => {
      // The rejected original promise and host remain owned. Quit must reject it.
      const projectPath = openingOwners.get(opening)?.projectPath;
      getLogger().warn(
        {
          err: error,
          projectPath,
          projectKey: projectPath === undefined ? undefined : projectWriteKey(projectPath),
        },
        'pi dialogue host close failed; ownership retained',
      );
    },
  );
  return closing;
}
function isOnlyHarnessFailureCloseError(error: unknown, harnessError: unknown): boolean {
  if (harnessError === undefined || !(error instanceof AggregateError) || error.errors.length !== 1)
    return false;
  const inner = error.errors[0];
  return (
    inner === harnessError ||
    (inner instanceof AggregateError &&
      inner.message === 'native-runtime-close-failed' &&
      inner.errors.length === 1 &&
      inner.errors[0] === harnessError)
  );
}
function evictFailedOwnedHost(
  projectPath: string,
  opening: Promise<ClosureDialogueHost>,
  host: ClosureDialogueHost,
  failureError?: unknown,
): Promise<void> {
  const externalClose = hostCloses.get(opening);
  if (externalClose !== undefined) return externalClose;
  if (nativeHostAdmissionClosed) return closeOwnedHost(opening);
  const existingCleanup = failedHostCleanups.get(opening);
  if (existingCleanup !== undefined) return existingCleanup;
  const key = projectWriteKey(projectPath);
  if (hosts.get(key) === opening) hosts.delete(key);
  const control = getDialogueHostLifecycleControl(host);
  const cleanup = Promise.resolve().then(async () => {
    try {
      await host.close();
    } catch (error) {
      const rootFailure = failureError ?? control?.getFailureError();
      if (!isOnlyHarnessFailureCloseError(error, rootFailure)) throw error;
      control?.releaseAfterEviction();
      getLogger().warn(
        { component: 'pi-durable', projectPath, projectKey: key, err: rootFailure },
        'pi dialogue host failed; evicted from registry',
      );
    }
  });
  failedHostCleanups.set(opening, cleanup);
  pendingZombieDrains.set(key, cleanup);
  retainedCloses.add(cleanup);
  void cleanup.then(
    () => {
      retainedCloses.delete(cleanup);
      if (pendingZombieDrains.get(key) === cleanup) pendingZombieDrains.delete(key);
    },
    (error: unknown) => {
      getLogger().error(
        { component: 'pi-durable', projectPath, projectKey: key, err: error },
        'pi dialogue host close failed; ownership retained',
      );
    },
  );
  return cleanup;
}
/** Main-only migration, under the original project FIFO admission seal. Unlike
 * unwatch, return the original strict close settlement, including its failure.
 */
export async function closeDialogueHostForIdentityMigration(projectPath: string): Promise<void> {
  // This assertion must reject: maintenance has synchronously sealed admission.
  try {
    assertProjectRestoreAdmissionOpen(projectPath);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'project-identity-migration-in-progress')
      throw error;
    const key = projectWriteKey(projectPath);
    const opening = hosts.get(key);
    const zombieDrain = pendingZombieDrains.get(key);
    if (opening) await closeOwnedHost(opening);
    if (zombieDrain !== undefined) await zombieDrain;
    return;
  }
  throw new Error('identity-migration-project-not-sealed');
}
/** §5f.1：per-project plan store 单一身份（warn-once 语义跨 host 打开保持）。 */
const planStores = new Map<string, RunBudgetPlanStore>();
/** Main-only display history: readonly storage, no host startup/recovery/admission side effects. */
export { readSessionPresentationHistory } from '@closure/pi-runtime-host/runtime/piDurable/sessionPresentationHistory';
const planStoreFor = (projectPath: string): RunBudgetPlanStore => {
  const existing = planStores.get(projectPath);
  if (existing !== undefined) return existing;
  const store = createFileRunBudgetPlanStore(projectPath, (message) => {
    getLogger().warn({ projectPath, component: 'pi-dialogue-host' }, message);
  });
  planStores.set(projectPath, store);
  return store;
};
/** Reads project-scoped defaultPlanId without constructing a dialogue host. */
export function resolveOrdinaryRunPlan(
  projectPath: string,
): { readonly planId: string } | undefined {
  assertNativeHostAdmissionOpen();
  return planStoreFor(projectPath).resolveDefaultPlanId();
}
/** Validated new human message only; recovery, children and watchers use existing facts. */
export function prepareOrdinaryAuthorRunPlan(projectPath: string): { readonly planId: string } {
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  assertWithinProject(
    projectPath,
    join(projectPath, WORKSPACE_DIRECTORY_NAME, 'run-budget-plans.json'),
  );
  return prepareNativeAuthorRunPlan(projectPath, planStoreFor(projectPath));
}
export function captureNativeAuthorOperationForAuthor(input: PiNativeAuthorOperationInput) {
  if (
    !input.tools.some(
      (tool) =>
        tool.id === 'query_story' ||
        tool.id === 'query_relations' ||
        UNIFIED_RETRIEVAL_TOOL_IDS.includes(
          tool.id as (typeof UNIFIED_RETRIEVAL_TOOL_IDS)[number],
        ) ||
        DEEP_INQUIRY_TOOL_SET.has(tool.id) ||
        tool.id === 'atlas_edit' ||
        tool.id === 'atlas_operation' ||
        tool.id === 'atlas_sync_review' ||
        tool.id === 'execute_prompt' ||
        tool.id === 'write_chapter' ||
        tool.id === 'dispatch_researcher' ||
        tool.id === 'author_profile_update' ||
        [...NATIVE_CHAPTER_SOURCE_TOOL_IDS, ...NATIVE_CHAPTER_SOURCE_READ_TOOL_IDS].includes(
          tool.id,
        ),
    ) &&
    !isEnhancedGenerationCapturedOrArmed(readModelConfigFromDisk())
  )
    return undefined;
  const sanitizedInput = input.roleToolCandidates
    ? {
        ...input,
        roleToolCandidates: Object.fromEntries(
          Object.entries(input.roleToolCandidates).map(([role, candidates]) => [
            role,
            candidates.filter((t) => !DEEP_INQUIRY_TOOL_SET.has(t.id)),
          ]),
        ),
      }
    : input;
  const runPlan = prepareOrdinaryAuthorRunPlan(sanitizedInput.projectPath);
  const capture = captureNativeAuthorOperation(sanitizedInput, runPlan, (id) =>
    planStoreFor(sanitizedInput.projectPath).resolve(id),
  );
  if (capture !== undefined) captureNativeOrdinarySource(capture, sanitizedInput.projectPath);
  return capture;
}
/** Synchronous main author-action capture, before queues, parsing or model preparation. */
export function captureNativeOperationForAuthor(input: {
  projectPath: string;
  roles: Readonly<Record<string, PiNativeOperationRoleConfig>>;
  runPlan?: { readonly planId: string };
  authorIntake?: true;
}) {
  guardProjectPath(input.projectPath);
  assertProjectRestoreAdmissionOpen(input.projectPath);
  assertWithinProject(
    input.projectPath,
    join(input.projectPath, WORKSPACE_DIRECTORY_NAME, 'run-budget-plans.json'),
  );
  const store = planStoreFor(input.projectPath);
  const plan =
    input.runPlan ??
    (input.authorIntake === true
      ? prepareNativeAuthorRunPlan(input.projectPath, store)
      : store.resolveDefaultPlanId());
  if (plan === undefined) throw new Error('native-operation-plan-unresolvable');
  return captureNativeOperation({ ...input, runPlan: plan }, (id) => store.resolve(id));
}
const isGlobalMaterialsRoot = (p: string): boolean => {
  try {
    const g = getGlobalMaterialsRoot();
    noLinks(p);
    noLinks(g);
    return normalizeProjectKey(realResolve(p)) === normalizeProjectKey(realResolve(g));
  } catch {
    return false;
  }
};
const guardProjectPath = (projectPath: string): void => {
  assertNativeHostAdmissionOpen();
  if (!isGlobalMaterialsRoot(projectPath)) assertSafePath(projectPath);
  assertWithinProject(projectPath, join(projectPath, WORKSPACE_DIRECTORY_NAME, 'mcp.json'));
};
/** Explicit Main index action only. Reuses this project's existing plan store,
 * owner, author-action writer and ledger. No model call bootstraps the action. */
export async function runSdkNwmIndexForProject<T>(
  input: SdkNwmNativeIndexInput,
  execute: (action: SdkNwmNativeIndexAction) => Promise<T>,
): Promise<T> {
  assertNotShowcaseSandboxWrite({ projectId: input.projectId, projectDir: input.projectPath });
  input.assertCurrent?.();
  input.signal?.throwIfAborted();
  guardProjectPath(input.projectPath);
  assertProjectRestoreAdmissionOpen(input.projectPath);
  const runPlan = prepareOrdinaryAuthorRunPlan(input.projectPath);
  const host = await ensureHost(input.projectPath);
  input.assertCurrent?.();
  input.signal?.throwIfAborted();
  guardProjectPath(input.projectPath);
  assertProjectRestoreAdmissionOpen(input.projectPath);
  return host.runSdkNwmIndex(input, runPlan, execute);
}
/** Genuine query/writer owner only. Reads never open a new native host or grant. */
export async function withSdkNwmQueryAuthorityForProject<T>(
  input: SdkNwmNativeQueryInput,
  execute: (authority: SdkNwmOperationAuthority) => Promise<T>,
): Promise<T> {
  const projectPath = input.scope.host.projectDir;
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  const opening = hosts.get(projectWriteKey(projectPath));
  if (!opening) throw new Error('sdk-nwm/native-query-held-owner-required');
  assertHostAdmissionOpen(opening);
  const host = await opening;
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  assertHostAdmissionOpen(opening);
  if (hosts.get(projectWriteKey(projectPath)) !== opening)
    throw new Error('sdk-nwm/native-query-owner-changed');
  const source = input.scope.host.nativeTurnReference;
  const graph = readSdkNwmGeneration(getDb(), input.binding.generationId);
  const graphBasis = graph?.payload.basis;
  const qualifiedBasis = isPlainObject(graphBasis) ? graphBasis.qualification : undefined;
  const rawGraphContext = isPlainObject(qualifiedBasis) ? qualifiedBasis.context : undefined;
  const scopeContext = input.scope.archiveReadBasis().context;
  const normalizedScopeContext = {
    ...scopeContext,
    projectPath: normalizeProjectKey(scopeContext.projectPath),
  };
  const exactContextMatch =
    rawGraphContext !== undefined &&
    nativeSourceHash(rawGraphContext) === nativeSourceHash(normalizedScopeContext);
  const directNativeTools = new Set<string>(['query_story', 'query_relations', 'write_chapter']);
  const allowedOccurrenceTools = new Set<string>([
    ...directNativeTools,
    ...UNIFIED_RETRIEVAL_TOOL_IDS,
  ]);
  if (
    exactContextMatch &&
    source?.originalRequestId &&
    source.toolOccurrence &&
    (directNativeTools.has(source.toolOccurrence.toolName) ||
      (allowedOccurrenceTools.has(source.toolOccurrence.toolName) &&
        input.embedding.provider.descriptor.mode === 'remote'))
  ) {
    return host.withSdkNwmQueryAuthority(input, execute);
  }
  // Compatible superset or authenticated workbench recall turn (no fabricated authority).
  if (!source?.originalRequestId)
    throw new Error('sdk-nwm/native-query-original-occurrence-required');
  if (source.toolOccurrence && !allowedOccurrenceTools.has(source.toolOccurrence.toolName)) {
    throw new Error('sdk-nwm/native-query-original-occurrence-required');
  }
  const branch = captureSdkNwmProjectBasis({
    projectId: input.scope.projectId,
    projectPath,
    embeddingRecipeId: input.embedding.recipeId,
  });
  if (
    !graph ||
    graph.state !== 'active' ||
    graph.effect !== 'built' ||
    graph.payload.branchId !== branch.branchId ||
    graph.payload.recipes.extraction !== branch.recipes.extraction ||
    nativeSourceHash(graph.payload.binding) !== nativeSourceHash(input.binding)
  ) {
    throw new Error('sdk-nwm/native-query-view-scope-mismatch');
  }
  const supersetAllowed =
    exactContextMatch ||
    (input.scope.context.pov.kind !== 'character' &&
      isCompatibleSupersetBasisContext(rawGraphContext, input.scope.context));
  if (!supersetAllowed) throw new Error('sdk-nwm/native-query-view-scope-mismatch');
  if (input.embedding.provider.descriptor.mode === 'remote') {
    throw new Error('sdk-nwm/native-remote-embedding-budget-unavailable');
  }
  const bookend = await captureNativeOriginalRequestBookendForProject({
    projectPath,
    sessionId: source.sessionId ?? input.scope.host.sessionId,
    originalRequestId: source.originalRequestId,
    ...(source.toolOccurrence ? { toolOccurrence: source.toolOccurrence } : {}),
  });
  const signal = AbortSignal.any([input.scope.host.abort, ...(input.signal ? [input.signal] : [])]);
  const assertCurrent = () => {
    signal.throwIfAborted();
    guardProjectPath(projectPath);
    assertProjectRestoreAdmissionOpen(projectPath);
    assertHostAdmissionOpen(opening);
    if (hosts.get(projectWriteKey(projectPath)) !== opening)
      throw new Error('sdk-nwm/native-query-owner-changed');
    bookend.assertCurrent();
    assertSdkNwmGenerationActive(getDb(), graph.id);
    branch.assertCurrent();
    input.scope.assertSourcesCurrent();
  };
  const revalidate = async () => {
    assertCurrent();
    await input.scope.revalidate();
    assertCurrent();
  };
  const authority = createSdkNwmNativeAuthority({
    kind: 'query',
    binding: input.binding,
    scope: input.scope,
    embedding: input.embedding,
    signal,
    assertCurrent,
    revalidate,
  });
  try {
    const result = await execute(authority);
    await authority.revalidate();
    authority.assertCurrent();
    return result;
  } finally {
    await authority.close();
  }
}
/** Process-wide MCP OAuth redirect listener registered once by mcpEntryIpc. */
let onMcpOAuthRedirect: ((serverId: string, url: URL) => void) | undefined;
export function setMcpOAuthRedirectListener(
  fn: ((serverId: string, url: URL) => void) | undefined,
): void {
  onMcpOAuthRedirect = fn;
}

function isProvenPreStorageFactoryError(
  error: unknown,
  capturedIdentityError: Error | undefined,
): boolean {
  if (capturedIdentityError !== undefined && error === capturedIdentityError) return true;
  if (!(error instanceof Error)) return false;
  return (
    /^(?:work|workbench)-identity-/.test(error.message) ||
    error.message === 'pi dialogue host requires project identity'
  );
}

const ensureHost = (projectPath: string): Promise<ClosureDialogueHost> => {
  try {
    guardProjectPath(projectPath);
    assertNotShowcaseSandboxWrite({ projectDir: projectPath });
    assertProjectRestoreAdmissionOpen(projectPath);
  } catch (err) {
    return Promise.reject(err);
  }
  const key = projectWriteKey(projectPath);
  const existing = hosts.get(key);
  let priorDrain: Promise<void> | undefined;
  if (existing !== undefined) {
    try {
      assertHostAdmissionOpen(existing);
    } catch (error) {
      return Promise.reject(error);
    }
    const resolved = resolvedHosts.get(existing);
    if (resolved !== undefined && getDialogueHostLifecycleControl(resolved)?.isUnavailable()) {
      priorDrain = evictFailedOwnedHost(projectPath, existing, resolved);
    } else {
      const existingGateway = hostGateways.get(existing);
      if (
        existingGateway !== undefined &&
        !existsSync(join(projectPath, WORKSPACE_DIRECTORY_NAME, 'model-hard-limits.json'))
      ) {
        syncConfiguredModelHardLimits(existingGateway);
      }
      return existing;
    }
  } else {
    priorDrain = pendingZombieDrains.get(key);
  }
  let resolveOpening!: (host: ClosureDialogueHost) => void;
  let rejectOpening!: (error: unknown) => void;
  const opening = new Promise<ClosureDialogueHost>((resolve, reject) => {
    resolveOpening = resolve;
    rejectOpening = reject;
  });
  const owner = {
    projectPath,
    stage: 'pre-factory' as 'pre-factory' | 'factory-invoked' | 'no-owner',
  };
  let hostReturned = false;
  let preStorageIdentityError: Error | undefined;
  openingOwners.set(opening, owner);
  hosts.set(key, opening);
  void (async () => {
    if (priorDrain !== undefined) {
      await priorDrain;
      guardProjectPath(projectPath);
      assertNotShowcaseSandboxWrite({ projectDir: projectPath });
      assertProjectRestoreAdmissionOpen(projectPath);
    }
    const gateway = createGatewayModels({
      prepareChatgptPlan: prepareProductionChatgptPlan,
      log: (message) => {
        getLogger().debug({ projectPath, component: 'pi-dialogue-host' }, message);
      },
    });
    const hardLimitsResult = applyModelHardLimitsConfig(projectPath, gateway, (message) => {
      getLogger().warn({ projectPath, component: 'pi-dialogue-host' }, message);
    });
    if (hardLimitsResult?.present === false) {
      hostGateways.set(opening, gateway);
      syncConfiguredModelHardLimits(gateway);
    }
    const reqId = <T>(
      k: 'work' | 'workbench',
      r: { ok: true; identity: T } | { ok: false; errorKind: string },
    ): T => {
      if (r.ok) return r.identity;
      const err = new Error(`${k}-identity-${r.errorKind}`);
      if (!hostReturned) preStorageIdentityError = err;
      throw err;
    };
    const options: Parameters<typeof openClosureDialogueHost>[0] = {
      projectPath,
      resolveLocalDecisionRuntime: () => localDecisionRuntimeResolver?.(),
      workbenchSources: sourceLifecycleReadPort,
      resolveWorkbenchIdentity: () => reqId('workbench', resolveProjectWorkIdentity(projectPath)),
      resolveWorkIdentity: () =>
        reqId(
          'work',
          isGlobalMaterialsRoot(projectPath)
            ? globalMaterialsWorkIdentity(currentGlobalMaterialOwnerBinding())
            : resolveProjectWorkIdentity(projectPath),
        ),
      // §5f.1：普通 producer 的 gateway 实例（含已登记 VALIDATED 硬限额）。
      gateway,
      // Research lanes are installed lazily; installation enables no model or tool effects.
      research: true,
      materials: true,
      lcm: {
        budgets: { maxViewTokens: DEFAULT_HOST_MAX_VIEW_TOKENS },
        projectKbSearch: async (query, opts) => {
          const project = getProject(resolve(projectPath));
          if (!project?.projectId || project.deletedAt) return [];
          const db = getDb(),
            session = currentRetrievalQuerySession();
          const publishedEpisodes = (
            db
              .prepare(
                "SELECT DISTINCT episode_id FROM closure_world_generation WHERE project_id = ? AND status = 'published'",
              )
              .all(project.projectId) as Array<{ episode_id: string }>
          ).map((r) => r.episode_id);
          const [
            { enrichFactsWithEpisodeRefs, stripAdultFieldsFromAssetCard },
            { buildProjectChapterTrackMap, resolveProjectEffectiveRatingTrack },
            { readCardSchemaOptionalSync },
          ] = await Promise.all([
            import('../../db/narrativeReadQualification'),
            import('@closure/shell-core/core/showcaseExecutionPolicy'),
            import('../../ipc/toolHandlers/cardSchemaAndGraphHandlers'),
          ]);
          const ratingDecision = resolveProjectEffectiveRatingTrack(projectPath);
          const chapterTracks = ratingDecision.allowAdult
            ? null
            : buildProjectChapterTrackMap(projectPath);
          const facts = enrichFactsWithEpisodeRefs(
            projectPath,
            readReadContextProjectFacts(projectPath),
          );
          const allowedChapterSet = new Set<string>();
          for (const epId of publishedEpisodes) {
            const explicit = (facts?.novelChapters ?? []).filter(
              (ch) => Array.isArray(ch.episodeRefs) && ch.episodeRefs.includes(epId),
            );
            if (explicit.length > 0) {
              for (const ch of explicit)
                if (ch.episodeRefs!.every((ref) => publishedEpisodes.includes(ref)))
                  allowedChapterSet.add(ch.id);
            } else {
              const chId = resolveChapterIdForEpisode(
                facts?.episodeOutlines,
                facts?.novelChapters,
                epId,
                undefined,
              );
              if (chId !== undefined) allowedChapterSet.add(chId);
            }
          }
          const filteredChapterIds = chapterTracks
            ? [...allowedChapterSet].filter(
                (chId) =>
                  !shouldExcludeChapterFromTrack(chapterTracks.get(chId), ratingDecision.track),
              )
            : [...allowedChapterSet];
          const fallbackRerankIdentity = session?.rerankIdentity
            ? undefined
            : (() => {
                const queryUuid = randomUUID();
                return {
                  projectId: project.projectId,
                  requestId: `lcm-kb-search:${project.projectId}:${queryUuid}`,
                  logicalQueryId: `lcm-kb-search:${project.projectId}:${queryUuid}`,
                  priority: 'background' as const,
                };
              })();
          const hits = await searchClosure(project.projectId, query, {
            k: opts.limit,
            visibility: 'known',
            allowedChapterIds: filteredChapterIds,
            effectiveRatingTrack: ratingDecision.track,
            ...(session ? { querySession: session } : {}),
            ...(fallbackRerankIdentity ? { rerankIdentity: fallbackRerankIdentity } : {}),
            ...(session?.rerankIdentity?.signal ? { signal: session.rerankIdentity.signal } : {}),
          });
          const cardSchema = hits.some((h) => h.sourceKind === 'setting_card')
            ? (() => {
                try {
                  return readCardSchemaOptionalSync(projectPath);
                } catch {
                  return null;
                }
              })()
            : null;
          return sanitizeLcmKbSearchHits(hits, {
            allowAdult: ratingDecision.allowAdult,
            cardSchema,
            stripAdult: stripAdultFieldsFromAssetCard,
          });
        },
        rerank: async (query, candidates) => {
          if (candidates.length <= 1) return candidates.map((c) => c.itemId);
          const project = getProject(resolve(projectPath)),
            session = currentRetrievalQuerySession(),
            sessionSignal = session?.rerankIdentity?.signal,
            queryUuid = randomUUID();
          const items = candidates.map((c) => ({ id: c.itemId, bodyText: c.text }));
          const evidence = candidates.map((c) => ({
            candidateId: c.itemId,
            sourceRevision: createHash('sha256').update(c.text).digest('hex'),
            textKind: 'text' as const,
            body: c.text,
            sourceStart: 0,
            primarySpan: { start: 0, end: c.text.length },
          }));
          const ranked = await rerankCandidates(query, items, items.length, {
            taskType: 'kb-rerank',
            evidence,
            ...(sessionSignal ? { signal: sessionSignal } : {}),
            ...(project?.projectId
              ? {
                  identity: {
                    projectId: project.projectId,
                    requestId: `lcm-rerank:${project.projectId}:${queryUuid}`,
                    logicalQueryId: `lcm-rerank:${project.projectId}:${queryUuid}`,
                    priority: 'background' as const,
                    ...(sessionSignal ? { signal: sessionSignal } : {}),
                  },
                }
              : {}),
          });
          return ranked.map((item) => item.id);
        },
      },
      authorApplication: true,
      runBudgetPlans: planStoreFor(projectPath),
      log: (message) => {
        getLogger().debug({ projectPath, component: 'pi-dialogue-host' }, message);
      },
      ...(onMcpOAuthRedirect !== undefined ? { onMcpOAuthRedirect } : {}),
    };
    // All option/config construction has finished. From this exact call onward
    // any rejection is uncertain ownership unless it is a proven pre-storage failure
    // (such as work-identity-* before openClosureDialogueHost opens SQLite).
    owner.stage = 'factory-invoked';
    return openClosureDialogueHost(options).then(async (host) => {
      hostReturned = true;
      resolvedHosts.set(opening, host);
      getDialogueHostLifecycleControl(host)?.setUnexpectedCloseListener((failureError) => {
        void evictFailedOwnedHost(projectPath, opening, host, failureError);
      });
      try {
        const jsonText = await readFile(
          join(projectPath, WORKSPACE_DIRECTORY_NAME, 'mcp.json'),
          'utf-8',
        );
        const { servers } = await host.mcp.loadConfig(jsonText);
        getLogger().info(
          {
            projectPath,
            component: 'pi-dialogue-host',
            mcpServers: servers.map((s) => s.serverId),
          },
          'mcp config loaded into project McpProjectService (not connected; explicit selection required)',
        );
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') {
          getLogger().warn(
            {
              err: err instanceof Error ? err.message : String(err),
              projectPath,
              component: 'pi-dialogue-host',
            },
            'mcp config load failed (host remains usable; config reloads at next host open / explicit loadConfig caller)',
          );
        }
      }
      for (const restorer of enhancedGoalRestorers.values())
        host.ports.registerNativeEnhancedGoalRestorer!(restorer);
      return host;
    });
  })().then(resolveOpening, (error: unknown) => {
    if (
      owner.stage === 'pre-factory' ||
      (!hostReturned && isProvenPreStorageFactoryError(error, preStorageIdentityError))
    ) {
      owner.stage = 'no-owner';
      const key = projectWriteKey(projectPath);
      if (hosts.get(key) === opening) hosts.delete(key);
    }
    // Invoked factories retain the exact rejected opening: no overlapping retry.
    rejectOpening(error);
  });
  void opening.catch(() => {}); // The original caller and owned close still reject.
  return opening;
};

/**
 * M2 接缝 C/D 装配入口：per-project host 的惰性构造/复用（含既有 MCP 配置装载）。
 * 供 nativeDialoguePorts 与 mcpEntryIpc 共用——同一
 * host 实例，无第二执行状态。
 */
export const ensureDialogueHost = ensureHost;

/** Explicit Graph installation on the existing project owner, retained by Main. */
export async function installNativeCharacterGraph(
  input: Omit<CharacterGraphNativeInstallation, 'runtime' | 'actor' | 'context'>,
): Promise<ReturnType<typeof installCharacterGraphNativeHost>> {
  const projectPath = input.capture.projectPath;
  input.capture.signal?.throwIfAborted();
  input.capture.assertCurrent();
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  const opening = ensureHost(projectPath);
  assertHostAdmissionOpen(opening);
  const host = await opening;
  input.capture.signal?.throwIfAborted();
  input.capture.assertCurrent();
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  assertHostAdmissionOpen(opening);
  return host.installCharacterGraph(input);
}

/** Explicit image start only; all other image operations use the held path. */
export async function ensureImageOperationApiForProject(
  caller: ImageOperationCaller,
): Promise<ImageOperationApi> {
  const projectPath = caller.capture.projectPath;
  caller.capture.assertCurrent();
  caller.studio.assertCurrent();
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  const opening = ensureHost(projectPath);
  assertHostAdmissionOpen(opening);
  const host = await opening;
  caller.capture.assertCurrent();
  caller.studio.assertCurrent();
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  assertHostAdmissionOpen(opening);
  return host.ensureImageOperationApi(caller);
}

/** Existing owner only: service installation is in memory, never runtime open/resume. */
export async function heldImageOperationApiForProject(
  caller: ImageOperationCaller,
): Promise<ImageOperationApi> {
  const projectPath = caller.capture.projectPath;
  caller.capture.assertCurrent();
  caller.studio.assertCurrent();
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  const opening = hosts.get(projectWriteKey(projectPath));
  if (opening === undefined) throw new Error('image-operation-held-owner-unavailable');
  assertHostAdmissionOpen(opening);
  const host = await opening;
  caller.capture.assertCurrent();
  caller.studio.assertCurrent();
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  assertHostAdmissionOpen(opening);
  return host.heldImageOperationApi(caller);
}

/** Held read only; no ensure/renew/new native owner on replay or capability reads. */
async function readHeldAtlasFeature<T>(
  ctx: AtlasAgentToolContext,
  read: (host: ClosureDialogueHost) => Promise<T>,
): Promise<T> {
  const projectPath = ctx.projectDir;
  ctx.abort.throwIfAborted();
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  const key = projectWriteKey(projectPath),
    opening = hosts.get(key);
  if (!opening) throw new Error('native-original-request-live-owner-unavailable');
  assertHostAdmissionOpen(opening);
  const host = await opening;
  ctx.abort.throwIfAborted();
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  assertHostAdmissionOpen(opening);
  if (hosts.get(key) !== opening) throw new Error('native-atlas-agent-held-owner-changed');
  return read(host);
}
export function readHeldAtlasToolOperationForProject(ctx: AtlasAgentToolContext) {
  return readHeldAtlasFeature(ctx, (host) => host.readAtlasToolOperation(ctx));
}
export function readHeldAtlasCapabilitiesForProject(ctx: AtlasAgentToolContext) {
  return readHeldAtlasFeature(ctx, (host) => host.readAtlasCapabilities(ctx));
}
/** Atlas receipt lookup only; an absent owner stays absent. */
export async function readHeldAtlasToolChangeForProject(
  ctx: AtlasAgentToolContext,
): Promise<AtlasNativeAgentResult | undefined> {
  const projectPath = ctx.projectDir;
  ctx.abort.throwIfAborted();
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  const key = projectWriteKey(projectPath),
    opening = hosts.get(key);
  if (!opening) throw new Error('native-original-request-live-owner-unavailable');
  assertHostAdmissionOpen(opening);
  const host = await opening;
  ctx.abort.throwIfAborted();
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  assertHostAdmissionOpen(opening);
  if (hosts.get(key) !== opening) throw new Error('native-atlas-agent-held-owner-changed');
  return host.readAtlasToolChange(ctx);
}

/** Main capture only: resolve the already-existing owner; never start a runtime. */
export async function captureNativeOriginalRequestBookendForProject(
  input: NativeOriginalRequestBookendInput,
): Promise<NativeOriginalRequestBookend> {
  guardProjectPath(input.projectPath);
  const opening = hosts.get(projectWriteKey(input.projectPath));
  if (!opening) {
    if (input.toolOccurrence === undefined) return captureNativeOriginalRequestBookend(input);
    throw new Error('native-original-request-live-owner-unavailable');
  }
  const host = await opening;
  guardProjectPath(input.projectPath);
  return host.captureOriginalRequestBookendQueued(input);
}

/** Trusted first-party browser/research owner. Capture during the issuing tool;
 * subsequent UI takeover reads remain bound to the parent, not that tool task. */
export async function captureResearchToolParentForProject(ctx: ToolHandlerContext): Promise<{
  projectId: string;
  projectPath: string;
  parentId: string;
  signal: AbortSignal;
  assertCurrent(): void;
}> {
  ctx.abort.throwIfAborted();
  const reference = ctx.nativeTurnReference;
  if (!reference?.originalRequestId || !reference.toolOccurrence) {
    throw new Error('native-research-tool-parent-required');
  }
  const projectPath = ctx.projectDir,
    key = projectWriteKey(projectPath),
    opening = hosts.get(key);
  if (!opening) throw new Error('native-original-request-live-owner-unavailable');
  guardProjectPath(projectPath);
  const identity = resolveProjectWorkIdentity(projectPath);
  if (!identity.ok) throw new Error('native-research-project-identity-unavailable');
  const assertOwner = () => {
    guardProjectPath(projectPath);
    assertProjectRestoreAdmissionOpen(projectPath);
    assertHostAdmissionOpen(opening);
    if (hosts.get(key) !== opening) throw new Error('native-research-tool-parent-owner-changed');
    const current = resolveProjectWorkIdentity(projectPath);
    if (
      !current.ok ||
      current.identity.registryId !== identity.identity.registryId ||
      current.identity.workId !== identity.identity.workId
    ) {
      throw new Error('native-research-project-identity-changed');
    }
  };
  assertOwner();
  const host = await opening;
  assertOwner();
  const parent = await host.captureOriginalRequestParentQueued({
    projectPath,
    sessionId: reference.sessionId ?? ctx.sessionId,
    originalRequestId: reference.originalRequestId,
    toolOccurrence: reference.toolOccurrence,
  });
  ctx.abort.throwIfAborted();
  const assertCurrent = () => {
    assertOwner();
    parent.assertCurrent();
  };
  assertCurrent();
  return Object.freeze({
    projectId: identity.identity.registryId,
    projectPath,
    parentId: JSON.stringify([parent.original.conversationId, parent.original.originalRequestId]),
    signal: parent.signal,
    assertCurrent,
  });
}

/** Existing durable successful carrier facts only; this read starts no runtime or model. */
export async function readNativeToolImageDeliveryForProject(input: {
  projectPath: string;
  images: import('@closure/shared-contracts').PiNativeToolImageSet;
}): Promise<NativeToolImageDeliveryWitness | undefined> {
  guardProjectPath(input.projectPath);
  assertProjectRestoreAdmissionOpen(input.projectPath);
  return withNativeReadonlySnapshot(input.projectPath, (tx) =>
    readNativeToolImageDeliveryInTx(tx, input),
  );
}

/** Explicit project parse action; state/settings/asset reads never call this. */
export async function ensureDocumentParserOwnerForProject(
  projectPath: string,
  assertAdmission?: () => void,
): Promise<void> {
  return withDocumentParseNativeOwnerOpening(async () => {
    assertAdmission?.();
    guardProjectPath(projectPath);
    const opening = ensureHost(projectPath);
    assertHostAdmissionOpen(opening);
    const host = await opening;
    assertAdmission?.();
    guardProjectPath(projectPath);
    assertHostAdmissionOpen(opening);
    // The host serializes registration before querying restore state, so a
    // second explicit action cannot inspect a partially initialized native DB.
    await host.registerDocumentParser(assertAdmission);
    assertAdmission?.();
  });
}

/** Fresh Main status admission only: keep the original parser owner, never open/register. */
export async function captureProjectDocumentParserStateRead(
  projectPath: string,
  assertAdmission: () => void,
): Promise<(() => void) | undefined> {
  assertAdmission();
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  const opening = hosts.get(projectWriteKey(projectPath));
  if (!opening) return undefined;
  assertHostAdmissionOpen(opening);
  const host = await opening;
  assertAdmission();
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  assertHostAdmissionOpen(opening);
  const assertCurrent = host.admitDocumentParserStateRead(assertAdmission);
  assertAdmission();
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  assertHostAdmissionOpen(opening);
  return assertCurrent;
}

/** Main resource lookup only. Captures the already held pair; never opens an owner. */
export async function getProjectDocumentParseIndexResources(
  namespace: DocumentParseOriginal['namespace'],
): Promise<DocumentParseIndexResources> {
  if (namespace.kind !== 'project') throw new Error('native-document-project-owner-required');
  const projectPath = namespace.projectPath;
  guardProjectPath(projectPath);
  const opening = hosts.get(projectWriteKey(projectPath));
  if (!opening) throw new Error('native-document-owner-unavailable');
  assertHostAdmissionOpen(opening);
  const host = await opening;
  guardProjectPath(projectPath);
  assertHostAdmissionOpen(opening);
  return host.getDocumentParseIndexResources(namespace);
}

/** Main read routing only. An absent project/parser owner stays unavailable. */
export const readProjectDocumentParseIndex: import('../../research/documentParseService').DocumentParseIndexRead =
  async (locator) => {
    if (locator.namespace.kind !== 'project')
      throw new Error('native-document-project-owner-required');
    const projectPath = locator.namespace.projectPath;
    guardProjectPath(projectPath);
    const opening = hosts.get(projectWriteKey(projectPath));
    if (!opening) throw new Error('native-document-owner-unavailable');
    assertHostAdmissionOpen(opening);
    const host = await opening;
    guardProjectPath(projectPath);
    assertHostAdmissionOpen(opening);
    return host.documentParseIndexRead(locator);
  };

/** Explicit main-author bootstrap; business-session validation is owned by its IPC boundary. */
export async function ensureWorkbenchLocalSessionConversation(
  input: import('../../../../../../../packages/shared-contracts/src/contracts/workbench-recall').WorkbenchLocalSessionInput,
  assertCurrent: () => void,
): Promise<
  import('../../../../../../../packages/shared-contracts/src/contracts/workbench-recall').WorkbenchLocalSessionResult
> {
  assertCurrent();
  const host = await ensureHost(input.projectPath);
  assertCurrent();
  return host.ensureLocalSessionConversation(input, () => {
    guardProjectPath(input.projectPath);
    assertProjectRestoreAdmissionOpen(input.projectPath);
    assertCurrent();
  });
}

/** Main-only whole-set recall admission wrapper; guards run before and after ensureHost. */
export async function withCurrentWorkbenchRecallReadSet<T>(
  items: readonly RecallReadSetItem[],
  consume: import('./dialogueHost').SynchronousRecallConsumer<T>,
): Promise<T> {
  if (items.length === 0) throw new Error('recall-collective-read-set-empty');
  const projectPath = items[0].identity.projectPath;
  if (items.some((item) => item.identity.projectPath !== projectPath))
    throw new Error('recall-collective-project-mismatch');
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  const host = await ensureHost(projectPath);
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  return host.withCurrentRecallReadSet(items, consume);
}

/** Main-only collective recall owner derivation wrapper; guards run before and after ensureHost. */
export async function workbenchRecallReadSetOwner(
  basis: import('../../../../../../../packages/shared-contracts/src/contracts/workbench-recall').WorkbenchRecallBasis,
): Promise<import('@closure/shared-contracts').PiNativeOperationRef> {
  guardProjectPath(basis.projectPath);
  assertProjectRestoreAdmissionOpen(basis.projectPath);
  const host = await ensureHost(basis.projectPath);
  guardProjectPath(basis.projectPath);
  assertProjectRestoreAdmissionOpen(basis.projectPath);
  return host.currentRecallReadSetOwner(basis);
}

async function callWorkbenchPort<K extends keyof ClosureDialogueHost['ports']>(
  projectPath: string,
  method: K,
  input: Parameters<NonNullable<ClosureDialogueHost['ports'][K]>>[0],
): Promise<Awaited<ReturnType<NonNullable<ClosureDialogueHost['ports'][K]>>>> {
  const fn = (await ensureHost(projectPath)).ports[method] as
    | ((arg: typeof input) => Promise<unknown>)
    | undefined;
  if (!fn) throw new Error('workbench-native-port-unavailable');
  return fn(input) as never;
}

function readWbPort<K extends keyof ClosureDialogueHost['ports'], F>(
  projectPath: string,
  method: K,
  input: Parameters<NonNullable<ClosureDialogueHost['ports'][K]>>[0],
  fallback: F,
) {
  guardProjectPath(projectPath);
  return isShowcaseSandboxTarget({ projectDir: projectPath })
    ? Promise.resolve(fallback)
    : callWorkbenchPort(projectPath, method, input);
}

/**
 * 注入 agent runtime 的 native dialogue 端口（进程内函数缝）。
 * Normal installation always injects these lazy native ports.
 */
export const nativeDialoguePorts: NativeDialoguePorts &
  Required<Pick<DerivedAxisUsageNativePorts, 'readNativeSourceUpdateAxisCompletions'>> &
  NativeSourceUpdatePublicationPorts &
  import('./dialogueHost/types/publicContracts').NativeWorkbenchModePort = {
  async restoreNativeEnhancedDialogue(input, signal, tools) {
    return (await ensureHost(input.ref.operation.projectPath)).ports.restoreNativeEnhancedDialogue!(
      input,
      signal,
      tools,
    );
  },
  async resolveNativeEnhancedGoals(input) {
    guardProjectPath(input.projectPath);
    assertProjectRestoreAdmissionOpen(input.projectPath);
    const empty =
      'sessionId' in input && input.sessionId === '*'
        ? { status: 'available' as const, goals: [] }
        : { status: 'unavailable' as const, reason: 'mapping-unavailable' as const };
    if (isShowcaseSandboxTarget({ projectDir: input.projectPath })) return empty;
    if (hosts.get(projectWriteKey(input.projectPath)) === undefined) {
      const dbPath = join(
        input.projectPath,
        WORKSPACE_DIRECTORY_NAME,
        'runtime',
        'pi-durable.sqlite',
      );
      assertWithinProject(input.projectPath, dbPath);
      if (!existsSync(dbPath)) return empty;
    }
    return (await ensureHost(input.projectPath)).ports.resolveNativeEnhancedGoals!(input);
  },
  async prepareNativeEnhancedChapter(input) {
    return (await ensureHost(input.operation.projectPath)).ports.prepareNativeEnhancedChapter!(
      input,
    );
  },
  async readNativeEnhancedChapterMaterial(input) {
    return (await ensureHost(input.ref.operation.projectPath)).ports
      .readNativeEnhancedChapterMaterial!(input);
  },
  async qualifyNativeEnhancedChapterCandidate(input) {
    return (await ensureHost(input.ref.operation.projectPath)).ports
      .qualifyNativeEnhancedChapterCandidate!(input);
  },
  async readNativeEnhancedChapterPublication(input) {
    return (await ensureHost(input.ref.operation.projectPath)).ports
      .readNativeEnhancedChapterPublication!(input);
  },
  registerNativeEnhancedGoalRestorer(restorer) {
    const prior = enhancedGoalRestorers.get(restorer.family);
    if (prior && prior !== restorer) throw new Error('native-enhanced-restorer-conflict');
    enhancedGoalRestorers.set(restorer.family, restorer);
    for (const opening of hosts.values())
      void opening.then((host) => host.ports.registerNativeEnhancedGoalRestorer!(restorer));
  },
  async runNativeEnhancedGoal(input, consumer) {
    return (await ensureHost(input.ref.operation.projectPath)).ports.runNativeEnhancedGoal!(
      input,
      consumer,
    );
  },
  async runNativeEnhancedResearchReport(input, runner) {
    return (await ensureHost(input.operation.projectPath)).ports.runNativeEnhancedResearchReport!(
      input,
      runner,
    );
  },
  async restoreNativeEnhancedResearchReport(input, signal, prepareRunner) {
    return (await ensureHost(input.ref.operation.projectPath)).ports
      .restoreNativeEnhancedResearchReport!(input, signal, prepareRunner);
  },
  async runNativeEnhancedDecision(input) {
    return (await ensureHost(input.operation.projectPath)).ports.runNativeEnhancedDecision!(input);
  },
  async readNativeEnhancedGoal(input) {
    guardProjectPath(input.ref.operation.projectPath);
    if (isShowcaseSandboxTarget({ projectDir: input.ref.operation.projectPath })) return undefined;
    return (await ensureHost(input.ref.operation.projectPath)).ports.readNativeEnhancedGoal!(input);
  },
  async listNativeEnhancedGoals(input) {
    guardProjectPath(input.operation.projectPath);
    if (isShowcaseSandboxTarget({ projectDir: input.operation.projectPath })) return [];
    return (await ensureHost(input.operation.projectPath)).ports.listNativeEnhancedGoals!(input);
  },
  async readNativeEnhancedContentRatings(input) {
    guardProjectPath(input.ref.operation.projectPath);
    if (isShowcaseSandboxTarget({ projectDir: input.ref.operation.projectPath })) return [];
    return (await ensureHost(input.ref.operation.projectPath)).ports
      .readNativeEnhancedContentRatings!(input);
  },
  async continueNativeEnhancedGoal(input) {
    return (await ensureHost(input.ref.operation.projectPath)).ports.continueNativeEnhancedGoal!(
      input,
    );
  },
  async cancelNativeEnhancedGoal(input) {
    return (await ensureHost(input.ref.operation.projectPath)).ports.cancelNativeEnhancedGoal!(
      input,
    );
  },
  async captureNativeResearchManifest(input) {
    guardProjectPath(input.operation.projectPath);
    const opening = hosts.get(projectWriteKey(input.operation.projectPath));
    if (!opening) throw new Error('native-research-owner-unavailable');
    assertHostAdmissionOpen(opening);
    const host = await opening;
    assertHostAdmissionOpen(opening);
    if (!host.ports.captureNativeResearchManifest)
      throw new Error('native-research-port-unavailable');
    return host.ports.captureNativeResearchManifest(input);
  },
  async readNativeResearchManifest(locator) {
    guardProjectPath(locator.operation.projectPath);
    const opening = hosts.get(projectWriteKey(locator.operation.projectPath));
    if (!opening) throw new Error('native-research-owner-unavailable');
    assertHostAdmissionOpen(opening);
    const host = await opening;
    assertHostAdmissionOpen(opening);
    if (!host.ports.readNativeResearchManifest) throw new Error('native-research-port-unavailable');
    return host.ports.readNativeResearchManifest(locator);
  },
  async prepareNativeManualChapter(input) {
    guardProjectPath(input.request.projectPath);
    const prior = readNativeManualChapterDetached(
      manualChapterOperation(input.request.projectPath, input.request.actionId),
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
    );
    if (prior) {
      if (nativeSourceHash(prior.request) !== nativeSourceHash(input.request))
        throw new Error('native-manual-chapter-action-conflict');
      return prior;
    }
    assertProjectRestoreAdmissionOpen(input.request.projectPath);
    await captureNativeManualChapterAction(input.request, input.capture);
    const host = await ensureHost(input.request.projectPath);
    if (!host.ports.prepareNativeManualChapter)
      throw new Error('native-manual-chapter-port-unavailable');
    return host.ports.prepareNativeManualChapter(input);
  },
  async readNativeManualChapter(input) {
    const operation = 'author' in input ? input.author.operation : input.operation;
    guardProjectPath(operation.projectPath);
    const result = readNativeManualChapterDetached(
      operation,
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
      'author' in input ? input.author : undefined,
    );
    if (!result) throw new Error('native-manual-chapter-history-unavailable');
    return result;
  },
  async readNativeMentionByteAssembly(input) {
    guardProjectPath(input.operation.projectPath);
    return readNativeMentionByteAssemblyDetached(input, DEFAULT_NATIVE_DIALOGUE_ACTOR);
  },
  async readNativeManualChapterLanding(input) {
    guardProjectPath(input.author.operation.projectPath);
    return readNativeManualChapterLandingDetached(input, DEFAULT_NATIVE_DIALOGUE_ACTOR);
  },
  async readNativeReadContext(input) {
    guardProjectPath(input.projectPath);
    if (isShowcaseSandboxTarget({ projectDir: input.projectPath }))
      return { status: 'unavailable', reason: 'discussion' };
    const host = await ensureHost(input.projectPath);
    if (!host.ports.readNativeReadContext) throw new Error('read-context-port-unavailable');
    return host.ports.readNativeReadContext(input);
  },
  async publishNativeReadContextQuestion(input) {
    const host = await ensureHost(input.operation.projectPath);
    if (!host.ports.publishNativeReadContextQuestion)
      throw new Error('read-context-port-unavailable');
    return host.ports.publishNativeReadContextQuestion(input);
  },
  async observeNativeChapterWorldSource(input) {
    const host = await ensureHost(input.operation.projectPath);
    if (!host.ports.observeNativeChapterWorldSource)
      throw new Error('read-context-observation-unavailable');
    return host.ports.observeNativeChapterWorldSource(input);
  },
  async answerNativeReadContextQuestion(input) {
    const host = await ensureHost(input.projectPath);
    if (!host.ports.answerNativeReadContextQuestion)
      throw new Error('read-context-port-unavailable');
    return host.ports.answerNativeReadContextQuestion(input);
  },
  async publishNativeManualChapterQuestion(input) {
    const host = await ensureHost(input.author.operation.projectPath);
    if (!host.ports.publishNativeManualChapterQuestion)
      throw new Error('native-manual-chapter-port-unavailable');
    return host.ports.publishNativeManualChapterQuestion(input);
  },
  async answerNativeManualChapterQuestion(input) {
    const host = await ensureHost(input.projectPath);
    if (!host.ports.answerNativeManualChapterQuestion)
      throw new Error('native-manual-chapter-port-unavailable');
    return host.ports.answerNativeManualChapterQuestion(input);
  },
  async finishNativeManualChapter(input) {
    const host = await ensureHost(input.author.operation.projectPath);
    if (!host.ports.finishNativeManualChapter)
      throw new Error('native-manual-chapter-port-unavailable');
    return host.ports.finishNativeManualChapter(input);
  },
  async prepareNativeSourceUpdate(input) {
    input = workbenchSourceUpdatePrepareInputSchema.parse(input);
    guardProjectPath(input.projectPath);
    assertProjectRestoreAdmissionOpen(input.projectPath);
    const prepared = readPreparedNativeSourceUpdateDetached(input, DEFAULT_NATIVE_DIALOGUE_ACTOR);
    if (prepared) return prepared;
    await captureNativeSourceUpdateAction(input, () =>
      captureNativeOperationForAuthor({
        projectPath: input.projectPath,
        authorIntake: true,
        roles: {
          'source-update-world': {
            slot: 'extraction',
            permissionMode: 'readonly',
            toolCandidates: [],
            maxRounds: 1,
          },
        },
      }),
    );
    const host = await ensureHost(input.projectPath);
    if (!host.ports.prepareNativeSourceUpdate)
      throw new Error('native-source-update-ports-unavailable');
    return host.ports.prepareNativeSourceUpdate(input);
  },
  async readNativeSourceUpdate(input) {
    guardProjectPath(input.operation.projectPath);
    return readNativeSourceUpdateDetached(input, DEFAULT_NATIVE_DIALOGUE_ACTOR);
  },
  async findNativeSourceUpdates(input) {
    guardProjectPath(input.projectPath);
    return findNativeSourceUpdatesDetached(input, DEFAULT_NATIVE_DIALOGUE_ACTOR);
  },
  async startNativeSourceUpdate(input) {
    const host = await ensureHost(input.operation.projectPath);
    if (!host.ports.startNativeSourceUpdate)
      throw new Error('native-source-update-ports-unavailable');
    return host.ports.startNativeSourceUpdate(input);
  },
  async cancelNativeSourceUpdate(input) {
    const host = await ensureHost(input.operation.projectPath);
    if (!host.ports.cancelNativeSourceUpdate)
      throw new Error('native-source-update-ports-unavailable');
    return host.ports.cancelNativeSourceUpdate(input);
  },
  async reconcileNativeSourceUpdate(input) {
    guardProjectPath(input.operation.projectPath);
    const view = readNativeSourceUpdateDetached(
      { operation: input.operation },
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
    );
    if (view.packetHash !== input.expectedPacketHash)
      throw new Error('native-source-update-packet-conflict');
    return view;
  },
  async readNativeWorkbenchChildRoundAction(input) {
    guardProjectPath(input.projectPath);
    if (isShowcaseSandboxTarget({ projectDir: input.projectPath }))
      return {
        actionId: input.actionId,
        requestId: `workbench-child-round:${input.actionId}`,
        state: 'unknown',
        children: [],
      };
    const host = await ensureHost(input.projectPath);
    if (!host.ports.readNativeWorkbenchChildRoundAction)
      throw new Error('workbench-child-round-port-unavailable');
    return host.ports.readNativeWorkbenchChildRoundAction(input);
  },
  async readNativeWorkbenchChildRoundTarget(input) {
    guardProjectPath(input.projectPath);
    if (isShowcaseSandboxTarget({ projectDir: input.projectPath }))
      throw new Error('workbench-child-round-child-unavailable');
    const host = await ensureHost(input.projectPath);
    if (!host.ports.readNativeWorkbenchChildRoundTarget)
      throw new Error('workbench-child-round-port-unavailable');
    return host.ports.readNativeWorkbenchChildRoundTarget(input);
  },
  async createNativeDiscussionPlan(input) {
    const host = await ensureHost(input.operation.projectPath);
    if (!host.ports.createNativeDiscussionPlan)
      throw new Error('workbench-discussion-port-unavailable');
    return host.ports.createNativeDiscussionPlan(input);
  },
  async readNativeDiscussionPlan(input) {
    guardProjectPath(input.projectPath);
    if (isShowcaseSandboxTarget({ projectDir: input.projectPath }))
      throw new Error('workbench-discussion-owner-unavailable');
    const host = await ensureHost(input.projectPath);
    if (!host.ports.readNativeDiscussionPlan)
      throw new Error('workbench-discussion-port-unavailable');
    return host.ports.readNativeDiscussionPlan(input);
  },
  async answerNativeDiscussionPlan(input) {
    const host = await ensureHost(input.projectPath);
    if (!host.ports.answerNativeDiscussionPlan)
      throw new Error('workbench-discussion-port-unavailable');
    return host.ports.answerNativeDiscussionPlan(input);
  },
  async claimNativeDiscussionMember(input) {
    const host = await ensureHost(input.operation.projectPath);
    if (!host.ports.claimNativeDiscussionMember)
      throw new Error('workbench-discussion-port-unavailable');
    return host.ports.claimNativeDiscussionMember(input);
  },
  prepareNativeWorkbenchEffect: (i) =>
    callWorkbenchPort(i.projectPath, 'prepareNativeWorkbenchEffect', i),
  migrateNativeWorkbenchHistory: (i) =>
    callWorkbenchPort(i.projectPath, 'migrateNativeWorkbenchHistory', i),
  readNativeWorkbenchTaskView: (i) =>
    readWbPort(i.projectPath, 'readNativeWorkbenchTaskView', i, {
      status: 'unavailable' as const,
      reason: 'showcase-sandbox-readonly' as const,
    }),
  readNativeWorkbenchTarget: (i) =>
    readWbPort(i.projectPath, 'readNativeWorkbenchTarget', i, undefined),
  readNativeWorkbenchPolicy: (i) =>
    readWbPort(i.projectPath, 'readNativeWorkbenchPolicy', i, 'discussion' as const),
  readNativeWorkbench: (i) => readWbPort(i.projectPath, 'readNativeWorkbench', i, undefined),
  requestNativeWorkbenchExecution: (i) =>
    callWorkbenchPort(i.projectPath, 'requestNativeWorkbenchExecution', i),
  answerNativeWorkbenchExecution: (i) =>
    callWorkbenchPort(i.projectPath, 'answerNativeWorkbenchExecution', i),
  revokeNativeWorkbenchExecution: (i) =>
    callWorkbenchPort(i.projectPath, 'revokeNativeWorkbenchExecution', i),
  setNativeWorkbenchMode: (i) => callWorkbenchPort(i.projectPath, 'setNativeWorkbenchMode', i),
  archiveNativeWorkbenchLegacyReview: (i) =>
    callWorkbenchPort(i.projectPath, 'archiveNativeWorkbenchLegacyReview', i),
  writeNativeWorkbenchDraft: (i) =>
    callWorkbenchPort(i.projectPath, 'writeNativeWorkbenchDraft', i),
  readNativeWorkbenchCheckpointHistory: (i) =>
    readWbPort(i.projectPath, 'readNativeWorkbenchCheckpointHistory', i, ''),
  readNativeWorkbenchDiscussion: (i) =>
    readWbPort(i.projectPath, 'readNativeWorkbenchDiscussion', i, ''),
  readNativeWorkbenchDraft: (i) =>
    readWbPort(i.projectPath, 'readNativeWorkbenchDraft', i, undefined),
  browseNativeWorkbenchDrafts: (i) =>
    readWbPort(i.projectPath, 'browseNativeWorkbenchDrafts', i, { drafts: [] }),
  discoverNativeWorkbenchDrafts: (i) =>
    readWbPort(i.projectPath, 'discoverNativeWorkbenchDrafts', i, { drafts: [] }),
  async sendNativeWorkbenchMessage(input) {
    return callWorkbenchPort(
      input.target.operation.projectPath,
      'sendNativeWorkbenchMessage',
      input,
    );
  },
  async listNativeWorkbenchMessages(input) {
    guardProjectPath(input.projectPath);
    if (isShowcaseSandboxTarget({ projectDir: input.projectPath })) return { messages: [] };
    return callWorkbenchPort(input.projectPath, 'listNativeWorkbenchMessages', input);
  },
  async readNativeWorkbenchMessage(input) {
    guardProjectPath(input.target.operation.projectPath);
    if (isShowcaseSandboxTarget({ projectDir: input.target.operation.projectPath }))
      throw new Error('workbench-session-not-found');
    return callWorkbenchPort(
      input.target.operation.projectPath,
      'readNativeWorkbenchMessage',
      input,
    );
  },
  async cancelNativeWorkbenchMessage(input) {
    guardProjectPath(input.projectPath);
    assertNotShowcaseSandboxWrite({ projectDir: input.projectPath });
    return callWorkbenchPort(input.projectPath, 'cancelNativeWorkbenchMessage', input);
  },
  async controlNativeWorkbenchTask(input) {
    return callWorkbenchPort(
      input.target.operation.projectPath,
      'controlNativeWorkbenchTask',
      input,
    );
  },
  async assertNativeWorkbenchEffect(input) {
    return callWorkbenchPort(input.projectPath, 'assertNativeWorkbenchEffect', input);
  },

  async qualifyNativeAuthorProfileTool(input) {
    assertNativeHostAdmissionOpen();
    const opening = hosts.get(projectWriteKey(input.projectPath));
    if (!opening) throw new Error('native-profile-current-host-unavailable');
    assertHostAdmissionOpen(opening);
    const host = await opening;
    assertHostAdmissionOpen(opening);
    if (!host.ports.qualifyNativeAuthorProfileTool)
      throw new Error('native-profile-qualification-unavailable');
    return host.ports.qualifyNativeAuthorProfileTool(input);
  },
  captureNativeAuthorOperation(input) {
    return captureNativeAuthorOperationForAuthor(input);
  },
  async runNativeOperationTool(input, execute) {
    assertNativeHostAdmissionOpen();
    const opening =
      input.role === 'author-profile-auto'
        ? hosts.get(projectWriteKey(input.operation.projectPath))
        : ensureHost(input.operation.projectPath);
    if (!opening) throw new Error('native-profile-current-host-unavailable');
    assertHostAdmissionOpen(opening);
    const host = await opening;
    assertHostAdmissionOpen(opening);
    if (host.ports.runNativeOperationTool === undefined)
      throw new Error('native-operation-tool-unavailable');
    return host.ports.runNativeOperationTool(input, (occurrence) => {
      if (input.role !== 'author-profile-auto' && input.toolId === 'read_chapters') {
        return withDelegatedReadChaptersOccurrence(occurrence, input.params, () =>
          execute(occurrence),
        );
      }
      return execute(occurrence);
    });
  },
  async readNativeOperationSourceReceipts(input) {
    const host = await ensureHost(input.operation.projectPath);
    if (host.ports.readNativeOperationSourceReceipts === undefined)
      throw new Error('native-operation-source-receipts-unavailable');
    return host.ports.readNativeOperationSourceReceipts(input);
  },
  async readNativeOperationSourceRevisions(input) {
    const host = await ensureHost(input.operation.projectPath);
    if (host.ports.readNativeOperationSourceRevisions === undefined)
      throw new Error('native-operation-source-revisions-unavailable');
    return host.ports.readNativeOperationSourceRevisions(input);
  },
  async readNativeOperationRoleToolCandidates(input) {
    const host = await ensureHost(input.operation.projectPath);
    if (host.ports.readNativeOperationRoleToolCandidates === undefined)
      throw new Error('native-child-role-candidates-unavailable');
    return host.ports.readNativeOperationRoleToolCandidates(input);
  },
  async readNativeOperationRoleModel(input) {
    const host = await ensureHost(input.operation.projectPath);
    if (host.ports.readNativeOperationRoleModel === undefined)
      throw new Error('native-child-role-model-unavailable');
    return host.ports.readNativeOperationRoleModel(input);
  },
  async readNativeOperationAssistantText(input) {
    const host = await ensureHost(input.operation.projectPath);
    if (host.ports.readNativeOperationAssistantText === undefined)
      throw new Error('native-operation-assistant-reader-unavailable');
    return host.ports.readNativeOperationAssistantText(input);
  },
  async readNativeOperationUsage(input) {
    guardProjectPath(input.operation.projectPath);
    const detached = await readNativeSourceUpdateOperationUsageDetached(
      input,
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
    );
    if (detached.kind === 'source-update') return detached.usage;
    const host = await ensureHost(input.operation.projectPath);
    if (host.ports.readNativeOperationUsage === undefined)
      throw new Error('native-operation-usage-unavailable');
    return host.ports.readNativeOperationUsage(input);
  },
  async readNativeSourceUpdatePublication(input, captureFinalRead) {
    guardProjectPath(input.operation.projectPath);
    const opening = hosts.get(projectWriteKey(input.operation.projectPath));
    if (!opening) throw new Error('native-publication-read-live-owner-required');
    assertHostAdmissionOpen(opening);
    const host = await opening;
    assertHostAdmissionOpen(opening);
    return host.ports.readNativeSourceUpdatePublication(input, captureFinalRead);
  },
  async readNativeSourceUpdateAxisCompletions(input, captureFinalRead) {
    guardProjectPath(input.operation.projectPath);
    return readNativeSourceUpdateAxisCompletionsDetached(
      input,
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
      captureFinalRead,
    );
  },
  async readNativeOperationFamilyUsage(input) {
    const host = await ensureHost(input.projectPath);
    if (host.ports.readNativeOperationFamilyUsage === undefined)
      throw new Error('native-operation-usage-unavailable');
    return host.ports.readNativeOperationFamilyUsage(input);
  },
  async runNativeOperationRoot(input) {
    input = {
      ...input,
      userContent: structuredClone(input.userContent),
      history: input.history === undefined ? undefined : structuredClone(input.history),
      sourceRevisions:
        input.sourceRevisions === undefined ? undefined : { ...input.sourceRevisions },
    };
    const host = await ensureHost(input.projectPath);
    if (host.ports.runNativeOperationRoot === undefined)
      throw new Error('native-operation-unavailable');
    return host.ports.runNativeOperationRoot(input);
  },
  async runNativeOperationOneShot(input) {
    input = {
      ...input,
      operation: Object.freeze({ ...input.operation }),
      userContent: structuredClone(input.userContent),
      history: input.history === undefined ? undefined : structuredClone(input.history),
    };
    const host = await ensureHost(input.operation.projectPath);
    if (host.ports.runNativeOperationOneShot === undefined)
      throw new Error('native-operation-unavailable');
    return host.ports.runNativeOperationOneShot(input);
  },
  async readNativeOperation(input) {
    const host = await ensureHost(input.projectPath);
    if (host.ports.readNativeOperation === undefined)
      throw new Error('native-operation-unavailable');
    return host.ports.readNativeOperation(input);
  },
  async persistNativeChapterCheckpoint(input) {
    const host = await ensureHost(input.projectPath);
    if (!host.ports.persistNativeChapterCheckpoint)
      throw new Error('native-chapter-checkpoint-ports-unavailable');
    return host.ports.persistNativeChapterCheckpoint(input);
  },
  async readNativeChapterCheckpoint(input) {
    const host = await ensureHost(input.projectPath);
    if (!host.ports.readNativeChapterCheckpoint)
      throw new Error('native-chapter-checkpoint-ports-unavailable');
    return host.ports.readNativeChapterCheckpoint(input);
  },
  async consumeNativeChapterCheckpoint(input) {
    const host = await ensureHost(input.checkpoint.projectPath);
    if (!host.ports.consumeNativeChapterCheckpoint)
      throw new Error('native-chapter-checkpoint-ports-unavailable');
    return host.ports.consumeNativeChapterCheckpoint(input);
  },
  async cancelNativeOperation(input) {
    const host = await ensureHost(input.operation.projectPath);
    if (host.ports.cancelNativeOperation === undefined)
      throw new Error('native-operation-unavailable');
    return host.ports.cancelNativeOperation(input);
  },
  async runNativePreparationOneShot(input) {
    input = {
      ...input,
      witness: Object.freeze({ ...input.witness }),
      userContent: structuredClone(input.userContent),
    };
    const host = await ensureHost(input.projectPath);
    if (host.ports.runNativePreparationOneShot === undefined)
      throw new Error('native-preparation-unavailable');
    return host.ports.runNativePreparationOneShot(input);
  },
  async runNativeVisionOneShot(input) {
    const host = await ensureHost(input.projectPath);
    if (host.ports.runNativeVisionOneShot === undefined)
      throw new Error('native-vision-unavailable');
    return host.ports.runNativeVisionOneShot(input);
  },
  async readNativeSessionHistory(input) {
    guardProjectPath(input.projectPath);
    if (isShowcaseSandboxTarget({ projectDir: input.projectPath }))
      return { status: 'error', error: 'native-session-missing' };
    const host = await ensureHost(input.projectPath);
    if (host.ports.readNativeSessionHistory === undefined)
      return { status: 'error', error: 'native-session-history-unavailable' };
    return host.ports.readNativeSessionHistory(input);
  },
  async forkNativeSession(input) {
    const host = await ensureHost(input.projectPath);
    if (host.ports.forkNativeSession === undefined)
      return { status: 'error', error: 'native-session-fork-unavailable' };
    return host.ports.forkNativeSession(input);
  },
  async runNativeSessionCompaction(input) {
    const host = await ensureHost(input.projectPath);
    if (host.ports.runNativeSessionCompaction === undefined)
      return { status: 'error', error: 'native-session-compaction-unavailable' };
    return host.ports.runNativeSessionCompaction(input);
  },
  async runNativeTurn(input, executeTool) {
    if (input.operationCapture === undefined) captureNativeVisionIntake(input);
    const host = await ensureHost(input.projectPath);
    return host.ports.runNativeTurn(input, executeTool);
  },
  async proposeNativeAtlasSync(input) {
    return (
      await heldAtlasSyncHost(input.operation.projectPath, input.signal)
    ).ports.proposeNativeAtlasSync(input);
  },
  async prepareNativeAtlasSyncReviewChild(input) {
    return (
      await heldAtlasSyncHost(input.operation.projectPath, input.signal)
    ).ports.prepareNativeAtlasSyncReviewChild(input);
  },
  async completeNativeAtlasSyncReview(input) {
    return (
      await heldAtlasSyncHost(input.operation.projectPath, input.signal)
    ).ports.completeNativeAtlasSyncReview(input);
  },
  async readNativeAtlasSyncReview(input) {
    return (
      await heldAtlasSyncHost(input.child.operation.projectPath, input.signal)
    ).ports.readNativeAtlasSyncReview(input);
  },
  async applyNativeAtlasSync(input) {
    return (
      await heldAtlasSyncHost(input.operation.projectPath, input.signal)
    ).ports.applyNativeAtlasSync(input);
  },
  async runNativeChild(input, executeTool) {
    if (input.operation === undefined && input.origin === undefined)
      captureNativeVisionIntake(input);
    const host =
      input.atlasSyncReview !== undefined || input.role === 'atlas-sync-review-agent'
        ? await heldAtlasSyncHost(input.projectPath, input.abort)
        : await ensureHost(input.projectPath);
    const isChapterChainChild = input.operation?.source === 'chapter-chain';
    const sanitizedInput = isChapterChainChild
      ? {
          ...input,
          tools: input.tools.filter((tool) => !DEEP_INQUIRY_TOOL_SET.has(tool.id)),
          ...(input.toolCandidates !== undefined
            ? {
                toolCandidates: input.toolCandidates.filter(
                  (tool) => !DEEP_INQUIRY_TOOL_SET.has(tool.id),
                ),
              }
            : {}),
        }
      : input;
    return host.ports.runNativeChild(sanitizedInput, async (call) => {
      if (isChapterChainChild && DEEP_INQUIRY_TOOL_SET.has(call.toolName)) {
        throw new Error('deep-inquiry-tools-forbidden-in-chapter-chain');
      }
      return executeTool(call);
    });
  },
  async runNativeCard(input, executeTool) {
    const host = await ensureHost(input.projectPath);
    return host.ports.runNativeCard(input, executeTool);
  },
  async sealCardRun(projectPath, runId, sealed) {
    const host = await ensureHost(projectPath);
    return host.ports.sealCardRun(projectPath, runId, sealed);
  },
  async cancelCardRuns(input) {
    const host = await ensureHost(input.projectPath);
    return host.ports.cancelCardRuns(input);
  },
  async recordExternalTurn(input) {
    const host = await ensureHost(input.projectPath);
    return host.ports.recordExternalTurn(input);
  },
  async supportsNativeModel(ref) {
    const resolved = resolveModel(ref ?? { keyId: 'default', modelId: 'default' });
    if (resolved.protocol === 'openai-chatgpt') {
      return resolved.baseUrl === '' && resolved.apiKey === '';
    }
    return (
      resolved.protocol === 'openai-compatible' ||
      resolved.protocol === 'anthropic-compatible' ||
      isGoogleNativeModel(resolved)
    );
  },
  async supportsExternalModel(ref) {
    const resolved = resolveModel(ref ?? { keyId: 'default', modelId: 'default' });
    if (!isCliProtocol(resolved.protocol)) return false;
    const adapter = getCliProviderAdapter(resolved.protocol);
    if (!adapter) return false;
    const { capabilities } = await qualifyCliExecution(adapter, resolved, undefined, undefined, {
      captureArtifacts: false,
    });
    return capabilities.text && capabilities.toolIsolation === 'verified';
  },
  // No-I/O native default query; project authority is checked when the host is used.
  async isProjectNativeActive(projectPath: string): Promise<boolean> {
    return isProjectNativeActive(projectPath);
  },
  async runNativeOneShot(input) {
    assertNativeHostAdmissionOpen();
    assertProjectRestoreAdmissionOpen(input.projectPath);
    captureNativeVisionIntake(input);
    const host = await ensureHost(input.projectPath);
    return host.ports.runNativeOneShot(input);
  },
  // Public cancel/revoke port for active runs; retains held budget records.
  async cancelNativeRun(input) {
    const host = await ensureHost(input.projectPath);
    return host.ports.cancelNativeRun(input);
  },
  async dispatchDeepCardBoard(input) {
    guardProjectPath(input.projectPath);
    assertProjectRestoreAdmissionOpen(input.projectPath);
    const { dispatchParallelCardBoard } = await import('../deepInquiry/sisterNetwork');
    return dispatchParallelCardBoard(input);
  },
  async consultCompletedCard(input) {
    guardProjectPath(input.projectPath);
    assertProjectRestoreAdmissionOpen(input.projectPath);
    const { consultCompletedSisterCard } = await import('../deepInquiry/sisterNetwork');
    return consultCompletedSisterCard(input);
  },
};

/** Sync project seal already owns admission before this resource is attached. */
export function sealNativeDialogueForRestore(owner: NativeRestoreWriteOwner): void {
  const key = projectWriteKey(owner.projectPath),
    opening = hosts.get(key);
  let closed = false;
  owner.attach('native', {
    assertSealed() {
      if (!closed && hosts.get(key) !== opening) throw new Error('native-restore-host-replaced');
    },
    async drain() {
      if (opening) {
        const host = await opening;
        await host.drainForRestore(owner);
        await host.close();
      }
      const zombieDrain = pendingZombieDrains.get(key);
      if (zombieDrain !== undefined) await zombieDrain;
      assertNativeRestoreStoreQuiescent(owner.projectPath);
      if (hosts.get(key) === opening) hosts.delete(key);
      closed = true;
    },
    release() {
      if (!closed) throw new Error('native-restore-not-closed');
    },
  });
}

/** Successful manual Git restore only. Never opens Harness or replays native work. */
export async function invalidateNativeWorkbenchAfterRestore(projectPath: string): Promise<number> {
  guardProjectPath(projectPath);
  const opening = hosts.get(projectWriteKey(projectPath));
  return opening
    ? (await opening).invalidateForSourceRestore()
    : invalidateDormantWorkbenchRestoreOwners(projectPath);
}

/** Project unwatch retains ownership until the actual close settles. */
export function closeDialogueHostsForProject(projectPath: string): Promise<void> {
  try {
    closeDeepInquiryStore(projectPath);
  } catch {
    /* best-effort */
  }
  const key = projectWriteKey(projectPath);
  const opening = hosts.get(key);
  if (opening === undefined) {
    const zombieDrain = pendingZombieDrains.get(key);
    return zombieDrain === undefined
      ? Promise.resolve()
      : zombieDrain.then(
          () => {},
          () => {},
        );
  }
  const actualClose = closeOwnedHost(opening);
  let publicClose = unwatchCloses.get(actualClose);
  if (publicClose === undefined) {
    // Preserve public best-effort unwatch, not a physical-completion proof. The
    // original rejected close remains retained for the mandatory overall quit.
    publicClose = actualClose.then(
      () => {},
      () => {},
    );
    unwatchCloses.set(actualClose, publicClose);
  }
  return publicClose;
}

/** Stop admission synchronously and join every captured physical close once. */
export function closeAllDialogueHosts(): Promise<void> {
  if (quitClose !== undefined) return quitClose;
  nativeHostAdmissionClosed = true;
  try {
    closeAllDeepInquiryStores();
  } catch {
    /* best-effort */
  }
  // Capture now: an opening rejection/unwatch completion may remove a map entry
  // before the async drain starts. Neither may change this quit's owned cohort.
  const alreadyClosing = [...retainedCloses];
  const ownedCloses = [...hosts.values()].map(closeOwnedHost);
  quitClose = Promise.resolve().then(async () => {
    const pending = new Set([...alreadyClosing, ...ownedCloses]);
    const settled = await Promise.allSettled(pending);
    const errors = settled.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (errors.length) throw new AggregateError(errors, 'native-dialogue-host-shutdown-failed');
  });
  return quitClose;
}

export async function heldAtlasSyncHost(
  projectPath: string,
  signal: AbortSignal,
): Promise<ClosureDialogueHost> {
  signal.throwIfAborted();
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  const opening = hosts.get(projectWriteKey(projectPath));
  if (!opening) throw new Error('native-atlas-sync-held-owner-unavailable');
  assertHostAdmissionOpen(opening);
  const host = await opening;
  signal.throwIfAborted();
  guardProjectPath(projectPath);
  assertProjectRestoreAdmissionOpen(projectPath);
  assertHostAdmissionOpen(opening);
  return host;
}
registerNativeDialoguePorts({
  readNativeDialoguePorts: () => nativeDialoguePorts,
  captureNativeOriginalRequestBookendForProject:
    captureNativeOriginalRequestBookendForProject as never,
  captureResearchToolParentForProject: captureResearchToolParentForProject as never,
  readNativeToolImageDeliveryForProject: readNativeToolImageDeliveryForProject as never,
  readNativeSourceUpdateOperationUsageDetached:
    readNativeSourceUpdateOperationUsageDetached as never,
  readNativeSourceUpdateAxisCompletionsDetached:
    readNativeSourceUpdateAxisCompletionsDetached as never,
  readNativeOperationSourceRevisions:
    nativeDialoguePorts.readNativeOperationSourceRevisions as never,
  readNativeChapterCheckpoint: nativeDialoguePorts.readNativeChapterCheckpoint as never,
});
