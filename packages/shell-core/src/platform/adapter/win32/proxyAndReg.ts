/**
 * Windows WinINET system proxy resolution (`reg.exe`) & installed Chromium browser discovery
 * (`App Paths` registry + Program Files/LOCALAPPDATA) — ZERO Electron imports, ZERO sync fs.
 */

import { stat } from 'node:fs/promises';
import path from 'node:path';
import {
  isLoopbackHost,
  matchesNoProxyHost,
  parseElectronResolveProxyResult,
  parseHttpTargetUrl,
  probeLoopbackTcpPort,
  resolveEnvProxyForUrl,
  sanitizeProxyUrl,
  splitNoProxy,
  type SanitizedProxyEndpoint,
} from '../sharedProxy';
import type { InstalledBrowserEntry, ProxyResolveOptions, ResolvedSystemProxyInfo } from '../types';
import { defaultWin32ExecFile, type Win32ExecFileFn } from './processJob';

const WININET_REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const WININET_CACHE_TTL_MS = 30_000;

export interface Win32ProxyAndRegDeps {
  readonly execFileFn?: Win32ExecFileFn;
  readonly probeLoopbackFn?: (host: string, port: number) => Promise<boolean>;
  readonly isRegularFileFn?: (filePath: string) => Promise<boolean>;
  readonly env?: NodeJS.ProcessEnv;
}

let cachedWinInetProxy:
  | { expiresAt: number; value: { endpoint?: SanitizedProxyEndpoint; noProxy: readonly string[] } }
  | undefined;

export function resetWin32ProxyCacheForTest(): void {
  cachedWinInetProxy = undefined;
}

export function resolveWindowsRegExecutable(env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
}

export function parseWinInetProxyServer(
  raw: string | undefined,
): SanitizedProxyEndpoint | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const parts = trimmed
    .split(';')
    .map((item) => item.trim())
    .filter(Boolean);
  let candidate: string | undefined;
  for (const key of ['https=', 'http=']) {
    const hit = parts.find((item) => item.toLowerCase().startsWith(key));
    if (hit) {
      candidate = hit.slice(key.length).trim();
      break;
    }
  }
  candidate ??= parts.find((item) => !item.includes('='));
  if (!candidate) return undefined;
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)
    ? candidate
    : `http://${candidate}`;
  return sanitizeProxyUrl(withScheme);
}

export function parseWinInetProxyOverride(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[;\s,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && entry.toLowerCase() !== '<local>');
}

async function defaultIsRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

export async function resolveWindowsSystemProxy(
  targetUrl: string,
  options: ProxyResolveOptions = {},
  deps: Win32ProxyAndRegDeps = {},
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
      const electronRaw = await options.resolveSessionProxy(parsedTarget.href);
      if (electronRaw !== undefined) {
        const parsed = parseElectronResolveProxyResult(electronRaw);
        if (parsed) {
          return { ...parsed, noProxy: envNoProxy, source: 'electron-session' };
        }
        if (/^\s*DIRECT\b/i.test(electronRaw)) return undefined;
      }
    } catch {
      // Fall through to WinINET registry probe.
    }
  }

  const useCache = !options.bypassCache && !deps.execFileFn && !deps.probeLoopbackFn;
  const now = Date.now();
  let wininet: { endpoint?: SanitizedProxyEndpoint; noProxy: readonly string[] } | undefined;

  if (useCache && cachedWinInetProxy && cachedWinInetProxy.expiresAt > now) {
    wininet = cachedWinInetProxy.value;
  } else {
    const execFn = deps.execFileFn ?? defaultWin32ExecFile;
    const probeLoopback = deps.probeLoopbackFn ?? probeLoopbackTcpPort;
    let endpoint: SanitizedProxyEndpoint | undefined;
    let overrideNoProxy: string[] = [];
    try {
      const { stdout } = await execFn(
        resolveWindowsRegExecutable(env),
        ['query', WININET_REG_KEY],
        { windowsHide: true, timeout: options.timeoutMs ?? 1_500 },
      );
      const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/m.exec(stdout);
      const serverMatch = /^\s*ProxyServer\s+REG_SZ\s+(.+)$/m.exec(stdout);
      const overrideMatch = /^\s*ProxyOverride\s+REG_SZ\s+(.+)$/m.exec(stdout);
      const enabled = enableMatch ? Number.parseInt(enableMatch[1]!, 16) !== 0 : false;
      overrideNoProxy = parseWinInetProxyOverride(overrideMatch?.[1]);
      const parsed = parseWinInetProxyServer(serverMatch?.[1]);
      if (parsed) {
        if (isLoopbackHost(parsed.host)) {
          if (await probeLoopback(parsed.host, parsed.port)) endpoint = parsed;
        } else if (enabled) {
          endpoint = parsed;
        }
      }
    } catch {
      endpoint = undefined;
    }
    wininet = { endpoint, noProxy: overrideNoProxy };
    if (useCache) {
      cachedWinInetProxy = { expiresAt: Date.now() + WININET_CACHE_TTL_MS, value: wininet };
    }
  }

  if (!wininet.endpoint) return undefined;
  const combinedNoProxy = [...new Set([...wininet.noProxy, ...envNoProxy])];
  if (matchesNoProxyHost(parsedTarget.hostname, combinedNoProxy)) {
    return undefined;
  }
  return {
    ...wininet.endpoint,
    noProxy: combinedNoProxy,
    source: 'wininet',
  };
}

function expandWindowsEnvVars(raw: string, env: NodeJS.ProcessEnv): string {
  return raw.replace(
    /%([^%]+)%/g,
    (full, name: string) => env[name] ?? env[name.toUpperCase()] ?? full,
  );
}

export function parseWindowsRegDefaultValue(
  output: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!output) return undefined;
  for (const line of output.split(/\r?\n/)) {
    const match = /\bREG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(line.trim());
    if (!match) continue;
    let candidate = match[1]!.trim();
    if (candidate.startsWith('"')) {
      const endQuote = candidate.indexOf('"', 1);
      candidate = endQuote > 0 ? candidate.slice(1, endQuote) : candidate.replace(/^"+|"+$/g, '');
    }
    candidate = expandWindowsEnvVars(candidate.trim(), env);
    if (candidate) return candidate;
  }
  return undefined;
}

const WIN_BROWSER_REG_SPECS: ReadonlyArray<{
  readonly backend: 'chrome' | 'edge' | 'brave';
  readonly exe: string;
  readonly label: string;
}> = [
  { backend: 'chrome', exe: 'chrome.exe', label: 'Google Chrome' },
  { backend: 'edge', exe: 'msedge.exe', label: 'Microsoft Edge' },
  { backend: 'brave', exe: 'brave.exe', label: 'Brave Browser' },
];

export async function queryWindowsInstalledBrowsers(
  deps: Win32ProxyAndRegDeps = {},
): Promise<readonly InstalledBrowserEntry[]> {
  const env = deps.env ?? process.env;
  const execFn = deps.execFileFn ?? defaultWin32ExecFile;
  const isRegularFile = deps.isRegularFileFn ?? defaultIsRegularFile;

  const results: InstalledBrowserEntry[] = [];
  const seen = new Set<string>();
  const pushIfValid = async (
    backend: 'chrome' | 'edge' | 'brave',
    candidate: string | undefined,
    label: string,
  ): Promise<void> => {
    if (!candidate) return;
    const key = candidate.toLowerCase();
    if (seen.has(key)) return;
    if (!(await isRegularFile(candidate))) return;
    seen.add(key);
    results.push({ backend, path: candidate, label });
  };

  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(
    (r): r is string => Boolean(r),
  );
  for (const root of roots) {
    await pushIfValid(
      'chrome',
      path.win32.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      'Google Chrome',
    );
    await pushIfValid(
      'edge',
      path.win32.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      'Microsoft Edge',
    );
    await pushIfValid(
      'brave',
      path.win32.join(root, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      'Brave Browser',
    );
  }

  const regExe = resolveWindowsRegExecutable(env);
  const queryRegKey = async (regKey: string): Promise<string | null> => {
    try {
      const { stdout } = await execFn(regExe, ['query', regKey, '/ve'], {
        windowsHide: true,
        timeout: 2_000,
      });
      return stdout ?? null;
    } catch {
      return null;
    }
  };

  const regHits = await Promise.all(
    WIN_BROWSER_REG_SPECS.map(async (spec) => {
      const [hkcu, hklm] = await Promise.all([
        queryRegKey(`HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${spec.exe}`),
        queryRegKey(`HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${spec.exe}`),
      ]);
      const parsed =
        parseWindowsRegDefaultValue(hkcu, env) ?? parseWindowsRegDefaultValue(hklm, env);
      return parsed ? { backend: spec.backend, path: parsed, label: spec.label } : null;
    }),
  );

  for (const hit of regHits) {
    if (hit) await pushIfValid(hit.backend, hit.path, hit.label);
  }

  return results;
}
