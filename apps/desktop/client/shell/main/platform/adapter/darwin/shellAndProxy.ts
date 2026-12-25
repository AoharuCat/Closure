/**
 * macOS (`darwin`) `scutil --proxy` resolver, Gatekeeper `com.apple.quarantine` inspection,
 * and browser bundle discovery (plus re-exports of `shellPath.ts`) — ZERO Electron imports.
 */

import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  matchesNoProxyHost,
  parseElectronResolveProxyResult,
  parseHttpTargetUrl,
  resolveEnvProxyForUrl,
  sanitizeProxyUrl,
  splitNoProxy,
} from '../sharedProxy';
import type {
  InstalledBrowserEntry,
  ProxyResolveOptions,
  QuarantineInspectResult,
  ResolvedSystemProxyInfo,
  SystemProxyProtocol,
} from '../types';
import {
  buildDarwinStaticToolchainPaths,
  defaultDarwinExecFile,
  defaultDarwinIsFile,
  getCachedDarwinHydratedPath,
  hydrateDarwinProcessPath,
  parsePathHelperOutput,
  resetDarwinShellPathCacheForTest,
  type DarwinExecFileFn,
  type DarwinShellPathDeps,
} from './shellPath';

const DEFAULT_PROXY_PROBE_TIMEOUT_MS = 1_500;
const SCUTIL_CACHE_TTL_MS = 15_000;
const MACOS_XATTR_BIN = '/usr/bin/xattr';
export const MACOS_QUARANTINE_ATTR = 'com.apple.quarantine';

export const DARWIN_BROWSER_APP_SPECS: ReadonlyArray<{
  readonly backend: 'chrome' | 'edge' | 'brave';
  readonly bundle: string;
  readonly executableName: string;
  readonly label: string;
}> = Object.freeze([
  {
    backend: 'chrome',
    bundle: 'Google Chrome.app',
    executableName: 'Google Chrome',
    label: 'Google Chrome',
  },
  { backend: 'chrome', bundle: 'Chromium.app', executableName: 'Chromium', label: 'Chromium' },
  {
    backend: 'edge',
    bundle: 'Microsoft Edge.app',
    executableName: 'Microsoft Edge',
    label: 'Microsoft Edge',
  },
  {
    backend: 'brave',
    bundle: 'Brave Browser.app',
    executableName: 'Brave Browser',
    label: 'Brave Browser',
  },
  { backend: 'chrome', bundle: 'Arc.app', executableName: 'Arc', label: 'Arc' },
  { backend: 'chrome', bundle: 'Vivaldi.app', executableName: 'Vivaldi', label: 'Vivaldi' },
]);

export interface ParsedScutilProxyConfig {
  readonly httpProxy?: string;
  readonly httpsProxy?: string;
  readonly socksProxy?: string;
  readonly exceptionsList: readonly string[];
}

export type DarwinShellAndProxyDeps = DarwinShellPathDeps;

let cachedScutilConfig: { expiresAt: number; value: ParsedScutilProxyConfig } | undefined;

export function resetDarwinShellAndProxyCacheForTest(): void {
  cachedScutilConfig = undefined;
  resetDarwinShellPathCacheForTest();
}

export function parseScutilProxyOutput(stdout: string): ParsedScutilProxyConfig {
  const kv = new Map<string, string>();
  const exceptionsList: string[] = [];
  let inExceptions = false;

  for (const rawLine of stdout.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    line = line.replace(/^<dictionary>\s*\{\s*/, '');
    if (!line) continue;
    if (inExceptions) {
      if (line === '}') {
        inExceptions = false;
        continue;
      }
      const closing = line.endsWith('}');
      const entryLine = closing ? line.slice(0, -1).trim() : line;
      const exMatch = /^\d+\s*:\s*(.+)$/.exec(entryLine);
      if (exMatch?.[1]) {
        const entry = exMatch[1].trim();
        if (entry && !/[\0\r\n]/.test(entry)) exceptionsList.push(entry);
      }
      if (closing) inExceptions = false;
      continue;
    }
    const exHeader = /^ExceptionsList\s*:\s*<array>\s*\{(.*)$/.exec(line);
    if (exHeader) {
      inExceptions = true;
      const rest = exHeader[1]?.trim() ?? '';
      if (rest) {
        const closing = rest.endsWith('}');
        const entryLine = closing ? rest.slice(0, -1).trim() : rest;
        const exMatch = /^\d+\s*:\s*(.+)$/.exec(entryLine);
        if (exMatch?.[1]) {
          const entry = exMatch[1].trim();
          if (entry && !/[\0\r\n]/.test(entry)) exceptionsList.push(entry);
        }
        if (closing) inExceptions = false;
      }
      continue;
    }
    const kvMatch = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line);
    if (kvMatch?.[1] && kvMatch[2] !== undefined) {
      kv.set(kvMatch[1], kvMatch[2].replace(/\s*\}\s*$/, '').trim());
    }
  }

  const buildUrl = (
    enableKey: string,
    hostKey: string,
    portKey: string,
    scheme: SystemProxyProtocol,
  ): string | undefined => {
    if (kv.get(enableKey) !== '1') return undefined;
    const host = kv.get(hostKey)?.trim();
    const port = kv.get(portKey)?.trim();
    if (!host || !port) return undefined;
    const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    return sanitizeProxyUrl(`${scheme}//${formattedHost}:${port}`)?.url;
  };

  return {
    httpProxy: buildUrl('HTTPEnable', 'HTTPProxy', 'HTTPPort', 'http:'),
    httpsProxy: buildUrl('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort', 'http:'),
    socksProxy: buildUrl('SOCKSEnable', 'SOCKSProxy', 'SOCKSPort', 'socks5:'),
    exceptionsList,
  };
}

export async function resolveDarwinSystemProxy(
  targetUrl: string,
  options: ProxyResolveOptions = {},
  deps: DarwinShellAndProxyDeps = {},
): Promise<ResolvedSystemProxyInfo | undefined> {
  const parsedTarget = parseHttpTargetUrl(targetUrl);
  if (!parsedTarget) return undefined;

  const env = options.env ?? deps.env ?? process.env;
  const envNoProxy = splitNoProxy(env.NO_PROXY ?? env.no_proxy);

  if (options.resolveSessionProxy) {
    try {
      const raw = await options.resolveSessionProxy(parsedTarget.href);
      if (raw !== undefined) {
        const parsed = parseElectronResolveProxyResult(raw);
        if (parsed) return { ...parsed, noProxy: envNoProxy, source: 'electron-session' };
        if (/^\s*DIRECT\b/i.test(raw)) return undefined;
      }
    } catch {
      // Fall through to env / scutil.
    }
  }

  if (!options.skipEnv) {
    const fromEnv = resolveEnvProxyForUrl(parsedTarget, env);
    if (fromEnv) return fromEnv;
  }

  const useCache = !options.bypassCache && !deps.execFileFn;
  const now = Date.now();
  let scutil: ParsedScutilProxyConfig | undefined;
  if (useCache && cachedScutilConfig && cachedScutilConfig.expiresAt > now) {
    scutil = cachedScutilConfig.value;
  } else {
    const execFn = deps.execFileFn ?? defaultDarwinExecFile;
    try {
      const { stdout } = await execFn('/usr/sbin/scutil', ['--proxy'], {
        timeout: options.timeoutMs ?? DEFAULT_PROXY_PROBE_TIMEOUT_MS,
      });
      scutil = parseScutilProxyOutput(stdout);
      if (useCache) {
        cachedScutilConfig = { expiresAt: Date.now() + SCUTIL_CACHE_TTL_MS, value: scutil };
      }
    } catch {
      return undefined;
    }
  }

  const combinedNoProxy = [...new Set([...scutil.exceptionsList, ...envNoProxy])];
  if (matchesNoProxyHost(parsedTarget.hostname, combinedNoProxy)) return undefined;

  const preferredUrl =
    parsedTarget.protocol === 'https:'
      ? (scutil.httpsProxy ?? scutil.httpProxy ?? scutil.socksProxy)
      : (scutil.httpProxy ?? scutil.httpsProxy ?? scutil.socksProxy);
  const parsed = sanitizeProxyUrl(preferredUrl);
  if (!parsed) return undefined;
  return { ...parsed, noProxy: combinedNoProxy, source: 'scutil' };
}

export async function inspectDarwinQuarantine(
  filePath: string,
  deps: DarwinShellAndProxyDeps = {},
): Promise<QuarantineInspectResult> {
  if (!filePath.trim()) return { quarantined: false };
  const execFn = deps.execFileFn ?? defaultDarwinExecFile;
  try {
    const { stdout } = await execFn(MACOS_XATTR_BIN, ['-p', MACOS_QUARANTINE_ATTR, filePath], {
      timeout: 2_000,
    });
    const attrValue = stdout.trim();
    if (!attrValue) return { quarantined: false };
    const quoted = `'${filePath.replace(/'/g, `'\\''`)}'`;
    const command = `xattr -dr ${MACOS_QUARANTINE_ATTR} ${quoted}`;
    const guidance =
      `macOS Gatekeeper 已隔离 ${filePath}（存在 ${MACOS_QUARANTINE_ATTR} 扩展属性），系统阻止了该可执行文件启动。` +
      `请在确认文件来源可信后，于「终端」运行以下命令解除隔离并重试：${command}`;
    return { quarantined: true, attrValue, command, guidance };
  } catch {
    return { quarantined: false };
  }
}

export async function queryDarwinInstalledBrowsers(
  deps: DarwinShellAndProxyDeps = {},
): Promise<readonly InstalledBrowserEntry[]> {
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? env.HOME ?? os.homedir();
  const isFileFn = deps.isFileFn ?? defaultDarwinIsFile;
  const readFileFn = deps.readFileFn ?? ((p) => readFile(p, 'utf8'));
  const appRoots = ['/Applications', path.posix.join(homeDir.replace(/\\/g, '/'), 'Applications')];

  const results: InstalledBrowserEntry[] = [];
  const seen = new Set<string>();
  for (const root of appRoots) {
    for (const spec of DARWIN_BROWSER_APP_SPECS) {
      const bundlePath = path.posix.join(root, spec.bundle);
      const macosDir = path.posix.join(bundlePath, 'Contents', 'MacOS');
      let resolvedExe = path.posix.join(macosDir, spec.executableName);
      try {
        const plistText = await readFileFn(path.posix.join(bundlePath, 'Contents', 'Info.plist'));
        const m = /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>\s*([^<]+?)\s*<\/string>/i.exec(
          plistText,
        );
        const execName = m?.[1]?.trim();
        if (execName && !execName.includes('/') && !execName.includes('\\')) {
          const fromPlist = path.posix.join(macosDir, execName);
          if (await isFileFn(fromPlist)) resolvedExe = fromPlist;
        }
      } catch {
        // Fall back to default bundle executable name.
      }
      if (!(await isFileFn(resolvedExe))) continue;
      const key = resolvedExe.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({ backend: spec.backend, path: resolvedExe, label: spec.label });
    }
  }
  return results;
}

export {
  buildDarwinStaticToolchainPaths,
  getCachedDarwinHydratedPath,
  hydrateDarwinProcessPath,
  parsePathHelperOutput,
};
export type { DarwinExecFileFn };
