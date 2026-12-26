import { randomUUID } from 'node:crypto';
import {
  tavernCompileMatrixRequestSchema,
  tavernMutateAssetRequestSchema,
  tavernQueryRequestSchema,
  tavernResolveAllowlistRequestSchema,
  tavernSandboxPanelRequestSchema,
  tavernSaveBindingRequestSchema,
  tavernTriggerButtonRequestSchema,
  type TavernCompatPushEvent,
  type TavernCompileMatrixRequest,
  type TavernCompileMatrixResult,
  type TavernMutateAssetRequest,
  type TavernMutateAssetResult,
  type TavernQueryRequest,
  type TavernQueryResult,
  type TavernResolveAllowlistRequest,
  type TavernResolveAllowlistResult,
  type TavernSandboxPanelRequest,
  type TavernSandboxPanelResult,
  type TavernSaveBindingRequest,
  type TavernSaveBindingResult,
  type TavernTriggerButtonRequest,
  type TavernTriggerButtonResult,
} from '@closure/shared-contracts';
import type {
  TavernDecisionRunner,
  TavernPromptNovelizeTextFn,
} from '@closure/creative-domains/runtime/tavernCompat/compiler';
import {
  createDefaultTavernDecisionRunner,
  createDefaultTavernNovelizeTextRunner,
} from '@closure/creative-domains/runtime/tavernCompat/store/novelizerModelBridge';
import {
  TavernDomainAllowlistGuard,
  TavernSandboxManager,
} from '@closure/creative-domains/runtime/tavernCompat/sandbox';
import {
  applySandboxedStorageMutation,
  createTavernSmartCompileScheduler,
  deriveSafeTavernProjectId,
  getDefaultDiagnosticRingBuffer,
  getDefaultTavernAssetStore,
  type TavernAssetStore,
  type TavernDiagnosticRingBuffer,
  type WriteProjectTavernBindingOptions,
} from '@closure/creative-domains/runtime/tavernCompat/store';
import { setBackgroundSmartCompileHook } from '@closure/creative-domains/runtime/tavernCompat/carrier';
import {
  executeTavernMutateAsset,
  parseStSlashActions,
  persistSandboxPresetOverrides,
  type ParsedTavernSlashAction,
} from '@closure/creative-domains/runtime/tavernCompat/store/ipcAssetMutator';
import {
  executeTavernCompileMatrix,
  executeTavernQuery,
  executeTavernResolveAllowlist,
  executeTavernSandboxPanel,
  executeTavernSaveBinding,
  executeTavernTriggerButton,
} from '@closure/creative-domains/runtime/tavernCompat/store/ipcQueryAndAllowlist';
import {
  broadcastTavernEventToWindows,
  createSandboxManagerAdapter,
  errMsg,
  overlayMatrixUserOverrides,
  resolveDefaultHostWindow,
  safeCall,
  scalePanelBoundsByZoom,
  type TavernSandboxController,
  type TavernSandboxPanelCallInput,
  type TavernTriggerButtonCallInput,
} from '@closure/creative-domains/runtime/tavernCompat/store/runtimeSupport';
import {
  createDomainActionRegistrar,
  type DefineDomainActionOptions,
  type DomainActionRegistrar,
} from '../security/domainAction';
import { getLogger } from '@closure/shell-core/logger';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';

export {
  overlayMatrixUserOverrides,
  scalePanelBoundsByZoom,
  type TavernSandboxController,
  type TavernSandboxPanelCallInput,
  type TavernTriggerButtonCallInput,
};

const DEFAULT_CLOSURE_PROMPT_VERSION = 'closure-prompts-v1';

export interface TavernSlashCommandDispatch {
  readonly projectId: string;
  readonly scriptId: string;
  readonly rawCommand: string;
  readonly actions: readonly ParsedTavernSlashAction[];
}

export interface TavernCompatIpcDeps {
  readonly assetStore?: TavernAssetStore;
  readonly diagnostics?: TavernDiagnosticRingBuffer;
  readonly allowlistGuard?: TavernDomainAllowlistGuard;
  readonly sandboxController?: TavernSandboxController;
  readonly sandboxManager?: TavernSandboxManager;
  readonly getDecisionRunner?: () => TavernDecisionRunner | undefined;
  readonly novelizeText?: TavernPromptNovelizeTextFn;
  readonly pushEvent?: (event: TavernCompatPushEvent) => void;
  readonly onSlashCommand?: (dispatch: TavernSlashCommandDispatch) => void;
  readonly closurePromptVersion?: string;
  readonly ipc?: DefineDomainActionOptions['ipc'];
  readonly withLock?: WriteProjectTavernBindingOptions['withLock'];
  readonly registerLifecycleHook?: boolean;
}

export interface TavernCompatRuntimeHandle {
  readonly channels: readonly string[];
  readonly allowlistGuard: TavernDomainAllowlistGuard;
  readonly sandboxManager: TavernSandboxManager | null;
  readonly pushEvent: (event: TavernCompatPushEvent) => void;
  teardownProject(projectPath: string, explicitProjectId?: string): Promise<void>;
  onActiveProjectChanged(nextProjectPath: string | null, explicitProjectId?: string): Promise<void>;
  shutdown(): Promise<void>;
  dispose(): void;
}

const activeRuntimeState = {
  handle: null as TavernCompatRuntimeHandle | null,
  defaultSandboxControllerOverride: null as TavernSandboxController | null,
};

export function setDefaultTavernSandboxController(
  controller: TavernSandboxController | null,
): void {
  activeRuntimeState.defaultSandboxControllerOverride = controller;
}
export const getActiveTavernCompatRuntime = (): TavernCompatRuntimeHandle | null =>
  activeRuntimeState.handle;
export async function shutdownTavernCompatRuntime(): Promise<void> {
  const handle = activeRuntimeState.handle;
  activeRuntimeState.handle = null;
  if (handle) await handle.shutdown();
}
export async function teardownTavernCompatForProject(
  projectPath: string,
  explicitProjectId?: string,
): Promise<void> {
  if (activeRuntimeState.handle)
    await activeRuntimeState.handle.teardownProject(projectPath, explicitProjectId);
}
export async function notifyTavernActiveProjectChanged(
  nextProjectPath: string | null,
  explicitProjectId?: string,
): Promise<void> {
  if (activeRuntimeState.handle)
    await activeRuntimeState.handle.onActiveProjectChanged(nextProjectPath, explicitProjectId);
}

/**
 * Registers all 7 guarded `invoke` channels + 1 `event` broadcaster (`tavern-compat:*`)
 * via `defineDomainAction` 6-gate middleware (`redactDto: true`, `00000` showcase hard-denied).
 */
export function registerTavernCompatIpc(deps: TavernCompatIpcDeps = {}): TavernCompatRuntimeHandle {
  const store = deps.assetStore ?? getDefaultTavernAssetStore();
  const diagnostics = deps.diagnostics ?? getDefaultDiagnosticRingBuffer();
  const closurePromptVersion = deps.closurePromptVersion ?? DEFAULT_CLOSURE_PROMPT_VERSION;
  const pushEvent = deps.pushEvent ?? broadcastTavernEventToWindows;
  const getDecisionRunner = deps.getDecisionRunner ?? createDefaultTavernDecisionRunner;
  const novelizeText = deps.novelizeText ?? createDefaultTavernNovelizeTextRunner();
  const smartScheduler = createTavernSmartCompileScheduler({
    store,
    diagnostics,
    closurePromptVersion,
    getDecisionRunner,
    pushEvent,
  });
  setBackgroundSmartCompileHook((req) => {
    smartScheduler.schedule({ presetId: req.presetId, projectPath: req.projectPath });
  });

  const allowlistGuard =
    deps.allowlistGuard ??
    new TavernDomainAllowlistGuard({
      initialEntries: store.listDomainAllowlist(),
      onPendingApproval: (p) =>
        pushEvent({
          type: 'allowlist_request',
          requestId: p.requestId,
          projectId: p.projectId,
          scriptId: p.scriptId,
          scriptName: p.scriptName,
          hostname: p.hostname,
          path: p.path,
          method: p.method,
        }),
      onAuditBlocked: (a) => {
        const entry = diagnostics.push({
          id: `diag_${randomUUID()}`,
          timestamp: new Date().toISOString(),
          projectId: a.projectId,
          level: 'warn',
          stage: 'allowlist',
          message: `[${a.code}] ${a.reason}`,
          blockedHostname: a.hostname || undefined,
        });
        pushEvent({ type: 'diagnostic', entry });
      },
    });

  const managedSandbox = deps.sandboxController
    ? null
    : (deps.sandboxManager ??
      new TavernSandboxManager({
        allowlistGuard,
        hostWindowProvider: resolveDefaultHostWindow,
        onPushEvent: pushEvent,
        onStorageMutated: (ev) => {
          applySandboxedStorageMutation(store, ev, (err) => {
            safeCall(() =>
              getLogger().warn(
                { err: errMsg(err), scriptId: ev.scriptId },
                'tavern-compat sandbox storage mutation rejected',
              ),
            );
          });
        },
        onSlashCommand: (ev) => {
          const actions = parseStSlashActions(ev.command);
          const entry = diagnostics.push({
            id: `diag_${randomUUID()}`,
            timestamp: new Date().toISOString(),
            projectId: ev.projectId,
            level: 'info',
            stage: 'l2_shim',
            message: `Dispatched slash command from "${ev.scriptId}": ${actions.map((a) => `/${a.type}`).join(' | ')}`,
          });
          pushEvent({ type: 'diagnostic', entry });
          deps.onSlashCommand?.({
            projectId: ev.projectId,
            scriptId: ev.scriptId,
            rawCommand: ev.command,
            actions,
          });
        },
        onPresetOverride: (ev) => {
          void persistSandboxPresetOverrides(ev, store, deps.withLock).catch((err) =>
            safeCall(() =>
              getLogger().warn(
                { err: errMsg(err), scriptId: ev.scriptId },
                'tavern-compat preset override failed',
              ),
            ),
          );
        },
      }));

  const defaultAdapter = managedSandbox ? createSandboxManagerAdapter(managedSandbox, store) : null;
  const getSandboxController = (): TavernSandboxController | null =>
    deps.sandboxController ?? activeRuntimeState.defaultSandboxControllerOverride ?? defaultAdapter;

  const registrar: DomainActionRegistrar = createDomainActionRegistrar({
    frame: 'main',
    redactDto: true,
    ...(deps.ipc ? { ipc: deps.ipc } : {}),
  });

  // 1. tavern-compat:query (read, allow-global-in-sandbox)
  registrar.action<[TavernQueryRequest], TavernQueryResult>({
    channel: 'tavern-compat:query',
    schema: tavernQueryRequestSchema,
    auth: 'optional-project-bound',
    sandboxWrite: 'allow',
    pathScope: (_e, req) =>
      req && 'projectPath' in req && typeof req.projectPath === 'string' && req.projectPath.trim()
        ? 'read'
        : 'none',
    handler: (ctx, req): TavernQueryResult =>
      executeTavernQuery(
        {
          store,
          diagnostics,
          closurePromptVersion,
          getSandboxController,
          getDecisionRunner,
          smartScheduler,
          isShowcaseSandbox: ctx.isShowcaseSandbox,
        },
        req,
      ),
  });

  // 2. tavern-compat:mutate-asset (write, deny-showcase-write / billing + project-bound for preview_novelize_prompt)
  registrar.action<[TavernMutateAssetRequest], TavernMutateAssetResult>({
    channel: 'tavern-compat:mutate-asset',
    schema: tavernMutateAssetRequestSchema,
    auth: 'optional-project-bound',
    sandboxWrite: (req) =>
      req?.action === 'preview_novelize_prompt' && !req.preferLocalOnly ? 'billing' : 'write',
    pathScope: (_e, req) =>
      req?.action === 'apply_smart_recommendations' && req.projectPath.trim()
        ? 'write'
        : req?.action === 'preview_novelize_prompt' && req.projectPath.trim()
          ? 'read'
          : 'none',
    dualTrack: (_e, _p, req) =>
      req?.action === 'preview_novelize_prompt' || req?.action === 'apply_smart_recommendations'
        ? 'resolve'
        : false,
    handler: (ctx, req) =>
      executeTavernMutateAsset(store, req, {
        getDecisionRunner,
        novelizeText,
        smartScheduler,
        isShowcaseSandbox: ctx.isShowcaseSandbox,
        allowAdult: ctx.allowAdult,
        ratingTrack: ctx.ratingTrack?.track,
        withLock: deps.withLock,
      }),
  });

  // 3. tavern-compat:save-binding (write, deny-showcase-write; supports scope='global' | 'project')
  registrar.action<[TavernSaveBindingRequest], TavernSaveBindingResult>({
    channel: 'tavern-compat:save-binding',
    schema: tavernSaveBindingRequestSchema,
    auth: 'optional-project-bound',
    sandboxWrite: 'write',
    pathScope: (_e, req) => (req?.scope === 'global' ? 'none' : 'write'),
    dualTrack: (_e, _p, req) => (req?.scope === 'global' ? false : 'resolve'),
    handler: (ctx, req): Promise<TavernSaveBindingResult> =>
      executeTavernSaveBinding(
        {
          store,
          allowlistGuard,
          getSandboxController,
          withLock: deps.withLock,
          closurePromptVersion,
          smartScheduler,
          allowAdult: ctx.allowAdult,
          ratingTrack: ctx.ratingTrack?.track,
        },
        req,
      ),
  });

  // 4. tavern-compat:compile-matrix (read, deny-showcase-write; optional projectPath for global mode)
  registrar.action<[TavernCompileMatrixRequest], TavernCompileMatrixResult>({
    channel: 'tavern-compat:compile-matrix',
    schema: tavernCompileMatrixRequestSchema,
    auth: 'optional-project-bound',
    sandboxWrite: 'write',
    pathScope: (_e, req) =>
      req && typeof req.projectPath === 'string' && req.projectPath.trim() ? 'read' : 'none',
    handler: (_ctx, req): Promise<TavernCompileMatrixResult> =>
      executeTavernCompileMatrix(
        { store, diagnostics, closurePromptVersion, getDecisionRunner, smartScheduler, pushEvent },
        req,
      ),
  });

  // 5. tavern-compat:sandbox-panel (privileged, deny-showcase-write, dual-track enforced)
  registrar.action<[TavernSandboxPanelRequest], TavernSandboxPanelResult>({
    channel: 'tavern-compat:sandbox-panel',
    schema: tavernSandboxPanelRequestSchema,
    auth: 'project-bound',
    sandboxWrite: 'write',
    pathScope: 'read',
    dualTrack: 'resolve',
    handler: (ctx, req): Promise<TavernSandboxPanelResult> =>
      executeTavernSandboxPanel(
        { store, getSandboxController, event: ctx.event, allowAdult: ctx.allowAdult },
        req,
      ),
  });

  // 6. tavern-compat:trigger-button (write, deny-showcase-write, dual-track enforced)
  registrar.action<[TavernTriggerButtonRequest], TavernTriggerButtonResult>({
    channel: 'tavern-compat:trigger-button',
    schema: tavernTriggerButtonRequestSchema,
    auth: 'project-bound',
    sandboxWrite: 'write',
    pathScope: 'read',
    dualTrack: 'resolve',
    handler: (ctx, req): Promise<TavernTriggerButtonResult> =>
      executeTavernTriggerButton({ store, getSandboxController, allowAdult: ctx.allowAdult }, req),
  });

  // 7. tavern-compat:resolve-allowlist (privileged, deny-showcase-write)
  registrar.action<[TavernResolveAllowlistRequest], TavernResolveAllowlistResult>({
    channel: 'tavern-compat:resolve-allowlist',
    schema: tavernResolveAllowlistRequestSchema,
    auth: 'optional-project-bound',
    sandboxWrite: 'write',
    pathScope: (_e, req) =>
      req && typeof req.projectPath === 'string' && req.projectPath.trim() ? 'read' : 'none',
    handler: (_ctx, req): TavernResolveAllowlistResult =>
      executeTavernResolveAllowlist({ store, allowlistGuard }, req),
  });

  let disposed = false;
  let unregisterLifecycleHook: (() => void) | undefined;
  if (deps.registerLifecycleHook !== false) {
    void import('./projectLifecycle')
      .then((mod) => {
        if (!disposed && typeof mod.registerProjectLifecycleTeardownHook === 'function') {
          unregisterLifecycleHook = mod.registerProjectLifecycleTeardownHook((projectPath) =>
            handle.teardownProject(projectPath),
          );
        }
      })
      .catch(() => undefined);
  }

  const handle: TavernCompatRuntimeHandle = {
    channels: registrar.channels(),
    allowlistGuard,
    sandboxManager: managedSandbox,
    pushEvent,
    async teardownProject(projectPath) {
      const projectId = deriveSafeTavernProjectId(projectPath);
      allowlistGuard.cancelPendingForProject(projectId);
      diagnostics.clearProject(projectId);
      await Promise.resolve(getSandboxController()?.destroyProject(projectId)).catch(
        () => undefined,
      );
    },
    async onActiveProjectChanged(nextProjectPath, explicitProjectId) {
      const enteringShowcase =
        !nextProjectPath ||
        isShowcaseSandboxTarget({
          projectPath: nextProjectPath,
          projectDir: nextProjectPath,
          projectId: explicitProjectId,
        });
      if (enteringShowcase) {
        allowlistGuard.cancelAllPending();
        diagnostics.clearAll();
        if (managedSandbox) managedSandbox.onActiveProjectChanged(null);
        else await Promise.resolve(getSandboxController()?.destroyAll()).catch(() => undefined);
        return;
      }
      const nextProjectId = deriveSafeTavernProjectId(nextProjectPath);
      for (const pending of allowlistGuard.listPendingRequests()) {
        if (pending.projectId !== nextProjectId) {
          allowlistGuard.cancelPendingForProject(pending.projectId);
        }
      }
      if (managedSandbox) managedSandbox.onActiveProjectChanged(nextProjectId, nextProjectPath);
      else await Promise.resolve(getSandboxController()?.destroyAll()).catch(() => undefined);
    },
    async shutdown() {
      smartScheduler.disposeAll();
      setBackgroundSmartCompileHook(null);
      allowlistGuard.cancelAllPending();
      diagnostics.clearAll();
      await Promise.resolve(getSandboxController()?.destroyAll()).catch(() => undefined);
      handle.dispose();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      smartScheduler.disposeAll();
      setBackgroundSmartCompileHook(null);
      unregisterLifecycleHook?.();
      registrar.dispose();
    },
  };

  activeRuntimeState.handle = handle;
  return handle;
}
