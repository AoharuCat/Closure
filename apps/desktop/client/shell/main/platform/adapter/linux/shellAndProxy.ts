/**
 * Linux KDE `kioslaverc` + GNOME `gsettings` system proxy resolution and 3-tier Linux browser
 * discovery (Native DEB/RPM -> Snap -> Flatpak), plus `shellEnv.ts` re-exports — ZERO Electron imports.
 */

import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  matchesNoProxyHost,
  parseElectronResolveProxyResult,
  parseHttpTargetUrl,
  resolveEnvProxyForUrl,
  sanitizeProxyUrl,
  splitNoProxy,
} from '../sharedProxy';
import type { InstalledBrowserEntry, ProxyResolveOptions, ResolvedSystemProxyInfo } from '../types';
import {
  defaultLinuxReadBoundedText,
  getCachedLinuxHydratedPath,
  getCachedLinuxShellProxyEnv,
  getLinuxStaticUserBinDirs,
  hydrateLinuxProcessPath,
  parseLinuxShellEnvOutput,
  resetLinuxShellEnvCacheForTest,
  splitLinuxColonPath,
  type LinuxShellEnvDeps,
} from './shellEnv';

const execFileAsync = promisify(execFile);
const CACHE_TTL_MS = 15_000;
const GSETTINGS_TIMEOUT_MS = 500;
const GNOME_DESKTOP_RE = /(?:gnome|ubuntu|cinnamon|mate|budgie|pantheon|unity)/i;
const ALLOWED_KDE_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);

export interface LinuxShellAndProxyDeps extends LinuxShellEnvDeps {
  readonly getShellProxyEnv?: () => Readonly<Record<string, string | undefined>>;
  readonly execFileFn?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv },
  ) => Promise<{ stdout: string; stderr: string }>;
  readonly isRegularFileFn?: (filePath: string) => Promise<boolean>;
  readonly realpathFn?: (filePath: string) => Promise<string>;
}

let cachedDesktopProxy:
  | { expiresAt: number; value: { url: string; source: 'linux-kde' | 'linux-gnome' } | undefined }
  | undefined;

export function resetLinuxShellAndProxyCacheForTest(): void {
  cachedDesktopProxy = undefined;
  resetLinuxShellEnvCacheForTest();
}

async function defaultIsRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

function unquoteGsettings(raw: string | undefined): string {
  const t = (raw ?? '').trim();
  if (
    t.length >= 2 &&
    ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"')))
  ) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function formatGsettingsProxy(
  scheme: 'http:' | 'socks5:',
  rawHost: string | undefined,
  rawPort: string | undefined,
): string | undefined {
  const host = unquoteGsettings(rawHost).replace(/^\[|\]$/g, '');
  const port = Number.parseInt(unquoteGsettings(rawPort), 10);
  if (
    !host ||
    /\s|[\0\r\n/@]/.test(host) ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    return undefined;
  }
  return `${scheme}//${host.includes(':') ? `[${host}]` : host}:${port}`;
}

export function parseGnomeGsettingsProxy(stdout: string): string | undefined {
  const values = new Map<string, string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const m = /^(org\.gnome\.system\.proxy(?:\.[a-z]+)?)\s+([a-z0-9-]+)\s+(.+)$/.exec(
      rawLine.trim(),
    );
    if (m) values.set(`${m[1]}:${m[2]}`, m[3]!);
  }
  if (unquoteGsettings(values.get('org.gnome.system.proxy:mode')) !== 'manual') return undefined;
  return (
    formatGsettingsProxy(
      'http:',
      values.get('org.gnome.system.proxy.https:host'),
      values.get('org.gnome.system.proxy.https:port'),
    ) ??
    formatGsettingsProxy(
      'http:',
      values.get('org.gnome.system.proxy.http:host'),
      values.get('org.gnome.system.proxy.http:port'),
    ) ??
    formatGsettingsProxy(
      'socks5:',
      values.get('org.gnome.system.proxy.socks:host'),
      values.get('org.gnome.system.proxy.socks:port'),
    )
  );
}

function normalizeKdeProxyEntry(
  rawValue: string | undefined,
  defaultScheme: 'http:' | 'socks5:',
): string | undefined {
  const trimmed = rawValue?.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return undefined;
  const spacePort = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)?([^\s/:@]+|\[[0-9a-fA-F:]+\])\s+(\d+)$/.exec(
    trimmed,
  );
  let candidate: string;
  if (spacePort) {
    const scheme = (spacePort[1]?.toLowerCase() ?? `${defaultScheme}//`).replace(/\/\/$/, '');
    candidate = `${scheme === 'socks:' ? 'socks5:' : scheme}//${spacePort[2]}:${spacePort[3]}`;
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    candidate = trimmed.replace(/^socks:\/\//i, 'socks5://');
  } else {
    candidate = `${defaultScheme}//${trimmed}`;
  }
  if (/\s/.test(candidate)) return undefined;
  try {
    const parsed = new URL(candidate);
    if (
      !ALLOWED_KDE_PROTOCOLS.has(parsed.protocol) ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password
    ) {
      return undefined;
    }
    const auth = candidate.slice(candidate.indexOf('://') + 3).replace(/\/$/, '');
    const portMatch = /:(\d+)$/.exec(auth);
    const port = portMatch ? Number.parseInt(portMatch[1]!, 10) : NaN;
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return undefined;
    return `${parsed.protocol}//${parsed.hostname}:${port}`;
  } catch {
    return undefined;
  }
}

export function parseKdeKioslavercProxy(content: string): string | undefined {
  let inSection = false;
  const entries = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      inSection = line.slice(1, -1).trim() === 'Proxy Settings';
      continue;
    }
    if (!inSection) continue;
    const eq = line.indexOf('=');
    if (eq > 0) entries.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  if (entries.get('ProxyType') !== '1') return undefined;
  return (
    normalizeKdeProxyEntry(entries.get('httpsProxy'), 'http:') ??
    normalizeKdeProxyEntry(entries.get('httpProxy'), 'http:') ??
    normalizeKdeProxyEntry(entries.get('socksProxy'), 'socks5:')
  );
}

export async function resolveLinuxSystemProxy(
  targetUrl: string,
  options: ProxyResolveOptions = {},
  deps: LinuxShellAndProxyDeps = {},
): Promise<ResolvedSystemProxyInfo | undefined> {
  const parsedTarget = parseHttpTargetUrl(targetUrl);
  if (!parsedTarget) return undefined;

  const env = options.env ?? deps.env ?? process.env;
  const envNoProxy = splitNoProxy(env.NO_PROXY ?? env.no_proxy);

  if (!options.skipEnv) {
    const fromEnv = resolveEnvProxyForUrl(parsedTarget, env);
    if (fromEnv) return fromEnv;
  }

  if (options.resolveSessionProxy) {
    try {
      const raw = await options.resolveSessionProxy(parsedTarget.href);
      if (raw !== undefined) {
        const parsed = parseElectronResolveProxyResult(raw);
        if (parsed) return { ...parsed, noProxy: envNoProxy, source: 'electron-session' };
        if (/^\s*DIRECT\b/i.test(raw)) return undefined;
      }
    } catch {
      // Fall through to Linux shell / desktop proxy probing.
    }
  }

  const shellProxy = deps.getShellProxyEnv
    ? deps.getShellProxyEnv()
    : getCachedLinuxShellProxyEnv();
  const fromShellRaw =
    shellProxy.HTTPS_PROXY ??
    shellProxy.HTTP_PROXY ??
    shellProxy.ALL_PROXY ??
    shellProxy.https_proxy ??
    shellProxy.http_proxy ??
    shellProxy.all_proxy;
  if (fromShellRaw && !matchesNoProxyHost(parsedTarget.hostname, envNoProxy)) {
    const parsed = sanitizeProxyUrl(fromShellRaw);
    if (parsed) return { ...parsed, noProxy: envNoProxy, source: 'linux-shell' };
  }

  const useCache = !options.bypassCache && !deps.execFileFn && !deps.readFileTextFn;
  let desktopProxy: { url: string; source: 'linux-kde' | 'linux-gnome' } | undefined;
  if (useCache && cachedDesktopProxy && cachedDesktopProxy.expiresAt > Date.now()) {
    desktopProxy = cachedDesktopProxy.value;
  } else {
    const home = (deps.homeDir ?? env.HOME ?? os.homedir()).replace(/\\/g, '/');
    const readText = deps.readFileTextFn ?? defaultLinuxReadBoundedText;
    const xdgConfig = env.XDG_CONFIG_HOME?.trim();
    const configDir =
      xdgConfig && path.posix.isAbsolute(xdgConfig) ? xdgConfig : path.posix.join(home, '.config');
    const kdeText = await readText(path.posix.join(configDir, 'kioslaverc')).catch(() => undefined);
    const kdeUrl = kdeText ? parseKdeKioslavercProxy(kdeText) : undefined;
    if (kdeUrl) {
      desktopProxy = { url: kdeUrl, source: 'linux-kde' };
    } else {
      const desktop = `${env.XDG_CURRENT_DESKTOP ?? ''} ${env.DESKTOP_SESSION ?? ''}`;
      if (GNOME_DESKTOP_RE.test(desktop) || Boolean(env.DBUS_SESSION_BUS_ADDRESS?.trim())) {
        const execFn =
          deps.execFileFn ?? ((file, args, opts) => execFileAsync(file, [...args], opts));
        try {
          const { stdout } = await execFn(
            'gsettings',
            ['list-recursively', 'org.gnome.system.proxy'],
            { timeout: options.timeoutMs ?? GSETTINGS_TIMEOUT_MS, maxBuffer: 32 * 1024, env },
          );
          const gnomeUrl = parseGnomeGsettingsProxy(stdout);
          if (gnomeUrl) desktopProxy = { url: gnomeUrl, source: 'linux-gnome' };
        } catch {
          // Ignore gsettings failure on headless / non-GNOME hosts.
        }
      }
    }
    if (useCache) {
      cachedDesktopProxy = { expiresAt: Date.now() + CACHE_TTL_MS, value: desktopProxy };
    }
  }

  if (!desktopProxy || matchesNoProxyHost(parsedTarget.hostname, envNoProxy)) return undefined;
  const parsed = sanitizeProxyUrl(desktopProxy.url);
  if (!parsed) return undefined;
  return { ...parsed, noProxy: envNoProxy, source: desktopProxy.source };
}

export async function queryLinuxInstalledBrowsers(
  deps: LinuxShellAndProxyDeps = {},
): Promise<readonly InstalledBrowserEntry[]> {
  const env = deps.env ?? process.env;
  const home = (deps.homeDir ?? env.HOME ?? os.homedir()).replace(/\\/g, '/');
  const isFile = deps.isRegularFileFn ?? defaultIsRegularFile;
  const realpathFn = deps.realpathFn ?? ((p: string) => realpath(p));

  const results: InstalledBrowserEntry[] = [];
  const seen = new Set<string>();
  const deferredSnaps: InstalledBrowserEntry[] = [];
  const push = async (backend: 'chrome' | 'edge' | 'brave', p: string, label: string) => {
    if (seen.has(p) || !(await isFile(p))) return;
    seen.add(p);
    results.push({ backend, path: p, label });
  };

  const pathDirs = splitLinuxColonPath(env.PATH);
  const allDirs = [
    ...new Set([
      ...pathDirs,
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/opt/google/chrome',
      '/opt/microsoft/msedge',
      '/opt/brave.com/brave',
    ]),
  ];
  const isContainerDir = (d: string) =>
    d === '/snap/bin' ||
    d.startsWith('/snap/') ||
    d.startsWith('/var/lib/snapd/snap/') ||
    d.includes('/flatpak/exports/bin');
  const nativeDirs = allDirs.filter((d) => !isContainerDir(d));

  const specs: ReadonlyArray<{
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

  for (const spec of specs) {
    for (const dir of nativeDirs) {
      for (const name of spec.names) {
        const candidate = path.posix.join(dir, name);
        if (!(await isFile(candidate))) continue;
        const real = await realpathFn(candidate).catch(() => candidate);
        if (
          real === '/usr/bin/snap' ||
          real.startsWith('/snap/') ||
          real.startsWith('/var/lib/snapd/snap/')
        ) {
          deferredSnaps.push({ backend: spec.backend, path: candidate, label: spec.label });
          continue;
        }
        await push(spec.backend, candidate, spec.label);
      }
    }
  }
  for (const snap of deferredSnaps) await push(snap.backend, snap.path, snap.label);
  await push('chrome', '/snap/bin/chromium', 'Chromium');
  await push('brave', '/snap/bin/brave', 'Brave Browser');

  for (const fpDir of [
    '/var/lib/flatpak/exports/bin',
    path.posix.join(home, '.local', 'share', 'flatpak', 'exports', 'bin'),
  ]) {
    await push('chrome', path.posix.join(fpDir, 'com.google.Chrome'), 'Google Chrome');
    await push('chrome', path.posix.join(fpDir, 'org.chromium.Chromium'), 'Chromium');
    await push('edge', path.posix.join(fpDir, 'com.microsoft.Edge'), 'Microsoft Edge');
    await push('brave', path.posix.join(fpDir, 'com.brave.Browser'), 'Brave Browser');
  }
  return results;
}

export {
  getCachedLinuxHydratedPath,
  getLinuxStaticUserBinDirs,
  hydrateLinuxProcessPath,
  parseLinuxShellEnvOutput,
};
