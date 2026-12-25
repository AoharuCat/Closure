/**
 * Managed Research Engine Sidecar bridge (SearXNG + Trafilatura + curl_cffi).
 *
 * Spawns the standalone `closure-research-engine` binary on demand, authenticates
 * loopback HTTP calls via per-launch `X-Closure-Token`, resolves Closure's active
 * outbound proxy in read-only mode when no explicit `proxyUrl` is passed, and guarantees
 * clean zero-zombie teardown via stdin EOF + cooperative `/shutdown` + kill fallback.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getLogger } from '@closure/shell-core/logger';
import {
  getActiveAppProxyState,
  getActiveSocks5BridgeUrl,
  getLastDetectedSystemProxy,
} from '@closure/shell-core/net/appProxyManager';
import { resolveProxyEndpointForTarget } from '@closure/shell-core/net/proxyRules';
import { resolveAuthProxy } from '@closure/pi-runtime-host/auth/authProxyFetch';

export interface ManagedSearchHit {
  title: string;
  url: string;
  snippet: string;
  engine: string;
  score?: number;
}

export interface ManagedSearchResult {
  ok: boolean;
  hits: ManagedSearchHit[];
  enginesUsed?: string[];
  elapsedMs?: number;
  error?: string;
}

export interface ManagedFetchResult {
  ok: boolean;
  status?: number;
  finalUrl?: string;
  contentType?: string;
  charset?: string;
  html?: string;
  challengeDetected?: boolean;
  elapsedMs?: number;
  error?: string;
}

export interface ManagedExtractResult {
  ok: boolean;
  markdown?: string;
  title?: string;
  author?: string;
  date?: string;
  language?: string;
  siteName?: string;
  wordCount?: number;
  elapsedMs?: number;
  error?: string;
}

interface RunningEngineHandle {
  readonly child: ChildProcess;
  readonly port: number;
  readonly token: string;
  readonly binaryPath: string;
  exited: boolean;
}

export interface ManagedResearchEngineTestOverrides {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly resourcesPath?: string;
  readonly homeDir?: string;
  readonly devResourcesRoots?: readonly string[];
  readonly existsSync?: (target: string) => boolean;
  readonly isFileSync?: (target: string) => boolean;
  readonly spawn?: typeof spawn;
  readonly fetch?: typeof globalThis.fetch;
  readonly resolveDefaultProxy?: (targetUrl: string) => Promise<string | undefined>;
  readonly startupTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_STOP_TIMEOUT_MS = 2_500;
const DEFAULT_SEARCH_TIMEOUT_MS = 20_000;
const DEFAULT_FETCH_TIMEOUT_MS = 20_000;
const DEFAULT_EXTRACT_TIMEOUT_MS = 15_000;
const RESEARCH_ENGINE_CACHE_SUBDIR = 'research-engine-0.5.0';

let activeHandle: RunningEngineHandle | null = null;
let startingPromise: Promise<{ port: number; token: string } | null> | null = null;
let stoppingPromise: Promise<void> | null = null;
let testOverrides: ManagedResearchEngineTestOverrides | null = null;

/** Test-only DI seam for deterministic unit testing without spawning real binaries. */
export function __setManagedResearchEngineTestOverrides(
  overrides: ManagedResearchEngineTestOverrides | null,
): void {
  testOverrides = overrides;
}

/** Test-only state reset helper (caller should await `stopManagedResearchEngine()` first). */
export function __resetManagedResearchEngineStateForTests(): void {
  activeHandle = null;
  startingPromise = null;
  stoppingPromise = null;
  testOverrides = null;
}

function getPlatform(): NodeJS.Platform {
  return testOverrides?.platform ?? process.platform;
}

function getBinaryFilename(): string {
  return getPlatform() === 'win32' ? 'closure-research-engine.exe' : 'closure-research-engine';
}

function isRegularFile(filePath: string): boolean {
  if (testOverrides?.isFileSync) {
    return testOverrides.isFileSync(filePath);
  }
  const checkExists = testOverrides?.existsSync ?? existsSync;
  if (!checkExists(filePath)) return false;
  if (testOverrides?.existsSync) {
    // When only existsSync is mocked in unit tests, treat true as a valid file.
    return true;
  }
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Returns candidate paths in strict lookup order:
 * 1. `CLOSURE_RESEARCH_ENGINE_BIN` env override
 * 2. `path.join(process.resourcesPath, 'research-engine', binName)`
 * 3. Dev `apps/desktop/client/shell/resources/research-engine/<binName>`
 * 4. Local cache `~/.cache/closure-local-runtimes/research-engine-0.5.0/<binName>`
 */
export function getManagedResearchEngineBinaryCandidates(): string[] {
  const env = testOverrides?.env ?? process.env;
  const binName = getBinaryFilename();
  const candidates: string[] = [];

  const envBin = env.CLOSURE_RESEARCH_ENGINE_BIN?.trim();
  if (envBin) {
    candidates.push(envBin);
  }

  const resourcesPath =
    testOverrides && 'resourcesPath' in testOverrides
      ? testOverrides.resourcesPath
      : (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath === 'string' && resourcesPath.trim().length > 0) {
    candidates.push(path.join(resourcesPath, 'research-engine', binName));
  }

  const devRoots = testOverrides?.devResourcesRoots ?? [
    // Source layout: apps/desktop/client/shell/main/research -> ../../resources
    path.resolve(__dirname, '..', '..', 'resources'),
    // Built layout: apps/desktop/client/shell/dist/main -> ../../resources
    path.resolve(__dirname, '..', '..', 'resources'),
    // Fallback from CWD if launched from repo root
    path.resolve(process.cwd(), 'apps', 'desktop', 'client', 'shell', 'resources'),
  ];
  const seen = new Set<string>(candidates.map((p) => path.resolve(p)));
  for (const root of devRoots) {
    const candidate = path.join(root, 'research-engine', binName);
    const key = path.resolve(candidate);
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(candidate);
    }
  }

  const homeDir = testOverrides?.homeDir ?? os.homedir();
  const cacheCandidate = path.join(
    homeDir,
    '.cache',
    'closure-local-runtimes',
    RESEARCH_ENGINE_CACHE_SUBDIR,
    binName,
  );
  const cacheKey = path.resolve(cacheCandidate);
  if (!seen.has(cacheKey)) {
    candidates.push(cacheCandidate);
  }

  return candidates;
}

export function resolveManagedResearchEngineBinaryPath(): string | null {
  for (const candidate of getManagedResearchEngineBinaryCandidates()) {
    if (isRegularFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function isManagedResearchEngineAvailable(): boolean {
  return resolveManagedResearchEngineBinaryPath() !== null;
}

function safeLogWarn(meta: Record<string, unknown>, msg: string): void {
  try {
    getLogger().warn(meta, msg);
  } catch {
    // Ignore logger unavailability in isolated unit tests
  }
}

function safeLogInfo(meta: Record<string, unknown>, msg: string): void {
  try {
    getLogger().info(meta, msg);
  } catch {
    // Ignore logger unavailability in isolated unit tests
  }
}

async function resolveDefaultOutboundProxyUrl(targetUrl: string): Promise<string | undefined> {
  if (testOverrides?.resolveDefaultProxy) {
    try {
      return await testOverrides.resolveDefaultProxy(targetUrl);
    } catch {
      return undefined;
    }
  }

  try {
    const appState = getActiveAppProxyState();
    const mode = appState.config.proxyMode;
    if (mode === 'off') {
      return undefined;
    }
    if (mode === 'custom') {
      const resolved = resolveProxyEndpointForTarget(appState.config, targetUrl);
      if (resolved.mode === 'direct') {
        return undefined;
      }
      if (resolved.mode === 'proxy' && resolved.endpoint) {
        if (resolved.endpoint.isSocks5) {
          const bridgeUrl = getActiveSocks5BridgeUrl(resolved.endpoint.sanitizedUrl);
          if (bridgeUrl) return bridgeUrl;
        }
        return resolved.endpoint.sanitizedUrl;
      }
    }
    const detected = getLastDetectedSystemProxy();
    if (detected) {
      return detected;
    }
    const authRes = await resolveAuthProxy(targetUrl, { requireHttps: false });
    if (authRes.mode === 'proxy' && authRes.proxyUrl) {
      return authRes.proxyUrl;
    }
    if (authRes.mode === 'system-fetch' && authRes.proxyUrl) {
      return authRes.proxyUrl;
    }
  } catch {
    // Best-effort read-only proxy lookup; fall back to direct.
  }
  return undefined;
}

function parseHandshakeLine(line: string): { port: number; token: string } | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as { port?: unknown; token?: unknown };
    const port = typeof parsed.port === 'number' ? parsed.port : Number(parsed.port);
    const token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
    if (Number.isInteger(port) && port >= 1 && port <= 65535 && token.length >= 16) {
      return { port, token };
    }
  } catch {
    return null;
  }
  return null;
}

function waitForProcessExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (exited: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('close', onExit);
      resolve(exited);
    };
    const onExit = () => done(true);
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref?.();
    child.once('exit', onExit);
    child.once('close', onExit);
  });
}

async function spawnSidecar(binaryPath: string): Promise<RunningEngineHandle | null> {
  const spawnFn = testOverrides?.spawn ?? spawn;
  const startupTimeoutMs = testOverrides?.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const env = testOverrides?.env ?? process.env;

  let child: ChildProcess;
  try {
    child = spawnFn(binaryPath, [], {
      cwd: path.dirname(binaryPath),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...env,
        PYTHONUNBUFFERED: '1',
      },
    });
  } catch (err) {
    safeLogWarn(
      { binaryPath, err: err instanceof Error ? err.message : String(err) },
      'managed-research-engine: failed to spawn sidecar',
    );
    return null;
  }

  // Keep stdin open so parent process crash/exit automatically closes stdin -> sidecar EOF exit.
  child.stdin?.on('error', () => {
    // Ignore EPIPE when child exits unexpectedly.
  });

  const stderrTail: string[] = [];
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    const text = chunk.trim();
    if (!text) return;
    stderrTail.push(text.slice(0, 400));
    if (stderrTail.length > 10) stderrTail.shift();
  });

  const handshake = await new Promise<{ port: number; token: string } | null>((resolve) => {
    let settled = false;
    let buffer = '';

    const finish = (result: { port: number; token: string } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.off('error', onError);
      child.off('exit', onExit);
      resolve(result);
    };

    const onData = (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const parsed = parseHandshakeLine(line);
        if (parsed) {
          finish(parsed);
          return;
        }
        newlineIdx = buffer.indexOf('\n');
      }
      if (buffer.length > 16_384) {
        safeLogWarn({ binaryPath }, 'managed-research-engine: stdout handshake exceeded limit');
        finish(null);
      }
    };

    const onError = (err: Error) => {
      safeLogWarn(
        { binaryPath, err: err.message },
        'managed-research-engine: child error during startup',
      );
      finish(null);
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      safeLogWarn(
        { binaryPath, code, signal, stderr: stderrTail.join(' | ').slice(0, 600) },
        'managed-research-engine: exited before handshake',
      );
      finish(null);
    };

    const timer = setTimeout(() => {
      safeLogWarn(
        { binaryPath, startupTimeoutMs, stderr: stderrTail.join(' | ').slice(0, 600) },
        'managed-research-engine: startup handshake timed out',
      );
      finish(null);
    }, startupTimeoutMs);
    timer.unref?.();

    child.stdout?.on('data', onData);
    child.once('error', onError);
    child.once('exit', onExit);
  });

  if (!handshake) {
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    try {
      child.kill();
    } catch {
      // ignore
    }
    return null;
  }

  const handle: RunningEngineHandle = {
    child,
    port: handshake.port,
    token: handshake.token,
    binaryPath,
    exited: false,
  };

  child.once('exit', () => {
    handle.exited = true;
    if (activeHandle === handle) {
      activeHandle = null;
    }
  });

  safeLogInfo({ port: handle.port, pid: child.pid }, 'managed-research-engine: sidecar ready');
  return handle;
}

export async function ensureManagedResearchEngineStarted(): Promise<{
  port: number;
  token: string;
} | null> {
  if (stoppingPromise) {
    await stoppingPromise;
  }
  if (activeHandle && !activeHandle.exited) {
    return { port: activeHandle.port, token: activeHandle.token };
  }
  if (startingPromise) {
    return startingPromise;
  }

  const binaryPath = resolveManagedResearchEngineBinaryPath();
  if (!binaryPath) {
    return null;
  }

  const flight = (async (): Promise<{ port: number; token: string } | null> => {
    const handle = await spawnSidecar(binaryPath);
    if (!handle) {
      return null;
    }
    activeHandle = handle;
    return { port: handle.port, token: handle.token };
  })();

  startingPromise = flight;
  try {
    return await flight;
  } finally {
    if (startingPromise === flight) {
      startingPromise = null;
    }
  }
}

async function postSidecarJson<TResponse>(
  route: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ ok: true; data: TResponse } | { ok: false; error: string }> {
  const conn = await ensureManagedResearchEngineStarted();
  if (!conn) {
    return { ok: false, error: 'managed-research-engine-unavailable' };
  }

  const fetchFn = testOverrides?.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const boundedTimeoutMs = Math.max(1_000, Math.min(timeoutMs, 90_000));
  const timer = setTimeout(
    () => controller.abort(new Error(`sidecar request timeout (${boundedTimeoutMs}ms)`)),
    boundedTimeoutMs,
  );
  timer.unref?.();

  try {
    const response = await fetchFn(`http://127.0.0.1:${conn.port}${route}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Closure-Token': conn.token,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, error: `invalid-sidecar-json (HTTP ${response.status})` };
    }

    if (!response.ok) {
      const errMsg =
        parsed && typeof parsed === 'object' && 'error' in parsed
          ? String((parsed as { error?: unknown }).error)
          : `HTTP ${response.status}`;
      return { ok: false, error: errMsg };
    }

    return { ok: true, data: parsed as TResponse };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function searchViaManagedEngine(params: {
  query: string;
  engines?: string[];
  categories?: string[];
  language?: string;
  maxResults?: number;
  timeoutMs?: number;
  proxyUrl?: string;
}): Promise<ManagedSearchResult> {
  const query = params.query?.trim() ?? '';
  if (!query) {
    return { ok: false, hits: [], error: 'query is required' };
  }
  const timeoutMs = params.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS;
  const proxyUrl =
    params.proxyUrl?.trim() || (await resolveDefaultOutboundProxyUrl('https://www.bing.com/'));

  const res = await postSidecarJson<ManagedSearchResult>(
    '/search',
    {
      query,
      ...(params.engines ? { engines: params.engines } : {}),
      ...(params.categories ? { categories: params.categories } : {}),
      ...(params.language ? { language: params.language } : {}),
      ...(params.maxResults !== undefined ? { maxResults: params.maxResults } : {}),
      timeoutMs,
      ...(proxyUrl ? { proxyUrl } : {}),
    },
    timeoutMs + 4_000,
  );

  if (!res.ok) {
    return { ok: false, hits: [], error: res.error };
  }
  const data = res.data;
  return {
    ok: Boolean(data.ok),
    hits: Array.isArray(data.hits) ? data.hits : [],
    ...(Array.isArray(data.enginesUsed) ? { enginesUsed: data.enginesUsed } : {}),
    ...(typeof data.elapsedMs === 'number' ? { elapsedMs: data.elapsedMs } : {}),
    ...(typeof data.error === 'string' ? { error: data.error } : {}),
  };
}

export async function fetchViaManagedEngine(params: {
  url: string;
  timeoutMs?: number;
  impersonate?: string;
  headers?: Record<string, string>;
  proxyUrl?: string;
  maxBytes?: number;
}): Promise<ManagedFetchResult> {
  const url = params.url?.trim() ?? '';
  if (!url) {
    return { ok: false, error: 'url is required' };
  }
  const timeoutMs = params.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const proxyUrl = params.proxyUrl?.trim() || (await resolveDefaultOutboundProxyUrl(url));

  const res = await postSidecarJson<ManagedFetchResult>(
    '/fetch',
    {
      url,
      timeoutMs,
      ...(params.impersonate ? { impersonate: params.impersonate } : {}),
      ...(params.headers ? { headers: params.headers } : {}),
      ...(proxyUrl ? { proxyUrl } : {}),
      ...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
    },
    timeoutMs + 4_000,
  );

  if (!res.ok) {
    return { ok: false, error: res.error };
  }
  return res.data;
}

export async function extractViaManagedEngine(params: {
  html: string;
  url: string;
  includeTables?: boolean;
  includeLinks?: boolean;
  favorRecall?: boolean;
  timeoutMs?: number;
}): Promise<ManagedExtractResult> {
  if (!params.html || !params.html.trim()) {
    return { ok: false, error: 'html is required' };
  }
  const timeoutMs = params.timeoutMs ?? DEFAULT_EXTRACT_TIMEOUT_MS;

  const res = await postSidecarJson<ManagedExtractResult>(
    '/extract',
    {
      html: params.html,
      url: params.url,
      ...(params.includeTables !== undefined ? { includeTables: params.includeTables } : {}),
      ...(params.includeLinks !== undefined ? { includeLinks: params.includeLinks } : {}),
      ...(params.favorRecall !== undefined ? { favorRecall: params.favorRecall } : {}),
    },
    timeoutMs + 2_000,
  );

  if (!res.ok) {
    return { ok: false, error: res.error };
  }
  return res.data;
}

export async function stopManagedResearchEngine(): Promise<void> {
  if (stoppingPromise) {
    return stoppingPromise;
  }

  const runStop = async (): Promise<void> => {
    if (startingPromise) {
      await startingPromise.catch(() => null);
    }
    const handle = activeHandle;
    activeHandle = null;
    if (!handle || handle.exited) {
      return;
    }

    const fetchFn = testOverrides?.fetch ?? globalThis.fetch;
    const stopTimeoutMs = testOverrides?.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;

    // 1. Cooperative HTTP /shutdown (best-effort, bounded)
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 800);
      timer.unref?.();
      try {
        await fetchFn(`http://127.0.0.1:${handle.port}/shutdown`, {
          method: 'POST',
          headers: { 'X-Closure-Token': handle.token },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Fall through to stdin EOF & kill
    }

    // 2. Close stdin pipe -> triggers immediate stdin-EOF zero-zombie shutdown in server.py
    try {
      handle.child.stdin?.end();
    } catch {
      // ignore
    }

    const exitedGracefully = await waitForProcessExit(handle.child, stopTimeoutMs);
    if (!exitedGracefully) {
      try {
        handle.child.kill('SIGTERM');
      } catch {
        // ignore
      }
      const exitedAfterTerm = await waitForProcessExit(handle.child, 600);
      if (!exitedAfterTerm) {
        try {
          handle.child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }
    handle.exited = true;
  };

  const flight = runStop();
  stoppingPromise = flight;
  try {
    await flight;
  } finally {
    if (stoppingPromise === flight) {
      stoppingPromise = null;
    }
  }
}
