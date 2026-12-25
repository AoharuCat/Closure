import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import {
  getLinuxStaticUserBinDirs,
  mergeLinuxPathWithUserBins,
} from '@closure/shell-core/platform/adapter/linux/shellEnv';
import { getCachedDarwinHydratedPath as getHydratedPosixPath } from '@closure/shell-core/platform/adapter/darwin/shellPath';
import { probeDarwinExternalCliCredentials } from '@closure/shell-core/platform/adapter/darwin/keychainAndPath';
import { resolveDarwinSystemProxy as resolveMacosSystemProxy } from '@closure/shell-core/platform/adapter/darwin/shellAndProxy';
import { buildCliProxyEnvOverlay as buildCliProxyEnv } from '@closure/shell-core/platform/adapter/sharedProxy';
import type {
  ExternalCliCredentialProbe as ClaudeCodeKeychainProbeResult,
  ResolvedSystemProxyInfo,
} from '@closure/shell-core/platform/adapter/types';

const probeClaudeCodeKeychainCredentials = () =>
  process.platform === 'darwin'
    ? probeDarwinExternalCliCredentials('claude-code')
    : Promise.resolve<ClaudeCodeKeychainProbeResult>({
        tool: 'claude-code',
        found: false,
        reason: 'unsupported-platform',
      });
import { abortable, abortError, bounded, closeClaudeResources } from './process';

export const CLAUDE_SDK_VERSION = '0.3.278';
export const CLAUDE_CLI_VERSION = '2.1.278';
export interface ClaudeImageRequestSource {
  readonly endpoint: string;
  readonly authentication: Readonly<{ header: 'authorization' | 'x-api-key'; value: string }>;
  readonly companionAuthentication?: Readonly<{ header: 'x-api-key'; value: string }>;
}
export interface ClaudeProfile {
  cwd: string;
  env: Record<string, string>;
  identity: string;
  /** Invocation transport only; raw credentials stay in memory, never DTO/history/logs. */
  readonly imageRequestSource?: ClaudeImageRequestSource;
  configuration?: {
    configurationSource: 'cli-login' | 'api-config';
    authenticationMethod?: 'cli-session' | 'api-key' | 'auth-token';
    configurationEndpoint?: string;
  };
  close(): Promise<void>;
  /** Private, memory-only effective source witness; never a native/renderer DTO. */
  assertCurrent?(signal: AbortSignal): Promise<void>;
}
export interface ClaudeConfigurationSources {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Optional injectable macOS Keychain probe (defaults to `probeClaudeCodeKeychainCredentials` on `darwin`). */
  probeKeychain?: () => Promise<ClaudeCodeKeychainProbeResult>;
  /** Optional injectable system proxy resolver (defaults to Electron/`scutil` OS proxy on `darwin`). */
  resolveProxy?: (targetUrl: string) => Promise<ResolvedSystemProxyInfo | undefined>;
}
const API_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_MODEL',
  'ANTHROPIC_CUSTOM_MODEL_OPTION',
  'ANTHROPIC_CUSTOM_MODEL_OPTION_NAME',
  'ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION',
  'ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES',
  ...['FABLE', 'HAIKU', 'OPUS', 'SONNET'].flatMap((role) =>
    ['', '_NAME', '_DESCRIPTION', '_SUPPORTED_CAPABILITIES'].map(
      (suffix) => `ANTHROPIC_DEFAULT_${role}_MODEL${suffix}`,
    ),
  ),
];
function apiEnvironment(source: Record<string, unknown>): Record<string, string> {
  const selected: Record<string, string> = {};
  for (const key of API_ENV_KEYS) {
    const value = source[key];
    if (value === undefined || value === '') continue;
    if (typeof value !== 'string' || value.length > 8192 || /[\r\n\0]/.test(value))
      throw new Error('claude-cli-api-config-invalid');
    selected[key] = value;
  }
  return selected;
}
type SourceStamp = { path: string; dev: number; ino: number; birthtimeMs: number };
async function configuration(
  file: string,
  stamps?: SourceStamp[],
): Promise<Record<string, unknown>> {
  const before = await lstat(file);
  const contents = await regularFile(file, 64 * 1024);
  const after = await lstat(file);
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.mtimeMs !== after.mtimeMs ||
    before.size !== after.size
  )
    throw new Error('claude-cli-source-unstable');
  stamps?.push({
    path: await realpath(file),
    dev: after.dev,
    ino: after.ino,
    birthtimeMs: after.birthtimeMs,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents.toString('utf8'));
  } catch {
    throw new Error('claude-cli-auth-reference-invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('claude-cli-auth-reference-invalid');
  return parsed as Record<string, unknown>;
}
async function optionalConfiguration(
  file: string,
  stamps?: SourceStamp[],
): Promise<Record<string, unknown> | undefined> {
  try {
    return await configuration(file, stamps);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}
function settingsEnvironment(settings: Record<string, unknown>): Record<string, string> {
  const env = settings.env;
  if (env !== undefined && (!env || typeof env !== 'object' || Array.isArray(env)))
    throw new Error('claude-cli-api-config-invalid');
  const selected = apiEnvironment((env ?? {}) as Record<string, unknown>);
  if (!selected.ANTHROPIC_MODEL && typeof settings.model === 'string')
    selected.ANTHROPIC_MODEL = settings.model;
  return apiEnvironment(selected);
}
const CLAUDE_LOOPBACK_NO_PROXY = ['127.0.0.1', 'localhost', '::1'] as const;
const CLAUDE_PROXY_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
] as const;
const CLAUDE_CA_KEYS = ['SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'] as const;
const CLAUDE_LOCALE_KEYS = ['LANG', 'LC_ALL', 'LC_CTYPE'] as const;
function sanitizeClaudeProxyUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.length > 512 || !/^[!-~]+$/.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(parsed.protocol)) return undefined;
  const port =
    parsed.port === ''
      ? parsed.protocol === 'http:'
        ? 80
        : parsed.protocol === 'https:'
          ? 443
          : 0
      : Number(parsed.port);
  if (!parsed.hostname || !Number.isSafeInteger(port) || port < 1 || port > 65535) return undefined;
  return trimmed;
}
function mergeClaudeLoopbackNoProxy(raw: string | undefined): string {
  const extra = (raw ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v.length > 0 && v.length <= 128 && /^[A-Za-z0-9._:*[\]/-]+$/.test(v));
  return [...new Set([...CLAUDE_LOOPBACK_NO_PROXY, ...extra])].join(',');
}
export function claudeEnvironment(
  cwd: string,
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of [
    'SystemRoot',
    'WINDIR',
    'COMSPEC',
    'PATH',
    'PATHEXT',
    ...(platform === 'linux' ? [] : ['LANG', 'LC_ALL']),
  ]) {
    if (source[key]) env[key] = source[key]!;
  }
  if (platform === 'linux') {
    for (const key of CLAUDE_LOCALE_KEYS) {
      const value = source[key];
      if (
        value &&
        value.length <= 128 &&
        !/[\0\r\n]/.test(value) &&
        !/^\s*\(\s*\)\s*\{/.test(value)
      )
        env[key] = value;
    }
    for (const key of CLAUDE_CA_KEYS) {
      const value = source[key];
      if (
        value &&
        value.startsWith('/') &&
        !value.startsWith('//') &&
        value.length <= 4096 &&
        !/[\0\r\n]/.test(value)
      )
        env[key] = value;
    }
    for (const key of CLAUDE_PROXY_KEYS) {
      const proxy = sanitizeClaudeProxyUrl(source[key]);
      if (proxy) env[key] = proxy;
    }
    const noProxy = mergeClaudeLoopbackNoProxy(source.NO_PROXY ?? source.no_proxy);
    env.NO_PROXY = noProxy;
    env.no_proxy = noProxy;
  } else if (platform === 'darwin') {
    const hydratedPath = getHydratedPosixPath(source);
    if (hydratedPath) env.PATH = hydratedPath;
  }
  const tmpDir = path.join(cwd, 'tmp');
  return {
    ...env,
    HOME: cwd,
    USERPROFILE: cwd,
    APPDATA: path.join(cwd, 'appdata'),
    LOCALAPPDATA: path.join(cwd, 'localappdata'),
    TEMP: tmpDir,
    TMP: tmpDir,
    TMPDIR: tmpDir,
    CLAUDE_CONFIG_DIR: path.join(cwd, 'claude'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: 'false',
    CLAUDE_CODE_MAX_RETRIES: '0',
    ELECTRON_RUN_AS_NODE: '1',
  };
}
async function regularFile(file: string, maxBytes: number): Promise<Buffer> {
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes)
    throw new Error('claude-cli-config-reference-invalid');
  const bytes = await readFile(file);
  if (bytes.length > maxBytes) throw new Error('claude-cli-config-reference-invalid');
  return bytes;
}
async function captureClaudeSource(
  configRef: string | undefined,
  sources: ClaudeConfigurationSources,
) {
  const env: Record<string, string> = {};
  const stamps: SourceStamp[] = [];
  let credentialBytes: string | undefined;
  const sourceEnv = sources.env ?? process.env;
  const sourceHome = sources.home ?? homedir();
  let auth = '';
  let reference = configRef;
  let selectedApi: Record<string, string> = {};
  let credentials: Record<string, unknown> | undefined;
  let profileConfiguration: ClaudeProfile['configuration'];
  if (!reference) {
    const defaultSettings = path.join(
      sourceEnv.CLAUDE_CONFIG_DIR ?? path.join(sourceHome, '.claude'),
      'settings.json',
    );
    const settings = await optionalConfiguration(defaultSettings, stamps);
    // Selected credentials replace competing ambient credentials instead of mixing sources.
    const inherited = apiEnvironment(sourceEnv);
    const configured = settings ? settingsEnvironment(settings) : {};
    if (configured.ANTHROPIC_AUTH_TOKEN || configured.ANTHROPIC_API_KEY) {
      delete inherited.ANTHROPIC_AUTH_TOKEN;
      delete inherited.ANTHROPIC_API_KEY;
    }
    selectedApi = { ...inherited, ...configured };
    if (
      selectedApi.ANTHROPIC_BASE_URL ||
      selectedApi.ANTHROPIC_AUTH_TOKEN ||
      selectedApi.ANTHROPIC_API_KEY
    )
      reference = defaultSettings;
    else if (sourceEnv.CLAUDE_CODE_OAUTH_TOKEN) reference = 'env:CLAUDE_CODE_OAUTH_TOKEN';
    else {
      reference = path.join(
        sourceEnv.CLAUDE_CONFIG_DIR ?? path.join(sourceHome, '.claude'),
        '.credentials.json',
      );
      credentials = await optionalConfiguration(reference, stamps);
      if (!credentials) {
        reference = undefined;
        if (process.platform === 'darwin' || sources.probeKeychain) {
          const keychain = await (sources.probeKeychain ?? probeClaudeCodeKeychainCredentials)();
          if (keychain.found && keychain.rawJson) {
            try {
              const parsed: unknown = JSON.parse(keychain.rawJson);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                credentials = parsed as Record<string, unknown>;
                reference = 'keychain:Claude Code-credentials';
              }
            } catch {
              // Ignore malformed keychain entry; caller treats as unauthenticated.
            }
          }
        }
      }
    }
  } else if (!reference.startsWith('env:') && reference !== 'isolated') {
    const selected = path.resolve(reference);
    const info = await lstat(selected);
    if (info.isSymbolicLink()) throw new Error('claude-cli-config-reference-invalid');
    let value: Record<string, unknown>;
    if (info.isDirectory()) {
      const settings = await optionalConfiguration(path.join(selected, 'settings.json'), stamps);
      selectedApi = settings ? settingsEnvironment(settings) : {};
      if (
        !selectedApi.ANTHROPIC_BASE_URL &&
        !selectedApi.ANTHROPIC_AUTH_TOKEN &&
        !selectedApi.ANTHROPIC_API_KEY
      )
        credentials = await configuration(path.join(selected, '.credentials.json'), stamps);
    } else {
      value = await configuration(selected, stamps);
      if (value.claudeAiOauth !== undefined) credentials = value;
      else selectedApi = settingsEnvironment(value);
    }
  }
  if (reference?.startsWith('env:')) {
    const key = reference.slice(4);
    if (!['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'].includes(key))
      throw new Error('claude-cli-auth-reference-invalid');
    const token = sourceEnv[key];
    if (!token) throw new Error('claude-cli-auth-reference-missing');
    if (key === 'CLAUDE_CODE_OAUTH_TOKEN') {
      env[key] = token;
      auth = token;
      profileConfiguration = {
        configurationSource: 'cli-login',
        authenticationMethod: 'cli-session',
      };
    } else {
      selectedApi = apiEnvironment(sourceEnv);
      delete selectedApi.ANTHROPIC_API_KEY;
      delete selectedApi.ANTHROPIC_AUTH_TOKEN;
      selectedApi[key] = token;
    }
  } else if (credentials) {
    const oauth = credentials.claudeAiOauth;
    if (
      !oauth ||
      typeof oauth !== 'object' ||
      Array.isArray(oauth) ||
      typeof (oauth as Record<string, unknown>).accessToken !== 'string'
    )
      throw new Error('claude-cli-auth-reference-invalid');
    const expiresAt = (oauth as Record<string, unknown>).expiresAt;
    if (expiresAt !== undefined) {
      if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0)
        throw new Error('claude-cli-oauth-expiry-invalid');
      // No qualified refresh transition exists between this copied source and
      // the SDK's owned profile. Refuse a known expired token before starting it.
      if (expiresAt <= Date.now()) throw new Error('claude-cli-oauth-refresh-required');
    }
    auth = JSON.stringify({ claudeAiOauth: oauth });
    credentialBytes = auth;
    profileConfiguration = {
      configurationSource: 'cli-login',
      authenticationMethod: 'cli-session',
    };
  }
  if (
    reference !== 'isolated' &&
    (selectedApi.ANTHROPIC_BASE_URL ||
      selectedApi.ANTHROPIC_AUTH_TOKEN ||
      selectedApi.ANTHROPIC_API_KEY)
  ) {
    let endpoint: URL;
    try {
      endpoint = new URL(selectedApi.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com');
    } catch {
      throw new Error('claude-cli-api-endpoint-invalid');
    }
    if (
      !['https:', 'http:'].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.hash
    )
      throw new Error('claude-cli-api-endpoint-invalid');
    Object.assign(env, selectedApi);
    auth = JSON.stringify(apiEnvironment(selectedApi));
    profileConfiguration = {
      configurationSource: 'api-config',
      configurationEndpoint: endpoint.origin,
      ...(selectedApi.ANTHROPIC_AUTH_TOKEN
        ? { authenticationMethod: 'auth-token' as const }
        : selectedApi.ANTHROPIC_API_KEY
          ? { authenticationMethod: 'api-key' as const }
          : {}),
    };
  }
  const oauthToken =
    env.CLAUDE_CODE_OAUTH_TOKEN ??
    (credentialBytes
      ? (JSON.parse(credentialBytes).claudeAiOauth as { accessToken: string }).accessToken
      : undefined);
  const token = env.ANTHROPIC_AUTH_TOKEN ?? env.ANTHROPIC_API_KEY ?? oauthToken;
  const imageRequestSource: ClaudeImageRequestSource | undefined = token
    ? Object.freeze({
        endpoint: env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com',
        authentication: Object.freeze(
          env.ANTHROPIC_AUTH_TOKEN
            ? { header: 'authorization' as const, value: 'Bearer ' + env.ANTHROPIC_AUTH_TOKEN }
            : env.ANTHROPIC_API_KEY
              ? { header: 'x-api-key' as const, value: env.ANTHROPIC_API_KEY }
              : { header: 'authorization' as const, value: 'Bearer ' + oauthToken },
        ),
        ...(env.ANTHROPIC_AUTH_TOKEN && env.ANTHROPIC_API_KEY
          ? {
              companionAuthentication: Object.freeze({
                header: 'x-api-key' as const,
                value: env.ANTHROPIC_API_KEY,
              }),
            }
          : {}),
      })
    : undefined;
  const identity = createHash('sha256')
    .update(reference ?? 'isolated-no-auth')
    .update(auth)
    .digest('hex');
  return { env, identity, credentialBytes, profileConfiguration, stamps, imageRequestSource };
}
export async function createClaudeProfile(
  configRef?: string,
  sources: ClaudeConfigurationSources = {},
): Promise<ClaudeProfile> {
  const cwd = await mkdtemp(path.join(tmpdir(), 'closure-claude-'));
  try {
    for (const directory of ['claude', 'appdata', 'localappdata', 'tmp'])
      await mkdir(path.join(cwd, directory));
    const captured = await captureClaudeSource(configRef, sources);
    const endpointForProxy = captured.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com';
    const proxyInfo = sources.resolveProxy
      ? await sources.resolveProxy(endpointForProxy).catch(() => undefined)
      : process.platform === 'darwin' && !process.env.VITEST
        ? await resolveMacosSystemProxy(endpointForProxy, { skipEnv: true }).catch(() => undefined)
        : undefined;
    const baseEnv = claudeEnvironment(cwd);
    const env = { ...baseEnv, ...buildCliProxyEnv(baseEnv, proxyInfo), ...captured.env };
    const credentialFile = path.join(cwd, 'claude', '.credentials.json');
    if (captured.credentialBytes !== undefined)
      await writeFile(credentialFile, captured.credentialBytes, { flag: 'wx', mode: 0o600 });
    let closing: Promise<void> | undefined;
    return {
      cwd,
      env,
      identity: captured.identity,
      ...(captured.imageRequestSource ? { imageRequestSource: captured.imageRequestSource } : {}),
      ...(captured.profileConfiguration ? { configuration: captured.profileConfiguration } : {}),
      assertCurrent: async (signal) => {
        if (signal.aborted) throw signal.reason ?? abortError();
        if (closing) throw new Error('claude-cli-prepared-closed');
        try {
          await bounded(
            abortable(
              (async () => {
                const current = await captureClaudeSource(configRef, sources);
                if (
                  current.identity !== captured.identity ||
                  JSON.stringify(current.stamps) !== JSON.stringify(captured.stamps)
                )
                  throw new Error('claude-cli-source-changed');
                if (
                  JSON.stringify(apiEnvironment(env)) !==
                    JSON.stringify(apiEnvironment(captured.env)) ||
                  env.CLAUDE_CODE_OAUTH_TOKEN !== captured.env.CLAUDE_CODE_OAUTH_TOKEN
                )
                  throw new Error('claude-cli-owned-config-changed');
                if (
                  captured.credentialBytes !== undefined &&
                  (await regularFile(credentialFile, 64 * 1024)).toString('utf8') !==
                    captured.credentialBytes
                )
                  throw new Error('claude-cli-owned-credentials-changed');
                if (captured.credentialBytes === undefined) {
                  try {
                    await lstat(credentialFile);
                  } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
                    throw error;
                  }
                  throw new Error('claude-cli-owned-credentials-changed');
                }
              })(),
              signal,
            ),
            5000,
            'claude-cli-source-check-timeout',
          );
        } catch (error) {
          if (signal.aborted) throw signal.reason ?? abortError();
          if (error instanceof Error && /^claude-cli-[a-z0-9-]+$/.test(error.message)) throw error;
          throw new Error('claude-cli-source-unavailable');
        }
        if (signal.aborted) throw signal.reason ?? abortError();
      },
      close: () =>
        (closing ??= (async () => {
          if (path.dirname(cwd) !== tmpdir() || !path.basename(cwd).startsWith('closure-claude-'))
            throw new Error('claude-cli-profile-ownership-invalid');
          await rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        })()),
    };
  } catch (error) {
    await closeClaudeResources([
      {
        code: 'claude-cli-profile-cleanup-failed',
        close: () => rm(cwd, { recursive: true, force: true, maxRetries: 3 }),
      },
    ]);
    throw error;
  }
}

async function selectedExecutable(candidate: string): Promise<string | undefined> {
  try {
    const file = path.resolve(candidate);
    const linkInfo = await lstat(file);
    if (!linkInfo.isFile() && !linkInfo.isSymbolicLink()) return;
    if (/\.(cmd|ps1)$/i.test(file)) {
      if (!linkInfo.isFile()) return;
      const shim = (await regularFile(file, 32 * 1024)).toString('utf8');
      // Resolve the official npm shim without executing arbitrary shell source.
      if (!/node_modules[\\/]@anthropic-ai[\\/]claude-code[\\/]bin[\\/]claude\.exe/i.test(shim))
        return;
      return selectedExecutable(
        path.join(path.dirname(file), 'node_modules/@anthropic-ai/claude-code/bin/claude.exe'),
      );
    }
    // Resolve symlinks (e.g. ~/.local/bin/claude, Homebrew /opt/homebrew/bin/claude, npm -g)
    // first, then anchor the real target via lstat to preserve TOCTOU & regular-file checks.
    const canonical = await realpath(file);
    const targetInfo = await lstat(canonical);
    if (!targetInfo.isFile() || targetInfo.isSymbolicLink()) return;
    if (process.platform === 'win32' && !/\.exe$/i.test(canonical)) return;
    if (process.platform !== 'win32') {
      if ((targetInfo.mode & 0o111) === 0) return;
      if (process.platform === 'linux') await access(canonical, fsConstants.X_OK);
    }
    return canonical;
  } catch (error) {
    if (
      ['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')
    )
      return;
    throw error;
  }
}
export async function resolveClaudeExecutable(selected?: string): Promise<string | undefined> {
  if (selected && (path.isAbsolute(selected) || selected.includes('/') || selected.includes('\\')))
    return selectedExecutable(selected);
  const names = selected
    ? process.platform === 'win32' && !/\.(exe|ps1|cmd)$/i.test(selected)
      ? [selected, selected + '.exe', selected + '.ps1', selected + '.cmd']
      : [selected]
    : process.platform === 'win32'
      ? ['claude.exe', 'claude.ps1', 'claude.cmd']
      : ['claude'];
  const rawPath =
    process.platform === 'linux'
      ? mergeLinuxPathWithUserBins(process.env.PATH)
      : process.platform === 'darwin'
        ? getHydratedPosixPath(process.env)
        : (process.env.PATH ?? '');
  const dirs = rawPath.split(path.delimiter).filter(Boolean);
  if (!selected) {
    if (process.platform === 'win32') {
      dirs.unshift(path.join(homedir(), '.local/bin'), path.join(homedir(), 'AppData/Roaming/npm'));
    } else if (process.platform === 'linux') {
      dirs.unshift(path.join(homedir(), '.local/bin'));
      dirs.push(...getLinuxStaticUserBinDirs());
    } else {
      dirs.unshift(path.join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin');
    }
  }
  const seenDirs = new Set<string>();
  for (const dir of dirs) {
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    for (const name of names) {
      const executable = await selectedExecutable(path.join(dir, name));
      if (executable) return executable;
    }
  }
  return;
}
