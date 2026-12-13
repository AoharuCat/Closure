import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getCachedLinuxShellProxyEnv } from '../../bootstrap/linuxShellEnv';

const defaultExecFileAsync = promisify(execFile);
const CACHE_TTL_MS = 15_000;
const GSETTINGS_TIMEOUT_MS = 500;
const GSETTINGS_MAX_BUFFER = 32 * 1024;
const MAX_KIOSLAVERC_BYTES = 64 * 1024;
const GNOME_DESKTOP_RE = /(?:gnome|ubuntu|cinnamon|mate|budgie|pantheon|unity)/i;

export interface LinuxSystemProxyDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly homedir?: () => string;
  readonly getShellProxyEnv?: typeof getCachedLinuxShellProxyEnv;
  readonly readFileText?: (filePath: string) => Promise<string | undefined>;
  readonly execFileAsync?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv },
  ) => Promise<{ stdout: string; stderr: string }>;
}

let cachedLinuxDesktopProxy: { expiresAt: number; value: string | undefined } | undefined;

export function resetLinuxSystemProxyCacheForTest(): void {
  cachedLinuxDesktopProxy = undefined;
}

function unquoteGsettings(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"')))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function formatHostPortProxy(
  scheme: 'http:' | 'socks5:',
  rawHost: string | undefined,
  rawPort: string | undefined,
): string | undefined {
  const host = unquoteGsettings(rawHost).replace(/^\[|\]$/g, '');
  const port = Number.parseInt(unquoteGsettings(rawPort), 10);
  if (!host || /\s|[\0\r\n/@]/.test(host)) return undefined;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return undefined;
  const formattedHost = host.includes(':') ? `[${host}]` : host;
  return `${scheme}//${formattedHost}:${port}`;
}

/**
 * Parses `gsettings list-recursively org.gnome.system.proxy` stdout into a proxy URL
 * when `mode` is `'manual'`. Prefers https -> http -> socks.
 */
export function parseGnomeGsettingsProxy(stdout: string): string | undefined {
  const values = new Map<string, string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(org\.gnome\.system\.proxy(?:\.[a-z]+)?)\s+([a-z0-9-]+)\s+(.+)$/.exec(line);
    if (!match) continue;
    values.set(`${match[1]}:${match[2]}`, match[3]!);
  }
  if (unquoteGsettings(values.get('org.gnome.system.proxy:mode')) !== 'manual') return undefined;
  return (
    formatHostPortProxy(
      'http:',
      values.get('org.gnome.system.proxy.https:host'),
      values.get('org.gnome.system.proxy.https:port'),
    ) ??
    formatHostPortProxy(
      'http:',
      values.get('org.gnome.system.proxy.http:host'),
      values.get('org.gnome.system.proxy.http:port'),
    ) ??
    formatHostPortProxy(
      'socks5:',
      values.get('org.gnome.system.proxy.socks:host'),
      values.get('org.gnome.system.proxy.socks:port'),
    )
  );
}

const ALLOWED_KDE_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);

function normalizeKdeProxyEntry(
  rawValue: string | undefined,
  defaultScheme: 'http:' | 'socks5:',
): string | undefined {
  const trimmed = rawValue?.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return undefined;
  // KDE often stores proxy values as `http://127.0.0.1 7890` (space between host and port).
  let candidate: string;
  const spacePort = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)?([^\s/:@]+|\[[0-9a-fA-F:]+\])\s+(\d+)$/.exec(
    trimmed,
  );
  if (spacePort) {
    const scheme = (spacePort[1]?.toLowerCase() ?? `${defaultScheme}//`).replace(/\/\/$/, '');
    const proto = scheme === 'socks:' ? 'socks5:' : scheme;
    candidate = `${proto}//${spacePort[2]}:${spacePort[3]}`;
  } else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    candidate = trimmed.replace(/^socks:\/\//i, 'socks5://');
  } else {
    candidate = `${defaultScheme}//${trimmed}`;
  }
  if (/\s/.test(candidate)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }
  if (!ALLOWED_KDE_PROXY_PROTOCOLS.has(parsed.protocol)) return undefined;
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash)
    return undefined;
  if (parsed.pathname && parsed.pathname !== '/') return undefined;
  // Require an explicit port in 1..65535 (WHATWG URL clears `.port` for default 80/443).
  const authority = candidate.slice(candidate.indexOf('://') + 3).replace(/\/$/, '');
  const explicitPortMatch = /:(\d+)$/.exec(authority);
  if (!explicitPortMatch) return undefined;
  const port = Number.parseInt(explicitPortMatch[1]!, 10);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return undefined;
  return `${parsed.protocol}//${parsed.hostname}:${port}`;
}

/**
 * Parses KDE `~/.config/kioslaverc` `[Proxy Settings]` when `ProxyType=1` (manual).
 */
export function parseKdeKioslavercProxy(content: string): string | undefined {
  let inProxySection = false;
  const entries = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      inProxySection = line.slice(1, -1).trim() === 'Proxy Settings';
      continue;
    }
    if (!inProxySection) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    entries.set(key, val);
  }
  if (entries.get('ProxyType') !== '1') return undefined;
  return (
    normalizeKdeProxyEntry(entries.get('httpsProxy'), 'http:') ??
    normalizeKdeProxyEntry(entries.get('httpProxy'), 'http:') ??
    normalizeKdeProxyEntry(entries.get('socksProxy'), 'socks5:')
  );
}

async function readBoundedRegularText(filePath: string): Promise<string | undefined> {
  try {
    const info = await lstat(filePath);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.size === 0 ||
      info.size > MAX_KIOSLAVERC_BYTES
    ) {
      return undefined;
    }
    return await readFile(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function shouldProbeGnomeGsettings(env: NodeJS.ProcessEnv): boolean {
  const desktop = `${env.XDG_CURRENT_DESKTOP ?? ''} ${env.DESKTOP_SESSION ?? ''}`;
  return GNOME_DESKTOP_RE.test(desktop) || Boolean(env.DBUS_SESSION_BUS_ADDRESS?.trim());
}

/**
 * Detects an outbound proxy URL on Linux:
 * 1. Cached login-shell proxy env (`getCachedLinuxShellProxyEnv()`);
 * 2. KDE `kioslaverc` (fast bounded file read, zero subprocess);
 * 3. GNOME `gsettings` (single 500ms-capped query when desktop/D-Bus is present).
 */
export async function detectLinuxSystemProxyUrl(
  deps: LinuxSystemProxyDeps = {},
): Promise<string | undefined> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return undefined;

  const shellProxy = (deps.getShellProxyEnv ?? getCachedLinuxShellProxyEnv)();
  const fromShell =
    shellProxy.HTTPS_PROXY ??
    shellProxy.HTTP_PROXY ??
    shellProxy.ALL_PROXY ??
    shellProxy.https_proxy ??
    shellProxy.http_proxy ??
    shellProxy.all_proxy;
  if (fromShell) return fromShell;

  const useCache = Object.keys(deps).length === 0;
  const now = Date.now();
  if (useCache && cachedLinuxDesktopProxy && cachedLinuxDesktopProxy.expiresAt > now) {
    return cachedLinuxDesktopProxy.value;
  }

  const env = deps.env ?? process.env;
  const home = (deps.homedir ?? os.homedir)();
  const readFileText = deps.readFileText ?? readBoundedRegularText;
  const execFileAsync = deps.execFileAsync ?? defaultExecFileAsync;

  let resolved: string | undefined;
  const xdgConfig = env.XDG_CONFIG_HOME?.trim();
  const configDir =
    xdgConfig && path.isAbsolute(xdgConfig)
      ? xdgConfig
      : home.startsWith('/')
        ? path.posix.join(home, '.config')
        : path.join(home, '.config');
  const kioslavercPath = configDir.startsWith('/')
    ? path.posix.join(configDir, 'kioslaverc')
    : path.join(configDir, 'kioslaverc');

  const kdeText = await readFileText(kioslavercPath).catch(() => undefined);
  if (kdeText) {
    resolved = parseKdeKioslavercProxy(kdeText);
  }

  if (!resolved && shouldProbeGnomeGsettings(env)) {
    try {
      const { stdout } = await execFileAsync(
        'gsettings',
        ['list-recursively', 'org.gnome.system.proxy'],
        { timeout: GSETTINGS_TIMEOUT_MS, maxBuffer: GSETTINGS_MAX_BUFFER, env },
      );
      resolved = parseGnomeGsettingsProxy(stdout);
    } catch {
      resolved = undefined;
    }
  }

  if (useCache) {
    cachedLinuxDesktopProxy = { expiresAt: Date.now() + CACHE_TTL_MS, value: resolved };
  }
  return resolved;
}
