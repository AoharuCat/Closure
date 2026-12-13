import type { IpcMainInvokeEvent } from 'electron';
import {
  resolveTavernBindingForTrack,
  type EnhancedPolicyTrack,
  type TavernSandboxPanelRequest,
  type TavernSandboxPanelResult,
  type TavernTriggerButtonRequest,
  type TavernTriggerButtonResult,
} from '@closure/shared-contracts';
import { resolveProjectEffectiveRatingTrack } from '../../../ipc/showcaseExecutionPolicy';
import type { TavernAssetStore } from './assetStore';
import { readProjectTavernBinding } from './projectBindingStore';
import { type TavernSandboxController, safeCall, scalePanelBoundsByZoom } from './runtimeSupport';
import { deriveSafeTavernProjectId } from './storageGuards';

function resolveTrackScopedSandboxBinding(
  projectPath: string,
  explicitAllowAdult?: boolean,
): {
  readonly binding: ReturnType<typeof readProjectTavernBinding>;
  readonly trackEnabled: boolean;
} {
  const allowAdult =
    explicitAllowAdult !== undefined
      ? explicitAllowAdult
      : resolveProjectEffectiveRatingTrack(projectPath).allowAdult;
  const policyTrack: EnhancedPolicyTrack = allowAdult ? 'r18' : 'all_ages';
  const binding = resolveTavernBindingForTrack(readProjectTavernBinding(projectPath), policyTrack);
  const trackEnabled = allowAdult ? binding.enabledTracks.r18 : binding.enabledTracks.allAges;
  return { binding, trackEnabled };
}

export async function executeTavernSandboxPanel(
  deps: {
    readonly store: TavernAssetStore;
    readonly getSandboxController: () => TavernSandboxController | null;
    readonly event?: IpcMainInvokeEvent;
    readonly allowAdult?: boolean;
  },
  req: TavernSandboxPanelRequest,
): Promise<TavernSandboxPanelResult> {
  const { store, getSandboxController, event } = deps;
  const { binding, trackEnabled } = resolveTrackScopedSandboxBinding(
    req.projectPath,
    deps.allowAdult,
  );
  const isEnabled = trackEnabled && binding.enabledScriptIds.includes(req.scriptId);
  if (req.action !== 'close' && !isEnabled) {
    return {
      ok: false,
      code: 'SCRIPT_NOT_ENABLED',
      error: `Script "${req.scriptId}" is not enabled for the active rating track.`,
    };
  }
  const script = safeCall(() => store.getScript(req.scriptId)) ?? undefined;
  if (
    req.action !== 'close' &&
    (!script || !store.hasScriptDisclaimer({ scriptId: script.id, sha256: script.sha256 }))
  ) {
    return {
      ok: false,
      code: 'SANDBOX_UNAVAILABLE',
      error: `Script "${req.scriptId}" is unavailable or missing disclaimer.`,
    };
  }
  const controller = getSandboxController();
  if (!controller) {
    return {
      ok: false,
      code: 'SANDBOX_UNAVAILABLE',
      error: 'Tavern sandbox controller is not initialized.',
    };
  }
  const bounds = scalePanelBoundsByZoom(req.bounds, event);
  return controller.handlePanelAction({
    projectId: deriveSafeTavernProjectId(req.projectPath),
    projectPath: req.projectPath,
    scriptId: req.scriptId,
    action: req.action,
    ...(bounds ? { bounds } : {}),
    isolatedLane: binding.isolatedScriptIds.includes(req.scriptId),
    binding,
    ...(script ? { script } : {}),
  });
}

export async function executeTavernTriggerButton(
  deps: {
    readonly store: TavernAssetStore;
    readonly getSandboxController: () => TavernSandboxController | null;
    readonly allowAdult?: boolean;
  },
  req: TavernTriggerButtonRequest,
): Promise<TavernTriggerButtonResult> {
  const { store, getSandboxController } = deps;
  const { binding, trackEnabled } = resolveTrackScopedSandboxBinding(
    req.projectPath,
    deps.allowAdult,
  );
  if (!trackEnabled || !binding.enabledScriptIds.includes(req.scriptId)) {
    return {
      ok: false,
      code: 'SCRIPT_NOT_ENABLED',
      error: `Script "${req.scriptId}" is not enabled for the active rating track.`,
    };
  }
  const script = safeCall(() => store.getScript(req.scriptId));
  if (!script || !store.hasScriptDisclaimer({ scriptId: script.id, sha256: script.sha256 })) {
    return {
      ok: false,
      code: 'EXECUTION_FAILED',
      error: `Script "${req.scriptId}" is unavailable or missing disclaimer.`,
    };
  }
  const controller = getSandboxController();
  if (!controller) {
    return {
      ok: false,
      code: 'EXECUTION_FAILED',
      error: 'Tavern sandbox controller is not initialized.',
    };
  }
  return controller.triggerButton({
    projectId: deriveSafeTavernProjectId(req.projectPath),
    projectPath: req.projectPath,
    scriptId: req.scriptId,
    buttonName: req.buttonName,
    ...(req.scene ? { scene: req.scene } : {}),
    ...(req.sessionId ? { sessionId: req.sessionId } : {}),
    isolatedLane: binding.isolatedScriptIds.includes(req.scriptId),
    binding,
    script,
  });
}
