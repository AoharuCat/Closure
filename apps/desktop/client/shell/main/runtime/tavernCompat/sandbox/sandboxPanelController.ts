import { createHash } from 'node:crypto';
import type {
  TavernActiveScriptButtons,
  TavernCompatPushEvent,
  TavernSandboxPanelBounds,
} from '@closure/shared-contracts';
import { emitRuntimeIncident } from '@closure/shell-core/observability/incidentSink';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { detectRemoteScriptInjectorUrls } from '../l1';
import {
  scalePanelBoundsForZoom,
  type ActiveLaneRecord,
  type TavernPanelStatus,
  type TavernSandboxHostWindowLike,
  type TavernSandboxLaneSnapshot,
  type TavernSandboxScriptSpec,
} from './sandboxElectronFactory';

/**
 * Project plugin panel drawer lifecycle and active script button projection helpers.
 */

export interface ProjectPoolEntry {
  readonly projectId: string;
  readonly projectDir?: string;
  readonly lanes: Map<string, ActiveLaneRecord>;
  laneOrder: string[];
  activePanel: {
    scriptId: string;
    laneId: string;
    bounds: TavernSandboxPanelBounds;
    hostWindow: TavernSandboxHostWindowLike | null;
  } | null;
}

export function getProjectLaneSnapshots(
  entry: ProjectPoolEntry | undefined,
): TavernSandboxLaneSnapshot[] {
  if (!entry) return [];
  return entry.laneOrder
    .map((id) => entry.lanes.get(id))
    .filter((l): l is ActiveLaneRecord => Boolean(l))
    .map((l) => ({
      projectId: l.projectId,
      laneId: l.laneId,
      partition: l.partition,
      isIsolatedLane: l.isIsolatedLane,
      scriptIds: [...l.loadedScriptHashes.keys()],
      health: l.health,
      failureCount: l.failureCount,
      ...(l.lastFaultReason ? { lastFaultReason: l.lastFaultReason } : {}),
    }));
}

export function findLaneForScript(
  proj: ProjectPoolEntry | undefined,
  scriptId: string,
): ActiveLaneRecord | undefined {
  if (!proj) return undefined;
  const isolated = proj.lanes.get(`lane:${scriptId}`);
  if (isolated) return isolated;
  const shared = proj.lanes.get('shared');
  return shared?.loadedScriptHashes.has(scriptId) ? shared : undefined;
}

export function getPanelStatusForProject(
  projectId: string,
  proj: ProjectPoolEntry | undefined,
): TavernPanelStatus {
  const panel = proj?.activePanel ?? null;
  const lane = panel ? proj?.lanes.get(panel.laneId) : undefined;
  return {
    open: Boolean(panel && lane),
    projectId,
    scriptId: panel?.scriptId ?? null,
    laneId: panel?.laneId ?? null,
    isolatedLane: Boolean(lane?.isIsolatedLane),
    bounds: panel ? { ...panel.bounds } : null,
  };
}

export function closePluginPanelForProject(
  projectId: string,
  proj: ProjectPoolEntry | undefined,
  hostWindow: TavernSandboxHostWindowLike | undefined,
  hostWindowProvider?: () => TavernSandboxHostWindowLike | null | undefined,
): TavernPanelStatus {
  if (proj?.activePanel) {
    const lane = proj.lanes.get(proj.activePanel.laneId);
    const win = hostWindow ?? proj.activePanel.hostWindow ?? hostWindowProvider?.() ?? null;
    if (lane && win) win.detachView(lane.view);
    proj.activePanel = null;
  }
  return getPanelStatusForProject(projectId, proj);
}

export async function openPluginPanelForProject(options: {
  projectId: string;
  projectDir?: string;
  scriptId: string;
  bounds: TavernSandboxPanelBounds;
  zoomFactor?: number;
  hostWindow?: TavernSandboxHostWindowLike;
  proj: ProjectPoolEntry | undefined;
  hostWindowProvider?: () => TavernSandboxHostWindowLike | null | undefined;
  sendRpc: (
    lane: ActiveLaneRecord,
    payload: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
}): Promise<TavernPanelStatus> {
  assertNotShowcaseSandboxWrite({ projectId: options.projectId, projectDir: options.projectDir });
  const lane = findLaneForScript(options.proj, options.scriptId);
  if (!options.proj || !lane || lane.health !== 'healthy') {
    throw new Error(`sandbox-script-unavailable:${options.scriptId}`);
  }
  const hostWindow = options.hostWindow ?? options.hostWindowProvider?.() ?? null;
  if (options.proj.activePanel && options.proj.activePanel.laneId !== lane.laneId) {
    closePluginPanelForProject(
      options.projectId,
      options.proj,
      hostWindow ?? undefined,
      options.hostWindowProvider,
    );
  }
  const scaled = scalePanelBoundsForZoom(options.bounds, options.zoomFactor);
  lane.view.setBounds(scaled);
  hostWindow?.attachView(lane.view, scaled);
  options.proj.activePanel = {
    scriptId: options.scriptId,
    laneId: lane.laneId,
    bounds: scaled,
    hostWindow,
  };
  await options
    .sendRpc(lane, { type: 'panel:open', scriptId: options.scriptId })
    .catch(() => undefined);
  return getPanelStatusForProject(options.projectId, options.proj);
}

export function resizePluginPanelForProject(options: {
  projectId: string;
  proj: ProjectPoolEntry | undefined;
  bounds: TavernSandboxPanelBounds;
  zoomFactor?: number;
}): TavernPanelStatus {
  if (!options.proj?.activePanel) return getPanelStatusForProject(options.projectId, options.proj);
  const lane = options.proj.lanes.get(options.proj.activePanel.laneId);
  const scaled = scalePanelBoundsForZoom(options.bounds, options.zoomFactor);
  options.proj.activePanel.bounds = scaled;
  lane?.view.setBounds(scaled);
  return getPanelStatusForProject(options.projectId, options.proj);
}

export function getActiveScriptButtonsForProject(
  proj: ProjectPoolEntry | undefined,
): TavernActiveScriptButtons[] {
  if (!proj) return [];
  const groups: TavernActiveScriptButtons[] = [];
  for (const laneId of proj.laneOrder) {
    const lane = proj.lanes.get(laneId);
    if (!lane || lane.health !== 'healthy') continue;
    for (const [scriptId, buttons] of lane.buttonsByScript.entries()) {
      groups.push({
        scriptId,
        scriptName: lane.scriptNames.get(scriptId) ?? scriptId,
        buttons: [...buttons],
      });
    }
  }
  return groups;
}

export function filterSafeEnabledScripts(
  projectId: string,
  scripts: readonly TavernSandboxScriptSpec[],
  onPushEvent?: (event: TavernCompatPushEvent) => void,
): TavernSandboxScriptSpec[] {
  return scripts.filter((s) => {
    if (!s.enabled) return false;
    const remoteUrls = detectRemoteScriptInjectorUrls(s.code);
    if (remoteUrls.length > 0) {
      onPushEvent?.({
        type: 'sandbox_lane_fault',
        projectId,
        scriptId: s.scriptId,
        isolatedLane: false,
        reason: `security-blocked:remote-script-injector:${remoteUrls[0]}`,
      });
      return false;
    }
    return true;
  });
}

export function reportLaneCircuitTripped(
  projectId: string,
  primaryScriptId: string,
  isolatedLane: boolean,
  reason: string,
  onPushEvent?: (event: TavernCompatPushEvent) => void,
): void {
  emitRuntimeIncident({
    subsystem: 'tavern-sandbox',
    category: 'degraded',
    tier: 'C',
    errorCode: 'lane-circuit-tripped',
    dedupeKey: `tavern-sandbox:${projectId}:${primaryScriptId}`,
    title: '兼容插件沙盒已熔断',
    summary: `插件 ${primaryScriptId} 触发沙盒熔断（${reason}），已隔离以防影响主流程。`,
    errorMessage: reason,
  });
  onPushEvent?.({
    type: 'sandbox_lane_fault',
    projectId,
    scriptId: primaryScriptId,
    isolatedLane,
    reason,
  });
}

export function reportSharedScriptFault(
  projectId: string,
  scriptId: string,
  reason: string,
  onPushEvent?: (event: TavernCompatPushEvent) => void,
): void {
  emitRuntimeIncident({
    subsystem: 'tavern-sandbox',
    category: 'degraded',
    tier: 'C',
    errorCode: 'shared-script-isolated',
    dedupeKey: `tavern-sandbox:${projectId}:${scriptId}`,
    title: '单个兼容脚本加载失败已隔离',
    summary: `共享通道中脚本 ${scriptId} 加载失败（${reason}），已单独隔离且不影响同通道其他脚本。`,
    errorMessage: reason,
  });
  onPushEvent?.({
    type: 'sandbox_lane_fault',
    projectId,
    scriptId,
    isolatedLane: false,
    reason,
  });
}

export async function reconcileScriptsInLane(
  lane: ActiveLaneRecord,
  scripts: readonly TavernSandboxScriptSpec[],
  sendRpc: (
    lane: ActiveLaneRecord,
    payload: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>,
  onCircuitTrip: (projectId: string, laneId: string, reason: string) => void,
  onSharedScriptFault?: (projectId: string, scriptId: string, reason: string) => void,
): Promise<void> {
  const desired = new Set(scripts.map((s) => s.scriptId));
  for (const loadedId of [...lane.loadedScriptHashes.keys()]) {
    if (!desired.has(loadedId)) {
      await sendRpc(lane, { type: 'script:unload', scriptId: loadedId }).catch(() => undefined);
      lane.loadedScriptHashes.delete(loadedId);
      lane.scriptNames.delete(loadedId);
      lane.buttonsByScript.delete(loadedId);
    }
  }
  for (const faultedId of [...lane.faultedScriptHashes.keys()]) {
    if (!desired.has(faultedId)) {
      lane.faultedScriptHashes.delete(faultedId);
    }
  }
  for (const script of scripts) {
    const hash = createHash('sha256').update(script.code).digest('hex');
    lane.scriptNames.set(script.scriptId, script.name);
    if (lane.faultedScriptHashes.get(script.scriptId) === hash) continue;
    lane.faultedScriptHashes.delete(script.scriptId);
    if (lane.loadedScriptHashes.get(script.scriptId) === hash) continue;
    if (lane.loadedScriptHashes.has(script.scriptId)) {
      await sendRpc(lane, { type: 'script:unload', scriptId: script.scriptId }).catch(
        () => undefined,
      );
    }
    lane.loadedScriptHashes.set(script.scriptId, hash);
    try {
      const reply = await sendRpc(lane, {
        type: 'script:load',
        scriptId: script.scriptId,
        code: script.code,
        ...(script.buttons && script.buttons.length > 0 ? { buttons: script.buttons } : {}),
      });
      if (reply.ok !== true) throw new Error(String(reply.error ?? 'script-load-failed'));
    } catch (err) {
      lane.loadedScriptHashes.delete(script.scriptId);
      lane.faultedScriptHashes.set(script.scriptId, hash);
      lane.buttonsByScript.delete(script.scriptId);
      await sendRpc(lane, { type: 'script:unload', scriptId: script.scriptId }).catch(
        () => undefined,
      );
      const reason = err instanceof Error ? err.message : String(err);
      if (lane.isIsolatedLane) {
        onCircuitTrip(
          lane.projectId,
          lane.laneId,
          `script-load-failed:${script.scriptId}:${reason}`,
        );
        return;
      }
      // Shared lane fault isolation: isolate ONLY the broken script and keep healthy sibling scripts alive.
      onSharedScriptFault?.(
        lane.projectId,
        script.scriptId,
        `script-load-failed:${script.scriptId}:${reason}`,
      );
    }
  }
}
