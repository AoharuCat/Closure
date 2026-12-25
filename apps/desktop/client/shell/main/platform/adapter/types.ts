/**
 * Cross-platform host abstraction types (`HostPlatformAdapter`) — ZERO Electron imports.
 *
 * All window references use the opaque minimal `HostWindowHandle` contract so Layers 1–5
 * and BS Mode 2 headless servers share a single platform abstraction without coupling to
 * Electron's `BrowserWindow`, `safeStorage`, `dialog`, `shell`, or `app` APIs.
 */

import type {
  ActiveChildGroupTracker,
  NativeOcrCapability,
  PosixSignalDelivery,
  PowerMonitorEventType,
  SystemFontEntry,
  TerminateProcessTreeOptions,
  TerminateProcessTreeResult,
  UserPreferencesConfig,
  VulkanPrecheckStatus,
  WindowMaterialState,
} from '@closure/shared-contracts';

/** Opaque cross-host window handle — NEVER imports Electron `BrowserWindow`. */
export interface HostWindowHandle {
  readonly id: string;
  isDestroyed(): boolean;
  isMaximized(): boolean;
  isFullScreen(): boolean;
  isMinimized(): boolean;
  show(): void;
  hide(): void;
  focus(): void;
  restore(): void;
  close(): void;
  sendToRenderer(channel: string, ...args: unknown[]): void;
  setBackgroundColor?(color: string): void;
  setBackgroundMaterial?(material: 'none' | 'mica' | 'tabbed' | 'acrylic'): void;
  setVibrancy?(type: 'under-window' | 'sidebar' | 'hud' | null): void;
  setProgressBar?(progress: number): void;
}

export type HostExecutionMode = 'desktop-electron' | 'headless-server';

export type ComputeAcceleratorBackend = 'cuda' | 'directml' | 'metal' | 'rocm' | 'vulkan' | 'cpu';

export type OnnxExecutionProvider = 'dml' | 'cuda' | 'coreml' | 'rocm' | 'cpu';

export interface LocalInferenceRoutingPlan {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly llamaBackend: 'metal' | 'cuda' | 'vulkan' | 'cpu';
  /** Recommended GPU offload layers (e.g. `darwin-arm64`: 99, `linux-vulkan`: 99, `cpu`: 0). */
  readonly llamaGpuLayers: number;
  readonly onnxProviders: readonly OnnxExecutionProvider[];
  readonly preferredAccelerators: readonly ComputeAcceleratorBackend[];
  readonly requiredSharedLibGlobs: readonly string[];
}

export interface ProcessIdentity {
  readonly pid: number;
  readonly parentPid: number;
  readonly name: string;
  readonly commandLine: string | null;
  readonly creationIso: string;
}

export interface LiveProcessIdentity {
  readonly pid: number;
  readonly executablePath: string;
  readonly createTime: string;
}

export interface InspectProcessIdentityOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface ProcessGuardianAttachResult {
  readonly attached: boolean;
  readonly pid: number;
  readonly executablePath?: string;
  readonly createTime?: string;
  readonly reason?: string;
}

export interface ProcessGuardianHandle {
  readonly attached: Promise<ProcessGuardianAttachResult>;
  dispose(): Promise<void>;
}

export interface AttachProcessGuardianOptions {
  readonly childPid: number;
  readonly parentPid?: number;
  readonly expectedExecutablePath?: string;
  readonly attachTimeoutMs?: number;
}

export interface OwnedBrowserProcessHandle {
  readonly pid: number | undefined;
  readonly exitCode: number | null;
  attach(rootPid: number, pids: readonly number[]): Promise<readonly number[] | void>;
  close(): Promise<void>;
}

export interface ShellEnvHydrationResult {
  readonly hydrated: boolean;
  readonly path: string;
  readonly addedPathDirs: readonly string[];
  readonly hydratedProxyKeys: readonly string[];
  readonly timedOut: boolean;
}

export type SystemProxyProtocol = 'http:' | 'https:' | 'socks5:' | 'socks5h:';

export type SystemProxySource =
  'env' | 'electron-session' | 'wininet' | 'scutil' | 'linux-shell' | 'linux-kde' | 'linux-gnome';

export interface ResolvedSystemProxyInfo {
  readonly url: string;
  readonly protocol: SystemProxyProtocol;
  readonly host: string;
  readonly port: number;
  readonly noProxy: readonly string[];
  readonly source: SystemProxySource;
}

export interface ProxyResolveOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly skipEnv?: boolean;
  readonly timeoutMs?: number;
  readonly bypassCache?: boolean;
  readonly resolveSessionProxy?: (targetUrl: string) => Promise<string | undefined>;
}

export interface QuarantineInspectResult {
  readonly quarantined: boolean;
  readonly attrValue?: string;
  readonly command?: string;
  readonly guidance?: string;
}

export interface InstalledBrowserEntry {
  readonly backend: 'chrome' | 'edge' | 'brave';
  readonly path: string;
  readonly label: string;
}

export interface PrivateAclOptions {
  readonly signal?: AbortSignal;
  readonly stage?: string;
}

export interface PrivateAclVerifyResult {
  readonly verified: boolean;
  readonly reason?: string;
}

export interface SecretStorageBackendPort {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?: () => string;
  /** Optional Electron 45+ / remote KMS async encryption seam. */
  encryptStringAsync?: (plainText: string) => Promise<Buffer>;
  /** Optional Electron 45+ / remote KMS async decryption seam. */
  decryptStringAsync?: (encrypted: Buffer) => Promise<string>;
}

export type OsEncryptionDiagnosticsReason =
  'ok' | 'safe-storage-unavailable' | 'weak-linux-backend' | 'unknown';

export type OsEncryptionRemediationCode =
  | 'none'
  | 'linux-keyring-unlock-required'
  | 'linux-headless-session-only'
  | 'os-encryption-unavailable';

export interface OsEncryptionDiagnostics {
  readonly available: boolean;
  readonly platform: NodeJS.Platform;
  readonly backend: string | null;
  readonly reason: OsEncryptionDiagnosticsReason;
  readonly remediationCode: OsEncryptionRemediationCode;
  readonly guidance?: string;
}

export interface EncryptionProbeOptions {
  readonly storage?: SecretStorageBackendPort;
  readonly env?: NodeJS.ProcessEnv;
  readonly strictLinuxBackendAllowlist?: boolean;
}

export interface ExternalCliCredentialProbe {
  readonly tool: 'claude-code' | 'codex';
  readonly found: boolean;
  /** Raw JSON kept strictly in main-process memory; never log or return via IPC. */
  readonly rawJson?: string;
  readonly expired?: boolean;
  readonly hasApiKey?: boolean;
  readonly hasTokens?: boolean;
  readonly reason?: string;
}

export interface ProbeNativeOcrOptions {
  readonly force?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly requiredLanguages?: readonly string[];
}

export interface NativeOcrOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly languages?: string;
}

export interface DesktopOpenResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly hint?: string;
}

export interface ExternalOpenOptions {
  readonly env?: NodeJS.ProcessEnv;
}

export interface DesktopNotificationPayload {
  readonly title: string;
  readonly body: string;
  readonly silent?: boolean;
}

export type WindowChromeOptions =
  | {
      readonly frame: true;
      readonly titleBarStyle: 'hiddenInset';
      readonly trafficLightPosition: { readonly x: 14; readonly y: 13 };
    }
  | {
      readonly frame: false;
    };

export interface HostDialogFileFilter {
  readonly name: string;
  readonly extensions: readonly string[];
}

export interface HostOpenDialogOptions {
  readonly title?: string;
  readonly defaultPath?: string;
  readonly buttonLabel?: string;
  readonly filters?: readonly HostDialogFileFilter[];
  readonly properties?: readonly (
    | 'openFile'
    | 'openDirectory'
    | 'multiSelections'
    | 'showHiddenFiles'
    | 'createDirectory'
    | 'dontAddToRecent'
  )[];
}

export interface HostSaveDialogOptions {
  readonly title?: string;
  readonly defaultPath?: string;
  readonly buttonLabel?: string;
  readonly filters?: readonly HostDialogFileFilter[];
}

export interface HostProcessPort {
  isDetachedGroupSupported(): boolean;
  terminateProcessTree(
    pid: number,
    opts?: TerminateProcessTreeOptions,
  ): Promise<TerminateProcessTreeResult>;
  sendGroupSignal(pid: number, signal: NodeJS.Signals | number): PosixSignalDelivery;
  snapshotProcesses(): Promise<readonly ProcessIdentity[]>;
  inspectProcessIdentity(
    pid: number,
    opts?: InspectProcessIdentityOptions,
  ): Promise<LiveProcessIdentity | null>;
  attachProcessGuardian(opts: AttachProcessGuardianOptions): ProcessGuardianHandle;
  spawnOwnedBrowser?(
    executable: string,
    args: readonly string[],
  ): Promise<OwnedBrowserProcessHandle>;
  probeProcessIds?(pids: readonly number[]): Promise<readonly number[]>;
  readonly activeChildGroups: ActiveChildGroupTracker;
}

export interface HostShellEnvPort {
  hydrateProcessPath(opts?: { timeoutMs?: number }): Promise<ShellEnvHydrationResult>;
  getHydratedPath(): string;
  resolveSystemProxy(
    targetUrl: string,
    opts?: ProxyResolveOptions,
  ): Promise<ResolvedSystemProxyInfo | undefined>;
  buildCliProxyEnv(baseEnv: NodeJS.ProcessEnv, targetUrl?: string): Promise<NodeJS.ProcessEnv>;
  inspectQuarantine(filePath: string): Promise<QuarantineInspectResult>;
  isolateTmpDir(dirPath: string, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  queryInstalledBrowsers(): Promise<readonly InstalledBrowserEntry[]>;
}

export interface HostFilesystemPort {
  isCaseInsensitiveVolumeSync(targetPath: string): boolean;
  foldPathForDenyOrKey(targetPath: string): string;
  normalizeScopePathForCompare(targetPath: string): string;
  ensureExecutableMode(filePath: string): void;
  resolveExtractedFileMode(unixPermissions: number): number | undefined;
  isSystemRootSymlinkAlias(probe: string, real: string): boolean;
  buildBridgeSocketPath(pipeId: string): string;
  secureSocketFile(socketPath: string): void;
  cleanupSocketFile(socketPath: string): boolean;
  sweepStaleSockets(active?: ReadonlySet<string>): string[];
  ensurePrivateDirectoryAcl(dirPath: string, opts?: PrivateAclOptions): Promise<void>;
}

export interface HostCredentialsPort {
  probeKeyEncryptionDiagnostics(opts?: EncryptionProbeOptions): OsEncryptionDiagnostics;
  probeExternalCliCredentials(
    tool: 'claude-code' | 'codex',
  ): Promise<ExternalCliCredentialProbe | null>;
  /** Supports sync and Electron 45+ async safeStorage without breaking BS Mode 2 KMS backends. */
  getSecretStorageBackend(): SecretStorageBackendPort | undefined;
}

export interface HostComputeBackendPort {
  resolveInferenceRouting(arch?: string): LocalInferenceRoutingPlan;
  buildLlamaSpawnEnv(baseEnv: NodeJS.ProcessEnv, runtimeRoot: string): NodeJS.ProcessEnv;
  probeVulkanAvailability(): VulkanPrecheckStatus;
  probeNativeOcrCapability(opts?: ProbeNativeOcrOptions): Promise<NativeOcrCapability>;
  runNativeOcr(imagePath: string, opts?: NativeOcrOptions): Promise<string | null>;
  runNativeOcrBuffer(
    bytes: Buffer | Uint8Array,
    ext: string,
    opts?: NativeOcrOptions,
  ): Promise<string | null>;
  listSystemFonts(): Promise<readonly SystemFontEntry[]>;
}

export interface HostDesktopOpenPort {
  revealInFileManager(absPath: string): Promise<DesktopOpenResult>;
  openDirectoryPath(absPath: string): Promise<DesktopOpenResult>;
  openExternalUrl(url: string, opts?: ExternalOpenOptions): Promise<DesktopOpenResult>;
  buildExternalOpenCommand(safeUrl: string): { command: string; args: string[] };
}

export interface HostAppIntegrationPort {
  getAutoLaunchEnabled(): boolean;
  setAutoLaunchEnabled(enabled: boolean): boolean;
  registerProtocolHandler(scheme: string): boolean;
  setDockBadge(text: string): boolean;
  bounceDock(type?: 'critical' | 'informational'): void;
  showNotification(payload: DesktopNotificationPayload): boolean;
  attachPowerMonitor(onEvent: (eventType: PowerMonitorEventType) => void): () => void;
}

export interface HostWindowChromePort {
  resolveChromeOptions(): WindowChromeOptions;
  resolveMaterialState(prefs: Partial<UserPreferencesConfig>): WindowMaterialState;
  applyMaterialToWindow(
    win: HostWindowHandle,
    prefs: Partial<UserPreferencesConfig>,
  ): WindowMaterialState | null;
  resolveAppIcon(rootDir: string): string;
  resolveTrayIconPath(rootDir: string): string;
  showOpenDialog(
    win: HostWindowHandle | null,
    opts: HostOpenDialogOptions,
  ): Promise<string[] | null>;
  showSaveDialog(win: HostWindowHandle | null, opts: HostSaveDialogOptions): Promise<string | null>;
}

export interface HostPlatformAdapter {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly hostMode: HostExecutionMode;
  readonly process: HostProcessPort;
  readonly shellEnv: HostShellEnvPort;
  readonly filesystem: HostFilesystemPort;
  readonly credentials: HostCredentialsPort;
  readonly computeBackend: HostComputeBackendPort;
  /** Optional UI/Desktop ports — `undefined` in BS Mode 2 headless server. */
  readonly desktopOpen?: HostDesktopOpenPort;
  readonly appIntegration?: HostAppIntegrationPort;
  readonly windowChrome?: HostWindowChromePort;
}
