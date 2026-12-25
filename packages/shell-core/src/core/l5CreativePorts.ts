/**
 * Layer-5 Creative Domains Host Ports (`L5CreativePorts`) — ZERO Electron imports.
 *
 * Narrow dependency-inversion seam allowing `@closure/creative-domains` (Layer 5) to remain
 * 100% free of `electron` / `BrowserWindow` / Layer-6 imports in both Electron desktop and
 * BS Mode 2 headless server modes:
 * - Desktop Electron registers concrete adapters in `wireCorePorts.ts` / `registerHostPlatform.ts`.
 * - BS Mode 2 headless server leaves UI/window/dialog ports unset (fail-closed errors or `null`
 *   for optional live runtime hooks, safe no-ops for file-watcher suppression / index draining).
 */

import type { GenerationDelta } from '@closure/model-protocols';
import type {
  CanonMemoryPolicy,
  GenerateTextPayload,
  SessionTrackScope,
  TavernSandboxPanelBounds,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { readProjectChapterTrackMetadata } from './showcaseExecutionPolicy';

export interface L5DialogFilter {
  readonly name: string;
  readonly extensions: string[];
}

export interface L5OpenFileDialogOptions {
  readonly properties: readonly 'openFile'[];
  readonly filters: readonly L5DialogFilter[];
}

export interface L5OpenFileDialogResult {
  readonly canceled: boolean;
  readonly filePaths: string[];
}

export interface L5SaveFileDialogOptions {
  readonly defaultPath: string;
  readonly filters: readonly L5DialogFilter[];
  readonly properties: readonly 'showOverwriteConfirmation'[];
}

export interface L5SaveFileDialogResult {
  readonly canceled: boolean;
  readonly filePath?: string;
}

export interface L5DecodedImage {
  readonly mediaType: 'image/png' | 'image/jpeg';
  readonly width: number;
  readonly height: number;
}

export interface L5TavernSandboxManagerPort {
  tripLaneCircuit(projectId: string, laneId: string, reason: string): void;
  syncProjectScripts(input: {
    projectId: string;
    projectDir: string;
    scripts: readonly {
      readonly scriptId: string;
      readonly name: string;
      readonly code: string;
      readonly enabled: boolean;
      readonly buttons?: readonly { readonly name: string; readonly visible?: boolean }[];
    }[];
    isolatedScriptIds: readonly string[];
    initialStorage: Record<string, Record<string, string>>;
    initialContext?: Record<string, unknown>;
  }): Promise<unknown>;
  getOrderedBridgeLanes(projectId: string): readonly unknown[];
}

export interface L5TavernHostWindowPort {
  attachView(view: unknown, bounds: TavernSandboxPanelBounds): void;
  detachView(view: unknown): void;
}

export interface L5TavernSandboxViewCreateOptions {
  readonly projectId: string;
  readonly laneId: string;
  readonly partition: string;
  readonly webPreferences: {
    readonly partition: string;
    readonly contextIsolation: true;
    readonly nodeIntegration: false;
    readonly nodeIntegrationInWorker: false;
    readonly nodeIntegrationInSubFrames: false;
    readonly sandbox: true;
    readonly webSecurity: true;
    readonly allowRunningInsecureContent: false;
    readonly webviewTag: false;
    readonly navigateOnDragDrop: false;
    readonly preload?: string;
  };
  readonly bootstrapJs: string;
  readonly html: string;
  readonly hostChannelNonce: string;
  readonly beforeLoad?: (view: L5TavernSandboxViewPort) => void;
}

export interface L5TavernSandboxViewPort {
  readonly nativeView?: unknown;
  readonly webContents: {
    readonly session: {
      readonly partition?: string;
      readonly protocol?: {
        handle?(scheme: string, handler: (request: Request) => Response | Promise<Response>): void;
        unhandle?(scheme: string): void;
      };
      readonly webRequest?: {
        onBeforeRequest(
          listener:
            | ((details: { url: string }, cb: (resp: { cancel: boolean }) => void) => void)
            | null,
        ): void;
        onHeadersReceived(
          listener:
            | ((
                details: { url: string; responseHeaders?: Record<string, string[]> },
                cb: (resp: { responseHeaders?: Record<string, string[]> }) => void,
              ) => void)
            | null,
        ): void;
      };
      setPermissionRequestHandler?(
        handler: ((wc: unknown, permission: string, cb: (allowed: boolean) => void) => void) | null,
      ): void;
      setPermissionCheckHandler?(handler: (() => boolean) | null): void;
      on?(event: string, listener: (...args: unknown[]) => void): void;
      removeListener?(event: string, listener: (...args: unknown[]) => void): void;
    };
    isDestroyed(): boolean;
    loadURL(url: string): Promise<void>;
    executeJavaScript?(code: string): Promise<unknown>;
    setWindowOpenHandler(handler: () => { action: 'deny' }): void;
    setWebRTCIPHandlingPolicy?(policy: string): void;
    on(event: string, listener: (...args: unknown[]) => void): void;
    sendMessageToSandbox?(msg: Record<string, unknown>): void;
    onSandboxMessage?(listener: (msg: Record<string, unknown>) => void): () => void;
    destroy(): void;
  };
  readonly webPreferences: L5TavernSandboxViewCreateOptions['webPreferences'];
  setBounds(bounds: TavernSandboxPanelBounds): void;
  destroy(): void;
}

export interface L5SessionTrackScope {
  readonly trackScope?: SessionTrackScope;
  readonly boundChapterId?: string;
}

export type L5GenerateTextFn = (
  payload: GenerateTextPayload,
  signal?: AbortSignal,
  onFallback?: (event: unknown) => void,
  native?: unknown,
  tavern?: Record<string, unknown>,
  options?: { readonly projectPath?: string },
) => Promise<TextGenerationResponse>;

export type L5GenerateTextStreamFn = (
  payload: GenerateTextPayload,
  signal: AbortSignal | undefined,
  onDelta: (delta: GenerationDelta) => void,
  onFallback?: (event: unknown) => void,
  native?: unknown,
  tavern?: Record<string, unknown>,
  options?: { readonly projectPath?: string },
) => Promise<TextGenerationResponse>;

export interface L5CreativePorts {
  /** Suppresses file-watcher echo events for main-process atomic writes (`fs/projectWatcher`). */
  registerSelfWrite?: (filePath: string) => void;
  /** Cancels and drains derived index jobs before deleting a shadow workspace (`db/derivedIndexBus`). */
  cancelAndDrainDerivedIndexProject?: (projectPath: string) => Promise<void>;
  /** Authorizes book-level management on `dual_track_hybrid` projects (`ipc/dualTrackShellHelpers`). */
  canManageAuthorDualTrackProject?: (projectPath: string, allowAdult: boolean) => boolean;
  /** Resolves persisted/live session track scope (`ipc/dualTrackShellHelpers`). */
  resolveSessionTrackScope?: (
    projectDir: string | null | undefined,
    sessionId: string | null | undefined,
  ) => L5SessionTrackScope;
  /** Resolves chapter/episode canon memory policy (`ipc/dualTrackShellHelpers`). */
  resolveCanonMemoryPolicyForTarget?: (
    projectDir: string | null | undefined,
    chapterId?: string | null,
    episodeId?: string | null,
  ) => CanonMemoryPolicy | undefined;
  /** Native image decoder verifying real PNG/JPEG pixels (`electron.nativeImage`). */
  decodeImageSync?: (bytes: Uint8Array) => L5DecodedImage;
  /** Opens a host native file-picker dialog for Atlas import/base images (`electron.dialog`). */
  openAtlasFileDialog?: (
    parentWindow: unknown,
    options: L5OpenFileDialogOptions,
  ) => Promise<L5OpenFileDialogResult>;
  /** Opens a host native save dialog for Atlas archive/PNG export (`electron.dialog`). */
  saveAtlasFileDialog?: (
    parentWindow: unknown,
    options: L5SaveFileDialogOptions,
  ) => Promise<L5SaveFileDialogResult>;
  /** Returns the active live Tavern sandbox manager, if running (`ipc/tavernCompatIpc`). */
  getTavernSandboxManager?: () => L5TavernSandboxManagerPort | null;
  /** Returns the active host window `contentView` attachment adapter (`BrowserWindow`). */
  resolveTavernHostWindow?: () => L5TavernHostWindowPort | null;
  /** Creates an isolated sandbox `WebContentsView` (`electron.WebContentsView`). */
  createTavernSandboxView?: (
    options: L5TavernSandboxViewCreateOptions,
  ) => Promise<L5TavernSandboxViewPort>;
  /** Delegates text generation through the host model gateway (`ipc/modelGatewayIpc`). */
  generateText?: L5GenerateTextFn;
  /** Delegates streaming text generation through the host model gateway (`ipc/modelGatewayIpc`). */
  generateTextStream?: L5GenerateTextStreamFn;
}

const SYM = Symbol.for('closure.l5CreativePorts');

/** Registers or merges L5 host ports (Electron main wires concrete adapters during bootstrap). */
export function registerL5CreativePorts(ports: Partial<L5CreativePorts>): L5CreativePorts {
  const current = getL5CreativePorts() ?? {};
  const merged: L5CreativePorts = { ...current, ...ports };
  (globalThis as Record<symbol, unknown>)[SYM] = merged;
  return merged;
}

export function getL5CreativePorts(): L5CreativePorts | undefined {
  return (globalThis as Record<symbol, unknown>)[SYM] as L5CreativePorts | undefined;
}

export function resetL5CreativePortsForTest(): void {
  delete (globalThis as Record<symbol, unknown>)[SYM];
}

export function registerL5SelfWrite(filePath: string): void {
  getL5CreativePorts()?.registerSelfWrite?.(filePath);
}

export async function cancelAndDrainL5DerivedIndexProject(projectPath: string): Promise<void> {
  await getL5CreativePorts()?.cancelAndDrainDerivedIndexProject?.(projectPath);
}

export function canManageAuthorDualTrackProjectPort(
  projectPath: string,
  allowAdult: boolean,
): boolean {
  const fn = getL5CreativePorts()?.canManageAuthorDualTrackProject;
  return fn ? fn(projectPath, allowAdult) : false;
}

export function resolveL5SessionTrackScope(
  projectDir: string | null | undefined,
  sessionId: string | null | undefined,
): L5SessionTrackScope {
  const fn = getL5CreativePorts()?.resolveSessionTrackScope;
  return fn ? fn(projectDir, sessionId) : {};
}

function readPureChapterCanonMemoryPolicy(
  projectDir: string | null | undefined,
  chapterId: string | null | undefined,
): CanonMemoryPolicy | undefined {
  if (!projectDir || !projectDir.trim() || !chapterId || !chapterId.trim()) return undefined;
  const raw = readProjectChapterTrackMetadata(projectDir, chapterId)?.canonMemoryPolicy;
  if (
    raw === 'isolated_if_branch' ||
    raw === 'facts_only_sanitized' ||
    raw === 'full_canon_merge'
  ) {
    return raw;
  }
  return undefined;
}

export function resolveL5CanonMemoryPolicyForTarget(
  projectDir: string | null | undefined,
  chapterId?: string | null,
  episodeId?: string | null,
): CanonMemoryPolicy | undefined {
  const fn = getL5CreativePorts()?.resolveCanonMemoryPolicyForTarget;
  if (fn) return fn(projectDir, chapterId, episodeId);
  return (
    readPureChapterCanonMemoryPolicy(projectDir, chapterId) ??
    readPureChapterCanonMemoryPolicy(projectDir, episodeId)
  );
}

export function decodeL5ImageSync(bytes: Uint8Array): L5DecodedImage {
  const fn = getL5CreativePorts()?.decodeImageSync;
  if (!fn) {
    throw new Error('l5-port-unregistered:decodeImageSync');
  }
  return fn(bytes);
}

export async function openL5AtlasFileDialog(
  parentWindow: unknown,
  options: L5OpenFileDialogOptions,
): Promise<L5OpenFileDialogResult> {
  const fn = getL5CreativePorts()?.openAtlasFileDialog;
  if (!fn) {
    throw new Error('l5-port-unregistered:openAtlasFileDialog');
  }
  return fn(parentWindow, options);
}

export async function saveL5AtlasFileDialog(
  parentWindow: unknown,
  options: L5SaveFileDialogOptions,
): Promise<L5SaveFileDialogResult> {
  const fn = getL5CreativePorts()?.saveAtlasFileDialog;
  if (!fn) {
    throw new Error('l5-port-unregistered:saveAtlasFileDialog');
  }
  return fn(parentWindow, options);
}

export function getL5TavernSandboxManager(): L5TavernSandboxManagerPort | null {
  return getL5CreativePorts()?.getTavernSandboxManager?.() ?? null;
}

export function resolveL5TavernHostWindow(): L5TavernHostWindowPort | null {
  return getL5CreativePorts()?.resolveTavernHostWindow?.() ?? null;
}

export async function createL5TavernSandboxView(
  options: L5TavernSandboxViewCreateOptions,
): Promise<L5TavernSandboxViewPort> {
  const fn = getL5CreativePorts()?.createTavernSandboxView;
  if (!fn) {
    throw new Error('l5-port-unregistered:createTavernSandboxView');
  }
  return fn(options);
}

export async function generateL5Text(
  ...args: Parameters<L5GenerateTextFn>
): Promise<TextGenerationResponse> {
  const fn = getL5CreativePorts()?.generateText;
  if (!fn) {
    throw new Error('l5-port-unregistered:generateText');
  }
  return fn(...args);
}

export async function generateL5TextStream(
  ...args: Parameters<L5GenerateTextStreamFn>
): Promise<TextGenerationResponse> {
  const fn = getL5CreativePorts()?.generateTextStream;
  if (!fn) {
    throw new Error('l5-port-unregistered:generateTextStream');
  }
  return fn(...args);
}
