/**
 * Cross-platform system tray & window close-behavior contracts (Windows / macOS / Linux).
 *
 * ZERO-DEPENDENCY LEAF MODULE (Zod-free / Node-free):
 * Safe to import from sandboxed Electron preload, renderer UI, main process, and Vitest.
 */

export type CloseBehavior = 'ask' | 'minimize-to-tray' | 'quit';

export const CLOSE_BEHAVIOR_OPTIONS: readonly CloseBehavior[] = Object.freeze([
  'ask',
  'minimize-to-tray',
  'quit',
]);

export const CLOSE_BEHAVIOR_DEFAULT: CloseBehavior = 'ask';
export const SHOW_TRAY_ICON_DEFAULT = true;

export function isValidCloseBehavior(value: unknown): value is CloseBehavior {
  return value === 'ask' || value === 'minimize-to-tray' || value === 'quit';
}

/** Lenient read-path normalizer for hand-edited YAML / legacy preferences files. */
export function normalizeCloseBehavior(value: unknown): CloseBehavior {
  return isValidCloseBehavior(value) ? value : CLOSE_BEHAVIOR_DEFAULT;
}

export type CloseRequestAction = 'ack' | 'minimize-to-tray' | 'quit' | 'cancel';

export const CLOSE_REQUEST_ACTIONS: readonly CloseRequestAction[] = Object.freeze([
  'ack',
  'minimize-to-tray',
  'quit',
  'cancel',
]);

export function isValidCloseRequestAction(value: unknown): value is CloseRequestAction {
  return value === 'ack' || value === 'minimize-to-tray' || value === 'quit' || value === 'cancel';
}

/** Main -> renderer push payload on `window:close-requested`. */
export interface WindowCloseRequestedPayload {
  readonly hasActiveBackgroundWork: boolean;
  readonly trayAvailable: boolean;
}

/** Renderer -> main invoke input on `window:resolve-close-request`. */
export interface ResolveCloseRequestInput {
  readonly action: CloseRequestAction;
  readonly remember?: boolean;
}

/** Main -> renderer invoke result on `window:resolve-close-request`. */
export interface ResolveCloseRequestResult {
  readonly ok: boolean;
  readonly action: CloseRequestAction;
  readonly persistedCloseBehavior?: CloseBehavior;
}

/** Renderer -> main one-way update payload on `window:set-tray-activity`. */
export interface TrayActivityPayload {
  readonly running: boolean;
  readonly summary?: string;
}

/** Main -> renderer read-only state snapshot on `window:get-tray-state`. */
export interface WindowTrayState {
  readonly supported: boolean;
  readonly active: boolean;
  readonly closeBehavior: CloseBehavior;
  readonly showTrayIcon: boolean;
  readonly hasActiveBackgroundWork: boolean;
}

/** Main -> renderer push payload on `app:before-close` (optional for legacy senders). */
export interface WindowBeforeClosePayload {
  readonly hasActiveDecon?: boolean;
  readonly activeWorkQuitConfirmed?: boolean;
}

/** Preload `window.closureDesktop.system` tray & close-behavior extension surface. */
export interface WindowTrayDesktopApi {
  onCloseRequested(callback: (payload: WindowCloseRequestedPayload) => void): () => void;
  resolveCloseRequest(input: ResolveCloseRequestInput): Promise<ResolveCloseRequestResult>;
  onTrayOpenSettings(callback: () => void): () => void;
  setTrayActivity(input: TrayActivityPayload): void;
  getTrayState(): Promise<WindowTrayState>;
}
