import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface LinuxBrowserFsDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  existsSync?: typeof existsSync;
  readFileSync?: (filePath: string, encoding: 'utf8') => string;
  realpathSync?: (filePath: string) => string;
  statSync?: typeof statSync;
}

const TRUSTED_APPARMOR_SYSTEM_PATHS = new Set([
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/opt/google/chrome/chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/lib/chromium/chromium',
  '/usr/lib/chromium-browser/chromium-browser',
  '/usr/bin/microsoft-edge',
  '/usr/bin/microsoft-edge-stable',
  '/opt/microsoft/msedge/msedge',
  '/usr/bin/brave-browser',
  '/opt/brave.com/brave/brave',
]);

const FLATPAK_BROWSER_BASENAMES = new Set([
  'com.google.chrome',
  'org.chromium.chromium',
  'com.microsoft.edge',
  'com.brave.browser',
]);

const FLATPAK_WRAPPER_SCRIPT_RE = /\bflatpak\s+run\b/i;
const SANDBOX_FAILURE_RE =
  /no usable sandbox|suid sandbox|apparmor|unprivileged user namespaces|failed to move to new namespace|zygote_host_impl_linux|clone\(\).*eperm/i;
const SAFE_SESSION_ID_RE = /^[0-9a-zA-Z_-]{8,64}$/;
const MAX_WRAPPER_INSPECT_BYTES = 16 * 1024;

function toPosixPath(value: string): string {
  return value.replace(/\\/g, '/');
}

function readSmallWrapperScript(filePath: string, deps?: LinuxBrowserFsDeps): string | null {
  try {
    const statFn = deps?.statSync ?? statSync;
    const st = statFn(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_WRAPPER_INSPECT_BYTES) return null;
    const readFn = deps?.readFileSync ?? ((p: string, enc: 'utf8') => readFileSync(p, enc));
    const text = readFn(filePath, 'utf8');
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}

/** Read-only check for Ubuntu 23.10+/24.04 AppArmor unprivileged userns restriction. */
export function isUbuntuAppArmorUnprivilegedUsernsRestricted(deps?: LinuxBrowserFsDeps): boolean {
  const platform = deps?.platform ?? process.platform;
  if (platform !== 'linux') return false;
  try {
    const readFn = deps?.readFileSync ?? ((p: string, enc: 'utf8') => readFileSync(p, enc));
    return readFn('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1';
  } catch {
    return false;
  }
}

export function hasLinuxGraphicalDisplay(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());
}

export type LinuxSnapBrowserPackage = 'chromium' | 'brave';

const SNAP_BROWSER_PACKAGES: readonly LinuxSnapBrowserPackage[] = ['chromium', 'brave'];
const SNAP_WRAPPER_PACKAGE_RE = /\b(?:snap\s+run\s+|\/snap\/bin\/)(chromium|brave)\b/i;
const SNAP_PATH_PACKAGE_RE =
  /(?:^|\/)(?:var\/lib\/snapd\/)?snap\/(?:bin\/)?(chromium|brave)(?:\/|$)/i;

function matchSnapBrowserPackageFromName(baseName: string): LinuxSnapBrowserPackage | null {
  const lower = baseName.toLowerCase();
  if (lower === 'brave' || lower === 'brave-browser') return 'brave';
  if (lower === 'chromium' || lower === 'chromium-browser') return 'chromium';
  return null;
}

export function resolveSnapBrowserPackageName(
  exePath: string,
  deps?: LinuxBrowserFsDeps,
): LinuxSnapBrowserPackage | null {
  const norm = toPosixPath(exePath.trim());
  if (!norm) return null;

  const lexicalMatch = SNAP_PATH_PACKAGE_RE.exec(norm);
  if (lexicalMatch?.[1]) {
    return lexicalMatch[1].toLowerCase() as LinuxSnapBrowserPackage;
  }

  try {
    const rp = deps?.realpathSync ?? realpathSync;
    const real = toPosixPath(rp(exePath));
    const realMatch = SNAP_PATH_PACKAGE_RE.exec(real);
    if (realMatch?.[1]) {
      return realMatch[1].toLowerCase() as LinuxSnapBrowserPackage;
    }
    if (
      real === '/usr/bin/snap' ||
      real.startsWith('/snap/') ||
      real.startsWith('/var/lib/snapd/snap/')
    ) {
      return matchSnapBrowserPackageFromName(path.posix.basename(norm)) ?? 'chromium';
    }
  } catch {
    // Path may not exist yet or may be virtual in unit tests.
  }

  const base = path.posix.basename(norm).toLowerCase();
  if (
    base === 'chromium-browser' ||
    base === 'chromium' ||
    base === 'brave' ||
    base === 'brave-browser'
  ) {
    const script = readSmallWrapperScript(exePath, deps);
    const scriptMatch = script ? SNAP_WRAPPER_PACKAGE_RE.exec(script) : null;
    if (scriptMatch?.[1]) {
      return scriptMatch[1].toLowerCase() as LinuxSnapBrowserPackage;
    }
  }
  return null;
}

export function isSnapBrowserPath(exePath: string, deps?: LinuxBrowserFsDeps): boolean {
  const norm = toPosixPath(exePath.trim());
  if (!norm) return false;
  if (
    norm.startsWith('/snap/') ||
    norm.startsWith('/var/lib/snapd/snap/') ||
    norm.includes('/snap/bin/')
  )
    return true;
  return resolveSnapBrowserPackageName(exePath, deps) !== null;
}

const SNAP_BIN_ENTRY_RE = /^\/(?:var\/lib\/snapd\/)?snap\/bin\/[^/]+$/;
const SNAP_BIN_REALTARGET_RE = /^(?:\/usr\/bin\/snap|\/snap\/snapd\/\d+\/usr\/bin\/snap)$/;

/**
 * Strictly validates whether a Linux managed-tool path is a legitimate Snap wrapper
 * (`/snap/bin/<entry> -> /usr/bin/snap`) or an anchored Flatpak browser export wrapper
 * (only for `toolId === 'browser'`, anchored to `/var/lib/flatpak` or `${homedir}/.local/share/flatpak`,
 * and requiring `realTarget` to remain inside the same Flatpak root).
 */
export function classifyLinuxManagedToolWrapper(
  toolId: string,
  resolved: string,
  realTarget: string,
  homedir: string = os.homedir(),
): { readonly snap: boolean; readonly flatpak: boolean } {
  const normPosix = (p: string) => path.posix.normalize(toPosixPath(p)).replace(/\/+$/, '');
  const normRes = normPosix(resolved);
  const normReal = normPosix(realTarget);
  const snap = SNAP_BIN_ENTRY_RE.test(normRes) && SNAP_BIN_REALTARGET_RE.test(normReal);
  let flatpak = false;
  if (toolId === 'browser') {
    const normHome = normPosix(homedir);
    const roots = [
      '/var/lib/flatpak',
      ...(normHome ? [normPosix(`${normHome}/.local/share/flatpak`)] : []),
    ];
    for (const root of roots) {
      const prefix = `${root}/exports/bin/`;
      if (!normRes.startsWith(prefix)) continue;
      const entry = normRes.slice(prefix.length);
      if (
        entry &&
        !entry.includes('/') &&
        entry !== '.' &&
        entry !== '..' &&
        normReal.startsWith(`${root}/`)
      ) {
        flatpak = true;
        break;
      }
    }
  }
  return { snap, flatpak };
}

export function isFlatpakBrowserPath(exePath: string, deps?: LinuxBrowserFsDeps): boolean {
  const norm = toPosixPath(exePath.trim());
  if (!norm) return false;
  if (norm.includes('/flatpak/exports/bin/')) return true;
  const base = path.posix.basename(norm).toLowerCase();
  if (FLATPAK_BROWSER_BASENAMES.has(base)) return true;
  const script = readSmallWrapperScript(exePath, deps);
  return Boolean(script && FLATPAK_WRAPPER_SCRIPT_RE.test(script));
}

export function isTrustedSystemAppArmorBrowserPath(
  exePath: string,
  deps?: LinuxBrowserFsDeps,
): boolean {
  const norm = toPosixPath(exePath.trim());
  if (TRUSTED_APPARMOR_SYSTEM_PATHS.has(norm) || norm.startsWith('/snap/bin/')) return true;
  try {
    const rp = deps?.realpathSync ?? realpathSync;
    const real = toPosixPath(rp(exePath));
    return (
      TRUSTED_APPARMOR_SYSTEM_PATHS.has(real) ||
      real === '/usr/bin/snap' ||
      real.startsWith('/snap/')
    );
  } catch {
    return false;
  }
}

export function isLinuxSandboxLaunchFailure(stderr: string): boolean {
  return SANDBOX_FAILURE_RE.test(stderr);
}

export function formatLinuxBrowserLaunchError(
  baseMessage: string,
  options: { executablePath: string; stderr: string; appArmorRestricted: boolean },
): string {
  const hints: string[] = [];
  if (options.appArmorRestricted || isLinuxSandboxLaunchFailure(options.stderr)) {
    hints.push(
      '检测到 Linux AppArmor 限制了非特权用户命名空间（apparmor_restrict_unprivileged_userns=1），建议安装带官方 AppArmor 配置的原生 Google Chrome / Chromium（.deb/.rpm）。',
    );
  }
  if (isSnapBrowserPath(options.executablePath)) {
    hints.push(
      '当前使用 Snap 版浏览器，受沙盒路径限制可能导致 Profile 读写失败；建议安装原生 Google Chrome 或 DEB/RPM 版 Chromium。',
    );
  }
  return hints.length > 0 ? `${baseMessage}；${hints.join(' ')}` : baseMessage;
}

export function getSnapBrowserResearchRoot(
  pkg: LinuxSnapBrowserPackage,
  homedir: string = os.homedir(),
): string {
  return path.join(path.resolve(homedir), 'snap', pkg, 'common', 'closure-research');
}

export function getSnapChromiumResearchRoot(homedir: string = os.homedir()): string {
  return getSnapBrowserResearchRoot('chromium', homedir);
}

export function isOwnedSnapWorkaroundProfileDir(
  profileDir: string,
  homedir: string = os.homedir(),
): boolean {
  const resolved = path.resolve(profileDir);
  for (const pkg of SNAP_BROWSER_PACKAGES) {
    const snapRoot = getSnapBrowserResearchRoot(pkg, homedir);
    const rel = path.relative(snapRoot, resolved);
    if (rel && !rel.includes('/') && !rel.includes('\\') && SAFE_SESSION_ID_RE.test(rel)) {
      return true;
    }
  }
  return false;
}

export function assertOwnedBrowserProfileDir(
  projectDir: string,
  profileDir: string,
  assertWithinProjectFn: (projectDir: string, targetPath: string) => void,
  deps?: { platform?: NodeJS.Platform; homedir?: string },
): void {
  const platform = deps?.platform ?? process.platform;
  if (platform === 'linux' && isOwnedSnapWorkaroundProfileDir(profileDir, deps?.homedir)) {
    return;
  }
  assertWithinProjectFn(projectDir, profileDir);
}

export function resolveLinuxBrowserProfileDir(options: {
  executablePath: string;
  defaultProfileDir: string;
  sessionId: string;
  platform?: NodeJS.Platform;
  homedir?: string;
  existsSync?: typeof existsSync;
  realpathSync?: (filePath: string) => string;
  readFileSync?: (filePath: string, encoding: 'utf8') => string;
  statSync?: typeof statSync;
}): { profileDir: string; isSnapWorkaround: boolean } {
  const platform = options.platform ?? process.platform;
  const snapPkg = resolveSnapBrowserPackageName(options.executablePath, options);
  if (platform !== 'linux' || (!snapPkg && !isSnapBrowserPath(options.executablePath, options))) {
    return { profileDir: options.defaultProfileDir, isSnapWorkaround: false };
  }
  if (!SAFE_SESSION_ID_RE.test(options.sessionId)) {
    throw new Error('browser-session-id-invalid');
  }
  const pkg: LinuxSnapBrowserPackage = snapPkg ?? 'chromium';
  const home = path.resolve(options.homedir ?? os.homedir());
  const existsFn = options.existsSync ?? existsSync;
  const snapCommon = path.join(home, 'snap', pkg, 'common');
  const snapParent = path.join(home, 'snap', pkg);
  if (existsFn(snapCommon) || existsFn(snapParent)) {
    return {
      profileDir: path.join(snapCommon, 'closure-research', options.sessionId),
      isSnapWorkaround: true,
    };
  }
  const browserLabel = pkg === 'brave' ? 'Brave' : 'Chromium';
  throw new Error(
    `Snap 版 ${browserLabel} 受沙盒限制无法访问项目隐藏目录（且未找到 ~/snap/${pkg}/common）；` +
      '建议安装原生 Google Chrome 或 DEB/RPM 版 Chromium（如 sudo apt install chromium），或在「设置 → 联网研究」指定原生浏览器路径。',
  );
}

export interface LinuxChromiumLaunchConfig {
  readonly args: string[];
  readonly env: NodeJS.ProcessEnv;
  readonly headed: boolean;
  readonly appArmorRestricted: boolean;
  readonly appArmorSandboxFallback: boolean;
}

export function buildLinuxChromiumLaunchConfig(options: {
  executablePath: string;
  profileDir: string;
  width: number;
  height: number;
  env?: NodeJS.ProcessEnv;
  forceHeadless?: boolean;
  disableSandboxFallback?: boolean;
  isAppArmorRestricted?: () => boolean;
  realpathSync?: (filePath: string) => string;
}): LinuxChromiumLaunchConfig {
  const baseEnv = options.env ?? process.env;
  const headed = !options.forceHeadless && hasLinuxGraphicalDisplay(baseEnv);
  const appArmorRestricted = options.isAppArmorRestricted
    ? options.isAppArmorRestricted()
    : isUbuntuAppArmorUnprivilegedUsernsRestricted({ platform: 'linux' });
  const appArmorSandboxFallback =
    Boolean(options.disableSandboxFallback) ||
    (appArmorRestricted && !isTrustedSystemAppArmorBrowserPath(options.executablePath, options));

  const args: string[] = [
    ...(headed ? ['--window-position=-32000,-32000'] : ['--headless=new', '--disable-gpu']),
    '--disable-dev-shm-usage',
    ...(appArmorSandboxFallback ? ['--no-sandbox'] : []),
    `--user-data-dir=${options.profileDir}`,
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--no-startup-window',
    `--window-size=${options.width},${options.height}`,
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-sync',
    '--disable-component-update',
    '--disable-breakpad',
    '--proxy-server=http://127.0.0.1:9',
    '--proxy-bypass-list=<-loopback>',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  ];

  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    XDG_CONFIG_HOME: path.join(options.profileDir, 'xdg-config'),
    XDG_CACHE_HOME: path.join(options.profileDir, 'xdg-cache'),
  };

  return { args, env, headed, appArmorRestricted, appArmorSandboxFallback };
}

/** Fallback parser for `<profileDir>/DevToolsActivePort` when Chromium stderr is redirected or truncated. */
export async function readDevToolsActivePortWsUrl(
  profileDir: string,
  readFileFn: (filePath: string, encoding: 'utf8') => Promise<string> = (p, enc) =>
    readFile(p, enc),
): Promise<string | null> {
  try {
    const content = await readFileFn(path.join(profileDir, 'DevToolsActivePort'), 'utf8');
    const lines = content.split(/\r?\n/).map((line) => line.trim());
    const port = Number(lines[0]);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    const wsPath = lines[1];
    if (wsPath && wsPath.startsWith('/')) {
      return `ws://127.0.0.1:${port}${wsPath}`;
    }
    return `http://127.0.0.1:${port}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'EBUSY' || code === 'EACCES' || code === 'EPERM') {
      return null;
    }
    return null;
  }
}

export async function waitForPosixCdpEndpoint(options: {
  wsReady: Promise<string>;
  profileDir: string;
  deadlineMs: number;
  isExited: () => boolean;
  readDevToolsActivePort?: (profileDir: string) => Promise<string | null>;
}): Promise<string> {
  const reader = options.readDevToolsActivePort ?? readDevToolsActivePortWsUrl;
  let stopped = false;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

  const activePortPoll = (async (): Promise<string> => {
    const deadline = Date.now() + options.deadlineMs;
    while (!stopped && !options.isExited() && Date.now() < deadline) {
      const wsUrl = await reader(options.profileDir);
      if (wsUrl) return wsUrl;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return new Promise<never>(() => {});
  })();

  const timeoutPromise = new Promise<never>((_, reject) => {
    deadlineTimer = setTimeout(
      () =>
        reject(
          new Error('Owned POSIX browser did not publish loopback CDP before launch deadline'),
        ),
      options.deadlineMs,
    );
  });

  try {
    return await Promise.race([options.wsReady, activePortPoll, timeoutPromise]);
  } finally {
    stopped = true;
    clearTimeout(deadlineTimer);
  }
}

export interface DiscoveredLinuxBrowser {
  backend: 'chrome' | 'edge' | 'brave';
  path: string;
  label: string;
}

/**
 * Strict Linux browser discovery priority:
 * 1. Native DEB/RPM & non-Snap/non-Flatpak executables (Chrome -> Chromium -> Edge -> Brave)
 * 2. Snap wrappers (`/snap/bin/*` or Ubuntu snap-shim `/usr/bin/chromium-browser`)
 * 3. Flatpak exports (`/var/lib/flatpak/exports/bin`, `~/.local/share/flatpak/exports/bin`)
 */
export function discoverLinuxSystemBrowsers(options: {
  env: NodeJS.ProcessEnv;
  homedir: string;
  systemFallbackDirs: readonly string[];
  isRegularFile: (filePath: string | undefined) => filePath is string;
  fsDeps?: LinuxBrowserFsDeps;
}): DiscoveredLinuxBrowser[] {
  const results: DiscoveredLinuxBrowser[] = [];
  const seen = new Set<string>();
  const deferredSnaps: DiscoveredLinuxBrowser[] = [];

  const pushIfValid = (
    backend: 'chrome' | 'edge' | 'brave',
    candidate: string | undefined,
    label: string,
  ) => {
    if (!candidate || !options.isRegularFile(candidate) || seen.has(candidate)) return;
    seen.add(candidate);
    results.push({ backend, path: candidate, label });
  };

  const pathRaw = options.env.PATH ?? options.env.Path ?? '';
  const pathDirs = pathRaw
    .split(path.delimiter)
    .map((dir) => dir.replace(/^"|"$/g, '').trim())
    .filter(Boolean);
  const allDirs = [...new Set([...pathDirs, ...options.systemFallbackDirs])];
  const isContainerDir = (dir: string) => {
    const norm = toPosixPath(dir);
    return (
      norm === '/snap/bin' ||
      norm.endsWith('/snap/bin') ||
      norm.startsWith('/snap/') ||
      norm.startsWith('/var/lib/snapd/snap/') ||
      norm.includes('/flatpak/exports/bin')
    );
  };
  const nativeDirs = allDirs.filter((dir) => !isContainerDir(dir));

  const nativeSpecs: ReadonlyArray<{
    backend: 'chrome' | 'edge' | 'brave';
    names: readonly string[];
    label: string;
  }> = [
    { backend: 'chrome', names: ['google-chrome-stable', 'google-chrome'], label: 'Google Chrome' },
    { backend: 'chrome', names: ['chromium', 'chromium-browser'], label: 'Chromium' },
    {
      backend: 'edge',
      names: ['microsoft-edge', 'microsoft-edge-stable'],
      label: 'Microsoft Edge',
    },
    { backend: 'brave', names: ['brave-browser', 'brave'], label: 'Brave Browser' },
  ];

  // Tier 1: Native DEB/RPM & non-container user installs
  for (const spec of nativeSpecs) {
    for (const dir of nativeDirs) {
      for (const name of spec.names) {
        const candidate = path.join(dir, name);
        if (!options.isRegularFile(candidate)) continue;
        if (isSnapBrowserPath(candidate, options.fsDeps)) {
          deferredSnaps.push({ backend: spec.backend, path: candidate, label: spec.label });
          continue;
        }
        if (isFlatpakBrowserPath(candidate, options.fsDeps)) continue;
        pushIfValid(spec.backend, candidate, spec.label);
      }
    }
  }

  // Tier 2: Snap browsers (strictly after all native DEB/RPM browsers)
  for (const snap of deferredSnaps) {
    pushIfValid(snap.backend, snap.path, snap.label);
  }
  const snapDirs = allDirs.filter((dir) => {
    const norm = toPosixPath(dir);
    return (
      norm === '/snap/bin' ||
      norm.endsWith('/snap/bin') ||
      norm.startsWith('/snap/') ||
      norm.startsWith('/var/lib/snapd/snap/')
    );
  });
  for (const dir of [...new Set([...snapDirs, '/snap/bin'])]) {
    pushIfValid('chrome', path.join(dir, 'chromium'), 'Chromium');
    pushIfValid('brave', path.join(dir, 'brave'), 'Brave Browser');
  }

  // Tier 3: Flatpak exports
  const flatpakExportDirs = [
    '/var/lib/flatpak/exports/bin',
    path.join(options.homedir, '.local', 'share', 'flatpak', 'exports', 'bin'),
  ];
  for (const fpDir of flatpakExportDirs) {
    pushIfValid('chrome', path.join(fpDir, 'com.google.Chrome'), 'Google Chrome');
    pushIfValid('chrome', path.join(fpDir, 'org.chromium.Chromium'), 'Chromium');
    pushIfValid('edge', path.join(fpDir, 'com.microsoft.Edge'), 'Microsoft Edge');
    pushIfValid('brave', path.join(fpDir, 'com.brave.Browser'), 'Brave Browser');
  }

  return results;
}
