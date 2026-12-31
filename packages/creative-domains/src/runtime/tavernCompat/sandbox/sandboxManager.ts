import { randomBytes, randomUUID } from 'node:crypto';
import type {
  TavernActiveScriptButtons,
  TavernCompatPushEvent,
  TavernSandboxPanelBounds,
} from '@closure/shared-contracts';
import {
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxTarget,
  ShowcaseSandboxReadonlyError,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { TavernDomainAllowlistGuard, type TavernAllowlistResolution } from './domainAllowlistGuard';
import {
  buildTavernHelperBootstrapJs,
  buildTavernSandboxHtml,
  type TavernShimBootstrapConfig,
} from './tavernHelperShim';
import type { TavernBridgeLaneAdapter } from './blindFetchBridge';
import {
  buildHardenedSandboxWebPreferences,
  buildSandboxPartitionName,
  createElectronSandboxFactory,
  installViewSecurityLocks,
  resolveAuthoritativeScriptId,
  scalePanelBoundsForZoom,
  type ActiveLaneRecord,
  type TavernHardenedWebPreferences,
  type TavernPanelStatus,
  type TavernSandboxElectronFactory,
  type TavernSandboxHostWindowLike,
  type TavernSandboxLaneSnapshot,
  type TavernSandboxScriptSpec,
  type TavernSandboxSessionLike,
  type TavernSandboxViewLike,
  type TavernSandboxWebContentsLike,
} from './sandboxElectronFactory';
import {
  createBridgeAdapterForLane,
  destroyLaneRuntime,
  failInFlightForLane,
} from './sandboxLaneBridge';
import {
  dispatchSandboxInboundMessage,
  type SandboxInboundCallbacks,
} from './sandboxInboundRouter';
import {
  closePluginPanelForProject,
  filterSafeEnabledScripts,
  findLaneForScript,
  getActiveScriptButtonsForProject,
  getPanelStatusForProject,
  getProjectLaneSnapshots,
  openPluginPanelForProject,
  reconcileScriptsInLane,
  reportLaneCircuitTripped,
  reportSharedScriptFault,
  resizePluginPanelForProject,
  type ProjectPoolEntry,
} from './sandboxPanelController';

export {
  buildHardenedSandboxWebPreferences,
  buildSandboxPartitionName,
  createElectronSandboxFactory,
  resolveAuthoritativeScriptId,
  scalePanelBoundsForZoom,
  ShowcaseSandboxReadonlyError,
  type TavernHardenedWebPreferences,
  type TavernPanelStatus,
  type TavernSandboxElectronFactory,
  type TavernSandboxHostWindowLike,
  type TavernSandboxLaneSnapshot,
  type TavernSandboxScriptSpec,
  type TavernSandboxSessionLike,
  type TavernSandboxViewLike,
  type TavernSandboxWebContentsLike,
};

/**
 * R8 Project-Level Hard Isolation × Hybrid Intra-Project Sandbox Pool + Plugin Config Panel Drawer.
 */

export interface SyncProjectScriptsOptions {
  readonly projectId: string;
  readonly projectDir?: string;
  readonly scripts: readonly TavernSandboxScriptSpec[];
  readonly isolatedScriptIds?: readonly string[];
  readonly initialContext?: TavernShimBootstrapConfig['initialContext'];
  readonly initialStorage?: Record<string, Record<string, string>>;
  readonly themeMode?: 'light' | 'dark';
}

export interface TavernSandboxManagerOptions {
  readonly allowlistGuard?: TavernDomainAllowlistGuard;
  readonly electronFactory?: TavernSandboxElectronFactory;
  readonly hostWindowProvider?: () => TavernSandboxHostWindowLike | null | undefined;
  readonly bridgePreloadPath?: string;
  readonly ephemeralSession?: boolean;
  readonly rpcTimeoutMs?: number;
  readonly onPushEvent?: (event: TavernCompatPushEvent) => void;
  readonly onStorageMutated?: SandboxInboundCallbacks['onStorageMutated'];
  readonly onSlashCommand?: SandboxInboundCallbacks['onSlashCommand'];
  readonly onPresetOverride?: SandboxInboundCallbacks['onPresetOverride'];
  readonly onVariablesSync?: SandboxInboundCallbacks['onVariablesSync'];
}

const DEFAULT_RPC_TIMEOUT_MS = 15_000;

export class TavernSandboxManager {
  readonly allowlistGuard: TavernDomainAllowlistGuard;
  private readonly factory: TavernSandboxElectronFactory;
  private readonly options: TavernSandboxManagerOptions;
  private readonly rpcTimeoutMs: number;
  private readonly projects = new Map<string, ProjectPoolEntry>();

  constructor(options: TavernSandboxManagerOptions = {}) {
    this.options = options;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.factory = options.electronFactory ?? createElectronSandboxFactory();
    this.allowlistGuard =
      options.allowlistGuard ??
      new TavernDomainAllowlistGuard({
        onPendingApproval: (req) => {
          this.options.onPushEvent?.({
            type: 'allowlist_request',
            requestId: req.requestId,
            projectId: req.projectId,
            scriptId: req.scriptId,
            scriptName: req.scriptName,
            hostname: req.hostname,
            path: req.path,
            method: req.method,
          });
        },
      });
  }

  getActiveProjectIds(): string[] {
    return [...this.projects.keys()];
  }

  getProjectLanes(projectId: string): TavernSandboxLaneSnapshot[] {
    return getProjectLaneSnapshots(this.projects.get(projectId));
  }

  async syncProjectScripts(
    options: SyncProjectScriptsOptions,
  ): Promise<TavernSandboxLaneSnapshot[]> {
    assertNotShowcaseSandboxWrite({ projectId: options.projectId, projectDir: options.projectDir });

    const enabled = filterSafeEnabledScripts(
      options.projectId,
      options.scripts,
      this.options.onPushEvent,
    );
    const isolatedSet = new Set(options.isolatedScriptIds ?? []);
    const sharedScripts = enabled.filter((s) => !isolatedSet.has(s.scriptId));
    const isolatedScripts = enabled.filter((s) => isolatedSet.has(s.scriptId));

    let proj = this.projects.get(options.projectId);
    if (!proj) {
      proj = {
        projectId: options.projectId,
        ...(options.projectDir ? { projectDir: options.projectDir } : {}),
        lanes: new Map(),
        laneOrder: [],
        activePanel: null,
      };
      this.projects.set(options.projectId, proj);
    }

    const desiredLaneIds = new Set<string>();
    const nextOrder: string[] = [];

    const syncLane = async (
      laneId: string,
      isIsolated: boolean,
      isoId: string | undefined,
      scripts: readonly TavernSandboxScriptSpec[],
    ) => {
      desiredLaneIds.add(laneId);
      nextOrder.push(laneId);
      const existed = proj!.lanes.has(laneId);
      const lane = await this.ensureLane(proj!, laneId, isIsolated, isoId, options);
      if (existed && options.initialContext && lane.health === 'healthy') {
        await this.sendRpc(lane, { type: 'context:sync', ...options.initialContext }).catch(
          () => undefined,
        );
      }
      await this.reconcileLaneScripts(lane, scripts);
    };

    if (sharedScripts.length > 0) await syncLane('shared', false, undefined, sharedScripts);
    for (const script of isolatedScripts) {
      await syncLane(`lane:${script.scriptId}`, true, script.scriptId, [script]);
    }

    for (const [laneId, lane] of [...proj.lanes.entries()]) {
      if (!desiredLaneIds.has(laneId)) {
        if (proj.activePanel?.laneId === laneId) this.closePluginPanel(options.projectId);
        destroyLaneRuntime(lane, 'lane-removed');
        proj.lanes.delete(laneId);
      }
    }

    proj.laneOrder = nextOrder;
    if (proj.lanes.size === 0) {
      this.projects.delete(options.projectId);
      return [];
    }
    return this.getProjectLanes(options.projectId);
  }

  private async ensureLane(
    proj: ProjectPoolEntry,
    laneId: string,
    isIsolatedLane: boolean,
    isolatedScriptId: string | undefined,
    syncOpts: SyncProjectScriptsOptions,
  ): Promise<ActiveLaneRecord> {
    const existing = proj.lanes.get(laneId);
    if (existing && existing.health !== 'destroyed' && !existing.view.webContents.isDestroyed()) {
      return existing;
    }
    if (existing) {
      destroyLaneRuntime(existing, 'lane-recreate');
      proj.lanes.delete(laneId);
    }

    const partition = buildSandboxPartitionName(
      proj.projectId,
      isolatedScriptId,
      this.options.ephemeralSession === true,
    );
    const webPreferences = buildHardenedSandboxWebPreferences(
      partition,
      this.options.bridgePreloadPath,
    );
    const hostChannelNonce = randomBytes(24).toString('hex');
    const bootstrapJs = buildTavernHelperBootstrapJs({
      projectId: proj.projectId,
      laneId,
      isIsolatedLane,
      isolatedScriptId,
      hostChannelNonce,
      initialContext: syncOpts.initialContext,
      initialStorage: syncOpts.initialStorage,
      themeMode: syncOpts.themeMode,
    });
    const html = buildTavernSandboxHtml({ themeMode: syncOpts.themeMode });

    let locksArmed = false;
    let willDownloadHandler: ((...args: unknown[]) => void) | undefined;
    const armLocks = (targetView: TavernSandboxViewLike): void => {
      if (locksArmed) return;
      locksArmed = true;
      const locked = installViewSecurityLocks(targetView, this.allowlistGuard, (reason) => {
        this.tripLaneCircuit(proj.projectId, laneId, reason);
      });
      willDownloadHandler = locked.willDownloadHandler;
    };

    const view = await this.factory.createView({
      projectId: proj.projectId,
      laneId,
      partition,
      webPreferences,
      bootstrapJs,
      html,
      hostChannelNonce,
      beforeLoad: armLocks,
    });
    armLocks(view);

    const lane: ActiveLaneRecord = {
      projectId: proj.projectId,
      laneId,
      partition,
      isIsolatedLane,
      ...(isolatedScriptId ? { isolatedScriptId } : {}),
      view,
      scriptNames: new Map(),
      loadedScriptHashes: new Map(),
      faultedScriptHashes: new Map(),
      buttonsByScript: new Map(),
      variables: Object.create(null) as Record<string, unknown>,
      pendingRpcs: new Map(),
      activeDispatches: new Map(),
      activeUpstreamCancels: new Map(),
      willDownloadHandler,
      health: 'healthy',
      failureCount: 0,
    };

    lane.unsubscribeMessage = view.webContents.onSandboxMessage?.((msg) => {
      dispatchSandboxInboundMessage(lane, msg, {
        projectDir: proj.projectDir,
        allowlistGuard: this.allowlistGuard,
        onPushEvent: this.options.onPushEvent,
        onStorageMutated: this.options.onStorageMutated,
        onSlashCommand: this.options.onSlashCommand,
        onPresetOverride: this.options.onPresetOverride,
        onVariablesSync: this.options.onVariablesSync,
      });
    });

    proj.lanes.set(laneId, lane);
    return lane;
  }

  private async reconcileLaneScripts(
    lane: ActiveLaneRecord,
    scripts: readonly TavernSandboxScriptSpec[],
  ): Promise<void> {
    await reconcileScriptsInLane(
      lane,
      scripts,
      this.sendRpc,
      (projectId, laneId, reason) => {
        this.tripLaneCircuit(projectId, laneId, reason);
      },
      (projectId, scriptId, reason) =>
        reportSharedScriptFault(projectId, scriptId, reason, this.options.onPushEvent),
    );
  }

  private readonly sendRpc = (
    lane: ActiveLaneRecord,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    if (lane.health === 'destroyed' || lane.view.webContents.isDestroyed()) {
      return Promise.reject(new Error(`sandbox-lane-destroyed:${lane.laneId}`));
    }
    const rpcId = `rpc_${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        lane.pendingRpcs.delete(rpcId);
        this.tripLaneCircuit(lane.projectId, lane.laneId, `rpc-timeout:${String(payload.type)}`);
        reject(new Error(`sandbox-rpc-timeout:${lane.laneId}:${String(payload.type)}`));
      }, this.rpcTimeoutMs);
      lane.pendingRpcs.set(rpcId, { resolve, reject, timer });
      lane.view.webContents.sendMessageToSandbox?.({ ...payload, rpcId });
    });
  };

  getOrderedBridgeLanes(projectId: string): TavernBridgeLaneAdapter[] {
    if (isShowcaseSandboxTarget(projectId)) return [];
    const proj = this.projects.get(projectId);
    if (!proj) return [];
    const adapters: TavernBridgeLaneAdapter[] = [];
    for (const laneId of proj.laneOrder) {
      const lane = proj.lanes.get(laneId);
      if (!lane || lane.health !== 'healthy' || lane.view.webContents.isDestroyed()) continue;
      adapters.push(createBridgeAdapterForLane(lane, this.sendRpc));
    }
    return adapters;
  }

  tripLaneCircuit(projectId: string, laneId: string, reason: string): boolean {
    const lane = this.projects.get(projectId)?.lanes.get(laneId);
    if (!lane || lane.health === 'destroyed') return false;
    lane.health = 'tripped';
    lane.failureCount += 1;
    lane.lastFaultReason = reason;
    failInFlightForLane(lane, new Error(`lane-circuit-tripped:${laneId}:${reason}`));
    const primaryScriptId =
      [...lane.loadedScriptHashes.keys()][0] ?? lane.isolatedScriptId ?? laneId;
    reportLaneCircuitTripped(
      projectId,
      primaryScriptId,
      lane.isIsolatedLane,
      reason,
      this.options.onPushEvent,
    );
    return true;
  }

  resetLaneCircuit(projectId: string, laneId: string): boolean {
    const lane = this.projects.get(projectId)?.lanes.get(laneId);
    if (!lane || lane.health === 'destroyed' || lane.view.webContents.isDestroyed()) return false;
    lane.health = 'healthy';
    lane.lastFaultReason = undefined;
    return true;
  }

  async openPluginPanel(options: {
    projectId: string;
    projectDir?: string;
    scriptId: string;
    bounds: TavernSandboxPanelBounds;
    zoomFactor?: number;
    hostWindow?: TavernSandboxHostWindowLike;
  }): Promise<TavernPanelStatus> {
    return openPluginPanelForProject({
      ...options,
      proj: this.projects.get(options.projectId),
      hostWindowProvider: this.options.hostWindowProvider,
      sendRpc: this.sendRpc,
    });
  }

  resizePluginPanel(options: {
    projectId: string;
    bounds: TavernSandboxPanelBounds;
    zoomFactor?: number;
  }): TavernPanelStatus {
    return resizePluginPanelForProject({ ...options, proj: this.projects.get(options.projectId) });
  }

  closePluginPanel(projectId: string, hostWindow?: TavernSandboxHostWindowLike): TavernPanelStatus {
    return closePluginPanelForProject(
      projectId,
      this.projects.get(projectId),
      hostWindow,
      this.options.hostWindowProvider,
    );
  }

  getPanelStatus(projectId: string): TavernPanelStatus {
    return getPanelStatusForProject(projectId, this.projects.get(projectId));
  }

  async triggerButton(options: {
    projectId: string;
    projectDir?: string;
    scriptId: string;
    buttonName: string;
  }): Promise<boolean> {
    assertNotShowcaseSandboxWrite({ projectId: options.projectId, projectDir: options.projectDir });
    const lane = findLaneForScript(this.projects.get(options.projectId), options.scriptId);
    if (!lane || lane.health !== 'healthy') return false;
    const reply = await this.sendRpc(lane, { type: 'button:trigger', name: options.buttonName });
    return reply.ok === true;
  }

  getActiveScriptButtons(projectId: string): TavernActiveScriptButtons[] {
    return getActiveScriptButtonsForProject(this.projects.get(projectId));
  }

  resolveAllowlistPending(
    requestId: string,
    resolution: TavernAllowlistResolution,
    scope: 'project' | 'global' = 'project',
  ): boolean {
    return this.allowlistGuard.resolvePendingApproval(requestId, resolution, scope);
  }

  destroyProject(projectId: string, reason = 'project-closed'): number {
    this.allowlistGuard.cancelPendingForProject(projectId);
    const proj = this.projects.get(projectId);
    if (!proj) return 0;
    this.closePluginPanel(projectId);
    let destroyed = 0;
    for (const lane of proj.lanes.values()) {
      destroyLaneRuntime(lane, reason);
      destroyed += 1;
    }
    proj.lanes.clear();
    proj.laneOrder = [];
    this.projects.delete(projectId);
    return destroyed;
  }

  onActiveProjectChanged(nextProjectId: string | null, nextProjectDir?: string): number {
    const enteringShowcase =
      !nextProjectId ||
      isShowcaseSandboxTarget({ projectId: nextProjectId, projectDir: nextProjectDir });
    let destroyed = 0;
    for (const pid of [...this.projects.keys()]) {
      if (enteringShowcase || pid !== nextProjectId) {
        destroyed += this.destroyProject(
          pid,
          enteringShowcase ? 'entered-showcase-or-closed' : 'project-switched',
        );
      }
    }
    return destroyed;
  }

  disposeAll(): number {
    this.allowlistGuard.cancelAllPending();
    let destroyed = 0;
    for (const pid of [...this.projects.keys()])
      destroyed += this.destroyProject(pid, 'app-shutdown');
    return destroyed;
  }
}
