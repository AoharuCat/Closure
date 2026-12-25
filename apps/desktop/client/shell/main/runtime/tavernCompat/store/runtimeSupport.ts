import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import {
  TAVERN_COMPAT_IPC_CHANNELS,
  isAnyTavernTrackEnabled,
  resolveTavernBindingForTrack,
  resolveTavernTrackConfig,
  tavernCompatPushEventSchema,
  type EnhancedPolicyTrack,
  type TavernActiveScriptButtons,
  type TavernCompatPushEvent,
  type TavernMatrixUserOverride,
  type TavernProjectBinding,
  type TavernRoleRoutingMatrix,
  type TavernSandboxPanelBounds,
  type TavernSandboxPanelResult,
  type TavernScriptAsset,
  type TavernTriggerButtonRequest,
  type TavernTriggerButtonResult,
} from '@closure/shared-contracts';
import { arbitrateMatrixCell, deriveRelaxedAuditDimensions } from '../compiler';
import { computeSha256Hex } from '../l1';
import {
  type TavernSandboxHostWindowLike,
  type TavernSandboxManager,
  type TavernSandboxScriptSpec,
} from '../sandbox';
import { getLogger } from '@closure/shell-core/logger';
import type { TavernAssetStore } from './assetStore';
import { assertSafeTavernId } from './storageGuards';

export interface TavernSandboxPanelCallInput {
  readonly projectId: string;
  readonly projectPath: string;
  readonly scriptId: string;
  readonly action: 'open' | 'close' | 'resize' | 'status';
  readonly bounds?: TavernSandboxPanelBounds;
  readonly isolatedLane: boolean;
  readonly binding: TavernProjectBinding;
  readonly script?: TavernScriptAsset;
}

export interface TavernTriggerButtonCallInput {
  readonly projectId: string;
  readonly projectPath: string;
  readonly scriptId: string;
  readonly buttonName: string;
  readonly scene?: TavernTriggerButtonRequest['scene'];
  readonly sessionId?: string;
  readonly isolatedLane: boolean;
  readonly binding: TavernProjectBinding;
  readonly script: TavernScriptAsset;
}

export interface TavernSandboxController {
  handlePanelAction(input: TavernSandboxPanelCallInput): Promise<TavernSandboxPanelResult>;
  triggerButton(input: TavernTriggerButtonCallInput): Promise<TavernTriggerButtonResult>;
  listActiveButtons?(projectId: string): TavernActiveScriptButtons[] | undefined;
  destroyProject(projectId: string): Promise<void> | void;
  destroyAll(): Promise<void> | void;
}

export const safeCall = <T>(fn: () => T): T | null => {
  try {
    return fn();
  } catch {
    return null;
  }
};

export const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export const isSyntaxJsonError = (err: unknown): boolean =>
  err instanceof SyntaxError || (err instanceof Error && /json/i.test(err.name));

/** Scales renderer CSS-pixel bounds by `event.sender.getZoomFactor()` (falls back to 1). */
export function scalePanelBoundsByZoom(
  bounds: TavernSandboxPanelBounds | undefined,
  event: IpcMainInvokeEvent | undefined,
): TavernSandboxPanelBounds | undefined {
  if (!bounds) return undefined;
  let zoom = 1;
  try {
    const raw =
      typeof event?.sender?.getZoomFactor === 'function' ? event.sender.getZoomFactor() : 1;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) zoom = raw;
  } catch {
    zoom = 1;
  }
  return {
    x: Math.round(bounds.x * zoom),
    y: Math.round(bounds.y * zoom),
    width: Math.max(1, Math.round(bounds.width * zoom)),
    height: Math.max(1, Math.round(bounds.height * zoom)),
  };
}

export function broadcastTavernEventToWindows(event: TavernCompatPushEvent): void {
  const parsed = tavernCompatPushEventSchema.parse(event);
  const windows =
    safeCall(() =>
      typeof BrowserWindow?.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : [],
    ) ?? [];
  for (const win of windows) {
    try {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(TAVERN_COMPAT_IPC_CHANNELS.event, parsed);
      }
    } catch {
      /* best-effort */
    }
  }
}

/**
 * Resolves the active host BrowserWindow `contentView` adapter for Electron `WebContentsView`.
 * Unwraps `view.nativeView ?? view` (B5) and logs/rethrows attach failures instead of swallowing.
 */
export function resolveDefaultHostWindow(): TavernSandboxHostWindowLike | null {
  return safeCall(() => {
    if (typeof BrowserWindow?.getAllWindows !== 'function') return null;
    const win =
      BrowserWindow.getFocusedWindow() ??
      BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
    const cv =
      win && !win.isDestroyed()
        ? (
            win as unknown as {
              contentView?: {
                addChildView?: (v: unknown) => void;
                removeChildView?: (v: unknown) => void;
              };
            }
          ).contentView
        : undefined;
    if (!cv?.addChildView || !cv?.removeChildView) return null;
    const unwrap = (view: unknown): unknown =>
      view &&
      typeof view === 'object' &&
      'nativeView' in view &&
      (view as { nativeView?: unknown }).nativeView
        ? (view as { nativeView: unknown }).nativeView
        : view;
    return {
      attachView: (view) => {
        try {
          cv.addChildView!(unwrap(view));
        } catch (err) {
          safeCall(() => getLogger().warn({ err: errMsg(err) }, 'tavern-compat attachView failed'));
          throw err;
        }
      },
      detachView: (view) => {
        try {
          cv.removeChildView!(unwrap(view));
        } catch (err) {
          safeCall(() => getLogger().warn({ err: errMsg(err) }, 'tavern-compat detachView failed'));
        }
      },
    };
  });
}

/** Dynamically overlays project-local `matrixUserOverrides` onto a clean cached baseline matrix (M1). */
export function overlayMatrixUserOverrides(
  baseMatrix: TavernRoleRoutingMatrix,
  overrides: readonly TavernMatrixUserOverride[],
): TavernRoleRoutingMatrix {
  if (!overrides || overrides.length === 0) return baseMatrix;
  const byKey = new Map<string, TavernMatrixUserOverride>();
  for (const ov of overrides) byKey.set(`${ov.role}\u0000${ov.promptId}`, ov);
  const cells = baseMatrix.cells.map((cell) => {
    const ov = byKey.get(`${cell.role}\u0000${cell.promptId}`);
    return ov ? arbitrateMatrixCell(cell, ov) : cell;
  });
  const proseReplaced = cells
    .filter((c) => c.role === 'prose_writer' && c.action === 'replace')
    .flatMap((c) => c.replacesSlots);
  return {
    ...baseMatrix,
    cells,
    relaxedAuditDimensions: deriveRelaxedAuditDimensions(proseReplaced),
  };
}

export function ensureSafeImportedScriptId(script: TavernScriptAsset): TavernScriptAsset {
  try {
    const safeId = assertSafeTavernId(script.id, 'scriptId');
    return safeId === script.id ? script : { ...script, id: safeId };
  } catch {
    return { ...script, id: `script-${script.sha256.slice(0, 16)}` };
  }
}

export function readWritingRulesDigest(projectPath?: string): {
  readonly sha256: string;
  readonly summary: string;
} {
  if (typeof projectPath === 'string' && projectPath.trim().length > 0) {
    const rulesPath = path.join(path.resolve(projectPath), 'settings', 'writing-rules.json');
    if (existsSync(rulesPath)) {
      const raw = safeCall(() => readFileSync(rulesPath, 'utf-8'));
      if (raw !== null) return { sha256: computeSha256Hex(raw), summary: raw.slice(0, 1200) };
    }
  }
  return { sha256: computeSha256Hex('default-writing-rules-v1'), summary: '' };
}

export function collectDeclaredScriptButtons(
  store: TavernAssetStore,
  binding: TavernProjectBinding,
  track?: EnhancedPolicyTrack,
): TavernActiveScriptButtons[] {
  const effective = track ? resolveTavernBindingForTrack(binding, track) : binding;
  if (!isAnyTavernTrackEnabled(effective)) return [];
  const scriptIds =
    effective.tracks !== undefined
      ? [
          ...new Set([
            ...(resolveTavernTrackConfig(effective, 'all_ages').enabled
              ? resolveTavernTrackConfig(effective, 'all_ages').enabledScriptIds
              : []),
            ...(resolveTavernTrackConfig(effective, 'r18').enabled
              ? resolveTavernTrackConfig(effective, 'r18').enabledScriptIds
              : []),
          ]),
        ]
      : effective.enabledScriptIds;
  const groups: TavernActiveScriptButtons[] = [];
  for (const scriptId of scriptIds) {
    const script = safeCall(() => store.getScript(scriptId));
    if (!script?.button?.enabled) continue;
    const buttons = script.button.buttons.filter((b) => b.visible !== false);
    if (buttons.length > 0) groups.push({ scriptId: script.id, scriptName: script.name, buttons });
  }
  return groups;
}

export function createSandboxManagerAdapter(
  manager: TavernSandboxManager,
  store: TavernAssetStore,
): TavernSandboxController {
  const ensureSynced = async (
    projectId: string,
    projectPath: string,
    binding: TavernProjectBinding,
  ): Promise<void> => {
    const scripts: TavernSandboxScriptSpec[] = [];
    const initialStorage: Record<string, Record<string, string>> = {};
    for (const scriptId of binding.enabledScriptIds) {
      const asset = safeCall(() => store.getScript(scriptId));
      if (!asset || !store.hasScriptDisclaimer({ scriptId: asset.id, sha256: asset.sha256 })) {
        continue;
      }
      scripts.push({ scriptId: asset.id, name: asset.name, code: asset.content, enabled: true });
      initialStorage[asset.id] =
        safeCall(() => store.readProjectScriptStorage(projectId, asset.id)) ?? {};
    }
    await manager.syncProjectScripts({
      projectId,
      projectDir: projectPath,
      scripts,
      isolatedScriptIds: binding.isolatedScriptIds,
      initialStorage,
    });
  };

  return {
    async handlePanelAction(input): Promise<TavernSandboxPanelResult> {
      try {
        if (input.action === 'status') {
          const st = manager.getPanelStatus(input.projectId);
          return {
            ok: true,
            open: st.open && st.scriptId === input.scriptId,
            scriptId: input.scriptId,
            isolatedLane: input.isolatedLane,
          };
        }
        if (input.action === 'close') {
          manager.closePluginPanel(input.projectId);
          return {
            ok: true,
            open: false,
            scriptId: input.scriptId,
            isolatedLane: input.isolatedLane,
          };
        }
        if (!input.bounds) {
          return {
            ok: false,
            code: 'SANDBOX_UNAVAILABLE',
            error: `Panel bounds required for ${input.action}.`,
          };
        }
        if (input.action === 'resize') {
          const st = manager.resizePluginPanel({
            projectId: input.projectId,
            bounds: input.bounds,
            zoomFactor: 1,
          });
          return {
            ok: true,
            open: st.open,
            scriptId: input.scriptId,
            isolatedLane: st.isolatedLane || input.isolatedLane,
          };
        }
        await ensureSynced(input.projectId, input.projectPath, input.binding);
        const st = await manager.openPluginPanel({
          projectId: input.projectId,
          projectDir: input.projectPath,
          scriptId: input.scriptId,
          bounds: input.bounds,
          zoomFactor: 1,
        });
        return {
          ok: true,
          open: st.open,
          scriptId: input.scriptId,
          isolatedLane: st.isolatedLane || input.isolatedLane,
        };
      } catch (err) {
        return { ok: false, code: 'SANDBOX_UNAVAILABLE', error: errMsg(err) };
      }
    },
    async triggerButton(input): Promise<TavernTriggerButtonResult> {
      try {
        await ensureSynced(input.projectId, input.projectPath, input.binding);
        const triggered = await manager.triggerButton({
          projectId: input.projectId,
          projectDir: input.projectPath,
          scriptId: input.scriptId,
          buttonName: input.buttonName,
        });
        return triggered
          ? { ok: true, triggered: true, scriptId: input.scriptId, buttonName: input.buttonName }
          : {
              ok: false,
              code: 'BUTTON_NOT_FOUND',
              error: `Button "${input.buttonName}" not registered on script "${input.scriptId}".`,
            };
      } catch (err) {
        return { ok: false, code: 'EXECUTION_FAILED', error: errMsg(err) };
      }
    },
    listActiveButtons: (projectId) => manager.getActiveScriptButtons(projectId),
    destroyProject: (projectId) => {
      manager.destroyProject(projectId);
    },
    destroyAll: () => {
      manager.disposeAll();
    },
  };
}
